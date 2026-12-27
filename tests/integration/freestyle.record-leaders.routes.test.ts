/**
 * GET /freestyle/records: the line naming who holds the most trick records.
 *
 * A person is counted once, whatever name each of their records was filed under;
 * a holder with no person record is counted by the name on the record.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleRecord, insertHistoricalPerson } from '../fixtures/factories';

const { dbPath } = setTestEnv('7733');

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  // Three records by one person, filed under three spellings of the name.
  insertHistoricalPerson(db, { person_id: 'person-many-names', person_name: 'Mel Manyname', source_scope: 'CANONICAL' });
  for (const [i, name] of ['Mel Manyname', 'M. Manyname', 'Melanie Manyname'].entries()) {
    insertFreestyleRecord(db, {
      person_id: 'person-many-names', display_name: name, trick_name: `Mel Trick ${i}`, value_numeric: 10 + i, confidence: 'probable',
    });
  }
  // Two records each for two holders known only by name, who stay two holders.
  for (const name of ['Nora Nameonly', 'Olga Nameonly']) {
    for (const n of [1, 2]) {
      insertFreestyleRecord(db, {
        person_id: null, display_name: name, trick_name: `${name} ${n}`, value_numeric: 20 + n, confidence: 'probable',
      });
    }
  }
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle/records: who holds the most trick records', () => {
  // Defect caught: a person whose records were filed under more than one spelling is
  // split into several holders, and someone with fewer records is named instead. The
  // two name-only holders must not be merged into one of four by the same grouping.
  it('counts one person\'s records together, and name-only holders by their names', async () => {
    const res = await request(createApp()).get('/freestyle/records');
    expect(res.status).toBe(200);
    const line = res.text.match(/<p>([^<]*(?:<a [^>]*>[^<]*<\/a>)?[^<]*the most trick records[^<]*)<\/p>/);
    expect(line, 'the leaders line').not.toBeNull();
    expect(line![1]).toContain('Mel Manyname');
    expect(line![1]).toMatch(/\b3\b/);
    expect(line![1]).not.toContain('Nameonly');
  });
});
