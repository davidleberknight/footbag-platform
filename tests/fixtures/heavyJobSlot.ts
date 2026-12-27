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

/** Waits for the slot and returns the function that gives it back. */
export async function takeHeavyJobSlot(): Promise<() => void> {
  if (process.env.CI || process.env.FOOTBAG_HEAVY_JOB_HELD) return () => {};
  // The last argument changes nothing the shell does: it names this run to a job
  // that has to wait for it.
  const name = `vitest ${process.argv.slice(2).join(' ')}`;
  const holder = spawn('bash', [HEAVY_JOB, 'sh', '-c', 'echo held; cat >/dev/null', name], {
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
