/**
 * The archive-edit rehearsal as one run: one page pulled, edited, checked,
 * pushed, judged recoverable from its versions, rolled back, and proved to be
 * what it was.
 *
 * The edit and restore scripts are stand-ins that keep one versioned page on
 * disk and accept only the arguments the real ones do, so the run is judged on
 * what the page reads back as, not on which commands were issued.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/rehearse-archive-edit.sh');
const ORIGINAL = '<html><head><meta charset="utf-8"></head><body>News</body></html>\n';

let dir: string;
let bucket: string;
let calls: string;
let tmp: string;

function executable(path: string, lines: string[]) {
  writeFileSync(path, ['#!/usr/bin/env bash', 'set -eu', ...lines].join('\n'));
  chmodSync(path, 0o755);
}

beforeEach(() => {
  dir = createScratchDir('rehearse-archive');
  bucket = join(dir, 'bucket');
  tmp = join(dir, 'tmp');
  calls = join(dir, 'calls.log');
  mkdirSync(bucket);
  mkdirSync(tmp);
  writeFileSync(join(bucket, 'page'), ORIGINAL);
  // The edit script: the page's current body is bucket/page; a push keeps the
  // body it replaced and the checked body under bucket/, and writes its report.
  // CHECK_RC, PUSH_WRITES, PUSH_RC, ROLLBACK_RC and ROLLBACK_LIES steer it.
  executable(join(dir, 'edit.sh'), [
    `echo "edit $*" >> ${JSON.stringify(calls)}`,
    'mode="$1"; shift; target=""; keys=""; dest=""; report=""',
    'while [ $# -gt 0 ]; do case "$1" in',
    '  --target) target="$2" ;; --keys) keys="$2" ;; --dest) dest="$2" ;; --report) report="$2" ;; *) exit 64 ;;',
    'esac; shift 2; done',
    `B=${JSON.stringify(bucket)}`,
    'case "$mode" in',
    '  pull) key="$(cat "$keys")"; mkdir -p "$dest/state" "$(dirname "$dest/tree/$key")"; cp "$B/page" "$dest/tree/$key"; echo "$key" > "$dest/state/key" ;;',
    '  check) [ -z "$target" ]; key="$(cat "$dest/state/key")"; cp "$dest/tree/$key" "$B/checked"; exit "${CHECK_RC:-0}" ;;',
    '  push)',
    '    if [ "${PUSH_WRITES:-1}" = 1 ]; then',
    '      key="$(cat "$dest/state/key")"',
    '      cp "$B/page" "$B/replaced"; cp "$dest/tree/$key" "$B/page"; cp "$B/page" "$B/pushed"; echo "$key" > "$B/key"',
    '      printf "# target=%s\\nchange\\t%s\\tv1\\te1\\tv2\\te2\\n" "$target" "$key" > "$dest/state/push-20261101T000000Z.tsv"',
    '    fi',
    '    exit "${PUSH_RC:-0}" ;;',
    '  rollback)',
    '    [ -f "$report" ]',
    '    [ "${ROLLBACK_RC:-0}" = 0 ] || exit "$ROLLBACK_RC"',
    '    [ -n "${ROLLBACK_LIES:-}" ] || cp "$B/replaced" "$B/page" ;;',
    '  *) exit 64 ;;',
    'esac',
  ]);
  executable(join(dir, 'restore.sh'), [
    `echo "restore $* at $(cat ${JSON.stringify(join(bucket, 'page'))} | tail -n 1)" >> ${JSON.stringify(calls)}`,
    '[ "${RESTORE_RC:-0}" = 0 ] || exit "$RESTORE_RC"',
    `printf '    1 key(s) overwritten\\n      %s\\t%s\\tv2\\n' "$(cat ${JSON.stringify(join(bucket, 'key'))})" "\${RESTORE_VERSION:-v1}"`,
  ]);
});

afterEach(() => {
  removeScratch(dir);
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TMPDIR: tmp,
    REHEARSE_ARCHIVE_EDIT_SCRIPT: join(dir, 'edit.sh'),
    REHEARSE_ARCHIVE_RESTORE_SCRIPT: join(dir, 'restore.sh'),
    ...extra,
  };
}

/** A run with no terminal at all. */
function unattended(args: string[]) {
  const r = spawnSync('setsid', ['bash', SCRIPT, ...args], { encoding: 'utf-8', input: '', env: env(), ...SPAWN_GUARD });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
function rehearse(extra: Record<string, string> = {}) {
  const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} --target staging; echo "EXIT=$?"`, { env: env(extra) });
  const out = r.stdout ?? '';
  return { status: Number(out.match(/EXIT=(\d+)/)?.[1] ?? -1), out };
}
const logged = () => (existsSync(calls) ? readFileSync(calls, 'utf-8').split('\n').filter(Boolean) : []);
const modes = () => logged().map((l) => l.split(' ').slice(0, 2).join(' ').replace(/^restore .*/, 'restore'));
const page = () => readFileSync(join(bucket, 'page'), 'utf-8');

describe.skipIf(!HAS_PTY_DRIVER)('a full rehearsal on staging', () => {
  // Defect caught: a rehearsal that skips a half of the edit, judges the
  // recovery after the rollback has already undone the push, leaves the page
  // changed, or leaves members' pages behind in a temporary directory.
  it('edits, recovers and restores one page, and leaves nothing behind', () => {
    const r = rehearse();
    expect(r.status, r.out).toBe(0);
    expect(modes()).toEqual(['edit pull', 'edit check', 'edit push', 'restore', 'edit rollback', 'edit pull']);
    // What was pushed is the page with a comment added, so a reader sees no change.
    const pushed = readFileSync(join(bucket, 'pushed'), 'utf-8');
    expect(pushed).not.toBe(ORIGINAL);
    expect(pushed.replace(/\n<!--[^>]*-->\n$/, '')).toBe(ORIGINAL);
    expect(page()).toBe(ORIGINAL);

    const restore = logged().find((l) => l.startsWith('restore'))!;
    expect(restore).toMatch(/--target staging --bucket archive --from-versions --as-of \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ --prefix news\/\S+\/ --dry-run /);
    expect(restore).toContain('<!--');
    expect(readdirSync(tmp)).toEqual([]);
  });

  // Defect caught: the page members are served changed to practise, by an
  // operator who named production at a real terminal.
  it('refuses a full rehearsal on production', () => {
    const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} --target production; echo "EXIT=$?"`, { env: env() });
    // Refused before any work, so a usage error (exit 2), never a failed rehearsal.
    expect(r.stdout ?? '').toContain('EXIT=2');
    expect(logged()).toEqual([]);
  });

  // Defect caught: a page that could not be recovered from its versions, or
  // whose rollback did nothing, reported as a rehearsal that worked.
  it.each([
    ['the restore names another version', { RESTORE_VERSION: 'v0' }],
    ['the restore cannot run', { RESTORE_RC: '1' }],
  ])('fails but still rolls back when %s', (_label, extra) => {
    expect(rehearse(extra as Record<string, string>).status).toBe(1);
    expect(page()).toBe(ORIGINAL);
  });

  // Defect caught: an edit left on the page because the push's own follow-up
  // check failed and the run stopped there.
  it('rolls back a push that wrote the page and then failed', () => {
    const r = rehearse({ PUSH_RC: '1' });
    expect(r.status).toBe(1);
    expect(page()).toBe(ORIGINAL);
    expect(r.out).not.toContain('Put it back with');
  });

  // Defect caught: a page left changed with nobody told how to put it back, or
  // told to use a report that has already been deleted.
  it.each([
    ['fails', { ROLLBACK_RC: '1' }],
    ['reports success and changes nothing', { ROLLBACK_LIES: '1' }],
  ])('names a working recovery command when the rollback %s', (_label, extra) => {
    const r = rehearse(extra as Record<string, string>);
    expect(r.status).toBe(1);
    expect(page()).not.toBe(ORIGINAL);
    const report = r.out.match(/rollback --target staging --report (\S+\.tsv)/)![1];
    expect(existsSync(report)).toBe(true);
  });

  // Defect caught: a page that fails its check pushed all the same; or a push
  // that wrote nothing treated as one to undo, so the run reports a page left
  // changed that never was.
  it.each([
    ['the check fails', { CHECK_RC: '1' }, false],
    ['the push is declined', { PUSH_WRITES: '0', PUSH_RC: '1' }, true],
  ])('changes nothing and cleans up when %s', (_label, extra, reachesPush) => {
    const r = rehearse(extra as Record<string, string>);
    expect(r.status).toBe(1);
    expect(modes().includes('edit push')).toBe(reachesPush);
    expect(modes()).not.toContain('edit rollback');
    expect(r.out).not.toContain('Put it back with');
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe('what it accepts', () => {
  // Defect caught: an archive page members are served changed on production to
  // practise, or production refused the one form that changes nothing.
  it('touches production only to pull and check', () => {
    const r = unattended(['--target', 'production']);
    expect(r.status).toBe(2);
    expect(logged()).toEqual([]);

    const only = unattended(['--target', 'production', '--pull-check-only']);
    expect(only.status, only.out).toBe(0);
    expect(modes()).toEqual(['edit pull', 'edit check']);
    expect(logged()[0]).toContain('--target production');
    expect(page()).toBe(ORIGINAL);
    expect(readFileSync(join(bucket, 'checked'), 'utf-8')).not.toBe(ORIGINAL);
    expect(readdirSync(tmp)).toEqual([]);
  });

  // Defect caught: a run with nobody there pulls the page and then stops at a
  // question, or a target nobody named is assumed.
  it('refuses with no terminal, and with no target', () => {
    const r = unattended(['--target', 'staging']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('no terminal');
    expect(unattended([]).status).toBe(2);
    expect(logged()).toEqual([]);
  });
});
