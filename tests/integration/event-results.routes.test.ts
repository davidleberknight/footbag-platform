/**
 * An event's results and attendance, from its organizers' side and an
 * administrator's.
 *
 * The contract: only a current organizer uploads results, and only from the
 * event's last day. The file is read into a preview that writes nothing; the
 * commit writes the results, completes the event, and marks every placing
 * member with a confirmed registration attended, granting a Tier 0 member
 * Active Player status and telling them so. Every named competitor must match
 * a confirmed registration: a name that does not refuses the upload, naming its
 * row, and nothing is written. A division that
 * already has results takes no more rows. The attendance screen marks the
 * rest, once each. An administrator marks or unmarks attendance with a
 * reason, and unmarking leaves the Active Player grant. A sanctioned event
 * whose results are overdue shows the "sanctioning requirements not met"
 * badge, and its organizers have a dashboard item until what is owed is done.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { flashCookieOf } from '../fixtures/flashCookie';
import { isoDaysFromNow } from '../fixtures/clock';
import {
  createMemberAtTier,
  completeOnboarding,
  createTestSessionJwt,
  insertMember,
  insertActivePlayerGrant,
  insertEvent,
  insertEventOrganizer,
  insertDiscipline,
  insertRegistration,
  insertRegistrationDisciplineSelection,
  insertResultsUpload,
  insertResultEntry,
  insertResultParticipant,
  insertMemberAnnouncement,
  insertEventResultsException,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4983');

let createApp: Awaited<ReturnType<typeof importApp>>;
let eventServiceModule: typeof import('../../src/services/eventService');
let resultsFileModule: typeof import('../../src/services/eventResultsFile');

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function makeMember(id: string, name: string, tier: 'tier0' | 'tier1' | 'tier2' = 'tier1', hp?: string): string {
  return withDb((db) => {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier,
      memberOverrides: { display_name: name, login_email: `${id}@example.com`, ...(hp ? { historical_person_id: hp } : {}) },
    });
    completeOnboarding(db, id);
    return id;
  });
}

const day = (iso: string): string => iso.slice(0, 10);

interface SeededEvent { id: string; base: string; singles: string; doubles: string }

function seedEvent(o: { endDaysAgo?: number; sanctioned?: boolean; organizers?: string[]; singlesOnly?: boolean } = {}): SeededEvent {
  return withDb((db) => {
    const end = day(isoDaysFromNow(-(o.endDaysAgo ?? 2)));
    const id = insertEvent(db, {
      title: `Results Test ${Math.random().toString(36).slice(2, 8)}`,
      status: 'reg_open',
      start_date: end,
      end_date: end,
      ...(o.sanctioned ? { sanction_status: 'approved' } : {}),
    });
    for (const m of o.organizers ?? [olive]) insertEventOrganizer(db, id, m);
    const singles = insertDiscipline(db, id, { name: 'Open Singles Footbag Net', discipline_category: 'net', team_type: 'singles', gender_eligibility: 'open', division_class: 'open', offers_prize_money: 1, sort_order: 1 });
    const doubles = o.singlesOnly ? '' : insertDiscipline(db, id, { name: 'Open Doubles Footbag Net', discipline_category: 'net', team_type: 'doubles', gender_eligibility: 'open', division_class: 'open', sort_order: 2 });
    const tag = (db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { tag_normalized: string }).tag_normalized;
    return { id, base: `/events/${tag.slice(1)}`, singles, doubles };
  });
}

function register(ev: SeededEvent, memberId: string, o: { status?: 'confirmed' | 'pending' | 'canceled'; amateur?: 0 | 1 } = {}): string {
  return withDb((db) => {
    const reg = insertRegistration(db, ev.id, memberId, { status: o.status ?? 'confirmed' });
    insertRegistrationDisciplineSelection(db, reg, ev.singles, { enters_as_amateur: o.amateur ?? 0 });
    return reg;
  });
}

const HEADER = 'division,category,place,player,partner,score\n';

function upload(memberId: string, ev: SeededEvent, csv: string | Buffer) {
  return request(createApp()).post(`${ev.base}/results/preview`).set('Cookie', cookieFor(memberId))
    .attach('results_file', typeof csv === 'string' ? Buffer.from(csv) : csv, 'results.csv');
}

function commitStep(memberId: string, ev: SeededEvent, csv: string, step: 'commit' | 'check', extra: Record<string, string> = {}) {
  let r = request(createApp()).post(`${ev.base}/results`).set('Cookie', cookieFor(memberId))
    .field('results_text', csv).field('filename', 'results.csv').field('step', step);
  for (const [k, v] of Object.entries(extra)) r = r.field(k, v);
  return r;
}

function post(memberId: string, path: string, body: Record<string, string | string[]> = {}) {
  return request(createApp()).post(path).set('Cookie', cookieFor(memberId)).type('form').send(body);
}

function get(memberId: string | null, path: string) {
  const r = request(createApp()).get(path);
  return memberId ? r.set('Cookie', cookieFor(memberId)) : r;
}

function landedOn(memberId: string, res: { headers: Record<string, string> }) {
  return request(createApp()).get(res.headers.location)
    .set('Cookie', [cookieFor(memberId), flashCookieOf(res as never)].filter(Boolean).join('; '));
}

function one<T>(sql: string, ...params: unknown[]): T {
  return withDb((db) => db.prepare(sql).get(...params) as T);
}

function count(sql: string, ...params: unknown[]): number {
  return one<{ c: number }>(sql, ...params).c;
}

function grants(memberId: string): number {
  return count("SELECT COUNT(*) c FROM active_player_grants WHERE member_id = ? AND reason_code = 'official_event_attendance'", memberId);
}

function mailTo(template: string, memberId: string): number {
  return count('SELECT COUNT(*) c FROM outbox_emails WHERE template_key = ? AND recipient_member_id = ?', template, memberId);
}

let olive: string;   // organizes every event
let tia: string;     // Tier 0, no Active Player: attendance grants it
let ben: string;     // Tier 1: attendance records, grants nothing
let cara: string;    // Tier 0, registered but not placing
let pat: string;     // Tier 1, a doubles partner
let eve: string;     // organizes nothing
let admin: string;
let hpMember: string;

beforeAll(async () => {
  createTestDb(dbPath).close();
  olive = makeMember('er-olive', 'Olive Organizer', 'tier2');
  tia = makeMember('er-tia', 'Tia Tamm', 'tier0');
  ben = makeMember('er-ben', 'Ben Ito');
  cara = makeMember('er-cara', 'Cara Diaz', 'tier0');
  pat = makeMember('er-pat', 'Pat Partner');
  eve = makeMember('er-eve', 'Eve Elsewhere');
  admin = withDb((db) => insertMember(db, { id: 'er-admin', slug: 'er_admin', display_name: 'Admin Ann', login_email: 'er-admin@example.com', is_admin: 1 }));
  hpMember = makeMember('er-hp', 'Hal Past', 'tier1', 'hp-er-hal');
  createApp = await importApp();
  eventServiceModule = await import('../../src/services/eventService');
  resultsFileModule = await import('../../src/services/eventResultsFile');
});

afterAll(() => cleanupTestDb(dbPath));

describe('who can upload, and when', () => {
  // Defect caught: a member who does not organize the event reaches its upload
  // page, or results are taken while the event has not yet reached its last day.
  it('is not found for a non-organizer and refused before the last day', async () => {
    const ev = seedEvent();
    expect((await get(eve, `${ev.base}/results`)).status).toBe(404);
    expect((await upload(eve, ev, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\n`)).status).toBe(404);

    const future = withDb((db) => {
      const start = day(isoDaysFromNow(10));
      const id = insertEvent(db, { title: 'Future Results Test', status: 'reg_open', start_date: start, end_date: start });
      insertEventOrganizer(db, id, olive);
      const tag = (db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { tag_normalized: string }).tag_normalized;
      return { id, base: `/events/${tag.slice(1)}` };
    });
    const page = await get(olive, `${future.base}/results`);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('name="results_file"');
    const refused = await request(createApp()).post(`${future.base}/results/preview`).set('Cookie', cookieFor(olive))
      .attach('results_file', Buffer.from(`${HEADER}x,,1,y,,\n`), 'r.csv');
    expect(refused.status).toBe(422);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', future.id)).toBe(0);
  });
});

describe('preview, then commit', () => {
  // Defect caught: previewing writes results or completes the event before the
  // organizer has checked them.
  it('previews without writing anything, offering the tie to settle and naming the unregistered row', async () => {
    const ev = seedEvent();
    register(ev, ben);
    const csv = `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\nOpen Singles Footbag Net,,1,Nora Nonmember,,\n`;
    const res = await upload(olive, ev, csv);
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="tie:0"');
    expect(res.text).toContain('row 3 (Nora Nonmember)');
    expect(res.text).not.toContain('row 2 (Ben Ito)');
    expect(res.text).not.toContain('name="step" value="commit"');
    // The count of placings read agrees in number with the noun it counts.
    const single = await upload(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\n`);
    expect(single.text).toMatch(/\b1 placing\b/);
    expect(single.text).not.toMatch(/\b1 placings\b/);
    register(ev, tia);
    const pair = await upload(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\nOpen Singles Footbag Net,,2,Tia Tamm,,\n`);
    expect(pair.text).toMatch(/\b2 placings\b/);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(0);
    // The advertised doubles division has no rows; an unsanctioned event is
    // not told sanctioning owes it, while a sanctioned one is.
    expect(res.text).toContain('No results for: Open Doubles Footbag Net.');
    expect(res.text).not.toContain('A sanctioned event owes');
    const sanctioned = seedEvent({ sanctioned: true });
    expect((await upload(olive, sanctioned, csv)).text).toContain('A sanctioned event owes');
    expect(one<{ status: string }>('SELECT status FROM events WHERE id = ?', ev.id).status).toBe('reg_open');
  });

  // Defect caught: a file saved in a spreadsheet's plain CSV format has its
  // accented names damaged, and the organizer is offered the damaged name to
  // accept and publish.
  it('refuses a file whose accented letters could not be read, at preview and at commit, and takes it in UTF-8', async () => {
    const ev = seedEvent({ singlesOnly: true });
    register(ev, makeMember('er-zoe', 'Zoé Ångström'));
    const csv = `${HEADER}Open Singles Footbag Net,,1,Zoé Ångström,,\n`;
    const latin1 = Buffer.from(csv, 'latin1');

    const preview = await upload(olive, ev, latin1);
    expect(preview.status).toBe(422);
    expect(preview.text).toContain(resultsFileModule.RESULTS_FILE_DAMAGED_TEXT);
    expect(preview.text).toContain('name="results_file"');
    expect(preview.text).not.toContain('name="accept:');
    expect(preview.text).not.toContain('name="step" value="commit"');

    const damagedName = Buffer.from('Zoé Ångström', 'latin1').toString('utf8');
    const refused = await commitStep(olive, ev, latin1.toString('utf8'), 'commit', {
      'accept:0': `2|${resultsFileModule.foldName(damagedName)}`,
    });
    expect(refused.status).toBe(422);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(0);

    const good = await upload(olive, ev, csv);
    expect(good.status).toBe(200);
    expect(good.text).toContain('name="step" value="commit"');
  });

  // Defect caught: a commit that writes results but leaves the event open, does
  // not link placing members, never marks them attended, grants a Tier 1
  // member Active Player status, or links a name to the wrong member.
  it('writes the results, completes the event, marks placing registrants attended and grants a Tier 0 one', async () => {
    const ev = seedEvent();
    const tiaReg = register(ev, tia, { amateur: 1 });
    const benReg = register(ev, ben);
    const caraReg = register(ev, cara);
    const patReg = register(ev, pat);
    const csv = `${HEADER}Open Singles Footbag Net,,1,tia tamm,,21-9\nOpen Singles Footbag Net,,2,Ben Ito,,\n`
      + 'Open Doubles Footbag Net,,1,Ben Ito,Pat Partner,\n';

    const res = await commitStep(olive, ev, csv, 'commit');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${ev.base}/attendance`);

    expect(one<{ status: string }>('SELECT status FROM events WHERE id = ?', ev.id).status).toBe('completed');
    const rows = withDb((db) => db.prepare(`
      SELECT ed.name AS division, ere.placement, ere.score_text, erp.participant_order, erp.member_id, erp.display_name
      FROM event_result_entries ere JOIN event_disciplines ed ON ed.id = ere.discipline_id
      JOIN event_result_entry_participants erp ON erp.result_entry_id = ere.id
      WHERE ere.event_id = ? ORDER BY ed.sort_order, ere.placement, erp.participant_order
    `).all(ev.id)); // ordering-is-the-contract: placings read back in division and place order
    expect(rows).toEqual([
      { division: 'Open Singles Footbag Net', placement: 1, score_text: '21-9', participant_order: 1, member_id: tia, display_name: 'Tia Tamm' },
      { division: 'Open Singles Footbag Net', placement: 2, score_text: null, participant_order: 1, member_id: ben, display_name: 'Ben Ito' },
      { division: 'Open Doubles Footbag Net', placement: 1, score_text: null, participant_order: 1, member_id: ben, display_name: 'Ben Ito' },
      { division: 'Open Doubles Footbag Net', placement: 1, score_text: null, participant_order: 2, member_id: pat, display_name: 'Pat Partner' },
    ]);

    const attended = (reg: string) => one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', reg).attended_at;
    expect(attended(tiaReg)).not.toBeNull();
    expect(attended(benReg)).not.toBeNull();
    expect(attended(patReg)).not.toBeNull();
    expect(attended(caraReg)).toBeNull();
    expect(grants(tia)).toBe(1);
    expect(grants(ben)).toBe(0);
    expect(mailTo('event_attendance_active_player', tia)).toBe(1);
    expect(mailTo('event_attendance_active_player', ben)).toBe(0);

    const audit = JSON.parse(one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.results_uploaded'", ev.id).metadata_json);
    expect(audit).toMatchObject({ rows: 3, attended: 3, before_status: 'reg_open', after_status: 'completed' });
    expect(count("SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ? AND action_type = 'event.attendance_marked'", ev.id)).toBe(3);

    // The public page shows the results, with the Amateur mark on the entrant who chose it.
    const page = await get(null, ev.base);
    expect(page.status).toBe(200);
    expect(page.text).toContain('data-sortable');
    expect(page.text.match(/<span class="badge">Amateur<\/span>/g)?.length).toBe(1);

    // Defect caught: the same commit submitted twice writes the results twice.
    const again = await commitStep(olive, ev, csv, 'commit');
    expect(again.status).toBe(303);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(3);
    expect(grants(tia)).toBe(1);
    expect(mailTo('event_attendance_active_player', tia)).toBe(1);
    expect(count("SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ? AND action_type = 'event.results_uploaded'", ev.id)).toBe(1);

    // Defect caught: a completed event can still be canceled once its results are published.
    const cancel = await post(olive, `${ev.base}/cancel`, { confirmed: '1', reason: 'Oops' });
    expect(cancel.status).not.toBe(200);
    expect(one<{ status: string }>('SELECT status FROM events WHERE id = ?', ev.id).status).toBe('completed');
  });

  // Defect caught: a deleted account's registration is matched, so a result
  // is linked to a member who is gone and they are marked attended.
  it('refuses a name whose registration belongs to a deleted account', async () => {
    const ev = seedEvent();
    const gone = withDb((db) => {
      const id = insertMember(db, {
        id: 'er-gone', slug: 'er_gone', display_name: 'Gwen Gone', login_email: 'er-gone@example.com',
        deleted_at: isoDaysFromNow(-1),
      });
      return id;
    });
    const goneReg = register(ev, gone);
    const res = await commitStep(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Gwen Gone,,\n`, 'commit');
    expect(res.status).toBe(422);
    expect(res.text).toContain('row 2 (Gwen Gone)');
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(0);
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', goneReg).attended_at).toBeNull();
  });

  // Defect caught: a name is matched to a registration still awaiting payment
  // or one that was canceled, so a result is linked to someone who never
  // completed their entry.
  it('refuses a name whose registration is pending or canceled', async () => {
    const ev = seedEvent();
    register(ev, ben);
    register(ev, tia, { status: 'pending' });
    register(ev, cara, { status: 'canceled' });
    const csv = `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\nOpen Singles Footbag Net,,2,Tia Tamm,,\n`
      + 'Open Singles Footbag Net,,3,Cara Diaz,,\n';
    const res = await upload(olive, ev, csv);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('row 2 (Ben Ito)');
    expect(res.text).toContain('row 3 (Tia Tamm)');
    expect(res.text).toContain('row 4 (Cara Diaz)');
    expect(res.text).not.toContain('name="step" value="commit"');
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(0);
  });

  // Defect caught: a result is saved as a bare name with no member behind it,
  // or a refused upload writes part of the file, completes the event or marks
  // anyone attended.
  it('refuses a commit naming someone with no confirmed registration, writing nothing', async () => {
    const ev = seedEvent();
    const benReg = register(ev, ben);
    const csv = `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\nOpen Singles Footbag Net,,2,Nora Nonmember,,\n`;
    const res = await commitStep(olive, ev, csv, 'commit');
    expect(res.status).toBe(422);
    expect(res.text).toContain('form-error-banner');
    expect(res.text).toContain('row 3 (Nora Nonmember)');
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(0);
    expect(count('SELECT COUNT(*) c FROM event_results_uploads WHERE event_id = ?', ev.id)).toBe(0);
    expect(count("SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ? AND action_type = 'event.results_uploaded'", ev.id)).toBe(0);
    expect(one<{ status: string }>('SELECT status FROM events WHERE id = ?', ev.id).status).toBe('reg_open');
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', benReg).attended_at).toBeNull();
    // The organizer corrects the file and uploads it again.
    const ok = await commitStep(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\n`, 'commit');
    expect(ok.status).toBe(303);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(1);
  });

  // Defect caught: an organizer cannot publish a walk-up competitor at all, or a
  // name accepted from the preview is linked to a member, marked attended, or
  // left out of the audit count.
  it('publishes a ticked unregistered name as a name only, with no member link and no attendance', async () => {
    const ev = seedEvent();
    const benReg = register(ev, ben);
    const csv = `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\nOpen Singles Footbag Net,,2,Nora Nonmember,,\n`;
    const preview = await upload(olive, ev, csv);
    expect(preview.status).toBe(200);
    const box = preview.text.match(/<input type="checkbox" name="(accept:\d+)" value="([^"]+)"/);
    expect(box, 'the preview offers no checkbox to accept the unregistered name').not.toBeNull();
    expect(preview.text).not.toMatch(/name="accept:\d+" value="[^"]+" checked/);
    const res = await commitStep(olive, ev, csv, 'commit', { [box![1]]: box![2].replace(/&#x7C;|&#124;/g, '|') });
    expect(res.status).toBe(303);
    const nora = one<{ member_id: string | null; historical_person_id: string | null }>(
      `SELECT p.member_id, p.historical_person_id FROM event_result_entry_participants p
         JOIN event_result_entries e ON e.id = p.result_entry_id
        WHERE e.event_id = ? AND p.display_name = 'Nora Nonmember'`, ev.id);
    expect(nora.member_id).toBeNull();
    expect(nora.historical_person_id).toBeNull();
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', benReg).attended_at).not.toBeNull();
    const audit = one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.results_uploaded'", ev.id);
    expect(JSON.parse(audit.metadata_json).accepted_without_registration).toBe(1);
  });

  // Defect caught: a name, score or competition from the file is published with
  // text that reads backwards or a tag in it, or a registered player whose name
  // was pasted with a control or text-reversing character is not recognised.
  it('publishes the text of a file without its tags and hidden characters', async () => {
    const ev = seedEvent();
    const benReg = register(ev, ben);
    const csv = `${HEADER}<b>Shred</b> 45\u202E,x-square,1,Ben\u0001 Ito\u202E,,<i>9</i>8\u2066.5\n`
      + 'Shred 45,x-square,2,Zoë \u202EWalkup<br>,,\n';
    const preview = await upload(olive, ev, csv);
    expect(preview.status).toBe(200);
    const box = preview.text.match(/<input type="checkbox" name="(accept:\d+)" value="([^"]+)"/);
    expect(box, 'the preview offers no checkbox to accept the unregistered name').not.toBeNull();
    const res = await commitStep(olive, ev, csv, 'commit', {
      [box![1]]: box![2].replace(/&#x7C;|&#124;/g, '|'), 'contested:0': 'shred 45',
    });
    expect(res.status).toBe(303);
    const published = withDb((db) => db.prepare(
      `SELECT d.name AS competition, e.placement, p.display_name, p.member_id, e.score_text
         FROM event_result_entries e
         JOIN event_result_entry_participants p ON p.result_entry_id = e.id
         JOIN event_disciplines d ON d.id = e.discipline_id
        WHERE e.event_id = ? ORDER BY e.placement`).all(ev.id));
    expect(published).toEqual([
      { competition: 'Shred 45', placement: 1, display_name: 'Ben Ito', member_id: ben, score_text: '98.5' },
      { competition: 'Shred 45', placement: 2, display_name: 'Zoë Walkup', member_id: null, score_text: null },
    ]);
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', benReg).attended_at).not.toBeNull();
  });

  // Defect caught: a second upload adds a second set of placings to a division
  // that already has them, or a division that ran unadvertised is lost.
  it('takes a later upload only for divisions with no results, and adds a confirmed unadvertised division', async () => {
    const ev = seedEvent();
    register(ev, ben);
    register(ev, cara);
    expect((await commitStep(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\n`, 'commit')).status).toBe(303);

    const repeatDivision = await commitStep(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Cara Diaz,,\n`, 'commit');
    expect(repeatDivision.status).toBe(422);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(1);

    const csv = `${HEADER}Shred 30,x-square,1,Cara Diaz,,\n`;
    const unconfirmed = await commitStep(olive, ev, csv, 'commit');
    expect(unconfirmed.status).toBe(422);
    expect(unconfirmed.text).toContain('name="contested:0"');
    const confirmed = await commitStep(olive, ev, csv, 'commit', { 'contested:0': 'shred 30' });
    expect(confirmed.status).toBe(303);
    expect(one<{ discipline_category: string; team_type: string }>(
      "SELECT discipline_category, team_type FROM event_disciplines WHERE event_id = ? AND name = 'Shred 30'", ev.id))
      .toEqual({ discipline_category: 'x_square', team_type: 'singles' });
  });
});

describe('attendance', () => {
  // Defect caught: a registrant who did not place can never be marked
  // attended, a mark grants twice, or someone else's mark is reported as this
  // organizer's own repeat.
  it('marks the ticked registrants attended once, granting a Tier 0 member and only them', async () => {
    const ev = seedEvent();
    const caraReg = register(ev, cara);
    const benReg = register(ev, ben);
    register(ev, tia, { status: 'pending' });

    const page = await get(olive, `${ev.base}/attendance`);
    expect(page.status).toBe(200);
    expect(page.text).toContain(`value="${caraReg}"`);
    expect(page.text).not.toContain('Tia Tamm');

    const res = await post(olive, `${ev.base}/attendance`, { registration: [caraReg] });
    expect(res.status).toBe(303);
    expect(one<{ attended_marked_by_member_id: string }>('SELECT attended_marked_by_member_id FROM registrations WHERE id = ?', caraReg).attended_marked_by_member_id).toBe(olive);
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', benReg).attended_at).toBeNull();
    expect(grants(cara)).toBe(1);
    expect(mailTo('event_attendance_active_player', cara)).toBe(1);

    const again = await post(olive, `${ev.base}/attendance`, { registration: [caraReg] });
    expect(again.status).toBe(303);
    expect(grants(cara)).toBe(1);
    expect(count("SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ? AND action_type = 'event.attendance_marked'", ev.id)).toBe(1);

    expect((await post(eve, `${ev.base}/attendance`, { registration: [benReg] })).status).toBe(404);
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', benReg).attended_at).toBeNull();
  });

  // Defect caught: the audit row of a mark that left a longer Active Player
  // period alone reads as if the member held none.
  it('records the expiry a longer standing keeps as both old and new, and none for a Tier 1 member', async () => {
    const ev = seedEvent();
    const longer = makeMember('er-longer', 'Lou Longer', 'tier0');
    const heldTo = isoDaysFromNow(2000);
    withDb((db) => insertActivePlayerGrant(db, { member_id: longer, new_active_player_expires_at: heldTo }));
    const regs = [register(ev, longer), register(ev, ben)];

    expect((await post(olive, `${ev.base}/attendance`, { registration: regs })).status).toBe(303);

    const logged = withDb((db) => db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.attendance_marked'",
    ).all(ev.id) as Array<{ metadata_json: string }>).map((r) => JSON.parse(r.metadata_json) as Record<string, unknown>);
    expect(logged).toHaveLength(2);
    expect(logged.find((m) => m.member_id === longer)).toMatchObject({
      active_player: 'no_shorten', old_expires_at: heldTo, new_expires_at: heldTo,
    });
    expect(logged.find((m) => m.member_id === ben)).toMatchObject({ old_expires_at: null, new_expires_at: null });
    expect(mailTo('event_attendance_active_player', longer)).toBe(0);
  });

  // Defect caught: an administrator's unmarking silently takes back the Active
  // Player grant, or writes with no reason, or leaves no trail.
  it('lets an administrator unmark with a reason, keeping the grant, after a preview', async () => {
    const ev = seedEvent();
    const reg = register(ev, cara);
    await post(olive, `${ev.base}/attendance`, { registration: [reg] });
    const grantsBefore = grants(cara);
    const path = `/admin/events/${ev.id}/registrations/${reg}/attendance`;

    const preview = await post(admin, path, { attended: 'no', reason: 'Was not there' });
    expect(preview.status).toBe(200);
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', reg).attended_at).not.toBeNull();

    const done = await post(admin, `${path}/confirm`, { attended: 'no', reason: 'Was not there' });
    expect(done.status).toBe(303);
    expect(one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', reg).attended_at).toBeNull();
    expect(grants(cara)).toBe(grantsBefore);
    const audit = one<{ reason_text: string; actor_member_id: string }>(
      "SELECT reason_text, actor_member_id FROM audit_entries WHERE entity_id = ? AND action_type = 'event.attendance_corrected'", ev.id);
    expect(audit).toEqual({ reason_text: 'Was not there', actor_member_id: admin });
    expect(mailTo('event_record_corrected', olive)).toBeGreaterThan(0);

    expect((await post(eve, path, { attended: 'yes', reason: 'x' })).status).toBe(403);
  });
});

describe('the twenty-day rule', () => {
  // Defect caught: an overdue sanctioned event's organizers are not shown the
  // badge where they act, the badge shows early or on an unsanctioned event,
  // it stays after results are in, or it reaches the public event page.
  it('shows the badge to the organizers of an overdue sanctioned event until results are committed, never publicly', async () => {
    const overdue = seedEvent({ sanctioned: true, endDaysAgo: 25, singlesOnly: true });
    const onTime = seedEvent({ sanctioned: true, endDaysAgo: 5 });
    const unsanctioned = seedEvent({ endDaysAgo: 25 });
    const badge = 'Sanctioning requirements not met';
    expect((await get(olive, `${overdue.base}/manage`)).text).toContain(badge);
    expect((await get(olive, `${overdue.base}/results`)).text).toContain(badge);
    expect((await get(olive, `${overdue.base}`)).text).not.toContain(badge);
    expect((await get(null, overdue.base)).text).not.toContain(badge);
    expect((await get(olive, `${onTime.base}/manage`)).text).not.toContain(badge);
    expect((await get(olive, `${unsanctioned.base}/manage`)).text).not.toContain(badge);

    register(overdue, ben);
    await commitStep(olive, overdue, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\n`, 'commit');
    expect((await get(olive, `${overdue.base}/manage`)).text).not.toContain(badge);
  });

  // Defect caught: a sanctioned event that published one division while
  // another still has none passes as complete, so its organizers lose the
  // badge and the dashboard item while the sanctioning requirement is unmet.
  it('keeps the badge and the dashboard item on a sanctioned event while one of its divisions has no results', async () => {
    const ev = seedEvent({ sanctioned: true, endDaysAgo: 25 });
    register(ev, ben);
    const commit = await commitStep(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\n`, 'commit');
    expect(commit.status).toBe(303);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(1);
    expect((await get(olive, `${ev.base}/manage`)).text).toContain('Sanctioning requirements not met');
    const item = eventServiceModule.eventActionSource.itemsFor({ memberId: olive, slug: 'er_olive' })
      .find((i) => i.options.some((o) => o.href === `${ev.base}/results`));
    expect(item?.isUrgent).toBe(true);
  });

  // Defect caught: a sanctioned event whose only division was granted an
  // exception still counts as owing results, because nothing was uploaded, so
  // its organizers keep the badge and the upload item with nothing left to do.
  it('clears the badge and the upload item once every division without results is excused', async () => {
    const ev = seedEvent({ sanctioned: true, endDaysAgo: 25, singlesOnly: true });
    const badges = async () => ((await get(olive, `${ev.base}/results`)).text.match(/<span class="badge">/g) ?? []).length;
    const uploadOffered = () => eventServiceModule.eventActionSource.itemsFor({ memberId: olive, slug: 'er_olive' })
      .some((i) => i.options.some((o) => o.href === `${ev.base}/results`));
    expect(await badges()).toBe(1);
    expect(uploadOffered()).toBe(true);

    withDb((db) => insertEventResultsException(db, ev.id, ev.singles, olive, { status: 'granted', decided_by_member_id: admin }));
    expect(await badges()).toBe(0);
    expect(uploadOffered()).toBe(false);
  });

  // Defect caught: the manage page tells an organizer results are due by a date
  // when nothing is owed any more, or on an unsanctioned event that has no
  // deadline, or shows the date in its stored form rather than as a reader writes it.
  it('states the results deadline on the manage page only while a sanctioned event still owes results, as a written date', async () => {
    const longDate = (iso: string) => new Date(`${iso}T00:00:00Z`)
      .toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const deadlineOf = (endDaysAgo: number) => day(isoDaysFromNow(-endDaysAgo + 20));
    const sanctioned = seedEvent({ sanctioned: true, endDaysAgo: 5, singlesOnly: true });
    const free = seedEvent({ endDaysAgo: 5 });
    // The date is named by the results line and by the summary line, both owed.
    const occurrences = (text: string, s: string) => text.split(s).length - 1;
    const owed = (await get(olive, `${sanctioned.base}/manage`)).text;
    expect(occurrences(owed, longDate(deadlineOf(5)))).toBe(2);
    expect(owed).not.toContain(deadlineOf(5));
    const freePage = (await get(olive, `${free.base}/manage`)).text;
    expect(freePage).not.toContain(longDate(deadlineOf(5)));
    expect(freePage).not.toContain(deadlineOf(5));

    withDb((db) => insertEventResultsException(db, sanctioned.id, sanctioned.singles, olive, { status: 'granted', decided_by_member_id: admin }));
    // Results excused: only the summary line, still owed, keeps the date.
    expect(occurrences((await get(olive, `${sanctioned.base}/manage`)).text, longDate(deadlineOf(5)))).toBe(1);
  });

  // Defect caught: an organizer is never told results or the summary are owed,
  // a co-organizer is left out, or the item outlives what it asks for.
  it('gives every organizer a dashboard item until results and the summary are done', async () => {
    const coOrganizer = makeMember('er-co', 'Co Organizer');
    const ev = seedEvent({ sanctioned: true, endDaysAgo: 25, organizers: [olive, coOrganizer], singlesOnly: true });
    const items = (memberId: string, slug: string) =>
      eventServiceModule.eventActionSource.itemsFor({ memberId, slug }).filter((i) => i.options.some((o) => o.href?.startsWith(ev.base)) || i.headline.includes(one<{ title: string }>('SELECT title FROM events WHERE id = ?', ev.id).title));

    const [both] = items(olive, 'er_olive');
    expect(both.isUrgent).toBe(true);
    expect(both.options.map((o) => o.href)).toEqual([`${ev.base}/results`, '/members/er_olive/announce']);
    // A co-organizer below Tier 2 cannot send the summary, so is offered the upload only.
    expect(items(coOrganizer, 'er_co')[0].options.map((o) => o.href)).toEqual([`${ev.base}/results`]);
    expect(items(eve, 'er_eve')).toEqual([]);

    register(ev, ben);
    await commitStep(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Ben Ito,,\n`, 'commit');
    const [summaryOnly] = items(olive, 'er_olive');
    expect(summaryOnly.options.map((o) => o.href)).toEqual(['/members/er_olive/announce']);
    // The co-organizer who cannot send it is still told it is owed, and led to
    // the event, never to the form that would refuse them.
    const [toldOnly, ...more] = items(coOrganizer, 'er_co');
    expect(more).toEqual([]);
    expect(toldOnly.isUrgent).toBe(true);
    expect(toldOnly.options.map((o) => o.href)).toEqual([`${ev.base}/manage`]);
    expect(toldOnly.detail).not.toBe(summaryOnly.detail);
    // With only the summary left, the item no longer says the same as when both were owed.
    expect(summaryOnly.detail).not.toBe(both.detail);

    withDb((db) => insertMemberAnnouncement(db, { member_id: olive, status: 'approved', summary_event_id: ev.id }));
    expect(items(olive, 'er_olive')).toEqual([]);
    expect(items(coOrganizer, 'er_co')).toEqual([]);

    // With only the results left, the item says something different again.
    const resultsLeft = seedEvent({ sanctioned: true, endDaysAgo: 25, singlesOnly: true });
    withDb((db) => insertMemberAnnouncement(db, { member_id: olive, status: 'approved', summary_event_id: resultsLeft.id }));
    const resultsOnly = eventServiceModule.eventActionSource.itemsFor({ memberId: olive, slug: 'er_olive' })
      .find((i) => i.options.some((o) => o.href === `${resultsLeft.base}/results`));
    expect(resultsOnly?.detail).toBeDefined();
    expect([both.detail, summaryOnly.detail]).not.toContain(resultsOnly?.detail);
  });
});

describe('Event Not Held', () => {
  const auditRows = (eventId: string) =>
    count("SELECT COUNT(*) c FROM audit_entries WHERE action_type = 'event.not_held' AND entity_id = ?", eventId);
  const notHeldItems = (memberId: string, slug: string, ev: SeededEvent) =>
    eventServiceModule.eventActionSource.itemsFor({ memberId, slug })
      .filter((i) => i.options.some((o) => o.href?.startsWith(ev.base)));

  // Defect caught: an organizer of an unsanctioned event that did not take
  // place has no way to stop being asked for its results, or a co-organizer
  // keeps the dashboard item after the statement is made, or the statement
  // goes unaudited, or a second submit writes a second audit row.
  it('lets an organizer of an ended unsanctioned event with no results say it did not take place, clearing every organizer\'s item', async () => {
    const coOrganizer = makeMember('er-nh-co', 'Nell Co');
    const ev = seedEvent({ endDaysAgo: 3, organizers: [olive, coOrganizer] });
    const notHeld = `${ev.base}/not-held`;

    // Both organizers are offered it beside the upload, on the dashboard and the manage page.
    for (const [m, slug] of [[olive, 'er_olive'], [coOrganizer, 'er_nh_co']] as const) {
      expect(notHeldItems(m, slug, ev)[0].options.map((o) => o.href)).toEqual([`${ev.base}/results`, notHeld]);
    }
    expect((await get(olive, `${ev.base}/manage`)).text).toContain(`href="${notHeld}"`);

    const confirm = await get(olive, notHeld);
    expect(confirm.status).toBe(200);
    // The page names the event it speaks for, so an organizer of several is not left guessing.
    const eventTitle = one<{ title: string }>('SELECT title FROM events WHERE id = ?', ev.id).title;
    expect(confirm.text).toMatch(new RegExp(`<h1>[^<]*${eventTitle}[^<]*</h1>`));
    expect(confirm.text).toMatch(new RegExp(`<form method="POST" action="${notHeld}"`));
    expect(confirm.text).toContain('name="confirmed" value="1"');

    const done = await post(olive, notHeld, { confirmed: '1' });
    expect(done.status).toBe(303);
    expect(done.headers.location).toBe(`${ev.base}/manage`);
    // The organizer is told it was recorded, naming the event, as a success.
    const landed = await landedOn(olive, done);
    const title = one<{ title: string }>('SELECT title FROM events WHERE id = ?', ev.id).title;
    expect(landed.text).toMatch(new RegExp(`class="form-success-banner"[^>]*>[^<]*${title}`));
    expect(one<{ not_held_by_member_id: string }>('SELECT not_held_by_member_id FROM events WHERE id = ?', ev.id).not_held_by_member_id).toBe(olive);
    expect(auditRows(ev.id)).toBe(1);
    expect(notHeldItems(olive, 'er_olive', ev)).toEqual([]);
    expect(notHeldItems(coOrganizer, 'er_nh_co', ev)).toEqual([]);
    expect((await get(olive, `${ev.base}/manage`)).text).not.toContain(`href="${notHeld}"`);

    // Submitted twice, by the same organizer or another: the same redirect, nothing more written.
    const again = await post(olive, notHeld, { confirmed: '1' });
    const other = await post(coOrganizer, notHeld, { confirmed: '1' });
    expect([again.status, again.headers.location]).toEqual([303, `${ev.base}/manage`]);
    expect([other.status, other.headers.location]).toEqual([303, `${ev.base}/manage`]);
    expect(auditRows(ev.id)).toBe(1);
    // The service tells the organizer's own repeat from another organizer's statement already holding.
    const tag = ev.base.slice('/events/'.length);
    expect(eventServiceModule.eventService.markEventNotHeld(olive, tag).branch).toBe('own_repeat');
    expect(eventServiceModule.eventService.markEventNotHeld(coOrganizer, tag).branch).toBe('already_held');
    // The confirm page, reached again from a stale link, goes back to the manage page.
    expect((await get(olive, notHeld)).headers.location).toBe(`${ev.base}/manage`);
  });

  // Defect caught: a submit without the confirmation acts at once, skipping the
  // page that says what the statement means.
  it('asks for confirmation before acting on a bare submit', async () => {
    const ev = seedEvent({ endDaysAgo: 3 });
    const res = await post(olive, `${ev.base}/not-held`, {});
    expect(res.status).toBe(200);
    expect(res.text).toContain('name="confirmed" value="1"');
    expect(auditRows(ev.id)).toBe(0);
  });

  // Defect caught: a sanctioned event escapes its every-division requirement,
  // an event with results or still running is marked not held, or a member who
  // does not organize the event marks it.
  it('is not offered, and is refused, for a sanctioned event, one with results, one not yet ended, and a non-organizer', async () => {
    const sanctioned = seedEvent({ sanctioned: true, endDaysAgo: 25 });
    const withResults = seedEvent({ endDaysAgo: 3 });
    withDb((db) => {
      const up = insertResultsUpload(db, withResults.id, olive);
      insertResultEntry(db, withResults.id, up, withResults.singles);
    });
    const running = seedEvent({ endDaysAgo: 0 });
    const plain = seedEvent({ endDaysAgo: 3 });

    expect(notHeldItems(olive, 'er_olive', sanctioned)[0].options.map((o) => o.href)).not.toContain(`${sanctioned.base}/not-held`);
    expect((await get(olive, `${sanctioned.base}/manage`)).text).not.toContain(`${sanctioned.base}/not-held`);
    for (const ev of [sanctioned, withResults, running]) {
      expect((await get(olive, `${ev.base}/not-held`)).status, ev.base).toBe(404);
      expect((await post(olive, `${ev.base}/not-held`, { confirmed: '1' })).status, ev.base).toBe(404);
      expect(one<{ n: string | null }>('SELECT not_held_at n FROM events WHERE id = ?', ev.id).n, ev.base).toBeNull();
    }
    expect((await post(eve, `${plain.base}/not-held`, { confirmed: '1' })).status).toBe(404);
    expect(auditRows(plain.id)).toBe(0);
    // The positive control: its own organizer may.
    expect((await post(olive, `${plain.base}/not-held`, { confirmed: '1' })).status).toBe(303);
  });
});

describe('the after-event summary on the announcement form', () => {
  // Defect caught: the summary choice is offered for an event the member does
  // not organize, or a crafted form marks someone else's event as summarized.
  it('offers only the member\'s own ended sanctioned events and refuses any other', async () => {
    const mine = seedEvent({ sanctioned: true, endDaysAgo: 3 });
    const notMine = seedEvent({ sanctioned: true, endDaysAgo: 3, organizers: [ben] });
    const page = await get(olive, '/members/er_olive/announce');
    expect(page.status).toBe(200);
    expect(page.text).toContain(`value="${mine.id}"`);
    expect(page.text).not.toContain(`value="${notMine.id}"`);

    const tokenOf = (html: string) => /name="sendToken" value="([^"]+)"/.exec(html)![1];
    const crafted = await post(olive, '/members/er_olive/announce', {
      subject: 'Summary', bodyText: 'It went well.', sendToken: tokenOf(page.text), agree: '1', publishList: '1',
      summaryEventId: notMine.id,
    });
    expect(crafted.status).toBe(422);
    expect(count("SELECT COUNT(*) c FROM member_announcements WHERE member_id = ? AND status = 'pending'", olive)).toBe(0);

    // A summary meets an obligation to the list, so one meant for the news
    // feed alone is refused.
    const feedOnly = await post(olive, '/members/er_olive/announce', {
      subject: 'Summary', bodyText: 'It went well.', sendToken: tokenOf(page.text), agree: '1', publishFeed: '1',
      summaryEventId: mine.id,
    });
    expect(feedOnly.status).toBe(422);
    expect(feedOnly.text).toContain('class="form-error-banner"');
    expect(count("SELECT COUNT(*) c FROM member_announcements WHERE member_id = ? AND status = 'pending'", olive)).toBe(0);

    const ok = await post(olive, '/members/er_olive/announce', {
      subject: 'Summary', bodyText: 'It went well.', sendToken: tokenOf(page.text), agree: '1', publishList: '1',
      summaryEventId: mine.id,
    });
    expect(ok.status).toBe(303);
    expect(one<{ summary_event_id: string }>("SELECT summary_event_id FROM member_announcements WHERE member_id = ? AND status = 'pending'", olive).summary_event_id).toBe(mine.id);
  });
});

describe('results on the member profile', () => {
  // Defect caught: a member's first uploaded result hides every historical
  // result their claimed archive identity holds.
  it('shows an uploaded result beside the member\'s archived ones', async () => {
    const historic = withDb((db) => {
      const id = insertEvent(db, { title: 'Archive Open Test', status: 'completed', start_date: '1999-07-01', end_date: '1999-07-01' });
      const d = insertDiscipline(db, id, { name: 'Open Singles Net Archive', discipline_category: 'net', sort_order: 1 });
      const entry = insertResultEntry(db, id, insertResultsUpload(db, id, olive), d, { placement: 2 });
      insertResultParticipant(db, entry, 'Hal Past', { historical_person_id: 'hp-er-hal' });
      return id;
    });
    const ev = seedEvent();
    register(ev, hpMember);
    await commitStep(olive, ev, `${HEADER}Open Singles Footbag Net,,1,Hal Past,,\n`, 'commit');

    const profile = await get(hpMember, '/members/er_hp');
    expect(profile.status).toBe(200);
    const title = one<{ title: string }>('SELECT title FROM events WHERE id = ?', ev.id).title;
    expect(profile.text).toContain(title);
    expect(profile.text).toContain('Archive Open Test');
    expect(historic).toBeTruthy();
    // The uploaded result also carries the historical identity, and still shows once.
    expect(profile.text.split(title).length - 1).toBe(1);
  });
});

describe('the participant list', () => {
  // Defect caught: attendance can be marked before the event's last day, or
  // the list never offers it once the day has come.
  it('offers attendance marking from the last day and not before', async () => {
    const ended = seedEvent();
    const reg = register(ended, ben);
    const endedPage = await get(olive, `${ended.base}/participants`);
    expect(endedPage.text).toContain('id="attendance-form"');
    expect(endedPage.text).toContain(`value="${reg}" form="attendance-form"`);

    const future = withDb((db) => {
      const start = day(isoDaysFromNow(10));
      const id = insertEvent(db, { title: 'Future Participants Test', status: 'reg_open', start_date: start, end_date: start });
      insertEventOrganizer(db, id, olive);
      // A registrant, so the list renders its table and its controls.
      insertRegistration(db, id, ben, { status: 'confirmed' });
      const tag = (db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { tag_normalized: string }).tag_normalized;
      return `/events/${tag.slice(1)}`;
    });
    const futurePage = await get(olive, `${future}/participants`);
    expect(futurePage.text).toContain('Ben Ito');
    expect(futurePage.text).not.toContain('id="attendance-form"');
    expect(futurePage.text).not.toContain('form="attendance-form"');
    const refused = await post(olive, `${future}/attendance`, { registration: ['x'] });
    expect(refused.status).toBe(303);
    expect((await landedOn(olive, refused)).text).toContain('form-error-banner');
  });
});
