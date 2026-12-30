/**
 * An event's only organizer deletes their account while people are registered.
 * Followed from the deletion to the administrators' queue, to the member an
 * administrator puts in charge, and to that member running the event from their
 * own profile.
 */
import { describe, it, expect } from 'vitest';
import { theForm } from '../fixtures/formBrowser';
import { tableRows } from '../fixtures/paymentJourney';
import { rowPin, snapshotIds } from '../fixtures/rowPinning';
import {
  useEventSite, holdEvent, follow, held, linksOn, chooseMember, register, openDesk, registrationOf, watchLog, theLogRow,
} from '../fixtures/eventJourney';

const site = useEventSite('7768', { startDaysAgo: 60 });

describe('an event whose last organizer leaves', () => {
  // Defect caught: an event is left that nobody can run and no administrator is
  // told of; someone nobody can write to is put in charge of it; the queue goes
  // on asking after it is settled; the new organizer is one in name and cannot
  // open or change the event; or the people registered lose their places.
  it('goes to the administrators, who put a member in charge, who then runs it', async () => {
    const ingrid = await site.administrator('ingrid_assigns');
    const olga = await site.member('olga_leaves', { email_visibility: 'members' });
    const shy = await site.member('shy_hidden', { email_visibility: 'private' });
    const nina = await site.member('nina_takesover', { email_visibility: 'members' });
    const [kai, lou] = [await site.member('kai_registered'), await site.member('lou_registered')];
    const cup = holdEvent(site, {
      title: 'Windmill Open', organizers: [olga], startsInDays: 30,
      competitions: { singles: { name: 'Open Singles Footbag Net' } },
    });
    for (const who of [kai, lou]) await register(await site.logIn(who), cup, { enter: { singles: {} } });
    const places = () => [kai, lou].map((who) => registrationOf(site, cup, who));
    const kept = places();
    expect(kept.map((r) => r.status)).toEqual(['confirmed', 'confirmed']);
    const organizers = () => snapshotIds(site.db, rowPin('event_organizers', 'event_id = ?', [cup.id])).size;

    // Nina has no way in yet.
    const ninas = await site.logIn(nina);
    expect((await ninas.visit(`${cup.path}/manage`)).status).toBe(404);
    expect((await ninas.visit(`${cup.path}/participants`)).status).toBe(404);

    // While Olga runs it, the event asks nobody for an organizer.
    const browser = await site.logIn(ingrid);
    const assignment = `${cup.record}/organizers`;
    const needsOrganizer = async () => linksOn(await browser.visit('/admin/events/organizers')).includes(assignment);
    expect(await needsOrganizer()).toBe(false);
    const work = site.watchWork();

    // Olga deletes her account from her own profile, and is gone.
    const olgas = await site.logIn(olga);
    const leaving = `/members/${olga.slug}/delete`;
    const goodbye = theForm(await follow(olgas, await site.profile(olgas, olga), leaving), leaving);
    expect((await olgas.submit(goodbye)).status).toBe(200);
    expect(olgas.hasSession()).toBe(false);
    await site.tryToLogIn(olgas, olga);
    expect(olgas.hasSession()).toBe(false);

    // The administrators have one item for it, which leads to the assignment.
    const raised = work();
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ task_type: 'needs_organizer', entity_type: 'event', entity_id: cup.id, status: 'open' });
    expect(await needsOrganizer()).toBe(true);
    const inQueue = async () => linksOn(await browser.visit('/admin/work-queue?kind=housekeeping'))
      .some((href) => href.startsWith(`/admin/work-queue/${raised[0].id}`));
    expect(await inQueue()).toBe(true);
    const item = await browser.visit(`/admin/work-queue/${raised[0].id}`);
    expect(item.status).toBe(200);
    const page = await follow(browser, await follow(browser, item, '/admin/events/organizers'), assignment);

    // The form starts with why it is needed. Shy cannot be reached by members,
    // so is refused, and the form comes back for somebody else.
    const log = watchLog(site, cup);
    const assign = `${assignment}/assign`;
    const start = theForm(page, assign);
    const [startingReason] = held(start, 'reason');
    expect(startingReason).toBeTruthy();
    const shysNews = site.watch(shy);
    const refused = await browser.submit(await chooseMember(browser, start, 'organizer', shy));
    expect(refused.status).toBe(422);
    expect(refused.html).toContain(shy.name);
    expect([organizers(), log(), shysNews().mail]).toEqual([1, [], []]);
    expect([site.workItem(raised[0].id).status, await needsOrganizer()]).toEqual(['open', true]);

    // Nina is chosen on that same form, with the administrator's own reason.
    const reason = 'Nina ran it with Olga last year and has offered.';
    const again = await chooseMember(browser, theForm(refused, assign), 'organizer', nina);
    const at = new Date().toISOString();
    expect((await browser.submit(again, { reason })).status).toBe(200);
    const row = theLogRow(log(), 'event.organizer_assigned');
    expect(row).toMatchObject({ actor_type: 'admin', actor_member_id: ingrid.id, reason_text: reason, occurred_at: at });
    expect(row.facts).toMatchObject({ organizer_member_id: nina.id });
    expect(site.workItem(raised[0].id)).toMatchObject({ status: 'resolved', resolved_by_member_id: ingrid.id });
    expect([await needsOrganizer(), await inQueue()]).toEqual([false, false]);

    // From her own profile Nina opens the list and corrects the event.
    const desk = await openDesk(site, nina, cup);
    const listed = tableRows(await desk.participants(), 'Participants');
    expect(listed.map((r) => r.Name).sort()).toEqual([kai.name, lou.name]);
    // The event is free, so the list says nothing of payment.
    for (const row of listed) {
      expect(Object.keys(row)).toContain('Registration');
      expect(Object.keys(row)).not.toContain('Payment');
    }
    const edit = theForm(await desk.manage(), `${cup.path}/edit`);
    expect((await desk.browser.submit(edit, { city: 'Harwich', description: 'New hall, same welcome.' })).status).toBe(200);
    const shown = (await (await site.logIn(kai)).visit(cup.path)).html;
    for (const fact of ['Harwich', 'New hall, same welcome.']) expect(shown).toContain(fact);
    expect(theLogRow(log(), 'event.details_edited')).toMatchObject({ actor_type: 'member', actor_member_id: nina.id });

    expect(places(), 'nobody lost their place').toEqual(kept);
  });
});
