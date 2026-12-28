/**
 * The gate that keeps a script from choosing its own folder on someone's
 * computer: every home-folder place a script names is on an approved list.
 *
 * Every case but the last runs the real gate inside a throwaway repository, so a
 * refused script can be asserted without one ever existing here. The last runs
 * it against this repository.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const GATE = join(process.cwd(), 'scripts/ci/check_home_paths.sh');
const LIST = 'scripts/ci/home-paths-allowlist.txt';

interface RunResult { exitCode: number; stderr: string }

let root: string;

beforeEach(() => {
  root = createScratchDir('home-paths-gate');
  spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
});

afterEach(() => {
  removeScratch(root);
});

function inFixtureRepo(files: Record<string, string>): RunResult {
  for (const [name, body] of Object.entries(files)) {
    const full = join(root, name);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, `${body}\n`);
  }
  const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
  return { exitCode: res.status ?? -1, stderr: res.stderr ?? '' };
}

describe('home-folder places gate', () => {
  it.each([
    ['a shell variable', 'scripts/a.sh', 'F="${HOME}/.config/footbag/mark"', '~/.config/footbag/mark'],
    ['a quoted variable before the slash', 'scripts/a.sh', 'F="$HOME"/.config/footbag', '~/.config/footbag'],
    ['a tilde', 'deploy.sh', 'mkdir -p ~/.config/footbag', '~/.config/footbag'],
    ['an XDG folder with its default', 'scripts/a.sh', 'C="${XDG_CONFIG_HOME:-$HOME/.config}/footbag"', '~/.config/footbag'],
    ['an XDG folder with a braced default', 'scripts/a.sh', 'C="${XDG_CACHE_HOME:-${HOME}/.cache}/footbag"', '~/.cache/footbag'],
    ['a TypeScript join', 'scripts/a.ts', "const f = path.join(homedir(), '.config', 'footbag');", '~/.config/footbag'],
    ['a Python path', 'legacy_data/a.py', "f = Path.home() / '.config' / 'footbag'", '~/.config/footbag'],
    ['a shared library', 'scripts/lib/a.sh', 'F=~/.config/footbag', '~/.config/footbag'],
  ])('refuses an unapproved place spelled as %s', (_label, path, line, place) => {
    // Defect caught: a script leaving files in a folder of its own choosing on a
    // person's computer, with nobody told.
    const res = inFixtureRepo({ [path]: line });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain(`${path}:1: FAIL: names ${place},`);
  });

  it('accepts an approved place and anything inside it, and nothing beside it', () => {
    // Defect caught: a gate that refuses the project's own folder and so gets
    // switched off, or one whose approval leaks to a folder with a longer name.
    const list = '~/kept | * | the project folder';
    expect(inFixtureRepo({ 'scripts/a.sh': 'D=~/kept/private/x', [LIST]: list }).exitCode).toBe(0);
    const beside = inFixtureRepo({ 'scripts/b.sh': 'D=~/kept-old/x', [LIST]: list });
    expect(beside.exitCode).toBe(1);
    expect(beside.stderr).toContain('~/kept-old/x');
  });

  it('holds a place approved for one file to that file', () => {
    // Defect caught: one script's exception quietly becoming everyone's.
    const res = inFixtureRepo({
      'scripts/a.sh': 'D=~/tool', 'scripts/b.sh': 'D=~/tool', [LIST]: '~/tool | scripts/a.sh | a tool',
    });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('scripts/b.sh:1:');
    expect(res.stderr).not.toContain('scripts/a.sh:1:');
  });

  it('ignores a comment, a remote host\'s home and an installed Python environment', () => {
    // Defect caught: a gate that refuses text which keeps nothing on this computer.
    const res = inFixtureRepo({
      'scripts/a.sh': '# see ~/.config/footbag\nssh h "cat \\$HOME/delivery"',
      'legacy_data/a.py': '"""Usage: cd ~/projects/site"""',
      'legacy_data/env/pyvenv.cfg': '',
      'legacy_data/env/lib/tool.py': "f = '~/.config/tool'",
    });
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('refuses a list line nothing uses, and one with no reason', () => {
    // Defect caught: a stale or unexplained approval that lets a later script in.
    const stale = inFixtureRepo({ 'scripts/a.sh': 'echo x', [LIST]: '~/gone | * | an old place' });
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr).toContain(`${LIST}:1:`);
    const bare = inFixtureRepo({ 'scripts/a.sh': 'D=~/x', [LIST]: '~/x | *' });
    expect(bare.exitCode).toBe(1);
    expect(bare.stderr).toContain(`${LIST}:1:`);
  });

  it('fails rather than passes when there is no script to read', () => {
    // Defect caught: a scope that has shrunk to nothing reporting a clean pass.
    expect(inFixtureRepo({ 'README.md': 'nothing here' }).exitCode).toBe(1);
  });

  it('passes on this repository', () => {
    // Defect caught: the approved list and the scripts disagreeing.
    const res = spawnSync('bash', [GATE], { cwd: process.cwd(), encoding: 'utf8', ...SPAWN_GUARD });
    expect(res.status, res.stderr).toBe(0);
  });
});
