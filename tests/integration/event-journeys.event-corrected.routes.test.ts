/**
 * An administrator corrects what an event's own organizers cannot: a detail got
 * wrong, a competition somebody has already paid to enter, and a sanction that
 * has to be taken back. Followed from the event lookup to the public page, the
 * entrant's own registration, the organizers' list and mail, and the log.
 */
import { describe, it, expect } from 'vitest';
import { theForm, type Page } from '../fixtures/formBrowser';
import { tableRows, templatesOf } from '../fixtures/paymentJourney';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import {
  useEventSite, holdEvent, follow, held, tick, clear, chooseMember, enterAndPay, register, checkoutOn, openDesk, registrationOf, entriesOf, isUnregistered,
  watchLog, theLogRow, theMail,
} from '../fixtures/eventJourney';

const site = useEventSite('7767', { startDaysAgo: 60 });

const SANCTIONED_BADGE = '<span class="badge">IFPA-sanctioned</span>';

describe('an administrator correcting an event its organizers cannot', () => {
  // Defect caught: a correction is written before it is confirmed, or never
  // reaches the public page; correcting a competition loses a paid entrant their
  // place in it; a sanction is taken away with no reason given, or while somebody
  // has paid or is paying to enter; its event goes on taking money; a fee paid in cash cannot be recorded, or its entrant is
  // still listed as owing it; an organizer is not told what was changed on their event; or
  // the log does not hold what the value was.
  it('corrects the details, a competition with a paid entry, and the sanction', async () => {
    const ingrid = await site.administrator('ingrid_corrects');
    const [olga, omar] = [await site.member('olga_corrected'), await site.member('omar_corrected')];
    const [ada, bo, wyn] = [await site.member('ada_paid'), await site.member('bo_later'), await site.member('wyn_cash')];
    const cup = holdEvent(site, {
      title: 'Estuary Open', organizers: [olga, omar], startsInDays: 40, competitorFeeCents: 2500,
      competitions: { singles: { name: 'Open Singles Net', game_id: 'game_footbag_net' } },
    });
    const { singles } = cup.competitions;
    const adasCheckout = await enterAndPay(await site.logIn(ada), cup, { enter: { singles: {} } });
    const entered = registrationOf(site, cup, ada);
    expect(entered.status).toBe('confirmed');

    const eventRow = () => theOnlyRow<Record<string, unknown>>(site.db, rowPin('events', 'id = ?', [cup.id]));
    const visitor = await site.logIn(bo);
    const adas = await site.logIn(ada);
    const organizersNews = [site.watch(olga), site.watch(omar)];
    const log = watchLog(site, cup);
    const browser = await site.logIn(ingrid);
    const record = async () => follow(browser, await browser.visit('/admin/events?q=Estuary'), cup.record);

    /** What a confirmed correction owes: back on the record, one log row naming
     *  the administrator, and one mail to each organizer. */
    const confirm = async (preview: Page, action: string, kind: string, reason: string | null) => {
      expect(preview.status).toBe(200);
      expect([log(), organizersNews.flatMap((of) => of().mail)], 'nothing happens before the confirm page').toEqual([[], []]);
      const at = new Date().toISOString();
      const done = await browser.submit(theForm(preview, `${action}/confirm`));
      expect([done.status, done.path]).toEqual([200, cup.record]);
      const row = theLogRow(log(), kind);
      expect(row).toMatchObject({ actor_type: 'admin', actor_member_id: ingrid.id, reason_text: reason, occurred_at: at });
      const mail = organizersNews.map((of) => of().mail);
      for (const each of mail) {
        expect(templatesOf(each)).toEqual(['event_record_corrected']);
        const { body_text } = theMail(cup, each, 'event_record_corrected');
        if (reason) expect(body_text).toContain(reason);
      }
      site.letPass(MINUTE_MS);
      return row.facts;
    };

    // The town was wrong. No reason is needed, and nothing changes on the preview.
    const details = `${cup.record}/details`;
    let form = theForm(await record(), details);
    const [wrongTown] = held(form, 'city');
    const before = eventRow();
    let page = await browser.submit(form, { city: 'Harwich' });
    expect(eventRow()).toEqual(before);
    expect((await visitor.visit(cup.path)).html).not.toContain('Harwich');
    let facts = await confirm(page, details, 'event.corrected', null);
    expect(facts.changes).toEqual({ city: { before: wrongTown, after: 'Harwich' } });
    expect((await visitor.visit(cup.path)).html).toContain('Harwich');

    // The competition was for intermediate players, and Ada has paid to enter it.
    const division = `${cup.record}/divisions/${singles.id}`;
    page = await browser.submit(theForm(await follow(browser, await record(), division), division), { division_class: 'intermediate' });
    expect((await adas.visit(cup.path)).html).toContain(singles.name);
    facts = await confirm(page, division, 'event.division_corrected', null);
    expect(facts).toMatchObject({
      division_id: singles.id,
      changes: {
        division_class: { before: 'open', after: 'intermediate' },
        division_name: { before: singles.name, after: 'Intermediate Singles Net' },
      },
    });
    expect(registrationOf(site, cup, ada), 'her registration is untouched').toEqual(entered);
    expect(entriesOf(site, cup, ada)).toEqual({ singles: { partner: null, amateur: false } });
    const hers = (await adas.visit(cup.path)).html.split('id="your-registration"')[1].split('</ul>')[0];
    expect(hers).toContain('Intermediate Singles Net');
    expect(hers).not.toContain(singles.name);
    let list = await (await openDesk(site, olga, cup)).participants();
    expect(tableRows(list, 'Intermediate Singles Net').map((r) => [r.Entrant, r.Payment])).toEqual([[ada.name, 'Paid']]);

    // The sanction is not taken back while anyone has paid to enter, online or
    // at the event, or is at the checkout. The form comes back as it was sent.
    const reason = 'The insurance for the hall was withdrawn.';
    const cannotRevoke = async (because: string) => {
      const answer = await browser.submit(theForm(await record(), details), { sanction_state: 'none', reason });
      expect(answer.status, because).toBe(422);
      const again = theForm(answer, details);
      expect([held(again, 'sanction_state'), held(again, 'reason')]).toEqual([['none'], [reason]]);
      expect([eventRow().sanction_status, eventRow().payment_enabled, eventRow().competitor_fee_cents]).toEqual(['approved', 1, 2500]);
      expect([log(), organizersNews.flatMap((of) => of().mail)], because).toEqual([[], []]);
      expect((await visitor.visit(cup.path)).html).toContain(SANCTIONED_BADGE);
    };
    await cannotRevoke('Ada paid online');

    // Wyn paid the fee in cash at the door. He is added first and marked after,
    // and the organizer's list follows; nothing is charged online.
    const registrations = `${cup.record}/registrations`;
    const add = `${registrations}/add`;
    const wynsNews = site.watch(wyn);
    form = theForm(await follow(browser, await record(), add), add);
    page = await browser.submit(tick(await chooseMember(browser, form, 'entrant', wyn), 'division', singles.id));
    expect((await browser.submit(theForm(page, `${add}/confirm`))).path).toBe(cup.record);
    const wynsPayment = async () => {
      const rows = tableRows(await (await openDesk(site, olga, cup)).participants(), 'Participants').filter((r) => r.Name === wyn.name);
      expect(rows).toHaveLength(1);
      return rows[0].Payment;
    };
    expect(await wynsPayment()).not.toBe('Paid at the event');
    expect(registrationOf(site, cup, wyn)).toMatchObject({ status: 'confirmed', paid_at_event_at: null });
    const entry = `${registrations}/${registrationOf(site, cup, wyn).id}/edit`;
    form = tick(theForm(await follow(browser, await record(), entry), entry), 'paid_at_event', '1');
    page = await browser.submit(form);
    expect(registrationOf(site, cup, wyn).paid_at_event_at, 'not marked before the confirm page').toBeNull();
    expect((await browser.submit(theForm(page, `${entry}/confirm`))).path).toBe(cup.record);
    expect(await wynsPayment()).toBe('Paid at the event');
    expect(registrationOf(site, cup, wyn)).toMatchObject({
      status: 'confirmed', payment_id: null, paid_at_event_marked_by_member_id: ingrid.id,
    });
    expect(site.paymentsOf(wyn)).toEqual([]);
    // Wyn is told of both, and the log says he had not paid and now has.
    expect(templatesOf(wynsNews().mail).sort()).toEqual(['event_registration_added', 'event_registration_corrected']);
    const marked = theLogRow(log(), 'event.registration_corrected');
    expect(marked).toMatchObject({ actor_type: 'admin', actor_member_id: ingrid.id });
    expect(marked.facts).toMatchObject({ member_id: wyn.id, before: { paid_at_event: false }, after: { paid_at_event: true } });
    organizersNews.forEach((of) => of());
    site.letPass(MINUTE_MS);

    // Ada is refunded, which leaves Wyn's cash.
    await site.stripe.refunds(adasCheckout);
    expect(site.paymentsOf(ada).map((p) => p.status)).toEqual(['refunded']);
    await cannotRevoke('Wyn paid at the event');
    form = clear(theForm(await follow(browser, await record(), entry), entry), 'paid_at_event', '1');
    page = await browser.submit(form);
    expect((await browser.submit(theForm(page, `${entry}/confirm`))).path).toBe(cup.record);
    expect(registrationOf(site, cup, wyn).paid_at_event_at).toBeNull();
    // Marked paid again and then canceled, he no longer stands in the way:
    // the mark on a canceled entry cannot be edited away.
    page = await browser.submit(tick(theForm(await follow(browser, await record(), entry), entry), 'paid_at_event', '1'));
    await browser.submit(theForm(page, `${entry}/confirm`));
    const cancelHis = `${registrations}/${registrationOf(site, cup, wyn).id}/cancel`;
    page = await browser.submit(theForm(await record(), cancelHis), { reason: 'He went home.' });
    await browser.submit(theForm(page, cancelHis));
    expect(registrationOf(site, cup, wyn)).toMatchObject({ status: 'canceled', paid_at_event_at: expect.any(String) });
    log();
    organizersNews.forEach((of) => of());
    expect(isUnregistered(site, cup, bo)).toBe(true);
    const bosCheckout = checkoutOn(await register(visitor, cup, { enter: { singles: {} } }));
    await cannotRevoke('Bo is at the checkout');

    // Bo starts to pay just after the administrator opens the confirm page.
    await site.stripe.reports(bosCheckout, 'expired');
    expect(registrationOf(site, cup, bo).status).toBe('canceled');
    log();
    page = await browser.submit(theForm(await record(), details), { sanction_state: 'none', reason });
    expect(page.status, 'nobody has paid or is paying').toBe(200);
    const bosSecond = checkoutOn(await register(visitor, cup, { enter: { singles: {} } }));
    expect((await browser.submit(theForm(page, `${details}/confirm`))).status).toBe(422);
    expect([eventRow().sanction_status, log()]).toEqual(['approved', []]);
    await site.stripe.reports(bosSecond, 'expired');
    log();

    // With no payment left it is taken back: refused without a reason, and the
    // form that comes back needs only the reason to go through.
    form = theForm(await record(), details);
    const refused = await browser.submit(form, { sanction_state: 'none' });
    expect(refused.status).toBe(422);
    expect([eventRow().sanction_status, eventRow().payment_enabled, log()]).toEqual(['approved', 1, []]);
    form = theForm(refused, details);
    expect(held(form, 'sanction_state')).toEqual(['none']);
    page = await browser.submit(form, { reason });
    expect(eventRow().sanction_status, 'still sanctioned on the preview').toBe('approved');
    facts = await confirm(page, details, 'event.corrected', reason);
    expect(facts.changes).toMatchObject({
      sanction_status: { before: 'approved', after: 'none' }, payment_enabled: { before: 1, after: 0 },
      competitor_fee_cents: { before: 2500, after: null },
    });
    expect((await visitor.visit(cup.path)).html).not.toContain(SANCTIONED_BADGE);

    // It is a free event now: Bo enters with no checkout and nothing to pay.
    const [checkouts, bosPayments] = [site.stripe.stub.sessions.size, site.paymentsOf(bo)];
    page = await register(visitor, cup, { enter: { singles: {} } });
    expect(page.path).not.toMatch(/^\/payments/);
    expect(registrationOf(site, cup, bo).status).toBe('confirmed');
    expect([site.stripe.stub.sessions.size, site.paymentsOf(bo)]).toEqual([checkouts, bosPayments]);

    // All three corrections stand together on the organizer's own page.
    site.letPass(DAY_MS);
    const desk = await openDesk(site, omar, cup);
    form = theForm(await desk.manage(), `${cup.path}/edit`);
    expect(held(form, 'city')).toEqual(['Harwich']);
    list = await desk.participants();
    expect(tableRows(list, 'Participants').map((r) => r.Name)).toContain(ada.name);
  });
});
