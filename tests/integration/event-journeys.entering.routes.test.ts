/**
 * Members enter an event, followed from the events page to what they set out to
 * have: a mixed pair in a paid event, one of them an Amateur, through the
 * reminder and the results; an entry whose card is declined and checkout runs
 * out; an entry, and a membership purchase, met by paused payments; and a member
 * who records a gender to enter the women's competition, beside a spectator.
 */
import { describe, it, expect, onTestFinished } from 'vitest';
import { theForm } from '../fixtures/formBrowser';
import { pay, beDeclined, tableRows, templatesOf } from '../fixtures/paymentJourney';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import {
  useEventSite, holdEvent, statusOf, findEvent, follow, openRegistration, fillIn, held, partnerHeld, register, checkoutOn, enterAndPay,
  openDesk, partOf, resultLinksOn, registrationOf, isUnregistered, entriesOf, theMail, about, lineAbout, pausePayments,
} from '../fixtures/eventJourney';

const site = useEventSite('7763', { startDaysAgo: 60 });
const REMINDERS = 'SYS_Send_Event_Registration_Reminders';

const tierOf = (memberId: string): string =>
  (site.db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?').get(memberId) as { tier_status: string }).tier_status;

/** What the page says it could not do: the message of a refused request. */
const refusalOn = (html: string): string => html.match(/class="form-error-banner[^"]*"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';

describe('two Registered Members entering a paid event as a mixed pair', () => {
  // Defect caught: an unpaid entry is confirmed or counted; the confirmation or
  // the organizer's list loses the partner or the Amateur choice, so prize money
  // goes to the wrong player; the partner is not told, or starts from a blank
  // form; an entry fee changes a membership; the reminder is missed or repeated;
  // or the results never reach the players' own profiles.
  it('confirms each on payment, pairs them, marks the Amateur, reminds them once, and links the results', async () => {
    const olga = await site.member('olga_mixed');
    const may = await site.member('may_mixed', { gender: 'female' });
    const ned = await site.member('ned_mixed', { gender: 'male' });
    const cup = holdEvent(site, {
      title: 'Valley Championship', organizers: [olga], startsInDays: 40, competitorFeeCents: 3500,
      competitions: {
        mixed: { name: 'Open Mixed Doubles Footbag Net', team_type: 'doubles', gender_eligibility: 'mixed' },
        prize: { name: 'Open Singles Freestyle', discipline_category: 'freestyle', offers_prize_money: 1 },
        golf: { name: 'Open Singles Footbag Golf', discipline_category: 'golf' },
      },
    });
    const { mixed, prize, golf } = cup.competitions;
    expect([tierOf(may.id), tierOf(ned.id)]).toEqual(['tier0', 'tier0']);
    const news = { may: site.watch(may), ned: site.watch(ned) };

    // May enters two competitions, and is not entered until she has paid.
    const mays = await site.logIn(may);
    const checkout = checkoutOn(await register(mays, cup, { enter: { mixed: { partner: ned }, prize: { amateur: true } } }));
    expect(registrationOf(site, cup, may)).toMatchObject({ status: 'pending', registration_type: 'competitor' });
    const desk = await openDesk(site, olga, cup);
    expect(await desk.export()).toEqual([]);
    expect([news.may().mail, news.ned().mail]).toEqual([[], []]);
    expect((await findEvent(mays, cup)).html, 'nobody is counted yet').not.toContain('1 registered');

    expect((await pay(mays, checkout)).path).toBe('/payments/success');
    expect(registrationOf(site, cup, may).status).toBe('confirmed');
    expect((await findEvent(mays, cup)).html).toContain('1 registered');
    const mailed = news.may();
    expect(site.paymentsOf(may)).toMatchObject([{ status: 'succeeded', amount_cents: 3500, payment_type: 'event_registration' }]);
    const confirmation = theMail(cup, mailed.mail, 'event_registration_confirmed');
    expect(confirmation.body_text).toContain('Competitor');
    expect(lineAbout(confirmation, mixed)).toContain(ned.name);
    expect(lineAbout(confirmation, mixed)).not.toContain('Amateur');
    expect(lineAbout(confirmation, prize)).toContain('Amateur');
    expect(confirmation.body_text, 'a competition she did not enter').not.toContain(golf.name);

    // Ned is told once. Until he answers, the organizer sees half a pair.
    const invited = news.ned().mail;
    expect(templatesOf(invited)).toEqual(['event_partner_named']);
    expect(theMail(cup, invited, 'event_partner_named').body_text).toContain(may.name);
    expect((await desk.participants()).html).toContain('data-pairing-flag="unconfirmed"');

    // His form starts with May chosen and says who named him.
    site.letPass(MINUTE_MS);
    const neds = await site.logIn(ned);
    const form = await openRegistration(neds, cup);
    expect(partnerHeld(form, mixed)).toBe(may.id);
    const said = (await neds.visit(`${cup.path}/register`)).html.match(/<p data-named-by>([^<]*)/)?.[1];
    expect(said).toContain(may.name);
    await enterAndPay(neds, cup, { enter: { mixed: {}, golf: {} } });
    const second = theMail(cup, news.ned().mail, 'event_registration_confirmed');
    expect(lineAbout(second, mixed)).toContain(may.name);
    expect(second.body_text, 'he did not enter as an Amateur').not.toContain('Amateur');

    // A pair now, and one Amateur mark, beside May in the prize competition.
    const list = await desk.participants();
    expect(list.html).not.toContain('data-pairing-flag');
    expect(tableRows(list, mixed.name).map((r) => [r.Entrant, r.Partner, r.Payment]))
      .toEqual([[may.name, ned.name, 'Paid'], [ned.name, may.name, 'Paid']]);
    const [hers, his] = [may, ned].map((who) => tableRows(list, 'Participants').find((r) => r.Name === who.name)!.Competitions);
    expect(hers).toMatch(new RegExp(`${prize.name} Amateur`));
    expect(hers.match(/Amateur/g)).toHaveLength(1);
    expect(his).toContain(golf.name);
    expect(his).not.toContain('Amateur');
    expect([tierOf(may.id), tierOf(ned.id)], 'an entry fee buys no membership').toEqual(['tier0', 'tier0']);

    // Eight days before, nothing; seven days before, one reminder each; then no more.
    site.letPass(32 * DAY_MS);
    await site.runJob(REMINDERS);
    expect([news.may().mail, news.ned().mail]).toEqual([[], []]);
    site.letPass(DAY_MS);
    await site.runJob(REMINDERS);
    for (const who of [news.may, news.ned]) expect(templatesOf(about(cup, who().mail))).toEqual(['event_registration_reminder']);
    site.letPass(DAY_MS);
    await site.runJob(REMINDERS);
    expect([news.may().mail, news.ned().mail]).toEqual([[], []]);

    // The day comes, the results go up, and each profile leads to them.
    site.letPass(6 * DAY_MS);
    let profile = await site.profile(await site.logIn(may), may);
    expect(resultLinksOn(profile), 'nothing to link before the results').toEqual([]);
    const onTheDay = await openDesk(site, olga, cup);
    await onTheDay.publishResults([
      `${mixed.name},1,${may.name},${ned.name},21-15`, `${prize.name},1,${may.name},,`, `${golf.name},1,${ned.name},,`,
    ]);
    expect(statusOf(site, cup)).toBe('completed');
    const herBrowser = await site.logIn(may);
    profile = await site.profile(herBrowser, may);
    expect(resultLinksOn(profile)).toContain(cup.path);
    expect(resultLinksOn(await site.profile(await site.logIn(ned), ned))).toContain(cup.path);
    const results = await follow(herBrowser, profile, cup.path);
    const [won] = tableRows(results, prize.name);
    expect(won.Name, 'the results say who takes no prize money').toBe(`${may.name} Amateur`);
    expect(tableRows(results, golf.name)[0].Name).toBe(ned.name);
    expect([tierOf(may.id), tierOf(ned.id)]).toEqual(['tier0', 'tier0']);
  });
});

describe('an entry whose card is declined and whose checkout runs out', () => {
  // Defect caught: a declined or abandoned payment leaves the member entered and
  // counted, or shut out of the event; or the second try charges them twice.
  it('leaves the member unregistered and uncounted, then takes one payment when they try again', async () => {
    const olga = await site.member('olga_declines');
    const dora = await site.member('dora_declined');
    const cup = holdEvent(site, {
      title: 'Second Try Open', organizers: [olga], startsInDays: 30, competitorFeeCents: 1500,
      competitions: { singles: { name: 'Open Singles Footbag Net' } },
    });
    const news = site.watch(dora);
    let browser = await site.logIn(dora);
    const checkout = checkoutOn(await register(browser, cup, { enter: { singles: {} } }));
    await beDeclined(browser, checkout);
    expect(registrationOf(site, cup, dora).status).not.toBe('confirmed');
    const desk = await openDesk(site, olga, cup);
    expect([await desk.export(), await desk.checkInNames()]).toEqual([[], []]);
    expect((await findEvent(browser, cup)).html).not.toContain('1 registered');
    expect(templatesOf(news().mail)).not.toContain('event_registration_confirmed');

    // The checkout runs out behind her, and the place goes with it.
    site.letPass(DAY_MS);
    await site.stripe.reports(checkout, 'expired');
    expect(registrationOf(site, cup, dora).status).toBe('canceled');
    expect(site.paymentsOf(dora).filter((p) => p.status === 'succeeded')).toEqual([]);
    expect(tableRows(await (await openDesk(site, olga, cup)).participants(), 'Participants')).toEqual([]);

    browser = await site.logIn(dora);
    await enterAndPay(browser, cup, { enter: { singles: {} } });
    expect(registrationOf(site, cup, dora).status).toBe('confirmed');
    expect(site.paymentsOf(dora).filter((p) => p.status === 'succeeded')).toMatchObject([{ amount_cents: 1500 }]);
    expect(templatesOf(about(cup, news().mail)).filter((t) => t === 'event_registration_confirmed')).toHaveLength(1);
    expect((await (await openDesk(site, olga, cup)).export()).map((r) => r.Name)).toEqual([dora.name]);
    expect((await findEvent(browser, cup)).html).toContain('1 registered');
  });
});

describe('entering while online payments are paused', () => {
  // Defect caught: a member filling in a long form during a pause loses every
  // choice, is told nothing or told the whole site is down, or is left holding
  // a place they never paid for.
  it('keeps every choice and says event payments are off, and the form as redrawn goes through once they are back', async () => {
    const olga = await site.member('olga_pauses');
    const [petra, quill] = [await site.member('petra_paused'), await site.member('quill_partner')];
    const cup = holdEvent(site, {
      title: 'Paused Masters', organizers: [olga], startsInDays: 30, competitorFeeCents: 2500, spectatorFeeCents: 500,
      takesSpectators: true, collectsTshirts: true,
      competitions: {
        pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' },
        prize: { name: 'Open Singles Freestyle', discipline_category: 'freestyle', offers_prize_money: 1 },
        golf: { name: 'Open Singles Footbag Golf', discipline_category: 'golf' },
      },
    });
    const { pairs, prize } = cup.competitions;
    const browser = await site.logIn(petra);
    const news = site.watch(petra);
    const form = await fillIn(browser, await openRegistration(browser, cup), cup, {
      as: 'competitor', tshirt: 'L', enter: { pairs: { partner: quill }, prize: { amateur: true } },
    });
    const resume = pausePayments(site);
    onTestFinished(resume);
    const checkouts = site.stripe.stub.sessions.size;

    const refused = await browser.submit(form);
    expect([refused.status, refused.path]).toEqual([422, `${cup.path}/register`]);
    const reason = refusalOn(refused.html);
    expect(reason, 'what is off').toMatch(/event registration payments/i);
    expect(reason, 'and nothing else').not.toMatch(/membership|donation/i);
    const redrawn = theForm(refused, `${cup.path}/register`);
    expect(held(redrawn, 'registration_type')).toEqual(['competitor']);
    expect(held(redrawn, 'division').sort()).toEqual([pairs.id, prize.id].sort());
    expect(held(redrawn, 'amateur')).toEqual([prize.id]);
    expect(held(redrawn, 'tshirt_size')).toEqual(['L']);
    expect(partnerHeld(redrawn, pairs)).toBe(quill.id);
    expect(isUnregistered(site, cup, petra)).toBe(true);
    expect([site.stripe.stub.sessions.size, news()]).toEqual([checkouts, { mail: [], payments: [], audit: [] }]);

    resume();
    const checkout = checkoutOn(await browser.submit(redrawn));
    expect((await pay(browser, checkout)).path).toBe('/payments/success');
    expect(registrationOf(site, cup, petra)).toMatchObject({ status: 'confirmed', registration_type: 'competitor', tshirt_size: 'L' });
    expect(entriesOf(site, cup, petra)).toEqual({
      pairs: { partner: quill.id, amateur: false }, prize: { partner: null, amateur: true },
    });
    expect(site.paymentsOf(petra)).toMatchObject([{ status: 'succeeded', amount_cents: 2500 }]);
  });
});

describe('buying a membership while online payments are paused', () => {
  // Defect caught: a member pressing the upgrade button during a pause is not
  // told that membership purchases are what is off, or is told something else is.
  it('says membership purchases are off, charges nothing, and goes to checkout once they are back', async () => {
    const mia = await site.member('mia_upgrades');
    const browser = await site.logIn(mia);
    const action = `/members/${mia.slug}/purchase-tier`;
    const profile = await site.profile(browser, mia);
    const membership = { ...profile, html: partOf(profile, 'membership', 'upcoming-events') };
    const upgrade = theForm(membership, action, { tier: 'tier1' });
    const resume = pausePayments(site);
    onTestFinished(resume);

    const refused = await browser.submit(upgrade);
    expect(refused.status).toBe(422);
    const said = refused.html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? '';
    expect(said).toMatch(/membership purchases/i);
    expect(said).toMatch(/unavailable/i);
    expect(said).not.toMatch(/event|donation/i);
    expect([site.paymentsOf(mia), tierOf(mia.id)]).toEqual([[], 'tier0']);

    resume();
    checkoutOn(await browser.submit(upgrade));
    expect(site.paymentsOf(mia)).toMatchObject([{ status: 'pending', payment_type: 'membership', purchased_tier_status: 'tier1' }]);
  });
});

describe('a member who records a gender to enter, beside a spectator', () => {
  // Defect caught: a member is let into the women's competition undeclared, or
  // refused with no way forward, or still refused after recording it; or a
  // spectator is made to enter a competition or is listed as a competitor.
  it('warns first, opens the women\'s competition once recorded, and lists both by the right type', async () => {
    const olga = await site.member('olga_free');
    // Every finished account holds a date of birth, which saving the profile asks for.
    const vera = await site.member('vera_enters', { gender: 'undisclosed', birth_date: '1985-03-31' });
    const sam = await site.member('sam_watches');
    const kit = await site.member('kit_partner', { gender: 'male' });
    const jam = holdEvent(site, {
      title: 'Meadow Jam', organizers: [olga], startsInDays: 30, takesSpectators: true, collectsTshirts: true,
      competitions: {
        womens: { name: 'Women\'s Singles Footbag Net', gender_eligibility: 'women' },
        open: { name: 'Open Singles Footbag Net' },
        mixed: { name: 'Mixed Doubles Footbag Net', team_type: 'doubles', gender_eligibility: 'mixed' },
      },
    });
    const { womens, open, mixed } = jam.competitions;
    const browser = await site.logIn(vera);
    const registerPath = `${jam.path}/register`;
    const form = await openRegistration(browser, jam);
    const types = form.fields.filter((f) => f.name === 'registration_type').map((f) => f.value).sort();
    expect(types, 'both types are offered').toEqual(['attendee_supporter', 'competitor']);

    // The warning stands beside the women's competition only, and leads to the profile.
    const profileHref = `/members/${vera.slug}`;
    const shown = await browser.visit(registerPath);
    const beside = (id: string) => shown.html.split(`name="division" value="${id}"`)[1].split('name="division"')[0];
    const [besideWomens, besideOpen] = [beside(womens.id), beside(open.id)].map((html) => html.split('</fieldset>')[0]);
    expect(besideWomens).toContain(`href="${profileHref}"`);
    expect(besideWomens).toMatch(/gender/i);
    expect(besideOpen).not.toMatch(/gender/i);

    const refused = await browser.submit(await fillIn(browser, form, jam, { as: 'competitor', enter: { womens: {} } }));
    expect([refused.status, refused.path, isUnregistered(site, jam, vera)]).toEqual([422, registerPath, true]);
    expect(refusalOn(refused.html)).toMatch(/gender/i);

    // She records it on her profile, and enters the women's and the mixed.
    const editPath = `${profileHref}/edit`;
    const edit = theForm(await follow(browser, await follow(browser, shown, profileHref), editPath), editPath);
    expect(held(edit, 'gender')).toEqual(['undisclosed']);
    const saved = await browser.submit(edit, { gender: 'female' });
    expect(saved.status, refusalOn(saved.html)).toBe(200);
    const news = { vera: site.watch(vera), sam: site.watch(sam) };
    const entered = await register(browser, jam, { as: 'competitor', enter: { womens: {}, mixed: { partner: kit } } });
    expect([entered.status, entered.path], 'a free event asks for no payment').toEqual([200, jam.path]);
    expect(registrationOf(site, jam, vera)).toMatchObject({ status: 'confirmed', registration_type: 'competitor' });
    expect(entriesOf(site, jam, vera))
      .toEqual({ womens: { partner: null, amateur: false }, mixed: { partner: kit.id, amateur: false } });
    const hers = theMail(jam, news.vera().mail, 'event_registration_confirmed');
    expect(lineAbout(hers, womens)).toBe(womens.name);
    expect(site.paymentsOf(vera)).toEqual([]);

    // Sam comes to watch, with a t-shirt and no competition.
    const sams = await site.logIn(sam);
    expect((await register(sams, jam, { as: 'attendee_supporter', tshirt: 'XL' })).path).toBe(jam.path);
    expect(registrationOf(site, jam, sam)).toMatchObject({ status: 'confirmed', registration_type: 'attendee_supporter', tshirt_size: 'XL' });
    expect(entriesOf(site, jam, sam)).toEqual({});
    expect(theMail(jam, news.sam().mail, 'event_registration_confirmed').body_text).toContain('Spectator');

    const desk = await openDesk(site, olga, jam);
    const rows = tableRows(await desk.participants(), 'Participants');
    const both = [expect.stringContaining(womens.name), expect.stringContaining(mixed.name)];
    expect(rows.map((r) => [r.Name, r.Registration.split(' ')[0], r['T-shirt']]).sort())
      .toEqual([[sam.name, 'Spectator', 'XL'], [vera.name, 'Competitor', '']]);
    const file = await desk.export();
    expect(file.map((r) => [r.Name, r['Registration Type']]).sort()).toEqual([[sam.name, 'Spectator'], [vera.name, 'Competitor']]);
    for (const list of [rows, file]) {
      const entry = (who: { name: string }) => list.find((r) => r.Name === who.name)!.Competitions;
      expect(entry(sam)).toBe('');
      expect([entry(vera), entry(vera)]).toEqual(both);
      expect(entry(vera)).not.toContain(open.name);
    }
  });
});

describe('a form sent without saying competitor or spectator', () => {
  // Defect caught: the site guesses the type, so a spectator is charged and
  // listed as a player or a player is left out of their competition; or the
  // form comes back without what was filled in. The page starts with a type
  // chosen, so nobody can send it like this: the field is taken out by hand,
  // which proves the server's own check.
  it('is refused, writes nothing, and goes through as redrawn once a type is chosen', async () => {
    const olga = await site.member('olga_asks_type');
    const tess = await site.member('tess_no_type');
    const jam = holdEvent(site, {
      title: 'Either Way Jam', organizers: [olga], startsInDays: 30, takesSpectators: true, collectsTshirts: true,
      competitions: { open: { name: 'Open Singles Footbag Net' } },
    });
    const { open } = jam.competitions;
    const registerPath = `${jam.path}/register`;
    const browser = await site.logIn(tess);
    const news = site.watch(tess);
    const form = await openRegistration(browser, jam);
    expect(held(form, 'registration_type'), 'the page starts with one chosen').toEqual(['competitor']);
    const filled = await fillIn(browser, form, jam, { tshirt: 'M', enter: { open: {} } });
    const refused = await browser.submit({ ...filled, fields: filled.fields.filter((f) => f.name !== 'registration_type') });
    expect([refused.status, refused.path]).toEqual([422, registerPath]);
    expect(refusalOn(refused.html), 'and is told so').not.toBe('');
    expect([isUnregistered(site, jam, tess), news()]).toEqual([true, { mail: [], payments: [], audit: [] }]);

    const redrawn = theForm(refused, registerPath);
    expect([held(redrawn, 'division'), held(redrawn, 'tshirt_size')]).toEqual([[open.id], ['M']]);
    const entered = await browser.submit(await fillIn(browser, redrawn, jam, { as: 'competitor' }));
    expect([entered.status, entered.path]).toEqual([200, jam.path]);
    expect(registrationOf(site, jam, tess)).toMatchObject({ status: 'confirmed', registration_type: 'competitor', tshirt_size: 'M' });
    expect(entriesOf(site, jam, tess)).toEqual({ open: { partner: null, amateur: false } });
  });
});
