/**
 * The first competition year when a member claims a competition record.
 *
 * The contract: a record showing a year older than the one the member gave
 * replaces it, because an older published result proves they competed earlier; a
 * record starting later proves nothing, so their year stands. Only a competition
 * record can do this, never the year on an old footbag.org account. The member
 * may change the year afterwards and their change stands. Undoing the claim puts
 * back the year they gave unless they have changed it since, and the page an
 * administrator confirms the undo on says so. The year they gave stays out of
 * the audit ledger, is in the copy of their data, and is erased with the account.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertLegacyMember, insertHistoricalPerson, insertWorkQueueItem,
  insertEvent, insertDiscipline, insertResultEntry, insertResultParticipant,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4493');

const ADMIN = 'fcy-claim-admin';
const RESTORE_LINE = 'Their first competition year, which goes back to the one they entered';

let createApp: Awaited<ReturnType<typeof importApp>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/identityAccessService').identityAccessService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let memberService: typeof import('../../src/services/memberService').memberService;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'fcy_claim_admin', login_email: 'fcy-admin@example.com', is_admin: 1 });
  db.close();
  createApp = await importApp();
  svc = (await import('../../src/services/identityAccessService')).identityAccessService;
  memberService = (await import('../../src/services/memberService')).memberService;
});

afterAll(() => cleanupTestDb(dbPath));

function cookieFor(memberId: string, role: 'admin' | 'member' = 'member'): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role })}`;
}

function years(memberId: string): { year: number | null; setAside: number | null } {
  return withDb((db) => db.prepare(`
    SELECT first_competition_year AS year, claim_replaced_first_competition_year AS setAside
      FROM members WHERE id = ?
  `).get(memberId) as { year: number | null; setAside: number | null });
}

interface Seed {
  key: string;
  typed: number | null;
  recordYear: number | null;
  /** The old footbag.org account's year; undefined seeds no account. */
  accountYear?: number | null;
  /** Whether the record is back-linked to that account. */
  linked?: boolean;
}

function seed(o: Seed): { memberId: string; hpId: string; accountId: string } {
  const memberId = `fcy-${o.key}`;
  const hpId = `fcy-hp-${o.key}`;
  const accountId = `fcy-lm-${o.key}`;
  withDb((db) => {
    insertMember(db, {
      id: memberId, slug: memberId.replace(/-/g, '_'), login_email: `${memberId}@example.com`,
      real_name: 'Casey Player', first_competition_year: o.typed,
    });
    if (o.accountYear !== undefined) {
      insertLegacyMember(db, { legacy_member_id: accountId, real_name: 'Casey Player' });
      db.prepare('UPDATE legacy_members SET first_competition_year = ? WHERE legacy_member_id = ?')
        .run(o.accountYear, accountId);
    }
    insertHistoricalPerson(db, {
      person_id: hpId, person_name: 'Casey Player', first_year: o.recordYear,
      ...(o.linked ? { legacy_member_id: accountId } : {}),
    });
  });
  return { memberId, hpId, accountId };
}

function claimAudit(memberId: string, actionType: string): { id: string; metadata_json: string } {
  return withDb((db) => {
    const rows = db.prepare(`
      SELECT id, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?
    `).all(memberId, actionType) as { id: string; metadata_json: string }[];
    expect(rows).toHaveLength(1);
    return rows[0]!;
  });
}

function fileDispute(holderId: string, hpId: string): string {
  return withDb((db) => {
    const requester = insertMember(db, { login_email: `req-${holderId}@example.com` });
    return insertWorkQueueItem(db, {
      task_type: 'member_link_help_request', entity_type: 'member', entity_id: requester, created_by: requester,
      reason_text: JSON.stringify({
        statement: 'That record is mine.', is_dispute: true,
        disputed_legacy_member_ids: [], disputed_historical_person_ids: [hpId],
        disputed_record_holders: { [hpId]: holderId },
      }),
    });
  });
}

function saveProfileYear(memberId: string, year: string) {
  return request(createApp())
    .post(`/members/${memberId.replace(/-/g, '_')}/edit`)
    .set('Cookie', cookieFor(memberId))
    .type('form')
    .send({
      city: 'Portland', region: 'OR', country: 'USA',
      birthDay: '14', birthMonth: '3', birthYear: '1978',
      firstCompetitionYear: year,
    });
}

describe('claiming a competition record', () => {
  // Defect caught: the profile says "Competing since 2005" above a 1998 result.
  it('takes the older year the record shows and sets the member\'s own aside', () => {
    const { memberId, hpId } = seed({ key: 'older', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    expect(years(memberId)).toEqual({ year: 1998, setAside: 2005 });
  });

  // Defect caught: the rule holds on one claim route and not the other.
  it('takes the older year when the record comes with an old account', () => {
    const { memberId, accountId } = seed({
      key: 'older-account', typed: 2005, recordYear: 1998, accountYear: null, linked: true,
    });
    svc.claimLegacyAccount(memberId, accountId);
    expect(years(memberId)).toEqual({ year: 1998, setAside: 2005 });
  });

  // Defect caught: a result listed under the record is missed because only the
  // record's stored first year is read.
  it('counts a result older than the record\'s stored first year', () => {
    const { memberId, hpId } = seed({ key: 'event', typed: 2005, recordYear: 2001 });
    withDb((db) => {
      const eventId = insertEvent(db, { start_date: '1996-07-04', end_date: '1996-07-06', status: 'completed' });
      const entryId = insertResultEntry(db, eventId, null, insertDiscipline(db, eventId));
      insertResultParticipant(db, entryId, 'Casey Player', { historical_person_id: hpId });
    });
    svc.claimHistoricalPerson(memberId, hpId);
    expect(years(memberId)).toEqual({ year: 1996, setAside: 2005 });
  });

  // Defect caught: incomplete data overrules a member who started earlier, or a
  // year nothing replaced is recorded as replaced.
  it.each([
    { key: 'later', recordYear: 2010 },
    { key: 'same', recordYear: 2005 },
    { key: 'unknown', recordYear: null },
  ])('keeps the member\'s year when the record\'s is $key', ({ key, recordYear }) => {
    const { memberId, hpId } = seed({ key, typed: 2005, recordYear });
    svc.claimHistoricalPerson(memberId, hpId);
    expect(years(memberId)).toEqual({ year: 2005, setAside: null });
  });

  // Defect caught: a year somebody typed on the old site overrules the member.
  it('never takes an older year from an old account', () => {
    const { memberId, accountId } = seed({
      key: 'account-only', typed: 2005, recordYear: 2010, accountYear: 1990, linked: true,
    });
    svc.claimLegacyAccount(memberId, accountId);
    expect(years(memberId)).toEqual({ year: 2005, setAside: null });
  });

  // Defect caught: the account a record brings with it overrules the member.
  it('never takes an older year from the old account a claimed record brings', () => {
    const { memberId, hpId } = seed({
      key: 'record-brings-account', typed: 2005, recordYear: 2010, accountYear: 1990, linked: true,
    });
    svc.claimHistoricalPerson(memberId, hpId);
    expect(years(memberId)).toEqual({ year: 2005, setAside: null });
  });

  // Defect caught: a year the old account filled is kept as if the member had
  // given it, and an undo would then put it on their profile.
  it('does not set aside a year an earlier account claim filled', () => {
    const { memberId, hpId, accountId } = seed({
      key: 'account-first', typed: null, recordYear: 1998, accountYear: 2003,
    });
    svc.claimLegacyAccount(memberId, accountId);
    expect(years(memberId)).toEqual({ year: 2003, setAside: null });
    svc.claimHistoricalPerson(memberId, hpId);
    expect(years(memberId)).toEqual({ year: 1998, setAside: null });
  });

  // Defect caught: the year the member gave lands in the ledger, which erasure
  // cannot reach.
  it('records that the year was replaced, never the year itself', () => {
    const direct = seed({ key: 'audit', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(direct.memberId, direct.hpId);
    const viaAccount = seed({ key: 'audit-account', typed: 2005, recordYear: 1998, accountYear: null, linked: true });
    svc.claimLegacyAccount(viaAccount.memberId, viaAccount.accountId);
    for (const row of [
      claimAudit(direct.memberId, 'claim.historical_person'),
      claimAudit(viaAccount.memberId, 'claim.legacy_account'),
    ]) {
      expect(JSON.parse(row.metadata_json).replaced_fields).toEqual(['first_competition_year']);
      expect(row.metadata_json).not.toContain('2005');
    }
  });

  // Defect caught: the ledger says a year was replaced when none was.
  it('records no replaced field when the member\'s year stood', () => {
    const direct = seed({ key: 'audit-quiet', typed: 2005, recordYear: 2010 });
    svc.claimHistoricalPerson(direct.memberId, direct.hpId);
    const viaAccount = seed({
      key: 'audit-quiet-account', typed: 2005, recordYear: 2010, accountYear: null, linked: true,
    });
    svc.claimLegacyAccount(viaAccount.memberId, viaAccount.accountId);
    for (const row of [
      claimAudit(direct.memberId, 'claim.historical_person'),
      claimAudit(viaAccount.memberId, 'claim.legacy_account'),
    ]) {
      expect(JSON.parse(row.metadata_json).replaced_fields).toBeUndefined();
    }
  });
});

describe('the member\'s own change after a claim', () => {
  // Defect caught: the member cannot correct the year, or an undo later
  // overwrites the correction with the year they gave at sign-up.
  it('stands, and survives an undo', async () => {
    const { memberId, hpId } = seed({ key: 'edited', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    expect((await saveProfileYear(memberId, '2001')).status).toBe(303);
    expect(years(memberId)).toEqual({ year: 2001, setAside: null });
    // Back to the record's year by their own hand: it is their answer now.
    expect((await saveProfileYear(memberId, '1998')).status).toBe(303);
    svc.revertClaimForDispute(ADMIN, fileDispute(memberId, hpId), { historicalPersonId: hpId }, 'upheld');
    expect(years(memberId)).toEqual({ year: 1998, setAside: null });
  });

  // Defect caught: a member who blanks the year to hide it still has the old one
  // held, and an undo puts it back on their profile.
  it('to a blank year drops the set-aside one, and an undo leaves it blank', async () => {
    const { memberId, hpId } = seed({ key: 'cleared', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    expect((await saveProfileYear(memberId, '')).status).toBe(303);
    expect(years(memberId)).toEqual({ year: null, setAside: null });
    svc.revertClaimForDispute(ADMIN, fileDispute(memberId, hpId), { historicalPersonId: hpId }, 'upheld');
    expect(years(memberId)).toEqual({ year: null, setAside: null });
  });

  // Defect caught: saving an unrelated profile field forgets the year the
  // member gave, so an undo can no longer put it back.
  it('to another field keeps the set-aside year', async () => {
    const { memberId, hpId } = seed({ key: 'other-field', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    expect((await saveProfileYear(memberId, '1998')).status).toBe(303);
    expect(years(memberId)).toEqual({ year: 1998, setAside: 2005 });
  });
});

describe('undoing the claim', () => {
  // Defect caught: the holder of a wrongly claimed record keeps a stranger's
  // year, or the administrator is not told the year changes.
  it('puts back the year the member gave, as the confirm page says it will', async () => {
    const { memberId, hpId } = seed({ key: 'undo', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    const itemId = fileDispute(memberId, hpId);
    const post = (path: string, body: Record<string, string>) => request(createApp())
      .post(`/admin/work-queue/${itemId}/link-help/${path}`)
      .set('Cookie', cookieFor(ADMIN, 'admin'))
      .type('form')
      .send(body);

    const preview = await post('dispute-revert', { disputed_record: `record:${hpId}`, reason: 'Upheld.' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain(RESTORE_LINE);
    expect(years(memberId)).toEqual({ year: 1998, setAside: 2005 });

    // Confirm with exactly the fields the page rendered.
    const rendered = Object.fromEntries(
      [...preview.text.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]),
    );
    expect((await post('dispute-revert/confirm', rendered)).status).toBe(303);
    expect(years(memberId)).toEqual({ year: 2005, setAside: null });
  });

  // Defect caught: the page promises a change to a year the undo leaves alone.
  it('says nothing of the year on the confirm page when none was replaced', async () => {
    const { memberId, hpId } = seed({ key: 'undo-quiet', typed: 1990, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    const res = await request(createApp())
      .post(`/admin/work-queue/${fileDispute(memberId, hpId)}/link-help/dispute-revert`)
      .set('Cookie', cookieFor(ADMIN, 'admin'))
      .type('form')
      .send({ disputed_record: `record:${hpId}`, reason: 'Upheld.' });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(RESTORE_LINE);
  });

  // Defect caught: the page promises to put back a year the member never gave.
  it('says nothing of the year on the confirm page when the claim only filled a blank', async () => {
    const { memberId, hpId } = seed({ key: 'undo-filled', typed: null, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    expect(years(memberId)).toEqual({ year: 1998, setAside: null });
    const res = await request(createApp())
      .post(`/admin/work-queue/${fileDispute(memberId, hpId)}/link-help/dispute-revert`)
      .set('Cookie', cookieFor(ADMIN, 'admin'))
      .type('form')
      .send({ disputed_record: `record:${hpId}`, reason: 'Upheld.' });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(RESTORE_LINE);
  });

  // Defect caught: a result added to the record after the claim strands the
  // record's year on the member and loses the one they gave.
  it('puts the year back though the record has gained an older result since', () => {
    const { memberId, hpId } = seed({ key: 'record-moved', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    withDb((db) => {
      const eventId = insertEvent(db, { start_date: '1995-07-04', end_date: '1995-07-06', status: 'completed' });
      const entryId = insertResultEntry(db, eventId, null, insertDiscipline(db, eventId));
      insertResultParticipant(db, entryId, 'Casey Player', { historical_person_id: hpId });
    });
    svc.revertClaimForDispute(ADMIN, fileDispute(memberId, hpId), { historicalPersonId: hpId }, 'upheld');
    expect(years(memberId)).toEqual({ year: 2005, setAside: null });
  });

  // Defect caught: undoing only the old account undoes the year a record the
  // member still holds supports.
  it('of an old account alone leaves the year a surviving record supports', () => {
    const { memberId, hpId, accountId } = seed({
      key: 'survives', typed: 2005, recordYear: 1998, accountYear: null,
    });
    svc.claimLegacyAccount(memberId, accountId);
    svc.claimHistoricalPerson(memberId, hpId);
    const claim = claimAudit(memberId, 'claim.legacy_account');
    expect(svc.revertAutoLink(memberId, claim.id, { actorType: 'admin', actorMemberId: ADMIN }).status).toBe('reverted');
    expect(years(memberId)).toEqual({ year: 1998, setAside: 2005 });
  });
});

describe('the set-aside year as personal data', () => {
  // Defect caught: the member's copy of their data omits something held on them.
  it('is in the member\'s own export', async () => {
    const { memberId, hpId } = seed({ key: 'export', typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    const res = await request(createApp())
      .get(`/members/${memberId.replace(/-/g, '_')}/download`)
      .set('Cookie', cookieFor(memberId));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).member.claim_replaced_first_competition_year).toBe(2005);
  });

  // Defect caught: an erased account still holds the year the member typed, or
  // an honoree's does because their record goes on publishing.
  it.each([
    { who: 'an ordinary member', key: 'purge', isHof: 0 },
    { who: 'an honoree', key: 'purge-honoree', isHof: 1 },
  ])('is erased with the account of $who', async ({ key, isHof }) => {
    const { memberId, hpId } = seed({ key, typed: 2005, recordYear: 1998 });
    svc.claimHistoricalPerson(memberId, hpId);
    withDb((db) => db.prepare(
      "UPDATE members SET is_hof = ?, deleted_at = '2026-01-01T00:00:00.000Z', deleted_by = id WHERE id = ?",
    ).run(isHof, memberId));
    expect((await memberService.purgeAccountPII(memberId)).status).toBe('purged');
    expect(years(memberId).setAside).toBeNull();
  });
});
