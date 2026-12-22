/**
 * The daily deletion of unfinished accounts.
 *
 * The contract: a prospective member's account (registered, onboarding not
 * finished) idle longer than the configured period is deleted outright, with
 * every row it owns; idleness counts the latest of its creation, any change to
 * its row, its last sign-in, its last onboarding answer and its last declared
 * anchor; a member, the system account and a soft-deleted account are never
 * touched; an account holding a protected row is kept whole and counted; and
 * the job writes no audit row, because the audit log holds none about a
 * prospective member.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertAccountToken,
  insertAuditEntry,
  insertMailingListSubscription,
  insertMember,
  insertMemberDeclaredAnchor,
  insertOnboardingTask,
  insertOutboxEmail,
  insertSystemConfig,
} from '../fixtures/factories';
import { isoDaysAgo } from '../fixtures/clock';
import { oneRowAddedSince, rowPin, snapshotIds } from '../fixtures/rowPinning';
import { expectLoggedError } from '../setup-env';

const { dbPath } = setTestEnv('4734');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ops: typeof import('../../src/services/operationsPlatformService').operationsPlatformService;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Every row the job may remove, counted for one account. */
function ownedRowCounts(memberId: string): Record<string, number> {
  return withDb((db) => {
    const count = (sql: string) => (db.prepare(sql).get(memberId) as { n: number }).n;
    return {
      members: count('SELECT COUNT(*) AS n FROM members WHERE id = ?'),
      tokens: count('SELECT COUNT(*) AS n FROM account_tokens WHERE member_id = ?'),
      tasks: count('SELECT COUNT(*) AS n FROM member_onboarding_tasks WHERE member_id = ?'),
      anchors: count('SELECT COUNT(*) AS n FROM member_declared_anchors WHERE member_id = ?'),
      subscriptions: count('SELECT COUNT(*) AS n FROM mailing_list_subscriptions WHERE member_id = ?'),
      outbox: count('SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id = ?'),
    };
  });
}

function auditRowCount(): number {
  return withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n);
}

/**
 * A prospective member holding one of every row an unfinished account can
 * own, with every activity stamp set to `activityAt`.
 */
function seedUnfinishedAccount(slug: string, activityAt: string): string {
  return withDb((db) => {
    const id = insertMember(db, {
      slug, login_email: `${slug}@example.com`, onboarding: 'none', created_at: activityAt,
    });
    insertOnboardingTask(db, id, 'personal_details', 'completed');
    insertOnboardingTask(db, id, 'legacy_claim', 'pending');
    insertOnboardingTask(db, id, 'club_affiliations', 'pending');
    insertAccountToken(db, id, { token_type: 'email_verify' });
    insertMemberDeclaredAnchor(db, { member_id: id, created_at: activityAt });
    insertMailingListSubscription(db, { member_id: id });
    insertOutboxEmail(db, { recipient_member_id: id, recipient_email: `${slug}@example.com` });
    db.prepare('UPDATE members SET updated_at = ? WHERE id = ?').run(activityAt, id);
    db.prepare('UPDATE member_onboarding_tasks SET updated_at = ? WHERE member_id = ?').run(activityAt, id);
    return id;
  });
}

const EVERY_ROW = { members: 1, tokens: 1, tasks: 3, anchors: 1, subscriptions: 1, outbox: 1 };
const NO_ROW = { members: 0, tokens: 0, tasks: 0, anchors: 0, subscriptions: 0, outbox: 0 };

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  ({ operationsPlatformService: ops } = await import('../../src/services/operationsPlatformService'));
});

afterAll(() => cleanupTestDb(dbPath));

let seq = 0;
const slug = (name: string) => `unfinished_${name}_${++seq}`;

beforeEach(() => {
  // Each case seeds its own accounts; earlier cases' survivors would be listed
  // again by a later run, so the job only ever sees this case's rows.
  withDb((db) => {
    db.prepare("UPDATE members SET deleted_at = '2000-01-01T00:00:00.000Z' WHERE is_system = 0 AND deleted_at IS NULL").run();
  });
});

describe('what the job deletes', () => {
  it('deletes an idle unfinished account with every row it owns, and writes no audit row', async () => {
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));
    expect(ownedRowCounts(idle)).toEqual(EVERY_ROW);
    const auditBefore = auditRowCount();

    const result = await ops.runUnfinishedAccountCleanup();

    expect(result).toMatchObject({ eligible: 1, deleted: 1, blocked: 0, failed: 0 });
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
    expect(auditRowCount()).toBe(auditBefore);
  });
});

describe('what the job keeps', () => {
  it('keeps an old account whose last onboarding answer is recent, while deleting an idle one', async () => {
    // Measuring from creation alone would delete a person partway through
    // onboarding right now, because they first registered months ago.
    const active = seedUnfinishedAccount(slug('active'), isoDaysAgo(200));
    withDb((db) => db.prepare(
      "UPDATE member_onboarding_tasks SET updated_at = ? WHERE member_id = ? AND task_type = 'personal_details'",
    ).run(isoDaysAgo(2), active));
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));

    const result = await ops.runUnfinishedAccountCleanup();

    expect(result).toMatchObject({ eligible: 1, deleted: 1 });
    expect(ownedRowCounts(active)).toEqual(EVERY_ROW);
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
  });

  it('keeps an account whose last activity is exactly the full period ago, and deletes it once past', async () => {
    // The period is "idle longer than", so the day it is reached the person
    // still has their account.
    const runAt = new Date('2026-07-21T03:00:00.000Z');
    const cutoff = new Date(runAt.getTime() - 90 * 86_400_000).toISOString();
    const atCutoff = seedUnfinishedAccount(slug('at_cutoff'), cutoff);

    const onTheDay = await ops.runUnfinishedAccountCleanup(runAt);
    expect(onTheDay.eligible).toBe(0);
    expect(ownedRowCounts(atCutoff)).toEqual(EVERY_ROW);

    const aMomentLater = await ops.runUnfinishedAccountCleanup(new Date(runAt.getTime() + 1));
    expect(aMomentLater).toMatchObject({ eligible: 1, deleted: 1 });
    expect(ownedRowCounts(atCutoff)).toEqual(NO_ROW);
  });

  it('keeps an account that signed in recently', async () => {
    const signedIn = seedUnfinishedAccount(slug('signed_in'), isoDaysAgo(200));
    withDb((db) => db.prepare('UPDATE members SET last_login_at = ? WHERE id = ?').run(isoDaysAgo(1), signedIn));

    const result = await ops.runUnfinishedAccountCleanup();

    expect(result.eligible).toBe(0);
    expect(ownedRowCounts(signedIn).members).toBe(1);
  });

  it('never deletes a member, however long idle, nor a soft-deleted account', async () => {
    // Deleting a member would erase someone who finished joining; a
    // soft-deleted account belongs to the grace-period purge.
    const member = withDb((db) => {
      const id = insertMember(db, { slug: slug('member'), created_at: isoDaysAgo(900) });
      db.prepare('UPDATE members SET updated_at = ? WHERE id = ?').run(isoDaysAgo(900), id);
      db.prepare('UPDATE member_onboarding_tasks SET updated_at = ? WHERE member_id = ?').run(isoDaysAgo(900), id);
      return id;
    });
    const softDeleted = seedUnfinishedAccount(slug('soft_deleted'), isoDaysAgo(120));
    withDb((db) => db.prepare('UPDATE members SET deleted_at = ? WHERE id = ?').run(isoDaysAgo(100), softDeleted));
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));

    const result = await ops.runUnfinishedAccountCleanup();

    expect(result).toMatchObject({ eligible: 1, deleted: 1 });
    expect(ownedRowCounts(member).members).toBe(1);
    expect(ownedRowCounts(softDeleted)).toEqual(EVERY_ROW);
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
  });

  it('keeps whole an account holding a protected row, counts it, and still deletes the rest', async () => {
    // A partial delete would leave an account with no onboarding rows and no
    // way back into the wizard; the protected row is the defect to find.
    const protectedAccount = seedUnfinishedAccount(slug('protected'), isoDaysAgo(120));
    withDb((db) => insertAuditEntry(db, {
      actor_type: 'member', actor_member_id: protectedAccount,
      action_type: 'email.address_recovered', entity_type: 'member', entity_id: protectedAccount,
    }));
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));

    const result = await ops.runUnfinishedAccountCleanup();

    expect(result).toMatchObject({ eligible: 2, deleted: 1, blocked: 1, failed: 0 });
    // The operator is told which account to look at, not only how many.
    expect(result.blockedMemberIds).toEqual([protectedAccount]);
    expect(ownedRowCounts(protectedAccount)).toEqual(EVERY_ROW);
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
  });
});

describe('the copy held by the mail provider', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let mail: import('../../src/adapters/sesAdapter').StubSesAdapter;

  beforeAll(async () => {
    const sesMod = await import('../../src/adapters/sesAdapter');
    sesMod.getSesAdapter();
    mail = sesMod.getStubSesAdapterForTests()!;
  });

  // Defect caught: an account deleted after its verification mail bounced
  // leaves the address on the mail provider's suppression list, a copy of the
  // person's data that outlives the account.
  it('lifts the address off the suppression list when the account goes', async () => {
    const s = slug('lifted');
    const idle = seedUnfinishedAccount(s, isoDaysAgo(120));

    const result = await ops.runUnfinishedAccountCleanup();

    expect(result).toMatchObject({ deleted: 1, failed: 0 });
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
    expect(mail.liftedAddresses).toContain(`${s}@example.com`);
  });

  // Defect caught: the lift fails, the account is deleted anyway, and the
  // address needed to lift it later is gone with it.
  it('keeps the account for the next run when the lift fails', async () => {
    expectLoggedError('SYS_Delete_Unfinished_Accounts: account delete failed');
    const s = slug('lift_down');
    const idle = seedUnfinishedAccount(s, isoDaysAgo(120));
    mail.failNextLift(new Error('mail provider unreachable'));

    const first = await ops.runUnfinishedAccountCleanup();
    expect(first).toMatchObject({ deleted: 0, failed: 1 });
    expect(ownedRowCounts(idle)).toEqual(EVERY_ROW);

    const second = await ops.runUnfinishedAccountCleanup();
    expect(second).toMatchObject({ deleted: 1, failed: 0 });
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
    expect(mail.liftedAddresses).toContain(`${s}@example.com`);
  });
});

describe('what counts as recent activity', () => {
  // Defect caught: the administrator's period is ignored, so personal data is
  // held for the default ninety days whatever is configured.
  it('measures idleness against the configured period', async () => {
    const configureDays = (days: number, startedDaysAgo: number) => withDb((db) => insertSystemConfig(db, {
      config_key: 'unfinished_account_cleanup_days', value_json: String(days),
      effective_start_at: isoDaysAgo(startedDaysAgo),
    }));
    const longerIdle = seedUnfinishedAccount(slug('forty_days'), isoDaysAgo(40));
    const lessIdle = seedUnfinishedAccount(slug('twenty_days'), isoDaysAgo(20));
    expect(await ops.runUnfinishedAccountCleanup()).toMatchObject({ eligible: 0, deleted: 0 });

    configureDays(30, 2);
    try {
      expect(await ops.runUnfinishedAccountCleanup()).toMatchObject({ eligible: 1, deleted: 1 });
      expect(ownedRowCounts(longerIdle)).toEqual(NO_ROW);
      expect(ownedRowCounts(lessIdle)).toEqual(EVERY_ROW);
    } finally {
      // Settings are append-only, so the default comes back as a newer row.
      configureDays(90, 1);
    }
  });

  // Defect caught: somebody whose own record changed days ago, such as by a
  // password reset, loses the account because they registered long before.
  it('keeps an account whose own record changed recently, while deleting an idle one', async () => {
    const changed = seedUnfinishedAccount(slug('changed'), isoDaysAgo(200));
    withDb((db) => db.prepare('UPDATE members SET updated_at = ? WHERE id = ?').run(isoDaysAgo(2), changed));
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));

    expect(await ops.runUnfinishedAccountCleanup()).toMatchObject({ eligible: 1, deleted: 1 });
    expect(ownedRowCounts(changed)).toEqual(EVERY_ROW);
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
  });

  // Defect caught: somebody who added a former surname or an old address days
  // ago, still looking for their old record, loses the account.
  it('keeps an account whose last declared anchor is recent, while deleting an idle one', async () => {
    const declaring = seedUnfinishedAccount(slug('declaring'), isoDaysAgo(200));
    withDb((db) => insertMemberDeclaredAnchor(db, {
      member_id: declaring, anchor_value: 'formersurname', created_at: isoDaysAgo(2),
    }));
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));

    expect(await ops.runUnfinishedAccountCleanup()).toMatchObject({ eligible: 1, deleted: 1 });
    expect(ownedRowCounts(declaring)).toEqual({ ...EVERY_ROW, anchors: 2 });
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
  });
});

describe('what happens to each account the run listed', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let mail: import('../../src/adapters/sesAdapter').StubSesAdapter;
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let runRegistryJob: typeof import('../../src/testkit/runRegistryJob').runRegistryJobNow;
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let logger: typeof import('../../src/config/logger').logger;

  beforeAll(async () => {
    const sesMod = await import('../../src/adapters/sesAdapter');
    sesMod.getSesAdapter();
    mail = sesMod.getStubSesAdapterForTests()!;
    ({ runRegistryJobNow: runRegistryJob } = await import('../../src/testkit/runRegistryJob'));
    ({ logger } = await import('../../src/config/logger'));
  });

  /** Do something for one account after the run has listed it and before its
   *  rows go: the lift of its address is the step between the two. */
  function onceListed(acts: Record<string, () => void>) {
    const lift = mail.liftSuppression.bind(mail);
    return vi.spyOn(mail, 'liftSuppression').mockImplementation(async (address) => {
      acts[address]?.();
      await lift(address);
    });
  }

  const address = (s: string) => `${s}@example.com`;
  const logInNow = (id: string) => withDb((db) => db
    .prepare('UPDATE members SET last_login_at = ? WHERE id = ?').run(isoDaysAgo(0), id));
  const finishOnboardingNow = (id: string) => withDb((db) => db.prepare(
    "UPDATE member_onboarding_tasks SET state = 'completed', completed_at = ?, updated_at = ? WHERE member_id = ?",
  ).run(isoDaysAgo(0), isoDaysAgo(0), id));

  function seedBlockedAccount(): string {
    const blocked = seedUnfinishedAccount(slug('blocked'), isoDaysAgo(120));
    withDb((db) => insertAuditEntry(db, {
      actor_type: 'member', actor_member_id: blocked,
      action_type: 'email.address_recovered', entity_type: 'member', entity_id: blocked,
    }));
    return blocked;
  }

  // Defect caught: a person who logs in, or finishes signing up, while the job
  // is running loses the account they are using.
  it('keeps every row of an account that came back or finished onboarding after the listing', async () => {
    const [backSlug, doneSlug] = [slug('came_back'), slug('finished')];
    const cameBack = seedUnfinishedAccount(backSlug, isoDaysAgo(120));
    const finished = seedUnfinishedAccount(doneSlug, isoDaysAgo(120));
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));
    const listed = onceListed({
      [address(backSlug)]: () => { logInNow(cameBack); },
      [address(doneSlug)]: () => { finishOnboardingNow(finished); },
    });
    try {
      expect(await ops.runUnfinishedAccountCleanup())
        .toMatchObject({ eligible: 3, deleted: 1, noLongerIdle: 2, blocked: 0, failed: 0 });
    } finally {
      listed.mockRestore();
    }
    expect(ownedRowCounts(cameBack)).toEqual(EVERY_ROW);
    expect(ownedRowCounts(finished)).toEqual(EVERY_ROW);
    expect(ownedRowCounts(idle)).toEqual(NO_ROW);
  });

  // Defect caught: an account is kept because of a row it should never hold, and
  // nothing tells the operator which one to look at.
  it('warns with the id of an account a protected row blocked, and of no other', async () => {
    const blocked = seedBlockedAccount();
    const idle = seedUnfinishedAccount(slug('idle'), isoDaysAgo(120));
    const warn = vi.spyOn(logger, 'warn');
    try {
      expect(await ops.runUnfinishedAccountCleanup()).toMatchObject({ deleted: 1, blocked: 1 });
      const naming = (id: string) => warn.mock.calls.filter((call) => JSON.stringify(call).includes(id));
      expect(naming(blocked)).toHaveLength(1);
      expect(naming(idle)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  // Defect caught: the run row an operator reads leaves out an outcome, counts
  // it as another, or does not say which accounts were blocked.
  it('saves every count and the blocked ids on the run row, run from the job registry', async () => {
    expectLoggedError('SYS_Delete_Unfinished_Accounts: account delete failed');
    const [backSlug, failSlug] = [slug('came_back'), slug('lift_fails')];
    const cameBack = seedUnfinishedAccount(backSlug, isoDaysAgo(120));
    seedUnfinishedAccount(failSlug, isoDaysAgo(120));
    const blocked = seedBlockedAccount();
    seedUnfinishedAccount(slug('idle_one'), isoDaysAgo(120));
    seedUnfinishedAccount(slug('idle_two'), isoDaysAgo(120));
    const runs = rowPin('system_job_runs', 'job_name = ?', ['SYS_Delete_Unfinished_Accounts']);
    const before = withDb((db) => snapshotIds(db, runs));
    const listed = onceListed({
      [address(backSlug)]: () => { logInNow(cameBack); },
      [address(failSlug)]: () => { throw new Error('mail provider unreachable'); },
    });
    try {
      expect((await runRegistryJob('SYS_Delete_Unfinished_Accounts')).status).toBe('ran');
    } finally {
      listed.mockRestore();
    }
    const run = withDb((db) => oneRowAddedSince<{ status: string; details_json: string }>(db, runs, before));
    expect(run.status).toBe('succeeded');
    expect(JSON.parse(run.details_json)).toEqual({
      eligible: 5, deleted: 2, noLongerIdle: 1, blocked: 1, blockedMemberIds: [blocked], failed: 1,
    });
  });
});
