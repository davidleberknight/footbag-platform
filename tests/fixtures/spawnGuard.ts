/**
 * Bound every synchronous process spawn a test makes.
 *
 * A synchronous spawn blocks the worker's event loop outright. Vitest's own
 * `testTimeout` is a timer on that loop, so it cannot fire while the loop is
 * frozen: the timeout meant to rescue the run is queued behind the very thing it
 * would interrupt. A spawned command that never returns therefore parks the
 * worker with nothing able to break it, the run reports no failure, and the
 * suite simply stops making progress. That is not theoretical; it stalled a full
 * integration run with zero CPU consumed and no test named.
 *
 * Node's own `timeout` acts beneath the event loop, so it fires even when the
 * loop is blocked, and turns an unbounded hang into an ordinary failure that
 * names the file. `SIGKILL` rather than the default `SIGTERM` because a shell
 * script waiting on input or a lock may ignore a polite signal, and a guard that
 * a hung child can decline to honour is not a guard.
 *
 * The bound ends a hang and judges nothing else. It is far above what any script
 * here needs on an overloaded machine, because a bound a healthy script can reach
 * lets the machine's load decide the verdict. It sits below `testTimeout`, so a
 * hang is reported as the command that hung. Do not lower it for a suite.
 */
import childProcess from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

export const SPAWN_GUARD = {
  timeout: 300_000,
  killSignal: 'SIGKILL' as const,
};

/** The failure a test reports when its child was killed at the bound. */
export function killedAtBound(command: string, timeoutMs: number, output: string): Error {
  return new Error(
    `killed after ${timeoutMs / 1000}s without finishing: ${command}\n` +
      `Nothing it printed is a verdict. Its last output:\n${output.slice(-2_000)}`,
  );
}

/**
 * Makes `spawnSync` throw when a guarded child is killed at its bound.
 *
 * Left alone it returns normally, with a null status and whatever was printed so
 * far, and a suite reads that as the script's own answer: an empty list, a missing
 * closing line, exit 1. `execFileSync` and `execSync` throw by themselves.
 */
export function reportKilledSpawns(): void {
  const original = childProcess.spawnSync as (...args: unknown[]) => SpawnSyncReturns<string | Buffer>;
  const reporting = (...args: unknown[]): SpawnSyncReturns<string | Buffer> => {
    const result = original(...args);
    const options = (Array.isArray(args[1]) ? args[2] : args[2] ?? args[1]) as
      { timeout?: number; killSignal?: unknown } | undefined;
    const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    if (timedOut && options?.killSignal === SPAWN_GUARD.killSignal) {
      const words = [args[0], ...(Array.isArray(args[1]) ? args[1] : [])].map(String).join(' ');
      throw killedAtBound(words.slice(0, 500), options.timeout ?? 0, `${result.stdout ?? ''}${result.stderr ?? ''}`);
    }
    return result;
  };
  childProcess.spawnSync = reporting as unknown as typeof childProcess.spawnSync;
  // Suites import the function by name; this carries the change to that binding.
  syncBuiltinESMExports();
}
