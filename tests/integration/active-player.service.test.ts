/**
 * Integration tests for activePlayerService.
 *
 * Covers AP service surface edge cases:
 *   - applyAttendance: grant, extend, no-shorten, registration idempotency,
 *     Tier 1+ no-op, validation
 *   - applyVouch: grant + paired vouch row, target Tier 1+ no-op, self-vouch
 *     rejection, voucher-tier validation, rate-limit, no-shorten
 *   - applyClubJoinInTx: lifetime one-time idempotency (broader than the schema
 *     unique index), Tier 1+ no-op, FK validation, and co-commit with the
 *     caller's transaction
 *   - applyExpiry: writes an `expire` row exactly once per crossing
 *   - getStatus: returns shape from member_active_player_current
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember,
  insertEvent,
  insertClub,
  insertRegistration,
  insertMemberClubAffiliation,
  insertActivePlayerGrant,
  insertMemberTierGrant,
  insertSystemConfig,
} from '../fixtures/factories';
import { renderSidecarTemplate } from '../fixtures/testDb';
import { isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('3092');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let aps: typeof import('../../src/services/activePlayerService');
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let dbMod: typeof import('../../src/db/db');

const PAST_AP = '2020-01-01T00:00:00.000Z';
const FUTURE_AP = '2099-01-01T00:00:00.000Z';
const NEAR_FUTURE_AP = isoDaysFromNow(30);
const ACTOR_ID = 'member-ap-actor';
const ORGANIZER = { type: 'member' as const, id: ACTOR_ID };

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ACTOR_ID, slug: 'ap_actor', is_admin: 1 });
  // Seed the system_config keys the service reads.
  const seedCfg = (config_key: string, value_json: string) => insertSystemConfig(db, {
    config_key, value_json,
    created_at: '2025-01-01T00:00:00.000Z',
    reason_text: 'seed',
  });
  seedCfg('active_player_duration_days', '730');
  seedCfg('vouch_rate_limit_max_per_hour', '5');
  seedCfg('vouch_rate_limit_window_minutes', '60');
  db.close();
  aps = await import('../../src/services/activePlayerService');
  dbMod = await import('../../src/db/db');
});

afterAll(() => cleanupTestDb(dbPath));

let memberCounter = 0;
function freshMember(): string {
  const db = new BetterSqlite3(dbPath);
  memberCounter += 1;
  const id = `member-ap-${memberCounter}`;
  insertMember(db, { id, slug: `ap_${memberCounter}` });
  db.close();
  return id;
}

function setMemberTier(memberId: string, tier: 'tier0' | 'tier1' | 'tier2' | 'tier3'): void {
  if (tier === 'tier0') return;
  const db = new BetterSqlite3(dbPath);
  insertMemberTierGrant(db, {
    member_id: memberId,
    change_type: tier === 'tier3' ? 'governance_set' : 'grant',
    new_tier_status: tier,
    new_underlying_tier_status: tier === 'tier3' ? 'tier1' : null,
    reason_code:
      tier === 'tier3' ? 'governance.tier3_set'
        : tier === 'tier2' ? 'purchase.tier2'
          : 'purchase.tier1',
  });
  db.close();
}

interface ApGrantRow {
  id: string;
  change_type: string;
  old_active_player_expires_at: string | null;
  new_active_player_expires_at: string | null;
  reason_code: string;
  reason_text: string | null;
  related_event_id: string | null;
  related_registration_id: string | null;
  related_club_id: string | null;
  related_club_affiliation_id: string | null;
  related_vouch_id: string | null;
  actor_member_id: string | null;
}

// The three readers below settle a created_at tie on rowid, not on id.
//
// Ids here are `prefix_<randomUUID hex>`, so ordering by id after a tie is
// ordering at random, and these cases index the result by position: two service
// calls inside one test land in the same millisecond often enough that the rows
// swap and the assertions invert, passing or failing on the draw. rowid is
// insertion order and is the only monotonic column these tables carry.
function apGrants(memberId: string): ApGrantRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT id, change_type,
              old_active_player_expires_at, new_active_player_expires_at,
              reason_code, reason_text,
              related_event_id, related_registration_id, related_club_id,
              related_club_affiliation_id, related_vouch_id,
              actor_member_id
       FROM active_player_grants
       WHERE member_id = ?
       ORDER BY created_at, rowid`,
    )
    .all(memberId) as ApGrantRow[];
  db.close();
  return rows;
}

function vouchRows(targetId: string): Array<{
  id: string;
  voucher_member_id: string;
  reason_text: string | null;
  new_active_player_expires_at: string | null;
}> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT id, voucher_member_id, reason_text, new_active_player_expires_at
       FROM active_player_vouches
       WHERE target_member_id = ?
       ORDER BY created_at, rowid`,
    )
    .all(targetId) as Array<{
      id: string;
      voucher_member_id: string;
      reason_text: string | null;
      new_active_player_expires_at: string | null;
    }>;
  db.close();
  return rows;
}

/** Every audit row on the entity, whatever its action type. */
function allAuditCount(entityId: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM audit_entries WHERE entity_id = ?')
    .get(entityId) as { n: number };
  db.close();
  return row.n;
}

function auditCount(entityId: string, actionType: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM audit_entries
       WHERE entity_id = ? AND action_type = ?`,
    )
    .get(entityId, actionType) as { n: number };
  db.close();
  return row.n;
}

function outboxFor(memberId: string): Array<{
  recipient_email: string | null;
  subject: string;
  body_text: string | null;
  idempotency_key: string | null;
}> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT recipient_email, subject, body_text, idempotency_key
       FROM outbox_emails
       WHERE recipient_member_id = ?
       ORDER BY created_at, rowid`,
    )
    .all(memberId) as Array<{
      recipient_email: string | null;
      subject: string;
      body_text: string | null;
      idempotency_key: string | null;
    }>;
  db.close();
  return rows;
}

function buildEvent(): { eventId: string } {
  const db = new BetterSqlite3(dbPath);
  const eventId = insertEvent(db, { end_date: '2026-06-03' });
  db.close();
  return { eventId };
}

function buildRegistration(eventId: string, memberId: string): string {
  const db = new BetterSqlite3(dbPath);
  const regId = insertRegistration(db, eventId, memberId);
  db.close();
  return regId;
}

/** A period that ran out and that the daily expiry check has closed. */
function lapsePeriod(memberId: string): void {
  const db = new BetterSqlite3(dbPath);
  insertActivePlayerGrant(db, {
    member_id: memberId, created_at: isoDaysFromNow(-800), change_type: 'grant',
    new_active_player_expires_at: isoDaysFromNow(-70),
  });
  db.close();
  expect(aps.applyExpiry(memberId)).toEqual({ ok: true, expired: true });
}

describe('getStatus', () => {
  it('returns inactive defaults for a member with no AP rows', () => {
    const id = freshMember();
    expect(aps.getStatus(id)).toEqual({
      is_active_player: 0,
      active_player_expires_at: null,
      // Null here means never an Active Player. A member whose expiry has been
      // processed carries the date it ran to instead.
      active_player_last_expires_at: null,
      latest_active_player_reason_code: null,
    });
  });

  it('reports is_active_player=1 when latest grant has future expiry and tier=tier0', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: FUTURE_AP,
      reason_code: 'official_event_attendance',
    });
    db.close();
    const status = aps.getStatus(id);
    expect(status.is_active_player).toBe(1);
    expect(status.active_player_expires_at).toBe(FUTURE_AP);
    expect(status.latest_active_player_reason_code).toBe('official_event_attendance');
  });

  it('reports is_active_player=0 when tier is tier1+ even if AP rows exist', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: FUTURE_AP,
    });
    db.close();
    setMemberTier(id, 'tier1');
    const status = aps.getStatus(id);
    expect(status.is_active_player).toBe(0);
    expect(status.active_player_expires_at).toBeNull();
  });

  it('reports the date a processed lapse ran out from the expiry row', () => {
    // The expiry job clears the new expiry and moves the date the standing ran
    // out into the old column, so this is the only place that date survives.
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      created_at: '2026-01-01T00:00:00.000Z',
      change_type: 'grant',
      new_active_player_expires_at: PAST_AP,
      reason_code: 'official_event_attendance',
    });
    insertActivePlayerGrant(db, {
      member_id: id,
      created_at: '2026-02-01T00:00:00.000Z',
      change_type: 'expire',
      old_active_player_expires_at: PAST_AP,
      reason_code: 'active_player_expired',
    });
    db.close();
    const status = aps.getStatus(id);
    expect(status.is_active_player).toBe(0);
    expect(status.active_player_expires_at).toBeNull();
    expect(status.active_player_last_expires_at).toBe(PAST_AP);
  });

  it('reports no last-expiry date when the standing was ended rather than left to lapse', () => {
    // An `end` row is written when a member reaches a paid tier, and the date it
    // moves into the old column is the one the period would have run to, which
    // is still in the future. A member back at tier0 with that row as their
    // latest did not lapse, so there is no date anything ran out on.
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      created_at: '2026-01-01T00:00:00.000Z',
      change_type: 'grant',
      new_active_player_expires_at: FUTURE_AP,
      reason_code: 'official_event_attendance',
    });
    insertActivePlayerGrant(db, {
      member_id: id,
      created_at: '2026-02-01T00:00:00.000Z',
      change_type: 'end',
      old_active_player_expires_at: FUTURE_AP,
      reason_code: 'membership_upgrade_ended_active_player',
    });
    db.close();
    const status = aps.getStatus(id);
    expect(status.is_active_player).toBe(0);
    expect(status.active_player_expires_at).toBeNull();
    expect(status.active_player_last_expires_at).toBeNull();
  });
});

describe('applyAttendance', () => {
  it('Tier 0 first attendance: writes a `grant` row with future expiry', () => {
    const id = freshMember();
    const { eventId } = buildEvent();
    const regId = buildRegistration(eventId, id);

    // Attended yesterday: the grant it earns must still be running today.
    const result = aps.applyAttendance(ORGANIZER, id, regId, isoDaysFromNow(-1).slice(0, 10));

    expect(result.status).toBe('granted');
    const rows = apGrants(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      change_type: 'grant',
      reason_code: 'official_event_attendance',
      related_registration_id: regId,
      related_event_id: eventId,
    });
    expect(rows[0].new_active_player_expires_at! > new Date().toISOString()).toBe(true);
  });

  it('Tier 0 second attendance: writes an `extend` row when later expiry', () => {
    const id = freshMember();
    const { eventId: e1 } = buildEvent();
    const r1 = buildRegistration(e1, id);
    const { eventId: e2 } = buildEvent();
    const r2 = buildRegistration(e2, id);

    aps.applyAttendance(ORGANIZER, id, r1, '2026-06-03');
    const result = aps.applyAttendance(ORGANIZER, id, r2, '2027-06-03');

    expect(result.status).toBe('extended');
    const rows = apGrants(id);
    expect(rows).toHaveLength(2);
    expect(rows[1].change_type).toBe('extend');
    expect(rows[1].old_active_player_expires_at).toBe(rows[0].new_active_player_expires_at);
  });

  it('no-shorten rule: an earlier-event attendance after a later-event attendance is a no-op', () => {
    const id = freshMember();
    const { eventId: e1 } = buildEvent();
    const r1 = buildRegistration(e1, id);
    const { eventId: e2 } = buildEvent();
    const r2 = buildRegistration(e2, id);

    aps.applyAttendance(ORGANIZER, id, r1, '2027-06-03');
    const auditBefore = allAuditCount(id);
    const result = aps.applyAttendance(ORGANIZER, id, r2, '2026-06-03');

    // 730 days after 2027-06-03, crossing 29 February 2028.
    expect(result).toEqual({ status: 'noop', reason: 'no_shorten', expiresAt: '2029-06-02T00:00:00.000Z' });
    expect(apGrants(id)).toHaveLength(1);
    // An act that changed nothing leaves no audit row, or the log fills with
    // non-events an administrator has to read past.
    expect(allAuditCount(id)).toBe(auditBefore);
  });

  // Defect caught: the ledger and the audit log say a period was lengthened
  // when the member held none and a new one was opened.
  it('after an expired period: opens a new one, recorded as a grant', () => {
    const id = freshMember();
    lapsePeriod(id);
    const regId = buildRegistration(buildEvent().eventId, id);

    const result = aps.applyAttendance(ORGANIZER, id, regId, isoDaysFromNow(-1).slice(0, 10));

    expect(result).toMatchObject({ status: 'granted', oldExpiresAt: null });
    expect(apGrants(id).map((r) => r.change_type)).toEqual(['grant', 'expire', 'grant']);
    expect(auditCount(id, 'active_player.grant')).toBe(1);
    expect(auditCount(id, 'active_player.extend')).toBe(0);
  });

  it('per-registration idempotency: second call for same registrationId is a no-op', () => {
    const id = freshMember();
    const { eventId } = buildEvent();
    const regId = buildRegistration(eventId, id);

    aps.applyAttendance(ORGANIZER, id, regId, '2026-06-03');
    const result = aps.applyAttendance(ORGANIZER, id, regId, '2030-06-03');

    expect(result).toEqual({ status: 'noop', reason: 'already_processed' });
    expect(apGrants(id)).toHaveLength(1);
  });

  it('Tier 1+ member: returns no-op and writes nothing, the audit log included', () => {
    const id = freshMember();
    setMemberTier(id, 'tier1');
    const { eventId } = buildEvent();
    const regId = buildRegistration(eventId, id);
    const auditBefore = allAuditCount(id);

    const result = aps.applyAttendance(ORGANIZER, id, regId, '2026-06-03');

    expect(result).toEqual({ status: 'noop', reason: 'tier1_plus_no_op' });
    expect(apGrants(id)).toHaveLength(0);
    expect(allAuditCount(id)).toBe(auditBefore);
  });

  it('rejects an unknown registrationId', () => {
    const id = freshMember();
    expect(() =>
      aps.applyAttendance(ORGANIZER, id, 'reg-bogus', '2026-06-03'),
    ).toThrow(/registration .* not found/);
  });

  it('rejects a registration that belongs to a different member', () => {
    const idA = freshMember();
    const idB = freshMember();
    const { eventId } = buildEvent();
    const regA = buildRegistration(eventId, idA);
    expect(() => aps.applyAttendance(ORGANIZER, idB, regA, '2026-06-03')).toThrow(
      /does not belong to member/,
    );
  });

  it('rejects a malformed eventEndDate', () => {
    const id = freshMember();
    const { eventId } = buildEvent();
    const regId = buildRegistration(eventId, id);
    expect(() => aps.applyAttendance(ORGANIZER, id, regId, 'not-a-date')).toThrow(
      /invalid eventEndDate/,
    );
  });
});

describe('applyVouch', () => {
  function buildVoucher(tier: 'tier1' | 'tier2' | 'tier3' = 'tier2'): string {
    const id = freshMember();
    setMemberTier(id, tier);
    return id;
  }

  it('Tier 2 → Tier 0: writes vouch row + AP grant row in same transaction', () => {
    const voucher = buildVoucher('tier2');
    const target = freshMember();

    const result = aps.applyVouch(voucher, target, 'looks great');

    expect(result.status).toBe('granted');
    const grants = apGrants(target);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      change_type: 'grant',
      reason_code: 'tier2_vouch_active_player',
      reason_text: 'looks great',
      actor_member_id: voucher,
    });
    expect(grants[0].related_vouch_id).toBeTruthy();

    const vouches = vouchRows(target);
    expect(vouches).toHaveLength(1);
    expect(vouches[0].voucher_member_id).toBe(voucher);
    expect(vouches[0].reason_text).toBe('looks great');
    // AP grant row's related_vouch_id matches the vouch row id.
    expect(grants[0].related_vouch_id).toBe(vouches[0].id);
  });

  // Defect caught: a vouch that opens a new period after an expiry is recorded,
  // and told to the voucher, as lengthening one; or a vouch that does lengthen a
  // running period stops being recorded as that.
  it('is a grant after an expired period, also on a repeat, and an extension of a running one', () => {
    const voucher = buildVoucher('tier2');
    const lapsed = freshMember();
    lapsePeriod(lapsed);

    expect(aps.applyVouch(voucher, lapsed, 'back again').status).toBe('granted');
    expect(aps.applyVouch(voucher, lapsed, 'back again')).toEqual({ status: 'own_repeat', first: 'granted' });
    expect(apGrants(lapsed).map((r) => r.change_type)).toEqual(['grant', 'expire', 'grant']);
    expect([auditCount(lapsed, 'active_player.grant'), auditCount(lapsed, 'active_player.extend')]).toEqual([1, 0]);

    const running = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: running, created_at: isoDaysFromNow(-700), change_type: 'grant', new_active_player_expires_at: NEAR_FUTURE_AP,
    });
    db.close();
    expect(aps.applyVouch(voucher, running, 'still at it').status).toBe('extended');
    expect(apGrants(running).map((r) => r.change_type)).toEqual(['grant', 'extend']);
    expect([auditCount(running, 'active_player.grant'), auditCount(running, 'active_player.extend')]).toEqual([0, 1]);
  });

  it('Tier 3 voucher is allowed', () => {
    const voucher = buildVoucher('tier3');
    const target = freshMember();
    const result = aps.applyVouch(voucher, target, 'fine');
    expect(result.status).toBe('granted');
  });

  it('Tier 1 voucher is rejected', () => {
    const voucher = buildVoucher('tier1');
    const target = freshMember();
    expect(() => aps.applyVouch(voucher, target, 'no')).toThrow(
      /must be Tier 2 or Tier 3/,
    );
  });

  it('Tier 0 voucher is rejected', () => {
    const voucher = freshMember();
    const target = freshMember();
    expect(() => aps.applyVouch(voucher, target, 'no')).toThrow(
      /must be Tier 2 or Tier 3/,
    );
  });

  it('target Tier 1+: returns no-op and writes nothing (no vouch row, no AP row, no audit row)', () => {
    const voucher = buildVoucher('tier2');
    const target = freshMember();
    setMemberTier(target, 'tier1');
    const auditBefore = allAuditCount(target);

    const result = aps.applyVouch(voucher, target, 'try');

    expect(result).toEqual({ status: 'noop', reason: 'tier1_plus_no_op' });
    expect(apGrants(target)).toHaveLength(0);
    expect(vouchRows(target)).toHaveLength(0);
    expect(allAuditCount(target)).toBe(auditBefore);
  });

  it('rejects self-vouch at the service layer (DB CHECK is the backstop)', () => {
    const voucher = buildVoucher('tier2');
    expect(() => aps.applyVouch(voucher, voucher, 'me')).toThrow(/yourself/);
    expect(vouchRows(voucher)).toHaveLength(0);
  });

  it('rejects oversized reason text (1MB)', () => {
    const voucher = buildVoucher('tier2');
    const target = freshMember();
    const huge = 'x'.repeat(1_000_000);
    expect(() => aps.applyVouch(voucher, target, huge)).toThrow(/exceeds/);
    expect(apGrants(target)).toHaveLength(0);
    expect(vouchRows(target)).toHaveLength(0);
  });

  // Defect caught: a stored reason that reads differently from the characters
  // it holds, because a hidden one reverses how the page shows it.
  it('removes text-reversing characters from a vouch reason and keeps the rest, in the vouch and AP grant rows', () => {
    const voucher = buildVoucher('tier2');
    const target = freshMember();
    const sneaky = '\u202Ereversed\u202C + \u200Djoiner';

    aps.applyVouch(voucher, target, sneaky);

    expect(vouchRows(target)[0].reason_text).toBe('reversed + \u200Djoiner');
    expect(apGrants(target)[0].reason_text).toBe('reversed + \u200Djoiner');
  });

  // Defect caught: the voucher's note, text a member typed, is copied into the
  // audit log, which no erasure can reach.
  it('keeps the voucher note on the vouch and grant rows and out of the audit row', () => {
    const voucher = buildVoucher('tier2');
    const target = freshMember();
    aps.applyVouch(voucher, target, 'Saw them at the regional jam.');

    expect(apGrants(target)[0].reason_text).toBe('Saw them at the regional jam.');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare(
      "SELECT reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'active_player.grant'",
    ).get(target) as { reason_text: string | null; metadata_json: string };
    db.close();
    expect(row.reason_text).toBeNull();
    expect(row.metadata_json).not.toContain('regional jam');
  });

  it('rate-limit: 6th vouch within window throws RateLimitedError', async () => {
    const voucher = buildVoucher('tier2');
    // Five distinct targets, all under the limit.
    for (let i = 0; i < 5; i += 1) {
      const target = freshMember();
      aps.applyVouch(voucher, target, `vouch ${i}`);
    }
    const sixthTarget = freshMember();
    const { RateLimitedError } = await import('../../src/services/serviceErrors');
    expect(() => aps.applyVouch(voucher, sixthTarget, 'too many')).toThrow(
      RateLimitedError,
    );
    // No AP row written for the rejected target.
    expect(apGrants(sixthTarget)).toHaveLength(0);
  });

  it('rate-limit: no-op vouches against Tier 1+ targets do NOT consume the limit', () => {
    // Target-tier check runs before the rate-limit check, so no-op vouches
    // bypass the limiter. Verify by performing 5 no-op vouches and then a
    // real vouch that should still succeed.
    const voucher = buildVoucher('tier2');
    for (let i = 0; i < 5; i += 1) {
      const target = freshMember();
      setMemberTier(target, 'tier1');
      aps.applyVouch(voucher, target, `noop ${i}`);
    }
    const realTarget = freshMember();
    const result = aps.applyVouch(voucher, realTarget, 'real');
    expect(result.status).toBe('granted');
  });

  it('granted vouch enqueues a confirmation email to the vouched member naming the voucher and expiry', () => {
    const db = new BetterSqlite3(dbPath);
    memberCounter += 1;
    const voucher = insertMember(db, { slug: `vmail_voucher_${memberCounter}`, display_name: 'Jane Voucher' });
    const target = insertMember(db, {
      slug: `vmail_target_${memberCounter}`,
      login_email: 'vmail-target@example.com',
      display_name: 'Bob Target',
    });
    db.close();
    setMemberTier(voucher, 'tier2');

    const result = aps.applyVouch(voucher, target, 'great player');
    expect(result.status).toBe('granted');
    if (result.status !== 'granted') throw new Error('expected granted');

    const expected = renderSidecarTemplate('vouch_confirmation', {
      voucherName: 'Jane Voucher',
      expiryDate: result.expiresAt.slice(0, 10),
    });
    const mail = outboxFor(target);
    expect(mail).toHaveLength(1);
    expect(mail[0].recipient_email).toBe('vmail-target@example.com');
    expect(mail[0].subject).toBe(expected.subject);
    expect(mail[0].body_text).toBe(expected.bodyText);
    // Keyed on the AP grant id (apg_...), so a same-millisecond second vouch
    // cannot collide with this confirmation.
    expect(mail[0].idempotency_key).toMatch(/^vouch_confirmation:apg_/);
  });

  it('no-op vouch against a Tier 1+ target enqueues no confirmation email', () => {
    const voucher = buildVoucher('tier2');
    const target = freshMember();
    setMemberTier(target, 'tier1');

    const result = aps.applyVouch(voucher, target, 'nope');
    expect(result.status).toBe('noop');
    expect(outboxFor(target)).toHaveLength(0);
  });

  it('vouch for a member with no deliverable email still grants and enqueues nothing without throwing', () => {
    const db = new BetterSqlite3(dbPath);
    memberCounter += 1;
    const target = insertMember(db, {
      slug: `vmail_nomail_${memberCounter}`,
      personal_data_purged_at: '2025-01-01T00:00:00.000Z',
    });
    db.close();
    const voucher = buildVoucher('tier2');

    const result = aps.applyVouch(voucher, target, 'ok');
    expect(result.status).toBe('granted');
    expect(apGrants(target)).toHaveLength(1);
    expect(outboxFor(target)).toHaveLength(0);
  });

  it('vouch for a deceased member grants but enqueues no confirmation email', () => {
    const db = new BetterSqlite3(dbPath);
    memberCounter += 1;
    const target = insertMember(db, {
      slug: `vmail_deceased_${memberCounter}`,
      is_deceased: 1,
      deceased_at: '2025-01-01T00:00:00.000Z',
    });
    db.close();
    const voucher = buildVoucher('tier2');

    const result = aps.applyVouch(voucher, target, 'ok');
    expect(result.status).toBe('granted');
    expect(outboxFor(target)).toHaveLength(0);
  });
});

describe('the one-time club-join Active Player grant', () => {
  function buildAffiliation(memberId: string): string {
    const db = new BetterSqlite3(dbPath);
    const clubId = insertClub(db);
    const affId = insertMemberClubAffiliation(db, memberId, clubId);
    db.close();
    return affId;
  }

  it('Tier 0 with no AP history: writes a one-time grant row', () => {
    const id = freshMember();
    const affId = buildAffiliation(id);

    const result = dbMod.transaction(() => aps.applyClubJoinInTx(ORGANIZER, id, affId));

    expect(result.status).toBe('granted');
    const rows = apGrants(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      change_type: 'grant',
      reason_code: 'club_join_one_time_active_player_grant',
      related_club_affiliation_id: affId,
    });
    expect(rows[0].related_club_id).toBeTruthy();
  });

  // Defect caught: a grant a person caused reads as the system's act while
  // naming that person, so the row contradicts itself about who did it.
  it('a club join and an attendance are audited as the act of whoever did them', () => {
    const joiner = freshMember();
    const affId = buildAffiliation(joiner);
    dbMod.transaction(() => aps.applyClubJoinInTx({ type: 'member', id: joiner }, joiner, affId));
    const attendee = freshMember();
    const regId = buildRegistration(buildEvent().eventId, attendee);
    aps.applyAttendance({ type: 'admin', id: ACTOR_ID }, attendee, regId, isoDaysFromNow(-1).slice(0, 10));

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const actorOf = (memberId: string): unknown => db.prepare(
      "SELECT actor_type, actor_member_id FROM audit_entries WHERE entity_id = ? AND action_type = 'active_player.grant'",
    ).all(memberId);
    expect(actorOf(joiner)).toEqual([{ actor_type: 'member', actor_member_id: joiner }]);
    expect(actorOf(attendee)).toEqual([{ actor_type: 'admin', actor_member_id: ACTOR_ID }]);
    db.close();
  });

  it('lifetime idempotency: second call after a prior AP row is a no-op (broader than schema unique)', () => {
    const id = freshMember();
    // Seed a prior AP row from attendance (different reason_code than club-join).
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: FUTURE_AP,
      reason_code: 'official_event_attendance',
    });
    db.close();
    const affId = buildAffiliation(id);

    const result = dbMod.transaction(() => aps.applyClubJoinInTx(ORGANIZER, id, affId));

    expect(result).toEqual({
      status: 'noop',
      reason: 'already_active_player_history',
    });
    // No new club-join row should have been added.
    expect(
      apGrants(id).filter(
        (r) => r.reason_code === 'club_join_one_time_active_player_grant',
      ),
    ).toHaveLength(0);
  });

  it('blocked even after a prior expired AP row (lifetime scope is "ever AP", not "current AP")', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: PAST_AP,
      reason_code: 'official_event_attendance',
    });
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'expire',
      new_active_player_expires_at: null,
      reason_code: 'active_player_expired',
    });
    db.close();
    const affId = buildAffiliation(id);

    const result = dbMod.transaction(() => aps.applyClubJoinInTx(ORGANIZER, id, affId));

    expect(result.status).toBe('noop');
  });

  it('Tier 1+ target: returns no-op and writes only the audit entry', () => {
    const id = freshMember();
    setMemberTier(id, 'tier1');
    const affId = buildAffiliation(id);

    const result = dbMod.transaction(() => aps.applyClubJoinInTx(ORGANIZER, id, affId));

    expect(result).toEqual({ status: 'noop', reason: 'tier1_plus_no_op' });
    expect(apGrants(id)).toHaveLength(0);
  });

  it('rejects an affiliation that belongs to a different member', () => {
    const idA = freshMember();
    const idB = freshMember();
    const affA = buildAffiliation(idA);
    expect(() => dbMod.transaction(() => aps.applyClubJoinInTx(ORGANIZER, idB, affA))).toThrow(
      /does not belong to member/,
    );
  });

  it('rejects an unknown affiliationId', () => {
    const id = freshMember();
    expect(() => dbMod.transaction(() => aps.applyClubJoinInTx(ORGANIZER, id, 'aff-bogus'))).toThrow(
      /not found/,
    );
  });

  it('applyClubJoinInTx run inside a committing caller transaction writes the grant', () => {
    const id = freshMember();
    const affId = buildAffiliation(id);
    dbMod.transaction(() => {
      aps.applyClubJoinInTx(ORGANIZER, id, affId);
    });
    const rows = apGrants(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_code).toBe('club_join_one_time_active_player_grant');
  });

  it('applyClubJoinInTx co-commits: a caller transaction that throws rolls back the grant', () => {
    const id = freshMember();
    const affId = buildAffiliation(id);
    expect(() =>
      dbMod.transaction(() => {
        aps.applyClubJoinInTx(ORGANIZER, id, affId);
        throw new Error('caller fails after the grant');
      }),
    ).toThrow('caller fails');
    // The grant participated in the caller's transaction and rolled back with it,
    // so no orphaned grant survives a post-grant caller failure.
    expect(apGrants(id)).toHaveLength(0);
  });
});

describe('applyExpiry', () => {
  it('writes an `expire` row when latest grant has past expiry', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: PAST_AP,
      reason_code: 'official_event_attendance',
    });
    db.close();

    const result = aps.applyExpiry(id);

    expect(result).toEqual({ ok: true, expired: true });
    const rows = apGrants(id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      change_type: 'expire',
      reason_code: 'active_player_expired',
      new_active_player_expires_at: null,
    });
  });

  it('no-op when latest grant is already `expire`', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: PAST_AP,
    });
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'expire',
      new_active_player_expires_at: null,
      reason_code: 'active_player_expired',
    });
    db.close();

    const result = aps.applyExpiry(id);

    expect(result).toEqual({ ok: true, expired: false });
    expect(apGrants(id)).toHaveLength(2);
  });

  it('no-op when latest expiry is still in the future', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: NEAR_FUTURE_AP,
    });
    db.close();

    const result = aps.applyExpiry(id);

    expect(result).toEqual({ ok: true, expired: false });
    expect(apGrants(id)).toHaveLength(1);
  });

  it('no-op when member has no AP rows at all', () => {
    const id = freshMember();
    const result = aps.applyExpiry(id);
    expect(result).toEqual({ ok: true, expired: false });
  });
});

describe('member_active_player_current — a wall clock stepping backward between two writes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Defect caught: the host clock steps back a second or two (a hypervisor
  // time sync, an NTP correction) between an administrator granting a standing
  // and taking it back, the take-back row is stamped earlier than the grant,
  // and the member keeps an Active Player standing the administrator removed.
  it('a correction written after the clock stepped back is the standing the member holds', () => {
    const id = freshMember();
    vi.useFakeTimers({ toFake: ['Date'] });
    // Anchored to now, because the status view compares the expiry with
    // SQLite's own clock, which fake timers cannot move.
    aps.correctExpiry(ACTOR_ID, id, isoDaysFromNow(100), 'granted in error, first pass');
    expect(aps.getStatus(id).is_active_player).toBe(1);

    vi.setSystemTime(Date.now() - 2000);
    expect(aps.correctExpiry(ACTOR_ID, id, null, 'standing taken back')).toEqual({
      status: 'corrected', expiresAt: null,
    });

    expect(aps.getStatus(id)).toMatchObject({
      is_active_player: 0,
      active_player_expires_at: null,
      latest_active_player_reason_code: 'admin_correction',
    });
  });

  // Defect caught: the newest row was written by another process (the worker's
  // daily run, or this one before a restart) whose ids sort above any this
  // process mints, and its stamp is ahead of this clock. A new row stamped equal
  // to it ties, the id breaks the tie the wrong way, and the correction is lost.
  it('a correction is the standing even when the earlier row carries a later stamp and a higher id', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      id: 'apg_ffffffffffffffffffffffffffffffff',
      created_at: new Date(Date.now() + 2000).toISOString(),
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: isoDaysFromNow(100),
      reason_code: 'admin_correction',
    });
    db.close();
    expect(aps.getStatus(id).is_active_player).toBe(1);

    aps.correctExpiry(ACTOR_ID, id, null, 'standing taken back');

    expect(aps.getStatus(id)).toMatchObject({ is_active_player: 0, active_player_expires_at: null });
  });
});

describe("an administrator's correction reason is stored cleaned", () => {
  // Defect caught: markup, a control character or a run of spaces typed into
  // the reason reaches the ledger and the audit trail as typed, or markup alone
  // is stored as if a reason had been given.
  it('writes the cleaned reason to the ledger and audit row, and holds one that is only markup as none', () => {
    const id = freshMember();
    aps.correctExpiry(ACTOR_ID, id, isoDaysFromNow(100), '<b>Granted</b> in\u0085 error,   first pass.');
    expect(apGrants(id).map((r) => r.reason_text)).toEqual(['Granted in error, first pass.']);
    expect(correctionReasons(id)).toEqual(['Granted in error, first pass.']);

    const unexplained = freshMember();
    aps.correctExpiry(ACTOR_ID, unexplained, isoDaysFromNow(100), '<script></script><b></b>');
    expect(apGrants(unexplained).map((r) => r.reason_text)).toEqual([null]);
    expect(correctionReasons(unexplained)).toEqual([null]);
  });

  // Defect caught: an administrator cannot grant or lengthen a standing without
  // inventing a reason, or the member's email shows a note nobody wrote.
  it('grants and lengthens a standing with no reason, holding none and emailing no note', () => {
    const id = freshMember();
    aps.correctExpiry(ACTOR_ID, id, isoDaysFromNow(100), null);
    aps.correctExpiry(ACTOR_ID, id, isoDaysFromNow(200), null);

    expect(aps.getStatus(id).active_player_expires_at?.slice(0, 10)).toBe(isoDaysFromNow(200).slice(0, 10));
    expect(apGrants(id).map((r) => r.reason_text)).toEqual([null, null]);
    expect(correctionReasons(id)).toEqual([null, null]);
    const mail = outboxFor(id);
    expect(mail).toHaveLength(2);
    for (const m of mail) expect(m.body_text).not.toMatch(/note:|null/);
  });

  // Defect caught: a member's standing is cut short or taken away, and neither
  // they nor the record is told why.
  it('refuses to shorten or end a standing with no reason, writing nothing', () => {
    const id = freshMember();
    aps.correctExpiry(ACTOR_ID, id, isoDaysFromNow(100), null);
    const standing = aps.getStatus(id);
    const audits = allAuditCount(id);

    for (const [act, expiresAt] of [['shortened by a day', isoDaysFromNow(99)], ['ended', null]] as const) {
      for (const reason of [null, '   ', '<b></b>']) {
        expect(() => aps.correctExpiry(ACTOR_ID, id, expiresAt, reason), act).toThrow(/Enter the reason/);
      }
    }
    expect(aps.getStatus(id)).toEqual(standing);
    expect(apGrants(id)).toHaveLength(1);
    expect(allAuditCount(id)).toBe(audits);
    expect(outboxFor(id)).toHaveLength(1);
  });

  function correctionReasons(id: string): Array<string | null> {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const rows = db.prepare(
      "SELECT reason_text FROM audit_entries WHERE entity_id = ? AND action_type = 'active_player.admin_correction'",
    ).all(id) as Array<{ reason_text: string | null }>;
    db.close();
    return rows.map((r) => r.reason_text);
  }
});
