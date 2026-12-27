/**
 * The Trick Dictionary lists every active trick, complete or not, and only
 * tricks.
 *
 * An active trick whose ADD is empty is still reached from the ADD view: a last
 * level of its own, offered as a chip and opened at its own address like every
 * other level, and gone when no such trick exists. The set and modifier views
 * leave out a row that is a set, an operator or a modifier, and never offer or
 * link a group that holds nothing else. A browse heading links to the operators
 * page only where that page has an entry to land on.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import request from 'supertest';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedStagedFamilies } from '../fixtures/stagedFamilies';
import {
  insertFreestyleOperator, insertFreestyleTrick, insertFreestyleTrickModifier, insertFreestyleTrickModifierLink,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7642');
const NO_ADD_URL = '/freestyle/tricks?view=add&add=none';
let db: BetterSqlite3.Database;
let createApp: Awaited<ReturnType<typeof importApp>>;
const get = async (url: string) => request(await createApp()).get(url);
const html = async (url: string): Promise<string> => {
  const res = await get(url);
  expect(res.status, url).toBe(200);
  return res.text;
};

/** The trick rows on a page, in order. */
const tricksOn = (page: string): string[] =>
  [...page.matchAll(/data-trick-slug="([^"]+)"/g)].map((m) => m[1]!);
/** The chips of a jump bar: label, and the link (null for the one on screen). */
function chips(page: string, label: string): { label: string; href: string | null }[] {
  const nav = new RegExp(`aria-label="${label}">([\\s\\S]*?)</nav>`).exec(page)?.[1] ?? '';
  return [...nav.matchAll(/<a href="([^"]+)">([^<]+)<\/a>|<span aria-current="page"[^>]*>([^<]+)<\/span>/g)]
    .map((m) => ({ label: m[2] ?? m[3]!, href: m[1]?.replace(/&amp;/g, '&').replace(/&#x3D;/g, '=') ?? null }));
}
/** Clears a trick's ADD, as the trick editor stores an emptied field. */
const clearAdd = (slug: string): void => {
  db.prepare('UPDATE freestyle_tricks SET adds = NULL WHERE slug = ?').run(slug);
};

beforeAll(async () => {
  db = createTestDb(dbPath);
  seedStagedFamilies(db);
  const trick = (slug: string, adds: string, o: Parameters<typeof insertFreestyleTrick>[1] = {}): void => {
    insertFreestyleTrick(db, {
      slug, canonical_name: slug.replace(/_/g, ' '), adds, base_trick: 'whirl', trick_family: 'whirl',
      category: 'compound', review_status: 'curated', is_active: 1, ...o,
    });
  };
  trick('whirl', '3');
  trick('quiet_whirl', '4');
  trick('zeta_whirl', '4');
  trick('alpha_mirage', '4', { base_trick: 'mirage', trick_family: 'mirage' });
  trick('held_whirl', '4', { is_active: 0, review_status: 'pending' });

  for (const slug of ['ducking', 'diving', 'gyro', 'symposium']) {
    insertFreestyleTrickModifier(db, { slug, modifier_name: slug, modifier_type: 'body' });
  }
  for (const slug of ['pixie', 'fairy']) {
    insertFreestyleTrickModifier(db, { slug, modifier_name: slug, modifier_type: 'set' });
  }
  // A set-kind and a modifier-kind row that carry links, beside a real trick.
  trick('launch_row', '1', { trick_kind: 'operator' });
  trick('body_row', '1', { trick_kind: 'modifier', category: 'dex' });
  insertFreestyleTrickModifierLink(db, 'launch_row', 'pixie');
  insertFreestyleTrickModifierLink(db, 'zeta_whirl', 'pixie', 1);
  insertFreestyleTrickModifierLink(db, 'body_row', 'ducking');
  insertFreestyleTrickModifierLink(db, 'zeta_whirl', 'ducking', 2);
  // A set and a modifier that only such rows carry.
  insertFreestyleTrickModifierLink(db, 'launch_row', 'fairy', 2);
  insertFreestyleTrickModifierLink(db, 'body_row', 'diving', 2);

  // Two modifiers a trick carries: one in a group the operators page draws, one
  // in the group it leaves out.
  insertFreestyleTrickModifierLink(db, 'quiet_whirl', 'gyro', 1);
  insertFreestyleTrickModifierLink(db, 'quiet_whirl', 'symposium', 2);
  insertFreestyleOperator(db, { slug: 'gyro', name: 'Gyro', page_group: 'body-rotation', page_order: 1 });
  insertFreestyleOperator(db, { slug: 'symposium', name: 'Symposium', page_group: 'provisional-historical', page_order: 1 });
  createApp = await importApp();
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

describe('active tricks with no ADD', () => {
  // Defect caught: an empty level is offered, or an address answers with
  // nothing on it, while every trick has its ADD.
  it('offers no such level, and answers not found at its address, while every trick has an ADD', async () => {
    expect(chips(await html('/freestyle/tricks'), 'Browse by ADD level').map((c) => c.label)).toEqual(['3 ADD', '4 ADD']);
    expect((await get(NO_ADD_URL)).status).toBe(404);
  });

  // Defect caught: a trick whose ADD a curator cleared is on no browse view.
  it('lists them last, alphabetically, as a level of its own', async () => {
    clearAdd('quiet_whirl');
    clearAdd('alpha_mirage');
    try {
      const first = await html('/freestyle/tricks');
      const offered = chips(first, 'Browse by ADD level');
      expect(offered.map((c) => c.label)).toEqual(['3 ADD', '4 ADD', 'Tricks Without an ADD']);
      expect(offered.at(-1)!.href).toBe(NO_ADD_URL);
      expect(tricksOn(first)).toEqual(['whirl']);

      const page = await html(offered.at(-1)!.href!);
      expect(tricksOn(page)).toEqual(['alpha_mirage', 'quiet_whirl']);
      expect(page).toMatch(/<h2>Tricks Without an ADD<\/h2>\s*<span class="section-count">2 tricks<\/span>/);
      expect(chips(page, 'Browse by ADD level').at(-1)).toEqual({ label: 'Tricks Without an ADD', href: null });
      expect(page).toMatch(/aria-label="Breadcrumb">[\s\S]*?href="\/freestyle\/tricks"[\s\S]*?<\/nav>/);
      expect(page).not.toMatch(/\b(null|undefined|NaN|none) ADD\b/);
      // The numbered levels no longer hold them.
      expect(tricksOn(await html('/freestyle/tricks/4'))).toEqual(['zeta_whirl']);
    } finally {
      db.prepare("UPDATE freestyle_tricks SET adds = '4' WHERE slug IN ('quiet_whirl', 'alpha_mirage')").run();
    }
  });

  // Defect caught: a family's filtered list drops its trick with no ADD, or its
  // chip leaves the family.
  it('lists them last inside one family, and only that family\'s', async () => {
    clearAdd('quiet_whirl');
    clearAdd('alpha_mirage');
    try {
      const page = await html('/freestyle/tricks?family=whirl');
      expect(tricksOn(page)).toEqual(['whirl', 'zeta_whirl', 'quiet_whirl']);
      const last = chips(page, 'Browse by ADD level').at(-1)!;
      expect(last.label).toBe('Tricks Without an ADD');
      expect(last.href).toMatch(/^#/);
      expect(page).toContain(`id="${last.href!.slice(1)}"`);
    } finally {
      db.prepare("UPDATE freestyle_tricks SET adds = '4' WHERE slug IN ('quiet_whirl', 'alpha_mirage')").run();
    }
  });

  // Defect caught: a stray add= value turns a working page into an error.
  it('opens the lowest level for any other add value', async () => {
    expect(tricksOn(await html('/freestyle/tricks?view=add&add=banana'))).toEqual(['whirl']);
  });
});

describe('the set and modifier views hold only tricks', () => {
  // Defect caught: a set's or a modifier's own row reads as a trick.
  it.each([
    ['/freestyle/tricks?view=set&set=pixie'],
    ['/freestyle/tricks?view=modifier&modifier=ducking'],
  ])('%s lists the trick and not the set or modifier row', async (url) => {
    expect(tricksOn(await html(url))).toEqual(['zeta_whirl']);
  });

  // Defect caught: a group left with no trick is offered as an empty page, or
  // linked from a page that then leads to not found.
  it('gives no group, and no link to one, where only such rows carry it', async () => {
    expect(chips(await html('/freestyle/tricks?view=set'), 'Browse by set').map((c) => c.label)).toEqual(['Pixie']);
    expect(chips(await html('/freestyle/tricks?view=modifier'), 'Browse by modifier').map((c) => c.label))
      .toEqual(expect.not.arrayContaining(['Diving']));
    expect((await get('/freestyle/tricks?view=set&set=fairy')).status).toBe(404);
    expect((await get('/freestyle/tricks?view=modifier&modifier=diving')).status).toBe(404);
    for (const url of ['/freestyle/operators', '/freestyle/modifier/diving', '/freestyle/tricks?family=whirl']) {
      const page = await html(url);
      expect(page, url).not.toMatch(/modifier(=|&#x3D;)diving/);
      expect(page, url).not.toMatch(/set(=|&#x3D;)fairy/);
    }
  });
});

describe('operators page links from the modifier view', () => {
  // Defect caught: a heading links to a place the operators page does not have.
  it('links a heading only where the operators page has that entry', async () => {
    const operators = await html('/freestyle/operators');
    expect(operators).toContain('id="operator-gyro"');
    expect(operators).not.toContain('id="operator-symposium"');
    expect(await html('/freestyle/tricks?view=modifier&modifier=gyro')).toContain('/freestyle/operators#operator-gyro"');
    expect(await html('/freestyle/tricks?view=modifier&modifier=symposium')).not.toContain('#operator-symposium');
  });
});
