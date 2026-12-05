/**
 * The beginner freestyle lesson introduces the Mirage: the bag returns to the
 * toe that set it and the circling (dexterity) leg does not make the catch.
 * This renders the page and asserts it never tells a beginner the Mirage is
 * caught on the opposite foot.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3987');

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  createTestDb(dbPath);
  createApp = await importApp();
});

afterAll(() => {
  cleanupTestDb(dbPath);
});

describe('GET /freestyle/start Mirage beginner copy', () => {
  it('does not tell a beginner the Mirage catches on the opposite foot', async () => {
    const res = await page('/freestyle/start');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/opposite[- ](toe|foot)/i);
  });
});
