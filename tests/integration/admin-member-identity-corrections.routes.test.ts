/**
 * An administrator puts right who can log in to a member's account and which
 * old records it holds: replacing a login email for a member who has lost the
 * old mailbox, and undoing claims that were never theirs. Each case goes
 * through the rendered forms and then follows the member, their mail and anyone
 * still holding an old session or link.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import {
  insertMember, insertLegacyMember, insertHistoricalPerson, insertMemberTierGrant, insertBarredEmailHash,
  insertMailingList, insertMailingListSubscription, insertEvent, insertDiscipline, insertRegistration,
  insertResultEntry, insertResultParticipant, createTestSessionJwt,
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
      .flatMap((m) => [...m.bodyText.matchAll(/https?:\/\/[^\s/]+(\/password\/reset\/[\w-]+)/g)].map((x) => x[1]));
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
    const setPassword = await member.visit(await resetLinkFor(newEmail));
    await member.submit(theForm(setPassword, setPassword.path), { newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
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
    await oldMailbox.visit(`/verify/${rawToken}`);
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
    expect(queuedFor(id, 'member_record_corrected')).toEqual([row(id).login_email]);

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
    expect(queuedFor(id, 'member_record_corrected')).toHaveLength(1);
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
