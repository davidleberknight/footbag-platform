/**
 * Admin "contact members" action on a leaderless club: emails the club's
 * current members the volunteer-to-co-lead invitation and audit-logs the send.
 * It does not resolve the queue item (the club stays leaderless until a member
 * steps up).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertClub, insertClubLeader, insertMemberClubAffiliation, createTestSessionJwt,
} from '../fixtures/factories';
import { flashCookieOf } from '../fixtures/flashCookie';

const { dbPath } = setTestEnv('3202');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const ADMIN_ID = 'ccm-admin';
const CLUB_ID = 'ccm-club';

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'ccm_admin', login_email: 'ccm-admin@example.com', is_admin: 1 });
  insertClub(db, { id: CLUB_ID, name: 'Leaderless Active Club' });
  // Two current members with contact emails; one without (skipped).
  for (const i of [1, 2]) {
    insertMember(db, { id: `ccm-mem-${i}`, slug: `ccm_mem_${i}`, login_email: `ccm-mem-${i}@example.com` });
    insertMemberClubAffiliation(db, `ccm-mem-${i}`, CLUB_ID);
  }
  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

const adminCookie = () => `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;

/** Press Contact Members and open the page it redirects to, as a browser does. */
async function noticeAfterContact(clubId: string): Promise<string> {
  const res = await request(createApp())
    .post(`/admin/club-cleanup/${clubId}/contact-members`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({});
  expect(res.status).toBe(303);
  const shown = await request(createApp())
    .get(res.headers.location)
    .set('Cookie', [adminCookie(), flashCookieOf(res)].filter(Boolean).join('; '));
  expect(shown.status).toBe(200);
  return shown.text;
}

const contactRows = (clubId: string): number => (db.prepare(
  `SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'admin.club_cleanup.contact_members' AND entity_id = ?`,
).get(clubId) as { n: number }).n;

describe('POST /admin/club-cleanup/:clubId/contact-members', () => {
  it('emails the club\'s current members and audit-logs the send; the club stays leaderless', async () => {
    const res = await request(createApp())
      .post(`/admin/club-cleanup/${CLUB_ID}/contact-members`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(303);

    const emails = db.prepare(
      `SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id IN ('ccm-mem-1','ccm-mem-2')`,
    ).get() as { n: number };
    expect(emails.n).toBe(2);

    const audit = db.prepare(
      `SELECT metadata_json FROM audit_entries WHERE action_type = 'admin.club_cleanup.contact_members' AND entity_id = ?`,
    ).get(CLUB_ID) as { metadata_json: string };
    expect(JSON.parse(audit.metadata_json).recipient_count).toBe(2);

    // No leadership row was written; the club is still leaderless.
    const leaders = db.prepare('SELECT COUNT(*) AS n FROM club_leaders WHERE club_id = ?').get(CLUB_ID) as { n: number };
    expect(leaders.n).toBe(0);
  });

  // Defect caught: a double click on the contact button mails every member of
  // the club twice and records two contacts.
  it('the same administrator pressing again within the repeat window sends nothing and records nothing more', async () => {
    const dupClubId = insertClub(db, { id: 'ccm-club-dup', name: 'Leaderless Dup Club' });
    for (const i of [1, 2]) {
      insertMember(db, { id: `ccm-dup-mem-${i}`, slug: `ccm_dup_mem_${i}`, login_email: `ccm-dup-mem-${i}@example.com` });
      insertMemberClubAffiliation(db, `ccm-dup-mem-${i}`, dupClubId);
    }

    for (let i = 0; i < 2; i++) {
      const res = await request(createApp())
        .post(`/admin/club-cleanup/${dupClubId}/contact-members`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({});
      expect(res.status).toBe(303);
    }

    const emails = db.prepare(
      `SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id IN ('ccm-dup-mem-1','ccm-dup-mem-2')`,
    ).get() as { n: number };
    expect(emails.n).toBe(2);
    const contacts = db.prepare(
      `SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'admin.club_cleanup.contact_members' AND entity_id = ?`,
    ).get(dupClubId) as { n: number };
    expect(contacts.n).toBe(1);
  });

  // Defect caught: the invitation is keyed on the club and member alone, so an
  // administrator who deliberately contacts the club again later reaches
  // nobody.
  it('a later deliberate contact reaches the members again', async () => {
    const clubId = insertClub(db, { id: 'ccm-club-later', name: 'Leaderless Later Club' });
    insertMember(db, { id: 'ccm-later-mem', slug: 'ccm_later_mem', login_email: 'ccm-later-mem@example.com' });
    insertMemberClubAffiliation(db, 'ccm-later-mem', clubId);
    const contact = () => request(createApp())
      .post(`/admin/club-cleanup/${clubId}/contact-members`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2031-03-01T10:00:00.000Z'));
      expect((await contact()).status).toBe(303);
      vi.setSystemTime(new Date('2031-03-08T10:00:00.000Z'));
      expect((await contact()).status).toBe(303);
    } finally {
      vi.useRealTimers();
    }

    const emails = db.prepare(
      "SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id = 'ccm-later-mem'",
    ).get() as { n: number };
    expect(emails.n).toBe(2);
    const contacts = db.prepare(
      `SELECT metadata_json FROM audit_entries WHERE action_type = 'admin.club_cleanup.contact_members' AND entity_id = ?`,
    ).all(clubId) as Array<{ metadata_json: string }>;
    expect(contacts.map((c) => JSON.parse(c.metadata_json).recipient_count)).toEqual([1, 1]);
  });

  // A send to a mailbox that has already bounced or complained is suppressed
  // before it leaves the platform. Counting it would put contacts in the audit
  // trail that never happened, and undeliverable mailboxes are routine.
  it('counts only members the invitation actually reached', async () => {
    const clubId = insertClub(db, { id: 'ccm-club-suppressed', name: 'Leaderless Suppressed Club' });
    insertMember(db, {
      id: 'ccm-ok-mem', slug: 'ccm_ok_mem', login_email: 'ccm-ok-mem@example.com',
    });
    insertMember(db, {
      id: 'ccm-bounced-mem', slug: 'ccm_bounced_mem', login_email: 'ccm-bounced-mem@example.com',
      email_status: 'bounced',
    });
    insertMemberClubAffiliation(db, 'ccm-ok-mem', clubId);
    insertMemberClubAffiliation(db, 'ccm-bounced-mem', clubId);

    const res = await request(createApp())
      .post(`/admin/club-cleanup/${clubId}/contact-members`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(303);

    // The reachable member is queued; the bounced mailbox is not.
    const queued = db.prepare(
      'SELECT recipient_member_id FROM outbox_emails WHERE recipient_member_id IN (?, ?)',
    ).all('ccm-ok-mem', 'ccm-bounced-mem') as Array<{ recipient_member_id: string }>;
    expect(queued.map((r) => r.recipient_member_id)).toEqual(['ccm-ok-mem']);

    const audit = db.prepare(
      `SELECT metadata_json FROM audit_entries
        WHERE action_type = 'admin.club_cleanup.contact_members' AND entity_id = ?`,
    ).get(clubId) as { metadata_json: string };
    expect(JSON.parse(audit.metadata_json).recipient_count).toBe(1);
  });

  // An unreachable member must cost that member only, never the rest of the
  // club behind them in the order.
  it('keeps contacting the rest of the club past an unreachable member', async () => {
    const clubId = insertClub(db, { id: 'ccm-club-partial', name: 'Leaderless Partial Club' });
    // Ordered by display name, so the failing member is reached first and the
    // other two only get their invitation if the loop carries on past it.
    insertMember(db, {
      id: 'ccm-fail-mem', slug: 'ccm_fail_mem', display_name: 'Aaron Fails',
      login_email: 'ccm-fail-mem@example.com', email_status: 'complained',
    });
    insertMember(db, {
      id: 'ccm-after-1', slug: 'ccm_after_1', display_name: 'Mia After',
      login_email: 'ccm-after-1@example.com',
    });
    insertMember(db, {
      id: 'ccm-after-2', slug: 'ccm_after_2', display_name: 'Zoe After',
      login_email: 'ccm-after-2@example.com',
    });
    for (const id of ['ccm-fail-mem', 'ccm-after-1', 'ccm-after-2']) {
      insertMemberClubAffiliation(db, id, clubId);
    }

    const res = await request(createApp())
      .post(`/admin/club-cleanup/${clubId}/contact-members`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(303);

    const queued = db.prepare(
      `SELECT recipient_member_id FROM outbox_emails
        WHERE recipient_member_id IN ('ccm-fail-mem','ccm-after-1','ccm-after-2')
        ORDER BY recipient_member_id`,
    ).all() as Array<{ recipient_member_id: string }>;
    expect(queued.map((r) => r.recipient_member_id)).toEqual(['ccm-after-1', 'ccm-after-2']);

    const audit = db.prepare(
      `SELECT metadata_json FROM audit_entries
        WHERE action_type = 'admin.club_cleanup.contact_members' AND entity_id = ?`,
    ).get(clubId) as { metadata_json: string };
    expect(JSON.parse(audit.metadata_json).recipient_count).toBe(2);
  });

  // Defect caught: the administrator lands back on the queue with no word of
  // whether anyone was emailed, or a second press reports that nobody was.
  it('says how many members were emailed, for several and for one, and a repeat press says the same', async () => {
    const seeded: Array<[string, number, string]> = [
      ['Told Two Club', 2, '2 members of Told Two Club were emailed an invitation to co-lead.'],
      ['Told One Club', 1, '1 member of Told One Club was emailed an invitation to co-lead.'],
    ];
    for (const [name, size, sentence] of seeded) {
      const clubId = insertClub(db, { id: `ccm-club-told-${size}`, name });
      for (let i = 0; i < size; i++) {
        const id = `ccm-told-${size}-${i}`;
        insertMember(db, { id, slug: id.replace(/-/g, '_'), login_email: `${id}@example.com` });
        insertMemberClubAffiliation(db, id, clubId);
      }
      for (const press of ['first', 'second']) {
        expect(await noticeAfterContact(clubId), `${name}, ${press} press`)
          .toContain(`<div class="form-success-banner" role="status">${sentence}</div>`);
      }
      expect(contactRows(clubId), name).toBe(1);
    }
  });

  // Defect caught: an invitation that reached nobody is reported as sent, or
  // says nothing, and the audit log records a mailing that never happened.
  it('says nobody was emailed, and records nothing, when no member can be reached', async () => {
    const empty = insertClub(db, { id: 'ccm-club-empty', name: 'Nobody Here Club' });
    const unreachable = insertClub(db, { id: 'ccm-club-unreachable', name: 'Nobody Reached Club' });
    insertMember(db, {
      id: 'ccm-unreachable-mem', slug: 'ccm_unreachable_mem', login_email: 'ccm-unreachable-mem@example.com',
      email_status: 'bounced',
    });
    insertMemberClubAffiliation(db, 'ccm-unreachable-mem', unreachable);

    for (const [clubId, name] of [[empty, 'Nobody Here Club'], [unreachable, 'Nobody Reached Club']]) {
      expect(await noticeAfterContact(clubId), name).toContain(
        `<p class="form-notice" role="status">Nobody was emailed, because ${name} has no member the site can email. `
        + 'Choose Add a Co-leader, or Park to set the club aside.</p>',
      );
      expect(contactRows(clubId), name).toBe(0);
    }
  });

  const mailedTo = (id: string): number => (db.prepare(
    'SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id = ?',
  ).get(id) as { n: number }).n;
  const seedOneMember = (
    word: string, o: Parameters<typeof insertClub>[1] = {},
  ): { clubId: string; memberId: string; name: string } => {
    const name = `Contact ${word} Club`;
    const clubId = insertClub(db, { id: `ccm-club-${word}`, name, ...o });
    const memberId = insertMember(db, {
      id: `ccm-${word}`, slug: `ccm_${word}`, login_email: `ccm-${word}@example.com`,
    });
    insertMemberClubAffiliation(db, memberId, clubId);
    return { clubId, memberId, name };
  };

  // Defect caught: a page left open since before somebody stepped up invites
  // every member to lead a club that already has a leader, or one that is no
  // longer active, and the ledger records the mailing.
  it('mails and records nothing once the club has a co-leader or is not active, and says which', async () => {
    const led = seedOneMember('led');
    insertClubLeader(db, { club_id: led.clubId, member_id: led.memberId });
    const asleep = seedOneMember('asleep', { status: 'inactive' });

    for (const [club, sentence] of [
      [led, `Nobody was emailed, because ${led.name} already has a co-leader.`],
      [asleep, `Nobody was emailed, because ${asleep.name} is not active.`],
    ] as const) {
      expect(await noticeAfterContact(club.clubId))
        .toContain(`<p class="form-notice" role="status">${sentence}</p>`);
      expect(mailedTo(club.memberId), club.name).toBe(0);
      expect(contactRows(club.clubId), club.name).toBe(0);
    }
  });

  // Defect caught: a co-leader who has died blocks the club from ever being
  // offered to its members, though the queue still lists it as needing a leader.
  it('still reaches the members when the only co-leader has died', async () => {
    const { clubId, memberId } = seedOneMember('widowed');
    const gone = insertMember(db, {
      id: 'ccm-gone', slug: 'ccm_gone', login_email: 'ccm-gone@example.com', is_deceased: 1,
    });
    insertClubLeader(db, { club_id: clubId, member_id: gone });
    await noticeAfterContact(clubId);
    expect(mailedTo(memberId)).toBe(1);
    expect(contactRows(clubId)).toBe(1);
  });

  // Defect caught: a double press answered by somebody stepping up in between
  // tells the administrator nobody was emailed, when the first press mailed them.
  it('reports the first press again even when a co-leader stepped up since', async () => {
    const { clubId, memberId, name } = seedOneMember('stepped');
    const sentence = `1 member of ${name} was emailed an invitation to co-lead.`;
    expect(await noticeAfterContact(clubId)).toContain(sentence);
    insertClubLeader(db, { club_id: clubId, member_id: memberId });
    expect(await noticeAfterContact(clubId)).toContain(sentence);
    expect(mailedTo(memberId)).toBe(1);
  });

  // Defect caught: the same, for a club made inactive between the two presses.
  it('reports the first press again even when the club was made inactive since', async () => {
    const { clubId, memberId, name } = seedOneMember('dozed');
    const sentence = `1 member of ${name} was emailed an invitation to co-lead.`;
    expect(await noticeAfterContact(clubId)).toContain(sentence);
    db.prepare("UPDATE clubs SET status = 'inactive' WHERE id = ?").run(clubId);
    expect(await noticeAfterContact(clubId)).toContain(sentence);
    expect(mailedTo(memberId)).toBe(1);
    expect(contactRows(clubId)).toBe(1);
  });

  // Defect caught: an old page invites the members of a club archived for good to
  // lead it.
  it('mails and records nothing for an archived club', async () => {
    const { clubId, memberId, name } = seedOneMember('archived', { status: 'archived' });
    expect(await noticeAfterContact(clubId)).toContain(`Nobody was emailed, because ${name} is not active.`);
    expect(mailedTo(memberId)).toBe(0);
    expect(contactRows(clubId)).toBe(0);
  });

  it('a non-admin cannot trigger the action', async () => {
    const memberId = insertMember(db, { id: 'ccm-nonadmin', slug: 'ccm_nonadmin' });
    const res = await request(createApp())
      .post(`/admin/club-cleanup/${CLUB_ID}/contact-members`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId })}`)
      .type('form')
      .send({});
    expect(res.status).toBe(403);
  });
});
