/**
 * Public snapshot entry point, run on the staging host by the fetch script.
 *
 * Builds the public snapshot from the copy of production at `--source` into
 * this process's own database file, the one `FOOTBAG_DB_PATH` names, which must
 * be new and empty. A refused or failed build deletes that file: a half-built
 * snapshot has passed no check, so nothing may mistake it for a finished one.
 *
 * The script treats anything short of the final "public-snapshot: ok" line as a
 * failed build. It prints table names and row counts only.
 *
 * Usage:
 *   node dist/runPublicSnapshot.js --source <path to a copy of production>
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config/env';
import { logger } from './config/logger';
import { checkpointAndCloseDatabase } from './db/db';
import { PublicSnapshotRefusal, publicSnapshotService } from './services/publicSnapshotService';

export function runPublicSnapshot(argv: string[]): number {
  const at = argv.indexOf('--source');
  const source = at >= 0 ? argv[at + 1] : undefined;
  if (!source) {
    process.stderr.write('public-snapshot: --source <copy of production> is required\n');
    return 2;
  }
  const target = path.resolve(config.dbPath);
  if (path.resolve(source) === target) {
    process.stderr.write('public-snapshot: the snapshot cannot be built into the database it reads\n');
    return 2;
  }
  if (!fs.existsSync(source)) {
    process.stderr.write(`public-snapshot: no database at ${source}\n`);
    return 2;
  }

  // A file that already holds tables is somebody's database, so it is refused
  // here, before the clean-up below could delete it.
  if (!publicSnapshotService.targetIsEmpty()) {
    process.stderr.write('public-snapshot: refused: the file the snapshot is built into already holds a schema\n');
    checkpointAndCloseDatabase();
    return 1;
  }
  let succeeded = false;
  try {
    const report = publicSnapshotService.buildFromCopy(source);
    publicSnapshotService.settle();
    for (const t of report.tables) process.stdout.write(`public-snapshot: ${t.table} ${t.rows}\n`);
    process.stdout.write(`public-snapshot: built at ${report.builtAt}\n`);
    succeeded = true;
  } catch (err) {
    if (err instanceof PublicSnapshotRefusal) {
      for (const reason of err.reasons) process.stderr.write(`public-snapshot: refused: ${reason}\n`);
    } else {
      logger.error('public snapshot failed', { errorClass: err instanceof Error ? err.name : typeof err });
      process.stderr.write(`public-snapshot: failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  } finally {
    checkpointAndCloseDatabase();
    if (!succeeded) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(`${target}${suffix}`, { force: true });
    }
  }
  if (!succeeded) return 1;
  process.stdout.write('public-snapshot: ok\n');
  return 0;
}

if (require.main === module) process.exit(runPublicSnapshot(process.argv.slice(2)));
