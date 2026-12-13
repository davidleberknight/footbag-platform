/**
 * scripts/verify-alarm-inventory.sh: the read that closes the readiness
 * sitting's alarm proofs. "Every alarm is back to OK" is only as good as the
 * list it is read against: an alarm never created, a family member past the
 * first, an alarm created by hand, or one the proof table does not cover would
 * each pass a count of alarms in ALARM. Each refusal sits beside a run the same
 * guard lets through.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/verify-alarm-inventory.sh');

let work: string;
let bin: string;
let st: string;

const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

const arn = (region: string, name: string) => `arn:aws:cloudwatch:${region}:111111111111:alarm:${name}`;

/** A state as `terraform show -json` gives it: no provider alias, a region only in the ARN. */
function state(alarms: Array<[string, string]>): string {
  return JSON.stringify({
    format_version: '1.0',
    values: {
      root_module: {
        resources: [
          ...alarms.map(([region, name], i) => ({
            address: `aws_cloudwatch_metric_alarm.a${i}`,
            mode: 'managed',
            type: 'aws_cloudwatch_metric_alarm',
            name: `a${i}`,
            provider_name: 'registry.terraform.io/hashicorp/aws',
            values: { alarm_name: name, arn: arn(region, name) },
          })),
          {
            address: 'aws_sns_topic.alarms',
            mode: 'managed',
            type: 'aws_sns_topic',
            name: 'alarms',
            values: { name: 'footbag-production-alarms', arn: 'arn:aws:sns:us-east-1:111111111111:footbag-production-alarms' },
          },
        ],
      },
    },
  });
}

const EAST = 'us-east-1';
const WEST = 'us-west-2';
const SITE = 'footbag-production-site-unavailable';
const WEB = 'footbag-production-container-unhealthy-web';
const IMAGE = 'footbag-production-container-unhealthy-image';
const BACKLOG = 'footbag-production-media-replication-backlog';
const DECLARED: Array<[string, string]> = [
  [EAST, SITE],
  [EAST, WEB],
  [EAST, IMAGE],
  [WEST, BACKLOG],
];
/** describe-alarms text lines, "name<TAB>state". */
const live = (...rows: Array<[string, string]>) => rows.map(([n, s]) => `${n}\\t${s}\\n`).join('');
const ALL_OK_EAST = live([SITE, 'OK'], [WEB, 'OK'], [IMAGE, 'OK']);
const ALL_OK_WEST = live([BACKLOG, 'OK']);

beforeEach(() => {
  work = createScratchDir('verify-alarm-inventory');
  bin = join(work, 'bin');
  st = join(work, 'state');
  mkdirSync(bin);
  mkdirSync(st);
  writeFileSync(join(st, 'state.json'), state(DECLARED));
  // EAST and WEST: successive describe-alarms answers for each region, split
  // on "~", the last repeating.
  exe(join(bin, 'aws'), [
    `S=${JSON.stringify(st)}`,
    'echo "aws $*" >> "$S/calls.log"',
    'case "$1 $2" in',
    '  "cloudwatch describe-alarms")',
    '    [[ -n "${LIST_FAIL:-}" ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }',
    '    [[ " $* " == *" --alarm-name-prefix footbag-production- "* ]] || { echo "unexpected prefix" >&2; exit 2; }',
    '    if [[ " $* " == *" --region us-west-2 "* ]]; then r=WEST; else r=EAST; fi',
    '    n="$(cat "$S/$r-calls" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$S/$r-calls"',
    '    IFS="~" read -r -a answers <<<"${!r-}"',
    '    if (( ${#answers[@]} )); then printf "%b" "${answers[$n]:-${answers[-1]}}"; fi ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ]);
  exe(join(bin, 'terraform'), [
    `S=${JSON.stringify(st)}`,
    '[[ -n "${TF_FAIL:-}" ]] && { echo "Error: No valid credential sources found" >&2; exit 1; }',
    '[[ "$*" == *"terraform/production show -json"* ]] || { echo "unexpected terraform $*" >&2; exit 2; }',
    'cat "$S/state.json"',
  ]);
  exe(join(bin, 'identity'), ["printf '%s\\n' 'arn:aws:iam::111111111111:user/footbag-operator'"]);
});

afterEach(() => removeScratch(work));

function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  // Each run reads its answers from the first, as a fresh account would.
  for (const r of ['EAST', 'WEST']) rmSync(join(st, `${r}-calls`), { force: true });
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      VERIFY_ALARM_INVENTORY_AWS_BIN: join(bin, 'aws'),
      VERIFY_ALARM_INVENTORY_TERRAFORM_BIN: join(bin, 'terraform'),
      VERIFY_ALARM_INVENTORY_POLL_SECS: '0',
      AWS_PROFILE: 'stub-profile',
      AWS_IDENTITY_BIN: join(bin, 'identity'),
      AWS_PROFILE_BIN: join(bin, 'identity'),
      EAST: ALL_OK_EAST,
      WEST: ALL_OK_WEST,
      ...extra,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

describe('the target', () => {
  it('reads only production, whose alarms the proof table covers', () => {
    // Defect caught: a staging read judged against production's table.
    for (const args of [[], ['--target', 'staging']]) {
      const res = run(args);
      expect(res.status, args.join(' ')).toBe(2);
      expect(read(join(st, 'calls.log'))).toBe('');
    }
    const ok = run(['--target', 'production']);
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/Terraform declares 4 alarm\(s\); CloudWatch holds 4/);
    expect(ok.out).toMatch(/all 4 footbag-production- alarms read OK/);
  });
});

describe('the lists compared', () => {
  it('fails on a family member Terraform declares that CloudWatch does not hold', () => {
    // Defect caught: "all OK" read over the alarms that exist, passing a for_each
    // family whose later members were never created.
    const res = run(['--target', 'production'], { EAST: live([SITE, 'OK'], [WEB, 'OK']) });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`${IMAGE} \\(us-east-1\\) is declared in Terraform but CloudWatch does not hold it`));
  });

  it('fails on an alarm CloudWatch holds that Terraform does not declare', () => {
    // Defect caught: a hand-made alarm no one maintains passing as part of the estate.
    const res = run(['--target', 'production'], { EAST: ALL_OK_EAST + live(['footbag-production-hand-made', 'OK']) });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/footbag-production-hand-made \(us-east-1\) is in CloudWatch but Terraform does not declare it/);
  });

  it('compares each alarm in the region its ARN names', () => {
    // Defect caught: a backup-region alarm looked for in the primary region,
    // reading as missing there and present nowhere.
    const res = run(['--target', 'production'], { EAST: ALL_OK_EAST + live([BACKLOG, 'OK']), WEST: '' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`${BACKLOG} \\(us-west-2\\) is declared in Terraform but CloudWatch does not hold it`));
    expect(res.out).toMatch(new RegExp(`${BACKLOG} \\(us-east-1\\) is in CloudWatch but Terraform does not declare it`));
  });

  it('fails on a declared alarm with no proof row', () => {
    // Defect caught: an alarm added to the tree that no step of the sitting proves.
    const name = 'footbag-production-unproved';
    writeFileSync(join(st, 'state.json'), state([...DECLARED, [EAST, name]]));
    const res = run(['--target', 'production'], { EAST: ALL_OK_EAST + live([name, 'OK']) });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`${name} has 0 rows in the proof table, not one`));
  });

  it('fails on an alarm two proof rows match', () => {
    // Defect caught: a table that drifted so a family row and a named row both
    // claim one alarm, leaving which step proves it ambiguous.
    const table = join(st, 'proofs.tsv');
    const real = readFileSync(join(process.cwd(), 'scripts/lib/alarm-proofs.tsv'), 'utf-8');
    writeFileSync(table, `${real}footbag-production-container-unhealthy-*\tus-east-1\tnotified\tp94g p94i\ta second row\n`);
    const res = run(['--target', 'production'], { EAST: ALL_OK_EAST, VERIFY_ALARM_INVENTORY_TABLE: table });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`${WEB} has 2 rows in the proof table, not one`));
  });

  it('fails on a proof row that names another region', () => {
    // Defect caught: a proof the sitting looks for in the wrong region's history.
    writeFileSync(join(st, 'state.json'), state([[WEST, SITE], [EAST, WEB], [EAST, IMAGE], [WEST, BACKLOG]]));
    const res = run(['--target', 'production'], { EAST: live([WEB, 'OK'], [IMAGE, 'OK']), WEST: live([SITE, 'OK'], [BACKLOG, 'OK']) });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`${SITE}'s proof row names us-east-1, but Terraform declares it in us-west-2`));
  });
});

describe('every alarm OK', () => {
  it('fails on each alarm not OK, a family member included', () => {
    // Defect caught: one member of a family left in ALARM after a proof, unseen
    // because the family's first member reads OK.
    const res = run(['--target', 'production'], { EAST: live([SITE, 'OK'], [WEB, 'OK'], [IMAGE, 'ALARM']) });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(new RegExp(`${IMAGE} \\(us-east-1\\) reads ALARM, not OK`));
    expect(res.out).not.toMatch(new RegExp(`${WEB} \\(us-east-1\\) reads`));
  });

  it('waits for an alarm still clearing, and fails one that never does', () => {
    // Defect caught: a proof judged while its own alarm is mid-clear, or a wait
    // that ends on the first read.
    const clearing = live([SITE, 'ALARM'], [WEB, 'OK'], [IMAGE, 'OK']) + '~' + ALL_OK_EAST;
    const cleared = run(['--target', 'production', '--wait-minutes', '1'], { EAST: clearing });
    expect(cleared.status, cleared.out).toBe(0);

    const once = run(['--target', 'production'], { EAST: clearing });
    expect(once.status).toBe(1);
    expect(once.out).toMatch(new RegExp(`${SITE} \\(us-east-1\\) reads ALARM, not OK`));
  });
});

describe('unread state', () => {
  it.each([
    ['a state Terraform cannot read', { TF_FAIL: '1' }, /could not read the production Terraform state: Error: No valid credential sources found/],
    ['an alarm listing refused', { LIST_FAIL: '1' }, /the us-east-1 alarms could not be listed: An error occurred \(Throttling\)/],
  ])('refuses %s rather than passing it', (_label, env, said) => {
    // Defect caught: an unread estate taken as a clean one.
    const res = run(['--target', 'production'], env);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(said);
  });

  it('refuses a poll interval that is not a whole number, as a usage error', () => {
    // Defect caught: a mistyped tunable reads as a failed inventory (exit 1).
    const res = run(['--target', 'production'], { VERIFY_ALARM_INVENTORY_POLL_SECS: 'soon' });
    expect(res.status).toBe(2);
    expect(res.out).toMatch(/the poll interval must be a whole number of seconds/);
  });

  it('refuses a state that declares no alarm', () => {
    // Defect caught: a tree never applied reading as "nothing missing".
    writeFileSync(join(st, 'state.json'), state([]));
    const res = run(['--target', 'production'], { EAST: '', WEST: '' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/declares no alarm: the tree has not been applied/);
  });
});
