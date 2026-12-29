/**
 * An organizer cancels: a whole event whose registration has closed, holding a
 * paid, an unpaid, a free and a withdrawn registration; and one paid player
 * after the deadline, when the player can no longer withdraw. Each is followed
 * from the organizer's page to what the members are mailed and what the pages,
 * the provider, the reminder and the log then hold.
 */
import { describe, it, expect } from 'vitest';
import { formsOn, theForm } from '../fixtures/formBrowser';
import { pay, tableRows, templatesOf } from '../fixtures/paymentJourney';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import {
  useEventSite, holdEvent, statusOf, findEvent, linksOn, offersForm, openRegistration, fillIn, register, checkoutOn, enterAndPay,
  openDesk, upcomingOn, registrationOf, isUnregistered, entriesOf, watchLog, theLogRow, theMail, about,
  dayFromNow, Desk, type Happening,
} from '../fixtures/eventJourney';
import { insertEvent, insertEventOrganizer, insertTag } from '../fixtures/factories';

const site = useEventSite('7762', { startDaysAgo: 60 });
const REMINDERS = 'SYS_Send_Event_Registration_Reminders';
const DEADLINES = 'SYS_Close_Event_Registration';
const TREASURER = /refund[^.]*IFPA Treasurer[^.]*outside/;

describe('an event canceled after its registration closed', () => {
  // Defect caught: an organizer cannot call off an event once registration has
  // closed; someone registered is not told why, or someone who left is; a
  // member is still charged at a checkout left open; or the event goes on being
  // listed, reminded about, entered or reopened.
  it('tells everyone still registered the reason, ends the open checkout, and is gone for good', async () => {
    const [olga, omar] = [await site.member('olga_calls_off'), await site.member('omar_calls_off')];
    const [paul, uma, stan, wren, nils] = [
      await site.member('paul_paid'), await site.member('uma_unpaid'), await site.member('stan_spectates'),
      await site.member('wren_withdrew'), await site.member('nils_late'),
    ];
    const singles = { singles: { name: 'Open Singles Footbag Net' } };
    const doomed = holdEvent(site, {
      title: 'Doomed Classic', organizers: [olga, omar], startsInDays: 30, competitorFeeCents: 3000, takesSpectators: true, competitions: singles,
    });
    // An event that goes ahead, so that every list has something to keep.
    const steady = holdEvent(site, { title: 'Steady Classic', organizers: [olga], startsInDays: 30, competitions: singles });

    const pauls = await site.logIn(paul);
    await enterAndPay(pauls, doomed, { as: 'competitor', enter: { singles: {} } });
    expect((await register(pauls, steady, { enter: { singles: {} } })).path).toBe(steady.path);
    const umas = await site.logIn(uma);
    const checkout = checkoutOn(await register(umas, doomed, { as: 'competitor', enter: { singles: {} } }));
    await register(await site.logIn(stan), doomed, { as: 'attendee_supporter' });
    const wrens = await site.logIn(wren);
    await register(wrens, doomed, { as: 'attendee_supporter' });
    const leaving = await wrens.submit(theForm(await findEvent(wrens, doomed), `${doomed.path}/withdraw`));
    await wrens.submit(theForm(leaving, `${doomed.path}/withdraw`));
    // Someone who has the form open, and has not sent it.
    const nilss = await site.logIn(nils);
    const unsent = await fillIn(nilss, await openRegistration(nilss, doomed), doomed, { as: 'attendee_supporter' });
    const statuses = () => [paul, uma, stan, wren].map((who) => registrationOf(site, doomed, who).status);
    expect(statuses()).toEqual(['confirmed', 'pending', 'confirmed', 'canceled']);
    expect((await upcomingOn(site, pauls, paul)).sort()).toEqual([doomed.path, steady.path].sort());

    // The organizer closes registration, keeping an earlier view of the page open.
    const desk = await openDesk(site, olga, doomed);
    const earlier = await desk.manage();
    const reopen = theForm(earlier, `${doomed.path}/registration-status`);
    const closing = await desk.browser.submit(theForm(earlier, `${doomed.path}/close-registration`));
    await desk.browser.submit(theForm(closing, `${doomed.path}/close-registration`));
    expect(statusOf(site, doomed)).toBe('closed');
    site.letPass(MINUTE_MS);

    // The confirm page counts the three still registered and names the Treasurer.
    const people = { paul, uma, stan, wren, nils };
    const news = Object.fromEntries(Object.entries(people).map(([k, who]) => [k, site.watch(who)])) as Record<keyof typeof people, ReturnType<typeof site.watch>>;
    const log = watchLog(site, doomed);
    const cancelPath = `${doomed.path}/cancel`;
    const confirm = await desk.browser.submit(theForm(await desk.manage(), cancelPath));
    expect(confirm.status).toBe(200);
    expect(confirm.html).toContain(doomed.title);
    expect(confirm.html).toMatch(/\b3 registered participants\b/);
    expect(confirm.html, 'canceling refunds nobody by itself').toMatch(TREASURER);

    // A reason of blanks is refused, and nothing has happened.
    const refused = await desk.browser.submit(theForm(confirm, cancelPath), { reason: '   ' });
    expect([refused.status, statusOf(site, doomed), log()]).toEqual([422, 'closed', []]);
    expect(news.paul().mail).toEqual([]);

    const reason = 'The hall flooded on Tuesday.';
    const done = await desk.browser.submit(theForm(refused, cancelPath), { reason });
    expect([done.status, done.path]).toEqual([200, `${doomed.path}/manage`]);
    const now = new Date().toISOString();
    expect(statusOf(site, doomed)).toBe('canceled');

    // Those still registered are mailed the reason once; those who are not, nothing.
    for (const who of ['paul', 'uma', 'stan'] as const) {
      const { mail } = news[who]();
      expect(templatesOf(about(doomed, mail)), who).toEqual(['event_canceled']);
      expect(theMail(doomed, mail, 'event_canceled').body_text, who).toContain(reason);
    }
    expect([news.wren().mail, news.nils().mail]).toEqual([[], []]);
    const logged = theLogRow(log(), 'event.canceled');
    expect(logged).toMatchObject({ actor_member_id: olga.id, entity_id: doomed.id, reason_text: reason, occurred_at: now });
    expect(logged.facts, 'the number of registrants told').toMatchObject({ registrants: 3 });

    // Uma's checkout is over, and a tab still showing it takes no money.
    expect(await site.stripe.stub.openCheckoutUrl(checkout.sessionId)).toBeNull();
    await pay(umas, checkout);
    expect(site.paymentsOf(uma)).toMatchObject([{ status: 'canceled' }]);
    expect(registrationOf(site, doomed, uma).status).toBe('canceled');
    expect(site.paymentsOf(paul), 'the paid fee is left for the Treasurer').toMatchObject([{ status: 'succeeded' }]);

    // It leaves the public pages and the member's own; the other event stays.
    const listed = linksOn(await pauls.visit('/events')).filter((h) => [doomed.path, steady.path].includes(h));
    expect(new Set(listed)).toEqual(new Set([steady.path]));
    expect((await pauls.visit(doomed.path)).status).toBe(404);
    expect(await upcomingOn(site, pauls, paul)).toEqual([steady.path]);

    // The form left open, and the page left open, change nothing.
    const late = await nilss.submit(unsent);
    expect([late.status, isUnregistered(site, doomed, nils)]).toEqual([404, true]);
    await desk.browser.submit(reopen);
    expect([statusOf(site, doomed), log()], 'a canceled event is not reopened, nor its registration switched').toEqual(['canceled', []]);
    const after = await desk.manage();
    for (const action of ['registration-status', 'close-registration', 'edit', 'cancel']) {
      expect(offersForm(after, `${doomed.path}/${action}`), action).toBe(false);
    }

    // A week before the day, only the event going ahead is worth a reminder.
    site.letPass(23 * DAY_MS);
    await site.runJob(REMINDERS);
    const reminded = news.paul().mail;
    expect(templatesOf(about(steady, reminded))).toEqual(['event_registration_reminder']);
    expect(about(doomed, reminded)).toEqual([]);
    expect(about(doomed, news.stan().mail)).toEqual([]);
  });
});

describe('one paid player canceled after the deadline', () => {
  // Defect caught: a player who can no longer withdraw cannot be taken off
  // either; they are not told why; their partner still waits for them; or a
  // cancel page left open strikes a player out of an event already played.
  it('takes the player off everywhere, frees the partner, and refuses a cancel page sent once the event is completed', async () => {
    const olga = await site.member('olga_at_the_desk');
    const [pat, quin, rae] = [await site.member('pat_leaves'), await site.member('quin_partner'), await site.member('rae_stays')];
    const cup = holdEvent(site, {
      title: 'Deadline Cup', organizers: [olga], startsInDays: 20, closesInDays: 10, competitorFeeCents: 2000,
      competitions: {
        pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' },
        singles: { name: 'Open Singles Footbag Net' },
      },
    });
    const pats = await site.logIn(pat);
    await enterAndPay(pats, cup, { enter: { pairs: { partner: quin } } });
    await enterAndPay(await site.logIn(quin), cup, { enter: { pairs: {} } });
    const raes = await site.logIn(rae);
    await enterAndPay(raes, cup, { enter: { singles: {} } });
    const stale = theForm(await pats.submit(theForm(await findEvent(pats, cup), `${cup.path}/withdraw`)), `${cup.path}/withdraw`);

    // The deadline passes, and Pat is sent to the organizers instead.
    site.letPass(11 * DAY_MS);
    await site.runJob(DEADLINES);
    expect(statusOf(site, cup)).toBe('closed');
    const his = await site.logIn(pat);
    const page = await findEvent(his, cup);
    expect(offersForm(page, `${cup.path}/withdraw`)).toBe(false);
    expect(page.html).toContain('data-registration-closed');
    await his.submit(stale);
    expect(registrationOf(site, cup, pat).status, 'a page left open does not withdraw him').toBe('confirmed');

    // A player is not an organizer, and is shown none of it.
    expect((await his.visit(`${cup.path}/participants`)).status).toBe(404);

    const everyone = [pat.name, quin.name, rae.name];
    let desk = await openDesk(site, olga, cup);
    expect(await desk.everywhere()).toEqual({ list: everyone, export: everyone, checkIn: everyone });
    const news = { pat: site.watch(pat), quin: site.watch(quin), rae: site.watch(rae) };
    const log = watchLog(site, cup);
    const cancelPath = `${cup.path}/registrations/${registrationOf(site, cup, pat).id}/cancel`;
    const { page: confirm, form } = await desk.openCancellation(pat);
    expect(confirm.html).toContain(pat.name);
    expect(confirm.html).toMatch(TREASURER);
    const refused = await desk.browser.submit(form, { reason: '  ' });
    expect([refused.status, registrationOf(site, cup, pat).status, log(), news.pat().mail]).toEqual([422, 'confirmed', [], []]);

    const reason = 'You told us you hurt your knee.';
    const done = await desk.browser.submit(theForm(refused, cancelPath), { reason });
    expect([done.status, done.path]).toEqual([200, `${cup.path}/participants`]);
    const now = new Date().toISOString();
    const row = registrationOf(site, cup, pat);
    expect(row).toMatchObject({ status: 'canceled', cancel_reason: reason, canceled_at: now });
    const { mail, payments } = news.pat();
    expect([templatesOf(mail), payments]).toEqual([['event_registration_canceled'], []]);
    expect(theMail(cup, mail, 'event_registration_canceled').body_text).toContain(reason);
    const logged = theLogRow(log(), 'event.registration_canceled');
    expect(logged).toMatchObject({ actor_member_id: olga.id, entity_id: cup.id, reason_text: reason, occurred_at: now });
    expect(logged.facts).toMatchObject({ member_id: pat.id, registration_id: row.id });

    // Quin keeps his place with nobody beside him, and hears once.
    expect(registrationOf(site, cup, quin).status).toBe('confirmed');
    expect(entriesOf(site, cup, quin)).toEqual({ pairs: { partner: null, amateur: false } });
    const told = news.quin().mail;
    expect(templatesOf(told)).toEqual(['event_partner_left']);
    expect(theMail(cup, told, 'event_partner_left').body_text).toContain(pat.name);

    // Pat is off everything the organizer reads or sends; the others are not.
    const staying = [quin.name, rae.name];
    expect(await desk.everywhere()).toEqual({ list: staying, export: staying, checkIn: staying });
    await desk.emailEveryone('Deadline Cup draw');
    const written = [news.pat, news.quin, news.rae].map((of) => of().mail.filter((m) => m.subject === 'Deadline Cup draw').length);
    expect(written).toEqual([0, 1, 1]);

    // On the day a cancel page for Rae is open when the results go up.
    site.letPass(9 * DAY_MS);
    desk = await openDesk(site, olga, cup);
    const { form: leftOpen } = await desk.openCancellation(rae);
    await desk.publishResults([`${cup.competitions.singles.name},1,${rae.name},,`]);
    expect(statusOf(site, cup)).toBe('completed');
    news.rae();
    log();
    const before = registrationOf(site, cup, rae);
    const answer = await desk.browser.submit(leftOpen, { reason: 'Sent too late.' });
    expect(registrationOf(site, cup, rae), 'she stays in the event she played').toEqual(before);
    expect(before.status).toBe('confirmed');
    expect([news.rae().mail, log()]).toEqual([[], []]);
    expect(answer.html, 'the organizer is told it did not happen').toContain('form-error-banner');
    const list = await desk.participants();
    expect(tableRows(list, 'Participants').map((r) => r.Name)).toContain(rae.name);
    expect(formsOn(list.html).filter((f) => f.action.endsWith('/cancel')), 'no registration is offered for canceling').toEqual([]);
  });
});

describe('a registration canceled by someone who does not run the event', () => {
  // Defect caught: any member, or the organizer of some other event, strikes a
  // player out of an event they do not run, at the confirm page or past it.
  it('is not found for a member or another event\'s organizer, and is canceled by its own organizer', async () => {
    const [olga, otis] = [await site.member('olga_runs_it'), await site.member('otis_elsewhere')];
    const [ike, mel] = [await site.member('ike_registered'), await site.member('mel_bystander')];
    const singles = { singles: { name: 'Open Singles Footbag Net' } };
    const cup = holdEvent(site, { title: 'Guarded Cup', organizers: [olga], startsInDays: 20, competitions: singles });
    const other = holdEvent(site, { title: 'Elsewhere Cup', organizers: [otis], startsInDays: 20, competitions: singles });
    await register(await site.logIn(ike), cup, { enter: { singles: {} } });

    // The two forms as the event's own organizer is shown them.
    const desk = await openDesk(site, olga, cup);
    const cancelPath = `${cup.path}/registrations/${registrationOf(site, cup, ike).id}/cancel`;
    const first = theForm(await desk.participants(), cancelPath);
    const { page: asked, form: confirm } = await desk.openCancellation(ike);
    expect(asked.html, 'a free event has no refund to speak of').not.toContain('Treasurer');
    const reason = 'He is not coming.';

    const theirs = await openDesk(site, otis, other);
    expect((await theirs.participants()).status, 'Otis does run an event').toBe(200);
    const news = site.watch(ike);
    const log = watchLog(site, cup);
    const before = registrationOf(site, cup, ike);
    for (const [who, browser] of [['a member', await site.logIn(mel)], ['another organizer', theirs.browser]] as const) {
      // The answer itself, not the page a redirect ends on, which they are not shown either.
      expect((await browser.submit(first)).first.status, `${who}, first step`).toBe(404);
      expect((await browser.submit(confirm, { reason })).first.status, `${who}, confirmed`).toBe(404);
      expect(registrationOf(site, cup, ike), who).toEqual(before);
      expect([news().mail, log()], who).toEqual([[], []]);
    }
    // Nor under the event Otis does run, whose own pages never name this registration.
    const underHis = { ...confirm, action: confirm.action.replace(cup.path, other.path) };
    expect((await theirs.browser.submit(underHis, { reason })).first.status, 'through his own event').toBe(404);
    expect([registrationOf(site, cup, ike), news().mail]).toEqual([before, []]);
    expect(before.status).toBe('confirmed');

    expect((await desk.browser.submit(confirm, { reason })).path).toBe(`${cup.path}/participants`);
    expect(registrationOf(site, cup, ike)).toMatchObject({ status: 'canceled', cancel_reason: reason });
    expect(templatesOf(news().mail)).toEqual(['event_registration_canceled']);
    expect(theLogRow(log(), 'event.registration_canceled').actor_member_id).toBe(olga.id);
  });
});

describe('an event canceled before it was ever public', () => {
  // Defect caught: an organizer who gives up on an event still being prepared,
  // or waiting for its sanction decision, cannot call it off; or an edit page
  // left open goes on changing it, or brings it back.
  it('is canceled as a draft or awaiting its decision, keeps the reason, and takes no change afterwards', async () => {
    const olga = await site.member('olga_gives_up');
    const browser = await site.logIn(olga);
    for (const status of ['draft', 'pending_approval'] as const) {
      const day = dayFromNow(40);
      const key = `event_${day.slice(0, 4)}_given_up_${status}`;
      const title = `Given Up ${status}`;
      const id = insertEvent(site.db, {
        title, status, start_date: day, end_date: day, hashtag_tag_id: insertTag(site.db, { tag_normalized: `#${key}` }),
      });
      insertEventOrganizer(site.db, id, olga.id);
      const event: Happening = { id, title, path: `/events/${key}`, record: `/admin/events/${id}`, start: day, end: day, competitions: {} };
      const desk = new Desk(site, browser, olga, event);
      const log = watchLog(site, event);

      const manage = await desk.manage();
      const leftOpen = theForm(manage, `${event.path}/edit`);
      const cancelPath = `${event.path}/cancel`;
      const confirm = await browser.submit(theForm(manage, cancelPath));
      expect(statusOf(site, event), 'nothing before the confirm page').toBe(status);
      expect(confirm.html, 'nobody paid, so no refund is spoken of').not.toContain('Treasurer');
      const reason = `No hall was free for ${title}.`;
      const done = await browser.submit(theForm(confirm, cancelPath), { reason });
      expect([done.status, done.path], status).toEqual([200, `${event.path}/manage`]);
      const saved = () => site.db.prepare('SELECT title, status, cancel_reason, canceled_by_member_id FROM events WHERE id = ?').get(id);
      const canceled = { title, status: 'canceled', cancel_reason: reason, canceled_by_member_id: olga.id };
      expect(saved(), status).toEqual(canceled);
      expect(theLogRow(log(), 'event.canceled')).toMatchObject({ actor_member_id: olga.id, reason_text: reason });

      const late = await browser.submit(leftOpen, { title: 'Back Again' });
      expect(late.html, 'the organizer is told it was not saved').toContain('form-error-banner');
      expect([saved(), log()], status).toEqual([canceled, []]);
      const after = await desk.manage();
      for (const action of ['edit', 'registration-status', 'close-registration', 'cancel', 'divisions']) {
        expect(offersForm(after, `${event.path}/${action}`), `${status}: ${action}`).toBe(false);
      }
      expect(linksOn(after), 'nor a way to ask for sanction').not.toContain(`${event.path}/sanction`);
    }
  });
});
