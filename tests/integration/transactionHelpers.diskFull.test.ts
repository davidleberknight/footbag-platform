/**
 * When the disk is full SQLite rolls the whole transaction back by itself. The
 * transaction helpers must still report the full disk: an operator who is shown
 * a failed rollback instead goes looking for a bug in the code.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach } from 'vitest';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3974');
createTestDb(dbPath).close();

const { db, transaction, rehearse, savepoint, inTransaction } = await import('../../src/db/db');
db.exec('CREATE TABLE filler (body TEXT)');
const unlimitedPages = db.pragma('max_page_count', { simple: true }) as number;

const countRows = () => (db.prepare('SELECT COUNT(*) AS n FROM filler').get() as { n: number }).n;

function fillTheDisk(): void {
  const insert = db.prepare('INSERT INTO filler VALUES (?)');
  for (let i = 0; i < 500; i += 1) insert.run('x'.repeat(20_000));
}

function errorFrom(work: () => unknown): { code?: string } {
  try {
    work();
  } catch (error) {
    return error as { code?: string };
  }
  throw new Error('expected the full disk to stop the work');
}

beforeEach(() => {
  db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true })}`);
});

afterEach(() => {
  db.pragma(`max_page_count = ${unlimitedPages}`);
});

afterAll(() => cleanupTestDb(dbPath));

describe('a full disk during a transaction', () => {
  it('is what transaction() reports, and the next transaction still works', () => {
    expect(errorFrom(() => transaction(fillTheDisk)).code).toBe('SQLITE_FULL');
    expect(inTransaction()).toBe(false);
    expect(countRows()).toBe(0);

    db.pragma(`max_page_count = ${unlimitedPages}`);
    transaction(() => db.prepare('INSERT INTO filler VALUES (?)').run('after'));
    expect(countRows()).toBe(1);
    db.exec('DELETE FROM filler');
  });

  it('is what rehearse() reports', () => {
    expect(errorFrom(() => rehearse(fillTheDisk)).code).toBe('SQLITE_FULL');
    expect(inTransaction()).toBe(false);
    expect(countRows()).toBe(0);
  });

  it('is what savepoint() reports to the transaction around it', () => {
    expect(errorFrom(() => transaction(() => savepoint(fillTheDisk))).code).toBe('SQLITE_FULL');
    expect(inTransaction()).toBe(false);
    expect(countRows()).toBe(0);
  });
});

describe('an ordinary failure inside a savepoint', () => {
  it('undoes only the savepoint and keeps the rest of the transaction', () => {
    db.pragma(`max_page_count = ${unlimitedPages}`);
    const insert = db.prepare('INSERT INTO filler VALUES (?)');
    transaction(() => {
      insert.run('kept');
      const failure = errorFrom(() => savepoint(() => {
        insert.run('undone');
        throw new Error('this step failed');
      }));
      expect(failure).toMatchObject({ message: 'this step failed' });
    });
    expect(db.prepare('SELECT body FROM filler').all()).toEqual([{ body: 'kept' }]);
    db.exec('DELETE FROM filler');
  });
});
