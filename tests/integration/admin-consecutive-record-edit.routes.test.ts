/**
 * Admin consecutive-kicks curation: GET /admin/freestyle/consecutive-records and
 * GET/POST /admin/freestyle/consecutive-records/:id/edit.
 *
 * An admin-only surface to browse consecutive-kicks records grouped by section and
 * record type, and edit one row keyed on its stable surrogate id. A save updates the
 * row and appends one audit entry in one transaction; validation failures re-render
 * with submitted values; the display position must be a unique positive whole
 * number; the pre-go-live persona guard refuses a seeded-persona admin. There is no
 * add or remove path on this surface. This suite pins the admin gate, the grouped
 * browse, the field display, the persisted save with its one audit row, the
 * validation rules (including the unique display position), and the persona guard.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertConsecutiveKicksRecord, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3972');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-00000000ck01';
const MEMBER_ID = 'bbbbbbbb-0000-0000-0000-00000000ck02';
const PERSONA_ADMIN_ID = 'member_persona_ck_edit';
const ADMIN2_ID = 'aaaaaaaa-0000-0000-0000-00000000ck03';

function cookieFor(memberId: string, role: 'admin' | 'member'): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role })}`;
}
const admin = () => cookieFor(ADMIN_ID, 'admin');
const admin2 = () => cookieFor(ADMIN2_ID, 'admin');

// A full valid body for a given display position. Individual tests override a field.
function bodyFor(sortOrder: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    sortOrder,
    section:    'Highest Official Scores',
    subsection: 'Singles 20K+',
    discipline:   'Open Singles',
    year:       '2020',
    rank:       '1',
    player1:    'A Player',
    player2:    '',
    score:      '30000',
    note:       '',
    eventDate:  '2020-01-01',
    eventName:  'Test Event',
    location:   'Testville',
    ...overrides,
  };
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'ck_admin', display_name: 'CK Admin', login_email: 'ck-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: 'ck_member', display_name: 'CK Member', login_email: 'ck-member@example.com' });
  insertMember(db, { id: PERSONA_ADMIN_ID, slug: 'ck_persona', display_name: 'CK Persona', login_email: 'ck-persona@example.com', is_admin: 1 });
  insertMember(db, { id: ADMIN2_ID, slug: 'ck_admin_two', display_name: 'CK Admin Two', login_email: 'ck-admin2@example.com', is_admin: 1 });

  // Rows across sections/record types for the grouped browse.
  insertConsecutiveKicksRecord(db, { id: 'ck_wr', sort_order: 401, section: 'Official World Records', subsection: 'Current', discipline: 'Open Singles', player_1: 'WR Holder', score: 50000 });
  insertConsecutiveKicksRecord(db, { id: 'ck_prog', sort_order: 501, section: 'World Record Progression', subsection: 'History', discipline: 'Women Singles', player_1: 'Prog Player', score: 40000 });
  // The row the successful-save test mutates.
  insertConsecutiveKicksRecord(db, { id: 'ck_save', sort_order: 101, section: 'Highest Official Scores', subsection: 'Singles 20K+', discipline: 'Open Singles', player_1: 'Save Player', score: 30000 });
  // The row the validation-failure tests target; never successfully saved.
  insertConsecutiveKicksRecord(db, { id: 'ck_guard', sort_order: 102, section: 'Highest Official Scores', subsection: 'Singles 20K+', discipline: 'Open Singles', player_1: 'Guard Player', score: 25000 });
  // Holds display position 999, so editing another row to 999 collides.
  insertConsecutiveKicksRecord(db, { id: 'ck_other', sort_order: 999, section: 'Highest Official Scores', subsection: 'Singles 20K+', discipline: 'Open Singles', player_1: 'Other Player', score: 20000 });
  // The row the delete test removes.
  insertConsecutiveKicksRecord(db, { id: 'ck_del', sort_order: 888, section: 'Milestone Firsts', subsection: 'Firsts', discipline: 'Open Singles', player_1: 'Delete Player', score: 15000 });
  // The row the confirm-step tests show; never deleted.
  insertConsecutiveKicksRecord(db, { id: 'ck_confirm', sort_order: 777, section: 'Milestone Firsts', subsection: 'Firsts', discipline: 'Women Singles', player_1: 'Confirm Player', score: 12000 });
  // Text-cleaning targets: one save row, and one whose note was stored before
  // cleaning existed (a run of spaces the cleaner collapses).
  insertConsecutiveKicksRecord(db, { id: 'ck_clean', sort_order: 661, section: 'Highest Official Scores', subsection: 'Singles 20K+', discipline: 'Open Singles', player_1: 'Clean Player', score: 21000 });
  insertConsecutiveKicksRecord(db, { id: 'ck_legacy_text', sort_order: 662, section: 'Highest Official Scores', subsection: 'Singles 20K+', discipline: 'Open Singles', player_1: 'Legacy Player', score: 21000, note: 'Stored   before   cleaning.' });

  createApp = await importApp();
});

afterAll(() => { db.close(); cleanupTestDb(dbPath); });

async function get(path: string, cookie?: string) {
  const req = request(await createApp()).get(path);
  if (cookie) req.set('Cookie', cookie);
  return req;
}
async function post(path: string, cookie: string | undefined, body: Record<string, string>) {
  const req = request(await createApp()).post(path).type('form').send(body);
  if (cookie) req.set('Cookie', cookie);
  return req;
}

function ckRow(id: string) {
  return db.prepare(
    'SELECT sort_order, section, player_1, score, updated_at FROM consecutive_kicks_records WHERE id = ?',
  ).get(id) as { sort_order: number; section: string; player_1: string | null; score: number | null; updated_at: string };
}
function ckAudit(id: string) {
  return db.prepare(
    `SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'freestyle.consecutive_record.updated'`,
  ).all(id) as { metadata_json: string }[];
}
function ckAuditByAction(id: string, actionType: string) {
  return db.prepare(
    'SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
  ).all(id, actionType) as { metadata_json: string }[];
}
function ckExists(id: string): boolean {
  return db.prepare('SELECT 1 FROM consecutive_kicks_records WHERE id = ?').get(id) !== undefined;
}

describe('GET /admin/freestyle/consecutive-records — admin gate + grouped browse', () => {
  it('renders 200 for an admin, grouped by section and record type', async () => {
    const res = await get('/admin/freestyle/consecutive-records', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Official World Records');
    expect(res.text).toContain('World Record Progression');
    expect(res.text).toContain('Highest Official Scores');
    expect(res.text).toContain('Women Singles');   // record-type heading
    expect(res.text).toContain('WR Holder');        // a row's players
  });

  // Defect caught: each row leads with its global display position, a number a
  // curator does not use to find a record, or the hero repeats a row count.
  it('lists each record as players, score and its edit action, with no position or row count', async () => {
    const res = await get('/admin/freestyle/consecutive-records', admin());
    const row = res.text.match(/<tr>\s*<td>WR Holder[^<]*<\/td>([\s\S]*?)<\/tr>/);
    expect(row, 'the seeded holder row').not.toBeNull();
    expect((row![0].match(/<td>/g) ?? []).length).toBe(3);
    expect(res.text).not.toMatch(/\d+ row\(s\)/);
  });

  it('redirects an unauthenticated visitor to login', async () => {
    const res = await get('/admin/freestyle/consecutive-records');
    expect(res.status).toBe(302);
  });

  it('returns 403 for a non-admin member', async () => {
    const res = await get('/admin/freestyle/consecutive-records', cookieFor(MEMBER_ID, 'member'));
    expect(res.status).toBe(403);
  });
});

describe('GET /admin/freestyle/consecutive-records/:id/edit — field display', () => {
  it('renders the editable fields', async () => {
    const res = await get('/admin/freestyle/consecutive-records/ck_save/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('value="101"');          // display position
    expect(res.text).toContain('value="Save Player"');
    expect(res.text).toContain('value="30000"');        // score
    expect(res.text).toContain('value="Open Singles"');
  });

  it('returns 404 for an unknown id', async () => {
    const res = await get('/admin/freestyle/consecutive-records/nope_missing/edit', admin());
    expect(res.status).toBe(404);
  });
});

describe('POST /admin/freestyle/consecutive-records/:id/edit — successful save', () => {
  it('persists the change, writes one audit row, stamps updated_at, and redirects', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_save/edit', admin(),
      bodyFor('101', { player1: 'Save Player Edited', score: '31000' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/consecutive-records/ck_save/edit');
    expect(flashValueOf(res)).toBe('admin_saved:/admin/freestyle/consecutive-records/ck_save/edit');

    const row = ckRow('ck_save');
    expect(row.player_1).toBe('Save Player Edited');
    expect(row.score).toBe(31000);
    expect(row.sort_order).toBe(101);                    // keeping its own position is not a collision
    expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const audits = ckAudit('ck_save');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('player_1');
    expect(audits[0].metadata_json).toContain('score');
    expect(JSON.parse(audits[0].metadata_json).changes).toMatchObject({
      player_1: { before: 'Save Player', after: 'Save Player Edited' }, score: { before: 30000, after: 31000 },
    });
  });

  it('shows the saved banner on the follow-up GET, and only with the save cookie', async () => {
    const save = await post('/admin/freestyle/consecutive-records/ck_save/edit', admin(),
      bodyFor('101', { player1: 'Save Player Edited', score: '31000' }));
    const res = await get(save.headers.location as string, `${admin()}; ${flashCookieOf(save)}`);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="form-success-banner" role="status">Saved\./);

    const bare = await get('/admin/freestyle/consecutive-records/ck_save/edit?saved=1', admin());
    expect(bare.status).toBe(200);
    expect(bare.text).not.toContain('form-success-banner');
  });
});

describe('POST /admin/freestyle/consecutive-records/:id/edit — validation', () => {
  it('rejects an empty section, subsection, or record type', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_guard/edit', admin(), bodyFor('102', { section: '' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Section is required.');
    expect(ckRow('ck_guard').section).toBe('Highest Official Scores');
  });

  it('rejects a non-numeric score', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_guard/edit', admin(), bodyFor('102', { score: 'lots' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Score must be');
  });

  it('rejects a display position below one', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_guard/edit', admin(), bodyFor('0'));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Display position must be');
  });

  it('rejects a display position already used by another row, and writes nothing', async () => {
    // 999 is held by ck_other.
    const res = await post('/admin/freestyle/consecutive-records/ck_guard/edit', admin(), bodyFor('999', { player1: 'Kept Player' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('already used by another row');
    expect(res.text).toContain('Kept Player');           // submitted value survives
    expect(ckRow('ck_guard').sort_order).toBe(102);       // unchanged
    expect(ckAudit('ck_guard')).toHaveLength(0);
  });

  it('returns 404 saving an unknown id', async () => {
    const res = await post('/admin/freestyle/consecutive-records/nope_missing/edit', admin(), bodyFor('5'));
    expect(res.status).toBe(404);
  });
});

function storedCk(id: string) {
  return db.prepare('SELECT * FROM consecutive_kicks_records WHERE id = ?').get(id) as Record<string, unknown>;
}

describe('consecutive-kicks records — typed text is cleaned before it is stored', () => {
  // Defect caught: markup typed into a player, event or note is stored and served
  // on the public records page.
  it('stores the names, event and note without markup', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_clean/edit', admin(), bodyFor('661', {
      player1: '<b>Clean</b>   Player',
      eventName: '<i>Worlds</i> 2020',
      location: '<span>Testville</span>',
      note: '<p>First   line.</p>\n\n\n\nSecond line.',
    }));
    expect(res.status).toBe(303);
    expect(storedCk('ck_clean')).toMatchObject({
      player_1: 'Clean Player', event_name: 'Worlds 2020', location: 'Testville', note: 'First line.\n\nSecond line.',
    });
  });

  // Defect caught: a section made only of markup passes the required check, so a
  // row is grouped under a blank heading.
  it('refuses a section that is only markup, and writes nothing', async () => {
    const before = storedCk('ck_guard');
    const res = await post('/admin/freestyle/consecutive-records/ck_guard/edit', admin(), bodyFor('102', { section: '<b></b>' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Section is required.');
    expect(storedCk('ck_guard')).toEqual(before);
    expect(ckAudit('ck_guard')).toHaveLength(0);
  });

  // Defect caught: a value stored before cleaning existed reads as edited on every
  // save, so the audit trail claims changes the curator never made.
  it('does not report a stored value that only differs by what cleaning removes', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_legacy_text/edit', admin(), bodyFor('662', {
      player1: 'Legacy Player Renamed', note: 'Stored before cleaning.',
    }));
    expect(res.status).toBe(303);
    const changed = (JSON.parse(ckAudit('ck_legacy_text')[0].metadata_json) as { changedFields: string[] }).changedFields;
    expect(changed).toContain('player_1');
    expect(changed).not.toContain('note');
  });

  // Defect caught: the own-repeat check compares the raw submission, so resending
  // the same row with the markup already gone is refused as a position clash.
  it("recognises a repeat of the admin's own create by its cleaned values", async () => {
    const first = await post('/admin/freestyle/consecutive-records', admin(),
      bodyFor('254', { section: 'Milestone Firsts', player1: '<b>Repeat</b> Clean' }));
    expect(first.status).toBe(303);
    const repeat = await post('/admin/freestyle/consecutive-records', admin(),
      bodyFor('254', { section: 'Milestone Firsts', player1: 'Repeat Clean' }));
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe(first.headers.location);
  });
});

describe('POST /admin/freestyle/consecutive-records/:id/edit — write gate', () => {
  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, writing nothing', async () => {
    const member = await post('/admin/freestyle/consecutive-records/ck_guard/edit', cookieFor(MEMBER_ID, 'member'), bodyFor('102', { player1: 'Hijacked' }));
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/consecutive-records/ck_guard/edit', undefined, bodyFor('102', { player1: 'Hijacked' }));
    expect(anon.status).toBe(302);
    expect(ckRow('ck_guard').player_1).toBe('Guard Player');
  });

  it('refuses a seeded-persona admin (403) and writes nothing', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_guard/edit', cookieFor(PERSONA_ADMIN_ID, 'admin'), bodyFor('102', { player1: 'Persona Player' }));
    expect(res.status).toBe(403);
    expect(ckRow('ck_guard').player_1).toBe('Guard Player');
    expect(ckAudit('ck_guard')).toHaveLength(0);
  });
});

describe('consecutive-kicks records — add new', () => {
  it('shows a New Record button on the browse and a blank new form', async () => {
    const browse = await get('/admin/freestyle/consecutive-records', admin());
    expect(browse.text).toContain('/admin/freestyle/consecutive-records/new');

    const form = await get('/admin/freestyle/consecutive-records/new', admin());
    expect(form.status).toBe(200);
    expect(form.text).toContain('action="/admin/freestyle/consecutive-records"'); // create target
  });

  it('creates a new row, writes one created audit row, and redirects to its edit page', async () => {
    const res = await post('/admin/freestyle/consecutive-records', admin(),
      bodyFor('250', { section: 'Milestone Firsts', discipline: 'Open Doubles', player1: 'New Player' }));
    expect(res.status).toBe(303);
    const loc = res.headers.location as string;
    expect(loc).toMatch(/^\/admin\/freestyle\/consecutive-records\/[0-9a-f-]{36}\/edit$/);

    const newId = loc.replace('/admin/freestyle/consecutive-records/', '').replace('/edit', '');
    const row = ckRow(newId);
    expect(row.sort_order).toBe(250);
    expect(row.player_1).toBe('New Player');

    const audits = ckAuditByAction(newId, 'freestyle.consecutive_record.created');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('Open Doubles');
  });

  it('a repeated identical create by the same admin reports the first create: 303 to the same row, no second row', async () => {
    // Defect caught: a re-posted create shows "already used by another row" for the row this admin just made.
    const body = bodyFor('251', { section: 'Milestone Firsts', discipline: 'Open Doubles', player1: 'Repeat Player' });
    const first = await post('/admin/freestyle/consecutive-records', admin(), body);
    expect(first.status).toBe(303);
    const repeat = await post('/admin/freestyle/consecutive-records', admin(), body);
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe(first.headers.location);
    const newId = (first.headers.location as string)
      .replace('/admin/freestyle/consecutive-records/', '').replace('/edit', '');
    expect(ckAuditByAction(newId, 'freestyle.consecutive_record.created')).toHaveLength(1);
  });

  it("another admin's identical create at a position this admin filled is refused at 422, not reported as theirs", async () => {
    // Defect caught: a second admin is sent to a row they did not create as if they had.
    const body = bodyFor('252', { section: 'Milestone Firsts', discipline: 'Open Doubles', player1: 'Shared Player' });
    expect((await post('/admin/freestyle/consecutive-records', admin(), body)).status).toBe(303);
    const other = await post('/admin/freestyle/consecutive-records', admin2(), body);
    expect(other.status).toBe(422);
    expect(other.text).toContain('already used by another row');
  });

  it('the same admin re-posting with any field changed is refused at 422: the first row stands', async () => {
    // Defect caught: a second tab with a different score is told it was saved while the first row stands.
    const body = bodyFor('253', { section: 'Milestone Firsts', discipline: 'Open Doubles', player1: 'Edit Player' });
    expect((await post('/admin/freestyle/consecutive-records', admin(), body)).status).toBe(303);
    const changed = await post('/admin/freestyle/consecutive-records', admin(), { ...body, score: '31000' });
    expect(changed.status).toBe(422);
  });

  it('re-renders the new form at 422 on a display position already in use', async () => {
    const res = await post('/admin/freestyle/consecutive-records', admin(), bodyFor('999', { player1: 'Dup Attempt' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('already used by another row');
    expect(res.text).toContain('action="/admin/freestyle/consecutive-records"'); // still the new form
    expect(res.text).toContain('Dup Attempt');                  // submitted value survives
  });

  it('refuses create for a non-admin (403), unauthenticated visitor (302), and seeded persona (403)', async () => {
    const member = await post('/admin/freestyle/consecutive-records', cookieFor(MEMBER_ID, 'member'), bodyFor('260'));
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/consecutive-records', undefined, bodyFor('261'));
    expect(anon.status).toBe(302);
    const persona = await post('/admin/freestyle/consecutive-records', cookieFor(PERSONA_ADMIN_ID, 'admin'), bodyFor('262', { player1: 'Persona New' }));
    expect(persona.status).toBe(403);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM consecutive_kicks_records WHERE sort_order IN (260,261,262)`).get()).toEqual({ n: 0 });
  });
});

// A deletion cannot be undone, so the edit page's Delete control opens a confirm
// page naming the row, and only the confirm page's button posts.
describe('GET /admin/freestyle/consecutive-records/:id/delete — confirm step', () => {
  it('links Delete Record on the edit page to the confirm page, not straight to a delete', async () => {
    const res = await get('/admin/freestyle/consecutive-records/ck_confirm/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('<a href="/admin/freestyle/consecutive-records/ck_confirm/delete" class="btn btn-outline btn-sm">Delete Record</a>');
    expect(res.text).not.toMatch(/<form[^>]*action="\/admin\/freestyle\/consecutive-records\/ck_confirm\/delete"/);
  });

  it('names the row, warns that deletion is final, and posts only from its own button', async () => {
    const res = await get('/admin/freestyle/consecutive-records/ck_confirm/delete', admin());
    expect(res.status).toBe(200);
    // The admin reads a consequence before the final button, not an empty box.
    expect(res.text).toMatch(/<p class="notice notice-warn" role="alert">[^<]{20,}<\/p>/);
    // The row named is the seeded one: its players, record type and score.
    expect(res.text).toContain('Confirm Player');
    expect(res.text).toContain('Women Singles');
    expect(res.text).toContain('<dd>12000</dd>');
    expect(res.text).toMatch(/<form method="POST" action="\/admin\/freestyle\/consecutive-records\/ck_confirm\/delete"[^>]*>\s*<button type="submit" class="btn btn-outline">Delete Record<\/button>/);
    expect(res.text).toContain('href="/admin/freestyle/consecutive-records/ck_confirm/edit"');
    // Opening the confirm page deletes nothing.
    expect(ckExists('ck_confirm')).toBe(true);
  });

  it('returns 404 for an unknown id', async () => {
    const res = await get('/admin/freestyle/consecutive-records/nope_missing/delete', admin());
    expect(res.status).toBe(404);
  });

  it('refuses the confirm page to a non-admin (403) and an unauthenticated visitor (302)', async () => {
    const member = await get('/admin/freestyle/consecutive-records/ck_confirm/delete', cookieFor(MEMBER_ID, 'member'));
    expect(member.status).toBe(403);
    const anon = await get('/admin/freestyle/consecutive-records/ck_confirm/delete');
    expect(anon.status).toBe(302);
  });
});

describe('POST /admin/freestyle/consecutive-records/:id/delete — remove', () => {
  it('refuses delete for a non-admin (403), unauthenticated visitor (302), and seeded persona (403), removing nothing', async () => {
    const member = await post('/admin/freestyle/consecutive-records/ck_del/delete', cookieFor(MEMBER_ID, 'member'), {});
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/consecutive-records/ck_del/delete', undefined, {});
    expect(anon.status).toBe(302);
    const persona = await post('/admin/freestyle/consecutive-records/ck_del/delete', cookieFor(PERSONA_ADMIN_ID, 'admin'), {});
    expect(persona.status).toBe(403);
    expect(ckExists('ck_del')).toBe(true);
  });

  it('returns 404 deleting an unknown id', async () => {
    const res = await post('/admin/freestyle/consecutive-records/nope_missing/delete', admin(), {});
    expect(res.status).toBe(404);
  });

  it('hard-deletes the row, writes one deleted audit row, and redirects to the browse', async () => {
    const res = await post('/admin/freestyle/consecutive-records/ck_del/delete', admin(), {});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/consecutive-records');
    expect(ckExists('ck_del')).toBe(false);

    const audits = ckAuditByAction('ck_del', 'freestyle.consecutive_record.deleted');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('Delete Player'); // recoverable metadata
    expect(audits[0].metadata_json).toContain('Milestone Firsts');
    expect(JSON.parse(audits[0].metadata_json).changes.score).toEqual({ before: 15000, after: null });
  });
});
