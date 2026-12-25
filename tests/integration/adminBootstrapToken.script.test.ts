/**
 * Integration tests for scripts/admin-bootstrap-token.sh.
 *
 * The script mints the single-shot credential that turns a registered account
 * into the first administrator, stores it in the parameter store and shows it
 * once. Each guard here protects a live admin credential:
 *
 * - provisioning never overwrites a parameter that already exists, because a
 *   live token means a handoff may be in flight;
 * - with no terminal to show the token on, nothing is minted or stored, because
 *   a credential nobody can read is a live credential needing cleanup;
 * - cleanup with nothing to remove deletes nothing and succeeds;
 * - cleanup of a present token deletes nothing without a typed confirmation on a
 *   terminal, and an exported accept-without-asking variable does not stand in
 *   for it, because the token may be one a first admin is about to use;
 * - the token reaches the parameter store only through the restricted request
 *   file, never on any command line, where any process reader could see it;
 * - the stored value names the one member who may claim it, the reason and the
 *   day it lasts, asked for on the terminal when the command line leaves them
 *   out, and nothing is stored while either is missing or malformed.
 *
 * The AWS CLI is replaced through the script's named seam. The stand-in records
 * every argument vector it receives and copies the request file it is handed, so
 * the suite can compare the token in the request with every argument any call
 * carried. The one piece of tool output the script reads is the CLI's not-found
 * error, which it tells apart from every other failed read; the stand-in prints
 * a copy captured from the real CLI.
 *
 * Waiting for the claim, status --wait-minutes reports a token spent only on
 * AWS's own not-found, and gives up with exit 3 when the token stays.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { awsIdentityStubEnv, STUB_OPERATOR_ARN } from '../fixtures/awsIdentityStub';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'admin-bootstrap-token.sh');
const PARAM = '/footbag/staging/app/bootstrap/admin_token';

/**
 * What the AWS CLI prints, with exit 254, for a parameter that does not exist:
 * captured on 2026-11-11 from `aws ssm get-parameter` on staging's spent token,
 * with AWS CLI v2. The script tells this apart from every other failed read, so
 * the stand-in prints exactly this.
 */
const NOT_FOUND_STDERR =
  'aws: [ERROR]: An error occurred (ParameterNotFound) when calling the GetParameter operation:';

/**
 * The no-terminal case has to create its own absence of a terminal. A developer
 * running the suite from a shell hands a controlling terminal to every spawned
 * process, and the script would then mint a token and write it to that
 * developer's terminal. `setsid` gives the run a session with no controlling
 * terminal; `--wait` keeps its exit status.
 */
const SETSID = requireToolInCI('setsid', '--version');

/** A provisioning run that names everything on the command line. */
const REASON = 'The only administrator cannot be reached.';
const PROVISION = ['--member', 'first_admin', '--reason', REASON, 'provision'];

/** What the script stores in the parameter, read out of the request it sent. */
interface StoredValue { token: string; member: string; reason: string; expires_at: string }
function storedValue(r: { request: string | null }): StoredValue {
  const request = JSON.parse(r.request as string) as { Value: string };
  return JSON.parse(request.Value) as StoredValue;
}

let dir: string;

beforeAll(() => {
  dir = createScratchDir('admin-bootstrap-token');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Every argument vector the stand-in AWS CLI received, one array per call. */
  calls: string[][];
  /** The request file's content as the stand-in read it, when put-parameter ran. */
  request: string | null;
  /** The request file's path as the script named it. */
  requestPath: string | null;
}

function run(
  args: string[],
  opts: {
    parameterExists?: boolean;
    noTerminal?: boolean;
    /** Run at a terminal, typing each line when asked; stdout is then all the terminal showed. */
    typed?: string;
    extraEnv?: Record<string, string>;
  } = {},
): Run {
  const caseDir = createScratchDir('admin-bootstrap-token-case');
  const log = join(caseDir, 'calls.log');
  const capture = join(caseDir, 'request.json');
  const capturedPath = join(caseDir, 'request.path');
  const exists = join(caseDir, 'exists');
  if (opts.parameterExists) writeFileSync(exists, '');

  const stub = join(caseDir, 'aws-stub.sh');
  writeFileSync(
    stub,
    [
      '#!/usr/bin/env bash',
      // One call per line, arguments separated by a unit separator so an
      // argument carrying spaces stays one argument.
      'printf "%s\\x1f" "$@" >> "$STUB_LOG"; printf "\\n" >> "$STUB_LOG"',
      'case "$1 $2" in',
      '  "ssm get-parameter")',
      // The write's read-back: the decrypted value is whatever the last put
      // stored, or not-found when a put stored nothing. Not counted as one of
      // the status reads below.
      '    if [[ " $* " == *" --with-decryption "* ]]; then',
      '      [[ -f "$STUB_CAPTURE" ]] && { v="$(jq -r .Value "$STUB_CAPTURE")"; [[ -n "${STUB_READS_BACK_CHANGED:-}" ]] && v="${v/$STUB_READS_BACK_CHANGED/someone_else}"; printf "%s\\n" "$v"; exit 0; }',
      `      printf '%s\\n' ${JSON.stringify(NOT_FOUND_STDERR)} >&2; exit 254`,
      '    fi',
      // Any failure but not-found, in the CLI's own shape.
      '    if [[ -n "${STUB_READ_FAILS:-}" ]]; then echo "aws: [ERROR]: An error occurred (AccessDeniedException) when calling the GetParameter operation:" >&2; exit 254; fi',
      // The claim spends the token: the parameter goes away on the given read.
      '    n=$(( $(cat "$STUB_READS" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB_READS"',
      '    [[ -n "${STUB_SPENT_ON_READ:-}" ]] && (( n >= STUB_SPENT_ON_READ )) && rm -f "$STUB_EXISTS"',
      // The scalar a --query for the modified date prints: ISO 8601 with an
      // offset, or whatever a case sets.
      '    [[ -f "$STUB_EXISTS" ]] && { printf "%s\\n" "${STUB_MODIFIED-2026-11-11T09:14:02.531000-07:00}"; exit 0; }',
      // NOT_FOUND_STDERR, captured from the real CLI.
      `    printf '%s\\n' ${JSON.stringify(NOT_FOUND_STDERR)} >&2; exit 254 ;;`,
      '  "ssm put-parameter")',
      // A put the CLI reports done that stored nothing.
      '    [[ -n "${STUB_PUT_STORES_NOTHING:-}" ]] && exit 0',
      '    for a in "$@"; do',
      '      if [[ "$a" == file://* ]]; then',
      '        cp "${a#file://}" "$STUB_CAPTURE"; printf "%s" "${a#file://}" > "$STUB_CAPTURED_PATH"',
      '      fi',
      '    done',
      '    exit 0 ;;',
      '  "ssm delete-parameter") exit 0 ;;',
      'esac',
      'echo "unexpected aws invocation: $*" >&2',
      'exit 64',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);

  const env = {
    ...process.env,
    ...awsIdentityStubEnv(caseDir),
    ADMIN_BOOTSTRAP_AWS_BIN: stub,
    STUB_LOG: log,
    STUB_EXISTS: exists,
    STUB_CAPTURE: capture,
    STUB_CAPTURED_PATH: capturedPath,
    STUB_READS: join(caseDir, 'reads'),
    ...opts.extraEnv,
  };
  const [command, argv] = opts.noTerminal
    ? ['setsid', ['--wait', 'bash', SCRIPT, ...args]]
    : ['bash', [SCRIPT, ...args]];
  const res = opts.typed !== undefined
    ? spawnAtTerminal(['bash', SCRIPT, ...args].map((a) => `'${a}'`).join(' '), {
        cwd: REPO_ROOT, env, typed: opts.typed,
      })
    : spawnSync(command as string, argv as string[], {
        cwd: REPO_ROOT,
        env,
        encoding: 'utf-8',
        ...SPAWN_GUARD,
      });

  const calls = existsSync(log)
    ? readFileSync(log, 'utf-8')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => l.split('\x1f').slice(0, -1))
    : [];
  const result: Run = {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    calls,
    request: existsSync(capture) ? readFileSync(capture, 'utf-8') : null,
    requestPath: existsSync(capturedPath) ? readFileSync(capturedPath, 'utf-8') : null,
  };
  rmSync(caseDir, { recursive: true, force: true });
  return result;
}

const verbs = (r: Run) => r.calls.map((c) => `${c[0]} ${c[1]}`);

describe('admin-bootstrap-token.sh guards the first-admin credential', () => {
  it('refuses to provision over an existing parameter and writes nothing', () => {
    // An overwrite would kill a token already handed to the intended first admin
    // and replace it with one nobody holds.
    const r = run(['--target', 'staging', 'provision'], { parameterExists: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`REFUSING: ${PARAM} already exists`);
    expect(verbs(r)).not.toContain('ssm put-parameter');
  });

  it.skipIf(!SETSID)('refuses with no terminal before anything is minted or stored', () => {
    // The token is shown once, on the terminal. Stored with no terminal to show
    // it on, it would be a live admin credential that nobody can read.
    const r = run(['--target', 'staging', 'provision'], { noTerminal: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no terminal to display the token on');
    expect(verbs(r)).not.toContain('ssm put-parameter');
    expect(r.request).toBeNull();
  });

  it('cleanup with nothing present deletes nothing and succeeds', () => {
    // A cleanup run after the app already self-deleted the parameter is the
    // ordinary case, not an error.
    const r = run(['--target', 'staging', 'cleanup']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`Nothing to do: ${PARAM} does not exist`);
    expect(verbs(r)).not.toContain('ssm delete-parameter');
  });

  it.skipIf(!SETSID)('refuses to delete a present token with no terminal to confirm on', () => {
    // An unconfirmed delete kills a token already handed to the intended first
    // admin, who then cannot claim the role.
    const r = run(['--target', 'staging', 'cleanup'], { parameterExists: true, noTerminal: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Not confirmed; nothing was deleted.');
    expect(verbs(r)).toContain('ssm get-parameter');
    expect(verbs(r)).not.toContain('ssm delete-parameter');
  });

  it.skipIf(!SETSID)('an exported ASSUME_YES does not confirm the delete', () => {
    // A variable left in the operator's shell by another tool must not answer a
    // prompt guarding a live credential.
    const r = run(['--target', 'staging', 'cleanup'], {
      parameterExists: true,
      noTerminal: true,
      extraEnv: { ASSUME_YES: 'yes' },
    });
    expect(r.status).toBe(1);
    expect(verbs(r)).not.toContain('ssm delete-parameter');
  });

  it('stores the token only through the restricted request file, never on a command line', () => {
    // Any process reader on the workstation sees every argument vector, so a
    // token passed as an argument is a leaked admin credential.
    const r = run(['--target', 'staging', '--print-to-stdout', ...PROVISION]);
    expect(r.status, r.stderr).toBe(0);

    const put = r.calls.filter((c) => c[0] === 'ssm' && c[1] === 'put-parameter');
    expect(put).toHaveLength(1);
    expect(r.request, 'the stand-in never received a file:// request').not.toBeNull();
    const request = JSON.parse(r.request as string) as { Name: string; Type: string; Value: string };
    expect(request.Name).toBe(PARAM);
    expect(request.Type).toBe('SecureString');
    const stored = JSON.parse(request.Value) as StoredValue;
    expect(stored.token).toMatch(/^[0-9a-f]{64}$/);

    // The handoff line carries the token that was stored, not some other value.
    expect(r.stdout).toContain(`  ${stored.token}\n`);
    for (const call of r.calls) {
      for (const arg of call) {
        expect(arg, `token reached an argument: aws ${call.join(' ')}`).not.toContain(stored.token);
      }
    }
    // The request file does not outlive the run.
    expect(r.requestPath).not.toBeNull();
    expect(existsSync(r.requestPath as string)).toBe(false);
  });

  it('shows no token when the write the CLI reported done stored nothing', () => {
    // Defect caught: the token was shown on the put's exit status alone, so a
    // put that stored nothing handed the first admin a token no parameter
    // holds, which can never be redeemed.
    const r = run(['--target', 'staging', '--print-to-stdout', ...PROVISION], {
      extraEnv: { STUB_PUT_STORES_NOTHING: '1' },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read it back to confirm.*No token is shown/);
    expect(r.stdout).not.toMatch(/^ {2}[0-9a-f]{64}$/m);
  });

  it('refuses --print-to-stdout without its stand-in, before any parameter is written', () => {
    // Defect caught: --print-to-stdout wrote a live admin token to stdout on a
    // real run, so a wrapper, CI log or agent transcript capturing stdout held a
    // working production admin credential.
    const r = run(['--target', 'production', '--print-to-stdout', 'provision'], {
      extraEnv: { ADMIN_BOOTSTRAP_AWS_BIN: '' },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--print-to-stdout is a test seam');
    expect(r.calls).toHaveLength(0);
    // The same flag with the stand-in set still provisions and prints, so the
    // refusal is keyed on the seam, not on the flag alone.
    const ok = run(['--target', 'staging', '--print-to-stdout', ...PROVISION]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/^ {2}[0-9a-f]{64}$/m);
  });

  it('refuses --print-to-stdout when the seam names the real AWS CLI, by name or by another path to it', () => {
    // Defect caught: any value of the seam satisfied the guard, so setting it to
    // the real CLI printed a live admin token to a captured stdout while the run
    // called itself a stand-in.
    const pathDir = join(dir, 'path-with-aws');
    const realCli = join(pathDir, 'aws');
    if (!existsSync(pathDir)) {
      mkdirSync(pathDir);
      writeFileSync(realCli, '#!/usr/bin/env bash\necho "the AWS CLI on PATH was called: $*" >&2\nexit 64\n');
      chmodSync(realCli, 0o755);
      symlinkSync(realCli, join(dir, 'cli-under-another-name'));
    }
    const PATH = `${pathDir}:${process.env.PATH ?? ''}`;
    for (const seam of ['aws', join(dir, 'cli-under-another-name')]) {
      const r = run(['--target', 'staging', '--print-to-stdout', 'provision'], {
        extraEnv: { ADMIN_BOOTSTRAP_AWS_BIN: seam, PATH },
      });
      expect(r.status, `seam ${seam}: ${r.stderr}`).toBe(2);
      expect(r.stderr, `seam ${seam}`).toContain('--print-to-stdout');
      expect(r.stderr, `seam ${seam}`).not.toContain('the AWS CLI on PATH was called');
      expect(r.stdout, `seam ${seam}`).not.toMatch(/[0-9a-f]{64}/);
    }
    // The suite's own stand-in, with that same CLI on PATH, still provisions
    // and prints, so the refusal is keyed on what the seam resolves to.
    const ok = run(['--target', 'staging', '--print-to-stdout', ...PROVISION], { extraEnv: { PATH } });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/^ {2}[0-9a-f]{64}$/m);
  });

  it.each(['staging', 'production'])('encrypts the %s token under that environment\'s own key', (target) => {
    // Defect caught: the request named no key, so the token was encrypted under
    // the account's default key, outside the environment key's controls.
    const r = run(['--target', target, '--print-to-stdout', ...PROVISION]);
    expect(r.status, r.stderr).toBe(0);
    const request = JSON.parse(r.request as string) as { KeyId?: string };
    expect(request.KeyId).toBe(`alias/footbag-${target}`);
  });

  it('says on stderr that its AWS CLI is a stand-in', () => {
    // A stubbed run proves nothing about the account, so it must not read like a
    // real one in a log an operator later trusts.
    const r = run(['--target', 'staging', 'cleanup']);
    expect(r.stderr).toContain('using a stand-in for the AWS CLI');
  });

  it('proves the identity a named --profile reaches before reading the token', () => {
    // Defect caught: the documented form, which always names a profile, reads
    // and writes the token as whatever that profile happens to reach, and the
    // operator is never told which principal handled a live admin credential.
    const r = run(['--target', 'staging', '--profile', 'footbag-operator', 'status']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('== AWS identity:');
    expect(r.stderr).toContain(STUB_OPERATOR_ARN);
  });

  it('refuses, reading and writing nothing, when the named --profile does not authenticate', () => {
    // Defect caught: a profile whose key was rotated away goes on to read the
    // token, and its failure surfaces as a token read error rather than as the
    // credential that needs replacing.
    const failing = join(dir, 'aws-identity-fails.sh');
    writeFileSync(
      failing,
      [
        '#!/usr/bin/env bash',
        'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then echo footbag-operator; exit 0; fi',
        'echo "An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation" >&2',
        'exit 254',
      ].join('\n'),
    );
    chmodSync(failing, 0o755);
    const r = run(['--target', 'staging', '--profile', 'footbag-operator', 'status'], {
      extraEnv: { AWS_PROFILE_BIN: failing, AWS_IDENTITY_BIN: failing },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not authenticate');
    expect(verbs(r).filter((v) => v.startsWith('ssm '))).toEqual([]);
  });
});

describe('admin-bootstrap-token.sh binds the token to one member, a reason and a day', () => {
  const DAY_MS = 86_400_000;

  // Defect caught: a stored value the claim page cannot read, or one that
  // outlives its day, so the member it was made for is refused, or it stays
  // good for days. The bound on the expiry is the run's own start and end.
  it('stores the member, the reason and an expiry 24 hours on, whatever the reason contains', () => {
    const reason = String.raw`"Last" admin is lost \ away; $(id) isn't "back" é`;
    const before = Date.now();
    const r = run(['--target', 'staging', '--print-to-stdout', '--member', 'Second_Admin', '--reason', reason, 'provision']);
    const after = Date.now();
    expect(r.status, r.stderr).toBe(0);
    const stored = storedValue(r);
    expect(Object.keys(stored).sort()).toEqual(['expires_at', 'member', 'reason', 'token']);
    expect(stored.member).toBe('second_admin');
    expect(stored.reason).toBe(reason);
    expect(stored.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const expires = Date.parse(stored.expires_at);
    // The stamp is cut to the second, so it may read up to one second early.
    expect(expires).toBeGreaterThanOrEqual(before + DAY_MS - 1000);
    expect(expires).toBeLessThanOrEqual(after + DAY_MS);
  });

  // Defect caught: the read-back compares the token alone, so a parameter
  // holding another member's name is confirmed and the token shown.
  it('shows no token when the stored value reads back changed anywhere', () => {
    const r = run(['--target', 'staging', '--print-to-stdout', ...PROVISION], {
      extraEnv: { STUB_READS_BACK_CHANGED: 'first_admin' },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('something other than what was written');
    expect(r.stdout).not.toMatch(/[0-9a-f]{64}/);
  });

  // Defect caught: a token stored for nobody, for a profile that cannot exist,
  // or with no reason, which the claim page then refuses without saying why.
  it('refuses a member or reason that is empty or malformed, before any AWS call', () => {
    const cases: [string, string[]][] = [
      ['an empty member', ['--member', '', '--reason', REASON]],
      ['a profile address', ['--member', '/members/first_admin', '--reason', REASON]],
      ['a display name', ['--member', 'First Admin', '--reason', REASON]],
      ['an empty reason', ['--member', 'first_admin', '--reason', '']],
      ['a blank reason', ['--member', 'first_admin', '--reason', '   ']],
      ['a reason of two lines', ['--member', 'first_admin', '--reason', 'one\ntwo']],
      ['a reason past the 500 characters', ['--member', 'first_admin', '--reason', 'r'.repeat(501)]],
    ];
    for (const [name, flags] of cases) {
      const r = run(['--target', 'staging', '--print-to-stdout', ...flags, 'provision']);
      expect(r.status, name).toBe(2);
      expect(r.calls, name).toEqual([]);
    }
    const longest = run(['--target', 'staging', '--print-to-stdout', '--member', 'first_admin', '--reason', 'r'.repeat(500), 'provision']);
    expect(longest.status, longest.stderr).toBe(0);
  });

  it('refuses the member and the reason on an action that stores nothing', () => {
    expect(run(['--target', 'staging', '--member', 'first_admin', 'status']).status).toBe(2);
    expect(run(['--target', 'staging', '--reason', REASON, 'cleanup']).status).toBe(2);
  });

  // Defect caught: the documented command, which names neither, fails, or
  // stores a token with the answers lost.
  it.skipIf(!HAS_PTY_DRIVER)('asks for the member and the reason on the terminal, then shows the token there', () => {
    const r = run(['--target', 'staging', 'provision'], { typed: `first_admin\n${REASON}\n` });
    expect(r.status, r.stdout).toBe(0);
    const stored = storedValue(r);
    expect(stored).toMatchObject({ member: 'first_admin', reason: REASON });
    expect(r.stdout).toContain(stored.token);
  });

  it.skipIf(!HAS_PTY_DRIVER)('stores nothing when what is typed is empty or malformed', () => {
    for (const typed of ['\n', 'First Admin\n', 'first_admin\n\n']) {
      const r = run(['--target', 'staging', 'provision'], { typed });
      expect(r.status, JSON.stringify(typed)).toBe(1);
      expect(verbs(r), JSON.stringify(typed)).not.toContain('ssm put-parameter');
    }
  });

  it.skipIf(!SETSID)('refuses to ask with no terminal, before anything is stored', () => {
    const r = run(['--target', 'staging', '--print-to-stdout', 'provision'], { noTerminal: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no terminal to ask');
    expect(verbs(r)).not.toContain('ssm put-parameter');
  });
});

describe('admin-bootstrap-token.sh status reads the token strictly and waits for the claim', () => {
  // Defect caught: an operator is told the token is waiting when its day is
  // over, or the status read decrypts and could print a live credential.
  it('says when the token expires, without decrypting it', () => {
    const soon = run(['--target', 'staging', 'status'], {
      parameterExists: true, extraEnv: { STUB_MODIFIED: '2098-11-11T09:14:02.531000-07:00' },
    });
    expect(soon.status, soon.stderr).toBe(0);
    expect(soon.stdout).toMatch(/^PRESENT:/m);
    // 09:14:02 at seven hours behind is 16:14:02, a day later.
    expect(soon.stdout).toMatch(/expires at 2098-11-12T16:14:02Z/);

    const over = run(['--target', 'staging', 'status'], {
      parameterExists: true, extraEnv: { STUB_MODIFIED: '2020-11-11T09:14:02.531000-07:00' },
    });
    expect(over.stdout).toMatch(/expired at 2020-11-12T16:14:02Z/);

    for (const call of [...soon.calls, ...over.calls]) expect(call).not.toContain('--with-decryption');
  });

  it('says the expiry could not be read rather than inventing one', () => {
    const r = run(['--target', 'staging', 'status'], { parameterExists: true, extraEnv: { STUB_MODIFIED: 'None' } });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^PRESENT:/m);
    expect(r.stdout).toContain('expiry could not be read');
  });

  const NO_PAUSE = { ADMIN_BOOTSTRAP_POLL_SECS: '0' };
  const reads = (r: Run) => verbs(r).filter((v) => v === 'ssm get-parameter').length;

  // Defect caught: a read that failed (lost network, an expired session, a
  // missing permission) reported as ABSENT, so the sitting records a first-admin
  // claim as done when nobody has claimed the token.
  it('fails on a read AWS refused, never reporting the token absent', () => {
    const r = run(['--target', 'staging', 'status'], {
      parameterExists: true, extraEnv: { STUB_READ_FAILS: '1' },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/^ABSENT:/m);
    expect(r.stderr).toContain('AccessDeniedException');
  });

  // The positive control for the case above: AWS's own not-found is absence.
  it('reports ABSENT on the not-found AWS returns for a spent token', () => {
    const r = run(['--target', 'staging', 'status']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^ABSENT:/m);
  });

  // Defect caught: the wait reports the claim done before the token is spent,
  // or never notices that it was.
  it('waits while the token is present and passes once the claim spends it', () => {
    const r = run(['--target', 'staging', 'status', '--wait-minutes', '5'], {
      // Spent on the sixth read, so a wait that stops after one more check while
      // the token is still there reports it present rather than spent.
      parameterExists: true, extraEnv: { ...NO_PAUSE, STUB_SPENT_ON_READ: '6' },
    });
    expect(r.status, r.stderr).toBe(0);
    // The guidance goes to stderr: a caller that holds stdout until the step
    // ends (the readiness sitting) would otherwise keep the operator from it
    // for the whole wait. The verdict stays on stdout, where callers read it.
    expect(r.stderr).toMatch(/^WAITING:/m);
    expect(r.stdout).not.toMatch(/^WAITING:/m);
    expect(r.stdout).toMatch(/^ABSENT:/m);
    expect(reads(r)).toBeGreaterThanOrEqual(6);
  });

  // Defect caught: a wait with no end, which hangs the sitting, or one that
  // ends without saying the claim did not happen.
  it('gives up with exit 3 when the token is still present at the end of the wait', () => {
    const r = run(['--target', 'staging', 'status', '--wait-minutes', '1'], {
      parameterExists: true, extraEnv: NO_PAUSE,
    });
    expect(r.status).toBe(3);
    expect(r.stdout).toMatch(/^PRESENT:/m);
    expect(r.stdout).not.toMatch(/^ABSENT:/m);
  });

  // Defect caught: a failed read part way through the wait taken as the claim.
  it('stops with a failure when a read fails during the wait', () => {
    const r = run(['--target', 'staging', 'status', '--wait-minutes', '5'], {
      parameterExists: true, extraEnv: { ...NO_PAUSE, STUB_READ_FAILS: '1' },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/^ABSENT:/m);
  });

  // Defect caught: a wait accepted on an action it means nothing for.
  it('refuses --wait-minutes on any action but status, and a non-number', () => {
    expect(run(['--target', 'staging', 'cleanup', '--wait-minutes', '5']).status).toBe(2);
    expect(run(['--target', 'staging', 'status', '--wait-minutes', 'soon']).status).toBe(2);
  });
});
