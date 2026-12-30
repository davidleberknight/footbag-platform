/**
 * Integration tests for the editable tag filter on the /media/browse results
 * surface. The filter is one no-JS GET form with two chip-input fields (include
 * / exclude) prefilled with the active tags and progressively enhanced into
 * tokenizers with autocomplete; a locked ?context= tag renders read-only with a
 * hidden input; an "Apply hashtag filters" submit folds the whole state into one
 * canonical, shareable URL and redirects (PRG).
 *
 * Covers: include/exclude chip-input prefill, the distinct exclude field, the
 * help text, the locked-context chip + hidden input, and the Apply PRG redirect
 * (canonicalize, strip empties, normalize case/#).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { cachedGet } from '../fixtures/cachedGet';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertFreeformTag, insertMediaItem, attachMediaTag } from '../fixtures/factories';

const { dbPath } = setTestEnv('3140');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

const SYSTEM_ID = 'member-filter-system-001';
const REGULAR_ID = 'member-filter-regular-001';
const TS = '2026-04-29T12:00:00.000Z';

let BUTTERFLY_TAG_ID = '';
let SPIKE_TAG_ID = '';
let TUTORIAL_TAG_ID = '';
let BY_REGULAR_TAG_ID = '';

function insertPhoto(db: BetterSqlite3.Database, o: { id: string; uploader?: string; caption?: string; uploaded_at?: string }): string {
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
  insertMember(db, { id: SYSTEM_ID, slug: 'filter_system', is_system: 1, real_name: 'Footbag Hacky', display_name: 'Footbag Hacky' });
  insertMember(db, { id: REGULAR_ID, slug: 'filter_regular', display_name: 'Filter Regular' });

  BUTTERFLY_TAG_ID  = insertFreeformTag(db, { tag_normalized: '#butterfly', tag_display: '#butterfly' });
  SPIKE_TAG_ID      = insertFreeformTag(db, { tag_normalized: '#spike', tag_display: '#spike' });
  TUTORIAL_TAG_ID   = insertFreeformTag(db, { tag_normalized: '#tutorial', tag_display: '#tutorial' });
  BY_REGULAR_TAG_ID = insertFreeformTag(db, { tag_normalized: '#by_filter_regular', tag_display: '#by_filter_regular' });

  // butterfly + spike
  const both = insertPhoto(db, { id: 'media_filter_both_001', caption: 'photo-both', uploaded_at: '2027-01-03T00:00:00.000Z' });
  attachMediaTag(db, both, BUTTERFLY_TAG_ID);
  attachMediaTag(db, both, SPIKE_TAG_ID);
  // butterfly + tutorial
  const tut = insertPhoto(db, { id: 'media_filter_tut_001', caption: 'photo-tut', uploaded_at: '2027-01-02T00:00:00.000Z' });
  attachMediaTag(db, tut, BUTTERFLY_TAG_ID);
  attachMediaTag(db, tut, TUTORIAL_TAG_ID);
  // butterfly only
  const butOnly = insertPhoto(db, { id: 'media_filter_but_001', caption: 'photo-butonly', uploaded_at: '2027-01-01T00:00:00.000Z' });
  attachMediaTag(db, butOnly, BUTTERFLY_TAG_ID);
  // butterfly + #by_filter_regular (the uploader marker co-occurs but must be
  // filtered out of the suggestion row).
  const byme = insertPhoto(db, { id: 'media_filter_byme_001', caption: 'photo-byme', uploader: REGULAR_ID, uploaded_at: '2027-01-04T00:00:00.000Z' });
  attachMediaTag(db, byme, BUTTERFLY_TAG_ID);
  attachMediaTag(db, byme, BY_REGULAR_TAG_ID);
  // A second, older upload by the same member, so their set has a pager.
  const bymeOlder = insertPhoto(db, { id: 'media_filter_byme_002', caption: 'photo-byme-older', uploader: REGULAR_ID, uploaded_at: '2026-12-01T00:00:00.000Z' });
  attachMediaTag(db, bymeOlder, BUTTERFLY_TAG_ID);
  attachMediaTag(db, bymeOlder, BY_REGULAR_TAG_ID);

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /media/browse — active filter chip inputs', () => {
  it('prefills the include chip input with the single active tag and shows Apply', async () => {
    const res = await page('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="tag-filter-bar"');
    // The include field is a chip input (data-tag-chips) prefilled with the tag.
    expect(res.text).toContain('name="tag" value="#butterfly" data-tag-chips');
    expect(res.text).toContain('Apply Hashtag Filters');
  });

  it('prefills the include chip input with both active tags, space-separated', async () => {
    const res = await page('/media/browse?tag=butterfly&tag=spike');
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="tag" value="#butterfly #spike" data-tag-chips');
  });

  // Defect caught: the prefilled field, sent back as it is (Apply with no edit,
  // or a browser without JavaScript), reads as one merged hashtag, so the
  // filter the visitor had is lost.
  it('reads the prefilled fields back as the same filter when sent unchanged', async () => {
    const first = await page('/media/browse?tag=butterfly&tag=spike&exclude=tutorial');
    const include = first.text.match(/name="tag" value="([^"]*)" data-tag-chips/)?.[1];
    const exclude = first.text.match(/name="exclude" value="([^"]*)" data-tag-chips/)?.[1];
    expect(include).toBe('#butterfly #spike');
    expect(exclude).toBe('#tutorial');
    const again = await page(`/media/browse?tag=${encodeURIComponent(include!)}&exclude=${encodeURIComponent(exclude!)}`);
    expect(again.text.match(/name="tag" value="([^"]*)" data-tag-chips/)?.[1]).toBe(include);
    expect(again.text.match(/name="exclude" value="([^"]*)" data-tag-chips/)?.[1]).toBe(exclude);
  });

  it('prefills a distinct exclude chip input with the active exclude tag', async () => {
    const res = await page('/media/browse?tag=butterfly&exclude=tutorial');
    expect(res.status).toBe(200);
    expect(res.text).toContain('tag-filter-field--exclude');
    expect(res.text).toContain('name="exclude" value="#tutorial" data-tag-chips');
  });
});

describe('GET /media/browse — common controls lead, advanced ones follow', () => {
  it('collapses the exclude field into a disclosure when nothing is excluded', async () => {
    const res = await page('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<details class="tag-filter-more">');
    expect(res.text).toContain('More filter options');
    // The field is still in the document, so a no-JS visitor can open the
    // disclosure and submit it; only its initial visibility changes.
    expect(res.text).toContain('id="tag-filter-exclude"');
  });

  it('opens the disclosure when an exclusion is already in force', async () => {
    const res = await page('/media/browse?tag=butterfly&exclude=tutorial');
    expect(res.status).toBe(200);
    // Rendered open by the server, so the control behind the current result set
    // is never hidden from the visitor who set it, with or without JS.
    expect(res.text).toContain('<details class="tag-filter-more" open>');
  });

  it('puts the include field and Apply ahead of the advanced disclosure', async () => {
    const res = await page('/media/browse?tag=butterfly');
    const include = res.text.indexOf('id="tag-filter-include"');
    const apply = res.text.indexOf('Apply Hashtag Filters');
    const more = res.text.indexOf('tag-filter-more');
    expect(include).toBeGreaterThan(-1);
    expect(more).toBeGreaterThan(-1);
    expect(include).toBeLessThan(apply);
    expect(apply).toBeLessThan(more);
  });
});

describe('GET /media/browse — chip-input autocomplete + help', () => {
  it('renders both fields as data-tag-chips inputs (autocomplete via /tags/suggest)', async () => {
    const res = await page('/media/browse?tag=butterfly');
    expect(res.status).toBe(200);
    const bar = res.text.slice(res.text.indexOf('class="tag-filter-bar"'));
    expect(bar).toContain('id="tag-filter-include" name="tag"');
    expect(bar).toContain('id="tag-filter-exclude" name="exclude"');
    expect(bar).toContain('data-tag-chips');
  });
});

describe('GET /media/browse — context tags: topic editable, owner locked', () => {
  it('renders a non-#by_ context tag as an editable include, not a locked chip', async () => {
    const res = await page('/media/browse?context=butterfly&tag=spike');
    expect(res.status).toBe(200);
    // butterfly (a topic context) is editable, merged into the include field.
    expect(res.text).toContain('name="tag" value="#butterfly #spike" data-tag-chips');
    expect(res.text).not.toContain('tag-filter-chip--locked">#butterfly');
  });

  it('keeps the owner-scoping #by_ context locked (read-only chip + hidden input)', async () => {
    const res = await page('/media/browse?context=by_filter_regular&context=butterfly');
    expect(res.status).toBe(200);
    // #by_ stays locked; the topic context (butterfly) is editable.
    expect(res.text).toContain('class="tag-filter-chip tag-filter-chip--locked">#by_filter_regular');
    expect(res.text).toContain('name="context" value="by_filter_regular"');
    expect(res.text).toContain('name="tag" value="#butterfly" data-tag-chips');
  });

  it('an Apply submit preserves the locked #by_ context in the canonical URL', async () => {
    const res = await page('/media/browse?apply=1&context=by_filter_regular&tag=butterfly');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/media/browse?context=by_filter_regular&tag=butterfly');
  });
});

describe('GET /media/browse — Apply folds the submitted set into one canonical URL', () => {
  it('redirects an Apply submit to the canonical include URL', async () => {
    const res = await page('/media/browse?apply=1&tag=butterfly&tag=spike');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/media/browse?tag=butterfly&tag=spike');
  });

  it('redirects an Apply submit carrying an exclude to the canonical URL', async () => {
    const res = await page('/media/browse?apply=1&tag=butterfly&exclude=tutorial');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/media/browse?tag=butterfly&exclude=tutorial');
  });

  it('strips empty free-text fields from the canonical URL', async () => {
    const res = await page('/media/browse?apply=1&tag=butterfly&tag=&exclude=');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/media/browse?tag=butterfly');
  });

  it('normalizes a typed tag (case + missing #) before folding it in', async () => {
    const res = await page('/media/browse?apply=1&tag=butterfly&tag=%23Spike');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/media/browse?tag=butterfly&tag=spike');
  });
});

describe('GET /media/item/:mediaId — the locked uploader hashtag survives opening an item', () => {
  // Defect caught: a visitor who opens an item from one member's media and goes
  // back finds the member's hashtag editable, so the set is no longer theirs.
  it('keeps the hashtag as context on the tile, the pager and the way back', async () => {
    const query = 'context&#x3D;by_filter_regular&amp;tag&#x3D;butterfly';
    const browse = await page('/media/browse?context=by_filter_regular&tag=butterfly');
    expect(browse.text).toContain(`href="/media/item/media_filter_byme_001?${query}"`);

    const item = await page('/media/item/media_filter_byme_002?context=by_filter_regular&tag=butterfly');
    expect(item.status).toBe(200);
    expect(item.text).toContain(`href="/media/browse?${query}"`);
    expect(item.text).toContain(`href="/media/item/media_filter_byme_001?${query}"`);
    expect(item.text).toMatch(/2 of 2\b/);
  });

  it('walks a set the hashtag alone selects', async () => {
    const item = await page('/media/item/media_filter_byme_001?context=by_filter_regular');
    expect(item.text).toMatch(/1 of 2\b/);
    expect(item.text).toContain('href="/media/browse?context&#x3D;by_filter_regular"');
  });
});
