/**
 * scripts/install-host-credentials.sh — the refusals ahead of writing a runtime
 * credential onto a deployed host.
 *
 * This script installs the long-lived access key the application authenticates
 * with, into /root/.aws on one of the two hosts. The mutating half needs a real
 * host, a real sudo password and a real key, and is not exercised here. What is
 * pinned is everything that decides WHERE the credential goes and whether the
 * material is fit to send, because those are the judgements a wrong answer
 * carries out silently: every step after a mistargeted run succeeds against the
 * wrong host exactly as readily as against the right one.
 *
 * Chief among them is that `--target` has no default. With a default of staging,
 * a run meaning production with the flag forgotten would install the production
 * source-profile key onto the staging host under staging profile names, having
 * also sent the production sudo password there.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { connectingAs, SHARED_ACCOUNT } from '../fixtures/sshConfigStub';
import { spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/install-host-credentials.sh');

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-hostcreds-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** A keys file of the shape `aws iam create-access-key` writes. */
function keysFile(mode = 0o600, body?: string): string {
  const path = join(workDir, 'keys.json');
  writeFileSync(
    path,
    body ??
      JSON.stringify({
        AccessKey: { AccessKeyId: 'AKIAFAKE', SecretAccessKey: 'secret-value-not-real' },
      }),
    'utf-8',
  );
  chmodSync(path, mode);
  return path;
}

function run(args: string[]) {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: 'fixture-sudo-password\n',
    env: { ...process.env, ...NO_AWS_CREDENTIALS },
    ...SPAWN_GUARD,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/**
 * The same, with nothing on stdin. The retirement modes take no password, and a
 * run that supplied one anyway would not prove they do not ask for it.
 */
function runNoStdin(args: string[]) {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: '',
    env: { ...process.env, ...NO_AWS_CREDENTIALS },
    ...SPAWN_GUARD,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('install-host-credentials.sh — which host it is aimed at', () => {
  it('refuses without a target, and says why there is no default', () => {
    const r = run([keysFile()]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--target is required/);
    expect(r.stderr).toMatch(/no default/);
  });

  it('names the consequence rather than only the rule', () => {
    // A refusal that says "this is required" teaches nothing. This one has to
    // say what a defaulted target would have done, because the failure it
    // prevents leaves no trace: the wrong host accepts the credential happily.
    //
    // The general half now comes from the shared helper and the script adds
    // what it costs HERE. Both are asserted, because the shared half alone
    // would be the generic message this case exists to reject.
    const r = run([keysFile()]);
    expect(r.stderr).toMatch(/never inherited from ambient state/);
    expect(r.stderr).toMatch(/the password and the key both reach/);
    expect(r.stderr).toMatch(/nothing failing to say so/);
  });

  it('refuses a target that is neither environment', () => {
    const r = run(['--target', 'prod', keysFile()]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/must be 'staging' or 'production'/);
  });

  it('refuses --target with no value', () => {
    const r = run(['--target']);
    expect(r.status).toBe(2);
  });

  it('refuses an unknown flag rather than ignoring it', () => {
    const r = run(['--target', 'staging', '--nope', keysFile()]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown flag '--nope'");
  });
});

describe('install-host-credentials.sh — whether the material is fit to send', () => {
  it('does not require a keys file, because it mints the key itself', () => {
    // A mandatory keys file would make the ordinary path begin with the
    // operator running `aws iam create-access-key` into a temp file by hand and
    // end with them remembering to shred it. Omitting it reaches the minting
    // path, which writes no secret to disk at all. Without a
    // terminal that path refuses at the library's own guard rather than at an
    // argument check, which is what this asserts: exit 1, not the exit 2 of a
    // usage error.
    const r = run(['--target', 'staging']);
    expect(r.status).not.toBe(2);
    expect(r.stderr).not.toMatch(/keys file is required/);
  });

  it('refuses a keys file it cannot read', () => {
    const r = run(['--target', 'staging', join(workDir, 'absent.json')]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cannot read keys file/);
  });

  it('refuses a world-readable keys file, and treats the key as exposed', () => {
    // The window between issuing a key and shredding the file is when a
    // co-tenant on a shared workstation could read it, so the mode is not a
    // tidiness check: a file that was readable must be assumed to have been read.
    const r = run(['--target', 'staging', keysFile(0o644)]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/expected 600/);
    expect(r.stderr).toMatch(/Treat the key it holds as exposed/);
    // And it now names the better answer rather than only the repair: a run
    // that mints its own key has no temp file to get the mode wrong on.
    expect(r.stderr).toMatch(/run this script with no keys file at all/);
  });

  it('refuses --retire with no key id', () => {
    const r = run(['--target', 'staging', '--retire']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--retire requires the key id/);
  });

  it('refuses --delete with no key id', () => {
    const r = run(['--target', 'staging', '--delete']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--delete requires the key id/);
  });

  it('refuses to install and retire in one run', () => {
    // The window between them is the point: the old key stays active so the
    // host never stops, and the operator watches before cutting it.
    const r = run(['--target', 'staging', '--rotate', '--retire', 'AKIAOLD']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/separate runs/);
  });

  it('refuses a keys file alongside a retirement', () => {
    const r = run(['--target', 'staging', '--retire', 'AKIAOLD', keysFile(0o600)]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/separate runs/);
  });

  it('demands the sudo password on a retirement, because it asks the host to prove itself', () => {
    // This is the opposite of what it did first, and the change is the point.
    // Asking the WORKSTATION to resolve footbag-<env>-runtime proves only that
    // the operator can assume the role: a workstation profile chains from the
    // operator's own key and says nothing about /root/.aws/credentials on the
    // host. An install that never ran, or that landed on the other
    // environment's host, passed that check -- and deactivating the predecessor
    // then took the host off SSM, S3 and SES at its next call, hours later, as
    // an opaque denial. The proof has to come from the host, so the run
    // connects, so it needs the password.
    // Asserted on the guard's condition rather than on a run, because the
    // refusal fires only when stdin is a TERMINAL and a spawned test never has
    // one. The condition is the contract: only --delete is exempt.
    const script = readFileSync(SCRIPT, 'utf-8');
    expect(script).toMatch(/if \[\[ "\$ACTION" != "delete" && -t 0 \]\]; then/);
    expect(script).not.toMatch(/if \[\[ "\$ACTION" == "install" && -t 0 \]\]; then/);
  });

  it('proves the chain from the host, not from this workstation', () => {
    const script = readFileSync(SCRIPT, 'utf-8');
    const retire = script.slice(script.indexOf('    retire)'), script.indexOf('    delete)'));
    // Over the wire, reading the host's own credential files.
    expect(retire).toMatch(/AWS_SHARED_CREDENTIALS_FILE=\/root\/\.aws\/credentials/);
    expect(retire).toMatch(/assumed-role/);
    // And never through the workstation's chain helper, which is what it used
    // to do and what made the check meaningless here.
    expect(retire).not.toMatch(/aws_identity_require_chain/);
  });

  it('pins the host key before connecting on a retirement too', () => {
    // The stream carries the sudo password on line one, so a first connection
    // to a substituted host would hand it over before anything was checked.
    const script = readFileSync(SCRIPT, 'utf-8');
    const block = script.slice(script.indexOf('if [[ "$ACTION" != "install" ]]; then'));
    expect(block.slice(0, block.indexOf('    retire)'))).toMatch(/require_pinned_known_hosts/);
  });

  it('refuses a keys file that does not carry a key', () => {
    const r = run(['--target', 'staging', keysFile(0o600, '{"AccessKey":{}}')]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not contain/);
  });
});

describe('install-host-credentials.sh — a bare install onto a rebuilt host', () => {
  /**
   * Up to the point where it would mint: a stand-in host confirming staging and
   * reporting which source-profile key it holds, a stand-in IAM listing the
   * user's keys, and `ssh -G` resolving the alias.
   */
  function runBare(hostKey: string, userKeys: string) {
    const ssh = join(workDir, 'ssh-host.sh');
    writeFileSync(ssh, [
      '#!/usr/bin/env bash',
      'cat >/dev/null',
      'case "$*" in',
      '  *footbag-host-identity*) printf -- "---FOOTBAG-HOST-ENV---\\nstaging\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n" ;;',
      `  *footbag-host-key-id*) printf -- "---FOOTBAG-KEY-ID---\\n%s\\n---FOOTBAG-END---\\n" ${JSON.stringify(hostKey)} ;;`,
      'esac',
      'exit 0',
    ].join('\n'));
    chmodSync(ssh, 0o755);
    const aws = join(workDir, 'iam.sh');
    const count = userKeys.split(' ').filter(Boolean).length;
    writeFileSync(aws, [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${JSON.stringify(join(workDir, 'iam.log'))}`,
      `case "$2" in list-access-keys) case "$*" in *length*) echo ${count} ;; *) echo ${JSON.stringify(userKeys)} ;; esac ;; esac`,
      'exit 0',
    ].join('\n'));
    chmodSync(aws, 0o755);
    const pin = join(workDir, 'known_hosts');
    writeFileSync(pin, 'footbag-staging ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const r = spawnSync('bash', [SCRIPT, '--target', 'staging'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: 'fixture-sudo-password\n',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        ...connectingAs(SHARED_ACCOUNT, workDir),
        IAM_KEY_AWS_BIN: aws,
        FOOTBAG_HOST_SSH_BIN: ssh,
        FOOTBAG_KNOWN_HOSTS: pin,
      },
      ...SPAWN_GUARD,
    });
    return { status: r.status, stderr: r.stderr ?? '' };
  }

  it('names the rotation and every dead key when the host holds none of the user\'s keys', () => {
    // Defect caught: the rebuilt host is told only "already holds 1 access
    // key(s)", the operator reads it as in service, and the deploy then fails
    // at the go-live marker guard on a host with no credential at all.
    const r = runBare('', 'AKIAEXAMPLEEXAMPLE02');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/footbag-staging-source-profile already holds an access key, and this host holds none of them/);
    expect(r.stderr).toMatch(/install-host-credentials\.sh --target staging --rotate/);
    expect(r.stderr).toMatch(/< ~\/AWS\/AWS_OPERATOR\.txt bash scripts\/install-host-credentials\.sh --target staging --retire AKIAEXAMPLEEXAMPLE02/);
    expect(r.stderr).toMatch(/bash scripts\/install-host-credentials\.sh --target staging --delete AKIAEXAMPLEEXAMPLE02/);
    expect(readFileSync(join(workDir, 'iam.log'), 'utf-8')).not.toMatch(/create-access-key/);
  });

  it('treats a host holding a key the user no longer has as rebuilt too', () => {
    const r = runBare('AKIAEXAMPLEEXAMPLE03', 'AKIAEXAMPLEEXAMPLE02');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/The host holds AKIAEXAMPLEEXAMPLE03, which is not a key of footbag-staging-source-profile/);
  });

  it('leaves a host whose key is in service to the library\'s own refusal', () => {
    // The passing side: not a rebuild, so not sent off to rotate.
    const r = runBare('AKIAEXAMPLEEXAMPLE01', 'AKIAEXAMPLEEXAMPLE01');
    expect(r.status).toBe(1);
    expect(r.stderr).not.toMatch(/this host holds none of them/);
    expect(r.stderr).toMatch(/already holds 1 access key\(s\)/);
  });
});

describe('install-host-credentials.sh — a keys file never replaces a key in service', () => {
  /**
   * A keys-file install on staging against a stand-in host reporting the key it
   * holds and a stand-in IAM answering that key's status. Every session's
   * arguments are logged, so the install session can be seen to open or not.
   */
  function runKeysFile(hostKey: string, heldStatus: string, extra: string[] = []) {
    const sessions = join(workDir, 'sessions.log');
    const ssh = join(workDir, 'ssh-host.sh');
    writeFileSync(ssh, [
      '#!/usr/bin/env bash',
      `echo "== $*" >> ${JSON.stringify(sessions)}`,
      'cat >/dev/null',
      'case "$*" in',
      '  *footbag-host-identity*) printf -- "---FOOTBAG-HOST-ENV---\\nstaging\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n" ;;',
      `  *footbag-host-key-id*) printf -- "---FOOTBAG-KEY-ID---\\n%s\\n---FOOTBAG-END---\\n" ${JSON.stringify(hostKey)} ;;`,
      'esac',
      'exit 0',
    ].join('\n'));
    chmodSync(ssh, 0o755);
    const aws = join(workDir, 'iam.sh');
    writeFileSync(aws, [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${JSON.stringify(join(workDir, 'iam.log'))}`,
      `case "$*" in *list-access-keys*Status*) echo ${JSON.stringify(heldStatus)} ;; esac`,
      'exit 0',
    ].join('\n'));
    chmodSync(aws, 0o755);
    const pin = join(workDir, 'known_hosts');
    writeFileSync(pin, 'footbag-staging ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const keys = keysFile(0o600, JSON.stringify({
      AccessKey: { AccessKeyId: 'AKIAEXAMPLEEXAMPLE02', SecretAccessKey: 'secret-value-not-real' },
    }));
    const r = spawnSync('bash', [SCRIPT, '--target', 'staging', ...extra, keys], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: 'fixture-sudo-password\n',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        ...connectingAs(SHARED_ACCOUNT, workDir),
        IAM_KEY_AWS_BIN: aws,
        FOOTBAG_HOST_SSH_BIN: ssh,
        FOOTBAG_KNOWN_HOSTS: pin,
      },
      ...SPAWN_GUARD,
    });
    let log = '';
    try { log = readFileSync(sessions, 'utf-8'); } catch { /* no session opened */ }
    // The install session is the one carrying no read label of its own.
    const installed = log.split('\n').some((l) => l.startsWith('== ') && !/footbag-host-(identity|key-id)/.test(l));
    return { status: r.status, stderr: r.stderr ?? '', installed };
  }

  it('refuses a different key while the host\'s key is still active, naming the rotation', () => {
    // Defect caught: a keys file swapping out the key the site is running on,
    // with nothing left to fall back to and no retirement of the old one.
    const r = runKeysFile('AKIAEXAMPLEEXAMPLE01', 'Active');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/this host holds the access key AKIAEXAMPLEEXAMPLE01, still active/);
    expect(r.stderr).toMatch(/install-host-credentials\.sh --target staging --rotate/);
    expect(r.stderr).toMatch(/install-host-credentials\.sh --target staging --retire AKIAEXAMPLEEXAMPLE01/);
    expect(r.installed).toBe(false);
  });

  it('reinstalls the same key the host already holds', () => {
    // Defect caught: the guard blocking a re-run that only repairs the files.
    const r = runKeysFile('AKIAEXAMPLEEXAMPLE02', 'Active');
    expect(r.stderr).not.toMatch(/REFUSING/);
    expect(r.installed).toBe(true);
  });

  it('installs onto a host holding no key, as a lost host reinstalled from the vault', () => {
    const r = runKeysFile('', '');
    expect(r.stderr).not.toMatch(/REFUSING/);
    expect(r.installed).toBe(true);
  });

  it('installs over a key IAM has already deactivated', () => {
    // Defect caught: a host stranded on a dead key with no way to be given the
    // replacement from the vault.
    const r = runKeysFile('AKIAEXAMPLEEXAMPLE01', 'Inactive');
    expect(r.stderr).not.toMatch(/REFUSING/);
    expect(r.installed).toBe(true);
  });

  it('installs a different key when the run is a named rotation', () => {
    const r = runKeysFile('AKIAEXAMPLEEXAMPLE01', 'Active', ['--rotate']);
    expect(r.stderr).not.toMatch(/REFUSING/);
    expect(r.installed).toBe(true);
  });
});

describe('install-host-credentials.sh --retire, against a stand-in host and IAM', () => {
  /**
   * A host confirming staging and reporting the key it holds, which records
   * every session's stream so the chain proof can be seen to run or not; an IAM
   * listing the user's keys and recording any change. With no terminal the run
   * stops at the typed confirmation, so nothing is ever deactivated here: what
   * is pinned is everything the retirement decides before it asks.
   */
  function runRetire(hostKey: string, userKeys: string, oldKey: string) {
    const sessions = join(workDir, 'sessions.log');
    const ssh = join(workDir, 'ssh-host.sh');
    writeFileSync(ssh, [
      '#!/usr/bin/env bash',
      `{ echo "== $*"; cat; } >> ${JSON.stringify(sessions)}`,
      'case "$*" in',
      '  *footbag-host-identity*) printf -- "---FOOTBAG-HOST-ENV---\\nstaging\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n" ;;',
      `  *footbag-host-key-id*) printf -- "---FOOTBAG-KEY-ID---\\n%s\\n---FOOTBAG-END---\\n" ${JSON.stringify(hostKey)} ;;`,
      'esac',
      'exit 0',
    ].join('\n'));
    chmodSync(ssh, 0o755);
    const aws = join(workDir, 'iam.sh');
    writeFileSync(aws, [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${JSON.stringify(join(workDir, 'iam.log'))}`,
      `case "$2" in list-access-keys) echo ${JSON.stringify(userKeys)} ;; esac`,
      'exit 0',
    ].join('\n'));
    chmodSync(aws, 0o755);
    const pin = join(workDir, 'known_hosts');
    writeFileSync(pin, 'footbag-staging ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const r = spawnSync('bash', [SCRIPT, '--target', 'staging', '--retire', oldKey], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: 'fixture-sudo-password\n',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        ...connectingAs(SHARED_ACCOUNT, workDir),
        IAM_KEY_AWS_BIN: aws,
        FOOTBAG_HOST_SSH_BIN: ssh,
        FOOTBAG_KNOWN_HOSTS: pin,
      },
      ...SPAWN_GUARD,
    });
    const log = (p: string) => { try { return readFileSync(p, 'utf-8'); } catch { return ''; } };
    return {
      status: r.status,
      stderr: r.stderr ?? '',
      stdout: r.stdout ?? '',
      proofRan: /RUNTIME_PROFILE=/.test(log(sessions)),
      iam: log(join(workDir, 'iam.log')),
    };
  }

  it('refuses to retire the key the host itself holds, before any proof or change', () => {
    // Defect caught: a retirement named with the host's own key passed the chain
    // proof, which only says the host works right now, and then cut the key the
    // host was running on.
    const r = runRetire('AKIAEXAMPLEEXAMPLE01', 'AKIAEXAMPLEEXAMPLE01 AKIAEXAMPLEEXAMPLE02', 'AKIAEXAMPLEEXAMPLE01');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/AKIAEXAMPLEEXAMPLE01 is the key staging's host holds/);
    expect(r.proofRan).toBe(false);
    expect(r.iam).not.toMatch(/update-access-key/);
  });

  it('proves the host\'s chain before retiring a key the host does not hold', () => {
    // The passing side of the refusal above: a dead key goes through to the
    // proof, and the run stops only at the typed confirmation.
    const r = runRetire('AKIAEXAMPLEEXAMPLE01', 'AKIAEXAMPLEEXAMPLE01 AKIAEXAMPLEEXAMPLE02', 'AKIAEXAMPLEEXAMPLE02');
    expect(r.proofRan).toBe(true);
    expect(r.stderr).toMatch(/no terminal to confirm on/);
    expect(r.iam).not.toMatch(/update-access-key/);
  });

  it('retires one of two keys without the proof when the host holds neither', () => {
    // Defect caught: a user holding the two keys IAM allows while the host held
    // neither could not be rotated, and the retirement that would free a slot
    // demanded a proof from a host with no working key, so nothing could move.
    const r = runRetire('', 'AKIAEXAMPLEEXAMPLE02 AKIAEXAMPLEEXAMPLE03', 'AKIAEXAMPLEEXAMPLE02');
    expect(r.proofRan).toBe(false);
    expect(r.stdout).toMatch(/holds two keys and staging's host holds neither/);
    expect(r.stderr).toMatch(/no terminal to confirm on/);
  });

  it('still demands the proof from a host holding none of a single remaining key', () => {
    // The bound of the exception: one key on the user is not the deadlock, and
    // retiring it without proof would leave the identity with none.
    const r = runRetire('', 'AKIAEXAMPLEEXAMPLE02', 'AKIAEXAMPLEEXAMPLE02');
    expect(r.proofRan).toBe(true);
  });
});

describe('install-host-credentials.sh — the host half\'s problems reach the closing report', () => {
  /**
   * The keys-file install, run end to end: a stand-in ssh client confirms the
   * host is staging, then consumes the password line and runs the rest of the
   * stream (the remote report helper and the root-side body) with bash, against
   * stand-in system tools and a stand-in aws on the host. This workstation's
   * own identity and account reads go to a separate stand-in aws.
   */
  function runInstall(marker: 'false' | 'denied', target = 'staging', typed?: string) {
    const localBin = join(workDir, 'local-bin');
    const hostBin = join(workDir, 'host-bin');
    const passSeen = join(workDir, 'pass-seen');
    for (const d of [localBin, hostBin]) mkdirSync(d, { recursive: true });
    const exec = (file: string, lines: string[]) => {
      writeFileSync(file, ['#!/usr/bin/env bash', ...lines].join('\n') + '\n');
      chmodSync(file, 0o755);
    };
    exec(join(localBin, 'aws'), [
      'case "$*" in',
      '  *"--query Account"*) echo 123456789012 ;;',
      '  *) echo arn:aws:iam::123456789012:user/footbag-operator ;;',
      'esac',
    ]);
    exec(join(hostBin, 'install'), ['exit 0']);
    exec(join(hostBin, 'getent'), ['echo "awscreds:x:1500:"']);
    exec(join(hostBin, 'aws'), [
      'case "$1 $2" in',
      '  "sts get-caller-identity") echo "arn:aws:sts::123456789012:assumed-role/footbag-staging-app-runtime/x" ;;',
      marker === 'false'
        ? '  "ssm get-parameter") echo false ;;'
        : '  "ssm get-parameter") echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: stub" >&2; exit 254 ;;',
      'esac',
    ]);
    const ssh = join(workDir, 'ssh-host.sh');
    exec(ssh, [
      'case "$*" in',
      '  *footbag-host-identity*) cat >/dev/null; printf -- "---FOOTBAG-HOST-ENV---\\nstaging\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n"; exit 0 ;;',
      '  *"SSH OK"*) echo "    SSH OK"; exit 0 ;;',
      'esac',
      'IFS= read -r pass',
      `printf '%s\\n' "$pass" > ${JSON.stringify(passSeen)}`,
      `PATH=${JSON.stringify(hostBin)}:$PATH exec bash`,
    ]);
    const pin = join(workDir, 'known_hosts');
    writeFileSync(pin, 'footbag-staging ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const keys = keysFile(
      0o600,
      JSON.stringify({ AccessKey: { AccessKeyId: 'AKIAEXAMPLEEXAMPLE05', SecretAccessKey: 'secret-value-not-real' } }),
    );
    const sshEnv = connectingAs(SHARED_ACCOUNT, workDir);
    const env = {
      ...process.env,
      ...NO_AWS_CREDENTIALS,
      ...sshEnv,
      PATH: `${localBin}:${sshEnv.PATH}`,
      AWS_IDENTITY_BIN: join(localBin, 'aws'),
      FOOTBAG_HOST_SSH_BIN: ssh,
      FOOTBAG_KNOWN_HOSTS: pin,
      FOOTBAG_CR_REPORT_TO: '',
    };
    let r: { status: number | null; stdout?: string; stderr?: string };
    if (typed === undefined) {
      r = spawnSync('bash', [SCRIPT, '--target', target, keys], {
        cwd: process.cwd(),
        encoding: 'utf-8',
        input: 'fixture-sudo-password\n',
        env,
        ...SPAWN_GUARD,
      });
    } else {
      // At a terminal: the password still arrives on stdin from a file, and the
      // confirmation is typed at the terminal, as an operator's run does.
      const passFile = join(workDir, 'pass-in');
      writeFileSync(passFile, 'fixture-sudo-password\n', { mode: 0o600 });
      const t = spawnAtTerminal(`bash '${SCRIPT}' --target ${target} '${keys}' < '${passFile}'`, { typed: [typed], env, cwd: process.cwd() });
      r = { status: t.status, stdout: t.stdout, stderr: t.stdout };
    }
    const stderr = r.stderr ?? '';
    let seen = '';
    try { seen = readFileSync(passSeen, 'utf-8'); } catch { seen = ''; }
    return {
      status: r.status,
      stdout: r.stdout ?? '',
      stderr,
      report: stderr.slice(stderr.indexOf('==== Closing report')),
      passSeen: seen,
      keysLeft: (() => { try { readFileSync(keys); return true; } catch { return false; } })(),
    };
  }

  it('fails the install when the host cannot read its go-live marker, naming the reason', () => {
    // Defect caught: the host's denied marker read was printed as "absent;
    // expected" and the run said the chain was installed, so the next deploy
    // refused at its go-live guard with nothing pointing back here.
    const r = runInstall('denied');
    expect(r.status, r.stderr).toBe(1);
    expect(r.report).toContain('AccessDeniedException');
    expect(r.stdout).not.toMatch(/Credential chain installed/);
    // The keys file stays for a retry: the credential was not shown working.
    expect(r.keysLeft).toBe(true);
    expect(r.passSeen).toBe('fixture-sudo-password\n');
  });

  it('stops a keys-file install on production for a typed APPLY before reaching the host', () => {
    // Defect caught: a key brought in a file was installed on production's
    // host with no confirmation, so a run with nobody at a terminal replaced
    // the credential the site's containers use.
    const r = runInstall('false', 'production');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/no terminal to confirm on/);
    expect(r.passSeen, 'the host was sent the password').toBe('');
    expect(r.keysLeft).toBe(true);
  });

  it('at a terminal, a declined keys-file install on production reaches no host', () => {
    // Defect caught: a declined confirmation was ignored, so the key in the
    // file went on to production's host although the operator said no.
    const r = runInstall('false', 'production', 'no\n');
    expect(r.status, r.stdout).not.toBe(0);
    expect(r.stdout).toMatch(/Aborted: nothing was installed\./);
    expect(r.passSeen, 'the host was sent the password').toBe('');
    expect(r.keysLeft).toBe(true);
  });

  it('passes an install whose host proves its chain, with nothing to list', () => {
    const r = runInstall('false');
    expect(r.status, r.stderr).toBe(0);
    expect(r.report).toMatch(/No errors or warnings/);
    expect(r.stdout).toMatch(/Credential chain installed/);
    expect(r.keysLeft).toBe(false);
  });
});
