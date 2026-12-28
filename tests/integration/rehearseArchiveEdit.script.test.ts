/**
 * The archive-edit rehearsal as one run: one page pulled, edited, checked,
 * pushed, judged recoverable from its versions, rolled back, and proved to be
 * what it was; then published twice in one command each and undone in turn.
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
  mkdirSync(join(dir, 'home'));
  writeFileSync(join(bucket, 'page'), ORIGINAL);
  // The edit script: the page's current body is bucket/page; a push keeps the
  // body it replaced and the checked body under bucket/, and writes its report.
  // CHECK_RC, PUSH_WRITES, PUSH_RC, ROLLBACK_RC and ROLLBACK_LIES steer it.
  // A publish keeps the body it replaced beside its own report, under HOME.
  // SECOND_PUBLISH_RC fails the second publish after it wrote; UNDO_LIES makes
  // the undo of a publish report success and change nothing.
  executable(join(dir, 'edit.sh'), [
    `echo "edit $*" >> ${JSON.stringify(calls)}`,
    'mode="$1"; shift; target=""; keys=""; dest=""; report=""',
    'while [ $# -gt 0 ]; do case "$1" in',
    '  --target) target="$2" ;; --key) key="$2" ;; --file) file="$2" ;; --keys) keys="$2" ;; --dest) dest="$2" ;; --report) report="$2" ;; *) exit 64 ;;',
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
    '  publish)',
    '    n=$(( $(ls -d "$HOME"/footbag-project-dev/private/archive-edits/publish-* 2>/dev/null | wc -l) + 1 ))',
    '    st="$HOME/footbag-project-dev/private/archive-edits/publish-$n/$target/state"; mkdir -p "$st"',
    '    cp "$B/page" "$st/replaced"; cp "$file" "$B/page"; cp "$file" "$B/published-$n"; cp "$file" "$st/written"',
    // The ETag of a page put in one part is its MD5, quoted.
    '    printf "# target=%s\\nchange\\t%s\\tv1\\te1\\tv2\\t\\"%s\\"\\n" "$target" "$key" "$(md5sum < "$file" | cut -d" " -f1)" > "$st/push-20261101T00000${n}Z.tsv"',
    '    [ "$n" != 2 ] || exit "${SECOND_PUBLISH_RC:-0}" ;;',
    '  rollback)',
    '    [ -f "$report" ]',
    '    if [ -f "$(dirname "$report")/replaced" ]; then',
    // The real undo refuses a page that holds neither what that publish wrote nor
    // what it replaced, so a later publish left standing blocks the earlier undo.
    '      st="$(dirname "$report")"; cmp -s "$B/page" "$st/written" || cmp -s "$B/page" "$st/replaced" || exit 1',
    '      [ -n "${UNDO_LIES:-}" ] || [ -f "$report.done" ] || cp "$(dirname "$report")/replaced" "$B/page"',
    '      touch "$report.done"; exit 0',
    '    fi',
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
    HOME: join(dir, 'home'),
    REHEARSE_ARCHIVE_EDIT_SCRIPT: join(dir, 'edit.sh'),
    REHEARSE_ARCHIVE_RESTORE_SCRIPT: join(dir, 'restore.sh'),
    ...extra,
  };
}

/** A run with no terminal at all. */
function unattended(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync('setsid', ['bash', SCRIPT, ...args], { encoding: 'utf-8', input: '', env: env(extra), ...SPAWN_GUARD });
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
    expect(modes()).toEqual([
      'edit pull', 'edit check', 'edit push', 'restore', 'edit rollback', 'edit pull',
      'edit publish', 'edit publish', 'edit rollback', 'edit pull', 'edit rollback', 'edit rollback', 'edit pull',
    ]);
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

describe('the one-command publish, twice, and its undo', () => {
  const edits = () => join(dir, 'home', 'footbag-project-dev', 'private', 'archive-edits');

  it('publishes two edits and undoes them in turn, with nobody there to answer', () => {
    const r = unattended(['--target', 'staging']);
    expect(r.status, r.out).toBe(0);
    expect(page()).toBe(ORIGINAL);
    const [one, two] = [1, 2].map((n) => readFileSync(join(bucket, `published-${n}`), 'utf-8'));
    // Defect caught: a second edit that is the first one again, which proves
    // nothing about undoing two in turn.
    expect(two).not.toBe(one);
    expect(two.startsWith(one)).toBe(true);
    // Defect caught: a reader seeing the rehearsal on the page.
    expect(two.replace(/\n<!--[^>]*-->\n/g, '')).toBe(ORIGINAL);
    // The rehearsal's own undo records go with it.
    expect(existsSync(edits()) ? readdirSync(edits()) : []).toEqual([]);
  });

  it.each([
    ['the undo changes nothing', { UNDO_LIES: '1' }, false],
    ['the second publish fails after it wrote', { SECOND_PUBLISH_RC: '1' }, true],
  ])('fails when %s, and leaves the page as it was or says how to put it back', (_label, extra, restored) => {
    // Defect caught: an undo that does nothing rehearsed as one that works, or a
    // page left changed with nobody told how to put it back.
    const r = unattended(['--target', 'staging'], extra as Record<string, string>);
    expect(r.status).toBe(1);
    expect(page() === ORIGINAL).toBe(restored);
    const named = [...r.out.matchAll(/Put it back with: bash scripts\/archive-edit\.sh rollback --target staging --report (\S+\.tsv)/g)].map((m) => m[1]);
    expect(named.length > 0).toBe(!restored);
    for (const report of named) expect(existsSync(report), report).toBe(true);
  });
});

describe('a rehearsal cut short, or beside other work', () => {
  const edits = () => join(dir, 'home', 'footbag-project-dev', 'private', 'archive-edits');
  /** Change one line of the stand-in edit script. */
  const patch = (from: string, to: string) => {
    const f = join(dir, 'edit.sh');
    const text = readFileSync(f, 'utf-8');
    expect(text).toContain(from);
    writeFileSync(f, text.replace(from, to));
  };
  const named = (out: string) =>
    [...out.matchAll(/Put it back with: bash scripts\/archive-edit\.sh rollback --target staging --report (\S+)/g)].map((m) => m[1]);

  // Defect caught: a page left changed, with no word of it or with a command
  // that names a report that does not exist.
  it.each([
    ['in a push', 'exit "${PUSH_RC:-0}" ;;', 'kill -TERM "$PPID"; exit 0 ;;'],
    ['in a publish', '[ "$n" != 2 ] || exit', 'kill -TERM "$PPID"; [ "$n" != 2 ] || exit'],
  ])('names a real report when it is interrupted %s', (_where, from, to) => {
    patch(from, to);
    const r = unattended(['--target', 'staging']);
    expect(r.status).not.toBe(0);
    expect(page()).not.toBe(ORIGINAL);
    expect(named(r.out).length).toBeGreaterThan(0);
    for (const report of named(r.out)) expect(existsSync(report), report).toBe(true);
  });

  it('undoes a push that only recorded what it was about to write', () => {
    // Defect caught: the one record of a changed page deleted with the temporary folder.
    patch('\\nchange\\t%s\\tv1\\te1\\tv2\\te2\\n', '\\n# intent\\tchange\\t%s\\tv1\\te1\\te2\\n');
    const r = unattended(['--target', 'staging'], { PUSH_RC: '1' });
    expect(r.status).toBe(1);
    expect(page()).toBe(ORIGINAL);
  });

  it('undoes a publish that only recorded what it was about to write', () => {
    // Defect caught: a publish stopped as its write landed, left on the page with no word of how to undo it.
    patch('change\\t%s\\tv1\\te1\\tv2\\t\\"%s\\"\\n', '# intent\\tchange\\t%s\\tv1\\te1\\t\\"%s\\"\\n');
    const r = unattended(['--target', 'staging'], { SECOND_PUBLISH_RC: '1' });
    expect(r.status).toBe(1);
    expect(page()).toBe(ORIGINAL);
  });

  it("leaves another person's publish and its undo record alone", () => {
    // Defect caught: a correction published meanwhile rolled back by the rehearsal.
    patch('    [ "$n" != 2 ] || exit', '    if [ "$n" = 1 ]; then o="$HOME/footbag-project-dev/private/archive-edits/other/$target/state"; o="${o/other/publish-other}"; mkdir -p "$o"; printf "change\\tnews/other.html\\tv1\\te1\\tv2\\te2\\nchange\\tnews/list_2020/index.html\\tv1\\te1\\tv2\\te2\\n" > "$o/push-20261101T000009Z.tsv"; fi\n    [ "$n" != 2 ] || exit');
    unattended(['--target', 'staging']);
    expect(logged().some((l) => l.includes('rollback') && l.includes('publish-other'))).toBe(false);
    expect(readdirSync(join(edits(), 'publish-other', 'staging', 'state'))).toEqual(['push-20261101T000009Z.tsv']);
    expect(page()).toBe(ORIGINAL);
  });

  it('fails when a publish leaves no record to undo it with', () => {
    // Defect caught: a rehearsal that passes and leaves the page changed.
    patch('> "$st/push-20261101T00000${n}Z.tsv"', '> /dev/null');
    const r = unattended(['--target', 'staging']);
    expect(page()).not.toBe(ORIGINAL);
    expect(r.status).toBe(1);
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

  // Defect caught: a target nobody named is assumed.
  it('refuses with no target', () => {
    expect(unattended([]).status).toBe(2);
    expect(logged()).toEqual([]);
  });
});
