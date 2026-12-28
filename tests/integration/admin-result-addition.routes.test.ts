/**
 * An administrator adds a result that was left out of a competition whose
 * results are already published, crediting each competitor to a historical
 * record, to a member who holds none, or to nobody.
 *
 * Adding previews first and names its published evidence. It is written once
 * however often it is submitted, keeps to competitions that already have
 * results, and marks attended only a chosen person with a confirmed
 * registration, whose standing and emails then follow as for any other mark.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, formsOn,theForm, type Form, type Page } from '../fixtures/formBrowser';
import { isoDaysFromNow } from '../fixtures/clock';
import {
  completeOnboarding, insertMember, insertHistoricalPerson, insertEvent, insertDiscipline, insertEventOrganizer,
  insertRegistration, insertResultEntry, insertResultParticipant,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7743');
const EVIDENCE = 'Results sheet, page 2';

let db: BetterSqlite3.Database;
let admin: Browser;
let otherAdmin: Browser;
let visitor: Browser;
let adminId: string;

beforeAll(async () => {
  db = createTestDb(dbPath);
  adminId = insertMember(db, { slug: 'ra_admin', login_email: 'ra-admin@example.com', is_admin: 1 });
  const otherId = insertMember(db, { slug: 'ra_admin_two', login_email: 'ra-admin-two@example.com', is_admin: 1 });
  const app = (await importApp())();
  admin = new Browser(app).signedInAs({ id: adminId }, 'admin');
  otherAdmin = new Browser(app).signedInAs({ id: otherId }, 'admin');
  visitor = new Browser(app);
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

let n = 0;

/** An event that ended five days ago, its singles results published with one entry. */
function endedEvent(o: { status?: 'completed' | 'draft' } = {}) {
  n += 1;
  const day = isoDaysFromNow(-5).slice(0, 10);
  const eventId = insertEvent(db, {
    title: `Addition Cup ${n}`, start_date: day, end_date: day, status: o.status ?? 'completed',
  });
  const singles = insertDiscipline(db, eventId, { name: 'Open Singles', sort_order: 1 });
  const doubles = insertDiscipline(db, eventId, { name: 'Open Doubles', team_type: 'doubles', sort_order: 2 });
  const winner = insertHistoricalPerson(db, { person_name: `Winner ${n}` });
  const entry = insertResultEntry(db, eventId, null, singles, { placement: 1 });
  const winnerRow = insertResultParticipant(db, entry, `Winner ${n}`, { historical_person_id: winner });
  const results = `/admin/events/${eventId}/results`;
  return { n, eventId, singles, doubles, winner, entry, winnerRow, results, add: `${results}/entries/add` };
}

function member(slug: string, name: string, o: Record<string, unknown> = {}): string {
  const id = insertMember(db, {
    slug, display_name: name, real_name: name, login_email: `${slug.replace(/_/g, '-')}@example.com`, ...o,
  });
  completeOnboarding(db, id);
  return id;
}

const openForm = (e: { add: string; singles: string }, browser = admin): Promise<Page> =>
  browser.visit(`${e.add}?competition=${e.singles}`);

/** Everything an addition could write, so a refusal or a repeat can be shown to write none of it. */
function written(): Record<string, number> {
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
  return {
    entries: count('event_result_entries'),
    participants: count('event_result_entry_participants'),
    audits: count('audit_entries'),
    mail: count('outbox_emails'),
    grants: count('active_player_grants'),
  };
}

const added = (eventId: string, original: string) => db.prepare(`
  SELECT e.id, e.discipline_id, e.placement, e.score_text, e.results_upload_id, e.created_by
  FROM event_result_entries AS e WHERE e.event_id = ? AND e.id <> ?
`).all(eventId, original) as Array<{
  id: string; discipline_id: string | null; placement: number; score_text: string | null;
  results_upload_id: string | null; created_by: string;
}>;
const competitors = (entryId: string) => db.prepare(`
  SELECT participant_order, display_name, historical_person_id, member_id
  FROM event_result_entry_participants WHERE result_entry_id = ? ORDER BY participant_order
`).all(entryId);
const audits = (entityId: string, action: string) => db.prepare(
  'SELECT actor_member_id, actor_type, reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
).all(entityId, action) as Array<{
  actor_member_id: string; actor_type: string; reason_text: string; metadata_json: string;
}>;
const mailTo = (template: string, memberId: string): number => (db.prepare(
  'SELECT COUNT(*) AS c FROM outbox_emails WHERE template_key = ? AND recipient_member_id = ?',
).get(template, memberId) as { c: number }).c;
const attendedAt = (registrationId: string) =>
  (db.prepare('SELECT attended_at FROM registrations WHERE id = ?').get(registrationId) as { attended_at: string | null }).attended_at;
const bannerOf = (page: Page) => (/class="(form-success-banner|form-notice|form-error-banner)"/.exec(page.html) ?? [])[1];
const valueOf = (form: Form, name: string) => form.fields.find((f) => f.name === name)?.value;

/** Search one of the form's pickers and choose the row it offers for this id. */
async function choose(page: Page, action: string, key: string, query: string, id: string): Promise<Page> {
  const closed = theForm(page, action).fields.some((f) => f.name === 'pick' && f.value === `open:${key}`);
  const opened = closed ? await admin.submit(theForm(page, action), { reason: EVIDENCE, pick: `open:${key}` }) : page;
  const searched = await admin.submit(theForm(opened, action), { pick_q: query, pick: `search:${key}` });
  expect(searched.html, `${query} is offered`).toContain(`value="choose:${key}:${id}"`);
  return admin.submit(theForm(searched, action), { pick: `choose:${key}:${id}` });
}

describe('adding a result that was left out', () => {
  // Defect caught: a left-out result cannot be put in, lands before anyone
  // confirms it, goes in without its evidence, or never reaches the event page
  // or the competitor's own page.
  it('previews, then writes the entry for the person credited, where visitors see it', async () => {
    const e = endedEvent();
    const person = insertHistoricalPerson(db, { person_name: `Zenobia Leftout ${e.n}` });
    const list = await admin.visit(e.results);
    expect(decode(list.html)).toContain(`href="${e.add}?competition=${e.singles}"`);

    const filled = await admin.submit(theForm(await openForm(e), e.add), {
      placement: '4', score_text: '11-15', name_1: `Zenobia L. ${e.n}`, reason: EVIDENCE, pick: 'open:credit1',
    });
    const chosen = await choose(filled, e.add, 'credit1', `Zenobia Leftout ${e.n}`, person);
    const form = theForm(chosen, e.add);
    expect([valueOf(form, 'placement'), valueOf(form, 'name_1'), valueOf(form, 'reason')])
      .toEqual(['4', `Zenobia L. ${e.n}`, EVIDENCE]);

    const before = written();
    const preview = await admin.submit(form);
    expect(preview.html).toContain(`Zenobia Leftout ${e.n}`);
    expect(written()).toEqual(before);

    const confirm = theForm(preview, `${e.add}/confirm`);
    const done = await admin.submit(confirm);
    expect(bannerOf(done)).toBe('form-success-banner');
    expect(done.path).toBe(e.results);

    const [entry, ...others] = added(e.eventId, e.entry);
    expect(others).toEqual([]);
    expect(entry).toMatchObject({
      discipline_id: e.singles, placement: 4, score_text: '11-15', results_upload_id: null, created_by: adminId,
    });
    expect(competitors(entry.id)).toEqual([
      { participant_order: 1, display_name: `Zenobia L. ${e.n}`, historical_person_id: person, member_id: null },
    ]);
    const rows = audits(entry.id, 'event.result_added');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_member_id: adminId, actor_type: 'admin', reason_text: EVIDENCE });
    expect(JSON.parse(rows[0].metadata_json)).toEqual({
      event_id: e.eventId, discipline_id: e.singles, placement: 4, score_text: '11-15',
      competitors: [{ order: 1, display_name: `Zenobia L. ${e.n}`, historical_person_id: person, member_id: null }],
    });

    const publicHref = /href="(\/events\/event_[^"]+)"/.exec(done.html)![1];
    expect((await visitor.visit(publicHref)).html).toContain(`Zenobia L. ${e.n}`);
    expect((await visitor.visit(`/history/${person}`)).html).toContain(`Addition Cup ${e.n}`);

    // The same confirmation sent again is one result, for whoever sends it.
    const after = written();
    expect(bannerOf(await admin.submit(confirm))).toBe('form-success-banner');
    expect(bannerOf(await otherAdmin.submit(confirm))).toBe('form-notice');
    expect(written()).toEqual(after);
  });

  // Defect caught: a removed result comes back when its old confirmation page
  // is sent again.
  it('does not put a removed result back from an old confirmation page', async () => {
    const e = endedEvent();
    const preview = await admin.submit(theForm(await openForm(e), e.add), {
      placement: '2', name_1: 'Passing Through', reason: EVIDENCE,
    });
    const confirm = theForm(preview, `${e.add}/confirm`);
    await admin.submit(confirm);
    const [entry] = added(e.eventId, e.entry);
    const path = `${e.results}/entries/${entry.id}`;
    const removal = await admin.submit({ ...theForm(await admin.visit(path), path), action: `${path}/remove` }, { reason: EVIDENCE });
    await admin.submit(theForm(removal, `${path}/remove/confirm`));
    const before = written();
    expect(bannerOf(await admin.submit(confirm))).toBe('form-notice');
    expect(added(e.eventId, e.entry)).toEqual([]);
    expect(written()).toEqual(before);
  });

  // Defect caught: a pair is filed with one name, or a doubles result cannot
  // be added because the form has room for one competitor.
  it('takes both names of a doubles pair, and results filed under no competition', async () => {
    const e = endedEvent();
    insertResultParticipant(db, insertResultEntry(db, e.eventId, null, e.doubles, { placement: 1 }), 'First Pair A');
    insertResultParticipant(db, insertResultEntry(db, e.eventId, null, null, { placement: 1 }), 'Overall Leader');

    const doubles = theForm(await admin.visit(`${e.add}?competition=${e.doubles}`), e.add);
    const half = await admin.submit({ ...doubles, fields: doubles.fields.map((f) => ({ ...f, required: false })) },
      { placement: '2', name_1: 'Pair One', reason: EVIDENCE });
    expect(half.status).toBe(422);
    const pair = await admin.submit(theForm(half, e.add), { name_2: 'Pair Two' });
    await admin.submit(theForm(pair, `${e.add}/confirm`));

    expect((await admin.visit(e.results)).html).toContain(`href="${e.add}"`);
    const general = await admin.submit(theForm(await admin.visit(e.add), e.add), {
      placement: '2', name_1: 'Overall Second', reason: EVIDENCE,
    });
    await admin.submit(theForm(general, `${e.add}/confirm`));

    const names = db.prepare(`
      SELECT e.discipline_id, p.participant_order, p.display_name FROM event_result_entry_participants AS p
      JOIN event_result_entries AS e ON e.id = p.result_entry_id
      WHERE e.event_id = ? AND e.placement = 2 ORDER BY e.discipline_id, p.participant_order
    `).all(e.eventId);
    expect(names).toEqual([
      { discipline_id: null, participant_order: 1, display_name: 'Overall Second' },
      { discipline_id: e.doubles, participant_order: 1, display_name: 'Pair One' },
      { discipline_id: e.doubles, participant_order: 2, display_name: 'Pair Two' },
    ]);
  });

  // Defect caught: an administrator publishes the first results of a
  // competition, or of an event whose results are not public, past the
  // organizer's upload and its completion of the event.
  it('reaches only a competition of this event that already has public results', async () => {
    const e = endedEvent();
    const other = endedEvent();
    const draft = endedEvent({ status: 'draft' });
    const real = theForm(await openForm(e), e.add);
    const answers = { placement: '2', name_1: 'Nobody', reason: EVIDENCE };
    const before = written();
    for (const [add, competition] of [
      [e.add, e.doubles], [e.add, other.singles], [e.add, 'no-such'], [e.add, ''], [draft.add, draft.singles],
    ]) {
      expect((await admin.visit(`${add}?competition=${competition}`)).status, competition).toBe(404);
      const fields = real.fields.map((f) => (f.name === 'competition' ? { ...f, value: competition } : f));
      expect((await admin.submit({ ...real, action: `${add}/confirm`, fields }, answers)).status, competition).toBe(404);
    }
    expect(written()).toEqual(before);
  });

  // Defect caught: an unusable entry is stored, or the administrator loses
  // what they typed when it is refused.
  it('is refused without evidence, a placement or a name, keeping what was typed', async () => {
    const e = endedEvent();
    const form = theForm(await openForm(e), e.add);
    const loose = { ...form, fields: form.fields.map((f) => ({ ...f, required: false })) };
    const good = { placement: '2', score_text: 'kept score', name_1: 'Kept Name', reason: EVIDENCE };
    const before = written();
    for (const bad of [{ reason: '<b></b>' }, { placement: '0' }, { placement: 'second' }, { name_1: ' ' }]) {
      for (const action of [e.add, `${e.add}/confirm`]) {
        const refused = await admin.submit({ ...loose, action }, { ...good, ...bad });
        expect(refused.status).toBe(422);
        expect(bannerOf(refused)).toBe('form-error-banner');
        expect(valueOf(theForm(refused, e.add), 'score_text')).toBe('kept score');
      }
    }
    expect(written()).toEqual(before);
  });

  // Defect caught: one person holds two places in one competition, because the
  // result was there already under another spelling.
  it('is refused for a person who already has a result in the competition', async () => {
    const e = endedEvent();
    const holder = member(`dup_${e.n}`, `Dora Duplicate ${e.n}`);
    const second = insertResultEntry(db, e.eventId, null, e.singles, { placement: 2 });
    insertResultParticipant(db, second, 'Dora D.', { member_id: holder });
    const base = await admin.submit(theForm(await openForm(e), e.add), {
      placement: '5', name_1: 'Spelled Otherwise', reason: EVIDENCE, pick: 'open:credit1',
    });
    const before = written();
    const winner = await choose(base, e.add, 'credit1', `Winner ${e.n}`, e.winner);
    const again = await choose(base, e.add, 'member1', `Dora Duplicate ${e.n}`, holder);
    for (const [page, name] of [[winner, `Winner ${e.n}`], [again, `Dora Duplicate ${e.n}`]] as const) {
      const refused = await admin.submit(theForm(page, e.add));
      expect(refused.status).toBe(422);
      expect(refused.html).toContain(name);
      expect(bannerOf(refused)).toBe('form-error-banner');
    }
    expect(written()).toEqual(before);
  });
});

describe('attendance of a person added to the results', () => {
  // Defect caught: a member who competed and was left out stays unmarked and
  // without the standing attendance earns, or nobody is told.
  it('is marked for the member chosen, with the standing and emails any mark brings', async () => {
    const e = endedEvent();
    const walker = member(`walker_${e.n}`, `Wanda Walker ${e.n}`);
    const organizer = member(`organizer_${e.n}`, `Olga Organizer ${e.n}`);
    insertEventOrganizer(db, e.eventId, organizer);
    const registration = insertRegistration(db, e.eventId, walker, { status: 'confirmed' });

    const typed = await admin.submit(theForm(await openForm(e), e.add), {
      placement: '3', name_1: `Wanda Walker ${e.n}`, reason: EVIDENCE, pick: 'open:member1',
    });
    const preview = await admin.submit(theForm(await choose(typed, e.add, 'member1', `Wanda Walker ${e.n}`, walker), e.add));
    expect(attendedAt(registration)).toBeNull();
    const confirm = theForm(preview, `${e.add}/confirm`);
    expect(bannerOf(await admin.submit(confirm))).toBe('form-success-banner');

    const [entry] = added(e.eventId, e.entry);
    expect(competitors(entry.id)).toEqual([
      { participant_order: 1, display_name: `Wanda Walker ${e.n}`, historical_person_id: null, member_id: walker },
    ]);
    expect(attendedAt(registration)).not.toBeNull();
    const standing = db.prepare(
      'SELECT COUNT(*) AS c FROM active_player_grants WHERE member_id = ? AND related_registration_id = ?',
    ).get(walker, registration);
    expect(standing).toEqual({ c: 1 });
    const marks = audits(e.eventId, 'event.attendance_corrected');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ actor_member_id: adminId, actor_type: 'admin', reason_text: EVIDENCE });
    expect(mailTo('event_attendance_active_player', walker)).toBe(1);
    expect(mailTo('event_record_corrected', organizer)).toBe(1);

    const after = written();
    await admin.submit(confirm);
    expect(written()).toEqual(after);
  });

  // Defect caught: a member with a historical record is credited beside it
  // instead of through it, or the mark is lost because the record was chosen.
  it('is marked for the member whose historical record was chosen', async () => {
    const e = endedEvent();
    const record = insertHistoricalPerson(db, { person_name: `Rita Record ${e.n}` });
    const holder = member(`rita_${e.n}`, `Rita Record ${e.n}`, { historical_person_id: record });
    const registration = insertRegistration(db, e.eventId, holder, { status: 'confirmed' });
    const start = await openForm(e);
    const opened = await admin.submit(theForm(start, e.add), {
      placement: '3', name_1: `Rita Record ${e.n}`, reason: EVIDENCE, pick: 'open:member1',
    });
    const searched = await admin.submit(theForm(opened, e.add), { pick_q: `Rita Record ${e.n}`, pick: 'search:member1' });
    expect(searched.html).not.toContain(`choose:member1:${holder}`);
    const chosen = await choose(searched, e.add, 'credit1', `Rita Record ${e.n}`, record);
    await admin.submit(theForm(await admin.submit(theForm(chosen, e.add)), `${e.add}/confirm`));
    expect(competitors(added(e.eventId, e.entry)[0].id)).toMatchObject([{ historical_person_id: record, member_id: holder }]);
    expect(attendedAt(registration)).not.toBeNull();

    // A member linked to their record between the preview and the confirmation is credited through it too.
    const late = insertHistoricalPerson(db, { person_name: `Lena Late ${e.n}` });
    const linked = member(`lena_${e.n}`, `Lena Late ${e.n}`);
    const typed = await admin.submit(theForm(await openForm(e), e.add), {
      placement: '4', name_1: `Lena Late ${e.n}`, reason: EVIDENCE, pick: 'open:member1',
    });
    const preview = await admin.submit(theForm(await choose(typed, e.add, 'member1', `Lena Late ${e.n}`, linked), e.add));
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(late, linked);
    await admin.submit(theForm(preview, `${e.add}/confirm`));
    const fourth = added(e.eventId, e.entry).find((r) => r.placement === 4)!;
    expect(competitors(fourth.id)).toMatchObject([{ historical_person_id: late, member_id: linked }]);
  });

  // Defect caught: a namesake is marked as attended and given standing because
  // their name was typed.
  it('is left alone when only a matching name was typed, or the registration was canceled', async () => {
    const e = endedEvent();
    const namesake = member(`namesake_${e.n}`, `Nora Namesake ${e.n}`);
    const registration = insertRegistration(db, e.eventId, namesake, { status: 'confirmed' });
    const quitter = member(`quitter_${e.n}`, `Quinn Quitter ${e.n}`);
    const canceled = insertRegistration(db, e.eventId, quitter, { status: 'canceled' });
    const before = written();

    const named = await admin.submit(theForm(await openForm(e), e.add), {
      placement: '3', name_1: `Nora Namesake ${e.n}`, reason: EVIDENCE,
    });
    await admin.submit(theForm(named, `${e.add}/confirm`));
    const typed = await admin.submit(theForm(await openForm(e), e.add), {
      placement: '4', name_1: `Quinn Quitter ${e.n}`, reason: EVIDENCE, pick: 'open:member1',
    });
    const chosen = await choose(typed, e.add, 'member1', `Quinn Quitter ${e.n}`, quitter);
    await admin.submit(theForm(await admin.submit(theForm(chosen, e.add)), `${e.add}/confirm`));

    expect(added(e.eventId, e.entry)).toHaveLength(2);
    expect([attendedAt(registration), attendedAt(canceled)]).toEqual([null, null]);
    expect(written()).toEqual({
      ...before, entries: before.entries + 2, participants: before.participants + 2, audits: before.audits + 2,
    });
  });
});

describe('crediting an existing result to a member with no historical record', () => {
  // Defect caught: a member who never appeared in the old results can never be
  // credited, so their result stays on nobody's or somebody else's page.
  it('moves the credit to the member, and back to a record', async () => {
    const e = endedEvent();
    const fresh = member(`fresh_${e.n}`, `Freya Fresh ${e.n}`);
    const path = `${e.results}/entries/${e.entry}`;
    const picked = await choose(await admin.visit(path), path, 'member1', `Freya Fresh ${e.n}`, fresh);
    const preview = await admin.submit(theForm(picked, path), { reason: EVIDENCE });
    expect(preview.html).toContain(`Freya Fresh ${e.n}`);
    await admin.submit(theForm(preview, `${path}/confirm`));
    expect(competitors(e.entry)).toMatchObject([{ historical_person_id: null, member_id: fresh }]);
    expect(JSON.parse(audits(e.entry, 'event.result_corrected')[0].metadata_json).credits).toEqual([{
      competitor: 1,
      before: { historical_person_id: e.winner, member_id: null },
      after: { historical_person_id: null, member_id: fresh },
    }]);

    const back = await admin.submit(theForm(await admin.visit(path), path), { reason: EVIDENCE, pick: 'change:credit1' });
    const found = await admin.submit(theForm(back, path), { pick_q: `Winner ${e.n}`, pick: 'search:credit1' });
    const record = await admin.submit(theForm(found, path), { pick: `choose:credit1:${e.winner}` });
    await admin.submit(theForm(await admin.submit(theForm(record, path), { reason: EVIDENCE }), `${path}/confirm`));
    expect(competitors(e.entry)).toMatchObject([{ historical_person_id: e.winner, member_id: null }]);
  });

  // Defect caught: a deleted account, or an id nobody chose from the search, is
  // stored as the person who earned a result.
  it('offers and accepts only an account that still exists', async () => {
    const e = endedEvent();
    const gone = member(`gone_${e.n}`, `Gina Gone ${e.n}`, { deleted_at: isoDaysFromNow(-1) });
    const path = `${e.results}/entries/${e.entry}`;
    const opened = await admin.submit(theForm(await admin.visit(path), path), { reason: EVIDENCE, pick: 'open:member1' });
    const searched = await admin.submit(theForm(opened, path), { pick_q: `Gina Gone ${e.n}`, pick: 'search:member1' });
    expect(searched.html).not.toContain(gone);
    const form = theForm(await admin.visit(path), path);
    for (const id of [gone, 'no-such-member']) {
      const fields = form.fields.map((f) => (f.name === `member_${e.winnerRow}` ? { ...f, value: id } : f));
      expect((await admin.submit({ ...form, fields }, { reason: EVIDENCE })).status, id).toBe(422);
    }
    expect(formsOn(searched.html).length).toBeGreaterThan(0);
    expect(competitors(e.entry)).toMatchObject([{ historical_person_id: e.winner, member_id: null }]);
  });
});
