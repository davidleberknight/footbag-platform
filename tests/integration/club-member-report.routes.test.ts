/**
 * A member reports, from a club's page, that the club is no longer active:
 * POST /clubs/:key/report and POST /clubs/:key/report/withdraw, and the report
 * control the club page renders.
 *
 * Reporting is open to a member with Tier 1 benefits who is not one of the
 * club's co-leaders, on an active club. A report never changes the club. Where
 * the club has shown a sign of life from someone else within the last year,
 * the member is asked to confirm before the report is kept. One report per
 * member per club, rate limited per member; a resubmission of the same report
 * is the first one again. The reporter's identity never reaches the public
 * page or the club's co-leaders.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { expectCsrfReject } from '../fixtures/expectCsrfReject';
import { isoDaysFromNow } from '../fixtures/clock';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberTierGrant,
  createTier0WithActivePlayer,
  insertTag,
  insertClub,
  insertClubLeader,
  insertClubMemberReport,
  insertEvent,
  insertMemberClubAffiliation,
  insertSystemConfig,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4793');

let createApp: Awaited<ReturnType<typeof importApp>>;

const REPORTER = 'cmr-reporter';
const REPORTER_RL = 'cmr-reporter-rl';
const TIER0 = 'cmr-tier0';
const TIER0_AP = 'cmr-tier0-ap';
const LEADER = 'cmr-leader';
const OTHER = 'cmr-other';
const REPORTER_NAME = 'Zephyrine Quillfeather';

// Clubs, by what the cases need of them.
const QUIET = { id: 'club-test-cmr-quiet', key: 'club_cmr_quiet' };       // old co-leader, nothing recent
const LIVELY = { id: 'club-test-cmr-lively', key: 'club_cmr_lively' };    // a member joined last month
const INACTIVE = { id: 'club-test-cmr-inactive', key: 'club_cmr_inactive' };
const RL = ['club_cmr_rl_a', 'club_cmr_rl_b', 'club_cmr_rl_c'];

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role: 'member' })}`;
}

interface ReportRow { member_id: string; status: string; note_text: string | null }

function reportsFor(clubId: string): ReportRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db.prepare(
    'SELECT member_id, status, note_text FROM club_member_reports WHERE club_id = ? ORDER BY member_id',
  ).all(clubId) as ReportRow[];
  db.close();
  return rows;
}

function seedClub(db: BetterSqlite3.Database, id: string, key: string, status: 'active' | 'inactive' = 'active'): string {
  const tagId = insertTag(db, { standard_type: 'club', tag_normalized: `#${key}` });
  return insertClub(db, { id, name: `Club ${key}`, hashtag_tag_id: tagId, status });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: REPORTER, slug: 'cmr_reporter', display_name: REPORTER_NAME });
  insertMember(db, { id: REPORTER_RL, slug: 'cmr_reporter_rl', display_name: 'Rate Reporter' });
  insertMember(db, { id: TIER0, slug: 'cmr_tier0' });
  createTier0WithActivePlayer(db, { id: TIER0_AP, slug: 'cmr_tier0_ap', expiresAt: isoDaysFromNow(300) });
  insertMember(db, { id: LEADER, slug: 'cmr_leader', display_name: 'Lead Person' });
  insertMember(db, { id: OTHER, slug: 'cmr_other' });
  for (const id of [REPORTER, REPORTER_RL, LEADER]) {
    insertMemberTierGrant(db, { member_id: id, new_tier_status: 'tier1' });
  }

  seedClub(db, QUIET.id, QUIET.key);
  insertMemberClubAffiliation(db, LEADER, QUIET.id, { created_at: isoDaysFromNow(-900) });
  insertClubLeader(db, { club_id: QUIET.id, member_id: LEADER, created_at: isoDaysFromNow(-900) });

  seedClub(db, LIVELY.id, LIVELY.key);
  insertMemberClubAffiliation(db, OTHER, LIVELY.id, { created_at: isoDaysFromNow(-30) });

  seedClub(db, INACTIVE.id, INACTIVE.key, 'inactive');
  RL.forEach((key, i) => seedClub(db, `club-test-cmr-rl-${i}`, key));

  // A low ceiling so the limit is reached in three requests. The key and the
  // window are the production ones.
  insertSystemConfig(db, { config_key: 'club_report_rate_limit_per_hour', value_json: '2' });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the report control on the club page', () => {
  it('is offered to a Tier 1 member, and to a Tier 0 member with an Active Player period, but not to a co-leader, a Tier 0 member or a visitor', async () => {
    const app = createApp();
    const form = 'id="club-report-form"';
    // A Tier 1 member who could tell the admins the club has folded is never given the means.
    expect((await request(app).get(`/clubs/${QUIET.key}`).set('Cookie', cookieFor(REPORTER))).text).toContain(form);
    // Active Player status carries Tier 1 benefits, so a current player is offered it too.
    expect((await request(app).get(`/clubs/${QUIET.key}`).set('Cookie', cookieFor(TIER0_AP))).text).toContain(form);
    // A co-leader reporting their own club would bypass Mark Inactive, which they hold.
    expect((await request(app).get(`/clubs/${QUIET.key}`).set('Cookie', cookieFor(LEADER))).text).not.toContain(form);
    // Reporting is a Tier 1 benefit.
    expect((await request(app).get(`/clubs/${QUIET.key}`).set('Cookie', cookieFor(TIER0))).text).not.toContain(form);
    expect((await request(app).get(`/clubs/${QUIET.key}`)).text).not.toContain(form);
  });

  it('is not offered on an inactive club, which already says it is inactive', async () => {
    const res = await request(createApp()).get(`/clubs/${INACTIVE.key}`).set('Cookie', cookieFor(REPORTER));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('id="club-report-form"');
  });
});

describe('a report already standing', () => {
  // Defect caught: a member whose tier has since lapsed can no longer see or take
  // back the report they made, while the site still acts on it.
  it('stays visible to its maker and can be withdrawn at any tier, but a co-leader sees neither control', async () => {
    const app = createApp();
    const db = new BetterSqlite3(dbPath);
    const club = seedClub(db, 'club-test-cmr-lapsed', 'club_cmr_lapsed');
    insertClubMemberReport(db, { club_id: club, member_id: TIER0, reported_at: '2026-01-15T10:00:00.000Z' });
    insertMemberClubAffiliation(db, LEADER, club);
    insertClubLeader(db, { club_id: club, member_id: LEADER });
    insertClubMemberReport(db, { club_id: club, member_id: LEADER });
    db.close();
    const page = async (who: string): Promise<string> =>
      (await request(app).get('/clubs/club_cmr_lapsed').set('Cookie', cookieFor(who))).text;

    const lapsed = await page(TIER0);
    expect(lapsed).toContain('id="club-report-withdraw-form"');
    expect(lapsed).toContain('15 Jan 2026');
    expect(lapsed).not.toContain('id="club-report-form"');
    const leader = await page(LEADER);
    expect(leader).not.toContain('id="club-report-withdraw-form"');
    expect(leader).not.toContain('id="club-report-form"');

    const withdrawn = await request(app).post('/clubs/club_cmr_lapsed/report/withdraw').set('Cookie', cookieFor(TIER0));
    expect(withdrawn.status).toBe(303);
    expect(reportsFor(club).find((r) => r.member_id === TIER0)?.status).toBe('withdrawn');
    // Filing is still a Tier 1 benefit, so nothing takes the withdrawn report's place.
    const after = await page(TIER0);
    expect(after).not.toContain('id="club-report-withdraw-form"');
    expect(after).not.toContain('id="club-report-form"');
  });
});

describe('POST /clubs/:key/report', () => {
  // Defect caught: a long-gone event loaded from the old site reads as recent
  // activity, so the member is told a dead club was lately alive. The same event
  // posted here is a sign that somebody was.
  it('is not held up by an old event carried over from the previous site', async () => {
    const app = createApp();
    const db = new BetterSqlite3(dbPath);
    const old = { start_date: '2004-06-01', end_date: '2004-06-02', status: 'completed' as const };
    const carried = seedClub(db, 'club-test-cmr-carried', 'club_cmr_carried');
    const posted = seedClub(db, 'club-test-cmr-posted', 'club_cmr_posted');
    const recent = seedClub(db, 'club-test-cmr-recent', 'club_cmr_recent');
    insertEvent(db, { ...old, host_club_id: carried, created_by: 'seed_loader' });
    insertEvent(db, { ...old, host_club_id: posted });
    const lately = isoDaysFromNow(-20).slice(0, 10);
    insertEvent(db, {
      start_date: lately, end_date: lately, status: 'completed', host_club_id: recent, created_by: 'seed_loader',
    });
    const reporter = insertMember(db, { id: 'cmr-carried-reporter', slug: 'cmr_carried_reporter' });
    insertMemberTierGrant(db, { member_id: reporter, new_tier_status: 'tier1' });
    db.close();
    const report = (key: string) => request(app).post(`/clubs/${key}/report`)
      .set('Cookie', cookieFor(reporter)).type('form').send({});

    expect((await report('club_cmr_carried')).status).toBe(303);
    expect(reportsFor(carried)).toEqual([{ member_id: reporter, status: 'standing', note_text: null }]);
    expect((await report('club_cmr_posted')).status).toBe(200);
    expect(reportsFor(posted)).toEqual([]);
    // Its own start date still counts, once it has passed.
    expect((await report('club_cmr_recent')).status).toBe(200);
    expect(reportsFor(recent)).toEqual([]);
  });

  it('files a report with its note on a club with no recent activity, and the page then offers Withdraw in place of the form', async () => {
    const app = createApp();
    const res = await request(app).post(`/clubs/${QUIET.key}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form').send({ note: 'Nobody has met since 2019.' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/clubs/${QUIET.key}`);
    // The report must be kept, with the member's own words, standing.
    expect(reportsFor(QUIET.id)).toEqual([{ member_id: REPORTER, status: 'standing', note_text: 'Nobody has met since 2019.' }]);

    const page = await request(app).get(`/clubs/${QUIET.key}`).set('Cookie', cookieFor(REPORTER));
    // A member with a report standing is offered the way to take it back, not a second report.
    expect(page.text).toContain('id="club-report-withdraw-form"');
    expect(page.text).not.toContain('id="club-report-form"');
  });

  it('answers a resubmission of the same report as the first, with no second row', async () => {
    const res = await request(createApp()).post(`/clubs/${QUIET.key}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form').send({ note: 'Nobody has met since 2019.' });
    expect(res.status).toBe(303);
    expect(reportsFor(QUIET.id)).toHaveLength(1);
  });

  it('keeps the reporter off the public page and out of what the co-leader sees', async () => {
    const app = createApp();
    // A member who reports a club must not be exposed to the people they reported.
    expect((await request(app).get(`/clubs/${QUIET.key}`).set('Cookie', cookieFor(LEADER))).text).not.toContain(REPORTER_NAME);
    expect((await request(app).get(`/clubs/${QUIET.key}`)).text).not.toContain(REPORTER_NAME);
  });

  it('asks for confirmation on a club with recent activity, keeps nothing until confirmed, and carries the note through', async () => {
    const app = createApp();
    const first = await request(app).post(`/clubs/${LIVELY.key}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form').send({ note: 'Gone quiet.' });
    expect(first.status).toBe(200);
    // The confirm page posts back to the same handler with the confirmation and the note.
    expect(first.text).toContain(`action="/clubs/${LIVELY.key}/report"`);
    expect(first.text).toContain('name="confirmed" value="1"');
    expect(first.text).toContain('name="note" value="Gone quiet."');
    // An unconfirmed report on a lively club must not be kept.
    expect(reportsFor(LIVELY.id)).toEqual([]);

    const confirmed = await request(app).post(`/clubs/${LIVELY.key}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form').send({ note: 'Gone quiet.', confirmed: '1' });
    expect(confirmed.status).toBe(303);
    expect(reportsFor(LIVELY.id)).toEqual([{ member_id: REPORTER, status: 'standing', note_text: 'Gone quiet.' }]);
  });

  it('refuses a co-leader, a Tier 0 member and a visitor, keeping nothing', async () => {
    const app = createApp();
    // A co-leader's stale form files nothing and returns them to the club page.
    const coLeader = await request(app).post(`/clubs/${QUIET.key}/report`)
      .set('Cookie', cookieFor(LEADER)).type('form').send({ confirmed: '1' });
    expect(coLeader.status).toBe(303);
    expect(coLeader.headers.location).toBe(`/clubs/${QUIET.key}`);
    const tier0 = await request(app).post(`/clubs/${QUIET.key}/report`)
      .set('Cookie', cookieFor(TIER0)).type('form').send({ confirmed: '1' });
    expect(tier0.status).not.toBe(303);
    const visitor = await request(app).post(`/clubs/${QUIET.key}/report`).type('form').send({ confirmed: '1' });
    expect(visitor.status).not.toBe(200);
    // Only the Tier 1 reporter's earlier report is on file.
    expect(reportsFor(QUIET.id).map((r) => r.member_id)).toEqual([REPORTER]);
  });

  it('lets a Tier 0 member with an Active Player period report', async () => {
    const res = await request(createApp()).post(`/clubs/${QUIET.key}/report`)
      .set('Cookie', cookieFor(TIER0_AP)).type('form').send({});
    expect(res.status).toBe(303);
    expect(reportsFor(QUIET.id).map((r) => r.member_id)).toContain(TIER0_AP);
  });

  it('refuses a report on an inactive club as not found', async () => {
    const res = await request(createApp()).post(`/clubs/${INACTIVE.key}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form').send({ confirmed: '1' });
    expect(res.status).toBe(404);
    expect(reportsFor(INACTIVE.id)).toEqual([]);
  });

  it('accepts a 500-character note and refuses a 501-character one, keeping nothing', async () => {
    const app = createApp();
    const tooLong = await request(app).post(`/clubs/${RL[0]}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form').send({ note: 'x'.repeat(501), confirmed: '1' });
    expect(tooLong.status).toBe(303);
    expect(reportsFor('club-test-cmr-rl-0')).toEqual([]);
    const atLimit = await request(app).post(`/clubs/${RL[0]}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form').send({ note: 'x'.repeat(500), confirmed: '1' });
    expect(atLimit.status).toBe(303);
    expect(reportsFor('club-test-cmr-rl-0')).toHaveLength(1);
  });

  it('ignores fields the form does not carry, so a member cannot file as someone else or file a dismissed report', async () => {
    const res = await request(createApp()).post(`/clubs/${RL[1]}/report`)
      .set('Cookie', cookieFor(REPORTER)).type('form')
      .send({ confirmed: '1', member_id: OTHER, status: 'dismissed', club_id: QUIET.id });
    expect(res.status).toBe(303);
    expect(reportsFor('club-test-cmr-rl-1')).toEqual([{ member_id: REPORTER, status: 'standing', note_text: null }]);
  });

  it('limits reports per member per hour with a 429 and Retry-After, and a repeat of a filed report spends no slot', async () => {
    const app = createApp();
    const post = (key: string) => request(app).post(`/clubs/${key}/report`)
      .set('Cookie', cookieFor(REPORTER_RL)).type('form').send({ confirmed: '1' });
    expect((await post(RL[0])).status).toBe(303);
    // The same report again is the first one, so it must not use up the member's allowance.
    expect((await post(RL[0])).status).toBe(303);
    expect((await post(RL[1])).status).toBe(303);
    const over = await post(RL[2]);
    expect(over.status).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
    expect(reportsFor('club-test-cmr-rl-2')).toEqual([]);
  });

  it('refuses a cross-site post', async () => {
    await expectCsrfReject(createApp(), 'post', `/clubs/${RL[2]}/report`, {
      body: { confirmed: '1' }, cookie: cookieFor(REPORTER),
    });
    expect(reportsFor('club-test-cmr-rl-2')).toEqual([]);
  });
});

describe('POST /clubs/:key/report/withdraw', () => {
  it('withdraws the standing report, answers a repeat the same way, and the form is offered again', async () => {
    const app = createApp();
    const first = await request(app).post(`/clubs/${QUIET.key}/report/withdraw`).set('Cookie', cookieFor(REPORTER));
    expect(first.status).toBe(303);
    expect(reportsFor(QUIET.id).find((r) => r.member_id === REPORTER)?.status).toBe('withdrawn');
    const again = await request(app).post(`/clubs/${QUIET.key}/report/withdraw`).set('Cookie', cookieFor(REPORTER));
    expect(again.status).toBe(303);
    expect(reportsFor(QUIET.id).find((r) => r.member_id === REPORTER)?.status).toBe('withdrawn');
    // A member who withdrew can report again if the club does fold.
    expect((await request(app).get(`/clubs/${QUIET.key}`).set('Cookie', cookieFor(REPORTER))).text).toContain('id="club-report-form"');
  });
});
