/**
 * scripts/ci/check_production_writes.sh -- the conventions gate that keeps a
 * script from changing production without a typed confirmation.
 *
 * A script that writes a stored parameter or a deployed host's database calls
 * confirm_from_tty, or the allowlist says who asks on its behalf. Without the
 * gate, a script added after launch could overwrite live configuration or
 * members' data on one mistyped command.
 *
 * Each case scans a scratch tree through the gate's own root seam.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const GATE = join(process.cwd(), 'scripts/ci/check_production_writes.sh');
const PUT = 'aws ssm put-parameter --name "$PARAM" --value "$VALUE" --overwrite';
const OPEN = 'sqlite3 "$DB_FILE" "DELETE FROM members;"';
const CONFIRM = 'confirm_from_tty "Type \'APPLY\' to continue: " "APPLY" || exit 1';

let root: string;

beforeEach(() => {
  root = createScratchDir('production-writes');
  mkdirSync(join(root, 'scripts', 'internal'), { recursive: true });
  mkdirSync(join(root, 'scripts', 'ci'), { recursive: true });
  script('harmless.sh', ['true']);
});

afterEach(() => {
  removeScratch(root);
});

function script(path: string, lines: string[]): void {
  writeFileSync(join(root, 'scripts', path), ['#!/usr/bin/env bash', ...lines].join('\n') + '\n');
}

function allowlist(...lines: string[]): void {
  writeFileSync(join(root, 'scripts/ci/production-writes-allowlist.txt'), lines.join('\n') + '\n');
}

function gate(at = root) {
  const r = spawnSync('bash', [GATE], {
    encoding: 'utf-8',
    env: { ...process.env, PRODUCTION_WRITES_ROOT: at },
    ...SPAWN_GUARD,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('check_production_writes.sh -- what it refuses', () => {
  // Defect caught: a new script overwrites a live parameter with no prompt.
  it.each([
    ['a plain put', PUT],
    ['a delete', 'aws ssm delete-parameter --name "$PARAM"'],
    ['a put on a continued line', 'aws ssm \\\n  put-parameter --name "$PARAM"'],
    ['a put run inside a printed line', 'echo "$(aws ssm put-parameter --name "$PARAM")"'],
  ])('refuses an unconfirmed parameter write: %s', (_label, line) => {
    script('new-thing.sh', [line]);
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FAIL: scripts\/new-thing\.sh:\d+ changes a stored parameter/);
  });

  // Defect caught: a host-side half, or a script naming the host's database
  // directory, changes members' rows with nobody asked.
  it.each([
    ['a host-side half', 'internal/fix-remote.sh', [OPEN]],
    ['a script naming the host database', 'fix.sh', ['DB_FILE=/srv/footbag/db/footbag.db', OPEN]],
    ['a write fed from a printing line', 'internal/feed-remote.sh', ['printf "%s" "$SQL" | sqlite3 "$DB_FILE"']],
  ])('refuses an unconfirmed database write: %s', (_label, path, lines) => {
    script(path, lines);
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`FAIL: scripts/${path}:`);
    expect(r.stderr).toMatch(/opens a deployed host's database for writing/);
  });

  // Defect caught: a comment or a message naming the prompt stands in for it.
  it('refuses a script that only mentions the confirmation', () => {
    script('new-thing.sh', ['# confirm_from_tty "asks" first', 'echo "confirm_from_tty "asks" first"', PUT]);
    expect(gate().status).toBe(1);
  });

  // Defect caught: an entry outlives its script, so a later script taking the
  // same name is waved through unread.
  it('refuses an allowlist entry that matches no unconfirmed writer', () => {
    script('confirmed.sh', [CONFIRM, PUT]);
    allowlist('scripts/confirmed.sh\tasked elsewhere', 'scripts/gone.sh\tasked elsewhere');
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/scripts\/confirmed\.sh is not an unconfirmed writer/);
    expect(r.stderr).toMatch(/scripts\/gone\.sh is not an unconfirmed writer/);
  });

  // Defect caught: a script is excused with nobody saying why.
  it('refuses an allowlist entry with no reason', () => {
    script('new-thing.sh', [PUT]);
    allowlist('scripts/new-thing.sh');
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/carries no reason/);
  });

  // A tree the gate could not read must not pass as clean.
  it('fails when it finds no script to scan', () => {
    const empty = createScratchDir('production-writes-empty');
    const r = gate(empty);
    removeScratch(empty);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/nothing was checked/);
  });
});

describe('check_production_writes.sh -- what it lets through', () => {
  // The two sanctioned shapes; refusing either would fail every build.
  it('passes a writer that asks, and one the allowlist explains', () => {
    script('confirmed.sh', [`if ! ${CONFIRM}; then exit 1; fi`, PUT]);
    script('internal/half-remote.sh', [OPEN]);
    allowlist('# comment', 'scripts/internal/half-remote.sh\tscripts/confirmed.sh asks first');
    const r = gate();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/OK: 3 scripts scanned; 2 write/);
  });

  // Reads and text are not writes, and a local database is not production's.
  it('passes read-only opens, text, comments and a local database', () => {
    script('internal/read-remote.sh', [
      'sqlite3 -readonly "$DB_FILE" "SELECT 1;"',
      'sqlite3 "file:${DB_FILE}?mode=ro" "SELECT 1;"',
      'command -v sqlite3 >/dev/null || exit 1',
      'echo "  aws ssm put-parameter --name $PARAM"',
      '# aws ssm put-parameter is never run here',
      'echo "sqlite3 is not installed"',
    ]);
    script('local.sh', ['sqlite3 "./database/footbag.db" "DELETE FROM members;"']);
    const r = gate();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/; 0 write/);
  });
});
