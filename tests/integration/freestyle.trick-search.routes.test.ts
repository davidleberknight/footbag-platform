/**
 * GET /freestyle/search and GET /freestyle/search/suggest — alias-aware trick
 * search plus family-page results. The page is the no-JS fallback; the suggest
 * endpoint backs the typeahead. Trick matching covers canonical name, slug, and
 * alias text, excludes inactive tricks, and surfaces the matched alias when the
 * name was not the hit. Family results come from the gated public-family roster
 * (the same servability rule as the family detail route, so a result never
 * links to a page that would 404): they render in their own band above the
 * trick results with a Family label, and prepend to the suggest JSON. Every
 * suggest item carries a `type` discriminator ('family' | 'trick'); family items
 * also carry the `typeLabel` badge text, so the client branches on the type
 * rather than on a missing field.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import { insertFreestyleTrick, insertFreestyleTrickAlias } from '../fixtures/factories';

const { dbPath } = setTestEnv('3601');
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedStagedFamilies(db);
  insertFreestyleTrick(db, { slug: 'whirl',         canonical_name: 'Whirl',         adds: '3', category: 'dex',      sort_order: 1 });
  insertFreestyleTrick(db, { slug: 'paradox_whirl', canonical_name: 'Paradox Whirl', adds: '4', category: 'compound', sort_order: 2 });
  insertFreestyleTrick(db, { slug: 'mirage',        canonical_name: 'Mirage',        adds: '2', category: 'dex',      sort_order: 3 });
  insertFreestyleTrick(db, { slug: 'retired_trick', canonical_name: 'Retired Trick', adds: '3', sort_order: 4, is_active: 0 });
  // A name carrying a curator-approved genuine hyphen, so the canonical name does
  // not reproduce the slug by swapping underscores for spaces. Only the slug arm
  // can match a query typed with spaces.
  insertFreestyleTrick(db, { slug: 'cross_body_sole_stall', canonical_name: 'cross-body sole stall', adds: '3', category: 'dex', sort_order: 5 });
  // Folk-name alias pointing at an active canonical trick.
  insertFreestyleTrickAlias(db, 'tomahawk', 'paradox_whirl', 'tomahawk');
  // A trick whose whole name is a common run of letters, late in the stored order,
  // behind tricks that only contain it; one found in full by a name kept for search
  // only; and two that tie on the stored order.
  insertFreestyleTrick(db, { slug: 'zz_barrage', canonical_name: 'zz barrage', adds: '3', sort_order: 10 });
  insertFreestyleTrick(db, { slug: 'zz_rage_two', canonical_name: 'zz rage two', adds: '3', sort_order: 11 });
  insertFreestyleTrick(db, { slug: 'zz_other', canonical_name: 'zz other', adds: '3', sort_order: 12 });
  insertFreestyleTrick(db, { slug: 'zz_enterrage', canonical_name: 'zz enterrage', adds: '3', sort_order: 11 });
  insertFreestyleTrick(db, { slug: 'rage', canonical_name: 'rage', adds: '5', sort_order: 900 });
  insertFreestyleTrickAlias(db, 'zz_rag', 'zz_other', 'rag', { alias_type: 'technical', alias_display: 0 });
  db.close();
  createApp = await importApp();
});
afterAll(() => cleanupTestDb(dbPath));

async function searchPage(q: string): Promise<{ status: number; text: string }> {
  const res = await request(await createApp()).get('/freestyle/search').query({ q });
  return { status: res.status, text: res.text };
}

describe('GET /freestyle/search (server-rendered)', () => {
  // Story criterion: the page renders usably with no query at all. Defect
  // caught: the no-query page errors or renders without its search form.
  it('returns a usable page with no query', async () => {
    const res = await page('/freestyle/search');
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-trick-search-form');
  });

  it('matches by canonical name', async () => {
    const { status, text } = await searchPage('paradox');
    expect(status).toBe(200);
    expect(text).toContain('href="/freestyle/tricks/paradox_whirl"');
  });

  it('matches a spaced query against the underscore slug', async () => {
    const { text } = await searchPage('paradox whirl');
    expect(text).toContain('href="/freestyle/tricks/paradox_whirl"');
  });

  // The canonical name spells this trick with a hyphen where the query has a
  // space, so the name arm cannot match and only the slug arm can carry the hit.
  it('finds a trick through the slug when its canonical name is spelled differently', async () => {
    const { text } = await searchPage('cross body sole');
    expect(text).toContain('href="/freestyle/tricks/cross_body_sole_stall"');
  });

  // A visitor who pastes or types the underscore form must still find the trick.
  // Expanding the stored slug to spaces instead of folding the query would break
  // this while leaving the spaced cases above green.
  it('matches a query typed in the underscore slug form', async () => {
    const { text } = await searchPage('paradox_whirl');
    expect(text).toContain('href="/freestyle/tricks/paradox_whirl"');
  });

  // A query of nothing but separators folds away to an empty slug pattern, which
  // would match every active trick if it reached the statement.
  it('does not return the whole dictionary for a separator-only query', async () => {
    const { text } = await searchPage('---');
    expect(text).not.toContain('href="/freestyle/tricks/mirage"');
    expect(text).not.toContain('href="/freestyle/tricks/paradox_whirl"');
  });

  it('matches by alias and surfaces the matched alias', async () => {
    const { status, text } = await searchPage('tomahawk');
    expect(status).toBe(200);
    expect(text).toContain('href="/freestyle/tricks/paradox_whirl"');
    expect(text).toContain('also: Tomahawk');
  });

  // Story criterion: a query shorter than 2 characters yields a min-length
  // notice. Defect caught: a one-character query runs, listing every trick
  // carrying an "a", or falls through to the no-results state.
  it('rejects a one-character query with a min-length notice', async () => {
    const { status, text } = await searchPage('a');
    expect(status).toBe(200);
    expect(text).toContain('at least 2 characters');
    expect(text).not.toContain('href="/freestyle/tricks/paradox_whirl"');
    expect(text).not.toContain('href="/freestyle/tricks/mirage"');
    expect(text).not.toContain('class="empty-state"');
  });

  // Story criterion: the no-results state reads "No tricks or family pages
  // found matching" the query.
  it('reports no matches for an unknown query', async () => {
    const { text } = await searchPage('zzzznotatrick');
    expect(text).toContain('No tricks or family pages found matching "zzzznotatrick"');
  });

  // Defect caught: a visitor who types a trick's whole name finds it far down the
  // results page, behind tricks that only contain the word, though the suggestions
  // put it first.
  it('puts the trick named in full first, as the suggestions do, then the trick another name names in full', async () => {
    const order = async (q: string) => [...(await searchPage(q)).text
      .matchAll(/<div class="search-box-result">\s*<a href="\/freestyle\/tricks\/([^"]+)"/g)].map(m => m[1]);
    expect(await order('rage')).toEqual(['rage', 'mirage', 'zz_barrage', 'zz_enterrage', 'zz_rage_two']);
    expect(await order('RAGE')).toEqual(['rage', 'mirage', 'zz_barrage', 'zz_enterrage', 'zz_rage_two']);
    expect(await order('rag')).toEqual(['zz_other', 'mirage', 'zz_barrage', 'zz_enterrage', 'zz_rage_two', 'rage']);
    // A name kept for search only decides the order and is never shown.
    expect((await searchPage('rag')).text).not.toContain('also:');
    for (const q of ['rage', 'rag']) {
      const suggested = await request(await createApp()).get('/freestyle/search/suggest').query({ q });
      const tricks = suggested.body.filter((r: { type: string }) => r.type !== 'family');
      expect(tricks.map((r: { slug: string }) => r.slug), q).toEqual(await order(q));
    }
  });

  // Defect caught: a visitor whose name is not in the Dictionary is left at a dead
  // end, or the link loses part of the name and searches the archive for something else.
  it('links a search with no result to the Name Archive, open and searched for the same text', async () => {
    const typed = 'zz "no" & #such+trick?';
    const { text } = await searchPage(typed);
    const href = text.match(/href="(\/freestyle\/emerging-vocabulary\?[^"]*)"/)?.[1] ?? '';
    const link = new URL(href.replace(/&#x27;/g, "'").replace(/&amp;/g, '&'), 'http://site.invalid');
    expect(link.searchParams.get('q')).toBe(typed);
    expect([...link.searchParams.keys()]).toEqual(['q']);
    expect(link.hash).toBe('#name-archive');

    const archive = await request(await createApp()).get(link.pathname + link.search);
    expect(archive.status).toBe(200);
    expect(archive.text).toContain('id="name-archive"');
    expect(archive.text).toMatch(/<details[^>]*id="name-archive-list" open>/);
    expect(archive.text).toContain('name="q" value="zz &quot;no&quot; &amp; #such+trick?"');
    // The suggestions script fills the typed text into the same address.
    const blank = text.match(/ data-name-archive-url="([^"]*)"/)?.[1] ?? '';
    expect(blank).toBe('/freestyle/emerging-vocabulary?q=#name-archive');
    // A search that found something needs no such link.
    expect((await searchPage('mirage')).text).not.toContain('href="/freestyle/emerging-vocabulary?');
  });

  it('excludes inactive tricks', async () => {
    const { text } = await searchPage('retired');
    expect(text).toContain('class="empty-state"');
    expect(text).not.toContain('href="/freestyle/tricks/retired_trick"');
  });
});

describe('GET /freestyle/search — family-page results', () => {
  it('shows the family band with a link to the family page for a direct family-name query', async () => {
    const { status, text } = await searchPage('butterfly');
    expect(status).toBe(200);
    expect(text).toContain('href="/freestyle/families/butterfly"');
    expect(text).toContain('>Family<'); // the type badge
  });

  it('renders family and trick results together for a query matching both', async () => {
    const { text } = await searchPage('whirl');
    expect(text).toContain('href="/freestyle/families/whirl"');   // family band
    expect(text).toContain('href="/freestyle/tricks/whirl"');     // trick list unchanged
    expect(text).toContain('href="/freestyle/tricks/paradox_whirl"');
  });

  it('finds a family by name for osis', async () => {
    const { text } = await searchPage('osis');
    expect(text).toContain('href="/freestyle/families/osis"');
  });

  it('folds spaces, hyphens, and underscores when matching family names', async () => {
    const { text } = await searchPage('double legover');
    expect(text).toContain('href="/freestyle/families/double_leg_over"');
  });

  it('matches a family name written without its word breaks only from the start of a word', async () => {
    // A visitor searching for the trick Ego must not be offered the Double Leg
    // Over family because "doublelegover" happens to contain "ego" across a
    // word break, while "legover" written as one word still finds it.
    const joined = await searchPage('legover');
    expect(joined.text).toContain('href="/freestyle/families/double_leg_over"');
    const midWord = await searchPage('ego');
    expect(midWord.text).not.toContain('href="/freestyle/families/double_leg_over"');
  });

  it('offers no family link for a lineage below the family-page threshold', async () => {
    // flurry is on the public roster but is not an official Family Parent, so
    // its detail page does not render and search must not link to it.
    const { text } = await searchPage('flurry');
    expect(text).not.toContain('href="/freestyle/families/flurry"');
    expect(text).toContain('class="empty-state"');
  });

  it('links only to family pages that actually render', async () => {
    const res = await page('/freestyle/families/butterfly');
    expect(res.status).toBe(200);
  });

  // Story criterion: the page intro reads "Find a trick or family page by name."
  it('carries the intro the search story specifies', async () => {
    const res = await page('/freestyle/search');
    expect(res.text).toContain('Find a trick or family page by name.');
  });
});

describe('GET /freestyle/search/suggest (JSON typeahead)', () => {
  it('returns matching tricks as JSON', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: 'whirl' });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    const slugs = res.body.map((r: { slug: string }) => r.slug);
    expect(slugs).toContain('whirl');
    expect(slugs).toContain('paradox_whirl');
    const paradox = res.body.find((r: { slug: string }) => r.slug === 'paradox_whirl');
    expect(paradox.href).toBe('/freestyle/tricks/paradox_whirl');
    expect(paradox.matchedAlias).toBeNull();
  });

  it('resolves an alias to its canonical trick with matchedAlias set', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: 'tomahawk' });
    expect(res.body).toHaveLength(1);
    expect(res.body[0].slug).toBe('paradox_whirl');
    expect(res.body[0].matchedAlias).toBe('Tomahawk');
  });

  it('returns an empty array for an empty query', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: '' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('returns an empty array for an over-long query', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: 'x'.repeat(101) });
    expect(res.body).toEqual([]);
  });

  it('excludes inactive tricks from suggestions', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: 'retired' });
    expect(res.body).toEqual([]);
  });

  it('prepends a family suggestion with its type label ahead of trick items', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: 'whirl' });
    expect(res.status).toBe(200);
    const first = res.body[0];
    expect(first.type).toBe('family');
    expect(first.typeLabel).toBe('Family');
    expect(first.href).toBe('/freestyle/families/whirl');
    expect(first.name).toBe('Whirl');

    // Trick items carry the 'trick' discriminator and no family badge label.
    const paradox = res.body.find((r: { slug: string; typeLabel?: string; type?: string }) => r.slug === 'paradox_whirl');
    expect(paradox).toBeDefined();
    expect(paradox.type).toBe('trick');
    expect(paradox.typeLabel).toBeUndefined();
    expect(paradox.href).toBe('/freestyle/tricks/paradox_whirl');
  });

  it('suggests a family even when no trick matches', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: 'butterfly' });
    expect(res.body.length).toBeGreaterThan(0);
    expect(res.body[0].typeLabel).toBe('Family');
    expect(res.body[0].href).toBe('/freestyle/families/butterfly');
  });

  it('offers no family suggestion for a below-threshold lineage', async () => {
    const res = await request(await createApp()).get('/freestyle/search/suggest').query({ q: 'flurry' });
    expect(res.body).toEqual([]);
  });
});

describe('route ordering', () => {
  it('serves /freestyle/search as the search page, not a trick slug', async () => {
    const res = await page('/freestyle/search');
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-trick-search-form');
  });

  it('still resolves a real trick detail slug', async () => {
    const res = await page('/freestyle/tricks/whirl');
    expect(res.status).toBe(200);
  });
});
