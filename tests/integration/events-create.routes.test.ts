/**
 * A member creating an event: the choice of free or sanctioned, each kind's own
 * form, the tier gates, the permanent event hashtag, and what a free event and
 * a sanctioned one each become.
 *
 * The contract: creating an event asks free or sanctioned first. A member
 * holding Tier 1 benefits creates a free event on a form asking only the
 * basics, which opens for registration at once, is listed publicly and mails
 * its organizer; its registration options are set later on the manage page.
 * Only a Tier 2 or Tier 3 member reaches the sanctioned form, whose event stays
 * a private draft carrying its fees until the sanction is approved. The event's
 * hashtag is #event_{year}_{slug}, made from the title when left blank, shown
 * back before anything is saved when the slug rule changes what was typed, and
 * never shared with another event. The creator becomes the event's organizer.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { flashCookieOf } from '../fixtures/flashCookie';
import { isoDaysFromNow } from '../fixtures/clock';
import { CREATED_EVENT_MESSAGES } from '../../src/lib/createdEventMessage';
import {
  createMemberAtTier,
  completeOnboarding,
  insertOnboardingTask,
  createTestSessionJwt,
  insertTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4961');

let createApp: Awaited<ReturnType<typeof importApp>>;

// Every created event is dated in one future year, so its hashtag is known.
const YEAR = String(new Date().getUTCFullYear() + 2);
const START = `${YEAR}-06-12`;
const END = `${YEAR}-06-14`;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function makeMember(id: string, tier: 'tier0' | 'tier1' | 'tier2'): string {
  return withDb((db) => {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier,
      memberOverrides: { display_name: `Member ${id}`, login_email: `${id}@example.com`, email_visibility: 'members' },
    });
    completeOnboarding(db, id);
    return id;
  });
}

function form(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    title: 'Beaver Open',
    description: 'Two days of net and freestyle.',
    start_date: START,
    end_date: END,
    city: 'Eugene',
    region: 'Oregon',
    country: 'United States',
    registration_deadline: '',
    tshirt_size_collected: '0',
    slug: '',
    competitor_fee: '',
    spectator_fee: '',
    ...overrides,
  };
}

async function create(memberId: string, body: Record<string, string>, kind: 'free' | 'sanctioned' = 'free') {
  return request(createApp()).post(`/events/create/${kind}`).set('Cookie', cookieFor(memberId)).type('form').send(body);
}

async function page(path: string, memberId: string) {
  return request(createApp()).get(path).set('Cookie', cookieFor(memberId));
}

interface EventRow {
  id: string; title: string; status: string; reg_opened_at: string | null; sanction_status: string;
  competitor_fee_cents: number | null; attendee_fee_cents: number | null; payment_enabled: number;
  tag_normalized: string; registration_deadline: string | null;
  is_tshirt_size_collected: number; is_attendee_registration_open: number;
}

function eventByTag(tag: string): EventRow | undefined {
  return withDb((db) => db.prepare(`
    SELECT e.id, e.title, e.status, e.reg_opened_at, e.sanction_status, e.competitor_fee_cents,
           e.attendee_fee_cents, e.payment_enabled, t.tag_normalized, e.registration_deadline,
           e.is_tshirt_size_collected, e.is_attendee_registration_open
      FROM events e JOIN tags t ON t.id = e.hashtag_tag_id
     WHERE t.tag_normalized = ?
  `).get(tag) as EventRow | undefined);
}

// Counts for one event, so a case is never thrown by another case's events.
function counts(eventTag: string, memberId: string) {
  return withDb((db) => {
    const eventId = (db.prepare(`SELECT e.id FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE t.tag_normalized = ?`).get(eventTag) as { id: string } | undefined)?.id ?? '';
    return {
      events: (db.prepare(`SELECT COUNT(*) c FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE t.tag_normalized = ?`).get(eventTag) as { c: number }).c,
      tags: (db.prepare(`SELECT COUNT(*) c FROM tags WHERE tag_normalized = ?`).get(eventTag) as { c: number }).c,
      audits: (db.prepare(`SELECT COUNT(*) c FROM audit_entries WHERE action_type = 'event.created' AND actor_member_id = ? AND entity_id = ?`).get(memberId, eventId) as { c: number }).c,
      mails: (db.prepare(`SELECT COUNT(*) c FROM outbox_emails WHERE template_key = 'event_created_confirmation' AND recipient_member_id = ? AND idempotency_key = ?`).get(memberId, `event-created:${eventId}:${memberId}`) as { c: number }).c,
    };
  });
}

// The success banner on the page a create lands on, as its organizer reads it.
async function bannerAfter(res: Awaited<ReturnType<typeof create>>, memberId: string): Promise<string> {
  const landed = await request(createApp()).get(res.headers.location)
    .set('Cookie', [cookieFor(memberId), flashCookieOf(res)].filter(Boolean).join('; '));
  return /form-success-banner[^>]*>([^<]*)</.exec(landed.text)?.[1] ?? '';
}

let tier0: string;
let tier1: string;
let tier2: string;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  tier0 = makeMember('ec-tier0', 'tier0');
  tier1 = makeMember('ec-tier1', 'tier1');
  tier2 = makeMember('ec-tier2', 'tier2');
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('who may create an event', () => {
  // Defect caught: a member without Tier 1 benefits reaches the form and
  // creates an event the story reserves for members holding them.
  it('refuses a member without Tier 1 benefits and offers the form to one with them', async () => {
    for (const path of ['/events/create', '/events/create/free']) {
      const refused = await page(path, tier0);
      expect(refused.status, path).toBe(403);
      expect(refused.text, path).not.toContain('name="title"');
    }

    const posted = await create(tier0, form({ title: 'Never Open', slug: 'never_open' }));
    expect(posted.status).toBe(403);
    expect(eventByTag(`#event_${YEAR}_never_open`)).toBeUndefined();

    const offered = await page('/events/create/free', tier1);
    expect(offered.status).toBe(200);
    expect(offered.text).toContain('action="/events/create/free"');
  });

  // Defect caught: the first step of creating an event shows a form before the
  // member has chosen free or sanctioned, which cannot be changed later, or
  // offers no way on to the free form.
  it('asks free or sanctioned before any form', async () => {
    const choice = await page('/events/create', tier1);
    expect(choice.status).toBe(200);
    expect(choice.text).not.toMatch(/<form[^>]*method="POST"[^>]*action="\/events\/create/);
    expect(choice.text).toContain('href="/events/create/free"');
  });

  // Defect caught: a signed-out visitor is shown the form instead of being
  // asked to log in.
  it('sends a signed-out visitor to log in', async () => {
    const res = await request(createApp()).get('/events/create');
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });

  // Defect caught: a Tier 1 member is offered, or can force, the sanctioned
  // path and with it registration fees, which need Tier 2 or Tier 3.
  it('offers and accepts the sanctioned path only from Tier 2 or Tier 3', async () => {
    expect((await page('/events/create', tier1)).text).not.toContain('href="/events/create/sanctioned"');
    expect((await page('/events/create', tier2)).text).toContain('href="/events/create/sanctioned"');

    const t1Form = await page('/events/create/sanctioned', tier1);
    expect(t1Form.status).toBe(403);
    expect(t1Form.text).not.toContain('name="title"');
    const t2Form = await page('/events/create/sanctioned', tier2);
    expect(t2Form.status).toBe(200);
    expect(t2Form.text).toContain('action="/events/create/sanctioned"');

    const forced = await create(tier1, form({ slug: 'forced_sanction', competitor_fee: '20' }), 'sanctioned');
    expect(forced.status).toBe(403);
    expect(eventByTag(`#event_${YEAR}_forced_sanction`)).toBeUndefined();
  });

  // Defect caught: the page asks for a tier by a name the member's own profile
  // and badge never use, so they cannot tell whether they hold it.
  it('names the tiers it asks for as every other page names them', async () => {
    const { TIER_NAMES } = await import('../../src/lib/tierNames');
    expect((await page('/events/create', tier1)).text)
      .toContain(`takes ${TIER_NAMES.tier2} or ${TIER_NAMES.tier3}.`);
  });
});

describe('what each form asks', () => {
  const ADVANCED = ['competitor_fee', 'spectator_fee', 'is_worlds', 'registration_deadline', 'tshirt_size_collected', 'attendee_registration_open'];

  // Defect caught: an organizer of a free event is asked for fees, the Worlds
  // tick or registration options they do not need, so the short form is
  // cluttered again; or the sanctioned form loses one of them, so a sanctioned
  // event cannot carry its fees or be marked as the Worlds.
  it('leaves the advanced fields off the free form and keeps every one on the sanctioned form', async () => {
    const free = (await page('/events/create/free', tier2)).text;
    const sanctioned = (await page('/events/create/sanctioned', tier2)).text;
    for (const field of ADVANCED) {
      expect(free, `free form asks ${field}`).not.toContain(`name="${field}"`);
      expect(sanctioned, `sanctioned form lacks ${field}`).toContain(`name="${field}"`);
    }
    for (const field of ['title', 'start_date', 'city', 'country', 'slug', 'cover_photo']) {
      expect(free, `free form lacks ${field}`).toContain(`name="${field}"`);
    }
  });

  // Defect caught: a hand-made post to the free form sets the options the form
  // does not ask, so a free event carries a deadline, t-shirt sizes or the
  // Worlds hashtag its organizer never chose there.
  it('creates a free event with none of the advanced options, whatever is posted', async () => {
    const res = await create(tier1, form({
      title: 'Plain Jam', slug: '', country: 'Japan', is_worlds: '1',
      registration_deadline: `${YEAR}-06-01`, tshirt_size_collected: '1', attendee_registration_open: '1',
    }));
    expect(res.status).toBe(303);
    expect(eventByTag(`#event_${YEAR}_worlds_japan`)).toBeUndefined();
    const event = eventByTag(`#event_${YEAR}_plain_jam`)!;
    expect(event.registration_deadline).toBeNull();
    expect(event.is_tshirt_size_collected).toBe(0);
    expect(event.is_attendee_registration_open).toBe(0);
  });

  // Defect caught: a free event's organizer can no longer set the options the
  // free form leaves out, because the manage page lost them too.
  it('still offers a free event its registration options on the manage page', async () => {
    await create(tier1, form({ title: 'Options Later Jam', slug: 'options_later_jam' }));
    const manage = (await page(`/events/event_${YEAR}_options_later_jam/manage`, tier1)).text;
    for (const field of ['registration_deadline', 'tshirt_size_collected', 'attendee_registration_open']) {
      expect(manage, field).toContain(`name="${field}"`);
    }
  });
});

describe('a free event', () => {
  // Defect caught: a free event is left in draft, invisible and closed to
  // registration, or opens without its tag, its organizer or its notice.
  it('opens for registration with its hashtag, its organizer, an audit row and a notice', async () => {
    const res = await create(tier1, form({ title: 'Beaver Open', slug: 'beaver_open' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/events/event_${YEAR}_beaver_open/manage`);

    const event = eventByTag(`#event_${YEAR}_beaver_open`)!;
    expect(event.status).toBe('reg_open');
    expect(event.reg_opened_at).not.toBeNull();
    expect(event.sanction_status).toBe('none');
    expect(event.competitor_fee_cents).toBeNull();

    const organizers = withDb((db) => db.prepare('SELECT member_id, role FROM event_organizers WHERE event_id = ?').all(event.id));
    expect(organizers).toEqual([{ member_id: tier1, role: 'organizer' }]);
    expect(counts(`#event_${YEAR}_beaver_open`, tier1)).toMatchObject({ audits: 1, mails: 1 });

    const publicPage = await request(createApp()).get(`/events/event_${YEAR}_beaver_open`);
    expect(publicPage.status).toBe(200);
    expect(publicPage.text).toContain('Beaver Open');
    const landing = await request(createApp()).get('/events');
    expect(landing.text).toContain(`href="/events/event_${YEAR}_beaver_open"`);

    const manage = await request(createApp()).get(res.headers.location)
      .set('Cookie', [cookieFor(tier1), flashCookieOf(res)].filter(Boolean).join('; '));
    expect(manage.status).toBe(200);
    // Defect caught: a new organizer is never shown the hashtag their event's
    // photos fill its gallery under.
    expect(manage.text).toMatch(new RegExp(`form-success-banner[^>]*>[^<]*#event_${YEAR}_beaver_open[^<]*<`));
  });

  // Defect caught: a fee typed on a free event is stored, so an event that
  // was never sanctioned carries a charge.
  it('carries no fee even when one is posted', async () => {
    await create(tier1, form({ title: 'No Fee Jam', slug: 'no_fee_jam', competitor_fee: '15' }));
    expect(eventByTag(`#event_${YEAR}_no_fee_jam`)!.competitor_fee_cents).toBeNull();
  });

  // Defect caught: fields the form does not carry, posted anyway, set the
  // event's status or switch on payment.
  it('ignores posted fields the form does not carry', async () => {
    await create(tier1, form({ title: 'Overpost Cup', slug: 'overpost_cup', status: 'completed', payment_enabled: '1', sanction_status: 'approved' }));
    const event = eventByTag(`#event_${YEAR}_overpost_cup`)!;
    expect(event.status).toBe('reg_open');
    expect(event.payment_enabled).toBe(0);
    expect(event.sanction_status).toBe('none');
  });

  // Defect caught: an organizer recording an event that has already been held
  // is told it is open for registration and listed as upcoming, when it is
  // neither.
  it('says an event whose last day has passed is over, the same on a repeated submit', async () => {
    const past = isoDaysFromNow(-9).slice(0, 10);
    const lastDay = isoDaysFromNow(-7).slice(0, 10);
    const tag = `#event_${past.slice(0, 4)}_long_gone_jam`;
    const body = form({ title: 'Long Gone Jam', slug: 'long_gone_jam', start_date: past, end_date: lastDay });
    const first = await create(tier1, body);
    expect(first.status).toBe(303);
    expect(eventByTag(tag)).toBeDefined();
    expect(await bannerAfter(first, tier1)).toContain(CREATED_EVENT_MESSAGES.over);
    expect((await request(createApp()).get('/events')).text).not.toContain('Long Gone Jam');

    const second = await create(tier1, body);
    expect(await bannerAfter(second, tier1)).toBe(await bannerAfter(first, tier1));

    const ahead = await create(tier1, form({ title: 'Still Ahead Jam', slug: 'still_ahead_jam' }));
    expect(await bannerAfter(ahead, tier1)).toContain(CREATED_EVENT_MESSAGES.open);
  });
});

describe('a sanctioned event', () => {
  // Defect caught: an organizer who presses Create twice is told their private
  // draft is public and open for registration.
  it('answers a repeated submit with the draft message the first one gave', async () => {
    const body = form({ title: 'Draft Twice Classic', slug: 'draft_twice_classic', competitor_fee: '20' });
    const first = await bannerAfter(await create(tier2, body, 'sanctioned'), tier2);
    const second = await bannerAfter(await create(tier2, body, 'sanctioned'), tier2);
    expect(first).toContain(CREATED_EVENT_MESSAGES.draft);
    expect(second).toBe(first);
  });

  // Defect caught: an event waiting on its sanction is published, mailed as
  // open, or loses the fees its sanction request is about.
  it('stays a private draft carrying its fees, and mails nobody', async () => {
    const res = await create(tier2, form({
      title: 'Sanctioned Classic', slug: 'sanctioned_classic',
      competitor_fee: '25.50', spectator_fee: '5',
    }), 'sanctioned');
    expect(res.status).toBe(303);
    const event = eventByTag(`#event_${YEAR}_sanctioned_classic`)!;
    expect(event.status).toBe('draft');
    expect(event.reg_opened_at).toBeNull();
    expect(event.competitor_fee_cents).toBe(2550);
    expect(event.attendee_fee_cents).toBe(500);
    expect(counts(`#event_${YEAR}_sanctioned_classic`, tier2)).toMatchObject({ audits: 1, mails: 0 });

    expect((await request(createApp()).get(`/events/event_${YEAR}_sanctioned_classic`)).status).toBe(404);
    expect((await request(createApp()).get('/events')).text).not.toContain(`/events/event_${YEAR}_sanctioned_classic`);
    const manage = await request(createApp()).get(`/events/event_${YEAR}_sanctioned_classic/manage`).set('Cookie', cookieFor(tier2));
    expect(manage.status).toBe(200);
  });
});

describe('the event hashtag', () => {
  // Defect caught: a blank hashtag is made from a title with some of its letters
  // dropped, fixing a permanent hashtag that is not the event's name.
  it('asks for a hashtag when the title holds letters with no a to z form', async () => {
    const title = 'Osaka 大阪 Open';
    const stored = () => withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM events WHERE title = ?').get(title) as { n: number }).n;
    const refused = await create(tier1, form({ title, country: 'Japan', region: '', slug: '' }));
    expect(refused.status).toBe(422);
    expect(stored()).toBe(0);
    const made = await create(tier1, form({ title, country: 'Japan', region: '', slug: 'osaka_open' }));
    expect(made.status).toBe(303);
    expect(stored()).toBe(1);
  });

  // Defect caught: a blank hashtag field makes no tag, or a tag that repeats
  // the year the hashtag already carries.
  it('is made from the title, without its year, when left blank', async () => {
    await create(tier1, form({ title: `Willamette Shred ${YEAR}`, slug: '' }));
    expect(eventByTag(`#event_${YEAR}_willamette_shred`)).toBeDefined();
  });

  // Defect caught: an event ticked as the World Footbag Championships and sent
  // without a typed hashtag gets one from its title, outside the standard form
  // players tag their media with; or one typed outside that form is saved, and
  // the form shown back loses the tick.
  it('gives a ticked Worlds the standard worlds and host country form, and refuses another', async () => {
    await create(tier2, form({ title: `World Footbag Championships ${YEAR}`, country: 'Japan', is_worlds: '1', slug: '' }), 'sanctioned');
    expect(eventByTag(`#event_${YEAR}_worlds_japan`)).toBeDefined();

    const refused = await create(tier2, form({ title: 'Mundial', country: 'Japan', is_worlds: '1', slug: 'japan_worlds' }), 'sanctioned');
    expect(refused.status).toBe(422);
    expect(eventByTag(`#event_${YEAR}_japan_worlds`)).toBeUndefined();
    expect(refused.text).toMatch(/class="form-field-error"/);
    expect(refused.text).toMatch(/id="is_worlds" name="is_worlds" value="1" checked/);
    // The tick comes before the fields the hashtag is made from, rather than
    // down in the hashtag card where it is found only after the default.
    expect(refused.text.indexOf('id="is_worlds"')).toBeGreaterThan(-1);
    expect(refused.text.indexOf('id="is_worlds"')).toBeLessThan(refused.text.indexOf('id="title"'));

    const corrected = await create(tier2, form({ title: 'Mundial', country: 'Japan', is_worlds: '1', slug: 'worlds_japan_online' }), 'sanctioned');
    expect(corrected.status).toBe(303);
    expect(eventByTag(`#event_${YEAR}_worlds_japan_online`)).toBeDefined();
  });

  // Defect caught: an event whose title only mentions the Worlds is held to
  // the Worlds form or given the Worlds hashtag without being ticked.
  it('leaves an unticked event to its title, whatever it says', async () => {
    const res = await create(tier1, form({ title: 'Road to Worlds Jam', country: 'Japan', is_worlds: '0', slug: '' }));
    expect(res.status).toBe(303);
    expect(eventByTag(`#event_${YEAR}_road_to_worlds_jam`)).toBeDefined();
  });

  // Defect caught: a typed hashtag the slug rule changes is saved without the
  // creator seeing what it became, though it can never be changed after.
  it('shows a changed slug back before saving, and the page as rendered then saves it', async () => {
    const shown = await create(tier1, form({ title: 'Zürich Jam', slug: 'Zürich Jam' }));
    expect(shown.status).toBe(422);
    expect(eventByTag(`#event_${YEAR}_zurich_jam`)).toBeUndefined();
    expect(shown.text).toContain('value="zurich_jam"');

    const saved = await create(tier1, form({ title: 'Zürich Jam', slug: 'zurich_jam' }));
    expect(saved.status).toBe(303);
    expect(eventByTag(`#event_${YEAR}_zurich_jam`)).toBeDefined();
  });

  // Defect caught: a creator who pastes the whole hashtag into the field, which
  // holds only the part after the year, gets a permanent hashtag that repeats
  // #event_ and the year (#event_2028_event_2028_...).
  it('takes a pasted whole hashtag as its part after the year, shown back before saving', async () => {
    const shown = await create(tier1, form({ title: 'Pasted Jam', slug: `#Event_${YEAR}_pasted_jam` }));
    expect(shown.status).toBe(422);
    expect(shown.text).toContain('value="pasted_jam"');
    expect(withDb((db) => (db.prepare(`SELECT COUNT(*) c FROM tags WHERE tag_normalized LIKE ?`).get(`%event_${YEAR}_event_%`) as { c: number }).c)).toBe(0);

    const saved = await create(tier1, form({ title: 'Pasted Jam', slug: 'pasted_jam' }));
    expect(saved.status).toBe(303);
    expect(eventByTag(`#event_${YEAR}_pasted_jam`)).toBeDefined();
  });

  // Defect caught: the form shows a bare text box, so the creator cannot see
  // that #event_ and the year are fixed and types them in again; or the shown
  // year is not the first day's, so the hashtag shown is not the one saved.
  it('shows the fixed #event_ and year beside the field, the year from the first day once given', async () => {
    const blank = await page('/events/create/free', tier1);
    expect(blank.text).toMatch(/data-event-slug-prefix>#event_YYYY_</);
    const reshown = await create(tier1, form({ title: '', slug: 'prefix_year' }));
    expect(reshown.status).toBe(422);
    expect(reshown.text).toContain(`data-event-slug-prefix>#event_${YEAR}_<`);
  });

  // Defect caught: a second event takes a hashtag another already holds, or
  // the refusal leaves the creator no way forward.
  it('refuses a hashtag that is taken and suggests adding the city', async () => {
    withDb((db) => insertTag(db, { tag_normalized: `#event_${YEAR}_taken_open`, standard_type: 'event' }));
    const res = await create(tier1, form({ title: 'Taken Open', slug: 'taken_open', city: 'Bend' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain(`#event_${YEAR}_taken_open_bend`);
    expect(eventByTag(`#event_${YEAR}_taken_open`)).toBeUndefined();
  });

  // Defect caught: a double click creates a second event, a second tag or a
  // second notice, or answers the creator's own repeat as a collision.
  it('answers a repeated submit with the first outcome and writes nothing more', async () => {
    const body = form({ title: 'Twice Open', slug: 'twice_open' });
    const first = await create(tier1, body);
    const before = counts(`#event_${YEAR}_twice_open`, tier1);
    const second = await create(tier1, body);
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(counts(`#event_${YEAR}_twice_open`, tier1)).toEqual(before);
  });

  // Defect caught: another member submitting the same hashtag is told their
  // event was created, because someone else's event is read as their repeat.
  it('treats the same form from another member as a taken hashtag', async () => {
    const body = form({ title: 'Twice Open', slug: 'twice_open' });
    const other = await create(tier2, body);
    expect(other.status).toBe(422);
  });
});

describe('invalid input', () => {
  // Defect caught: an event is created with no title or city, ending before
  // it starts, closing registration after it ends, or with an unreadable fee.
  it('refuses each invalid field and creates nothing', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ title: '', slug: 'invalid_a' }, 'title'],
      [{ city: '', slug: 'invalid_b' }, 'city'],
      [{ end_date: `${YEAR}-06-01`, slug: 'invalid_c' }, 'end_date'],
      [{ country: 'Atlantis', slug: 'invalid_e' }, 'country'],
    ];
    for (const [overrides, field] of cases) {
      const res = await create(tier1, form(overrides));
      expect(res.status, `field ${field}`).toBe(422);
      expect(eventByTag(`#event_${YEAR}_${overrides.slug}`), `field ${field}`).toBeUndefined();
    }
    // The deadline and the fees are asked only on the sanctioned form.
    const sanctionedCases: Array<[Record<string, string>, string]> = [
      [{ registration_deadline: `${YEAR}-07-01`, slug: 'invalid_d' }, 'registration_deadline'],
      [{ competitor_fee: 'twenty', slug: 'invalid_fee' }, 'competitor_fee'],
    ];
    for (const [overrides, field] of sanctionedCases) {
      const res = await create(tier2, form(overrides), 'sanctioned');
      expect(res.status, `field ${field}`).toBe(422);
      expect(res.text, `field ${field}`).toContain('action="/events/create/sanctioned"');
      expect(eventByTag(`#event_${YEAR}_${overrides.slug}`), `field ${field}`).toBeUndefined();
    }
  });

  // Defect caught: markup typed into the title is stored and later rendered
  // as live HTML on the public event page. The shared text cleaner removes
  // the tags and keeps their text.
  it('stores a title with its markup tags removed', async () => {
    await create(tier1, form({ title: '<script>alert(1)</script>Markup Cup', slug: 'markup_cup' }));
    expect(eventByTag(`#event_${YEAR}_markup_cup`)!.title).toBe('alert(1)Markup Cup');
  });
});

describe('the way in from the events landing page', () => {
  const landingFor = async (memberId?: string) => {
    const req = request(createApp()).get('/events');
    return (memberId ? req.set('Cookie', cookieFor(memberId)) : req).then((r) => r.text);
  };

  // Defect caught: an organizer finds no way to create an event from the
  // events page, or finds it after every upcoming event instead of first.
  it('leads the upcoming events with a create button for a member with Tier 1 benefits', async () => {
    await create(tier1, form({ title: 'Landing Order Open', slug: 'landing_order_open' }));
    const html = await landingFor(tier1);
    const createAt = html.indexOf('href="/events/create"');
    const eventAt = html.indexOf(`href="/events/event_${YEAR}_landing_order_open"`);
    expect(createAt).toBeGreaterThan(-1);
    expect(eventAt).toBeGreaterThan(createAt);
  });

  // Defect caught: a visitor is shown a create button only members with Tier 1
  // benefits may use.
  it('shows a visitor no create button', async () => {
    expect(await landingFor()).not.toContain('href="/events/create"');
  });

  // Defect caught: an organizer whose upcoming event was listed on the old
  // footbag.org calendar is never told it did not carry over, whichever
  // branch of the organizer card they see.
  it('tells every reader of the organizer card that old-calendar events must be created again', async () => {
    for (const viewer of [undefined, tier0, tier1]) {
      const html = await landingFor(viewer);
      const card = html.match(/<article[^>]*data-organizer-card[\s\S]*?<\/article>/)?.[0] ?? '';
      expect(card, `viewer ${viewer ?? 'visitor'}`).toMatch(/<p data-legacy-calendar-note>\s*<strong>\S/);
    }
  });

  // Defect caught: a member without Tier 1 benefits is handed a button the
  // create route then refuses, instead of being told what unlocks it.
  it('shows a member without Tier 1 benefits the upgrade in place of the create button', async () => {
    const html = await landingFor(tier0);
    expect(html).not.toContain('href="/events/create"');
    expect(html).toContain('href="/members/ec_tier0#membership"');
    expect(await landingFor(tier1)).not.toContain('href="/members/ec_tier1#membership"');
  });

  // Defect caught: a registrant still onboarding is handed a create button that
  // only sends them back into the signup wizard, or an upgrade button meant for
  // a member.
  it('shows a registrant still onboarding no create button and no other action in its place', async () => {
    const registrant = withDb((db) => {
      createMemberAtTier(db, {
        id: 'ec-onboarding', slug: 'ec_onboarding', tier: 'tier0',
        memberOverrides: {
          display_name: 'Member ec-onboarding', login_email: 'ec-onboarding@example.com', onboarding: 'none' as const,
        },
      });
      // Signup's last step still open: signed in, not yet a member.
      insertOnboardingTask(db, 'ec-onboarding', 'personal_details', 'completed');
      insertOnboardingTask(db, 'ec-onboarding', 'legacy_claim', 'completed');
      insertOnboardingTask(db, 'ec-onboarding', 'club_affiliations', 'pending');
      return 'ec-onboarding';
    });
    // The create route itself sends this registrant into the wizard, so a
    // button to it would only bounce them there.
    const direct = await request(createApp()).get('/events/create').set('Cookie', cookieFor(registrant));
    expect(direct.status).toBe(303);
    expect(direct.headers.location).toBe('/register/wizard/club_affiliations');
    const html = await landingFor(registrant);
    expect(html).not.toContain('href="/events/create"');
    const card = html.match(/<article[^>]*data-organizer-card[\s\S]*?<\/article>/)?.[0] ?? '';
    expect(card).not.toBe('');
    expect(card).not.toContain('class="btn');
  });
});
