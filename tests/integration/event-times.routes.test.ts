/**
 * An event's start time, end time and time zone, from the form to the page and
 * the emails, and what the event's own date decides.
 *
 * The contract: every time is optional and local to the zone the organizer
 * chooses, so a time without a zone is refused. The event page and the
 * registration emails show each time with its zone and the UTC time, naming the
 * UTC date where it differs; an event with no times shows neither line. Results,
 * the deadline they are due by and "Event Not Held" follow the date where the
 * event is, or the UTC date when it names no zone.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createMemberAtTier, completeOnboarding, createTestSessionJwt, insertMember, insertEvent, insertEventOrganizer,
  insertDiscipline, insertRegistration,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4871');

let createApp: Awaited<ReturnType<typeof importApp>>;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

const cookieFor = (memberId: string, role?: 'admin'): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId, ...(role ? { role } : {}) })}`;

let olive = '';
const adam = 'times-admin';

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  olive = withDb((db) => {
    createMemberAtTier(db, {
      id: 'times-olive', slug: 'times_olive', tier: 'tier1',
      memberOverrides: { display_name: 'Olive Times', login_email: 'olive@example.com', email_visibility: 'members' },
    });
    completeOnboarding(db, 'times-olive');
    insertMember(db, { id: adam, slug: 'times_admin', login_email: 'adam@example.com', is_admin: 1 });
    return 'times-olive';
  });
});

afterEach(() => { vi.useRealTimers(); });
afterAll(() => cleanupTestDb(dbPath));

const form = (overrides: Record<string, string> = {}): Record<string, string> => ({
  title: 'Dawn Open', description: 'Net all day.', start_date: '2071-01-09', end_date: '2071-01-10',
  start_time: '', end_time: '', time_zone: '',
  city: 'Auckland', region: '', country: 'New Zealand', slug: '', ...overrides,
});

const post = (path: string, body: Record<string, string>, cookie = cookieFor(olive)) =>
  request(createApp()).post(path).set('Cookie', cookie).type('form').send(body);
const get = (path: string, cookie?: string) => {
  const req = request(createApp()).get(path);
  return cookie ? req.set('Cookie', cookie) : req;
};

interface Times { id: string; start_time: string | null; end_time: string | null; time_zone: string | null }
const stored = (tag: string): Times | undefined => withDb((db) => db.prepare(`
  SELECT e.id, e.start_time, e.end_time, e.time_zone
    FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE t.tag_normalized = ?`).get(tag) as Times | undefined);

function seed(o: Parameters<typeof insertEvent>[1]): { id: string; tag: string; base: string; record: string } {
  return withDb((db) => {
    const id = insertEvent(db, { status: 'reg_open', ...o });
    insertEventOrganizer(db, id, olive);
    const { tag } = db.prepare(
      'SELECT t.tag_normalized AS tag FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?',
    ).get(id) as { tag: string };
    return { id, tag, base: `/events/${tag.slice(1)}`, record: `/admin/events/${id}` };
  });
}

describe('entering an event’s times', () => {
  // Defect caught: a time is dropped on the way to the page, is shown with no
  // zone, or shows a UTC time with no hint that it falls on another date.
  it('stores them on creation and shows each with its zone and UTC', async () => {
    const res = await post('/events/create/free', form({
      start_time: '09:00', end_time: '17:30', time_zone: 'Pacific/Auckland',
    }));
    expect(res.status).toBe(303);
    expect(stored('#event_2071_dawn_open')).toMatchObject({
      start_time: '09:00', end_time: '17:30', time_zone: 'Pacific/Auckland',
    });
    const page = await get('/events/event_2071_dawn_open');
    // New Zealand is 13 hours ahead of UTC in January.
    expect(page.text).toContain('Starts: 9 January 2071, 9:00 am NZT (8:00 pm UTC, 8 January 2071)');
    expect(page.text).toContain('Ends: 10 January 2071, 5:30 pm NZT (4:30 am UTC)');
  });

  // Defect caught: an event with no times, as every imported one is, shows an
  // empty line or stops being creatable.
  it('leaves an event with no times showing its dates alone', async () => {
    expect((await post('/events/create/free', form({ title: 'Quiet Open' }))).status).toBe(303);
    expect(stored('#event_2071_quiet_open')).toMatchObject({ start_time: null, end_time: null, time_zone: null });
    const page = await get('/events/event_2071_quiet_open');
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('id="event-times"');
  });

  // Defect caught: a time is stored that no reader could place, or a refusal
  // costs the organizer what they had typed.
  it('refuses a time with no zone, keeps what was typed, and takes the corrected form', async () => {
    const res = await post('/events/create/free', form({ title: 'Zoneless Open', start_time: '09:00' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Choose the time zone for these times.');
    expect(res.text).toMatch(/name="start_time" value="09:00"/);
    expect(res.text).toContain('<option value="Pacific/Auckland">');
    expect(stored('#event_2071_zoneless_open')).toBeUndefined();
    const fixed = await post('/events/create/free', form({
      title: 'Zoneless Open', start_time: '09:00', time_zone: 'Pacific/Auckland',
    }));
    expect(fixed.status).toBe(303);
  });

  // Defect caught: a one-day event ends before it starts, or the same check
  // wrongly refuses an event whose last day simply finishes early.
  it('compares the two times only on a one-day event', async () => {
    const times = { start_time: '14:00', end_time: '11:00', time_zone: 'Asia/Tokyo' };
    const oneDay = await post('/events/create/free', form({ title: 'Short Open', end_date: '', ...times }));
    expect(oneDay.status).toBe(422);
    expect(oneDay.text).toContain('The end time must be after the start time.');
    expect((await post('/events/create/free', form({ title: 'Short Open', ...times }))).status).toBe(303);
  });

  // Defect caught: a value no form offers reaches the row and then breaks the
  // event's page when the zone or time cannot be read.
  it.each([
    ['an unknown zone', { start_time: '09:00', time_zone: 'Mars/Olympus' }],
    ['an unreadable time', { start_time: '25:00', time_zone: 'Asia/Tokyo' }],
    ['a time as markup', { end_time: '<b>9</b>', time_zone: 'Asia/Tokyo' }],
  ])('refuses %s', async (_label, bad) => {
    const res = await post('/events/create/free', form({ title: 'Crafted Open', ...bad }));
    expect(res.status).toBe(422);
    expect(stored('#event_2071_crafted_open')).toBeUndefined();
  });

  // Defect caught: a second submit that changed only the time is told it
  // succeeded while the first submit's time stays.
  it('treats a resubmission as a repeat only when the times match too', async () => {
    const body = form({ title: 'Twice Open', start_time: '09:00', time_zone: 'Pacific/Auckland' });
    expect((await post('/events/create/free', body)).status).toBe(303);
    expect((await post('/events/create/free', body)).status).toBe(303);
    expect((await post('/events/create/free', { ...body, start_time: '10:00' })).status).toBe(422);
    expect(stored('#event_2071_twice_open')!.start_time).toBe('09:00');
  });
});

describe('changing an event’s times', () => {
  const audits = (id: string, action: string) => withDb((db) => db.prepare(
    'SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
  ).all(id, action) as Array<{ metadata_json: string }>).map((r) => JSON.parse(r.metadata_json).changes);

  // Defect caught: an organizer cannot take a time back off, or the change
  // leaves no before value for a co-organizer to recover it from.
  it('lets an organizer change and remove them, recording each before and after', async () => {
    const ev = seed({
      title: 'Moved Open', start_date: '2071-03-01', end_date: '2071-03-02',
      start_time: '09:00', time_zone: 'Asia/Tokyo',
    });
    const manage = await get(`${ev.base}/manage`, cookieFor(olive));
    expect(manage.text).toMatch(/name="start_time" value="09:00"/);
    expect(manage.text).toContain('<option value="Asia/Tokyo" selected>');

    const res = await post(`${ev.base}/edit`, form({ title: 'Moved Open', start_date: '2071-03-01', end_date: '2071-03-02' }));
    expect(res.status).toBe(303);
    expect(stored(ev.tag)).toMatchObject({ start_time: null, end_time: null, time_zone: null });
    expect(audits(ev.id, 'event.details_edited')[0]).toMatchObject({
      start_time: { before: '09:00', after: null }, time_zone: { before: 'Asia/Tokyo', after: null },
    });
  });

  // Defect caught: the confirm step drops the times, so an administrator's
  // correction of something else wipes them, or clearing the description does.
  it('carries them through an administrator’s confirm step and a cleared description', async () => {
    const ev = seed({ title: 'Kept Open', start_date: '2071-04-01', end_date: '2071-04-01' });
    const body = {
      ...form({
        title: 'Kept Open', start_date: '2071-04-01', end_date: '2071-04-01',
        start_time: '10:15', end_time: '16:00', time_zone: 'America/Los_Angeles',
      }),
      reason: 'Organizer asked by email', sanction_state: '',
    };
    const preview = await post(`${ev.record}/details`, body, cookieFor(adam, 'admin'));
    expect(preview.status).toBe(200);
    // The confirm form posts only what the preview rendered.
    const hidden = Object.fromEntries(
      [...preview.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]),
    );
    expect((await post(`${ev.record}/details/confirm`, hidden, cookieFor(adam, 'admin'))).status).toBe(303);
    const times = { start_time: '10:15', end_time: '16:00', time_zone: 'America/Los_Angeles' };
    expect(stored(ev.tag)).toMatchObject(times);
    const cleared = await post(`${ev.record}/description/clear/confirm`, { reason: 'Spam' }, cookieFor(adam, 'admin'));
    expect(cleared.status).toBe(303);
    expect(stored(ev.tag)).toMatchObject(times);
  });
});

describe('an administrator’s correction form', () => {
  // Defect caught: a field the form does not show is posted as empty, so
  // correcting the start time also removes the registration deadline and turns
  // off the t-shirt question and spectator registration.
  it('changes only the field the administrator changed', async () => {
    const kept = { registration_deadline: '2071-05-20', is_tshirt_size_collected: 1 as const, is_attendee_registration_open: 1 as const };
    const ev = seed({
      title: 'Whole Open', start_date: '2071-06-01', end_date: '2071-06-02', time_zone: 'Asia/Tokyo', start_time: '09:00', ...kept,
    });
    const page = (await get(ev.record, cookieFor(adam, 'admin'))).text;
    const start = page.indexOf(`<form method="POST" action="${ev.record}/details"`);
    expect(start).toBeGreaterThan(0);
    const markup = page.slice(start, page.indexOf('</form>', start));
    // What a browser would post: every rendered control, a later one of the
    // same name (the ticked box after its hidden 0) replacing the earlier.
    const posted: Record<string, string> = {};
    for (const [tag] of markup.matchAll(/<input[^>]*>/g)) {
      const name = /name="([^"]+)"/.exec(tag)?.[1];
      if (name && (!tag.includes('type="checkbox"') || tag.includes(' checked'))) posted[name] = /value="([^"]*)"/.exec(tag)?.[1] ?? '';
    }
    for (const [, name, body] of markup.matchAll(/<select[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
      posted[name] = /value="([^"]*)"[^>]*selected/.exec(body)?.[1] ?? '';
    }
    for (const [, name, body] of markup.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) posted[name] = body;

    const res = await post(`${ev.record}/details/confirm`, { ...posted, start_time: '10:00', reason: 'Asked by email' }, cookieFor(adam, 'admin'));
    expect(res.status).toBe(303);
    const row = withDb((db) => db.prepare(
      'SELECT registration_deadline, is_tshirt_size_collected, is_attendee_registration_open, start_time FROM events WHERE id = ?',
    ).get(ev.id));
    expect(row).toEqual({ ...kept, start_time: '10:00' });
  });
});

describe('the registration email', () => {
  // Defect caught: a registrant is told the dates but not the time, or gets an
  // empty "Starts:" line for an event that gave none.
  it('gives the times when the event has them, and no line when it has none', async () => {
    const bodyFor = async (o: Parameters<typeof insertEvent>[1]): Promise<string> => {
      const ev = seed({ start_date: '2071-07-10', end_date: '2071-07-10', ...o });
      const division = withDb((db) => insertDiscipline(db, ev.id, {
        name: 'Open Singles Net', discipline_category: 'net', team_type: 'singles', gender_eligibility: 'open', division_class: 'open',
      }));
      expect((await post(`${ev.base}/register`, { registration_type: 'competitor', division })).status).toBe(303);
      return withDb((db) => (db.prepare(`
        SELECT o.body_text FROM outbox_emails o JOIN registrations r ON o.idempotency_key LIKE 'event-registration:' || r.id || ':%'
         WHERE o.template_key = 'event_registration_confirmed' AND r.event_id = ?`).get(ev.id) as { body_text: string }).body_text);
    };
    // California is 7 hours behind UTC in July.
    const timed = await bodyFor({ title: 'Mailed Open', start_time: '09:00', time_zone: 'America/Los_Angeles' });
    expect(timed).toContain('Starts: 10 July 2071, 9:00 am PT (4:00 pm UTC)');
    expect(timed).not.toContain('Ends:');
    expect(await bodyFor({ title: 'Untimed Open' })).not.toContain('Starts:');
  });
});

describe('the date where the event is', () => {
  // The clock is frozen at an hour of today when the place is on another date.
  function freezeAt(hour: string): { yesterday: string; today: string; tomorrow: string } {
    const today = new Date().toISOString().slice(0, 10);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${today}T${hour}:00.000Z`));
    const shift = (days: number): string => new Date(Date.parse(`${today}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
    return { yesterday: shift(-1), today, tomorrow: shift(1) };
  }
  const resultsOffered = async (base: string): Promise<boolean> =>
    (await get(`${base}/manage`, cookieFor(olive))).text.includes(`href="${base}/results"`);
  const notHeldOffered = async (base: string): Promise<boolean> =>
    (await get(`${base}/manage`, cookieFor(olive))).text.includes(`href="${base}/not-held"`);

  // Defect caught: a New Zealand organizer whose last day has begun is refused
  // until UTC catches up.
  it('is already tomorrow in New Zealand at 14:00 UTC', async () => {
    const { today, tomorrow } = freezeAt('14:00');
    const zone = { time_zone: 'Pacific/Auckland' };
    const on = (day: string) => ({ start_date: day, end_date: day });
    expect(await resultsOffered(seed({ ...on(tomorrow), ...zone }).base)).toBe(true);
    expect(await resultsOffered(seed(on(tomorrow)).base)).toBe(false);
    expect(await notHeldOffered(seed({ ...on(today), ...zone }).base)).toBe(true);
    expect(await notHeldOffered(seed(on(today)).base)).toBe(false);
  });

  // Defect caught: a Californian event is treated as begun, or its registration
  // as closed, while it is still the evening before there.
  it('is still yesterday in California at 05:00 UTC', async () => {
    const { yesterday, today, tomorrow } = freezeAt('05:00');
    const zone = { time_zone: 'America/Los_Angeles' };
    expect(await resultsOffered(seed({ start_date: today, end_date: today, ...zone }).base)).toBe(false);
    expect(await resultsOffered(seed({ start_date: today, end_date: today }).base)).toBe(true);

    const deadline = { start_date: tomorrow, end_date: tomorrow, registration_deadline: yesterday, is_attendee_registration_open: 1 as const };
    const canRegister = async (base: string): Promise<boolean> =>
      (await get(base, cookieFor(olive))).text.includes(`${base}/register`);
    expect(await canRegister(seed({ ...deadline, ...zone }).base)).toBe(true);
    expect(await canRegister(seed(deadline).base)).toBe(false);
  });

  // Defect caught: an organizer in California is asked for results while the last
  // day is still running there, or one in New Zealand is not asked until UTC
  // catches up.
  it.each([
    ['14:00', 'Pacific/Auckland', 'today', true],
    ['14:00', undefined, 'today', false],
    ['05:00', 'America/Los_Angeles', 'yesterday', false],
    ['05:00', undefined, 'yesterday', true],
  ] as const)('at %s UTC, zone %s, last day %s: the results are asked for is %s', async (hour, time_zone, lastDay, asked) => {
    const day = freezeAt(hour)[lastDay];
    const ev = seed({ status: 'closed', start_date: day, end_date: day, ...(time_zone ? { time_zone } : {}) });
    // Only an event listing a competition owes results.
    withDb((db) => insertDiscipline(db, ev.id));
    const { eventActionSource } = await import('../../src/services/eventService');
    const links = eventActionSource.itemsFor({ memberId: olive, slug: 'times_olive' }).flatMap((i) => i.options.map((o) => o.href));
    expect(links.includes(`${ev.base}/results`)).toBe(asked);
  });

  // Defect caught: a sanctioned event is marked as failing its requirements on
  // the twentieth day where it is, or keeps its good standing a day too long.
  it.each([
    ['14:00', 'Pacific/Auckland', 20, true],
    ['14:00', undefined, 20, false],
    ['05:00', 'America/Los_Angeles', 21, false],
    ['05:00', undefined, 21, true],
  ] as const)('at %s UTC, zone %s, %s days after the last day: overdue is %s', async (hour, time_zone, days, overdue) => {
    const { today } = freezeAt(hour);
    const lastDay = new Date(Date.parse(`${today}T00:00:00.000Z`) - days * 86_400_000).toISOString().slice(0, 10);
    const ev = seed({
      status: 'closed', sanction_status: 'approved', start_date: lastDay, end_date: lastDay, ...(time_zone ? { time_zone } : {}),
    });
    const { eventService } = await import('../../src/services/eventService');
    const { results } = eventService.getManageEventPage(ev.base.slice('/events/'.length), olive).content;
    expect(results!.badge !== null).toBe(overdue);
  });

  // Defect caught: a member cannot withdraw on the deadline day where the event
  // is, or can still withdraw there once that day is over.
  it.each([
    ['05:00', 'America/Los_Angeles', 'yesterday', true],
    ['05:00', undefined, 'yesterday', false],
    ['14:00', 'Pacific/Auckland', 'today', false],
    ['14:00', undefined, 'today', true],
  ] as const)('at %s UTC, zone %s, deadline %s: withdrawal open is %s', async (hour, time_zone, deadline, open) => {
    const days = freezeAt(hour);
    const ev = seed({
      start_date: days.tomorrow, end_date: days.tomorrow, registration_deadline: days[deadline], ...(time_zone ? { time_zone } : {}),
    });
    const reg = withDb((db) => insertRegistration(db, ev.id, olive, { status: 'confirmed' }));
    const page = await get(ev.base, cookieFor(olive));
    expect(page.text.includes(`action="${ev.base}/withdraw"`)).toBe(open);
    expect((await post(`${ev.base}/withdraw`, { confirmed: '1' })).status).toBe(303);
    const { status } = withDb((db) => db.prepare('SELECT status FROM registrations WHERE id = ?').get(reg)) as { status: string };
    expect(status).toBe(open ? 'canceled' : 'confirmed');
  });
});
