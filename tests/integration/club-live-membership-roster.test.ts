/**
 * The club roster, the member count and the country tiles must reflect what a
 * member actually did. Every live membership path writes member_club_affiliations,
 * so a roster or count built only from the imported legacy rows shows a member
 * nothing after they join, create or leave a club. These cases drive the real
 * routes and assert the public surfaces, seeded from the live tables rather than
 * the legacy ones.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3992');

import BetterSqlite3 from 'better-sqlite3';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import {
  insertTag,
  insertClub,
  insertClubLeader,
  insertMember,
  insertMemberClubAffiliation,
  insertMemberTierGrant,
  insertHistoricalPerson,
  insertLegacyClubCandidate,
  insertLegacyMember,
  insertLegacyPersonClubAffiliation,
  insertClubBootstrapLeader,
  createTestSessionJwt,
  completeOnboarding,
} from '../fixtures/factories';
import { isoDaysFromNow } from '../fixtures/clock';

const JOINER   = 'roster-joiner-001';
const LEAVER   = 'roster-leaver-001';
const ONLOOKER = 'roster-onlooker-001';
const FARAWAY  = 'roster-faraway-001';

const CLUB_IMPORTED = 'club-roster-imported';
const CLUB_LIVE     = 'club-roster-live';
const CLUB_FARAWAY  = 'club-roster-faraway';

const FARAWAY_COUNTRY = 'Testlandia';

let createApp: Awaited<ReturnType<typeof importApp>>;

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role: 'member' })}`;
}

function currentAffiliationCount(clubId: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return (db.prepare(
      'SELECT COUNT(*) AS c FROM member_club_affiliations WHERE club_id = ? AND is_current = 1',
    ).get(clubId) as { c: number }).c;
  } finally {
    db.close();
  }
}

// The country tiles carry their member count in the map data island rather than
// in visible text, so the assertion reads it from there.
function mapEntryFor(html: string, country: string): { total: number; memberCount: number } | undefined {
  const island = html.slice(html.indexOf('id="clubs-map-data"'));
  const json = island.slice(island.indexOf('>') + 1, island.indexOf('</script>'));
  return (JSON.parse(json) as Array<{ name: string; total: number; memberCount: number }>)
    .find((c) => c.name === country);
}

function mapCountFor(html: string, country: string): number {
  return mapEntryFor(html, country)?.memberCount ?? 0;
}

// The club page names people in more than one place, so roster assertions read
// the members block alone: a leader named in the leadership block proves
// nothing about the roster.
function rosterBlock(html: string): string {
  const start = html.indexOf('class="club-members"');
  if (start === -1) return '';
  const list = html.indexOf('club-member-list', start);
  return list === -1 ? '' : html.slice(list, html.indexOf('</ul>', list));
}

// The country page renders one card per club, keyed by club id.
function clubCard(html: string, clubId: string): string {
  const start = html.indexOf(`data-club-id="${clubId}"`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</article>', start));
}

// The member number a club card shows, or null when it shows none.
function cardCount(html: string, clubId: string): string | null {
  return clubCard(html, clubId).match(/>([^<>]*\bmembers?)</)?.[1] ?? null;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);

  for (const [id, slug, name] of [
    [JOINER,   'roster_joiner',   'Rosa Joiner'],
    [ONLOOKER, 'roster_onlooker', 'Olive Onlooker'],
    [FARAWAY,  'roster_faraway',  'Fern Faraway'],
  ] as const) {
    insertMember(db, {
      id, slug, display_name: name, login_email: `${slug}@example.com`, country: 'USA', email_visibility: 'members',
    });
    completeOnboarding(db, id);
  }
  // Creating a club needs Tier 1 benefits.
  insertMemberTierGrant(db, { member_id: JOINER, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
  // The leaver claimed the historical person their imported affiliation names,
  // so leaving has an imported row to retire as well as a live one.
  insertMember(db, {
    id: LEAVER,
    slug: 'roster_leaver',
    display_name: 'Leo Leaver',
    login_email: 'roster_leaver@example.com',
    country: 'USA',
    historical_person_id: 'person-roster-leaver',
  });
  completeOnboarding(db, LEAVER);
  // The imported club has no co-leader, and joining one takes Tier 1 benefits.
  insertMemberTierGrant(db, { member_id: LEAVER, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });

  insertClub(db, {
    id: CLUB_IMPORTED,
    name: 'Imported Roster Club',
    city: 'Denver',
    country: 'USA',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_imported_roster',
      tag_display: '#club_imported_roster',
      standard_type: 'club',
    }),
  });
  const importedCandidate = insertLegacyClubCandidate(db, {
    legacy_club_key: 'legacy_roster_imported',
    display_name: 'Imported Roster Club',
    country: 'USA',
    classification: 'pre_populate',
    mapped_club_id: CLUB_IMPORTED,
  });
  insertLegacyPersonClubAffiliation(db, {
    id: 'lpca-roster-leaver',
    historical_person_id: 'person-roster-leaver',
    legacy_club_candidate_id: importedCandidate,
    resolution_status: 'confirmed_current',
    resolved_club_id: CLUB_IMPORTED,
    inferred_role: 'member',
    display_name: 'Leo Leaver',
  });

  // A club that only ever existed on the platform: no candidate, so nothing in
  // the imported roster can describe it, and its only leader is a live row.
  insertClub(db, {
    id: CLUB_LIVE,
    name: 'Live Only Club',
    city: 'Portland',
    country: 'USA',
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_live_only',
      tag_display: '#club_live_only',
      standard_type: 'club',
    }),
  });
  insertClubLeader(db, { club_id: CLUB_LIVE, member_id: ONLOOKER });

  // A country of its own, so its tile count is not entangled with the clubs
  // above: one imported row still awaiting an answer, one a member declined,
  // one an admin de-listed, and one member who joined on the platform.
  insertClub(db, {
    id: CLUB_FARAWAY,
    name: 'Faraway Footbag Club',
    city: 'Farborough',
    country: FARAWAY_COUNTRY,
    hashtag_tag_id: insertTag(db, {
      tag_normalized: '#club_faraway',
      tag_display: '#club_faraway',
      standard_type: 'club',
    }),
  });
  const farawayCandidate = insertLegacyClubCandidate(db, {
    legacy_club_key: 'legacy_roster_faraway',
    display_name: 'Faraway Footbag Club',
    country: FARAWAY_COUNTRY,
    classification: 'pre_populate',
    mapped_club_id: CLUB_FARAWAY,
  });
  for (const [suffix, status, personName] of [
    ['pending',  'pending',     'Pending Person'],
    ['declined', 'rejected',    'Declined Person'],
    ['delisted', 'former_only', 'Delisted Person'],
  ] as const) {
    const personId = insertHistoricalPerson(db, {
      person_id: `person-faraway-${suffix}`,
      person_name: personName,
      country: 'US',
    });
    insertLegacyPersonClubAffiliation(db, {
      id: `lpca-faraway-${suffix}`,
      historical_person_id: personId,
      legacy_club_candidate_id: farawayCandidate,
      resolution_status: status,
      ...(status === 'pending' ? {} : { resolved_club_id: CLUB_FARAWAY }),
      inferred_role: 'member',
      display_name: personName,
    });
  }
  insertMemberClubAffiliation(db, FARAWAY, CLUB_FARAWAY);

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('a club roster shows the members who joined it', () => {
  it('a member who joins appears on the roster and in the member count', async () => {
    const app = createApp();
    const join = await request(app)
      .post('/clubs/club_live_only/join')
      .set('Cookie', cookieFor(JOINER));
    expect(join.status).toBe(303);
    expect(currentAffiliationCount(CLUB_LIVE)).toBe(1);

    const page = await request(app)
      .get('/clubs/club_live_only')
      .set('Cookie', cookieFor(ONLOOKER));
    expect(page.status).toBe(200);
    expect(rosterBlock(page.text)).toContain('Rosa Joiner');

    // The count chip lives on the club's directory card.
    const directory = await request(app).get('/clubs/usa').set('Cookie', cookieFor(ONLOOKER));
    expect(cardCount(directory.text, CLUB_LIVE)).toBe('1 registered member');
  });

  it('the roster still renders to members only', async () => {
    const anonymous = await request(createApp()).get('/clubs/club_live_only');
    expect(anonymous.status).toBe(200);
    expect(rosterBlock(anonymous.text)).not.toContain('Rosa Joiner');
  });

  it('a club created on the platform lists its creator, who has no imported record at all', async () => {
    const app = createApp();
    const create = await request(app)
      .post('/clubs/create')
      .set('Cookie', cookieFor(JOINER))
      .type('form')
      .send({ name: 'Joiner Footbag Collective', city: 'Boise', region: 'Idaho', country: 'USA' });
    expect(create.status).toBe(303);

    const db = new BetterSqlite3(dbPath, { readonly: true });
    let key: string;
    try {
      key = (db.prepare(`
        SELECT t.tag_normalized AS tag FROM clubs c
          JOIN tags t ON t.id = c.hashtag_tag_id
         WHERE c.name = 'Joiner Footbag Collective'
      `).get() as { tag: string }).tag.replace('#', '');
    } finally {
      db.close();
    }

    const page = await request(app)
      .get(`/clubs/${key}`)
      .set('Cookie', cookieFor(ONLOOKER));
    expect(page.status).toBe(200);
    expect(rosterBlock(page.text)).toContain('Rosa Joiner');
  });

  it('a member who leaves drops off the roster, imported row and all', async () => {
    const app = createApp();
    const join = await request(app)
      .post('/clubs/club_imported_roster/join')
      .set('Cookie', cookieFor(LEAVER));
    expect(join.status).toBe(303);

    const joined = await request(app)
      .get('/clubs/club_imported_roster')
      .set('Cookie', cookieFor(ONLOOKER));
    expect(rosterBlock(joined.text)).toContain('Leo Leaver');

    const leave = await request(app)
      .post('/clubs/club_imported_roster/leave')
      .set('Cookie', cookieFor(LEAVER))
      .type('form')
      .send({ confirmed: '1' });
    expect(leave.status).toBe(303);

    const after = await request(app)
      .get('/clubs/club_imported_roster')
      .set('Cookie', cookieFor(ONLOOKER));
    expect(after.status).toBe(200);
    expect(rosterBlock(after.text)).not.toContain('Leo Leaver');

    // The historical fact survives the departure; only its current-roster
    // standing is retired.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const row = db.prepare(
        'SELECT resolution_status FROM legacy_person_club_affiliations WHERE id = ?',
      ).get('lpca-roster-leaver') as { resolution_status: string };
      expect(row.resolution_status).toBe('former_only');
    } finally {
      db.close();
    }
  });

  it('a member holding both an imported row and a live affiliation is listed once', async () => {
    const app = createApp();
    const rejoin = await request(app)
      .post('/clubs/club_imported_roster/join')
      .set('Cookie', cookieFor(LEAVER));
    expect(rejoin.status).toBe(303);

    const page = await request(app)
      .get('/clubs/club_imported_roster')
      .set('Cookie', cookieFor(ONLOOKER));
    expect(page.status).toBe(200);
    expect(rosterBlock(page.text).split('Leo Leaver').length - 1).toBe(1);
  });
});

describe('a member whose imported row names them is one person everywhere', () => {
  const COUNTRY = 'Twicelandia';
  const CLUB = 'club-roster-once';
  const SECOND_CLUB = 'club-roster-once-second';

  // Three members of one club. Two hold an imported row and a live membership:
  // one row names only the old account, and the other names the competition
  // record of a member hidden from member search. The third is hidden too and
  // has only the imported row, so nothing but that row can show them. The first
  // has also joined a second club in the same country.
  beforeAll(() => {
    const db = new BetterSqlite3(dbPath);
    insertClub(db, {
      id: CLUB,
      name: 'Listed Once Club',
      city: 'Onceville',
      country: COUNTRY,
      hashtag_tag_id: insertTag(db, {
        tag_normalized: '#club_listed_once',
        tag_display: '#club_listed_once',
        standard_type: 'club',
      }),
    });
    const candidate = insertLegacyClubCandidate(db, {
      legacy_club_key: 'legacy_listed_once',
      display_name: 'Listed Once Club',
      country: COUNTRY,
      classification: 'pre_populate',
      mapped_club_id: CLUB,
    });
    for (const [suffix, name, identity, extra, joinedHere] of [
      ['account', 'Ada Accountonly', { legacy_member_id: 'LM-ROSTER-ONCE' }, {}, true],
      ['hidden', 'Hal Hidden', { historical_person_id: 'person-roster-hidden' }, { searchable: 0 }, true],
      ['imported', 'Ida Importedonly', { legacy_member_id: 'LM-ROSTER-IMPORTED' }, { searchable: 0 }, false],
    ] as const) {
      const id = `roster-once-${suffix}`;
      insertMember(db, {
        id, slug: `roster_once_${suffix}`, display_name: name,
        login_email: `roster_once_${suffix}@example.com`, city: `Port ${suffix}`, country: 'USA', is_hof: 1,
        ...identity, ...extra,
      });
      completeOnboarding(db, id);
      if (joinedHere) insertMemberClubAffiliation(db, id, CLUB);
      insertLegacyPersonClubAffiliation(db, {
        id: `lpca-once-${suffix}`,
        ...identity,
        legacy_club_candidate_id: candidate,
        resolution_status: 'confirmed_current',
        resolved_club_id: CLUB,
        inferred_role: 'member',
        display_name: name,
      });
    }
    insertClub(db, {
      id: SECOND_CLUB,
      name: 'Listed Once Second Club',
      city: 'Twiceville',
      country: COUNTRY,
      hashtag_tag_id: insertTag(db, {
        tag_normalized: '#club_listed_once_second',
        tag_display: '#club_listed_once_second',
        standard_type: 'club',
      }),
    });
    insertMemberClubAffiliation(db, 'roster-once-account', SECOND_CLUB, { is_primary: 0 });
    db.close();
  });

  // Turning off member search hides a member from search and nothing else, so
  // clubmates see the hidden two exactly as they see the first.
  it('is listed once on the club page, in full even when hidden from member search', async () => {
    const page = await request(createApp())
      .get('/clubs/club_listed_once')
      .set('Cookie', cookieFor(ONLOOKER));
    const roster = rosterBlock(page.text);
    expect(roster.split('Ada Accountonly').length - 1).toBe(1);
    expect(roster.split('Hal Hidden').length - 1).toBe(1);
    expect(roster.split('Ida Importedonly').length - 1).toBe(1);
    // An imported row can print its own record's name, so a second entry for
    // someone already listed shows in the number of entries, not in their name.
    expect(roster.split('<li ').length - 1, 'one entry for each of three people').toBe(3);
    for (const who of ['account', 'hidden', 'imported']) {
      const entry = roster.split('<li ').find((e) => e.includes(`href="/members/roster_once_${who}"`));
      expect(entry, `the ${who} member links to their profile`).toBeDefined();
      expect(entry, `the ${who} member shows where they are`).toContain(`Port ${who}`);
      expect(entry, `the ${who} member shows their honor`).toContain('HoF');
    }
  });

  // Defect caught: someone in two clubs of one country is counted twice on the
  // map, or someone who never joined here is counted at all.
  it('is counted once in each club they joined and once in the country', async () => {
    const page = await request(createApp()).get('/clubs');
    expect(mapCountFor(page.text, COUNTRY)).toBe(2);
    const directory = await request(createApp()).get('/clubs/twicelandia');
    expect(cardCount(directory.text, CLUB)).toBe('2 registered members');
    expect(cardCount(directory.text, SECOND_CLUB)).toBe('1 registered member');
  });
});

describe('a member who has died or deleted their account is out of the club', () => {
  const COUNTRY = 'Departlandia';
  const CLUB = 'club-roster-departed';
  const DEPARTED = [
    'Dora Diedrecord', 'Dirk Diedaccount', 'Dina Diedjoined', 'Della Deletedaccount', 'Hugo Deletedhonoree',
  ];

  // Five people who have left the club for good, one for each way their
  // membership can be recorded, beside three who have not: a living member with
  // both kinds of row, an imported person nobody holds, and a living member who
  // claimed a record whose earlier holder deleted their account.
  beforeAll(async () => {
    const db = new BetterSqlite3(dbPath);
    insertClub(db, {
      id: CLUB,
      name: 'Departed Members Club',
      city: 'Leaveton',
      country: COUNTRY,
      hashtag_tag_id: insertTag(db, {
        tag_normalized: '#club_departed_members',
        tag_display: '#club_departed_members',
        standard_type: 'club',
      }),
    });
    const candidate = insertLegacyClubCandidate(db, {
      legacy_club_key: 'legacy_departed_members',
      display_name: 'Departed Members Club',
      country: COUNTRY,
      classification: 'pre_populate',
      mapped_club_id: CLUB,
    });
    const imported = (
      suffix: string, name: string, identity: { historical_person_id?: string; legacy_member_id?: string },
    ) => insertLegacyPersonClubAffiliation(db, {
      id: `lpca-departed-${suffix}`,
      ...identity,
      legacy_club_candidate_id: candidate,
      resolution_status: 'confirmed_current',
      resolved_club_id: CLUB,
      inferred_role: 'member',
      display_name: name,
    });
    const member = (suffix: string, name: string, extra: Parameters<typeof insertMember>[1]) => {
      const id = `roster-departed-${suffix}`;
      insertMember(db, {
        id, slug: `roster_departed_${suffix}`, real_name: name, display_name: name,
        login_email: `roster_departed_${suffix}@example.com`, country: 'USA', ...extra,
      });
      completeOnboarding(db, id);
      return id;
    };
    const deletedAt = '2026-01-01T00:00:00.000Z';

    const byRecord = { historical_person_id: 'person-departed-record' };
    member('record', 'Dora Diedrecord', { ...byRecord, is_deceased: 1 });
    imported('record', 'Dora Diedrecord', byRecord);

    const byAccount = { legacy_member_id: 'LM-DEPARTED-ACCOUNT' };
    insertMemberClubAffiliation(db, member('account', 'Dirk Diedaccount', { ...byAccount, is_deceased: 1 }), CLUB);
    imported('account', 'Dirk Diedaccount', byAccount);

    insertMemberClubAffiliation(db, member('joined', 'Dina Diedjoined', { is_deceased: 1 }), CLUB);

    const byDeleted = { legacy_member_id: 'LM-DEPARTED-DELETED' };
    member('deleted', 'Della Deletedaccount', { ...byDeleted, deleted_at: deletedAt });
    imported('deleted', 'Della Deletedaccount', byDeleted);

    const byHonoree = { historical_person_id: 'person-departed-honoree' };
    const honoree = member('honoree', 'Hugo Deletedhonoree', { ...byHonoree, is_hof: 1, deleted_at: deletedAt });
    imported('honoree', 'Hugo Deletedhonoree', byHonoree);

    const byLiving = { historical_person_id: 'person-departed-living' };
    insertMemberClubAffiliation(db, member('living', 'Liv Living', byLiving), CLUB);
    imported('living', 'Liv Living', byLiving);

    imported('unheld', 'Una Unheld', {
      historical_person_id: insertHistoricalPerson(db, {
        person_id: 'person-departed-unheld', person_name: 'Una Unheld', country: 'US',
      }),
    });

    const byReclaimed = { historical_person_id: 'person-departed-reclaimed' };
    member('earlier', 'Rae Reclaimed', { ...byReclaimed, deleted_at: deletedAt });
    member('reclaimer', 'Rae Reclaimed', byReclaimed);
    imported('reclaimed', 'Rae Reclaimed', byReclaimed);
    db.close();

    // An honoree's record outlives even the full erasure, links included, so
    // the erased account still holds the identity its imported row names.
    const { memberService } = await import('../../src/services/memberService');
    expect((await memberService.purgeAccountPII(honoree)).status).toBe('purged');
  });

  // Defect caught: clubmates still see someone who has died, or who deleted
  // their account, listed as a member of the club.
  it('is not on the club page, while everyone still there is listed once', async () => {
    const page = await request(createApp())
      .get('/clubs/club_departed_members')
      .set('Cookie', cookieFor(ONLOOKER));
    expect(page.status).toBe(200);
    const roster = rosterBlock(page.text);
    for (const name of DEPARTED) expect.soft(roster, name).not.toContain(name);
    for (const name of ['Liv Living', 'Una Unheld', 'Rae Reclaimed']) {
      expect.soft(roster.split(name).length - 1, name).toBe(1);
    }
    expect(roster.split('<li ').length - 1).toBe(3);
  });

  // Defect caught: the club's figure counts people who died or deleted their
  // account, beside the one living member who joined here.
  it('is not in the club member count', async () => {
    const page = await request(createApp()).get('/clubs/departlandia').set('Cookie', cookieFor(ONLOOKER));
    expect(page.status).toBe(200);
    expect(cardCount(page.text, CLUB)).toBe('1 registered member');
  });

  // Defect caught: the map counts people who have died or deleted their account.
  it('is not in the country count', async () => {
    const page = await request(createApp()).get('/clubs');
    expect(mapCountFor(page.text, COUNTRY)).toBe(1);
  });
});

describe('an erased account does not bring its old club row back', () => {
  const COUNTRY = 'Purgelandia';
  const CLUB = 'club-roster-purged';
  const ERASED = ['Pia Purgedaccount', 'Percy Purgedrecord', 'Bo Purgedboth'];
  const HONOREE = 'Hattie Purgedhonoree';
  const STAYING = ['Rex Retaken', 'Stan Stays'];

  const rows = () => {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      return Object.fromEntries((db.prepare(`
        SELECT id, resolution_status, updated_by, version FROM legacy_person_club_affiliations
         WHERE id LIKE 'lpca-purged-%'
      `).all() as { id: string; resolution_status: string; updated_by: string; version: number }[])
        .map(({ id, ...rest }) => [id.replace('lpca-purged-', ''), rest]));
    } finally {
      db.close();
    }
  };

  const expectListed = async (names: string[], joinedHere: number, when: string) => {
    const club = await request(createApp()).get('/clubs/club_purged_members').set('Cookie', cookieFor(ONLOOKER));
    const roster = rosterBlock(club.text);
    for (const name of [...ERASED, HONOREE, ...STAYING]) {
      expect.soft(roster.split(name).length - 1, `${name} ${when}`).toBe(names.includes(name) ? 1 : 0);
    }
    expect.soft(roster.split('<li ').length - 1, `entries ${when}`).toBe(names.length);
    const directory = await request(createApp()).get('/clubs/purgelandia').set('Cookie', cookieFor(ONLOOKER));
    expect.soft(cardCount(directory.text, CLUB), `club count ${when}`).toBe(joinedHere ? `${joinedHere} registered member` : null);
    const index = await request(createApp()).get('/clubs');
    expect.soft(mapCountFor(index.text, COUNTRY), `country count ${when}`).toBe(joinedHere);
  };

  // Defect caught: someone who deleted their account is listed as a member of
  // their old club again, months later, once the erasure lets go of the record
  // that was hiding them.
  it('is listed before the deletion, and neither during the grace period nor after the erasure', async () => {
    const db = new BetterSqlite3(dbPath);
    insertClub(db, {
      id: CLUB,
      name: 'Purged Members Club',
      city: 'Purgeton',
      country: COUNTRY,
      hashtag_tag_id: insertTag(db, {
        tag_normalized: '#club_purged_members',
        tag_display: '#club_purged_members',
        standard_type: 'club',
      }),
    });
    const candidate = insertLegacyClubCandidate(db, {
      legacy_club_key: 'legacy_purged_members',
      display_name: 'Purged Members Club',
      country: COUNTRY,
      classification: 'pre_populate',
      mapped_club_id: CLUB,
    });
    const member = (suffix: string, name: string, extra: Parameters<typeof insertMember>[1]) => {
      insertMember(db, {
        id: `roster-purged-${suffix}`, slug: `roster_purged_${suffix}`, real_name: name, display_name: name,
        login_email: `roster_purged_${suffix}@example.com`, country: 'USA', ...extra,
      });
      completeOnboarding(db, `roster-purged-${suffix}`);
    };
    const byRetaken = { historical_person_id: 'person-purged-retaken' };
    const leaving = [
      ['account', 'Pia Purgedaccount', { legacy_member_id: 'LM-PURGED-ACCOUNT' }, 'pending', {}],
      ['record', 'Percy Purgedrecord', { historical_person_id: 'person-purged-record' }, 'confirmed_current', {}],
      ['both', 'Bo Purgedboth',
        { historical_person_id: 'person-purged-both', legacy_member_id: 'LM-PURGED-BOTH' }, 'promoted', {}],
      ['honoree', HONOREE, { historical_person_id: 'person-purged-honoree' }, 'confirmed_current', { is_hof: 1 }],
      ['retaken', 'Rex Retaken', byRetaken, 'confirmed_current', {}],
    ] as const;
    for (const [suffix, name, identity, status, extra] of leaving) {
      member(suffix, name, { ...identity, ...extra });
      insertLegacyPersonClubAffiliation(db, {
        id: `lpca-purged-${suffix}`, ...identity, legacy_club_candidate_id: candidate,
        resolution_status: status, resolved_club_id: CLUB, inferred_role: 'member', display_name: name,
      });
    }
    // One of the five also joined here, so the counts have somebody to lose.
    insertMemberClubAffiliation(db, 'roster-purged-both', CLUB);
    insertLegacyPersonClubAffiliation(db, {
      id: 'lpca-purged-unheld',
      historical_person_id: insertHistoricalPerson(db, {
        person_id: 'person-purged-unheld', person_name: 'Stan Stays', country: 'US',
      }),
      legacy_club_candidate_id: candidate, resolution_status: 'confirmed_current', resolved_club_id: CLUB,
      inferred_role: 'member', display_name: 'Stan Stays',
    });
    const before = rows();
    await expectListed([...ERASED, HONOREE, ...STAYING], 1, 'before the deletion');

    for (const [suffix] of leaving) {
      const res = await request(createApp())
        .post(`/members/roster_purged_${suffix}/delete`)
        .set('Cookie', cookieFor(`roster-purged-${suffix}`))
        .type('form')
        .send({ confirmed: '1' });
      expect(res.status, suffix).toBeLessThan(400);
    }
    // A living member claims the fifth record during the grace period.
    member('retaker', 'Rex Retaken', byRetaken);
    db.close();
    await expectListed(STAYING, 0, 'during the grace period');
    expect(rows(), 'the rows wait for the erasure').toEqual(before);

    const { JOBS } = await import('../../src/services/jobRegistry');
    await JOBS.find((job) => job.name === 'SYS_Cleanup_Soft_Deleted_Records')!.run({
      reapExpiredMediaJobs: async () => ({ reclaimedIds: [] }),
      now: new Date(Date.parse(isoDaysFromNow(400))),
    });
    await expectListed(STAYING, 0, 'after the erasure');
    const retired = { resolution_status: 'former_only', updated_by: 'operations_purge', version: 2 };
    expect(rows()).toEqual({ ...before, account: retired, record: retired, both: retired });
  });
});

describe('an erased account stays out of the clubs the old records tie it to', () => {
  const COUNTRY = 'Erasedlandia';
  const ADMIN = 'roster-erased-admin';
  const LED = 'club-roster-erased-led';
  const JOINED = 'club-roster-erased-joined';
  const PROMOTED = 'Waiting Promoted Club';
  const RECORDS = { promoted: 'lcc-erased-promoted', joined: 'lcc-erased-joined' };

  const read = <T>(sql: string, ...params: string[]): T[] => {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      return db.prepare(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  };
  const seen = (path: string) => request(createApp()).get(path).set('Cookie', cookieFor(ONLOOKER));
  const asAdmin = (path: string, body: Record<string, string> = {}) => request(createApp())
    .post(path)
    .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`)
    .type('form')
    .send(body);
  const waitingRows = () => Object.fromEntries(read<{ id: string; status: string }>(`
    SELECT id, resolution_status AS status FROM legacy_person_club_affiliations WHERE id LIKE 'lpca-erased-%'
  `).map((r) => [r.id.replace('lpca-erased-', ''), r.status]));

  beforeAll(async () => {
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id: ADMIN, slug: 'roster_erased_admin', login_email: 'roster_erased_admin@example.com', is_admin: 1 });
    completeOnboarding(db, ADMIN);
    for (const [id, tag, name] of [[LED, '#club_erased_led', 'Erased Led Club'], [JOINED, '#club_erased_joined', 'Erased Joined Club']]) {
      insertClub(db, {
        id, name, city: 'Eraseton', country: COUNTRY,
        hashtag_tag_id: insertTag(db, { tag_normalized: tag, tag_display: tag, standard_type: 'club' }),
      });
    }
    const member = (suffix: string, name: string, extra: Parameters<typeof insertMember>[1]) => {
      const id = `roster-erased-${suffix}`;
      insertMember(db, {
        id, slug: `roster_erased_${suffix}`, real_name: name, display_name: name,
        login_email: `roster_erased_${suffix}@example.com`, country: 'USA', ...extra,
      });
      completeOnboarding(db, id);
      return id;
    };

    // Leaders the old records name. A living member claims the retaken one's
    // competition record during the grace period.
    for (const [suffix, name, extra] of [
      ['vacated', 'Vic Vacatedleader', {}],
      ['claimed', 'Cleo Claimedleader', {}],
      ['honored', 'Hilda Honoredleader', { is_hof: 1 }],
      ['retaken', 'Rita Retakenleader', { historical_person_id: 'person-erased-retaken' }],
      ['old', 'Olga Oldleader', null],
    ] as const) {
      const legacyId = `LM-ERASED-${suffix}`;
      insertLegacyMember(db, { legacy_member_id: legacyId, real_name: name });
      if (suffix === 'retaken') {
        insertHistoricalPerson(db, { person_id: 'person-erased-retaken', person_name: name, legacy_member_id: legacyId });
      }
      const id = extra ? member(suffix, name, { legacy_member_id: legacyId, ...extra }) : null;
      insertClubBootstrapLeader(db, {
        id: `cbl-erased-${suffix}`, club_id: LED, legacy_member_id: legacyId, role: 'co-leader',
        ...(suffix === 'claimed' ? { status: 'claimed', claimed_member_id: id } : {}),
      });
    }

    // Three members each waiting on two old records no club has been made from.
    for (const [key, name] of [['promoted', PROMOTED], ['joined', 'Erased Joined Club']] as const) {
      insertLegacyClubCandidate(db, {
        id: RECORDS[key], legacy_club_key: `legacy_erased_${key}`, display_name: name, city: 'Eraseton',
        country: COUNTRY, classification: 'onboarding_visible',
      });
    }
    for (const [suffix, name, identity, extra] of [
      ['gone', 'Wes Waitinggone', { legacy_member_id: 'LM-ERASED-gone' }, {}],
      ['kept', 'Hope Waitinghonoree', { historical_person_id: 'person-erased-kept' }, { is_hof: 1 }],
      ['living', 'Lee Waitingliving', { legacy_member_id: 'LM-ERASED-living' }, {}],
    ] as const) {
      member(suffix, name, { ...identity, ...extra });
      for (const key of ['promoted', 'joined'] as const) {
        insertLegacyPersonClubAffiliation(db, {
          id: `lpca-erased-${key}-${suffix}`, ...identity, legacy_club_candidate_id: RECORDS[key],
          resolution_status: 'needs_review', inferred_role: 'member', display_name: name,
        });
      }
    }

    for (const suffix of ['vacated', 'claimed', 'honored', 'retaken', 'gone', 'kept']) {
      const res = await request(createApp())
        .post(`/members/roster_erased_${suffix}/delete`)
        .set('Cookie', cookieFor(`roster-erased-${suffix}`))
        .type('form')
        .send({ confirmed: '1' });
      expect(res.status, suffix).toBeLessThan(400);
    }
    member('retaker', 'Rita Retakenleader', { historical_person_id: 'person-erased-retaken' });
    db.close();

    const { JOBS } = await import('../../src/services/jobRegistry');
    await JOBS.find((job) => job.name === 'SYS_Cleanup_Soft_Deleted_Records')!.run({
      reapExpiredMediaJobs: async () => ({ reclaimedIds: [] }),
      now: new Date(Date.parse(isoDaysFromNow(400))),
    });
    expect(read<{ n: number }>(`
      SELECT COUNT(*) AS n FROM erasure_log
       WHERE entity_id LIKE 'roster-erased-%' AND erasure_kind = 'account_pii_purge'
    `)).toEqual([{ n: 6 }]);
  });

  // Defect caught: months after deleting their account, somebody is named to
  // the members as a leader of their old club, or the erasure closes a
  // leadership that was not theirs.
  it('is no leader on the club page or the country card, whether they had claimed the leadership or not', async () => {
    const page = await seen('/clubs/club_erased_led');
    const card = clubCard((await seen('/clubs/erasedlandia')).text, LED);
    for (const name of [
      'Rita Retakenleader', 'Olga Oldleader', 'Vic Vacatedleader', 'Cleo Claimedleader', 'Hilda Honoredleader',
    ]) {
      expect.soft(page.text, `${name} on the club page`).not.toContain(name);
      expect.soft(card, `${name} on the card`).not.toContain(name);
    }

    const rows = read<{ id: string }>(`
      SELECT id, status, claimed_member_id, version FROM club_bootstrap_leaders WHERE club_id = ? ORDER BY id
    `, LED);
    const untouched = { status: 'provisional', claimed_member_id: null, version: 1 };
    expect(rows).toEqual([
      { id: 'cbl-erased-claimed', status: 'claimed', claimed_member_id: 'roster-erased-claimed', version: 1 },
      { id: 'cbl-erased-honored', ...untouched },
      { id: 'cbl-erased-old', ...untouched },
      { id: 'cbl-erased-retaken', ...untouched },
      { id: 'cbl-erased-vacated', status: 'superseded', claimed_member_id: null, version: 2 },
    ]);
  });

  // Defect caught: the erasure's own record cannot account for the old club rows
  // and leaderships it closed, or claims to have closed an honoree's.
  it('records how many old club rows and leaderships the erasure closed', () => {
    const counts = Object.fromEntries(read<{ id: string; rows: number; leaderships: number }>(`
      SELECT entity_id AS id, json_extract(metadata_json, '$.imported_club_rows_retired') AS rows,
             json_extract(metadata_json, '$.imported_leaderships_closed') AS leaderships
        FROM audit_entries WHERE action_type = 'member.pii_purged' AND entity_id LIKE 'roster-erased-%'
    `).map((r) => [r.id.replace('roster-erased-', ''), [r.rows, r.leaderships]]));
    expect(counts).toEqual({
      vacated: [0, 1], claimed: [0, 0], honored: [0, 0], retaken: [0, 0], gone: [2, 0], kept: [0, 0],
    });
  });

  // Defect caught: an administrator tidying an old record puts somebody who
  // deleted their account on the new club's member list, or loses the answer of
  // a member who is still waiting.
  it('is not put on a roster when an administrator promotes or combines the old record', async () => {
    expect.soft(waitingRows(), 'after the erasure').toEqual({
      'promoted-gone': 'former_only', 'joined-gone': 'former_only',
      'promoted-kept': 'needs_review', 'joined-kept': 'needs_review',
      'promoted-living': 'needs_review', 'joined-living': 'needs_review',
    });

    expect((await asAdmin(`/admin/club-cleanup/candidates/${RECORDS.promoted}/promote`)).status).toBe(303);
    expect((await asAdmin('/admin/club-cleanup/combine/confirm', {
      keep: `club:${JOINED}`, first: `club:${JOINED}`, second: `old_record:${RECORDS.joined}`, reason: 'Same club.',
    })).status).toBe(303);

    const [promoted] = read<{ id: string; tag: string }>(`
      SELECT c.id, t.tag_normalized AS tag FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.name = ?
    `, PROMOTED);
    const directory = await seen('/clubs/erasedlandia');
    for (const [id, key] of [[promoted.id, promoted.tag.slice(1)], [JOINED, 'club_erased_joined']]) {
      const roster = rosterBlock((await seen(`/clubs/${key}`)).text);
      expect.soft(roster, key).toContain('Lee Waitingliving');
      expect.soft(roster, key).not.toContain('Wes Waitinggone');
      expect.soft(roster, key).not.toContain('Hope Waitinghonoree');
      expect.soft(cardCount(directory.text, id), key).toBe('1 registered member');
      expect.soft(read(`
        SELECT member_id FROM member_club_affiliations WHERE club_id = ? AND is_current = 1
      `, id), key).toEqual([{ member_id: 'roster-erased-living' }]);
    }
  });
});

describe('the clubs directory counts the same people', () => {
  it('a club whose only leader joined on the platform is not labelled leaderless', async () => {
    const page = await request(createApp())
      .get('/clubs/usa')
      .set('Cookie', cookieFor(JOINER));
    expect(page.status).toBe(200);

    const card = clubCard(page.text, CLUB_LIVE);
    expect(card).not.toContain('No known leaders yet');
    expect(card).toContain('Olive Onlooker');
  });

  // Defect caught: a name from the old site's list, answered or not, is counted
  // as a member of the country.
  it('a country tile counts who joined here and no imported row, whatever its answer', async () => {
    const page = await request(createApp()).get('/clubs');
    expect(page.status).toBe(200);
    expect(mapCountFor(page.text, FARAWAY_COUNTRY)).toBe(1);
  });
});

describe('a country counts members of the clubs its directory lists', () => {
  // One country for each way a club stays out of the directory, holding an empty
  // listed club beside the unlisted one, and one country whose club is listed.
  const COUNTRIES = [
    ['Inactivelandia', { id: 'club-roster-unlisted-inactive', tag: '#club_unlisted_inactive', status: 'inactive' }],
    ['Fixtureidlandia', { id: 'club-test-roster-unlisted', tag: '#club_unlisted_by_id', status: 'active' }],
    ['Fixturetaglandia', { id: 'club-roster-unlisted-tag', tag: '#club_test_roster_unlisted', status: 'active' }],
    ['Listedlandia', { id: 'club-roster-listed', tag: '#club_roster_listed', status: 'active' }],
  ] as const;

  beforeAll(() => {
    const db = new BetterSqlite3(dbPath);
    const club = (id: string, tag: string, country: string, status: 'active' | 'inactive') => insertClub(db, {
      id, name: `Club ${id}`, city: 'Listville', country, status,
      hashtag_tag_id: insertTag(db, { tag_normalized: tag, tag_display: tag, standard_type: 'club' }),
    });
    for (const [country, holder] of COUNTRIES) {
      club(holder.id, holder.tag, country, holder.status);
      if (country !== 'Listedlandia') {
        club(`club-roster-empty-${country.toLowerCase()}`, `#club_roster_empty_${country.toLowerCase()}`, country, 'active');
      }
      const memberId = `roster-in-${country.toLowerCase()}`;
      insertMember(db, {
        id: memberId, slug: memberId.replaceAll('-', '_'), login_email: `${memberId}@example.com`,
      });
      completeOnboarding(db, memberId);
      insertMemberClubAffiliation(db, memberId, holder.id);
    }
    db.close();
  });

  // Defect caught: the map says a country has registered members, and its page
  // then lists only clubs with none, because the members' club is hidden.
  it('shows no number for a country whose only members are in an inactive or a test club', async () => {
    const page = await request(createApp()).get('/clubs');
    for (const country of ['Inactivelandia', 'Fixtureidlandia', 'Fixturetaglandia']) {
      expect.soft(mapEntryFor(page.text, country), country).toMatchObject({ total: 1, memberCount: 0 });
    }
    expect(mapEntryFor(page.text, 'Listedlandia')).toMatchObject({ total: 1, memberCount: 1 });
  });
});

describe('a member number covers only members who joined the club here', () => {
  const COUNTRY = 'Countlandia';
  const JOINED = 'club-roster-count-joined';
  const OLD_NAMES = 'club-roster-count-old';

  // One club with an ordinary member, one an administrator restricted, one the
  // board suspended and one who has left; and one club with old names only.
  beforeAll(() => {
    const db = new BetterSqlite3(dbPath);
    for (const [id, tag, name] of [
      [JOINED, '#club_count_joined', 'Count Joined Club'], [OLD_NAMES, '#club_count_old', 'Count Old Names Club'],
    ]) {
      insertClub(db, {
        id, name, city: 'Countville', country: COUNTRY,
        hashtag_tag_id: insertTag(db, { tag_normalized: tag, tag_display: tag, standard_type: 'club' }),
      });
    }
    const restricted = { restricted_at: isoDaysFromNow(-1), restricted_by: ONLOOKER, restriction_reason: 'Under review.' };
    for (const [suffix, extra, isCurrent] of [
      ['ordinary', {}, 1],
      ['restricted', restricted, 1],
      ['suspended', { ...restricted, restricted_until: isoDaysFromNow(30) }, 1],
      ['left', {}, 0],
    ] as const) {
      const id = `roster-count-${suffix}`;
      insertMember(db, { id, slug: `roster_count_${suffix}`, login_email: `roster_count_${suffix}@example.com`, ...extra });
      completeOnboarding(db, id);
      insertMemberClubAffiliation(db, id, JOINED, { is_current: isCurrent, is_primary: isCurrent });
    }
    const candidate = insertLegacyClubCandidate(db, {
      legacy_club_key: 'legacy_count_old', display_name: 'Count Old Names Club', country: COUNTRY,
      classification: 'pre_populate', mapped_club_id: OLD_NAMES,
    });
    for (const [suffix, name, status] of [
      ['pending', 'Pat Pendingname', 'pending'], ['confirmed', 'Con Confirmedname', 'confirmed_current'],
    ] as const) {
      insertLegacyPersonClubAffiliation(db, {
        id: `lpca-count-${suffix}`,
        historical_person_id: insertHistoricalPerson(db, {
          person_id: `person-count-${suffix}`, person_name: name, country: 'US',
        }),
        legacy_club_candidate_id: candidate, resolution_status: status,
        ...(status === 'pending' ? {} : { resolved_club_id: OLD_NAMES }),
        inferred_role: 'member', display_name: name,
      });
    }
    db.close();
  });

  // Defect caught: a visitor reads a club size made of names nobody confirmed,
  // or the club vanishes from the directory for having no members here.
  it('shows no number for a club with old names only, and still lists it', async () => {
    const page = await request(createApp()).get('/clubs/countlandia');
    expect(clubCard(page.text, OLD_NAMES)).toContain('Count Old Names Club');
    expect(cardCount(page.text, OLD_NAMES)).toBeNull();
  });

  // Defect caught: a restriction or a suspension quietly takes a member out of
  // their club's number, or a member who left stays in it.
  it('counts a restricted and a suspended member, and not one who left', async () => {
    const page = await request(createApp()).get('/clubs/countlandia');
    expect(cardCount(page.text, JOINED)).toBe('3 registered members');
    const index = await request(createApp()).get('/clubs');
    expect(mapCountFor(index.text, COUNTRY)).toBe(3);
  });

  // Defect caught: dropping the old names from the count drops them from the
  // members' roster as well.
  it('keeps the old names on the roster members see, the unanswered one marked', async () => {
    const page = await request(createApp()).get('/clubs/club_count_old').set('Cookie', cookieFor(ONLOOKER));
    const entries = rosterBlock(page.text).split('<li ').slice(1);
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.includes('Pat Pendingname'))).toContain('unconfirmed');
    expect(entries.some((e) => e.includes('Con Confirmedname'))).toBe(true);
  });
});
