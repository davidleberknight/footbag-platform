/**
 * Integration tests for the on-the-fly tag browse + temp gallery surface
 * at GET /media/browse. The route renders two modes from a single
 * template (browse form when no resolved criteria; results pane when
 * at least one ?tag= token resolves to a `tags` row). No member_galleries
 * row is created and the URL is not registered as a named-gallery
 * bookmark; criteria/exclude tokens flow purely through the query
 * string (?tag=, ?exclude=, ?page=).
 *
 * Covers: form render, tag-AND results, exclude semantics, normalization
 * (case + leading '#'), repeated and whitespace-joined arg forms,
 * de-duplication, include-wins-over-exclude, unresolved-token hint,
 * pagination href preservation, item-chip linkification, hero `#by_*`
 * lift, route ordering precedence over /media/:galleryId, HTML escape.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertFreeformTag, insertMediaItem, attachMediaTag, insertSystemConfig } from '../fixtures/factories';

const { dbPath } = setTestEnv('3128');

let createApp: Awaited<ReturnType<typeof importApp>>;

const SYSTEM_ID = 'member-browse-system-001';
const REGULAR_ID = 'member-browse-regular-001';
const TS = '2026-04-29T12:00:00.000Z';

let BUTTERFLY_TAG_ID = '';
let SPIKE_TAG_ID = '';
let TUTORIAL_TAG_ID = '';
let MIXED_CASE_TAG_ID = '';
let BY_REGULAR_TAG_ID = '';

function openDb(): BetterSqlite3.Database {
  const db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
  return db;
}

function insertPhoto(
  db: BetterSqlite3.Database,
  o: { id: string; uploader?: string; caption?: string; uploaded_at?: string; is_avatar?: 0 | 1; moderation?: 'active' | 'removed_by_admin' },
): string {
  const uploader = o.uploader ?? SYSTEM_ID;
  return insertMediaItem(db, {
    id: o.id,
    uploader_member_id: uploader,
    is_avatar: o.is_avatar ?? 0,
    caption: o.caption ?? null,
    uploaded_at: o.uploaded_at ?? TS,
    s3_key_thumb: `${uploader}/detached/${o.id}-thumb.jpg`,
    s3_key_display: `${uploader}/detached/${o.id}-display.jpg`,
    width_px: 1000,
    height_px: 600,
    moderation_status: o.moderation ?? 'active',
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID,  slug: 'browse_system',  is_system: 1, real_name: 'Footbag Hacky', display_name: 'Footbag Hacky' });
  insertMember(db, { id: REGULAR_ID, slug: 'browse_regular', display_name: 'Browse Regular' });

  BUTTERFLY_TAG_ID  = insertFreeformTag(db, { tag_normalized: '#butterfly', tag_display: '#butterfly' });
  SPIKE_TAG_ID      = insertFreeformTag(db, { tag_normalized: '#spike',     tag_display: '#spike' });
  TUTORIAL_TAG_ID   = insertFreeformTag(db, { tag_normalized: '#tutorial',  tag_display: '#tutorial' });
  MIXED_CASE_TAG_ID = insertFreeformTag(db, { tag_normalized: '#mixedcase', tag_display: '#MixedCase' });
  BY_REGULAR_TAG_ID = insertFreeformTag(db, { tag_normalized: '#by_browse_regular', tag_display: '#by_browse_regular' });

  // Item carrying butterfly + spike (matches AND-of-both queries).
  const both = insertPhoto(db, { id: 'media_browse_both_001', caption: 'photo-both-marker', uploaded_at: '2027-01-03T00:00:00.000Z' });
  attachMediaTag(db, both, BUTTERFLY_TAG_ID);
  attachMediaTag(db, both, SPIKE_TAG_ID);

  // Item carrying butterfly + tutorial (drops out when ?exclude=tutorial).
  const tut = insertPhoto(db, { id: 'media_browse_tut_001', caption: 'photo-tut-marker', uploaded_at: '2027-01-02T00:00:00.000Z' });
  attachMediaTag(db, tut, BUTTERFLY_TAG_ID);
  attachMediaTag(db, tut, TUTORIAL_TAG_ID);

  // Item carrying butterfly only.
  const butOnly = insertPhoto(db, { id: 'media_browse_but_001', caption: 'photo-butonly-marker', uploaded_at: '2027-01-01T00:00:00.000Z' });
  attachMediaTag(db, butOnly, BUTTERFLY_TAG_ID);

  // Item carrying spike only.
  const spOnly = insertPhoto(db, { id: 'media_browse_sp_001', caption: 'photo-sponly-marker', uploaded_at: '2026-12-31T00:00:00.000Z' });
  attachMediaTag(db, spOnly, SPIKE_TAG_ID);

  // Mixed-case display: tag_display = '#MixedCase', tag_normalized = '#mixedcase'.
  const mc = insertPhoto(db, { id: 'media_browse_mc_001', caption: 'photo-mc-marker', uploaded_at: '2026-12-30T00:00:00.000Z' });
  attachMediaTag(db, mc, MIXED_CASE_TAG_ID);

  // is_avatar=1 row that also carries butterfly — must be excluded from results.
  const av = insertPhoto(db, { id: 'media_browse_avatar_001', caption: 'photo-avatar-marker', is_avatar: 1, uploaded_at: '2026-12-29T00:00:00.000Z' });
  attachMediaTag(db, av, BUTTERFLY_TAG_ID);

  // moderation_status=removed_by_admin row carrying butterfly — also excluded.
  const rm = insertPhoto(db, { id: 'media_browse_rm_001', caption: 'photo-removed-marker', moderation: 'removed_by_admin', uploaded_at: '2026-12-28T00:00:00.000Z' });
  attachMediaTag(db, rm, BUTTERFLY_TAG_ID);

  // Item tagged #by_browse_regular — exercises the hero byMember lift.
  const byMem = insertPhoto(db, { id: 'media_browse_byme_001', caption: 'photo-by-marker', uploader: REGULAR_ID, uploaded_at: '2027-01-04T00:00:00.000Z' });
  attachMediaTag(db, byMem, BY_REGULAR_TAG_ID);
  attachMediaTag(db, byMem, BUTTERFLY_TAG_ID);

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /media/browse — browse mode (no criteria)', () => {
  it('renders the browse form with empty values when no args are supplied', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse');
    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/media/browse"');
    expect(res.text).toContain('name="tag"');
    expect(res.text).toContain('name="exclude"');
    expect(res.text).not.toContain('class="gallery-grid"');
    expect(res.text).not.toContain('class="gallery-pagination"');
  });

  it('echoes unresolved tokens with a "no media found" hint and stays in browse mode', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=does_not_exist_xyz');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/No media found for:[\s\S]*#does_not_exist_xyz/);
    expect(res.text).not.toContain('class="gallery-grid"');
    // Form retains the submitted token, with its leading #, so the user
    // can edit it and send it back as the same hashtag.
    expect(res.text).toContain('value="#does_not_exist_xyz"');
  });

  it('drops empty / bare-# tokens silently, no crash', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=&tag=%23');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('No media found for:');
    expect(res.text).not.toContain('class="gallery-grid"');
  });

  it('groups the landing blocks under one section so they are spaced by the block gap alone', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse');
    expect(res.status).toBe(200);
    // One section wrapper holds all three blocks. Sibling sections would each
    // take the global section padding and a divider on top of it, which is
    // what left the landing mostly empty space.
    expect(res.text).toContain('class="media-blocks"');
    expect(res.text.match(/<section/g)?.length).toBe(1);
    // The blocks stay labelled regions, so the landmark structure is unchanged.
    expect(res.text).toContain('role="region" aria-labelledby="browse-search-heading"');
    expect(res.text).toContain('role="region" aria-labelledby="browse-popular-heading"');
  });
});

describe('GET /media/browse — results mode', () => {
  it('renders matching items for a single tag', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="gallery-grid"');
    expect(res.text).toContain('photo-both-marker');
    expect(res.text).toContain('photo-tut-marker');
    expect(res.text).toContain('photo-butonly-marker');
    expect(res.text).not.toContain('photo-sponly-marker');
    // Excluded by query rule (is_avatar=1 / moderation removed).
    expect(res.text).not.toContain('photo-avatar-marker');
    expect(res.text).not.toContain('photo-removed-marker');
  });

  it('replaces the browse-mode search form with the batch filter bar and a back-to-browse link in results mode', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    // The browse-mode search form is hidden in results mode...
    expect(res.text).not.toContain('class="browse-search-form"');
    // ...replaced by the chip-input filter bar and a back-to-browse link.
    expect(res.text).toContain('class="tag-filter-bar"');
    expect(res.text).toContain('Apply Hashtag Filters');
    expect(res.text).toContain('href="/media/browse"');
  });

  it('puts the filter in the rail and the grid in the main column, so the grid starts at the top', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="media-layout"');

    const railIdx = res.text.indexOf('class="media-layout-rail"');
    const mainIdx = res.text.indexOf('class="media-layout-main"');
    const filterIdx = res.text.indexOf('class="tag-filter-bar"');
    const gridIdx = res.text.indexOf('class="gallery-grid"');

    // The filter belongs to the rail and the grid to the main column. If the
    // grid were still stacked under the filter it would sit inside the rail,
    // which is the shape that pushed it off screen.
    expect(railIdx).toBeGreaterThan(-1);
    expect(mainIdx).toBeGreaterThan(-1);
    expect(filterIdx).toBeGreaterThan(railIdx);
    expect(filterIdx).toBeLessThan(mainIdx);
    expect(gridIdx).toBeGreaterThan(mainIdx);
  });

  it('AND-matches multiple ?tag= criteria (repeated arg form)', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly&tag=spike');
    expect(res.status).toBe(200);
    expect(res.text).toContain('photo-both-marker');
    expect(res.text).not.toContain('photo-butonly-marker');
    expect(res.text).not.toContain('photo-sponly-marker');
    expect(res.text).not.toContain('photo-tut-marker');
  });

  it('accepts several hashtags typed in one ?tag= field (form-submit shape)', async () => {
    // form input "#butterfly #spike" → ?tag=%23butterfly+%23spike (single string).
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=%23butterfly+%23spike');
    expect(res.status).toBe(200);
    expect(res.text).toContain('photo-both-marker');
    expect(res.text).not.toContain('photo-butonly-marker');
  });

  // Defect caught: words typed in the field without a # are searched as
  // several hashtags, while the same words are saved on an item as one.
  it('reads words typed in one ?tag= field without a # as one hashtag', async () => {
    const res = await request(createApp()).get('/media/browse?tag=butterfly+spike');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/No media found for:[\s\S]*#butterfly_spike/);
    expect(res.text).not.toContain('photo-both-marker');
  });

  it('honors ?exclude= to filter out items carrying any excluded tag', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly&exclude=tutorial');
    expect(res.status).toBe(200);
    expect(res.text).toContain('photo-both-marker');
    expect(res.text).toContain('photo-butonly-marker');
    expect(res.text).not.toContain('photo-tut-marker');
  });

  it('de-duplicates repeated identical tokens (?tag=butterfly&tag=butterfly)', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly&tag=butterfly');
    expect(res.status).toBe(200);
    // Without dedup the COUNT(DISTINCT tag_id) HAVING N=2 would match
    // zero items even though butterfly DOES match. Asserting butterfly
    // items render proves dedup happened.
    expect(res.text).toContain('photo-butonly-marker');
  });

  it('gives include-wins precedence over exclude when the same token appears in both', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly&exclude=butterfly');
    expect(res.status).toBe(200);
    // The conflicting exclude is dropped → butterfly items still render.
    expect(res.text).toContain('photo-butonly-marker');
  });

  it('matches case-insensitively against tag_normalized (?tag=Butterfly → #butterfly)', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=Butterfly');
    expect(res.status).toBe(200);
    expect(res.text).toContain('photo-butonly-marker');
  });

  it('preserves original tag_display capitalization for chip text on items', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=mixedcase');
    expect(res.status).toBe(200);
    // Item has tag_display '#MixedCase'; chip body should show the
    // original casing, not the lowercased normalized form.
    const tile = res.text.match(/photo-mc-marker[\s\S]{0,2000}<\/li>/);
    expect(tile).toBeTruthy();
    expect(tile![0]).toContain('>#MixedCase<');
  });

  it('item chip on a result tile links back to /media/browse?tag=<normalized>', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    const tile = res.text.match(/photo-both-marker[\s\S]{0,2000}<\/li>/);
    expect(tile).toBeTruthy();
    expect(tile![0]).toContain('href="/media/browse?tag&#x3D;butterfly"');
    expect(tile![0]).toContain('href="/media/browse?tag&#x3D;spike"');
  });

  it('reads a set of one member\'s uploads as that person, not as a tag query', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=by_browse_regular');
    expect(res.status).toBe(200);
    // The member is the heading, the line beneath names whose uploads these
    // are, and the body opens with how many there are.
    expect(res.text).toContain('<h1>Browse Regular</h1>');
    expect(res.text).toContain('Photos and videos uploaded by Browse Regular.</p>');
    expect(res.text).toContain('<p>Showing 1 item.</p>');
    // The raw #by_<slug> token is never echoed as a tag.
    const heroOpen = res.text.search(/class="hero hero-sm[^"]*"/);
    expect(heroOpen).toBeGreaterThan(-1);
    const heroClose = res.text.slice(heroOpen).search(/<\/div>\s*<\/div>/);
    expect(heroClose).toBeGreaterThan(-1);
    const heroBlock = res.text.slice(heroOpen, heroOpen + heroClose);
    expect(heroBlock).toContain('<h1>Browse Regular</h1>');
    expect(heroBlock).not.toContain('#by_browse_regular');
  });

  it('does not link the member name to a profile for a signed-out visitor', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=by_browse_regular');
    // The display name is public; the profile behind it is member-only.
    expect(res.text).toContain('<h1>Browse Regular</h1>');
    expect(res.text).not.toContain('/members/browse_regular');
  });

  it('keeps the tag-query header when the set is one member plus a topic tag', async () => {
    const app = createApp();
    const res = await request(app).get('/media/browse?tag=by_browse_regular&tag=butterfly');
    expect(res.status).toBe(200);
    // Two criteria, so this is a query the visitor built, not that person's
    // gallery; the name stays a mid-prose link rather than the heading.
    expect(res.text).toContain('<h1>Browse Media</h1>');
    expect(res.text).toMatch(/Showing [\s\S]{0,500}Browse Regular/);
  });

  it('escapes HTML in item captions', async () => {
    const db = openDb();
    const id = insertPhoto(db, { id: 'media_browse_xss_001', caption: '<script>alert("xss-browse-marker")</script>', uploaded_at: '2027-02-01T00:00:00.000Z' });
    attachMediaTag(db, id, BUTTERFLY_TAG_ID);
    db.close();

    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<script>alert("xss-browse-marker")</script>');
    expect(res.text).toContain('&lt;script&gt;');
  });
});

describe('GET /media/browse — pagination', () => {
  it('preserves ?tag and ?exclude in the pagination prev/next hrefs', async () => {
    const db = openDb();
    // Bulk-insert more than the default media page size (24) items tagged butterfly so a page-2
    // link appears. Use distinct tag rows that include butterfly so the
    // test doesn't pollute other test files' fixtures.
    for (let i = 0; i < 30; i++) {
      const id = `media_browse_bulk_${String(i).padStart(2, '0')}`;
      insertPhoto(db, { id, caption: `bulk-${i}`, uploaded_at: `2026-06-${String(i + 1).padStart(2, '0')}T00:00:00.000Z` });
      attachMediaTag(db, id, BUTTERFLY_TAG_ID);
    }
    db.close();

    const app = createApp();
    const res1 = await request(app).get('/media/browse?tag=butterfly&exclude=tutorial');
    expect(res1.status).toBe(200);
    expect(res1.text).toContain('class="gallery-pagination"');
    // Next link must carry both ?tag and ?exclude in canonical
    // repeated-arg form, plus the &page=2 suffix.
    expect(res1.text).toContain('href="/media/browse?tag&#x3D;butterfly&amp;exclude&#x3D;tutorial&amp;page&#x3D;2"');

    const res2 = await request(app).get('/media/browse?tag=butterfly&exclude=tutorial&page=2');
    expect(res2.status).toBe(200);
    // Prev link drops &page=N when going back to page 1.
    expect(res2.text).toContain('href="/media/browse?tag&#x3D;butterfly&amp;exclude&#x3D;tutorial"');
  });

  it('clamps invalid ?page values to 1 (no crash)', async () => {
    const app = createApp();
    for (const bad of ['abc', '-5', '0', '0.5']) {
      const res = await request(app).get(`/media/browse?tag=butterfly&page=${bad}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('class="gallery-grid"');
    }
  });

  it('answers a page past the last with not found, while the last page still renders', async () => {
    // A stale or hand-edited link past the end would otherwise show the empty
    // state, telling the visitor nothing matches when the set is full.
    const app = createApp();
    const first = await request(app).get('/media/browse?tag=butterfly');
    const lastHref = /href="(\/media\/browse\?tag&#x3D;butterfly&amp;page&#x3D;(\d+))" aria-label/g;
    const pages = [...first.text.matchAll(lastHref)].map((m) => Number(m[2]));
    const lastPage = Math.max(...pages);
    expect(lastPage).toBeGreaterThan(1);
    const last = await request(app).get(`/media/browse?tag=butterfly&page=${lastPage}`);
    expect(last.status).toBe(200);
    expect(last.text).toContain('class="gallery-grid"');
    const past = await request(app).get(`/media/browse?tag=butterfly&page=${lastPage + 1}`);
    expect(past.status).toBe(404);
  });

  it('shows the large-result notice and a numbered pager on a multi-page set, and neither on a one-page set', async () => {
    const db = openDb();
    const smallTagId = insertFreeformTag(db, {
      id: 'tag-browse-smallset', tag_normalized: '#smallset', tag_display: '#smallset',
    });
    insertPhoto(db, { id: 'media_browse_smallset_1', caption: 'smallset-1' });
    attachMediaTag(db, 'media_browse_smallset_1', smallTagId);
    db.close();

    const app = createApp();
    const big = await request(app).get('/media/browse?tag=butterfly&page=2');
    // A visitor in a large set is told to narrow it, above the grid, and
    // sees where they are in the pager.
    const noticeAt = big.text.indexOf('notice-card--info');
    expect(noticeAt).toBeGreaterThan(-1);
    expect(noticeAt).toBeLessThan(big.text.indexOf('class="gallery-grid"'));
    expect(big.text).toContain('<span class="gallery-pagination-current" aria-current="page">2</span>');
    // The first page stays one click away from any page.
    expect(big.text).toContain('href="/media/browse?tag&#x3D;butterfly" aria-label="Page 1"');

    const small = await request(app).get('/media/browse?tag=smallset');
    expect(small.text).toContain('smallset-1');
    expect(small.text).not.toContain('notice-card--info');
    expect(small.text).not.toContain('class="gallery-pagination"');
  });
});

describe('GET /media/browse — configurable page size', () => {
  it('reads the page size from the media_page_size setting, held to its floor', async () => {
    // An administrator's setting that never reached the page, or a value too
    // small for the grid, would leave the page size fixed or broken.
    const db = openDb();
    insertSystemConfig(db, {
      config_key: 'media_page_size', value_json: '5', effective_start_at: '2020-01-01T00:00:00.000Z',
    });
    db.close();

    const app = createApp();
    const res = await request(app).get('/media/browse?tag=butterfly');
    const tiles = res.text.match(/<li class="gallery-tile">/g) ?? [];
    expect(tiles).toHaveLength(12);

    const restore = openDb();
    insertSystemConfig(restore, {
      config_key: 'media_page_size', value_json: '24', effective_start_at: '2020-01-02T00:00:00.000Z',
    });
    restore.close();
  });
});
