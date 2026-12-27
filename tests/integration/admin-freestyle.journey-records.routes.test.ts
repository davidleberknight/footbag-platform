/**
 * An administrator's whole journeys through the two record editors, from the
 * dashboard to what a signed-out visitor then reads: a new freestyle record that
 * beats an old one, a published record that turns out to be in doubt, and a
 * consecutive-kicks record from its addition to its removal. Each one goes
 * through the links and forms the pages serve, makes the mistake a curator
 * realistically makes, sends the good form twice, and reads the audit trail.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertConsecutiveKicksRecord,
  insertFreestyleRecord,
  insertFreestyleTrick,
  insertHistoricalPerson,
  insertMember,
} from '../fixtures/factories';
import { Browser, theForm, type Form, type Page } from '../fixtures/formBrowser';
import {
  DASHBOARD, audited, follow, linksOf, rowsWith, shown, successes, theAudit, wordsOf,
} from './admin-freestyle.journey-kit';

const { dbPath } = setTestEnv('4865');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;

const ADMIN = { id: 'aaaaaaaa-0000-0000-0000-000000004865' };
const MEMBER = { id: 'bbbbbbbb-0000-0000-0000-000000004865' };

const RECORDS = '/admin/freestyle/records';
const KICKS = '/admin/freestyle/consecutive-records';
const TRICK_PAGE = '/freestyle/tricks/quorvex';

const curator = () => new Browser(app).signedInAs(ADMIN, 'admin');
const visit = (path: string): Promise<Page> => new Browser(app).visit(path);

const record = (id: string) =>
  db.prepare('SELECT * FROM freestyle_records WHERE id = ?').get(id) as Record<string, unknown>;
const kicks = (id: string) =>
  db.prepare('SELECT * FROM consecutive_kicks_records WHERE id = ?').get(id) as Record<string, unknown> | undefined;

async function openList(browser: Browser, href: string): Promise<Page> {
  expect((await visit(href)).path).toBe('/login');
  expect((await new Browser(app).signedInAs(MEMBER).visit(href)).status).toBe(403);
  return follow(browser, await browser.visit(DASHBOARD), href);
}

/** The value of the holder picker's button for this step, as the form offers it. */
const button = (form: Form, step: RegExp): string => {
  const found = form.fields.filter((f) => f.name === 'pick' && f.type === 'submit' && step.test(f.value));
  expect(found.length, `a holder button matching ${step}`).toBeGreaterThan(0);
  return found[0].value;
};

/** The record id an edit page's address names. */
const idOf = (page: Page): string => {
  const id = page.path.match(/-?records\/([^/]+)\/edit$/)?.[1];
  expect(id, `an edit page, not ${page.path}`).toBeDefined();
  return id!;
};

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN.id, slug: 'records_admin', display_name: 'Records Admin', login_email: 'records-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER.id, slug: 'records_member', display_name: 'Records Member', login_email: 'records-member@example.com' });
  insertHistoricalPerson(db, { person_id: 'person-tamsin', person_name: 'Tamsin Verholt', source_scope: 'CANONICAL' });
  insertFreestyleTrick(db, { slug: 'quorvex', canonical_name: 'quorvex', adds: '4', category: 'compound', review_status: 'expert_reviewed' });
  insertFreestyleRecord(db, {
    id: 'rec-old', display_name: 'Ivo Standish', trick_name: 'quorvex', value_numeric: 31, achieved_date: '2015-04-02',
  });
  insertFreestyleRecord(db, {
    id: 'rec-doubted', display_name: 'Bram Oakhollow', trick_name: 'quorvex', value_numeric: 27, achieved_date: '2016-07-09',
  });
  insertConsecutiveKicksRecord(db, {
    id: 'ckr-first', section: 'Highest Official Scores', subsection: 'Singles Consecutive 20,000+ Club', discipline: 'Open Singles',
    sort_order: 101, rank: 1, player_1: 'Lorne Hask', score: 45001,
  });
  app = (await importApp())();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('a new freestyle record that beats an old one', () => {
  // Defect caught: a beaten record stands beside the one that beat it, the new
  // one is entered twice or under nobody, or the pair can retire each other and
  // take both off the site.
  it('is entered for a person chosen by search, retires the old record, and is the one visitors read', async () => {
    const browser = curator();
    const list = await openList(browser, RECORDS);
    expect(rowsWith((await visit('/freestyle/records')).html, 'Ivo Standish', '31')).toHaveLength(1);

    const NEW = `${RECORDS}/new`;
    const blank = await follow(browser, list, NEW);
    const [chosen, searching] = await audited(db, async () => {
      const opened = await browser.submit(theForm(blank, RECORDS), {
        trickName: 'quorvex', valueNumeric: '44', pick: button(theForm(blank, RECORDS), /^open:/),
      });
      const search = theForm(opened, RECORDS);
      const results = await browser.submit(search, { pick_q: 'tamsin', pick: button(search, /^search:/) });
      expect(wordsOf(results.html)).toContain('Tamsin Verholt');
      const hits = theForm(results, RECORDS);
      return browser.submit(hits, { pick: button(hits, /^choose:.*person-tamsin$/) });
    });
    expect(searching).toEqual([]);
    const form = theForm(chosen, RECORDS);
    expect(shown(form, 'personId')).toBe('person-tamsin');
    expect(shown(form, 'trickName')).toBe('quorvex');
    expect(shown(form, 'valueNumeric')).toBe('44');

    // The slip: a day that month does not have.
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM freestyle_records').get() as { n: number }).n;
    const before = count();
    const typed = { achievedDate: '2026-06-31', datePrecision: 'day', source: 'Open final video', confidence: 'verified' };
    const [refused, refusedRows] = await audited(db, () => browser.submit(form, typed));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    expect(count()).toBe(before);
    const kept = theForm(refused, RECORDS);
    expect(shown(kept, 'personId')).toBe('person-tamsin');
    expect(shown(kept, 'source')).toBe('Open final video');

    const [created, createdRows] = await audited(db, () => browser.submit(kept, { achievedDate: '2026-06-30' }));
    expect(successes(created)).toHaveLength(1);
    const id = idOf(created);
    theAudit(createdRows, 'freestyle.record.created', id, ADMIN.id);
    expect(record(id)).toMatchObject({
      person_id: 'person-tamsin', trick_name: 'quorvex', value_numeric: 44, achieved_date: '2026-06-30',
      date_precision: 'day', source: 'Open final video', confidence: 'verified', superseded_by: null,
    });
    const [again, createdTwice] = await audited(db, () => browser.submit(kept, { achievedDate: '2026-06-30' }));
    expect(createdTwice).toEqual([]);
    expect(idOf(again)).toBe(id);
    expect(count()).toBe(before + 1);

    // The old record is found by its holder and pointed at the one that beat it.
    const OLD = `${RECORDS}/rec-old/edit`;
    const results = await browser.visit(`${RECORDS}?q=standish`);
    expect(rowsWith(results.html, 'Tamsin Verholt')).toEqual([]);
    const old = theForm(await follow(browser, results, OLD), OLD);
    const [retired, retiredRows] = await audited(db, () => browser.submit(old, { supersededBy: id }));
    expect(successes(retired)).toHaveLength(1);
    expect(theAudit(retiredRows, 'freestyle.record.updated', 'rec-old', ADMIN.id).changes)
      .toEqual({ superseded_by: { before: null, after: id } });
    const [, retiredTwice] = await audited(db, () => browser.submit(old, { supersededBy: id }));
    expect(retiredTwice).toEqual([]);

    // The other way round is refused, so neither record can retire both.
    const NEWEST = `${RECORDS}/${id}/edit`;
    const [loop, loopRows] = await audited(db, async () =>
      browser.submit(theForm(await browser.visit(NEWEST), NEWEST), { supersededBy: 'rec-old' }));
    expect(loop.status).toBe(422);
    expect(loopRows).toEqual([]);
    expect(record(id).superseded_by).toBeNull();

    const records = await visit('/freestyle/records');
    expect(rowsWith(records.html, 'Tamsin Verholt', '44')).toHaveLength(1);
    expect(wordsOf(records.html)).not.toContain('Ivo Standish');
    // The trick's own page keeps its history, and tells the beaten record apart.
    const trick = await visit(TRICK_PAGE);
    expect(rowsWith(trick.html, 'Tamsin Verholt', '44')).toHaveLength(1);
    expect(rowsWith(trick.html, 'Tamsin Verholt', 'Earlier record')).toEqual([]);
    expect(rowsWith(trick.html, 'Ivo Standish', '31', 'Earlier record')).toHaveLength(1);
    // The beaten record is kept, not deleted.
    expect(rowsWith((await browser.visit(RECORDS)).html, 'Ivo Standish', '31')).toHaveLength(1);
  });
});

describe('a published record whose accuracy comes into question', () => {
  // Defect caught: a doubted record stays on public show, is deleted with its
  // history, or cannot be corrected and stood back up.
  it('leaves every public page when marked disputed, and returns corrected', async () => {
    const EDIT = `${RECORDS}/rec-doubted/edit`;
    const browser = curator();
    await follow(browser, await browser.visit(DASHBOARD), RECORDS);
    const seen = async () => [
      rowsWith((await visit('/freestyle/records')).html, 'Bram Oakhollow').length,
      rowsWith((await visit(TRICK_PAGE)).html, 'Bram Oakhollow').length,
    ];
    expect(await seen()).toEqual([1, 1]);

    const edit = await follow(browser, await browser.visit(`${RECORDS}?q=quorvex`), EDIT);
    const [, doubtedRows] = await audited(db, () => browser.submit(theForm(edit, EDIT), { confidence: 'disputed' }));
    expect(theAudit(doubtedRows, 'freestyle.record.updated', 'rec-doubted', ADMIN.id).changes)
      .toEqual({ confidence: { before: 'probable', after: 'disputed' } });
    expect(await seen()).toEqual([0, 0]);
    expect(record('rec-doubted')).toMatchObject({ value_numeric: 27, display_name: 'Bram Oakhollow' });
    expect(rowsWith((await browser.visit(`${RECORDS}?q=oakhollow`)).html, 'Bram Oakhollow', '27')).toHaveLength(1);

    // The slip while correcting it: a count typed as words.
    const settled = theForm(await browser.visit(EDIT), EDIT);
    const [refused, refusedRows] = await audited(db, () =>
      browser.submit(settled, { valueNumeric: 'twenty six', confidence: 'verified' }));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    expect(await seen()).toEqual([0, 0]);
    const kept = theForm(refused, EDIT);
    expect(shown(kept, 'valueNumeric')).toBe('twenty six');
    expect(shown(kept, 'confidence')).toBe('verified');

    const [, correctedRows] = await audited(db, () => browser.submit(kept, { valueNumeric: '26' }));
    expect(theAudit(correctedRows, 'freestyle.record.updated', 'rec-doubted', ADMIN.id).changes).toEqual({
      value_numeric: { before: 27, after: 26 },
      confidence: { before: 'disputed', after: 'verified' },
    });
    expect(await seen()).toEqual([1, 1]);
    expect(rowsWith((await visit('/freestyle/records')).html, 'Bram Oakhollow', '26')).toHaveLength(1);
  });
});

describe('a consecutive-kicks record, from its addition to its removal', () => {
  // Defect caught: a row takes another's place, a reorder makes a new record of
  // it, or a removed row stays on the public page or leaves no trace of itself.
  it('is added, moved ahead, corrected and removed, with the public page following each time', async () => {
    const browser = curator();
    const add = theForm(await follow(browser, await openList(browser, KICKS), `${KICKS}/new`), KICKS);
    const places = async () => {
      const words = wordsOf((await visit('/consecutives')).html);
      return { hask: words.indexOf('Lorne Hask'), pell: words.indexOf('Una Pellworth') };
    };
    expect((await places()).pell).toBe(-1);

    // The slip: a position another row already holds.
    const typed = {
      section: 'Highest Official Scores', subsection: 'Singles Consecutive 20,000+ Club', discipline: 'Open Singles',
      rank: '2', player1: 'Una Pellworth', score: '39210', eventName: 'Autumn Open', sortOrder: '101',
    };
    const [refused, refusedRows] = await audited(db, () => browser.submit(add, typed));
    expect(refused.status).toBe(422);
    expect(refusedRows).toEqual([]);
    const kept = theForm(refused, KICKS);
    for (const [name, value] of Object.entries(typed)) expect(shown(kept, name), name).toBe(value);

    const [created, createdRows] = await audited(db, () => browser.submit(kept, { sortOrder: '102' }));
    expect(successes(created)).toHaveLength(1);
    const id = idOf(created);
    theAudit(createdRows, 'freestyle.consecutive_record.created', id, ADMIN.id);
    const [again, createdTwice] = await audited(db, () => browser.submit(kept, { sortOrder: '102' }));
    expect(createdTwice).toEqual([]);
    expect(idOf(again)).toBe(id);
    const behind = await places();
    expect(behind.hask).toBeGreaterThan(-1);
    expect(behind.pell).toBeGreaterThan(behind.hask);
    expect(rowsWith((await visit('/consecutives')).html, 'Una Pellworth', '39,210')).toHaveLength(1);

    // Moving it ahead keeps it the same record.
    const EDIT = `${KICKS}/${id}/edit`;
    const edit = theForm(await follow(browser, await browser.visit(KICKS), EDIT), EDIT);
    const born = kicks(id)!.created_at;
    const [moved, movedRows] = await audited(db, () => browser.submit(edit, { sortOrder: '100', score: '46210', rank: '1' }));
    expect(successes(moved)).toHaveLength(1);
    expect(idOf(moved)).toBe(id);
    expect(theAudit(movedRows, 'freestyle.consecutive_record.updated', id, ADMIN.id).changes).toEqual({
      sort_order: { before: 102, after: 100 },
      score: { before: 39210, after: 46210 },
      rank: { before: 2, after: 1 },
    });
    const [, movedTwice] = await audited(db, () => browser.submit(edit, { sortOrder: '100', score: '46210', rank: '1' }));
    expect(movedTwice).toEqual([]);
    expect(kicks(id)).toMatchObject({ created_at: born, player_1: 'Una Pellworth', sort_order: 100 });
    const ahead = await places();
    expect(ahead.pell).toBeGreaterThan(-1);
    expect(ahead.pell).toBeLessThan(ahead.hask);

    const remove = theForm(await browser.visit(EDIT), `${KICKS}/${id}/delete`);
    const [removed, removedRows] = await audited(db, () => browser.submit(remove));
    expect(removed.path).toBe(KICKS);
    expect(successes(removed)).toHaveLength(1);
    expect(linksOf(removed.html)).not.toContain(EDIT);
    expect(theAudit(removedRows, 'freestyle.consecutive_record.deleted', id, ADMIN.id).changes).toMatchObject({
      player_1: { before: 'Una Pellworth', after: null },
      score: { before: 46210, after: null },
      event_name: { before: 'Autumn Open', after: null },
    });
    const [, removedTwice] = await audited(db, () => browser.submit(remove));
    expect(removedTwice).toEqual([]);
    expect(kicks(id)).toBeUndefined();
    const last = await places();
    expect(last.pell).toBe(-1);
    expect(last.hask).toBeGreaterThan(-1);
  });
});
