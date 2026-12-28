/**
 * Integration tests for avatar upload routes.
 *
 * Covers:
 *   POST /members/:memberKey/avatar  — file upload (own profile only)
 *
 * All routes require auth. Each unauthenticated test asserts a 302 redirect to
 * /login with a returnTo param.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const TEST_MEDIA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-media-avatar-'));

// Set env vars BEFORE any module that reads them is imported.
// JWT/SES env vars come from tests/setup-env.ts (per-vitest-worker defaults).
const { dbPath } = setTestEnv('4196');
process.env.FOOTBAG_MEDIA_DIR        = TEST_MEDIA_DIR;
process.env.FOOTBAG_CURATED_MEDIA_DIR = TEST_MEDIA_DIR;

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: typeof import('../../src/app').createApp;

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import sharp from 'sharp';

import {
  PutObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { CreateInvalidationCommand, type CloudFrontClient } from '@aws-sdk/client-cloudfront';

import { insertMember, createTestSessionJwt, completeOnboarding, insertSystemConfig } from '../fixtures/factories';
import { DAMAGED_IMAGE_MESSAGE } from '../../src/lib/imageProcessing';

// imageProcessingAdapter imports config from env.ts, which freezes its
// singleton on first import. Defer those module loads to beforeAll so that
// the FOOTBAG_DB_PATH override above lands first.
let resetImageProcessingAdapterForTests: () => void;

const OWN_ID      = 'avatar-test-own-001';
const OWN_SLUG    = 'avatar_owner';
const OTHER_ID    = 'avatar-test-other-001';
const OTHER_SLUG  = 'avatar_other';

// The address a page renders for the owner's avatar: a per-upload storage key
// under the owner's detached path, then the ?v= version. Group 1 is the media
// id in the key, group 2 the version. Handlebars escapes `=` to `&#x3D;` inside
// attribute values and the browser decodes it, so both forms match.
const OWN_AVATAR_SRC_RE = new RegExp(
  `/media-store/${OWN_ID}/detached/([^"/]+)-(?:thumb|display)\\.jpg\\?v(?:=|&#x3D;)([^"&]+)`,
);

function ownCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OWN_ID })}`;
}

interface AvatarRow { id: string; s3_key_thumb: string; s3_key_display: string }

// The owner's one stored avatar row. Read-only, so the app's own connection
// stays the only writer.
function currentAvatarRow(): AvatarRow {
  const conn = new BetterSqlite3(dbPath, { readonly: true });
  try {
    const rows = conn.prepare(
      'SELECT id, s3_key_thumb, s3_key_display FROM media_items WHERE uploader_member_id = ? AND is_avatar = 1',
    ).all(OWN_ID) as AvatarRow[];
    expect(rows).toHaveLength(1);
    return rows[0];
  } finally {
    conn.close();
  }
}

function otherCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OTHER_ID })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: OWN_ID,   slug: OWN_SLUG,   display_name: 'Avatar Owner',  login_email: 'avatarowner@example.com' });
  completeOnboarding(db, OWN_ID);
  insertMember(db, { id: OTHER_ID, slug: OTHER_SLUG, display_name: 'Avatar Other', login_email: 'avatarother@example.com' });
  completeOnboarding(db, OTHER_ID);

  db.close();

  createApp = await importApp();

  // Defer adapter module loads until after FOOTBAG_DB_PATH has been overridden
  // (these modules import src/config/env which freezes config on first import).
  const adapterMod = await import('../../src/adapters/imageProcessingAdapter');
  const imgMod = await import('../../src/lib/imageProcessing');
  resetImageProcessingAdapterForTests = adapterMod.resetImageProcessingAdapterForTests;

  // Inject an image-processing adapter whose fake fetch invokes the real
  // Sharp pipeline inline. The avatar route tests run in-process and have
  // no real worker to talk to; the adapter code path under test is the
  // production HTTP one. This matches the JwtSigningAdapter / SesAdapter
  // pattern of injecting a fake client at the SDK boundary.
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = init?.body as Buffer | Uint8Array;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    try {
      const processed = await imgMod.processAvatar(buf);
      return new Response(
        JSON.stringify({
          thumb: processed.thumb.toString('base64'),
          display: processed.display.toString('base64'),
          widthPx: processed.widthPx,
          heightPx: processed.heightPx,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    } catch (err) {
      // Mirror the worker: a client-fixable rejection is a 400 with a clear
      // message, so the adapter -> service -> controller path renders 422.
      if (err instanceof imgMod.ImageRejectedError) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw err;
    }
  };
  adapterMod.setImageProcessingAdapterForTests(
    adapterMod.createHttpImageAdapter({ internalSecret: 'test-internal-event-secret', baseUrl: 'http://test-injected', fetchImpl: fakeFetch }),
  );
});

afterAll(() => {
  resetImageProcessingAdapterForTests();
  cleanupTestDb(dbPath);
  try { fs.rmSync(TEST_MEDIA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ── POST /members/:memberKey/avatar ────────────────────────────────────────────

describe('POST /members/:memberKey/avatar -- file upload', () => {
  it('unauthenticated -> 302 to /login returning to the edit page the upload came from', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    // The upload address answers only a post, so sign-in returns to the page
    // that holds the form rather than to an address that would 404.
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Referer', `http://127.0.0.1/members/${OWN_SLUG}/edit`)
      .attach('avatar', validJpeg, 'test.jpg');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/login?returnTo=%2Fmembers%2F${OWN_SLUG}%2Fedit`);
  });

  it('valid JPEG upload -> 303 redirect to profile', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'test.jpg');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${OWN_SLUG}/edit`);
  });

  it('valid upload writes an media.member_uploaded audit row with mediaType avatar', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 1, g: 2, b: 3 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'audited.jpg');
    expect(res.status).toBe(303);

    const db = new BetterSqlite3(dbPath, { readonly: true });
    let rows: Array<{ metadata_json: string }>;
    try {
      rows = db.prepare(
        `SELECT metadata_json FROM audit_entries
          WHERE action_type = 'media.member_uploaded'
            AND actor_member_id = ?
            AND entity_type = 'media_item'`,
      ).all(OWN_ID) as Array<{ metadata_json: string }>;
    } finally {
      db.close();
    }
    const avatarAudits = rows.filter(
      r => (JSON.parse(r.metadata_json) as { mediaType?: string }).mediaType === 'avatar',
    );
    expect(avatarAudits.length).toBeGreaterThanOrEqual(1);
  });

  it('non-image file -> 422 with error', async () => {
    const app = createApp();
    const notAnImage = Buffer.from('not an image');

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', notAnImage, 'test.txt');
    expect(res.status).toBe(422);
    expect(res.text).toContain('Only JPEG and PNG images are accepted');
    // A refused upload takes the same refusal banner as every refused form, beside the
    // success banner the same form shows, not the small per-field text.
    expect(res.text).toContain('<div class="form-error-banner" role="alert">');
  });

  it('no file submitted -> 422 with error', async () => {
    const app = createApp();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain('Please select an image file to upload');
  });

  it('too-small avatar image -> 422 form re-render with a clear inline error (not 503)', async () => {
    const app = createApp();
    const tiny = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', tiny, 'tiny.jpg');
    expect(res.status).toBe(422);
    expect(res.text).toContain('Image is too small');
  });

  // Defect caught: the page a refused picture leaves the member on is at the
  // upload's own address, so its Save button sends the profile there, and the
  // member's changes are lost behind a message about a missing picture.
  it('after a refused picture, the profile form on that page still saves the profile', async () => {
    const app = createApp();
    const refused = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', Buffer.from('not an image'), 'test.txt');
    expect(refused.status).toBe(422);

    const form = refused.text.match(/<form[^>]*id="profileEditForm"[^>]*>/)?.[0] ?? '';
    const action = form.match(/action="([^"]+)"/)?.[1] ?? `/members/${OWN_SLUG}/avatar`;
    const saved = await request(app).post(action).set('Cookie', ownCookie()).type('form').send({
      city: 'Salem', region: 'OR', country: 'USA', birthDay: '14', birthMonth: '3', birthYear: '1978',
      bio: 'Saved after the refusal',
    });
    expect(saved.status).toBe(303);
    const conn = new BetterSqlite3(dbPath, { readonly: true });
    const row = conn.prepare('SELECT bio FROM members WHERE id = ?').get(OWN_ID) as { bio: string };
    conn.close();
    expect(row.bio).toBe('Saved after the refusal');
  });

  // Defect caught: a picture cut short in copying is reported as an outage of
  // the site, so the member keeps sending the same broken file.
  it('a damaged picture -> 422 saying the file is the problem (not 503)', async () => {
    const whole = await sharp({
      create: {
        width: 600, height: 600, channels: 3, background: { r: 9, g: 90, b: 200 },
        noise: { type: 'gaussian', mean: 120, sigma: 40 },
      },
    }).jpeg().toBuffer();
    const res = await request(createApp())
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', whole.subarray(0, Math.floor(whole.length / 2)), 'cut.jpg');
    expect(res.status).toBe(422);
    expect(res.text).toContain(DAMAGED_IMAGE_MESSAGE);
  });

  // Defect caught: a tag a member's own upload creates is recorded as made by
  // an administrator acting for them.
  it('records the member as the maker of the tags their upload creates', async () => {
    const picture = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 4, g: 5, b: 6 } },
    }).jpeg().toBuffer();
    const res = await request(createApp())
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', picture, 'stamped.jpg');
    expect(res.status).toBe(303);
    const conn = new BetterSqlite3(dbPath, { readonly: true });
    const makers = conn.prepare(
      `SELECT t.created_by AS tag_by, t.updated_by AS tag_updated_by, mt.created_by AS link_by, mt.updated_by AS link_updated_by
         FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = ?`,
    ).all(currentAvatarRow().id);
    conn.close();
    expect(makers).toEqual([{ tag_by: OWN_ID, tag_updated_by: OWN_ID, link_by: OWN_ID, link_updated_by: OWN_ID }]);
  });

  // An avatar is cropped square, so it keeps the 4:1 limit rather than the
  // narrower shape a shared photo is held to.
  it('a 3:1 avatar image, too wide for a shared photo, is accepted', async () => {
    const app = createApp();
    const wide = await sharp({
      create: { width: 900, height: 300, channels: 3, background: { r: 0, g: 90, b: 0 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', wide, 'three-to-one.jpg');
    expect(res.status).toBe(303);
  });

  it('extreme-aspect avatar image -> 422 form re-render with a clear inline error', async () => {
    const app = createApp();
    const wide = await sharp({
      create: { width: 1000, height: 200, channels: 3, background: { r: 0, g: 0, b: 255 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', wide, 'wide.jpg');
    expect(res.status).toBe(422);
    expect(res.text).toContain('too long and thin');
  });

  it("another member's avatar upload -> 404", async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', otherCookie())
      .attach('avatar', validJpeg, 'test.jpg');
    expect(res.status).toBe(404);
  });

  it('after upload, profile page shows avatar img tag', async () => {
    const app = createApp();

    // Upload a valid image first.
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const uploadRes = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'avatar.jpg');
    expect(uploadRes.status).toBe(303);

    // Now fetch the profile and check for the avatar image.
    const profileRes = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    expect(profileRes.status).toBe(200);
    expect(profileRes.text).toContain('profile-avatar-img');
  });

  it('rendered avatar URL includes a ?v= cache-bust version', async () => {
    const app = createApp();

    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 0, g: 128, b: 0 } },
    }).jpeg().toBuffer();

    const uploadRes = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'v.jpg');
    expect(uploadRes.status).toBe(303);

    // Profile page: the avatar img src carries a ?v= token equal to the
    // upload's media id, the one cache-bust version every reader agrees on.
    const cacheBustRe = OWN_AVATAR_SRC_RE;

    const profileRes = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    expect(profileRes.status).toBe(200);
    const m = profileRes.text.match(cacheBustRe);
    expect(m, 'profile renders no per-upload avatar address').not.toBeNull();
    expect(m![2]).toBe(m![1]);

    // Edit page — same expectation on the current-avatar thumbnail.
    const editRes = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(editRes.status).toBe(200);
    expect(editRes.text).toMatch(cacheBustRe);
  });

  it('avatar URL version changes when a new avatar is uploaded', async () => {
    const app = createApp();

    const redJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();
    const blueJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 0, g: 0, b: 255 } },
    }).jpeg().toBuffer();

    const extractVersion = (html: string): string | null => {
      const m = html.match(OWN_AVATAR_SRC_RE);
      return m ? m[2] : null;
    };

    await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', redJpeg, 'red.jpg');
    const firstRes = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    const v1 = extractVersion(firstRes.text);
    expect(v1).toBeTruthy();

    await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', blueJpeg, 'blue.jpg');
    const secondRes = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    const v2 = extractVersion(secondRes.text);
    expect(v2).toBeTruthy();

    expect(v2).not.toBe(v1);
  });

  it('authenticated responses carry Cache-Control: private, no-store', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('unauthenticated responses are not marked no-store', async () => {
    const app = createApp();
    // A public page (the IFPA membership hub) for unauthenticated visitors.
    const res = await request(app).get('/ifpa');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBeUndefined();
  });

  it('after upload, edit page shows success flash once and clears it', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 10, g: 10, b: 10 } },
    }).jpeg().toBuffer();

    // Upload sets the signed flash cookie on the redirect response.
    const uploadRes = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'flash.jpg');
    expect(uploadRes.status).toBe(303);
    const flashSet = (uploadRes.get('Set-Cookie') ?? []).find((c: string) =>
      c.startsWith('footbag_flash='),
    );
    expect(flashSet).toBeTruthy();

    // Replay the signed flash cookie with the auth cookie on the profile-edit
    // GET. The filename is embedded in the signed cookie value so the banner
    // shows continuity between "chose flash.jpg" and "updated: flash.jpg".
    const flashValue = flashSet!.split(';')[0];
    const firstGet = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', [ownCookie(), flashValue].join('; '));
    expect(firstGet.status).toBe(200);
    expect(firstGet.text).toContain('Avatar updated: flash.jpg');

    // The same request must clear the flash cookie so a reload does not re-show.
    const setCookies = firstGet.get('Set-Cookie') ?? [];
    expect(setCookies.some((c) => /^footbag_flash=;/.test(c))).toBe(true);

    // Without the cookie, the message must not appear.
    const secondGet = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(secondGet.status).toBe(200);
    expect(secondGet.text).not.toContain('Avatar updated');
  });

  it('upload POST sets a signed flash cookie carrying the filename from multipart info', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 5, g: 5, b: 5 } },
    }).jpeg().toBuffer();

    const uploadRes = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'my-photo.jpg');
    expect(uploadRes.status).toBe(303);

    const setCookies = uploadRes.get('Set-Cookie') ?? [];
    const flashCookie = setCookies.find((c) => c.startsWith('footbag_flash='));
    expect(flashCookie).toBeTruthy();

    // Round-trip the signed cookie through the real read path to confirm
    // the filename survives signing/verification.
    const flashValue = flashCookie!.split(';')[0];
    const editRes = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', [ownCookie(), flashValue].join('; '));
    expect(editRes.status).toBe(200);
    expect(editRes.text).toContain('Avatar updated: my-photo.jpg');
  });

  // The avatar cap is AVATAR_MAX_BYTES, 5 MB. Busboy truncates a part at the
  // cap and ends it normally, so the refusal must come from the parser's
  // limit signal: counting the delivered bytes never exceeds the cap, and the
  // member would be told their photo was the wrong type instead of too large.
  it('avatar one byte over the 5 MB cap is refused as too large, not as the wrong file type', async () => {
    const app = createApp();
    const tooBig = Buffer.alloc(5 * 1024 * 1024 + 1, 0);
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', tooBig, 'huge.jpg');
    expect(res.status).toBe(422);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).toContain('Maximum size is 5 MB');
    expect(res.text).not.toContain('Only JPEG and PNG images are accepted.');
  });

  it('avatar exactly at the 5 MB cap is not refused as too large', async () => {
    const app = createApp();
    // Zero bytes at the cap: within the size limit, so the refusal it earns is
    // the file-type one, never the size one.
    const atCap = Buffer.alloc(5 * 1024 * 1024, 0);
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', atCap, 'exact.jpg');
    expect(res.status).toBe(422);
    expect(res.text).toContain('Only JPEG and PNG images are accepted.');
    expect(res.text).not.toContain('Maximum size is 5 MB');
  });

  it('tampered avatar flash cookie yields no banner', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 9, g: 9, b: 9 } },
    }).jpeg().toBuffer();
    const uploadRes = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'tamper.jpg');
    expect(uploadRes.status).toBe(303);
    const flashSet = (uploadRes.get('Set-Cookie') ?? []).find((c: string) =>
      c.startsWith('footbag_flash='),
    );
    expect(flashSet).toBeTruthy();
    // Corrupt the trailing signature bytes so cookie-parser's HMAC check fails;
    // the value drops from req.signedCookies and the success banner must not show.
    const flashValue = flashSet!.split(';')[0];
    const tampered = `${flashValue.slice(0, -4)}AAAA`;
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', [ownCookie(), tampered].join('; '));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Avatar updated');
  });
});

// ── POST /members/:memberKey/avatar via the S3 storage adapter ────────────────
//
// The same controller code path runs against `createS3MediaStorageAdapter`
// with an injected fake S3Client. This proves the controller contract
// (?v= cache-bust, /media-store/{key} URL shape, two PutObjects per upload) is
// preserved when the storage seam swaps from local fs to S3.

describe('POST /members/:memberKey/avatar -- s3 adapter parity', () => {
  let s3Puts: PutObjectCommand[];
  let s3Store: Map<string, Buffer>;
  let invalidatedPaths: string[];
  let resetMediaStorageAdapterForTests: () => void;

  beforeAll(async () => {
    s3Puts = [];
    s3Store = new Map<string, Buffer>();
    invalidatedPaths = [];
    const fakeCloudFront = {
      send: async (cmd: unknown): Promise<unknown> => {
        if (cmd instanceof CreateInvalidationCommand) {
          invalidatedPaths.push(...(cmd.input.InvalidationBatch?.Paths?.Items ?? []));
          return {};
        }
        throw new Error('unexpected CloudFront command');
      },
    } as unknown as CloudFrontClient;
    const fakeS3: S3Client = {
      send: async (cmd: unknown): Promise<unknown> => {
        if (cmd instanceof PutObjectCommand) {
          s3Puts.push(cmd);
          const body = cmd.input.Body as Buffer | Uint8Array;
          s3Store.set(
            `${cmd.input.Bucket}/${cmd.input.Key}`,
            Buffer.isBuffer(body) ? body : Buffer.from(body),
          );
          return {};
        }
        if (cmd instanceof DeleteObjectCommand) {
          s3Store.delete(`${cmd.input.Bucket}/${cmd.input.Key}`);
          return {};
        }
        if (cmd instanceof HeadObjectCommand) {
          if (s3Store.has(`${cmd.input.Bucket}/${cmd.input.Key}`)) return {};
          const err = new Error('Not Found');
          err.name = 'NotFound';
          throw err;
        }
        throw new Error('unexpected S3 command');
      },
    } as unknown as S3Client;

    const photoMod = await import('../../src/adapters/mediaStorageAdapter');
    resetMediaStorageAdapterForTests = photoMod.resetMediaStorageAdapterForTests;
    photoMod.setMediaStorageAdapterForTests(
      photoMod.createS3MediaStorageAdapter({
        bucket: 'test-bucket',
        s3Client: fakeS3,
        cloudFrontClient: fakeCloudFront,
        distributionId: 'E2AVATARTEST01',
      }),
    );
  });

  afterAll(() => {
    resetMediaStorageAdapterForTests();
  });

  it('valid JPEG upload sends two PutObjectCommands with immutable Cache-Control', async () => {
    s3Puts.length = 0;
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 7, g: 7, b: 7 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'test.jpg');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${OWN_SLUG}/edit`);

    // Both objects sit at the keys the stored row names, and those keys carry
    // the row's own media id, so the address is unique to this upload.
    const row = currentAvatarRow();
    const keys = s3Puts.map((p) => p.input.Key);
    expect(row.s3_key_thumb).toBe(`${OWN_ID}/detached/${row.id}-thumb.jpg`);
    expect(row.s3_key_display).toBe(`${OWN_ID}/detached/${row.id}-display.jpg`);
    expect(keys.sort()).toEqual([row.s3_key_display, row.s3_key_thumb].sort());
    for (const cmd of s3Puts) {
      expect(cmd.input.Bucket).toBe('test-bucket');
      expect(cmd.input.ContentType).toBe('image/jpeg');
      expect(cmd.input.CacheControl).toBe('public, max-age=31536000, immutable');
    }
  });

  it('rendered avatar URL shape (/media-store/{key}?v=) matches the local-adapter contract', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 30, g: 60, b: 90 } },
    }).jpeg().toBuffer();

    const uploadRes = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', validJpeg, 'shape.jpg');
    expect(uploadRes.status).toBe(303);

    const profileRes = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    expect(profileRes.status).toBe(200);
    expect(profileRes.text).toMatch(OWN_AVATAR_SRC_RE);
  });

  it('avatar URL version changes when a new avatar is uploaded (s3 path)', async () => {
    const app = createApp();
    const redJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 200, g: 0, b: 0 } },
    }).jpeg().toBuffer();
    const blueJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 0, g: 0, b: 200 } },
    }).jpeg().toBuffer();

    const extractVersion = (html: string): string | null => {
      const m = html.match(OWN_AVATAR_SRC_RE);
      return m ? m[2] : null;
    };

    await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', redJpeg, 'red.jpg');
    const v1 = extractVersion(
      (
        await request(app)
          .get(`/members/${OWN_SLUG}`)
          .set('Cookie', ownCookie())
      ).text,
    );

    await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', blueJpeg, 'blue.jpg');
    const v2 = extractVersion(
      (
        await request(app)
          .get(`/members/${OWN_SLUG}`)
          .set('Cookie', ownCookie())
      ).text,
    );

    expect(v1).toBeTruthy();
    expect(v2).toBeTruthy();
    expect(v2).not.toBe(v1);
  });

  it('replacing an avatar deletes the replaced objects and clears their addresses from the edge cache', async () => {
    const app = createApp();
    const jpeg = (r: number) => sharp({
      create: { width: 256, height: 256, channels: 3, background: { r, g: 10, b: 10 } },
    }).jpeg().toBuffer();

    const first = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', await jpeg(40), 'first.jpg');
    expect(first.status).toBe(303);
    const old = currentAvatarRow();
    expect(s3Store.has(`test-bucket/${old.s3_key_thumb}`)).toBe(true);
    invalidatedPaths.length = 0;

    const second = await request(app)
      .post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie())
      .attach('avatar', await jpeg(90), 'second.jpg');
    expect(second.status).toBe(303);
    const now = currentAvatarRow();

    // A fresh key per upload: the new picture never overwrites the old address.
    expect(now.s3_key_thumb).not.toBe(old.s3_key_thumb);
    expect(s3Store.has(`test-bucket/${now.s3_key_thumb}`)).toBe(true);
    expect(s3Store.has(`test-bucket/${now.s3_key_display}`)).toBe(true);
    // The replaced objects are gone from storage and from the edge cache,
    // with every ?v= variant, and nothing of the new upload was cleared.
    expect(s3Store.has(`test-bucket/${old.s3_key_thumb}`)).toBe(false);
    expect(s3Store.has(`test-bucket/${old.s3_key_display}`)).toBe(false);
    const cleared = (key: string): boolean => invalidatedPaths.some((p) => `/media-store/${key}`.startsWith(p.replace(/\*$/, '')));
    expect(cleared(old.s3_key_thumb)).toBe(true);
    expect(cleared(old.s3_key_display)).toBe(true);
    expect(cleared(now.s3_key_thumb)).toBe(false);
    expect(cleared(now.s3_key_display)).toBe(false);
  });
});

// Avatar upload was unlimited per session, allowing
// image-worker resource exhaustion + unbounded S3 write cost. Limit gates
// the controller before busboy parses the multipart body.
describe('POST /members/:memberKey/avatar -- rate limit', () => {
  it('member exceeding avatar-upload rate-limit -> 429 with Retry-After', async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
    const tuneDb = new BetterSqlite3(dbPath);
    insertSystemConfig(tuneDb, {
      config_key: 'avatar_upload_rate_limit_per_hour',
      value_json: '2',
    });
    tuneDb.close();
    try {
      const app = createApp();
      const validJpeg = await sharp({
        create: { width: 256, height: 256, channels: 3, background: { r: 0, g: 200, b: 0 } },
      }).jpeg().toBuffer();
      for (let i = 0; i < 2; i++) {
        const ok = await request(app)
          .post(`/members/${OWN_SLUG}/avatar`)
          .set('Cookie', ownCookie())
          .attach('avatar', validJpeg, `r${i}.jpg`);
        expect(ok.status).toBe(303);
      }
      const blocked = await request(app)
        .post(`/members/${OWN_SLUG}/avatar`)
        .set('Cookie', ownCookie())
        .attach('avatar', validJpeg, 'r3.jpg');
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      rlMod.resetRateLimitForTests();
    }
  });
});
