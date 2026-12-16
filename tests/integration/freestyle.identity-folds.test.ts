/**
 * Duplicate trick rows folded into their community-named twin.
 *
 * Each pair stored one trick twice: the same movement notation, modifier links,
 * ADD and family under a community name and under its decomposition. The
 * decomposition row is retired; its name is carried inline on the survivor's
 * row, so the footbag.org source linker still attaches its source, and is
 * retyped to a hidden technical alias, so its old address redirects. The tricks
 * built on the retired row are built on the survivor instead.
 *
 * The source cases read the committed curator inputs, so a regression fails
 * without a built database. The route cases seed the folded shape and check
 * that the retired address lands on the survivor.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import request from 'supertest';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleTrick, insertFreestyleTrickAlias } from '../fixtures/factories';

const REPO_ROOT = resolve(__dirname, '../..');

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
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

const tricksDir = join(REPO_ROOT, 'freestyle/inputs/curated/tricks');
// canonical_name,adds,base_trick,category,aliases,modifier_links,...
const additions = parseCsv(join(tricksDir, 'red_additions_2026_04_20.csv')).slice(1);
// slug,field,old_value,new_value,source_note
const corrections = parseCsv(join(tricksDir, 'red_corrections_2026_04_20.csv')).slice(1);
// trick_canon,adds,base_trick,category,aliases,... A survivor the base dictionary
// owns takes its inline aliases from this row, not from an expert-additions row
// that overlays it.
const baseTricks = parseCsv(join(REPO_ROOT, 'freestyle/inputs/base_dictionary/tricks.csv')).slice(1);
// alias_slug,action,alias_type,alias_display,note
const aliasOverrides = parseCsv(
  join(REPO_ROOT, 'freestyle/inputs/base_dictionary/alias_overrides.csv')).slice(1);

function toSlug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

const FOLDS = [
  {
    retired: 'spinning_paradox_blender',
    retiredName: 'spinning paradox blender',
    survivor: 'spender',
    dependants: ['overlord', 'pixie_spinning_paradox_blender'],
  },
  {
    retired: 'spinning_ducking_paradox_whirl',
    retiredName: 'spinning ducking paradox whirl',
    survivor: 'maelstrom',
    dependants: [],
  },
  {
    retired: 'spinning_ducking_paradox_drifter',
    retiredName: 'spinning ducking paradox drifter',
    survivor: 'morpheus',
    dependants: [],
  },
  {
    retired: 'atomic_eggbeater',
    retiredName: 'atomic eggbeater',
    survivor: 'bladerunner',
    dependants: [],
  },
  {
    retired: 'symposium_paradon',
    retiredName: 'symposium paradon',
    survivor: 'dolomite',
    dependants: ['pixie_dolomite'],
  },
  {
    retired: 'spinning_ducking_paradox_blender',
    retiredName: 'spinning ducking paradox blender',
    survivor: 'gangsta_party',
    dependants: [],
  },
  {
    retired: 'miraging_symposium_paradon',
    retiredName: 'miraging symposium paradon',
    survivor: 'mofly',
    dependants: [],
  },
  {
    retired: 'whirling_rev_whirl',
    retiredName: 'whirling rev whirl',
    survivor: 'bling_blang',
    dependants: [],
  },
  {
    retired: 'spinning_legover',
    retiredName: 'spinning legover',
    survivor: 'merkon',
    dependants: [],
  },
  {
    retired: 'gyro_eggbeater',
    retiredName: 'gyro eggbeater',
    survivor: 'mantis',
    dependants: [],
  },
  {
    retired: 'nuclear_butterfly',
    retiredName: 'nuclear butterfly',
    survivor: 'matador',
    dependants: ['barfry'],
  },
  {
    retired: 'tapping_mirage',
    retiredName: 'tapping mirage',
    survivor: 'tap',
    dependants: [],
  },
  {
    retired: 'tapping_leg_over',
    retiredName: 'tapping leg over',
    survivor: 'tapping_legover',
    dependants: [],
  },
  {
    retired: 'stepping_butterfly',
    retiredName: 'stepping butterfly',
    survivor: 'ripwalk',
    dependants: [],
  },
  {
    retired: 'barraging_eggbeater',
    retiredName: 'barraging eggbeater',
    survivor: 'clown_face',
    dependants: [],
  },
  {
    retired: 'furious_double_leg_over',
    retiredName: 'furious double leg over',
    survivor: 'nebula',
    dependants: [],
  },
  {
    retired: 'paradox_symposium_illusion',
    retiredName: 'paradox symposium illusion',
    survivor: 'paradox_flail',
    dependants: ['ducking_paradox_symposium_illusion'],
  },
  {
    retired: 'toe_gyro_mirage',
    retiredName: 'toe gyro mirage',
    survivor: 'gyro_mirage',
    dependants: [],
  },
  {
    retired: 'tapping_torque',
    retiredName: 'tapping torque',
    survivor: 'spinal_tap',
    dependants: [],
  },
  {
    retired: 'ducking_barfly',
    retiredName: 'ducking barfly',
    survivor: 'spanishfly',
    dependants: [],
  },
  {
    retired: 'ducking_paradox_blender',
    retiredName: 'ducking paradox blender',
    survivor: 'mind_bender',
    dependants: ['stepping_ducking_paradox_blender'],
    // A genuine decomposition name of the survivor, so it is shown on its page.
    shown: true,
  },
  {
    retired: 'stepping_barfly',
    retiredName: 'stepping barfly',
    survivor: 'blurrier',
    dependants: [],
    shown: true,
  },
  {
    retired: 'barraging_barfly',
    retiredName: 'barraging barfly',
    survivor: 'nemesis',
    dependants: [],
    // Barraging is the old name of furious, so the name is kept search-only.
    oldName: true,
  },
  {
    retired: 'blazing_mirage',
    retiredName: 'blazing mirage',
    survivor: 'blaze',
    dependants: [],
    shown: true,
  },
  {
    retired: 'whirling_butterfly',
    retiredName: 'whirling butterfly',
    survivor: 'blazing_butterfly',
    dependants: [],
    // Whirling is the body modifier, not the blazing set, so the name misleads.
    misleading: true,
  },
  {
    // The whirl takes the X-Dex, so the atomic whirl is Reactor, carried as
    // Atomic Mirage is carried by Atom Smasher: a shown name and no link.
    retired: 'atomic_whirl',
    retiredName: 'atomic whirl',
    survivor: 'reactor',
    dependants: [],
    shown: true,
  },
  {
    // The rules expert ruled Jani Walker's movement a Furious Butterfly; the
    // folk name survives and the structural row's prose and link move to it.
    retired: 'furious_butterfly',
    retiredName: 'furious butterfly',
    survivor: 'jani_walker',
    dependants: [],
    shown: true,
  },
  {
    // The sailing set's second component is atomic, so a sailing legover is the
    // pixie eggbeater written two ways; the sourced name survives.
    retired: 'sailing_legover',
    retiredName: 'sailing legover',
    survivor: 'pixie_eggbeater',
    // The same-side form is built on legover with the sailing set, as the
    // retired row was, so nothing names the retired row as its base.
    dependants: [],
    shown: true,
  },
  {
    retired: 'atomic_symposium_whirl',
    retiredName: 'atomic symposium whirl',
    survivor: 'gary_coleman',
    dependants: [],
    shown: true,
  },
];

// The override a fold's retired name takes: a genuine structural name the
// survivor's page shows, or a hidden technical redirect.
function expectedOverride(f: (typeof FOLDS)[number]): string[] {
  if ('shown' in f && f.shown) return ['retype', 'structural', '1'];
  if ('oldName' in f && f.oldName) return ['retype', 'historical', '0'];
  if ('misleading' in f && f.misleading) return ['retype', 'suppressed', '0'];
  return ['retype', 'technical', '0'];
}

describe('identity folds: committed source outcomes', () => {
  // Defect caught: a retired decomposition loaded back beside its survivor.
  it('leaves no row and no correction behind for any retired name', () => {
    for (const f of FOLDS) {
      expect(additions.some(r => toSlug(r[0]) === f.retired), f.retired).toBe(false);
      expect(corrections.filter(r => toSlug(r[0]) === f.retired), f.retired).toEqual([]);
    }
  });

  // Defect caught: a retired name no longer carried on its survivor, so its
  // source is dropped and its address stops redirecting, or retyped to the
  // wrong class, so a hidden redirect prints on the page or a shown name hides.
  it('carries each retired name on its survivor, retyped for display or redirect', () => {
    for (const f of FOLDS) {
      const rows = [...additions, ...baseTricks].filter(r => toSlug(r[0]) === f.survivor);
      expect(rows.length, f.survivor).toBeGreaterThan(0);
      const carried = rows.flatMap(r => (r[4] ?? '').split('|').map(s => s.trim()));
      expect(carried, f.survivor).toContain(f.retiredName);
      const ov = aliasOverrides.find(r => r[0] === f.retired);
      expect(ov, `override for ${f.retired}`).toBeTruthy();
      expect([ov![1], ov![2], ov![3]], f.retired).toEqual(expectedOverride(f));
    }
  });

  // Defect caught: any trick, listed as a dependant or not, built on a retired
  // name, whose base then names a trick no row creates.
  it('builds no trick on a retired name', () => {
    const retired = new Set(FOLDS.map(f => f.retired));
    const lastBase = new Map<string, string>();
    for (const row of [...baseTricks, ...additions]) lastBase.set(toSlug(row[0]), row[2] ?? '');
    for (const r of corrections) if (r[1] === 'base_trick') lastBase.set(toSlug(r[0]), r[3]);
    expect(lastBase.size).toBeGreaterThan(0);
    const offenders = [...lastBase].filter(([, base]) => retired.has(toSlug(base)))
      .map(([slug, base]) => `${slug} -> ${base}`);
    expect(offenders).toEqual([]);
  });

  // Defect caught: a trick still built on a retired name, whose base then
  // names a trick no row creates.
  it('builds every dependant on the survivor, not the retired name', () => {
    const dependants = FOLDS.flatMap(f => f.dependants.map(d => [d, f.survivor] as const));
    expect(dependants.length).toBeGreaterThan(0);
    for (const [dependant, survivor] of dependants) {
      const row = additions.find(r => toSlug(r[0]) === dependant);
      const baseFix = corrections.filter(r => toSlug(r[0]) === dependant && r[1] === 'base_trick').at(-1);
      expect(toSlug(baseFix?.[3] ?? row?.[2] ?? ''), dependant).toBe(survivor);
    }
  });
});

describe('identity folds: the retired address redirects', () => {
  const { dbPath } = setTestEnv('3491');
  let createApp: Awaited<ReturnType<typeof importApp>>;

  beforeAll(async () => {
    const db = createTestDb(dbPath);
    for (const f of FOLDS) {
      insertFreestyleTrick(db, {
        slug: f.survivor, canonical_name: f.survivor, adds: '6',
        category: 'compound', review_status: 'expert_reviewed', is_active: 1,
      });
      const [, aliasType, display] = expectedOverride(f);
      insertFreestyleTrickAlias(db, f.retired, f.survivor, f.retiredName, {
        alias_type: aliasType, alias_display: display === '1' ? 1 : 0,
      });
    }
    db.close();
    createApp = await importApp();
  });

  afterAll(() => cleanupTestDb(dbPath));

  // Defect caught: a retired address that 404s or lands somewhere other than
  // its survivor.
  it('redirects every retired address one hop to its survivor', async () => {
    for (const f of FOLDS) {
      const res = await request(createApp()).get(`/freestyle/tricks/${f.retired}`);
      expect(res.status, f.retired).toBe(301);
      expect(res.headers.location, f.retired).toBe(`/freestyle/tricks/${f.survivor}`);
    }
  });

  // Defect caught: a genuine structural name of the trick searchable but missing
  // from its page, or a hidden redirect name printed there.
  it('shows a retired name on its survivor only when it is a shown name', async () => {
    const shownFolds = FOLDS.filter(f => 'shown' in f && f.shown === true);
    expect(shownFolds.length, 'a shown fold').toBeGreaterThan(0);
    expect(shownFolds.length, 'a hidden fold').toBeLessThan(FOLDS.length);
    for (const f of FOLDS) {
      const res = await request(createApp()).get(`/freestyle/tricks/${f.survivor}`);
      expect(res.status, f.survivor).toBe(200);
      const shown = 'shown' in f && f.shown === true;
      expect(res.text.toLowerCase().includes(f.retiredName), f.survivor).toBe(shown);
    }
  });
});
