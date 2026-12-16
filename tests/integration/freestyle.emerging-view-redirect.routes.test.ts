/**
 * Emerging-view redirect: routes.
 *
 * ?view=emerging redirects permanently to /freestyle/observational (the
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
  it('redirects to /freestyle/observational with status 301', async () => {
    const res = await page('/freestyle/tricks?view=emerging');
    expect(res.status).toBe(301);
    expect(res.headers['location']).toBe('/freestyle/observational');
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
