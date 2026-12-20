/**
 * scripts/install-cwagent-staging.sh and install-cwagent-production.sh — the
 * refusals around retiring the monitoring publisher's access key.
 *
 * A rotation of this credential is three runs: mint the replacement alongside
 * the old key so metrics never stop, prove the new one is the one publishing,
 * then cut the predecessor. The last two were documented and had no code, so a
 * rotation ended with two live keys and retired nothing, which is the failure
 * the shared key library exists to close.
 *
 * The install half carries a credential to a host and belongs to an operator
 * with a real terminal; it is not exercised here. What is pinned is everything
 * that decides whether a live key changes state:
 *
 *   - minting and cutting are separate runs, and asking for both at once is
 *     refused rather than ordered arbitrarily;
 *   - a retirement reaches no host, so it does not fail on an unreachable one
 *     and leave the rotation stuck halfway;
 *   - a retirement is refused unless the three host metrics are bound and live,
 *     because a running agent proves nothing about which credential is
 *     publishing or whether the alarms are watching anything;
 *   - each environment's retirement proves that environment's own namespace;
 *   - deactivating and deleting each take a typed confirmation, and without a
 *     terminal to type it on the key is left alone.
 *
 * The aws CLI is stubbed through the scripts' own seams, so nothing here
 * reaches an account.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const INSTALLERS = [
  {
    environment: 'staging',
    script: 'scripts/install-cwagent-staging.sh',
    publisher: 'footbag-staging-cwagent-publisher',
    namespace: 'CWAgent/staging',
  },
  {
    environment: 'production',
    script: 'scripts/install-cwagent-production.sh',
    publisher: 'footbag-production-cwagent-publisher',
    namespace: 'CWAgent/production',
  },
] as const;

let stubDir: string;

beforeEach(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'footbag-test-cwagent-install-'));
});

/**
 * Runs an installer with its host sudo password the way each environment gives
 * it. Staging's is the redirected file's line on stdin. Production's is handed
 * on by a calling run, as the bootstrap hands it: piped, with the marker on the
 * one call; Node's own stdin for a child is a socket, so bash makes the pipe.
 * The credential rule reads which account the alias connects as, so a stand-in
 * `ssh` answers that the production alias connects as the shared account.
 */
function spawnWithPassword(script: string, environment: string, args: string[], env: NodeJS.ProcessEnv, stagingStdin = 'stub-sudo-pass\n') {
  const pathBin = join(stubDir, 'path-bin');
  mkdirSync(pathBin, { recursive: true });
  writeFileSync(join(pathBin, 'ssh'), [
    '#!/usr/bin/env bash',
    'if [[ "${1:-}" == "-G" ]]; then printf "user footbag\\nhostname 203.0.113.10\\n"; exit 0; fi',
    'echo "stand-in ssh: connections go through FOOTBAG_HOST_SSH_BIN" >&2; exit 99',
  ].join('\n'), { mode: 0o755 });
  const full = { ...env, PATH: `${pathBin}:${env.PATH ?? process.env.PATH ?? ''}` };
  const path = join(process.cwd(), script);
  return environment === 'production'
    ? spawnSync('bash', ['-c', 'printf "%s\\n" stub-sudo-pass | FOOTBAG_HOST_PASSWORD_HANDOFF=1 bash "$@"', '_', path, ...args], {
      cwd: process.cwd(), encoding: 'utf-8', env: full, ...SPAWN_GUARD,
    })
    : spawnSync('bash', [path, ...args], {
      cwd: process.cwd(), encoding: 'utf-8', input: stagingStdin, env: full, ...SPAWN_GUARD,
    });
}

/** A tool-version list whose agent pin is filled in. */
function pinnedManifest(sha = 'b'.repeat(64)): string {
  const p = join(stubDir, 'tool-versions.env');
  writeFileSync(p, [
    'CWAGENT_VERSION=1.300050.0b1',
    'CWAGENT_URL=https://example.test/amazon-cloudwatch-agent.rpm',
    `CWAGENT_SHA256=${sha}`,
  ].join('\n') + '\n');
  return p;
}

/**
 * An install up to the point where it would mint: a stand-in host that
 * confirms the environment and reports which publisher key it holds, and a
 * stand-in IAM listing the publisher's keys. Nothing reaches a terminal, so a
 * run that got past every check would stop at the vault prompt instead.
 */
function runInstall(script: string, environment: string, opts: { hostKey?: string; userKeys?: string; manifest?: string; args?: string[]; remoteExit?: number; remoteStderr?: string[]; stagingStdin?: string }) {
  const ssh = join(stubDir, 'ssh-host.sh');
  writeFileSync(ssh, [
    '#!/usr/bin/env bash',
    `echo "$*" >> "${join(stubDir, 'ssh.log')}"`,
    `cat >> "${join(stubDir, 'streams.log')}"`,
    'case "$*" in',
    `  *footbag-host-identity*) printf -- "---FOOTBAG-HOST-ENV---\\n${environment}\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n" ;;`,
    `  *footbag-host-key-id*) printf -- "---FOOTBAG-KEY-ID---\\n%s\\n---FOOTBAG-END---\\n" ${JSON.stringify(opts.hostKey ?? '')} ;;`,
    // Any other session is the root-side install, which prints what its half
    // marked and answers with the exit its outcome check would give.
    `  *) ${(opts.remoteStderr ?? []).map((l) => `echo ${JSON.stringify(l)} >&2;`).join(' ')} exit ${opts.remoteExit ?? 0} ;;`,
    'esac',
    'exit 0',
  ].join('\n'));
  chmodSync(ssh, 0o755);
  const aws = join(stubDir, 'iam-keys.sh');
  writeFileSync(aws, [
    '#!/usr/bin/env bash',
    `echo "$*" >> "${join(stubDir, 'calls.log')}"`,
    'case "$2" in',
    `  list-access-keys) case "$*" in *length*) echo ${(opts.userKeys ?? '').split(' ').filter(Boolean).length} ;; *) echo ${JSON.stringify(opts.userKeys ?? '')} ;; esac ;;`,
    'esac',
    'exit 0',
  ].join('\n'));
  chmodSync(aws, 0o755);
  const knownHosts = join(stubDir, 'known_hosts');
  writeFileSync(knownHosts, `footbag-${environment} ssh-ed25519 AAAAstub\n`, { mode: 0o600 });
  const r = spawnWithPassword(script, environment, opts.args ?? [], {
    ...process.env,
    ...NO_AWS_CREDENTIALS,
    ...awsIdentityStubEnv(stubDir),
    IAM_KEY_AWS_BIN: aws,
    FOOTBAG_HOST_SSH_BIN: ssh,
    FOOTBAG_KNOWN_HOSTS: knownHosts,
    FOOTBAG_TOOL_VERSIONS: opts.manifest ?? pinnedManifest(),
  }, opts.stagingStdin);
  return { status: r.status, stderr: r.stderr ?? '', stdout: r.stdout ?? '' };
}

describe.each(INSTALLERS)('$script — the pinned agent package and a rebuilt host', ({ environment, script, publisher }) => {
  it('refuses a placeholder pin before reaching any host or minting anything', () => {
    // Defect caught: the agent is installed from whatever the publisher serves
    // that day, unchecked, because nobody filled the digest in.
    const r = runInstall(script, environment, { manifest: pinnedManifest('REPLACE_WITH_SHA256_OF_amazon-cloudwatch-agent.rpm') });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/CWAGENT_SHA256 .* still a placeholder/);
    expect(existsSync(join(stubDir, 'ssh.log'))).toBe(false);
    expect(existsSync(join(stubDir, 'calls.log'))).toBe(false);
  });

  it('on a host holding none of the publisher\'s keys, names the rotation and the keys to retire', () => {
    // Defect caught: a rebuilt host is told only that the publisher "already
    // holds 1 access key", which reads as already in service, and the dead
    // host's key is never retired.
    const r = runInstall(script, environment, { hostKey: '', userKeys: 'AKIAEXAMPLEEXAMPLE02' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(new RegExp(`REFUSING: ${publisher} already holds an access key, and this host holds none of them`));
    expect(r.stderr).toMatch(new RegExp(`bash ${script.replace(/\./g, '\\.')} --rotate`));
    expect(r.stderr).toMatch(/--retire AKIAEXAMPLEEXAMPLE02/);
    if (environment === 'production') {
      // Defect caught: production's rotation and retirement named with a
      // credential redirect, which production's installer no longer reads.
      expect(r.stderr).toMatch(/^ {12}bash scripts\/install-cwagent-production\.sh --rotate$/m);
      expect(r.stderr).toMatch(/^ {12}bash scripts\/install-cwagent-production\.sh --retire AKIAEXAMPLEEXAMPLE02$/m);
    }
    expect(r.stderr).toMatch(/--delete AKIAEXAMPLEEXAMPLE02/);
    expect(readFileSync(join(stubDir, 'calls.log'), 'utf-8')).not.toMatch(/create-access-key/);
    // The bootstrap mints no key, so pointing the operator at it would leave
    // them re-running a step that stops on the same host; the route that
    // avoids the state is the replacement, which carries the keys.
    expect(r.stderr).not.toMatch(/bootstrap-host\.sh --target \w+ runs/);
    expect(r.stderr).toMatch(new RegExp(`bootstrap-host\\.sh --target ${environment} --replace-instance`));
  });

  it('upgrades the agent keeping the key the host holds, minting nothing and sending no key', () => {
    // Defect caught: moving the agent's pinned version could only be done by a
    // rotation, which mints a key for a package change and leaves a second live
    // key behind it.
    const r = runInstall(script, environment, { hostKey: 'AKIAEXAMPLEEXAMPLE01', userKeys: 'AKIAEXAMPLEEXAMPLE01', args: ['--upgrade'] });
    expect(r.status, r.stderr).toBe(0);
    const streams = readFileSync(join(stubDir, 'streams.log'), 'utf-8');
    expect(streams).toMatch(/^CWAGENT_KEEP_CREDENTIALS=1$/m);
    expect(streams).not.toMatch(/^CWAGENT_(AKID|SAK)=/m);
    expect(readFileSync(join(stubDir, 'calls.log'), 'utf-8')).not.toMatch(/create-access-key/);
    expect(r.stdout).toContain('translated its config and is running');
    expect(r.stdout).toContain('Publishing is not yet proven');
    if (environment === 'production') {
      // Defect caught: production's upgrade, as the bootstrap runs it with the
      // password handed on, asking at the terminal again or sending the host
      // something other than the one handed-on line.
      expect(r.stderr).toContain('credential: handed on by the calling run');
      expect(streams.split('\n').filter((l) => l === 'stub-sudo-pass').length).toBeGreaterThan(0);
    }
  });

  // Defect caught: the wrapper's closing line claimed the agent was upgraded
  // whatever the host-side half concluded, so an agent that never started was
  // reported done.
  it('reports failure, with no success line, when the host-side install fails its outcome check', () => {
    const r = runInstall(script, environment, { hostKey: 'AKIAEXAMPLEEXAMPLE01', userKeys: 'AKIAEXAMPLEEXAMPLE01', args: ['--upgrade'], remoteExit: 1 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('FAILED: the agent on');
    expect(r.stdout).not.toContain('translated its config and is running');
  });

  // The marked lines the host half prints for this run's report; the shape is
  // the one scripts/lib/closing-report-remote.sh writes.
  const HOST_ERROR = '---FOOTBAG-PROBLEM--- ERROR agent log: 2026/11/01 01:34:42 E! cloudwatch: refused the write';
  const HOST_WARNING = '---FOOTBAG-PROBLEM--- WARN the instance metadata service did not answer';

  /** The closing report: everything from its heading to the end of stderr. */
  function closingReport(stderr: string): string {
    const at = stderr.lastIndexOf('Closing report');
    return at < 0 ? '' : stderr.slice(at);
  }

  // Defect caught: the operator's run read only the host half's exit, so an
  // error the half met was printed on the host's stream and never listed in the
  // operator's closing report, and a half that exited zero over it passed.
  it('lists an error the host half marked in its own closing report and fails, even when the half exited zero', () => {
    const r = runInstall(script, environment, {
      hostKey: 'AKIAEXAMPLEEXAMPLE01', userKeys: 'AKIAEXAMPLEEXAMPLE01', args: ['--upgrade'],
      remoteStderr: [HOST_ERROR], remoteExit: 0,
    });
    expect(r.status).not.toBe(0);
    expect(closingReport(r.stderr)).toContain(`agent install on footbag-${environment}: agent log: 2026/11/01 01:34:42 E! cloudwatch: refused the write`);
    expect(r.stdout).not.toContain('translated its config and is running');
  });

  // The passing side: a warning the half marked is listed and does not fail it.
  it('lists a warning the host half marked and still passes', () => {
    const r = runInstall(script, environment, {
      hostKey: 'AKIAEXAMPLEEXAMPLE01', userKeys: 'AKIAEXAMPLEEXAMPLE01', args: ['--upgrade'],
      remoteStderr: [HOST_WARNING],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(closingReport(r.stderr)).toContain(`agent install on footbag-${environment}: the instance metadata service did not answer`);
    expect(r.stdout).toContain('translated its config and is running');
  });

  // Defect caught: the half arrives on the host without the functions it marks
  // its problems with, so its first warning ends the install as an unknown
  // command.
  it('sends the remote report library ahead of the half on the install stream', () => {
    runInstall(script, environment, { hostKey: 'AKIAEXAMPLEEXAMPLE01', userKeys: 'AKIAEXAMPLEEXAMPLE01', args: ['--upgrade'] });
    const streams = readFileSync(join(stubDir, 'streams.log'), 'utf-8');
    const lib = streams.indexOf('\ncrr_warn() {');
    const half = streams.indexOf('# Root-side body of scripts/install-cwagent-staging.sh.');
    expect(lib, 'the report library never travelled').toBeGreaterThan(-1);
    expect(half, 'the remote half never travelled').toBeGreaterThan(-1);
    expect(lib).toBeLessThan(half);
  });

  it('refuses an upgrade on a host that holds none of the publisher\'s keys', () => {
    // The bound of the upgrade: a host with no working key restarted onto it
    // would publish nothing.
    const r = runInstall(script, environment, { hostKey: '', userKeys: '', args: ['--upgrade'] });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--upgrade keeps the key the host holds/);
    // Defect caught: production's fix printed with a credential redirect, or
    // an empty one, when production's installer asks at the terminal.
    if (environment === 'production') {
      expect(r.stderr).toMatch(/^ +bash scripts\/install-cwagent-production\.sh --rotate$/m);
    }
    expect(existsSync(join(stubDir, 'streams.log')) ? readFileSync(join(stubDir, 'streams.log'), 'utf-8') : '').not.toMatch(/CWAGENT_KEEP_CREDENTIALS/);
  });

  it('on a host already holding the publisher\'s key, leaves the refusal to the library\'s in-service message', () => {
    // The passing side of the rebuild check: a host whose key is in service is
    // not a rebuild, and is not sent off to rotate.
    const r = runInstall(script, environment, { hostKey: 'AKIAEXAMPLEEXAMPLE01', userKeys: 'AKIAEXAMPLEEXAMPLE01' });
    expect(r.status).toBe(1);
    expect(r.stderr).not.toMatch(/this host holds none of them/);
    expect(r.stderr).toMatch(/already holds 1 access key\(s\)/);
  });
});

afterEach(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

/**
 * One stub serving both seams, because both scripts reach the same binary: the
 * verification child asks CloudWatch for datapoints and the key library asks
 * IAM for the key list. `datapoints` is what every metric query returns, so a
 * zero is the whole-estate "nothing is arriving" case the retirement must
 * refuse on.
 */
function awsStub(opts: { datapoints?: string; keyRows?: string } = {}): string {
  const datapoints = opts.datapoints ?? '3';
  const keyRows = opts.keyRows ?? 'AKIAOLD\\tActive\\nAKIANEW\\tActive\\n';
  const path = join(stubDir, 'aws-stub.sh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${join(stubDir, 'calls.log')}"`,
      'case "$2" in',
      `  get-metric-statistics) echo "${datapoints}";;`,
      '  describe-alarms) echo 3;;',
      // The key and its status for the library's listing; the ids alone for a
      // listing that asks only for them.
      `  list-access-keys) case "$*" in *"[AccessKeyId,Status]"*) printf '%b' "${keyRows}";; *) printf '%b' "${keyRows}" | cut -f1;; esac;;`,
      '  update-access-key) exit 0;;',
      '  delete-access-key) exit 0;;',
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * A retirement asks the host which key its agent holds, so the run carries the
 * password and reaches a stand-in host that confirms the environment and
 * answers with `hostKey`; every session it is sent is recorded.
 */
function run(script: string, args: string[], stubOpts: Parameters<typeof awsStub>[0] & { hostKey?: string; stagingStdin?: string } = {}) {
  const stub = awsStub(stubOpts);
  const environment = script.includes('production') ? 'production' : 'staging';
  const ssh = join(stubDir, 'ssh-host.sh');
  writeFileSync(ssh, [
    '#!/usr/bin/env bash',
    `echo "$*" >> "${join(stubDir, 'ssh.log')}"`,
    'cat >/dev/null',
    'case "$*" in',
    `  *footbag-host-identity*) printf -- "---FOOTBAG-HOST-ENV---\\n${environment}\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n" ;;`,
    `  *footbag-host-key-id*) printf -- "---FOOTBAG-KEY-ID---\\n%s\\n---FOOTBAG-END---\\n" ${JSON.stringify(stubOpts.hostKey ?? 'AKIANEW')} ;;`,
    'esac',
    'exit 0',
  ].join('\n'));
  chmodSync(ssh, 0o755);
  const knownHosts = join(stubDir, 'known_hosts');
  writeFileSync(knownHosts, `footbag-${environment} ssh-ed25519 AAAAstub\n`, { mode: 0o600 });
  const result = spawnWithPassword(script, environment, args, {
    ...process.env,
    ...NO_AWS_CREDENTIALS,
    // The run settles and proves its operator identity before it mints a key.
    ...awsIdentityStubEnv(stubDir),
    IAM_KEY_AWS_BIN: stub,
    CWAGENT_VERIFY_AWS_BIN: stub,
    FOOTBAG_HOST_SSH_BIN: ssh,
    FOOTBAG_KNOWN_HOSTS: knownHosts,
  }, stubOpts.stagingStdin);
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function calls(): string[] {
  const log = join(stubDir, 'calls.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf-8').trim().split('\n');
}

describe.each(INSTALLERS)(
  '$script — retirement guards',
  ({ environment, script, publisher, namespace }) => {
    it('refuses an unknown argument rather than ignoring it', () => {
      const r = run(script, ['--retire', 'AKIAOLD', '--nope']);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("unknown argument '--nope'");
    });

    it('refuses --retire with no key id', () => {
      const r = run(script, ['--retire']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--retire requires the key id/);
    });

    it('refuses --delete with no key id', () => {
      const r = run(script, ['--delete']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--delete requires the key id/);
    });

    it('refuses to mint and cut in one run', () => {
      // The window between them is the point: the old key stays active so
      // metrics never stop, and the operator watches before cutting it.
      const r = run(script, ['--rotate', '--retire', 'AKIAOLD']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/separate/);
    });

    it('asks the host only which key it holds on a retirement, and installs nothing', () => {
      // The one question the retirement needs from the host; the install half
      // never travels on a retirement.
      run(script, ['--retire', 'AKIAOLD'], { datapoints: '0' });
      const sessions = readFileSync(join(stubDir, 'ssh.log'), 'utf-8');
      expect(sessions).toMatch(/footbag-host-key-id/);
      expect(sessions.split('\n').filter(Boolean).every((s) => /footbag-host-(key-id|identity)/.test(s))).toBe(true);
    });

    it('refuses to retire the key the agent on the host publishes with, before any proof', () => {
      // Defect caught: metrics arriving prove some key publishes, not which, so
      // a retirement naming the host's own key passed the proof and stopped the
      // host's metrics.
      const r = run(script, ['--retire', 'AKIANEW'], { hostKey: 'AKIANEW' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/AKIANEW is the key the agent on footbag-.* publishes with/);
      expect(calls().join('\n')).not.toMatch(/get-metric-statistics|update-access-key/);
    });

    it('retires one of two keys without the metrics proof when the host holds neither', () => {
      // Defect caught: a publisher holding the two keys IAM allows while the host
      // held neither could never be rotated, and the retirement that would free
      // a slot demanded metrics no key on this host could be publishing.
      const r = run(script, ['--retire', 'AKIAOLD'], { hostKey: '', datapoints: '0' });
      expect(r.stdout).toMatch(/holds two keys and footbag-.* holds neither/);
      expect(calls().join('\n')).not.toMatch(/get-metric-statistics/);
      expect(r.stderr).toMatch(/no terminal to confirm on/);
    });

    it('refuses to retire while the host metrics are not arriving', () => {
      const r = run(script, ['--retire', 'AKIAOLD'], { datapoints: '0' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/Nothing retired/);
      // Refused before any key changed state. The key list is read first, to
      // tell the two-keys-neither-on-the-host case apart, and nothing more.
      expect(calls().join('\n')).not.toMatch(/(update|delete|create)-access-key/);
    });

    it(`proves ${environment}'s own metric namespace before retiring`, () => {
      // The agent publishes no instance dimension, so the namespace is the only
      // thing separating one environment's numbers from the other's. Proving
      // the wrong one would retire a production key on staging's evidence.
      run(script, ['--retire', 'AKIAOLD'], { datapoints: '0' });
      const queried = calls().filter((c) => c.includes('get-metric-statistics'));
      expect(queried.length).toBeGreaterThan(0);
      expect(queried.every((c) => c.includes(`--namespace ${namespace} `))).toBe(true);
    });

    it('leaves the key alone when there is no terminal to confirm on', () => {
      const r = run(script, ['--retire', 'AKIAOLD']);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/no terminal to confirm on/);
      expect(calls().join('\n')).not.toMatch(/update-access-key/);
    });

    it('takes a typed confirmation before deleting, and deletes nothing without one', () => {
      const r = run(script, ['--delete', 'AKIAOLD']);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/no terminal to confirm on/);
      expect(calls().join('\n')).not.toMatch(/delete-access-key/);
    });

    it('names the publisher user it would act on, not a generic identity', () => {
      const r = run(script, ['--delete', 'AKIAOLD']);
      expect(r.stdout).toContain(publisher);
    });

    it('offers the retirement flags in its own usage text', () => {
      // The vault entry this script writes tells the operator to rotate with
      // these flags. A flag named in a credential record and absent from the
      // script is how a documented rotation stops halfway.
      const r = run(script, ['--help']);
      expect(r.stdout).toMatch(/--retire <id>/);
      expect(r.stdout).toMatch(/--delete <id>/);
    });
  },
);

describe('scripts/install-cwagent-staging.sh — the redirected password line', () => {
  const STAGING = 'scripts/install-cwagent-staging.sh';
  const HELD = { hostKey: 'AKIAEXAMPLEEXAMPLE01', userKeys: 'AKIAEXAMPLEEXAMPLE01', args: ['--upgrade'] };

  it('accepts one with no line break after it, on an install and on a retirement', () => {
    // Defect caught: a correct credential file an editor saved without its
    // final line break ending the run before any check, with no word about why.
    const install = runInstall(STAGING, 'staging', { ...HELD, stagingStdin: 'stub-sudo-pass' });
    expect(install.status, install.stderr).toBe(0);
    expect(readFileSync(join(stubDir, 'streams.log'), 'utf-8')).toMatch(/^stub-sudo-pass$/m);
    const retire = run(STAGING, ['--retire', 'AKIANEW'], { hostKey: 'AKIANEW', stagingStdin: 'stub-sudo-pass' });
    expect(retire.stderr).toMatch(/AKIANEW is the key the agent on footbag-staging publishes with/);
  });

  it('refuses an empty one before reaching the host, naming the command to run again', () => {
    const install = runInstall(STAGING, 'staging', { ...HELD, stagingStdin: '' });
    expect(install.status).toBe(1);
    expect(install.stderr).toContain(`Run via: < ~/AWS/AWS_OPERATOR.txt bash ${STAGING} --upgrade\n`);
    const retire = run(STAGING, ['--retire', 'AKIAOLD'], { stagingStdin: '' });
    expect(retire.status).toBe(1);
    expect(retire.stderr).toContain(`Run via: < ~/AWS/AWS_OPERATOR.txt bash ${STAGING} --retire AKIAOLD\n`);
    expect(existsSync(join(stubDir, 'ssh.log'))).toBe(false);
  });
});

/**
 * The install itself, end to end against stand-ins, for one property: of the
 * credential file redirected into the run, only the first line ever reaches a
 * host. Sudo consumes exactly one line and the remote bash executes everything
 * after it as root, so a second line in that file (a note, another credential)
 * forwarded down the pipe runs as a root command on the host.
 *
 * The run mints the key and shows it for vaulting on a terminal, which is the
 * real operator configuration, so it runs under a pseudo-terminal: standard
 * output and error are the terminal, the vault prompt is answered on it, and
 * standard input stays the credential file. The ssh client is the shared
 * library's announced stand-in, which records every session's stream and
 * answers the host's identity question.
 */
describe.each(INSTALLERS)('$script — the credential file reaches the host one line at a time', ({ environment, script }) => {
  it('sends only the password line of a three-line credential file, to every session', () => {
    const sessions = join(stubDir, 'sessions');
    const ssh = join(stubDir, 'ssh-stand-in.sh');
    writeFileSync(
      ssh,
      [
        '#!/usr/bin/env bash',
        `mkdir -p ${JSON.stringify(sessions)}`,
        `f="$(mktemp ${JSON.stringify(join(sessions, 'session.XXXXXX'))})"`,
        'cat > "$f"',
        'case "$*" in *footbag-host-identity*)',
        `  printf -- "---FOOTBAG-HOST-ENV---\\n${environment}\\n---FOOTBAG-HOST-URL---\\n\\n---FOOTBAG-END---\\n"`,
        'esac',
        'case "$*" in *footbag-host-key-id*)',
        '  printf -- "---FOOTBAG-KEY-ID---\\n\\n---FOOTBAG-END---\\n"',
        'esac',
        'exit 0',
      ].join('\n'),
    );
    chmodSync(ssh, 0o755);

    const aws = join(stubDir, 'iam-stand-in.sh');
    writeFileSync(
      aws,
      [
        '#!/usr/bin/env bash',
        'case "$2" in',
        // The count, for the shared library; the ids (none), for the rebuild check.
        '  list-access-keys) case "$*" in *length*) echo 0 ;; *) echo ;; esac ;;',
        "  create-access-key) printf 'AKIAFIXTUREMINTED001\\tstub-secret-not-real\\n' ;;",
        'esac',
        'exit 0',
      ].join('\n'),
    );
    chmodSync(aws, 0o755);

    const knownHosts = join(stubDir, 'known_hosts');
    writeFileSync(knownHosts, `footbag-${environment} ssh-ed25519 AAAAstub\n`, { mode: 0o600 });
    const cred = join(stubDir, 'credential.txt');
    writeFileSync(cred, 'stub-sudo-pass\nSECOND-LINE-MARKER\nTHIRD-LINE-MARKER\n', { mode: 0o600 });

    // On staging standard input is the credential file; the controlling
    // terminal, standard output and standard error are a pseudo-terminal that
    // answers the vault prompt when it is asked. Production has no file: its
    // password is typed at that terminal first, as an operator runs it, and
    // the credential rule's alias lookup is answered by a stand-in `ssh`.
    const prod = environment === 'production';
    const pathBin = join(stubDir, 'path-bin');
    mkdirSync(pathBin, { recursive: true });
    writeFileSync(join(pathBin, 'ssh'), [
      '#!/usr/bin/env bash',
      'if [[ "${1:-}" == "-G" ]]; then printf "user footbag\\nhostname 203.0.113.10\\n"; exit 0; fi',
      'exit 99',
    ].join('\n'), { mode: 0o755 });
    const bare = `bash ${JSON.stringify(join(process.cwd(), script))}`;
    const r = spawnAtTerminal(
      prod ? bare : `${bare} < ${JSON.stringify(cred)}`,
      {
        cwd: process.cwd(),
        typed: prod ? 'stub-sudo-pass\nVAULTED\n' : 'VAULTED\n',
        env: {
          ...process.env,
          ...NO_AWS_CREDENTIALS,
          ...awsIdentityStubEnv(stubDir),
          PATH: `${pathBin}:${process.env.PATH ?? ''}`,
          IAM_KEY_AWS_BIN: aws,
          FOOTBAG_HOST_SSH_BIN: ssh,
          FOOTBAG_KNOWN_HOSTS: knownHosts,
          FOOTBAG_TOOL_VERSIONS: pinnedManifest(),
        },
      },
    );
    expect(r.status, r.stdout).toBe(0);
    if (prod) {
      // Defect caught: production's installer reading its password off stdin,
      // which no longer carries it, or asking for it more than once.
      expect(r.stdout.split('Host sudo password for footbag-production: ').length - 1, r.stdout).toBe(1);
      expect(r.stdout).toContain('credential: typed at the terminal');
    }

    const streams = readdirSync(sessions).map((f) => readFileSync(join(sessions, f), 'utf-8'));
    // Three sessions: the host's identity, the key it holds, then the install
    // carrying the key and the pinned package.
    expect(streams).toHaveLength(3);
    expect(streams.some((s) => s.includes('CWAGENT_AKID=AKIAFIXTUREMINTED001'))).toBe(true);
    const install = streams.find((s) => s.includes('CWAGENT_AKID='))!;
    expect(install).toMatch(new RegExp(`^CWAGENT_SHA256=${'b'.repeat(64)}$`, 'm'));
    expect(install).toMatch(/^CWAGENT_VERSION=1\.300050\.0b1$/m);
    for (const s of streams) {
      expect(s.split('\n')[0]).toBe('stub-sudo-pass');
      expect(s).not.toContain('SECOND-LINE-MARKER');
      expect(s).not.toContain('THIRD-LINE-MARKER');
    }
  });
});
