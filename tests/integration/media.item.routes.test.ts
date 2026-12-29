/**
 * Integration tests for the standalone item viewer at GET /media/item/:mediaId.
 *
 * This is the shared viewer reached from every tag-query surface (browse,
 * member profile, teaching examples). The ?tag= / ?exclude= / ?sort= context
 * rebuilds the same ordered set the tile was clicked in, so prev/next walk it
 * and wrap modulo the set. With no resolvable tag context (or an item past the
 * render cap) the page shows a single item with no pager and a ?back= return.
 *
 * Covers: wrapping prev/next over a tag set, context preserved in pager hrefs,
 * sort selection reordering the set, one-item set hiding the pager, the
 * single-item fallback for unresolved/absent context, validated ?back=,
 * uploader-attribution viewer gating, the browse-tile round-trip, and 404.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  createMemberAtTier,
  createTestSessionJwt,
  insertFreeformTag,
  insertMediaItem,
  insertVideoMediaItem,
  attachMediaTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3131');

let createApp: Awaited<ReturnType<typeof importApp>>;

const SYSTEM_ID = 'member-item-system-001';
const REGULAR_ID = 'member-item-regular-001';
const VIEWER_ID = 'member-item-viewer-001';
const TS = '2026-04-29T12:00:00.000Z';

function viewerCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: VIEWER_ID })}`;
}

// Badge assertions read the uploader credit alone: the site header links to the
// Hall of Fame, so a page-wide search for the honour label matches whether or
// not the credit carries it.
function uploaderCredit(html: string): string {
  const start = html.indexOf('<p class="gallery-item-uploader">');
  if (start === -1) return '';
  return html.slice(start, html.indexOf('</p>', start));
}

// Ordered set under #wrapset, upload_desc: C (newest), B, A (oldest).
const ITEM_A = 'media_item_a';
const ITEM_B = 'media_item_b';
const ITEM_C = 'media_item_c';
const SOLO = 'media_item_solo';
const MIX_PHOTO = 'media_item_mix_photo';
const MIX_VIDEO = 'media_item_mix_video';

// The href of the link wrapping the photo, or null when the photo is unlinked.
function photoLinkHref(html: string): string | null {
  const m = html.match(/<a href="([^"]*)" rel="next" aria-label="Next" class="gallery-item-next">\s*<img /);
  return m ? m[1] : null;
}

// The href of the pager's Next button.
function nextButtonHref(html: string): string | null {
  const m = html.match(/<a href="([^"]*)" class="btn btn-outline" rel="next">/);
  return m ? m[1] : null;
}

let WRAP_TAG_ID = '';
let SOLO_TAG_ID = '';
let BY_REGULAR_TAG_ID = '';

function openDb(): BetterSqlite3.Database {
  const db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
  return db;
}

function insertPhoto(
  db: BetterSqlite3.Database,
  o: { id: string; uploader?: string; caption?: string; uploaded_at?: string },
): string {
  const uploader = o.uploader ?? SYSTEM_ID;
  return insertMediaItem(db, {
    id: o.id,
    uploader_member_id: uploader,
    caption: o.caption ?? null,
    uploaded_at: o.uploaded_at ?? TS,
    s3_key_thumb: `${uploader}/detached/${o.id}-thumb.jpg`,
    s3_key_display: `${uploader}/detached/${o.id}-display.jpg`,
    width_px: 1000,
    height_px: 600,
    moderation_status: 'active',
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID, slug: 'item_system', is_system: 1, real_name: 'Footbag Hacky', display_name: 'Footbag Hacky' });
  // The uploader holds a purchased tier and an honour, so one item exercises
  // both halves of the credit: standing a signed-in reader sees, and honours
  // every reader sees.
  createMemberAtTier(db, {
    id: REGULAR_ID,
    slug: 'item_regular',
    tier: 'tier2',
    memberOverrides: { display_name: 'Item Regular', is_hof: 1 },
  });
  insertMember(db, { id: VIEWER_ID, slug: 'item_viewer', display_name: 'Item Viewer' });

  WRAP_TAG_ID = insertFreeformTag(db, { tag_normalized: '#wrapset', tag_display: '#wrapset' });
  SOLO_TAG_ID = insertFreeformTag(db, { tag_normalized: '#soloset', tag_display: '#soloset' });
  BY_REGULAR_TAG_ID = insertFreeformTag(db, { tag_normalized: '#by_item_regular', tag_display: '#by_item_regular' });

  insertPhoto(db, { id: ITEM_A, caption: 'wrap-item-a', uploaded_at: '2026-07-01T00:00:00.000Z' });
  insertPhoto(db, { id: ITEM_B, caption: 'wrap-item-b', uploaded_at: '2026-07-02T00:00:00.000Z', uploader: REGULAR_ID });
  insertPhoto(db, { id: ITEM_C, caption: 'wrap-item-c', uploaded_at: '2026-07-03T00:00:00.000Z' });
  for (const id of [ITEM_A, ITEM_B, ITEM_C]) attachMediaTag(db, id, WRAP_TAG_ID);
  // The middle item is attributed to a real member, exercising uploader gating.
  attachMediaTag(db, ITEM_B, BY_REGULAR_TAG_ID);

  // One-item set under its own tag.
  insertPhoto(db, { id: SOLO, caption: 'solo-item', uploaded_at: '2026-07-04T00:00:00.000Z' });
  attachMediaTag(db, SOLO, SOLO_TAG_ID);

  // A two-item set mixing a video and a photo, so the video has a next item to
  // link to and still must not be wrapped in one.
  const mixTag = insertFreeformTag(db, { tag_normalized: '#mixset', tag_display: '#mixset' });
  insertPhoto(db, { id: MIX_PHOTO, caption: 'mix-photo', uploaded_at: '2026-07-05T00:00:00.000Z' });
  attachMediaTag(db, MIX_PHOTO, mixTag);
  insertVideoMediaItem(db, {
    id: MIX_VIDEO,
    uploader_member_id: SYSTEM_ID,
    caption: 'mix-video',
    uploaded_at: '2026-07-06T00:00:00.000Z',
    video_platform: 'youtube',
    video_id: 'dQw4w9WgXcQ',
    video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    thumbnail_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  });
  attachMediaTag(db, MIX_VIDEO, mixTag);

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /media/item/:mediaId — tag-query context', () => {
  it('wraps prev/next over the tag set and preserves the context in the pager hrefs', async () => {
    // Order C, B, A. First item C: prev wraps to A, next is B.
    const first = await request(createApp()).get(`/media/item/${ITEM_C}?tag=wrapset`);
    expect(first.status).toBe(200);
    expect(first.text).toContain('wrap-item-c');
    expect(first.text).toContain('rel="prev"');
    expect(first.text).toContain('rel="next"');
    // Handlebars escapes '=' to '&#x3D;' and '&' to '&amp;' in attribute values.
    expect(first.text).toContain(`href="/media/item/${ITEM_A}?tag&#x3D;wrapset"`); // prev wraps to last
    expect(first.text).toContain(`href="/media/item/${ITEM_B}?tag&#x3D;wrapset"`); // next

    // Last item A: prev is B, next wraps to first C.
    const last = await request(createApp()).get(`/media/item/${ITEM_A}?tag=wrapset`);
    expect(last.status).toBe(200);
    expect(last.text).toContain(`href="/media/item/${ITEM_B}?tag&#x3D;wrapset"`); // prev
    expect(last.text).toContain(`href="/media/item/${ITEM_C}?tag&#x3D;wrapset"`); // next wraps to first
  });

  it('back link returns to the browse results for the same query', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_B}?tag=wrapset`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/media/browse?tag&#x3D;wrapset"');
  });

  it('applies the sort selection to the ordered set and carries it in the hrefs', async () => {
    // upload_asc reverses the set to A, B, C. First item A: prev wraps to C, next is B.
    const res = await request(createApp()).get(`/media/item/${ITEM_A}?tag=wrapset&sort=upload_asc`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="/media/item/${ITEM_C}?tag&#x3D;wrapset&amp;sort&#x3D;upload_asc"`); // prev wraps to last
    expect(res.text).toContain(`href="/media/item/${ITEM_B}?tag&#x3D;wrapset&amp;sort&#x3D;upload_asc"`); // next
  });

  it('hides the pager for a one-item set', async () => {
    const res = await request(createApp()).get(`/media/item/${SOLO}?tag=soloset`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('solo-item');
    expect(res.text).not.toContain('rel="prev"');
    expect(res.text).not.toContain('rel="next"');
  });

  it('links the photo to the same next item as the Next button, following sort and wrap', async () => {
    // A reader clicking the photo must land where Next lands: the next item in
    // this set's own order, wrapping from the last back to the first.
    const cases = [
      { from: ITEM_C, query: 'tag=wrapset', next: ITEM_B },                      // middle of upload_desc
      { from: ITEM_A, query: 'tag=wrapset', next: ITEM_C },                      // wraps at the end
      { from: ITEM_A, query: 'tag=wrapset&sort=upload_asc', next: ITEM_B },      // sort changes the order
    ];
    for (const c of cases) {
      const res = await request(createApp()).get(`/media/item/${c.from}?${c.query}`);
      expect(res.status).toBe(200);
      const link = photoLinkHref(res.text);
      expect(link, `photo link from ${c.from} ?${c.query}`).not.toBeNull();
      expect(link, `photo link from ${c.from} ?${c.query}`).toBe(nextButtonHref(res.text));
      expect(link, `photo link from ${c.from} ?${c.query}`).toContain(`/media/item/${c.next}?`);
    }
  });

  it('leaves the photo unlinked in a one-item set', async () => {
    // With no next item, a linked photo would reload the same page.
    const solo = await request(createApp()).get(`/media/item/${SOLO}?tag=soloset`);
    expect(solo.status).toBe(200);
    expect(solo.text).toContain(`${SOLO}-display.jpg`);
    expect(photoLinkHref(solo.text)).toBeNull();
  });

  it('never wraps a video in the next link, so clicking it still plays', async () => {
    // Video first (newest), photo next: the video has a next item, yet clicking
    // it must start playback rather than navigate away.
    const res = await request(createApp()).get(`/media/item/${MIX_VIDEO}?tag=mixset`);
    expect(res.status).toBe(200);
    expect(nextButtonHref(res.text)).toContain(`/media/item/${MIX_PHOTO}?`);
    expect(res.text).not.toContain('class="gallery-item-next"');
    // The photo in the same set is linked, so the absence above is the video's.
    const photo = await request(createApp()).get(`/media/item/${MIX_PHOTO}?tag=mixset`);
    expect(photoLinkHref(photo.text)).toContain(`/media/item/${MIX_VIDEO}?`);
  });

  it('shows the item title in the hero once (no duplicate heading or caption) and a position indicator', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_B}?tag=wrapset`);
    expect(res.status).toBe(200);
    // No collection here, so the hero IS the item's own title; it must not also
    // repeat as an above-media heading or a below-media caption.
    const hero = res.text.slice(
      res.text.search(/class="hero hero-sm[^"]*"/),
      res.text.indexOf('class="gallery-item-detail'),
    );
    expect(hero).toContain('wrap-item-b');
    expect(res.text).not.toContain('class="gallery-item-title"');
    expect(res.text).not.toContain('gallery-item-caption');
    // The set walks C, B, A (upload-desc), so ITEM_B is the second of three.
    expect(res.text).toContain('class="gallery-item-position"');
    expect(res.text).toContain('2 of 3');
  });

  it('places the media in the wide column with its metadata in the rail beside it', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_B}?tag=wrapset`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="media-layout media-layout--rail-end"');

    const mainIdx = res.text.indexOf('class="media-layout-main"');
    const mediaIdx = res.text.indexOf('class="gallery-item-media"');
    const railIdx = res.text.indexOf('class="media-layout-rail"');
    const dateIdx = res.text.indexOf('class="gallery-tile-date"');

    // Media in the main column, upload date (and the rest of the metadata)
    // in the rail after it, rather than stacked underneath in one column.
    expect(mainIdx).toBeGreaterThan(-1);
    expect(mediaIdx).toBeGreaterThan(mainIdx);
    expect(railIdx).toBeGreaterThan(mediaIdx);
    expect(dateIdx).toBeGreaterThan(railIdx);
  });

  it('resolves the item with the tag cap applied when over-many include tags are supplied', async () => {
    // Thirteen include tokens all carried by ITEM_C; the cap keeps twelve, and
    // the AND of those still matches the item, so it resolves without error.
    const db = openDb();
    const extras: string[] = [];
    for (let i = 0; i < 13; i += 1) {
      const tagId = insertFreeformTag(db, { tag_normalized: `#capset${i}`, tag_display: `#capset${i}` });
      attachMediaTag(db, ITEM_C, tagId);
      extras.push(`capset${i}`);
    }
    db.close();
    const query = extras.map((t) => `tag=${t}`).join('&');
    const res = await request(createApp()).get(`/media/item/${ITEM_C}?${query}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('wrap-item-c');
  });

  it('links the uploader attribution to the member gallery for an anonymous viewer, keeping the pager', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_B}?tag=wrapset`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Uploaded by');
    expect(res.text).toContain('Item Regular');
    // The name links to that member's public gallery, never the member-only profile.
    expect(res.text).toContain('href="/media/browse?tag&#x3D;by_item_regular"');
    expect(res.text).not.toMatch(/href="\/members\/item_regular"/);
    // The attribution-link change never touches the pager links.
    expect(res.text).toContain('rel="prev"');
    expect(res.text).toContain('rel="next"');
  });

  it('shows the uploader membership badges to a signed-in reader', async () => {
    const res = await request(createApp())
      .get(`/media/item/${ITEM_B}?tag=wrapset`)
      .set('Cookie', viewerCookie());
    expect(res.status).toBe(200);
    const credit = uploaderCredit(res.text);
    expect(credit).toContain('Item Regular');
    expect(credit).toContain('badge badge-tier">Tier 2 IFPA Organizer Member<');
    expect(credit).toContain('>Hall of Fame<');
  });

  it('keeps the uploader membership tier from an anonymous viewer, and keeps the honour', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_B}?tag=wrapset`);
    expect(res.status).toBe(200);
    const credit = uploaderCredit(res.text);
    expect(credit).toContain('Item Regular');
    // Membership standing is member-visible; the honour is public wherever the
    // member appears.
    expect(credit).not.toContain('badge badge-tier');
    expect(credit).toContain('>Hall of Fame<');
  });
});

describe('GET /media/item/:mediaId — single-item fallback', () => {
  it('shows the item with no pager and the default back link when no tag context resolves', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_C}?tag=does_not_exist`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('wrap-item-c');
    expect(res.text).not.toContain('rel="prev"');
    expect(res.text).not.toContain('rel="next"');
    // The unresolved token is preserved on the back link to the (empty) results.
    expect(res.text).toContain('href="/media/browse?tag&#x3D;does_not_exist"');
  });

  it('shows the item with no pager when no context is supplied at all', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_A}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('wrap-item-a');
    expect(res.text).not.toContain('rel="prev"');
  });

  it('honors a safe ?back= path in the single fallback', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_A}?back=%2Fmembers%2Fitem_regular%2Fgalleries`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/members/item_regular/galleries"');
  });

  it('ignores an unsafe ?back= value and falls back to browse', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_A}?back=https%3A%2F%2Fevil.example`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('evil.example');
    expect(res.text).toContain('href="/media/browse"');
  });

  it('returns 404 for an unknown media id', async () => {
    const res = await request(createApp()).get('/media/item/media_does_not_exist?tag=wrapset');
    expect(res.status).toBe(404);
  });
});

describe('GET /media/item/:mediaId — the external URL saved on an item', () => {
  // Defect caught: a member saves a link on their photo or video, the form
  // accepts it, and no visitor ever sees it; or one never checked is published.
  it('links a photo and a video to their checked address, and shows no unchecked one', async () => {
    const checked = 'https://example.com/article?a=1&b=2';
    const unchecked = 'https://unchecked.example.com/page';
    const db = openDb();
    insertPhoto(db, { id: 'media_item_url_photo', uploader: REGULAR_ID });
    insertPhoto(db, { id: 'media_item_url_unchecked', uploader: REGULAR_ID });
    insertVideoMediaItem(db, {
      id: 'media_item_url_video', uploader_member_id: REGULAR_ID, caption: 'url-video', uploaded_at: TS,
      video_platform: 'youtube', video_id: 'aqz-KE-bpKQ',
      video_url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
      thumbnail_url: 'https://i.ytimg.com/vi/aqz-KE-bpKQ/hqdefault.jpg',
    });
    const setUrl = db.prepare('UPDATE media_items SET external_url = ?, external_url_validated_at = ? WHERE id = ?');
    setUrl.run(checked, TS, 'media_item_url_photo');
    setUrl.run(checked, TS, 'media_item_url_video');
    setUrl.run(unchecked, null, 'media_item_url_unchecked');
    db.close();

    for (const id of ['media_item_url_photo', 'media_item_url_video']) {
      const res = await request(createApp()).get(`/media/item/${id}`);
      expect(res.status, id).toBe(200);
      const anchor = res.text.match(/<a [^>]*href="https:\/\/example\.com\/article[^>]*>/)?.[0] ?? '';
      expect(anchor, id).toContain('a&#x3D;1&amp;b&#x3D;2"');
      expect(anchor, id).toContain('rel="nofollow noopener noreferrer"');
    }
    const hidden = await request(createApp()).get('/media/item/media_item_url_unchecked');
    expect(hidden.status).toBe(200);
    expect(hidden.text).not.toContain('unchecked.example.com');
  });
});

describe('GET /media/browse — tiles link to the standalone viewer', () => {
  it('links each grid tile to /media/item carrying the browse query, not a raw file', async () => {
    const res = await request(createApp()).get('/media/browse?tag=wrapset');
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="/media/item/${ITEM_C}?tag&#x3D;wrapset"`);
    const gridSlice = res.text.slice(res.text.indexOf('gallery-grid'), res.text.indexOf('</main>'));
    expect(gridSlice).toContain('/media/item/');
    expect(gridSlice).not.toContain('target="_blank"');
    expect(gridSlice).not.toContain('-display.jpg');
  });
});
