/**
 * Integration tests for the owner-only member named-gallery routes:
 *   GET    /members/:memberKey/galleries
 *   GET    /members/:memberKey/galleries/:id/edit
 *   POST   /members/:memberKey/galleries/:id/edit
 *   POST   /members/:memberKey/galleries/:id/delete
 *
 * Auth: requireAuth + same-slug ownership check. Mismatched slug
 * returns 404 (anti-enumeration; matches the existing isOwnProfile
 * convention in memberController). Service layer re-asserts ownership
 * defensively so a forged ownerMemberId in the form body cannot
 * escape the controller's slug check.
 *
 * CSRF posture: SameSite=Lax session cookie + POST-only state changes,
 * verified centrally by tests/integration/csrf.test.ts. No synchronizer
 * tokens are used, so this file does not assert a token-rejection
 * branch — the cross-site-POST and verb-discipline invariants live
 * with the central CSRF tests.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';

const TEST_DB_PATH = path.join(os.tmpdir(), `footbag-test-member-gal-${Date.now()}.db`);
// Member-media uploads in this suite persist through the local media-storage
// adapter, whose baseDir is config.mediaDir (FOOTBAG_MEDIA_DIR, default
// ./s3-adapter-local). Without this override the round-trip upload tests would write
// into the real media tree; pin it to a temp dir cleaned up in afterAll.
const TEST_MEDIA_DIR = path.join(os.tmpdir(), `footbag-test-member-gal-media-${Date.now()}`);
let resetImageProcessingAdapterForTests: (() => void) | null = null;
process.env.FOOTBAG_DB_PATH = TEST_DB_PATH;
process.env.FOOTBAG_MEDIA_DIR = TEST_MEDIA_DIR;
process.env.FOOTBAG_CURATED_MEDIA_DIR = TEST_MEDIA_DIR;
process.env.PORT            = '3097';
process.env.NODE_ENV        = 'test';
process.env.LOG_LEVEL       = 'error';
process.env.PUBLIC_BASE_URL = 'http://localhost:3097';
process.env.SESSION_SECRET  = 'member-galleries-routes-test-secret';
// Links have an order to change only where a gallery may hold more than one,
// and the form offers one unless this says otherwise.
process.env.GALLERY_MAX_EXTERNAL_LINKS = '2';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: typeof import('../../src/app').createApp;
// The name a member gallery goes by in the audit log.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let memberGalleryAuditId: typeof import('../../src/lib/galleryAuditId').memberGalleryAuditId;

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import type { Response as TestResponse } from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { createTestDb } from '../fixtures/testDb';
import sharp from 'sharp';

import {
  insertMember,
  completeOnboarding,
  insertMemberTierGrant,
  createTestSessionJwt,
  insertMediaItem,
  insertSystemConfig,
  insertFreeformTag,
  attachMediaTag,
  insertMemberGallery,
  insertGalleryExternalLink,
  insertEvent,
  insertTag,
} from '../fixtures/factories';
import { flashCookieOf } from '../fixtures/flashCookie';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { isoDaysAgo } from '../fixtures/clock';

const OWNER_ID    = 'member-mg-owner-001';
const OWNER_SLUG  = 'mg_owner';
const OTHER_ID    = 'member-mg-other-001';
const OTHER_SLUG  = 'mg_other';
const ADMIN_ID    = 'admin-mg-001';
const ADMIN_SLUG  = 'mg_admin';
const SYSTEM_ID   = 'member_footbag_hacky_mg_test';

let CURATED_TMP_ROOT: string;

function ownerCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OWNER_ID, role: 'member' })}`;
}
function otherCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OTHER_ID, role: 'member' })}`;
}
function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}

beforeAll(async () => {
  const db = createTestDb(TEST_DB_PATH);
  insertMember(db, { id: OWNER_ID,  slug: OWNER_SLUG,  display_name: 'Gallery Owner' });
  completeOnboarding(db, OWNER_ID);
  insertMember(db, { id: OTHER_ID,  slug: OTHER_SLUG,  display_name: 'Other Member' });
  completeOnboarding(db, OTHER_ID);
  insertMember(db, { id: ADMIN_ID,  slug: ADMIN_SLUG,  display_name: 'MG Admin', is_admin: 1 });
  completeOnboarding(db, ADMIN_ID);
  insertMember(db, { id: SYSTEM_ID, slug: 'fh_mg', display_name: 'Footbag Hacky', real_name: 'Footbag Hacky', is_system: 1 });

  // Grant Tier 1 to OWNER and OTHER so the requireTier1Benefits gate on
  // POST /members/:slug/galleries{,/...} passes. Without this, every POST
  // 403s from the gate before reaching the controller's owner check, and
  // the cross-member 404 anti-enumeration tests would no longer reach the
  // owner-check branch they exist to verify.
  insertMemberTierGrant(db, { member_id: OWNER_ID, new_tier_status: 'tier1' });
  insertMemberTierGrant(db, { member_id: OTHER_ID, new_tier_status: 'tier1' });
  // Admin must hold Tier 2+ to pass the assertTier1Benefits
  // defense-in-depth check in curatorMediaService
  // (admin moderation test exercises updateGallery via the admin curator
  // route, which routes through the same service method).
  insertMemberTierGrant(db, { member_id: ADMIN_ID, new_tier_status: 'tier2', reason_code: 'purchase.tier2' });

  // A public event a month ago whose hashtag no media carries yet.
  const recentStart = isoDaysAgo(30).slice(0, 10);
  insertEvent(db, {
    id: 'mg-recent-event', title: 'Recent Gallery Event', start_date: recentStart, end_date: recentStart,
    status: 'completed',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#event_2026_mg_recent', tag_display: '#event_2026_mg_recent', standard_type: 'event',
    }),
  });

  db.close();

  const mod = await import('../../src/app');
  createApp = mod.createApp;
  ({ memberGalleryAuditId } = await import('../../src/lib/galleryAuditId'));

  // FH-owned writes from this suite (admin moderation tests, etc.)
  // would touch /curated/galleries/ in the repo. Redirect to a temp
  // dir so the suite never mutates the real /curated/ tree.
  CURATED_TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-mg-routes-curated-'));
  const svcMod = await import('../../src/services/curatorMediaService');
  svcMod.setCuratedRootDirForTests(CURATED_TMP_ROOT);

  // In-process Sharp pipeline injected at the HTTP-adapter boundary so
  // mid-edit / on-create photo uploads run without a real image worker.
  // Mirrors the upload-route suite.
  const adapterMod = await import('../../src/adapters/imageProcessingAdapter');
  const imgMod = await import('../../src/lib/imageProcessing');
  resetImageProcessingAdapterForTests = adapterMod.resetImageProcessingAdapterForTests;
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = init?.body as Buffer | Uint8Array;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const processed = await imgMod.processPhoto(buf);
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
});

afterAll(async () => {
  const svcMod = await import('../../src/services/curatorMediaService');
  svcMod.resetCuratedRootDirForTests();
  if (resetImageProcessingAdapterForTests) resetImageProcessingAdapterForTests();
  if (CURATED_TMP_ROOT) {
    fs.rmSync(CURATED_TMP_ROOT, { recursive: true, force: true });
  }
  fs.rmSync(TEST_MEDIA_DIR, { recursive: true, force: true });
  for (const ext of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(TEST_DB_PATH + ext); } catch { /* ignore */ }
  }
});

beforeEach(() => {
  // Clear any galleries the previous test created so each case sees a
  // deterministic empty state. ON DELETE CASCADE removes tag rows.
  const db = new BetterSqlite3(TEST_DB_PATH);
  db.pragma('foreign_keys = ON');
  db.prepare('DELETE FROM member_galleries').run();
  db.close();
});

// ── Helpers ────────────────────────────────────────────────────────────────

// A gallery is created the way a member creates one: by naming a set of
// hashtags on the Share Media form, with nothing shared, carrying the preview
// the form's script records (so no confirm round is needed).
async function createGalleryViaApi(
  name: string,
  criteria = '#tag1',
  as: { slug: string; cookie: string } = { slug: OWNER_SLUG, cookie: ownerCookie() },
): Promise<TestResponse> {
  const svc = await import('../../src/services/curatorMediaService');
  const preview = svc.previewNewMemberGallery(as.slug, name, svc.parseTagList(criteria), () => false);
  const token = 'refusal' in preview ? '' : svc.newGalleryPreviewToken(preview);
  return request(createApp())
    .post(`/members/${as.slug}/media/upload`)
    .set('Cookie', as.cookie)
    .field('mediaType', 'photo')
    .field('tags', criteria)
    .field('galleryName', name)
    .field('galleryPreview', token);
}

function findGalleryIdByName(name: string): string | undefined {
  const db = new BetterSqlite3(TEST_DB_PATH);
  try {
    const row = db.prepare('SELECT id FROM member_galleries WHERE name = ?').get(name) as { id: string } | undefined;
    return row?.id;
  } finally {
    db.close();
  }
}

// ── GET /members/:memberKey/galleries ──────────────────────────────────────

describe('GET /members/:memberKey/galleries', () => {
  it('renders the owner\'s gallery list (empty state) when authed as the owner', async () => {
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    // Defect caught: the list still offers the retired create-gallery page, a
    // link to a 404; a gallery is made on the Share Media form instead.
    expect(res.text).not.toContain(`/members/${OWNER_SLUG}/galleries/new`);
    expect(res.text).toContain(`href="/members/${OWNER_SLUG}/media/upload"`);
    // A member with no galleries (so no media) sees the teaching empty state:
    // a prompt and the upload CTA, in place of the old bare "no galleries yet"
    // message.
    expect(res.text).toContain('You have not shared any photos or videos yet.');
    // No public tag has accrued in this database, so the popular-tag block is
    // absent rather than filled with tags that would lead nowhere.
    expect(res.text).not.toContain('Popular Hashtags');
    expect(res.text).not.toContain('#club_wellington');
    expect(res.text).not.toContain('#event_2026_worlds_japan');
    expect(res.text).not.toContain('#chinlone');
  });

  it('lists the owner\'s galleries with edit + delete actions', async () => {
    await createGalleryViaApi('Trip Photos');
    await createGalleryViaApi('Demo Reel', '#freestyle');
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Trip Photos');
    expect(res.text).toContain('Demo Reel');
    expect(res.text).toMatch(/href="\/members\/mg_owner\/galleries\/gallery_mg_owner_[a-z0-9_]+\/edit"/);
    expect(res.text).toMatch(/href="\/members\/mg_owner\/galleries\/gallery_mg_owner_[a-z0-9_]+\/delete"/);
    // One click on the list never deletes anything.
    expect(res.text).not.toMatch(/<form[^>]*\/delete"/);
  });

  // Defect caught: a member with nothing shared is told to add #curated to an
  // upload, and the form refuses it; or leaving it out shortens the list.
  it('teaches only hashtags a member can add, still eight of them, while Browse Media keeps #curated', async () => {
    const topics = Array.from({ length: 9 }, (_, i) => `#mg_topic_${i + 1}`);
    const { hashtagDiscoveryService } = await import('../../src/services/hashtagDiscoveryService');
    const db = new BetterSqlite3(TEST_DB_PATH);
    const ids = ['media_mg_teach_1', 'media_mg_teach_2', 'media_mg_teach_3'];
    try {
      // #curated is the most used, as it is on the real site; the ninth topic is the least.
      insertMediaItem(db, { id: ids[0], uploader_member_id: SYSTEM_ID, tags: ['#curated', ...topics] });
      insertMediaItem(db, { id: ids[1], uploader_member_id: SYSTEM_ID, tags: ['#curated', ...topics.slice(0, 8)] });
      insertMediaItem(db, { id: ids[2], uploader_member_id: SYSTEM_ID, tags: ['#curated'] });
      hashtagDiscoveryService.rebuildTagStats();
      const chips = (html: string) => [...html.matchAll(/class="tag-chip"[^>]*>(#[^<]+)</g)].map((m) => m[1]);

      const list = await request(createApp()).get(`/members/${OWNER_SLUG}/galleries`).set('Cookie', ownerCookie());
      const taught = list.text.slice(list.text.indexOf('class="teaching-empty-state"'));
      expect(chips(taught).sort()).toEqual(topics.slice(0, 8));

      const browse = await request(createApp()).get('/media/browse');
      expect(chips(browse.text)).toContain('#curated');
    } finally {
      for (const id of ids) db.prepare('DELETE FROM media_items WHERE id = ?').run(id);
      db.close();
      hashtagDiscoveryService.rebuildTagStats();
    }
  });

  // Defect caught: a member reads the stored sort code ("upload_desc") where the
  // edit form tells them the order in words.
  it('names each gallery\'s sort order as its edit form does', async () => {
    const orders = ['upload_desc', 'upload_asc', 'caption_asc'];
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      orders.forEach((sort_order, i) => insertMemberGallery(db, {
        id: `gallery_sorted_${i}`, owner_member_id: OWNER_ID, name: `Sorted ${i}`, sort_order,
      }));
    } finally { db.close(); }
    const list = await request(createApp()).get(`/members/${OWNER_SLUG}/galleries`).set('Cookie', ownerCookie());
    expect(list.status).toBe(200);
    for (const [i, order] of orders.entries()) {
      const form = await request(createApp())
        .get(`/members/${OWNER_SLUG}/galleries/gallery_sorted_${i}/edit`).set('Cookie', ownerCookie());
      const label = form.text.match(new RegExp(`<option value="${order}"[^>]*>([^<]+)</option>`))?.[1];
      expect(label, order).toBeTruthy();
      expect(list.text, order).toContain(`<td>${label}</td>`);
      expect(list.text, order).not.toContain(`>${order}<`);
    }
  });

  it('redirects unauthenticated requests to /login', async () => {
    const res = await request(createApp()).get(`/members/${OWNER_SLUG}/galleries`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/\/login/);
  });

  it('returns 404 (anti-enumeration) when authed as a different member', async () => {
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(404);
    expect(res.text).toContain('Page Not Found');
  });

  // Regression: read-only gallery list must not invoke the image or
  // video worker. Both adapter getters return a lazy proxy whose process
  // / transcode methods defer underlying singleton resolution (and the
  // INTERNAL_EVENT_SECRET check) until first method call. The read path
  // is read-only and must never call a process method.
  it('does not invoke the video or image worker adapter on a read-only gallery list', async () => {
    const { vi } = await import('vitest');
    const videoMod = await import('../../src/adapters/videoTranscodingAdapter');
    const imageMod = await import('../../src/adapters/imageProcessingAdapter');
    const fail = (label: string) => () => {
      throw new Error(`regression: ${label} on /members/:slug/galleries`);
    };
    const videoTranscode = vi.fn(fail('video transcode invoked'));
    const imageProcessAvatar = vi.fn(fail('image processAvatar invoked'));
    const imageProcessPhoto = vi.fn(fail('image processPhoto invoked'));
    const videoSpy = vi.spyOn(videoMod, 'getVideoTranscodingAdapter').mockImplementation(() => ({
      transcode: videoTranscode,
      transcodeFromStorage: vi.fn(fail('video transcodeFromStorage invoked')),
    }));
    const imageSpy = vi.spyOn(imageMod, 'getImageProcessingAdapter').mockImplementation(() => ({
      processAvatar: imageProcessAvatar,
      processPhoto: imageProcessPhoto,
    }));
    try {
      const res = await request(createApp())
        .get(`/members/${OWNER_SLUG}/galleries`)
        .set('Cookie', ownerCookie());
      expect(res.status).toBe(200);
      expect(videoTranscode).not.toHaveBeenCalled();
      expect(imageProcessAvatar).not.toHaveBeenCalled();
      expect(imageProcessPhoto).not.toHaveBeenCalled();
    } finally {
      videoSpy.mockRestore();
      imageSpy.mockRestore();
    }
  });
});

// ── The retired gallery-create routes ──────────────────────────────────────

describe('the gallery-create routes are retired', () => {
  // Defect caught: the old create page or its POST still answers, so a member
  // finds a second way to make a gallery beside the Share Media form, one that
  // never shows the address and hashtags before saving.
  it('answers 404 for the new-gallery page and its POST', async () => {
    const page = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/new`)
      .set('Cookie', ownerCookie());
    expect(page.status).toBe(404);
    const post = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: 'Retired Route', description: '', sortOrder: 'upload_desc', criteriaTags: '#x', excludeTags: '' });
    expect(post.status).toBe(404);
    expect(findGalleryIdByName('Retired Route')).toBeUndefined();
  });
});

// ── GET/POST /members/:memberKey/galleries/:id/edit ────────────────────────

describe('GET /members/:memberKey/galleries/:id/edit', () => {
  it('renders the edit form for the owner\'s own gallery', async () => {
    await createGalleryViaApi('Editable');
    const id = findGalleryIdByName('Editable')!;
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Editable');
    expect(res.text).toMatch(new RegExp(`<form[^>]*action="/members/mg_owner/galleries/${id}/edit"`));
    // Defect caught: the edit page still carries an upload box, a second way to
    // add content that bypasses the Share Media form, or posts multipart.
    expect(res.text).not.toContain('type="file"');
    expect(res.text).not.toContain('multipart/form-data');
    // Defect caught: the share link opens the form without this gallery's
    // hashtags, so what is shared from it does not show in the gallery.
    expect(res.text).toContain(`href="/members/${OWNER_SLUG}/media/upload?gallery=${id}"`);
  });

  it('offers a recent event\'s hashtag as a chip that fills the criteria field', async () => {
    // Defect caught: a member building a gallery on an event nobody has tagged
    // yet must guess its hashtag; or the chip fills no field; or the type-ahead
    // offers hashtags the field then refuses.
    await createGalleryViaApi('Event Gallery');
    const id = findGalleryIdByName('Event Gallery')!;
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    const block = res.text.slice(res.text.indexOf('data-tag-target="criteriaTags"'));
    expect(res.text).toContain('data-tag-target="criteriaTags"');
    expect(block).toContain('data-tag="#event_2026_mg_recent"');
    expect(res.text).toMatch(/<textarea id="gallery-criteria-tags" name="criteriaTags"[^>]*data-tag-entry/);
    expect(res.text).toContain('js/tag-suggestions.js');
  });

  it('returns 404 for an unknown gallery id', async () => {
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/gallery_does_not_exist_xx/edit`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(404);
  });

  it('returns 404 when the gallery exists but is owned by a different member (anti-enumeration)', async () => {
    // Create a gallery owned by the OWNER, then try to edit via OTHER's
    // own member route. Since the URL is /members/<other-slug>/galleries
    // and the gallery's owner is OWNER, the service-layer ownership
    // restriction throws NotFoundError.
    await createGalleryViaApi('Cross-Member Probe');
    const id = findGalleryIdByName('Cross-Member Probe')!;
    // OTHER tries to access via their OWN member URL — slug check passes
    // but ownership filter at the service rejects.
    const res = await request(createApp())
      .get(`/members/${OTHER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(404);
  });

  it('404s when authed as a different member on the owner-slug path', async () => {
    await createGalleryViaApi('Slug-Mismatch');
    const id = findGalleryIdByName('Slug-Mismatch')!;
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(404);
  });
});

describe('POST /members/:memberKey/galleries/:id/edit', () => {
  it('applies changes and lands on the gallery, which reports the save once', async () => {
    await createGalleryViaApi('Before');
    const id = findGalleryIdByName('Before')!;
    const agent = request.agent(createApp());
    const res = await agent
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: 'After', description: 'updated', sortOrder: 'caption_asc', criteriaTags: '#new', excludeTags: '' });
    expect(res.status).toBe(303);
    // Defect caught: a save lands back on the list rather than the gallery the
    // member just changed, or renaming changed the gallery's address.
    expect(res.headers.location).toBe(`/media/${id}`);
    const landed = await agent.get(res.headers.location).set('Cookie', ownerCookie());
    expect(landed.status).toBe(200);
    expect(landed.text).toContain('class="form-success-banner"');
    const again = await agent.get(res.headers.location).set('Cookie', ownerCookie());
    expect(again.text).not.toContain('class="form-success-banner"');
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const row = db.prepare('SELECT name, description, sort_order FROM member_galleries WHERE id = ?').get(id) as Record<string, unknown>;
      expect(row.name).toBe('After');
      expect(row.description).toBe('updated');
      expect(row.sort_order).toBe('caption_asc');
    } finally { db.close(); }
  });

  it('writes an media.member_gallery_updated audit row scoped to the owner', async () => {
    await createGalleryViaApi('Audit Update Source', '#auditupdsrc');
    const id = findGalleryIdByName('Audit Update Source')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: 'Audit Update Source', description: 'changed', sortOrder: 'caption_asc', criteriaTags: '#auditupd', excludeTags: '' });
    expect(res.status).toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const audit = db.prepare(
        `SELECT actor_type, actor_member_id, entity_type, metadata_json FROM audit_entries
         WHERE entity_id = ? AND action_type = 'media.member_gallery_updated'`,
      ).get(memberGalleryAuditId(id)) as Record<string, unknown> | undefined;
      expect(audit).toBeDefined();
      expect(audit!.actor_type).toBe('member');
      expect(audit!.actor_member_id).toBe(OWNER_ID);
      expect(audit!.entity_type).toBe('gallery');
      // Defect caught: the log says a gallery changed and not what about it, or
      // keeps the member's own words after an erasure.
      expect((JSON.parse(audit!.metadata_json as string) as { fields: string[] }).fields.sort())
        .toEqual(['criteriaTags', 'description', 'sortOrder']);
      expect(audit!.metadata_json).not.toMatch(/changed|caption_asc|auditupd/);
    } finally { db.close(); }
  });

  // Defect caught: links put in another order are a change the gallery shows,
  // and the log records a save that names nothing; or a save that changed
  // nothing is recorded as one.
  it('names the links when only their order changed, and records no unchanged save', async () => {
    await createGalleryViaApi('Audit Link Order', '#auditlinks');
    const id = findGalleryIdByName('Audit Link Order')!;
    const save = async (first: string, second: string) => {
      const res = await request(createApp())
        .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
        .set('Cookie', ownerCookie())
        .type('form')
        .send({
          name: 'Audit Link Order', description: '', sortOrder: 'upload_desc', criteriaTags: '#auditlinks', excludeTags: '',
          externalLinkLabel0: first, externalLinkUrl0: `https://example.com/${first}`,
          externalLinkLabel1: second, externalLinkUrl1: `https://example.com/${second}`,
        });
      expect(res.status).toBe(303);
    };
    await save('one', 'two');
    await save('two', 'one');
    await save('two', 'one');
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      // Both links were kept and changed places, or no order was ever changed.
      const labels = db.prepare(
        'SELECT label FROM gallery_external_links WHERE gallery_id = ? ORDER BY sort_order',
      ).all(id) as Array<{ label: string }>;
      expect(labels.map((l) => l.label)).toEqual(['two', 'one']);
      const rows = db.prepare(
        "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'media.member_gallery_updated'",
      ).all(memberGalleryAuditId(id)) as Array<{ metadata_json: string }>;
      expect(rows.map((r) => (JSON.parse(r.metadata_json) as { fields: string[] }).fields))
        .toEqual([['externalLinks'], ['externalLinks']]);
    } finally { db.close(); }
  });

  it('rejects an invalid sortOrder with 422', async () => {
    await createGalleryViaApi('Bad Sort Source');
    const id = findGalleryIdByName('Bad Sort Source')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: 'X', description: '', sortOrder: 'random', criteriaTags: '#x', excludeTags: '' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('sort order must be one of');
  });

  it('renders inline field-level error next to the offending input', async () => {
    await createGalleryViaApi('Inline Error Source');
    const id = findGalleryIdByName('Inline Error Source')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: '', description: '', sortOrder: 'upload_desc', criteriaTags: '#x', excludeTags: '' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-field-error');
    expect(res.text).toContain('Gallery name is required');
  });

  // Defect caught: an edit repeating a field (a hand-made request) saves
  // whichever value the code read, or the refused form loses what was typed,
  // or the message is not beside the field.
  it('refuses a field posted twice at 422 beside the field, keeps the description, saves nothing', async () => {
    await createGalleryViaApi('Shape Source');
    const id = findGalleryIdByName('Shape Source')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send('name=One&name=Two&description=Kept+typed+description&sortOrder=upload_desc&criteriaTags=%23x&excludeTags=');
    expect(res.status).toBe(422);
    const at = res.text.indexOf('id="gallery-name"');
    expect(res.text.slice(at, res.text.indexOf('</div>', at))).toContain('form-field-error');
    expect(res.text).toContain('Kept typed description');
    expect(findGalleryIdByName('One')).toBeUndefined();
    expect(findGalleryIdByName('Shape Source')).toBe(id);
  });

  it('renders inline error against criteriaTags when a tag is invalid', async () => {
    await createGalleryViaApi('Bad Crit Source');
    const id = findGalleryIdByName('Bad Crit Source')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      // An uploader tag is refused as a criterion however it is spelled; other
      // characters are folded rather than refused.
      .send({ name: 'X', description: '', sortOrder: 'upload_desc', criteriaTags: '#by_someone_else', excludeTags: '' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-field-error');
    // A criteria error auto-opens the Advanced disclosure so the error shows.
    expect(res.text).toMatch(/<details class="gallery-advanced" open>/);
  });

  it('accepts a mixed-case criteria tag and resolves it to the normalized tag row', async () => {
    await createGalleryViaApi('Mixed Case Crit Source');
    const id = findGalleryIdByName('Mixed Case Crit Source')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: 'Mixed Case Crit Source', description: '', sortOrder: 'upload_desc', criteriaTags: '#Freestyle', excludeTags: '' });
    expect(res.status).toBe(303);

    const db = new BetterSqlite3(TEST_DB_PATH);
    const row = db.prepare(`
      SELECT t.tag_normalized FROM member_gallery_tags mgt
      JOIN tags t ON t.id = mgt.tag_id
      WHERE mgt.gallery_id = ? AND t.tag_normalized = '#freestyle'
    `).get(id) as { tag_normalized: string } | undefined;
    db.close();
    expect(row?.tag_normalized).toBe('#freestyle');
  });

  it('persists a valid external link on update and pre-fills it on the next edit page render', async () => {
    await createGalleryViaApi('Linked Source', '#linked');
    const id = findGalleryIdByName('Linked Source')!;

    const post = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: 'Linked Source',
        description: '',
        sortOrder: 'upload_desc',
        criteriaTags: '#linked',
        excludeTags: '',
        externalLinkLabel0: 'Project page',
        externalLinkUrl0: 'https://example.com/project',
      });
    expect(post.status).toBe(303);

    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const rows = db.prepare(
        `SELECT label, url, sort_order FROM gallery_external_links WHERE gallery_id = ? ORDER BY sort_order`,
      ).all(id) as Array<{ label: string; url: string; sort_order: number }>;
      expect(rows).toEqual([
        { label: 'Project page', url: 'https://example.com/project', sort_order: 0 },
      ]);
    } finally { db.close(); }

    const get = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie());
    expect(get.status).toBe(200);
    expect(get.text).toContain('value="Project page"');
    expect(get.text).toContain('value="https://example.com/project"');
  });

  it('rejects an invalid external link URL with a per-field inline error and persists nothing', async () => {
    await createGalleryViaApi('Bad URL Source', '#badurl');
    const id = findGalleryIdByName('Bad URL Source')!;

    const post = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: 'Bad URL Source',
        description: '',
        sortOrder: 'upload_desc',
        criteriaTags: '#badurl',
        excludeTags: '',
        externalLinkLabel0: 'Bogus',
        externalLinkUrl0: 'javascript:alert(1)',
      });
    expect(post.status).toBe(422);
    expect(post.text).toContain('form-field-error');
    expect(post.text).toMatch(/disallowed protocol/i);

    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const count = db.prepare(
        `SELECT COUNT(*) as n FROM gallery_external_links WHERE gallery_id = ?`,
      ).get(id) as { n: number };
      expect(count.n).toBe(0);
    } finally { db.close(); }
  });

  it('clears existing external links on update with empty inputs', async () => {
    await createGalleryViaApi('Clear Links', '#clearlinks');
    const id = findGalleryIdByName('Clear Links')!;
    // Seed one link via service direct.
    await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: 'Clear Links',
        description: '',
        sortOrder: 'upload_desc',
        criteriaTags: '#clearlinks',
        excludeTags: '',
        externalLinkLabel0: 'Initial',
        externalLinkUrl0: 'https://example.com/initial',
      });
    // Then re-submit with empty link inputs.
    const second = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: 'Clear Links',
        description: '',
        sortOrder: 'upload_desc',
        criteriaTags: '#clearlinks',
        excludeTags: '',
        externalLinkLabel0: '',
        externalLinkUrl0: '',
      });
    expect(second.status).toBe(303);

    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const count = db.prepare(
        `SELECT COUNT(*) as n FROM gallery_external_links WHERE gallery_id = ?`,
      ).get(id) as { n: number };
      expect(count.n).toBe(0);
    } finally { db.close(); }
  });

  it('cannot edit another member\'s gallery (404)', async () => {
    await createGalleryViaApi('Locked');
    const id = findGalleryIdByName('Locked')!;
    // OTHER tries to update via their own slug path; service-layer
    // authz rejects because the gallery's owner is OWNER, not OTHER.
    const res = await request(createApp())
      .post(`/members/${OTHER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', otherCookie())
      .type('form')
      .send({ name: 'Hijack', description: '', sortOrder: 'upload_desc', criteriaTags: '#x', excludeTags: '' });
    expect(res.status).toBe(404);
    // Confirm the gallery was NOT modified.
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const row = db.prepare('SELECT name FROM member_galleries WHERE id = ?').get(id) as { name: string };
      expect(row.name).toBe('Locked');
    } finally { db.close(); }
  });

  // An enumeration leak: if the attached file were judged before ownership, a
  // probe of another member's gallery id with a bad file would get the form's
  // 422 instead of the not-found every other wrong-owner request gets, which
  // tells the prober the id exists.
  it('answers 404 for another member\'s gallery even when the multipart edit carries a bad file', async () => {
    await createGalleryViaApi('Probed');
    const id = findGalleryIdByName('Probed')!;
    const res = await request(createApp())
      .post(`/members/${OTHER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', otherCookie())
      .field('name', 'Hijack')
      .field('description', '')
      .field('sortOrder', 'upload_desc')
      .field('criteriaTags', '#x')
      .field('excludeTags', '')
      .attach('photoFiles', Buffer.from('not an image'), 'bad.jpg');
    expect(res.status).toBe(404);
  });

  it('admin moderating a member-owned gallery clears the name rather than rewriting it', async () => {
    // The admin route at /admin/curator/galleries/:id/edit serves two cohorts
    // through one URL. On a member's own gallery the administrator is
    // moderating somebody else's record, so the name is the member's words: a
    // posted replacement is dropped and the clear flag is what acts.
    await createGalleryViaApi('To Be Moderated');
    const id = findGalleryIdByName('To Be Moderated')!;
    const res = await request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Renamed By An Admin', description: '', sortOrder: 'upload_desc',
        criteriaTags: '#m', excludeTags: '',
        clearName: '1', reason: 'The name names another member and calls them a cheat.',
      });
    expect(res.status, 'the admin curator gallery edit redirects on success').toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const row = db.prepare('SELECT name FROM member_galleries WHERE id = ?').get(id) as { name: string };
      expect(row.name).toBe('Gallery');
    } finally { db.close(); }
  });

  // Moderation removes what is wrong from a member's gallery and never adds to
  // it: a photo an administrator attached would go up under the member's name.
  // The edit form takes no files at all, so a multipart post carrying one
  // saves nothing.
  it('refuses an admin who attaches a photo to a member-owned gallery, and stores nothing', async () => {
    await createGalleryViaApi('No Additions');
    const id = findGalleryIdByName('No Additions')!;
    const jpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 9, g: 90, b: 9 } },
    }).jpeg().toBuffer();
    const res = await request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .field('name', 'No Additions')
      .field('description', '')
      .field('sortOrder', 'upload_desc')
      .field('criteriaTags', '#m')
      .field('excludeTags', '')
      .field('reason', 'Adding a missing photo.')
      .attach('photoFiles', jpeg, 'admin-added.jpg');
    expect(res.status).toBe(422);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const stored = db.prepare('SELECT COUNT(*) AS n FROM media_items WHERE source_filename LIKE ?')
        .get('admin-added%') as { n: number };
      expect(stored.n).toBe(0);
    } finally { db.close(); }
  });

  // Defect caught: reordering a member's gallery or changing its hashtags is
  // refused for want of a reason, or the owner is mailed an administrator's
  // note with nothing under its heading.
  it('changes a member-owned gallery\'s order and hashtags with no reason, and the notice carries no note', async () => {
    await createGalleryViaApi('Reordered Quietly');
    const id = findGalleryIdByName('Reordered Quietly')!;
    const res = await request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Reordered Quietly', description: 'desc', sortOrder: 'upload_asc',
        criteriaTags: '#m', excludeTags: '', reason: '  ',
      });
    expect(res.status).toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      expect(db.prepare('SELECT sort_order FROM member_galleries WHERE id = ?').get(id)).toEqual({ sort_order: 'upload_asc' });
      const audits = db.prepare(
        "SELECT id, reason_text, metadata_json FROM audit_entries"
        + " WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
      ).all(memberGalleryAuditId(id)) as Array<{ id: string; reason_text: string | null; metadata_json: string }>;
      expect(audits.map((a) => a.reason_text)).toEqual([null]);
      const mail = db.prepare('SELECT body_text FROM outbox_emails WHERE idempotency_key = ?')
        .get(`gallery_moderated_member:${audits[0]!.id}:${OWNER_ID}`) as { body_text: string };
      expect(mail.body_text).toContain('Reordered Quietly');
      // Defect caught: the member is not told the decision can be appealed.
      expect(mail.body_text).toMatch(/\bappeal within 30 days\b/);
      expect(mail.body_text).not.toMatch(/Administrator's note|null|undefined|\{/);
    } finally { db.close(); }
  });

  it('refuses an admin who clears a member-owned gallery\'s words with no reason', async () => {
    await createGalleryViaApi('Reason Required Here');
    const id = findGalleryIdByName('Reason Required Here')!;
    const noticesTo = (conn: BetterSqlite3.Database) => (conn.prepare(
      "SELECT COUNT(*) AS n FROM outbox_emails WHERE template_key = 'gallery_moderated_member' AND recipient_member_id = ?",
    ).get(OWNER_ID) as { n: number }).n;
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const noticesBefore = noticesTo(db);
      for (const cleared of ['clearName', 'clearDescription']) {
        const res = await request(createApp())
          .post(`/admin/curator/galleries/${id}/edit`)
          .set('Cookie', adminCookie())
          .type('form')
          .send({
            name: 'Reason Required Here', description: '', sortOrder: 'upload_asc',
            criteriaTags: '#m', excludeTags: '', [cleared]: '1',
          });
        expect(res.status, cleared).toBe(422);
        expect(res.text, cleared).toContain('Enter the reason');
      }
      expect(db.prepare(
        "SELECT id FROM audit_entries WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
      ).all(memberGalleryAuditId(id))).toHaveLength(0);
      expect(noticesTo(db)).toBe(noticesBefore);
      const row = db.prepare(
        'SELECT name, sort_order FROM member_galleries WHERE id = ?',
      ).get(id) as { name: string; sort_order: string };
      expect(row.name).toBe('Reason Required Here');
      expect(row.sort_order).toBe('upload_desc');
    } finally { db.close(); }
  });

  it('records the moderation with the reason and each changed value', async () => {
    await createGalleryViaApi('Audited Moderation');
    const id = findGalleryIdByName('Audited Moderation')!;
    const reason = 'The description is abusive about another member.';
    const res = await request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Audited Moderation', description: 'anything', sortOrder: 'upload_asc',
        criteriaTags: '#m', excludeTags: '', reason,
      });
    expect(res.status).toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const rows = db.prepare(
        "SELECT actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries"
        + " WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
      ).all(memberGalleryAuditId(id)) as Array<{
        actor_type: string; actor_member_id: string;
        reason_text: string; metadata_json: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.actor_type).toBe('admin');
      expect(rows[0]!.actor_member_id).toBe(ADMIN_ID);
      expect(rows[0]!.reason_text).toBe(reason);
      const meta = JSON.parse(rows[0]!.metadata_json) as {
        fields: string[]; before: Record<string, unknown>; after: Record<string, unknown>;
      };
      expect(meta.fields).toContain('sortOrder');
      expect(meta.before['sortOrder']).toBe('upload_desc');
      expect(meta.after['sortOrder']).toBe('upload_asc');
      // The description was never cleared, so it is not among the changes even
      // though the request carried a different one.
      expect(meta.fields).not.toContain('description');

      const notices = db.prepare(
        "SELECT body_text FROM outbox_emails WHERE template_key = 'gallery_moderated_member'"
        + ' AND recipient_member_id = ?',
      ).all(OWNER_ID) as Array<{ body_text: string }>;
      expect(notices.some((n) => n.body_text.includes(reason))).toBe(true);
    } finally { db.close(); }
  });

  // Defect caught: the admin's moderation form fills its criteria box with the
  // gallery's stored tags, including the owner's automatic `#by_` tag, and the
  // save refuses that tag, so no administrator can moderate a member's gallery
  // through the page as it renders.
  it('accepts the moderation form posted back exactly as the page renders it', async () => {
    await createGalleryViaApi('Form As Rendered');
    const id = findGalleryIdByName('Form As Rendered')!;
    const page = await request(createApp())
      .get(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    // Read each field as the server rendered it, a hidden input or a text box.
    const field = (name: string): string => {
      const input = page.text.match(new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`));
      const area = page.text.match(new RegExp(`<textarea[^>]*name="${name}"[^>]*>([^<]*)</textarea>`));
      return (input?.[1] ?? area?.[1] ?? '').replace(/&#x23;|&#35;/g, '#').trim();
    };
    expect(page.text, 'the form carries a criteria field').toMatch(/name="criteriaTags"/);
    expect(field('criteriaTags')).not.toMatch(/#by_/);
    const res = await request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: field('name'),
        description: field('description'),
        sortOrder: 'upload_desc',
        criteriaTags: field('criteriaTags'),
        excludeTags: field('excludeTags'),
        uploadTags: field('uploadTags'),
        clearName: '1',
        reason: 'The name insults another member.',
      });
    expect(res.status, 'the moderation saves rather than refusing the rendered tags').toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const row = db.prepare('SELECT name FROM member_galleries WHERE id = ?').get(id) as { name: string };
      expect(row.name).toBe('Gallery');
    } finally { db.close(); }
  });

  // Defect caught: an admin clears a member's abusive gallery name and
  // description, and the trail loses what the member had written, so the
  // intervention cannot be reviewed or undone, or the owner is never told why.
  it('records both cleared values, before and after, when an admin clears the name and description', async () => {
    await createGalleryViaApi('Cleared Both');
    const id = findGalleryIdByName('Cleared Both')!;
    // The owner writes the description the administrator then clears.
    expect((await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: 'Cleared Both', description: 'desc', sortOrder: 'upload_desc', criteriaTags: '#tag1', excludeTags: '' })).status).toBe(303);
    const reason = 'The name and description insult another member.';
    const res = await request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Cleared Both', description: 'desc', sortOrder: 'upload_desc',
        criteriaTags: '#tag1', excludeTags: '',
        clearName: '1', clearDescription: '1', reason,
      });
    expect(res.status).toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const row = db.prepare(
        "SELECT reason_text, metadata_json FROM audit_entries"
        + " WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
      ).get(memberGalleryAuditId(id)) as { reason_text: string; metadata_json: string };
      expect(row.reason_text).toBe(reason);
      const meta = JSON.parse(row.metadata_json) as {
        fields: string[]; before: Record<string, unknown>; after: Record<string, unknown>;
      };
      expect([...meta.fields].sort()).toEqual(['description', 'name']);
      expect(meta.before).toEqual({ name: 'Cleared Both', description: 'desc' });
      expect(meta.after['name']).toBe('Gallery');
      expect(meta.after['description']).not.toBe('desc');

      const notices = db.prepare(
        "SELECT body_text FROM outbox_emails WHERE template_key = 'gallery_moderated_member'"
        + ' AND recipient_member_id = ?',
      ).all(OWNER_ID) as Array<{ body_text: string }>;
      expect(notices.some((n) => n.body_text.includes(reason))).toBe(true);
    } finally { db.close(); }
  });

  it('writes no audit row and no notice when the moderation changed nothing', async () => {
    await createGalleryViaApi('Unchanged By Admin');
    const id = findGalleryIdByName('Unchanged By Admin')!;
    const res = await request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Unchanged By Admin', description: 'desc', sortOrder: 'upload_desc',
        criteriaTags: '#tag1', excludeTags: '', reason: 'Looked at it and left it alone.',
      });
    expect(res.status).toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const rows = db.prepare(
        "SELECT id FROM audit_entries"
        + " WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
      ).all(memberGalleryAuditId(id));
      expect(rows).toHaveLength(0);
    } finally { db.close(); }
  });

  // The owner hears once per moderation: a re-posted moderation sends nothing
  // more, and each notice is keyed to its own moderation record so a retried
  // send of one act collapses to one message while a second, separate
  // moderation of the same gallery is a second message.
  it('sends the owner one notice per moderation, keyed to that moderation', async () => {
    await createGalleryViaApi('Moderated Twice');
    const id = findGalleryIdByName('Moderated Twice')!;
    const moderate = (sortOrder: string, reason: string) => request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Moderated Twice', description: 'desc', sortOrder,
        criteriaTags: '#tag1', excludeTags: '', reason,
      });

    expect((await moderate('upload_asc', 'First intervention.')).status).toBe(303);
    expect((await moderate('upload_asc', 'First intervention.')).status, 'the re-posted moderation').toBe(303);
    expect((await moderate('upload_desc', 'Second intervention.')).status).toBe(303);

    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const audits = db.prepare(
        "SELECT id FROM audit_entries WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
      ).all(memberGalleryAuditId(id)) as Array<{ id: string }>;
      expect(audits).toHaveLength(2);
      const keys = (db.prepare(
        "SELECT idempotency_key FROM outbox_emails WHERE template_key = 'gallery_moderated_member'"
        + ' AND recipient_member_id = ?',
      ).all(OWNER_ID) as Array<{ idempotency_key: string }>)
        .map((r) => r.idempotency_key)
        .filter((k) => audits.some((a) => k.includes(a.id)))
        .sort();
      expect(keys).toEqual(audits.map((a) => `gallery_moderated_member:${a.id}:${OWNER_ID}`).sort());
    } finally { db.close(); }
  });
});

// ── An administrator on a member's gallery: links, and the Personal Gallery ──

describe('/admin/curator/galleries/:id/edit on a member\'s gallery', () => {
  const ALBUM = { id: 'glk-mod-album', label: 'Trip album', url: 'https://album.example.test/trip', sort_order: 0 };
  const FLAGGED = { id: 'glk-mod-flagged', label: 'Prize draw', url: 'https://prize.example.test/win', sort_order: 1 };
  const LINK_IDS = [ALBUM.id, FLAGGED.id];

  function withDb<T>(read: (db: BetterSqlite3.Database) => T): T {
    const db = new BetterSqlite3(TEST_DB_PATH);
    try { return read(db); } finally { db.close(); }
  }

  /** A named gallery of the owner's, with one good link and one flagged one. */
  async function galleryWithLinks(name: string): Promise<string> {
    await createGalleryViaApi(name);
    const id = findGalleryIdByName(name)!;
    withDb((db) => {
      insertGalleryExternalLink(db, { ...ALBUM, gallery_id: id });
      insertGalleryExternalLink(db, {
        ...FLAGGED, gallery_id: id, validated_at: null, quarantine_reason: 'malware',
      });
    });
    return id;
  }

  /** The Personal Gallery as a member gets it: made by their first upload. */
  async function personalGalleryId(): Promise<string> {
    const jpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 3, g: 200, b: 17 } },
    }).jpeg().toBuffer();
    expect((await request(createApp())
      .post(`/members/${OWNER_SLUG}/media/upload`)
      .set('Cookie', ownerCookie())
      .field('mediaType', 'photo')
      .attach('photoFiles', jpeg, 'moderated-personal.jpg')).status).toBe(303);
    return withDb((db) => (db.prepare(
      'SELECT id FROM member_galleries WHERE owner_member_id = ? AND is_default = 1',
    ).get(OWNER_ID) as { id: string }).id);
  }

  const linksOf = (id: string) => withDb((db) => db.prepare(
    'SELECT id, label, url, quarantine_reason FROM gallery_external_links WHERE gallery_id = ? ORDER BY sort_order, id',
  ).all(id) as Array<{ id: string; label: string; url: string; quarantine_reason: string | null }>);

  const wordsOf = (id: string) => withDb((db) => db.prepare(
    'SELECT name, description FROM member_galleries WHERE id = ?',
  ).get(id));

  const describeRudely = (id: string) => withDb((db) => db.prepare(
    "UPDATE member_galleries SET description = 'rude words' WHERE id = ?",
  ).run(id));

  const moderationsOf = (id: string) => withDb((db) => db.prepare(
    'SELECT id, reason_text, metadata_json FROM audit_entries'
    + " WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
  ).all(memberGalleryAuditId(id)) as Array<{ id: string; reason_text: string | null; metadata_json: string }>);

  const page = (id: string) => request(createApp())
    .get(`/admin/curator/galleries/${id}/edit`).set('Cookie', adminCookie());

  const moderate = (id: string, name: string, extra: Record<string, string | string[]> = {}) => request(createApp())
    .post(`/admin/curator/galleries/${id}/edit`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({ name, description: '', sortOrder: 'upload_desc', criteriaTags: '#tag1', excludeTags: '', ...extra });

  /** Every tick box on the page, by name, with its value and whether it is ticked. */
  function tickBoxes(html: string): Array<{ name: string; value: string; checked: boolean }> {
    return (html.match(/<input\b[^>]*type="checkbox"[^>]*>/g) ?? []).map((tag) => ({
      name: tag.match(/name="([^"]*)"/)?.[1] ?? '',
      value: tag.match(/value="([^"]*)"/)?.[1] ?? '',
      checked: /\schecked\b/.test(tag),
    }));
  }
  const linkBoxes = (html: string) => tickBoxes(html).filter((b) => b.name.startsWith('removeLink'));

  // Defect caught: an administrator can retype a member's link under the
  // member's name, or is given no way to take a bad one off.
  it('offers each link as a tick box to remove, with no box to type a link in', async () => {
    const id = await galleryWithLinks('Links Offered');
    const res = await page(id);
    expect(res.status).toBe(200);
    expect(linkBoxes(res.text).map((b) => b.value)).toEqual(LINK_IDS);
    for (const link of [ALBUM, FLAGGED]) {
      expect(res.text).toContain(link.label);
      expect(res.text).toContain(link.url);
    }
    expect(res.text, 'a flagged link still says why').toContain('malware');
    expect(res.text).not.toMatch(/name="externalLink(Label|Url)\d/);
    // The owner keeps the boxes the administrator does not get.
    const owned = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/${id}/edit`).set('Cookie', ownerCookie());
    expect(owned.text).toMatch(/name="externalLinkUrl0"/);
    expect(linkBoxes(owned.text)).toEqual([]);
  });

  // Defect caught: the ticked link stays on the member's public gallery, the
  // other link goes with it, or the owner is never told.
  it('removes the ticked link alone, records it, and tells the owner, with no reason given', async () => {
    const id = await galleryWithLinks('One Link Off');
    const [album] = linksOf(id);
    expect((await moderate(id, 'One Link Off', { removeLink: FLAGGED.id })).status).toBe(303);
    expect(linksOf(id), 'the kept link is the same row, untouched').toEqual([album]);

    const [audit, ...others] = moderationsOf(id);
    expect(others).toEqual([]);
    expect(audit!.reason_text).toBeNull();
    const meta = JSON.parse(audit!.metadata_json) as {
      fields: string[]; before: { externalLinks: string[] }; after: { externalLinks: string[] };
    };
    expect(meta.fields).toEqual(['externalLinks']);
    expect(meta.before.externalLinks.join('\n')).toContain(FLAGGED.url);
    expect(meta.after.externalLinks).toEqual([`${ALBUM.label} ${ALBUM.url}`]);
    expect(withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM outbox_emails WHERE idempotency_key = ?')
      .get(`gallery_moderated_member:${audit!.id}:${OWNER_ID}`))).toEqual({ n: 1 });

    // The same form sent twice: the link is already gone, so nothing more is
    // recorded and nobody is written to again.
    expect((await moderate(id, 'One Link Off', { removeLink: FLAGGED.id })).status).toBe(303);
    expect(moderationsOf(id)).toHaveLength(1);
  });

  // Defect caught: a hand-built post puts an administrator's link on a member's
  // gallery, or a save that says nothing about links strips the member's own.
  it('ignores links typed into a moderation, and keeps the stored ones', async () => {
    const id = await galleryWithLinks('Forged Links');
    const before = linksOf(id);
    // One well-formed link, then one an owner's save would refuse: neither is read.
    for (const [sortOrder, externalLinkUrl0] of [['upload_asc', 'https://forged.example.test/buy'], ['upload_desc', '']] as const) {
      const res = await moderate(id, 'Forged Links', { sortOrder, externalLinkLabel0: 'Buy here', externalLinkUrl0 });
      expect(res.status, sortOrder).toBe(303);
      expect(linksOf(id), sortOrder).toEqual(before);
    }
    const audits = moderationsOf(id);
    expect(audits.map((a) => (JSON.parse(a.metadata_json) as { fields: string[] }).fields))
      .toEqual([['sortOrder'], ['sortOrder']]);
  });

  // Defect caught: a crafted id takes a link off a gallery nobody is looking at.
  it('leaves another gallery\'s link alone when its id is posted', async () => {
    const id = await galleryWithLinks('Links Kept Elsewhere');
    await createGalleryViaApi('Posted Against', '#elsewhere');
    const target = findGalleryIdByName('Posted Against')!;
    // The order changes too, so the save has something of its own to write.
    expect((await moderate(target, 'Posted Against', {
      criteriaTags: '#elsewhere', sortOrder: 'upload_asc', removeLink: ALBUM.id,
    })).status).toBe(303);
    expect(linksOf(id).map((l) => l.id)).toEqual(LINK_IDS);
    expect(moderationsOf(target).map((a) => (JSON.parse(a.metadata_json) as { fields: string[] }).fields))
      .toEqual([['sortOrder']]);
  });

  // Defect caught: a refused moderation comes back with its boxes empty, so the
  // administrator types the reason, saves, and the abusive words stay up.
  it.each([
    ['the reason is missing', '', [FLAGGED.id]],
    ['a field is sent twice', ['Insulting.', 'Insulting.'], [FLAGGED.id]],
    ['a field is sent twice and both links are ticked', ['Insulting.', 'Insulting.'], LINK_IDS],
  ])('comes back with every tick kept when %s, and saves them once corrected', async (_why, reason, removeLink) => {
    const id = await galleryWithLinks('Ticks Kept');
    describeRudely(id);
    const ticks = { clearName: '1', clearDescription: '1', removeLink };
    const refused = await moderate(id, 'Ticks Kept', { description: 'rude words', ...ticks, reason });
    expect(refused.status).toBe(422);
    const kept = LINK_IDS.filter((linkId) => !removeLink.includes(linkId));
    const boxes = tickBoxes(refused.text);
    expect(boxes.filter((b) => b.checked).map((b) => [b.name, b.value])).toEqual([
      ['clearName', '1'], ['clearDescription', '1'], ...removeLink.map((linkId) => ['removeLink', linkId]),
    ]);
    expect(boxes.filter((b) => !b.checked).map((b) => b.value)).toEqual(kept);
    expect(linksOf(id)).toHaveLength(2);

    expect((await moderate(id, 'Ticks Kept', { ...ticks, reason: 'The words insult another member.' })).status).toBe(303);
    expect(linksOf(id).map((l) => l.id)).toEqual(kept);
    expect(wordsOf(id)).toEqual({ name: 'Gallery', description: '' });
  });

  // Defect caught: the form offers to clear the one gallery name nobody may
  // change, or hashtag boxes whose every use is refused.
  it('offers neither the name nor the hashtags of a Personal Gallery, and still clears its description', async () => {
    const id = await personalGalleryId();
    describeRudely(id);
    const res = await page(id);
    expect(res.status).toBe(200);
    expect(tickBoxes(res.text)).toEqual([{ name: 'clearDescription', value: '1', checked: false }]);
    expect(res.text).not.toMatch(/name="(criteriaTags|excludeTags)"/);

    // The form as it renders, refused first for its missing reason.
    const asRendered = { description: 'rude words', criteriaTags: '', clearDescription: '1' };
    const refused = await moderate(id, 'Personal Gallery', asRendered);
    expect(refused.status).toBe(422);
    expect(tickBoxes(refused.text)).toEqual([{ name: 'clearDescription', value: '1', checked: true }]);
    expect(refused.text).not.toMatch(/name="(criteriaTags|excludeTags)"/);

    expect((await moderate(id, 'Personal Gallery', { ...asRendered, reason: 'Insulting.' })).status).toBe(303);
    expect(wordsOf(id)).toEqual({ name: 'Personal Gallery', description: '' });

    // A named gallery's name can still be cleared.
    await createGalleryViaApi('Clearable Name');
    const named = await page(findGalleryIdByName('Clearable Name')!);
    expect(tickBoxes(named.text).map((b) => b.name)).toContain('clearName');
  });
});

// ── GET /members/:memberKey/galleries/:id/delete ───────────────────────────

describe('GET /members/:memberKey/galleries/:id/delete', () => {
  const page = (slug: string, id: string, cookie: string) => request(createApp())
    .get(`/members/${slug}/galleries/${id}/delete`).set('Cookie', cookie);

  // Defect caught: a member deletes a gallery without being shown which one, or
  // the page's own form does not delete it, or opening the page does.
  it('names the gallery and how much it shows, and deletes it only when its form is sent', async () => {
    await createGalleryViaApi('Confirmed Away', '#confirmdel');
    const db = new BetterSqlite3(TEST_DB_PATH);
    const itemId = insertMediaItem(db, { uploader_member_id: OWNER_ID });
    for (const tag of [`#by_${OWNER_SLUG}`, '#confirmdel']) {
      attachMediaTag(db, itemId, (db.prepare('SELECT id FROM tags WHERE tag_normalized = ?').get(tag) as { id: string }).id);
    }
    db.close();
    try {
      const id = findGalleryIdByName('Confirmed Away')!;
      const href = `/members/${OWNER_SLUG}/galleries/${id}/delete`;
      const res = await page(OWNER_SLUG, id, ownerCookie());
      expect(res.status).toBe(200);
      const facts = [...res.text.matchAll(/<dt>([^<]*)<\/dt>\s*<dd>([^<]*)<\/dd>/g)].map((m) => [m[1], m[2]]);
      expect(facts).toEqual([['Name', 'Confirmed Away'], ['Items', '1']]);
      expect(res.text).toMatch(/class="notice notice-warn" role="alert"/);
      expect(res.text).toContain(`href="/members/${OWNER_SLUG}/galleries"`);
      expect(findGalleryIdByName('Confirmed Away')).toBe(id);

      const form = new RegExp(`<form method="POST" action="${href}"[^>]*>([\\s\\S]*?)</form>`).exec(res.text)![1];
      const fields = Object.fromEntries(
        [...form.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]),
      );
      const sent = await request(createApp()).post(href).set('Cookie', ownerCookie()).type('form').send(fields);
      expect(sent.status).toBe(303);
      expect(findGalleryIdByName('Confirmed Away')).toBeUndefined();
    } finally {
      const cleanup = new BetterSqlite3(TEST_DB_PATH);
      cleanup.prepare('DELETE FROM media_items WHERE id = ?').run(itemId);
      cleanup.close();
    }
  });

  // Defect caught: a stale form that skipped the page deletes with no caution read.
  it('is where a delete sent without its confirmation lands', async () => {
    await createGalleryViaApi('Unconfirmed');
    const href = `/members/${OWNER_SLUG}/galleries/${findGalleryIdByName('Unconfirmed')!}/delete`;
    const res = await request(createApp()).post(href).set('Cookie', ownerCookie()).type('form').send({});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(href);
    expect(findGalleryIdByName('Unconfirmed')).toBeDefined();
  });

  // Defect caught: the page tells one member about another's gallery, or offers
  // a delete that would then be refused.
  it('is not found for another member\'s gallery, an unknown one or the Personal Gallery', async () => {
    await createGalleryViaApi('Not For Others');
    const id = findGalleryIdByName('Not For Others')!;
    const db = new BetterSqlite3(TEST_DB_PATH);
    const personalId = insertMemberGallery(db, {
      id: 'gallery_mg_other_default', owner_member_id: OTHER_ID, name: 'Personal Gallery', is_default: 1,
    });
    db.close();
    try {
      expect((await page(OWNER_SLUG, id, ownerCookie())).status).toBe(200);
      expect((await page(OTHER_SLUG, id, otherCookie())).status).toBe(404);
      expect((await page(OWNER_SLUG, id, otherCookie())).status).toBe(404);
      expect((await page(OWNER_SLUG, 'gallery_does_not_exist_zz', ownerCookie())).status).toBe(404);
      expect((await page(OTHER_SLUG, personalId, otherCookie())).status).toBe(404);
    } finally {
      const cleanup = new BetterSqlite3(TEST_DB_PATH);
      cleanup.prepare('DELETE FROM member_galleries WHERE id = ?').run(personalId);
      cleanup.close();
    }
    const visitor = await request(createApp()).get(`/members/${OWNER_SLUG}/galleries/${id}/delete`);
    expect(visitor.status).toBe(302);
    expect(visitor.headers.location).toMatch(/\/login/);
  });
});

// ── POST /members/:memberKey/galleries/:id/delete ──────────────────────────

describe('POST /members/:memberKey/galleries/:id/delete', () => {
  it('deletes the gallery and redirects with a flash', async () => {
    await createGalleryViaApi('Doomed');
    const id = findGalleryIdByName('Doomed')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/delete`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${OWNER_SLUG}/galleries`);
    expect(findGalleryIdByName('Doomed')).toBeUndefined();
  });

  // Defect caught: a member who just deleted a gallery is told it was saved.
  it('says the gallery was deleted',async () => {
    await createGalleryViaApi('Doomed Aloud');
    const id = findGalleryIdByName('Doomed Aloud')!;
    const banner = async (cookie: string): Promise<string> => {
      const res = await request(createApp()).get(`/members/${OWNER_SLUG}/galleries`)
        .set('Cookie', [ownerCookie(), cookie]);
      return /class="form-success-banner"[^>]*>([\s\S]*?)<\/div>/.exec(res.text)?.[1].replace(/<[^>]*>/g, '').trim() ?? '';
    };
    const deleted = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/delete`)
      .set('Cookie', ownerCookie()).type('form').send({ confirmed: '1' });
    expect(deleted.status).toBe(303);
    expect(await banner(flashCookieOf(deleted)!)).toBe('Deleted.');
  });

  it('returns 404 for an unknown gallery id', async () => {
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/gallery_does_not_exist_zz/delete`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(404);
  });

  it('cannot delete another member\'s gallery (404; row preserved)', async () => {
    await createGalleryViaApi('Survivor');
    const id = findGalleryIdByName('Survivor')!;
    const res = await request(createApp())
      .post(`/members/${OTHER_SLUG}/galleries/${id}/delete`)
      .set('Cookie', otherCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(404);
    expect(findGalleryIdByName('Survivor')).toBe(id);
  });

  // Defect caught: an administrator posting a curated gallery's id to the
  // delete action under their own member profile hard-deletes the curated
  // gallery, a write that belongs to the curator surface alone.
  it('an administrator cannot delete a curated gallery through their own member route (404; row preserved)', async () => {
    const db = new BetterSqlite3(TEST_DB_PATH);
    const curatedId = insertMemberGallery(db, { id: 'gallery_curated_keep', owner_member_id: SYSTEM_ID, name: 'Curated Keep' });
    db.close();
    const res = await request(createApp())
      .post(`/members/${ADMIN_SLUG}/galleries/${curatedId}/delete`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(404);
    expect(findGalleryIdByName('Curated Keep')).toBe(curatedId);
  });

  it('redirects unauthenticated', async () => {
    const res = await request(createApp()).post(`/members/${OWNER_SLUG}/galleries/some_id/delete`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/\/login/);
  });
});

// ── Profile link ──────────────────────────────────────────────────────────

describe('Member profile "My Galleries" link', () => {
  it('appears on the owner\'s own profile page', async () => {
    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="/members/${OWNER_SLUG}/galleries"`);
  });
});

// ── Current-items display ──────────────────────────────────────────────────

describe('gallery edit current-items display', () => {
  beforeEach(() => {
    const db = new BetterSqlite3(TEST_DB_PATH);
    db.pragma('foreign_keys = ON');
    db.prepare('DELETE FROM media_tags').run();
    db.prepare('DELETE FROM media_items').run();
    db.close();
  });

  it('GET /galleries/:id/edit shows the current-items thumbnail display when items match', async () => {
    // Create a gallery with criteria #pickedup; insert an item carrying
    // both #by_<owner> (auto on upload, simulated via factory tags) and
    // #pickedup so it matches the gallery's tag-AND.
    await createGalleryViaApi('Picked Up', '#pickedup');
    const id = findGalleryIdByName('Picked Up')!;

    const db = new BetterSqlite3(TEST_DB_PATH);
    db.pragma('foreign_keys = ON');
    const m = insertMediaItem(db, { uploader_member_id: OWNER_ID, source_filename: 'show.jpg', caption: null });
    // Tag the item with both criteria tags so it appears in the gallery.
    const findTagId = db.prepare(`SELECT id FROM tags WHERE tag_normalized = ?`);
    function tagId(display: string): string {
      const norm = display.toLowerCase();
      const existing = findTagId.get(norm) as { id: string } | undefined;
      if (existing) return existing.id;
      return insertFreeformTag(db, { id: `tag_${norm.slice(1)}`, tag_normalized: norm, tag_display: display });
    }
    attachMediaTag(db, m, tagId(`#by_${OWNER_SLUG}`));
    attachMediaTag(db, m, tagId('#pickedup'));
    db.close();

    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Items currently in this gallery');
    expect(res.text).toContain('show.jpg');
    expect(res.text).toContain(`/members/${OWNER_SLUG}/media/${m}/edit`);
    expect(res.text).not.toContain('member-media-picker');
  });

  // Defect caught: a thumbnail in the strip carries no size, so the browser
  // reserves no space for it and the edit form jumps as each one loads.
  it('gives every current-item thumbnail a width and a height', async () => {
    await createGalleryViaApi('Sized Thumbs', '#sizedthumbs');
    const id = findGalleryIdByName('Sized Thumbs')!;

    const db = new BetterSqlite3(TEST_DB_PATH);
    db.pragma('foreign_keys = ON');
    const findTagId = db.prepare(`SELECT id FROM tags WHERE tag_normalized = ?`);
    const tagId = (display: string): string =>
      (findTagId.get(display) as { id: string } | undefined)?.id
      ?? insertFreeformTag(db, { id: `tag_${display.slice(1)}`, tag_normalized: display, tag_display: display });
    for (const name of ['first.jpg', 'second.jpg']) {
      const m = insertMediaItem(db, { uploader_member_id: OWNER_ID, source_filename: name, caption: null });
      attachMediaTag(db, m, tagId(`#by_${OWNER_SLUG}`));
      attachMediaTag(db, m, tagId('#sizedthumbs'));
    }
    db.close();

    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    const thumbs = [...res.text.matchAll(/<div class="picker-cell">\s*(<img[^>]*>)/g)].map((m) => m[1]);
    expect(thumbs).toHaveLength(2);
    for (const img of thumbs) {
      expect(img, img).toMatch(/\swidth="\d+"/);
      expect(img, img).toMatch(/\sheight="\d+"/);
    }
  });

});

// Gallery create / edit / delete state-changing endpoints
// were unlimited per member, allowing image-worker resource exhaustion and
// DB contention on gallery-tag junction tables. The bucket is shared across
// the three write operations (`gallery-write:${memberId}`), so a member can
// distribute the abuse across all three handlers but the aggregate limit
// still fires.
describe('POST /members/:memberKey/galleries — rate limit', () => {
  it('member exceeding gallery-write rate-limit → 429 with Retry-After', async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
    const tuneDb = new BetterSqlite3(TEST_DB_PATH);
    insertSystemConfig(tuneDb, {
      config_key: 'gallery_write_rate_limit_per_hour',
      value_json: '2',
    });
    tuneDb.close();
    try {
      for (let i = 0; i < 2; i++) {
        const ok = await createGalleryViaApi(`RL Gallery ${i}`, '#rl');
        expect(ok.status).toBe(303);
      }
      const blocked = await createGalleryViaApi('RL Gallery Blocked', '#rl');
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      rlMod.resetRateLimitForTests();
    }
  });

  it('states the refusal on the list a rate-limited delete returns to', async () => {
    // The list is where a refused delete lands, and a list that simply
    // re-appears reads as though the gallery had been deleted. The bucket is
    // shared across the three write operations, so creates exhaust it and the
    // delete is what meets the limit.
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
    const tuneDb = new BetterSqlite3(TEST_DB_PATH);
    insertSystemConfig(tuneDb, {
      config_key: 'gallery_write_rate_limit_per_hour',
      value_json: '2',
      // Its own effective row: the case above sets the same key, and the two
      // would collide on the key and instant if both ran and both took the
      // insert's own timestamp. Both carry the same limit, so whichever row is
      // current gives this case the same budget.
      effective_start_at: '2026-01-02T00:00:00.000Z',
    });
    tuneDb.close();
    try {
      const created = await createGalleryViaApi('RL Delete Target', '#rldel');
      expect(created.status).toBe(303);
      const targetId = findGalleryIdByName('RL Delete Target')!;
      expect(await createGalleryViaApi('RL Delete Filler', '#rldel')).toMatchObject({ status: 303 });

      const blocked = await request(createApp())
        .post(`/members/${OWNER_SLUG}/galleries/${targetId}/delete`)
        .set('Cookie', ownerCookie())
        .type('form')
        .send({ confirmed: '1' });

      expect(blocked.status).toBe(429);
      expect(blocked.text).toContain('form-error-banner');
      expect(blocked.text).toMatch(/too many|try again/i);
      // The gallery is still listed, because nothing was deleted.
      expect(blocked.text).toContain('RL Delete Target');
    } finally {
      rlMod.resetRateLimitForTests();
    }
  });
});

// A gallery's address is made of its owner's profile address and its name, and
// the audit log outlives an erased account, so the log must hold neither.
describe('the audit entries of a member gallery', () => {
  // Defect caught: a member erases their account, and for years afterwards the
  // audit log still shows their name and the title they gave a gallery.
  it('name the member by id, never by profile address or gallery name', async () => {
    // Other cases here tune the hourly limit on gallery writes down and spend
    // it; this one is not about the limit, so each act starts with none spent.
    const rlMod = await import('../../src/services/rateLimitService');
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const before = (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;
      rlMod.resetRateLimitForTests();
      expect((await createGalleryViaApi('Zanzibar Holiday', '#auditwords')).status).toBe(303);
      const id = findGalleryIdByName('Zanzibar Holiday')!;
      expect(id).toBe(`gallery_${OWNER_SLUG}_zanzibar_holiday`);
      const post = (url: string, cookie: string, body: Record<string, string>) => {
        rlMod.resetRateLimitForTests();
        return request(createApp()).post(url).set('Cookie', cookie).type('form').send(body);
      };
      const form = { name: 'Zanzibar Holiday', description: '', criteriaTags: '#auditwords', excludeTags: '' };

      expect((await post(`/members/${OWNER_SLUG}/galleries/${id}/edit`, ownerCookie(),
        { ...form, sortOrder: 'caption_asc' })).status).toBe(303);
      expect((await post(`/admin/curator/galleries/${id}/edit`, adminCookie(),
        { ...form, sortOrder: 'upload_asc', criteriaTags: '#auditwords #auditmod', reason: '' })).status).toBe(303);
      expect((await post(`/members/${OWNER_SLUG}/galleries/${id}/delete`, ownerCookie(),
        { confirmed: '1' })).status).toBe(303);

      // The table is append-only, so the rows past the first count are the ones
      // these four acts wrote.
      const rows = db.prepare(
        'SELECT action_type, actor_member_id, entity_id, metadata_json FROM audit_entries ORDER BY rowid LIMIT -1 OFFSET ?',
      ).all(before) as Array<{ action_type: string; actor_member_id: string; entity_id: string; metadata_json: string }>;
      expect(rows.map((r) => [r.action_type, r.actor_member_id])).toEqual([
        ['media.member_gallery_created', OWNER_ID],
        ['media.member_gallery_updated', OWNER_ID],
        ['media.member_gallery_moderated', ADMIN_ID],
        ['media.member_gallery_deleted', OWNER_ID],
      ]);
      for (const row of rows) {
        const stored = `${row.entity_id} ${row.metadata_json}`.toLowerCase();
        expect(stored, row.action_type).not.toContain(OWNER_SLUG);
        expect(stored, row.action_type).not.toContain('zanzibar');
        // Both halves of the address can be guessed, so a hash anyone can
        // compute from them names the member as plainly as the address does.
        expect(stored, row.action_type).not.toContain(createHash('sha256').update(id).digest('hex'));
        expect((JSON.parse(row.metadata_json) as { ownerMemberId: string }).ownerMemberId, row.action_type).toBe(OWNER_ID);
      }
      // The hashtag naming the owner is on every member gallery and nobody can
      // change it, so it is left out; the ones the administrator changed stay.
      const moderated = JSON.parse(rows[2]!.metadata_json) as Record<'before' | 'after', { criteriaTags: string[] }>;
      expect(moderated.before.criteriaTags).toEqual(['#auditwords']);
      expect(moderated.after.criteriaTags).toEqual(['#auditmod', '#auditwords']);
      // One gallery's entries still read as one gallery's.
      expect(new Set(rows.map((r) => r.entity_id)).size).toBe(1);
    } finally { db.close(); }
  });
});

// A double click, a back-button re-post or a second tab sends the same create
// or delete again. The repeat reports the first outcome (same redirect, same
// banner), writes no second row or audit entry, and spends no gallery-write
// slot. The limit is tuned to two so a spent slot shows as a refusal.
describe('POST /members/:memberKey/galleries — submitted twice', () => {
  function flashOf(res: TestResponse): string | undefined {
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    return cookies.find((c) => c.startsWith('footbag_flash='))?.split(';')[0];
  }

  function auditCount(actionType: string, entityId: string): number {
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      return (db.prepare(
        'SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = ? AND entity_id = ?',
      ).get(actionType, entityId) as { n: number }).n;
    } finally { db.close(); }
  }

  function deleteViaApi(slug: string, cookie: string, id: string): Promise<TestResponse> {
    return request(createApp())
      .post(`/members/${slug}/galleries/${id}/delete`)
      .set('Cookie', cookie)
      .type('form')
      .send({ confirmed: '1' });
  }

  beforeAll(() => {
    const tuneDb = new BetterSqlite3(TEST_DB_PATH);
    // Its own effective instant, so it cannot collide with the rate-limit
    // cases' rows for the same key; all carry the same limit.
    insertSystemConfig(tuneDb, {
      config_key: 'gallery_write_rate_limit_per_hour',
      value_json: '2',
      effective_start_at: '2026-01-03T00:00:00.000Z',
    });
    tuneDb.close();
  });

  beforeEach(async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
  });

  afterAll(async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
  });

  it('a repeated create answers like the first and spends no slot', async () => {
    const first = await createGalleryViaApi('Twice Created', '#twice');
    expect(first.status).toBe(303);
    const id = findGalleryIdByName('Twice Created')!;

    const second = await createGalleryViaApi('Twice Created', '#twice');
    expect(second.status, 'a repeated create is not an error').toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(first.headers.location).toBe(`/media/${id}`);
    expect(flashOf(first)).toContain('media_saved%3Ashare');
    expect(flashOf(second)).toBe(flashOf(first));

    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      const n = db.prepare('SELECT COUNT(*) AS n FROM member_galleries WHERE owner_member_id = ?').get(OWNER_ID) as { n: number };
      expect(n.n).toBe(1);
    } finally { db.close(); }
    expect(auditCount('media.member_gallery_created', memberGalleryAuditId(id))).toBe(1);

    // One slot spent so far, so the second of two still lands; the third
    // create proves the limit of two is the one in force.
    expect((await createGalleryViaApi('After The Repeat', '#twice')).status).toBe(303);
    expect((await createGalleryViaApi('Past The Limit', '#twice')).status).toBe(429);
  });

  it('a repeated delete answers like the first, writes one audit row and spends no slot', async () => {
    // Create and delete spend both slots, so a repeat that counted would be
    // refused.
    expect((await createGalleryViaApi('Twice Deleted', '#twicedel')).status).toBe(303);
    const id = findGalleryIdByName('Twice Deleted')!;

    const first = await deleteViaApi(OWNER_SLUG, ownerCookie(), id);
    expect(first.status).toBe(303);
    const second = await deleteViaApi(OWNER_SLUG, ownerCookie(), id);
    expect(second.status, 'a repeated delete is not an error').toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(flashOf(first)).toContain('media_saved%3Adelete');
    expect(flashOf(second)).toBe(flashOf(first));
    expect(auditCount('media.member_gallery_deleted', memberGalleryAuditId(id))).toBe(1);
  });

  // A same-name gallery with different hashtags is refused by the form's own
  // check before anything is written, so it spends no slot; the next real
  // create is the one that fills the bucket.
  it('a same-name gallery with different hashtags is refused without spending a slot', async () => {
    expect((await createGalleryViaApi('Counted Name', '#one')).status).toBe(303);
    expect((await createGalleryViaApi('Counted Name', '#two')).status).toBe(422);
    expect((await createGalleryViaApi('Fills The Bucket', '#one')).status).toBe(303);
    expect((await createGalleryViaApi('Refused For Limit', '#one')).status).toBe(429);
  });

  // Defect caught: the repeat of the create that used the last slot is refused
  // as rate-limited, so a member's double click on their last allowed create
  // reports an error for a gallery that was made. Recognising the repeat reads
  // only what the member stored, so answering it past a closed bucket gives
  // nothing away; a create that is not a repeat is still refused.
  it('a repeat of the create that filled the bucket still answers like the first', async () => {
    expect((await createGalleryViaApi('Closed First', '#closed')).status).toBe(303);
    const last = await createGalleryViaApi('Closed Second', '#closed');
    expect(last.status).toBe(303);
    const repeat = await createGalleryViaApi('Closed Second', '#closed');
    expect(repeat.status).toBe(303);
    expect(flashOf(repeat)).toBe(flashOf(last));
    const fresh = await createGalleryViaApi('Closed Third', '#closed');
    expect(fresh.status).toBe(429);
    expect(fresh.headers['retry-after']).toBeDefined();
  });

  // Defect caught: an edit submitted twice rewrites the unchanged values
  // again, writes a second audit row and spends a second slot, so a double
  // click on the last allowed edit is refused as rate-limited.
  it('an edit submitted twice answers like the first, writes one audit row and spends no slot', async () => {
    expect((await createGalleryViaApi('Edited Twice', '#edittwice')).status).toBe(303);
    const id = findGalleryIdByName('Edited Twice')!;
    const edit = () => request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name: 'Edited Twice', description: 'changed once', sortOrder: 'upload_desc', criteriaTags: '#edittwice', excludeTags: '' });

    // The create and this edit spend both slots, so a repeat that counted
    // would be refused.
    const first = await edit();
    expect(first.status).toBe(303);
    const second = await edit();
    expect(second.status, 'a repeated edit is not an error').toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(flashOf(second)).toBe(flashOf(first));
    expect(auditCount('media.member_gallery_updated', memberGalleryAuditId(id))).toBe(1);
  });

  // Defect caught: renaming a gallery to a name the member already uses is a
  // server error page that loses the edit, or a refusal that costs the member
  // one of their hourly saves.
  it('refuses a rename to a name the member already uses, keeping what was typed and spending no slot', async () => {
    const seedDb = new BetterSqlite3(TEST_DB_PATH);
    seedDb.pragma('foreign_keys = ON');
    const taken = insertMemberGallery(seedDb, { owner_member_id: OWNER_ID, name: 'Taken Name' });
    const id = insertMemberGallery(seedDb, { owner_member_id: OWNER_ID, name: 'Free Name' });
    // Another member's gallery of the same name is no obstacle to this one.
    insertMemberGallery(seedDb, { owner_member_id: OTHER_ID, name: 'Shared Name' });
    seedDb.close();
    const names = () => {
      const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
      try {
        return (db.prepare('SELECT id, name, description FROM member_galleries WHERE id IN (?, ?) ORDER BY name')
          .all(taken, id) as Array<{ id: string; name: string; description: string }>);
      } finally { db.close(); }
    };
    const before = names();
    const rename = (name: string) => request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ name, description: 'Typed before the refusal', sortOrder: 'caption_asc', criteriaTags: '#renamed', excludeTags: '' });

    // More refusals than the limit of two in force, so one that counted would
    // turn into a rate-limit answer here or on the saves below.
    for (let i = 0; i < 3; i += 1) {
      const refused = await rename('Taken Name');
      expect(refused.status, `refusal ${i + 1}`).toBe(422);
      const at = refused.text.indexOf('id="gallery-name"');
      const field = refused.text.slice(at, refused.text.indexOf('</div>', at));
      expect(field).toContain('value="Taken Name"');
      expect(field).toContain('form-field-error');
      expect(refused.text).toContain('Typed before the refusal');
      expect(refused.text).toContain('>#renamed</textarea>');
    }
    expect(names()).toEqual(before);

    expect((await rename('Shared Name')).status).toBe(303);
    expect((await rename('Free Again')).status).toBe(303);
    expect((await rename('Past The Limit')).status).toBe(429);
  });

  // Defect caught: an administrator creating a gallery of their own on their
  // member page is treated as an administrator acting on someone else's, so
  // their double click is refused as "already exists" instead of answered.
  it("an administrator's repeated create on their own member page answers like the first", async () => {
    const create = () => createGalleryViaApi('Admin Own Twice', '#adminown', { slug: ADMIN_SLUG, cookie: adminCookie() });
    const first = await create();
    expect(first.status).toBe(303);
    const second = await create();
    expect(second.status).toBe(303);
    expect(flashOf(second)).toBe(flashOf(first));
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const n = db.prepare('SELECT COUNT(*) AS n FROM member_galleries WHERE owner_member_id = ? AND name = ?')
        .get(ADMIN_ID, 'Admin Own Twice') as { n: number };
      expect(n.n).toBe(1);
    } finally { db.close(); }
  });

  // A delete the member may not make changes nothing, so it spends no slot.
  it("a refused delete of another member's live gallery spends no slot", async () => {
    const created = await createGalleryViaApi('Not Yours', '#notyours', { slug: OTHER_SLUG, cookie: otherCookie() });
    expect(created.status).toBe(303);
    const theirs = findGalleryIdByName('Not Yours')!;
    for (let i = 0; i < 2; i++) {
      expect((await deleteViaApi(OWNER_SLUG, ownerCookie(), theirs)).status, `refused attempt ${i + 1}`).toBe(404);
    }
    expect((await createGalleryViaApi('Mine To Delete', '#mine')).status).toBe(303);
    const mine = findGalleryIdByName('Mine To Delete')!;
    expect((await deleteViaApi(OWNER_SLUG, ownerCookie(), mine)).status).toBe(303);
    expect(findGalleryIdByName('Not Yours')).toBe(theirs);
  });

  it("a delete of another member's already-deleted gallery is a plain 404", async () => {
    // The other member's own gallery, created and deleted by them; its id is
    // derivable from their slug and the name, so it must not read as known.
    const created = await createGalleryViaApi('Gone Elsewhere', '#gone', { slug: OTHER_SLUG, cookie: otherCookie() });
    expect(created.status).toBe(303);
    const id = findGalleryIdByName('Gone Elsewhere')!;
    expect((await deleteViaApi(OTHER_SLUG, otherCookie(), id)).status).toBe(303);

    const probe = await deleteViaApi(OWNER_SLUG, ownerCookie(), id);
    expect(probe.status).toBe(404);
    expect(flashOf(probe)).toBeUndefined();
  });
});

// The Personal Gallery is materialized by the upload path rather than composed
// by the member: its row id is derived from its fixed name, and its single
// criteria tag is what makes it hold everything the member has uploaded. It is
// therefore not theirs to rename or delete, and the parts that carry those two
// properties are not editable, while ordinary preferences on it still are.
describe('the member Personal Gallery is protected from rename and deletion', () => {
  const PERSONAL = 'Personal Gallery';

  // Each call sends a different picture: the same one again is a repeat of the
  // first upload, which adds nothing, whatever its file name.
  let picture = 0;
  async function uploadOnePhoto(filename: string): Promise<TestResponse> {
    picture += 1;
    const jpeg = await sharp({
      create: { width: 256, height: 256, channels: 3, background: { r: 10 * picture, g: 100, b: 150 } },
    }).jpeg().toBuffer();
    return request(createApp())
      .post(`/members/${OWNER_SLUG}/media/upload`)
      .set('Cookie', ownerCookie())
      .field('mediaType', 'photo')
      .attach('photoFiles', jpeg, filename);
  }

  function readGallery(name: string): { id: string; name: string; description: string } | undefined {
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      return db.prepare(
        'SELECT id, name, description FROM member_galleries WHERE owner_member_id = ? AND is_default = 1',
      ).get(OWNER_ID) as { id: string; name: string; description: string } | undefined;
    } finally {
      db.close();
    }
  }

  function readCriteriaTags(galleryId: string): string[] {
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const rows = db.prepare(`
        SELECT t.tag_display
        FROM member_gallery_tags gt
        JOIN tags t ON t.id = gt.tag_id
        WHERE gt.gallery_id = ?
        ORDER BY t.tag_display
      `).all(galleryId) as Array<{ tag_display: string }>;
      return rows.map((r) => r.tag_display);
    } finally {
      db.close();
    }
  }

  function editPersonalGallery(
    galleryId: string,
    fields: { name?: string; description?: string; criteriaTags?: string; excludeTags?: string },
  ): Promise<TestResponse> {
    return request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${galleryId}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: fields.name ?? PERSONAL,
        description: fields.description ?? 'Everything I have uploaded.',
        sortOrder: 'upload_desc',
        criteriaTags: fields.criteriaTags ?? '',
        excludeTags: fields.excludeTags ?? '',
      });
  }

  it('refuses a rename and leaves the stored name alone', async () => {
    await uploadOnePhoto(`personal-rename-${Date.now()}.jpg`);
    const before = readGallery(PERSONAL)!;
    expect(before.name).toBe(PERSONAL);

    const res = await editPersonalGallery(before.id, { name: 'My Best Shots' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('cannot be renamed');
    expect(readGallery(PERSONAL)!.name).toBe(PERSONAL);
  });

  it('refuses criteria and exclude tags, which would narrow it below everything the member owns', async () => {
    await uploadOnePhoto(`personal-criteria-${Date.now()}.jpg`);
    const gallery = readGallery(PERSONAL)!;
    const before = readCriteriaTags(gallery.id);

    const res = await editPersonalGallery(gallery.id, { criteriaTags: '#freestyle' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('takes no criteria or exclude hashtags');
    expect(readCriteriaTags(gallery.id)).toEqual(before);

    const excluded = await editPersonalGallery(gallery.id, { excludeTags: '#freestyle' });
    expect(excluded.status).toBe(422);
  });

  it('still accepts a description change, which carries none of its identity', async () => {
    await uploadOnePhoto(`personal-desc-${Date.now()}.jpg`);
    const gallery = readGallery(PERSONAL)!;

    const res = await editPersonalGallery(gallery.id, { description: 'My own words.' });
    expect(res.status).toBe(303);
    expect(readGallery(PERSONAL)!.description).toBe('My own words.');
  });

  it('refuses a delete and leaves the row in place', async () => {
    await uploadOnePhoto(`personal-delete-${Date.now()}.jpg`);
    const gallery = readGallery(PERSONAL)!;

    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${gallery.id}/delete`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({ confirmed: '1' });
    expect(res.status).toBe(404);
    expect(readGallery(PERSONAL)).toBeDefined();
  });

  // The upload finds this gallery by its fixed name, so one renamed away would
  // no longer be found and a second would be made beside it.
  it('leaves the next upload working after a rename attempt', async () => {
    const stamp = Date.now();
    const firstFile = `personal-regression-first-${stamp}.jpg`;
    const secondFile = `personal-regression-second-${stamp}.jpg`;

    await uploadOnePhoto(firstFile);
    const gallery = readGallery(PERSONAL)!;

    await editPersonalGallery(gallery.id, { name: 'Renamed Away' });

    const second = await uploadOnePhoto(secondFile);
    expect(second.status).toBe(303);

    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const stored = db.prepare(`
        SELECT source_filename FROM media_items
        WHERE uploader_member_id = ? AND source_filename IN (?, ?)
        ORDER BY source_filename
      `).all(OWNER_ID, firstFile, secondFile) as Array<{ source_filename: string }>;
      expect(stored.map((r) => r.source_filename)).toEqual([firstFile, secondFile]);
    } finally {
      db.close();
    }
  });

  it('offers no delete control for it on the galleries list', async () => {
    await uploadOnePhoto(`personal-list-${Date.now()}.jpg`);
    const gallery = readGallery(PERSONAL)!;

    const res = await request(createApp())
      .get(`/members/${OWNER_SLUG}/galleries`)
      .set('Cookie', ownerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(PERSONAL);
    expect(res.text).not.toContain(`/galleries/${gallery.id}/delete`);
    // The edit link stays: per-item edit and delete links live inside a
    // gallery's edit form and nowhere else.
    expect(res.text).toContain(`/galleries/${gallery.id}/edit`);
  });

  // The protection above keys on the stored default flag, so it only holds
  // while the Personal Gallery is the one row standing on that name. A gallery
  // of the member's own that takes the name is adopted by the upload path in
  // its place, so the name is reserved on create and on rename.
  it('refuses to create a gallery on the reserved name, leaving the next upload to materialize the real one', async () => {
    const refused = await createGalleryViaApi(PERSONAL);
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('reserved for your Personal Gallery');
    expect(findGalleryIdByName(PERSONAL)).toBeUndefined();

    const upload = await uploadOnePhoto(`personal-reserved-${Date.now()}.jpg`);
    expect(upload.status).toBe(303);
    const materialized = readGallery(PERSONAL);
    expect(materialized).toBeDefined();
    expect(readCriteriaTags(materialized!.id)).toEqual([`#by_${OWNER_SLUG}`]);
  });

  // A name that differs only in case or punctuation makes the same address, so
  // two of the member's galleries would answer to one name.
  it('refuses a name that only derives the same row id', async () => {
    const refused = await createGalleryViaApi('personal gallery!');
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('reserved for your Personal Gallery');
    expect(findGalleryIdByName('personal gallery!')).toBeUndefined();

    const upload = await uploadOnePhoto(`personal-slug-${Date.now()}.jpg`);
    expect(upload.status).toBe(303);
    expect(readGallery(PERSONAL)).toBeDefined();
  });

  it('refuses to rename a gallery of the member\'s own onto the reserved name', async () => {
    const created = await createGalleryViaApi('My Best Shots');
    expect(created.status).toBe(303);
    const galleryId = findGalleryIdByName('My Best Shots')!;

    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${galleryId}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: PERSONAL,
        description: 'desc',
        sortOrder: 'upload_desc',
        criteriaTags: '#tag1',
        excludeTags: '',
      });
    expect(res.status).toBe(422);
    expect(res.text).toContain('reserved for your Personal Gallery');
    expect(findGalleryIdByName('My Best Shots')).toBe(galleryId);
    expect(findGalleryIdByName(PERSONAL)).toBeUndefined();
  });
});

// Gallery text a person typed is cleaned before it is checked and stored:
// tags and entities dropped, control characters removed, Unicode composed and
// whitespace tidied, so limits, uniqueness and change detection all work on
// what is actually stored.
describe('gallery text is cleaned before it is checked and stored', () => {
  beforeEach(async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
  });

  function galleryRow(id: string): { name: string; description: string } {
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      return db.prepare('SELECT name, description FROM member_galleries WHERE id = ?')
        .get(id) as { name: string; description: string };
    } finally { db.close(); }
  }

  function galleryAuditCount(actionType: string, id: string): number {
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      return (db.prepare(
        'SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = ? AND entity_id = ?',
      ).get(actionType, id) as { n: number }).n;
    } finally { db.close(); }
  }

  // Defect caught: a gallery name, description or link label is stored with
  // live markup, a control character, CRLF line ends or a decomposed accent.
  it('an edit stores the cleaned name, description and link label', async () => {
    await createGalleryViaApi('Clean Target', '#cleanme');
    const id = findGalleryIdByName('Clean Target')!;
    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: 'Clean <b>Target</b>\u0085 Café',
        description: '<i>First</i>\u0085 para\r\n\r\nSecond para',
        sortOrder: 'upload_desc',
        criteriaTags: '#cleanme',
        excludeTags: '',
        externalLinkLabel0: '<b>Project</b>\u0085 page',
        externalLinkUrl0: 'https://example.com/project',
      });
    expect(res.status).toBe(303);
    expect(galleryRow(id)).toEqual({
      name: 'Clean Target Café',
      description: 'First para\n\nSecond para',
    });
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const labels = db.prepare('SELECT label FROM gallery_external_links WHERE gallery_id = ?')
        .all(id) as Array<{ label: string }>;
      expect(labels).toEqual([{ label: 'Project page' }]);
    } finally { db.close(); }
  });

  // Defect caught: a markup-only name passes the required check and stores a
  // gallery whose name is empty once rendered.
  it('refuses a name that is only markup, and creates nothing', async () => {
    const res = await createGalleryViaApi('<b></b>');
    expect(res.status).toBe(422);
    expect(res.text).toContain('Gallery name is required.');
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const n = db.prepare('SELECT COUNT(*) AS n FROM member_galleries WHERE owner_member_id = ?')
        .get(OWNER_ID) as { n: number };
      expect(n.n).toBe(0);
    } finally { db.close(); }
  });

  // Defect caught: the per-owner unique-name check runs on the raw name, so a
  // second gallery whose name differs only by markup is stored under the same
  // visible name as the first.
  it('a name that differs from an existing one only by markup collides with it', async () => {
    expect((await createGalleryViaApi('Same Visible', '#first')).status).toBe(303);
    const res = await createGalleryViaApi('<b>Same</b> Visible', '#second');
    expect(res.status).toBe(422);
    expect(res.text).toContain('already exists for this owner');
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const rows = db.prepare('SELECT name FROM member_galleries WHERE owner_member_id = ?')
        .all(OWNER_ID) as Array<{ name: string }>;
      expect(rows).toEqual([{ name: 'Same Visible' }]);
    } finally { db.close(); }
  });

  // Defect caught: an owner saving the form untouched over a description stored
  // before cleaning existed is treated as a change, so it spends a slot and
  // writes an audit row for an edit nobody made.
  it('an untouched save over an older uncleaned description changes and records nothing', async () => {
    await createGalleryViaApi('Older Text', '#older');
    const id = findGalleryIdByName('Older Text')!;
    const db = new BetterSqlite3(TEST_DB_PATH);
    try {
      db.prepare('UPDATE member_galleries SET description = ? WHERE id = ?').run('<b>desc</b>', id);
    } finally { db.close(); }

    const res = await request(createApp())
      .post(`/members/${OWNER_SLUG}/galleries/${id}/edit`)
      .set('Cookie', ownerCookie())
      .type('form')
      .send({
        name: 'Older Text', description: '<b>desc</b>', sortOrder: 'upload_desc',
        criteriaTags: '#older', excludeTags: '',
      });
    expect(res.status).toBe(303);
    expect(galleryAuditCount('media.member_gallery_updated', memberGalleryAuditId(id))).toBe(0);
    expect(galleryRow(id).description).toBe('<b>desc</b>');
  });

  // Defect caught: an administrator's moderation reason that is only markup
  // passes as a reason, or a real one is stored with its markup and control
  // characters in the ledger and the owner's notice.
  it('refuses a markup-only moderation reason and stores a real one cleaned', async () => {
    await createGalleryViaApi('Moderated Clean');
    const id = findGalleryIdByName('Moderated Clean')!;
    const moderate = (reason: string) => request(createApp())
      .post(`/admin/curator/galleries/${id}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Moderated Clean', description: '', sortOrder: 'upload_desc',
        criteriaTags: '#tag1', excludeTags: '', clearName: '1', reason,
      });

    const refused = await moderate('<b></b>');
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('Enter the reason');
    expect(galleryRow(id).name).toBe('Moderated Clean');

    const done = await moderate('Abusive <b>name</b>\u0085 here');
    expect(done.status).toBe(303);
    const db = new BetterSqlite3(TEST_DB_PATH, { readonly: true });
    try {
      const rows = db.prepare(
        "SELECT reason_text FROM audit_entries WHERE action_type = 'media.member_gallery_moderated' AND entity_id = ?",
      ).all(memberGalleryAuditId(id)) as Array<{ reason_text: string }>;
      expect(rows).toEqual([{ reason_text: 'Abusive name here' }]);
    } finally { db.close(); }
  });
});
