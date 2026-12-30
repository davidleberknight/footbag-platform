/**
 * The outcome mail to each member who reported a media item, sent when an
 * administrator decides the item on the takedown queue or clears the last
 * report open on it.
 *
 * A reporter is told the outcome, removed or left up, and nothing else: the
 * administrator's reason is addressed to the uploader. Clearing one report
 * while others are open tells nobody then, and that reporter is told with the
 * others when the case ends. A case runs from the report that put the item on
 * the queue to the decision, or to the clearing of its last open report, so a
 * reporter from an earlier case hears nothing of a later one. An
 * administrator who reported the item and then decided it is not mailed about
 * their own decision. A decision repeated on an item already settled tells
 * nobody a second time.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp, seedEmailTemplates } from '../fixtures/testDb';
import {
  insertMember,
  completeOnboarding,
  insertMediaItem,
  insertMediaFlag,
  insertMemberTierGrant,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4176');

let createApp: Awaited<ReturnType<typeof importApp>>;

const TEMPLATE = 'media_report_outcome_reporter';

const ADMIN_ID = 'ro_admin';
const UPLOADER_ID = 'ro_uploader';
const REPORTER_A = 'ro_reporter_a';
const REPORTER_B = 'ro_reporter_b';
// Reported the item in an earlier case, and that report was cleared then.
const CLEARED_REPORTER = 'ro_reporter_cleared';

const ITEM_REMOVED = 'media_ro_removed';
const ITEM_KEPT = 'media_ro_kept';

const REMOVE_REASON = 'Zqx removal reason written to the uploader only';
const KEEP_REASON = 'Zqx keep reason written to the uploader only';

const admin = () =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;

function outcomeMail(mediaReporter: string): Array<{ body_text: string; idempotency_key: string }> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return db.prepare(
      'SELECT body_text, idempotency_key FROM outbox_emails'
      + ' WHERE template_key = ? AND recipient_member_id = ?',
    ).all(TEMPLATE, mediaReporter) as Array<{ body_text: string; idempotency_key: string }>;
  } finally {
    db.close();
  }
}

function decisionAuditId(mediaId: string, actionType: string): string[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return (db.prepare(
      "SELECT id FROM audit_entries WHERE entity_type = 'media_item' AND entity_id = ? AND action_type = ?",
    ).all(mediaId, actionType) as Array<{ id: string }>).map((r) => r.id);
  } finally {
    db.close();
  }
}

function decide(mediaId: string, decision: 'delete' | 'no-action', reason: string) {
  return request(createApp())
    .post(`/admin/media-flags/${mediaId}/${decision}`)
    .set('Cookie', admin())
    .type('form')
    .send({ reason });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedEmailTemplates(db);
  insertMember(db, { id: ADMIN_ID, slug: 'ro_admin', display_name: 'RO Admin', login_email: 'ro-admin@example.com', is_admin: 1 });
  insertMember(db, { id: UPLOADER_ID, slug: 'ro_uploader', display_name: 'RO Uploader', login_email: 'ro-uploader@example.com' });
  insertMember(db, { id: REPORTER_A, slug: 'ro_reporter_a', display_name: 'RO Reporter A', login_email: 'ro-a@example.com' });
  insertMember(db, { id: REPORTER_B, slug: 'ro_reporter_b', display_name: 'RO Reporter B', login_email: 'ro-b@example.com' });
  insertMember(db, { id: CLEARED_REPORTER, slug: 'ro_reporter_c', display_name: 'RO Reporter C', login_email: 'ro-c@example.com' });
  for (const id of [ADMIN_ID, UPLOADER_ID, REPORTER_A, REPORTER_B, CLEARED_REPORTER]) completeOnboarding(db, id);
  for (const id of [REPORTER_A, REPORTER_B]) insertMemberTierGrant(db, { member_id: id, new_tier_status: 'tier1' });

  for (const id of [ITEM_REMOVED, ITEM_KEPT]) {
    insertMediaItem(db, { id, uploader_member_id: UPLOADER_ID, caption: `Caption ${id}`, tags: ['#by_ro_uploader'] });
    insertMediaFlag(db, { media_id: id, reporter_member_id: REPORTER_A, reason_code: 'spam' });
    insertMediaFlag(db, { media_id: id, reporter_member_id: REPORTER_B, reason_code: 'spam' });
    // The deciding administrator reported the item too.
    insertMediaFlag(db, { media_id: id, reporter_member_id: ADMIN_ID, reason_code: 'spam' });
    insertMediaFlag(db, {
      media_id: id, reporter_member_id: CLEARED_REPORTER, reason_code: 'spam',
      status: 'resolved', resolved_at: new Date().toISOString(),
      resolved_by_admin_member_id: ADMIN_ID, resolution_label: 'cleared',
      resolution_reason: 'Not a rule the item breaks.',
    });
  }
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('a Remove decision tells each reporter the item was removed', () => {
  it('mails each member whose report it closed once, keyed on the decision, without the reason', async () => {
    const res = await decide(ITEM_REMOVED, 'delete', REMOVE_REASON);
    expect(res.status).toBe(303);

    const [auditId] = decisionAuditId(ITEM_REMOVED, 'media.deleted');
    expect(auditId).toBeDefined();
    for (const reporter of [REPORTER_A, REPORTER_B]) {
      const mail = outcomeMail(reporter).filter((m) => m.idempotency_key.includes(auditId));
      // A reporter left untold reports the item again, or concludes nobody looked.
      expect(mail, reporter).toHaveLength(1);
      expect(mail[0].idempotency_key).toBe(`${TEMPLATE}:${auditId}:${reporter}`);
      // A reporter told the wrong outcome believes an item is gone that is up.
      expect(mail[0].body_text).toContain('removed it.');
      // The reason is addressed to the uploader; a reporter reading it learns
      // what was said about another member.
      expect(mail[0].body_text).not.toContain(REMOVE_REASON);
    }
  });

  it('does not mail the administrator who reported the item and then decided it', () => {
    expect(outcomeMail(ADMIN_ID)).toHaveLength(0);
  });

  it('does not mail a reporter whose report was cleared in an earlier case', () => {
    expect(outcomeMail(CLEARED_REPORTER)).toHaveLength(0);
  });

  it('tells nobody a second time when the decision is repeated', async () => {
    const before = [REPORTER_A, REPORTER_B].map((r) => outcomeMail(r).length);
    const res = await decide(ITEM_REMOVED, 'delete', REMOVE_REASON);
    expect(res.status).toBe(303);
    expect([REPORTER_A, REPORTER_B].map((r) => outcomeMail(r).length)).toEqual(before);
  });
});

describe('a No Action decision tells each reporter the item stays up', () => {
  it('mails each member whose report it closed once, without the reason', async () => {
    const res = await decide(ITEM_KEPT, 'no-action', KEEP_REASON);
    expect(res.status).toBe(303);

    const [auditId] = decisionAuditId(ITEM_KEPT, 'media.flag_resolved');
    expect(auditId).toBeDefined();
    for (const reporter of [REPORTER_A, REPORTER_B]) {
      const mail = outcomeMail(reporter).filter((m) => m.idempotency_key.includes(auditId));
      expect(mail, reporter).toHaveLength(1);
      expect(mail[0].body_text).toContain('decided to leave it up.');
      expect(mail[0].body_text).not.toContain('removed it.');
      expect(mail[0].body_text).not.toContain(KEEP_REASON);
    }
    expect(outcomeMail(ADMIN_ID)).toHaveLength(0);
    expect(outcomeMail(CLEARED_REPORTER)).toHaveLength(0);
  });

  it('tells nobody a second time when the decision is repeated', async () => {
    const before = [REPORTER_A, REPORTER_B].map((r) => outcomeMail(r).length);
    await decide(ITEM_KEPT, 'no-action', KEEP_REASON);
    expect([REPORTER_A, REPORTER_B].map((r) => outcomeMail(r).length)).toEqual(before);
    expect(decisionAuditId(ITEM_KEPT, 'media.flag_resolved')).toHaveLength(1);
  });
});

describe('a member whose report was cleared while others were open is told with the others', () => {
  const memberCookie = (memberId: string) =>
    `__Host-footbag_session=${createTestSessionJwt({ memberId, role: 'member' })}`;

  /** An item reported through its own page, by each member in turn. */
  async function reported(id: string, reporters: string[]): Promise<void> {
    const db = new BetterSqlite3(dbPath);
    insertMediaItem(db, { id, uploader_member_id: UPLOADER_ID, caption: `Caption ${id}`, tags: ['#by_ro_uploader'] });
    db.close();
    for (const reporter of reporters) await report(id, reporter);
  }
  async function report(id: string, reporter: string): Promise<void> {
    const res = await request(createApp()).post(`/media/item/${id}/flag`)
      .set('Cookie', memberCookie(reporter)).type('form').send({ reason_code: 'spam' });
    expect(res.status).toBe(303);
  }
  async function clear(id: string, reporter: string): Promise<void> {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const flag = db.prepare('SELECT id FROM media_flags WHERE media_id = ? AND reporter_member_id = ?')
      .get(id, reporter) as { id: string };
    db.close();
    const res = await request(createApp()).post(`/admin/media-flags/flags/${flag.id}/clear`)
      .set('Cookie', admin()).type('form').send({});
    expect(res.status).toBe(303);
  }
  /** What each member was mailed since the last call, as the outcome the mail names. */
  function mailedSince(): (reporter: string) => string[] {
    const seen = new Map([REPORTER_A, REPORTER_B, ADMIN_ID].map((r) => [r, new Set(outcomeMail(r).map((m) => m.idempotency_key))]));
    return (reporter) => outcomeMail(reporter)
      .filter((m) => !seen.get(reporter)!.has(m.idempotency_key))
      .map((m) => (m.body_text.includes('removed it.') ? 'removed' : 'left up'));
  }

  // Defect caught: a member whose report was cleared first never learns what
  // became of the item, whichever way it was decided.
  it.each([['delete', 'removed'], ['no-action', 'left up']] as const)(
    'tells both reporters once when the item is then decided by %s',
    async (decision, outcome) => {
      const id = `media_ro_case_${decision}`;
      await reported(id, [REPORTER_A, REPORTER_B]);
      const mailed = mailedSince();
      await clear(id, REPORTER_A);
      expect([mailed(REPORTER_A), mailed(REPORTER_B)]).toEqual([[], []]);
      expect((await decide(id, decision, REMOVE_REASON)).status).toBe(303);
      expect([mailed(REPORTER_A), mailed(REPORTER_B)]).toEqual([[outcome], [outcome]]);
    },
  );

  it('tells both once when the last report is cleared, and neither of a later case it had no part in', async () => {
    const id = 'media_ro_case_cleared';
    await reported(id, [REPORTER_A, REPORTER_B]);
    let mailed = mailedSince();
    await clear(id, REPORTER_A);
    await clear(id, REPORTER_B);
    expect([mailed(REPORTER_A), mailed(REPORTER_B)]).toEqual([['left up'], ['left up']]);

    // A new report opens a new case; the two above have already been answered.
    mailed = mailedSince();
    const res = await request(createApp()).post(`/admin/media-flags/${id}/flag`)
      .set('Cookie', admin()).type('form').send({ reason_code: 'spam' });
    expect(res.status).toBe(303);
    expect((await decide(id, 'delete', REMOVE_REASON)).status).toBe(303);
    expect([mailed(REPORTER_A), mailed(REPORTER_B), mailed(ADMIN_ID)]).toEqual([[], [], []]);
  });

  // Defect caught: a new reporter's case mails the member whose case ended first.
  it('tells only the new reporter when an item is reported again after its case ended', async () => {
    const id = 'media_ro_case_again';
    await reported(id, [REPORTER_A]);
    await clear(id, REPORTER_A);
    const mailed = mailedSince();
    await report(id, REPORTER_B);
    expect((await decide(id, 'no-action', KEEP_REASON)).status).toBe(303);
    expect([mailed(REPORTER_A), mailed(REPORTER_B)]).toEqual([[], ['left up']]);
  });

  // Defect caught: an administrator is mailed about their own decision because
  // they had reported the item and cleared that report first.
  it('does not mail the deciding administrator, whose own report was cleared earlier', async () => {
    const id = 'media_ro_case_admin';
    await reported(id, [REPORTER_A]);
    const res = await request(createApp()).post(`/admin/media-flags/${id}/flag`)
      .set('Cookie', admin()).type('form').send({ reason_code: 'spam' });
    expect(res.status).toBe(303);
    await clear(id, ADMIN_ID);
    const mailed = mailedSince();
    expect((await decide(id, 'delete', REMOVE_REASON)).status).toBe(303);
    expect([mailed(REPORTER_A), mailed(ADMIN_ID)]).toEqual([['removed'], []]);
  });
});

describe('clearing the last open report tells its reporter the item stays up', () => {
  const ITEM_TWO_REPORTS = 'media_ro_clear_two';
  const ITEM_ADMIN_REPORT = 'media_ro_clear_admin';
  const CLEAR_REASON = 'Internal note about this report.';

  const clear = (flagId: string) => request(createApp())
    .post(`/admin/media-flags/flags/${flagId}/clear`)
    .set('Cookie', admin()).type('form').send({ reason: CLEAR_REASON });

  let flagA = '';
  let flagB = '';
  let flagAdmin = '';

  beforeAll(() => {
    const db = new BetterSqlite3(dbPath);
    for (const id of [ITEM_TWO_REPORTS, ITEM_ADMIN_REPORT]) {
      insertMediaItem(db, { id, uploader_member_id: UPLOADER_ID, caption: `Caption ${id}`, tags: ['#by_ro_uploader'] });
    }
    flagA = insertMediaFlag(db, { media_id: ITEM_TWO_REPORTS, reporter_member_id: REPORTER_A, reason_code: 'spam' });
    flagB = insertMediaFlag(db, { media_id: ITEM_TWO_REPORTS, reporter_member_id: REPORTER_B, reason_code: 'spam' });
    flagAdmin = insertMediaFlag(db, { media_id: ITEM_ADMIN_REPORT, reporter_member_id: ADMIN_ID, reason_code: 'spam' });
    db.close();
  });

  // Defect caught: a member gets a receipt for their report and then silence.
  it('mails nobody while another report is open, then the reporter of the last one, once', async () => {
    const counts = () => [REPORTER_A, REPORTER_B, UPLOADER_ID].map((r) => outcomeMail(r).length);
    const [a, b, uploader] = counts();
    expect((await clear(flagA)).status).toBe(303);
    expect(counts()).toEqual([a, b, uploader]);

    const auditBefore = decisionAuditId(ITEM_TWO_REPORTS, 'media.flag_cleared');
    expect((await clear(flagB)).status).toBe(303);
    expect(counts()).toEqual([a, b + 1, uploader]);
    const [auditId] = decisionAuditId(ITEM_TWO_REPORTS, 'media.flag_cleared').filter((id) => !auditBefore.includes(id));
    const mail = outcomeMail(REPORTER_B).filter((m) => m.idempotency_key.includes(auditId));
    expect(mail).toHaveLength(1);
    expect(mail[0].body_text).toContain('decided to leave it up.');
    expect(mail[0].body_text).not.toContain(CLEAR_REASON);

    // Clearing it again settles nothing and tells nobody.
    expect((await clear(flagB)).status).toBe(303);
    expect(counts()).toEqual([a, b + 1, uploader]);
  });

  it('does not mail an administrator who clears a report of their own', async () => {
    expect((await clear(flagAdmin)).status).toBe(303);
    expect(decisionAuditId(ITEM_ADMIN_REPORT, 'media.flag_cleared')).toHaveLength(1);
    expect(outcomeMail(ADMIN_ID)).toHaveLength(0);
  });

  // Defect caught: a member whose report is cleared on an item already taken
  // down is told it was left up.
  it('does not tell a reporter that an item already taken down stays up', async () => {
    const db = new BetterSqlite3(dbPath);
    const item = insertMediaItem(db, { uploader_member_id: UPLOADER_ID, moderation_status: 'removed_by_admin' });
    const flag = insertMediaFlag(db, { media_id: item, reporter_member_id: REPORTER_A, reason_code: 'spam' });
    db.close();
    const before = outcomeMail(REPORTER_A).length;
    expect((await clear(flag)).status).toBe(303);
    expect(decisionAuditId(item, 'media.flag_cleared')).toHaveLength(1);
    expect(outcomeMail(REPORTER_A)).toHaveLength(before);
  });
});
