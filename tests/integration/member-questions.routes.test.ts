/**
 * The direct question an administrator puts to one member, and the answer.
 *
 * The contract these pin: the channel is anchored to the work-queue item that
 * raised the question and never changes its status; the private text is read in
 * the application and never leaves it; the member's surface is owner-only; and
 * an answer can be given once.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import type { Test } from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertLegacyMember,
  insertWorkQueueItem,
  createTestSessionJwt,
} from '../fixtures/factories';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { Browser, theForm } from '../fixtures/formBrowser';
import { isoDaysFromNow } from '../fixtures/clock';
import { expectCsrfReject } from '../fixtures/expectCsrfReject';

const { dbPath } = setTestEnv('3164');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;

const ADMIN_ID   = 'q-admin-001';
const ADMIN_SLUG = 'q_admin';
const MEMBER_ID  = 'q-member-001';
const MEMBER_SLUG = 'q_member';
const OTHER_ID    = 'q-other-001';
const OTHER_SLUG  = 'q_other';
const PENDING_ID   = 'q-pending-001';
const PENDING_SLUG = 'q_pending';
const DECEASED_ID   = 'q-deceased-001';
const DECEASED_SLUG = 'q_deceased';
const RESTRICTED_ID = 'q-restricted-001';
const LEGACY_ID  = 'q-legacy-001';

// The date the answering member has on file, which the page they answer from
// shows and sends back with a confirmation.
const ON_FILE = '1978-03-14';
const OTHER_ON_FILE = '1969-07-20';

// Typed text carrying every class the write-time cleaner removes or repairs: a
// tag, a C1 control character, a decomposed accent, and (multi-line) CRLF
// paragraph breaks with four blank lines between them.
const DIRTY_SINGLE_LINE = 'Please <b>check</b>\u009b Café\r\nnow';
const CLEAN_SINGLE_LINE = 'Please check Café now';
const DIRTY_MULTI_LINE = 'First <i>para</i>\u009b Café\r\n\r\n\r\n\r\n\r\nSecond para';
const CLEAN_MULTI_LINE = 'First para Café\n\nSecond para';

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID })}`;
}
function otherCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OTHER_ID })}`;
}

function db(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}
function readDb(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath, { readonly: true });
}

function seedItemFor(memberId: string, taskType = 'member_link_help_request'): string {
  const conn = db();
  const id = insertWorkQueueItem(conn, {
    entity_id: memberId,
    task_type: taskType,
    reason_text: 'The member asked for help linking their old account.',
    detail_text: 'Original request text.',
  });
  conn.close();
  return id;
}

function seedItem(taskType = 'member_link_help_request'): string {
  return seedItemFor(MEMBER_ID, taskType);
}

function ask(queueItemId: string, over: Record<string, string> = {}): Test {
  return request(createApp())
    .post(`/admin/work-queue/${queueItemId}/ask-member`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({
      expectedAnswerKind: 'confirm_birth_date',
      subject: 'Please check your date of birth',
      body: 'Our records disagree with the old site. Can you confirm the date we hold?',
      ...over,
    });
}

// The per-case cleanup empties the table, so one send leaves one row and no
// ordering is needed to say which. Asserting that names a second send instead of
// quietly choosing between two rows sharing a send stamp.
function messageRow(): Record<string, unknown> | undefined {
  const conn = readDb();
  try {
    return theOnlyRow<Record<string, unknown>>(conn, rowPin('member_messages', '1 = 1'));
  } finally {
    conn.close();
  }
}

function outboxRows(): Array<{ subject: string; body_text: string | null }> {
  const conn = readDb();
  const rows = conn.prepare('SELECT subject, body_text FROM outbox_emails').all() as
    Array<{ subject: string; body_text: string | null }>;
  conn.close();
  return rows;
}

beforeAll(async () => {
  const conn = createTestDb(dbPath);
  insertMember(conn, {
    id: ADMIN_ID, slug: ADMIN_SLUG, display_name: 'Q Admin',
    login_email: 'qadmin@example.com', is_admin: 1,
  });
  insertMember(conn, {
    id: MEMBER_ID, slug: MEMBER_SLUG, display_name: 'Q Member',
    login_email: 'qmember@example.com', birth_date: '1978-03-14',
    city: 'Portland', region: 'OR', country: 'USA',
  });
  insertMember(conn, {
    id: OTHER_ID, slug: OTHER_SLUG, display_name: 'Q Other',
    login_email: 'qother@example.com', birth_date: OTHER_ON_FILE,
  });
  // Part-way through the wizard: a conflict can be raised against them, but
  // they cannot yet reach the page a question would be read on.
  insertMember(conn, {
    id: PENDING_ID, slug: PENDING_SLUG, display_name: 'Q Pending',
    login_email: 'qpending@example.com', onboarding: 'none',
  });
  // Marked deceased and not yet reached by the cleanup pass, which is the state
  // every deceased member passes through for at least the grace period.
  insertMember(conn, {
    id: DECEASED_ID, slug: DECEASED_SLUG, display_name: 'Q Deceased',
    login_email: 'qdeceased@example.com', is_deceased: 1,
  });
  insertMember(conn, {
    id: RESTRICTED_ID, slug: 'q_restricted', display_name: 'Q Restricted',
    login_email: 'qrestricted@example.com',
    restricted_at: '2026-01-05T00:00:00.000Z', restricted_by: ADMIN_ID, restriction_reason: 'Abusive messages',
  });
  conn.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  const conn = db();
  conn.prepare('DELETE FROM member_messages').run();
  conn.prepare('DELETE FROM work_queue_items').run();
  conn.prepare('DELETE FROM outbox_emails').run();
  conn.prepare('DELETE FROM legacy_members').run();
  conn.prepare(`
    UPDATE members
    SET birth_date = ?, is_deceased = 0, deceased_at = NULL,
        restricted_at = NULL, restricted_by = NULL, restriction_reason = NULL
    WHERE id = ?
  `).run('1978-03-14', MEMBER_ID);
  conn.close();
});

function updateDb(sql: string, ...params: unknown[]): void {
  const conn = db();
  try {
    conn.prepare(sql).run(...params);
  } finally {
    conn.close();
  }
}

function answerWith(body: Record<string, string>, messageId = messageRow()!.id as string): Test {
  return request(createApp())
    .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
    .set('Cookie', memberCookie())
    .type('form')
    .send(body);
}

async function adminItemPage(itemId: string): Promise<string> {
  const res = await request(createApp()).get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
  expect(res.status).toBe(200);
  return res.text;
}

async function memberQuestionsPage(): Promise<string> {
  const res = await request(createApp()).get(`/members/${MEMBER_SLUG}/questions`).set('Cookie', memberCookie());
  expect(res.status).toBe(200);
  return res.text;
}

/** The ask form as drawn: whether it is open, and what each field holds. */
function composerOf(html: string): { open: boolean; subject: string; body: string; kind: string | undefined } {
  const m = html.match(/<details class="queue-ask-member"([^>]*)>([\s\S]*?)<\/details>/);
  expect(m, 'the page draws the ask form').not.toBeNull();
  return {
    open:    /\bopen\b/.test(m![1]),
    subject: m![2].match(/name="subject"[^>]* value="([^"]*)"/)![1],
    body:    m![2].match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)![1],
    kind:    m![2].match(/<option value="([^"]*)" selected>/)?.[1],
  };
}

describe('an administrator asks the member a question', () => {
  it('records the question against the item that raised it', async () => {
    const itemId = seedItem();
    const res = await ask(itemId);
    expect(res.status).toBe(303);

    const row = messageRow()!;
    expect(row.recipient_member_id).toBe(MEMBER_ID);
    expect(row.sender_admin_member_id).toBe(ADMIN_ID);
    expect(row.work_queue_item_id).toBe(itemId);
    expect(row.status).toBe('sent');
    expect(row.outcome).toBeNull();
    expect(row.answered_at).toBeNull();
  });

  // The parked-status design was rejected because eight statements select on
  // 'open', two of them the de-duplication probe and the close paths.
  it('leaves the queue item open while it waits', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const conn = readDb();
    const item = conn.prepare('SELECT status FROM work_queue_items WHERE id = ?')
      .get(itemId) as { status: string };
    conn.close();
    expect(item.status).toBe('open');
  });

  it('sends a nudge that carries neither the question nor a link', async () => {
    const itemId = seedItem();
    await ask(itemId, { body: 'Were you born on the fourteenth of March 1978?' });
    const mail = outboxRows();
    expect(mail).toHaveLength(1);
    const whole = `${mail[0].subject} ${mail[0].body_text ?? ''}`;
    expect(whole).not.toContain('fourteenth');
    expect(whole).not.toContain('1978');
    expect(whole).not.toContain('http');
  });

  // Defect caught: the nudge goes to somebody other than the member asked, or
  // carries the private subject or question into a mailbox.
  it('sends the nudge to the member\'s own login address, with neither the subject nor the question', async () => {
    await ask(seedItem(), { subject: 'Zebra matter', body: 'Quokka question?' });
    const conn = readDb();
    const mail = theOnlyRow<Record<string, unknown>>(conn, rowPin('outbox_emails', '1 = 1'));
    conn.close();
    expect(mail).toMatchObject({ recipient_email: 'qmember@example.com', recipient_member_id: MEMBER_ID });
    expect(JSON.stringify(mail)).not.toMatch(/Zebra|Quokka/);
  });

  it('keeps the question text out of the audit ledger', async () => {
    const itemId = seedItem();
    await ask(itemId, { body: 'Were you born on the fourteenth of March 1978?' });
    // The ledger is append-only, so rows from earlier cases in this file are
    // still here; pin the row this case wrote by the message it belongs to.
    const messageId = messageRow()!.id as string;
    const conn = readDb();
    const audit = conn.prepare(
      `SELECT metadata_json FROM audit_entries
       WHERE action_type = 'member_message.sent' AND metadata_json LIKE ?`,
    ).get(`%${messageId}%`) as { metadata_json: string };
    conn.close();
    expect(audit).toBeDefined();
    expect(audit.metadata_json).not.toContain('fourteenth');
    expect(audit.metadata_json).toContain('body_length');
  });

  it('refuses a second question while one is still waiting', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const res = await ask(itemId, { subject: 'And another thing' });
    expect(res.status).toBe(422);
    const conn = readDb();
    const count = conn.prepare('SELECT COUNT(*) AS c FROM member_messages').get() as { c: number };
    conn.close();
    expect(count.c).toBe(1);
  });

  it('lets two matters about one member each carry their own question', async () => {
    // The limit is per matter, not per member. Scoping it per member would let
    // one administrator's unrelated question disable the control on another's
    // matter, with a refusal naming a reason that is not true of that item, and
    // nothing bounds how long that lasts.
    const first = seedItem();
    const second = seedItem('admin_loss_recruitment');
    expect((await ask(first)).status).toBe(303);
    expect((await ask(second, { subject: 'A different matter' })).status).toBe(303);
    const conn = readDb();
    const count = conn.prepare('SELECT COUNT(*) AS c FROM member_messages').get() as { c: number };
    conn.close();
    expect(count.c).toBe(2);
  });

  it('drafts the question for the matter, and opens the composer a deep link names', async () => {
    const itemId = seedItem();
    const res = await request(createApp())
      .get(`/admin/work-queue/${itemId}?ask=1`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('About your old footbag.org records');
    expect(res.text).toContain('we match on your date of birth');
    // The draft picks the answer kind the matter actually needs.
    expect(res.text).toContain('value="confirm_birth_date" selected');
    expect(res.text).toContain('<details class="queue-ask-member" open>');
  });

  // A link-help request is raised inside the onboarding wizard, and the page a
  // question is read on is a member surface the wizard gate holds an unfinished
  // registrant out of.
  it('refuses to ask a member who has not finished signing up', async () => {
    const itemId = seedItemFor(PENDING_ID);
    const res = await ask(itemId);
    expect(res.status).toBe(422);
    expect(res.text).toContain('not finished signing up');

    const conn = readDb();
    const count = conn.prepare('SELECT COUNT(*) AS c FROM member_messages').get() as { c: number };
    conn.close();
    expect(count.c).toBe(0);
  });

  it('does not offer the control on the card for such a member', async () => {
    const itemId = seedItemFor(PENDING_ID);
    const res = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    expect(res.text).not.toContain('ask-member');
    expect(res.text).toContain('not finished signing up');
  });

  // A member marked deceased keeps their account and their mailbox until the
  // cleanup pass reaches them, which is a grace period away, so nothing else
  // stops a question being put to them in the meantime.
  it('refuses to ask a member who has died', async () => {
    const itemId = seedItemFor(DECEASED_ID);
    const res = await ask(itemId);
    // Defect caught: an open item is reported closed, so the matter is dropped.
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('already closed');
    expect(res.text).toContain(`/admin/work-queue/${itemId}/link-help/reject`);

    const conn = readDb();
    const count = conn.prepare('SELECT COUNT(*) AS c FROM member_messages').get() as { c: number };
    const mail = conn.prepare(
      'SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ?',
    ).get(DECEASED_ID) as { c: number };
    conn.close();
    expect(count.c).toBe(0);
    expect(mail.c).toBe(0);
  });

  it('does not offer the control on the card for a member who has died', async () => {
    const itemId = seedItemFor(DECEASED_ID);
    const res = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    // The item's own page, with its other actions, is what lacks the control.
    expect(res.text).toContain(`/admin/work-queue/${itemId}/link-help/reject`);
    expect(res.text).not.toContain('ask-member');
  });

  // Defect caught: a restricted member, who cannot sign in, is mailed a question
  // telling them to log in and answer it.
  it('neither offers nor accepts a question to a restricted member', async () => {
    const itemId = seedItemFor(RESTRICTED_ID);
    const card = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    expect(card.text).toContain(`/admin/work-queue/${itemId}/link-help/reject`);
    expect(card.text).not.toContain('ask-member');

    const refused = await ask(itemId);
    expect(refused.status).toBe(422);
    expect(refused.text).not.toContain('already closed');
    expect(refused.text).toContain(`/admin/work-queue/${itemId}/link-help/reject`);
    const conn = readDb();
    const count = conn.prepare('SELECT COUNT(*) AS c FROM member_messages').get() as { c: number };
    conn.close();
    expect(count.c).toBe(0);
    expect(outboxRows()).toEqual([]);
  });

  it('carries a question on any matter naming this member, whatever raised it', async () => {
    // The rule is the person, not the matter: an item naming one signed-up
    // member names somebody who can answer, so a second kind of matter about the
    // same member works without anyone adding it to a list.
    const itemId = seedItem('admin_loss_recruitment');
    expect((await ask(itemId)).status).toBe(303);
  });

  it('refuses a matter that names no single member', async () => {
    // A payout names a Stripe transfer, not a person. There is nobody to ask,
    // and the refusal is structural rather than a task type left off a list.
    const conn = db();
    const itemId = insertWorkQueueItem(conn, {
      entity_type: 'stripe_payout',
      entity_id: 'po_test_nobody',
      task_type: 'payout_failed',
    });
    conn.close();
    const res = await ask(itemId);
    expect(res.status).toBe(422);
    // Defect caught: an open item is reported closed.
    expect(res.text).not.toContain('already closed');
  });

  it('refuses a matter naming a member whose account is gone', async () => {
    const conn = db();
    const itemId = insertWorkQueueItem(conn, {
      entity_id: 'member-who-never-existed',
      task_type: 'member_link_help_request',
    });
    conn.close();
    const res = await ask(itemId);
    expect(res.status).toBe(422);
    // Defect caught: an open item is reported closed.
    expect(res.text).not.toContain('already closed');
  });

  it('refuses an item that is already closed', async () => {
    const itemId = seedItem();
    const conn = db();
    conn.prepare(`UPDATE work_queue_items SET status = 'dismissed' WHERE id = ?`).run(itemId);
    conn.close();
    const res = await ask(itemId);
    expect(res.status).toBe(404);
    // Defect caught: the administrator is not told the matter was already settled.
    expect(res.text).toContain('already closed');
  });

  it('requires a subject, a question and an answer kind', async () => {
    const itemId = seedItem();
    expect((await ask(itemId, { subject: '' })).status).toBe(422);
    expect((await ask(itemId, { body: '' })).status).toBe(422);
    expect((await ask(itemId, { expectedAnswerKind: 'whatever' })).status).toBe(422);
  });

  // Defect caught: markup, a control character or a decomposed accent in what
  // the administrator typed is stored as typed and shown to the member mangled.
  it('stores the subject and question cleaned', async () => {
    const itemId = seedItem();
    const res = await ask(itemId, { subject: DIRTY_SINGLE_LINE, body: DIRTY_MULTI_LINE });
    expect(res.status).toBe(303);
    const row = messageRow()!;
    expect(row.subject).toBe(CLEAN_SINGLE_LINE);
    expect(row.body_text).toBe(CLEAN_MULTI_LINE);
  });

  // Defect caught: a subject or question of markup alone passes the required
  // check on its raw length and is stored empty once cleaned.
  it('refuses a subject or question that is only markup, and writes nothing', async () => {
    const itemId = seedItem();
    expect((await ask(itemId, { subject: '<b> </b>' })).status).toBe(422);
    expect((await ask(itemId, { body: '<p></p>\r\n<br>' })).status).toBe(422);
    const conn = readDb();
    const stored = (conn.prepare('SELECT COUNT(*) AS n FROM member_messages').get() as { n: number }).n;
    conn.close();
    expect(stored).toBe(0);
    expect(outboxRows()).toHaveLength(0);
  });

  it('caps the question length', async () => {
    const itemId = seedItem();
    expect((await ask(itemId, { body: 'x'.repeat(2001) })).status).toBe(422);
    expect((await ask(itemId, { subject: 'x'.repeat(201) })).status).toBe(422);
  });

  // Defect caught: an administrator mistypes one field of a long question, loses
  // all of it, and is offered a different, ready-made question to send instead.
  it('hands back a refused question as typed, open, and sends it once corrected', async () => {
    const itemId = seedItem();
    const typed = 'Which club did you play for in 1994?';
    const refused = await ask(itemId, { subject: '', body: typed, expectedAnswerKind: 'acknowledge' });
    expect(refused.status).toBe(422);
    const form = composerOf(refused.text);
    // The blank subject stays blank: the draft for this matter does not return.
    expect(form).toEqual({ open: true, subject: '', body: typed, kind: 'acknowledge' });

    const sent = await ask(itemId, { subject: 'Your club', body: form.body, expectedAnswerKind: form.kind! });
    expect(sent.status).toBe(303);
    expect(messageRow()).toMatchObject({ subject: 'Your club', body_text: typed, expected_answer_kind: 'acknowledge' });
  });

  it('hands back what arrived as text when the form itself is malformed', async () => {
    const itemId = seedItem();
    const refused = await request(createApp())
      .post(`/admin/work-queue/${itemId}/ask-member`)
      .set('Cookie', adminCookie())
      .type('form')
      .send('subject=One&subject=Two&body=Kept+typed+question&expectedAnswerKind=acknowledge');
    expect(refused.status).toBe(422);
    expect(composerOf(refused.text))
      .toEqual({ open: true, subject: '', body: 'Kept typed question', kind: 'acknowledge' });
  });

  // Defect caught: refusing some other action on the item opens the ask form or
  // empties its draft.
  it('leaves the ask form closed and drafted when another action on the item is refused', async () => {
    const itemId = seedItem();
    const refused = await request(createApp())
      .post(`/admin/work-queue/${itemId}/park`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ note: 'x'.repeat(5000) });
    expect(refused.status).toBe(422);
    expect(composerOf(refused.text)).toMatchObject({
      open: false, subject: 'About your old footbag.org records', kind: 'confirm_birth_date',
    });
  });

  // Defect caught: the page tells the administrator the question itself was
  // emailed, when only a notice to log in was.
  it('confirms a sent question without saying the question goes by email', async () => {
    const itemId = seedItem();
    const sent = await ask(itemId);
    const flash = (sent.get('Set-Cookie') ?? []).find((c) => c.startsWith('footbag_flash='))!.split(';')[0];
    const page = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', `${adminCookie()}; ${flash}`);
    const banner = page.text.match(/<div class="form-success-banner" role="status">([^<]*)<\/div>/)![1];
    expect(banner).toContain('an email telling them to log in and read it');
    expect(banner).not.toContain('goes to the member by email');
  });

  it('is refused to a non-admin and to an unauthenticated caller', async () => {
    const itemId = seedItem();
    const asMember = await request(createApp())
      .post(`/admin/work-queue/${itemId}/ask-member`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ expectedAnswerKind: 'acknowledge', subject: 's', body: 'b' });
    expect(asMember.status).toBe(403);

    const anon = await request(createApp())
      .post(`/admin/work-queue/${itemId}/ask-member`)
      .type('form')
      .send({ expectedAnswerKind: 'acknowledge', subject: 's', body: 'b' });
    expect(anon.status).toBe(302);
  });

  it('rejects a request with no CSRF protection', async () => {
    const itemId = seedItem();
    await expectCsrfReject(createApp(), 'post', `/admin/work-queue/${itemId}/ask-member`, {
      cookie: adminCookie(),
      body: { expectedAnswerKind: 'acknowledge', subject: 's', body: 'b' },
    });
  });
});

describe('the member reads and answers', () => {
  it('shows the question on the member own surface', async () => {
    const itemId = seedItem();
    await ask(itemId, { subject: 'Please check your date of birth' });
    const res = await request(createApp())
      .get(`/members/${MEMBER_SLUG}/questions`)
      .set('Cookie', memberCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Please check your date of birth');
    expect(res.text).not.toContain('Nothing is waiting for you');
  });

  it('is not reachable by another member', async () => {
    const res = await request(createApp())
      .get(`/members/${MEMBER_SLUG}/questions`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(404);
  });

  it('redirects an unauthenticated visitor to sign in', async () => {
    const res = await request(createApp()).get(`/members/${MEMBER_SLUG}/questions`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });

  it('says so plainly when nothing is waiting', async () => {
    const res = await request(createApp())
      .get(`/members/${MEMBER_SLUG}/questions`)
      .set('Cookie', memberCookie());
    expect(res.text).toContain('Nothing is waiting for you');
    expect(res.text).not.toContain('Your answer has been sent');
  });

  it('points the member at the question from their own profile', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const res = await request(createApp())
      .get(`/members/${MEMBER_SLUG}`)
      .set('Cookie', memberCookie());
    expect(res.text).toContain(`/members/${MEMBER_SLUG}/questions`);
  });

  // A park has no clock, so the member's answer is the one thing that can
  // genuinely un-stick the matter. It brings the item back by itself; otherwise
  // the answer arrives and the item sits unread in the parked listing.
  it('brings a parked item back to the working queue when the answer arrives', async () => {
    const itemId = seedItem();
    await ask(itemId);
    await request(createApp())
      .post(`/admin/work-queue/${itemId}/park`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ note: 'Waiting on their answer.' });

    const parked = readDb();
    expect((parked.prepare('SELECT parked_at FROM work_queue_items WHERE id = ?')
      .get(itemId) as { parked_at: string | null }).parked_at).toBeTruthy();
    parked.close();

    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'That date is right.' });
    expect(res.status).toBe(303);

    const after = readDb();
    const row = after.prepare('SELECT parked_at, park_reason, status FROM work_queue_items WHERE id = ?')
      .get(itemId) as { parked_at: string | null; park_reason: string | null; status: string };
    after.close();
    expect(row.parked_at).toBeNull();
    expect(row.park_reason).toBeNull();
    expect(row.status).toBe('open');
  });

  // Defect caught: an answer repeating a field (a hand-made request) records
  // whichever value the code read, or throws, or comes back without the note
  // the member typed.
  it('an answer posting a field twice is refused at 422, keeps the note, and records nothing', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send('dateAnswer=confirm&dateAnswer=correct&note=Kept+typed+note');
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(res.text).toContain('Kept typed note');
    expect(messageRow()!.status).not.toBe('answered');
  });

  it('confirming the date on file records the outcome and leaves it alone', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'That date is right.' });
    expect(res.status).toBe(303);

    const row = messageRow()!;
    expect(row.status).toBe('answered');
    expect(row.outcome).toBe('confirmed');
    expect(row.note_text).toBe('That date is right.');
    expect(row.answered_at).not.toBeNull();

    const conn = readDb();
    const member = conn.prepare('SELECT birth_date FROM members WHERE id = ?')
      .get(MEMBER_ID) as { birth_date: string };
    conn.close();
    expect(member.birth_date).toBe('1978-03-14');
  });

  it('correcting the date writes it through and records the correction', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const before = readDb();
    const auditedBefore = new Set((before.prepare('SELECT id FROM audit_entries').all() as Array<{ id: string }>).map((r) => r.id));
    before.close();
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'correct', birthDay: '9', birthMonth: '12', birthYear: '1974', note: '' });
    expect(res.status).toBe(303);

    expect(messageRow()!.outcome).toBe('corrected');
    const conn = readDb();
    const member = conn.prepare('SELECT birth_date FROM members WHERE id = ?')
      .get(MEMBER_ID) as { birth_date: string };
    conn.close();
    expect(member.birth_date).toBe('1974-12-09');

    // Defect caught: the date the member gave is kept somewhere besides their
    // own record, where it outlives an erasure.
    const trail = readDb();
    const added = (trail.prepare('SELECT id, reason_text, metadata_json FROM audit_entries').all() as
      Array<{ id: string; reason_text: string | null; metadata_json: string }>)
      .filter((r) => !auditedBefore.has(r.id))
      .map((r) => [r.reason_text, r.metadata_json.replace(messageId, '').replace(itemId, '')]);
    trail.close();
    expect(added.length).toBeGreaterThan(0);
    const question = { ...messageRow(), id: null, work_queue_item_id: null };
    expect(JSON.stringify([added, question])).not.toContain('1974');
  });

  // A rejected date must leave the question outstanding, or the member is shut
  // out of answering a question their answer never actually reached.
  it('a date it cannot accept leaves the question open and stores nothing', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'correct', birthDay: '30', birthMonth: '2', birthYear: '2023' });
    expect(res.status).toBe(422);
    expect(messageRow()!.status).toBe('sent');

    const conn = readDb();
    const member = conn.prepare('SELECT birth_date FROM members WHERE id = ?')
      .get(MEMBER_ID) as { birth_date: string };
    conn.close();
    expect(member.birth_date).toBe('1978-03-14');
  });

  // The member is answering a question on a possibly-fraudulent claim. Reading
  // a filled-in date as "the date on file is correct" would hand the reviewing
  // administrator the opposite of what the member meant, with no second chance.
  it('refuses an answer that says confirmed while also entering a date', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, birthDay: '9', birthMonth: '12', birthYear: '1974' });
    expect(res.status).toBe(422);
    expect(messageRow()!.status).toBe('sent');

    const conn = readDb();
    const member = conn.prepare('SELECT birth_date FROM members WHERE id = ?')
      .get(MEMBER_ID) as { birth_date: string };
    conn.close();
    expect(member.birth_date).toBe('1978-03-14');
  });

  it('hands the member back what they typed when the answer is refused', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({
        dateAnswer: 'correct', birthDay: '32', birthMonth: '7', birthYear: '1981',
        note: 'the old record is right',
      });
    expect(res.status).toBe(422);
    expect(res.text).toContain('value="32"');
    expect(res.text).toContain('value="1981"');
    expect(res.text).toContain('<option value="7" selected>July</option>');
    expect(res.text).toContain('the old record is right');
  });

  it('refuses an answer that chooses neither option', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ note: 'I am not sure' });
    expect(res.status).toBe(422);
    expect(messageRow()!.status).toBe('sent');
  });

  // Re-entering the date already on file is a confirmation, whichever box it
  // arrived in, so the administrator is not told it was corrected.
  it('records a re-entry of the same date as a confirmation', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'correct', birthDay: '14', birthMonth: '3', birthYear: '1978' });
    expect(res.status).toBe(303);
    expect(messageRow()!.outcome).toBe('confirmed');
  });

  it('tells the member their answer was received', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const post = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE });
    // The confirmation rides a flash cookie across the redirect, so the
    // follow-up request has to carry it the way a browser would.
    const flash = (post.get('Set-Cookie') ?? [])
      .find((c) => c.startsWith('footbag_flash='))!.split(';')[0];
    const res = await request(createApp())
      .get(`/members/${MEMBER_SLUG}/questions`)
      .set('Cookie', `${memberCookie()}; ${flash}`);
    expect(res.text).toContain('Your answer has been sent');
  });

  // Defect caught: a member who double-clicks, or re-posts from the back
  // button, is shown an error for an answer that went through, or the repeat
  // overwrites the first answer, re-records it, or mails the admin again.
  it('an answer submitted twice reports the first outcome and records nothing again', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const send = (note: string, birthDay = '2'): Test => request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'correct', birthDay, birthMonth: '7', birthYear: '1980', note });
    const flashOf = (res: { get(h: string): string[] | undefined }): string | undefined =>
      (res.get('Set-Cookie') ?? []).find((c) => c.startsWith('footbag_flash='))?.split(';')[0];
    const answerAudits = (): number => {
      const conn = readDb();
      try {
        return (conn.prepare(
          `SELECT COUNT(*) AS n FROM audit_entries
            WHERE action_type = 'member_message.answered'
              AND json_extract(metadata_json, '$.member_message_id') = ?`,
        ).get(messageId) as { n: number }).n;
      } finally {
        conn.close();
      }
    };

    const first = await send('first');
    expect(first.status).toBe(303);
    const firstAnsweredAt = messageRow()!.answered_at;
    const outboxAfterFirst = outboxRows().length;

    const second = await send('first');
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(flashOf(second)).toBeDefined();
    expect(flashOf(second)).toBe(flashOf(first));

    const row = messageRow()!;
    expect(row.note_text).toBe('first');
    expect(row.outcome).toBe('corrected');
    expect(row.answered_at).toBe(firstAnsweredAt);
    expect(answerAudits()).toBe(1);
    expect(outboxRows()).toHaveLength(outboxAfterFirst);
  });

  // Defect caught: an answered question resubmitted with a changed note or a
  // different date is reported as saved while the first answer silently
  // stands, so the member believes the administrator has their correction.
  it('a changed answer to an answered question is refused, and the first answer stands', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const send = (body: Record<string, string>): Test => request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send(body);
    const firstBody = { dateAnswer: 'correct', birthDay: '2', birthMonth: '7', birthYear: '1980', note: 'first' };
    expect((await send(firstBody)).status).toBe(303);
    const answered = messageRow()!;

    for (const changed of [
      { ...firstBody, note: 'second thoughts' },
      { ...firstBody, birthDay: '3' },
      { dateAnswer: 'confirm', note: 'first' },
    ]) {
      const res = await send(changed);
      expect(res.status, JSON.stringify(changed)).toBe(422);
      expect(res.text).toContain('You have already answered this question, so this new answer was not saved.');
    }
    expect(messageRow()).toEqual(answered);
    const conn = readDb();
    const member = conn.prepare('SELECT birth_date FROM members WHERE id = ?').get(MEMBER_ID) as { birth_date: string };
    conn.close();
    expect(member.birth_date).toBe('1980-07-02');
  });

  it('cannot be answered by another member', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const body = { dateAnswer: 'confirm', shownBirthDate: ON_FILE };
    const fromAnother = (): Test => request(createApp())
      .post(`/members/${OTHER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', otherCookie())
      .type('form')
      .send(body);
    expect((await fromAnother()).status).toBe(404);
    expect(messageRow()!.status).toBe('sent');

    // Defect caught: once it is answered, another member is told whether they
    // guessed the answer.
    expect((await answerWith(body)).status).toBe(303);
    expect((await fromAnother()).status).toBe(404);
  });

  // Defect caught: a member opens their own page and reads another member's
  // private question, or another member's date of birth.
  it('shows each member only the question and the date that are theirs', async () => {
    await ask(seedItem(), { subject: 'For the first member', body: 'First private words.' });
    await ask(seedItemFor(OTHER_ID), { subject: 'For the second member', body: 'Second private words.' });

    const first = await memberQuestionsPage();
    const res = await request(createApp()).get(`/members/${OTHER_SLUG}/questions`).set('Cookie', otherCookie());
    expect(res.status).toBe(200);
    const second = res.text;

    for (const own of ['For the first member', 'First private words.', '14 March 1978', ON_FILE]) {
      expect(first).toContain(own);
      expect(second).not.toContain(own);
    }
    for (const own of ['For the second member', 'Second private words.', '20 July 1969', OTHER_ON_FILE]) {
      expect(second).toContain(own);
      expect(first).not.toContain(own);
    }
  });

  // Defect caught: a member sends their answer to another member's address, and
  // the date they typed is written to that other member's record.
  it('is not found, and changes nobody, when the address names another member', async () => {
    await ask(seedItem());
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${OTHER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'correct', birthDay: '9', birthMonth: '12', birthYear: '1974' });
    const conn = readDb();
    const dateOf = (id: string): unknown =>
      (conn.prepare('SELECT birth_date FROM members WHERE id = ?').get(id) as { birth_date: string }).birth_date;
    const dates = [dateOf(MEMBER_ID), dateOf(OTHER_ID)];
    conn.close();
    expect(dates).toEqual([ON_FILE, OTHER_ON_FILE]);
    expect(res.status).toBe(404);
    expect(messageRow()!.status).toBe('sent');
  });

  it('caps the note length', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'x'.repeat(2001) });
    expect(res.status).toBe(422);
    expect(messageRow()!.status).toBe('sent');
  });

  // Defect caught: a script tag in the member's note reaches the stored row and
  // is one template slip away from running in an administrator's browser.
  it('strips markup from an adversarial note before storing it, and the admin surface stays safe', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: '<script>alert(1)</script>Thanks' });
    expect(res.status).toBe(303);
    expect(messageRow()!.note_text).toBe('alert(1)Thanks');

    const page = await request(createApp())
      .get(`/admin/work-queue/${itemId}`)
      .set('Cookie', adminCookie());
    expect(page.status).toBe(200);
    expect(page.text).toContain('alert(1)Thanks');
    expect(page.text).not.toContain('<script>alert');
  });

  // Defect caught: a stored question or note that still holds markup runs in the
  // browser of the member or the administrator who reads it. The markup is put
  // straight into the row, because typed text loses its tags before it is stored.
  it('draws the subject, the question and the note as text on every page that shows them', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    updateDb(`UPDATE member_messages SET subject = '<b>subject</b>', body_text = '<b>question</b>' WHERE id = ?`, messageId);
    const asked = await memberQuestionsPage();
    expect((await answerWith({ dateAnswer: 'confirm', shownBirthDate: ON_FILE })).status).toBe(303);
    updateDb(`UPDATE member_messages SET note_text = '<b>note</b>' WHERE id = ?`, messageId);
    const open = await adminItemPage(itemId);
    updateDb(`UPDATE work_queue_items SET status = 'resolved' WHERE id = ?`, itemId);
    const closed = await adminItemPage(itemId);

    for (const [name, page, parts] of [
      ['member', asked, ['subject', 'question']],
      ['open item', open, ['subject', 'question', 'note']],
      ['closed item', closed, ['subject', 'question', 'note']],
    ] as const) {
      for (const part of parts) {
        expect(page, `${name}: ${part}`).toContain(`&lt;b&gt;${part}&lt;/b&gt;`);
        expect(page, `${name}: ${part}`).not.toContain(`<b>${part}</b>`);
      }
    }
  });

  // Defect caught: control characters, stacked blank lines or a decomposed
  // accent in the note are stored as typed, so the administrator reads mangled
  // text and an identical-looking note compares unequal.
  it('stores the note cleaned: tags, control characters and blank-line runs removed, accents composed', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const res = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: DIRTY_MULTI_LINE });
    expect(res.status).toBe(303);
    expect(messageRow()!.note_text).toBe(CLEAN_MULTI_LINE);
  });

  // Defect caught: the repeat check compares the raw resubmission with the
  // cleaned stored note, so a re-post whose text differs only in what the
  // cleaner removes is refused as a changed answer.
  it('recognises a resubmitted note that cleans to the stored note as the same answer', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    const send = (note: string): Test => request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note });
    expect((await send(DIRTY_MULTI_LINE)).status).toBe(303);
    const answered = messageRow();
    const again = await send(DIRTY_MULTI_LINE.replace('\r\n\r\n\r\n\r\n\r\n', '\n\n\n'));
    expect(again.status).toBe(303);
    expect(messageRow()).toEqual(answered);
  });
});

describe('the member sees the date they are asked to confirm', () => {
  const NO_DATE = 'There is no date of birth on your account. Enter it below.';

  // Defect caught: a member confirms a date they were never shown, so a wrong
  // one is confirmed as right.
  it('prints the date on file in the confirming choice, and nowhere outside that page', async () => {
    const itemId = seedItem();
    await ask(itemId);
    expect(await memberQuestionsPage()).toMatch(
      /value="confirm"\s*\/>\s*The date on my account, 14 March 1978, is correct\s*<\/label>/,
    );

    const messageId = messageRow()!.id as string;
    const { logger } = await import('../../src/config/logger');
    const spies = (['debug', 'info', 'warn'] as const).map((level) => vi.spyOn(logger, level));
    const res = await answerWith({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: '' });
    const logged = spies.flatMap((spy) => spy.mock.calls);
    spies.forEach((spy) => spy.mockRestore());
    expect(res.status).toBe(303);
    const conn = readDb();
    const audits = conn.prepare(
      `SELECT * FROM audit_entries WHERE json_extract(metadata_json, '$.member_message_id') = ?`,
    ).all(messageId) as Array<{ reason_text: string | null; metadata_json: string }>;
    const mail = conn.prepare('SELECT * FROM outbox_emails').all() as
      Array<{ subject: string; body_text: string | null }>;
    conn.close();
    expect(audits).toHaveLength(2);
    expect(mail).toHaveLength(1);
    const elsewhere = JSON.stringify([audits, mail, logged, res.get('Set-Cookie')]);
    expect(elsewhere).not.toMatch(/1978-03-14|14(\s|%20)March/);
    // Nor in pieces: the year alone gives it away. Ids are left out, because
    // their random characters could spell it.
    const words = [
      ...audits.map((a) => [a.reason_text, a.metadata_json.replace(messageId, '').replace(itemId, '')]),
      ...mail.map((m) => [m.subject, m.body_text]),
    ];
    expect(JSON.stringify(words)).not.toContain('1978');
  });

  it('prints no date on a question that only wants a reply', async () => {
    const itemId = seedItem();
    await ask(itemId, { expectedAnswerKind: 'acknowledge', subject: 'Hello' });
    const page = await memberQuestionsPage();
    expect(page).toContain('Hello');
    expect(page).not.toMatch(/14 March 1978|dateAnswer/);
  });

  // Defect caught: a member with no date on file is offered a date to confirm,
  // and the administrator reads that a date which does not exist is right.
  it('with no date on file offers only entering one, refuses a forced confirmation, and takes the date', async () => {
    updateDb('UPDATE members SET birth_date = NULL WHERE id = ?', MEMBER_ID);
    const itemId = seedItem();
    await ask(itemId);
    const page = await memberQuestionsPage();
    expect(page).toContain('name="dateAnswer" value="correct"');
    expect(page).not.toContain('value="confirm"');
    expect(page).not.toContain('if you chose the second option');

    const forced = await answerWith({ dateAnswer: 'confirm', note: 'kept note' });
    expect(forced.status).toBe(422);
    expect(forced.text).toContain(NO_DATE);
    expect(forced.text).toContain('kept note');
    expect(messageRow()!.status).toBe('sent');

    // The one choice left comes chosen, so sending the page back with a date works.
    expect(forced.text).toMatch(/value="correct" checked/);
    const empty = await answerWith({ dateAnswer: 'correct', birthDay: '', birthMonth: '', birthYear: '' });
    expect(empty.status).toBe(422);
    expect(empty.text).toContain(NO_DATE);
    const entered = await answerWith({ dateAnswer: 'correct', birthDay: '9', birthMonth: '12', birthYear: '1974' });
    expect(entered.status).toBe(303);
    const conn = readDb();
    const member = conn.prepare('SELECT birth_date FROM members WHERE id = ?').get(MEMBER_ID);
    conn.close();
    expect(member).toEqual({ birth_date: '1974-12-09' });
  });

  // Defect caught: a confirmation that went through is reported as refused when
  // sent again, because the date has since gone from the account.
  it('still recognises a repeated confirmation once the date is no longer on file', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const body = { dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'Right.' };
    expect((await answerWith(body)).status).toBe(303);
    const answered = messageRow()!;
    updateDb('UPDATE members SET birth_date = NULL WHERE id = ?', MEMBER_ID);
    expect((await answerWith(body)).status).toBe(303);
    expect(messageRow()).toEqual(answered);
  });

  const CHANGED = 'The date of birth on your account has changed since this page was shown. Check it and answer again.';
  const shownDateOn = (html: string): string => html.match(/name="shownBirthDate" value="([^"]*)"/)![1];
  const CONFIRM_CHOSEN = /value="confirm" checked/;

  // Defect caught: a member confirms the date an old page showed, and the
  // administrator reads that the different date now on file is right.
  it('refuses a confirmation of a date that has changed since the page was shown, and takes one of the new date', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const shown = shownDateOn(await memberQuestionsPage());
    updateDb(`UPDATE members SET birth_date = '1979-05-06' WHERE id = ?`, MEMBER_ID);

    const refused = await answerWith({ dateAnswer: 'confirm', shownBirthDate: shown, note: 'kept note' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain(CHANGED);
    expect(refused.text).toContain('6 May 1979');
    expect(refused.text).not.toContain('14 March 1978');
    expect(refused.text).toContain('kept note');
    expect(refused.text).not.toMatch(CONFIRM_CHOSEN);
    expect(messageRow()!.status).toBe('sent');

    const again = await answerWith({ dateAnswer: 'confirm', shownBirthDate: shownDateOn(refused.text), note: 'kept note' });
    expect(again.status).toBe(303);
    expect(messageRow()).toMatchObject({ status: 'answered', outcome: 'confirmed' });
  });

  it('refuses a confirmation that does not say which date was shown', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const refused = await answerWith({ dateAnswer: 'confirm', note: '' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain(CHANGED);
    expect(messageRow()!.status).toBe('sent');
  });

  // Defect caught: a refusal for another reason redraws the page with the new
  // date already confirmed, so the member's next click confirms it unread.
  it('leaves the confirming choice chosen after a refusal only while the date shown still stands', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const tooLong = { dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'x'.repeat(2001) };
    expect((await answerWith(tooLong)).text).toMatch(CONFIRM_CHOSEN);
    // The same choice comes back when the form itself arrives malformed.
    const malformed = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageRow()!.id as string}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send(`dateAnswer=confirm&shownBirthDate=${ON_FILE}&note=One&note=Two`);
    expect(malformed.status).toBe(422);
    expect(malformed.text).toMatch(CONFIRM_CHOSEN);
    updateDb(`UPDATE members SET birth_date = '1979-05-06' WHERE id = ?`, MEMBER_ID);
    const refused = await answerWith(tooLong);
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('6 May 1979');
    expect(refused.text).not.toMatch(CONFIRM_CHOSEN);
  });

  // Defect caught: a question written in paragraphs reaches the member as one
  // run-on block.
  it('keeps the paragraph breaks of the question', async () => {
    const itemId = seedItem();
    await ask(itemId, { body: 'First point.\r\n\r\nSecond point.' });
    // The class is the one whose style keeps line breaks.
    expect(await memberQuestionsPage())
      .toContain('<p class="queue-question-body">First point.\n\nSecond point.</p>');
  });
});

describe('the administrator sees the answer on the item they asked from', () => {
  const ANSWERED = {
    subject: 'Please check your date of birth', body: 'Is the date we hold right?',
    outcome: 'Confirmed the date on file is right', note: 'Yes that is right.',
  };

  // Defect caught: the answer an administrator asked for vanishes from the open
  // item the moment the member is restricted or marked deceased.
  it.each([
    ['restricted', `restricted_at = '2026-01-05T00:00:00.000Z', restricted_by = '${ADMIN_ID}', restriction_reason = 'Abusive messages'`],
    ['marked deceased', `is_deceased = 1, deceased_at = '2026-01-05T00:00:00.000Z'`],
  ])('keeps the exchange, without the ask form, once the member is %s', async (_state, change) => {
    const itemId = seedItem();
    await ask(itemId, { subject: ANSWERED.subject, body: ANSWERED.body });
    expect((await answerWith({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: ANSWERED.note })).status).toBe(303);
    expect(await adminItemPage(itemId)).toContain('ask-member');

    updateDb(`UPDATE members SET ${change} WHERE id = ?`, MEMBER_ID);
    const page = await adminItemPage(itemId);
    for (const part of Object.values(ANSWERED)) expect(page).toContain(part);
    expect(page).not.toContain('ask-member');
  });

  // Defect caught: a question of several lines, or the member's reply, is drawn
  // with its later lines pushed in or run together.
  it.each([['open'], ['closed']])('shows the lines of the question and the note as written on the %s item', async (state) => {
    const itemId = seedItem();
    await ask(itemId, { body: 'First line.\r\nSecond line.\r\n\r\nLast line.' });
    expect((await answerWith({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'Yes.\r\n\r\nIt is.\r\nThanks.' })).status)
      .toBe(303);
    if (state === 'closed') updateDb(`UPDATE work_queue_items SET status = 'resolved' WHERE id = ?`, itemId);
    const page = await adminItemPage(itemId);
    expect([...page.matchAll(/<p class="queue-question-body">([^<]*)<\/p>/g)].map((m) => m[1]))
      .toEqual(['First line.\nSecond line.\n\nLast line.', 'Yes.\n\nIt is.\nThanks.']);
  });

  // Defect caught: one row says the item has waited a day and its question two.
  it('never says a question is older than the item it was asked from', async () => {
    const itemId = seedItem();
    await ask(itemId);
    const { adminWorkQueueService } = await import('../../src/services/adminWorkQueueService');
    const nowMs = Date.parse('2026-03-10T12:00:00.000Z');
    for (let hours = 0; hours <= 100; hours += 1) {
      const at = new Date(nowMs - hours * 3_600_000).toISOString();
      updateDb('UPDATE work_queue_items SET opened_at = ? WHERE id = ?', at, itemId);
      updateDb('UPDATE member_messages SET sent_at = ?', at);
      const row = adminWorkQueueService
        .getAdminWorkQueuePage({ adminMemberId: ADMIN_ID, nowMs, kind: 'waiting' })
        .content.rows.find((r) => r.id === itemId)!;
      const waited = Number(row.waitingLabel.match(/^waiting (\d+) days?$/)![1]);
      const asked = Number(row.questionLabel!.match(/^asked the member (?:less than a day|(\d+) days?) ago,/)![1] ?? 0);
      expect(asked, `${hours} hours: ${row.waitingLabel}, ${row.questionLabel}`).toBeLessThanOrEqual(waited);
    }
  });

  // Defect caught: the queue list hides that an item is blocked on the member,
  // or that the answer the administrator waits for has come.
  it('says on the queue list whether the latest question is waiting or answered', async () => {
    const itemId = seedItem();
    const plain = seedItem();
    await ask(itemId);
    const first = messageRow()!.id as string;
    const { adminWorkQueueService } = await import('../../src/services/adminWorkQueueService');
    const nowMs = Date.parse('2026-03-10T12:00:00.000Z');
    const labelOf = (id: string): string | null => adminWorkQueueService
      .getAdminWorkQueuePage({ adminMemberId: ADMIN_ID, nowMs, kind: 'waiting' })
      .content.rows.find((r) => r.id === id)!.questionLabel;
    const sentAt = (iso: string, id: string): void =>
      updateDb('UPDATE member_messages SET sent_at = ? WHERE id = ?', iso, id);

    sentAt('2026-03-10T09:00:00.000Z', first);
    expect(labelOf(itemId)).toBe('asked the member less than a day ago, no answer yet');
    // A day counts once 24 hours have passed, whatever the date says.
    sentAt('2026-03-09T12:00:00.001Z', first);
    expect(labelOf(itemId)).toBe('asked the member less than a day ago, no answer yet');
    sentAt('2026-03-09T12:00:00.000Z', first);
    expect(labelOf(itemId)).toBe('asked the member 1 day ago, no answer yet');
    sentAt('2026-03-07T09:00:00.000Z', first);
    expect(labelOf(itemId)).toBe('asked the member 3 days ago, no answer yet');
    expect(labelOf(plain)).toBeNull();

    expect((await answerWith({ dateAnswer: 'confirm', shownBirthDate: ON_FILE }, first)).status).toBe(303);
    expect(labelOf(itemId)).toBe('the member has answered');

    // The question sent last is the one that counts, and the higher id on a tie.
    updateDb(`UPDATE member_messages SET id = 'mmsg_a' WHERE id = ?`, first);
    expect((await ask(itemId, { subject: 'One more thing' })).status).toBe(303);
    updateDb(`UPDATE member_messages SET id = 'mmsg_b', sent_at = '2026-03-08T09:00:00.000Z' WHERE status = 'sent'`);
    expect(labelOf(itemId)).toBe('asked the member 2 days ago, no answer yet');
    sentAt('2026-03-08T09:00:00.000Z', 'mmsg_a');
    expect(labelOf(itemId)).toBe('asked the member 2 days ago, no answer yet');
    sentAt('2026-03-09T09:00:00.000Z', 'mmsg_a');
    expect(labelOf(itemId)).toBe('the member has answered');

    const list = await request(createApp()).get('/admin/work-queue?kind=waiting').set('Cookie', adminCookie());
    const row = list.text.split('<div class="admin-queue-row">').find((r) => r.includes(itemId))!;
    expect(row).toContain('the member has answered');
    expect(row).not.toContain('Q Member');
  });

  it('shows the question as waiting, then the answer when it comes back', async () => {
    const itemId = seedItem();
    await ask(itemId);

    const waiting = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    expect(waiting.text).toContain('Waiting on the member since');

    const messageId = messageRow()!.id as string;
    await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'Yes that is right.' });

    const answered = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    expect(answered.text).toContain('Confirmed the date on file is right');
    expect(answered.text).toContain('Yes that is right.');
    expect(answered.text).not.toContain('Waiting on the member since');
  });

  // Defect caught: a question that only wants reading cannot be settled, so the
  // member is chased on every page for good, or the administrator never learns
  // that it was read.
  it('records an acknowledgement, shows it to the administrator, and ends the member\'s banner', async () => {
    const itemId = seedItem();
    await ask(itemId, { expectedAnswerKind: 'acknowledge' });
    const messageId = messageRow()!.id as string;
    const member = new Browser(createApp()).signedInAs({ id: MEMBER_ID });
    const bannerShown = async () => /flash-action"[^>]*>[^<]*<a href="\/members\/q_member"/.test((await member.visit('/clubs')).html);
    expect(await bannerShown()).toBe(true);
    expect(await adminItemPage(itemId)).not.toContain('Read it');

    const page = await member.visit(`/members/${MEMBER_SLUG}/questions`);
    await member.submit(theForm(page, `/members/${MEMBER_SLUG}/questions/${messageId}/answer`));
    expect(messageRow()).toMatchObject({ id: messageId, status: 'answered', outcome: 'acknowledged' });
    expect(await adminItemPage(itemId)).toContain('Read it');
    expect(await bannerShown()).toBe(false);
  });

  it('offers the ask control on any matter naming a signed-up member', async () => {
    const itemId = seedItem('admin_loss_recruitment');
    const res = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    expect(res.text).toContain(`/admin/work-queue/${itemId}/ask-member`);
  });

  it('offers no ask control on a matter that names no single member', async () => {
    // The card and the send path answer the same question by asking the same
    // code, so a control cannot render on a matter the send path then refuses.
    const conn = db();
    const itemId = insertWorkQueueItem(conn, {
      entity_type: 'reconciliation_issue',
      entity_id: 'recon-nobody',
      task_type: 'reconciliation_discrepancy',
    });
    conn.close();
    const res = await request(createApp())
      .get(`/admin/work-queue/${itemId}`).set('Cookie', adminCookie());
    expect(res.text).toContain('recon-nobody');
    expect(res.text).not.toContain(`/admin/work-queue/${itemId}/ask-member`);
  });
});

describe('closing the item ends the question', () => {
  const close = (itemId: string): Test => request(createApp())
    .post(`/admin/work-queue/${itemId}/dismiss`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({ note: 'Settled another way.' });
  const answer = (messageId: string): Test => request(createApp())
    .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
    .set('Cookie', memberCookie())
    .type('form')
    .send({ dateAnswer: 'correct', birthDay: '2', birthMonth: '7', birthYear: '1980', note: 'too late' });
  const memberPage = async (path: string): Promise<string> =>
    (await request(createApp()).get(`/members/${MEMBER_SLUG}${path}`).set('Cookie', memberCookie())).text;
  const questionsLink = `/members/${MEMBER_SLUG}/questions`;

  // Defect caught: an administrator closes the matter and the member goes on
  // being told to answer it, or answers it and has their birth date changed for
  // a matter already settled.
  it('takes the question off the member pages and refuses a late answer, saving nothing', async () => {
    const itemId = seedItem('website_problem_report');
    await ask(itemId);
    const asked = messageRow()!;
    // Seen while the question waits, so its absence afterwards means something.
    // The banner is drawn on every page but the member's own dashboard.
    expect(await memberPage('')).toContain(questionsLink);
    expect(await memberPage('/edit')).toContain('flash-action');
    expect(await memberPage('/questions')).toContain(asked.subject as string);

    expect((await close(itemId)).status).toBe(303);

    expect(await memberPage('')).not.toContain(questionsLink);
    expect(await memberPage('/edit')).not.toContain('flash-action');
    expect(await memberPage('/questions')).not.toContain(asked.subject as string);

    const res = await answer(asked.id as string);
    expect(res.status).toBe(422);
    expect(res.text).toContain('This question has been closed, so your answer was not saved.');
    // The question itself stays on record exactly as it was asked.
    expect(messageRow()).toEqual(asked);
    const conn = readDb();
    const member = conn.prepare('SELECT birth_date FROM members WHERE id = ?').get(MEMBER_ID) as { birth_date: string };
    conn.close();
    expect(member.birth_date).toBe('1978-03-14');
  });

  // Defect caught: only a dismissed item ends its question, so a member goes on
  // being asked about a matter an administrator settled with a decision.
  it('ends the question of an item settled with a decision too', async () => {
    const itemId = seedItem('website_problem_report');
    await ask(itemId);
    const asked = messageRow()!;
    const settled = await request(createApp())
      .post(`/admin/work-queue/${itemId}/resolve`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ decision_label: 'bug_filed', resolution_note: '123' });
    expect(settled.status).toBe(303);
    const conn = readDb();
    const item = conn.prepare('SELECT status FROM work_queue_items WHERE id = ?').get(itemId);
    conn.close();
    expect(item).toEqual({ status: 'resolved' });

    expect(await memberPage('')).not.toContain(questionsLink);
    expect(await memberPage('/edit')).not.toContain('flash-action');
    expect(await memberPage('/questions')).not.toContain(asked.subject as string);
    expect((await answer(asked.id as string)).status).toBe(422);
    expect(messageRow()).toEqual(asked);
  });

  // Defect caught: setting an item aside is taken for closing it, so the member
  // can no longer give the answer the parked item is waiting for.
  it('leaves the question of a parked item waiting and answerable', async () => {
    const itemId = seedItem('website_problem_report');
    await ask(itemId);
    await request(createApp())
      .post(`/admin/work-queue/${itemId}/park`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ note: 'Waiting on their answer.' });

    expect(await memberPage('')).toContain(questionsLink);
    expect((await answer(messageRow()!.id as string)).status).toBe(303);
    expect(messageRow()).toMatchObject({ status: 'answered', note_text: 'too late' });
  });

  // Defect caught: closing the item loses or alters the answer it was closed on.
  it('keeps an answer given before the item closed', async () => {
    const itemId = seedItem('website_problem_report');
    await ask(itemId);
    await answer(messageRow()!.id as string);
    const answered = messageRow()!;
    expect(answered.status).toBe('answered');

    expect((await close(itemId)).status).toBe(303);

    expect(messageRow()).toEqual(answered);
    // Their own answer sent again is still their first answer, not a refusal.
    expect((await answer(answered.id as string)).status).toBe(303);
  });

  // Defect caught: closing the item hides from every administrator what the
  // member was asked and what they said, or starts showing their own request.
  it('shows the question and the answer on the closed item, with nothing to act on', async () => {
    const itemId = seedItem('website_problem_report');
    await ask(itemId, { subject: 'Which browser?', body: 'What were you using?' });
    await answer(messageRow()!.id as string);
    await close(itemId);

    const page = await adminItemPage(itemId);
    for (const part of ['Which browser?', 'What were you using?', 'Corrected the date', 'too late']) {
      expect(page).toContain(part);
    }
    expect(page.match(/(Asked|Answered) \d{4}-\d\d-\d\d/g)).toHaveLength(2);
    expect(page).not.toContain('Closed before the member answered.');
    expect(page).not.toContain('ask-member');
    expect(page).not.toContain('Original request text.');
  });

  // Defect caught: a closed item leaves its unanswered question looking as if
  // the member might still reply.
  it('says on the closed item that the member had not answered', async () => {
    const itemId = seedItem('website_problem_report');
    await ask(itemId, { subject: 'Which browser?' });
    expect(await adminItemPage(itemId)).not.toContain('Closed before the member answered.');
    await close(itemId);
    const page = await adminItemPage(itemId);
    expect(page).toContain('Which browser?');
    expect(page).toContain('Closed before the member answered.');
  });
});

describe('erasure clears the words and keeps the rows', () => {
  function purgeFixture(): void {
    const conn = db();
    insertLegacyMember(conn, { legacy_member_id: LEGACY_ID });
    conn.close();
  }

  it('the account purge clears subject, question and note', async () => {
    purgeFixture();
    const itemId = seedItem();
    await ask(itemId);
    const messageId = messageRow()!.id as string;
    await request(createApp())
      .post(`/members/${MEMBER_SLUG}/questions/${messageId}/answer`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ dateAnswer: 'confirm', shownBirthDate: ON_FILE, note: 'my private words' });

    const svc = (await import('../../src/services/memberService')).memberService;
    const conn = db();
    conn.prepare('UPDATE members SET deleted_at = ? WHERE id = ?')
      .run('2026-01-01T00:00:00.000Z', MEMBER_ID);
    conn.close();
    await svc.purgeAccountPII(MEMBER_ID);

    const row = messageRow()!;
    expect(row.subject).toBeNull();
    expect(row.body_text).toBeNull();
    expect(row.note_text).toBeNull();
    // The row itself survives, so the queue item's trail keeps its shape.
    expect(row.id).toBe(messageId);
    expect(row.status).toBe('answered');

    // Defect caught: the item draws an empty subject, or the cleared words.
    const page = await adminItemPage(itemId);
    expect(page).toContain('Confirmed the date on file is right');
    expect(page).not.toContain('my private words');
    expect(page.slice(page.indexOf('queue-member-question')).split('</section>')[0])
      .not.toMatch(/<strong>\s*<\/strong>|<p[^>]*>\s*<\/p>|null/);
  });

  // Defect caught: what an administrator asked a member who has since died, and
  // what the member answered, is kept after their contact details are cleared;
  // or the same run clears a living member's words.
  it('the cleanup job clears a deceased member\'s question and answer after the grace period, and no living member\'s', async () => {
    const conn = db();
    const dying = { id: 'q-dying-001', slug: 'q_dying' };
    insertMember(conn, { ...dying, display_name: 'Q Dying', login_email: 'qdying@example.com' });
    conn.close();
    const app = createApp();
    const askAndAnswer = async (who: { id: string; slug: string }, words: string) => {
      await ask(seedItemFor(who.id), {
        expectedAnswerKind: 'acknowledge', subject: `${words} subject`, body: `${words} question`,
      });
      const browser = new Browser(app).signedInAs(who);
      const page = await browser.visit(`/members/${who.slug}/questions`);
      await browser.submit(theForm(page, `/members/${who.slug}/questions/${wordsOf(who.id).id}/answer`), {
        note: `${words} note`,
      });
    };
    const wordsOf = (memberId: string) => {
      const read = readDb();
      try {
        return theOnlyRow<Record<string, unknown>>(read, rowPin('member_messages', 'recipient_member_id = ?', [memberId]));
      } finally {
        read.close();
      }
    };
    await askAndAnswer(dying, 'dying');
    await askAndAnswer({ id: OTHER_ID, slug: OTHER_SLUG }, 'living');
    const answered = wordsOf(dying.id);
    expect(answered).toMatchObject({
      subject: 'dying subject', body_text: 'dying question', note_text: 'dying note', status: 'answered',
    });
    const living = wordsOf(OTHER_ID);
    expect(living).toMatchObject({ subject: 'living subject', body_text: 'living question', note_text: 'living note' });

    const admin = new Browser(app).signedInAs({ id: ADMIN_ID }, 'admin');
    const asked = await admin.submit(theForm(await admin.visit(`/admin/members/${dying.id}`), `/admin/members/${dying.id}/deceased`));
    await admin.submit(theForm(asked, `/admin/members/${dying.id}/deceased/confirm`));

    const { runRegistryJobNow } = await import('../../src/testkit/runRegistryJob');
    const cleanUp = async (daysOn: number) => expect(
      await runRegistryJobNow('SYS_Cleanup_Soft_Deleted_Records', { now: new Date(isoDaysFromNow(daysOn)) }),
    ).toMatchObject({ status: 'ran' });
    // Thirty days is the default grace period, kept in case of a wrong marking.
    await cleanUp(29);
    expect(wordsOf(dying.id)).toEqual(answered);
    await cleanUp(31);
    expect(wordsOf(dying.id)).toMatchObject({
      id: answered.id, status: 'answered', subject: null, body_text: null, note_text: null,
    });
    expect(wordsOf(OTHER_ID)).toEqual(living);
  });
});
