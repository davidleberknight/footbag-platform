/**
 * The upstream-pin warning: the local runner tells the maintainer when Alpine
 * no longer serves a pinned package, so moving the pin is recommended before a
 * build needs it. The contract: it reads every Alpine-built pin, names each one
 * Alpine has withdrawn with the version it serves now, says when it could not
 * check, and never fails, because moving a pin is the maintainer's decision.
 *
 * Docker is a stand-in answering the served-versions question in the shape of
 * a real `apk policy` captured 2026-12-02 in the pinned node:22-alpine base
 * (Alpine 3.24).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const SCRIPT = join(process.cwd(), 'scripts/ci/check_upstream_pins.sh');

let dir: string;

beforeEach(() => {
  dir = createScratchDir('upstream-pins');
  writeFileSync(join(dir, 'tool-versions.env'), [
    'FFMPEG_VERSION=8.1.3-r0',
    'SQLITE_BUILD_GCC=gcc=15.2.0-r5',
    'SQLITE_BUILD_MUSL_DEV=musl-dev=1.2.6-r3',
  ].join('\n') + '\n');
  // STUB_SERVED holds one `<package>=<version>` per package whose repository
  // serves something other than the stand-in pin; STUB_POLICY=fail plays a
  // daemon or network that cannot answer.
  writeFileSync(join(dir, 'docker'), [
    '#!/usr/bin/env bash',
    '[[ "${STUB_POLICY:-}" == fail ]] && exit 1',
    'last="${!#}"; pkg="${last##* }"; echo "${pkg} policy:"',
    'case "$pkg" in ffmpeg) v=8.1.3-r0 ;; gcc) v=15.2.0-r5 ;; musl-dev) v=1.2.6-r3 ;; esac',
    'for s in ${STUB_SERVED:-}; do [[ "${s%%=*}" == "$pkg" ]] && v="${s#*=}"; done',
    'printf "  %s:\\n    https://dl-cdn.alpinelinux.org/alpine/v3.24/main\\n" "$v"',
  ].join('\n'));
  chmodSync(join(dir, 'docker'), 0o755);
});

afterEach(() => removeScratch(dir));

function run(env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      FOOTBAG_TOOL_VERSIONS: join(dir, 'tool-versions.env'),
      FOOTBAG_UPSTREAM_PINS_DOCKER: join(dir, 'docker'),
      ...env,
    },
    ...SPAWN_GUARD,
  });
  return { status: r.status, out: r.stdout ?? '' };
}

describe('warning that a pin should move', () => {
  // Defect caught: a run while every pin is served still raises a warning, so
  // the maintainer learns to ignore the one that matters.
  it('warns about nothing while Alpine serves every pin', () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.out).not.toContain('WARNING');
    expect(r.out).toContain('every Alpine-built pin is still served');
  });

  // Defect caught: a withdrawn pin goes unreported until a build fails, or only
  // ffmpeg is checked and a withdrawn compiler pin breaks the sqlite3 build
  // without warning.
  it('names every withdrawn pin with the version Alpine serves now, and still passes', () => {
    const r = run({ STUB_SERVED: 'ffmpeg=8.1.4-r0 gcc=15.2.0-r6 musl-dev=1.2.6-r4' });
    expect(r.status).toBe(0);
    expect(r.out).toContain('WARNING: Alpine no longer serves ffmpeg 8.1.3-r0 (FFMPEG_VERSION in ops/tool-versions.env); it serves 8.1.4-r0.');
    expect(r.out).toContain('WARNING: Alpine no longer serves gcc 15.2.0-r5 (SQLITE_BUILD_GCC');
    expect(r.out).toContain('WARNING: Alpine no longer serves musl-dev 1.2.6-r3 (SQLITE_BUILD_MUSL_DEV');
    expect(r.out).not.toContain('every Alpine-built pin is still served');
  });

  // Defect caught: a version list that could not be read is reported as all
  // clear, or fails the run, when the check simply did not happen.
  it('says it could not check, and still passes, when the served versions cannot be read', () => {
    const r = run({ STUB_POLICY: 'fail' });
    expect(r.status).toBe(0);
    expect(r.out).toContain('WARNING: upstream pin FFMPEG_VERSION not checked');
    expect(r.out).not.toContain('every Alpine-built pin is still served');
  });
});
