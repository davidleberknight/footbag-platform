/**
 * An administrator restricting an abusive member's account at once, lifting
 * it, and recording the IFPA board's decision under the bylaws' discipline
 * article, from the administrator member record; the barred address at
 * registration; and the daily pass that lifts ended board suspensions and
 * deletes decisions past retention.
 *
 * The contract: a restriction is previewed, takes a reason, ends every session
 * and every later sign-in (a verification link included), returns an
 * announcement waiting for approval, changes no tier, audits and emails the
 * member. An administrator's account, the platform's own and a deleted one are
 * refused. A board suspension cannot be lifted early and lifts by itself on its
 * end date, and an expelled member's cannot be lifted at all. A suspension or
 * expulsion is refused with less notice than the bylaws give, or with the
 * opportunity to be heard less than 5 days before the decision. A decision keeps the reasons the notice gave and the member's
 * response, and the audit row carries neither. An expulsion bars the address by
 * keyed hash, deletes the account and sends its own notice; that address then
 * gets the ordinary registration response and no account.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberTierGrant,
  insertMemberAnnouncement,
  insertWorkQueueItem,
  insertAccountToken,
  insertMembershipDisciplineDecision,
  completeOnboarding,
  createTestSessionJwt,
} from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { flashValueOf } from '../fixtures/flashCookie';
import { isoDaysAgo, isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('4766');
process.env.PAYMENT_ADAPTER = 'stub';

const ADMIN_ID = 'amr_admin';
const SYSTEM_ID = 'amr_system';
const PASSWORD = 'restricted-pass-123';
const REASON = 'Repeated abusive messages to other members';

let createApp: Awaited<ReturnType<typeof importApp>>;
let passwordHash = '';

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}

let n = 0;
function seedMember(o: { isAdmin?: 0 | 1; verified?: boolean } = {}): { id: string; slug: string; email: string } {
  n += 1;
  const slug = `amr_mem_${n}`;
  const email = `amr-mem-${n}@example.com`;
  const id = withDb((db) => {
    const memberId = insertMember(db, {
      id: `amr-mem-${n}`, slug, display_name: `Member ${n}`, login_email: email,
      password_hash: passwordHash, is_admin: o.isAdmin ?? 0,
      ...(o.verified === false ? { email_verified_at: null } : {}),
    });
    completeOnboarding(db, memberId);
    return memberId;
  });
  return { id, slug, email };
}

function post(path: string, body: Record<string, string>) {
  return request(createApp()).post(path).set('Cookie', adminCookie()).type('form').send(body);
}

function outcomeOf(res: Parameters<typeof flashValueOf>[0]): string | undefined {
  return flashValueOf(res)?.split(':').pop();
}

function memberRow(id: string) {
  return withDb((db) => db.prepare(
    'SELECT restricted_at, restricted_until, password_version, deleted_at FROM members WHERE id = ?',
  ).get(id) as { restricted_at: string | null; restricted_until: string | null; password_version: number; deleted_at: string | null });
}

function audits(id: string, actionType: string) {
  return withDb((db) => db.prepare(
    'SELECT actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries WHERE action_type = ? AND entity_id = ?',
  ).all(actionType, id) as Array<{ actor_type: string; actor_member_id: string | null; reason_text: string | null; metadata_json: string }>);
}

function mailTemplates(id: string): string[] {
  return withDb((db) => (db.prepare(
    'SELECT template_key FROM outbox_emails WHERE recipient_member_id = ?',
  ).all(id) as Array<{ template_key: string }>).map((r) => r.template_key));
}

function decisionCount(id: string): number {
  return withDb((db) => (db.prepare(
    'SELECT COUNT(*) AS n FROM membership_discipline_decisions WHERE member_id = ?',
  ).get(id) as { n: number }).n);
}

function tierRow(id: string): unknown {
  return withDb((db) => db.prepare('SELECT * FROM member_tier_current WHERE member_id = ?').get(id));
}

const restrict = (id: string, reason = REASON) => post(`/admin/members/${id}/restrict/confirm`, { reason });
const lift = (id: string, reason = 'Board asked for it lifted') => post(`/admin/members/${id}/restrict/lift/confirm`, { reason });

function decision(id: string, o: Partial<Record<string, string>> = {}) {
  return post(`/admin/members/${id}/discipline/confirm`, {
    decided_by: 'IFPA board',
    outcome: 'other_sanction',
    notice_date: isoDaysAgo(30).slice(0, 10),
    hearing_date: isoDaysAgo(20).slice(0, 10),
    decision_date: isoDaysAgo(10).slice(0, 10),
    suspended_until: '',
    reason: 'Harassment at the 2026 worlds',
    notice_reasons: 'Abusive messages to three members after the 2026 worlds.',
    member_response: '',
    ...o,
  });
}

function decisionRows(id: string) {
  return withDb((db) => db.prepare(
    'SELECT notice_reasons, member_response FROM membership_discipline_decisions WHERE member_id = ?',
  ).all(id) as Array<{ notice_reasons: string; member_response: string | null }>);
}

/** A date this many days before today, as the form posts it. */
const daysAgo = (n: number) => isoDaysAgo(n).slice(0, 10);

beforeAll(async () => {
  passwordHash = await hashTestPassword(PASSWORD);
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'amr_admin', login_email: 'amr-admin@example.com', is_admin: 1 });
  insertMember(db, { id: SYSTEM_ID, slug: 'amr_system', is_system: 1 });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('restricting an account', () => {
  // Defect caught: the control is missing for an ordinary member, or offered on
  // an account the write would refuse.
  it('offers the control on an ordinary member and not on an administrator or the system account', async () => {
    const plain = seedMember();
    const admin = seedMember({ isAdmin: 1 });
    const get = (id: string) => request(createApp()).get(`/admin/members/${id}`).set('Cookie', adminCookie());
    expect((await get(plain.id)).text).toContain(`action="/admin/members/${plain.id}/restrict"`);
    expect((await get(admin.id)).text).not.toContain(`action="/admin/members/${admin.id}/restrict"`);
    expect((await get(SYSTEM_ID)).text).not.toContain(`action="/admin/members/${SYSTEM_ID}/restrict"`);
  });

  // Defect caught: the preview restricts, or a blank reason leaves the member's
  // notice and the audit row with nothing to say why.
  it('previews without writing, and refuses a blank reason', async () => {
    const m = seedMember();
    const res = await post(`/admin/members/${m.id}/restrict`, { reason: REASON });
    expect(res.status).toBe(200);
    expect(res.text).toContain(`action="/admin/members/${m.id}/restrict/confirm"`);
    expect(memberRow(m.id).restricted_at).toBeNull();
    expect((await restrict(m.id, '  ')).status).toBe(422);
    expect(memberRow(m.id).restricted_at).toBeNull();
  });

  // Defect caught: a restricted member keeps acting through a session issued
  // before the restriction; the tier changes; nothing records or tells them.
  it('ends the existing session, changes no tier, audits once and emails the member', async () => {
    const m = seedMember();
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: m.id, role: 'member', passwordVersion: 1 })}`;
    const edit = () => request(createApp()).get(`/members/${m.slug}/edit`).set('Cookie', cookie);
    expect((await edit()).status).toBe(200);
    const tierBefore = tierRow(m.id);

    const res = await restrict(m.id);
    expect(res.status).toBe(303);
    expect(outcomeOf(res)).toBe('account_restricted');

    const row = memberRow(m.id);
    expect(row.restricted_at).not.toBeNull();
    expect(row.password_version).toBe(2);
    expect((await edit()).status).toBe(302);
    // A token carrying the current password version is refused too: the
    // restriction itself closes the session, not only the version bump.
    const current = `__Host-footbag_session=${createTestSessionJwt({ memberId: m.id, role: 'member', passwordVersion: 2 })}`;
    expect((await request(createApp()).get(`/members/${m.slug}/edit`).set('Cookie', current)).status).toBe(302);
    expect(tierRow(m.id)).toEqual(tierBefore);
    const rows = audits(m.id, 'auth.account_restricted');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_type: 'admin', actor_member_id: ADMIN_ID, reason_text: REASON });
    expect(mailTemplates(m.id).filter((t) => t === 'account_restricted')).toHaveLength(1);

    // Submitted twice: the same redirect, an informational outcome, and no
    // second audit row or notice.
    const again = await restrict(m.id);
    expect(again.status).toBe(303);
    expect(outcomeOf(again)).toBe('account_already_restricted');
    expect(audits(m.id, 'auth.account_restricted')).toHaveLength(1);
    expect(mailTemplates(m.id).filter((t) => t === 'account_restricted')).toHaveLength(1);
  });

  // Defect caught: an announcement the restricted member had waiting is still
  // sent once an administrator approves it.
  it('returns an announcement waiting for approval', async () => {
    const m = seedMember();
    const annId = withDb((db) => {
      const id = insertMemberAnnouncement(db, { member_id: m.id });
      insertWorkQueueItem(db, { task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: id });
      return id;
    });
    await restrict(m.id);
    const status = withDb((db) => (db.prepare('SELECT status FROM member_announcements WHERE id = ?')
      .get(annId) as { status: string }).status);
    expect(status).toBe('returned');
  });

  // Defect caught: a restricted member with the right password signs in again,
  // while the refusal must not tell a stranger the address has an account.
  it('refuses sign-in with the right password and says why, and gives the ordinary answer to a wrong one', async () => {
    const { RESTRICTED_SIGN_IN_MESSAGE } = await import('../../src/services/identityAccessService');
    const m = seedMember();
    const login = (password: string) => request(createApp()).post('/login').type('form').send({ email: m.email, password });
    expect((await login(PASSWORD)).status).toBe(303);
    await restrict(m.id);
    const right = await login(PASSWORD);
    expect(right.status).toBe(403);
    expect(right.text).toContain(RESTRICTED_SIGN_IN_MESSAGE);
    expect(right.get('Set-Cookie')?.some((c) => c.startsWith('__Host-footbag_session=')) ?? false).toBe(false);
    const wrong = await login('not-the-password');
    expect(wrong.status).not.toBe(403);
    expect(wrong.text).not.toContain(RESTRICTED_SIGN_IN_MESSAGE);
  });

  // Defect caught: a verification link opens a session for a restricted account.
  it('opens no session from a verification link for a restricted account', async () => {
    const issue = (memberId: string, raw: string) => withDb((db) => insertAccountToken(db, memberId, {
      token_type: 'email_verify', token_hash: createHash('sha256').update(raw).digest('hex'),
    }));
    const sessionSet = (res: { get(h: string): string[] | undefined }) =>
      res.get('Set-Cookie')?.some((c) => c.startsWith('__Host-footbag_session=')) ?? false;

    const control = seedMember({ verified: false });
    issue(control.id, 'amr-raw-control-token');
    expect(sessionSet(await request(createApp()).get('/verify?t=amr-raw-control-token'))).toBe(true);

    const m = seedMember({ verified: false });
    await restrict(m.id);
    issue(m.id, 'amr-raw-restricted-token');
    expect(sessionSet(await request(createApp()).get('/verify?t=amr-raw-restricted-token'))).toBe(false);
  });

  // Defect caught: an administrator restricts another administrator or the
  // platform's own account through a crafted post.
  it('refuses another administrator and the system account', async () => {
    const admin = seedMember({ isAdmin: 1 });
    expect((await restrict(admin.id)).status).toBe(422);
    expect((await restrict(SYSTEM_ID)).status).toBe(422);
    expect(memberRow(admin.id).restricted_at).toBeNull();
    expect(memberRow(SYSTEM_ID).restricted_at).toBeNull();
  });
});

describe('lifting a restriction', () => {
  // Defect caught: a lifted member stays locked out, or is not told.
  it('lifts an administrator restriction, audits it and emails the member', async () => {
    const m = seedMember();
    await restrict(m.id);
    const res = await lift(m.id);
    expect(outcomeOf(res)).toBe('restriction_lifted');
    expect(memberRow(m.id).restricted_at).toBeNull();
    expect(audits(m.id, 'auth.account_restriction_lifted')).toHaveLength(1);
    expect(mailTemplates(m.id)).toContain('account_restriction_lifted');
    const signIn = await request(createApp()).post('/login').type('form').send({ email: m.email, password: PASSWORD });
    expect(signIn.status).toBe(303);
  });

  // Defect caught: a member stays locked out until an administrator invents a
  // reason, or their email gives a reason nobody wrote.
  it('lifts a restriction with no reason, holding none and emailing none', async () => {
    const m = seedMember();
    await restrict(m.id);
    const record = await request(createApp()).get(`/admin/members/${m.id}`).set('Cookie', adminCookie());
    expect(/<input[^>]*id="lift_reason"[^>]*>/.exec(record.text)?.[0]).toMatch(/^(?!.*required).*name="reason"/);
    const review = await post(`/admin/members/${m.id}/restrict/lift`, { reason: ' ' });
    expect(review.status).toBe(200);
    expect(review.text).toContain('name="reason" value=""');

    expect(outcomeOf(await lift(m.id, ' '))).toBe('restriction_lifted');
    expect(memberRow(m.id).restricted_at).toBeNull();
    expect(audits(m.id, 'auth.account_restriction_lifted')).toMatchObject([{ reason_text: null }]);
    const mail = withDb((db) => db.prepare(
      "SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'account_restriction_lifted'",
    ).all(m.id)) as Array<{ body_text: string }>;
    expect(mail).toHaveLength(1);
    expect(mail[0].body_text).not.toMatch(/reason given|null/);
  });

  // Defect caught: an administrator overrides the board's final suspension.
  it('refuses to lift a board suspension that is still running', async () => {
    const m = seedMember();
    const until = isoDaysFromNow(30).slice(0, 10);
    expect(outcomeOf(await decision(m.id, { outcome: 'suspended', suspended_until: until }))).toBe('discipline_recorded');
    expect((await lift(m.id)).status).toBe(422);
    expect(memberRow(m.id).restricted_until).toBe(until);
  });

  // The state an expulsion is left in when the file store refuses the deletion:
  // the decision on file, the account restricted with no end date and not deleted.
  // Defect caught: an administrator lifts it and the expelled member signs in
  // again; the page explains it as a suspension; or the documented way out,
  // recording the decision again, no longer finishes the deletion.
  it('refuses to lift an expelled member whose account is still there, and says how to finish', async () => {
    const { EXPELLED_LIFT_BLOCKED } = await import('../../src/services/memberDisciplineService');
    const m = seedMember();
    withDb((db) => {
      db.prepare('UPDATE members SET restricted_at = ?, restricted_by = ?, restriction_reason = ? WHERE id = ?')
        .run(isoDaysAgo(1), ADMIN_ID, 'Harassment at the 2026 worlds', m.id);
      insertMembershipDisciplineDecision(db, {
        member_id: m.id, outcome: 'expelled', decided_by: 'IFPA board', reason: 'Harassment at the 2026 worlds',
        notice_date: daysAgo(30), hearing_date: daysAgo(20), decision_date: daysAgo(10),
        notice_reasons: 'Abusive messages to three members after the 2026 worlds.',
      });
    });

    const shown = (html: string) => html.replace(/&#x27;/g, "'");
    const page = await request(createApp()).get(`/admin/members/${m.id}`).set('Cookie', adminCookie());
    expect(page.text).not.toContain(`action="/admin/members/${m.id}/restrict/lift"`);
    expect(shown(page.text)).toContain(EXPELLED_LIFT_BLOCKED);
    const preview = await post(`/admin/members/${m.id}/restrict/lift`, { reason: 'Mistake' });
    expect(preview.status).toBe(422);
    expect(shown(preview.text)).toContain(EXPELLED_LIFT_BLOCKED);
    expect((await lift(m.id)).status).toBe(422);
    expect(memberRow(m.id).restricted_at).not.toBeNull();
    expect(mailTemplates(m.id)).not.toContain('account_restriction_lifted');

    expect(outcomeOf(await decision(m.id, { outcome: 'expelled' }))).toBe('member_expelled');
    expect(memberRow(m.id).deleted_at).not.toBeNull();
    expect(decisionCount(m.id)).toBe(1);
  });
});

describe("recording the board's decision", () => {
  // Defect caught: a suspension or expulsion is carried out with less notice
  // than the bylaws give the member.
  it('refuses a suspension decided less than 15 days after notice, and accepts one at 15', async () => {
    const m = seedMember();
    const short = await decision(m.id, {
      outcome: 'suspended', suspended_until: isoDaysFromNow(30).slice(0, 10),
      notice_date: isoDaysAgo(24).slice(0, 10), hearing_date: isoDaysAgo(20).slice(0, 10),
      decision_date: isoDaysAgo(10).slice(0, 10),
    });
    expect(short.status).toBe(422);
    expect(decisionCount(m.id)).toBe(0);
    const ok = await decision(m.id, {
      outcome: 'suspended', suspended_until: isoDaysFromNow(30).slice(0, 10),
      notice_date: isoDaysAgo(25).slice(0, 10), hearing_date: isoDaysAgo(20).slice(0, 10),
      decision_date: isoDaysAgo(10).slice(0, 10),
    });
    expect(outcomeOf(ok)).toBe('discipline_recorded');
    expect(memberRow(m.id).restricted_at).not.toBeNull();
    expect(mailTemplates(m.id)).toContain('membership_discipline_suspended');
  });

  // Defect caught: a suspension or expulsion is carried out although the member
  // was heard less than 5 days before it took effect; or one inside that limit
  // is refused, counted from the notice instead of from the decision.
  it.each(['suspended', 'expelled'] as const)(
    'refuses a %s decided 4 days after the opportunity to be heard, and accepts 5',
    async (outcome) => {
      const m = seedMember();
      const until = outcome === 'suspended' ? isoDaysFromNow(30).slice(0, 10) : '';
      const late = await decision(m.id, {
        outcome, suspended_until: until,
        notice_date: daysAgo(40), hearing_date: daysAgo(14), decision_date: daysAgo(10),
      });
      expect(late.status).toBe(422);
      expect(decisionCount(m.id)).toBe(0);
      expect(memberRow(m.id).restricted_at).toBeNull();

      const inTime = await decision(m.id, {
        outcome, suspended_until: until,
        notice_date: daysAgo(40), hearing_date: daysAgo(15), decision_date: daysAgo(10),
      });
      expect(outcomeOf(inTime)).toBe(outcome === 'expelled' ? 'member_expelled' : 'discipline_recorded');
      expect(decisionCount(m.id)).toBe(1);
    },
  );

  // Defect caught: a board that gives long notice and hears the member well
  // before deciding has its decision refused.
  it('accepts notice on 1 March, a hearing on 20 March and a decision on 1 April', async () => {
    const m = seedMember();
    const res = await decision(m.id, {
      outcome: 'suspended', suspended_until: isoDaysFromNow(30).slice(0, 10),
      notice_date: '2025-03-01', hearing_date: '2025-03-20', decision_date: '2025-04-01',
    });
    expect(outcomeOf(res)).toBe('discipline_recorded');
  });

  // Defect caught: a decision resubmitted after a later-dated one is on file is
  // written, audited and mailed a second time.
  it('recognises a resubmitted decision when another decision is dated after it', async () => {
    const m = seedMember();
    await decision(m.id, { decision_date: daysAgo(3) });
    await decision(m.id, { decision_date: daysAgo(10) });
    const mailed = mailTemplates(m.id).length;
    expect(decisionCount(m.id)).toBe(2);
    expect(outcomeOf(await decision(m.id, { decision_date: daysAgo(10) }))).toBe('discipline_already_recorded');
    expect(decisionCount(m.id)).toBe(2);
    expect(mailTemplates(m.id)).toHaveLength(mailed);
    expect(audits(m.id, 'member.discipline_recorded')).toHaveLength(2);
  });

  // Defect caught: an administrator entering a decision already on file is told
  // the member is emailed, on the review page or after, when nothing is sent.
  it('says a decision already on file is on file, for every outcome but an expulsion, and sends nothing', async () => {
    const until = isoDaysFromNow(30).slice(0, 10);
    for (const o of [
      { outcome: 'no_action' },
      { outcome: 'other_sanction' },
      { outcome: 'suspended', suspended_until: until },
    ]) {
      const m = seedMember();
      const body = {
        decided_by: 'IFPA board', notice_date: daysAgo(30), hearing_date: daysAgo(20), decision_date: daysAgo(10),
        suspended_until: '', reason: 'Harassment at the 2026 worlds',
        notice_reasons: 'Abusive messages to three members after the 2026 worlds.', member_response: '', ...o,
      };
      const review = () => post(`/admin/members/${m.id}/discipline`, body);
      const confirmForm = `action="/admin/members/${m.id}/discipline/confirm"`;

      const first = await review();
      expect(first.text, o.outcome).toContain(confirmForm);
      expect(first.text, o.outcome).toContain('emailed');
      expect(outcomeOf(await decision(m.id, o)), o.outcome).toBe('discipline_recorded');
      const left = { row: memberRow(m.id), mail: mailTemplates(m.id) };
      expect(left.mail, o.outcome).toHaveLength(1);

      const again = await review();
      expect(again.status, o.outcome).toBe(200);
      expect(again.text, o.outcome).not.toContain(confirmForm);
      expect(again.text, o.outcome).not.toContain('is emailed');
      const repeat = await decision(m.id, o);
      expect(repeat.status, o.outcome).toBe(303);
      expect(outcomeOf(repeat), o.outcome).toBe('discipline_already_recorded');

      expect({ row: memberRow(m.id), mail: mailTemplates(m.id) }, o.outcome).toEqual(left);
      expect(decisionCount(m.id), o.outcome).toBe(1);
      expect(audits(m.id, 'member.discipline_recorded'), o.outcome).toHaveLength(1);
    }
  });

  // Defect caught: an older decision entered late lifts the suspension a newer
  // one imposed, or shortens it, or restricts a member a newer one cleared; or
  // the confirmation promises an effect it will not have.
  it('records an older decision entered late without changing the restriction a newer one left', async () => {
    const shown = (html: string) => html.replace(/&#x27;/g, "'");
    const preview = (id: string, o: Partial<Record<string, string>>) => post(`/admin/members/${id}/discipline`, {
      decided_by: 'IFPA board', outcome: 'other_sanction',
      notice_date: daysAgo(60), hearing_date: daysAgo(50), decision_date: daysAgo(20),
      suspended_until: '', reason: 'Older case', notice_reasons: 'An older case.', member_response: '', ...o,
    });
    const NO_EFFECT = 'A later decision is already on file, so this one is recorded and changes no restriction.';

    const suspended = seedMember();
    const until = isoDaysFromNow(30).slice(0, 10);
    await decision(suspended.id, { outcome: 'suspended', suspended_until: until, decision_date: daysAgo(3) });
    const before = memberRow(suspended.id);
    const older = { notice_date: daysAgo(60), hearing_date: daysAgo(50), decision_date: daysAgo(20) };
    for (const o of [
      { ...older, outcome: 'no_action' },
      { ...older, outcome: 'other_sanction' },
      { ...older, outcome: 'suspended', suspended_until: isoDaysFromNow(5).slice(0, 10) },
    ]) {
      expect(shown((await preview(suspended.id, o)).text), o.outcome).toContain(NO_EFFECT);
      expect(outcomeOf(await decision(suspended.id, o)), o.outcome).toBe('discipline_recorded');
      expect(memberRow(suspended.id), o.outcome).toEqual(before);
    }
    expect(decisionCount(suspended.id)).toBe(4);
    expect(audits(suspended.id, 'member.discipline_recorded')).toHaveLength(4);
    expect(audits(suspended.id, 'auth.account_restriction_lifted')).toHaveLength(0);
    expect(mailTemplates(suspended.id).sort()).toEqual([
      'membership_discipline_no_action', 'membership_discipline_other',
      'membership_discipline_suspended', 'membership_discipline_suspended_past',
    ]);

    const cleared = seedMember();
    await decision(cleared.id, { outcome: 'no_action', decision_date: daysAgo(3) });
    await decision(cleared.id, { ...older, outcome: 'suspended', suspended_until: until });
    expect(memberRow(cleared.id).restricted_at).toBeNull();

    // Decided the same day, the one recorded second stands, as it always has.
    const sameDay = seedMember();
    await decision(sameDay.id, { outcome: 'suspended', suspended_until: until, decision_date: daysAgo(3) });
    expect(shown((await preview(sameDay.id, { outcome: 'no_action', decision_date: daysAgo(3) })).text)).not.toContain(NO_EFFECT);
    await decision(sameDay.id, { outcome: 'no_action', decision_date: daysAgo(3) });
    expect(memberRow(sameDay.id).restricted_at).toBeNull();

    // An expulsion takes effect whatever is dated after it.
    const expelled = seedMember();
    await decision(expelled.id, { outcome: 'no_action', decision_date: daysAgo(3) });
    expect(shown((await preview(expelled.id, { outcome: 'expelled' })).text)).not.toContain(NO_EFFECT);
    expect(outcomeOf(await decision(expelled.id, { ...older, outcome: 'expelled' }))).toBe('member_expelled');
    expect(memberRow(expelled.id).deleted_at).not.toBeNull();
  });

  // Defect caught: a suspension whose end date has already come is previewed
  // as restricting the account, although recording it restricts nobody.
  it('previews a suspension that has already ended without saying the account is restricted', async () => {
    const m = seedMember();
    const ended = await post(`/admin/members/${m.id}/discipline`, {
      decided_by: 'IFPA board', outcome: 'suspended',
      notice_date: daysAgo(60), hearing_date: daysAgo(50), decision_date: daysAgo(20),
      suspended_until: daysAgo(5), reason: 'Older case', notice_reasons: 'An older case.', member_response: '',
    });
    expect(ended.status).toBe(200);
    expect(ended.text).not.toContain('The account is restricted until the end date');
  });

  // Defect caught: another decision recorded while an expulsion waits for its
  // deletion to finish lifts the restriction, or gives it an end date the daily
  // pass then lifts it on, and the expelled member signs in again.
  it('refuses any further decision on an expelled member, in the preview too, and never lifts one', async () => {
    const { EXPELLED_LIFT_BLOCKED } = await import('../../src/services/memberDisciplineService');
    const m = seedMember();
    withDb((db) => {
      db.prepare('UPDATE members SET restricted_at = ?, restricted_by = ?, restriction_reason = ? WHERE id = ?')
        .run(isoDaysAgo(1), ADMIN_ID, 'Harassment at the 2026 worlds', m.id);
      insertMembershipDisciplineDecision(db, {
        member_id: m.id, outcome: 'expelled', decided_by: 'IFPA board', reason: 'Harassment at the 2026 worlds',
        notice_date: daysAgo(30), hearing_date: daysAgo(20), decision_date: daysAgo(10),
        notice_reasons: 'Abusive messages to three members after the 2026 worlds.',
      });
    });
    const before = memberRow(m.id);
    for (const o of [
      { outcome: 'no_action', decision_date: daysAgo(2) },
      { outcome: 'suspended', suspended_until: isoDaysFromNow(5).slice(0, 10), decision_date: daysAgo(2) },
      { outcome: 'expelled', reason: 'Another reason' },
    ]) {
      const body = {
        decided_by: 'IFPA board', notice_date: daysAgo(30), hearing_date: daysAgo(20), decision_date: daysAgo(10),
        suspended_until: '', reason: 'Harassment at the 2026 worlds',
        notice_reasons: 'Abusive messages to three members after the 2026 worlds.', member_response: '', ...o,
      };
      const previewed = await post(`/admin/members/${m.id}/discipline`, body);
      expect(previewed.status, o.outcome).toBe(422);
      expect(previewed.text.replace(/&#x27;/g, "'"), o.outcome).toContain(EXPELLED_LIFT_BLOCKED);
      expect((await post(`/admin/members/${m.id}/discipline/confirm`, body)).status, o.outcome).toBe(422);
    }
    expect(decisionCount(m.id)).toBe(1);
    expect(memberRow(m.id)).toEqual(before);
    // The same decision again still previews, since recording it finishes the deletion.
    expect((await post(`/admin/members/${m.id}/discipline`, {
      decided_by: 'IFPA board', outcome: 'expelled', notice_date: daysAgo(30), hearing_date: daysAgo(20),
      decision_date: daysAgo(10), suspended_until: '', reason: 'Harassment at the 2026 worlds',
      notice_reasons: 'Abusive messages to three members after the 2026 worlds.', member_response: '',
    })).status).toBe(200);

    // A row holding an ended date beside the expulsion is left restricted.
    withDb((db) => db.prepare('UPDATE members SET restricted_until = ? WHERE id = ?').run(daysAgo(1), m.id));
    const { memberDisciplineService } = await import('../../src/services/memberDisciplineService');
    memberDisciplineService.runDailyPass();
    expect(memberRow(m.id).restricted_at).not.toBeNull();
    expect(mailTemplates(m.id)).not.toContain('account_restriction_lifted');
  });

  // Defect caught: the decision is recorded without the reasons the notice
  // gave, or with reasons or a response longer than the form allows.
  it('refuses missing or over-long notice reasons and an over-long response, at the exact limits', async () => {
    const m = seedMember();
    expect((await decision(m.id, { notice_reasons: '   ' })).status).toBe(422);
    // Limits from the board's paper process: a notice's reasons run to a few
    // paragraphs, a member's reply to a long letter.
    expect((await decision(m.id, { notice_reasons: 'r'.repeat(2001) })).status).toBe(422);
    expect((await decision(m.id, { member_response: 'w'.repeat(10001) })).status).toBe(422);
    expect(decisionCount(m.id)).toBe(0);

    const atLimits = await decision(m.id, { notice_reasons: 'r'.repeat(2000), member_response: 'w'.repeat(10000) });
    expect(outcomeOf(atLimits)).toBe('discipline_recorded');
    expect(decisionRows(m.id)).toEqual([{ notice_reasons: 'r'.repeat(2000), member_response: 'w'.repeat(10000) }]);
  });

  // Defect caught: the confirmation drops the reasons or the response, so the
  // decision the administrator confirms is refused or stored without them; a
  // blank response is stored as an empty reply rather than none received; or
  // the member's own words reach the audit log.
  it('carries both through the confirmation, stores a blank response as none, and keeps both out of the audit row', async () => {
    const m = seedMember();
    // Pasted from a letter: two paragraphs, which the confirmation must keep.
    const reasons = 'Abusive messages to three members.\n\nThreats made at the event.';
    const preview = await post(`/admin/members/${m.id}/discipline`, {
      decided_by: 'IFPA board', outcome: 'other_sanction',
      notice_date: daysAgo(30), hearing_date: daysAgo(20), decision_date: daysAgo(10),
      suspended_until: '', reason: 'Harassment', notice_reasons: reasons, member_response: '  ',
    });
    expect(preview.status).toBe(200);
    expect(decisionCount(m.id)).toBe(0);

    // Submit the confirmation exactly as rendered: its hidden fields.
    const hidden: Record<string, string> = {};
    for (const [, name, value] of preview.text.matchAll(/<input type="hidden" name="([a-z_]+)" value="([^"]*)"/g)) {
      hidden[name] = value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    }
    expect(hidden.notice_reasons).toBe(reasons);
    const confirmed = await post(`/admin/members/${m.id}/discipline/confirm`, hidden);
    expect(outcomeOf(confirmed)).toBe('discipline_recorded');
    expect(decisionRows(m.id)).toEqual([{ notice_reasons: reasons, member_response: null }]);

    const withReply = seedMember();
    const reply = 'I deny sending those messages.';
    await decision(withReply.id, { member_response: reply });
    expect(decisionRows(withReply.id)[0].member_response).toBe(reply);
    const row = audits(withReply.id, 'member.discipline_recorded')[0];
    const audited = `${row.reason_text} ${row.metadata_json}`;
    expect(audited).not.toContain(reply);
    expect(audited).not.toContain('Abusive messages to three members');
  });

  // Defect caught: a board decision is recorded against an administrator, the
  // platform's own account, the administrator recording it or an account already
  // gone, and carried out on somebody it must not touch.
  it('refuses a decision on an administrator, the system account, your own account and a deleted one, in the review too', async () => {
    const deleted = seedMember();
    withDb((db) => db.prepare('UPDATE members SET deleted_at = ? WHERE id = ?').run(isoDaysAgo(3), deleted.id));
    const targets = { administrator: seedMember({ isAdmin: 1 }).id, system: SYSTEM_ID, own: ADMIN_ID, deleted: deleted.id };
    for (const [state, id] of Object.entries(targets)) {
      const before = memberRow(id);
      const preview = await post(`/admin/members/${id}/discipline`, {
        decided_by: 'IFPA board', outcome: 'expelled', notice_date: daysAgo(30), hearing_date: daysAgo(20),
        decision_date: daysAgo(10), suspended_until: '', reason: 'r', notice_reasons: 'r', member_response: '',
      });
      expect(preview.status, state).toBe(422);
      expect((await decision(id, { outcome: 'expelled' })).status, state).toBe(422);
      expect(decisionCount(id), state).toBe(0);
      expect(memberRow(id), state).toEqual(before);
    }
  });

  // Defect caught: a suspension takes away the tier the member holds, or tells
  // the public the member was suspended.
  it('suspends without changing the tier or anything a visitor sees', async () => {
    const m = seedMember();
    withDb((db) => insertMemberTierGrant(db, { member_id: m.id, new_tier_status: 'tier1', reason_code: 'purchase.tier1' }));
    const other = seedMember();
    const asMember = async () => (await request(createApp()).get(`/members/${m.slug}`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: other.id })}`)).text.replace(/nonce="[^"]*"/g, '');
    const [tier, page] = [tierRow(m.id), await asMember()];
    expect(page).toContain('Member ');
    await decision(m.id, { outcome: 'suspended', suspended_until: isoDaysFromNow(30).slice(0, 10) });
    expect(memberRow(m.id).restricted_at).not.toBeNull();
    expect(tierRow(m.id)).toEqual(tier);
    expect(await asMember()).toBe(page);
  });

  // Defect caught: the next administrator cannot see what the board already
  // decided about this member, or sees another member's decision.
  it('lists every past decision on the member\'s record', async () => {
    const m = seedMember();
    await decision(m.id, { reason: 'First warning given', decision_date: daysAgo(10) });
    await decision(m.id, { reason: 'Second warning given', decision_date: daysAgo(4) });
    const other = seedMember();
    const recordOf = async (id: string) => (await request(createApp()).get(`/admin/members/${id}`).set('Cookie', adminCookie())).text;
    const page = await recordOf(m.id);
    expect(page).toContain('First warning given');
    expect(page).toContain('Second warning given');
    expect(await recordOf(other.id)).not.toContain('warning given');
  });

  // Defect caught: the form leaves out the five days the bylaws give, so the
  // board's decision is refused only once it is typed; or the refusal names a
  // date no field on the form carries.
  it('states the five-day rule on the form and names the field in its refusals', async () => {
    const m = seedMember();
    const form = await request(createApp()).get(`/admin/members/${m.id}`).set('Cookie', adminCookie());
    expect(form.text).toContain('and the opportunity to be heard must be at least 5 days before the decision date.');
    const late = await decision(m.id, { outcome: 'expelled', hearing_date: daysAgo(12) });
    expect(late.text).toContain('the opportunity to be heard must be at least 5 days before the decision date.');
    const unread = await decision(m.id, { hearing_date: 'soon' });
    expect(unread.text).toContain('Enter the opportunity to be heard as a date.');
    expect(`${late.text}${unread.text}`).not.toMatch(/hearing date/i);
  });

  // Defect caught: the member is told their account is no longer restricted when
  // it never was, or a suspension already over tells them they cannot sign in.
  it('tells the member what the decision did to their account', async () => {
    const bodyFor = (id: string, template: string) => withDb((db) => (db.prepare(
      'SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = ?',
    ).get(id, template) as { body_text: string }).body_text);
    const LIFTED = 'Your account is no longer restricted.';

    const free = seedMember();
    await decision(free.id);
    expect(bodyFor(free.id, 'membership_discipline_other')).not.toContain(LIFTED);
    const held = seedMember();
    await restrict(held.id);
    await decision(held.id);
    expect(bodyFor(held.id, 'membership_discipline_other')).toContain(LIFTED);

    const past = { outcome: 'suspended', suspended_until: daysAgo(2), decision_date: daysAgo(5) };
    const served = seedMember();
    await decision(served.id, past);
    expect(bodyFor(served.id, 'membership_discipline_suspended_past')).not.toContain(LIFTED);
    const servedHeld = seedMember();
    await restrict(servedHeld.id);
    await decision(servedHeld.id, past);
    expect(memberRow(servedHeld.id).restricted_at).toBeNull();
    expect(bodyFor(servedHeld.id, 'membership_discipline_suspended_past')).toContain(LIFTED);

    const running = seedMember();
    await restrict(running.id);
    await decision(running.id, { outcome: 'suspended', suspended_until: isoDaysFromNow(9).slice(0, 10) });
    expect(bodyFor(running.id, 'membership_discipline_suspended')).toContain('cannot sign in');
  });

  // Defect caught: once the board rules for a lesser outcome the account stays
  // locked; a resubmitted decision is recorded twice.
  it('lifts a standing restriction on any other outcome, and records a resubmission once', async () => {
    const m = seedMember();
    await restrict(m.id);
    expect(outcomeOf(await decision(m.id))).toBe('discipline_recorded');
    expect(memberRow(m.id).restricted_at).toBeNull();
    expect(mailTemplates(m.id)).toContain('membership_discipline_other');
    await decision(m.id);
    expect(decisionCount(m.id)).toBe(1);
    // A resubmission that adds the member's response is a new decision record,
    // not a repeat of the first.
    await decision(m.id, { member_response: 'A late reply.' });
    expect(decisionCount(m.id)).toBe(2);
  });

  // Defect caught: an expelled member keeps the account, can register again
  // with the same address, is sent the ordinary deletion notice that says the
  // address frees up, or has their address written into the audit log.
  it('expels: bars the address, deletes the account, sends the expulsion notice, and keeps the address out of the audit row', async () => {
    const m = seedMember();
    const res = await decision(m.id, { outcome: 'expelled' });
    expect(outcomeOf(res)).toBe('member_expelled');
    expect(memberRow(m.id).deleted_at).not.toBeNull();
    const templates = mailTemplates(m.id);
    expect(templates).toContain('membership_expelled');
    expect(templates).not.toContain('account_deleted_by_admin');
    const row = audits(m.id, 'member.discipline_recorded')[0];
    expect(`${row.reason_text} ${row.metadata_json}`).not.toContain(m.email);
    const barred = withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM barred_email_hashes').get() as { n: number }).n);
    expect(barred).toBeGreaterThanOrEqual(1);

    // The barred address gets the same response as any other address and no
    // account; a fresh address beside it gets an account.
    const register = (email: string) => request(createApp()).post('/register').type('form').send({
      givenNames: 'Come', familyName: 'Back', email, password: 'comeback-pass-1', confirmPassword: 'comeback-pass-1',
      bylaws_agreed: '1',
    });
    const countFor = (email: string) => withDb((db) => (db.prepare(
      'SELECT COUNT(*) AS n FROM members WHERE login_email_normalized = ?',
    ).get(email) as { n: number }).n);
    const fresh = await register('amr-fresh@example.com');
    const blocked = await register(m.email.toUpperCase());
    expect(blocked.status).toBe(fresh.status);
    expect(blocked.headers.location).toBe(fresh.headers.location);
    expect(countFor('amr-fresh@example.com')).toBe(1);
    expect(countFor(m.email)).toBe(1);
    const notice = withDb((db) => (db.prepare(
      "SELECT COUNT(*) AS n FROM outbox_emails WHERE template_key = 'registration_refused_barred' AND lower(recipient_email) = ?",
    ).get(m.email) as { n: number }).n);
    expect(notice).toBe(1);

    // The purge at the end of the grace period erases the administrator's
    // reason along with the rest of the account's personal data.
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    expect(withDb((db) => (db.prepare('SELECT restriction_reason FROM members WHERE id = ?')
      .get(m.id) as { restriction_reason: string | null }).restriction_reason)).not.toBeNull();
    await operationsPlatformService.runPiiPurgeScan({ now: new Date(Date.parse(isoDaysFromNow(400))) });
    const purged = withDb((db) => db.prepare(
      'SELECT personal_data_purged_at, restricted_at, restriction_reason FROM members WHERE id = ?',
    ).get(m.id) as { personal_data_purged_at: string | null; restricted_at: string | null; restriction_reason: string | null });
    expect(purged.personal_data_purged_at).not.toBeNull();
    expect(purged.restricted_at).toBeNull();
    expect(purged.restriction_reason).toBeNull();
  });
});

describe('the daily discipline pass', () => {
  // Defect caught: an ended suspension never lifts, an administrator's
  // open-ended restriction is lifted by the job, or a decision inside the
  // challenge window is deleted.
  it('lifts ended suspensions only and deletes only decisions past retention, through its registry entry', async () => {
    const suspended = seedMember();
    await decision(suspended.id, { outcome: 'suspended', suspended_until: isoDaysFromNow(5).slice(0, 10) });
    const adminRestricted = seedMember();
    await restrict(adminRestricted.id);

    const [oldPurged, recentPurged] = withDb((db) => [isoDaysAgo(400), isoDaysAgo(30)].map((purgedAt, i) => {
      const id = insertMember(db, {
        id: `amr-purged-${i}`, slug: `amr_purged_${i}`, deleted_at: purgedAt, personal_data_purged_at: purgedAt,
      });
      insertMembershipDisciplineDecision(db, { member_id: id });
      return id;
    }));

    const { JOBS } = await import('../../src/services/jobRegistry');
    const job = JOBS.find((j) => j.name === 'SYS_Apply_Membership_Discipline')!;
    // On the suspension's end date itself: the member is restored that day.
    const now = new Date(Date.parse(isoDaysFromNow(5)));
    await job.run({ now, reapExpiredMediaJobs: async () => ({ reclaimedIds: [] }) });

    expect(memberRow(suspended.id).restricted_at).toBeNull();
    expect(audits(suspended.id, 'auth.account_restriction_lifted')).toMatchObject([{ actor_type: 'system' }]);
    expect(mailTemplates(suspended.id)).toContain('account_restriction_lifted');
    expect(memberRow(adminRestricted.id).restricted_at).not.toBeNull();
    expect(decisionCount(oldPurged)).toBe(0);
    expect(decisionCount(recentPurged)).toBe(1);
    expect(decisionCount(suspended.id)).toBe(1);
    const runs = withDb((db) => (db.prepare(
      "SELECT COUNT(*) AS n FROM system_job_runs WHERE job_name = 'SYS_Apply_Membership_Discipline'",
    ).get() as { n: number }).n);
    expect(runs).toBe(1);
  });

  // Defect caught: the purge, or the daily pass once the decision is past
  // retention, also forgets the address, and the expelled member registers again.
  it('keeps an expelled address barred after the purge and after the decision itself is gone', async () => {
    const m = seedMember();
    await decision(m.id, { outcome: 'expelled' });
    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    await operationsPlatformService.runPiiPurgeScan({ now: new Date(Date.parse(isoDaysFromNow(400))) });
    const { JOBS } = await import('../../src/services/jobRegistry');
    await JOBS.find((j) => j.name === 'SYS_Apply_Membership_Discipline')!
      .run({ now: new Date(Date.parse(isoDaysFromNow(4000))), reapExpiredMediaJobs: async () => ({ reclaimedIds: [] }) });
    expect(decisionCount(m.id), 'the decision itself is past retention').toBe(0);

    const register = (email: string) => request(createApp()).post('/register').type('form').send({
      givenNames: 'Come', familyName: 'Back', email, password: 'comeback-pass-1', confirmPassword: 'comeback-pass-1',
      bylaws_agreed: '1',
    });
    const accountsFor = (email: string) => withDb((db) => (db.prepare(
      'SELECT COUNT(*) AS n FROM members WHERE login_email_normalized = ?',
    ).get(email) as { n: number }).n);
    const fresh = await register('amr-fresh-later@example.com');
    const barred = await register(m.email);
    expect(accountsFor('amr-fresh-later@example.com')).toBe(1);
    expect(accountsFor(m.email)).toBe(0);
    expect([barred.status, barred.headers.location]).toEqual([fresh.status, fresh.headers.location]);
  });
});
