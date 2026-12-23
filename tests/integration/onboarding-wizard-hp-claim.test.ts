/**
 * Integration tests for direct historical-person (HP) claim through
 * the /history/:personId/claim surface. Covers surname-match gate,
 * first-name-variant warning, surname-mismatch rejection, HP already
 * claimed by another member, transitive legacy claim through HP
 * back-link, and deceased-HP-does-not-affect-member invariant.
 *
 * User story anchors: M_Claim_Legacy_Account, M_Complete_Onboarding_Wizard.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertLegacyMember,
  insertHistoricalPerson,
  insertOnboardingTask,
  insertGivenNameVariant,
  createTestSessionJwt,
} from '../fixtures/factories';
import { ValidationError } from '../../src/services/serviceErrors';

const { dbPath } = setTestEnv('3211');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/memberOnboardingService').memberOnboardingService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let identitySvc: typeof import('../../src/services/identityAccessService').identityAccessService;

beforeAll(async () => {
  db = createTestDb(dbPath);
  // The curated nickname pair that lets a Bob reach a Robert's record; without
  // it a different first name reaches nothing.
  insertGivenNameVariant(db, { short_form_normalized: 'bob', long_form_normalized: 'robert' });
  createApp = await importApp();
  const mod = await import('../../src/services/memberOnboardingService');
  svc = mod.memberOnboardingService;
  const idMod = await import('../../src/services/identityAccessService');
  identitySvc = idMod.identityAccessService;
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

// The out-of-wizard historical-person claim surface is reached only after
// onboarding completes, so members that exercise it have personal_details on
// file. Inserts a member with that prerequisite already met.
function insertMemberReady(dbh: BetterSqlite3.Database, o: Parameters<typeof insertMember>[1] = {}): string {
  const id = insertMember(dbh, { onboarding: 'none', ...o });
  insertOnboardingTask(dbh, id, 'personal_details', 'completed');
  return id;
}

function getMember(memberId: string) {
  return db.prepare('SELECT * FROM members WHERE id = ?').get(memberId) as Record<string, unknown> | undefined;
}

function getTierGrants(memberId: string) {
  return db.prepare(
    "SELECT * FROM member_tier_grants WHERE member_id = ? ORDER BY created_at",
  ).all(memberId) as Array<Record<string, unknown>>;
}

// A missing row reads as pending, as the wizard itself reads it.
function getTaskState(memberId: string, taskType: string): string {
  const row = db.prepare(
    'SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = ?',
  ).get(memberId, taskType) as { state: string } | undefined;
  return row?.state ?? 'pending';
}

function countAuditEntries(memberId: string, actionType: string): number {
  return (db.prepare(
    "SELECT COUNT(*) AS c FROM audit_entries WHERE actor_member_id = ? AND action_type = ?",
  ).get(memberId, actionType) as { c: number }).c;
}

// A claimant confirming a record is still a prospective member, so the claim
// is held on their own claim-step row: the step is answered, but no link, tier
// grant or claim audit row exists yet. One landing early would give a
// prospective member another person's record before they finished joining.
function expectClaimHeld(memberId: string, personId: string): void {
  const member = getMember(memberId)!;
  expect(member.historical_person_id).toBeNull();
  expect(member.legacy_member_id).toBeNull();
  expect(getTierGrants(memberId).filter((g) => g.reason_code === 'legacy.claim_tier_grant')).toHaveLength(0);
  expect(countAuditEntries(memberId, 'claim.historical_person')).toBe(0);
  expect(getTaskState(memberId, 'legacy_claim')).toBe('completed');
  const held = db.prepare(
    "SELECT answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'legacy_claim'",
  ).get(memberId) as { answer_json: string | null };
  expect(JSON.parse(held.answer_json ?? 'null')?.claim?.target?.recordId).toBe(personId);
}

// Confirm a record, which holds the claim, then answer the last onboarding
// step through the wizard, which completes onboarding and lands the claim.
async function claimThroughOnboarding(memberId: string, personId: string): Promise<void> {
  const res = await request(createApp())
    .post(`/history/${personId}/claim/confirm`)
    .set('Cookie', cookieFor(memberId))
    .type('form')
    .send({});
  expect(res.status).toBe(303);
  expect(res.headers.location).toBe('/register/wizard/club_affiliations');
  expectClaimHeld(memberId, personId);
  const done = await request(createApp())
    .post('/register/wizard/club_affiliations/none')
    .set('Cookie', cookieFor(memberId))
    .type('form')
    .send({});
  expect(done.status).toBe(303);
}

// ── Direct HP claim with surname match ───────────────────────────────────────

describe('direct HP claim: surname match succeeds', () => {
  it('POST /history/:personId/claim/confirm holds the claim, which sets historical_person_id and emits audit once onboarding completes', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_ok_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-ok-${stamp}@example.com`,
      real_name: 'Alice Smith',
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Alice Smith',
      country: 'US',
      first_year: 2003,
    });

    await claimThroughOnboarding(memberId, personId);

    const member = getMember(memberId)!;
    expect(member.historical_person_id).toBe(personId);
    expect(countAuditEntries(memberId, 'claim.historical_person')).toBe(1);
    expect(getTaskState(memberId, 'legacy_claim')).toBe('completed');
  });

  it('HP-sourced country fills empty member country', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_country_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-country-${stamp}@example.com`,
      real_name: 'Bob Jones',
      city: null, region: null, country: null,
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Bob Jones',
      country: 'NZ',
    });

    await claimThroughOnboarding(memberId, personId);

    const member = getMember(memberId)!;
    // The record spells the country as an ISO code; the claim merge holds
    // imported location to the same rules the member's own forms apply, so the
    // member row carries the one name the picker offers.
    expect(member.country).toBe('New Zealand');
  });

  it('HP HoF flag merges onto member via OR semantics', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_hof_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-hof-${stamp}@example.com`,
      real_name: 'Carol Lee',
      is_hof: 0,
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Carol Lee',
      hof_member: 1,
    });

    await claimThroughOnboarding(memberId, personId);

    const member = getMember(memberId)!;
    expect(member.is_hof).toBe(1);

    const grants = getTierGrants(memberId);
    const claimGrant = grants.find((g) => g.reason_code === 'legacy.claim_tier_grant');
    expect(claimGrant).toBeDefined();
    expect(claimGrant!.new_tier_status).toBe('tier2');
  });

  it('HP first_year fills empty member first_competition_year', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_year_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-year-${stamp}@example.com`,
      real_name: 'Dan Park',
      first_competition_year: null,
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Dan Park',
      first_year: 1998,
    });

    await claimThroughOnboarding(memberId, personId);

    const member = getMember(memberId)!;
    expect(member.first_competition_year).toBe(1998);
  });

  it('a record older than the year the member gave replaces it once onboarding completes', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_year_win_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-year-win-${stamp}@example.com`,
      real_name: 'Eve Fox',
      first_competition_year: 2010,
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Eve Fox',
      first_year: 1995,
    });

    await claimThroughOnboarding(memberId, personId);

    const member = getMember(memberId)!;
    expect(member.first_competition_year).toBe(1995);
  });
});

// ── First-name variant warning ───────────────────────────────────────────────

describe('first-name variant warning', () => {
  it('GET claim page shows firstNameWarning when first names differ (Bob vs Robert)', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_fnw_${stamp}`,
      login_email: `hp-fnw-${stamp}@example.com`,
      real_name: 'Bob Smith',
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Robert Smith',
    });

    const res = await request(createApp())
      .get(`/history/${personId}/claim`)
      .set('Cookie', cookieFor(memberId));

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/name.*vari|different.*first.*name|first.*name.*warning/i);
  });

  it('claim still succeeds when first names differ but surnames match', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_fnw_ok_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-fnw-ok-${stamp}@example.com`,
      real_name: 'Bob Smith',
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Robert Smith',
    });

    await claimThroughOnboarding(memberId, personId);

    const member = getMember(memberId)!;
    expect(member.historical_person_id).toBe(personId);
  });
});

// ── Surname mismatch rejected ────────────────────────────────────────────────

describe('surname mismatch rejected', () => {
  it('GET claim page when surnames do not match -> renders claim-unavailable (anti-enumeration: same 200 as other failure modes)', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_nomatch_${stamp}`,
      login_email: `hp-nomatch-${stamp}@example.com`,
      real_name: 'Alice Smith',
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Bob Johnson',
    });

    const res = await request(createApp())
      .get(`/history/${personId}/claim`)
      .set('Cookie', cookieFor(memberId));

    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
  });

  it('POST claim/confirm when surnames do not match -> no linkage', async () => {
    const stamp = Date.now();
    const memberId = insertMemberReady(db, {
      slug: `hp_nomatch_post_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-nomatch-post-${stamp}@example.com`,
      real_name: 'Alice Smith',
    });
    const personId = insertHistoricalPerson(db, {
      person_name: 'Bob Johnson',
    });

    const res = await request(createApp())
      .post(`/history/${personId}/claim/confirm`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({});

    expect(res.status).toBe(422);

    const member = getMember(memberId)!;
    expect(member.historical_person_id).toBeNull();
  });
});

// ── HP already claimed by another member ─────────────────────────────────────

describe('HP already claimed', () => {
  it('second member claiming an HP another member has claimed is rejected', async () => {
    const stamp = Date.now();
    const personId = insertHistoricalPerson(db, { person_name: 'Shared Person' });

    const firstId = insertMemberReady(db, {
      slug: `hp_first_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-first-${stamp}@example.com`,
      real_name: 'Shared Person',
    });
    await claimThroughOnboarding(firstId, personId);
    expect(getMember(firstId)!.historical_person_id).toBe(personId);

    const secondId = insertMemberReady(db, {
      slug: `hp_second_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-second-${stamp}@example.com`,
      real_name: 'Shared Person',
    });
    const res = await request(createApp())
      .post(`/history/${personId}/claim/confirm`)
      .set('Cookie', cookieFor(secondId))
      .type('form')
      .send({});

    expect(res.status).toBe(422);
    expect(getMember(secondId)!.historical_person_id).toBeNull();
  });
});

// ── Member already linked to an HP ───────────────────────────────────────────

describe('member already linked to an HP', () => {
  it('a member who already claimed one record is routed to admin link help and keeps the original link', async () => {
    const stamp = Date.now();
    const firstHp = insertHistoricalPerson(db, { person_name: 'First Hp' });
    const secondHp = insertHistoricalPerson(db, { person_name: 'Second Hp' });

    const memberId = insertMemberReady(db, {
      slug: `hp_double_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-double-${stamp}@example.com`,
      real_name: 'First Hp',
    });
    // Claiming the first record answers the claim step; answering the club
    // question finishes onboarding, which lands the claim and closes the
    // self-serve claim surface: a second attempt is routed to the admin
    // link-help flow and the member stays linked to the original record,
    // never switched to another.
    await claimThroughOnboarding(memberId, firstHp);
    expect(getMember(memberId)!.historical_person_id).toBe(firstHp);
    db.prepare("UPDATE members SET real_name = 'Second Hp' WHERE id = ?").run(memberId);
    const res = await request(createApp())
      .post(`/history/${secondHp}/claim/confirm`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({});

    expect(res.status).toBe(303);
    expect(res.headers.location).toContain('/contact-admin');
    expect(getMember(memberId)!.historical_person_id).toBe(firstHp);
  });
});

// ── Service-level already-linked guard ───────────────────────────────────────

// The claim route recasts a second claim onto the closed-onboarding path (a first
// claim completes onboarding, so a second attempt 303-redirects to admin link help
// without reaching the guard), so the service contract that a member already holding
// a historical-person link cannot acquire a second one is pinned directly here.
describe('service guard: member already linked to a historical person', () => {
  it('rejects a second claim and leaves the original link intact', () => {
    const stamp = Date.now();
    const firstHp = insertHistoricalPerson(db, { person_name: 'Ada Sharedsurname' });
    const secondHp = insertHistoricalPerson(db, { person_name: 'Bob Sharedsurname' });
    const memberId = insertMemberReady(db, {
      slug: `svc_linked_${stamp}`,
      login_email: `svc-linked-${stamp}@example.com`,
      real_name: 'Ada Sharedsurname',
    });

    identitySvc.claimHistoricalPerson(memberId, firstHp);
    expect(getMember(memberId)!.historical_person_id).toBe(firstHp);

    let thrown: unknown;
    try {
      identitySvc.claimHistoricalPerson(memberId, secondHp);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ValidationError);
    expect((thrown as Error).message).toBe('Your account is already linked to a historical player record.');
    expect(getMember(memberId)!.historical_person_id).toBe(firstHp);
  });
});

// ── Transitive legacy claim through HP back-link ─────────────────────────────

describe('transitive legacy claim through HP back-link', () => {
  it('HP claim transitively marks the back-linked legacy row claimed', async () => {
    const stamp = Date.now();
    const legacyId = `LM-HPBT-${stamp}`;
    insertLegacyMember(db, {
      legacy_member_id: legacyId,
      real_name: 'Backlink Target',
      country: 'AU',
      birth_date: '1980-03-09',
    });
    const personId = insertHistoricalPerson(db, {
      legacy_member_id: legacyId,
      person_name: 'Backlink Target',
      country: 'AU',
    });
    const memberId = insertMemberReady(db, {
      slug: `hp_bt_${stamp}`,
      birth_date: '1980-03-09',
      login_email: `hp-bt-${stamp}@example.com`,
      real_name: 'Backlink Target',
    });

    await claimThroughOnboarding(memberId, personId);

    const member = getMember(memberId)!;
    expect(member.historical_person_id).toBe(personId);
    expect(member.legacy_member_id).toBe(legacyId);

    const lm = db.prepare('SELECT * FROM legacy_members WHERE legacy_member_id = ?').get(legacyId) as Record<string, unknown>;
    expect(lm.claimed_by_member_id).toBe(memberId);
  });

  it('HP claim rejected when back-linked legacy row is already claimed by another member', async () => {
    const stamp = Date.now();
    const legacyId = `LM-HPBC-${stamp}`;
    const otherMemberId = insertMemberReady(db, {
      slug: `hp_bc_other_${stamp}`,
      login_email: `hp-bc-other-${stamp}@example.com`,
    });
    insertLegacyMember(db, {
      legacy_member_id: legacyId,
      real_name: 'Backlink Clash',
      claimed_by_member_id: otherMemberId,
      claimed_at: '2025-06-01T00:00:00.000Z',
    });
    const personId = insertHistoricalPerson(db, {
      legacy_member_id: legacyId,
      person_name: 'Backlink Clash',
    });
    const memberId = insertMemberReady(db, {
      slug: `hp_bc_${stamp}`,
      birth_date: '1980-01-01',
      login_email: `hp-bc-${stamp}@example.com`,
      real_name: 'Backlink Clash',
    });

    const res = await request(createApp())
      .post(`/history/${personId}/claim/confirm`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({});

    expect(res.status).toBe(422);
    const member = getMember(memberId)!;
    expect(member.historical_person_id).toBeNull();
    expect(member.legacy_member_id).toBeNull();
  });
});
