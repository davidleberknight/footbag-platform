/**
 * An organizer runs the desk on the day of the event: registration has closed,
 * a walk-up arrives with cash, partners have changed, an Amateur moves to
 * another competition, and the results go up one competition at a time. Followed
 * from the participant list to the results page the players then read.
 */
import { describe, it, expect } from 'vitest';
import { formsOn, theForm, type Form, type Page } from '../fixtures/formBrowser';
import { tableRows, templatesOf, type Person } from '../fixtures/paymentJourney';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import {
  useEventSite, holdEvent, statusOf, findEvent, follow, linksOn, linksInTable, tick, clear, held, chooseMember, partnerField, partnerHeld, enterAndPay, openDesk,
  registrationOf, entriesOf, watchLog, theLogRow, theMail, sendWithFile, type Competition,
  register, isUnregistered,
} from '../fixtures/eventJourney';

const site = useEventSite('7764', { startDaysAgo: 60 });

/** The row for one entrant in a competition's own table on the list. */
const rowIn = (list: Page, competition: Competition, who: Person) =>
  tableRows(list, competition.name).find((r) => r.Entrant.startsWith(who.name));

/** The pairs and names a results preview asks the organizer to decide on. */
const decisionsOn = (form: Form) => form.fields.filter((f) => f.type === 'checkbox' && f.name.startsWith('accept:'));

describe('an organizer at the desk on the day', () => {
  // Defect caught: a walk-up cannot be entered once registration has closed, or
  // is billed online; a changed partner or competition is not saved, not told to
  // the member or not logged; an Amateur turns into a prize winner on being
  // moved; a crossed pair is not flagged, or stops the results going up; or
  // publishing one competition freezes the others, or leaves its own open.
  it('adds the walk-up, mends the pairs, moves the Amateur, and publishes each competition in turn', async () => {
    // Olga is one of two organizers, the one added after the event was set up.
    const [omar, olga] = [await site.member('omar_desk'), await site.member('olga_desk')];
    const [abe, bea, cy, gus, wes] = [
      await site.member('abe_desk'), await site.member('bea_desk'), await site.member('cy_desk'),
      await site.member('gus_desk'), await site.member('wes_walkup'),
    ];
    const cup = holdEvent(site, {
      title: 'Station Open', organizers: [omar, olga], startsInDays: 10, closesInDays: 8, competitorFeeCents: 2000,
      competitions: {
        pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' },
        routines: { name: 'Open Singles Routines', discipline_category: 'freestyle', offers_prize_money: 1 },
        circle: { name: 'Open Shred Circle', discipline_category: 'freestyle', offers_prize_money: 1 },
      },
    });
    const { pairs, routines, circle } = cup.competitions;
    await enterAndPay(await site.logIn(abe), cup, { enter: { pairs: { partner: bea } } });
    await enterAndPay(await site.logIn(bea), cup, { enter: { pairs: {} } });
    await enterAndPay(await site.logIn(cy), cup, { enter: { routines: { amateur: true } } });
    await enterAndPay(await site.logIn(gus), cup, { enter: { routines: {} } });

    site.letPass(9 * DAY_MS);
    await site.runJob('SYS_Close_Event_Registration');
    expect(statusOf(site, cup)).toBe('closed');
    site.letPass(DAY_MS);
    // The walk-up cannot enter by himself any more.
    expect(linksOn(await findEvent(await site.logIn(wes), cup))).not.toContain(`${cup.path}/register`);

    const desk = await openDesk(site, olga, cup);
    const listPath = `${cup.path}/participants`;
    const everyone = { abe: site.watch(abe), bea: site.watch(bea), cy: site.watch(cy), gus: site.watch(gus), wes: site.watch(wes) };
    const log = watchLog(site, cup);
    const checkouts = site.stripe.stub.sessions.size;
    let list = await desk.participants();
    expect(rowIn(list, pairs, abe)).toMatchObject({ Partner: bea.name, Payment: 'Paid' });
    expect(list.html).toContain(`${pairs.name}: 2 Confirmed`);
    expect(list.html).toContain(`${routines.name}: 2 Confirmed`);
    expect(list.html).not.toContain('data-pairing-flag');

    /** What each saved correction owes: back on the list with a line saying so
     *  and a way back to the entry, one mail to the member, one row in the log. */
    const saved = (page: Page, who: Person, news: ReturnType<typeof site.watch>, action: 'added' | 'corrected') => {
      expect([page.status, page.path]).toEqual([200, listPath]);
      const notice = page.html.split('class="form-success-banner"')[1]?.split('</div>')[0] ?? '';
      expect(notice).toContain(who.name);
      const reg = registrationOf(site, cup, who);
      expect(notice, 'the way back to that entry').toContain(`href="${listPath}/${reg.id}/edit"`);
      const row = theLogRow(log(), `event.registration_${action}`);
      expect(row).toMatchObject({ actor_member_id: olga.id, actor_type: 'member', entity_id: cup.id });
      expect(row.facts).toMatchObject({ registration_id: reg.id, member_id: who.id });
      const { mail } = news();
      expect(templatesOf(mail)).toEqual([`event_registration_${action}`]);
      site.letPass(MINUTE_MS);
      return { notice, body: theMail(cup, mail, `event_registration_${action}`).body_text };
    };

    // Wes walks up, pays cash, and plays with Bea, whose partner did not come.
    const addPath = `${listPath}/add`;
    let form = theForm(await follow(desk.browser, list, addPath), addPath);
    form = await chooseMember(desk.browser, form, 'entrant', wes);
    form = tick(tick(form, 'division', pairs.id), 'paid_at_event', '1');
    form = await chooseMember(desk.browser, form, partnerField(pairs), bea);
    const now = new Date().toISOString();
    const added = saved(await desk.browser.submit(form), wes, everyone.wes, 'added');
    for (const fact of [pairs.name, bea.name]) expect(added.body).toContain(fact);
    expect(registrationOf(site, cup, wes)).toMatchObject({
      status: 'confirmed', registration_type: 'competitor', payment_id: null,
      paid_at_event_at: now, paid_at_event_marked_by_member_id: olga.id,
    });
    expect(entriesOf(site, cup, wes)).toEqual({ pairs: { partner: bea.id, amateur: false } });
    expect(site.paymentsOf(wes), 'cash at the desk opens no payment online').toEqual([]);

    // Bea still names Abe, so Wes is flagged until her entry is changed.
    list = await desk.participants();
    expect(rowIn(list, pairs, wes)?.Payment).toBe('Paid at the event');
    expect(list.html).toContain('data-pairing-flag="named_other"');
    everyone.bea();
    form = await desk.openEntry(bea);
    expect(partnerHeld(form, pairs)).toBe(abe.id);
    form = await chooseMember(desk.browser, form, partnerField(pairs), wes);
    const beas = saved(await desk.browser.submit(form), bea, everyone.bea, 'corrected');
    expect(beas.body).toContain(wes.name);
    expect(entriesOf(site, cup, bea)).toEqual({ pairs: { partner: wes.id, amateur: false } });
    list = await desk.participants();
    expect([rowIn(list, pairs, bea)?.Partner, rowIn(list, pairs, wes)?.Partner]).toEqual([wes.name, bea.name]);
    expect(entriesOf(site, cup, abe), 'Abe is left looking for a partner').toEqual({ pairs: { partner: null, amateur: false } });
    const abesRow = list.html.split(`${registrationOf(site, cup, abe).id}/edit`)[0].split('<tr').pop()!;
    expect(abesRow, 'and is flagged for it').toMatch(/data-no-partner|data-pairing-flag/);

    // Cy moves to the other prize competition and is still an Amateur there.
    form = await desk.openEntry(cy);
    expect(held(form, 'amateur')).toContain(routines.id);
    const cys = saved(
      await desk.browser.submit(tick(clear(form, 'division', routines.id), 'division', circle.id)), cy, everyone.cy, 'corrected',
    );
    expect(cys.notice).toContain(circle.name);
    expect(cys.body).toContain(circle.name);
    expect(entriesOf(site, cup, cy)).toEqual({ circle: { partner: null, amateur: true } });

    // A change made on a page opened before the results is still on its way.
    const stale = tick(clear(await desk.openEntry(bea), 'division', pairs.id), 'division', circle.id);

    // The doubles results name a pair no registration made: accepted, not refused.
    everyone.gus();
    let results = desk.previewForm(await desk.previewResults([
      `${pairs.name},1,${bea.name},${wes.name},21-10`, `${pairs.name},2,${abe.name},${gus.name},`,
    ]));
    const [crossed] = decisionsOn(results);
    expect(decisionsOn(results), 'one pair to decide on').toHaveLength(1);
    expect(crossed.on).toBe(false);
    const publishes = (f: Form) => f.fields.some((x) => x.name === 'step' && x.value === 'commit');
    expect(publishes(results), 'not published before the organizer decides').toBe(false);
    results = desk.previewForm(await sendWithFile(desk.browser, tick(results, crossed.name, crossed.value), { step: 'check' }));
    expect(publishes(results)).toBe(true);
    expect((await sendWithFile(desk.browser, results, { step: 'commit' })).status).toBe(200);
    const visitor = await site.logIn(cy);
    let published = await visitor.visit(cup.path);
    const second = tableRows(published, pairs.name).find((r) => r.Name.includes(abe.name))!;
    expect(second.Name).toContain(gus.name);
    expect(linksInTable(published, pairs.name).sort(), 'an accepted pair keeps its links, as the matched one does')
      .toEqual([abe, bea, gus, wes].map((who) => `/members/${who.slug}`));

    // Doubles is closed to corrections, and the late change to it is refused.
    // What publishing itself logged and mailed is set aside first.
    log();
    everyone.bea();
    everyone.gus();
    const late = await desk.browser.submit(stale);
    expect(late.status).toBe(422);
    expect([entriesOf(site, cup, bea), log(), everyone.bea().mail])
      .toEqual([{ pairs: { partner: wes.id, amateur: false } }, [], []]);
    const closed = await desk.browser.visit(`${listPath}/${registrationOf(site, cup, bea).id}/edit`);
    expect(closed.html).toContain(`data-closed-division="${pairs.id}"`);
    expect(closed.html).not.toContain(`data-closed-division="${circle.id}"`);
    const still = theForm(closed, `${listPath}/${registrationOf(site, cup, bea).id}/edit`);
    expect(still.fields.filter((f) => f.type === 'checkbox' && f.name === 'division').map((f) => f.value).sort())
      .toEqual([routines.id, circle.id].sort());

    // A competition still to come takes corrections: Gus joins the circle.
    const guss = saved(await desk.browser.submit(tick(await desk.openEntry(gus), 'division', circle.id)), gus, everyone.gus, 'corrected');
    expect(guss.body).toContain(circle.name);
    expect(Object.keys(entriesOf(site, cup, gus)).sort()).toEqual(['circle', 'routines']);

    // Its results say who is not eligible for the prize money.
    await desk.publishResults([`${circle.name},1,${cy.name},,`, `${circle.name},2,${gus.name},,`]);
    published = await visitor.visit(cup.path);
    expect(tableRows(published, circle.name).map((r) => r.Name).sort()).toEqual([`${cy.name} Amateur`, gus.name].sort());
    expect(linksInTable(published, circle.name)).toContain(`/members/${cy.slug}`);
    expect(tableRows(published, pairs.name), 'the first upload stands').toHaveLength(2);

    // Nothing all day went near the online checkout, or offered one.
    expect(site.stripe.stub.sessions.size).toBe(checkouts);
    expect(formsOn((await desk.participants()).html).filter((f) => f.action.startsWith('/payments'))).toEqual([]);
  });
});

describe('a partner an organizer looks for at the desk', () => {
  // Defect caught: an entry is saved beside someone who cannot play, a member
  // who has died or an account never finished, because the search offers them
  // or the save takes them unasked.
  it('is a live member only, offered and saved, on Add Entrant and on Edit Entry', async () => {
    const olga = await site.member('olga_finds');
    const [ann, bob] = [await site.member('ann_added'), await site.member('bob_edited')];
    const live = await site.member('pippa_live');
    const others = [
      await site.member('pippa_gone', { is_deceased: 1 }), await site.member('pippa_unfinished', { onboarding: 'none' }),
    ];
    const cup = holdEvent(site, {
      title: 'Partner Open', organizers: [olga], startsInDays: 20,
      competitions: {
        pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' },
        singles: { name: 'Open Singles Footbag Net' },
      },
    });
    const { pairs } = cup.competitions;
    await register(await site.logIn(bob), cup, { enter: { singles: {} } });
    const desk = await openDesk(site, olga, cup);
    const addPath = `${cup.path}/participants/add`;
    const field = partnerField(pairs);

    const adding = theForm(await follow(desk.browser, await desk.participants(), addPath), addPath);
    const forms = {
      add: tick(await chooseMember(desk.browser, adding, 'entrant', ann), 'division', pairs.id),
      edit: tick(await desk.openEntry(bob), 'division', pairs.id),
    };
    const news = [ann, bob, live, ...others].map((who) => site.watch(who));
    const log = watchLog(site, cup);
    for (const [door, form] of Object.entries(forms)) {
      // One search for the name all three share finds the live member alone.
      const opened = theForm(await desk.browser.submit(form, { pick: `open:${field}` }), form.action);
      const found = theForm(await desk.browser.submit(opened, { pick: `search:${field}`, pick_q: 'Pippa' }), form.action);
      expect(found.fields.filter((f) => f.name === 'pick' && f.value.startsWith('choose:')).map((f) => f.value), door)
        .toEqual([`choose:${field}:${live.id}`]);

      // The others are named past the search, as the form would name a partner.
      const at = form.fields.findIndex((f) => f.name === 'partner_division' && f.value === pairs.id);
      const slot = form.fields.findIndex((f, i) => i > at && f.name === 'partner');
      expect([at, slot].every((i) => i >= 0), `${door} sends a partner`).toBe(true);
      const naming = (id: string): Form => ({ ...form, fields: form.fields.map((f, i) => (i === slot ? { ...f, value: id } : f)) });
      for (const who of others) {
        expect((await desk.browser.submit(naming(who.id))).status, `${door}: ${who.name}`).toBe(422);
      }
      expect(isUnregistered(site, cup, ann), door).toBe(door === 'add');
      expect(entriesOf(site, cup, bob), door).toEqual({ singles: { partner: null, amateur: false } });
      expect([log(), news.flatMap((of) => of().mail)], door).toEqual([[], []]);

      expect((await desk.browser.submit(naming(live.id))).path, door).toBe(`${cup.path}/participants`);
      expect(entriesOf(site, cup, door === 'add' ? ann : bob).pairs, door).toEqual({ partner: live.id, amateur: false });
      log();
      for (const of of news) of();
    }
  });
});
