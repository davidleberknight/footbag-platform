/**
 * Integration tests for the leader summary on /clubs/:country.
 *
 * Leader identities are member-visible: the summary renders to authenticated
 * viewers only, and anonymous responses carry no leader names (count chips
 * stay public). Each club entry renders up to LEADER_SUMMARY_CAP (=2) leader
 * names; remaining leaders collapse into a "+N more" overflow count.
 * Only members who co-lead the club here are named, never anyone from the old
 * records. No N+1: single bulk query.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import {
  insertTag,
  insertClub,
  insertClubLeader,
  insertHistoricalPerson,
  insertLegacyMember,
  insertClubBootstrapLeader,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertMember,
  insertMemberClubAffiliation,
  createTestSessionJwt,
  completeOnboarding,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3093');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

function authCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: 'country-test-user', role: 'member' })}`;
}

// Five clubs in USA exercising every cardinality:
//   ONE_LEADER     — 1 leader (no overflow)
//   TWO_LEADERS    — 2 leaders (cap, no overflow)
//   THREE_LEADERS  — 3 leaders (overflow=1)
//   FIVE_LEADERS   — 5 leaders (overflow=3)
//   ZERO_LEADERS   — 0 leaders (no summary block)
// Plus one club in CANADA used to verify cross-country isolation.
// Plus one club in USA whose only leaders are in the old records.

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // Authenticated viewer for the member-visible leader summary.
  insertMember(db, {
    id: 'country-test-user',
    slug: 'country_test_user',
    login_email: 'country-test-user@example.com',
    display_name: 'Country Test User',
  });
  completeOnboarding(db, 'country-test-user');

  const mkClub = (slug: string, name: string, country = 'USA'): string => {
    const tagId = insertTag(db, {
      standard_type: 'club',
      tag_normalized: `#${slug}`,
    });
    return insertClub(db, {
      id:      `club-${slug}`,
      hashtag_tag_id: tagId,
      name,
      city:    'Testopolis',
      country,
    });
  };

  const addLeader = (clubId: string, memberId: string, name: string) => {
    insertMember(db, {
      id: memberId, slug: memberId.replace(/-/g, '_'), display_name: name, login_email: `${memberId}@example.com`,
    });
    completeOnboarding(db, memberId);
    insertClubLeader(db, { club_id: clubId, member_id: memberId });
  };

  // A leader in the old records, who never signed on here.
  const addOldLeader = (
    clubId: string, legacyId: string, name: string, status: 'provisional' | 'claimed' | 'superseded' | 'rejected',
  ) => {
    insertLegacyMember(db, { legacy_member_id: legacyId, real_name: name });
    insertClubBootstrapLeader(db, { club_id: clubId, legacy_member_id: legacyId, role: 'leader', status });
  };

  // ONE_LEADER — Alice
  const oneId = mkClub('club_country_one', 'Country One Leader Club');
  addLeader(oneId, 'cl-one-1', 'Alice OneLeader');

  // TWO_LEADERS: filling the cap exactly.
  const twoId = mkClub('club_country_two', 'Country Two Leaders Club');
  addLeader(twoId, 'cl-two-1', 'Bob TwoLeader');
  addLeader(twoId, 'cl-two-2', 'Carol TwoCoLead');

  // THREE_LEADERS, added out of name order. Visible: Donovan, Eleanor; overflow: Frank.
  const threeId = mkClub('club_country_three', 'Country Three Leaders Club');
  addLeader(threeId, 'cl-three-3', 'Frank Threelead');
  addLeader(threeId, 'cl-three-2', 'Eleanor Threelead');
  addLeader(threeId, 'cl-three-1', 'Donovan Threelead');

  // FIVE_LEADERS. Visible: George, Hannah; overflow: the other three.
  const fiveId = mkClub('club_country_five', 'Country Five Leaders Club');
  addLeader(fiveId, 'cl-five-1', 'George Fivelead');
  addLeader(fiveId, 'cl-five-2', 'Hannah Fivelead');
  addLeader(fiveId, 'cl-five-3', 'Ivan Fivelead');
  addLeader(fiveId, 'cl-five-4', 'Judith Fivelead');
  addLeader(fiveId, 'cl-five-5', 'Kareem Fivelead');

  // ZERO_LEADERS — no leader rows attached.
  mkClub('club_country_zero', 'Country Zero Leaders Club');

  // OLD LEADERS ONLY: one row in each state the old records can leave.
  const oldId = mkClub('club_country_supp', 'Country Old Leaders Club');
  addOldLeader(oldId, 'lm-cl-supp-1', 'Lana Supersede', 'superseded');
  addOldLeader(oldId, 'lm-cl-supp-2', 'Mike Rejected', 'rejected');
  addOldLeader(oldId, 'lm-cl-supp-3', 'Nina Claimed', 'claimed');
  addOldLeader(oldId, 'lm-cl-supp-4', 'Quinn Provisional', 'provisional');

  // Cross-country isolation: a Canadian club with its own leader. Visiting
  // /clubs/usa MUST NOT show this leader; /clubs/canada MUST.
  const caId = mkClub('club_country_ca', 'Canadian Isolation Club', 'Canada');
  addLeader(caId, 'cl-ca-1', 'Olive CanadaLead');

  // Vitality fixtures. Helper: attach N names from the old site's club list (legacy_person_club_affiliations
  // with status='confirmed_current') to a club via a legacy_club_candidates row.
  // Each affiliation needs a historical_person_id (CHECK constraint: HP-id OR
  // legacy_member_id must be non-null).
  const attachMembers = (clubId: string, n: number, prefix: string): void => {
    const lccId = insertLegacyClubCandidate(db, {
      mapped_club_id: clubId,
      classification: 'pre_populate',
    });
    for (let i = 0; i < n; i++) {
      const lmId = `lm-mem-${prefix}-${i}`;
      const hpId = `hp-mem-${prefix}-${i}`;
      insertLegacyMember(db, { legacy_member_id: lmId, real_name: `Member ${i + 1}` });
      insertHistoricalPerson(db, {
        person_id:        hpId,
        person_name:      `Member ${i + 1}`,
        legacy_member_id: lmId,
        source_scope:     'CANONICAL',
      });
      insertLegacyPersonClubAffiliation(db, {
        legacy_club_candidate_id: lccId,
        historical_person_id:     hpId,
        resolution_status:        'confirmed_current',
        resolved_club_id:         clubId,
        display_name:             `Member ${i + 1}`,
      });
    }
  };

  // Members who joined the club here, the only people a member number counts.
  const joinMembers = (clubId: string, n: number, prefix: string): void => {
    for (let i = 0; i < n; i++) {
      const id = `joined-${prefix}-${i}`;
      insertMember(db, { id, slug: `joined_${prefix}_${i}`, login_email: `joined-${prefix}-${i}@example.com` });
      completeOnboarding(db, id);
      insertMemberClubAffiliation(db, id, clubId);
    }
  };

  // Active + leaders + members → leaders and members chips (no trailing status chip).
  // (TWO_LEADERS already has 2 leaders.) The 5 old names are never in the number.
  attachMembers(twoId, 5, 'two');
  joinMembers(twoId, 3, 'two');

  // Active + no leaders + members → the members chip alone.
  const memOnlyId = mkClub('club_country_members_only', 'Country Members-Only Club');
  attachMembers(memOnlyId, 4, 'memonly');
  joinMembers(memOnlyId, 1, 'memonly');

  // Active + no leaders + old names only → no chips.
  attachMembers(mkClub('club_country_old_names', 'Country Old Names Club'), 4, 'oldnames');

  // Inactive → "Historical club" appended even when leaders/members present.
  const histTagId = insertTag(db, { standard_type: 'club', tag_normalized: '#club_country_historical' });
  const histId = insertClub(db, {
    id:      'club-country-historical',
    hashtag_tag_id: histTagId,
    name:    'Country Historical Club',
    city:    'Yesteryear',
    country: 'USA',
    status:  'inactive',
  });
  addLeader(histId, 'cl-hist-1', 'Hattie History');
  attachMembers(histId, 3, 'hist');

  // Sparse → "No known leaders yet · Needs update" (no leaders, no members).
  // ZERO_LEADERS already qualifies; reuse for sparse assertion.

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ----------------------------------------------------------------------------

describe('GET /clubs/usa — leader summary on club cards', () => {
  it('renders the single leader for a 1-leader club', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Alice OneLeader');
    // No overflow when total ≤ cap.
    const cardSlice = sliceCard(res.text, 'club_country_one');
    expect(cardSlice).toContain('Alice OneLeader');
    expect(cardSlice).not.toMatch(/\+\d+ more/);
  });

  it('renders both names at exactly cap=2 with no overflow', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_two');
    expect(cardSlice).toContain('Bob TwoLeader');
    expect(cardSlice).toContain('Carol TwoCoLead');
    expect(cardSlice).not.toMatch(/\+\d+ more/);
  });

  it('caps at 2 names and shows "+1 more" for a 3-leader club', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_three');
    expect(cardSlice).toContain('Donovan Threelead');
    expect(cardSlice).toContain('Eleanor Threelead');
    expect(cardSlice).not.toContain('Frank Threelead');
    expect(cardSlice).toMatch(/\+1 more/);
  });

  it('caps at 2 names and shows "+3 more" for a 5-leader club', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_five');
    expect(cardSlice).toContain('George Fivelead');
    expect(cardSlice).toContain('Hannah Fivelead');
    expect(cardSlice).not.toContain('Ivan Fivelead');
    expect(cardSlice).not.toContain('Judith Fivelead');
    expect(cardSlice).not.toContain('Kareem Fivelead');
    expect(cardSlice).toMatch(/\+3 more/);
  });

  it('shows the names in alphabetical order', async () => {
    const res = await request(createApp()).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_three');
    expect(cardSlice.indexOf('Donovan Threelead')).toBeGreaterThan(0);
    expect(cardSlice.indexOf('Donovan Threelead')).toBeLessThan(cardSlice.indexOf('Eleanor Threelead'));
  });

  it('omits the Leaders summary block entirely when a club has zero leaders', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_zero');
    expect(cardSlice).not.toContain('class="club-leaders-summary"');
    expect(cardSlice).not.toContain('Leaders:');
  });

  it('names and counts nobody from the old records, whatever state their row is in', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_supp');
    for (const name of ['Lana Supersede', 'Mike Rejected', 'Nina Claimed', 'Quinn Provisional']) {
      expect(cardSlice).not.toContain(name);
    }
    expect(cardSlice).not.toContain('class="club-leaders-summary"');
    expect(cardSlice).not.toContain('club-meta-chip');
  });

  it('does not leak Canadian leaders onto the USA country page', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    expect(res.text).not.toContain('Olive CanadaLead');
  });

});

describe('GET /clubs/usa — vitality metadata row', () => {
  it('draws no empty meta row on a club with no chips', async () => {
    // Catches: an empty row left at the foot of a chipless club card, which
    // traps the line above it and leaves a gap inside the card's bottom edge.
    // The cases below show the row present where a club has chips.
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    expect(sliceCard(res.text, 'club_country_zero')).not.toContain('club-meta-row');
    expect(sliceCard(res.text, 'club_country_two')).toContain('club-meta-row');
  });

  it('active club with leaders + members → "leaders · members" without a status chip', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_two');
    expect(cardSlice).toContain('class="club-meta-row club-meta-row--known-leaders"');
    expect(cardSlice).toContain('2 leaders');
    expect(cardSlice).toContain('>3 registered members<');
    // Status chip suppressed when implicit in the count chips.
    expect(cardSlice).not.toContain('Known leaders');
    expect(cardSlice).not.toContain('Historical club');
    expect(cardSlice).not.toContain('Needs update');
  });

  it('active club with no leaders but members → the member count alone', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_members_only');
    expect(cardSlice).toContain('class="club-meta-row club-meta-row--member-activity"');
    expect(cardSlice).toContain('>1 registered member<');
    // What the platform knows, not what it has failed to learn. Saying no
    // leaders are known describes this platform's records rather than the club.
    expect(cardSlice).not.toContain('No known leaders yet');
    expect(cardSlice).not.toContain('Member activity');  // suppressed when implicit
    expect(cardSlice).not.toContain('Needs update');
  });

  it('inactive club is hidden from the public country directory', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    // Inactive clubs drop out of the directory (still reachable by direct link).
    expect(res.text).not.toContain('#club_country_historical');
  });

  it('a club the platform knows nothing about carries no chips at all', async () => {
    // A legacy row nobody has claimed has no leaders and no members recorded,
    // which is a fact about this platform rather than about the club. No chip is
    // the honest neutral reading; a label there was read as "this club's
    // information is stale", which is not what the absence of a record means.
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    const cardSlice = sliceCard(res.text, 'club_country_zero');
    expect(cardSlice).not.toContain('Needs update');
    expect(cardSlice).not.toContain('No known leaders yet');
    expect(cardSlice).not.toContain('club-meta-chip');
  });

  it('singular vs plural leader chip: "1 leader" vs "2 leaders"', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/usa').set('Cookie', authCookie());
    expect(sliceCard(res.text, 'club_country_one')).toContain('1 leader');
    expect(sliceCard(res.text, 'club_country_one')).not.toContain('1 leaders');
    expect(sliceCard(res.text, 'club_country_two')).toContain('2 leaders');
  });
});

describe('GET /clubs/usa — anonymous viewers see no leader names', () => {
  it('PRIVACY GATE: renders no leader summary and no leader names unauthenticated', async () => {
    const res = await page('/clubs/usa');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('class="club-leaders-summary"');
    expect(res.text).not.toContain('Leaders:');
    expect(res.text).not.toContain('Alice OneLeader');
    expect(res.text).not.toContain('Bob TwoLeader');
    expect(res.text).not.toContain('George Fivelead');
  });

  it('still renders the public vitality count chips unauthenticated', async () => {
    const res = await page('/clubs/usa');
    expect(sliceCard(res.text, 'club_country_two')).toContain('2 leaders');
    expect(sliceCard(res.text, 'club_country_two')).toContain('>3 registered members<');
    // Names from the old site's list alone give a visitor no number.
    expect(sliceCard(res.text, 'club_country_old_names')).not.toContain('club-meta-chip');
    // And the no-signal club stays chipless for an anonymous viewer too: the
    // chips say what the platform knows, which does not depend on who is asking.
    expect(sliceCard(res.text, 'club_country_zero')).not.toContain('club-meta-chip');
  });
});

describe('GET /clubs/canada — cross-country isolation', () => {
  it('renders the Canadian leader on the Canadian country page', async () => {
    const app = createApp();
    const res = await request(app).get('/clubs/canada').set('Cookie', authCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Olive CanadaLead');
    // And does NOT leak USA leaders.
    expect(res.text).not.toContain('Alice OneLeader');
    expect(res.text).not.toContain('George Fivelead');
  });
});

// ----------------------------------------------------------------------------
// Helper: extract the markup for a single club's card on the country page.
// Anchors on the standard-tag text written into the card's hashtag token
// ("#${slug}") to scope assertions to one club's slice of the page.
function sliceCard(html: string, slug: string): string {
  // Each club card is an <article> carrying data-club-id and containing the
  // hashtag token `<span class="hashtag">#${slug}</span>`. Find the start of
  // the card that contains this hashtag, then read until its </article>.
  const tag = `#${slug}`;
  const tagIdx = html.indexOf(`>${tag}<`);
  if (tagIdx === -1) {
    throw new Error(`Card for slug "${slug}" not found in response HTML`);
  }
  const cardStart = html.lastIndexOf('<article class="card" data-club-id=', tagIdx);
  const cardEnd   = html.indexOf('</article>', tagIdx);
  if (cardStart === -1 || cardEnd === -1) {
    throw new Error(`Could not isolate the card for slug "${slug}"`);
  }
  return html.slice(cardStart, cardEnd + '</article>'.length);
}
