/**
 * Every production alarm has a proof before go-live.
 *
 * The readiness sitting proves each alarm either by making its real trigger
 * happen or by setting its state, with the reason its trigger is not harmless.
 * The proof table is the list the sitting's inventory read checks the live
 * account against. An alarm added to Terraform with no row in it is never
 * proved and is refused by that read only on the day of the sitting; a row
 * left behind for an alarm Terraform no longer declares hides that the
 * table has drifted. Both are caught here, from the Terraform text and the
 * table, two lists written independently.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { hclBlocks, onProvider } from '../fixtures/hclBlocks';

const TREE = resolve(__dirname, '../../terraform/production');
const TABLE = resolve(__dirname, '../../scripts/lib/alarm-proofs.tsv');
const PREFIX = 'footbag-production';

const sources = readdirSync(TREE)
  .filter((f) => f.endsWith('.tf'))
  .map((f) => readFileSync(resolve(TREE, f), 'utf8'));
const allText = sources.join('\n');

/** The lines of `<name> = <expression>`: its own line, then every line
 * indented deeper than it. The tree is held to `terraform fmt`, so indentation
 * bounds the expression where brace counting cannot: the audit patterns carry
 * braces and quotes inside interpolations. */
function localExpression(name: string): string[] {
  const lines = allText.split('\n');
  const at = lines.findIndex((l) => new RegExp(`^\\s*${name}\\s*=`).test(l));
  if (at < 0) throw new Error(`no local named ${name}`);
  const indent = lines[at].search(/\S/);
  const out = [lines[at].replace(new RegExp(`^\\s*${name}\\s*=`), '')];
  for (let i = at + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && lines[i].search(/\S/) <= indent) break;
    out.push(lines[i]);
  }
  return out;
}

/** The keys of a map local: the `key = {` lines at the shallowest indent
 * holding any, across every map a merge or conditional combines. */
function mapKeys(name: string): string[] {
  const found = localExpression(name)
    .map((l) => l.match(/^(\s*)"?([a-z][a-z0-9_-]*)"?\s*=\s*\{\s*$/))
    .filter((m): m is RegExpMatchArray => m !== null);
  const top = Math.min(...found.map((m) => m[1].length));
  return found.filter((m) => m[1].length === top).map((m) => m[2]);
}

/** The strings of a list local, following one `local.x` reference. */
function listItems(name: string): string[] {
  const expr = localExpression(name).join('\n').trim();
  const ref = expr.match(/^local\.(\w+)$/);
  if (ref) return listItems(ref[1]);
  return [...expr.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

interface Declared {
  name: string;
  region: string;
}

/** Every alarm the tree can create, each for_each expanded over its local. */
function declaredAlarms(): Declared[] {
  const out: Declared[] = [];
  for (const src of sources) {
    for (const b of hclBlocks(src, 'resource').filter((x) => x.type === 'aws_cloudwatch_metric_alarm')) {
      const nameExpr = b.body.match(/^\s*alarm_name\s*=\s*"([^"]+)"/m)?.[1];
      if (!nameExpr) throw new Error(`${b.name}: no literal alarm_name`);
      const region = onProvider(b, 'aws.us_west_2') ? 'us-west-2' : 'us-east-1';
      const forEach = b.body.match(/^\s*for_each\s*=\s*(.+)$/m)?.[1];
      let keys: string[] = [''];
      if (forEach) {
        const local = forEach.match(/local\.(\w+)/)?.[1];
        if (!local) throw new Error(`${b.name}: for_each names no local`);
        keys = /toset\(/.test(forEach) ? listItems(local) : mapKeys(local);
        if (keys.length === 0) throw new Error(`${b.name}: local.${local} expanded to nothing`);
      }
      for (const key of keys) {
        out.push({
          name: nameExpr.replace('${local.prefix}', PREFIX).replace('${each.key}', key),
          region,
        });
      }
    }
  }
  return out;
}

interface Row {
  pattern: string;
  region: string;
  proof: string;
  steps: string;
  reason: string;
}

const rows: Row[] = readFileSync(TABLE, 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '' && !l.startsWith('#'))
  .map((l) => {
    const [pattern, region, proof, steps, reason] = l.split('\t');
    return { pattern, region, proof, steps, reason };
  });

const matches = (row: Row, name: string) =>
  row.pattern.endsWith('*') ? name.startsWith(row.pattern.slice(0, -1)) : name === row.pattern;

describe('production alarm proofs', () => {
  const declared = declaredAlarms();

  it('expands every for_each family to its real members', () => {
    // Defect caught: an expansion that reads no keys, so a family of alarms
    // drops out of the comparison and "every alarm has a row" passes over it.
    const names = declared.map((d) => d.name);
    for (const expected of [
      `${PREFIX}-media-replication-failed`,
      `${PREFIX}-archive-cold-copy-replication-backlog`,
      `${PREFIX}-console-login-without-mfa`,
      `${PREFIX}-host-key-off-host-staging-source-profile`,
      `${PREFIX}-container-unhealthy-image`,
      `${PREFIX}-container-oom-web`,
    ]) {
      expect(names, expected).toContain(expected);
    }
  });

  it('gives every alarm the tree declares exactly one row, in its own region', () => {
    // Defect caught: an alarm added to Terraform that no step of the sitting
    // proves, or one matched by two rows that disagree on how it is proved.
    const problems: string[] = [];
    for (const d of declared) {
      const hits = rows.filter((r) => matches(r, d.name));
      if (hits.length !== 1) problems.push(`${d.name}: ${hits.length} rows`);
      else if (hits[0].region !== d.region) problems.push(`${d.name}: row says ${hits[0].region}, tree says ${d.region}`);
    }
    expect(problems).toEqual([]);
  });

  it('keeps no row that matches no alarm the tree declares', () => {
    // Defect caught: a row for an alarm since removed, which lets the table
    // read as complete while it describes an estate that no longer exists.
    const stale = rows.filter((r) => !declared.some((d) => matches(r, d.name))).map((r) => r.pattern);
    expect(stale).toEqual([]);
  });

  it('states how each row is proved, and why for every alarm not forced', () => {
    // Defect caught: an alarm listed with no proof step, or set by hand with
    // no reason recorded for not making its trigger happen.
    for (const r of rows) {
      expect(['forced', 'notified', 'absent-pre-dns'], r.pattern).toContain(r.proof);
      if (r.proof !== 'absent-pre-dns') expect(r.steps, r.pattern).toMatch(/^p\d+[a-z0-9]*( p\d+[a-z0-9]*)*$/);
      if (r.proof === 'forced') expect(r.reason, r.pattern).toBe('-');
      else expect(r.reason.length, r.pattern).toBeGreaterThan(20);
    }
  });
});
