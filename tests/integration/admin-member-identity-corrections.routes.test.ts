/**
 * An administrator puts right who can log in to a member's account and which
 * old records it holds: replacing a login email for a member who has lost the
 * old mailbox, sending a password reset link to a member who cannot log in
 * because mail to their address was stopped, and undoing claims that were never
 * theirs. Each case goes
 * through the rendered forms and then follows the member, their mail and anyone
 * still holding an old session or link.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { expectLoggedError } from '../setup-env';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import {
  insertMember, insertLegacyMember, insertHistoricalPerson, insertMemberTierGrant, insertBarredEmailHash,
  insertMailingList, insertMailingListSubscription, insertEvent, insertDiscipline, insertRegistration,
  insertResultEntry, insertResultParticipant, insertAuditEntry, createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7614');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let claims: typeof import('../../src/services/identityAccessService').identityAccessService;
let hashOf: (address: string) => string;
let adminId: string;
let otherAdminId: string;
let admin: Browser;
let otherAdmin: Browser;

const PASSWORD = 'the first pass phrase';
const NEW_PASSWORD = 'an entirely new phrase';

beforeAll(async () => {
  db = createTestDb(dbPath);
  adminId = insertMember(db, { slug: 'id_admin', login_email: 'id-admin@example.com', is_admin: 1 });
  otherAdminId = insertMember(db, { slug: 'id_admin_two', login_email: 'id-admin-two@example.com', is_admin: 1 });
  app = (await importApp())();
  const sesMod = await import('../../src/adapters/sesAdapter');
  sesMod.getSesAdapter();
  ses = sesMod.getStubSesAdapterForTests()!;
  claims = (await import('../../src/services/identityAccessService')).identityAccessService;
  hashOf = (await import('../../src/lib/barredEmailHash')).barredEmailHash;
  admin = new Browser(app).signedInAs({ id: adminId }, 'admin');
  otherAdmin = new Browser(app).signedInAs({ id: otherAdminId }, 'admin');
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const recordOf = (id: string) => `/admin/members/${id}`;
const row = (id: string) => db.prepare('SELECT * FROM members WHERE id = ?').get(id) as Record<string, unknown>;
const auditsOf = (id: string, action: string) => db.prepare(
  'SELECT * FROM audit_entries WHERE entity_id = ? AND action_type = ?',
).all(id, action) as Array<Record<string, unknown>>;
const queuedFor = (id: string, template: string) => (db.prepare(
  'SELECT recipient_email FROM outbox_emails WHERE recipient_member_id = ? AND template_key = ?',
).all(id, template) as Array<{ recipient_email: string }>).map((r) => r.recipient_email).sort();

describe('replacing a login email', () => {
  const formOf = async (browser: Browser, id: string) => theForm(await browser.visit(recordOf(id)), `${recordOf(id)}/login-email`);
  const review = async (id: string, email: string) => admin.submit(await formOf(admin, id), {
    login_email: email, reason: 'Lost the old mailbox; confirmed by phone.',
  });
  const confirmForm = (page: Page, id: string) => theForm(page, `${recordOf(id)}/login-email/confirm`);

  async function logIn(browser: Browser, email: string, password: string): Promise<Page> {
    return browser.submit(theForm(await browser.visit('/login'), '/login'), { email, password });
  }
  async function resetLinkFor(email: string): Promise<string> {
    const browser = new Browser(app);
    await browser.submit(theForm(await browser.visit('/password/forgot'), '/password/forgot'), { email });
    const links = ses.sentMessages.filter((m) => m.to.toLowerCase() === email)
      .flatMap((m) => [...m.bodyText.matchAll(/https?:\/\/[^\s/]+(\/password\/reset\?t=[\w-]+)/g)].map((x) => x[1]));
    expect(links, `one reset link mailed to ${email}`).toHaveLength(1);
    return links[0];
  }
  const passwordForms = (page: Page) => formsOn(page.html).filter((f) => f.fields.some((x) => x.type === 'password'));

  // Defect caught: whoever holds the old mailbox, an open session or an old
  // reset link keeps the account; the member cannot get in at the new address;
  // or one of the two addresses is never told.
  it('moves the account to the new address and shuts the old one out', async () => {
    const [oldEmail, newEmail] = ['lost-mailbox@example.com', 'found-mailbox@example.com'];
    const id = insertMember(db, {
      slug: 'lost_mailbox', login_email: oldEmail, password_hash: await hashTestPassword(PASSWORD),
    });
    const list = insertMailingList(db, { slug: 'moved-list' });
    insertMailingListSubscription(db, { member_id: id, list_slug: list, status: 'bounced' });
    const intruder = new Browser(app);
    expect((await logIn(intruder, oldEmail, PASSWORD)).path).toBe('/members/lost_mailbox');
    const oldLink = await resetLinkFor(oldEmail);
    expect(passwordForms(await new Browser(app).visit(oldLink))).toHaveLength(1);
    db.prepare("UPDATE members SET email_status = 'bounced' WHERE id = ?").run(id);

    const preview = await review(id, ` ${newEmail} `);
    expect(preview.status).toBe(200);
    expect(preview.html).toContain(oldEmail);
    expect(preview.html).toContain(newEmail);
    expect(row(id).login_email).toBe(oldEmail);

    const done = await admin.submit(confirmForm(preview, id));
    expect([done.status, done.path]).toEqual([200, recordOf(id)]);
    expect(done.html).toContain('form-success-banner');
    expect(row(id)).toMatchObject({ login_email: newEmail, login_email_normalized: newEmail, email_status: 'ok' });
    expect(db.prepare('SELECT status FROM mailing_list_subscriptions WHERE member_id = ?').get(id))
      .toEqual({ status: 'subscribed' });

    expect((await intruder.visit('/members/lost_mailbox/edit/password')).path).toBe('/login');
    expect(passwordForms(await new Browser(app).visit(oldLink))).toEqual([]);
    const shutOut = new Browser(app);
    await logIn(shutOut, oldEmail, PASSWORD);
    expect(shutOut.hasSession()).toBe(false);

    expect(queuedFor(id, 'login_email_changed')).toEqual([newEmail, oldEmail].sort());
    const bodies = db.prepare(
      "SELECT subject || body_text AS text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'login_email_changed'",
    ).all(id) as Array<{ text: string }>;
    const audit = auditsOf(id, 'member.login_email_replaced');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_member_id: adminId, reason_text: 'Lost the old mailbox; confirmed by phone.' });
    for (const text of [...bodies.map((b) => b.text), JSON.stringify(audit[0])]) {
      expect(text).not.toContain(oldEmail);
      expect(text).not.toContain(newEmail);
    }

    const member = new Browser(app);
    const newLink = await resetLinkFor(newEmail);
    await member.submit(theForm(await member.visit(newLink), newLink), { newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    expect((await logIn(member, newEmail, NEW_PASSWORD)).path).toBe('/members/lost_mailbox');
  });

  // Defect caught: whoever holds the old mailbox of an account never verified
  // opens the verification link still unused there and is logged in.
  it('kills a verification link left unused in the old mailbox', async () => {
    const id = insertMember(db, { slug: 'never_verified', login_email: 'never-verified@example.com' });
    db.prepare('UPDATE members SET email_verified_at = NULL WHERE id = ?').run(id);
    const { accountTokenService } = await import('../../src/services/accountTokenService');
    const { rawToken } = accountTokenService.issueToken({ memberId: id, tokenType: 'email_verify', ttlHours: 24 });
    await admin.submit(confirmForm(await review(id, 'to-be-verified@example.com'), id));
    expect(row(id).login_email).toBe('to-be-verified@example.com');

    const oldMailbox = new Browser(app);
    await oldMailbox.visit(`/verify?t=${rawToken}`);
    expect(oldMailbox.hasSession()).toBe(false);
    expect(row(id).email_verified_at).toBeNull();
  });

  // Defect caught: two accounts share an address, an expelled person's address
  // gets back in, or an account nobody can reach is stored.
  it('refuses an address nobody should hold, keeping what was typed, and says why beside the box', async () => {
    const id = insertMember(db, { slug: 'refused_email', login_email: 'refused-email@example.com' });
    insertMember(db, { slug: 'holds_it', login_email: 'taken@example.com' });
    insertMember(db, {
      slug: 'leaving_member', login_email: 'leaving@example.com', deleted_at: new Date().toISOString(),
    });
    insertBarredEmailHash(db, hashOf('expelled@example.com'));
    const before = row(id);
    for (const email of ['not an address', 'nobody@localhost', 'TAKEN@example.com', 'leaving@example.com', 'expelled@example.com']) {
      const refused = await review(id, email);
      expect(refused.status, email).toBe(422);
      const form = theForm(refused, `${recordOf(id)}/login-email`);
      expect(form.fields.find((f) => f.name === 'login_email')?.value, email).toBe(email);
      expect(refused.html, email).toMatch(/id="login_email"[^>]*\/>\s*<p class="form-field-error"/);
    }
    const unexplained = await formOf(admin, id);
    for (const action of [unexplained.action, `${unexplained.action}/confirm`]) {
      const refused = await admin.submit({ ...unexplained, action }, { login_email: 'spare@example.com', reason: '<b></b>' });
      expect(refused.status, `no reason: ${action}`).toBe(422);
    }
    expect(row(id)).toEqual(before);
    expect(auditsOf(id, 'member.login_email_replaced')).toEqual([]);

    // The address is taken between the review and the final button.
    const preview = await review(id, 'free-for-now@example.com');
    insertMember(db, { slug: 'got_there_first', login_email: 'free-for-now@example.com' });
    expect((await admin.submit(confirmForm(preview, id))).status).toBe(422);
    expect(row(id)).toEqual(before);
  });

  // Defect caught: an administrator's stolen session moves the administrator's
  // own account, or an account nobody can log in to is given a new address.
  it('is refused on the administrator\'s own account and offered on none that nobody can log in to', async () => {
    const own = await admin.submit(await formOf(admin, adminId), { login_email: 'mine-now@example.com', reason: 'Mine.' });
    expect(own.status).toBe(422);
    expect(row(adminId).login_email).toBe('id-admin@example.com');

    const closed = {
      deceased: insertMember(db, { slug: 'died', login_email: 'died@example.com', is_deceased: 1 }),
      deleted: insertMember(db, { slug: 'went', login_email: 'went@example.com', deleted_at: new Date().toISOString() }),
      platform: insertMember(db, { slug: 'the_platform', is_system: 1 }),
    };
    for (const [state, id] of Object.entries(closed)) {
      const before = row(id);
      const page = await admin.visit(recordOf(id));
      expect(formsOn(page.html).map((f) => f.action), state).not.toContain(`${recordOf(id)}/login-email`);
      const posted = await request(app).post(`${recordOf(id)}/login-email/confirm`)
        .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: adminId, role: 'admin' })}`)
        .type('form').send({ login_email: 'elsewhere@example.com', reason: 'Trying.' });
      expect(posted.status, state).toBe(422);
      expect(row(id), state).toEqual(before);
    }
  });

  // Defect caught: a double click on the final button mails the member twice,
  // logs them out again or reports a failure.
  it('reports the first outcome when submitted twice, and says nothing changed to somebody else', async () => {
    const id = insertMember(db, { slug: 'twice_email', login_email: 'twice-old@example.com' });
    const preview = await review(id, 'twice-new@example.com');
    const first = await admin.submit(confirmForm(preview, id));
    const after = row(id);
    const second = await admin.submit(confirmForm(preview, id));
    const banner = (page: Page) => /class="form-success-banner"[^>]*>([^<]*)/.exec(page.html)?.[1];
    expect(banner(first)).toBeTruthy();
    expect(banner(second)).toBe(banner(first));

    const others = await otherAdmin.submit(confirmForm(preview, id));
    expect(others.html).toContain('form-notice');
    expect(others.html).not.toContain('form-success-banner');
    expect(row(id)).toEqual(after);
    expect(auditsOf(id, 'member.login_email_replaced')).toHaveLength(1);
    expect(queuedFor(id, 'login_email_changed')).toHaveLength(2);
  });
});

describe('the mail provider\'s block on a new login email', () => {
  const confirmFormFor = async (id: string, email: string) => {
    const form = theForm(await admin.visit(recordOf(id)), `${recordOf(id)}/login-email`);
    const preview = await admin.submit(form, { login_email: email, reason: 'Lost the old mailbox.' });
    return theForm(preview, `${recordOf(id)}/login-email/confirm`);
  };

  // Defect caught: the member is told to choose Forgot Password with the new
  // address, but the provider still drops everything sent there.
  it('is lifted from the new address, never the old one', async () => {
    const id = insertMember(db, { slug: 'lift_new', login_email: 'lift-old@example.com' });
    const form = await confirmFormFor(id, 'lift-new@example.com');
    ses.clear();
    expect((await admin.submit(form)).html).toContain('form-success-banner');
    expect(ses.liftedAddresses).toEqual(['lift-new@example.com']);
    // Pressed again, the change already stands, so the provider is not asked again.
    await admin.submit(form);
    expect(ses.liftedAddresses).toEqual(['lift-new@example.com']);
  });

  // Defect caught: the account moves to an address no mail can reach, and the
  // member is logged out of the old one with no way back in.
  it('leaves everything as it was when the provider cannot be reached, and can be tried again', async () => {
    const id = insertMember(db, { slug: 'lift_fails', login_email: 'lift-fails-old@example.com' });
    const form = await confirmFormFor(id, 'lift-fails-new@example.com');
    const before = row(id);
    ses.clear();
    ses.failNextLift(new Error('synthetic provider failure for lift-fails-new@example.com'));
    expectLoggedError(/suppression_lift_failed/);
    const failed = await admin.submit(form);
    expect(failed.path).toBe(recordOf(id));
    expect(failed.html).toMatch(
      /form-error-banner[^>]*>The mail provider could not be reached, so nothing was changed\. Please try again in a few minutes\.</,
    );
    expect(row(id)).toEqual(before);
    expect(auditsOf(id, 'member.login_email_replaced')).toEqual([]);
    expect(queuedFor(id, 'login_email_changed')).toEqual([]);
    const failure = auditsOf(id, 'email.suppression_lift_failed');
    expect(failure).toHaveLength(1);
    expect(failure[0]).toMatchObject({ actor_type: 'admin', actor_member_id: adminId });
    expect(JSON.stringify(failure[0])).not.toContain('@example.com');

    expect((await admin.submit(form)).html).toContain('form-success-banner');
    expect(row(id).login_email).toBe('lift-fails-new@example.com');
  });

  // Defect caught: an address the change refuses is taken off the provider's
  // block anyway.
  it('is not touched for an address the change refuses', async () => {
    const id = insertMember(db, { slug: 'lift_refused', login_email: 'lift-refused@example.com' });
    const form = await confirmFormFor(id, 'lift-taken@example.com');
    insertMember(db, { slug: 'lift_holder', login_email: 'lift-taken@example.com' });
    ses.clear();
    expect((await admin.submit(form)).status).toBe(422);
    expect(ses.liftedAddresses).toEqual([]);
  });

  // Defect caught: two presses that overlap while the provider is being asked
  // both change the account, so the member is told twice and the record shows
  // two corrections.
  it('is asked for by two overlapping presses, and the account changes once', async () => {
    const id = insertMember(db, { slug: 'lift_overlap', login_email: 'lift-overlap-old@example.com' });
    const results = await Promise.all([1, 2].map(
      () => claims.replaceLoginEmail(adminId, id, 'lift-overlap-new@example.com', 'Lost the old mailbox.'),
    ));
    expect(results.map((r) => r.status).sort()).toEqual(['own_repeat', 'replaced']);
    expect(auditsOf(id, 'member.login_email_replaced')).toHaveLength(1);
    expect(queuedFor(id, 'login_email_changed')).toEqual(['lift-overlap-new@example.com', 'lift-overlap-old@example.com']);
  });

  // Defect caught: an account deleted in the seconds the provider takes to
  // answer is given a new login email, and its holder is mailed about it.
  it('changes nothing on an account deleted while the provider was being asked', async () => {
    const id = insertMember(db, { slug: 'lift_deleted', login_email: 'lift-deleted@example.com' });
    const form = await confirmFormFor(id, 'lift-deleted-new@example.com');
    const spy = vi.spyOn(ses, 'liftSuppression').mockImplementationOnce(async () => {
      db.prepare('UPDATE members SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    });
    try {
      expect((await admin.submit(form)).status).toBe(422);
    } finally {
      spy.mockRestore();
    }
    expect(row(id).login_email).toBe('lift-deleted@example.com');
    expect(auditsOf(id, 'member.login_email_replaced')).toEqual([]);
    expect(queuedFor(id, 'login_email_changed')).toEqual([]);
  });
});

describe('sending a password reset link to a member whose mail was stopped', () => {
  const pathOf = (id: string) => `${recordOf(id)}/reset-link`;
  const actionsFor = async (id: string) => formsOn((await admin.visit(recordOf(id))).html).map((f) => f.action);
  const formFor = async (id: string) => theForm(await admin.visit(recordOf(id)), pathOf(id));
  const banner = (page: Page) => /class="form-success-banner"[^>]*>([^<]*)/.exec(page.html)?.[1];
  const SENT = 'A password reset link is on its way to the member.';
  const lists = (id: string) => Object.fromEntries((db.prepare(
    'SELECT mailing_list_id AS list, status FROM mailing_list_subscriptions WHERE member_id = ?',
  ).all(id) as Array<{ list: string; status: string }>).map((r) => [r.list, r.status]));
  /** The path of the one reset link mailed to the member. */
  const linkMailedTo = (id: string): string => {
    const mails = db.prepare(
      `SELECT recipient_email, body_text, bypasses_suppression FROM outbox_emails
       WHERE recipient_member_id = ? AND template_key = 'password_reset_request'`,
    ).all(id) as Array<{ recipient_email: string; body_text: string; bypasses_suppression: number }>;
    expect(mails).toHaveLength(1);
    // Anything less is withheld from a bounced address by the platform itself.
    expect(mails[0].bypasses_suppression).toBe(1);
    const link = /https?:\/\/[^\s/]+(\/password\/reset\?t=[\w-]+)/.exec(mails[0].body_text)?.[1];
    expect(link).toBeDefined();
    return link!;
  };
  const newPassword = async (browser: Browser, link: string): Promise<Page> => browser.submit(
    theForm(await browser.visit(link), link), { newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD },
  );
  async function bounce(email: string): Promise<void> {
    const { sesFeedbackService } = await import('../../src/services/sesFeedbackService');
    sesFeedbackService.processSnsMessage(JSON.stringify({
      Type: 'Notification', TopicArn: 'arn:aws:sns:us-east-1:000:t',
      Message: JSON.stringify({
        notificationType: 'Bounce', bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: email }] },
      }),
    }));
  }

  // Defect caught: a member whose address bounced and who has forgotten their
  // password can never get back in, or gets in and still receives nothing.
  it('gets a bounced, logged-out member back in, with the lists the bounce paused back on', async () => {
    const email = 'locked-out@example.com';
    const id = insertMember(db, {
      slug: 'locked_out', login_email: email, password_hash: await hashTestPassword(PASSWORD),
    });
    const paused = insertMailingList(db, { slug: 'locked-out-paused' });
    const left = insertMailingList(db, { slug: 'locked-out-left' });
    insertMailingListSubscription(db, { member_id: id, list_slug: paused, status: 'subscribed' });
    insertMailingListSubscription(db, { member_id: id, list_slug: left, status: 'unsubscribed' });
    expect(await actionsFor(id)).not.toContain(pathOf(id));
    await bounce(email);
    expect(lists(id)).toEqual({ [paused]: 'bounced', [left]: 'unsubscribed' });

    ses.clear();
    const pressed = await admin.submit(await formFor(id));
    expect([pressed.path, banner(pressed)]).toEqual([recordOf(id), SENT]);
    // The provider would drop the link too, so the block goes first.
    expect(ses.liftedAddresses).toEqual([email]);
    // Sending is not proof: nothing resumes until the member acts.
    expect(row(id).email_status).toBe('bounced');
    expect(lists(id)).toEqual({ [paused]: 'bounced', [left]: 'unsubscribed' });
    const audit = auditsOf(id, 'auth.reset_link_sent');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: 'admin', actor_member_id: adminId, entity_type: 'member' });
    expect(JSON.stringify(audit[0])).not.toContain(email);

    const member = new Browser(app);
    expect((await newPassword(member, linkMailedTo(id))).path).toBe('/login');
    expect(row(id).email_status).toBe('ok');
    expect(lists(id)).toEqual({ [paused]: 'subscribed', [left]: 'unsubscribed' });
    const home = await member.submit(theForm(await member.visit('/login'), '/login'), { email, password: NEW_PASSWORD });
    expect(home.path).toBe('/members/locked_out');
    expect(member.hasSession()).toBe(true);
    expect(await actionsFor(id)).not.toContain(pathOf(id));
  });

  // Defect caught: a member who reported spam starts getting mailings again
  // because somebody helped them log in.
  it('leaves a spam report and the lists it paused alone, through the reset as well', async () => {
    const id = insertMember(db, { slug: 'spam_marked', login_email: 'spam-marked@example.com', email_status: 'complained' });
    const list = insertMailingList(db, { slug: 'spam-paused' });
    insertMailingListSubscription(db, { member_id: id, list_slug: list, status: 'complained' });
    expect(banner(await admin.submit(await formFor(id)))).toBe(SENT);
    await newPassword(new Browser(app), linkMailedTo(id));
    expect(row(id).email_status).toBe('complained');
    expect(lists(id)).toEqual({ [list]: 'complained' });
  });

  // Defect caught: a double click mails the member two links, only one of which
  // they notice, and leaves two entries on the record.
  it('sends one link however often it is pressed within seconds, by whoever presses it', async () => {
    const id = insertMember(db, { slug: 'pressed_twice', login_email: 'pressed-twice@example.com', email_status: 'bounced' });
    const form = await formFor(id);
    ses.clear();
    const session = `__Host-footbag_session=${createTestSessionJwt({ memberId: adminId, role: 'admin' })}`;
    const together = await Promise.all([1, 2].map(() => request(app).post(pathOf(id)).set('Cookie', session).type('form').send({})));
    expect(together.map((r) => [r.status, r.headers.location])).toEqual([[303, recordOf(id)], [303, recordOf(id)]]);
    expect(banner(await admin.submit(form))).toBe(SENT);
    expect(banner(await otherAdmin.submit(form))).toBe(SENT);
    linkMailedTo(id);
    expect(auditsOf(id, 'auth.reset_link_sent')).toHaveLength(1);
  });

  // Defect caught: two administrators press while the provider is still
  // answering the first of them, and the member is mailed two links; or a later
  // press calls the provider again for a link already on its way.
  it('sends one link when two presses overlap while the provider is being asked, and asks no more after that', async () => {
    const id = insertMember(db, { slug: 'rl_overlap', login_email: 'rl-overlap@example.com', email_status: 'bounced' });
    ses.clear();
    const results = await Promise.all([adminId, otherAdminId].map((by) => claims.sendResetLinkByAdministrator(by, id)));
    expect(results.map((r) => r.status).sort()).toEqual(['repeat', 'sent']);
    linkMailedTo(id);
    expect(auditsOf(id, 'auth.reset_link_sent')).toHaveLength(1);

    ses.clear();
    expect(await claims.sendResetLinkByAdministrator(adminId, id)).toEqual({ status: 'repeat' });
    expect(ses.liftedAddresses).toEqual([]);
  });

  // Defect caught: a member who used their link at once and needs another is
  // told, through the administrator, that one is on its way when none is.
  it('sends another link when the member has already used the last one', async () => {
    const id = insertMember(db, { slug: 'rl_used', login_email: 'rl-used@example.com', email_status: 'complained' });
    const form = await formFor(id);
    expect(banner(await admin.submit(form))).toBe(SENT);
    await newPassword(new Browser(app), linkMailedTo(id));
    expect(banner(await admin.submit(form))).toBe(SENT);
    expect(queuedFor(id, 'password_reset_request')).toHaveLength(2);
    expect(auditsOf(id, 'auth.reset_link_sent')).toHaveLength(2);
  });

  // Defect caught: the member's own try seconds earlier, which the provider
  // dropped, makes the administrator read that a link is on its way.
  it('still sends when the only recent link is the one the member asked for before the block was lifted', async () => {
    const id = insertMember(db, { slug: 'tried_first', login_email: 'tried-first@example.com', email_status: 'bounced' });
    await claims.requestPasswordReset('tried-first@example.com');
    ses.clear();
    expect(banner(await admin.submit(await formFor(id)))).toBe(SENT);
    expect(ses.liftedAddresses).toEqual(['tried-first@example.com']);
    expect(queuedFor(id, 'password_reset_request')).toHaveLength(2);
    expect(auditsOf(id, 'auth.reset_link_sent')).toHaveLength(1);
  });

  // Defect caught: the record offers a link to somebody it cannot help, or a
  // crafted request mails the dead, lifts a block an administrator set, or
  // reaches the platform's own account.
  it('is offered for no other account, and a crafted request for one sends and lifts nothing', async () => {
    // There is only ever one platform account, and an earlier case may hold it.
    const platform = (db.prepare('SELECT id FROM members WHERE is_system = 1').get() as { id: string } | undefined)?.id
      ?? insertMember(db, { slug: 'the_platform', is_system: 1 });
    db.prepare("UPDATE members SET email_status = 'bounced' WHERE id = ?").run(platform);
    const others = {
      platform,
      healthy: insertMember(db, { slug: 'rl_healthy', login_email: 'rl-healthy@example.com' }),
      suppressed: insertMember(db, { slug: 'rl_suppressed', login_email: 'rl-suppressed@example.com', email_status: 'suppressed' }),
      deceased: insertMember(db, { slug: 'rl_deceased', login_email: 'rl-deceased@example.com', email_status: 'bounced', is_deceased: 1 }),
      deleted: insertMember(db, {
        slug: 'rl_deleted', login_email: 'rl-deleted@example.com', email_status: 'bounced', deleted_at: new Date().toISOString(),
      }),
    };
    ses.clear();
    for (const [state, id] of Object.entries(others)) {
      const before = row(id);
      expect(await actionsFor(id), state).not.toContain(pathOf(id));
      const posted = await request(app).post(pathOf(id))
        .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: adminId, role: 'admin' })}`)
        .type('form').send({});
      expect(posted.status, state).toBe(422);
      expect(row(id), state).toEqual(before);
      expect(queuedFor(id, 'password_reset_request'), state).toEqual([]);
      expect(auditsOf(id, 'auth.reset_link_sent'), state).toEqual([]);
    }
    expect(ses.liftedAddresses).toEqual([]);
  });

  // Defect caught: the administrator tells the member a link is coming when the
  // provider is still dropping everything sent to them.
  it('sends nothing and says so when the provider cannot be reached', async () => {
    const id = insertMember(db, { slug: 'rl_outage', login_email: 'rl-outage@example.com', email_status: 'bounced' });
    const form = await formFor(id);
    ses.failNextLift(new Error('synthetic provider failure for rl-outage@example.com'));
    expectLoggedError(/suppression_lift_failed/);
    const failed = await admin.submit(form);
    expect(failed.path).toBe(recordOf(id));
    expect(failed.html).toMatch(
      /form-error-banner[^>]*>The mail provider could not be reached, so nothing was sent\. Please try again in a few minutes\.</,
    );
    expect(queuedFor(id, 'password_reset_request')).toEqual([]);
    expect(auditsOf(id, 'auth.reset_link_sent')).toEqual([]);
    const failure = auditsOf(id, 'email.suppression_lift_failed');
    expect(failure).toHaveLength(1);
    expect(failure[0]).toMatchObject({ actor_type: 'admin', actor_member_id: adminId });
    expect(JSON.stringify(failure[0])).not.toContain('@example.com');
    // A failed press is not a first success for the next one to repeat.
    expect(banner(await admin.submit(form))).toBe(SENT);
    linkMailedTo(id);
  });

  // Defect caught: a link that could not be queued is reported as on its way,
  // or leaves a live token and an entry saying it was sent.
  it('records nothing as sent when the link cannot be queued', async () => {
    const id = insertMember(db, { slug: 'rl_unqueued', login_email: 'rl-unqueued@example.com', email_status: 'bounced' });
    const form = await formFor(id);
    const { emailService } = await import('../../src/services/emailService');
    const spy = vi.spyOn(emailService, 'send').mockImplementation(() => { throw new Error('synthetic outbox failure'); });
    expectLoggedError(/password_reset_notification_failed/);
    try {
      expect((await admin.submit(form)).status).toBe(503);
    } finally {
      spy.mockRestore();
    }
    expect(auditsOf(id, 'auth.reset_link_sent')).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM account_tokens WHERE member_id = ?').get(id)).toEqual({ n: 0 });
  });

  // Defect caught: with this message switched off, the administrator reads that
  // a link is on its way while nothing was ever queued.
  it('records nothing as sent while the reset message is switched off', async () => {
    const id = insertMember(db, { slug: 'rl_switched_off', login_email: 'rl-switched-off@example.com', email_status: 'bounced' });
    const form = await formFor(id);
    const switchTo = (on: 0 | 1) => db.prepare(
      "UPDATE email_templates SET is_enabled = ? WHERE template_key = 'password_reset_request'",
    ).run(on);
    expect(switchTo(0).changes).toBe(1);
    expectLoggedError(/password_reset_notification_failed/);
    try {
      expect((await admin.submit(form)).status).toBe(503);
    } finally {
      switchTo(1);
    }
    expect(queuedFor(id, 'password_reset_request')).toEqual([]);
    expect(auditsOf(id, 'auth.reset_link_sent')).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM account_tokens WHERE member_id = ?').get(id)).toEqual({ n: 0 });
  });

  // Defect caught: a member who dies, deletes the account, gets their own mail
  // back or moves to a new address in the seconds the provider takes to answer
  // is mailed a link into the account anyway, at an address no longer theirs.
  it('sends nothing to an account that changed while the provider was being asked', async () => {
    const changes: Record<string, (id: string) => unknown> = {
      died: (id) => db.prepare('UPDATE members SET is_deceased = 1 WHERE id = ?').run(id),
      deleted: (id) => db.prepare('UPDATE members SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), id),
      recovered: (id) => db.prepare("UPDATE members SET email_status = 'ok' WHERE id = ?").run(id),
      moved: (id) => claims.replaceLoginEmail(adminId, id, 'rl-moved-to@example.com', 'Lost the old mailbox.'),
    };
    const session = `__Host-footbag_session=${createTestSessionJwt({ memberId: adminId, role: 'admin' })}`;
    for (const [change, apply] of Object.entries(changes)) {
      const id = insertMember(db, { slug: `rl_wait_${change}`, login_email: `rl-wait-${change}@example.com`, email_status: 'bounced' });
      const spy = vi.spyOn(ses, 'liftSuppression').mockImplementationOnce(async () => { await apply(id); });
      try {
        const pressed = await request(app).post(pathOf(id)).set('Cookie', session).type('form').send({});
        expect(pressed.status, change).toBe(422);
      } finally {
        spy.mockRestore();
      }
      expect(queuedFor(id, 'password_reset_request'), change).toEqual([]);
      expect(auditsOf(id, 'auth.reset_link_sent'), change).toEqual([]);
    }
  });

  // Defect caught: an administrator cannot tell a member when their mail
  // stopped, or is shown a made-up date where none is on record.
  it('dates the stop on the record from the latest report, and gives no date where none is on record', async () => {
    const delivery = async (id: string) =>
      /<dt>Email delivery<\/dt><dd>([^<]*)<\/dd>/.exec((await admin.visit(recordOf(id))).html)?.[1];
    for (const [status, action, dated, undated] of [
      ['bounced', 'email.bounce_recorded', 'Bounced on 14 Mar 2024, so the platform no longer sends to it',
        'Bounced, so the platform no longer sends to it'],
      ['complained', 'email.complaint_recorded', 'Marked as spam by the recipient on 14 Mar 2024, so sending has stopped',
        'Marked as spam by the recipient, so sending has stopped'],
    ] as const) {
      const id = insertMember(db, { slug: `rl_dated_${status}`, login_email: `rl-dated-${status}@example.com`, email_status: status });
      expect(await delivery(id), status).toBe(undated);
      for (const at of ['2024-03-14T23:30:00.000Z', '2021-01-02T08:00:00.000Z']) {
        insertAuditEntry(db, { action_type: action, entity_type: 'member', entity_id: id, occurred_at: at, actor_type: 'system' });
      }
      expect(await delivery(id), status).toBe(dated);
    }
    const well = insertMember(db, { slug: 'rl_dated_ok', login_email: 'rl-dated-ok@example.com' });
    insertAuditEntry(db, {
      action_type: 'email.bounce_recorded', entity_type: 'member', entity_id: well,
      occurred_at: '2024-03-14T10:00:00.000Z', actor_type: 'system',
    });
    expect(await delivery(well)).toBe('Delivering normally');
  });
});

describe('undoing a wrong claim', () => {
  const REASON = 'The record belongs to a namesake.';
  let n = 0;

  /** A member who claimed a namesake's old account and Hall of Fame record. */
  function claimant(): { id: string; legacyId: string; personId: string } {
    n += 1;
    const name = `Casey Claimant${'abcdef'[n]}`;
    const legacyId = `LM-undo-${n}`;
    insertLegacyMember(db, {
      legacy_member_id: legacyId, legacy_email: `namesake-${n}@old.example.com`, real_name: name, display_name: name,
      bio: 'The namesake\'s own words.', is_hof: 1,
    });
    const personId = insertHistoricalPerson(db, { person_name: name, legacy_member_id: legacyId, hof_member: 1 });
    const id = insertMember(db, {
      slug: `claimant_${n}`, login_email: `claimant-${n}@example.com`, real_name: name, display_name: name,
    });
    return { id, legacyId, personId };
  }
  const undoAction = (id: string) => `${recordOf(id)}/claim/undo`;
  const review = async (browser: Browser, id: string) =>
    browser.submit(theForm(await browser.visit(recordOf(id)), undoAction(id)), { reason: REASON });
  const tierOf = (id: string) => (db.prepare(
    'SELECT tier_status AS t FROM member_tier_current WHERE member_id = ?',
  ).get(id) as { t: string }).t;

  // Defect caught: the wrong person keeps the honors, tier or biography that
  // came with somebody else's record; loses a tier they paid for; or the record
  // stays locked so its real owner can never claim it.
  it('takes back everything the claim gave, keeps what the member bought, and frees the records', async () => {
    const { id, legacyId, personId } = claimant();
    insertMemberTierGrant(db, {
      member_id: id, new_tier_status: 'tier1', reason_code: 'purchase.tier1', created_at: '2026-01-01T00:00:00.000Z',
    });
    claims.claimLegacyAccount(id, legacyId);
    expect(row(id)).toMatchObject({ legacy_member_id: legacyId, historical_person_id: personId, is_hof: 1 });
    expect(tierOf(id)).toBe('tier2');
    expect(row(id).bio).toBe('The namesake\'s own words.');

    const preview = await review(admin, id);
    expect(preview.status).toBe(200);
    expect(preview.html).toContain(legacyId);
    expect(preview.html).toContain('Hall of Fame');
    expect(row(id).legacy_member_id, 'the review writes nothing').toBe(legacyId);
    expect(auditsOf(id, 'claim.revert_applied')).toEqual([]);

    const done = await admin.submit(theForm(preview, `${undoAction(id)}/confirm`));
    expect([done.status, done.path]).toEqual([200, recordOf(id)]);
    expect(done.html).toContain('form-success-banner');
    expect(row(id)).toMatchObject({ legacy_member_id: null, historical_person_id: null, is_hof: 0, bio: '' });
    expect(tierOf(id)).toBe('tier1');
    expect(formsOn(done.html).map((f) => f.action), 'nothing left to undo').not.toContain(undoAction(id));

    const audit = auditsOf(id, 'claim.revert_applied');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_member_id: adminId, reason_text: REASON });
    expect(JSON.parse(String(audit[0].metadata_json))).toEqual({
      original_claim_audit_id: auditsOf(id, 'claim.legacy_account')[0].id,
      work_queue_item_id: null, legacy_member_id: legacyId, historical_person_id: personId,
    });
    expect(queuedFor(id, 'claim_undone_by_admin')).toEqual([row(id).login_email]);
    expect(queuedFor(id, 'member_record_corrected')).toEqual([]);
    // Defect caught: the member is told only that something was corrected, not
    // which tier they are left with or that the honor went with the records.
    expect(db.prepare(
      "SELECT subject, body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'claim_undone_by_admin'",
    ).get(id)).toEqual({
      subject: 'Old records were removed from your footbag.org account',
      body_text: `Hi ${row(id).display_name},\n\n`
        + 'An IFPA administrator has removed old records that were linked to your account. '
        + 'Anything your profile took from those records was removed with them.\n\n'
        + 'Your membership is now Tier 1 IFPA Member.\n\n'
        + 'Your Hall of Fame honor came from those records and was removed too.\n\n'
        + `Administrator's note:\n${REASON}\n\n`
        + 'You can see your record by logging in to footbag.org and opening your profile. '
        + 'If you believe this was done in error, submit a contact request from your profile edit page.\n\n'
        + 'International Footbag Players Association',
    });

    // The real owner, whose verified address is the old account's, claims it.
    const owner = insertMember(db, {
      slug: `owner_${n}`, login_email: `namesake-${n}@old.example.com`,
      real_name: `Casey Claimant${'abcdef'[n]}`, display_name: `Casey Claimant${'abcdef'[n]}`,
    });
    claims.claimLegacyAccount(owner, legacyId);
    expect(row(owner)).toMatchObject({ legacy_member_id: legacyId, historical_person_id: personId, is_hof: 1 });
  });

  // Defect caught: a result credited while the wrong claim stood goes on
  // linking to the member who made it, or puts the namesake's name on what
  // that member won themselves.
  it('leaves each result with the one person who earned it', async () => {
    const { id, legacyId, personId } = claimant();
    claims.claimLegacyAccount(id, legacyId);
    const result = (eventId: string) => insertResultParticipant(
      db, insertResultEntry(db, eventId, null, insertDiscipline(db, eventId)), String(row(id).display_name),
      { historical_person_id: personId, member_id: id },
    );
    const namesakes = result(insertEvent(db, { start_date: '1999-07-01', end_date: '1999-07-02', status: 'completed' }));
    const attended = insertEvent(db, { start_date: '2026-05-01', end_date: '2026-05-02', status: 'completed' });
    insertRegistration(db, attended, id);
    const own = result(attended);
    const credit = (participant: string) => db.prepare(
      'SELECT historical_person_id, member_id FROM event_result_entry_participants WHERE id = ?',
    ).get(participant);

    const preview = await review(admin, id);
    expect(credit(namesakes), 'the review writes nothing').toEqual({ historical_person_id: personId, member_id: id });
    await admin.submit(theForm(preview, `${undoAction(id)}/confirm`));
    expect(credit(namesakes)).toEqual({ historical_person_id: personId, member_id: null });
    expect(credit(own)).toEqual({ historical_person_id: null, member_id: id });
    expect(JSON.parse(String(auditsOf(id, 'legacy.auto_link_revert')[0].metadata_json))).toMatchObject({
      results_left_with_record: [namesakes], results_left_with_member: [own],
    });
  });

  // Defect caught: a double click mails twice or reports a failure; or a second
  // administrator is told they did what somebody else did.
  it('reports the first outcome when submitted twice, and says nothing changed to somebody else', async () => {
    const { id, legacyId } = claimant();
    claims.claimLegacyAccount(id, legacyId);
    const confirm = theForm(await review(admin, id), `${undoAction(id)}/confirm`);
    await admin.submit(confirm);
    const after = row(id);
    expect((await admin.submit(confirm)).html).toContain('form-success-banner');
    const others = await otherAdmin.submit(confirm);
    expect(others.html).toContain('form-notice');
    expect(others.html).not.toContain('form-success-banner');
    expect(row(id)).toEqual(after);
    expect(auditsOf(id, 'claim.revert_applied')).toHaveLength(1);
    expect(queuedFor(id, 'claim_undone_by_admin')).toHaveLength(1);
  });

  // Defect caught: the undo is offered on an account inside its deletion grace
  // period and then says no such member exists, so the record stays held by the
  // deleted account and its real owner cannot claim it.
  it('frees the records a deleted account still holds, and mails nobody', async () => {
    const { id, legacyId, personId } = claimant();
    claims.claimLegacyAccount(id, legacyId);
    db.prepare(
      "UPDATE members SET deleted_at = '2026-01-01T00:00:00.000Z', deletion_grace_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?",
    ).run(id);
    const preview = await review(admin, id);
    expect(preview.status).toBe(200);
    expect(preview.html).toContain(legacyId);
    const done = await admin.submit(theForm(preview, `${undoAction(id)}/confirm`));
    expect([done.status, done.path]).toEqual([200, recordOf(id)]);
    expect(row(id)).toMatchObject({ legacy_member_id: null, historical_person_id: null, is_hof: 0 });
    expect(auditsOf(id, 'claim.revert_applied')).toHaveLength(1);
    expect(queuedFor(id, 'claim_undone_by_admin')).toEqual([]);

    const owner = insertMember(db, {
      slug: `owner_${n}`, login_email: `namesake-${n}@old.example.com`,
      real_name: `Casey Claimant${'abcdef'[n]}`, display_name: `Casey Claimant${'abcdef'[n]}`,
    });
    claims.claimLegacyAccount(owner, legacyId);
    expect(row(owner)).toMatchObject({ legacy_member_id: legacyId, historical_person_id: personId });
  });

  // Defect caught: an administrator rewrites their own standing, or the undo is
  // offered on a member who claimed nothing.
  it('is refused on the administrator\'s own account and offered only where a record is held', async () => {
    const { id, legacyId } = claimant();
    db.prepare('UPDATE members SET is_admin = 1 WHERE id = ?').run(id);
    claims.claimLegacyAccount(id, legacyId);
    const self = new Browser(app).signedInAs({ id }, 'admin');
    expect((await review(self, id)).status).toBe(422);
    const unexplained = theForm(await admin.visit(recordOf(id)), undoAction(id));
    for (const action of [unexplained.action, `${unexplained.action}/confirm`]) {
      const refused = await admin.submit({ ...unexplained, action }, { reason: '<b></b>' });
      expect(refused.status, `no reason: ${action}`).toBe(422);
    }
    expect(row(id).legacy_member_id).toBe(legacyId);

    const none = insertMember(db, { slug: 'claimed_nothing', login_email: 'claimed-nothing@example.com' });
    const page = await admin.visit(recordOf(none));
    expect(formsOn(page.html).map((f) => f.action)).not.toContain(undoAction(none));
  });
});

// Defect caught: a member without the role reaches either correction.
it('answers a member who is not an administrator as if neither page existed', async () => {
  const id = insertMember(db, { slug: 'plain_member', login_email: 'plain-member@example.com' });
  const target = insertMember(db, { slug: 'plain_target', login_email: 'plain-target@example.com' });
  const before = row(target);
  for (const path of ['login-email', 'login-email/confirm', 'claim/undo', 'claim/undo/confirm']) {
    const res = await request(app).post(`${recordOf(target)}/${path}`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`)
      .type('form').send({ login_email: 'plain-new@example.com', reason: 'Trying.' });
    expect([403, 404], path).toContain(res.status);
  }
  expect(row(target)).toEqual(before);
});
