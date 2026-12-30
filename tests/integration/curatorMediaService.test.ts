/**
 * Integration tests for curatorMediaService — admin upload of curator-attributed
 * photos and videos. Uses real SQLite, stub adapters for storage + image
 * worker + video transcoder so tests run hermetically (no S3, no Sharp,
 * no ffmpeg).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberTierGrant,
  insertCuratorUrlReference,
  insertMediaSource,
  insertVideoMediaItem,
  insertMemberGallery,
  insertFreeformTag,
  insertGalleryCriterionTag,
} from '../fixtures/factories';
import sharp from 'sharp';
import { promises as fsp } from 'fs';
import path from 'path';
import os from 'os';
import type { MediaStorageAdapter } from '../../src/adapters/mediaStorageAdapter';
import type { ImageProcessingAdapter } from '../../src/adapters/imageProcessingAdapter';
import type { VideoTranscodingAdapter } from '../../src/adapters/videoTranscodingAdapter';
import type { TranscodedVideo } from '../../src/lib/videoProcessing';
import { formatGallerySidecarJson } from '../../src/lib/curatorGallerySidecar';
import { notAPictureMessage, posterNotAPictureMessage } from '../../src/lib/photoRefusalText';
import { urlRefMediaId } from '../../src/lib/curatorUrlSidecar';
import { youTubeIdFor } from '../fixtures/factories';
import { PhotoStorageUnavailableError, UploadedFileRefusedError, ValidationError } from '../../src/services/serviceErrors';
import { STORAGE_FAILURE_LOG } from '../fixtures/failingMediaStorage';
import { expectLoggedError } from '../setup-env';

const { dbPath } = setTestEnv('3091');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svcModule: typeof import('../../src/services/curatorMediaService');

const ADMIN_ID = 'admin-curator-001';
const SYSTEM_ID = 'member_footbag_hacky_test';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'curator_admin', is_admin: 1 });
  insertMember(db, { id: SYSTEM_ID, slug: 'footbag_hacky', is_system: 1, real_name: 'Footbag Hacky', display_name: 'Footbag Hacky' });
  // FK target for url-reference rows that carry a sourceId (media_items.source_id
  // REFERENCES media_sources). In prod the seeder bootstraps these from CSV; the
  // test seeds the one the url-ref happy path uses.
  insertMediaSource(db, 'tt_youtube', { sourceName: 'Tricks of the Trade', sourceType: 'youtube' });
  // Admin Tier 2 required so the assertTier1Benefits defense-in-depth
  // check in curatorMediaService does not block admin-actor service
  // calls in this suite.
  insertMemberTierGrant(db, { member_id: ADMIN_ID, new_tier_status: 'tier2', reason_code: 'purchase.tier2' });
  db.close();
  svcModule = await import('../../src/services/curatorMediaService');
});

afterAll(() => cleanupTestDb(dbPath));

// audit_entries has BEFORE DELETE / BEFORE UPDATE triggers blocking row
// removal, so per-test truncation is impossible. Tests are self-isolating:
// each asserts on its own mediaId, unique caption, or unique tag string.
function openDb(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}

// ── Stub adapters ──────────────────────────────────────────────────────────

interface StubStorage extends MediaStorageAdapter {
  puts: Array<{ key: string; bytes: number }>;
  deletes: string[];
  contents: Map<string, Buffer>;
  failOnNthPut: number | null;
  failOnDelete: boolean;
}

function makeStubStorage(): StubStorage {
  const puts: Array<{ key: string; bytes: number }> = [];
  const deletes: string[] = [];
  const contents = new Map<string, Buffer>();
  let failOn: number | null = null;
  let failDelete = false;
  const stub: StubStorage = {
    puts,
    deletes,
    contents,
    get failOnNthPut() { return failOn; },
    set failOnNthPut(v: number | null) { failOn = v; },
    get failOnDelete() { return failDelete; },
    set failOnDelete(v: boolean) { failDelete = v; },
    async put(key, data) {
      if (failOn !== null && puts.length === failOn) {
        throw new Error('stub storage failure');
      }
      puts.push({ key, bytes: data.length });
      contents.set(key, Buffer.from(data));
    },
    async get(key) {
      const data = contents.get(key);
      if (!data) throw new Error(`stub storage: missing key ${key}`);
      return data;
    },
    async delete(key) {
      if (failDelete) throw new Error('stub storage delete failure');
      deletes.push(key);
      contents.delete(key);
    },
    async deleteMany(keys) {
      for (const key of keys) await stub.delete(key);
    },
    constructURL(key) { return `/media-store/${key}`; },
    async exists(key) { return contents.has(key); },
    async headSize(key) { return contents.get(key)?.length ?? null; },
    async generatePresignedPutUrl(key, contentType, expirationSeconds) {
      return `/_stub-presigned-put/${key}?ct=${encodeURIComponent(contentType)}&exp=${expirationSeconds}`;
    },
    async generatePresignedGetUrl(key, expirationSeconds) {
      return `/_stub-presigned-get/${key}?exp=${expirationSeconds}`;
    },
  };
  return stub;
}

function makeStubImageProcessor(): ImageProcessingAdapter & { calls: { method: 'avatar' | 'photo'; bytes: number }[] } {
  const calls: { method: 'avatar' | 'photo'; bytes: number }[] = [];
  return {
    calls,
    async processAvatar(data) {
      calls.push({ method: 'avatar', bytes: data.length });
      return { thumb: Buffer.from('thumb'), display: Buffer.from('display'), widthPx: 300, heightPx: 300 };
    },
    async processPhoto(data) {
      calls.push({ method: 'photo', bytes: data.length });
      // A 4:3 photo, inside the shape every shared photo must have.
      return { thumb: Buffer.from('thumb'), display: Buffer.from('display'), widthPx: 1000, heightPx: 750 };
    },
  };
}

async function makeJpegBuffer(): Promise<Buffer> {
  return sharp({
    create: { width: 256, height: 256, channels: 3, background: { r: 80, g: 120, b: 160 } },
  }).jpeg().toBuffer();
}

// A real upload always carries the browser's filename, and the store keeps
// each uploader's filenames distinct, so every upload here gets its own name.
let sourceFilenameSeq = 0;
function nextSourceFilename(ext: 'jpg' | 'mp4'): string {
  sourceFilenameSeq += 1;
  return `curator-upload-${sourceFilenameSeq}.${ext}`;
}

// Minimal MP4 magic: bytes 4..8 = 'ftyp', 8..12 = anything not 'qt  '. ffmpeg
// is never invoked because we inject `videoTranscoder`.
function makeFakeMp4(): Buffer {
  const buf = Buffer.alloc(32);
  buf.write('ftyp', 4, 'ascii');
  buf.write('isom', 8, 'ascii');
  return buf;
}

// Optional storage reference: when provided, the from-storage transcode stub
// mirrors the real image worker by writing the fake transcoded bytes at
// outputKey, so happy-path assertions on storage.puts still hold without the
// service performing the upload itself.
function fakeTranscoder(storage?: { put: (k: string, d: Buffer) => Promise<void> }): VideoTranscodingAdapter {
  return {
    transcode: async () => ({ bytes: Buffer.from('transcoded-mp4'), outputFormat: 'mp4' }),
    transcodeFromStorage: async (_sourceKey, outputKey) => {
      if (storage) {
        await storage.put(outputKey, Buffer.from('transcoded-mp4'));
      }
      return {
        outputKey,
        outputFormat: 'mp4',
        outputBytes: 'transcoded-mp4'.length,
      };
    },
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('curatorMediaService.uploadPhoto', () => {
  it('happy path: inserts media_items + media_tags + audit_entries with correct shape', async () => {
    const storage = makeStubStorage();
    const imageProcessor = makeStubImageProcessor();
    const svc = svcModule.createCuratorMediaService({ storage, imageProcessor });
    const jpeg = await makeJpegBuffer();

    const result = await svc.uploadPhoto({
      adminMemberId: ADMIN_ID,
      photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'),
      caption: 'A curated photo',
      tags: ['#event_2026_worlds_japan', '#illustration'],
    });

    expect(result.mediaId).toMatch(/^media_/);
    expect(result.displayUrl).toMatch(/^\/media-store\/.*-display\.jpg$/);
    expect(storage.puts).toHaveLength(2);
    expect(storage.puts[0].key).toMatch(/-thumb\.jpg$/);
    expect(storage.puts[1].key).toMatch(/-display\.jpg$/);

    const db = openDb();
    const mediaRow = db.prepare(`SELECT * FROM media_items WHERE id = ?`).get(result.mediaId) as Record<string, unknown>;
    expect(mediaRow.media_type).toBe('photo');
    // Photo renditions are always JPEG, recorded as the served content type.
    expect(mediaRow.mime_type).toBe('image/jpeg');
    expect(mediaRow.is_avatar).toBe(0);
    expect(mediaRow.uploader_member_id).toBe(SYSTEM_ID);
    expect(mediaRow.caption).toBe('A curated photo');
    expect(mediaRow.moderation_status).toBe('active');

    const tags = db.prepare(`SELECT t.tag_normalized FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ? ORDER BY t.tag_normalized`).all(result.mediaId);
    // #curated is auto-applied by curatorMediaService for every upload
    // (the FH/admin uploader marker; not hand-written by callers).
    expect(tags).toEqual([
      { tag_normalized: '#curated' },
      { tag_normalized: '#event_2026_worlds_japan' },
      { tag_normalized: '#illustration' },
    ]);

    const audit = db.prepare(`SELECT * FROM audit_entries WHERE entity_id = ?`).get(result.mediaId) as Record<string, unknown>;
    expect(audit.actor_type).toBe('admin');
    expect(audit.actor_member_id).toBe(ADMIN_ID);
    expect(audit.action_type).toBe('media.curated_uploaded');
    expect(audit.entity_type).toBe('media_item');
    db.close();
  });

  it('rejects caption longer than 500 chars', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    await expect(svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: 'x'.repeat(501), tags: [],
    })).rejects.toThrow(/Caption must be 500/);
  });

  // A tag reaching the service by any path is folded by the one rule, so a
  // hyphen or a missing '#' is stored in the one form rather than refused.
  it('folds a tag given without "#" or with a hyphen into the stored form', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    await svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['no-hash'],
    });
    const db = openDb();
    const rows = db.prepare(`SELECT tag_normalized FROM tags WHERE tag_normalized IN (?, ?)`)
      .all('#no_hash', '#no-hash') as { tag_normalized: string }[];
    db.close();
    expect(rows.map((r) => r.tag_normalized)).toEqual(['#no_hash']);
  });

  it('accepts a mixed-case tag, normalizing for match and keeping capitalization for display', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    await svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#BeachSession'],
    });
    const db = openDb();
    const row = db.prepare(
      `SELECT tag_normalized, tag_display FROM tags WHERE tag_normalized = ?`,
    ).get('#beachsession') as { tag_normalized: string; tag_display: string };
    expect(row.tag_normalized).toBe('#beachsession');
    expect(row.tag_display).toBe('#BeachSession');
    db.close();
  });

  it('still rejects a reserved-namespace tag given in a different case (#CURATED)', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    await expect(svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#CURATED'],
    })).rejects.toThrow(/auto-applied by the curator pipeline/);
  });

  it('matches case-insensitively: a later #mixedcasematch reuses the #MixedCaseMatch row', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#MixedCaseMatch'] });
    await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#mixedcasematch'] });

    const db = openDb();
    const tagRows = db.prepare(
      `SELECT tag_display FROM tags WHERE tag_normalized = ?`,
    ).all('#mixedcasematch') as Array<{ tag_display: string }>;
    expect(tagRows).toHaveLength(1);
    // First capitalization seen wins the display.
    expect(tagRows[0].tag_display).toBe('#MixedCaseMatch');
    db.close();
  });

  it('de-duplicates case variants within one upload (no media_tags uniqueness failure)', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const result = await svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#DupTag', '#duptag'],
    });

    const db = openDb();
    const count = db.prepare(
      `SELECT COUNT(*) AS n FROM media_tags WHERE media_id = ? AND tag_id IN (SELECT id FROM tags WHERE tag_normalized = ?)`,
    ).get(result.mediaId, '#duptag') as { n: number };
    expect(count.n).toBe(1);
    db.close();
  });

  it('rejects non-JPEG/PNG buffer; no storage.put called', async () => {
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({ storage, imageProcessor: makeStubImageProcessor() });
    await expect(svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: Buffer.from('plaintext'), sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [],
    })).rejects.toThrow(notAPictureMessage());
    expect(storage.puts).toHaveLength(0);
  });

  it('rejects oversized photo (>25 MB)', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const oversized = Buffer.alloc(26 * 1024 * 1024);
    // Set valid JPEG magic so the size check fires first.
    oversized[0] = 0xff; oversized[1] = 0xd8; oversized[2] = 0xff;
    await expect(svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: oversized, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [],
    })).rejects.toThrow(/the maximum is 25 MB/);
  });

  it('reuses existing tag row when the same tag is uploaded twice', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const sharedTag = `#idem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const r1 = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [sharedTag] });
    const r2 = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [sharedTag] });

    const db = openDb();
    const tagCount = db.prepare(`SELECT COUNT(*) AS n FROM tags WHERE tag_normalized = ?`).get(sharedTag) as { n: number };
    // Per-tag rows: one for sharedTag (across both uploads), one for #curated (auto-applied across both).
    const mediaTagSharedCount = db.prepare(`SELECT COUNT(*) AS n FROM media_tags WHERE media_id IN (?, ?) AND tag_id IN (SELECT id FROM tags WHERE tag_normalized = ?)`).get(r1.mediaId, r2.mediaId, sharedTag) as { n: number };
    expect(tagCount.n).toBe(1);
    expect(mediaTagSharedCount.n).toBe(2);
    db.close();
  });

  it('storage failure on second put leaves no DB rows (atomicity)', async () => {
    const storage = makeStubStorage();
    storage.failOnNthPut = 1; // fail on the second put (display variant)
    expectLoggedError(STORAGE_FAILURE_LOG);
    const svc = svcModule.createCuratorMediaService({ storage, imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const uniqueCaption = `ATOMICITY_DOOMED_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const uniqueTag = `#atomicity_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    await expect(svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: uniqueCaption, tags: [uniqueTag],
    })).rejects.toBeInstanceOf(PhotoStorageUnavailableError);
    // The first of the photo's two files was stored, and nothing would ever
    // lead back to it.
    expect(storage.puts).toHaveLength(1);
    expect(storage.deletes).toEqual(storage.puts.map((p) => p.key));

    const db = openDb();
    const mediaRow = db.prepare(`SELECT id FROM media_items WHERE caption = ?`).get(uniqueCaption);
    const tagRow = db.prepare(`SELECT id FROM tags WHERE tag_normalized = ?`).get(uniqueTag);
    const auditRow = db.prepare(`SELECT id FROM audit_entries WHERE entity_id IN (SELECT id FROM media_items WHERE caption = ?)`).get(uniqueCaption);
    expect(mediaRow).toBeUndefined();
    expect(tagRow).toBeUndefined();
    expect(auditRow).toBeUndefined();
    db.close();
  });

  it('throws non-ValidationError when system member row is missing', async () => {
    // Inject a resolver that simulates the missing-row case. We can't mutate
    // the seeded DB row here because the schema's three-branch credential
    // CHECK forbids flipping is_system=1 → 0 on a row with NULL credentials,
    // and hard-deleting the row trips FK references on existing audit rows.
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      findSystemMemberId: () => null,
    });
    const jpeg = await makeJpegBuffer();
    await expect(svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [],
    })).rejects.toThrow(/system member/);
  });
});

describe('curatorMediaService.uploadVideo', () => {
  it('happy path: inserts video row with correct video_id + thumbnail_url + audit', async () => {
    const storage = makeStubStorage();
    const imageProcessor = makeStubImageProcessor();
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor, videoTranscoder: fakeTranscoder(),
    });
    const mp4 = makeFakeMp4();
    const poster = await makeJpegBuffer();

    const result = await svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: mp4, posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'),
      caption: 'demo loop', tags: ['#demo_freestyle'],
    });

    expect(result.mediaId).toMatch(/^media_/);
    expect(storage.puts).toHaveLength(3);
    expect(storage.puts[0].key).toMatch(/-video\.mp4$/);
    expect(storage.puts[1].key).toMatch(/-poster-display\.jpg$/);
    expect(storage.puts[2].key).toMatch(/-poster-thumb\.jpg$/);

    const db = openDb();
    const row = db.prepare(`SELECT * FROM media_items WHERE id = ?`).get(result.mediaId) as Record<string, unknown>;
    expect(row.media_type).toBe('video');
    expect(row.video_platform).toBe('s3');
    // MP4-only curated-video invariant: the transcoded s3 object's content type
    // is recorded as a real column (video/<transcoder outputFormat>).
    expect(row.mime_type).toBe('video/mp4');
    expect(row.video_url).toBeNull();
    expect(row.video_id).toMatch(/-video\.mp4$/);
    expect(row.thumbnail_url).toMatch(/^\/media-store\/.*-poster-display\.jpg$/);
    expect(row.uploader_member_id).toBe(SYSTEM_ID);

    const audit = db.prepare(`SELECT * FROM audit_entries WHERE entity_id = ?`).get(result.mediaId) as Record<string, unknown>;
    expect(audit.actor_type).toBe('admin');
    expect(audit.actor_member_id).toBe(ADMIN_ID);
    expect(audit.action_type).toBe('media.curated_uploaded');
    db.close();
  });

  // Defect caught: a video whose last file storage refuses leaves the video and
  // its large poster stored for good, with no item pointing at them.
  it('storage failure on the third put removes the two files stored before it and writes no row', async () => {
    const storage = makeStubStorage();
    storage.failOnNthPut = 2; // the video and the large poster are in, the small poster is refused
    expectLoggedError(STORAGE_FAILURE_LOG);
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const sourceFilename = nextSourceFilename('mp4');
    await expect(svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: await makeJpegBuffer(), sourceFilename,
      caption: null, tags: ['#demo_freestyle'],
    })).rejects.toBeInstanceOf(PhotoStorageUnavailableError);
    expect(storage.puts).toHaveLength(2);
    expect(storage.deletes).toEqual(storage.puts.map((p) => p.key));
    const db = openDb();
    expect(db.prepare('SELECT id FROM media_items WHERE source_filename = ?').get(sourceFilename)).toBeUndefined();
    db.close();
  });

  it('rejects unsupported video format; transcoder not invoked', async () => {
    let transcoderCalled = false;
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      videoTranscoder: {
        transcode: async () => { transcoderCalled = true; return { bytes: Buffer.alloc(0), outputFormat: 'mp4' as const }; },
        transcodeFromStorage: async () => { transcoderCalled = true; throw new Error('uploadVideo transcodes in-process'); },
      },
    });
    const poster = await makeJpegBuffer();
    await expect(svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: Buffer.from('not-a-video'), posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'),
      caption: null, tags: [],
    })).rejects.toThrow(/Only MP4, WebM, and MOV/);
    expect(transcoderCalled).toBe(false);
  });

  it('rejects non-image poster', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      videoTranscoder: fakeTranscoder(),
    });
    await expect(svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: Buffer.from('not-an-image'), sourceFilename: nextSourceFilename('mp4'),
      caption: null, tags: [],
    })).rejects.toThrow(posterNotAPictureMessage());
  });

  it('rejects a video above the configured maximum', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      videoTranscoder: fakeTranscoder(),
    });
    // Derived from the limit itself: the ceiling is deploy-time config, sized
    // so the encoder can finish a file at the limit inside its time budget, so
    // a literal here would silently stop testing the boundary the moment the
    // limit moves.
    const oversized = Buffer.alloc(svcModule.VIDEO_MAX_BYTES + 1024);
    // Valid mp4 magic so size check fires before format check.
    oversized.write('ftyp', 4, 'ascii');
    oversized.write('isom', 8, 'ascii');
    const poster = await makeJpegBuffer();
    await expect(svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: oversized, posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'), caption: null, tags: [],
    })).rejects.toThrow(/Video is too large/);
  });

  it('two parallel uploadVideo calls serialize via the slot-1 semaphore', async () => {
    const order: string[] = [];
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => { firstStarted = r; });
    let release!: () => void;
    const blocker = new Promise<void>((r) => { release = r; });
    // Settled when the second upload either waits for the transcode slot (the
    // bound working) or starts transcoding past it (the bound broken).
    let secondReady!: () => void;
    const secondReadyP = new Promise<void>((r) => { secondReady = r; });

    const slowTranscoder = (label: string): VideoTranscodingAdapter => ({
      transcode: async () => {
        order.push(`start:${label}`);
        if (label === 'second') secondReady();
        if (label === 'first') {
          firstStarted();
          await blocker;
        }
        order.push(`finish:${label}`);
        return { bytes: Buffer.from(`bytes:${label}`), outputFormat: 'mp4' as const };
      },
      transcodeFromStorage: async () => { throw new Error('uploadVideo transcodes in-process'); },
    });

    const svcFirst = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      videoTranscoder: slowTranscoder('first'),
    });
    const svcSecond = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      videoTranscoder: slowTranscoder('second'),
    });

    const poster = await makeJpegBuffer();
    const firstP = svcFirst.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'), caption: null, tags: ['#demo_freestyle'],
    });
    await firstStartedP;

    // Kick off second; it must wait at the semaphore. The first is released only
    // once the second is waiting for the slot, or has started transcoding past a
    // broken bound; either way the order below decides, with no delay involved.
    svcModule.setTranscodeWaitObserverForTests(() => secondReady());
    const secondP = svcSecond.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'), caption: null, tags: ['#demo_freestyle'],
    });

    try {
      await secondReadyP;
    } finally {
      svcModule.setTranscodeWaitObserverForTests(null);
    }
    release();
    await Promise.all([firstP, secondP]);

    expect(order).toEqual(['start:first', 'finish:first', 'start:second', 'finish:second']);
  });

  // Defect caught: a curator video sent under a file name the system member
  // already holds crashes the request with a server error instead of being
  // refused by name, the way a repeated photo name is.
  it('refuses a second video under a file name already held, by name, storing nothing', async () => {
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const poster = await makeJpegBuffer();
    const name = nextSourceFilename('mp4');
    const first = await svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: poster, sourceFilename: name, caption: null, tags: ['#demo_freestyle'],
    });
    const putsAfterFirst = storage.puts.length;

    const second = svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: poster, sourceFilename: name, caption: null, tags: ['#demo_freestyle'],
    });
    await expect(second).rejects.toBeInstanceOf(ValidationError);
    await expect(second).rejects.toThrow(name);

    const db = openDb();
    const rows = db.prepare(`SELECT id FROM media_items WHERE uploader_member_id = ? AND source_filename = ?`).all(SYSTEM_ID, name) as { id: string }[];
    db.close();
    expect(rows.map((r) => r.id)).toEqual([first.mediaId]);
    // The refused upload's own objects are removed again.
    expect(storage.deletes.length).toBeGreaterThanOrEqual(storage.puts.length - putsAfterFirst);
  });
});

// ── #curated tag rules ─────────────────────────────────────────────────────

describe('curatorMediaService #curated rejection', () => {
  it('uploadPhoto rejects #curated in caller-supplied tags', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    await expect(svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#curated'],
    })).rejects.toThrow(/#curated.*auto-applied/);
  });

  // Defect caught: a video naming nothing it shows is stored by any caller that
  // did not ask for a hashtag itself.
  it('uploadVideo refuses a video with no hashtag on the hashtags field, storing nothing', async () => {
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    await expect(svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: await makeJpegBuffer(), sourceFilename: nextSourceFilename('mp4'),
      caption: null, tags: [],
    })).rejects.toMatchObject({ fieldErrors: { tags: svcModule.CURATED_VIDEO_HASHTAG_MESSAGE } });
    expect(storage.puts).toHaveLength(0);
  });

  it('uploadVideo rejects #curated in caller-supplied tags', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const poster = await makeJpegBuffer();
    await expect(svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'),
      caption: null, tags: ['#curated'],
    })).rejects.toThrow(/#curated.*auto-applied/);
  });
});

// ── editMedia ──────────────────────────────────────────────────────────────

describe('curatorMediaService.editMedia', () => {
  it('updates caption only (no tag changes, no S3 traffic)', async () => {
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({ storage, imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const initialCaption = `EDIT_CAPTION_INITIAL_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: initialCaption, tags: ['#alpha'] });
    storage.puts.length = 0;
    storage.deletes.length = 0;

    const updatedCaption = `EDIT_CAPTION_UPDATED_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const result = await svc.editMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId, caption: updatedCaption });
    expect(result.mediaId).toBe(r.mediaId);
    expect(storage.puts).toHaveLength(0);
    expect(storage.deletes).toHaveLength(0);

    const db = openDb();
    const row = db.prepare(`SELECT caption FROM media_items WHERE id = ?`).get(r.mediaId) as { caption: string };
    expect(row.caption).toBe(updatedCaption);
    const tags = db.prepare(`SELECT t.tag_normalized FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ? ORDER BY t.tag_normalized`).all(r.mediaId);
    expect(tags).toEqual([{ tag_normalized: '#alpha' }, { tag_normalized: '#curated' }]);
    db.close();
  });

  it('stamps the row when the external URL is the only field edited', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#stamp_probe'] });

    const db = openDb();
    const read = () => db.prepare(
      `SELECT external_url, updated_at, updated_by, version FROM media_items WHERE id = ?`,
    ).get(r.mediaId) as { external_url: string | null; updated_at: string; updated_by: string; version: number };
    const before = read();

    // An edit naming no other field runs no other statement over the row, so
    // this write is the row's only chance to record that it changed. Left
    // unstamped it keeps reporting the upload as its last change, which reads
    // as an answer rather than as a gap.
    await svc.editMedia({
      adminMemberId: ADMIN_ID,
      mediaId: r.mediaId,
      externalUrl: 'https://example.com/stamp-probe',
    });

    const after = read();
    expect(after.external_url).toBe('https://example.com/stamp-probe');
    expect(after.version).toBe(before.version + 1);
    expect(after.updated_by).toBe('admin-act-as');
    expect(after.updated_at > before.updated_at).toBe(true);
    db.close();
  });

  it('rewrites tags atomically when tags-only edit is supplied', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#initial_a', '#initial_b'] });

    await svc.editMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId, tags: ['#replaced_x', '#replaced_y'] });

    const db = openDb();
    const tags = db.prepare(`SELECT t.tag_normalized FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ? ORDER BY t.tag_normalized`).all(r.mediaId);
    // Old tag rows should be gone for THIS media; #curated re-applied.
    expect(tags).toEqual([
      { tag_normalized: '#curated' },
      { tag_normalized: '#replaced_x' },
      { tag_normalized: '#replaced_y' },
    ]);
    db.close();
  });

  // Defect caught: a Save with nothing changed leaves a record of an edit, or
  // an edit of the caption alone claims the tags and link moved too. The edit
  // form posts every field each time, so the case posts them all.
  it('records only the fields that differ, and nothing for a save that changed nothing', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const { mediaId } = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: await makeJpegBuffer(), sourceFilename: nextSourceFilename('jpg'), caption: null, tags: ['#Kept_one', '#kept_two'] });
    const form = { adminMemberId: ADMIN_ID, mediaId, caption: '', tags: ['#kept_two', '#Kept_one'], externalUrl: null };
    const rows = (): Array<Record<string, unknown>> => {
      const db = openDb();
      const found = db.prepare("SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'media.curated_edited' ORDER BY rowid").all(mediaId) as { metadata_json: string }[];
      db.close();
      return found.map((r) => JSON.parse(r.metadata_json) as Record<string, unknown>);
    };

    await expect(svc.editMedia(form)).resolves.toMatchObject({ mediaId });
    expect(rows()).toEqual([]);

    await svc.editMedia({ ...form, caption: 'now captioned' });
    expect(rows()).toEqual([{
      mediaId, captionChanged: true, tagsChanged: false, externalUrlChanged: false,
      sourceIdChanged: false, clipRangeChanged: false, thumbnailUrlChanged: false,
      changes: { caption: { before: null, after: 'now captioned' } },
    }]);

    // A corrected capital is a change, never a save quietly dropped.
    await svc.editMedia({ ...form, caption: 'now captioned', tags: ['#kept_two', '#kept_one'] });
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ captionChanged: false, tagsChanged: true });
    expect(rows()[1].changes).toEqual({
      tags: { before: ['#Kept_one', '#curated', '#kept_two'], after: ['#curated', '#kept_one', '#kept_two'] },
    });

    // Defect caught: a deleted item leaves nothing saying what it showed.
    await svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId });
    const db = openDb();
    const gone = db.prepare("SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'media.curated_deleted'").all(mediaId) as { metadata_json: string }[];
    db.close();
    expect(gone.map((r) => JSON.parse(r.metadata_json).changes)).toEqual([{
      caption: { before: 'now captioned', after: null },
      tags: { before: ['#curated', '#kept_one', '#kept_two'], after: null },
    }]);
  });

  it('writes audit entry with media.curated_edited action_type', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: 'before', tags: [] });

    await svc.editMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId, caption: 'after' });

    const db = openDb();
    const audit = db.prepare(`SELECT * FROM audit_entries WHERE entity_id = ? AND action_type = 'media.curated_edited'`).get(r.mediaId) as Record<string, unknown>;
    expect(audit).toBeDefined();
    expect(audit.actor_member_id).toBe(ADMIN_ID);
    db.close();
  });

  it('throws NotFoundError when mediaId is unknown', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    await expect(svc.editMedia({ adminMemberId: ADMIN_ID, mediaId: 'media_does_not_exist', caption: 'x' }))
      .rejects.toThrow(/not found/i);
  });

  it('rejects #curated in caller-supplied tags', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [] });
    await expect(svc.editMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId, tags: ['#curated', '#another'] }))
      .rejects.toThrow(/#curated.*auto-applied/);
  });

  it('rejects oversized caption', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [] });
    await expect(svc.editMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId, caption: 'x'.repeat(501) }))
      .rejects.toThrow(/Caption must be 500/);
  });
});

// ── editMedia: sidecar-backed (URL-reference) ──────────────────────────────

describe('curatorMediaService.editMedia — sidecar-backed', () => {
  let curatedRoot: string;

  beforeEach(async () => {
    curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-curator-edit-sidecar-'));
  });

  afterEach(async () => {
    await fsp.rm(curatedRoot, { recursive: true, force: true });
  });

  it('caption edit rewrites sidecar.title AND updates DB row inline', async () => {
    const db = openDb();
    const slug = `urledit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const url = `https://www.youtube.com/watch?v=${youTubeIdFor(slug)}`;
    const { mediaId, sidecarPath, sidecarFilename } = insertCuratorUrlReference(db, {
      uploaderMemberId: SYSTEM_ID,
      curatedRoot,
      category: 'freestyle_tricks',
      primarySlug: slug,
      videoUrl: url,
      videoPlatform: 'youtube',
      videoId: youTubeIdFor(slug),
      caption: 'Original title',
      tags: ['#freestyle', '#trick', `#${slug}`, '#tutorial'],
    });
    db.close();

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      curatedRootDir: curatedRoot,
    });
    const newCaption = 'Edited title';
    await svc.editMedia({ adminMemberId: ADMIN_ID, mediaId, caption: newCaption });

    const sidecar = JSON.parse(await fsp.readFile(sidecarPath, 'utf-8'));
    expect(sidecar.title).toBe(newCaption);
    expect(sidecar.videoUrl).toBe(url);
    expect(sidecar.tags).not.toContain('#curated');

    const db2 = openDb();
    const row = db2.prepare(`SELECT caption FROM media_items WHERE id = ?`).get(mediaId) as { caption: string };
    expect(row.caption).toBe(newCaption);
    const audit = db2.prepare(
      `SELECT entity_id, entity_type, action_type FROM audit_entries WHERE entity_id = ? AND action_type = 'media.curated_url_reference_edited'`,
    ).get(sidecarFilename) as Record<string, string>;
    expect(audit).toBeDefined();
    expect(audit.entity_type).toBe('curated_sidecar');
    db2.close();
  });

  it('tag edit rewrites sidecar.tags (sorted, deduped, #curated filtered)', async () => {
    const db = openDb();
    const slug = `urltags_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const url = `https://www.youtube.com/watch?v=${youTubeIdFor(slug)}`;
    const { mediaId, sidecarPath } = insertCuratorUrlReference(db, {
      uploaderMemberId: SYSTEM_ID,
      curatedRoot,
      category: 'freestyle_tricks',
      primarySlug: slug,
      videoUrl: url,
      videoPlatform: 'youtube',
      videoId: youTubeIdFor(slug),
      caption: 'tags only',
      tags: ['#freestyle', '#trick', `#${slug}`],
    });
    db.close();

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      curatedRootDir: curatedRoot,
    });
    await svc.editMedia({
      adminMemberId: ADMIN_ID, mediaId,
      tags: [`#${slug}`, '#freestyle', '#trick', `#${slug}`, '#new'],
    });

    const sidecar = JSON.parse(await fsp.readFile(sidecarPath, 'utf-8'));
    expect(sidecar.tags).toEqual(['#freestyle', '#new', '#trick', `#${slug}`].sort());
    expect(sidecar.tags).not.toContain('#curated');

    const db2 = openDb();
    const dbTags = db2.prepare(
      `SELECT t.tag_normalized FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ? ORDER BY t.tag_normalized`,
    ).all(mediaId) as { tag_normalized: string }[];
    expect(dbTags.map((r) => r.tag_normalized).sort()).toEqual(
      ['#curated', '#freestyle', '#new', '#trick', `#${slug}`].sort(),
    );
    db2.close();
  });

  it('throws when sidecar file is missing on disk (corruption guard)', async () => {
    const db = openDb();
    const slug = `nofile_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const url = `https://www.youtube.com/watch?v=${youTubeIdFor(slug)}`;
    const { mediaId, sidecarPath } = insertCuratorUrlReference(db, {
      uploaderMemberId: SYSTEM_ID,
      curatedRoot,
      category: 'freestyle_tricks',
      primarySlug: slug,
      videoUrl: url,
      videoPlatform: 'youtube',
      videoId: youTubeIdFor(slug),
      caption: 'will lose its sidecar',
      tags: ['#freestyle', '#trick', `#${slug}`],
    });
    db.close();
    await fsp.unlink(sidecarPath);

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      curatedRootDir: curatedRoot,
    });
    await expect(svc.editMedia({ adminMemberId: ADMIN_ID, mediaId, caption: 'x' }))
      .rejects.toThrow(/sidecar file not found/);
  });
});

// ── deleteMedia ────────────────────────────────────────────────────────────

describe('curatorMediaService.deleteMedia', () => {
  it('cascades DB rows + deletes S3 keys for a photo', async () => {
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({ storage, imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: 'will be deleted', tags: ['#del'] });
    storage.deletes.length = 0;

    await svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId });

    const db = openDb();
    const row = db.prepare(`SELECT id FROM media_items WHERE id = ?`).get(r.mediaId);
    expect(row).toBeUndefined();
    const tagRows = db.prepare(`SELECT id FROM media_tags WHERE media_id = ?`).all(r.mediaId);
    expect(tagRows).toEqual([]);
    db.close();

    expect(storage.deletes.length).toBeGreaterThanOrEqual(2); // thumb + display
    expect(storage.deletes.some((k) => k.endsWith('-thumb.jpg'))).toBe(true);
    expect(storage.deletes.some((k) => k.endsWith('-display.jpg'))).toBe(true);
  });

  it('cascades DB rows + deletes S3 keys for a video (video + 2 poster variants)', async () => {
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const poster = await makeJpegBuffer();
    const r = await svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'),
      caption: null, tags: ['#vid_delete'],
    });
    storage.deletes.length = 0;

    await svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId });

    expect(storage.deletes.some((k) => k.endsWith('-video.mp4'))).toBe(true);
    expect(storage.deletes.some((k) => k.endsWith('-poster-display.jpg'))).toBe(true);
    expect(storage.deletes.some((k) => k.endsWith('-poster-thumb.jpg'))).toBe(true);
  });

  it('writes audit entry with media.curated_deleted action_type', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [] });
    await svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId });

    const db = openDb();
    const audit = db.prepare(`SELECT * FROM audit_entries WHERE entity_id = ? AND action_type = 'media.curated_deleted'`).get(r.mediaId) as Record<string, unknown>;
    expect(audit).toBeDefined();
    expect(audit.actor_member_id).toBe(ADMIN_ID);
    db.close();
  });

  it('throws NotFoundError when mediaId is unknown', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    await expect(svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId: 'media_nope_xyz' }))
      .rejects.toThrow(/not found/i);
  });

  it('still removes DB row when storage.delete fails (alarms, does not throw)', async () => {
    // Defect caught: a deleted picture whose bytes stay served, with no alarm.
    expectLoggedError('deleteMedia: storage.delete failed');
    const alarm = vi.spyOn((await import('../../src/config/logger')).logger, 'error');
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({ storage, imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: null, tags: [] });
    storage.failOnDelete = true;

    await expect(svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId: r.mediaId })).resolves.toEqual({ mediaId: r.mediaId });
    expect(alarm).toHaveBeenCalledTimes(1);

    const db = openDb();
    const row = db.prepare(`SELECT id FROM media_items WHERE id = ?`).get(r.mediaId);
    expect(row).toBeUndefined();
    db.close();
  });
});

describe('stored files left behind when an upload cannot be saved', () => {
  // Defect caught: bytes under keys no row holds and no expiry covers, kept
  // for good because the clean-up failed without a word to the operator.
  it('raises one alarm naming the files, for a photo and for a finished video, and reports the save failure', async () => {
    expectLoggedError('object orphaned');
    const alarm = vi.spyOn((await import('../../src/config/logger')).logger, 'error');
    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(storage),
    });
    const photo = { adminMemberId: ADMIN_ID, photoBuffer: await makeJpegBuffer(), caption: null, tags: [] };
    const sourceFilename = nextSourceFilename('jpg');
    await svc.uploadPhoto({ ...photo, sourceFilename });
    storage.failOnDelete = true;
    await expect(svc.uploadPhoto({ ...photo, sourceFilename })).rejects.toThrow(sourceFilename);
    expect(alarm).toHaveBeenCalledTimes(1);
    expect((alarm.mock.calls[0][1] as { keys: string[] }).keys).toHaveLength(2);

    alarm.mockClear();
    await storage.put('pending/job-left/source.mp4', makeFakeMp4());
    await storage.put('pending/job-left/source-poster.jpg', await makeJpegBuffer());
    storage.puts.length = 0;
    storage.failOnNthPut = 2;
    const job = {
      id: 'mediajob_left', kind: 'curator_video', admin_member_id: ADMIN_ID, source_filename: 'clip-left.mp4', caption: null, tags: '',
      source_video_key: 'pending/job-left/source.mp4', source_poster_key: 'pending/job-left/source-poster.jpg',
    } as unknown as import('../../src/db/db').MediaJobRow;
    await expect(svc.finalizeTranscodeForJob(job)).rejects.toThrow(/stub storage failure/);
    expect(alarm).toHaveBeenCalledTimes(1);
    expect((alarm.mock.calls[0][1] as { keys: string[] }).keys).toHaveLength(3);
  });
});

// ── deleteMedia: sidecar-backed (URL-reference) ────────────────────────────

describe('curatorMediaService.deleteMedia — sidecar-backed', () => {
  let curatedRoot: string;

  beforeEach(async () => {
    curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-curator-del-sidecar-'));
  });

  afterEach(async () => {
    await fsp.rm(curatedRoot, { recursive: true, force: true });
  });

  it('removes sidecar file + DB row + audit-logs (no S3 traffic)', async () => {
    const db = openDb();
    const slug = `urldel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const url = `https://www.youtube.com/watch?v=${youTubeIdFor(slug)}`;
    const { mediaId, sidecarPath, sidecarFilename } = insertCuratorUrlReference(db, {
      uploaderMemberId: SYSTEM_ID,
      curatedRoot,
      category: 'freestyle_tricks',
      primarySlug: slug,
      videoUrl: url,
      videoPlatform: 'youtube',
      videoId: youTubeIdFor(slug),
      caption: 'doomed',
      tags: ['#freestyle', '#trick', `#${slug}`],
    });
    db.close();
    expect(await fsp.access(sidecarPath).then(() => true).catch(() => false)).toBe(true);

    const storage = makeStubStorage();
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(),
      curatedRootDir: curatedRoot,
    });
    await svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId });

    expect(await fsp.access(sidecarPath).then(() => true).catch(() => false)).toBe(false);
    expect(storage.deletes).toHaveLength(0);

    const db2 = openDb();
    const row = db2.prepare(`SELECT id FROM media_items WHERE id = ?`).get(mediaId);
    expect(row).toBeUndefined();
    const audit = db2.prepare(
      `SELECT entity_id, entity_type, action_type FROM audit_entries WHERE entity_id = ? AND action_type = 'media.curated_url_reference_deleted'`,
    ).get(sidecarFilename) as Record<string, string>;
    expect(audit).toBeDefined();
    expect(audit.entity_type).toBe('curated_sidecar');
    db2.close();
  });

  it('still removes DB row + audit-logs when sidecar file is missing on disk (graceful)', async () => {
    const db = openDb();
    const slug = `delnofile_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const url = `https://www.youtube.com/watch?v=${youTubeIdFor(slug)}`;
    const { mediaId, sidecarPath } = insertCuratorUrlReference(db, {
      uploaderMemberId: SYSTEM_ID,
      curatedRoot,
      category: 'freestyle_tricks',
      primarySlug: slug,
      videoUrl: url,
      videoPlatform: 'youtube',
      videoId: youTubeIdFor(slug),
      caption: null,
      tags: ['#freestyle', '#trick', `#${slug}`],
    });
    db.close();
    await fsp.unlink(sidecarPath);

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(),
      curatedRootDir: curatedRoot,
    });
    await expect(svc.deleteMedia({ adminMemberId: ADMIN_ID, mediaId })).resolves.toEqual({ mediaId });

    const db2 = openDb();
    const row = db2.prepare(`SELECT id FROM media_items WHERE id = ?`).get(mediaId);
    expect(row).toBeUndefined();
    db2.close();
  });
});

// ── getMediaItem ───────────────────────────────────────────────────────────

describe('curatorMediaService.getMediaItem', () => {
  // Sandboxed curated root for the URL-ref tests below. getMediaItem on
  // youtube/vimeo rows resolves a sidecar under curatedRootDir; without an
  // override the service throws to prevent reads of the real repo
  // /curated/ tree. The directory stays empty: these tests only assert
  // the DB-derived shape (thumbnail_url derivation / stored value), not
  // sidecar contents, so a missing sidecar file is the expected state.
  let curatedRoot: string;
  beforeAll(async () => {
    curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-get-media-item-curated-'));
  });
  afterAll(async () => {
    await fsp.rm(curatedRoot, { recursive: true, force: true });
  });

  it('returns null for an unknown media id', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    expect(await svc.getMediaItem('media_does_not_exist_xyz')).toBeNull();
  });

  it('returns CuratorMediaListItem shape for a known FH-owned photo', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const caption = `GET_ITEM_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tag = `#getitem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption, tags: [tag] });

    const item = await svc.getMediaItem(r.mediaId);
    expect(item).not.toBeNull();
    expect(item!.mediaId).toBe(r.mediaId);
    expect(item!.mediaType).toBe('photo');
    expect(item!.caption).toBe(caption);
    expect(item!.thumbnailUrl).toMatch(/^\/media-store\/.*-thumb\.jpg$/);
    expect(item!.tags.sort()).toEqual([tag, '#curated'].sort());
  });

  it('returns thumbnail_url field for a video item (uses stored thumbnail_url, not s3_key_thumb)', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const poster = await makeJpegBuffer();
    const r = await svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: poster, sourceFilename: nextSourceFilename('mp4'),
      caption: null, tags: ['#demo_freestyle'],
    });
    const item = await svc.getMediaItem(r.mediaId);
    expect(item).not.toBeNull();
    expect(item!.mediaType).toBe('video');
    expect(item!.thumbnailUrl).toMatch(/^\/media-store\/.*-poster-display\.jpg$/);
  });

  it('photo upload: videoPlatform/videoId/videoUrl are all null in the shape', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const r = await svc.uploadPhoto({
      adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'),
      caption: `VPLAT_NULL_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      tags: [`#vplat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`],
    });
    const item = await svc.getMediaItem(r.mediaId);
    expect(item).not.toBeNull();
    expect(item!.videoPlatform).toBeNull();
    expect(item!.videoId).toBeNull();
    expect(item!.videoUrl).toBeNull();
  });

  it('s3 video upload: videoPlatform="s3", videoId is the S3 key, videoUrl is null', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const r = await svc.uploadVideo({
      adminMemberId: ADMIN_ID, videoBuffer: makeFakeMp4(), posterBuffer: await makeJpegBuffer(), sourceFilename: nextSourceFilename('mp4'),
      caption: null, tags: ['#demo_freestyle'],
    });
    const item = await svc.getMediaItem(r.mediaId);
    expect(item).not.toBeNull();
    expect(item!.videoPlatform).toBe('s3');
    expect(item!.videoId).toBeTruthy();
    expect(item!.videoUrl).toBeNull();
  });

  // YouTube URL-ref rows are written by the seeder, not by any service
  // method. Insert one directly via SQL to exercise the thumbnail
  // derivation in deriveListThumbnail (render-time derivation when
  // thumbnail_url IS NULL).
  it('youtube row with NULL thumbnail_url: thumbnailUrl is derived as i.ytimg.com/vi/{video_id}/hqdefault.jpg', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(), curatedRootDir: curatedRoot });
    const db = openDb();
    const now = new Date().toISOString();
    const mediaId = `media_yt_thumb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ytVideoId = 'abc12345xyz';
    insertVideoMediaItem(db, {
      id: mediaId,
      uploader_member_id: SYSTEM_ID,
      caption: null,
      uploaded_at: now,
      video_platform: 'youtube',
      video_id: ytVideoId,
      video_url: `https://www.youtube.com/watch?v=${ytVideoId}`,
      thumbnail_url: null,
      width_px: null,
      height_px: null,
      moderation_status: 'active',
    });
    db.close();

    const item = await svc.getMediaItem(mediaId);
    expect(item).not.toBeNull();
    expect(item!.videoPlatform).toBe('youtube');
    expect(item!.videoId).toBe(ytVideoId);
    expect(item!.videoUrl).toBe(`https://www.youtube.com/watch?v=${ytVideoId}`);
    expect(item!.thumbnailUrl).toBe(`https://i.ytimg.com/vi/${ytVideoId}/hqdefault.jpg`);
  });

  it('vimeo row with sidecar-supplied thumbnail_url: thumbnailUrl uses the stored value (not derived)', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(), curatedRootDir: curatedRoot });
    const db = openDb();
    const now = new Date().toISOString();
    const mediaId = `media_vimeo_thumb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const stored = 'https://i.vimeocdn.com/video/777_640.jpg';
    insertVideoMediaItem(db, {
      id: mediaId,
      uploader_member_id: SYSTEM_ID,
      caption: null,
      uploaded_at: now,
      video_platform: 'vimeo',
      video_id: '777',
      video_url: 'https://vimeo.com/777',
      thumbnail_url: stored,
      width_px: null,
      height_px: null,
      moderation_status: 'active',
    });
    db.close();

    const item = await svc.getMediaItem(mediaId);
    expect(item).not.toBeNull();
    expect(item!.thumbnailUrl).toBe(stored);
  });
});

// ── listMedia ──────────────────────────────────────────────────────────────

describe('curatorMediaService.listMedia', () => {
  it('returns paginated reverse-chrono list with tags joined', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const uniqueTagA = `#listalpha_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const uniqueTagB = `#listbeta_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const r1 = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: 'first', tags: [uniqueTagA] });
    // The list is ordered by upload time at millisecond resolution, so two
    // uploads in one tick would tie. The first upload's stamp is moved an hour
    // back, which sets the order this case asserts.
    const stampDb = new BetterSqlite3(dbPath);
    try {
      stampDb.prepare(
        `UPDATE media_items SET uploaded_at = strftime('%Y-%m-%dT%H:%M:%fZ', uploaded_at, '-1 hour') WHERE id = ?`,
      ).run(r1.mediaId);
    } finally {
      stampDb.close();
    }
    const r2 = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: 'second', tags: [uniqueTagA, uniqueTagB] });

    const result = svc.listMedia({ page: 1, pageSize: 100 });
    const idsInOrder = result.items.map((i) => i.mediaId);
    const idxR1 = idsInOrder.indexOf(r1.mediaId);
    const idxR2 = idsInOrder.indexOf(r2.mediaId);
    expect(idxR2).toBeLessThan(idxR1); // r2 uploaded after r1, should appear first
    expect(result.total).toBeGreaterThanOrEqual(2);

    const r2Item = result.items.find((i) => i.mediaId === r2.mediaId);
    expect(r2Item?.tags.sort()).toEqual([uniqueTagA, uniqueTagB, '#curated'].sort());
  });

  it('filters by tag when tagFilter is supplied', async () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const jpeg = await makeJpegBuffer();
    const filterTag = `#filter_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: 'unrelated', tags: ['#unrelated'] });
    const r = await svc.uploadPhoto({ adminMemberId: ADMIN_ID, photoBuffer: jpeg, sourceFilename: nextSourceFilename('jpg'), caption: 'matched', tags: [filterTag] });

    const result = svc.listMedia({ page: 1, pageSize: 100, tagFilter: filterTag });
    const ids = result.items.map((i) => i.mediaId);
    expect(ids).toContain(r.mediaId);
    for (const item of result.items) {
      expect(item.tags).toContain(filterTag);
    }
  });

  it('rejects malformed tagFilter (must start with #)', () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    expect(() => svc.listMedia({ page: 1, pageSize: 10, tagFilter: 'no-hash' }))
      .toThrow(/must start with '#'/);
  });

  it('returns empty items when page is past the end', () => {
    const svc = svcModule.createCuratorMediaService({ storage: makeStubStorage(), imageProcessor: makeStubImageProcessor() });
    const result = svc.listMedia({ page: 9999, pageSize: 100 });
    expect(result.items).toEqual([]);
  });
});

// ── uploadUrlReference: writes the media_items row + (dev) sidecar ────────
//
// URL-reference uploads are unified with photo/video: the service inserts
// the media_items row directly (minus S3, since url-refs host no bytes),
// keyed on the deterministic (platform, url) id that matches the seeder, so
// a pre-go-live seeder run upserts the same row rather than duplicating it.
// Pre-go-live (ALLOW_CURATED_SIDECAR_WRITES=1 in the test env) it also writes
// the authoring sidecar. Tests assert: oEmbed gating, DB row + tags, sidecar
// content, idempotent re-upload (one row), dynamic category dir creation.

import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

function makeUrlVerifierStub(opts: {
  ok: boolean;
  status: number;
  body?: Record<string, unknown>;
}) {
  let calls = 0;
  return {
    impl: async (_url: string, _platform: 'youtube' | 'vimeo' | 'tiktok' | 'instagram') => {
      calls++;
      const out: { ok: boolean; status: number; body?: Record<string, unknown> } = {
        ok: opts.ok,
        status: opts.status,
      };
      if (opts.body) out.body = opts.body;
      return out;
    },
    callCount: () => calls,
  };
}

describe('curatorMediaService.uploadUrlReference', () => {
  let curatedRoot: string;

  beforeEach(() => {
    // Mirrors repo state: only `freestyle_tricks/` pre-exists. Other
    // categories are created on demand by the auto-mkdir contract.
    curatedRoot = mkdtempSync(join(tmpdir(), 'footbag-test-url-ref-curated-'));
    mkdirSync(join(curatedRoot, 'freestyle_tricks'), { recursive: true });
  });

  afterEach(() => {
    rmSync(curatedRoot, { recursive: true, force: true });
  });

  it('YouTube happy path: writes sidecar without thumbnailUrl, oEmbed verifier called, audit row written', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200, body: { title: 'Demo' } });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });

    const result = await svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://www.youtube.com/watch?v=Dmr7zj_c7cY',
      videoPlatform: 'youtube',
      primarySlug: 'around_the_world',
      title: 'Around the world tutorial',
      sourceId: 'tt_youtube',
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#trick', '#around_the_world', '#tutorial'],
    });

    expect(verifier.callCount()).toBe(1);
    expect(result.category).toBe('freestyle_tricks');
    expect(result.mediaId).toBe(urlRefMediaId('youtube', 'https://www.youtube.com/watch?v=Dmr7zj_c7cY'));
    expect(result.sidecarWritten).toBe(true);
    expect(result.filename).toMatch(/^around_the_world_[0-9a-f]{8}\.meta\.json$/);
    expect(result.overwritten).toBe(false);
    expect(result.filePath).not.toBeNull();
    expect(existsSync(result.filePath!)).toBe(true);

    const sidecar = JSON.parse(readFileSync(result.filePath!, 'utf-8'));
    expect(sidecar).toMatchObject({
      videoUrl: 'https://www.youtube.com/watch?v=Dmr7zj_c7cY',
      videoPlatform: 'youtube',
      title: 'Around the world tutorial',
      sourceId: 'tt_youtube',
    });
    expect(sidecar.thumbnailUrl).toBeUndefined();
    // Credit is a #player_ tag only; a sidecar never carries a credit field.
    expect(Object.keys(sidecar)).not.toContain('creator');
    // What the clip is for is one of its tags. The sidecar carries no separate
    // field for it, so a reader cannot find two answers to the same question.
    expect(sidecar.tags).toEqual(['#around_the_world', '#freestyle', '#trick', '#tutorial']);
    expect(Object.keys(sidecar)).not.toContain('tier');

    const db = openDb();
    // URL-ref now writes the media_items row directly (parallel to photo /
    // video, minus S3). The deterministic (platform, url) id matches the
    // seeder, so a later seeder run upserts this same row, not a duplicate.
    const row = db.prepare(`SELECT * FROM media_items WHERE id = ?`)
      .get(result.mediaId) as Record<string, unknown> | undefined;
    expect(row).toBeDefined();
    expect(row!.uploader_member_id).toBe(SYSTEM_ID);
    expect(row!.media_type).toBe('video');
    expect(row!.video_platform).toBe('youtube');
    expect(row!.video_id).toBe('Dmr7zj_c7cY');
    expect(row!.video_url).toBe('https://www.youtube.com/watch?v=Dmr7zj_c7cY');
    expect(row!.thumbnail_url).toBeNull();
    expect(row!.caption).toBe('Around the world tutorial');
    expect(row!.source_id).toBe('tt_youtube');
    expect(row!.moderation_status).toBe('active');
    expect(row!.source_filename).toBeNull();
    const tagDisplays = (db.prepare(
      `SELECT t.tag_display FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ?`,
    ).all(result.mediaId) as { tag_display: string }[]).map((r) => r.tag_display);
    expect(tagDisplays).toContain('#curated');
    expect(tagDisplays).toContain('#around_the_world');
    const audit = db.prepare(
      `SELECT * FROM audit_entries WHERE entity_id = ? AND action_type = 'media.curated_url_reference_added'`,
    ).get(result.filename) as Record<string, unknown> | undefined;
    expect(audit).toBeDefined();
    expect(audit!.actor_member_id).toBe(ADMIN_ID);
    db.close();
  });

  // Defect caught: a curator cannot add a link-only Instagram item (the record
  // videos posted only on Instagram), or it is stored with its tracking query,
  // a thumbnail, or an id that does not match the seeder's for the same post.
  it('Instagram link-only reference: canonical URL in the row and sidecar, no thumbnail', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200 });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });
    const canonical = 'https://www.instagram.com/p/DGlbm3quyxE/';
    const result = await svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://www.instagram.com/p/DGlbm3quyxE/?img_index=3',
      videoPlatform: 'instagram',
      primarySlug: 'mirage',
      title: 'Instagram record',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#record'],
    });
    expect(result.mediaId).toBe(urlRefMediaId('instagram', canonical));
    const sidecar = JSON.parse(readFileSync(result.filePath!, 'utf-8'));
    expect(sidecar).toMatchObject({ videoUrl: canonical, videoPlatform: 'instagram' });
    expect(sidecar.thumbnailUrl).toBeUndefined();
    const db = openDb();
    const row = db.prepare(`SELECT video_platform, video_id, video_url, thumbnail_url FROM media_items WHERE id = ?`)
      .get(result.mediaId);
    db.close();
    expect(row).toEqual({ video_platform: 'instagram', video_id: 'DGlbm3quyxE', video_url: canonical, thumbnail_url: null });
  });

  it('Vimeo happy path: pulls thumbnail_url from oEmbed body and writes it into sidecar', async () => {
    const verifier = makeUrlVerifierStub({
      ok: true,
      status: 200,
      body: { title: 'Demo', thumbnail_url: 'https://i.vimeocdn.com/video/abc_640.jpg' },
    });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });

    const result = await svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://vimeo.com/123456',
      videoPlatform: 'vimeo',
      primarySlug: 'blender',
      title: 'Vimeo demo',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#trick', '#blender'],
    });

    const sidecar = JSON.parse(readFileSync(result.filePath!, 'utf-8'));
    expect(sidecar.thumbnailUrl).toBe('https://i.vimeocdn.com/video/abc_640.jpg');
    expect(sidecar.videoPlatform).toBe('vimeo');
  });

  it('Dead URL (oEmbed returns 404): throws ValidationError, NO sidecar file written', async () => {
    const verifier = makeUrlVerifierStub({ ok: false, status: 404 });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });

    await expect(svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://www.youtube.com/watch?v=DEADURL0001',
      videoPlatform: 'youtube',
      primarySlug: 'legover',
      title: 'Legover Variation',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#trick', '#legover'],
    })).rejects.toThrow(svcModule.VIDEO_NOT_AVAILABLE_MESSAGE);

    const dirContents = readdirSync(join(curatedRoot, 'freestyle_tricks'));
    expect(dirContents.some((f) => f.startsWith('legover_'))).toBe(false);
  });

  // A link already in the library would land on the existing row, keyed by
  // (platform, url), and silently replace its caption and tags. The second
  // upload is refused before the availability check or any sidecar write.
  it('Re-uploading the same URL is refused and leaves the first item and its sidecar as they were', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200, body: { title: 'X' } });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });
    const input = {
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://www.youtube.com/watch?v=ZZZ12345678',
      videoPlatform: 'youtube' as const,
      primarySlug: 'mobius',
      title: 'first title',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#trick', '#mobius'],
    };

    const r1 = await svc.uploadUrlReference(input);
    expect(r1.overwritten).toBe(false);
    expect(verifier.callCount()).toBe(1);

    await expect(svc.uploadUrlReference({ ...input, title: 'second title' }))
      .rejects.toThrow('That video is already in the curated library. Edit the existing item instead.');
    expect(verifier.callCount()).toBe(1);
    const sidecar = JSON.parse(readFileSync(r1.filePath!, 'utf-8'));
    expect(sidecar.title).toBe('first title');

    const expectedId = urlRefMediaId('youtube', 'https://www.youtube.com/watch?v=ZZZ12345678');
    expect(r1.mediaId).toBe(expectedId);
    const db = openDb();
    const rows = db.prepare(
      `SELECT id, caption FROM media_items WHERE video_platform = 'youtube' AND video_url = ?`,
    ).all('https://www.youtube.com/watch?v=ZZZ12345678') as { id: string; caption: string }[];
    expect(rows).toEqual([{ id: expectedId, caption: 'first title' }]);
    db.close();
  });

  it('New category (dir not yet exists): auto-mkdirs the dir and writes the sidecar', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200, body: { title: 'New cat' } });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });

    expect(existsSync(join(curatedRoot, 'demos_2026'))).toBe(false);

    const result = await svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'demos_2026',
      videoUrl: 'https://www.youtube.com/watch?v=NEWCAT12345',
      videoPlatform: 'youtube',
      primarySlug: 'pickup',
      title: 'Pickup demo',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#demo', '#pickup'],
    });

    expect(result.category).toBe('demos_2026');
    expect(existsSync(join(curatedRoot, 'demos_2026'))).toBe(true);
    expect(existsSync(result.filePath!)).toBe(true);
  });

  it('Bad category name (slash, dot, uppercase): ValidationError, no fs write', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200, body: { title: 'X' } });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });
    await expect(svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: '..ev/il',
      videoUrl: 'https://www.youtube.com/watch?v=AAA12345678',
      videoPlatform: 'youtube',
      primarySlug: 'quantum',
      title: 'X',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#trick', '#quantum'],
    })).rejects.toThrow(/Category name must be lowercase letters, digits, or underscores/);
    expect(verifier.callCount()).toBe(0);
  });

  it('Vimeo with missing thumbnail_url in oEmbed body: ValidationError', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200, body: { title: 'X' } });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });
    await expect(svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://vimeo.com/9999999',
      videoPlatform: 'vimeo',
      primarySlug: 'mirage',
      title: 'X',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#trick', '#mirage'],
    })).rejects.toThrow(/thumbnail_url/);
  });

  it('Invalid videoPlatform: ValidationError, verifier not called', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200, body: { title: 'X' } });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });
    await expect(svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://example.com/x',
      // @ts-expect-error testing runtime validation of bad platform
      videoPlatform: 'facebook',
      primarySlug: 'illusion',
      title: 'X',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#freestyle', '#trick', '#illusion'],
    })).rejects.toThrow(/YouTube, Vimeo, TikTok or Instagram/);
    expect(verifier.callCount()).toBe(0);
  });

  it('Tags with #curated: ValidationError (auto-prepended at seed time)', async () => {
    const verifier = makeUrlVerifierStub({ ok: true, status: 200, body: { title: 'X' } });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      videoUrlVerifier: verifier.impl,
      curatedRootDir: curatedRoot,
    });
    await expect(svc.uploadUrlReference({
      adminMemberId: ADMIN_ID,
      category: 'freestyle_tricks',
      videoUrl: 'https://www.youtube.com/watch?v=Dmr7zj_c7cY',
      videoPlatform: 'youtube',
      primarySlug: 'drifter',
      title: 'X',
      sourceId: null,
      startSeconds: null,
      endSeconds: null,
      tags: ['#curated', '#freestyle', '#trick', '#drifter'],
    })).rejects.toThrow(/#curated.*auto-applied/);
  });
});

describe('curatorMediaService.listExistingCategories', () => {
  it('returns sorted list of subdirectory names under the curated root', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'footbag-test-list-cat-'));
    try {
      mkdirSync(join(tmp, 'freestyle_tricks'));
      mkdirSync(join(tmp, 'demos_2026'));
      mkdirSync(join(tmp, 'admin'));
      // A file at the top level should NOT appear in the listing.
      require('fs').writeFileSync(join(tmp, 'top-level.jpg'), 'x');
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: tmp,
      });
      const list = await svc.listExistingCategories();
      expect(list).toEqual(['admin', 'demos_2026', 'freestyle_tricks']);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns empty list when the curated root does not exist', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'footbag-test-list-cat-empty-'));
    rmSync(tmp, { recursive: true, force: true });
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
      curatedRootDir: tmp,
    });
    expect(await svc.listExistingCategories()).toEqual([]);
  });
});

// ── Gallery CRUD tests ──────────────────────────────────────────────────────
//
// Exercises the gallery CRUD service contract: updateGallery generalized
// for both FH-owned (system member) and member-owned galleries with
// JSON sidecar write-through for the FH cohort, plus createGallery /
// deleteGallery / listGalleriesForOwner. The sidecar I/O is redirected
// to a per-test temp dir so the suite never mutates the repo's real
// /curated/ tree.

describe('curatorMediaService.updateGallery', () => {
  it('FH-owned: writes DB metadata + tag sets AND writes a JSON sidecar at /curated/galleries/<slug>.json', async () => {
    const ts = '2026-04-01T00:00:00Z';
    const galleryId = 'gallery_upd_fh';
    const db = openDb();
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: SYSTEM_ID, name: 'Pre Edit', description: '',
      sort_order: 'upload_desc', created_at: ts,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-fh-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await svc.updateGallery({
        actorMemberId: ADMIN_ID,
        actorIsAdmin: true,
        galleryId,
        updates: {
          name: 'After Edit',
          description: 'Edited description',
          sortOrder: 'caption_asc',
          criteriaTags: ['#freestyle', '#trick'],
          excludeTags: ['#tricks_of_the_trade'],
        },
      });

      const db2 = openDb();
      const row = db2.prepare(`SELECT name, description, sort_order, updated_by FROM member_galleries WHERE id = ?`).get(galleryId) as Record<string, unknown>;
      expect(row.name).toBe('After Edit');
      expect(row.description).toBe('Edited description');
      expect(row.sort_order).toBe('caption_asc');
      expect(row.updated_by).toBe(ADMIN_ID);
      const tagRows = db2.prepare(
        `SELECT t.tag_display FROM member_gallery_tags mgt
         JOIN tags t ON t.id = mgt.tag_id WHERE mgt.gallery_id = ? ORDER BY t.tag_display`,
      ).all(galleryId);
      // FH-owned galleries are topic-defined: criteria are stored exactly as
      // given, with no `#curated` auto-prepend. A curated collection lists
      // `#curated` in its own criteria; a topic gallery omits it and shows all
      // matching content with `#curated` as the opt-in.
      expect(tagRows).toEqual([{ tag_display: '#freestyle' }, { tag_display: '#trick' }]);
      db2.close();

      const sidecarPath = path.join(curatedRoot, 'galleries', 'upd_fh.json');
      const onDisk = await fsp.readFile(sidecarPath, 'utf-8');
      expect(onDisk).toBe(formatGallerySidecarJson({
        id: galleryId,
        name: 'After Edit',
        description: 'Edited description',
        sortOrder: 'caption_asc',
        criteriaTags: ['#freestyle', '#trick'],
        excludeTags: ['#tricks_of_the_trade'],
        externalLinks: [],
      } as never));
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('member-owned: writes DB only; no sidecar created on disk', async () => {
    const ts = '2026-04-01T01:00:00Z';
    const memberId = 'member-gal-upd-m';
    const galleryId = 'gallery_m_updmember01';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal-upd-m', login_email: 'gal-upd-m@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: memberId, name: 'My Gallery', description: '',
      sort_order: 'upload_desc', created_at: ts, created_by: memberId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-m-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await svc.updateGallery({
        actorMemberId: memberId,
        actorIsAdmin: false,
        galleryId,
        updates: {
          name: 'Renamed',
          description: '',
          sortOrder: 'upload_desc',
          criteriaTags: ['#hashtag1'],
          excludeTags: [],
        },
      });

      const db2 = openDb();
      const row = db2.prepare(`SELECT name FROM member_galleries WHERE id = ?`).get(galleryId) as Record<string, unknown>;
      expect(row.name).toBe('Renamed');
      db2.close();

      // No sidecar written: galleries/ subdir should not exist.
      await expect(fsp.access(path.join(curatedRoot, 'galleries'))).rejects.toThrow();
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('rejects a non-admin actor who is not the owner', async () => {
    const ts = '2026-04-01T02:00:00Z';
    const ownerId = 'member-gal-upd-owner';
    const otherId = 'member-gal-upd-other';
    const galleryId = 'gallery_m_updauthz01';
    const db = openDb();
    for (const [id, slug] of [[ownerId, 'gal-upd-own'], [otherId, 'gal-upd-other']] as const) {
      insertMember(db, { id, slug, login_email: `${slug}@example.com` });
      insertMemberTierGrant(db, { member_id: id, new_tier_status: 'tier1' });
    }
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: ownerId, name: 'Locked', description: '',
      sort_order: 'upload_desc', created_at: ts, created_by: ownerId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-authz-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.updateGallery({
        actorMemberId: otherId,
        actorIsAdmin: false,
        galleryId,
        updates: { name: 'Hijack', description: '', sortOrder: 'upload_desc', criteriaTags: ['#x'], excludeTags: [] },
      })).rejects.toThrow(/Not authorized/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  // An administrator acting on a gallery another member made is moderation, not
  // authoring. The name and the description are that member's own words, so the
  // administrator's only move on them is to take them off: a posted replacement
  // is dropped rather than written under the member's name.
  it('clears a member-owned gallery rather than rewriting it', async () => {
    const ts = '2026-04-01T03:00:00Z';
    const ownerId = 'member-gal-upd-admin-mod';
    const galleryId = 'gallery_m_updmod01';
    const db = openDb();
    insertMember(db, { id: ownerId, slug: 'gal-upd-mod', login_email: 'gal-upd-mod@example.com' });
    insertMemberTierGrant(db, { member_id: ownerId, new_tier_status: 'tier1' });
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: ownerId, name: 'Member Gallery', description: 'Words of mine.',
      sort_order: 'upload_desc', created_at: ts, created_by: ownerId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-admin-mod-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await svc.updateGallery({
        actorMemberId: ADMIN_ID,
        actorIsAdmin: true,
        galleryId,
        updates: { name: 'Moderated', description: 'Rewritten by an admin.', sortOrder: 'upload_desc', criteriaTags: ['#m'], excludeTags: [] },
        reason: 'The name repeats a slur aimed at another player.',
        moderation: { clearName: true, clearDescription: true },
      });
      const db2 = openDb();
      const row = db2.prepare(`SELECT name, description FROM member_galleries WHERE id = ?`).get(galleryId) as Record<string, unknown>;
      expect(row.name).toBe('Gallery');
      expect(row.description).toBe('');
      db2.close();
      // Member-owned: no sidecar even when admin is the actor.
      await expect(fsp.access(path.join(curatedRoot, 'galleries'))).rejects.toThrow();
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('keeps the member\'s words when the administrator clears neither', async () => {
    const ts = '2026-04-01T03:00:00Z';
    const ownerId = 'member-gal-upd-admin-keep';
    const galleryId = 'gallery_m_updmod02';
    const db = openDb();
    insertMember(db, { id: ownerId, slug: 'gal-upd-keep', login_email: 'gal-upd-keep@example.com' });
    insertMemberTierGrant(db, { member_id: ownerId, new_tier_status: 'tier1' });
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: ownerId, name: 'Park Sessions', description: 'Evenings at the park.',
      sort_order: 'upload_desc', created_at: ts, created_by: ownerId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-admin-keep-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await svc.updateGallery({
        actorMemberId: ADMIN_ID,
        actorIsAdmin: true,
        galleryId,
        updates: { name: 'Something Else', description: 'Something else again.', sortOrder: 'upload_asc', criteriaTags: ['#m'], excludeTags: [] },
        // No reason: ordering and hashtags take one only if it is given.
        moderation: { clearName: false, clearDescription: false },
      });
      const db2 = openDb();
      const row = db2.prepare(`SELECT name, description, sort_order FROM member_galleries WHERE id = ?`).get(galleryId) as Record<string, unknown>;
      expect(row.name).toBe('Park Sessions');
      expect(row.description).toBe('Evenings at the park.');
      // Ordering is structure rather than words, so an administrator may set it.
      expect(row.sort_order).toBe('upload_asc');
      db2.close();
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('refuses a moderation that clears the member\'s words with no reason', async () => {
    const ts = '2026-04-01T03:00:00Z';
    const ownerId = 'member-gal-upd-admin-noreason';
    const galleryId = 'gallery_m_updmod03';
    const db = openDb();
    insertMember(db, { id: ownerId, slug: 'gal-upd-nr', login_email: 'gal-upd-nr@example.com' });
    insertMemberTierGrant(db, { member_id: ownerId, new_tier_status: 'tier1' });
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: ownerId, name: 'Held Name', description: '',
      sort_order: 'upload_desc', created_at: ts, created_by: ownerId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-admin-nr-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.updateGallery({
        actorMemberId: ADMIN_ID,
        actorIsAdmin: true,
        galleryId,
        updates: { name: 'Held Name', description: '', sortOrder: 'upload_desc', criteriaTags: ['#m'], excludeTags: [] },
        moderation: { clearName: true, clearDescription: false },
      })).rejects.toThrow(/reason/i);
      const db2 = openDb();
      const row = db2.prepare(`SELECT name FROM member_galleries WHERE id = ?`).get(galleryId) as Record<string, unknown>;
      expect(row.name).toBe('Held Name');
      db2.close();
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('numbers a second cleared gallery rather than colliding with the first', async () => {
    const ts = '2026-04-01T03:00:00Z';
    const ownerId = 'member-gal-upd-admin-two';
    const db = openDb();
    insertMember(db, { id: ownerId, slug: 'gal-upd-two', login_email: 'gal-upd-two@example.com' });
    insertMemberTierGrant(db, { member_id: ownerId, new_tier_status: 'tier1' });
    insertMemberGallery(db, {
      id: 'gallery_m_two_a', owner_member_id: ownerId, name: 'First Bad Name', description: '',
      sort_order: 'upload_desc', created_at: ts, created_by: ownerId,
    });
    insertMemberGallery(db, {
      id: 'gallery_m_two_b', owner_member_id: ownerId, name: 'Second Bad Name', description: '',
      sort_order: 'upload_desc', created_at: ts, created_by: ownerId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-admin-two-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      for (const galleryId of ['gallery_m_two_a', 'gallery_m_two_b']) {
        await svc.updateGallery({
          actorMemberId: ADMIN_ID,
          actorIsAdmin: true,
          galleryId,
          updates: { name: 'x', description: '', sortOrder: 'upload_desc', criteriaTags: ['#m'], excludeTags: [] },
          reason: 'Both names are abusive.',
          moderation: { clearName: true, clearDescription: false },
        });
      }
      const db2 = openDb();
      const names = (db2.prepare(
        `SELECT name FROM member_galleries WHERE owner_member_id = ? ORDER BY name, id`,
      ).all(ownerId) as Array<{ name: string }>).map((r) => r.name);
      db2.close();
      // ordering-is-the-contract: the assertion is the set of names, sorted so
      // the comparison is stable; neither row is identified by its position.
      expect(names).toEqual(['Gallery', 'Gallery 2']);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('rejects unknown galleryId with NotFoundError', async () => {
    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-upd-404-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.updateGallery({
        actorMemberId: ADMIN_ID,
        actorIsAdmin: true,
        galleryId: 'gallery_does_not_exist_z9',
        updates: { name: 'X', description: '', sortOrder: 'upload_desc', criteriaTags: ['#x'], excludeTags: [] },
      })).rejects.toThrow(/not found/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });
});

describe('curatorMediaService.createGallery', () => {
  it('member-owned: inserts row with owner=actor, id derived from owner+name slug, no sidecar written', async () => {
    const ts = '2026-04-02T00:00:00Z';
    const memberId = 'member-gal-create-m';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal_create_m', login_email: 'gal-create-m@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-create-m-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      const result = await svc.createGallery({
        actorMemberId: memberId,
        actorIsAdmin: false,
        ownerMemberId: memberId,
        ownerSlug: 'gal_create_m',
        updates: { name: 'My First', description: 'hi', sortOrder: 'upload_desc', criteriaTags: ['#mine'], excludeTags: [] },
      });
      expect(result.id).toBe('gallery_gal_create_m_my_first');

      const db2 = openDb();
      const row = db2.prepare(`SELECT owner_member_id, name FROM member_galleries WHERE id = ?`).get(result.id) as Record<string, unknown>;
      expect(row.owner_member_id).toBe(memberId);
      expect(row.name).toBe('My First');
      db2.close();

      await expect(fsp.access(path.join(curatedRoot, 'galleries'))).rejects.toThrow();
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('FH-owned: requires actorIsAdmin, requires suggestedId, writes sidecar', async () => {
    const galleryId = 'gallery_create_fh';
    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-create-fh-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      const result = await svc.createGallery({
        actorMemberId: ADMIN_ID,
        actorIsAdmin: true,
        ownerMemberId: SYSTEM_ID,
        suggestedId: galleryId,
        updates: {
          name: 'New FH Gallery',
          description: '',
          sortOrder: 'upload_desc',
          criteriaTags: ['#curated', '#x'],
          excludeTags: [],
        },
      });
      expect(result.id).toBe(galleryId);

      const sidecarPath = path.join(curatedRoot, 'galleries', 'create_fh.json');
      const onDisk = await fsp.readFile(sidecarPath, 'utf-8');
      const reformatted = formatGallerySidecarJson({
        id: galleryId,
        name: 'New FH Gallery',
        description: '',
        sortOrder: 'upload_desc',
        criteriaTags: ['#curated', '#x'],
        excludeTags: [],
        externalLinks: [],
      } as never);
      expect(onDisk).toBe(reformatted);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('rejects non-admin trying to create FH-owned', async () => {
    const ts = '2026-04-02T01:00:00Z';
    const memberId = 'member-gal-create-fh-deny';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal-fh-deny', login_email: 'gal-fh-deny@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-create-fh-deny-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.createGallery({
        actorMemberId: memberId,
        actorIsAdmin: false,
        ownerMemberId: SYSTEM_ID,
        suggestedId: 'gallery_x_y',
        updates: { name: 'X', description: '', sortOrder: 'upload_desc', criteriaTags: ['#x'], excludeTags: [] },
      })).rejects.toThrow(/Not authorized to create a gallery for this owner/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('rejects member trying to create on behalf of another member (forged ownerMemberId)', async () => {
    const ts = '2026-04-02T02:00:00Z';
    const memberA = 'member-gal-forge-A';
    const memberB = 'member-gal-forge-B';
    const db = openDb();
    for (const [id, slug] of [[memberA, 'gal-fA'], [memberB, 'gal-fB']] as const) {
      insertMember(db, { id, slug, login_email: `${slug}@example.com` });
      insertMemberTierGrant(db, { member_id: id, new_tier_status: 'tier1' });
    }
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-forge-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.createGallery({
        actorMemberId: memberA,
        actorIsAdmin: false,
        ownerMemberId: memberB,
        updates: { name: 'X', description: '', sortOrder: 'upload_desc', criteriaTags: ['#x'], excludeTags: [] },
      })).rejects.toThrow(/Not authorized/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('rejects FH-owned creation without suggestedId', async () => {
    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-create-fh-noid-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.createGallery({
        actorMemberId: ADMIN_ID,
        actorIsAdmin: true,
        ownerMemberId: SYSTEM_ID,
        updates: { name: 'X', description: '', sortOrder: 'upload_desc', criteriaTags: ['#x'], excludeTags: [] },
      })).rejects.toThrow(/suggestedId/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('reuses validateGalleryUpdates: empty criteria OK for member (auto-prepend), rejects oversize name', async () => {
    const ts = '2026-04-02T03:00:00Z';
    const memberId = 'member-gal-create-validate';
    const ownerSlug = 'gal_validate';
    const db = openDb();
    insertMember(db, { id: memberId, slug: ownerSlug, login_email: 'gal-validate@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-validate-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      // Empty user-supplied criteria is fine for member-owned: the
      // service auto-prepends `#by_<slug>` so the gallery still has
      // at least one criteria tag.
      const created = await svc.createGallery({
        actorMemberId: memberId, actorIsAdmin: false, ownerMemberId: memberId, ownerSlug,
        updates: { name: 'Empty Criteria OK', description: '', sortOrder: 'upload_desc', criteriaTags: [], excludeTags: [] },
      });
      expect(created.id).toBeTruthy();
      // Oversize name still rejects via validateGalleryUpdates.
      await expect(svc.createGallery({
        actorMemberId: memberId, actorIsAdmin: false, ownerMemberId: memberId, ownerSlug,
        updates: { name: 'x'.repeat(151), description: '', sortOrder: 'upload_desc', criteriaTags: ['#a'], excludeTags: [] },
      })).rejects.toThrow(/Gallery name must be 150/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('maps UNIQUE(owner, name) violation to ConflictError', async () => {
    const ts = '2026-04-02T04:00:00Z';
    const memberId = 'member-gal-conflict';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal_conflict', login_email: 'gal-conflict@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-conflict-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      const first = await svc.createGallery({
        actorMemberId: memberId, actorIsAdmin: false, ownerMemberId: memberId,
        ownerSlug: 'gal_conflict',
        updates: { name: 'Same Name', description: '', sortOrder: 'upload_desc', criteriaTags: ['#a'], excludeTags: [] },
      });
      expect(first.id).toBe('gallery_gal_conflict_same_name');
      await expect(svc.createGallery({
        actorMemberId: memberId, actorIsAdmin: false, ownerMemberId: memberId,
        ownerSlug: 'gal_conflict',
        updates: { name: 'Same Name', description: '', sortOrder: 'upload_desc', criteriaTags: ['#b'], excludeTags: [] },
      })).rejects.toThrow(/already exists for this owner/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  // A member who submits the same create twice gets the gallery the first
  // submit made, reported as a repeat, with nothing written a second time; the
  // same name with a different exclude set is a different gallery and stays a
  // conflict.
  it('a repeated create of the same gallery returns the first one and writes nothing', async () => {
    const memberId = 'member-gal-repeat';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal_repeat', login_email: 'gal-repeat@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-repeat-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      const base = { actorMemberId: memberId, actorIsAdmin: false, ownerMemberId: memberId, ownerSlug: 'gal_repeat' };
      const first = await svc.createGallery({
        ...base,
        updates: { name: 'Twice Made', description: '', sortOrder: 'upload_desc', criteriaTags: ['#alpha', '#beta'], excludeTags: ['#gamma'] },
      });
      expect(first.repeat).toBeUndefined();

      // The same tags in another order and case are the same gallery.
      const again = await svc.createGallery({
        ...base,
        updates: { name: '  Twice Made ', description: '', sortOrder: 'upload_desc', criteriaTags: ['#Beta', '#alpha'], excludeTags: ['#GAMMA'] },
      });
      expect(again).toEqual({ id: first.id, repeat: true });

      await expect(svc.createGallery({
        ...base,
        updates: { name: 'Twice Made', description: '', sortOrder: 'upload_desc', criteriaTags: ['#alpha', '#beta'], excludeTags: [] },
      })).rejects.toThrow(/already exists for this owner/);

      const { memberGalleryAuditId } = await import('../../src/lib/galleryAuditId');
      const check = openDb();
      try {
        const galleries = check.prepare(
          'SELECT COUNT(*) AS n FROM member_galleries WHERE owner_member_id = ?',
        ).get(memberId) as { n: number };
        expect(galleries.n).toBe(1);
        const audits = check.prepare(
          "SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'media.member_gallery_created' AND entity_id = ?",
        ).get(memberGalleryAuditId(first.id)) as { n: number };
        expect(audits.n).toBe(1);
      } finally { check.close(); }
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  // A gallery an administrator made on a member's behalf is not the member's
  // own create: the member's same-name submit must not be reported as theirs.
  it('a same-name create matching a gallery someone else made for the owner stays a conflict', async () => {
    const memberId = 'member-gal-adminmade';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal_adminmade', login_email: 'gal-adminmade@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-adminmade-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      const updates = { name: 'Made For You', description: '', sortOrder: 'upload_desc', criteriaTags: ['#alpha'], excludeTags: [] };
      await svc.createGallery({
        actorMemberId: ADMIN_ID, actorIsAdmin: true, ownerMemberId: memberId, ownerSlug: 'gal_adminmade', updates: { ...updates },
      });
      await expect(svc.createGallery({
        actorMemberId: memberId, actorIsAdmin: false, ownerMemberId: memberId, ownerSlug: 'gal_adminmade', updates: { ...updates },
      })).rejects.toThrow(/already exists for this owner/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('member-owned: derives slug-id from owner+name; differently-cased and punctuated names that slugify identically get _2, _3 suffixes', async () => {
    // Two distinct names that slugify to the same form trigger an id-PK
    // collision. The retry loop is expected to recover by suffixing _2
    // while still surfacing the (owner, name) UNIQUE conflict on a true
    // duplicate name.
    const ownerA = 'member-gal-slug-A';
    const ownerB = 'member-gal-slug-B';
    const db = openDb();
    insertMember(db, { id: ownerA, slug: 'gal_slug_a', login_email: 'gsa@example.com' });
    insertMember(db, { id: ownerB, slug: 'gal_slug_b', login_email: 'gsb@example.com' });
    insertMemberTierGrant(db, { member_id: ownerA, new_tier_status: 'tier1' });
    insertMemberTierGrant(db, { member_id: ownerB, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-slug-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });

      const a1 = await svc.createGallery({
        actorMemberId: ownerA, actorIsAdmin: false, ownerMemberId: ownerA,
        ownerSlug: 'gal_slug_a',
        updates: { name: 'Funky Footbags', description: '', sortOrder: 'upload_desc', criteriaTags: ['#a'], excludeTags: [] },
      });
      expect(a1.id).toBe('gallery_gal_slug_a_funky_footbags');

      // "Funky-Footbags!" slugifies to the same `funky_footbags` form;
      // (owner, name) UNIQUE accepts it (different name), but id PK collides
      // and the retry loop appends _2.
      const a2 = await svc.createGallery({
        actorMemberId: ownerA, actorIsAdmin: false, ownerMemberId: ownerA,
        ownerSlug: 'gal_slug_a',
        updates: { name: 'Funky-Footbags!', description: '', sortOrder: 'upload_desc', criteriaTags: ['#b'], excludeTags: [] },
      });
      expect(a2.id).toBe('gallery_gal_slug_a_funky_footbags_2');

      // Owner-prefixed: a different owner with the same name does NOT collide.
      const b1 = await svc.createGallery({
        actorMemberId: ownerB, actorIsAdmin: false, ownerMemberId: ownerB,
        ownerSlug: 'gal_slug_b',
        updates: { name: 'Funky Footbags', description: '', sortOrder: 'upload_desc', criteriaTags: ['#c'], excludeTags: [] },
      });
      expect(b1.id).toBe('gallery_gal_slug_b_funky_footbags');
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('member-owned: rejects creation when ownerSlug is missing', async () => {
    const memberId = 'member-gal-noslug';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal_noslug', login_email: 'gns@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-noslug-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.createGallery({
        actorMemberId: memberId, actorIsAdmin: false, ownerMemberId: memberId,
        updates: { name: 'No Slug', description: '', sortOrder: 'upload_desc', criteriaTags: ['#x'], excludeTags: [] },
      })).rejects.toThrow(/Member-owned gallery requires ownerSlug/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });
});

describe('curatorMediaService.deleteGallery', () => {
  it('FH-owned: deletes DB row, cascades tag rows, removes JSON sidecar', async () => {
    const ts = '2026-04-03T00:00:00Z';
    const galleryId = 'gallery_del_fh';
    const db = openDb();
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: SYSTEM_ID, name: 'Del FH', description: '',
      sort_order: 'upload_desc', created_at: ts,
    });
    // Seed a tag link to verify cascade.
    const tagId = insertFreeformTag(db, {
      id: `tag_del_fh_${Date.now()}`,
      tag_normalized: '#del_fh',
      tag_display: '#del_fh',
    });
    insertGalleryCriterionTag(db, galleryId, tagId);
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-del-fh-'));
    // Pre-create a sidecar to verify it gets unlinked.
    await fsp.mkdir(path.join(curatedRoot, 'galleries'), { recursive: true });
    await fsp.writeFile(path.join(curatedRoot, 'galleries', 'del_fh.json'), '{}');
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await svc.deleteGallery({ actorMemberId: ADMIN_ID, actorIsAdmin: true, galleryId });

      const db2 = openDb();
      expect(db2.prepare(`SELECT id FROM member_galleries WHERE id = ?`).get(galleryId)).toBeUndefined();
      expect(db2.prepare(`SELECT gallery_id FROM member_gallery_tags WHERE gallery_id = ?`).get(galleryId)).toBeUndefined();
      db2.close();

      await expect(fsp.access(path.join(curatedRoot, 'galleries', 'del_fh.json'))).rejects.toThrow();
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('member-owned: deletes DB row, cascades tags, does not touch disk', async () => {
    const ts = '2026-04-03T01:00:00Z';
    const memberId = 'member-gal-del-m';
    const galleryId = 'gallery_m_delmember01';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal-del-m', login_email: 'gal-del-m@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: memberId, name: 'Del Mine', description: '',
      sort_order: 'upload_desc', created_at: ts, created_by: memberId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-del-m-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await svc.deleteGallery({ actorMemberId: memberId, actorIsAdmin: false, galleryId });

      const db2 = openDb();
      expect(db2.prepare(`SELECT id FROM member_galleries WHERE id = ?`).get(galleryId)).toBeUndefined();
      db2.close();

      await expect(fsp.access(path.join(curatedRoot, 'galleries'))).rejects.toThrow();
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('rejects unknown gallery with NotFoundError', async () => {
    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-del-404-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.deleteGallery({
        actorMemberId: ADMIN_ID, actorIsAdmin: true, galleryId: 'gallery_does_not_exist_z9_del',
      })).rejects.toThrow(/not found/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });

  it('rejects non-admin non-owner', async () => {
    const ts = '2026-04-03T02:00:00Z';
    const ownerId = 'member-gal-del-authz-owner';
    const otherId = 'member-gal-del-authz-other';
    const galleryId = 'gallery_m_delauthz01';
    const db = openDb();
    for (const [id, slug] of [[ownerId, 'gal-del-own'], [otherId, 'gal-del-other']] as const) {
      insertMember(db, { id, slug, login_email: `${slug}@example.com` });
      insertMemberTierGrant(db, { member_id: id, new_tier_status: 'tier1' });
    }
    insertMemberGallery(db, {
      id: galleryId, owner_member_id: ownerId, name: 'Locked', description: '',
      sort_order: 'upload_desc', created_at: ts, created_by: ownerId,
    });
    db.close();

    const curatedRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'footbag-test-svc-gal-del-authz-'));
    try {
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
        curatedRootDir: curatedRoot,
      });
      await expect(svc.deleteGallery({
        actorMemberId: otherId, actorIsAdmin: false, galleryId,
      })).rejects.toThrow(/Not authorized/);
    } finally {
      await fsp.rm(curatedRoot, { recursive: true, force: true });
    }
  });
});

describe('curatorMediaService.listGalleriesForOwner', () => {
  it('returns only the requested member\'s galleries with itemCount', async () => {
    const ts = '2026-04-04T00:00:00Z';
    const memberId = 'member-gal-list-owner';
    const galleryId = 'gallery_m_listowner01';
    const otherGalleryId = 'gallery_m_listowner02';
    const db = openDb();
    insertMember(db, { id: memberId, slug: 'gal-list-owner', login_email: 'gal-list-owner@example.com' });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: 'tier1' });
    for (const [id, name] of [[galleryId, 'Bravo'], [otherGalleryId, 'Alpha']] as const) {
      insertMemberGallery(db, {
        id, owner_member_id: memberId, name, description: '',
        sort_order: 'upload_desc', created_at: ts, created_by: memberId,
      });
    }
    db.close();

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
    });
    const out = svc.listGalleriesForOwner(memberId);
    expect(out).toHaveLength(2);
    // Sorted by name.
    expect(out[0].name).toBe('Alpha');
    expect(out[1].name).toBe('Bravo');
    for (const g of out) {
      expect(g.itemCount).toBe(0);
      expect(g.criteriaTags).toEqual([]);
    }
  });

  it('returns [] for a member with no galleries', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
    });
    expect(svc.listGalleriesForOwner('nobody-with-galleries')).toEqual([]);
  });
});

describe('the member gallery list page contract', () => {
  /**
   * The list is the one media surface a member without the benefits still
   * reaches, and the page it gets is decided here rather than in the template:
   * where the notice is present the hrefs behind the write controls are absent,
   * so no later reader of this model can draw a control that leads to a form
   * the gate would refuse. The template happens to branch on the notice today,
   * which is why the absent hrefs have to be asserted on the model itself.
   */
  function pageFor(memberId: string, slug: string) {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
    });
    return svcModule.getMemberGalleryListPage(svc, {
      memberKey: slug,
      memberId,
      memberSlug: slug,
      savedFlag: null,
      readCommunityExamples: () => [],
    });
  }

  function seedMember(memberId: string, slug: string, tier: 'tier0' | 'tier1'): void {
    const db = openDb();
    insertMember(db, { id: memberId, slug, login_email: `${slug}@example.com` });
    insertMemberTierGrant(db, { member_id: memberId, new_tier_status: tier });
    db.close();
  }

  it('offers neither write href to a member who no longer holds the benefits', () => {
    seedMember('member-gal-page-t0', 'gal_page_t0', 'tier0');

    const page = pageFor('member-gal-page-t0', 'gal_page_t0');

    expect(page.content.benefitNotice).not.toBeNull();
    expect(page.content.uploadMediaHref).toBeNull();
    // The list itself stays open: the member keeps the read they came for.
    expect(page.content.listHref).toBe('/members/gal_page_t0/galleries');
  });

  it('offers both write hrefs, and no notice, to a member who holds them', () => {
    seedMember('member-gal-page-t1', 'gal_page_t1', 'tier1');

    const page = pageFor('member-gal-page-t1', 'gal_page_t1');

    expect(page.content.benefitNotice).toBeNull();
    expect(page.content.uploadMediaHref).toBe('/members/gal_page_t1/media/upload');
  });

  it('confirms the delete of the one gallery asked for, at the address its list row leads to', () => {
    const memberId = 'member-gal-page-confirm';
    const target = 'gallery_m_confirm_one';
    const bystander = 'gallery_m_confirm_two';
    seedMember(memberId, 'gal_page_confirm', 'tier1');
    const db = openDb();
    for (const [id, name] of [[target, 'Alpha'], [bystander, 'Bravo']] as const) {
      insertMemberGallery(db, {
        id, owner_member_id: memberId, name, description: '',
        sort_order: 'upload_desc', created_at: '2026-04-04T00:00:00Z', created_by: memberId,
      });
    }
    db.close();

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
    });
    const list = svcModule.getMemberGalleryListPage(svc, {
      memberKey: 'gal_page_confirm',
      memberId,
      memberSlug: 'gal_page_confirm',
      savedFlag: null,
      readCommunityExamples: () => [],
    });
    const confirm = svcModule.getMemberGalleryDeleteConfirmPage(svc, {
      memberKey: 'gal_page_confirm', memberId, galleryId: target,
    })!;

    expect(confirm.content.summary.map((f) => f.value)).toEqual(['Alpha', '0']);
    expect(confirm.content.deleteHref).toBe(`/members/gal_page_confirm/galleries/${target}/delete`);
    expect(Object.fromEntries(list.content.galleries.map((g) => [g.id, g.deleteHref]))).toEqual({
      [target]: `/members/gal_page_confirm/galleries/${target}/delete`,
      [bystander]: `/members/gal_page_confirm/galleries/${bystander}/delete`,
    });
  });

  it('refuses the confirmation to the gallery that was created for the member', () => {
    // The Personal Gallery cannot be deleted, so there is no page to confirm it.
    const memberId = 'member-gal-page-default';
    const defaultId = 'gallery_m_default_one';
    seedMember(memberId, 'gal_page_default', 'tier1');
    const db = openDb();
    insertMemberGallery(db, {
      id: defaultId, owner_member_id: memberId, name: 'Personal Gallery', description: '',
      sort_order: 'upload_desc', created_at: '2026-04-04T00:00:00Z', created_by: memberId,
      is_default: 1,
    });
    db.close();

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
    });
    expect(svc.listGalleriesForOwner(memberId).map((g) => [g.id, g.isDefault])).toEqual([[defaultId, true]]);
    expect(svcModule.getMemberGalleryDeleteConfirmPage(svc, {
      memberKey: 'gal_page_default', memberId, galleryId: defaultId,
    })).toBeNull();
  });

  it('teaches only the member who has uploaded nothing', () => {
    const emptyMember = 'member-gal-page-empty';
    const stockedMember = 'member-gal-page-stocked';
    seedMember(emptyMember, 'gal_page_empty', 'tier1');
    seedMember(stockedMember, 'gal_page_stocked', 'tier1');
    const db = openDb();
    insertMemberGallery(db, {
      id: 'gallery_m_stocked_one', owner_member_id: stockedMember, name: 'Alpha', description: '',
      sort_order: 'upload_desc', created_at: '2026-04-04T00:00:00Z', created_by: stockedMember,
    });
    db.close();

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
    });
    const build = (memberId: string, slug: string, calls: string[]) =>
      svcModule.getMemberGalleryListPage(svc, {
        memberKey: slug,
        memberId,
        memberSlug: slug,
        savedFlag: null,
        readCommunityExamples: (limit, backHref) => {
          calls.push(`${limit}:${backHref}`);
          return [];
        },
      });

    const emptyCalls: string[] = [];
    const stockedCalls: string[] = [];
    const emptyPage = build(emptyMember, 'gal_page_empty', emptyCalls);
    const stockedPage = build(stockedMember, 'gal_page_stocked', stockedCalls);

    expect(emptyPage.content.teaching).not.toBeNull();
    expect(stockedPage.content.teaching).toBeNull();
    // The community read is the caller's to perform, and a member with a
    // gallery is never asked for it at all.
    expect(emptyCalls).toEqual(['6:/members/gal_page_empty/galleries']);
    expect(stockedCalls).toEqual([]);
  });

  it('re-renders a refused write with the message, the controls, and no teaching', () => {
    const memberId = 'member-gal-page-error';
    seedMember(memberId, 'gal_page_error', 'tier1');

    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(),
      imageProcessor: makeStubImageProcessor(),
    });
    const page = svcModule.getMemberGalleryListErrorPage(svc, {
      memberKey: 'gal_page_error',
      memberId,
      memberSlug: 'gal_page_error',
      errorMessage: 'Too many galleries created. Try again later.',
    });

    expect(page.content.errorMessage).toBe('Too many galleries created. Try again later.');
    // This member holds the benefits, so the page keeps its share control.
    expect(page.content.uploadMediaHref).toBe('/members/gal_page_error/media/upload');
    expect(page.content.benefitNotice).toBeNull();
    expect(page.content.teaching).toBeNull();
    expect(page.content.savedMessage).toBeNull();
  });
});


describe('curatorMediaService.finalizeTranscodeForJob', () => {
  function makeJobRow(overrides: Partial<import('../../src/db/db').MediaJobRow> = {}): import('../../src/db/db').MediaJobRow {
    return {
      id: `mediajob_finalize_${Math.random().toString(36).slice(2, 10)}`,
      kind: 'curator_video',
      state: 'processing',
      admin_member_id: ADMIN_ID,
      source_video_key: 'pending/job-finalize/source.mp4',
      source_poster_key: 'pending/job-finalize/source-poster.jpg',
      caption: 'finalize-test',
      tags: '#demo_freestyle',
      source_filename: 'clip.mp4',
      external_url: null,
      media_id: null,
      retry_count: 0,
      last_error: null,
      last_attempted_at: '2026-01-01T00:00:00.000Z',
      lease_expires_at: '2099-01-01T00:00:00.000Z',
      expires_at: null,
      created_at: '2026-01-01T00:00:00.000Z',
      created_by: 'admin',
      updated_at: '2026-01-01T00:00:00.000Z',
      updated_by: 'admin',
      version: 1,
      ...overrides,
    };
  }

  // Defect caught: a video uploaded straight to storage loses the external URL
  // the curator gave it, because only the job row carries it to the item.
  it('sets the job\'s external URL on the item it publishes, and leaves it empty when the job has none', async () => {
    const storage = makeStubStorage();
    await storage.put('pending/job-finalize/source.mp4', makeFakeMp4());
    await storage.put('pending/job-finalize/source-poster.jpg', await makeJpegBuffer());
    const svc = svcModule.createCuratorMediaService({
      storage,
      imageProcessor: makeStubImageProcessor(),
      videoTranscoder: fakeTranscoder(storage),
    });
    const withUrl = await svc.finalizeTranscodeForJob(makeJobRow({
      external_url: 'https://example.com/source-article', source_filename: 'external-url-clip.mp4',
    }));
    await storage.put('pending/job-finalize/source.mp4', makeFakeMp4());
    await storage.put('pending/job-finalize/source-poster.jpg', await makeJpegBuffer());
    const without = await svc.finalizeTranscodeForJob(makeJobRow({ source_filename: 'no-external-url-clip.mp4' }));
    const db = openDb();
    try {
      const read = (id: string) => (db.prepare('SELECT external_url FROM media_items WHERE id = ?').get(id) as { external_url: string | null }).external_url;
      expect(read(withUrl.mediaId)).toBe('https://example.com/source-article');
      expect(read(without.mediaId)).toBeNull();
    } finally { db.close(); }
  });

  it('happy path: pulls source from storage, runs transcode + photo, inserts media_items, deletes pending', async () => {
    const storage = makeStubStorage();
    const mp4 = makeFakeMp4();
    const poster = await makeJpegBuffer();
    await storage.put('pending/job-finalize/source.mp4', mp4);
    await storage.put('pending/job-finalize/source-poster.jpg', poster);
    storage.puts.length = 0;
    storage.deletes.length = 0;

    const svc = svcModule.createCuratorMediaService({
      storage,
      imageProcessor: makeStubImageProcessor(),
      videoTranscoder: fakeTranscoder(storage),
    });

    const job = makeJobRow();
    const result = await svc.finalizeTranscodeForJob(job);

    expect(result.mediaId).toMatch(/^media_/);
    // Final puts: video (image-worker side via fake transcoder), poster-display,
    // poster-thumb (service side, in some order).
    const finalKeys = storage.puts.map((p) => p.key);
    expect(finalKeys.some((k) => k.endsWith('-video.mp4'))).toBe(true);
    expect(finalKeys.some((k) => k.endsWith('-poster-display.jpg'))).toBe(true);
    expect(finalKeys.some((k) => k.endsWith('-poster-thumb.jpg'))).toBe(true);
    // Pending sources deleted on success.
    expect(storage.deletes).toContain('pending/job-finalize/source.mp4');
    expect(storage.deletes).toContain('pending/job-finalize/source-poster.jpg');

    const db = openDb();
    try {
      const row = db.prepare(`SELECT * FROM media_items WHERE id = ?`).get(result.mediaId) as Record<string, unknown>;
      expect(row.media_type).toBe('video');
      expect(row.video_platform).toBe('s3');
      expect(row.uploader_member_id).toBe(SYSTEM_ID);
      expect(row.caption).toBe('finalize-test');
      expect(row.source_filename).toBe('clip.mp4');
      const audit = db.prepare(`SELECT * FROM audit_entries WHERE entity_id = ?`).get(result.mediaId) as Record<string, unknown>;
      expect(audit.actor_member_id).toBe(ADMIN_ID);
      expect(audit.action_type).toBe('media.curated_uploaded');
    } finally { db.close(); }
  });

  // Defect caught: when two uploads under one name race past the sign step,
  // the second job's save fails with a database error the curator cannot act
  // on, instead of the sentence naming the file.
  it('names the file when its save meets a name the system member already holds', async () => {
    const storage = makeStubStorage();
    const put = async () => {
      await storage.put('pending/job-finalize/source.mp4', makeFakeMp4());
      await storage.put('pending/job-finalize/source-poster.jpg', await makeJpegBuffer());
    };
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(storage),
    });
    await put();
    await svc.finalizeTranscodeForJob(makeJobRow({ source_filename: 'raced-clip.mp4' }));
    await put();
    const second = svc.finalizeTranscodeForJob(makeJobRow({ source_filename: 'raced-clip.mp4' }));
    await expect(second).rejects.toBeInstanceOf(ValidationError);
    await expect(second).rejects.toThrow('"raced-clip.mp4"');
  });

  // Defect caught: a poster the uploader has to replace is reported like a
  // broken job and raises the operator alarm, or an image worker that is down
  // is passed off as the uploader's bad poster and raises none.
  it('says a poster was refused only when the poster itself is at fault', async () => {
    const { ImageProcessingError } = await import('../../src/adapters/imageProcessingAdapter');
    const attempt = async (poster: Buffer, failure: Error | null) => {
      const storage = makeStubStorage();
      await storage.put('pending/job-finalize/source.mp4', makeFakeMp4());
      await storage.put('pending/job-finalize/source-poster.jpg', poster);
      const svc = svcModule.createCuratorMediaService({
        storage,
        imageProcessor: failure === null
          ? makeStubImageProcessor()
          : { ...makeStubImageProcessor(), processPhoto: async () => { throw failure; } },
        videoTranscoder: fakeTranscoder(storage),
      });
      return svc.finalizeTranscodeForJob(makeJobRow({ source_filename: 'poster-fault.mp4' }))
        .then(() => null, (e: unknown) => e);
    };
    expect(await attempt(Buffer.from('not an image'), null)).toBeInstanceOf(UploadedFileRefusedError);
    const tooSmall = await attempt(await makeJpegBuffer(), new ImageProcessingError('Image is too small', 400));
    expect(tooSmall).toBeInstanceOf(UploadedFileRefusedError);
    expect((tooSmall as Error).message).toBe('Image is too small');
    const down = await attempt(await makeJpegBuffer(), new ImageProcessingError('image worker returned 500: x', 500));
    expect(down).toBeInstanceOf(ImageProcessingError);
  });

  it('deletes the objects it wrote when the upload fails before the media row is committed', async () => {
    // The encoded video and the two poster derivatives are written to their
    // final keys before the row that references them exists, and those keys
    // sit outside the prefix whose lifecycle rule expires abandoned bytes. A
    // retry mints a new media id and new keys, so anything left behind here is
    // referenced by nothing and is never collected.
    const storage = makeStubStorage();
    await storage.put('pending/job-orphan/source.mp4', makeFakeMp4());
    await storage.put('pending/job-orphan/source-poster.jpg', await makeJpegBuffer());
    storage.puts.length = 0;
    storage.deletes.length = 0;
    // Fail the last of the three output uploads: by then the encoded video and
    // the display poster are already written.
    storage.failOnNthPut = 2;

    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(storage),
    });
    const job = makeJobRow({
      id: 'mediajob_orphan',
      source_video_key: 'pending/job-orphan/source.mp4',
      source_poster_key: 'pending/job-orphan/source-poster.jpg',
      source_filename: 'clip-orphan.mp4',
    });

    await expect(svc.finalizeTranscodeForJob(job)).rejects.toThrow(/stub storage failure/);

    const videoKey = storage.puts.map((p) => p.key).find((k) => k.endsWith('-video.mp4'));
    expect(videoKey).toBeDefined();
    const mediaId = videoKey!.split('/').pop()!.replace('-video.mp4', '');
    expect(storage.deletes).toContain(videoKey);
    expect(storage.deletes.some((k) => k.endsWith(`${mediaId}-poster-display.jpg`))).toBe(true);
    expect(storage.deletes.some((k) => k.endsWith(`${mediaId}-poster-thumb.jpg`))).toBe(true);
    expect(await storage.exists(videoKey!)).toBe(false);
    // The sources are untouched: nothing succeeded, and the pending prefix's
    // own expiry owns them either way.
    expect(storage.deletes).not.toContain('pending/job-orphan/source.mp4');
    expect(storage.deletes).not.toContain('pending/job-orphan/source-poster.jpg');
  });

  it('parses space-separated tags and applies them', async () => {
    const storage = makeStubStorage();
    await storage.put('pending/job-finalize-tags/source.mp4', makeFakeMp4());
    await storage.put('pending/job-finalize-tags/source-poster.jpg', await makeJpegBuffer());
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(storage),
    });
    const job = makeJobRow({
      id: 'mediajob_tagtest',
      source_video_key: 'pending/job-finalize-tags/source.mp4',
      source_poster_key: 'pending/job-finalize-tags/source-poster.jpg',
      source_filename: 'clip-tagtest.mp4',
      tags: '#demo_freestyle  #tutorial   #chrome',
    });
    const result = await svc.finalizeTranscodeForJob(job);

    const db = openDb();
    try {
      const tagRows = db.prepare(
        `SELECT t.tag_display FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ? ORDER BY t.tag_display`,
      ).all(result.mediaId) as { tag_display: string }[];
      const displays = tagRows.map((r) => r.tag_display);
      expect(displays).toContain('#demo_freestyle');
      expect(displays).toContain('#tutorial');
      expect(displays).toContain('#chrome');
      // Auto-prepended #curated.
      expect(displays).toContain('#curated');
    } finally { db.close(); }
  });

  it('rejects job kind other than curator_video', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const job = makeJobRow({ kind: 'unknown' as 'curator_video' });
    await expect(svc.finalizeTranscodeForJob(job)).rejects.toThrow(/Unsupported media_jobs.kind/);
  });

  it('rejects job missing source keys', async () => {
    const svc = svcModule.createCuratorMediaService({
      storage: makeStubStorage(), imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const job = makeJobRow({ source_video_key: null });
    await expect(svc.finalizeTranscodeForJob(job)).rejects.toThrow(/missing source keys/);
  });

  it('propagates transcodeFromStorage errors as finalize failures', async () => {
    // Source-video size validation lives on the image worker side (videoMaxBytes
    // gate in src/imageWorker.ts) because the service does not fetch the buffer.
    // The user-visible cap is enforced earlier still at /admin/curator/upload/sign.
    // This test verifies the service propagates whatever error transcodeFromStorage
    // throws (size-rejection, S3 GET failure, ffmpeg failure, S3 PUT failure)
    // rather than swallowing it.
    const storage = makeStubStorage();
    await storage.put('pending/job-transcode-fail/source.mp4', makeFakeMp4());
    await storage.put('pending/job-transcode-fail/source-poster.jpg', await makeJpegBuffer());
    const failingTranscoder: VideoTranscodingAdapter = {
      transcode: async () => ({ bytes: Buffer.from('unused'), outputFormat: 'mp4' }),
      transcodeFromStorage: async () => {
        throw new Error('video worker returned 413: source object exceeds videoMaxBytes');
      },
    };
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: failingTranscoder,
    });
    const job = makeJobRow({
      id: 'mediajob_transcode_fail',
      source_video_key: 'pending/job-transcode-fail/source.mp4',
      source_poster_key: 'pending/job-transcode-fail/source-poster.jpg',
    });
    await expect(svc.finalizeTranscodeForJob(job)).rejects.toThrow(/source object exceeds videoMaxBytes/);
  });

  it('rejects non-image poster', async () => {
    const storage = makeStubStorage();
    await storage.put('pending/job-badposter/source.mp4', makeFakeMp4());
    await storage.put('pending/job-badposter/source-poster.jpg', Buffer.from('not-an-image'));
    const svc = svcModule.createCuratorMediaService({
      storage, imageProcessor: makeStubImageProcessor(), videoTranscoder: fakeTranscoder(),
    });
    const job = makeJobRow({
      id: 'mediajob_badposter',
      source_video_key: 'pending/job-badposter/source.mp4',
      source_poster_key: 'pending/job-badposter/source-poster.jpg',
    });
    await expect(svc.finalizeTranscodeForJob(job)).rejects.toThrow(posterNotAPictureMessage());
  });
});

describe('curatorMediaService: lazy video adapter resolution', () => {
  // Regression: building the service eagerly resolved the video adapter
  // singleton at construction (`getVideoTranscodingAdapter()`), which
  // throws when `INTERNAL_EVENT_SECRET` is unset. That made every read
  // route that calls `buildSvc()` (gallery list, media list, member
  // gallery list) 500 in dev environments running the web server alone
  // without the image worker. The fix is lazy resolution: resolve on
  // first use of `transcode` / `transcodeFromStorage`, not at construction.
  it('does not call getVideoTranscodingAdapter when no video method is invoked', async () => {
    const adapterMod = await import('../../src/adapters/videoTranscodingAdapter');
    const spy = vi.spyOn(adapterMod, 'getVideoTranscodingAdapter')
      .mockImplementation(() => {
        throw new Error('regression: video adapter resolved during construction');
      });
    try {
      // Build the service WITHOUT injecting videoTranscoder. If construction
      // is eager, the spy fires and the test fails.
      const svc = svcModule.createCuratorMediaService({
        storage: makeStubStorage(),
        imageProcessor: makeStubImageProcessor(),
      });
      // Read paths must not trigger the video adapter either.
      svc.listOwnedGalleries();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
