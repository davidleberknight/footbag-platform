/**
 * Barraging is a historical name for the Furious set, not a set or modifier of
 * its own. Its old standalone URLs redirect permanently, one hop, to the Furious
 * set page; and the operators page never presents barraging as a scored +1
 * operator.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import { seedStagedSets } from '../fixtures/stagedSets';
import {
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3782');
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedStagedSets(db);
  // Furious is the canonical two-dex, +2 set. Seed the modifier and one
  // representative Furious-based trick so the set page renders populated.
  insertFreestyleTrickModifier(db, {
    slug: 'furious', modifier_name: 'furious', add_bonus: 2, add_bonus_rotational: 2,
    modifier_type: 'set', notes: 'Furious is the canonical two-dex uptime set (+2).',
  });
  insertFreestyleTrick(db, {
    slug: 'baroque', canonical_name: 'baroque', adds: '5',
    base_trick: 'osis', trick_family: 'osis', category: 'compound',
    operational_notation: 'CLIP > OP IN [DEX] > SAME IN [DEX] > OP TOE [DEL]',
    review_status: 'expert_reviewed', is_active: 1,
  });
  insertFreestyleTrickModifierLink(db, 'baroque', 'furious');
  // A Furious compound once named for the Barraging set. Its former name stays
  // as a hidden historical alias, which search and redirect still resolve.
  insertFreestyleTrick(db, {
    slug: 'furious_mirage', canonical_name: 'furious mirage', adds: '4',
    base_trick: 'mirage', trick_family: 'mirage', category: 'compound',
    operational_notation: 'CLIP > OP IN [DEX] > SAME IN [DEX] > OP TOE [DEL]',
    review_status: 'expert_reviewed', is_active: 1,
  });
  insertFreestyleTrickModifierLink(db, 'furious_mirage', 'furious');
  insertFreestyleTrickAlias(db, 'barraging_mirage', 'furious_mirage', 'barraging mirage', {
    alias_type: 'historical', alias_display: 0,
  });
  // Deliberately DO NOT seed a standalone 'barraging' trick or modifier row:
  // the pipeline retires it, so the redirect must fire without any such row.
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

const FURIOUS = '/freestyle/sets/furious';

describe('Barraging retirement: redirect to the Furious set', () => {
  // Barraging names exactly one canonical set (Furious), so its set route
  // redirects to the Furious set page too, not to the glossary. (Miraging, with
  // no single canonical set, keeps its glossary redirect.)
  // Defect caught: an old barraging link that 404s, renders a standalone
  // barraging page, chains a second redirect, or lands on the glossary.
  it('every resolvable barraging route reaches Furious in one hop', async () => {
    for (const route of ['/freestyle/modifier/barraging', '/freestyle/tricks/barraging', '/freestyle/sets/barraging']) {
      const res = await page(route);
      expect(res.status, `${route} status`).toBe(301);
      expect(res.headers['location'], `${route} target`).toBe(FURIOUS);
      const dest = await page(res.headers['location']!);
      expect(dest.status, `${route} destination one-hop 200`).toBe(200);
    }
  });
});

describe('Barraging retirement: no standalone identity or stale copy', () => {
  // Defect caught: the operators page scoring barraging as a +1 operator.
  it('the operators page shows no +1 barraging rule', async () => {
    const res = await page('/freestyle/operators');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/[Bb]arraging[\s\S]{0,40}\+1/);
  });

  // The operators sub-route was never a route family, so it stays a 404; no route
  // family is invented for it.
  it('the operators sub-route for barraging is not exposed', async () => {
    const res = await page('/freestyle/operators/barraging');
    expect(res.status).toBe(404);
  });
});

describe('Barraging retirement — search behavior (active tricks only)', () => {
  // The freestyle search product indexes active tricks (plus displayed aliases
  // and family pages), never sets. Furious is an intentionally-inactive set row,
  // so search cannot return it; searching "barraging" surfaces the Furious
  // compounds through their former barraging names, and never a standalone
  // barraging identity.
  it('surfaces a Furious compound by its former barraging name, not a standalone barraging', async () => {
    const res = await request(await createApp()).get('/freestyle/search').query({ q: 'barraging' });
    expect(res.status).toBe(200);
    // A visitor searching the old name still finds the renamed trick.
    expect(res.text).toContain('/freestyle/tricks/furious_mirage');
    // No standalone barraging trick result (the closing quote pins the exact slug).
    expect(res.text).not.toContain('href="/freestyle/tricks/barraging"');
  });
});

describe('Barraging compound rename — old trick URLs', () => {
  // A bookmark or outside link to a trick under its former barraging name must
  // land on the renamed Furious trick, not a 404.
  it('redirects a former barraging trick slug to its Furious trick in one hop', async () => {
    const res = await request(await createApp()).get('/freestyle/tricks/barraging_mirage');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/freestyle/tricks/furious_mirage');
  });
});
