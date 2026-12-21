/**
 * Integration tests for the HP-field carry-forward path in
 * identityAccessService.claimLegacyAccount.
 *
 * When a legacy claim back-links to a historical_persons row, the
 * authoritative honor and country data lives on the HP, not on
 * legacy_members. The claim transaction must merge HP fields onto the
 * member row so search / hero / profile surfaces reflect the HP's
 * country, HoF/BAP status, and induction years.
 *
 * Coverage:
 *   - HP-only source: member.country is empty, legacy.country is null,
 *     HP.country='New Zealand' → member.country='New Zealand'.
 *   - HP honor flags propagate: HP.hof_member=1 OR'd onto member.is_hof.
 *   - HP induction year propagates to member.hof_inducted_year.
 *   - HP first_year fills member.first_competition_year when null.
 *   - Fill-if-empty: member already has country set → HP does not overwrite.
 *   - OR semantics: legacy.is_hof=1 wins even if HP.hof_member=0.
 *   - No HP linked: claim is idempotent for the member's HP-derived fields.
 *   - Re-running a claim against an already-claimed legacy row throws (no
 *     double-merge possible).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMember, insertLegacyMember, insertHistoricalPerson } from '../fixtures/factories';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('3092');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/identityAccessService').identityAccessService;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  const mod = await import('../../src/services/identityAccessService');
  svc = mod.identityAccessService;
});

afterAll(() => cleanupTestDb(dbPath));

function memberRow(id: string): Record<string, unknown> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare(`SELECT * FROM members WHERE id = ?`).get(id) as Record<string, unknown>;
  db.close();
  return row;
}

let _seq = 0;
function nextId(prefix: string): string {
  _seq += 1;
  return `${prefix}-${_seq.toString().padStart(4, '0')}`;
}

interface ScenarioFixture {
  memberId: string;
  legacyId: string;
  hpId: string;
}

interface ScenarioOpts {
  memberCountry?: string | null;
  memberIsHof?: 0 | 1;
  memberIsBap?: 0 | 1;
  memberHofInductedYear?: number | null;
  memberFirstCompYear?: number | null;
  legacyCountry?: string | null;
  legacyIsHof?: 0 | 1;
  legacyIsBap?: 0 | 1;
  legacyEverPaidTier2?: 0 | 1;
  legacyEverPaidTier1Lifetime?: 0 | 1;
  legacyTier1AnnualActive?: 0 | 1;
  legacyWasBoardAtCutover?: 0 | 1;
  hpCountry?: string | null;
  hpHofMember?: 0 | 1;
  hpBapMember?: 0 | 1;
  hpHofInductionYear?: number | null;
  hpFirstYear?: number | null;
}

function setupScenario(opts: ScenarioOpts): ScenarioFixture {
  const memberId = nextId('mem');
  const legacyId = nextId('legmem');
  const hpId     = nextId('hp');

  const db = new BetterSqlite3(dbPath);
  insertMember(db, {
    id: memberId,
    slug: `slug_${memberId}`,
    login_email: `${memberId}@example.com`,
    // A place is filled as one unit, so a member with no country has none of it.
    ...(opts.memberCountry ? {} : { city: null, region: null }),
    country: opts.memberCountry === undefined ? null : opts.memberCountry,
    is_hof: opts.memberIsHof ?? 0,
    is_bap: opts.memberIsBap ?? 0,
    first_competition_year: opts.memberFirstCompYear ?? null,
  });
  if (opts.memberHofInductedYear !== undefined) {
    db.prepare('UPDATE members SET hof_inducted_year = ? WHERE id = ?')
      .run(opts.memberHofInductedYear, memberId);
  }

  insertHistoricalPerson(db, {
    person_id: hpId,
    // Shares the member's surname (the factory default 'Test User'), so the
    // claim passes the surname rule and each case tests only the merge.
    person_name: 'Merge User',
    legacy_member_id: legacyId,
    country: opts.hpCountry === undefined ? 'US' : opts.hpCountry,
    hof_member: opts.hpHofMember ?? 0,
    bap_member: opts.hpBapMember ?? 0,
    hof_induction_year: opts.hpHofInductionYear ?? null,
    first_year: opts.hpFirstYear ?? null,
  });
  // The HP factory auto-creates a stub legacy_members row when given
  // legacy_member_id; reset that row to the test's exact values.
  db.prepare(`
    UPDATE legacy_members
    SET country = ?, is_hof = ?, is_bap = ?,
        legacy_ever_paid_tier2 = ?,
        legacy_ever_paid_tier1_lifetime = ?,
        legacy_tier1_annual_active_at_cutover = ?,
        legacy_was_board_at_cutover = ?
    WHERE legacy_member_id = ?
  `).run(
    opts.legacyCountry === undefined ? null : opts.legacyCountry,
    opts.legacyIsHof ?? 0,
    opts.legacyIsBap ?? 0,
    opts.legacyEverPaidTier2 ?? 0,
    opts.legacyEverPaidTier1Lifetime ?? 0,
    opts.legacyTier1AnnualActive ?? 0,
    opts.legacyWasBoardAtCutover ?? 0,
    legacyId,
  );
  db.close();

  return { memberId, legacyId, hpId };
}

describe('claimLegacyAccount — HP-field carry-forward', () => {
  it('HP.country fills member.country when both member and legacy are empty', () => {
    const { memberId, legacyId } = setupScenario({
      memberCountry: null,
      legacyCountry: null,
      hpCountry: 'New Zealand',
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).country).toBe('New Zealand');
  });

  it('source precedence: the curated historical country beats the legacy country when the member left it empty', () => {
    // The merge ladder is member's own answer > curated historical record >
    // legacy dump. Both writes are fill-if-empty, so precedence is carried by
    // write order; this pins the order so a reordering regression cannot let
    // the dirtier legacy source pre-empt the curated value.
    const { memberId, legacyId } = setupScenario({
      memberCountry: null,
      legacyCountry: 'Germany',
      hpCountry: 'Czech Republic',
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).country).toBe('Czech Republic');
  });

  it('source precedence: the curated first_competition_year beats the legacy year when the member has none', () => {
    const { memberId, legacyId } = setupScenario({
      memberCountry: null,
      memberFirstCompYear: null,
      legacyCountry: null,
      hpCountry: null,
      hpFirstYear: 1997,
    });
    const db = new BetterSqlite3(dbPath);
    db.prepare('UPDATE legacy_members SET first_competition_year = ? WHERE legacy_member_id = ?')
      .run(2003, legacyId);
    db.close();

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).first_competition_year).toBe(1997);
  });

  it("source precedence: the member's own country survives both imports", () => {
    const { memberId, legacyId } = setupScenario({
      memberCountry: 'Finland',
      legacyCountry: 'Germany',
      hpCountry: 'Czech Republic',
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).country).toBe('Finland');
  });

  it('HP.hof_member=1 propagates to member.is_hof when legacy.is_hof=0', () => {
    const { memberId, legacyId } = setupScenario({
      memberIsHof: 0,
      legacyIsHof: 0,
      hpHofMember: 1,
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).is_hof).toBe(1);
  });

  it('HP.bap_member=1 propagates to member.is_bap', () => {
    const { memberId, legacyId } = setupScenario({
      memberIsBap: 0,
      legacyIsBap: 0,
      hpBapMember: 1,
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).is_bap).toBe(1);
  });

  it('HP.hof_induction_year propagates to member.hof_inducted_year (denormalized for hero partial)', () => {
    const { memberId, legacyId } = setupScenario({
      hpHofMember: 1,
      hpHofInductionYear: 2010,
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).hof_inducted_year).toBe(2010);
  });

  it('HP.first_year fills member.first_competition_year when null', () => {
    const { memberId, legacyId } = setupScenario({
      memberFirstCompYear: null,
      hpFirstYear: 1995,
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).first_competition_year).toBe(1995);
  });

  it('member already has country set → HP does not overwrite (fill-if-empty)', () => {
    const { memberId, legacyId } = setupScenario({
      memberCountry: 'Canada',
      hpCountry: 'New Zealand',
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).country).toBe('Canada');
  });

  it('legacy.is_hof=1 wins even when HP.hof_member=0 (OR semantics across both sources)', () => {
    const { memberId, legacyId } = setupScenario({
      legacyIsHof: 1,
      hpHofMember: 0,
    });

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).is_hof).toBe(1);
  });

  it('no linked HP → no HP-source change to member fields (idempotent for scenario C)', () => {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const db = new BetterSqlite3(dbPath);
    insertMember(db, {
      id: memberId,
      slug: `slug_${memberId}`,
      login_email: `${memberId}@example.com`,
      country: null,
      is_hof: 0,
      is_bap: 0,
    });
    // Legacy has no HP back-link; insertLegacyMember without hp creates standalone row.
    insertLegacyMember(db, { legacy_member_id: legacyId, real_name: 'Standalone User', country: null });
    db.close();

    svc.claimLegacyAccount(memberId, legacyId);

    const m = memberRow(memberId);
    expect(m.historical_person_id).toBeNull();
    // Legacy has no HoF/BAP and no country, so member fields stay at defaults.
    expect(m.is_hof).toBe(0);
    expect(m.is_bap).toBe(0);
    expect(m.country).toBeNull();
  });

  it('successful claim writes an audit_entries row (audit-trail invariant)', () => {
    const { memberId, legacyId } = setupScenario({
      hpCountry: 'New Zealand',
    });

    svc.claimLegacyAccount(memberId, legacyId);

    // The scenario mints a fresh member who claims once, so the member
    // identifies the row without reference to when it was written.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = theOnlyRow<Record<string, unknown>>(
      db,
      rowPin(
        'audit_entries',
        `actor_member_id = ? AND action_type = 'claim.legacy_account'`,
        [memberId],
      ),
    );
    db.close();
    expect(row).toBeDefined();
    expect(row!.entity_type).toBe('member');
    expect(row!.entity_id).toBe(memberId);
    const meta = JSON.parse(row!.metadata_json as string) as Record<string, unknown>;
    expect(meta.legacy_member_id).toBe(legacyId);
  });
});

// ─── Tier grant invariant ────────────────────────────────────────────────────
//
// Every successful claim writes exactly one `member_tier_grants` row with
// `reason_code = 'legacy.claim_tier_grant'` in the same transaction as the
// merge (no partial-success window). Tier: HoF or BAP → tier2, else tier0.

describe('claimLegacyAccount — single tier grant per claim', () => {
  function readTierGrant(memberId: string): Record<string, unknown> | undefined {
    // The section header above states the invariant this reads: exactly one
    // grant per claim. Asserting it here is what makes a second one a failure
    // rather than a silent choice between two.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = theOnlyRow<Record<string, unknown>>(
      db,
      rowPin(
        'member_tier_grants',
        `member_id = ? AND reason_code = 'legacy.claim_tier_grant'`,
        [memberId],
      ),
    );
    db.close();
    return row;
  }

  it('HP.hof_member=1 → tier2 grant with reason_code legacy.claim_tier_grant', () => {
    const { memberId, legacyId } = setupScenario({ hpHofMember: 1 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant).toBeDefined();
    expect(grant!.new_tier_status).toBe('tier2');
    expect(grant!.old_tier_status).toBe('tier0');
    expect(grant!.reason_code).toBe('legacy.claim_tier_grant');
  });

  it('HP.bap_member=1 → tier2 grant', () => {
    const { memberId, legacyId } = setupScenario({ hpBapMember: 1 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant!.new_tier_status).toBe('tier2');
    expect(grant!.reason_code).toBe('legacy.claim_tier_grant');
  });

  it('legacy.is_hof=1 → tier2 grant even with HP.hof_member=0', () => {
    const { memberId, legacyId } = setupScenario({ legacyIsHof: 1, hpHofMember: 0 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant!.new_tier_status).toBe('tier2');
  });

  it('no honor on either side → tier0 grant (still recorded as ledger marker)', () => {
    const { memberId, legacyId } = setupScenario({
      legacyIsHof: 0, legacyIsBap: 0, hpHofMember: 0, hpBapMember: 0,
    });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant).toBeDefined();
    expect(grant!.new_tier_status).toBe('tier0');
    expect(grant!.old_tier_status).toBe('tier0');
    expect(grant!.reason_code).toBe('legacy.claim_tier_grant');
  });

  it('ever-paid Tier 2 with no honors → tier2 grant', () => {
    const { memberId, legacyId } = setupScenario({ legacyEverPaidTier2: 1 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant!.new_tier_status).toBe('tier2');
    expect(grant!.reason_code).toBe('legacy.claim_tier_grant');
  });

  it('bought Tier 1 Lifetime (no honors, no Tier 2) → tier1 grant', () => {
    const { memberId, legacyId } = setupScenario({ legacyEverPaidTier1Lifetime: 1 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant!.new_tier_status).toBe('tier1');
  });

  it('active Tier 1 Annual at cutover (no honors, no other paid) → tier1 grant', () => {
    const { memberId, legacyId } = setupScenario({ legacyTier1AnnualActive: 1 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant!.new_tier_status).toBe('tier1');
  });

  it('honors beat paid history: HoF + Tier 1 Lifetime → tier2', () => {
    const { memberId, legacyId } = setupScenario({ legacyIsHof: 1, legacyEverPaidTier1Lifetime: 1 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant!.new_tier_status).toBe('tier2');
  });

  it('ever-paid Tier 2 beats Tier 1 Lifetime → tier2', () => {
    const { memberId, legacyId } = setupScenario({ legacyEverPaidTier2: 1, legacyEverPaidTier1Lifetime: 1 });
    svc.claimLegacyAccount(memberId, legacyId);
    const grant = readTierGrant(memberId);
    expect(grant!.new_tier_status).toBe('tier2');
  });
});

// ─── Stale HP-link guard ─────────────────────────────────────────────────────
//
// The member↔HP link write is WHERE historical_person_id IS NULL. A member who
// previously direct-claimed a historical person (historical_person_id set,
// legacy_member_id still NULL — a state checkAlreadyClaimed does not catch) must
// not silently keep a stale link while a new legacy claim's tier grant lands.
// The claim must throw and roll back instead.

describe('claimLegacyAccount — stale HP link guard', () => {
  it('rejects a legacy claim when the member already holds a historical-person link', () => {
    const memberId      = nextId('mem');
    const priorHpId     = nextId('hp');
    const priorLegacyId = nextId('legmem');
    const targetLegacyId = nextId('legmem');
    const targetHpId     = nextId('hp');

    const db = new BetterSqlite3(dbPath);
    insertMember(db, {
      id: memberId,
      slug: `slug_${memberId}`,
      login_email: `${memberId}@example.com`,
    });
    // Prior direct-HP claim left historical_person_id set, legacy_member_id NULL.
    insertHistoricalPerson(db, {
      person_id: priorHpId,
      person_name: 'Prior User',
      legacy_member_id: priorLegacyId,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?')
      .run(priorHpId, memberId);
    // Target legacy account carries its own HP back-link.
    insertHistoricalPerson(db, {
      person_id: targetHpId,
      person_name: 'Target User',
      legacy_member_id: targetLegacyId,
    });
    db.close();

    expect(() => svc.claimLegacyAccount(memberId, targetLegacyId))
      .toThrow(/already linked to a historical/i);

    // Member's HP link is unchanged and the legacy claim rolled back fully.
    const m = memberRow(memberId);
    expect(m.historical_person_id).toBe(priorHpId);
    expect(m.legacy_member_id).toBeNull();

    const cdb = new BetterSqlite3(dbPath, { readonly: true });
    const lm = cdb.prepare(
      'SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?',
    ).get(targetLegacyId) as { claimed_by_member_id: string | null };
    cdb.close();
    expect(lm.claimed_by_member_id).toBeNull();
  });
});

// ─── Deceased-record guard on the legacy-account path ────────────────────────
//
// A historical record flagged deceased is not self-claimable. Claiming a legacy
// account that transitively links to such a record would take that identity
// anyway: the merge sets members.historical_person_id and folds the record's
// honors into the tier grant. The legacy path must refuse it, exactly as the
// direct historical-record claim does, and must leave nothing behind.

describe('claimLegacyAccount — deceased historical record is not claimable', () => {
  it('refuses the claim, leaves the member unlinked, and grants no tier', () => {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const hpId     = nextId('hp');

    const db = new BetterSqlite3(dbPath);
    insertMember(db, {
      id: memberId,
      slug: `slug_${memberId}`,
      login_email: `${memberId}@example.com`,
    });
    // Honor-bearing so a successful claim would be visibly tier-granting; the
    // point is that none of it lands.
    insertHistoricalPerson(db, {
      person_id: hpId,
      person_name: 'Deceased User',
      legacy_member_id: legacyId,
      hof_member: 1,
      hof_induction_year: 1999,
      is_deceased: 1,
    });
    db.close();

    expect(() => svc.claimLegacyAccount(memberId, legacyId))
      .toThrow(/can no longer be claimed/i);

    const m = memberRow(memberId);
    expect(m.historical_person_id).toBeNull();
    expect(m.legacy_member_id).toBeNull();
    expect(m.is_hof).toBe(0);
    expect(m.hof_inducted_year).toBeNull();

    const cdb = new BetterSqlite3(dbPath, { readonly: true });
    const lm = cdb.prepare(
      'SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?',
    ).get(legacyId) as { claimed_by_member_id: string | null };
    const grants = cdb.prepare(
      'SELECT COUNT(*) AS n FROM member_tier_grants WHERE member_id = ?',
    ).get(memberId) as { n: number };
    cdb.close();
    expect(lm.claimed_by_member_id).toBeNull();
    expect(grants.n).toBe(0);
  });

  it('an unflagged record on the same shape still claims, so the guard is the only difference', () => {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const hpId     = nextId('hp');

    const db = new BetterSqlite3(dbPath);
    insertMember(db, {
      id: memberId,
      slug: `slug_${memberId}`,
      login_email: `${memberId}@example.com`,
    });
    insertHistoricalPerson(db, {
      person_id: hpId,
      person_name: 'Living User',
      legacy_member_id: legacyId,
      hof_member: 1,
      hof_induction_year: 1999,
      is_deceased: 0,
    });
    db.close();

    svc.claimLegacyAccount(memberId, legacyId);

    const m = memberRow(memberId);
    expect(m.historical_person_id).toBe(hpId);
    expect(m.is_hof).toBe(1);
  });
});

// ─── Admin status is never inherited from a legacy account ──────────────────
//
// Legacy admin authority does not carry to the modern platform. The single
// admin-creation path is the SSM-token bootstrap claim; a legacy_members row
// flagged as a legacy administrator must not promote the claiming member. The
// invariant currently holds because no claim code path reads legacy_is_admin
// into members.is_admin; this test pins that so a future merge addition cannot
// silently grant admin.

describe('claimLegacyAccount — admin authority is never inherited', () => {
  it('claiming a legacy account flagged legacy_is_admin=1 leaves members.is_admin = 0', () => {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const db = new BetterSqlite3(dbPath);
    insertMember(db, {
      id: memberId,
      slug: `slug_${memberId}`,
      login_email: `${memberId}@example.com`,
    });
    insertLegacyMember(db, {
      legacy_member_id: legacyId,
      real_name: 'Legacy User',
      legacy_is_admin: 1,
    });
    db.close();

    // Precondition: a freshly inserted member is not an admin.
    expect(memberRow(memberId).is_admin).toBe(0);

    svc.claimLegacyAccount(memberId, legacyId);

    expect(memberRow(memberId).is_admin).toBe(0);
  });
});

// ─── Board standing inherited at claim ───────────────────────────────────────
//
// A director on the current legacy board roster at cutover inherits board
// standing and Tier 3 when claiming, on either claim path, in the claim's own
// transaction; a revert of the claim takes that standing back.

describe('claim — board standing inherited by a director', () => {
  function boardState(memberId: string): { isBoard: number; reasons: string[] } {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const m = db.prepare('SELECT is_board FROM members WHERE id = ?').get(memberId) as { is_board: number };
    const reasons = (db.prepare(
      `SELECT reason_code FROM member_tier_grants WHERE member_id = ? ORDER BY created_at, id`,
    ).all(memberId) as Array<{ reason_code: string }>).map((r) => r.reason_code);
    db.close();
    return { isBoard: m.is_board, reasons };
  }

  it('claiming a director\'s legacy account seats the member with Tier 3 over the claim\'s tier', () => {
    // Without this every sitting director claims as an ordinary member, and the
    // board shows no one until an administrator seats each one by hand.
    const { memberId, legacyId } = setupScenario({ legacyWasBoardAtCutover: 1, legacyEverPaidTier2: 1 });
    svc.claimLegacyAccount(memberId, legacyId);

    expect(boardState(memberId)).toEqual({
      isBoard: 1, reasons: ['legacy.claim_tier_grant', 'legacy.claim_board_grant'],
    });
  });

  it('claiming an ordinary account writes no board standing', () => {
    // A board grant on every claim would seat the whole membership.
    const { memberId, legacyId } = setupScenario({ legacyWasBoardAtCutover: 0, legacyEverPaidTier2: 1 });
    svc.claimLegacyAccount(memberId, legacyId);

    expect(boardState(memberId)).toEqual({ isBoard: 0, reasons: ['legacy.claim_tier_grant'] });
  });

  it('claiming a director\'s competition record seats them through its linked account', () => {
    // A director who reaches their history through the record rather than the
    // account would otherwise lose the standing the account carries.
    const { memberId, hpId } = setupScenario({ legacyWasBoardAtCutover: 1 });
    svc.claimHistoricalPerson(memberId, hpId);

    expect(boardState(memberId)).toEqual({
      isBoard: 1, reasons: ['legacy.claim_tier_grant', 'legacy.claim_board_grant'],
    });
  });

  it('reverting a director\'s claim clears the board standing it conferred', () => {
    // An impostor whose claim is disputed must not stay seated on the board.
    const { memberId, legacyId } = setupScenario({ legacyWasBoardAtCutover: 1 });
    svc.claimLegacyAccount(memberId, legacyId);

    const result = svc.revertAutoLink(memberId, 'audit-board-claim', {
      actorType: 'member', actorMemberId: memberId,
    });

    expect(result.status).toBe('reverted');
    expect(boardState(memberId).isBoard).toBe(0);
  });
});
