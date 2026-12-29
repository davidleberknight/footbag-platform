/**
 * Two members turn up everywhere the site lists people: on a club's roster, in
 * an event's entries, export and results, beside photos, in member search and in
 * the forms that pick a member. One shows their contact details and gender to
 * other members, the other shows nothing. Each page is read by a visitor, a
 * member, the event's organizer and an administrator, and searched for the
 * private values themselves, so no page can leak one under another label.
 */
import { describe, it, expect } from 'vitest';
import { Browser, type Page } from '../fixtures/formBrowser';
import type { Person } from '../fixtures/paymentJourney';
import { DAY_MS } from '../fixtures/clock';
import {
  follow, holdEvent, linksOn, openDesk, partnerField, register, registrationOf, useEventSite,
} from '../fixtures/eventJourney';
import { offeredBy } from '../fixtures/profileJourney';
import { canariesFor } from '../fixtures/crawl/canaries';
import { canariesShown, privacyLeakFindings, type Viewer } from '../fixtures/crawl/oracles';
import {
  insertClub, insertMediaItem, insertMemberClubAffiliation, insertMemberTierGrant, seedPrivateFieldCanaries,
} from '../fixtures/factories';

const site = useEventSite('7786', { startDaysAgo: 60 });

const CONTACT = ['login email', 'phone', 'WhatsApp'];

describe('private details where a member is listed', () => {
  // Defect caught: a member who keeps their email, phone, WhatsApp, gender or
  // birth date to themselves finds one on a roster, an entry list, a download, a
  // photo or a search; or one who shows them to members finds them shown to
  // everyone, or in a search result, where nobody's belong.
  it('reach only the people each member shows them to', async () => {
    const seed = seedPrivateFieldCanaries(site.db, 'pd');
    const canaries = canariesFor(seed);
    const { hidden, shown } = seed;
    const setGender = site.db.prepare('UPDATE members SET gender = ?, show_gender = ? WHERE id = ?');
    setGender.run('female', 0, hidden.id);
    setGender.run('male', 1, shown.id);
    const person = (s: typeof shown, name: string): Person => ({ id: s.id, slug: s.slug, name, email: s.loginEmail, password: '' });
    const [hal, shay] = [person(hidden, 'Hidden Canary'), person(shown, 'Shown Canary')];
    const names = [hal.name, shay.name];

    const reader = await site.member('rolf_reader');
    const organizer = await site.member('olga_organizer');
    const administrator = await site.administrator('ada_admin');
    insertMemberTierGrant(site.db, { member_id: reader.id, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
    const as = {
      visitor: { browser: new Browser(site.app), viewer: { authenticated: false, onboarded: false } },
      member: { browser: await site.logIn(reader), viewer: { memberId: reader.id, authenticated: true, onboarded: true } },
      organizer: { browser: await site.logIn(organizer), viewer: { memberId: organizer.id, authenticated: true, onboarded: true } },
      administrator: { browser: await site.logIn(administrator), viewer: { memberId: administrator.id, isAdmin: true, authenticated: true, onboarded: true } },
    } satisfies Record<string, { browser: Browser; viewer: Viewer }>;
    type Reader = keyof typeof as;

    // Where they are listed.
    const clubId = insertClub(site.db, { name: 'Canary Wharf Kickers', publiclyVisible: true });
    for (const who of [hal, shay]) insertMemberClubAffiliation(site.db, who.id, clubId);
    const { tag } = site.db.prepare('SELECT t.tag_normalized AS tag FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?')
      .get(clubId) as { tag: string };
    const club = `/clubs/${tag.slice(1)}`;
    const cup = holdEvent(site, {
      title: 'Canary Cup', organizers: [organizer], startsInDays: 10, closesInDays: 8,
      competitions: { pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' } },
    });
    for (const [who, partner] of [[hal, shay], [shay, hal]]) {
      const entered = await register(new Browser(site.app).signedInAs(who), cup, { enter: { pairs: { partner } } });
      expect([entered.status, registrationOf(site, cup, who).status], who.slug).toEqual([200, 'confirmed']);
    }
    // Each uploads one photo and is credited as the player in the other's.
    const [halsPhoto, shaysPhoto] = [[hal, shay], [shay, hal]].map(([uploader, player]) => `/media/item/${insertMediaItem(site.db, {
      uploader_member_id: uploader.id, tags: [`#by_${uploader.slug}`, `#player_${player.slug}`],
    })}`);

    /** Read a page as somebody: what it shows is only what that person may see, and it names these people. */
    const read = async (who: Reader, path: string, named: string[]): Promise<Page> => {
      const page = await as[who].browser.visit(path);
      expect([page.status, page.path], `${who} opens ${path}`).toEqual([200, path.split('?')[0]]);
      check(who, path, page.html, named);
      return page;
    };
    const check = (who: Reader, where: string, html: string, named: string[]) => {
      expect(privacyLeakFindings(html, as[who].viewer, canaries), `${where} as ${who}`).toEqual([]);
      expect(names.filter((n) => html.includes(n)), `${where} as ${who} names`).toEqual(named);
      // The word a listing would show for the gender kept private.
      expect(html, `${where} as ${who}`).not.toMatch(/>\s*Female\s*</);
    };
    const fieldsShown = (html: string) => canariesShown(html, canaries).map((c) => c.field);
    const contactShown = (html: string) => fieldsShown(html).filter((f) => CONTACT.some((c) => f.startsWith(c)));

    // A visitor is told of neither on the pages for members, and is sent to log in for a search.
    await read('visitor', club, []);
    await read('visitor', cup.path, []);
    for (const path of [`${cup.path}/participants`, `${cup.path}/participants.csv`, `/members/${reader.slug}?q=Canary`]) {
      expect((await as.visitor.browser.visit(path)).path, path).toBe('/login');
    }

    for (const who of ['member', 'organizer', 'administrator'] as const) {
      const roster = await read(who, club, names);
      expect(roster.html, 'the gender one of them shows').toMatch(/>\s*Male\s*</);
      await read(who, cup.path, names);
    }

    // Photos are public: a visitor reads both names and no way to reach either.
    for (const who of ['visitor', 'member', 'administrator'] as const) {
      for (const [photo, uploader] of [[halsPhoto, hal], [shaysPhoto, shay]] as const) {
        const page = await read(who, photo, names);
        expect(contactShown(page.html), photo).toEqual([]);
        const gallery = linksOn(page).find((href) => href.includes(`by_${uploader.slug}`));
        expect(gallery, `${photo} links the uploader's gallery`).toBeDefined();
        const shelf = await as[who].browser.visit(gallery!);
        expect(shelf.status, gallery).toBe(200);
        expect(shelf.html, gallery).toContain(uploader.name);
        expect(privacyLeakFindings(shelf.html, as[who].viewer, canaries), gallery).toEqual([]);
      }
    }

    // Search, and the forms that pick a member, name both and carry nobody's contact details.
    const search = await read('member', `/members/${reader.slug}?q=Canary`, names);
    expect(contactShown(search.html)).toEqual([]);
    expect(search.html).toMatch(/>\s*Male\s*</);
    const pickers = [
      ['member', `${cup.path}/register`, 'event-register-form', partnerField(cup.competitions.pairs)],
      ['organizer', `${cup.path}/participants/add`, 'participant-add-form', 'entrant'],
      ['organizer', `${cup.path}/manage`, 'add-organizer-form', 'organizer'],
    ] as const;
    for (const [who, path, formId, field] of pickers) {
      const { browser } = as[who];
      const drawn: string[] = [];
      const listening = {
        visit: (p: string) => browser.visit(p),
        submit: async (...args: Parameters<Browser['submit']>) => {
          const page = await browser.submit(...args);
          drawn.push(page.html);
          return page;
        },
      } as Browser;
      const offered = await offeredBy(listening, await browser.visit(path), formId, field, 'Canary');
      expect([...offered].sort(), path).toEqual([hal.id, shay.id].sort());
      check(who, `${path} searched`, drawn.at(-1)!, names);
      expect(contactShown(drawn.at(-1)!), `${path} searched`).toEqual([]);
    }

    // The organizer's list and download carry the one email its member shows.
    const desk = await openDesk(site, organizer, cup);
    const list = await desk.participants();
    check('organizer', 'the participant list', list.html, names);
    expect(contactShown(list.html)).toEqual(['login email (opted in)']);
    const file = await follow(as.organizer.browser, list, `${cup.path}/participants.csv`);
    check('organizer', 'the participant download', file.html, names);
    expect((await desk.export()).map((r) => [r.Name, r.Email]).sort()).toEqual([[hal.name, ''], [shay.name, shown.loginEmail]]);

    // An administrator finds both, and reads on their records what others may not.
    await read('administrator', '/admin/members?q=Canary', names);
    const record = await as.administrator.browser.visit(`/admin/members/${hidden.id}`);
    expect(contactShown(record.html)).toEqual(['login email (not opted in)', 'phone (not opted in)', 'WhatsApp (not opted in)']);

    // Once the results are up they are public, names and all, and nothing else is.
    site.letPass(11 * DAY_MS);
    const later = await openDesk(site, organizer, cup);
    await later.publishResults([`${cup.competitions.pairs.name},1,${hal.name},${shay.name},`]);
    const results = await read('visitor', cup.path, names);
    expect(contactShown(results.html)).toEqual([]);
  });
});
