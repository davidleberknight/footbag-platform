/**
 * run_clean_room.sh: the summary's line for each tool version this machine
 * answers with instead of the runner's. The shipped lines are lifted from the
 * summary and run under the script's own shell options, with stand-ins for the
 * two tools, so what is pinned is exactly what a run prints: one line per tool,
 * the version when the tool answers and "absent" when it does not, never both.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = path.join(process.cwd(), 'scripts', 'ci', 'run_clean_room.sh');
const scratch = createScratchDir('clean-room-tool-versions');
afterAll(() => removeScratch(scratch));

/** The shipped lines from the block's heading up to the line after it. */
function liftedBlock(): string {
  const lines = readFileSync(SCRIPT, 'utf-8').split('\n');
  const start = lines.findIndex((l) => l.includes("This machine's, not the runner's"));
  const end = lines.findIndex((l, i) => i > start && l.includes('The runner image ships its own'));
  expect(start, 'the tool-version block heading').toBeGreaterThan(-1);
  expect(end, 'the line after the tool-version block').toBeGreaterThan(start);
  return lines.slice(start, end).join('\n');
}

function stand(dir: string, name: string, body: string): void {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path.join(dir, name), 0o755);
}

function run(bin: string): string[] {
  const r = spawnSync('bash', ['-c', `set -euo pipefail\n${liftedBlock()}`], {
    encoding: 'utf-8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, ...SPAWN_GUARD,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split('\n').filter((l) => l.trim() !== '' && !l.includes("This machine's"));
}

describe("the clean room's tool-version lines", () => {
  it('prints the version alone when the tool writes a long banner', () => {
    // Defect caught: a reader that stops at the first line closes the pipe on a
    // tool still writing, pipefail calls that a failure, and the fallback prints
    // "absent" under a version the tool did report.
    const bin = path.join(scratch, 'answers');
    spawnSync('mkdir', ['-p', bin], SPAWN_GUARD);
    stand(bin, 'ffmpeg', 'echo "ffmpeg version 8.1.3 Copyright (c) the FFmpeg developers"; for i in $(seq 1 20000); do echo "  configuration line $i"; done');
    stand(bin, 'sqlite3', 'echo "3.51.2 2025-01-01 00:00:00 source-id"');
    expect(run(bin)).toEqual(['    ffmpeg  8.1.3', '    sqlite3 3.51.2']);
  });

  it('prints absent, once, for a tool that is not installed', () => {
    // Defect caught: a missing tool prints an empty version, or a version line
    // and an "absent" line both.
    const bin = path.join(scratch, 'missing');
    spawnSync('mkdir', ['-p', bin], SPAWN_GUARD);
    stand(bin, 'ffmpeg', 'exit 127');
    stand(bin, 'sqlite3', 'exit 127');
    expect(run(bin)).toEqual(['    ffmpeg  absent', '    sqlite3 absent']);
  });
});
