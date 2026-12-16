/**
 * scripts/setup-operator-workstation.sh — the one command a new operator runs.
 *
 * Its whole value is that it REPORTS rather than fails. Each step is either
 * `[ok]` or `[TODO]`, and a `[TODO]` names what to do; the operator fixes those
 * and runs it again. That is only true if no step can abort the run, which is
 * the property most easily lost: the script runs under `set -euo pipefail`, so
 * any check whose command exits non-zero outside a condition kills it halfway
 * down and the operator sees a partial list with no verdict.
 *
 * The case that proved it: `grep -c` PRINTS its count and THEN exits 1 when that
 * count is zero, so a `|| echo 0` fallback produced "0\n0" and the arithmetic
 * that read it died with a bash syntax error — on an EMPTY credential file,
 * which is exactly the state that check exists to catch.
 *
 * So what is pinned here is that a cold machine gets a full report and a verdict,
 * that each individual defect is reported rather than fatal, and that `--check`
 * changes nothing.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';

const SCRIPT = join(process.cwd(), 'scripts/setup-operator-workstation.sh');

let fakeHome: string;

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  // The developer's own AWS variables are stripped rather than inherited. The
  // script now resolves an identity on every run, and an exported AWS_PROFILE or
  // key pair in the parent shell is an identity: left in place it would send a
  // TEST to the real AWS, and the verdict would then depend on whose machine ran
  // it and whether that person's key was live that day.
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    'AWS_PROFILE',
    'AWS_DEFAULT_PROFILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
  ]) {
    delete inherited[name];
  }

  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: {
      ...inherited,
      HOME: fakeHome,
      // Pointed into the throwaway home so no run can read or write the
      // operator's own pin.
      FOOTBAG_KNOWN_HOSTS: join(fakeHome, 'AWS', 'footbag_known_hosts'),
      ...extraEnv,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/**
 * A stand-in for `ssh -G`, which is how the script learns what an alias resolves
 * to. Real output cannot be arranged from a test: it depends on the developer's
 * own ~/.ssh/config, which is exactly the machine-specific input a test must not
 * take its verdict from.
 *
 * The lines are the ones OpenSSH actually prints, lowercase keyword then value,
 * captured from `ssh -G` on a configured host.
 */
function stubSshOnPath(lines: string[]): NodeJS.ProcessEnv {
  const binDir = join(fakeHome, 'stubbin');
  mkdirSync(binDir, { recursive: true });
  const sshStub = join(binDir, 'ssh');
  writeFileSync(
    sshStub,
    `#!/usr/bin/env bash\nprintf '%s\\n' ${lines.map((l) => JSON.stringify(l)).join(' ')}\nexit 0\n`,
    'utf-8',
  );
  chmodSync(sshStub, 0o755);
  return { PATH: `${binDir}:${process.env.PATH ?? ''}` };
}

/**
 * What the stubbed AWS CLI answers. `profiles` is what `configure list-profiles`
 * lists; `identities` maps a `--profile` value to the ARN it resolves to, and a
 * profile absent from it refuses, which is how a configured-but-dead credential
 * is expressed.
 */
type AwsStubSpec = { profiles: string[]; identities?: Record<string, string> };

const OPERATOR_ARN = 'arn:aws:iam::000000000000:user/footbag-operator';
const STAGING_ROLE_ARN = 'arn:aws:sts::000000000000:assumed-role/footbag-staging-app-runtime/s';
const PRODUCTION_ROLE_ARN = 'arn:aws:sts::000000000000:assumed-role/footbag-production-app-runtime/s';
// The shared job role, with a session named for the person holding it: the
// trailing element is the whole of the attribution on a role several people
// use, so a fixture that dropped it would leave that check unexercised.
const DEV_TESTER_ROLE_ARN = 'arn:aws:sts::000000000000:assumed-role/FootbagDevTester/test_dev_tester';

/**
 * An `aws` stub, on PATH and on both library seams at once.
 *
 * All three are needed together and the reason is easy to miss: the script probes
 * for the CLI with `command -v aws`, while the library asks the profile question
 * through AWS_PROFILE_BIN and the identity question through AWS_IDENTITY_BIN. A
 * case that set only the seams would pass the probe using the developer's real
 * CLI; a case that set only PATH would resolve identities through it.
 *
 * The answers are in the shape the callers parse for -- one profile name per
 * line, and the bare ARN that `--query Arn --output text` returns -- so the
 * fixture cannot mislead a parser about a format AWS is free to change.
 */
function stubAwsOnPath(spec: AwsStubSpec): NodeJS.ProcessEnv {
  const binDir = join(fakeHome, 'stubbin');
  mkdirSync(binDir, { recursive: true });
  const stub = join(binDir, 'aws');
  const arms = Object.entries(spec.identities ?? {}).map(
    ([profile, arn]) => `    ${profile}) printf '%s\\n' ${JSON.stringify(arn)}; exit 0 ;;`,
  );
  writeFileSync(
    stub,
    [
      '#!/usr/bin/env bash',
      'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then',
      ...spec.profiles.map((p) => `  printf '%s\\n' ${JSON.stringify(p)}`),
      '  exit 0',
      'fi',
      'if [[ "$1" == "sts" && "$2" == "get-caller-identity" ]]; then',
      // No --profile means the CLI reads AWS_PROFILE, as the real one does.
      '  want="${AWS_PROFILE:-}"; prev=""',
      '  for a in "$@"; do [[ "$prev" == "--profile" ]] && want="$a"; prev="$a"; done',
      '  case "$want" in',
      ...arms,
      '  esac',
      // The wording AWS itself uses for a key that has been deactivated,
      // deleted or rotated away, which is the state this stub stands in for.
      '  printf \'%s\\n\' "An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation: The security token included in the request is invalid." >&2',
      '  exit 255',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(stub, 0o755);
  return {
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    AWS_PROFILE_BIN: stub,
    AWS_IDENTITY_BIN: stub,
  };
}

/** Every profile present and every one of them resolving. */
const HEALTHY_AWS: AwsStubSpec = {
  profiles: ['footbag-operator', 'footbag-staging-runtime', 'footbag-production-runtime'],
  identities: {
    'footbag-operator': OPERATOR_ARN,
    'footbag-staging-runtime': STAGING_ROLE_ARN,
    'footbag-production-runtime': PRODUCTION_ROLE_ARN,
  },
};

const PINNED_ALIAS_LINES = [
  'user footbag',
  'hostname 203.0.113.10',
  'port 2222',
  'identitiesonly yes',
  'stricthostkeychecking yes',
];

/**
 * The same alias connecting as a named person instead of the shared account.
 * That one line is the whole of the host-account switch, and it is also what decides
 * which of the four credential files this workstation needs, so it has to be an
 * input the test supplies rather than whatever the developer's own config says.
 */
const NAMED_ALIAS_LINES = PINNED_ALIAS_LINES.map((l) =>
  l === 'user footbag' ? 'user ada_lovelace' : l,
);

/** Everything the run prints, since steps report to both streams. */
function output(r: { stdout: string; stderr: string }): string {
  return `${r.stdout}\n${r.stderr}`;
}

beforeEach(() => {
  fakeHome = mkdtempSync(join(tmpdir(), 'footbag-test-workstation-'));
});

afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

describe('setup-operator-workstation.sh — argument guards', () => {
  it('requires a target rather than defaulting to one', () => {
    const r = run([]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--target is required \('staging' or 'production'\)/);
    expect(r.stderr).toMatch(/deliberately no default/);
  });

  it('refuses a target that is neither environment', () => {
    const r = run(['--target', 'prod']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/must be 'staging' or 'production'/);
  });

  it('refuses an unknown argument rather than ignoring it', () => {
    const r = run(['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown argument '--nope'");
  });

  it('documents every flag it accepts, --private-repo included', () => {
    // It was parsed and it worked, and the help text did not mention it, so the
    // one command a newcomer is sent to run carried a flag its own --help
    // denied having. A flag that works but is undocumented is indistinguishable
    // from a typo to the person reading the usage block to check.
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--private-repo');
    expect(r.stdout).toContain('--target');
    expect(r.stdout).toContain('--check');
  });
});

describe('setup-operator-workstation.sh — it reports rather than aborting', () => {
  it('reaches a verdict on a cold machine, rather than stopping at the first gap', () => {
    // The whole contract. A machine with nothing set up must still get every
    // section and a closing count, because a partial list with no verdict is
    // indistinguishable from a crash and tells the operator nothing about what
    // else is waiting for them.
    const r = run(['--target', 'staging', '--check'], stubSshOnPath(PINNED_ALIAS_LINES));
    expect(r.status).toBe(1);
    const all = output(r);
    expect(all).toMatch(/Tools the deploy needs/);
    expect(all).toMatch(/AWS profiles/);
    expect(all).toMatch(/SSH alias footbag-staging/);
    expect(all).toMatch(/Operator credential file/);
    expect(all).toMatch(/Pinned host-key file/);
    expect(all).toMatch(/thing\(s\) still to do/);
  });

  it('checks the shared tree’s secrets file beside the two environments, and says it may stay empty', () => {
    // No clone carries these files. The shared tree's one is complete when empty
    // until the account alternate contacts are enabled, so its advice differs.
    const companion = join(fakeHome, 'ops');
    mkdirSync(join(companion, 'terraform'), { recursive: true });
    const r = run(
      ['--target', 'staging', '--check', '--private-repo', companion],
      stubSshOnPath(PINNED_ALIAS_LINES),
    );
    const all = output(r);
    expect(all).toContain(`${companion}/terraform/staging.secrets.auto.tfvars is missing`);
    expect(all).toContain(`${companion}/terraform/production.secrets.auto.tfvars is missing`);
    expect(all).toContain(
      `${companion}/terraform/shared.secrets.auto.tfvars is missing; create it empty, mode 600`,
    );
    expect(existsSync(join(companion, 'terraform', 'shared.secrets.auto.tfvars'))).toBe(false);
  });

  it('reports an empty credential file instead of dying on it', () => {
    // The regression this file exists for. `grep -c` on an empty file prints 0
    // and exits 1, so the obvious fallback yielded two lines and the arithmetic
    // reading it was a syntax error, which under `set -e` ends the run.
    mkdirSync(join(fakeHome, 'AWS'), { recursive: true });
    const cred = join(fakeHome, 'AWS', 'AWS_OPERATOR.txt');
    writeFileSync(cred, '', 'utf-8');
    chmodSync(cred, 0o600);

    const r = run(['--target', 'staging', '--check'], stubSshOnPath(PINNED_ALIAS_LINES));
    const all = output(r);
    expect(all).toMatch(/holds 0 non-empty lines/);
    expect(all).not.toMatch(/syntax error/);
    // Still reaches the end, which is what proves it reported rather than died.
    expect(all).toMatch(/thing\(s\) still to do/);
  });

  it('reports a credential file with the wrong mode, and says to rotate as well as fix it', () => {
    // A file that was readable must be assumed to have been read, so the mode is
    // not the whole remedy.
    mkdirSync(join(fakeHome, 'AWS'), { recursive: true });
    const cred = join(fakeHome, 'AWS', 'AWS_OPERATOR.txt');
    writeFileSync(cred, 'a-password\n', 'utf-8');
    chmodSync(cred, 0o644);

    const r = run(['--target', 'staging', '--check'], stubSshOnPath(PINNED_ALIAS_LINES));
    const all = output(r);
    expect(all).toMatch(/has mode 644/);
    expect(all).toMatch(/rotate the password/);
    expect(all).toMatch(/thing\(s\) still to do/);
  });

  it('reports a multi-line credential file, which fails on the host as a wrong password', () => {
    mkdirSync(join(fakeHome, 'AWS'), { recursive: true });
    const cred = join(fakeHome, 'AWS', 'AWS_OPERATOR.txt');
    writeFileSync(cred, 'a-password\nsomething-else\n', 'utf-8');
    chmodSync(cred, 0o600);

    const r = run(['--target', 'staging', '--check'], stubSshOnPath(PINNED_ALIAS_LINES));
    expect(output(r)).toMatch(/holds 2 non-empty lines/);
  });

  it('accepts a well-formed credential file', () => {
    mkdirSync(join(fakeHome, 'AWS'), { recursive: true });
    const cred = join(fakeHome, 'AWS', 'AWS_OPERATOR.txt');
    writeFileSync(cred, 'a-password\n', 'utf-8');
    chmodSync(cred, 0o600);

    const r = run(['--target', 'staging', '--check'], stubSshOnPath(PINNED_ALIAS_LINES));
    expect(output(r)).toMatch(/AWS_OPERATOR\.txt present, one line, mode 600/);
  });

  it('proves sudo with a credential file whose only line has no trailing newline', () => {
    // Defect caught: a file saved without a final newline counted as present
    // by the file check and then read as empty by the sudo proof, so the
    // operator is sent to fix a file that is correct and sudo is never proved.
    const pw = 'a-password';
    const binDir = join(fakeHome, 'hostbin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'ssh'), [
      '#!/usr/bin/env bash',
      `if [[ "\${1:-}" == "-G" ]]; then printf '%s\\n' ${PINNED_ALIAS_LINES.map((l) => JSON.stringify(l)).join(' ')}; exit 0; fi`,
      'cmd="${!#}"',
      'IFS= read -r pass',
      'cat >/dev/null',
      `[[ "$pass" == ${JSON.stringify(pw)} ]] || exit 1`,
      'case "$cmd" in',
      '  *footbag-host-identity*) printf -- "---FOOTBAG-HOST-ENV---\\nstaging\\n---FOOTBAG-END---\\n" ;;',
      'esac',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    mkdirSync(join(fakeHome, 'AWS'), { recursive: true, mode: 0o700 });
    writeFileSync(join(fakeHome, 'AWS', 'footbag_known_hosts'), '[203.0.113.10]:2222 ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const cred = join(fakeHome, 'AWS', 'AWS_OPERATOR.txt');
    writeFileSync(cred, pw, 'utf-8');
    chmodSync(cred, 0o600);

    const all = output(run(['--target', 'staging', '--check'], { PATH: `${binDir}:${process.env.PATH ?? ''}` }));
    expect(all).not.toMatch(/cannot prove sudo: AWS_OPERATOR\.txt is empty/);
    expect(all).toMatch(/\[ok\][^\n]*sudo accepted the password/);
  });

  it('asks for no production credential file, and reports none as missing', () => {
    // Defect caught: a production run sending the operator to file the
    // production password, which is typed at the terminal and never filed, or
    // reporting staging's file as though it were production's.
    const r = run(['--target', 'production', '--check'], stubSshOnPath(PINNED_ALIAS_LINES));
    const all = output(r);
    expect(all).toMatch(/\[ok\][^\n]*no production credential file: the production sudo password is typed/);
    expect(all).not.toMatch(/\.txt is missing/);
    expect(all).not.toMatch(/cannot tell which credential file/);
  });

  it('names the personal file when the alias connects as a named account', () => {
    // The alias's `User` line is the whole of the host-account switch, and the
    // credential follows it. A report that named the shared file here would send
    // an operator to write their own password into the shared account's file,
    // which is the one-file-two-meanings shape the four files exist to prevent.
    const r = run(['--target', 'staging', '--check'], stubSshOnPath(NAMED_ALIAS_LINES));
    const all = output(r);
    expect(all).toMatch(/DEV_TESTER_HOST\.txt is missing/);
    expect(all).not.toMatch(/AWS_OPERATOR\.txt is missing/);
  });

  it('flags an alias whose default is a named account, since the default is the shared one', () => {
    // Every run that is not deliberately put elsewhere connects as the shared
    // account; an alias moved to a named account has changed that default.
    const r = run(['--target', 'staging', '--check'], stubSshOnPath(NAMED_ALIAS_LINES));
    const all = output(r);
    expect(all).toMatch(/connects as 'ada_lovelace' by default; the default is the shared 'footbag' account/);
    expect(all).toMatch(/as-dev-tester\.sh --account <name>/);
  });

  it('reports the named account as correct for a run wrapped under the job role', () => {
    // Run through the wrapper, the Match block resolves the alias as the named
    // account, and that is the path this run is then proving.
    const r = run(['--target', 'staging', '--check'], {
      ...stubSshOnPath(NAMED_ALIAS_LINES),
      AWS_PROFILE: 'FootbagDevTester',
    });
    const all = output(r);
    expect(all).toMatch(/connects as the named account 'ada_lovelace' for this wrapped run/);
  });

  it('says which file it needs rather than guessing when the account cannot be read', () => {
    // An ssh that answers nothing is a configuration it could not parse. No
    // account means no rule, and naming a file anyway is how one account's
    // password ends up filed under another's.
    const r = run(['--target', 'staging', '--check'], stubSshOnPath([]));
    const all = output(r);
    expect(all).toMatch(/cannot tell which credential file/);
    expect(all).not.toMatch(/AWS_OPERATOR\.txt is missing/);
  });
});

// The alias's own host-key settings are deliberately not checked, and there is no
// test for them, because there is nothing to check: the pin is carried by the
// scripts, which pass it on their own command line where it outranks any
// configuration file. An operator's alias does not need to carry it, because no
// operator types a command against these hosts. Every connection on this path is
// made by a script, including the login and sudo proof below.
//
// An earlier version of this file asserted that the alias carried the pin, which
// pushed the fix into the operator's own ~/.ssh/config. That was the wrong end of
// the problem: a runbook handing somebody a raw ssh is the defect, and the answer
// is to remove the raw ssh.
describe('the alias itself must be pinned, not only the deploy scripts', () => {
  it('inspects no host-key setting on the alias, and puts none into ssh config', () => {
    // The absence is the contract. Nothing here reads UserKnownHostsFile or
    // StrictHostKeyChecking off the alias, and the one thing ever written to
    // ~/.ssh/config is a missing alias stanza, which carries neither, because
    // the pin travels with the scripts rather than with the operator's
    // configuration.
    const src = readFileSync(SCRIPT, 'utf-8');
    expect(src).not.toMatch(/userknownhostsfile/i);
    expect(src).not.toMatch(/stricthostkeychecking/i);
    const stanzaLib = readFileSync(join(process.cwd(), 'scripts/lib/ssh-alias.sh'), 'utf-8');
    expect(stanzaLib).not.toMatch(/userknownhostsfile|stricthostkeychecking/i);
  });

  it('writes the ssh config only for a missing stanza, through the library, after a typed APPLY', () => {
    const src = readFileSync(SCRIPT, 'utf-8');
    const writes = src.split('\n').filter((l) => /cat "\$STANZA_TMP" > "\$SSH_CONFIG_FILE"/.test(l));
    expect(writes).toHaveLength(1);
    const block = src.slice(src.indexOf('ssh_alias_add_stanza "$SSH_CONFIG_FILE"'), src.indexOf('cat "$STANZA_TMP" > "$SSH_CONFIG_FILE"'));
    expect(block).toMatch(/confirm_from_tty "  Type 'APPLY' to add it: " "APPLY"/);
    expect(block).toMatch(/diff -u/);
  });

  it('names the run\'s own target on every deploy command its ready verdict hands on', () => {
    // Defect caught: a workstation made ready for production hands on deploy
    // commands with no --target, and the deploy, which defaults to staging,
    // goes to the environment the operator did not set up for.
    const src = readFileSync(SCRIPT, 'utf-8');
    const verdict = src.slice(src.indexOf('This workstation is ready to deploy to'));
    const deploys = verdict.split('\n').filter((l) => /bash deploy_to_aws\.sh/.test(l));
    expect(deploys.length).toBeGreaterThan(0);
    for (const l of deploys) expect(l, l).toMatch(/--target \$\{TARGET\}/);
  });

  it('writes no stanza under --check, and says what running without it does', () => {
    const r = run(['--target', 'staging', '--check'], stubSshOnPath(['hostname footbag-staging', 'user nobody', 'port 22']));
    expect(r.stderr).toMatch(/footbag-staging does not resolve — run this without --check and it writes the stanza/);
    expect(existsSync(join(fakeHome, '.ssh', 'config'))).toBe(false);
  });

  it('reports a Terraform that is present but not the pinned version', () => {
    const binDir = join(fakeHome, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'terraform'), '#!/usr/bin/env bash\necho "Terraform v1.16.2"\n');
    chmodSync(join(binDir, 'terraform'), 0o755);
    const r = run(['--target', 'staging', '--check'], { PATH: `${binDir}:${process.env.PATH ?? ''}` });
    expect(output(r)).toContain('terraform 1.16.2 is installed; the push gate runs 1.14.7');
    expect(output(r)).toContain('Run: bash scripts/setup-dev-workstation.sh');
  });

  it('checks for age, which seals and opens a dev-and-tester delivery', () => {
    const binDir = join(fakeHome, 'agebin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'age'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(binDir, 'age'), 0o755);
    const r = run(['--target', 'staging', '--check'], { PATH: `${binDir}:${process.env.PATH ?? ''}` });
    expect(r.stdout).toMatch(/\[ok\]\s+age\b/);
  });

  it('proves the login and the sudo password over a pinned connection instead', () => {
    // The files being present is not the same as the credentials working: a
    // wrong password in a well-formed file passes every other check here and
    // is discovered mid-deploy, after it has been piped to the host.
    const src = readFileSync(SCRIPT, 'utf-8');
    expect(src).toMatch(/require_pinned_known_hosts/);
    expect(src).toMatch(/FOOTBAG_SSH_PIN_OPTS/);
    expect(src).toMatch(/sudo -k -S -p "" true/);
  });

  it('proves it on a connection of its own, not one opened earlier', () => {
    // OpenSSH shares connections when the operator's configuration asks it to,
    // and a shared one carries an authentication that already happened. This
    // step asks whether the key and the password work NOW, so riding a socket
    // opened before a key was withdrawn or a password rotated reports success
    // for the one case it exists to catch. ControlMaster=no is not enough: it
    // declines to become a master and still joins an existing socket.
    const src = readFileSync(SCRIPT, 'utf-8');
    expect(src).toMatch(/-o "ControlPath=none"/);
    // Scoped to the proof rather than bolted onto the shared pin options, so
    // every other connection in the tree keeps the operator's own sharing.
    const pinLib = readFileSync(join(process.cwd(), 'scripts/lib/ssh-known-hosts.sh'), 'utf-8');
    expect(pinLib).not.toMatch(/ControlPath/);
  });

  it('reports rather than aborts when the credential or the pin is missing', () => {
    // A cold machine must still reach a verdict: this step needs two files that
    // earlier steps are still asking for, so it cannot be a hard failure.
    const env = stubSshOnPath(PINNED_ALIAS_LINES);
    const r = run(['--target', 'staging', '--check'], env);
    const all = output(r);
    expect(all).toMatch(/Login and sudo on footbag-staging/);
    expect(all).toMatch(/cannot prove login and sudo yet/);
    expect(all).toMatch(/thing\(s\) still to do/);
  });
});

// A configured profile is not an authenticating one. The key behind it can be
// deactivated, deleted or rotated away and nothing in a list of profile names
// changes. Defect caught: this step reports three `[ok]` lines for a credential
// that cannot reach AWS at all, and the failure then surfaces further down in
// another step's vocabulary.
describe('a run acting as the shared job role', () => {
  // The job role is denied the Lightsail call that yields host keys, because the
  // same call mints a root-shell certificate, so its pin arrives sealed in a
  // delivery. A run as that role must neither ask for what it cannot have nor
  // report as missing the operator-only files it never needs.
  function asJobRole(): NodeJS.ProcessEnv {
    return {
      ...stubAwsOnPath({
        profiles: ['FootbagDevTester'],
        identities: { FootbagDevTester: DEV_TESTER_ROLE_ARN },
      }),
      AWS_PROFILE: 'FootbagDevTester',
    };
  }

  it('notes the operator-only secrets files instead of listing them as work to do', () => {
    const companion = join(fakeHome, 'ops');
    mkdirSync(join(companion, 'terraform'), { recursive: true });
    const r = run(['--target', 'staging', '--check', '--private-repo', companion], asJobRole());
    const all = output(r);
    expect(all).toContain('staging.secrets.auto.tfvars is not here, and a run as the FootbagDevTester role does not need it');
    expect(all).not.toContain('staging.secrets.auto.tfvars is missing');
  });

  it('checks the delivered pin rather than rebuilding it from the API it is denied', () => {
    const r = run(['--target', 'staging', '--check'], asJobRole());
    const all = output(r);
    expect(all).not.toContain('the pin for staging is missing, stale, or could not be built');
  });

  it('keeps the operator path for a run that is not the job role', () => {
    const companion = join(fakeHome, 'ops');
    mkdirSync(join(companion, 'terraform'), { recursive: true });
    const r = run(['--target', 'staging', '--check', '--private-repo', companion], stubAwsOnPath(HEALTHY_AWS));
    expect(output(r)).toContain('staging.secrets.auto.tfvars is missing');
  });

  /** No private checkout at all, and a wiring check that says the links are absent. */
  function noCheckout(): NodeJS.ProcessEnv {
    const wiring = join(fakeHome, 'wiring-absent.sh');
    writeFileSync(wiring, '#!/usr/bin/env bash\nexit 1\n', 'utf-8');
    chmodSync(wiring, 0o755);
    return {
      SETUP_OPERATOR_PRIVATE_LINK: join(fakeHome, 'no-such-checkout'),
      SETUP_OPERATOR_WIRING_CMD: wiring,
    };
  }

  it('notes a missing private checkout instead of counting it, since a dev-and-tester needs none', () => {
    // A dev-and-tester deploys and tests staging without the checkout. Counted
    // as work to do, every wrapped run on their machine would end "not ready".
    const r = run(['--target', 'staging', '--check'], { ...asJobRole(), ...noCheckout() });
    const all = output(r);
    expect(all).toMatch(/\[note\]\s+no private operations checkout here, and a run as the FootbagDevTester role does not need one/);
    expect(all).toMatch(/\[note\]\s+the private checkout links are not wired/);
    expect(all).not.toMatch(/\[TODO\]\s+cannot find the companion checkout/);
    expect(all).not.toMatch(/\[TODO\]\s+links are not wired/);
  });

  it('still counts a missing checkout for the directly authenticated identity, and exits 1', () => {
    // An administrator applies Terraform, which reads the values the checkout
    // holds, so for them its absence is real work.
    const r = run(['--target', 'staging', '--check'], { ...stubAwsOnPath(HEALTHY_AWS), ...noCheckout() });
    const all = output(r);
    expect(r.status).toBe(1);
    expect(all).toMatch(/\[TODO\]\s+cannot find the companion checkout/);
    expect(all).toMatch(/\[TODO\]\s+links are not wired/);
  });

  it('a real wrapped run changes no administrator file, stanza, link or credential', () => {
    // The maintainer's machine holds the shared account's password files, the
    // administrator AWS sections and the alias stanza beside a dev-and-tester's
    // setup. A wrapped run of the full setup must create or replace none of
    // them, whatever is missing.
    mkdirSync(join(fakeHome, '.aws'), { recursive: true });
    mkdirSync(join(fakeHome, 'AWS'), { recursive: true, mode: 0o700 });
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true, mode: 0o700 });
    const seeded: Record<string, string> = {
      '.aws/credentials': '[footbag-operator] # administrator key\naws_access_key_id = AKIAOPERATOR\naws_secret_access_key = opsecret\n',
      '.aws/config':
        '[profile footbag-operator]\nregion = us-east-1\n[profile footbag-staging-runtime]\nrole_arn = arn:aws:iam::000000000000:role/footbag-staging-app-runtime\nsource_profile = footbag-operator\n[profile footbag-production-runtime]\nrole_arn = arn:aws:iam::000000000000:role/footbag-production-app-runtime\nsource_profile = footbag-operator\n',
      'AWS/AWS_OPERATOR.txt': 'shared-staging-password\n',
      '.ssh/config': 'Host footbag-staging\n  HostName 203.0.113.10\n  User footbag\n  Port 2222\n',
    };
    for (const [rel, body] of Object.entries(seeded)) {
      writeFileSync(join(fakeHome, rel), body, { mode: 0o600 });
    }
    // Terraform and docker answer without touching anything; the host address
    // read gets an address so the stanza and pin steps are reached.
    const binDir = join(fakeHome, 'stubbin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, 'terraform'),
      '#!/usr/bin/env bash\nfor a in "$@"; do [[ "$a" == "output" ]] && { printf "203.0.113.10"; exit 0; }; done\nexit 0\n',
      { mode: 0o755 },
    );
    writeFileSync(join(binDir, 'docker'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
    // The alias does not resolve, so the stanza step is reached with a stanza
    // missing: the case where an unguarded run would write one.
    const env = { ...asJobRole(), ...noCheckout(), ...stubSshOnPath(['user footbag', 'hostname footbag-staging', 'port 22']) };
    const r = run(['--target', 'staging'], env);
    const all = output(r);
    for (const [rel, body] of Object.entries(seeded)) {
      expect(readFileSync(join(fakeHome, rel), 'utf-8'), `${rel} changed`).toBe(body);
    }
    expect(existsSync(join(fakeHome, 'AWS', 'DEV_TESTER_HOST.txt')), 'no credential file was written').toBe(false);
    expect(all).toMatch(/footbag-staging does not resolve; accepting your onboarding writes it/);
    expect(all).not.toMatch(/stanza written/);
  });

  it('classifies by the identity the run settles on, not the CLI default', () => {
    // The shell names no profile. The CLI's bare default reaches the job role,
    // but the run itself settles on the footbag-operator profile, so it is an
    // operator run and the operator's files are work to do.
    const companion = join(fakeHome, 'ops');
    mkdirSync(join(companion, 'terraform'), { recursive: true });
    const env = stubAwsOnPath({
      ...HEALTHY_AWS,
      // The quoted empty pattern is the stub's answer when no profile is named.
      identities: { ...HEALTHY_AWS.identities, '""': DEV_TESTER_ROLE_ARN },
    });
    const r = run(['--target', 'staging', '--check', '--private-repo', companion], env);
    const all = output(r);
    expect(all).toContain('staging.secrets.auto.tfvars is missing');
    expect(all).not.toContain('a run as the FootbagDevTester role does not need it');
  });
});

describe('the AWS identity is proved, not listed', () => {
  it('names the credential when the profile is configured but its key is dead', () => {
    // The whole regression, in the state it actually arrives in: straight after
    // a key rotation, when every profile is still exactly where it was.
    const env = stubAwsOnPath({
      profiles: ['footbag-operator', 'footbag-staging-runtime', 'footbag-production-runtime'],
      identities: {}, // nothing resolves
    });
    const all = output(run(['--target', 'staging', '--check'], env));

    expect(all).toMatch(/did not authenticate against AWS/);
    expect(all).toMatch(/InvalidClientTokenId/);
    expect(all).toMatch(/install-operator-key\.sh/);
    expect(all).not.toMatch(/footbag-operator profile present/);
  });

  it('does not blame the terraform tree for a credential that cannot authenticate', () => {
    // The sentence that cost an afternoon. With the tree initialised and the key
    // dead, the run told the operator to initialise the tree -- two steps after
    // reporting it initialised. The host-address and pin steps both read an
    // identity, so both must point back at the one real fault.
    const env = stubAwsOnPath({
      profiles: ['footbag-operator', 'footbag-staging-runtime', 'footbag-production-runtime'],
      identities: {},
    });
    const all = output(run(['--target', 'staging', '--check'], env));

    expect(all).not.toMatch(/initialise the tree first/);
    expect(all).toMatch(/cannot read the staging host address without a working AWS identity/);
    expect(all).toMatch(/cannot build or check the pin for staging without a working AWS identity/);
  });

  it('reports the identity and the assumed roles when everything resolves', () => {
    const all = output(run(['--target', 'staging', '--check'], stubAwsOnPath(HEALTHY_AWS)));

    expect(all).toMatch(/that identity authenticates against AWS/);
    expect(all).toMatch(/both chained runtime profiles assume their roles/);
    expect(all).toContain(OPERATOR_ARN);
  });

  it('says a runtime profile is absent rather than that it cannot be assumed', () => {
    // Two different faults with two different owners: an install writes an
    // absent profile, and nobody on this machine can grant an assume-role. The
    // report names both writers and rules on neither, because which one applies
    // is a fact about whose key this machine holds.
    const env = stubAwsOnPath({
      profiles: ['footbag-operator', 'footbag-staging-runtime'],
      identities: {
        'footbag-operator': OPERATOR_ARN,
        'footbag-staging-runtime': STAGING_ROLE_ARN,
      },
    });
    const all = output(run(['--target', 'staging', '--check'], env));

    expect(all).toMatch(/footbag-production-runtime is not configured here/);
    expect(all).toMatch(/install-operator-key\.sh/);
    expect(all).not.toMatch(/does not assume its role/);
  });

  it('proves the staging chain on a machine that carries no production chain', () => {
    // A dev-and-tester's workstation has the staging chain and, by design, no
    // production one. That absence must not stop the staging chain from being
    // proved, or the one chain a dev-and-tester uses is never checked at all.
    const env = stubAwsOnPath({
      profiles: ['footbag-operator', 'footbag-staging-runtime'],
      identities: {
        'footbag-operator': OPERATOR_ARN,
        'footbag-staging-runtime': STAGING_ROLE_ARN,
      },
    });
    const all = output(run(['--target', 'staging', '--check'], env));

    expect(all).toMatch(/\[ok\][^\n]*footbag-staging-runtime assumes its role/);
  });

  it('catches a staging chain that does not assume its role when production is absent', () => {
    const env = stubAwsOnPath({
      profiles: ['footbag-operator', 'footbag-staging-runtime'],
      identities: {
        'footbag-operator': OPERATOR_ARN,
        'footbag-staging-runtime': OPERATOR_ARN,
      },
    });
    const all = output(run(['--target', 'staging', '--check'], env));

    expect(all).toMatch(/\[TODO\][^\n]*does not assume its role/);
  });

  it('catches a chained profile that returns its own source identity', () => {
    // The assume-role step never happened, so the role's permissions were never
    // in play. It resolves, so only reading WHAT it resolved to catches it.
    const env = stubAwsOnPath({
      profiles: ['footbag-operator', 'footbag-staging-runtime', 'footbag-production-runtime'],
      identities: {
        'footbag-operator': OPERATOR_ARN,
        'footbag-staging-runtime': STAGING_ROLE_ARN,
        // Resolves to the operator rather than to an assumed role.
        'footbag-production-runtime': OPERATOR_ARN,
      },
    });
    const all = output(run(['--target', 'staging', '--check'], env));

    expect(all).toMatch(/does not assume its role/);
    // The grant is on whichever principal that profile sources from, which is
    // not one shared IAM user for everybody: footbag-operator's chain sources
    // the footbag-operator key and a federated one would source the sign-in.
    // Naming a single principal here would send the reader to the wrong trust
    // policy.
    expect(all).toMatch(/assume-role permission on whichever principal it sources from/);
  });

  // A machine carrying only a dev-and-tester's own key has no identity outside
  // the wrapper, which settles the run on the role-assuming profile by setting
  // it for the command. These cases run the check the way that machine runs
  // it: through the wrapper.
  const AS_WRAPPED = { AWS_PROFILE: 'FootbagDevTester' };

  it('has no identity on such a machine outside the wrapper, and names the switch', () => {
    const env = stubAwsOnPath({
      profiles: ['FootbagDevTester'],
      identities: { 'FootbagDevTester': DEV_TESTER_ROLE_ARN },
    });
    const all = output(run(['--target', 'staging', '--check'], env));
    expect(all).toMatch(/bash scripts\/as-dev-tester\.sh --account/);
    expect(all).toMatch(/\[TODO\][^\n]*AWS identity/);
  });

  it('raises no verdict on a missing runtime chain, which it cannot rule on', () => {
    // Whether an absent chain is a gap follows from whose key the machine is
    // meant to hold, and nothing on the machine says that. There is no
    // production chain for a dev-and-tester by design, because production's
    // runtime role trusts the directly authenticated user and not the job role.
    const env = stubAwsOnPath({
      profiles: ['FootbagDevTester'],
      identities: { 'FootbagDevTester': DEV_TESTER_ROLE_ARN },
    });
    const all = output(run(['--target', 'staging', '--check'], { ...env, ...AS_WRAPPED }));

    expect(all).toMatch(/\[note\][^\n]*footbag-production-runtime is not configured here/);
    expect(all).toMatch(/\[note\][^\n]*footbag-staging-runtime is not configured here/);
    expect(all).not.toMatch(/\[TODO\][^\n]*runtime/);
    expect(all).toMatch(/not one this check can read/);
  });

  it('reports an absent key profile without ruling on whose machine it is', () => {
    // A profile's absence is a fact about a config file. Turning it into a
    // statement about the person at the keyboard is the defect this file's own
    // note helper exists to avoid, and so is handing out the install command
    // that the operations reference forbids offering here.
    const env = stubAwsOnPath({
      profiles: ['FootbagDevTester', 'footbag-staging-runtime'],
      identities: {
        'FootbagDevTester': DEV_TESTER_ROLE_ARN,
        'footbag-staging-runtime': STAGING_ROLE_ARN,
      },
    });
    const all = output(run(['--target', 'staging', '--check'], { ...env, ...AS_WRAPPED }));
    expect(all).toMatch(/\[note\].*no footbag-operator profile here/);
    expect(all).toMatch(/says nothing about whether you should hold that key/);
    expect(all).not.toMatch(/\[TODO\][^\n]*no footbag-operator/);
    expect(all).not.toMatch(/no footbag-operator profile here[^\n]*install-operator-key/);
  });

  it('reads the session name out of the job-role chain, which is the attribution', () => {
    // On a shared role the session name IS who did it. A chain that resolves
    // under somebody else's name works perfectly and records this person's
    // actions as theirs, so resolving is not enough to check.
    const env = stubAwsOnPath({
      profiles: ['FootbagDevTester', 'footbag-staging-runtime', 'footbag-production-runtime'],
      identities: {
        'FootbagDevTester': DEV_TESTER_ROLE_ARN,
        'footbag-staging-runtime': STAGING_ROLE_ARN,
        'footbag-production-runtime': PRODUCTION_ROLE_ARN,
      },
    });
    const all = output(run(['--target', 'staging', '--check'], { ...env, ...AS_WRAPPED }));
    // The profile and the role carry the same name, so the line has to say
    // which of the two each one is. Without that it reads as a tautology.
    expect(all).toMatch(
      /the FootbagDevTester profile assumes the FootbagDevTester role as test_dev_tester/,
    );
  });

  it('keeps the profile name and the role name apart when they are not the same string', () => {
    // The two constants carry the same default, so every other case in this
    // tree would pass just as happily if a consumer read the profile name where
    // the role is meant. Giving them different values is the only thing that
    // tells them apart: the profile here is named something else entirely, and
    // the role reported must still be the role.
    const env = stubAwsOnPath({
      profiles: ['a-differently-named-profile'],
      identities: { 'a-differently-named-profile': DEV_TESTER_ROLE_ARN },
    });
    const all = output(
      run(['--target', 'staging', '--check'], {
        ...env,
        FOOTBAG_DEV_TESTER_PROFILE: 'a-differently-named-profile',
        AWS_PROFILE: 'a-differently-named-profile',
      }),
    );

    expect(all).toMatch(
      /the a-differently-named-profile profile assumes the FootbagDevTester role as test_dev_tester/,
    );
  });

  it('catches a role-assuming profile that resolved to something else entirely', () => {
    const env = stubAwsOnPath({
      profiles: ['FootbagDevTester'],
      identities: { 'FootbagDevTester': OPERATOR_ARN },
    });
    const all = output(run(['--target', 'staging', '--check'], { ...env, ...AS_WRAPPED }));
    expect(all).toMatch(/\[TODO\][^\n]*is not a session of the FootbagDevTester role/);
  });
});

describe('setup-operator-workstation.sh — the read-only report', () => {
  it('creates nothing in --check mode, not even the operator folder', () => {
    run(['--target', 'staging', '--check']);
    expect(existsSync(join(fakeHome, 'AWS', 'AWS_OPERATOR.txt'))).toBe(false);
    expect(existsSync(join(fakeHome, 'AWS', 'footbag_known_hosts'))).toBe(false);
  });
});

/**
 * The directory holding every host sudo password on the machine, and the
 * credential vault beside them. Its mode was applied only where the directory
 * was created, which is skipped whenever the file already exists, so a
 * directory made earlier kept whatever it was given and nothing looked again.
 * It was found wide on a machine that had been operating for months.
 */
describe('setup-operator-workstation.sh — the credential directory', () => {
  const credDir = () => join(fakeHome, 'AWS');

  it('reports a wide mode as outstanding work rather than passing over it', () => {
    mkdirSync(credDir(), { recursive: true });
    chmodSync(credDir(), 0o755);
    const all = output(run(['--target', 'staging', '--check']));
    expect(all).toMatch(/\[TODO\][^\n]*~\/AWS has mode 755/);
  });

  it('says narrowing it does not undo what could already read it', () => {
    // The same reasoning the credential file's own mode check uses: a file that
    // was readable must be assumed to have been read.
    mkdirSync(credDir(), { recursive: true });
    chmodSync(credDir(), 0o755);
    const all = output(run(['--target', 'staging', '--check']));
    expect(all).toMatch(/does not undo what could already read it/);
    expect(all).toMatch(/having been exposed/);
  });

  it('accepts 700 without comment beyond saying so', () => {
    mkdirSync(credDir(), { recursive: true });
    chmodSync(credDir(), 0o700);
    const all = output(run(['--target', 'staging', '--check']));
    expect(all).toMatch(/\[ok\][^\n]*~\/AWS mode 700/);
    expect(all).not.toMatch(/~\/AWS has mode/);
  });

  it('says nothing about a directory that does not exist yet', () => {
    // A workstation being set up for the first time has no folder, and that is
    // not a finding about its permissions.
    const all = output(run(['--target', 'staging', '--check']));
    expect(all).not.toMatch(/~\/AWS has mode/);
  });
});

/**
 * Production's sudo password is typed, never filed. A production run asks for
 * it once at the terminal and proves it on the host, and writes it nowhere.
 *
 * The stand-in ssh answers the configuration query, and plays the host for
 * the sudo proof and the identity question: sudo accepts only the password in
 * the case's `hostpass` file, and the host records the environment in its
 * `hostenv` file.
 */
describe.skipIf(!HAS_PTY_DRIVER)('setup-operator-workstation.sh: production, typed once and never filed', () => {
  const PROD_PW = 'prod-host-sudo-typed';
  const PROMPT = 'Host sudo password for footbag-production (not shown): ';

  function hostEnv(recordedEnv = 'production'): NodeJS.ProcessEnv {
    const binDir = join(fakeHome, 'hostbin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(fakeHome, 'hostpass'), `${PROD_PW}\n`);
    writeFileSync(join(fakeHome, 'hostenv'), `${recordedEnv}\n`);
    writeFileSync(join(binDir, 'ssh'), [
      '#!/usr/bin/env bash',
      `W=${JSON.stringify(fakeHome)}`,
      `if [[ "\${1:-}" == "-G" ]]; then printf '%s\\n' ${PINNED_ALIAS_LINES.map((l) => JSON.stringify(l)).join(' ')}; exit 0; fi`,
      'echo "ssh $*" >> "$W/ssh.log"',
      'cmd="${!#}"',
      'IFS= read -r pass',
      'cat >/dev/null',
      '[[ "$pass" == "$(cat "$W/hostpass")" ]] || exit 1',
      'case "$cmd" in',
      '  *footbag-host-identity*) printf -- "---FOOTBAG-HOST-ENV---\\n%s\\n---FOOTBAG-END---\\n" "$(cat "$W/hostenv")" ;;',
      'esac',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    mkdirSync(join(fakeHome, 'AWS'), { recursive: true, mode: 0o700 });
    writeFileSync(join(fakeHome, 'AWS', 'footbag_known_hosts'), '[203.0.113.10]:2222 ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const inherited: NodeJS.ProcessEnv = { ...process.env };
    for (const name of ['AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) {
      delete inherited[name];
    }
    return {
      ...inherited,
      HOME: fakeHome,
      FOOTBAG_KNOWN_HOSTS: join(fakeHome, 'AWS', 'footbag_known_hosts'),
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    };
  }

  function atTerminal(args: string[], typed: string, e: NodeJS.ProcessEnv) {
    const inner = ['bash', JSON.stringify(SCRIPT), ...args.map((a) => JSON.stringify(a))].join(' ');
    const r = spawnAtTerminal(`${inner}; echo "EXIT=$?"`, { typed, env: e });
    return r.stdout;
  }

  const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

  it('proves the typed password once, on a connection of its own, and files it nowhere', () => {
    // Defects caught: the password asked for twice; the typed password echoed
    // on the screen; the proof riding a shared connection opened earlier; the
    // setup run writing a production credential file from the typed password.
    const e = hostEnv();
    const before = readdirSync(join(fakeHome, 'AWS')).sort();
    const out = atTerminal(['--target', 'production'], `${PROD_PW}\n`, e);
    expect(out).toMatch(/\[ok\][^\n]*sudo accepted the password/);
    expect(out).toMatch(/\[ok\][^\n]*reaches the host that records itself as production/);
    expect(count(out, PROMPT)).toBe(1);
    expect(out).not.toContain(PROD_PW);
    expect(readFileSync(join(fakeHome, 'ssh.log'), 'utf-8')).toMatch(/ControlPath=none/);
    expect(readdirSync(join(fakeHome, 'AWS')).sort(), out).toEqual(before);
  });

  it('reports a typed password the host refuses as work to do', () => {
    // Defect caught: a production workstation reported ready on a password
    // sudo never accepted.
    const out = atTerminal(['--target', 'production'], 'wrong-password\n', hostEnv());
    expect(out).toMatch(/\[TODO\][^\n]*could not connect to footbag-production and run sudo/);
    expect(out).not.toMatch(/\[ok\][^\n]*sudo accepted the password/);
    expect(out).toMatch(/EXIT=1/);
  });

  it('reports work to do when sudo accepts the password on a host that is not production', () => {
    // Defect caught: an alias pointing at the staging host proving the
    // password, so every later production run acts on the wrong host.
    const out = atTerminal(['--target', 'production'], `${PROD_PW}\n`, hostEnv('staging'));
    expect(out).toMatch(/\[TODO\][^\n]*does not record itself as production/);
    expect(out).toMatch(/EXIT=1/);
  });

  it('under --check still asks once and proves sudo', () => {
    // Defect caught: --check reporting a production workstation without
    // proving the password at all.
    const out = atTerminal(['--target', 'production', '--check'], `${PROD_PW}\n`, hostEnv());
    expect(count(out, PROMPT)).toBe(1);
    expect(out).toMatch(/\[ok\][^\n]*sudo accepted the password/);
  });
});
