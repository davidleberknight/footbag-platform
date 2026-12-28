/**
 * Doubles partners agreeing with each other: each player holds their own
 * registration and names a partner, and an entry is a pair only when the
 * partner's confirmed entry in the same division names the entrant back.
 *
 * The contract: a doubles entry may name a partner or be ticked as looking for
 * one, never neither. A member named by a confirmed entry is emailed once, and
 * their register form says who named them and starts with that member chosen;
 * they may still choose someone else. The participant list flags an entry with
 * no partner, one the partner has not named back, and one whose partner named
 * someone else, and the results upload holds a row placing two players whose
 * entries do not name each other until the organizer corrects or accepts it.
 * A member's own event page says when their partner has not named them back.
 * While registration is open a confirmed competitor chooses or changes their
 * own partner from the event page. A partner whose entry named a member who
 * withdraws, changes partner or is canceled is left looking for a partner and
 * is emailed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { flashCookieOf } from '../fixtures/flashCookie';
import { isoDaysFromNow } from '../fixtures/clock';
import { spendMemberSearchAllowance, retryAfterIsAWait } from '../fixtures/memberSearchLimit';
import {
  createMemberAtTier,
  completeOnboarding,
  createTestSessionJwt,
  insertMember,
  insertEvent,
  insertEventOrganizer,
  insertDiscipline,
  insertRegistration,
  insertRegistrationDisciplineSelection,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4987');

let createApp: Awaited<ReturnType<typeof importApp>>;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function makeMember(id: string, gender: 'male' | 'female'): string {
  return withDb((db) => {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier: 'tier1',
      memberOverrides: { display_name: `Member ${id}`, login_email: `${id}@example.com`, gender },
    });
    completeOnboarding(db, id);
    return id;
  });
}

interface SeededEvent { id: string; key: string; singles: string; women: string }

function seedEvent(o: { registration_status?: 'open' | 'closed'; startInDays?: number } = {}): SeededEvent {
  return withDb((db) => {
    const start = isoDaysFromNow(o.startInDays ?? 30).slice(0, 10);
    const id = insertEvent(db, {
      title: `Pairing Test ${Math.random().toString(36).slice(2, 8)}`,
      status: 'reg_open',
      registration_status: o.registration_status ?? 'open',
      start_date: start,
      end_date: start,
      sanction_status: 'none',
    });
    insertEventOrganizer(db, id, olive);
    const singles = insertDiscipline(db, id, { name: 'Open Singles Footbag Net', discipline_category: 'net', team_type: 'singles', gender_eligibility: 'open', division_class: 'open', sort_order: 1 });
    const women = insertDiscipline(db, id, { name: "Open Women's Doubles Footbag Net", discipline_category: 'net', team_type: 'doubles', gender_eligibility: 'women', division_class: 'open', sort_order: 2 });
    const tag = (db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { tag_normalized: string }).tag_normalized;
    return { id, key: tag.slice(1), singles, women };
  });
}

function post(memberId: string, path: string, body: Record<string, string | string[]> = {}) {
  return request(createApp()).post(path).set('Cookie', cookieFor(memberId)).type('form').send(body);
}

function get(memberId: string, path: string) {
  return request(createApp()).get(path).set('Cookie', cookieFor(memberId));
}

function landedOn(memberId: string, res: { headers: Record<string, string> }) {
  return request(createApp()).get(res.headers.location)
    .set('Cookie', [cookieFor(memberId), flashCookieOf(res as never)].filter(Boolean).join('; '));
}

/** Register for the women's doubles division with a partner, or ticked as looking. */
function enterDoubles(ev: SeededEvent, memberId: string, partner: string | null) {
  return post(memberId, `/events/${ev.key}/register`, {
    registration_type: 'competitor',
    division: [ev.women],
    partner_division: [ev.women],
    partner: [partner ?? ''],
    looking: partner ? [] : [ev.women],
  });
}

function registrationOf(eventId: string, memberId: string): { id: string; status: string } {
  return withDb((db) => db.prepare('SELECT id, status FROM registrations WHERE event_id = ? AND member_id = ?')
    .get(eventId, memberId) as { id: string; status: string });
}

function partnerOf(ev: SeededEvent, memberId: string): string | null {
  return withDb((db) => (db.prepare(
    `SELECT rds.partner_member_id FROM registration_discipline_selections rds
       JOIN registrations r ON r.id = rds.registration_id
      WHERE r.event_id = ? AND r.member_id = ? AND rds.discipline_id = ?`,
  ).get(ev.id, memberId, ev.women) as { partner_member_id: string | null }).partner_member_id);
}

function mailCount(template: string, memberId: string, eventTitleOf?: SeededEvent): number {
  const title = eventTitleOf
    ? (withDb((db) => db.prepare('SELECT title FROM events WHERE id = ?').get(eventTitleOf.id)) as { title: string }).title
    : null;
  return (withDb((db) => db.prepare(
    `SELECT COUNT(*) c FROM outbox_emails WHERE template_key = ? AND recipient_member_id = ?${title ? ' AND subject LIKE ?' : ''}`,
  ).get(...[template, memberId, ...(title ? [`%${title}%`] : [])])) as { c: number }).c;
}

/** The participant-list row of one entrant in the doubles group. */
async function participantRow(ev: SeededEvent, memberId: string): Promise<string> {
  const page = await get(olive, `/events/${ev.key}/participants`);
  expect(page.status).toBe(200);
  const reg = registrationOf(ev.id, memberId).id;
  const start = page.text.indexOf(`<tr data-registration-id="${reg}"`);
  expect(start, `participant row for ${memberId}`).toBeGreaterThanOrEqual(0);
  return page.text.slice(start, page.text.indexOf('</tr>', start));
}

const partnersOn = (html: string) => [...html.matchAll(/name="partner" value="([^"]*)"/g)].map((m) => m[1]);

let olive: string;  // organizes every event
let ada: string;
let wren: string;
let fay: string;
let gwen: string;
let hush: string;   // turned member search off
let adam: string;   // an administrator

beforeAll(async () => {
  createTestDb(dbPath).close();
  adam = withDb((db) => insertMember(db, { id: 'pr-adam', slug: 'pr_adam', display_name: 'Admin pr-adam', login_email: 'pr-adam@example.com', is_admin: 1 }));
  olive = makeMember('pr-olive', 'female');
  ada = makeMember('pr-ada', 'female');
  wren = makeMember('pr-wren', 'female');
  fay = makeMember('pr-fay', 'female');
  gwen = makeMember('pr-gwen', 'female');
  hush = makeMember('pr-hush', 'female');
  withDb((db) => db.prepare('UPDATE members SET searchable = 0 WHERE id = ?').run(hush));
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('how the organizers see each doubles entry', () => {
  // Defect caught: two partners who named each other are flagged as if
  // something were wrong, so the organizer chases a pair that is fine.
  it('shows a pair that named each other with no flag', async () => {
    const ev = seedEvent();
    expect((await enterDoubles(ev, ada, wren)).status).toBe(303);
    expect((await enterDoubles(ev, wren, ada)).status).toBe(303);
    for (const m of [ada, wren]) {
      const row = await participantRow(ev, m);
      expect(row, m).not.toContain('data-pairing-flag');
      expect(row, m).not.toContain('data-no-partner');
    }
    // The organizer is told what makes a pair under the doubles division only,
    // so a flag is never left unexplained and singles carry no doubles advice.
    await post(fay, `/events/${ev.key}/register`, { registration_type: 'competitor', division: [ev.singles] });
    const page = (await get(olive, `/events/${ev.key}/participants`)).text;
    expect(page.match(/data-doubles-pairing-help/g)?.length).toBe(1);
    const help = page.indexOf('data-doubles-pairing-help');
    const doublesHeading = page.lastIndexOf('<h3>', help);
    expect(page.slice(doublesHeading, help)).toContain('Doubles');
  });

  // Defect caught: an entry naming a partner who never registered, or who
  // named someone else, reads to the organizer as a complete pair.
  it('flags an entry whose partner never entered, and one whose partner named someone else', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    expect(await participantRow(ev, ada)).toContain('data-pairing-flag="unconfirmed"');
    await enterDoubles(ev, wren, fay);
    // Wren named Fay, who has not entered: Ada's partner named someone else,
    // and Wren's partner has not named her back.
    expect(await participantRow(ev, ada)).toContain('data-pairing-flag="named_other"');
    expect(await participantRow(ev, wren)).toContain('data-pairing-flag="unconfirmed"');
  });

  // Defect caught: three entries each naming the next pass as pairs because
  // every one names somebody who entered.
  it('flags every entry of a three-way circle', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, fay);
    await enterDoubles(ev, fay, ada);
    for (const m of [ada, wren, fay]) expect(await participantRow(ev, m), m).toContain('data-pairing-flag="named_other"');
  });
});

describe('entering looking for a partner', () => {
  // Defect caught: a doubles entry is taken with neither a partner nor the
  // looking tick, or the tick is refused, so a player without a partner
  // cannot enter at all.
  it('takes the tick in place of a partner, and refuses neither, offering the tick again', async () => {
    const ev = seedEvent();
    const neither = await post(ada, `/events/${ev.key}/register`, {
      registration_type: 'competitor', division: [ev.women], partner_division: [ev.women], partner: [''],
    });
    expect(neither.status).toBe(422);
    expect(neither.text).toContain(`name="looking" value="${ev.women}"`);
    expect(withDb((db) => db.prepare('SELECT COUNT(*) c FROM registrations WHERE event_id = ?').get(ev.id))).toEqual({ c: 0 });

    const ticked = await enterDoubles(ev, ada, null);
    expect(ticked.status).toBe(303);
    expect(partnerOf(ev, ada)).toBeNull();
    expect(await participantRow(ev, ada)).toContain('data-no-partner');
  });

  // Defect caught: the form shows a chosen partner with the looking tick still
  // ticked, so it says both at once; or the ticks of different divisions share
  // one name, so a screen-reader user cannot tell which division each is for.
  it('clears the looking tick once a partner is chosen, and names each tick by its division', async () => {
    const ev = seedEvent();
    const body = {
      registration_type: 'competitor', division: [ev.women], partner_division: [ev.women], partner: [''], looking: [ev.women],
    };
    const ticked = await post(ada, `/events/${ev.key}/register`, { ...body, pick: `open:partner-${ev.women}`, pick_q: '' });
    expect(ticked.text).toMatch(new RegExp(`name="looking" value="${ev.women}"[^>]*checked`));
    const chosen = await post(ada, `/events/${ev.key}/register`, { ...body, pick: `choose:partner-${ev.women}:${wren}`, pick_q: '' });
    expect(partnersOn(chosen.text)).toEqual([wren]);
    expect(chosen.text).not.toMatch(new RegExp(`name="looking" value="${ev.women}"[^>]*checked`));
    const division = (withDb((db) => db.prepare('SELECT name FROM event_disciplines WHERE id = ?').get(ev.women)) as { name: string }).name;
    const tick = new RegExp(`name="looking" value="${ev.women}" aria-label="[^"]*${division.replace(/'/g, '&#x27;')}"`);
    expect(chosen.text).toMatch(tick);
  });

  // Defect caught: a member unticks nothing, ticks looking for a partner over
  // the partner the form carries, and is saved as playing with that partner,
  // who is then emailed; or a redrawn form drops the tick.
  it('takes the tick over a partner the form still carries, on both forms', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, wren, ada);
    const form = await get(ada, `/events/${ev.key}/register`);
    const carried = partnersOn(form.text);
    expect(carried).toEqual([wren]);
    const both = {
      registration_type: 'competitor', division: [ev.women], partner_division: [ev.women], partner: carried, looking: [ev.women],
    };
    const ticked = new RegExp(`name="looking" value="${ev.women}"[^>]*checked`);
    const redrawn = await post(ada, `/events/${ev.key}/register`, { ...both, pick: `open:partner-${ev.women}`, pick_q: '' });
    expect(partnersOn(redrawn.text)).toEqual(['']);
    expect(redrawn.text).toMatch(ticked);
    expect((await post(ada, `/events/${ev.key}/register`, both)).status).toBe(303);
    expect(partnerOf(ev, ada)).toBeNull();
    expect(mailCount('event_partner_named', wren, ev)).toBe(0);

    // The partner page: a held partner given up by the tick alone.
    const page = `/events/${ev.key}/registration/partner`;
    await post(ada, page, { partner_division: [ev.women], partner: [gwen] });
    expect(partnerOf(ev, ada)).toBe(gwen);
    const givenUp = { partner_division: [ev.women], partner: partnersOn((await get(ada, page)).text), looking: [ev.women] };
    expect(givenUp.partner).toEqual([gwen]);
    expect((await post(ada, page, givenUp)).status).toBe(303);
    expect(partnerOf(ev, ada)).toBeNull();
  });

  // Defect caught: the partner page, drawn again over the tick, puts the
  // partner given up back beside it, so the page says both at once.
  it('keeps the tick over a held partner when the partner page is drawn again', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    const redrawn = await post(ada, `/events/${ev.key}/registration/partner`, {
      partner_division: [ev.women], partner: [wren], looking: [ev.women], pick: `open:partner-${ev.women}`, pick_q: '',
    });
    expect(redrawn.status).toBe(200);
    expect(partnersOn(redrawn.text)).toEqual(['']);
    expect(redrawn.text).toMatch(new RegExp(`name="looking" value="${ev.women}"[^>]*checked`));
    expect(partnerOf(ev, ada)).toBe(wren);
  });

  // Defect caught: a member looking for a partner is invisible to the
  // members who could partner them, or the list names the viewer to themselves.
  it('lists who is looking on the event page and the register form', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, null);
    const page = await get(wren, `/events/${ev.key}`);
    expect(page.text).toContain('data-looking-for-partner');
    const form = await get(wren, `/events/${ev.key}/register`);
    const list = form.text.slice(form.text.indexOf('data-looking-list'));
    expect(list.slice(0, list.indexOf('</p>'))).toContain('Member pr-ada');
    const own = await get(ada, `/events/${ev.key}/register`);
    expect(own.status).toBe(303); // already registered: no form, so never listed to herself
  });
});

describe('being named as a partner', () => {
  // Defect caught: the named partner is never told, is told again on every
  // re-registration, or a partner who already named the entrant is mailed.
  it('emails the named partner once, and not when they already named the entrant', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    expect(mailCount('event_partner_named', wren, ev)).toBe(1);
    await post(ada, `/events/${ev.key}/withdraw`, { confirmed: '1' });
    await enterDoubles(ev, ada, wren);
    expect(mailCount('event_partner_named', wren, ev)).toBe(1);
    await enterDoubles(ev, wren, ada);
    expect(mailCount('event_partner_named', ada, ev)).toBe(0);
  });

  // Defect caught: a member an organizer names as someone's partner is never
  // told, so the pair stays unconfirmed; or one who already named the entrant,
  // or stays named by a later save, is mailed again.
  it('emails a partner an organizer names on Add Entrant or Edit Entry, once', async () => {
    const ev = seedEvent();
    const paired = (partner: string) => ({ division: ev.women, partner_division: ev.women, partner });
    expect((await post(olive, `/events/${ev.key}/participants/add`, { member_id: ada, ...paired(wren) })).status).toBe(303);
    expect(mailCount('event_partner_named', wren, ev)).toBe(1);

    const edit = `/events/${ev.key}/participants/${registrationOf(ev.id, ada).id}/edit`;
    expect((await post(olive, edit, paired(gwen))).status).toBe(303);
    expect(mailCount('event_partner_named', gwen, ev)).toBe(1);
    expect((await post(olive, edit, { ...paired(gwen), division: [ev.women, ev.singles] })).status).toBe(303);
    expect(mailCount('event_partner_named', gwen, ev)).toBe(1);

    await enterDoubles(ev, fay, ada);
    expect((await post(olive, edit, paired(fay))).status).toBe(303);
    expect(mailCount('event_partner_named', fay, ev)).toBe(0);
  });

  // Defect caught: the same from the administrator's record.
  it('emails a partner an administrator names on Edit Entry', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, null);
    const res = await request(createApp())
      .post(`/admin/events/${ev.id}/registrations/${registrationOf(ev.id, ada).id}/edit/confirm`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: adam, role: 'admin' })}`)
      .type('form').send({ division: ev.women, partner_division: ev.women, partner: wren });
    expect(res.status).toBe(303);
    expect(mailCount('event_partner_named', wren, ev)).toBe(1);
  });

  // Defect caught: the named member's form neither says who named them nor
  // starts with that member chosen, or the form as rendered does not register.
  it('starts the named member\'s form with the entrant chosen, and registers the pair as rendered', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    const form = await get(wren, `/events/${ev.key}/register`);
    expect(form.status).toBe(200);
    expect(form.text).toContain('data-named-by');
    expect(partnersOn(form.text)).toEqual([ada]);
    const res = await post(wren, `/events/${ev.key}/register`, {
      registration_type: 'competitor', division: [ev.women], partner_division: [ev.women], partner: partnersOn(form.text),
    });
    expect(res.status).toBe(303);
    expect(await participantRow(ev, ada)).not.toContain('data-pairing-flag');
  });

  // Defect caught: a member who turned search off names a partner who is told
  // so, yet cannot name them back, so the pair can never be made.
  it('lets the named member name back a partner who turned search off, on the register form and the partner form', async () => {
    const ev = seedEvent();
    expect((await enterDoubles(ev, hush, wren)).status).toBe(303);
    const form = await get(wren, `/events/${ev.key}/register`);
    expect(form.text).toContain('data-named-by');
    expect(partnersOn(form.text)).toEqual([hush]);
    expect((await enterDoubles(ev, wren, hush)).status).toBe(303);
    expect(partnerOf(ev, wren)).toBe(hush);
    expect(await participantRow(ev, wren)).not.toContain('data-pairing-flag');

    // The same from the partner form, entered first and named afterwards.
    const later = seedEvent();
    await enterDoubles(later, wren, null);
    await enterDoubles(later, hush, wren);
    const saved = await post(wren, `/events/${later.key}/registration/partner`, { partner_division: [later.women], partner: [hush] });
    expect(saved.status).toBe(303);
    expect(partnerOf(later, wren)).toBe(hush);
  });

  // Defect caught: a member's partner turns search off and the member can no
  // longer save the form that already holds them.
  it('keeps a partner the entry already holds after they turn search off', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, gwen);
    withDb((db) => db.prepare('UPDATE members SET searchable = 0 WHERE id = ?').run(gwen));
    try {
      const path = `/events/${ev.key}/registration/partner`;
      expect(partnersOn((await get(ada, path)).text)).toEqual([gwen]);
      expect((await post(ada, path, { partner_division: [ev.women], partner: [gwen] })).status).toBe(303);
      expect(partnerOf(ev, ada)).toBe(gwen);
    } finally {
      withDb((db) => db.prepare('UPDATE members SET searchable = 1 WHERE id = ?').run(gwen));
    }
  });

  // Defect caught: anyone may name, by a posted id, a member who turned search
  // off, or finds them in the partner search.
  it('refuses a partner with search off who has not named the member there, and never offers them', async () => {
    const ev = seedEvent();
    const other = seedEvent();
    // Naming her in another event is not naming her in this one.
    await enterDoubles(other, hush, ada);
    const refused = await enterDoubles(ev, ada, hush);
    expect(refused.status).toBe(422);
    expect(partnersOn(refused.text)).toEqual(['']);
    expect(registrationOf(ev.id, ada)).toBeUndefined();
    const search = await post(ada, `/events/${ev.key}/register`, {
      registration_type: 'competitor', division: [ev.women], partner_division: [ev.women], partner: [''],
      pick: `search:partner-${ev.women}`, pick_q: 'Member pr-',
    });
    expect(search.status).toBe(200);
    expect(search.text).toContain(`value="choose:partner-${ev.women}:`);
    expect(search.text).not.toContain(hush);
  });

  // Defect caught: a partner who died or whose account ended is still accepted
  // because the entry once held them.
  it('refuses a held partner who has since died', async () => {
    const ev = seedEvent();
    const late = makeMember('pr-late', 'female');
    await enterDoubles(ev, ada, late);
    withDb((db) => db.prepare('UPDATE members SET is_deceased = 1 WHERE id = ?').run(late));
    const res = await post(ada, `/events/${ev.key}/registration/partner`, { partner_division: [ev.women], partner: [late] });
    expect(res.status).toBe(422);
  });

  // Defect caught: the named member is blocked from choosing someone else,
  // which would let anyone lock a player out of their own choice.
  it('lets the named member choose someone else, leaving both entries flagged', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    expect((await enterDoubles(ev, wren, fay)).status).toBe(303);
    expect(partnerOf(ev, wren)).toBe(fay);
    expect(await participantRow(ev, ada)).toContain('data-pairing-flag');
  });

  // Defect caught: the entrant's own event page shows an unmatched entry as
  // if the pair were agreed, and goes on saying so once it is.
  it('tells the entrant on their event page until the partner names them back', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    expect((await get(ada, `/events/${ev.key}`)).text).toContain('data-pairing-note');
    await enterDoubles(ev, wren, ada);
    expect((await get(ada, `/events/${ev.key}`)).text).not.toContain('data-pairing-note');
  });
});

describe('a partner left behind', () => {
  // Defect caught: a withdrawing member's partner keeps an entry naming
  // someone no longer entered and is never told, whether or not the withdrawer
  // had named them back or their own registration still waits for payment.
  it('clears and emails every standing entry that named the withdrawing member, and no other', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, ada);
    await enterDoubles(ev, fay, ada);  // Fay named Ada, who never named her
    await enterDoubles(ev, olive, wren);
    withDb((db) => {
      const p = insertRegistration(db, ev.id, gwen, { status: 'pending' });
      insertRegistrationDisciplineSelection(db, p, ev.women, { partner_member_id: ada });
    });
    const res = await post(ada, `/events/${ev.key}/withdraw`, { confirmed: '1' });
    expect(res.status).toBe(303);
    const released = [wren, fay, gwen];
    for (const m of released) {
      expect(partnerOf(ev, m), m).toBeNull();
      expect(mailCount('event_partner_left', m, ev), m).toBe(1);
    }
    expect(partnerOf(ev, olive)).toBe(wren);
    expect(mailCount('event_partner_left', olive, ev)).toBe(0);
    // Their entries changed without them acting, so the log says what each held.
    const rows = withDb((db) => db.prepare(
      "SELECT actor_member_id, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_partner_changed'",
    ).all(ev.id)) as Array<{ actor_member_id: string; metadata_json: string }>;
    expect(rows.map((r) => r.actor_member_id)).toEqual([ada]);
    const entries = JSON.parse(rows[0].metadata_json).entries as Array<{ member_id: string }>;
    expect(entries).toHaveLength(released.length);
    expect(entries).toEqual(expect.arrayContaining(released.map((m) => ({
      registration_id: registrationOf(ev.id, m).id, division_id: ev.women, member_id: m,
      changes: { partner_member_id: { before: ada, after: null } },
    }))));
  });

  // Defect caught: a member who named the canceled entrant without being named
  // back keeps an entry naming someone no longer entered, and is never told.
  it('clears and emails a one-way partner when an organizer cancels the entrant', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, null);
    await enterDoubles(ev, fay, ada);
    const res = await post(olive, `/events/${ev.key}/registrations/${registrationOf(ev.id, ada).id}/cancel`, { reason: 'Injured', confirmed: '1' });
    expect(res.status).toBe(303);
    expect(partnerOf(ev, fay)).toBeNull();
    expect(mailCount('event_partner_left', fay, ev)).toBe(1);
  });

  // Defect caught: a member's account ends, and the partner who entered with
  // them is never told and arrives at the event with nobody to play with. An
  // event already under way or canceled is left as it stands.
  it.each([
    ['the member deletes their account', false],
    ['an administrator marks the member deceased', true],
  ])('clears and emails the standing entries for coming events when %s', async (_what, deceased) => {
    const leaver = makeMember(`pr-leaver-${deceased ? 'dead' : 'gone'}`, 'female');
    const [coming, unpaid, underWay, off] = [seedEvent(), seedEvent(), seedEvent(), seedEvent()];
    for (const ev of [coming, unpaid, underWay, off]) {
      await enterDoubles(ev, leaver, wren);
      await enterDoubles(ev, wren, leaver);
      await enterDoubles(ev, olive, fay);
    }
    withDb((db) => {
      db.prepare("UPDATE registrations SET status = 'pending' WHERE event_id = ? AND member_id = ?").run(unpaid.id, wren);
      db.prepare('UPDATE events SET start_date = ?, end_date = ? WHERE id = ?')
        .run(isoDaysFromNow(-2).slice(0, 10), isoDaysFromNow(2).slice(0, 10), underWay.id);
      db.prepare("UPDATE events SET status = 'canceled' WHERE id = ?").run(off.id);
    });

    const res = deceased
      ? await request(createApp()).post(`/admin/members/${leaver}/deceased/confirm`)
        .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: adam, role: 'admin' })}`).type('form').send({})
      : await post(leaver, `/members/${leaver.replace(/-/g, '_')}/delete`, { confirmed: '1' });
    expect(res.status).toBe(deceased ? 303 : 200);

    for (const ev of [coming, unpaid]) {
      expect(partnerOf(ev, wren)).toBeNull();
      expect(mailCount('event_partner_left', wren, ev)).toBe(1);
    }
    expect(partnerOf(coming, olive)).toBe(fay);
    const body = withDb((db) => db.prepare(
      "SELECT body_text FROM outbox_emails WHERE template_key = 'event_partner_left' AND recipient_member_id = ? AND body_text LIKE ?",
    ).get(wren, `%Member ${leaver}%`)) as { body_text: string } | undefined;
    expect(body, 'the email names the member who left').toBeDefined();
    for (const ev of [underWay, off]) {
      expect(partnerOf(ev, wren)).toBe(leaver);
      expect(mailCount('event_partner_left', wren, ev)).toBe(0);
    }
  });

  // Defect caught: a member who only changes partner, and stays entered, wipes
  // the choice of someone who named them and whom they never named.
  it('leaves a one-way partner alone when the member only changes partner', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, fay, ada);
    expect((await post(ada, `/events/${ev.key}/registration/partner`, { partner_division: [ev.women], partner: [gwen] })).status).toBe(303);
    expect(partnerOf(ev, fay)).toBe(ada);
    expect(mailCount('event_partner_left', fay, ev)).toBe(0);
  });

  // Defect caught: two members paired in two competitions, and changing partner
  // in one of them breaks the pair in the other.
  it('keeps the pair in another competition when a member changes partner in one', async () => {
    const ev = seedEvent();
    const second = withDb((db) => insertDiscipline(db, ev.id, {
      name: "Intermediate Women's Doubles Footbag Net", discipline_category: 'net', team_type: 'doubles',
      gender_eligibility: 'women', division_class: 'intermediate', sort_order: 3,
    }));
    const both = [ev.women, second];
    for (const [who, partner] of [[ada, wren], [wren, ada]]) {
      expect((await post(who, `/events/${ev.key}/register`, {
        registration_type: 'competitor', division: both, partner_division: both, partner: [partner, partner],
      })).status).toBe(303);
    }
    expect((await post(ada, `/events/${ev.key}/registration/partner`, { partner_division: both, partner: [gwen, wren] })).status).toBe(303);
    const held = withDb((db) => db.prepare(
      'SELECT discipline_id, partner_member_id FROM registration_discipline_selections WHERE registration_id = ?',
    ).all(registrationOf(ev.id, wren).id)) as Array<{ discipline_id: string; partner_member_id: string | null }>;
    expect(Object.fromEntries(held.map((s) => [s.discipline_id, s.partner_member_id]))).toEqual({ [ev.women]: null, [second]: ada });
    expect(mailCount('event_partner_left', wren, ev)).toBe(1);
  });

  // Defect caught: an organizer cancels the whole event and its record of who
  // entered with whom is wiped, with a mail to each player that their partner left.
  it('leaves every pair as entered when the event itself is canceled', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, ada);
    expect((await post(olive, `/events/${ev.key}/cancel`, { reason: 'Venue lost', confirmed: '1' })).status).toBe(303);
    expect(withDb((db) => db.prepare('SELECT status FROM events WHERE id = ?').get(ev.id))).toEqual({ status: 'canceled' });
    for (const [who, partner] of [[ada, wren], [wren, ada]]) {
      expect(partnerOf(ev, who), who).toBe(partner);
      expect(mailCount('event_partner_left', who, ev), who).toBe(0);
    }
  });

  // Defect caught: a member's withdrawal wipes the choice of a partner whose
  // own entry named somebody else, and mails them about a pairing they never made.
  it('leaves a partner who named someone else untouched', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, fay);
    expect((await post(ada, `/events/${ev.key}/withdraw`, { confirmed: '1' })).status).toBe(303);
    expect(partnerOf(ev, wren)).toBe(fay);
    expect(mailCount('event_partner_left', wren, ev)).toBe(0);
  });

  // Defect caught: a partner who already withdrew has their canceled entry
  // rewritten and is emailed about an event they left.
  it('leaves a partner who already withdrew untouched', async () => {
    const ev = seedEvent();
    withDb((db) => {
      const w = insertRegistration(db, ev.id, wren, { status: 'canceled', cancel_reason: 'Withdrawn by the member' });
      insertRegistrationDisciplineSelection(db, w, ev.women, { partner_member_id: ada });
    });
    await enterDoubles(ev, ada, wren);
    expect((await post(ada, `/events/${ev.key}/withdraw`, { confirmed: '1' })).status).toBe(303);
    expect(partnerOf(ev, wren)).toBe(ada);
    expect(mailCount('event_partner_left', wren, ev)).toBe(0);
  });

  /** The partner's entry after someone else's cancellation, and the log's account of who changed it. */
  function expectReleasedBy(ev: SeededEvent, actor: { id: string; type: 'member' | 'admin' }) {
    expect(registrationOf(ev.id, ada).status).toBe('canceled');
    // The canceled row keeps whom it named; the partner stays registered.
    expect(partnerOf(ev, ada)).toBe(wren);
    const wrenReg = registrationOf(ev.id, wren);
    expect(wrenReg.status).toBe('confirmed');
    expect(withDb((db) => db.prepare(
      'SELECT partner_member_id, updated_by FROM registration_discipline_selections WHERE registration_id = ?',
    ).all(wrenReg.id))).toEqual([{ partner_member_id: null, updated_by: actor.id }]);
    expect(mailCount('event_partner_left', wren, ev)).toBe(1);
    const mail = withDb((db) => db.prepare(
      "SELECT body_text FROM outbox_emails WHERE template_key = 'event_partner_left' AND idempotency_key LIKE ?",
    ).all(`event-partner-left:${wrenReg.id}:%`)) as Array<{ body_text: string }>;
    // The mail names the canceled entrant, never whoever canceled them.
    expect(mail.map((m) => m.body_text.includes('Member pr-ada'))).toEqual([true]);
    const rows = withDb((db) => db.prepare(
      "SELECT actor_type, actor_member_id, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_partner_changed'",
    ).all(ev.id)) as Array<{ actor_type: string; actor_member_id: string; metadata_json: string }>;
    expect(rows.map((r) => [r.actor_type, r.actor_member_id, JSON.parse(r.metadata_json).entries])).toEqual([[actor.type, actor.id, [{
      registration_id: wrenReg.id, division_id: ev.women, member_id: wren,
      changes: { partner_member_id: { before: ada, after: null } },
    }]]]);
  }

  // Defect caught: an organizer cancels an entrant and their partner still
  // names someone no longer entered, is told nothing, or the log says the
  // canceled member made the change.
  it('clears and emails the partner when an organizer cancels the entrant, once', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, ada);
    const path = `/events/${ev.key}/registrations/${registrationOf(ev.id, ada).id}/cancel`;
    const body = { reason: 'Injured', confirmed: '1' };
    expect((await post(olive, path, body)).status).toBe(303);
    expectReleasedBy(ev, { id: olive, type: 'member' });
    await post(olive, path, body);
    expectReleasedBy(ev, { id: olive, type: 'member' });
  });

  // Defect caught: the same from the administrator's record, or an
  // administrator's act is logged as an ordinary member's.
  it('clears and emails the partner when an administrator cancels the entrant', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, ada);
    const res = await request(createApp())
      .post(`/admin/events/${ev.id}/registrations/${registrationOf(ev.id, ada).id}/cancel`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: adam, role: 'admin' })}`)
      .type('form').send({ reason: 'Duplicate registration', confirmed: '1' });
    expect(res.status).toBe(303);
    expectReleasedBy(ev, { id: adam, type: 'admin' });
  });

  // Defect caught: a cancellation wipes the choice of a partner whose own
  // entry named somebody else, and mails them about a pairing they never made.
  it('leaves a partner who named someone else untouched when an organizer cancels the entrant', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, fay);
    const res = await post(olive, `/events/${ev.key}/registrations/${registrationOf(ev.id, ada).id}/cancel`, { reason: 'Injured', confirmed: '1' });
    expect(res.status).toBe(303);
    expect(registrationOf(ev.id, ada).status).toBe('canceled');
    expect(partnerOf(ev, wren)).toBe(fay);
    expect(mailCount('event_partner_left', wren, ev)).toBe(0);
  });
});

describe('choosing a partner from the event page', () => {
  const pathOf = (ev: SeededEvent) => `/events/${ev.key}/registration/partner`;

  // Defect caught: a member registered as looking can only pair up by
  // withdrawing, or the save does not tell the new partner.
  // Defect caught: a refused partner search on the choose-partner page
  // answered as a success, so a client hammering it is never told to stop.
  it('answers a refused partner search at 429 with a wait, the form re-rendered with the notice', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, null);
    await spendMemberSearchAllowance(ada);
    const res = await post(ada, pathOf(ev), {
      partner_division: [ev.women], partner: [''], pick: `search:partner-${ev.women}`, pick_q: 'Wren',
    });
    expect(res.status).toBe(429);
    expect(retryAfterIsAWait(res.headers['retry-after']), String(res.headers['retry-after'])).toBe(true);
    expect(res.text).toContain(`value="search:partner-${ev.women}"`);
    expect(res.text).toContain('form-error-banner');
  });

  it('saves a partner chosen in place and tells them', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, null);
    const eventPage = await get(ada, `/events/${ev.key}`);
    expect(eventPage.text).toContain(`href="${pathOf(ev)}"`);
    const form = await get(ada, pathOf(ev));
    expect(form.status).toBe(200);
    expect(form.text).toContain(`action="${pathOf(ev)}"`);
    const res = await post(ada, pathOf(ev), { partner_division: [ev.women], partner: [wren] });
    expect(res.status).toBe(303);
    expect((await landedOn(ada, res)).text).toContain('form-success-banner');
    expect(partnerOf(ev, ada)).toBe(wren);
    expect(registrationOf(ev.id, ada).status).toBe('confirmed');
    expect(mailCount('event_partner_named', wren, ev)).toBe(1);
  });

  // Defect caught: changing partner leaves the old partner's entry naming the
  // member, or tells nobody.
  it('releases and tells the old partner on a change, and tells the new one', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    await enterDoubles(ev, wren, ada);
    const res = await post(ada, pathOf(ev), { partner_division: [ev.women], partner: [gwen] });
    expect(res.status).toBe(303);
    expect(partnerOf(ev, ada)).toBe(gwen);
    expect(partnerOf(ev, wren)).toBeNull();
    expect(mailCount('event_partner_left', wren, ev)).toBe(1);
    expect(mailCount('event_partner_named', gwen, ev)).toBe(1);
  });

  // Defect caught: who ended a pairing cannot be shown afterwards, because the
  // member's own change left no record, or a repeat records a second change.
  it('records the change once, naming the registrations and no one else', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, wren);
    const body = { partner_division: [ev.women], partner: [gwen] };
    await post(ada, pathOf(ev), body);
    await post(ada, pathOf(ev), body);
    const rows = withDb((db) => db.prepare(
      `SELECT actor_type, actor_member_id, entity_type, entity_id, category, reason_text, metadata_json
         FROM audit_entries WHERE action_type = 'event.registration_partner_changed' AND entity_id = ?`,
    ).all(ev.id)) as Array<Record<string, unknown>>;
    expect(rows).toEqual([{
      actor_type: 'member', actor_member_id: ada, entity_type: 'event', entity_id: ev.id,
      category: 'events', reason_text: null,
      metadata_json: JSON.stringify({ registration_id: registrationOf(ev.id, ada).id, fields: ['partner'] }),
    }]);
  });

  // Defect caught: a second submit of the same choice mails again or reports
  // a change, or the page stays open once registration stops.
  it('takes a repeat as the first save, and closes when registration stops', async () => {
    const ev = seedEvent();
    await enterDoubles(ev, ada, null);
    const body = { partner_division: [ev.women], partner: [fay] };
    expect((await post(ada, pathOf(ev), body)).status).toBe(303);
    const outbox = () => (withDb((db) => db.prepare('SELECT COUNT(*) c FROM outbox_emails').get()) as { c: number }).c;
    const before = outbox();
    const again = await post(ada, pathOf(ev), body);
    expect(again.status).toBe(303);
    expect((await landedOn(ada, again)).text).toContain('form-success-banner');
    expect(outbox()).toBe(before);

    withDb((db) => db.prepare("UPDATE events SET registration_status = 'closed' WHERE id = ?").run(ev.id));
    expect((await get(ada, pathOf(ev))).status).toBe(303);
    expect((await get(ada, `/events/${ev.key}`)).text).not.toContain(`href="${pathOf(ev)}"`);
    const late = await post(ada, pathOf(ev), { partner_division: [ev.women], partner: [gwen] });
    // The form is gone once registration stops, so the refusal lands on the event page.
    expect(late.status).toBe(303);
    expect((await landedOn(ada, late)).text).toContain('form-error-banner');
    expect(partnerOf(ev, ada)).toBe(fay);
  });

  // Defect caught: the page opens for a member with no confirmed doubles
  // entry, letting them write a partner onto nothing.
  it('is not found for a member without a confirmed doubles entry', async () => {
    const ev = seedEvent();
    expect((await get(ada, pathOf(ev))).status).toBe(404);
    await post(ada, `/events/${ev.key}/register`, { registration_type: 'competitor', division: [ev.singles] });
    expect((await get(ada, pathOf(ev))).status).toBe(404);
    expect((await post(ada, pathOf(ev), { partner_division: [ev.women], partner: [wren] })).status).toBe(404);
    // A doubles entry still waiting for payment is not yet one the member can change.
    withDb((db) => {
      const p = insertRegistration(db, ev.id, gwen, { status: 'pending' });
      insertRegistrationDisciplineSelection(db, p, ev.women);
    });
    expect((await get(gwen, pathOf(ev))).status).toBe(404);
  });
});

describe('results upload', () => {
  // Defect caught: results are published, with nobody asked, for a doubles pair
  // whose partner's own registration named someone else.
  it('holds a row for an entry whose partner named someone else, and publishes the pair once they agree', async () => {
    const ev = seedEvent({ startInDays: -2 });
    const [adaReg, wrenReg] = withDb((db) => {
      const a = insertRegistration(db, ev.id, ada, { status: 'confirmed' });
      insertRegistrationDisciplineSelection(db, a, ev.women, { partner_member_id: wren });
      const w = insertRegistration(db, ev.id, wren, { status: 'confirmed' });
      const sel = insertRegistrationDisciplineSelection(db, w, ev.women, { partner_member_id: fay });
      return [a, sel];
    });
    expect(adaReg).toBeTruthy();
    const csv = "division,category,place,player,partner,score\nOpen Women's Doubles Footbag Net,,1,Member pr-ada,Member pr-wren,\n";
    const commit = () => request(createApp()).post(`/events/${ev.key}/results`).set('Cookie', cookieFor(olive))
      .field('results_text', csv).field('filename', 'results.csv').field('step', 'commit');
    const entries = () => (withDb((db) => db.prepare('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?').get(ev.id)) as { c: number }).c;
    expect((await commit()).status).toBe(422);
    expect(entries()).toBe(0);
    withDb((db) => db.prepare('UPDATE registration_discipline_selections SET partner_member_id = ? WHERE id = ?').run(ada, wrenReg));
    expect((await commit()).status).toBe(303);
    expect(entries()).toBe(1);
  });
});
