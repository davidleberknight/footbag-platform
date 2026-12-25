/**
 * One person has one name and one country. An administrator's correction on the
 * member, or on a competition record nobody holds, reaches the record, the
 * results and the consecutive-kicks records that carried the old name, and the
 * hashtag and claim matching that read it, and nobody else's.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, theForm } from '../fixtures/formBrowser';
import {
  insertMember, insertHistoricalPerson, insertEvent, insertDiscipline, insertResultEntry,
  insertResultParticipant, insertConsecutiveKicksRecord, insertFreeformTag, insertMediaItem, attachMediaTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7615');

let db: BetterSqlite3.Database;
let admin: Browser;
let adminId: string;
let resultEntry: () => string;

beforeAll(async () => {
  db = createTestDb(dbPath);
  adminId = insertMember(db, { slug: 'nm_admin', login_email: 'nm-admin@example.com', is_admin: 1 });
  const eventId = insertEvent(db, { title: 'Old Open', start_date: '1999-07-01', end_date: '1999-07-02', status: 'completed' });
  const discipline = insertDiscipline(db, eventId, { name: 'Open Doubles', team_type: 'doubles' });
  let placement = 0;
  resultEntry = () => insertResultEntry(db, eventId, null, discipline, { placement: ++placement });
  admin = new Browser((await importApp())()).signedInAs({ id: adminId }, 'admin');
});
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const memberPage = (id: string) => `/admin/members/${id}`;
const recordForm = (id: string) => `/admin/historical-records/${id}/correction`;
const person = (id: string) => db.prepare(
  'SELECT person_name, country FROM historical_persons WHERE person_id = ?',
).get(id) as { person_name: string; country: string | null };
const shownName = (id: string) => (db.prepare(
  'SELECT display_name AS n FROM event_result_entry_participants WHERE id = ?',
).get(id) as { n: string }).n;
const kicks = (id: string) => db.prepare(
  'SELECT player_1, player_2 FROM consecutive_kicks_records WHERE id = ?',
).get(id);
const variants = (name: string) => db.prepare(
  'SELECT canonical_normalized, variant_normalized, source FROM name_variants WHERE canonical_normalized = ? OR variant_normalized = ?',
).all(name, name);
const audits = (entityId: string, action: string) => (db.prepare(
  'SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
).all(entityId, action) as Array<{ metadata_json: string }>).map((r) => JSON.parse(r.metadata_json));

async function correct(page: string, action: string, values: Record<string, string>) {
  const preview = await admin.submit(theForm(await admin.visit(page), action), { ...values, reason: 'Misspelled for years.' });
  return { preview, confirm: () => admin.submit(theForm(preview, `${action}/confirm`)) };
}

describe('a name corrected on the member', () => {
  // Defect caught: one person keeps two names across their profile, their old
  // record, their results and the kicks list; or somebody else's result, or a
  // spelling that was really published, is rewritten; or the private legal name
  // reaches a public page.
  it('changes the member, the record they hold and what carried the old name, and nothing else', async () => {
    const held = insertHistoricalPerson(db, { person_name: 'Jon Smyth' });
    const partner = insertHistoricalPerson(db, { person_name: 'Pat Partner' });
    const id = insertMember(db, {
      slug: 'jsmyth', login_email: 'jon@example.com', real_name: 'Jonathan Smyth', display_name: 'Jon Smyth',
      historical_person_id: held,
    });
    const doubles = resultEntry();
    const theirs = insertResultParticipant(db, doubles, 'Jon Smyth', { historical_person_id: held, member_id: id });
    const partners = insertResultParticipant(db, doubles, 'Pat Partner', { participant_order: 2, historical_person_id: partner });
    const otherSpelling = insertResultParticipant(db, resultEntry(), 'J. Smyth', { historical_person_id: held });
    const uncredited = insertResultParticipant(db, resultEntry(), 'Jon Smyth');
    const doublesKicks = insertConsecutiveKicksRecord(db, { player_1: 'Pat Partner', player_2: 'Jon Smyth' });
    const tag = insertFreeformTag(db, { tag_normalized: '#player_jon_smyth' });
    const media = insertMediaItem(db, { uploader_member_id: adminId });
    attachMediaTag(db, media, tag);

    const { preview, confirm } = await correct(memberPage(id), `${memberPage(id)}/name`, {
      given_names: 'Jonathan', family_name: 'Smith', display_name: 'Jon Smith',
    });
    expect(preview.status).toBe(200);
    expect(preview.html).toContain('#player_jon_smith');
    expect(person(held).person_name).toBe('Jon Smyth');
    expect((await confirm()).status).toBe(200);

    expect(db.prepare('SELECT display_name, real_name FROM members WHERE id = ?').get(id))
      .toEqual({ display_name: 'Jon Smith', real_name: 'Jonathan Smith' });
    expect(person(held).person_name).toBe('Jon Smith');
    expect([theirs, partners, otherSpelling, uncredited].map(shownName))
      .toEqual(['Jon Smith', 'Pat Partner', 'J. Smyth', 'Jon Smyth']);
    expect(kicks(doublesKicks)).toEqual({ player_1: 'Pat Partner', player_2: 'Jon Smith' });
    expect(db.prepare('SELECT tag_display FROM media_tags WHERE media_id = ?').get(media))
      .toEqual({ tag_display: '#player_jon_smith' });
    expect(variants('jon smyth')).toEqual([
      { canonical_normalized: 'jon smith', variant_normalized: 'jon smyth', source: 'admin_added' },
    ]);
    const history = await admin.visit(`/history/${held}`);
    expect(history.html).not.toContain('Jonathan');

    const [audit] = audits(id, 'member.name_corrected');
    expect(audit).toMatchObject({
      before: { display_name: 'Jon Smyth', record_name: 'Jon Smyth' },
      after:  { display_name: 'Jon Smith', record_name: 'Jon Smith' },
      historical_person_id: held, results_renamed: 1, kicks_records_renamed: 1,
    });
  });

  // Defect caught: a record that already disagrees with its member can never be
  // made to match, because the member's own names are right.
  it('brings a record that differs into line when no name on the account changes, once', async () => {
    const held = insertHistoricalPerson(db, { person_name: 'Bobby Tables' });
    const id = insertMember(db, {
      slug: 'robert_tables', login_email: 'tables@example.com', real_name: 'Robert Tables', display_name: 'Robert Tables',
      historical_person_id: held,
    });
    const version = () => db.prepare('SELECT version, display_name FROM members WHERE id = ?').get(id);
    const before = version();
    const { confirm } = await correct(memberPage(id), `${memberPage(id)}/name`, {
      given_names: 'Robert', family_name: 'Tables', display_name: 'Robert Tables',
    });
    await confirm();
    expect(person(held).person_name).toBe('Robert Tables');
    expect(version()).toEqual(before);
    await confirm();
    expect(audits(id, 'member.name_corrected')).toHaveLength(1);
  });

  // Defect caught: a member with no old record is renamed and the results
  // crediting them keep the old name, or a namesake's result is renamed too.
  it('reaches the results crediting a member who holds no record, and no namesake\'s', async () => {
    const id = insertMember(db, {
      slug: 'nora_oldname', login_email: 'nora@example.com', real_name: 'Nora Oldname', display_name: 'Nora Oldname',
    });
    const theirs = insertResultParticipant(db, resultEntry(), 'Nora Oldname', { member_id: id });
    const namesakes = insertResultParticipant(db, resultEntry(), 'Nora Oldname');
    const { confirm } = await correct(memberPage(id), `${memberPage(id)}/name`, {
      given_names: 'Nora', family_name: 'Newname', display_name: 'Nora Newname',
    });
    expect((await confirm()).status).toBe(200);
    expect([theirs, namesakes].map(shownName)).toEqual(['Nora Newname', 'Nora Oldname']);
  });
});

describe('a name two people share', () => {
  // Defect caught: correcting one of two people with the same name renames the
  // other's world record or takes their hashtag.
  it('corrects the results credited to the one and leaves what cannot tell them apart', async () => {
    const one = insertHistoricalPerson(db, { person_name: 'Sam Same' });
    const other = insertHistoricalPerson(db, { person_name: 'Sam Same' });
    const mine = insertResultParticipant(db, resultEntry(), 'Sam Same', { historical_person_id: one });
    const theirs = insertResultParticipant(db, resultEntry(), 'Sam Same', { historical_person_id: other });
    const record = insertConsecutiveKicksRecord(db, { player_1: 'Sam Same', player_2: null });
    insertFreeformTag(db, { tag_normalized: '#player_sam_same' });

    const { confirm } = await correct(recordForm(one), recordForm(one), { name: 'Sam Samson' });
    expect((await confirm()).status).toBe(200);
    expect(person(one).person_name).toBe('Sam Samson');
    expect(person(other).person_name).toBe('Sam Same');
    expect([mine, theirs].map(shownName)).toEqual(['Sam Samson', 'Sam Same']);
    expect(kicks(record)).toEqual({ player_1: 'Sam Same', player_2: null });
    expect(db.prepare("SELECT 1 FROM tags WHERE tag_normalized = '#player_sam_same'").get()).toBeTruthy();
  });

  // Defect caught: a member's player hashtag is their profile address, which a
  // name correction leaves alone, yet correcting the name moves the hashtag, so
  // every photo tagged with it stops crediting them; or correcting a namesake's
  // old record takes the hashtag from the member whose address it is.
  it('leaves a hashtag a member\'s own profile address spells, whoever\'s name is corrected', async () => {
    const tagsOf = (name: string) => (db.prepare(
      'SELECT tag_normalized AS t FROM tags WHERE tag_normalized LIKE ? ORDER BY tag_normalized',
    ).all(`#player_${name}%`) as Array<{ t: string }>).map((r) => r.t);

    const held = insertHistoricalPerson(db, { person_name: 'Holly Holdr' });
    const holder = insertMember(db, {
      slug: 'holly_holdr', login_email: 'holly@example.com', real_name: 'Holly Holdr', display_name: 'Holly Holdr',
      historical_person_id: held,
    });
    insertFreeformTag(db, { tag_normalized: '#player_holly_holdr' });
    const own = await correct(memberPage(holder), `${memberPage(holder)}/name`, {
      given_names: 'Holly', family_name: 'Holder', display_name: 'Holly Holder',
    });
    expect((await own.confirm()).status).toBe(200);
    expect(person(held).person_name).toBe('Holly Holder');
    expect(tagsOf('holly')).toEqual(['#player_holly_holdr']);

    insertMember(db, { slug: 'ann_lee', login_email: 'ann@example.com', real_name: 'Ann Lee', display_name: 'Ann Lee' });
    const namesake = insertHistoricalPerson(db, { person_name: 'Ann Lee' });
    insertFreeformTag(db, { tag_normalized: '#player_ann_lee' });
    const other = await correct(recordForm(namesake), recordForm(namesake), { name: 'Anne Lee' });
    expect((await other.confirm()).status).toBe(200);
    expect(person(namesake).person_name).toBe('Anne Lee');
    expect(tagsOf('ann')).toEqual(['#player_ann_lee']);
  });
});

// Defect caught: a member's profile and their competition record show two
// countries, or a member's own edit rewrites the published record.
it('carries a country corrected on the member to the record they hold, and says so first', async () => {
  const held = insertHistoricalPerson(db, { person_name: 'Casey Country', country: 'Canada' });
  const id = insertMember(db, {
    slug: 'casey_country', login_email: 'casey@example.com', real_name: 'Casey Country', display_name: 'Casey Country',
    city: 'Helsinki', region: null, country: 'Norway', birth_date: '1980-04-05', gender: 'undisclosed', historical_person_id: held,
  });
  const { preview, confirm } = await correct(memberPage(id), `${memberPage(id)}/profile`, { country: 'Finland' });
  expect(preview.status, preview.html.match(/role="alert">[^<]*/g)?.join()).toBe(200);
  expect(person(held).country).toBe('Canada');
  await confirm();
  expect(person(held).country).toBe('Finland');
  expect(audits(id, 'member.profile_corrected')).toEqual([expect.objectContaining({
    before: { country: 'Norway', recordCountry: 'Canada' }, after: { country: 'Finland', recordCountry: 'Finland' },
    historical_person_id: held,
  })]);

  const member = new Browser((await importApp())()).signedInAs({ id });
  // The form names no action, so a browser posts it back to its own page.
  const own = theForm(await member.visit('/members/casey_country/edit'), '');
  await member.submit({ ...own, action: '/members/casey_country/edit' }, { country: 'Sweden' });
  expect(db.prepare('SELECT country FROM members WHERE id = ?').get(id)).toEqual({ country: 'Sweden' });
  expect(person(held).country).toBe('Finland');
});
