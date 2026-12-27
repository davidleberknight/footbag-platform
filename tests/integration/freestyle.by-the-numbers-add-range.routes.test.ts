/**
 * GET /freestyle/by-the-numbers: the ADD card has one bar for every ADD value the
 * dictionary's tricks hold, lowest first, however low or high the value. Its bars
 * together count every trick that has an ADD.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3218');

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { insertFreestyleTrick } from '../fixtures/factories';

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const seeded: Array<[string, string]> = [
    ['zz_ten', '10'], ['zz_two_a', '2'], ['zz_two_b', '2'], ['zz_nine', '9'], ['zz_zero', '0'],
    ['zz_twelve', '12'], ['zz_unscored', ''],
  ];
  for (const [slug, adds] of seeded) {
    insertFreestyleTrick(db, { slug, canonical_name: slug.replace(/_/g, ' '), adds, is_active: 1 });
  }
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle/by-the-numbers: the ADD card', () => {
  // Defect caught: a trick scored below the lowest or above the highest value the
  // chart expects is left out, so the bars add up to fewer tricks than there are.
  it('draws a bar for every ADD value present, lowest first', async () => {
    const res = await request(createApp()).get('/freestyle/by-the-numbers');
    expect(res.status).toBe(200);
    const at = res.text.indexOf('<a class="by-numbers-card" href="/freestyle/tricks?view=add">');
    const card = res.text.slice(at, res.text.indexOf('</a>', at));
    const bars = [...card.matchAll(/by-numbers-bar-label">([^<]+)<[\s\S]*?by-numbers-bar-count">(\d+)</g)]
      .map((m) => `${m[1]}=${m[2]}`);
    expect(bars).toEqual(['0=1', '2=2', '9=1', '10=1', '12=1']);
  });
});
