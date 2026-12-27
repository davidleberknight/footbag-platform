/**
 * Admin freestyle-content edit page: GET and POST /admin/freestyle/tricks/:slug/edit.
 *
 * The admin-only trick edit surface. GET loads a trick row (any status) with its
 * editable scalar fields plus its attached aliases, sources, and modifier links
 * (the attached rows are display-only). POST saves the editable row fields, the
 * structural fields plus the editorial prose fields, in one transaction with a
 * single audit entry; the attached rows are never touched. This suite pins the admin gate, the scalar-field display, the
 * attached-row display, any-status loading, the persisted scalar save with its one
 * audit row and stamped updated_at, the saved-indicator redirect, and the
 * validation re-render that preserves submitted values and writes nothing. The
 * save path also enforces scoring-bracket parity: when the ADD is numeric and the
 * execution notation carries scoring brackets, their count must equal the ADD;
 * rows with no scoring brackets or a non-numeric ADD skip the check and save.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf } from '../fixtures/flashCookie';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import {
  insertMember,
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleTrickSource,
  insertFreestyleTrickSourceLink,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
  insertFreestyleOperator,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3965');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-00000000ed01';
const MEMBER_ID = 'bbbbbbbb-0000-0000-0000-00000000ed02';
const PERSONA_ADMIN_ID = 'member_persona_fse_edit';
const ADMIN2_ID = 'aaaaaaaa-0000-0000-0000-00000000ed03';

function cookieFor(memberId: string, role: 'admin' | 'member'): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role })}`;
}

// A complete, valid scalar body for a save. The execution notation carries two
// scoring brackets ([XBD] [DEL]), so ADD is 2 to satisfy bracket-count parity.
// Individual tests override a field to exercise a single validation or change path.
/**
 * A complete, valid scalar-save body.
 *
 * The canonical name defaults to one that folds back to the slug under test,
 * because a name the curator changes is now checked against it. A case about
 * something other than naming passes its row's own name and is never judged on
 * it; a case about naming overrides it deliberately.
 */
function validBody(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    canonicalName:     'Save OK',
    adds:              '2',
    movementNotation:  'CLIP > OP IN [DEX] move_marker',
    executionNotation: 'CLIP > OP CLIP [XBD] exec_marker [DEL]',
    family:            'whirl',
    baseTrick:         'whirl',
    category:          'compound',
    reviewStatus:      'curated',
    isActive:          'on',
    ...overrides,
  };
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  seedStagedFamilies(db);
  insertMember(db, { id: ADMIN_ID, slug: 'fse_admin', display_name: 'FSE Admin', login_email: 'fse-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: 'fse_member', display_name: 'FSE Member', login_email: 'fse-member@example.com' });
  // A seeded-persona admin (id carries the persona prefix): a real admin by role,
  // but the pre-go-live guard must refuse it from every freestyle write path.
  insertMember(db, { id: PERSONA_ADMIN_ID, slug: 'fse_persona', display_name: 'FSE Persona', login_email: 'fse-persona@example.com', is_admin: 1 });

  // The base tricks the save bodies name. A base trick must be a dictionary row,
  // so the rows they point at exist here as they do in the real dictionary.
  insertFreestyleTrick(db, {
    slug: 'whirl', canonical_name: 'whirl', adds: '3', trick_family: 'whirl',
    category: 'dex', review_status: 'curated', is_active: 1,
  });
  insertFreestyleTrick(db, {
    slug: 'butterfly', canonical_name: 'butterfly', adds: '2', trick_family: 'butterfly',
    category: 'dex', review_status: 'curated', is_active: 1,
  });
  // A modifier row: its own ADD is operator doctrine, never edited here.
  insertFreestyleTrick(db, {
    slug: 'mod_row', canonical_name: 'mod row', adds: '3',
    category: 'modifier', review_status: 'curated', is_active: 1,
  });
  // Text-cleaning rows: one save target, and one whose description was stored
  // before cleaning existed (a run of spaces the cleaner collapses).
  insertFreestyleTrick(db, {
    slug: 'clean_save', canonical_name: 'clean save', adds: '2', trick_family: 'whirl',
    base_trick: 'whirl', category: 'compound', review_status: 'curated', is_active: 1,
  });
  insertFreestyleTrick(db, {
    slug: 'clean_legacy', canonical_name: 'clean legacy', adds: '2', trick_family: 'whirl',
    base_trick: 'whirl', category: 'compound', review_status: 'curated', is_active: 1,
    description: 'Stored   before   cleaning.',
  });

  insertFreestyleTrick(db, {
    slug: 'blurry_whirl',
    canonical_name: 'Blurry Whirl',
    adds: '5',
    notation: 'CLIP > OP IN [DEX] move_marker',
    operational_notation: 'CLIP > OP CLIP [XBD] exec_marker [DEL]',
    trick_family: 'whirl',
    base_trick: 'whirl',
    category: 'compound',
    review_status: 'expert_reviewed',
    is_active: 1,
  });
  insertFreestyleTrickAlias(db, 'bw', 'blurry_whirl', 'BW');
  const sourceId = insertFreestyleTrickSource(db, { source_label: 'Footbag.org', source_type: 'scraped' });
  insertFreestyleTrickSourceLink(db, 'blurry_whirl', sourceId, { asserted_adds: 5 });
  insertFreestyleTrickModifier(db, { slug: 'blurry', modifier_name: 'blurry', add_bonus: 2, modifier_type: 'set' });
  insertFreestyleTrickModifierLink(db, 'blurry_whirl', 'blurry', 1);

  // A held (inactive, pending) trick with no attached rows: the edit page must
  // load it (unlike the public dictionary) and show empty attached sections.
  insertFreestyleTrick(db, {
    slug: 'held_pending',
    canonical_name: 'Held Pending',
    adds: '4',
    trick_family: null,
    category: 'compound',
    review_status: 'pending',
    is_active: 0,
  });

  // The single row the successful-save test mutates, kept apart from the display
  // rows so their assertions stay stable.
  insertFreestyleTrick(db, {
    slug: 'save_ok',
    canonical_name: 'Save OK',
    adds: '5',
    trick_family: 'whirl',
    base_trick: 'whirl',
    category: 'compound',
    review_status: 'expert_reviewed',
    is_active: 1,
  });

  // The row the gate and validation-failure tests target. No test ever saves it,
  // so its scalar fields and its (zero) audit rows are invariant.
  insertFreestyleTrick(db, {
    slug: 'save_guard',
    canonical_name: 'Guard Row',
    adds: '3',
    trick_family: 'whirl',
    base_trick: 'whirl',
    category: 'compound',
    review_status: 'curated',
    is_active: 1,
  });

  // The row the bracket-parity skip tests save (once each, with distinct names):
  // a numeric ADD with no scoring brackets, and a non-numeric ADD with brackets.
  // Both bypass the parity check and must persist.
  insertFreestyleTrick(db, {
    slug: 'save_skip',
    canonical_name: 'Skip Row',
    adds: '2',
    trick_family: 'whirl',
    base_trick: 'whirl',
    category: 'compound',
    review_status: 'curated',
    is_active: 1,
  });

  // The trick the alias add/remove tests write against, plus a seeded alias for
  // the remove path. Kept apart from the display rows so their assertions stay
  // stable.
  insertFreestyleTrick(db, {
    slug: 'alias_host',
    canonical_name: 'Alias Host',
    adds: '3',
    trick_family: 'whirl',
    base_trick: 'whirl',
    category: 'compound',
    review_status: 'curated',
    is_active: 1,
  });
  insertFreestyleTrickAlias(db, 'rm_me', 'alias_host', 'Remove Me');
  // A displayed nickname and a hidden old name, for the reclassify tests.
  insertFreestyleTrickAlias(db, 'retype_me', 'alias_host', 'Retype Me',
    { alias_type: 'common', alias_display: 1 });
  insertFreestyleTrickAlias(db, 'hidden_oldname', 'alias_host', 'Hidden Old Name',
    { alias_type: 'historical', alias_display: 0 });

  // Two known registry sources for the source-link attach/detach tests, plus the
  // tricks they write against: source_host (pre-linked to src_a), source_host2
  // (no links), and detach_host (pre-linked to src_b).
  insertFreestyleTrickSource(db, { id: 'src_a', source_label: 'Source A', source_type: 'curated' });
  insertFreestyleTrickSource(db, { id: 'src_b', source_label: 'Source B', source_type: 'expert' });

  // A committed alias carrying provenance, for the tests that prove a judgement
  // edit leaves its provenance alone and takes the row into curator ownership.
  // After the registry rows, because the alias cites one of them.
  insertFreestyleTrickAlias(db, 'provenanced', 'alias_host', 'Provenanced',
    {
      alias_type: 'common', alias_display: 1,
      source_id: 'src_a',
      provenance_note: 'PROV abbreviation of provenanced',
      alias_origin_producer: 'expert-additions',
    });
  // Committed aliases the ownership tests consume, one each: taking a row over is
  // exactly what those tests do, so they cannot share one.
  insertFreestyleTrickAlias(db, 'takeover_me', 'alias_host', 'Takeover Me',
    { alias_type: 'common', alias_display: 1, alias_origin_producer: 'expert-additions' });
  insertFreestyleTrick(db, {
    slug: 'owner_label_host', canonical_name: 'owner label host', adds: '2',
    review_status: 'curated', is_active: 1,
  });
  insertFreestyleTrickAlias(db, 'label_me', 'owner_label_host', 'Label Me',
    { alias_type: 'common', alias_display: 1, alias_origin_producer: 'base-dictionary' });
  for (const s of ['source_host', 'source_host2', 'detach_host']) {
    insertFreestyleTrick(db, {
      slug: s,
      canonical_name: s,
      adds: '3',
      trick_family: 'whirl',
      base_trick: 'whirl',
      category: 'compound',
      review_status: 'curated',
      is_active: 1,
    });
  }
  insertFreestyleTrickSourceLink(db, 'source_host', 'src_a', {});
  insertFreestyleTrickSourceLink(db, 'detach_host', 'src_b', {});
  // Targets for the cases where a removal is not this admin's own repeat.
  insertFreestyleTrickSource(db, { id: 'src_other', source_label: 'Source Other', source_type: 'curated' });
  insertFreestyleTrickSourceLink(db, 'detach_host', 'src_other', {});
  insertFreestyleTrickAlias(db, 'rm_other', 'alias_host', 'Remove Other');
  insertFreestyleTrickAlias(db, 'rm_moved', 'alias_host', 'Remove Moved');
  insertMember(db, { id: ADMIN2_ID, slug: 'fse_admin_two', display_name: 'FSE Admin Two', login_email: 'fse-admin2@example.com', is_admin: 1 });

  // Registry modifiers ('blurry' is already registered by the blurry_whirl seed)
  // and the trick the modifier-link tests write against. mod_host starts with one
  // seeded link (ducking at apply order 2) for the detach and same-modifier-other-
  // order paths.
  insertFreestyleTrickModifier(db, { slug: 'ducking', modifier_name: 'ducking', add_bonus: 1, modifier_type: 'body' });
  insertFreestyleTrickModifier(db, { slug: 'spinning', modifier_name: 'spinning', add_bonus: 1, modifier_type: 'body' });
  insertFreestyleTrick(db, {
    slug: 'mod_host',
    canonical_name: 'Mod Host',
    adds: '3',
    trick_family: 'whirl',
    base_trick: 'whirl',
    category: 'compound',
    review_status: 'curated',
    is_active: 1,
  });
  insertFreestyleTrickModifierLink(db, 'mod_host', 'ducking', 2);

  // Curator-fact coverage: facts_host carries every fact (the display test and
  // the clear target), facts_save is the write target, and facts_guard proves a
  // refused save writes nothing. The kind select must offer what the column holds.
  insertFreestyleTrick(db, {
    slug: 'facts_host', canonical_name: 'Facts Host',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1,
    about_derivatives: 'Seed derivatives note.', about_naming_note: 'Seed naming note.',
    reverse_pair_base: 'butterfly', family_override: 'rev_whirl', trick_kind: 'operator',
    review_aspect: 'positional',
    terminal_cohort: 'whirl', terminal_cohort_position: 4,
  });
  insertFreestyleTrick(db, {
    slug: 'facts_save', canonical_name: 'Facts Save',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1,
  });
  insertFreestyleTrick(db, {
    slug: 'facts_guard', canonical_name: 'Facts Guard',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, family_override: 'rev_whirl',
  });

  // Formula and notation-subtitle coverage: formula_host carries every field
  // (the display test and the clear target), formula_save is the write target,
  // and formula_guard proves a refused save writes nothing.
  insertFreestyleTrick(db, {
    slug: 'formula_host', canonical_name: 'Formula Host',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1,
    add_derivation: 'seedmod(+1) + whirl(1)', formula_operator: 'seedmod',
    expanded_notation: 'SET > SEED [DEX] > OP CLIP [XBD] [DEL]',
    movement_notation_subtitle: 'Seed movement line.', execution_notation_subtitle: 'Seed execution line.',
  });
  insertFreestyleTrick(db, {
    slug: 'formula_save', canonical_name: 'Formula Save',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1,
  });
  insertFreestyleTrick(db, {
    slug: 'formula_guard', canonical_name: 'Formula Guard',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, add_derivation: 'kept(+1) + whirl(1)',
  });

  // Editorial-prose edit coverage: prose_host is seeded with values (the display
  // test), prose_save is the write target, and prose_clear is seeded with a
  // description to prove an empty submit clears it to null.
  insertFreestyleTrick(db, {
    slug: 'prose_host',
    canonical_name: 'Prose Host',
    adds: '3', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1,
    description: 'Seed description text.',
    short_description: 'Seed short desc.',
    execution_summary: 'Seed execution summary.',
    learning_notes: 'Seed learning notes.',
    prerequisite_notes: 'Seed prereq notes.',
    pronunciation: 'proas-host',
    operational_notation_source: 'Seed source note.',
  });
  insertFreestyleTrick(db, {
    slug: 'prose_save',
    canonical_name: 'Prose Save',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1,
    description: 'Old description.',
  });
  insertFreestyleTrick(db, {
    slug: 'prose_clear',
    canonical_name: 'Prose Clear',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1,
    description: 'Clear me.',
  });

  // Rows for the core-primitive marker and the browse sort position. The display
  // row carries both set to a non-default value; the save rows are separate so
  // their mutations never disturb the display assertions.
  insertFreestyleTrick(db, {
    slug: 'core_host',
    canonical_name: 'Core Host',
    adds: '1', trick_family: 'whirl', base_trick: 'whirl', category: 'dex',
    review_status: 'curated', is_active: 1, is_core: 1, sort_order: 42,
  });
  insertFreestyleTrick(db, {
    slug: 'core_set',
    canonical_name: 'Core Set',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, is_core: 0, sort_order: 0,
  });
  insertFreestyleTrick(db, {
    slug: 'core_clear',
    canonical_name: 'Core Clear',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, is_core: 1, sort_order: 7,
  });
  // Naming rows. One whose slug carries an approved compound adjective, the
  // reverse-whirl row that is a curator-approved exception, and one standing in
  // for a row whose stored name predates the one-time normalization.
  insertFreestyleTrick(db, {
    slug: 'naming_ok',
    canonical_name: 'naming ok',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, sort_order: 0,
  });
  insertFreestyleTrick(db, {
    slug: 'cross_body_host',
    canonical_name: 'cross body host',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, sort_order: 0,
  });
  insertFreestyleTrick(db, {
    slug: 'rev_whirl',
    canonical_name: 'rev whirl',
    adds: '3', trick_family: 'whirl', base_trick: 'whirl', category: 'dex',
    review_status: 'curated', is_active: 1, sort_order: 0,
  });
  insertFreestyleTrick(db, {
    slug: 'legacy_naming',
    canonical_name: 'A Name From Before Normalization',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, sort_order: 0,
  });

  // Never saved successfully: the rejection tests assert it is untouched.
  insertFreestyleTrick(db, {
    slug: 'core_guard',
    canonical_name: 'Core Guard',
    adds: '2', trick_family: 'whirl', base_trick: 'whirl', category: 'compound',
    review_status: 'curated', is_active: 1, is_core: 1, sort_order: 9,
  });

  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

async function get(path: string, cookie?: string) {
  const req = request(await createApp()).get(path);
  if (cookie) req.set('Cookie', cookie);
  return req;
}

async function post(path: string, cookie: string | undefined, body: Record<string, string>) {
  const req = request(await createApp()).post(path).type('form').send(body);
  if (cookie) req.set('Cookie', cookie);
  return req;
}

const admin = () => cookieFor(ADMIN_ID, 'admin');
const admin2 = () => cookieFor(ADMIN2_ID, 'admin');

function trickRow(slug: string) {
  return db.prepare(
    'SELECT canonical_name, adds, category, review_status, is_active, updated_at FROM freestyle_tricks WHERE slug = ?',
  ).get(slug) as { canonical_name: string; adds: string | null; category: string | null; review_status: string; is_active: number; updated_at: string | null };
}

function coreRow(slug: string) {
  return db.prepare(
    'SELECT is_core, sort_order FROM freestyle_tricks WHERE slug = ?',
  ).get(slug) as { is_core: number; sort_order: number };
}

function auditRows(slug: string) {
  return db.prepare(
    `SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'freestyle.trick.updated'`,
  ).all(slug) as { metadata_json: string }[];
}

function auditByAction(entityId: string, actionType: string) {
  return db.prepare(
    'SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
  ).all(entityId, actionType) as { metadata_json: string }[];
}

function aliasRow(aliasSlug: string) {
  return db.prepare(
    'SELECT alias_slug, alias_text, alias_type, alias_display, trick_slug,'
    + ' display_reason, provenance_note, source_id, alias_origin_producer'
    + ' FROM freestyle_trick_aliases WHERE alias_slug = ?',
  ).get(aliasSlug) as {
    alias_slug: string; alias_text: string; alias_type: string;
    alias_display: number; trick_slug: string; display_reason: string | null;
    provenance_note: string | null; source_id: string | null;
    alias_origin_producer: string;
  } | undefined;
}

function sourceLink(trickSlug: string, sourceId: string) {
  return db.prepare(
    'SELECT trick_slug, source_id, external_url, asserted_adds FROM freestyle_trick_source_links WHERE trick_slug = ? AND source_id = ?',
  ).get(trickSlug, sourceId) as { external_url: string | null; asserted_adds: number | null } | undefined;
}

function modifierLink(trickSlug: string, modifierSlug: string, applyOrder: number) {
  return db.prepare(
    'SELECT trick_slug, modifier_slug, apply_order FROM freestyle_trick_modifier_links WHERE trick_slug = ? AND modifier_slug = ? AND apply_order = ?',
  ).get(trickSlug, modifierSlug, applyOrder) as { apply_order: number } | undefined;
}

function proseRow(slug: string) {
  return db.prepare(
    `SELECT description, short_description, execution_summary, learning_notes,
            prerequisite_notes, pronunciation, operational_notation_source
     FROM freestyle_tricks WHERE slug = ?`,
  ).get(slug) as {
    description: string | null; short_description: string | null;
    execution_summary: string | null; learning_notes: string | null;
    prerequisite_notes: string | null; pronunciation: string | null;
    operational_notation_source: string | null;
  };
}

describe('GET /admin/freestyle/tricks/:slug/edit — admin gate', () => {
  it('renders 200 for an admin on a real canonical slug', async () => {
    const res = await get('/admin/freestyle/tricks/blurry_whirl/edit', admin());
    expect(res.status).toBe(200);
  });

  // A label points at its field by id; one whose target is missing is inert for
  // a pointer and silent for a screen reader. Every label on the editor must
  // name a field that is on the page.
  it('ties every label on the editor to a field on the page', async () => {
    const res = await get('/admin/freestyle/tricks/blurry_whirl/edit', admin());
    const targets = [...res.text.matchAll(/<label[^>]*\bfor="([^"]+)"/g)].map(m => m[1]);
    expect(targets.length).toBeGreaterThan(10);
    const missing = targets.filter(id => !res.text.includes(`id="${id}"`));
    expect(missing).toEqual([]);
  });

  it('redirects an unauthenticated visitor to login', async () => {
    const res = await get('/admin/freestyle/tricks/blurry_whirl/edit');
    expect(res.status).toBe(302);
  });

  it('returns 403 for a non-admin member', async () => {
    const res = await get('/admin/freestyle/tricks/blurry_whirl/edit', cookieFor(MEMBER_ID, 'member'));
    expect(res.status).toBe(403);
  });

  it('returns 404 for an unknown slug', async () => {
    const res = await get('/admin/freestyle/tricks/nope_missing/edit', admin());
    expect(res.status).toBe(404);
  });

  it('loads an inactive, pending trick the public dictionary would hide', async () => {
    const res = await get('/admin/freestyle/tricks/held_pending/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Held Pending');
    expect(res.text).toContain('No aliases.');
  });
});

describe('GET /admin/freestyle/tricks/:slug/edit — field display', () => {
  it('displays the scalar trick fields', async () => {
    const res = await get('/admin/freestyle/tricks/blurry_whirl/edit', admin());
    expect(res.text).toContain('Blurry Whirl');                    // canonical name
    expect(res.text).toContain('value="5"');                       // ADD
    expect(res.text).toContain('move_marker');                     // movement notation
    expect(res.text).toContain('exec_marker');                     // execution notation
    expect(res.text).toContain('value="whirl"');                   // family / base trick
    expect(res.text).toContain('value="compound" selected');       // category select
    expect(res.text).toContain('value="expert_reviewed" selected'); // review-status select
    expect(res.text).toContain('checked');                         // active checkbox
  });

  it('displays attached aliases, sources, and modifier links', async () => {
    const res = await get('/admin/freestyle/tricks/blurry_whirl/edit', admin());
    expect(res.text).toContain('BW');            // alias text
    expect(res.text).toContain('>bw<');          // alias slug in a <code>
    expect(res.text).toContain('Footbag.org');   // source label
    expect(res.text).toContain('(+2, order 1)'); // modifier link bonus + order
  });
});

describe('POST /admin/freestyle/tricks/:slug/edit — write gate', () => {
  it('redirects an unauthenticated visitor to login and writes nothing', async () => {
    const before = trickRow('save_guard');
    const res = await post('/admin/freestyle/tricks/save_guard/edit', undefined, validBody({ canonicalName: 'Hijacked' }));
    expect(res.status).toBe(302);
    expect(trickRow('save_guard').canonical_name).toBe(before.canonical_name);
    expect(auditRows('save_guard')).toHaveLength(0);
  });

  it('returns 403 for a non-admin member and writes nothing', async () => {
    const before = trickRow('save_guard');
    const res = await post('/admin/freestyle/tricks/save_guard/edit', cookieFor(MEMBER_ID, 'member'), validBody({ canonicalName: 'Hijacked' }));
    expect(res.status).toBe(403);
    expect(trickRow('save_guard').canonical_name).toBe(before.canonical_name);
    expect(auditRows('save_guard')).toHaveLength(0);
  });

  it('returns 404 for an unknown slug', async () => {
    const res = await post('/admin/freestyle/tricks/nope_missing/edit', admin(), validBody());
    expect(res.status).toBe(404);
  });
});

describe('POST /admin/freestyle/tricks/:slug/edit — validation', () => {
  it('rejects an empty canonical name with 422 and writes nothing', async () => {
    const before = trickRow('save_guard');
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(), validBody({ canonicalName: '   ' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Official name is required.');
    expect(trickRow('save_guard').canonical_name).toBe(before.canonical_name);
    expect(auditRows('save_guard')).toHaveLength(0);
  });

  it('rejects a non-numeric ADD with 422', async () => {
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(), validBody({ canonicalName: 'Save Guard', adds: 'lots' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('ADD must be');
  });

  it('rejects a category outside the existing values with 422 and preserves submitted values', async () => {
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(), validBody({ canonicalName: 'Attempted Name', category: 'nonexistent' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Category must be');
    expect(res.text).toContain('Attempted Name'); // submitted value survives the re-render
    expect(trickRow('save_guard').canonical_name).toBe('Guard Row');
  });

  it('rejects a review status outside the admin set with 422', async () => {
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(), validBody({ canonicalName: 'Save Guard', reviewStatus: 'scraped' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Review status must be');
    expect(auditRows('save_guard')).toHaveLength(0);
  });

  // Defect caught: a base trick that names no dictionary row is stored, and the
  // trick's family and its page's educational links are read from a row that
  // does not exist.
  it('refuses a base trick that is not in the dictionary and writes nothing', async () => {
    const before = db.prepare('SELECT base_trick, updated_at FROM freestyle_tricks WHERE slug = ?').get('save_guard');
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(),
      validBody({ canonicalName: 'Guard Row', baseTrick: 'no_such_trick' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('&quot;no_such_trick&quot; is not a trick in the dictionary.');
    expect(db.prepare('SELECT base_trick, updated_at FROM freestyle_tricks WHERE slug = ?').get('save_guard')).toEqual(before);
    expect(auditRows('save_guard')).toHaveLength(0);
  });
});

describe("POST /admin/freestyle/tricks/:slug/edit — a modifier's own ADD", () => {
  const modBody = (overrides: Record<string, string>) => validBody({
    canonicalName: 'mod row', category: 'modifier', movementNotation: '', executionNotation: '',
    ...overrides,
  });

  // Defect caught: the editor rewrites a modifier's ADD, putting the dictionary
  // row out of step with the operator reference that is its single authority.
  it('refuses a change to a modifier row\'s ADD and writes nothing', async () => {
    const before = db.prepare('SELECT adds, updated_at FROM freestyle_tricks WHERE slug = ?').get('mod_row');
    const res = await post('/admin/freestyle/tricks/mod_row/edit', admin(), modBody({ adds: '4' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('ADD is not changed here');
    expect(db.prepare('SELECT adds, updated_at FROM freestyle_tricks WHERE slug = ?').get('mod_row')).toEqual(before);
    expect(auditRows('mod_row')).toHaveLength(0);
  });

  // Defect caught: the guard over-reaches and locks a modifier row out of every
  // edit, not only edits to its ADD.
  it('still saves a modifier row whose ADD is unchanged while another field is edited', async () => {
    const res = await post('/admin/freestyle/tricks/mod_row/edit', admin(),
      modBody({ adds: '3', pronunciation: 'mod-row' }));
    expect(res.status).toBe(303);
    expect(trickRow('mod_row').adds).toBe('3');
    expect(proseRow('mod_row').pronunciation).toBe('mod-row');
  });
});

describe('POST /admin/freestyle/tricks/:slug/edit — typed text is cleaned before it is stored', () => {
  // Defect caught: markup a curator pasted is stored and served to every reader of
  // the trick page, and notation syntax is mistaken for markup and destroyed.
  it('stores prose without markup while a notation keeps its angle and square brackets', async () => {
    const res = await post('/admin/freestyle/tricks/clean_save/edit', admin(), validBody({
      canonicalName: 'clean save',
      adds: '',
      description: '<script>bad()</script><b>Bold</b>   words',
      movementNotation: '<DEX> [SPIN] > CLIP',
    }));
    expect(res.status).toBe(303);
    const row = db.prepare('SELECT description, notation FROM freestyle_tricks WHERE slug = ?')
      .get('clean_save') as { description: string; notation: string };
    expect(row.description).toBe('bad()Bold words');
    expect(row.notation).toBe('<DEX> [SPIN] > CLIP');
  });

  // Defect caught: a name made only of markup passes the required check and the
  // row is saved with a blank display name.
  it('refuses a canonical name that is only markup, and writes nothing', async () => {
    const before = trickRow('save_guard');
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(),
      validBody({ canonicalName: '<b></b>' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Official name is required.');
    expect(trickRow('save_guard')).toEqual(before);
    expect(auditRows('save_guard')).toHaveLength(0);
  });

  // Defect caught: a value stored before cleaning existed reads as edited on every
  // save, so the audit trail claims changes the curator never made.
  it('does not report a stored value sent back as the form showed it, however untidy', async () => {
    const res = await post('/admin/freestyle/tricks/clean_legacy/edit', admin(), validBody({
      canonicalName: 'clean legacy',
      description: 'Stored   before   cleaning.',
      pronunciation: 'clean-legacy',
    }));
    expect(res.status).toBe(303);
    const changed = (JSON.parse(auditRows('clean_legacy')[0].metadata_json) as { changedFields: string[] }).changedFields;
    expect(changed).toContain('pronunciation');
    expect(changed).not.toContain('description');
  });
});

describe('POST /admin/freestyle/tricks/:slug/edit — scoring-bracket parity', () => {
  it('rejects a numeric ADD that disagrees with the scoring-bracket count and writes nothing', async () => {
    // Execution notation has two scoring brackets but ADD says four.
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(),
      validBody({ canonicalName: 'Attempted Name', adds: '4', executionNotation: 'OP IN [DEX] > OP TOE [DEL]' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('scoring');
    expect(res.text).toContain('Attempted Name');        // submitted value survives
    expect(trickRow('save_guard').canonical_name).toBe('Guard Row');
    expect(auditRows('save_guard')).toHaveLength(0);
  });

  it('saves when the ADD is numeric but the execution notation has no scoring brackets', async () => {
    const res = await post('/admin/freestyle/tricks/save_skip/edit', admin(),
      validBody({ canonicalName: 'Save Skip', adds: '2', executionNotation: '' }));
    expect(res.status).toBe(303);
    expect(trickRow('save_skip').adds).toBe('2');
  });

  it('saves when the execution notation has scoring brackets but the ADD is non-numeric', async () => {
    const res = await post('/admin/freestyle/tricks/save_skip/edit', admin(),
      validBody({ canonicalName: 'Save Skip', adds: '', executionNotation: 'OP IN [DEX] [DEL]' }));
    expect(res.status).toBe(303);
    expect(trickRow('save_skip').adds).toBeNull();
  });
});

// A trick's display name is the readable form of its slug, and the slug is the
// primary key every identifier surface derives from, so the name follows it. The
// content pipeline enforces this as a hard gate; the save enforces the same rule
// so a curator cannot store a name the next pipeline run would reject.
//
// The carve-out matters as much as the rule. A row whose stored name predates the
// one-time normalization stays editable in its other fields, because refusing it
// would strand exactly the rows most in need of correction behind a complaint
// about a field the curator never touched.
describe('POST /admin/freestyle/tricks/:slug/edit — the display name folds back to the slug', () => {
  it('accepts a renamed row whose new name folds back to the slug', async () => {
    const res = await post('/admin/freestyle/tricks/naming_ok/edit', admin(),
      validBody({ canonicalName: 'Naming Ok' }));
    expect(res.status).toBe(303);
    expect(trickRow('naming_ok').canonical_name).toBe('Naming Ok');
  });

  it('refuses a rename that would not fold back, and writes nothing', async () => {
    const before = trickRow('save_guard');
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(),
      validBody({ canonicalName: 'Something Else Entirely' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('does not fold back to the slug');
    expect(trickRow('save_guard').canonical_name).toBe(before.canonical_name);
    expect(auditRows('save_guard')).toHaveLength(0);
  });

  it('refuses a name carrying an underscore, naming the plainer fault', async () => {
    // A curator pasting the slug into the name is the common mistake, and it
    // deserves its own message rather than the folding one.
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(),
      validBody({ canonicalName: 'save_guard' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('carries an underscore');
  });

  it('refuses a hyphen used as a separator', async () => {
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(),
      validBody({ canonicalName: 'save-guard' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('hyphen used as a separator');
  });

  it('allows a genuine compound adjective to keep its hyphen', async () => {
    // The display keeps the hyphen and the slug folds it to an underscore, so
    // the approved tokens are removed before the separator test. Seeded without
    // the hyphen, so adding it is a real change and the token is exercised.
    expect(trickRow('cross_body_host').canonical_name).toBe('cross body host');
    const res = await post('/admin/freestyle/tricks/cross_body_host/edit', admin(),
      validBody({ canonicalName: 'cross-body host' }));
    expect(res.status).toBe(303);
    expect(trickRow('cross_body_host').canonical_name).toBe('cross-body host');
  });

  it('allows a curator-approved name that deliberately does not fold back', async () => {
    // The reverse-whirl family keeps a stable abbreviated slug while the display
    // spells the word out. Without the exception list this is the rejection case
    // above; with it, it is a recorded ruling.
    // Seeded as "rev whirl", which folds. Saving the spelled-out form is a
    // real change, so the check runs and only the curated exception lets it pass.
    expect(trickRow('rev_whirl').canonical_name).toBe('rev whirl');
    const res = await post('/admin/freestyle/tricks/rev_whirl/edit', admin(),
      validBody({ canonicalName: 'reverse whirl' }));
    expect(res.status).toBe(303);
    expect(trickRow('rev_whirl').canonical_name).toBe('reverse whirl');
  });

  it('leaves a legacy row editable in its other fields while its name is untouched', async () => {
    // The carve-out. This row's stored name does not fold back to its slug and
    // never will; a curator fixing its category must not be asked to rename it.
    const before = trickRow('legacy_naming');
    const res = await post('/admin/freestyle/tricks/legacy_naming/edit', admin(),
      validBody({ canonicalName: before.canonical_name, category: 'dex' }));
    expect(res.status).toBe(303);
    expect(trickRow('legacy_naming').category).toBe('dex');
    expect(trickRow('legacy_naming').canonical_name).toBe(before.canonical_name);
  });

  it('judges that same legacy row the moment its name is the thing being changed', async () => {
    const res = await post('/admin/freestyle/tricks/legacy_naming/edit', admin(),
      validBody({ canonicalName: 'Another Unfolding Name' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('does not fold back to the slug');
  });
});

describe('POST /admin/freestyle/tricks/:slug/edit — successful save', () => {
  it('persists the scalar change, writes one audit row, stamps updated_at, and redirects with a saved indicator', async () => {
    const res = await post('/admin/freestyle/tricks/save_ok/edit', admin(), validBody({ canonicalName: 'Save Ok', reviewStatus: 'curated' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/save_ok/edit');

    const row = trickRow('save_ok');
    expect(row.canonical_name).toBe('Save Ok');
    expect(row.review_status).toBe('curated');       // also changed from expert_reviewed
    expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const audits = auditRows('save_ok');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('canonical_name');
    expect(audits[0].metadata_json).toContain('review_status');
  });

  it('shows the saved banner and the new value on the follow-up GET, and only with the save cookie', async () => {
    const save = await post('/admin/freestyle/tricks/save_ok/edit', admin(), validBody({ canonicalName: 'Save Ok', movementNotation: 'CLIP > OP IN [DEX] second_marker' }));
    expect(save.status).toBe(303);
    const res = await get(save.headers.location as string, `${admin()}; ${flashCookieOf(save)}`);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="form-success-banner" role="status">Saved\./);
    expect(res.text).toContain('Save Ok');
    expect(res.text).toContain('second_marker');

    const bare = await get('/admin/freestyle/tricks/save_ok/edit?saved=1', admin());
    expect(bare.status).toBe(200);
    expect(bare.text).not.toContain('form-success-banner');

    // Opening a different trick with the cookie still set claims nothing there.
    const other = await get('/admin/freestyle/tricks/blurry_whirl/edit', `${admin()}; ${flashCookieOf(save)}`);
    expect(other.status).toBe(200);
    expect(other.text).not.toContain('form-success-banner');
  });
});

describe('POST/GET /admin/freestyle/tricks/:slug/edit — editorial prose fields', () => {
  it('displays all seven prose fields for editing', async () => {
    const res = await get('/admin/freestyle/tricks/prose_host/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Seed description text.');
    expect(res.text).toContain('Seed short desc.');
    expect(res.text).toContain('Seed execution summary.');
    expect(res.text).toContain('Seed learning notes.');
    expect(res.text).toContain('Seed prereq notes.');
    expect(res.text).toContain('value="proas-host"');   // pronunciation input
    expect(res.text).toContain('Seed source note.');     // execution-notation source
  });

  it('persists all seven prose fields and records them in the audit metadata', async () => {
    const res = await post('/admin/freestyle/tricks/prose_save/edit', admin(), validBody({
      canonicalName: 'Prose Save',
      description: 'New description.',
      shortDescription: 'New short.',
      executionSummary: 'New exec summary.',
      learningNotes: 'New learning.',
      prerequisiteNotes: 'New prereq.',
      pronunciation: 'new-pron',
      operationalNotationSource: 'New source.',
    }));
    expect(res.status).toBe(303);

    const row = proseRow('prose_save');
    expect(row.description).toBe('New description.');
    expect(row.short_description).toBe('New short.');
    expect(row.execution_summary).toBe('New exec summary.');
    expect(row.learning_notes).toBe('New learning.');
    expect(row.prerequisite_notes).toBe('New prereq.');
    expect(row.pronunciation).toBe('new-pron');
    expect(row.operational_notation_source).toBe('New source.');

    const audits = auditRows('prose_save');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('description');
    expect(audits[0].metadata_json).toContain('operational_notation_source');
  });

  it('clears a prose field to null when submitted empty', async () => {
    const res = await post('/admin/freestyle/tricks/prose_clear/edit', admin(),
      validBody({ canonicalName: 'Prose Clear', description: '' }));
    expect(res.status).toBe(303);
    expect(proseRow('prose_clear').description).toBeNull();
  });

  it('rejects an oversized prose field with 422 and writes nothing', async () => {
    const before = proseRow('save_guard');
    const huge = 'x'.repeat(4001);
    const res = await post('/admin/freestyle/tricks/save_guard/edit', admin(),
      validBody({ canonicalName: 'Attempted Name', description: huge }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Description must be');
    expect(proseRow('save_guard').description).toBe(before.description);
    expect(auditRows('save_guard')).toHaveLength(0);
  });
});

describe('POST/GET /admin/freestyle/tricks/:slug/edit — curator page and browse facts', () => {
  function factsRow(slug: string) {
    return db.prepare(
      `SELECT about_derivatives, about_naming_note, reverse_pair_base, family_override,
              trick_kind, review_aspect, terminal_cohort, terminal_cohort_position
       FROM freestyle_tricks WHERE slug = ?`,
    ).get(slug) as Record<string, string | number | null>;
  }
  function saveBodyOf(slug: string): { slug: string; fields: Record<string, unknown> } {
    return JSON.parse(fs.readFileSync(path.join(process.env.CURATOR_SAVES_DIR!, 'tricks', `${slug}.json`), 'utf8'));
  }
  const FACT_COLUMNS = [
    'about_derivatives', 'about_naming_note', 'reverse_pair_base', 'family_override',
    'trick_kind', 'review_aspect', 'terminal_cohort', 'terminal_cohort_position',
  ];

  // Defect caught: a curator cannot see the stored fact, so the next save of
  // the form would silently clear it.
  it('displays every stored fact for editing, with the stored kind selected', async () => {
    const res = await get('/admin/freestyle/tricks/facts_host/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('>Seed derivatives note.</textarea>');
    expect(res.text).toContain('>Seed naming note.</textarea>');
    expect(res.text).toContain('name="reversePairBase" value="butterfly"');
    expect(res.text).toContain('name="familyOverride" value="rev_whirl"');
    expect(res.text).toContain('name="terminalCohort" value="whirl"');
    expect(res.text).toContain('name="terminalCohortPosition" value="4"');
    expect(res.text).toMatch(/<option value="operator" selected>/);
    // The stored review aspect is selected, so a save keeps the page's notice.
    expect(res.text).toMatch(/<option value="positional" selected>/);
    // A stored kind of NULL is a trick, so the select offers the empty choice.
    expect(res.text).toContain('<option value="" >');
  });

  // Defect caught: a fact saved to the database but not to the save file, or not
  // named in the audit row, so the next rebuild loses it or nobody can tell who
  // changed it.
  it('saves every fact, names each in the audit row, and writes each to the save file', async () => {
    const factsBefore = factsRow('facts_save');
    const res = await post('/admin/freestyle/tricks/facts_save/edit', admin(), validBody({
      canonicalName: 'Facts Save',
      aboutDerivatives: 'New derivatives.', aboutNamingNote: 'New naming.',
      reversePairBase: 'butterfly', familyOverride: 'rev_whirl', trickKind: 'pending-review',
      reviewAspect: 'add',
      terminalCohort: 'whirl', terminalCohortPosition: '2',
    }));
    expect(res.status).toBe(303);
    const expected = {
      about_derivatives: 'New derivatives.', about_naming_note: 'New naming.',
      reverse_pair_base: 'butterfly', family_override: 'rev_whirl', trick_kind: 'pending-review',
      review_aspect: 'add',
      terminal_cohort: 'whirl', terminal_cohort_position: 2,
    };
    expect(factsRow('facts_save')).toEqual(expected);
    const audits = auditRows('facts_save');
    expect(audits).toHaveLength(1);
    const changed = JSON.parse(audits[0]!.metadata_json).changedFields as string[];
    for (const column of FACT_COLUMNS) expect(changed, column).toContain(column);
    const values = JSON.parse(audits[0]!.metadata_json).changes as Record<string, unknown>;
    const stored = factsBefore as Record<string, unknown>;
    for (const [column, after] of Object.entries(expected)) {
      expect(values[column], column).toEqual({ before: stored[column], after });
    }
    expect(saveBodyOf('facts_save').fields).toMatchObject(expected);
  });

  // Defect caught: an emptied field leaving the old fact on the page, or a clear
  // lost at the next rebuild because the save file does not record it.
  it('clears every fact to null when submitted empty, and records the clears', async () => {
    const held = factsRow('facts_host') as Record<string, unknown>;
    const res = await post('/admin/freestyle/tricks/facts_host/edit', admin(), validBody({
      canonicalName: 'Facts Host',
      aboutDerivatives: '', aboutNamingNote: '', reversePairBase: '', familyOverride: '',
      trickKind: '', reviewAspect: '', terminalCohort: '', terminalCohortPosition: '',
    }));
    expect(res.status).toBe(303);
    const cleared = Object.fromEntries(FACT_COLUMNS.map((c) => [c, null]));
    expect(factsRow('facts_host')).toEqual(cleared);
    const values = JSON.parse(auditRows('facts_host')[0]!.metadata_json).changes as Record<string, unknown>;
    for (const column of FACT_COLUMNS) expect(values[column], column).toEqual({ before: held[column], after: null });
    expect(saveBodyOf('facts_host').fields).toMatchObject(cleared);
  });

  // Each case: a save the page would then render wrongly, a link to no page, a
  // family the browse does not show, or a list position with no list.
  it.each([
    ['a reverse-pair base that is not a trick', { reversePairBase: 'zz_no_such_trick' }, 'zz_no_such_trick'],
    ['a terminal that is not a trick', { terminalCohort: 'zz_no_such_trick', terminalCohortPosition: '1' }, 'zz_no_such_trick'],
    ['a position with no terminal', { terminalCohortPosition: '3' }, 'value="3"'],
    ['a terminal with no position', { terminalCohort: 'whirl' }, 'name="terminalCohort" value="whirl"'],
    ['a position below 1', { terminalCohort: 'whirl', terminalCohortPosition: '0' }, 'value="0"'],
    ['a family that is not on the public family list', { familyOverride: 'zz_no_such_family' }, 'zz_no_such_family'],
    ['a kind outside the set', { trickKind: 'zz_kind' }, 'name="trickKind"'],
    ['a review aspect outside the set', { reviewAspect: 'zz_aspect' }, 'name="reviewAspect"'],
  ])('refuses %s with 422, keeps the submitted value, and writes nothing', async (_label, change, kept) => {
    const res = await post('/admin/freestyle/tricks/facts_guard/edit', admin(),
      validBody({ canonicalName: 'Facts Guard', familyOverride: 'rev_whirl', ...change }));
    expect(res.status).toBe(422);
    expect(res.text).toContain(kept);
    expect(factsRow('facts_guard').family_override).toBe('rev_whirl');
    expect(auditRows('facts_guard')).toHaveLength(0);
  });

  // Defect caught: a refused form that offers no way forward, so the curator
  // cannot correct the one field and save.
  it('accepts the refused form once the one field is corrected', async () => {
    const refused = await post('/admin/freestyle/tricks/facts_guard/edit', admin(),
      validBody({ canonicalName: 'Facts Guard', familyOverride: 'zz_no_such_family' }));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('<select id="trick-trickKind" name="trickKind"');
    const res = await post('/admin/freestyle/tricks/facts_guard/edit', admin(),
      validBody({ canonicalName: 'Facts Guard', familyOverride: 'whirl' }));
    expect(res.status).toBe(303);
    expect(factsRow('facts_guard').family_override).toBe('whirl');
  });
});

describe('POST/GET /admin/freestyle/tricks/:slug/edit — formula and notation subtitles', () => {
  function formulaRow(slug: string) {
    return db.prepare(
      `SELECT add_derivation, formula_operator, expanded_notation,
              movement_notation_subtitle, execution_notation_subtitle
       FROM freestyle_tricks WHERE slug = ?`,
    ).get(slug) as Record<string, string | null>;
  }
  function saveBodyOf(slug: string): { slug: string; fields: Record<string, unknown> } {
    return JSON.parse(fs.readFileSync(path.join(process.env.CURATOR_SAVES_DIR!, 'tricks', `${slug}.json`), 'utf8'));
  }
  const FORMULA_COLUMNS = [
    'add_derivation', 'formula_operator', 'expanded_notation',
    'movement_notation_subtitle', 'execution_notation_subtitle',
  ];

  // Defect caught: a curator cannot see the stored formula or subtitle, so the
  // next save of the form would silently clear it.
  it('displays every stored field for editing', async () => {
    const res = await get('/admin/freestyle/tricks/formula_host/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="addDerivation" value="seedmod(+1) + whirl(1)"');
    expect(res.text).toContain('name="formulaOperator" value="seedmod"');
    expect(res.text).toContain('name="expandedNotation" value="SET &gt; SEED [DEX] &gt; OP CLIP [XBD] [DEL]"');
    expect(res.text).toContain('name="movementNotationSubtitle" value="Seed movement line."');
    expect(res.text).toContain('name="executionNotationSubtitle" value="Seed execution line."');
  });

  // Defect caught: a field saved to the database but not to the save file, or
  // not named in the audit row, so the next rebuild loses it or nobody can tell
  // who changed it.
  it('saves every field, names each in the audit row, and writes each to the save file', async () => {
    const res = await post('/admin/freestyle/tricks/formula_save/edit', admin(), validBody({
      canonicalName: 'Formula Save',
      addDerivation: 'newmod(+1) + whirl(1)', formulaOperator: 'newmod + othermod',
      expandedNotation: 'SET > NEW [DEX] > OP CLIP [XBD] [DEL]',
      movementNotationSubtitle: 'New movement line.', executionNotationSubtitle: 'New execution line.',
    }));
    expect(res.status).toBe(303);
    const expected = {
      add_derivation: 'newmod(+1) + whirl(1)', formula_operator: 'newmod + othermod',
      expanded_notation: 'SET > NEW [DEX] > OP CLIP [XBD] [DEL]',
      movement_notation_subtitle: 'New movement line.', execution_notation_subtitle: 'New execution line.',
    };
    expect(formulaRow('formula_save')).toEqual(expected);
    const audits = auditRows('formula_save');
    expect(audits).toHaveLength(1);
    const changed = JSON.parse(audits[0]!.metadata_json).changedFields as string[];
    for (const column of FORMULA_COLUMNS) expect(changed, column).toContain(column);
    expect(saveBodyOf('formula_save').fields).toMatchObject(expected);
  });

  // Defect caught: an emptied field leaving the old formula on the page, or a
  // clear lost at the next rebuild because the save file does not record it.
  it('clears every field to null when submitted empty, and records the clears', async () => {
    const res = await post('/admin/freestyle/tricks/formula_host/edit', admin(), validBody({
      canonicalName: 'Formula Host',
      addDerivation: '', formulaOperator: '', expandedNotation: '',
      movementNotationSubtitle: '', executionNotationSubtitle: '',
    }));
    expect(res.status).toBe(303);
    const cleared = Object.fromEntries(FORMULA_COLUMNS.map((c) => [c, null]));
    expect(formulaRow('formula_host')).toEqual(cleared);
    expect(saveBodyOf('formula_host').fields).toMatchObject(cleared);
  });

  // Defect caught: a pasted document stored as a one-line field, swamping the
  // trick page; the boundary is the 500-character notation-line cap.
  it.each([
    ['addDerivation'], ['formulaOperator'], ['expandedNotation'],
    ['movementNotationSubtitle'], ['executionNotationSubtitle'],
  ])('refuses a %s over 500 characters with 422 and writes nothing', async (field) => {
    const accepted = await post('/admin/freestyle/tricks/formula_guard/edit', admin(),
      validBody({ canonicalName: 'Formula Guard', addDerivation: 'kept(+1) + whirl(1)', [field]: 'x'.repeat(500) }));
    expect(accepted.status).toBe(303);
    const refused = await post('/admin/freestyle/tricks/formula_guard/edit', admin(),
      validBody({ canonicalName: 'Formula Guard', addDerivation: 'kept(+1) + whirl(1)', [field]: 'y'.repeat(501) }));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('500 characters or fewer');
    expect(Object.values(formulaRow('formula_guard'))).not.toContain('y'.repeat(501));
  });
});

// The core-primitive marker and the browse sort position need an in-app write
// path because nothing else maintains them once the live database is the
// source of truth for freestyle content.
describe('POST/GET /admin/freestyle/tricks/:slug/edit — sort position, and the retired core marker', () => {
  it('displays the stored sort position for editing', async () => {
    const res = await get('/admin/freestyle/tricks/core_host/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('value="42"');           // sort position input
  });

  it('offers no core-primitive control, because nothing reads the column it set', async () => {
    // The public core set is the twelve foundation tricks held in code. The
    // column this control wrote is read nowhere, so a curator ticking it changed
    // nothing a reader saw, which is worse than the control being absent.
    for (const slug of ['core_host', 'core_set']) {
      const res = await get(`/admin/freestyle/tricks/${slug}/edit`, admin());
      expect(res.status).toBe(200);
      expect(res.text, `${slug} must not offer a core control`).not.toContain('name="isCore"');
      expect(res.text).not.toContain('Core primitive');
    }
  });

  it('sets the sort position and names it in the audit metadata', async () => {
    const res = await post('/admin/freestyle/tricks/core_set/edit', admin(),
      validBody({ canonicalName: 'Core Set', sortOrder: '17' }));
    expect(res.status).toBe(303);
    expect(coreRow('core_set').sort_order).toBe(17);

    const audits = auditRows('core_set');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('sort_order');
    expect(audits[0].metadata_json).not.toContain('is_core');
  });

  it('leaves a marked row still marked after a save, rather than zeroing it', async () => {
    // The hazard the retirement had to avoid. An unchecked box submits nothing,
    // so had the control simply been deleted from the form while the update
    // still wrote the column, the first save of any trick would have silently
    // cleared every marked row.
    const before = coreRow('core_host');
    expect(before.is_core).toBe(1);

    const res = await post('/admin/freestyle/tricks/core_host/edit', admin(),
      validBody({ canonicalName: 'Core Host', sortOrder: '42' }));
    expect(res.status).toBe(303);
    expect(coreRow('core_host').is_core).toBe(1);
  });

  it('stores zero for a cleared sort position', async () => {
    const res = await post('/admin/freestyle/tricks/core_clear/edit', admin(),
      validBody({ canonicalName: 'Core Clear', sortOrder: '' }));
    expect(res.status).toBe(303);
    expect(coreRow('core_clear').sort_order).toBe(0);
  });

  it('rejects a non-numeric sort position and persists nothing', async () => {
    const before = coreRow('core_guard');
    const res = await post('/admin/freestyle/tricks/core_guard/edit', admin(),
      validBody({ canonicalName: 'Attempted Name', sortOrder: 'first' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Sort position must be a whole number');

    const after = coreRow('core_guard');
    expect(after.sort_order).toBe(before.sort_order);
    expect(after.is_core).toBe(before.is_core);
    expect(auditRows('core_guard')).toHaveLength(0);
  });

  it('rejects a negative sort position rather than coercing it', async () => {
    const before = coreRow('core_guard');
    const res = await post('/admin/freestyle/tricks/core_guard/edit', admin(),
      validBody({ canonicalName: 'Attempted Name', sortOrder: '-3' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Sort position must be a whole number');
    expect(coreRow('core_guard').sort_order).toBe(before.sort_order);
    expect(auditRows('core_guard')).toHaveLength(0);
  });

  it('rejects a fractional sort position rather than truncating it', async () => {
    const before = coreRow('core_guard');
    const res = await post('/admin/freestyle/tricks/core_guard/edit', admin(),
      validBody({ canonicalName: 'Attempted Name', sortOrder: '2.5' }));
    expect(res.status).toBe(422);
    expect(coreRow('core_guard').sort_order).toBe(before.sort_order);
    expect(auditRows('core_guard')).toHaveLength(0);
  });
});

describe('POST /admin/freestyle/tricks/:slug/aliases — add', () => {
  it('adds an alias, derives its lowercase-underscore slug, writes one audit row, and redirects', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Side Walk', aliasType: 'common' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/alias_host/edit');

    const row = aliasRow('side_walk');
    expect(row).toBeDefined();
    expect(row!.trick_slug).toBe('alias_host');
    expect(row!.alias_text).toBe('Side Walk');
    expect(row!.alias_type).toBe('common');

    const audits = auditByAction('side_walk', 'freestyle.trick_alias.created');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('alias_host');
    expect(audits[0].metadata_json).toContain('Side Walk');

    const shown = await get('/admin/freestyle/tricks/alias_host/edit', admin());
    expect(shown.text).toContain('>side_walk<');
  });

  it('rejects an alias whose slug equals a canonical trick slug (any status) and writes nothing', async () => {
    // "Held Pending" derives to held_pending, an inactive/pending canonical slug.
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Held Pending', aliasType: 'common' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('canonical trick slug');
    expect(aliasRow('held_pending')).toBeUndefined();
    expect(auditByAction('held_pending', 'freestyle.trick_alias.created')).toHaveLength(0);
  });

  it('rejects a slug already used by another trick, distinctly from a duplicate', async () => {
    // 'bw' already aliases blurry_whirl.
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'BW', aliasType: 'common' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('another trick');
    expect(aliasRow('bw')!.trick_slug).toBe('blurry_whirl'); // unchanged
  });

  it('a curator adding the same alias twice gets the first add back, and nothing is written twice', async () => {
    // Defect caught: a double-submitted add draws a red refusal for an alias
    // the curator's own first submit just made.
    const first = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Dup Word', aliasType: 'common' });
    expect(first.status).toBe(303);
    const second = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Dup Word', aliasType: 'common' });
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(flashCookieOf(second)).toBeUndefined();
    expect(auditByAction('dup_word', 'freestyle.trick_alias.created')).toHaveLength(1); // only the first
  });

  it('an alias another curator already added reads as informational, not as a refusal', async () => {
    // Defect caught: an alias already in place from someone else's act is
    // painted red, claiming the request was refused when nothing needed doing.
    const first = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Other Hand', aliasType: 'common' });
    expect(first.status).toBe(303);
    const second = await post('/admin/freestyle/tricks/alias_host/aliases', admin2(),
      { aliasText: 'Other Hand', aliasType: 'common' });
    expect(second.status).toBe(303);
    const shown = await get(second.headers.location as string, `${admin2()}; ${flashCookieOf(second)}`);
    expect(shown.status).toBe(200);
    expect(shown.text).toMatch(/class="form-notice" role="status">&quot;other_hand&quot; is already an alias of this trick\./);
    expect(shown.text).not.toContain('form-error-banner');
    expect(auditByAction('other_hand', 'freestyle.trick_alias.created')).toHaveLength(1);
  });

  // Defect caught: markup in an alias reaches the slug, so a tagged spelling of an
  // existing alias slips past the collision check as a second, different alias.
  it('cleans alias text before deriving its slug, so a tagged spelling collides with the clean alias', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: '<i>BW</i>', aliasType: 'common' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('another trick');
    expect(aliasRow('i_bw_i')).toBeUndefined();
    expect(auditByAction('i_bw_i', 'freestyle.trick_alias.created')).toHaveLength(0);
  });

  // Defect caught: an alias is stored with markup, and the trick page serves it.
  it('stores a tagged alias as its clean text under the clean slug', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: '<em>Tag</em>   Walk', aliasType: 'common', provenanceNote: '<b>Seen</b> in a clip' });
    expect(res.status).toBe(303);
    expect(aliasRow('tag_walk')).toMatchObject({ alias_text: 'Tag Walk', provenance_note: 'Seen in a clip' });
  });

  it('rejects empty alias text with 422 and preserves nothing', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: '   ', aliasType: 'common' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Alias text is required.');
  });

  it('rejects an unrecognized alias type with 422 and preserves the submitted text', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Keep This Text', aliasType: 'bogus' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Keep This Text'); // submitted value survives the re-render
    expect(aliasRow('keep_this_text')).toBeUndefined();
  });

  it('returns 404 adding to an unknown trick', async () => {
    const res = await post('/admin/freestyle/tricks/nope_missing/aliases', admin(),
      { aliasText: 'Whatever', aliasType: 'common' });
    expect(res.status).toBe(404);
  });

  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, writing nothing', async () => {
    const member = await post('/admin/freestyle/tricks/alias_host/aliases', cookieFor(MEMBER_ID, 'member'),
      { aliasText: 'Blocked A', aliasType: 'common' });
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/tricks/alias_host/aliases', undefined,
      { aliasText: 'Blocked B', aliasType: 'common' });
    expect(anon.status).toBe(302);
    expect(aliasRow('blocked_a')).toBeUndefined();
    expect(aliasRow('blocked_b')).toBeUndefined();
  });
});

describe('POST /admin/freestyle/tricks/:slug/aliases — the class decides the display state', () => {
  it('adds a nickname displayed and any other class search-only', async () => {
    const nickname = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Nick Name', aliasType: 'common' });
    expect(nickname.status).toBe(303);
    expect(aliasRow('nick_name')!.alias_display).toBe(1);

    const abbreviation = await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Abbrev Form', aliasType: 'technical' });
    expect(abbreviation.status).toBe(303);
    expect(aliasRow('abbrev_form')!.alias_display).toBe(0);
  });

  it('offers the whole stored class vocabulary, not a narrower list', async () => {
    const res = await get('/admin/freestyle/tricks/alias_host/edit', admin());
    for (const type of ['common', 'historical', 'technical', 'structural',
      'positional', 'typo', 'suppressed', 'ambiguous']) {
      expect(res.text).toContain(`value="${type}"`);
    }
  });
});

describe('POST /admin/freestyle/tricks/:slug/aliases/:aliasSlug — reclassify', () => {
  it('sets the class and hides the alias, writes one audit row carrying the previous values, and redirects', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/retype_me', admin(),
      { aliasType: 'technical' });   // no aliasDisplay: an unchecked box submits nothing
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/alias_host/edit');

    const row = aliasRow('retype_me')!;
    expect(row.alias_type).toBe('technical');
    expect(row.alias_display).toBe(0);

    const audits = auditByAction('retype_me', 'freestyle.trick_alias.updated');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('"previousAliasType":"common"');
    expect(audits[0].metadata_json).toContain('"previousAliasDisplay":1');
  });

  it('displays a non-nickname class when a curator sets it deliberately and says why', async () => {
    // Publishing a class the default would hide is allowed, and now has to carry
    // the judgement the class cannot record. The reason is stored on the row, so
    // a later reader finds the exception explained rather than bare.
    const reason = 'the page is poorer without the old name readers still search for';
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical', aliasDisplay: 'on', divergenceReason: reason });
    expect(res.status).toBe(303);

    const row = aliasRow('hidden_oldname')!;
    expect(row.alias_type).toBe('historical');
    expect(row.alias_display).toBe(1);
    expect(row.display_reason).toBe(reason);
  });

  // An alias whose publication state follows its class needs no defending. One
  // set against it records a judgement the class cannot hold, and after cutover
  // this surface is the only writer, so an unexplained exception here would be
  // indistinguishable from a mistake for good.
  it('refuses to publish against the class with no reason, and writes nothing', async () => {
    // Put the row back to what its class implies first, which clears any reason
    // an earlier case left standing. Without this the fallback to the standing
    // reason would carry the save, and the test would depend on file order.
    await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical' });

    const before = aliasRow('hidden_oldname')!;
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical', aliasDisplay: 'on' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('needs a reason');

    const after = aliasRow('hidden_oldname')!;
    expect(after.alias_display).toBe(before.alias_display);
    expect(after.alias_type).toBe(before.alias_type);
  });

  it('refuses to hold back a nickname with no reason, the other direction of the same rule', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/retype_me', admin(),
      { aliasType: 'common' });   // nickname class, unchecked box: hidden against the default
    expect(res.status).toBe(422);
    expect(res.text).toContain('needs a reason');
  });

  it('rejects a reason too short to carry a judgement', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical', aliasDisplay: 'on', divergenceReason: 'because' });
    expect(res.status).toBe(422);
  });

  // Defect caught: markup pads a reason past the minimum length, so an exception
  // is stored with an explanation too short to carry a judgement.
  it('judges the reason by its cleaned text, so markup cannot pad it past the minimum', async () => {
    const before = aliasRow('hidden_oldname');
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical', aliasDisplay: 'on', divergenceReason: '<strong>because</strong>' });
    expect(res.status).toBe(422);
    expect(aliasRow('hidden_oldname')).toEqual(before);
  });

  it('needs no reason when the publication state follows the class', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/retype_me', admin(),
      { aliasType: 'technical' });
    expect(res.status).toBe(303);
    expect(aliasRow('retype_me')!.display_reason).toBeNull();
  });

  it('surfaces a standing reason on the edit page so a curator sees it before changing it', async () => {
    const reason = 'held back as a name a reader can reconstruct from the canonical one';
    await post('/admin/freestyle/tricks/alias_host/aliases/abbrev_form', admin(),
      { aliasType: 'common', divergenceReason: reason });
    const res = await get('/admin/freestyle/tricks/alias_host/edit', admin());
    expect(res.text).toContain(reason);
    expect(res.text).toContain('required');
  });

  it('keeps a standing reason when an unrelated edit leaves the field empty', async () => {
    // The field is not a re-confirmation. An edit that does not touch it must not
    // erase the explanation that is still true.
    const reason = 'the page needs the reading that names this trick beside it';
    await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical', aliasDisplay: 'on', divergenceReason: reason });
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical', aliasDisplay: 'on' });
    expect(res.status).toBe(303);
    expect(aliasRow('hidden_oldname')!.display_reason).toBe(reason);
  });

  it('clears the reason when the exception it explained is withdrawn', async () => {
    // A stale explanation outliving its exception is worse than none: it would
    // describe a state the row no longer holds.
    await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical', aliasDisplay: 'on', divergenceReason: 'published on purpose for now' });
    await post('/admin/freestyle/tricks/alias_host/aliases/hidden_oldname', admin(),
      { aliasType: 'historical' });   // back to what the class implies
    expect(aliasRow('hidden_oldname')!.display_reason).toBeNull();
  });

  it('rejects an unrecognized class with 422 and writes nothing', async () => {
    const before = aliasRow('rm_me')!;
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/rm_me', admin(),
      { aliasType: 'nickname', aliasDisplay: 'on' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Choose an alias type.');

    const after = aliasRow('rm_me')!;
    expect(after.alias_type).toBe(before.alias_type);
    expect(after.alias_display).toBe(before.alias_display);
    expect(auditByAction('rm_me', 'freestyle.trick_alias.updated')).toHaveLength(0);
  });

  it('returns 404 reclassifying an alias that belongs to a different trick, leaving it intact', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/bw', admin(),
      { aliasType: 'typo' });
    expect(res.status).toBe(404);
    expect(aliasRow('bw')!.alias_type).not.toBe('typo');
  });

  it('returns 404 reclassifying an unknown alias', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/no_such_alias', admin(),
      { aliasType: 'common' });
    expect(res.status).toBe(404);
  });

  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, changing nothing', async () => {
    const before = aliasRow('bw')!;
    const member = await post('/admin/freestyle/tricks/blurry_whirl/aliases/bw', cookieFor(MEMBER_ID, 'member'),
      { aliasType: 'typo' });
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/tricks/blurry_whirl/aliases/bw', undefined,
      { aliasType: 'typo' });
    expect(anon.status).toBe(302);

    const after = aliasRow('bw')!;
    expect(after.alias_type).toBe(before.alias_type);
    expect(after.alias_display).toBe(before.alias_display);
  });
});

describe('POST /admin/freestyle/tricks/:slug/aliases/:aliasSlug/delete — remove', () => {
  it('removes an alias scoped to its trick, writes one audit row, and redirects; the same admin repeating it reports the same success', async () => {
    // Defect caught: a re-posted removal shows "No alias" for an alias this admin just removed.
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/rm_me/delete', admin(), {});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/alias_host/edit');
    expect(aliasRow('rm_me')).toBeUndefined();

    const audits = auditByAction('rm_me', 'freestyle.trick_alias.deleted');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('Remove Me'); // captured text for recovery
    expect(audits[0].metadata_json).toContain('alias_host');

    const repeat = await post('/admin/freestyle/tricks/alias_host/aliases/rm_me/delete', admin(), {});
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe(res.headers.location);
    expect(auditByAction('rm_me', 'freestyle.trick_alias.deleted')).toHaveLength(1);
  });

  it("another admin re-posting a removal this admin made gets 404, and nothing is written", async () => {
    // Defect caught: a second admin is told they removed an alias they did not.
    const path = '/admin/freestyle/tricks/alias_host/aliases/rm_other/delete';
    expect((await post(path, admin(), {})).status).toBe(303);
    expect((await post(path, admin2(), {})).status).toBe(404);
    expect(auditByAction('rm_other', 'freestyle.trick_alias.deleted')).toHaveLength(1);
  });

  it("a removal of an alias this admin took off a different trick gets 404, not this trick's success", async () => {
    // Defect caught: the alias slug alone is taken as proof, so a request naming
    // the wrong trick is told the removal succeeded.
    expect((await post('/admin/freestyle/tricks/alias_host/aliases/rm_moved/delete', admin(), {})).status).toBe(303);
    expect((await post('/admin/freestyle/tricks/blurry_whirl/aliases/rm_moved/delete', admin(), {})).status).toBe(404);
  });

  it('returns 404 removing an alias that belongs to a different trick, leaving it intact', async () => {
    // 'bw' belongs to blurry_whirl, not alias_host.
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/bw/delete', admin(), {});
    expect(res.status).toBe(404);
    expect(aliasRow('bw')).toBeDefined();
  });

  it('returns 404 removing an unknown alias', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/no_such_alias/delete', admin(), {});
    expect(res.status).toBe(404);
  });

  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, deleting nothing', async () => {
    const member = await post('/admin/freestyle/tricks/blurry_whirl/aliases/bw/delete', cookieFor(MEMBER_ID, 'member'), {});
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/tricks/blurry_whirl/aliases/bw/delete', undefined, {});
    expect(anon.status).toBe(302);
    expect(aliasRow('bw')).toBeDefined(); // still there
  });
});

describe('alias provenance, judgement and ownership are three separate facts', () => {
  it('keeps provenance when only the publication judgement changes', async () => {
    // Defect caught: the reason and the provenance sharing one column, so
    // agreeing with the class clears the reason and takes the provenance with
    // it. After cutover no loader would put it back.
    const before = aliasRow('provenanced')!;
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/provenanced', admin(),
      { aliasType: 'technical' });
    expect(res.status).toBe(303);

    const after = aliasRow('provenanced')!;
    expect(after.alias_type).toBe('technical');
    expect(after.source_id).toBe(before.source_id);
    expect(after.provenance_note).toBe(before.provenance_note);
  });

  it('keeps provenance when a request does not carry the provenance fields', async () => {
    // A form that never asked about provenance must not be read as clearing it.
    await post('/admin/freestyle/tricks/alias_host/aliases/provenanced', admin(),
      { aliasType: 'common', aliasDisplay: 'on' });
    const row = aliasRow('provenanced')!;
    expect(row.source_id).toBe('src_a');
    expect(row.provenance_note).toBe('PROV abbreviation of provenanced');
  });

  it('stores the divergence reason apart from the provenance note', async () => {
    const reason = 'this reading names the trick and readers look for it';
    await post('/admin/freestyle/tricks/alias_host/aliases/provenanced', admin(),
      { aliasType: 'historical', aliasDisplay: 'on', divergenceReason: reason });
    const row = aliasRow('provenanced')!;
    expect(row.display_reason).toBe(reason);
    expect(row.provenance_note).toBe('PROV abbreviation of provenanced');
  });

  it('lets a curator edit provenance without touching the judgement', async () => {
    await post('/admin/freestyle/tricks/alias_host/aliases/provenanced', admin(), {
      aliasType: 'common', aliasDisplay: 'on',
      sourceId: 'src_b', provenanceNote: 'restated from the other source',
    });
    const row = aliasRow('provenanced')!;
    expect(row.source_id).toBe('src_b');
    expect(row.provenance_note).toBe('restated from the other source');
    expect(row.alias_type).toBe('common');
    expect(row.alias_display).toBe(1);
  });

  it('records a curator asserting an alias on no external source', async () => {
    // Not a gap waiting to be filled: the ordinary case of a curator's own
    // assertion, which is a statement about evidence and not about who owns it.
    await post('/admin/freestyle/tricks/alias_host/aliases/provenanced', admin(), {
      aliasType: 'common', aliasDisplay: 'on', sourceId: '', provenanceNote: '',
    });
    const row = aliasRow('provenanced')!;
    expect(row.source_id).toBeNull();
    expect(row.provenance_note).toBeNull();
    expect(row.alias_origin_producer).toBe('curator-application');
  });

  it('refuses a source that is not in the registry', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases/provenanced', admin(),
      { aliasType: 'common', aliasDisplay: 'on', sourceId: 'not_a_source' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Choose a source that exists, or none.');
    expect(aliasRow('provenanced')!.source_id).not.toBe('not_a_source');
  });
});

describe('who owns an alias row', () => {
  it('takes a committed alias into curator ownership when a curator edits it', async () => {
    // The load-bearing rule. Leaving the row committed-owned would leave an
    // editor that looks authoritative while the next refresh may legally
    // overwrite what it saved.
    //
    // Its own fixture: the shared aliases have been taken over by earlier tests
    // in this file, and a test that needs a committed row must bring one.
    expect(aliasRow('takeover_me')!.alias_origin_producer).toBe('expert-additions');
    await post('/admin/freestyle/tricks/alias_host/aliases/takeover_me', admin(),
      { aliasType: 'technical' });
    expect(aliasRow('takeover_me')!.alias_origin_producer).toBe('curator-application');
  });

  it('owns an alias created here, whatever source it cites', async () => {
    await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Cited Newcomer', aliasType: 'common', sourceId: 'src_a' });
    const row = aliasRow('cited_newcomer')!;
    expect(row.alias_origin_producer).toBe('curator-application');
    expect(row.source_id).toBe('src_a');
  });

  it('owns an alias created here with no source at all', async () => {
    await post('/admin/freestyle/tricks/alias_host/aliases', admin(),
      { aliasText: 'Unsourced Newcomer', aliasType: 'common' });
    const row = aliasRow('unsourced_newcomer')!;
    expect(row.alias_origin_producer).toBe('curator-application');
    expect(row.source_id).toBeNull();
  });

  it('says on the edit page that saving a committed alias takes it over', async () => {
    // On its own trick, so an earlier test taking a shared alias over cannot
    // remove the only committed row the page would say this about.
    const html = (await get('/admin/freestyle/tricks/owner_label_host/edit', admin())).text;
    expect(html).toContain('editing takes ownership');
  });
});

describe('POST /admin/freestyle/tricks/:slug/sources — attach', () => {
  it('offers only registry sources not already linked to the trick', async () => {
    // source_host is linked to src_a, so the attach select offers src_b but not src_a.
    //
    // Scoped to the attach form rather than the whole page. An alias cites a
    // source of its own, and which sources a trick already links to says nothing
    // about which an alias may name, so the alias controls list the full registry
    // and a page-wide assertion here would forbid that for no reason.
    const res = await get('/admin/freestyle/tricks/source_host/edit', admin());
    const start = res.text.indexOf('/admin/freestyle/tricks/source_host/sources"');
    expect(start).toBeGreaterThan(-1);
    const attachForm = res.text.slice(start, res.text.indexOf('</form>', start));
    expect(attachForm).toContain('value="src_b"');
    expect(attachForm).not.toContain('<option value="src_a"');
  });

  it('attaches a registry source with its optional fields, writes one audit row, and redirects', async () => {
    const res = await post('/admin/freestyle/tricks/source_host2/sources', admin(),
      { sourceId: 'src_a', externalUrl: 'http://example.test/x', assertedAdds: '4' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/source_host2/edit');

    const link = sourceLink('source_host2', 'src_a');
    expect(link).toBeDefined();
    expect(link!.external_url).toBe('http://example.test/x');
    expect(link!.asserted_adds).toBe(4);

    const audits = auditByAction('source_host2:src_a', 'freestyle.trick_source_link.created');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('source_host2');
    expect(audits[0].metadata_json).toContain('http://example.test/x');

    const shown = await get('/admin/freestyle/tricks/source_host2/edit', admin());
    expect(shown.text).toContain('Source A');
  });

  it('a source link already in place reads as informational and writes nothing', async () => {
    // Defect caught: an existing link is drawn as a refusal when the state the
    // curator asked for already held.
    const res = await post('/admin/freestyle/tricks/source_host/sources', admin(),
      { sourceId: 'src_a' }); // already linked
    expect(res.status).toBe(303);
    const shown = await get(res.headers.location as string, `${admin()}; ${flashCookieOf(res)}`);
    expect(shown.status).toBe(200);
    expect(shown.text).toMatch(/class="form-notice" role="status">This trick is already linked to &quot;/);
    expect(auditByAction('source_host:src_a', 'freestyle.trick_source_link.created')).toHaveLength(0);
  });

  it('rejects a source id that is not in the registry', async () => {
    const res = await post('/admin/freestyle/tricks/source_host2/sources', admin(),
      { sourceId: 'ghost_source' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Choose a source from the list.');
  });

  it('rejects an empty source selection', async () => {
    const res = await post('/admin/freestyle/tricks/source_host2/sources', admin(),
      { sourceId: '' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Choose a source from the list.');
  });

  it('rejects a non-numeric asserted ADD and writes nothing', async () => {
    const res = await post('/admin/freestyle/tricks/source_host/sources', admin(),
      { sourceId: 'src_b', assertedAdds: 'lots' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Asserted ADD must be');
    expect(sourceLink('source_host', 'src_b')).toBeUndefined();
  });

  it('returns 404 attaching to an unknown trick', async () => {
    const res = await post('/admin/freestyle/tricks/nope_missing/sources', admin(),
      { sourceId: 'src_a' });
    expect(res.status).toBe(404);
  });

  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, writing nothing', async () => {
    const member = await post('/admin/freestyle/tricks/source_host2/sources', cookieFor(MEMBER_ID, 'member'),
      { sourceId: 'src_b' });
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/tricks/source_host2/sources', undefined,
      { sourceId: 'src_b' });
    expect(anon.status).toBe(302);
    expect(sourceLink('source_host2', 'src_b')).toBeUndefined();
  });
});

describe('POST /admin/freestyle/tricks/:slug/sources/:sourceId/delete — detach', () => {
  it('returns 404 detaching a link that belongs to a different trick, leaving it intact', async () => {
    // (source_host, src_a) exists; detach_host is not linked to src_a.
    const res = await post('/admin/freestyle/tricks/detach_host/sources/src_a/delete', admin(), {});
    expect(res.status).toBe(404);
    expect(sourceLink('source_host', 'src_a')).toBeDefined();
  });

  it('detaches a source link scoped to its trick, writes one audit row, and redirects; the same admin repeating it reports the same success', async () => {
    // Defect caught: a re-posted detach shows "No source link" for a link this admin just detached.
    const res = await post('/admin/freestyle/tricks/source_host/sources/src_a/delete', admin(), {});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/source_host/edit');
    expect(sourceLink('source_host', 'src_a')).toBeUndefined();

    const audits = auditByAction('source_host:src_a', 'freestyle.trick_source_link.deleted');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('src_a');

    const repeat = await post('/admin/freestyle/tricks/source_host/sources/src_a/delete', admin(), {});
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe(res.headers.location);
    expect(auditByAction('source_host:src_a', 'freestyle.trick_source_link.deleted')).toHaveLength(1);
  });

  it("another admin re-posting a detach this admin made gets 404, and nothing is written", async () => {
    // Defect caught: a second admin is told they detached a source they did not.
    const path = '/admin/freestyle/tricks/detach_host/sources/src_other/delete';
    expect((await post(path, admin(), {})).status).toBe(303);
    expect((await post(path, admin2(), {})).status).toBe(404);
    expect(auditByAction('detach_host:src_other', 'freestyle.trick_source_link.deleted')).toHaveLength(1);
  });

  it('returns 404 detaching a link the trick does not have', async () => {
    const res = await post('/admin/freestyle/tricks/source_host2/sources/src_b/delete', admin(), {});
    expect(res.status).toBe(404);
  });

  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, deleting nothing', async () => {
    const member = await post('/admin/freestyle/tricks/detach_host/sources/src_b/delete', cookieFor(MEMBER_ID, 'member'), {});
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/tricks/detach_host/sources/src_b/delete', undefined, {});
    expect(anon.status).toBe(302);
    expect(sourceLink('detach_host', 'src_b')).toBeDefined(); // still there
  });
});

describe('POST /admin/freestyle/tricks/:slug/modifiers — attach', () => {
  it('attaches a modifier at an explicit apply order, writes one audit row, and redirects', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: 'spinning', applyOrder: '1' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/mod_host/edit');
    expect(modifierLink('mod_host', 'spinning', 1)).toBeDefined();

    const audits = auditByAction('mod_host:spinning:1', 'freestyle.trick_modifier_link.created');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('spinning');

    const shown = await get('/admin/freestyle/tricks/mod_host/edit', admin());
    expect(shown.text).toContain('spinning');
  });

  it('defaults a blank apply order to 1 and records the resolved value in the audit', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: 'blurry', applyOrder: '' });
    expect(res.status).toBe(303);
    expect(modifierLink('mod_host', 'blurry', 1)).toBeDefined();

    const audits = auditByAction('mod_host:blurry:1', 'freestyle.trick_modifier_link.created');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('"applyOrder":1'); // resolved, not blank
  });

  it('allows the same modifier at a different apply order', async () => {
    // mod_host already has ducking at apply order 2 (seeded).
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: 'ducking', applyOrder: '3' });
    expect(res.status).toBe(303);
    expect(modifierLink('mod_host', 'ducking', 3)).toBeDefined();
    expect(modifierLink('mod_host', 'ducking', 2)).toBeDefined(); // original untouched
  });

  it('the exact (trick, modifier, apply order) triple already linked reads as informational and writes nothing', async () => {
    // Defect caught: a link already in place is drawn as a refusal, when the
    // state the curator asked for already held.
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: 'ducking', applyOrder: '2' }); // already linked
    expect(res.status).toBe(303);
    const shown = await get(res.headers.location as string, `${admin()}; ${flashCookieOf(res)}`);
    expect(shown.status).toBe(200);
    expect(shown.text).toMatch(/class="form-notice" role="status">&quot;Ducking&quot; is already linked at apply order 2\./i);
    expect(auditByAction('mod_host:ducking:2', 'freestyle.trick_modifier_link.created')).toHaveLength(0);
  });

  it('rejects a modifier slug that is not in the registry', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: 'ghost_mod', applyOrder: '1' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Choose a modifier from the list.');
  });

  it('rejects an empty modifier selection', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: '', applyOrder: '1' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('Choose a modifier from the list.');
  });

  it('rejects a non-numeric or below-one apply order and preserves the submitted value', async () => {
    const nonNumeric = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: 'spinning', applyOrder: 'abc' });
    expect(nonNumeric.status).toBe(422);
    expect(nonNumeric.text).toContain('Apply order must be');
    expect(nonNumeric.text).toContain('abc'); // submitted value survives the re-render

    const zero = await post('/admin/freestyle/tricks/mod_host/modifiers', admin(),
      { modifierSlug: 'spinning', applyOrder: '0' });
    expect(zero.status).toBe(422);
    expect(modifierLink('mod_host', 'spinning', 0)).toBeUndefined();
  });

  it('returns 404 attaching to an unknown trick', async () => {
    const res = await post('/admin/freestyle/tricks/nope_missing/modifiers', admin(),
      { modifierSlug: 'spinning', applyOrder: '1' });
    expect(res.status).toBe(404);
  });

  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, writing nothing', async () => {
    const member = await post('/admin/freestyle/tricks/mod_host/modifiers', cookieFor(MEMBER_ID, 'member'),
      { modifierSlug: 'spinning', applyOrder: '5' });
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/tricks/mod_host/modifiers', undefined,
      { modifierSlug: 'spinning', applyOrder: '5' });
    expect(anon.status).toBe(302);
    expect(modifierLink('mod_host', 'spinning', 5)).toBeUndefined();
  });
});

describe('POST /admin/freestyle/tricks/:slug/modifiers/:modifierSlug/:applyOrder/delete — detach', () => {
  it('returns 404 detaching a link that belongs to a different trick, leaving it intact', async () => {
    // (mod_host, ducking, 2) exists; detach_host has no such link.
    const res = await post('/admin/freestyle/tricks/detach_host/modifiers/ducking/2/delete', admin(), {});
    expect(res.status).toBe(404);
    expect(modifierLink('mod_host', 'ducking', 2)).toBeDefined();
  });

  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, deleting nothing', async () => {
    const member = await post('/admin/freestyle/tricks/mod_host/modifiers/ducking/2/delete', cookieFor(MEMBER_ID, 'member'), {});
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/tricks/mod_host/modifiers/ducking/2/delete', undefined, {});
    expect(anon.status).toBe(302);
    expect(modifierLink('mod_host', 'ducking', 2)).toBeDefined(); // still there
  });

  it('returns 404 detaching an apply order the trick does not have', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers/ducking/9/delete', admin(), {});
    expect(res.status).toBe(404);
  });

  it('returns 404 when the apply-order segment is not a number', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers/ducking/abc/delete', admin(), {});
    expect(res.status).toBe(404);
  });

  it('detaches a modifier link scoped to the full triple, writes one audit row, and redirects', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers/ducking/2/delete', admin(), {});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/mod_host/edit');
    expect(modifierLink('mod_host', 'ducking', 2)).toBeUndefined();
    expect(modifierLink('mod_host', 'ducking', 3)).toBeDefined(); // the other-order link stays

    const audits = auditByAction('mod_host:ducking:2', 'freestyle.trick_modifier_link.deleted');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('ducking');
  });
});

// The pre-go-live persona guard must refuse a seeded-persona admin on EVERY
// freestyle write path (the flag is on in the integration fixture). Each case
// asserts 403 and, where checkable, that nothing was written.
describe('freestyle write paths — seeded-persona admin is refused (403) on all seven', () => {
  const persona = () => cookieFor(PERSONA_ADMIN_ID, 'admin');

  it('refuses the scalar trick save', async () => {
    const res = await post('/admin/freestyle/tricks/save_ok/edit', persona(),
      validBody({ canonicalName: 'Persona Should Not Save' }));
    expect(res.status).toBe(403);
    expect(trickRow('save_ok').canonical_name).not.toBe('Persona Should Not Save');
  });

  it('refuses an alias add', async () => {
    const res = await post('/admin/freestyle/tricks/alias_host/aliases', persona(),
      { aliasText: 'Persona Alias', aliasType: 'common' });
    expect(res.status).toBe(403);
    expect(aliasRow('persona_alias')).toBeUndefined();
  });

  it('refuses an alias remove', async () => {
    const res = await post('/admin/freestyle/tricks/blurry_whirl/aliases/bw/delete', persona(), {});
    expect(res.status).toBe(403);
    expect(aliasRow('bw')).toBeDefined();
  });

  it('refuses a source attach', async () => {
    const res = await post('/admin/freestyle/tricks/source_host2/sources', persona(),
      { sourceId: 'src_b' });
    expect(res.status).toBe(403);
    expect(sourceLink('source_host2', 'src_b')).toBeUndefined();
  });

  it('refuses a source detach', async () => {
    const res = await post('/admin/freestyle/tricks/detach_host/sources/src_b/delete', persona(), {});
    expect(res.status).toBe(403);
    expect(sourceLink('detach_host', 'src_b')).toBeDefined();
  });

  it('refuses a modifier attach', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers', persona(),
      { modifierSlug: 'ducking', applyOrder: '5' });
    expect(res.status).toBe(403);
    expect(modifierLink('mod_host', 'ducking', 5)).toBeUndefined();
  });

  it('refuses a modifier detach', async () => {
    const res = await post('/admin/freestyle/tricks/mod_host/modifiers/ducking/3/delete', persona(), {});
    expect(res.status).toBe(403);
    expect(modifierLink('mod_host', 'ducking', 3)).toBeDefined();
  });
});

describe('a save that changes nothing', () => {
  beforeAll(() => {
    insertFreestyleTrick(db, {
      slug: 'same_save', canonical_name: 'same save', adds: '2', trick_family: 'whirl',
      base_trick: 'whirl', category: 'compound', review_status: 'curated', is_active: 1,
      notation: 'CLIP > OP IN [DEX] move_marker',
      operational_notation: 'CLIP > OP CLIP [XBD] exec_marker [DEL]',
    });
    insertFreestyleTrickAlias(db, 'same_alias', 'same_save', 'Same Alias', {
      alias_type: 'common', alias_display: 1, provenance_note: 'Heard in a clip.',
      alias_origin_producer: 'curator-application',
    });
  });

  // Defect caught: saving an untouched trick form writes an empty audit row and
  // tells the curator a change was saved.
  it('writes no audit row for a trick form saved untouched, and claims no save', async () => {
    const before = trickRow('same_save').updated_at;
    const res = await post('/admin/freestyle/tricks/same_save/edit', admin(), validBody({ canonicalName: 'same save' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/tricks/same_save/edit');
    expect(auditRows('same_save')).toHaveLength(0);
    expect(flashCookieOf(res)).toBeUndefined();
    expect(trickRow('same_save').updated_at).toBe(before);
  });

  // Defect caught: re-saving an alias the curator already maintains here writes an
  // audit row recording no difference.
  it('writes no audit row for an alias already maintained here and saved untouched', async () => {
    const path = '/admin/freestyle/tricks/same_save/aliases/same_alias';
    const body = { aliasType: 'common', aliasDisplay: 'on', sourceId: '', provenanceNote: 'Heard in a clip.' };
    const res = await post(path, admin(), body);
    expect(res.status).toBe(303);
    expect(auditByAction('same_alias', 'freestyle.trick_alias.updated')).toHaveLength(0);
    expect(flashCookieOf(res)).toBeUndefined();

    const changed = await post(path, admin(), { ...body, provenanceNote: 'Heard in two clips.' });
    expect(changed.status).toBe(303);
    expect(auditByAction('same_alias', 'freestyle.trick_alias.updated')).toHaveLength(1);
  });

  // Defect caught: a save that changes one field alone is taken for a save that
  // changed nothing, so the curator's change is dropped while the page says saved.
  it('stores a change to any one field of an alias already maintained here, and audits it once', async () => {
    const reason = 'Kept beside the name while the ruling is open.';
    const cases: Array<{ changed: string; seed: Record<string, unknown>; send: Record<string, string>; stored: Record<string, unknown> }> = [
      { changed: 'class', seed: {}, send: { aliasType: 'structural' }, stored: { alias_type: 'structural' } },
      { changed: 'source', seed: {}, send: { sourceId: 'src_a' }, stored: { source_id: 'src_a' } },
      {
        changed: 'reason', seed: { alias_type: 'historical', display_reason: reason },
        send: { aliasType: 'historical', divergenceReason: `${reason} Asked again.` }, stored: { display_reason: `${reason} Asked again.` },
      },
      // The reason is sent both times, so the box is the one thing that changes in the form.
      { changed: 'display', seed: {}, send: { aliasDisplay: '', divergenceReason: reason }, stored: { alias_display: 0, display_reason: reason } },
    ];
    for (const c of cases) {
      const slug = `only_${c.changed}`;
      insertFreestyleTrickAlias(db, slug, 'same_save', `Only ${c.changed}`, {
        alias_type: 'common', alias_display: 1, provenance_note: 'Heard in a clip.', alias_origin_producer: 'curator-application', ...c.seed,
      });
      const before = aliasRow(slug)!;
      const body: Record<string, string> = {
        aliasType: 'common', aliasDisplay: 'on', sourceId: '', provenanceNote: 'Heard in a clip.', ...c.send,
      };
      if (body.aliasDisplay === '') delete body.aliasDisplay;
      const res = await post(`/admin/freestyle/tricks/same_save/aliases/${slug}`, admin(), body);
      expect(res.status, c.changed).toBe(303);
      expect(aliasRow(slug), c.changed).toEqual({ ...before, ...c.stored });
      expect(auditByAction(slug, 'freestyle.trick_alias.updated'), c.changed).toHaveLength(1);
    }
  });
});

describe('a repeated add or attach that differs from what is stored', () => {
  beforeAll(() => {
    insertFreestyleTrick(db, {
      slug: 'differ_host', canonical_name: 'differ host', adds: '2',
      category: 'compound', review_status: 'curated', is_active: 1,
    });
  });

  async function pageAfter(res: { status: number; headers: Record<string, string> }): Promise<string> {
    expect(res.status).toBe(303);
    const flash = flashCookieOf(res as never);
    return (await get(res.headers.location, flash ? `${admin()}; ${flash}` : admin())).text;
  }

  // Defect caught: a second add with another class or note is dropped, and the
  // curator is sent back as though it had been stored.
  it('says the alias is already there when any submitted field differs', async () => {
    const path = '/admin/freestyle/tricks/differ_host/aliases';
    const first = { aliasText: 'Differ Word', aliasType: 'common', provenanceNote: 'First note.' };
    expect((await post(path, admin(), first)).status).toBe(303);

    const changes: Record<string, string>[] = [
      { aliasType: 'technical' }, { provenanceNote: 'Second note.' }, { sourceId: 'src_a' }, { aliasText: 'differ-word' },
    ];
    for (const change of changes) {
      const html = await pageAfter(await post(path, admin(), { ...first, ...change }));
      expect(html, JSON.stringify(change))
        .toMatch(/class="form-notice" role="status">&quot;differ_word&quot; is already an alias of this trick\./);
    }
    expect(aliasRow('differ_word')).toMatchObject({ alias_type: 'common', provenance_note: 'First note.' });
    expect(auditByAction('differ_word', 'freestyle.trick_alias.created')).toHaveLength(1);
  });

  // Defect caught: a corrected address or ADD posted for a source already attached
  // is dropped without a word.
  it('says the source is already linked when the address or the asserted ADD differs', async () => {
    const path = '/admin/freestyle/tricks/differ_host/sources';
    const first = { sourceId: 'src_a', externalUrl: 'http://example.test/one', assertedAdds: '2' };
    expect((await post(path, admin(), first)).status).toBe(303);

    const changes: Record<string, string>[] = [{ externalUrl: 'http://example.test/two' }, { assertedAdds: '3' }];
    for (const change of changes) {
      const html = await pageAfter(await post(path, admin(), { ...first, ...change }));
      expect(html, JSON.stringify(change))
        .toMatch(/class="form-notice" role="status">This trick is already linked to &quot;Source A&quot;/);
    }
    expect(sourceLink('differ_host', 'src_a'))
      .toMatchObject({ external_url: 'http://example.test/one', asserted_adds: 2 });

    // The same values again are the curator's own repeat, and say nothing new.
    const repeat = await post(path, admin(), first);
    expect(repeat.status).toBe(303);
    expect(flashCookieOf(repeat)).toBeUndefined();
  });
});

describe('a refused alias edit keeps what was typed', () => {
  // Defect caught: the refused form shows the stored checkbox, so correcting the
  // one named field and saving again stores the opposite of what was chosen.
  it('keeps the display box as the curator left it, checked or not', async () => {
    insertFreestyleTrick(db, {
      slug: 'box_host', canonical_name: 'box host', adds: '2', review_status: 'curated', is_active: 1,
    });
    insertFreestyleTrickAlias(db, 'box_shown', 'box_host', 'Box Shown', { alias_type: 'common', alias_display: 1 });
    insertFreestyleTrickAlias(db, 'box_hidden', 'box_host', 'Box Hidden', { alias_type: 'historical', alias_display: 0 });
    const box = (html: string, alias: string): string =>
      html.split(`action="/admin/freestyle/tricks/box_host/aliases/${alias}"`)[1]!
        .match(/<input type="checkbox" name="aliasDisplay"[^>]*>/)![0];

    const unchecked = await post('/admin/freestyle/tricks/box_host/aliases/box_shown', admin(), { aliasType: 'common' });
    expect(unchecked.status).toBe(422);
    expect(box(unchecked.text, 'box_shown')).not.toContain('checked');

    const checked = await post('/admin/freestyle/tricks/box_host/aliases/box_hidden', admin(),
      { aliasType: 'historical', aliasDisplay: 'on' });
    expect(checked.status).toBe(422);
    expect(box(checked.text, 'box_hidden')).toContain('checked');
    expect(box(checked.text, 'box_shown')).toContain('checked');
  });
});

describe('detaching a source records everything the link held', () => {
  // Defect caught: a detached link's notation, category, reference and notes are
  // gone for good, because the audit row kept only its address and ADD.
  it('keeps every stored column in the audit row', async () => {
    insertFreestyleTrick(db, {
      slug: 'full_link_host', canonical_name: 'full link host', adds: '2', review_status: 'curated', is_active: 1,
    });
    insertFreestyleTrickSourceLink(db, 'full_link_host', 'src_a', {
      external_url: 'http://example.test/full', external_ref: 'entry 41', asserted_adds: 2,
      asserted_notation: 'CLIP > OP IN [DEX]', asserted_category: 'compound', notes: 'Page 12.',
    });
    expect((await post('/admin/freestyle/tricks/full_link_host/sources/src_a/delete', admin(), {})).status).toBe(303);
    const audits = auditByAction('full_link_host:src_a', 'freestyle.trick_source_link.deleted');
    expect(audits).toHaveLength(1);
    expect(audits.map((a) => JSON.parse(a.metadata_json))).toEqual([{
      trickSlug: 'full_link_host', sourceId: 'src_a',
      externalUrl: 'http://example.test/full', externalRef: 'entry 41', assertedAdds: 2,
      assertedNotation: 'CLIP > OP IN [DEX]', assertedCategory: 'compound', notes: 'Page 12.',
    }]);
  });
});

describe('removing a trick\'s last alias', () => {
  // Defect caught: the removed name comes straight back on the public pages, read
  // from the list of names the original load left on the trick.
  it('takes the name off the trick page and the dictionary', async () => {
    insertFreestyleTrick(db, {
      slug: 'last_alias_host', canonical_name: 'last alias host', adds: '3', trick_family: 'whirl', base_trick: 'whirl',
      review_status: 'curated', is_active: 1, aliases_json: '["Zanzibar Flip"]',
    });
    insertFreestyleTrickAlias(db, 'zanzibar_flip', 'last_alias_host', 'Zanzibar Flip', { alias_type: 'common', alias_display: 1 });
    // Its own page, and the dictionary's list of the tricks at its ADD.
    const pages = ['/freestyle/tricks/last_alias_host', '/freestyle/tricks/3'];
    for (const path of pages) {
      expect((await request(createApp()).get(path)).text, `${path} before`).toContain('Zanzibar Flip');
    }
    expect((await post('/admin/freestyle/tricks/last_alias_host/aliases/zanzibar_flip/delete', admin(), {})).status).toBe(303);
    for (const path of pages) {
      const res = await request(createApp()).get(path);
      expect(res.status, path).toBe(200);
      expect(res.text, `${path} after`).not.toContain('Zanzibar Flip');
    }
  });
});

describe('names and ADD values that belong to the modifier and operator editors', () => {
  // Defect caught: a trick row that stands for a modifier or operator outside the
  // modifier category takes a new ADD here, out of step with the modifier registry.
  it('refuses a change to the ADD of a row whose kind is modifier or operator', async () => {
    for (const kind of ['modifier', 'operator'] as const) {
      const slug = `kind_${kind}`;
      insertFreestyleTrick(db, {
        slug, canonical_name: `kind ${kind}`, adds: '1', trick_family: 'whirl', base_trick: 'whirl',
        category: 'body', trick_kind: kind, review_status: 'curated', is_active: 1,
      });
      const body = validBody({
        canonicalName: `kind ${kind}`, category: 'body', trickKind: kind, movementNotation: '', executionNotation: '',
      });
      const res = await post(`/admin/freestyle/tricks/${slug}/edit`, admin(), { ...body, adds: '2' });
      expect(res.status, kind).toBe(422);
      expect(trickRow(slug).adds, kind).toBe('1');
      const kept = await post(`/admin/freestyle/tricks/${slug}/edit`, admin(), { ...body, adds: '1', pronunciation: 'kynd' });
      expect(kept.status, kind).toBe(303);
    }
  });

  // Defect caught: a trick filed as a modifier or operator that no registry holds
  // drops out of every trick list while no modifier or operator page shows it.
  it('refuses moving a trick into the modifier or operator category unless a registry holds it', async () => {
    const refusal = 'Only a registered modifier or operator can have this category.';
    insertFreestyleTrick(db, {
      slug: 'operator_row', canonical_name: 'operator row', adds: '1', category: 'operator', review_status: 'curated', is_active: 1,
    });
    insertFreestyleTrick(db, {
      slug: 'plain_trick', canonical_name: 'plain trick', adds: '2', trick_family: 'whirl', base_trick: 'whirl',
      category: 'compound', review_status: 'curated', is_active: 1,
    });
    const before = trickRow('plain_trick');
    for (const category of ['modifier', 'operator']) {
      const res = await post('/admin/freestyle/tricks/plain_trick/edit', admin(), validBody({ canonicalName: 'plain trick', category }));
      expect(res.status, category).toBe(422);
      expect(res.text, category).toContain(refusal);
    }
    expect(trickRow('plain_trick')).toEqual(before);
    expect(auditRows('plain_trick')).toHaveLength(0);

    // Registered in either registry, the change is allowed.
    for (const [slug, category] of [['reg_modifier', 'modifier'], ['reg_operator', 'operator']] as const) {
      if (category === 'modifier') insertFreestyleTrickModifier(db, { slug, modifier_name: slug });
      else insertFreestyleOperator(db, { slug });
      insertFreestyleTrick(db, {
        slug, canonical_name: slug.replace('_', ' '), adds: '2', trick_family: 'whirl', base_trick: 'whirl',
        category: 'compound', review_status: 'curated', is_active: 1,
      });
      const res = await post(`/admin/freestyle/tricks/${slug}/edit`, admin(), validBody({
        canonicalName: slug.replace('_', ' '), category, movementNotation: '', executionNotation: '',
      }));
      expect(res.status, slug).toBe(303);
      expect(trickRow(slug).category, slug).toBe(category);
    }

    // A row already filed there, in no registry, can still be edited.
    const kept = await post('/admin/freestyle/tricks/operator_row/edit', admin(), validBody({
      canonicalName: 'operator row', category: 'operator', adds: '1', movementNotation: '', executionNotation: '', pronunciation: 'op-row',
    }));
    expect(kept.status).toBe(303);
    expect(proseRow('operator_row').pronunciation).toBe('op-row');
  });

  // Defect caught: an alias takes a modifier's own address, so a link or a search
  // for the modifier lands on one trick instead.
  it('refuses an alias whose slug is a registered modifier or an operator', async () => {
    insertFreestyleOperator(db, { slug: 'zz_operator' });
    for (const text of ['Ducking', 'zz operator']) {
      const res = await post('/admin/freestyle/tricks/alias_host/aliases', admin(), { aliasText: text, aliasType: 'common' });
      expect(res.status, text).toBe(422);
      expect(res.text, text).toContain('is already a modifier or operator');
    }
    expect(aliasRow('ducking')).toBeUndefined();
    expect(aliasRow('zz_operator')).toBeUndefined();
  });
});
