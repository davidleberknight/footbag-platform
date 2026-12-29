/**
 * Integration tests for a member's profile photo, which the one Save on Edit
 * Profile stores with the rest of the profile.
 *
 * Covers:
 *   POST /members/:memberKey/edit with a photo chosen (own profile only)
 *
 * The route requires auth. The unauthenticated test asserts a 302 redirect to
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
import type { Response, Test } from 'supertest';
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
import { STORAGE_FAILURE_LOG, whileStorageRefuses } from '../fixtures/failingMediaStorage';
import { expectLoggedError } from '../setup-env';

// imageProcessingAdapter imports config from env.ts, which freezes its
// singleton on first import. Defer those module loads to beforeAll so that
// the FOOTBAG_DB_PATH override above lands first.
let resetImageProcessingAdapterForTests: () => void;
// The adapter the suite installs. A case that swaps in another puts this one
// back, never the getter's, which only forwards to whatever is installed.
let imageAdapter: import('../../src/adapters/imageProcessingAdapter').ImageProcessingAdapter;
// The refusal sentences, read from the services that own them for the same reason.
let AVATAR_TOO_LARGE_MESSAGE: string;
let AVATAR_NOT_A_PICTURE_MESSAGE: string;
let PHOTO_REFUSED_PREFIX: string;
let CHOOSE_PHOTO_AGAIN: string;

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
  ({ AVATAR_TOO_LARGE_MESSAGE, AVATAR_NOT_A_PICTURE_MESSAGE } = await import('../../src/services/avatarService'));
  ({ PHOTO_REFUSED_PREFIX, CHOOSE_PHOTO_AGAIN } = await import('../../src/services/memberService'));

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
  imageAdapter = adapterMod.createHttpImageAdapter({
    internalSecret: 'test-internal-event-secret', baseUrl: 'http://test-injected', fetchImpl: fakeFetch,
  });
  adapterMod.setImageProcessingAdapterForTests(imageAdapter);
});

afterAll(() => {
  resetImageProcessingAdapterForTests();
  cleanupTestDb(dbPath);
  try { fs.rmSync(TEST_MEDIA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

// What the form posts beside the picture: the mandatory fields, as it pre-fills them.
const PROFILE_FIELDS = {
  city: 'Portland', region: 'OR', country: 'USA', birthDay: '14', birthMonth: '3', birthYear: '1978',
};

/**
 * One Save of Edit Profile with a picture chosen, posted as the browser posts
 * it: multipart, the picture first because its section comes first, and a field
 * that repeats sent once for each of its values.
 */
function saveWithPicture(
  app: ReturnType<typeof createApp>,
  picture: Buffer,
  filename: string,
  opts: { cookie?: string; fields?: Record<string, string | string[]> } = {},
): Test {
  const post = request(app)
    .post(`/members/${OWN_SLUG}/edit`)
    .set('Cookie', opts.cookie ?? ownCookie())
    .attach('avatar', picture, filename);
  for (const [name, value] of Object.entries({ ...PROFILE_FIELDS, ...opts.fields })) {
    for (const one of [value].flat()) post.field(name, one);
  }
  return post;
}

function picture(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({ create: { width: 256, height: 256, channels: 3, background: { r, g, b } } }).jpeg().toBuffer();
}

function readOwn<T>(sql: string): T[] {
  const conn = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return conn.prepare(sql).all(OWN_ID) as T[];
  } finally {
    conn.close();
  }
}

/** Everything a Save can move for the owner, so a refusal can be shown to move none of it. */
function ownState(): unknown {
  return {
    member: readOwn('SELECT * FROM members WHERE id = ?'),
    links: readOwn('SELECT label, url FROM member_links WHERE member_id = ? ORDER BY sort_order'),
    avatars: readOwn('SELECT id, s3_key_thumb FROM media_items WHERE uploader_member_id = ? AND is_avatar = 1'),
    audits: readOwn('SELECT id FROM audit_entries WHERE actor_member_id = ? ORDER BY id'),
    files: fs.readdirSync(TEST_MEDIA_DIR, { recursive: true, encoding: 'utf8' }).sort(),
  };
}

const inputTag = (html: string, name: string, type = ''): string =>
  html.match(/<input\b[^>]*>/g)?.filter((t) => t.includes(`name="${name}"`) && t.includes(type)).join('') ?? '';

/** The Avatar section of the page, where a refused picture's message belongs. */
function avatarSection(html: string): string {
  return html.match(/<fieldset class="form-fieldset">\s*<legend>Avatar<\/legend>[\s\S]*?<\/fieldset>/)?.[0] ?? '';
}

// ── POST /members/:memberKey/edit with a photo ─────────────────────────────────

describe('POST /members/:memberKey/edit -- file upload', () => {
  it('unauthenticated -> 302 to /login returning to the edit page the upload came from', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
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

    const res = await saveWithPicture(app, validJpeg, 'test.jpg');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${OWN_SLUG}`);
  });

  it('valid upload writes an media.member_uploaded audit row with mediaType avatar', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 1, g: 2, b: 3 } },
    }).jpeg().toBuffer();

    const res = await saveWithPicture(app, validJpeg, 'audited.jpg');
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

    const res = await saveWithPicture(app, notAnImage, 'test.txt');
    expect(res.status).toBe(422);
    expect(avatarSection(res.text)).toContain(AVATAR_NOT_A_PICTURE_MESSAGE);
    // A refused upload takes the same refusal banner as every refused form,
    // not the small per-field text.
    expect(avatarSection(res.text)).toContain('<div class="form-error-banner" role="alert">');
  });

  // Defect caught: a Save with no photo chosen is refused, or takes the
  // member's present photo away. An untouched file input sends a part with an
  // empty file name.
  it('no file chosen -> the profile is saved and the photo on file stays', async () => {
    const app = createApp();
    expect((await saveWithPicture(app, await picture(20, 30, 40), 'kept.jpg')).status).toBe(303);
    const before = currentAvatarRow();
    const boundary = 'untouched-file-input';
    const field = (name: string, value: string): string =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
      .send(`--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename=""\r\n`
        + 'Content-Type: application/octet-stream\r\n\r\n\r\n'
        + Object.entries({ ...PROFILE_FIELDS, bio: 'Saved without a photo' }).map(([n, v]) => field(n, v)).join('')
        + `--${boundary}--\r\n`);
    expect(res.status).toBe(303);
    expect(readOwn('SELECT bio FROM members WHERE id = ?')).toEqual([{ bio: 'Saved without a photo' }]);
    expect(currentAvatarRow()).toEqual(before);
  });

  it('too-small avatar image -> 422 form re-render with a clear inline error (not 503)', async () => {
    const app = createApp();
    const tiny = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const res = await saveWithPicture(app, tiny, 'tiny.jpg');
    expect(res.status).toBe(422);
    expect(res.text).toContain('Image is too small');
  });

  // Defect caught: the page a refused picture leaves the member on sends its
  // Save somewhere that does not store the profile, and the member's changes
  // are lost.
  it('after a refused picture, the profile form on that page still saves the profile', async () => {
    const app = createApp();
    const refused = await saveWithPicture(app, Buffer.from('not an image'), 'test.txt');
    expect(refused.status).toBe(422);

    const form = refused.text.match(/<form[^>]*id="profileEditForm"[^>]*>/)?.[0] ?? '';
    const action = form.match(/action="([^"]+)"/)?.[1] ?? '/no-action-on-the-form';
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
    const res = await saveWithPicture(createApp(), whole.subarray(0, Math.floor(whole.length / 2)), 'cut.jpg');
    expect(res.status).toBe(422);
    expect(res.text).toContain(DAMAGED_IMAGE_MESSAGE);
  });

  // Defect caught: a tag a member's own upload creates is recorded as made by
  // an administrator acting for them.
  it('records the member as the maker of the tags their upload creates', async () => {
    const picture = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 4, g: 5, b: 6 } },
    }).jpeg().toBuffer();
    const res = await saveWithPicture(createApp(), picture, 'stamped.jpg');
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

    const res = await saveWithPicture(app, wide, 'three-to-one.jpg');
    expect(res.status).toBe(303);
  });

  it('extreme-aspect avatar image -> 422 form re-render with a clear inline error', async () => {
    const app = createApp();
    const wide = await sharp({
      create: { width: 1000, height: 200, channels: 3, background: { r: 0, g: 0, b: 255 } },
    }).jpeg().toBuffer();

    const res = await saveWithPicture(app, wide, 'wide.jpg');
    expect(res.status).toBe(422);
    expect(res.text).toContain('too long and thin');
  });

  it("another member's avatar upload -> 404", async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const res = await saveWithPicture(app, validJpeg, 'test.jpg', { cookie: otherCookie() });
    expect(res.status).toBe(404);
  });

  it('after upload, profile page shows avatar img tag', async () => {
    const app = createApp();

    // Upload a valid image first.
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 255, g: 0, b: 0 } },
    }).jpeg().toBuffer();

    const uploadRes = await saveWithPicture(app, validJpeg, 'avatar.jpg');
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

    const uploadRes = await saveWithPicture(app, validJpeg, 'v.jpg');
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

    await saveWithPicture(app, redJpeg, 'red.jpg');
    const firstRes = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    const v1 = extractVersion(firstRes.text);
    expect(v1).toBeTruthy();

    await saveWithPicture(app, blueJpeg, 'blue.jpg');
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

  it('after upload, the profile shows the success flash once and clears it', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 10, g: 10, b: 10 } },
    }).jpeg().toBuffer();

    // Upload sets the signed flash cookie on the redirect response.
    const uploadRes = await saveWithPicture(app, validJpeg, 'flash.jpg');
    expect(uploadRes.status).toBe(303);
    const flashSet = (uploadRes.get('Set-Cookie') ?? []).find((c: string) =>
      c.startsWith('footbag_flash='),
    );
    expect(flashSet).toBeTruthy();

    // Replay the signed flash cookie with the auth cookie on the page the save
    // redirects to.
    const flashValue = flashSet!.split(';')[0];
    const firstGet = await request(app)
      .get(uploadRes.headers.location)
      .set('Cookie', [ownCookie(), flashValue].join('; '));
    expect(firstGet.status).toBe(200);
    expect(firstGet.text).toContain('class="form-success-banner"');

    // The same request must clear the flash cookie so a reload does not re-show.
    const setCookies = firstGet.get('Set-Cookie') ?? [];
    expect(setCookies.some((c) => /^footbag_flash=;/.test(c))).toBe(true);

    // Without the cookie, the message must not appear.
    const secondGet = await request(app)
      .get(uploadRes.headers.location)
      .set('Cookie', ownCookie());
    expect(secondGet.status).toBe(200);
    expect(secondGet.text).not.toContain('class="form-success-banner"');
  });

  // Defect caught: the photo is recorded under a garbled, missing or
  // unboundedly long file name.
  it('records the filename from multipart info, accents kept and held to 120 characters', async () => {
    const app = createApp();
    const recorded = (): string[] => readOwn<{ source_filename: string }>(
      'SELECT source_filename FROM media_items WHERE uploader_member_id = ? AND is_avatar = 1',
    ).map((r) => r.source_filename);

    expect((await saveWithPicture(app, await picture(5, 5, 5), 'Müller Žižkov.jpg')).status).toBe(303);
    expect(recorded()).toEqual(['Müller Žižkov.jpg']);

    expect((await saveWithPicture(app, await picture(6, 6, 6), `${'n'.repeat(200)}.jpg`)).status).toBe(303);
    expect(recorded()).toEqual(['n'.repeat(120)]);
  });

  // The avatar cap is AVATAR_MAX_BYTES, 5 MB. Busboy truncates a part at the
  // cap and ends it normally, so the refusal must come from the parser's
  // limit signal: counting the delivered bytes never exceeds the cap, and the
  // member would be told their photo was the wrong type instead of too large.
  it('avatar one byte over the 5 MB cap is refused as too large, not as the wrong file type', async () => {
    const app = createApp();
    const tooBig = Buffer.alloc(5 * 1024 * 1024 + 1, 0);
    const res = await saveWithPicture(app, tooBig, 'huge.jpg');
    expect(res.status).toBe(422);
    expect(res.headers.location).toBeUndefined();
    expect(avatarSection(res.text)).toContain(AVATAR_TOO_LARGE_MESSAGE);
    expect(res.text).not.toContain(AVATAR_NOT_A_PICTURE_MESSAGE);
  });

  it('avatar exactly at the 5 MB cap is not refused as too large', async () => {
    const app = createApp();
    // Zero bytes at the cap: within the size limit, so the refusal it earns is
    // the file-type one, never the size one.
    const atCap = Buffer.alloc(5 * 1024 * 1024, 0);
    const res = await saveWithPicture(app, atCap, 'exact.jpg');
    expect(res.status).toBe(422);
    expect(avatarSection(res.text)).toContain(AVATAR_NOT_A_PICTURE_MESSAGE);
    expect(res.text).not.toContain(AVATAR_TOO_LARGE_MESSAGE);
  });

  it('tampered flash cookie after a photo yields no banner', async () => {
    const app = createApp();
    const validJpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 9, g: 9, b: 9 } },
    }).jpeg().toBuffer();
    const uploadRes = await saveWithPicture(app, validJpeg, 'tamper.jpg');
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
      .get(uploadRes.headers.location)
      .set('Cookie', [ownCookie(), tampered].join('; '));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('class="form-success-banner"');
  });
});

describe('the one Save on Edit Profile', () => {
  // Two public literal addresses, so the link check stays offline.
  const LINK_ONE = 'https://93.184.216.34/';
  const LINK_TWO = 'https://198.51.100.7/';
  /** Every kind of field the form sends, repeated ones as the browser sends them. */
  const TYPED = {
    bio: 'Typed beside the photo', city: 'Typedville', region: 'US-WA', phone: '555-0123',
    showGender: ['0', '1'], gender: 'female', searchable: '0', showCompetitiveResults: '0',
    link_label: ['First Site', 'Second Site', ''], link_url: [LINK_ONE, LINK_TWO, ''],
  };

  function expectTypedBack(html: string): void {
    expect(html).toContain(`>${TYPED.bio}</textarea>`);
    expect(inputTag(html, 'city')).toContain('value="Typedville"');
    expect(inputTag(html, 'phone')).toContain('value="555-0123"');
    expect(html).toMatch(/<option value="US-WA"[^>]*selected/);
    expect(inputTag(html, 'gender', 'value="female"')).toContain('checked');
    expect(inputTag(html, 'showGender', 'checkbox')).toContain('checked');
    expect(inputTag(html, 'searchable', 'checkbox')).not.toContain('checked');
    expect(inputTag(html, 'showCompetitiveResults', 'checkbox')).not.toContain('checked');
    for (const label of ['First Site', 'Second Site']) expect(inputTag(html, 'link_label')).toContain(`value="${label}"`);
  }

  // Defect caught: the photo has a form or a button of its own again, so
  // pressing it reloads the page without what was typed; the form drops the
  // photo by posting it as plain text; or Enter presses something but Save.
  it('is the only button of the only form, which carries the photo', async () => {
    const res = await request(createApp()).get(`/members/${OWN_SLUG}/edit`).set('Cookie', ownCookie());
    const form = res.text.match(/<form\b[^>]*id="profileEditForm"[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(form).toContain(`action="/members/${OWN_SLUG}/edit"`);
    expect(form).toContain('enctype="multipart/form-data"');
    expect(inputTag(form, 'avatar', 'type="file"')).not.toBe('');
    expect(inputTag(form, 'avatar')).not.toContain('required');
    const page = res.text.slice(res.text.indexOf('<main'), res.text.indexOf('</main>'));
    expect(page.match(/<form\b/g)).toHaveLength(1);
    const submits = page.match(/<button\b[^>]*type="submit"[^>]*>/g) ?? [];
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain('form="profileEditForm"');
  });

  // Defect caught: a Save stores the photo and loses the profile, or a field
  // that repeats (the links, a checkbox with its hidden twin) arrives as its
  // last value alone once the form is multipart; or a change saved beside a
  // photo leaves no trace in the audit log, or writes what was typed into it.
  it('stores the photo and every typed field together', async () => {
    const app = createApp();
    expect((await saveWithPicture(app, await picture(1, 1, 1), 'old.jpg')).status).toBe(303);
    const old = currentAvatarRow();
    const auditRows = () => readOwn<{ id: string; action_type: string; entity_id: string; metadata_json: string }>(
      'SELECT id, action_type, entity_id, metadata_json FROM audit_entries WHERE actor_member_id = ?',
    );
    const auditedBefore = new Set(auditRows().map((r) => r.id));
    const res = await saveWithPicture(app, await picture(60, 70, 80), 'together.jpg', { fields: TYPED });
    expect(res.status).toBe(303);
    expect(currentAvatarRow().id).not.toBe(old.id);
    expect(readOwn(
      `SELECT bio, city, region, phone, gender, show_gender, searchable, show_competitive_results
         FROM members WHERE id = ?`,
    )).toEqual([{
      bio: 'Typed beside the photo', city: 'Typedville', region: 'WA', phone: '555-0123',
      gender: 'female', show_gender: 1, searchable: 0, show_competitive_results: 0,
    }]);
    expect(readOwn('SELECT label, url FROM member_links WHERE member_id = ? ORDER BY sort_order')).toEqual([
      { label: 'First Site', url: LINK_ONE }, { label: 'Second Site', url: LINK_TWO },
    ]);

    const added = auditRows().filter((r) => !auditedBefore.has(r.id));
    expect(added.map((r) => r.action_type).sort()).toEqual(['media.member_uploaded', 'member.profile_updated']);
    expect(added.find((r) => r.action_type === 'media.member_uploaded')?.entity_id).toBe(currentAvatarRow().id);
    const profileRow = added.find((r) => r.action_type === 'member.profile_updated');
    expect(profileRow?.entity_id).toBe(OWN_ID);
    expect((JSON.parse(profileRow!.metadata_json) as { fields: string[] }).fields).toEqual(expect.arrayContaining([
      'bio', 'city', 'region', 'phone', 'showCompetitiveResults', 'showGender', 'links',
    ]));
    for (const typed of [TYPED.bio, TYPED.city, TYPED.phone, 'First Site', LINK_ONE]) {
      expect(profileRow!.metadata_json).not.toContain(typed);
    }
  });

  // Defect caught: a biography the form cannot carry whole is cut short and
  // saved as if it were what the member wrote, instead of being refused with
  // all of it given back. A biography holds 1,000 characters, which is three
  // bytes each in this script, so the form has to carry 3,000 bytes and more.
  it('never cuts a long biography: the longest allowed is stored whole, one longer is refused and given back', async () => {
    const app = createApp();
    const longest = '字'.repeat(1000);
    expect((await saveWithPicture(app, await picture(21, 1, 1), 'long.jpg', { fields: { bio: longest } })).status).toBe(303);
    expect(readOwn('SELECT bio FROM members WHERE id = ?')).toEqual([{ bio: longest }]);

    const before = ownState();
    const tooLong = `${'x'.repeat(1000)}END`;
    const res = await saveWithPicture(app, await picture(22, 1, 1), 'long.jpg', { fields: { bio: tooLong } });
    expect(res.status).toBe(422);
    expect(res.text).toContain(`>${tooLong}</textarea>`);
    expect(ownState()).toEqual(before);
  });

  // Defect caught: a refused photo saves half of the form, throws away what
  // was typed, or does not say that the profile was not saved. The over-size
  // photo is read before the fields that follow it.
  it('refused for its photo, saves nothing and gives every typed field back', async () => {
    const app = createApp();
    expect((await saveWithPicture(app, await picture(2, 2, 2), 'before.jpg', { fields: { bio: 'Before' } })).status).toBe(303);
    const before = ownState();
    for (const [name, bytes, message] of [
      ['not a picture', Buffer.from('not an image'), AVATAR_NOT_A_PICTURE_MESSAGE],
      ['over size', Buffer.alloc(5 * 1024 * 1024 + 1, 0), AVATAR_TOO_LARGE_MESSAGE],
    ] as const) {
      const res = await saveWithPicture(app, bytes, 'refused.jpg', { fields: TYPED });
      expect(res.status, name).toBe(422);
      expect(avatarSection(res.text), name).toContain(`${PHOTO_REFUSED_PREFIX} ${message}`);
      expectTypedBack(res.text);
      expect(ownState(), name).toEqual(before);
    }
  });

  // Defect caught: photo storage that is down costs the member everything they
  // typed, or any other outage is blamed on the photo.
  it('keeps the filled-in form when photo storage does not answer, and answers any other outage as one', async () => {
    const app = createApp();
    const { PHOTO_SERVICE_UNAVAILABLE } = await import('../../src/services/memberService');
    const before = ownState();
    expectLoggedError(STORAGE_FAILURE_LOG);
    const { result, stored, left } = await whileStorageRefuses(async () =>
      saveWithPicture(app, await picture(5, 5, 5), 'storage-down.jpg', { fields: TYPED }));
    expect(result.status).toBe(422);
    expect(avatarSection(result.text)).toContain(PHOTO_SERVICE_UNAVAILABLE);
    expectTypedBack(result.text);
    expect(stored).toHaveLength(1);
    expect(left).toEqual([]);
    expect(ownState()).toEqual(before);

    const { ServiceUnavailableError } = await import('../../src/services/serviceErrors');
    const adapterMod = await import('../../src/adapters/imageProcessingAdapter');
    adapterMod.setImageProcessingAdapterForTests({
      ...imageAdapter,
      processAvatar: async () => { throw new ServiceUnavailableError('the database is busy'); },
    });
    try {
      const other = await saveWithPicture(app, await picture(6, 6, 6), 'other-outage.jpg', { fields: TYPED });
      expect(other.status).toBe(503);
      expect(ownState()).toEqual(before);
    } finally {
      adapterMod.setImageProcessingAdapterForTests(imageAdapter);
    }
  });

  // Defect caught: a mistake elsewhere on the form stores the photo anyway, or
  // the page comes back without saying that the photo has to be chosen again.
  it('refused for another field, stores no photo and asks for it again', async () => {
    const app = createApp();
    expect((await saveWithPicture(app, await picture(3, 3, 3), 'before.jpg', { fields: { bio: 'Before' } })).status).toBe(303);
    const before = ownState();
    for (const [name, fields] of [
      ['a service check', { ...TYPED, whatsapp: 'not a phone number' }],
      ['a refused link', { ...TYPED, link_url: [LINK_ONE, 'http://127.0.0.1/', ''] }],
      ['a field sent twice', { ...TYPED, whatsapp: ['1', '2'] }],
    ] as const) {
      for (const bytes of [await picture(4, 4, 4), Buffer.alloc(5 * 1024 * 1024 + 1, 0)]) {
        const res = await saveWithPicture(app, bytes, 'good.jpg', { fields: fields as Record<string, string | string[]> });
        expect(res.status, name).toBe(422);
        expect(res.text, name).toContain(CHOOSE_PHOTO_AGAIN);
        expect(avatarSection(res.text), name).not.toContain('form-error-banner');
        expectTypedBack(res.text);
        expect(ownState(), name).toEqual(before);
      }
    }
    const noPhoto = await request(app).post(`/members/${OWN_SLUG}/edit`).set('Cookie', ownCookie())
      .type('form').send({ ...PROFILE_FIELDS, whatsapp: 'not a phone number' });
    expect(noPhoto.status).toBe(422);
    expect(noPhoto.text).not.toContain(CHOOSE_PHOTO_AGAIN);
  });

  // Defect caught: a member who only chooses a new photo is told the profile
  // was updated and the photo is dropped, or the log says their profile fields
  // changed when none did.
  it('stores a new photo when no field changed, and records only the photo', async () => {
    const app = createApp();
    expect((await saveWithPicture(app, await picture(7, 7, 7), 'one.jpg', { fields: { bio: 'Same' } })).status).toBe(303);
    const old = currentAvatarRow();
    const audits = (): string[] => readOwn<{ action_type: string }>(
      'SELECT action_type FROM audit_entries WHERE actor_member_id = ?',
    ).map((r) => r.action_type).sort();
    const before = audits();
    expect((await saveWithPicture(app, await picture(8, 8, 8), 'two.jpg', { fields: { bio: 'Same' } })).status).toBe(303);
    expect(currentAvatarRow().id).not.toBe(old.id);
    expect(audits()).toEqual([...before, 'media.member_uploaded'].sort());
  });

  // Defect caught: a crafted or old page still posts a photo to an address of
  // its own, outside the one Save.
  it('leaves no separate address that takes a photo', async () => {
    const res = await request(createApp()).post(`/members/${OWN_SLUG}/avatar`)
      .set('Cookie', ownCookie()).attach('avatar', await picture(9, 9, 9), 'a.jpg');
    expect(res.status).toBe(404);
  });
});

// ── The photo stored through the S3 storage adapter ───────────────────────────
//
// The same controller code path runs against `createS3MediaStorageAdapter`
// with an injected fake S3Client. This proves the controller contract
// (?v= cache-bust, /media-store/{key} URL shape, two PutObjects per upload) is
// preserved when the storage seam swaps from local fs to S3.

describe('POST /members/:memberKey/edit with a photo -- s3 adapter parity', () => {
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

    const res = await saveWithPicture(app, validJpeg, 'test.jpg');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${OWN_SLUG}`);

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

    const uploadRes = await saveWithPicture(app, validJpeg, 'shape.jpg');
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

    await saveWithPicture(app, redJpeg, 'red.jpg');
    const v1 = extractVersion(
      (
        await request(app)
          .get(`/members/${OWN_SLUG}`)
          .set('Cookie', ownCookie())
      ).text,
    );

    await saveWithPicture(app, blueJpeg, 'blue.jpg');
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

    const first = await saveWithPicture(app, await jpeg(40), 'first.jpg');
    expect(first.status).toBe(303);
    const old = currentAvatarRow();
    expect(s3Store.has(`test-bucket/${old.s3_key_thumb}`)).toBe(true);
    invalidatedPaths.length = 0;

    const second = await saveWithPicture(app, await jpeg(90), 'second.jpg');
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

// The photo's own limit bounds image-worker time and storage writes. It runs
// after the profile's own checks and edit limit.
describe('POST /members/:memberKey/edit with a photo -- rate limit', () => {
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
        const ok = await saveWithPicture(app, validJpeg, `r${i}.jpg`);
        expect(ok.status).toBe(303);
      }
      const before = ownState();
      const blocked = await saveWithPicture(app, validJpeg, 'r3.jpg', { fields: { bio: 'Typed past the photo limit' } });
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
      expect(avatarSection(blocked.text)).toContain(PHOTO_REFUSED_PREFIX);
      expect(avatarSection(blocked.text)).toMatch(/in \d+ minutes?\b/);
      expect(blocked.text).toContain('>Typed past the photo limit</textarea>');
      expect(ownState()).toEqual(before);
    } finally {
      rlMod.resetRateLimitForTests();
    }
  });

  // Defect caught: one Save with a photo is charged as two edits, or a member
  // out of edits spends their photo limit as well on a Save that is refused.
  it('a save with a photo, a link and a field spends one edit, and one past the limit stores nothing', async () => {
    const tuneDb = new BetterSqlite3(dbPath);
    insertSystemConfig(tuneDb, { config_key: 'profile_edit_rate_limit_per_hour', value_json: '2' });
    insertSystemConfig(tuneDb, { config_key: 'avatar_upload_rate_limit_per_hour', value_json: '10' });
    tuneDb.close();
    const app = createApp();
    const save = async (bio: string, link: string): Promise<Response> => saveWithPicture(app, await picture(90, 1, 1), 'p.jpg', {
      fields: { bio, link_label: 'Site', link_url: link },
    });
    expect((await save('Edit one', 'https://192.0.2.5/')).status).toBe(303);
    expect((await save('Edit two', 'https://203.0.113.9/')).status).toBe(303);
    const before = ownState();
    const blocked = await save('Edit three', 'https://203.0.113.9/');
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.text).toContain(CHOOSE_PHOTO_AGAIN);
    expect(blocked.text).toMatch(/in \d+ minutes?\b/);
    expect(blocked.text).toContain('>Edit three</textarea>');
    expect(ownState()).toEqual(before);
  });
});
