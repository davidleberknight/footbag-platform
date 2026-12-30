/**
 * An organizer publishes results with several mistakes in them, and an
 * administrator puts each right from published evidence: a wrong place, a result
 * credited to the wrong member, one nobody can be sure of, one that should not be
 * there and two that were left out. Followed to the event page and to the profile
 * of every player, which is where the players and everyone else read them.
 */
import { describe, it, expect } from 'vitest';
import { theForm, type Form, type Page } from '../fixtures/formBrowser';
import { tableRows, templatesOf, type AuditRow, type Person } from '../fixtures/paymentJourney';
import { DAY_MS, MINUTE_MS, dateOnly } from '../fixtures/clock';
import { rowPin, rowsAddedSince, snapshotIds, theOnlyRow } from '../fixtures/rowPinning';
import {
  useEventSite, holdEvent, follow, chooseMember, register, openDesk, linksInTable, registrationOf, watchLog, theLogRow,
} from '../fixtures/eventJourney';

const site = useEventSite('7766', { startDaysAgo: 60 });

/** The form with these boxes typed in, still to be sent. */
const typed = (form: Form, answers: Record<string, string>): Form => {
  for (const name of Object.keys(answers)) expect(form.fields.map((f) => f.name), form.action).toContain(name);
  return { ...form, fields: form.fields.map((f) => (f.name in answers && f.type !== 'submit' ? { ...f, value: answers[f.name] } : f)) };
};
/** The name of the first competitor's name box on a result form. */
const nameBox = (form: Form): string => form.fields.find((f) => f.name.startsWith('name_'))!.name;

describe('an administrator putting published results right', () => {
  // Defect caught: a wrong result stays on somebody's record or is lost from it;
  // a correction is written before it is confirmed, or without its evidence; one
  // correction disturbs the results beside it; a player who was left out gets no
  // attendance for having played; or somebody who only shares a name with a
  // competitor is given their result.
  it('moves, credits, removes and adds results, on the event page and on every profile', async () => {
    const ingrid = await site.administrator('ingrid_results');
    const olga = await site.member('olga_results');
    const [una, pam, sal, sia, quin, rex, lee, nat] = [
      await site.member('una_untouched'), await site.member('pam_misplaced'), await site.member('sal_wrongly'),
      await site.member('sia_rightly'), await site.member('quin_unsure'), await site.member('rex_removed'),
      await site.member('lee_leftout'), await site.member('nat_namesake'),
    ];
    const cup = holdEvent(site, {
      title: 'Lighthouse Open', organizers: [olga], startsInDays: 10,
      competitions: { singles: { name: 'Open Singles Footbag Net' }, golf: { name: 'Open Singles Footbag Golf', discipline_category: 'golf' } },
    });
    const { singles, golf } = cup.competitions;
    for (const who of [pam, sal, quin, rex, lee, nat]) await register(await site.logIn(who), cup, { enter: { singles: {} } });
    await register(await site.logIn(una), cup, { enter: { golf: {} } });

    site.letPass(11 * DAY_MS);
    const desk = await openDesk(site, olga, cup);
    await desk.publishResults([
      `${singles.name},1,${sal.name},,21-15`, `${singles.name},2,${quin.name},,`, `${singles.name},3,${rex.name},,`,
      `${singles.name},4,${pam.name},,`, `${golf.name},1,${una.name},,`,
    ]);
    site.letPass(2 * DAY_MS);

    // What anyone reads: each place on the event page, whom it links, and the
    // places each player's own profile shows for this event.
    const reader = await site.logIn(await site.member('rita_reader'));
    const placesIn = (page: Page, name: string) => tableRows(page, name).map((r) => [r.Place, r.Name]);
    const onProfile = async (who: Person) =>
      tableRows(await site.profile(reader, who), 'Competitive Results').map((r) => [r.Competition, r.Place]);
    let page = await reader.visit(cup.path);
    expect(placesIn(page, singles.name)).toEqual([['1', sal.name], ['2', quin.name], ['3', rex.name], ['4', pam.name]]);
    for (const [who, place] of [[sal, '1'], [quin, '2'], [rex, '3'], [pam, '4']] as const) {
      expect(await onProfile(who), who.name).toEqual([[singles.name, place]]);
    }
    expect([await onProfile(sia), await onProfile(lee)]).toEqual([[], []]);
    const newsItems = () => site.db.prepare("SELECT id, news_type FROM news_items WHERE source_entity_id = ? AND news_type = 'event_results'").all(cup.id);
    expect(newsItems()).toHaveLength(1);
    const announced = newsItems();

    // The administrator finds the event by name and opens its results.
    const browser = await site.logIn(ingrid);
    const results = `${cup.record}/results`;
    const open = async () => follow(browser, await browser.visit('/admin/events/results?q=Lighthouse'), results);
    page = await open();
    expect(tableRows(page, `Results for ${singles.name}`).map((r) => [r.Place, r.Competitors]))
      .toEqual([['1', sal.name], ['2', quin.name], ['3', rex.name], ['4', pam.name]]);
    /** The page that corrects one competitor's result, reached from the list. */
    const correcting = async (who: Person): Promise<Form> => {
      const list = await open();
      const row = list.html.split('<tr>').find((r) => r.includes(`<td>${who.name}</td>`))!;
      const href = /href="([^"]+)"/.exec(row)![1];
      return theForm(await follow(browser, list, href), href);
    };

    const corrections = rowPin('audit_entries', "action_type LIKE 'event.result_%'");
    let seen = snapshotIds(site.db, corrections);
    const logged = (): AuditRow[] => {
      const rows = rowsAddedSince<AuditRow>(site.db, corrections, seen);
      seen = snapshotIds(site.db, corrections);
      return rows;
    };
    logged();
    const publicPlaces = async () => placesIn(await reader.visit(cup.path), singles.name);
    /** Send a correction, see that nothing is written yet, then confirm it.
     *  Returns what the one row in the log recorded. */
    const confirmed = async (form: Form, evidence: string, action: string): Promise<Record<string, unknown>> => {
      const before = await publicPlaces();
      const preview = await browser.submit(form);
      expect(preview.status).toBe(200);
      expect([await publicPlaces(), logged()], 'nothing is written before it is confirmed').toEqual([before, []]);
      const at = new Date().toISOString();
      const done = await browser.submit(theForm(preview, `${form.action}/confirm`));
      expect([done.status, done.path]).toEqual([200, results]);
      const rows = logged();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action_type: action, actor_type: 'admin', actor_member_id: ingrid.id, reason_text: evidence, occurred_at: at,
      });
      site.letPass(MINUTE_MS);
      return JSON.parse(rows[0].metadata_json) as Record<string, unknown>;
    };

    // Rex did not play. Without evidence nothing is removed; with it, he is gone.
    let evidence = 'Final standings sheet, page 1';
    let form = await correcting(rex);
    const removal = (reason: string): Form => ({
      ...typed(form, { reason }), action: `${form.action}/remove`,
      fields: typed(form, { reason }).fields.map((f) => ({ ...f, required: false })),
    });
    expect((await browser.submit(removal(' '))).status).toBe(422);
    expect([await onProfile(rex), logged()]).toEqual([[[singles.name, '3']], []]);
    let facts = await confirmed(removal(evidence), evidence, 'event.result_removed');
    expect(facts).toMatchObject({ event_id: cup.id, placement: 3, competitors: [{ display_name: rex.name, member_id: rex.id }] });
    expect(await publicPlaces()).toEqual([['1', sal.name], ['2', quin.name], ['4', pam.name]]);
    expect(await onProfile(rex)).toEqual([]);

    // Pam was third, not fourth. No evidence, no correction.
    form = await correcting(pam);
    const loose = { ...form, fields: form.fields.map((f) => ({ ...f, required: false })) };
    expect((await browser.submit(loose, { placement: '3', reason: ' ' })).status).toBe(422);
    expect([await onProfile(pam), logged()]).toEqual([[[singles.name, '4']], []]);
    facts = await confirmed(typed(form, { placement: '3', reason: evidence }), evidence, 'event.result_corrected');
    expect(facts).toMatchObject({ event_id: cup.id, before: { placement: 4 }, after: { placement: 3 } });
    expect(await publicPlaces()).toEqual([['1', sal.name], ['2', quin.name], ['3', pam.name]]);
    expect(await onProfile(pam)).toEqual([[singles.name, '3']]);

    // Sia won, not Sal: the name shown and the person it links both change.
    evidence = 'Photograph of the podium in the club newsletter';
    form = await correcting(sal);
    form = await chooseMember(browser, typed(form, { [nameBox(form)]: sia.name, reason: evidence }), 'member1', sia);
    facts = await confirmed(form, evidence, 'event.result_corrected');
    expect(facts.credits).toEqual([{
      competitor: 1,
      before: { historical_person_id: null, member_id: sal.id }, after: { historical_person_id: null, member_id: sia.id },
    }]);
    const values = (side: unknown) => Object.values(side as Record<string, unknown>);
    expect(values(facts.before), 'the name it was').toContain(sal.name);
    expect(values(facts.before)).not.toContain(sia.name);
    expect(values(facts.after), 'the name it is').toContain(sia.name);
    page = await reader.visit(cup.path);
    expect(placesIn(page, singles.name)).toEqual([['1', sia.name], ['2', quin.name], ['3', pam.name]]);
    expect(linksInTable(page, singles.name)).toContain(`/members/${sia.slug}`);
    expect([await onProfile(sia), await onProfile(sal)]).toEqual([[[singles.name, '1']], []]);

    // Nobody can say which Quin it was: the place stays, and is on no profile.
    evidence = 'The sheet gives a first name only';
    form = typed(await correcting(quin), { reason: evidence });
    form = theForm(await browser.submit(form, { pick: 'remove:credit1' }), form.action);
    facts = await confirmed(form, evidence, 'event.result_corrected');
    expect(facts.credits).toEqual([{
      competitor: 1,
      before: { historical_person_id: null, member_id: quin.id }, after: { historical_person_id: null, member_id: null },
    }]);
    page = await reader.visit(cup.path);
    expect(placesIn(page, singles.name)).toEqual([['1', sia.name], ['2', quin.name], ['3', pam.name]]);
    expect(linksInTable(page, singles.name).sort()).toEqual([`/members/${pam.slug}`, `/members/${sia.slug}`]);
    expect(await onProfile(quin)).toEqual([]);

    // Lee was left out. Adding the result for the member chosen marks that he came.
    evidence = 'Bracket sheet, consolation round';
    const adding = async (name: string, placement: string): Promise<Form> => {
      const add = `${results}/entries/add`;
      const at = theForm(await follow(browser, await open(), `${add}?competition=${singles.id}`), add);
      return typed(at, { [nameBox(at)]: name, placement, reason: evidence });
    };
    const attended = (who: Person) =>
      (registrationOf(site, cup, who) as unknown as { attended_at: string | null }).attended_at;
    const leesNews = site.watch(lee);
    const eventLog = watchLog(site, cup);
    form = await chooseMember(browser, await adding(lee.name, '4'), 'member1', lee);
    expect(attended(lee), 'nobody marked him').toBeNull();
    facts = await confirmed(form, evidence, 'event.result_added');
    expect(facts).toMatchObject({ event_id: cup.id, placement: 4, competitors: [{ display_name: lee.name, member_id: lee.id }] });
    expect(await onProfile(lee)).toEqual([[singles.name, '4']]);
    expect(attended(lee)).not.toBeNull();
    // 730 days from the day the event ended, not from the day he was added.
    const until = dateOnly(Date.parse(`${cup.end}T00:00:00.000Z`) + 730 * DAY_MS);
    const grant = theOnlyRow<{ new_active_player_expires_at: string; old_active_player_expires_at: string | null }>(
      site.db, rowPin('active_player_grants', 'member_id = ?', [lee.id]),
    );
    expect([grant.old_active_player_expires_at, grant.new_active_player_expires_at.slice(0, 10)]).toEqual([null, until]);
    expect(site.db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?').get(lee.id)).toEqual({ tier_status: 'tier0' });
    const { mail } = leesNews();
    expect(templatesOf(mail)).toEqual(['event_attendance_active_player']);
    expect(mail[0].body_text).toContain(cup.title);
    expect(mail[0].body_text).toContain(until);
    expect(theLogRow(eventLog(), 'event.attendance_corrected')).toMatchObject({ actor_member_id: ingrid.id, reason_text: evidence });

    // A name typed and nobody chosen is a result without a person, whoever shares it.
    const natsNews = site.watch(nat);
    facts = await confirmed(await adding(nat.name, '5'), evidence, 'event.result_added');
    expect(facts).toMatchObject({ competitors: [{ display_name: nat.name, member_id: null, historical_person_id: null }] });
    expect([await onProfile(nat), attended(nat), natsNews().mail]).toEqual([[], null, []]);

    // Everything reads right together, and what nobody corrected is as it was.
    page = await reader.visit(cup.path);
    expect(placesIn(page, singles.name))
      .toEqual([['1', sia.name], ['2', quin.name], ['3', pam.name], ['4', lee.name], ['5', nat.name]]);
    expect(linksInTable(page, singles.name).sort()).toEqual([lee, pam, sia].map((who) => `/members/${who.slug}`));
    expect(tableRows(page, singles.name)[0].Score, 'the score goes with the place').toBe('21-15');
    expect(placesIn(page, golf.name)).toEqual([['1', una.name]]);
    expect(await onProfile(una)).toEqual([[golf.name, '1']]);
    expect(newsItems(), 'the one news item stands').toEqual(announced);
  });
});
