/**
 * scripts/preserve-host-evidence.sh: the first step of a suspected compromise,
 * preserving the host's disk and its logs before anything is touched, from
 * outside the host. What these pin: the snapshot starts before the logs are
 * read; every log group under the target's prefix is exported with a manifest
 * of counts and checksums; a refused group or a failed snapshot is an error
 * while the rest still runs; nothing ever connects to the host; and the
 * refusals of a missing target and of an output directory that exists, is
 * relative, or sits inside the repository.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { isoFromNow } from '../fixtures/clock';

const REPO = process.cwd();
const SCRIPT = join(REPO, 'scripts/preserve-host-evidence.sh');
const INSTANCE = 'footbag-production-web-r202611231837';

let work: string;
let bin: string;
let callLog: string;

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

beforeEach(() => {
  work = createScratchDir('preserve-host-evidence');
  bin = join(work, 'bin');
  callLog = join(work, 'calls.log');
  mkdirSync(bin);
  // LOG_GROUPS: the log group names, tab-separated as text output prints them
  // (not GROUPS, which bash itself defines).
  // DENY_GROUP refuses one group's export; SNAP_FAIL refuses the snapshot;
  // SNAP_STATE is what the snapshot read reports.
  exe(join(bin, 'aws'), [
    `echo "aws $*" >> ${JSON.stringify(callLog)}`,
    'arg() { local want="$1"; shift; while [[ $# -gt 0 ]]; do [[ "$1" == "$want" ]] && { echo "$2"; return; }; shift; done; }',
    'case "$1 $2" in',
    '  "lightsail create-instance-snapshot")',
    '    [[ -n "${SNAP_FAIL:-}" ]] && { echo "An error occurred (OperationFailureException) when calling the CreateInstanceSnapshot operation: stand-in" >&2; exit 254; }',
    `    [[ "$(arg --instance-name "$@")" == ${JSON.stringify(INSTANCE)} ]] || { echo "wrong instance" >&2; exit 254; }`,
    '    echo "{}" ;;',
    '  "lightsail get-instance-snapshot")',
    `    if [[ -n "\${SNAP_MISSING:-}" || -e ${JSON.stringify(join(work, 'deleted'))} ]]; then echo "An error occurred (NotFoundException) when calling the GetInstanceSnapshot operation: The InstanceSnapshot does not exist." >&2; exit 254; fi`,
    `    printf "%s\\t%s\\n" "\${SNAP_STATE:-available}" ${JSON.stringify(isoFromNow(-60_000))} ;;`,
    '  "lightsail delete-instance-snapshot")',
    '    [[ -n "${DELETE_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the DeleteInstanceSnapshot operation: stand-in" >&2; exit 254; }',
    `    [[ -n "\${DELETE_IGNORED:-}" ]] || : > ${JSON.stringify(join(work, 'deleted'))}`,
    '    echo "{}" ;;',
    '  "logs describe-log-groups")',
    '    [[ "$(arg --log-group-name-prefix "$@")" == "/footbag/production/" ]] || { echo None; exit 0; }',
    '    printf "%b\\n" "${LOG_GROUPS-/footbag/production/nginx\\t/footbag/production/web}" ;;',
    '  "logs filter-log-events")',
    '    g="$(arg --log-group-name "$@")"',
    '    [[ "$g" == "${DENY_GROUP:-none}" ]] && { echo "An error occurred (AccessDeniedException) when calling the FilterLogEvents operation: stand-in" >&2; exit 254; }',
    '    s="$(arg --start-time "$@")"; e="$(arg --end-time "$@")"',
    '    echo "$g $s $e" >> "${WINDOW_LOG:-/dev/null}"',
    '    printf \'[[1796731200000, "s1", "%s line one"], [1796731201000, "s1", "%s line two"]]\\n\' "$g" "$g" ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ]);
  exe(join(bin, 'terraform'), [
    `[[ "$*" == *"output -raw lightsail_instance_name"* ]] && { printf %s ${JSON.stringify(INSTANCE)}; exit 0; }`,
    'exit 1',
  ]);
  exe(join(bin, 'identity'), ["printf '%s\\n' 'arn:aws:iam::111111111111:user/footbag-operator'"]);
  // Any attempt to reach the host is recorded.
  exe(join(bin, 'ssh'), [`echo "ssh $*" >> ${JSON.stringify(callLog)}`, 'exit 255']);
});

afterEach(() => removeScratch(work));

const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : []);

function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      PRESERVE_HOST_EVIDENCE_AWS_BIN: join(bin, 'aws'),
      PRESERVE_HOST_EVIDENCE_TERRAFORM_BIN: join(bin, 'terraform'),
      PRESERVE_HOST_EVIDENCE_POLL_SECS: '0',
      FOOTBAG_HOST_SSH_BIN: join(bin, 'ssh'),
      AWS_PROFILE: 'stub-profile',
      AWS_IDENTITY_BIN: join(bin, 'identity'),
      AWS_PROFILE_BIN: join(bin, 'identity'),
      ...extra,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

describe('preserving a host', () => {
  it('starts the snapshot first, exports each log group with a manifest, and never reaches the host', () => {
    // Defect caught: the disk snapshotted after the logs were read, or not at
    // all; a group silently left out; an export no one can later show is
    // unchanged; or a login to the host under suspicion.
    const out = join(work, 'incident');
    const res = run(['--target', 'production', '--out', out]);
    expect(res.status, res.out).toBe(0);

    const c = calls();
    expect(c.findIndex((l) => l.includes('create-instance-snapshot')))
      .toBeLessThan(c.findIndex((l) => l.includes('filter-log-events')));
    expect(c.some((l) => l.startsWith('ssh '))).toBe(false);

    const files = ['footbag_production_nginx.json', 'footbag_production_web.json'];
    const manifest = readFileSync(join(out, 'MANIFEST.txt'), 'utf8');
    for (const f of files) {
      const body = readFileSync(join(out, f));
      expect(JSON.parse(body.toString())).toHaveLength(2);
      const sha = createHash('sha256').update(body).digest('hex');
      expect(manifest).toContain(`| 2 | ${sha} | ${f}`);
    }
    expect(manifest).toMatch(/snapshot: footbag-production-evidence-\d{8}T\d{6}Z \(available\)/);
    // The export holds personal data: readable by the operator alone.
    expect(statSync(out).mode & 0o077).toBe(0);
    expect(statSync(join(out, files[0])).mode & 0o077).toBe(0);
  });

  it('exports the hours asked for, seventy-two by default', () => {
    const windows = join(work, 'windows.log');
    run(['--target', 'production', '--out', join(work, 'a')], { WINDOW_LOG: windows });
    run(['--target', 'production', '--out', join(work, 'b'), '--hours', '1'], { WINDOW_LOG: windows });
    const spans = readFileSync(windows, 'utf8').trim().split('\n')
      .map((l) => l.split(' ')).map(([, s, e]) => Number(e) - Number(s));
    expect(spans).toEqual([72 * 3600_000, 72 * 3600_000, 3600_000, 3600_000]);
  });

  it('reports a group it could not export with the reason, and still exports the rest', () => {
    // Defect caught: an unread group taken as an empty one, so the log that
    // shows the intrusion is the one missing from the evidence.
    const out = join(work, 'incident');
    const res = run(['--target', 'production', '--out', out], { DENY_GROUP: '/footbag/production/nginx' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/could not export \/footbag\/production\/nginx: .*AccessDeniedException/);
    expect(existsSync(join(out, 'footbag_production_web.json'))).toBe(true);
    expect(readFileSync(join(out, 'MANIFEST.txt'), 'utf8')).not.toContain('nginx.json');
  });

  it('fails when no log group exists to export', () => {
    const res = run(['--target', 'production', '--out', join(work, 'incident')], { LOG_GROUPS: 'None' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/no log group under \/footbag\/production\/ was exported/);
  });

  it('stops before anything else when Lightsail will not start the snapshot', () => {
    const out = join(work, 'incident');
    const res = run(['--target', 'production', '--out', out], { SNAP_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/refused the snapshot .*OperationFailureException/);
    expect(existsSync(out)).toBe(false);
  });

  it('makes the folder the export goes in, when it is not there yet', () => {
    // Defect caught: an incident's first step refused because nobody had made
    // the folder beforehand, so nothing is preserved.
    const out = join(work, 'not-there-yet', 'incident');
    const res = run(['--target', 'production', '--out', out]);
    expect(res.status, res.out).toBe(0);
    expect(existsSync(join(out, 'MANIFEST.txt'))).toBe(true);
    expect(statSync(join(work, 'not-there-yet')).mode & 0o077).toBe(0);
  });

  it('fails a snapshot that ends in error, keeping the logs it exported', () => {
    const out = join(work, 'incident');
    const res = run(['--target', 'production', '--out', out], { SNAP_STATE: 'error' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/is 'error', not complete/);
    expect(existsSync(join(out, 'footbag_production_web.json'))).toBe(true);
  });
});

describe('refusals, each before anything is started', () => {
  it.each([
    ['no target', ['--out', '/nonexistent/incident'], /target/i],
    ['no --out', ['--target', 'production'], /--out is required/],
    ['a relative --out', ['--target', 'production', '--out', 'incident'], /--out must be an absolute path/],
    ['an --out inside the repository', ['--target', 'production', '--out', join(process.cwd(), 'evidence-here')], /inside this repository/],
    ['--hours of zero', ['--target', 'production', '--out', '/nonexistent/incident', '--hours', '0'], /--hours must be a whole number above 0/],
    ['a flag with no value', ['--target', 'production', '--out'], /--out requires a value/],
  ])('refuses %s', (_label, args, said) => {
    const res = run(args as string[]);
    expect(res.status).toBe(2);
    expect(res.out).toMatch(said);
    expect(calls()).toEqual([]);
  });

  it('refuses a poll interval that is not a whole number, as a usage error', () => {
    // Defect caught: a mistyped tunable reads as a failed preservation (exit 1).
    const res = run(['--target', 'production', '--out', '/nonexistent/incident'], { PRESERVE_HOST_EVIDENCE_POLL_SECS: 'soon' });
    expect(res.status).toBe(2);
    expect(res.out).toMatch(/the poll interval must be a whole number of seconds/);
    expect(calls()).toEqual([]);
  });

  it('refuses an --out that already exists, and lets a new one through', () => {
    const existing = join(work, 'already');
    mkdirSync(existing);
    const res = run(['--target', 'production', '--out', existing]);
    expect(res.status).toBe(2);
    expect(res.out).toMatch(/already exists/);
    expect(calls()).toEqual([]);
    expect(run(['--target', 'production', '--out', join(work, 'fresh')]).status).toBe(0);
  });

  it('says on stderr that a stand-in is in use', () => {
    const res = run(['--target', 'production', '--out', join(work, 'incident')]);
    expect(res.out).toMatch(/SYNTHETIC: PRESERVE_HOST_EVIDENCE_AWS_BIN=/);
  });
});

describe('deleting an evidence snapshot a drill left', () => {
  const STAGING_SNAP = 'footbag-staging-evidence-20261212T084355Z';
  const PROD_SNAP = 'footbag-production-evidence-20261212T084355Z';
  const deletes = () => calls().filter((l) => l.includes('delete-instance-snapshot'));

  it('deletes the named staging evidence snapshot and reads back that it is gone', () => {
    // Defect caught: a drill's duplicate snapshot billed forever because the
    // delete never ran, or reported deleted while Lightsail still holds it.
    const res = run(['--target', 'staging', '--delete-snapshot', STAGING_SNAP, '--yes']);
    expect(res.status, res.out).toBe(0);
    expect(deletes()).toEqual([expect.stringContaining(`--instance-snapshot-name ${STAGING_SNAP}`)]);
    expect(res.out).toContain(`snapshot ${STAGING_SNAP} is deleted`);
  });

  it('reports an error when the snapshot still reads back after the delete', () => {
    // Defect caught: a delete Lightsail accepted but did not carry out
    // reported done, so nobody looks again at a snapshot that is still billed.
    const res = run(['--target', 'staging', '--delete-snapshot', STAGING_SNAP, '--yes'],
      { DELETE_IGNORED: '1', PRESERVE_HOST_EVIDENCE_DELETE_WAIT_SECS: '0' });
    expect(res.status).toBe(1);
    expect(res.out).toContain(`${STAGING_SNAP} still reads back`);
  });

  it('refuses a delete wait that is not a whole number before deleting anything', () => {
    // Defect caught: a mistyped tunable reads as a failed delete (exit 1).
    const res = run(['--target', 'staging', '--delete-snapshot', STAGING_SNAP, '--yes'],
      { PRESERVE_HOST_EVIDENCE_DELETE_WAIT_SECS: 'soon' });
    expect(res.status).toBe(2);
    expect(res.out).toMatch(/the delete wait must be a whole number of seconds/);
    expect(deletes()).toEqual([]);
  });

  it('reports the refusal Lightsail gives the delete', () => {
    // Defect caught: a refused delete reported as done.
    const res = run(['--target', 'staging', '--delete-snapshot', STAGING_SNAP, '--yes'], { DELETE_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/AccessDeniedException/);
  });

  it.each([
    ['another target\'s snapshot', ['--target', 'staging', '--delete-snapshot', PROD_SNAP, '--yes'], /not an evidence snapshot of staging/],
    ['a snapshot that is not an evidence snapshot', ['--target', 'staging', '--delete-snapshot', 'footbag-staging-pre-replace-20261212T084355Z', '--yes'], /not an evidence snapshot of staging/],
    ['--yes for production', ['--target', 'production', '--delete-snapshot', PROD_SNAP, '--yes'], /--yes is refused for production/],
    ['--out beside a delete', ['--target', 'staging', '--delete-snapshot', STAGING_SNAP, '--out', '/nonexistent/x'], /--delete-snapshot takes no --out or --hours/],
    ['--yes without a delete', ['--target', 'staging', '--out', '/nonexistent/x', '--yes'], /--yes is read only with --delete-snapshot/],
  ])('refuses %s, touching nothing', (_label, args, said) => {
    // Defect caught: a production incident's evidence, or a snapshot that is
    // not evidence at all, deleted by a run that should never have reached it.
    const res = run(args as string[]);
    expect(res.status).toBe(2);
    expect(res.out).toMatch(said);
    expect(calls()).toEqual([]);
  });

  it('refuses a snapshot that does not exist, deleting nothing', () => {
    // Defect caught: a mistyped name reported as deleted.
    const res = run(['--target', 'staging', '--delete-snapshot', STAGING_SNAP, '--yes'], { SNAP_MISSING: '1' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/does not exist/);
    expect(deletes()).toEqual([]);
  });

  it('asks for APPLY at a terminal on production and deletes nothing without one', () => {
    // Defect caught: a production evidence snapshot deleted by an unattended
    // run, with no person confirming it.
    const res = run(['--target', 'production', '--delete-snapshot', PROD_SNAP]);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/no terminal to confirm on/);
    expect(deletes()).toEqual([]);
  });
});
