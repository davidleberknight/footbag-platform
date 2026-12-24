/**
 * Builds the public snapshot: the database a developer runs the site on after
 * launch, holding the public content and no member's data.
 *
 * It is an extract of a fresh copy of production, made before the synthetic
 * personas are added, of what an anonymous visitor can read on the site plus
 * the configuration a local site needs (design decision "Migrations and
 * Non-production Databases with a Live Production Database", DD §1.18).
 *
 * Owns:
 * - following the public snapshot register table by table and column by column,
 *   and refusing a source whose tables or columns the register does not name
 *   exactly, before anything is written;
 * - refusing a source that is not a stripped copy of production, or one that
 *   personas were already added to, since a tester's content is then in it;
 * - marking the result with its own key, never the copy's, and rebuilding the
 *   tag counts from the media the result holds;
 * - proving the result: integrity and foreign keys clean, the system member the
 *   only account, every left-out table and cleared column empty, and no member
 *   id, credential or payment identifier in any text.
 *
 * Does not own: fetching the source, moving the finished file, applying later
 * migrations or adding the personas.
 *
 * Required patterns:
 * - The connection the database module holds is the fresh file being built. The
 *   source is attached beside it and never written.
 * - The schema is the source's own, so the result sits at production's
 *   migration level.
 * - A refusal names tables, columns and counts only, never a value. Any refusal
 *   throws, and the caller deletes the file.
 *
 * Persistence: writes only the fresh file. Side effects: none; no audit row,
 * because there is no site here for one to describe.
 */
import { randomUUID } from 'node:crypto';
import { productionCopy, systemConfig } from '../db/db';
import {
  PUBLIC_SNAPSHOT_CONFIG_KEY,
  PUBLIC_SNAPSHOT_REGISTER,
  isInSnapshot,
  type SnapshotTable,
} from '../db/publicSnapshotRegister';
import { SEEDED_PERSONA_MEMBER_ID_PREFIX } from '../lib/personaGuards';
import { PRODUCTION_COPY_CONFIG_KEY } from '../lib/productionCopy';
import { hashtagDiscoveryService } from './hashtagDiscoveryService';

export interface PublicSnapshotReport {
  builtAt: string;
  tables: Array<{ table: string; rows: number }>;
}

/** A source or a result the build will not accept, with every reason it found. */
export class PublicSnapshotRefusal extends Error {
  constructor(readonly reasons: string[]) {
    super(`public snapshot refused: ${reasons.join('; ')}`);
    this.name = 'PublicSnapshotRefusal';
  }
}

function columnPlan(entry: SnapshotTable): Array<{ name: string; expression: string }> {
  return [
    ...entry.keep.map((name) => ({ name, expression: `"${name}"` })),
    ...(entry.clear ?? []).map((name) => ({ name, expression: 'NULL' })),
    ...Object.entries(entry.rewrite ?? {}).map(([name, expression]) => ({ name, expression })),
  ];
}

/** Every difference between the source's tables and columns and the register. */
function registerMismatches(sourceTables: string[]): string[] {
  const problems: string[] = [];
  for (const table of Object.keys(PUBLIC_SNAPSHOT_REGISTER)) {
    if (!sourceTables.includes(table)) problems.push(`the register names table ${table}, which the source lacks`);
  }
  for (const table of sourceTables) {
    const entry = PUBLIC_SNAPSHOT_REGISTER[table];
    if (!entry) {
      problems.push(`table ${table} is not in the register`);
      continue;
    }
    if (!isInSnapshot(entry)) continue;
    const named = columnPlan(entry).map((c) => c.name);
    const actual = productionCopy.listSnapshotColumns(table);
    for (const column of actual) {
      if (!named.includes(column)) problems.push(`column ${table}.${column} is not in the register`);
    }
    for (const column of named) {
      if (!actual.includes(column)) problems.push(`the register names ${table}.${column}, which the source lacks`);
    }
  }
  return problems;
}

/**
 * Whether any row of the attached source matches. The database module counts
 * rows of the file being built, so the question is asked as a condition on that
 * file's own catalog, which has rows as soon as its tables exist.
 */
function sourceHas(table: string, condition: string): boolean {
  return productionCopy.countRows('sqlite_master', `EXISTS (SELECT 1 FROM snapshot.${table} WHERE ${condition})`) > 0;
}

function sourceProblems(): string[] {
  const problems: string[] = [];
  if (!sourceHas('system_config', `config_key = '${PRODUCTION_COPY_CONFIG_KEY}'`)) {
    problems.push('the source is not a stripped copy of production: it carries no copy marker');
  }
  if (sourceHas('members', `substr(id, 1, ${SEEDED_PERSONA_MEMBER_ID_PREFIX.length}) = '${SEEDED_PERSONA_MEMBER_ID_PREFIX}'`)) {
    problems.push('the source already holds test personas; build from the copy as it left production');
  }
  return problems;
}

/** The shape the site gives a member's id, wherever it stands in a text. */
const MEMBER_ID = /\bmember_[0-9a-f]{24}\b/g;

/** A password hash, a provider secret or an AWS access key. */
const CREDENTIAL = /\$argon2|\bwhsec_|\b[sr]k_(live|test)_|\bAKIA[0-9A-Z]{16}\b/;

/**
 * A payment-provider identifier inside a text: its type prefix, then a long run
 * holding both a digit and a capital, which no slug or trick name here has.
 */
const PROVIDER_ID =
  /\b(?:acct|ch|cs|cus|dp|du|evt|in|pi|pm|po|price|prod|py|re|seti|sub|txn)_(?:live_|test_)?(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{14,}\b/;

function textProblems(table: string, column: string, systemMemberId: string): string[] {
  const found = new Set<string>();
  for (const { value } of productionCopy.iterateColumn(table, column) as Iterable<{ value: unknown }>) {
    if (typeof value !== 'string') continue;
    if ((value.match(MEMBER_ID) ?? []).some((id) => id !== systemMemberId)) found.add('a member id');
    if (CREDENTIAL.test(value)) found.add('a credential');
    if (PROVIDER_ID.test(value)) found.add('a payment-provider identifier');
  }
  // An id of any other shape is still a member's when the whole value is one.
  const isMemberId = `EXISTS (SELECT 1 FROM snapshot.members m WHERE m.is_system = 0 AND m.id = main."${table}"."${column}")`;
  if (productionCopy.countRows(table, isMemberId) > 0) found.add('a member id');
  return [...found].map((what) => `${table}.${column} holds ${what}`);
}

function resultProblems(): string[] {
  const problems: string[] = [];
  const integrity = productionCopy.integrityCheck();
  if (integrity.length !== 1 || integrity[0] !== 'ok') problems.push(`integrity check: ${integrity.join(', ')}`);
  const broken = productionCopy.foreignKeyViolations();
  if (broken > 0) problems.push(`${broken} foreign-key violation(s)`);

  const others = productionCopy.countRows('members', 'is_system <> 1');
  if (others > 0) problems.push(`${others} member row(s) other than the system member`);
  const system = [...productionCopy.iterateColumn('members', 'id')].map((r) => String(r.value));
  if (system.length - others !== 1) problems.push(`${system.length - others} system member rows, not one`);

  for (const [table, entry] of Object.entries(PUBLIC_SNAPSHOT_REGISTER)) {
    if (!isInSnapshot(entry)) {
      if (productionCopy.countRows(table, null) > 0) problems.push(`table ${table} holds rows`);
      continue;
    }
    for (const column of entry.clear ?? []) {
      if (productionCopy.countNonNull(table, column) > 0) problems.push(`cleared column ${table}.${column} holds values`);
    }
    for (const column of [...entry.keep, ...Object.keys(entry.rewrite ?? {})]) {
      problems.push(...textProblems(table, column, system[0] ?? ''));
    }
  }
  return problems;
}

export const publicSnapshotService = {
  /** Whether the connection's own file holds nothing yet, so a build may fill it. */
  targetIsEmpty(): boolean {
    return productionCopy.countOwnSchemaObjects() === 0;
  },

  /**
   * Build the snapshot into the connection's own, empty file from the copy of
   * production at `sourcePath`. Throws PublicSnapshotRefusal, with every
   * reason, when the target is not empty, the source is the wrong database, the
   * source and the register disagree, or the result fails any check.
   */
  buildFromCopy(sourcePath: string, now: Date = new Date()): PublicSnapshotReport {
    if (!this.targetIsEmpty()) {
      throw new PublicSnapshotRefusal(['the file the snapshot is built into already holds a schema']);
    }
    productionCopy.attachSnapshot(sourcePath);
    try {
      const objects = productionCopy.listSnapshotObjects();
      const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);
      const mismatches = registerMismatches(tables);
      if (mismatches.length > 0) throw new PublicSnapshotRefusal(mismatches);

      const builtAt = now.toISOString();
      productionCopy.registerSnapshotFunctions();
      productionCopy.setForeignKeys(false);
      productionCopy.inOneTransaction(() => {
        for (const object of objects) if (object.type === 'table') productionCopy.createObject(object.sql);
        const refused = sourceProblems();
        if (refused.length > 0) throw new PublicSnapshotRefusal(refused);
        for (const table of tables) {
          const entry = PUBLIC_SNAPSHOT_REGISTER[table];
          if (isInSnapshot(entry)) productionCopy.copyTable(table, columnPlan(entry), entry.rows);
        }
        for (const object of objects) if (object.type !== 'table') productionCopy.createObject(object.sql);
        systemConfig.insert.run(
          `config_public_snapshot_${randomUUID()}`,
          builtAt,
          PUBLIC_SNAPSHOT_CONFIG_KEY,
          JSON.stringify({ built_at: builtAt }),
          builtAt,
          'This database holds public content only, taken from a copy of production',
          null,
        );
      });
      productionCopy.setForeignKeys(true);
      hashtagDiscoveryService.rebuildTagStats();

      const problems = resultProblems();
      if (problems.length > 0) throw new PublicSnapshotRefusal(problems);
      return {
        builtAt,
        tables: tables
          .filter((table) => isInSnapshot(PUBLIC_SNAPSHOT_REGISTER[table]))
          .map((table) => ({ table, rows: productionCopy.countRows(table, null) })),
      };
    } finally {
      productionCopy.detachSnapshot();
    }
  },

  /** Fold the snapshot into one self-contained file once it has passed every check. */
  settle(): void {
    productionCopy.settleToSingleFile();
  },
};
