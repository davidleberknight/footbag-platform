/**
 * A member turns member search off. From then on nobody but an administrator
 * can find them by searching, on the search box or in any form that picks a
 * member, by the name they use now or by the one on their competition record.
 * Everything that does not search still knows them.
 */
import { describe, it, expect } from 'vitest';
import type { Page } from '../fixtures/formBrowser';
import { usePaymentSite } from '../fixtures/paymentJourney';
import { clear, follow, holdEvent, linksOn, partnerField, register, registrationOf, tick } from '../fixtures/eventJourney';
import { editProfile, offeredBy } from '../fixtures/profileJourney';
import {
  insertClub, insertFreestyleRecord, insertHistoricalPerson, insertMediaItem, insertMemberClubAffiliation,
  insertMemberTierGrant,
} from '../fixtures/factories';

const site = usePaymentSite('7783');

const NAME_NOW = 'Quilla Nowadays';
const OLD_NAME = 'Quilla Formerly';

/** The profiles and player pages a member search lists. */
const foundOn = (page: Page): string[] => {
  expect(page.status).toBe(200);
  return linksOn({ html: page.html.split('<div class="search-box-results">')[1]?.split('</section>')[0] ?? '' } as Page);
};

describe('a member turning member search off', () => {
  // Defect caught: someone who asked not to be found is still offered by one of
  // the site's searches or pickers, by their old name if not by their new one; or
  // is cut off from their club, their own page or an administrator's help; or
  // cannot be found again after turning it back on.
  it('is found by no search or picker under either name, and by all of them once it is back on', async () => {
    const recordId = insertHistoricalPerson(site.db, { person_id: 'person-quilla', person_name: OLD_NAME });
    // A record holding a world record has a page, so a search lists it.
    insertFreestyleRecord(site.db, { person_id: recordId, display_name: OLD_NAME });
    const quilla = await site.member('quilla_n', { real_name: NAME_NOW, display_name: NAME_NOW, historical_person_id: recordId, birth_date: '1975-05-05' });
    // A namesake with search on: every search here lists somebody.
    const namesake = await site.member('quilla_other', { real_name: 'Quilla Namesake', display_name: 'Quilla Namesake' });
    const organizer = await site.member('olga_organizer');
    const entrant = await site.member('eli_entrant');
    const administrator = await site.administrator('ada_admin');
    insertMemberTierGrant(site.db, { member_id: entrant.id, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });

    const clubId = insertClub(site.db, { name: 'Slipway Kickers', publiclyVisible: true });
    for (const who of [quilla, entrant]) insertMemberClubAffiliation(site.db, who.id, clubId);
    const { tag } = site.db.prepare('SELECT t.tag_normalized AS tag FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?')
      .get(clubId) as { tag: string };
    const photo = insertMediaItem(site.db, { uploader_member_id: entrant.id, tags: [`#by_${entrant.slug}`] });
    const cup = holdEvent(site, {
      title: 'Slipway Cup', organizers: [organizer], startsInDays: 40,
      competitions: { pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' } },
    });
    const paula = await site.member('paula_partnerless');
    await register(await site.logIn(paula), cup, { enter: { pairs: { partner: 'looking' } } });
    const paulasEntry = `${cup.path}/participants/${registrationOf(site, cup, paula).id}/edit`;

    const [owner, player, desk, admin] = [
      await site.logIn(quilla), await site.logIn(entrant), await site.logIn(organizer), await site.logIn(administrator),
    ];
    const partner = partnerField(cup.competitions.pairs);
    const searchBox = async (typed: string) =>
      foundOn(await player.visit(`/members/${entrant.slug}?q=${encodeURIComponent(typed)}`));

    // Each place a member or an organizer picks a member, and what it offers.
    const pickers: Record<string, (typed: string) => Promise<string[]>> = {
      'partner on the registration form': async (typed) =>
        offeredBy(player, await player.visit(`${cup.path}/register`), 'event-register-form', partner, typed),
      'entrant on the organizer\'s form': async (typed) =>
        offeredBy(desk, await desk.visit(`${cup.path}/participants/add`), 'participant-add-form', 'entrant', typed),
      'partner on the organizer\'s form for an entry': async (typed) =>
        offeredBy(desk, await desk.visit(paulasEntry), 'participant-edit-form', partner, typed),
      'new organizer on the manage page': async (typed) =>
        offeredBy(desk, await desk.visit(`${cup.path}/manage`), 'add-organizer-form', 'organizer', typed),
    };
    const credits = async (typed: string) => offeredBy(
      player, await player.visit(`/members/${entrant.slug}/media/${photo}/edit`), 'member-media-edit-form', 'player', typed,
    );

    const theirs = [`/members/${quilla.slug}`, `/history/${recordId}`];
    const theirTags = ['#player_quilla_n', '#player_quilla_formerly'];
    const everySearch = async () => {
      const finds: string[] = [];
      for (const typed of [NAME_NOW, OLD_NAME]) {
        if ((await searchBox(typed)).some((href) => theirs.includes(href))) finds.push(`member search for ${typed}`);
        if ((await credits(typed)).some((t) => theirTags.includes(t))) finds.push(`player credit for ${typed}`);
      }
      for (const [place, search] of Object.entries(pickers)) {
        if ((await search(NAME_NOW)).includes(quilla.id)) finds.push(place);
        // The form still finds somebody, so an empty answer is not a broken search.
        expect(await search(namesake.name), place).toContain(namesake.id);
      }
      expect(await searchBox(namesake.name)).toContain(`/members/${namesake.slug}`);
      expect(await credits(namesake.name)).toContain('#player_quilla_other');
      return finds;
    };
    const everywhere = [
      `member search for ${NAME_NOW}`, `player credit for ${NAME_NOW}`,
      `member search for ${OLD_NAME}`, `player credit for ${OLD_NAME}`, ...Object.keys(pickers),
    ];
    const news = site.watch(quilla);
    const logged = () => news().audit.map((r) => [r.action_type, r.actor_member_id]);

    expect(await everySearch()).toEqual(everywhere);

    await editProfile(owner, quilla, (form) => clear(form, 'searchable', '1'));
    expect(logged()).toEqual([['member.profile_updated', quilla.id]]);
    site.letPass(2 * 60_000);
    expect(await everySearch()).toEqual([]);
    // Her old name is no way round it: a picker still offering her for it fails here.
    for (const [place, search] of Object.entries(pickers)) {
      expect(await search(OLD_NAME), `${place}, by her old name`).not.toContain(quilla.id);
    }

    // A direct link, the club they share and an administrator's lookup still know them.
    const profile = await player.visit(`/members/${quilla.slug}`);
    expect([profile.status, profile.path, profile.html.includes(NAME_NOW)]).toEqual([200, `/members/${quilla.slug}`, true]);
    await follow(player, await player.visit(`/clubs/${tag.slice(1)}`), `/members/${quilla.slug}`);
    await follow(admin, await admin.visit(`/admin/members?q=${encodeURIComponent(NAME_NOW)}`), `/admin/members/${quilla.id}`);

    await editProfile(owner, quilla, (form) => tick(form, 'searchable', '1'));
    expect(logged()).toEqual([['member.profile_updated', quilla.id]]);
    site.letPass(2 * 60_000);
    expect(await everySearch()).toEqual(everywhere);
  });
});
