/**
 * What pressing a button on the club cleanup queue does and says. Park Group
 * acts on the clubs the filtered page shows and no others; a refused action
 * comes back on the queue saying why; a club that is already inactive asks for
 * no decision; and the audit row of a status change or a de-listing names what
 * it changed, so it can be put back by hand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertClub, insertClubLeader, insertClubViabilitySignal, insertHistoricalPerson,
  insertLegacyClubCandidate, insertLegacyPersonClubAffiliation, insertMemberClubAffiliation, createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7776');

const ADMIN = 'cca-admin';
const VOTER = 'cca-voter';
const LISTED = 'Cca Always Listed Club';

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
let n = 0;

const cookie = (): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`;

function post(path: string, body: Record<string, string | string[]>) {
  return request(createApp()).post(path).set('Cookie', cookie()).type('form').send(body);
}
const queue = (query = '') => request(createApp()).get(`/admin/club-cleanup${query}`).set('Cookie', cookie());

/** A club in a town of its own, so no scenario pairs with another's as a duplicate. */
function club(o: Parameters<typeof insertClub>[1] = {}): string {
  n += 1;
  return insertClub(db, { id: `cca-club-${n}`, name: `Cca Club ${n}`, city: `Ccatown${n}`, country: 'Finland', ...o });
}

const parkedIds = (table: 'club_cleanup_resolutions' | 'candidate_cleanup_resolutions', idColumn: string): string[] =>
  (db.prepare(`SELECT ${idColumn} AS id FROM ${table} WHERE resolution = 'parked'`).all() as Array<{ id: string }>)
    .map((r) => r.id);

/** The hidden fields of the Park Group form for one group, as the page drew them. */
function parkForm(html: string, group: string): Record<string, string> {
  const form = html.split('<form').find((f) =>
    f.includes('action="/admin/club-cleanup/bulk-resolve"') && f.includes(`value="${group}"`));
  if (!form) throw new Error(`no Park Group form for ${group}`);
  const fields: Record<string, string> = { action: 'park', reasonText: 'Waiting on the region.' };
  for (const [, name, value] of form.split('</form>')[0]!.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)"/g)) {
    fields[name!] = value!;
  }
  return fields;
}

/** An imported record of a club, with this many names nobody has confirmed. */
function withResidue(clubId: string, count: number): string[] {
  const record = insertLegacyClubCandidate(db, { mapped_club_id: clubId, classification: 'pre_populate' });
  return Array.from({ length: count }, (_, i) => insertLegacyPersonClubAffiliation(db, {
    historical_person_id: insertHistoricalPerson(db, { person_id: `${clubId}-p${i}`, person_name: `Name ${clubId} ${i}` }),
    legacy_club_candidate_id: record,
    resolution_status: 'pending',
  }));
}

const auditOf = (actionType: string, entityId: string): Record<string, unknown> => {
  const rows = db.prepare('SELECT metadata_json FROM audit_entries WHERE action_type = ? AND entity_id = ?')
    .all(actionType, entityId) as Array<{ metadata_json: string }>;
  expect(rows).toHaveLength(1);
  return JSON.parse(rows.map((r) => r.metadata_json).join('')) as Record<string, unknown>;
};

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
  insertMember(db, { id: ADMIN, slug: 'cca_admin', login_email: 'cca-admin@example.com', is_admin: 1 });
  insertMember(db, { id: VOTER, slug: 'cca_voter', login_email: 'cca-voter@example.com' });
  // A leaderless club that nothing below settles, so its name proves the queue is on the page.
  club({ name: LISTED, country: 'Norway' });
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('Park Group on a filtered queue', () => {
  // Defect caught: an administrator looking at one country's clubs parks every
  // other country's too, and those leave the queue without anyone seeing them.
  it('parks only the clubs shown, and the whole group once nothing is filtered', async () => {
    const shown = club({ country: 'Japan' });
    const hidden = club({ country: 'Chile' });

    const filtered = await queue('?category=leaderless_active&region=Japan');
    expect(filtered.status).toBe(200);
    expect((await post('/admin/club-cleanup/bulk-resolve', parkForm(filtered.text, 'leaderless_active'))).status).toBe(303);
    expect(parkedIds('club_cleanup_resolutions', 'club_id')).toEqual([shown]);

    // The listed club is kept out of this press by its own country's filter.
    const chile = await queue('?region=Chile');
    expect((await post('/admin/club-cleanup/bulk-resolve', parkForm(chile.text, 'leaderless_active'))).status).toBe(303);
    expect(parkedIds('club_cleanup_resolutions', 'club_id').sort()).toEqual([shown, hidden].sort());
  });

  // Defect caught: the same, for the old records members flagged.
  it('parks only the flagged old records shown, and all of them with no filter', async () => {
    const flagged = (country: string): string => {
      n += 1;
      const id = insertLegacyClubCandidate(db, {
        id: `cca-record-${n}`, display_name: `Cca Record ${n}`, city: `Ccatown${n}`, country,
        classification: 'onboarding_visible',
      });
      insertClubViabilitySignal(db, {
        member_id: VOTER, club_id: null, activity_signal: 'not_active',
        source_entity_type: 'legacy_club_candidate', source_entity_id: id,
      });
      return id;
    };
    const shown = flagged('Japan');
    const hidden = flagged('Chile');

    const filtered = await queue('?region=Japan');
    await post('/admin/club-cleanup/bulk-resolve', parkForm(filtered.text, 'candidate_flag'));
    expect(parkedIds('candidate_cleanup_resolutions', 'candidate_id')).toEqual([shown]);

    const all = await queue();
    await post('/admin/club-cleanup/bulk-resolve', parkForm(all.text, 'candidate_flag'));
    expect(parkedIds('candidate_cleanup_resolutions', 'candidate_id').sort()).toEqual([shown, hidden].sort());
  });
});

describe('a refused cleanup action', () => {
  // Defect caught: the administrator lands on a bare page reading "Invalid
  // Request", with no reason, nothing to do next, and the queue gone.
  it('comes back on the queue with the reason, whichever action was refused', async () => {
    const peopled = club();
    insertMemberClubAffiliation(db, VOTER, peopled);
    const archived = club({ status: 'archived' });
    const junk = insertLegacyClubCandidate(db, { classification: 'junk', display_name: 'Cca Junk', country: 'Finland' });
    const placeless = insertLegacyClubCandidate(db, {
      classification: 'onboarding_visible', display_name: 'Cca Placeless', city: 'Lyon', country: null,
    });
    const base = '/admin/club-cleanup';
    const refusals: Array<[string, string, Record<string, string | string[]>]> = [
      ['archive a club with a member', `${base}/${peopled}/resolve`, { action: 'archive', predicate: 'leaderless_active', reasonText: '' }],
      ['act on an archived club', `${base}/${archived}/resolve`, { action: 'demote_inactive', predicate: 'leaderless_active', reasonText: '' }],
      ['an action not offered', `${base}/${peopled}/resolve`, { action: 'explode', predicate: 'leaderless_active', reasonText: '' }],
      ['promote a junk record', `${base}/candidates/${junk}/promote`, { reasonText: '', region: '' }],
      ['promote a record with no country', `${base}/candidates/${placeless}/promote`, { reasonText: '', region: '' }],
      ['dismiss a promotable record', `${base}/candidates/${placeless}/resolve`, { action: 'dismiss', reasonText: '' }],
      ['an unknown kind of item to claim', `${base}/claim`, { itemType: 'planet', itemId: peopled }],
      ['an unknown answer about a pair', `${base}/duplicates/resolve`, { pair: 'a|b', action: 'maybe', reasonText: '' }],
      ['an unknown group', `${base}/bulk-resolve`, { group: 'everything', action: 'park', reasonText: '' }],
      ['a field sent twice', `${base}/bulk-resolve`, { group: ['a', 'b'], action: 'park', reasonText: '' }],
    ];
    const audits = () => (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;
    const before = audits();
    const reasons = new Map<string, string>();
    for (const [what, path, body] of refusals) {
      const res = await post(path, body);
      expect(res.status, what).toBe(422);
      const banner = /class="form-error-banner"[^>]*>([\s\S]*?)<\/(?:p|div)>/.exec(res.text)?.[1]?.trim();
      expect(banner, what).toBeTruthy();
      reasons.set(what, banner!);
      expect(res.text, what).toContain(LISTED);
    }
    expect(audits()).toBe(before);
    // Each reason is the action's own, not one sentence for everything.
    expect(new Set([
      reasons.get('archive a club with a member'), reasons.get('act on an archived club'),
      reasons.get('promote a junk record'), reasons.get('promote a record with no country'),
      reasons.get('an action not offered'),
    ]).size).toBe(5);
  });
});

describe('a club members reported inactive', () => {
  // Defect caught: a club that is already inactive goes on asking the
  // administrator whether to make it inactive.
  it('is listed while it is active and not once it is inactive, however it became so', async () => {
    const reported = (status: 'active' | 'inactive'): string => {
      const id = club({ status });
      insertLegacyClubCandidate(db, { mapped_club_id: id, classification: 'pre_populate' });
      insertClubViabilitySignal(db, { member_id: VOTER, club_id: id, activity_signal: 'not_active' });
      return id;
    };
    const live = reported('active');
    const asleep = reported('inactive');
    const { clubCleanupService } = await import('../../src/services/clubCleanupService');
    const listed = clubCleanupService.getCleanupQueuePage({ category: 'crowdsource_viability' })
      .content.itemGroups.flatMap((g) => g.items).map((i) => i.clubId);
    expect(listed).toContain(live);
    expect(listed).not.toContain(asleep);
  });
});

describe('the audit row of a cleanup action', () => {
  // Defect caught: a wrong demotion or archive cannot be undone, because the
  // record names neither the status the club had nor the rows retired with it.
  it.each([
    ['demote_inactive', 'active', 'inactive'], ['archive', 'active', 'archived'], ['archive', 'inactive', 'archived'],
  ] as const)('of %s on an %s club names the status before and after and each retired row', async (action, before, after) => {
    const clubId = club({ status: before });
    const rows = withResidue(clubId, 2);
    const res = await post(`/admin/club-cleanup/${clubId}/resolve`, { action, predicate: 'leaderless_active', reasonText: '' });
    expect(res.status).toBe(303);
    const audit = auditOf(`admin.club_cleanup.${action}`, clubId);
    expect(audit).toMatchObject({ status_before: before, status_after: after, residue_delisted: 2 });
    expect([...(audit['roster_row_ids'] as string[])].sort()).toEqual([...rows].sort());
  });

  // Defect caught: an act that changes no status claims a change of status.
  it('of a park names no change of status', async () => {
    const clubId = club();
    await post(`/admin/club-cleanup/${clubId}/resolve`, { action: 'park', predicate: 'leaderless_active', reasonText: '' });
    expect(auditOf('admin.club_cleanup.park', clubId)).not.toHaveProperty('status_after');
  });

  // Defect caught: a mistaken de-listing cannot be traced to the names it took off.
  it('of a de-listing names each retired row and leaves other clubs alone', async () => {
    const clubId = club();
    insertClubLeader(db, { club_id: clubId, member_id: VOTER });
    const rows = withResidue(clubId, 2);
    const others = withResidue(club(), 1);
    const res = await post(`/admin/club-cleanup/${clubId}/delist-residue`, { reasonText: '' });
    expect(res.status).toBe(303);
    const audit = auditOf('admin.club_cleanup.delist_residue', clubId);
    expect(audit).toMatchObject({ delisted_count: 2 });
    expect([...(audit['roster_row_ids'] as string[])].sort()).toEqual([...rows].sort());
    for (const id of others) {
      expect(db.prepare('SELECT resolution_status FROM legacy_person_club_affiliations WHERE id = ?').get(id))
        .toEqual({ resolution_status: 'pending' });
    }
  });

  // Defect caught: the same, for the clubs the rules make inactive in one press.
  it('of a demotion by the rules names the status before and after and each retired row', async () => {
    const clubId = club();
    const record = insertLegacyClubCandidate(db, { mapped_club_id: clubId, classification: 'dormant' });
    const row = insertLegacyPersonClubAffiliation(db, {
      historical_person_id: insertHistoricalPerson(db, { person_id: `${clubId}-p`, person_name: 'Name By Rule' }),
      legacy_club_candidate_id: record, resolution_status: 'pending',
    });
    expect((await post('/admin/club-cleanup/apply-rules', {})).status).toBe(303);
    expect(auditOf('club.auto_demoted', clubId)).toMatchObject({
      status_before: 'active', status_after: 'inactive', residue_delisted: 1, roster_row_ids: [row],
    });
  });
});
