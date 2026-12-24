/**
 * An administrator credits a published result to the right person, or to
 * nobody, and removes an entry that should not be there. Each act names the
 * published evidence for it, and is followed to the competitors' own pages and
 * to the audit log an administrator reads later.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, theForm, type Page } from '../fixtures/formBrowser';
import {
  insertMember, insertHistoricalPerson, insertEvent, insertDiscipline, insertResultEntry, insertResultParticipant,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7616');
const EVIDENCE = 'Footbag World, issue 12, page 9';

let db: BetterSqlite3.Database;
let admin: Browser;
let otherAdmin: Browser;
let adminId: string;

beforeAll(async () => {
  db = createTestDb(dbPath);
  adminId = insertMember(db, { slug: 'rc_admin', login_email: 'rc-admin@example.com', is_admin: 1 });
  const otherId = insertMember(db, { slug: 'rc_admin_two', login_email: 'rc-admin-two@example.com', is_admin: 1 });
  const app = (await importApp())();
  admin = new Browser(app).signedInAs({ id: adminId }, 'admin');
  otherAdmin = new Browser(app).signedInAs({ id: otherId }, 'admin');
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

let n = 0;
function doublesResult() {
  n += 1;
  const eventId = insertEvent(db, {
    title: `Credit Cup ${n}`, start_date: '1998-05-01', end_date: '1998-05-02', status: 'completed',
  });
  const discipline = insertDiscipline(db, eventId, { name: 'Open Doubles', team_type: 'doubles' });
  const entry = insertResultEntry(db, eventId, null, discipline, { placement: 2, score_text: '21-19' });
  const wrong = insertHistoricalPerson(db, { person_name: `Wrong Person ${n}` });
  const partner = insertHistoricalPerson(db, { person_name: `Good Partner ${n}` });
  const first = insertResultParticipant(db, entry, `Right Person ${n}`, { participant_order: 1, historical_person_id: wrong });
  const second = insertResultParticipant(db, entry, `Good Partner ${n}`, { participant_order: 2, historical_person_id: partner });
  return { eventId, discipline, entry, wrong, partner, first, second, path: `/admin/events/${eventId}/results/entries/${entry}` };
}
const competitor = (id: string) => db.prepare(
  'SELECT display_name, historical_person_id, member_id FROM event_result_entry_participants WHERE id = ?',
).get(id) as { display_name: string; historical_person_id: string | null; member_id: string | null };
const audits = (entry: string, action: string) => db.prepare(
  'SELECT actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
).all(entry, action) as Array<{ actor_member_id: string; reason_text: string; metadata_json: string }>;
const bannerOf = (page: Page) => (/class="(form-success-banner|form-notice|form-error-banner)"/.exec(page.html) ?? [])[1];

describe('who a result is credited to', () => {
  // Defect caught: a result stays on the wrong person's history, the member who
  // holds the right record is not credited, the partner loses theirs, or the
  // search drops what the administrator had already typed.
  it('moves to the person found by name, and to the member who holds their record', async () => {
    const r = doublesResult();
    const right = insertHistoricalPerson(db, { person_name: `Zephyrine Right ${n}`, is_deceased: 1 });
    const holder = insertMember(db, {
      slug: `right_${n}`, login_email: `right-${n}@example.com`, historical_person_id: right,
      real_name: `Zephyrine Right ${n}`, display_name: `Zephyrine Right ${n}`,
    });
    const opened = await admin.visit(r.path);
    const searched = await admin.submit(theForm(opened, r.path), { reason: EVIDENCE, placement: '3', pick: 'change:credit1' })
      .then((page) => admin.submit(theForm(page, r.path), { pick_q: 'zephyrine', pick: 'search:credit1' }));
    const chosen = await admin.submit(theForm(searched, r.path), { pick: `choose:credit1:${right}` });
    const form = theForm(chosen, r.path);
    expect(form.fields.find((f) => f.name === 'reason')?.value).toBe(EVIDENCE);
    expect(form.fields.find((f) => f.name === 'placement')?.value).toBe('3');
    expect(competitor(r.first).historical_person_id, 'choosing writes nothing').toBe(r.wrong);

    const preview = await admin.submit(form);
    expect(preview.html).toContain(`Wrong Person ${n}`);
    expect(preview.html).toContain(`Zephyrine Right ${n}`);
    expect(competitor(r.first).historical_person_id).toBe(r.wrong);
    const done = await admin.submit(theForm(preview, `${r.path}/confirm`));
    expect(bannerOf(done)).toBe('form-success-banner');

    expect(competitor(r.first)).toEqual({
      display_name: `Right Person ${n}`, historical_person_id: right, member_id: holder,
    });
    expect(competitor(r.second)).toEqual({
      display_name: `Good Partner ${n}`, historical_person_id: r.partner, member_id: null,
    });
    expect((await admin.visit(`/history/${r.wrong}`)).html).not.toContain(`Credit Cup ${n}`);

    const rows = audits(r.entry, 'event.result_corrected');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_member_id: adminId, reason_text: EVIDENCE });
    expect(JSON.parse(rows[0].metadata_json).credits).toEqual([{
      competitor: 1,
      before: { historical_person_id: r.wrong, member_id: null },
      after:  { historical_person_id: right, member_id: holder },
    }]);
  });

  // Defect caught: a result nobody can be sure of stays on somebody's record,
  // or a credit only a member holds is wiped by an unrelated correction.
  it('can be nobody, and is left alone by a correction of something else', async () => {
    const r = doublesResult();
    const cleared = await admin.submit(theForm(await admin.visit(r.path), r.path), { reason: EVIDENCE, pick: 'remove:credit1' });
    await admin.submit(theForm(await admin.submit(theForm(cleared, r.path)), `${r.path}/confirm`));
    expect(competitor(r.first)).toMatchObject({ historical_person_id: null, member_id: null });
    expect(competitor(r.second).historical_person_id).toBe(r.partner);

    const member = insertMember(db, { slug: `member_only_${n}`, login_email: `member-only-${n}@example.com` });
    db.prepare('UPDATE event_result_entry_participants SET member_id = ? WHERE id = ?').run(member, r.first);
    const preview = await admin.submit(theForm(await admin.visit(r.path), r.path), { reason: EVIDENCE, placement: '1' });
    await admin.submit(theForm(preview, `${r.path}/confirm`));
    expect(competitor(r.first)).toMatchObject({ historical_person_id: null, member_id: member });
  });

  // Defect caught: one person appears as both halves of a team, or a crafted id
  // is stored as a credit.
  it('is refused for the partner already credited and for an id no record has', async () => {
    const r = doublesResult();
    for (const id of [r.partner, 'no-such-record', 'member']) {
      const form = theForm(await admin.visit(r.path), r.path);
      const credit = form.fields.find((f) => f.name === `credit_${r.first}`)!;
      credit.value = id;
      const refused = await admin.submit(form, { reason: EVIDENCE });
      expect(refused.status, id).toBe(422);
      expect(theForm(refused, r.path).fields.find((f) => f.name === 'reason')?.value, id).toBe(EVIDENCE);
    }
    expect(competitor(r.first).historical_person_id).toBe(r.wrong);
  });
});

describe('removing a result', () => {
  const removal = async (browser: Browser, path: string, reason: string) =>
    browser.submit({ ...theForm(await browser.visit(path), path), action: `${path}/remove` }, { reason });

  // Defect caught: a removed result cannot be told from one never entered,
  // another result goes with it, or a second click reports a failure.
  it('takes the one entry off, keeps it whole in the audit log, and answers a repeat', async () => {
    const r = doublesResult();
    const other = insertResultEntry(db, r.eventId, null, r.discipline, { placement: 1 });
    insertResultParticipant(db, other, 'Stays Put');

    const preview = await removal(admin, r.path, EVIDENCE);
    expect(preview.html).toContain(`Right Person ${n} and Good Partner ${n}`);
    expect(competitor(r.first)).toBeTruthy();
    const confirm = theForm(preview, `${r.path}/remove/confirm`);
    const done = await admin.submit(confirm);
    expect(bannerOf(done)).toBe('form-success-banner');
    expect(done.html).toContain('Stays Put');
    expect(done.html).not.toContain(`Right Person ${n}`);
    expect(competitor(r.first)).toBeUndefined();

    expect(bannerOf(await admin.submit(confirm))).toBe('form-success-banner');
    expect(bannerOf(await otherAdmin.submit(confirm))).toBe('form-notice');
    const rows = audits(r.entry, 'event.result_removed');
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_text).toBe(EVIDENCE);
    expect(JSON.parse(rows[0].metadata_json)).toEqual({
      event_id: r.eventId, discipline_id: r.discipline, placement: 2, score_text: '21-19',
      competitors: [
        { order: 1, display_name: `Right Person ${n}`, historical_person_id: r.wrong, member_id: null },
        { order: 2, display_name: `Good Partner ${n}`, historical_person_id: r.partner, member_id: null },
      ],
    });
  });

  // Defect caught: a result disappears on somebody's say-so.
  it('and every other correction is refused without published evidence', async () => {
    const r = doublesResult();
    const correction = theForm(await admin.visit(r.path), r.path);
    const competition = `/admin/events/${r.eventId}/results/disciplines/${r.discipline}`;
    const kind = theForm(await admin.visit(competition), competition);
    const forms = [
      correction, { ...correction, action: `${r.path}/confirm` },
      { ...correction, action: `${r.path}/remove` }, { ...correction, action: `${r.path}/remove/confirm` },
      kind, { ...kind, action: `${competition}/confirm` },
    ];
    for (const form of forms) {
      const refused = await admin.submit(form, { reason: '<b></b>' });
      expect(refused.status, form.action).toBe(422);
      expect(bannerOf(refused), form.action).toBe('form-error-banner');
    }
    expect(competitor(r.first).historical_person_id).toBe(r.wrong);
    expect(audits(r.entry, 'event.result_removed')).toEqual([]);
  });
});
