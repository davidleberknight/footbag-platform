/**
 * scripts/rotate-internal-event-secret.sh: replaces the secret the web
 * container and the workers share inside a deployed host, in the host env file,
 * then restarts the stack so every container loads it.
 *
 * Driven end to end against a stand-in host. The stand-in ssh client answers
 * the environment question from a file, and runs the root-side body for real
 * on a copy of an env file in the case directory, with stand-in host tools:
 * `openssl` gives a known value, `chown` and `stat` stand in for the root
 * ownership a test cannot give, and `mv` records, at the moment it is called,
 * whether the env file and the copy replacing it each hold the line. The
 * restart is a stand-in recording how it was started. Every argument list a
 * stand-in receives is logged, so the cases can assert the value never reached
 * one. Production's password is typed at a pseudo-terminal, and no production
 * credential file exists in any case's home directory.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { connectingAs, SHARED_ACCOUNT } from '../fixtures/sshConfigStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/rotate-internal-event-secret.sh');

const PASSWORD = 'stub-sudo-password';
const OLD = 'a'.repeat(64);
const NEW = '0123456789abcdef'.repeat(4);
const BEFORE = [
  'FOOTBAG_ENV=staging',
  'PUBLIC_BASE_URL=https://footbag-staging.example.invalid',
  `INTERNAL_EVENT_SECRET=${OLD}`,
  'LOG_LEVEL=warn',
];

let work: string;
let home: string;
let hostDir: string;
let envFile: string;

const file = (name: string) => join(work, name);
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf-8') : '');
const sessions = () => read(file('argv.log')).split('\n').filter((l) => l.startsWith('ssh '));
const rotateSessions = () => sessions().filter((l) => !l.includes('footbag-host-identity'));

beforeEach(() => {
  work = createScratchDir('rotate-internal-event-secret');
  home = join(work, 'home');
  mkdirSync(join(home, 'AWS'), { recursive: true });
  writeFileSync(join(home, 'AWS', 'AWS_OPERATOR.txt'), `${PASSWORD}\n`, { mode: 0o600 });
  hostDir = join(work, 'srv-footbag');
  mkdirSync(hostDir);
  envFile = join(hostDir, 'env');
  writeFileSync(envFile, `${BEFORE.join('\n')}\n`, { mode: 0o600 });
  const bin = join(work, 'bin');
  mkdirSync(bin);
  const exe = (name: string, lines: string[]) =>
    writeFileSync(join(bin, name), ['#!/usr/bin/env bash', `W=${JSON.stringify(work)}`, ...lines].join('\n') + '\n', { mode: 0o755 });
  // The real tool of the same name, behind the stand-in on PATH.
  const real = (name: string) => `"$(type -P -a ${name} | grep -v "^$W/bin/" | head -n 1)"`;
  exe('openssl', [
    'echo "openssl $*" >> "$W/argv.log"',
    '[[ -f "$W/openssl-bad" ]] && { echo "not-hex"; exit 0; }',
    `printf '%s\\n' ${JSON.stringify(NEW)}`,
  ]);
  exe('chown', ['echo "chown $*" >> "$W/argv.log"']);
  exe('stat', [
    'echo "stat $*" >> "$W/argv.log"',
    `if [[ "$1 $2" == "-c %a %U:%G" ]]; then echo "$(${real('stat')} -c %a "$3") root:root"; exit 0; fi`,
    `exec ${real('stat')} "$@"`,
  ]);
  exe('mv', [
    'echo "mv $*" >> "$W/argv.log"',
    'src="${@: -2:1}"; dest="${@: -1}"',
    'same=0; [[ "$(dirname "$src")" == "$(dirname "$dest")" ]] && same=1',
    'd=$(grep -c "^INTERNAL_EVENT_SECRET=" "$dest"); s=$(grep -c "^INTERNAL_EVENT_SECRET=" "$src")',
    'echo "samedir=$same dest-lines=$d src-lines=$s" >> "$W/mv.log"',
    `exec ${real('mv')} "$@"`,
  ]);
  // The host: the environment question answered from a file, and the rotate
  // session run for real once sudo's password line is consumed, with the env
  // file the operator side names mapped onto the case's copy.
  exe('ssh-host', [
    'echo "ssh $*" >> "$W/argv.log"',
    'cmd="${!#}"',
    'IFS= read -r pass',
    `[[ "$pass" == ${JSON.stringify(PASSWORD)} ]] || { cat >/dev/null; exit 1; }`,
    'case "$cmd" in',
    '  *footbag-host-identity*)',
    '    cat >/dev/null',
    '    printf -- "---FOOTBAG-HOST-ENV---\\n%s\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n" "$(cat "$W/hostenv" 2>/dev/null || echo staging)"; exit 0 ;;',
    '  *" bash")',
    `    sed 's|^HOST_ENV_PATH=/srv/footbag/env$|HOST_ENV_PATH=${envFile}|' | PATH="$W/bin:$PATH" bash; exit $? ;;`,
    'esac',
    'exit 99',
  ]);
  // A stand-in for scripts/restart-host.sh recording how it was started.
  exe('restart-host', [
    'IFS= read -r line || true',
    'echo "restart" >> "$W/argv.log"',
    '{ echo "ARGS=$*"; echo "STDIN=$line"; echo "MARKER=${FOOTBAG_HOST_PASSWORD_HANDOFF-unset}"; echo "REPORT=${FOOTBAG_CR_REPORT_TO:+set}"; } > "$W/restart.seen"',
    'exit "$(cat "$W/restart-exit" 2>/dev/null || echo 0)"',
  ]);
  writeFileSync(file('known_hosts'), 'footbag-staging ssh-ed25519 AAAAstub\nfootbag-production ssh-ed25519 AAAAstub\n', { mode: 0o600 });
});
afterEach(() => removeScratch(work));

function env(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {
    ...process.env,
    ...connectingAs(SHARED_ACCOUNT, work),
    HOME: home,
    FOOTBAG_HOST_SSH_BIN: join(work, 'bin', 'ssh-host'),
    ROTATE_INTERNAL_EVENT_SECRET_RESTART: join(work, 'bin', 'restart-host'),
    FOOTBAG_KNOWN_HOSTS: file('known_hosts'),
    HOST_DB_LOCK_FILE: file('db.lock'),
    FOOTBAG_CR_REPORT_TO: '',
  };
  delete e.FOOTBAG_HOST_PASSWORD_HANDOFF;
  delete e._FOOTBAG_PROD_PASS;
  return e;
}

/** Staging, with the credential file's password on stdin and no terminal. */
function runStaging(args = ['--target', 'staging']) {
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', input: `${PASSWORD}\n`, env: env(), ...SPAWN_GUARD });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Production at a terminal: the password typed first, then the confirmation. */
function runProduction(typed: string[]) {
  writeFileSync(file('hostenv'), 'production\n');
  const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)} --target production; echo "EXIT=$?"`, { typed, env: env() });
  const m = r.stdout.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out: r.stdout };
}

const envLines = () => read(envFile).split('\n').filter(Boolean);

describe('rotate-internal-event-secret.sh on staging', () => {
  it('replaces only the one line, in place, then restarts with the password handed down a pipe', () => {
    // Defect caught: a rotation that drops or reorders other host values, leaves
    // the file readable by others, never restarts so the containers keep the
    // old value, or starts the restart without the password it needs.
    const r = runStaging();
    expect(r.status, r.stderr).toBe(0);
    expect(envLines()).toEqual([BEFORE[0], BEFORE[1], `INTERNAL_EVENT_SECRET=${NEW}`, BEFORE[3]]);
    expect((statSync(envFile).mode & 0o777).toString(8)).toBe('600');
    const restart = read(file('restart.seen'));
    expect(restart).toContain('ARGS=--target staging');
    expect(restart).toContain(`STDIN=${PASSWORD}`);
    expect(restart).toContain('MARKER=unset');
    expect(restart).toContain('REPORT=set');
    // The restart follows the replacement, never the other way round.
    const log = read(file('argv.log'));
    expect(log.indexOf('restart')).toBeGreaterThan(log.indexOf('mv '));
  });

  it('never leaves the env file without the line, and never shows the value', () => {
    // Defect caught: the file truncated and rewritten in place, so a container
    // starting in that instant finds no secret and the stack fails to start;
    // or the value printed where a captured log keeps it.
    const r = runStaging();
    expect(r.status, r.stderr).toBe(0);
    // Renamed over the file from beside it, each side holding the line.
    expect(read(file('mv.log')).trim()).toBe('samedir=1 dest-lines=1 src-lines=1');
    expect(readdirSync(hostDir)).toEqual(['env']);
    for (const secret of [NEW, OLD]) {
      expect(r.stdout + r.stderr).not.toContain(secret);
      expect(read(file('argv.log'))).not.toContain(secret);
    }
  });

  it.each([
    ['has no line', BEFORE.filter((l) => !l.startsWith('INTERNAL_EVENT_SECRET='))],
    ['has two lines', [...BEFORE, `INTERNAL_EVENT_SECRET=${'b'.repeat(64)}`]],
  ])('refuses an env file that %s, changing nothing and restarting nothing', (_label, lines) => {
    // Defect caught: a file the deploy never seeded given a line by guesswork,
    // or one of two conflicting lines replaced while the other stays in force.
    const body = `${lines.join('\n')}\n`;
    writeFileSync(envFile, body, { mode: 0o600 });
    const r = runStaging();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not exactly one\. The deploy seeds it; deploy first/);
    expect(read(envFile)).toBe(body);
    expect(existsSync(file('restart.seen'))).toBe(false);
  });

  it('warns, naming what it was, when the env file it replaced was not 600 root:root', () => {
    // Defect caught: an env file another reader relied on, found readable
    // beyond root, silently tightened to 600 root:root, so that reader stops
    // working with nothing in the report saying the rotation changed it.
    chmodSync(envFile, 0o640);
    const r = runStaging();
    expect(r.status, r.stderr).toBe(0);
    expect((statSync(envFile).mode & 0o777).toString(8)).toBe('600');
    expect(r.stderr).toMatch(/---FOOTBAG-PROBLEM--- WARN .*was '640 root:root' before this run and is now 600 root:root/);
    expect(r.stderr).toMatch(/DONE WITH WARNINGS/);
  });

  it('refuses while a deploy is running on the host, changing nothing and restarting nothing', () => {
    // Defect caught: a rotation beside a deploy, which rewrites the same file
    // and on its way out shreds every copy staged beside it: the new value is
    // lost, or the file the host boots from is the one shredded.
    const holder = spawnSync('bash', ['-c', [
      `echo "code deploy, process 1, started now" > ${JSON.stringify(file('db.lock'))}`,
      `exec {fd}>>${JSON.stringify(file('db.lock'))}; flock -n "$fd"`,
      `bash ${JSON.stringify(SCRIPT)} --target staging`,
    ].join('\n')], { encoding: 'utf-8', input: `${PASSWORD}\n`, env: { ...process.env, ...env() }, ...SPAWN_GUARD });
    expect(holder.status).toBe(1);
    expect(holder.stderr).toMatch(/another database operation is running on this host \(code deploy/);
    expect(envLines()).toEqual(BEFORE);
    expect(existsSync(file('restart.seen'))).toBe(false);
  });

  it('refuses a value that is not 64 hex characters, changing nothing', () => {
    // Defect caught: a failed or odd openssl output written in as the secret.
    writeFileSync(file('openssl-bad'), '');
    const r = runStaging();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/did not give a 64-character hex value/);
    expect(envLines()).toEqual(BEFORE);
    expect(readdirSync(hostDir)).toEqual(['env']);
    expect(existsSync(file('restart.seen'))).toBe(false);
  });

  it('refuses a host that records another environment, before anything changes', () => {
    // Defect caught: the secret of the wrong host replaced because the alias
    // pointed at it.
    writeFileSync(file('hostenv'), 'production\n');
    const r = runStaging();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/records FOOTBAG_ENV=production/);
    expect(rotateSessions()).toEqual([]);
    expect(envLines()).toEqual(BEFORE);
    expect(existsSync(file('restart.seen'))).toBe(false);
  });

  it('fails when the restart fails, saying the file already holds the new value', () => {
    // Defect caught: a run reported done while the stack never came back, or
    // a failure that leaves the operator unsure whether the file changed.
    writeFileSync(file('restart-exit'), '1');
    const r = runStaging();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the restart failed \(exit 1\)\. \/srv\/footbag\/env already holds the new value.*bash scripts\/restart-host\.sh --target staging/);
    expect(envLines()).toContain(`INTERNAL_EVENT_SECRET=${NEW}`);
  });

  it('refuses a run with no target, before any work', () => {
    const r = runStaging([]);
    expect(r.status).toBe(2);
    expect(sessions()).toEqual([]);
  });
});

describe('rotate-internal-event-secret.sh on production', () => {
  it('refuses with no terminal, before reaching the host', () => {
    // Defect caught: production's secret replaced by a run nobody typed the
    // password into, such as a password redirected from an old file.
    writeFileSync(file('hostenv'), 'production\n');
    const r = runStaging(['--target', 'production']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(sessions()).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('changes nothing when APPLY is not typed', () => {
    // Defect caught: production's secret replaced and its stack restarted
    // although the operator declined.
    const r = runProduction([`${PASSWORD}\n`, 'no\n']);
    expect(r.status, r.out).toBe(1);
    expect(rotateSessions()).toEqual([]);
    expect(envLines()).toEqual(BEFORE);
    expect(existsSync(file('restart.seen'))).toBe(false);
  });

  it.skipIf(!HAS_PTY_DRIVER)('asks the password once and hands it to the restart with the marker', () => {
    // Defect caught: production's restart asking for the password a second
    // time after the operator already typed it, or reading it from a redirect.
    const r = runProduction([`${PASSWORD}\n`, 'APPLY\n']);
    expect(r.status, r.out).toBe(0);
    expect(envLines()).toContain(`INTERNAL_EVENT_SECRET=${NEW}`);
    const restart = read(file('restart.seen'));
    expect(restart).toContain('ARGS=--target production');
    expect(restart).toContain(`STDIN=${PASSWORD}`);
    expect(restart).toContain('MARKER=1');
    expect(r.out.split('Host sudo password for footbag-production:').length - 1).toBe(1);
  });
});
