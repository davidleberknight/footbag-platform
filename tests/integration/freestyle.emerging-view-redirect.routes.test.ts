/**
 * Emerging-view redirect: routes.
 *
 * ?view=emerging redirects permanently to /freestyle/emerging-vocabulary (the
 * dedicated Emerging Vocabulary page); any other unknown view renders the
 * default ADD view.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';

const { dbPath } = setTestEnv('3182');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('/freestyle/tricks?view=emerging redirect', () => {
  // Defect caught: an old Emerging Vocabulary link landing on the ADD view
  // instead of the page that replaced it.
  it('redirects to /freestyle/emerging-vocabulary with status 301', async () => {
    const res = await page('/freestyle/tricks?view=emerging');
    expect(res.status).toBe(301);
    expect(res.headers['location']).toBe('/freestyle/emerging-vocabulary');
  });

  // Defect caught: a shared link to the page's former address breaking, or
  // losing the filter it carried.
  it('moves the former address permanently, keeping the query', async () => {
    const plain = await page('/freestyle/observational');
    expect(plain.status).toBe(301);
    expect(plain.headers['location']).toBe('/freestyle/emerging-vocabulary');
    const filtered = await page('/freestyle/observational?status=open&q=a%20b');
    expect(filtered.status).toBe(301);
    expect(filtered.headers['location']).toBe('/freestyle/emerging-vocabulary?status=open&q=a%20b');
    expect((await page('/freestyle/emerging-vocabulary')).status).toBe(200);
  });

  // Defect caught: the redirect widened to every unknown view, so a mistyped
  // view sends a visitor away from the dictionary.
  it('renders an unknown view as the dictionary, with no redirect', async () => {
    const res = await page('/freestyle/tricks?view=garbage');
    expect(res.status).toBe(200);
    expect(res.headers['location']).toBeUndefined();
    expect(res.text).toContain('class="trick-view-toggle"');
  });
});
