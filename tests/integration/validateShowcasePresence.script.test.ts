/**
 * scripts/validate-showcase-presence.sh: the gate on a database about to ship
 * that holds the permanent showcase records.
 *
 * The showcase event, its result and the Footbag Hacky historical person are
 * production data, and what makes them worth shipping is that they are joined:
 * a visitor goes from the event to its result to the person. So the gate passes
 * only when that whole chain is there, and a failure names the link that is not.
 *
 * It runs two ways, from the checkout and streamed to a host as one file with
 * nothing beside it, and answers the same in both.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { createTestDb } from '../fixtures/testDb';
import { insertHistoricalPerson } from '../fixtures/factories';
import { seedShowcaseRecords, type ShowcaseRecord } from '../fixtures/showcaseRecords';

const SCRIPT = join(process.cwd(), 'scripts/validate-showcase-presence.sh');

let scratch: string;
let seq = 0;

beforeAll(() => { scratch = createScratchDir('showcase-presence'); });
afterAll(() => removeScratch(scratch));

function build(seed: (db: BetterSqlite3.Database) => void): string {
  const file = join(scratch, `ship-${++seq}.db`);
  const db = createTestDb(file);
  seed(db);
  db.close();
  return file;
}

function gate(db: string, streamed = false) {
  const res = spawnSync('bash', streamed ? ['-c', 'bash <(base64 -d <<<"$BODY")'] : [SCRIPT], {
    encoding: 'utf8',
    cwd: scratch,
    env: { ...process.env, FOOTBAG_DB_PATH: db, BODY: readFileSync(SCRIPT).toString('base64') },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

const gateLines = (out: string) => out.split('\n').filter((l) => l.startsWith('GATE: '));

describe('the showcase presence gate', () => {
  // Defect caught: a correct database refused at the production ship, from the
  // checkout or on the host, so go-live stops on a gate that is wrong.
  it.each([['from the checkout', false], ['streamed to a host', true]])(
    'passes the records as the loader seeds them, %s', (_how, streamed) => {
      const r = gate(build((db) => seedShowcaseRecords(db)), streamed);
      expect(r.status, r.stderr).toBe(0);
      expect(gateLines(r.stdout)).toHaveLength(1);
      expect(r.stdout).toMatch(/^GATE: SHOWCASE-PRESENCE PASS: /m);
    },
  );

  // Defect caught: a load that dropped one link of the chain ships, so the
  // showcase event has no result, or its result leads to nobody; or the gate
  // refuses without saying which record to look for.
  it.each<[ShowcaseRecord, RegExp]>([
    ['tag', /#event_2025_beaver_open tags: 0\b/],
    ['event', /events under that tag: 0\b/],
    ['result', /results on that event: 0\b/],
    ['participant', /results linked to Footbag Hacky: 0\b/],
    ['person', /Footbag Hacky rows: 0\b/],
  ])('fails when the %s is missing, naming it', (record, named) => {
    const r = gate(build((db) => seedShowcaseRecords(db, record)));
    expect(r.status).toBe(1);
    expect(gateLines(r.stdout)).toHaveLength(1);
    expect(r.stdout).toMatch(/^GATE: SHOWCASE-PRESENCE FAIL: /m);
    expect(r.stdout).toMatch(named);
  });

  // Defect caught: every record is there but the result leads to somebody else,
  // which counting the records one by one reads as complete.
  it('fails when the result is linked to another person', () => {
    const r = gate(build((db) => {
      seedShowcaseRecords(db);
      const other = insertHistoricalPerson(db, { person_name: 'Somebody Else' });
      db.prepare('UPDATE event_result_entry_participants SET historical_person_id = ?').run(other);
    }));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(
      /^GATE: SHOWCASE-PRESENCE FAIL: .*Footbag Hacky rows: 1; .*results on that event: 1; results linked to Footbag Hacky: 0\b/m,
    );
  });

  // Defect caught: on the host, where only stdout comes back, the operator is
  // told the gate failed and not which record is missing.
  it('names the missing link on stdout when streamed to a host', () => {
    const r = gate(build((db) => seedShowcaseRecords(db, 'result')), true);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^GATE: SHOWCASE-PRESENCE FAIL: .*results on that event: 0\b/m);
  });

  // Defect caught: a file the gate cannot read is reported as records missing,
  // sending the operator to rebuild data that may be fine, or ends with no
  // verdict at all.
  it('reports a database it cannot read as unread, never as records missing', () => {
    const file = join(scratch, 'not-a-database.db');
    writeFileSync(file, 'this is not a database, only a file of the right name\n'.repeat(40));
    const r = gate(file);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^GATE: SHOWCASE-PRESENCE FAIL: .*could not be read/m);
    expect(r.stdout).not.toMatch(/records missing/);
  });

  it('refuses a path with no database behind it', () => {
    // Defect caught: a mistyped path passing because nothing was there to fail.
    const r = gate(join(scratch, 'absent.db'));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^GATE: SHOWCASE-PRESENCE FAIL: DB not found/m);
  });
});
