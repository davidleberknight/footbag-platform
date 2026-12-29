/**
 * An administrator stands in for an event's organizers: from the event lookup to
 * its record, adding an entrant, changing an entry, canceling one registration
 * and then the whole event, each through its confirm page.
 */
import { describe, it, expect } from 'vitest';
import { theForm } from '../fixtures/formBrowser';
import { tableRows, templatesOf } from '../fixtures/paymentJourney';
import { MINUTE_MS } from '../fixtures/clock';
import {
  useEventSite, holdEvent, statusOf, follow, tick, clear, held, chooseMember, partnerField, partnerHeld, register, openDesk,
  registrationOf, entriesOf, watchLog, theLogRow, theMail,
} from '../fixtures/eventJourney';

const site = useEventSite('7765', { startDaysAgo: 60 });

describe('an administrator acting for an event they do not organize', () => {
  // Defect caught: an event whose organizers have gone cannot be put right; a
  // member an administrator adds, changes or cancels is not told; the log does
  // not say an administrator did it; or someone already canceled is mailed again
  // when the event is.
  it('adds, changes and cancels from the event record, mailing each member as an organizer would', async () => {
    const ingrid = await site.administrator('ingrid_admin');
    const olga = await site.member('olga_away');
    const [kai, lou, nia] = [await site.member('kai_entered'), await site.member('lou_entered'), await site.member('nia_added')];
    const cup = holdEvent(site, {
      title: 'Orphaned Open', organizers: [olga], startsInDays: 25,
      competitions: {
        pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' },
        prize: { name: 'Open Singles Freestyle', discipline_category: 'freestyle', offers_prize_money: 1 },
        golf: { name: 'Open Singles Footbag Golf', discipline_category: 'golf' },
      },
    });
    const { pairs, prize } = cup.competitions;
    await register(await site.logIn(kai), cup, { enter: { prize: { amateur: true } } });
    await register(await site.logIn(lou), cup, { enter: { golf: {} } });
    const news = { kai: site.watch(kai), lou: site.watch(lou), nia: site.watch(nia) };
    const log = watchLog(site, cup);

    // The record is found from the lookup, by the event's name.
    const browser = await site.logIn(ingrid);
    const record = async () => follow(browser, await browser.visit('/admin/events?q=Orphaned'), cup.record);
    const byIngrid = { actor_member_id: ingrid.id, actor_type: 'admin', entity_id: cup.id };
    const registrations = `${cup.record}/registrations`;

    // Nia is added to doubles with Lou; nothing happens before the confirm page.
    let page = await follow(browser, await record(), `${registrations}/add`);
    let form = await chooseMember(browser, theForm(page, `${registrations}/add`), 'entrant', nia);
    form = await chooseMember(browser, tick(form, 'division', pairs.id), partnerField(pairs), lou);
    page = await browser.submit(form);
    expect(page.status).toBe(200);
    expect([log(), news.nia().mail]).toEqual([[], []]);
    page = await browser.submit(theForm(page, `${registrations}/add/confirm`));
    expect([page.status, page.path]).toEqual([200, cup.record]);
    expect(registrationOf(site, cup, nia)).toMatchObject({ status: 'confirmed', registration_type: 'competitor' });
    expect(entriesOf(site, cup, nia)).toEqual({ pairs: { partner: lou.id, amateur: false } });
    const added = news.nia().mail;
    expect(templatesOf(added)).toEqual(['event_registration_added']);
    for (const fact of [pairs.name, lou.name]) expect(theMail(cup, added, 'event_registration_added').body_text).toContain(fact);
    let row = theLogRow(log(), 'event.registration_added');
    expect(row).toMatchObject(byIngrid);
    expect(row.facts).toMatchObject({ registration_id: registrationOf(site, cup, nia).id, member_id: nia.id });
    site.letPass(MINUTE_MS);

    // Kai moves from the prize competition to doubles, with Nia.
    const kaisEntry = `${registrations}/${registrationOf(site, cup, kai).id}/edit`;
    page = await follow(browser, await record(), kaisEntry);
    form = theForm(page, kaisEntry);
    expect([held(form, 'division'), held(form, 'amateur'), partnerHeld(form, pairs)]).toEqual([[prize.id], [prize.id], '']);
    form = tick(clear(form, 'division', prize.id), 'division', pairs.id);
    form = await chooseMember(browser, form, partnerField(pairs), nia);
    news.nia();
    page = await browser.submit(form);
    expect(entriesOf(site, cup, kai), 'not changed before the confirm page').toEqual({ prize: { partner: null, amateur: true } });
    page = await browser.submit(theForm(page, `${kaisEntry}/confirm`));
    expect([page.status, page.path]).toEqual([200, cup.record]);
    expect(entriesOf(site, cup, kai)).toEqual({ pairs: { partner: nia.id, amateur: false } });
    const changed = news.kai().mail;
    expect(templatesOf(changed)).toEqual(['event_registration_corrected']);
    expect(theMail(cup, changed, 'event_registration_corrected').body_text).toContain(nia.name);
    row = theLogRow(log(), 'event.registration_corrected');
    expect(row).toMatchObject(byIngrid);
    expect(row.facts).toMatchObject({ registration_id: registrationOf(site, cup, kai).id, member_id: kai.id });
    site.letPass(MINUTE_MS);

    // Lou's registration is canceled, with a reason he is given.
    const lousCancel = `${registrations}/${registrationOf(site, cup, lou).id}/cancel`;
    const lousReason = 'You asked us by phone to take you off.';
    page = await browser.submit(theForm(await record(), lousCancel), { reason: lousReason });
    expect(registrationOf(site, cup, lou).status, 'not canceled before the confirm page').toBe('confirmed');
    expect(page.html, 'a free event has no refund to speak of').not.toContain('Treasurer');
    page = await browser.submit(theForm(page, lousCancel));
    expect([page.status, page.path]).toEqual([200, cup.record]);
    expect(registrationOf(site, cup, lou)).toMatchObject({ status: 'canceled', cancel_reason: lousReason });
    const taken = theMail(cup, news.lou().mail, 'event_registration_canceled');
    expect(taken.body_text).toContain(lousReason);
    row = theLogRow(log(), 'event.registration_canceled');
    expect(row).toMatchObject({ ...byIngrid, reason_text: lousReason });
    expect(row.facts).toMatchObject({ member_id: lou.id });
    // The organizer reads the same list as if they had done it themselves.
    const list = await (await openDesk(site, olga, cup)).participants();
    expect(tableRows(list, 'Participants').map((r) => r.Name).sort()).toEqual([kai.name, nia.name]);
    site.letPass(MINUTE_MS);

    // The event is canceled: those still in it are told why, and Lou is not.
    news.kai();
    news.nia();
    const reason = 'The club that ran it has closed.';
    page = await browser.submit(theForm(await record(), `${cup.record}/cancel`), { reason });
    expect(statusOf(site, cup), 'not canceled before the confirm page').toBe('reg_open');
    expect(page.html, 'a free event has no refund to speak of').not.toContain('Treasurer');
    page = await browser.submit(theForm(page, `${cup.record}/cancel`));
    expect([page.status, page.path]).toEqual([200, cup.record]);
    expect(statusOf(site, cup)).toBe('canceled');
    for (const mail of [news.kai().mail, news.nia().mail]) {
      expect(templatesOf(mail)).toEqual(['event_canceled']);
      expect(theMail(cup, mail, 'event_canceled').body_text).toContain(reason);
    }
    expect(news.lou().mail).toEqual([]);
    row = theLogRow(log(), 'event.canceled');
    expect(row).toMatchObject({ ...byIngrid, reason_text: reason });
    expect(row.facts).toMatchObject({ registrants: 2 });
    expect((await browser.visit(cup.path)).status, 'the public page is gone').toBe(404);
  });
});
