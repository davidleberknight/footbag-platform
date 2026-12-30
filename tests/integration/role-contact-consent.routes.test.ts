/**
 * Club leaders and event organizers can be reached.
 *
 * The contract: a member whose contact email is hidden takes a co-leader or
 * organizer role only by agreeing, on the form, to show it to signed-in
 * members; agreeing turns their own setting on, recorded as an edit of their
 * profile, together with the role or not at all. Nobody is given either role by
 * someone else while their email is hidden. The setting stays locked on while
 * they lead a club or organize an event that is not over. An event page shows
 * members each organizer's email by role until the event is over, and by the
 * organizer's own setting after, and their WhatsApp only where they chose to
 * show it. A visitor, or a registrant still signing up, sees neither.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { flashCookieOf } from '../fixtures/flashCookie';
import { isoDaysFromNow } from '../fixtures/clock';
import {
  completeOnboarding,
  createMemberAtTier,
  createTestSessionJwt,
  insertClub,
  insertClubBootstrapLeader,
  insertClubLeader,
  insertEvent,
  insertEventOrganizer,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertMember,
  insertMemberClubAffiliation,
  insertMemberTierGrant,
  insertOnboardingTask,
  insertTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4979');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
let adminId: string;

beforeAll(async () => {
  db = createTestDb(dbPath);
  adminId = insertMember(db, { id: 'rcc-admin', slug: 'rcc_admin', login_email: 'rcc-admin@example.com', is_admin: 1 });
  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

const YEAR = String(new Date().getUTCFullYear() + 2);
const EMAIL_BOX = /<input type="checkbox"[^>]*name="show_email"[^>]*>/;
const WHATSAPP_BOX = /<input type="checkbox"[^>]*name="show_whatsapp"[^>]*>/;
const NUMBER = '+1 555 010 0199';

let seq = 0;

interface Seeded { id: string; slug: string; name: string; email: string }

/** An onboarded Tier 2 member; the contact email is hidden, as a new account's is. */
function member(o: { shown?: boolean; whatsapp?: string; whatsappShown?: boolean } = {}): Seeded {
  seq += 1;
  const id = `rcc-m${seq}`;
  const seeded = { id, slug: `rcc_m${seq}`, name: `Reach Able${seq}`, email: `${id}@example.com` };
  createMemberAtTier(db, {
    id, slug: seeded.slug, tier: 'tier2',
    memberOverrides: {
      display_name: seeded.name, login_email: seeded.email, birth_date: '1980-02-03',
      email_visibility: o.shown ? 'members' : 'private',
      whatsapp: o.whatsapp ?? null, whatsapp_visible: o.whatsappShown ? 1 : 0,
    },
  });
  completeOnboarding(db, id);
  return seeded;
}

function club(o: { status?: 'active' | 'inactive' } = {}): { id: string; key: string } {
  seq += 1;
  const tag = insertTag(db, { standard_type: 'club', tag_normalized: `#club_reach_${seq}` });
  return { id: insertClub(db, { name: `Reach Club ${seq}`, hashtag_tag_id: tag, status: o.status ?? 'active' }), key: `club_reach_${seq}` };
}

function event(status: 'draft' | 'reg_open' | 'closed' | 'completed' | 'canceled', organizers: string[]): { id: string; key: string } {
  const start = isoDaysFromNow(status === 'completed' ? -30 : 30).slice(0, 10);
  const id = insertEvent(db, { title: `Reach Event ${(seq += 1)}`, status, start_date: start, end_date: start });
  for (const m of organizers) insertEventOrganizer(db, id, m);
  const tag = (db.prepare('SELECT t.tag_normalized AS tag FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { tag: string }).tag;
  return { id, key: tag.slice(1) };
}

const cookieFor = (memberId: string, role?: 'admin') =>
  `__Host-footbag_session=${createTestSessionJwt(role ? { memberId, role } : { memberId })}`;

function get(memberId: string | null, path: string, role?: 'admin') {
  const r = request(createApp()).get(path);
  return memberId ? r.set('Cookie', cookieFor(memberId, role)) : r;
}

function post(memberId: string, path: string, body: Record<string, string | string[]> = {}, role?: 'admin') {
  return request(createApp()).post(path).set('Cookie', cookieFor(memberId, role)).type('form').send(body);
}

function landedOn(memberId: string, res: { headers: Record<string, string> }) {
  return request(createApp()).get(res.headers.location)
    .set('Cookie', [cookieFor(memberId), flashCookieOf(res as never)].filter(Boolean).join('; '));
}

/** What the two boxes send when ticked: the hidden 0, then the box's own 1. */
const TICKED = { show_email: ['0', '1'] };
const UNTICKED = { show_email: '0' };

function settings(memberId: string) {
  return db.prepare('SELECT email_visibility AS email, whatsapp_visible AS whatsapp FROM members WHERE id = ?')
    .get(memberId) as { email: string; whatsapp: number };
}

/** The fields each recorded edit of the member's own profile names. */
function recordedEdits(memberId: string): string[][] {
  return (db.prepare(
    "SELECT metadata_json AS m FROM audit_entries WHERE action_type = 'member.profile_updated' AND actor_member_id = ? AND entity_id = ?",
  ).all(memberId, memberId) as Array<{ m: string }>).map((r) => (JSON.parse(r.m) as { fields: string[] }).fields);
}

const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
const seats = (memberId: string) => count('SELECT COUNT(*) AS n FROM club_leaders WHERE member_id = ?', memberId);
const organizing = (memberId: string) => count('SELECT COUNT(*) AS n FROM event_organizers WHERE member_id = ?', memberId);
const clubsOf = (memberId: string) => count('SELECT COUNT(*) AS n FROM member_club_affiliations WHERE member_id = ? AND is_current = 1', memberId);

/** The message drawn under the box, tied to the box by its id. */
function boxRefused(html: string): boolean {
  return /name="show_email"[\s\S]{0,400}?class="form-field-error"/.test(html);
}
const isTicked = (html: string, box: RegExp) => /\schecked/.test(html.match(box)?.[0] ?? '');

function clubForm(over: Record<string, string | string[]> = {}): Record<string, string | string[]> {
  seq += 1;
  return {
    // A city of its own, so no form stops to ask about the club another case made there.
    name: `Reachable Footbag ${seq}`, description: '', city: `Denver ${seq}`, region: 'Colorado', country: 'United States',
    slug: `denver_reach_${seq}`, ...over,
  };
}

function eventForm(over: Record<string, string | string[]> = {}): Record<string, string | string[]> {
  seq += 1;
  return {
    title: `Reachable Open ${seq}`, description: '', start_date: `${YEAR}-06-12`, end_date: `${YEAR}-06-14`,
    city: 'Eugene', region: 'Oregon', country: 'United States', registration_deadline: '', slug: `reachable_${seq}`,
    competitor_fee: '', spectator_fee: '', ...over,
  };
}

// The forms that create something the member then runs, and where each form's
// way out leads.
const ownProfile = (m: Seeded) => `/members/${m.slug}`;
const CREATES = [
  { what: 'club', path: '/clubs/create', form: clubForm, held: seats, wayOut: () => '/clubs', why: 'createClub' },
  { what: 'free event', path: '/events/create/free', form: eventForm, held: organizing, wayOut: ownProfile, why: 'createEvent' },
  { what: 'sanctioned event', path: '/events/create/sanctioned', form: eventForm, held: organizing, wayOut: ownProfile, why: 'createEvent' },
] as const;

describe('creating a club or an event', () => {
  // Defect caught: someone runs a club or an event and is never told or asked
  // that their address now shows, or cannot be reached because it does not; or
  // someone who would rather not agree is sent to a dead page by Cancel; or the
  // refusal names a button this form does not have.
  it.each(CREATES)('a $what is not created until a member with a hidden email agrees to show it', async ({ path, form, held, wayOut, why }) => {
    const m = member();
    const cancel = `<a href="${wayOut(m)}" class="btn btn-outline">`;
    const first = await get(m.id, path);
    expect(first.text).toContain(cancel);
    expect(first.text).toMatch(EMAIL_BOX);
    expect(isTicked(first.text, EMAIL_BOX)).toBe(false);
    expect(first.text).not.toMatch(WHATSAPP_BOX);

    const typed = form();
    const refused = await post(m.id, path, { ...typed, ...UNTICKED });
    expect(refused.status).toBe(422);
    expect(boxRefused(refused.text)).toBe(true);
    expect(refused.text).toContain((await import('../../src/services/memberService')).CONTACT_CONSENT_REFUSAL[why]);
    expect(refused.text).toContain(String(typed.slug));
    expect(refused.text).toContain(cancel);
    // A crafted post leaving the field out altogether fares no better.
    expect((await post(m.id, path, typed)).status).toBe(422);
    expect(held(m.id)).toBe(0);
    expect(settings(m.id).email).toBe('private');
    expect(recordedEdits(m.id)).toEqual([]);

    const made = await post(m.id, path, { ...typed, ...TICKED });
    expect(made.status).toBe(303);
    expect(held(m.id)).toBe(1);
    expect(settings(m.id)).toEqual({ email: 'members', whatsapp: 0 });
    expect(recordedEdits(m.id)).toEqual([['emailVisibility']]);
  });

  // Defect caught: a double-click is told off for the box it just ticked, or
  // records the change twice.
  it.each(CREATES)('the same $what form sent twice ends as the first did, and records the change once', async ({ path, form, held }) => {
    const m = member();
    const body = { ...form(), ...TICKED };
    const first = await post(m.id, path, body);
    const again = await post(m.id, path, body);
    expect([first.status, again.status]).toEqual([303, 303]);
    expect(again.headers.location).toBe(first.headers.location);
    expect(held(m.id)).toBe(1);
    expect(recordedEdits(m.id)).toEqual([['emailVisibility']]);
  });

  // Defect caught: a member already reachable is asked again, or a posted tick
  // rewrites a setting the page never offered.
  it.each(CREATES)('a member whose email shows is not asked for a $what, and nothing of theirs changes', async ({ path, form, held }) => {
    const m = member({ shown: true, whatsapp: NUMBER });
    const page = await get(m.id, path);
    expect(page.status).toBe(200);
    expect(page.text).not.toMatch(EMAIL_BOX);
    expect(page.text).not.toMatch(WHATSAPP_BOX);
    expect((await post(m.id, path, { ...form(), show_whatsapp: ['0', '1'] })).status).toBe(303);
    expect(held(m.id)).toBe(1);
    expect(settings(m.id)).toEqual({ email: 'members', whatsapp: 0 });
    expect(recordedEdits(m.id)).toEqual([]);
  });

  // Defect caught: a refusal about another field forgets the agreement, or
  // turns the setting on for a role the member never got.
  it.each(CREATES)('keeps both ticks when another part of the $what form is refused, and shows nothing yet', async ({ path, form, held }) => {
    const m = member({ whatsapp: NUMBER });
    const refused = await post(m.id, path, { ...form({ city: '' }), ...TICKED, show_whatsapp: ['0', '1'] });
    expect(refused.status).toBe(422);
    expect(isTicked(refused.text, EMAIL_BOX)).toBe(true);
    expect(isTicked(refused.text, WHATSAPP_BOX)).toBe(true);
    expect(boxRefused(refused.text)).toBe(false);
    expect(held(m.id)).toBe(0);
    expect(settings(m.id)).toEqual({ email: 'private', whatsapp: 0 });
  });

  // Defect caught: a personal phone number is shown because the email had to
  // be, or the member who offered it is not listened to.
  it('shows the WhatsApp number only when that box is ticked too', async () => {
    const offered = member({ whatsapp: NUMBER });
    expect((await get(offered.id, '/clubs/create')).text).toMatch(WHATSAPP_BOX);
    await post(offered.id, '/clubs/create', { ...clubForm(), ...TICKED, show_whatsapp: ['0', '1'] });
    expect(settings(offered.id)).toEqual({ email: 'members', whatsapp: 1 });
    expect(recordedEdits(offered.id)).toEqual([['emailVisibility', 'whatsappVisible']]);

    const kept = member({ whatsapp: NUMBER });
    await post(kept.id, '/clubs/create', { ...clubForm(), ...TICKED, show_whatsapp: '0' });
    expect(settings(kept.id)).toEqual({ email: 'members', whatsapp: 0 });
  });
});

describe('volunteering to co-lead a club', () => {
  // Defect caught: the volunteer leads with a hidden address; or the refusal
  // leaves them joined to a club they were refused; or it says no without
  // showing the box to tick.
  it('is refused on the club page until the box there is ticked, joining nobody meanwhile', async () => {
    const m = member();
    const c = club({ status: 'inactive' });
    // A club with nobody running it, which volunteering would revive.
    const page = await get(m.id, `/clubs/${c.key}`);
    expect(page.text).toMatch(EMAIL_BOX);

    const refused = await post(m.id, `/clubs/${c.key}/volunteer`, UNTICKED);
    expect(refused.status).toBe(422);
    expect(refused.text).toContain(`action="/clubs/${c.key}/volunteer"`);
    expect(boxRefused(refused.text)).toBe(true);
    expect({ seats: seats(m.id), clubs: clubsOf(m.id), email: settings(m.id).email })
      .toEqual({ seats: 0, clubs: 0, email: 'private' });
    expect(count("SELECT COUNT(*) AS n FROM clubs WHERE id = ? AND status = 'inactive'", c.id)).toBe(1);

    const accepted = await post(m.id, `/clubs/${c.key}/volunteer`, TICKED);
    expect(accepted.status).toBe(303);
    expect({ seats: seats(m.id), clubs: clubsOf(m.id), email: settings(m.id).email })
      .toEqual({ seats: 1, clubs: 1, email: 'members' });
    expect(recordedEdits(m.id)).toEqual([['emailVisibility']]);
  });

  // Defect caught: agreeing shows the address of someone the club then had no
  // room for.
  it('shows nothing when the club turns out to be full', async () => {
    const m = member();
    const c = club();
    for (let i = 0; i < 5; i += 1) insertClubLeader(db, { club_id: c.id, member_id: member({ shown: true }).id });
    expect((await post(m.id, `/clubs/${c.key}/volunteer`, TICKED)).status).toBe(303);
    expect(seats(m.id)).toBe(0);
    expect(settings(m.id).email).toBe('private');
  });

  it('asks nothing of a member whose email shows', async () => {
    const m = member({ shown: true });
    const c = club();
    insertClubLeader(db, { club_id: c.id, member_id: member({ shown: true }).id });
    const page = await get(m.id, `/clubs/${c.key}`);
    expect(page.text).toContain(`action="/clubs/${c.key}/volunteer"`);
    expect(page.text).not.toMatch(EMAIL_BOX);
    expect((await post(m.id, `/clubs/${c.key}/volunteer`)).status).toBe(303);
    expect(seats(m.id)).toBe(1);
    expect(recordedEdits(m.id)).toEqual([]);
  });
});

describe('the sign-up card asking whether they led an old club', () => {
  const STEP = '/register/wizard/club_affiliations';

  /** A registrant on the club step with one old club to answer for. */
  function registrant(o: { tier?: 'tier1'; cards?: number; shown?: boolean } = { tier: 'tier1' }) {
    seq += 1;
    const legacyId = `LM-REACH-${seq}`;
    const id = insertMember(db, {
      slug: `rcc_reg${seq}`, login_email: `rcc-reg${seq}@example.com`, legacy_member_id: legacyId, onboarding: 'none',
      email_visibility: o.shown ? 'members' : 'private',
    });
    if (o.tier) insertMemberTierGrant(db, { member_id: id, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
    insertOnboardingTask(db, id, 'personal_details', 'completed');
    insertOnboardingTask(db, id, 'legacy_claim', 'completed');
    const cards = Array.from({ length: o.cards ?? 1 }, () => insertClubBootstrapLeader(db, {
      club_id: insertClub(db), legacy_member_id: legacyId, role: 'leader', status: 'provisional',
    }));
    return { id, legacyId, cards };
  }
  const answer = (id: string, card: string, over: Record<string, string | string[]> = {}) => post(id, `${STEP}/submit`, {
    kind: 'leadership', candidateId: card, userDecision: 'confirm', activitySignal: 'active', ...over,
  });

  // Defect caught: finishing sign-up makes someone a co-leader nobody can
  // reach, or their agreement is lost between the card and the last answer.
  it('makes a co-leader only of someone who ticked the box, and a member of anyone else', async () => {
    for (const ticked of [true, false]) {
      const r = registrant();
      expect((await get(r.id, STEP)).text).toMatch(EMAIL_BOX);
      const res = await answer(r.id, r.cards[0]!, ticked ? TICKED : UNTICKED);
      expect(res.status, String(ticked)).toBe(303);
      expect({ seats: seats(r.id), clubs: clubsOf(r.id), ...settings(r.id) }, String(ticked))
        .toEqual({ seats: ticked ? 1 : 0, clubs: 1, email: ticked ? 'members' : 'private', whatsapp: 0 });
      expect(recordedEdits(r.id), String(ticked)).toEqual(ticked ? [['emailVisibility']] : []);
    }
  });

  // Defect caught: an unfinished registrant's address is already shown, or
  // their next card asks again for what they agreed to a moment ago.
  it('applies the tick only when sign-up completes, and does not ask twice', async () => {
    const r = registrant({ tier: 'tier1', cards: 2 });
    const page = await get(r.id, STEP);
    const [firstCard, secondCard] = page.text.includes(r.cards[0]!) ? r.cards : [...r.cards].reverse();
    await answer(r.id, firstCard!, TICKED);
    expect({ seats: seats(r.id), ...settings(r.id) }).toEqual({ seats: 0, email: 'private', whatsapp: 0 });

    const next = await get(r.id, STEP);
    expect(next.text).toContain(secondCard!);
    expect(next.text).not.toMatch(EMAIL_BOX);
    expect((await answer(r.id, secondCard!)).status).toBe(303);
    expect({ seats: seats(r.id), ...settings(r.id) }).toEqual({ seats: 2, email: 'members', whatsapp: 0 });
    expect(recordedEdits(r.id)).toEqual([['emailVisibility']]);
  });

  // Defect caught: agreeing shows the address of someone who was not made a
  // co-leader after all.
  it('shows nothing for a person who joins as a member for another reason', async () => {
    const r = registrant({});
    expect((await answer(r.id, r.cards[0]!, TICKED)).status).toBe(303);
    expect({ seats: seats(r.id), clubs: clubsOf(r.id), email: settings(r.id).email }).toEqual({ seats: 0, clubs: 1, email: 'private' });
  });

  // Defect caught: agreeing on the card shows the address of someone the club
  // then had no room for.
  it('shows nothing when the old club already has all its co-leaders', async () => {
    const r = registrant();
    const { club_id: clubId } = db.prepare('SELECT club_id FROM club_bootstrap_leaders WHERE id = ?').get(r.cards[0]) as { club_id: string };
    for (let i = 0; i < 5; i += 1) insertClubLeader(db, { club_id: clubId, member_id: member({ shown: true }).id });
    expect((await answer(r.id, r.cards[0]!, TICKED)).status).toBe(303);
    expect({ seats: seats(r.id), clubs: clubsOf(r.id), email: settings(r.id).email }).toEqual({ seats: 0, clubs: 1, email: 'private' });
    expect(recordedEdits(r.id)).toEqual([]);
  });

  it('keeps the tick when the card is refused for a missing answer', async () => {
    const r = registrant();
    const refused = await answer(r.id, r.cards[0]!, { ...TICKED, activitySignal: '' });
    expect(refused.status).toBe(422);
    expect(isTicked(refused.text, EMAIL_BOX)).toBe(true);
  });

  // Defect caught: someone only asked whether they were a member is asked to
  // publish their address.
  it('does not ask on a membership card, or of someone whose email shows', async () => {
    const plain = registrant({ cards: 0 });
    const candidate = insertLegacyClubCandidate(db, { classification: 'pre_populate', mapped_club_id: insertClub(db) });
    const card = insertLegacyPersonClubAffiliation(db, { legacy_member_id: plain.legacyId, legacy_club_candidate_id: candidate });
    const page = await get(plain.id, STEP);
    expect(page.text).toContain(card);
    expect(page.text).not.toMatch(EMAIL_BOX);

    const shown = registrant({ tier: 'tier1', shown: true });
    const theirs = await get(shown.id, STEP);
    expect(theirs.text).toContain(shown.cards[0]!);
    expect(theirs.text).not.toMatch(EMAIL_BOX);
    await answer(shown.id, shown.cards[0]!);
    expect(seats(shown.id)).toBe(1);
  });
});

describe('giving someone else the role', () => {
  // One row per door; the refusal is read where that door shows it.
  const DOORS = [
    {
      door: 'an organizer adding a co-organizer', held: organizing,
      open: () => {
        const olive = member({ shown: true });
        const e = event('reg_open', [olive.id]);
        return (id: string) => post(olive.id, `/events/${e.key}/organizers`, { member_id: id })
          .then(async (res) => ({ status: res.status, text: (await landedOn(olive.id, res as never)).text }));
      },
      accepted: 303, refused: 303,
    },
    {
      door: 'an administrator assigning an organizer', held: organizing,
      open: () => {
        const e = event('reg_open', []);
        return (id: string) => post(adminId, `/admin/events/${e.id}/organizers/assign`, { member_id: id, reason: '' }, 'admin')
          .then((res) => ({ status: res.status, text: res.text }));
      },
      accepted: 303, refused: 422,
    },
    {
      door: 'an administrator assigning a club leader', held: seats,
      open: () => {
        const c = club();
        return (id: string) => post(adminId, `/admin/clubs/${c.id}/leadership/assign`, { member_id: id, reason: '' }, 'admin')
          .then((res) => ({ status: res.status, text: res.text }));
      },
      accepted: 303, refused: 422,
    },
  ];

  // Defect caught: someone who chose to hide their address has it shown by
  // another person's decision, or that person is refused without being told
  // who to ask.
  it.each(DOORS)('$door is refused while that member hides their email, by name, and accepted once they show it', async ({ open, held, accepted, refused }) => {
    const give = open();
    const m = member();
    const no = await give(m.id);
    expect(no.status).toBe(refused);
    expect(no.text).toMatch(new RegExp(`class="form-error-banner"[^>]*>[\\s\\S]{0,40}${m.name} `));
    expect(held(m.id)).toBe(0);
    expect(settings(m.id).email).toBe('private');

    db.prepare("UPDATE members SET email_visibility = 'members' WHERE id = ?").run(m.id);
    expect((await give(m.id)).status).toBe(accepted);
    expect(held(m.id)).toBe(1);
    expect(recordedEdits(m.id)).toEqual([]);
  });

  // Defect caught: a double submit is refused for a setting that no longer
  // matters, because the member holds the role already.
  it.each(DOORS)('$door sent twice reports the first success even if the email is hidden in between', async ({ open, held }) => {
    const give = open();
    const m = member({ shown: true });
    await give(m.id);
    db.prepare("UPDATE members SET email_visibility = 'private' WHERE id = ?").run(m.id);
    const again = await give(m.id);
    expect(again.status).toBe(303);
    expect(again.text).not.toContain('form-error-banner');
    expect(held(m.id)).toBe(1);
  });
});

describe('the email choice while the role is held', () => {
  function editForm(emailVisibility?: string): Record<string, string> {
    return {
      bio: '', city: 'Testville', region: 'CO', country: 'United States', phone: '', whatsapp: '',
      ...(emailVisibility ? { emailVisibility } : {}),
      phoneVisible: '0', whatsappVisible: '0', searchable: '1', firstCompetitionYear: '',
      birthDay: '3', birthMonth: '2', birthYear: '1980',
      showCompetitiveResults: '1', showFirstCompetitionYear: '1', showGender: '0', gender: 'undisclosed',
    };
  }
  const select = (html: string, name: string) => html.match(new RegExp(`<select[^>]*name="${name}"[\\s\\S]*?</select>`))?.[0] ?? '';

  // Defect caught: an organizer hides their address while people still need to
  // reach them, or is locked in long after the event is over.
  it.each([
    ['draft', true], ['reg_open', true], ['closed', true], ['completed', false], ['canceled', false],
  ] as const)('organizing a %s event locks it: %s', async (status, locked) => {
    const m = member({ shown: true });
    event(status, [m.id]);

    const own = select((await get(m.id, `/members/${m.slug}/edit`)).text, 'emailVisibility');
    expect(own).not.toBe('');
    expect(/<select[^>]*\sdisabled/.test(own)).toBe(locked);
    const theirs = select((await get(adminId, `/admin/members/${m.id}`, 'admin')).text, 'emailVisibility');
    expect(theirs).toContain('value="members"');
    expect(theirs.includes('value="private"')).toBe(!locked);

    const saved = await post(m.id, `/members/${m.slug}/edit`, editForm('private'));
    expect(saved.status).toBe(303);
    expect(settings(m.id).email).toBe(locked ? 'members' : 'private');
  });

  // Defect caught: an organizer whose event ended without results is locked in
  // until somebody uploads them, and members go on reading an address the
  // organizer now hides; or entering results on the last day hides it from
  // people still at the event.
  it.each([
    ['closed', -3, false], ['draft', -3, false], ['completed', 2, true],
  ] as const)('a %s event whose last day is %d days away locks it and shows it by role: %s', async (status, days, held) => {
    const m = member({ shown: true });
    const e = event(status, [m.id]);
    const day = isoDaysFromNow(days).slice(0, 10);
    db.prepare('UPDATE events SET start_date = ?, end_date = ? WHERE id = ?').run(day, day, e.id);
    const own = select((await get(m.id, `/members/${m.slug}/edit`)).text, 'emailVisibility');
    expect(/<select[^>]*\sdisabled/.test(own)).toBe(held);
    await post(m.id, `/members/${m.slug}/edit`, editForm('private'));
    expect(settings(m.id).email).toBe(held ? 'members' : 'private');

    if (status === 'draft') return;
    db.prepare("UPDATE members SET email_visibility = 'private' WHERE id = ?").run(m.id);
    const page = (await get(member().id, `/events/${e.key}`)).text;
    expect(page).toContain(m.name);
    expect(page.includes(`mailto:${m.email}`)).toBe(held);
  });

  // Defect caught: an organizer's address is hidden during the last evening of
  // an event west of Greenwich, because the date there is still the last day
  // when the UTC date has moved on.
  it('counts the last day where the event is', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2031-06-16T05:00:00.000Z') });
    try {
      for (const [zone, held] of [['Pacific/Honolulu', true], [null, false]] as const) {
        const m = member({ shown: true });
        const e = event('closed', [m.id]);
        db.prepare("UPDATE events SET start_date = '2031-06-15', end_date = '2031-06-15', time_zone = ? WHERE id = ?").run(zone, e.id);
        const own = select((await get(m.id, `/members/${m.slug}/edit`)).text, 'emailVisibility');
        expect(/<select[^>]*\sdisabled/.test(own), String(zone)).toBe(held);
        db.prepare("UPDATE members SET email_visibility = 'private' WHERE id = ?").run(m.id);
        const page = (await get(member().id, `/events/${e.key}`)).text;
        expect(page.includes(`mailto:${m.email}`), String(zone)).toBe(held);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // Defect caught: a refused save redraws the locked choice as hidden, telling
  // a leader their address is private while members can read it.
  it('still reads as shown when another field of the edit form is refused', async () => {
    const m = member({ shown: true });
    insertClubLeader(db, { club_id: club().id, member_id: m.id });
    const refused = await post(m.id, `/members/${m.slug}/edit`, { ...editForm(), city: '' });
    expect(refused.status).toBe(422);
    expect(select(refused.text, 'emailVisibility')).toMatch(/value="members"\s+selected/);
  });

  // Defect caught: taking the role rewrites a member's setting for good, so
  // stepping down never gives the choice back.
  it('is theirs again after they step down', async () => {
    const m = member();
    const c = club();
    insertMemberClubAffiliation(db, m.id, c.id);
    await post(m.id, `/clubs/${c.key}/volunteer`, TICKED);
    await post(m.id, `/clubs/${c.key}/step-down`, { confirmed: '1' });
    expect(settings(m.id).email).toBe('members');
    await post(m.id, `/members/${m.slug}/edit`, editForm('private'));
    expect(settings(m.id).email).toBe('private');
  });
});

describe('an organizer on the event page', () => {
  // Defect caught: a member cannot reach the organizer before the event, the
  // organizer's choice to hide is ignored after it, or their number shows to
  // someone they never agreed to show it to.
  it.each([
    ['reg_open', true], ['closed', true], ['completed', false],
  ] as const)('during a %s event the role shows the email: %s', async (status, byRole) => {
    const hidden = member({ whatsapp: NUMBER });
    const open = member({ shown: true, whatsapp: '+1 555 010 0142', whatsappShown: true });
    const e = event(status, [hidden.id, open.id]);

    const asMember = (await get(member().id, `/events/${e.key}`)).text;
    expect(asMember).toContain(hidden.name);
    expect(asMember.includes(`mailto:${hidden.email}`)).toBe(byRole);
    expect(asMember).toContain(`mailto:${open.email}`);
    expect(asMember).toContain('href="https://wa.me/15550100142"');
    expect(asMember).not.toContain('15550100199');

    // Neither a visitor nor someone still signing up is a member.
    const registrant = insertMember(db, { slug: `rcc_pending${(seq += 1)}`, login_email: `rcc-pending${seq}@example.com`, onboarding: 'none' });
    for (const viewer of [null, registrant]) {
      const page = await get(viewer, `/events/${e.key}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain(open.name);
      for (const secret of [hidden.email, open.email, 'wa.me/']) expect(page.text).not.toContain(secret);
    }
  });

  // Defect caught: a number saved before the format rule draws a link that
  // opens no chat.
  it('draws no WhatsApp link for a number that is not one', async () => {
    const m = member({ shown: true, whatsapp: 'ask me at the net', whatsappShown: true });
    const e = event('reg_open', [m.id]);
    const page = (await get(member().id, `/events/${e.key}`)).text;
    expect(page).toContain(`mailto:${m.email}`);
    expect(page).not.toContain('wa.me/');
  });
});
