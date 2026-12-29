/**
 * Every search by name on the site, asked the same questions: does a name typed without
 * its accents, or in the German spelling, find the person, club or event, and does the
 * spelling that was typed come first. Each kind of row is stored under two spellings,
 * "Zürich" and "Zurich", which sort the plain one first, so only a search that ranks the
 * typed spelling can list "Zürich" ahead of it. The member search also keeps its privacy
 * rules, its cap and its minimum length however the letters are typed.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { REPO_ROOT, scanSource } from '../fixtures/sourceTree';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createTestSessionJwt, insertAuditEntry, insertClub, insertDiscipline, insertEvent, insertFreestyleRecord,
  insertGivenNameVariant, insertHistoricalPerson, insertLegacyClubCandidate, insertLegacyMember, insertMember,
  insertMemberTierGrant, insertPayment, insertResultEntry, insertResultsUpload, insertTag, insertTagStat,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4871');

const SEARCHER = 'accent-searcher';
const ADMIN = 'accent-admin';

type Search = (query: string) => string[];

let createApp: Awaited<ReturnType<typeof importApp>>;
let resetRateLimit: () => void;
let memberSearch: Search;
/** Each search as the page or form that offers it runs it, returning the names it lists, in order. */
let searches: Record<string, Search>;
/** Searches that list a member's payments or audit rows: found or not, never ranked. */
let memberFilters: Record<string, (query: string) => string>;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SEARCHER, slug: 'accent_searcher', display_name: 'Quiet Reader' });
  insertMember(db, { id: ADMIN, slug: 'accent_admin', display_name: 'Quiet Admin', is_admin: 1 });

  const spellings = [['plain', 'Zurich'], ['accented', 'Zürich']] as const;
  for (const [key, word] of spellings) {
    insertMember(db, { id: `accent-member-${key}`, slug: `accent_member_${key}`, display_name: `${word} Kicker`, real_name: `${word} Kicker` });
    insertMemberTierGrant(db, { member_id: `accent-member-${key}`, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
    insertPayment(db, { member_id: `accent-member-${key}`, status: 'succeeded' });
    insertAuditEntry(db, {
      actor_type: 'member', actor_member_id: `accent-member-${key}`, action_type: 'auth.login',
      entity_type: 'member', entity_id: `accent-member-${key}`,
    });
    // An honoree's record has a page of its own, so the member search lists it.
    insertHistoricalPerson(db, { person_id: `accent-person-${key}`, person_name: `${word} Veteran`, hof_member: 1 });
    insertLegacyMember(db, { legacy_member_id: `accent-legacy-${key}`, legacy_user_id: `old_${key}`, real_name: `${word} Oldtimer`, display_name: `${word} Oldtimer` });
    insertClub(db, {
      id: `accent-club-${key}`, name: `${word} Footbag Club`, city: 'Elsewhere', country: 'Switzerland',
      hashtag_tag_id: insertTag(db, { id: `accent-club-tag-${key}`, standard_type: 'club', tag_normalized: `#club_swiss_${key}` }),
    });
    insertLegacyClubCandidate(db, {
      id: `accent-old-club-${key}`, display_name: `${word} Old Club`, city: 'Elsewhere', country: 'Switzerland', classification: 'dormant',
    });
    // The plain spelling is the newer event, so newest first would list it first.
    const eventId = insertEvent(db, {
      id: `accent-event-${key}`, title: `${word} Jam`, status: 'completed',
      start_date: key === 'plain' ? '2019-06-01' : '2018-06-01', end_date: key === 'plain' ? '2019-06-02' : '2018-06-02',
      hashtag_tag_id: insertTag(db, { id: `accent-event-tag-${key}`, tag_normalized: `#event_jam_${key}` }),
    });
    const disciplineId = insertDiscipline(db, eventId, { name: 'Open Singles' });
    insertResultEntry(db, eventId, insertResultsUpload(db, eventId, ADMIN), disciplineId, { placement: 1 });
    insertFreestyleRecord(db, { display_name: `${word} Recordholder`, trick_name: 'Osis' });
  }
  // Found by its city alone, and by nothing in its hashtag.
  insertClub(db, {
    id: 'accent-club-city', name: 'Quiet Kickers', city: 'München', country: 'Germany',
    hashtag_tag_id: insertTag(db, { id: 'accent-club-tag-city', standard_type: 'club', tag_normalized: '#club_quiet_kickers' }),
  });
  insertEvent(db, {
    id: 'accent-event-japan', title: '東京フットバッグ Open', status: 'completed', start_date: '2017-06-01', end_date: '2017-06-02',
    hashtag_tag_id: insertTag(db, { id: 'accent-event-tag-japan', tag_normalized: '#event_2017_quiet_japan' }),
  });

  // People the member search must never return, under a name only a converted search reaches.
  for (const [slug, o] of [
    ['jose_shown', {}], ['jose_hidden', { searchable: 0 }], ['jose_departed', { is_deceased: 1 }],
    ['jose_deleted', { deleted_at: '2025-01-01T00:00:00.000Z' }], ['jose_unverified', { email_verified_at: null }],
  ] as Array<[string, Partial<Parameters<typeof insertMember>[1]>]>) {
    insertMember(db, { slug, display_name: `José ${slug}`, real_name: `José ${slug}`, ...o });
  }
  // A full page of converted matches sorting ahead of the one spelled as typed.
  for (let i = 0; i < 21; i++) {
    const n = String(i).padStart(2, '0');
    insertMember(db, { slug: `crowd_${n}`, display_name: `A${n} Gómez`, real_name: `A${n} Gómez` });
  }
  insertMember(db, { slug: 'crowd_typed', display_name: 'Zed Gomez', real_name: 'Zed Gomez' });
  // The same for historical records and old accounts, past the largest page either is listed on.
  for (let i = 0; i < 27; i++) {
    const n = String(i).padStart(2, '0');
    insertHistoricalPerson(db, { person_id: `crowd_person_${n}`, person_name: `A${n} Peña`, hof_member: 1 });
    insertLegacyMember(db, { legacy_member_id: `crowd_legacy_${n}`, real_name: `A${n} Peña`, display_name: `A${n} Peña` });
  }
  insertHistoricalPerson(db, { person_id: 'crowd_person_typed', person_name: 'Zed Pena', hof_member: 1 });
  insertLegacyMember(db, { legacy_member_id: 'crowd_legacy_typed', real_name: 'Zed Pena', display_name: 'Zed Pena' });
  // A member whose competition record is spelled without the accent, sorting after one who has none.
  insertMember(db, { slug: 'zoe_alone', display_name: 'Zoë Alone', real_name: 'Zoë Alone' });
  insertMember(db, {
    slug: 'zoe_recorded', display_name: 'Zoë Recorded', real_name: 'Zoë Recorded',
    historical_person_id: insertHistoricalPerson(db, { person_id: 'person_zoe_recorded', person_name: 'Zoe Recorded', hof_member: 1 }),
  });
  // A popular hashtag, which only an empty hashtag field is answered with.
  insertTagStat(db, {
    tag_id: insertTag(db, { id: 'accent-popular-tag', tag_normalized: '#quiet_popular' }), usage_count: 5, distinct_member_count: 2,
  });
  // The nickname form sorts first by name, in each group the member lookup lists.
  insertGivenNameVariant(db, { short_form_normalized: 'dave', long_form_normalized: 'david' });
  for (const [slug, name] of [['nickname_typed', 'Zed Dave'], ['nickname_form', 'Ada David']]) {
    insertMember(db, { slug, display_name: name, real_name: name });
    insertHistoricalPerson(db, { person_id: `person_${slug}`, person_name: name });
    insertLegacyMember(db, { legacy_member_id: `legacy_${slug}`, real_name: name, display_name: name });
  }
  db.close();

  createApp = await importApp();
  ({ resetRateLimitForTests: resetRateLimit } = await import('../../src/services/rateLimitService'));
  const { memberService } = await import('../../src/services/memberService');
  const { hashtagDiscoveryService } = await import('../../src/services/hashtagDiscoveryService');
  const { adminMemberService } = await import('../../src/services/adminMemberService');
  const { adminHistoricalRecordService } = await import('../../src/services/adminHistoricalRecordService');
  const { adminLegacyAccountService } = await import('../../src/services/adminLegacyAccountService');
  const { adminClubService } = await import('../../src/services/adminClubService');
  const { adminEventService } = await import('../../src/services/adminEventService');
  const { adminEventResultService } = await import('../../src/services/adminEventResultService');
  const { freestyleRecordCurationService } = await import('../../src/services/freestyleRecordCurationService');
  const { getOfficialRosterPage } = await import('../../src/services/officialRosterService');
  const { paymentReconciliationService } = await import('../../src/services/paymentReconciliationService');
  const { auditLogService } = await import('../../src/services/auditLogService');

  const names = (rows: ReadonlyArray<object>, field: string): string[] =>
    rows.map((r) => String((r as Record<string, unknown>)[field]));
  const combine = (q: string) =>
    adminClubService.getCombinePage({ first: 'club:accent-club-city', second: '', query: q }).content.results;

  memberSearch = (q) => names(memberService.searchMembers(q, { actorMemberId: SEARCHER, ip: '10.0.0.1' }).results, 'displayName');
  searches = {
    'member search': memberSearch,
    'historical records in the member search': (q) =>
      names(memberService.searchMembers(q, { actorMemberId: SEARCHER, ip: '10.0.0.1' }).results.filter((r) => r.isHistorical), 'displayName'),
    'member search on an administrator\'s event form': (q) => names(memberService.searchMembers(
      q, { actorMemberId: ADMIN, ip: '10.0.0.2' },
      { limit: 5, includeHistorical: false, fullLocation: true, includeUnlisted: true },
    ).results, 'displayName'),
    'event hashtag suggestions': (q) => names(hashtagDiscoveryService.suggestTags(q).filter((s) => s.kind === 'event'), 'name'),
    'club hashtag suggestions': (q) => names(hashtagDiscoveryService.suggestTags(q).filter((s) => s.kind === 'club'), 'name'),
    'administrator member lookup': (q) => names(adminMemberService.getMemberLookupPage(q).content.results, 'displayName'),
    'administrator member picker': (q) =>
      names(adminMemberService.lookupMembersForPicker(q, { limit: 5, accept: () => true }).results, 'displayName'),
    'historical records in the member lookup': (q) =>
      names(adminMemberService.getMemberLookupPage(q).content.historicalRecords.results, 'name'),
    'historical record picker': (q) => names(adminHistoricalRecordService.lookupRecordsForPicker(q, 5).results, 'displayName'),
    'old accounts in the member lookup': (q) =>
      names(adminMemberService.getMemberLookupPage(q).content.legacyAccounts.results, 'name'),
    'old account picker': (q) => names(adminLegacyAccountService.lookupAccountsForPicker(q, 5).results, 'displayName'),
    'administrator club lookup': (q) => names(adminClubService.getClubLookupPage(q).content.results, 'name'),
    'listed clubs to combine': (q) => names(combine(q).filter((r) => !r.isOldRecord), 'name'),
    'old club records to combine': (q) => names(combine(q).filter((r) => r.isOldRecord), 'name'),
    'administrator event lookup': (q) => names(adminEventService.getEventLookupPage(q).content.results, 'title'),
    'event results finder': (q) => names(adminEventResultService.getResultsFinderPage(q).content.results, 'title'),
    'official roster': (q) => names(getOfficialRosterPage({ q }).content.members, 'displayName'),
    'freestyle record holders': (q) => names(freestyleRecordCurationService.getRecordBrowsePage({ query: q }).content.rows, 'holderName'),
  };
  // One page names a member by id and the other by profile address, which differ only in the dash.
  const listing = (content: object): string => JSON.stringify(content).replace(/_/g, '-');
  memberFilters = {
    payments: (q) => listing(paymentReconciliationService.getAdminPaymentsPage({ memberId: q }).content),
    'audit log': (q) => listing(auditLogService.getAuditLogPage({ memberId: q }).content),
  };
});

beforeEach(() => resetRateLimit());
afterAll(() => cleanupTestDb(dbPath));

/** Runs one check against every search and names each one that fails it. */
function failing(check: (search: Search) => boolean): string[] {
  return Object.entries(searches).filter(([, search]) => {
    resetRateLimit();
    return !check(search);
  }).map(([name]) => name);
}

/**
 * Every place in the source that compares a name with what someone typed using
 * name_match or nameMatchRank, and the searches or filters above that ask it the
 * questions below. A new one is added here together with its row above.
 */
const NAME_COMPARISONS: Record<string, string[]> = {
  'account.findMemberIdsForAdminSearch': ['administrator member lookup', 'administrator member picker', 'payments', 'audit log'],
  'account.searchMembers': ['member search'],
  'account.searchMembersForAdministrator': ['member search on an administrator\'s event form'],
  'clubs.findClubIdsForAdminSearch': ['administrator club lookup', 'listed clubs to combine'],
  'deceasedMarking.searchHistoricalPersons': ['historical records in the member lookup', 'historical record picker'],
  'eventResultCorrection.searchEvents': ['event results finder'],
  'eventWrites.searchForAdmin': ['administrator event lookup'],
  'legacyClubCandidates.searchOpenRecords': ['old club records to combine'],
  'legacyMembers.searchAllForAdmin': ['old accounts in the member lookup'],
  'legacyMembers.searchUnclaimedForAdmin': ['old account picker'],
  'publicPlayers.searchByName': ['historical records in the member search'],
  'tagStats.matchStandardTagsByWord': ['event hashtag suggestions', 'club hashtag suggestions'],
  'src/services/freestyleRecordCurationService.ts': ['freestyle record holders'],
  'src/services/officialRosterService.ts': ['official roster'],
};

/** The statements in the source that use name_match and the services that use
 *  nameMatchRank. A comparison written any other way is not found here. */
function comparisonsInSource(): string[] {
  const found = new Set(scanSource('nameMatchRank(', { roots: ['src'], exts: ['.ts'], exclude: ['src/lib/nameSearch.ts'] })
    .filter((file) => file !== 'src/db/db.ts'));
  let group = '';
  let statement = '';
  for (const line of readFileSync(path.join(REPO_ROOT, 'src/db/db.ts'), 'utf8').split('\n')) {
    group = /^export const (\w+) = \{/.exec(line)?.[1] ?? group;
    statement = /^\s+get (\w+)\(\)/.exec(line)?.[1] ?? statement;
    if (/\bname_match\(/.test(line) && !line.trimStart().startsWith('//')) found.add(`${group}.${statement}`);
  }
  return [...found].sort();
}

/** The two spellings in the order listed; a search lists people and records under both. */
function spellingsListed(rows: string[]): string[] {
  return rows.map((r) => (/^(Zürich|Zurich)\b/.exec(r)?.[1] ?? r).normalize('NFC'));
}

describe('every search by name', () => {
  // Defect caught: a new search by name is added and nobody asks it about accents.
  it('is one of the searches asked here', () => {
    expect(comparisonsInSource()).toEqual(Object.keys(NAME_COMPARISONS).sort());
    const asked = [...Object.keys(searches), ...Object.keys(memberFilters)].sort();
    expect([...new Set(Object.values(NAME_COMPARISONS).flat())].sort()).toEqual(asked);
  });

  // Defect caught: one of the site's searches still says nobody matches when the accent
  // is left out, typed as a separate character, or spelled the German way.
  it('finds both spellings, however the name is typed', () => {
    const both = (rows: string[]) => {
      const listed = new Set(spellingsListed(rows));
      return listed.size === 2 && listed.has('Zürich') && listed.has('Zurich');
    };
    for (const typed of ['zurich', 'ZURICH', 'zürich', 'ZÜRICH', 'Zu\u0308rich']) {
      expect(failing((search) => both(search(typed))), `typed "${typed}"`).toEqual([]);
    }
    expect(failing((search) => {
      const listed = new Set(spellingsListed(search('zuerich')));
      return listed.size === 1 && listed.has('Zürich');
    }), 'typed "zuerich"').toEqual([]);
  });

  // Defect caught: a person who spells a name exactly has to look for it below others.
  it('lists the spelling that was typed first', () => {
    const typedFirst = (typed: string, other: string) => (search: Search) => {
      const listed = spellingsListed(search(typed));
      return listed.length > 1 && listed.lastIndexOf(typed) < listed.indexOf(other) && listed[0] === typed;
    };
    expect(failing(typedFirst('Zürich', 'Zurich'))).toEqual([]);
    expect(failing(typedFirst('Zurich', 'Zürich'))).toEqual([]);
  });

  // Defect caught: a record spelled exactly as typed is cut off by a full page of records
  // whose names only resemble it, before the page puts its rows in order.
  it('keeps the record spelled as typed on a full page', () => {
    for (const group of ['member search', 'historical records in the member lookup', 'old accounts in the member lookup']) {
      const listed = searches[group]('pena');
      expect(listed.length, group).toBeGreaterThan(1);
      // ordering-is-the-contract: the spelling typed leads.
      expect(listed[0], group).toBe('Zed Pena');
    }
  });

  // Defect caught: a search of punctuation alone lists everyone there is.
  it('lists nothing for a search that converts to nothing', () => {
    for (const typed of ["'''", '\u2019\u2019\u2019', '%%%', '___']) {
      expect(failing((search) => search(typed).length === 0), `typed "${typed}"`).toEqual([]);
    }
  });

  // Defect caught: one accented letter, pasted as a letter and an accent, passes a
  // two-letter minimum and lists every name that holds it.
  it('counts a pasted accent as part of its letter wherever a search has a minimum length', () => {
    // These three take a single letter by design, so they list it either way.
    expect(failing((search) => search('u\u0308').length === 0))
      .toEqual(['administrator event lookup', 'official roster', 'freestyle record holders']);
  });

  // Defect caught: an administrator filters payments or the audit log by a member's
  // name, leaves out the accent, and is told there is nothing.
  it('reaches a member through the payment and audit filters', () => {
    for (const [name, filter] of Object.entries(memberFilters)) {
      expect(filter('zuerich'), name).toContain('accent-member-accented');
      expect(filter('zuerich'), name).not.toContain('accent-member-plain');
      expect(filter('zurich kick'), name).toContain('accent-member-accented');
      expect(filter("'''"), name).not.toContain('accent-member-accented');
    }
  });

  // Defect caught: a club whose name says nothing of its town cannot be found by it.
  it('finds a club by its city in either spelling', () => {
    for (const typed of ['munchen', 'muenchen', 'MÜNCHEN']) {
      expect(searches['administrator club lookup'](typed), typed).toEqual(['Quiet Kickers']);
      expect(searches['club hashtag suggestions'](typed), typed).toEqual(['Quiet Kickers']);
    }
  });
});

describe('the member search', () => {
  // Defect caught: a looser comparison becomes a way to find someone who opted out, died
  // or left.
  it('still hides opted-out, deceased, deleted and unverified members', () => {
    for (const typed of ['jose', 'José', 'Jose\u0301']) {
      expect(memberSearch(typed), typed).toEqual(['José jose_shown']);
    }
  });

  // Defect caught: a member whose name is spelled exactly as typed is cut off by a full
  // page of people whose names only resemble it.
  it('keeps the spelling typed inside the cap', () => {
    const listed = memberSearch('gomez');
    expect(listed).toHaveLength(20);
    // ordering-is-the-contract: the spelling typed leads.
    expect(listed[0]).toBe('Zed Gomez');
  });

  // Defect caught: a member whose competition record is spelled exactly as typed is listed
  // below people whose names only resemble it, or is listed twice.
  it('lists a member once, by the better of their own name and their record\'s', () => {
    // ordering-is-the-contract: the member whose record holds the spelling typed leads.
    expect(memberSearch('zoe')).toEqual(['Zoë Recorded', 'Zoë Alone']);
  });

  // Defect caught: one accented letter, pasted as a letter and an accent, passes as two
  // letters and lists everybody whose name holds it.
  it('still refuses one letter, however it is typed', async () => {
    const { memberService } = await import('../../src/services/memberService');
    for (const typed of ['é', 'e\u0301', ' e\u0301 ']) {
      const outcome = memberService.searchMembers(typed, { actorMemberId: SEARCHER, ip: '10.0.0.1' });
      expect(outcome.tooShort, JSON.stringify(typed)).toBe(true);
      expect(outcome.results).toEqual([]);
    }
    // Two characters that shrink to one letter are searched as typed, never widened.
    expect(memberSearch("e'")).toEqual([]);
  });

  // Defect caught: the page a member uses does not carry the comparison the service has.
  it('finds the member on the page itself', async () => {
    const res = await request(createApp())
      .get(`/members/accent_searcher?q=${encodeURIComponent('zuerich')}`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: SEARCHER })}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/members/accent_member_accented"');
    expect(res.text).not.toContain('href="/members/accent_member_plain"');
  });
});

describe('the hashtag suggestions', () => {
  async function suggested(q: string): Promise<string[]> {
    const res = await request(createApp()).get(`/tags/suggest?q=${encodeURIComponent(q)}`);
    expect(res.status).toBe(200);
    return (res.body as Array<{ normalized: string }>).map((s) => s.normalized);
  }

  // Defect caught: a name typed in Japanese is answered with popular hashtags that have
  // nothing to do with it, or with matches on the Latin half of what was typed.
  it('matches a name in another script as typed, and offers nothing when none matches', async () => {
    expect(await suggested('東京フット')).toEqual(['#event_2017_quiet_japan']);
    expect(await suggested('#東京フット')).toEqual(['#event_2017_quiet_japan']);
    expect(await suggested('大阪フット')).toEqual([]);
    expect(await suggested('Сергей jam')).toEqual([]);
  });

  // Defect caught: a search of symbols is answered with the popular hashtags, as if
  // nothing had been typed.
  it('offers popular hashtags for an empty field, and nothing for symbols', async () => {
    expect(await suggested('#')).toEqual(['#quiet_popular']);
    expect(await suggested('!!!')).toEqual([]);
  });
});

describe('the administrator member lookup', () => {
  // Defect caught: a nickname match is listed as if it were the name typed.
  it('lists a name spelled as typed ahead of its nickname form', () => {
    for (const group of [
      'administrator member lookup', 'historical records in the member lookup', 'old accounts in the member lookup',
    ]) {
      // ordering-is-the-contract: the name holding what was typed leads.
      expect(searches[group]('dave'), group).toEqual(['Zed Dave', 'Ada David']);
    }
  });
});
