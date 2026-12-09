/**
 * The production migration preflight the code deploy's host half runs before
 * it promotes anything: the database must be production's own, never a copy,
 * and a pre-live one-off migration needs production still before launch (the
 * production-live marker reads exactly "false" and neither cutover marker is
 * set). Driven through the real report library, the real cutover guard and the
 * real sqlite3 CLI, with the AWS CLI stood in for on PATH.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

const ROOT = process.cwd();
const REPORT_LIB = join(ROOT, 'scripts/lib/closing-report-remote.sh');
const GUARD = join(ROOT, 'scripts/internal/deploy-rebuild-cutover-guard.sh');
const PREFLIGHT_LIB = join(ROOT, 'scripts/lib/migration-preflight-remote.sh');
const HAS_SQLITE = requireToolInCI('sqlite3');
/** The checksum of the migration the preflight is asked about. */
const CHECKSUM = '4'.repeat(64);

let dir: string;
let dbPath: string;
let envPath: string;

beforeEach(() => {
  dir = createScratchDir('migration-preflight');
  dbPath = join(dir, 'footbag.db');
  envPath = join(dir, 'env');
  const db = new BetterSqlite3(dbPath);
  db.exec(`CREATE TABLE system_config (
    id TEXT PRIMARY KEY, config_key TEXT NOT NULL, value_json TEXT NOT NULL,
    effective_start_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00.000Z')`);
  db.close();
  writeFileSync(envPath, `FOOTBAG_ENV=production\nFOOTBAG_DB_PATH=${dbPath}\n`);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A row in this file's own system_config table. */
function addConfig(key: string, value: string): void {
  const db = new BetterSqlite3(dbPath);
  db.prepare('INSERT INTO system_config (id, config_key, value_json) VALUES (?, ?, ?)').run(`cfg_${key}`, key, value);
  db.close();
}

/**
 * Runs the preflight as the host does: report library, then (for a one-off)
 * the cutover guard, then the preflight, with `aws` answering the marker read.
 */
function preflight(opts: {
  oneOff: boolean; live?: string; awsFails?: boolean; withGuard?: boolean;
  /** Staging's rehearsal record for the migration; null when there is none. */
  rehearsal?: string | null; skip?: string;
}) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const awsCalls = join(dir, 'aws.log');
  const rehearsal = opts.rehearsal === undefined ? `${CHECKSUM} 2026-12-01T09:00:00.000Z 2026-12-02T10:00:00Z` : opts.rehearsal;
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    `echo "$*" >> ${JSON.stringify(awsCalls)}`,
    opts.awsFails ? 'echo "An error occurred (AccessDenied)" >&2; exit 254' : '',
    'case "$*" in',
    rehearsal === null
      ? '  *"/footbag/staging/app/rehearsals/"*) echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter not found" >&2; exit 254 ;;'
      : `  *"/footbag/staging/app/rehearsals/"*) echo ${JSON.stringify(rehearsal)} ;;`,
    `  *) echo ${JSON.stringify(opts.live ?? 'false')} ;;`,
    'esac',
  ].join('\n'));
  chmodSync(join(bin, 'aws'), 0o755);
  const withGuard = opts.withGuard ?? opts.oneOff;
  const script = [
    `source ${JSON.stringify(REPORT_LIB)}`,
    `ENV_PATH=${JSON.stringify(envPath)}`,
    `MIGRATION_ONE_OFF=${opts.oneOff ? 1 : 0}`,
    `MIGRATION_NAME=0042_add_club_region.sql MIGRATION_CHECKSUM=${CHECKSUM}`,
    `SKIP_REHEARSAL_REASON=${JSON.stringify(opts.skip ?? '')}`,
    opts.oneOff ? 'CUTOVER_GUARD_SUBJECT=one-off' : '',
    withGuard ? `source ${JSON.stringify(GUARD)}` : '',
    `source ${JSON.stringify(PREFLIGHT_LIB)}`,
    `migration_preflight ${JSON.stringify(dbPath)} footbag-production-app us-east-1 || exit 1`,
    'echo PREFLIGHT_PASSED',
  ].join('\n');
  const res = spawnSync('bash', ['-c', script], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  let calls = '';
  try { calls = readFileSync(awsCalls, 'utf8'); } catch { calls = ''; }
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '', awsCalls: calls };
}

describe.skipIf(!HAS_SQLITE)('a migration onto production, before anything is promoted', () => {
  // Defect caught: the refusal blocks production's own database.
  it('lets a rehearsed committed migration onto production\'s own database without reading the live marker', () => {
    const r = preflight({ oneOff: false });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('PREFLIGHT_PASSED');
    expect(r.stdout).toMatch(/^---FOOTBAG-MIGRATION--- REHEARSED 2026-12-01T09:00:00\.000Z 2026-12-02T10:00:00Z$/m);
    expect(r.awsCalls).toContain('--name /footbag/staging/app/rehearsals/0042_add_club_region');
    expect(r.awsCalls).not.toContain('production_live');
  });

  // Defect caught: a migration reaches production's data without ever having
  // run on a copy of it, or after the file changed since its rehearsal, or
  // with the record unreadable and taken as rehearsed.
  it.each([
    ['was never rehearsed', null, /has no rehearsal: it was never applied on staging/],
    ['was rehearsed with other bytes', `${'5'.repeat(64)} 2026-12-01T09:00:00.000Z 2026-12-02T10:00:00Z`, /rehearsed on staging with other bytes/],
  ])('refuses a committed migration that %s', (_label, rehearsal, message) => {
    const r = preflight({ oneOff: false, rehearsal });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(r.stdout).not.toContain('PREFLIGHT_PASSED');
  });

  it('refuses when the rehearsal record cannot be read', () => {
    const r = preflight({ oneOff: false, awsFails: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read the rehearsal record of 0042_add_club_region\.sql: An error occurred \(AccessDenied\)/);
  });

  // Defect caught: an emergency migration with no rehearsal cannot be applied
  // at all, or is applied with nothing on record saying the rehearsal was skipped.
  it('lets an unrehearsed migration through only as declared, saying so', () => {
    const r = preflight({ oneOff: false, rehearsal: null, skip: 'payments outage fix, approved by the board' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^---FOOTBAG-MIGRATION--- REHEARSAL-SKIPPED payments outage fix, approved by the board$/m);
    expect(r.awsCalls).toBe('');
  });

  // Defect caught: a copy on the production host is migrated as though it were production.
  it('refuses a copy of production', () => {
    addConfig('production_copy', '"2026-01-01"');
    const r = preflight({ oneOff: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is a copy of production/);
  });

  // Defect caught: an unreadable copy marker is read as "not a copy".
  it('refuses a database whose copy marker cannot be read', () => {
    const db = new BetterSqlite3(dbPath);
    db.exec('DROP TABLE system_config');
    db.close();
    const r = preflight({ oneOff: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read whether .* is a copy of production/);
  });
});

describe.skipIf(!HAS_SQLITE)('a pre-live one-off migration onto production', () => {
  // Defect caught: the one-off mode refuses even before launch, so the
  // migrating deploy is never proved on production's own database.
  it('goes on while the live marker reads false and no cutover is recorded', () => {
    const r = preflight({ oneOff: true, live: 'false' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('PREFLIGHT_PASSED');
    expect(r.awsCalls).toContain('/footbag/production/app/production_live');
  });

  // Defect caught: a one-off migrates live production outside the committed chain.
  it.each(['true', 'False', ''])('refuses when the live marker reads %j', (live) => {
    const r = preflight({ oneOff: true, live });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not \'false\'');
    expect(r.stdout).not.toContain('PREFLIGHT_PASSED');
  });

  // Defect caught: a failed marker read is taken as pre-launch.
  it('refuses when the live marker cannot be read', () => {
    const r = preflight({ oneOff: true, awsFails: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not read the production-live marker');
    expect(r.stderr).toContain('AccessDenied');
  });

  // Defect caught: a host whose env file records the cutover still takes a one-off.
  it('refuses when the env file records the cutover', () => {
    writeFileSync(envPath, `${readFileSync(envPath, 'utf8')}FOOTBAG_CUTOVER_COMPLETE=1\n`);
    addConfig('post_cutover', '1');
    const r = preflight({ oneOff: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('refusing the pre-live one-off migration: this host is post-cutover');
    expect(r.stderr).toContain('database/migrations/NNNN_name.sql');
    expect(r.awsCalls).toBe('');
  });

  // Defect caught: a database marker set without the env line lets a one-off through.
  it('refuses when only the database records the cutover', () => {
    addConfig('post_cutover', '1');
    const r = preflight({ oneOff: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('refusing the pre-live one-off migration: the two cutover markers disagree');
  });

  // Defect caught: an unreadable database cutover marker, which the rebuild's
  // guard lets the env line decide alone, lets a one-off through.
  it('refuses when the database cutover marker cannot be read', () => {
    const db = new BetterSqlite3(dbPath);
    db.exec("ALTER TABLE system_config RENAME COLUMN value_json TO renamed_value; INSERT INTO system_config (id, config_key, renamed_value) VALUES ('x', 'unrelated', '0')");
    db.close();
    const r = preflight({ oneOff: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cutover marker reads 'unknown', not absent/);
  });

  // Defect caught: the cutover guard dropped from the stream, and the one-off
  // goes ahead with no cutover check at all.
  it('refuses when the cutover guard did not run in this shell', () => {
    const r = preflight({ oneOff: true, withGuard: false });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the cutover guard did not run');
  });
});

describe('the remote half acts on the preflight', () => {
  const REMOTE = readFileSync(join(ROOT, 'scripts/internal/deploy-code-remote.sh'), 'utf8');
  const start = REMOTE.indexOf('if [[ -n "${MIGRATION_SQL:-}" && "$_pf_env" == "production" ]]; then');
  const end = REMOTE.indexOf('unset _pf_env _pf_profile _pf_region', start);

  /** Runs the remote half's preflight stretch with a stand-in preflight answering `verdict`. */
  function stretch(env: string, sql: string, verdict: number) {
    expect(start, 'the preflight stretch').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const calls = join(dir, 'preflight.log');
    const script = [
      'set -euo pipefail',
      `_pf_env=${env}; _pf_profile=p; _pf_region=r`,
      `read_env() { echo ${JSON.stringify(dir)}; }`,
      `migration_preflight() { echo "$1" >> ${JSON.stringify(calls)}; return ${verdict}; }`,
      REMOTE.slice(start, end),
      'echo REACHED_PROMOTION',
    ].join('\n');
    const res = spawnSync('bash', ['-c', script], {
      env: { ...process.env, MIGRATION_SQL: sql }, encoding: 'utf8', ...SPAWN_GUARD,
    });
    let called = '';
    try { called = readFileSync(calls, 'utf8'); } catch { called = ''; }
    return { status: res.status ?? -1, stdout: res.stdout ?? '', called };
  }

  // Defect caught: a refused preflight is reported and the deploy promotes anyway.
  it('stops before promotion when the preflight refuses on production', () => {
    const r = stretch('production', 'ALTER TABLE t ADD COLUMN c TEXT;', 1);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('REACHED_PROMOTION');
    expect(r.called).toBe(`${join(dir, 'footbag.db')}\n`);
  });

  // Defect caught: the preflight never runs on production.
  it('goes on to promotion when the preflight passes on production', () => {
    const r = stretch('production', 'ALTER TABLE t ADD COLUMN c TEXT;', 0);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REACHED_PROMOTION');
    expect(r.called).not.toBe('');
  });

  // Defect caught: staging, or an ordinary code deploy, is held to production's rules.
  it.each([['staging', 'ALTER TABLE t ADD COLUMN c TEXT;'], ['production', '']])(
    'does not run the preflight on %s with migration %j', (env, sql) => {
      const r = stretch(env, sql, 1);
      expect(r.status).toBe(0);
      expect(r.called).toBe('');
    },
  );
});

describe('the code deploy runs the preflight on production before it promotes anything', () => {
  // Defect caught: the preflight moved after the promotion, so a refused
  // migration leaves the new release running on an unmigrated database.
  it('calls the preflight ahead of the promotion and ships the library and the one-off guard', () => {
    const remote = readFileSync(join(ROOT, 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const call = remote.search(/^\s*migration_preflight "\$\{_mp_dir\}\/footbag\.db"/m);
    const promote = remote.indexOf('echo "== Promoting release');
    expect(call, 'the preflight call').toBeGreaterThan(-1);
    expect(call).toBeLessThan(promote);
    const sender = readFileSync(join(ROOT, 'scripts/deploy-code.sh'), 'utf8');
    expect(sender).toMatch(/cat "\$REMOTE_REPORT_LIB" "\$ONE_OFF_GUARD" [^\n]*"\$MIGRATION_PREFLIGHT_LIB" [^\n]*"\$REMOTE_HALF"$/m);
    expect(sender).toMatch(/^ {2}ONE_OFF_GUARD="\$CUTOVER_GUARD"$/m);
    // The host learns the migration is a one-off, and the guard words its refusal for one.
    expect(sender).toMatch(/^ {2}printf 'MIGRATION_ONE_OFF=%q\\n' +"\$MIGRATION_ONE_OFF"$/m);
    expect(sender).toMatch(/^ {2}printf 'CUTOVER_GUARD_SUBJECT=%q\\n' +"\$\( \[\[ "\$MIGRATION_ONE_OFF" == "1" \]\] && echo one-off \)"$/m);
  });
});
