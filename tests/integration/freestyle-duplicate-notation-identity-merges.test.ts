/**
 * Nine duplicate-canonical identity merges: each technical-decomposition trick
 * whose complete operational notation was byte-identical to an established
 * community-named trick is retired into a technical, non-display redirect alias
 * on the surviving community-name row.
 *
 * The source-level suite reads the committed curator inputs (the reviewed
 * decision of record) and asserts, per pair: the retired canonical has no
 * trick-source row and no residual correction, and the redirect alias points at
 * a survivor that has its own row, with the type and display flag a hidden
 * redirect takes; the aliases the twins carried moved with their class; and no
 * trick is built on a retired twin. It needs no built database, so a regression
 * in the committed source fails in CI directly.
 *
 * The route suite seeds the merge shape into a test database and asserts the
 * resolver contract the merge relies on: the retired slug carries no trick row,
 * so the detail route resolves its alias one hop to the survivor rather than
 * being shadowed by a stale canonical row.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import request from 'supertest';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleTrick, insertFreestyleTrickAlias } from '../fixtures/factories';

const REPO_ROOT = resolve(__dirname, '../..');
const ADDITIONS_CSV = join(REPO_ROOT, 'freestyle/inputs/curated/tricks/red_additions_2026_04_20.csv');
const CORRECTIONS_CSV = join(REPO_ROOT, 'freestyle/inputs/curated/tricks/red_corrections_2026_04_20.csv');
const ALIAS_ADDITIONS_CSV = join(REPO_ROOT, 'freestyle/inputs/base_dictionary/alias_additions.csv');
const ALIAS_OVERRIDES_CSV = join(REPO_ROOT, 'freestyle/inputs/base_dictionary/alias_overrides.csv');

function parseCsv(path: string): string[][] {
  const text = readFileSync(path, 'utf8');
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') { inQuotes = false; }
      else { field += ch; }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else if (ch === '\r') {
      // ignore
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

const additions = parseCsv(ADDITIONS_CSV).slice(1); // canonical_name,adds,base_trick,category,aliases,modifier_links,description,review_status,is_active,review_note
const corrections = parseCsv(CORRECTIONS_CSV).slice(1); // slug,field,old_value,new_value,source_note
const aliasAdditions = parseCsv(ALIAS_ADDITIONS_CSV).slice(1); // alias_text,target_canonical_slug,alias_type,alias_display,note
const aliasOverrides = parseCsv(ALIAS_OVERRIDES_CSV).slice(1); // alias_slug,action,...

function toSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
function additionByName(name: string) { return additions.find(r => r[0] === name); }
function correctionsFor(slug: string) { return corrections.filter(r => toSlug(r[0]) === slug); }
function aliasRowByText(text: string) { return aliasAdditions.find(r => r[0] === text); }

// retired canonical name -> { survivor slug, retired slug, aliasText }
const PAIRS = [
  { name: 'toe ducking legover',              retired: 'toe_ducking_legover',              survivor: 'ducking_legover', aliasText: 'Toe Ducking Legover' },
  { name: 'fairy ducking mirage',             retired: 'fairy_ducking_mirage',             survivor: 'guillotine',      aliasText: 'Fairy Ducking Mirage' },
  { name: 'pixie ducking legover',            retired: 'pixie_ducking_legover',            survivor: 'puck',            aliasText: 'Pixie Ducking Legover' },
  { name: 'fairy double leg over',            retired: 'fairy_double_leg_over',            survivor: 'flog',            aliasText: 'Fairy Double Leg Over' },
  { name: 'symposium double over down',       retired: 'symposium_double_over_down',       survivor: 'blackula',        aliasText: 'Symposium Double Over Down' },
  { name: 'stepping ducking paradox illusion',retired: 'stepping_ducking_paradox_illusion',survivor: 'avalanche',       aliasText: 'Stepping Ducking Paradox Illusion' },
  { name: 'tapping butterfly',                retired: 'tapping_butterfly',                survivor: 'tapdown',         aliasText: 'Tapping Butterfly' },
  { name: 'pixie mirage',                     retired: 'pixie_mirage',                     survivor: 'smear',           aliasText: 'Pixie Mirage' },
  { name: 'fairy diving butterfly',           retired: 'fairy_diving_butterfly',           survivor: 'dark_avenue',     aliasText: 'Fairy Diving Butterfly' },
];

describe('Tier-1 identity merges: committed source outcomes', () => {
  // Defect caught: a retired twin loaded back beside its survivor, or its old
  // address left with no redirect, or a redirect to a trick no row creates.
  it('retires each twin into a hidden technical redirect onto a survivor that has its own row', () => {
    for (const p of PAIRS) {
      expect(additions.some(r => toSlug(r[0]) === p.retired), p.retired).toBe(false);
      expect(correctionsFor(p.retired), p.retired).toHaveLength(0);
      const alias = aliasRowByText(p.aliasText);
      expect(alias, `alias row for "${p.aliasText}"`).toBeTruthy();
      expect([alias![1], alias![2], alias![3]], p.aliasText).toEqual([p.survivor, 'technical', '0']);
      expect(additions.some(r => toSlug(r[0]) === p.survivor), `${p.survivor} row`).toBe(true);
    }
  });

  // Defect caught: an alias that pointed at a retired twin left dangling, or
  // moved onto the survivor with its display class lost.
  it('moves every alias the retired twins carried onto their survivors, class intact', () => {
    for (const [text, target, type, display] of [
      ['Alpine PLO', 'puck', 'technical', '0'],
      ['Weaving Magellan', 'puck', 'common', '1'],
      ['Toe near Symp. Double Down', 'blackula', undefined, undefined],
      ['Fairy Double Legover', 'flog', 'technical', '0'],
    ] as const) {
      const row = aliasRowByText(text);
      expect(row, `alias row for "${text}"`).toBeTruthy();
      expect(row![1], text).toBe(target);
      if (type) expect([row![2], row![3]], text).toEqual([type, display]);
    }
    // A retype override for an alias that no longer exists would retype nothing.
    expect(aliasOverrides.some(r => r[0] === 'alpine_plo')).toBe(false);
  });

  // Defect caught: a trick built on a retired twin, whose base then names a
  // trick no row creates.
  it('builds no trick on a retired twin', () => {
    const retired = new Set(PAIRS.map(p => p.retired));
    // The effective base of every trick: its last base correction, else the
    // base its additions row carries. A correction can target a row the base
    // dictionary creates, so corrected slugs are read as well.
    const lastBase = new Map<string, string>();
    for (const row of additions) lastBase.set(toSlug(row[0]), row[2] ?? '');
    for (const r of corrections) if (r[1] === 'base_trick') lastBase.set(toSlug(r[0]), r[3]);
    expect(lastBase.size).toBeGreaterThan(0);
    const offenders = [...lastBase].filter(([, base]) => retired.has(toSlug(base)))
      .map(([slug, base]) => `${slug} -> ${base}`);
    expect(offenders).toEqual([]);
  });

  // Defect caught: the avalanche description reading the paradox as opposite-side.
  it('never describes avalanche with an opposite-side paradox', () => {
    const avalanche = additionByName('avalanche');
    expect(avalanche, 'avalanche row').toBeTruthy();
    expect(avalanche![6]).not.toContain('OP OUT [PDX]');
  });
});

describe('Tier-1 identity merges: route resolution contract', () => {
  const { dbPath } = setTestEnv('3401');
  let createApp: Awaited<ReturnType<typeof importApp>>;

  beforeAll(async () => {
    const db = createTestDb(dbPath);
    // Survivor present; retired twin absent; retired name is a technical redirect alias.
    insertFreestyleTrick(db, {
      slug: 'guillotine', canonical_name: 'guillotine', adds: '4',
      base_trick: 'ducking_mirage', trick_family: 'mirage', category: 'compound',
      review_status: 'expert_reviewed', is_active: 1,
      notation: 'GUILLOTINE', operational_notation: 'TOE > SAME OUT [DEX] >> DUCK [BOD] >> OP IN [DEX] > OP TOE [DEL]',
    });
    insertFreestyleTrickAlias(db, 'fairy_ducking_mirage', 'guillotine', 'Fairy Ducking Mirage', {
      alias_type: 'technical', alias_display: 0,
    });
    db.close();
    createApp = await importApp();
  });

  afterAll(() => cleanupTestDb(dbPath));

  it('redirects the retired slug one hop to the surviving canonical page', async () => {
    const res = await request(createApp()).get('/freestyle/tricks/fairy_ducking_mirage');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/freestyle/tricks/guillotine');
  });

  it('serves the survivor page directly with no shadowing retired row', async () => {
    const res = await request(createApp()).get('/freestyle/tricks/guillotine');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Guillotine');
  });
});
