/**
 * scripts/check-env-health.sh: the read a heavy step waits on. A host whose
 * CPU burst allowance is spent runs at baseline CPU, so a bootstrap, restore or
 * deploy started there crawls and fails; and a critical alarm fired during a
 * long run must stop it rather than sit unread in a mailbox. Each refusal sits
 * beside a reading the same guard lets through, so a script that refuses
 * everything cannot pass.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/check-env-health.sh');
/** A name a restore from snapshot gives the host, so a hard-coded original name is caught. */
const INSTANCE = 'footbag-staging-web-r202611231837';
const CRITICAL = 'arn:aws:sns:us-east-1:111111111111:footbag-staging-alarms,arn:aws:sns:us-east-1:111111111111:footbag-staging-alarms-critical';
const WARNING = 'arn:aws:sns:us-east-1:111111111111:footbag-staging-alarms';

let work: string;
let bin: string;
let st: string;

const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
const calls = () => read(join(st, 'calls.log')).split('\n').filter(Boolean);

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

beforeEach(() => {
  work = createScratchDir('check-env-health');
  bin = join(work, 'bin');
  st = join(work, 'state');
  mkdirSync(bin);
  mkdirSync(st);
  // BURST: the metric lines Lightsail returns as text, "timestamp<TAB>average".
  // ALARMS: successive describe-alarms answers split on "~", the last repeating,
  // each "name<TAB>actions" lines with "\n" between them.
  exe(join(bin, 'aws'), [
    `S=${JSON.stringify(st)}`,
    'echo "aws $*" >> "$S/calls.log"',
    'case "$1 $2" in',
    '  "lightsail get-instance-metric-data")',
    `    [[ " $* " == *" --instance-name ${INSTANCE} "* ]] || { echo "NotFoundException" >&2; exit 254; }`,
    // The two status checks, one reading a minute: 0 passed, 1 failed.
    '    [[ " $* " == *" --metric-name StatusCheckFailed_System "* ]] && { printf "%b" "${SYS_POINTS-2026-12-08T11:59:00Z\\t0.0\\n}"; exit 0; }',
    '    [[ " $* " == *" --metric-name StatusCheckFailed_Instance "* ]] && { printf "%b" "${INST_POINTS-2026-12-08T11:59:00Z\\t0.0\\n}"; exit 0; }',
    '    [[ -n "${BURST_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException)" >&2; exit 254; }',
    '    printf "%b" "${BURST-}" ;;',
    '  "cloudwatch describe-alarms")',
    '    [[ -n "${ALARMS_FAIL:-}" ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }',
    '    n="$(cat "$S/alarm-calls" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$S/alarm-calls"',
    '    IFS="~" read -r -a answers <<<"${ALARMS-}"',
    '    if (( ${#answers[@]} )); then printf "%b" "${answers[$n]:-${answers[-1]}}"; fi ;;',
    // The incident reads. Each answer is the text-output row the script's
    // --query asks for; a *_FAIL switch makes that read refused.
    '  "lightsail get-instance")',
    '    [[ -n "${INSTANCE_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the GetInstance operation" >&2; exit 254; }',
    `    [[ " $* " == *" --instance-name ${INSTANCE} "* ]] || { echo "stand-in: wrong instance" >&2; exit 254; }`,
    '    echo "${INSTANCE_STATE-running}" ;;',
    '  "sesv2 get-account")',
    '    [[ -n "${SES_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the GetAccount operation" >&2; exit 254; }',
    // The reasons come back only when the read asks for them, as the real CLI
    // answers no more than its --query names.
    '    row="${SES_ROW-True\\tHEALTHY}"',
    '    [[ "$*" == *SuppressedReasons* ]] && row="${row}\\t${SES_SUPPRESSED-BOUNCE,COMPLAINT}"',
    '    printf "%b\\n" "$row" ;;',
    '  "kms describe-key")',
    '    k=""; for a in "$@"; do [[ "$p" == "--key-id" ]] && k="$a"; p="$a"; done',
    '    [[ "$k" == "${KMS_DISABLED:-none}" ]] && { echo Disabled; exit 0; }',
    '    echo Enabled ;;',
    '  "acm describe-certificate")',
    '    printf "%b\\n" "${CERT_ROW-ISSUED\\tNone\\t2027-03-01T00:00:00+00:00}" ;;',
    '  "s3api list-objects-v2")',
    '    b=""; pre=""; for a in "$@"; do [[ "$p" == "--bucket" ]] && b="$a"; [[ "$p" == "--prefix" ]] && pre="$a"; p="$a"; done',
    '    [[ "$b" == "${LIST_FAIL:-none}" ]] && { echo "An error occurred (AccessDenied) when calling the ListObjectsV2 operation: Access Denied" >&2; exit 254; }',
    // SNAP_<bucket> is "<YYYY/MM/DD>|<LastModified>[\t<LastModified>...]": the
    // day prefix the objects sit under and their times.
    '    v="SNAP_${b//-/_}"; v="${!v-}"',
    // Text output of a list of scalars: one line, tab-separated; None for none.
    '    if [[ -n "$v" && "$pre" == "routine/${v%%|*}/" ]]; then printf "%b\\n" "${v#*|}"; else echo None; fi ;;',
    '  "cloudwatch get-metric-statistics")',
    '    [[ " $* " == *" --namespace AWS/CloudFront "* && " $* " == *"Value=EDIST1"* && " $* " == *"Value=Global"* ]] || { echo "stand-in: wrong metric" >&2; exit 254; }',
    '    printf "%b" "${CF_POINTS-2026-12-08T11:59:00Z\\t0.2\\n}" ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ]);
  exe(join(bin, 'terraform'), [
    `[[ "$*" == *"output -raw lightsail_instance_name"* ]] && { printf %s ${JSON.stringify(INSTANCE)}; exit 0; }`,
    '[[ "$*" == *"output -raw kms_key_arn"* ]] && { printf %s arn:aws:kms:us-east-1:111111111111:key/data; exit 0; }',
    '[[ "$*" == *"output -raw jwt_signing_key_arn"* ]] && { printf %s arn:aws:kms:us-east-1:111111111111:key/jwt; exit 0; }',
    '[[ "$*" == *"output -raw acm_certificate_arn"* ]] && { printf %s arn:aws:acm:us-east-1:111111111111:certificate/site; exit 0; }',
    '[[ "$*" == *"output -raw snapshots_bucket_name"* ]] && { printf %s footbag-env-db-snapshots; exit 0; }',
    '[[ "$*" == *"output -raw routine_dr_bucket_name"* ]] && { printf %s footbag-env-db-snapshots-routine-dr; exit 0; }',
    '[[ "$*" == *"output -raw cloudfront_distribution_id"* ]] && { printf %s EDIST1; exit 0; }',
    'exit 1',
  ]);
  exe(join(bin, 'identity'), ["printf '%s\\n' 'arn:aws:iam::111111111111:user/footbag-operator'"]);
});

afterEach(() => removeScratch(work));

function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      CHECK_ENV_HEALTH_AWS_BIN: join(bin, 'aws'),
      CHECK_ENV_HEALTH_TERRAFORM_BIN: join(bin, 'terraform'),
      CHECK_ENV_HEALTH_POLL_SECS: '0',
      AWS_PROFILE: 'stub-profile',
      AWS_IDENTITY_BIN: join(bin, 'identity'),
      AWS_PROFILE_BIN: join(bin, 'identity'),
      ...extra,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

const point = (ts: string, avg: number) => `${ts}\\t${avg}\\n`;

describe('the burst capacity read', () => {
  // Defect caught: a heavy step started on a host whose burst allowance is
  // spent, so it runs at baseline CPU, times out and fails, as a fresh staging
  // instance's bootstrap did six times in one night.
  it('refuses a host below the minimum, naming the reading, and passes one at or above it', () => {
    const low = run(['--target', 'staging'], { BURST: point('2026-11-24T15:00:00Z', 19.4) });
    expect(low.status).toBe(1);
    expect(low.out).toMatch(/19\.4% of its CPU burst capacity, below the 50%/);

    // Lightsail reports many decimals; the reading is given to one.
    const long = run(['--target', 'staging'], { BURST: point('2026-11-24T15:00:00Z', 21.68718790509259) });
    expect(long.out).toMatch(/has 21\.7% of its CPU burst capacity/);

    const ok = run(['--target', 'staging'], { BURST: point('2026-11-24T15:00:00Z', 50) });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/burst capacity 50%, at least 50%/);
  });

  it('judges the latest reading, whatever order Lightsail lists them in', () => {
    // Defect caught: a host that just spent its allowance passing on an older,
    // fuller reading. Lightsail does not promise an order.
    const burst = point('2026-11-24T15:05:00Z', 3) + point('2026-11-24T14:55:00Z', 90) + point('2026-11-24T15:00:00Z', 80);
    const res = run(['--target', 'staging'], { BURST: burst });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/has 3% of its CPU burst capacity/);
  });

  it('honours --min-burst', () => {
    const res = run(['--target', 'staging', '--min-burst', '15'], { BURST: point('2026-11-24T15:00:00Z', 19.4) });
    expect(res.status, res.out).toBe(0);
  });

  it.each([
    ['no datapoints', { BURST: '' }, /reported no burst capacity in the last 30 minutes/],
    ['a read the API refuses', { BURST_FAIL: '1' }, /could not read the burst capacity of footbag-staging-web-r202611231837: An error occurred \(AccessDeniedException\)/],
  ])('refuses when the burst capacity cannot be known (%s)', (_label, env, said) => {
    // Defect caught: an unread allowance taken as a full one.
    const res = run(['--target', 'staging'], env);
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(said);
  });

  it('reads the instance Terraform names, not a fixed name', () => {
    run(['--target', 'staging'], { BURST: point('2026-11-24T15:00:00Z', 80) });
    expect(calls().find((c) => c.includes('get-instance-metric-data'))).toContain(`--instance-name ${INSTANCE}`);
  });

  // Defect caught: a deploy told its host is out of CPU when the reading could
  // not be taken, or let onto a spent host, or refused over an unrelated alarm
  // the deploy may be there to fix.
  it('with --burst-only, judges the allowance alone, and tells a low one from an unread one', () => {
    const only = ['--target', 'staging', '--burst-only', '--min-burst', '20'];
    const alarm = { ALARMS: `footbag-staging-high-cpu\\t${CRITICAL}\\n` };
    const ok = run(only, { ...alarm, BURST: point('2026-11-24T15:00:00Z', 20) });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/burst capacity 20%, at least 20%/);
    expect(run(only, { ...alarm, BURST: point('2026-11-24T15:00:00Z', 19.9) }).status).toBe(4);
    expect(calls().some((c) => c.includes('describe-alarms'))).toBe(false);
    for (const unread of [{ BURST: '' }, { BURST_FAIL: '1' }]) expect(run(only, unread).status).toBe(1);
    for (const clash of ['--alarms-only', '--incident']) expect(run([...only, clash]).status).toBe(2);
  });

  it('skips the burst read with --alarms-only', () => {
    const res = run(['--target', 'staging', '--alarms-only']);
    expect(res.status, res.out).toBe(0);
    expect(calls().some((c) => c.includes('get-instance-metric-data'))).toBe(false);
  });

  // Defect caught: the read after a heavy step failing the run for the burst
  // the step rightly spent, or for a metric not there to read.
  it('with --report-burst, prints the reading and judges nothing, readable or not', () => {
    const after = ['--target', 'staging', '--alarms-only', '--report-burst'];
    const spent = run(after, { BURST: point('2026-11-24T15:00:00Z', 4.2) });
    expect(spent.status, spent.out).toBe(0);
    expect(spent.out).toContain(`${INSTANCE} burst capacity: 4.2%`);
    for (const unread of [{ BURST: '' }, { BURST_FAIL: '1' }]) {
      const res = run(after, unread);
      expect(res.status, res.out).toBe(0);
      expect(res.out).not.toMatch(/burst capacity: \d/);
      expect(res.out).toMatch(/Not proven:\s+- the burst capacity:/);
    }
    // The alarms are still judged.
    expect(run(after, { BURST: point('2026-11-24T15:00:00Z', 80), ALARMS: `footbag-staging-cpu-high\\t${CRITICAL}\\n` }).status).toBe(1);
    expect(run(['--target', 'staging', '--report-burst']).status).toBe(2);
  });
});

describe('the alarm read', () => {
  const healthyBurst = { BURST: point('2026-11-24T15:00:00Z', 80) };

  // Defect caught: a critical alarm firing through a long run with no script
  // reading it, as staging's high-CPU alarm did eleven times in one night.
  it('stops on a critical alarm in ALARM, naming it, and only warns on a warning one', () => {
    const critical = run(['--target', 'staging'], { ...healthyBurst, ALARMS: `footbag-staging-high-cpu\\t${CRITICAL}\\n` });
    expect(critical.status).toBe(1);
    expect(critical.out).toMatch(/critical alarm footbag-staging-high-cpu is in ALARM/);

    const warning = run(['--target', 'staging'], { ...healthyBurst, ALARMS: `footbag-staging-outbox-backlog\\t${WARNING}\\n` });
    expect(warning.status, warning.out).toBe(0);
    expect(warning.out).toMatch(/warning alarm footbag-staging-outbox-backlog is in ALARM/);
  });

  it('with --allow-site-down, warns on the alarms a down site raises and still stops on the host\'s own', () => {
    // Defect caught: a rebuild refused because of the very 5xx and container
    // alarms it exists to end; or, the other way, a rebuild started on a host
    // whose memory alarm is firing because those were all waved through.
    // The outside health check's alarm among them: on real staging it was in
    // ALARM beside the 5xx alarm while the site was down.
    const down = `footbag-staging-cloudfront-5xx\\t${CRITICAL}\\nfootbag-staging-site-unavailable\\t${CRITICAL}\\nfootbag-staging-container-unhealthy-web\\t${CRITICAL}\\n`;
    const ok = run(['--target', 'staging', '--allow-site-down'], { ...healthyBurst, ALARMS: down });
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/warning alarm footbag-staging-cloudfront-5xx is in ALARM/);

    const memory = run(['--target', 'staging', '--allow-site-down'], {
      ...healthyBurst, ALARMS: `${down}footbag-staging-high-memory\\t${CRITICAL}\\n`,
    });
    expect(memory.status).toBe(1);
    expect(memory.out).toMatch(/critical alarm footbag-staging-high-memory is in ALARM/);

    // Without the flag the same 5xx alarm stops the read.
    const strict = run(['--target', 'staging'], { ...healthyBurst, ALARMS: down });
    expect(strict.status).toBe(1);
  });

  it.each([
    ['footbag-staging-db-backup-stale'],
    ['footbag-staging-db-backup-failing'],
  ])('with --fresh-instance, warns on %s and still stops on any other critical alarm', (backup) => {
    // Defect caught: the bootstrap of a fresh instance refused forever by the
    // backup alarm it exists to end (the instance has no database to back up
    // until that bootstrap restores one); or, the other way, the flag waving
    // through every critical alarm, or the backup alarm passing without it.
    const alarms = `${backup}\\t${CRITICAL}\\n`;
    const strict = run(['--target', 'staging', '--alarms-only', '--allow-site-down'], { ALARMS: alarms });
    expect(strict.status).toBe(1);
    expect(strict.out).toContain(`critical alarm ${backup} is in ALARM`);

    const fresh = run(['--target', 'staging', '--alarms-only', '--allow-site-down', '--fresh-instance'], { ALARMS: alarms });
    expect(fresh.status, fresh.out).toBe(0);
    expect(fresh.out).toContain(`warning alarm ${backup} is in ALARM`);

    const cpu = run(['--target', 'staging', '--alarms-only', '--allow-site-down', '--fresh-instance'], {
      ALARMS: `${alarms}footbag-staging-high-cpu\\t${CRITICAL}\\n`,
    });
    expect(cpu.status).toBe(1);
    expect(cpu.out).toMatch(/critical alarm footbag-staging-high-cpu is in ALARM/);
  });

  it('with --fresh-instance, exempts only the target\'s own backup alarms', () => {
    // Defect caught: a match loose enough to wave through another environment's
    // backup alarm, or a backup alarm with a longer name.
    const res = run(['--target', 'staging', '--alarms-only', '--fresh-instance'], {
      ALARMS: `footbag-staging-db-backup-stale-x\\t${CRITICAL}\\n`,
    });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/critical alarm footbag-staging-db-backup-stale-x is in ALARM/);
  });

  it('does not take a topic whose name only starts like the critical one as critical', () => {
    // Defect caught: a substring match counting another topic as critical.
    const res = run(['--target', 'staging'], {
      ...healthyBurst,
      ALARMS: `footbag-staging-x\\tarn:aws:sns:us-east-1:111111111111:footbag-staging-alarms-critical-archive\\n`,
    });
    expect(res.status, res.out).toBe(0);
  });

  it('reads only the target\'s own alarms, in ALARM', () => {
    run(['--target', 'staging'], healthyBurst);
    const call = calls().find((c) => c.includes('describe-alarms'))!;
    expect(call).toContain('--state-value ALARM');
    expect(call).toContain('--alarm-name-prefix footbag-staging-');
  });

  it('waits with --wait-minutes for a critical alarm to return to OK, and passes once it has', () => {
    // Defect caught: a deploy's own expected 5xx alarm, still in ALARM a minute
    // after the stack came back, stopping a run that is healthy.
    // The second answer is an empty listing ("\n": read -a drops a trailing
    // empty field, so a bare "~" would repeat the first answer).
    const res = run(['--target', 'staging', '--alarms-only', '--wait-minutes', '5'], {
      ALARMS: `footbag-staging-cloudfront-5xx\\t${CRITICAL}\\n~\\n`,
    });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toMatch(/waiting for footbag-staging-cloudfront-5xx to return to OK/);
  });

  it('stops without waiting when --wait-minutes is not given', () => {
    const res = run(['--target', 'staging', '--alarms-only'], { ALARMS: `footbag-staging-cloudfront-5xx\\t${CRITICAL}\\n~\\n` });
    expect(res.status).toBe(1);
    expect(res.out).not.toMatch(/waiting for/);
  });

  it('refuses when the alarms cannot be listed', () => {
    // Defect caught: an unread alarm list taken as a quiet one.
    const res = run(['--target', 'staging', '--alarms-only'], { ALARMS_FAIL: '1' });
    expect(res.status).not.toBe(0);
    expect(res.out).toMatch(/could not list the staging alarms in ALARM: An error occurred \(Throttling\)/);
  });
});

describe('the incident reads', () => {
  // The fixed clock the ages are judged by, and snapshots five and ten minutes
  // old under its day.
  const NOW = '2026-12-08T12:00:00Z';
  const healthy: NodeJS.ProcessEnv = {
    CHECK_ENV_HEALTH_NOW: NOW,
    BURST: point('2026-12-08T11:55:00Z', 90),
    SNAP_footbag_env_db_snapshots: '2026/12/08|2026-12-08T11:50:00+00:00\\t2026-12-08T11:55:00+00:00',
    SNAP_footbag_env_db_snapshots_routine_dr: '2026/12/08|2026-12-08T11:50:00+00:00',
  };
  const incident = (target: string, extra: NodeJS.ProcessEnv = {}) =>
    run(['--target', target, '--incident'], { ...healthy, ...extra });

  it('passes a healthy production with every read named, and makes no incident read without the flag', () => {
    // Defect caught: an incident read that never runs, or one that passes
    // without asking, so a down host or a paused sender reads healthy.
    const res = incident('production');
    expect(res.status, res.out).toBe(0);
    for (const proved of [
      /running with both status checks ok/,
      /SES may send for the account, enforcement HEALTHY/,
      /KMS key kms_key_arn is Enabled/,
      /KMS key jwt_signing_key_arn is Enabled/,
      /site certificate is ISSUED and has \d+ days left/,
      /snapshot bucket holds a snapshot 5 minutes old, within 15/,
      /recovery copy holds a snapshot 10 minutes old, within 30/,
      /CloudFront 5xx rate 0\.2%, at most 5%/,
    ]) expect(res.out).toMatch(proved);

    expect(calls().some((c) => c.startsWith('aws sesv2 get-account'))).toBe(true);
    rmSync(join(st, 'calls.log'));
    const plain = run(['--target', 'production'], healthy);
    expect(plain.status, plain.out).toBe(0);
    expect(calls().some((c) => c.startsWith('aws sesv2'))).toBe(false);
    expect(plain.out).not.toMatch(/SES may send/);
  });

  it('reads the certificate on production only, staging having none in its outputs', () => {
    const res = incident('staging');
    expect(res.status, res.out).toBe(0);
    expect(res.out).not.toMatch(/site certificate/);
  });

  it('names a stopped instance, and each failed status check with what it points to', () => {
    // Defect caught: an operator reaching for ssh against a host AWS already
    // reports stopped or failing its checks.
    const stopped = incident('production', { INSTANCE_STATE: 'stopped' });
    expect(stopped.status).toBe(1);
    expect(stopped.out).toMatch(new RegExp(`${INSTANCE} is stopped, not running`));

    // The latest minute decides, whatever order the readings come in.
    const sys = incident('production', { SYS_POINTS: '2026-12-08T11:59:00Z\\t1.0\\n2026-12-08T11:58:00Z\\t0.0\\n' });
    expect(sys.status).toBe(1);
    expect(sys.out).toMatch(/system status check reads 'impaired'.*stop and start/);
    expect(sys.out).not.toMatch(/instance status check reads/);

    const recovered = incident('production', { SYS_POINTS: '2026-12-08T11:59:00Z\\t0.0\\n2026-12-08T11:58:00Z\\t1.0\\n' });
    expect(recovered.status, recovered.out).toBe(0);

    const inst = incident('production', { INST_POINTS: '2026-12-08T11:59:00Z\\t1.0\\n' });
    expect(inst.status).toBe(1);
    expect(inst.out).toMatch(/instance status check reads 'impaired'/);

    // No reading is unknown, never healthy.
    const silent = incident('production', { INST_POINTS: '' });
    expect(silent.status, silent.out).toBe(0);
    expect(silent.out).toMatch(/no status check in the last ten minutes/);
    expect(silent.out).not.toMatch(/running with both status checks ok/);
  });

  it('still makes every incident read when a stopped host publishes no burst reading, and fails the run', () => {
    // Defect caught: a down host, which publishes no burst capacity, ending the
    // run at the burst read, so the incident reads that exist for a down host
    // never run.
    const down = incident('production', { BURST: '', INSTANCE_STATE: 'stopped' });
    expect(down.status, down.out).toBe(1);
    expect(down.out).toMatch(/reported no burst capacity in the last 30 minutes/);
    expect(down.out).toMatch(new RegExp(`${INSTANCE} is stopped, not running`));
    for (const proved of [
      /SES may send for the account, enforcement HEALTHY/,
      /KMS key jwt_signing_key_arn is Enabled/,
      /site certificate is ISSUED/,
      /recovery copy holds a snapshot/,
      /CloudFront 5xx rate 0\.2%/,
    ]) expect(down.out).toMatch(proved);

    // Outside an incident the same unread burst still refuses before the alarms.
    rmSync(join(st, 'calls.log'));
    const plain = run(['--target', 'production'], { ...healthy, BURST: '' });
    expect(plain.status).toBe(1);
    expect(plain.out).toMatch(/reported no burst capacity in the last 30 minutes/);
    expect(calls().some((c) => c.includes('describe-alarms'))).toBe(false);
  });

  it('still makes every incident read when the alarm listing is refused, and fails the run', () => {
    // Defect caught: a refused alarm listing ending the run before the incident
    // reads, so one refused read hides all the others.
    const refused = incident('production', { ALARMS_FAIL: '1' });
    expect(refused.status, refused.out).toBe(1);
    expect(refused.out).toMatch(/could not list the production alarms in ALARM: An error occurred \(Throttling\)/);
    expect(refused.out).not.toMatch(/no critical production alarm is in ALARM/);
    for (const proved of [
      /SES may send for the account, enforcement HEALTHY/,
      /KMS key jwt_signing_key_arn is Enabled/,
      /CloudFront 5xx rate 0\.2%/,
    ]) expect(refused.out).toMatch(proved);

    // Outside an incident the same refused listing still ends the run there.
    const plain = run(['--target', 'production'], { ...healthy, ALARMS_FAIL: '1' });
    expect(plain.status).toBe(1);
    expect(plain.out).not.toMatch(/SES may send/);
  });

  it('fails a paused sender, warns on probation, and carries a refused read\'s reason', () => {
    // Defect caught: mail stopped for the whole account, read as a fault in
    // the application's outbox.
    const shut = incident('production', { SES_ROW: 'False\\tSHUTDOWN' });
    expect(shut.status).toBe(1);
    expect(shut.out).toMatch(/SES enforcement reads 'SHUTDOWN'/);

    const probation = incident('production', { SES_ROW: 'True\\tPROBATION' });
    expect(probation.status, probation.out).toBe(0);
    expect(probation.out).toMatch(/on PROBATION/);

    const refused = incident('production', { SES_FAIL: '1' });
    expect(refused.status).toBe(1);
    expect(refused.out).toMatch(/could not read the SES account: .*AccessDeniedException/);
    // One refused read hides none of the others.
    expect(refused.out).toMatch(/CloudFront 5xx rate 0\.2%/);
  });

  it('fails when the suppression list does not cover bounces or complaints, naming which', () => {
    // Defect caught: SES set to go on sending to addresses that bounced or
    // complained, so every such send counts against the sending reputation
    // while the incident read calls mail healthy.
    const both = incident('production');
    expect(both.status, both.out).toBe(0);
    expect(both.out).toMatch(/suppression list covers BOUNCE and COMPLAINT/);
    // SES promises no order for the reasons.
    const reversed = incident('production', { SES_SUPPRESSED: 'COMPLAINT,BOUNCE' });
    expect(reversed.status, reversed.out).toBe(0);

    for (const { held, missing, kept } of [
      { held: 'COMPLAINT', missing: ['BOUNCE'], kept: ['COMPLAINT'] },
      { held: 'BOUNCE', missing: ['COMPLAINT'], kept: ['BOUNCE'] },
      { held: '', missing: ['BOUNCE', 'COMPLAINT'], kept: [] },
    ]) {
      const res = incident('production', { SES_SUPPRESSED: held });
      expect(res.status, held).toBe(1);
      for (const reason of missing) expect(res.out, held).toMatch(new RegExp(`^ERROR: .*suppression list does not cover ${reason}`, 'm'));
      for (const reason of kept) expect(res.out, held).not.toMatch(new RegExp(`does not cover ${reason}`));
      expect(res.out, held).not.toMatch(/suppression list covers/);
      // Sending itself is not what is wrong, and the other reads still run.
      expect(res.out, held).toMatch(/SES may send for the account, enforcement HEALTHY/);
      expect(res.out, held).toMatch(/CloudFront 5xx rate 0\.2%/);
    }

    // A refused read is neither answer.
    const refused = incident('production', { SES_FAIL: '1' });
    expect(refused.status).toBe(1);
    expect(refused.out).toMatch(/could not read the SES account: .*AccessDeniedException/);
    expect(refused.out).not.toMatch(/suppression list (covers|does not cover)/);
  });

  it('fails a KMS key that is not Enabled', () => {
    const res = incident('production', { KMS_DISABLED: 'arn:aws:kms:us-east-1:111111111111:key/jwt' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/KMS key jwt_signing_key_arn is Disabled, not Enabled/);
    expect(res.out).toMatch(/KMS key kms_key_arn is Enabled/);
  });

  it('fails a certificate whose renewal failed, or that is inside fourteen days of expiry', () => {
    const failed = incident('production', { CERT_ROW: 'ISSUED\\tFAILED\\t2027-03-01T00:00:00+00:00' });
    expect(failed.status).toBe(1);
    expect(failed.out).toMatch(/renewal FAILED/);

    const near = incident('production', { CERT_ROW: 'ISSUED\\tPENDING_AUTO_RENEWAL\\t2026-12-18T12:00:00+00:00' });
    expect(near.status).toBe(1);
    expect(near.out).toMatch(/expires in 10 days/);

    const edge = incident('production', { CERT_ROW: 'ISSUED\\tNone\\t2026-12-22T12:00:00+00:00' });
    expect(edge.status, edge.out).toBe(0);
    expect(edge.out).toMatch(/has 14 days left/);
  });

  it('holds the snapshot ages at fifteen and thirty minutes, from both sides', () => {
    // Defect caught: backups stopped while the host is down, which the host's
    // own metric cannot report, read as current.
    const at = incident('production', {
      SNAP_footbag_env_db_snapshots: '2026/12/08|2026-12-08T11:45:00+00:00',
      SNAP_footbag_env_db_snapshots_routine_dr: '2026/12/08|2026-12-08T11:30:00+00:00',
    });
    expect(at.status, at.out).toBe(0);

    const past = incident('production', {
      SNAP_footbag_env_db_snapshots: '2026/12/08|2026-12-08T11:44:00+00:00',
      SNAP_footbag_env_db_snapshots_routine_dr: '2026/12/08|2026-12-08T11:29:00+00:00',
    });
    expect(past.status).toBe(1);
    expect(past.out).toMatch(/snapshot bucket is 16 minutes old, more than 15/);
    expect(past.out).toMatch(/recovery copy is 31 minutes old, more than 30/);
  });

  it('finds the last snapshot under yesterday\'s prefix just after midnight, and fails a bucket with none', () => {
    const midnight = incident('production', {
      CHECK_ENV_HEALTH_NOW: '2026-12-08T00:05:00Z',
      SNAP_footbag_env_db_snapshots: '2026/12/07|2026-12-07T23:55:00+00:00',
      SNAP_footbag_env_db_snapshots_routine_dr: '2026/12/07|2026-12-07T23:55:00+00:00',
      CF_POINTS: '2026-12-08T00:04:00Z\\t0.1\\n',
    });
    expect(midnight.status, midnight.out).toBe(0);
    expect(midnight.out).toMatch(/snapshot bucket holds a snapshot 10 minutes old/);

    const none = incident('production', { SNAP_footbag_env_db_snapshots: '' });
    expect(none.status).toBe(1);
    expect(none.out).toMatch(/no routine snapshot in the snapshot bucket since yesterday/);
  });

  it('carries a refused listing\'s reason rather than reading the bucket as empty', () => {
    const res = incident('production', { LIST_FAIL: 'footbag-env-db-snapshots-routine-dr' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/could not list the recovery copy .*AccessDenied/);
    expect(res.out).not.toMatch(/no routine snapshot in the recovery copy/);
  });

  it('fails a 5xx rate above five percent, and reads no datapoint as unknown, not healthy', () => {
    const high = incident('production', { CF_POINTS: '2026-12-08T11:58:00Z\\t1\\n2026-12-08T11:59:00Z\\t5.1\\n' });
    expect(high.status).toBe(1);
    expect(high.out).toMatch(/answering 5\.1% of requests with a 5xx/);

    const edge = incident('production', { CF_POINTS: '2026-12-08T11:59:00Z\\t5\\n' });
    expect(edge.status, edge.out).toBe(0);

    const empty = incident('production', { CF_POINTS: '' });
    expect(empty.status, empty.out).toBe(0);
    expect(empty.out).toMatch(/no 5xx rate in the last fifteen minutes, so the edge's view of the site is unknown/);
  });
});

describe('refusals', () => {
  it.each([
    [[], /target/i],
    [['--target', 'dev'], /target/i],
    [['--target', 'staging', '--min-burst', '101'], /--min-burst must be a whole number from 0 to 100/],
    [['--target', 'staging', '--wait-minutes', 'soon'], /--wait-minutes must be a whole number/],
  ])('refuses %j before reading anything', (args, said) => {
    const res = run(args as string[]);
    expect(res.status).toBe(2);
    expect(res.out).toMatch(said);
    expect(calls()).toEqual([]);
  });

  it('refuses a poll interval that is not a whole number before reading anything', () => {
    // Defect caught: a mistyped tunable reads as a failed health read (exit 1),
    // so a caller waiting on the burst takes it for an unhealthy host.
    const res = run(['--target', 'staging', '--alarms-only'], { CHECK_ENV_HEALTH_POLL_SECS: 'soon' });
    expect(res.status).toBe(2);
    expect(res.out).toMatch(/the poll interval must be a whole number of seconds/);
    expect(calls()).toEqual([]);
  });

  it('says on stderr that a stand-in is in use', () => {
    const res = run(['--target', 'staging', '--alarms-only']);
    expect(res.out).toMatch(/SYNTHETIC: CHECK_ENV_HEALTH_AWS_BIN=/);
  });
});
