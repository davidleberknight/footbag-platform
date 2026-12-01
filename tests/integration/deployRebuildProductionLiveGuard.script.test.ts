/**
 * Contract tests for scripts/internal/deploy-rebuild-production-live-guard.sh:
 * the database-replacing deploy refuses a production target unless the SSM
 * production-live marker reads exactly "false", and independently refuses when
 * the on-host database already holds login-capable non-persona member accounts
 * over the pre-launch allowance. Both checks fail closed; non-production
 * targets are exempt.
 *
 * Hermetic: a fake `aws` executable on PATH serves the marker value from env
 * vars, and the database fixture is a minimal members table (the only table
 * the guard reads).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import BetterSqlite3 from 'better-sqlite3';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GUARD = path.join(
  REPO_ROOT,
  'scripts',
  'internal',
  'deploy-rebuild-production-live-guard.sh',
);
// Sent ahead of the guard on the deploy's stream; the guard reports through it.
const REMOTE_REPORT_LIB = path.join(REPO_ROOT, 'scripts', 'lib', 'closing-report-remote.sh');
/** bash arguments that run the guard as the stream does: report library first. */
const SHIPPED = ['-c', 'source "$1"; source "$2"', '_', REMOTE_REPORT_LIB, GUARD];

let dir: string;
let envPath: string;
let dbPath: string;
let fakeBin: string;

function writeFakeAws(): void {
  fakeBin = path.join(dir, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeAws = path.join(fakeBin, 'aws');
  fs.writeFileSync(
    fakeAws,
    '#!/usr/bin/env bash\n' +
      'if [[ "${FAKE_SSM_FAIL:-}" == "1" ]]; then echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: fixture-denied" >&2; exit 254; fi\n' +
      'printf \'%s\\n\' "${FAKE_SSM_VALUE:-false}"\n',
    { mode: 0o755 },
  );
}

function seedMembers(counts: {
  real?: number;
  personas?: number;
  passwordless?: number;
}): void {
  const db = new BetterSqlite3(dbPath);
  db.exec('CREATE TABLE members (id TEXT PRIMARY KEY, password_hash TEXT);');
  const insert = db.prepare('INSERT INTO members (id, password_hash) VALUES (?, ?)');
  for (let i = 0; i < (counts.real ?? 0); i++) {
    insert.run(`member_real_${i}`, `argon2-hash-${i}`);
  }
  for (let i = 0; i < (counts.personas ?? 0); i++) {
    insert.run(`member_persona_${i}`, `argon2-hash-p${i}`);
  }
  for (let i = 0; i < (counts.passwordless ?? 0); i++) {
    insert.run(`member_unclaimed_${i}`, null);
  }
  db.close();
}

function runGuard(overrides: Record<string, string> = {}): {
  status: number | null;
  stderr: string;
} {
  const res = spawnSync('bash', SHIPPED, {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      FOOTBAG_ENV: 'production',
      ENV_PATH: envPath,
      DB_PATH: dbPath,
      ...overrides,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stderr: res.stderr };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-prodlive-'));
  envPath = path.join(dir, 'env');
  dbPath = path.join(dir, 'footbag.db');
  fs.writeFileSync(envPath, 'AWS_PROFILE=fixture-profile\nAWS_REGION=us-east-1\n');
  writeFakeAws();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('production-live guard: marker check', () => {
  it('passes a pre-live production target (marker "false", no database yet)', () => {
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(0);
  });

  it('refuses a live-marked production target (marker "true")', () => {
    const res = runGuard({ FAKE_SSM_VALUE: 'true' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('production-live marker');
    expect(res.stderr).toContain('no bypass flag');
  });

  it('points at the marker read, never at moving the marker back or a terraform apply', () => {
    // The marker resource carries ignore_changes on its value, so an apply
    // cannot move it in either direction. And the refusal is the guard between
    // a live database and a destructive rebuild: printing the command that sets
    // production back to pre-live hands the operator the way past it, and the
    // next rebuild replaces the live database.
    const res = runGuard({ FAKE_SSM_VALUE: 'true' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('scripts/production-live-marker.sh --status');
    expect(res.stderr).not.toMatch(/--set pre-live/);
    expect(res.stderr).not.toMatch(/run terraform apply/);
  });

  it('refuses any marker value other than exactly "false"', () => {
    const res = runGuard({ FAKE_SSM_VALUE: 'False' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('production-live marker');
  });

  it('refuses when the marker cannot be read (fail closed)', () => {
    const res = runGuard({ FAKE_SSM_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('unreadable');
    // Defect caught: the refusal carrying no reason, so an operator whose host
    // profile cannot read Parameter Store is sent to move a marker that is fine.
    expect(res.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR refusing the database-replacing deploy: the production-live marker .*AccessDeniedException/m);
  });

  it('exempts non-production targets without reading the marker', () => {
    const res = runGuard({ FOOTBAG_ENV: 'staging', FAKE_SSM_VALUE: 'true' });
    expect(res.status).toBe(0);
  });
});

describe('production-live guard: real-member tripwire', () => {
  it('passes at exactly the pre-launch allowance of login-capable accounts', () => {
    seedMembers({ real: 3 });
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(0);
  });

  it('refuses one account over the allowance, whatever the marker reads', () => {
    seedMembers({ real: 4 });
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('login-capable non-persona member accounts');
  });

  it('counts neither persona accounts nor password-less rows toward the allowance', () => {
    seedMembers({ real: 3, personas: 10, passwordless: 10 });
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(0);
  });

  it('passes a database file that has no members table (fresh host artifact)', () => {
    const db = new BetterSqlite3(dbPath);
    db.exec('CREATE TABLE unrelated (id TEXT);');
    db.close();
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(0);
  });

  it('refuses a database file it cannot read (fail closed)', () => {
    seedMembers({ real: 0 });
    fs.chmodSync(dbPath, 0o000);
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    fs.chmodSync(dbPath, 0o600);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not be read');
  });

  // A readable file that is not a database is the harder case than a permission
  // denial: SQLite opens lazily, so a probe that selects a constant succeeds
  // against it without touching the header, and the corrupt file then answers
  // nothing to the table check and reads as a fresh host with no members. The
  // deploy this guard exists to refuse would proceed.
  it('refuses a readable file that is not a database (fail closed)', () => {
    fs.writeFileSync(dbPath, 'not a database, just bytes', 'utf-8');
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not be read');
  });

  // The narrowest and most dangerous case: the file opens, so the readability
  // probe passes, and only the table question fails. The production service is
  // still writing to this database when the guard runs, so losing that one
  // query to a lock is an ordinary event rather than a corrupt-host scenario.
  // An unanswered question must not read as "no members table".
  it('refuses when the members-table question itself fails on a readable database', () => {
    seedMembers({ real: 9 });
    // Answers the readability probe and fails only the table-existence query.
    fs.writeFileSync(
      path.join(fakeBin, 'sqlite3'),
      '#!/usr/bin/env bash\n' +
        'for a in "$@"; do\n' +
        '  case "$a" in *"name=\'members\'"*) exit 5 ;; esac\n' +
        'done\n' +
        '# Drop this stub directory, which runGuard prepends, so the rest of the\n' +
        '# run reaches the real binary wherever the machine keeps it.\n' +
        'PATH="${PATH#*:}"\n' +
        'exec sqlite3 "$@"\n',
      { mode: 0o755 },
    );
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('cannot rule out live member data');
  });

  it('resolves the tripwire database from the host env file when no explicit path is given', () => {
    // The remote half deploys against FOOTBAG_DB_PATH from the host env
    // file, so the tripwire must inspect the same file; a hardcoded-only
    // fallback would silently pass on a host with a non-standard path.
    seedMembers({ real: 4 });
    fs.appendFileSync(envPath, `FOOTBAG_DB_PATH=${dbPath}\n`);
    const res = spawnSync('bash', SHIPPED, {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        FOOTBAG_ENV: 'production',
        ENV_PATH: envPath,
        FAKE_SSM_VALUE: 'false',
        DB_PATH: '',
      },
      ...SPAWN_GUARD,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('login-capable non-persona member accounts');
  });

  it('also inspects the pre-migration database location (static)', () => {
    // A host whose env still carries the pre-migration path keeps its
    // database there until the remote half migrates it, after this guard;
    // reading as "fresh" there would silently skip the tripwire.
    const content = fs.readFileSync(GUARD, 'utf8');
    expect(content).toContain('PROD_LIVE_GUARD_DB_CANDIDATES+=("/srv/footbag/footbag.db")');
  });
});

describe('production-live guard: host-identity reconciliation', () => {
  it('refuses when the host env file records a different FOOTBAG_ENV than asserted', () => {
    // A misrouted SSH alias (staging alias pointing at the production box)
    // would otherwise skip every production-only check.
    fs.appendFileSync(envPath, 'FOOTBAG_ENV=production\n');
    const res = runGuard({ FOOTBAG_ENV: 'staging', FAKE_SSM_VALUE: 'true' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('misrouted SSH alias');
  });

  it('passes when the host record matches the asserted environment', () => {
    fs.appendFileSync(envPath, 'FOOTBAG_ENV=production\n');
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(0);
  });

  it('passes a host with no recorded environment (first deploy)', () => {
    const res = runGuard({ FAKE_SSM_VALUE: 'false' });
    expect(res.status).toBe(0);
  });
});
