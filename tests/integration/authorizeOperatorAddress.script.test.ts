/**
 * scripts/authorize-operator-address.sh — the SSH allow-list, owned rather than
 * described.
 *
 * An address reaches a host only when the values file Terraform builds the
 * firewall from and the firewall itself agree. What is pinned here is that the
 * script asks both, edits exactly the one entry, and proves the outcome against
 * the live firewall on every SSH port rather than against the file it wrote.
 * A read it cannot trust is unknown, and unknown is never reported as done: on
 * a departure, a failed read reported as "absent" is an access that looks ended
 * and is not.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  writeFileSync,
  readFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  symlinkSync,
  rmSync,
  mkdirSync,
} from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { createScratchDir } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/authorize-operator-address.sh');

const ACCOUNT = '111122223333';
const OPERATOR_ARN = `arn:aws:iam::${ACCOUNT}:user/footbag-operator`;
const DEV_TESTER_ARN = `arn:aws:sts::${ACCOUNT}:assumed-role/FootbagDevTester/jane_doe`;
const EXISTING = '198.51.100.4/32';
const NEW_ADDRESS = '203.0.113.7/32';

// The fixtures carry the trailing attribution comment the real values files
// carry, because that comment is load-bearing: the file's policy is that every
// entry names whose it is and that an unattributable entry is removed rather
// than kept.
const TFVARS_BEFORE = [
  'aws_account_id = "111122223333"',
  '',
  'operator_cidrs = [',
  `  "${EXISTING}",  # dave_doe; home (2degrees, NZ)`,
  ']',
  '',
  'ses_sender_identity = "noreply@example.org"',
  '',
].join('\n');

// The other shape a real values file arrives in: the whole list on the
// assignment line, which is what the production file uses.
const TFVARS_SINGLE_LINE = [
  'aws_account_id = "111122223333"',
  '',
  `operator_cidrs = ["${EXISTING}"]`,
  '',
  'ses_sender_identity = "noreply@example.org"',
  '',
].join('\n');

const ATTRIBUTION = 'jane_doe; office';

let workDir: string;
let tfvarsTarget: string;
let tfvarsLink: string;
let appliedMarker: string;

beforeEach(() => {
  workDir = createScratchDir('authorize-address');
  tfvarsTarget = join(workDir, 'private-staging.tfvars');
  tfvarsLink = join(workDir, 'terraform.tfvars');
  appliedMarker = join(workDir, 'apply-ran');
  writeFileSync(tfvarsTarget, TFVARS_BEFORE, 'utf-8');
  symlinkSync(tfvarsTarget, tfvarsLink);
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

type LiveRead = 'ok' | 'fails' | 'empty' | 'garbage' | 'no-2222-rule' | 'fails-after-apply';

interface Estate {
  /** Ranges the live firewall admits on both SSH ports before the apply. */
  before?: string[];
  /** The same after an apply; defaults to `before`. */
  after?: string[];
  /** Ranges on port 2222 after the apply, when it differs from port 22. */
  after2222?: string[];
  /** Ranges on port 2222 before the apply, when it differs from port 22. */
  before2222?: string[];
  callerArn?: string;
  live?: LiveRead;
  /**
   * A line on stderr beside every answer, as the CLI prints a deprecation or
   * library notice. An acknowledged fake: what is asserted is that it is never
   * handed to the JSON parser, not its wording.
   */
  warn?: boolean;
  /** Dev-and-tester address parameters present before the run, by account. */
  params?: Record<string, string>;
  /** A parameter read failing for a reason other than the parameter being absent. */
  ssmReadFails?: boolean;
  /** The instance Terraform names; the firewall answers only for it. */
  instance?: string;
  /** Parameter writes and deletes refused once the apply has run: the restore. */
  restoreFails?: boolean;
  /** The listing of every dev-and-tester's address refused. */
  ownersReadFails?: boolean;
  /** What `lightsail get-instances` lists; absent, the call is not answered. */
  listed?: Array<{ name: string; ip: string; state: string }>;
  /** The whole port-state list the firewall answers with, in place of the default rules. */
  portStates?: Array<Record<string, unknown>>;
}

const paramDir = () => join(workDir, 'params');
const paramFile = (account: string) => join(paramDir(), `__footbag-ops__staging__dev-testers__${account}`);
const paramOf = (account: string) => (existsSync(paramFile(account)) ? readFileSync(paramFile(account), 'utf-8') : null);

/**
 * One stub answering the profile list, the caller, and the live port states.
 *
 * The port states come in the shape Lightsail returns them: one rule per port,
 * the operator ranges on 22 and 2222, and the Lightsail access alias on 22 as a
 * named list rather than a range. They are read from the filesystem so a call
 * made after the apply is answered by what the apply did.
 */
function awsStub(estate: Estate = {}): string {
  const {
    before = [EXISTING], after, after2222, before2222, callerArn = OPERATOR_ARN, live = 'ok', warn = false, ssmReadFails = false,
    instance = 'footbag-staging-web', restoreFails = false, ownersReadFails = false,
  } = estate;
  const afterSet = after ?? before;
  const path = join(workDir, 'aws-stub.sh');
  const states = (on22: string[], on2222: string[]) =>
    estate.portStates ? JSON.stringify({ portStates: estate.portStates }) : JSON.stringify({
      portStates: [
        { fromPort: 80, toPort: 80, protocol: 'tcp', state: 'open', cidrs: ['192.0.2.0/24'], cidrListAliases: [] },
        ...(live === 'no-2222-rule'
          ? []
          : [{ fromPort: 2222, toPort: 2222, protocol: 'tcp', state: 'open', cidrs: on2222, cidrListAliases: [] }]),
        { fromPort: 22, toPort: 22, protocol: 'tcp', state: 'open', cidrs: on22, cidrListAliases: ['lightsail-connect'] },
      ],
    });
  const liveAnswer = (on22: string[], on2222: string[], afterApply = false) => {
    switch (live === 'fails-after-apply' ? (afterApply ? 'fails' : 'ok') : live) {
      case 'fails':
        return ['  echo "An error occurred (AccessDeniedException) when calling the GetInstancePortStates operation" >&2', '  exit 254'];
      case 'empty':
        return ['  exit 0'];
      case 'garbage':
        return ["  printf '%s\\n' 'not json'", '  exit 0'];
      default:
        return [`  printf '%s\\n' ${JSON.stringify(states(on22, on2222))}`, '  exit 0'];
    }
  };
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      ...(warn ? ['echo "/usr/lib/python3/dist-packages/urllib3/connectionpool.py: InsecureRequestWarning: fixture warning line" >&2'] : []),
      'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then',
      "  printf '%s\\n' footbag-operator",
      '  exit 0',
      'fi',
      'if [[ "$1" == "sts" && "$2" == "get-caller-identity" ]]; then',
      `  printf '%s\\n' ${JSON.stringify(callerArn)}`,
      '  exit 0',
      'fi',
      ...(estate.listed
        ? [
            'if [[ "$1" == "lightsail" && "$2" == "get-instances" ]]; then',
            `  printf '%s\\n' ${JSON.stringify(JSON.stringify({
              instances: estate.listed.map((i) => ({ name: i.name, publicIpAddress: i.ip, state: { code: 16, name: i.state } })),
            }))}`,
            '  exit 0',
            'fi',
          ]
        : []),
      'if [[ "$1" == "lightsail" && "$2" == "get-instance-port-states" ]]; then',
      // Lightsail answers for the instance named and no other.
      `  [[ "$*" == *"--instance-name ${instance} "* || "$*" == *"--instance-name ${instance}" ]] || { echo "An error occurred (NotFoundException) when calling the GetInstancePortStates operation" >&2; exit 254; }`,
      `  if [[ -e ${JSON.stringify(appliedMarker)} ]]; then`,
      ...liveAnswer(afterSet, after2222 ?? afterSet, true),
      '  fi',
      ...liveAnswer(before, before2222 ?? before),
      'fi',
      // A parameter store on disk, one file per parameter, so a read after a
      // write sees what the write did, as the real service does.
      `PDIR=${JSON.stringify(paramDir())}; mkdir -p "$PDIR"`,
      'name=""; value=""; prev=""',
      'for a in "$@"; do [[ "$prev" == "--name" ]] && name="$a"; [[ "$prev" == "--value" ]] && value="$a"; prev="$a"; done',
      'f="$PDIR/${name//\\//__}"',
      'if [[ "$1" == "ssm" && "$2" == "get-parameter" ]]; then',
      ssmReadFails
        ? '  echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254'
        : '  [[ -e "$f" ]] && { cat "$f"; echo; exit 0; }',
      '  echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254',
      'fi',
      ...(restoreFails
        ? [
            `if [[ "$1" == "ssm" && ( "$2" == "put-parameter" || "$2" == "delete-parameter" ) && -e ${JSON.stringify(appliedMarker)} ]]; then`,
            '  echo "An error occurred (AccessDeniedException) when calling the PutParameter operation: restore refused" >&2; exit 254',
            'fi',
          ]
        : []),
      ...(ownersReadFails
        ? [
            'if [[ "$1" == "ssm" && "$2" == "get-parameters-by-path" ]]; then',
            '  echo "An error occurred (AccessDeniedException) when calling the GetParametersByPath operation: listing refused" >&2; exit 254',
            'fi',
          ]
        : []),
      'if [[ "$1" == "ssm" && "$2" == "put-parameter" ]]; then printf "%s" "$value" > "$f"; exit 0; fi',
      'if [[ "$1" == "ssm" && "$2" == "delete-parameter" ]]; then rm -f "$f"; exit 0; fi',
      'if [[ "$1" == "ssm" && "$2" == "get-parameters-by-path" ]]; then',
      '  out=\'{"Parameters":[\'; sep=""',
      '  for p in "$PDIR"/*; do [[ -e "$p" ]] || continue; n="$(basename "$p")"; n="${n//__//}"; out+="$sep{\\"Name\\":\\"$n\\",\\"Value\\":\\"$(cat "$p")\\"}"; sep=","; done',
      '  printf "%s]}\\n" "$out"; exit 0',
      'fi',
      'exit 64',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * The apply stand-in. With `asks`, it asks for its typed APPLY at the terminal
 * as the real wrapper does on production, and changes nothing when the answer
 * is anything else; the marker it writes is what moves the firewall stand-in to
 * its after-apply state.
 */
function applyStub(exitCode = 0, asks = false): string {
  const path = join(workDir, 'apply-stub.sh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      ...(asks
        ? [
            `printf "Type 'APPLY' to apply the plan shown above: " > /dev/tty`,
            'answer=""; read -r answer < /dev/tty || true',
            '[[ "$answer" == APPLY ]] || { echo "ERROR: Aborted before terraform apply. Nothing was changed." >&2; exit 1; }',
          ]
        : []),
      `printf '%s\\n' "$*" > ${JSON.stringify(appliedMarker)}`,
      `exit ${exitCode}`,
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * Stands in for `terraform fmt -`, which the test runner does not install, and
 * for the read of the instance Terraform names, which a restore renames.
 */
function terraformStub(exitCode = 0, instance = 'footbag-staging-web'): string {
  const path = join(workDir, 'terraform-stub.sh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `case "$*" in *"output -raw lightsail_instance_name"*) printf '%s' '${instance}'; exit 0 ;; esac`,
      'cat >/dev/null',
      `exit ${exitCode}`,
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

interface RunOptions extends Estate {
  args?: string[];
  /**
   * What the checkip read answers: an address, printed as checkip prints it
   * (the bare address and a newline), or null for a read that fails.
   */
  here?: string | null;
  /** The address `ssh -G footbag-<target>` names; absent, the suite's stub ssh answers. */
  aliasAddr?: string;
  applyExit?: number;
  terraformExit?: number;
  tfvars?: string;
  /** Replaces the whole values file. */
  fileBody?: string;
  /** Runs at a pseudo-terminal, typing each answer when it is asked for. */
  atTerminal?: string[];
  /** The apply stand-in asks for its own typed APPLY, as production's does. */
  applyAsks?: boolean;
}

const ADD = ['--target', 'staging', '--address', NEW_ADDRESS, '--for', ATTRIBUTION, '--yes'];
const removeArgs = (address: string) => ['--target', 'staging', '--address', address, '--remove', '--yes'];

function run(options: RunOptions = {}) {
  const { args = ADD, applyExit = 0, terraformExit = 0, tfvars = tfvarsLink, fileBody, here = '203.0.113.7', aliasAddr, atTerminal, applyAsks = false, ...estate } = options;
  // An ssh in front of the suite's own stub, answering the alias's address,
  // only for a case about the alias lookup.
  const sshDir = join(workDir, 'ssh-bin');
  if (aliasAddr) {
    mkdirSync(sshDir, { recursive: true });
    writeFileSync(
      join(sshDir, 'ssh'),
      `#!/usr/bin/env bash\n[[ "$1" == -G ]] || exit 255\nprintf 'hostname %s\\nport 2222\\n' '${aliasAddr}'\n`,
      { mode: 0o755 },
    );
  }
  if (fileBody !== undefined) writeFileSync(tfvarsTarget, fileBody, 'utf-8');
  const fetchStub = join(workDir, 'fetch-stub.sh');
  writeFileSync(
    fetchStub,
    here === null
      ? '#!/usr/bin/env bash\necho "curl: (28) Connection timed out after 10001 milliseconds" >&2\nexit 28\n'
      : `#!/usr/bin/env bash\nprintf '%s\\n' '${here}'\n`,
    'utf-8',
  );
  chmodSync(fetchStub, 0o755);
  for (const [account, value] of Object.entries(estate.params ?? {})) {
    mkdirSync(paramDir(), { recursive: true });
    writeFileSync(paramFile(account), value, 'utf-8');
  }
  const stub = awsStub(estate);
  const env = {
    ...process.env,
    ...NO_AWS_CREDENTIALS,
    AWS_PROFILE_BIN: stub,
    AUTHORIZE_ADDRESS_AWS_BIN: stub,
    AUTHORIZE_ADDRESS_APPLY_CMD: applyStub(applyExit, applyAsks),
    AUTHORIZE_ADDRESS_TERRAFORM_BIN: terraformStub(terraformExit, estate.instance),
    TFVARS_OVERRIDE: tfvars,
    ...(args.includes('--check') ? { AUTHORIZE_ADDRESS_FETCH: fetchStub } : {}),
    ...(aliasAddr ? { PATH: `${sshDir}:${process.env.PATH ?? ''}` } : {}),
    HOME: workDir,
  };
  if (atTerminal) {
    // The terminal carries stdout and stderr as one stream, with CR LF endings.
    const inner = ['bash', SCRIPT, ...args].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    const res = spawnAtTerminal(inner, { env, typed: atTerminal.map((a) => `${a}\n`).join('') });
    const all = `${res.stdout ?? ''}${res.stderr ?? ''}`.replace(/\r/g, '');
    return { status: res.status, stdout: all, stderr: all };
  }
  const res = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: '',
    env,
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

const applyRan = () => existsSync(appliedMarker);
/** The closing report the run ends with, from its own heading on. */
const closingReport = (stderr: string) => {
  const at = stderr.indexOf('==== Closing report');
  return at < 0 ? '' : stderr.slice(at);
};
const values = () => readFileSync(tfvarsTarget, 'utf-8');
const listOf = (entries: string[]) =>
  TFVARS_BEFORE.replace(
    `  "${EXISTING}",  # dave_doe; home (2degrees, NZ)\n`,
    entries.map((e) => `${e}\n`).join(''),
  );

describe('authorize-operator-address refuses what it must not do', () => {
  it('refuses a caller that is neither footbag-operator nor a FootbagDevTester session', () => {
    const r = run({ callerArn: `arn:aws:sts::${ACCOUNT}:assumed-role/SomeOtherRole/x` });
    expect(r.status).toBe(1);
    expect(applyRan()).toBe(false);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it('refuses a FootbagDevTester session on the values file, before reading it', () => {
    // The values file holds the administrators' entries. A dev-and-tester's own
    // address is a parameter onboarding writes; a session of the job role that
    // could edit this file could drop an administrator's address.
    const r = run({ callerArn: DEV_TESTER_ARN, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is a FootbagDevTester session/);
    expect(values()).toBe(TFVARS_BEFORE);
    expect(applyRan()).toBe(false);
  });

  it('refuses --yes on production, where the apply asks at the terminal anyway', () => {
    const r = run({ args: ['--target', 'production', '--address', NEW_ADDRESS, '--for', ATTRIBUTION, '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--yes does not carry a production change/);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it('refuses a missing environment rather than inheriting one', () => {
    const r = run({ args: ['--address', NEW_ADDRESS, '--yes'] });
    expect(r.status).toBe(2);
  });

  it('refuses when the values file carries no list to change', () => {
    writeFileSync(tfvarsTarget, 'aws_account_id = "111122223333"\n', 'utf-8');
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/rather than letting this script invent it/);
    expect(applyRan()).toBe(false);
  });

  it('refuses a values path inside this repository that git does not ignore', () => {
    const tracked = join(process.cwd(), 'terraform/staging/variables.tf');
    const before = readFileSync(tracked, 'utf-8');
    const r = run({ tfvars: tracked });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/git does not ignore it/);
    expect(readFileSync(tracked, 'utf-8')).toBe(before);
  });

  it('refuses to empty the list, which would admit nobody', () => {
    const r = run({ args: removeArgs(EXISTING), before: [EXISTING] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/admits nobody on the SSH ports/);
    expect(applyRan()).toBe(false);
  });

  it('exits 2 on an unknown flag', () => {
    const r = run({ args: ['--target', 'staging', '--address', NEW_ADDRESS, '--force'] });
    expect(r.status).toBe(2);
  });

  it('refuses a flag value that is another flag, rather than swallowing it', () => {
    // `--for --yes` would attribute the address to "--yes" and drop the
    // confirmation the operator meant to give.
    const r = run({ args: ['--target', 'staging', '--address', NEW_ADDRESS, '--for', '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--for needs a value/);
  });

  it('refuses to add an entry nobody can attribute', () => {
    const r = run({ args: ['--target', 'staging', '--address', NEW_ADDRESS, '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--for names whose address this is/);
    expect(applyRan()).toBe(false);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it.each([
    ['a line break that would put the rest on a line of its own', 'x\n  "0.0.0.0/0",'],
    ['a closing bracket, which a list parser takes for the end of the list', 'x [home]'],
    ['a double quote, which would open an entry inside the comment', 'x "home"'],
  ])('refuses an attribution carrying %s', (_why, attribution) => {
    const r = run({ args: ['--target', 'staging', '--address', NEW_ADDRESS, '--for', attribution, '--yes'] });
    expect(r.status).toBe(2);
    expect(values()).toBe(TFVARS_BEFORE);
    expect(applyRan()).toBe(false);
  });

  // An administrator's entry labelled any way but account name first is on the
  // firewall yet invisible to --list-for and the address audits, so an
  // offboarding or an audit would miss it.
  it.each([
    ['a first name alone', 'Jane; home'],
    ['an account name with no semicolon after it', 'jane_doe home'],
    ['an account name with nothing saying where', 'jane_doe;'],
    ['the account named only later in the label', 'home of jane_doe; office'],
  ])('refuses an administrator label with %s', (_why, attribution) => {
    const r = run({ args: ['--target', 'staging', '--address', NEW_ADDRESS, '--for', attribution, '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--for must start with the account name/);
    expect(values()).toBe(TFVARS_BEFORE);
    expect(applyRan()).toBe(false);
  });

  it('adds an administrator entry labelled account name first, which --list-for then finds', () => {
    const add = run({
      args: ['--target', 'staging', '--address', NEW_ADDRESS, '--for', 'jane_doe ; office', '--yes'],
      before: [EXISTING],
      after: [EXISTING, NEW_ADDRESS],
    });
    expect(add.status, add.stderr).toBe(0);
    expect(applyRan()).toBe(true);
    const list = run({ args: ['--target', 'staging', '--list-for', 'jane_doe'], fileBody: values() });
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout.trim().split('\n')).toContain(NEW_ADDRESS);
  });
});

describe('authorize-operator-address accepts only a canonical IPv4 range', () => {
  it.each([
    ['an octet above 255', '999.1.1.1/32'],
    ['a prefix above 32', '1.2.3.4/99'],
    ['every address there is', '0.0.0.0/0'],
    ['a leading zero, which bash arithmetic reads as octal', '010.0.0.1/32'],
    ['bits set past the prefix, which the firewall stores as the range', '203.0.113.7/24'],
    ['something that is not an address', 'not-an-address'],
  ])('refuses %s before reaching AWS', (_why, address) => {
    const r = run({ args: ['--target', 'staging', '--address', address, '--for', ATTRIBUTION, '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/wider than you meant/);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it('takes a bare address as that one host', () => {
    const r = run({
      args: ['--target', 'staging', '--address', '203.0.113.7', '--for', ATTRIBUTION, '--yes'],
      before: [EXISTING],
      after: [EXISTING, NEW_ADDRESS],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).toContain('"203.0.113.7/32"');
  });
});

describe('authorize-operator-address treats an unreadable firewall as unknown, never as an answer', () => {
  it.each([
    ['the read failing', 'fails' as const],
    ['the read answering nothing', 'empty' as const],
    ['the read answering something unparseable', 'garbage' as const],
    ['a port with no rule at all', 'no-2222-rule' as const],
  ])('refuses a removal on %s, rather than reporting the address already absent', (_why, live) => {
    const r = run({ args: removeArgs(EXISTING), fileBody: listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]), live });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/Already absent/);
    expect(r.stderr).toMatch(/could not be read/);
    expect(applyRan()).toBe(false);
  });

  it('reads the firewall through a warning the CLI prints beside a successful answer', () => {
    const r = run({ fileBody: listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]), before: [EXISTING, NEW_ADDRESS], warn: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(applyRan()).toBe(false);
  });

  it('refuses an add on a failed read too', () => {
    const r = run({ live: 'fails' });
    expect(r.status).toBe(1);
    expect(applyRan()).toBe(false);
    expect(values()).toBe(TFVARS_BEFORE);
  });
});

describe('authorize-operator-address asks the file and the firewall, and repairs whichever disagrees', () => {
  it('does nothing when the file carries the address and the firewall admits it', () => {
    const r = run({ fileBody: listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]), before: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(applyRan()).toBe(false);
  });

  it('writes the entry when the firewall admits it but the file does not, so the next apply cannot undo it', () => {
    // A console change is not declared, and any later apply, run by anybody
    // for any reason, removes it.
    const r = run({ before: [EXISTING, NEW_ADDRESS], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/Already authorized/);
    expect(values()).toContain(`"${NEW_ADDRESS}"`);
    expect(applyRan()).toBe(true);
  });

  it('applies without editing when the file carries the address but the firewall does not', () => {
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    const r = run({ fileBody: body, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).toBe(body);
    expect(applyRan()).toBe(true);
    // Never written twice: the entry already there is the one entry.
    expect(values().split(`"${NEW_ADDRESS}"`).length - 1).toBe(1);
  });

  it('adds its own entry even where somebody else\'s wider range already admits it', () => {
    // An address that reaches the host only through another person's range
    // stops reaching it when that person leaves, and names nobody meanwhile.
    const r = run({ before: ['203.0.113.0/24'], after: ['203.0.113.0/24', NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).toContain(`"${NEW_ADDRESS}"`);
  });

  it('does not call a range admitted because one address inside it is', () => {
    const r = run({
      args: ['--target', 'staging', '--address', '203.0.113.0/24', '--for', ATTRIBUTION, '--yes'],
      before: ['203.0.113.0/32'],
      after: ['203.0.113.0/32', '203.0.113.0/24'],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/Already authorized/);
    expect(values()).toContain('"203.0.113.0/24"');
  });

  it('prunes the file on a removal the firewall has already carried out', () => {
    // The dangerous direction: an entry left in the file puts a departed
    // operator back on the firewall at the next apply.
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    const r = run({ args: removeArgs(NEW_ADDRESS), fileBody: body, before: [EXISTING], after: [EXISTING] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).not.toContain(`"${NEW_ADDRESS}"`);
    expect(applyRan()).toBe(true);
  });

  // Defect caught: an address change applying the whole tree, so the typed
  // APPLY for one address also carries every other change pending there.
  it('holds the apply to the firewall and the one address it changes', () => {
    const added = run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(added.status, added.stderr).toBe(0);
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(`--target staging --firewall-only --firewall-add ${NEW_ADDRESS}`);
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    const removed = run({ args: removeArgs(NEW_ADDRESS), fileBody: body, before: [EXISTING, NEW_ADDRESS], after: [EXISTING] });
    expect(removed.status, removed.stderr).toBe(0);
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(`--target staging --firewall-only --firewall-remove ${NEW_ADDRESS}`);
  });

  it('reports already absent only when neither the file nor the firewall carries it', () => {
    const r = run({ args: removeArgs(NEW_ADDRESS), before: [EXISTING] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Already absent/);
    expect(applyRan()).toBe(false);
  });

  it('fails a removal when another range still admits the address, and names whose it is', () => {
    const body = listOf([`  "203.0.113.0/24", # sam_roe; office`, `  "${EXISTING}", # dave_doe; home`]);
    const r = run({ args: removeArgs(NEW_ADDRESS), fileBody: body, before: ['203.0.113.0/24', EXISTING] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/203\.0\.113\.0\/24/);
    expect(r.stderr).toMatch(/sam_roe; office/);
    expect(r.stderr).toMatch(/access has NOT ended/);
  });
});

describe('authorize-operator-address edits exactly one entry', () => {
  it('adds the address, applies, and proves it on every SSH port', () => {
    const r = run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).toContain(`"${NEW_ADDRESS}"`);
    expect(readFileSync(appliedMarker, 'utf-8')).toContain('--target staging');
    expect(r.stdout).toMatch(/is admitted on ports 22 2222/);
  });

  // Defect caught: after a restore from snapshot the stopped old host keeps the
  // original name, so an address proved against that name's firewall is not
  // proved against the host operators actually reach.
  it('proves the address on the instance Terraform names, which a restore renames', () => {
    const restored = 'footbag-staging-web-r202610260000';
    const r = run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS], instance: restored });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`instance:  ${restored}`);
    expect(r.stdout).toMatch(/is admitted on ports 22 2222/);
  });

  it('keeps each existing entry attached to the name it carried', () => {
    run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(values()).toContain(`  "${EXISTING}",  # dave_doe; home (2degrees, NZ)`);
  });

  it('attributes the entry it adds', () => {
    run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(values()).toMatch(new RegExp(`"${NEW_ADDRESS.replace('/', '\\/')}", # ${ATTRIBUTION}`));
  });

  it('opens out the production shape, where the whole list is on the assignment line', () => {
    const r = run({ fileBody: TFVARS_SINGLE_LINE, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).toContain(`"${EXISTING}"`);
    expect(values()).toContain(`"${NEW_ADDRESS}"`);
    expect(values()).toContain('ses_sender_identity = "noreply@example.org"');
  });

  it('keeps every entry when several share the assignment line', () => {
    const OTHER = '192.0.2.50/32';
    const r = run({
      fileBody: TFVARS_SINGLE_LINE.replace(`["${EXISTING}"]`, `["${EXISTING}", "${OTHER}"]`),
      before: [EXISTING],
      after: [EXISTING, NEW_ADDRESS],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).toContain(`"${EXISTING}"`);
    expect(values()).toContain(`"${OTHER}"`);
    expect(values()).toContain(`"${NEW_ADDRESS}"`);
  });

  it('leaves every line outside the list byte for byte as it was', () => {
    run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(values().startsWith('aws_account_id = "111122223333"\n\noperator_cidrs = [\n')).toBe(true);
    expect(values().endsWith(']\n\nses_sender_identity = "noreply@example.org"\n')).toBe(true);
  });

  it('writes through the symlink so the link into the private checkout survives', () => {
    run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(lstatSync(tfvarsLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(tfvarsTarget, 'utf-8')).toContain(`"${NEW_ADDRESS}"`);
  });

  it('removes one entry and proves it is gone from every SSH port', () => {
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    const r = run({ args: removeArgs(EXISTING), fileBody: body, before: [EXISTING, NEW_ADDRESS], after: [NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).not.toContain(`"${EXISTING}"`);
    expect(values()).toContain(`  "${NEW_ADDRESS}", # jane_doe; office`);
    expect(r.stdout).toMatch(/no longer admitted on ports 22 2222/);
  });

  it('removes an entry the file writes without a prefix length', () => {
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "203.0.113.7", # jane_doe; office`]);
    const r = run({ args: removeArgs(NEW_ADDRESS), fileBody: body, before: [EXISTING, NEW_ADDRESS], after: [EXISTING] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).not.toContain('203.0.113.7');
  });

  it('refuses an address the file carries twice rather than guessing which is meant', () => {
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`, `  "${NEW_ADDRESS}", # jane_doe; spare`]);
    const r = run({ args: removeArgs(NEW_ADDRESS), fileBody: body, before: [EXISTING, NEW_ADDRESS] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/appears 2 times/);
    expect(values()).toBe(body);
  });
});

describe('authorize-operator-address refuses a list it cannot read with certainty', () => {
  const refusal = (body: string, args = removeArgs(NEW_ADDRESS)) => {
    const r = run({ args, fileBody: body, before: [EXISTING, NEW_ADDRESS] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cannot be read with certainty|shares line|one line under one comment/);
    expect(values()).toBe(body);
    expect(applyRan()).toBe(false);
    return r;
  };

  it('refuses a bracket inside a comment, which would otherwise end the list early', () => {
    refusal(listOf([`  "${EXISTING}", # dave_doe [home]`, `  "${NEW_ADDRESS}", # jane_doe; office`]));
  });

  it('refuses a // comment, which could hold a retired address that would come back live', () => {
    refusal(listOf([`  "${EXISTING}", # dave_doe; home`, '  // "9.9.9.9/32", retired', `  "${NEW_ADDRESS}", # jane_doe; office`]));
  });

  it('refuses a /* comment for the same reason', () => {
    refusal(listOf([`  "${EXISTING}", # dave_doe; home`, '  /* "8.8.8.8/32" */', `  "${NEW_ADDRESS}", # jane_doe; office`]));
  });

  it('refuses a carriage return', () => {
    refusal(listOf([`  "${EXISTING}", # dave_doe; home\r`, `  "${NEW_ADDRESS}", # jane_doe; office`]));
  });

  it('refuses to take one entry off a line whose comment names several', () => {
    const r = refusal(
      TFVARS_SINGLE_LINE.replace(`["${EXISTING}"]`, `["${EXISTING}", "${NEW_ADDRESS}"] # dave_doe home, jane_doe office`),
    );
    expect(r.stderr).toMatch(/shares line/);
  });

  it('refuses to open out a one-line list whose single comment covers several entries', () => {
    const r = refusal(
      TFVARS_SINGLE_LINE.replace(`["${EXISTING}"]`, `["${EXISTING}", "192.0.2.50/32"] # dave_doe and sam_roe`),
      ADD,
    );
    expect(r.stderr).toMatch(/one line under one comment/);
  });

  it('keeps a comment on a line of its own where it was', () => {
    const body = listOf(['  # retired: 192.0.2.9/32, left 2026', `  "${EXISTING}", # dave_doe; home`]);
    const r = run({ fileBody: body, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(values()).toContain('  # retired: 192.0.2.9/32, left 2026');
  });

  it('refuses when the rewritten file is not valid HCL', () => {
    const r = run({ terraformExit: 1, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not valid HCL/);
    expect(values()).toBe(TFVARS_BEFORE);
    expect(applyRan()).toBe(false);
  });

  it('names an existing entry that carries no attribution, and does not remove it', () => {
    const r = run({ fileBody: TFVARS_SINGLE_LINE, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.stderr).toMatch(/198\.51\.100\.4\/32 on line 3 names nobody/);
    expect(values()).toContain(`"${EXISTING}"`);
    // Defect caught: the note scrolled past above the apply's output and the
    // run ended without it, so the unattributed entry was never dealt with.
    expect(r.status, r.stderr).toBe(0);
    expect(closingReport(r.stderr)).toMatch(/Warnings \(\d+\):[\s\S]*198\.51\.100\.4\/32 on line 3 names nobody/);
  });
});

describe('authorize-operator-address proves the outcome rather than the apply', () => {
  it('fails when the apply succeeded but the firewall does not carry the change', () => {
    const r = run({ before: [EXISTING], after: [EXISTING] });
    expect(r.status).toBe(1);
    expect(applyRan()).toBe(true);
    expect(r.stderr).toMatch(/does not admit/);
    expect(r.stderr).toMatch(/still cannot reach the host/);
  });

  it('fails when port 2222, which the deploy uses, does not carry the change', () => {
    const r = run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS], after2222: [EXISTING] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not admit .* on every SSH port/);
  });

  it('fails a removal the firewall did not actually carry out', () => {
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    const r = run({ args: removeArgs(EXISTING), fileBody: body, before: [EXISTING, NEW_ADDRESS], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/access has NOT ended/);
  });

  it('fails a removal that took on port 22 but not on 2222', () => {
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    const r = run({ args: removeArgs(EXISTING), fileBody: body, before: [EXISTING, NEW_ADDRESS], after: [NEW_ADDRESS], after2222: [EXISTING, NEW_ADDRESS] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/access has NOT ended/);
  });

  it('fails the proof when the read after the apply fails, rather than calling it removed', () => {
    // The first read answers and every read once the apply has run fails,
    // which is what a throttled call or an expiring session does. A proof that
    // read the failure as "not admitted" would report a departure complete.
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    const r = run({
      args: removeArgs(EXISTING),
      fileBody: body,
      before: [EXISTING, NEW_ADDRESS],
      after: [NEW_ADDRESS],
      live: 'fails-after-apply',
    });
    expect(r.status).toBe(1);
    expect(applyRan()).toBe(true);
    expect(r.stdout).not.toMatch(/no longer admitted/);
    expect(r.stderr).toMatch(/could not be read/);
  });

  it('reports a failed apply as unfinished rather than unproven', () => {
    const r = run({ applyExit: 3, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/did not complete/);
  });
});

describe('authorize-operator-address lists an account\'s entries for offboarding', () => {
  const listFor = (account: string) => ['--target', 'staging', '--list-for', account];

  it('prints each address attributed to that account first, and nothing else', () => {
    // The attribution an add writes is '<account>; <where>', and that is the
    // form a departure finds. A first name alone, a longer account sharing the
    // prefix, and an entry naming the account only later in its comment are
    // somebody else's, or nobody's, and are never offered for removal.
    const r = run({
      args: listFor('jane_doe'),
      fileBody: listOf([
        `  "${EXISTING}",  # dave_doe; home`,
        '  "203.0.113.7/32",  # jane_doe; home',
        '  "203.0.113.8/32",  # jane_doe ; office',
        '  "203.0.113.9/32",  # jane_doe_smith; home',
        '  "203.0.113.10/32",  # Jane; home',
        '  "203.0.113.11/32",  # dave_doe; shares a flat with jane_doe',
      ]),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(['203.0.113.7/32', '203.0.113.8/32']);
  });

  it('prints nothing, and succeeds, when the account holds no entry', () => {
    const r = run({ args: listFor('jane_doe') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('reads only: no identity asked, no apply, no change to the file', () => {
    const r = run({ args: listFor('dave_doe'), callerArn: `arn:aws:sts::${ACCOUNT}:assumed-role/SomeOtherRole/x` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(EXISTING);
    expect(applyRan()).toBe(false);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it('refuses a list it cannot read with certainty rather than printing nothing', () => {
    // An empty answer from an unreadable list would read as "nothing to
    // remove" on a departure.
    const r = run({ args: listFor('dave_doe'), fileBody: 'operator_cidrs = [\n  "198.51.100.4/32", // dave_doe\n]\n' });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
  });

  it('refuses a name that is not an account, and a listing mixed with a change', () => {
    expect(run({ args: listFor('Jane') }).status).toBe(2);
    expect(run({ args: [...listFor('jane_doe'), '--remove'] }).status).toBe(2);
  });
});

describe('authorize-operator-address says when a seam is in use', () => {
  it('names each replaced input on stderr, because a stubbed run proves nothing', () => {
    const r = run({ before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.stderr).toMatch(/AWS binary is stubbed/);
    expect(r.stderr).toMatch(/the apply is replaced/);
    expect(r.stderr).toMatch(/terraform syntax check is replaced/);
    expect(r.stderr).toMatch(/the values file is replaced/);
  });
});

describe('authorize-operator-address --dev-tester: a person\'s own address parameter', () => {
  const addFor = (account: string, address: string) => ['--target', 'staging', '--dev-tester', account, '--address', address, '--yes'];
  const removeFor = (account: string) => ['--target', 'staging', '--dev-tester', account, '--remove', '--yes'];

  it('writes the parameter, applies the firewall alone, and never touches the values file', () => {
    const r = run({ args: addFor('jane_doe', NEW_ADDRESS), before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(paramOf('jane_doe')).toBe(NEW_ADDRESS);
    // The apply is held to the one address this run adds, so a values file that
    // disagrees with the live firewall cannot drop an administrator's entry.
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(
      `--target staging --firewall-only --firewall-add ${NEW_ADDRESS}`,
    );
    expect(values()).toBe(TFVARS_BEFORE);
    expect(r.stdout).toMatch(/proved against the firewall rather than the parameter/);
  });

  it('names both the old address and the new one when a person\'s address changes', () => {
    // A moved address is one out and one in; the apply may change those two
    // and nothing else.
    const r = run({ args: addFor('jane_doe', NEW_ADDRESS), params: { jane_doe: '192.0.2.9/32' }, after: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(
      `--target staging --firewall-only --firewall-add ${NEW_ADDRESS} --firewall-remove 192.0.2.9/32`,
    );
  });

  it('writes several addresses as one list, and proves each admitted', () => {
    const SECOND = '198.51.100.8/32';
    const r = run({
      args: [...addFor('jane_doe', NEW_ADDRESS), '--address', SECOND, '--address', NEW_ADDRESS],
      before: [EXISTING],
      after: [EXISTING, NEW_ADDRESS, SECOND],
    });
    expect(r.status, r.stderr).toBe(0);
    // Given twice, written once: the parameter lists each host one time.
    expect(paramOf('jane_doe')).toBe(`${NEW_ADDRESS},${SECOND}`);
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(
      `--target staging --firewall-only --firewall-add ${NEW_ADDRESS} --firewall-add ${SECOND}`,
    );
    expect(r.stdout).toMatch(/203\.0\.113\.7\/32 is admitted on ports 2222$/m);
    expect(r.stdout).toMatch(/198\.51\.100\.8\/32 is admitted on ports 2222$/m);
  });

  it('proves an address admitted on port 2222 alone, as the staging firewall lists a dev-and-tester', () => {
    // Port 22 admits the administrators only, so a read-back requiring the
    // address there reports every working dev-and-tester change as failed.
    const r = run({
      args: addFor('jane_doe', NEW_ADDRESS),
      before: [EXISTING],
      after: [EXISTING],
      after2222: [EXISTING, NEW_ADDRESS],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(paramOf('jane_doe')).toBe(NEW_ADDRESS);
    expect(r.stdout).toMatch(/203\.0\.113\.7\/32 is admitted on ports 2222$/m);
  });

  it('does nothing when port 2222 admits each address already, though port 22 lists none of them', () => {
    // Judged on port 22 too, an unchanged list would be applied again on every
    // run, closing every staging port for a few seconds each time.
    const SECOND = '198.51.100.8/32';
    const r = run({
      args: [...addFor('jane_doe', NEW_ADDRESS), '--address', SECOND],
      params: { jane_doe: `${NEW_ADDRESS},${SECOND}` },
      before: [EXISTING],
      before2222: [EXISTING, NEW_ADDRESS, SECOND],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(applyRan()).toBe(false);
  });

  it('fails when the firewall admits only some of the addresses written', () => {
    // Proving the first address alone would report a person reachable from a
    // place the firewall still refuses.
    const SECOND = '198.51.100.8/32';
    const r = run({
      args: [...addFor('jane_doe', NEW_ADDRESS), '--address', SECOND],
      before: [EXISTING],
      after: [EXISTING, NEW_ADDRESS],
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/does not admit 198\.51\.100\.8\/32 on every SSH port/);
  });

  it('replaces the list: an address dropped from it is removed, one kept is not', () => {
    const KEPT = '198.51.100.8/32';
    const DROPPED = '192.0.2.9/32';
    const r = run({
      args: [...addFor('jane_doe', KEPT), '--address', NEW_ADDRESS],
      params: { jane_doe: `${KEPT},${DROPPED}` },
      before: [EXISTING, KEPT, DROPPED],
      after: [EXISTING, KEPT, NEW_ADDRESS],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(paramOf('jane_doe')).toBe(`${KEPT},${NEW_ADDRESS}`);
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(
      `--target staging --firewall-only --firewall-add ${KEPT} --firewall-add ${NEW_ADDRESS} --firewall-remove ${DROPPED}`,
    );
  });

  it('says of each address a new list drops whether the firewall still admits it, and through whom', () => {
    // Defect caught: a run that drops an address reports itself done and proved
    // while the host still admits that address through another person's entry,
    // so the operator believes the old place no longer reaches the host.
    const GONE = '192.0.2.9/32';
    const SHARED = '198.51.100.8/32';
    const replaced = (before: string[], after: string[], params: Record<string, string>) => {
      rmSync(appliedMarker, { force: true });
      const r = run({ args: addFor('jane_doe', NEW_ADDRESS), params, before, after });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const byAnother = replaced([EXISTING, GONE, SHARED], [EXISTING, SHARED, NEW_ADDRESS], { jane_doe: `${GONE},${SHARED}`, john_roe: SHARED });
    expect(byAnother).toMatch(/192\.0\.2\.9\/32 is no longer admitted on ports 2222$/m);
    expect(byAnother).toMatch(/198\.51\.100\.8\/32 is still admitted, because another entry\s+holds it: the dev-and-tester address of john_roe\./);

    const byAdministrators = replaced([EXISTING], [EXISTING, NEW_ADDRESS], { jane_doe: EXISTING });
    expect(byAdministrators).toContain(`${EXISTING} is still admitted, because another entry`);
    expect(byAdministrators).toMatch(/holds it: the administrators' list/);
  });

  it('does nothing when the parameter holds the same set in another order and the firewall admits each', () => {
    const SECOND = '198.51.100.8/32';
    const r = run({
      args: [...addFor('jane_doe', SECOND), '--address', NEW_ADDRESS],
      params: { jane_doe: `${NEW_ADDRESS},${SECOND}` },
      before: [EXISTING, NEW_ADDRESS, SECOND],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(applyRan()).toBe(false);
  });

  it('applies when the set matches but the firewall is missing one of them', () => {
    const SECOND = '198.51.100.8/32';
    const r = run({
      args: [...addFor('jane_doe', NEW_ADDRESS), '--address', SECOND],
      params: { jane_doe: `${NEW_ADDRESS},${SECOND}` },
      before: [EXISTING, NEW_ADDRESS],
      after: [EXISTING, NEW_ADDRESS, SECOND],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(applyRan()).toBe(true);
  });

  it('refuses the whole run when any one address is wider than a host, writing nothing', () => {
    const r = run({ args: [...addFor('jane_doe', NEW_ADDRESS), '--address', '198.51.100.0/24'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/single host/);
    expect(paramOf('jane_doe')).toBeNull();
    expect(applyRan()).toBe(false);
  });

  it('removes every address the list holds, and reports each', () => {
    const SECOND = '198.51.100.8/32';
    const r = run({
      args: removeFor('jane_doe'),
      params: { jane_doe: `${NEW_ADDRESS},${SECOND}` },
      before: [EXISTING, NEW_ADDRESS, SECOND],
      after: [EXISTING],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(paramOf('jane_doe')).toBeNull();
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(
      `--target staging --firewall-only --firewall-remove ${NEW_ADDRESS} --firewall-remove ${SECOND}`,
    );
    expect(r.stdout).toMatch(/203\.0\.113\.7\/32 is no longer admitted/);
    expect(r.stdout).toMatch(/198\.51\.100\.8\/32 is no longer admitted/);
  });

  it('names another dev-and-tester whose list holds the address being removed', () => {
    const r = run({
      args: removeFor('jane_doe'),
      params: { jane_doe: NEW_ADDRESS, john_roe: `198.51.100.8/32,${NEW_ADDRESS}` },
      before: [EXISTING, NEW_ADDRESS, '198.51.100.8/32'],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/the dev-and-tester address of john_roe/);
  });

  it('refuses several addresses for the values file, whose entries each carry their own attribution', () => {
    const r = run({ args: ['--target', 'staging', '--address', NEW_ADDRESS, '--address', '198.51.100.8/32', '--for', ATTRIBUTION, '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/only --dev-tester\s+takes several/);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it('refuses anything wider than one host, which the staging Terraform would silently drop', () => {
    const r = run({ args: addFor('jane_doe', '203.0.113.0/24') });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/single host/);
    expect(paramOf('jane_doe')).toBeNull();
  });

  it('is the directly authenticated identity\'s alone; a job-role session is refused before any write', () => {
    const r = run({ args: addFor('jane_doe', NEW_ADDRESS), callerArn: DEV_TESTER_ARN });
    expect(r.status).toBe(1);
    expect(paramOf('jane_doe')).toBeNull();
    expect(applyRan()).toBe(false);
  });

  it('refuses on production, where no dev-and-tester has access', () => {
    const r = run({ args: ['--target', 'production', '--dev-tester', 'jane_doe', '--address', NEW_ADDRESS] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/staging only/);
  });

  it('does nothing when the parameter holds the address and the firewall admits it', () => {
    const r = run({ args: addFor('jane_doe', NEW_ADDRESS), params: { jane_doe: NEW_ADDRESS }, before: [EXISTING, NEW_ADDRESS] });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Already authorized/);
    expect(applyRan()).toBe(false);
  });

  it('puts the parameter back when the firewall apply fails, leaving nothing pending', () => {
    // A parameter left written after a failed apply would be picked up by
    // whoever applies staging next, for a reason that has nothing to do with it.
    const r = run({ args: addFor('jane_doe', NEW_ADDRESS), params: { jane_doe: '192.0.2.9/32' }, applyExit: 1 });
    expect(r.status).toBe(1);
    expect(paramOf('jane_doe')).toBe('192.0.2.9/32');
    expect(r.stderr).toMatch(/restored to 192\.0\.2\.9\/32/);
  });

  it('lists a restore that failed as an error with the client\'s reason', () => {
    // Defect caught: the failed restore was a line above the end of the run, so
    // the operator missed that the parameter still held the new address and the
    // next staging apply would carry it out for a reason nobody remembered.
    const r = run({
      args: addFor('jane_doe', NEW_ADDRESS), params: { jane_doe: '192.0.2.9/32' }, applyExit: 1, restoreFails: true,
    });
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toMatch(/Errors \(\d+\):[\s\S]*could not restore .*restore refused/);
  });

  it('warns, with the reason, when who else holds an address cannot be read', () => {
    // Defect caught: a failed listing read as "nobody else holds it", so a
    // removal named the administrators' list as the holder on no evidence.
    const r = run({
      args: removeFor('jane_doe'), params: { jane_doe: NEW_ADDRESS },
      before: [EXISTING, NEW_ADDRESS], after: [EXISTING, NEW_ADDRESS], ownersReadFails: true,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(closingReport(r.stderr)).toMatch(/Warnings \(\d+\):[\s\S]*listing refused/);
  });

  it('keeps a removal deleted when the apply fails after the firewall already dropped the address', () => {
    // Defect caught: a failed apply that had already taken the address off the
    // firewall put it back in the parameter, so the next staging apply
    // re-admitted an offboarded person's address.
    const r = run({
      args: removeFor('jane_doe'), params: { jane_doe: NEW_ADDRESS },
      before: [EXISTING, NEW_ADDRESS], after: [EXISTING], applyExit: 1,
    });
    expect(r.status).toBe(1);
    expect(paramOf('jane_doe')).toBeNull();
    expect(closingReport(r.stderr)).toMatch(/Errors \(\d+\):[\s\S]*firewall has changed[\s\S]*jane_doe stays deleted/);
  });

  it('keeps the parameter as written when the firewall cannot be read after a failed apply', () => {
    // Defect caught: unknown taken for unchanged, so a restore made the
    // parameter disagree with a firewall that may already carry the change.
    const r = run({
      args: removeFor('jane_doe'), params: { jane_doe: NEW_ADDRESS },
      before: [EXISTING, NEW_ADDRESS], live: 'fails-after-apply', applyExit: 1,
    });
    expect(r.status).toBe(1);
    expect(paramOf('jane_doe')).toBeNull();
    expect(closingReport(r.stderr)).toMatch(/Errors \(\d+\):[\s\S]*could not be read afterwards[\s\S]*jane_doe stays deleted/);
  });

  it('removes a first-time write again when its apply fails', () => {
    const r = run({ args: addFor('jane_doe', NEW_ADDRESS), applyExit: 1 });
    expect(r.status).toBe(1);
    expect(paramOf('jane_doe')).toBeNull();
  });

  it('removes what the parameter holds, so offboarding needs no remembered address', () => {
    const r = run({ args: removeFor('jane_doe'), params: { jane_doe: NEW_ADDRESS }, before: [EXISTING, NEW_ADDRESS], after: [EXISTING] });
    expect(r.status, r.stderr).toBe(0);
    expect(paramOf('jane_doe')).toBeNull();
    expect(r.stdout).toMatch(/203\.0\.113\.7\/32 is no longer admitted on ports 2222$/m);
    expect(values()).toBe(TFVARS_BEFORE);
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(
      `--target staging --firewall-only --firewall-remove ${NEW_ADDRESS}`,
    );
  });

  it('says already absent, and applies nothing, when the account has no parameter', () => {
    const r = run({ args: removeFor('jane_doe') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Already absent/);
    expect(applyRan()).toBe(false);
  });

  it('refuses when the parameter cannot be read, rather than taking unknown for absent', () => {
    const r = run({ args: removeFor('jane_doe'), ssmReadFails: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read \/footbag-ops\/staging\/dev-testers\/jane_doe/);
    expect(applyRan()).toBe(false);
  });

  it('onboards, offboards and re-onboards an administrator\'s own address without touching their entry', () => {
    // The maintainer's home address is on the administrators' list and is also
    // their dev-and-tester address. Every step leaves the values file byte for
    // byte, and offboarding reports the address still admitted through the
    // administrators' list rather than failing or removing it.
    const onboard = run({ args: addFor('dave_doe', EXISTING), before: [EXISTING] });
    expect(onboard.status, onboard.stderr).toBe(0);
    expect(paramOf('dave_doe')).toBe(EXISTING);
    expect(values()).toBe(TFVARS_BEFORE);

    rmSync(appliedMarker, { force: true });
    const offboard = run({ args: removeFor('dave_doe'), before: [EXISTING] });
    expect(offboard.status, offboard.stderr).toBe(0);
    expect(paramOf('dave_doe')).toBeNull();
    expect(offboard.stdout).toMatch(/is still admitted, because another entry\s+holds it: the administrators' list/);
    expect(values()).toBe(TFVARS_BEFORE);

    rmSync(appliedMarker, { force: true });
    const reonboard = run({ args: addFor('dave_doe', EXISTING), before: [EXISTING] });
    expect(reonboard.status, reonboard.stderr).toBe(0);
    expect(paramOf('dave_doe')).toBe(EXISTING);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it('names another dev-and-tester who holds the same address when one is offboarded', () => {
    const r = run({
      args: removeFor('jane_doe'),
      params: { jane_doe: NEW_ADDRESS, john_roe: NEW_ADDRESS },
      before: [EXISTING, NEW_ADDRESS],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/the dev-and-tester address of john_roe/);
  });

  it('names a dev-and-tester parameter when removing a values-file entry leaves the address admitted', () => {
    // The administrators' list and the dev-and-tester parameters both reach the
    // staging firewall; a report naming only the first would make the second
    // look like nobody's.
    const twoEntries = TFVARS_BEFORE.replace(
      `  "${EXISTING}",  # dave_doe; home (2degrees, NZ)\n`,
      `  "${EXISTING}",  # dave_doe; home (2degrees, NZ)\n  "192.0.2.50/32",  # julie_roe; home\n`,
    );
    const r = run({
      args: removeArgs(EXISTING),
      fileBody: twoEntries,
      params: { jane_doe: EXISTING },
      before: [EXISTING, '192.0.2.50/32'],
      after: [EXISTING, '192.0.2.50/32'],
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/also the dev-and-tester address of jane_doe/);
  });
});

describe('authorize-operator-address checks every port the operator list opens', () => {
  it('reads exactly the ports whose firewall rule takes the operator list, in both trees', () => {
    // A port added to the Terraform without being added here would be opened to
    // the list and never checked, which is the gap port 2222 once was.
    const script = readFileSync(SCRIPT, 'utf-8');
    const declared = script.match(/^SSH_PORTS=\(([^)]*)\)/m);
    expect(declared, 'SSH_PORTS is not declared').not.toBeNull();
    const ports = declared![1].trim().split(/\s+/).map(Number).sort((a, b) => a - b);
    // Production takes the administrators' list as it is. Staging's routine
    // port takes that list joined with the dev-and-tester addresses, so it names
    // the joined local, and the local itself must still contain the list; its
    // port 22 takes the administrators' list as it is.
    const operatorList: Record<string, RegExp> = {
      production: /cidrs\s*=\s*var\.operator_cidrs\b/,
      staging: /cidrs\s*=\s*(local\.ssh_cidrs|var\.operator_cidrs)\b/,
    };
    for (const tree of ['staging', 'production']) {
      const tf = readFileSync(join(process.cwd(), `terraform/${tree}/lightsail.tf`), 'utf-8');
      const blocks = tf.match(/port_info\s*\{[\s\S]*?\n\s*\}/g) ?? [];
      const operatorPorts = blocks
        .filter((b) => operatorList[tree].test(b))
        .map((b) => Number(b.match(/from_port\s*=\s*(\d+)/)?.[1]))
        .sort((a, b) => a - b);
      expect(operatorPorts, `${tree} ports taking the operator list`).toEqual(ports);
    }
    const staging = readFileSync(join(process.cwd(), 'terraform/staging/lightsail.tf'), 'utf-8');
    expect(staging).toMatch(/\bssh_cidrs\s*=\s*distinct\(concat\(var\.operator_cidrs,\s*local\.dev_tester_cidrs\)\)/);
  });

  it('judges a dev-and-tester address on exactly the staging ports whose rule takes their addresses', () => {
    // A port listed here that staging does not open to the dev-and-testers
    // fails every working change; one opened to them and not listed is never
    // checked.
    const script = readFileSync(SCRIPT, 'utf-8');
    const declared = script.match(/^DEV_TESTER_SSH_PORTS=\(([^)]*)\)/m);
    expect(declared, 'DEV_TESTER_SSH_PORTS is not declared').not.toBeNull();
    const ports = declared![1].trim().split(/\s+/).map(Number).sort((a, b) => a - b);
    const staging = readFileSync(join(process.cwd(), 'terraform/staging/lightsail.tf'), 'utf-8');
    const devTesterPorts = (staging.match(/port_info\s*\{[\s\S]*?\n\s*\}/g) ?? [])
      .filter((b) => /cidrs\s*=\s*local\.ssh_cidrs\b/.test(b))
      .map((b) => Number(b.match(/from_port\s*=\s*(\d+)/)?.[1]))
      .sort((a, b) => a - b);
    expect(devTesterPorts.length, 'no staging port takes the dev-and-tester addresses').toBeGreaterThan(0);
    expect(devTesterPorts).toEqual(ports);
  });

  it('admits a dev-and-tester address only as a canonical single host, and never fails a plan over one', () => {
    // A widened or malformed entry in one person's list must neither open the
    // port to a range nor stop an administrator's apply: it is filtered out and
    // reported by a check block, which warns rather than fails. Each entry of
    // the comma-separated list is judged on its own, so the list the script
    // writes is read the way it is written.
    const staging = readFileSync(join(process.cwd(), 'terraform/staging/lightsail.tf'), 'utf-8');
    expect(staging).toMatch(/path\s*=\s*"\/footbag-ops\/\$\{var\.environment\}\/dev-testers"/);
    expect(staging).toMatch(/nonsensitive\(data\.aws_ssm_parameters_by_path\.dev_tester_addresses\.values\)/);
    expect(staging).toMatch(/for cidr in split\(",", v\)/);
    expect(staging).toMatch(/"\$\{cidrhost\(e\.cidr, 0\)\}\/32" == e\.cidr/);
    expect(staging).toMatch(/check "dev_tester_addresses_are_single_hosts"/);
    // Production reads no dev-and-tester address at all.
    const production = readFileSync(join(process.cwd(), 'terraform/production/lightsail.tf'), 'utf-8');
    expect(production).not.toMatch(/dev-testers|dev_tester/);
  });
});

describe('authorize-operator-address --check says whether this machine reaches the host, from the live firewall', () => {
  const CHECK = ['--target', 'staging', '--check'];
  const HERE = '203.0.113.7';
  /** The banner's lines only, so an assertion cannot be met by a NOTE or the report. */
  const banner = (stderr: string) => stderr.split('\n').filter((l) => l.startsWith('##   ')).join('\n');

  it('refuses an address neither SSH port admits, naming it and the add command that admits it', () => {
    // An operator on a new network is otherwise told only that a connection
    // timed out, and looks for a host that is down.
    const r = run({ args: CHECK, before: [EXISTING], here: HERE });
    expect(r.status).toBe(1);
    expect(banner(r.stderr)).toContain(`This machine:  ${HERE}`);
    expect(banner(r.stderr)).toContain('bash scripts/authorize-operator-address.sh --target staging');
    expect(banner(r.stderr)).toContain(`--address ${HERE}/32 --for`);
    expect(closingReport(r.stderr)).toContain(`${HERE} is not on the staging SSH allow-list`);
  });

  it('admits an address a wider range covers, and says through which', () => {
    // An exact-string test would refuse an administrator whose entry is a range.
    const r = run({ args: CHECK, before: ['203.0.113.0/24'], here: HERE });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('through 203.0.113.0/24');
    expect(banner(r.stderr)).toBe('');
  });

  it('does not count a neighbouring address in the same range as this one', () => {
    // Containment, not prefix matching: 203.0.113.70 is not inside 203.0.113.7/32.
    const r = run({ args: CHECK, before: ['203.0.113.70/32'], here: HERE });
    expect(r.status).toBe(1);
  });

  it('refuses an address admitted on port 22 only, since the deploy connects on 2222', () => {
    const r = run({ args: CHECK, before: [`${HERE}/32`], before2222: [EXISTING], here: HERE });
    expect(r.status).toBe(1);
    expect(banner(r.stderr)).toContain('port 22 only');
  });

  it('reports a firewall it cannot read as could-not-tell, never as admitted or refused', () => {
    const r = run({ args: CHECK, live: 'fails', here: HERE });
    expect(r.status).toBe(3);
    expect(banner(r.stderr)).toBe('');
  });

  it('reports a failed address lookup as could-not-tell, and does not judge a blank address', () => {
    const r = run({ args: CHECK, here: null });
    expect(r.status).toBe(3);
    expect(banner(r.stderr)).toBe('');
  });

  it('refuses a lookup that answers something other than one address', () => {
    const r = run({ args: CHECK, here: '<html>captive portal</html>' });
    expect(r.status).toBe(3);
  });

  it('refuses a lookup that answers a range, which a wide entry would otherwise "admit"', () => {
    const r = run({ args: CHECK, before: ['203.0.113.0/24'], here: '203.0.113.0/24' });
    expect(r.status).toBe(3);
  });

  it('reads the firewall of the instance the alias reaches, which a restore can leave named apart from Terraform', () => {
    // Terraform names footbag-staging-web; the alias reaches the restored copy,
    // and the firewall answers only for the instance named. A check that read
    // the wrong instance would report could-not-tell, or another host's rules.
    const r = run({
      args: CHECK, here: HERE, before: [`${HERE}/32`], instance: 'footbag-staging-web-restored',
      aliasAddr: '192.0.2.50',
      listed: [
        { name: 'footbag-production-web', ip: '192.0.2.99', state: 'running' },
        { name: 'footbag-staging-web-restored', ip: '192.0.2.50', state: 'stopped' },
      ],
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('footbag-staging-web-restored (stopped)');
  });

  it('falls back to the instance Terraform names when the listing matches no instance', () => {
    const r = run({
      args: CHECK, here: HERE, before: [`${HERE}/32`], aliasAddr: '192.0.2.50',
      listed: [{ name: 'footbag-production-web', ip: '192.0.2.99', state: 'running' }],
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('reaches footbag-staging-web');
  });

  it('tells a dev-and-tester session to be re-onboarded, not to run the add they are denied', () => {
    const r = run({ args: CHECK, before: [EXISTING], callerArn: DEV_TESTER_ARN, here: HERE });
    expect(r.status).toBe(1);
    expect(banner(r.stderr)).toContain(`--address ${HERE}/32`);
    expect(banner(r.stderr)).not.toContain('bash scripts/authorize-operator-address.sh');
  });

  it('changes nothing: the values file is byte for byte as it was and no apply runs', () => {
    for (const before of [[EXISTING], [`${HERE}/32`]]) {
      run({ args: CHECK, before, here: HERE });
      expect(values(), `values file after a check against ${before.join(',')}`).toBe(TFVARS_BEFORE);
      expect(applyRan(), `apply after a check against ${before.join(',')}`).toBe(false);
    }
  });

  it('refuses a check that also names a change, since it answers for this machine only', () => {
    for (const extra of [['--address', NEW_ADDRESS], ['--remove'], ['--for', ATTRIBUTION], ['--yes']]) {
      const r = run({ args: [...CHECK, ...extra], here: HERE });
      expect(r.status, `--check with ${extra.join(' ')}`).toBe(2);
    }
  });
});

describe('authorize-operator-address --verify-firewall holds the live SSH rules to the values file', () => {
  const VERIFY = (target = 'staging') => ['--target', target, '--verify-firewall'];
  const DEV_ADDR = '192.0.2.77/32';
  const CLOUDFRONT = '192.0.2.0/24';
  /** One rule as Lightsail lists it. */
  const rule = (port: number, cidrs: string[], extra: Record<string, unknown> = {}) => ({
    fromPort: port, toPort: port, protocol: 'tcp', state: 'open', cidrs, ipv6Cidrs: [], cidrListAliases: [], ...extra,
  });
  /** The firewall exactly as the Terraform builds it from a values file holding EXISTING. */
  const declared = (on2222: string[] = [EXISTING]) => [
    rule(80, [CLOUDFRONT]),
    rule(22, [EXISTING], { cidrListAliases: ['lightsail-connect'] }),
    rule(2222, on2222),
  ];

  it('passes a firewall that matches the values file exactly, and changes nothing', () => {
    // A verifier that refused a correct firewall would block the go-live gate
    // with nothing to fix.
    for (const target of ['staging', 'production']) {
      const r = run({ args: VERIFY(target), portStates: declared() });
      expect(r.status, `${target}: ${r.stderr}`).toBe(0);
      expect(values(), `${target}: values file after a verify`).toBe(TFVARS_BEFORE);
      expect(applyRan(), `${target}: apply after a verify`).toBe(false);
    }
  });

  it('fails port 22 opened to the whole internet, as the console loosening leaves it', () => {
    // A browser-SSH loosening left in place after go-live would otherwise be
    // reported by nothing, and SSH would stay open to every address.
    const r = run({
      args: VERIFY(),
      portStates: [
        rule(80, [CLOUDFRONT]),
        rule(22, [EXISTING, '0.0.0.0/0'], { ipv6Cidrs: ['::/0'], cidrListAliases: ['lightsail-connect'] }),
        rule(2222, [EXISTING]),
      ],
    });
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toContain('0.0.0.0/0');
    expect(closingReport(r.stderr)).toContain('::/0');
  });

  it('fails an all-protocols rule spanning port 22 that admits the whole internet', () => {
    // A rule for every protocol opens SSH as surely as a tcp one; read as
    // not an SSH rule, it would leave the host open while the verify passed.
    const r = run({
      args: VERIFY(),
      portStates: [...declared(), rule(0, ['0.0.0.0/0'], { toPort: 65535, protocol: 'all' })],
    });
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toMatch(/port 22 admits every address \(0\.0\.0\.0\/0\)/);
  });

  it('fails port 22 carrying one range more than the values file declares', () => {
    // An undeclared address left on the SSH port after a console edit is an
    // access nobody owns, and the next apply would silently remove it.
    const extra = '198.51.100.99/32';
    const r = run({
      args: VERIFY(),
      portStates: [
        rule(80, [CLOUDFRONT]),
        rule(22, [EXISTING, extra], { cidrListAliases: ['lightsail-connect'] }),
        rule(2222, [EXISTING]),
      ],
    });
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toContain(extra);
  });

  it('fails port 22 missing a range the values file declares', () => {
    // An administrator whose entry the firewall lost cannot reach the host,
    // which a verify reporting success would hide until the moment it matters.
    const r = run({
      args: VERIFY(),
      portStates: [rule(80, [CLOUDFRONT]), rule(22, [], { cidrListAliases: ['lightsail-connect'] }), rule(2222, [EXISTING])],
    });
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toContain(EXISTING);
  });

  it('fails the browser-SSH alias on port 2222, where only the declared ranges belong', () => {
    // The break-glass alias belongs on port 22 alone; on the deploy port it is
    // a second, undeclared way onto the host.
    const r = run({
      args: VERIFY(),
      portStates: [
        rule(80, [CLOUDFRONT]),
        rule(22, [EXISTING], { cidrListAliases: ['lightsail-connect'] }),
        rule(2222, [EXISTING], { cidrListAliases: ['lightsail-connect'] }),
      ],
    });
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toMatch(/port 2222[^\n]*lightsail-connect/);
  });

  it('fails an operator range or the alias on a port that is not an SSH port', () => {
    // An operator address on the web port would reach the origin around
    // CloudFront, which that port admits alone.
    for (const extra of [{ cidrs: [CLOUDFRONT, EXISTING] }, { cidrListAliases: ['lightsail-connect'] }]) {
      const r = run({
        args: VERIFY(),
        portStates: [rule(80, [CLOUDFRONT], extra), rule(22, [EXISTING], { cidrListAliases: ['lightsail-connect'] }), rule(2222, [EXISTING])],
      });
      expect(r.status, `port 80 carrying ${JSON.stringify(extra)}`).toBe(1);
    }
  });

  it('expects each dev-and-tester address on staging port 2222, and nowhere on production', () => {
    // Staging joins each onboarded person's addresses on 2222, so a verify that
    // ignored them would fail a correct staging firewall, and one that missed a
    // dropped address would pass a person who cannot connect.
    const params = { jane_doe: DEV_ADDR };
    expect(run({ args: VERIFY(), params, portStates: declared([EXISTING, DEV_ADDR]) }).status).toBe(0);
    expect(run({ args: VERIFY(), params, portStates: declared([EXISTING]) }).status).toBe(1);
    expect(run({ args: VERIFY('production'), params, portStates: declared([EXISTING, DEV_ADDR]) }).status).toBe(1);
  });

  it('reports a firewall it cannot read as could-not-tell, never as matching or not', () => {
    // A failed read reported as a match would pass the go-live gate on no
    // evidence at all.
    for (const live of ['fails', 'empty', 'garbage'] as const) {
      const r = run({ args: VERIFY(), live });
      expect(r.status, `a read that ${live}`).toBe(3);
    }
  });

  it('reports could-not-tell when the dev-and-tester addresses cannot be read on staging', () => {
    // Without them the expected port-2222 set is unknown, so neither verdict holds.
    const r = run({ args: VERIFY(), ownersReadFails: true, portStates: declared() });
    expect(r.status).toBe(3);
  });

  it('refuses to combine with any mode that names an address or a change', () => {
    // A combined run would leave the operator unsure which question was answered.
    for (const extra of [['--address', NEW_ADDRESS], ['--remove'], ['--for', ATTRIBUTION], ['--yes'], ['--check'], ['--list-for', 'jane_doe'], ['--dev-tester', 'jane_doe']]) {
      const r = run({ args: [...VERIFY(), ...extra], portStates: declared() });
      expect(r.status, `--verify-firewall with ${extra.join(' ')}`).toBe(2);
      expect(applyRan(), `apply after --verify-firewall with ${extra.join(' ')}`).toBe(false);
    }
  });
});

describe('authorize-operator-address on staging and production in one run', () => {
  const BOTH = ['--target', 'staging', '--target', 'production', '--address', NEW_ADDRESS, '--for', ATTRIBUTION];

  it('runs each target in turn, in the order given, with its own confirmation, under one closing report', () => {
    const r = run({ args: BOTH, before: [EXISTING], after: [EXISTING, NEW_ADDRESS], atTerminal: ['APPLY'] });
    // Defect caught: the operator types the whole command twice, once per
    // environment, or the second environment is skipped while the run reads DONE.
    expect(r.status, r.stdout).toBe(0);
    const staging = r.stdout.indexOf('======== staging (1 of 2) ========');
    const production = r.stdout.indexOf('======== production (2 of 2) ========');
    expect(staging).toBeGreaterThanOrEqual(0);
    expect(production).toBeGreaterThan(staging);
    // Staging asks for its APPLY and applies; production then finds the shared
    // stand-in values file and firewall already agreeing, which shows it ran its
    // own reads rather than borrowing staging's answer.
    expect(r.stdout.slice(staging, production)).toMatch(/Type 'APPLY' to change staging's allow-list/);
    expect(readFileSync(appliedMarker, 'utf-8').trim()).toBe(`--target staging --firewall-only --firewall-add ${NEW_ADDRESS}`);
    expect(r.stdout.slice(production)).toMatch(/Already authorized/);
    expect(r.stdout.match(/^==== Closing report: /gm)).toHaveLength(1);
  });

  it('stops at the first target that does not end cleanly, never going on to the next', () => {
    // No terminal, so staging's confirmation cannot be answered.
    const r = run({ args: BOTH, before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
    // Defect caught: a refused or failed staging run is followed by a
    // production change the operator now cannot trust staging to have rehearsed.
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/======== staging \(1 of 2\) ========/);
    expect(r.stdout).not.toMatch(/======== production/);
    expect(closingReport(r.stderr)).toMatch(/the staging run ended with exit 1, so production was not run/);
    expect(applyRan()).toBe(false);
    expect(values()).toBe(TFVARS_BEFORE);
  });

  it('refuses before either run what one of them would refuse: --yes with production, --dev-tester, a target twice', () => {
    for (const [args, why] of [
      [[...BOTH, '--yes'], /--yes does not carry a production change/],
      [['--target', 'staging', '--target', 'production', '--dev-tester', 'jane_doe', '--address', NEW_ADDRESS], /--dev-tester is staging only/],
      [['--target', 'staging', '--target', 'staging', '--address', NEW_ADDRESS, '--for', ATTRIBUTION, '--yes'], /--target staging is given twice/],
      [['--target', 'staging', '--target', 'shared', '--address', NEW_ADDRESS, '--for', ATTRIBUTION, '--yes'], /--target/],
    ] as const) {
      const r = run({ args: [...args], before: [EXISTING], after: [EXISTING, NEW_ADDRESS] });
      // Defect caught: staging is changed first and only the production run
      // refuses, leaving the two environments disagreeing.
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(why);
      expect(r.stdout, args.join(' ')).not.toMatch(/========/);
      expect(applyRan(), args.join(' ')).toBe(false);
    }
    expect(values()).toBe(TFVARS_BEFORE);
  });
});

describe('authorize-operator-address on production: one APPLY, the apply\'s', () => {
  const PROD_ADD = ['--target', 'production', '--address', NEW_ADDRESS, '--for', ATTRIBUTION];
  const PROD_REMOVE = ['--target', 'production', '--address', NEW_ADDRESS, '--remove'];

  it('asks once, after the shown diff, and applies and proves the change', () => {
    const r = run({ args: PROD_ADD, before: [EXISTING], after: [EXISTING, NEW_ADDRESS], applyAsks: true, atTerminal: ['APPLY'] });
    // Defect caught: production asks for APPLY twice for one firewall change,
    // which teaches the operator to type through prompts.
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout.match(/Type 'APPLY'/g)).toHaveLength(1);
    // The diff is still shown before the file is written and before the prompt.
    expect(r.stdout.indexOf(`+  "${NEW_ADDRESS}", # ${ATTRIBUTION}`)).toBeGreaterThanOrEqual(0);
    expect(r.stdout.indexOf(`+  "${NEW_ADDRESS}", # ${ATTRIBUTION}`)).toBeLessThan(r.stdout.indexOf("Type 'APPLY'"));
    expect(values()).toContain(`"${NEW_ADDRESS}"`);
    expect(r.stdout).toMatch(/is admitted on ports 22 2222/);
  });

  it('puts the values file back byte for byte when the apply\'s APPLY is declined, asking nothing else', () => {
    const body = listOf([`  "${EXISTING}", # dave_doe; home`, `  "${NEW_ADDRESS}", # jane_doe; office`]);
    for (const [args, before, fileBody] of [
      [PROD_ADD, [EXISTING], undefined],
      [PROD_REMOVE, [EXISTING, NEW_ADDRESS], body],
    ] as const) {
      if (fileBody) writeFileSync(tfvarsTarget, fileBody, 'utf-8');
      const original = values();
      const r = run({ args: [...args], before: [...before], applyAsks: true, atTerminal: ['no'] });
      // Defect caught: the values file, written before the one confirmation,
      // keeps a change nobody confirmed, for the next routine apply to carry
      // onto the production firewall.
      expect(r.status, args.join(' ')).toBe(1);
      expect(values(), args.join(' ')).toBe(original);
      expect(r.stdout.match(/Type 'APPLY'/g), args.join(' ')).toHaveLength(1);
      expect(closingReport(r.stderr), args.join(' ')).toMatch(/so the values file was restored; nothing was applied/);
      expect(applyRan(), args.join(' ')).toBe(false);
    }
  });

  it('keeps the values file when the apply failed after the firewall changed, and says so', () => {
    const r = run({
      args: PROD_ADD, before: [EXISTING], after: [EXISTING, NEW_ADDRESS], applyAsks: true, applyExit: 1, atTerminal: ['APPLY'],
    });
    // Defect caught: a write is undone while the firewall already carries it,
    // so the file and the production firewall disagree and the next apply
    // silently takes the address off again.
    expect(r.status).toBe(1);
    expect(values()).toContain(`"${NEW_ADDRESS}"`);
    expect(closingReport(r.stderr)).toMatch(/the firewall has changed since the run began, so the values file keeps the change/);
  });
});
