/**
 * The test runner's side of the machine-wide heavy-job slot, and the worker limit
 * every run keeps to.
 *
 * A test run started directly, without the script that queues heavy jobs, would
 * otherwise overlap with another session's run and exhaust a small machine's
 * memory. The run therefore takes the slot itself, through that same script: a
 * small child process holds it for as long as its input stays open, so the slot is
 * freed even when the run is killed.
 */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const HEAVY_JOB = resolve(__dirname, '../../scripts/lib/heavy-job.sh');

/** The worker limit in force: a request can lower the machine's own limit, never
 *  raise it. `null` means the machine sets none. */
export function workerLimit(machineLimit: number | null, requested: string | undefined): number | null {
  const asked = Number.parseInt(requested ?? '', 10);
  if (!Number.isFinite(asked)) return machineLimit;
  const floor = Math.max(1, asked);
  return machineLimit === null ? floor : Math.min(machineLimit, floor);
}

/** Refuses a run whose command line asks for more workers than the limit. */
export function assertWorkerLimit(workers: number, limit: number | null): void {
  if (limit !== null && workers > limit) {
    throw new Error(
      `This run asks for ${workers} test workers and this machine's memory allows ${limit}. ` +
      'Drop --maxWorkers, or pass a smaller number.',
    );
  }
}

const SMALL_RUN_FILES = 10;
const SMALL_RUN_AT_ONCE = 3;
/** Three of the largest page suites at once peaked at 1410 MB, runner included. A
 *  worker that runs a few files never grows to the full budget a long run needs. */
const SMALL_RUN_BASE_MB = 300;
const SMALL_RUN_FILE_MB = 500;

/** The megabytes a small run needs, or `null` for a big one. Small enough to go
 *  beside other jobs means few files, few of them at once, and no coverage, which
 *  reads the whole source tree. A run nobody could count the files of is big. */
export function smallRunMb(run: { files: number | null; workers: number; coverage: boolean }): number | null {
  if (run.coverage || run.files === null || run.files < 1 || run.files > SMALL_RUN_FILES) return null;
  const atOnce = Math.min(run.files, run.workers);
  if (!(atOnce >= 1 && atOnce <= SMALL_RUN_AT_ONCE)) return null;
  return SMALL_RUN_BASE_MB + atOnce * SMALL_RUN_FILE_MB;
}

/** Waits for the slot and returns the function that gives it back. A small run says
 *  how much memory it needs and takes one of the small slots instead. */
export async function takeHeavyJobSlot(smallMb: number | null): Promise<() => void> {
  if (process.env.CI || process.env.FOOTBAG_HEAVY_JOB_HELD) return () => {};
  // The last argument changes nothing the shell does: it names this run to a job
  // that has to wait for it.
  const name = `vitest ${process.argv.slice(2).join(' ')}`;
  const holder = spawn('bash', [HEAVY_JOB, 'sh', '-c', 'echo held; cat >/dev/null', name], {
    env: { ...process.env, FOOTBAG_HEAVY_JOB_SMALL_MB: smallMb === null ? undefined : String(smallMb) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  await new Promise<void>((done, fail) => {
    holder.stdout.once('data', () => done());
    holder.once('error', fail);
    holder.once('exit', (code) => fail(new Error(`The heavy-job slot could not be taken (exit ${code}).`)));
  });
  let released = false;
  holder.once('exit', () => {
    if (released) return;
    process.stderr.write('[heavy-job] this test run reached its time limit and lost the slot; stopping it\n');
    process.exit(1);
  });
  // Everything the run starts is part of this one job.
  process.env.FOOTBAG_HEAVY_JOB_HELD = '1';
  return () => {
    released = true;
    delete process.env.FOOTBAG_HEAVY_JOB_HELD;
    holder.stdin.end();
  };
}
