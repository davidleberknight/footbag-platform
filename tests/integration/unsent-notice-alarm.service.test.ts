/**
 * A notice that could not be queued is lost: nothing holds it and nothing
 * tries again, so the operator alarm is the only way anybody learns of it. The
 * act it announces still stands. The treasurer's digest is the exception: its
 * run fails, with the same alarm, and is tried again. A notice with nobody to send it to is a known
 * member state, not a failure, and raises nothing.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember, insertTag, insertClub, insertClubLeader, insertMemberClubAffiliation, createMemberAtTier,
} from '../fixtures/factories';
import { expectLoggedError } from '../setup-env';

process.env.PAYMENT_ADAPTER = 'stub';
const { dbPath } = setTestEnv('3332');

/* eslint-disable @typescript-eslint/consistent-type-imports */
let email: typeof import('../../src/services/emailService').emailService;
let logger: typeof import('../../src/config/logger').logger;
let transaction: typeof import('../../src/db/db').transaction;
/* eslint-enable @typescript-eslint/consistent-type-imports */
let db: BetterSqlite3.Database;
let errors: MockInstance;
let send: MockInstance;

const LEADER = 'unsent-leader';
const VOLUNTEER = 'unsent-volunteer';
const JOINER = 'unsent-joiner';
const VOUCHER = 'unsent-voucher';
const TARGET = 'unsent-target';
const NO_ADDRESS = 'unsent-no-address';
let clubId: string;

beforeAll(async () => {
  db = createTestDb(dbPath);
  for (const id of [LEADER, VOLUNTEER, JOINER]) {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier: 'tier1', memberOverrides: { email_visibility: 'members' },
    });
  }
  createMemberAtTier(db, { id: VOUCHER, slug: 'unsent_voucher', tier: 'tier2' });
  insertMember(db, { id: TARGET, slug: 'unsent_target' });
  insertMember(db, { id: NO_ADDRESS, slug: 'unsent_no_address', is_deceased: 1 });
  const tag = insertTag(db, { standard_type: 'club', tag_normalized: '#club_unsent' });
  clubId = insertClub(db, { name: 'Unsent Club', hashtag_tag_id: tag });
  for (const id of [LEADER, VOLUNTEER]) insertMemberClubAffiliation(db, id, clubId);
  insertClubLeader(db, { club_id: clubId, member_id: LEADER });
  ({ emailService: email } = await import('../../src/services/emailService'));
  ({ logger } = await import('../../src/config/logger'));
  ({ transaction } = await import('../../src/db/db'));
});

beforeEach(() => {
  errors = vi.spyOn(logger, 'error');
  errors.mockClear();
  send = vi.spyOn(email, 'send').mockImplementation(() => { throw new Error('outbox unavailable'); });
});

afterEach(() => send.mockRestore());

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

const alarms = (): string[] => errors.mock.calls.map((args) => String(args[0]));

// Defect caught in every case: a member, a club's co-leaders or the treasurer
// is never told, and production's log shows no alarm for it.
describe('a notice that could not be queued raises the operator alarm', () => {
  const notice = { template: 'admin_role_change' as const, params: { action: 'granted' as const }, memberId: TARGET };

  it('for a notice sent after its act', () => {
    expectLoggedError('email enqueue failed');
    email.sendToMember({ ...notice, idempotencyKey: 'unsent-after' });
    expect(alarms()).toEqual(['admin_role_change email enqueue failed']);
  });

  it('for a notice sent inside an administrator’s act, which still commits', () => {
    expectLoggedError('email enqueue failed');
    expect(transaction(() => email.sendActNotice({ ...notice, actId: 'unsent-act' }))).toBe(false);
    expect(alarms()).toEqual(['admin_role_change email enqueue failed']);
  });

  it('for a club’s co-leaders, on a join and on a new co-leader', async () => {
    expectLoggedError('enqueue failed');
    const { clubService } = await import('../../src/services/clubService');
    expect(clubService.joinClub(JOINER, clubId).branch).toBe('joined_primary');
    expect(alarms()).toEqual(['club membership notification enqueue failed']);
    errors.mockClear();
    clubService.volunteerToCoLeadClub(VOLUNTEER, clubId);
    expect(db.prepare('SELECT COUNT(*) AS n FROM club_leaders WHERE club_id = ?').get(clubId)).toEqual({ n: 2 });
    expect(alarms()).toEqual(['club co-leader volunteer notification enqueue failed']);
  });

  it('for a vouched member, whose grant stands', async () => {
    expectLoggedError('vouch confirmation email enqueue failed');
    const { applyVouch } = await import('../../src/services/activePlayerService');
    expect(applyVouch(VOUCHER, TARGET, null).status).toBe('granted');
    expect(alarms()).toEqual(['vouch confirmation email enqueue failed']);
  });

  it('for the treasurer’s reconciliation digest', async () => {
    // The digest's run fails, so the scheduler tries it again.
    expectLoggedError('SYS_Reconciliation_Digest: failed');
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    await expect(operationsPlatformService.runReconciliationDigest()).rejects.toThrow('outbox unavailable');
    expect(alarms()).toEqual(['SYS_Reconciliation_Digest: failed']);
  });
});

it('raises nothing for a member with nobody to receive the notice', () => {
  // Defect caught: a deceased member's record paging the operator at every act.
  email.sendToMember({
    template: 'admin_role_change', params: { action: 'granted' }, memberId: NO_ADDRESS, idempotencyKey: 'unsent-nobody',
  });
  expect(alarms()).toEqual([]);
});
