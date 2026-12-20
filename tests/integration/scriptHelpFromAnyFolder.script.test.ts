/**
 * Every script that moves to another folder before it prints its own header as
 * help still prints it when it was started by a relative path from a folder
 * other than the repository root.
 *
 * Such a script reads itself by the path it was started with, which no longer
 * resolves once it has moved. The list is derived from the scripts' own text,
 * so a new script of this shape is covered without being named here.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const SCRIPTS_DIR = join(process.cwd(), 'scripts');

/** Started by an operator with --help, moves folder on its own line, and prints its header with sed. */
function movesThenReadsItself(text: string): boolean {
  return /--help\b.*\)/.test(text)
    && /^cd "\$\{?(?:REPO_ROOT|ROOT|SCRIPT_DIR)\}?"/m.test(text)
    && /^(?!\s*#).*\bsed -n .*(?:"\$0"|BASH_SOURCE)/m.test(text);
}

const candidates = [...readdirSync(SCRIPTS_DIR), ...readdirSync(join(SCRIPTS_DIR, 'ci')).map((f) => `ci/${f}`)]
  .filter((f) => f.endsWith('.sh'))
  .filter((f) => movesThenReadsItself(readFileSync(join(SCRIPTS_DIR, f), 'utf8')))
  .sort();

describe('script help', () => {
  it('finds the scripts it is about', () => {
    // Defect caught: a pattern that stops matching leaves the sweep passing on nothing.
    expect(candidates).toContain('mute-expected-alarms.sh');
    expect(candidates).toContain('prove-dev-tester-role.sh');
  });

  it('prints from a folder other than the repository root', () => {
    // Defect caught: an operator asking for help from inside scripts/ gets
    // "can't read mute-expected-alarms.sh: No such file or directory".
    const broken = candidates.flatMap((name) => {
      const r = spawnSync('bash', [name, '--help'], { cwd: SCRIPTS_DIR, encoding: 'utf8', input: '', ...SPAWN_GUARD });
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      return /can't read|No such file/.test(out) || out.trim().split('\n').length < 3
        ? [`${name}: exit ${r.status}: ${out.trim().split('\n')[0]}`]
        : [];
    });
    expect(broken).toEqual([]);
  }, 120_000);
});
