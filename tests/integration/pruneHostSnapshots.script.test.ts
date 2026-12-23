/**
 * scripts/prune-host-snapshots.sh: deleting the server snapshots taken before a
 * change, thirty days on. Each is a whole copy of a host's disk, member
 * database included. What these pin: nothing is deleted without --apply and a
 * confirmation; only a manual snapshot of the named environment more than
 * thirty days old goes; evidence, another environment's snapshot and one whose
 * age cannot be read all stay; and a listing that failed is never read as none.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { isoHoursAgo } from '../fixtures/clock';

const REPO = process.cwd();
const SCRIPT = join(REPO, 'scripts/prune-host-snapshots.sh');
const WEB = 'footbag-staging-web';
const PAST = 30 * 24 + 1;

let work: string;
let bin: string;

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

beforeEach(() => {
  work = createScratchDir('prune-host-snapshots');
  bin = join(work, 'bin');
  mkdirSync(bin);
  mkdirSync(join(work, 'gone'));
  exe(join(bin, 'aws'), [
    `cd ${JSON.stringify(work)}`,
    'echo "aws $*" >> calls.log',
    'arg() { local want="$1"; shift; while [[ $# -gt 0 ]]; do [[ "$1" == "$want" ]] && { echo "$2"; return; }; shift; done; }',
    'name="$(arg --instance-snapshot-name "$@")"',
    'case "$1 $2" in',
    '  "lightsail get-instance-snapshots")',
    '    [[ -n "${LIST_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the GetInstanceSnapshots operation: stand-in" >&2; exit 254; }',
    '    cat snapshots.tsv ;;',
    '  "lightsail delete-instance-snapshot")',
    '    [[ "$name" == "${DELETE_FAIL:-none}" ]] && { echo "An error occurred (OperationFailureException) when calling the DeleteInstanceSnapshot operation: stand-in" >&2; exit 254; }',
    '    : > "gone/$name"; echo "{}" ;;',
    '  "lightsail get-instance-snapshot")',
    '    [[ -e "gone/$name" ]] && { echo "An error occurred (NotFoundException) when calling the GetInstanceSnapshot operation: The InstanceSnapshot does not exist." >&2; exit 254; }',
    '    echo available ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ]);
  exe(join(bin, 'identity'), ["printf '%s\\n' 'arn:aws:iam::111111111111:user/footbag-operator'"]);
});

afterEach(() => removeScratch(work));

/** What Lightsail lists: name, created, source instance, size in GB. */
function holds(...rows: Array<[name: string, hoursAgo: number | string, from?: string]>): void {
  writeFileSync(join(work, 'snapshots.tsv'), rows
    .map(([name, at, from]) => [name, typeof at === 'number' ? isoHoursAgo(at) : at, from ?? WEB, '40'].join('\t') + '\n').join(''));
}

function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PRUNE_HOST_SNAPSHOTS_AWS_BIN: join(bin, 'aws'),
      PRUNE_HOST_SNAPSHOTS_POLL_SECS: '0',
      AWS_PROFILE: 'stub-profile',
      AWS_IDENTITY_BIN: join(bin, 'identity'),
      AWS_PROFILE_BIN: join(bin, 'identity'),
      ...extra,
    },
    ...SPAWN_GUARD,
  });
  const calls = existsSync(join(work, 'calls.log')) ? readFileSync(join(work, 'calls.log'), 'utf8') : '';
  const deleted = [...calls.matchAll(/delete-instance-snapshot .*--instance-snapshot-name (\S+)/g)].map((m) => m[1]);
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}`, calls, deleted };
}

/** One of everything: four kinds past thirty days, and each reason to stay. */
const DUE = [`${WEB}-pre-step-20261001T000000Z`, `${WEB}-pre-replace-20261001T000000Z`, `${WEB}-pre-restore-20261001T000000Z`, 'before-the-kernel-change'];
const STAYS = ['footbag-staging-evidence-20260101T000000Z', 'incident-Evidence-by-hand', `${WEB}-pre-delete-20261201T000000Z`, 'footbag-production-web-pre-step-20260101T000000Z'];
function estate(): void {
  holds(
    ...DUE.map((n): [string, number] => [n, PAST]),
    [STAYS[0], 9000], [STAYS[1], 9000], [STAYS[2], 30 * 24 - 1],
    [STAYS[3], 9000, 'footbag-production-web'],
  );
}

describe('pruning the snapshots taken before a change', () => {
  it('without --apply lists each with its age and kind, and deletes none', () => {
    // Defect caught: a look at what is there destroying the way back.
    estate();
    const r = run(['--target', 'staging']);
    expect(r.status, r.out).toBe(0);
    expect(r.deleted).toEqual([]);
    for (const [name, kind] of [[DUE[0], 'step'], [DUE[1], 'replacement'], [DUE[2], 'restore'], [STAYS[2], 'restore'], [DUE[3], 'by hand'], [STAYS[0], 'evidence']]) {
      expect(r.out).toMatch(new RegExp(`${name} +\\d+ days +.*${kind}`));
    }
    expect(r.out).not.toContain(STAYS[3]);
  });

  it('with --apply deletes the ones past thirty days, never evidence, and reads back that they are gone', () => {
    // Defect caught: an open incident's evidence, a recent way back or another
    // environment's snapshot deleted; or a whole copy of the member database
    // kept, and billed, for ever.
    estate();
    const r = run(['--target', 'staging', '--apply', '--yes']);
    expect(r.status, r.out).toBe(0);
    expect(r.deleted.sort()).toEqual([...DUE].sort());
    for (const name of DUE) expect(r.calls).toMatch(new RegExp(`get-instance-snapshot .*${name}`));
  });

  it('asks for APPLY at a terminal, and deletes nothing without one', () => {
    // Defect caught: the way back from a change deleted by an unattended run,
    // with nobody saying the change is proven.
    estate();
    const r = run(['--target', 'staging', '--apply']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/no terminal to confirm on/);
    expect(r.deleted).toEqual([]);
  });

  it('reports a delete Lightsail refuses and still deletes the rest', () => {
    estate();
    const r = run(['--target', 'staging', '--apply', '--yes'], { DELETE_FAIL: DUE[0] });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/OperationFailureException/);
    expect(r.deleted).toHaveLength(DUE.length);
  });

  it('keeps a snapshot whose age it cannot read, and says so', () => {
    // Defect caught: a guess at an unreadable date deleting a recent snapshot.
    holds([DUE[0], 'soon']);
    const r = run(['--target', 'staging', '--apply', '--yes']);
    expect(r.status).toBe(1);
    expect(r.out).toContain(DUE[0]);
    expect(r.deleted).toEqual([]);
  });

  it('never reads a listing that failed as an account with no snapshots', () => {
    const r = run(['--target', 'staging'], { LIST_FAIL: '1' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/AccessDeniedException/);
    holds();
    expect(run(['--target', 'staging']).status).toBe(0);
  });

  it.each([
    [[], 'no target'],
    [['--target', 'production', '--apply', '--yes'], '--yes on production'],
    [['--target', 'staging', '--yes'], '--yes with nothing to confirm'],
    [['--target', 'staging', '--days', '1'], 'an unknown flag'],
  ])('refuses %j (%s) before reading anything', (args) => {
    const r = run(args as string[]);
    expect(r.status, r.out).toBe(2);
    expect(r.calls).toBe('');
  });
});
