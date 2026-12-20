/**
 * scripts/force-media-delete-alarm.sh: the real trigger for the member-media
 * mass-delete alarm. One more throwaway object than the alarm's threshold is
 * written under the drill folder and deleted in one multi-object call; the run
 * must then remove every version of that folder from the bucket and its backup
 * copy, on every way out, and touch nothing else. Each refusal sits beside a
 * run the same guard lets through.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/force-media-delete-alarm.sh');
const MAIN = 'footbag-staging-media';
const DR = 'footbag-staging-media-dr';
const ALARM = 'footbag-staging-media-mass-delete';

/**
 * The stand-in AWS CLI. state.json holds, per bucket, its entries in write
 * order: { Key, VersionId, marker }. A write or delete marker in the served
 * bucket is replicated to the backup unless NO_REPLICATION is set; a version
 * removed by id is not, as S3 does not replicate a version delete. ALARMS is
 * the alarm's successive answers split on "~", the last repeating. Every call
 * is appended to calls.log.
 */
const STUB_AWS = String.raw`#!/usr/bin/env python3
import json, os, sys
here = os.environ['STUB_STATE']
path = os.path.join(here, 'state.json')
state = json.load(open(path))
args = sys.argv[1:]
open(os.path.join(here, 'calls.log'), 'a').write(' '.join(args) + '\n')
def opt(n):
    return args[args.index(n) + 1] if n in args else None
def save():
    json.dump(state, open(path, 'w'))
def add(bucket, key, marker):
    state['counter'] += 1
    e = {'Key': key, 'VersionId': 'v%d' % state['counter'], 'marker': marker}
    state['buckets'].setdefault(bucket, []).append(e)
    if bucket == os.environ['MAIN'] and not os.environ.get('NO_REPLICATION'):
        state['buckets'].setdefault(os.environ['DR'], []).append(dict(e))
cmd = ' '.join(args[:2])
if cmd == 'cloudwatch describe-alarms':
    n = state['alarm_calls']; state['alarm_calls'] += 1; save()
    answers = os.environ.get('ALARMS', '').split('~')
    a = answers[min(n, len(answers) - 1)]
    print(a.replace('\\t', '\t') if a else 'None\tNone')
elif cmd == 's3 cp':
    src, dst = args[2], args[3][len('s3://'):]
    bucket, prefix = dst.split('/', 1)
    for f in sorted(os.listdir(src)):
        add(bucket, prefix + f, False)
    save()
elif cmd == 's3api list-object-versions':
    es = [e for e in state['buckets'].get(opt('--bucket'), []) if e['Key'].startswith(opt('--prefix') or '')]
    v = [{'Key': e['Key'], 'VersionId': e['VersionId']} for e in es if not e['marker']]
    d = [{'Key': e['Key'], 'VersionId': e['VersionId']} for e in es if e['marker']]
    out = {}
    if v: out['Versions'] = v
    if d: out['DeleteMarkers'] = d
    print(json.dumps(out) if out else '')
elif cmd == 's3api delete-objects':
    bucket = opt('--bucket')
    objs = json.load(open(opt('--delete')[len('file://'):]))['Objects']
    # DELETE_FAIL refuses the drill's delete of current objects, not a purge by version.
    if os.environ.get('DELETE_FAIL') and not any('VersionId' in o for o in objs):
        sys.stderr.write('An error occurred (AccessDenied) when calling the DeleteObjects operation: Access Denied\n')
        sys.exit(254)
    # DELETE_ERRORS: the call succeeds and lists every object as an error, the
    # way S3 answers a multi-object delete it refused per object.
    if os.environ.get('DELETE_ERRORS') and not any('VersionId' in o for o in objs):
        print(json.dumps({'Errors': [{'Key': o['Key'], 'Code': 'AccessDenied', 'Message': 'Access Denied'} for o in objs]}))
        sys.exit(0)
    if len(objs) > 1000:
        sys.stderr.write('An error occurred (MalformedXML) when calling the DeleteObjects operation\n')
        sys.exit(254)
    for o in objs:
        if 'VersionId' in o:
            state['buckets'][bucket] = [e for e in state['buckets'].get(bucket, []) if e['VersionId'] != o['VersionId']]
        else:
            add(bucket, o['Key'], True)
    save()
    print('{}')
else:
    sys.stderr.write('stand-in aws: unhandled %s\n' % ' '.join(args))
    sys.exit(2)
`;

let work: string;
let st: string;
let bin: string;

const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
const calls = () => read(join(st, 'calls.log')).split('\n').filter(Boolean);
const deleteCalls = (bucket: string) => calls().filter((c) => c.startsWith('s3api delete-objects') && c.includes(`--bucket ${bucket} `));
const entries = (bucket: string) => (JSON.parse(read(join(st, 'state.json'))).buckets[bucket] ?? []) as Array<{ Key: string; marker: boolean }>;
const drillEntries = (bucket: string) => entries(bucket).filter((e) => e.Key.startsWith('drill/'));

beforeEach(() => {
  work = createScratchDir('force-media-delete-alarm');
  st = join(work, 'state');
  bin = join(work, 'bin');
  mkdirSync(st);
  mkdirSync(bin);
  // A member's photo in both buckets, which the drill must never touch.
  const keep = { Key: 'm1/detached/media_aaa-display.jpg', VersionId: 'v0', marker: false };
  writeFileSync(join(st, 'state.json'), JSON.stringify({ counter: 0, alarm_calls: 0, buckets: { [MAIN]: [keep], [DR]: [keep] } }));
  writeFileSync(join(bin, 'aws'), STUB_AWS);
  chmodSync(join(bin, 'aws'), 0o755);
});

afterEach(() => removeScratch(work));

/** describe-alarms answers: OK with threshold 3, then ALARM, then OK. */
const FIRES_AND_CLEARS = 'OK\\t3.0~ALARM\\t3.0~OK\\t3.0';

function env(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...awsIdentityStubEnv(work),
    FORCE_MEDIA_DELETE_ALARM_AWS_BIN: join(bin, 'aws'),
    FORCE_MEDIA_DELETE_ALARM_POLL_SECS: '0',
    FORCE_MEDIA_DELETE_ALARM_WAIT_MINUTES: '1',
    STUB_STATE: st, MAIN, DR,
    ALARMS: FIRES_AND_CLEARS, NO_REPLICATION: '', DELETE_FAIL: '',
    ...extra,
  };
}

/** A run with no terminal: anything it does before the confirmation. */
function run(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', input: '', env: env(extra), ...SPAWN_GUARD });
  return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

/** A run at a terminal, typing the answer when asked. */
function runAtTerminal(typed: string, extra: NodeJS.ProcessEnv = {}) {
  const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} --target staging </dev/null; echo "EXIT=$?"`, {
    typed: [`${typed}\n`],
    env: env(extra),
  });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out };
}

const writesMade = () => calls().filter((c) => c.startsWith('s3 cp') || c.startsWith('s3api delete-objects'));

describe('refusals before anything is written', () => {
  it('takes no default target, and reads the alarm once given one', () => {
    // Defect caught: a drill landing on whichever environment a default named.
    expect(run([]).status).toBe(2);
    expect(calls()).toEqual([]);
    run(['--target', 'staging']);
    expect(calls()[0]).toContain(`describe-alarms --alarm-names ${ALARM}`);
  });

  it('refuses an identity other than the directly authenticated operator', () => {
    // Defect caught: a run as a principal the backup copy refuses a version
    // delete to, leaving the drill folder there for thirty days.
    // Its own folder, so the default stub the run also writes cannot replace it.
    const other = join(work, 'other-identity');
    mkdirSync(other);
    const res = run(['--target', 'staging'], awsIdentityStubEnv(other, { arn: 'arn:aws:sts::111111111111:assumed-role/FootbagDevTester/s' }));
    expect(res.status).toBe(1);
    expect(calls()).toEqual([]);
  });

  it.each([
    ['missing', '', `the alarm ${ALARM} does not exist`],
    ['already in ALARM', 'ALARM\\t3.0', `the alarm ${ALARM} reads ALARM, not OK, before the run`],
    ['without a threshold', 'OK\\tNone', `the alarm ${ALARM} has no threshold`],
  ])('refuses an alarm %s before the run', (_label, answer, said) => {
    // Defect caught: a proof that cannot show its alarm change, read as a pass,
    // or a drill sized from nothing.
    const res = run(['--target', 'staging'], { ALARMS: answer });
    expect(res.status).toBe(1);
    expect(res.out).toContain(said);
    expect(writesMade()).toEqual([]);
  });

  it('asks on a terminal, and writes nothing without one', () => {
    // Defect caught: a bulk delete run with nobody having confirmed.
    const res = run(['--target', 'staging']);
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/no terminal to confirm on/);
    expect(writesMade()).toEqual([]);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('the drill, at a terminal', () => {
  it('writes nothing on any answer but APPLY', () => {
    const res = runAtTerminal('apply');
    expect(res.status).toBe(1);
    expect(writesMade()).toEqual([]);
  });

  it('deletes one more object than the threshold in one call, sees the alarm fire and clear, and leaves nothing of the drill in either bucket', () => {
    // Defect caught: a drill deleting no more than the threshold, which never
    // fires an alarm set to more than it; per-object deletes, which prove
    // nothing about the sweep a single multi-object call makes; a drill folder
    // left to restore and bill; or a member's photo touched.
    const res = runAtTerminal('APPLY');
    expect(res.status, res.out).toBe(0);
    const del = deleteCalls(MAIN);
    // The drill delete, then the version purge.
    expect(del).toHaveLength(2);
    expect(calls().filter((c) => c.startsWith('s3 cp'))).toHaveLength(1);
    expect(deleteCalls(DR)).toHaveLength(1);
    expect(drillEntries(MAIN)).toEqual([]);
    expect(drillEntries(DR)).toEqual([]);
    expect(entries(MAIN).map((e) => e.Key)).toEqual(['m1/detached/media_aaa-display.jpg']);
    expect(entries(DR).map((e) => e.Key)).toEqual(['m1/detached/media_aaa-display.jpg']);
    expect(res.out).toContain('fired on a real multi-object delete of 4 objects');
    expect(res.out).toContain('alarm cleared once the deletes stopped');
  });

  it('splits a delete above a thousand objects into calls S3 accepts', () => {
    // Defect caught: a threshold above a thousand making S3 refuse the drill's
    // one delete, so the alarm can never be proved at that setting.
    const res = runAtTerminal('APPLY', { ALARMS: 'OK\\t1500.0~ALARM\\t1500.0~OK\\t1500.0' });
    expect(res.status, res.out).toBe(0);
    expect(res.out).toContain('of 1501 objects');
    expect(drillEntries(MAIN)).toEqual([]);
    expect(drillEntries(DR)).toEqual([]);
  });

  it('fails when the alarm never fires, still removing the drill folder from both buckets', () => {
    // Defect caught: an alarm counting the wrong bucket's deletes passing the proof.
    const res = runAtTerminal('APPLY', { ALARMS: 'OK\\t3.0', FORCE_MEDIA_DELETE_ALARM_WAIT_MINUTES: '0' });
    expect(res.status).toBe(1);
    expect(res.out).toContain(`the alarm ${ALARM} did not reach ALARM`);
    expect(drillEntries(MAIN)).toEqual([]);
    expect(drillEntries(DR)).toEqual([]);
  });

  it('claims no clearing for an alarm that never fired', () => {
    // Defect caught: an alarm that stayed OK throughout reported as one that
    // cleared, which reads as half the proof standing.
    const res = runAtTerminal('APPLY', { ALARMS: 'OK\\t3.0', FORCE_MEDIA_DELETE_ALARM_WAIT_MINUTES: '0' });
    expect(res.status).toBe(1);
    expect(res.out).not.toContain('alarm cleared');
    expect(res.out.slice(res.out.indexOf('Not proven:'))).toContain('never fired');
  });

  it('removes what it wrote when the delete itself is refused', () => {
    // Defect caught: a run stopped part way leaving its throwaway objects
    // served from the media bucket and copied to the backup.
    const res = runAtTerminal('APPLY', { DELETE_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.out).toContain('the multi-object delete of the drill objects failed');
    expect(drillEntries(MAIN)).toEqual([]);
    expect(drillEntries(DR)).toEqual([]);
  });

  it('fails a delete S3 answered with a list of per-object errors, and still removes the drill folder', () => {
    // Defect caught: a multi-object delete that deleted nothing read as done,
    // because S3 answers it with success and lists the refusals in its body.
    const res = runAtTerminal('APPLY', { DELETE_ERRORS: '1' });
    expect(res.status).toBe(1);
    expect(res.out).toMatch(/the multi-object delete of the drill objects failed: drill\/\S+: AccessDenied/);
    expect(drillEntries(MAIN)).toEqual([]);
    expect(drillEntries(DR)).toEqual([]);
  });

  it('says so when replication has not carried the drill to the backup, and still clears the bucket', () => {
    // Defect caught: the backup purged before replication arrived, so the drill
    // objects land there afterwards with nobody told.
    const res = runAtTerminal('APPLY', { NO_REPLICATION: '1', FORCE_MEDIA_DELETE_ALARM_WAIT_MINUTES: '0' });
    expect(res.status).toBe(1);
    expect(res.out).toContain(`replication had not carried the whole drill folder to s3://${DR}`);
    expect(drillEntries(MAIN)).toEqual([]);
  });
});
