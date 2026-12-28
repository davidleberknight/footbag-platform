/**
 * Integration tests for scripts/private-copies.sh, the one command that shows
 * and deletes the private copies a developer's machine holds.
 *
 * Each case has its own home directory, so the folder it lists and deletes from
 * is the case's. The typed confirmation is answered under a pseudo-terminal; the
 * refusals run with no terminal.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'private-copies.sh');

let home: string;
const priv = (...p: string[]) => path.join(home, 'footbag-project-dev', 'private', ...p);

beforeEach(() => {
  home = createScratchDir('private-copies');
});
afterEach(() => removeScratch(home));

const env = () => ({ ...(process.env as Record<string, string>), HOME: home, FOOTBAG_CR_REPORT_TO: '' });

function run(args: string[] = []) {
  const r = spawnSync('bash', [SCRIPT, ...args], { env: env(), encoding: 'utf-8', input: '', ...SPAWN_GUARD });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
function runAtTerminal(args: string[], typed: string) {
  const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} ${args.join(' ')} </dev/null; echo "EXIT=$?"`, { env: env(), typed });
  const m = r.stdout.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out: r.stdout };
}

/** An archive edit as a finished download leaves it, its page optionally changed since. */
function plantEdit(name: string, opts: { changed?: boolean; removed?: boolean; daysOld?: number } = {}) {
  const dir = priv('archive-edits', name, 'staging');
  fs.mkdirSync(path.join(dir, 'tree'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'state'));
  const body = 'old page';
  if (!opts.removed) fs.writeFileSync(path.join(dir, 'tree', 'a.html'), opts.changed ? 'new page' : body);
  const sha = createHash('sha256').update(body).digest('hex');
  fs.writeFileSync(path.join(dir, 'state', 'ledger.tsv'), `a.html\t"e"\tv1\t8\t${sha}\n`);
  const meta = path.join(dir, 'state', 'meta');
  fs.writeFileSync(meta, 'target=staging\n');
  const { mtimeMs } = fs.statSync(meta);
  const when = new Date(mtimeMs - (opts.daysOld ?? 0) * 86_400_000);
  fs.utimesSync(meta, when, when);
}

const line = (out: string, name: string) => out.split(/\r?\n/).find((l) => l.trim().startsWith(`${name} `)) ?? '';

describe('private-copies.sh: the list', () => {
  it('says there is nothing on a machine that never downloaded any', () => {
    const res = run();
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('No private copies');
    expect(fs.existsSync(path.join(home, 'footbag-project-dev'))).toBe(false);
  });

  it('shows every copy, and marks only the old one and only the unpushed one', () => {
    // Defect caught: a forgotten copy of members' details that nothing ever
    // mentions, or unfinished work that looks safe to delete.
    plantEdit('fresh', { daysOld: 29 });
    plantEdit('stale', { daysOld: 31 });
    plantEdit('unfinished', { changed: true });
    fs.mkdirSync(priv('archive-copy'));
    fs.writeFileSync(priv('archive-copy', 'index.html'), 'x');
    const res = run();
    expect(res.status, res.out).toBe(0);
    expect(line(res.out, 'stale')).toContain('over 30 days');
    expect(line(res.out, 'fresh')).toContain('29 day(s)');
    expect(line(res.out, 'fresh')).not.toContain('over 30 days');
    expect(line(res.out, 'unfinished')).toContain('not pushed');
    expect(line(res.out, 'fresh')).not.toContain('not pushed');
    expect(line(res.out, 'archive-copy')).toContain('1 file(s)');
  });

  it('marks an edit whose change is a page taken out, which is unfinished work too', () => {
    // Defect caught: a withdrawal nobody pushed yet shown as safe to delete.
    plantEdit('withdrawal', { removed: true });
    const res = run();
    expect(res.status, res.out).toBe(0);
    expect(line(res.out, 'withdrawal')).toContain('not pushed');
  });

  it('says when a finished publish holds the person\'s own files, and when it holds only reports', () => {
    // Defect caught: a person told a folder is only reports, who deletes their own edited pages.
    fs.mkdirSync(priv('archive-edits', 'publish-1', 'production', 'published'), { recursive: true });
    fs.writeFileSync(priv('archive-edits', 'publish-1', 'production', 'published', 'index.html'), 'x');
    fs.mkdirSync(priv('archive-edits', 'publish-2', 'production', 'state'), { recursive: true });
    const res = run();
    expect(line(res.out, 'publish-1')).toContain('your published files');
    expect(line(res.out, 'publish-1')).not.toContain('reports only');
    expect(line(res.out, 'publish-2')).toContain('undo reports only');
  });
});

/** The copy of the old site as a download leaves it, with one page optionally edited and one added. */
function plantCopy(opts: { edited?: boolean; daysOld?: number } = {}) {
  const page = priv('archive-copy', 'index.html');
  const record = priv('archive-copy', '.footbag-copy', 'record.jsonl');
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(page, 'downloaded');
  const s = fs.statSync(page, { bigint: true });
  const md5 = createHash('md5').update('downloaded').digest('hex');
  fs.writeFileSync(record, `{"key": "index.html", "etag": "${md5}", "md5": "${md5}", "stat": [${s.size}, ${s.mtimeNs}, ${s.ctimeNs}]}\n`);
  // The record is rewritten by every run, a failed one included, so it is always new.
  const updated = priv('archive-copy', '.footbag-copy', 'updated');
  fs.writeFileSync(updated, '');
  const when = new Date(fs.statSync(record).mtimeMs - (opts.daysOld ?? 0) * 86_400_000);
  fs.utimesSync(updated, when, when);
  if (opts.edited) {
    fs.writeFileSync(page, 'my correction');
    fs.writeFileSync(priv('archive-copy', 'mine.html'), 'my page');
  }
}

describe('private-copies.sh: the copy of the old site', () => {
  it('counts the pages changed there and not published, and its age since it was last brought up to date', () => {
    // Defect caught: unpublished work that looks safe to delete, or a copy refreshed
    // yesterday nagged about for the day it was first made.
    plantCopy({ edited: true, daysOld: 31 });
    expect(line(run().out, 'archive-copy')).toMatch(/31 day\(s\) old; 2 page\(s\) you changed are not published; over 30 days/);
    fs.rmSync(priv('archive-copy'), { recursive: true });
    plantCopy();
    expect(line(run().out, 'archive-copy')).toMatch(/0 day\(s\) old$/);
  });

  it('says so when it cannot tell whether the copy holds unpublished pages', () => {
    // Defect caught: a copy with a damaged record listed like one with nothing to lose.
    plantCopy({ edited: true });
    const record = priv('archive-copy', '.footbag-copy', 'record.jsonl');
    fs.writeFileSync(record, `{broken\n${fs.readFileSync(record, 'utf8')}`);
    expect(line(run().out, 'archive-copy')).toContain('could not tell');
  });

  it.skipIf(!HAS_PTY_DRIVER)('names each unpublished page before it asks to delete the copy', () => {
    // Defect caught: an evening's corrections deleted by someone clearing disk space.
    plantCopy({ edited: true });
    const res = runAtTerminal(['--delete', 'archive-copy'], 'no\n');
    expect(res.status).toBe(1);
    const before = res.out.split('Type APPLY')[0];
    expect(before).toContain('  index.html');
    expect(before).toContain('  mine.html');
    // Defect caught: the only files of the old site on a computer deleted as if they were a spare.
    expect(before).toContain('nowhere else on this computer');
    expect(fs.existsSync(priv('archive-copy', 'mine.html'))).toBe(true);
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['gone', (record: string) => fs.rmSync(record)],
    ['damaged', (record: string) => fs.writeFileSync(record, '{broken\n{}\n')],
  ] as Array<[string, (record: string) => void]>)('still says what deleting it loses when its record is %s', (_how, harm) => {
    // Defect caught: the warning missing just when nobody can say what the copy holds.
    plantCopy({ edited: true });
    harm(priv('archive-copy', '.footbag-copy', 'record.jsonl'));
    const res = runAtTerminal(['--delete', 'archive-copy'], 'no\n');
    expect(res.status).toBe(1);
    const before = res.out.split('Type APPLY')[0];
    expect(before).toContain('nowhere else on this computer');
    expect(before).toContain('cannot be listed');
    expect(res.out).toContain('Type APPLY');
  });

  it.skipIf(!HAS_PTY_DRIVER)('refuses, before it asks, while a download is running into the copy', () => {
    // Defect caught: files moved in by a running download deleted as they land, and held nowhere else.
    plantCopy();
    const holding = 'import fcntl, subprocess, sys; f = open(sys.argv[1], "w"); fcntl.flock(f, fcntl.LOCK_EX); sys.exit(subprocess.run(sys.argv[2:]).returncode)';
    const lock = priv('archive-copy', '.footbag-copy', 'lock');
    const r = spawnAtTerminal(`python3 -c '${holding}' ${JSON.stringify(lock)} bash ${JSON.stringify(SCRIPT)} --delete archive-copy </dev/null; echo "EXIT=$?"`, { env: env(), typed: 'APPLY\n' });
    expect(r.stdout).toContain('EXIT=1');
    expect(r.stdout).toContain('is running');
    expect(r.stdout).not.toContain('Type APPLY');
    expect(fs.existsSync(priv('archive-copy', 'index.html'))).toBe(true);
    // The same copy, once the download is over.
    const after = runAtTerminal(['--delete', 'archive-copy'], 'APPLY\n');
    expect(after.status, after.out).toBe(0);
    expect(fs.existsSync(priv('archive-copy'))).toBe(false);
  });

  it.skipIf(!HAS_PTY_DRIVER)('leaves alone what a download brings while the old copy is being deleted', () => {
    // Defect caught: a delete that takes a minute also taking the files a new download moves in meanwhile.
    plantCopy();
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'rm'), `#!/usr/bin/env bash
if [[ "$*" == *archive-copy* ]]; then
  mkdir -p "${priv('archive-copy')}"; echo moved > "${priv('archive-copy', 'moved.html')}"
fi
exec /bin/rm "$@"
`, { mode: 0o755 });
    const r = spawnAtTerminal(`PATH=${JSON.stringify(bin)}:"$PATH" bash ${JSON.stringify(SCRIPT)} --delete archive-copy </dev/null; echo "EXIT=$?"`, { env: env(), typed: 'APPLY\n' });
    expect(r.stdout).toContain('EXIT=0');
    expect(fs.readdirSync(priv())).toEqual(['archive-copy']);
    expect(fs.readdirSync(priv('archive-copy'))).toEqual(['moved.html']);
  });

  it.skipIf(!HAS_PTY_DRIVER)('leaves alone what a download brings while a copy with no record is being deleted', () => {
    // Defect caught: a copy made before downloads were recorded, deleted in place, taking
    // with it the files a new download moves in from the old site's copy.
    fs.mkdirSync(priv('archive-copy'), { recursive: true });
    fs.writeFileSync(priv('archive-copy', 'old.html'), 'old');
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    // A download tries for its lock at the instant of the rename.
    const tried = path.join(home, 'tried');
    const real = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'try-lock.py'), `
import fcntl, os, sys
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import archive_copy_state
rename = os.rename
def try_then_rename(source, target):
    with open(os.path.join(source, '.footbag-copy', 'lock'), 'w') as lock, open(${JSON.stringify(tried)}, 'w') as said:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            said.write('taken')
        except BlockingIOError:
            said.write('refused')
    rename(source, target)
os.rename = try_then_rename
sys.argv = sys.argv[1:]
sys.exit(archive_copy_state.main())
`);
    fs.writeFileSync(path.join(bin, 'python3'), `#!/usr/bin/env bash
[[ " $* " != *" set-aside "* ]] || exec "${real}" -B "${path.join(bin, 'try-lock.py')}" "$@"
exec "${real}" "$@"
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'rm'), `#!/usr/bin/env bash
if [[ "$*" == *archive-copy* ]]; then
  mkdir -p "${priv('archive-copy')}"; echo moved > "${priv('archive-copy', 'moved.html')}"
fi
exec /bin/rm "$@"
`, { mode: 0o755 });
    const r = spawnAtTerminal(`PATH=${JSON.stringify(bin)}:"$PATH" bash ${JSON.stringify(SCRIPT)} --delete archive-copy </dev/null; echo "EXIT=$?"`, { env: env(), typed: 'APPLY\n' });
    expect(r.stdout).toContain('EXIT=0');
    expect(fs.readdirSync(priv())).toEqual(['archive-copy']);
    expect(fs.readdirSync(priv('archive-copy'))).toEqual(['moved.html']);
    // Defect caught: the lock let go before the rename, so a download can start in between.
    expect(fs.readFileSync(tried, 'utf8')).toBe('refused');
  });

  it.skipIf(!HAS_PTY_DRIVER)('refuses when a download starts after the last look and before the copy is set aside', () => {
    // Defect caught: files a download moved in during that instant deleted with the old copy.
    plantCopy();
    const bin = path.join(home, 'bin');
    const asked = path.join(home, 'asked');
    fs.mkdirSync(bin);
    const real = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim();
    // The lock is taken, on a descriptor the terminal's shell keeps open, as the second look ends.
    fs.writeFileSync(path.join(bin, 'python3'), `#!/usr/bin/env bash
[[ " $* " == *" busy "* ]] || exec "${real}" "$@"
"${real}" "$@"
if [[ -e "${asked}" ]]; then "${real}" -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)'; fi
touch "${asked}"
`, { mode: 0o755 });
    const lock = priv('archive-copy', '.footbag-copy', 'lock');
    const r = spawnAtTerminal(`exec 9<>${JSON.stringify(lock)}; PATH=${JSON.stringify(bin)}:"$PATH" bash ${JSON.stringify(SCRIPT)} --delete archive-copy </dev/null; echo "EXIT=$?"`, { env: env(), typed: 'APPLY\n' });
    expect(r.stdout).toContain('Type APPLY');
    expect(r.stdout).toContain('EXIT=1');
    expect(fs.existsSync(priv('archive-copy', 'index.html'))).toBe(true);
  });

  it.skipIf(!HAS_PTY_DRIVER)('says a copy whose deletion was stopped is one, and finishes it under that name', () => {
    // Defect caught: 70 GB left behind by a stopped delete, listed like a copy worth keeping.
    plantCopy();
    expect(line(run().out, 'archive-copy')).not.toContain('not finished');
    // The delete itself stops, so the name is the one the script really leaves behind.
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'rm'), '#!/usr/bin/env bash\n[[ "$*" != *archive-copy* ]] || exit 1\nexec /bin/rm "$@"\n', { mode: 0o755 });
    const stopped = spawnAtTerminal(`PATH=${JSON.stringify(bin)}:"$PATH" bash ${JSON.stringify(SCRIPT)} --delete archive-copy </dev/null; echo "EXIT=$?"`, { env: env(), typed: 'APPLY\n' });
    expect(stopped.stdout).toContain('EXIT=1');
    const [left, ...others] = fs.readdirSync(priv());
    expect(others).toEqual([]);
    expect(left).toMatch(/^archive-copy-being-deleted-\d+$/);
    expect(line(run().out, left)).toContain('deletion not finished');
    const res = runAtTerminal(['--delete', left], 'APPLY\n');
    expect(res.status, res.out).toBe(0);
    expect(fs.readdirSync(priv())).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER).each([
    ['a download brought a file and finished', 'moved.html', 'moved'],
    ['the person corrected a page', 'index.html', 'corrected!'],
  ])('deletes nothing when, while it waited for the answer, %s', (_what, page, body) => {
    // Defect caught: a file held nowhere else deleted by an answer to a question that never
    // named it. The corrected page is as long as the one it replaces.
    plantCopy();
    const bin = path.join(home, 'bin');
    const asked = path.join(home, 'asked');
    fs.mkdirSync(bin);
    const real = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim();
    // The second look for a running download is the first thing after the answer.
    fs.writeFileSync(path.join(bin, 'python3'), `#!/usr/bin/env bash
if [[ " $* " == *" busy "* ]]; then
  if [[ -e "${asked}" ]]; then printf %s ${JSON.stringify(body)} > "${priv('archive-copy', page)}"; fi
  touch "${asked}"
fi
exec "${real}" "$@"
`, { mode: 0o755 });
    const r = spawnAtTerminal(`PATH=${JSON.stringify(bin)}:"$PATH" bash ${JSON.stringify(SCRIPT)} --delete archive-copy </dev/null; echo "EXIT=$?"`, { env: env(), typed: 'APPLY\n' });
    expect(r.stdout).toContain('Type APPLY');
    expect(r.stdout).toContain('EXIT=1');
    expect(fs.readFileSync(priv('archive-copy', page), 'utf8')).toBe(body);
    // Asked again, with nothing changing meanwhile, it deletes.
    const again = runAtTerminal(['--delete', 'archive-copy'], 'APPLY\n');
    expect(again.status, again.out).toBe(0);
    expect(fs.existsSync(priv('archive-copy'))).toBe(false);
  });

  it.skipIf(!HAS_PTY_DRIVER)('refuses when a download starts while it waits for the answer', () => {
    // Defect caught: a question left open on the screen, answered after a download began.
    plantCopy();
    const bin = path.join(home, 'bin');
    const asked = path.join(home, 'asked');
    fs.mkdirSync(bin);
    const real = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim();
    // The lock is free the first time it is looked at and held the second.
    fs.writeFileSync(path.join(bin, 'python3'), `#!/usr/bin/env bash
if [[ " $* " == *" busy "* ]]; then
  if [[ -e "${asked}" ]]; then echo busy; exit 0; fi
  touch "${asked}"
fi
exec "${real}" "$@"
`, { mode: 0o755 });
    const r = spawnAtTerminal(`PATH=${JSON.stringify(bin)}:"$PATH" bash ${JSON.stringify(SCRIPT)} --delete archive-copy </dev/null; echo "EXIT=$?"`, { env: env(), typed: 'APPLY\n' });
    expect(r.stdout).toContain('Type APPLY');
    expect(r.stdout).toContain('EXIT=1');
    expect(fs.existsSync(priv('archive-copy', 'index.html'))).toBe(true);
  });
});

describe('private-copies.sh --delete', () => {
  it.skipIf(!HAS_PTY_DRIVER)('deletes the named copy after APPLY, and only that one', () => {
    plantEdit('one', { changed: true });
    plantEdit('two');
    const res = runAtTerminal(['--delete', 'one'], 'APPLY\n');
    expect(res.status, res.out).toBe(0);
    // Defect caught: a person asked to confirm before being told which folder
    // goes, or that it holds unfinished work.
    const before = res.out.split('Type APPLY')[0];
    expect(before).toContain(priv('archive-edits', 'one'));
    expect(before).toContain('not pushed');
    expect(fs.existsSync(priv('archive-edits', 'one'))).toBe(false);
    // Defect caught: other work deleted along with it.
    expect(fs.existsSync(priv('archive-edits', 'two', 'staging', 'tree', 'a.html'))).toBe(true);
  });

  it.skipIf(!HAS_PTY_DRIVER)('deletes nothing for any other answer', () => {
    plantEdit('one');
    const res = runAtTerminal(['--delete', 'one'], 'yes\n');
    expect(res.status).toBe(1);
    expect(fs.existsSync(priv('archive-edits', 'one', 'staging', 'tree', 'a.html'))).toBe(true);
  });

  it('deletes nothing with no terminal', () => {
    plantEdit('one');
    const res = run(['--delete', 'one']);
    expect(res.status).toBe(1);
    expect(fs.existsSync(priv('archive-edits', 'one', 'staging', 'tree', 'a.html'))).toBe(true);
  });

  it('refuses a name that is not a copy, or that climbs out of the private folder', () => {
    // Defect caught: a mistyped name deleting something else in the home directory.
    plantEdit('one');
    fs.writeFileSync(path.join(home, 'mine.txt'), 'keep');
    expect(run(['--delete', 'nope']).status).toBe(1);
    for (const name of ['../..', '..', '.', 'a/b', 'archive-edits']) {
      expect(run(['--delete', name]).status, name).toBe(2);
    }
    expect(run(['--delete']).status).toBe(2);
    expect(fs.existsSync(path.join(home, 'mine.txt'))).toBe(true);
    expect(fs.existsSync(priv('archive-edits', 'one'))).toBe(true);
  });

  it.skipIf(!HAS_PTY_DRIVER)('never deletes through a link', () => {
    // Defect caught: a link inside the folder turning a delete here into a
    // delete of whatever it points at.
    const outside = path.join(home, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'mine.txt'), 'keep');
    fs.mkdirSync(priv('archive-edits'), { recursive: true });
    fs.symlinkSync(outside, priv('archive-edits', 'linked'));
    const res = runAtTerminal(['--delete', 'linked'], 'APPLY\n');
    expect(res.status).toBe(1);
    expect(res.out).toContain('is a link');
    // Refused before the question, not after a person has agreed.
    expect(res.out).not.toContain('Type APPLY');
    expect(fs.readFileSync(path.join(outside, 'mine.txt'), 'utf8')).toBe('keep');
  });

  it.skipIf(!HAS_PTY_DRIVER)('never deletes a real folder that lies behind a link', () => {
    // Defect caught: the edits folder pointing at a shared folder, so deleting
    // an edit here deletes a colleague's folder of the same name.
    const shared = path.join(home, 'shared');
    fs.mkdirSync(path.join(shared, 'theirs'), { recursive: true });
    fs.writeFileSync(path.join(shared, 'theirs', 'mine.txt'), 'keep');
    fs.mkdirSync(priv(), { recursive: true });
    fs.symlinkSync(shared, priv('archive-edits'));
    const res = runAtTerminal(['--delete', 'theirs'], 'APPLY\n');
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('Type APPLY');
    expect(fs.readFileSync(path.join(shared, 'theirs', 'mine.txt'), 'utf8')).toBe('keep');
  });

  it.skipIf(!HAS_PTY_DRIVER)('lists and deletes a folder whatever it is called', () => {
    // Defect caught: a private copy the list leaves out, or shows but cannot delete.
    for (const name of ['Case.2', '.hidden']) {
      fs.mkdirSync(priv(name), { recursive: true });
      fs.writeFileSync(priv(name, 'a.txt'), 'x');
      expect(line(run().out, name), name).toContain('1 file(s)');
      const res = runAtTerminal(['--delete', name], 'APPLY\n');
      expect(res.status, res.out).toBe(0);
      expect(fs.existsSync(priv(name)), name).toBe(false);
    }
  });

  it('does not list what lies behind a link as a private copy', () => {
    // Defect caught: a colleague's shared folder shown as this machine's copy.
    const shared = path.join(home, 'shared');
    fs.mkdirSync(path.join(shared, 'theirs'), { recursive: true });
    fs.mkdirSync(priv(), { recursive: true });
    fs.symlinkSync(shared, priv('archive-edits'));
    const res = run();
    expect(line(res.out, 'theirs')).toBe('');
    expect(line(res.out, 'archive-edits')).toContain('is a link');
  });

  it('says a half-finished deletion is one, not unfinished work', () => {
    // Defect caught: leftovers of finished work kept because they look unpushed.
    plantEdit('half', { removed: true });
    fs.writeFileSync(priv('archive-edits', 'half', 'staging', 'state', 'deleting'), '');
    const l = line(run().out, 'half');
    expect(l).toContain('deletion not finished');
    expect(l).not.toContain('not pushed');
  });
});
