/**
 * An administrator puts right what the archive import left behind, through the
 * real forms: a club website that was withheld, an event with no city, a
 * country the list lacks or only a year for its days, and a competition that has published results. The
 * audit log then shows what each value was, however long.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, theForm } from '../fixtures/formBrowser';
import {
  insertMember, insertClub, insertEvent, insertDiscipline, insertResultEntry, insertResultParticipant,
  insertAuditEntry,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7613');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
let admin: Browser;

beforeAll(async () => {
  db = createTestDb(dbPath);
  const id = insertMember(db, { slug: 'fix_admin', login_email: 'fix-admin@example.com', is_admin: 1 });
  app = (await importApp())();
  admin = new Browser(app).signedInAs({ id }, 'admin');
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

describe('a withheld club website', () => {
  // Defect caught: the administrator corrects the address, is told it worked,
  // and the club's page still shows no website because the old address's
  // reason for being withheld outlived it.
  it('shows on the club page once corrected', async () => {
    const clubId = insertClub(db, {
      name: 'Withheld Website Club', publiclyVisible: true, country: 'Canada', region: 'Ontario',
      external_url: 'https://gone.example/', external_url_quarantine_reason: 'dead',
    });
    const record = `/admin/clubs/${clubId}`;
    const review = await admin.submit(theForm(await admin.visit(record), `${record}/content`), {
      external_url: 'https://example.com/', reason: 'The club moved its site.',
    });
    const done = await admin.submit(theForm(review, `${record}/content/confirm`));
    expect(done.status).toBe(200);

    const tag = (db.prepare('SELECT t.tag_normalized AS t FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?')
      .get(clubId) as { t: string }).t;
    const page = await admin.visit(`/clubs/${tag.slice(1)}`);
    expect(page.html).toContain('href="https://example.com/"');
  });
});

describe('an imported event with no city and an unlisted country', () => {
  const seed = (o: { city: string; country: string }) => insertEvent(db, {
    title: 'Mispeled Open', status: 'completed', start_date: '1994-05-01', end_date: '1994-05-02', ...o,
  });
  const stored = (id: string) => db.prepare('SELECT title, city, country FROM events WHERE id = ?').get(id);

  // Defect caught: the form refuses every correction to such an event until
  // the administrator makes up a city and a country for it.
  it('takes a correction to its title and keeps both as they were', async () => {
    const id = seed({ city: '', country: 'Unknown' });
    const record = `/admin/events/${id}`;
    const review = await admin.submit(theForm(await admin.visit(record), `${record}/details`), {
      title: 'Misspelled Open', reason: 'Spelling.',
    });
    await admin.submit(theForm(review, `${record}/details/confirm`));
    expect(stored(id)).toEqual({ title: 'Misspelled Open', city: '', country: 'Unknown' });
  });

  // The archive's oldest events, among them every one with no city, hold only a
  // year for both days. Defect caught: the date box comes up empty and required,
  // so nothing on such an event can be corrected without inventing its days.
  it('keeps a year-only date when another field is corrected, and takes the full dates once known', async () => {
    const id = insertEvent(db, {
      title: 'Year Onnly Open', status: 'completed', start_date: '1980', end_date: '1980', city: '', country: 'United States',
    });
    const record = `/admin/events/${id}`;
    const correct = async (answers: Record<string, string>) => {
      const review = await admin.submit(theForm(await admin.visit(record), `${record}/details`), { reason: 'Archive.', ...answers });
      return review.status === 200 ? admin.submit(theForm(review, `${record}/details/confirm`)) : review;
    };
    const days = () => db.prepare('SELECT title, start_date, end_date FROM events WHERE id = ?').get(id);

    await correct({ title: 'Year Only Open' });
    expect(days()).toEqual({ title: 'Year Only Open', start_date: '1980', end_date: '1980' });

    for (const refused of [{ start_date: '1981' }, { start_date: '1980-06-14' }, { start_date: 'June' }]) {
      expect((await correct(refused)).status, JSON.stringify(refused)).toBe(422);
    }
    expect(days()).toEqual({ title: 'Year Only Open', start_date: '1980', end_date: '1980' });

    await correct({ start_date: '1980-06-14', end_date: '1980-06-15' });
    expect(days()).toEqual({ title: 'Year Only Open', start_date: '1980-06-14', end_date: '1980-06-15' });
  });

  // Defect caught: allowing the blank for one event lets a correction erase a
  // known city, or store a country nobody can choose, on another.
  it('still refuses to blank a known city or to store another unlisted country', async () => {
    const id = seed({ city: 'Portland', country: 'United States' });
    const record = `/admin/events/${id}`;
    const form = theForm(await admin.visit(record), `${record}/details`);
    const set = (name: string, value: string) => ({
      ...form, fields: form.fields.map((f) => (f.name === name ? { ...f, value, required: false } : f)),
    });
    for (const attempt of [set('city', ''), set('country', 'Unknown')]) {
      const res = await admin.submit(attempt, { reason: 'Trying.' });
      expect(res.status).toBe(422);
    }
    expect(stored(id)).toEqual({ title: 'Mispeled Open', city: 'Portland', country: 'United States' });
  });
});

describe('removing a competition that has results', () => {
  // Defect caught: the removal crashes at the final button, or takes published
  // results with it.
  it('is refused with the number of results, and an empty competition can still be removed', async () => {
    const eventId = insertEvent(db, { title: 'Results Stay Open', status: 'completed' });
    const full = insertDiscipline(db, eventId, { name: 'Open Singles Footbag Net', sort_order: 1 });
    const empty = insertDiscipline(db, eventId, { name: 'Novice Singles Footbag Net', sort_order: 2 });
    for (const placement of [1, 2]) {
      insertResultParticipant(db, insertResultEntry(db, eventId, null, full, { placement }), `Player ${placement}`);
    }
    const record = `/admin/events/${eventId}`;
    const refused = await admin.submit(
      theForm(await admin.visit(record), `${record}/divisions/${full}/remove`), { reason: 'Listed twice.' },
    );
    expect(refused.status).toBe(422);
    expect(refused.html).toContain('This competition has 2 results.');
    expect(db.prepare('SELECT COUNT(*) AS n FROM event_result_entries WHERE discipline_id = ?').get(full)).toEqual({ n: 2 });

    const review = await admin.submit(
      theForm(await admin.visit(record), `${record}/divisions/${empty}/remove`), { reason: 'Never held.' },
    );
    await admin.submit(theForm(review, `${record}/divisions/${empty}/remove/confirm`));
    expect(db.prepare('SELECT id FROM event_disciplines WHERE event_id = ?').all(eventId)).toEqual([{ id: full }]);
  });
});

describe('the audit page', () => {
  const values = (html: string) => [...html.matchAll(/<dd class="broadcast-body">([\s\S]*?)<\/dd>/g)].map((m) => m[1]);

  // Defect caught: the administrator who must restore a wrong edit can read
  // only the first few words of what the value was.
  it('shows each old and new value whole, in either stored shape, and every other detail', async () => {
    const long = (word: string) => `${word} `.repeat(400).trim();
    insertAuditEntry(db, {
      action_type: 'club.content_corrected', entity_type: 'club', entity_id: 'values-changes',
      metadata: { changes: { description: { before: long('old'), after: long('new') }, region: { before: null, after: 'Ontario' } }, note: long('detail') },
    });
    insertAuditEntry(db, {
      action_type: 'event.result_corrected', entity_type: 'event_result_entry', entity_id: 'values-before-after',
      metadata: { fields: ['placement'], before: { placement: 3 }, after: { placement: 2 } },
    });

    const changes = await admin.visit('/admin/audit-log?entityType=club&entityId=values-changes');
    expect(values(changes.html)).toEqual([long('old'), long('new'), '(none)', 'Ontario']);
    expect(decode(changes.html)).toContain(`note=${long('detail')}`);

    const pair = await admin.visit('/admin/audit-log?entityType=event_result_entry&entityId=values-before-after');
    expect(values(pair.html)).toEqual(['3', '2']);
  });

  // Defect caught: a stored value runs as script in an administrator's session.
  it('shows a value holding markup as text', async () => {
    insertAuditEntry(db, {
      action_type: 'club.content_edited', entity_type: 'club', entity_id: 'values-markup',
      metadata: { changes: { description: { before: '<img src=x onerror=alert(1)>', after: '' } } },
    });
    const page = await admin.visit('/admin/audit-log?entityType=club&entityId=values-markup');
    expect(page.html).not.toContain('<img src=x');
    expect(values(page.html)[0]).toBe('&lt;img src&#x3D;x onerror&#x3D;alert(1)&gt;');
  });
});
