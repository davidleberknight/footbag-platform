/**
 * Freestyle Concepts set-taxonomy home.
 *
 * Timing & Sets is the home for set vocabulary, not Operators & Modifiers,
 * which carries no copies of the set definitions.
 *
 * Set role is a function of a movement's structure, not a timing instant: a set
 * realization performs the dex as part of the launch, a standalone realization
 * performs it after the launch. Both single-home definitions live in Timing &
 * Sets, and no public Concepts sentence presents miraging or illusioning as a
 * reusable modifier or scored operator.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import { insertFreestyleTrick } from '../fixtures/factories';

const { dbPath } = setTestEnv('3616');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertFreestyleTrick(db, { slug: 'whirl', canonical_name: 'whirl', adds: '3', base_trick: 'whirl', trick_family: 'whirl', category: 'dex', is_active: 1 });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

async function concepts(): Promise<string> {
  const res = await page('/freestyle/concepts');
  expect(res.status).toBe(200);
  return res.text;
}

/** The definition that follows the term anchored at `id`, up to its closing tag. */
function termEntry(text: string, id: string): string {
  const start = text.indexOf(`id="${id}"`);
  expect(start, id).toBeGreaterThan(-1);
  return text.slice(start, text.indexOf('</dd>', start));
}

describe('GET /freestyle/concepts — Timing & Sets is the set-vocabulary home', () => {
  // Defect caught: a set-role definition leaves Timing & Sets, so the deep
  // links to it land elsewhere, or the standalone role is taught under the
  // set role's names (Quantum, Atomic), which is the wrong movement.
  it('anchors the set and both role definitions in Timing & Sets, and keeps the set-role names off the standalone role', async () => {
    const text = await concepts();
    const timingIdx = text.indexOf('id="section-timing-sets"');
    const modifiersIdx = text.indexOf('id="section-modifiers"');
    const timingChapter = text.slice(timingIdx, modifiersIdx);
    for (const anchor of ['term-set', 'term-set-realization', 'term-standalone-realization']) {
      expect(timingChapter).toContain(`id="${anchor}"`);
    }
    const standalone = termEntry(text, 'term-standalone-realization');
    expect(standalone).not.toMatch(/Quantum|Atomic/);
  });

  it('never presents miraging or illusioning as a reusable modifier or scored operator', async () => {
    const text = await concepts();
    // No sentence places either name immediately before "modifier"/"operator"
    // (the presenting-as-operator shape) or after them.
    expect(text).not.toMatch(/(illusioning|miraging)\s+(modifier|operator)/i);
    expect(text).not.toMatch(/(modifier|operator)\s+(illusioning|miraging)/i);
  });

  it('Operators & Modifiers does not carry its own copies of the set definitions', async () => {
    const text = await concepts();
    const modifiersIdx = text.indexOf('id="section-modifiers"');
    const familiesIdx = text.indexOf('id="section-families"');
    expect(modifiersIdx).toBeGreaterThan(0);
    const modifiersChapter = familiesIdx > modifiersIdx ? text.slice(modifiersIdx, familiesIdx) : text.slice(modifiersIdx);
    for (const anchor of ['term-set', 'term-set-realization', 'term-standalone-realization']) {
      expect(modifiersChapter).not.toContain(`id="${anchor}"`);
    }
  });
});
