/**
 * Adapter-misconfig integration suite.
 *
 * Locks in the failure-mode contract that the existing happy-path tests
 * (which inject a Sharp-backed fake fetch) cannot exercise:
 *
 *   1. Image worker reachable but returns 503 (the actual May 2026
 *      regression: imageWorker.ts did not import dotenv, so the spawned
 *      worker process never saw INTERNAL_EVENT_SECRET and rejected every
 *      authenticated upload with `{"error":"INTERNAL_EVENT_SECRET not
 *      configured"}`). A profile save answers with its own form at 422,
 *      everything typed still in it and nothing saved; every other upload
 *      answers a truthful 503 + the unavailable page. Both log the error
 *      that raises the operator alarm.
 *
 *   2. Image worker unreachable (ECONNREFUSED). Same observable contract.
 *
 *   3. Non-ImageProcessingError thrown from the adapter (programmer
 *      bug class). Falls through to the generic 500 handler; the page
 *      must show "500", not "503".
 *
 * Verifies Bug A (dynamic statusCode in the unavailable template) and
 * Bug B (controllers answer ImageProcessingError as an outage, never a 500) together.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { expectLoggedError } from '../setup-env';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import sharp from 'sharp';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedTier1Member } from '../fixtures/personas';
import { completeOnboarding, insertMember } from '../fixtures/factories';

const { dbPath } = setTestEnv('3099');

let createApp: Awaited<ReturnType<typeof importApp>>;
let ownerCookie: string;
let ownerSlug: string;

// Deferred (dynamic) imports for adapter modules so setTestEnv's env
// mutations land before src/config/env.ts freezes. Matches the pattern
// in tests/integration/avatar.routes.test.ts.
let adapterMod: typeof import('../../src/adapters/imageProcessingAdapter');
let ImageProcessingError: typeof import('../../src/adapters/imageProcessingAdapter').ImageProcessingError;
let PHOTO_SERVICE_UNAVAILABLE: string;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const persona = seedTier1Member(db, { slug: 'misconfig_owner' });
  completeOnboarding(db, persona.memberId);
  // A gallery create resolves the platform's system member, as production has.
  insertMember(db, { id: 'member-misconfig-system', slug: 'fh_misconfig', display_name: 'Footbag Hacky', is_system: 1 });
  ownerCookie = persona.cookieHeader;
  ownerSlug = persona.slug;
  db.close();
  createApp = await importApp();
  adapterMod = await import('../../src/adapters/imageProcessingAdapter');
  ImageProcessingError = adapterMod.ImageProcessingError;
  ({ PHOTO_SERVICE_UNAVAILABLE } = await import('../../src/services/memberService'));
});

afterAll(() => {
  adapterMod?.resetImageProcessingAdapterForTests();
  cleanupTestDb(dbPath);
});

async function tinyJpeg(): Promise<Buffer> {
  return sharp({
    create: { width: 256, height: 256, channels: 3, background: { r: 0, g: 0, b: 0 } },
  }).jpeg().toBuffer();
}

// The mandatory profile fields a photo is saved with: they pass, so the save
// reaches the image worker.
const PROFILE_FIELDS = {
  city: 'Portland', region: 'OR', country: 'USA', birthDay: '14', birthMonth: '3', birthYear: '1978',
};

// A member who loses the photo service mid-save keeps what they typed: the form
// comes back with it, says so beside the photo, and the stored profile is as it was.
function expectFormBackAndNothingSaved(res: { status: number; text: string }, typedCity: string): void {
  expect(res.status).toBe(422);
  const cityBox = res.text.match(/<input[^>]*name="city"[^>]*>/)?.[0] ?? '';
  expect(cityBox).toContain(`value="${typedCity}"`);
  const photoSection = res.text.match(/<legend>Avatar<\/legend>[\s\S]*?<\/fieldset>/)?.[0] ?? '';
  expect(photoSection).toContain(PHOTO_SERVICE_UNAVAILABLE);

  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    const stored = db.prepare('SELECT city, avatar_media_id FROM members WHERE slug = ?').get(ownerSlug) as
      { city: string | null; avatar_media_id: string | null };
    expect(stored.city).not.toBe(typedCity);
    expect(stored.avatar_media_id).toBeNull();
  } finally {
    db.close();
  }
}

describe('Adapter misconfig: a profile save survives the photo service being down', () => {
  it('image worker reachable but returns 503 -> the form comes back as typed, nothing saved', async () => {
    expectLoggedError('avatar upload: image worker unavailable');
    // Mirrors the production wire shape: HTTP fetch to the worker, worker
    // replies with 503 + JSON body. createHttpImageAdapter converts to
    // ImageProcessingError; the controller must hand the form back.
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ error: 'INTERNAL_EVENT_SECRET not configured' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    adapterMod.setImageProcessingAdapterForTests(
      adapterMod.createHttpImageAdapter({
        baseUrl: 'http://test-injected',
        internalSecret: 'test-secret',
        fetchImpl: fakeFetch,
      }),
    );

    const res = await request(createApp())
      .post(`/members/${ownerSlug}/edit`)
      .set('Cookie', ownerCookie)
      .field({ ...PROFILE_FIELDS, city: 'Busyworkerville' })
      .attach('avatar', await tinyJpeg(), 'a.jpg');

    expectFormBackAndNothingSaved(res, 'Busyworkerville');
  });

  it('image worker unreachable (ECONNREFUSED) -> the form comes back as typed, nothing saved', async () => {
    expectLoggedError('avatar upload: image worker unavailable');
    const fakeFetch: typeof fetch = async () => {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:4001');
      throw err;
    };
    adapterMod.setImageProcessingAdapterForTests(
      adapterMod.createHttpImageAdapter({
        baseUrl: 'http://test-injected',
        internalSecret: 'test-secret',
        fetchImpl: fakeFetch,
      }),
    );

    const res = await request(createApp())
      .post(`/members/${ownerSlug}/edit`)
      .set('Cookie', ownerCookie)
      .field({ ...PROFILE_FIELDS, city: 'Deadworkerville' })
      .attach('avatar', await tinyJpeg(), 'a.jpg');

    expectFormBackAndNothingSaved(res, 'Deadworkerville');
  });

  it('generic non-ImageProcessingError from adapter -> 500 + page shows "500"', async () => {
    expectLoggedError('unhandled error');
    // A bug in the adapter or service (not a worker availability problem)
    // should still produce a friendly error page, and the page MUST report
    // "500", not "503". Defect caught: a template that hardcodes "503"
    // regardless of the HTTP status.
    const buggyAdapter: import('../../src/adapters/imageProcessingAdapter').ImageProcessingAdapter = {
      processAvatar: async () => {
        throw new Error('synthetic non-IPE failure');
      },
      processPhoto: async () => {
        throw new Error('synthetic non-IPE failure');
      },
    };
    adapterMod.setImageProcessingAdapterForTests(buggyAdapter);

    const res = await request(createApp())
      .post(`/members/${ownerSlug}/edit`)
      .set('Cookie', ownerCookie)
      .field(PROFILE_FIELDS)
      .attach('avatar', await tinyJpeg(), 'a.jpg');

    expect(res.status).toBe(500);
    expect(res.text).toMatch(/<div class="error-code">500<\/div>/);
  });

  it('ImageProcessingError class is exported for catch-site narrowing', () => {
    // Lightweight surface check so the import path the controllers use
    // stays load-bearing in the type system (a rename elsewhere would
    // break this assertion before the bug catch sites silently widen).
    const err = new ImageProcessingError('synthetic', 503);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ImageProcessingError');
    expect(err.status).toBe(503);
  });
});

describe('Adapter misconfig: a gallery saved with photos surfaces 503 truthfully', () => {
  it('image worker down while a new gallery\'s photo uploads -> 503 + unavailable page, not a 500', async () => {
    expectLoggedError('member share: image worker unavailable');
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'worker overloaded' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    adapterMod.setImageProcessingAdapterForTests(
      adapterMod.createHttpImageAdapter({
        baseUrl: 'http://test-injected',
        internalSecret: 'test-secret',
        fetchImpl: fakeFetch,
      }),
    );

    const svc = await import('../../src/services/curatorMediaService');
    const preview = svc.previewNewMemberGallery(ownerSlug, 'Worker Down', [], () => false);
    const res = await request(createApp())
      .post(`/members/${ownerSlug}/media/upload`)
      .set('Cookie', ownerCookie)
      .field('mediaType', 'photo')
      .field('galleryName', 'Worker Down')
      .field('galleryPreview', 'refusal' in preview ? '' : svc.newGalleryPreviewToken(preview))
      .attach('photoFiles', await tinyJpeg(), 'down.jpg');

    expect(res.status).toBe(503);
    expect(res.text).toMatch(/<div class="error-code">503<\/div>/);
  });
});
