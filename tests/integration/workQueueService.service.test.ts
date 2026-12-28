/**
 * The admin work-queue service: enqueue routing, claim, and the two scheduled
 * notification passes.
 *
 * Enqueue routes by kind: a routine task type inserts the work_queue_items row
 * and sends NO per-event email; admins read it on the dashboard and the digest.
 * A Team Alert also emails the admin list on enqueue, and is left out of both
 * the digest and the stale escalation because it has already broadcast. An
 * administrator claims an item to signal they are handling it, which drops the
 * item from every other administrator's digest. An item left open and
 * unclaimed past the stale threshold escalates once, listed in at most one
 * email a day to all admins with every other item that went stale alongside
 * it. Every notification names the task type and links to the item, and
 * names no entity and no member.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMailingListSubscription,
  insertMember,
  insertMemberMessage,
  insertSystemConfig,
  insertWorkQueueItem,
} from '../fixtures/factories';
import { DAY_MS, isoDaysAgo } from '../fixtures/clock';
import { expectLoggedError } from '../setup-env';
import { WORK_QUEUE_TASK_TYPES, WORK_QUEUE_TOPICS } from '../../src/services/workQueueTaskTypes';

/** The address a notification links an item by. */
function itemLink(id: string): string {
  return `/admin/work-queue/${id}`;
}

const { dbPath } = setTestEnv('4012');

const ADMIN_A = 'wq_admin_a';
const ADMIN_B = 'wq_admin_b';
const ENTITY_MEMBER_ID = 'wq_entity_member';

let testDb: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/workQueueService').workQueueService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ops: typeof import('../../src/services/operationsPlatformService').operationsPlatformService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let runRegistryJobNow: typeof import('../../src/testkit/runRegistryJob').runRegistryJobNow;

function subscribeToAdminAlerts(subId: string, memberId: string): void {
  insertMailingListSubscription(testDb, {
    id: subId,
    list_slug: 'admin-alerts',
    member_id: memberId,
    status: 'subscribed',
  });
}

function enqueueRoutine(entityId: string): string {
  return svc.enqueue({
    actorId: entityId, taskType: 'member_contact_request',
    entityType: 'member', entityId, reasonText: 'Other: ping', detailText: 'ping',
  }).id;
}

function escalationBodiesFor(memberId: string): string[] {
  return (testDb.prepare(
    `SELECT body_text FROM outbox_emails WHERE template_key = 'admin_queue_stale_escalation' AND recipient_member_id = ?`,
  ).all(memberId) as { body_text: string }[]).map((r) => r.body_text);
}

function digestBodyFor(memberId: string): string | undefined {
  const row = testDb.prepare(
    `SELECT body_text FROM outbox_emails WHERE template_key = 'admin_queue_digest' AND recipient_member_id = ?`,
  ).get(memberId) as { body_text: string } | undefined;
  return row?.body_text;
}

beforeAll(async () => {
  testDb = createTestDb(dbPath);
  insertMember(testDb, { id: ADMIN_A, slug: 'wq_admin_a', display_name: 'Admin A', login_email: 'wq-a@example.com', is_admin: 1 });
  insertMember(testDb, { id: ADMIN_B, slug: 'wq_admin_b', display_name: 'Admin B', login_email: 'wq-b@example.com', is_admin: 1 });
  insertMember(testDb, { id: ENTITY_MEMBER_ID, slug: 'wq_entity_member', login_email: 'wq-entity@example.com' });
  subscribeToAdminAlerts('wq_mls_a', ADMIN_A);
  subscribeToAdminAlerts('wq_mls_b', ADMIN_B);

  await importApp();
  svc = (await import('../../src/services/workQueueService')).workQueueService;
  ops = (await import('../../src/services/operationsPlatformService')).operationsPlatformService;
  runRegistryJobNow = (await import('../../src/testkit/runRegistryJob')).runRegistryJobNow;
});

afterAll(() => {
  testDb.close();
  cleanupTestDb(dbPath);
});

beforeEach(() => {
  // Each test seeds its own items and inspects its own outbox; clearing keeps
  // them isolated and resets the digest/escalation idempotency keys.
  testDb.prepare('DELETE FROM outbox_emails').run();
  // A question hangs off the item that raised it by a required foreign key, so
  // the messages go first or the items cannot be cleared at all.
  testDb.prepare('DELETE FROM member_messages').run();
  testDb.prepare('DELETE FROM work_queue_items').run();
  testDb.prepare("DELETE FROM system_job_runs WHERE job_name = 'SYS_Admin_Queue_Digest'").run();
});

describe('workQueueService.enqueue', () => {
  it('inserts the work item and sends no per-event email for a routine task type', () => {
    const id = enqueueRoutine(ENTITY_MEMBER_ID);
    const row = testDb
      .prepare(`SELECT task_type, entity_type, entity_id, status, claimed_by_member_id FROM work_queue_items WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    expect(row).toBeDefined();
    expect(row!.task_type).toBe('member_contact_request');
    expect(row!.status).toBe('open');
    expect(row!.claimed_by_member_id).toBeNull();
    // Routine items are read on the dashboard and the digest, not emailed per event.
    const alertCount = testDb
      .prepare(`SELECT COUNT(*) AS n FROM outbox_emails WHERE mailing_list_id = 'admin-alerts'`)
      .get() as { n: number };
    expect(alertCount.n).toBe(0);
  });

  it('refuses a task type that has no declaration, and writes no row', () => {
    // A type nobody declared has no label, no evidence and no action, so its
    // card would reach an administrator with nothing on it to press. Refusing
    // the insert is what keeps that state from existing at all.
    expect(() => svc.enqueue({
      actorId: 'system', taskType: 'undeclared_task_type',
      entityType: 'member', entityId: ENTITY_MEMBER_ID,
      reasonText: 'no descriptor', detailText: null,
    })).toThrow(/undeclared_task_type/);

    const count = testDb
      .prepare(`SELECT COUNT(*) AS n FROM work_queue_items WHERE task_type = 'undeclared_task_type'`)
      .get() as { n: number };
    expect(count.n).toBe(0);
  });
});

describe('workQueueService.claim', () => {
  it('claims an open unclaimed item and is a no-op on a second claim', () => {
    const id = enqueueRoutine(ENTITY_MEMBER_ID);

    const first = svc.claim({ queueItemId: id, adminMemberId: ADMIN_A });
    expect(first.status).toBe('claimed');
    const row = testDb.prepare(`SELECT claimed_by_member_id, claimed_at FROM work_queue_items WHERE id = ?`).get(id) as Record<string, unknown>;
    expect(row.claimed_by_member_id).toBe(ADMIN_A);
    expect(row.claimed_at).not.toBeNull();

    // A second admin cannot steal an already-claimed item.
    const second = svc.claim({ queueItemId: id, adminMemberId: ADMIN_B });
    expect(second.status).toBe('already_claimed_or_closed');
    const after = testDb.prepare(`SELECT claimed_by_member_id FROM work_queue_items WHERE id = ?`).get(id) as Record<string, unknown>;
    expect(after.claimed_by_member_id).toBe(ADMIN_A);
  });
});

describe('workQueueService.sendAdminQueueDigests', () => {
  it("emails each admin the open routine items, excluding items another admin has claimed", () => {
    const item1 = enqueueRoutine(ENTITY_MEMBER_ID);
    const item2 = enqueueRoutine(ADMIN_B); // any entity id; second open item
    svc.claim({ queueItemId: item1, adminMemberId: ADMIN_A });

    const result = svc.sendAdminQueueDigests();
    expect(result.openRoutineItems).toBe(2);
    expect(result.sent).toBe(2);

    // Admin A claimed item1, so A's digest carries both items.
    const aBody = digestBodyFor(ADMIN_A);
    expect(aBody).toContain(itemLink(item1));
    expect(aBody).toContain(itemLink(item2));
    // Admin B's digest drops item1 (claimed by A) and keeps the unclaimed item2.
    const bBody = digestBodyFor(ADMIN_B);
    expect(bBody).not.toContain(itemLink(item1));
    expect(bBody).toContain(itemLink(item2));
  });

  // Defect caught: a digest line prints a raw task code or the entity id, or
  // names the member, so an administrator learns nothing they can act on from
  // the email and member data leaves the admin gate; or the kinds run together
  // so a person waiting is buried among housekeeping.
  it('lists each item under its kind by label, area and age, linking to it and naming no member', () => {
    const housekeeping = insertWorkQueueItem(testDb, {
      task_type: 'reconciliation_discrepancy', entity_type: 'reconciliation_issue', entity_id: 'ri-digest',
      opened_at: isoDaysAgo(6),
    });
    const waiting = insertWorkQueueItem(testDb, {
      task_type: 'member_contact_request', entity_type: 'member', entity_id: ENTITY_MEMBER_ID,
      created_by: ENTITY_MEMBER_ID, opened_at: isoDaysAgo(1.5),
    });

    svc.sendAdminQueueDigests();
    const body = digestBodyFor(ADMIN_A)!;

    const contact = WORK_QUEUE_TASK_TYPES['member_contact_request']!;
    const recon = WORK_QUEUE_TASK_TYPES['reconciliation_discrepancy']!;
    const areaOf = (t: typeof contact) => (t.routeTopic ? WORK_QUEUE_TOPICS[t.routeTopic].label : 'Shared');
    expect(body).toContain(`${contact.label} (${areaOf(contact)}), waiting 1 day: `);
    expect(body).toContain(`${recon.label} (${areaOf(recon)}), waiting 6 days: `);
    expect(body).toContain(itemLink(waiting));
    expect(body).toContain(itemLink(housekeeping));
    // ordering-is-the-contract: Someone Is Waiting is listed before Housekeeping,
    // though its item is the younger one.
    expect(body.indexOf('Someone Is Waiting:')).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('Someone Is Waiting:')).toBeLessThan(body.indexOf('Housekeeping:'));
    for (const absent of ['member_contact_request', 'reconciliation_discrepancy', ENTITY_MEMBER_ID, 'ri-digest', 'wq-entity@example.com', 'Team Alert:']) {
      expect(body, `${absent} must not be in the digest`).not.toContain(absent);
    }
  });

  // Defect caught: a member's held announcement never reaches an
  // administrator's digest, so it waits unseen, or is filed under the wrong kind.
  it('lists a held announcement under Someone Is Waiting', () => {
    const held = insertWorkQueueItem(testDb, {
      task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: 'mann-digest',
      created_by: ENTITY_MEMBER_ID, opened_at: isoDaysAgo(2.5),
    });
    svc.sendAdminQueueDigests();
    const body = digestBodyFor(ADMIN_A)!;
    const review = WORK_QUEUE_TASK_TYPES['announcement_review']!;
    const line = `${review.label} (${WORK_QUEUE_TOPICS.moderation.label}), waiting 2 days: `;
    expect(body).toContain(line);
    expect(body).toContain(itemLink(held));
    // ordering-is-the-contract: the line sits in the Someone Is Waiting group.
    const groupStart = body.indexOf('Someone Is Waiting:');
    expect(groupStart).toBeGreaterThanOrEqual(0);
    expect(body.indexOf(line)).toBeGreaterThan(groupStart);
    const next = body.indexOf('Housekeeping:');
    if (next >= 0) expect(body.indexOf(line)).toBeLessThan(next);
    expect(body).not.toContain('mann-digest');
  });

  it('sends nothing when there are no open routine items', () => {
    const result = svc.sendAdminQueueDigests();
    expect(result).toEqual({ admins: 0, sent: 0, openRoutineItems: 0, topicDigests: {} });
    expect(digestBodyFor(ADMIN_A)).toBeUndefined();
  });
});

describe('workQueueService.escalateStaleQueueItems', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('escalates an open unclaimed item once past the stale threshold, and never twice', () => {
    const id = enqueueRoutine(ENTITY_MEMBER_ID);
    // Age the item beyond the default three-day threshold.
    testDb.prepare(`UPDATE work_queue_items SET opened_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(id);

    const first = svc.escalateStaleQueueItems();
    expect(first.escalated).toBe(1);
    const escBody = escalationBodiesFor(ADMIN_A)[0];
    // The escalation names the task and its kind and links to the item, never
    // the member it concerns.
    expect(escBody).toContain(WORK_QUEUE_TASK_TYPES['member_contact_request']!.label);
    expect(escBody).toContain('Someone Is Waiting');
    expect(escBody).toContain(itemLink(id));
    expect(escBody).not.toContain(ENTITY_MEMBER_ID);

    // A second pass finds the same still-open item, but it is marked escalated,
    // so nothing new is escalated.
    const second = svc.escalateStaleQueueItems();
    expect(second.escalated).toBe(0);
    expect(escalationBodiesFor(ADMIN_A)).toHaveLength(1);
  });

  it('lists every item that went stale together in one email per administrator, not one email per item', () => {
    // A batch of items crossing the threshold on the same day once sent one
    // email per item, which buried the alert list in identical mail.
    const ids = [enqueueRoutine(ENTITY_MEMBER_ID), enqueueRoutine(ENTITY_MEMBER_ID), enqueueRoutine(ENTITY_MEMBER_ID)];
    for (const id of ids) {
      testDb.prepare(`UPDATE work_queue_items SET opened_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
    }

    expect(svc.escalateStaleQueueItems().escalated).toBe(3);
    for (const admin of [ADMIN_A, ADMIN_B]) {
      const bodies = escalationBodiesFor(admin);
      expect(bodies, `escalation emails to ${admin}`).toHaveLength(1);
      for (const id of ids) expect(bodies[0], `item ${id} in ${admin}'s email`).toContain(itemLink(id));
    }
    const marked = testDb.prepare(
      `SELECT COUNT(*) AS n FROM work_queue_items WHERE escalated_at IS NOT NULL`,
    ).get() as { n: number };
    expect(marked.n).toBe(3);
  });

  it('sends at most one escalation email a day, and lists a later same-day item the next day', () => {
    // A second pass on the same day (a manual run, a restart catch-up) must not
    // send a second email; the item it finds waits for the next day's email
    // rather than being marked escalated without anyone being told.
    const today = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(today);
    const first = enqueueRoutine(ENTITY_MEMBER_ID);
    testDb.prepare(`UPDATE work_queue_items SET opened_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(first);
    expect(svc.escalateStaleQueueItems().escalated).toBe(1);

    const late = enqueueRoutine(ENTITY_MEMBER_ID);
    testDb.prepare(`UPDATE work_queue_items SET opened_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(late);
    expect(svc.escalateStaleQueueItems().escalated).toBe(0);
    expect(escalationBodiesFor(ADMIN_A)).toHaveLength(1);
    const lateRow = testDb.prepare(`SELECT escalated_at FROM work_queue_items WHERE id = ?`).get(late) as { escalated_at: string | null };
    expect(lateRow.escalated_at).toBeNull();

    vi.setSystemTime(today + DAY_MS);
    expect(svc.escalateStaleQueueItems().escalated).toBe(1);
    const bodies = escalationBodiesFor(ADMIN_A);
    expect(bodies).toHaveLength(2);
    const nextDay = bodies.find((b) => b.includes(itemLink(late)));
    expect(nextDay).toBeDefined();
    // The item already escalated yesterday is not repeated in today's email.
    expect(nextDay).not.toContain(itemLink(first));
  });

  it('never escalates an item a second time after a claim on it goes stale', () => {
    // A forgotten claim lets an item back into the digests, but the one-time
    // escalation already told every administrator; a repeat is the noise the
    // single escalation exists to avoid.
    const today = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(today);
    const id = enqueueRoutine(ENTITY_MEMBER_ID);
    testDb.prepare(`UPDATE work_queue_items SET opened_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
    expect(svc.escalateStaleQueueItems().escalated).toBe(1);

    testDb.prepare(
      `UPDATE work_queue_items SET claimed_by_member_id = ?, claimed_at = '2020-01-02T00:00:00.000Z' WHERE id = ?`,
    ).run(ADMIN_A, id);
    vi.setSystemTime(today + DAY_MS);
    expect(svc.escalateStaleQueueItems().escalated).toBe(0);
    expect(escalationBodiesFor(ADMIN_A)).toHaveLength(1);
  });

  it('does not escalate a claimed item', () => {
    const id = enqueueRoutine(ENTITY_MEMBER_ID);
    testDb.prepare(`UPDATE work_queue_items SET opened_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
    svc.claim({ queueItemId: id, adminMemberId: ADMIN_A });

    const result = svc.escalateStaleQueueItems();
    expect(result.escalated).toBe(0);
  });

  it('does not escalate an item that is waiting on the member it asked', () => {
    // An item blocked on someone outside the administrator team is not being
    // neglected. Escalating it alerts the whole team about work none of them can
    // advance, while the card on screen says it is waiting on the member.
    const id = enqueueRoutine(ENTITY_MEMBER_ID);
    testDb.prepare(`UPDATE work_queue_items SET opened_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
    insertMemberMessage(testDb, {
      id: 'mmsg-stale-wait',
      recipient_member_id: ENTITY_MEMBER_ID,
      sender_admin_member_id: ADMIN_A,
      work_queue_item_id: id,
      subject: 'Waiting on you',
      body_text: 'Could you confirm something for us?',
      expected_answer_kind: 'acknowledge',
    });

    expect(svc.escalateStaleQueueItems().escalated).toBe(0);

    // Once the member answers, the matter is the team's again and escalates.
    testDb.prepare(`
      UPDATE member_messages
      SET status = 'answered', outcome = 'acknowledged', answered_at = '2020-01-03T00:00:00.000Z'
      WHERE id = 'mmsg-stale-wait'
    `).run();
    expect(svc.escalateStaleQueueItems().escalated).toBe(1);
  });
});

describe('operationsPlatformService.runAdminQueueDigest', () => {
  it('mails the open routine items to the administrators', async () => {
    enqueueRoutine(ENTITY_MEMBER_ID);
    const first = await ops.runAdminQueueDigest();
    expect(first.sent).toBeGreaterThan(0);
  });
});

describe('area digests in the digest pass', () => {
  const FINANCE_ADDRESS = 'queue-finance@footbag.org';
  const AREA_KEY = /^admin-queue-topic-digest:\d{4}-\d{2}-\d{2}:finance$/;

  // The configuration store is append-only, so each setting supersedes the last
  // by a strictly later start time; a tie would leave two current rows.
  let settingSeq = 0;
  function switchArea(topic: string, value: '0' | '1'): void {
    settingSeq += 1;
    const at = new Date(Date.UTC(2001, 0, 1) + settingSeq * 1000).toISOString();
    insertSystemConfig(testDb, {
      config_key: `work_queue_topic_route_${topic}`, value_json: value, created_at: at, effective_start_at: at,
    });
  }

  /** One item in each position the area digest must tell apart, by name. */
  function seedAreaItems(): Record<string, string> {
    const finOpen = insertWorkQueueItem(testDb, {
      task_type: 'reconciliation_discrepancy', entity_id: 'fin-open',
    });
    const claimedByB = insertWorkQueueItem(testDb, {
      task_type: 'membership_overcharge_review', entity_id: 'fin-claimed',
    });
    svc.claim({ queueItemId: claimedByB, adminMemberId: ADMIN_B });
    const lapsed = insertWorkQueueItem(testDb, {
      task_type: 'payout_failed', entity_id: 'fin-lapsed-claim',
    });
    svc.claim({ queueItemId: lapsed, adminMemberId: ADMIN_B });
    // No action can produce a claim already in the past, so it is aged here.
    testDb.prepare(`UPDATE work_queue_items SET claimed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(lapsed);
    const finParked = insertWorkQueueItem(testDb, {
      task_type: 'partial_refund_review', entity_id: 'fin-parked',
      parked_at: '2026-01-01T00:00:00.000Z', parked_by_member_id: ADMIN_A, park_reason: 'Waiting on the bank.',
    });
    const memOpen = insertWorkQueueItem(testDb, {
      task_type: 'member_contact_request', entity_id: 'mem-open',
    });
    const sharedOpen = insertWorkQueueItem(testDb, {
      task_type: 'media_flag_review', entity_type: 'media_item', entity_id: 'shared-open',
    });
    return {
      'fin-open': finOpen, 'fin-claimed': claimedByB, 'fin-lapsed-claim': lapsed,
      'fin-parked': finParked, 'mem-open': memOpen, 'shared-open': sharedOpen,
    };
  }

  function outboxRows(): Array<{ template_key: string; recipient_email: string; recipient_member_id: string | null; idempotency_key: string }> {
    return testDb.prepare(
      `SELECT template_key, recipient_email, recipient_member_id, idempotency_key FROM outbox_emails
        ORDER BY recipient_email`,
    ).all() as Array<{ template_key: string; recipient_email: string; recipient_member_id: string | null; idempotency_key: string }>;
  }

  function allAreasOff(): void {
    for (const topic of ['finance', 'membership', 'platform', 'sanctioning', 'freestyle', 'moderation']) switchArea(topic, '0');
  }

  // Defect caught: an area address is mailed although no administrator turned
  // its switch on, so on a fresh database a group that does not exist yet
  // bounces the first digest. Runs first in this block, before any switch row.
  it('with no switch ever set, sends exactly the per-administrator digests and nothing to an area address', () => {
    const switchRows = testDb.prepare(
      `SELECT COUNT(*) AS n FROM system_config WHERE config_key LIKE 'work_queue_topic_route_%'`,
    ).get() as { n: number };
    expect(switchRows.n, 'no area switch has been set yet').toBe(0);
    seedAreaItems();

    const result = svc.sendAdminQueueDigests();

    expect(result.topicDigests).toEqual({});
    const rows = outboxRows();
    // ordering-is-the-contract: rows are sorted by recipient address in the query.
    expect(rows.map((r) => [r.template_key, r.recipient_email, r.idempotency_key.replace(/:\d{4}-\d{2}-\d{2}:/, ':<date>:')])).toEqual([
      ['admin_queue_digest', 'wq-a@example.com', `admin-queue-digest:<date>:${ADMIN_A}`],
      ['admin_queue_digest', 'wq-b@example.com', `admin-queue-digest:<date>:${ADMIN_B}`],
    ]);
  });

  // Defect caught: a digest that cannot be queued leaves only a warning, so the
  // error alarm never fires and an administrator quietly stops hearing; or one
  // failure costs everyone after it their digest.
  it('reports each digest that cannot be queued as an error and still sends the rest', async () => {
    allAreasOff();
    seedAreaItems();
    switchArea('finance', '1');
    switchArea('membership', '1');
    const { emailService } = await import('../../src/services/emailService');
    const { logger } = await import('../../src/config/logger');
    expectLoggedError('admin_queue_digest enqueue failed');
    expectLoggedError('admin_queue_topic_digest enqueue failed');
    const realSend = emailService.send.bind(emailService);
    const spy = vi.spyOn(emailService, 'send').mockImplementation((input) => {
      if (input.recipientMemberId === ADMIN_A || input.recipientEmail === FINANCE_ADDRESS) {
        throw new Error('outbox unavailable');
      }
      return realSend(input);
    });
    const errors = vi.mocked(logger.error).mock;
    const before = errors.calls.length;
    try {
      const result = svc.sendAdminQueueDigests();
      expect(result.sent).toBe(1);
      expect(result.topicDigests).toEqual({ membership: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(errors.calls.slice(before).map((c) => c[1])).toEqual([
      { memberId: ADMIN_A, err: 'outbox unavailable' },
      { topic: 'finance', err: 'outbox unavailable' },
    ]);
    expect(outboxRows().map((r) => r.recipient_email)).toEqual(['queue-membership@footbag.org', 'wq-b@example.com']);
  });

  // Defect caught: the area digest lists another area's items, a shared item, a
  // parked item or one a colleague is actively handling, so the group chases
  // work that is not theirs or not waiting.
  it("sends one digest to each switched-on area's address listing only its unclaimed, unparked items", () => {
    allAreasOff();
    const ids = seedAreaItems();
    switchArea('finance', '1');
    switchArea('membership', '1');
    // An area that is on with nothing to list gets no digest.
    switchArea('platform', '1');

    const result = svc.sendAdminQueueDigests();

    expect(result.topicDigests).toEqual({ finance: 2, membership: 1 });
    const areaRows = testDb.prepare(
      `SELECT template_key, recipient_email, recipient_member_id, idempotency_key, body_text
         FROM outbox_emails WHERE recipient_email LIKE 'queue-%'`,
    ).all() as Array<{ template_key: string; recipient_email: string; recipient_member_id: string | null; idempotency_key: string; body_text: string }>;
    expect(areaRows.map((r) => r.recipient_email).sort()).toEqual([FINANCE_ADDRESS, 'queue-membership@footbag.org']);
    const membership = areaRows.find((r) => r.recipient_email === 'queue-membership@footbag.org')!;
    expect(membership.body_text).toContain(itemLink(ids['mem-open']!));
    expect(membership.body_text).not.toContain(itemLink(ids['fin-open']!));
    const row = areaRows.find((r) => r.recipient_email === FINANCE_ADDRESS)!;
    expect(row.template_key).toBe('admin_queue_topic_digest');
    expect(row.recipient_email).toBe(FINANCE_ADDRESS);
    expect(row.recipient_member_id).toBeNull();
    expect(row.idempotency_key).toMatch(AREA_KEY);
    expect(row.body_text).toContain(itemLink(ids['fin-open']!));
    // A claim that has lapsed is nobody's live claim, so the item is listed.
    expect(row.body_text).toContain(itemLink(ids['fin-lapsed-claim']!));
    for (const absent of ['fin-claimed', 'fin-parked', 'mem-open', 'shared-open']) {
      expect(row.body_text, `${absent} must not be in the finance digest`).not.toContain(itemLink(ids[absent]!));
    }
    // The per-administrator digests still go out, carrying only the item no
    // switched-on area takes.
    const adminBodies = testDb.prepare(
      `SELECT body_text FROM outbox_emails WHERE template_key = 'admin_queue_digest'`,
    ).all() as Array<{ body_text: string }>;
    expect(adminBodies).toHaveLength(2);
    for (const { body_text } of adminBodies) {
      expect(body_text).toContain(itemLink(ids['shared-open']!));
      for (const routed of ['fin-open', 'fin-lapsed-claim', 'mem-open']) {
        expect(body_text, `${routed} must reach only its area's group`).not.toContain(itemLink(ids[routed]!));
      }
    }
  });

  // Defect caught: an item in a switched-on area reaches its group and every
  // administrator's own digest too, so each administrator in the group reads it
  // twice; or an item whose area is off drops out of every email.
  it('emails each item once: an area switched on takes its items out of the per-administrator digests, an area off leaves them in', () => {
    allAreasOff();
    const ids = seedAreaItems();
    switchArea('finance', '1');

    svc.sendAdminQueueDigests();

    const bodiesTo = (template: string) => (testDb.prepare(
      `SELECT body_text FROM outbox_emails WHERE template_key = ?`,
    ).all(template) as Array<{ body_text: string }>).map((r) => r.body_text);
    const adminBodies = bodiesTo('admin_queue_digest');
    const [financeBody] = bodiesTo('admin_queue_topic_digest');
    expect(adminBodies).toHaveLength(2);
    expect(financeBody).toContain(itemLink(ids['fin-open']!));
    for (const body of adminBodies) {
      expect(body, 'fin-open goes to the finance group only').not.toContain(itemLink(ids['fin-open']!));
      // Membership is off, so its item stays with the administrators.
      expect(body, 'mem-open stays in the administrators\' digests').toContain(itemLink(ids['mem-open']!));
      expect(body).toContain(itemLink(ids['shared-open']!));
    }

    // Switched off again, the area's items return to the administrators.
    testDb.prepare(`DELETE FROM outbox_emails`).run();
    switchArea('finance', '0');
    svc.sendAdminQueueDigests();
    for (const body of bodiesTo('admin_queue_digest')) {
      expect(body, 'fin-open is back with the administrators').toContain(itemLink(ids['fin-open']!));
    }
    expect(bodiesTo('admin_queue_topic_digest')).toHaveLength(0);
  });

  // Defect caught: a second pass on the same day mails the group again.
  it('sends an area at most one digest a day', () => {
    allAreasOff();
    seedAreaItems();
    switchArea('finance', '1');

    svc.sendAdminQueueDigests();
    svc.sendAdminQueueDigests();

    const n = (testDb.prepare(
      `SELECT COUNT(*) AS n FROM outbox_emails WHERE template_key = 'admin_queue_topic_digest'`,
    ).get() as { n: number }).n;
    expect(n).toBe(1);
  });

  // Defect caught: the scheduled run sends the area digest but the job-run row
  // records nothing of it, so an operator cannot see that a group was mailed.
  it('records the area digests in the job-run row when run through the job registry', async () => {
    allAreasOff();
    insertWorkQueueItem(testDb, {
      task_type: 'reconciliation_discrepancy', entity_id: 'fin-scheduled',
    });
    switchArea('finance', '1');

    const outcome = await runRegistryJobNow('SYS_Admin_Queue_Digest');

    expect(outcome.status).toBe('ran');
    const run = testDb.prepare(
      `SELECT status, details_json FROM system_job_runs WHERE job_name = 'SYS_Admin_Queue_Digest'`,
    ).get() as { status: string; details_json: string };
    expect(run.status).toBe('succeeded');
    expect(JSON.parse(run.details_json).topicDigests).toEqual({ finance: 1 });
    const sent = testDb.prepare(
      `SELECT COUNT(*) AS n FROM outbox_emails WHERE template_key = 'admin_queue_topic_digest' AND recipient_email = ?`,
    ).get(FINANCE_ADDRESS) as { n: number };
    expect(sent.n).toBe(1);
  });
});
