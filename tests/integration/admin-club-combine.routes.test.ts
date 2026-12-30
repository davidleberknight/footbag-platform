/**
 * Combining two records of one club. It cannot be undone, so what must hold is
 * that nothing belonging to the extra club is left behind, nobody loses a place
 * or gains one they did not have, the preview writes nothing, a failure part way
 * leaves both clubs as they were, and a second press does nothing more.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { expectLoggedError } from '../setup-env';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createTestSessionJwt, insertClub, insertClubBootstrapLeader, insertClubInsightNote, insertClubLeader,
  insertClubMemberReport, insertClubViabilitySignal, insertEvent, insertGalleryCriterionTag,
  insertGalleryExcludeTag, insertHistoricalPerson, insertLegacyClubCandidate, insertLegacyPersonClubAffiliation, insertMediaItem,
  insertMember, insertMemberClubAffiliation, insertMemberGallery, insertTag, insertTagStat,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4002');

const ADMIN = 'combine-admin';
const OTHER_ADMIN = 'combine-other-admin';
const REASON = 'One club under two names.';

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const cookie = (id: string, role: 'admin' | 'member' = 'admin'): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: id, role })}`;

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
  insertMember(db, { id: ADMIN, slug: 'combine_admin', login_email: 'combine-admin@example.com', is_admin: 1 });
  insertMember(db, { id: OTHER_ADMIN, slug: 'combine_other', login_email: 'combine-other@example.com', is_admin: 1 });
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

/** A member whose id, slug and address all derive from one word. */
function member(word: string): string {
  return insertMember(db, {
    id: `combine-${word}`, slug: `combine_${word.replace(/-/g, '_')}`, login_email: `combine-${word}@example.com`,
  });
}

/** A listed club in a town of its own, so no scenario pairs with another's. */
function club(word: string, o: Parameters<typeof insertClub>[1] = {}): { id: string; tagId: string; tag: string } {
  const tag = `#club_${word.replace(/-/g, '_')}`;
  // The id the photo factory gives a tag it names, so both mean the one row.
  const tagId = insertTag(db, { id: `tag-_${tag.slice(1)}`, standard_type: 'club', tag_normalized: tag });
  const id = insertClub(db, {
    id: `club-${word}`, name: `Club ${word}`, city: `Town ${word}`, country: 'Finland', hashtag_tag_id: tagId, ...o,
  });
  return { id, tagId, tag };
}

type Kind = 'club' | 'old_record';
const ref = (id: string, kind: Kind = 'club'): string => `${kind}:${id}`;

function form(kept: string, extra: string, reason = REASON): Record<string, string> {
  return { first: kept, second: extra, keep: kept, reason };
}

function post(path: string, body: Record<string, string>, as = ADMIN) {
  return request(createApp()).post(`/admin/club-cleanup/${path}`).set('Cookie', cookie(as)).type('form').send(body);
}

const confirm = (kept: string, extra: string, as = ADMIN) => post('combine/confirm', form(kept, extra), as);

const count = (sql: string, ...args: unknown[]): number => (db.prepare(sql).get(...args) as { n: number }).n;
const statusOf = (id: string): string =>
  (db.prepare('SELECT status FROM clubs WHERE id = ?').get(id) as { status: string }).status;
const place = (memberId: string, clubId: string) => db.prepare(
  'SELECT is_current, is_primary FROM member_club_affiliations WHERE member_id = ? AND club_id = ?',
).get(memberId, clubId) as { is_current: number; is_primary: number } | undefined;
const combineRows = (extraId: string) => db.prepare(
  "SELECT actor_member_id, reason_text, metadata_json FROM audit_entries WHERE action_type = 'admin.club_cleanup.combine' AND entity_id = ?",
).all(extraId) as Array<{ actor_member_id: string; reason_text: string; metadata_json: string }>;
const mailTo = (memberId: string): string[] => (db.prepare(
  "SELECT subject FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'club_combined_member'",
).all(memberId) as Array<{ subject: string }>).map((r) => r.subject);

/** Every column in the database that names a club. */
function clubColumns(): Array<{ table: string; column: string }> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return tables.flatMap(({ name }) =>
    (db.prepare('SELECT "table" AS target, "from" AS source FROM pragma_foreign_key_list(?)').all(name) as
      Array<{ target: string; source: string }>)
      .filter((fk) => fk.target === 'clubs')
      .map((fk) => ({ table: name, column: fk.source })));
}

describe('everything that names the extra club', () => {
  // Columns whose rows rightly keep naming the archived club: a ledger that is
  // never rewritten, reports closed where they were filed, and rulings about it.
  const STAYS = [
    'active_player_grants.related_club_id', 'club_member_reports.club_id', 'club_cleanup_resolutions.club_id',
  ];

  it('is moved to the kept club, in every table that can name one', async () => {
    const kept = club('every-kept');
    const extra = club('every-extra');
    const person = member('every-person');
    insertMemberClubAffiliation(db, person, extra.id);
    insertClubLeader(db, { club_id: extra.id, member_id: person });
    const hosted = insertEvent(db, { host_club_id: extra.id });
    insertClubViabilitySignal(db, { club_id: extra.id, member_id: person });
    insertClubInsightNote(db, { club_id: extra.id, member_id: person });
    const reportId = insertClubMemberReport(db, { club_id: extra.id, member_id: person });
    const record = insertLegacyClubCandidate(db, { mapped_club_id: extra.id, classification: 'pre_populate' });
    insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: 'every-legacy', legacy_club_candidate_id: record,
      resolution_status: 'confirmed_current', resolved_club_id: extra.id,
    });
    insertClubBootstrapLeader(db, { club_id: extra.id, legacy_member_id: 'every-legacy' });

    const moving = clubColumns().filter((c) => !STAYS.includes(`${c.table}.${c.column}`));
    const naming = (id: string) => moving.map(({ table, column }) =>
      [`${table}.${column}`, count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, id)] as const);
    expect(naming(extra.id).filter(([, n]) => n === 0), 'a table this test seeds no row in').toEqual([]);

    expect((await confirm(ref(kept.id), ref(extra.id))).status).toBe(303);

    expect(naming(extra.id).filter(([, n]) => n !== 0)).toEqual([]);
    expect(naming(kept.id).filter(([, n]) => n === 0)).toEqual([]);
    expect(statusOf(extra.id)).toBe('archived');
    expect(statusOf(kept.id)).toBe('active');
    expect(db.prepare('SELECT status FROM club_member_reports WHERE id = ?').get(reportId)).toEqual({ status: 'dismissed' });
    expect(mailTo(person)).toHaveLength(1);

    const rows = combineRows(extra.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_member_id: ADMIN, reason_text: REASON });
    expect(JSON.parse(rows[0].metadata_json)).toMatchObject({
      kept_id: kept.id,
      counts: { members: 1, coLeaders: 1, coLeadersSteppedDown: 0, events: 1, photos: 0, oldRecords: 1 },
    });
    // Two different clubs folded together can be told apart again only by id.
    const moved = JSON.parse(rows[0].metadata_json) as Record<string, string[]>;
    expect(moved.moved_event_ids).toEqual([hosted]);
    expect(moved.moved_old_record_ids).toEqual([record]);
    expect(rows[0].metadata_json).toContain(person);
  });
});

describe('the people', () => {
  it('who are in both clubs keep one place, primary if either was', async () => {
    const kept = club('both-kept');
    const extra = club('both-extra');
    const primaryInExtra = member('both-a');
    const primaryInKept = member('both-b');
    const formerInKept = member('both-c');
    insertMemberClubAffiliation(db, primaryInExtra, kept.id);
    insertMemberClubAffiliation(db, primaryInExtra, extra.id, { is_primary: 1 });
    insertMemberClubAffiliation(db, primaryInKept, kept.id, { is_primary: 1 });
    insertMemberClubAffiliation(db, primaryInKept, extra.id);
    insertMemberClubAffiliation(db, formerInKept, kept.id, { is_current: 0 });
    insertMemberClubAffiliation(db, formerInKept, extra.id);

    await confirm(ref(kept.id), ref(extra.id));

    expect(place(primaryInExtra, kept.id)).toEqual({ is_current: 1, is_primary: 1 });
    expect(place(primaryInKept, kept.id)).toEqual({ is_current: 1, is_primary: 1 });
    expect(place(formerInKept, kept.id)).toEqual({ is_current: 1, is_primary: 0 });
    expect(count('SELECT COUNT(*) AS n FROM member_club_affiliations WHERE club_id = ? AND is_current = 1', extra.id)).toBe(0);
  });

  it('who co-lead keep their role longest-serving first, up to five, and the rest stay as members', async () => {
    const kept = club('lead-kept');
    const extra = club('lead-extra');
    for (const n of ['1', '2', '3', '4']) {
      const id = member(`lead-kept-${n}`);
      insertMemberClubAffiliation(db, id, kept.id);
      insertClubLeader(db, { club_id: kept.id, member_id: id });
    }
    const newer = member('lead-newer');
    const older = member('lead-older');
    insertMemberClubAffiliation(db, newer, extra.id);
    insertMemberClubAffiliation(db, older, extra.id);
    insertClubLeader(db, { club_id: extra.id, member_id: newer, created_at: '2025-05-01T00:00:00.000Z' });
    insertClubLeader(db, { club_id: extra.id, member_id: older, created_at: '2020-05-01T00:00:00.000Z' });

    await confirm(ref(kept.id), ref(extra.id));

    const leads = (id: string) => count('SELECT COUNT(*) AS n FROM club_leaders WHERE club_id = ? AND member_id = ?', kept.id, id);
    expect(count('SELECT COUNT(*) AS n FROM club_leaders WHERE club_id = ?', kept.id)).toBe(5);
    expect([leads(older), leads(newer)]).toEqual([1, 0]);
    expect(place(newer, kept.id)?.is_current).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM club_leaders WHERE club_id = ?', extra.id)).toBe(0);
    expect(JSON.parse(combineRows(extra.id)[0].metadata_json).counts).toMatchObject({ coLeaders: 1, coLeadersSteppedDown: 1 });
  });
});

describe('photos and galleries', () => {
  it('take the kept hashtag once each, and the old hashtag stays reserved', async () => {
    const kept = club('photo-kept');
    const uploader = member('photo-uploader');
    const extra = club('photo-extra');
    const both = insertMediaItem(db, { uploader_member_id: uploader, tags: [kept.tag, extra.tag] });
    const one = insertMediaItem(db, { uploader_member_id: uploader, tags: [extra.tag] });
    db.prepare('UPDATE clubs SET cover_media_id = ? WHERE id = ?').run(one, extra.id);
    insertTagStat(db, { tag_id: extra.tagId, usage_count: 2 });
    const contrast = insertMemberGallery(db, { owner_member_id: uploader });
    insertGalleryCriterionTag(db, contrast, kept.tagId);
    insertGalleryExcludeTag(db, contrast, extra.tagId);

    await confirm(ref(kept.id), ref(extra.id));

    const tagsOf = (id: string) => (db.prepare('SELECT tag_id FROM media_tags WHERE media_id = ?').all(id) as
      Array<{ tag_id: string }>).map((r) => r.tag_id);
    expect(tagsOf(both)).toEqual([kept.tagId]);
    expect(tagsOf(one)).toEqual([kept.tagId]);
    expect(db.prepare('SELECT usage_count FROM tag_stats WHERE tag_id = ?').get(kept.tagId)).toEqual({ usage_count: 2 });
    expect(db.prepare('SELECT 1 FROM tag_stats WHERE tag_id = ?').get(extra.tagId)).toBeUndefined();
    // Left in place, the exclusion would empty a gallery that had pictures in it.
    expect(count('SELECT COUNT(*) AS n FROM member_gallery_exclude_tags WHERE gallery_id = ?', contrast)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM tags WHERE tag_normalized = ?', extra.tag)).toBe(1);
    expect(db.prepare('SELECT cover_media_id FROM clubs WHERE id = ?').get(kept.id)).toEqual({ cover_media_id: one });
  });

  it('never replace a cover photo the kept club already has', async () => {
    const uploader = member('cover-uploader');
    const own = insertMediaItem(db, { uploader_member_id: uploader });
    const kept = club('cover-kept', { cover_media_id: own });
    const extra = club('cover-extra', { cover_media_id: insertMediaItem(db, { uploader_member_id: uploader }) });
    await confirm(ref(kept.id), ref(extra.id));
    expect(db.prepare('SELECT cover_media_id FROM clubs WHERE id = ?').get(kept.id)).toEqual({ cover_media_id: own });
  });
});

describe('the two steps', () => {
  it('shows what will move and writes none of it', async () => {
    const kept = club('preview-kept');
    const extra = club('preview-extra');
    const person = member('preview-person');
    insertMemberClubAffiliation(db, person, extra.id);

    const res = await post('combine', form(ref(kept.id), ref(extra.id)));

    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/admin/club-cleanup/combine/confirm"');
    expect(res.text).toContain(`name="keep" value="${ref(kept.id)}"`);
    expect(res.text).toMatch(/<dt>Members<\/dt><dd>1<\/dd>/);
    expect(statusOf(extra.id)).toBe('active');
    expect(place(person, extra.id)?.is_current).toBe(1);
    expect(combineRows(extra.id)).toEqual([]);
    expect(mailTo(person)).toEqual([]);
  });

  it('does nothing more on a second press, and tells another administrator it was already settled', async () => {
    const kept = club('twice-kept');
    const extra = club('twice-extra');
    const person = member('twice-person');
    insertMemberClubAffiliation(db, person, extra.id);

    const landing = async (as: string): Promise<string> => {
      const posted = await confirm(ref(kept.id), ref(extra.id), as);
      const flash = (posted.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
      const page = await request(createApp()).get(posted.headers.location).set('Cookie', `${cookie(as)}; ${flash}`);
      return page.text;
    };
    const first = await landing(ADMIN);
    const again = await landing(ADMIN);
    const other = await landing(OTHER_ADMIN);

    const success = 'Club twice-extra was combined into Club twice-kept. 1 member moved.';
    expect(first).toContain(success);
    expect(again).toContain(success);
    expect(other).not.toContain(success);
    expect(other).toContain('form-notice');
    expect(combineRows(extra.id)).toHaveLength(1);
    expect(mailTo(person)).toHaveLength(1);
  });

  it('never claims a club went to a second one when it already went to the first', async () => {
    const kept = club('moved-kept');
    const later = club('moved-later');
    const extra = club('moved-extra');
    const person = member('moved-person');
    insertMemberClubAffiliation(db, person, extra.id);
    await confirm(ref(kept.id), ref(extra.id));

    const posted = await confirm(ref(later.id), ref(extra.id));
    const flash = (posted.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
    const page = await request(createApp()).get(posted.headers.location).set('Cookie', `${cookie(ADMIN)}; ${flash}`);

    expect(page.text).not.toContain('was combined into');
    expect(page.text).toContain('form-notice');
    expect(place(person, later.id)).toBeUndefined();
  });

  it('moves nobody into an archived club, and reopens no record somebody already settled', async () => {
    const dead = club('dead-kept', { status: 'archived' });
    const live = club('dead-extra');
    const elsewhere = club('dead-elsewhere');
    const person = member('dead-person');
    insertMemberClubAffiliation(db, person, live.id);
    const settled = insertLegacyClubCandidate(db, {
      display_name: 'Settled Record', country: 'Finland', classification: 'dormant', mapped_club_id: elsewhere.id,
    });

    await confirm(ref(dead.id), ref(live.id));
    await confirm(ref(live.id), ref(settled, 'old_record'));

    expect(statusOf(live.id)).toBe('active');
    expect(place(person, live.id)?.is_current).toBe(1);
    expect(db.prepare('SELECT mapped_club_id FROM legacy_club_candidates WHERE id = ?').get(settled))
      .toEqual({ mapped_club_id: elsewhere.id });
  });

  it('leaves both clubs as they were when it fails part way', async () => {
    const kept = club('fail-kept');
    const extra = club('fail-extra');
    const person = member('fail-person');
    insertMemberClubAffiliation(db, person, extra.id);
    insertClubLeader(db, { club_id: extra.id, member_id: person });
    expectLoggedError('unhandled error');
    // Archiving is the last write to the two clubs, so everything before it has run.
    db.exec(`CREATE TRIGGER combine_fails BEFORE UPDATE OF status ON clubs WHEN NEW.id = '${extra.id}'
             BEGIN SELECT RAISE(ABORT, 'stopped part way'); END`);
    try {
      expect((await confirm(ref(kept.id), ref(extra.id))).status).toBeGreaterThanOrEqual(500);
    } finally {
      db.exec('DROP TRIGGER combine_fails');
    }
    expect(place(person, extra.id)?.is_current).toBe(1);
    expect(place(person, kept.id)).toBeUndefined();
    expect(count('SELECT COUNT(*) AS n FROM club_leaders WHERE club_id = ?', extra.id)).toBe(1);
    expect(mailTo(person)).toEqual([]);
  });

  // Defect caught: combining is refused for want of a reason, the confirm page
  // shows an empty reason line, or the ledger holds a blank reason.
  it('combines with no reason, storing none', async () => {
    const kept = club('no-reason-kept');
    const extra = club('no-reason-extra');
    const body = form(ref(kept.id), ref(extra.id), ' ');
    const preview = await post('combine', body);
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Reason:');
    expect((await post('combine/confirm', body)).status).toBe(303);
    expect(statusOf(extra.id)).toBe('archived');
    expect(combineRows(extra.id).map((r) => r.reason_text)).toEqual([null]);
  });

  it.each([
    ['no club chosen to keep', { keep: '' }],
    ['a kept club that is neither of the two', { keep: 'club:club-somewhere-else' }],
  ])('is refused with %s, on a page that still holds both clubs', async (why, change) => {
    const word = why.replace(/ /g, '-');
    const kept = club(`${word}-kept`);
    const extra = club(`${word}-extra`);
    const res = await post('combine/confirm', { ...form(ref(kept.id), ref(extra.id)), ...change });
    expect(res.status).toBe(422);
    expect(res.text).toContain(`value="${ref(kept.id)}"`);
    expect(res.text).toContain(`value="${ref(extra.id)}"`);
    expect(statusOf(extra.id)).toBe('active');
  });

  it('is refused for one club given twice, and for a listed club folded into an old record', async () => {
    const listed = club('refuse-listed');
    const record = insertLegacyClubCandidate(db, {
      display_name: 'Refuse Record', country: 'Finland', classification: 'dormant',
    });
    expect((await confirm(ref(listed.id), ref(listed.id))).status).toBe(422);
    expect((await confirm(ref(record, 'old_record'), ref(listed.id))).status).toBe(422);
    expect(statusOf(listed.id)).toBe('active');
  });

  it('is an administrator page, and an unknown club is not found', async () => {
    const person = member('outsider');
    const kept = club('gate-kept');
    const extra = club('gate-extra');
    const res = await request(createApp()).post('/admin/club-cleanup/combine/confirm')
      .set('Cookie', cookie(person, 'member')).type('form').send(form(ref(kept.id), ref(extra.id)));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(statusOf(extra.id)).toBe('active');
    const unknown = await request(createApp()).get('/admin/club-cleanup/combine')
      .query({ first: 'club:no-such-club' }).set('Cookie', cookie(ADMIN));
    expect(unknown.status).toBe(404);
  });
});

describe('a kept club that had gone inactive', () => {
  it('is listed again when the club folded into it was listed', async () => {
    const kept = club('asleep-kept', { status: 'inactive' });
    const extra = club('asleep-extra');
    await confirm(ref(kept.id), ref(extra.id));
    expect(statusOf(kept.id)).toBe('active');
  });

  it('is listed again when anybody joins it this way, and not when nobody does', async () => {
    const joined = club('joined-kept', { status: 'inactive' });
    const joining = club('joined-extra', { status: 'inactive' });
    insertMemberClubAffiliation(db, member('joined-person'), joining.id);
    await confirm(ref(joined.id), ref(joining.id));
    expect(statusOf(joined.id)).toBe('active');

    const empty = club('empty-kept', { status: 'inactive' });
    await confirm(ref(empty.id), ref(club('empty-extra', { status: 'inactive' }).id));
    expect(statusOf(empty.id)).toBe('inactive');
  });
});

describe('old records', () => {
  it('joined to a listed club become its record, and a waiting Yes takes effect', async () => {
    const kept = club('old-kept');
    const person = insertMember(db, {
      id: 'combine-waiting', slug: 'combine_waiting', login_email: 'combine-waiting@example.com',
      legacy_member_id: 'old-waiting',
    });
    const record = insertLegacyClubCandidate(db, {
      display_name: 'Old Kept Club', country: 'Finland', classification: 'onboarding_visible',
    });
    insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: 'old-waiting', legacy_club_candidate_id: record, resolution_status: 'needs_review',
    });

    await confirm(ref(kept.id), ref(record, 'old_record'));

    expect(db.prepare('SELECT mapped_club_id FROM legacy_club_candidates WHERE id = ?').get(record))
      .toEqual({ mapped_club_id: kept.id });
    expect(place(person, kept.id)?.is_current).toBe(1);
  });

  // Without this the club's page shows no history and the event names no host,
  // and nobody can put either right afterwards.
  it('bring the events they hosted, through one record and then to the club', async () => {
    const [first, second, other] = ['one', 'two', 'other'].map((word) => insertLegacyClubCandidate(db, {
      id: `lcc-hosted-${word}`, display_name: `Hosted Old ${word}`, country: 'Finland', classification: 'dormant',
    }));
    const key = 'event_2011_hosted_open';
    const event = insertEvent(db, {
      title: 'Hosted Open', start_date: '2011-06-01', end_date: '2011-06-02', status: 'completed',
      hashtag_tag_id: insertTag(db, { tag_normalized: `#${key}`, standard_type: 'event' }),
      host_legacy_club_candidate_id: second,
    });
    const elsewhere = insertEvent(db, { host_legacy_club_candidate_id: other });
    const host = (id: string) => db.prepare(
      'SELECT host_club_id AS club, host_legacy_club_candidate_id AS record FROM events WHERE id = ?',
    ).get(id);
    const countsOf = (id: string) => JSON.parse(combineRows(id)[0].metadata_json).counts;

    await confirm(ref(first, 'old_record'), ref(second, 'old_record'));
    expect(host(event)).toEqual({ club: null, record: first });
    expect(countsOf(second)).toMatchObject({ events: 1 });

    const kept = club('hosted-kept', { name: 'Hosted Kept Club' });
    const page = () => request(createApp()).get(`/events/${key}`);
    expect((await page()).text).not.toContain('Hosted Kept Club');
    await confirm(ref(kept.id), ref(first, 'old_record'));
    expect(host(event)).toEqual({ club: kept.id, record: null });
    expect(countsOf(first)).toMatchObject({ events: 1 });
    expect((await page()).text).toContain('Hosted Kept Club');
    expect(host(elsewhere)).toEqual({ club: null, record: other });
  });

  it('folded into another keep everybody once, and keep a Yes that is waiting', async () => {
    const [kept, extra] = ['one', 'two'].map((word) => insertLegacyClubCandidate(db, {
      id: `lcc-fold-${word}`, display_name: 'Folded Old Club', country: 'Finland', classification: 'dormant',
    }));
    const seat = (record: string, legacyId: string, status = 'pending') => insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: legacyId, legacy_club_candidate_id: record, resolution_status: status,
    });
    seat(kept, 'fold-both');
    seat(extra, 'fold-both');
    seat(kept, 'fold-waiting');
    seat(extra, 'fold-waiting', 'needs_review');
    seat(kept, 'fold-answered');
    seat(extra, 'fold-answered', 'rejected');
    seat(extra, 'fold-extra-only');

    expect((await confirm(ref(kept, 'old_record'), ref(extra, 'old_record'))).status).toBe(303);

    const open = (record: string) => db.prepare(`
      SELECT legacy_member_id AS who, resolution_status AS status FROM legacy_person_club_affiliations
       WHERE legacy_club_candidate_id = ? AND resolution_status IN ('pending', 'needs_review') ORDER BY 1`).all(record);
    expect(open(kept)).toEqual([
      { who: 'fold-answered', status: 'pending' },
      { who: 'fold-both', status: 'pending' },
      { who: 'fold-extra-only', status: 'pending' },
      { who: 'fold-waiting', status: 'needs_review' },
    ]);
    expect(open(extra)).toEqual([]);
    expect(db.prepare('SELECT lifecycle_state FROM legacy_club_candidates WHERE id = ?').get(extra))
      .toEqual({ lifecycle_state: 'archived' });
  });
});

describe('a Yes given to the record that goes away', () => {
  const record = (word: string): string => insertLegacyClubCandidate(db, {
    id: `lcc-yes-${word}`, display_name: `Yes Record ${word}`, city: `Yes Town ${word}`, country: 'Finland',
    classification: 'dormant',
  });
  const holder = (word: string): { memberId: string; legacyId: string } => {
    const legacyId = `yes-${word}`;
    const memberId = insertMember(db, {
      id: `combine-yes-${word}`, slug: `combine_yes_${word.replace(/-/g, '_')}`,
      login_email: `combine-yes-${word}@example.com`, legacy_member_id: legacyId,
    });
    return { memberId, legacyId };
  };
  const seat = (recordId: string, legacyId: string, status: string): string => insertLegacyPersonClubAffiliation(db, {
    legacy_member_id: legacyId, legacy_club_candidate_id: recordId, resolution_status: status,
  });
  const statusOfRow = (id: string): string => (db.prepare(
    'SELECT resolution_status AS s FROM legacy_person_club_affiliations WHERE id = ?',
  ).get(id) as { s: string }).s;

  // Defect caught: somebody who turned down one record of a club and said Yes to
  // the other loses the Yes when the two are folded together, and is never asked
  // again.
  it('outlasts a No, or a not-any-more, they gave the record that stays', async () => {
    const [kept, extra] = [record('lift-kept'), record('lift-extra')];
    const answers = [['no', 'rejected'], ['former', 'former_only']] as const;
    const lifted = answers.map(([word, status]) => {
      const { memberId, legacyId } = holder(`lift-${word}`);
      const row = seat(kept, legacyId, status);
      seat(extra, legacyId, 'needs_review');
      return { memberId, row, word };
    });
    // The same two answers with no Yes on the other record stand.
    const standing = answers.map(([word, status]) => {
      const { legacyId } = holder(`stand-${word}`);
      seat(extra, legacyId, 'pending');
      return { row: seat(kept, legacyId, status), status };
    });

    await confirm(ref(kept, 'old_record'), ref(extra, 'old_record'));

    expect(lifted.map((p) => statusOfRow(p.row))).toEqual(['needs_review', 'needs_review']);
    expect(standing.map((p) => statusOfRow(p.row))).toEqual(standing.map((p) => p.status));

    // The Yes then takes effect once the record is a club.
    const listed = club('lift-listed');
    await confirm(ref(listed.id), ref(kept, 'old_record'));
    for (const p of lifted) expect(place(p.memberId, listed.id)?.is_current, p.word).toBe(1);
  });

  // Defect caught: a combine puts somebody in a club and never tells them, or
  // the preview tells them before anybody decided, or somebody already in the
  // club or left out by the three-club limit is told they were added.
  it('makes them a member and says so once, and tells nobody it did not add', async () => {
    const kept = club('told-kept');
    const extra = record('told');
    const added = holder('told-added');
    seat(extra, added.legacyId, 'needs_review');
    // The old site could list one person in a club twice, once per role.
    insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: added.legacyId, legacy_club_candidate_id: extra,
      resolution_status: 'needs_review', inferred_role: 'leader',
    });
    const already = holder('told-already');
    insertMemberClubAffiliation(db, already.memberId, kept.id);
    seat(extra, already.legacyId, 'needs_review');
    const full = holder('told-full');
    for (const n of [1, 2, 3]) insertMemberClubAffiliation(db, full.memberId, club(`told-other-${n}`).id);
    seat(extra, full.legacyId, 'needs_review');
    const silent = holder('told-silent');
    seat(extra, silent.legacyId, 'pending');
    const everyone = [added, already, full, silent];

    expect((await post('combine', form(ref(kept.id), ref(extra, 'old_record')))).status).toBe(200);
    expect(everyone.map((p) => mailTo(p.memberId))).toEqual([[], [], [], []]);

    await confirm(ref(kept.id), ref(extra, 'old_record'));
    await confirm(ref(kept.id), ref(extra, 'old_record'));

    expect(place(added.memberId, kept.id)?.is_current).toBe(1);
    expect(mailTo(added.memberId)).toEqual(['Yes Record told is now part of Club told-kept']);
    for (const p of [already, full, silent]) expect(mailTo(p.memberId), p.legacyId).toEqual([]);
  });

  // Defect caught: a member a combine put in a club gets a message with no name on
  // it, or one saying they co-lead a club they have only joined.
  it('greets them by name and claims no co-leadership, which a moved co-leader is told of', async () => {
    const bodyTo = (memberId: string): string => {
      const rows = db.prepare(
        "SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'club_combined_member'",
      ).all(memberId) as Array<{ body_text: string }>;
      expect(rows).toHaveLength(1);
      return rows.map((r) => r.body_text).join('');
    };
    const named = (word: string, display_name: string, legacy_member_id?: string): string => insertMember(db, {
      id: `combine-greet-${word}`, slug: `combine_greet_${word}`, login_email: `combine-greet-${word}@example.com`,
      display_name, legacy_member_id,
    });
    const kept = club('greet-kept');
    const joiner = named('joiner', 'Greta Joiner', 'yes-greet');
    const old = record('greet');
    insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: 'yes-greet', legacy_club_candidate_id: old,
      resolution_status: 'needs_review', inferred_role: 'leader',
    });
    const leader = named('leader', 'Lena Leader');
    const extra = club('greet-extra');
    insertMemberClubAffiliation(db, leader, extra.id);
    insertClubLeader(db, { club_id: extra.id, member_id: leader });

    await confirm(ref(kept.id), ref(old, 'old_record'));
    await confirm(ref(kept.id), ref(extra.id));

    expect(bodyTo(joiner)).toContain('Hello Greta Joiner,');
    expect(bodyTo(joiner)).not.toMatch(/co-lead/i);
    expect(bodyTo(leader)).toContain('Hello Lena Leader,');
    expect(bodyTo(leader)).toMatch(/still a co-leader/);
  });

  // Defect caught: somebody the old site knew only by a competition record loses
  // their Yes, because the No is looked up by the old account alone.
  it('outlasts a No on rows that name only a historical person', async () => {
    const [kept, extra] = [record('person-kept'), record('person-extra')];
    const personSeat = (recordId: string, historical_person_id: string, resolution_status: string): string =>
      insertLegacyPersonClubAffiliation(db, {
        historical_person_id, legacy_club_candidate_id: recordId, resolution_status,
      });
    const lifted = insertHistoricalPerson(db, { person_id: 'combine-hp-lift', person_name: 'Hanna Lifted' });
    const other = insertHistoricalPerson(db, { person_id: 'combine-hp-other', person_name: 'Otto Other' });
    const liftedRow = personSeat(kept, lifted, 'rejected');
    const otherRow = personSeat(kept, other, 'rejected');
    personSeat(extra, lifted, 'needs_review');

    await confirm(ref(kept, 'old_record'), ref(extra, 'old_record'));

    expect([liftedRow, otherRow].map(statusOfRow)).toEqual(['needs_review', 'rejected']);
  });

  const outcomeOf = (extraId: string): Record<string, unknown> => {
    const rows = combineRows(extraId);
    expect(rows).toHaveLength(1);
    return JSON.parse(rows.map((r) => r.metadata_json).join('')) as Record<string, unknown>;
  };
  const revivals = (clubId: string): unknown[] => db.prepare(
    "SELECT actor_member_id AS who FROM audit_entries WHERE action_type = 'club.revived_by_affiliation' AND entity_id = ?",
  ).all(clubId);

  // Defect caught: the Yes of somebody who has since died or deleted their account
  // lists an inactive club again, counts them, and records them as having acted.
  it.each(['combined', 'listed'] as const)('of somebody gone joins the old names when the record is %s', async (how) => {
    const extra = record(`gone-${how}`);
    const gone = (word: string, o: Parameters<typeof insertMember>[1]): string => insertMember(db, {
      id: `combine-gone-${how}-${word}`, slug: `combine_gone_${how}_${word}`,
      login_email: `combine-gone-${how}-${word}@example.com`, ...o,
    });
    const account = `yes-gone-${how}`;
    const personId = insertHistoricalPerson(db, { person_id: `combine-hp-gone-${how}`, person_name: 'Gone Person' });
    const people = [
      gone('account', { is_deceased: 1, legacy_member_id: `${account}-dead` }),
      gone('person', { is_deceased: 1, historical_person_id: personId }),
      gone('deleted', { deleted_at: '2026-01-02T00:00:00.000Z', legacy_member_id: `${account}-deleted` }),
    ];
    const rows = [
      seat(extra, `${account}-dead`, 'needs_review'),
      insertLegacyPersonClubAffiliation(db, {
        historical_person_id: personId, legacy_club_candidate_id: extra, resolution_status: 'needs_review',
      }),
      seat(extra, `${account}-deleted`, 'needs_review'),
    ];

    let clubId: string;
    if (how === 'combined') {
      clubId = club('gone-kept', { status: 'inactive' }).id;
      await confirm(ref(clubId), ref(extra, 'old_record'));
      expect(statusOf(clubId)).toBe('inactive');
      expect(outcomeOf(extra)).toMatchObject({ kept_reactivated: false, people: [], counts: { members: 0 } });
    } else {
      expect((await post(`candidates/${extra}/promote`, { region: '', reasonText: '' })).status).toBe(303);
      clubId = (db.prepare('SELECT mapped_club_id AS id FROM legacy_club_candidates WHERE id = ?').get(extra) as
        { id: string }).id;
    }
    expect(rows.map(statusOfRow)).toEqual(['promoted', 'promoted', 'promoted']);
    expect(people.map((id) => place(id, clubId))).toEqual([undefined, undefined, undefined]);
    expect(revivals(clubId)).toEqual([]);
  });

  // Defect caught: a restricted member, who is still a member, is treated as gone;
  // or the ledger says an inactive club stayed inactive when a Yes listed it again.
  it('of a restricted member counts, and the entry says whether it listed the club again', async () => {
    const restricted = (word: string): string => {
      seat(record(word), `yes-${word}`, 'needs_review');
      return insertMember(db, {
        id: `combine-${word}`, slug: `combine_${word.replace(/-/g, '_')}`, login_email: `combine-${word}@example.com`,
        legacy_member_id: `yes-${word}`, restricted_at: '2026-01-02T00:00:00.000Z', restricted_by: ADMIN,
        restriction_reason: 'Under review.',
      });
    };
    for (const [word, status, reactivated] of [
      ['held-asleep', 'inactive', true], ['held-awake', 'active', false],
    ] as const) {
      const person = restricted(word);
      const kept = club(word, { status });
      await confirm(ref(kept.id), ref(`lcc-yes-${word}`, 'old_record'));
      expect(place(person, kept.id)?.is_current, word).toBe(1);
      expect(statusOf(kept.id), word).toBe('active');
      expect(revivals(kept.id), word).toEqual(reactivated ? [{ who: person }] : []);
      expect(outcomeOf(`lcc-yes-${word}`), word).toMatchObject({
        kept_reactivated: reactivated, people: [{ member_id: person }], counts: { members: 1 },
      });
    }
  });

  // Defect caught: listing a record by itself starts mailing the people whose Yes
  // it applies a message about two clubs being combined.
  it('sends no combining message when a record is only listed', async () => {
    const extra = record('promoted');
    const waiting = holder('promoted');
    seat(extra, waiting.legacyId, 'needs_review');
    expect((await post(`candidates/${extra}/promote`, { region: '', reasonText: '' })).status).toBe(303);
    const { id } = db.prepare('SELECT mapped_club_id AS id FROM legacy_club_candidates WHERE id = ?').get(extra) as
      { id: string };
    expect(place(waiting.memberId, id)?.is_current).toBe(1);
    expect(mailTo(waiting.memberId)).toEqual([]);
  });
});

describe('what the audit entry holds, to put a mistake right by hand', () => {
  const dataOf = (entityId: string): Record<string, unknown> => {
    const rows = combineRows(entityId);
    expect(rows).toHaveLength(1);
    return JSON.parse(rows.map((r) => r.metadata_json).join('')) as Record<string, unknown>;
  };
  const rowsById = (value: unknown): Record<string, [string, string]> => Object.fromEntries(
    (value as Array<{ id: string; status_before: string; status_after: string }>)
      .map((r) => [r.id, [r.status_before, r.status_after]]),
  );

  // Defect caught: two different clubs folded together in error cannot be told
  // apart again, because the entry leaves out something the combine moved.
  it('names every row of the extra club it moved or closed', async () => {
    const uploader = member('trail-uploader');
    const cover = insertMediaItem(db, { uploader_member_id: uploader });
    const kept = club('trail-kept');
    const extra = club('trail-extra', { status: 'inactive', cover_media_id: cover });
    const record = insertLegacyClubCandidate(db, { mapped_club_id: extra.id, classification: 'pre_populate' });
    const roster = insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: 'trail-legacy', legacy_club_candidate_id: record,
      resolution_status: 'promoted', resolved_club_id: extra.id,
    });
    const movedLeader = insertClubBootstrapLeader(db, { club_id: extra.id, legacy_member_id: 'trail-legacy' });
    insertLegacyPersonClubAffiliation(db, { legacy_member_id: 'trail-both', legacy_club_candidate_id: record });
    insertClubBootstrapLeader(db, { club_id: kept.id, legacy_member_id: 'trail-both' });
    const closedLeader = insertClubBootstrapLeader(db, { club_id: extra.id, legacy_member_id: 'trail-both' });
    const answer = insertClubViabilitySignal(db, { club_id: extra.id, member_id: uploader });
    const note = insertClubInsightNote(db, { club_id: extra.id, member_id: uploader, note_text: 'Private remark.' });
    const report = insertClubMemberReport(db, {
      club_id: extra.id, member_id: uploader, note_text: 'Private report.',
    });

    await confirm(ref(kept.id), ref(extra.id));

    const entry = dataOf(extra.id);
    expect(entry).toMatchObject({
      roster_row_ids: [roster],
      moved_old_leader_ids: [movedLeader],
      closed_old_leader_ids: [closedLeader],
      activity_answer_ids: [answer],
      note_ids: [note],
      dismissed_report_ids: [report],
      carried_cover_media_id: cover,
      extra_status_before: 'inactive',
    });
    // The ledger outlives an erasure, so it never holds what a member wrote.
    expect(JSON.stringify(entry)).not.toContain('Private');
  });

  // Defect caught: folding or joining an old record says which rows it had but
  // not what each one's answer was, so the answers it closed are gone.
  it('names each old-roster row an old record had and what became of it', async () => {
    const [kept, extra] = ['kept', 'extra'].map((word) => insertLegacyClubCandidate(db, {
      id: `lcc-trail-${word}`, display_name: `Trail Record ${word}`, country: 'Finland', classification: 'dormant',
    }));
    const waiting = insertMember(db, {
      id: 'combine-trail-waiting', slug: 'combine_trail_waiting', login_email: 'combine-trail-waiting@example.com',
      legacy_member_id: 'trail-waiting',
    });
    const seat = (recordId: string, who: string, resolution_status = 'pending'): string =>
      insertLegacyPersonClubAffiliation(db, {
        legacy_member_id: who, legacy_club_candidate_id: recordId, resolution_status,
      });
    const lifted = seat(kept, 'trail-waiting', 'rejected');
    const closed = seat(extra, 'trail-waiting', 'needs_review');
    const moves = seat(extra, 'trail-moves');
    const event = insertEvent(db, { host_legacy_club_candidate_id: extra });
    const source = { source_entity_type: 'legacy_club_candidate', source_entity_id: extra };
    const answer = insertClubViabilitySignal(db, { club_id: null, member_id: waiting, ...source });
    const note = insertClubInsightNote(db, { member_id: waiting, ...source });

    await confirm(ref(kept, 'old_record'), ref(extra, 'old_record'));
    const folded = dataOf(extra);
    expect([...(folded['roster_row_ids'] as string[])].sort()).toEqual([closed, moves].sort());
    expect(folded).toMatchObject({
      moved_roster_row_ids: [moves], moved_event_ids: [event], activity_answer_ids: [answer], note_ids: [note],
    });
    expect(rowsById(folded['roster_rows'])).toEqual({
      [lifted]: ['rejected', 'needs_review'], [closed]: ['needs_review', 'superseded'],
    });

    const listed = club('trail-listed');
    await confirm(ref(listed.id), ref(kept, 'old_record'));
    const joined = dataOf(kept);
    expect(joined).toMatchObject({
      moved_event_ids: [event], activity_answer_ids: [answer], note_ids: [note], people: [{ member_id: waiting }],
    });
    // The row closed by the first combine stays with the record it was closed on.
    expect([...(joined['roster_row_ids'] as string[])].sort()).toEqual([lifted, moves].sort());
    expect(rowsById(joined['roster_rows'])).toEqual({
      [lifted]: ['needs_review', 'confirmed_current'], [moves]: ['pending', 'promoted'],
    });
  });

  // Defect caught: a record listed in error cannot be unlisted, because the entry
  // counts what came with it and names none of it.
  it('names what came with an old record when an administrator lists it', async () => {
    const record = insertLegacyClubCandidate(db, {
      display_name: 'Trail Listed', city: 'Trail Listed Town', country: 'Finland', classification: 'dormant',
    });
    const row = insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: 'trail-listed', legacy_club_candidate_id: record,
    });
    const event = insertEvent(db, { host_legacy_club_candidate_id: record });
    const waiting = insertMember(db, {
      id: 'combine-trail-yes', slug: 'combine_trail_yes', login_email: 'combine-trail-yes@example.com',
      legacy_member_id: 'trail-yes',
    });
    const yes = insertLegacyPersonClubAffiliation(db, {
      legacy_member_id: 'trail-yes', legacy_club_candidate_id: record, resolution_status: 'needs_review',
    });
    const source = { source_entity_type: 'legacy_club_candidate', source_entity_id: record };
    const answer = insertClubViabilitySignal(db, { club_id: null, member_id: waiting, ...source });
    const note = insertClubInsightNote(db, { member_id: waiting, ...source });
    expect((await post(`candidates/${record}/promote`, { region: '', reasonText: '' })).status).toBe(303);

    const entries = db.prepare(`
      SELECT metadata_json FROM audit_entries
       WHERE action_type = 'admin.club_cleanup.promote' AND json_extract(metadata_json, '$.candidate_id') = ?`,
    ).all(record) as Array<{ metadata_json: string }>;
    expect(entries).toHaveLength(1);
    const entry = JSON.parse(entries.map((e) => e.metadata_json).join('')) as Record<string, unknown>;
    expect(entry).toMatchObject({
      hosted_events_linked: 1, moved_event_ids: [event],
      people: [{ member_id: waiting }], activity_answer_ids: [answer], note_ids: [note],
    });
    expect(rowsById(entry['roster_rows'])).toEqual({
      [row]: ['pending', 'promoted'], [yes]: ['needs_review', 'confirmed_current'],
    });
  });
});

describe('the possible duplicates an administrator is shown', () => {
  const pairOf = (a: string, b: string): string => `${ref(a)}|${ref(b)}`;
  const queue = async (): Promise<string> =>
    (await request(createApp()).get('/admin/club-cleanup').set('Cookie', cookie(ADMIN))).text;

  it('can be ruled different, and come back once one of them is renamed', async () => {
    const a = club('ruled-a', { city: 'Ruled Town' });
    const b = club('ruled-b', { city: 'Ruled Town' });
    const pair = pairOf(a.id, b.id);
    expect(await queue()).toContain(pair);

    expect((await post('duplicates/resolve', { pair, action: 'different', reasonText: 'Two clubs.' })).status).toBe(303);
    expect(await queue()).not.toContain(pair);

    db.prepare("UPDATE clubs SET name = 'Renamed Crew' WHERE id = ?").run(b.id);
    expect(await queue()).toContain(pair);
  });

  it('can be parked, which keeps the pair listed under who parked it', async () => {
    const a = club('parked-a', { city: 'Parked Town' });
    const b = club('parked-b', { city: 'Parked Town' });
    const pair = pairOf(a.id, b.id);
    await post('duplicates/resolve', { pair, action: 'park', reasonText: 'Asking the club.' });
    const page = await queue();
    expect(page).not.toContain(pair);
    expect(page).toContain('Club parked-a and Club parked-b');
  });

  it('leave the queue when combined, and a ruling on a settled pair writes nothing', async () => {
    const a = club('settled-a', { city: 'Settled Town' });
    const b = club('settled-b', { city: 'Settled Town' });
    const pair = pairOf(a.id, b.id);
    await confirm(ref(a.id), ref(b.id));
    expect(await queue()).not.toContain(pair);
    const before = count('SELECT COUNT(*) AS n FROM audit_entries');
    expect((await post('duplicates/resolve', { pair, action: 'different', reasonText: '' })).status).toBe(303);
    expect(count('SELECT COUNT(*) AS n FROM audit_entries')).toBe(before);
  });

  it('pair two old records only when they share a name', async () => {
    const record = (id: string, name: string) => insertLegacyClubCandidate(db, {
      id, display_name: name, city: 'Record Town', country: 'Finland', classification: 'dormant',
    });
    record('lcc-pair-a', 'Réunion Kickers');
    record('lcc-pair-b', 'reunion kickers');
    record('lcc-pair-c', 'Somebody Else');
    const page = await queue();
    expect(page).toContain('old_record:lcc-pair-a|old_record:lcc-pair-b');
    expect(page).not.toMatch(/old_record:lcc-pair-[ab]\|old_record:lcc-pair-c/);
  });
});

describe('finding the other club', () => {
  it('searches listed clubs and old records, and never offers the club itself', async () => {
    const first = club('search-first', { name: 'Searchable First' });
    const other = club('search-other', { name: 'Searchable Other' });
    const record = insertLegacyClubCandidate(db, {
      display_name: 'Searchable Record', country: 'Finland', classification: 'dormant',
    });
    const res = await request(createApp()).get('/admin/club-cleanup/combine')
      .query({ first: ref(first.id), q: 'searchable' }).set('Cookie', cookie(ADMIN));
    const second = (token: string): string => `second&#x3D;${encodeURIComponent(token)}`;
    expect(res.text).toContain(second(ref(other.id)));
    expect(res.text).toContain(second(ref(record, 'old_record')));
    expect(res.text).not.toContain(second(ref(first.id)));
  });
});

describe('promoting an old record a listed club already matches', () => {
  it('offers to combine them, and accepts a name that sets it apart', async () => {
    const listed = club('promo-listed', { name: 'Promo Crew', city: 'Promo Town' });
    const record = insertLegacyClubCandidate(db, {
      display_name: 'Promo Crew', city: 'Promo Town', country: 'Finland', classification: 'dormant',
    });
    const promote = (body: Record<string, string>) =>
      post(`candidates/${record}/promote`, { region: '', reasonText: '', ...body });
    const mapped = () => (db.prepare('SELECT mapped_club_id AS id FROM legacy_club_candidates WHERE id = ?').get(record) as
      { id: string | null }).id;

    const refused = await promote({});
    expect(refused.status).toBe(422);
    expect(refused.text).toContain(`first&#x3D;${encodeURIComponent(ref(listed.id))}`);
    expect(refused.text).toContain('name="distinctiveName"');
    expect(mapped()).toBeNull();

    expect((await promote({ distinctiveName: 'Harbour Kickers' })).status).toBe(303);
    expect(db.prepare('SELECT name FROM clubs WHERE id = ?').get(mapped())).toEqual({ name: 'Harbour Kickers' });
  });
});
