/**
 * scripts/verify-release-candidate.sh: the read of gate OR26 the final
 * readiness pass takes in place of a question. The tree is one tagged commit,
 * named with its tag in the cutover log, through the production release gate,
 * and deployed to staging clean.
 *
 * The tree is a throwaway git repository the case builds; the release gate and
 * the staging deploy record come from stand-ins, so nothing reaches GitHub or
 * a host.
 *
 * What these pin: each of the four claims fails the run on its own, beside the
 * run where all four hold.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/verify-release-candidate.sh');

let dir: string;
let tree: string;
let head: string;

function git(...args: string[]): string {
  const r = spawnSync('git', ['-C', tree, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf-8', ...SPAWN_GUARD });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}
function writeLog(text: string): void {
  writeFileSync(join(tree, 'footbag_private_repo', 'cutover', 'CUTOVER_LOG.md'), `# Cutover log\n\n${text}\n`);
}
function stand(name: string, out: string, rc: number): void {
  // %b, so a record of several lines prints as several lines.
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\nprintf '%b\\n' ${JSON.stringify(out)}\nexit ${rc}\n`);
  chmodSync(join(dir, name), 0o755);
}

beforeEach(() => {
  dir = createScratchDir('verify-release-candidate');
  tree = join(dir, 'tree');
  mkdirSync(join(tree, 'footbag_private_repo', 'cutover'), { recursive: true });
  spawnSync('git', ['init', '-q', tree], SPAWN_GUARD);
  writeFileSync(join(tree, 'README'), 'x\n');
  git('add', 'README');
  git('commit', '-qm', 'candidate');
  git('tag', '-a', 'rc-1', '-m', 'release candidate');
  head = git('rev-parse', 'HEAD');
  writeLog(`| T-0 | release candidate rc-1 at ${head} |`);
  stand('gate', 'PASS: this tree may ship to production.', 0);
  stand('diag', `deployed_at=2026-11-30T00:00:00Z\ncommit=${head.slice(0, 9)} dirty=0 paths=none actor=footbag`, 0);
});
afterEach(() => removeScratch(dir));

function run() {
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf-8',
    env: { ...process.env, VERIFY_RC_ROOT: tree, VERIFY_RC_GATE_BIN: join(dir, 'gate'), VERIFY_RC_DIAG_BIN: join(dir, 'diag') },
    ...SPAWN_GUARD,
  });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

describe('the frozen release candidate', () => {
  it('passes when HEAD is tagged, logged with its tag and SHA, through the gate and on staging clean', () => {
    // Defect caught: the final pass refused on the very candidate it should accept.
    const r = run();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`RELEASE CANDIDATE OK: rc-1 at ${head}`);
  });
  it('holds the candidate to finished CI', () => {
    // Defect caught: a candidate frozen while CI was still running on it,
    // because the release gate only warns about that before go-live.
    writeFileSync(join(dir, 'gate'), '#!/usr/bin/env bash\n[[ " $* " == *" --ci-green "* ]]\n');
    const r = run();
    expect(r.status, r.out).toBe(0);
  });
  it('passes when HEAD carries several tags and the log names any one of them', () => {
    // Defect caught: an arbitrary tag of several taken as the candidate's,
    // so a correctly logged candidate is refused.
    git('tag', 'aaa-earlier-name');
    expect(run().status).toBe(0);
  });
  it.each([
    ['no tag points at HEAD', () => { git('tag', '-d', 'rc-1'); }],
    ['the log names the tag with another commit', () => writeLog(`| T-0 | release candidate rc-1 at ${'0'.repeat(40)} |`)],
    ['the log names the SHA without the tag', () => writeLog(`| T-0 | release candidate at ${head} |`)],
    ['the release gate refuses', () => stand('gate', 'REFUSED', 1)],
    ['staging runs another commit', () => stand('diag', 'commit=0123456789 dirty=0 paths=none', 0)],
    ['staging runs HEAD with uncommitted paths', () => stand('diag', `commit=${head.slice(0, 9)} dirty=2 paths=a,b`, 0)],
    ['staging has no deploy record', () => stand('diag', '(no deploy record)', 0)],
    ['staging cannot be read', () => stand('diag', '', 1)],
  ])('fails when %s', (_label, make) => {
    // Defect caught: the final pass runs on a commit that is not the frozen,
    // recorded, gated candidate staging proved.
    make();
    expect(run().status).toBe(1);
  });
});
