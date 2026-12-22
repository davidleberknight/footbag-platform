/**
 * scripts/verify-cwagent-metrics.sh — the proof that gates arming the host alarms.
 *
 * The three host alarms bind to one exact namespace, metric name and dimension
 * set each, and they treat missing data as missing. An alarm bound to a
 * combination the host never publishes therefore sits in insufficient data
 * forever, and before the missing-data treatment was corrected it sat in OK and
 * reported health it had never measured. This script is what stands between an
 * operator and arming that.
 *
 * The property worth pinning hardest is the mem query carrying NO dimensions.
 * The agent emits mem_used_percent bare, and every document in the estate spent
 * a year claiming these metrics carried an instance dimension they have never
 * had. A query that quietly grew a dimension would pass against a healthy host
 * and certify an alarm that watches nothing, which is precisely the failure the
 * script exists to catch, so the assertion belongs here rather than in a
 * reviewer's memory.
 *
 * The aws CLI is stubbed through the script's own CWAGENT_VERIFY_AWS_BIN seam,
 * so every case here needs no AWS and no credentials.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SCRIPT = join(process.cwd(), 'scripts/verify-cwagent-metrics.sh');

let stubDir: string;

beforeEach(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'footbag-test-cwagentverify-'));
});

afterEach(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

interface Alarm {
  AlarmName: string;
  Namespace: string;
  MetricName: string;
  Dimensions: Array<{ Name: string; Value: string }>;
}

interface AwsAnswers {
  /** The metric alarms the account holds. */
  alarms?: Alarm[];
  /** What the client prints when the alarm read is refused. */
  alarmsRefused?: string;
  /** What the client prints when the read of one metric is refused, by metric name. */
  metricRefused?: Record<string, string>;
}

/**
 * The five host alarms one gate creates, written by hand from the environment's
 * Terraform: the three critical ones this check speaks for, and the two warning
 * ones whose names begin with a critical one's.
 */
function hostAlarms(target: string): Alarm[] {
  const Namespace = `CWAgent/${target}`;
  const cpu = [{ Name: 'cpu', Value: 'cpu-total' }];
  const disk = [{ Name: 'path', Value: '/' }, { Name: 'fstype', Value: 'xfs' }];
  return [
    { AlarmName: `footbag-${target}-high-cpu`, Namespace, MetricName: 'cpu_usage_active', Dimensions: cpu },
    { AlarmName: `footbag-${target}-high-cpu-warning`, Namespace, MetricName: 'cpu_usage_active', Dimensions: cpu },
    { AlarmName: `footbag-${target}-high-disk`, Namespace, MetricName: 'disk_used_percent', Dimensions: disk },
    { AlarmName: `footbag-${target}-high-memory`, Namespace, MetricName: 'mem_used_percent', Dimensions: [] },
    { AlarmName: `footbag-${target}-high-memory-warning`, Namespace, MetricName: 'mem_used_percent', Dimensions: [] },
  ];
}

const refusal = (operation: string) =>
  `An error occurred (AccessDenied) when calling the ${operation} operation: User is not authorized to perform: cloudwatch:${operation}`;

/**
 * An aws stub that answers get-metric-statistics with a datapoint count chosen
 * per metric name, and records every invocation's arguments one line each so a
 * test can assert on the query that was actually made, not just its answer.
 *
 * describe-alarms answers from the alarms the account holds, selected as the
 * request selects them (by full name or by prefix), one tab-separated row each:
 * name, namespace, metric, and the dimensions as sorted name=value pairs. A
 * request for a length gets the number selected. The certificate check asks for
 * a different row, so its cases hand the answer over whole as `describe-alarms`.
 */
function awsStub(counts: Record<string, string>, answers: AwsAnswers = {}): string {
  const path = join(stubDir, 'aws-stub.sh');
  const rowsFile = join(stubDir, 'alarms.tsv');
  writeFileSync(rowsFile, (answers.alarms ?? []).map((a) => `${[
    a.AlarmName, a.Namespace, a.MetricName, a.Dimensions.map((d) => `${d.Name}=${d.Value}`).sort().join(','),
  ].join('\t')}\n`).join(''));
  const refuse = (message: string) => `echo ${JSON.stringify(message)} >&2; exit 254`;
  const alarmAnswer = (): string[] => {
    if (answers.alarmsRefused !== undefined) return [`  ${refuse(answers.alarmsRefused)}`];
    if (counts['describe-alarms'] !== undefined) return [`  echo '${counts['describe-alarms']}'; exit 0`];
    return [
      '  option=""; names=" "; prefix=""; query=""',
      '  for arg in "$@"; do',
      '    case "$arg" in --*) option="$arg"; continue ;; esac',
      '    case "$option" in',
      '      --alarm-names) names="$names$arg " ;;',
      '      --alarm-name-prefix) prefix="$arg" ;;',
      '      --query) query="$arg" ;;',
      '    esac',
      '  done',
      '  chosen() {',
      `    awk -F'\\t' -v names="$names" -v prefix="$prefix" \\`,
      `      'index(names, " " $1 " ") || (prefix != "" && index($1, prefix) == 1)' "${rowsFile}"`,
      '  }',
      '  case "$query" in length*) chosen | wc -l ;; *) chosen ;; esac',
      '  exit 0',
    ];
  };
  const cases = Object.entries(counts)
    .filter(([key]) => key !== 'describe-alarms')
    .map(([metric, count]) => `    ${metric}) echo '${count}';;`)
    .join('\n');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${join(stubDir, 'calls.log')}"`,
      'if [ "$2" = "describe-alarms" ]; then',
      ...alarmAnswer(),
      'fi',
      'metric=""',
      'prev=""',
      'for arg in "$@"; do',
      '  if [ "$prev" = "--metric-name" ]; then metric="$arg"; fi',
      '  prev="$arg"',
      'done',
      'case "$metric" in',
      ...Object.entries(answers.metricRefused ?? {}).map(([metric, message]) => `    ${metric}) ${refuse(message)};;`),
      cases,
      '    *) echo "0";;',
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

function run(args: string[], counts?: Record<string, string>, answers?: AwsAnswers) {
  // The run settles and proves its identity before it reads any metric.
  const env: NodeJS.ProcessEnv = { ...process.env, ...awsIdentityStubEnv(stubDir) };
  if (counts !== undefined) env.CWAGENT_VERIFY_AWS_BIN = awsStub(counts, answers);
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env,
    ...SPAWN_GUARD,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function calls(): string[] {
  const log = join(stubDir, 'calls.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf-8').trim().split('\n');
}

const ALL_PUBLISHING = {
  cpu_usage_active: '15',
  mem_used_percent: '15',
  disk_used_percent: '15',
};

describe('verify-cwagent-metrics.sh argument guards', () => {
  it('refuses to run without a target, because which environment a proof speaks for is not guessable', () => {
    const r = run([]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--target is required');
  });

  it('refuses an unknown environment rather than checking a namespace nothing publishes to', () => {
    const r = run(['--target', 'stagng']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("must be 'staging' or 'production'");
  });

  it('refuses a window that is not a positive whole number', () => {
    expect(run(['--target', 'staging', '--window-minutes', 'ten']).status).toBe(2);
    expect(run(['--target', 'staging', '--window-minutes', '0']).status).toBe(2);
  });

  it('refuses an unknown flag instead of silently ignoring it', () => {
    const r = run(['--target', 'staging', '--namespace', 'CWAgent']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown argument');
  });
});

describe('verify-cwagent-metrics.sh queries', () => {
  it('asks for mem_used_percent with no dimensions at all, which is what the agent emits and the alarm binds to', () => {
    run(['--target', 'staging'], ALL_PUBLISHING);
    const mem = calls().find((c) => c.includes('mem_used_percent'));
    expect(mem).toBeDefined();
    expect(mem).not.toContain('--dimensions');
  });

  it('scopes cpu and disk by exactly the dimensions their alarms pin', () => {
    run(['--target', 'staging'], ALL_PUBLISHING);
    const cpu = calls().find((c) => c.includes('cpu_usage_active'));
    const disk = calls().find((c) => c.includes('disk_used_percent'));
    expect(cpu).toContain('--dimensions Name=cpu,Value=cpu-total');
    expect(disk).toContain('Name=path,Value=/');
    expect(disk).toContain('Name=fstype,Value=xfs');
  });

  it('reads each environment in its own namespace, since no metric carries a host dimension', () => {
    const metricQueries = () => calls().filter((c) => c.includes('get-metric-statistics'));

    run(['--target', 'staging'], ALL_PUBLISHING);
    expect(metricQueries()).toHaveLength(3);
    expect(metricQueries().every((c) => c.includes('--namespace CWAgent/staging '))).toBe(true);

    rmSync(join(stubDir, 'calls.log'), { force: true });
    run(['--target', 'production'], ALL_PUBLISHING);
    expect(metricQueries()).toHaveLength(3);
    expect(metricQueries().every((c) => c.includes('--namespace CWAgent/production '))).toBe(true);
  });

  it('with --since, asks only from the next whole minute after it, and never further back than the window', () => {
    // Defect caught: a bootstrap that just installed the agent is satisfied by
    // datapoints the replaced host published minutes earlier, since no metric
    // carries an instance dimension; or the one-minute datapoint holding the
    // install's own minute, partly from before it, counts.
    const startTimes = () => calls().filter((c) => c.includes('get-metric-statistics'))
      .map((c) => /--start-time (\S+)/.exec(c)![1]);
    const at = new Date(Date.now() - 5 * 60 * 1000);
    at.setUTCSeconds(30, 0);
    const since = at.toISOString().replace(/\.\d+Z$/, 'Z');
    const nextMinute = new Date(at.getTime() + 30 * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
    const r = run(['--target', 'staging', '--since', since], ALL_PUBLISHING);
    expect(r.status, r.stderr).toBe(0);
    expect(startTimes()).toEqual([nextMinute, nextMinute, nextMinute]);

    // A moment older than the window leaves the window's own start in place.
    rmSync(join(stubDir, 'calls.log'), { force: true });
    run(['--target', 'staging', '--since', '2000-01-01T00:00:00Z'], ALL_PUBLISHING);
    expect(startTimes().every((s) => s > '2000-01-02'), startTimes().join(' ')).toBe(true);
  });

  it('refuses a --since it cannot read as a time', () => {
    const r = run(['--target', 'staging', '--since', 'after-the-install'], ALL_PUBLISHING);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--since must be a time');
    expect(calls()).toEqual([]);
  });

  it('pins the region, because these metrics are region-scoped and an operator default elsewhere would fail a healthy host', () => {
    run(['--target', 'staging'], ALL_PUBLISHING);
    expect(calls().every((c) => c.includes('--region us-east-1'))).toBe(true);
  });

  it('says on stderr when it ran against a stub, so a synthetic run is never mistaken for a proof', () => {
    const r = run(['--target', 'staging'], ALL_PUBLISHING);
    expect(r.stderr).toContain('SYNTHETIC');
  });
});

describe('verify-cwagent-metrics.sh verdicts', () => {
  it('passes and names the arming command when the metrics publish but no alarms exist yet', () => {
    const r = run(['--target', 'staging'], ALL_PUBLISHING);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('scripts/arm-cwagent-alarms.sh --target staging');
  });

  it('stops telling an already-armed environment to arm itself', () => {
    // Defect caught: with all five host alarms live, the two warning ones throw
    // the number out and the operator is told to arm what is already armed.
    const r = run(['--target', 'staging'], ALL_PUBLISHING, { alarms: hostAlarms('staging') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('the three alarms exist and');
    expect(r.stdout).not.toContain('arm-cwagent-alarms.sh');
  });

  it('asks to arm when a critical alarm is missing, whatever warning alarms share its name', () => {
    // Defect caught: with the memory and disk alarms gone, the two warning
    // alarms make up the number, so the operator is told all three exist and a
    // full disk alarms nobody.
    const alarms = hostAlarms('production').filter((a) => !/-high-(memory|disk)$/.test(a.AlarmName));
    const r = run(['--target', 'production'], ALL_PUBLISHING, { alarms });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('scripts/arm-cwagent-alarms.sh --target production');
    expect(r.stdout).not.toContain('the three alarms exist');
  });

  it.each<[string, string, Partial<Alarm>, string]>([
    ['another namespace', 'footbag-staging-high-cpu', { Namespace: 'CWAgent' }, 'CWAgent cpu_usage_active cpu=cpu-total'],
    ['another metric', 'footbag-staging-high-memory', { MetricName: 'swap_used_percent' }, 'CWAgent/staging swap_used_percent'],
    ['another dimension value', 'footbag-staging-high-disk', { Dimensions: [{ Name: 'path', Value: '/' }, { Name: 'fstype', Value: 'ext4' }] }, 'CWAgent/staging disk_used_percent fstype=ext4,path=/'],
    ['a dimension the agent does not send', 'footbag-staging-high-memory', { Dimensions: [{ Name: 'host', Value: 'web' }] }, 'CWAgent/staging mem_used_percent host=web'],
  ])('fails when an existing alarm watches %s', (_label, name, change, watched) => {
    // Defect caught: an alarm watching something the host never sends, reported
    // as bound to a reading that arrives, so it can never fire.
    const alarms = hostAlarms('staging').map((a) => (a.AlarmName === name ? { ...a, ...change } : a));
    const r = run(['--target', 'staging'], ALL_PUBLISHING, { alarms });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${name} watches '${watched}'`);
    expect(r.stdout).not.toContain('Nothing to do');
    expect(r.stdout).not.toContain('arm-cwagent-alarms.sh');
  });

  it('reports a refused alarm read as that, never as alarms still to arm', () => {
    // Defect caught: an operator whose alarms are live told to arm them because
    // the account refused the read.
    const r = run(['--target', 'staging'], ALL_PUBLISHING, { alarmsRefused: refusal('DescribeAlarms') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(refusal('DescribeAlarms'));
    expect(r.stdout).not.toContain('arm-cwagent-alarms.sh');
    expect(r.stdout).not.toContain('Nothing to do');
  });

  it('reports refused metric reads with the client\'s own message, never as an agent that is not publishing', () => {
    // Defect caught: an operator without the CloudWatch grant sent to debug a
    // healthy agent on the host.
    const denied = refusal('GetMetricStatistics');
    const r = run(['--target', 'staging'], {}, {
      metricRefused: { cpu_usage_active: denied, mem_used_percent: denied, disk_used_percent: denied },
    });
    expect(r.status).toBe(1);
    for (const metric of ['cpu_usage_active', 'mem_used_percent', 'disk_used_percent']) {
      expect(r.stdout.split('\n').find((l) => l.includes(metric)), metric).toContain(denied);
      expect(r.stderr, metric).toMatch(new RegExp(`ERROR: could not read ${metric} .*AccessDenied`));
    }
    expect(r.stdout + r.stderr).not.toMatch(/no datapoints|no recent datapoints|not publishing/);
    expect(r.stderr).toContain('Do not arm the alarms until this passes.');
  });

  it('keeps a refused read apart from a metric that was read and is absent', () => {
    // Defect caught: one refused read hides the metric that is really missing,
    // or is itself listed as missing and blamed on a dimension.
    const r = run(['--target', 'staging'], { cpu_usage_active: '15', disk_used_percent: '0' }, {
      metricRefused: { mem_used_percent: refusal('GetMetricStatistics') },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/ERROR: could not read mem_used_percent /);
    expect(r.stderr).toMatch(/no recent datapoints in CWAgent\/staging for: disk_used_percent$/m);
    expect(r.stderr).toContain('dimension mismatch');
  });

  it('draws no conclusion about the agent when one metric is absent and the rest were not read', () => {
    // Defect caught: a dead agent announced on one empty answer, with the reads
    // that could show it publishing refused.
    const denied = refusal('GetMetricStatistics');
    const r = run(['--target', 'staging'], { disk_used_percent: '0' }, {
      metricRefused: { cpu_usage_active: denied, mem_used_percent: denied },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).not.toMatch(/not publishing at all|dimension mismatch/);
    expect(r.stderr).toMatch(/no recent datapoints in CWAgent\/staging for: disk_used_percent$/m);
  });

  it.each<[string, string, Record<string, string>, string]>([
    ['--containers', 'container_monitor_heartbeat', { container_memory_percent: '9' }, 'Do not arm the container alarms'],
    ['--origin-cert', 'origin_cert_days_to_expiry', {}, 'Do not arm the certificate expiry alarm'],
  ])('with %s, reports a refused read as that, never as a reading that is missing', (flag, metric, counts, hold) => {
    // Defect caught: a refused read sending the operator to the host's monitor
    // journal, or to issue a certificate that is already there.
    const r = run(['--target', 'production', flag], counts, {
      metricRefused: { [metric]: refusal('GetMetricStatistics') },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`ERROR: could not read ${metric} .*AccessDenied`));
    expect(r.stderr).toContain(hold);
    expect(r.stdout + r.stderr).not.toMatch(/Missing:|no datapoints|no recent datapoints/);
  });

  it('reads total silence as an agent that is not publishing, which is a different fix from a wrong dimension', () => {
    const r = run(['--target', 'production'], {});
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not publishing at all');
    expect(r.stderr).toContain('CWAgent/production');
  });

  it('reads a partial answer as a dimension mismatch and names the combination that produced nothing', () => {
    const r = run(['--target', 'staging'], {
      cpu_usage_active: '15',
      mem_used_percent: '15',
      disk_used_percent: '0',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('dimension mismatch');
    expect(r.stderr).toContain('disk_used_percent');
    expect(r.stderr).not.toContain('cpu_usage_active');
  });

  it('refuses to bless the run when anything is missing', () => {
    const r = run(['--target', 'staging'], { cpu_usage_active: '15' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Do not arm the alarms until this passes.');
    expect(r.stdout).not.toContain('enable_cwagent_alarms = true');
  });
});

describe('verify-cwagent-metrics.sh --containers', () => {
  // Defect caught: the container alarms armed while the monitor's readings
  // never arrive, so the heartbeat alarm pages at once and the others watch
  // nothing; or the readings arriving under a dimension the alarms do not bind.
  it('passes once the heartbeat and a container-tagged reading arrive, naming the gate', () => {
    const r = run(['--target', 'production', '--containers'], {
      container_monitor_heartbeat: '9',
      container_memory_percent: '9',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('--gate enable_container_alarms --state on');
    const queries = calls().filter((c) => c.includes('get-metric-statistics'));
    expect(queries.some((c) => /--namespace CWAgent\/production --metric-name container_monitor_heartbeat --start-time/.test(c))).toBe(true);
    expect(queries.some((c) => /container_memory_percent --dimensions Name=container,Value=web/.test(c))).toBe(true);
  });

  it('refuses while the heartbeat is missing, and reads none of the host rows', () => {
    const r = run(['--target', 'staging', '--containers'], { container_memory_percent: '9' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Missing: container_monitor_heartbeat/);
    expect(r.stderr).toContain('Do not arm the container alarms until this passes.');
    expect(calls().some((c) => c.includes('cpu_usage_active'))).toBe(false);
  });
});

describe('verify-cwagent-metrics.sh --origin-cert', () => {
  // Defect caught: the certificate expiry alarm, which treats missing data as
  // breaching, armed while the reading never arrives or arrives under a
  // dimension the alarm does not bind, so it pages at once or watches nothing.
  it('passes once the reading arrives with no dimensions in production\'s namespace, naming the gate', () => {
    const r = run(['--target', 'production', '--origin-cert'], { origin_cert_days_to_expiry: '3', 'describe-alarms': '' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('--gate enable_origin_cert_alarm --state on');
    const queries = calls().filter((c) => c.includes('get-metric-statistics'));
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/--namespace CWAgent\/production --metric-name origin_cert_days_to_expiry --start-time/);
    expect(queries[0]).not.toMatch(/--dimensions/);
  });

  it('once the alarm exists, proves it watches the reading that arrives, and names no arming command', () => {
    // Defect caught: an armed alarm bound to another namespace, metric or
    // dimension set passed because the reading itself arrives.
    const r = run(['--target', 'production', '--origin-cert'], {
      origin_cert_days_to_expiry: '3',
      'describe-alarms': 'CWAgent/production\torigin_cert_days_to_expiry\t0',
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('enable_origin_cert_alarm');
    expect(r.stderr).toMatch(/footbag-production-origin-cert-expiry watches origin_cert_days_to_expiry in CWAgent\/production with no dimensions/);
    expect(calls().find((c) => c.includes('describe-alarms'))).toMatch(/--alarm-names footbag-production-origin-cert-expiry --query MetricAlarms\[\]\.\[Namespace,MetricName,length\(Dimensions\)\]/);
  });

  it.each([
    ['another namespace', 'CWAgent\torigin_cert_days_to_expiry\t0'],
    ['another metric', 'CWAgent/production\tcontainer_monitor_heartbeat\t0'],
    ['a dimension', 'CWAgent/production\torigin_cert_days_to_expiry\t1'],
  ])('fails when the existing alarm watches %s', (_label, bound) => {
    // Defect caught: the expiry alarm watching a reading the monitor never
    // sends, so it pages on missing data or never pages at all.
    const r = run(['--target', 'production', '--origin-cert'], { origin_cert_days_to_expiry: '3', 'describe-alarms': bound });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/footbag-production-origin-cert-expiry watches '.*' \(namespace, metric, dimension count\), not origin_cert_days_to_expiry in CWAgent\/production/);
  });

  it('refuses while the reading is missing, names no arming command, and reads none of the host rows', () => {
    const r = run(['--target', 'production', '--origin-cert'], { ...ALL_PUBLISHING, container_monitor_heartbeat: '9' });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('enable_origin_cert_alarm');
    expect(r.stderr).toMatch(/no recent datapoints in CWAgent\/production for: origin_cert_days_to_expiry/);
    expect(calls().some((c) => c.includes('cpu_usage_active'))).toBe(false);
  });

  it('refuses staging before any read, because staging holds no origin certificate', () => {
    // Defect caught: a staging check that can only ever fail, read as a broken
    // monitor, or one pointed at a namespace the certificate never reaches.
    const r = run(['--target', 'staging', '--origin-cert'], { origin_cert_days_to_expiry: '3' });
    expect(r.status).toBe(2);
    expect(calls()).toHaveLength(0);
  });

  it('refuses --containers with --origin-cert, rather than checking only one of them', () => {
    // Defect caught: one of two requested proofs silently dropped.
    const r = run(['--target', 'production', '--origin-cert', '--containers'], { origin_cert_days_to_expiry: '3' });
    expect(r.status).toBe(2);
    expect(calls()).toHaveLength(0);
  });
});
