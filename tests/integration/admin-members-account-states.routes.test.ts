/**
 * What the administrator's member record offers, promises and does for members
 * in each account state, driven through the rendered forms.
 *
 * The contract: a deceased member whose contact details were cleared is still
 * on record, so an administrator can correct their name, address, profile and
 * biography and undo their claims, while an erased account accepts nothing.
 * A page says the member is emailed only when the notice reaches them. A
 * control that would be refused is not offered, and its write refuses it. A
 * tier raised above Tier 0 ends the Active Player period. A deleted director's
 * standing ends with the account. An untouched profile form changes nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import request from '../fixtures/supertestWithOrigin';
import { isoDaysAgo, isoDaysFromNow } from '../fixtures/clock';
import {
  insertMember, insertErasureLog, insertHistoricalPerson, insertLegacyMember, insertEvent, insertRegistration,
  insertMediaFlag, insertMediaItem, insertMemberAnnouncement, insertWorkQueueItem, insertClub, insertClubLeader, insertMembershipDisciplineDecision,
  createMemberAtTier, createTier0WithActivePlayer, createTier3WithUnderlying, createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7714');
process.env.PAYMENT_ADAPTER = 'stub';

const ADMIN_ID = 'mas_admin';
const NOT_EMAILED = 'The member is not emailed.';

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
let admin: Browser;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let identity: typeof import('../../src/services/identityAccessService').identityAccessService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let members: typeof import('../../src/services/memberService').memberService;

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: ADMIN_ID, login_email: 'mas-admin@example.com', is_admin: 1 });
  app = (await importApp())();
  identity = (await import('../../src/services/identityAccessService')).identityAccessService;
  members = (await import('../../src/services/memberService')).memberService;
  admin = new Browser(app).signedInAs({ id: ADMIN_ID }, 'admin');
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const recordOf = (id: string) => `/admin/members/${id}`;
const row = (id: string) => db.prepare('SELECT * FROM members WHERE id = ?').get(id) as Record<string, unknown>;
const auditsOf = (id: string, action: string) => (db.prepare(
  'SELECT actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
).all(id, action) as Array<{ actor_type: string; actor_member_id: string; reason_text: string; metadata_json: string }>)
  .map((a) => ({ ...a, metadata: JSON.parse(a.metadata_json) as Record<string, unknown> }));
const mailTo = (id: string): string[] => (db.prepare(
  'SELECT template_key FROM outbox_emails WHERE recipient_member_id = ?',
).all(id) as Array<{ template_key: string }>).map((r) => r.template_key);
const tierOf = (id: string) => (db.prepare(
  'SELECT tier_status AS t FROM member_tier_current WHERE member_id = ?',
).get(id) as { t: string }).t;
const actionsOn = async (id: string) => formsOn((await admin.visit(recordOf(id))).html).map((f) => f.action);

/** Open the record, fill in one of its forms and send it, reaching the review page. */
async function review(id: string, path: string, answers: Record<string, string> = {}): Promise<Page> {
  return admin.submit(theForm(await admin.visit(recordOf(id)), `${recordOf(id)}/${path}`), answers);
}
const confirm = (page: Page, id: string, path: string) =>
  admin.submit(theForm(page, `${recordOf(id)}/${path}/confirm`));
/** A crafted post, for what the page no longer offers. */
const post = (id: string, path: string, body: Record<string, string>) => request(app)
  .post(`${recordOf(id)}/${path}`)
  .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`)
  .type('form').send(body);

/** A member who died long enough ago that the cleanup cleared their contact details. */
async function clearedDeceased(slug: string, over: Parameters<typeof insertMember>[1] = {}): Promise<string> {
  const id = insertMember(db, {
    id: slug, slug, login_email: `${slug}@example.com`, real_name: 'Dana Departed', display_name: 'Dana Departed',
    birth_date: '1970-02-03', gender: 'female', is_deceased: 1, deceased_at: isoDaysAgo(90), ...over,
  });
  await members.scrubDeceasedMemberPII(id);
  expect(row(id)).toMatchObject({ birth_date: null, login_email: null });
  expect(row(id).personal_data_purged_at).not.toBeNull();
  return id;
}

/** An account whose personal details were erased. */
function erased(slug: string): string {
  const id = insertMember(db, {
    id: slug, slug, real_name: 'Erased Member', display_name: 'Erased Member',
    deleted_at: isoDaysAgo(100), personal_data_purged_at: isoDaysAgo(5),
  });
  insertErasureLog(db, id, { erasure_kind: 'account_pii_purge' });
  return id;
}

describe('a deceased member whose contact details were cleared', () => {
  // Defect caught: a memorial record with a misspelled name, a wrong country or
  // an offensive biography can never be put right once the cleanup has run.
  it('still has their name, address, profile and biography corrected', async () => {
    const id = await clearedDeceased('mas_memorial', { bio: 'Words to clear.', city: 'Oldtown' });

    await confirm(await review(id, 'name', { given_names: 'Dina', display_name: 'Dina Departed', reason: 'Misspelled.' }), id, 'name');
    expect(row(id)).toMatchObject({ display_name: 'Dina Departed', given_names: 'Dina' });

    await confirm(await review(id, 'slug', { slug: 'dina_departed', reason: 'Matches the name.' }), id, 'slug');
    expect(row(id).slug).toBe('dina_departed');

    const profile = await review(id, 'profile', { city: 'Newtown', reason: 'The family wrote.' });
    expect(profile.status).toBe(200);
    await confirm(profile, id, 'profile');
    expect(row(id)).toMatchObject({ city: 'Newtown', birth_date: null, gender: null });

    await confirm(await review(id, 'bio/clear', { reason: 'Broke the standards.' }), id, 'bio/clear');
    expect(row(id).bio).toBe('');
  });

  // Defect caught: a half-typed or impossible date passes because blank does,
  // or a living member's date can be blanked.
  it('takes a blank date of birth only where the clearing removed it', async () => {
    const id = await clearedDeceased('mas_dateless');
    expect((await review(id, 'profile', { birthDay: '31', birthMonth: '2', birthYear: '1970', reason: 'Trying.' })).status).toBe(422);
    const living = insertMember(db, { id: 'mas_living', slug: 'mas_living', login_email: 'mas-living@example.com', birth_date: '1980-01-02' });
    expect((await review(living, 'profile', { birthDay: '', birthMonth: '', birthYear: '', reason: 'Trying.' })).status).toBe(422);
    expect(row(living).birth_date).toBe('1980-01-02');
  });

  // Defect caught: a namesake's record stays locked to a dead member's account,
  // with nothing on the page to show it, so its real owner can never claim it.
  it('shows their identity links and has a wrong claim undone', async () => {
    insertLegacyMember(db, { legacy_member_id: 'LM-mas-1', real_name: 'Dana Departed', display_name: 'Dana Departed' });
    const id = insertMember(db, {
      id: 'mas_claimed', slug: 'mas_claimed', login_email: 'mas-claimed@example.com', real_name: 'Dana Departed', display_name: 'Dana Departed',
    });
    identity.claimLegacyAccount(id, 'LM-mas-1');
    db.prepare('UPDATE members SET is_deceased = 1, deceased_at = ? WHERE id = ?').run(isoDaysAgo(90), id);
    await members.scrubDeceasedMemberPII(id);

    // The competition record they hold still names them as its holder, so its
    // name is corrected on the member and never apart from them.
    insertHistoricalPerson(db, { person_id: 'HP-mas-1', person_name: 'Dana Departed' });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run('HP-mas-1', id);
    const held = await admin.visit('/admin/historical-records/HP-mas-1/correction');
    expect(held.html).toContain(`href="${recordOf(id)}"`);
    db.prepare('UPDATE members SET historical_person_id = NULL WHERE id = ?').run(id);

    const page = await admin.visit(recordOf(id));
    expect(page.html).toContain('LM-mas-1');
    const preview = await review(id, 'claim/undo', { reason: 'A namesake.' });
    expect(preview.status).toBe(200);
    await confirm(preview, id, 'claim/undo');
    expect(row(id).legacy_member_id).toBeNull();
    expect(auditsOf(id, 'claim.revert_applied')).toHaveLength(1);
  });

  // Defect caught: allowing the memorial record also reopens an erased one, and
  // a correction writes personal data back onto it for good.
  it('is told apart from an erased account, which accepts nothing and offers nothing', async () => {
    const id = erased('mas_erased');
    const before = row(id);
    const offered = await actionsOn(id);
    for (const path of ['name', 'slug', 'profile', 'bio/clear', 'tier', 'active-player', 'deceased', 'claim/undo', 'login-email']) {
      expect(offered, path).not.toContain(`${recordOf(id)}/${path}`);
    }
    const attempts: Array<[string, Record<string, string>]> = [
      ['name', { given_names: 'New', family_name: 'Name', display_name: 'New Name', reason: 'r' }],
      ['slug', { slug: 'erased_member', reason: 'r' }],
      ['profile', { city: 'X', country: 'France', reason: 'r' }],
      ['bio/clear', { reason: 'r' }],
      ['claim/undo', { reason: 'r' }],
      ['tier', { tier: 'tier1', reason: 'r' }],
      ['active-player', { expires_on: isoDaysFromNow(30).slice(0, 10), reason: 'r' }],
      ['deceased', {}],
    ];
    for (const [path, body] of attempts) {
      for (const step of [path, `${path}/confirm`]) {
        expect((await post(id, step, body)).status, step).toBe(422);
      }
    }
    expect(row(id)).toEqual(before);
    expect(tierOf(id)).toBe('tier0');
  });
});

describe('what each action says about emailing the member', () => {
  type Act = { path: string; answers: Record<string, string>; promise: string; done?: string };
  const REASON = 'A written reason.';
  // The sentence each preview promises an email in, for a member it reaches.
  const ACTS: Act[] = [
    // Before the tier, because only a Tier 0 member can hold Active Player status.
    { path: 'active-player', answers: { expires_on: '2099-01-01', reason: REASON }, promise: 'The member is emailed that their standing was corrected' },
    { path: 'tier', answers: { tier: 'tier1', reason: REASON }, promise: 'The member is emailed about a change to their membership status.' },
    { path: 'bio/clear', answers: { reason: REASON }, promise: 'the member is emailed the reason', done: 'the member has been emailed your reason' },
    { path: 'claim/undo', answers: { reason: REASON }, promise: 'They are emailed your reason.', done: 'the member has been emailed your reason' },
    { path: 'restrict', answers: { reason: REASON }, promise: 'The member is emailed your reason, that the IFPA board', done: 'has been emailed your reason' },
    { path: 'restrict/lift', answers: { reason: REASON }, promise: 'The member is emailed that the restriction is lifted', done: 'can sign in again and has been emailed.' },
  ];

  function reachable(slug: string, over: Parameters<typeof insertMember>[1] = {}): string {
    insertLegacyMember(db, { legacy_member_id: `LM-${slug}`, real_name: 'Rae Reached', display_name: 'Rae Reached' });
    const id = insertMember(db, {
      id: slug, slug, login_email: `${slug}@example.com`, real_name: 'Rae Reached', display_name: 'Rae Reached',
      bio: 'A few words.', ...over,
    });
    identity.claimLegacyAccount(id, `LM-${slug}`);
    return id;
  }
  const PAST = 'The member was not emailed.';

  // Defect caught: an administrator is told a member was emailed the reason
  // when their mailbox bounced, so nobody tells them another way.
  it('promises an email to a member it reaches, and says so when it will not reach them', async () => {
    const heard = reachable('mas_heard');
    const silent = reachable('mas_silent', { email_status: 'bounced' });
    // The reset link is the one mail that does reach them, because sending it
    // lifts the provider's block first, so its own panel rightly promises it.
    const panels = (await admin.visit(recordOf(silent))).html.split('<details').filter(
      (panel) => !panel.includes(`action="${recordOf(silent)}/reset-link"`),
    ).join('<details');
    expect(panels).not.toMatch(/the member is emailed|emails the member|emails them|is emailed the reason/i);
    // The page's notes say no correction reaches this member, so they name the
    // one act on the page that does, and only where the page offers it.
    const exception = 'The one exception is the password reset link, which takes no reason.';
    expect(panels).toContain(`${NOT_EMAILED} ${exception}`);
    expect((await admin.visit(recordOf(heard))).html).not.toContain(exception);
    expect((await admin.visit(recordOf(heard))).html).toContain('The member is emailed when their membership status changes.');

    for (const act of ACTS) {
      const good = await review(heard, act.path, act.answers);
      expect(good.html, act.path).toContain(act.promise);
      expect(good.html, act.path).not.toContain(NOT_EMAILED);
      const before = mailTo(heard).length;
      const goodDone = await confirm(good, heard, act.path);
      expect(mailTo(heard).length, `${act.path} mails a member it reaches`).toBe(before + 1);
      if (act.done) expect(goodDone.html, act.path).toContain(act.done);

      const none = await review(silent, act.path, act.answers);
      expect(none.html, act.path).toContain(NOT_EMAILED);
      expect(none.html, act.path).not.toContain(act.promise);
      const noneDone = await confirm(none, silent, act.path);
      expect(noneDone.html, act.path).toContain('form-success-banner');
      if (act.done) {
        expect(noneDone.html, act.path).toContain(PAST);
        expect(noneDone.html, act.path).not.toMatch(/has been emailed/);
      }
    }
    expect(mailTo(silent)).toEqual([]);
  });

  const decision = (outcome: string): Record<string, string> => ({
    decided_by: 'IFPA board', outcome, notice_date: isoDaysAgo(40).slice(0, 10),
    hearing_date: isoDaysAgo(20).slice(0, 10), decision_date: isoDaysAgo(5).slice(0, 10),
    reason: 'Harassment.', notice_reasons: 'Harassment at an event.',
  });

  // Defect caught: recording the board's decision on a member no mail reaches
  // reports that they were told, when the bylaws' year to challenge is running.
  it('tells the truth about a board decision and an expulsion', async () => {
    const heard = reachable('mas_judged');
    const silent = reachable('mas_judged_silent', { email_status: 'complained' });
    const ok = await review(heard, 'discipline', decision('other_sanction'));
    expect(ok.html).toContain('The member is emailed the decision.');
    expect((await confirm(ok, heard, 'discipline')).html).toContain('the member has been emailed it');
    const expelled = await confirm(await review(heard, 'discipline', decision('expelled')), heard, 'discipline');
    expect(expelled.html).toContain('the member has been emailed the decision');
    expect(mailTo(heard)).toContain('membership_expelled');

    const none = await review(silent, 'discipline', decision('other_sanction'));
    expect(none.html).toContain(NOT_EMAILED);
    expect(none.html).not.toContain('The member is emailed');
    expect((await confirm(none, silent, 'discipline')).html).toContain(PAST);
    const out = await confirm(await review(silent, 'discipline', decision('expelled')), silent, 'discipline');
    expect(out.html).toContain('The expulsion is recorded.');
    expect(out.html).toContain(PAST);
    expect(mailTo(silent)).toEqual([]);
  });

  // Defect caught: the page of an account already deleted promises an email the
  // platform no longer sends.
  it('promises nothing on an account that is already deleted, whose own deletion still reports its notice', async () => {
    const id = reachable('mas_goner');
    const done = await confirm(await review(id, 'delete', { reason: REASON }), id, 'delete');
    expect(done.html).toContain('the member has been emailed your reason');
    expect(mailTo(id)).toContain('account_deleted_by_admin');
    const undo = await review(id, 'claim/undo', { reason: REASON });
    expect(undo.html).toContain(NOT_EMAILED);
    const undone = await confirm(undo, id, 'claim/undo');
    expect(undone.html).toContain(PAST);
    expect(mailTo(id)).toEqual(['account_deleted_by_admin']);
  });
});

describe('raising a Tier 0 Active Player', () => {
  // Defect caught: a member moved up to Tier 1 by an administrator keeps a
  // running Active Player period, which only a Tier 0 member can hold and
  // which would come back to life if the tier were ever corrected down.
  it('ends the Active Player period with the tier change, and says so first', async () => {
    const id = createTier0WithActivePlayer(db, { id: 'mas_ap', slug: 'mas_ap', expiresAt: isoDaysFromNow(200) });
    const preview = await review(id, 'tier', { tier: 'tier1', reason: 'Paid by cheque.' });
    expect(preview.html).toContain('This ends their Active Player period.');
    await confirm(preview, id, 'tier');
    expect(tierOf(id)).toBe('tier1');
    expect(db.prepare(
      'SELECT change_type, reason_code, actor_member_id FROM active_player_grants WHERE member_id = ? AND change_type = ?',
    ).all(id, 'end')).toEqual([
      { change_type: 'end', reason_code: 'membership_upgrade_ended_active_player', actor_member_id: ADMIN_ID },
    ]);

    await confirm(await review(id, 'tier', { tier: 'tier0', reason: 'The cheque bounced.' }), id, 'tier');
    expect(db.prepare('SELECT is_active_player AS a FROM member_active_player_current WHERE member_id = ?').get(id)).toEqual({ a: 0 });

    const plain = createMemberAtTier(db, { id: 'mas_no_ap', slug: 'mas_no_ap', tier: 'tier0' });
    expect((await review(plain, 'tier', { tier: 'tier2', reason: 'r' })).html).not.toContain('Active Player period');
  });
});

describe('controls an account state refuses', () => {
  // Defect caught: a deleted account's standing is changed after it is gone, or
  // the platform's own account is marked deceased and stops crediting media.
  it('offers no tier or Active Player change on a deleted account, and no deceased marking on the platform account', async () => {
    const live = insertMember(db, { id: 'mas_live', slug: 'mas_live', login_email: 'mas-live@example.com' });
    for (const path of ['tier', 'active-player', 'deceased', 'name', 'slug']) {
      expect(await actionsOn(live), path).toContain(`${recordOf(live)}/${path}`);
    }
    const gone = insertMember(db, { id: 'mas_gone', slug: 'mas_gone', login_email: 'mas-gone@example.com', deleted_at: isoDaysAgo(3) });
    const offered = await actionsOn(gone);
    expect(offered).not.toContain(`${recordOf(gone)}/tier`);
    expect(offered).not.toContain(`${recordOf(gone)}/active-player`);
    for (const step of ['tier', 'tier/confirm']) {
      expect((await post(gone, step, { tier: 'tier2', reason: 'r' })).status, step).toBe(422);
    }
    for (const step of ['active-player', 'active-player/confirm']) {
      expect((await post(gone, step, { expires_on: isoDaysFromNow(30).slice(0, 10), reason: 'r' })).status, step).toBe(422);
    }
    expect(tierOf(gone)).toBe('tier0');
    expect(db.prepare('SELECT COUNT(*) AS n FROM active_player_grants WHERE member_id = ?').get(gone)).toEqual({ n: 0 });

    const platform = insertMember(db, { id: 'mas_system', slug: 'mas_system', is_system: 1 });
    expect(await actionsOn(platform)).not.toContain(`${recordOf(platform)}/deceased`);
    for (const step of ['deceased', 'deceased/confirm']) {
      expect((await post(platform, step, {})).status, step).toBe(422);
    }
    expect(row(platform).is_deceased).toBe(0);
  });
});

describe('what a deletion leaves behind', () => {
  const upcoming = (id: string) => {
    const event = insertEvent(db, { start_date: isoDaysFromNow(30).slice(0, 10), end_date: isoDaysFromNow(31).slice(0, 10) });
    const registration = insertRegistration(db, event, id);
    const announcement = insertMemberAnnouncement(db, { member_id: id });
    const item = insertWorkQueueItem(db, { task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: announcement });
    return { registration, item };
  };
  const registrationOf = (id: string) => db.prepare(
    'SELECT updated_by, cancel_reason FROM registrations WHERE id = ?',
  ).get(id);
  const resolutionOf = (id: string) => (db.prepare(
    'SELECT reason_text AS n FROM work_queue_items WHERE id = ?',
  ).get(id) as { n: string }).n;

  /** A photo of theirs that is reported, and the card its report raised. */
  const reportedPhoto = (id: string) => {
    const photo = insertMediaItem(db, { uploader_member_id: id });
    insertMediaFlag(db, { media_id: photo, reporter_member_id: ADMIN_ID, reason_code: 'spam' });
    return insertWorkQueueItem(db, { task_type: 'media_flag_review', entity_type: 'media_item', entity_id: photo });
  };
  const closedBy = (card: string) => db.prepare(
    'SELECT status, resolved_by_member_id AS administrator FROM work_queue_items WHERE id = ?',
  ).get(card);

  // Defect caught: a queue item and a withdrawn registration say the member
  // deleted their own account when an administrator or the board did, or a
  // report closed with the account names the reported member as who settled it.
  it('names who really deleted the account on closed items and withdrawn registrations', async () => {
    const byAdmin = insertMember(db, { id: 'mas_del_admin', slug: 'mas_del_admin', login_email: 'mas-del-admin@example.com' });
    const left = upcoming(byAdmin);
    const cardOfRemoved = reportedPhoto(byAdmin);
    await confirm(await review(byAdmin, 'delete', { reason: 'Fake name.' }), byAdmin, 'delete');
    expect(registrationOf(left.registration)).toEqual({ updated_by: ADMIN_ID, cancel_reason: 'Account deleted by an administrator' });
    expect(resolutionOf(left.item)).toBe('Closed: an administrator deleted the account; the announcement was not sent.');
    expect(closedBy(cardOfRemoved)).toEqual({ status: 'resolved', administrator: ADMIN_ID });

    const own = insertMember(db, { id: 'mas_del_own', slug: 'mas_del_own', login_email: 'mas-del-own@example.com' });
    const theirs = upcoming(own);
    const cardOfLeaver = reportedPhoto(own);
    const { getDefaultAccountDeletionService } = await import('../../src/services/accountDeletionService');
    expect((await getDefaultAccountDeletionService().requestAccountDeletion({ memberId: own })).status).toBe('deleted');
    expect(registrationOf(theirs.registration)).toEqual({ updated_by: own, cancel_reason: 'Account deleted' });
    expect(resolutionOf(theirs.item)).toBe('Closed: the member deleted their account; the announcement was not sent.');
    expect(closedBy(cardOfLeaver)).toEqual({ status: 'resolved', administrator: null });
  });

  // Defect caught: a removed photo whose files would not delete leaves a card
  // nobody can close once its uploader's account, files and all, is gone.
  it('closes the card for stored files owed on a removed item deleted with the account', async () => {
    const own = insertMember(db, { id: 'mas_del_files', slug: 'mas_del_files', login_email: 'mas-del-files@example.com' });
    const photo = insertMediaItem(db, { uploader_member_id: own, moderation_status: 'removed_by_admin' });
    const owed = insertWorkQueueItem(db, { task_type: 'media_takedown_storage_removal', entity_type: 'media_item', entity_id: photo });
    const other = insertWorkQueueItem(db, { task_type: 'media_takedown_storage_removal', entity_type: 'media_item', entity_id: 'another_item' });
    const { getDefaultAccountDeletionService } = await import('../../src/services/accountDeletionService');
    expect((await getDefaultAccountDeletionService().requestAccountDeletion({ memberId: own })).status).toBe('deleted');
    expect(closedBy(owed)).toEqual({ status: 'resolved', administrator: null });
    expect(closedBy(other)).toEqual({ status: 'open', administrator: null });
  });

  // Defect caught: a director who leaves the platform, or is put out of it,
  // goes on holding Tier 3 and the board badge.
  it('ends a director\'s board standing in the same act, on the ledger and in the log', async () => {
    const { getDefaultAccountDeletionService } = await import('../../src/services/accountDeletionService');
    const own = createTier3WithUnderlying(db, {
      id: 'mas_director', slug: 'mas_director', underlying_tier_status: 'tier2', memberOverrides: { is_board: 1, login_email: 'mas-dir@example.com' },
    });
    await getDefaultAccountDeletionService().requestAccountDeletion({ memberId: own });
    expect(row(own)).toMatchObject({ is_board: 0 });
    expect(tierOf(own)).toBe('tier2');
    expect(auditsOf(own, 'tier.governance_removed')).toEqual([
      expect.objectContaining({ actor_type: 'member', actor_member_id: own, metadata: { from: 'tier3', to: 'tier2', revert_to: 'tier2' } }),
    ]);

    const expelled = createTier3WithUnderlying(db, {
      id: 'mas_director_out', slug: 'mas_director_out', underlying_tier_status: 'tier1', memberOverrides: { is_board: 1, login_email: 'mas-dir-out@example.com' },
    });
    await confirm(await review(expelled, 'delete', { reason: 'Impersonation.' }), expelled, 'delete');
    expect(row(expelled)).toMatchObject({ is_board: 0 });
    expect(tierOf(expelled)).toBe('tier1');
    expect(auditsOf(expelled, 'tier.governance_removed')).toEqual([
      expect.objectContaining({ actor_type: 'admin', actor_member_id: ADMIN_ID, reason_text: 'Impersonation.' }),
    ]);
    expect(mailTo(expelled)).toEqual(['account_deleted_by_admin']);
  });

  // Defect caught: a member the board expelled whose media could not be deleted
  // yet stays on the official roster and in the count beside it.
  it('takes an expelled member off the official roster before their deletion finishes', async () => {
    const { officialRoster } = await import('../../src/db/db');
    const total = () => (officialRoster.totalRegisteredAccounts.get() as { n: number }).n;
    const onRoster = (id: string) => db.prepare('SELECT 1 FROM official_ifpa_roster_current WHERE member_id = ?').get(id) !== undefined;
    const before = total();
    const expelled = createMemberAtTier(db, { id: 'mas_out', slug: 'mas_out', tier: 'tier1' });
    const sanctioned = createMemberAtTier(db, { id: 'mas_in', slug: 'mas_in', tier: 'tier1' });
    expect(onRoster(expelled)).toBe(true);
    expect(total()).toBe(before + 2);
    insertMembershipDisciplineDecision(db, { member_id: expelled, outcome: 'expelled' });
    insertMembershipDisciplineDecision(db, { member_id: sanctioned, outcome: 'other_sanction' });
    expect(onRoster(expelled)).toBe(false);
    expect(onRoster(sanctioned)).toBe(true);
    expect(total()).toBe(before + 1);
  });
});

describe('the profile correction form', () => {
  // Defect caught: opening the form and saving records a gender the member
  // never gave.
  it('changes nothing when nothing was touched, for a member with no recorded gender', async () => {
    const id = insertMember(db, { id: 'mas_untold', slug: 'mas_untold', login_email: 'mas-untold@example.com', birth_date: '1981-04-05' });
    expect(row(id).gender).toBeNull();
    const untouched = await review(id, 'profile', { reason: 'Only looking.' });
    expect(untouched.html).toContain('Those are the details the record already holds. Nothing would change.');
    expect(formsOn(untouched.html).map((f) => f.action)).not.toContain(`${recordOf(id)}/profile/confirm`);

    await confirm(await review(id, 'profile', { phone: '555 0100', reason: 'They called.' }), id, 'profile');
    expect(row(id)).toMatchObject({ gender: null, phone: '555 0100' });
    // A refused form comes back holding the same answer.
    const refused = await review(id, 'profile', { city: '', reason: 'Trying.' });
    expect(refused.status).toBe(422);
    expect(theForm(refused, `${recordOf(id)}/profile`).fields.find((f) => f.name === 'gender')?.value).toBe('');

    await confirm(await review(id, 'profile', { gender: 'female', reason: 'They told us.' }), id, 'profile');
    expect(row(id).gender).toBe('female');
    const recorded = theForm(await admin.visit(recordOf(id)), `${recordOf(id)}/profile`).fields.find((f) => f.name === 'gender');
    expect(recorded).toMatchObject({ value: 'female', offered: ['undisclosed', 'female', 'male'] });
  });

  // Defect caught: the form offers to hide a club co-leader's email, then the
  // save keeps it visible and answers that nothing would change.
  it('offers a co-leader only the email choice the save keeps, and anyone else both', async () => {
    const id = insertMember(db, {
      id: 'mas_leads', slug: 'mas_leads', login_email: 'mas-leads@example.com', birth_date: '1981-04-05', email_visibility: 'members',
    });
    const offered = async () => theForm(await admin.visit(recordOf(id)), `${recordOf(id)}/profile`)
      .fields.find((f) => f.name === 'emailVisibility')?.offered;
    expect(await offered()).toEqual(['private', 'members']);
    insertClubLeader(db, { club_id: insertClub(db), member_id: id });
    expect(await offered()).toEqual(['members']);
  });

  // Defect caught: a phone number corrected on a member who has since moved
  // rewrites the country published on their old competition record.
  it('carries the country to the competition record only when it changed the member\'s country', async () => {
    const person = insertHistoricalPerson(db, { person_name: 'Mo Mover', country: 'Canada' });
    const id = insertMember(db, {
      id: 'mas_mover', slug: 'mas_mover', login_email: 'mas-mover@example.com', real_name: 'Mo Mover', display_name: 'Mo Mover',
      birth_date: '1975-01-01', country: 'Finland', region: null, historical_person_id: person,
    });
    const recordCountry = () => (db.prepare('SELECT country FROM historical_persons WHERE person_id = ?').get(person) as { country: string }).country;
    const phoneOnly = await review(id, 'profile', { phone: '555 0111', reason: 'New number.' });
    expect(phoneOnly.html).not.toContain('Country on the competition record');
    await confirm(phoneOnly, id, 'profile');
    expect(recordCountry()).toBe('Canada');

    const moved = await review(id, 'profile', { country: 'France', reason: 'Wrong country.' });
    expect(moved.html).toContain('Country on the competition record');
    await confirm(moved, id, 'profile');
    expect(recordCountry()).toBe('France');
    expect(row(id).country).toBe('France');
  });
});
