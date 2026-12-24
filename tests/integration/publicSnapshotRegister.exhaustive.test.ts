/**
 * The public snapshot's register decides every table and column of the schema,
 * and decides them safely.
 *
 * The public snapshot is the database a developer runs the site on, holding
 * public content and no member's data. It is an allowlist, so a table, column
 * or setting it does not name is a decision nobody made. The schema is read
 * from a database built from `database/schema.sql`, so a new one fails here
 * until someone decides whether a visitor can read it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  LEFT_OUT_CONFIG_KEYS,
  PUBLIC_SNAPSHOT_REGISTER,
  SNAPSHOT_CONFIG_KEYS,
  isInSnapshot,
} from '../../src/db/publicSnapshotRegister';

const { dbPath } = setTestEnv('7580');

let columns: Array<{ table: string; column: string; notNull: number; references: string | null }> = [];
let tables: string[] = [];
let configKeys: string[] = [];

beforeAll(() => {
  const db = createTestDb(dbPath);
  tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .all() as Array<{ name: string }>).map((r) => r.name);
  columns = db.prepare(`
    SELECT m.name AS "table", p.name AS "column", p."notnull" AS "notNull", f."table" AS "references"
      FROM sqlite_master m JOIN pragma_table_info(m.name) p
      LEFT JOIN pragma_foreign_key_list(m.name) f ON f."from" = p.name
     WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'
  `).all() as typeof columns;
  configKeys = (db.prepare('SELECT DISTINCT config_key FROM system_config').all() as Array<{ config_key: string }>)
    .map((r) => r.config_key);
  db.close();
});

afterAll(() => cleanupTestDb(dbPath));

function actionOf(table: string, column: string): string[] {
  const entry = PUBLIC_SNAPSHOT_REGISTER[table];
  if (!entry || !isInSnapshot(entry)) return [];
  return [
    ...entry.keep.filter((c) => c === column).map(() => 'keep'),
    ...(entry.clear ?? []).filter((c) => c === column).map(() => 'clear'),
    ...(column in (entry.rewrite ?? {}) ? ['rewrite'] : []),
  ];
}
const inSnapshot = (table: string): boolean => {
  const entry = PUBLIC_SNAPSHOT_REGISTER[table];
  return entry !== undefined && isInSnapshot(entry);
};

describe('public snapshot register: every table, column and setting decided', () => {
  // Defect caught: a table added to the schema stops every snapshot build on
  // the day a developer needs one, because nobody decided it when it was added.
  it('names every schema table, and no table the schema lacks', () => {
    expect(tables.length).toBeGreaterThan(50);
    expect(Object.keys(PUBLIC_SNAPSHOT_REGISTER).sort()).toEqual([...tables].sort());
  });

  // Defect caught: a private column added to a public table (a member's note on
  // an event, say) reaches developers' computers with nobody having looked.
  it('names every column of every table in the snapshot exactly once, and no column the schema lacks', () => {
    const undecided = columns
      .filter((c) => inSnapshot(c.table))
      .filter((c) => actionOf(c.table, c.column).length !== 1)
      .map((c) => `${c.table}.${c.column}: ${actionOf(c.table, c.column).join('+') || 'no decision'}`);
    expect(undecided).toEqual([]);
    const known = new Set(columns.map((c) => `${c.table}.${c.column}`));
    const stale = Object.entries(PUBLIC_SNAPSHOT_REGISTER).flatMap(([table, entry]) => (isInSnapshot(entry)
      ? [...entry.keep, ...(entry.clear ?? []), ...Object.keys(entry.rewrite ?? {})].map((c) => `${table}.${c}`)
      : [])).filter((ref) => !known.has(ref));
    expect(stale).toEqual([]);
  });

  // Defect caught: a new setting is silently missing from every local site, or
  // one that records how production is run is copied to all of them.
  it('names every setting the schema seeds, in one list only', () => {
    expect(configKeys.length).toBeGreaterThan(50);
    const leftOut = Object.keys(LEFT_OUT_CONFIG_KEYS);
    expect(configKeys.filter((k) => !SNAPSHOT_CONFIG_KEYS.includes(k) && !leftOut.includes(k))).toEqual([]);
    expect(SNAPSHOT_CONFIG_KEYS.filter((k) => leftOut.includes(k))).toEqual([]);
  });
});

describe('public snapshot register: safe against the schema it describes', () => {
  // Defect caught: a column naming a member is copied as it stands, so the
  // snapshot says which member wrote, uploaded, approved or registered.
  it('keeps a reference to a member only where the row filter leaves the system member', () => {
    const kept = columns
      .filter((c) => c.references === 'members' && actionOf(c.table, c.column).includes('keep'))
      .map((c) => `${c.table}.${c.column}`);
    expect(kept.sort()).toEqual(['media_items.uploader_member_id', 'member_galleries.owner_member_id']);
    // The author columns carry a member's id with no foreign key to show it.
    const authors = columns
      .filter((c) => /^(created|updated|applied|deleted|loaded)_by$/.test(c.column))
      .filter((c) => actionOf(c.table, c.column).includes('keep'))
      .map((c) => `${c.table}.${c.column}`);
    expect(authors).toEqual([]);
  });

  // Defect caught: a password hash, token, address or provider id column is
  // moved to the kept list and leaves the host in every snapshot.
  it('keeps no column named for a credential, a contact or a payment', () => {
    const shaped = /password_hash$|password_changed|token|^stripe_|email(?!_template)|phone(?!_visible)|whatsapp(?!_visible)|street|postal|birth_date|legacy_(member|user)_id/;
    const matched = columns.filter((c) => inSnapshot(c.table) && shaped.test(c.column));
    expect(matched.length).toBeGreaterThan(8);
    expect(matched.filter((c) => actionOf(c.table, c.column).includes('keep')).map((c) => `${c.table}.${c.column}`)).toEqual([]);
  });

  // Defect caught: a cleared column refuses NULL, or a kept reference points
  // into a table left behind, so the build fails on the day it is needed.
  it('clears only columns that accept NULL, and keeps no reference into a table left out', () => {
    const refusesNull = columns
      .filter((c) => c.notNull === 1 && actionOf(c.table, c.column).includes('clear'))
      .map((c) => `${c.table}.${c.column}`);
    expect(refusesNull).toEqual([]);
    const dangling = columns
      .filter((c) => c.references !== null && !inSnapshot(c.references) && inSnapshot(c.table))
      .filter((c) => !actionOf(c.table, c.column).includes('clear'))
      .map((c) => `${c.table}.${c.column} -> ${c.references}`);
    expect(dangling).toEqual([]);
  });
});
