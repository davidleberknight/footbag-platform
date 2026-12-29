/**
 * Integration tests for the admin curator media list/edit/delete routes.
 *
 * Covers:
 *   GET    /admin/curator/media               (list, filter, pagination)
 *   GET    /admin/curator/media/:id/edit      (edit form)
 *   POST   /admin/curator/media/:id/edit      (apply caption + tags edit)
 *   POST   /admin/curator/media/:id/delete    (hard delete + S3 cleanup)
 *
 * Mirrors admin.curator.upload.routes.test.ts setup: env vars before module
 * imports; image-processing adapter injected with a fake fetch that runs Sharp
 * inline; video transcoding adapter injected with a fake adapter.
 *
 * CSRF posture matches the upload route: SameSite=Lax cookie + POST-only
 * mutations. No token middleware on admin routes.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const TEST_MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-media-admin-list-'));
// Curator photo + video uploads write to /curated/{category}/ in local-adapter
// mode. Redirect that write to a temp directory so tests don't pollute the
// repo's real /curated/.
const TEST_CURATED_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-admin-curator-media-curated-'));

// This suite covers the shape a developer machine runs: the authoring tree is
// writable, so a curator edit rewrites the sidecar next to updating the row.
// setTestEnv turns ALLOW_CURATED_SIDECAR_WRITES on. The database-only shape
// every deployed host runs is pinned separately, in
// admin.curator.media.sidecars-off.routes.test.ts, because the flag is read
// once per process.
const { dbPath } = setTestEnv('4199');
process.env.FOOTBAG_MEDIA_DIR = TEST_MEDIA_DIR;
process.env.FOOTBAG_CURATED_MEDIA_DIR = TEST_MEDIA_DIR;

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: typeof import('../../src/app').createApp;

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import sharp from 'sharp';

import {
  insertMember, createTestSessionJwt, insertCuratorUrlReference, insertMediaFlag, insertMediaItem, insertMediaSource,
  insertSystemConfig, insertWorkQueueItem, youTubeIdFor,
} from '../fixtures/factories';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { defaultSubmitButton } from '../fixtures/defaultSubmitButton';

let resetImageProcessingAdapterForTests: () => void;

const ADMIN_ID    = 'admin-curator-media-001';
const ADMIN_SLUG  = 'curator_admin_media';
const MEMBER_ID   = 'member-curator-media-001';
const MEMBER_SLUG = 'regular_member_media';
const SYSTEM_ID   = 'member_footbag_hacky_media_test';

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID, role: 'member' })}`;
}

async function makeJpeg(): Promise<Buffer> {
  return sharp({ create: { width: 256, height: 256, channels: 3, background: { r: 80, g: 120, b: 160 } } }).jpeg().toBuffer();
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID,  slug: ADMIN_SLUG,  display_name: 'Curator Admin Media', login_email: 'admin-media@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: MEMBER_SLUG, display_name: 'Regular Member Media', login_email: 'member-media@example.com' });
  insertMember(db, { id: SYSTEM_ID, slug: 'footbag_hacky_media', display_name: 'Footbag Hacky', real_name: 'Footbag Hacky', is_system: 1 });
  db.close();

  createApp = await importApp();

  // Inject the image adapter to run Sharp inline (no real worker process).
  const adapterMod = await import('../../src/adapters/imageProcessingAdapter');
  const imgMod = await import('../../src/lib/imageProcessing');
  resetImageProcessingAdapterForTests = adapterMod.resetImageProcessingAdapterForTests;
  const fakeFetch: typeof fetch = async (input, init) => {
    const body = init?.body as Buffer | Uint8Array;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const url = String(input);
    const processed = url.endsWith('/process/photo')
      ? await imgMod.processPhoto(buf)
      : await imgMod.processAvatar(buf);
    return new Response(
      JSON.stringify({
        thumb: processed.thumb.toString('base64'),
        display: processed.display.toString('base64'),
        widthPx: processed.widthPx,
        heightPx: processed.heightPx,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  adapterMod.setImageProcessingAdapterForTests(
    adapterMod.createHttpImageAdapter({ internalSecret: 'test-internal-event-secret', baseUrl: 'http://test-injected', fetchImpl: fakeFetch }),
  );

  // Redirect /curated/ writes to the temp dir so this suite never touches
  // the repo's real /curated/ tree.
  const svcMod = await import('../../src/services/curatorMediaService');
  svcMod.setCuratedRootDirForTests(TEST_CURATED_DIR);
});

afterAll(async () => {
  resetImageProcessingAdapterForTests();
  const svcMod = await import('../../src/services/curatorMediaService');
  svcMod.resetCuratedRootDirForTests();
  cleanupTestDb(dbPath);
  try { fs.rmSync(TEST_MEDIA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(TEST_CURATED_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ── Helper: upload one photo via the existing upload route ──────────────

let uploadCounter = 0;
async function uploadPhotoViaRoute(caption: string, tags: string[]): Promise<string> {
  const app = createApp();
  const jpeg = await makeJpeg();
  // Filename must be unique per upload to satisfy the partial UNIQUE INDEX
  // ux_media_items_source_filename_per_uploader (one active row per uploader+filename).
  const filename = `fixture-${++uploadCounter}-${Date.now()}.jpg`;
  const res = await request(app)
    .post('/admin/curator/upload')
    .set('Cookie', adminCookie())
    .field('mediaType', 'photo')
    .field('newCategory', 'photos')
    .field('caption', caption)
    .field('tags', tags.join(' '))
    .attach('photoFiles', jpeg, filename);
  expect(res.status).toBeLessThan(400);
  // Look up the media row by unique caption to retrieve the new id. Callers
  // build the caption to be unique, so it identifies the row on its own; the
  // assertion says so rather than leaning on an upload-time ordering that a
  // repeated caption would silently resolve at random.
  const db = new BetterSqlite3(dbPath);
  let row: { id: string };
  try {
    row = theOnlyRow<{ id: string }>(db, rowPin('media_items', 'caption = ?', [caption]));
  } finally {
    db.close();
  }
  return row.id;
}

// Moves one upload's stamp an hour into the past, so a sort test sets the
// order it asserts instead of relying on two uploads landing in different
// milliseconds.
function backdateUpload(mediaId: string): void {
  const db = new BetterSqlite3(dbPath);
  try {
    db.prepare(
      `UPDATE media_items SET uploaded_at = strftime('%Y-%m-%dT%H:%M:%fZ', uploaded_at, '-1 hour') WHERE id = ?`,
    ).run(mediaId);
  } finally {
    db.close();
  }
}

// ── GET /admin/curator/media ─────────────────────────────────────────────

describe('GET /admin/curator/media', () => {
  it('unauthenticated -> 302 to /login with returnTo', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/curator/media');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login?returnTo=%2Fadmin%2Fcurator%2Fmedia');
  });

  it('non-admin authenticated -> 403', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/curator/media').set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });

  it('admin authenticated -> 200 with list page shell', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/curator/media').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('/admin/curator/upload');
  });

  it('renders a row for an uploaded item', async () => {
    const caption = `LIST_HAPPY_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await uploadPhotoViaRoute(caption, []);
    const app = createApp();
    const res = await request(app).get('/admin/curator/media').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(caption);
  });

  it('filters by tag query param', async () => {
    const tag = `#filter_route_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const captionMatched = `LIST_FILTER_MATCH_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const captionUnrelated = `LIST_FILTER_OTHER_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await uploadPhotoViaRoute(captionMatched, [tag]);
    await uploadPhotoViaRoute(captionUnrelated, ['#unrelated_tag']);

    const app = createApp();
    const res = await request(app).get(`/admin/curator/media?tag=${encodeURIComponent(tag)}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(captionMatched);
    expect(res.text).not.toContain(captionUnrelated);
  });

  it('default sort is date_desc — most recent uploads appear before older ones', async () => {
    // Two uploads with a guaranteed order: the older one's stamp is moved an
    // hour back, so the order never depends on how fast the uploads ran.
    const olderCaption = `LIST_SORT_OLD_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    backdateUpload(await uploadPhotoViaRoute(olderCaption, []));
    const newerCaption = `LIST_SORT_NEW_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await uploadPhotoViaRoute(newerCaption, []);

    const app = createApp();
    const res = await request(app).get('/admin/curator/media').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    const idxNewer = res.text.indexOf(newerCaption);
    const idxOlder = res.text.indexOf(olderCaption);
    expect(idxNewer).toBeGreaterThan(-1);
    expect(idxOlder).toBeGreaterThan(-1);
    // date_desc: newer caption renders first (smaller index in HTML).
    expect(idxNewer).toBeLessThan(idxOlder);
  });

  it('?sort=date_asc reverses date order', async () => {
    const olderCaption = `LIST_SORTASC_OLD_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    backdateUpload(await uploadPhotoViaRoute(olderCaption, []));
    const newerCaption = `LIST_SORTASC_NEW_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await uploadPhotoViaRoute(newerCaption, []);

    const app = createApp();
    const res = await request(app).get('/admin/curator/media?sort=date_asc').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    const idxNewer = res.text.indexOf(newerCaption);
    const idxOlder = res.text.indexOf(olderCaption);
    // date_asc: older renders before newer.
    expect(idxOlder).toBeLessThan(idxNewer);
  });

  it('?sort=bogus falls back to default date_desc without 422', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/curator/media?sort=bogus').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
  });

  it('renders a sort indicator on the active column', async () => {
    const app = createApp();
    const resDefault = await request(app).get('/admin/curator/media').set('Cookie', adminCookie());
    expect(resDefault.text).toContain('▼');
    const resAsc = await request(app).get('/admin/curator/media?sort=date_asc').set('Cookie', adminCookie());
    expect(resAsc.text).toContain('▲');
  });
});

// ── GET /admin/curator/media/:id/edit ────────────────────────────────────

describe('GET /admin/curator/media/:id/edit', () => {
  it('unauthenticated -> 302 to /login with returnTo', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/curator/media/anything/edit');
    expect(res.status).toBe(302);
  });

  it('non-admin -> 403', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/curator/media/anything/edit').set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });

  it('admin + unknown id -> 404 with not-found message', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/curator/media/media_does_not_exist_xyz/edit').set('Cookie', adminCookie());
    expect(res.status).toBe(404);
    expect(res.text).toMatch(/no curator media item with id.*exists/i);
  });

  it('admin + valid id -> 200 with form prefilled (caption + tags, sans #curated)', async () => {
    const caption = `EDIT_GET_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tag = `#edit_get_tag_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, [tag]);

    const app = createApp();
    const res = await request(app).get(`/admin/curator/media/${mediaId}/edit`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(caption);
    expect(res.text).toContain(tag);
    // The auto-applied #curated tag must not appear in the editable input.
    expect(res.text).not.toMatch(/value="[^"]*#curated/);
  });

  // Defect caught: Enter in a field such as External URL runs the player
  // search instead of saving, so the curator's edit is not saved.
  it('makes Save Changes the edit form\'s default button, ahead of the player search', async () => {
    const mediaId = await uploadPhotoViaRoute(`ENTER_${Math.random().toString(36).slice(2, 8)}`, []);
    const res = await request(createApp()).get(`/admin/curator/media/${mediaId}/edit`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-member-picker-search');
    const formId = /<form id="([^"]+)"[^>]*method="POST"/.exec(res.text)?.[1] ?? '';
    expect(defaultSubmitButton(res.text, formId)?.overridesForm).toBe(false);
  });
});

// ── POST /admin/curator/media/:id/edit ───────────────────────────────────

describe('POST /admin/curator/media/:id/edit', () => {
  it('unauthenticated -> 302', async () => {
    const app = createApp();
    const res = await request(app).post('/admin/curator/media/anything/edit').type('form').send({});
    expect(res.status).toBe(302);
  });

  it('non-admin -> 403', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/admin/curator/media/anything/edit')
      .set('Cookie', memberCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(403);
  });

  it('admin happy path: caption + tags update redirects to list', async () => {
    const initialCaption = `EDIT_POST_INITIAL_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const updatedCaption = `EDIT_POST_UPDATED_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const newTag = `#edit_post_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(initialCaption, ['#initial_tag']);

    const app = createApp();
    const res = await request(app)
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: updatedCaption, tags: newTag });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/curator/media');

    const db = new BetterSqlite3(dbPath);
    const row = db.prepare(`SELECT caption FROM media_items WHERE id = ?`).get(mediaId) as { caption: string };
    expect(row.caption).toBe(updatedCaption);
    db.close();
  });

  // Defect caught: a curator's upload or edit stores a caption with live
  // markup, a control character, CRLF line ends or a decomposed accent.
  it('a curator upload and a curator edit each store the cleaned caption', async () => {
    const marker = `clean${Date.now()}`;
    const res = await request(createApp())
      .post('/admin/curator/upload')
      .set('Cookie', adminCookie())
      .field('mediaType', 'photo')
      .field('newCategory', 'photos')
      .field('caption', `Café <b>${marker}</b>\u0085 up\r\n\r\nnext`)
      .field('tags', '')
      .attach('photoFiles', await makeJpeg(), `${marker}.jpg`);
    expect(res.status).toBeLessThan(400);
    const uploadedCaption = `Café ${marker} up\n\nnext`;
    const db = new BetterSqlite3(dbPath);
    let mediaId: string;
    try {
      mediaId = theOnlyRow<{ id: string }>(db, rowPin('media_items', 'caption = ?', [uploadedCaption])).id;
    } finally {
      db.close();
    }

    const edit = await request(createApp())
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: `<script>x</script>Edited\u0085 ${marker}\r\n\r\nmore`, tags: '' });
    expect(edit.status).toBe(303);
    const after = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const row = after.prepare('SELECT caption FROM media_items WHERE id = ?').get(mediaId) as { caption: string };
      expect(row.caption).toBe(`xEdited ${marker}\n\nmore`);
    } finally {
      after.close();
    }
  });

  it('admin + unknown id -> 404', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/admin/curator/media/media_unknown_xyz/edit')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: 'whatever', tags: '' });
    expect(res.status).toBe(404);
  });

  it('admin + #curated in tags -> 422 with error message', async () => {
    const caption = `EDIT_REJECT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, []);

    const app = createApp();
    const res = await request(app)
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: 'fine', tags: '#curated #ok' });

    expect(res.status).toBe(422);
    expect(res.text).toContain('#curated');
  });

  it('admin + oversized caption -> 422', async () => {
    const caption = `EDIT_OVERSIZE_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, []);

    const app = createApp();
    const res = await request(app)
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: 'x'.repeat(501), tags: '' });

    expect(res.status).toBe(422);
  });
});

// ── POST /admin/curator/media/:id/delete ─────────────────────────────────

describe('POST /admin/curator/media/:id/delete', () => {
  it('unauthenticated -> 302', async () => {
    const app = createApp();
    const res = await request(app).post('/admin/curator/media/anything/delete').type('form').send({});
    expect(res.status).toBe(302);
  });

  it('non-admin -> 403', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/admin/curator/media/anything/delete')
      .set('Cookie', memberCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(403);
  });

  it('admin happy path: deletes row, removes tag links, redirects to list', async () => {
    const caption = `DELETE_HAPPY_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, ['#delete_test']);

    const app = createApp();
    const res = await request(app)
      .post(`/admin/curator/media/${mediaId}/delete`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ confirmed: '1' });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/curator/media');

    const db = new BetterSqlite3(dbPath);
    const row = db.prepare(`SELECT id FROM media_items WHERE id = ?`).get(mediaId);
    expect(row).toBeUndefined();
    const tagRows = db.prepare(`SELECT id FROM media_tags WHERE media_id = ?`).all(mediaId);
    expect(tagRows).toEqual([]);
    db.close();
  });

  it('admin + unknown id -> 404', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/admin/curator/media/media_unknown_xyz/delete')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(404);
  });

  // Defect caught: a member's reported photo is destroyed from the curator's
  // page, with no reason, no decision and no email to anyone.
  it('admin + a member\'s own item -> 404, the item and its open report untouched', async () => {
    const db = new BetterSqlite3(dbPath);
    const mediaId = insertMediaItem(db, { uploader_member_id: MEMBER_ID, caption: 'A member\'s photo' });
    insertMediaFlag(db, { media_id: mediaId, reporter_member_id: ADMIN_ID, reason_code: 'spam' });
    const card = insertWorkQueueItem(db, { task_type: 'media_flag_review', entity_type: 'media_item', entity_id: mediaId, status: 'open' });
    db.close();
    const res = await request(createApp())
      .post(`/admin/curator/media/${mediaId}/delete`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(404);
    const after = new BetterSqlite3(dbPath, { readonly: true });
    expect(after.prepare('SELECT caption FROM media_items WHERE id = ?').get(mediaId)).toEqual({ caption: 'A member\'s photo' });
    expect(after.prepare('SELECT status FROM work_queue_items WHERE id = ?').get(card)).toEqual({ status: 'open' });
    after.close();
  });

  // An item the async upload produced is pointed at by its finished upload job.
  // Deleting the item must keep the job's history and clear its link, never
  // refuse the delete: a refusal leaves every async-uploaded video undeletable.
  it('deletes an item a finished upload job produced, keeping the job with its link cleared', async () => {
    const caption = `DELETE_JOB_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, ['#delete_job_test']);
    const { createMediaJobService } = await import('../../src/services/mediaJobService');
    const jobs = createMediaJobService();
    const { id: jobId } = jobs.createPendingUploadJob({
      kind: 'curator_video',
      adminMemberId: ADMIN_ID,
      sourceVideoKey: 'pending/delete-job/source.mp4',
      sourcePosterKey: 'pending/delete-job/poster.jpg',
      caption,
      tags: '',
      sourceFilename: 'delete-job.mp4',
      expiresAtIso: '2099-01-01T00:00:00.000Z',
    });
    jobs.markPendingTranscode(jobId, ADMIN_ID);
    jobs.claimForProcessing(jobId, '2099-01-01T00:30:00.000Z');
    jobs.markSucceeded(jobId, mediaId);

    const res = await request(createApp())
      .post(`/admin/curator/media/${mediaId}/delete`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(303);

    const db = new BetterSqlite3(dbPath);
    try {
      expect(db.prepare('SELECT id FROM media_items WHERE id = ?').get(mediaId)).toBeUndefined();
      const job = db.prepare('SELECT state, media_id FROM media_jobs WHERE id = ?').get(jobId) as
        { state: string; media_id: string | null };
      expect(job).toEqual({ state: 'succeeded', media_id: null });
    } finally {
      db.close();
    }
  });
});

// ── Sidecar-backed URL-reference routes ──────────────────────────────────
//
// Exercises the runtime sidecar-resolution branch for getEdit / postEdit /
// postDelete. The service factory's curatedRootDir is overridden to a temp
// dir per-suite so the repo's real /curated/ stays untouched.

describe('admin curator media routes — sidecar-backed (URL reference)', () => {
  let curatedRoot: string;
  let restoreFileLevelCuratedRoot: () => void;

  beforeAll(async () => {
    curatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-admin-curator-routes-curated-'));
    const svcMod = await import('../../src/services/curatorMediaService');
    svcMod.setCuratedRootDirForTests(curatedRoot);
    // Restore the file-level override (not null) so subsequent describes
    // continue routing /curated/ writes into TEST_CURATED_DIR.
    // resetCuratedRootDirForTests would leak the next upload (rate-limit
    // test) into the repo's real /curated/.
    restoreFileLevelCuratedRoot = () => svcMod.setCuratedRootDirForTests(TEST_CURATED_DIR);
  });

  afterAll(() => {
    restoreFileLevelCuratedRoot?.();
    try { fs.rmSync(curatedRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function seedSidecarRow(slug: string): { mediaId: string; sidecarPath: string; sidecarFilename: string; videoUrl: string } {
    const db = new BetterSqlite3(dbPath);
    const videoUrl = `https://www.youtube.com/watch?v=${youTubeIdFor(slug)}`;
    const result = insertCuratorUrlReference(db, {
      uploaderMemberId: SYSTEM_ID,
      curatedRoot,
      category: 'freestyle_tricks',
      primarySlug: slug,
      videoUrl,
      videoPlatform: 'youtube',
      videoId: youTubeIdFor(slug),
      caption: `Title for ${slug}`,
      sourceId: 'src_route',
      tags: ['#freestyle', '#trick', `#${slug}`, '#tutorial'],
    });
    db.close();
    return { ...result, videoUrl };
  }

  it('GET edit form for a sidecar-backed item shows URL-reference fields prefilled', async () => {
    const slug = `gete_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { mediaId, videoUrl } = seedSidecarRow(slug);

    const app = createApp();
    const res = await request(app)
      .get(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('URL reference fields');
    expect(res.text).toContain(`value="Title for ${slug}"`);
    expect(res.text).toContain('value="src_route"');
    // Credit is a #player_ tag only, so the form offers no credit control.
    expect(res.text).not.toContain('name="creator"');
    // What the clip is for reaches the form as one of its tags, and the form
    // offers no separate control for it: a second control would be a second
    // place to answer one question, and only the tag reaches a member.
    expect(res.text).toContain('#tutorial');
    expect(res.text).not.toContain('name="tier"');
    // The URL is rendered inside <code>; Handlebars HTML-escapes `=` to
    // `&#x3D;`. Match on the unique YouTube id portion instead.
    expect(res.text).toContain(youTubeIdFor(slug));
    // YouTube: thumbnailUrl input is not rendered (Vimeo-only).
    expect(res.text).not.toContain('name="thumbnailUrl"');
    // Where the authoring tree is written, the page says the edit writes through
    // to the sidecar; a deployed host, which writes none, says nothing of it.
    expect(res.text).toContain('URL reference, sidecar-backed)');
    expect(res.text).toContain('Edits write through to the sidecar JSON');
  });

  // A refused edit of a YouTube item must come back as that item, with its
  // URL-reference fields and what was typed, not as a bare photo form that drops
  // the source and clip-range fields the curator was editing.
  it('a refused edit of a URL-reference item re-renders that item with its fields and the typed values', async () => {
    const slug = `refe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { mediaId } = seedSidecarRow(slug);
    const res = await request(createApp())
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      // #curated is applied automatically and refused as input, which is what
      // makes this edit refused; any typed spelling of a tag is otherwise folded.
      .send({ caption: 'typed caption', tags: '#curated', sourceId: 'src_route', startSeconds: '12', endSeconds: '', externalUrl: '' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Type: <strong>video</strong>');
    expect(res.text).toContain('URL reference fields');
    expect(res.text).toContain('value="typed caption"');
    expect(res.text).toContain('value="12"');
  });

  // Defect caught: a video saved with its hashtags cleared is accepted, or is
  // refused in the words of the file check; or one that never had any can no
  // longer be opened to be given one.
  it('refuses a video saved with no hashtag, on that field, while one that has none still opens and takes one', async () => {
    const { CURATED_VIDEO_HASHTAG_EDIT_MESSAGE } = await import('../../src/services/curatorMediaService');
    const slug = `untage_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { mediaId, sidecarPath } = seedSidecarRow(slug);
    const seedDb = new BetterSqlite3(dbPath);
    seedDb.prepare('DELETE FROM media_tags WHERE media_id = ?').run(mediaId);
    seedDb.close();
    const fileBefore = fs.readFileSync(sidecarPath, 'utf-8');
    const save = (tags: string) => request(createApp())
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: 'typed caption', tags, sourceId: 'src_route', startSeconds: '', endSeconds: '', externalUrl: '' });

    const opened = await request(createApp()).get(`/admin/curator/media/${mediaId}/edit`).set('Cookie', adminCookie());
    expect(opened.status).toBe(200);
    expect(opened.text).toMatch(/id="curator-edit-tags"[^>]*value=""/);

    const refused = await save('');
    expect(refused.status).toBe(422);
    const field = /id="curator-edit-tags"[\s\S]*?<p class="form-field-error" role="alert">([^<]*)</.exec(refused.text);
    expect(field?.[1]).toBe(CURATED_VIDEO_HASHTAG_EDIT_MESSAGE);
    expect(refused.text).toContain('value="typed caption"');
    expect(refused.text).not.toContain('non-empty array');
    expect(fs.readFileSync(sidecarPath, 'utf-8')).toBe(fileBefore);

    expect((await save('#untagged_now_tagged')).status).toBe(303);
  });

  // Defect caught: a clip edited to end before it starts is a server error after
  // the file on disk has already taken the refused range.
  it('refuses an edit whose clip does not end after it starts, leaving the item and its file alone', async () => {
    const slug = `clipe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { mediaId, sidecarPath } = seedSidecarRow(slug);
    const before = fs.readFileSync(sidecarPath, 'utf-8');
    const res = await request(createApp())
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: 'clip caption', tags: '#freestyle', sourceId: 'src_route', startSeconds: '40', endSeconds: '12', externalUrl: '' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('The clip must end after it starts.');
    expect(res.text).toContain('value="40"');
    expect(res.text).toContain('value="12"');
    expect(fs.readFileSync(sidecarPath, 'utf-8')).toBe(before);
    const db = new BetterSqlite3(dbPath);
    try {
      expect(db.prepare('SELECT start_seconds, end_seconds FROM media_items WHERE id = ?').get(mediaId))
        .toEqual({ start_seconds: null, end_seconds: null });
    } finally {
      db.close();
    }
  });

  // Defect caught: a Vimeo thumbnail the pages refuse to load is saved, so the
  // video shows a broken picture; or the refused form throws the typed address
  // away, or draws it as the current thumbnail.
  it('refuses a Vimeo thumbnail the pages cannot show, hands the address back and leaves the item and its file alone', async () => {
    const stored = 'https://i.vimeocdn.com/video/kept_640.jpg';
    const seedDb = new BetterSqlite3(dbPath);
    const { mediaId, sidecarPath } = insertCuratorUrlReference(seedDb, {
      uploaderMemberId: SYSTEM_ID, curatedRoot, category: 'freestyle_tricks', primarySlug: 'vimeo_thumb',
      videoUrl: 'https://vimeo.com/700700701', videoPlatform: 'vimeo', videoId: '700700701',
      caption: 'Vimeo item', thumbnailUrl: stored, sourceId: 'src_route', tags: ['#freestyle'],
    });
    seedDb.close();
    const fileBefore = fs.readFileSync(sidecarPath, 'utf-8');
    const { VIMEO_THUMBNAIL_MESSAGE } = await import('../../src/lib/curatorUrlSidecar');
    const row = () => {
      const db = new BetterSqlite3(dbPath, { readonly: true });
      try { return db.prepare('SELECT caption, thumbnail_url FROM media_items WHERE id = ?').get(mediaId); } finally { db.close(); }
    };
    const save = (thumbnailUrl: string, extra: Record<string, string> = {}) => request(createApp())
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: 'Edited item', tags: '#freestyle', sourceId: 'src_route', thumbnailUrl, startSeconds: '', endSeconds: '', externalUrl: '', ...extra });
    const field = (html: string) => {
      const at = html.search(/<input[^>]*name="thumbnailUrl"/);
      return html.slice(at, html.indexOf('</div>', at));
    };

    for (const typed of ['', 'http://i.vimeocdn.com/video/plain_640.jpg', 'https://example.com/poster.jpg']) {
      const res = await save(typed);
      expect(res.status, typed).toBe(422);
      expect(field(res.text), typed).toContain(`value="${typed}"`);
      expect(field(res.text), typed).toContain(VIMEO_THUMBNAIL_MESSAGE);
      expect(res.text, typed).toContain(`src="${stored}"`);
      if (typed) expect(res.text).not.toContain(`src="${typed}"`);
      expect(row()).toEqual({ caption: 'Vimeo item', thumbnail_url: stored });
      expect(fs.readFileSync(sidecarPath, 'utf-8')).toBe(fileBefore);
    }

    const good = 'https://i.vimeocdn.com/video/new_640.jpg';
    // Looking up a player to credit saves nothing and keeps the typed address.
    const searched = await save(good, { pick: 'search:player', pick_q: 'Regular' });
    expect(searched.status).toBe(200);
    expect(field(searched.text)).toContain(`value="${good}"`);
    expect(row()).toEqual({ caption: 'Vimeo item', thumbnail_url: stored });

    expect((await save(good)).status).toBe(303);
    expect(row()).toEqual({ caption: 'Edited item', thumbnail_url: good });
  });

  function clipPost(mediaId: string, startSeconds: string, endSeconds: string) {
    return request(createApp())
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: 'clip caption', tags: '#freestyle', sourceId: 'src_route', startSeconds, endSeconds, externalUrl: '' });
  }

  function clipRange(mediaId: string): unknown {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      return db.prepare('SELECT start_seconds, end_seconds FROM media_items WHERE id = ?').get(mediaId);
    } finally {
      db.close();
    }
  }

  // Defect caught: a clip time the curator mistyped is a server error, is saved
  // as a different time, or silently clears the bound that was there.
  it('refuses a clip time that is negative, fractional or not a number, on its own field, and leaves the item and its file alone', async () => {
    const slug = `clipt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { mediaId, sidecarPath } = seedSidecarRow(slug);
    expect((await clipPost(mediaId, '10', '40')).status).toBe(303);
    const before = fs.readFileSync(sidecarPath, 'utf-8');
    const refusal = 'A clip starts and ends at a whole number of seconds.';
    const fieldError = `<p class="form-field-error" role="alert">${refusal}</p>`;
    const startField = (html: string) => html.slice(html.indexOf('id="curator-edit-start-seconds"'), html.indexOf('id="curator-edit-end-seconds"'));
    const endField = (html: string) => html.slice(html.indexOf('id="curator-edit-end-seconds"'), html.indexOf('</fieldset>'));

    for (const bad of ['-5', '12.7', 'abc', '20abc', '1e3', '1:30', '99999999999999999999']) {
      const start = await clipPost(mediaId, bad, '40');
      expect(start.status, `start ${bad}`).toBe(422);
      expect(startField(start.text), `start ${bad}`).toContain(fieldError);
      expect(endField(start.text), `start ${bad}`).not.toContain('form-field-error');
      expect(startField(start.text), `start ${bad} typed`).toContain(`value="${bad}"`);

      const end = await clipPost(mediaId, '10', bad);
      expect(end.status, `end ${bad}`).toBe(422);
      expect(endField(end.text), `end ${bad}`).toContain(fieldError);
      expect(startField(end.text), `end ${bad}`).not.toContain('form-field-error');
    }
    const both = await clipPost(mediaId, '-1', 'x');
    expect(startField(both.text)).toContain(fieldError);
    expect(endField(both.text)).toContain(fieldError);

    expect(clipRange(mediaId)).toEqual({ start_seconds: 10, end_seconds: 40 });
    expect(fs.readFileSync(sidecarPath, 'utf-8')).toBe(before);

    // Clearing a bound is how the clip runs from the start or to the end.
    expect((await clipPost(mediaId, '0', '')).status).toBe(303);
    expect(clipRange(mediaId)).toEqual({ start_seconds: 0, end_seconds: null });
    expect((await clipPost(mediaId, '', '')).status).toBe(303);
    expect(clipRange(mediaId)).toEqual({ start_seconds: null, end_seconds: null });
  });

  // Defect caught: a shared link refused for its clip times has already left its
  // file in the authoring folder, which a rebuild would load as a clip.
  it('leaves the authoring folder as it was when a shared link is refused for its clip times', async () => {
    const svcMod = await import('../../src/services/curatorMediaService');
    svcMod.setVideoUrlVerifierForTests(async () => ({ ok: true, status: 200, body: { title: 'clip folder' } }));
    const preview = svcMod.previewNewCuratorGallery('Clip Folder', svcMod.parseTagList('#clip_folder'), '', () => false);
    if ('refusal' in preview) throw new Error(preview.refusal);
    const galleryPreview = svcMod.newGalleryPreviewToken(preview);
    const folder = () => (fs.readdirSync(curatedRoot, { recursive: true }) as string[]).sort();
    const share = (startSeconds: string, endSeconds: string) => request(createApp()).post('/admin/curator/upload').set('Cookie', adminCookie())
      .field('mediaType', 'url_reference').field('videoUrl', 'https://www.youtube.com/watch?v=CLIPFOLDER1')
      .field('startSeconds', startSeconds).field('endSeconds', endSeconds).field('tags', '#clip_folder')
      .field('category', 'demo').field('primarySlug', 'clip_folder')
      .field('galleryName', 'Clip Folder').field('galleryPreview', galleryPreview);
    const before = folder();
    try {
      for (const [start, end] of [['40', '12'], ['-5', ''], ['', '1:30']] as const) {
        expect((await share(start, end)).status, `${start} to ${end}`).toBe(422);
        expect(folder(), `${start} to ${end}`).toEqual(before);
      }
      // The same share with good times does write there, so the folder is the right one.
      expect((await share('12', '40')).status).toBe(303);
      expect(folder().length).toBeGreaterThan(before.length);
    } finally {
      svcMod.resetVideoUrlVerifierForTests();
    }
  });

  it('GET edit form for a DB-direct photo does NOT show URL-reference fields', async () => {
    const caption = `GETED_DBDIRECT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, []);
    const app = createApp();
    const res = await request(app)
      .get(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('URL reference fields');
    expect(res.text).not.toContain('name="creator"');
  });

  it('POST edit on sidecar-backed item rewrites sidecar (caption + source) and redirects with flash', async () => {
    const slug = `poste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { mediaId, sidecarPath } = seedSidecarRow(slug);

    const newCaption = `Edited title ${slug}`;
    // The edit re-attributes the clip to a different source, which has to be a
    // registered one: the column is a foreign key and the service rejects an
    // unknown id as fixable input rather than letting it reach the engine.
    const sourceDb = new BetterSqlite3(dbPath);
    insertMediaSource(sourceDb, 'src_route_edited');
    sourceDb.close();
    const app = createApp();
    const res = await request(app)
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        caption: newCaption,
        tags: `#freestyle #trick #${slug} #demo`,
        // A posted credit field is ignored: credit is a #player_ tag only.
        creator: 'Posted Credit',
        sourceId: 'src_route_edited',
      });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/curator/media');

    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf-8'));
    expect(sidecar.title).toBe(newCaption);
    expect(Object.keys(sidecar)).not.toContain('creator');
    expect(sidecar.sourceId).toBe('src_route_edited');
    // What the clip is for travels as a tag, so an edit changes it the same way
    // it changes any other tag, and the sidecar carries no separate field for it.
    expect(sidecar.tags).toContain('#demo');
    expect(sidecar.tags).not.toContain('#tutorial');
    expect(Object.keys(sidecar)).not.toContain('tier');
  });

  it('POST delete on sidecar-backed item unlinks sidecar and redirects with flash', async () => {
    const slug = `postd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const { mediaId, sidecarPath } = seedSidecarRow(slug);

    const app = createApp();
    const res = await request(app)
      .post(`/admin/curator/media/${mediaId}/delete`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/curator/media');
    expect(fs.existsSync(sidecarPath)).toBe(false);

    const db = new BetterSqlite3(dbPath);
    const row = db.prepare(`SELECT id FROM media_items WHERE id = ?`).get(mediaId);
    expect(row).toBeUndefined();
    db.close();
  });

  it('GET list after a POST edit renders the success banner from flash cookie', async () => {
    const caption = `BANNER_EDIT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, []);
    const app = createApp();
    const agent = request.agent(app);
    const postRes = await agent
      .post(`/admin/curator/media/${mediaId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ caption: `${caption}-edited`, tags: '' });
    expect(postRes.status).toBe(303);
    const res = await agent.get('/admin/curator/media').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Saved.');
    expect(res.text).toContain('seed_fh_curator.py');
    // The message carries a code span, so it goes through the notice's block
    // form: the success treatment wraps the markup rather than escaping it.
    expect(res.text).toMatch(
      /<div class="form-success-banner" role="status">\s*<p>\s*Saved\.[^]*?<code>python scripts\/seed_fh_curator\.py<\/code>[^]*?<\/div>/,
    );
  });

  it('GET list after a POST delete renders the success banner from flash cookie', async () => {
    const caption = `BANNER_DELETE_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, []);
    const app = createApp();
    const agent = request.agent(app);
    const postRes = await agent
      .post(`/admin/curator/media/${mediaId}/delete`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(postRes.status).toBe(303);
    const res = await agent.get('/admin/curator/media').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Deleted.');
  });

  it('GET list without saved query param does NOT render banner', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/admin/curator/media')
      .set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('seed_fh_curator.py');
  });
});

// State-changing curator endpoints (upload / edit / delete) are throttled per
// administrator. The admin role never bypasses this throttle. The bucket is
// shared across upload/edit/delete; this test exercises the limit
// via the edit endpoint since it's the simplest to drive without a fresh
// upload each iteration.
describe('admin curator state-change rate limit', () => {
  it('admin exceeding curator-write rate-limit -> 429 with Retry-After', async () => {
    const caption = `RL_FIXTURE_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaId = await uploadPhotoViaRoute(caption, []);

    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
    const tuneDb = new BetterSqlite3(dbPath);
    insertSystemConfig(tuneDb, {
      config_key: 'curator_write_rate_limit_per_hour',
      value_json: '2',
    });
    tuneDb.close();
    try {
      const app = createApp();
      for (let i = 0; i < 2; i++) {
        const ok = await request(app)
          .post(`/admin/curator/media/${mediaId}/edit`)
          .set('Cookie', adminCookie())
          .type('form')
          .send({ caption: `${caption}-pass-${i}`, tags: '' });
        expect(ok.status).toBe(303);
      }
      const blocked = await request(app)
        .post(`/admin/curator/media/${mediaId}/edit`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ caption: `${caption}-blocked`, tags: '' });
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      rlMod.resetRateLimitForTests();
    }
  });
});
