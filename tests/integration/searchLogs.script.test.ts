/**
 * scripts/search-logs.sh: reading the shipped logs from the workstation, for an
 * incident where the containers, or the host, are gone. What these pin: which
 * lines each mode asks for and how it prints them; that a search which failed,
 * ran out of time or was cut short never reads as "nothing found"; that account
 * tokens and searched-for names are withheld; that nothing it read is left on
 * disk; and the refusals of a bad invocation.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO = process.cwd();
const SCRIPT = join(REPO, 'scripts/search-logs.sh');
const REQUEST = '0123456789abcdef0123456789abcdef';

type Row = Record<string, string>;
interface Answer { status?: string; rows?: Row[]; scanned?: number; matched?: number }

let work: string;
let bin: string;
let callLog: string;

function exe(path: string, body: string[]): void {
  writeFileSync(path, ['#!/usr/bin/env bash', ...body].join('\n') + '\n');
  chmodSync(path, 0o755);
}

const DAY = 86_400_000;

/** The stream listing, each stream's last line the given number of hours ago. */
function streams(ages: Record<string, number>): string {
  return JSON.stringify({
    logStreams: Object.entries(ages).map(([logStreamName, h]) => ({ logStreamName, lastEventTimestamp: Date.now() - h * 3_600_000 })),
  });
}

beforeEach(() => {
  work = createScratchDir('search-logs');
  bin = join(work, 'bin');
  callLog = join(work, 'calls.log');
  mkdirSync(bin);
  mkdirSync(join(work, 'tmp'));
  // Each query started is numbered and its text kept; the n-th answer file, or
  // the last one there is, is what reading its results returns.
  exe(join(bin, 'aws'), [
    `cd ${JSON.stringify(work)}`,
    `echo "aws $*" >> ${JSON.stringify(callLog)}`,
    'arg() { local want="$1"; shift; while [[ $# -gt 0 ]]; do [[ "$1" == "$want" ]] && { echo "$2"; return; }; shift; done; }',
    'case "$1 $2" in',
    '  "logs describe-log-groups") cat groups.json ;;',
    '  "logs describe-log-streams") cat "streams-$(basename "$(arg --log-group-name "$@")").json" ;;',
    '  "logs start-query")',
    '    [[ -n "${START_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the StartQuery operation: stand-in" >&2; exit 254; }',
    '    echo x >> started; echo "q$(wc -l < started)" ;;',
    '  "logs get-query-results")',
    '    n="$(arg --query-id "$@")"; f="answer-${n#q}.json"; [[ -f "$f" ]] || f=answer-1.json; cat "$f" ;;',
    '  "logs stop-query") echo "{}" ;;',
    '  "s3api list-objects-v2") cat newest.json ;;',
    '  "s3 cp") cat cloudfront.gz ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ]);
  exe(join(bin, 'identity'), ["printf '%s\\n' 'arn:aws:iam::111111111111:user/footbag-operator'"]);
  writeFileSync(join(work, 'groups.json'), JSON.stringify({
    logGroups: [
      { logGroupName: '/footbag/staging/app', retentionInDays: 30 },
      { logGroupName: '/footbag/staging/nginx', retentionInDays: 14, dataProtectionStatus: 'ACTIVATED' },
    ],
  }));
  writeFileSync(join(work, 'streams-app.json'), streams({ web: 1, worker: 1, image: 1 }));
  writeFileSync(join(work, 'streams-nginx.json'), streams({ nginx: 1 }));
});

afterEach(() => removeScratch(work));

/** Sets what each query answers, in the order the script starts them. */
function answers(...list: Answer[]): void {
  list.forEach((a, i) => {
    const rows = a.rows ?? [];
    writeFileSync(join(work, `answer-${i + 1}.json`), JSON.stringify({
      status: a.status ?? 'Complete',
      results: rows.map((r) => Object.entries(r).map(([field, value]) => ({ field, value }))),
      statistics: { recordsMatched: a.matched ?? rows.length, recordsScanned: a.scanned ?? 1200, bytesScanned: 3_000_000 },
    }));
  });
}

function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    input: '',
    env: {
      ...process.env,
      TMPDIR: join(work, 'tmp'),
      SEARCH_LOGS_AWS_BIN: join(bin, 'aws'),
      SEARCH_LOGS_POLL_SECS: '0',
      AWS_PROFILE: 'stub-profile',
      AWS_IDENTITY_BIN: join(bin, 'identity'),
      AWS_PROFILE_BIN: join(bin, 'identity'),
      ...extra,
    },
    ...SPAWN_GUARD,
  });
  const calls = existsSync(callLog) ? readFileSync(callLog, 'utf8') : '';
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '', out: `${res.stdout ?? ''}${res.stderr ?? ''}`, calls };
}

const staging = (...args: string[]) => run(['--target', 'staging', ...args]);

describe('searching the shipped logs', () => {
  it('prints one request\'s nginx and application lines in time order, with how much was scanned', () => {
    // Defect caught: a member's failed request traced through half its lines,
    // or the cost of the search, which grows with what it scans, never shown.
    answers({ rows: [
      { '@timestamp': '2026-12-20 01:00:00.000', '@logStream': 'web', '@message': 'first line' },
      { '@timestamp': '2026-12-20 01:00:00.200', '@logStream': 'nginx', '@message': 'second line' },
    ] });
    const r = staging('--request', REQUEST, '--hours', '48');
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toMatch(/01:00:00\.000 +web +first line\n.*01:00:00\.200 +nginx +second line/);
    expect(r.stdout).toMatch(/1200 log lines scanned \(3\.0 MB\)/);
    const query = r.calls.split('aws logs start-query')[1];
    expect(query).toContain('/footbag/staging/app /footbag/staging/nginx');
    expect(query).toContain(REQUEST);
    expect(query).toMatch(/sort @timestamp asc/);
    const [, from, to] = /--start-time (\d+) --end-time (\d+)/.exec(query)!;
    expect(Number(to) - Number(from)).toBe(48 * 3600);
  });

  it('groups the problems of every service by message, nginx and plain crash text included', () => {
    // Defect caught: a failure only nginx saw, or a crash that printed no
    // structured line, missing from the summary an incident starts from.
    answers(
      { rows: [{ level: 'error', msg: 'unhandled error', '@logStream': 'web', n: '7', last: '1797885858347', example: '{"level":"error","msg":"unhandled error","path":"/verify/tokentokentoken"}' }] },
      { rows: [{ '@logStream': 'image', n: '3', last: '1797885858347', example: 'JavaScript heap out of memory' }] },
      { rows: [{ sev: 'crit', what: 'connect() failed', n: '2', last: '1797885858347', example: 'connect() failed, request: "GET /members?q=Fixture HTTP/1.1", referrer: "/login?returnTo=%2Fmembers%3Fq%3DFixture"' }] },
    );
    const r = staging('--problems');
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toMatch(/ERROR +7 +2026-12-21T20:44:18Z +web +unhandled error/);
    expect(r.stdout).toMatch(/TEXT +3 .*image/);
    expect(r.stdout).toContain('JavaScript heap out of memory');
    expect(r.stdout).toMatch(/CRIT +2 .*nginx +connect\(\) failed/);
    expect(r.stdout).toMatch(/3600 log lines scanned/);
    // Account tokens and searched-for names never reach the terminal.
    expect(r.out).not.toContain('tokentokentoken');
    expect(r.out).not.toContain('Fixture');
    expect(r.stdout).toContain('%3Fq%3D[redacted]');
  });

  it('reads one service, oldest line first, narrowed by text', () => {
    // Defect caught: another container's lines mixed in, or the newest line,
    // which says what happened last, printed first and scrolled away.
    answers({ rows: [
      { '@timestamp': '2026-12-20 02:00:00.000', '@message': 'later' },
      { '@timestamp': '2026-12-20 01:00:00.000', '@message': 'earlier' },
    ] });
    for (const [service, group] of [['web', 'app'], ['worker', 'app'], ['image', 'app'], ['nginx', 'nginx']]) {
      const r = staging('--service', service, '--text', 'some words');
      expect(r.status, r.out).toBe(0);
      expect(r.stdout.indexOf('earlier')).toBeLessThan(r.stdout.indexOf('later'));
      const query = r.calls.split('aws logs start-query').pop()!;
      expect(query).toContain(`--log-group-names /footbag/staging/${group} `);
      expect(query).toContain(`@logStream = "${service}"`);
      expect(query).toContain('like "some words"');
    }
  });

  it.each([['--service', 'nginx'], ['--request', REQUEST]])('masks tokens and searched names in the lines %s prints', (...mode) => {
    // Defect caught: a password-reset link that still works, or the name a
    // member looked up, put on the terminal by the plain line view.
    answers({ rows: [{ '@timestamp': '2026-12-20 01:00:00.000', '@message': 'request: "GET /password/reset/tokentokentoken HTTP/1.1", referrer: "/members?q=Fixture", then "%3Fq%3DFixture"' }] });
    const r = staging(...mode);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('/password/reset/[redacted]');
    expect(r.out).not.toContain('tokentokentoken');
    expect(r.out).not.toContain('Fixture');
  });

  it('leaves nothing it read on disk', () => {
    answers({ rows: [{ '@timestamp': '2026-12-20 01:00:00.000', '@message': 'private line' }] });
    const r = staging('--service', 'web');
    expect(r.status, r.out).toBe(0);
    expect(readdirSync(join(work, 'tmp'))).toEqual([]);
  });
});

describe('a search that did not answer never reads as nothing found', () => {
  it.each([
    ['refused', {}, { START_FAIL: '1' }, /AccessDeniedException/],
    ['failed', { status: 'Failed' }, {}, /ended Failed/],
    ['out of time', { status: 'Running', rows: [] }, { SEARCH_LOGS_WAIT_SECS: '0' }, /did not finish/],
  ])('reports a query that was %s as an error', (_label, answer, env, said) => {
    // Defect caught: an outage read as quiet because the search itself broke.
    answers(answer);
    const r = run(['--target', 'staging', '--service', 'web'], env);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(said);
    expect(r.out).not.toMatch(/no line matched/i);
    // One abandoned part way is stopped, so it does not go on scanning.
    expect(r.calls.includes('aws logs stop-query')).toBe('SEARCH_LOGS_WAIT_SECS' in env);
  });

  it('says a result cut short by the limit is not the whole of it', () => {
    // Defect caught: the first thousand lines of a flood read as all of them.
    answers({ rows: [{ '@timestamp': '2026-12-20 01:00:00.000', '@message': 'x' }], matched: 5400 });
    const r = staging('--service', 'web');
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/cut short: 1 of 5400/);
  });

  it('answers not proved when no line was scanned, and plainly when lines were and none matched', () => {
    // Defect caught: logs that never shipped reported as a request that never
    // happened; or a real "no such line" reported as a fault.
    answers({ scanned: 0 });
    expect(staging('--request', REQUEST).status).toBe(3);
    answers({ scanned: 900 });
    const none = staging('--request', REQUEST);
    expect(none.status, none.out).toBe(0);
    expect(none.stdout).toMatch(/no line matched/i);
    // The other services' lines are scanned too, so a silent one proves nothing.
    expect(staging('--service', 'worker').status).toBe(3);
  });

  it('says when the window reaches back past what a log group keeps', () => {
    // Defect caught: lines already expired read as never written.
    answers({ rows: [{ '@timestamp': '2026-12-20 01:00:00.000', '@message': 'x' }] });
    const r = staging('--service', 'nginx', '--hours', String(15 * 24));
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/\/footbag\/staging\/nginx keeps 14 days/);
    expect(staging('--service', 'nginx', '--hours', String(14 * 24)).status).toBe(0);
  });
});

describe('--check: what arrives', () => {
  const tf = readFileSync(join(REPO, 'terraform/staging/cloudfront.tf'), 'utf8');
  const listed = [...tf.slice(tf.indexOf('record_fields = [')).split(']\n')[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

  function cloudfront(fields: string[]): void {
    writeFileSync(join(work, 'newest.json'), JSON.stringify({ Key: 'a/b.gz', LastModified: new Date(Date.now() - DAY).toISOString() }));
    writeFileSync(join(work, 'cloudfront.gz'), gzipSync(`#Version: 1.0\n#Fields: ${fields.join(' ')}\nprivate-value\t203.0.113.9\n`));
  }

  it('gives each stream\'s last arrival and the field names of the newest CloudFront log, no value', () => {
    cloudfront(listed);
    const r = staging('--check');
    expect(r.status, r.out).toBe(0);
    for (const s of ['web', 'worker', 'image', 'nginx']) expect(r.stdout).toMatch(new RegExp(`${s} +last line \\d{4}-`));
    expect(r.stdout).toContain(`${listed.length} fields`);
    expect(r.out).not.toContain('private-value');
    expect(r.out).not.toContain('203.0.113.9');
  });

  it('does not prove a stream that is missing or silent', () => {
    // Defect caught: a container whose lines stopped shipping, found only when
    // an incident needs them.
    cloudfront(listed);
    writeFileSync(join(work, 'streams-app.json'), streams({ web: 1, worker: 30 }));
    const r = staging('--check');
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/image.*no stream/);
    expect(r.out).toMatch(/worker.*no line in the last 24 hours/);
  });

  it('fails a CloudFront log that carries a field nobody listed', () => {
    // Defect caught: the query string, which can hold the name a member
    // searched for, delivered to storage while the configuration says it is not.
    cloudfront([...listed, 'cs-uri-query']);
    const r = staging('--check');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/not listed.*cs-uri-query/);
  });
});

describe('refusals', () => {
  it.each([
    [['--problems'], 'no target'],
    [['--target', 'staging'], 'no mode'],
    [['--target', 'staging', '--problems', '--service', 'web'], 'two modes'],
    [['--target', 'staging', '--request', 'abc'], 'a request id of the wrong shape'],
    [['--target', 'staging', '--service', 'db'], 'an unknown service'],
    [['--target', 'staging', '--problems', '--hours', '0'], 'no hours'],
    [['--target', 'staging', '--problems', '--hours', '2161'], 'more hours than any log is kept'],
    [['--target', 'staging', '--problems', '--text', 'x'], 'text without a service'],
    [['--target', 'staging', '--service', 'web', '--text', 'a" | limit 1'], 'text that would end the query string'],
  ])('refuses %j (%s) before reading anything', (args) => {
    const r = run(args as string[]);
    expect(r.status, r.out).toBe(2);
    expect(r.calls).toBe('');
  });
});
