/**
 * GET /tags/suggest -- tag autocomplete endpoint.
 *
 * Returns JSON array of tag suggestions matching a prefix: the tag exactly
 * matching the term first, then event and club name matches, then the other
 * prefix matches by popularity. Public (no auth required).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertClub,
  insertEvent,
  insertFreeformTag,
  insertTag,
  insertMediaItem,
  insertFreestyleTrick,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
  attachMediaTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3073');

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);

  const memberA = insertMember(db, {
    id: 'member-suggest-a',
    slug: 'suggest_a',
    login_email: 'suggest-a@example.com',
    display_name: 'Suggest A',
  });
  const memberB = insertMember(db, {
    id: 'member-suggest-b',
    slug: 'suggest_b',
    login_email: 'suggest-b@example.com',
    display_name: 'Suggest B',
  });

  const tagFreestyle = insertTag(db, {
    id: 'tag-suggest-freestyle',
    tag_normalized: '#freestyle',
    tag_display: '#Freestyle',
  });
  const tagTrick = insertTag(db, {
    id: 'tag-suggest-trick',
    tag_normalized: '#trick',
    tag_display: '#Trick',
  });
  const tagBy = insertTag(db, {
    id: 'tag-suggest-by',
    tag_normalized: '#by_suggest_a',
    tag_display: '#by_suggest_a',
  });

  const m1 = insertMediaItem(db, { uploader_member_id: memberA });
  const m2 = insertMediaItem(db, { uploader_member_id: memberB });

  attachMediaTag(db, m1, tagFreestyle);
  attachMediaTag(db, m2, tagFreestyle);
  attachMediaTag(db, m1, tagTrick);
  attachMediaTag(db, m1, tagBy);
  attachMediaTag(db, m2, tagBy);

  // Ontology tags for the set/style expansion: a set/style term must surface its
  // set tag, concept tag, and the trick tags of tricks that carry it as a
  // modifier, none of which share the `#<term>` prefix.
  insertTag(db, { id: 'tag-set-pixie',     tag_normalized: '#set_pixie',          tag_display: '#set_pixie' });
  insertTag(db, { id: 'tag-concept-pixie', tag_normalized: '#concept_pixie_sets', tag_display: '#concept_pixie_sets' });
  attachMediaTag(db, m1, insertTag(db, { id: 'tag-pixie-barrage', tag_normalized: '#pixie_barrage', tag_display: '#pixie_barrage' }));
  attachMediaTag(db, m1, insertTag(db, { id: 'tag-pigbeater', tag_normalized: '#pigbeater', tag_display: '#pigbeater' }));
  insertFreestyleTrick(db, { slug: 'pigbeater', canonical_name: 'pigbeater', adds: '4', base_trick: 'eggbeater', trick_family: 'legover', category: 'compound' });
  insertFreestyleTrickModifier(db, { slug: 'pixie', modifier_name: 'pixie', add_bonus: 1, add_bonus_rotational: 1, modifier_type: 'set', notes: '' });
  insertFreestyleTrickModifierLink(db, 'pigbeater', 'pixie');

  // A public event found by a word of its name; a draft one that must never be
  // offered; and a member whose name holds the same word, whom the public
  // endpoint must never return.
  insertEvent(db, {
    id: 'event-suggest-worlds',
    title: 'World Footbag Championships',
    start_date: '2026-07-20',
    end_date: '2026-07-26',
    hashtag_tag_id: insertTag(db, { id: 'tag-event-worlds', tag_normalized: '#event_2026_worlds', tag_display: '#event_2026_worlds' }),
  });
  insertEvent(db, {
    id: 'event-suggest-draft',
    title: 'Secret World Draft Meet',
    status: 'draft',
    hashtag_tag_id: insertTag(db, { id: 'tag-event-draft', tag_normalized: '#event_2026_secret_draft', tag_display: '#event_2026_secret_draft' }),
  });
  insertMember(db, { id: 'member-suggest-world', slug: 'world_wanderer', display_name: 'World Wanderer' });
  // An event whose short hashtag holds a word its name does not.
  insertEvent(db, {
    id: 'event-suggest-japan',
    title: '45th Annual World Footbag Championships',
    start_date: '2025-08-10',
    end_date: '2025-08-15',
    hashtag_tag_id: insertTag(db, { id: 'tag-event-japan', tag_normalized: '#event_2025_worlds_japan', tag_display: '#event_2025_worlds_japan' }),
  });

  // Hashtags of one stem: one on live media, one left behind by a deleted item,
  // one whose only item was taken down, and an open club's nobody has used yet.
  attachMediaTag(db, m1, insertFreeformTag(db, { tag_normalized: '#quay_live', tag_display: '#quay_live' }));
  insertFreeformTag(db, { tag_normalized: '#quay_orphan', tag_display: '#quay_orphan' });
  attachMediaTag(db, insertMediaItem(db, { uploader_member_id: memberA, moderation_status: 'removed_by_admin' }),
    insertFreeformTag(db, { tag_normalized: '#quay_removed', tag_display: '#quay_removed' }));
  insertClub(db, {
    name: 'Harbour Kickers', city: 'Lisbon',
    hashtag_tag_id: insertTag(db, { tag_normalized: '#club_quayside', tag_display: '#club_quayside', standard_type: 'club' }),
  });

  // A plain hashtag that a word of many event names also matches: #net carried
  // by one member, five public events with "Net" in their names, and more
  // #net_* hashtags than the suggest list holds, each carried by two members so
  // every one outranks #net on popularity.
  attachMediaTag(db, m1, insertTag(db, { id: 'tag-suggest-net', tag_normalized: '#net', tag_display: '#net' }));
  for (let i = 1; i <= 11; i++) {
    const netTag = insertTag(db, { id: `tag-suggest-net-${i}`, tag_normalized: `#net_style_${i}`, tag_display: `#net_style_${i}` });
    attachMediaTag(db, m1, netTag);
    attachMediaTag(db, m2, netTag);
  }
  for (let i = 1; i <= 5; i++) {
    insertEvent(db, {
      id: `event-suggest-net-${i}`,
      title: `Annual Footbag Net Open ${i}`,
      start_date: `201${i}-06-01`,
      end_date: `201${i}-06-02`,
      hashtag_tag_id: insertTag(db, { id: `tag-event-net-${i}`, tag_normalized: `#event_201${i}_footbag_net_open`, tag_display: `#event_201${i}_footbag_net_open` }),
    });
  }

  db.close();
  createApp = await importApp();

  // Rebuild stats so popular tags are available
  const { hashtagDiscoveryService } = await import('../../src/services/hashtagDiscoveryService');
  hashtagDiscoveryService.rebuildTagStats();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /tags/suggest', () => {
  it('returns JSON with matching tags for a prefix', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest?q=free');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body).toBeInstanceOf(Array);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
    expect(res.body[0].normalized).toBe('#freestyle');
  });

  it('returns popular tags when prefix is empty', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest?q=');
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
  });

  it('returns popular tags when q param is absent', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest');
    expect(res.status).toBe(200);
    expect(res.body).toBeInstanceOf(Array);
  });

  it('returns empty array for unmatched prefix', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest?q=zzz_no_match_xyz');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('returns empty array for oversized prefix', async () => {
    const app = createApp();
    const longQ = 'a'.repeat(101);
    const res = await request(app).get(`/tags/suggest?q=${longQ}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('excludes #by_* tags from results', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest?q=by_');
    expect(res.status).toBe(200);
    const normalized = res.body.map((t: { normalized: string }) => t.normalized);
    expect(normalized.every((n: string) => !n.startsWith('#by_'))).toBe(true);
  });

  it('strips leading # from prefix before matching', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest?q=%23free');
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(1);
    expect(res.body[0].normalized).toBe('#freestyle');
  });

  it('expands a term to its modifier-carrying trick tags, but not to prefixed set or concept tags', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest?q=pixie');
    expect(res.status).toBe(200);
    const normalized = res.body.map((t: { normalized: string }) => t.normalized);
    // Defect caught: only the #pixie-prefixed tag surfaces, so a member typing
    // the modifier never meets the folk-named tricks that carry it; or the
    // retired prefixed tags are still suggested as if they named the set.
    expect(normalized).toContain('#pixie_barrage');     // #pixie_ prefix
    expect(normalized).toContain('#pigbeater');          // pixie-modifier trick tag
    expect(normalized).not.toContain('#set_pixie');
    expect(normalized).not.toContain('#concept_pixie_sets');
  });

  // Defect caught: a member typing a whole hashtag ("net") is shown event names
  // and longer, more popular hashtags while the hashtag they typed sits below
  // the dropdown's visible edge, or is never fetched at all; on a phone, with
  // no Tab key, the dropdown is the only way to add it.
  it('puts the hashtag exactly matching what was typed first, ahead of event names and more popular prefixes', async () => {
    for (const q of ['net', '%23net']) {
      const res = await request(createApp()).get(`/tags/suggest?q=${q}`);
      expect(res.status).toBe(200);
      const normalized = res.body.map((t: { normalized: string }) => t.normalized);
      // ordering-is-the-contract: the exact match leads the list.
      expect(normalized[0], `q=${q}`).toBe('#net');
      // The events a word of whose name matched still follow it.
      expect(res.body.some((t: { kind?: string }) => t.kind === 'event'), `q=${q}`).toBe(true);
    }
  });

  // Defect caught: a hashtag left over from a deleted item, a corrected typo or
  // a taken-down photo is offered, and choosing it leads to an empty gallery.
  it('offers a hashtag live media carries, and never one that no media carries any more', async () => {
    const res = await request(createApp()).get('/tags/suggest?q=quay');
    const normalized = res.body.map((t: { normalized: string }) => t.normalized);
    expect(normalized).toContain('#quay_live');
    expect(normalized).not.toContain('#quay_orphan');
    expect(normalized).not.toContain('#quay_removed');
  });

  // Defect caught: the first member to share from a club or an event cannot find
  // its hashtag by typing the start of it, because no media carries it yet.
  it('offers an open club\'s and a public event\'s hashtag before any media carries it', async () => {
    // Two letters: from three on, the search of event and club names finds them too.
    const offered = async (q: string, tag: string) => {
      const res = await request(createApp()).get(`/tags/suggest?q=${q}`);
      return res.body.some((t: { normalized: string }) => t.normalized === tag);
    };
    expect({
      club: await offered('cl', '#club_quayside'),
      event: await offered('ev', '#event_2026_worlds'),
      draft: await offered('ev', '#event_2026_secret_draft'),
    }).toEqual({ club: true, event: true, draft: false });
  });

  it('does not over-expand a plain term with no modifier matches', async () => {
    const app = createApp();
    const res = await request(app).get('/tags/suggest?q=free');
    expect(res.status).toBe(200);
    const normalized = res.body.map((t: { normalized: string }) => t.normalized);
    // "free" matches #freestyle by prefix; the ontology branches add nothing.
    expect(normalized).toContain('#freestyle');
    expect(normalized.every((n: string) => n.startsWith('#free'))).toBe(true);
  });
});

describe('GET /tags/suggest — words of event and club names', () => {
  // Defect caught: typing a word of an event's name offers nothing, because
  // only the start of a hashtag is matched, or the event is not named.
  it('offers a public event\'s hashtag for a word of its name, with its kind and name', async () => {
    const res = await request(createApp()).get('/tags/suggest?q=world&entry=1');
    expect(res.status).toBe(200);
    const hit = res.body.find((s: { normalized: string }) => s.normalized === '#event_2026_worlds');
    expect(hit).toMatchObject({ kind: 'event', name: 'World Footbag Championships' });
  });

  // Defect caught: a draft event, or a member, leaks through the public
  // endpoint by a word of their name.
  it('never offers a draft event or a member', async () => {
    const res = await request(createApp()).get('/tags/suggest?q=world');
    const normalized = res.body.map((s: { normalized: string }) => s.normalized);
    expect(normalized).toContain('#event_2026_worlds');
    expect(normalized).not.toContain('#event_2026_secret_draft');
    expect(JSON.stringify(res.body)).not.toContain('Wanderer');
    expect(JSON.stringify(res.body)).not.toContain('world_wanderer');
  });

  // Defect caught: a word of an event's short hashtag that its name lacks
  // ("japan" in #event_2025_worlds_japan) offers nothing.
  it('offers a public event\'s hashtag for a word of the hashtag itself', async () => {
    const res = await request(createApp()).get('/tags/suggest?q=japan&entry=1');
    expect(res.status).toBe(200);
    const hit = res.body.find((s: { normalized: string }) => s.normalized === '#event_2025_worlds_japan');
    expect(hit).toMatchObject({ kind: 'event', name: '45th Annual World Footbag Championships' });
  });

  // Defect caught: a draft event's hashtag leaks through the start-of-hashtag
  // match, which reads every stored hashtag.
  it('never offers a draft event by the start of its hashtag', async () => {
    const res = await request(createApp()).get('/tags/suggest?q=event_2026_');
    const normalized = res.body.map((s: { normalized: string }) => s.normalized);
    expect(normalized).toContain('#event_2026_worlds');
    expect(normalized).not.toContain('#event_2026_secret_draft');
  });

  // Defect caught: a freeform hashtag that names an event in other words gets
  // no offer of the event's standard hashtag.
  it('offers the standard hashtag a freeform one most likely meant', async () => {
    const res = await request(createApp()).get('/tags/suggest?didYouMean=%232026_worlds');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([expect.objectContaining({ normalized: '#event_2026_worlds', kind: 'event' })]);
    const none = await request(createApp()).get('/tags/suggest?didYouMean=%23event_2026_worlds');
    expect(none.body).toEqual([]);
    const unrelated = await request(createApp()).get('/tags/suggest?didYouMean=%23sunny_beach');
    expect(unrelated.body).toEqual([]);
  });

  // Defect caught: a generic word that only appears in an event's name, or a
  // piece of a word, is offered that event's hashtag, pushing a member to swap
  // a correct hashtag for a wrong standard one.
  // Defect caught: a member's mistyped or reordered event hashtag is not
  // flagged, or a draft event's hashtag is reported as one they can use, so
  // their media never reaches the gallery they meant.
  it('says whether a typed event hashtag belongs to a public event, offering the nearest when not', async () => {
    const held = await request(createApp()).get('/tags/suggest?standard=%23event_2026_worlds');
    expect(held.status).toBe(200);
    expect(held.body).toEqual({ held: true, suggestion: null });

    const reordered = await request(createApp()).get('/tags/suggest?standard=%23event_worlds_2026');
    expect(reordered.body).toEqual({
      held: false,
      suggestion: expect.objectContaining({ normalized: '#event_2026_worlds', kind: 'event' }),
    });

    const draft = await request(createApp()).get('/tags/suggest?standard=%23event_2026_secret_draft');
    expect(draft.body).toEqual({ held: false, suggestion: null });

    const freeform = await request(createApp()).get('/tags/suggest?standard=%23sunny_beach');
    expect(freeform.body).toBeNull();
  });

  it('offers nothing for a single generic word of a name, or for part of a word', async () => {
    const generic = await request(createApp()).get('/tags/suggest?didYouMean=%23footbag');
    expect(generic.body).toEqual([]);
    const partial = await request(createApp()).get('/tags/suggest?didYouMean=%23wor');
    expect(partial.body).toEqual([]);
  });
});
