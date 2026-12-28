/**
 * Vitest globalSetup / globalTeardown.
 *
 * Collects this project's abandoned artifacts from `os.tmpdir()` at session
 * boundaries: the test databases, the browser stack's scratch, and the scratch
 * of the operator scripts the companion suites drive. Per-test `afterAll(() =>
 * cleanupTestDb(dbPath))` (from tests/fixtures/testDb.ts) and the
 * Playwright start-stack teardown handle the happy paths; this hook is
 * the safety net for worker timeouts / OOM / SIGKILL / WAL-checkpoint
 * races that leave per-test cleanup unrun.
 *
 * It only ever deletes artifacts that have not been touched for a long
 * while, and that age guard is load-bearing rather than tidy-mindedness.
 * More than one test session can be alive at once: a developer runs a single
 * file while the full suite is going, or two suites overlap. Deleting by
 * prefix alone then destroys the other session's databases out from under it,
 * and the failure surfaces far from its cause as "no such table" or "unable to
 * open database file" in whichever suites happened to be mid-flight. Skipping
 * anything recent makes that impossible by construction: an artifact young
 * enough to belong to a live run is never a candidate.
 *
 * The threshold has to exceed the longest plausible single run, including on a
 * slow machine where the full suite takes the better part of an hour, since a
 * long-running session keeps files it created at the start. Collection is
 * therefore deferred, never skipped: whatever this run leaks is swept by a
 * later one. `scripts/clean_up_rubbish.sh` remains the immediate, deliberate
 * operator sweep for anyone who wants the directory empty now.
 */
import { readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { assertWorkerLimit, smallRunMb, takeHeavyJobSlot } from './fixtures/heavyJobSlot';

declare module 'vitest' {
  interface ProvidedContext {
    workerLimit: number | null;
  }
}

// Enumerated rather than "anything the project named", because a sweep that
// owned the whole `footbag-` namespace in a shared directory would reach files
// it was never told about. What the list has to cover is everything a run
// abandons, and for a long time it did not: the two largest accumulations here
// were not test suites at all but the arming script's host-env scratch, whose
// own shred runs on a trap that a SIGKILL cannot, and the load check's report
// directory, which nothing removed. Both are driven by companion suites, so
// both are this sweep's business.
//
// New test scratch reaches `footbag-test-` through `tests/fixtures/scratchDir.ts`
// rather than by spelling a prefix, so this list does not grow per suite.
const PREFIXES = [
  'footbag-test-',
  'footbag-e2e-',
  'footbag-arming-env',
  'footbag-loadcheck',
];

export const MIN_AGE_MS = 2 * 60 * 60 * 1000;

export function sweepFootbagTransientArtifacts(): void {
  const dir = tmpdir();
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - MIN_AGE_MS;
  for (const name of entries) {
    if (!PREFIXES.some((p) => name.startsWith(p))) continue;
    const full = join(dir, name);
    try {
      // A stat failure means the entry vanished under us or is unreadable;
      // either way it is not ours to delete.
      const stat = statSync(full);
      if (stat.mtimeMs > cutoff) continue;
      // Directories need the recursive removal: `unlinkSync` raises EISDIR on
      // one, and the surrounding catch swallowed it, so every directory-shaped
      // artifact this claims to collect was in fact accumulating forever. Much
      // of what the suite leaves behind is a `mkdtemp` directory, so that was
      // most of them.
      if (stat.isDirectory()) {
        rmSync(full, { recursive: true, force: true });
      } else {
        unlinkSync(full);
      }
    } catch {
      // Race with another process or stale-handle quirk; nothing to do.
    }
  }
}

let releaseSlot: () => void = () => {};

/** How many test files this run was asked for, or `null` for a run with no filter.
 *  Counted by the runner from its own filters, so a folder or part of a name counts
 *  as every file it matches. The runner does not publish the filters; a version that
 *  stops keeping them there leaves every run a big one. */
async function filesAskedFor(project: TestProject): Promise<number | null> {
  const filters = (project.vitest as unknown as { filenamePattern?: string[] }).filenamePattern;
  if (!Array.isArray(filters) || filters.length === 0) return null;
  return (await project.globTestFiles(filters)).testFiles.length;
}

/** Takes one of the machine's job slots, then sweeps. A watch run takes none: it
 *  would hold the slot for as long as somebody leaves it open. */
export async function setup(project: TestProject): Promise<void> {
  // Unset where memory sets no limit: the files asked for are then the only bound.
  const workers = Number(project.globalConfig.maxWorkers ?? Infinity);
  assertWorkerLimit(workers, project.config.provide.workerLimit ?? null);
  if (!project.globalConfig.watch) {
    const coverage = project.globalConfig.coverage.enabled;
    releaseSlot = await takeHeavyJobSlot(smallRunMb({ files: await filesAskedFor(project), workers, coverage }));
  }
  sweepFootbagTransientArtifacts();
}

export function teardown(): void {
  sweepFootbagTransientArtifacts();
  releaseSlot();
}
