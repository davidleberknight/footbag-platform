/**
 * Admin freestyle-record curation: GET /admin/freestyle/records, GET and POST
 * /admin/freestyle/records/:id/edit.
 *
 * An admin-only surface to browse the freestyle world-record rows (all rows,
 * including superseded and low-confidence ones the public records page hides) and
 * edit one record's fields. A save updates the row and appends one audit entry in
 * one transaction; validation failures re-render with the submitted values; the
 * pre-go-live persona guard refuses a seeded-persona admin. There is no add-new or
 * delete path on this surface. This suite pins the admin gate, the browse of all
 * statuses, the field display, the persisted save with its one audit row, the
 * validation rules, and the persona guard.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf } from '../fixtures/flashCookie';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertFreestyleRecord, insertHistoricalPerson, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3968');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-00000000fe01';
const MEMBER_ID = 'bbbbbbbb-0000-0000-0000-00000000fe02';
const PERSONA_ADMIN_ID = 'member_persona_fse_rec';
const PERSON_ID = 'hp-record-holder';
const ADMIN2_ID = 'aaaaaaaa-0000-0000-0000-00000000fe03';

function cookieFor(memberId: string, role: 'admin' | 'member'): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role })}`;
}
const admin = () => cookieFor(ADMIN_ID, 'admin');
const admin2 = () => cookieFor(ADMIN2_ID, 'admin');

// A complete valid edit body for save_ok. Individual tests override a field.
function validBody(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    recordType:    'trick_consecutive',
    personId:      '',
    displayName:   'Edited Holder',
    trickName:     'Edited Trick',
    sortName:      '',
    addsCount:     '',
    valueNumeric:  '42',
    valueText:     '',
    achievedDate:  '2024-05-01',
    datePrecision: 'day',
    source:        'passback',
    confidence:    'verified',
    videoUrl:      '',
    videoTimecode: '',
    notes:         '',
    supersededBy:  '',
    ...overrides,
  };
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'fre_admin', display_name: 'FRE Admin', login_email: 'fre-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: 'fre_member', display_name: 'FRE Member', login_email: 'fre-member@example.com' });
  insertMember(db, { id: PERSONA_ADMIN_ID, slug: 'fre_persona', display_name: 'FRE Persona', login_email: 'fre-persona@example.com', is_admin: 1 });
  insertMember(db, { id: ADMIN2_ID, slug: 'fre_admin_two', display_name: 'FRE Admin Two', login_email: 'fre-admin2@example.com', is_admin: 1 });

  insertHistoricalPerson(db, { person_id: PERSON_ID, person_name: 'Real Historical Holder' });

  // A person-linked record for the display test.
  insertFreestyleRecord(db, {
    id: 'rec_linked', record_type: 'trick_consecutive_dex', person_id: PERSON_ID, display_name: null,
    trick_name: 'Linked Trick', value_numeric: 12, confidence: 'probable', achieved_date: '2023-03-03',
  });
  // A superseded, provisional record: the admin browse must show it though the
  // public page hides it.
  insertFreestyleRecord(db, {
    id: 'rec_super', record_type: 'trick_consecutive', display_name: 'Retired Holder',
    trick_name: 'Retired Trick', value_numeric: 5, confidence: 'provisional', superseded_by: 'rec_linked',
  });
  // The row the successful-save test mutates.
  insertFreestyleRecord(db, {
    id: 'rec_save_ok', record_type: 'trick_consecutive', display_name: 'Save Holder',
    trick_name: 'Save Trick', value_numeric: 20, confidence: 'probable',
  });
  // The row the validation-failure tests target; never successfully saved.
  insertFreestyleRecord(db, {
    id: 'rec_guard', record_type: 'trick_consecutive', display_name: 'Guard Holder',
    trick_name: 'Guard Trick', value_numeric: 9, confidence: 'probable',
  });
  // Save targets for the date-precision and text-cleaning cases, one per case.
  insertFreestyleRecord(db, {
    id: 'rec_month', record_type: 'trick_consecutive', display_name: 'Month Holder',
    trick_name: 'Month Trick', value_numeric: 7, confidence: 'probable',
  });
  insertFreestyleRecord(db, {
    id: 'rec_undated', record_type: 'trick_consecutive', display_name: 'Undated Holder',
    trick_name: 'Undated Trick', value_numeric: 7, confidence: 'probable', achieved_date: '2020-02-02',
  });
  insertFreestyleRecord(db, {
    id: 'rec_clean', record_type: 'trick_consecutive', display_name: 'Clean Holder',
    trick_name: 'Clean Trick', value_numeric: 7, confidence: 'probable',
  });
  // The row the Instagram video-link case saves.
  insertFreestyleRecord(db, {
    id: 'rec_video', record_type: 'trick_consecutive', display_name: 'Video Holder',
    trick_name: 'Video Trick', value_numeric: 7, confidence: 'probable',
  });
  // The row the curator-review-note case sets and then clears.
  insertFreestyleRecord(db, {
    id: 'rec_review', record_type: 'trick_consecutive', display_name: 'Review Holder',
    trick_name: 'Review Trick', value_numeric: 8, confidence: 'probable',
  });
  // Notes stored before cleaning existed: a run of spaces the cleaner collapses.
  insertFreestyleRecord(db, {
    id: 'rec_legacy_text', record_type: 'trick_consecutive', display_name: 'Legacy Holder',
    trick_name: 'Legacy Trick', value_numeric: 7, confidence: 'probable', notes: 'Stored   before   cleaning.',
  });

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

function recordRow(id: string) {
  return db.prepare(
    'SELECT record_type, display_name, person_id, trick_name, value_numeric, confidence, superseded_by, updated_at FROM freestyle_records WHERE id = ?',
  ).get(id) as { record_type: string; display_name: string | null; person_id: string | null; trick_name: string | null; value_numeric: number | null; confidence: string; superseded_by: string | null; updated_at: string };
}
function auditRows(id: string) {
  return db.prepare(
    `SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'freestyle.record.updated'`,
  ).all(id) as { metadata_json: string }[];
}

describe('GET /admin/freestyle/records — admin gate + browse', () => {
  it('renders 200 for an admin and lists all rows including a superseded one', async () => {
    const res = await get('/admin/freestyle/records', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Real Historical Holder'); // resolved from person_id
    expect(res.text).toContain('Retired Holder');         // superseded row shown
    expect(res.text).toContain('Superseded');
  });

  // Defect caught: each row carries the record type and confidence columns that
  // hold one value in nearly every row, or the hero repeats a row count, so the
  // curator scans clutter to find the holder and the action.
  it('lists each record as holder, trick, value, status and its edit action, with no row count', async () => {
    const res = await get('/admin/freestyle/records', admin());
    const row = res.text.match(/<tr>\s*<td>Real Historical Holder<\/td>([\s\S]*?)<\/tr>/);
    expect(row, 'the seeded holder row').not.toBeNull();
    expect((row![0].match(/<td>/g) ?? []).length).toBe(5);
    expect(res.text).not.toMatch(/\d+ row\(s\)/);
  });

  // Defect caught: the record-type filter offers stored codes such as
  // trick_consecutive_dex, which a curator has to decode, while the filter
  // still has to submit the code the search matches on.
  it('offers each record type by its plain name while submitting its stored code', async () => {
    const res = await get('/admin/freestyle/records', admin());
    const options = [...res.text.matchAll(/<option value="(trick_[a-z_]+)"[^>]*>([^<]*)<\/option>/g)];
    expect(options.map(o => o[1])).toContain('trick_consecutive_dex');
    for (const [, code, label] of options) {
      expect(label.trim(), code).not.toBe(code);
      expect(label, code).not.toContain('_');
    }
  });

  it('redirects an unauthenticated visitor to login', async () => {
    const res = await get('/admin/freestyle/records');
    expect(res.status).toBe(302);
  });

  it('returns 403 for a non-admin member', async () => {
    const res = await get('/admin/freestyle/records', cookieFor(MEMBER_ID, 'member'));
    expect(res.status).toBe(403);
  });
});

// The browse is the only place an admin can find one record among thousands, so
// it carries the search the record-curation story names: holder, trick name and
// record type.
describe('GET /admin/freestyle/records — search and filter', () => {
  it('narrows to the matching holder and drops the others', async () => {
    const res = await get('/admin/freestyle/records?q=Retired+Holder', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Retired Holder');
    expect(res.text).not.toContain('Save Holder');
    expect(res.text).not.toContain('Guard Holder');
  });

  it('matches a holder resolved from the linked historical person, not only a free-text name', async () => {
    const res = await get('/admin/freestyle/records?q=Real+Historical', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Real Historical Holder');
    expect(res.text).not.toContain('Retired Holder');
  });

  it('matches on the trick name', async () => {
    const res = await get('/admin/freestyle/records?q=Guard+Trick', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Guard Holder');
    expect(res.text).not.toContain('Save Holder');
  });

  it('matches case-insensitively', async () => {
    const res = await get('/admin/freestyle/records?q=retired+holder', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Retired Holder');
  });

  it('filters by record type', async () => {
    const res = await get('/admin/freestyle/records?recordType=trick_consecutive_dex', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Real Historical Holder');  // the only dex-typed row
    expect(res.text).not.toContain('Retired Holder');
  });

  it('combines the free text and the record-type filter', async () => {
    const res = await get('/admin/freestyle/records?q=Retired&recordType=trick_consecutive_dex', admin());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Retired Holder');      // right text, wrong type
    expect(res.text).toContain('No freestyle records match your search.');
  });

  it('ignores an unrecognised record type rather than emptying the browse', async () => {
    const res = await get('/admin/freestyle/records?recordType=not_a_type', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Retired Holder');
    expect(res.text).toContain('Save Holder');
  });

  it('shows an empty state when nothing matches, and offers a way back', async () => {
    const res = await get('/admin/freestyle/records?q=zzz_no_such_holder', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('No freestyle records match your search.');
    expect(res.text).toContain('Clear');
  });

  it('renders no clear control on the unfiltered browse', async () => {
    const res = await get('/admin/freestyle/records', admin());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('>Clear<');
  });
});

describe('GET /admin/freestyle/records/:id/edit — field display', () => {
  it('renders the editable fields, resolving a linked person name', async () => {
    const res = await get('/admin/freestyle/records/rec_linked/edit', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Real Historical Holder');         // resolved holder
    expect(res.text).toContain(`value="${PERSON_ID}"`);           // raw person id field
    expect(res.text).toContain('value="Linked Trick"');
    expect(res.text).toContain('value="trick_consecutive_dex" selected'); // record-type select
    expect(res.text).toContain('value="probable" selected');      // confidence select
  });

  it('returns 404 for an unknown record id', async () => {
    const res = await get('/admin/freestyle/records/nope_missing/edit', admin());
    expect(res.status).toBe(404);
  });
});

describe('POST /admin/freestyle/records/:id/edit — successful save', () => {
  it('persists the change, writes one audit row, stamps updated_at, and redirects', async () => {
    const res = await post('/admin/freestyle/records/rec_save_ok/edit', admin(),
      validBody({ trickName: 'Save Trick Edited', confidence: 'verified' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/freestyle/records/rec_save_ok/edit');

    const row = recordRow('rec_save_ok');
    expect(row.trick_name).toBe('Save Trick Edited');
    expect(row.confidence).toBe('verified');
    expect(row.value_numeric).toBe(42);
    expect(row.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    const audits = auditRows('rec_save_ok');
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('trick_name');
    expect(audits[0].metadata_json).toContain('confidence');
  });

  it('shows the saved banner on the follow-up GET, and only with the save cookie', async () => {
    const save = await post('/admin/freestyle/records/rec_save_ok/edit', admin(),
      validBody({ trickName: 'Save Trick Edited', confidence: 'verified' }));
    const res = await get(save.headers.location as string, `${admin()}; ${flashCookieOf(save)}`);
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="form-success-banner" role="status">Saved\./);

    const bare = await get('/admin/freestyle/records/rec_save_ok/edit?saved=1', admin());
    expect(bare.status).toBe(200);
    expect(bare.text).not.toContain('form-success-banner');
  });

  // Defect caught: a review note set in the editor reaching the database only, so
  // the next rebuild puts the seeded note back or loses it, or a cleared note
  // left behind hiding the record's trick link.
  it('saves a curator review note to the row and its save file, and clears it again', async () => {
    const reviewNote = () => (db.prepare('SELECT curator_review_note AS v FROM freestyle_records WHERE id = ?')
      .get('rec_review') as { v: string | null }).v;
    const saveBody = () => JSON.parse(fs.readFileSync(
      path.join(process.env.CURATOR_SAVES_DIR!, 'records', 'rec_review.json'), 'utf8')) as Record<string, unknown>;

    const set = await post('/admin/freestyle/records/rec_review/edit', admin(),
      validBody({ trickName: 'Review Trick', curatorReviewNote: 'Identity not yet settled.' }));
    expect(set.status).toBe(303);
    expect(reviewNote()).toBe('Identity not yet settled.');
    expect(saveBody().curator_review_note).toBe('Identity not yet settled.');
    expect(auditRows('rec_review').at(-1)!.metadata_json).toContain('curator_review_note');
    const page = await get('/admin/freestyle/records/rec_review/edit', admin());
    expect(page.text).toContain('>Identity not yet settled.</textarea>');

    const cleared = await post('/admin/freestyle/records/rec_review/edit', admin(),
      validBody({ trickName: 'Review Trick', curatorReviewNote: '' }));
    expect(cleared.status).toBe(303);
    expect(reviewNote()).toBeNull();
    expect(saveBody().curator_review_note).toBeNull();
  });

  it('accepts a valid linked person id and clears the display name', async () => {
    const res = await post('/admin/freestyle/records/rec_save_ok/edit', admin(),
      validBody({ personId: PERSON_ID, displayName: '', trickName: 'Now Linked' }));
    expect(res.status).toBe(303);
    const row = recordRow('rec_save_ok');
    expect(row.person_id).toBe(PERSON_ID);
    expect(row.display_name).toBeNull();
  });
});

describe('POST /admin/freestyle/records/:id/edit — validation', () => {
  it('rejects a record type outside the existing types', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ recordType: 'made_up_type' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Record type must be');
    expect(recordRow('rec_guard').record_type).toBe('trick_consecutive');
  });

  it('rejects a confidence outside the allowed set', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ confidence: 'legendary' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Confidence must be');
  });

  // Defect caught: an admin saves a record video link to a host outside
  // YouTube, Vimeo, TikTok and Instagram, which the record tables then show.
  it('rejects an off-platform video link on the video field and keeps the stored link', async () => {
    const videoBefore = (db.prepare('SELECT video_url FROM freestyle_records WHERE id = ?').get('rec_guard') as { video_url: string | null }).video_url;
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(),
      validBody({ videoUrl: 'https://www.facebook.com/watch/?v=1234567890' }));
    expect(res.status).toBe(422);
    expect(res.text).toMatch(/id="record-videoUrl"[\s\S]*?class="form-field-error"/);
    expect((db.prepare('SELECT video_url FROM freestyle_records WHERE id = ?').get('rec_guard') as { video_url: string | null }).video_url)
      .toBe(videoBefore);
  });

  // Defect caught: the platform rule refuses a link-only platform, so a
  // record posted only on Instagram cannot carry its video.
  it('accepts an Instagram record video link', async () => {
    const res = await post('/admin/freestyle/records/rec_video/edit', admin(),
      validBody({ videoUrl: 'https://www.instagram.com/p/DGlbm3quyxE/' }));
    expect(res.status).toBe(303);
    expect((db.prepare('SELECT video_url FROM freestyle_records WHERE id = ?').get('rec_video') as { video_url: string | null }).video_url)
      .toBe('https://www.instagram.com/p/DGlbm3quyxE/');
  });

  it('rejects a bad date precision', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ datePrecision: 'fortnight' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Date precision must be');
  });

  it('rejects a malformed achieved date', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ achievedDate: 'May 2024' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Achieved date must be');
  });

  it('rejects a non-existent linked person id and preserves submitted values', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(),
      validBody({ personId: 'hp-does-not-exist', trickName: 'Kept Trick' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Search for the historical record by name');
    expect(res.text).toContain('Kept Trick'); // submitted value survives
    // The forged id is not carried back as a choice; the picker offers the way forward.
    expect(res.text).toMatch(/name="personId" value=""/);
    expect(res.text).toContain('name="pick" value="open:person"');
  });

  it('rejects when neither a person id nor a display name is given', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(),
      validBody({ personId: '', displayName: '' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('linked historical record or a display name');
  });

  it('rejects a superseded-by that points at the row itself', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ supersededBy: 'rec_guard' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('cannot supersede itself');
  });

  it('rejects a superseded-by that references no record', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ supersededBy: 'rec_ghost' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('No record has that id');
  });

  it('rejects a non-numeric value and writes nothing', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ valueNumeric: 'lots' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Value must be');
    expect(recordRow('rec_guard').value_numeric).toBe(9);
    expect(auditRows('rec_guard')).toHaveLength(0);
  });

  it('returns 404 saving an unknown record id', async () => {
    const res = await post('/admin/freestyle/records/nope_missing/edit', admin(), validBody());
    expect(res.status).toBe(404);
  });
});

function storedRecord(id: string) {
  return db.prepare('SELECT * FROM freestyle_records WHERE id = ?').get(id) as Record<string, unknown>;
}

describe('POST /admin/freestyle/records/:id/edit — the achieved date is a real day its precision can claim', () => {
  // Defect caught: a date the calendar does not have, a day stored under a
  // precision that only knows the month, or a placeholder year before footbag
  // existed is saved and shown on the public records pages as a real date.
  it('refuses an impossible date, a month-precision day other than the first, and a pre-1970 year, writing nothing', async () => {
    const before = storedRecord('rec_guard');
    const cases: Array<[Record<string, string>, string]> = [
      [{ achievedDate: '2024-13-45' }, 'not a real calendar date'],
      [{ achievedDate: '2024-02-30' }, 'not a real calendar date'],
      [{ achievedDate: '2024-05-17', datePrecision: 'month' }, 'first of that month'],
      [{ achievedDate: '2024-05-01', datePrecision: 'year' }, 'first of January'],
      [{ achievedDate: '1905-07-03' }, 'in 1970 or later'],
    ];
    for (const [overrides, message] of cases) {
      const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody(overrides));
      expect(res.status, JSON.stringify(overrides)).toBe(422);
      expect(res.text, JSON.stringify(overrides)).toContain(message);
    }
    expect(storedRecord('rec_guard')).toEqual(before);
    expect(auditRows('rec_guard')).toHaveLength(0);
  });

  // Defect caught: the precision rule over-reaches and refuses the one form a
  // month-precision date is meant to take.
  it('saves a month-precision date entered as the first of the month', async () => {
    const res = await post('/admin/freestyle/records/rec_month/edit', admin(),
      validBody({ achievedDate: '2024-05-01', datePrecision: 'month' }));
    expect(res.status).toBe(303);
    expect(storedRecord('rec_month')).toMatchObject({ achieved_date: '2024-05-01', date_precision: 'month' });
  });

  // Defect caught: a record whose date is unknown can no longer be saved once a
  // precision is chosen, so a placeholder date cannot be cleared.
  it('allows an empty date whatever the precision', async () => {
    const res = await post('/admin/freestyle/records/rec_undated/edit', admin(),
      validBody({ achievedDate: '', datePrecision: 'year' }));
    expect(res.status).toBe(303);
    expect(storedRecord('rec_undated')).toMatchObject({ achieved_date: null, date_precision: 'year' });
  });
});

describe('POST /admin/freestyle/records — typed text is cleaned before it is stored', () => {
  // Defect caught: markup typed into a record's holder, trick or notes is stored
  // and served on the public records pages.
  it('stores the names, value text and notes without markup', async () => {
    const res = await post('/admin/freestyle/records/rec_clean/edit', admin(), validBody({
      displayName: '<b>Clean</b>   Holder',
      trickName: '<i>Clean</i> Trick',
      valueText: '<span>42 kicks</span>',
      notes: '<p>First   note.</p>\n\n\n\nSecond note.',
    }));
    expect(res.status).toBe(303);
    expect(storedRecord('rec_clean')).toMatchObject({
      display_name: 'Clean Holder', trick_name: 'Clean Trick', value_text: '42 kicks',
      notes: 'First note.\n\nSecond note.',
    });
  });

  // Defect caught: a source made only of markup passes the required check, so a
  // record is stored with no provenance.
  it('refuses a source that is only markup, and writes nothing', async () => {
    const before = storedRecord('rec_guard');
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(), validBody({ source: '<b></b>' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Source is required.');
    expect(storedRecord('rec_guard')).toEqual(before);
    expect(auditRows('rec_guard')).toHaveLength(0);
  });

  // Defect caught: a value stored before cleaning existed reads as edited on every
  // save, so the audit trail claims changes the curator never made.
  it('does not report a stored value that only differs by what cleaning removes', async () => {
    const res = await post('/admin/freestyle/records/rec_legacy_text/edit', admin(), validBody({
      displayName: 'Legacy Holder', trickName: 'Legacy Trick Renamed', notes: 'Stored before cleaning.',
    }));
    expect(res.status).toBe(303);
    const changed = (JSON.parse(auditRows('rec_legacy_text')[0].metadata_json) as { changedFields: string[] }).changedFields;
    expect(changed).toContain('trick_name');
    expect(changed).not.toContain('notes');
    expect(JSON.parse(auditRows('rec_legacy_text')[0].metadata_json).changes.trick_name)
      .toEqual({ before: 'Legacy Trick', after: 'Legacy Trick Renamed' });
  });

  // Defect caught: the own-repeat check compares the raw submission, so resending
  // the same record with the markup already gone makes a duplicate record.
  it('recognises a repeat of the admin\'s own create by its cleaned values', async () => {
    const dirty = validBody({ displayName: '<b>Repeat</b> Holder', trickName: 'Repeat Trick Cleaned' });
    const first = await post('/admin/freestyle/records', admin(), dirty);
    expect(first.status).toBe(303);
    const second = await post('/admin/freestyle/records', admin(),
      validBody({ displayName: 'Repeat Holder', trickName: 'Repeat Trick Cleaned' }));
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(first.headers.location);
    const rows = db.prepare('SELECT id FROM freestyle_records WHERE trick_name = ?').all('Repeat Trick Cleaned');
    expect(rows).toHaveLength(1);
  });
});

describe('freestyle records — add new', () => {
  it('shows a New Record button on the browse and a blank new form with defaults', async () => {
    const browse = await get('/admin/freestyle/records', admin());
    expect(browse.text).toContain('/admin/freestyle/records/new');
    expect(browse.text).toContain('New Record');

    const form = await get('/admin/freestyle/records/new', admin());
    expect(form.status).toBe(200);
    expect(form.text).toContain('New Record');
    expect(form.text).toContain('action="/admin/freestyle/records"');  // create target
    expect(form.text).toContain('value="day" selected');               // default precision
    expect(form.text).toContain('value="probable" selected');          // default confidence
  });

  it('creates a new record, writes one created audit row, and redirects to its edit page', async () => {
    const res = await post('/admin/freestyle/records', admin(),
      validBody({ displayName: 'Brand New Holder', trickName: 'Brand New Trick', valueNumeric: '77' }));
    expect(res.status).toBe(303);
    const loc = res.headers.location as string;
    expect(loc).toMatch(/^\/admin\/freestyle\/records\/[0-9a-f-]{36}\/edit$/);

    const newId = loc.replace('/admin/freestyle/records/', '').replace('/edit', '');
    const row = recordRow(newId);
    expect(row.display_name).toBe('Brand New Holder');
    expect(row.trick_name).toBe('Brand New Trick');
    expect(row.value_numeric).toBe(77);

    const audits = db.prepare(
      `SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'freestyle.record.created'`,
    ).all(newId) as { metadata_json: string }[];
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json).toContain('Brand New Trick');
  });

  it('a repeated identical create by the same admin reports the first create: 303 to the same record, no second row', async () => {
    // Defect caught: a re-posted create makes a second identical record, which then shows in every listing twice.
    const body = validBody({ displayName: 'Repeat Holder', trickName: 'Repeat Trick', valueNumeric: '88' });
    const first = await post('/admin/freestyle/records', admin(), body);
    expect(first.status).toBe(303);
    const countRows = () => (db.prepare(
      `SELECT COUNT(*) AS n FROM freestyle_records WHERE trick_name = 'Repeat Trick'`,
    ).get() as { n: number }).n;
    const rowsAfterFirst = countRows();
    const repeat = await post('/admin/freestyle/records', admin(), body);
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe(first.headers.location);
    expect(countRows()).toBe(rowsAfterFirst);
  });

  it("another admin's identical create is not this admin's repeat: it makes its own record", async () => {
    // Defect caught: a second admin's create is silently swallowed into a record they never made.
    // The table has no natural key, so identical records by two admins are both kept.
    const body = validBody({ displayName: 'Shared Holder', trickName: 'Shared Trick', valueNumeric: '89' });
    const first = await post('/admin/freestyle/records', admin(), body);
    expect(first.status).toBe(303);
    const other = await post('/admin/freestyle/records', admin2(), body);
    expect(other.status).toBe(303);
    expect(other.headers.location).not.toBe(first.headers.location);
  });

  it('the same admin re-posting with any field changed makes a new record, not a repeat', async () => {
    // Defect caught: a changed resubmit is swallowed into the first record, losing the new values.
    const body = validBody({ displayName: 'Change Holder', trickName: 'Change Trick', valueNumeric: '90' });
    const first = await post('/admin/freestyle/records', admin(), body);
    const changed = await post('/admin/freestyle/records', admin(), { ...body, valueNumeric: '91' });
    expect(changed.status).toBe(303);
    expect(changed.headers.location).not.toBe(first.headers.location);
  });

  it('re-renders the new form at 422 on invalid input, preserving submitted values', async () => {
    const res = await post('/admin/freestyle/records', admin(),
      validBody({ confidence: 'legendary', trickName: 'Attempted New Trick' }));
    expect(res.status).toBe(422);
    expect(res.text).toContain('Confidence must be');
    expect(res.text).toContain('New Record');               // still the new form
    expect(res.text).toContain('Attempted New Trick');      // submitted value survives
    expect(res.text).toContain('action="/admin/freestyle/records"');
  });

  it('refuses create for a non-admin (403), an unauthenticated visitor (302), and a seeded persona (403)', async () => {
    const member = await post('/admin/freestyle/records', cookieFor(MEMBER_ID, 'member'), validBody());
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/records', undefined, validBody());
    expect(anon.status).toBe(302);
    const persona = await post('/admin/freestyle/records', cookieFor(PERSONA_ADMIN_ID, 'admin'), validBody({ displayName: 'Persona New' }));
    expect(persona.status).toBe(403);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM freestyle_records WHERE display_name = 'Persona New'`).get()).toEqual({ n: 0 });
  });
});

describe('POST /admin/freestyle/records/:id/edit — write gate', () => {
  it('returns 403 for a non-admin and 302 for an unauthenticated visitor, writing nothing', async () => {
    const member = await post('/admin/freestyle/records/rec_guard/edit', cookieFor(MEMBER_ID, 'member'), validBody({ trickName: 'Hijacked' }));
    expect(member.status).toBe(403);
    const anon = await post('/admin/freestyle/records/rec_guard/edit', undefined, validBody({ trickName: 'Hijacked' }));
    expect(anon.status).toBe(302);
    expect(recordRow('rec_guard').trick_name).toBe('Guard Trick');
  });

  it('refuses a seeded-persona admin (403) and writes nothing', async () => {
    const res = await post('/admin/freestyle/records/rec_guard/edit', cookieFor(PERSONA_ADMIN_ID, 'admin'), validBody({ trickName: 'Persona Trick' }));
    expect(res.status).toBe(403);
    expect(recordRow('rec_guard').trick_name).toBe('Guard Trick');
    expect(auditRows('rec_guard')).toHaveLength(0);
  });
});

describe('freestyle records — the holder is chosen from a search, never typed', () => {
  const chooses = (id: string) => `name="pick" value="choose:person:${id}"`;

  // Defect caught: the holder search finds nothing an admin can choose, loses
  // what they had typed in the rest of the form, or saves the record while
  // they were only searching.
  it('searches historical records by name, keeps the typed fields and saves nothing', async () => {
    const before = recordRow('rec_guard');
    const res = await post('/admin/freestyle/records/rec_guard/edit', admin(),
      validBody({ trickName: 'Typed While Searching', pick: 'search:person', pick_q: 'real historical' }));
    expect(res.status).toBe(200);
    expect(res.text).toContain(chooses(PERSON_ID));
    expect(res.text).toContain('value="Typed While Searching"');
    expect(recordRow('rec_guard')).toEqual(before);
    expect(auditRows('rec_guard')).toHaveLength(0);
  });

  // Defect caught: a chosen record is not carried into the form, so Save
  // stores no holder; or Remove leaves the old holder in place.
  it('carries a chosen record into the form, and Remove clears it', async () => {
    const chosen = await post('/admin/freestyle/records/rec_guard/edit', admin(),
      validBody({ pick: `choose:person:${PERSON_ID}` }));
    expect(chosen.status).toBe(200);
    expect(chosen.text).toMatch(new RegExp(`name="personId" value="${PERSON_ID}"`));
    expect(chosen.text).toContain('Real Historical Holder');

    const removed = await post('/admin/freestyle/records/rec_guard/edit', admin(),
      validBody({ personId: PERSON_ID, pick: 'remove:person' }));
    expect(removed.text).toMatch(/name="personId" value=""/);
  });

  // Defect caught: searching on the new-record form creates a record.
  it('searches from the new-record form without creating one', async () => {
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM freestyle_records').get() as { n: number }).n;
    const before = count();
    const res = await post('/admin/freestyle/records', admin(),
      validBody({ pick: 'search:person', pick_q: 'real historical' }));
    expect(res.status).toBe(200);
    expect(res.text).toContain(chooses(PERSON_ID));
    expect(count()).toBe(before);
  });
});
