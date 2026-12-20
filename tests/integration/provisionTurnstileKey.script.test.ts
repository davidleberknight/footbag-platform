/**
 * scripts/provision-turnstile-key.sh and scripts/lib/vendor-secret.sh — a
 * secret that comes off somebody else's dashboard.
 *
 * Production refuses to boot without a live captcha, and until now the only
 * instruction for getting its secret half into Parameter Store was a hand-typed
 * `aws ssm put-parameter` in a runbook. That put the value in argv, where every
 * process on the machine can read it; it retyped the KMS alias each time; and
 * nothing read the parameter back, so a write that left the Terraform
 * placeholder in place looked identical to one that worked.
 *
 * What is pinned here:
 *
 *   - staging is refused, because the parameter is declared in production's
 *     Terraform only and writing it elsewhere creates a live vendor secret that
 *     no apply and no inventory knows about;
 *   - the value never reaches argv;
 *   - a write is proved by reading it back, and a parameter still holding the
 *     placeholder counts as a failure rather than a success;
 *   - status reads the value to answer and prints none of it.
 *
 * The typing half needs a terminal and belongs to the operator; what is driven
 * here is everything around it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { spawnAtTerminal, HAS_PTY_DRIVER } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/provision-turnstile-key.sh');
const LIB = join(process.cwd(), 'scripts/lib/vendor-secret.sh');

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-turnstile-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** An aws stub that records its arguments and answers get-parameter. */
function awsStub(storedValue: string | null): string {
  const path = join(workDir, 'aws-stub.sh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${join(workDir, 'calls.log')}"`,
      'case "$2" in',
      '  get-parameter)',
      // `absent` and `unreadable` are different answers and the stub has to be
      // able to produce both, because conflating them is the defect these cases
      // pin: a credential fault must never be reported as "not applied yet".
      storedValue === null
        ? '    echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 255'
        : storedValue === '__DENIED__'
          ? '    echo "An error occurred (AccessDeniedException): not authorized to perform: ssm:GetParameter" >&2; exit 255'
          : `    printf '%s\\n' ${JSON.stringify(storedValue)}`,
      '    ;;',
      '  put-parameter) : ;;',
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

function run(args: string[], storedValue: string | null = null) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: '',
    env: {
      ...process.env,
      ...NO_AWS_CREDENTIALS,
      // The run settles and proves its identity before it reads the parameter.
      ...awsIdentityStubEnv(workDir),
      VENDOR_SECRET_AWS_BIN: awsStub(storedValue),
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function calls(): string {
  const log = join(workDir, 'calls.log');
  return existsSync(log) ? readFileSync(log, 'utf-8') : '';
}

describe('provision-turnstile-key.sh — where it will and will not write', () => {
  it('refuses staging, and says why rather than just refusing', () => {
    // The parameter is declared in production's Terraform only. Creating it in
    // staging would put a live vendor secret outside every apply and every
    // inventory, where nothing reads it and nothing knows it exists.
    const r = run(['--target', 'staging', 'store']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/staging holds no Turnstile secret, by design/);
    expect(r.stderr).toMatch(/stub captcha adapter/);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  it('refuses an unknown environment', () => {
    const r = run(['--target', 'sandbox', 'status']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/must be 'production'/);
  });

  it('refuses without an environment, and offers no default', () => {
    const r = run(['status']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--target is required/);
  });

  it('refuses without an action', () => {
    const r = run(['--target', 'production']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/name an action/);
  });

  it('refuses an unknown argument rather than ignoring it', () => {
    const r = run(['--target', 'production', '--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown argument '--nope'");
  });

  it('announces the stub, so a stubbed run is never mistaken for a real one', () => {
    const r = run(['--target', 'production', 'status'], 'a-real-value');
    expect(r.stderr).toMatch(/SYNTHETIC:.*proves nothing about the estate/);
  });
});

describe('provision-turnstile-key.sh — status', () => {
  it('reports a set value without printing it', () => {
    const secret = 'the-actual-turnstile-secret';
    const r = run(['--target', 'production', 'status'], secret);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/state:\s+set/);
    expect(r.stdout).not.toContain(secret);
    expect(r.stderr).not.toContain(secret);
  });

  it('refuses to replace a real stored key, but goes on to fill a placeholder', () => {
    // Defect caught: store replaced the key production's sign-in and
    // registration checks run on, so a working key could be overwritten.
    const overSet = run(['--target', 'production', 'store'], 'the-actual-turnstile-secret');
    expect(overSet.status).not.toBe(0);
    expect(overSet.stderr).toMatch(/already holds a real Turnstile secret key; this run never replaces a key that is set/);
    expect(overSet.stderr).toMatch(/Nothing was changed/);
    // Defect caught: the refusal leaves the operator with no named route to
    // replace a compromised key, so they reach for a hand-typed put.
    expect(overSet.stderr).toMatch(/--target production rotate/);
    expect(overSet.stderr).not.toMatch(/no terminal to confirm on/);
    expect(calls()).not.toMatch(/put-parameter/);
    // Over the placeholder Terraform seeded there is nothing to lose, so the
    // run goes straight to reading the key, which needs a terminal of its own.
    const overPlaceholder = run(['--target', 'production', 'store'], 'TODO-set-by-provision-script');
    expect(overPlaceholder.stderr).not.toMatch(/no terminal to confirm on/);
    expect(overPlaceholder.stderr).toMatch(/no terminal to type a secret on/);
  });

  it('separates a placeholder from a real value, and fails on it', () => {
    // The parameter existing and being readable is not the same as it holding
    // anything. Production refuses to boot on the placeholder.
    const r = run(['--target', 'production', 'status'], 'TODO-set-me');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/state:\s+placeholder/);
    expect(r.stdout).toMatch(/refuse to boot/);
  });

  it('separates absent from placeholder, and names the real cause', () => {
    // Absent means Terraform has not been applied, since Terraform declares it.
    // Telling the operator to store a value would send them the wrong way.
    const r = run(['--target', 'production', 'status'], null);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/state:\s+absent/);
    expect(r.stdout).toMatch(/has not been applied/);
  });

  it('separates a credential fault from an absent parameter', () => {
    // Were every non-zero exit "absent", the caller would tell the operator
    // that Terraform had not been applied and to apply it. A deactivated key
    // would then produce an instruction to run a production apply, which is the
    // wrong move made on the wrong evidence.
    const r = run(['--target', 'production', 'status'], '__DENIED__');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not be read, which is not the same as it/);
    expect(r.stderr).toMatch(/AccessDenied/);
    expect(r.stderr).toMatch(/Do NOT read this as 'apply Terraform'/);
    expect(r.stdout).not.toMatch(/has not been applied/);
  });

  it('does not claim a stored value is the current one', () => {
    // Nothing here can know what the vendor dashboard shows today.
    const r = run(['--target', 'production', 'status'], 'a-real-value');
    expect(r.stdout).toMatch(/says nothing about whether it is the/);
  });
});

describe('vendor-secret.sh — the value never reaches argv', () => {
  const lib = readFileSync(LIB, 'utf-8');

  it('passes the value to the CLI through a file, not on the command line', () => {
    // `--value "$SECRET"` is readable by every process on the machine with ps,
    // for as long as the call takes.
    expect(lib).toMatch(/--value "file:\/\/\$\{tmp\}"/);
    expect(lib).not.toMatch(/--value "\$value"/);
  });

  it('mode-restricts that file at creation and destroys it on every exit', () => {
    expect(lib).toMatch(/umask 077 && mktemp/);
    expect(lib).toMatch(/secret_file_destroy/);
  });

  it('reads the typed value with echo off, from the terminal', () => {
    expect(lib).toMatch(/read -rs first < \/dev\/tty/);
    expect(lib).toMatch(/terminal_present --with-stdin/);
  });

  it('asks twice, because a hidden paste hides its own truncation', () => {
    expect(lib).toMatch(/Again, to confirm/);
    expect(lib).toMatch(/the two entries differ/);
  });

  it('treats a write that left the placeholder in place as a failure', () => {
    expect(lib).toMatch(/still holds the Terraform placeholder after the write/);
  });

  it('reads the value back and compares it, rather than trusting the put', () => {
    expect(lib).toMatch(/reads back as something other than what was written/);
  });

  it('destroys that file when the put is interrupted rather than returning', () => {
    // The file exists from the moment the value is written into it until the
    // put returns. The library's own cleanup runs on return, which an interrupt
    // never reaches, so what covers a Ctrl-C mid-call is the path being
    // registered for the caller's trap to sweep.
    //
    // Parked by standing in for the CLI, so the interrupt lands while the value
    // is genuinely on disk with the call in flight.
    const value = 'turnstile-secret-not-a-real-one';
    const harness = join(workDir, 'interrupt.sh');
    writeFileSync(
      harness,
      [
        'set -euo pipefail',
        `source ${JSON.stringify(LIB)}`,
        // The handler ends the run, the way an uncaught interrupt would. That
        // matters: let the function return instead and its own return-time
        // cleanup accounts for the file, and the case proves nothing about the
        // interrupt path. Ending here leaves the sweep as the only explanation.
        "trap 'secret_file_sweep; exit 130' INT TERM",
        `VENDOR_SECRET_AWS_BIN=${JSON.stringify(join(workDir, 'aws-park'))}`,
        `vendor_secret_put /footbag/turnstile alias/footbag ${JSON.stringify(value)} 0`,
      ].join('\n') + '\n',
      'utf-8',
    );
    const park = join(workDir, 'aws-park');
    // Bash defers a trap until the foreground command it is running returns, so
    // the signal is raised and the stub then exits: the handler fires with the
    // call still in flight from the function's point of view, which is where an
    // operator's Ctrl-C lands. No sleep: the deferral, not timing, orders it.
    // The read before the write answers with the placeholder, so the run
    // reaches the put with the value on disk; the park is on the put.
    writeFileSync(
      park,
      [
        '#!/usr/bin/env bash',
        'if [[ "$1 $2" == "ssm get-parameter" ]]; then echo TODO-set-via-cli-after-apply; exit 0; fi',
        'kill -INT "$PPID"',
        'exit 130',
      ].join('\n') + '\n',
    );
    chmodSync(park, 0o755);

    const res = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        TMPDIR: workDir,
        ...NO_AWS_CREDENTIALS,
        ...awsIdentityStubEnv(workDir),
      },
      ...SPAWN_GUARD,
    });
    // 130 exactly: the handler ran and ended the run. A hang killed by the spawn
    // bound reads as null, which a bare "not 0" would have passed.
    expect(res.status, res.stderr).toBe(130);

    const holders = readdirSync(workDir)
      .filter((name) => name !== 'interrupt.sh')
      .filter((name) => readFileSync(join(workDir, name), 'utf-8').includes(value));
    expect(holders).toEqual([]);
  });
});

describe('provision-turnstile-key.sh — the run sweeps what the library registered', () => {
  it('installs a cleanup trap that covers the interrupt as well as the exits', () => {
    // Run rather than read: a trap line naming the helper proves nothing about
    // whether the helper reaches the file.
    const script = readFileSync(SCRIPT, 'utf-8');
    const traps = script.split('\n').filter((line) => line.startsWith('trap '));
    expect(traps).toContain('trap secret_file_sweep EXIT');

    const registered = join(workDir, 'registered-secret');
    const harness = join(workDir, 'sweep.sh');
    writeFileSync(
      harness,
      [
        'set -euo pipefail',
        `source ${JSON.stringify(LIB)}`,
        ...traps,
        `printf 'a-vendor-secret' > ${JSON.stringify(registered)}`,
        `secret_file_register ${JSON.stringify(registered)}`,
      ].join('\n') + '\n',
      'utf-8',
    );
    const res = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        TMPDIR: workDir,
        ...NO_AWS_CREDENTIALS,
        ...awsIdentityStubEnv(workDir),
      },
      ...SPAWN_GUARD,
    });
    // The trap settles on an explicit zero, so a successful run stays successful.
    expect(res.status).toBe(0);
    expect(existsSync(registered)).toBe(false);
  });
});

/**
 * An aws stand-in holding one parameter's value in a file: get-parameter
 * answers from it and put-parameter replaces it with the file the run passes,
 * so the run's read-back sees what the write left, as Parameter Store would.
 */
function statefulAwsStub(initial: string, afterPut: string[] = []): { bin: string; stored: () => string } {
  const state = join(workDir, 'param-value');
  writeFileSync(state, initial);
  const bin = join(workDir, 'aws-stateful.sh');
  writeFileSync(
    bin,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${join(workDir, 'calls.log')}"`,
      `state=${JSON.stringify(state)}`,
      'case "$2" in',
      '  get-parameter) cat "$state"; echo ;;',
      '  put-parameter)',
      '    while [[ $# -gt 0 ]]; do',
      '      if [[ "$1" == "--value" ]]; then cp "${2#file://}" "$state"; fi',
      '      shift',
      '    done',
      ...afterPut,
      '    ;;',
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(bin, 0o755);
  return { bin, stored: () => readFileSync(state, 'utf-8') };
}

/**
 * The rotate action: the only route that replaces a Turnstile key in service.
 * Driven at a pseudo-terminal, typing the confirmation and the key as an
 * operator would, and judged by what the stand-in parameter holds afterwards.
 */
describe.skipIf(!HAS_PTY_DRIVER)('provision-turnstile-key.sh — rotate', () => {
  const OLD_KEY = 'old-turnstile-secret-in-service';
  const NEW_KEY = 'new-turnstile-secret-from-dashboard';

  function rotateAtTerminal(typed: string[], afterPut: string[] = []) {
    const aws = statefulAwsStub(OLD_KEY, afterPut);
    const tmp = join(workDir, 'tmp');
    mkdirSync(tmp);
    const env = {
      ...process.env,
      TMPDIR: tmp,
      ...NO_AWS_CREDENTIALS,
      ...awsIdentityStubEnv(workDir),
      VENDOR_SECRET_AWS_BIN: aws.bin,
    };
    const res = spawnAtTerminal(
      ['bash', SCRIPT, '--target', 'production', '--profile', 'footbag-operator', 'rotate']
        .map(shellWord)
        .join(' '),
      { env, typed: typed.map((a) => `${a}\n`).join('') },
    );
    return {
      status: res.status,
      out: `${res.stdout}${res.stderr}`.replace(/\r/g, ''),
      stored: aws.stored(),
      leftovers: readdirSync(tmp),
    };
  }

  it('leaves no copy of the key on disk when interrupted while the write is in flight', () => {
    // Defect caught: Ctrl-C during the write leaving the vendor's live key in
    // a temp file. The stand-in lists the files holding the key while the call
    // is open, so an empty directory afterwards means the file was destroyed.
    const held = join(workDir, 'held-during-write');
    const r = rotateAtTerminal(['APPLY', NEW_KEY, NEW_KEY], [
      `    grep -rl ${NEW_KEY} "$TMPDIR" > ${JSON.stringify(held)}`,
      '    kill -INT "$PPID"',
    ]);
    expect(r.status, r.out).toBe(130);
    expect(readFileSync(held, 'utf-8').trim().split('\n')).toHaveLength(1);
    expect(readFileSync(held, 'utf-8')).toContain(join(workDir, 'tmp'));
    expect(r.leftovers).toEqual([]);
  });

  // Defect caught: no route at all to replace a compromised key, or one that
  // writes without proving the write landed.
  it('replaces a key in service once APPLY is typed, and reads the new key back', () => {
    const r = rotateAtTerminal(['APPLY', NEW_KEY, NEW_KEY]);
    expect(r.status, r.out).toBe(0);
    expect(r.stored).toBe(NEW_KEY);
    expect(calls()).toMatch(/put-parameter .*--overwrite/);
    // Defect caught: the key echoed onto the terminal or into the report.
    expect(r.out).not.toContain(NEW_KEY);
    // Defect caught: the operator left believing the service already runs on
    // the new key, which it reads once per process.
    expect(r.out).toMatch(/restart-host\.sh --target production/);
    // Defect caught: a restart command that redirects a production credential
    // file production does not keep, so the pasted command fails at the shell.
    expect(r.out).toMatch(/^ {2}bash scripts\/restart-host\.sh --target production$/m);
    expect(r.out).not.toMatch(/\\\n\s+bash scripts\/restart-host\.sh --target production/);
  });

  // Defect caught: a key in service replaced with nobody confirming it.
  it('writes nothing without the typed APPLY', () => {
    // The key is typed as well, so a run that ignored the answer would go on
    // to write it rather than stop at an empty prompt.
    const r = rotateAtTerminal(['yes', NEW_KEY, NEW_KEY]);
    expect(r.status).toBe(1);
    expect(r.stored).toBe(OLD_KEY);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  // Defect caught: rotation used as a second way to store a first key.
  it('refuses when no key is set yet, naming store, and writes nothing', () => {
    const r = run(['--target', 'production', 'rotate'], 'TODO-set-by-provision-script');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/holds no real key yet \(placeholder\), so there is/);
    expect(r.stderr).toMatch(/--target production store/);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  // Defect caught: a denied read taken as "nothing to rotate", sending the
  // operator to store, or as "set", letting the write through blind.
  it('refuses a parameter it cannot read, with AWS\'s reason', () => {
    const r = run(['--target', 'production', 'rotate'], '__DENIED__');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not be read, so whether it holds a key to rotate/);
    expect(r.stderr).toMatch(/AccessDenied/);
    expect(calls()).not.toMatch(/put-parameter/);
  });

  // Defect caught: a run with no terminal falls through to a prompt nothing
  // can answer, or takes piped input as the confirmation.
  it('refuses a set key with no terminal to confirm on, and writes nothing', () => {
    const r = run(['--target', 'production', 'rotate'], OLD_KEY);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/needs a typed confirmation on a terminal/);
    expect(calls()).not.toMatch(/put-parameter/);
  });
});

/**
 * The hostnames action: the one production widget's allowed hostnames, set
 * through the vendor's API and read back.
 *
 * What carries the risk: the update replaces the widget's settings as sent, so
 * an update that lists only the new hostname drops the ones the live site is
 * served from today and the captcha stops working there; an update missing the
 * widget's name or mode is not the update meant; and an update the vendor
 * accepts is not proof of the list it stored. So the cases drive the script at
 * a pseudo-terminal, typing the token, the account id and the confirmation, and
 * judge it by what the stand-in API was sent and stored, and the exit status.
 *
 * The stand-in answers in the documented envelope (`success`, `errors`,
 * `result`), a contracted JSON shape the script reads by field name.
 */
const API_TOKEN = 'turnstile-api-token-stand-in';
const ACCOUNT_ID = 'a'.repeat(32);
// Stands in for the hostname production is served from today.
const SERVED_TODAY = 'served-today.example.net';

const SITE_KEY = (() => {
  const line = readFileSync(join(process.cwd(), 'docker/env/production.env'), 'utf-8')
    .split('\n')
    .find((l) => l.startsWith('TURNSTILE_SITE_KEY='));
  return (line ?? '').slice('TURNSTILE_SITE_KEY='.length).trim();
})();

const shellWord = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;

/** The widget as the vendor documents it, with the hostnames given. */
function widget(domains: string[], drop: string[] = []): Record<string, unknown> {
  const w: Record<string, unknown> = {
    sitekey: SITE_KEY,
    name: 'footbag.org production',
    mode: 'managed',
    domains,
    bot_fight_mode: false,
    clearance_level: 'no_clearance',
    offlabel: false,
    region: 'world',
    created_on: '2026-01-01T00:00:00Z',
    modified_on: '2026-01-01T00:00:00Z',
  };
  drop.forEach((k) => delete w[k]);
  return w;
}

/**
 * A curl stand-in serving one widget from a state file. `stale` accepts an
 * update and keeps the old list, the way a write that did not take looks;
 * `extra` stores the update with one hostname more than was sent.
 */
function curlStub(): string {
  const path = join(workDir, 'curl-stub.js');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env node',
      "const fs = require('fs');",
      'const dir = process.env.FAKE_CF_DIR;',
      'const argv = process.argv.slice(2);',
      "fs.appendFileSync(dir + '/curl-argv.log', JSON.stringify(argv) + '\\n');",
      "fs.appendFileSync(dir + '/curl-stdin.log', fs.readFileSync(0, 'utf8'));",
      'const at = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };',
      "const method = at('-X') || 'GET';",
      "const url = argv.find((a) => a.startsWith('https://'));",
      "fs.appendFileSync(dir + '/requests.log', method + ' ' + url + '\\n');",
      "const mode = process.env.FAKE_CF_MODE || 'honest';",
      "const state = JSON.parse(fs.readFileSync(dir + '/widget.json', 'utf8'));",
      "const reply = (code, body) => { fs.writeFileSync(at('-o'), typeof body === 'string' ? body : JSON.stringify(body)); process.stdout.write(String(code)); };",
      "if (method === 'GET') {",
      "  if (mode === 'denied') reply(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }], messages: [], result: null });",
      "  else if (mode === 'garbled') reply(200, '<html>bad gateway</html>');",
      "  else if (mode === 'unsuccessful') reply(200, { success: false, errors: [{ code: 10002, message: 'Internal error' }], messages: [], result: state });",
      '  else reply(200, { success: true, errors: [], messages: [], result: state });',
      "} else if (method === 'PUT') {",
      "  const body = JSON.parse(fs.readFileSync(at('--data-binary').slice(1), 'utf8'));",
      "  fs.writeFileSync(dir + '/put-body.json', JSON.stringify(body));",
      "  if (typeof body.name !== 'string' || typeof body.mode !== 'string' || !Array.isArray(body.domains)) {",
      "    reply(400, { success: false, errors: [{ code: 10001, message: 'name, mode and domains are required' }], messages: [], result: null });",
      '    process.exit(0);',
      '  }',
      "  if (mode !== 'stale') { Object.assign(state, body); fs.writeFileSync(dir + '/widget.json', JSON.stringify(state)); }",
      "  if (mode === 'extra') { state.domains = [...state.domains, 'stray.example.net']; fs.writeFileSync(dir + '/widget.json', JSON.stringify(state)); }",
      '  reply(200, { success: true, errors: [], messages: [], result: { ...state, ...body } });',
      '}',
    ].join('\n') + '\n',
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

function hostnamesRun(
  args: string[],
  opts: { domains?: string[]; drop?: string[]; mode?: string; typed?: string[] } = {},
) {
  writeFileSync(
    join(workDir, 'widget.json'),
    JSON.stringify(widget(opts.domains ?? [SERVED_TODAY, 'footbag.org'], opts.drop)),
  );
  const env = {
    ...process.env,
    ...NO_AWS_CREDENTIALS,
    ...awsIdentityStubEnv(workDir),
    PROVISION_TURNSTILE_CURL_BIN: curlStub(),
    FAKE_CF_DIR: workDir,
    FAKE_CF_MODE: opts.mode ?? 'honest',
  };
  const typed = (opts.typed ?? [API_TOKEN, ACCOUNT_ID, 'APPLY']).map((a) => `${a}\n`).join('');
  const res = spawnAtTerminal(['bash', SCRIPT, ...args].map(shellWord).join(' '), { env, typed });
  const read = (name: string) =>
    existsSync(join(workDir, name)) ? readFileSync(join(workDir, name), 'utf-8') : '';
  return {
    status: res.status,
    // The pseudo-terminal ends lines with CR LF.
    out: `${res.stdout}${res.stderr}`.replace(/\r/g, ''),
    requests: read('requests.log').trim().split('\n').filter(Boolean),
    argvLog: read('curl-argv.log'),
    stdinLog: read('curl-stdin.log'),
    putBody: read('put-body.json') ? JSON.parse(read('put-body.json')) : null,
    stored: JSON.parse(read('widget.json')),
  };
}

const ADD = (...hosts: string[]) => [
  '--target', 'production', '--profile', 'footbag-operator', 'hostnames',
  ...hosts.flatMap((h) => ['--add', h]),
];

describe.skipIf(!HAS_PTY_DRIVER)('provision-turnstile-key.sh hostnames: the update', () => {
  it('adds a hostname and keeps every hostname the widget already had', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'));
    // A non-zero exit here means a correct add was refused or misjudged.
    expect(r.status, r.out).toBe(0);
    // Dropping the existing names would break the captcha on the site served today.
    expect(r.putBody.domains).toEqual([SERVED_TODAY, 'footbag.org', 'preview.footbag.org']);
    // The widget the vendor holds afterwards must carry all three names.
    expect(r.stored.domains).toEqual([SERVED_TODAY, 'footbag.org', 'preview.footbag.org']);
    // Without a fresh read after the write, the run would vouch for a list nobody checked.
    expect(r.requests.map((q) => q.split(' ')[0])).toEqual(['GET', 'PUT', 'GET']);
  });

  it('sends the widget name and mode exactly as read, and the settings it carried', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'));
    expect(r.status, r.out).toBe(0);
    // An update without name or mode renames the widget or changes its challenge, or is rejected.
    expect(r.putBody.name).toBe('footbag.org production');
    expect(r.putBody.mode).toBe('managed');
    // A dropped setting would reset bot protection behaviour the widget was configured with.
    expect(r.putBody.bot_fight_mode).toBe(false);
    expect(r.putBody.clearance_level).toBe('no_clearance');
    // Read-only fields sent back could make the vendor refuse the update.
    expect(r.putBody).not.toHaveProperty('sitekey');
    expect(r.putBody).not.toHaveProperty('created_on');
  });

  it('adds several hostnames in one run, in the order given', () => {
    const r = hostnamesRun(ADD('footbag.org', 'www.footbag.org'), { domains: [SERVED_TODAY] });
    expect(r.status, r.out).toBe(0);
    // A repeat --add handled as a replacement would keep only the last name.
    expect(r.stored.domains).toEqual([SERVED_TODAY, 'footbag.org', 'www.footbag.org']);
  });

  it('addresses the production widget by the committed site key and the typed account', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'));
    expect(SITE_KEY).not.toBe('');
    // A wrong path would read or change some other widget, or none.
    expect(r.requests[0]).toBe(
      `GET https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/challenges/widgets/${SITE_KEY}`,
    );
  });

  it('fails when the read-back does not hold the intended list, naming what is missing', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { mode: 'stale' });
    // An accepted write is not a stored list; claiming success here leaves preview unprotected.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/missing: preview\.footbag\.org/);
  });

  it('fails when the read-back holds a hostname nobody sent, naming it as unexpected', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { mode: 'extra' });
    // A stored list with an extra name is not the list confirmed; reporting
    // exactly this list would hide a hostname the operator never approved.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/unexpected: stray\.example\.net/);
    // Every name sent is there, so none is reported missing.
    expect(r.out).not.toMatch(/missing:/);
  });

  it('makes no write when the hostname is already on the widget, and says the read proved it', () => {
    const r = hostnamesRun(ADD('footbag.org'));
    // A re-run must do no harm and must not count as a failure.
    expect(r.status, r.out).toBe(0);
    expect(r.requests.map((q) => q.split(' ')[0])).toEqual(['GET']);
    expect(r.out).toMatch(/already/);
  });

  it('makes no write when the confirmation is not typed', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { typed: [API_TOKEN, ACCOUNT_ID, 'no'] });
    // A declined confirmation that still writes is no confirmation at all.
    expect(r.status).not.toBe(0);
    expect(r.putBody).toBeNull();
  });

  it('refuses a list longer than the plan allows, before writing', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `h${i}.example.org`);
    const r = hostnamesRun(ADD('a.footbag.org', 'b.footbag.org'), { domains: nine });
    // The vendor would refuse an eleventh name; the run must say so rather than send it.
    expect(r.status).toBe(1);
    expect(r.putBody).toBeNull();
    expect(r.out).toMatch(/at most 10/);
    // Beside it: ten names in total goes through.
    const ok = hostnamesRun(ADD('a.footbag.org'), { domains: nine });
    expect(ok.status, ok.out).toBe(0);
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('provision-turnstile-key.sh hostnames: a failed read is never an empty list', () => {
  it('refuses when the read is denied, showing the vendor message, and writes nothing', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { mode: 'denied' });
    // Taken as "no hostnames yet", the update would replace the live list with one name.
    expect(r.status).toBe(1);
    expect(r.putBody).toBeNull();
    expect(r.out).toMatch(/Authentication error/);
  });

  it('refuses a reply marked unsuccessful even when it carries a widget', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { mode: 'unsuccessful' });
    // A widget read from a failed call may be partial or stale; building the update from it risks the live list.
    expect(r.status).toBe(1);
    expect(r.putBody).toBeNull();
  });

  it('refuses a reply that is not JSON, and writes nothing', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { mode: 'garbled' });
    // An unreadable reply treated as a widget would send an update built from nothing.
    expect(r.status).toBe(1);
    expect(r.putBody).toBeNull();
  });

  it('refuses a widget missing its mode, rather than sending an update without one', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { drop: ['mode'] });
    // Guessing a mode would silently change how visitors are challenged.
    expect(r.status).toBe(1);
    expect(r.putBody).toBeNull();
  });

  it('refuses a widget missing its hostname list', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { drop: ['domains'] });
    // A missing list read as empty would replace the live list with the added names only.
    expect(r.status).toBe(1);
    expect(r.putBody).toBeNull();
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('provision-turnstile-key.sh hostnames: the API token', () => {
  it('never puts the token on a command line, and still sends it', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'));
    expect(r.status, r.out).toBe(0);
    // A token in argv is readable by every process on the machine through ps.
    expect(r.argvLog).not.toContain(API_TOKEN);
    // Beside it: the token did reach the API, so the absence above is not an empty log.
    expect(r.stdinLog).toContain(`Bearer ${API_TOKEN}`);
    // The typed token must not be echoed back to the terminal.
    expect(r.out).not.toContain(API_TOKEN);
  });

  it('refuses an account id that is not 32 lowercase hex characters, before any request', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'), { typed: [API_TOKEN, 'not-an-account', 'APPLY'] });
    // A mistyped id would send the token to a path that cannot be the account's.
    expect(r.status).toBe(2);
    expect(r.requests).toEqual([]);
  });

  it('announces the stand-in curl, so a stubbed run is never mistaken for a real one', () => {
    const r = hostnamesRun(ADD('preview.footbag.org'));
    // Without the notice a stubbed run reads exactly like a real change to the widget.
    expect(r.out).toMatch(/SYNTHETIC: curl=.*proves nothing/);
  });
});

describe('provision-turnstile-key.sh hostnames: the arguments', () => {
  function plain(args: string[]) {
    const res = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf-8',
      input: '',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        ...awsIdentityStubEnv(workDir),
        PROVISION_TURNSTILE_CURL_BIN: curlStub(),
        FAKE_CF_DIR: workDir,
      },
      ...SPAWN_GUARD,
    });
    const log = join(workDir, 'requests.log');
    return {
      status: res.status,
      stderr: res.stderr ?? '',
      requests: existsSync(log) ? readFileSync(log, 'utf-8') : '',
    };
  }

  it('refuses staging, which has no widget, before any request', () => {
    const r = plain(['--target', 'staging', 'hostnames', '--add', 'preview.footbag.org']);
    // Staging runs the stub captcha; a staging run here could only change production's widget.
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/staging uses no Turnstile widget/);
    expect(r.requests).toBe('');
  });

  it('refuses anything but a bare lowercase hostname, before any request', () => {
    const bad = [
      'https://preview.footbag.org',
      'Preview.footbag.org',
      '*.footbag.org',
      'footbag.org:443',
      'footbag.org/path',
      'footbag',
      '',
    ];
    bad.forEach((host) => {
      const r = plain(['--target', 'production', 'hostnames', '--add', host]);
      // The vendor takes bare names only; anything else is stored as a name nobody visits.
      expect(r.status, host).toBe(2);
      expect(r.stderr, host).toMatch(/bare lowercase hostname/);
      expect(r.requests, host).toBe('');
    });
  });

  it('refuses the hostnames action with nothing to add', () => {
    const r = plain(['--target', 'production', 'hostnames']);
    // A run with no names would read the token and then have nothing to do.
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--add/);
  });

  it('refuses --add on an action that does not use it, rather than ignoring it', () => {
    const r = plain(['--target', 'production', 'status', '--add', 'preview.footbag.org']);
    // An ignored --add lets the operator believe a hostname was added when nothing was.
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--add belongs to the hostnames action/);
  });

  it('refuses without a terminal to type the token on, before any request', () => {
    const r = plain(['--target', 'production', 'hostnames', '--add', 'preview.footbag.org']);
    // Without a terminal the token would be read from whatever the caller piped in.
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no terminal/);
    expect(r.requests).toBe('');
  });
});
