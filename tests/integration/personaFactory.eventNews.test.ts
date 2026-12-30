/**
 * A persona's seeded event is announced in the news feed, as the real flow
 * announces a public event: a free event by its organizer when it is created,
 * a sanctioned one by the approving administrator. A free event seeded as
 * already over has no item, as when it is created that way. A visitor to a dev or
 * staging stack seeded with personas sees those items on the news page and
 * the home page band, each leading to its event.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type BetterSqlite3 from 'better-sqlite3';
import { newsItemPath } from '../fixtures/newsItemPath';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember } from '../fixtures/factories';
import { seedPersona, personaEventNewsId, type PersonaSpec, type PersonaEventSpec } from '../../src/testkit/personaFactory';
import { SEEDED_PERSONA_MEMBER_ID_PREFIX } from '../../src/lib/personaGuards';

const { dbPath } = setTestEnv('4986');

const ADMIN_ID = `${SEEDED_PERSONA_MEMBER_ID_PREFIX}evnews_admin`;

const COMPETITIONS: PersonaEventSpec['competitions'] = [
  { name: 'Open Singles Footbag Net', category: 'net', gameId: 'game_footbag_net', teamType: 'singles', gender: 'open', skill: 'open' },
];

function organizer(slug: string, title: string, sanctioned: boolean, startInDays = 40): PersonaSpec {
  return {
    slug, displayName: `Organizer ${slug}`, tier: 'tier1',
    testingUsage: 'Seeded event news check.', coverageNotes: ['organizer'],
    organizesEvent: {
      title, city: 'Boulder', region: 'CO', country: 'United States',
      description: 'A weekend of footbag.',
      startInDays, days: 2, deadlineDaysBefore: 5,
      competitions: COMPETITIONS,
      ...(sanctioned
        ? { sanctionedWithFees: { byPersona: 'evnews_admin', competitorCents: 2000, spectatorCents: 500 } }
        : {}),
    },
  };
}

let db: BetterSqlite3.Database;
let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'evnews_admin', is_admin: 1 });
  seedPersona(db, organizer('evnews_free', 'Free Kick Open', false));
  seedPersona(db, organizer('evnews_sanc', 'Sanctioned Net Classic', true));
  seedPersona(db, organizer('evnews_over', 'Finished Free Jam', false, -10));
  seedPersona(db, organizer('evnews_oversanc', 'Finished Sanctioned Classic', true, -10));
  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('a seeded persona event in the news feed', () => {
  it('records one automatic event item per event, credited to the act that would have published it', () => {
    const rows = db.prepare(`
      SELECT id, news_type, entity_type, entity_id, created_by, is_public, title
      FROM news_items WHERE entity_type = 'event' ORDER BY id
    `).all() as Array<Record<string, unknown>>;
    // A missing row is a seeded stack whose news page stays empty; a wrong
    // creator credits the announcement to someone who did not publish it.
    // A row for the finished free event tells a visitor it is still upcoming.
    expect(rows.map((r) => r.id).sort()).toEqual(
      ['evnews_free', 'evnews_oversanc', 'evnews_sanc'].map((slug) => personaEventNewsId(slug)).sort(),
    );
    const free = rows.find((r) => r.id === personaEventNewsId('evnews_free'));
    const sanc = rows.find((r) => r.id === personaEventNewsId('evnews_sanc'));
    expect(free).toMatchObject({
      news_type: 'event_published', entity_id: 'event-test-persona-evnews_free',
      created_by: `${SEEDED_PERSONA_MEMBER_ID_PREFIX}evnews_free`, is_public: 1,
    });
    expect(sanc).toMatchObject({
      news_type: 'event_published', entity_id: 'event-test-persona-evnews_sanc',
      created_by: ADMIN_ID, is_public: 1,
    });
    expect(String(free?.title)).toContain('Free Kick Open');
    expect(String(sanc?.title)).toContain('Sanctioned Net Classic');
  });

  // Defect caught: a seeded free event, once canceled, tells its organizer it
  // was a sanctioned one whose sanction was never requested, because the seed
  // left out when it opened, which creating or sanctioning an event records.
  it('records when each event opened, no later than its news', () => {
    const rows = db.prepare(`
      SELECT e.id, e.reg_opened_at, n.published_at FROM events e LEFT JOIN news_items n ON n.entity_id = e.id
    `).all() as Array<{ id: string; reg_opened_at: string | null; published_at: string | null }>;
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.reg_opened_at, row.id).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      if (row.published_at) expect(row.reg_opened_at! <= row.published_at, row.id).toBe(true);
    }
  });

  // Defect caught: a card about an event that is over still carries a
  // registration status, as if it were to come.
  it('shows a registration status beside the label only while the event is upcoming', async () => {
    const cards = (await request(createApp()).get('/news')).text.split('<article');
    const badges = (slug: string) => {
      const href = `href="${newsItemPath(db, personaEventNewsId(slug))}"`;
      const card = cards.find((c) => c.includes(href));
      expect(card, slug).toBeDefined();
      return (card!.match(/class="badge /g) ?? []).length;
    };
    // The label and the status, against the label alone.
    expect([badges('evnews_sanc'), badges('evnews_oversanc')]).toEqual([2, 1]);
  });

  it('lists both items on the news page and the home band, each item page leading to its event', async () => {
    const app = createApp();
    const news = await request(app).get('/news');
    const home = await request(app).get('/');
    expect(news.status).toBe(200);
    expect(home.status).toBe(200);
    // Each event's hashtag names the event, never the persona that organizes it.
    const EVENT_NAME: Record<string, string> = {
      evnews_free: 'free_kick_open', evnews_sanc: 'sanctioned_net_classic',
    };
    for (const slug of ['evnews_free', 'evnews_sanc']) {
      const itemHref = newsItemPath(db, personaEventNewsId(slug));
      // Absent here, a visitor to a seeded stack reads that there is no news.
      expect(news.text, `news page lists ${slug}`).toContain(`href="${itemHref}"`);
      expect(home.text, `home band lists ${slug}`).toContain(`href="${itemHref}"`);
      const item = await request(app).get(itemHref);
      expect(item.status).toBe(200);
      // The item names an event the visitor can reach; the event's key carries
      // the year it starts, which can be next year.
      const { start_date } = db.prepare(`SELECT start_date FROM events WHERE id = ?`)
        .get(`event-test-persona-${slug}`) as { start_date: string };
      expect(item.text).toContain(`href="/events/event_${start_date.slice(0, 4)}_${EVENT_NAME[slug]}"`);
    }
  });
});
