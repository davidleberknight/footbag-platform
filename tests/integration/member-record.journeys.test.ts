/**
 * An administrator putting a member's record right, followed whole: a name and
 * a profile address corrected, a member marked deceased, and a marking made in
 * error taken back. Each case goes through the pages and forms the
 * administrator and the member use, runs the scheduled clear-out where the
 * matter turns on it, and ends with what the member, another member and a
 * visitor then meet, the mail queued and the audit row.
 */
import { describe, it, expect } from 'vitest';
import {
  attachMediaTag, insertClub, insertDiscipline, insertEvent, insertFreeformTag, insertHistoricalPerson,
  insertLegacyMember, insertMediaItem, insertMemberClubAffiliation, insertRegistration, insertResultEntry,
  insertResultParticipant, insertTag,
} from '../fixtures/factories';
import { DAY_MS, isoDaysAgo } from '../fixtures/clock';
import { Browser, decode, theForm, type Page } from '../fixtures/formBrowser';
import { usePaymentSite, type AuditRow, type MailRow, type Person } from '../fixtures/paymentJourney';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const site = usePaymentSite('7791');
const CLEANUP = 'SYS_Cleanup_Soft_Deleted_Records';

// ── What the pages show ───────────────────────────────────────────────────────

const visitor = () => new Browser(site.app);
const hrefsOn = (page: Page) => [...page.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1]));
const recordOf = (who: Person) => `/admin/members/${who.id}`;
const profileOf = (who: Person) => `/members/${who.slug}`;

/** Every value a confirmation page says will change, before and after. */
const changesOn = (page: Page) => [...page.html.matchAll(/<dd>([^<]*?) &rarr; ([^<]*?)<\/dd>/g)]
  .map((m) => [decode(m[1]), decode(m[2])]);

async function open(browser: Browser, path: string): Promise<Page> {
  const page = await browser.visit(path);
  expect([page.status, page.path], path).toEqual([200, path.split('?')[0]]);
  return page;
}

/** An administrator finds a member by name and opens their record. */
async function openRecord(admin: Browser, who: Person): Promise<Page> {
  const found = await open(admin, `/admin/members?q=${encodeURIComponent(who.name)}`);
  expect(hrefsOn(found), 'the lookup leads to the record').toContain(recordOf(who));
  return open(admin, recordOf(who));
}

/** The act landed back on the member's record and said it was done. */
function expectDone(page: Page, who: Person): void {
  expect([page.status, page.path]).toEqual([200, recordOf(who)]);
  expect(page.html).toContain('class="form-success-banner" role="status"');
}

/** Whether another member's search for this name leads to this person. */
async function isFoundBy(viewer: Browser, viewerIs: Person, who: Person): Promise<boolean> {
  const page = await open(viewer, `${profileOf(viewerIs)}?q=${encodeURIComponent(who.name)}`);
  return hrefsOn(page).includes(profileOf(who));
}

async function rosterAt(viewer: Browser, path: string): Promise<string[]> {
  const page = await open(viewer, path);
  return [...page.html.matchAll(/<li class="club-member-entry">\s*<(?:a|span)[^>]*>([^<]*)</g)].map((m) => decode(m[1]));
}

async function expectRefusedLogin(who: Person): Promise<void> {
  const browser = new Browser(site.app);
  const page = await site.tryToLogIn(browser, who);
  expect([page.path, browser.hasSession()]).toEqual(['/login', false]);
}

// ── What is on file ───────────────────────────────────────────────────────────

const memberRow = (who: Person) => theOnlyRow<Record<string, unknown>>(site.db, rowPin('members', 'id = ?', [who.id]));
const recordRow = (id: string) => theOnlyRow<Record<string, unknown>>(
  site.db, rowPin('historical_persons', 'person_id = ?', [id], 'person_id'),
);

function expectAuditedOnce(rows: AuditRow[], action: string, admin: Person, about: Person): AuditRow {
  const [row, ...others] = rows.filter((r) => r.action_type === action);
  expect([row?.actor_member_id, row?.entity_id, others]).toEqual([admin.id, about.id, []]);
  return row;
}

/** One correction notice, to the member, holding none of these values. */
function expectNoticeWithout(mail: MailRow[], who: Person, reason: string, values: string[]): string {
  expect(mail.map((m) => [m.template_key, m.recipient_email])).toEqual([['member_record_corrected', who.email]]);
  const sent = `${mail[0].subject}\n${mail[0].body_text}`;
  expect(sent).toContain(reason);
  for (const value of values) expect(sent.toLowerCase(), value).not.toContain(value.toLowerCase());
  return sent;
}

/** A finished event where this person, by record, took first place. */
function wonEvent(o: { tag: string; title: string; name: string; recordId: string; memberId?: string }): string {
  const eventId = insertEvent(site.db, {
    title: o.title, status: 'completed', start_date: '1999-07-01', end_date: '1999-07-02',
    hashtag_tag_id: insertTag(site.db, { tag_normalized: `#event_1999_${o.tag}` }),
  });
  const entry = insertResultEntry(site.db, eventId, null, insertDiscipline(site.db, eventId, { name: 'Open Singles Net' }));
  insertResultParticipant(site.db, entry, o.name, { historical_person_id: o.recordId, member_id: o.memberId });
  return `/events/event_1999_${o.tag}`;
}

describe('a member\'s record put right', () => {
  // Defect caught: a corrected member loses their old account or record, keeps
  // the old name where the public reads it, or is mailed the very values that
  // may be reaching the wrong person.
  it('corrects a member\'s name everywhere the public reads it and leaves what they hold alone', async () => {
    const admin = await site.administrator('nadia_keeper');
    const recordId = insertHistoricalPerson(site.db, { person_name: 'Ingrid Solbrg' });
    const member = await site.member('ingrid_solberg', {
      display_name: 'Ingrid Solbrg', real_name: 'Ingrid Marthe Solbrg', historical_person_id: recordId,
    });
    const accountId = insertLegacyMember(site.db, {
      legacy_member_id: 'MR-1001', real_name: 'Ingrid Solbrg', claimed_by_member_id: member.id, claimed_at: isoDaysAgo(200),
    });
    site.db.prepare('UPDATE members SET legacy_member_id = ? WHERE id = ?').run(accountId, member.id);
    const results = wonEvent({ tag: 'fjord_open', title: 'Fjord Open', name: 'Ingrid Solbrg', recordId });
    // A namesake's record and an old account under the right spelling: what a
    // correction that matched again would reach for.
    const otherRecord = insertHistoricalPerson(site.db, { person_name: 'Ingrid Solberg' });
    const otherAccount = insertLegacyMember(site.db, { legacy_member_id: 'MR-1002', real_name: 'Ingrid Solberg' });
    const publicPages = [results, `/history/${recordId}`];
    for (const path of publicPages) expect((await open(visitor(), path)).html, path).toContain('Ingrid Solbrg');

    const adminBrowser = await site.logIn(admin);
    const news = site.watch(member);
    const preview = await adminBrowser.submit(theForm(await openRecord(adminBrowser, member), `${recordOf(member)}/name`), {
      given_names: 'Ingrid Marthe', family_name: 'Solberg', display_name: 'Ingrid Solberg', reason: 'Matches the passport shown.',
    });
    expect(changesOn(preview)).toEqual(expect.arrayContaining([
      ['Ingrid Solbrg', 'Ingrid Solberg'], ['Ingrid Marthe Solbrg', 'Ingrid Marthe Solberg'],
    ]));
    expect(memberRow(member).display_name, 'nothing is written by the preview').toBe('Ingrid Solbrg');
    expectDone(await adminBrowser.submit(theForm(preview, `${recordOf(member)}/name/confirm`)), member);

    expect(memberRow(member)).toMatchObject({
      display_name: 'Ingrid Solberg', real_name: 'Ingrid Marthe Solberg', slug: member.slug,
      legacy_member_id: accountId, historical_person_id: recordId,
    });
    const claimedBy = (id: string) => theOnlyRow<{ claimed_by_member_id: string | null }>(
      site.db, rowPin('legacy_members', 'legacy_member_id = ?', [id], 'legacy_member_id'),
    ).claimed_by_member_id;
    expect([claimedBy(accountId), claimedBy(otherAccount)]).toEqual([member.id, null]);
    expect(site.db.prepare('SELECT id FROM members WHERE historical_person_id = ?').all(otherRecord)).toEqual([]);

    for (const path of publicPages) {
      const page = await open(visitor(), path);
      expect(page.html, path).toContain('Ingrid Solberg');
      expect(page.html, path).not.toContain('Solbrg');
      expect(page.html, 'the legal name stays private').not.toContain('Marthe');
    }

    const { mail, audit } = news();
    const sent = expectNoticeWithout(mail, member, 'Matches the passport shown.', ['Solbrg', 'Marthe']);
    // The notice may greet the member by name; past the greeting it never says it.
    expect(sent.split('Ingrid Solberg').length - 1, 'the new name, beyond a greeting').toBeLessThanOrEqual(1);
    expect(sent).not.toMatch(/\bto\W+Ingrid Solberg/);
    const row = expectAuditedOnce(audit, 'member.name_corrected', admin, member);
    expect(row.reason_text).toBe('Matches the passport shown.');
    expect(JSON.parse(row.metadata_json)).toMatchObject({
      before: { display_name: 'Ingrid Solbrg', real_name: 'Ingrid Marthe Solbrg' },
      after: { display_name: 'Ingrid Solberg', real_name: 'Ingrid Marthe Solberg' },
    });
  });

  // Defect caught: an administrator answering a member's request has to retype
  // where it came from, the member's own words leak into the reason, the old
  // address still leads to them, or the notice repeats an address.
  it('moves a member to the profile address they asked for, and the old one leads nowhere', async () => {
    site.letPass(Date.parse('2026-12-03T10:00:00.000Z') - Date.now());
    const admin = await site.administrator('oscar_keeper');
    const other = await site.member('petra_reader');
    const member = await site.member('tove_lindqvist');
    const oldAddress = profileOf(member);
    const wanted = 'tove_m_lindqvist';

    const browser = await site.logIn(member);
    const raised = site.watchWork();
    const profile = await open(browser, oldAddress);
    const contact = `${oldAddress}/contact-admin`;
    expect(hrefsOn(profile)).toContain(contact);
    const asked = await browser.submit(theForm(await open(browser, contact), contact), {
      category: 'profile_url_correction', message: 'Please add my middle initial, there is another Tove.',
    });
    expect(asked.status).toBe(200);
    const items = raised();
    expect(items).toHaveLength(1);

    // The administrator gets to it two days later: the reason carries the day it was asked.
    site.letPass(2 * DAY_MS);
    const adminBrowser = await site.logIn(admin);
    const item = await open(adminBrowser, `/admin/work-queue/${items[0].id}`);
    const toRecord = hrefsOn(item).find((h) => h.startsWith(`${recordOf(member)}?`));
    expect(toRecord, 'the request leads to the member\'s record').toBeDefined();
    const form = theForm(await open(adminBrowser, toRecord!), `${recordOf(member)}/slug`);
    const reason = 'Requested by the member through the contact form on 3 December 2026.';
    expect(form.fields.find((f) => f.name === 'reason')?.value).toBe(reason);

    const news = site.watch(member);
    const preview = await adminBrowser.submit(form, { slug: wanted });
    expect(changesOn(preview)).toContainEqual([member.slug, wanted]);
    expect(memberRow(member).slug).toBe(member.slug);
    expectDone(await adminBrowser.submit(theForm(preview, `${recordOf(member)}/slug/confirm`)), member);

    const reader = await site.logIn(other);
    expect((await open(reader, `/members/${wanted}`)).html).toContain(member.name);
    const owner = await site.logIn(member);
    await open(owner, `/members/${wanted}`);
    for (const [who, b] of [['another member', reader], ['the member', owner], ['the administrator', adminBrowser]] as const) {
      expect((await b.visit(oldAddress)).first.status, `the old address, to ${who}`).toBe(404);
    }

    const { mail, audit } = news();
    expectNoticeWithout(mail, member, reason, [member.slug, wanted]);
    const row = expectAuditedOnce(audit, 'member.slug_corrected', admin, member);
    expect(row.reason_text).toBe(reason);
    expect(JSON.parse(row.metadata_json)).toMatchObject({ before: member.slug, after: wanted });
  });

  // Defect caught: a member who has died is still searched for, listed, entered
  // or able to sign in, or keeps private contact details on file; or the honor,
  // words, results and photo the community keeps them by go with those details.
  it('keeps a Hall of Fame member\'s public record after their death and ends everything else', async () => {
    const { db } = site;
    const admin = await site.administrator('quentin_keeper');
    const viewerIs = await site.member('rosa_clubmate');
    const recordId = insertHistoricalPerson(db, { person_name: 'Stellan Brandvik', hof_member: 1 });
    const member = await site.member('stellan_brandvik', {
      is_hof: 1, historical_person_id: recordId,
      bio: 'Taught half of Bergen to kick.', phone: '+47 555 0100', birth_date: '1961-04-09',
    });
    const results = wonEvent({ tag: 'bergen_open', title: 'Bergen Open', name: member.name, recordId, memberId: member.id });
    const clubId = insertClub(db, { name: 'Bergen Kickers', publiclyVisible: true });
    for (const who of [member, viewerIs]) insertMemberClubAffiliation(db, who.id, clubId, { is_primary: 1 });
    const { tag } = db.prepare(
      'SELECT t.tag_normalized AS tag FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?',
    ).get(clubId) as { tag: string };
    const clubPage = `/clubs/${tag.slice(1)}`;
    const registrationId = insertRegistration(db, insertEvent(db, { title: 'Next Bergen Open' }), member.id);
    const photoId = insertMediaItem(db, { uploader_member_id: member.id, caption: 'Kicks by the harbour' });
    for (const t of [`#by_${member.slug}`, `#player_${member.slug}`]) {
      attachMediaTag(db, photoId, insertFreeformTag(db, { tag_normalized: t }));
    }

    const theirBrowser = await site.logIn(member);
    const viewer = await site.logIn(viewerIs);
    expect(await isFoundBy(viewer, viewerIs, member)).toBe(true);
    expect((await rosterAt(viewer, clubPage)).sort()).toEqual([viewerIs.name, member.name]);

    const adminBrowser = await site.logIn(admin);
    const news = site.watch(member);
    const confirmPage = await adminBrowser.submit(theForm(await openRecord(adminBrowser, member), `${recordOf(member)}/deceased`));
    expect(confirmPage.status).toBe(200);
    expect(confirmPage.html).toContain(member.name);
    const [flag, ...otherChanges] = changesOn(confirmPage);
    expect(otherChanges).toEqual([]);
    expect(flag[0]).not.toBe(flag[1]);
    expect(memberRow(member).is_deceased, 'nothing is written before the confirmation').toBe(0);
    expectDone(await adminBrowser.submit(theForm(confirmPage, `${recordOf(member)}/deceased/confirm`)), member);

    // At once: gone from where living members are found, and unable to sign in.
    expect(memberRow(member)).toMatchObject({ is_deceased: 1, deceased_at: expect.any(String) });
    expect(recordRow(recordId).is_deceased).toBe(1);
    expect(await isFoundBy(viewer, viewerIs, member)).toBe(false);
    expect(await rosterAt(viewer, clubPage)).toEqual([viewerIs.name]);
    expect(theOnlyRow<{ status: string }>(db, rowPin('registrations', 'id = ?', [registrationId])).status).toBe('canceled');
    await expectRefusedLogin(member);
    expect((await theirBrowser.visit(`${profileOf(member)}/edit`)).path, 'an open login ends too').toBe('/login');
    const row = expectAuditedOnce(news().audit, 'member.deceased_marked', admin, member);
    expect([row.reason_text, JSON.parse(row.metadata_json)]).toEqual([null, expect.objectContaining({ registrations_withdrawn: 1 })]);

    // The daily clear-out leaves the contact details while the marking can
    // still be an error, and takes them once the thirty days have passed.
    site.letPass(29 * DAY_MS);
    await site.runJob(CLEANUP);
    expect(memberRow(member)).toMatchObject({ login_email: member.email, phone: '+47 555 0100' });
    site.letPass(2 * DAY_MS);
    await site.runJob(CLEANUP);
    expect(memberRow(member)).toMatchObject({
      login_email: null, login_email_normalized: null, password_hash: null, phone: null, birth_date: null,
    });
    await expectRefusedLogin(member);

    const profile = await open(visitor(), profileOf(member));
    expect(profile.html).toMatch(new RegExp(`<h1>${member.name}</h1>\\s*<p class="hero-subtitle">[^<]*Hall of Fame`));
    expect(profile.html).toContain('Taught half of Bergen to kick.');
    expect(profile.html).toContain('Bergen Open');
    // An honoree's old record address may lead on to their profile.
    for (const path of [results, `/history/${recordId}`]) {
      const page = await visitor().visit(path);
      expect(page.status, path).toBe(200);
      expect(page.html, path).toContain(member.name);
      expect(page.html, path).toContain('Bergen Open');
    }
    const photo = await open(visitor(), `/media/item/${photoId}`);
    expect(photo.html).toContain(`display_${photoId}.jpg`);
    const credits = [...photo.html.matchAll(/<p class="gallery-item-uploader">([\s\S]*?)<\/p>/g)].map((m) => m[1]);
    expect(credits.filter((c) => c.includes(member.name)), 'credited as uploader and as player').toHaveLength(2);

    const later = await site.logIn(viewerIs);
    expect(await isFoundBy(later, viewerIs, member)).toBe(false);
    expect(await rosterAt(later, clubPage)).toEqual([viewerIs.name]);
  });

  // Defect caught: a living member marked by mistake stays locked out and
  // hidden after the marking is taken back, or their competition record still
  // says they died.
  it('gives a member marked deceased in error their account back', async () => {
    const admin = await site.administrator('sigrid_keeper');
    const viewerIs = await site.member('torben_reader');
    const recordId = insertHistoricalPerson(site.db, { person_name: 'Ulla Vestergaard' });
    const member = await site.member('ulla_vestergaard', { historical_person_id: recordId });

    const adminBrowser = await site.logIn(admin);
    const marking = await adminBrowser.submit(theForm(await openRecord(adminBrowser, member), `${recordOf(member)}/deceased`));
    expectDone(await adminBrowser.submit(theForm(marking, `${recordOf(member)}/deceased/confirm`)), member);
    await expectRefusedLogin(member);
    expect(await isFoundBy(await site.logIn(viewerIs), viewerIs, member)).toBe(false);
    expect(recordRow(recordId).is_deceased).toBe(1);

    // Noticed near the end of the thirty days, with the daily clear-out running.
    site.letPass(29 * DAY_MS);
    await site.runJob(CLEANUP);
    const laterAdmin = await site.logIn(admin);
    const news = site.watch(member);
    const removing = await laterAdmin.submit(theForm(await openRecord(laterAdmin, member), `${recordOf(member)}/deceased/revert`));
    expect(removing.html).toContain(member.name);
    expect(memberRow(member).is_deceased).toBe(1);
    expectDone(await laterAdmin.submit(theForm(removing, `${recordOf(member)}/deceased/revert/confirm`)), member);

    await open(await site.logIn(member), profileOf(member));
    expect(await isFoundBy(await site.logIn(viewerIs), viewerIs, member)).toBe(true);
    expect(memberRow(member)).toMatchObject({ is_deceased: 0, deceased_at: null, historical_person_id: recordId });
    expect(recordRow(recordId).is_deceased).toBe(0);
    expectAuditedOnce(news().audit, 'member.deceased_reverted', admin, member);

    // The next clear-out has nothing of theirs to take.
    site.letPass(2 * DAY_MS);
    await site.runJob(CLEANUP);
    expect(memberRow(member).login_email).toBe(member.email);
  });
});
