/**
 * Integration tests for POST /clubs/create (M_Create_Club).
 *
 * Verifies auth gates, tier gates, happy path (club + tag + leader +
 * affiliation rows), validation errors, business rule errors (co-lead
 * cap, current-club cap, exact duplicate, tag collision), and work
 * queue item insertion when no contact method is provided.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import {
  insertClub,
  insertTag,
  insertMemberClubAffiliation,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertActivePlayerGrant,
  createMemberAtTier,
  createTestSessionJwt,
  completeOnboarding,
  insertClubLeader,
  insertClubInsightNote,
  insertClubViabilitySignal,
  insertEvent,
  insertMember,
} from '../fixtures/factories';
import BetterSqlite3 from 'better-sqlite3';

const { dbPath } = setTestEnv('3097');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;

// Each member is dedicated to a single test or test group to avoid
// cross-test state pollution (creating a club makes the member a leader).
const HAPPY_ID        = 'cc-happy';
const HAPPY_SLUG      = 'cc_happy';
const TIER0_LAPSED_ID   = 'cc-tier0-lapsed';
const TIER0_LAPSED_SLUG = 'cc_tier0_lapsed';
const TIER0_NEVER_ID    = 'cc-tier0-never';
const TIER0_NEVER_SLUG  = 'cc_tier0_never';
const LEADER_ID       = 'cc-leader';
const LEADER_SLUG     = 'cc_leader';
const COLEAD_TWO_ID   = 'cc-colead-two';
const COLEAD_TWO_SLUG = 'cc_colead_two';
const CAPPED_ID       = 'cc-capped';
const CAPPED_SLUG     = 'cc_capped';
const VALID_ERR_ID    = 'cc-valid-err';
const VALID_ERR_SLUG  = 'cc_valid_err';
const DUP_ID          = 'cc-dup';
const DUP_SLUG        = 'cc_dup';
const TAG_COLL_ID     = 'cc-tag-coll';
const TAG_COLL_SLUG   = 'cc_tag_coll';
const SLUG_DERIVE_ID  = 'cc-slug-derive';
const SLUG_DERIVE_SLUG = 'cc_slug_derive';
const WQ_ID           = 'cc-wq';
const WQ_SLUG         = 'cc_wq';
const REPEAT_ID       = 'cc-repeat';
const REPEAT_SLUG     = 'cc_repeat';

function authCookie(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

/** What a create would add for this member: the club's tag, their co-leader rows, their current clubs. */
function rowCounts(memberId: string, tagNormalized: string): { tags: number; leaders: number; current: number } {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    const count = (sql: string, ...params: unknown[]): number =>
      (db.prepare(sql).get(...params) as { n: number }).n;
    return {
      tags:    count('SELECT COUNT(*) AS n FROM tags WHERE tag_normalized = ?', tagNormalized),
      leaders: count('SELECT COUNT(*) AS n FROM club_leaders WHERE member_id = ?', memberId),
      current: count('SELECT COUNT(*) AS n FROM member_club_affiliations WHERE member_id = ? AND is_current = 1', memberId),
    };
  } finally {
    db.close();
  }
}

/** The clubs a drawn form listed, as its answer carries them back. */
function shownClubs(html: string): Record<string, string> {
  const shown = /name="shown_clubs" value="([^"]*)"/.exec(html)?.[1];
  return shown === undefined ? {} : { shown_clubs: shown };
}

function formData(overrides: Record<string, string> = {}): string {
  const defaults: Record<string, string> = {
    name: 'Mile High Footbag',
    description: 'We meet every Sunday.',
    city: 'Denver',
    region: 'Colorado',
    country: 'United States',
    contactEmail: 'info@milehigh.org',
    whatsapp: '',
    slug: 'denver',
    // The creators here keep their email hidden, so each agrees to show it.
    show_email: '1',
  };
  const merged = { ...defaults, ...overrides };
  return Object.entries(merged)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

/** The form as a creator sends it once shown the city's other clubs: theirs is different from each. */
async function saidDifferent(memberId: string, overrides: Record<string, string>): Promise<string> {
  const asked = await request(createApp())
    .post('/clubs/create').set('Cookie', authCookie(memberId)).type('form').send(formData(overrides));
  const shown = shownClubs(asked.text);
  expect(shown).toHaveProperty('shown_clubs');
  return formData({ ...overrides, confirm_near_matches: '1', ...shown });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);

  createMemberAtTier(db, { id: HAPPY_ID, slug: HAPPY_SLUG, tier: 'tier1' });
  // A lapsed-AP Tier 0 member: the one-time Active Player period was spent and
  // has expired, so the create-club bootstrap no longer applies -> denied.
  createMemberAtTier(db, { id: TIER0_LAPSED_ID, slug: TIER0_LAPSED_SLUG, tier: 'tier0' });
  insertActivePlayerGrant(db, {
    member_id: TIER0_LAPSED_ID,
    change_type: 'grant',
    reason_code: 'club_join_one_time_active_player_grant',
    new_active_player_expires_at: '2020-01-01T00:00:00.000Z',
  });
  // A never-AP Tier 0 member: without Active Player, cannot create a club.
  createMemberAtTier(db, { id: TIER0_NEVER_ID, slug: TIER0_NEVER_SLUG, tier: 'tier0' });
  createMemberAtTier(db, { id: VALID_ERR_ID, slug: VALID_ERR_SLUG, tier: 'tier1' });
  createMemberAtTier(db, { id: DUP_ID, slug: DUP_SLUG, tier: 'tier1' });
  createMemberAtTier(db, { id: TAG_COLL_ID, slug: TAG_COLL_SLUG, tier: 'tier1' });
  createMemberAtTier(db, { id: SLUG_DERIVE_ID, slug: SLUG_DERIVE_SLUG, tier: 'tier1' });
  createMemberAtTier(db, { id: WQ_ID, slug: WQ_SLUG, tier: 'tier1' });
  createMemberAtTier(db, { id: REPEAT_ID, slug: REPEAT_SLUG, tier: 'tier1' });
  for (const mid of [HAPPY_ID, TIER0_LAPSED_ID, TIER0_NEVER_ID, VALID_ERR_ID, DUP_ID, TAG_COLL_ID, SLUG_DERIVE_ID, WQ_ID, REPEAT_ID]) {
    completeOnboarding(db, mid);
  }

  // Member who already co-leads three clubs, a current member of each. The
  // first is stored under the country the create form stores, so the same
  // name typed on the form is an exact match for it.
  createMemberAtTier(db, { id: LEADER_ID, slug: LEADER_SLUG, tier: 'tier1' });
  completeOnboarding(db, LEADER_ID);
  const leaderClubs = [
    insertClub(db, { name: 'Existing Leader Club', city: 'Portland', region: 'Oregon', country: 'United States' }),
    insertClub(db, { name: 'Second Leader Club', city: 'Salem', country: 'United States' }),
    insertClub(db, { name: 'Third Leader Club', city: 'Eugene', country: 'United States' }),
  ];
  for (const [i, clubId] of leaderClubs.entries()) {
    insertMemberClubAffiliation(db, LEADER_ID, clubId, { is_primary: i === 0 ? 1 : 0 });
    insertClubLeader(db, { club_id: clubId, member_id: LEADER_ID });
  }

  // Member who co-leads two clubs, a current member of each.
  createMemberAtTier(db, { id: COLEAD_TWO_ID, slug: COLEAD_TWO_SLUG, tier: 'tier1' });
  completeOnboarding(db, COLEAD_TWO_ID);
  for (const [i, name] of ['Two Led Club A', 'Two Led Club B'].entries()) {
    const clubId = insertClub(db, { name, city: 'Tacoma', country: 'United States' });
    insertMemberClubAffiliation(db, COLEAD_TWO_ID, clubId, { is_primary: i === 0 ? 1 : 0 });
    insertClubLeader(db, { club_id: clubId, member_id: COLEAD_TWO_ID });
  }

  // Capped member: already has 3 club affiliations
  createMemberAtTier(db, { id: CAPPED_ID, slug: CAPPED_SLUG, tier: 'tier1' });
  completeOnboarding(db, CAPPED_ID);
  for (let i = 1; i <= 3; i += 1) {
    const capClub = insertClub(db, { name: `Cap Club ${i}`, city: `City${i}`, country: `Country${i}` });
    insertMemberClubAffiliation(db, CAPPED_ID, capClub, { is_primary: i === 1 ? 1 : 0 });
  }

  // Existing club for duplicate-name check
  insertClub(db, {
    name: 'Helsinki Hackers',
    city: 'Helsinki',
    country: 'Finland',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_helsinki',
      standard_type: 'club',
    }),
  });

  // Reserved tag for tag-collision check
  insertTag(db, {
    tag_normalized: '#club_iceland_taken_slug',
    standard_type: 'club',
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /clubs/create', () => {
  it('redirects to login when unauthenticated', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/create');
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });

  it('renders form for authenticated user', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/clubs/create')
      .set('Cookie', authCookie(HAPPY_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Create a Club');
    expect(res.text).toContain('#club_');
  });

  // Defect caught: a member at a club limit fills in the whole form, photo and
  // all, and is told only then that no club of theirs could have been made.
  it.each([
    ['co-leads three clubs', LEADER_ID], ['is in three clubs', CAPPED_ID],
  ])('a member who %s gets the refusal a submit gives, in place of the form', async (_who, memberId) => {
    const page = await request(createApp()).get('/clubs/create').set('Cookie', authCookie(memberId));
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('action="/clubs/create"');
    const submitted = await request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(memberId)).type('form')
      .send(formData({ name: 'Over The Limit', slug: 'over_limit' }));
    expect(submitted.status).toBe(422);
    const refusal = (html: string) => /class="form-error-banner"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1]
      ?.replace(/<[^>]+>/g, '').trim();
    expect(refusal(page.text)).toBeTruthy();
    expect(refusal(page.text)).toBe(refusal(submitted.text));
  });

  it('refuses a lapsed Active Player member and names the benefit instead of the generic wall', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/clubs/create')
      .set('Cookie', authCookie(TIER0_LAPSED_ID));
    expect(res.status).toBe(403);
    expect(res.text).toContain('Starting a new club is a Tier 1 benefit');
    expect(res.text).toContain('Upgrade Your Membership');
    expect(res.text).not.toContain('have permission to view this page');
  });

  it('form states what creating makes you and points at the clubs page', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/clubs/create')
      .set('Cookie', authCookie(HAPPY_ID));
    expect(res.status).toBe(200);
    // The gate decides who reaches this page, so the page does not restate
    // the requirement to a reader who has already met it.
    expect(res.text).not.toContain('requires IFPA Membership');
    expect(res.text).toContain('href="/clubs"');
  });

  it('tells the member the hashtag is the club address and only an administrator changes it later', async () => {
    const res = await request(createApp())
      .get('/clubs/create')
      .set('Cookie', authCookie(HAPPY_ID));
    expect(res.status).toBe(200);
    // No member path moves a hashtag after creation, so a creator who is not
    // told so learns it only once a typo needs an administrator to correct it.
    expect(res.text).toContain('only an administrator can change it');
    expect(res.text).toContain('the address of its page');
  });
});

describe('POST /clubs/create', () => {
  it('redirects to login when unauthenticated', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData());
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });

  it('returns 403 for a lapsed-AP Tier 0 member', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(TIER0_LAPSED_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData());
    expect(res.status).toBe(403);
  });

  it('returns 403 for a never-AP Tier 0 member and grants no Active Player period', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(TIER0_NEVER_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Bootstrap Footbag', city: 'Boulder', slug: 'boulder' }));
    expect(res.status).toBe(403);

    // Creating a club requires Tier 1 benefits and grants no Active Player
    // period, so a no-history Tier 0 member remains inactive.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const ap = db.prepare(
      `SELECT is_active_player FROM member_active_player_current WHERE member_id = ?`,
    ).get(TIER0_NEVER_ID) as { is_active_player: number };
    db.close();
    expect(ap.is_active_player).toBe(0);
  });

  it('creates club on success and redirects to club page', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(HAPPY_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData());
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/clubs/club_usa_denver');

    const detail = await request(app)
      .get('/clubs/club_usa_denver')
      .set('Cookie', authCookie(HAPPY_ID));
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('Mile High Footbag');
  });

  it('inserts tag, club, leader, and affiliation rows', async () => {
    const db = new BetterSqlite3(dbPath, { readonly: true });

    const tag = db.prepare(`SELECT * FROM tags WHERE tag_normalized = '#club_usa_denver'`).get() as Record<string, unknown>;
    expect(tag).toBeDefined();
    expect(tag.is_standard).toBe(1);
    expect(tag.standard_type).toBe('club');

    const club = db.prepare(`SELECT * FROM clubs WHERE hashtag_tag_id = ?`).get(tag.id) as Record<string, unknown>;
    expect(club).toBeDefined();
    expect(club.name).toBe('Mile High Footbag');
    expect(club.city).toBe('Denver');
    expect(club.country).toBe('United States');
    expect(club.status).toBe('active');

    const leader = db.prepare(`SELECT * FROM club_leaders WHERE club_id = ? AND member_id = ?`).get(club.id, HAPPY_ID) as Record<string, unknown>;
    expect(leader).toBeDefined();
    expect(leader.role).toBe('co-leader');

    const aff = db.prepare(`SELECT * FROM member_club_affiliations WHERE club_id = ? AND member_id = ?`).get(club.id, HAPPY_ID) as Record<string, unknown>;
    expect(aff).toBeDefined();
    expect(aff.is_current).toBe(1);
    expect(aff.is_primary).toBe(1);
    expect(aff.source).toBe('member_self_service');

    const audit = db.prepare(`SELECT * FROM audit_entries WHERE action_type = 'club.created' AND entity_id = ?`).get(club.id) as Record<string, unknown>;
    expect(audit).toBeDefined();

    db.close();
  });

  // Defect caught: a new club stores a place name too long for the pages that
  // show it, or the limit appears only after the form is sent.
  it('refuses a city or state over 100 characters under its field, and the form holds typing to that', async () => {
    const send = (overrides: Record<string, string>) => request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(VALID_ERR_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Long Place Club', slug: 'long_place', country: 'Germany', region: '', ...overrides }));
    for (const field of ['city', 'region']) {
      const res = await send({ [field]: 'x'.repeat(101) });
      expect(res.status, field).toBe(422);
      expect(res.text, field).toMatch(new RegExp(`<input[^>]*name="${field}"[^>]*maxlength="100"[\\s\\S]{0,400}?role="alert">[^<]*100`));
    }
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const made = db.prepare("SELECT COUNT(*) AS n FROM clubs WHERE name = 'Long Place Club'").get();
    db.close();
    expect(made).toEqual({ n: 0 });
  });

  it('returns 422 with field errors when name is empty', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(VALID_ERR_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: '', slug: 'testslug1' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Club name is required');
  });

  it('returns 422 with field errors when city is empty', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(VALID_ERR_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ city: '', slug: 'testslug2' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('City is required');
  });

  it('returns 422 with field errors when country is empty', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(VALID_ERR_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ country: '', slug: 'testslug3' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Country is required');
  });

  // A creator is never asked to confirm a folded hashtag the next submit would
  // refuse: a fold onto a hashtag already taken is refused at once.
  it('refuses a typed hashtag whose folded form is taken, without the fold notice', async () => {
    const db = new BetterSqlite3(dbPath);
    insertTag(db, { tag_normalized: '#club_usa_zurich_foldtaken', tag_display: '#club_usa_zurich_foldtaken' });
    db.close();
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(VALID_ERR_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(await saidDifferent(VALID_ERR_ID, { slug: 'Zürich-Foldtaken', name: 'Foldtaken Hashtag Kickers' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(res.text).toContain('#club_usa_zurich_foldtaken');
    expect(res.text).not.toContain('class="form-notice"');
  });

  // A typed hashtag is folded, not refused, and because it is permanent the form
  // comes back holding the folded hashtag, as a notice rather than an error,
  // before any club is created.
  it('shows a typed hashtag that folding changes, filled in, and creates nothing', async () => {
    const cases: [string, string][] = [
      ['INVALID-SLUG!', 'invalid_slug'],
      ['san-francisco', 'san_francisco'],
      ['bad__slug', 'bad_slug'],
      ['Zürich Nord', 'zurich_nord'],
    ];
    // Each case names a club of its own, since every refusal (an existing name
    // among them) now comes before the fold notice.
    for (const [typed, folded] of cases) {
      const res = await request(createApp())
        .post('/clubs/create')
        .set('Cookie', authCookie(VALID_ERR_ID))
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(await saidDifferent(VALID_ERR_ID, { slug: typed, name: `Foldcase ${folded} Kickers` }));
      expect(res.status, typed).toBe(422);
      expect(res.text, typed).toContain(`value="${folded}"`);
      expect(res.text, typed).toContain('class="form-notice"');
      expect(res.text, typed).not.toContain('form-error-banner');
    }
    const db = new BetterSqlite3(dbPath, { readonly: true });
    // A created club reserves its hashtag, so no tag row means no club.
    const made = db.prepare(`SELECT count(*) AS n FROM tags WHERE tag_normalized IN (${cases.map(() => '?').join(',')})`)
      .get(...cases.map(([, f]) => `#club_usa_${f}`)) as { n: number };
    db.close();
    expect(made.n).toBe(0);
  });

  // The folded hashtag the form comes back holding is the one the next submit
  // creates: resubmitting the page as rendered makes the club.
  it('creates the club when the folded hashtag is resubmitted as rendered', async () => {
    const name = 'Resubmit Fold Kickers';
    // A creator of its own, because creating a club makes them its leader and
    // the shared refusal member must stay free to create.
    const creator = 'cc-resubmit-fold';
    const seedDb = new BetterSqlite3(dbPath);
    seedDb.pragma('foreign_keys = ON');
    createMemberAtTier(seedDb, { id: creator, slug: 'cc_resubmit_fold', tier: 'tier1' });
    completeOnboarding(seedDb, creator);
    seedDb.close();
    const first = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(await saidDifferent(creator, { slug: 'Zürich-Resubmit', name }));
    expect(first.status).toBe(422);
    // The answer about the city's other clubs comes back ticked, so the creator
    // is not asked twice.
    expect(first.text).toMatch(/name="confirm_near_matches" value="1" checked/);
    const offered = /name="slug"[^>]*value="([^"]*)"/.exec(first.text)?.[1]
      ?? /value="([^"]*)"[^>]*name="slug"/.exec(first.text)?.[1];
    expect(offered).toBe('zurich_resubmit');
    const second = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ slug: offered!, name, confirm_near_matches: '1', ...shownClubs(first.text) }));
    expect(second.status).toBe(303);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const made = db.prepare('SELECT count(*) AS n FROM tags WHERE tag_normalized = ?')
      .get('#club_usa_zurich_resubmit') as { n: number };
    db.close();
    expect(made.n).toBe(1);
  });

  // Defect caught: a creator who pastes the whole hashtag into the field that
  // already shows #club_ gets a club permanently tagged #club_club_..., an
  // address nobody would type.
  it('drops a pasted #club_ rather than storing it twice, showing the result first', async () => {
    const name = 'Pasted Prefix Kickers';
    const creator = 'cc-pasted-prefix';
    const seedDb = new BetterSqlite3(dbPath);
    seedDb.pragma('foreign_keys = ON');
    createMemberAtTier(seedDb, { id: creator, slug: 'cc_pasted_prefix', tier: 'tier1' });
    completeOnboarding(seedDb, creator);
    seedDb.close();
    const first = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(await saidDifferent(creator, { slug: '#club_pasted_kick', name }));
    expect(first.status).toBe(422);
    const offered = /name="slug"[^>]*value="([^"]*)"/.exec(first.text)?.[1]
      ?? /value="([^"]*)"[^>]*name="slug"/.exec(first.text)?.[1];
    expect(offered).toBe('pasted_kick');
    const second = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ slug: offered!, name, confirm_near_matches: '1', ...shownClubs(first.text) }));
    expect(second.status).toBe(303);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const tags = db.prepare("SELECT tag_normalized FROM tags WHERE tag_normalized LIKE '#club_%pasted_kick'")
      .all() as { tag_normalized: string }[];
    db.close();
    expect(tags.map((t) => t.tag_normalized)).toEqual(['#club_usa_pasted_kick']);
  });

  // A letter with no a to z form is refused, never dropped.
  it('refuses a typed hashtag holding a letter with no Latin form', async () => {
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(VALID_ERR_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ slug: 'tokyo_東京', name: 'Unconvertible Hashtag Kickers' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(res.text).not.toContain('class="form-notice"');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const made = db.prepare("SELECT count(*) AS n FROM tags WHERE tag_normalized LIKE '#club_usa_tokyo%'")
      .get() as { n: number };
    db.close();
    expect(made.n).toBe(0);
  });

  // Defect caught: a member co-leading two clubs is refused a third below the
  // three-club co-lead limit; or one co-leading three creates a fourth.
  it('a member co-leading two clubs creates a third, and is then refused a fourth', async () => {
    const third = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(COLEAD_TWO_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(await saidDifferent(COLEAD_TWO_ID, { name: 'Two Led Third Club', city: 'Tacoma', slug: 'two_led_third' }));
    expect(third.status).toBe(303);
    expect(third.headers.location).toBe('/clubs/club_usa_two_led_third');
    expect(rowCounts(COLEAD_TWO_ID, '#club_usa_two_led_third')).toEqual({ tags: 1, leaders: 3, current: 3 });

    const fourth = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(COLEAD_TWO_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Two Led Fourth Club', city: 'Tacoma', slug: 'two_led_fourth' }));
    expect(fourth.status).toBe(422);
    expect(rowCounts(COLEAD_TWO_ID, '#club_usa_two_led_fourth')).toEqual({ tags: 0, leaders: 3, current: 3 });
  });

  // Defect caught: a member already co-leading three clubs creates a fourth.
  it('returns 422 when member already co-leads three clubs, and creates nothing', async () => {
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(LEADER_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'New Club', slug: 'leader_new' }));
    expect(res.status).toBe(422);
    expect(rowCounts(LEADER_ID, '#club_usa_leader_new')).toEqual({ tags: 0, leaders: 3, current: 3 });
    // The refused form is drawn again, filled in, to post to the same handler.
    expect(res.text).toContain('action="/clubs/create"');
    expect(res.text).toContain('value="New Club"');
    // The story fixes this sentence, and it is the member's only way forward.
    const sentence = 'You already co-lead three clubs, the most a member can lead. '
      + 'To create a new club, step down at one of them first.';
    expect(res.text).toContain(sentence);
    const page = await request(createApp()).get('/clubs/create').set('Cookie', authCookie(LEADER_ID));
    expect(page.text).toContain(sentence);
  });

  // Defect caught: a member already in three clubs creates a fourth, which
  // would make them a current member of four.
  it('returns 422 when member has 3 club affiliations, and creates nothing', async () => {
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(CAPPED_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Cap Club New', slug: 'cap_new' }));
    expect(res.status).toBe(422);
    expect(rowCounts(CAPPED_ID, '#club_usa_cap_new')).toEqual({ tags: 0, leaders: 0, current: 3 });
  });

  it('returns 422 for exact name+country duplicate', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(DUP_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Helsinki Hackers', country: 'Finland', city: 'Helsinki', slug: 'helsinki_dup' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('already exists');
    expect(res.text).toContain('Helsinki Hackers');
  });

  it('returns 422 for tag collision', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(TAG_COLL_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Tag Collision Club', country: 'Iceland', slug: 'taken_slug' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('#club_iceland_taken_slug is already taken');
    // A bare refusal leaves the member guessing; the story asks for a
    // suggestion to add something that tells the clubs apart.
    expect(res.text).toContain('sets your club apart');
  });

  // Defect caught: with the field left empty, the club's permanent address drops
  // its own name and claims the whole city.
  it('derives the hashtag from the city and the club\'s own name when the field is empty', async () => {
    const id = 'cc-own-name';
    const seedDb = new BetterSqlite3(dbPath);
    createMemberAtTier(seedDb, { id, slug: 'cc_own_name', tier: 'tier1' });
    seedDb.close();
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(id))
      .type('form')
      .send(await saidDifferent(id, { name: 'Tacoma Fury Footbag Club', city: 'Tacoma', region: 'Washington', slug: '' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/clubs/club_usa_tacoma_fury');
  });

  it('derives slug from city when slug field is empty, and capitalizes an all-lowercase city', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(SLUG_DERIVE_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Portland FC', city: 'portland', slug: '', country: 'US' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/clubs/club_usa_portland');

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const club = db.prepare(`SELECT city FROM clubs WHERE name = 'Portland FC'`).get() as { city: string };
    db.close();
    expect(club.city).toBe('Portland');
  });

  // Defect caught: a blank hashtag is made from a city name with some of its
  // letters dropped, fixing a permanent hashtag that is not the city's name.
  it('asks for a hashtag when the city holds letters with no a to z form', async () => {
    const send = (slug: string) => request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(SLUG_DERIVE_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Osaka Kickers', city: 'Osaka 大阪', region: '', slug, country: 'Japan' }));
    const count = (): number => {
      const db = new BetterSqlite3(dbPath, { readonly: true });
      try {
        return (db.prepare(`SELECT COUNT(*) AS n FROM clubs WHERE name = 'Osaka Kickers'`).get() as { n: number }).n;
      } finally {
        db.close();
      }
    };

    expect((await send('')).status).toBe(422);
    expect(count()).toBe(0);

    const typed = await send('osaka');
    expect(typed.status).toBe(303);
    expect(typed.headers.location).toBe('/clubs/club_japan_osaka');
    expect(count()).toBe(1);
  });

  it('preserves form values on validation error', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(VALID_ERR_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: '', slug: 'preserve_test', city: 'TestCity' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('TestCity');
    expect(res.text).toContain('preserve_test');
  });
});

describe('POST /clubs/create submitted twice', () => {
  /** Every row a create writes, counted, so a repeat can be shown to write none. */
  function createState(memberId: string, tagNormalized: string): Record<string, number> {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const count = (sql: string, ...params: unknown[]): number =>
        (db.prepare(sql).get(...params) as { n: number }).n;
      return {
        clubs:        count('SELECT COUNT(*) AS n FROM clubs'),
        tags:         count('SELECT COUNT(*) AS n FROM tags WHERE tag_normalized = ?', tagNormalized),
        leaders:      count('SELECT COUNT(*) AS n FROM club_leaders WHERE member_id = ?', memberId),
        affiliations: count('SELECT COUNT(*) AS n FROM member_club_affiliations WHERE member_id = ?', memberId),
        createdAudits: count(
          `SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'club.created' AND actor_member_id = ?`,
          memberId,
        ),
        workQueue:    count('SELECT COUNT(*) AS n FROM work_queue_items'),
        outbox:       count('SELECT COUNT(*) AS n FROM outbox_emails'),
      };
    } finally {
      db.close();
    }
  }

  // Defect caught: a member who double-clicks Create, or re-posts the form
  // from the back button, is told they already co-lead a club (the one their
  // first click made), or a second club, tag or audit row is written.
  it('the creator\'s repeat lands on the club the first submit made, with the same success and no new rows', async () => {
    const form = formData({ name: 'Repeat Footbag', city: 'Boulder', slug: 'repeat_boulder' });
    const post = () => request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(REPEAT_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(form);

    const first = await post();
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe('/clubs/club_usa_repeat_boulder');
    const afterFirst = createState(REPEAT_ID, '#club_usa_repeat_boulder');
    expect(afterFirst.createdAudits).toBe(1);

    const second = await post();
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    expect(createState(REPEAT_ID, '#club_usa_repeat_boulder')).toEqual(afterFirst);

    const flash = ((second.headers['set-cookie'] as unknown as string[] | undefined) ?? [])
      .find((c) => c.startsWith('footbag_flash='))?.split(';')[0];
    expect(flash).toBeDefined();
    const landed = await request(createApp())
      .get(second.headers.location)
      .set('Cookie', [authCookie(REPEAT_ID), flash].join('; '));
    expect(landed.status).toBe(200);
    expect(landed.text).toContain('Repeat Footbag');
    // The success message names the club's hashtag, so a new leader learns the tag
    // their members' photos fill the gallery under.
    expect(landed.text).toMatch(/<div class="form-success-banner" role="status">[^<]*#club_usa_repeat_boulder[^<]*<\/div>/);
  });

  // Defect caught: a creator who goes back, edits a field and submits again is
  // told the club was created and sent to it, while the edit is silently
  // dropped.
  it('the creator\'s resubmission with a changed field is not a repeat, and writes nothing', async () => {
    const before = createState(REPEAT_ID, '#club_usa_repeat_boulder');
    expect(before.createdAudits).toBe(1);
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(REPEAT_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({
        name: 'Repeat Footbag', city: 'Boulder', slug: 'repeat_boulder',
        description: 'Edited after the first submit.',
      }));
    expect(res.status).toBe(422);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).not.toContain('form-success-banner');
    expect(createState(REPEAT_ID, '#club_usa_repeat_boulder')).toEqual(before);
  });

  // Defect caught: a member who co-leads a club somebody else created can
  // "create" it again by typing its name and country, and is sent to it as if
  // they had founded it instead of being refused.
  it('a co-leader of a same-named club they did not create is refused, not taken for a repeat', async () => {
    const before = createState(LEADER_ID, '#club_usa_leader_same_name');
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(LEADER_ID))
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(formData({ name: 'Existing Leader Club', country: 'United States', city: 'Portland', region: 'Oregon', slug: 'leader_same_name' }));
    expect(res.status).toBe(422);
    expect(res.headers.location).toBeUndefined();
    expect(res.text).not.toContain('form-success-banner');
    expect(createState(LEADER_ID, '#club_usa_leader_same_name')).toEqual(before);
  });
});

describe('POST /clubs/create — near-match duplicate warning', () => {
  let _nmSeq = 0;
  function seedCreator(): string {
    _nmSeq += 1;
    const id = `cc-nm-${_nmSeq}`;
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    createMemberAtTier(db, { id, slug: `cc_nm_${_nmSeq}`, tier: 'tier1' });
    completeOnboarding(db, id);
    db.close();
    return id;
  }

  function seedCandidate(
    displayName: string,
    classification: 'onboarding_visible' | 'dormant' | 'junk',
    country: string,
    lifecycleState: 'archived' | null = null,
  ): string {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    const id = insertLegacyClubCandidate(db, { display_name: displayName, classification });
    // The shared factory does not set location or lifecycle columns; the
    // duplicate check filters on both, so stamp them directly.
    db.prepare('UPDATE legacy_club_candidates SET country = ?, city = ?, lifecycle_state = ? WHERE id = ?')
      .run(country, 'Tampere', lifecycleState, id);
    db.close();
    return id;
  }

  function clubsNamed(name: string): number {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      return (db.prepare('SELECT COUNT(*) AS n FROM clubs WHERE name = ?').get(name) as { n: number }).n;
    } finally {
      db.close();
    }
  }

  // Defect caught: an exact name a member could still confirm as a legacy
  // club reaches only the warning the creator can click past, so two clubs end
  // up sharing an exact name in one country.
  it('an exact name held by an onboarding-visible or dormant candidate in the same country blocks creation', async () => {
    seedCandidate('Turku Kickers', 'onboarding_visible', 'Finland');
    seedCandidate('Espoo Kickers', 'dormant', 'Finland');
    for (const [name, slug] of [['Turku Kickers', 'turku_k'], ['espoo kickers', 'espoo_k']]) {
      const res = await request(createApp())
        .post('/clubs/create')
        .set('Cookie', authCookie(seedCreator()))
        .type('form')
        .send(formData({ name, country: 'Finland', city: 'Turku', slug, confirm_near_matches: '1' }));
      expect(res.status, name).toBe(422);
      expect(res.text, name).toContain('already exists in Finland');
      expect(res.text, name).toContain('form-error-banner');
      expect(clubsNamed(name), name).toBe(0);
    }
  });

  // Defect caught: an archived candidate still holds its name, although
  // archiving a junk record is how the name is freed for a real club.
  it('an exact name held only by an archived candidate does not block creation', async () => {
    seedCandidate('Vaasa Kickers', 'dormant', 'Finland', 'archived');
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Vaasa Kickers', country: 'Finland', city: 'Vaasa', slug: 'vaasa_k', confirm_near_matches: '1' }));
    expect(res.status).toBe(303);
    expect(clubsNamed('Vaasa Kickers')).toBe(1);
  });

  // Defect caught: an archived live club still holds its exact name, so the
  // real club an admin archived the junk record for can never be created; or
  // the block stops applying to live clubs at all.
  it('an exact name held only by an archived club does not block creation, while a live club of that name does', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    insertClub(db, { name: 'Kotka Kickers', country: 'Finland', city: 'Kotka', status: 'archived' });
    insertClub(db, { name: 'Pori Kickers', country: 'Finland', city: 'Pori' });
    db.close();

    const freed = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Kotka Kickers', country: 'Finland', city: 'Kotka', slug: 'kotka_k', confirm_near_matches: '1' }));
    expect(freed.status).toBe(303);
    expect(clubsNamed('Kotka Kickers')).toBe(2);

    const held = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Pori Kickers', country: 'Finland', city: 'Pori', slug: 'pori_k', confirm_near_matches: '1' }));
    expect(held.status).toBe(422);
    expect(clubsNamed('Pori Kickers')).toBe(1);
  });

  // Defect caught: a club somebody lists while the form is open is covered by
  // the tick the creator gave before it existed, so a second club of the same
  // city is made without anyone being shown the first, and the ledger says the
  // creator saw it.
  it.each(['a listed club', 'an old record'] as const)('%s that appears after the answer is shown before anything is created', async (kind) => {
    const city = kind === 'a listed club' ? 'Kemi' : 'Rauma';
    const add = (name: string): void => {
      const db = new BetterSqlite3(dbPath);
      db.pragma('foreign_keys = ON');
      if (kind === 'a listed club') insertClub(db, { name, city, country: 'Finland' });
      else {
        const id = insertLegacyClubCandidate(db, { display_name: name, classification: 'dormant' });
        db.prepare('UPDATE legacy_club_candidates SET country = ?, city = ? WHERE id = ?').run('Finland', city, id);
      }
      db.close();
    };
    const creator = seedCreator();
    const name = `Newcomers of ${city}`;
    const fields = { name, country: 'Finland', city, region: '', slug: `newcomers_${city.toLowerCase()}` };
    const send = (over: Record<string, string>) => request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(creator)).type('form').send(formData({ ...fields, ...over }));

    add(`${city} Earlybirds`);
    const asked = await send({});
    expect(asked.status).toBe(422);
    expect(asked.text).toContain(`${city} Earlybirds`);

    add(`${city} Latecomers`);
    const askedAgain = await send({ confirm_near_matches: '1', ...shownClubs(asked.text) });
    expect(askedAgain.status).toBe(422);
    expect(askedAgain.text).toContain(`${city} Latecomers`);
    // The earlier answer was about a shorter list, so it is asked afresh.
    expect(askedAgain.text).toMatch(/name="confirm_near_matches" value="1"\s+required/);
    expect(clubsNamed(name)).toBe(0);

    const made = await send({ confirm_near_matches: '1', ...shownClubs(askedAgain.text) });
    expect(made.status).toBe(303);
    expect((createdAudit(name).near_matches_acknowledged as string[]).sort())
      .toEqual([`${city} Earlybirds`, `${city} Latecomers`]);
  });

  // Defect caught: taking over an old record records the creator as having seen
  // a club that was listed only after their form was drawn; or an administrator
  // cannot tell from the ledger which people and names came over with it.
  it('taking over a record records only the clubs that were on the form, and what came with it', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    const recordId = insertLegacyClubCandidate(db, { display_name: 'Oulu Oldtimers', classification: 'dormant' });
    db.prepare('UPDATE legacy_club_candidates SET country = ?, city = ? WHERE id = ?').run('Finland', 'Oulu', recordId);
    insertClub(db, { name: 'Oulu Seen', city: 'Oulu', country: 'Finland' });
    const rowId = insertLegacyPersonClubAffiliation(db, {
      legacy_club_candidate_id: recordId, legacy_member_id: 'cc-oulu-past-member',
    });
    const creator = seedCreator();
    const fields = { name: 'Reborn of Oulu', country: 'Finland', city: 'Oulu', region: '', slug: 'oulu_reborn' };
    const asked = await request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(creator)).type('form').send(formData(fields));
    expect(asked.status).toBe(422);
    insertClub(db, { name: 'Oulu Unseen', city: 'Oulu', country: 'Finland' });
    db.close();

    const made = await request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(creator)).type('form')
      .send(formData({ ...fields, confirm_near_matches: recordId, ...shownClubs(asked.text) }));
    expect(made.status).toBe(303);
    expect(createdAudit('Reborn of Oulu')).toMatchObject({
      adopted_candidate_id: recordId,
      near_matches_acknowledged: ['Oulu Seen'],
      roster_rows: [{ id: rowId, status_before: 'pending', status_after: 'promoted' }],
    });
  });

  // Defect caught: a record taken over in error cannot be given back, because the
  // entry leaves out the member it placed, or an event, answer or note it brought.
  it('taking over a record names the member, event, answer and note that came with it', async () => {
    const recordId = seedCandidate('Lahti Oldtimers', 'dormant', 'Finland');
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    db.prepare("UPDATE legacy_club_candidates SET city = 'Lahti' WHERE id = ?").run(recordId);
    const waiting = insertMember(db, {
      id: 'cc-lahti-waiting', slug: 'cc_lahti_waiting', login_email: 'cc-lahti-waiting@example.com',
      legacy_member_id: 'cc-lahti-legacy',
    });
    const rowId = insertLegacyPersonClubAffiliation(db, {
      legacy_club_candidate_id: recordId, legacy_member_id: 'cc-lahti-legacy', resolution_status: 'needs_review',
    });
    const eventId = insertEvent(db, { host_legacy_club_candidate_id: recordId });
    const source = { source_entity_type: 'legacy_club_candidate', source_entity_id: recordId };
    const answerId = insertClubViabilitySignal(db, { club_id: null, member_id: waiting, ...source });
    const noteId = insertClubInsightNote(db, { member_id: waiting, ...source });
    db.close();

    const made = await request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(seedCreator())).type('form')
      .send(formData({
        name: 'Reborn of Lahti', country: 'Finland', city: 'Lahti', region: '', slug: 'lahti_reborn',
        confirm_near_matches: recordId,
      }));
    expect(made.status).toBe(303);
    expect(createdAudit('Reborn of Lahti')).toMatchObject({
      adopted_candidate_id: recordId,
      people: [{ member_id: waiting }],
      roster_rows: [{ id: rowId, status_before: 'needs_review', status_after: 'confirmed_current' }],
      moved_event_ids: [eventId],
      activity_answer_ids: [answerId],
      note_ids: [noteId],
    });
  });

  // Defect caught: being shown the city's other clubs is taken for saying this one
  // is different, so sending the form again without an answer makes a duplicate.
  it('a form resent without the tick is asked about again and creates nothing', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    insertClub(db, { name: 'Kuopio Regulars', city: 'Kuopio', country: 'Finland' });
    db.close();
    const creator = seedCreator();
    const fields = { name: 'Kuopio Newcomers', country: 'Finland', city: 'Kuopio', region: '', slug: 'kuopio_new' };
    const send = (over: Record<string, string>) => request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(creator)).type('form').send(formData({ ...fields, ...over }));
    const shown = shownClubs((await send({})).text);
    expect(shown).toHaveProperty('shown_clubs');

    const unticked = await send(shown);
    expect(unticked.status).toBe(422);
    expect(unticked.text).toContain('Kuopio Regulars');
    expect(clubsNamed(fields.name)).toBe(0);
  });

  it('an old record in the same city holds the create back once; saying it is different proceeds and is audit-flagged', async () => {
    const recordId = seedCandidate('Tampere Kickers', 'onboarding_visible', 'Finland');
    const creator = seedCreator();
    const app = createApp();

    const warned = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .type('form')
      .send(formData({ name: 'Pirkanmaa Shredders', country: 'Finland', city: 'Tampere', slug: 'tampere' }));
    expect(warned.status).toBe(422);
    expect(warned.text).toContain('Tampere Kickers');
    // Both ways on: the record is the creator's club, or theirs is different.
    expect(warned.text).toContain(`name="confirm_near_matches" value="${recordId}"`);
    expect(warned.text).toContain('name="confirm_near_matches" value="1"');
    // A possible duplicate holds the create back for a second look rather than
    // refusing it, so the prompt reads neutral; red would tell the creator they
    // cannot make the club at all.
    expect(warned.text).toContain('class="form-notice" role="status"');
    expect(warned.text).not.toContain('form-error-banner');

    const confirmed = await request(app)
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .type('form')
      .send(formData({ name: 'Pirkanmaa Shredders', country: 'Finland', city: 'Tampere', slug: 'tampere', confirm_near_matches: '1', ...shownClubs(warned.text) }));
    expect(confirmed.status).toBe(303);

    const meta = createdAudit('Pirkanmaa Shredders');
    expect(meta.near_matches_acknowledged).toContain('Tampere Kickers');
    expect(meta.adopted_candidate_id).toBeNull();
    expect(mappedClub(recordId)).toBeNull();
  });

  function createdAudit(clubName: string): Record<string, unknown> {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const rows = db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'club.created' AND json_extract(metadata_json, '$.club_name') = ?",
    ).all(clubName) as { metadata_json: string }[];
    db.close();
    expect(rows).toHaveLength(1);
    return JSON.parse(rows[0]!.metadata_json) as Record<string, unknown>;
  }

  function mappedClub(recordId: string): string | null {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT mapped_club_id FROM legacy_club_candidates WHERE id = ?')
      .get(recordId) as { mapped_club_id: string | null };
    db.close();
    return row.mapped_club_id;
  }

  // Defect caught: a creator whose club exists only as an old record is refused
  // with nowhere to go; or the club is made but the record's past members, its
  // notes and later sign-ups never reach it.
  it('a creator takes over the old record holding the name, and its past members come with it', async () => {
    const recordId = seedCandidate('Nokia Kickers', 'dormant', 'Finland');
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    const affiliationId = insertLegacyPersonClubAffiliation(db, {
      legacy_club_candidate_id: recordId, legacy_member_id: 'cc-nokia-past-member',
    });
    db.close();
    const creator = seedCreator();
    const fields = { name: 'Nokia-Kickers', country: 'Finland', city: 'Nokia', slug: 'nokia_k' };

    const refused = await request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(creator)).type('form').send(formData(fields));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain(`name="confirm_near_matches" value="${recordId}"`);
    // Two clubs never share a name in a country, so "different" is no answer here.
    expect(refused.text).not.toContain('name="confirm_near_matches" value="1"');

    const made = await request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(creator)).type('form')
      .send(formData({ ...fields, confirm_near_matches: recordId }));
    expect(made.status).toBe(303);
    expect(made.headers.location).toBe('/clubs/club_finland_nokia_k');

    const clubId = mappedClub(recordId);
    expect(clubId).not.toBeNull();
    const check = new BetterSqlite3(dbPath, { readonly: true });
    expect(check.prepare('SELECT resolution_status, resolved_club_id FROM legacy_person_club_affiliations WHERE id = ?')
      .get(affiliationId)).toEqual({ resolution_status: 'promoted', resolved_club_id: clubId });
    check.close();
    expect(createdAudit('Nokia-Kickers').adopted_candidate_id).toBe(recordId);

    const again = await request(createApp())
      .post('/clubs/create').set('Cookie', authCookie(creator)).type('form')
      .send(formData({ ...fields, confirm_near_matches: recordId }));
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe('/clubs/club_finland_nokia_k');
    expect(clubsNamed('Nokia-Kickers')).toBe(1);
  });

  // Defect caught: a crafted answer naming a record the form never listed takes
  // over an unrelated club's old record and everybody in it.
  it('an answer naming a record that was not listed takes over nothing', async () => {
    const elsewhere = seedCandidate('Reykjavik Kickers', 'dormant', 'Iceland');
    const junk = seedCandidate('Junk Kickers', 'junk', 'Finland');
    for (const recordId of [elsewhere, junk]) {
      const res = await request(createApp())
        .post('/clubs/create').set('Cookie', authCookie(seedCreator())).type('form')
        .send(formData({
          name: `Crafted ${recordId}`, country: 'Finland', city: 'Tampere',
          slug: `crafted_${recordId.slice(-6)}`, confirm_near_matches: recordId,
        }));
      expect(res.status, recordId).toBe(422);
      expect(mappedClub(recordId), recordId).toBeNull();
    }
  });

  // Defect caught: a candidate an admin archived keeps appearing as a near
  // match, though archiving it is what frees the name; the live candidate
  // beside it proves the warning still fires for one that holds it.
  it('an archived candidate is not surfaced as a near match, while a live one still is', async () => {
    seedCandidate('Lahti Kickers', 'dormant', 'Finland', 'archived');
    seedCandidate('Lahti, Kickers', 'dormant', 'Finland');
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Lahti-Kickers', country: 'Finland', city: 'Lahti', slug: 'lahti_k' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Lahti, Kickers');
    expect(res.text).not.toContain('Lahti Kickers');
  });

  it('junk-classified candidates are never surfaced as potential duplicates', async () => {
    seedCandidate('Junkville Jugglers', 'junk', 'Finland');
    const creator = seedCreator();
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .type('form')
      .send(formData({ name: 'Junkville Jugglers', country: 'Finland', city: 'Junkville', slug: 'junkville' }));
    expect(res.status).toBe(303);
  });

  it('a punctuation variant of an existing live club name in the same country is refused with a link to the club', async () => {
    const creator = seedCreator();
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .type('form')
      .send(formData({ name: 'Helsinki-Hackers', country: 'Finland', city: 'Helsinki', slug: 'helsinki_two' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(res.text).toContain('Helsinki Hackers');
    expect(res.text).toContain('/clubs/club_helsinki');
    expect(res.text).not.toContain('confirm_near_matches');
  });

  it('a dormant candidate in a DIFFERENT country does not trigger the warning', async () => {
    seedCandidate('Oslo Footbag', 'dormant', 'Norway');
    const creator = seedCreator();
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .type('form')
      .send(formData({ name: 'Oslo Footbag', country: 'Sweden', city: 'Stockholm', slug: 'stockholm_oslo' }));
    expect(res.status).toBe(303);
  });
});

describe('POST /clubs/create — the club country is the canonical name', () => {
  let seq = 0;
  function seedCreator(): string {
    seq += 1;
    const id = `cc-country-${seq}`;
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    createMemberAtTier(db, { id, slug: `cc_country_${seq}`, tier: 'tier1' });
    completeOnboarding(db, id);
    db.close();
    return id;
  }
  function storedCountry(name: string): string | undefined {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT country FROM clubs WHERE name = ?').get(name) as { country: string } | undefined;
    db.close();
    return row?.country;
  }

  it('stores an alias as the canonical name and lists the club on the short country page', async () => {
    // Broken, a club typed as "USA" lands on its own country page apart from
    // every other US club and member.
    const creator = seedCreator();
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .type('form')
      .send(await saidDifferent(creator, { name: 'Boulder Bag Bunch', city: 'Boulder', region: 'Colorado', country: 'U.S.A.', slug: 'boulder_bunch' }));
    expect(res.status).toBe(303);
    expect(storedCountry('Boulder Bag Bunch')).toBe('United States');
    const page = await request(createApp()).get('/clubs/usa');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Boulder Bag Bunch');
  });

  it('refuses a country the picker does not offer and creates nothing', async () => {
    // Broken, free text such as "Freedonia" becomes a country page of its own.
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Freedonia Kickers', city: 'Fredville', region: '', country: 'Freedonia', slug: 'fredville' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Country must be one of the countries offered in the list');
    expect(storedCountry('Freedonia Kickers')).toBeUndefined();
  });

  it('blocks an exact name already taken in the same country under another spelling', async () => {
    // Broken, a second "Lakewood Lads" is created because one form said "USA"
    // and the other "United States", so the duplicate check never compared them.
    const first = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Lakewood Lads', city: 'Lakewood', region: 'Colorado', country: 'USA', slug: 'lakewood_lads' }));
    expect(first.status).toBe(303);
    const second = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Lakewood Lads', city: 'Lakewood', region: 'Colorado', country: 'United States', slug: 'lakewood_two' }));
    expect(second.status).toBe(422);
    expect(second.text).toContain('already exists');
  });

  it('offers the country picker on the form', async () => {
    // Broken, the member types a free-text country again and meets a refusal
    // for a spelling the form never offered.
    const res = await request(createApp()).get('/clubs/create').set('Cookie', authCookie(seedCreator()));
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<select id="country" name="country"/);
    expect(res.text).toContain('<option value="New Zealand"');
  });
});

// The typed club text is cleaned before it is checked and stored: tags and
// entities dropped, control characters removed, Unicode composed, whitespace
// tidied.
describe('POST /clubs/create — typed text is cleaned before it is checked', () => {
  let seq = 0;
  function seedCreator(): string {
    seq += 1;
    const id = `cc-clean-${seq}`;
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    createMemberAtTier(db, { id, slug: `cc_clean_${seq}`, tier: 'tier1' });
    completeOnboarding(db, id);
    db.close();
    return id;
  }
  function storedClub(slug: string): Record<string, unknown> | undefined {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      return db.prepare(
        `SELECT c.name, c.description, c.city, c.region FROM clubs c
         JOIN tags t ON t.id = c.hashtag_tag_id WHERE t.tag_normalized = ?`,
      ).get(`#club_usa_${slug}`) as Record<string, unknown> | undefined;
    } finally { db.close(); }
  }

  // Defect caught: a club is stored with live markup, a control character,
  // CRLF line ends or a decomposed accent in its name, description, city or
  // region; or the creator's own resubmission of that form is refused as
  // though they already led another club, because the repeat check compares
  // the raw form with the cleaned row.
  it('stores the cleaned name, description, city and region, and recognises the repeat', async () => {
    const creator = seedCreator();
    const form = formData({
      name: 'Clean <b>Kick</b>\u0085 Club',
      description: 'Café <i>meets</i>\u0085 weekly\r\n\r\nBring a bag',
      city: '<b>golden</b>',
      region: '<i>Colorado</i>',
      country: 'United States',
      slug: 'clean_golden',
    });
    const post = () => request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(creator))
      .type('form')
      .send(form);
    const first = await post();
    expect(first.status).toBe(303);
    expect(storedClub('clean_golden')).toEqual({
      name: 'Clean Kick Club',
      description: 'Café meets weekly\n\nBring a bag',
      city: 'Golden',
      region: 'Colorado',
    });
    const second = await post();
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
  });

  // Defect caught: a name that is only markup passes the required check and a
  // club with an empty visible name is created.
  it('refuses a markup-only name and creates nothing', async () => {
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: '<b></b>', slug: 'clean_markup_only' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Club name is required');
    expect(storedClub('clean_markup_only')).toBeUndefined();
  });

  // Defect caught: the per-country duplicate-name block runs on the raw name,
  // so a second club differing only by markup takes the same visible name.
  it('blocks a name that differs from an existing club only by markup', async () => {
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({
        name: '<b>Helsinki</b> Hackers', city: 'Espoo', region: '', country: 'Finland', slug: 'espoo_dup',
      }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('already exists');
    expect(storedClub('espoo_dup')).toBeUndefined();
  });

  // Defect caught: a description longer than the form allows is stored when
  // posted around the browser's limit, or the limit refuses a description that
  // is exactly at it. The forms declare 2000 characters.
  it('accepts a description of exactly 2000 characters and refuses 2001', async () => {
    const atLimit = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Limit Club', description: 'd'.repeat(2000), city: 'Aurora', slug: 'clean_limit' }));
    expect(atLimit.status).toBe(303);
    expect((storedClub('clean_limit')?.description as string).length).toBe(2000);

    const over = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(seedCreator()))
      .type('form')
      .send(formData({ name: 'Over Club', description: 'd'.repeat(2001), city: 'Aurora', slug: 'clean_over' }));
    expect(over.status).toBe(422);
    expect(over.text).toContain('Club description must be 2000 characters or fewer.');
    expect(storedClub('clean_over')).toBeUndefined();
  });
});

describe('a field posted twice on the create form', () => {
  // Defect caught: a create repeating a field (a hand-made request) makes a
  // club from whichever value the code read, or throws, or comes back without
  // the rest of what was typed or without the message beside the field.
  it('is refused at 422 beside the field, keeps the rest of the form, and creates nothing', async () => {
    const id = 'cc-shape-creator';
    const db = new BetterSqlite3(dbPath);
    createMemberAtTier(db, { id, slug: 'cc_shape_creator', tier: 'tier1' });
    completeOnboarding(db, id);
    db.close();
    const res = await request(createApp())
      .post('/clubs/create')
      .set('Cookie', authCookie(id))
      .type('form')
      .send(`${formData({ name: 'Shape One', slug: 'shape_kept', description: 'Kept typed description' })}&name=Shape+Two`);
    expect(res.status).toBe(422);
    const at = res.text.indexOf('id="name"');
    expect(res.text.slice(at, res.text.indexOf('</div>', at))).toContain('class="form-field-error"');
    expect(res.text).toContain('Kept typed description');
    expect(res.text).toContain('value="shape_kept"');
    const check = new BetterSqlite3(dbPath, { readonly: true });
    const made = (check.prepare("SELECT COUNT(*) AS c FROM clubs WHERE name IN ('Shape One', 'Shape Two')").get() as { c: number }).c;
    check.close();
    expect(made).toBe(0);
  });
});
