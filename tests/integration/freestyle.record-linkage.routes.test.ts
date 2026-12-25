/**
 * Record-to-trick linkage on the trick-detail page.
 *
 * Records link to tricks by trick_name. Two failure modes are pinned here:
 *   - a record named with a lexical variant ("2-Bag Juggle") whose slug is an
 *     alias of the canonical trick ("2-bag-juggling") must still list on the
 *     canonical page, and the alias URL 301-redirects to the canonical page
 *     (one canonical URL per trick; alias URLs never render a duplicate);
 *   - a record named with a redundant terminal side qualifier ("Pigbeater (ss)")
 *     resolves to its active base trick by normalizing the terminal "(ss)" away in
 *     the record-resolution path (same-side is implicit in the trick, so "(ss)" is
 *     redundant record-label notation); this normalization is record-scoped and does
 *     not touch the dictionary identity layer, which still preserves qualifiers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleTrick, insertFreestyleTrickAlias, insertFreestyleRecord, insertHistoricalPerson } from '../fixtures/factories';

const { dbPath } = setTestEnv('3175');
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // Juggle case: canonical trick + the digit-juggle alias + a record spelled
  // with that variant.
  insertFreestyleTrick(db, { slug: '2_bag_juggling', canonical_name: '2-bag-juggling', category: 'multi-bag', adds: '2' });
  insertFreestyleTrickAlias(db, '2_bag_juggle', '2_bag_juggling', '2 bag juggle');
  insertFreestyleRecord(db, {
    trick_name:   '2-Bag Juggle',
    record_type:  'trick_consecutive_juggle',
    display_name: 'Juggle Holder',
    value_numeric: 25,
    video_url:    'https://youtu.be/XeJHACfaU2Q?t=103',
  });

  // Qualifier case: the slugifier preserves "(ss)" -> clipper-stall-ss, which is
  // wired as an alias of clipper-stall, so the record resolves to its base through
  // the alias.
  insertFreestyleTrick(db, { slug: 'clipper_stall', canonical_name: 'clipper-stall', category: 'compound', adds: '1' });
  insertFreestyleTrickAlias(db, 'clipper_stall_ss', 'clipper_stall', 'clipper stall (ss)');
  insertFreestyleRecord(db, {
    trick_name:   'Clipper Stall (ss)',
    record_type:  'trick_consecutive',
    display_name: 'Qualifier Holder',
    value_numeric: 99,
  });

  // Redundant-qualifier case: a record named with a terminal "(ss)" whose base
  // trick is active and has NO "(ss)" alias. The record-resolution path normalizes
  // the terminal "(ss)" away, so the record lists on its base page purely by the
  // strip, not by any alias. This mirrors the world-record vocabulary where
  // "Pigbeater (ss)" is the pigbeater trick with same-side implicit.
  insertFreestyleTrick(db, { slug: 'pigbeater', canonical_name: 'pigbeater', category: 'compound', adds: '3' });
  insertFreestyleRecord(db, {
    trick_name:   'Pigbeater (ss)',
    record_type:  'trick_consecutive',
    display_name: 'Redundant-Qualifier Holder',
    value_numeric: 42,
  });

  // Either-side catch: the terminal delay is an ambiguous SAME/OP, so the trick
  // is genuinely caught on either side (osis is the canonical case). A record's
  // side qualifier must NOT surface in the hero subtitle, because it would
  // assert a single side the trick does not have.
  insertFreestyleTrick(db, {
    slug: 'either_catch', canonical_name: 'either-catch', category: 'compound', adds: '3',
    operational_notation: 'SET > (back or front) SPIN [BOD] > SAME/OP CLIP [XBD] [DEL]',
  });
  insertFreestyleTrickAlias(db, 'either_catch_ss', 'either_catch', 'either catch (ss)');
  insertFreestyleRecord(db, {
    trick_name: 'Either Catch (ss)', sort_name: 'Either Catch (ss)',
    record_type: 'trick_consecutive', display_name: 'Either-Side Holder', value_numeric: 50,
  });

  // Resolved catch (OP CLIP): the side IS established, so the record's side
  // qualifier is real information and stays in the hero subtitle.
  insertFreestyleTrick(db, {
    slug: 'resolved_catch', canonical_name: 'resolved-catch', category: 'compound', adds: '3',
    operational_notation: 'SET > OP OUT [DEX] > OP CLIP [XBD] [DEL]',
  });
  insertFreestyleTrickAlias(db, 'resolved_catch_ss', 'resolved_catch', 'resolved catch (ss)');
  insertFreestyleRecord(db, {
    trick_name: 'Resolved Catch (ss)', sort_name: 'Resolved Catch (ss)',
    record_type: 'trick_consecutive', display_name: 'Resolved-Side Holder', value_numeric: 50,
  });

  // A record named as the trick, only in another case: as a subtitle it would
  // repeat the h1, so the hero shows none.
  insertFreestyleTrick(db, {
    slug: 'plain_catch', canonical_name: 'plain-catch', category: 'compound', adds: '3',
    operational_notation: 'SET > OP OUT [DEX] > OP CLIP [XBD] [DEL]',
  });
  insertFreestyleRecord(db, {
    trick_name: 'PLAIN CATCH', sort_name: 'PLAIN CATCH',
    record_type: 'trick_consecutive', display_name: 'Same-Name Holder', value_numeric: 50,
  });

  // A canonical trick can have a higher-value record whose name is a specific
  // variant's folk name, reachable through a curated alias (the op-side
  // "Infinity" for butterfly, matched via the infinity->butterfly alias). The
  // record must still list on the page, but the canonical name must title it: a
  // variant's name never retitles the base trick (not all butterflies are
  // infinities).
  insertFreestyleTrick(db, { slug: 'winged', canonical_name: 'winged', category: 'compound', adds: '3' });
  insertFreestyleTrickAlias(db, 'infinity_variant', 'winged', 'infinity variant');
  insertFreestyleRecord(db, {
    trick_name: 'Infinity Variant', record_type: 'trick_consecutive',
    display_name: 'Variant Holder', value_numeric: 200,
  });

  // Hidden-alias cases: an alias kept off the trick page still names its trick, so
  // a record filed under it links there. "Shown Nick" is displayed; "quiet nick"
  // and "silent nick" are not, and only "quiet nick" names a record.
  insertFreestyleTrick(db, { slug: 'hush_whirl', canonical_name: 'hush whirl', category: 'compound', adds: '5' });
  insertFreestyleTrickAlias(db, 'shown_nick', 'hush_whirl', 'shown nick');
  insertFreestyleTrickAlias(db, 'quiet_nick', 'hush_whirl', 'quiet nick', { alias_type: 'technical', alias_display: 0 });
  insertFreestyleTrickAlias(db, 'silent_nick', 'hush_whirl', 'silent nick', { alias_type: 'technical', alias_display: 0 });
  insertHistoricalPerson(db, { person_id: 'person-quiet-holder', person_name: 'Quiet Holder' });
  insertFreestyleRecord(db, {
    trick_name: 'Quiet Nick', record_type: 'trick_consecutive', person_id: 'person-quiet-holder',
    display_name: 'Quiet Holder', value_numeric: 12,
  });
  insertFreestyleRecord(db, {
    trick_name: 'Quiet Nick', record_type: 'trick_consecutive_dex',
    display_name: 'Reviewed Holder', value_numeric: 11,
    curator_review_note: 'identity not settled',
  });

  // A hidden alias of a trick held out of the dictionary leads to no page.
  insertFreestyleTrick(db, { slug: 'held_out', canonical_name: 'held out', category: 'compound', adds: '4', is_active: 0 });
  insertFreestyleTrickAlias(db, 'held_nick', 'held_out', 'held nick', { alias_type: 'technical', alias_display: 0 });
  insertFreestyleRecord(db, {
    trick_name: 'Held Nick', record_type: 'trick_consecutive',
    display_name: 'Held Holder', value_numeric: 10,
  });

  // A trick's own name outranks another trick's hidden alias of the same spelling.
  insertFreestyleTrick(db, { slug: 'contested', canonical_name: 'contested', category: 'compound', adds: '3' });
  insertFreestyleTrickAlias(db, 'contested', 'hush_whirl', 'contested', { alias_type: 'technical', alias_display: 0 });
  insertFreestyleRecord(db, {
    trick_name: 'Contested', record_type: 'trick_consecutive',
    display_name: 'Contested Holder', value_numeric: 9,
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('Record-to-trick linkage', () => {
  it('the canonical 2-bag-juggling page lists its 2-Bag Juggle record', async () => {
    const res = await page('/freestyle/tricks/2_bag_juggling');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Juggle Holder');
  });

  // A record whose trick name reaches its trick through an alias must link to the
  // canonical slug. Linking to the alias slug still arrives, but only by taking a
  // redirect hop, and internal links are supposed to be canonical already.
  it('a record named by an alias links straight to the canonical trick, not through a redirect', async () => {
    const res = await page('/freestyle/records');
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/freestyle/tricks/winged"');
    expect(res.text).not.toContain('href="/freestyle/tricks/infinity_variant"');
  });

  // The one table row on a page that names this holder.
  function rowFor(html: string, holder: string): string {
    const rows = (html.match(/<tr[\s>][\s\S]*?<\/tr>/g) ?? []).filter(r => r.includes(holder));
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  it('a record named by a hidden alias links to its trick and keeps the name it was filed with', async () => {
    const row = rowFor((await page('/freestyle/records')).text, 'Quiet Holder');
    expect(row).toContain('<a href="/freestyle/tricks/hush_whirl" class="trick-name">Quiet Nick</a>');
  });

  it('the same record links from its holder\'s player page', async () => {
    const res = await page('/history/person-quiet-holder');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<a href="/freestyle/tricks/hush_whirl" class="trick-name">Quiet Nick</a>');
  });

  it('a record under curator review stays unlinked though a hidden alias resolves its name', async () => {
    const row = rowFor((await page('/freestyle/records')).text, 'Reviewed Holder');
    expect(row).toContain('Quiet Nick');
    expect(row).not.toContain('/freestyle/tricks/');
  });

  it('a hidden alias of an inactive trick gives its record no link', async () => {
    const row = rowFor((await page('/freestyle/records')).text, 'Held Holder');
    expect(row).toContain('Held Nick');
    expect(row).not.toContain('/freestyle/tricks/');
  });

  it('a trick\'s own name outranks another trick\'s hidden alias of the same spelling', async () => {
    const row = rowFor((await page('/freestyle/records')).text, 'Contested Holder');
    expect(row).toContain('href="/freestyle/tricks/contested"');
  });

  it('the trick page shows its displayed alias and never a hidden one', async () => {
    const res = await page('/freestyle/tricks/hush_whirl');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/shown nick/i);
    expect(res.text).not.toMatch(/silent nick/i);
  });

  it('the alias URL 2-bag-juggle 301-redirects to the canonical trick page', async () => {
    const res = await page('/freestyle/tricks/2_bag_juggle');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/freestyle/tricks/2_bag_juggling');
    const followed = await page(res.headers.location);
    expect(followed.status).toBe(200);
    expect(followed.text).toContain('Juggle Holder');
  });

  it('a record named with an (ss) qualifier lists on its base trick page via an alias', async () => {
    const res = await page('/freestyle/tricks/clipper_stall');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Qualifier Holder');
  });

  it('a record with a redundant terminal (ss) resolves to its active base trick by normalization, no alias needed', async () => {
    const res = await page('/freestyle/tricks/pigbeater');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Redundant-Qualifier Holder');
  });

  it('the hero title and breadcrumb strip the side qualifier, showing the plain trick name', async () => {
    const res = await page('/freestyle/tricks/clipper_stall');
    expect(res.status).toBe(200);
    // The matched record name "Clipper Stall (ss)" supplies the page title; the
    // hero h1 shows the plain name, not the structural side qualifier (the slug
    // and record lookups still keep it).
    expect(res.text).toContain('<h1>Clipper Stall</h1>');
    expect(res.text).not.toContain('<h1>Clipper Stall (ss)</h1>');
  });

  it('drops the side qualifier from the hero subtitle when the catch is either-side (SAME/OP)', async () => {
    const res = await page('/freestyle/tricks/either_catch');
    expect(res.status).toBe(200);
    // The record still links through (its holder is listed), but a trick caught
    // on either side has no single side to assert, so the subtitle never shows
    // "(ss)"/"(op)".
    expect(res.text).toContain('Either-Side Holder');
    expect(res.text).toContain('<h1>Either Catch</h1>');
    expect(res.text).not.toMatch(/hero-subtitle[^>]*>[^<]*\((?:ss|op)\)/);
  });

  // Defect caught: the record's sort name ("Resolved Catch (ss)") reappears
  // under the heading, restating the trick name with a record qualifier.
  it('never turns a record sort name into the hero subtitle, while the record still lists', async () => {
    const res = await page('/freestyle/tricks/resolved_catch');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Resolved-Side Holder');
    expect(res.text).toContain('<h1>Resolved Catch</h1>');
    expect(res.text).not.toContain('class="hero-subtitle"');
  });

  it('shows no hero subtitle when the record name only repeats the trick name in another case', async () => {
    // Defect caught: the hero restates its own heading on the line below it.
    const res = await page('/freestyle/tricks/plain_catch');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Same-Name Holder');
    expect(res.text).toContain('<h1>Plain Catch</h1>');
    expect(res.text).not.toContain('class="hero-subtitle"');
  });

  it('titles a canonical page by its canonical name, not a higher-value variant record matched via an alias', async () => {
    const res = await page('/freestyle/tricks/winged');
    expect(res.status).toBe(200);
    // The variant record (higher value, matched through the alias) still lists...
    expect(res.text).toContain('Variant Holder');
    // ...but the canonical name titles the page, not the variant's folk name.
    expect(res.text).toContain('<h1>Winged</h1>');
    expect(res.text).not.toContain('<h1>Infinity Variant</h1>');
  });

  it('gives a record-only-video trick a plain hashtag, not a dead-end gallery link, while resolving the alias to canonical', async () => {
    const res = await page('/freestyle/tricks/2');
    expect(res.status).toBe(200);
    // 2-bag-juggling's record is named "2-Bag Juggle" (an alias) and carries a
    // video_url but no curated reference media. The alias resolves to the
    // canonical row, which classifies as record coverage — but a record's own
    // video is not a curated gallery item, so /media/browse?context= would open
    // an empty gallery. Its hashtag is therefore a plain token, not a link.
    const recordRows = res.text.match(/<article class="dict-[^>]*data-media-coverage="record"[^>]*>([\s\S]*?)<\/article>/g) || [];
    expect(recordRows.length).toBe(1);
    expect(recordRows[0]).not.toContain('hashtag--media');
    expect(recordRows[0]).not.toContain('href="/media/browse?context');
    // clipper-stall (1 ADD) has a record with no video_url, so it earns no coverage.
    const levelOne = await page('/freestyle/tricks/1');
    expect(levelOne.status).toBe(200);
    expect(levelOne.text).toContain('data-trick-slug="clipper_stall"');
    expect(levelOne.text).not.toMatch(/data-media-coverage="record"/);
  });
});
