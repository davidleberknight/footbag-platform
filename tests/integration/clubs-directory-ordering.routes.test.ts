/**
 * The club directory is a discovery surface, not just an archive. Within a
 * country, clubs with known leaders, then clubs members have joined here, sort
 * ahead of dormant "Needs update" records and deactivated "Historical club"
 * records, so a visitor browsing "find a club near you" meets live clubs first
 * while archival records stay listed and searchable, just lower. Names from the
 * old site's lists are not activity: a club with only those ranks as dormant.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  completeOnboarding,
  insertClub,
  insertHistoricalPerson,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertMember,
  insertMemberClubAffiliation,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3105');

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // A live club a member joined here, named so it sorts LAST alphabetically.
  // Real (non-fixture) ids so every club appears in the public directory.
  const liveId = insertClub(db, { id: 'club-zeta-live', name: 'Zeta Live Club', country: 'USA', publiclyVisible: true });
  insertMember(db, { id: 'dir-order-member', slug: 'dir_order_member', login_email: 'dir-order-member@example.com' });
  completeOnboarding(db, 'dir-order-member');
  insertMemberClubAffiliation(db, 'dir-order-member', liveId);

  // A club with a name from the old site's list and nobody who joined here,
  // named to sort between the other two.
  const oldNamesId = insertClub(db, { id: 'club-beta-old', name: 'Beta Old Names Club', country: 'USA', publiclyVisible: true });
  insertLegacyPersonClubAffiliation(db, {
    historical_person_id: insertHistoricalPerson(db, { person_id: 'dir-order-person', person_name: 'Dir Member' }),
    legacy_club_candidate_id: insertLegacyClubCandidate(db, {
      legacy_club_key: 'legacy_dir_order',
      display_name: 'Beta Old Names Club',
      mapped_club_id: oldNamesId,
    }),
    resolution_status: 'confirmed_current',
    resolved_club_id: oldNamesId,
  });

  // A dormant record (active row, no leaders, no members), named to sort FIRST
  // alphabetically. Discovery order must still place the live club above it.
  insertClub(db, { id: 'club-alpha-dormant', name: 'Alpha Dormant Club', country: 'USA', publiclyVisible: true });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /clubs/usa — discovery ordering', () => {
  it('places a live club above an alphabetically-earlier dormant record', async () => {
    const res = await request(await createApp()).get('/clubs/usa');
    expect(res.status).toBe(200);
    const live = res.text.indexOf('Zeta Live Club');
    const dormant = res.text.indexOf('Alpha Dormant Club');
    expect(live).toBeGreaterThan(-1);
    expect(dormant).toBeGreaterThan(-1);
    // Live-with-activity precedes the dormant record despite reverse alpha order,
    // and the dormant record is still present (searchable, not hidden).
    expect(live).toBeLessThan(dormant);
  });

  // Defect caught: unconfirmed names from the old site lift a club nobody has
  // joined over one with nothing recorded, as if it were known to be live.
  it('ranks a club with only old-site names among the dormant ones, alphabetically', async () => {
    const res = await request(await createApp()).get('/clubs/usa');
    const order = [...res.text.matchAll(/data-club-id="([^"]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['club-zeta-live', 'club-alpha-dormant', 'club-beta-old']);
  });
});
