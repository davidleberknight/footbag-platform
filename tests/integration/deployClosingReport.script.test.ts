/**
 * The deploy family ends with one closing report that lists every error and
 * warning the run met, the host half's included.
 *
 * Contract: the entry point an operator types (deploy_to_aws.sh), the
 * orchestrator and the leaves each run their child as a child, never exec'd into,
 * so the outermost run prints the only report and every nested run's problems are
 * in it. A problem a step meets and tolerates is a warning in that report with the
 * tool's own words, never one line in the middle of the output. The host halves
 * mark what they meet through the remote report library: a failed read of an
 * optional Parameter Store value is an error unless the parameter does not exist,
 * a failed stop never lets the database be replaced under a running service, a
 * free-space read that fails is an error rather than a skipped check, and a
 * change the deploy made to the host's container runtime is listed.
 *
 * Each stretch under test is lifted from the shipped file by its own first and
 * last lines and run against stand-in tools, so the code driven is the shipped
 * code. Nothing reaches a host or AWS.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = process.cwd();
const REPORT_LIB = join(REPO_ROOT, 'scripts/lib/closing-report.sh');
const REMOTE_REPORT_LIB = join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh');
const REPORT_LIBS = ['closing-report.sh', 'closing-report-remote.sh', 'verdict-banner.sh'];
const scratch = createScratchDir('deploy-closing-report');
afterAll(() => removeScratch(scratch));
let seq = 0;

const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8');

/** The lines of `rel` from the one starting `first` to the one starting `last`, inclusive. */
function stretch(rel: string, first: string, last: string): string {
  const lines = read(rel).split('\n');
  const start = lines.findIndex((l) => l.startsWith(first));
  expect(start, `${rel}: no line starts with ${first}`).toBeGreaterThan(-1);
  const end = lines.findIndex((l, i) => i > start && l.startsWith(last));
  expect(end, `${rel}: no line after ${first} starts with ${last}`).toBeGreaterThan(start);
  return lines.slice(start, end + 1).join('\n');
}

function world(): string {
  const dir = join(scratch, `world-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function runScript(dir: string, body: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
  const file = join(dir, 'harness.sh');
  writeFileSync(file, body.join('\n') + '\n');
  const env: NodeJS.ProcessEnv = { ...process.env, ...(opts.env ?? {}) };
  delete env.FOOTBAG_CR_REPORT_TO;
  const res = spawnSync('bash', [file], { cwd: dir, encoding: 'utf8', input: opts.input ?? '', env, ...SPAWN_GUARD });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** The closing report at the end of stderr, or '' when none was printed. */
function report(stderr: string): string {
  const at = stderr.indexOf('==== Closing report');
  return at < 0 ? '' : stderr.slice(at);
}

/** A script on the report library that warns, records its stdin's first line, and exits `code`. */
function childOnLibrary(path: string, libDir: string, warning: string, stdinLog: string, code = 0): void {
  writeFileSync(path, [
    `source ${JSON.stringify(join(libDir, 'closing-report.sh'))}`,
    `IFS= read -r line || line=""; printf '%s\\n' "$line" > ${JSON.stringify(stdinLog)}`,
    `cr_warn ${JSON.stringify(warning)}`,
    code === 0 ? 'cr_finish' : `exit ${code}`,
  ].join('\n') + '\n');
  chmodSync(path, 0o755);
}

describe('deploy_to_aws.sh hands off to the orchestrator as a child', () => {
  const HANDOFF_FROM = '_orchestrator_rc=0';

  function drive(typed: boolean, orchestratorExit = 0) {
    const dir = world();
    const stdinLog = join(dir, 'orchestrator-stdin');
    const orchestrator = join(dir, 'deploy-to-aws.sh');
    childOnLibrary(orchestrator, join(REPO_ROOT, 'scripts/lib'), 'orchestrator warning', stdinLog, orchestratorExit);
    const credential = join(dir, 'credential');
    writeFileSync(credential, 'file-password\n');
    const lines = read('deploy_to_aws.sh').split('\n');
    const start = lines.indexOf(HANDOFF_FROM);
    expect(start, 'the hand-off was not found in the wrapper').toBeGreaterThan(-1);
    const res = runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      `ORCHESTRATOR=${JSON.stringify(orchestrator)}`,
      `PROD_PASSWORD_TYPED=${typed ? 1 : 0}; _PROD_SUDO_PASS=typed-password`,
      `OPERATOR_CREDENTIAL_FILE=${JSON.stringify(credential)}`,
      'PROD_MEDIA_ARGS=()',
      ...lines.slice(start),
    ]);
    return { ...res, passed: existsSync(stdinLog) ? readFileSync(stdinLog, 'utf8') : '' };
  }

  // Defect caught: the wrapper exec'ing into the orchestrator, so its exit
  // handling never runs, no closing report prints, and every problem the
  // orchestrator and the leaves recorded is folded into a list nobody reads.
  it.each([true, false])('prints the one closing report, listing the orchestrator\'s warning (typed password: %s)', (typed) => {
    const r = drive(typed);
    expect(r.status, r.stderr).toBe(0);
    expect(r.passed).toBe(typed ? 'typed-password\n' : 'file-password\n');
    expect(r.stderr.match(/==== Closing report: /g) ?? []).toHaveLength(1);
    expect(report(r.stderr)).toMatch(/==== Closing report: harness\.sh ====\nWarnings \(1\):\n {2}- deploy-to-aws\.sh: orchestrator warning/);
  });

  // Defect caught: a failed deploy reported as done, or its exit status lost.
  it('fails with the orchestrator\'s status, and lists it as an error', () => {
    const r = drive(false, 5);
    expect(r.status).toBe(5);
    expect(report(r.stderr)).toMatch(/Errors \(\d+\):[\s\S]*the deploy \(scripts\/deploy-to-aws\.sh\) exited 5/);
    expect(report(r.stderr)).toMatch(/deploy-to-aws\.sh: orchestrator warning/);
  });
});

describe('the orchestrator lists the leaf\'s problems in its own report', () => {
  // Defect caught: the leaf printing a report of its own that the orchestrator's
  // output then follows, or the leaf's warning missing from the one report.
  it('folds a leaf warning into its report and prints no second one', () => {
    const dir = world();
    mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
    for (const lib of REPORT_LIBS) copyFileSync(join(REPO_ROOT, 'scripts/lib', lib), join(dir, 'scripts/lib', lib));
    copyFileSync(join(REPO_ROOT, 'scripts/deploy-to-aws.sh'), join(dir, 'scripts/deploy-to-aws.sh'));
    const stdinLog = join(dir, 'leaf-stdin');
    childOnLibrary(join(dir, 'scripts/deploy-code.sh'), join(dir, 'scripts/lib'), 'leaf warning', stdinLog);
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.DEPLOY_TARGET;
    delete env.FOOTBAG_CR_REPORT_TO;
    const res = spawnSync('bash', [join(dir, 'scripts/deploy-to-aws.sh'), '-k'], {
      encoding: 'utf8', input: 'fake-pw\n', env, ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(stdinLog, 'utf8')).toBe('fake-pw\n');
    expect((res.stderr ?? '').match(/==== Closing report: /g) ?? []).toHaveLength(1);
    expect(report(res.stderr ?? '')).toMatch(/==== Closing report: deploy-to-aws\.sh ====\nWarnings \(1\):\n {2}- deploy-code\.sh: leaf warning/);
  });
});

describe('deploy_to_aws.sh reports a held database by how the hold ended', () => {
  /**
   * The lock check against a stand-in holder: `lsof` names it while the file
   * `held` exists, and `kill` removes that file when `dies`. Every process tool
   * is a stand-in, so no real process is looked up or signalled. `devServer`
   * makes the holder the local dev server, which has a manual fix of its own.
   */
  function drive(stopHolder: boolean, dies = true, devServer = false) {
    const dir = world();
    mkdirSync(join(dir, 'database'));
    writeFileSync(join(dir, 'database/footbag.db'), '');
    writeFileSync(join(dir, 'held'), '');
    writeFileSync(join(dir, 'database/footbag.db-wal'), 'committed writes');
    const res = runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      'DB_REBUILD_INVOLVED=1; MODE_REUSE=0; DEPLOY_TARGET=footbag-staging',
      'lsof() { [[ -f held ]] || return 1; echo 4242; }',
      `kill() { ${dies ? 'rm -f held' : ':'}; }`,
      `pgrep() { return ${devServer ? 0 : 1}; }`,
      'pkill() { echo UNEXPECTED-PKILL; }',
      'sleep() { :; }',
      'load_confirm() { :; }',
      'confirm_from_tty() { return 1; }',
      stretch('deploy_to_aws.sh', '# Local DB lock', '# Schema-drift preflight'),
      'echo REACHED-PAST-LOCK-CHECK',
      'cr_finish',
    ], { env: { FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS: stopHolder ? '1' : '' } });
    const wal = join(dir, 'database/footbag.db-wal');
    return { ...res, wal: existsSync(wal) ? readFileSync(wal, 'utf8') : null };
  }

  // Defect caught: the write-ahead log a stopped process leaves deleted, or its
  // deletion offered as the manual fix. Its last committed writes are only
  // there, so a deploy that ships this database silently loses them.
  it.each([['stops the holder', true], ['tells the operator to', false]] as const)(
    'keeps the committed writes the holder left in the log when it %s', (_, stopHolder) => {
      const r = drive(stopHolder, true, true);
      expect(r.status).toBe(stopHolder ? 0 : 1);
      expect(r.wal).toBe('committed writes');
      if (!stopHolder) expect(r.stderr).toMatch(/Manual fix:\n {2}pkill /);
      expect(r.stderr).not.toMatch(/rm -f|-wal/);
    });

  // Defect caught: a deploy that stopped the holder as asked and carried on ends
  // saying a check failed, so a good release reads as a bad one.
  it('lists no error once the holder is stopped and the deploy carries on', () => {
    const r = drive(true);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REACHED-PAST-LOCK-CHECK');
    expect(r.stdout).not.toContain('UNEXPECTED-PKILL');
    expect(report(r.stderr)).toMatch(/No errors or warnings\./);
    expect(report(r.stderr)).toMatch(/Proven:\n {2}- .*database\/footbag\.db/);
  });

  // Defect caught: a deploy refused over a held database ends without the reason
  // in its report, or carries on while something still holds the file.
  it.each([
    ['the operator declines', false, true, /Errors \(\d+\):\n {2}- database\/footbag\.db is locked by another process\./],
    ['the holder outlives the kill', true, false, /Errors \(\d+\):\n {2}- database\/footbag\.db is still locked after kill attempt\./],
  ] as const)('stops, and its first error says why, when %s', (_, stopHolder, dies, said) => {
    const r = drive(stopHolder, dies);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('REACHED-PAST-LOCK-CHECK');
    expect(report(r.stderr)).toMatch(said);
  });
});

describe('deploy_to_aws.sh tells an unreadable database from schema drift', () => {
  function drive(db: 'garbage' | 'matching') {
    const dir = world();
    mkdirSync(join(dir, 'database'));
    writeFileSync(join(dir, 'database/schema.sql'), 'CREATE TABLE members (id TEXT PRIMARY KEY);\n');
    if (db === 'garbage') {
      writeFileSync(join(dir, 'database/footbag.db'), 'this is not a database\n'.repeat(200));
    } else {
      spawnSync('sqlite3', [join(dir, 'database/footbag.db'), 'CREATE TABLE members (id TEXT PRIMARY KEY);'], SPAWN_GUARD);
    }
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      'MODE_REUSE=1',
      stretch('deploy_to_aws.sh', '# Schema-drift preflight', '# Operator credential source'),
      'echo REACHED-PAST-DRIFT-CHECK',
    ]);
  }

  // Defect caught: a database file that cannot be opened read as having no
  // tables, so the operator is told every table is missing and sent to rebuild,
  // when the real problem is the file itself.
  it('reports a database it cannot open as unreadable, with sqlite\'s words, not as drift', () => {
    const r = drive('garbage');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('REACHED-PAST-DRIFT-CHECK');
    expect(report(r.stderr)).toMatch(/Errors \(\d+\):\n {2}- database\/footbag\.db could not be read, so its schema was not compared with database\/schema\.sql: .*not a database/);
    expect(r.stderr).not.toMatch(/out of sync/);
  });

  it('passes a readable database whose schema matches', () => {
    const r = drive('matching');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REACHED-PAST-DRIFT-CHECK');
  });
});

describe.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])('%s lists a failed disk reclaim', (leaf) => {
  /**
   * The stand-in ssh runs the stream as the host would: sudo takes the first
   * line, and a shell runs the rest, with stand-in docker and journalctl ahead
   * on PATH. The stand-in docker fails with `dockerExit`.
   */
  function drive(dockerExit: number) {
    const dir = world();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'journalctl'), '#!/usr/bin/env bash\necho "Vacuuming done"\n');
    writeFileSync(join(bin, 'docker'), [
      '#!/usr/bin/env bash',
      `[[ ${dockerExit} == 0 ]] && { echo "Total reclaimed space: 0B"; exit 0; }`,
      `echo "Error response from daemon: fixture daemon unavailable" >&2; exit ${dockerExit}`,
      '',
    ].join('\n'));
    chmodSync(join(bin, 'journalctl'), 0o755);
    chmodSync(join(bin, 'docker'), 0o755);
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      'REMOTE=footbag-staging; SUDO_PASS=fixture-password; SSH_OPTS=()',
      `REMOTE_REPORT_LIB=${JSON.stringify(REMOTE_REPORT_LIB)}`,
      `ssh() { local pass; IFS= read -r pass; PATH=${JSON.stringify(bin)}:"$PATH" bash; }`,
      'send_images_to_host() { echo IMAGES-SENT; }',
      stretch(leaf, '  reclaim_host_disk() {', '  send_images_to_host'),
      'cr_finish',
    ]);
  }

  // Defect caught: the reclaim failing, the deploy carrying on, and the warning
  // printed once in the middle of the image transfer, so the host's disk keeps
  // filling until a later load fails with no space left.
  it('carries on and lists the failure as a warning with the tool\'s message', () => {
    const r = drive(1);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('IMAGES-SENT');
    const rep = report(r.stderr);
    expect(rep).not.toMatch(/Errors \(/);
    expect(rep).toMatch(/Warnings \(\d+\):\n {2}- host disk reclaim on footbag-staging \(the deploy continued\): dangling images: exit 1: Error response from daemon: fixture daemon unavailable/);
  });

  it('lists nothing when the reclaim succeeds', () => {
    const r = drive(0);
    expect(r.status, r.stderr).toBe(0);
    expect(report(r.stderr)).toMatch(/No errors or warnings\./);
  });
});

describe.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])('%s compares the host with the pins before sending images', (leaf) => {
  const PIN_LIB = join(REPO_ROOT, 'scripts/lib/host-pin-preflight.sh');
  const PINS = {
    PIN_SQLITE_VERSION: '3.51.2',
    PIN_DOCKER_ENGINE: '25.0.16-1.amzn2023.0.5',
    PIN_COMPOSE_VERSION: 'v5.1.0',
    PIN_AMAZON_LINUX_RELEASE: '2023.12.20261021',
  };

  /**
   * The stand-in ssh runs the stream as the host would: sudo takes the first
   * line, which is recorded, and a shell runs the rest with stand-in tools
   * answering as a host whose sqlite3 is `hostSqlite`. The stand-in journalctl
   * records that the disk reclaim ran.
   */
  function drive(hostSqlite: string) {
    const dir = world();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const tool = (name: string, body: string[]) => {
      writeFileSync(join(bin, name), ['#!/usr/bin/env bash', ...body, ''].join('\n'));
      chmodSync(join(bin, name), 0o755);
    };
    tool('sqlite3', [`echo "${hostSqlite} 2026-01-09 00:00:00 abc"`]);
    tool('rpm', [
      'if [[ "$*" == "-q sqlite" ]]; then echo "package sqlite is not installed"; exit 1; fi',
      `printf '%s' "${PINS.PIN_DOCKER_ENGINE}"`,
    ]);
    tool('dnf', ['exit 0']);
    tool('docker', [
      `[[ "$*" == "compose version --short" ]] && { echo "${PINS.PIN_COMPOSE_VERSION.replace(/^v/, '')}"; exit 0; }`,
      'echo "Total reclaimed space: 0B"',
    ]);
    const reclaimLog = join(dir, 'reclaim-ran');
    tool('journalctl', [`touch ${JSON.stringify(reclaimLog)}`, 'echo "Vacuuming done"']);
    writeFileSync(join(dir, 'dnf.conf'), '[main]\nexcludepkgs=sqlite\n');
    writeFileSync(join(dir, 'release'), `Amazon Linux release ${PINS.PIN_AMAZON_LINUX_RELEASE} (Amazon Linux)\n`);
    const sudoLog = join(dir, 'sudo-line');
    const hostEnv = [
      `HOST_SQLITE3_BIN=${JSON.stringify(join(bin, 'sqlite3'))}`,
      `HOST_RPM_BIN=${JSON.stringify(join(bin, 'rpm'))}`,
      `HOST_DOCKER_BIN=${JSON.stringify(join(bin, 'docker'))}`,
      `AL_RELEASE_FILE=${JSON.stringify(join(dir, 'release'))}`,
      `HOST_DNF_CONF=${JSON.stringify(join(dir, 'dnf.conf'))}`,
    ].join(' ');
    const res = runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      `source ${JSON.stringify(PIN_LIB)}`,
      'REMOTE=footbag-staging; SUDO_PASS=fixture-password; SSH_OPTS=()',
      `REMOTE_REPORT_LIB=${JSON.stringify(REMOTE_REPORT_LIB)}`,
      `DNF_PARSER_LIB=${JSON.stringify(join(REPO_ROOT, 'scripts/internal/dnf-check-update-remote.sh'))}`,
      `HOST_TOOL_VERSIONS_LIB=${JSON.stringify(join(REPO_ROOT, 'scripts/internal/host-tool-versions-remote.sh'))}`,
      ...Object.entries(PINS).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
      `ssh() { local pass; IFS= read -r pass; printf '%s\\n' "$pass" >> ${JSON.stringify(sudoLog)}; env ${hostEnv} PATH=${JSON.stringify(bin)}:"$PATH" bash; }`,
      'send_images_to_host() { echo IMAGES-SENT; }',
      stretch(leaf, '  if ! check_host_pins_before_images; then', '  send_images_to_host'),
      'cr_finish',
    ]);
    return {
      ...res,
      reclaimRan: existsSync(reclaimLog),
      sudoLines: existsSync(sudoLog) ? readFileSync(sudoLog, 'utf8') : '',
    };
  }

  // Defect caught: a deploy onto a host off its pins loading the new images
  // before the host half refuses, so the next restart runs the new code on the
  // old settings and the service crash-loops.
  it('refuses a host off its pins before the disk reclaim or any image is sent', () => {
    const r = drive('3.40.0');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('IMAGES-SENT');
    expect(r.reclaimRan).toBe(false);
    expect(report(r.stderr)).toMatch(/Errors \(\d+\):[\s\S]*host tool versions on footbag-staging: .*sqlite3 is 3\.40\.0/);
  });

  // Defect caught: the check refusing a host on its pins, so no image-sending
  // deploy can reach a correctly bootstrapped host; or the session handing sudo
  // something other than the password line.
  it('lets a host on its pins through to the reclaim and the image send', () => {
    const r = drive(PINS.PIN_SQLITE_VERSION);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('IMAGES-SENT');
    expect(r.reclaimRan).toBe(true);
    expect(r.sudoLines.split('\n').filter(Boolean).every((l) => l === 'fixture-password')).toBe(true);
    expect(report(r.stderr)).not.toMatch(/Errors \(/);
  });
});

describe('scripts/deploy-rebuild.sh ends on its report', () => {
  // Defect caught: the replaced live database printed after the completion
  // message, where the closing report would push it off the screen, missing from
  // the report the operator reads, or counted as a warning on a deploy that did
  // what was asked, so a clean rebuild never reads clean.
  it('lists the replaced database in the closing report as done, with nothing printed after it', () => {
    const dir = world();
    const r = runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      'REMOTE=footbag-staging; FOOTBAG_ENV=staging; HOST_IP=192.0.2.1',
      stretch('scripts/deploy-rebuild.sh', 'echo "Deploy complete."', 'cr_finish'),
      'echo AFTER-THE-REPORT',
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('AFTER-THE-REPORT');
    expect(r.stdout).not.toMatch(/WARNING/);
    expect(report(r.stderr)).toMatch(/No errors or warnings\./);
    expect(report(r.stderr)).toMatch(/Proven:\n {2}- the live database on footbag-staging was replaced from scratch/);
  });
});

describe.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])('%s ends a clean deploy with nothing left unproven', (leaf) => {
  // Defect caught: every clean deploy listing the browser check as not proven,
  // so a report with nothing to act on never reads complete, and a caller that
  // runs the browser check as its next step (the readiness sitting) carries the
  // deploy's gap into its own report after the check has closed it.
  it('names the browser check as the next step, without listing it as a gap', () => {
    const dir = world();
    const r = runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      'REMOTE=footbag-staging; FOOTBAG_ENV=staging; HOST_IP=192.0.2.1',
      stretch(leaf, 'echo "Deploy complete."', 'cr_finish'),
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/npm run test:deployed -- --target staging/);
    expect(report(r.stderr)).not.toMatch(/Not proven:/);
  });
});

const DEPLOY_VERDICT_LIB = join(REPO_ROOT, 'scripts/lib/deploy-verdict.sh');
/** The shared deploy verdict, registered as the entry points register it. */
const VERDICT_SETUP = [`source ${JSON.stringify(DEPLOY_VERDICT_LIB)}`, 'cr_verdict_with deploy_verdict'];

describe('every entry point that deploys a release ends on the deploy verdict', () => {
  // Defect caught: an entry point that puts a release live (a migration deploy,
  // say) ending on DONE, so its operator cannot tell whether the release and the
  // migration with it are live.
  it.each([
    ['deploy_to_aws.sh', 'scripts/lib/deploy-verdict.sh'],
    ['scripts/deploy-migrate.sh', 'lib/deploy-verdict.sh'],
  ])('%s sources the shared verdict and registers it', (rel, sourced) => {
    const text = read(rel);
    expect(text).toContain(`${sourced}"`);
    expect(text).toMatch(/^cr_verdict_with deploy_verdict$/m);
  });
});

describe('deploy_to_aws.sh ends on whether the release was deployed', () => {
  const HANDOFF_FROM = '_orchestrator_rc=0';

  /** Runs the shipped verdict and hand-off over an orchestrator that records `facts`, optionally errs, and exits `code`. */
  function drive(facts: string[], opts: { error?: boolean; code?: number; noHandoff?: boolean } = {}) {
    const dir = world();
    const orchestrator = join(dir, 'deploy-to-aws.sh');
    writeFileSync(orchestrator, [
      `source ${JSON.stringify(REPORT_LIB)}`,
      ...facts.map((f) => `cr_fact ${f}`),
      opts.error ? 'cr_error "post-deploy smoke check failed"' : ':',
      opts.code ? `exit ${opts.code}` : 'cr_finish',
    ].join('\n') + '\n');
    const credential = join(dir, 'credential');
    writeFileSync(credential, 'file-password\n');
    const lines = read('deploy_to_aws.sh').split('\n');
    const start = lines.indexOf(HANDOFF_FROM);
    expect(start, 'the hand-off was not found in the wrapper').toBeGreaterThan(-1);
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      ...VERDICT_SETUP,
      ...(opts.noHandoff
        ? ['cr_error "--target must be staging or production"', 'exit 2']
        : [
          `ORCHESTRATOR=${JSON.stringify(orchestrator)}`,
          'PROD_PASSWORD_TYPED=0',
          `OPERATOR_CREDENTIAL_FILE=${JSON.stringify(credential)}`,
          'PROD_MEDIA_ARGS=()',
          ...lines.slice(start),
        ]),
    ]);
  }

  // Defect caught: a deploy whose release went live ending on anything but
  // DEPLOYED, so the operator cannot tell from the last line that it worked.
  it('reads DEPLOYED when the release went live and nothing failed', () => {
    const r = drive(['host-half-started', 'release-live']);
    expect(r.status, r.stderr).toBe(0);
    expect(report(r.stderr)).toMatch(/## VERDICT: DEPLOYED {3}\(exit 0\)/);
  });

  // Defect caught: a live release whose smoke check then failed reported as not
  // deployed, so the operator believes the old release is still serving.
  it('reads DEPLOYED, BUT A CHECK FAILED when a check failed after the release went live', () => {
    const r = drive(['host-half-started', 'release-live'], { error: true, code: 1 });
    expect(r.status).toBe(1);
    expect(report(r.stderr)).toMatch(/## VERDICT: DEPLOYED, BUT A CHECK FAILED {3}\(exit 1\)/);
  });

  // Defect caught: a host half that stopped part-way, with no release to roll
  // back to, reported as cleanly not deployed when the host may already be changed.
  it('reads DEPLOY FAILED PART-WAY when the host half started and did not finish', () => {
    const r = drive(['host-half-started'], { code: 1 });
    expect(r.status).toBe(1);
    expect(report(r.stderr)).toMatch(/## VERDICT: DEPLOY FAILED PART-WAY: CHECK THE SITE {3}\(exit 1\)/);
  });

  // Defect caught: a first install, which serves nothing until the restore,
  // reported as deployed.
  it('reads INSTALLED, NOT YET SERVING on a first install', () => {
    const r = drive(['host-half-started', 'release-installed']);
    expect(r.status, r.stderr).toBe(0);
    expect(report(r.stderr)).toMatch(/## VERDICT: INSTALLED, NOT YET SERVING {3}\(exit 0\)/);
  });

  // Defect caught: a first install that then failed read as installed cleanly.
  it('does not read INSTALLED when a first install also met an error', () => {
    const r = drive(['host-half-started', 'release-installed'], { error: true, code: 1 });
    expect(report(r.stderr)).toMatch(/## VERDICT: DEPLOY FAILED PART-WAY: CHECK THE SITE {3}\(exit 1\)/);
  });

  // Defect caught: a dry run, or a refusal before anything reached the host,
  // reading as done, so an operator walks away from a deploy that never happened.
  it.each([
    ['a dry run that finishes clean', { code: 0 }],
    ['a failure before the host was touched', { code: 3 }],
    ['a refusal in the wrapper before the hand-off', { noHandoff: true }],
  ])('reads NOT DEPLOYED for %s', (_why, opts) => {
    const r = drive([], opts);
    expect(report(r.stderr)).toMatch(/## VERDICT: NOT DEPLOYED {3}\(exit \d+\)/);
  });
});

describe('the deploy leaves record how far the host half got', () => {
  /** The shipped stretch around a leaf's host half, its verdict read by the wrapper's own function. */
  function leaf(rel: string, half: 'ok' | 'fail', firstInstall = 0) {
    const dir = world();
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      ...VERDICT_SETUP,
      'REMOTE=footbag-staging; FOOTBAG_ENV=staging; REMOTE_HALF_ERRORS=ERROR; REMOTE_HALF_WARNINGS=WARNING',
      // The code deploy reads the half's marked lines from here; empty, as on a code-only deploy.
      'HALF_MARKS=/dev/null',
      `FIRST_INSTALL=${firstInstall}`,
      half === 'ok' ? 'send_remote_half() { :; }' : 'send_remote_half() { return 4; }',
      stretch(rel, 'cr_fact host-half-started', 'cr_fact release-live'),
      'cr_finish',
    ]);
  }

  // Defect caught: the live fact recorded before the host half ran, so a
  // failed host half reads DEPLOYED, or never recorded, so a good one does not.
  it.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])('%s: live only once its host half succeeds', (rel) => {
    expect(report(leaf(rel, 'ok').stderr)).toMatch(/## VERDICT: DEPLOYED {3}\(exit 0\)/);
    expect(report(leaf(rel, 'fail').stderr)).toMatch(/## VERDICT: DEPLOY FAILED PART-WAY: CHECK THE SITE/);
  });

  // Defect caught: a first install, which leaves nothing serving, recorded as live.
  it('scripts/deploy-code.sh: a first install is installed, not live', () => {
    expect(report(leaf('scripts/deploy-code.sh', 'ok', 1).stderr)).toMatch(/## VERDICT: INSTALLED, NOT YET SERVING/);
  });
});

describe('scripts/deploy-code.sh records whether a migration really ran', () => {
  /**
   * The shipped stretch from the marks file through the migration facts, the
   * real send_remote_half included, with ssh standing in for the host: it
   * prints `hostOut` as the host half would, and exits `code`.
   */
  function migrate(hostOut: string, code = 0) {
    const dir = world();
    return runScript(dir, [
      'set -eo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      'REMOTE=footbag-staging; SSH_OPTS=()',
      'REMOTE_REPORT_LIB=/dev/null; LOCK_LIB=/dev/null; PRUNE_LIB=/dev/null; DNF_PARSER_LIB=/dev/null; HOST_TOOL_VERSIONS_LIB=/dev/null; HOST_VALUES_LIB=/dev/null; RELEASE_LEDGER_LIB=/dev/null; MIGRATION_PREFLIGHT_LIB=/dev/null; READINESS_LIB=/dev/null; ONE_OFF_GUARD=/dev/null; MIGRATION_ONE_OFF=0; RELEASE_MIGRATIONS=; REMOTE_HALF=/dev/null',
      `ssh() { cat >/dev/null; printf '%b' ${JSON.stringify(hostOut)}; return ${code}; }`,
      stretch('scripts/deploy-code.sh', "REMOTE_HALF_ERRORS='", '  && cr_proved "the database before the migration is pinned'),
      'cr_has_fact migration-applied && echo FACT=applied',
      'cr_has_fact migration-skipped && echo FACT=skipped',
      'cr_finish',
    ]);
  }
  const BANNER = '======\\n  MIGRATION APPLIED: probe.sql\\n======\\n';

  // Defect caught: a durability rehearsal whose migration the host skipped (it
  // had already applied that file) read as a migration that ran, so the
  // rehearsal proves nothing and nobody can tell.
  it('records applied only when the host half marks the migration applied', () => {
    const applied = migrate(`${BANNER}---FOOTBAG-MIGRATION--- APPLIED probe.sql\\n`);
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toMatch(/^FACT=applied$/m);
    expect(applied.stdout).not.toMatch(/FACT=skipped/);

    const skipped = migrate('  MIGRATION SKIPPED: probe.sql\\n---FOOTBAG-MIGRATION--- SKIPPED probe.sql\\n');
    expect(skipped.stdout).toMatch(/^FACT=skipped$/m);
    expect(skipped.stdout).not.toMatch(/FACT=applied/);
  });

  // Defect caught: the fact read from the banner text, which a code-only deploy
  // or a person's log paste can carry without any migration running.
  it('records nothing from a banner alone, or on a code-only deploy', () => {
    for (const out of [BANNER, 'release live\\n']) {
      const r = migrate(out);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout, out).not.toMatch(/FACT=/);
    }
  });

  // Defect caught: the operator finishes a migration with no word of where the
  // database from before it is kept, and goes looking in routine/, which keeps
  // two days, when its damage shows on the third.
  it('names the pinned pre-migration snapshot the host half read back, and claims none it did not', () => {
    const key = 's3://footbag-staging-snapshots/pre-migration/0042_add_club_region/footbag-20261208T101500Z.db.gz';
    const pinned = migrate(`---FOOTBAG-MIGRATION--- PINNED ${key}\\n---FOOTBAG-MIGRATION--- APPLIED probe.sql\\n`);
    expect(pinned.status, pinned.stderr).toBe(0);
    expect(pinned.stdout + pinned.stderr).toContain(`the database before the migration is pinned off the host at ${key}`);

    const none = migrate('---FOOTBAG-MIGRATION--- APPLIED probe.sql\\n');
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout + none.stderr).not.toContain('pinned off the host');
  });

  // Defect caught: a host half that failed after marking the migration (the
  // service then not starting, say) still recorded as a migration applied.
  it('stops before recording any migration fact when the host half fails', () => {
    const r = migrate('---FOOTBAG-MIGRATION--- APPLIED probe.sql\\n', 4);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/FACT=/);
  });

  // Defect caught: a failed migration reported as put back exactly when the
  // restored file differs from the copy, or when nothing could compare them.
  it.each([
    ['the same bytes', 'a'.repeat(64), 'a'.repeat(64), /byte-identical/],
    ['other bytes', 'a'.repeat(64), 'b'.repeat(64), /differs from the copy taken before it/],
    ['a checksum nothing could read', 'unread', 'unread', /a checksum could not be read/],
  ])('says what the restore after a failed migration put back: %s', (_, kept, restored, said) => {
    const r = migrate(`---FOOTBAG-MIGRATION--- RESTORED ${kept} ${restored}\\n`, 1);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(said);
    expect(/byte-identical/.test(r.stderr)).toBe(kept === restored && kept !== 'unread');
  });
});

describe('scripts/deploy-to-aws.sh judges the canonical CSVs from git', () => {
  const INPUT = 'legacy_data/pipeline/stage.py';
  const CANONICAL = 'legacy_data/event_results/canonical_input/events.csv';

  /** A throwaway repository holding one pipeline input and one canonical CSV, committed together. */
  function repo(): { dir: string; git: (args: string[], env?: NodeJS.ProcessEnv) => void } {
    const dir = world();
    const git = (args: string[], env: NodeJS.ProcessEnv = {}) => {
      const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        '-c', 'commit.gpgsign=false', ...args], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, ...env }, ...SPAWN_GUARD,
      });
      expect(res.status, res.stderr).toBe(0);
    };
    git(['init', '-q']);
    for (const rel of [INPUT, CANONICAL]) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), 'v1\n');
    }
    const at = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
    git(['add', '-A'], at);
    git(['commit', '-q', '-m', 'together'], at);
    return { dir, git };
  }

  function check(dir: string) {
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REPORT_LIB)}`,
      `REPO_ROOT=${JSON.stringify(dir)}`,
      stretch('scripts/deploy-to-aws.sh', 'check_canonical_freshness() {', '}'),
      'check_canonical_freshness',
      'cr_finish',
    ]);
  }

  // Defect caught: the false alarm this replaced, where a checkout that rewrote
  // file times warned on a tree whose inputs and CSVs were committed in step.
  it('stays quiet when the inputs and the CSVs were committed together, whatever the file times', () => {
    const { dir } = repo();
    const future = new Date('2030-01-01T00:00:00Z');
    utimesSync(join(dir, INPUT), future, future);
    const r = check(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(report(r.stderr)).toMatch(/No errors or warnings\./);
  });

  // Defect caught: an uncommitted pipeline change the shipped CSVs do not reflect
  // going unmentioned.
  it('warns when a pipeline input has uncommitted changes', () => {
    const { dir } = repo();
    writeFileSync(join(dir, INPUT), 'v2\n');
    const r = check(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(report(r.stderr)).toMatch(/Warnings \(1\):\n {2}- pipeline inputs or code have uncommitted changes/);
    expect(r.stderr).toContain(INPUT);
  });

  // Defect caught: a pipeline change committed without regenerating the CSVs
  // going unmentioned.
  it('warns when a pipeline input was committed after the CSVs', () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, INPUT), 'v2\n');
    const later = { GIT_AUTHOR_DATE: '2026-02-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-02-01T00:00:00Z' };
    git(['commit', '-q', '-am', 'later'], later);
    const r = check(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(report(r.stderr)).toMatch(/Warnings \(1\):\n {2}- pipeline inputs or code were committed after the canonical_input CSVs/);
  });

  // Defect caught: a git failure read as "in step", so the check passes silently
  // where it could not look.
  it('warns with git\'s own words when it cannot read the repository', () => {
    const dir = world();
    mkdirSync(join(dir, 'legacy_data/event_results/canonical_input'), { recursive: true });
    const r = check(dir);
    expect(r.status, r.stderr).toBe(0);
    expect(report(r.stderr)).toMatch(/could not tell whether the canonical CSVs are in step[^\n]*not a git repository/);
  });
});

const HALVES = ['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'];

describe.each(HALVES)('%s reads optional Parameter Store values', (half) => {
  // The aws error lines are the CLI's own form for these two outcomes.
  const NOT_FOUND = 'An error occurred (ParameterNotFound) when calling the GetParameter operation: ';
  const DENIED = 'An error occurred (AccessDeniedException) when calling the GetParameter operation: fixture-denied';

  function drive(outcome: 'missing' | 'denied' | 'present') {
    const dir = world();
    const lines = read(half).split('\n');
    const start = lines.findIndex((l) => l.startsWith('ssm_read_optional() {'));
    expect(start, 'the optional reader was not found').toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > start && l.startsWith('env_tmp=$(mktemp /srv/footbag/.env.tmp.XXXXXX)'));
    expect(end).toBeGreaterThan(start);
    const aws = {
      missing: `echo ${JSON.stringify(NOT_FOUND)} >&2; return 254`,
      denied: `echo ${JSON.stringify(DENIED)} >&2; return 254`,
      present: 'printf "https://archive.example.invalid"',
    }[outcome];
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      'FOOTBAG_ENV_VAL=staging; AWS_PROFILE_VAL=fixture; AWS_REGION_VAL=us-east-1',
      `aws() { ${aws}; }`,
      ...lines.slice(start, end),
      'echo "REACHED ARCHIVE_URL=${ARCHIVE_URL_VAL}"',
    ]);
  }

  // Defect caught: a read that failed for a credential or network reason taken
  // as "no parameter", so the deploy clears the host's archive address and hides
  // a working archive, and reports success.
  it('stops with an error carrying the aws message when the read fails for any other reason', () => {
    const r = drive('denied');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('REACHED');
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR could not read \/footbag\/staging\/app\/archive_url from Parameter Store \(exit 254\): .*AccessDeniedException/m);
  });

  it('reads a parameter that does not exist as absent', () => {
    const r = drive('missing');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REACHED ARCHIVE_URL=\n');
    expect(r.stderr).not.toContain('---FOOTBAG-PROBLEM---');
  });

  it('reads a parameter that exists as its value', () => {
    const r = drive('present');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REACHED ARCHIVE_URL=https://archive.example.invalid\n');
  });
});

describe.each(HALVES)('%s lists the awslogs drop-in it changed', (half) => {
  // The drop-in path is fixed in the half; the case points it at its own file.
  const drive = (dir: string, existing: string | null) => {
    const live = join(dir, 'awslogs.conf');
    if (existing !== null) writeFileSync(live, existing);
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      `install() { cp "\${@: -2:1}" "\${@: -1}"; }`,
      'systemctl() { echo "systemctl $*"; }',
      `awslogs_dropin_tmp=${JSON.stringify(join(dir, 'dropin'))}`,
      `printf 'fixture drop-in\\n' > "$awslogs_dropin_tmp"`,
      stretch(half, 'if ! cmp -s "$awslogs_dropin_tmp"', 'rm -f "$awslogs_dropin_tmp"')
        .split('/etc/systemd/system/docker.service.d/awslogs.conf').join(live),
      'echo REACHED',
    ]);
  };

  // Defect caught: a fresh instance's first install, which is the outcome the
  // step exists to make, reported as a warning, so a clean bootstrap is never
  // clean.
  it('installs a missing drop-in and restarts docker without a warning', () => {
    const r = drive(world(), null);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('systemctl restart docker');
    expect(r.stdout).toContain('Installed the dockerd awslogs drop-in');
    expect(r.stderr).not.toContain('---FOOTBAG-PROBLEM---');
  });

  // Defect caught: a deploy that replaced a drop-in someone changed on a
  // running host, and restarted its docker daemon, saying so in one line among
  // hundreds, so the change is missing from the closing report.
  it('marks the replacement of a differing drop-in and the docker restart as a warning', () => {
    const r = drive(world(), 'a hand-edited drop-in\n');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('systemctl restart docker');
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- WARN replaced a dockerd awslogs drop-in that differed from the committed one, and restarted docker/m);
  });

  // Defect caught: a deploy restarting docker on every run when nothing changed.
  it('leaves a drop-in that already matches alone', () => {
    const r = drive(world(), 'fixture drop-in\n');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('systemctl restart docker');
    expect(r.stderr).not.toContain('---FOOTBAG-PROBLEM---');
  });
});

describe.each(HALVES)('%s keeps the system journal for its set time', (half) => {
  const DROPIN = readFileSync(join(process.cwd(), 'ops/journald/footbag.conf'), 'utf8');

  /** Runs the shipped install stretch over the case's own release and host paths. */
  const drive = (dir: string, existing: string | null, restartFails = false) => {
    const live = join(dir, 'journald-footbag.conf');
    if (existing !== null) writeFileSync(live, existing);
    mkdirSync(join(dir, 'release/ops/journald'), { recursive: true });
    writeFileSync(join(dir, 'release/ops/journald/footbag.conf'), DROPIN);
    const r = runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      `install() { cp "\${@: -2:1}" "\${@: -1}"; }`,
      `systemctl() { echo "systemctl $*"; return ${restartFails ? 1 : 0}; }`,
      'journalctl() { echo "journalctl $*"; }',
      `LIVE_DIR=${JSON.stringify(join(dir, 'release'))}`,
      stretch(half, 'journald_dropin=', '# end of the journal retention')
        .split('/etc/systemd/journald.conf.d/footbag.conf').join(live),
      'echo REACHED',
    ]);
    return { ...r, live: existsSync(live) ? readFileSync(live, 'utf8') : null };
  };

  // Defect caught: sign-ins, sudo and backups older than a week gone before
  // anybody asks, or a host rebuilt from nothing keeping its default.
  it('installs the setting and restarts the journal only when it changed', () => {
    for (const before of [null, 'an older setting\n']) {
      const r = drive(world(), before);
      expect(r.status, r.stderr).toBe(0);
      expect(r.live).toBe(DROPIN);
      expect(r.stdout).toContain('systemctl restart systemd-journald');
      expect(r.stdout).toContain('journalctl --flush');
      expect(r.stderr).not.toContain('---FOOTBAG-PROBLEM---');
    }
    const same = drive(world(), DROPIN);
    expect(same.status, same.stderr).toBe(0);
    expect(same.stdout).not.toContain('systemctl');
  });

  // Defect caught: a restart that failed recorded as done, because the file is
  // in place, so no later deploy ever tries again.
  it('warns when the journal did not take the setting, and leaves the next deploy to retry', () => {
    const r = drive(world(), null, true);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REACHED');
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- WARN .*journal/m);
    expect(r.live).toBeNull();
  });
});

describe('the journal retention setting', () => {
  const REPO = process.cwd();
  const dropin = readFileSync(join(REPO, 'ops/journald/footbag.conf'), 'utf8');
  const setting = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(dropin)?.[1];

  // Defect caught: a deploy or a disk reclaim trimming the journal by age, or
  // to less than the cap, which discards the history the setting keeps.
  it('is persistent, ninety days, capped, and every trim stops at the same cap', () => {
    expect(setting('Storage')).toBe('persistent');
    expect(setting('MaxRetentionSec')).toBe('90day');
    expect(setting('SystemMaxUse')).toBe('1G');
    // journald deletes whole files, so a month in one file would take the
    // newer entries in it away with the oldest.
    expect(setting('MaxFileSec')).toBe('1day');
    for (const rel of ['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh', 'scripts/internal/reclaim-host-disk-remote.sh', ...HALVES]) {
      const text = readFileSync(join(REPO, rel), 'utf8');
      const trims = [...text.matchAll(/--vacuum-\S+/g)].map((m) => m[0].replace(/['"].*$/, ''));
      for (const t of trims) expect(t, rel).toBe(`--vacuum-size=${setting('SystemMaxUse')}`);
    }
  });

  // Defect caught: an operator short of disk handed an ssh line with no pinned
  // host key, no backup check and no confirmation.
  it.each(HALVES)('%s names the reclaim script when the disk is too full', (rel) => {
    const said = readFileSync(join(REPO, rel), 'utf8').split('\n').filter((l) => l.includes('Recommendation:'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('bash scripts/reclaim-host-disk.sh --target');
    expect(said[0]).toContain('--apply');
    expect(said[0]).not.toMatch(/ssh |journalctl/);
  });
});

describe('scripts/internal/deploy-rebuild-remote.sh stops before replacing the database', () => {
  const HALF = 'scripts/internal/deploy-rebuild-remote.sh';

  function driveStop(running: boolean, downFails = false) {
    const dir = world();
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      'DB_PATH=/srv/footbag/db/footbag.db',
      `systemctl() { case "$1" in stop) echo "Failed to stop footbag.service: Transaction for footbag.service/stop is destructive" >&2; return 1 ;; is-active) return ${running ? 0 : 3} ;; esac; }`,
      `compose_cmd() { case "$1" in down) ${downFails ? 'echo "fixture compose down failed" >&2; return 1' : 'return 0'} ;; ps) ${running ? 'echo running-container-id' : ':'} ;; esac; }`,
      stretch(HALF, '# The database is replaced only under a stopped service', 'printf \'%s\\n\' "${down_out:-}"'),
      'echo REACHED-DB-REPLACE',
    ]);
  }

  // Defect caught: a stop that failed swallowed, and the database replaced under
  // a service still writing to it, which is how the replace becomes corruption.
  it('refuses the replace with systemd\'s message when the service is still running', () => {
    const r = driveStop(true);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('REACHED-DB-REPLACE');
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR footbag\.service did not stop, so the database was not replaced under a running service: Failed to stop footbag\.service/m);
  });

  // A fresh host has no unit yet, so the stop fails with nothing running.
  it('goes ahead, with a warning, when the stop failed but nothing is running', () => {
    const r = driveStop(false);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REACHED-DB-REPLACE');
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- WARN systemctl stop footbag failed, but the service is not running/m);
  });

  function driveDf(df: string) {
    const dir = world();
    return runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      `df() { ${df}; }`,
      stretch(HALF, 'SRV_DF_OUT=', 'fi'),
      'if (( SRV_AVAIL_KB < 512000 )); then echo LOW; fi',
      'echo "REACHED avail=${SRV_AVAIL_KB}"',
    ]);
  }

  // Defect caught: a free-space read that failed leaving an empty number, which
  // skipped the check and replaced the database on a disk nobody measured.
  it('stops with an error when it cannot measure the free space', () => {
    const r = driveDf('echo "df: /srv/footbag: No such file or directory" >&2; return 1');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('REACHED');
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR could not measure the free space on \/srv\/footbag.*No such file or directory/m);
  });

  it('reads the free space when df answers', () => {
    const r = driveDf("printf ' Avail\\n 9000000\\n'");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('REACHED avail=9000000');
  });
});

describe('scripts/internal/deploy-rebuild-remote.sh declares the replaced database to the backups', () => {
  const HALF = 'scripts/internal/deploy-rebuild-remote.sh';

  function driveReplace(markerDirWritable: boolean) {
    const dir = world();
    const dbDir = join(dir, 'db');
    mkdirSync(dbDir);
    writeFileSync(join(dir, 'new.db'), 'rebuilt');
    if (!markerDirWritable) mkdirSync(join(dbDir, '.declared-restore'));
    const r = runScript(dir, [
      'set -euo pipefail',
      `source ${JSON.stringify(REMOTE_REPORT_LIB)}`,
      `NEW_DB=${JSON.stringify(join(dir, 'new.db'))}`,
      `DB_PATH=${JSON.stringify(join(dbDir, 'footbag.db'))}`,
      // Ownership flags need root; the copy is what the excerpt depends on.
      'install() { cp "${@: -2:1}" "${@: -1}"; }',
      stretch(HALF, 'install -o root -g root -m 600 "$NEW_DB" "${DB_PATH}.incoming.$$"', 'fi'),
      'echo REACHED-AFTER-MARKER',
      'crr_finish',
    ]);
    return { ...r, marker: join(dbDir, '.declared-restore') };
  }

  // Defect caught: after a rebuild deploy every backup refuses the new database
  // as not continuing the stored history, so the host takes no backups at all;
  // or the marker it leaves cannot be read as unexpired by the backup.
  it('leaves a six-hour marker beside the database it installed', () => {
    const before = Math.floor(Date.now() / 1000);
    const r = driveReplace(true);

    expect(r.status, r.stderr).toBe(0);
    const fields = Object.fromEntries(readFileSync(r.marker, 'utf8').trim().split('\n')
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    expect(fields.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(fields.by).toBe('deploy-rebuild.sh');
    // budget-is-the-contract: the marker's own six-hour lifetime.
    expect(Number(fields.expires)).toBeGreaterThanOrEqual(before + 6 * 3600);
    expect(Number(fields.expires)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 6 * 3600);
  });

  // Defect caught: a marker that could not be written passed silently, and the
  // first sign was the failing-backup alarm fifteen minutes later.
  it('reports an error when the marker cannot be written', () => {
    const r = driveReplace(false);

    expect(r.stdout).toContain('REACHED-AFTER-MARKER');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR could not write .*\.declared-restore/m);
  });
});
