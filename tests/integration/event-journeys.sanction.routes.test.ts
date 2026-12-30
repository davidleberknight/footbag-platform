/**
 * A sanctioned event from its organizers' side: asking for the sanction, having
 * it turned down and then approved, and opening to paying entrants; then, once
 * it has been held, the results and the summary its organizers owe for it.
 */
import { describe, it, expect } from 'vitest';
import { Browser, theForm, type Form, type Page } from '../fixtures/formBrowser';
import { waitingItems, type Person } from '../fixtures/paymentJourney';
import { insertEventOrganizer, insertMailingListSubscription, insertMemberTierGrant } from '../fixtures/factories';
import { DAY_MS, MINUTE_MS } from '../fixtures/clock';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import {
  useEventSite, holdEvent, findEvent, follow, held, tick, clear, linksOn, openRegistration, enterAndPay, openDesk, registrationOf, isUnregistered,
  sendWithFile, dayFromNow, statusOf, watchLog, theLogRow, theMail, about, type Happening,
} from '../fixtures/eventJourney';

const site = useEventSite('7770', { startDaysAgo: 60 });

const SANCTIONED_BADGE = '<span class="badge">IFPA-sanctioned</span>';
/** What an event's organizers are shown once its results are overdue. */
const OVERDUE_BADGE = 'Sanctioning requirements not met';

/** The form with these boxes typed in, still to be sent. */
const typed = (form: Form, answers: Record<string, string>): Form => {
  for (const name of Object.keys(answers)) expect(form.fields.map((f) => f.name), form.action).toContain(name);
  return { ...form, fields: form.fields.map((f) => (f.name in answers && f.type !== 'submit' ? { ...f, value: answers[f.name] } : f)) };
};

const holdTier = (who: Person, tier: 'tier1' | 'tier2') =>
  insertMemberTierGrant(site.db, { member_id: who.id, new_tier_status: tier });

/** Whether the administrators' queue leads to this item. */
const isQueued = async (browser: Browser, itemId: string): Promise<boolean> =>
  linksOn(await browser.visit('/admin/work-queue')).some((href) => href.startsWith(`/admin/work-queue/${itemId}`));

describe('organizers asking for a sanction', () => {
  // Defect caught: a request goes in without the organizer's attestation, or
  // from an organizer whose tier cannot ask; the administrator decides without an
  // answer the organizer gave, or without seeing which competitions offer prize
  // money; one approval lets the organizer's other events take money; an event is
  // public, or takes money, before it is approved; a refusal comes with no
  // reason, or leaves the organizer unable to ask again; the fee charged is not
  // the one approved; a co-organizer is not told; or the news announces it twice.
  it('is turned down with a reason, asked again, approved, and takes its first paid entry', async () => {
    const ingrid = await site.administrator('ingrid_sanctions');
    const olga = await site.member('olga_asks');
    const omar = await site.member('omar_helps');
    const tess = await site.member('tess_tierzero');
    const ada = await site.member('ada_enters');
    for (const who of [olga, omar]) holdTier(who, 'tier2');

    // Olga sets the event up as a draft with a fee, and its three competitions.
    const start = dayFromNow(45);
    let olgas = await site.logIn(olga);
    const draftOf = async (title: string, slug: string) => {
      let draft = theForm(await olgas.visit('/events/create/sanctioned'), '/events/create/sanctioned');
      draft = typed(draft, {
        title, description: 'Two courts by the water.', start_date: start, end_date: start, city: 'Boulder',
        country: 'United States', competitor_fee: '25', slug,
      });
      // Asked only until her address shows to members.
      if (draft.fields.some((f) => f.name === 'show_email')) draft = tick(draft, 'show_email', '1');
      // The cover photo is optional, and none is chosen.
      const made = await sendWithFile(olgas, { ...draft, fields: draft.fields.filter((f) => f.type !== 'file') });
      expect(made.status).toBe(200);
      const address = made.path.replace(/\/manage$/, '');
      expect(address).toMatch(new RegExp(`^/events/event_\\d{4}_${slug}$`));
      return { id: theOnlyRow<{ id: string }>(site.db, rowPin('events', 'title = ?', [title])).id, path: address };
    };
    const { id, path } = await draftOf('Marsh Lights Open', 'marsh_lights');
    for (const who of [omar, tess]) insertEventOrganizer(site.db, id, who.id);
    let form: Form;
    const addCompetition = async (parts: Record<string, string>, to = path) => {
      const chosen = await olgas.visit(`${to}/manage?game=game_footbag_net&custom_name=&custom_discipline=`);
      const saved = await olgas.submit(theForm(chosen, `${to}/divisions`), { team_type: 'singles', ...parts });
      expect(saved.status).toBe(200);
    };
    await addCompetition({ division_class: 'open', gender: 'open', offers_prize_money: '1' });
    await addCompetition({ division_class: 'open', gender: 'women' });
    await addCompetition({ division_class: 'intermediate', gender: 'open' });
    const open = theOnlyRow<{ id: string; name: string }>(site.db, rowPin(
      'event_disciplines', "event_id = ? AND gender_eligibility = 'open' AND division_class = 'open'", [id],
    ));
    const cup: Happening<'singles'> = {
      id, title: 'Marsh Lights Open', path, record: `/admin/events/${id}`, start, end: start, competitions: { singles: open },
    };
    const log = watchLog(site, cup);
    const news = [site.watch(olga), site.watch(omar), site.watch(tess)];
    const adminsNews = site.watch(ingrid);
    const work = site.watchWork();
    const newsItems = () => site.db.prepare("SELECT id FROM news_items WHERE source_entity_id = ? AND news_type = 'event_published'").all(id);
    const manage = () => olgas.visit(`${path}/manage`);
    const visitor = new Browser(site.app);
    const staysPrivate = async () => {
      expect((await visitor.visit(path)).status).toBe(404);
      expect(linksOn(await visitor.visit('/events'))).not.toContain(path);
      expect(newsItems()).toEqual([]);
    };

    // Everything answered but the attestation: nothing is asked for yet. The
    // form that comes back needs only that.
    const request = `${path}/sanction`;
    const answers = {
      deviates: 'yes', deviations: 'Net matches are one set to twenty-one.', prize_money: 'yes', prize_total: '500', frequency: 'annual',
      years_held: '2019, 2021 and 2024', expected_players: '40', entry_fee_includes: 'Dinner on the pier',
      permits: 'yes', insurance: 'no', justification: 'The fee pays for the hall.',
    };
    const refused = await olgas.submit(theForm(await follow(olgas, await manage(), request), request), answers);
    expect(refused.status).toBe(422);
    expect([statusOf(site, cup), work(), log(), news.flatMap((n) => n().mail)]).toEqual(['draft', [], [], []]);
    // Tess organizes it too, but a Tier 0 member cannot ask: she is shown no way
    // to, and the form Olga is about to send is refused from her.
    const tesss = await site.logIn(tess);
    const hers = await tesss.visit(`${path}/manage`);
    expect([hers.status, linksOn(hers).includes(request)]).toEqual([200, false]);
    expect((await tesss.visit(request)).status).toBe(403);
    expect((await tesss.submit(theForm(refused, request), { attest: '1' })).status).toBe(403);
    expect([statusOf(site, cup), work(), log()]).toEqual(['draft', [], []]);
    let at = new Date().toISOString();
    const asked = await olgas.submit(theForm(refused, request), { attest: '1' });
    expect([asked.status, asked.path, statusOf(site, cup)]).toEqual([200, `${path}/manage`, 'pending_approval']);
    expect(linksOn(await manage()), 'nothing more to ask while it waits').not.toContain(request);
    for (const each of news) theMail(cup, each().mail, 'event_sanction_requested');
    expect(theLogRow(log(), 'event.sanction_requested')).toMatchObject({ actor_type: 'member', actor_member_id: olga.id, occurred_at: at });
    await staysPrivate();

    // It is in the queue, and in the mail that tells the administrators what is.
    const [first, ...others] = work();
    expect([first.task_type, first.entity_id, others]).toEqual(['sanction_request', id, []]);
    const item = (itemId: string) => `/admin/work-queue/${itemId}`;
    let ingrids = await site.logIn(ingrid);
    expect(await isQueued(ingrids, first.id)).toBe(true);
    adminsNews();
    await site.runJob('SYS_Admin_Queue_Digest');
    const digest = adminsNews().mail.filter((m) => m.template_key === 'admin_queue_digest');
    expect(digest).toHaveLength(1);
    expect(digest[0].body_text).toContain(item(first.id));

    // The administrator reads every answer, the competitions and who asked.
    const review = await ingrids.visit(item(first.id));
    const fact = (page: Page, label: string) =>
      new RegExp(`<dt>${label}</dt>\\s*<dd[^>]*>([\\s\\S]*?)</dd>`).exec(page.html)?.[1].trim();
    for (const [label, value] of [
      ['Requested by', olga.name], ['Requester holds [^<]*', 'Yes'], ['Competitor fee', '25 USD'],
      ['Fee justification', answers.justification], ['What the entry fee includes', answers.entry_fee_includes],
      ['Prize money', '500 USD'], ['How often it is held', 'Annually'], ['Years held', answers.years_held],
      ['Expected players', '40'], ['Permits in place', 'Yes'], ['Insurance in place', 'No'],
      ['Description', 'Two courts by the water.'],
    ]) expect(fact(review, label), label).toBe(value);
    expect(fact(review, 'Attestation')).toBeTruthy();
    expect(review.html).toContain(answers.deviations);
    const competitions = site.db.prepare('SELECT name FROM event_disciplines WHERE event_id = ?').pluck().all(id) as string[];
    expect(new Set(competitions).size).toBe(3);
    for (const shown of [...competitions.map((n) => n.replace(/'/g, '&#x27;')), olga.name, olga.email, omar.name]) {
      expect(review.html).toContain(shown);
    }

    // Each competition is listed, and only the open one is marked for its prize.
    const marked = [...review.html.matchAll(/<li>([^<]+?)\s*(<span class="badge">[^<]*<\/span>)?<br>/g)]
      .map((m) => [m[1].replace(/&#x27;/g, "'"), m[2] !== undefined]);
    expect(Object.fromEntries(marked)).toEqual(Object.fromEntries(competitions.map((n) => [n, n === open.name])));

    // Turned down: not without a reason, and then with one.
    const reject = `${item(first.id)}/sanction/reject`;
    const blank = await ingrids.submit(theForm(review, reject), { reason: '   ' });
    expect(blank.status).toBe(422);
    expect([statusOf(site, cup), site.workItem(first.id).status, log()]).toEqual(['pending_approval', 'open', []]);
    const reason = 'Say who referees the finals';
    at = new Date().toISOString();
    expect((await ingrids.submit(theForm(blank, reject), { reason })).status).toBe(200);
    expect([statusOf(site, cup), site.workItem(first.id).status, await isQueued(ingrids, first.id)]).toEqual(['draft', 'resolved', false]);
    for (const each of news) expect(theMail(cup, each().mail, 'event_sanction_rejected').body_text).toContain(reason);
    expect(theLogRow(log(), 'event.sanction_rejected')).toMatchObject({
      actor_type: 'admin', actor_member_id: ingrid.id, reason_text: reason, occurred_at: at,
    });
    await staysPrivate();

    // A day later Olga reads why, changes the event, its fee and an answer, and asks again.
    site.letPass(DAY_MS + MINUTE_MS);
    olgas = await site.logIn(olga);
    let page = await manage();
    expect(page.html).toContain(reason);
    const edited = await olgas.submit(theForm(page, `${path}/edit`), { description: 'Referees from the club.', competitor_fee: '30' });
    expect(edited.status).toBe(200);
    form = theForm(await follow(olgas, await manage(), request), request);
    expect(held(form, 'justification'), 'the earlier answers are kept').toEqual([answers.justification]);
    log();
    at = new Date().toISOString();
    expect((await olgas.submit(form, { attest: '1', expected_players: '60' })).status).toBe(200);
    expect(statusOf(site, cup)).toBe('pending_approval');
    expect(theLogRow(log(), 'event.sanction_requested')).toMatchObject({ actor_member_id: olga.id, occurred_at: at });
    news.forEach((each) => each());
    const [second, ...more] = work();
    expect([second.task_type, second.entity_id, more]).toEqual(['sanction_request', id, []]);
    await staysPrivate();

    // One administrator approves what the queue now shows, and it opens.
    ingrids = await site.logIn(ingrid);
    expect(await isQueued(ingrids, second.id)).toBe(true);
    page = await ingrids.visit(item(second.id));
    expect([fact(page, 'Expected players'), fact(page, 'Competitor fee'), fact(page, 'Description')])
      .toEqual(['60', '30 USD', 'Referees from the club.']);
    const note = 'Checked with the club.';
    at = new Date().toISOString();
    expect((await ingrids.submit(theForm(page, `${item(second.id)}/sanction/approve`), { note })).status).toBe(200);
    expect([statusOf(site, cup), site.workItem(second.id).status, await isQueued(ingrids, second.id)]).toEqual(['reg_open', 'resolved', false]);
    expect(theLogRow(log(), 'event.sanction_approved')).toMatchObject({
      actor_type: 'admin', actor_member_id: ingrid.id, reason_text: note, occurred_at: at,
    });
    for (const each of news) {
      const mail = about(cup, each().mail);
      expect(mail).toHaveLength(1);
      expect(theMail(cup, mail, 'event_sanctioned').body_text).toContain('/ifpa/sanctioning-guidelines');
    }

    // Anyone finds it, sanctioned, with one news item; and Ada pays the new fee.
    expect((await findEvent(visitor, cup)).html).toContain(SANCTIONED_BADGE);
    expect(newsItems()).toHaveLength(1);
    const adas = await site.logIn(ada);
    const entry = await openRegistration(adas, cup);
    await enterAndPay(adas, cup, { enter: { singles: {} } });
    expect(registrationOf(site, cup, ada).status).toBe('confirmed');

    // The approval was for this event alone. Olga's next one, with a fee of its
    // own and a competition to enter, still has to be asked for, and takes no
    // entry and no money.
    const next = await draftOf('Marsh Winter Open', 'marsh_winter');
    await addCompetition({ division_class: 'open', gender: 'open' }, next.path);
    const winter = theOnlyRow<{ id: string }>(site.db, rowPin('event_disciplines', 'event_id = ?', [next.id]));
    expect(linksOn(await olgas.visit(`${next.path}/manage`))).toContain(`${next.path}/sanction`);
    const takesMoney = (eventId: string) =>
      theOnlyRow<{ payment_enabled: number }>(site.db, rowPin('events', 'id = ?', [eventId])).payment_enabled;
    expect([takesMoney(id), takesMoney(next.id)]).toEqual([1, 0]);
    const checkouts = site.stripe.stub.sessions.size;
    expect((await adas.visit(next.path)).status).toBe(404);
    expect(entry.action).toContain(cup.path);
    const chosen = tick(entry, 'division', open.id);
    expect((await adas.submit({
      ...chosen, action: entry.action.replace(cup.path, next.path),
      fields: chosen.fields.map((f) => (f.value === open.id ? { ...f, value: winter.id } : f)),
    })).status).toBe(404);
    expect(isUnregistered(site, { ...cup, ...next }, ada), 'no entry').toBe(true);
    expect(site.stripe.stub.sessions.size).toBe(checkouts);
    expect(site.paymentsOf(ada).map((p) => [p.status, p.amount_cents])).toEqual([['succeeded', 3000]]);
  });
});

describe('what organizers owe after a sanctioned event', () => {
  // Defect caught: an organizer is told too early or not at all that results are
  // overdue, or the public is told; only the one who asked for the sanction can
  // put it right; an organizer is asked for what is already done, or no longer
  // asked while something is owed; or a summary that never reached the
  // announcements list counts as sent.
  it('shows each what is owed until the results are up and the summary has gone out', async () => {
    const ingrid = await site.administrator('ingrid_duties');
    const [tara, tom, uma] = [await site.member('tara_organizer'), await site.member('tom_organizer'), await site.member('uma_organizer')];
    holdTier(tara, 'tier2');
    holdTier(tom, 'tier2');
    holdTier(uma, 'tier1');
    const organizers = [tara, tom, uma];
    const [ada, bo] = [await site.member('ada_placed'), await site.member('bo_placed')];
    const sam = await site.member('sam_subscribed');
    insertMailingListSubscription(site.db, { member_id: sam.id, list_slug: 'announce' });
    const cup = holdEvent(site, {
      title: 'Saltmarsh Classic', organizers, startsInDays: 3, competitorFeeCents: 2500,
      competitions: { singles: { name: 'Open Singles Footbag Net' }, golf: { name: 'Open Singles Footbag Golf', discipline_category: 'golf' } },
    });
    const { singles, golf } = cup.competitions;
    await enterAndPay(await site.logIn(ada), cup, { enter: { singles: {} } });
    await enterAndPay(await site.logIn(bo), cup, { enter: { golf: {} } });

    /** What one organizer is told, wherever they are told it. */
    const toldTo = async (who: Person) => {
      const browser = await site.logIn(who);
      const [manage, results] = [await browser.visit(`${cup.path}/manage`), await browser.visit(`${cup.path}/results`)];
      expect([manage.status, results.status], who.name).toEqual([200, 200]);
      return {
        badge: [manage.html.includes(OVERDUE_BADGE), results.html.includes(OVERDUE_BADGE)],
        asked: waitingItems(await site.profile(browser, who)).filter((i) => i.text.includes(cup.title)).length,
      };
    };
    const everyoneTold = async () => [await toldTo(tara), await toldTo(tom), await toldTo(uma)];
    const each = <T>(value: T): T[] => [value, value, value];

    // The twentieth day after its last is in time; the next is not.
    site.letPass(23 * DAY_MS);
    expect(dayFromNow(-20)).toBe(cup.end);
    expect(await everyoneTold()).toEqual(each({ badge: [false, false], asked: 1 }));
    site.letPass(DAY_MS);
    expect(await everyoneTold()).toEqual(each({ badge: [true, true], asked: 1 }));
    for (const browser of [new Browser(site.app), await site.logIn(tara)]) {
      const page = await browser.visit(cup.path);
      expect(page.html).toContain(singles.name);
      expect(page.html, 'never on the public page').not.toContain(OVERDUE_BADGE);
    }
    const news = organizers.map((who) => site.watch(who));
    await site.runJob('SYS_Send_Event_Results_Reminders');
    for (const mine of news) {
      const mail = about(cup, mine().mail);
      expect(mail).toHaveLength(1);
      expect(mail[0].body_text).toContain(`${cup.path}/results`);
    }

    // Uma, who could never have asked for the sanction, uploads the results.
    const umas = await openDesk(site, uma, cup);
    // One competition's results are not all of them: everyone is still asked.
    await umas.publishResults([`${singles.name},1,${ada.name},,`]);
    expect(await everyoneTold(), 'a competition still has no results').toEqual(each({ badge: [true, true], asked: 1 }));
    await umas.publishResults([`${golf.name},1,${bo.name},,`]);
    const summaryOwed = each({ badge: [false, false], asked: 1 });
    expect(await everyoneTold(), 'the summary is still owed').toEqual(summaryOwed);

    // The summary is not hers to send. Tom, who did not ask either, sends it.
    const announcing = (who: Person) => `/members/${who.slug}/announce`;
    expect(linksOn(await umas.manage())).not.toContain(announcing(uma));
    expect((await umas.browser.visit(announcing(uma))).status).toBe(403);
    const toms = await site.logIn(tom);
    const samsNews = site.watch(sam);
    const work = site.watchWork();
    let form = theForm(await follow(toms, await toms.visit(`${cup.path}/manage`), announcing(tom)), announcing(tom));
    const words = { subject: 'How the Saltmarsh Classic went', bodyText: 'Two winners, and dry shoes all round.', summaryEventId: cup.id, agree: '1' };
    // To the news feed alone it is refused: the list is who it is owed to.
    form = tick(clear(form, 'publishList', '1'), 'publishFeed', '1');
    const refused = await toms.submit(form, words);
    expect([refused.status, work()]).toEqual([422, []]);
    form = theForm(refused, announcing(tom));
    expect([held(form, 'summaryEventId'), held(form, 'bodyText')]).toEqual([[cup.id], [words.bodyText]]);
    expect((await toms.submit(form, { publishList: '1' })).status).toBe(200);

    // Waiting for an administrator, it has reached nobody and is still owed.
    const [review, ...others] = work();
    expect([review.status, others]).toEqual(['open', []]);
    expect(samsNews().mail).toEqual([]);
    expect(await everyoneTold()).toEqual(summaryOwed);

    // Approved, it goes to the list once, and nobody is asked for anything more.
    const ingrids = await site.logIn(ingrid);
    const item = `/admin/work-queue/${review.id}`;
    expect((await ingrids.submit(theForm(await ingrids.visit(item), `${item}/announcement/approve`))).status).toBe(200);
    const sent = samsNews().mail;
    expect(sent).toHaveLength(1);
    expect(sent[0].body_text).toContain(words.bodyText);
    expect(await everyoneTold()).toEqual(each({ badge: [false, false], asked: 0 }));
  });
});
