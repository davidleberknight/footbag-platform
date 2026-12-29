/**
 * Integration tests for GET /members (which has no landing page of its own and
 * redirects) and the member-search affordance on the personal home at
 * GET /members/<slug>?q=… (where the dashboard search lives).
 *
 * Port 3060 — unique to this file.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertHistoricalPerson,
  insertFreestyleRecord,
  insertActivePlayerGrant,
  createMemberAtTier,
  createTestSessionJwt,
  insertSystemConfig,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3063');

const SEARCHER_ID   = 'member-searcher-001';
const SEARCHER_SLUG = 'searcher_user';

function searcherCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: SEARCHER_ID })}`;
}

// The search block sits on the searcher's own profile, which carries its own
// membership badge, so a badge assertion has to look inside the results list or
// it would read the searcher's own standing back to itself.
function resultsBlock(html: string): string {
  const start = html.indexOf('<div class="search-box-results">');
  if (start === -1) return '';
  // Stop at the next profile section. Later sections of the same page speak
  // about membership standing in their own right, so a slice that ran to the
  // end of the document would read their prose as though it were a badge on a
  // result row.
  const end = html.indexOf('<div class="profile-section">', start);
  return end === -1 ? html.slice(start) : html.slice(start, end);
}

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // The searcher (authenticated user)
  insertMember(db, { id: SEARCHER_ID, slug: SEARCHER_SLUG, display_name: 'Searcher User', real_name: 'Searcher User' });

  // Searchable members
  insertMember(db, { display_name: 'Jane Footbag', real_name: 'Jane Footbag', country: 'US', slug: 'jane_footbag' });
  insertMember(db, { display_name: 'Janet Kicks', real_name: 'Janet Kicks', country: 'CA', slug: 'janet_kicks' });
  insertMember(db, { display_name: 'Bob Hackysack', real_name: 'Bob Hackysack', country: 'DE', slug: 'bob_hackysack' });

  // HoF member (honor badge should appear)
  insertMember(db, { display_name: 'Jane Legend', real_name: 'Jane Legend', slug: 'jane_legend', is_hof: 1 });

  // A purchased tier and a Tier 0 Active Player: the two membership badges a
  // result row owes a signed-in searcher.
  createMemberAtTier(db, {
    id: 'member-organizer-001',
    slug: 'jane_organizer',
    tier: 'tier2',
    memberOverrides: { display_name: 'Jane Organizer', real_name: 'Jane Organizer' },
  });
  insertMember(db, { id: 'member-active-001', display_name: 'Jane Active', real_name: 'Jane Active', slug: 'jane_active' });
  insertActivePlayerGrant(db, {
    member_id: 'member-active-001',
    change_type: 'grant',
    new_active_player_expires_at: '2099-09-15T12:00:00.000Z',
    reason_code: 'official_event_attendance',
  });

  // Opted-out member (searchable=0)
  insertMember(db, { display_name: 'Jane Hidden', real_name: 'Jane Hidden', slug: 'jane_hidden', searchable: 0 });

  // Deceased member
  insertMember(db, { display_name: 'Jane Departed', real_name: 'Jane Departed', slug: 'jane_departed', is_deceased: 1 });

  // Deleted member
  insertMember(db, { display_name: 'Jane Deleted', real_name: 'Jane Deleted', slug: 'jane_deleted', deleted_at: '2025-01-01T00:00:00.000Z' });

  // Unverified placeholder (email_verified_at = null)
  insertMember(db, { display_name: 'Jane Placeholder', real_name: 'Jane Placeholder', slug: 'jane_placeholder', email_verified_at: null });

  // The system member: no login address and so no verification date, by design.
  insertMember(db, { display_name: 'Footbag Hacky', real_name: 'Footbag Hacky', slug: 'footbag_hacky', is_system: 1 });

  // Historical persons (legacy data)
  insertHistoricalPerson(db, { person_id: 'person-dave-001', person_name: 'Dave Mockingbird', country: 'US' });
  // Dave's record holds a world record, so it has a page; Zane's holds only a name.
  insertFreestyleRecord(db, { person_id: 'person-dave-001', display_name: 'Dave Mockingbird' });
  insertHistoricalPerson(db, { person_id: 'person-zane-001', person_name: 'Zane Footbag', country: 'CA' });

  // 21 members under a unique prefix exercise the 20-result cap + refine
  // prompt per M_Search_Members A6. The 'overflow_' prefix avoids collision
  // with the jane/bob/zane/footbag/mocking queries above.
  for (let i = 0; i < 21; i++) {
    const n = i.toString().padStart(2, '0');
    insertMember(db, {
      display_name: `Overflow Member ${n}`,
      real_name: `Overflow Member ${n}`,
      slug: `overflow_member_${n}`,
      country: 'US',
    });
  }

  // Lower the per-member search cap to 2 so a 3rd query in one test is throttled.
  // The per-IP cap stays at its default so the per-member bucket trips first.
  insertSystemConfig(db, {
    config_key: 'member_search_rate_limit_max_per_member',
    value_json: '2',
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ── Landing page ──────────────────────────────────────────────────────────────

describe('GET /members — removed (no landing page of its own)', () => {
  it('unauthenticated → 404 (the route does not exist)', async () => {
    const app = createApp();
    const res = await request(app).get('/members');
    expect(res.status).toBe(404);
  });

  it('the login visitor entry names the old-site arrival and the newcomer as equal cases', async () => {
    // The entry page serves three groups and must not let one of them read as
    // an afterthought. Arrivals from the old site learn up front that their old
    // credentials do not carry over and that their history is linked during
    // setup; a newcomer gets a case of their own with the same weight; and both
    // are offered the same account-creation route, since there is no other way
    // in for either.
    const app = createApp();
    const res = await request(app).get('/login');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Had an account on the old footbag.org?');
    expect(res.text).toContain('create a new account here first to become a member in the new system');
    expect(res.text).toContain('link to your historical data');
    expect(res.text).toContain('New to IFPA?');
    expect(res.text).toContain('Create an Account');
  });

  it('authenticated → 404 (the route does not exist)', async () => {
    const app = createApp();
    const res = await request(app).get('/members').set('Cookie', searcherCookie());
    expect(res.status).toBe(404);
  });
});

// ── Search ────────────────────────────────────────────────────────────────────

describe('GET /members/<slug>?q= — member search on personal home', () => {
  it('no search results section when no query', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${SEARCHER_SLUG}`)
      .set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('No members found');
  });

  it('search feature renders as a profile section on the dashboard', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${SEARCHER_SLUG}`)
      .set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('id="find-members"');
    expect(res.text).toContain('search-box-form');
  });

  // Member search is authenticated members only.
  // Search affordance moved from /members to /members/:slug?q=. The route is
  // protected by controller-internal logic (own-profile check), not by
  // route-level middleware; this regression test pins the auth gate so a
  // future refactor cannot silently expose member search to anonymous
  // visitors via the query parameter.
  it('unauthenticated → 302 to login, no search results leaked', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=foo`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login(\?|$)/);
    expect(res.text).not.toContain('Find Members');
    expect(res.text).not.toContain('search-result');
  });

  it('prefix match returns matching members', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=ja`).set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Jane Footbag');
    expect(res.text).toContain('Janet Kicks');
    expect(res.text).toContain('Jane Legend');
  });

  it('result body does not expose member emails', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=ja`).set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/@example\.com/);
  });

  it('shows each result\'s country by its canonical name, whatever code is stored', async () => {
    // Broken, a result would show a bare code ("CA") where every other page
    // names the country.
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=ja`).set('Cookie', searcherCookie());
    expect(res.text).toContain('<span class="text-muted">United States</span>');
    expect(res.text).toContain('<span class="text-muted">Canada</span>');
  });

  it('shows honor badge for HoF member', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=jane+le`).set('Cookie', searcherCookie());
    expect(res.text).toContain('HoF');
  });

  it('shows the membership-tier badge on a result row', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=jane+or`).set('Cookie', searcherCookie());
    const results = resultsBlock(res.text);
    expect(results).toContain('Jane Organizer');
    expect(results).toMatch(/badge badge-tier">Tier 2 IFPA Organizer Member</);
  });

  it('shows the Active Player badge on a Tier 0 Active Player row, with no tier badge', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=jane+ac`).set('Cookie', searcherCookie());
    const results = resultsBlock(res.text);
    expect(results).toContain('Jane Active');
    expect(results).toContain('Active Player');
    // Tier 0 is the unbadged baseline: a badge would say the member holds a
    // membership tier they have not bought or been granted.
    expect(results).not.toContain('badge badge-tier');
  });

  it('an unclaimed historical row carries no membership badges', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=mocking`).set('Cookie', searcherCookie());
    const results = resultsBlock(res.text);
    expect(results).toContain('Dave Mockingbird');
    expect(results).not.toContain('badge badge-tier');
    expect(results).not.toContain('Active Player');
  });

  it('links to member profile for current members', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=bob`).set('Cookie', searcherCookie());
    expect(res.text).toContain('/members/bob_hackysack');
  });

  it('no results for unknown name', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=zzzzz`).set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('No members found');
  });

  it('query too short (1 char) shows validation message', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=j`).set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('at least 2 characters');
  });

  it('excludes opted-out members (searchable=0)', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=jane`).set('Cookie', searcherCookie());
    expect(res.text).not.toContain('Jane Hidden');
  });

  it('excludes deceased members', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=jane`).set('Cookie', searcherCookie());
    expect(res.text).not.toContain('Jane Departed');
  });

  it('excludes deleted members', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=jane`).set('Cookie', searcherCookie());
    expect(res.text).not.toContain('Jane Deleted');
  });

  it('excludes unverified placeholder members', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=jane`).set('Cookie', searcherCookie());
    expect(res.text).not.toContain('Jane Placeholder');
  });

  it('finds the system member, which has no address to verify', async () => {
    // A member searching for the platform's own account would otherwise find nothing, because the
    // verified-address condition that keeps out unconfirmed registrants also caught it.
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=hacky`).set('Cookie', searcherCookie());
    expect(resultsBlock(res.text)).toContain('href="/members/footbag_hacky"');
  });

  it('matches substring anywhere in name', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=footbag`).set('Cookie', searcherCookie());
    expect(res.text).toContain('Jane Footbag');
  });

  // Decisive substring-vs-prefix assertion: "ootbag" is an interior substring
  // of "Footbag" but is not a prefix of any whole name or any word in it. A
  // prefix matcher would return no results; substring matching (the contract,
  // LIKE '%term%') returns Jane Footbag.
  it('matches an interior substring, not just a word prefix', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=ootbag`).set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Jane Footbag');
    expect(res.text).not.toContain('No members found');
  });

  it('includes historical persons in results', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=mocking`).set('Cookie', searcherCookie());
    expect(res.text).toContain('Dave Mockingbird');
    expect(res.text).toContain('/history/person-dave-001');
  });

  it('leaves out a historical record that holds only a name, so search never links an empty page', async () => {
    const app = createApp();
    // A searcher would otherwise open a page with nothing on it but the name.
    const res = await request(app).get(`/members/${SEARCHER_SLUG}?q=zane`).set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('/history/person-zane-001');
    expect(res.text).not.toContain('Zane Footbag');
  });

  it('resolves a historical person\'s linked-member slug through the searchable filter set', async () => {
    // The searchable flag (and the deceased / purged / unverified exclusions)
    // must hold on the historical-person path too: a linked member who is not
    // eligible for member search must not surface their slug via the
    // historical person they are linked to.
    const BetterSqlite3 = (await import('better-sqlite3')).default;
    const db = new BetterSqlite3(dbPath);
    insertHistoricalPerson(db, { person_id: 'person-quiet-001', person_name: 'Quietlink Optout', country: 'US' });
    insertMember(db, {
      id: 'mem-quiet-link', slug: 'quietlink_optout_member',
      display_name: 'Quietlink Optout', real_name: 'Quietlink Optout', searchable: 0,
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?')
      .run('person-quiet-001', 'mem-quiet-link');

    insertHistoricalPerson(db, { person_id: 'person-quiet-002', person_name: 'Quietlink Visible', country: 'US' });
    // Display name deliberately does not match the query, so any occurrence
    // of this slug in the results comes from the historical-person linkage.
    insertMember(db, {
      id: 'mem-quiet-vis', slug: 'quietlink_visible_member',
      display_name: 'Linkcontrol Visible', real_name: 'Linkcontrol Visible',
    });
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?')
      .run('person-quiet-002', 'mem-quiet-vis');
    db.close();

    const app = createApp();
    const res = await request(app)
      .get(`/members/${SEARCHER_SLUG}?q=quietlink`)
      .set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    // Turning search off covers the record the member holds: finding the record
    // would find the member.
    expect(res.text).not.toContain('/history/person-quiet-001');
    expect(res.text).not.toContain('Quietlink Optout');
    expect(res.text).not.toContain('quietlink_optout_member');
    // Control: a search-eligible linked member's slug does surface.
    expect(res.text).toContain('/members/quietlink_visible_member');
  });

  // Defect caught: a player's public record drops out of search because of an
  // account that has ended or never started, whose search setting nobody can
  // change any more.
  it('keeps finding a record whose holder with search off has died, deleted the account or never finished signing up', async () => {
    const BetterSqlite3 = (await import('better-sqlite3')).default;
    const db = new BetterSqlite3(dbPath);
    const holders = [
      ['died', { is_deceased: 1 }],
      ['deleted', { deleted_at: '2025-01-01T00:00:00.000Z' }],
      ['unfinished', { onboarding: 'none' }],
    ] as const;
    for (const [state, overrides] of holders) {
      const person = insertHistoricalPerson(db, { person_id: `person-ended-${state}`, person_name: `Endedholder ${state}` });
      insertFreestyleRecord(db, { person_id: person, display_name: `Endedholder ${state}` });
      insertMember(db, { slug: `ended_${state}`, searchable: 0, historical_person_id: person, ...overrides });
    }
    db.close();
    const res = await request(createApp())
      .get(`/members/${SEARCHER_SLUG}?q=endedholder`)
      .set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    for (const [state] of holders) {
      expect(res.text, state).toContain(`/history/person-ended-${state}`);
    }
  });

  // Defect caught: a searcher who spells a historical player's name exactly as
  // the record does, or types it without capitals, is told nobody matches. The
  // names are two of the built database's shapes: the accented capital opens a
  // later word, or the whole name.
  it('finds a name with a capital accented letter however its letters are cased', async () => {
    const BetterSqlite3 = (await import('better-sqlite3')).default;
    const db = new BetterSqlite3(dbPath);
    insertHistoricalPerson(db, { person_id: 'person-accent-001', person_name: 'Aleksi Öhman', hof_member: 1 });
    insertHistoricalPerson(db, { person_id: 'person-accent-002', person_name: 'Łukasz Śmigulski', hof_member: 1 });
    insertMember(db, { slug: 'emilien_edberg', display_name: 'Émilien Édberg', real_name: 'Émilien Édberg' });
    db.close();
    const app = createApp();
    const { resetRateLimitForTests } = await import('../../src/services/rateLimitService');
    const cases: Array<[string, string]> = [
      ['Aleksi Öhman', '/history/person-accent-001'],
      ['aleksi öhman', '/history/person-accent-001'],
      ['Łukasz Śmig', '/history/person-accent-002'],
      ['łukasz śmig', '/history/person-accent-002'],
      ['ŁUKASZ ŚMIG', '/history/person-accent-002'],
      ['Émilien Édberg', '/members/emilien_edberg'],
      ['émilien édberg', '/members/emilien_edberg'],
    ];
    for (const [q, href] of cases) {
      resetRateLimitForTests();
      const res = await request(app)
        .get(`/members/${SEARCHER_SLUG}?q=${encodeURIComponent(q)}`)
        .set('Cookie', searcherCookie());
      expect(resultsBlock(res.text), q).toContain(`href="${href}"`);
    }
    resetRateLimitForTests();
  });

  // Defect caught: a member found by the name they competed under reads as
  // holding no membership tier, Active Player status or honor, while the same
  // member found by their own name shows them.
  it('shows a member found by their historical name with the badges their own name shows', async () => {
    const BetterSqlite3 = (await import('better-sqlite3')).default;
    const db = new BetterSqlite3(dbPath);
    insertHistoricalPerson(db, { person_id: 'person-maiden-001', person_name: 'Maidenname Tierholder' });
    createMemberAtTier(db, {
      id: 'mem-maiden-tier', slug: 'maiden_tier', tier: 'tier2',
      memberOverrides: {
        display_name: 'Wedname Tierholder', real_name: 'Wedname Tierholder',
        historical_person_id: 'person-maiden-001', is_hof: 1, is_board: 1,
      },
    });
    insertHistoricalPerson(db, { person_id: 'person-maiden-002', person_name: 'Maidenname Active' });
    insertMember(db, {
      id: 'mem-maiden-active', slug: 'maiden_active',
      display_name: 'Wedname Active', real_name: 'Wedname Active', historical_person_id: 'person-maiden-002',
    });
    insertActivePlayerGrant(db, {
      member_id: 'mem-maiden-active',
      change_type: 'grant',
      new_active_player_expires_at: '2099-09-15T12:00:00.000Z',
      reason_code: 'official_event_attendance',
    });
    db.close();
    const app = createApp();
    const { resetRateLimitForTests } = await import('../../src/services/rateLimitService');
    const badges = async (q: string, slug: string): Promise<string[]> => {
      resetRateLimitForTests();
      const res = await request(app)
        .get(`/members/${SEARCHER_SLUG}?q=${encodeURIComponent(q)}`)
        .set('Cookie', searcherCookie());
      const results = resultsBlock(res.text);
      expect(results, q).toContain(`href="/members/${slug}"`);
      return [...results.matchAll(/<span class="badge [^"]*">([^<]*)<\/span>/g)].map((m) => m[1]);
    };
    const tierBadges = ['Member', 'Tier 2 IFPA Organizer Member', 'HoF', 'Board'];
    expect(await badges('wedname tier', 'maiden_tier')).toEqual(tierBadges);
    expect(await badges('maidenname tier', 'maiden_tier')).toEqual(tierBadges);
    expect(await badges('wedname act', 'maiden_active')).toEqual(['Member', 'Active Player']);
    expect(await badges('maidenname act', 'maiden_active')).toEqual(['Member', 'Active Player']);
    resetRateLimitForTests();
  });

  // Defect caught: a member found by the name they competed under is listed
  // under a name they no longer use, so the searcher cannot tell who it is now;
  // the old name goes unsaid; or it is said where the search did not need it.
  it('lists a member found by their old competition name under their current name, with the old one beside it', async () => {
    const BetterSqlite3 = (await import('better-sqlite3')).default;
    const db = new BetterSqlite3(dbPath);
    insertHistoricalPerson(db, { person_id: 'person-rename-1', person_name: 'Oldrename Tester' });
    insertMember(db, {
      slug: 'renamed_tester', display_name: 'Newrename Tester', real_name: 'Newrename Tester',
      historical_person_id: 'person-rename-1',
    });
    insertHistoricalPerson(db, { person_id: 'person-rename-2', person_name: 'Samerename Keeper' });
    insertMember(db, {
      slug: 'same_keeper', display_name: 'Samerename Keeper', real_name: 'Samerename Keeper',
      historical_person_id: 'person-rename-2',
    });
    insertHistoricalPerson(db, { person_id: 'person-rename-3', person_name: 'Unclaimedrename Player', hof_member: 1 });
    db.close();
    const { resetRateLimitForTests } = await import('../../src/services/rateLimitService');
    const rows = async (q: string): Promise<string[]> => {
      resetRateLimitForTests();
      const res = await request(createApp())
        .get(`/members/${SEARCHER_SLUG}?q=${encodeURIComponent(q)}`).set('Cookie', searcherCookie());
      return resultsBlock(res.text).split('<div class="search-box-result">').slice(1);
    };
    const NOTE = 'Results under the name:';

    const byOld = await rows('oldrename');
    expect(byOld).toHaveLength(1);
    expect(byOld[0]).toContain('<a href="/members/renamed_tester">Newrename Tester</a>');
    expect(byOld[0]).toContain(`${NOTE} Oldrename Tester`);

    // Both names match: one row, found by the current name.
    const byBoth = await rows('rename tester');
    expect(byBoth).toHaveLength(1);
    expect(byBoth[0]).toContain('>Newrename Tester</a>');
    expect(byBoth[0]).not.toContain(NOTE);

    const same = await rows('samerename');
    expect(same).toHaveLength(1);
    expect(same[0]).not.toContain(NOTE);

    const unclaimed = await rows('unclaimedrename');
    expect(unclaimed).toHaveLength(1);
    expect(unclaimed[0]).toContain('<a href="/history/person-rename-3">Unclaimedrename Player</a>');
    expect(unclaimed[0]).not.toContain(NOTE);
    resetRateLimitForTests();
  });

  // Defect caught: a search result gives away an email address, a phone number
  // or a WhatsApp number, by either of the member's names, even for a member
  // who shows all three on their profile.
  it('shows no contact detail of a member found by their current or their old name', async () => {
    const BetterSqlite3 = (await import('better-sqlite3')).default;
    const db = new BetterSqlite3(dbPath);
    insertHistoricalPerson(db, { person_id: 'person-contact-1', person_name: 'Oldcontact Sharer', country: 'Canada' });
    insertMember(db, {
      slug: 'contact_sharer', display_name: 'Newcontact Sharer', real_name: 'Newcontact Sharer',
      historical_person_id: 'person-contact-1', country: 'Canada',
      login_email: 'sharer@contact.example', email_visibility: 'members',
      phone: '555-0142', phone_visible: 1, whatsapp: '+1 555 0177', whatsapp_visible: 1,
    });
    db.close();
    const { resetRateLimitForTests } = await import('../../src/services/rateLimitService');
    for (const q of ['newcontact', 'oldcontact']) {
      resetRateLimitForTests();
      const res = await request(createApp())
        .get(`/members/${SEARCHER_SLUG}?q=${q}`).set('Cookie', searcherCookie());
      const results = resultsBlock(res.text);
      expect(results, q).toContain('<a href="/members/contact_sharer">Newcontact Sharer</a>');
      for (const detail of ['sharer@contact.example', '555-0142', '555 0177']) {
        expect(results, `${q}: ${detail}`).not.toContain(detail);
      }
      expect(results, q).toContain('Canada');
    }
    resetRateLimitForTests();
  });

  // Defect caught: a member who chose to show their gender shows it when found
  // by their own name and loses it when found by the name they competed under,
  // or a member who chose to hide it has it shown.
  it('shows the gender of a member found by their historical name only where they chose to show it', async () => {
    const BetterSqlite3 = (await import('better-sqlite3')).default;
    const db = new BetterSqlite3(dbPath);
    for (const [key, shown] of [['shown', 1], ['hidden', 0]] as const) {
      insertHistoricalPerson(db, { person_id: `person-gender-${key}`, person_name: `Oldname Gender${key}` });
      insertMember(db, {
        id: `mem-gender-${key}`, slug: `gender_${key}`, display_name: `Newname Gender${key}`,
        real_name: `Newname Gender${key}`, historical_person_id: `person-gender-${key}`,
        gender: 'female', show_gender: shown,
      });
    }
    db.close();
    const { resetRateLimitForTests } = await import('../../src/services/rateLimitService');
    const found = async (q: string, slug: string): Promise<string> => {
      resetRateLimitForTests();
      const res = await request(createApp())
        .get(`/members/${SEARCHER_SLUG}?q=${encodeURIComponent(q)}`)
        .set('Cookie', searcherCookie());
      const results = resultsBlock(res.text);
      expect(results, q).toContain(`href="/members/${slug}"`);
      return results;
    };
    expect(await found('newname gendershown', 'gender_shown')).toContain('Female');
    expect(await found('oldname gendershown', 'gender_shown')).toContain('Female');
    expect(await found('oldname genderhidden', 'gender_hidden')).not.toContain('Female');
    resetRateLimitForTests();
  });

  it('caps results at 20 with refine prompt when 21+ matches exist (M_Search_Members A6)', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${SEARCHER_SLUG}?q=overflow`)
      .set('Cookie', searcherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Too many results. Please refine your search.');
    expect(res.text).toMatch(/section-count[^>]*>20\+</);
  });

  it('throttles the searcher once their per-member quota is exceeded, showing a wait notice', async () => {
    const app = createApp();
    // First two queries are under the seeded cap of 2.
    for (const q of ['alpha', 'bravo']) {
      const ok = await request(app).get(`/members/${SEARCHER_SLUG}?q=${q}`).set('Cookie', searcherCookie());
      expect(ok.status).toBe(200);
      expect(ok.text).not.toContain('Too many searches');
    }
    // Third query trips the per-member bucket: the page still renders, with the
    // wait notice in place of results, and a warning names which limit refused.
    const { logger } = await import('../../src/config/logger');
    const warn = vi.spyOn(logger, 'warn');
    try {
      const blocked = await request(app).get(`/members/${SEARCHER_SLUG}?q=charlie`).set('Cookie', searcherCookie());
      // Defect caught: a refused search answered as a success, so a client
      // hammering it is never told to stop or how long to wait.
      expect(blocked.status).toBe(429);
      const wait = Number(blocked.headers['retry-after']);
      expect(Number.isInteger(wait) && wait >= 1 && wait <= 60, String(blocked.headers['retry-after'])).toBe(true);
      expect(blocked.text).toContain('Too many searches just now. Please wait a moment and try again.');

      // One refusal is one line: two would count every scraping attempt twice.
      expect(warn.mock.calls).toEqual([['rate_limit.refused', { action: 'member-search' }]]);
    } finally {
      warn.mockRestore();
    }
  });

  it('a search writes nothing: no audit row records the read', async () => {
    const adb = new (await import('better-sqlite3')).default(dbPath, { readonly: true });
    const count = () => (adb.prepare('SELECT COUNT(*) AS c FROM audit_entries').get() as { c: number }).c;
    const before = count();

    const res = await request(createApp()).get(`/members/${SEARCHER_SLUG}?q=Janet`).set('Cookie', searcherCookie());
    expect(res.status).toBe(200);

    expect(count()).toBe(before);
    adb.close();
  });
});
