/**
 * scripts/internal/suppression-proof-remote.sh -- the host-side half of the
 * suppression proof, which runs one phase of the in-container proof and
 * reports a failed phase to the operator's closing report.
 *
 * The contract pinned: each phase the operator's script sends (setup, check,
 * and the delete its cleanup sends) reaches the container with the address,
 * and the half exits zero with no marked problem when the phase passed; a
 * phase that failed is a marked error and a non-zero exit, so the caller's
 * run fails rather than reading a passed session; an unknown phase runs
 * nothing.
 *
 * The half runs here as the host runs it: on bash's stdin, behind the value
 * assignments and the remote reporting library, as the caller streams it. A
 * stand-in docker first on the path records what it was asked and answers with
 * the exit status the case chooses, and `cd` is answered by a function on the
 * stream that records the directory asked for, since the live install does not
 * exist here.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const HALF = join(process.cwd(), 'scripts/internal/suppression-proof-remote.sh');
const REPORT_LIB = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
const ADDRESS = 'bounce+suppression-proof-20261130120000-4242@simulator.amazonses.com';

let dir: string;
beforeEach(() => { dir = createScratchDir('suppression-proof-remote'); });
afterEach(() => removeScratch(dir));

/** Streams the half to bash as the caller does, with a stand-in docker exiting `dockerRc`. */
function runHalf(phase: string, dockerRc: number) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const dockerLog = join(dir, 'docker.log');
  const cdLog = join(dir, 'cd.log');
  writeFileSync(dockerLog, '');
  writeFileSync(cdLog, '');
  writeFileSync(join(bin, 'docker'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}`,
    'echo "GATE: STAND-IN ran"',
    `exit ${dockerRc}`,
  ].join('\n') + '\n');
  chmodSync(join(bin, 'docker'), 0o755);
  const stream = [
    `PROOF_PHASE=${phase}`,
    `PROOF_ADDRESS='${ADDRESS}'`,
    `cd() { printf '%s\\n' "$1" >> ${JSON.stringify(cdLog)}; builtin cd ${JSON.stringify(dir)}; }`,
    readFileSync(REPORT_LIB, 'utf8'),
    readFileSync(HALF, 'utf8'),
  ].join('\n');
  const r = spawnSync('bash', [], {
    input: stream,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    ...SPAWN_GUARD,
  });
  const docker = readFileSync(dockerLog, 'utf8').split('\n').filter(Boolean);
  const cd = readFileSync(cdLog, 'utf8').split('\n').filter(Boolean);
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', docker, cd };
}

const MARKED_ERROR = /^---FOOTBAG-PROBLEM--- ERROR /m;

describe('suppression-proof-remote.sh', () => {
  it('runs each phase in the web container against the live install, and passes a phase that passed', () => {
    for (const phase of ['setup', 'check', 'delete']) {
      const r = runHalf(phase, 0);
      // A phase refused by the half would leave the member the cleanup exists to
      // delete, or fail a proof that passed.
      expect(r.status, `${phase}: ${r.stderr}`).toBe(0);
      expect(r.stderr, phase).not.toMatch(MARKED_ERROR);
      // The phase must reach the proof in the container with the run's own
      // address, or it acts on some other account or none.
      expect(r.docker, phase).toHaveLength(1);
      expect(r.docker[0], phase).toMatch(
        new RegExp(` exec -T web node dist/runSuppressionProof\\.js ${phase} --address ${ADDRESS.replace(/[.+]/g, '\\$&')}$`),
      );
      // Compose resolves its files against the live install; anywhere else the
      // container is not found.
      expect(r.cd, phase).toEqual(['/srv/footbag']);
      // The proof's own GATE lines reach the operator's terminal.
      expect(r.stdout, phase).toContain('GATE: STAND-IN ran');
    }
  });

  it('reports a failed phase as a marked error and exits non-zero', () => {
    const r = runHalf('delete', 1);
    // A failed phase passed off as clean would let the operator's run report a
    // member deleted, or a proof passed, that never was.
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR the suppression proof's delete phase failed \(exit 1\)/m);
  });

  it('refuses an unknown phase without running anything in the container', () => {
    const r = runHalf('teardown', 0);
    // A phase the proof does not know would run the container with arguments
    // nobody checked.
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(MARKED_ERROR);
    expect(r.docker).toEqual([]);
  });
});
