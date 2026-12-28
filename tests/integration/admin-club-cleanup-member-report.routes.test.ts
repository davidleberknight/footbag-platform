/**
 * Members' reports that a club is no longer active, as the admin club cleanup
 * queue shows them.
 *
 * A report reaches an administrator only when the club's own record leaves
 * room for doubt: a sign of life from anyone else after the report clears it,
 * one within the last year holds it, and otherwise a reporter tied to the club
 * (current or former member, or in the old club records) is heard, while a
 * reporter with no tie is heard only once the club lists no current members.
 * The row names every reporter with their tie, the onboarding "not active"
 * answers beside them, and the co-leaders, and offers a one-click Dismiss that
 * closes the reports. Reports never feed the rules that make clubs inactive in
 * bulk.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { isoDaysFromNow } from '../fixtures/clock';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertClub,
  insertClubLeader,
  insertMemberClubAffiliation,
  insertClubMemberReport,
  insertClubViabilitySignal,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4794');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const ADMIN = 'cmq-admin';
const OLD = isoDaysFromNow(-900);

const CLUB = {
  linked:   'club-test-cmq-linked',
  heldOut:  'club-test-cmq-unlinked-members',
  empty:    'club-test-cmq-empty',
  legacy:   'club-test-cmq-legacy',
  former:   'club-test-cmq-former',
  recent:   'club-test-cmq-recent',
  cleared:  'club-test-cmq-cleared',
};

const NAMES = {
  leader: 'Ottoline Brackenridge',
  linkedReporter: 'Peregrine Ashdown',
  outsider: 'Ignatius Fernsby',
  outsider2: 'Wilhelmina Corrow',
  legacyReporter: 'Barnaby Thistlewood',
  formerReporter: 'Clementine Harrowgate',
  onboardingVoter: 'Desmond Ravelstoke',
};

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`;
}

function member(id: string, name?: string, extra: Record<string, unknown> = {}): string {
  return insertMember(db, { id, slug: id.replace(/-/g, '_'), display_name: name ?? id, ...extra });
}

function club(id: string): string {
  return insertClub(db, { id, name: `Club ${id}` });
}

/** A current member who joined long ago: no recent sign of life. */
function oldMember(clubId: string, memberId: string): void {
  insertMemberClubAffiliation(db, memberId, clubId, { created_at: OLD });
}

type QueueItem = {
  clubId: string; predicate: string; detail: string; showQuietControls?: boolean;
  memberReports?: Array<{ displayName: string; sourceLabel: string; linkLabel: string | null; note: string | null }>;
};

async function reportItems(): Promise<QueueItem[]> {
  const { clubCleanupService } = await import('../../src/services/clubCleanupService');
  const page = clubCleanupService.getCleanupQueuePage();
  return page.content.itemGroups.flatMap((g) => g.items as QueueItem[]).filter((i) => i.predicate === 'member_report');
}

async function itemFor(clubId: string): Promise<QueueItem | undefined> {
  return (await reportItems()).find((i) => i.clubId === clubId);
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  member(ADMIN, 'Queue Admin', { is_admin: 1 });

  // Linked: the reporter is a long-standing current member; the club has an
  // old co-leader, and one member answered "not active" during onboarding.
  club(CLUB.linked);
  member('cmq-leader', NAMES.leader);
  oldMember(CLUB.linked, 'cmq-leader');
  insertClubLeader(db, { club_id: CLUB.linked, member_id: 'cmq-leader', created_at: OLD });
  member('cmq-linked-reporter', NAMES.linkedReporter);
  oldMember(CLUB.linked, 'cmq-linked-reporter');
  insertClubMemberReport(db, { club_id: CLUB.linked, member_id: 'cmq-linked-reporter', note_text: 'Folded last spring.' });
  member('cmq-onboarding-voter', NAMES.onboardingVoter);
  insertClubViabilitySignal(db, { club_id: CLUB.linked, member_id: 'cmq-onboarding-voter', activity_signal: 'not_active' });

  // An outsider reports two clubs: one still listing a member, one empty.
  member('cmq-outsider', NAMES.outsider);
  club(CLUB.heldOut);
  member('cmq-heldout-member');
  oldMember(CLUB.heldOut, 'cmq-heldout-member');
  insertClubMemberReport(db, { club_id: CLUB.heldOut, member_id: 'cmq-outsider' });
  club(CLUB.empty);
  insertClubMemberReport(db, { club_id: CLUB.empty, member_id: 'cmq-outsider' });

  // Legacy: the old footbag.org records place the reporter in the club, which
  // still lists another member.
  club(CLUB.legacy);
  member('cmq-legacy-member');
  oldMember(CLUB.legacy, 'cmq-legacy-member');
  member('cmq-legacy-reporter', NAMES.legacyReporter, { legacy_member_id: 'cmq-legacy-1' });
  const candidateId = insertLegacyClubCandidate(db, { mapped_club_id: CLUB.legacy, classification: 'pre_populate' });
  insertLegacyPersonClubAffiliation(db, { legacy_member_id: 'cmq-legacy-1', legacy_club_candidate_id: candidateId });
  insertClubMemberReport(db, { club_id: CLUB.legacy, member_id: 'cmq-legacy-reporter' });

  // Former: the reporter left the club long ago; it still lists another member.
  club(CLUB.former);
  member('cmq-former-member');
  oldMember(CLUB.former, 'cmq-former-member');
  member('cmq-former-reporter', NAMES.formerReporter);
  insertMemberClubAffiliation(db, 'cmq-former-reporter', CLUB.former, { is_current: 0, created_at: OLD });
  insertClubMemberReport(db, { club_id: CLUB.former, member_id: 'cmq-former-reporter' });

  // Recent: a linked reporter, but another member joined last month.
  club(CLUB.recent);
  member('cmq-recent-reporter');
  oldMember(CLUB.recent, 'cmq-recent-reporter');
  member('cmq-recent-joiner');
  insertMemberClubAffiliation(db, 'cmq-recent-joiner', CLUB.recent, { created_at: isoDaysFromNow(-30) });
  insertClubMemberReport(db, { club_id: CLUB.recent, member_id: 'cmq-recent-reporter' });

  // Cleared: a linked reporter filed long ago, and a member joined after the
  // report, itself more than a year ago.
  club(CLUB.cleared);
  member('cmq-cleared-reporter');
  oldMember(CLUB.cleared, 'cmq-cleared-reporter');
  insertClubMemberReport(db, { club_id: CLUB.cleared, member_id: 'cmq-cleared-reporter', reported_at: isoDaysFromNow(-800) });
  member('cmq-cleared-joiner');
  insertMemberClubAffiliation(db, 'cmq-cleared-joiner', CLUB.cleared, { created_at: isoDaysFromNow(-500) });

  member('cmq-outsider2', NAMES.outsider2);

  // Demoted: a linked report an admin answers by making the club inactive.
  club('club-test-cmq-demoted');
  member('cmq-demoted-reporter');
  oldMember('club-test-cmq-demoted', 'cmq-demoted-reporter');
  insertClubMemberReport(db, { club_id: 'club-test-cmq-demoted', member_id: 'cmq-demoted-reporter' });

  // Made inactive by its co-leader, outside the queue: no resolution row.
  insertClub(db, { id: 'club-test-cmq-inactive', name: 'Club inactive', status: 'inactive' });
  member('cmq-inactive-reporter');
  oldMember('club-test-cmq-inactive', 'cmq-inactive-reporter');
  insertClubMemberReport(db, { club_id: 'club-test-cmq-inactive', member_id: 'cmq-inactive-reporter' });

  // Erasure: a purged member and a deceased member, each with a note on a report.
  club('club-test-cmq-erasure');
  member('cmq-purged');
  insertClubMemberReport(db, { club_id: 'club-test-cmq-erasure', member_id: 'cmq-purged', note_text: 'Purge me.' });
  member('cmq-deceased', undefined, { is_deceased: 1 });
  insertClubMemberReport(db, { club_id: 'club-test-cmq-erasure', member_id: 'cmq-deceased', note_text: 'Scrub me.' });

  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('which reports reach an administrator', () => {
  it('surfaces a current member\'s report, naming them with their tie and note, the onboarding answer beside it, and the co-leaders', async () => {
    const item = await itemFor(CLUB.linked);
    // A member who knows their club folded must reach an admin.
    expect(item).toBeDefined();
    expect(item!.memberReports).toEqual([
      { displayName: NAMES.linkedReporter, sourceLabel: 'club page', linkLabel: 'current member', at: expect.any(String), note: 'Folded last spring.' },
      { displayName: NAMES.onboardingVoter, sourceLabel: 'onboarding', linkLabel: null, at: null, note: null },
    ]);
    // The admin judges whether it looks like a real club by who leads it.
    expect(item!.detail).toContain(NAMES.leader);
    // A club with a co-leader offers asking them.
    expect(item!.showQuietControls).toBe(true);
  });

  it('surfaces a report from someone the old club records place in the club, and from a former member', async () => {
    expect((await itemFor(CLUB.legacy))?.memberReports?.[0].linkLabel).toBe('in the old club records');
    expect((await itemFor(CLUB.former))?.memberReports?.[0].linkLabel).toBe('former member');
  });

  it('holds an outsider\'s report while the club lists members, and surfaces it once the club has none', async () => {
    // An outsider writing off a club its members have not given up on is held back.
    expect(await itemFor(CLUB.heldOut)).toBeUndefined();
    const empty = await itemFor(CLUB.empty);
    expect(empty?.memberReports?.[0].linkLabel).toBe('no link to this club');
    expect(empty?.showQuietControls).toBe(false);
  });

  it('holds a report on a club with a sign of life from someone else within the last year', async () => {
    expect(await itemFor(CLUB.recent)).toBeUndefined();
  });

  // Defect caught: a member coming back to the club does not answer a report
  // that it is dead; or the reporter's own return silences their own report.
  it("holds a report once someone else rejoins, but not for the reporter's own rejoin", async () => {
    const { clubService } = await import('../../src/services/clubService');
    for (const [key, rejoiner] of [['others', 'back'], ['own', 'reporter']] as const) {
      const clubId = club(`club-test-cmq-rejoin-${key}`);
      const leader = member(`cmq-rejoin-${key}-leader`);
      oldMember(clubId, leader);
      insertClubLeader(db, { club_id: clubId, member_id: leader, created_at: OLD });
      for (const who of ['back', 'reporter']) oldMember(clubId, member(`cmq-rejoin-${key}-${who}`));
      insertClubMemberReport(db, { club_id: clubId, member_id: `cmq-rejoin-${key}-reporter` });
      expect(await itemFor(clubId), `${key}: listed before anyone rejoins`).toBeDefined();
      const back = `cmq-rejoin-${key}-${rejoiner}`;
      expect(clubService.leaveClub(back, clubId, { confirmed: true }).branch).toBe('left');
      expect(clubService.joinClub(back, clubId).branch).toBe('joined_primary');
    }
    expect(await itemFor('club-test-cmq-rejoin-others')).toBeUndefined();
    expect(await itemFor('club-test-cmq-rejoin-own')).toBeDefined();
  });

  it('drops a report the club has answered with a sign of life after it, even once that sign is over a year old', async () => {
    expect(await itemFor(CLUB.cleared)).toBeUndefined();
  });
});

describe('reports stay out of the bulk rules', () => {
  it('neither counts a report as an onboarding answer nor lists an empty reported club for Apply the Rules', async () => {
    const { clubCleanupService } = await import('../../src/services/clubCleanupService');
    const demotions = clubCleanupService.getCleanupQueuePage().content.ruleDemotions.map((d) => d.clubId);
    // Were a report read as a "not active" answer, this empty club would be made inactive with no admin judging it.
    expect(demotions).not.toContain(CLUB.empty);
    const signals = db.prepare('SELECT COUNT(*) AS c FROM club_viability_signals WHERE club_id = ?').get(CLUB.empty) as { c: number };
    expect(signals.c).toBe(0);
  });
});

describe('a club an admin makes inactive', () => {
  it('leaves the queue, since an inactive club already says so on its page', async () => {
    expect(await itemFor('club-test-cmq-demoted')).toBeDefined();
    const res = await request(createApp()).post('/admin/club-cleanup/club-test-cmq-demoted/resolve')
      .set('Cookie', adminCookie()).type('form')
      .send({ predicate: 'member_report', action: 'demote_inactive', reasonText: '' });
    expect(res.status).toBe(303);
    // A report on a club already made inactive is settled; listing it again asks for a decision already taken.
    expect(await itemFor('club-test-cmq-demoted')).toBeUndefined();
  });

  it('never lists a report on a club its co-leader already made inactive', async () => {
    // No admin resolution exists here, so only the club's own status keeps a settled report off the queue.
    expect(await itemFor('club-test-cmq-inactive')).toBeUndefined();
  });
});

describe('erasure', () => {
  it('clears the words of a purged member\'s report and of a deceased member\'s, keeping the rows', async () => {
    const { memberService } = await import('../../src/services/memberService');
    expect((await memberService.purgeAccountPII('cmq-purged')).status).toBe('purged');
    expect((await memberService.scrubDeceasedMemberPII('cmq-deceased')).status).toBe('scrubbed');
    const rows = db.prepare(
      "SELECT member_id, note_text FROM club_member_reports WHERE club_id = 'club-test-cmq-erasure' ORDER BY member_id",
    ).all() as Array<{ member_id: string; note_text: string | null }>;
    // A member who asks to be forgotten, or who has died, must not leave their own words behind.
    expect(rows).toEqual([
      { member_id: 'cmq-deceased', note_text: null },
      { member_id: 'cmq-purged', note_text: null },
    ]);
  });
});

describe('the admin row and its Dismiss', () => {
  it('renders the reporter and a one-click Dismiss for the member-report row', async () => {
    const res = await request(createApp()).get('/admin/club-cleanup').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(NAMES.linkedReporter);
    expect(res.text).toMatch(new RegExp(
      `action="/admin/club-cleanup/${CLUB.linked}/resolve"[\\s\\S]{0,300}name="predicate" value="member_report"[\\s\\S]{0,200}name="action" value="dismiss"`,
    ));
  });

  it('closes the club\'s reports on Dismiss, and a report filed afterwards brings the club back', async () => {
    const app = createApp();
    const res = await request(app).post(`/admin/club-cleanup/${CLUB.empty}/resolve`)
      .set('Cookie', adminCookie()).type('form')
      .send({ predicate: 'member_report', action: 'dismiss', reasonText: '' });
    expect(res.status).toBe(303);
    const status = db.prepare('SELECT status FROM club_member_reports WHERE club_id = ?').get(CLUB.empty) as { status: string };
    // A report judged false must stop counting at once.
    expect(status.status).toBe('dismissed');
    expect(await itemFor(CLUB.empty)).toBeUndefined();
    // The dismissal leaves the club itself alone.
    const clubRow = db.prepare('SELECT status FROM clubs WHERE id = ?').get(CLUB.empty) as { status: string };
    expect(clubRow.status).toBe('active');

    insertClubMemberReport(db, { club_id: CLUB.empty, member_id: 'cmq-outsider2', reported_at: isoDaysFromNow(0.001) });
    // A new report, from anyone, is new evidence the dismissal did not weigh.
    expect((await itemFor(CLUB.empty))?.memberReports?.map((r) => r.displayName)).toEqual([NAMES.outsider2]);
  });
});
