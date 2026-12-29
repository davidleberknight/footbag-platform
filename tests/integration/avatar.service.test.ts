/**
 * Avatar storage lifecycle at the service seam: what is left in object storage
 * when the avatar swap's transaction fails, and when deleting a replaced
 * avatar's objects fails after the swap has committed. Real SQLite, an
 * in-memory storage stub and a stub image processor.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import sharp from 'sharp';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMember } from '../fixtures/factories';
import { expectLoggedError } from '../setup-env';
import type { MediaStorageAdapter } from '../../src/adapters/mediaStorageAdapter';
import type { ImageProcessingAdapter } from '../../src/adapters/imageProcessingAdapter';

const { dbPath } = setTestEnv('4199');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svcModule: typeof import('../../src/services/avatarService');
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let loggerModule: typeof import('../../src/config/logger');

const MEMBER_ID = 'avatar-svc-member-001';
const MEMBER_SLUG = 'avatar_svc_member';
// No members row: the swap's insert fails its foreign key, the way it would
// for an account removed between the request and the write.
const GONE_MEMBER_ID = 'avatar-svc-gone-001';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: MEMBER_ID, slug: MEMBER_SLUG });
  db.close();
  svcModule = await import('../../src/services/avatarService');
  loggerModule = await import('../../src/config/logger');
});

afterAll(() => cleanupTestDb(dbPath));

afterEach(() => vi.restoreAllMocks());

interface StubStorage extends MediaStorageAdapter {
  puts: string[];
  contents: Map<string, Buffer>;
  failDeletes: boolean;
}

function makeStubStorage(): StubStorage {
  const stub: StubStorage = {
    puts: [],
    contents: new Map<string, Buffer>(),
    failDeletes: false,
    async put(key, data) {
      stub.puts.push(key);
      stub.contents.set(key, Buffer.from(data));
    },
    async get(key) {
      const data = stub.contents.get(key);
      if (!data) throw new Error(`stub storage: missing key ${key}`);
      return data;
    },
    async delete(key) {
      await stub.deleteMany([key]);
    },
    async deleteMany(keys) {
      if (stub.failDeletes) throw new Error('stub storage delete failure');
      for (const key of keys) stub.contents.delete(key);
    },
    constructURL(key) { return `/media-store/${key}`; },
    async exists(key) { return stub.contents.has(key); },
    async headSize(key) { return stub.contents.get(key)?.length ?? null; },
    async generatePresignedPutUrl(key) { return `/_stub-presigned-put/${key}`; },
    async generatePresignedGetUrl(key) { return `/_stub-presigned-get/${key}`; },
  };
  return stub;
}

const stubImageProcessor: ImageProcessingAdapter = {
  async processAvatar() {
    return { thumb: Buffer.from('thumb'), display: Buffer.from('display'), widthPx: 300, heightPx: 300 };
  },
  async processPhoto() {
    throw new Error('not used by avatar upload');
  },
};

function jpeg(): Promise<Buffer> {
  return sharp({
    create: { width: 256, height: 256, channels: 3, background: { r: 10, g: 20, b: 30 } },
  }).jpeg().toBuffer();
}

function avatarRows(memberId: string): Array<{ id: string; s3_key_thumb: string; s3_key_display: string }> {
  const conn = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return conn.prepare(
      'SELECT id, s3_key_thumb, s3_key_display FROM media_items WHERE uploader_member_id = ? AND is_avatar = 1',
    ).all(memberId) as Array<{ id: string; s3_key_thumb: string; s3_key_display: string }>;
  } finally {
    conn.close();
  }
}

describe('avatarService.uploadAvatar storage lifecycle', () => {
  it('a failed swap transaction leaves none of the just-stored objects behind', async () => {
    const storage = makeStubStorage();
    const svc = svcModule.createAvatarService({ storage, imageProcessor: stubImageProcessor });

    await expect(
      svc.uploadAvatar(GONE_MEMBER_ID, 'gone_member', await jpeg(), 'gone.jpg'),
    ).rejects.toThrow(/FOREIGN KEY/);

    // Both variants were written before the transaction, then removed.
    expect(storage.puts).toHaveLength(2);
    expect([...storage.contents.keys()]).toEqual([]);
    expect(avatarRows(GONE_MEMBER_ID)).toEqual([]);
  });

  // Defect caught: a write saved together with the photo fails and the new
  // photo stands without it, or its stored files are left behind.
  it('a write made alongside lands with the photo, and its failure takes the photo back', async () => {
    const storage = makeStubStorage();
    const service = svcModule.createAvatarService({ storage, imageProcessor: stubImageProcessor });
    let ran = 0;
    await service.uploadAvatar(MEMBER_ID, MEMBER_SLUG, await jpeg(), 'kept.jpg', { alongside: () => { ran += 1; } });
    expect(ran).toBe(1);
    const kept = avatarRows(MEMBER_ID);
    const files = [...storage.contents.keys()].sort();
    await expect(service.uploadAvatar(MEMBER_ID, MEMBER_SLUG, await jpeg(), 'lost.jpg', {
      alongside: () => { throw new Error('the write beside the photo failed'); },
    })).rejects.toThrow('the write beside the photo failed');
    expect(avatarRows(MEMBER_ID)).toEqual(kept);
    expect([...storage.contents.keys()].sort()).toEqual(files);
  });

  it('a failed clean-up after a failed swap still reports the swap failure, and alarms', async () => {
    // Defect caught: bytes nothing references kept for good, with no sign of it.
    expectLoggedError('orphaned');
    const storage = makeStubStorage();
    storage.failDeletes = true;
    const error = vi.spyOn(loggerModule.logger, 'error');
    const svc = svcModule.createAvatarService({ storage, imageProcessor: stubImageProcessor });

    await expect(
      svc.uploadAvatar(GONE_MEMBER_ID, 'gone_member', await jpeg(), 'gone.jpg'),
    ).rejects.toThrow(/FOREIGN KEY/);
    expect(error.mock.calls.some(([msg]) => /orphaned/.test(String(msg)))).toBe(true);
  });

  it('a replace deletes the replaced objects; a failed delete leaves the new avatar live, and alarms', async () => {
    // Defect caught: a picture the member replaced stays reachable at its old
    // address, and nobody is told to remove it.
    expectLoggedError('replaced avatar');
    const storage = makeStubStorage();
    const svc = svcModule.createAvatarService({ storage, imageProcessor: stubImageProcessor });

    await svc.uploadAvatar(MEMBER_ID, MEMBER_SLUG, await jpeg(), 'one.jpg');
    const [first] = avatarRows(MEMBER_ID);
    expect(first.s3_key_thumb).toBe(`${MEMBER_ID}/detached/${first.id}-thumb.jpg`);

    await svc.uploadAvatar(MEMBER_ID, MEMBER_SLUG, await jpeg(), 'two.jpg');
    const [second] = avatarRows(MEMBER_ID);
    expect(storage.contents.has(first.s3_key_thumb)).toBe(false);
    expect(storage.contents.has(first.s3_key_display)).toBe(false);
    expect(storage.contents.has(second.s3_key_thumb)).toBe(true);
    expect(storage.contents.has(second.s3_key_display)).toBe(true);
    // The profile address is made from the member's name, which an erasure
    // could never take back out of the audit log.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const audited = db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'media.member_uploaded'",
    ).get(second.id) as { metadata_json: string };
    db.close();
    expect(audited.metadata_json).toContain('avatar');
    expect(audited.metadata_json).not.toContain(MEMBER_SLUG);

    storage.failDeletes = true;
    const error = vi.spyOn(loggerModule.logger, 'error');
    await expect(
      svc.uploadAvatar(MEMBER_ID, MEMBER_SLUG, await jpeg(), 'three.jpg'),
    ).resolves.toBeUndefined();
    const rows = avatarRows(MEMBER_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).not.toBe(second.id);
    expect(storage.contents.has(rows[0].s3_key_thumb)).toBe(true);
    expect(error.mock.calls.some(([msg]) => /replaced avatar/.test(String(msg)))).toBe(true);
  });
});
