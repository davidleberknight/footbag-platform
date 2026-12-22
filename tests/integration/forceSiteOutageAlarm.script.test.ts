/**
 * scripts/force-site-outage-alarm.sh: the real outage that proves production's
 * 5xx, availability and web container alarms before go-live. The run takes
 * production down on purpose, so what matters most is that it refuses to
 * start anywhere it should not (a live production, an unread marker, a fault
 * already present) and that every way it ends after the stop brings the site
 * back. Every child script, ssh, curl, terraform and aws is a stand-in; the
 * stand-in edge answers 503 while the stand-in host has the web container
 * stopped.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/force-site-outage-alarm.sh');
const PASSWORD = 'fixture-sudo-password';
const FIVE = 'footbag-production-cloudfront-5xx';
const SITE = 'footbag-production-site-unavailable';
const WEB = 'footbag-production-container-unhealthy-web';

let dir: string;
let bin: string;
let calls: string;
let sessions: string;
let stopped: string;

const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
const restarts = () => read(calls).split('\n').filter((l) => l.startsWith('restart-host.sh '));
const stops = () => read(sessions);

/** describe-alarms text answers: the three alarms in one state. */
const all = (s: string) => [FIVE, SITE, WEB].map((n) => `${n}\\t${s}\\n`).join('');
/** The same, with the availability alarm still firing. */
const siteFiring = `${FIVE}\\tOK\\n${SITE}\\tALARM\\n${WEB}\\tOK\\n`;
/** How many times the alarms were read. */
const alarmReads = () => Number(read(join(dir, 'alarm-calls')).trim() || 0);

beforeEach(() => {
  dir = createScratchDir('force-site-outage-alarm');
  bin = join(dir, 'bin');
  mkdirSync(bin);
  calls = join(dir, 'calls.log');
  sessions = join(dir, 'sessions.log');
  stopped = join(dir, 'web-stopped');
  // The restart logs "<args>\t<stdin is a tty>\t<stdin line 1>\t<how it came>",
  // how being "handed on" for a marked pipe, and brings the web container back
  // unless told to fail; RESTART_RCS gives the exit for each successive call.
  writeFileSync(join(bin, 'restart-host.sh'), [
    '#!/usr/bin/env bash',
    'tty=0; [ -t 0 ] && tty=1',
    'how="unmarked"; [[ "${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" == 1 ]] && { [[ -p /dev/stdin ]] && how="handed on" || how="marked, not a pipe"; }',
    'line=""; if [ "$tty" = 0 ]; then IFS= read -r line || line=""; fi',
    `printf '%s\\t%s\\t%s\\t%s\\n' "restart-host.sh $*" "$tty" "$line" "$how" >> ${JSON.stringify(calls)}`,
    `n=$(grep -c '^restart-host.sh ' ${JSON.stringify(calls)})`,
    'IFS=, read -r -a rcs <<<"${RESTART_RCS:-0}"',
    'rc="${rcs[$((n - 1))]:-${rcs[-1]}}"',
    `[ "$rc" = 0 ] && rm -f ${JSON.stringify(stopped)}`,
    'exit "$rc"',
  ].join('\n'));
  writeFileSync(join(bin, 'curl'), [
    '#!/usr/bin/env bash',
    // CURL_SEQ: successive answers split on ",", the last repeating.
    'if [ -n "${CURL_SEQ:-}" ]; then',
    `  n="$(cat ${JSON.stringify(join(dir, 'curl-calls'))} 2>/dev/null || echo 0)"; echo $((n + 1)) > ${JSON.stringify(join(dir, 'curl-calls'))}`,
    '  IFS=, read -r -a codes <<<"$CURL_SEQ"; printf "%s" "${codes[$n]:-${codes[-1]}}"',
    'elif [ -n "${CURL_FORCE:-}" ]; then printf "%s" "$CURL_FORCE"',
    `elif [ -e ${JSON.stringify(stopped)} ]; then printf 503`,
    'else printf 200; fi',
  ].join('\n'));
  writeFileSync(join(bin, 'terraform'), '#!/usr/bin/env bash\necho edge.example.invalid\n');
  // The host: answers the alias lookup and the identity question; any other
  // session is the stop, which is recorded and stops the web container.
  writeFileSync(join(bin, 'ssh'), [
    '#!/usr/bin/env bash',
    hostIdentityAnswer(),
    'for a in "$@"; do',
    '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.40\\nuser footbag\\n"; exit 0; fi',
    'done',
    `cat >> ${JSON.stringify(sessions)}`,
    '[ "${STOP_RC:-0}" = 0 ] || exit "$STOP_RC"',
    `touch ${JSON.stringify(stopped)}`,
  ].join('\n'));
  // STUB_ALARMS: successive describe-alarms answers split on "~", the last
  // repeating. Not ALARMS, which the script's own array would overwrite. The
  // answer FAIL is a read AWS refuses.
  writeFileSync(join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    `S=${JSON.stringify(dir)}`,
    'case "$1 $2" in',
    '  "ssm get-parameter")',
    '    [[ -n "${LIVE_FAIL:-}" ]] && { echo "An error occurred (AccessDeniedException)" >&2; exit 254; }',
    '    printf "%s\\n" "${LIVE-false}" ;;',
    '  "cloudwatch describe-alarms")',
    '    n="$(cat "$S/alarm-calls" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$S/alarm-calls"',
    '    IFS="~" read -r -a answers <<<"${STUB_ALARMS-}"',
    '    answer=""; if (( ${#answers[@]} )); then answer="${answers[$n]:-${answers[-1]}}"; fi',
    '    [[ "$answer" == FAIL ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }',
    '    printf "%b" "$answer" ;;',
    '  *) echo "stand-in aws: unhandled $*" >&2; exit 2 ;;',
    'esac',
  ].join('\n'));
  for (const f of ['restart-host.sh', 'curl', 'terraform', 'ssh', 'aws']) chmodSync(join(bin, f), 0o755);
  writeFileSync(join(dir, 'pin'), '[203.0.113.40]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n', { mode: 0o644 });
});

afterEach(() => removeScratch(dir));

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...awsIdentityStubEnv(dir),
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    FOOTBAG_KNOWN_HOSTS: join(dir, 'pin'),
    TF_OUTPUT_BIN: join(bin, 'terraform'),
    FORCE_SITE_OUTAGE_AWS_BIN: join(bin, 'aws'),
    FORCE_SITE_OUTAGE_CURL_BIN: join(bin, 'curl'),
    FORCE_SITE_OUTAGE_RESTART: join(bin, 'restart-host.sh'),
    FORCE_SITE_OUTAGE_POLL_SECS: '0',
    FORCE_SITE_OUTAGE_WAIT_MINUTES: '1',
    STUB_ALARMS: `${all('OK')}~${all('ALARM')}~${all('OK')}`,
    ...extra,
  };
}

/** The script at a terminal, as an operator runs it: the password typed first, then `answers`. */
function force(answers: string[], extra: Record<string, string> = {}) {
  const inner = `bash ${JSON.stringify(SCRIPT)} --target production; echo "EXIT=$?"`;
  const r = spawnAtTerminal(inner, { typed: [PASSWORD, ...answers].map((a) => `${a}\n`), env: env(extra) });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out };
}

describe('the target', () => {
  it('takes production only, pointing staging at its own drill', () => {
    // Defect caught: an outage made on the environment the incident drill owns,
    // or on a default nobody named.
    for (const args of [[], ['--target', 'staging']]) {
      const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', input: `${PASSWORD}\n`, env: env(), ...SPAWN_GUARD });
      expect(r.status, args.join(' ')).toBe(2);
    }
    const staging = spawnSync('bash', [SCRIPT, '--target', 'staging'], { encoding: 'utf8', input: '', env: env(), ...SPAWN_GUARD });
    expect(staging.stderr + staging.stdout).toMatch(/incident-drill\.sh --target staging/);
    expect(stops()).toBe('');
  });

  it('refuses a run with no terminal before anything is read', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production'], { encoding: 'utf8', input: `${PASSWORD}\n`, env: env(), ...SPAWN_GUARD });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/no terminal/);
    expect(stops()).toBe('');
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('refusals before the stop', () => {
  it.each([
    ['production marked live', { LIVE: 'true' }, /the production-live marker reads 'true', not 'false'/],
    ['an unread live marker', { LIVE_FAIL: '1' }, /could not read the production-live marker: An error occurred \(AccessDeniedException\)/],
    ['an alarm absent under the migration notice', { STUB_ALARMS: `${SITE}\\tOK\\n${WEB}\\tOK\\n` }, new RegExp(`the alarm ${FIVE} does not exist`)],
    ['an alarm still firing when the wait ends', { STUB_ALARMS: `${siteFiring}~${FIVE}\\tOK\\n${SITE}\\tOK\\n${WEB}\\tINSUFFICIENT_DATA\\n`, FORCE_SITE_OUTAGE_WAIT_MINUTES: '0' }, new RegExp(`did not all read OK within 0 minutes: ${WEB} \\(INSUFFICIENT_DATA\\)\\.`)],
    ['alarms that stop being readable while it waits', { STUB_ALARMS: `${siteFiring}~FAIL` }, /could not be read while waiting for OK\. Nothing was stopped/],
    ['a site that goes down while it waits', { STUB_ALARMS: `${siteFiring}~${all('OK')}`, CURL_SEQ: '200,502' }, /answers 502, not 200/],
    ['an edge already failing', { CURL_FORCE: '502' }, /answers 502, not 200/],
  ])('refuses %s, stopping nothing', (_label, extra, said) => {
    // Defect caught: a real outage made on a live production, or over a fault
    // already present, which the proof would then hide.
    const r = force([], extra);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(said);
    expect(stops()).toBe('');
    expect(restarts()).toEqual([]);
  });

  it('refuses a site that is down at once, without waiting on its alarm', () => {
    // Defect caught: an operator held through the whole wait, on a site that
    // was already down, before being told so.
    const r = force([], { STUB_ALARMS: siteFiring, CURL_FORCE: '502' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/answers 502, not 200/);
    expect(alarmReads()).toBe(1);
    expect(stops()).toBe('');
  });

  it('stops nothing on any answer but APPLY', () => {
    const r = force(['apply']);
    expect(r.status).toBe(1);
    expect(stops()).toBe('');
  });

  it('refuses an identity other than the directly authenticated operator', () => {
    const r = force([], awsIdentityStubEnv(dir, { arn: 'arn:aws:sts::111111111111:assumed-role/FootbagDevTester/s' }));
    expect(r.status).toBe(1);
    expect(stops()).toBe('');
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('the outage and its recovery', () => {
  it('stops web, sees all three alarms fire, restarts, and sees them clear', () => {
    // Defect caught: an outage proof that reports success without each alarm
    // having changed, or a restart handed the password in a way it cannot read,
    // or without the handoff marker, so it asks at the terminal a second time.
    const r = force(['APPLY']);
    expect(r.status, r.out).toBe(0);
    expect(r.out.split('Host sudo password for footbag-production: ').length - 1, r.out).toBe(1);
    expect(stops().split('\n')[0]).toBe(PASSWORD);
    expect(stops()).toMatch(/docker compose stop web|compose stop web/);
    expect(restarts()).toEqual([`restart-host.sh --target production\t0\t${PASSWORD}\thanded on`]);
    expect(r.out).toMatch(/all three outage alarms fired on a real outage \(the edge answered 503\)/);
    expect(r.out).toMatch(/all three outage alarms cleared and the edge answers 200/);
  });

  it.each([
    ['still firing', siteFiring],
    ['not yet holding data', siteFiring.replace('ALARM', 'INSUFFICIENT_DATA')],
  ])('waits for an alarm %s after a deploy, then makes its outage', (_label, unsettled) => {
    // Defect caught: the production sitting stopped by an alarm that was only
    // clearing, with no fault behind it.
    const r = force(['APPLY'], { STUB_ALARMS: `${unsettled}~${unsettled}~${all('OK')}~${all('ALARM')}~${all('OK')}` });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Nothing has been stopped.');
    expect(r.out).toMatch(/all three outage alarms fired on a real outage/);
    expect(r.out).toMatch(/all three outage alarms cleared and the edge answers 200/);
    expect(restarts()).toHaveLength(1);
  });

  it('fails when an alarm never fires, and still brings the site back', () => {
    // Defect caught: an alarm bound to the wrong distribution or container
    // passing the proof; or a failed proof that leaves production down.
    const r = force(['APPLY'], { STUB_ALARMS: `${all('OK')}~${FIVE}\\tALARM\\n${SITE}\\tALARM\\n${WEB}\\tOK\\n~${all('OK')}`, FORCE_SITE_OUTAGE_WAIT_MINUTES: '0' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/did not all reach ALARM/);
    expect(restarts()).toHaveLength(1);
    expect(existsSync(stopped)).toBe(false);
  });

  it('restarts on the way out when the stop itself fails part way', () => {
    // Defect caught: a stop that took effect but reported failure, leaving the
    // site down with no restart.
    const r = force(['APPLY'], { STOP_RC: '1' });
    expect(r.status).toBe(1);
    expect(restarts()).toHaveLength(1);
  });

  it('sends no restart when the host refused the stop because another operation holds it', () => {
    // Defect caught: production's app started under a restore or a deploy that
    // has it stopped, so members write into a database about to be replaced.
    const r = force(['APPLY'], { STOP_RC: '4' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/another operation holds footbag-production.*nothing was stopped/);
    expect(stops()).toContain('host_db_lock() {');
    expect(restarts()).toEqual([]);
  });

  it('tries the restart again on the way out when the first one fails', () => {
    // Defect caught: one failed restart ending the run with production down.
    const r = force(['APPLY'], { RESTART_RCS: '1,0' });
    expect(r.status).toBe(1);
    expect(restarts()).toHaveLength(2);
    expect(existsSync(stopped)).toBe(false);
  });
});
