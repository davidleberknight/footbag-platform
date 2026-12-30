/**
 * What counts as a past event, and how each page shows one.
 *
 * The contract: a public event is a past event once its results are complete or
 * its last day has ended where it is, unless its organizer said it was not held
 * or it was canceled. A past event is on its year's page and gives that year a
 * button; its row links to its results, or says there are none yet. Its own page
 * asks nobody to register or withdraw, says whether results are in, and leads
 * back to its year. An event still to come, or on its last day, is on neither.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { isoDaysFromNow } from '../fixtures/clock';
import {
  completeOnboarding, createMemberAtTier, createTestSessionJwt, insertDiscipline, insertEvent,
  insertNewsItem, insertRegistration, insertResultEntry, insertResultParticipant, insertResultsUpload,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3212');

let createApp: Awaited<ReturnType<typeof importApp>>;
let eventService: typeof import('../../src/services/eventService').eventService;

const MEMBER = 'past-events-member';

interface Seeded { id: string; key: string; year: number; startDate: string }

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

const day = (iso: string): string => iso.slice(0, 10);

function seedEvent(o: Omit<NonNullable<Parameters<typeof insertEvent>[1]>, 'start_date' | 'end_date'> & { on: string }): Seeded {
  const { on, ...rest } = o;
  return withDb((db) => {
    const id = insertEvent(db, { registration_status: 'open', ...rest, start_date: on, end_date: on });
    const row = db.prepare('SELECT t.tag_normalized AS tag FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?')
      .get(id) as { tag: string };
    return { id, key: row.tag.slice(1), year: Number(on.slice(0, 4)), startDate: on };
  });
}

let completed: Seeded;
let ended: Seeded;
let notHeld: Seeded;
let canceled: Seeded;
let lastDay: Seeded;
let toCome: Seeded;

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  ({ eventService } = await import('../../src/services/eventService'));
  // A year of its own for each, so a year button can only come from that event.
  completed = seedEvent({ status: 'completed', on: '2019-03-01' });
  ended = seedEvent({ status: 'closed', on: '2017-05-04' });
  notHeld = seedEvent({ status: 'closed', on: '2015-05-04', not_held_at: '2015-05-10T00:00:00.000Z' });
  canceled = seedEvent({ status: 'canceled', on: '2013-05-04' });
  lastDay = seedEvent({ status: 'closed', on: day(isoDaysFromNow(1)) });
  toCome = seedEvent({ status: 'reg_open', on: day(isoDaysFromNow(40)) });
  withDb((db) => {
    createMemberAtTier(db, { id: MEMBER, slug: 'past_events_member', tier: 'tier1', memberOverrides: { display_name: 'Ada Pastwell' } });
    completeOnboarding(db, MEMBER);
    const division = insertDiscipline(db, completed.id, { name: 'Open Singles Net', discipline_category: 'net' });
    const entry = insertResultEntry(db, completed.id, insertResultsUpload(db, completed.id, MEMBER), division, { placement: 1 });
    insertResultParticipant(db, entry, 'Winner One');
    for (const e of [ended, toCome]) {
      insertDiscipline(db, e.id, { name: 'Open Singles Net', discipline_category: 'net' });
      insertRegistration(db, e.id, MEMBER);
    }
  });
});

afterAll(() => cleanupTestDb(dbPath));

const visit = async (path: string, asMember = false) => {
  const req = request(createApp()).get(path);
  return asMember ? req.set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER })}`) : req;
};

describe('the year buttons and year pages', () => {
  // Defect caught: an event that is over but has no results yet is on no year
  // page and gives its year no button, so nobody can find it; or an event that
  // was called off or never took place is listed as one that happened.
  it('lists an ended event with or without results, and no event that did not happen or is still to come', async () => {
    const landing = (await visit('/events')).text;
    const years = [...landing.matchAll(/href="\/events\/year\/(\d{4})"/g)].map((m) => Number(m[1]));
    expect([...years].sort()).toEqual([2017, 2019]);

    expect((await visit('/events/year/2017')).text).toContain(`href="/events/${ended.key}"`);
    expect((await visit('/events/year/2019')).text).toContain(`href="/events/${completed.key}"`);
    for (const e of [notHeld, canceled, lastDay, toCome]) {
      const res = await visit(`/events/year/${e.year}`);
      expect(res.status, e.key).toBe(200);
      expect(res.text, e.key).not.toContain(`/events/${e.key}"`);
    }
  });

  // Defect caught: a visitor cannot tell which past events have results, or is
  // sent to a results section that holds none.
  it('links a row to its results only once there are some', async () => {
    const withResults = (await visit('/events/year/2019')).text;
    expect(withResults).toContain(`href="/events/${completed.key}#results"`);
    expect(withResults).not.toContain('data-results-pending');
    const without = (await visit('/events/year/2017')).text;
    expect(without).not.toContain('#results');
    expect(without).toContain('data-results-pending');
  });

  // Defect caught: a day short of or past midnight where the event is, it is
  // listed as both upcoming and past, or as neither, or its page disagrees.
  it('moves an event from upcoming to past at midnight where the event is', () => {
    const west = seedEvent({ status: 'closed', on: '2031-06-10', time_zone: 'Pacific/Honolulu' });
    const east = seedEvent({ status: 'closed', on: '2032-06-10', time_zone: 'Pacific/Auckland' });
    const at = (nowIso: string, e: Seeded) => ({
      upcoming: eventService.listUpcomingEventItems(nowIso).some((i) => i.href === `/events/${e.key}`),
      past: eventService.listPastEventItemsByYear(e.year, nowIso).some((i) => i.href === `/events/${e.key}`),
      year: eventService.listPublicArchiveYears(nowIso).includes(e.year),
    });
    // Honolulu is ten hours behind UTC all year; Auckland in June is twelve ahead.
    expect(at('2031-06-11T09:59:00.000Z', west)).toEqual({ upcoming: true, past: false, year: false });
    expect(at('2031-06-11T10:01:00.000Z', west)).toEqual({ upcoming: false, past: true, year: true });
    expect(at('2032-06-10T11:59:00.000Z', east)).toEqual({ upcoming: true, past: false, year: false });
    expect(at('2032-06-10T12:01:00.000Z', east)).toEqual({ upcoming: false, past: true, year: true });
  });

  // Defect caught: search engines are never told about an ended event, or its year.
  it('puts an ended event and its year in the sitemap', async () => {
    const { text } = await visit('/sitemap.xml');
    expect(text).toContain(`/events/${ended.key}<`);
    expect(text).toContain('/events/year/2017<');
    expect(text).not.toContain('/events/year/2015<');
  });
});

describe('the page of an event that is over', () => {
  // Defect caught: a member is invited to register for, or told how to withdraw
  // from, an event that has already happened, or no longer sees who was there.
  it('asks nobody to register or withdraw, and still shows a member who was registered', async () => {
    const page = (await visit(`/events/${ended.key}`, true)).text;
    expect(page).toContain('Ada Pastwell');
    expect(page).not.toContain(`/events/${ended.key}/register`);
    expect(page).not.toContain(`/events/${ended.key}/withdraw`);
    expect(page).not.toContain('data-registration-closed');
    expect((await visit(`/events/${ended.key}`)).text).not.toContain('id="registration-prompt"');

    // The control: the same member, registered for an event still to come.
    expect((await visit(`/events/${toCome.key}`, true)).text).toContain(`/events/${toCome.key}/withdraw`);
    expect((await visit(`/events/${lastDay.key}`)).text).toContain('id="registration-prompt"');
  });

  // Defect caught: a finished event still wears a registration badge, is drawn
  // without the results section that says none are in yet, or leads back to
  // the upcoming events, where it is not listed.
  it('says its results are pending and leads back to its year', async () => {
    const page = (await visit(`/events/${ended.key}`)).text;
    expect(page).toContain('<span class="badge badge-muted">Results pending</span>');
    expect(page).toContain('id="results"');
    expect(page).toMatch(/class="page-back-link"><a href="\/events\/year\/2017"/);
    expect((await visit(`/events/${lastDay.key}`)).text).not.toContain('id="results"');
  });

  // Defect caught: results an organizer has just published are headed as
  // incomplete history; or imported results lose the line that says so.
  it('says results may be missing only where they are all imported', () => {
    const published = (uploads: Array<'organizer' | 'import'>) => {
      const ev = seedEvent({ status: 'completed', on: '2018-03-01' });
      withDb((db) => uploads.forEach((from, i) => {
        const division = insertDiscipline(db, ev.id, { name: `Net ${i}`, discipline_category: 'net' });
        const upload = from === 'organizer' ? insertResultsUpload(db, ev.id, MEMBER) : null;
        insertResultParticipant(db, insertResultEntry(db, ev.id, upload, division, { placement: 1 }), 'Winner One');
      }));
      return eventService.getPublicEventPage(ev.key).content.isSparse;
    };
    expect(published(['import'])).toBe(true);
    expect(published(['organizer'])).toBe(false);
    expect(published(['import', 'organizer'])).toBe(false);
  });

  // Defect caught: an event that never took place promises results that will
  // never come, or leads back to a year page that does not list it.
  it('says an event was not held, and leads back to the events page', async () => {
    const page = (await visit(`/events/${notHeld.key}`)).text;
    expect(page).toContain('<span class="badge badge-muted">Not held</span>');
    expect(page).not.toContain('Results pending');
    expect(page).toContain('data-not-held');
    expect(page).toMatch(/class="page-back-link"><a href="\/events"/);
  });

  // Defect caught: a news item about a finished event still carries a status,
  // or one about an event still to come loses its own.
  it('gives a news item about it no status, unlike one about an event to come', async () => {
    withDb((db) => {
      insertNewsItem(db, { title: 'Ended event news', entity_type: 'event', entity_id: ended.id });
      insertNewsItem(db, { title: 'Coming event news', entity_type: 'event', entity_id: toCome.id });
    });
    const { text } = await visit('/news');
    const badgesOf = (title: string) => {
      const at = text.indexOf(title);
      expect(at, title).toBeGreaterThan(-1);
      const item = text.slice(text.lastIndexOf('<article', at), text.indexOf('</article>', at));
      return item.match(/class="badge[^"]*"/g) ?? [];
    };
    // The one badge left on the ended event's item is its News label.
    expect(badgesOf('Ended event news')).toHaveLength(1);
    expect(badgesOf('Coming event news')).toHaveLength(2);
  });
});
