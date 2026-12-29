/**
 * An administrator changes what an email says, then turns it off
 * (A_Manage_Email_Templates).
 *
 * The email is the one a member gets on joining a club, so each change is judged
 * by what the next member to join receives: the new words with their own name
 * and club in them, then nothing while it is off, then the same new words once
 * it is back on. The email sent on leaving a club is never touched and arrives
 * throughout.
 */
import path from 'path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertClub, insertClubLeader, insertMember, insertMemberClubAffiliation, insertTag } from '../fixtures/factories';
import { Browser, decode, theForm, type Form, type Page } from '../fixtures/formBrowser';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const { dbPath } = setTestEnv('7773');

const JOIN_EMAIL = 'club_membership_member_join';
const LEAVE_EMAIL = 'club_membership_member_leave';
const CLUB = 'Harbour Footbag';
const CLUB_AT = '/clubs/club_harbour_footbag';

interface Person { id: string; slug: string; email: string }

let db: BetterSqlite3.Database;
let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
let drain: () => Promise<void>;
let restoreCuratedRoot: (() => void) | undefined;
let scratch: string | undefined;

beforeAll(async () => {
  db = createTestDb(dbPath);
  app = (await importApp())();
  // Saving a template also writes its file, as on a developer machine; the
  // files go to a folder of this suite's own.
  const media = await import('../../src/services/curatorMediaService');
  scratch = createScratchDir('email-wording');
  media.setCuratedRootDirForTests(path.join(scratch, 'curated'));
  restoreCuratedRoot = media.resetCuratedRootDirForTests;
  const sesModule = await import('../../src/adapters/sesAdapter');
  sesModule.getSesAdapter();
  ses = sesModule.getStubSesAdapterForTests()!;
  const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
  drain = async () => {
    for (let pass = 0; pass < 20; pass += 1) {
      const done = await operationsPlatformService.runEmailWorker();
      if (done.claimed + done.suppressed === 0) return;
    }
    throw new Error('the outbox never emptied');
  };
});
afterAll(() => {
  restoreCuratedRoot?.();
  if (scratch) removeScratch(scratch);
  db.close();
  cleanupTestDb(dbPath);
});

function person(slug: string, name: string, more: { is_admin?: 1 } = {}): Person {
  const email = `${slug.replace(/_/g, '-')}@example.com`;
  return { id: insertMember(db, { slug, login_email: email, display_name: name, real_name: name, ...more }), slug, email };
}
const isSuccess = (page: Page): boolean => page.html.includes('class="form-success-banner"');
const valueIn = (form: Form, name: string): string => form.fields.filter((f) => f.name === name).map((f) => f.value).join('|');
const isOn = (form: Form): boolean => form.fields.some((f) => f.name === 'isEnabled' && f.on);
/** The form with its Enabled box cleared. */
const unticked = (form: Form): Form => ({ ...form, fields: form.fields.map((f) => (f.name === 'isEnabled' ? { ...f, on: false } : f)) });

/** Join the club, and everything the member's address is then sent. */
async function join(who: Person): Promise<{ subject: string; bodyText: string }[]> {
  const browser = new Browser(app).signedInAs(who);
  const already = ses.sentMessages.length;
  await browser.submit(theForm(await browser.visit(CLUB_AT), `${CLUB_AT}/join`));
  const page = await browser.visit(CLUB_AT);
  expect(page.html, 'joining goes through').not.toContain(`action="${CLUB_AT}/join"`);
  expect(membershipsOf(who), 'joining is saved').toBe(1);
  await drain();
  return ses.sentMessages.slice(already).filter((m) => m.to === who.email).map(({ subject, bodyText }) => ({ subject, bodyText }));
}
const membershipsOf = (who: Person): number => (db.prepare(
  'SELECT COUNT(*) AS n FROM member_club_affiliations WHERE member_id = ? AND is_current = 1',
).get(who.id) as { n: number }).n;

describe('the wording of an email', () => {
  // Defect caught: an administrator's new wording is saved but the next member
  // still gets the old words, or gets a bare placeholder; an email turned off
  // still goes, takes another email with it, blocks what the member was doing,
  // or loses its wording; or a change leaves no record, or a save that changed
  // nothing leaves one.
  it('reaches the next member it is sent to, stops when it is turned off, and is kept', async () => {
    const clubId = insertClub(db, { name: CLUB, hashtag_tag_id: insertTag(db, { standard_type: 'club', tag_normalized: '#club_harbour_footbag' }) });
    // A club somebody leads is one any member may join.
    const lena = person('lena_leads', 'Lena Leads');
    insertMemberClubAffiliation(db, lena.id, clubId, { is_primary: 1 });
    insertClubLeader(db, { club_id: clubId, member_id: lena.id });
    const ivo = person('ivo_admin', 'Ivo Admin', { is_admin: 1 });
    const [pia, jon, eva] = [person('pia_joins', 'Pia Joins'), person('jon_joins', 'Jon Joins'), person('eva_joins', 'Eva Joins')];
    const admin = new Browser(app).signedInAs(ivo, 'admin');
    const editAt = (key: string): string => `/admin/email-templates/${key}/edit`;
    const row = async (key: string): Promise<string> => {
      const cards = (await admin.visit('/admin/email-templates')).html.split('<div class="card mb-2">').filter((c) => c.includes(`href="${editAt(key)}"`));
      expect(cards, `${key} in the list`).toHaveLength(1);
      return decode(cards[0]);
    };
    const editor = async (key: string): Promise<Page> => {
      await row(key);
      return admin.visit(editAt(key));
    };
    const form = (page: Page): Form => theForm(page, editAt(JOIN_EMAIL));
    const audits = (): Array<{ actor_member_id: string; metadata_json: string }> => db.prepare(
      "SELECT actor_member_id, metadata_json FROM audit_entries WHERE action_type = 'email_template.updated' AND entity_id = ?",
    ).all(JOIN_EMAIL) as Array<{ actor_member_id: string; metadata_json: string }>;

    // A wording that forgets one of its fields is refused, and kept to put right.
    const SUBJECT = 'Welcome aboard, {memberName}';
    const BODY = 'Ahoy {memberName}!\n\nYou are now one of "{clubName}" & friends.';
    const forgetful = await admin.submit(form(await editor(JOIN_EMAIL)), { subjectTemplate: SUBJECT, bodyTemplate: 'Ahoy {memberName}!' });
    expect(forgetful.status).toBe(422);
    expect([valueIn(form(forgetful), 'subjectTemplate'), valueIn(form(forgetful), 'bodyTemplate')]).toEqual([SUBJECT, 'Ahoy {memberName}!']);
    expect(audits()).toEqual([]);
    const saved = await admin.submit(form(forgetful), { bodyTemplate: BODY });
    expect(isSuccess(saved)).toBe(true);
    expect(await row(JOIN_EMAIL)).toContain(SUBJECT);
    const [change, ...more] = audits();
    expect(more).toEqual([]);
    expect(change.actor_member_id).toBe(ivo.id);
    expect(change.metadata_json).toContain(SUBJECT);

    // Saved again as it stands, it records nothing.
    expect(isSuccess(await admin.submit(form(await editor(JOIN_EMAIL))))).toBe(false);
    expect(audits()).toHaveLength(1);

    expect(await join(pia)).toEqual([{
      subject: 'Welcome aboard, Pia Joins',
      bodyText: 'Ahoy Pia Joins!\n\nYou are now one of "Harbour Footbag" & friends.',
    }]);

    // Turning it off is warned of beside the box, more strongly for the email
    // somebody cannot get back in without.
    const page = await editor(JOIN_EMAIL);
    const besideTheBox = (p: Page): string => /name="isEnabled"[\s\S]*?<\/label>([\s\S]*?)<\/div>/.exec(p.html)?.[1] ?? '';
    expect(besideTheBox(page)).toMatch(/>[^<]{20,}</);
    expect(besideTheBox(page)).not.toContain('form-field-warning');
    expect(besideTheBox(await editor('password_reset_request'))).toContain('form-field-warning');
    // The list tells an email holding private content from one that does not.
    expect(await row('password_reset_request')).toMatch(/\brestricted\b/);
    expect(await row(JOIN_EMAIL)).not.toMatch(/\brestricted\b/);
    expect(isOn(form(page))).toBe(true);
    expect(isSuccess(await admin.submit(unticked(form(page))))).toBe(true);
    expect(await row(JOIN_EMAIL)).toContain('<span class="badge">disabled</span>');
    expect(await row(LEAVE_EMAIL)).not.toContain('<span class="badge">disabled</span>');
    expect(audits()).toHaveLength(2);

    // The next member joins as before and is sent nothing; the email on leaving
    // is another one, and still comes.
    expect(await join(jon)).toEqual([]);
    const jonAtHome = new Browser(app).signedInAs(jon);
    const leaveAt = `${CLUB_AT}/leave`;
    const confirm = await jonAtHome.submit(theForm(await jonAtHome.visit(`/members/${jon.slug}`), leaveAt));
    await jonAtHome.submit(theForm(confirm, leaveAt));
    expect(membershipsOf(jon)).toBe(0);
    await drain();
    const toJon = ses.sentMessages.filter((m) => m.to === jon.email);
    expect(toJon).toHaveLength(1);
    expect(toJon[0].subject).toContain(CLUB);
    expect(toJon[0].bodyText).not.toContain('Ahoy');

    // The wording waited in the editor, and is what goes out once it is on again.
    const off = form(await editor(JOIN_EMAIL));
    expect([valueIn(off, 'subjectTemplate'), valueIn(off, 'bodyTemplate'), isOn(off)]).toEqual([SUBJECT, BODY, false]);
    expect(isSuccess(await admin.submit(off, { isEnabled: '1' }))).toBe(true);
    expect(await join(eva)).toEqual([{
      subject: 'Welcome aboard, Eva Joins',
      bodyText: 'Ahoy Eva Joins!\n\nYou are now one of "Harbour Footbag" & friends.',
    }]);
  });
});
