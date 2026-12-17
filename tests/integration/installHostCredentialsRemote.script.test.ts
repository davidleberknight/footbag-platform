/**
 * scripts/internal/install-host-credentials-remote.sh, the root-side body that
 * writes the application's long-lived access key onto a deployed host.
 *
 * The body takes its inputs as shell variables, so it runs here directly. It
 * acts on fixed host paths as root, so the system tools it calls are stand-ins
 * on PATH: `install` records the mode, group and destination it was asked for
 * and copies the content; `getent` and `groupadd` model the host's group
 * database; `aws` answers the identity proofs the body makes after writing;
 * `sleep` returns at once, so a proof retried for a minute on a host takes no
 * time here. The body's one assignment of /root/.aws is pointed at the case
 * directory, which may hold the files a host had before the run, and the
 * install log names the host path again. Each stand-in records its own
 * argument list, which is how the suite sees that the secret never reached one.
 *
 * `getent group` answers in the group(5) line shape (name:password:gid:members),
 * which is the documented format, not a captured sample.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REMOTE_HALF = path.resolve(__dirname, '..', '..', 'scripts', 'internal', 'install-host-credentials-remote.sh');
const REMOTE_REPORT_LIB = path.resolve(__dirname, '..', '..', 'scripts', 'lib', 'closing-report-remote.sh');
const PROBLEM = '---FOOTBAG-PROBLEM---';

/**
 * The marker read's answers. The two errors are the AWS CLI's documented
 * "An error occurred (<Code>) when calling the <Operation> operation" shape,
 * with the service's error codes for a missing parameter and a refused call.
 */
function markerAnswer(kind: 'false' | 'not-found' | 'denied'): string {
  if (kind === 'false') return 'echo false';
  const code = kind === 'not-found' ? 'ParameterNotFound' : 'AccessDeniedException';
  return `echo "An error occurred (${code}) when calling the GetParameter operation: stub" >&2; exit 254`;
}

const AKID = 'AKIAIOSFODNN7EXAMPLE';
const SAK = 'secret-value-not-real';
const ACCOUNT = '123456789012';

let root: string;
let caseCount = 0;

beforeAll(() => {
  root = createScratchDir('install-host-credentials-remote');
});
afterAll(() => removeScratch(root));

function writeExec(file: string, lines: string[]) {
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o755 });
}

interface CaseOpts {
  /** gid the host's awscreds group already has; absent means no such group. */
  groupGid?: string;
  /** A profile whose identity proof fails. */
  failProfile?: string;
  /** Fail only the first this-many identity proofs of failProfile; absent means every one. */
  failFirst?: number;
  /** The files the host held before this run, by name under /root/.aws. */
  previous?: { credentials?: string; config?: string };
  /** What the go-live marker read answers: its value, or the client's error. */
  marker?: 'false' | 'not-found' | 'denied';
  /** Overrides for the assignments the wrapper emits. */
  vars?: Record<string, string>;
}

function runBody(opts: CaseOpts = {}) {
  const dir = path.join(root, `case-${++caseCount}`);
  const bin = path.join(dir, 'bin');
  const dest = path.join(dir, 'root-aws');
  const tmp = path.join(dir, 'tmp');
  const argvLog = path.join(dir, 'argv.log');
  const installLog = path.join(dir, 'install.log');
  const gidFile = path.join(dir, 'gid');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(tmp);
  if (opts.groupGid !== undefined) fs.writeFileSync(gidFile, opts.groupGid);
  if (opts.previous) {
    fs.mkdirSync(dest, { recursive: true });
    for (const [name, body] of Object.entries(opts.previous)) {
      if (body !== undefined) fs.writeFileSync(path.join(dest, name), body);
    }
  }
  const proofCount = path.join(dir, 'proofs');

  const log = `printf '%s %s\\n' "$(basename "$0")" "$*" >> ${JSON.stringify(argvLog)}`;
  writeExec(path.join(bin, 'getent'), [
    '#!/usr/bin/env bash',
    log,
    `[[ -f ${JSON.stringify(gidFile)} ]] || exit 2`,
    `printf '%s:x:%s:\\n' "$2" "$(cat ${JSON.stringify(gidFile)})"`,
  ]);
  writeExec(path.join(bin, 'groupadd'), [
    '#!/usr/bin/env bash',
    log,
    // groupadd --gid N NAME
    `printf '%s' "$2" > ${JSON.stringify(gidFile)}`,
  ]);
  writeExec(path.join(bin, 'install'), [
    '#!/usr/bin/env bash',
    log,
    'mode=""; group=""; dir=0; args=()',
    'while [[ $# -gt 0 ]]; do',
    '  case "$1" in',
    '    -d) dir=1; shift ;;',
    '    -m) mode="$2"; shift 2 ;;',
    '    -o) shift 2 ;;',
    '    -g) group="$2"; shift 2 ;;',
    '    *) args+=("$1"); shift ;;',
    '  esac',
    'done',
    `mkdir -p ${JSON.stringify(dest)}`,
    // Logged under the host's own path, which is what the body was written for.
    `host() { local p="$1"; printf '%s' "/root/.aws\${p#${dest}}"; }`,
    'if [[ "$dir" == 1 ]]; then',
    `  printf 'dir %s %s %s\\n' "$mode" "$group" "$(host "\${args[0]}")" >> ${JSON.stringify(installLog)}`,
    'else',
    `  cp "\${args[0]}" ${JSON.stringify(dest)}/"$(basename "\${args[1]}")"`,
    `  printf 'file %s %s %s\\n' "$mode" "$group" "$(host "\${args[1]}")" >> ${JSON.stringify(installLog)}`,
    'fi',
  ]);
  writeExec(path.join(bin, 'aws'), [
    '#!/usr/bin/env bash',
    log,
    'profile=""; prev=""',
    'for a in "$@"; do [[ "$prev" == "--profile" ]] && profile="$a"; prev="$a"; done',
    'profile="${profile:-$AWS_PROFILE}"',
    'if [[ "$1 $2" == "sts get-caller-identity" ]]; then',
    `  n=$(( $(cat ${JSON.stringify(proofCount)} 2>/dev/null || echo 0) + 1 )); echo "$n" > ${JSON.stringify(proofCount)}`,
    `  if [[ -n "${opts.failProfile ?? ''}" && "$profile" == "${opts.failProfile ?? ''}" ]] && (( ${opts.failFirst ?? -1} < 0 || n <= ${opts.failFirst ?? -1} )); then`,
    '    echo "An error occurred (AccessDenied) when calling the AssumeRole operation" >&2; exit 254',
    '  fi',
    'fi',
    'case "$1 $2" in',
    `  "sts get-caller-identity") echo "arn:aws:sts::${ACCOUNT}:assumed-role/$profile/x" ;;`,
    `  "ssm get-parameter") ${markerAnswer(opts.marker ?? 'false')} ;;`,
    'esac',
  ]);
  writeExec(path.join(bin, 'sleep'), ['#!/usr/bin/env bash', log]);

  // The caller sends the remote report helper ahead of the body on one stream,
  // so the body runs here the same way: the two files as one script.
  const stream = path.join(dir, 'stream.sh');
  const half = fs.readFileSync(REMOTE_HALF, 'utf8');
  const hostDir = 'AWS_DIR="/root/.aws"';
  if (!half.includes(hostDir)) throw new Error(`the body no longer assigns ${hostDir} in one place`);
  fs.writeFileSync(
    stream,
    `${fs.readFileSync(REMOTE_REPORT_LIB, 'utf8')}\n${half.replace(hostDir, `AWS_DIR=${JSON.stringify(dest)}`)}`,
  );
  const res = spawnSync('bash', [stream], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      TMPDIR: tmp,
      AKID,
      SAK,
      ACCOUNT_ID: ACCOUNT,
      TARGET_ENV: 'staging',
      AWS_REGION_VAL: 'us-east-1',
      ...opts.vars,
    },
    ...SPAWN_GUARD,
  });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  return {
    ...res,
    argv: read(argvLog),
    installs: read(installLog).split('\n').filter(Boolean),
    credentials: read(path.join(dest, 'credentials')),
    config: read(path.join(dest, 'config')),
    tmpLeft: fs.readdirSync(tmp),
  };
}

describe('install-host-credentials-remote.sh writes the runtime credential chain', () => {
  it('installs both files group-readable only, with the key in the source profile and the role behind it', () => {
    const res = runBody({ groupGid: '1500' });
    expect(res.status, res.stderr).toBe(0);
    // Owner root, group awscreds, 0640: the containers read it through the
    // group, and nobody else reads it at all.
    expect(res.installs).toEqual([
      'dir 0750 awscreds /root/.aws',
      'file 0640 awscreds /root/.aws/credentials',
      'file 0640 awscreds /root/.aws/config',
    ]);
    expect(res.credentials).toBe(
      `[footbag-staging-source-profile]\naws_access_key_id = ${AKID}\naws_secret_access_key = ${SAK}\n`,
    );
    expect(res.config).toContain('[profile footbag-staging-runtime]');
    expect(res.config).toContain(`role_arn = arn:aws:iam::${ACCOUNT}:role/footbag-staging-app-runtime`);
    expect(res.config).toContain('source_profile = footbag-staging-source-profile');
    expect(res.config).not.toContain(SAK);
    // The secret travels only through a file: any process list on the host
    // would show it otherwise.
    expect(res.argv).not.toContain(SAK);
    // The staged copies holding the secret are gone once it is installed.
    expect(res.tmpLeft).toEqual([]);
  });

  it('proves both profiles resolve, and fails the run when the role cannot be assumed', () => {
    // A key that authenticates but cannot assume the role otherwise surfaces
    // later, inside the application, as an opaque denial.
    const ok = runBody({ groupGid: '1500' });
    expect(ok.argv).toContain('aws sts get-caller-identity --profile footbag-staging-source-profile');
    expect(ok.argv).toContain('aws sts get-caller-identity --profile footbag-staging-runtime');

    const res = runBody({ groupGid: '1500', failProfile: 'footbag-staging-runtime' });
    expect(res.status).not.toBe(0);
    expect(res.stdout).not.toContain('go-live marker reads');
    expect(res.tmpLeft).toEqual([]);
    // The caller lists the failure with the client's reason, because only marked
    // lines reach its closing report.
    expect(res.stderr).toMatch(new RegExp(`^${PROBLEM} ERROR .*footbag-staging-runtime.*AccessDenied`, 'm'));
  });

  it('reads the go-live marker on production through the new chain and marks nothing', () => {
    const res = runBody({ groupGid: '1500', vars: { TARGET_ENV: 'production' } });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/go-live marker reads: false/);
    expect(res.stderr).not.toContain(PROBLEM);
  });

  it('accepts a missing marker on staging, which carries none', () => {
    // Defect caught: an environment that by design has no marker failing or
    // warning on every install, which teaches the operator to ignore the line.
    const res = runBody({ groupGid: '1500', marker: 'not-found' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain(PROBLEM);
  });

  it('fails the run when the marker read is refused, with the client\'s reason', () => {
    // Defect caught: a denied read was printed as "absent; expected" and the
    // run ended green, so the deploy later refused at its go-live guard with
    // nothing pointing back at the credential.
    const res = runBody({ groupGid: '1500', marker: 'denied' });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(new RegExp(`^${PROBLEM} ERROR .*AccessDeniedException`, 'm'));
  });

  it('fails the run on production when the marker is missing, since its deploy refuses then', () => {
    const res = runBody({ groupGid: '1500', marker: 'not-found', vars: { TARGET_ENV: 'production' } });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(new RegExp(`^${PROBLEM} ERROR .*ParameterNotFound`, 'm'));
  });

  it('creates the group at the id the containers join when the host has none', () => {
    const res = runBody();
    expect(res.status, res.stderr).toBe(0);
    expect(res.argv).toContain('groupadd --gid 1500 awscreds');
    expect(res.installs).toContain('file 0640 awscreds /root/.aws/credentials');
  });

  it('refuses a group of that name at another id, before writing any credential', () => {
    // The containers join gid 1500; a same-named group at another id leaves
    // them unable to read the files, which looks like a credential fault.
    const res = runBody({ groupGid: '1600' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('group awscreds has gid 1600, expected 1500');
    expect(res.installs).toEqual([]);
    expect(res.credentials).toBe('');
  });

  const PREVIOUS = {
    credentials: '[footbag-staging-source-profile]\naws_access_key_id = AKIAEXAMPLEEXAMPLE07\naws_secret_access_key = previous-secret-not-real\n',
    config: '[profile footbag-staging-source-profile]\nregion = us-east-1\n',
  };

  it('puts the previous key back when the new one never proves, and names the key in force', () => {
    // Defect caught: a new key that cannot assume the role left installed over
    // the one that worked, so the site's next AWS call fails and the report
    // does not say which key the host is now on.
    const res = runBody({ groupGid: '1500', failProfile: 'footbag-staging-runtime', previous: PREVIOUS });
    expect(res.status).toBe(1);
    expect(res.credentials).toBe(PREVIOUS.credentials);
    expect(res.config).toBe(PREVIOUS.config);
    // Restored as the containers read it: root, group awscreds, 0640.
    expect(res.installs.slice(-2)).toEqual([
      'file 0640 awscreds /root/.aws/credentials',
      'file 0640 awscreds /root/.aws/config',
    ]);
    expect(res.stderr).toMatch(new RegExp(`^${PROBLEM} ERROR .*AccessDenied.*key in force on the host is AKIAEXAMPLEEXAMPLE07`, 'm'));
    // The kept copies held the old secret: none is left behind.
    expect(res.tmpLeft).toEqual([]);
    expect(res.argv).not.toContain('previous-secret-not-real');
  });

  it('keeps trying the proof for up to a minute before giving up', () => {
    // Defect caught: a key IAM issued seconds ago, not yet accepted everywhere,
    // counted as broken and taken off the host on the first refusal.
    const late = runBody({ groupGid: '1500', failProfile: 'footbag-staging-source-profile', failFirst: 3, previous: PREVIOUS });
    expect(late.status, late.stderr).toBe(0);
    expect(late.credentials).toContain(AKID);
    expect(late.stderr).not.toContain(PROBLEM);
    // Bounded: a proof that never passes stops after twelve tries, five seconds apart.
    const never = runBody({ groupGid: '1500', failProfile: 'footbag-staging-source-profile', previous: PREVIOUS });
    expect(never.status).toBe(1);
    expect(never.argv.match(/^aws sts get-caller-identity/gm)?.length).toBe(12);
    // The pause is a stub that only logs its argument, so the run waits on nothing.
    expect(never.argv.match(/^sleep[ ]5$/gm)?.length).toBe(11);
  });

  it('leaves the new files on a host that held none, and says no key there is proved', () => {
    // Defect caught: a first install whose proof fails reported as "restored",
    // which tells the operator a working key is in force when none ever was.
    const res = runBody({ groupGid: '1500', failProfile: 'footbag-staging-runtime' });
    expect(res.status).toBe(1);
    expect(res.credentials).toContain(AKID);
    expect(res.stderr).toMatch(new RegExp(`^${PROBLEM} ERROR .*held no credentials file before this run.*no key on this host is proved`, 'm'));
  });

  it('names the restored key from the source profile\'s own section, not the first key in the file', () => {
    // Defect caught: a previous file carrying another profile ahead of the
    // source profile made the report name that other key as the one in force,
    // so the operator retires or trusts the wrong key.
    const previous = {
      credentials:
        '[default]\naws_access_key_id = AKIAEXAMPLEEXAMPLE09\naws_secret_access_key = other-secret-not-real\n\n' +
        '[footbag-staging-source-profile]\naws_access_key_id = AKIAEXAMPLEEXAMPLE07\naws_secret_access_key = previous-secret-not-real\n',
      config: PREVIOUS.config,
    };
    const res = runBody({ groupGid: '1500', failProfile: 'footbag-staging-runtime', previous });
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(new RegExp(`^${PROBLEM} ERROR .*key in force on the host is AKIAEXAMPLEEXAMPLE07`, 'm'));
    expect(res.stderr).not.toContain('AKIAEXAMPLEEXAMPLE09');
  });

  describe('the config other writers share', () => {
    // The deploy appends the logs profile the containers' log driver needs,
    // and the origin certificate setup appends its challenge profile. These
    // stanzas are byte-for-byte what those writers append.
    const LOGS =
      '[profile footbag-staging-logs]\n' +
      `role_arn = arn:aws:iam::${ACCOUNT}:role/footbag-staging-logs-publisher\n` +
      'source_profile = footbag-staging-source-profile\n' +
      'region = us-east-1\n';
    const ORIGIN_TLS =
      '[profile footbag-staging-origin-tls]\n' +
      `role_arn = arn:aws:iam::${ACCOUNT}:role/footbag-staging-origin-tls-challenge\n` +
      'source_profile = footbag-staging-source-profile\n' +
      'region = us-east-1\n';
    // The owned stanzas as an earlier install left them, with values this run
    // replaces, and a foreign stanza between them.
    const SHARED =
      '[profile footbag-staging-source-profile]\nregion = us-west-2\n\n' +
      LOGS +
      '\n[profile footbag-staging-runtime]\n' +
      `role_arn = arn:aws:iam::${ACCOUNT}:role/footbag-staging-old-runtime\n` +
      'source_profile = footbag-staging-source-profile\nregion = us-west-2\n\n' +
      ORIGIN_TLS;
    const headers = (config: string) => config.split('\n').filter((l) => l.startsWith('['));

    it('keeps every profile it does not own and rewrites the two it does', () => {
      // Defect caught: an install rewrote the whole file with only its own two
      // profiles, so the next restart could not create the containers for want
      // of the logs profile, and certificate renewal lost its profile for good.
      const res = runBody({ groupGid: '1500', previous: { config: SHARED } });
      expect(res.status, res.stderr).toBe(0);
      expect(res.config).toContain(LOGS);
      expect(res.config).toContain(ORIGIN_TLS);
      expect(headers(res.config).sort()).toEqual([
        '[profile footbag-staging-logs]',
        '[profile footbag-staging-origin-tls]',
        '[profile footbag-staging-runtime]',
        '[profile footbag-staging-source-profile]',
      ]);
      // The owned profiles carry this run's values, none of the earlier ones.
      expect(res.config).toContain(`role_arn = arn:aws:iam::${ACCOUNT}:role/footbag-staging-app-runtime`);
      expect(res.config).not.toContain('us-west-2');
      expect(res.config).not.toContain('old-runtime');
    });

    it('leaves the file unchanged when run again over its own result', () => {
      // Defect caught: a re-run, which the install promises is safe, doubling a
      // profile or growing the file, so the AWS tools read a stale duplicate.
      const first = runBody({ groupGid: '1500', previous: { config: SHARED } });
      expect(first.status, first.stderr).toBe(0);
      const second = runBody({ groupGid: '1500', previous: { config: first.config } });
      expect(second.status, second.stderr).toBe(0);
      expect(second.config).toBe(first.config);
      expect(headers(second.config)).toHaveLength(4);
    });
  });

  describe('its last line says which key the host\'s files hold', () => {
    // The caller decides from this line whether the key it minted is in
    // service on the host and so must be kept, whatever else failed.
    const inForce = (stdout: string) => {
      const lines = stdout.split('\n').filter(Boolean);
      const marked = lines.filter((l) => l.startsWith('---FOOTBAG-KEY-IN-FORCE--- '));
      expect(marked, 'exactly one key-in-force line').toHaveLength(1);
      expect(lines[lines.length - 1], 'the key-in-force line ends the output').toBe(marked[0]);
      return marked[0].slice('---FOOTBAG-KEY-IN-FORCE--- '.length);
    };

    it.each([
      // Defect caught by each row: the caller told the wrong key is on the
      // host, so it keeps a key no host uses or withdraws the one it runs on.
      ['a proved install', 'NEW', { groupGid: '1500' }, 0],
      ['a proved install whose go-live marker read then fails', 'NEW', { groupGid: '1500', marker: 'denied' }, 1],
      ['a failed proof over files it put back', 'PREVIOUS', { groupGid: '1500', failProfile: 'footbag-staging-runtime', previous: PREVIOUS }, 1],
      ['a failed proof on a host that held no files', 'NEW', { groupGid: '1500', failProfile: 'footbag-staging-runtime' }, 1],
      ['a refusal before anything was written', 'NONE', { groupGid: '1600' }, 1],
    ] as Array<[string, string, CaseOpts, number]>)('%s reports %s', (_name, expected, opts, status) => {
      const res = runBody(opts);
      expect(res.status, res.stderr).toBe(status);
      expect(inForce(res.stdout)).toBe(expected);
    });
  });

  it('refuses before touching the host when a value it needs is missing', () => {
    // An empty secret would write a credential file that authenticates as
    // nothing, over the one that worked.
    for (const name of ['AKID', 'SAK', 'ACCOUNT_ID', 'TARGET_ENV', 'AWS_REGION_VAL']) {
      const res = runBody({ groupGid: '1500', vars: { [name]: '' } });
      expect(res.status, name).not.toBe(0);
      expect(res.stderr, name).toContain(`remote half requires ${name}`);
      expect(res.argv, `${name}: nothing may run`).toBe('');
    }
  });
});
