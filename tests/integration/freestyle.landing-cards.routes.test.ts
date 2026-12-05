/**
 * Integration tests for the /freestyle landing destination cards.
 *
 * Contract: the Trick Dictionary and Trick Records cards render only when
 * the underlying data exists. With an empty database the cards are omitted
 * entirely. The populated case (cards present with their links) is covered by the
 * portal route tests, which seed tricks and records.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3993');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle with no tricks or records loaded', () => {
  it('omits the gated Trick Dictionary, Search and Trick Records tiles entirely', async () => {
    const res = await page('/freestyle');
    expect(res.status).toBe(200);
    // Found by link target, not tile label, so a reworded tile cannot make
    // this pass while the empty tile still renders. Search has nothing to
    // find in an empty dictionary, so its tile is gated with the dictionary's.
    expect(res.text).not.toContain('href="/freestyle/tricks"');
    expect(res.text).not.toContain('href="/freestyle/search"');
    expect(res.text).not.toContain('href="/freestyle/records"');
  });

  it('still renders the always-available banner destinations', async () => {
    const res = await page('/freestyle');
    expect(res.text).toContain('href="/freestyle/glossary"');
    expect(res.text).toContain('href="/freestyle/concepts"');
    expect(res.text).toContain('href="/freestyle/competition"');
  });
});
