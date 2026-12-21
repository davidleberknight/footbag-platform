/**
 * The real-claim builder registers a claimant under the legacy record's own real
 * name, so registration derives the profile slug from that name the way a genuine
 * registration does, rather than a synthetic id-based slug. This pins that a
 * record's real name registers cleanly and yields a name-derived, surname-bearing
 * slug -- the happy path the request-shape guards in build-claim.routes cannot
 * reach, and the exact step where the earlier digit-name and slug-surname failures
 * hid (both surfaced only through the operator's live crawl before this).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3437');

beforeAll(() => {
  const db = createTestDb(dbPath);
  db.close();
});

afterAll(() => cleanupTestDb(dbPath));

describe('real-claim builder registration', () => {
  it('registers under a record real name and derives a name-based, surname-bearing slug', async () => {
    // Dynamic imports so db.ts binds to this file's test DB. A static src/ import
    // would run before setTestEnv (hoisted), binding the db layer to the setup-env
    // ':memory:' default and reading an empty database.
    const { insertLegacyMember } = await import('../fixtures/factories');
    const { identityAccessService } = await import('../../src/services/identityAccessService');
    const { slugifyForTag } = await import('../../src/services/slugify');
    const { db } = await import('../../src/db/db');

    const realName = 'Regression Claimant';
    insertLegacyMember(db, { legacy_member_id: '900001', real_name: realName });

    // Mirror the builder's register call: the record's real name, no slug supplied,
    // so registration derives the slug itself.
    const result = await identityAccessService.registerMember(
      'real_claim_900001@personas.test',
      'real-claim-registration-probe-pw',
      'real-claim-registration-probe-pw',
      'Regression',
      'Claimant',
      realName,
      '127.0.0.1',
      true,
    );
    expect(result).toBeTruthy();

    const row = db
      .prepare('SELECT slug FROM members WHERE display_name = ?')
      .get(realName) as { slug: string } | undefined;
    expect(row?.slug).toBe(slugifyForTag(realName));
    // validateSlug requires the slug to contain the surname; a numeric-id slug did not.
    expect(row?.slug).toContain('claimant');
  });

  it('registers a record whose legal name is unset, using the name the import does carry', async () => {
    // A mirror-derived import carries the person on the canonical historical-person
    // row and the roster display name, and leaves the legal name unset. The builder
    // has to register such a record rather than refuse it, or no real record is
    // claimable on a dataset built without the member export.
    const { insertLegacyMember, insertHistoricalPerson } = await import('../fixtures/factories');
    const { buildRealClaimJourney } = await import('../../src/testkit/realClaimJourney');
    const { slugifyForTag } = await import('../../src/services/slugify');
    const { db } = await import('../../src/db/db');

    const personName = 'Rostered Honoree';
    insertHistoricalPerson(db, { legacy_member_id: '900002', person_name: personName });
    // Overwrite the stub the historical person auto-created, so the record matches
    // an import that never supplied a legal name.
    insertLegacyMember(db, {
      legacy_member_id: '900002',
      real_name: null,
      display_name: personName,
      birth_date: '1971-04-05',
      import_source: 'mirror',
    });

    const built = await buildRealClaimJourney('900002');
    expect(built.claimedLegacy).toBe(true);
    expect(built.slug).toBe(slugifyForTag(personName));

    const row = db
      .prepare('SELECT display_name, slug FROM members WHERE login_email = ?')
      .get('real_claim_900002@personas.test') as { display_name: string; slug: string } | undefined;
    expect(row?.display_name).toBe(personName);
    expect(row?.slug).toBe(slugifyForTag(personName));
  });

  it('refuses a record nothing could prove, before registering anyone', async () => {
    const { insertLegacyMember } = await import('../fixtures/factories');
    const { buildRealClaimJourney } = await import('../../src/testkit/realClaimJourney');
    const { db } = await import('../../src/db/db');
    insertLegacyMember(db, { legacy_member_id: '900003', real_name: 'Unproven Claimant' });

    await expect(buildRealClaimJourney('900003')).rejects.toMatchObject({ kind: 'no_proof' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM members WHERE login_email = ?')
      .get('real_claim_900003@personas.test')).toEqual({ n: 0 });
  });
});
