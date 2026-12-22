/**
 * scripts/offboard-dev-tester.sh — offboarding as one command.
 *
 * An onboarding left half-finished is obvious within a day. An offboarding left
 * half-finished is not: a person whose AWS identity is retired and whose shell
 * account is not still holds a login and a sudo password, and nothing anywhere
 * says so.
 *
 * What is pinned here is the sequencing, the refusals, and what the command
 * adds over running the halves separately: the host account always ends before
 * the AWS identity, a person with no AWS identity is retired rather than
 * stranded, and retiring the account this workstation connects as, which has
 * no provision, is refused before anything changes.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { createScratchDir } from '../fixtures/scratchDir';
import { ADMIN_FILES, ADMIN_STANZAS, OPERATOR_PROFILES, OPERATOR_SECTION } from '../fixtures/maintainerMachine';

const SCRIPT = join(process.cwd(), 'scripts/offboard-dev-tester.sh');

const ACCOUNT = 'jane_doe';
const SUPER_ADMIN_ARN = 'arn:aws:iam::111122223333:user/footbag-operator';

let workDir: string;
let hostLog: string;
let awsLog: string;
let addressLog: string;
let ghLog: string;
let hostStdin: string;

beforeEach(() => {
  workDir = createScratchDir('offboard-dev-tester');
  hostLog = join(workDir, 'host-child.log');
  awsLog = join(workDir, 'aws-child.log');
  addressLog = join(workDir, 'address-child.log');
  ghLog = join(workDir, 'gh.log');
  hostStdin = join(workDir, 'host-child.stdin');
  sshConfig = join(workDir, 'ssh-config');
  awsConfig = join(workDir, 'aws-config');
  awsCred = join(workDir, 'aws-credentials');
  namedKey = join(workDir, '.ssh', `id_ed25519_${ACCOUNT}`);
  writeFileSync(awsConfig, OPERATOR_CONFIG, 'utf-8');
  writeFileSync(awsCred, OPERATOR_CRED, 'utf-8');
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function childStub(name: string, log: string, exitCode: number, captureStdin = false): string {
  const path = join(workDir, `${name}.sh`);
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
      captureStdin ? `cat > ${JSON.stringify(hostStdin)} || true` : '',
      `exit ${exitCode}`,
    ]
      .filter(Boolean)
      .join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * An `ssh` that answers the one question this run asks: which account the
 * alias connects as, read from the suite's own config file so a run that moves
 * the alias sees the move. The shared machine isolation puts a refusing stub on
 * PATH; a suite that needs an alias to resolve supplies its own ahead of it.
 */
function sshStub(): string {
  const bin = join(workDir, 'bin');
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'ssh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      'if [[ "$1" == "-G" ]]; then',
      // ssh skips a default user config it cannot open and falls back to the
      // login name; this stands for a login named as the shared account.
      '  [[ -r "$OFFBOARD_SSH_CONFIG" ]] || { echo "user footbag"; echo "hostname 203.0.113.10"; exit 0; }',
      `  awk -v a="$2" 'tolower($1)=="host" { m=0; for (i=2;i<=NF;i++) if ($i==a) m=1; next }`,
      `    m && tolower($1)=="user" && u=="" { u=$2 } END { print "user " u; print "hostname 203.0.113.10" }' "$OFFBOARD_SSH_CONFIG"`,
      '  exit 0',
      'fi',
      'exit 255',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  // ssh-add, first on the path, logging every call and touching no real agent.
  const sshAdd = join(bin, 'ssh-add');
  writeFileSync(sshAdd, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(join(workDir, 'ssh-add.log'))}\n`, 'utf-8');
  chmodSync(sshAdd, 0o755);
  // gh, first on the path, logging every call: repository access is managed
  // separately, so an offboarding that reaches GitHub at all is a defect.
  const gh = join(bin, 'gh');
  writeFileSync(gh, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(ghLog)}\n`, 'utf-8');
  chmodSync(gh, 0o755);
  return bin;
}

const NAMED_LINE = `    IdentityFile ~/.ssh/id_ed25519_${ACCOUNT}`;
const stanza = (user: string, extra = '') =>
  [
    'Host footbag-staging',
    '    HostName 203.0.113.10',
    `    User ${user}`,
    '    IdentityFile ~/.ssh/id_ed25519',
    ...(extra ? [extra] : []),
    '    IdentitiesOnly yes',
    '',
  ].join('\n');

/** What footbag-operator holds on a holder's workstation; offboarding anyone must leave it byte for byte. */
const OPERATOR_CRED = '[footbag-operator]\naws_access_key_id = AKIAOPERATOR\naws_secret_access_key = operator-secret\n';
const OPERATOR_CONFIG = '[profile footbag-operator]\nregion = us-east-1\n';
/** What accepting an onboarding of the account being offboarded leaves on this machine. */
const NAMED_CRED = `[${ACCOUNT}]\naws_access_key_id = AKIANAMED\naws_secret_access_key = named-secret\n`;
const NAMED_CONFIG = [
  '[profile FootbagDevTester]',
  'role_arn = arn:aws:iam::111122223333:role/FootbagDevTester',
  `source_profile = ${ACCOUNT}`,
  'role_session_name = jane_doe',
  '',
  '[profile footbag-staging-runtime]',
  'role_arn = arn:aws:iam::111122223333:role/footbag-staging-app-runtime',
  'source_profile = FootbagDevTester',
  '',
].join('\n');

let sshConfig: string;
let awsConfig: string;
let awsCred: string;
let namedKey: string;

/** The Match block onboarding writes above the untouched alias stanza. */
const blockFor = (account: string) =>
  [
    'Match host footbag-staging exec "test x$AWS_PROFILE = xFootbagDevTester"',
    `  User ${account}`,
    `  IdentityFile ~/.ssh/id_ed25519_${account}`,
    '',
  ].join('\n');

/** A workstation that accepted the onboarding of the account being offboarded: its key, Match block, password file and profiles. */
function workstationHeldIt(): void {
  writeFileSync(sshConfig, blockFor(ACCOUNT) + stanza('footbag'), 'utf-8');
  mkdirSync(join(workDir, '.ssh'), { recursive: true });
  writeFileSync(namedKey, 'private', 'utf-8');
  writeFileSync(`${namedKey}.pub`, 'ssh-ed25519 AAAA jane_doe\n', 'utf-8');
  mkdirSync(join(workDir, 'AWS'), { recursive: true });
  writeFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'their-password\n', 'utf-8');
  writeFileSync(awsCred, `${OPERATOR_CRED}\n${NAMED_CRED}`, 'utf-8');
  writeFileSync(awsConfig, `${OPERATOR_CONFIG}\n${NAMED_CONFIG}`, 'utf-8');
}

type IamUser = 'present' | 'absent' | 'unreadable';

interface RunOptions {
  args?: string[];
  hostExit?: number;
  awsExit?: number;
  arn?: string;
  input?: string;
  aliasUser?: string;
  iamUser?: IamUser;
  /** Leave the SSH config a test wrote itself, rather than writing one from aliasUser. */
  keepConfig?: boolean;
  /** The account's own address parameter: its value, absent (null), or unreadable. */
  param?: string | null | 'unreadable';
  /** The allow-list child's exit on a removal. */
  removeExit?: number;
  /** The address this machine connects from, as checkip answers it. */
  here?: string;
  /** What the terminal answers, for the warning about this machine's own address. */
  terminal?: string;
  /** Replaces the AWS-identity child stub. */
  awsCmd?: string;
  /** Where the run's temp files go, so a test can see what is left there. */
  tmpDir?: string;
  /** Makes diff fail as it does when it cannot read a file. */
  diffFails?: boolean;
}

/** The closing report: everything from its heading on. */
function closingReport(stderr: string): string {
  const at = stderr.lastIndexOf('Closing report');
  return at === -1 ? '' : stderr.slice(at);
}

const BASE = ['--target', 'staging', '--account', ACCOUNT, '--yes'];

/** The allow-list child: records every call and answers a removal as told. */
function addressStub(removeExit: number): string {
  const path = join(workDir, 'address-child.sh');
  writeFileSync(
    path,
    ['#!/usr/bin/env bash', `printf '%s\\n' "$*" >> ${JSON.stringify(addressLog)}`, `exit ${removeExit}`].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * The IAM read answers the way the CLI does. `NoSuchEntity` is the error code
 * AWS names in its message for a user that does not exist, and it is the only
 * answer the run may read as "nothing to retire".
 */
function getUserAnswer(iamUser: IamUser): string[] {
  switch (iamUser) {
    case 'present':
      return ["  printf '%s\\n' /footbag-dev-testers/", '  exit 0'];
    case 'absent':
      return [
        '  echo "An error occurred (NoSuchEntity) when calling the GetUser operation: The user with name jane_doe cannot be found." >&2',
        '  exit 254',
      ];
    case 'unreadable':
      return [
        '  echo "Could not connect to the endpoint URL: \\"https://iam.amazonaws.com/\\"" >&2',
        '  exit 255',
      ];
  }
}

function run(options: RunOptions = {}) {
  const {
    args = BASE,
    hostExit = 0,
    awsExit = 0,
    arn = SUPER_ADMIN_ARN,
    input = '',
    aliasUser = 'footbag',
    iamUser = 'present',
    keepConfig = false,
    param = null,
    removeExit = 0,
    here = '198.51.100.250',
  } = options;
  const paramAnswer =
    param === 'unreadable'
      ? ['  echo "Could not connect to the endpoint URL: \\"https://ssm.us-east-1.amazonaws.com/\\"" >&2', '  exit 255']
      : param === null
        ? ['  echo "An error occurred (ParameterNotFound) when calling the GetParameter operation:" >&2', '  exit 254']
        : [`  printf '%s\\n' ${JSON.stringify(param)}`, '  exit 0'];
  const fetchPath = join(workDir, 'checkip.sh');
  writeFileSync(fetchPath, `#!/usr/bin/env bash\necho ${JSON.stringify(here)}\n`, { mode: 0o755 });
  if (!keepConfig) writeFileSync(sshConfig, stanza(aliasUser), 'utf-8');
  const stubPath = join(workDir, 'aws-stub.sh');
  writeFileSync(
    stubPath,
    [
      '#!/usr/bin/env bash',
      'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then',
      "  printf '%s\\n' footbag-operator",
      '  exit 0',
      'fi',
      'if [[ "$1" == "sts" && "$2" == "get-caller-identity" ]]; then',
      `  printf '%s\\n' ${JSON.stringify(arn)}`,
      '  exit 0',
      'fi',
      'if [[ "$1" == "iam" && "$2" == "get-user" ]]; then',
      ...getUserAnswer(iamUser),
      'fi',
      'if [[ "$1" == "ssm" && "$2" == "get-parameter" ]]; then',
      ...paramAnswer,
      'fi',
      'exit 64',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(stubPath, 0o755);
  const bin = sshStub();
  if (options.diffFails) {
    writeFileSync(join(bin, 'diff'), '#!/usr/bin/env bash\necho "diff: fixture: cannot read" >&2\nexit 2\n', { mode: 0o755 });
  }
  const res = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input,
    env: {
      ...process.env,
      ...NO_AWS_CREDENTIALS,
      // Fixture files the suite owns, so the workstation cleanup has something
      // to read; nothing in them is a real credential.
      AWS_CONFIG_FILE: awsConfig,
      AWS_SHARED_CREDENTIALS_FILE: awsCred,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      AWS_PROFILE_BIN: stubPath,
      OFFBOARD_AWS_BIN: stubPath,
      OFFBOARD_HOST_CMD: childStub('host-child', hostLog, hostExit, true),
      OFFBOARD_AWS_CMD: options.awsCmd ?? childStub('aws-child', awsLog, awsExit),
      OFFBOARD_SSH_CONFIG: sshConfig,
      OFFBOARD_ADDRESS_CMD: addressStub(removeExit),
      OFFBOARD_FETCH: fetchPath,
      HOME: workDir,
      ...(options.tmpDir ? { TMPDIR: options.tmpDir } : {}),
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

const hostCalls = () => (existsSync(hostLog) ? readFileSync(hostLog, 'utf-8') : '');
const awsCalls = () => (existsSync(awsLog) ? readFileSync(awsLog, 'utf-8') : '');
const addressCalls = () => (existsSync(addressLog) ? readFileSync(addressLog, 'utf-8') : '');
const ghCalls = () => (existsSync(ghLog) ? readFileSync(ghLog, 'utf-8') : '');
/** Every call that changes something outside this machine. */
const outwardChanges = () =>
  [hostCalls(), awsCalls(), addressCalls().split('\n').filter((l) => l.includes('--remove')).join('\n'),
    ghCalls()].join('');

describe('offboard-dev-tester refuses the wrong caller and the wrong subject', () => {
  it('refuses anything but the directly authenticated footbag-operator', () => {
    const r = run({ arn: 'arn:aws:sts::111122223333:assumed-role/FootbagDevTester/dave' });
    expect(r.status).toBe(1);
    expect(hostCalls()).toBe('');
    expect(awsCalls()).toBe('');
  });

  it('refuses to retire the shared account, which is the way back in', () => {
    const r = run({ args: ['--target', 'staging', '--account', 'footbag', '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/way back in/);
    expect(hostCalls()).toBe('');
  });

  it('refuses the administrative identity by name, even on a resumed run that skips the children', () => {
    // A resumed run from the last step reaches the workstation cleanup directly,
    // and footbag-operator is a credentials section this machine holds.
    workstationHeldIt();
    writeFileSync(awsCred, '[footbag-operator]\naws_access_key_id = placeholder\n', 'utf-8');
    const r = run({
      keepConfig: true,
      args: ['--target', 'staging', '--account', 'footbag-operator', '--from-step', '3', '--yes'],
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not the shape a named account takes/);
    expect(outwardChanges()).toBe('');
    expect(readFileSync(awsCred, 'utf-8')).toContain('[footbag-operator]');
  });

  it('refuses a name that is not a person\'s account shape', () => {
    const r = run({ args: ['--target', 'staging', '--account', 'jane', '--yes'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not the shape a named account takes/);
    expect(outwardChanges()).toBe('');
  });

  it('exits 2 on an unknown flag', () => {
    const r = run({ args: [...BASE, '--purge'] });
    expect(r.status).toBe(2);
  });

  it('takes only the three steps it has', () => {
    const r = run({ args: [...BASE, '--from-step', '4'] });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/takes 1 to 3/);
  });
});

describe('offboard-dev-tester on a maintainer\'s own machine', () => {
  it('removes everything of the named identity and leaves every administrative file byte for byte', () => {
    // The holder offboards themselves on the machine that holds footbag-operator,
    // both runtime chains sourced from it, the shared account's staging
    // password file and the alias stanzas. Each must come out exactly as it went in.
    writeFileSync(awsCred, `${OPERATOR_SECTION}\n${NAMED_CRED}`, 'utf-8');
    const namedProfile = `[profile FootbagDevTester]\nrole_arn = arn:aws:iam::111122223333:role/FootbagDevTester\nsource_profile = ${ACCOUNT}\nrole_session_name = ${ACCOUNT}\n`;
    writeFileSync(awsConfig, OPERATOR_PROFILES + namedProfile, 'utf-8');
    writeFileSync(sshConfig, blockFor(ACCOUNT) + ADMIN_STANZAS, 'utf-8');
    mkdirSync(join(workDir, 'AWS'), { recursive: true });
    writeFileSync(join(workDir, 'AWS', 'AWS_OPERATOR.txt'), ADMIN_FILES['AWS/AWS_OPERATOR.txt']);
    writeFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'their-password\n');
    mkdirSync(join(workDir, '.ssh'), { recursive: true });
    writeFileSync(namedKey, 'private');
    writeFileSync(`${namedKey}.pub`, 'ssh-ed25519 AAAA jane_doe\n');
    writeFileSync(`${namedKey}.onboarded`, 'SHA256:fixtureAcceptedPairFingerprint000000000000\n');

    const r = run({ keepConfig: true, param: '203.0.113.7/32' });
    expect(r.status, r.stderr).toBe(0);
    // The credentials file loses only the named section, which sat after the
    // administrator's commented header: the shape that once deleted it. The
    // blank line that separated the two goes with it, so the file is exactly
    // the administrator's again rather than growing a line per cycle.
    expect(readFileSync(awsCred, 'utf-8')).toBe(OPERATOR_SECTION);
    expect(readFileSync(awsConfig, 'utf-8')).toBe(OPERATOR_PROFILES);
    expect(readFileSync(sshConfig, 'utf-8')).toBe(ADMIN_STANZAS);
    expect(readFileSync(join(workDir, 'AWS', 'AWS_OPERATOR.txt'), 'utf-8')).toBe(ADMIN_FILES['AWS/AWS_OPERATOR.txt']);
    // Defect caught: an offboarding leaving the named password file behind, or
    // filing any other credential, such as a production password, which is
    // typed at the terminal and never filed.
    expect(existsSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'))).toBe(false);
    expect(readdirSync(join(workDir, 'AWS'))).toEqual(['AWS_OPERATOR.txt']);
    expect(existsSync(`${namedKey}.onboarded`), 'the acceptance marker goes with the pair').toBe(false);
    expect(r.stdout).toMatch(/acceptance marker: removed/);
  });
});

describe('offboard-dev-tester leaves repository access alone', () => {
  it('completes a full offboarding without ever calling the GitHub CLI', () => {
    // Repository access is granted and withdrawn separately; an offboarding that
    // reached GitHub would end access nobody asked it to end.
    workstationHeldIt();
    const r = run({ keepConfig: true, param: '203.0.113.7/32' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Done\./);
    expect(ghCalls()).toBe('');
  });
});

describe('offboard-dev-tester offboards the named identity this machine accepted, and cleans it', () => {
  it('offboards through the shared account, which the alias always connects as', () => {
    workstationHeldIt();
    const r = run({ keepConfig: true });
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls()).toContain(`--account ${ACCOUNT} --offboard`);
    expect(awsCalls()).toContain(`--offboard ${ACCOUNT}`);
  });

  it('leaves this machine carrying nothing of the offboarded identity', () => {
    workstationHeldIt();
    const r = run({ keepConfig: true });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(namedKey)).toBe(false);
    expect(existsSync(`${namedKey}.pub`)).toBe(false);
    expect(existsSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'))).toBe(false);
    expect(readFileSync(sshConfig, 'utf-8')).not.toContain(ACCOUNT);
    expect(readFileSync(awsCred, 'utf-8')).not.toContain(`[${ACCOUNT}]`);
    expect(readFileSync(awsConfig, 'utf-8')).not.toContain('FootbagDevTester');
    expect(readFileSync(awsConfig, 'utf-8')).not.toContain('footbag-staging-runtime');
  });

  it('leaves no copy of the SSH config behind in the temp directory', () => {
    // The rewritten config is staged in a temp file; one left behind is a copy
    // of the operator's SSH config, Match blocks included, outliving the run.
    workstationHeldIt();
    const tmpDir = join(workDir, 'tmp');
    mkdirSync(tmpDir);
    const r = run({ keepConfig: true, tmpDir });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(sshConfig, 'utf-8')).not.toContain(ACCOUNT);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it('lists a change to the SSH config it could not show before writing it', () => {
    // The operator owns the file, so the change is shown first; a diff that
    // failed was swallowed, and the file changed with nothing said at the end.
    workstationHeldIt();
    const r = run({ keepConfig: true, diffFails: true });
    expect(r.status, r.stderr).toBe(0);
    expect(closingReport(r.stderr)).toMatch(/could not be shown before it was written/);
  });

  it('shreds their key pair without unloading anything from the SSH agent', () => {
    // The pair may be a copy of the person's everyday key, and ssh-add -d
    // removes an identity by its public key, so it would take the everyday
    // original out of the agent too.
    workstationHeldIt();
    const r = run({ keepConfig: true });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(namedKey)).toBe(false);
    const log = join(workDir, 'ssh-add.log');
    expect(existsSync(log) ? readFileSync(log, 'utf-8') : '').not.toMatch(/(^|\s)-[a-zA-Z]*[dD]/m);
  });

  it('leaves footbag-operator and the alias stanza byte for byte, whatever else it removes', () => {
    workstationHeldIt();
    run({ keepConfig: true });
    expect(readFileSync(awsCred, 'utf-8')).toBe(OPERATOR_CRED);
    expect(readFileSync(awsConfig, 'utf-8')).toBe(OPERATOR_CONFIG);
    expect(readFileSync(sshConfig, 'utf-8')).toBe(stanza('footbag'));
  });

  it('reports every part already done on a second run, and changes nothing', () => {
    workstationHeldIt();
    run({ keepConfig: true });
    const configAfter = readFileSync(sshConfig, 'utf-8');
    const r = run({ keepConfig: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/nothing of jane_doe's is on this machine/);
    expect(readFileSync(sshConfig, 'utf-8')).toBe(configAfter);
  });

  it('removes nothing local when a host step fails, so a re-run still finds it all', () => {
    workstationHeldIt();
    const r = run({ keepConfig: true, hostExit: 1 });
    expect(r.status).toBe(1);
    expect(existsSync(namedKey)).toBe(true);
    expect(readFileSync(awsCred, 'utf-8')).toContain(`[${ACCOUNT}]`);
    expect(readFileSync(sshConfig, 'utf-8')).toBe(blockFor(ACCOUNT) + stanza('footbag'));
  });
});

describe('offboard-dev-tester never moves the default', () => {
  it('refuses, changing nothing, when the alias connects as anything but the shared account', () => {
    workstationHeldIt();
    writeFileSync(sshConfig, stanza(ACCOUNT, NAMED_LINE), 'utf-8');
    const before = readFileSync(sshConfig, 'utf-8');
    const r = run({ keepConfig: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connects as 'jane_doe', not the shared account/);
    expect(hostCalls()).toBe('');
    expect(awsCalls()).toBe('');
    expect(readFileSync(sshConfig, 'utf-8')).toBe(before);
    expect(existsSync(namedKey)).toBe(true);
  });
});

describe('offboard-dev-tester offboarding somebody else from your workstation', () => {
  it('retires them while the alias names the shared account', () => {
    const r = run({ aliasUser: 'footbag' });
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls()).toContain(`--account ${ACCOUNT}`);
  });

  it('leaves your own Match block and your own filed password alone', () => {
    // This machine's own named account has its block and password file here,
    // and neither is the departing person's.
    mkdirSync(join(workDir, 'AWS'), { recursive: true });
    writeFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'the-holders-password\n', 'utf-8');
    writeFileSync(sshConfig, blockFor('david_leberknight') + stanza('footbag'), 'utf-8');
    const before = readFileSync(sshConfig, 'utf-8');
    const r = run({ keepConfig: true });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(sshConfig, 'utf-8')).toBe(before);
    expect(readFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'utf-8')).toBe('the-holders-password\n');
    expect(r.stdout).toMatch(/nothing of jane_doe's is on this machine/);
  });

  it('keeps your own filed password even when something of theirs is on this machine', () => {
    // A stray copy of their key pair makes this machine one that held them, but
    // the one password file here belongs to the named account the Match block
    // connects as, which is yours.
    mkdirSync(join(workDir, 'AWS'), { recursive: true });
    writeFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'the-holders-password\n', 'utf-8');
    writeFileSync(sshConfig, blockFor('david_leberknight') + stanza('footbag'), 'utf-8');
    mkdirSync(join(workDir, '.ssh'), { recursive: true });
    writeFileSync(namedKey, 'private', 'utf-8');
    writeFileSync(`${namedKey}.pub`, 'ssh-ed25519 AAAA jane_doe\n', 'utf-8');
    const r = run({ keepConfig: true });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'utf-8')).toBe('the-holders-password\n');
    expect(r.stdout).toMatch(/left alone, because this machine's named account\s+is david_leberknight/);
    expect(existsSync(namedKey)).toBe(false);
  });

  // Root reads a file whatever its mode, so the unreadable config cannot be
  // made for a run as root and the case would prove nothing there.
  // skip-fails-in-ci: a runner that works as root fails here rather than
  // skipping the case unseen.
  if (process.getuid?.() === 0 && process.env.CI) {
    throw new Error('the unreadable-config case cannot run as root; run CI as an ordinary user');
  }
  it.skipIf(process.getuid?.() === 0)('lists an SSH config it cannot read in the closing report, and leaves the filed password alone', () => {
    // Defect caught: an unreadable config taken silently as "no named account
    // here", so the operator never learns which account this machine is, or a
    // filed password shredded on a guess.
    mkdirSync(join(workDir, 'AWS'), { recursive: true });
    writeFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'the-holders-password\n', 'utf-8');
    writeFileSync(sshConfig, blockFor(ACCOUNT) + stanza('footbag'), 'utf-8');
    chmodSync(sshConfig, 0o000);
    let r;
    try {
      r = run({ keepConfig: true });
    } finally {
      chmodSync(sshConfig, 0o600);
    }
    expect(r.status, r.stderr).toBe(0);
    expect(closingReport(r.stderr)).toMatch(/Warnings \(1\):\s+- could not read \S*ssh-config/);
    expect(readFileSync(join(workDir, 'AWS', 'DEV_TESTER_HOST.txt'), 'utf-8')).toBe('the-holders-password\n');
  });
});

describe('offboard-dev-tester ends the shell before the AWS identity', () => {
  it('runs the host child first and the AWS child after it', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls()).toContain('--offboard');
    expect(hostCalls()).toContain(`--account ${ACCOUNT}`);
    expect(awsCalls()).toContain(`--offboard ${ACCOUNT}`);
    expect(awsCalls()).toContain('--driven-by-offboard');
  });

  it('pre-accepts only the AWS confirmation; the host step always asks a person', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(awsCalls()).toContain('--yes');
    expect(hostCalls()).not.toContain('--yes');
  });

  it('does not touch the AWS identity when the host account failed', () => {
    const r = run({ hostExit: 1 });
    expect(r.status).toBe(1);
    expect(awsCalls()).toBe('');
    expect(r.stderr).toMatch(/Ending one half and reporting the other/);
  });

  it('says plainly what is left when the AWS half failed', () => {
    const r = run({ awsExit: 1 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/an AWS identity and\s+no shell/);
  });

  it('passes standard input to the host child untouched', () => {
    const credential = 'the-runners-own-sudo-password\n';
    run({ input: credential });
    expect(readFileSync(hostStdin, 'utf-8')).toBe(credential);
  });

  it('reports each half as proved by the half that ends it, with no login probe of its own', () => {
    // A login attempted from this workstation uses this machine's key, which
    // was never on the departing account, so it is refused whatever state that
    // account is in and proves nothing.
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/a login as .* is now refused/);
    expect(r.stdout).toMatch(/Each step proved its own outcome/);
  });
});

describe('offboard-dev-tester takes their address off the allow-list', () => {
  it('removes their own address parameter, and never touches the administrators\' list', () => {
    // The dev-and-tester path of the allow-list step never opens the values
    // file, so an administrator's entry cannot be removed by an offboarding,
    // even one sharing the address.
    const r = run({ param: '203.0.113.7/32' });
    expect(r.status, r.stderr).toBe(0);
    const calls = addressCalls();
    expect(calls).toBe(`--target staging --dev-tester ${ACCOUNT} --remove --yes\n`);
    expect(calls).not.toContain('--list-for');
    expect(r.stdout).toMatch(/203\.0\.113\.7\/32: jane_doe's own entry is gone/);
  });

  it('runs after the host and AWS halves', () => {
    // An address with no account behind it reaches a login prompt and nothing
    // more; the shell and the identity are what matter first.
    const r = run({ param: '203.0.113.7/32', hostExit: 1 });
    expect(r.status).toBe(1);
    expect(addressCalls()).toBe('');
  });

  it('says so by name when they have no address parameter', () => {
    const r = run({ param: null });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/jane_doe has no staging address parameter; nothing to remove/);
    expect(addressCalls()).toBe('');
  });

  it('fails, naming where to resume, when the parameter cannot be read', () => {
    // An unreadable parameter must not read as "nothing to remove".
    const r = run({ param: 'unreadable' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read jane_doe's staging address/);
    expect(r.stderr).toMatch(/--from-step 3/);
    expect(r.stdout).not.toMatch(/Done\./);
  });

  it('warns and asks before removing the address this machine connects from', () => {
    // Without an administrator entry also admitting it, the machine running the
    // offboard loses its own SSH to staging.
    const r = run({ param: '203.0.113.7/32', here: '203.0.113.7' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/this machine connects from 203\.0\.113\.7\/32, the address being removed/);
    expect(addressCalls()).toBe('');
    expect(r.stderr).toMatch(/--from-step 3/);
  });

  it('warns and asks when this machine connects from any address in their list, not only the first', () => {
    const r = run({ param: '198.51.100.250/32,203.0.113.7/32', here: '203.0.113.7' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/this machine connects from 203\.0\.113\.7\/32, the address being removed/);
    expect(addressCalls()).toBe('');
  });

  it('asks nothing when this machine\'s address only shares a prefix with one in their list', () => {
    // 203.0.113.7 sits inside the text of 203.0.113.70; a substring match would
    // stop an offboard for a machine that loses nothing.
    const r = run({ param: '203.0.113.70/32', here: '203.0.113.7' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/this machine connects from/);
  });

  it('asks nothing when this machine connects from somewhere else', () => {
    const r = run({ param: '203.0.113.7/32', here: '198.51.100.250' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/this machine connects from/);
  });

  it('lists, and goes on past, a failure to read this machine\'s own address', () => {
    // Swallowed, a failed checkip read skipped the check that this machine is
    // not cutting off its own SSH, and the run said nothing about it.
    const r = run({ param: '203.0.113.7/32', here: '' });
    expect(r.status, r.stderr).toBe(0);
    expect(addressCalls()).toContain('--remove');
    expect(closingReport(r.stderr)).toMatch(/could not read this machine's own address/);
  });

  it('lists the warning about this machine\'s own address in the closing report', () => {
    // Printed only above the typed prompt, the warning was gone from the end of
    // the run that refused.
    const r = run({ param: '203.0.113.7/32', here: '203.0.113.7' });
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toMatch(/this machine connects from 203\.0\.113\.7\/32/);
  });

  it('lists a warning a step reports in the one closing report', () => {
    // The host and AWS steps run directly, keeping the terminal for their typed
    // word; a step on the closing-report library lists its own problems here,
    // so the operator reads one list for the whole departure.
    const child = join(workDir, 'aws-child-on-library.sh');
    writeFileSync(
      child,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`,
        'cr_warn "fixture: an earlier revocation was left in place"',
        'cr_finish',
      ].join('\n'),
      { mode: 0o755 },
    );
    const r = run({ awsCmd: child });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr.split('Closing report').length - 1).toBe(1);
    expect(closingReport(r.stderr)).toContain('fixture: an earlier revocation was left in place');
  });

  it('fails, naming where to resume, when a removal is not proved', () => {
    const r = run({ param: '203.0.113.7/32', removeExit: 1 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/203\.0\.113\.7\/32 was not proved off the staging allow-list/);
    expect(r.stderr).toMatch(/--from-step 3/);
    expect(r.stdout).not.toMatch(/Done\./);
  });

  it('refuses production, where no dev-and-tester is ever onboarded, before anything changes', () => {
    // A production run would find nothing of theirs and then report nothing
    // else owed, leaving their staging account and allow-list entry standing.
    writeFileSync(sshConfig, stanza('footbag').replace('footbag-staging', 'footbag-production'), 'utf-8');
    const r = run({
      args: ['--target', 'production', '--account', ACCOUNT, '--yes'],
      param: '203.0.113.7/32',
      keepConfig: true,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/never onboarded onto production/);
    expect(r.stdout).not.toMatch(/Nothing else is owed/);
    expect(outwardChanges()).toBe('');
  });
});

describe('offboard-dev-tester retires a person who holds no AWS identity', () => {
  it('passes the AWS step when IAM says by name that no such user exists', () => {
    // A dev-and-tester's AWS half is delivered after their host account, so
    // somebody leaving in between has a shell and no IAM user. Stopping there
    // would strand the departure with nothing left to do.
    const r = run({ iamUser: 'absent' });
    expect(r.status, r.stderr).toBe(0);
    expect(awsCalls()).toBe('');
    expect(r.stdout).toMatch(/IAM has no user named jane_doe, so there is no AWS identity/);
  });

  it('fails rather than calling an unreadable answer an absent user', () => {
    const r = run({ iamUser: 'unreadable' });
    expect(r.status).toBe(1);
    expect(awsCalls()).toBe('');
    expect(r.stderr).toMatch(/could not read whether jane_doe has an IAM user/);
    expect(r.stderr).toMatch(/--from-step 2/);
  });
});

describe('offboard-dev-tester says what a departure still owes', () => {
  it('owes nothing further, and names no vault step, since nobody named has a vault entry', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Nothing else is owed/);
    expect(r.stdout).toMatch(/nobody named has a vault entry/);
    expect(r.stdout).not.toMatch(/Still owed/);
    expect(r.stdout).not.toMatch(/vault entries/);
  });

  it('discloses the chained runtime session no step reaches', () => {
    const r = run();
    expect(r.stdout).toMatch(/AWS ends a chained session within the hour/);
  });
});

describe('offboard-dev-tester resumes a run that stopped after the host step', () => {
  it('runs only the AWS step when told the host step is done', () => {
    const r = run({ args: [...BASE, '--from-step', '2'] });
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls()).toBe('');
    expect(awsCalls()).toContain(`--offboard ${ACCOUNT}`);
  });
});

describe('offboard-dev-tester claims only the steps it ran', () => {
  const resumed = (step: string, options: RunOptions = {}) =>
    run({ args: [...BASE, '--from-step', step], ...options });
  /** The closing report's two outcome lists. */
  const outcomes = (stderr: string) => {
    const [proven = '', unproven = ''] = (closingReport(stderr).split('Proven:')[1] ?? '').split('Not proven:');
    return { proven, unproven };
  };

  it('lists the host account and the AWS identity as not proved when it starts at step 3', () => {
    // Defect caught: a run that reached neither the host nor IAM told the
    // operator the departed person holds no shell and no AWS identity.
    const r = resumed('3', { param: '203.0.113.7/32' });
    expect(r.status, r.stderr).toBe(0);
    expect(hostCalls() + awsCalls()).toBe('');
    expect(r.stdout).not.toMatch(/holds no shell, their IAM user is inert/);
    expect(r.stdout).not.toMatch(/^Nothing else is owed/m);
    const { proven, unproven } = outcomes(r.stderr);
    expect(proven).toMatch(/address/);
    expect(proven).not.toMatch(/retired|host account|IAM user/);
    expect(unproven).toMatch(/step 1.*host account/);
    expect(unproven).toMatch(/step 2.*IAM user/);
  });

  it('lists only the host account as not proved when it starts at step 2', () => {
    const r = resumed('2');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/holds no shell, their IAM user is inert/);
    const { proven, unproven } = outcomes(r.stderr);
    expect(proven).toMatch(/IAM user/);
    expect(proven).not.toMatch(/host account/);
    expect(unproven).toMatch(/step 1.*host account/);
    expect(unproven).not.toMatch(/step 2/);
  });

  it('claims every step, and lists none as not proved, when it ran them all', () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/holds no shell, their IAM user is inert/);
    const { proven, unproven } = outcomes(r.stderr);
    expect(proven).toMatch(/steps 1 to 3/);
    expect(unproven).not.toMatch(/step [123]/);
  });

  it('does not call an earlier step retired when a resumed run then fails', () => {
    // The failure text is what the operator acts on: told the host account is
    // already retired, nobody goes back for it.
    const atAddress = resumed('3', { param: 'unreadable' });
    expect(atAddress.status).toBe(1);
    expect(atAddress.stderr).not.toMatch(/(ARE|IS) retired/);
    expect(atAddress.stderr).toMatch(/Steps 1 and 2 were not run/);

    const atIdentity = resumed('2', { awsExit: 1 });
    expect(atIdentity.status).toBe(1);
    expect(atIdentity.stderr).not.toMatch(/IS retired/);
    expect(atIdentity.stderr).toMatch(/Step 1 was not run/);
    expect(atIdentity.stderr).not.toMatch(/no shell/);
    expect(run({ awsExit: 1 }).stderr).toMatch(/holds an AWS identity and no shell/);

    const identityUnread = resumed('2', { iamUser: 'unreadable' });
    expect(identityUnread.status).toBe(1);
    expect(identityUnread.stderr).not.toMatch(/IS retired/);
    expect(identityUnread.stderr).toMatch(/Step 1 was not run/);

    // The two later stops of the address step: this machine's own address not
    // confirmed, and a removal that is not proved.
    for (const stop of [{ here: '203.0.113.7' }, { removeExit: 1 }]) {
      const r = resumed('3', { param: '203.0.113.7/32', ...stop });
      expect.soft(r.status, JSON.stringify(stop)).toBe(1);
      expect.soft(r.stderr, JSON.stringify(stop)).not.toMatch(/(ARE|IS) retired/);
      expect.soft(r.stderr, JSON.stringify(stop)).toMatch(/Steps 1 and 2 were not run/);
    }

    const afterIdentity = resumed('2', { param: 'unreadable' });
    expect(afterIdentity.stderr).toMatch(/The AWS identity IS retired/);
    expect(afterIdentity.stderr).toMatch(/Step 1 was not run/);

    const full = run({ param: 'unreadable' });
    expect(full.stderr).toMatch(/The host account and the AWS identity ARE retired/);
  });
});

/**
 * Every case above replaces both children with stubs, which is right for
 * testing the parent's sequencing and is exactly how offboarding was once broken
 * with nothing noticing: a stub accepted an argument vector the real child
 * refused. So these spawn the REAL children with the vectors the parent sends,
 * and assert only that the arguments are accepted, because everything after
 * that needs a host or an account.
 */
describe('offboard-dev-tester.sh — the real children accept what the parent sends them', () => {
  const HOST_CHILD = join(process.cwd(), 'scripts/provision-dev-tester-account.sh');
  const AWS_CHILD = join(process.cwd(), 'scripts/manage-dev-tester.sh');

  const spawnChild = (child: string, args: string[]) =>
    spawnSync('bash', [child, ...args], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: '',
      env: { ...process.env, ...NO_AWS_CREDENTIALS, HOME: workDir },
      ...SPAWN_GUARD,
    });

  it('the host child accepts a retirement with no full name, which is all the parent has', () => {
    const r = spawnChild(HOST_CHILD, ['--target', 'staging', '--account', ACCOUNT, '--offboard']);
    expect(r.stderr ?? '').not.toMatch(/--full-name is required/);
    expect(r.status).not.toBe(2);
  });

  it('the host child still demands the full name when it is creating an account', () => {
    // The guard is scoped, not removed. A creation writes the name into the
    // account's comment field, so an account nobody can attribute is still
    // refused.
    const r = spawnChild(HOST_CHILD, [
      '--target', 'staging', '--account', ACCOUNT, '--key-line', 'ssh-ed25519 AAAA test', '--sealed',
    ]);
    expect(r.status).toBe(2);
    expect(r.stderr ?? '').toMatch(/--full-name is required/);
  });

  it('the AWS child accepts the flag that says the parent is driving it', () => {
    const r = spawnChild(AWS_CHILD, ['--offboard', ACCOUNT, '--yes', '--driven-by-offboard']);
    expect(r.stderr ?? '').not.toMatch(/unknown argument/);
    expect(r.status).not.toBe(2);
  });
});
