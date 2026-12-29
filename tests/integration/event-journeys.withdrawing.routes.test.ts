/**
 * A member leaves an event they entered, followed from the event page to what
 * everyone else then sees: the organizers' list, export, check-in sheet and
 * email, the partner left behind, the week-before reminder, and the member who
 * changes their mind and comes back.
 */
import { describe, it, expect } from 'vitest';
import { Browser, formsOn, theForm } from '../fixtures/formBrowser';
import { pay, templatesOf } from '../fixtures/paymentJourney';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import {
  useEventSite, holdEvent, findEvent, follow, linksOn, openRegistration, fillIn, register, checkoutOn, enterAndPay, openDesk,
  registrationOf, entriesOf, watchLog, theLogRow, theMail, about, partnerHeld, chooseMember, partnerField, offersForm,
  isUnregistered, statusOf,
} from '../fixtures/eventJourney';

const site = useEventSite('7761', { startDaysAgo: 60 });
const REMINDERS = 'SYS_Send_Event_Registration_Reminders';

describe('a paid doubles player who withdraws and later comes back', () => {
  // Defect caught: a player who left is still expected at the desk, mailed or
  // reminded; their partner is left holding an entry with nobody and is not
  // told; the organizers never hear; or coming back charges the fee again.
  it('leaves every list, frees and tells the partner, tells the organizers, and returns without paying twice', async () => {
    const olga = await site.member('olga_leads');
    const omar = await site.member('omar_leads');
    const ada = await site.member('ada_player');
    const ben = await site.member('ben_player');
    const cal = await site.member('cal_player');
    const cup = holdEvent(site, {
      title: 'Harbour Cup', organizers: [olga, omar], startsInDays: 40, closesInDays: 39, competitorFeeCents: 2500,
      competitions: { pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' } },
    });
    const { pairs } = cup.competitions;

    // Ada comes as a visitor, and is led through the login to the form.
    const visitor = new Browser(site.app);
    const seen = await findEvent(visitor, cup);
    const loginHref = linksOn(seen).find((h) => h.startsWith('/login') && h.includes('register'))!;
    const door = theForm(await follow(visitor, seen, loginHref), '/login');
    const inside = await visitor.submit(door, { email: ada.email, password: ada.password });
    expect(inside.path).toBe(`${cup.path}/register`);
    const adas = visitor;
    const checkout = checkoutOn(await adas.submit(
      await fillIn(adas, theForm(inside, `${cup.path}/register`), cup, { enter: { pairs: { partner: ben } } }),
    ));
    expect((await pay(adas, checkout)).path).toBe('/payments/success');
    site.letPass(MINUTE_MS);

    // Ben finds Ada already chosen, and pays his own fee.
    const bens = await site.logIn(ben);
    const offered = await openRegistration(bens, cup);
    expect(partnerHeld(offered, pairs)).toBe(ada.id);
    await enterAndPay(bens, cup, { enter: { pairs: {} } });
    expect(entriesOf(site, cup, ben)).toEqual({ pairs: { partner: ada.id, amateur: false } });

    const both = [ada.name, ben.name];
    let desk = await openDesk(site, olga, cup);
    expect(await desk.everywhere()).toEqual({ list: both, export: both, checkIn: both });

    // Withdrawing asks first, names the Treasurer, and has done nothing yet.
    site.letPass(5 * DAY_MS);
    const back = await site.logIn(ada);
    const newsOf = { ada: site.watch(ada), ben: site.watch(ben), cal: site.watch(cal), olga: site.watch(olga), omar: site.watch(omar) };
    const log = watchLog(site, cup);
    const held = registrationOf(site, cup, ada);
    const confirm = await back.submit(theForm(await findEvent(back, cup), `${cup.path}/withdraw`));
    expect(confirm.status).toBe(200);
    expect(confirm.html, 'a fee paid online is the Treasurer\'s to return').toMatch(/refund[^.]*IFPA Treasurer[^.]*outside/);
    expect(registrationOf(site, cup, ada)).toEqual(held);
    expect([newsOf.olga().mail, newsOf.ben().mail, log()]).toEqual([[], [], []]);

    const left = await back.submit(theForm(confirm, `${cup.path}/withdraw`));
    expect([left.status, left.path]).toEqual([200, cup.path]);
    expect(linksOn(left), 'the event page offers registering again').toContain(`${cup.path}/register`);
    const now = new Date().toISOString();

    // The entry is kept, canceled, with the partner it named.
    expect(registrationOf(site, cup, ada)).toMatchObject({ id: held.id, status: 'canceled', canceled_at: now });
    expect(entriesOf(site, cup, ada)).toEqual({ pairs: { partner: ben.id, amateur: false } });
    const logged = theLogRow(log(), 'event.registration_withdrawn');
    expect(logged).toMatchObject({ actor_member_id: ada.id, actor_type: 'member', entity_id: cup.id, occurred_at: now });
    expect(logged.facts).toMatchObject({ registration_id: held.id });
    const paid = newsOf.ada();
    expect(paid.payments, 'the site returns no money by itself').toEqual([]);
    expect(site.paymentsOf(ada)).toMatchObject([{ status: 'succeeded', amount_cents: 2500 }]);

    // Both organizers hear, once each.
    for (const news of [newsOf.olga(), newsOf.omar()]) {
      expect(templatesOf(news.mail)).toEqual(['event_registration_withdrawn']);
      expect(theMail(cup, news.mail, 'event_registration_withdrawn').body_text).toContain(ada.name);
    }
    // Ben keeps his place, looks for a partner, and hears once.
    expect(registrationOf(site, cup, ben).status).toBe('confirmed');
    expect(entriesOf(site, cup, ben)).toEqual({ pairs: { partner: null, amateur: false } });
    const told = newsOf.ben();
    expect(templatesOf(told.mail)).toEqual(['event_partner_left']);
    const notice = theMail(cup, told.mail, 'event_partner_left').body_text;
    for (const fact of [ada.name, pairs.name]) expect(notice).toContain(fact);

    // Ada is gone from everything an organizer reads or sends; Ben is not.
    desk = await openDesk(site, olga, cup);
    expect(await desk.everywhere()).toEqual({ list: [ben.name], export: [ben.name], checkIn: [ben.name] });
    await desk.emailEveryone('Harbour Cup parking');
    const written = (mail: { subject: string }[]) => mail.filter((m) => m.subject === 'Harbour Cup parking').length;
    expect([written(newsOf.ben().mail), written(newsOf.ada().mail)]).toEqual([1, 0]);

    // Ben names Cal from the event page, at no charge.
    const partnerPath = `${cup.path}/registration/partner`;
    const his = await site.logIn(ben);
    const page = await findEvent(his, cup);
    expect(page.html).toContain('data-looking-for-partner');
    expect(page.html, 'the public count drops her').toContain('1 registered');
    expect(page.html).not.toContain('2 registered');
    const choice = await chooseMember(his, theForm(await follow(his, page, partnerPath), partnerPath), partnerField(pairs), cal);
    expect((await his.submit(choice)).path).toBe(cup.path);
    expect(entriesOf(site, cup, ben)).toEqual({ pairs: { partner: cal.id, amateur: false } });
    expect(newsOf.ben().payments, 'choosing a partner costs nothing').toEqual([]);
    expect(theMail(cup, newsOf.cal().mail, 'event_partner_named').body_text).toContain(ben.name);

    // A week before the event Ben is reminded and Ada, who left, is not.
    site.letPass(28 * DAY_MS);
    await site.runJob(REMINDERS);
    expect(templatesOf(newsOf.ben().mail)).toEqual(['event_registration_reminder']);
    expect(newsOf.ada().mail).toEqual([]);

    // Ada comes back on the last day: confirmed at once, on the fee she paid.
    site.letPass(6 * DAY_MS);
    const again = await site.logIn(ada);
    const checkouts = site.stripe.stub.sessions.size;
    const returned = await register(again, cup, { enter: { pairs: { partner: 'looking' } } });
    expect([returned.status, returned.path], 'no checkout is opened').toEqual([200, cup.path]);
    expect(offersForm(returned, `${cup.path}/withdraw`), 'the event page shows her registered').toBe(true);
    const rejoined = newsOf.ada();
    expect(rejoined.payments).toEqual([]);
    expect(site.stripe.stub.sessions.size).toBe(checkouts);
    expect(templatesOf(about(cup, rejoined.mail))).toEqual(['event_registration_confirmed']);
    expect(registrationOf(site, cup, ada)).toMatchObject({ status: 'confirmed', registration_type: 'competitor' });
    expect(entriesOf(site, cup, ada)).toEqual({ pairs: { partner: null, amateur: false } });
    desk = await openDesk(site, omar, cup);
    expect(await desk.everywhere()).toEqual({ list: both, export: both, checkIn: both });
    expect((await desk.export()).find((r) => r.Name === ada.name)?.Payment, 'her fee still counts as paid').toBe('Paid');
  });
});

describe('a member who withdraws while still waiting to pay', () => {
  // Defect caught: the checkout stays open behind a withdrawn registration, so
  // the member can still be charged for an event they left.
  it('ends the open checkout, which can no longer take the fee, and can register afresh', async () => {
    const orla = await site.member('orla_leads');
    const dov = await site.member('dov_player');
    const open = holdEvent(site, {
      title: 'Lakeside Open', organizers: [orla], startsInDays: 30, competitorFeeCents: 4000,
      competitions: { singles: { name: 'Open Singles Footbag Net' } },
    });
    const browser = await site.logIn(dov);
    const checkout = checkoutOn(await register(browser, open, { enter: { singles: {} } }));
    expect(registrationOf(site, open, dov).status).toBe('pending');

    const event = await findEvent(browser, open);
    const confirm = await browser.submit(theForm(event, `${open.path}/withdraw`));
    expect(confirm.html, 'nothing was paid, so no refund is spoken of').not.toContain('Treasurer');
    expect((await browser.submit(theForm(confirm, `${open.path}/withdraw`))).path).toBe(open.path);
    expect(registrationOf(site, open, dov).status).toBe('canceled');
    expect(site.paymentsOf(dov)).toMatchObject([{ status: 'canceled' }]);
    expect(await site.stripe.stub.openCheckoutUrl(checkout.sessionId), 'the provider holds the checkout closed').toBeNull();

    // The tab still showing the old checkout can no longer pay.
    await pay(browser, checkout);
    expect(site.paymentsOf(dov)).toMatchObject([{ status: 'canceled' }]);
    expect(registrationOf(site, open, dov).status).toBe('canceled');

    await enterAndPay(browser, open, { enter: { singles: {} } });
    expect(site.paymentsOf(dov).map((p) => p.status).sort()).toEqual(['canceled', 'succeeded']);
    expect(registrationOf(site, open, dov).status).toBe('confirmed');
    expect(formsOn((await findEvent(browser, open)).html).map((f) => f.action)).toContain(`${open.path}/withdraw`);
  });
});

describe('a member who withdraws after the organizers closed registration early', () => {
  // Defect caught: closing registration before its deadline also shuts in the
  // people already registered, who still have until the deadline to withdraw;
  // or it leaves the event open to new ones.
  it('withdraws from the event page while the deadline is ahead, when nobody new can register', async () => {
    const orla = await site.member('orla_closes_early');
    const [finn, gwen] = [await site.member('finn_leaves'), await site.member('gwen_too_late')];
    const open = holdEvent(site, {
      title: 'Full House Open', organizers: [orla], startsInDays: 30, closesInDays: 25,
      competitions: { singles: { name: 'Open Singles Footbag Net' } },
    });
    const finns = await site.logIn(finn);
    expect((await register(finns, open, { enter: { singles: {} } })).path).toBe(open.path);
    const gwens = await site.logIn(gwen);
    const unsent = await fillIn(gwens, await openRegistration(gwens, open), open, { enter: { singles: {} } });

    const desk = await openDesk(site, orla, open);
    const closePath = `${open.path}/close-registration`;
    const closing = await desk.browser.submit(theForm(await desk.manage(), closePath));
    await desk.browser.submit(theForm(closing, closePath));
    expect(statusOf(site, open)).toBe('closed');
    site.letPass(MINUTE_MS);

    // Gwen is not offered the form, and the one she had open registers nobody.
    expect(linksOn(await findEvent(gwens, open))).not.toContain(`${open.path}/register`);
    await gwens.submit(unsent);
    expect(isUnregistered(site, open, gwen)).toBe(true);

    const news = site.watch(orla);
    const confirm = await finns.submit(theForm(await findEvent(finns, open), `${open.path}/withdraw`));
    expect(registrationOf(site, open, finn).status).toBe('confirmed');
    expect(confirm.html, 'a free event has no refund to speak of').not.toContain('Treasurer');
    expect((await finns.submit(theForm(confirm, `${open.path}/withdraw`))).path).toBe(open.path);
    expect(registrationOf(site, open, finn).status).toBe('canceled');
    expect(theMail(open, news().mail, 'event_registration_withdrawn').body_text).toContain(finn.name);
  });
});
