/**
 * The news items the event flows publish on their own. A free event opening at
 * its creation, a sanction granted (by an administrator's approval or the
 * Board's award) and an event's first results each leave one News item about
 * the event, written in the same act, with no author, naming the event. A
 * repeat of the act, or a later results upload, keeps the one item. A
 * sanctioned draft has nothing to announce yet, and neither does a free event
 * whose last day has passed, until its results go up. Deleting an event deletes its
 * items and closes the open review of any member's post among them, and cancelling it takes them off every public news surface; for a
 * sanctioned event that was public, one item saying it is canceled takes their
 * place. An administrator may link an item to another event, and each event
 * still yields its own one item of each kind.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { newsItemPath } from '../fixtures/newsItemPath';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { isoDaysFromNow } from '../fixtures/clock';
import {
  completeOnboarding,
  createMemberAtTier,
  createTestSessionJwt,
  insertDiscipline,
  insertEvent,
  insertEventOrganizer,
  insertMember,
  insertNewsItem,
  insertRegistration,
  insertRegistrationDisciplineSelection,
  insertResultEntry,
  insertResultParticipant,
  insertWorkQueueItem,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4999');

let createApp: Awaited<ReturnType<typeof importApp>>;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string, admin = false): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, ...(admin ? { role: 'admin' as const } : {}) })}`;
}

function makeMember(id: string, tier: 'tier1' | 'tier2'): string {
  return withDb((db) => {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier,
      memberOverrides: { display_name: `Member ${id}`, login_email: `${id}@example.com`, email_visibility: 'members' },
    });
    completeOnboarding(db, id);
    return id;
  });
}

function post(memberId: string, path: string, body: Record<string, string>, admin = false) {
  return request(createApp()).post(path).set('Cookie', cookieFor(memberId, admin)).type('form').send(body);
}

function get(path: string) {
  return request(createApp()).get(path);
}

interface NewsRow {
  id: string; news_type: string; title: string; body: string;
  author_member_id: string | null; created_by: string; is_public: number;
}

function itemsFor(eventId: string): NewsRow[] {
  return withDb((db) => db.prepare(
    `SELECT id, news_type, title, body, author_member_id, created_by, is_public
       FROM news_items WHERE entity_type = 'event' AND entity_id = ?`,
  ).all(eventId) as NewsRow[]);
}

interface SeededEvent { id: string; base: string }

function seedEvent(o: {
  title?: string; status?: 'draft' | 'pending_approval' | 'reg_open' | 'closed'; organizer: string; endDaysAgo?: number; city?: string;
  sanction?: 'none' | 'pending' | 'approved'; dates?: { start_date: string; end_date: string };
}): SeededEvent {
  return withDb((db) => {
    const dates = o.dates ?? (o.endDaysAgo === undefined
      ? {}
      : { start_date: isoDaysFromNow(-o.endDaysAgo).slice(0, 10), end_date: isoDaysFromNow(-o.endDaysAgo).slice(0, 10) });
    const status = o.status ?? 'reg_open';
    const id = insertEvent(db, {
      title: o.title ?? `News Test ${Math.random().toString(36).slice(2, 8)}`,
      status,
      city: o.city ?? 'Testville',
      sanction_status: o.sanction ?? 'none',
      ...(status === 'reg_open' || status === 'closed' ? { reg_opened_at: isoDaysFromNow(-30) } : {}),
      ...dates,
    });
    insertEventOrganizer(db, id, o.organizer);
    for (const [i, d] of [
      { gender: 'open', cls: 'open' }, { gender: 'women', cls: 'open' }, { gender: 'open', cls: 'intermediate' },
    ].entries()) {
      insertDiscipline(db, id, {
        name: `Division ${i}`, discipline_category: 'net', game_id: 'game_footbag_net', team_type: 'singles',
        gender_eligibility: d.gender as 'open' | 'women', division_class: d.cls as 'open' | 'intermediate', sort_order: i + 1,
      });
    }
    const tag = (db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?')
      .get(id) as { tag_normalized: string }).tag_normalized;
    return { id, base: `/events/${tag.slice(1)}` };
  });
}

function eventIdByTitle(title: string): string {
  return withDb((db) => (db.prepare('SELECT id FROM events WHERE title = ?').get(title) as { id: string }).id);
}

/** A complete sanction request for an event with no fee, as the form is filled in. */
const SANCTION_REQUEST = {
  attest: '1', deviates: 'no', deviations: '', prize_money: 'no', prize_total: '', prize_currency: 'USD',
  entry_fee_includes: '', frequency: 'first_time', years_held: '', expected_players: '40',
  expected_spectators: '', permits: 'not_needed', insurance: 'yes', justification: '',
};

function openSanctionItem(eventId: string): string {
  const open = withDb((db) => db.prepare(
    "SELECT id FROM work_queue_items WHERE entity_id = ? AND task_type = 'sanction_request' AND status = 'open'",
  ).all(eventId) as Array<{ id: string }>);
  expect(open).toHaveLength(1);
  return open[0].id;
}

const YEAR = String(new Date().getUTCFullYear() + 2);

function createForm(title: string, city: string, slug = ''): Record<string, string> {
  return {
    title, description: 'Two days of net and freestyle.',
    start_date: `${YEAR}-06-12`, end_date: `${YEAR}-06-14`,
    city, region: 'Oregon', country: 'United States',
    registration_deadline: '', tshirt_size_collected: '0', slug, competitor_fee: '', spectator_fee: '',
  };
}

const RESULTS_HEADER = 'division,category,place,player,partner,score\n';

function commitResults(memberId: string, ev: SeededEvent, csv: string) {
  return request(createApp()).post(`${ev.base}/results`).set('Cookie', cookieFor(memberId))
    .field('results_text', csv).field('filename', 'results.csv').field('step', 'commit');
}

let organizer: string;
let director: string;
let player: string;
let admin: string;

beforeAll(async () => {
  createTestDb(dbPath).close();
  organizer = makeMember('en-olive', 'tier1');
  player = makeMember('en-ben', 'tier1');
  director = makeMember('en-dana', 'tier2');
  admin = withDb((db) => insertMember(db, {
    id: 'en-admin', slug: 'en_admin', display_name: 'Admin Ann', login_email: 'en-admin@example.com', is_admin: 1,
  }));
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('creating an event', () => {
  // Defect caught: a free event opens with no news item, the item records an
  // author as if a person wrote it, or it fails to name the event.
  it('publishes one News item about a free event, naming it, with no author', async () => {
    const title = 'Willamette Kick Off';
    expect((await post(organizer, '/events/create/free', createForm(title,'Corvallis'))).status).toBe(303);
    const eventId = eventIdByTitle(title);

    const items = itemsFor(eventId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ news_type: 'event_published', author_member_id: null, created_by: organizer, is_public: 1 });
    expect(items[0].title).toContain(title);
    expect(items[0].body).toContain(title);
    expect(items[0].body).toContain('Corvallis');

    // Defect caught: the item exists but no visitor can read it.
    const feed = await get('/news');
    expect(feed.status).toBe(200);
    expect(feed.text).toContain(`href="${withDb((db) => newsItemPath(db, items[0].id))}"`);
    expect((await get(withDb((db) => newsItemPath(db, items[0].id)))).status).toBe(200);
  });

  // Defect caught: a visitor reads that a finished event is upcoming and open
  // for registration, or an event on its last day is never announced, or the
  // finished event's results go up unannounced.
  it('announces an event ending today, and a finished one only when its results go up', async () => {
    const dated = (title: string, startDaysAgo: number, endDaysAgo: number) => ({
      ...createForm(title, 'Astoria'),
      start_date: isoDaysFromNow(-startDaysAgo).slice(0, 10), end_date: isoDaysFromNow(-endDaysAgo).slice(0, 10),
    });
    expect((await post(organizer, '/events/create/free', dated('Last Day Jam', 1, 0))).status).toBe(303);
    expect(itemsFor(eventIdByTitle('Last Day Jam')).map((i) => i.news_type)).toEqual(['event_published']);

    expect((await post(organizer, '/events/create/free', dated('Already Over Jam', 3, 1))).status).toBe(303);
    const eventId = eventIdByTitle('Already Over Jam');
    expect(itemsFor(eventId)).toHaveLength(0);
    // Its organizer is still emailed that it was created.
    expect(withDb((db) => db.prepare('SELECT COUNT(*) c FROM outbox_emails WHERE idempotency_key = ?')
      .get(`event-created:${eventId}:${organizer}`))).toEqual({ c: 1 });

    const base = withDb((db) => {
      const division = insertDiscipline(db, eventId, {
        name: 'Open Singles', discipline_category: 'net', game_id: 'game_footbag_net', team_type: 'singles',
        gender_eligibility: 'open', division_class: 'open', sort_order: 1,
      });
      insertRegistrationDisciplineSelection(db, insertRegistration(db, eventId, player, { status: 'confirmed' }), division, {});
      return `/events/${(db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?')
        .get(eventId) as { tag_normalized: string }).tag_normalized.slice(1)}`;
    });
    const res = await commitResults(organizer, { id: eventId, base }, `${RESULTS_HEADER}Open Singles,,1,Member en-ben,,\n`);
    expect(res.status).toBe(303);
    expect(itemsFor(eventId).map((i) => i.news_type)).toEqual(['event_results']);
  });

  // Defect caught: a sanctioned draft, which nobody can register for yet, is
  // announced as open before IFPA has decided it.
  it('publishes nothing for a sanctioned event still in draft', async () => {
    const title = 'Cascade Draft Open';
    expect((await post(director, '/events/create/sanctioned', createForm(title,'Bend'))).status).toBe(303);
    expect(itemsFor(eventIdByTitle(title))).toHaveLength(0);
  });

  // Defect caught: an organizer's title turns into a link or markup in a post
  // the platform publishes in IFPA's voice.
  it('shows the organizer\'s Markdown and HTML as the text they typed', async () => {
    const title = 'Big **Jam** [prize](https://evil.example) <b>now</b>';
    expect((await post(organizer, '/events/create/free', createForm(title,'Salem', 'markup_jam'))).status).toBe(303);
    const eventId = withDb((db) => (db.prepare(
      'SELECT e.id FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE t.tag_normalized = ?',
    ).get(`#event_${YEAR}_markup_jam`) as { id: string }).id);
    const [item] = itemsFor(eventId);
    const page = await get(withDb((db) => newsItemPath(db, item.id)));
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('href="https://evil.example"');
    expect(page.text).not.toContain('<strong>Jam</strong>');
    expect(page.text).not.toContain('<b>now</b>');
  });
});

describe('granting a sanction', () => {
  // Defect caught: an approved event opens with no news item, or a repeated
  // approval publishes a second one.
  it('publishes one News item on approval, and a repeat approval adds none', async () => {
    const ev = seedEvent({ status: 'draft', organizer: director, city: 'Ashland' });
    expect((await post(director, `${ev.base}/sanction`, SANCTION_REQUEST)).status).toBe(303);
    expect(itemsFor(ev.id)).toHaveLength(0);

    const itemId = openSanctionItem(ev.id);
    expect((await post(admin, `/admin/work-queue/${itemId}/sanction/approve`, { note: '' }, true)).status).toBe(303);
    const items = itemsFor(ev.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ news_type: 'event_published', author_member_id: null, created_by: admin });
    expect(items[0].body).toContain('Ashland');

    expect((await post(admin, `/admin/work-queue/${itemId}/sanction/approve`, { note: '' }, true)).status).toBe(303);
    expect(itemsFor(ev.id).map((i) => i.id)).toEqual([items[0].id]);
  });

  // Defect caught: a Board-awarded World Championships opens with no news item.
  it('publishes one News item on the Board\'s award', async () => {
    const ev = seedEvent({ status: 'draft', organizer: director });
    const res = await post(admin, `/admin/events/${ev.id}/sanction-award`, { citation: 'Board decision of 2026-03-01' }, true);
    expect(res.status).toBe(303);
    const items = itemsFor(ev.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ news_type: 'event_published', created_by: admin });
  });

  // Defect caught: a rejected request is announced as sanctioned.
  it('publishes nothing when the request is rejected', async () => {
    const ev = seedEvent({ status: 'draft', organizer: director });
    expect((await post(director, `${ev.base}/sanction`, SANCTION_REQUEST)).status).toBe(303);
    const itemId = openSanctionItem(ev.id);
    expect((await post(admin, `/admin/work-queue/${itemId}/sanction/reject`, { reason: 'Dates clash with Worlds.' }, true)).status).toBe(303);
    expect(itemsFor(ev.id)).toHaveLength(0);
  });
});

describe('publishing results', () => {
  // Defect caught: results go up with no news item, or every later upload or
  // correction publishes another.
  it('publishes one results item on the first upload and keeps it on a later one', async () => {
    const ev = seedEvent({ organizer, endDaysAgo: 2 });
    withDb((db) => {
      const reg = insertRegistration(db, ev.id, player, { status: 'confirmed' });
      for (const name of ['Division 0', 'Division 1']) {
        const division = (db.prepare('SELECT id FROM event_disciplines WHERE event_id = ? AND name = ?')
          .get(ev.id, name) as { id: string }).id;
        insertRegistrationDisciplineSelection(db, reg, division, {});
      }
    });
    expect((await commitResults(organizer, ev, `${RESULTS_HEADER}Division 0,,1,Member en-ben,,\n`)).status).toBe(303);
    const first = itemsFor(ev.id).filter((i) => i.news_type === 'event_results');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ author_member_id: null, created_by: organizer });

    expect((await commitResults(organizer, ev, `${RESULTS_HEADER}Division 1,,1,Member en-ben,,\n`)).status).toBe(303);
    expect(withDb((db) => db.prepare('SELECT COUNT(*) c FROM event_results_uploads WHERE event_id = ?').get(ev.id) as { c: number }).c).toBe(2);
    expect(itemsFor(ev.id).filter((i) => i.news_type === 'event_results').map((i) => i.id)).toEqual([first[0].id]);
  });
});

/** The player registered for an event's first two divisions, so each can take results. */
function enterOpen(ev: SeededEvent): void {
  withDb((db) => {
    const reg = insertRegistration(db, ev.id, player, { status: 'confirmed' });
    for (const name of ['Division 0', 'Division 1']) {
      const division = (db.prepare('SELECT id FROM event_disciplines WHERE event_id = ? AND name = ?')
        .get(ev.id, name) as { id: string }).id;
      insertRegistrationDisciplineSelection(db, reg, division, {});
    }
  });
}

describe('results published again', () => {
  const resultsItems = (ev: SeededEvent) => itemsFor(ev.id).filter((i) => i.news_type === 'event_results');
  const upload = (ev: SeededEvent, division: string) =>
    commitResults(organizer, ev, `${RESULTS_HEADER}${division},,1,Member en-ben,,\n`);

  // Defect caught: an item an administrator deleted comes back, dated now, with
  // the organizer's next upload.
  it('stay without the item an administrator deleted', async () => {
    const ev = seedEvent({ organizer, endDaysAgo: 2 });
    enterOpen(ev);
    expect((await upload(ev, 'Division 0')).status).toBe(303);
    const [item, ...others] = resultsItems(ev);
    expect(others).toEqual([]);
    const title = item.title;
    expect((await get('/news')).text).toContain(title);

    expect((await post(admin, `/admin/news/${item.id}/delete`, { reason: '' }, true)).status).toBe(303);
    expect(resultsItems(ev)).toEqual([]);

    expect((await upload(ev, 'Division 1')).status).toBe(303);
    expect((await get(ev.base)).text).toContain('Division 1');
    expect(resultsItems(ev)).toEqual([]);
    expect((await get('/news')).text).not.toContain(title);
  });

  // Defect caught: results taken down and put up again are announced as new.
  it('stay without it when an administrator has removed every earlier result too', async () => {
    const ev = seedEvent({ organizer, endDaysAgo: 2 });
    enterOpen(ev);
    expect((await upload(ev, 'Division 0')).status).toBe(303);
    const entry = withDb((db) => db.prepare('SELECT id FROM event_result_entries WHERE event_id = ?').pluck().all(ev.id) as string[]);
    expect(entry).toHaveLength(1);
    expect((await post(admin, `/admin/events/${ev.id}/results/entries/${entry[0]}/remove/confirm`, {
      reason: 'Printed results sheet',
    }, true)).status).toBe(303);
    expect(withDb((db) => db.prepare('SELECT COUNT(*) FROM event_result_entries WHERE event_id = ?').pluck().get(ev.id))).toBe(0);
    expect((await post(admin, `/admin/news/${resultsItems(ev)[0].id}/delete`, { reason: '' }, true)).status).toBe(303);

    expect((await upload(ev, 'Division 0')).status).toBe(303);
    expect(resultsItems(ev)).toEqual([]);
  });

  // Defect caught: results public since an import are announced as if new.
  it('add no item to an event whose results were public before any upload', async () => {
    const ev = seedEvent({ organizer, endDaysAgo: 2 });
    enterOpen(ev);
    withDb((db) => {
      const division = db.prepare("SELECT id FROM event_disciplines WHERE event_id = ? AND name = 'Division 0'").pluck().get(ev.id) as string;
      insertResultParticipant(db, insertResultEntry(db, ev.id, null, division, { placement: 1 }), 'Imported Winner');
    });
    expect((await upload(ev, 'Division 1')).status).toBe(303);
    expect(resultsItems(ev)).toEqual([]);
  });
});

describe('an item an administrator links to another event', () => {
  // Defect caught: moving a results item lets the first event announce its
  // results a second time, or takes the place of the second event's own.
  it('still counts for the event it was created for, and leaves the other event its own', async () => {
    const first = seedEvent({ organizer, endDaysAgo: 2 });
    const second = seedEvent({ organizer, endDaysAgo: 2 });
    enterOpen(first);
    enterOpen(second);
    expect((await commitResults(organizer, first, `${RESULTS_HEADER}Division 0,,1,Member en-ben,,\n`)).status).toBe(303);
    const [item] = itemsFor(first.id);

    const moved = await post(admin, `/admin/news/${item.id}`, {
      title: item.title, body: item.body, hashtag: `#${second.base.slice('/events/'.length)}`, publishedAt: '', step: 'save',
    }, true);
    expect(moved.status).toBe(303);
    expect(itemsFor(first.id)).toEqual([]);
    expect(itemsFor(second.id).map((i) => i.id)).toEqual([item.id]);

    expect((await commitResults(organizer, first, `${RESULTS_HEADER}Division 1,,1,Member en-ben,,\n`)).status).toBe(303);
    expect(itemsFor(first.id)).toEqual([]);

    expect((await commitResults(organizer, second, `${RESULTS_HEADER}Division 0,,1,Member en-ben,,\n`)).status).toBe(303);
    const about = itemsFor(second.id);
    expect(about.map((i) => i.news_type)).toEqual(['event_results', 'event_results']);
    expect(withDb((db) => db.prepare(
      "SELECT source_entity_id FROM news_items WHERE news_type = 'event_results' AND entity_id = ? ORDER BY source_entity_id",
    ).pluck().all(second.id))).toEqual([first.id, second.id].sort());
  });
});

describe('canceling a sanctioned event', () => {
  function canceledItem(eventId: string): NewsRow & { published_at: string } {
    const rows = withDb((db) => db.prepare(
      "SELECT * FROM news_items WHERE news_type = 'event_canceled' AND entity_id = ?",
    ).all(eventId) as Array<NewsRow & { published_at: string }>);
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  // Defect caught: people who read that a sanctioned event was on are never told
  // it is off, or the old announcement still stands beside the news, or a
  // second submit posts it twice, or the organizer's title renders as markup.
  it('by its organizer puts one item in place of the event\'s others, dated the cancellation', async () => {
    const ev = seedEvent({
      title: 'River <b>Cup</b> *Finals*', city: 'Hood River', organizer: director, sanction: 'approved',
      dates: { start_date: '2098-06-12', end_date: '2098-06-14' },
    });
    const opened = withDb((db) => insertNewsItem(db, {
      news_type: 'event_published', entity_type: 'event', entity_id: ev.id, title: 'River Cup is sanctioned',
      published_at: isoDaysFromNow(-20),
    }));
    const openedPath = withDb((db) => newsItemPath(db, opened));
    expect((await get(openedPath)).status).toBe(200);

    expect((await post(director, `${ev.base}/cancel`, { confirmed: '1', reason: 'Venue flooded' })).status).toBe(303);
    const item = canceledItem(ev.id);
    expect(item).toMatchObject({
      title: 'River <b>Cup</b> *Finals* is canceled', author_member_id: null, created_by: director, is_public: 1,
    });
    const event = withDb((db) => db.prepare('SELECT status, canceled_at FROM events WHERE id = ?').get(ev.id)) as { status: string; canceled_at: string };
    expect(event.status).toBe('canceled');
    expect(item.published_at).toBe(event.canceled_at);

    const path = withDb((db) => newsItemPath(db, item.id));
    const page = await get(path);
    expect(page.status).toBe(200);
    expect(page.text).toContain(
      '<p>River &lt;b&gt;Cup&lt;/b&gt; *Finals*, planned for 12–14 June 2098 in Hood River, United States, is canceled.</p>',
    );
    // The event has no page of its own any more, so nothing leads to it.
    expect(page.text).not.toContain(`href="${ev.base}"`);
    for (const surface of ['/news', '/', '/sitemap.xml']) {
      const listed = await get(surface);
      expect(listed.text, surface).toMatch(new RegExp(`${path}["<]`));
      expect(listed.text, surface).not.toMatch(new RegExp(`${openedPath}["<]`));
    }
    expect((await get(openedPath)).status).toBe(404);
    expect((await get(ev.base)).status).toBe(404);

    for (const reason of ['Venue flooded', 'Another reason']) {
      expect((await post(director, `${ev.base}/cancel`, { confirmed: '1', reason })).status).toBe(303);
    }
    expect(canceledItem(ev.id).id).toBe(item.id);
  });

  // Defect caught: an administrator's cancellation, or one after registration
  // closed, goes unannounced.
  it('by an administrator, once registration has closed, posts the same item', async () => {
    const ev = seedEvent({ title: 'Closed Gorge Open', organizer: director, status: 'closed', sanction: 'approved' });
    const res = await post(admin, `/admin/events/${ev.id}/cancel`, { confirmed: '1', reason: 'Permit withdrawn' }, true);
    expect(res.status).toBe(303);
    const item = canceledItem(ev.id);
    expect(item).toMatchObject({ title: 'Closed Gorge Open is canceled', created_by: admin });
    expect((await get(withDb((db) => newsItemPath(db, item.id)))).status).toBe(200);
  });

  // Defect caught: canceling an event nobody could see tells the public about
  // it, or a free event's cancellation is announced as a sanctioned one's.
  it('posts nothing for a free event, or for one canceled before it was public', async () => {
    const quiet = [
      seedEvent({ title: 'Free Quiet Jam', organizer: director }),
      seedEvent({ title: 'Free Closed Jam', organizer: director, status: 'closed' }),
      seedEvent({ title: 'Draft Quiet Open', organizer: director, status: 'draft' }),
      seedEvent({ title: 'Pending Quiet Open', organizer: director, status: 'pending_approval', sanction: 'pending' }),
    ];
    const announced = seedEvent({ title: 'Announced Open', organizer: director, sanction: 'approved' });
    for (const ev of [...quiet, announced]) {
      expect((await post(director, `${ev.base}/cancel`, { confirmed: '1', reason: 'Not happening' })).status).toBe(303);
      expect(withDb((db) => db.prepare('SELECT status FROM events WHERE id = ?').pluck().get(ev.id))).toBe('canceled');
    }
    expect(quiet.map((ev) => itemsFor(ev.id).length)).toEqual([0, 0, 0, 0]);
    expect(itemsFor(announced.id).map((i) => i.news_type)).toEqual(['event_canceled']);
  });
});

describe('the news of an event that is over', () => {
  // Defect caught: the feed promises results of a free jam that listed no
  // competitions, or shows a status on any event that is no longer upcoming.
  it('carries no status, whether or not the event owes results', async () => {
    const jam = seedEvent({ title: 'Park Jam Over', organizer, status: 'closed', endDaysAgo: 3 });
    const contest = seedEvent({ title: 'Park Contest Over', organizer, status: 'closed', endDaysAgo: 3 });
    const [jamHref, contestHref] = withDb((db) => {
      db.prepare('DELETE FROM event_disciplines WHERE event_id = ?').run(jam.id);
      return [jam, contest].map((ev) => newsItemPath(db, insertNewsItem(db, {
        news_type: 'event_published', title: 'It is on', entity_type: 'event', entity_id: ev.id,
      })));
    });
    const cards = (await get('/news')).text.split('<article');
    const badges = (href: string) => {
      const card = cards.find((c) => c.includes(`href="${href}"`));
      expect(card, href).toBeDefined();
      return (card!.match(/class="badge /g) ?? []).length;
    };
    // Each has its label alone.
    expect([badges(jamHref), badges(contestHref)]).toEqual([1, 1]);
    expect(cards.join('')).not.toContain('Results pending');
  });
});

describe('removing an event', () => {
  // Defect caught: a deleted event's item stays in the feed, pointing at an
  // event that no longer exists.
  it('deletes the event\'s items with it', async () => {
    const title = 'Deleted Before It Began';
    expect((await post(organizer, '/events/create/free', createForm(title,'Eugene'))).status).toBe(303);
    const eventId = eventIdByTitle(title);
    const [item] = itemsFor(eventId);
    const itemPath = withDb((db) => newsItemPath(db, item.id));
    expect((await get(itemPath)).status).toBe(200);
    const base = withDb((db) => (db.prepare(
      'SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?',
    ).get(eventId) as { tag_normalized: string }).tag_normalized.slice(1));

    expect((await post(organizer, `/events/${base}/delete`, { confirmed: '1', reason: 'Duplicate' })).status).toBe(303);
    expect(itemsFor(eventId)).toHaveLength(0);
    expect((await get(itemPath)).status).toBe(404);
  });

  // Defect caught: a deletion leaves no record of the news it took down, or of
  // what a member's post said, so nobody can judge an appeal about it.
  it('records each item it deletes with its words, a member\'s post included', async () => {
    const ev = seedEvent({ title: 'Recorded Then Removed', organizer });
    const elsewhere = seedEvent({ title: 'Linked To Instead', organizer });
    // An automatic item of another event, linked here since, stays with that event.
    const borrowed = withDb((db) => insertNewsItem(db, {
      news_type: 'event_published', title: 'Not yours', entity_type: 'event', entity_id: ev.id, source_entity_id: elsewhere.id,
    }));
    const publishedAt = '2026-02-03T04:05:06.000Z';
    const [own, posted, community] = withDb((db) => [
      insertNewsItem(db, {
        news_type: 'event_published', title: 'Moved item', entity_type: 'event', entity_id: elsewhere.id, source_entity_id: ev.id,
      }),
      insertNewsItem(db, {
        news_type: 'announcement', title: 'Bring shoes', body: 'From the office.', entity_type: 'event', entity_id: ev.id, author_member_id: admin, published_at: publishedAt,
      }),
      insertNewsItem(db, {
        news_type: 'community_post', title: 'My words', body: 'All mine.', entity_type: 'event', entity_id: ev.id, author_member_id: director,
      }),
    ]);
    expect((await post(organizer, `${ev.base}/delete`, { confirmed: '1', reason: 'Duplicate' })).status).toBe(303);
    const metadata = withDb((db) => db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'event.deleted' AND entity_id = ?",
    ).pluck().get(ev.id)) as string;
    const recorded = new Map((JSON.parse(metadata) as { news_items: Array<{ newsItemId: string } & Record<string, unknown>> })
      .news_items.map((i) => [i.newsItemId, i]));
    expect(new Set(recorded.keys())).toEqual(new Set([own, posted, community]));
    expect(recorded.get(own)).toMatchObject({ newsType: 'event_published', title: 'Moved item', entityId: elsewhere.id });
    expect(recorded.get(posted)).toMatchObject({ title: 'Bring shoes', body: 'From the office.', authorMemberId: admin, publishedAt });
    expect(recorded.get(community)).toMatchObject({
      newsType: 'community_post', authorMemberId: director, title: 'My words', body: 'All mine.',
    });
    expect(withDb((db) => [own, posted, community].map((id) => db.prepare('SELECT 1 FROM news_items WHERE id = ?').get(id))))
      .toEqual([undefined, undefined, undefined]);
    expect(withDb((db) => db.prepare('SELECT 1 FROM news_items WHERE id = ?').get(borrowed))).toBeDefined();
  });

  // Defect caught: an administrator's queue keeps an item asking them to read a
  // post that went with its event, or loses the review of a post that did not;
  // or the review closes although the event and the post were kept.
  it('closes the review of a member\'s post it takes, with it or not at all, and no other', async () => {
    const ev = seedEvent({ title: 'Reviewed Then Removed', organizer });
    const kept = seedEvent({ title: 'Reviewed And Kept', organizer });
    const [gone, other] = withDb((db) => [ev, kept].map((e, i) => {
      const newsId = insertNewsItem(db, {
        news_type: 'community_post', title: `Reviewed words ${i}`, body: 'Mine.', entity_type: 'event', entity_id: e.id, author_member_id: director,
      });
      const review = insertWorkQueueItem(db, { task_type: 'member_post_review', entity_type: 'news_item', entity_id: newsId, reason_text: 'Read it' });
      return { newsId, review };
    }));
    // A second member's post on the same event, and a review of the first post already settled.
    const [alsoGone, settled] = withDb((db) => [
      insertWorkQueueItem(db, {
        task_type: 'member_post_review', entity_type: 'news_item', reason_text: 'Read it',
        entity_id: insertNewsItem(db, {
          news_type: 'community_post', title: 'More words', body: 'Hers.', entity_type: 'event', entity_id: ev.id, author_member_id: player,
        }),
      }),
      insertWorkQueueItem(db, {
        task_type: 'member_post_review', entity_type: 'news_item', entity_id: gone.newsId, reason_text: 'Read before', status: 'resolved',
      }),
    ]);
    const reviewOf = (id: string) => withDb((db) => db.prepare(
      'SELECT status, decision_label, reason_text, resolved_by_member_id FROM work_queue_items WHERE id = ?').get(id));
    const settledBefore = reviewOf(settled);
    const open = { status: 'open', decision_label: null, reason_text: 'Read it', resolved_by_member_id: null };
    const newsExists = (id: string) => withDb((db) => db.prepare('SELECT 1 FROM news_items WHERE id = ?').get(id)) !== undefined;

    const { eventService } = await import('../../src/services/eventService');
    withDb((db) => db.exec(`CREATE TRIGGER en_block_delete BEFORE DELETE ON events WHEN OLD.id = '${ev.id}'
      BEGIN SELECT RAISE(ABORT, 'blocked for the test'); END`));
    try {
      expect(() => eventService.deleteEvent(organizer, ev.base.slice('/events/'.length), 'Duplicate', true)).toThrow('blocked for the test');
    } finally {
      withDb((db) => db.exec('DROP TRIGGER en_block_delete'));
    }
    expect(reviewOf(gone.review)).toEqual(open);
    expect(newsExists(gone.newsId)).toBe(true);

    expect((await post(organizer, `${ev.base}/delete`, { confirmed: '1', reason: 'Duplicate' })).status).toBe(303);
    expect(newsExists(gone.newsId)).toBe(false);
    const closed = {
      status: 'resolved', decision_label: 'deleted', reason_text: 'The event was deleted.', resolved_by_member_id: organizer,
    };
    expect([reviewOf(gone.review), reviewOf(alsoGone)]).toEqual([closed, closed]);
    expect(reviewOf(settled)).toEqual(settledBefore);
    expect(reviewOf(other.review)).toEqual(open);
    expect(newsExists(other.newsId)).toBe(true);
  });

  // Defect caught: a cancelled event's announcement still reads as open in
  // the feed, as if the event were going ahead.
  it('takes a cancelled event\'s item off the feed and its page', async () => {
    const title = 'Rained Out Classic';
    expect((await post(organizer, '/events/create/free', createForm(title,'Medford'))).status).toBe(303);
    const eventId = eventIdByTitle(title);
    const [item] = itemsFor(eventId);
    const base = withDb((db) => (db.prepare(
      'SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?',
    ).get(eventId) as { tag_normalized: string }).tag_normalized.slice(1));
    expect((await get(withDb((db) => newsItemPath(db, item.id)))).status).toBe(200);

    expect((await post(organizer, `/events/${base}/cancel`, { confirmed: '1', reason: 'Venue flooded' })).status).toBe(303);
    expect(itemsFor(eventId)).toHaveLength(1);
    expect((await get(withDb((db) => newsItemPath(db, item.id)))).status).toBe(404);
    expect((await get('/news')).text).not.toContain(`href="${withDb((db) => newsItemPath(db, item.id))}"`);
  });
});

describe('an event whose facts change after it was announced', () => {
  interface StandingItem {
    id: string; news_type: string; title: string; body: string; published_at: string; address_slug: string;
    author_member_id: string | null; entity_id: string; version: number;
  }
  const standing = (sourceEventId: string, newsType: string): StandingItem => withDb((db) => {
    const rows = db.prepare(
      `SELECT id, news_type, title, body, published_at, address_slug, author_member_id, entity_id, version
         FROM news_items WHERE source_entity_id = ? AND news_type = ?`,
    ).all(sourceEventId, newsType) as StandingItem[];
    expect(rows).toHaveLength(1);
    return rows[0];
  });
  const kept = (i: StandingItem) => ({
    id: i.id, published_at: i.published_at, address_slug: i.address_slug, author_member_id: i.author_member_id, entity_id: i.entity_id,
  });

  /** The details form as either page posts it, from the event as stored. */
  function detailsForm(eventId: string, overrides: Record<string, string>): Record<string, string> {
    const e = withDb((db) => db.prepare('SELECT * FROM events WHERE id = ?').get(eventId)) as Record<string, string | number | null>;
    const stored = (column: string) => String(e[column] ?? '');
    return {
      title: stored('title'), description: stored('description'), start_date: stored('start_date'), end_date: stored('end_date'),
      start_time: stored('start_time'), end_time: stored('end_time'), time_zone: stored('time_zone'),
      city: stored('city'), region: stored('region'), country: stored('country'),
      registration_deadline: stored('registration_deadline'), tshirt_size_collected: '0', attendee_registration_open: '0',
      competitor_fee: '', spectator_fee: '', ...overrides,
    };
  }
  const edit = async (memberId: string, ev: SeededEvent, overrides: Record<string, string>) =>
    expect((await post(memberId, `${ev.base}/edit`, detailsForm(ev.id, overrides))).status).toBe(303);
  const correct = async (ev: SeededEvent, overrides: Record<string, string>) =>
    expect((await post(admin, `/admin/events/${ev.id}/details/confirm`, detailsForm(ev.id, overrides), true)).status).toBe(303);
  const adminSaves = async (item: StandingItem, about: SeededEvent, o: { title?: string; body?: string }) =>
    expect((await post(admin, `/admin/news/${item.id}`, {
      title: o.title ?? item.title, body: o.body ?? item.body, hashtag: `#${about.base.slice('/events/'.length)}`,
      publishedAt: item.published_at, step: 'save',
    }, true)).status).toBe(303);

  async function openedFree(title: string, city: string): Promise<SeededEvent> {
    expect((await post(organizer, '/events/create/free', createForm(title, city))).status).toBe(303);
    const id = eventIdByTitle(title);
    const tag = withDb((db) => db.prepare(
      'SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?',
    ).pluck().get(id)) as string;
    return { id, base: `/events/${tag.slice(1)}` };
  }

  // Defect caught: the news feed goes on sending readers to a renamed or moved
  // event under its old name, dates or town; or rewriting the item changes its
  // address, its date or its place in the feed.
  it('follows its organizer\'s change of name, dates and place, keeping its address and date', async () => {
    const ev = await openedFree('Umpqua Jam', 'Roseburg');
    const before = standing(ev.id, 'event_published');
    await edit(organizer, ev, { title: 'Umpqua Valley Jam', city: 'Oakland', start_date: `${YEAR}-07-03`, end_date: `${YEAR}-07-04` });
    const after = standing(ev.id, 'event_published');
    expect(after.title).toBe('Upcoming event: Umpqua Valley Jam');
    expect(after.body).toContain('Umpqua Valley Jam runs 3–4 July');
    expect(after.body).toContain('in Oakland, Oregon');
    expect(after.body).not.toContain('Roseburg');
    expect(kept(after)).toEqual(kept(before));
  });

  // Defect caught: a change the item never names, such as a time, rewrites it
  // and records an edit that changed nothing.
  it('leaves the item alone when only a time or the description changes', async () => {
    const ev = await openedFree('Rogue Jam', 'Medford');
    const before = standing(ev.id, 'event_published');
    await edit(organizer, ev, { start_time: '09:00', time_zone: 'America/Los_Angeles', description: 'Bring water.' });
    expect(standing(ev.id, 'event_published')).toEqual(before);
  });

  // Defect caught: a sanctioned event's announcement turns into the wording of
  // a free event's opening, or an administrator's correction reaches no item.
  it('follows an administrator\'s correction in the wording of each kind: sanctioned, results, canceled', async () => {
    const sanctioned = seedEvent({ title: 'Klamath Open', status: 'draft', organizer: director, city: 'Klamath Falls' });
    expect((await post(director, `${sanctioned.base}/sanction`, SANCTION_REQUEST)).status).toBe(303);
    expect((await post(admin, `/admin/work-queue/${openSanctionItem(sanctioned.id)}/sanction/approve`, { note: '' }, true)).status).toBe(303);
    await correct(sanctioned, { title: 'Klamath Basin Open', sanction_state: 'approved' });
    const published = standing(sanctioned.id, 'event_published');
    expect(published.title).toBe('Klamath Basin Open is sanctioned by IFPA');
    expect(published.body).toContain('IFPA has sanctioned Klamath Basin Open, which runs');

    const finished = seedEvent({ title: 'Deschutes Jam', organizer, endDaysAgo: 2 });
    withDb((db) => {
      const division = db.prepare("SELECT id FROM event_disciplines WHERE event_id = ? AND name = 'Division 0'").pluck().get(finished.id) as string;
      insertRegistrationDisciplineSelection(db, insertRegistration(db, finished.id, player, { status: 'confirmed' }), division, {});
    });
    expect((await commitResults(organizer, finished, `${RESULTS_HEADER}Division 0,,1,Member en-ben,,\n`)).status).toBe(303);
    await correct(finished, { title: 'Deschutes River Jam', sanction_state: 'none' });
    const results = standing(finished.id, 'event_results');
    expect(results.title).toBe('Results posted for Deschutes River Jam');
    expect(results.body).toContain('Deschutes River Jam');

    const off = seedEvent({ title: 'Siuslaw Open', city: 'Florence', organizer: director, sanction: 'approved' });
    expect((await post(director, `${off.base}/cancel`, { confirmed: '1', reason: 'Venue flooded' })).status).toBe(303);
    await correct(off, { city: 'Dunes City' });
    const canceled = standing(off.id, 'event_canceled');
    expect(canceled.title).toBe('Siuslaw Open is canceled');
    expect(canceled.body).toContain('in Dunes City');
  });

  // Defect caught: an organizer's edit wipes out the headline or the text an
  // administrator wrote; or, having found one of them rewritten, leaves the
  // other naming the old event.
  it('keeps an administrator\'s own title or text and still updates the other', async () => {
    const retitled = await openedFree('Alsea Jam', 'Waldport');
    await adminSaves(standing(retitled.id, 'event_published'), retitled, { title: 'Kick by the sea this summer' });
    await edit(organizer, retitled, { city: 'Yachats' });
    const first = standing(retitled.id, 'event_published');
    expect(first.title).toBe('Kick by the sea this summer');
    expect(first.body).toContain('in Yachats, Oregon');

    const rewritten = await openedFree('Nestucca Jam', 'Cloverdale');
    await adminSaves(standing(rewritten.id, 'event_published'), rewritten, { body: 'Camping at Cloverdale is free.' });
    await edit(organizer, rewritten, { title: 'Nestucca Bay Jam', city: 'Hebo' });
    const second = standing(rewritten.id, 'event_published');
    expect(second.title).toBe('Upcoming event: Nestucca Bay Jam');
    expect(second.body).toBe('Camping at Cloverdale is free.');
  });

  // Defect caught: once an administrator links an item to another event, the
  // event it was made for no longer updates it, or the other event's edit does.
  it('still follows the event it was made for after an administrator links it elsewhere', async () => {
    const own = await openedFree('Tillamook Jam', 'Tillamook');
    const other = await openedFree('Manzanita Jam', 'Manzanita');
    await adminSaves(standing(own.id, 'event_published'), other, {});
    await edit(organizer, other, { title: 'Manzanita Beach Jam' });
    expect(standing(own.id, 'event_published')).toMatchObject({ title: 'Upcoming event: Tillamook Jam', entity_id: other.id });
    await edit(organizer, own, { title: 'Tillamook Bay Jam' });
    expect(standing(own.id, 'event_published')).toMatchObject({ title: 'Upcoming event: Tillamook Bay Jam', entity_id: other.id });
  });
});
