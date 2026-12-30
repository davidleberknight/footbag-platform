/**
 * An organizer of an event with a fee reads who is coming, in either order,
 * takes the list away as a file, and on the last day marks who took part.
 * Followed to the Active Player standing each member is left with.
 */
import { describe, it, expect } from 'vitest';
import { formById, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import { tableRows, templatesOf, type Person } from '../fixtures/paymentJourney';
import { insertActivePlayerGrant, insertMemberTierGrant } from '../fixtures/factories';
import { DAY_MS, dateOnly } from '../fixtures/clock';
import { rowPin, rowsAddedSince, snapshotIds } from '../fixtures/rowPinning';
import {
  useEventSite, holdEvent, follow, tick, enterAndPay, register, checkoutOn, openDesk, registrationOf, watchLog,
} from '../fixtures/eventJourney';

const site = useEventSite('7769', { startDaysAgo: 60 });

/** One person's row in the list of everyone registered. */
const rowOf = (list: Page, who: Person): Record<string, string> => {
  const rows = tableRows(list, 'Participants').filter((r) => r.Name === who.name);
  expect(rows, `one row for ${who.name}`).toHaveLength(1);
  return rows[0];
};

describe('an organizer reading the participant list, and marking who came', () => {
  // Defect caught: an address a member keeps private is shown or exported;
  // someone who has not paid, or has withdrawn, is counted or exported as coming;
  // the order asked for is not the order given; attendance shortens a standing,
  // gives one to somebody it is not for, runs from the wrong day, or is given
  // before the event is over; or a member is not told of the standing they have.
  it('reads, orders and exports it, and gives each member the standing attendance earns', async () => {
    const olga = await site.member('olga_counts');
    // Named so that the order by name and the order of registering differ.
    const zoe = await site.member('zoe_first', { email_visibility: 'members', city: 'Boulder' });
    const ben = await site.member('ben_second', { city: 'Portland' });
    const cat = await site.member('cat_third');
    const amy = await site.member('amy_fourth');
    const sue = await site.member('sue_spectator');
    const pat = await site.member('pat_pending', { email_visibility: 'members' });
    const will = await site.member('will_withdrawn', { email_visibility: 'members' });
    const dot = await site.member('dot_tiertwo');
    const eve = await site.member('eve_tierthree');
    insertMemberTierGrant(site.db, { member_id: zoe.id, new_tier_status: 'tier1' });
    insertMemberTierGrant(site.db, { member_id: dot.id, new_tier_status: 'tier2', reason_code: 'purchase.tier2' });
    insertMemberTierGrant(site.db, {
      member_id: eve.id, change_type: 'governance_set', new_tier_status: 'tier3', new_underlying_tier_status: 'tier1',
      reason_code: 'governance.tier3_set',
    });
    // Ben's standing outlasts anything this event can give; Cat's does not.
    const standing = { ben: `${dateOnly(Date.now() + 1200 * DAY_MS)}T00:00:00.000Z`, cat: `${dateOnly(Date.now() + 300 * DAY_MS)}T00:00:00.000Z` };
    insertActivePlayerGrant(site.db, { member_id: ben.id, new_active_player_expires_at: standing.ben });
    insertActivePlayerGrant(site.db, { member_id: cat.id, new_active_player_expires_at: standing.cat });

    const cup = holdEvent(site, {
      title: 'Harbour Cup', organizers: [olga], startsInDays: 20, competitorFeeCents: 2500, spectatorFeeCents: 500,
      takesSpectators: true,
      competitions: {
        pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' },
        golf: { name: 'Open Singles Footbag Golf', discipline_category: 'golf' },
      },
    });
    const { pairs, golf } = cup.competitions;
    // It runs two days, as its organizer says on its page.
    const early = await openDesk(site, olga, cup);
    const lastDay = dateOnly(Date.parse(`${cup.start}T00:00:00.000Z`) + DAY_MS);
    await early.browser.submit(theForm(await early.manage(), `${cup.path}/edit`), { end_date: lastDay });

    const enrolled: Record<string, string> = {};
    const today = () => dateOnly(Date.now());
    const enter = async (who: Person, choices: Parameters<typeof enterAndPay>[2]) => {
      await enterAndPay(await site.logIn(who), cup, choices);
      enrolled[who.name] = today();
      site.letPass(DAY_MS);
    };
    await enter(zoe, { as: 'competitor', enter: { golf: {} } });
    await enter(ben, { as: 'competitor', enter: { pairs: { partner: cat } } });
    await enter(cat, { as: 'competitor', enter: { pairs: {} } });
    await enter(amy, { as: 'competitor', enter: { golf: {} } });
    await enter(sue, { as: 'attendee_supporter' });
    await enter(dot, { as: 'competitor', enter: { golf: {} } });
    await enter(eve, { as: 'competitor', enter: { golf: {} } });
    checkoutOn(await register(await site.logIn(pat), cup, { as: 'competitor', enter: { golf: {} } }));
    const wills = await site.logIn(will);
    await enterAndPay(wills, cup, { as: 'competitor', enter: { golf: {} } });
    const withdrawal = `${cup.path}/withdraw`;
    const asked = await wills.submit(theForm(await wills.visit(cup.path), withdrawal));
    await wills.submit(theForm(asked, withdrawal));
    expect([registrationOf(site, cup, pat).status, registrationOf(site, cup, will).status]).toEqual(['pending', 'canceled']);

    // The list, by name and by the day each registered.
    const coming = [amy, ben, cat, dot, eve, sue, zoe];
    const desk = await openDesk(site, olga, cup);
    let list = await desk.participants();
    const confirmedOn = (page: Page) => tableRows(page, 'Participants').map((r) => r.Name).filter((n) => n !== pat.name);
    expect(confirmedOn(list), 'by name').toEqual(coming.map((p) => p.name));
    const byDay = await follow(desk.browser, list, `${cup.path}/participants?sort=date`);
    expect(confirmedOn(byDay), 'by the day they registered').toEqual([zoe, ben, cat, amy, sue, dot, eve].map((p) => p.name));
    // The count is of those coming; the one still to pay is counted apart.
    expect([...list.html.matchAll(/class="fw-600">(\d+)</g)].map((m) => m[1])).toEqual(['7', '1']);
    expect(list.html).not.toContain(will.name);

    let row = rowOf(list, zoe);
    expect(row.Email).toBe(zoe.email);
    expect(row.Location).toContain('Boulder');
    expect(row.Location).toContain('United States');
    expect(row.Member).toContain('Tier 1');
    expect(row.Payment).toBe('Paid');
    expect(row.Registration).toMatch(/^Competitor/);
    expect(row.Registration).toContain(String(Number(enrolled[zoe.name].slice(8))));
    expect(row.Competitions).toBe(golf.name);
    row = rowOf(list, ben);
    expect(row.Member).toContain('Tier 0');
    expect(row.Member).toContain('Active Player');
    expect(row.Competitions).toBe(`${pairs.name} with ${cat.name}`);
    expect(rowOf(list, cat).Competitions).toBe(`${pairs.name} with ${ben.name}`);
    expect(rowOf(list, amy).Member).not.toContain('Active Player');
    expect(rowOf(list, sue)).toMatchObject({ Registration: expect.stringMatching(/^Spectator/), Competitions: '', Payment: 'Paid' });
    expect(rowOf(list, pat).Payment, 'the one still to pay has not paid').not.toBe('Paid');
    const hidden = [ben, cat, amy, sue].map((p) => p.email);
    for (const address of hidden) expect(list.html).not.toContain(address);

    // The file is named for the event and the day it was made, well before the event.
    const file = await follow(desk.browser, list, `${cup.path}/participants.csv`);
    expect(today()).not.toBe(cup.start);
    const [, filename] = /filename="?([^";]+)"?/.exec(file.first.headers['content-disposition'] as string)!;
    expect(filename.toLowerCase()).toBe(`harbour_cup_participants_${today().replace(/-/g, '')}.csv`);
    for (const address of hidden) expect(file.html).not.toContain(address);
    const records = await desk.export();
    expect(records.map((r) => r.Name).sort()).toEqual(coming.map((p) => p.name));
    const record = (who: Person) => records.find((r) => r.Name === who.name)!;
    expect(record(zoe)).toMatchObject({
      Email: zoe.email, City: 'Boulder', Country: 'United States', Registered: enrolled[zoe.name],
      Tier: expect.stringContaining('Tier 1'), 'Active Player': 'No', Payment: 'Paid',
      'Registration Type': 'Competitor', Competitions: golf.name, Partners: '',
    });
    expect(record(ben)).toMatchObject({
      Email: '', City: 'Portland', Registered: enrolled[ben.name], Tier: expect.stringContaining('Tier 0'),
      'Active Player': 'Yes', Payment: 'Paid', Competitions: pairs.name, Partners: expect.stringContaining(cat.name),
    });
    expect(record(sue)).toMatchObject({ Email: '', 'Registration Type': 'Spectator', Competitions: '', Payment: 'Paid' });

    // On the first of its two days nobody can be marked yet; on the last they can.
    site.letPass(Date.parse(`${cup.start}T12:00:00.000Z`) - Date.now());
    const marking = `${cup.path}/attendance`;
    const canMark = (page: Page) => formsOn(page.html).some((f) => f.action === marking);
    list = await (await openDesk(site, olga, cup)).participants();
    expect(canMark(list), 'not on the first day').toBe(false);
    site.letPass(DAY_MS);
    const later = await openDesk(site, olga, cup);
    list = await later.participants();
    expect(canMark(list), 'on the last day').toBe(true);
    let form = formById(list, 'attendance-form');
    const ids = (people: Person[]) => people.map((p) => registrationOf(site, cup, p).id);
    expect(form.fields.filter((f) => f.name === 'registration').map((f) => f.value).sort(), 'only those coming can be marked')
      .toEqual(ids(coming).sort());

    // Six are marked together. Sue is not, and stays as she was. The standing is
    // for Tier 0 alone: Zoe, Dot and Eve hold the three tiers above it.
    const took = [amy, ben, cat, dot, eve, zoe];
    const grants = rowPin('active_player_grants', '1 = 1');
    const already = snapshotIds(site.db, grants);
    const tiers = () => coming.map((p) => site.db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?').get(p.id));
    const tiersBefore = tiers();
    const news = new Map(coming.map((p) => [p.id, site.watch(p)]));
    const log = watchLog(site, cup);
    form = tick(form, 'registration', ...ids(took));
    const now = new Date().toISOString();
    expect((await later.browser.submit(form)).status).toBe(200);
    list = await later.participants();
    const attendance = (who: Person) => rowOf(list, who)['Attendance and Actions'];
    for (const who of took) expect(attendance(who), who.name).toContain('Attended');
    const open = formById(list, 'attendance-form').fields.filter((f) => f.name === 'registration').map((f) => f.value);
    expect(open, 'only Sue is left to mark').toEqual(ids([sue]));

    // 730 days from the last day: neither from the first, nor from today's hour.
    const until = dateOnly(Date.parse(`${lastDay}T00:00:00.000Z`) + 730 * DAY_MS);
    const given = rowsAddedSince<{ member_id: string; old_active_player_expires_at: string | null; new_active_player_expires_at: string }>(
      site.db, grants, already,
    ).map((g) => [g.member_id, g.old_active_player_expires_at, g.new_active_player_expires_at.slice(0, 10)]);
    expect(given.sort()).toEqual([[amy.id, null, until], [cat.id, standing.cat, until]].sort());
    expect(tiers(), 'nobody changes tier').toEqual(tiersBefore);

    // One log row for each mark, with the standing before and after it.
    const rows = log();
    expect(rows).toHaveLength(6);
    const loggedFor = (who: Person) => {
      const found = rows.filter((r) => (JSON.parse(r.metadata_json) as { member_id: string }).member_id === who.id);
      expect(found, who.name).toHaveLength(1);
      expect(found[0]).toMatchObject({
        action_type: 'event.attendance_marked', actor_type: 'member', actor_member_id: olga.id, entity_id: cup.id, occurred_at: now,
      });
      const facts = JSON.parse(found[0].metadata_json) as Record<string, string | null>;
      expect(facts.reason_code).toBe('official_event_attendance');
      return [facts.old_expires_at?.slice(0, 10) ?? null, facts.new_expires_at?.slice(0, 10) ?? null];
    };
    expect(loggedFor(amy)).toEqual([null, until]);
    expect(loggedFor(cat)).toEqual([standing.cat.slice(0, 10), until]);
    expect(loggedFor(ben)).toEqual([standing.ben.slice(0, 10), standing.ben.slice(0, 10)]);
    for (const who of [zoe, dot, eve]) expect(loggedFor(who), who.name).toEqual([null, null]);

    // Those whose standing changed are told until when; nobody else is written to.
    for (const who of [amy, cat]) {
      const { mail } = news.get(who.id)!();
      expect(templatesOf(mail), who.name).toEqual(['event_attendance_active_player']);
      expect(mail[0].body_text).toContain(until);
      expect(mail[0].body_text).toContain(cup.title);
    }
    for (const who of [ben, zoe, dot, eve, sue]) expect(news.get(who.id)!().mail, who.name).toEqual([]);

    // And the list now says who holds the standing.
    expect(rowOf(list, amy).Member).toContain('Active Player');
    for (const who of [zoe, dot, eve]) expect(rowOf(list, who).Member, who.name).not.toContain('Active Player');
  });
});
