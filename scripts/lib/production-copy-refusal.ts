/**
 * Refusal for a maintainer script that changes rows in a database it is
 * pointed at: it never patches a copy of production.
 *
 * A copy is replaced by a fresh copy, never patched in place, and the copy
 * builder resets the cutover marker, so the cutover guards read a copy as an
 * ordinary pre-cutover database. This check reads the copy row itself. The
 * database is opened read-only, so probing it changes nothing. A database with
 * no system configuration table is not a copy; any other failure to read is
 * refused, because a guess here would land on the unsafe side.
 *
 * The Python and shell scripts reach the same refusal through the shared
 * cutover guard module in this directory.
 */
import BetterSqlite3 from 'better-sqlite3';
import { PRODUCTION_COPY_CONFIG_KEY } from '../../src/lib/productionCopy';

/** Why a script must not write to `dbPath`, or null when it may. */
export function productionCopyRefusal(dbPath: string, scriptName: string): string | null {
  let db: BetterSqlite3.Database;
  try {
    db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true });
  } catch (err) {
    return `${scriptName} could not read whether ${dbPath} is a copy of production (${(err as Error).message}), so it will not write to it.`;
  }
  try {
    const hasTable = db.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'system_config'",
    ).get() as { n: number };
    if (hasTable.n === 0) return null;
    const copies = db.prepare('SELECT COUNT(*) AS n FROM system_config WHERE config_key = ?')
      .get(PRODUCTION_COPY_CONFIG_KEY) as { n: number };
    if (copies.n > 0) {
      return `${scriptName} will not run against ${dbPath}: it is a copy of production, which is replaced by a fresh copy and never patched in place.`;
    }
    return null;
  } catch (err) {
    return `${scriptName} could not read whether ${dbPath} is a copy of production (${(err as Error).message}), so it will not write to it.`;
  } finally {
    db.close();
  }
}
