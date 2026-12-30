/**
 * Marking a member deceased from the administrator member record.
 *
 * Covers the marking and its cascade to a linked historical record, the
 * withdrawal from events that have not happened yet alongside the registrations
 * that must survive it (a completed event's, and one marked attended), the reversal inside the grace period and its
 * refusal outside one, and the contributions the marking is required to leave
 * untouched: honours, uploaded media attribution, and competition history.
 * Covers a sitting director too, whose board standing ends with the marking and
 * is not restored by its reversal.
 *
 * Also covers what the marking must NOT collect. No surface asks for free text
 * about the death, and a request carrying some anyway stores none: the audit
 * ledger is append-only and beyond the reach of both erasure paths, so text
 * about a named person landing there would outlive every erasure the platform
 * can perform.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertHistoricalPerson, insertEvent, createTestSessionJwt,
  insertRegistration, insertRegistrationDisciplineSelection, insertDiscipline, insertOutboxEmail, insertRecurringDonationSubscription,
  insertSystemConfig, insertEventOrganizer, insertErasureLog, createTier3WithUnderlying,
  createMemberAtTier,
} from '../fixtures/factories';
import { isoDaysFromNow } from '../fixtures/clock';
import { expectLoggedError } from '../setup-env';
import { flashCookieOf } from '../fixtures/flashCookie';

const { dbPath } = setTestEnv('3431');
process.env.PAYMENT_ADAPTER = 'stub';

const ADMIN_ID = 'dm_admin';
const PLAIN_ID = 'dm_plain';
const LINKED_ID = 'dm_linked';
const HONOURED_ID = 'dm_honoured';
const REVERT_ID = 'dm_revert';
const STALE_ID = 'dm_stale';
const PROBE_ID = 'dm_probe';
const QUEUED_ID = 'dm_queued';
const DONOR_ID = 'dm_donor';
const ENDED_DONOR_ID = 'dm_ended_donor';
const DECLINED_DONOR_ID = 'dm_declined_donor';
const MARKED_ELSEWHERE_ID = 'dm_marked_elsewhere';

const DONOR_SUB = 'sub_dm_donor';
const ENDED_SUB = 'sub_dm_ended';
const DECLINED_SUB = 'sub_dm_declined';
const OVERDUE_DONOR_ID = 'dm_overdue_donor';
const OVERDUE_SUB = 'sub_dm_overdue';

const PERSON_ID = 'dm_person_1';
const UNLINKED_PERSON_ID = 'dm_person_2';

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}

function db<T>(fn: (conn: BetterSqlite3.Database) => T): T {
  const conn = new BetterSqlite3(dbPath);
  try {
    return fn(conn);
  } finally {
    conn.close();
  }
}

async function mark(memberId: string): Promise<number> {
  const res = await request(createApp())
    .post(`/admin/members/${memberId}/deceased/confirm`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({});
  return res.status;
}

async function revert(memberId: string): Promise<number> {
  const res = await request(createApp())
    .post(`/admin/members/${memberId}/deceased/revert/confirm`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({});
  return res.status;
}

function memberRow(memberId: string): { is_deceased: number; deceased_at: string | null } {
  return db((conn) => conn.prepare(
    `SELECT is_deceased, deceased_at FROM members WHERE id = ?`,
  ).get(memberId)) as { is_deceased: number; deceased_at: string | null };
}

function auditCount(actionType: string, entityId: string): number {
  return (db((conn) => conn.prepare(
    `SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = ? AND entity_id = ?`,
  ).get(actionType, entityId)) as { c: number }).c;
}

function auditRows(entityId: string): { reason_text: string | null; metadata_json: string | null }[] {
  return db((conn) => conn.prepare(
    `SELECT reason_text, metadata_json FROM audit_entries
     WHERE entity_id = ? AND action_type IN ('member.deceased_marked', 'member.deceased_reverted')
     ORDER BY id`,
  ).all(entityId)) as { reason_text: string | null; metadata_json: string | null }[];
}

beforeAll(async () => {
  const conn = createTestDb(dbPath);
  insertMember(conn, {
    id: ADMIN_ID, slug: 'dm_admin', display_name: 'Ada Admin', real_name: 'Ada Admin',
    login_email: 'dm-admin@example.com', is_admin: 1,
  });
  for (const [id, name] of [
    [PLAIN_ID, 'Pat Plain'], [REVERT_ID, 'Rex Revert'], [STALE_ID, 'Stan Stale'],
    [PROBE_ID, 'Percy Probe'], [QUEUED_ID, 'Quinn Queued'],
    [DONOR_ID, 'Dora Donor'], [ENDED_DONOR_ID, 'Eddie Ended'], [DECLINED_DONOR_ID, 'Dee Declined'],
    [OVERDUE_DONOR_ID, 'Olga Overdue'],
  ] as const) {
    insertMember(conn, {
      id, slug: id, display_name: name, real_name: name, login_email: `${id}@example.com`,
    });
  }

  insertHistoricalPerson(conn, { person_id: PERSON_ID, person_name: 'Linked Legend' });
  insertHistoricalPerson(conn, { person_id: UNLINKED_PERSON_ID, person_name: 'Unlinked Legend' });
  insertMember(conn, {
    id: LINKED_ID, slug: LINKED_ID, display_name: 'Lena Linked', real_name: 'Lena Linked',
    login_email: 'dm-linked@example.com', historical_person_id: PERSON_ID,
  });
  // Marked deceased by an act this suite's administrator did not make.
  insertMember(conn, {
    id: MARKED_ELSEWHERE_ID, slug: MARKED_ELSEWHERE_ID, display_name: 'Elsa Where', real_name: 'Elsa Where',
    login_email: 'dm-elsewhere@example.com', is_deceased: 1,
  });
  insertMember(conn, {
    id: HONOURED_ID, slug: HONOURED_ID, display_name: 'Honor Bright', real_name: 'Honor Bright',
    login_email: 'dm-honoured@example.com', is_hof: 1, is_bap: 1, hof_inducted_year: 1998,
  });

  // One event still ahead and one already finished, so the withdrawal can be
  // shown to reach exactly the first.
  insertEvent(conn, { id: 'dm_event_future', title: 'Next Worlds', start_date: '2099-07-01', end_date: '2099-07-05' });
  insertEvent(conn, { id: 'dm_event_past', title: 'Past Worlds', start_date: '2019-07-01', end_date: '2019-07-05' });
  for (const [rid, eid] of [['dm_reg_future', 'dm_event_future'], ['dm_reg_past', 'dm_event_past']] as const) {
    insertRegistration(conn, eid, PLAIN_ID, { id: rid });
  }

  insertRecurringDonationSubscription(conn, {
    id: 'rds_dm_donor', member_id: DONOR_ID, stripe_subscription_id: DONOR_SUB,
  });
  // One cancellation attempt per member per hour, which the donor case below
  // uses up before the marking. The administrator's one cancellation per
  // marking is not a member's double submit and must not be refused as one.
  insertSystemConfig(conn, { config_key: 'donation_rate_limit_per_hour', value_json: '1' });
  insertRecurringDonationSubscription(conn, {
    id: 'rds_dm_ended', member_id: ENDED_DONOR_ID, stripe_subscription_id: ENDED_SUB,
    status: 'canceled', canceled_at: '2025-01-01T00:00:00.000Z',
  });
  insertRecurringDonationSubscription(conn, {
    id: 'rds_dm_declined', member_id: DECLINED_DONOR_ID, stripe_subscription_id: DECLINED_SUB,
  });
  insertRecurringDonationSubscription(conn, {
    id: 'rds_dm_overdue', member_id: OVERDUE_DONOR_ID, stripe_subscription_id: OVERDUE_SUB, status: 'past_due',
  });

  conn.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('marking a member deceased', () => {
  it('sets the flag, withdraws only the future registration, and audits the whole thing', async () => {
    expect(await mark(PLAIN_ID)).toBe(303);

    const row = memberRow(PLAIN_ID);
    expect(row.is_deceased).toBe(1);
    expect(row.deceased_at).not.toBeNull();

    const future = db((conn) => conn.prepare(
      `SELECT status, cancel_reason FROM registrations WHERE id = 'dm_reg_future'`,
    ).get()) as { status: string; cancel_reason: string | null };
    const past = db((conn) => conn.prepare(
      `SELECT status FROM registrations WHERE id = 'dm_reg_past'`,
    ).get()) as { status: string };

    expect(future.status).toBe('canceled');
    expect(future.cancel_reason).toBe('Member deceased');
    // The finished event is part of the record this marking exists to preserve.
    expect(past.status).toBe('confirmed');

    expect(auditCount('member.deceased_marked', PLAIN_ID)).toBe(1);
  });

  // Defect caught: a member who competed and then died is struck from the list of
  // who was there, because where the event is its last day is not over by the UTC
  // date; or their partner is told they were left without one.
  it('keeps the registration at an event with results, and one marked attended, whatever the date', async () => {
    const tomorrow = isoDaysFromNow(1).slice(0, 10);
    const [gone, partner] = ['dm_was_there', 'dm_their_partner'];
    db((conn) => {
      for (const id of [gone, partner]) {
        insertMember(conn, { id, slug: id, display_name: id, real_name: id, login_email: `${id}@example.com` });
      }
      for (const [name, status, attended] of [
        ['completed', 'completed', null], ['attended', 'closed', isoDaysFromNow(0)], ['coming', 'reg_open', null],
      ] as const) {
        const event = insertEvent(conn, {
          id: `dm_event_${name}`, title: `Zone Ahead ${name}`, status, start_date: tomorrow, end_date: tomorrow, time_zone: 'Pacific/Kiritimati',
        });
        const doubles = insertDiscipline(conn, event, { name: 'Open Doubles Footbag Net', discipline_category: 'net', team_type: 'doubles' });
        for (const [member, other] of [[gone, partner], [partner, gone]]) {
          insertRegistration(conn, event, member, { id: `dm_reg_${name}_${member}`, attended_at: member === gone ? attended : null });
          insertRegistrationDisciplineSelection(conn, `dm_reg_${name}_${member}`, doubles, { partner_member_id: other });
        }
      }
    });
    expect(await mark(gone)).toBe(303);

    const statusOf = (name: string) => db((conn) => conn.prepare('SELECT status FROM registrations WHERE id = ?').pluck().get(`dm_reg_${name}_${gone}`));
    const partnerIn = (name: string) => db((conn) => conn.prepare(
      'SELECT partner_member_id FROM registration_discipline_selections WHERE registration_id = ?').pluck().get(`dm_reg_${name}_${partner}`));
    expect({ completed: statusOf('completed'), attended: statusOf('attended'), coming: statusOf('coming') })
      .toEqual({ completed: 'confirmed', attended: 'confirmed', coming: 'canceled' });
    expect({ completed: partnerIn('completed'), attended: partnerIn('attended'), coming: partnerIn('coming') })
      .toEqual({ completed: gone, attended: gone, coming: null });
    expect(JSON.parse(auditRows(gone)[0]!.metadata_json ?? '{}')).toMatchObject({ registrations_withdrawn: 1 });
  });

  // Defect caught: mail queued before the marking (a club notice held behind an
  // operator pause, say) still drains to the family afterwards.
  it('stops mail already queued to the member, and leaves what was sent alone', async () => {
    const ids = db((conn) => ({
      queued: insertOutboxEmail(conn, {
        recipient_member_id: QUEUED_ID, recipient_email: `${QUEUED_ID}@example.com`, status: 'pending',
      }),
      sent: insertOutboxEmail(conn, {
        recipient_member_id: QUEUED_ID, recipient_email: `${QUEUED_ID}@example.com`, status: 'sent',
      }),
    }));

    expect(await mark(QUEUED_ID)).toBe(303);

    const rows = db((conn) => ({
      queued: conn.prepare('SELECT status, last_error, body_text FROM outbox_emails WHERE id = ?')
        .get(ids.queued) as { status: string; last_error: string | null; body_text: string | null },
      sent: conn.prepare('SELECT status FROM outbox_emails WHERE id = ?')
        .get(ids.sent) as { status: string },
    }));
    expect(rows.queued.status).toBe('dead_letter');
    expect(rows.queued.last_error).toBe('recipient_deceased');
    expect(rows.queued.body_text).toBeNull();
    expect(rows.sent.status).toBe('sent');
  });

  it('a repeated marking by the same admin reports the first marking: 303, no second audit row', async () => {
    // Defect caught: a re-posted marking shows an error for a member the first submit already marked.
    expect(await mark(PLAIN_ID)).toBe(303);
    expect(auditCount('member.deceased_marked', PLAIN_ID)).toBe(1);
  });

  it('marking a member another act already marked says nothing was changed, in the informational tone, and writes nothing', async () => {
    // Defect caught: a stale page shows an error, or a success this admin did not cause.
    const res = await request(createApp())
      .post(`/admin/members/${MARKED_ELSEWHERE_ID}/deceased/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(303);
    const carried = (res.headers['set-cookie'] as unknown as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    const landed = await request(createApp())
      .get(`/admin/members/${MARKED_ELSEWHERE_ID}`)
      .set('Cookie', `${carried}; ${adminCookie()}`);
    expect(landed.status).toBe(200);
    expect(landed.text).toMatch(/class="form-notice"[^>]*>This member is already marked deceased/);
    expect(auditCount('member.deceased_marked', MARKED_ELSEWHERE_ID)).toBe(0);
  });

  it('records the consequences and no free text on the audit row', async () => {
    const rows = auditRows(PLAIN_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason_text).toBeNull();

    // What makes the action reviewable is what it did, not a sentence about
    // why: the cascade and the registrations it withdrew.
    const metadata = JSON.parse(rows[0]!.metadata_json ?? '{}') as Record<string, unknown>;
    expect(metadata['registrations_withdrawn']).toBe(1);
    expect(metadata['cascaded_to_historical_person']).toBe(false);
  });

  it('asks the administrator to confirm on a page naming the member, with no reason to type', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${PROBE_ID}/deceased`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(200);
    expect(res.text).toContain('Percy Probe');
    expect(res.text).toContain(PROBE_ID);
    expect(res.text).not.toContain('name="reason"');
    expect(res.text).not.toContain('Reason:');
    // Reviewing the change must not be what performs it.
    expect(memberRow(PROBE_ID).is_deceased).toBe(0);
  });

  it('stores nothing from a request that supplies free text anyway', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${PROBE_ID}/deceased/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ reason: 'family said it was cancer' });
    expect(res.status).toBe(303);
    expect(memberRow(PROBE_ID).is_deceased).toBe(1);

    expect(auditRows(PROBE_ID).every((r) => r.reason_text === null)).toBe(true);
    const hits = db((conn) => conn.prepare(
      `SELECT COUNT(*) AS c FROM audit_entries
       WHERE COALESCE(reason_text, '') || COALESCE(metadata_json, '') LIKE '%cancer%'`,
    ).get()) as { c: number };
    expect(hits.c).toBe(0);
  });

  it('marks a linked historical record to match, so the two surfaces agree', async () => {
    expect(await mark(LINKED_ID)).toBe(303);
    const person = db((conn) => conn.prepare(
      `SELECT is_deceased FROM historical_persons WHERE person_id = ?`,
    ).get(PERSON_ID)) as { is_deceased: number };
    expect(person.is_deceased).toBe(1);
  });

  it('leaves the honours and the induction year exactly as they were', async () => {
    expect(await mark(HONOURED_ID)).toBe(303);
    const row = db((conn) => conn.prepare(
      `SELECT is_hof, is_bap, hof_inducted_year, display_name FROM members WHERE id = ?`,
    ).get(HONOURED_ID)) as {
      is_hof: number; is_bap: number; hof_inducted_year: number; display_name: string;
    };
    expect(row.is_hof).toBe(1);
    expect(row.is_bap).toBe(1);
    expect(row.hof_inducted_year).toBe(1998);
    expect(row.display_name).toBe('Honor Bright');
  });
});

describe('the same flag on a record nobody has claimed', () => {
  // Defect caught: the page an administrator confirms shows no value before and
  // after, so which way the mark is about to move has to be guessed.
  it('shows the mark before and after on the page that confirms it, both ways, and writes nothing', async () => {
    const [living, gone] = db((conn) => ([0, 1] as const).map((is_deceased) =>
      insertHistoricalPerson(conn, { person_name: `Preview Person ${is_deceased}`, is_deceased })));
    for (const [id, path, change] of [
      [living, 'deceased', 'No &rarr; Yes'], [gone, 'deceased/revert', 'Yes &rarr; No'],
    ] as const) {
      const res = await request(createApp())
        .post(`/admin/historical-records/${id}/${path}`).set('Cookie', adminCookie()).type('form').send({});
      expect(res.status).toBe(200);
      expect(res.text, path).toContain(change);
      expect(res.text).not.toContain('Reason:');
      expect(auditRows(id)).toHaveLength(0);
    }
  });

  it('records and then removes it, auditing the record rather than a member', async () => {
    const setRes = await request(createApp())
      .post(`/admin/historical-records/${UNLINKED_PERSON_ID}/deceased/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(setRes.status).toBe(303);
    expect(auditCount('member.deceased_marked', UNLINKED_PERSON_ID)).toBe(1);
    expect(auditRows(UNLINKED_PERSON_ID).every((r) => r.reason_text === null)).toBe(true);

    const unsetRes = await request(createApp())
      .post(`/admin/historical-records/${UNLINKED_PERSON_ID}/deceased/revert/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(unsetRes.status).toBe(303);
    const person = db((conn) => conn.prepare(
      `SELECT is_deceased FROM historical_persons WHERE person_id = ?`,
    ).get(UNLINKED_PERSON_ID)) as { is_deceased: number };
    expect(person.is_deceased).toBe(0);
  });

  it('says what was recorded, and the same admin submitting it again gets the same answer with nothing written', async () => {
    // Defect caught: the administrator lands back on the lookup with no word
    // that the marking happened, or a double submit reads as nothing changing.
    const personId = db((conn) => insertHistoricalPerson(conn, { person_name: 'Reported Legend' }));
    const post = () => request(createApp())
      .post(`/admin/historical-records/${personId}/deceased/confirm`)
      .set('Cookie', adminCookie()).type('form').send({});
    const land = (res: Awaited<ReturnType<typeof post>>) => request(createApp())
      .get(res.headers.location as string)
      .set('Cookie', [adminCookie(), flashCookieOf(res)].filter(Boolean).join('; '));
    const success = '<div class="form-success-banner" role="status">Reported Legend is recorded as deceased, and the change is in the audit log.</div>';

    const first = await post();
    expect(first.status).toBe(303);
    expect((await land(first)).text).toContain(success);
    const again = await post();
    expect(again.status).toBe(303);
    expect((await land(again)).text).toContain(success);
    expect(auditCount('member.deceased_marked', personId)).toBe(1);
  });

  it('a record another act already marked reads as informational, and nothing is written', async () => {
    // Defect caught: a state that already held reported as this admin's
    // success, claiming a change nobody made.
    const personId = db((conn) => insertHistoricalPerson(conn, { person_name: 'Already Gone', is_deceased: 1 }));
    const res = await request(createApp())
      .post(`/admin/historical-records/${personId}/deceased/confirm`)
      .set('Cookie', adminCookie()).type('form').send({});
    expect(res.status).toBe(303);
    const shown = await request(createApp())
      .get(res.headers.location as string)
      .set('Cookie', [adminCookie(), flashCookieOf(res)].filter(Boolean).join('; '));
    expect(shown.text).toContain('<p class="form-notice" role="status">That record was already marked, so nothing changed.</p>');
    expect(auditCount('member.deceased_marked', personId)).toBe(0);
  });

  it('refuses a direct request against a record somebody holds', async () => {
    // Hiding the control on the listing is not a rule. A request that arrives
    // anyway would leave the record marked while the living member's own row
    // stayed clear, which is exactly the disagreement one home prevents.
    const res = await request(createApp())
      .post(`/admin/historical-records/${PERSON_ID}/deceased/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain('member record');

    const person = db((conn) => conn.prepare(
      `SELECT is_deceased FROM historical_persons WHERE person_id = ?`,
    ).get(PERSON_ID)) as { is_deceased: number };
    // Already 1 from the member-side cascade earlier in this file, and
    // unchanged by the refused request; what matters is that this path did not
    // write it.
    expect(person.is_deceased).toBe(1);
  });

  it('sends an administrator to the member record when somebody holds the record', async () => {
    const res = await request(createApp())
      .get('/admin/historical-records?q=Linked Legend').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Lena Linked');
    expect(res.text).toContain(`/admin/members/${LINKED_ID}`);
  });
});

// A yearly gift left running charges a dead person's card every year, which
// ends in a dispute by the family. The marking ends each paid-up gift at the
// close of the period already paid for, and one whose last charge failed at
// once, so the gift made is kept and nothing further is charged. The provider call cannot sit inside the marking's
// transaction, so a provider failure leaves the marking in place and tells the
// administrator rather than undoing it.
describe('a deceased member\'s recurring donations', () => {
  let cancelCalls: string[] = [];

  async function watchProvider(fail: boolean): Promise<void> {
    const mod = await import('../../src/adapters/paymentAdapter');
    mod.resetPaymentAdapterForTests();
    const stub = mod.getPaymentAdapter();
    cancelCalls = [];
    mod.setPaymentAdapterForTests({
      ...stub,
      async cancelSubscriptionAtPeriodEnd(id: string) {
        cancelCalls.push(id);
        if (fail) throw new Error('injected provider refusal');
      },
      async cancelSubscriptionNow(id: string) {
        cancelCalls.push(`now:${id}`);
      },
    });
  }

  afterEach(async () => {
    const mod = await import('../../src/adapters/paymentAdapter');
    mod.resetPaymentAdapterForTests();
  });

  async function markAndLand(memberId: string): Promise<string> {
    const res = await request(createApp())
      .post(`/admin/members/${memberId}/deceased/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(303);
    const carried = (res.headers['set-cookie'] as unknown as string[])
      .map((c) => c.split(';')[0])
      .join('; ');
    const landed = await request(createApp())
      .get(`/admin/members/${memberId}`)
      .set('Cookie', `${carried}; ${adminCookie()}`);
    expect(landed.status).toBe(200);
    return landed.text;
  }

  function subscription(id: string): { status: string; is_cancel_at_period_end: number } {
    return db((conn) => conn.prepare(
      'SELECT status, is_cancel_at_period_end FROM recurring_donation_subscriptions WHERE id = ?',
    ).get(id)) as { status: string; is_cancel_at_period_end: number };
  }

  function markingMetadata(memberId: string): Record<string, unknown> {
    const row = db((conn) => conn.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'member.deceased_marked' AND entity_id = ?",
    ).get(memberId)) as { metadata_json: string };
    return JSON.parse(row.metadata_json) as Record<string, unknown>;
  }

  it('cancels an active donation at period end, on the administrator\'s authority', async () => {
    await watchProvider(false);
    const { hit } = await import('../../src/services/rateLimitService');
    expect(hit(`cancel-recurring:${DONOR_ID}`, 1, 60).allowed).toBe(true);
    const page = await markAndLand(DONOR_ID);

    expect(memberRow(DONOR_ID).is_deceased).toBe(1);
    expect(cancelCalls).toEqual([DONOR_SUB]);
    expect(subscription('rds_dm_donor')).toEqual({ status: 'active', is_cancel_at_period_end: 1 });
    expect(markingMetadata(DONOR_ID)['recurring_donations_to_cancel']).toEqual(['rds_dm_donor']);

    // The cancellation is the administrator's act, not the member's: a trail
    // reading as the member's own request would misstate who ended the gift.
    const cancel = db((conn) => conn.prepare(
      `SELECT actor_type, actor_member_id,
              json_extract(metadata_json, '$.member_id') AS member_id,
              reason_text AS reason
       FROM audit_entries
       WHERE action_type = 'payment.recurring_cancel_requested' AND entity_id = 'rds_dm_donor'`,
    ).all()) as Record<string, unknown>[];
    expect(cancel).toEqual([{
      actor_type: 'admin', actor_member_id: ADMIN_ID, member_id: DONOR_ID, reason: 'member_deceased',
    }]);
    const ledger = db((conn) => conn.prepare(
      `SELECT reason_text FROM recurring_donation_subscription_transitions
       WHERE recurring_subscription_id = 'rds_dm_donor' AND lifecycle_event_code = 'cancel_requested'`,
    ).all()) as { reason_text: string }[];
    expect(ledger).toEqual([
      { reason_text: 'cancelled at period end because the member was marked deceased' },
    ]);

    // The family receives no "your donation was cancelled" notice.
    const outbox = db((conn) => conn.prepare(
      'SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ?',
    ).get(DONOR_ID)) as { c: number };
    expect(outbox.c).toBe(0);

    expect(page).not.toContain('could not be cancelled');
  });

  // Defect caught: a gift whose last charge failed is only scheduled to end, so
  // the provider keeps trying a dead person's card.
  it('ends a donation whose last charge failed at once', async () => {
    await watchProvider(false);
    await markAndLand(OVERDUE_DONOR_ID);

    expect(memberRow(OVERDUE_DONOR_ID).is_deceased).toBe(1);
    expect(cancelCalls).toEqual([`now:${OVERDUE_SUB}`]);
    const ledger = db((conn) => conn.prepare(
      `SELECT reason_text FROM recurring_donation_subscription_transitions
       WHERE recurring_subscription_id = 'rds_dm_overdue' AND lifecycle_event_code = 'cancel_requested'`,
    ).all()) as { reason_text: string }[];
    expect(ledger).toEqual([
      { reason_text: 'cancelled at once because the member was marked deceased' },
    ]);
  });

  it('asks the provider for nothing when the donation has already ended', async () => {
    await watchProvider(false);
    await markAndLand(ENDED_DONOR_ID);

    expect(memberRow(ENDED_DONOR_ID).is_deceased).toBe(1);
    expect(cancelCalls).toEqual([]);
    expect(markingMetadata(ENDED_DONOR_ID)['recurring_donations_to_cancel']).toEqual([]);
  });

  it('keeps the marking and tells the administrator when the provider refuses', async () => {
    await watchProvider(true);
    expectLoggedError('recurring donation could not be cancelled after the member was marked deceased');
    const page = await markAndLand(DECLINED_DONOR_ID);

    expect(memberRow(DECLINED_DONOR_ID).is_deceased).toBe(1);
    expect(cancelCalls).toEqual([DECLINED_SUB]);
    expect(subscription('rds_dm_declined')).toEqual({ status: 'active', is_cancel_at_period_end: 0 });
    expect(page).toContain('could not be cancelled');

    // A repeat of the same marking must not hide the donation still being
    // charged: it reports the failure again, and asks the provider nothing.
    const repeat = await markAndLand(DECLINED_DONOR_ID);
    expect(repeat).toContain('could not be cancelled');
    expect(cancelCalls).toEqual([DECLINED_SUB]);
  });
});

describe('reversing a marking made in error', () => {
  it('clears the flag inside the grace period and audits the reversal', async () => {
    expect(await mark(REVERT_ID)).toBe(303);
    expect(memberRow(REVERT_ID).is_deceased).toBe(1);

    expect(await revert(REVERT_ID)).toBe(303);
    const row = memberRow(REVERT_ID);
    expect(row.is_deceased).toBe(0);
    expect(row.deceased_at).toBeNull();
    expect(auditCount('member.deceased_reverted', REVERT_ID)).toBe(1);
  });

  it('refuses to reverse a marking that is not there', async () => {
    expect(await revert(REVERT_ID)).toBe(422);
  });

  it('refuses once the grace period has passed, leaving the flag set', async () => {
    expect(await mark(STALE_ID)).toBe(303);
    // Backdate past the configured window, which is what the contact scrub
    // waits out before clearing the details a reversal would restore.
    db((conn) => conn.prepare(
      `UPDATE members SET deceased_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`,
    ).run(STALE_ID));

    expect(await revert(STALE_ID)).toBe(303);
    expect(memberRow(STALE_ID).is_deceased).toBe(1);
    expect(auditCount('member.deceased_reverted', STALE_ID)).toBe(0);
  });
});

describe('a marking whose window for reversal has passed', () => {
  const page = async (memberId: string) => (await request(createApp())
    .get(`/admin/members/${memberId}`).set('Cookie', adminCookie())).text;
  const seedMarked = (id: string, days: number, purged: string | null = null) => db((conn) => insertMember(conn, {
    id, slug: id, display_name: id, real_name: id, login_email: `${id}@example.com`,
    is_deceased: 1, deceased_at: isoDaysFromNow(-days), personal_data_purged_at: purged,
  }));

  it('is neither offered for removal nor taken as far as a confirmation', async () => {
    // Defect caught: the record offers a removal that is always refused at the
    // last step, after the administrator has reviewed and confirmed it.
    seedMarked('dm_inside', 5);
    seedMarked('dm_outside', 45);
    const revertForm = (id: string) => `action="/admin/members/${id}/deceased/revert"`;
    const preview = (id: string) => request(createApp())
      .post(`/admin/members/${id}/deceased/revert`).set('Cookie', adminCookie()).type('form').send({});

    expect(await page('dm_inside')).toContain(revertForm('dm_inside'));
    expect((await preview('dm_inside')).status).toBe(200);

    const outside = await page('dm_outside');
    expect(outside).not.toContain(revertForm('dm_outside'));
    // Nor is a member already marked offered the marking in its place.
    expect(outside).not.toContain('action="/admin/members/dm_outside/deceased"');
    const refused = await preview('dm_outside');
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('The window for reversing this marking has passed, so nothing was changed.');
  });

  it('tells contact details cleared after a death apart from a whole account erased', async () => {
    // Defect caught: the record of a member whose contact details alone were
    // cleared says the account was erased, while its honors and media stand.
    const purgedAt = isoDaysFromNow(-10);
    seedMarked('dm_cleared', 45, purgedAt);
    seedMarked('dm_erased', 45, purgedAt);
    db((conn) => insertErasureLog(conn, 'dm_erased', { erasure_kind: 'account_pii_purge' }));
    const cleared = 'This member is marked deceased. The platform sends them no email, and their contact details have been cleared.';
    expect(await page('dm_cleared')).toContain(cleared);
    expect(await page('dm_cleared')).not.toContain('This account has been through erasure.');
    expect(await page('dm_erased')).toContain('This account has been through erasure.');
    expect(await page('dm_erased')).not.toContain(cleared);
  });
});

describe('the historical-record mark in the words of its own removal', () => {
  it('names removing the mark, never removing the record', async () => {
    // Defect caught: an administrator reads a button for removing a death mark
    // as one that deletes the person's competition record.
    db((conn) => insertHistoricalPerson(conn, { person_id: 'dm_person_mark', person_name: 'Marked Legend', is_deceased: 1 }));
    const lookup = await request(createApp())
      .get('/admin/historical-records?q=dm_person_mark').set('Cookie', adminCookie());
    expect(lookup.text).toContain('>Review Removing the Deceased Marking</button>');
    const confirm = await request(createApp())
      .post('/admin/historical-records/dm_person_mark/deceased/revert').set('Cookie', adminCookie()).type('form').send({});
    expect(confirm.text).toContain('<h1>Confirm: Remove the Deceased Marking</h1>');
    expect(confirm.text).toContain('>Yes, Remove the Marking</button>');
  });
});

describe('an event organized by a member who is marked deceased', () => {
  function seedOrganizer(id: string): void {
    db((conn) => insertMember(conn, {
      id, slug: id, display_name: id, real_name: id, login_email: `${id}@example.com`,
    }));
  }

  function seedEvent(id: string, organizerIds: string[]): void {
    db((conn) => {
      insertEvent(conn, { id, title: id, start_date: '2099-09-01', end_date: '2099-09-02' });
      for (const memberId of organizerIds) insertEventOrganizer(conn, id, memberId);
    });
  }

  function needsOrganizerItems(eventId: string, status: string): number {
    return (db((conn) => conn.prepare(
      `SELECT COUNT(*) AS c FROM work_queue_items
       WHERE task_type = 'needs_organizer' AND entity_type = 'event' AND entity_id = ? AND status = ?`,
    ).get(eventId, status)) as { c: number }).c;
  }

  it('asks an administrator for a new organizer when the sole organizer is marked deceased', async () => {
    seedOrganizer('dm_org_sole');
    seedEvent('dm_event_sole', ['dm_org_sole']);

    expect(await mark('dm_org_sole')).toBe(303);
    expect(needsOrganizerItems('dm_event_sole', 'open')).toBe(1);
  });

  it('asks nothing while another living organizer still runs the event', async () => {
    seedOrganizer('dm_org_shared_dies');
    seedOrganizer('dm_org_shared_lives');
    seedEvent('dm_event_shared', ['dm_org_shared_dies', 'dm_org_shared_lives']);

    expect(await mark('dm_org_shared_dies')).toBe(303);
    expect(needsOrganizerItems('dm_event_shared', 'open')).toBe(0);
  });

  it('counts an organizer who died earlier as gone when the last living one is marked', async () => {
    seedOrganizer('dm_org_first_dies');
    seedOrganizer('dm_org_second_dies');
    seedEvent('dm_event_both_die', ['dm_org_first_dies', 'dm_org_second_dies']);

    expect(await mark('dm_org_first_dies')).toBe(303);
    expect(needsOrganizerItems('dm_event_both_die', 'open')).toBe(0);
    expect(await mark('dm_org_second_dies')).toBe(303);
    expect(needsOrganizerItems('dm_event_both_die', 'open')).toBe(1);
  });

  it('withdraws the request again when the marking is reversed', async () => {
    seedOrganizer('dm_org_reverted');
    seedEvent('dm_event_reverted', ['dm_org_reverted']);

    expect(await mark('dm_org_reverted')).toBe(303);
    expect(needsOrganizerItems('dm_event_reverted', 'open')).toBe(1);

    expect(await revert('dm_org_reverted')).toBe(303);
    expect(needsOrganizerItems('dm_event_reverted', 'open')).toBe(0);
    expect(needsOrganizerItems('dm_event_reverted', 'resolved')).toBe(1);
  });
});

describe('a sitting director who is marked deceased', () => {
  function seedDirector(id: string, over: { is_admin?: 0 | 1 } = {}): void {
    db((conn) => createTier3WithUnderlying(conn, {
      id, slug: id, underlying_tier_status: 'tier1',
      memberOverrides: {
        display_name: `Dir ${id}`, real_name: `Dir ${id}`, login_email: `${id}@example.com`,
        is_board: 1, is_hof: 1, hof_inducted_year: 1999, ...over,
      },
    }));
  }
  function standing(id: string): { tier: string; is_board: number; is_hof: number } {
    return db((conn) => conn.prepare(
      `SELECT t.tier_status AS tier, m.is_board, m.is_hof
       FROM members m JOIN member_tier_current t ON t.member_id = m.id WHERE m.id = ?`,
    ).get(id)) as { tier: string; is_board: number; is_hof: number };
  }
  function removals(id: string): Array<{ actor_member_id: string }> {
    return db((conn) => conn.prepare(
      `SELECT actor_member_id FROM audit_entries WHERE action_type = 'tier.governance_removed' AND entity_id = ?`,
    ).all(id)) as Array<{ actor_member_id: string }>;
  }
  function countWhere(table: string, column: string, id: string): number {
    return (db((conn) => conn.prepare(
      `SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`,
    ).get(id)) as { c: number }).c;
  }
  async function review(path: string): Promise<string> {
    const res = await request(createApp()).post(path).set('Cookie', adminCookie()).type('form').send({});
    expect(res.status).toBe(200);
    return res.text;
  }

  // Defect caught: someone who has died keeps a seat on the board, or the
  // family is mailed about it, or a second submit writes the ending again, or
  // undoing the marking silently seats them again.
  it('leaves the board in the same step, back at the tier underneath, audited once and with no email', async () => {
    const id = 'dm_director';
    seedDirector(id);
    expect(await mark(id)).toBe(303);
    expect(memberRow(id).is_deceased).toBe(1);
    expect(standing(id)).toEqual({ tier: 'tier1', is_board: 0, is_hof: 1 });
    expect(removals(id)).toEqual([{ actor_member_id: ADMIN_ID }]);
    const marking = JSON.parse(auditRows(id)[0]!.metadata_json ?? '{}') as Record<string, unknown>;
    expect(marking['board_standing_ended']).toBe(true);
    expect(countWhere('outbox_emails', 'recipient_member_id', id)).toBe(0);

    const ledgerBefore = countWhere('member_tier_grants', 'member_id', id);
    expect(await mark(id)).toBe(303);
    expect(countWhere('member_tier_grants', 'member_id', id)).toBe(ledgerBefore);
    expect(removals(id)).toHaveLength(1);

    expect(await revert(id)).toBe(303);
    expect(memberRow(id).is_deceased).toBe(0);
    expect(standing(id)).toEqual({ tier: 'tier1', is_board: 0, is_hof: 1 });
  });

  // Defect caught: marking someone who never sat on the board moves the
  // membership tier they died holding, or the log says a seat ended that they
  // never had. Another director's seat is no part of it either.
  it('leaves the tier and the tier ledger of a member who is not a director alone, and records that no seat ended', async () => {
    seedDirector('dm_other_director');
    const ledger = (id: string) => db((conn) => conn.prepare(
      'SELECT id, new_tier_status FROM member_tier_grants WHERE member_id = ? ORDER BY id',
    ).all(id));
    for (const tier of ['tier0', 'tier1', 'tier2'] as const) {
      const id = `dm_plain_${tier}`;
      db((conn) => createMemberAtTier(conn, {
        id, slug: id, tier,
        memberOverrides: { display_name: `Pam ${tier}`, real_name: `Pam ${tier}`, login_email: `${id}@example.com` },
      }));
      const before = ledger(id);
      expect(await mark(id), tier).toBe(303);
      expect(memberRow(id).is_deceased, tier).toBe(1);
      expect(standing(id).tier, tier).toBe(tier);
      expect(ledger(id), tier).toEqual(before);
      expect(removals(id), tier).toHaveLength(0);
      const marking = JSON.parse(auditRows(id)[0]!.metadata_json ?? '{}') as Record<string, unknown>;
      expect(marking['board_standing_ended'], tier).toBe(false);
    }
    expect(standing('dm_other_director')).toEqual({ tier: 'tier3', is_board: 1, is_hof: 1 });
  });

  // Defect caught: the review names a tier other than the one saved, which for
  // an administrator is the role's Tier 2 and not the recorded Tier 1.
  it('shows on the review the tier each one really ends at, and no tier line for anyone else', async () => {
    seedDirector('dm_dir_plain');
    seedDirector('dm_dir_admin', { is_admin: 1 });
    db((conn) => insertMember(conn, {
      id: 'dm_no_seat', slug: 'dm_no_seat', display_name: 'Nell Seat', real_name: 'Nell Seat', login_email: 'dm-no-seat@example.com',
    }));
    const tierLine = (html: string) => {
      const at = html.indexOf('Membership tier');
      return at === -1 ? null : html.slice(at, at + 300);
    };
    const plain = await review('/admin/members/dm_dir_plain/deceased');
    const admin = await review('/admin/members/dm_dir_admin/deceased');
    const other = await review('/admin/members/dm_no_seat/deceased');
    expect(tierLine(plain)).toMatch(/Tier 3[^]*Tier 1/);
    expect(tierLine(admin)).toMatch(/Tier 3[^]*Tier 2/);
    expect(tierLine(other)).toBeNull();
    expect(plain).toContain('Their board standing ends.');
    expect(other).not.toContain('Their board standing ends.');
    // Reviewing writes nothing.
    expect(standing('dm_dir_plain')).toMatchObject({ tier: 'tier3', is_board: 1 });

    expect(await mark('dm_dir_plain')).toBe(303);
    expect(standing('dm_dir_plain').tier).toBe('tier1');
    expect(await mark('dm_dir_admin')).toBe(303);
    expect(standing('dm_dir_admin')).toMatchObject({ tier: 'tier2', is_board: 0 });

    expect(await review('/admin/members/dm_dir_plain/deceased/revert'))
      .toContain('Board standing the marking ended is not restored');
  });

  // Defect caught: the review names one tier and the marking saves another,
  // because a claim the director made was undone while they were seated.
  it('saves the tier the review names for a director whose claim was undone', async () => {
    const id = 'dm_dir_undone_claim';
    db((conn) => insertMember(conn, {
      id, slug: id, display_name: `Dir ${id}`, real_name: `Dir ${id}`, login_email: `${id}@example.com`,
    }));
    const tiering = await import('../../src/services/membershipTieringService');
    const self = { type: 'member' as const, id };
    tiering.applyLegacyClaimGrantInTx(self, id, {
      hasHof: true, hasBap: false, everPaidTier2: false, everPaidTier1Lifetime: false, tier1AnnualActive: false,
    }, {});
    tiering.setGovernanceTier3(ADMIN_ID, id, 'Elected to the board.');
    tiering.applyAutoLinkRevertGrantInTx(self, id, {});

    const html = await review(`/admin/members/${id}/deceased`);
    const tierLine = html.slice(html.indexOf('Membership tier'), html.indexOf('Membership tier') + 300);
    expect(tierLine).toMatch(/Tier 3[^]*Tier 1/);
    expect(await mark(id)).toBe(303);
    expect(standing(id)).toMatchObject({ tier: 'tier1', is_board: 0 });
  });

  // Defect caught: the seat ends and the marking then fails, leaving a living
  // director off the board.
  it('keeps the seat when the marking itself cannot be saved', async () => {
    const id = 'dm_dir_atomic';
    seedDirector(id);
    db((conn) => conn.exec(
      `CREATE TRIGGER dm_block_mark BEFORE UPDATE OF is_deceased ON members
       WHEN NEW.id = '${id}' AND NEW.is_deceased = 1
       BEGIN SELECT RAISE(ABORT, 'blocked for the test'); END`,
    ));
    try {
      const { deceasedMarkingService } = await import('../../src/services/deceasedMarkingService');
      await expect(deceasedMarkingService.markDeceased(ADMIN_ID, id)).rejects.toThrow('blocked for the test');
    } finally {
      db((conn) => conn.exec('DROP TRIGGER dm_block_mark'));
    }
    expect(standing(id)).toMatchObject({ tier: 'tier3', is_board: 1 });
    expect(removals(id)).toHaveLength(0);
  });
});
