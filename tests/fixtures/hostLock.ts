/**
 * Holds a stand-in host's database operation lock from another process while
 * `body` runs, as a restore or a deploy already running on that host would.
 *
 * Use it wherever a script's behaviour depends on the lock being held: the lock
 * is the kernel's, so only a second live process can hold it against the script.
 * `file` is the path the case passes as HOST_DB_LOCK_FILE.
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

/** What the lock file records about the operation holding it. */
export const LOCK_HOLDER = 'database restore, process 4242, started 2026-12-08T10:00:00Z';

export async function whileHostLockHeld<T>(file: string, body: () => T): Promise<T> {
  writeFileSync(file, `${LOCK_HOLDER}\n`);
  const holder = spawn('flock', ['-n', '--no-fork', file, '-c', 'echo held; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', () => resolve());
      holder.once('exit', (code) => reject(new Error(`the holder ended (${code}) before taking the lock`)));
    });
    return body();
  } finally {
    holder.kill('SIGKILL');
  }
}
