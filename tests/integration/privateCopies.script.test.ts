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
