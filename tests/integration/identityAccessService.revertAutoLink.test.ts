/**
 * Integration tests for identityAccessService.revertAutoLink.
 *
 * Verifies the atomic revert contract:
 *   - reverts a confirmed claim by its claim-audit id: clears members.legacy_member_id,
 *     legacy_members.claimed_by_member_id + claimed_at; writes
 *     member_tier_grants revoke row; enqueues work_queue_items;
 *     writes audit_entries row carrying original_claim_audit_id.
 *   - conditionally clears members.historical_person_id: cleared when the
 *     HP's legacy_member_id matches the cleared linkage; preserved when
 *     the HP was a direct claim (HP.legacy_member_id is NULL or different).
 *   - idempotent: a second revert against an already-reverted link returns
 *     status='already_reverted' without changing state.
 *   - unrecognized member returns status='not_found' (anti-enumeration).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember,
  insertLegacyMember,
  insertHistoricalPerson,
  insertMemberTierGrant,
  insertWorkQueueItem,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3094');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/identityAccessService').identityAccessService;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  const mod = await import('../../src/services/identityAccessService');
  svc = mod.identityAccessService;
});

afterAll(() => cleanupTestDb(dbPath));

function open(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}

function memberRow(id: string): Record<string, unknown> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare(`SELECT * FROM members WHERE id = ?`).get(id) as Record<string, unknown>;
  db.close();
  return row;
}

function legacyMemberRow(id: string): Record<string, unknown> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare(
    `SELECT * FROM legacy_members WHERE legacy_member_id = ?`,
  ).get(id) as Record<string, unknown>;
  db.close();
  return row;
}

function listTierGrants(memberId: string): Array<Record<string, unknown>> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db.prepare(
    `SELECT change_type, reason_code, old_tier_status, new_tier_status
       FROM member_tier_grants
      WHERE member_id = ?
      ORDER BY created_at ASC, id ASC`,
  ).all(memberId) as Array<Record<string, unknown>>;
  db.close();
  return rows;
}

function listWorkQueue(memberId: string): Array<Record<string, unknown>> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db.prepare(
    `SELECT task_type, status, reason_text
       FROM work_queue_items
      WHERE entity_type = 'member' AND entity_id = ?
      ORDER BY created_at ASC, id ASC`,
  ).all(memberId) as Array<Record<string, unknown>>;
  db.close();
  return rows;
}

function listAuditEntries(memberId: string, actionType: string): Array<Record<string, unknown>> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db.prepare(
    `SELECT action_type, metadata_json
       FROM audit_entries
      WHERE entity_type = 'member'
        AND entity_id = ?
        AND action_type = ?
      ORDER BY created_at ASC, id ASC`,
  ).all(memberId, actionType) as Array<Record<string, unknown>>;
  db.close();
  return rows;
}

let _seq = 0;
function nextId(prefix: string): string {
  _seq += 1;
  return `${prefix}-revert-${_seq.toString().padStart(4, '0')}`;
}

interface ClaimedFixture {
  memberId: string;
  legacyId: string;
  hpId?: string;
}

function setupClaimed(opts: { withHpBackLink: boolean; hpHasMatchingLegacyId?: boolean } = { withHpBackLink: true }): ClaimedFixture {
  const memberId = nextId('mem');
  const legacyId = nextId('legmem');

  const db = open();
  // The member shares the records' surname, so the claim passes the surname rule.
  insertMember(db, { id: memberId, login_email: `${memberId}@example.com`, real_name: 'Casey Player' });
  insertLegacyMember(db, { legacy_member_id: legacyId, real_name: 'Xan Player' });

  let hpId: string | undefined;
  if (opts.withHpBackLink) {
    hpId = nextId('hp');
    const hpLegacyId = opts.hpHasMatchingLegacyId === false ? nextId('other-legmem') : legacyId;
    insertHistoricalPerson(db, {
      person_id: hpId,
      person_name: 'Xan Player',
      legacy_member_id: hpLegacyId,
    });
  }
  db.close();

  // Use the real claim path to set up state, so the revert exercises a
  // realistic post-claim member shape (linkage + tier grant + audit row).
  svc.claimLegacyAccount(memberId, legacyId);

  if (opts.withHpBackLink && opts.hpHasMatchingLegacyId === false) {
    // Override: replace the HP-back-link the claim set with a manual HP
    // whose legacy_member_id does NOT match. This simulates a member who
    // earlier did a direct-HP claim, then later auto-link claimed legacy.
    const db2 = open();
    db2.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(hpId!, memberId);
    db2.close();
  }

  return { memberId, legacyId, hpId };
}

// A fixed stamp for seeded task rows; nothing under test compares against it.
const SEEDED_AT = '2026-01-01T00:00:00.000Z';

/**
 * Put the member's personal-details task into the completed state the revert
 * cases start from. The task row already exists by this point, created when the
 * member's onboarding list was started, so this moves it rather than making a
 * second one.
 */
function markPersonalDetailsCompleted(db: BetterSqlite3.Database, memberId: string): void {
  db.prepare(`
    UPDATE member_onboarding_tasks
       SET state = 'completed', completed_at = ?, updated_at = ?
     WHERE member_id = ? AND task_type = 'personal_details'
  `).run(SEEDED_AT, SEEDED_AT, memberId);
}

describe('identityAccessService.revertAutoLink', () => {
  it('reverts state cleanly when member has a claim and HP back-link', () => {
    const { memberId, legacyId } = setupClaimed({ withHpBackLink: true });

    // Pre-condition checks: linkage is set, tier grant present.
    const before = memberRow(memberId);
    expect(before.legacy_member_id).toBe(legacyId);
    expect(before.historical_person_id).not.toBeNull();

    const result = svc.revertAutoLink(memberId, 'audit-original-1', {
      actorType: 'member',
      actorMemberId: memberId,
    });
    expect(result.status).toBe('reverted');

    const after = memberRow(memberId);
    expect(after.legacy_member_id).toBeNull();
    expect(after.historical_person_id).toBeNull();

    const lm = legacyMemberRow(legacyId);
    expect(lm.claimed_by_member_id).toBeNull();
    expect(lm.claimed_at).toBeNull();

    const grants = listTierGrants(memberId);
    expect(grants.length).toBeGreaterThanOrEqual(2);
    const revoke = grants[grants.length - 1];
    expect(revoke.change_type).toBe('revoke');
    expect(revoke.reason_code).toBe('legacy.auto_link_reported_incorrect');
    expect(revoke.new_tier_status).toBe('tier0');

    // The revert deliberately creates no admin work-queue task: the audit row
    // below is its durable trail, and admins review claims on demand rather than
    // per revert.
    const workQueueRows = listWorkQueue(memberId);
    expect(workQueueRows.find(r => r.task_type === 'auto_link_revert_review')).toBeUndefined();

    const audits = listAuditEntries(memberId, 'legacy.auto_link_revert');
    expect(audits).toHaveLength(1);
    const meta = JSON.parse(String(audits[0].metadata_json)) as Record<string, unknown>;
    expect(meta.original_claim_audit_id).toBe('audit-original-1');
    expect(meta.legacy_member_id).toBe(legacyId);
    expect(meta.cleared_historical_person_id).toBe(true);
  });

  it('preserves historical_person_id when HP back-link is a direct claim (no matching legacy_member_id)', () => {
    const { memberId, legacyId, hpId } = setupClaimed({
      withHpBackLink: true,
      hpHasMatchingLegacyId: false,
    });

    expect(memberRow(memberId).historical_person_id).toBe(hpId);

    const result = svc.revertAutoLink(memberId, 'audit-original-direct', {
      actorType: 'member',
      actorMemberId: memberId,
    });
    expect(result.status).toBe('reverted');

    const after = memberRow(memberId);
    expect(after.legacy_member_id).toBeNull();
    expect(after.historical_person_id).toBe(hpId);

    const audits = listAuditEntries(memberId, 'legacy.auto_link_revert');
    const meta = JSON.parse(String(audits[0].metadata_json)) as Record<string, unknown>;
    expect(meta.cleared_historical_person_id).toBe(false);

    const lm = legacyMemberRow(legacyId);
    expect(lm.claimed_by_member_id).toBeNull();
  });

  it('preserves honor flags when a separate historical-person link survives the revert', () => {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const hpId = nextId('hp');

    const db = open();
    insertMember(db, { id: memberId, login_email: `${memberId}@example.com`, real_name: 'Honored Player' });
    insertLegacyMember(db, { legacy_member_id: legacyId, real_name: 'Honored Player' });
    // A direct-HP link to an honored record NOT tied to the legacy row: it must
    // outlive the legacy-claim revert and keep backing the member's honor.
    insertHistoricalPerson(db, {
      person_id: hpId, person_name: 'Honored Player', legacy_member_id: null, hof_member: 1,
    });
    // The member holds both a legacy claim and the surviving honored HP link.
    db.prepare('UPDATE members SET legacy_member_id = ?, historical_person_id = ?, is_hof = 1 WHERE id = ?')
      .run(legacyId, hpId, memberId);
    db.prepare("UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = '2026-01-01T00:00:00.000Z' WHERE legacy_member_id = ?")
      .run(memberId, legacyId);
    db.close();

    const result = svc.revertAutoLink(memberId, 'audit-preserve-hof', {
      actorType: 'member',
      actorMemberId: memberId,
    });
    expect(result.status).toBe('reverted');

    const after = memberRow(memberId);
    expect(after.legacy_member_id).toBeNull();      // legacy claim reverted
    expect(after.historical_person_id).toBe(hpId);  // direct-HP link preserved
    expect(after.is_hof).toBe(1);                   // honor from the surviving HP kept

    const audits = listAuditEntries(memberId, 'legacy.auto_link_revert');
    const meta = JSON.parse(String(audits[audits.length - 1].metadata_json)) as Record<string, unknown>;
    expect(meta.cleared_derived_honors).toBe(false);
  });

  it('decides each honor separately: an administrator grant survives while the claimed honor drops', () => {
    // The case a single combined decision gets wrong in both directions. The
    // member holds Big Add Posse because an administrator granted it, and Hall
    // of Fame only because of the legacy account now being reverted. One
    // decision covering both either strands the Hall of Fame flag on a member
    // who no longer holds it, or strips a grant that had nothing to do with the
    // claim.
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');

    const db = open();
    insertMember(db, { id: memberId, login_email: `${memberId}@example.com`, real_name: 'Split Honors' });
    insertLegacyMember(db, { legacy_member_id: legacyId, real_name: 'Split Honors', is_hof: 1 });
    db.prepare('UPDATE members SET legacy_member_id = ?, is_hof = 1, is_bap = 1, bap_inducted_year = 2021 WHERE id = ?')
      .run(legacyId, memberId);
    db.prepare("UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = '2026-01-01T00:00:00.000Z' WHERE legacy_member_id = ?")
      .run(memberId, legacyId);
    // The administrator's own Big Add Posse grant, which stands on its own
    // ledger row rather than on the claim.
    insertMemberTierGrant(db, {
      id: nextId('mtg'),
      created_at: '2026-02-01T00:00:00.000Z',
      member_id: memberId,
      actor_member_id: memberId,
      change_type: 'grant',
      old_tier_status: 'tier0',
      new_tier_status: 'tier2',
      reason_code: 'honor.bap_tier2_grant',
      reason_text: 'Big Add Posse induction, 2021',
    });
    db.close();

    const result = svc.revertAutoLink(memberId, 'audit-split-honors', {
      actorType: 'member',
      actorMemberId: memberId,
    });
    expect(result.status).toBe('reverted');

    const after = memberRow(memberId);
    expect(after.is_hof).toBe(0);                 // came from the reverted claim
    expect(after.is_bap).toBe(1);                 // the administrator's grant stands
    expect(after.bap_inducted_year).toBe(2021);   // and keeps its year

    const audits = listAuditEntries(memberId, 'legacy.auto_link_revert');
    const meta = JSON.parse(String(audits[audits.length - 1].metadata_json)) as Record<string, unknown>;
    expect(meta.cleared_derived_hof).toBe(true);
    expect(meta.cleared_derived_bap).toBe(false);
  });

  it('clears honor flags when the surviving historical-person link does not itself carry the honor', () => {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const hpId = nextId('hp');

    const db = open();
    insertMember(db, { id: memberId, login_email: `${memberId}@example.com`, real_name: 'Cased Player' });
    // The honor comes from the legacy account being reverted.
    insertLegacyMember(db, { legacy_member_id: legacyId, real_name: 'Cased Player', is_hof: 1 });
    // An unrelated historical person claimed alongside the legacy account, with
    // no honor of its own: it survives the revert but must not keep the flag.
    insertHistoricalPerson(db, {
      person_id: hpId, person_name: 'Cased Player', legacy_member_id: null,
      hof_member: 0, bap_member: 0,
    });
    db.prepare('UPDATE members SET legacy_member_id = ?, historical_person_id = ?, is_hof = 1 WHERE id = ?')
      .run(legacyId, hpId, memberId);
    db.prepare("UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = '2026-01-01T00:00:00.000Z' WHERE legacy_member_id = ?")
      .run(memberId, legacyId);
    db.close();

    const result = svc.revertAutoLink(memberId, 'audit-strand-hof', {
      actorType: 'member',
      actorMemberId: memberId,
    });
    expect(result.status).toBe('reverted');

    const after = memberRow(memberId);
    expect(after.legacy_member_id).toBeNull();      // legacy claim reverted
    expect(after.historical_person_id).toBe(hpId);  // unrelated HP link preserved
    expect(after.is_hof).toBe(0);                   // baseless honor dropped

    const audits = listAuditEntries(memberId, 'legacy.auto_link_revert');
    const meta = JSON.parse(String(audits[audits.length - 1].metadata_json)) as Record<string, unknown>;
    expect(meta.cleared_derived_honors).toBe(true);
  });

  it('returns already_reverted on second call against same member', () => {
    const { memberId } = setupClaimed({ withHpBackLink: true });

    const first = svc.revertAutoLink(memberId, 'audit-1', {
      actorType: 'member',
      actorMemberId: memberId,
    });
    expect(first.status).toBe('reverted');

    const second = svc.revertAutoLink(memberId, 'audit-1', {
      actorType: 'member',
      actorMemberId: memberId,
    });
    expect(second.status).toBe('already_reverted');

    const audits = listAuditEntries(memberId, 'legacy.auto_link_revert');
    expect(audits).toHaveLength(1);
  });

  it('returns not_found for an unknown memberId (anti-enumeration)', () => {
    const result = svc.revertAutoLink('does-not-exist', 'audit-x', {
      actorType: 'member',
      actorMemberId: 'does-not-exist',
    });
    expect(result.status).toBe('not_found');
  });
});

describe('identityAccessService.revertClaimForDispute (queue-item binding)', () => {
  const ADMIN_ID = 'admin-dispute-revert';
  let adminSeeded = false;

  function seedAdmin(): void {
    if (adminSeeded) return;
    const db = open();
    insertMember(db, { id: ADMIN_ID, login_email: `${ADMIN_ID}@example.com`, is_admin: 1 });
    db.close();
    adminSeeded = true;
  }

  function insertQueueItem(opts: {
    entityId: string;
    isDispute: boolean;
    /** The records the dispute names. The service refuses a revert on any
     *  record outside these lists, so a test reverting a record must name it. */
    disputedLegacyMemberIds?: string[];
    disputedHistoricalPersonIds?: string[];
    /** Who held each named record when the dispute was filed. The revert also
     *  refuses a record whose holder has changed since, so a test reverting a
     *  record must say who it was filed against. */
    disputedRecordHolders?: Record<string, string>;
  }): string {
    const id = nextId('wq');
    const payload = JSON.stringify({
      statement: 'That record is mine, not theirs.',
      is_dispute: opts.isDispute,
      disputed_legacy_member_ids: opts.disputedLegacyMemberIds ?? [],
      disputed_historical_person_ids: opts.disputedHistoricalPersonIds ?? [],
    });
    const db = open();
    // Default to whoever holds each named record right now, which is what a
    // real filing records. A test can override to model a record that changed
    // hands after the dispute was filed.
    const holders: Record<string, string> = opts.disputedRecordHolders ?? {};
    if (!opts.disputedRecordHolders) {
      for (const legacyMemberId of opts.disputedLegacyMemberIds ?? []) {
        const row = db.prepare('SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?')
          .get(legacyMemberId) as { claimed_by_member_id: string | null } | undefined;
        if (row?.claimed_by_member_id) holders[legacyMemberId] = row.claimed_by_member_id;
      }
      for (const personId of opts.disputedHistoricalPersonIds ?? []) {
        const row = db.prepare('SELECT id FROM members WHERE historical_person_id = ?')
          .get(personId) as { id: string } | undefined;
        if (row?.id) holders[personId] = row.id;
      }
    }
    const payloadWithHolders = JSON.stringify({
      ...JSON.parse(payload) as Record<string, unknown>,
      disputed_record_holders: holders,
    });
    insertWorkQueueItem(db, {
      id,
      task_type: 'member_link_help_request',
      entity_type: 'member',
      entity_id: opts.entityId,
      status: 'open',
      created_at: '2026-01-01T00:00:00.000Z',
      opened_at: '2026-01-01T00:00:00.000Z',
      reason_text: payloadWithHolders,
    });
    db.close();
    return id;
  }

  it('refuses a revert not bound to any open help-request queue item', () => {
    seedAdmin();
    const { memberId, legacyId } = setupClaimed({ withHpBackLink: false });
    expect(() =>
      svc.revertClaimForDispute(ADMIN_ID, 'wq-does-not-exist', { legacyMemberId: legacyId }, 'forged dispute'),
    ).toThrow(/not found or already resolved/i);
    // The holder's claim must be untouched.
    expect(memberRow(memberId).legacy_member_id).not.toBeNull();
  });

  it('refuses a revert bound to an open help-request item that is not a dispute', () => {
    seedAdmin();
    const { memberId, legacyId } = setupClaimed({ withHpBackLink: false });
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: false });
    expect(() =>
      svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'not actually disputed'),
    ).toThrow(/not a conflict dispute/i);
    expect(memberRow(memberId).legacy_member_id).not.toBeNull();
  });

  // Once one dispute is upheld and its filer is linked onto the record, a second
  // dispute still naming that record would otherwise strip the freshly vetted
  // holder, who has no relationship to the second grievance. The dispute is
  // bound to the holder it was filed against, not to the record alone.
  it('refuses a dispute whose named record has changed hands since it was filed', () => {
    seedAdmin();
    const { memberId, legacyId } = setupClaimed({ withHpBackLink: false });
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    const itemId = insertQueueItem({
      entityId: requesterId, isDispute: true,
      disputedLegacyMemberIds: [legacyId],
      disputedRecordHolders: { [legacyId]: 'a-different-member' },
    });

    expect(() =>
      svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'stale dispute'),
    ).toThrow(/no longer held by the member this dispute was filed against/i);
    expect(memberRow(memberId).legacy_member_id).toBe(legacyId);
    expect(listAuditEntries(memberId, 'claim.revert_applied')).toHaveLength(0);
  });

  it('reverts when bound to an open dispute item, recording the queue-item id and no second dispute', () => {
    seedAdmin();
    const { memberId, legacyId } = setupClaimed({ withHpBackLink: false });
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    const itemId = insertQueueItem({
      entityId: requesterId, isDispute: true, disputedLegacyMemberIds: [legacyId],
    });

    // Defect caught: an ordinary member who reaches the service strips another
    // member's claim.
    const bystanderId = nextId('bystander');
    const conn = open();
    insertMember(conn, { id: bystanderId, login_email: `${bystanderId}@example.com` });
    conn.close();
    expect(() => svc.revertClaimForDispute(bystanderId, itemId, { legacyMemberId: legacyId }, 'not mine to uphold'))
      .toThrow(/only an administrator/i);
    expect(memberRow(memberId).legacy_member_id).toBe(legacyId);

    const result = svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'dispute upheld');
    expect(result.status).toBe('reverted');

    expect(memberRow(memberId).legacy_member_id).toBeNull();
    expect(legacyMemberRow(legacyId).claimed_by_member_id).toBeNull();

    // The dispute was recorded when it was filed; the decision records only the revert.
    expect(listAuditEntries(memberId, 'claim.dispute_opened')).toHaveLength(0);
    const rows = listAuditEntries(memberId, 'claim.revert_applied');
    expect(rows).toHaveLength(1);
    const meta = JSON.parse(String(rows[0].metadata_json)) as Record<string, unknown>;
    expect(meta.work_queue_item_id).toBe(itemId);
  });

  it('refuses a record the dispute does not name, leaving that holder untouched', () => {
    seedAdmin();
    // Two unrelated holders. The dispute names only the first one's record;
    // deriving the holder from the record does NOT on its own stop an admin
    // naming the second, which is what this asserts.
    const disputed = setupClaimed({ withHpBackLink: false });
    const bystander = setupClaimed({ withHpBackLink: false });
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    const itemId = insertQueueItem({
      entityId: requesterId, isDispute: true, disputedLegacyMemberIds: [disputed.legacyId],
    });

    expect(() =>
      svc.revertClaimForDispute(
        ADMIN_ID, itemId, { legacyMemberId: bystander.legacyId }, 'dispute upheld',
      ),
    ).toThrow(/not one of the records this dispute is about/i);

    expect(memberRow(bystander.memberId).legacy_member_id).toBe(bystander.legacyId);
    expect(legacyMemberRow(bystander.legacyId).claimed_by_member_id).toBe(bystander.memberId);
    expect(listAuditEntries(bystander.memberId, 'claim.revert_applied')).toHaveLength(0);
  });

  it('refuses every record on a dispute filed before the records were bound', () => {
    seedAdmin();
    const { memberId, legacyId } = setupClaimed({ withHpBackLink: false });
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    // No disputed-record lists at all: the shape of an item filed before the
    // binding existed. It must fail closed rather than fall back to the
    // unbounded behaviour the binding replaced.
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: true });

    expect(() =>
      svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'dispute upheld'),
    ).toThrow(/not one of the records this dispute is about/i);
    expect(memberRow(memberId).legacy_member_id).toBe(legacyId);
  });

  it('scrubs copied legacy PII on dispute revert but preserves member-entered fields and honors', () => {
    seedAdmin();
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');

    // The member left bio/birth_date/address empty (so the claim copies them)
    // while city='Testville' and country='US' are the member's own place, so the
    // claim fills no part of it, a region of another country least of all, and
    // the revert must not clear it. Region and country are explicit because the
    // factory otherwise seeds a full legal location.
    const db = open();
    insertMember(db, {
      id: memberId, login_email: `${memberId}@example.com`, real_name: 'PII Player',
      region: null, country: 'US',
    });
    insertLegacyMember(db, {
      legacy_member_id: legacyId,
      real_name: 'PII Player',
      legacy_user_id: 'legacy-user-pii',
      legacy_email: 'pii@oldsite.test',
      bio: 'legacy bio text',
      birth_date: '1980-05-15',
      street_address: '1 Old Road',
      postal_code: 'A1B2C3',
      city: 'Oldtown',
      region: 'ON',
      country: 'CA',
      ifpa_join_date: '2001-01-01',
      first_competition_year: 1999,
      is_hof: 1,
      is_bap: 1,
    });
    db.close();

    // Real claim path fills the empty member fields from the legacy row.
    svc.claimLegacyAccount(memberId, legacyId);
    const claimed = memberRow(memberId);
    expect(claimed.bio).toBe('legacy bio text');       // copied (was empty)
    expect(claimed.birth_date).toBe('1980-05-15');     // copied
    expect(claimed.region).toBeNull();                 // the member gave a place of their own
    expect(claimed.city).toBe('Testville');            // member value kept
    expect(claimed.country).toBe('US');                // member value kept
    expect(claimed.is_hof).toBe(1);
    // The claim does not copy the address columns: nothing reads them off a
    // member row, so they stay in the archival snapshot instead.
    expect(claimed.street_address).toBeNull();
    expect(claimed.postal_code).toBeNull();

    // The member then enters the record's own address themselves. The claim
    // did not write it, so the revert must leave it, equal values or not.
    const dbSeed = open();
    dbSeed.prepare('UPDATE members SET street_address = ?, postal_code = ? WHERE id = ?')
      .run('1 Old Road', 'A1B2C3', memberId);
    dbSeed.close();

    const requesterId = nextId('req');
    const db2 = open();
    insertMember(db2, { id: requesterId, login_email: `${requesterId}@example.com` });
    db2.close();
    const itemId = insertQueueItem({
      entityId: requesterId, isDispute: true, disputedLegacyMemberIds: [legacyId],
    });

    const result = svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'dispute upheld');
    expect(result.status).toBe('reverted');

    const after = memberRow(memberId);
    // Copied legacy PII is scrubbed.
    expect(after.legacy_member_id).toBeNull();
    expect(after.legacy_user_id).toBeNull();
    expect(after.legacy_email).toBeNull();
    expect(after.bio).toBe('');
    expect(after.birth_date).toBeNull();
    expect(after.region).toBeNull();
    expect(after.ifpa_join_date).toBeNull();
    expect(after.first_competition_year).toBeNull();
    // Member-entered values survive, including ones equal to the record's.
    expect(after.city).toBe('Testville');
    expect(after.country).toBe('US');
    expect(after.street_address).toBe('1 Old Road');
    expect(after.postal_code).toBe('A1B2C3');
    // Honor flags came from the reverted claim (no other honored link remains),
    // so they are dropped -- the disputed record's HoF/BAP status must not
    // linger on this member (and keep their profile publicly visible).
    expect(after.is_hof).toBe(0);
    expect(after.is_bap).toBe(0);

    const audits = listAuditEntries(memberId, 'legacy.auto_link_revert');
    const meta = JSON.parse(String(audits[audits.length - 1].metadata_json)) as Record<string, unknown>;
    expect(meta.cleared_fields).toEqual([
      'legacy_user_id', 'legacy_email', 'bio', 'birth_date', 'ifpa_join_date', 'first_competition_year',
    ]);
    expect(meta.cleared_derived_honors).toBe(true);
  });

  // Defect caught: the trail says details were cleared from a member who lost
  // none, or that some went without saying which.
  it('records the name of each profile field it cleared, and none when it cleared none', () => {
    const cleared = (accountDetails: Record<string, unknown>): unknown => {
      const memberId = nextId('mem');
      const legacyId = nextId('legmem');
      const db = open();
      insertMember(db, {
        id: memberId, login_email: `${memberId}@example.com`, real_name: 'Field Player',
        city: 'Hometown', bio: 'My own words.', birth_date: '1970-01-01',
      });
      insertLegacyMember(db, {
        legacy_member_id: legacyId, real_name: 'Field Player', legacy_user_id: null, legacy_email: null,
        ...accountDetails,
      });
      db.close();
      svc.claimLegacyAccount(memberId, legacyId);
      svc.revertAutoLink(memberId, 'audit-fields', { actorType: 'member', actorMemberId: memberId });
      const row = listAuditEntries(memberId, 'legacy.auto_link_revert').at(-1)!;
      return (JSON.parse(String(row.metadata_json)) as Record<string, unknown>).cleared_fields;
    };
    expect(cleared({ bio: 'account bio' })).toEqual([]);
    expect(cleared({ ifpa_join_date: '2001-01-01', first_competition_year: 1999, bio: 'account bio' }))
      .toEqual(['ifpa_join_date', 'first_competition_year']);
  });

  // A revert acts on a full member. It removes only what the claim added, so a
  // city the member typed themselves stays even when it equals the record's,
  // and onboarding is never put back in front of them.
  it('keeps a city the member typed that equals the record\'s, and never re-opens onboarding', () => {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const db = open();
    // The claim fills the empty bio, so the revert does scrub, and the city is
    // the one thing equal on both sides that the claim did not write.
    insertMember(db, {
      id: memberId, login_email: `${memberId}@example.com`, real_name: 'Same Player', city: 'Oldtown', bio: '',
    });
    insertLegacyMember(db, {
      legacy_member_id: legacyId, real_name: 'Same Player', city: 'Oldtown', bio: 'account bio',
    });
    markPersonalDetailsCompleted(db, memberId);
    db.close();
    svc.claimLegacyAccount(memberId, legacyId);

    svc.revertAutoLink(memberId, 'audit-reopen-1', {
      actorType: 'member',
      actorMemberId: memberId,
    });

    const db2 = open();
    const task = db2
      .prepare('SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = ?')
      .get(memberId, 'personal_details') as { state: string };
    const after = db2.prepare('SELECT city, bio FROM members WHERE id = ?').get(memberId) as
      { city: string | null; bio: string };
    db2.close();

    expect(after.city).toBe('Oldtown');
    expect(after.bio).toBe('');
    expect(task.state).toBe('completed');
  });

  it('leaves the personal-details step completed when the member keeps every required field', () => {
    const { memberId } = setupClaimed({ withHpBackLink: false });

    const db = open();
    // A city the member entered themselves, different from the linked record's,
    // so the scrub's equality test leaves it in place.
    db.prepare('UPDATE members SET city = ?, country = ?, birth_date = ? WHERE id = ?')
      .run('Somewhere Else', 'United States', '1990-01-01', memberId);
    markPersonalDetailsCompleted(db, memberId);
    db.close();

    svc.revertAutoLink(memberId, 'audit-reopen-2', {
      actorType: 'member',
      actorMemberId: memberId,
    });

    const db2 = open();
    const task = db2
      .prepare('SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = ?')
      .get(memberId, 'personal_details') as { state: string };
    db2.close();

    expect(task.state).toBe('completed');
  });

  it('clears what an earlier account claim filled when the upheld dispute names a later record claim', () => {
    // Defect caught: the revert unlinks the old account along with the
    // disputed record but reads only the record claim's filled fields, which
    // are none, so the account's birth date and bio stay on the member.
    seedAdmin();
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const hpId = nextId('hp');
    const db = open();
    insertMember(db, {
      id: memberId, login_email: `${memberId}@example.com`, real_name: 'Union Player',
      birth_date: null, bio: '',
    });
    insertLegacyMember(db, {
      legacy_member_id: legacyId, real_name: 'Union Player',
      birth_date: '1977-03-03', bio: 'old account bio',
    });
    insertHistoricalPerson(db, { person_id: hpId, person_name: 'Una Player' });
    markPersonalDetailsCompleted(db, memberId);
    db.close();
    svc.claimLegacyAccount(memberId, legacyId);
    svc.claimHistoricalPerson(memberId, hpId);
    expect(memberRow(memberId).birth_date).toBe('1977-03-03');

    const requesterId = nextId('req');
    const db2 = open();
    insertMember(db2, { id: requesterId, login_email: `${requesterId}@example.com` });
    db2.close();
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: true, disputedHistoricalPersonIds: [hpId] });

    expect(svc.revertClaimForDispute(ADMIN_ID, itemId, { historicalPersonId: hpId }, 'upheld').status)
      .toBe('reverted');

    const after = memberRow(memberId);
    expect(after.legacy_member_id).toBeNull();
    expect(after.historical_person_id).toBeNull();
    expect(after.birth_date).toBeNull();
    expect(after.bio).toBe('');
    // Clearing a field the personal-details step requires still leaves the
    // member a member: nothing re-opens onboarding.
    const db3 = open();
    const task = db3.prepare(
      "SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'personal_details'",
    ).get(memberId) as { state: string };
    db3.close();
    expect(task.state).toBe('completed');
  });

  it('clears what the historical record filled, and keeps a filled field the member has since changed', () => {
    // Defect caught: the claim recorded only what the old account's transfer
    // filled, so the country and first year the record itself filled stayed
    // on the member after the record was taken away from them.
    seedAdmin();
    const memberId = nextId('mem');
    const hpId = nextId('hp');
    const db = open();
    insertMember(db, {
      id: memberId, login_email: `${memberId}@example.com`, real_name: 'Rec Player',
      city: null, country: null, region: null, first_competition_year: null,
    });
    insertHistoricalPerson(db, {
      person_id: hpId, person_name: 'Rec Player', country: 'New Zealand', first_year: 1998,
    });
    db.close();
    svc.claimHistoricalPerson(memberId, hpId);
    expect(memberRow(memberId).country).toBe('New Zealand');
    // The member then corrects the first year the record filled.
    const dbEdit = open();
    dbEdit.prepare('UPDATE members SET first_competition_year = ? WHERE id = ?').run(2001, memberId);
    dbEdit.close();

    const requesterId = nextId('req');
    const db2 = open();
    insertMember(db2, { id: requesterId, login_email: `${requesterId}@example.com` });
    db2.close();
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: true, disputedHistoricalPersonIds: [hpId] });
    svc.revertClaimForDispute(ADMIN_ID, itemId, { historicalPersonId: hpId }, 'upheld');

    const after = memberRow(memberId);
    expect(after.historical_person_id).toBeNull();
    expect(after.country).toBeNull();
    expect(after.first_competition_year).toBe(2001);
  });

  it('a revert that fails partway leaves the claim exactly as it was', async () => {
    // Defect caught: the account is unlinked and freed for another claimant
    // while the record link, the tier and the audit trail never change,
    // leaving the member half-reverted with nothing recording why.
    seedAdmin();
    const { memberId, legacyId, hpId } = setupClaimed({ withHpBackLink: true });
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: true, disputedLegacyMemberIds: [legacyId] });

    const dbMod = await import('../../src/db/db');
    const spy = vi.spyOn(dbMod.legacyMembers, 'clearMemberHistoricalPersonId', 'get').mockReturnValue({
      run: () => { throw new Error('forced revert failure'); },
    } as never);
    expect(() => svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'upheld'))
      .toThrow('forced revert failure');
    spy.mockRestore();

    const after = memberRow(memberId);
    expect(after.legacy_member_id).toBe(legacyId);
    expect(after.historical_person_id).toBe(hpId);
    expect(legacyMemberRow(legacyId).claimed_by_member_id).toBe(memberId);
    expect(listAuditEntries(memberId, 'claim.revert_applied')).toHaveLength(0);
  });

  it('binds a dispute revert to the claim that took the disputed record, not the member\'s latest claim', () => {
    seedAdmin();
    // The member claimed an old account, and then a separate competition record.
    const { memberId, legacyId } = setupClaimed({ withHpBackLink: false });
    const laterHpId = nextId('hp');
    const db = open();
    insertHistoricalPerson(db, { person_id: laterHpId, person_name: 'Yan Player' });
    db.close();
    svc.claimHistoricalPerson(memberId, laterHpId);

    const db1 = open();
    const accountClaimRow = db1.prepare(
      `SELECT id FROM audit_entries WHERE action_type = 'claim.legacy_account' AND entity_id = ?`,
    ).get(memberId) as { id: string };
    db1.close();
    const requesterId = nextId('req');
    const db2 = open();
    insertMember(db2, { id: requesterId, login_email: `${requesterId}@example.com` });
    db2.close();
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: true, disputedLegacyMemberIds: [legacyId] });

    const result = svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'upheld');

    // The forensic trail must point at the account claim being undone; pointing
    // at the record claim would tell a later reviewer the wrong claim was reverted.
    expect(result.status).toBe('reverted');
    expect(result.status === 'reverted' && result.originalClaimAuditId).toBe(accountClaimRow.id);
  });

  /**
   * A member who claimed an old account and, on its own, a competition record
   * nothing links to that account. The account is the only source of the birth
   * date and bio; the record is the only source of the country, the first year
   * and both honors.
   */
  function claimAccountAndRecord(
    order: 'account first' | 'record first',
    beforeClaims: (memberId: string) => void = () => {},
  ): { memberId: string; legacyId: string; hpId: string } {
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const hpId = nextId('hp');
    const db = open();
    insertMember(db, {
      id: memberId, login_email: `${memberId}@example.com`, real_name: 'Casey Player',
      birth_date: null, bio: '', city: null, region: null, country: null, first_competition_year: null,
    });
    insertLegacyMember(db, {
      legacy_member_id: legacyId, real_name: 'Casey Player', birth_date: '1977-03-03', bio: 'old account bio',
      city: null, region: null, country: null,
    });
    insertHistoricalPerson(db, {
      person_id: hpId, person_name: 'Casey Player', country: 'New Zealand', first_year: 1998,
      hof_member: 1, hof_induction_year: 2005, bap_member: 1,
    });
    db.close();
    beforeClaims(memberId);
    const claims = [
      () => svc.claimLegacyAccount(memberId, legacyId),
      () => svc.claimHistoricalPerson(memberId, hpId),
    ];
    if (order === 'record first') claims.reverse();
    claims.forEach((claim) => claim());
    return { memberId, legacyId, hpId };
  }

  function currentTier(memberId: string): unknown {
    const db = open();
    const row = db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?')
      .get(memberId) as { tier_status: string };
    db.close();
    return row.tier_status;
  }

  function upholdOverAccount(legacyId: string): string {
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: true, disputedLegacyMemberIds: [legacyId] });
    expect(svc.revertClaimForDispute(ADMIN_ID, itemId, { legacyMemberId: legacyId }, 'upheld').status)
      .toBe('reverted');
    return itemId;
  }

  // Defect caught: a dispute over the old account leaves the competition record
  // claimed on its own, with its honors and the details it filled in, on a
  // member an administrator has just found was claiming somebody else's
  // identity. The two orders fill the member's fields through different merges.
  it.each(['account first', 'record first'] as const)(
    'upholding a dispute over the account clears the separately claimed record and all it conferred (%s)',
    (order) => {
      seedAdmin();
      const { memberId, legacyId, hpId } = claimAccountAndRecord(order);
      const other = claimAccountAndRecord(order);
      const otherBefore = memberRow(other.memberId);
      expect(memberRow(memberId)).toMatchObject({
        historical_person_id: hpId, is_hof: 1, hof_inducted_year: 2005, is_bap: 1,
        birth_date: '1977-03-03', bio: 'old account bio', country: 'New Zealand', first_competition_year: 1998,
      });
      expect(currentTier(memberId)).toBe('tier2');

      const itemId = upholdOverAccount(legacyId);

      expect(memberRow(memberId)).toMatchObject({
        legacy_member_id: null, historical_person_id: null,
        is_hof: 0, hof_inducted_year: null, is_bap: 0,
        birth_date: null, bio: '', country: null, first_competition_year: null,
      });
      expect(currentTier(memberId)).toBe('tier0');
      expect(legacyMemberRow(legacyId).claimed_by_member_id).toBeNull();

      const [applied] = listAuditEntries(memberId, 'claim.revert_applied');
      expect(JSON.parse(String(applied.metadata_json))).toMatchObject({
        work_queue_item_id: itemId, legacy_member_id: legacyId, historical_person_id: hpId,
      });
      const [revert] = listAuditEntries(memberId, 'legacy.auto_link_revert');
      expect(JSON.parse(String(revert.metadata_json))).toMatchObject({
        cleared_historical_person_id: true, cleared_derived_hof: true, cleared_derived_bap: true,
      });

      // Another member holding an account and a record of their own loses nothing.
      expect(memberRow(other.memberId)).toEqual(otherBefore);
      expect(currentTier(other.memberId)).toBe('tier2');
      expect(legacyMemberRow(other.legacyId).claimed_by_member_id).toBe(other.memberId);
      expect(listAuditEntries(other.memberId, 'claim.revert_applied')).toHaveLength(0);
    },
  );

  // Defect caught: a member corrects the details a claim filled in, and an
  // upheld dispute then erases the corrections as though the claim had made them.
  it('an upheld dispute leaves every detail the member corrected after the claim filled it', () => {
    seedAdmin();
    const memberId = nextId('mem');
    const legacyId = nextId('legmem');
    const db = open();
    insertMember(db, {
      id: memberId, login_email: `${memberId}@example.com`, real_name: 'Casey Player',
      birth_date: null, bio: '', city: null, region: null, country: null, first_competition_year: null,
    });
    insertLegacyMember(db, {
      legacy_member_id: legacyId, real_name: 'Casey Player', birth_date: '1977-03-03', bio: 'old account bio',
      city: 'Portland', region: 'OR', country: 'US', first_competition_year: 1998,
    });
    db.close();
    svc.claimLegacyAccount(memberId, legacyId);
    const filled = memberRow(memberId);
    expect(filled).toMatchObject({
      birth_date: '1977-03-03', bio: 'old account bio', city: 'Portland', first_competition_year: 1998,
    });
    expect(filled.region).not.toBeNull();
    expect(filled.country).not.toBeNull();

    const corrected = {
      birth_date: '1981-09-09', bio: 'my own words', city: 'Lyon', region: 'Rhone', country: 'France',
      first_competition_year: 2003,
    };
    const db2 = open();
    db2.prepare(`
      UPDATE members SET birth_date = ?, bio = ?, city = ?, region = ?, country = ?, first_competition_year = ?
       WHERE id = ?`).run(...Object.values(corrected), memberId);
    db2.close();

    upholdOverAccount(legacyId);

    expect(memberRow(memberId)).toMatchObject({ legacy_member_id: null, ...corrected });
  });

  // Defect caught: clearing the record strips an honor and the tier it carries
  // that an administrator granted, which never came from a claim.
  it('keeps an honor an administrator granted when an upheld dispute clears the record carrying the same honor', async () => {
    seedAdmin();
    const { applyHonorGrant } = await import('../../src/services/membershipTieringService');
    const { memberId, legacyId } = claimAccountAndRecord('account first', (id) => {
      expect(applyHonorGrant(ADMIN_ID, id, 'bap', 2021).status).toBe('advance');
    });

    upholdOverAccount(legacyId);

    expect(memberRow(memberId)).toMatchObject({
      legacy_member_id: null, historical_person_id: null,
      is_hof: 0, hof_inducted_year: null, is_bap: 1, bap_inducted_year: 2021,
    });
    expect(currentTier(memberId)).toBe('tier2');
  });

  it('records an administrator-applied link as the administrator\'s act on every row it writes', () => {
    seedAdmin();
    const requesterId = nextId('req');
    const legacyId = nextId('legmem');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    insertLegacyMember(db, { legacy_member_id: legacyId, real_name: 'Unrelated Surname' });
    db.close();
    const itemId = insertQueueItem({ entityId: requesterId, isDispute: false });

    svc.approveLinkHelpRequest(ADMIN_ID, itemId, { legacyMemberId: legacyId });

    // A ledger that names the member as the actor would read as the member
    // claiming the account themselves, which is not what happened.
    const db2 = open();
    const claimRow = db2.prepare(
      `SELECT actor_type, actor_member_id FROM audit_entries WHERE action_type = 'claim.legacy_account' AND entity_id = ?`,
    ).get(requesterId) as { actor_type: string; actor_member_id: string };
    db2.close();
    expect(claimRow).toEqual({ actor_type: 'admin', actor_member_id: ADMIN_ID });
  });

  it('the approve preview refuses what the apply step would refuse', () => {
    seedAdmin();
    // A member who already holds a competition record cannot be given another.
    const { memberId } = setupClaimed({ withHpBackLink: true });
    const otherHp = nextId('hp');
    const deadLegacy = nextId('legmem');
    const deadHp = nextId('hp');
    const freshMember = nextId('req');
    const db = open();
    insertHistoricalPerson(db, { person_id: otherHp, person_name: 'Other Player' });
    insertHistoricalPerson(db, { person_id: deadHp, person_name: 'Dead Player', legacy_member_id: deadLegacy, is_deceased: 1 });
    insertMember(db, { id: freshMember, login_email: `${freshMember}@example.com` });
    db.close();

    const heldItem = insertQueueItem({ entityId: memberId, isDispute: false });
    expect(() => svc.previewLinkHelpApproval(ADMIN_ID, heldItem, { historicalPersonId: otherHp }))
      .toThrow(/already has past results linked/);

    // An account whose linked record is marked deceased cannot be linked.
    const freshItem = insertQueueItem({ entityId: freshMember, isDispute: false });
    expect(() => svc.previewLinkHelpApproval(ADMIN_ID, freshItem, { legacyMemberId: deadLegacy }))
      .toThrow(/marked deceased/);
  });

  it('a reverted claim takes with it the deceased flag the member\'s marking cascaded onto the record', async () => {
    seedAdmin();
    const { memberId, hpId } = setupClaimed({ withHpBackLink: true });
    const { deceasedMarkingService } = await import('../../src/services/deceasedMarkingService');
    await deceasedMarkingService.markDeceased(ADMIN_ID, memberId);
    const flag = () => (open().prepare('SELECT is_deceased FROM historical_persons WHERE person_id = ?')
      .get(hpId!) as { is_deceased: number }).is_deceased;
    expect(flag()).toBe(1);

    svc.revertAutoLink(memberId, 'audit-cascade', { actorType: 'admin', actorMemberId: ADMIN_ID });

    // The record was never this member's, so its real owner must be able to
    // claim it; left flagged it would be unclaimable for good.
    expect(flag()).toBe(0);
  });

  // Defect caught: upholding a dispute over a record the member claimed on its
  // own leaves the member's deceased mark on it, so its real owner can never
  // claim it, or lifts the mark from a record another member still holds.
  it('upholding a dispute over a separately claimed record lifts the deceased mark that spread to it, and no other', async () => {
    seedAdmin();
    const { memberId, legacyId, hpId } = claimAccountAndRecord('account first');
    const other = claimAccountAndRecord('account first');
    const { deceasedMarkingService } = await import('../../src/services/deceasedMarkingService');
    await deceasedMarkingService.markDeceased(ADMIN_ID, memberId);
    await deceasedMarkingService.markDeceased(ADMIN_ID, other.memberId);
    const requesterId = nextId('req');
    const db = open();
    insertMember(db, { id: requesterId, login_email: `${requesterId}@example.com` });
    db.close();
    const marks = () => {
      const read = open();
      const markOn = (id: string) => (read.prepare('SELECT is_deceased FROM historical_persons WHERE person_id = ?')
        .get(id) as { is_deceased: number }).is_deceased;
      const result = { disputed: markOn(hpId), other: markOn(other.hpId) };
      read.close();
      return result;
    };
    expect(marks()).toEqual({ disputed: 1, other: 1 });

    const itemId = insertQueueItem({ entityId: requesterId, isDispute: true, disputedHistoricalPersonIds: [hpId] });
    expect(svc.revertClaimForDispute(ADMIN_ID, itemId, { historicalPersonId: hpId }, 'upheld').status)
      .toBe('reverted');

    expect(marks()).toEqual({ disputed: 0, other: 1 });
    expect(memberRow(memberId)).toMatchObject({ legacy_member_id: null, historical_person_id: null });
    expect(legacyMemberRow(legacyId).claimed_by_member_id).toBeNull();

    // The trail names the account the dispute did not, and the claim that took
    // the disputed record, or a later reviewer cannot tell what was undone.
    const reverts = listAuditEntries(memberId, 'claim.revert_applied');
    expect(reverts).toHaveLength(1);
    const trail = open();
    const recordClaim = trail.prepare(
      `SELECT id FROM audit_entries WHERE action_type = 'claim.historical_person' AND entity_id = ?`,
    ).get(memberId) as { id: string };
    trail.close();
    expect(JSON.parse(String(reverts[0].metadata_json))).toEqual({
      original_claim_audit_id: recordClaim.id, work_queue_item_id: itemId,
      legacy_member_id: legacyId, historical_person_id: hpId,
    });
  });

  // Defect caught: a marking removed as an error still reads as the cascade
  // behind the record's flag, so a later claim revert clears a flag that was
  // set on the record for its own reasons, and a dead player reads as living.
  it('a marking reverted as an error does not stand behind a flag set on the record since', async () => {
    seedAdmin();
    const { memberId, hpId } = setupClaimed({ withHpBackLink: true });
    const { deceasedMarkingService } = await import('../../src/services/deceasedMarkingService');
    // The marking and its revert land in the same millisecond, as they do on a
    // fast machine; a revert that ties its marking must still read as after it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-01T12:00:00.000Z'));
    try {
      await deceasedMarkingService.markDeceased(ADMIN_ID, memberId);
      deceasedMarkingService.revertDeceased(ADMIN_ID, memberId);
    } finally {
      vi.useRealTimers();
    }
    // The record is flagged again on its own evidence, not by the member's marking.
    open().prepare('UPDATE historical_persons SET is_deceased = 1 WHERE person_id = ?').run(hpId!);

    svc.revertAutoLink(memberId, 'audit-cascade-reverted', { actorType: 'admin', actorMemberId: ADMIN_ID });

    expect((open().prepare('SELECT is_deceased FROM historical_persons WHERE person_id = ?')
      .get(hpId!) as { is_deceased: number }).is_deceased).toBe(1);
  });
});
