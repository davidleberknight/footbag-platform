/**
 * Integration tests for membershipTieringService.
 *
 * Covers tiering service edge cases:
 *   - Tier 0 buys Tier 1 / Tier 2 ends current Active Player
 *   - Tier 0 / Tier 1 / Tier 2 → Tier 3 governance with correct underlying
 *   - Tier 0 with AP → Tier 3 ends AP (paired ledger writes in one transaction)
 *   - HoF / BAP induction on Tier 0/1/2 grants Tier 2; on Tier 3 updates underlying
 *   - governance_removed reverts to the underlying tier in force, which a claim or its undoing may have moved
 *   - DB CHECK rejection when governance rows omit underlying tier columns
 *   - Admin override writes a correct row, its reason mandatory only to lower a tier
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember,
  insertActivePlayerGrant,
  insertMemberTierGrant,
  insertPayment,
} from '../fixtures/factories';
import { renderSidecarTemplate } from '../fixtures/testDb';
import { uuidv7Hex } from '../../src/services/uuidv7';

const { dbPath } = setTestEnv('3091');

/* eslint-disable @typescript-eslint/consistent-type-imports */
let mts: typeof import('../../src/services/membershipTieringService');
let transaction: typeof import('../../src/db/db').transaction;
/* eslint-enable @typescript-eslint/consistent-type-imports */

const ADMIN_ID = 'member-admin';
const FUTURE_AP = '2099-01-01T00:00:00.000Z';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'tier_admin', is_admin: 1 });
  db.close();
  mts = await import('../../src/services/membershipTieringService');
  transaction = (await import('../../src/db/db')).transaction;
});

afterAll(() => cleanupTestDb(dbPath));

let memberCounter = 0;
function freshMember(overrides: Partial<Parameters<typeof insertMember>[1]> = {}): string {
  const db = new BetterSqlite3(dbPath);
  memberCounter += 1;
  const id = `member-tier-${memberCounter}`;
  insertMember(db, { id, slug: `tier_${memberCounter}`, ...overrides });
  db.close();
  return id;
}

let paymentCounter = 0;
function freshPayment(memberId: string, tier: 'tier1' | 'tier2'): string {
  const db = new BetterSqlite3(dbPath);
  paymentCounter += 1;
  const id = `pay-test-mt-${paymentCounter}`;
  insertPayment(db, {
    id,
    member_id: memberId,
    payment_type: 'membership',
    purchased_tier_status: tier,
    status: 'succeeded',
  });
  db.close();
  return id;
}

interface TierGrantRow {
  id: string;
  change_type: string;
  old_tier_status: string | null;
  new_tier_status: string;
  old_underlying_tier_status: string | null;
  new_underlying_tier_status: string | null;
  reason_code: string;
  reason_text: string | null;
  related_payment_id: string | null;
  actor_member_id: string | null;
  created_at: string;
}

interface ApGrantRow {
  id: string;
  change_type: string;
  old_active_player_expires_at: string | null;
  new_active_player_expires_at: string | null;
  reason_code: string;
  actor_member_id: string | null;
  created_at: string;
}

function tierGrants(memberId: string): TierGrantRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT id, change_type, old_tier_status, new_tier_status,
              old_underlying_tier_status, new_underlying_tier_status,
              reason_code, reason_text, related_payment_id,
              actor_member_id, created_at
       FROM member_tier_grants
       WHERE member_id = ?
       ORDER BY created_at, id`,
    )
    .all(memberId) as TierGrantRow[];
  db.close();
  return rows;
}

function apGrants(memberId: string): ApGrantRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT id, change_type,
              old_active_player_expires_at, new_active_player_expires_at,
              reason_code, actor_member_id, created_at
       FROM active_player_grants
       WHERE member_id = ?
       ORDER BY created_at, id`,
    )
    .all(memberId) as ApGrantRow[];
  db.close();
  return rows;
}

function seedActivePlayer(memberId: string, expiresAt = FUTURE_AP): void {
  const db = new BetterSqlite3(dbPath);
  insertActivePlayerGrant(db, {
    member_id: memberId,
    change_type: 'grant',
    new_active_player_expires_at: expiresAt,
    reason_code: 'official_event_attendance',
  });
  db.close();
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
       ORDER BY created_at, id`,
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

function auditFor(memberId: string, actionType: string): Array<{ metadata_json: string | null }> {
  return auditRowsFor(memberId, actionType);
}

function auditRowsFor(memberId: string, actionType: string): Array<{ id: string; metadata_json: string | null }> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      `SELECT id, metadata_json FROM audit_entries
       WHERE entity_id = ? AND action_type = ?`,
    )
    .all(memberId, actionType) as Array<{ id: string; metadata_json: string | null }>;
  db.close();
  return rows;
}

describe('getTierStatus', () => {
  it('returns tier0 with null underlying for a member with no ledger entry', () => {
    const id = freshMember();
    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier0',
      underlying_tier_status: null,
    });
  });

  it('throws NotFoundError for an unknown member id', () => {
    expect(() => mts.getTierStatus('does-not-exist')).toThrow(/not found/i);
  });
});

describe('applyPurchaseGrant', () => {
  it('Tier 0 buys Tier 1: ends current AP and writes both ledger rows', () => {
    const id = freshMember();
    seedActivePlayer(id);
    expect(mts.getTierStatus(id).tier_status).toBe('tier0');

    const paymentId = freshPayment(id, 'tier1');
    mts.applyPurchaseGrant(id, id, paymentId, 'tier1');

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier1',
      underlying_tier_status: null,
    });
    const tg = tierGrants(id);
    expect(tg).toHaveLength(1);
    expect(tg[0]).toMatchObject({
      change_type: 'grant',
      old_tier_status: 'tier0',
      new_tier_status: 'tier1',
      reason_code: 'purchase.tier1',
      related_payment_id: paymentId,
      actor_member_id: id,
    });
    const ap = apGrants(id);
    expect(ap).toHaveLength(2);
    expect(ap[1]).toMatchObject({
      change_type: 'end',
      old_active_player_expires_at: FUTURE_AP,
      new_active_player_expires_at: null,
      reason_code: 'membership_upgrade_ended_active_player',
      actor_member_id: id,
    });
  });

  it('Tier 0 buys Tier 2: ends current AP and writes both ledger rows', () => {
    const id = freshMember();
    seedActivePlayer(id);

    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    const tg = tierGrants(id);
    expect(tg[0]).toMatchObject({
      change_type: 'grant',
      old_tier_status: 'tier0',
      new_tier_status: 'tier2',
      reason_code: 'purchase.tier2',
    });
    const ap = apGrants(id);
    expect(ap.find((r) => r.change_type === 'end')).toBeDefined();
  });

  it('Tier 0 without AP: writes the tier grant only (no AP end row)', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    expect(tierGrants(id)).toHaveLength(1);
    expect(apGrants(id)).toHaveLength(0);
  });
});

describe('applyHonorGrant', () => {
  it('Tier 0 → HoF: writes Tier 2 grant and ends current AP', () => {
    const id = freshMember();
    seedActivePlayer(id);

    mts.applyHonorGrant(ADMIN_ID, id, 'hof');

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier2',
      underlying_tier_status: null,
    });
    const tg = tierGrants(id);
    expect(tg[0]).toMatchObject({
      change_type: 'grant',
      old_tier_status: 'tier0',
      new_tier_status: 'tier2',
      reason_code: 'honor.hof_tier2_grant',
      actor_member_id: ADMIN_ID,
    });
    expect(apGrants(id).some((r) => r.change_type === 'end')).toBe(true);
  });

  it('Tier 1 → BAP: writes Tier 2 grant; no AP rows', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');

    mts.applyHonorGrant(ADMIN_ID, id, 'bap');

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    const latest = tierGrants(id).at(-1)!;
    expect(latest).toMatchObject({
      change_type: 'grant',
      old_tier_status: 'tier1',
      new_tier_status: 'tier2',
      reason_code: 'honor.bap_tier2_grant',
    });
    expect(apGrants(id)).toHaveLength(0);
  });

  it('Tier 3 (underlying tier1) → HoF: writes governance_set updating underlying to tier2', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    mts.setGovernanceTier3(ADMIN_ID, id);
    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier3',
      underlying_tier_status: 'tier1',
    });

    mts.applyHonorGrant(ADMIN_ID, id, 'hof');

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier3',
      underlying_tier_status: 'tier2',
    });
    const latest = tierGrants(id).at(-1)!;
    expect(latest).toMatchObject({
      change_type: 'governance_set',
      old_tier_status: 'tier3',
      new_tier_status: 'tier3',
      old_underlying_tier_status: 'tier1',
      new_underlying_tier_status: 'tier2',
      reason_code: 'honor.hof_tier2_grant',
    });
  });

  it('HoF grant enqueues a congratulatory email to the member', () => {
    const id = freshMember({ login_email: 'hof-winner@example.com' });

    mts.applyHonorGrant(ADMIN_ID, id, 'hof');

    const expected = renderSidecarTemplate('honor_congratulation_hof');
    const mail = outboxFor(id);
    expect(mail).toHaveLength(1);
    expect(mail[0].recipient_email).toBe('hof-winner@example.com');
    expect(mail[0].subject).toBe(expected.subject);
    expect(mail[0].body_text).toBe(expected.bodyText);
    // Keyed on the grant's own audit row, so one grant congratulates once.
    const grantAudit = auditRowsFor(id, 'tier.hof_grant');
    expect(grantAudit).toHaveLength(1);
    expect(mail[0].idempotency_key).toBe(`honor_congratulation:${grantAudit[0].id}:${id}`);
  });

  it('BAP grant enqueues a congratulatory email naming the Big Add Posse', () => {
    const id = freshMember();

    mts.applyHonorGrant(ADMIN_ID, id, 'bap');

    const expected = renderSidecarTemplate('honor_congratulation_bap');
    expect(outboxFor(id)[0].body_text).toBe(expected.bodyText);
  });

  it('HoF grant on a Tier 3 member words the honor as setting the underlying tier', () => {
    // A Tier 3 member is the only precondition this asserts; reach it with one
    // governance grant.
    const id = freshMember();
    mts.setGovernanceTier3(ADMIN_ID, id);

    mts.applyHonorGrant(ADMIN_ID, id, 'hof');

    const expected = renderSidecarTemplate('honor_congratulation_hof_tier3');
    // The board grant above sent its own tier-change notice; only the
    // congratulation is under test here.
    const mail = outboxFor(id).filter((m) => m.idempotency_key?.startsWith('honor_congratulation:'));
    expect(mail).toHaveLength(1);
    expect(mail[0].body_text).toBe(expected.bodyText);
    // The Tier 3 variant must not claim Tier 2 is the member's current tier.
    expect(mail[0].body_text).toContain('underlying');
  });

  it('honor grant for a member with no deliverable email still grants and enqueues nothing', () => {
    const id = freshMember({ personal_data_purged_at: '2025-01-01T00:00:00.000Z' });

    mts.applyHonorGrant(ADMIN_ID, id, 'hof');

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    expect(outboxFor(id)).toHaveLength(0);
  });

  it('posthumous honor grant for a deceased member enqueues no email', () => {
    const id = freshMember({ is_deceased: 1, deceased_at: '2025-01-01T00:00:00.000Z' });

    mts.applyHonorGrant(ADMIN_ID, id, 'hof');

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    expect(outboxFor(id)).toHaveLength(0);
  });
});

describe('setGovernanceTier3', () => {
  it('Tier 0 → Tier 3: underlying=tier1; ends AP; both rows written', () => {
    const id = freshMember();
    seedActivePlayer(id);

    mts.setGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier3',
      underlying_tier_status: 'tier1',
    });
    const tg = tierGrants(id);
    expect(tg[0]).toMatchObject({
      change_type: 'governance_set',
      old_tier_status: 'tier0',
      new_tier_status: 'tier3',
      new_underlying_tier_status: 'tier1',
      reason_code: 'governance.tier3_set',
    });
    const apEnd = apGrants(id).find((r) => r.change_type === 'end');
    expect(apEnd).toMatchObject({
      reason_code: 'tier3_grant_ended_active_player',
      actor_member_id: ADMIN_ID,
      new_active_player_expires_at: null,
    });
  });

  it('Tier 1 → Tier 3: underlying=tier1', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');

    mts.setGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier3',
      underlying_tier_status: 'tier1',
    });
  });

  it('Tier 2 → Tier 3: underlying=tier2', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');

    mts.setGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier3',
      underlying_tier_status: 'tier2',
    });
  });

  it('rejects re-grant to a member who is already Tier 3', () => {
    const id = freshMember();
    mts.setGovernanceTier3(ADMIN_ID, id);

    expect(() => mts.setGovernanceTier3(ADMIN_ID, id)).toThrow(/already Tier 3/);
  });

  // Defect caught: the write trusts the page to have checked, so a request that
  // skips the review seats someone who has died, is suspended or is no person.
  it('refuses a deceased, a suspended and the system account, writing nothing, and accepts an administrator-restricted member', () => {
    const at = '2026-01-01T00:00:00.000Z';
    for (const [state, says] of [
      [{ is_deceased: 1 }, /deceased/],
      [{ restricted_at: at, restriction_reason: 'Board decision', restricted_until: '2099-01-01' }, /suspended/],
      [{ is_system: 1 }, /own account/],
    ] as const) {
      const id = freshMember(state);
      let thrown: unknown;
      try { mts.setGovernanceTier3(ADMIN_ID, id); } catch (err) { thrown = err; }
      expect((thrown as Error | undefined)?.name, String(says)).toBe('ValidationError');
      expect((thrown as Error).message).toMatch(says);
      expect(tierGrants(id)).toHaveLength(0);
    }
    const restricted = freshMember({ restricted_at: at, restriction_reason: 'Under review' });
    mts.setGovernanceTier3(ADMIN_ID, restricted);
    expect(mts.getTierStatus(restricted).tier_status).toBe('tier3');
  });

  it('writes both the tier-grant and AP-end rows in the same transaction (atomicity)', () => {
    const id = freshMember();
    seedActivePlayer(id);

    mts.setGovernanceTier3(ADMIN_ID, id);

    const tg = tierGrants(id);
    const ap = apGrants(id);
    const tierTs = tg.find((r) => r.change_type === 'governance_set')!.created_at;
    const apTs = ap.find((r) => r.change_type === 'end')!.created_at;
    expect(tierTs).toBe(apTs);
  });
});

describe('removeGovernanceTier3', () => {
  it('reverts to the underlying tier captured by the latest governance_set row', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');
    mts.setGovernanceTier3(ADMIN_ID, id);
    expect(mts.getTierStatus(id).underlying_tier_status).toBe('tier2');

    mts.removeGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier2',
      underlying_tier_status: null,
    });
    const latest = tierGrants(id).at(-1)!;
    expect(latest).toMatchObject({
      change_type: 'governance_removed',
      old_tier_status: 'tier3',
      new_tier_status: 'tier2',
      old_underlying_tier_status: 'tier2',
      new_underlying_tier_status: null,
      reason_code: 'governance.tier3_removed',
    });
  });

  it('reverts to tier1 when the prior path was Tier 0 → Tier 3', () => {
    const id = freshMember();
    mts.setGovernanceTier3(ADMIN_ID, id);

    mts.removeGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id).tier_status).toBe('tier1');
  });

  it('rejects when the member is not currently Tier 3', () => {
    const id = freshMember();
    expect(() => mts.removeGovernanceTier3(ADMIN_ID, id)).toThrow(/not Tier 3/);
  });

  it('after a HoF-on-Tier3 governance_set, removal reverts to the updated underlying (tier2)', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    mts.setGovernanceTier3(ADMIN_ID, id);
    mts.applyHonorGrant(ADMIN_ID, id, 'hof');
    expect(mts.getTierStatus(id).underlying_tier_status).toBe('tier2');

    mts.removeGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
  });

  it('leaves an administrator who entered Tier 3 from Tier 1 at Tier 2, with the grant on the ledger', () => {
    // An administrator always holds at least Tier 2. Reverting to the recorded
    // underlying Tier 1 alone would leave an admin below the role's floor.
    const id = freshMember({ is_admin: 1 });
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    mts.setGovernanceTier3(ADMIN_ID, id);
    expect(mts.getTierStatus(id).underlying_tier_status).toBe('tier1');

    mts.removeGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier2', underlying_tier_status: null });
    // ordering-is-the-contract: member_tier_current reads the last row by (created_at, id), so the grant must land after the removal.
    const [removed, restored] = tierGrants(id).slice(-2);
    expect(removed).toMatchObject({
      change_type: 'governance_removed', new_tier_status: 'tier1', reason_code: 'governance.tier3_removed',
    });
    expect(restored).toMatchObject({
      change_type: 'grant', old_tier_status: 'tier1', new_tier_status: 'tier2',
      reason_code: 'admin.role_tier2_invariant',
    });
    const audits = auditFor(id, 'tier.governance_removed');
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].metadata_json ?? '{}')).toMatchObject({
      revert_to: 'tier1', admin_tier2_invariant_to: 'tier2',
    });
    // Defect caught: the notice names the reverted Tier 1 when the role's
    // floor has put the administrator back at Tier 2.
    const [removedAudit] = auditRowsFor(id, 'tier.governance_removed');
    const notice = outboxFor(id).find((m) => m.idempotency_key === `tier_change_notice:${removedAudit.id}:${id}`);
    expect(notice?.body_text).toBe(renderSidecarTemplate('tier_change_notice', {
      tierLabel: 'Tier 2 IFPA Organizer Member', reasonLine: '',
    }).bodyText);
  });
});

describe('admin-role notices', () => {
  // Defect caught: the notice is keyed on something other than the act, so a
  // member granted the role again after a revoke is never told the second time.
  it('a grant, a revoke and a second grant each tell the member', () => {
    const id = freshMember();
    mts.grantAdminRole(ADMIN_ID, id, 'Joining the team.');
    mts.revokeAdminRole(ADMIN_ID, id, 'Stepping back.');
    mts.grantAdminRole(ADMIN_ID, id, 'Returning.');

    const notices = outboxFor(id).filter((m) => m.idempotency_key?.startsWith('admin_role_change:'));
    const acts = [
      ...auditRowsFor(id, 'admin.role_granted'),
      ...auditRowsFor(id, 'admin.role_revoked'),
    ];
    expect(acts).toHaveLength(3);
    expect(notices.map((m) => m.idempotency_key).sort())
      .toEqual(acts.map((a) => `admin_role_change:${a.id}:${id}`).sort());
  });

  // Defect caught: two administrators each revoking the other at the same
  // moment both succeed, because each request was authorised before the
  // other's revoke landed, leaving no administrator at all.
  it('refuses a revoke from an actor who is no longer an administrator, changing nothing', () => {
    const a = freshMember();
    const b = freshMember();
    mts.grantAdminRole(ADMIN_ID, a, 'Joining the team.');
    mts.grantAdminRole(ADMIN_ID, b, 'Joining the team.');
    mts.revokeAdminRole(a, b, 'Stepping back.');
    // b was authorised before a's revoke landed; b's revoke of a must now fail.
    let thrown: unknown;
    try { mts.revokeAdminRole(b, a, 'Stepping back.'); } catch (err) { thrown = err; }
    expect((thrown as Error | undefined)?.name).toBe('ForbiddenError');
    expect(auditRowsFor(a, 'admin.role_revoked')).toHaveLength(0);
    const rdb = new BetterSqlite3(dbPath, { readonly: true });
    const row = rdb.prepare('SELECT is_admin FROM members WHERE id = ?').get(a) as { is_admin: number };
    rdb.close();
    expect(row.is_admin).toBe(1);
  });
});

describe('board standing tells the member their tier changed', () => {
  // Defect caught: an administrator puts a member on the board, or takes them
  // off it, and the member's tier changes with no word to them, unlike every
  // other tier change an administrator makes.
  it('setting and clearing board standing each send the tier-change notice, keyed on the act', () => {
    const id = freshMember({ login_email: 'board-notice@example.com' });
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');

    mts.setGovernanceTier3(ADMIN_ID, id, 'Elected to the board.');
    mts.removeGovernanceTier3(ADMIN_ID, id, 'Term ended.');

    const [setAudit] = auditRowsFor(id, 'tier.governance_set');
    const [removedAudit] = auditRowsFor(id, 'tier.governance_removed');
    const byKey = new Map(outboxFor(id).map((m) => [m.idempotency_key, m]));
    expect(byKey.get(`tier_change_notice:${setAudit.id}:${id}`)?.body_text).toBe(
      renderSidecarTemplate('tier_change_notice', {
        tierLabel: 'Tier 3 IFPA Director', reasonLine: '\nReason: Elected to the board.',
      }).bodyText,
    );
    expect(byKey.get(`tier_change_notice:${removedAudit.id}:${id}`)?.body_text).toBe(
      renderSidecarTemplate('tier_change_notice', {
        tierLabel: 'Tier 2 IFPA Organizer Member', reasonLine: '\nReason: Term ended.',
      }).bodyText,
    );
  });

  // Defect caught: a director inheriting board standing through their legacy
  // claim is sent an administrator's tier-change notice for an act no
  // administrator took.
  it('a board grant inherited at claim sends no tier-change notice', () => {
    const id = freshMember();
    transaction(() => mts.applyLegacyClaimBoardGrantInTx({ type: 'member', id }, id, {}));
    expect(outboxFor(id).filter((m) => m.idempotency_key?.startsWith('tier_change_notice:'))).toEqual([]);
  });
});

describe('applyAutoLinkRevertGrantInTx', () => {
  it('preserves a paid tier when reverting a legacy-claim grant', () => {
    const id = freshMember();
    // Paid Tier 1, then a legacy-claim grant (HoF honors) that lifted to Tier 2.
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { hasHof: true, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false }, {});
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});

    // Reverts to the paid Tier 1, not Tier 0.
    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier1',
      underlying_tier_status: null,
    });
    expect(tierGrants(id).at(-1)).toMatchObject({
      change_type: 'revoke',
      old_tier_status: 'tier2',
      new_tier_status: 'tier1',
      reason_code: 'legacy.auto_link_reported_incorrect',
    });
  });

  it('falls back to tier0 when the member held no non-legacy upgrade', () => {
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { hasHof: true, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false }, {}); // tier0 -> tier2 via honors
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});

    expect(mts.getTierStatus(id).tier_status).toBe('tier0');
    expect(tierGrants(id).at(-1)).toMatchObject({
      change_type: 'revoke',
      new_tier_status: 'tier0',
    });
  });

  it('preserves governance Tier 3 and its underlying when reverting a legacy claim', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');
    mts.setGovernanceTier3(ADMIN_ID, id); // tier3, underlying tier2
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { hasHof: true, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false }, {});

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier3',
      underlying_tier_status: 'tier2',
    });
  });

  it('leaves an administrator whose Tier 2 came only from the reverted claim at Tier 2', () => {
    // The admin grant writes no Tier 2 row for a member already at Tier 2, so
    // the claim was their only Tier 2 source; reverting it must not take an
    // administrator below the role's floor.
    const id = freshMember({ is_admin: 1 });
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { hasHof: true, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false }, {});
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    // ordering-is-the-contract: member_tier_current reads the last row by (created_at, id), so the grant must land after the revoke.
    const [revoked, restored] = tierGrants(id).slice(-2);
    expect(revoked).toMatchObject({ change_type: 'revoke', new_tier_status: 'tier0' });
    expect(restored).toMatchObject({
      change_type: 'grant', old_tier_status: 'tier0', new_tier_status: 'tier2',
      reason_code: 'admin.role_tier2_invariant',
    });
    const audits = auditFor(id, 'tier.auto_link_revert');
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].metadata_json ?? '{}')).toMatchObject({
      to: 'tier0', admin_tier2_invariant_to: 'tier2',
    });
  });
});

// A director on the current legacy board roster at cutover inherits board
// standing and Tier 3 at claim, through the same write an administrator's board
// grant uses, and the claim's bases set the tier the standing reverts to.
describe('applyLegacyClaimBoardGrantInTx', () => {
  const NO_STANDING = {
    hasHof: false, hasBap: false, everPaidTier2: false,
    everPaidTier1Lifetime: false, tier1AnnualActive: false,
  };

  function boardFlag(memberId: string): number {
    const dbh = new BetterSqlite3(dbPath, { readonly: true });
    const row = dbh.prepare('SELECT is_board FROM members WHERE id = ?').get(memberId) as
      { is_board: number };
    dbh.close();
    return row.is_board;
  }

  function governanceAudits(memberId: string): Array<{
    actor_type: string; actor_member_id: string; reason_text: string | null; metadata_json: string;
  }> {
    const dbh = new BetterSqlite3(dbPath, { readonly: true });
    const rows = dbh.prepare(
      `SELECT actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries
        WHERE entity_id = ? AND action_type = 'tier.governance_set'`,
    ).all(memberId) as Array<{
      actor_type: string; actor_member_id: string; reason_text: string | null; metadata_json: string;
    }>;
    dbh.close();
    return rows;
  }

  it('a director with no other standing becomes Tier 3 reverting to Tier 1, and Active Player ends', () => {
    // A Tier 0 entrant is never given Tier 0 to revert to, and keeping Active
    // Player alongside Tier 3 would let a lapsed record show a current status.
    const id = freshMember();
    seedActivePlayer(id);
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, NO_STANDING, {});

    const result = mts.applyLegacyClaimBoardGrantInTx({ type: 'member', id }, id, { source: 'legacy_claim' });

    expect(result).toEqual({ status: 'granted', underlying: 'tier1' });
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier3', underlying_tier_status: 'tier1' });
    expect(boardFlag(id)).toBe(1);
    expect(tierGrants(id).map((r) => r.reason_code)).toEqual([
      'legacy.claim_tier_grant', 'legacy.claim_board_grant',
    ]);
    expect(tierGrants(id).at(-1)).toMatchObject({
      change_type: 'governance_set', old_tier_status: 'tier0', new_tier_status: 'tier3',
      new_underlying_tier_status: 'tier1', actor_member_id: id,
    });
    expect(tierGrants(id).at(-1)!.reason_text).toBeTruthy();
    expect(apGrants(id).find((r) => r.change_type === 'end')).toMatchObject({
      reason_code: 'tier3_grant_ended_active_player',
    });
  });

  it('a director whose claim granted Tier 2 reverts to Tier 2', () => {
    // Reverting a Hall of Fame director to Tier 1 when the seat ends would take
    // away the Tier 2 their honor carries.
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, hasHof: true }, {});

    expect(mts.applyLegacyClaimBoardGrantInTx({ type: 'member', id }, id, {}))
      .toEqual({ status: 'granted', underlying: 'tier2' });
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier3', underlying_tier_status: 'tier2' });
  });

  it('the grant is audited as a governance change by whoever made the claim, with a reason', () => {
    // An administrator applying a vetted link is the actor on every row that
    // link writes; a governance write with no reason cannot be reviewed later.
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'admin', id: ADMIN_ID }, id, NO_STANDING, {});
    mts.applyLegacyClaimBoardGrantInTx({ type: 'admin', id: ADMIN_ID }, id, { source: 'legacy_claim' });

    const audits = governanceAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_type: 'admin', actor_member_id: ADMIN_ID });
    expect(audits[0].reason_text).toBeTruthy();
    expect(JSON.parse(audits[0].metadata_json)).toMatchObject({
      source: 'legacy_claim', from: 'tier0', new_underlying: 'tier1',
    });
  });

  it('a member already at Tier 3 keeps their standing and nothing is written', () => {
    // A second governance row would overwrite the underlying tier an
    // administrator's grant recorded.
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');
    mts.setGovernanceTier3(ADMIN_ID, id);
    const before = tierGrants(id).length;

    expect(mts.applyLegacyClaimBoardGrantInTx({ type: 'member', id }, id, {}))
      .toEqual({ status: 'noop', reason: 'already_tier3' });
    expect(tierGrants(id)).toHaveLength(before);
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier3', underlying_tier_status: 'tier2' });
    expect(governanceAudits(id)).toHaveLength(1);
  });

  it('reverting the claim takes back the board standing it conferred', () => {
    // A disputed claim would otherwise leave an impostor seated on the board
    // with Tier 3 after every other effect of the claim was undone.
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, NO_STANDING, {});
    mts.applyLegacyClaimBoardGrantInTx({ type: 'member', id }, id, {});

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});

    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier0', underlying_tier_status: null });
    expect(boardFlag(id)).toBe(0);
  });

  it('reverting a claim leaves board standing an administrator conferred', () => {
    // The revert undoes the claim, not the board's own decision to seat someone.
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, hasHof: true }, {});
    mts.setGovernanceTier3(ADMIN_ID, id);

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});

    expect(mts.getTierStatus(id).tier_status).toBe('tier3');
    expect(boardFlag(id)).toBe(1);
  });

  // Defect caught: a board seat that began and ended over a claimed Tier 2
  // writes that Tier 2 back as the seat's own, so undoing the claim leaves the
  // wrong member with a lifetime membership nobody gave them.
  it('reverting a claim after the board seat ended takes the claimed Tier 2 too', () => {
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, hasHof: true }, {});
    mts.setGovernanceTier3(ADMIN_ID, id, 'Elected to the board.');
    mts.removeGovernanceTier3(ADMIN_ID, id, 'Term ended.');
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});
    // A director from Tier 0 always leaves the board at Tier 1.
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier1', underlying_tier_status: null });
  });

  it('reverting a claim after the claim\'s own board seat ended leaves nothing of either', () => {
    // Defect caught: ending the seat a wrong claim conferred makes its Tier 1
    // floor the member's own, which undoing the claim can no longer remove.
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, NO_STANDING, {});
    mts.applyLegacyClaimBoardGrantInTx({ type: 'member', id }, id, {});
    mts.removeGovernanceTier3(ADMIN_ID, id, 'Term ended.');

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier0', underlying_tier_status: null });
  });

  it('reverting a claim after the board seat ended keeps a Tier 2 the member bought', () => {
    // Defect caught: undoing the claim also takes a membership the member paid
    // for before it, or before the board seat the claim was made under.
    const before = freshMember();
    mts.applyPurchaseGrant(before, before, freshPayment(before, 'tier2'), 'tier2');
    mts.applyLegacyClaimGrantInTx({ type: 'member', id: before }, before, { ...NO_STANDING, hasHof: true }, {});
    mts.setGovernanceTier3(ADMIN_ID, before, 'Elected to the board.');
    mts.removeGovernanceTier3(ADMIN_ID, before, 'Term ended.');
    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id: before }, before, {});
    expect(mts.getTierStatus(before).tier_status).toBe('tier2');

    const seated = freshMember();
    mts.applyPurchaseGrant(seated, seated, freshPayment(seated, 'tier1'), 'tier1');
    mts.setGovernanceTier3(ADMIN_ID, seated, 'Elected to the board.');
    mts.applyLegacyClaimGrantInTx({ type: 'member', id: seated }, seated, { ...NO_STANDING, hasHof: true }, {});
    mts.removeGovernanceTier3(ADMIN_ID, seated, 'Term ended.');
    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id: seated }, seated, {});
    expect(mts.getTierStatus(seated).tier_status).toBe('tier1');
  });

  it('reverting a claim that seated the member keeps the Tier 2 of an honor granted while seated', () => {
    // Defect caught: an honor granted under the claim's own seat is dropped with
    // that seat, so an inductee loses the lifetime membership the honor carries.
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, NO_STANDING, {});
    mts.applyLegacyClaimBoardGrantInTx({ type: 'member', id }, id, {});
    mts.applyHonorGrant(ADMIN_ID, id, 'hof', 2020);

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier2', underlying_tier_status: null });
    expect(boardFlag(id)).toBe(0);
  });

  it('taking an honor back over a claimed Tier 2 does not make that Tier 2 the member\'s own', () => {
    // Defect caught: the row that takes an honor back repeats the tier of the
    // moment, so undoing the claim leaves its Tier 2 standing in place of the
    // tier an administrator set.
    const id = freshMember();
    mts.applyHonorGrant(ADMIN_ID, id, 'hof', 2020);
    mts.adminOverride(ADMIN_ID, id, 'tier1', 'Set to the tier the member paid for.');
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, everPaidTier2: true }, {});
    mts.removeHonorGrant(ADMIN_ID, id, 'hof', 'Granted to the wrong person.');
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');

    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier1', underlying_tier_status: null });
  });

  it('reverting a claim while an administrator\'s board seat stands drops the claimed Tier 2 under it', () => {
    // Defect caught: the seat outlives the claim but still reverts to the
    // claimed Tier 2 when it ends.
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, hasHof: true }, {});
    mts.setGovernanceTier3(ADMIN_ID, id, 'Elected to the board.');
    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier3', underlying_tier_status: 'tier1' });
    // Defect caught: the audit row reads "Tier 3 to Tier 3" and says nothing of
    // the underlying tier the undo actually took back.
    const [audit] = auditFor(id, 'tier.auto_link_revert');
    expect(JSON.parse(audit.metadata_json ?? '{}')).toMatchObject({
      from: 'tier3', to: 'tier3', from_underlying: 'tier2', to_underlying: 'tier1',
    });

    mts.removeGovernanceTier3(ADMIN_ID, id, 'Term ended.');
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier1', underlying_tier_status: null });
    expect(tierGrants(id).at(-1)).toMatchObject({
      change_type: 'governance_removed', old_underlying_tier_status: 'tier1', new_tier_status: 'tier1',
    });
  });

  function seatedFromTier1(): string {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    mts.setGovernanceTier3(ADMIN_ID, id, 'Elected to the board.');
    return id;
  }

  // Defect caught: a director who claims a record carrying either honor, or a
  // paid Tier 2, leaves the board at Tier 1 without the Tier 2 it brings.
  it.each([
    ['Hall of Fame', { hasHof: true }],
    ['Big Add Posse', { hasBap: true }],
    ['a paid Tier 2', { everPaidTier2: true }],
  ])('a sitting director who claims a record carrying %s returns to Tier 2', (_basis, standing) => {
    const id = seatedFromTier1();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, ...standing }, {});
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier3', underlying_tier_status: 'tier2' });
    // Defect caught: the tier a director returns to moves with nothing in the
    // audit log to say why.
    const [audit] = auditFor(id, 'tier.legacy_claim_grant');
    expect(JSON.parse(audit.metadata_json ?? '{}')).toMatchObject({
      from: 'tier3', to: 'tier3', from_underlying: 'tier1', to_underlying: 'tier2',
    });

    mts.removeGovernanceTier3(ADMIN_ID, id, 'Term ended.');
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
  });

  // Defect caught: undoing a wrong claim leaves the Tier 2 it brought waiting
  // under the seat, and the member keeps it for life when the seat ends.
  it('undoing a claim made while seated puts back the tier the director returns to', () => {
    const id = seatedFromTier1();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, hasHof: true }, {});
    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});
    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier3', underlying_tier_status: 'tier1' });

    mts.removeGovernanceTier3(ADMIN_ID, id, 'Term ended.');
    expect(mts.getTierStatus(id).tier_status).toBe('tier1');
  });

  // Defect caught: undoing the claim also takes the Tier 2 of an honor an
  // administrator granted the same director.
  it('undoing a claim made while seated keeps the Tier 2 of an honor granted after it', () => {
    const id = seatedFromTier1();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...NO_STANDING, everPaidTier2: true }, {});
    mts.applyHonorGrant(ADMIN_ID, id, 'bap', 2020);
    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id }, id, {});
    mts.removeGovernanceTier3(ADMIN_ID, id, 'Term ended.');
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
  });

  // Defect caught: a claim that brings less than the director already has
  // lowers the tier they return to.
  it('a claim bringing Tier 1 or nothing leaves the tier under the seat alone, and is not audited as a change', () => {
    for (const [paid, standing] of [
      ['tier2', NO_STANDING],
      ['tier2', { ...NO_STANDING, everPaidTier1Lifetime: true }],
      ['tier1', { ...NO_STANDING, everPaidTier1Lifetime: true }],
    ] as const) {
      const id = freshMember();
      mts.applyPurchaseGrant(id, id, freshPayment(id, paid), paid);
      mts.setGovernanceTier3(ADMIN_ID, id, 'Elected to the board.');
      mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, standing, {});
      expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier3', underlying_tier_status: paid });
      expect(auditFor(id, 'tier.legacy_claim_grant')).toHaveLength(0);
    }
  });
});

describe('the audit trail of a claim’s tier and of its revert', () => {
  const HOF = {
    hasHof: true, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false,
  };
  function tierAudits(memberId: string): Array<{ action_type: string; actor_type: string; actor_member_id: string }> {
    const dbh = new BetterSqlite3(dbPath, { readonly: true });
    const rows = dbh.prepare(
      `SELECT action_type, actor_type, actor_member_id FROM audit_entries
        WHERE entity_id = ? AND action_type LIKE 'tier.%' ORDER BY action_type`,
    ).all(memberId) as Array<{ action_type: string; actor_type: string; actor_member_id: string }>;
    dbh.close();
    return rows;
  }

  // Defect caught: a link an administrator applied or reverted reads as the
  // member's own act, so a dispute over it asks the wrong person.
  it('names an administrator who acted for the member, and the member who acted for themselves', () => {
    for (const actor of [{ type: 'admin' as const, id: ADMIN_ID }, null]) {
      const id = freshMember();
      const by = actor ?? { type: 'member' as const, id };
      mts.applyLegacyClaimGrantInTx(by, id, HOF, {});
      mts.applyAutoLinkRevertGrantInTx(by, id, {});
      expect(tierAudits(id)).toEqual([
        { action_type: 'tier.auto_link_revert', actor_type: by.type, actor_member_id: by.id },
        { action_type: 'tier.legacy_claim_grant', actor_type: by.type, actor_member_id: by.id },
      ]);
    }
  });

  // Defect caught: the audit log reports a tier taken back from a member whose
  // standing the revert never moved.
  it('holds no revert for one that moved neither tier, underlying tier nor board standing', () => {
    const plain = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id: plain }, plain, { ...HOF, hasHof: false }, {});
    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id: plain }, plain, {});
    expect(tierAudits(plain)).toEqual([]);
    expect(tierGrants(plain).map((r) => r.reason_code))
      .toEqual(['legacy.claim_tier_grant', 'legacy.auto_link_reported_incorrect']);

    // A change under a standing board seat moves only the underlying tier.
    const seated = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id: seated }, seated, HOF, {});
    mts.setGovernanceTier3(ADMIN_ID, seated, 'Elected to the board.');
    mts.applyAutoLinkRevertGrantInTx({ type: 'member', id: seated }, seated, {});
    expect(tierAudits(seated).map((a) => a.action_type)).toContain('tier.auto_link_revert');
  });

  // Defect caught: the audit log reports a tier grant to a member whose claim
  // gave them none, or the revert loses the ledger row it goes back to.
  it('holds no grant for a claim that changed no tier, which still leaves its ledger row', () => {
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { ...HOF, hasHof: false }, {});
    expect(tierAudits(id)).toEqual([]);
    expect(tierGrants(id).map((r) => r.reason_code)).toEqual(['legacy.claim_tier_grant']);
  });
});

describe('applyLegacyClaimGrantInTx tier floor guard', () => {
  it('a second lower-basis claim does not lower a tier an earlier claim conferred', () => {
    const id = freshMember();
    // First source: a paid Tier 2 legacy account.
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { hasHof: false, hasBap: false, everPaidTier2: true, everPaidTier1Lifetime: false, tier1AnnualActive: false }, {});
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');

    // Second source: the member's own competition record with no legacy
    // back-link, so its standings map to tier0. The union of claimed bases is
    // still Tier 2; the lower later source must not discard it.
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { hasHof: false, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false }, {});

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    // The marker row is still written every claim, floored to the current tier.
    expect(tierGrants(id).at(-1)).toMatchObject({
      change_type: 'grant',
      old_tier_status: 'tier2',
      new_tier_status: 'tier2',
      reason_code: 'legacy.claim_tier_grant',
    });
  });

  it('still applies a genuine upgrade (a Tier 0 member claims a Tier 2 basis)', () => {
    const id = freshMember();
    mts.applyLegacyClaimGrantInTx({ type: 'member', id }, id, { hasHof: false, hasBap: false, everPaidTier2: true, everPaidTier1Lifetime: false, tier1AnnualActive: false }, {});
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    expect(tierGrants(id).at(-1)).toMatchObject({
      change_type: 'grant',
      old_tier_status: 'tier0',
      new_tier_status: 'tier2',
      reason_code: 'legacy.claim_tier_grant',
    });
  });
});

describe('applyPurchaseGrantInTx downgrade guard', () => {
  it('does not downgrade a Tier 3 member when a lower-tier purchase lands', () => {
    const id = freshMember();
    mts.setGovernanceTier3(ADMIN_ID, id); // tier3, underlying tier1
    const before = tierGrants(id).length;

    mts.applyPurchaseGrantInTx(id, id, freshPayment(id, 'tier1'), 'tier1');

    expect(mts.getTierStatus(id)).toEqual({
      tier_status: 'tier3',
      underlying_tier_status: 'tier1',
    });
    expect(tierGrants(id)).toHaveLength(before);
  });

  it('does not write a lower-tier purchase grant for a Tier 2 member', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');
    const before = tierGrants(id).length;

    mts.applyPurchaseGrantInTx(id, id, freshPayment(id, 'tier1'), 'tier1');

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    expect(tierGrants(id)).toHaveLength(before);
  });

  it('reports the no-op so the caller can see the member was charged for nothing', () => {
    // The guard is right to keep the higher tier, but the money moved and
    // nothing was given for it. Returning an indistinguishable success let that
    // over-charge disappear: the payment reads succeeded, the receipt announces
    // a membership, and reconciliation compares clean against the provider.
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier2'), 'tier2');

    const result = mts.applyPurchaseGrantInTx(id, id, freshPayment(id, 'tier1'), 'tier1');

    expect(result).toEqual({
      status: 'noop',
      reason: 'already_at_or_above',
      currentTier: 'tier2',
    });
  });

  it('reports a genuine grant distinctly from a no-op', () => {
    const id = freshMember();
    expect(mts.applyPurchaseGrantInTx(id, id, freshPayment(id, 'tier1'), 'tier1'))
      .toEqual({ status: 'granted' });
  });

  it('still applies a genuine upgrade (Tier 1 member buys Tier 2)', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');

    mts.applyPurchaseGrantInTx(id, id, freshPayment(id, 'tier2'), 'tier2');

    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    expect(tierGrants(id).at(-1)).toMatchObject({
      change_type: 'grant',
      new_tier_status: 'tier2',
      reason_code: 'purchase.tier2',
    });
  });
});

describe('adminOverride', () => {
  it('writes a correct row with the mandatory reason text', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');

    mts.adminOverride(ADMIN_ID, id, 'tier0', 'erroneous earlier grant');

    expect(mts.getTierStatus(id).tier_status).toBe('tier0');
    const latest = tierGrants(id).at(-1)!;
    expect(latest).toMatchObject({
      change_type: 'correct',
      old_tier_status: 'tier1',
      new_tier_status: 'tier0',
      reason_code: 'admin.correction',
      reason_text: 'erroneous earlier grant',
      actor_member_id: ADMIN_ID,
    });
  });

  // Defect caught: an administrator cannot raise a tier without inventing a
  // reason, or the member's email prints an empty reason line.
  it('raises a tier with an empty reason text, holding none and emailing no reason line', () => {
    for (const reason of ['', '   ', null]) {
      const id = freshMember();
      expect(mts.adminOverride(ADMIN_ID, id, 'tier1', reason)).toEqual({ status: 'changed' });
      expect(tierGrants(id).at(-1)).toMatchObject({ new_tier_status: 'tier1', reason_text: null });
      expect(auditReasons(id, 'tier.admin_override')).toEqual([null]);
      expect(outboxFor(id).map((m) => m.body_text)).toEqual([
        renderSidecarTemplate('tier_change_notice', { tierLabel: 'Tier 1 IFPA Member', reasonLine: '' }).bodyText,
      ]);
    }
  });

  // Defect caught: a member's tier is taken down and neither they nor the
  // record is told why.
  it('refuses to lower a tier with an empty reason text, writing nothing', () => {
    const id = freshMember();
    mts.adminOverride(ADMIN_ID, id, 'tier2', null);
    for (const lower of ['tier1', 'tier0'] as const) {
      for (const reason of ['', '   ', null]) {
        expect(() => mts.adminOverride(ADMIN_ID, id, lower, reason), lower).toThrow(/required/);
      }
    }
    expect(mts.getTierStatus(id).tier_status).toBe('tier2');
    expect(tierGrants(id)).toHaveLength(1);
    expect(auditReasons(id, 'tier.admin_override')).toHaveLength(1);
    expect(outboxFor(id)).toHaveLength(1);
  });

  it('stores the reason cleaned, and refuses one that is only markup without writing', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    const before = tierGrants(id).length;

    expect(() => mts.adminOverride(ADMIN_ID, id, 'tier0', '<b></b> <br/>')).toThrow(/required/);
    expect(tierGrants(id)).toHaveLength(before);

    mts.adminOverride(ADMIN_ID, id, 'tier0', '<i>wrong</i>\u0085   grant');
    expect(tierGrants(id).at(-1)!.reason_text).toBe('wrong grant');
  });

  it('rejects an oversized reason text (1MB)', () => {
    const id = freshMember();
    const huge = 'x'.repeat(1_000_000);
    expect(() => mts.adminOverride(ADMIN_ID, id, 'tier1', huge)).toThrow(/exceeds/);
    // No row should have been written.
    expect(tierGrants(id)).toHaveLength(0);
  });

  it('drops text-reversing characters from reason_text and keeps the joiner', () => {
    const id = freshMember();
    const sneaky = 'a‮‍b‬ right-to-left override + zero-width joiner';

    mts.adminOverride(ADMIN_ID, id, 'tier1', sneaky);

    const latest = tierGrants(id).at(-1)!;
    expect(latest.reason_text).toBe('a\u200Db right-to-left override + zero-width joiner');
  });

  it('enqueues a status-change email to the member with the new tier and reason', () => {
    const id = freshMember({ login_email: 'overridden@example.com' });

    mts.adminOverride(ADMIN_ID, id, 'tier2', 'complimentary access');

    const expected = renderSidecarTemplate('tier_change_notice', {
      tierLabel: 'Tier 2 IFPA Organizer Member',
      reasonLine: '\nReason: complimentary access',
    });
    const mail = outboxFor(id);
    expect(mail).toHaveLength(1);
    expect(mail[0].recipient_email).toBe('overridden@example.com');
    expect(mail[0].subject).toBe(expected.subject);
    expect(mail[0].body_text).toBe(expected.bodyText);
    expect(mail[0].idempotency_key).toMatch(/^tier_change_notice:/);
  });

  it('a same-tier correction records the grant but sends no status-change email', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');

    // Re-record the current tier with a reason; the tier does not change.
    mts.adminOverride(ADMIN_ID, id, 'tier1', 'note: confirmed by phone');

    expect(tierGrants(id).at(-1)).toMatchObject({ change_type: 'correct', new_tier_status: 'tier1' });
    expect(outboxFor(id)).toHaveLength(0);
  });

  // Defect caught: recording the tier already held, with nothing to say about
  // it, pads the ledger and the audit log with an act that did nothing.
  it('a same-tier correction with no reason writes nothing', () => {
    const id = freshMember();
    mts.applyPurchaseGrant(id, id, freshPayment(id, 'tier1'), 'tier1');
    const before = tierGrants(id).length;

    expect(mts.adminOverride(ADMIN_ID, id, 'tier1', '  ')).toEqual({ status: 'unchanged' });

    expect(tierGrants(id)).toHaveLength(before);
    expect(auditReasons(id, 'tier.admin_override')).toEqual([]);
    expect(outboxFor(id)).toHaveLength(0);
  });

  function auditReasons(memberId: string, actionType: string): Array<string | null> {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const rows = db.prepare(
      'SELECT reason_text FROM audit_entries WHERE entity_id = ? AND action_type = ?',
    ).all(memberId, actionType) as Array<{ reason_text: string | null }>;
    db.close();
    return rows.map((r) => r.reason_text);
  }
});

describe('DB-level governance integrity guards', () => {
  // These assert the schema CHECK constraints fire when the service contract
  // is bypassed. They are pinned explicitly so they cannot regress out of the
  // schema without a test failure.

  it('rejects a governance_set row missing new_underlying_tier_status', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    expect(() =>
      insertMemberTierGrant(db, {
        id: 'mtg-bad-1',
        created_at: '2026-01-01T00:00:00.000Z',
        member_id: id,
        actor_member_id: ADMIN_ID,
        change_type: 'governance_set',
        old_tier_status: 'tier1',
        new_tier_status: 'tier3',
        old_underlying_tier_status: null,
        new_underlying_tier_status: null,
        reason_code: 'test',
      }),
    ).toThrow(/CHECK/i);
    db.close();
  });

  it('rejects a governance_removed row missing old_underlying_tier_status', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    expect(() =>
      insertMemberTierGrant(db, {
        id: 'mtg-bad-2',
        created_at: '2026-01-01T00:00:00.000Z',
        member_id: id,
        actor_member_id: ADMIN_ID,
        change_type: 'governance_removed',
        old_tier_status: 'tier3',
        new_tier_status: 'tier1',
        old_underlying_tier_status: null,
        new_underlying_tier_status: null,
        reason_code: 'test',
      }),
    ).toThrow(/CHECK/i);
    db.close();
  });
});

describe('audit log', () => {
  it('writes a tier_change audit entry on adminOverride', () => {
    const id = freshMember();
    mts.adminOverride(ADMIN_ID, id, 'tier1', 'manual fix');

    const dbh = new BetterSqlite3(dbPath, { readonly: true });
    const rows = dbh
      .prepare(
        `SELECT action_type, category, actor_type, actor_member_id, entity_id, reason_text
         FROM audit_entries
         WHERE entity_id = ? AND action_type = 'tier.admin_override'`,
      )
      .all(id) as Array<{
        action_type: string;
        category: string;
        actor_type: string;
        actor_member_id: string;
        entity_id: string;
        reason_text: string;
      }>;
    dbh.close();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action_type: 'tier.admin_override',
      category: 'membership',
      actor_type: 'admin',
      actor_member_id: ADMIN_ID,
      entity_id: id,
      reason_text: 'manual fix',
    });
  });

  it('files the governance tier grant under the membership topic', () => {
    const id = freshMember();
    mts.setGovernanceTier3(ADMIN_ID, id);

    const dbh = new BetterSqlite3(dbPath, { readonly: true });
    const rows = dbh
      .prepare(
        `SELECT category, action_type FROM audit_entries
         WHERE entity_id = ? AND action_type = 'tier.governance_set'`,
      )
      .all(id) as Array<{ category: string; action_type: string }>;
    dbh.close();
    expect(rows).toHaveLength(1);
    expect(rows[0].category).toBe('membership');
  });
});

// Ensure each describe block's tests are self-contained: there is no shared
// member id across blocks, but beforeEach is a useful safety net to flag any
// future drift away from the freshMember pattern.
beforeEach(() => {
  // Intentionally empty: every test calls freshMember() to get an isolated
  // member id. Kept to surface intent in case future edits add per-test setup.
});

describe('member_tier_current — same-millisecond grant resolution', () => {
  it('resolves two grants sharing a created_at for one member to the later-minted row', () => {
    const memberId = freshMember();

    // Two ids minted back-to-back: the shared generator's within-process
    // monotonic same-millisecond counter makes the second strictly greater, so
    // when created_at ties the (created_at, id) tiebreak in member_tier_current
    // must resolve to the later-minted grant rather than order at random.
    const first = `mtg_${uuidv7Hex()}`;
    const second = `mtg_${uuidv7Hex()}`;
    expect(second > first).toBe(true);

    const sameInstant = '2024-06-01T00:00:00.000Z';
    const db = new BetterSqlite3(dbPath);
    insertMemberTierGrant(db, {
      id: first, member_id: memberId, new_tier_status: 'tier1', created_at: sameInstant,
    });
    insertMemberTierGrant(db, {
      id: second, member_id: memberId, new_tier_status: 'tier2', created_at: sameInstant,
    });
    db.close();

    expect(mts.getTierStatus(memberId).tier_status).toBe('tier2');
  });
});

describe('member_tier_current — a wall clock stepping backward between two writes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Defect caught: the host clock steps back a second or two (a hypervisor
  // time sync, an NTP correction) between an administrator seating a director
  // and taking them off the board, the removal row is stamped earlier than the
  // seating row, and the member reads as Tier 3 after the removal went through.
  it('a removal written after the clock stepped back still ends the Tier 3 standing', () => {
    const id = freshMember();
    vi.useFakeTimers({ toFake: ['Date'] });
    mts.setGovernanceTier3(ADMIN_ID, id);
    expect(mts.getTierStatus(id).tier_status).toBe('tier3');

    vi.setSystemTime(Date.now() - 2000);
    mts.removeGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier1', underlying_tier_status: null });
  });

  // Defect caught: the newest row was written by another process (the worker,
  // or this one before a restart) whose ids sort above any this process mints,
  // and its stamp is ahead of this clock. A new row stamped equal to it ties,
  // the id breaks the tie the wrong way, and the removal reads as never made.
  it('a removal ends the standing even when the seating row carries a later stamp and a higher id', () => {
    const id = freshMember();
    const db = new BetterSqlite3(dbPath);
    insertMemberTierGrant(db, {
      id: 'mtg_ffffffffffffffffffffffffffffffff',
      created_at: new Date(Date.now() + 2000).toISOString(),
      member_id: id,
      change_type: 'governance_set',
      old_tier_status: 'tier0',
      new_tier_status: 'tier3',
      new_underlying_tier_status: 'tier1',
      reason_code: 'governance.tier3_set',
    });
    db.close();
    expect(mts.getTierStatus(id).tier_status).toBe('tier3');

    mts.removeGovernanceTier3(ADMIN_ID, id);

    expect(mts.getTierStatus(id)).toEqual({ tier_status: 'tier1', underlying_tier_status: null });
  });
});
