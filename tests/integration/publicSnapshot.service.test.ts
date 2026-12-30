/**
 * The public snapshot holds the site's public content and nothing a member
 * would not expect a stranger to have, and refuses any source or result it
 * cannot vouch for.
 *
 * Each build goes through the entry point the host runs, on a miniature copy of
 * production in which every private value carries one mark, and is judged on the
 * file it leaves. The entry point holds one database for its process, so each
 * build loads it afresh on a new file.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, cleanupTestDb } from '../fixtures/testDb';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import {
  insertClub, insertEvent, insertHistoricalPerson, insertHistoricalPersonRedirect, insertMember, insertNewsItem,
} from '../fixtures/factories';
import { MEMBER_ID, PRIVATE_MARK, SYSTEM_ID, createSnapshotSource } from '../fixtures/publicSnapshotSource';

const { dbPath } = setTestEnv('7581');
const dir = createScratchDir('public-snapshot');
let cases = 0;

interface Build { code: number; file: string; out: string; err: string }

/** Build a snapshot from a source the case may add to before it is read. */
async function build(change: (db: BetterSqlite3.Database) => void = () => {}, o: { copyMarker?: boolean } = {}): Promise<Build> {
  cases += 1;
  const source = path.join(dir, `source-${cases}.db`);
  const file = path.join(dir, `built-${cases}.db`);
  const db = createSnapshotSource(source, o);
  change(db);
  db.close();
  return run(source, file);
}

async function run(source: string, file: string): Promise<Build> {
  process.env.FOOTBAG_DB_PATH = file;
  vi.resetModules();
  let out = '';
  let err = '';
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out += String(chunk); return true; }),
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { err += String(chunk); return true; }),
  ];
  try {
    const { runPublicSnapshot } = await import('../../src/runPublicSnapshot');
    return { code: runPublicSnapshot(['--source', source]), file, out, err };
  } finally {
    for (const spy of spies) spy.mockRestore();
    process.env.FOOTBAG_DB_PATH = dbPath;
  }
}

let built: Build;
let db: BetterSqlite3.Database;
const rows = (sql: string): unknown[] => db.prepare(sql).raw().all();
const ids = (table: string, key = 'id'): string[] =>
  (rows(`SELECT ${key} FROM ${table}`) as string[][]).map((r) => r[0]).sort();

beforeAll(async () => {
  built = await build();
  if (built.code !== 0) throw new Error(built.err);
  db = new BetterSqlite3(built.file, { readonly: true });
});

afterEach(() => vi.doUnmock('../../src/db/publicSnapshotRegister'));

afterAll(() => {
  db?.close();
  removeScratch(dir);
  cleanupTestDb(dbPath);
});

describe('the public snapshot: what it holds', () => {
  // Defect caught: a public page is empty on a developer's site because its
  // rows were left behind, or shows a draft, archived or withdrawn item.
  it('carries public content of every kind and leaves its private neighbours', () => {
    expect(ids('events')).toEqual(['event-public', 'event-refused']);
    expect(ids('clubs')).toEqual(['club-flagged', 'club-open']);
    expect(ids('news_items')).toEqual(['news-official']);
    expect(ids('media_items')).toEqual(['media-curated']);
    expect(ids('member_galleries')).toEqual(['gallery-curated']);
    expect(ids('gallery_external_links')).toEqual(['link-good']);
    expect(ids('freestyle_tricks', 'slug')).toEqual(['snapshot_whirl', 'whirl']);
    expect(ids('freestyle_records')).toEqual(['record-standing']);
    expect(ids('historical_persons', 'person_id')).toEqual(['person-claimed', 'person-winner']);
    expect(rows('SELECT player_1 FROM consecutive_kicks_records')).toEqual([['Kicking Player']]);
    expect(rows('SELECT term FROM freestyle_glossary_terms')).toEqual([['Dex']]);
    expect(rows('SELECT display_name, historical_person_id FROM event_result_entry_participants'))
      .toEqual([['Winning Player', 'person-winner']]);
    expect(ids('event_disciplines')).toHaveLength(2);
    expect((rows('SELECT COUNT(*) FROM email_templates') as number[][])[0][0]).toBeGreaterThan(50);
  });

  // Defect caught: a curated gallery opens empty, or shows what its exclude tag
  // was there to hide, because its tag rows did not come with it.
  it("keeps a gallery's tags, its exclude tags and the counts of the media present", () => {
    expect(rows('SELECT tag_id FROM member_gallery_tags')).toEqual([['tag-demo']]);
    expect(rows('SELECT tag_id FROM member_gallery_exclude_tags')).toEqual([['tag-skip']]);
    expect(ids('tags')).not.toContain('tag-member');
    // Two items carry the tag in the source; the member's own is not here.
    expect(rows(`SELECT usage_count, distinct_member_count FROM tag_stats WHERE tag_id = 'tag-demo'`)).toEqual([[1, 1]]);
  });

  // Defect caught: a member's name, address, draft, upload or reason survives
  // anywhere in the file, in a column or in a page the engine freed.
  it('holds no private value anywhere in the file, and one account, the system member', () => {
    expect(fs.readFileSync(built.file).includes(Buffer.from(PRIVATE_MARK))).toBe(false);
    expect(fs.readFileSync(built.file).includes(Buffer.from(MEMBER_ID))).toBe(false);
    expect(ids('members')).toEqual([SYSTEM_ID]);
    expect(rows('SELECT COUNT(*) FROM historical_persons WHERE country IS NOT NULL AND person_id = \'person-claimed\'')).toEqual([[0]]);
  });

  // Defect caught: every club's description is lost, or one naming people or
  // their contacts, which the site keeps from visitors, goes to every developer.
  it('keeps an ordinary club description and empties one that names people', () => {
    expect(rows('SELECT id, description FROM clubs ORDER BY id'))
      .toEqual([['club-flagged', ''], ['club-open', 'Kicking in the park since 1999.']]);
  });

  // Defect caught: a phone number typed as a club's kicking place, which the site
  // keeps from visitors, goes to every developer.
  it('keeps an ordinary kicking place and empties one holding a contact detail', async () => {
    const result = await build((s) => {
      const place = s.prepare('UPDATE clubs SET kick_place = ? WHERE id = ?');
      place.run('Memorial Park', 'club-open');
      place.run('Park, call Dave 555-123-4567', 'club-flagged');
    });
    expect(result.code, result.err).toBe(0);
    const file = new BetterSqlite3(result.file, { readonly: true });
    try {
      expect(file.prepare('SELECT id, kick_place FROM clubs ORDER BY id').raw().all())
        .toEqual([['club-flagged', null], ['club-open', 'Memorial Park']]);
    } finally { file.close(); }
  });

  // Defect caught: developers learn who is recorded as deceased, which no public
  // page says.
  it('says of no person that they are deceased', async () => {
    const result = await build((s) => {
      insertHistoricalPerson(s, { person_id: 'person-late', person_name: 'Late Player', hof_member: 1, is_deceased: 1 });
    });
    expect(result.code, result.err).toBe(0);
    const file = new BetterSqlite3(result.file, { readonly: true });
    try {
      expect(file.prepare(`SELECT is_deceased FROM historical_persons WHERE person_id = 'person-late'`).pluck().get()).toBe(0);
    } finally { file.close(); }
  });

  // Defect caught: an old link to a merged player goes dead on a developer's
  // site, or the build fails on one leading to a person the snapshot leaves out.
  it('keeps the old address of a merged player only where the kept player is present', async () => {
    const result = await build((s) => {
      insertHistoricalPerson(s, { person_id: 'person-unlisted', person_name: 'Unlisted Player' });
      insertHistoricalPersonRedirect(s, 'person-merged', 'person-winner');
      insertHistoricalPersonRedirect(s, 'person-merged-unlisted', 'person-unlisted');
    });
    expect(result.code, result.err).toBe(0);
    const file = new BetterSqlite3(result.file, { readonly: true });
    try {
      expect(file.prepare('SELECT retired_person_id, person_id FROM historical_person_redirects').raw().all())
        .toEqual([['person-merged', 'person-winner']]);
    } finally { file.close(); }
  });

  // Defect caught: an organizer's refused sanction request, or who approved
  // one, is published to every developer.
  it('shows an approved sanction and hides a refused one', () => {
    expect(rows('SELECT id, sanction_status, host_club_id FROM events ORDER BY id'))
      .toEqual([['event-public', 'approved', 'club-open'], ['event-refused', 'none', null]]);
  });

  // Defect caught: the snapshot is taken for a copy of production, so the local
  // reset refuses and local sign-in is limited; or production's stop on
  // payments follows the data onto a developer's site.
  it('carries its own marker, never the copy marker, and no production run state', () => {
    const keys = ids('system_config', 'config_key');
    expect(keys.filter((k) => k === 'public_snapshot')).toHaveLength(1);
    expect(keys).not.toContain('production_copy');
    expect(keys).not.toContain('payments_paused');
    expect(keys).toContain('login_rate_limit_max_attempts');
  });
});

describe('the public snapshot: what it refuses', () => {
  const refuses = async (b: Promise<Build>, reason: RegExp): Promise<void> => {
    const result = await b;
    expect(result.code).toBe(1);
    expect(result.err).toMatch(reason);
    expect(result.out).not.toContain('public-snapshot: ok');
    // A half-built file has passed no check, so it is never left behind.
    expect(fs.existsSync(result.file)).toBe(false);
  };

  // Defect caught: a column or table added to production since the register was
  // last read is dropped or copied without a word.
  it('refuses a column and a table the register does not name', async () => {
    await refuses(build((s) => s.exec('ALTER TABLE events ADD COLUMN organizer_note TEXT')), /column events\.organizer_note is not in the register/);
    await refuses(build((s) => s.exec('CREATE TABLE member_secrets (id TEXT)')), /table member_secrets is not in the register/);
  });

  // Defect caught: the build is pointed at an unstripped database, or at
  // staging's own after testers used it, and treats either as the clean copy.
  it('refuses a source that is not a stripped copy, or one personas were added to', async () => {
    await refuses(build(undefined, { copyMarker: false }), /carries no copy marker/);
    await refuses(build((s) => { insertMember(s, { id: 'member_persona_tester', slug: 'tester' }); }), /already holds test personas/);
  });

  // Defect caught: a mistake in the register lets a member's row through and
  // nothing downstream notices.
  it('refuses a result holding any member but the system member', async () => {
    const source = path.join(dir, 'planted.db');
    const s = createSnapshotSource(source);
    const keep = (s.prepare(`SELECT name FROM pragma_table_info('members')`).all() as Array<{ name: string }>).map((r) => r.name);
    s.close();
    vi.doMock('../../src/db/publicSnapshotRegister', async (original) => {
      const real = await original<typeof import('../../src/db/publicSnapshotRegister')>();
      return { ...real, PUBLIC_SNAPSHOT_REGISTER: { ...real.PUBLIC_SNAPSHOT_REGISTER, members: { rows: null, keep } } };
    });
    await refuses(run(source, path.join(dir, 'planted-built.db')), /1 member row\(s\) other than the system member/);
  });

  // Defect caught: a member id, a password hash or a payment identifier pasted
  // into public text (an event description, a news body) is published.
  it('refuses a member id, a credential or a payment identifier inside public text', async () => {
    const result = await build((s) => {
      insertEvent(s, { description: `Ask ${MEMBER_ID} about it` });
      insertNewsItem(s, { body: 'hash $argon2id$v=19$m=8 was logged' });
      insertClub(s, { description: 'Paid as cus_LIVECUSTOMER01 last year' });
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain('events.description holds a member id');
    expect(result.err).toContain('news_items.body holds a credential');
    expect(result.err).toContain('clubs.description holds a payment-provider identifier');
    // The refusal is printed on an operator's screen, so it names no value.
    expect(result.err).not.toContain(MEMBER_ID);
    expect(result.err).not.toContain('cus_LIVECUSTOMER01');
  });

  // Defect caught: news about a member's honor carries the member's id out in
  // the column naming what the item was created for, or an event's own news
  // loses that name and the snapshot's site posts it twice.
  it('names what an automatic item was created for when that is an event, and never when it is a member', async () => {
    const result = await build((s) => {
      insertNewsItem(s, { id: 'news-honor', news_type: 'member_honor', entity_type: 'member', entity_id: MEMBER_ID });
      insertNewsItem(s, { id: 'news-event', news_type: 'event_published', entity_type: 'event', entity_id: 'event-public' });
    });
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    const out = new BetterSqlite3(result.file, { readonly: true });
    expect(out.prepare("SELECT id, entity_id, source_entity_id FROM news_items WHERE id <> 'news-official' ORDER BY id").all()).toEqual([
      { id: 'news-event', entity_id: 'event-public', source_entity_id: 'event-public' },
      { id: 'news-honor', entity_id: null, source_entity_id: null },
    ]);
    out.close();
  });

  // Defect caught: a build aimed at a database already in use overwrites it, or
  // deletes it while cleaning up after the refusal.
  it('refuses a target that already holds a database and leaves it as it was', async () => {
    const source = path.join(dir, 'source-for-used-target.db');
    createSnapshotSource(source).close();
    const target = path.join(dir, 'in-use.db');
    createSnapshotSource(target).close();
    const result = await run(source, target);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/already holds a schema/);
    const kept = new BetterSqlite3(target, { readonly: true });
    expect(kept.prepare('SELECT COUNT(*) FROM members').pluck().get()).toBe(2);
    kept.close();
  });
});
