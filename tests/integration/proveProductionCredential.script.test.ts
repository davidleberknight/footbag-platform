/**
 * scripts/prove-production-credential.sh: the production host sudo password
 * typed once, then handed to every read-only child that reaches the host, with
 * none of them asking again and none of them able to reach the terminal.
 *
 * The children are stand-ins in a directory of the suite's own, run through the
 * script's announced seam. A stand-in that reaches the host takes the password
 * through the real shared acquisition, the same function every production
 * script calls, so a handoff the acquisition would refuse fails here too. Each
 * stand-in records its arguments, the password it ended up with, the handoff
 * marker, and whether it could open the terminal at all. How a stand-in
 * misbehaves is chosen per case by a file naming it.
 *
 * The one prompt is typed at a pseudo-terminal; the refusals run with no
 * controlling terminal.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { connectingAs, SHARED_ACCOUNT } from '../fixtures/sshConfigStub';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { requireToolInCI } from '../fixtures/toolAvailability';

const SCRIPT = join(process.cwd(), 'scripts/prove-production-credential.sh');
const CREDENTIAL_LIB = join(process.cwd(), 'scripts/lib/operator-credential.sh');
const HAS_SETSID = requireToolInCI('setsid', '--version');

const PASSWORD = 'prod-typed-fixture';
const PROMPT = 'Host sudo password for footbag-production:';

/** The children the script must run, as it names them, and whether each reaches the host. */
const HOST_CHILDREN: Record<string, string> = {
  'verify-host-env.sh': '--target production',
  'host-diagnostics.sh': '--target production status',
  'verify-origin-fence.sh': '--target production',
  'test-smoke.sh': '--target production',
};
const OTHER_CHILDREN: Record<string, string> = {
  'arming.sh': '--target production --status --profile footbag-operator',
  'production-live-marker.sh': '--status --profile footbag-operator',
  'ses-sender-cutover.sh': '--target production --dry-run',
  'restore-host.sh': '--target production --status',
};

let work: string;
let home: string;
let children: string;
const log = () => join(work, 'children.log');
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf-8') : '');
/** The line a child recorded, by script name. */
const seen = (name: string) => read(log()).split('\n').find((l) => l.startsWith(`${name} `)) ?? '';

beforeEach(() => {
  work = createScratchDir('prove-production-credential');
  home = join(work, 'home');
  mkdirSync(join(home, 'AWS'), { recursive: true });
  children = join(work, 'scripts');
  mkdirSync(children);
  const common = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'name="$(basename "$0")"',
    `W=${JSON.stringify(work)}`,
    'tty=no; if { exec 3</dev/tty; } 2>/dev/null; then tty=yes; exec 3<&-; fi',
    'behave="$(cat "$W/behave.$name" 2>/dev/null || echo good)"',
  ];
  for (const name of Object.keys(HOST_CHILDREN)) {
    writeFileSync(join(children, name), [
      ...common,
      'case "$behave" in',
      // Asks for itself, as a child that drops the handoff would.
      '  prompts) unset FOOTBAG_HOST_PASSWORD_HANDOFF ;;',
      // Takes the line without the shared acquisition, so it never says so.
      '  quiet) IFS= read -r p; echo "$name ARGS=$* TTY=$tty PASS=$p" >> "$W/children.log"; exit 0 ;;',
      'esac',
      `source ${JSON.stringify(CREDENTIAL_LIB)}`,
      'operator_password_acquire footbag-production',
      'echo "$name ARGS=$* TTY=$tty PASS=$SUDO_PASS" >> "$W/children.log"',
      '[[ "$behave" == fails ]] && { echo "ERROR: stand-in failure" >&2; exit 1; }',
      // A test runner, which reports its failures on stdout.
      '[[ "$behave" == fails-on-stdout ]] && { echo " FAIL  tests/smoke/stand-in.test.ts > answers its health path"; echo "AssertionError: expected 502 to be 200"; exit 1; }',
      'exit 0',
    ].join('\n') + '\n');
  }
  for (const name of Object.keys(OTHER_CHILDREN)) {
    writeFileSync(join(children, name), [
      ...common,
      'IFS= read -r p || p=""',
      'echo "$name ARGS=$* TTY=$tty PASS=$p MARKER=${FOOTBAG_HOST_PASSWORD_HANDOFF-unset}" >> "$W/children.log"',
      '[[ "$behave" == confirms ]] && { echo "ERROR: no terminal to confirm on." >&2; exit 0; }',
      'exit 0',
    ].join('\n') + '\n');
  }
});
afterEach(() => removeScratch(work));

function env(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {
    ...process.env,
    ...connectingAs(SHARED_ACCOUNT, work),
    HOME: home,
    PROVE_PRODUCTION_CREDENTIAL_SCRIPTS_DIR: children,
    FOOTBAG_CR_REPORT_TO: '',
  };
  delete e.FOOTBAG_HOST_PASSWORD_HANDOFF;
  delete e._FOOTBAG_PROD_PASS;
  return e;
}

function atTerminal(typed = [`${PASSWORD}\n`]) {
  const r = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)}; echo "EXIT=$?"`, { typed, env: env() });
  const m = r.stdout.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out: r.stdout, report: r.stdout.slice(r.stdout.indexOf('==== Closing report')) };
}

describe.skipIf(!HAS_PTY_DRIVER || !HAS_SETSID)('typed once, handed to every child that reaches the host', () => {
  it('proves all eight children, asking once, and keeps the terminal and the password from the rest', () => {
    // Defect caught: a child left out of the sitting's proof, the password
    // asked for again by a child, handed to a child that reaches no host, or a
    // child able to reach the terminal, where a prompt would wait unseen.
    const r = atTerminal();
    expect(r.status, r.out).toBe(0);
    expect(r.out.split(PROMPT).length - 1).toBe(1);
    for (const [name, args] of Object.entries(HOST_CHILDREN)) {
      expect(seen(name), name).toBe(`${name} ARGS=${args} TTY=no PASS=${PASSWORD}`);
      expect(r.report, name).toContain(`${name} ${args}: exit 0, took the handed-on password`);
    }
    for (const [name, args] of Object.entries(OTHER_CHILDREN)) {
      expect(seen(name), name).toBe(`${name} ARGS=${args} TTY=no PASS= MARKER=unset`);
      expect(r.report, name).toContain(`${name} ${args}: exit 0, reached no host`);
    }
  });

  it('fails a child that asks for the password itself, naming it, and still runs the rest', () => {
    // Defect caught: a child that dropped the handoff passing the proof, or
    // one failing child stopping the sitting before the others are proved.
    writeFileSync(join(work, 'behave.verify-origin-fence.sh'), 'prompts');
    const r = atTerminal();
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/verify-origin-fence\.sh --target production: exit 1; it asked at the terminal; it did not say it took the handed-on password/);
    expect(seen('restore-host.sh')).not.toBe('');
    expect(r.report).toContain('test-smoke.sh --target production: exit 0, took the handed-on password');
  });

  it('fails a child that exits 0 without saying it took the handed-on password', () => {
    // Defect caught: a child reading the password some other way than the
    // shared acquisition counted as proving the handoff.
    writeFileSync(join(work, 'behave.host-diagnostics.sh'), 'quiet');
    const r = atTerminal();
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/host-diagnostics\.sh --target production status: it did not say it took the handed-on password/);
  });

  it('fails a child that exits 0 after being refused a confirmation at the terminal', () => {
    // Defect caught: a read-only mode that quietly tries to confirm something
    // counted as proved because it tolerated the refusal.
    writeFileSync(join(work, 'behave.arming.sh'), 'confirms');
    const r = atTerminal();
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/arming\.sh --target production --status --profile footbag-operator: it asked at the terminal/);
  });

  it('asks at the terminal even when started with the handoff marker and a piped password', () => {
    // Defect caught: the proof started with the marker and a pipe handing its
    // children whatever the pipe carried, so it proves a path no typed
    // password took.
    const r = spawnAtTerminal(
      `printf '%s\\n' piped-not-typed | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash ${JSON.stringify(SCRIPT)}; echo "EXIT=$?"`,
      { typed: [`${PASSWORD}\n`], env: env() },
    );
    expect(r.stdout).toContain('EXIT=0');
    expect(r.stdout.split(PROMPT).length - 1).toBe(1);
    for (const [name, args] of Object.entries(HOST_CHILDREN)) {
      expect(seen(name), name).toBe(`${name} ARGS=${args} TTY=no PASS=${PASSWORD}`);
    }
  });

  it('fails a child that exits non-zero, with its exit status', () => {
    writeFileSync(join(work, 'behave.verify-host-env.sh'), 'fails');
    const r = atTerminal();
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/verify-host-env\.sh --target production: exit 1/);
  });

  it('shows why a child failed when the child reports its failure on stdout', () => {
    // Defect caught: a test runner's failure, which it prints on stdout,
    // reported as a bare "exit 1" with nothing saying which check failed.
    writeFileSync(join(work, 'behave.test-smoke.sh'), 'fails-on-stdout');
    const r = atTerminal();
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/\| .*FAIL {2}tests\/smoke\/stand-in\.test\.ts > answers its health path/);
    expect(r.out).toMatch(/\| AssertionError: expected 502 to be 200/);
  });

});

/** A run with no controlling terminal, stdin and output captured. */
function detached(command: string[], input: string) {
  const e: NodeJS.ProcessEnv = { ...process.env, ...env() };
  delete e.FOOTBAG_HOST_PASSWORD_HANDOFF;
  delete e._FOOTBAG_PROD_PASS;
  return spawnSync('setsid', ['--wait', ...command], { encoding: 'utf-8', input, env: e, ...SPAWN_GUARD });
}

describe.skipIf(!HAS_SETSID)('refusals before any work', () => {
  it('refuses with no terminal, running no child', () => {
    // Defect caught: the proof run unattended with a password from somewhere
    // other than a person typing it.
    const r = detached(['bash', SCRIPT], `${PASSWORD}\n`);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(read(log())).toBe('');
  });

  it('refuses an argument, since production is its only subject', () => {
    const r = detached(['bash', SCRIPT, '--target', 'staging'], '');
    expect(r.status).toBe(2);
    expect(read(log())).toBe('');
  });
});
