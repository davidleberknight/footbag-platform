/**
 * When a person's profile exists and what of it others read. Somebody still
 * signing up has none, however well known they are; a member's shows their
 * galleries, and their contact details only to other members and only while the
 * member shows them.
 */
import { describe, it, expect } from 'vitest';
import { Browser, theForm, type Page } from '../fixtures/formBrowser';
import { usePaymentSite, type Person } from '../fixtures/paymentJourney';
import { clear, linksOn, tick } from '../fixtures/eventJourney';
import { editProfile } from '../fixtures/profileJourney';
import { attachMediaTag, insertFreeformTag, insertGalleryCriterionTag, insertMediaItem, insertMemberGallery } from '../fixtures/factories';

const site = usePaymentSite('7784');

const WIZARD = '/register/wizard';

describe('an honoree still signing up', () => {
  // Defect caught: a famous name's half-finished account is shown to the world
  // before its owner has joined, or never opens once they have.
  it('has no profile for anyone until they finish, and then a visitor can open it', async () => {
    const hope = await site.member('hope_honoree', { is_hof: 1, hof_inducted_year: 2001, birth_date: '1970-05-04', onboarding: 'none' });
    const finished = await site.member('already_famous', { is_hof: 1, hof_inducted_year: 2002 });
    const viewers = {
      visitor: new Browser(site.app),
      member: await site.logIn(await site.member('plain_member')),
      administrator: new Browser(site.app).signedInAs(await site.administrator('ada_admin'), 'admin'),
    };
    const profileAs = async (browser: Browser, who: Person) => {
      const page = await browser.visit(`/members/${who.slug}`);
      return { opens: page.status === 200 && page.path === `/members/${who.slug}`, names: page.html.includes(who.name) };
    };

    for (const [viewer, browser] of Object.entries(viewers)) {
      expect(await profileAs(browser, finished), `${viewer}, a finished honoree`).toEqual({ opens: true, names: true });
      expect(await profileAs(browser, hope), `${viewer}, one still signing up`).toEqual({ opens: false, names: false });
    }

    const own = new Browser(site.app);
    const details = await site.tryToLogIn(own, hope);
    expect(details.path).toBe(`${WIZARD}/personal_details`);
    const claim = await own.submit(theForm(details, `${WIZARD}/personal_details/submit`));
    expect([claim.status, claim.path]).toEqual([200, `${WIZARD}/legacy_claim`]);
    const club = await own.submit(theForm(claim, `${WIZARD}/legacy_claim/continue-without-linking`), { no_link_answer: 'never_had_one' });
    expect([club.status, club.path]).toEqual([200, `${WIZARD}/club_affiliations`]);
    expect(await profileAs(viewers.visitor, hope), 'with one step left').toEqual({ opens: false, names: false });
    const done = await own.submit(theForm(club, `${WIZARD}/club_affiliations/none`));
    expect([done.status, done.path]).toEqual([200, `${WIZARD}/complete`]);

    for (const [viewer, browser] of Object.entries(viewers)) {
      expect(await profileAs(browser, hope), `${viewer}, once finished`).toEqual({ opens: true, names: true });
    }
  });
});

describe('a member\'s contact details and galleries', () => {
  // Defect caught: a member's email, phone or WhatsApp is shown without their
  // asking, to people who are not members, or still after they hide it again; an
  // administrator who has to reach them cannot; or a gallery loses its cover.
  it('shows the details to members only while the member shows them, and the gallery with its cover', async () => {
    const PHONE = '+358 40 555 0177';
    const WHATSAPP = '+358 40 555 0188';
    // An honoree, so a visitor really reads this profile.
    const vesa = await site.member('vesa_visible', {
      is_hof: 1, hof_inducted_year: 1998, birth_date: '1971-02-03', phone: PHONE, whatsapp: WHATSAPP,
      login_email: 'vesa-contact@example.com',
    });
    const administrator = await site.administrator('arne_admin');
    const owner = await site.logIn(vesa);
    const reader = await site.logIn(await site.member('riikka_reader'));
    const visitor = new Browser(site.app);
    const admin = await site.logIn(administrator);
    const profile = `/members/${vesa.slug}`;
    const details = { email: vesa.email, phone: PHONE, whatsapp: WHATSAPP };
    const shownOn = async (browser: Browser, path: string) => {
      const page = await browser.visit(path);
      expect([page.status, page.path]).toEqual([200, path]);
      expect(page.html, path).toContain(vesa.name);
      return Object.entries(details).filter(([, value]) => page.html.includes(value)).map(([kind]) => kind);
    };
    const news = site.watch(vesa);
    const logged = () => news().audit.map((r) => [r.action_type, r.actor_member_id]);
    const all = Object.keys(details);
    const record = `/admin/members/${vesa.id}`;

    expect(await shownOn(reader, profile), 'before anything is shown').toEqual([]);
    expect(await shownOn(visitor, profile)).toEqual([]);
    expect(await shownOn(admin, record)).toEqual(all);

    await editProfile(
      owner, vesa, (form) => tick(tick(form, 'phoneVisible', '1'), 'whatsappVisible', '1'), { emailVisibility: 'members' },
    );
    expect(logged()).toEqual([['member.profile_updated', vesa.id]]);
    expect(await shownOn(reader, profile), 'once shown').toEqual(all);
    expect(await shownOn(visitor, profile), 'a visitor').toEqual([]);

    await editProfile(
      owner, vesa, (form) => clear(clear(form, 'phoneVisible', '1'), 'whatsappVisible', '1'), { emailVisibility: 'private' },
    );
    expect(logged()).toEqual([['member.profile_updated', vesa.id]]);
    expect(await shownOn(reader, profile), 'once hidden again').toEqual([]);
    expect(await shownOn(admin, record), 'an administrator still').toEqual(all);

    // The gallery the member made, with the photo they chose to head it.
    const tag = insertFreeformTag(site.db, { tag_normalized: '#vesa_harbour', tag_display: '#vesa_harbour' });
    const mine = `#by_${vesa.slug}`;
    const photos = [
      { cover: true, key: 'vesa/cover-thumb.jpg' }, { cover: false, key: 'vesa/other-thumb.jpg' },
    ].map(({ cover, key }) => {
      const id = insertMediaItem(site.db, { uploader_member_id: vesa.id, tags: [mine], s3_key_thumb: key });
      attachMediaTag(site.db, id, tag);
      return { cover, id, key };
    });
    const cover = photos.find((p) => p.cover)!;
    const gallery = insertMemberGallery(site.db, {
      owner_member_id: vesa.id, name: 'Harbour Evenings', cover_media_id: cover.id, created_by: vesa.id,
    });
    insertGalleryCriterionTag(site.db, gallery, tag);
    const page: Page = await reader.visit(profile);
    const cards = page.html.split('<div class="card">').slice(1).filter((c) => c.includes('Harbour Evenings'));
    expect(cards, 'one card for the gallery').toHaveLength(1);
    const card = cards[0].split('</div>')[0];
    expect(linksOn({ html: card } as Page)).toContain(`/media/${gallery}`);
    expect(/<img\b[^>]*\bsrc="([^"]*)"/.exec(card)?.[1]).toContain(cover.key);
  });
});
