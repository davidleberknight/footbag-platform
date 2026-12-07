/**
 * Integration tests for all public app routes.
 * Covers: health, home, clubs, hof, events (list/year/detail), login, logout,
 * auth redirects, members index, and members detail.
 *
 * Strategy: set FOOTBAG_DB_PATH to a temp file before any module import so
 * that db.ts opens the test database. beforeAll builds the schema and inserts
 * test data via factories. afterAll removes the temp DB and WAL sidecars.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { cachedGet } from '../fixtures/cachedGet';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

import {
  insertMember,
  insertTag,
  insertEvent,
  insertDiscipline,
  insertResultsUpload,
  insertResultEntry,
  insertResultParticipant,
  insertHistoricalPerson,
  insertClub,
  insertCuratorVideo,
} from '../fixtures/factories';
import { SITE_MEDIA_SLOTS } from '../../src/content/siteMedia';

// ── Event keys (derived from tag_normalized, minus the leading #) ──────────────
const SPRING_CLASSIC_KEY = 'event_2026_spring_classic';
const BEAVER_OPEN_KEY    = 'event_2025_beaver_open';
const QUIET_OPEN_KEY     = 'event_2025_quiet_open';
const DRAFT_EVENT_KEY    = 'event_2026_draft_event';

// The open and draft events lie ahead of today, so a page leaving them out
// does so by status or layout, never because the date filter dropped them.
const SPRING_CLASSIC_START = isoDaysFromNow(60).slice(0, 10);
const SPRING_CLASSIC_END   = isoDaysFromNow(62).slice(0, 10);
const DRAFT_EVENT_START    = isoDaysFromNow(90).slice(0, 10);
const DRAFT_EVENT_END      = isoDaysFromNow(92).slice(0, 10);

// ── Person IDs for /history routes ───────────────────────────────────────────
const ALICE_ID = 'person-alice-001';
const BOB_ID   = 'person-bob-001';

// Set env vars BEFORE any module that reads them is imported.
// JWT/SES env vars come from tests/setup-env.ts (per-vitest-worker defaults).
const { dbPath } = setTestEnv('4192');

// Dynamic import after env is set so db.ts picks up the test database path.
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: typeof import('../../src/app').createApp;
// cachedGet-writes: the login, logout and CSP-report cases post inside a case
// with fresh requests; none of them changes a page this file reads through the
// shared cache.
const page = cachedGet(() => createApp());
import { createTestSessionJwt } from '../fixtures/factories';
import { isoDaysFromNow } from '../fixtures/clock';
import { assertSecureSessionCookie } from '../fixtures/assertSecureSessionCookie';

function validAuthCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: 'test-user', role: 'admin' })}`;
}

// A session presented under the bare name, which the application never reads.
function unprefixedAuthCookie(): string {
  return `footbag_session=${createTestSessionJwt({ memberId: 'test-user', role: 'admin' })}`;
}

async function buildTestDatabase(): Promise<void> {
  const db = createTestDb(dbPath);
  // Footbag Hacky: test member with login_email='footbag' (non-email identifier).
  // Password comes from STUB_PASSWORD env var (local dev's gitignored .env, or
  // the per-run default set in tests/setup-env.ts). Never hardcoded in git.
  const footbagHash = await hashTestPassword(process.env.STUB_PASSWORD!);
  insertMember(db, {
    id:                'member-footbag-hacky',
    slug:              'footbag_hacky',
    login_email:       'footbag',
    display_name:      'Footbag Hacky',
    password_hash:     footbagHash,
    email_verified_at: '2025-01-01T00:00:00.000Z',
  });

  // Admin test-user: target of the JWT produced by validAuthCookie().
  insertMember(db, {
    id: 'test-user',
    slug: 'test_user_admin',
    login_email: 'test-user@example.com',
    display_name: 'Test Admin',
    is_admin: 1,
  });

  // FK stub: required by event_results_uploads
  const memberId = insertMember(db);

  // Historical persons for /history routes
  insertHistoricalPerson(db, {
    person_id:       ALICE_ID,
    person_name:     'Alice Footbag',
    country:         'US',
    event_count:     1,
    placement_count: 1,
    hof_member:    1,
  });
  insertHistoricalPerson(db, {
    person_id:       BOB_ID,
    person_name:     'Bob Hackysack',
    country:         'CA',
    event_count:     1,
    placement_count: 2,
  });

  // ── Upcoming published event (no results) ──────────────────────────────────
  const springTagId = insertTag(db, {
    tag_normalized: `#${SPRING_CLASSIC_KEY}`,
    tag_display:    '#Event_2026_Spring_Classic',
  });
  insertEvent(db, {
    hashtag_tag_id: springTagId,
    title:          '2026 Spring Classic',
    status:         'reg_open',
    start_date:     SPRING_CLASSIC_START,
    end_date:       SPRING_CLASSIC_END,
    city:           'Portland',
    country:        'US',
  });

  // ── Completed event with results ───────────────────────────────────────────
  const beaverTagId = insertTag(db, {
    tag_normalized: `#${BEAVER_OPEN_KEY}`,
    tag_display:    '#Event_2025_Beaver_Open',
  });
  const beaverEventId = insertEvent(db, {
    hashtag_tag_id:        beaverTagId,
    title:                 '2025 Beaver Open',
    status:                'completed',
    start_date:            '2025-07-10',
    end_date:              '2025-07-12',
    city:                  'Corvallis',
    country:               'US',
    registration_status:   'closed',
  });
  const freestyleDiscId = insertDiscipline(db, beaverEventId, {
    name:                 'Freestyle',
    discipline_category:  'freestyle',
    sort_order:           1,
  });
  const shred30DiscId = insertDiscipline(db, beaverEventId, {
    name:                 'Shred30',
    discipline_category:  'freestyle',
    sort_order:           2,
  });
  const uploadId = insertResultsUpload(db, beaverEventId, memberId);

  // Freestyle: Alice #1, Bob #2
  const aliceFreestyleEntryId = insertResultEntry(db, beaverEventId, uploadId, freestyleDiscId, { placement: 1 });
  insertResultParticipant(db, aliceFreestyleEntryId, 'Alice Footbag', { participant_order: 1, historical_person_id: ALICE_ID });

  const bobFreestyleEntryId = insertResultEntry(db, beaverEventId, uploadId, freestyleDiscId, { placement: 2 });
  insertResultParticipant(db, bobFreestyleEntryId, 'Bob Hackysack', { participant_order: 1, historical_person_id: BOB_ID });

  // Shred30: Bob #1
  const bobShredEntryId = insertResultEntry(db, beaverEventId, uploadId, shred30DiscId, { placement: 1 });
  insertResultParticipant(db, bobShredEntryId, 'Bob Hackysack', { participant_order: 1, historical_person_id: BOB_ID });

  // ── Completed event without results ───────────────────────────────────────
  const quietTagId = insertTag(db, {
    tag_normalized: `#${QUIET_OPEN_KEY}`,
    tag_display:    '#Event_2025_Quiet_Open',
  });
  insertEvent(db, {
    hashtag_tag_id:      quietTagId,
    title:               '2025 Quiet Open',
    status:              'completed',
    start_date:          '2025-09-05',
    end_date:            '2025-09-07',
    city:                'Eugene',
    country:             'US',
    registration_status: 'closed',
  });

  // ── Draft event — must never appear publicly ───────────────────────────────
  const draftTagId = insertTag(db, {
    tag_normalized: `#${DRAFT_EVENT_KEY}`,
    tag_display:    '#Event_2026_Draft_Event',
  });
  insertEvent(db, {
    hashtag_tag_id: draftTagId,
    title:          '2026 Draft Event',
    status:         'draft',
    start_date:     DRAFT_EVENT_START,
    end_date:       DRAFT_EVENT_END,
  });

  // ── Clubs ──────────────────────────────────────────────────────────────────
  // USA club with region
  insertClub(db, {
    id:      'club-portland-001',
    name:    'Rose City Footbag',
    city:    'Portland',
    region:  'Oregon',
    country: 'USA',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_rose_city',
      tag_display:    '#club_rose_city',
      standard_type:  'club',
    }),
  });
  // USA club with region, different state
  insertClub(db, {
    id:      'club-boston-001',
    name:    'Boston Hackers',
    city:    'Boston',
    region:  'Massachusetts',
    country: 'USA',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_boston_hackers',
      tag_display:    '#club_boston_hackers',
      standard_type:  'club',
    }),
  });
  // International club, no region
  insertClub(db, {
    id:      'club-helsinki-001',
    name:    'Helsinki Footbag',
    city:    'Helsinki',
    region:  null,
    country: 'Finland',
    external_url: 'https://example.com/helsinki',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_helsinki',
      tag_display:    '#club_helsinki',
      standard_type:  'club',
    }),
  });
  // Archived club — must NOT appear in public listing
  insertClub(db, {
    id:      'club-archived-001',
    name:    'Old Defunct Club',
    city:    'Nowhere',
    country: 'USA',
    status:  'archived',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_old_defunct',
      tag_display:    '#club_old_defunct',
      standard_type:  'club',
    }),
  });

  // The game sections' demo clips, stored as curated media under the slot
  // each section plays.
  const curatorId = insertMember(db, { is_system: 1, slug: 'fh-app-routes' });
  for (const [path, slot] of [
    ['/golf', SITE_MEDIA_SLOTS.golf_demo],
    ['/sideline', SITE_MEDIA_SLOTS.circle_kicking_demo],
    ['/x-square', SITE_MEDIA_SLOTS.four_square_demo],
  ] as const) {
    const mediaId = insertCuratorVideo(db, {
      uploaderMemberId: curatorId,
      sourceFilename: slot.sourceFilename,
      slotTag: slot.expectedTags[1],
    });
    GAME_CLIPS[path] = `${mediaId}-video.mp4`;
  }

  db.close();
}

// The stored clip each game section plays, by page.
const GAME_CLIPS: Record<string, string> = {};

beforeAll(async () => {
  await buildTestDatabase();
  createApp = await importApp();
});

afterAll(() => {
  cleanupTestDb(dbPath);
});

// ── Health routes ──────────────────────────────────────────────────────────────

describe('GET /health/live', () => {
  it('returns 200 with ok:true', async () => {
    const res = await page('/health/live');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, check: 'live' });
  });

  it('returns JSON content-type', async () => {
    const res = await page('/health/live');
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('is accessible without authentication', async () => {
    const res = await page('/health/live');
    expect(res.status).toBe(200);
  });
});

describe('GET /health/ready', () => {
  it('returns 200 when database is reachable', async () => {
    const app = createApp();
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, check: 'ready' });
  });

  it('returns JSON content-type', async () => {
    const app = createApp();
    const res = await request(app).get('/health/ready');
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('does not leak per-check detail in the anonymous response', async () => {
    // Anonymous /health/ready must not surface container memory % or
    // per-check booleans to public callers. CWAgent publishes
    // mem_used_percent as a host metric; operators read it from
    // CloudWatch, not from this endpoint.
    const app = createApp();
    const res = await request(app).get('/health/ready');
    expect(res.body).toEqual({ ok: true, check: 'ready' });
    expect(res.body.checks).toBeUndefined();
  });

  it('is accessible without authentication', async () => {
    const app = createApp();
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
  });

  describe('memory-pressure gating', () => {
    // eslint-disable-next-line @typescript-eslint/consistent-type-imports
    let opsMod: typeof import('../../src/services/operationsPlatformService');

    afterEach(async () => {
      if (!opsMod) opsMod = await import('../../src/services/operationsPlatformService');
      opsMod.resetTestMemoryPercentForTests();
    });

    async function setMem(value: number | null): Promise<void> {
      if (!opsMod) opsMod = await import('../../src/services/operationsPlatformService');
      opsMod.setTestMemoryPercentForTests(value);
    }

    // Threshold-logic tests assert the gate fires via status + ok. Per-check
    // detail is intentionally absent from the anonymous response.

    it('returns 200 + ok=true when usage is under 90 percent', async () => {
      await setMem(50);
      const app = createApp();
      const res = await request(app).get('/health/ready');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });

    it('returns 503 + ok=false at the 90 percent boundary', async () => {
      await setMem(90);
      const app = createApp();
      const res = await request(app).get('/health/ready');
      expect(res.status).toBe(503);
      expect(res.body.ok).toBe(false);
    });

    it('returns 503 + ok=false above 90 percent', async () => {
      await setMem(95);
      const app = createApp();
      const res = await request(app).get('/health/ready');
      expect(res.status).toBe(503);
      expect(res.body.ok).toBe(false);
    });

    it('treats missing cgroup data as ready', async () => {
      await setMem(null);
      const app = createApp();
      const res = await request(app).get('/health/ready');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    });
  });
});

// ── Events landing ─────────────────────────────────────────────────────────────

describe('GET /events', () => {
  // Defect caught: the events landing stops listing an event that is open for
  // registration, so a visitor cannot find it to plan or register.
  it('lists an upcoming event open for registration', async () => {
    const res = await page('/events');
    expect(res.text).toContain('2026 Spring Classic');
  });

  it('includes archive year link for 2025 (completed events)', async () => {
    const res = await page('/events');
    expect(res.status).toBe(200);
    expect(res.text).toContain('/events/year/2025');
  });

  it('does not expose draft events', async () => {
    const res = await page('/events');
    expect(res.text).not.toContain('2026 Draft Event');
  });

  it('does not show completed events in the upcoming section', async () => {
    const res = await page('/events');
    // Completed events live in the archive, not upcoming
    expect(res.text).not.toContain('href="/events/event_2025_beaver_open"');
  });
});

// ── Events year archive ────────────────────────────────────────────────────────

describe('GET /events/year/:year', () => {
  it('shows all completed events for the requested year', async () => {
    const res = await page('/events/year/2025');
    expect(res.status).toBe(200);
    expect(res.text).toContain('2025 Beaver Open');
    expect(res.text).toContain('2025 Quiet Open');
  });

  it('shows event city for year-archive events', async () => {
    const res = await page('/events/year/2025');
    expect(res.text).toContain('Corvallis');
  });

  it('shows the event description on year-archive rows when present', async () => {
    const res = await page('/events/year/2025');
    expect(res.text).toContain('A test event.');
  });

  it('shows the standardized event hashtag on year-archive rows', async () => {
    const res = await page('/events/year/2025');
    expect(res.text).toContain('#Event_2025_Beaver_Open');
  });

  it('does not expose draft events in year archive', async () => {
    const res = await page(`/events/year/${DRAFT_EVENT_START.slice(0, 4)}`);
    expect(res.text).not.toContain('2026 Draft Event');
  });

  it('returns 200 for a valid year with no events (empty state)', async () => {
    const res = await page('/events/year/1999');
    expect(res.status).toBe(200);
  });

  it('returns 404 for a non-numeric year param', async () => {
    const res = await page('/events/year/notayear');
    expect(res.status).toBe(404);
  });

  it('returns 404 for year 0 (out of valid range)', async () => {
    const res = await page('/events/year/0');
    expect(res.status).toBe(404);
  });

  it('returns 404 for year 10000 (out of valid range)', async () => {
    const res = await page('/events/year/10000');
    expect(res.status).toBe(404);
  });
});

// ── Single event page ──────────────────────────────────────────────────────────

describe('GET /events/:eventKey', () => {
  it('shows event title on detail page', async () => {
    const res = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('2025 Beaver Open');
  });

  it('shows event city on detail page', async () => {
    const res = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(res.text).toContain('Corvallis');
  });

  it('shows the competition category name on detail page', async () => {
    const res = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(res.text).toContain('Freestyle');
  });

  it('shows result placements and participant names', async () => {
    const res = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(res.text).toContain('Alice Footbag');
    expect(res.text).toContain('Bob Hackysack');
  });

  it('ends a completed event with one back link to the year page that lists it, and an upcoming one with a link to the events landing', async () => {
    const backs = (html: string) =>
      [...html.matchAll(/<p class="page-back-link"><a href="([^"]+)"/g)].map((m) => m[1]);
    // A visitor on a completed event would otherwise lose its year's list; on
    // an upcoming event they would land on a year page that does not list it.
    const completed = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(backs(completed.text)).toEqual(['/events/year/2025']);
    const upcoming = await page(`/events/${SPRING_CLASSIC_KEY}`);
    expect(upcoming.status).toBe(200);
    expect(backs(upcoming.text)).toEqual(['/events']);
  });

  it('links participants to /history/ not /members/', async () => {
    const res = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(res.text).toContain(`/history/${ALICE_ID}`);
    expect(res.text).toContain(`/history/${BOB_ID}`);
    expect(res.text).not.toContain(`/members/${ALICE_ID}`);
    expect(res.text).not.toContain(`/members/${BOB_ID}`);
  });

  it('shows multiple competition categories when the event has them', async () => {
    const res = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(res.text).toContain('Freestyle');
    expect(res.text).toContain('Shred30');
    expect(res.text).not.toContain('Results are not yet available');
  });

  it('returns 200 for event without results and shows no-results message', async () => {
    const res = await page(`/events/${QUIET_OPEN_KEY}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('2025 Quiet Open');
    expect(res.text).toContain('Results are not yet available');
  });

  it('shows the sparse-data notice on an event with fewer than 3 competition categories or 10 placements', async () => {
    // Beaver Open has 2 competition categories and 3 placements — qualifies as sparse.
    const res = await page(`/events/${BEAVER_OPEN_KEY}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain("Historical results are incomplete, so some results from this event may be missing.");
  });

  it('does not show the sparse-data notice when the event has no results', async () => {
    // Quiet Open has no results; sparse notice is suppressed in favor of the no-results message.
    const res = await page(`/events/${QUIET_OPEN_KEY}`);
    expect(res.text).not.toContain("We know the data from this event is incomplete");
  });

  it('returns 200 for upcoming published event', async () => {
    const res = await page(`/events/${SPRING_CLASSIC_KEY}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('2026 Spring Classic');
  });

  // Defect caught: an event still to come shows a results section that can
  // only ever say there are none.
  it('upcoming event shows no results section', async () => {
    const res = await page(`/events/${SPRING_CLASSIC_KEY}`);
    expect(res.text).not.toContain('id="results"');
  });

  it('returns 404 for a draft event', async () => {
    const res = await page(`/events/${DRAFT_EVENT_KEY}`);
    expect(res.status).toBe(404);
  });

  it('returns 404 for a non-existent event key', async () => {
    const res = await page('/events/event_9999_does_not_exist');
    expect(res.status).toBe(404);
  });

  it('returns 404 for an invalid key format (no event_ prefix)', async () => {
    const res = await page('/events/not-a-valid-key');
    expect(res.status).toBe(404);
  });

  it('does not route /events/year/2025 as an eventKey', async () => {
    const res = await page('/events/year/2025');
    expect(res.status).toBe(200);
    expect(res.text).toContain('2025');
  });
});

// ── Home page ──────────────────────────────────────────────────────────────────

describe('GET /', () => {
  it('omits the Legacy Archive card when no archive URL is configured', async () => {
    const app = createApp();
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Legacy Archive');
  });

  it('gives a signed-in member no archive nav item when no archive URL is configured', async () => {
    // Defect: a member on a deployment with no archive is given a dead nav link.
    const res = await request(createApp()).get('/rules').set('Cookie', validAuthCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/href="(\/archive|null|)"/);
  });

  it('does not expose draft events', async () => {
    const app = createApp();
    const res = await request(app).get('/');
    expect(res.text).not.toContain('2026 Draft Event');
  });

  it('includes navigation links to events, clubs, hof, and bap', async () => {
    const app = createApp();
    const res = await request(app).get('/');
    expect(res.text).toContain('href="/events"');
    expect(res.text).toContain('href="/clubs"');
    expect(res.text).toContain('href="/hof"');
    expect(res.text).toContain('href="/bap"');
  });

  it('opens the document with a skip link pointing at the main element', async () => {
    const app = createApp();
    const res = await request(app).get('/');
    const skipAt = res.text.indexOf('class="skip-link"');
    const headerAt = res.text.indexOf('class="site-header"');
    expect(skipAt).toBeGreaterThan(-1);
    // It only helps if it precedes the nav it exists to skip past.
    expect(skipAt).toBeLessThan(headerAt);
    expect(res.text).toContain('href="#main-content"');
  });

  it('gives the main element the id and tabindex the skip link needs', async () => {
    const app = createApp();
    const res = await request(app).get('/');
    // Without tabindex the browser moves the viewport but not focus, so the
    // next Tab returns to the top of the nav and the skip link achieves nothing.
    expect(res.text).toContain('<main id="main-content" tabindex="-1">');
  });

  it('does not list Sideline as a coming-soon section', async () => {
    const app = createApp();
    const res = await request(app).get('/');
    // Sideline has its own card, so "Sideline Events" must not appear
    // paired with the coming-soon badge.
    expect(res.text).not.toMatch(/Sideline Events[\s\S]{0,400}badge-coming-soon/);
  });
});

// ── Game sections: X-Square, Golf, Sideline ───────────────────────────────

describe('game section pages (X-Square, Golf, Sideline)', () => {
  const GAME_PAGES = [
    { path: '/x-square', label: 'X-Square' },
    { path: '/golf',     label: 'Golf' },
    { path: '/sideline', label: 'Hack' },
  ];

  // Defect caught: a section's page renders without its own demo clip, or its
  // nav entry never shows as the one the visitor is on.
  it('renders each section with its own clip and its nav entry active', async () => {
    for (const { path, label } of GAME_PAGES) {
      const res = await page(path);
      expect(res.status, path).toBe(200);
      expect(res.text, `${path} clip`).toContain(GAME_CLIPS[path]);
      expect(res.text, path).toMatch(new RegExp(`<a href="${path}" class="active">${label}</a>`));
    }
  });

  // Defect caught: a section's demo clip sits still until clicked, plays with
  // sound, or is joined by a second autoplaying clip, where the page may carry
  // one muted demo clip that plays on arrival and no more; or it loses the
  // landscape frame the featured demo clips are drawn in.
  it('plays each section\'s one demo clip on arrival, muted and looping', async () => {
    for (const { path } of GAME_PAGES) {
      const res = await page(path);
      expect(res.text, path).toContain('<figure class="demo-video">');
      const videos = res.text.match(/<video\b[^>]*>/g) ?? [];
      expect(videos, path).toHaveLength(1);
      for (const attr of ['autoplay', 'muted', 'loop', 'playsinline', 'controls']) {
        expect(videos[0], `${path} ${attr}`).toMatch(new RegExp(`\\s${attr}(\\s|>|=)`));
      }
    }
  });

  // Defect caught: the golf artwork leaves the hero, where the net and
  // freestyle landings carry theirs, or turns up twice on the page.
  it('carries the golf artwork as the Golf hero mascot, once', async () => {
    const res = await page('/golf');
    const bodyStart = res.text.indexOf('class="wrapper sport-section"');
    expect(res.text.slice(0, bodyStart)).toContain('class="hero-mascot" src="/img/sideline-icon-golf.svg');
    expect(res.text.slice(bodyStart)).not.toContain('/img/sideline-icon-golf.svg');
  });

  // Defect caught: a game section loses its cartoon icon beside the heading.
  it('keeps each game icon beside its section heading', async () => {
    const sideline = await page('/sideline');
    expect(sideline.text).toMatch(/<img class="sport-section-icon" src="\/img\/sideline-icon-hackysack\.svg/);
    const xSquare = await page('/x-square');
    expect(xSquare.text.match(/<img class="sport-section-icon" src="\/img\/sideline-icon-twosquare\.svg/g)?.length).toBe(3);
  });

  // Defect caught: the X-Square hero loses its artwork, unlike every other
  // section landing.
  it('carries the 2-Square artwork as the X-Square hero mascot', async () => {
    const res = await page('/x-square');
    const bodyStart = res.text.indexOf('class="wrapper sport-section"');
    expect(res.text.slice(0, bodyStart)).toContain('class="hero-mascot" src="/img/sideline-icon-twosquare.svg');
  });

  // Defect caught: the 2-Square and 4-Square links point at the retired
  // sideline rules addresses instead of the X-Square rules.
  it('links 2-Square and 4-Square to the X-Square rules', async () => {
    const res = await page('/x-square');
    expect(res.text).toContain('href="/rules/x-square/2-square"');
    expect(res.text).toContain('href="/rules/x-square/4-square"');
    expect(res.text).not.toContain('/rules/sideline/');
  });

  // Defect caught: a game with its own section, or its clip, drifts back onto the
  // open-play page, or the page loses its pointer to the X-Square games.
  it('keeps Sideline to open play, pointing at the X-Square games', async () => {
    const res = await page('/sideline');
    expect(res.text).toContain('/img/sideline-hackysack-hero.svg');
    expect(res.text).toMatch(/<a href="\/x-square">[^<]+<\/a>/);
    expect(res.text).not.toContain(GAME_CLIPS['/x-square']);
    expect(res.text).not.toContain(GAME_CLIPS['/golf']);
    expect(res.text).not.toContain('href="/rules/');
  });

  // Defect caught: the Sideline page renders a second section beside circle
  // kicking, so a visitor reads the same game described twice.
  it('renders Sideline as one content section', async () => {
    const res = await page('/sideline');
    expect(res.text.match(/<section class="content-section"/g)?.length).toBe(1);
  });

  // Defect caught: the Hack menu entry drops the visitor partway down the
  // open-play page instead of at its top, or a second menu entry for the same
  // page comes back beside it.
  it('gives the open-play page one menu entry, opening at the top', async () => {
    const res = await page('/sideline');
    expect(res.text).not.toContain('href="/sideline#');
    const entries = res.text.match(/<a href="\/sideline"[^>]*>[^<]*<\/a>/g) ?? [];
    expect(entries, 'one entry each in header and footer').toHaveLength(2);
    for (const entry of entries) expect(entry).toBe('<a href="/sideline" class="active">Hack</a>');
  });

  it('contains no offsite rules links (no Google Docs, no YouTube tutorial, no footbag.org/rules)', async () => {
    for (const { path } of GAME_PAGES) {
      const res = await page(path);
      expect(res.text, path).not.toContain('docs.google.com');
      expect(res.text, path).not.toContain('youtube.com/watch');
      expect(res.text, path).not.toContain('footbag.org/rules');
      expect(res.text, path).not.toContain('target="_blank"');
    }
  });
});

// ── Clubs index ────────────────────────────────────────────────────────────────

describe('GET /clubs', () => {
  it('shows country names', async () => {
    const res = await page('/clubs');
    expect(res.status).toBe(200);
    expect(res.text).toContain('USA');
    expect(res.text).toContain('Finland');
  });

  it('shows the country count in the hero, and no club total', async () => {
    // A club total counts every recorded row whether or not anyone has confirmed
    // the club still exists, so as a headline it claimed the size of the active
    // club network. The country count is a claim about coverage, which holds.
    const res = await page('/clubs');
    expect(res.text).toContain('2 countries');
    expect(res.text).not.toMatch(/\d+ clubs/);
  });

  it('links to country pages', async () => {
    const res = await page('/clubs');
    expect(res.text).toContain('href="/clubs/usa"');
    expect(res.text).toContain('href="/clubs/finland"');
  });

  it('does not show individual club names or hashtags on the index', async () => {
    const res = await page('/clubs');
    expect(res.text).not.toContain('Rose City Footbag');
    expect(res.text).not.toContain('#club_rose_city');
  });

  it('does not show archived club countries if they have no active clubs', async () => {
    const res = await page('/clubs');
    expect(res.text).not.toContain('Old Defunct Club');
  });

  it('emits clubs-map-data JSON island carrying per-country memberCount + memberBin', async () => {
    const res = await page('/clubs');
    // The JSON island is a <script type="application/json" id="clubs-map-data">
    // populated from CountrySummary → mapDataJson. The world-map JS consumes
    // memberBin (0-4) to apply a sequential green choropleth class on each
    // country's SVG <path>. Guard the shape so the JS stays compatible.
    const m = res.text.match(
      /<script[^>]*id="clubs-map-data"[^>]*>(.*?)<\/script>/s,
    );
    expect(m, 'clubs-map-data script island missing').not.toBeNull();
    const data = JSON.parse(m![1]) as Array<Record<string, unknown>>;
    expect(data.length).toBeGreaterThan(0);
    for (const row of data) {
      expect(row).toHaveProperty('code');
      expect(row).toHaveProperty('slug');
      expect(row).toHaveProperty('name');
      expect(row).toHaveProperty('total');
      expect(row).toHaveProperty('memberCount');
      expect(row).toHaveProperty('memberBin');
      expect(typeof row.memberCount).toBe('number');
      expect([0, 1, 2, 3, 4, 5, 6]).toContain(row.memberBin);
    }
  });
});

// ── Clubs country page ─────────────────────────────────────────────────────────

describe('GET /clubs/:countrySlug', () => {
  it('shows clubs in the requested country', async () => {
    const res = await page('/clubs/usa');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Rose City Footbag');
    expect(res.text).toContain('Boston Hackers');
  });

  it('does not show clubs from other countries', async () => {
    const res = await page('/clubs/usa');
    expect(res.text).not.toContain('Helsinki Footbag');
  });

  it('shows region headings for clubs with regions', async () => {
    const res = await page('/clubs/usa');
    expect(res.text).toContain('Oregon');
    expect(res.text).toContain('Massachusetts');
  });

  it('links club names to club detail URLs', async () => {
    const res = await page('/clubs/usa');
    expect(res.text).toContain('href="/clubs/club_rose_city"');
    expect(res.text).toContain('href="/clubs/club_boston_hackers"');
  });

  it('renders data-club-id on each club entry', async () => {
    const res = await page('/clubs/usa');
    expect(res.text).toContain('data-club-id="club-portland-001"');
  });

  it('renders region anchor IDs for map integration', async () => {
    const res = await page('/clubs/usa');
    expect(res.text).toContain('id="region-oregon"');
    expect(res.text).toContain('id="region-massachusetts"');
  });

  it('does not show archived clubs', async () => {
    const res = await page('/clubs/usa');
    expect(res.text).not.toContain('Old Defunct Club');
  });

  it('shows external links for clubs that have them', async () => {
    const res = await page('/clubs/finland');
    expect(res.text).toContain('https://example.com/helsinki');
  });

  it('includes breadcrumb back to clubs index', async () => {
    const res = await page('/clubs/finland');
    expect(res.text).toContain('href="/clubs"');
  });

  it('returns 404 for an unknown country slug', async () => {
    const res = await page('/clubs/narnia');
    expect(res.status).toBe(404);
  });
});

// ── Club detail ────────────────────────────────────────────────────────────────

describe('GET /clubs/club_:clubKey', () => {
  it('shows the club name', async () => {
    const res = await page('/clubs/club_rose_city');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Rose City Footbag');
  });

  it('shows the club hashtag', async () => {
    const res = await page('/clubs/club_rose_city');
    expect(res.text).toContain('#club_rose_city');
  });

  it('leads back to its country through the breadcrumbs alone, with no second back link', async () => {
    const res = await page('/clubs/club_rose_city');
    // A visitor would otherwise lose the way up to the country list, or meet it twice.
    const crumbs = res.text.match(/<nav class="breadcrumb"[\s\S]*?<\/nav>/)?.[0] ?? '';
    expect(crumbs).toContain('href="/clubs/usa"');
    expect(res.text).not.toContain('page-back-link');
  });

  it('shows city and region', async () => {
    const res = await page('/clubs/club_rose_city');
    expect(res.text).toContain('Portland');
    expect(res.text).toContain('Oregon');
  });

  it('shows external URL when present', async () => {
    const res = await page('/clubs/club_helsinki');
    expect(res.text).toContain('https://example.com/helsinki');
  });

  it('includes breadcrumbs to clubs index and country page', async () => {
    const res = await page('/clubs/club_rose_city');
    expect(res.text).toContain('href="/clubs"');
    expect(res.text).toContain('href="/clubs/usa"');
  });

  it('returns 404 for an unknown club key', async () => {
    const res = await page('/clubs/club_nonexistent');
    expect(res.status).toBe(404);
  });

  it('returns 404 for an archived club', async () => {
    const res = await page('/clubs/club_old_defunct');
    expect(res.status).toBe(404);
  });
});

// ── HoF landing ────────────────────────────────────────────────────────────────

describe('GET /hof', () => {
  it('leaks no template artifacts into the page (a short-form Handlebars comment containing a mustache terminates early and spills its text)', async () => {
    const res = await page('/hof');
    expect(res.text).not.toContain('[object Object]');
    expect(res.text).not.toContain('}}');
    // Link markup held in paragraph text would show as escaped tags.
    expect(res.text).not.toContain('&lt;a ');
  });
});

// ── BAP landing page ──────────────────────────────────────────────────────────

describe('GET /bap', () => {
  it('leaks no template artifacts into the page (a short-form Handlebars comment containing a mustache terminates early and spills its text)', async () => {
    const res = await page('/bap');
    expect(res.text).not.toContain('[object Object]');
    expect(res.text).not.toContain('}}');
    // Link markup held in paragraph text would show as escaped tags.
    expect(res.text).not.toContain('&lt;a ');
  });
});

// ── Auth: login page ───────────────────────────────────────────────────────────

describe('GET /login', () => {
  it('returns 200 with login form for unauthenticated visitor', async () => {
    const app = createApp();
    const res = await request(app).get('/login');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<form');
    expect(res.text).toContain('name="email"');
    expect(res.text).toContain('name="password"');
  });

  it('redirects authenticated visitor to own profile', async () => {
    const app = createApp();
    const res = await request(app).get('/login').set('Cookie', validAuthCookie());
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/members/test_user_admin');
  });

  it('login page links to /password/forgot', async () => {
    const app = createApp();
    const res = await request(app).get('/login');
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/password/forgot"');
  });
});

// ── Auth: POST /login ──────────────────────────────────────────────────────────

describe('POST /login', () => {
  it('sets session cookie and redirects on valid credentials', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/login')
      .send(`email=footbag&password=${encodeURIComponent(process.env.STUB_PASSWORD!)}`)
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/members/footbag_hacky');
    const cookies: string[] = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie']
      : [res.headers['set-cookie']];
    expect(cookies.some((c: string) => c.startsWith('__Host-footbag_session='))).toBe(true);
    assertSecureSessionCookie(res.headers['set-cookie']);
  });

  it('returns 200 with error message on wrong password', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/login')
      .send('email=footbag&password=wrongpassword')
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Invalid email or password. Please try again.');
  });

  it('returns 200 with error message on unknown username', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/login')
      .send('email=nobody@example.com&password=wrongpassword')
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Invalid email or password. Please try again.');
  });
});

// ── Auth: the session cookie's host-prefixed name ─────────────────────────────
//
// The session cookie is named with the `__Host-` prefix on every transport, and
// only that name is ever read. The prefix is enforced by the browser, which
// discards a cookie so named unless it is Secure, carries no Domain and is
// rooted at "/", and that is what stops another host on the same registrable
// domain from setting a cookie of this name that shadows the real session.
// Reading the bare name as a fallback would hand that shadowing cookie the
// acceptance the prefix exists to deny, so the bare name is ignored outright.

describe('session cookie host-prefixed name', () => {
  it('issues the session cookie under the prefixed name with the attributes the prefix requires', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/login')
      .send(`email=footbag&password=${encodeURIComponent(process.env.STUB_PASSWORD!)}`)
      .set('Content-Type', 'application/x-www-form-urlencoded');
    expect(res.status).toBe(303);
    assertSecureSessionCookie(res.headers['set-cookie']);
  });

  it('ignores a session presented under the bare cookie name', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/login')
      .set('Cookie', unprefixedAuthCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="password"');
  });

  it('clears the prefixed cookie with attributes matching the ones it was set with', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/logout')
      .set('Cookie', validAuthCookie());
    expect(res.status).toBe(303);
    const cookies: string[] = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie']
      : [res.headers['set-cookie'] ?? ''];
    const cleared = cookies.find((c: string) => c.startsWith('__Host-footbag_session='));
    expect(cleared).toBeDefined();
    expect(cleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    expect(cleared).toMatch(/;\s*Secure\b/i);
    expect(cleared).toMatch(/;\s*Path=\/(;|$)/i);
    expect(cleared).not.toMatch(/;\s*Domain=/i);
  });
});

// ── Auth: POST /logout ─────────────────────────────────────────────────────────

describe('POST /logout', () => {
  it('clears the session cookie and redirects to /', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/logout')
      .set('Cookie', validAuthCookie());
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
    const cookies: string[] = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie']
      : [res.headers['set-cookie'] ?? ''];
    const sessionCookie = cookies.find((c: string) => c.startsWith('__Host-footbag_session='));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it('preserves flash cookie across redirects — only clears when banner actually renders', async () => {
    const app = createApp();
    // Get a real signed logout flash cookie via POST /logout.
    const logoutRes = await request(app)
      .post('/logout')
      .set('Cookie', validAuthCookie());
    const logoutSetCookie: string[] = Array.isArray(logoutRes.headers['set-cookie'])
      ? logoutRes.headers['set-cookie']
      : [logoutRes.headers['set-cookie'] ?? ''];
    const flashValue = logoutSetCookie
      .find((c: string) => c.startsWith('footbag_flash='))!
      .split(';')[0];

    // Simulate: logout landed on a redirect-only response (e.g., protected
    // page bounce). Flash cookie must survive and be cleared only by the
    // eventual page render.
    const redirectOnly = await request(app)
      .get('/clubs/create')
      .set('Cookie', flashValue);
    expect(redirectOnly.status).toBe(302);
    const redirectCookies: string[] = Array.isArray(redirectOnly.headers['set-cookie'])
      ? redirectOnly.headers['set-cookie']
      : [redirectOnly.headers['set-cookie'] ?? ''];
    const redirectCleared = redirectCookies.find((c: string) => c.startsWith('footbag_flash='));
    expect(redirectCleared).toBeUndefined();

    // Now actually render a page with the flash cookie still set.
    const rendered = await request(app)
      .get('/')
      .set('Cookie', flashValue);
    expect(rendered.text).toContain('You have been logged out.');
    const renderedCookies: string[] = Array.isArray(rendered.headers['set-cookie'])
      ? rendered.headers['set-cookie']
      : [rendered.headers['set-cookie'] ?? ''];
    const renderedCleared = renderedCookies.find((c: string) => c.startsWith('footbag_flash='));
    expect(renderedCleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  });

  it('sets logout flash cookie then shows banner on next page; banner gone after', async () => {
    const app = createApp();
    const logoutRes = await request(app)
      .post('/logout')
      .set('Cookie', validAuthCookie());
    const cookies: string[] = Array.isArray(logoutRes.headers['set-cookie'])
      ? logoutRes.headers['set-cookie']
      : [logoutRes.headers['set-cookie'] ?? ''];
    const flashCookie = cookies.find((c: string) => c.startsWith('footbag_flash='));
    expect(flashCookie).toBeDefined();
    const flashValue = flashCookie!.split(';')[0];

    const landing = await request(app).get('/').set('Cookie', flashValue);
    expect(landing.status).toBe(200);
    expect(landing.text).toContain('You have been logged out.');
    const landingCookies: string[] = Array.isArray(landing.headers['set-cookie'])
      ? landing.headers['set-cookie']
      : [landing.headers['set-cookie'] ?? ''];
    const clearedFlash = landingCookies.find((c: string) => c.startsWith('footbag_flash='));
    expect(clearedFlash).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);

    const next = await request(app).get('/');
    expect(next.text).not.toContain('You have been logged out.');
  });

  it('clearFlash mirrors writeFlash Secure attribute under HTTPS', async () => {
    const app = createApp();
    const logoutRes = await request(app)
      .post('/logout')
      .set('Cookie', validAuthCookie())
      .set('x-forwarded-proto', 'https');
    const logoutCookies: string[] = Array.isArray(logoutRes.headers['set-cookie'])
      ? logoutRes.headers['set-cookie']
      : [logoutRes.headers['set-cookie'] ?? ''];
    const flashCookie = logoutCookies.find((c: string) => c.startsWith('footbag_flash='));
    expect(flashCookie).toBeDefined();
    expect(flashCookie).toMatch(/;\s*Secure\b/i);
    const flashValue = flashCookie!.split(';')[0];

    const landing = await request(app)
      .get('/')
      .set('Cookie', flashValue)
      .set('x-forwarded-proto', 'https');
    expect(landing.status).toBe(200);
    const landingCookies: string[] = Array.isArray(landing.headers['set-cookie'])
      ? landing.headers['set-cookie']
      : [landing.headers['set-cookie'] ?? ''];
    const clearedFlash = landingCookies.find((c: string) => c.startsWith('footbag_flash='));
    expect(clearedFlash).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    expect(clearedFlash).toMatch(/;\s*Secure\b/i);
  });
});

// ── History: detail page ───────────────────────────────────────────────────────

describe('GET /history/:personId', () => {
  it('returns 200 for HoF player without auth (public)', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${ALICE_ID}`);
    expect(res.status).toBe(200);
  });

  it('shows a signed-out visitor a non-HoF player\'s results but not the derived career aggregates', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${BOB_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Shred30');
    expect(res.text).not.toContain('Podiums');
  });

  it('shows a member the same results and no career aggregates either', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${BOB_ID}`).set('Cookie', validAuthCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Shred30');
    expect(res.text).not.toContain('Podiums');
  });

  it('hides the career aggregates on an honoree page from a signed-out visitor, keeping the results', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${ALICE_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('2025 Beaver Open');
    expect(res.text).not.toContain('Podiums');
  });

  it('shows player name on detail page', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${ALICE_ID}`);
    expect(res.text).toContain('Alice Footbag');
  });

  it("shows Alice's event result at 2025 Beaver Open", async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${ALICE_ID}`);
    expect(res.text).toContain('2025 Beaver Open');
    expect(res.text).toContain('Freestyle');
  });

  it("shows Bob's multiple results including Shred30 win", async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${BOB_ID}`).set('Cookie', validAuthCookie());
    expect(res.text).toContain('2025 Beaver Open');
    expect(res.text).toContain('Freestyle');
    expect(res.text).toContain('Shred30');
  });

  it('carries no back link, since no page is its parent, and keeps one section-heading system', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${ALICE_ID}`);
    expect(res.status).toBe(200);
    // A visitor would otherwise be sent to a page unrelated to the record.
    expect(res.text).not.toContain('page-back-link');
    // Every section heading sits in the shared wrapper, so headings on this
    // page share one size and rhythm.
    const h2s = res.text.match(/<h2[^>]*>/g) ?? [];
    expect(h2s.length).toBeGreaterThan(0);
    expect(res.text).not.toMatch(/<h2 class=/);
    expect(res.text.match(/<div class="section-heading">\s*<h2>/g) ?? []).toHaveLength(h2s.length);
  });

  it('says in the hero that a record with no honor is a historical record, and adds nothing to an honoree hero', async () => {
    const app = createApp();
    const heroSubtitles = (html: string) =>
      (html.match(/<div class="hero hero-sm">[\s\S]*?<\/div>\s*<\/div>/)?.[0].match(/class="hero-subtitle"/g) ?? []).length;
    // Without it a visitor on a plain competitor's page cannot tell the record
    // from a member account; an honoree's hero already says what they are.
    const plain = await request(app).get(`/history/${BOB_ID}`);
    expect(heroSubtitles(plain.text)).toBe(1);
    const honoree = await request(app).get(`/history/${ALICE_ID}`);
    expect(heroSubtitles(honoree.text)).toBe(1);
  });

  it('returns 404 for non-existent player', async () => {
    const app = createApp();
    const res = await request(app).get('/history/person-does-not-exist');
    expect(res.status).toBe(404);
  });
});

// ── 404 catch-all ──────────────────────────────────────────────────────────────

describe('GET /nonexistent-route', () => {
  it('returns 404 for an unknown route', async () => {
    const app = createApp();
    const res = await request(app).get('/this-route-does-not-exist');
    expect(res.status).toBe(404);
  });

  it('renders the Page Not Found message', async () => {
    const app = createApp();
    const res = await request(app).get('/this-route-does-not-exist');
    expect(res.text).toContain('Page Not Found');
  });
});

// /csp-report logs only the standard `csp-report` key. Logging the whole
// request body would let an attacker inflate CloudWatch log volume by
// POSTing arbitrarily-structured JSON up to the body-parser cap.
describe('POST /csp-report', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let loggerMod: typeof import('../../src/config/logger');
  let warnSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeAll(async () => {
    loggerMod = await import('../../src/config/logger');
  });

  afterEach(() => {
    warnSpy?.mockRestore();
    warnSpy = undefined;
  });

  it('logs only the standard csp-report key, not the full body', async () => {
    warnSpy = vi.spyOn(loggerMod.logger, 'warn').mockImplementation(() => undefined);
    const app = createApp();
    const realViolation = {
      'csp-report': {
        'document-uri': 'https://example.com/page',
        'violated-directive': 'script-src',
        'blocked-uri': 'inline',
      },
    };
    // Attacker-controlled extra keys at the top level must not reach the log.
    const inflatedBody = {
      ...realViolation,
      'attacker-padding': 'x'.repeat(50000),
      'another-key': { nested: 'y'.repeat(20000) },
    };
    const res = await request(app)
      .post('/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send(JSON.stringify(inflatedBody));
    expect(res.status).toBe(204);
    expect(warnSpy).toHaveBeenCalledOnce();
    const logged = warnSpy.mock.calls[0]![1] as Record<string, unknown>;
    expect(logged.cspReport).toEqual(realViolation['csp-report']);
    // No top-level field carries the inflated keys.
    expect(JSON.stringify(logged)).not.toContain('attacker-padding');
    expect(JSON.stringify(logged)).not.toContain('another-key');
  });

  // Opening an image or stylesheet directly shows it in the browser's own viewer,
  // which the policy refuses; a log line there is noise nobody can act on, while
  // the same violation on a rendered page is still reported.
  it('drops a report from a static file opened directly, and keeps one from a page', async () => {
    warnSpy = vi.spyOn(loggerMod.logger, 'warn').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(loggerMod.logger, 'info').mockImplementation(() => undefined);
    try {
      const app = createApp();
      const report = (documentUri: string) => JSON.stringify({
        'csp-report': { 'document-uri': documentUri, 'violated-directive': 'style-src-attr', 'blocked-uri': 'inline' },
      });
      const asset = await request(app).post('/csp-report')
        .set('Content-Type', 'application/csp-report').send(report('http://localhost:3000/img/ifpa-logo-large.png'));
      expect(asset.status).toBe(204);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();

      const pageReport = await request(app).post('/csp-report')
        .set('Content-Type', 'application/csp-report').send(report('http://localhost:3000/ifpa/sanctioning-guidelines'));
      expect(pageReport.status).toBe(204);
      expect(warnSpy).toHaveBeenCalledOnce();
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('accepts application/reports+json (modern Reporting API)', async () => {
    warnSpy = vi.spyOn(loggerMod.logger, 'warn').mockImplementation(() => undefined);
    const app = createApp();
    const res = await request(app)
      .post('/csp-report')
      .set('Content-Type', 'application/reports+json')
      .send(JSON.stringify({ 'csp-report': { 'violated-directive': 'frame-src' } }));
    expect(res.status).toBe(204);
    expect(warnSpy).toHaveBeenCalledOnce();
  });
});

describe('rate-limit refusal log line', () => {
  // Defect caught: the serving process registers no refusal listener, so no
  // refusal reaches the log and the refusal-volume alarm counts nothing while a
  // lockout campaign runs; or the line carries the key, leaking an address.
  it('writes one warning naming only the action for each refusal the app sees', async () => {
    const loggerMod = await import('../../src/config/logger');
    const limiter = await import('../../src/services/rateLimitService');
    const warn = vi.spyOn(loggerMod.logger, 'warn').mockImplementation(() => undefined);
    try {
      const key = 'login:someone@example.com:203.0.113.9';
      limiter.hit(key, 1, 5);
      limiter.hit(key, 1, 5);
      const refusals = warn.mock.calls.filter(([msg]) => msg === 'rate_limit.refused');
      expect(refusals).toEqual([['rate_limit.refused', { action: 'login' }]]);
    } finally {
      warn.mockRestore();
      limiter.resetRateLimitForTests();
    }
  });
});

