/**
 * The freestyle player rankings (world titles on /freestyle/competition, doubles
 * pairs on /freestyle/partnerships) count every credited player.
 *
 * A result is credited to a historical record, to a member account, or to both.
 * A player is one person whichever way a result names them, and shows only what
 * the event's public results page shows: the recorded name, a profile link for a
 * member while the account is a live finished member, and never the account's own
 * country.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type BetterSqlite3 from 'better-sqlite3';
import { cachedGet } from '../fixtures/cachedGet';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createTestSessionJwt, insertDiscipline, insertEvent,insertHistoricalPerson, insertMember,
  insertResultEntry, insertResultParticipant,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7641');
let createApp: Awaited<ReturnType<typeof importApp>>;
/** The pages as a signed-in member, the viewer who can open the profiles linked. */
const page = (path: string) => request(createApp())
  .get(path)
  .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'nina' })}`);
const visitorPage = cachedGet(() => createApp());

type Credit = { name: string; member?: string; person?: string };

let nextYear = 1981;
/** One World Championships with the given freestyle winners: singles, then a pair. */
function worlds(
  db: BetterSqlite3.Database,
  o: { singles?: Credit; alsoCredited?: Credit; overall?: Credit; pair?: [Credit, Credit]; status?: 'completed' | 'draft' },
): void {
  const year = nextYear++;
  const eventId = insertEvent(db, {
    title: `${year} World Footbag Championships`, status: o.status ?? 'completed',
    start_date: `${year}-08-01`, end_date: `${year}-08-05`,
  });
  const credit = (entry: string, c: Credit, order: number): void => {
    insertResultParticipant(db, entry, c.name, {
      participant_order: order, member_id: c.member ?? null, historical_person_id: c.person ?? null,
    });
  };
  if (o.singles) {
    const d = insertDiscipline(db, eventId, { name: 'Open Singles Routines', team_type: 'singles' });
    const entry = insertResultEntry(db, eventId, null, d, { placement: 1 });
    credit(entry, o.singles, 1);
    if (o.alsoCredited) credit(entry, o.alsoCredited, 2);
  }
  if (o.overall) {
    const d = insertDiscipline(db, eventId, { name: 'Overall Freestyle', team_type: 'singles', is_aggregate_standing: 1 });
    credit(insertResultEntry(db, eventId, null, d, { placement: 1 }), o.overall, 1);
  }
  if (o.pair) {
    const d = insertDiscipline(db, eventId, { name: 'Open Doubles Routines', team_type: 'doubles' });
    const entry = insertResultEntry(db, eventId, null, d, { placement: 1 });
    credit(entry, o.pair[0], 1);
    credit(entry, o.pair[1], 2);
  }
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const member = (id: string, o: Parameters<typeof insertMember>[1] = {}): void => {
    insertMember(db, { id, slug: `${id}_page`, country: 'Atlantis', city: 'Hiddentown', ...o });
  };

  // A member with no historical record, credited under two spellings.
  member('nina');
  worlds(db, { singles: { name: 'Nina Older', member: 'nina' } });
  worlds(db, { singles: { name: 'Nina Newer', member: 'nina' } });

  // A linked member, credited by the record, by the account, and by both.
  insertHistoricalPerson(db, { person_id: 'hp-lena', person_name: 'Lena Linked', country: 'Finland' });
  member('lena', { historical_person_id: 'hp-lena' });
  worlds(db, { singles: { name: 'Lena Linked', person: 'hp-lena' } });
  worlds(db, { singles: { name: 'L. Linked', member: 'lena' } });
  worlds(db, { singles: { name: 'Lena Linked', member: 'lena', person: 'hp-lena' } });

  // Accounts the results page does not link, and one it does.
  member('dora', { deleted_at: '2025-01-01T00:00:00.000Z' });
  member('perla', {
    deleted_at: '2025-01-01T00:00:00.000Z', personal_data_purged_at: '2025-02-01T00:00:00.000Z',
  });
  member('olga', { onboarding: 'none' });
  member('dee', { is_deceased: 1 });
  worlds(db, { singles: { name: 'Dora Deleted', member: 'dora' } });
  worlds(db, { singles: { name: 'Perla Purged', member: 'perla' } });
  worlds(db, { singles: { name: 'Olga Onboarding', member: 'olga' } });
  worlds(db, { singles: { name: 'Dee Deceased', member: 'dee' } });

  // Credited to nobody identifiable, and a result on an event nobody can open.
  worlds(db, { singles: { name: 'Uma Unidentified' } });
  worlds(db, { singles: { name: 'Hidden Draft', member: 'nina' }, status: 'draft' });

  // Pairs: account-only players, one pair credited both ways, one deleted partner.
  member('omar');
  for (let i = 0; i < 2; i++) {
    worlds(db, { pair: [{ name: 'Nina Newer', member: 'nina' }, { name: 'Omar New', member: 'omar' }] });
    worlds(db, { pair: [{ name: 'Omar New', member: 'omar' }, { name: 'Dora Deleted', member: 'dora' }] });
  }
  insertHistoricalPerson(db, { person_id: 'hp-hal', person_name: 'Hal Historic', country: 'Canada' });
  worlds(db, { pair: [{ name: 'Lena Linked', person: 'hp-lena' }, { name: 'Hal Historic', person: 'hp-hal' }] });
  worlds(db, { pair: [{ name: 'Hal Historic', person: 'hp-hal' }, { name: 'L. Linked', member: 'lena' }] });
  worlds(db, {
    pair: [{ name: 'L. Linked', member: 'lena' }, { name: 'Hal Historic', person: 'hp-hal' }], status: 'draft',
  });

  // A linked member credited only by the record, who also topped an overall standing.
  insertHistoricalPerson(db, { person_id: 'hp-rita', person_name: 'Rita Record', country: 'Japan' });
  member('rita', { historical_person_id: 'hp-rita' });
  worlds(db, { singles: { name: 'Rita Record', person: 'hp-rita' }, overall: { name: 'Rita Record', person: 'hp-rita' } });
  // One winner credited twice on one result, by the record and by the account.
  insertHistoricalPerson(db, { person_id: 'hp-tess', person_name: 'Tess Twice', country: 'Norway' });
  member('tess', { historical_person_id: 'hp-tess' });
  worlds(db, {
    singles: { name: 'Tess Twice', person: 'hp-tess' }, alsoCredited: { name: 'Tess Twice', member: 'tess' },
  });
  // A regular pair whose partner nobody knows, and one whose unlinked partner comes second.
  insertHistoricalPerson(db, { person_id: 'hp-unknown', person_name: 'Unknown', country: null });
  member('zed', { deleted_at: '2025-01-01T00:00:00.000Z' });
  for (let i = 0; i < 2; i++) {
    worlds(db, { pair: [{ name: 'Rita Record', person: 'hp-rita' }, { name: 'Unknown', person: 'hp-unknown' }] });
    worlds(db, { pair: [{ name: 'Omar New', member: 'omar' }, { name: 'Zed Deleted', member: 'zed' }] });
  }
  db.close();
  createApp = await importApp();
});
afterAll(() => cleanupTestDb(dbPath));

/** The cells of the one table row naming `name`, markup kept. */
function rowsNaming(html: string, name: string): string[][] {
  return [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
    .map((m) => [...m[1]!.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]!.trim()))
    .filter((cells) => cells.some((c) => c.includes(name)));
}
const titles = async (): Promise<string> => {
  const res = await page('/freestyle/competition');
  expect(res.status).toBe(200);
  return res.text;
};
const pairs = async (): Promise<string> => {
  const res = await page('/freestyle/partnerships');
  expect(res.status).toBe(200);
  return res.text;
};

describe('world titles', () => {
  // Defect caught: a champion with an account and no historical record is
  // missing from the list of champions.
  it('counts a player credited only through a member account, once, under the latest recorded name', async () => {
    const html = await titles();
    const rows = rowsNaming(html, '/members/nina_page');
    expect(rows).toHaveLength(1);
    expect(rows[0]![1]).toBe('<a href="/members/nina_page">Nina Newer</a>');
    expect(rows[0]!.at(-1)).toBe('2');
    expect(html).not.toContain('Nina Older');
  });

  // Defect caught: a member who linked their record is split into two champions,
  // each with part of the titles.
  it('counts a linked member once, whichever way each result names them', async () => {
    const html = await titles();
    const rows = rowsNaming(html, 'Linked');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.slice(1)).toEqual(['<a href="/members/lena_page">Lena Linked</a>', 'Finland', '3']);
  });

  // Defect caught: the ranking links to, or publishes the location of, an account
  // the event's results page shows as a bare name.
  it('shows an unlinked, deleted, erased or unfinished account as a bare name, and a deceased member linked', async () => {
    const html = await titles();
    for (const name of ['Dora Deleted', 'Perla Purged', 'Olga Onboarding']) {
      const rows = rowsNaming(html, name);
      expect(rows, name).toHaveLength(1);
      expect(rows[0]!.slice(1), name).toEqual([name, '-', '1']);
    }
    expect(rowsNaming(html, 'Dee Deceased')[0]!.slice(1))
      .toEqual(['<a href="/members/dee_page">Dee Deceased</a>', '-', '1']);
    for (const hidden of ['Atlantis', 'Hiddentown', 'dora_page', 'perla_page', 'olga_page', 'member:', '/history/nina']) {
      expect(html, hidden).not.toContain(hidden);
    }
  });

  // Defect caught: an overall standing adds a second title for one contest won, or
  // a linked champion named only by the record loses the link to their profile.
  it('leaves overall standings out, and links a member credited only by their record', async () => {
    const rows = rowsNaming(await titles(), 'Rita Record');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.slice(1)).toEqual(['<a href="/members/rita_page">Rita Record</a>', 'Japan', '1']);
  });

  // Defect caught: a visitor's champion list links profiles that send them to
  // sign in, instead of the public history page, or counts titles differently.
  it('gives a visitor the history page of a linked member and the bare name of one with no record', async () => {
    const html = (await visitorPage('/freestyle/competition')).text;
    expect(rowsNaming(html, 'Linked')[0]!.slice(1))
      .toEqual(['<a href="/history/hp-lena">Lena Linked</a>', 'Finland', '3']);
    expect(rowsNaming(html, 'Nina Newer')[0]!.slice(1)).toEqual(['Nina Newer', '-', '2']);
  });

  // Defect caught: one win counts as two titles because the result names the
  // winner twice.
  it('counts one title for a result that credits one player twice', async () => {
    const rows = rowsNaming(await titles(), 'Tess Twice');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.at(-1)).toBe('1');
  });

  // Defect caught: a title from an event the public cannot open is counted.
  it('counts only events whose results page is public', async () => {
    expect(await titles()).not.toContain('Hidden Draft');
  });
});

describe('the competition page', () => {
  // Defect caught: the note on what the world titles count sits after the link to
  // another page, so it reads as being about that page.
  it('puts the note on what is counted directly under the world titles table', async () => {
    const section = (await titles()).match(/<h2>Most World Titles<\/h2>[\s\S]*?<\/section>/)?.[0] ?? '';
    expect(section).toMatch(/<\/table>\s*<\/div>\s*<p class="source-note">[^<]+<\/p>\s*<\/section>/);
    expect((await titles()).match(/class="source-note"/g)).toHaveLength(1);
  });
});

describe('partnerships', () => {
  // Defect caught: a pair with an account-only player is missing, or a player
  // with no page is a link to nowhere.
  it('counts pairs whose players are credited through member accounts', async () => {
    const html = await pairs();
    const live = rowsNaming(html, 'nina_page');
    expect(live).toHaveLength(1);
    expect(live[0]![1]).toContain('<a href="/members/nina_page">Nina Newer</a>');
    expect(live[0]![1]).toContain('<a href="/members/omar_page">Omar New</a>');
    expect(live[0]!.slice(2, 5)).toEqual(['2', '2', '2']);

    const deleted = rowsNaming(html, 'Dora Deleted');
    expect(deleted).toHaveLength(1);
    expect(deleted[0]![1]!.split(' / ').sort()).toEqual(['<a href="/members/omar_page">Omar New</a>', 'Dora Deleted']);
    expect(html).not.toContain('href=""');
    expect(html).not.toContain('dora_page');
  });

  // Defect caught: an unlinked partner listed second is a link to nowhere.
  it('shows an unlinked second partner as a bare name', async () => {
    const rows = rowsNaming(await pairs(), 'Zed Deleted');
    expect(rows).toHaveLength(1);
    expect(rows[0]![1]!.split(' / ')).toEqual(['<a href="/members/omar_page">Omar New</a>', 'Zed Deleted']);
  });

  // Defect caught: the placeholder for a partner nobody knows is ranked as a player.
  it('leaves out pairs with an unknown partner', async () => {
    const html = await pairs();
    expect(rowsNaming(html, 'Hal Historic')).toHaveLength(1);
    expect(rowsNaming(html, 'Rita Record')).toHaveLength(0);
  });

  // Defect caught: a pair that competed twice falls under the two-appearance
  // floor because one result names a player by account and the other by record.
  it('joins results that name one player by record and by account, on public events only', async () => {
    const rows = rowsNaming(await pairs(), 'Hal Historic');
    expect(rows).toHaveLength(1);
    expect(rows[0]![1]!.split(' / ').sort()).toEqual([
      '<a href="/history/hp-hal">Hal Historic</a>', '<a href="/members/lena_page">Lena Linked</a>',
    ]);
    expect(rows[0]![2]).toBe('2');
  });
});
