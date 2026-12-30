/**
 * What a member meets, from beginning to end, when an administrator restricts
 * their account or records what the IFPA board decided about them: a suspension
 * that ends by itself, an expulsion, and a restriction the board does not
 * uphold. Each case acts through the forms the pages render, then reads what the
 * member, other people and the administrators see, the mail that left, and what
 * was saved.
 */
import { describe, it, expect } from 'vitest';
import { DAY_MS, dateOnly } from '../fixtures/clock';
import { Browser, decode, theForm, type Page } from '../fixtures/formBrowser';
import {
  usePaymentSite, startGift, pay, tableRows, templatesOf, type AuditRow, type Person,
} from '../fixtures/paymentJourney';
import {
  attachMediaTag, insertDiscipline, insertEvent, insertFreeformTag, insertHistoricalPerson,
  insertMediaItem, insertMemberTierGrant, insertNewsItem, insertRegistration, insertResultEntry,
  insertResultParticipant, insertResultsUpload, insertTag,
} from '../fixtures/factories';
import { TIER_NAMES } from '../../src/lib/tierNames';

// The suspension case lets a month pass, so the suite starts far enough back
// that it still ends before today by the database's own clock.
const site = usePaymentSite('7579', { startDaysAgo: 60 });

/** The calendar date this many days from now, by the clock the site reads. */
const day = (offset: number): string => dateOnly(Date.now() + offset * DAY_MS);

const visitor = () => new Browser(site.app);

async function memberAtTier(slug: string, tier: 'tier1' | 'tier2'): Promise<Person> {
  const who = await site.member(slug);
  insertMemberTierGrant(site.db, { member_id: who.id, new_tier_status: tier, reason_code: `purchase.${tier}` });
  return who;
}

const tierOf = (who: Person) => (site.db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?')
  .get(who.id) as { tier_status: string }).tier_status;

const accountOf = (who: Person) => site.db.prepare('SELECT restricted_at, deleted_at FROM members WHERE id = ?')
  .get(who.id) as { restricted_at: string | null; deleted_at: string | null };

/** The mail that left for one address. */
const deliveredTo = async (who: Person) => (await site.deliverMail()).filter((m) => m.to === who.email);

/** Fill in one of the member record's forms and press on to its preview, which must save nothing. */
async function preview(admin: Browser, who: Person, act: string, answers: Record<string, string>): Promise<Page> {
  const before = accountOf(who);
  const record = await admin.visit(`/admin/members/${who.id}`);
  const asked = await admin.submit(theForm(record, `/admin/members/${who.id}/${act}`), answers);
  expect(asked.status).toBe(200);
  expect(accountOf(who), 'a preview changes nothing').toEqual(before);
  return asked;
}

async function confirm(admin: Browser, who: Person, act: string, asked: Page): Promise<void> {
  const done = await admin.submit(theForm(asked, `/admin/members/${who.id}/${act}/confirm`));
  expect([done.status, done.path]).toEqual([200, `/admin/members/${who.id}`]);
}

/** Record the board's decision, made today after the notice and hearing the bylaws ask for. */
async function recordDecision(admin: Browser, who: Person, answers: Record<string, string>): Promise<void> {
  const decisions = () => site.db.prepare('SELECT COUNT(*) FROM membership_discipline_decisions WHERE member_id = ?')
    .pluck().get(who.id);
  const before = decisions();
  const asked = await preview(admin, who, 'discipline', {
    decided_by: 'IFPA board', notice_date: day(-30), hearing_date: day(-15), decision_date: day(0),
    notice_reasons: 'Three written complaints were received.', ...answers,
  });
  expect(decisions(), 'a preview records no decision').toBe(before);
  await confirm(admin, who, 'discipline', asked);
}

/** Their open login is over, and the right password opens no new one. */
async function expectLockedOut(browser: Browser, who: Person): Promise<void> {
  expect((await browser.visit(`/members/${who.slug}/edit`)).path, 'the open login has ended').toBe('/login');
  const fresh = visitor();
  await site.tryToLogIn(fresh, who);
  expect(fresh.hasSession(), 'signing in is refused').toBe(false);
}

const decisionAudits = (audit: AuditRow[]) => audit.filter((a) => a.action_type === 'member.discipline_recorded');

/** A member with something of every kind that a restriction leaves and a deletion ends. */
async function settledMember(slug: string) {
  // One result names the member's old record, as the imported ones do; the
  // other names the member, as one uploaded on this site does.
  const recordId = insertHistoricalPerson(site.db, { person_name: `${slug} old record` });
  const who = await site.member(slug, { historical_person_id: recordId });
  insertMemberTierGrant(site.db, { member_id: who.id, new_tier_status: 'tier2', reason_code: 'purchase.tier2' });

  const eventKey = `event_2019_${slug}`;
  const eventId = insertEvent(site.db, {
    hashtag_tag_id: insertTag(site.db, { tag_normalized: `#${eventKey}` }),
    title: `${slug} open`, status: 'completed', registration_status: 'closed',
    start_date: '2019-06-01', end_date: '2019-06-02',
  });
  const uploadId = insertResultsUpload(site.db, eventId, who.id);
  const importedName = `${who.name} Imported`;
  const uploadedName = `${who.name} Uploaded`;
  insertResultParticipant(
    site.db,
    insertResultEntry(site.db, eventId, null, insertDiscipline(site.db, eventId, { name: 'Routines', sort_order: 1 })),
    importedName, { historical_person_id: recordId },
  );
  insertResultParticipant(
    site.db,
    insertResultEntry(site.db, eventId, uploadId, insertDiscipline(site.db, eventId, { name: 'Shred', sort_order: 2 })),
    uploadedName, { member_id: who.id },
  );

  const registrationId = insertRegistration(
    site.db, insertEvent(site.db, { start_date: day(200), end_date: day(201) }), who.id,
    { registration_type: 'attendee_supporter' },
  );

  const caption = `${slug} on the beach`;
  const photoId = insertMediaItem(site.db, { uploader_member_id: who.id, caption });
  attachMediaTag(site.db, photoId, insertFreeformTag(site.db, { tag_normalized: `#by_${slug}` }));

  const browser = await site.logIn(who);
  const gift = await startGift(browser, { dollars: 25, yearly: true });
  await pay(browser, gift);
  await site.stripe.charges(gift, { first: true });
  expect(site.giftOf(who).status).toBe('active');
  await site.deliverMail();

  return {
    who, browser, photoId, caption, subscriptionId: site.giftOf(who).stripe_subscription_id!,
    resultNames: [importedName, uploadedName],
    results: (as: Browser) => as.visit(`/events/${eventKey}`),
    registrationStatus: () => site.db.prepare('SELECT status FROM registrations WHERE id = ?').pluck().get(registrationId),
  };
}

const profileLinksTo = (page: Page, who: Person) => page.html.split(`href="/members/${who.slug}"`).length - 1;

const vouchPath = (who: Person) => `/members/${who.slug}/vouch`;
const vouchFormOn = (page: Page, who: Person) => theForm(page, vouchPath(who));

/** Vouch for somebody with the control on their profile. */
async function vouchFor(voucher: Person, who: Person): Promise<void> {
  const browser = await site.logIn(voucher);
  const done = await browser.submit(vouchFormOn(await browser.visit(`/members/${who.slug}`), who));
  expect([done.status, done.path]).toEqual([200, `/members/${who.slug}`]);
}

/** The vouches given for somebody, and when each Active Player grant of theirs runs out. */
const vouchRecordsOf = (who: Person) => ({
  vouches: site.db.prepare('SELECT COUNT(*) FROM active_player_vouches WHERE target_member_id = ?').pluck().get(who.id),
  grants: site.db.prepare('SELECT new_active_player_expires_at FROM active_player_grants WHERE member_id = ?')
    .pluck().all(who.id),
});

describe('a member the board suspends', () => {
  /** What the roster shows a Tier 2 member: its total, its Tier 1 count, and one person's row. */
  async function rosterFor(viewer: Person, who: Person) {
    const browser = await site.logIn(viewer);
    const page = await browser.visit('/ifpa/roster');
    const figures = [...page.html.matchAll(/<dt>([^<]*)<\/dt>\s*<dd>(\d+)<\/dd>/g)].map((m) => [decode(m[1]), Number(m[2])] as const);
    const found = await browser.visit(`/ifpa/roster?q=${encodeURIComponent(who.name)}`);
    return {
      total: figures[0][1],
      tier1: Object.fromEntries(figures)[TIER_NAMES.tier1],
      found: tableRows(found, 'Roster Members').map((r) => [r.Name, r.Membership]),
    };
  }

  // Defect caught: a suspended member keeps acting, or is still listed as a
  // member; or, when the daily job misses the end date, they stay locked out,
  // off the roster or at a lower tier, or are never told.
  it('leaves the roster and the site until it ends, then is back at the same tier though the job ran late', async () => {
    const reason = 'Threw a shoe at a referee';
    const adminPerson = await site.administrator('suspension_admin');
    const viewer = await memberAtTier('suspension_viewer', 'tier2');
    const who = await memberAtTier('suspended_player', 'tier1');
    const theirs = await site.logIn(who);
    const news = site.watch(who);
    const before = await rosterFor(viewer, who);
    expect(before.found).toEqual([[who.name, TIER_NAMES.tier1]]);

    await recordDecision(await site.logIn(adminPerson), who, {
      outcome: 'suspended', suspended_until: day(30), reason,
    });
    await expectLockedOut(theirs, who);
    const mail = await deliveredTo(who);
    expect(mail).toHaveLength(1);
    expect(mail[0].bodyText).toContain(reason);
    const away = { total: before.total - 1, tier1: before.tier1 - 1, found: [] };
    expect(await rosterFor(viewer, who)).toEqual(away);
    expect(tierOf(who)).toBe('tier1');

    // An ordinary daily run while the suspension stands changes nothing.
    news();
    site.letPass(5 * DAY_MS);
    await site.runJob('SYS_Apply_Membership_Discipline');
    expect(news()).toMatchObject({ mail: [], audit: [] });
    await expectLockedOut(visitor(), who);
    expect(await rosterFor(viewer, who)).toEqual(away);

    // The job misses the end date and next runs three days after it.
    site.letPass(28 * DAY_MS);
    news();
    await site.runJob('SYS_Apply_Membership_Discipline');
    const lifted = news();
    expect(templatesOf(lifted.mail)).toEqual(['account_restriction_lifted']);
    expect(await deliveredTo(who)).toHaveLength(1);
    expect(lifted.audit).toMatchObject([{
      action_type: 'auth.account_restriction_lifted', actor_type: 'system', actor_member_id: null,
      entity_id: who.id, reason_text: expect.stringMatching(/suspension/i),
    }]);

    await site.logIn(who);
    expect(await rosterFor(viewer, who)).toEqual(before);
    expect(tierOf(who)).toBe('tier1');
  });

  // Defect caught: a member vouches for somebody the bylaws say is not a member
  // for now, who is then given benefits and mailed that they hold them; or the
  // suspension takes away Active Player time already held, or outlasts its end.
  it('cannot be vouched for until it ends, and keeps the Active Player time they had', async () => {
    const admin = await site.logIn(await site.administrator('novouch_admin'));
    const voucher = await memberAtTier('novouch_voucher', 'tier2');
    const second = await memberAtTier('novouch_second', 'tier2');
    const who = await site.member('novouch_player');
    await vouchFor(voucher, who);
    const held = vouchRecordsOf(who);
    expect([held.vouches, held.grants.length]).toEqual([1, 1]);

    // A profile left open since before the decision still holds the control.
    const reader = await site.logIn(second);
    const openedBefore = vouchFormOn(await reader.visit(`/members/${who.slug}`), who);
    await recordDecision(admin, who, {
      outcome: 'suspended', suspended_until: day(20), reason: 'Threw a shoe at a referee',
    });
    const news = site.watch(who);
    const profile = await reader.visit(`/members/${who.slug}`);
    expect([profile.status, profile.html.includes(vouchPath(who))]).toEqual([200, false]);
    expect((await reader.submit(openedBefore)).status).toBe(404);
    expect(vouchRecordsOf(who)).toEqual(held);
    expect(news()).toMatchObject({ mail: [], audit: [] });

    // Its end date is the first day it no longer runs, though no job has run yet.
    site.letPass(20 * DAY_MS);
    await vouchFor(second, who);
    const after = vouchRecordsOf(who);
    expect([after.vouches, after.grants.length]).toEqual([2, 2]);
  });
});

describe('a member the board expels', () => {
  // Defect caught: an expelled member keeps an account, a photo, a registration
  // or a charged card, is sent the wrong notice, or registers again; their past
  // results vanish or point at a dead profile; the audit row holds their words;
  // or the registration form tells a stranger that an address was barred.
  it('loses the account and everything live on it, keeps their published results, and cannot register again', async () => {
    const reason = 'Repeated harassment of junior players';
    const response = 'I dispute every word of this';
    const adminPerson = await site.administrator('expulsion_admin');
    const admin = await site.logIn(adminPerson);
    const reader = await site.logIn(await site.member('expulsion_reader'));
    const m = await settledMember('expelled_player');
    const news = site.watch(m.who);
    expect(profileLinksTo(await m.results(reader), m.who)).toBe(2);
    expect(decode((await visitor().visit(`/media/item/${m.photoId}`)).html)).toContain(m.caption);

    await recordDecision(admin, m.who, { outcome: 'expelled', reason, member_response: response });
    await expectLockedOut(m.browser, m.who);

    // What was still queued to them stops with the account, so what counts is what left.
    const delivered = await deliveredTo(m.who);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].bodyText).toContain(reason);
    const { mail, audit } = news();
    expect(templatesOf(mail.filter((x) => x.status === 'sent'))).toEqual(['membership_expelled']);

    expect(accountOf(m.who).deleted_at).not.toBeNull();
    expect((await visitor().visit(`/media/item/${m.photoId}`)).status).toBe(404);
    expect(m.registrationStatus()).toBe('canceled');
    expect(site.stripe.endRequests).toEqual([{ subscriptionId: m.subscriptionId, when: 'now' }]);

    const published = decode((await m.results(visitor())).html);
    for (const name of m.resultNames) expect(published).toContain(name);
    expect(profileLinksTo(await m.results(reader), m.who)).toBe(0);

    const decided = decisionAudits(audit);
    expect(decided).toMatchObject([{ actor_type: 'admin', actor_member_id: adminPerson.id, entity_id: m.who.id }]);
    expect(JSON.parse(decided[0].metadata_json)).toMatchObject({ outcome: 'expelled' });
    for (const secret of [m.who.email, response]) expect(JSON.stringify(decided)).not.toContain(secret);

    // They register again, and so does somebody nobody has heard of.
    const register = async (email: string) => {
      const browser = visitor();
      const page = await browser.submit(theForm(await browser.visit('/register'), '/register'), {
        givenNames: 'Robin', familyName: 'Returner', email,
        password: m.who.password, confirmPassword: m.who.password, bylaws_agreed: '1',
      });
      // Only a site with real sending off draws the card of captured mail, so it
      // is left out of the comparison.
      const html = page.html.replaceAll(email, 'ADDRESS')
        .replace(/<section class="sec-card sec-card-dev"[\s\S]*?<\/section>/, 'CAPTURED MAIL');
      return {
        first: [page.first.status, page.first.headers.location], path: page.path, html, cookies: browser.cookieNames(),
      };
    };
    const accounts = () => site.db.prepare('SELECT COUNT(*) FROM members').pluck().get() as number;
    const held = accounts();
    const barred = await register(m.who.email);
    expect(accounts(), 'no account for the barred address').toBe(held);
    // The page that answers a registration sends the queued mail on its way here.
    expect(news().mail).toMatchObject([
      { template_key: 'registration_refused_barred', recipient_email: m.who.email, status: 'sent' },
    ]);
    expect(barred).toEqual(await register('newcomer@example.com'));
    expect(accounts(), 'an ordinary address gets one').toBe(held + 1);
  });
});

describe('a member an administrator restricts', () => {
  // Defect caught: a restriction the board has not ruled on costs the member a
  // vouch, as only a board suspension does.
  it('can still be vouched for', async () => {
    const admin = await site.logIn(await site.administrator('restrictvouch_admin'));
    const voucher = await memberAtTier('restrictvouch_voucher', 'tier2');
    const who = await site.member('restrictvouch_player');
    await confirm(admin, who, 'restrict', await preview(admin, who, 'restrict', { reason: 'A complaint is open' }));
    await vouchFor(voucher, who);
    const { vouches, grants } = vouchRecordsOf(who);
    expect([vouches, grants.length]).toEqual([1, 1]);
  });

  // Defect caught: a protective restriction cancels, hides or downgrades
  // something, lets the member go on acting or an unread announcement go out,
  // or never says why; or a member the board clears stays locked out untold.
  it('is locked out with everything they have left standing, and is let back in when the board takes no action', async () => {
    const reason = 'Abusive messages to two organizers';
    const boardReason = 'The complaint was withdrawn';
    const admin = await site.logIn(await site.administrator('restriction_admin'));
    const reader = await site.logIn(await site.member('restriction_reader'));
    const m = await settledMember('restricted_player');
    insertNewsItem(site.db, {
      news_type: 'community_post', author_member_id: m.who.id, created_by: m.who.id,
      title: 'Kicking circle every Sunday', address_slug: 'kicking-circle-every-sunday',
    });

    const announce = `/members/${m.who.slug}/announce`;
    const raised = site.watchWork();
    await m.browser.submit(theForm(await m.browser.visit(announce), announce), {
      subject: 'Beach jam in August', bodyText: 'Bring a towel.', publishList: '1', agree: '1',
    });
    const [review, ...others] = raised();
    expect([review?.task_type, review?.status, others]).toEqual(['announcement_review', 'open', []]);
    const announcementStatus = () => site.db.prepare('SELECT status FROM member_announcements WHERE member_id = ?')
      .pluck().all(m.who.id);
    expect(announcementStatus()).toEqual(['pending']);
    await site.deliverMail();
    const news = site.watch(m.who);

    /** Everything of theirs a restriction leaves alone, as other people and the records show it. */
    const standing = async () => {
      const profile = await reader.visit(`/members/${m.who.slug}`);
      const results = await m.results(reader);
      const photo = await visitor().visit(`/media/item/${m.photoId}`);
      const post = await visitor().visit('/news/kicking-circle-every-sunday');
      const roster = await admin.visit(`/ifpa/roster?q=${encodeURIComponent(m.who.name)}`);
      return {
        profile: [profile.status, decode(profile.html).includes(m.who.name)],
        results: [m.resultNames.every((n) => decode(results.html).includes(n)), profileLinksTo(results, m.who)],
        photo: [photo.status, decode(photo.html).includes(m.caption)],
        post: [post.status, decode(post.html).includes('Kicking circle every Sunday')],
        registration: m.registrationStatus(), gift: site.giftOf(m.who).status,
        endRequests: [...site.stripe.endRequests], tier: tierOf(m.who),
        roster: tableRows(roster, 'Roster Members').map((r) => r.Name),
      };
    };
    const intact = {
      profile: [200, true], results: [true, 2], photo: [200, true], post: [200, true],
      registration: 'confirmed', gift: 'active', endRequests: [], tier: 'tier2',
      roster: [m.who.name],
    };
    expect(await standing()).toEqual(intact);

    await confirm(admin, m.who, 'restrict', await preview(admin, m.who, 'restrict', { reason }));
    await expectLockedOut(m.browser, m.who);
    expect(templatesOf(news().mail)).toEqual(['account_restricted']);
    const told = await deliveredTo(m.who);
    expect(told).toHaveLength(1);
    expect(told[0].bodyText).toContain(reason);
    expect(announcementStatus()).toEqual(['returned']);
    expect(site.workItem(review.id).status).not.toBe('open');
    expect(await standing()).toEqual(intact);
    expect(decode((await admin.visit(`/admin/members/${m.who.id}`)).html)).toContain(reason);
    expect((await reader.visit(`/members/${m.who.slug}`)).html).not.toContain(reason);

    // The board rules the same on somebody who was never restricted: only the
    // restricted member's notice has a restriction's end to report.
    const neverRestricted = await site.member('unrestricted_player');
    const cleared = { outcome: 'no_action', reason: boardReason };
    await recordDecision(admin, m.who, cleared);
    await recordDecision(admin, neverRestricted, cleared);
    const mail = await site.deliverMail();
    const noticeTo = (who: Person) => {
      const sent = mail.filter((x) => x.to === who.email);
      expect(sent, `one notice to ${who.slug}`).toHaveLength(1);
      expect(sent[0].bodyText).toContain(boardReason);
      return sent[0].bodyText.replaceAll(who.name, 'NAME');
    };
    expect(noticeTo(m.who)).not.toBe(noticeTo(neverRestricted));

    const back = await site.logIn(m.who);
    expect(accountOf(m.who)).toEqual({ restricted_at: null, deleted_at: null });
    expect((await back.visit(`/members/${m.who.slug}/edit`)).path).toBe(`/members/${m.who.slug}/edit`);
    expect(await standing()).toEqual(intact);
  });
});
