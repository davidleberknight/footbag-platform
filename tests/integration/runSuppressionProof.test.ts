/**
 * The hard-bounce suppression proof an operator runs inside the production
 * container: setup makes a disposable, fully onboarded member on a
 * bounce-simulator address with a subscription; check proves the three writes
 * a permanent bounce makes (member status, subscription rows, audit row naming
 * the member), that a routine send to the member is then withheld, and that
 * the account is deleted afterwards, on success and on failure alike.
 *
 * The bounce is delivered through the feedback service's own entry with the
 * envelope a notification carries, which is what the worker hands it from the
 * queue. Everything else runs through the real services against a real
 * database.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMailingList, insertMailingListSubscription, insertMember } from '../fixtures/factories';

const { dbPath } = setTestEnv('4173');

let db: BetterSqlite3.Database;
let proof: typeof import('../../src/runSuppressionProof');
let feedback: typeof import('../../src/services/sesFeedbackService')['sesFeedbackService'];
let mailingListService: typeof import('../../src/services/mailingListService')['mailingListService'];
let logger: typeof import('../../src/config/logger')['logger'];
let getCommunicationService: typeof import('../../src/services/communicationService')['getCommunicationService'];
let setCommunicationServiceForTests: typeof import('../../src/services/communicationService')['setCommunicationServiceForTests'];
let resetCommunicationServiceForTests: typeof import('../../src/services/communicationService')['resetCommunicationServiceForTests'];
let seededList: string;
let adminId: string;

beforeAll(async () => {
  db = createTestDb(dbPath);
  seededList = insertMailingList(db, { name: 'Proof Test List', is_member_manageable: 1 });
  adminId = insertMember(db, { slug: 'proof_admin', login_email: 'proof-admin@example.com', is_admin: 1 });
  proof = await import('../../src/runSuppressionProof');
  ({ sesFeedbackService: feedback } = await import('../../src/services/sesFeedbackService'));
  ({ mailingListService } = await import('../../src/services/mailingListService'));
  ({ logger } = await import('../../src/config/logger'));
  ({ getCommunicationService, setCommunicationServiceForTests, resetCommunicationServiceForTests } =
    await import('../../src/services/communicationService'));
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

/** Runs one phase and returns its exit code with the GATE lines it printed. */
async function capture(run: () => Promise<number>): Promise<{ code: number; gates: string[] }> {
  const lines: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    const code = await run();
    return { code, gates: lines.filter((l) => l.startsWith('GATE: ')).map((l) => l.trimEnd()) };
  } finally {
    write.mockRestore();
  }
}

/** A permanent bounce for one address, shaped as the provider's notification. */
function permanentBounce(address: string, messageId: string): string {
  return JSON.stringify({
    Type: 'Notification',
    TopicArn: 'arn:aws:sns:us-east-1:000:t',
    MessageId: messageId,
    Message: JSON.stringify({
      notificationType: 'Bounce',
      bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: address }] },
    }),
  });
}

interface AccountRow { id: string; email_status: string; deleted_at: string | null }

function accountsFor(address: string): AccountRow[] {
  return db.prepare(
    'SELECT id, email_status, deleted_at FROM members WHERE login_email_normalized = ?',
  ).all(address) as AccountRow[];
}

function subscriptionStatuses(memberId: string): string[] {
  return (db.prepare('SELECT status FROM mailing_list_subscriptions WHERE member_id = ?')
    .all(memberId) as { status: string }[]).map((r) => r.status);
}

function isOnboarded(memberId: string): boolean {
  return db.prepare('SELECT 1 FROM members_onboarded WHERE id = ?').get(memberId) !== undefined;
}

function proofSendsFor(memberId: string): number {
  return (db.prepare(
    `SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id = ? AND subject = 'footbag suppression proof'`,
  ).get(memberId) as { n: number }).n;
}

const address = (label: string): string => `bounce+suppression-proof-${label}@simulator.amazonses.com`;

describe('suppression proof, setup then a real bounce then check', () => {
  it('proves all three bounce writes, the withheld send, and deletes the account', async () => {
    const addr = address('happy-path');
    const setup = await capture(() => proof.runSuppressionSetup({ address: addr }));
    // An operator would be told the account was ready when it was not.
    expect(setup.code).toBe(0);
    const [created] = accountsFor(addr);
    expect(created).toBeDefined();
    const memberId = created!.id;
    // A bounce on a registrant still onboarding is never audited, so an
    // account setup leaves short of onboarded would fail every real proof.
    expect(isOnboarded(memberId)).toBe(true);
    // With no subscribed row the subscription write would pass over nothing.
    const subscribed = subscriptionStatuses(memberId).filter((s) => s === 'subscribed').length;
    expect(subscribed).toBeGreaterThanOrEqual(1);
    // The operator's script reads the member id and list count off this line.
    expect(setup.gates).toEqual([`GATE: SUPPRESSION-SETUP PASS: member ${memberId} on ${subscribed} list(s)`]);
    // The mailbox reads deliverable before the bounce, or the proof would be
    // reading a status nothing in this run wrote.
    expect(created!.email_status).toBe('ok');

    feedback.processSnsMessage(permanentBounce(addr, 'sns-proof-happy'));

    const warn = vi.spyOn(logger, 'warn');
    const check = await capture(() => proof.runSuppressionCheck({ address: addr, timeoutSeconds: 30, pollMs: 10 }));
    const suppressions = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('outbox enqueue suppressed'));
    warn.mockRestore();
    // A working suppression path reported as failed would block go-live.
    expect(check.code).toBe(0);
    // The send must be withheld because the mailbox bounced; withheld because
    // the account was already deleted would prove nothing about the bounce.
    expect(suppressions).toEqual(['outbox enqueue suppressed: recipient mailbox is undeliverable']);
    // Each write is reported on its own line, so a failure names the write.
    expect(check.gates).toEqual([
      `GATE: SUPPRESSION-MEMBER-STATUS PASS: member ${memberId} email status reads bounced`,
      `GATE: SUPPRESSION-SUBSCRIPTIONS PASS: ${subscribed} list row(s) read bounced with the detail recorded`,
      `GATE: SUPPRESSION-AUDIT PASS: email.bounce_recorded names member ${memberId}`,
      `GATE: SUPPRESSION-WITHHELD PASS: a send to member ${memberId} was withheld, none enqueued`,
      `GATE: SUPPRESSION-CLEANUP PASS: account ${memberId} deleted`,
      `GATE: SUPPRESSION-PROOF PASS: member ${memberId}: bounce writes, withheld send and cleanup proved`,
    ]);
    // The withheld send must leave nothing for the worker to attempt.
    expect(proofSendsFor(memberId)).toBe(0);
    // A run that passed but left the synthetic member live would leave it on
    // the site.
    expect(accountsFor(addr)[0]!.deleted_at).not.toBeNull();
    // The gate lines are aggregated into reports, which never carry an address.
    expect([...setup.gates, ...check.gates].some((l) => l.includes('@'))).toBe(false);
  });

  it('fails naming the audit row when the bounce lands on an account that is not a member', async () => {
    const addr = address('not-onboarded');
    const memberId = insertMember(db, { slug: 'proof_prospect', login_email: addr, onboarding: 'none' });
    insertMailingListSubscription(db, { member_id: memberId, list_slug: seededList });
    feedback.processSnsMessage(permanentBounce(addr, 'sns-proof-prospect'));

    const check = await capture(() => proof.runSuppressionCheck({ address: addr, timeoutSeconds: 0.2, pollMs: 10 }));
    // A proof that passed on the status writes alone would let a missing audit
    // trail through to production.
    expect(check.code).toBe(1);
    expect(check.gates).toContain(`GATE: SUPPRESSION-MEMBER-STATUS PASS: member ${memberId} email status reads bounced`);
    expect(check.gates.some((l) => l.startsWith('GATE: SUPPRESSION-AUDIT'))).toBe(false);
    expect(check.gates.at(-1)).toBe(
      'GATE: SUPPRESSION-PROOF FAIL: after 0.2s still missing: no email.bounce_recorded audit row for the member; '
      + `account ${memberId} deleted`,
    );
    // A failed proof that left its account live would leave a member on the site.
    expect(accountsFor(addr)[0]!.deleted_at).not.toBeNull();
  });

  it('fails on a timeout with no bounce, names every missing write, and still deletes the account', async () => {
    const addr = address('no-bounce');
    const setup = await capture(() => proof.runSuppressionSetup({ address: addr }));
    expect(setup.code).toBe(0);
    const memberId = accountsFor(addr)[0]!.id;

    const check = await capture(() => proof.runSuppressionCheck({ address: addr, timeoutSeconds: 0.2, pollMs: 10 }));
    // Passing with no bounce would prove nothing about suppression.
    expect(check.code).toBe(1);
    expect(check.gates).toEqual([
      'GATE: SUPPRESSION-PROOF FAIL: after 0.2s still missing: member email status not bounced; '
      + 'subscription rows not all bounced with detail; no email.bounce_recorded audit row for the member; '
      + `account ${memberId} deleted`,
    ]);
    // An abandoned run must not leave the synthetic member live.
    expect(accountsFor(addr)[0]!.deleted_at).not.toBeNull();
  });
});

describe('suppression proof check failures after the account is found', () => {
  /** A bounced, onboarded member on the seeded list, as a run reaches the check. */
  function bouncedMember(label: string, slug: string, extra: { is_deceased?: 0 | 1 } = {}): { addr: string; memberId: string } {
    const addr = address(label);
    const memberId = insertMember(db, { slug, login_email: addr, ...extra });
    insertMailingListSubscription(db, { member_id: memberId, list_slug: seededList });
    feedback.processSnsMessage(permanentBounce(addr, `sns-proof-${label}`));
    return { addr, memberId };
  }

  it('deletes the account and reports it when a step of the check throws', async () => {
    const { addr, memberId } = bouncedMember('enqueue-throws', 'proof_enqueue_throws');
    const real = getCommunicationService();
    // Only the proof's own send fails: the deletion also mails through this
    // service, and must still go through.
    setCommunicationServiceForTests({
      ...real,
      enqueue: (input) => {
        if (input.subject === 'footbag suppression proof') throw new Error('database is locked');
        return real.enqueue(input);
      },
    });
    let check: { code: number; gates: string[] };
    try {
      check = await capture(() => proof.runSuppressionCheck({ address: addr, timeoutSeconds: 5, pollMs: 10 }));
    } finally {
      resetCommunicationServiceForTests();
    }
    // A throw that escaped the check would end the process with the synthetic
    // member still live on production.
    expect(check.code).toBe(1);
    expect(check.gates.at(-1)).toBe(`GATE: SUPPRESSION-PROOF FAIL: check threw Error; account ${memberId} deleted`);
    expect(accountsFor(addr)[0]!.deleted_at).not.toBeNull();
  });

  it('fails when the send was not withheld for the bounce, even though nothing was enqueued', async () => {
    // A deceased member resolves to no recipient at all, so nothing is enqueued
    // and nothing is suppressed: a send skipped for any reason but the bounce.
    const { addr, memberId } = bouncedMember('not-for-bounce', 'proof_not_for_bounce', { is_deceased: 1 });
    const check = await capture(() => proof.runSuppressionCheck({ address: addr, timeoutSeconds: 5, pollMs: 10 }));
    // A pass here would tell the operator suppression works when the bounce
    // played no part in withholding the send.
    expect(check.code).toBe(1);
    expect(check.gates.some((l) => l.startsWith('GATE: SUPPRESSION-WITHHELD'))).toBe(false);
    expect(check.gates.at(-1)).toBe(
      'GATE: SUPPRESSION-PROOF FAIL: a send to the bounced member was not withheld '
      + `(recipients=0, enqueued=0, suppressed=0); account ${memberId} deleted`,
    );
    expect(accountsFor(addr)[0]!.deleted_at).not.toBeNull();
  });

  it('fails when only some of the member\'s subscriptions read bounced', async () => {
    const { addr, memberId } = bouncedMember('one-list-missed', 'proof_one_list_missed');
    // Joined after the bounce, so the bounce never moved it.
    insertMailingListSubscription(db, { member_id: memberId, list_slug: 'proof-second-list' });
    expect(subscriptionStatuses(memberId).sort()).toEqual(['bounced', 'subscribed']);
    const check = await capture(() => proof.runSuppressionCheck({ address: addr, timeoutSeconds: 0.2, pollMs: 10 }));
    // A list the bounce left subscribed would keep mailing a dead mailbox while
    // the proof reported every subscription suppressed.
    expect(check.code).toBe(1);
    expect(check.gates.some((l) => l.startsWith('GATE: SUPPRESSION-SUBSCRIPTIONS'))).toBe(false);
    expect(check.gates.at(-1)).toBe(
      'GATE: SUPPRESSION-PROOF FAIL: after 0.2s still missing: subscription rows not all bounced with detail; '
      + `account ${memberId} deleted`,
    );
    expect(accountsFor(addr)[0]!.deleted_at).not.toBeNull();
  });
});

describe('suppression proof delete phase', () => {
  it('deletes a live proof account, then reads it as already deleted on a second run', async () => {
    const addr = address('delete-live');
    const setup = await capture(() => proof.runSuppressionSetup({ address: addr }));
    expect(setup.code).toBe(0);
    const memberId = accountsFor(addr)[0]!.id;

    const first = await capture(() => proof.runSuppressionDelete({ address: addr }));
    // A run stopped between setup and check would otherwise leave the synthetic
    // member live, with nothing else that deletes it.
    expect(first.code).toBe(0);
    expect(first.gates).toEqual([`GATE: SUPPRESSION-DELETE PASS: account ${memberId} deleted`]);
    expect(accountsFor(addr)[0]!.deleted_at).not.toBeNull();

    const again = await capture(() => proof.runSuppressionDelete({ address: addr }));
    // The cleanup runs after a check that may already have deleted the account;
    // failing then would turn a clean run red.
    expect(again.code).toBe(0);
    expect(again.gates).toEqual([`GATE: SUPPRESSION-DELETE PASS: account ${memberId} already deleted`]);
    expect([...first.gates, ...again.gates].some((l) => l.includes('@'))).toBe(false);
  });

  it('passes with nothing to delete when no account holds the address', async () => {
    const addr = address('delete-nothing');
    const r = await capture(() => proof.runSuppressionDelete({ address: addr }));
    // A setup that created nothing must not leave the run failing on its cleanup.
    expect(r.code).toBe(0);
    expect(r.gates).toEqual(['GATE: SUPPRESSION-DELETE PASS: nothing to delete, no account holds this address']);
    expect(accountsFor(addr)).toEqual([]);
  });

  it('fails, naming the account, when the deletion service refuses', async () => {
    // An administrator's account is refused by the deletion service.
    const addr = address('delete-refused');
    const memberId = insertMember(db, { slug: 'proof_delete_refused', login_email: addr, is_admin: 1 });
    const r = await capture(() => proof.runSuppressionDelete({ address: addr }));
    // A refused cleanup reported as done would leave the member live unnoticed.
    expect(r.code).toBe(1);
    expect(r.gates).toEqual([
      `GATE: SUPPRESSION-DELETE FAIL: deleting account ${memberId} failed (administrator); delete it from the admin member screen`,
    ]);
    expect(accountsFor(addr)[0]!.deleted_at).toBeNull();
  });

  it('refuses an address that is not a labelled bounce-simulator address, deleting nothing', async () => {
    const addr = 'proof-bystander@example.com';
    insertMember(db, { slug: 'proof_bystander', login_email: addr });
    const r = await capture(() => proof.runSuppressionDelete({ address: addr }));
    // The cleanup must never reach an account that is not the proof's own.
    expect(r.code).toBe(2);
    expect(accountsFor(addr)[0]!.deleted_at).toBeNull();
  });
});

describe('suppression proof refusals', () => {
  it('refuses an address that is not a labelled bounce-simulator address, creating nothing', async () => {
    const refused = [
      'someone@example.com',
      'bounce@simulator.amazonses.com',
      'bounce+suppression-proof-ab@simulator.amazonses.com',
      'bounce+suppression-proof-UPPER-case@simulator.amazonses.com',
      'bounce+suppression-proof-good-label@simulator.amazonses.com.example.com',
    ];
    for (const addr of refused) {
      const setup = await capture(() => proof.runSuppressionSetup({ address: addr }));
      const check = await capture(() => proof.runSuppressionCheck({ address: addr, timeoutSeconds: 0.2, pollMs: 10 }));
      // An address that reaches a person would have the proof mail them and
      // register an account in their name.
      expect([setup.code, check.code], addr).toEqual([2, 2]);
      expect(accountsFor(addr.toLowerCase()), addr).toEqual([]);
    }
  });

  it('refuses an address an account already holds, active or deleted, creating no second account', async () => {
    const active = address('already-held');
    insertMember(db, { slug: 'proof_holder', login_email: active });
    const setup = await capture(() => proof.runSuppressionSetup({ address: active }));
    // Reusing a held address would prove against someone else's account.
    expect(setup.code).toBe(1);
    expect(setup.gates).toEqual(['GATE: SUPPRESSION-SETUP FAIL: an account already holds this address; run again with a fresh label']);
    expect(accountsFor(active)).toHaveLength(1);

    // A deleted account keeps its address through the grace period.
    const deleted = address('deleted-holder');
    insertMember(db, { slug: 'proof_deleted_holder', login_email: deleted, deleted_at: new Date().toISOString() });
    expect((await capture(() => proof.runSuppressionSetup({ address: deleted }))).code).toBe(1);
    expect(accountsFor(deleted)).toHaveLength(1);
  });

  it('check refuses an address no account holds', async () => {
    const check = await capture(() => proof.runSuppressionCheck({ address: address('never-set-up'), timeoutSeconds: 0.2, pollMs: 10 }));
    // Without setup there is nothing to prove; a pass here would be vacuous.
    expect(check.code).toBe(1);
    expect(check.gates).toEqual(['GATE: SUPPRESSION-PROOF FAIL: no account holds this address; run setup first']);
  });
});

// Last in the file: archiving every member list changes what later cases see.
describe('suppression proof with no list a member can join', () => {
  it('setup fails before creating any account', async () => {
    const offered = (db.prepare(
      `SELECT slug FROM mailing_lists
       WHERE status = 'active' AND is_member_manageable = 1 AND recipient_source = 'subscription'`,
    ).all() as { slug: string }[]).map((r) => r.slug);
    // The seeded list is among them, so the archive below is not vacuous.
    expect(offered).toContain(seededList);
    for (const slug of offered) {
      expect(mailingListService.archiveList(slug, adminId).status, slug).toBe('archived');
    }
    const addr = address('no-lists');
    const setup = await capture(() => proof.runSuppressionSetup({ address: addr }));
    // With no subscription to move, a pass would prove the subscription write
    // over an empty set.
    expect(setup.code).toBe(1);
    expect(setup.gates).toEqual(['GATE: SUPPRESSION-SETUP FAIL: no mailing list is offered to members, so there is no subscription to prove']);
    expect(accountsFor(addr)).toEqual([]);
  });
});
