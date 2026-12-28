/**
 * Integration tests for the old page address of a merged historical record.
 *
 * When two records prove to be one player, the duplicate is removed and its
 * results move to the kept record. A link made to the duplicate's page before
 * the merge must still reach the person, so the old address leads permanently
 * to the kept record's page, which then applies its own rules. An id that never
 * belonged to anyone is still not found.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import {
  insertMember,
  insertHistoricalPerson,
  insertHistoricalPersonRedirect,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3094');

let createApp: Awaited<ReturnType<typeof importApp>>;

const KEPT = 'hp-kept-player';
const RETIRED = 'hp-retired-duplicate';
const KEPT_CLAIMED = 'hp-kept-and-claimed';
const RETIRED_OF_CLAIMED = 'hp-retired-of-claimed';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertHistoricalPerson(db, { person_id: KEPT, person_name: 'Kept Player', country: 'PL' });
  insertHistoricalPerson(db, {
    person_id: KEPT_CLAIMED, person_name: 'Claimed Player', hof_member: 1, country: 'US',
  });
  insertMember(db, {
    id: 'mem-claims-kept',
    slug: 'claims_kept',
    display_name: 'Claimed Player',
    login_email: 'claims-kept@example.com',
    is_hof: 1,
  });
  db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?')
    .run(KEPT_CLAIMED, 'mem-claims-kept');
  insertHistoricalPersonRedirect(db, RETIRED, KEPT);
  insertHistoricalPersonRedirect(db, RETIRED_OF_CLAIMED, KEPT_CLAIMED);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /history/:personId for a record merged into another player', () => {
  it('leads permanently to the kept player, whose page a signed-out visitor can read', async () => {
    const old = await request(createApp()).get(`/history/${RETIRED}`);
    expect(old.status).toBe(301);
    expect(old.headers.location).toBe(`/history/${KEPT}`);

    const kept = await request(createApp()).get(old.headers.location);
    expect(kept.status).toBe(200);
    expect(kept.text).toContain('Kept Player');
  });

  it('reaches the member profile when an honored member holds the kept record', async () => {
    const old = await request(createApp()).get(`/history/${RETIRED_OF_CLAIMED}`);
    expect(old.status).toBe(301);
    const kept = await request(createApp()).get(old.headers.location);
    // Not permanent: the claim can end, and a browser keeps a 301 for good.
    expect(kept.status).toBe(303);
    expect(kept.headers.location).toBe('/members/claims_kept');
    expect((await request(createApp()).get(kept.headers.location)).status).toBe(200);
  });

  it('answers not found for an id that never belonged to anyone', async () => {
    const res = await request(createApp()).get('/history/hp-never-existed');
    expect(res.status).toBe(404);
  });
});
