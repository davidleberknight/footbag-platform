/**
 * The production release gate, proved against a throwaway repository.
 *
 * Contract: a production release ships only exactly what continuous integration
 * proved. The gate allows a tree only when it is clean, its origin is the
 * canonical repository, main contains its HEAD, and every run of the CI
 * aggregate check on that commit succeeded. A HEAD that is an earlier commit of
 * main is a rollback to a commit CI proved, and is allowed with a warning.
 * SKIP_SMOKE and the schema-drift and lock-holder escape hatches are refused,
 * and the test seam is never honoured outside the standalone check. Staging is
 * no part of a production release: nothing about it is read, required or warned
 * about. Every failing rule is named, and a question that cannot be answered is
 * a refusal. The standalone check and the deploy form apply the same rules.
 *
 * Each case builds a repository whose origin names the canonical repository and
 * resolves, through git's insteadOf, to a local bare repository; copies in the
 * shipped gate; and runs the copy. gh is a stub that answers only when called
 * the way the gate must call it, so a gate asking the wrong question gets no
 * answer and refuses.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const REPO_ROOT = process.cwd();
const CANONICAL = 'davidleberknight/footbag-platform';
const CHECK = 'Type-check and test';
const SHIPPED = [
  'scripts/verify-production-release.sh',
  'scripts/lib/production-release-gate.sh',
  'scripts/lib/closing-report.sh',
  'scripts/lib/closing-report-remote.sh',
  'scripts/lib/verdict-banner.sh',
];
const ESCAPE_HATCHES = ['FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK', 'FOOTBAG_KEEP_DB_ACK_SCHEMA_DRIFT', 'FOOTBAG_AUTO_KILL_DB_LOCK_HOLDERS'];
const SEAM = 'FOOTBAG_GH_BIN';

const scratch: string[] = [];
afterAll(() => scratch.forEach((s) => removeScratch(s)));

function sh(cwd: string, cmd: string, args: string[]): string {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', ...SPAWN_GUARD });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

interface Fixture {
  work: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  head: () => string;
  answerCi: (conclusions: string[] | null) => void;
}

function fixture(): Fixture {
  const dir = createScratchDir('release-gate');
  scratch.push(dir);
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  sh(dir, 'git', ['init', '-q', '--bare', origin]);
  sh(dir, 'git', ['init', '-q', '-b', 'main', work]);
  sh(work, 'git', ['config', 'user.email', 'gate@example.com']);
  sh(work, 'git', ['config', 'user.name', 'Gate Test']);
  for (const rel of SHIPPED) {
    mkdirSync(join(work, rel, '..'), { recursive: true });
    copyFileSync(join(REPO_ROOT, rel), join(work, rel));
  }
  sh(work, 'git', ['add', '-A']);
  sh(work, 'git', ['commit', '-q', '-m', 'release candidate']);
  const url = `git@github.com:${CANONICAL}.git`;
  sh(work, 'git', ['remote', 'add', 'origin', url]);
  sh(work, 'git', ['config', `url.${origin}.insteadOf`, url]);
  sh(work, 'git', ['push', '-q', 'origin', 'main']);
  const head = (): string => sh(work, 'git', ['rev-parse', 'HEAD']);

  // Answers for whatever commit HEAD is when the gate asks, the way the GitHub
  // API does: a check-runs payload, with the gate's own --jq program run over it,
  // so the filter that tells a finished run from a running one is what is
  // judged. A run still going has a null conclusion. The payload also carries an
  // unrelated check, finished red, which a filter selecting the wrong check reads.
  const answerCi = (conclusions: string[] | null): void => {
    const runs = conclusions?.map((c) => (c === 'in_progress'
      ? { name: CHECK, status: 'in_progress', conclusion: null }
      : { name: CHECK, status: 'completed', conclusion: c })) ?? [];
    const payload = JSON.stringify({ check_runs: [...runs, { name: 'Some other check', status: 'completed', conclusion: 'failure' }] });
    writeFileSync(
      join(bin, 'gh'),
      conclusions === null
        ? '#!/usr/bin/env bash\necho "gh: not signed in" >&2\nexit 1\n'
        : '#!/usr/bin/env bash\n'
          + `head="$(git rev-parse HEAD)"\n`
          + `[[ "$1" == api && "$2" == "repos/${CANONICAL}/commits/\${head}/check-runs" ]] || exit 1\n`
          + 'prog=""; while (( $# )); do [[ "$1" == --jq ]] && { prog="$2"; shift; }; shift; done\n'
          + '[[ -n "$prog" ]] || exit 1\n'
          + `jq -r "$prog" <<< ${JSON.stringify(payload)}\n`,
      { mode: 0o755 },
    );
  };
  answerCi(['success']);

  const env: NodeJS.ProcessEnv = { ...process.env, [SEAM]: join(bin, 'gh') };
  for (const k of ['SKIP_SMOKE', ...ESCAPE_HATCHES]) delete env[k];
  return { work, bin, env, head, answerCi };
}

/** The staging-first reminder the shipped library exports. */
function reminder(): string {
  const lib = join(REPO_ROOT, 'scripts/lib/production-release-gate.sh');
  const res = spawnSync('bash', ['-c', `source "${lib}"; printf '%s' "$PRODUCTION_STAGING_FIRST_REMINDER"`], { encoding: 'utf8', ...SPAWN_GUARD });
  expect(res.stdout, 'the library exports the reminder').not.toBe('');
  return res.stdout;
}

/**
 * The exit of a run that passed every rule with the seam standing in for gh:
 * not proved, since CI was never asked, and distinct from a refusal (1) and an
 * argument error (2). Every pass case in this file runs under the seam.
 */
const SEAM_PASS = 3;

function runGate(f: Fixture, extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('bash', [join(f.work, 'scripts/verify-production-release.sh')], {
    cwd: f.work, encoding: 'utf8', env: { ...process.env, ...f.env, ...extraEnv }, ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function expectRefused(f: Fixture, fragment: string, extraEnv: Record<string, string> = {}): void {
  const res = runGate(f, extraEnv);
  expect(res.status, res.stderr).toBe(1);
  expect(res.stderr).toContain(fragment);
}

/** The closing report a standalone check ends with: everything after its heading. */
function closingReport(stderr: string): string {
  const at = stderr.lastIndexOf('==== Closing report: verify-production-release.sh ====');
  expect(at, `the check ends with a closing report:\n${stderr}`).toBeGreaterThan(-1);
  return stderr.slice(at);
}

/** Adds a commit to main and pushes it, so the fixture's first commit becomes an earlier commit of main. */
function advanceMain(f: Fixture): void {
  writeFileSync(join(f.work, 'later.txt'), 'later\n');
  sh(f.work, 'git', ['add', '-A']);
  sh(f.work, 'git', ['commit', '-q', '-m', 'a later release']);
  sh(f.work, 'git', ['push', '-q', 'origin', 'main']);
}

describe('the production release gate', () => {
  // Defect caught: a tree that meets every rule is refused, so production can
  // never be deployed.
  it('passes a clean tree at the tip of the canonical main with CI green', () => {
    const res = runGate(fixture());
    expect(res.status, res.stderr).toBe(SEAM_PASS);
    expect(res.stderr).toContain(`TEST SEAM: ${SEAM}=`);
    expect(res.stderr).not.toContain('WARNING');
  });

  // Defect caught: a production release is held to staging. The fixture gives
  // the gate no staging host and no staging pass of any kind.
  it('passes with nothing known about staging, and names no staging rule in its output', () => {
    const res = runGate(fixture());
    expect(res.status, res.stderr).toBe(SEAM_PASS);
    expect(`${res.stdout}${res.stderr}`.toLowerCase()).not.toContain('staging');
  });

  // Defect caught: uncommitted changes ship, bytes no test has seen.
  it('refuses a working tree with uncommitted changes', () => {
    const f = fixture();
    writeFileSync(join(f.work, 'scratch.txt'), 'uncommitted\n');
    expectRefused(f, 'the working tree is not clean');
  });

  // Defect caught: a fork's main and a fork's CI stand in for the real ones.
  it('refuses an origin that is not the canonical repository', () => {
    const f = fixture();
    sh(f.work, 'git', ['config', 'remote.origin.url', 'git@github.com:someone/footbag-platform.git']);
    expectRefused(f, "origin is 'someone/footbag-platform'");
  });

  // Defect caught: a commit main does not have ships, so production runs code CI
  // never proved on main.
  it('refuses a HEAD that main does not contain', () => {
    const f = fixture();
    writeFileSync(join(f.work, 'extra.txt'), 'x\n');
    sh(f.work, 'git', ['add', '-A']);
    sh(f.work, 'git', ['commit', '-q', '-m', 'not pushed']);
    expectRefused(f, 'is not on main');
  });

  // Defect caught: rolling production back to a commit CI already proved is
  // refused, so the fastest safe answer to a bad release is unavailable; or it
  // passes silently, so nobody notices production moved backwards.
  it('allows an earlier commit of main, as a rollback, with a warning', () => {
    const f = fixture();
    const earlier = f.head();
    advanceMain(f);
    sh(f.work, 'git', ['checkout', '-q', earlier]);
    const res = runGate(f);
    expect(res.status, res.stderr).toBe(SEAM_PASS);
    expect(res.stderr).toContain('is an earlier commit of main, not its tip');
    expect(res.stderr).toContain('rolls production back');
    // Defect caught: a rollback ships an earlier commit nobody re-proved on
    // staging, because the warning never says staging comes first for it.
    const warning = res.stderr.split('\n').find((l) => l.includes('is an earlier commit of main')) ?? '';
    expect(warning).toContain(reminder());
  });

  // Defect caught: the reminder is printed on stdout, where a wrapper, a CI job
  // or an agent session capturing the deploy's output swallows it, or reads
  // staging to decide whether to print.
  it('prints the staging-first reminder on stderr only, reading nothing', () => {
    const lib = join(REPO_ROOT, 'scripts/lib/production-release-gate.sh');
    // No command reachable once sourced, so a reminder that asked git, ssh or
    // anything else about staging fails here.
    const res = spawnSync('bash', ['-c', `source "${lib}"; PATH=/nonexistent; production_staging_first_reminder`], {
      encoding: 'utf8', ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe('');
    expect(res.stderr).toContain(reminder());
  });

  // Defect caught: an unreachable remote is taken as "HEAD is on main".
  it('refuses when main cannot be fetched', () => {
    const f = fixture();
    sh(f.work, 'git', ['config', `url.${join(f.work, '..', 'missing.git')}.insteadOf`, `git@github.com:${CANONICAL}.git`]);
    sh(f.work, 'git', ['config', '--unset-all', `url.${join(f.work, '..', 'origin.git')}.insteadOf`]);
    expectRefused(f, 'could not fetch main');
  });

  it('refuses a commit whose CI check did not succeed', () => {
    const f = fixture();
    f.answerCi(['failure']);
    expectRefused(f, 'finished red (failure)');
  });

  // Defect caught: an older green run of the same check hides a newer red one.
  it('refuses when any run of the CI check did not succeed', () => {
    const f = fixture();
    f.answerCi(['success', 'failure']);
    expectRefused(f, 'finished red (failure,success)');
  });

  // Defect caught: a run that was cancelled, timed out or is still going is taken
  // for green, because only an explicit failure is refused.
  it('refuses a CI check that was cancelled, timed out, or has not finished', () => {
    for (const conclusion of ['cancelled', 'timed_out']) {
      const f = fixture();
      f.answerCi([conclusion]);
      expectRefused(f, `finished red (${conclusion})`);
    }
    const f = fixture();
    f.answerCi(['in_progress']);
    expectRefused(f, 'is not green on every run yet (in_progress)');
  });

  // Defect caught: an unreadable CI verdict, as for an unpushed commit, is
  // treated as a pass.
  it('refuses when the CI check cannot be read', () => {
    const f = fixture();
    f.answerCi(null);
    expectRefused(f, 'could not be read');
  });

  // Defect caught: an escape hatch left exported in the operator's shell ships
  // production code past the schema-drift check, or kills whatever holds the
  // live database's lock, with nothing asking.
  it('refuses each schema-drift and lock-holder escape hatch', () => {
    for (const hatch of ESCAPE_HATCHES) {
      const f = fixture();
      expect(runGate(f).status, 'the fixture passes without it').toBe(SEAM_PASS);
      expectRefused(f, `${hatch} is set`, { [hatch]: '1' });
      // Refused whatever the value: one that reads as "off" is no reason to guess.
      expectRefused(f, `${hatch} is set`, { [hatch]: 'no' });
      expectRefused(f, `${hatch} is set`, { [hatch]: '0' });
    }
  });

  it('refuses SKIP_SMOKE, naming production as what the smoke protects', () => {
    const f = fixture();
    expectRefused(f, 'SKIP_SMOKE=yes', { SKIP_SMOKE: 'yes' });
    // Defect caught: the refusal tells the operator a production deploy checks
    // staging first, which it does not; the smoke it protects is production's own.
    const smokeLine = runGate(f, { SKIP_SMOKE: 'yes' }).stderr.split('\n').find((l) => l.includes('SKIP_SMOKE=yes')) ?? '';
    expect(smokeLine).not.toContain('staging');
  });

  it('names every failing rule at once, not only the first', () => {
    const f = fixture();
    f.answerCi(['failure']);
    writeFileSync(join(f.work, 'scratch.txt'), 'x\n');
    const res = runGate(f, { SKIP_SMOKE: 'yes' });
    expect(res.status).toBe(1);
    for (const rule of ['SKIP_SMOKE=yes', 'not clean', 'finished red']) {
      expect(res.stderr, rule).toContain(rule);
    }
  });

  // Defect caught: an exported fake gh makes the check report a CI result it
  // does not have.
  it('refuses the test seam when seams are not allowed', () => {
    const f = fixture();
    const res = spawnSync('bash', ['-c', 'source scripts/lib/production-release-gate.sh && production_release_gate_require "$PWD"'], {
      cwd: f.work, encoding: 'utf8', env: { ...process.env, ...f.env }, ...SPAWN_GUARD,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`${SEAM} is set; test seams are never honoured on a production deploy`);
  });
});

/**
 * The standalone check's closing report. A sitting's log is read from the end,
 * so a refusal names its rules there and a pass says so with no warning.
 */
describe('the standalone check\'s closing report', () => {
  // Defect caught: a run whose CI answer came from a stand-in for gh says the
  // tree may ship and exits 0, so a sitting or a wrapper with the seam exported
  // records a production release check as passed when CI was never asked.
  it('ends a pass under the stand-in as synthetic, not done, claiming nothing about CI', () => {
    const res = runGate(fixture());
    expect(res.status, res.stderr).toBe(SEAM_PASS);
    expect(res.stdout).not.toContain('PASS:');
    const report = closingReport(res.stderr);
    expect(report).toContain('No errors or warnings.');
    expect(report).not.toMatch(/Proven:\n {2}- this tree may ship to production/);
    expect(report).toMatch(/## VERDICT: SYNTHETIC +\(exit 3\)/);
  });

  // Defect caught: a refused tree ends on a bare exit 1, so the sitting's log
  // never says which rule refused it.
  it('names every refusing rule in the report of a refusal', () => {
    const f = fixture();
    f.answerCi(['failure']);
    writeFileSync(join(f.work, 'scratch.txt'), 'x\n');
    const res = runGate(f, { SKIP_SMOKE: 'yes' });
    expect(res.status).toBe(1);
    const report = closingReport(res.stderr);
    expect(report).toMatch(/Errors \(3\):/);
    for (const rule of ['SKIP_SMOKE=yes', 'the working tree is not clean', 'finished red (failure)']) {
      expect(report, rule).toContain(rule);
    }
    expect(report).toMatch(/## VERDICT: FAILED +\(exit 1\)/);
  });

  // Defect caught: a rollback passes with its warning shown only mid-stream,
  // so nobody reading the end notices production is moving backwards.
  it('lists the rollback warning on a run that otherwise passes', () => {
    const f = fixture();
    const earlier = f.head();
    advanceMain(f);
    sh(f.work, 'git', ['checkout', '-q', earlier]);
    const res = runGate(f);
    expect(res.status, res.stderr).toBe(SEAM_PASS);
    const report = closingReport(res.stderr);
    expect(report).toMatch(/Warnings \(1\):\n {2}- HEAD \([0-9a-f]{12}\) is an earlier commit of main/);
    expect(report).toMatch(/## VERDICT: SYNTHETIC +\(exit 3\)/);
  });

  // Defect caught: an argument refusal ends without its reason in the report,
  // or with an exit a caller cannot tell from a refused tree.
  it('names an unknown argument in the report and exits 2', () => {
    const f = fixture();
    const res = spawnSync('bash', [join(f.work, 'scripts/verify-production-release.sh'), '--bogus'], {
      cwd: f.work, encoding: 'utf8', env: { ...process.env, ...f.env }, ...SPAWN_GUARD,
    });
    expect(res.status).toBe(2);
    expect(closingReport(res.stderr ?? '')).toContain("- unknown argument '--bogus'");
  });
});

/**
 * The deploy form, run the way a deploy runs it: no seam, so gh is the fixture's
 * stub found on PATH.
 */
function runDeploy(f: Fixture, extraEnv: Record<string, string> = {}): { rc: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...f.env, PATH: `${f.bin}:${process.env.PATH ?? ''}`, ...extraEnv };
  if (!(SEAM in extraEnv)) delete env[SEAM];
  const res = spawnSync('bash', ['-c', 'source scripts/lib/production-release-gate.sh; production_release_gate_deploy "$PWD"; echo "rc=$?"'], {
    cwd: f.work, encoding: 'utf8', env, ...SPAWN_GUARD,
  });
  return { rc: (res.stdout ?? '').trim(), stderr: res.stderr ?? '' };
}

describe('the pins a production host is held to', () => {
  // Defect caught: a caller that does not stop on an unset value takes the
  // reader's success and sends an empty pin, or the reader quietly takes the
  // commit's own list for a key main lacks.
  it('reads them from main, and refuses, naming it, a key only the commit carries', () => {
    const f = fixture();
    mkdirSync(join(f.work, 'ops'));
    writeFileSync(join(f.work, 'ops/tool-versions.env'), 'SQLITE_VERSION=3.51.2\n');
    sh(f.work, 'git', ['add', '-A']);
    sh(f.work, 'git', ['commit', '-q', '-m', 'main pins sqlite only']);
    sh(f.work, 'git', ['push', '-q', 'origin', 'main']);
    writeFileSync(join(f.work, 'ops/tool-versions.env'), 'SQLITE_VERSION=3.40.0\nCOMPOSE_VERSION=v5.1.0\n');
    sh(f.work, 'git', ['commit', '-q', '-am', 'the commit carries more']);
    const lib = join(f.work, 'scripts/lib/production-release-gate.sh');
    const read = (keys: string) => spawnSync('bash', ['-c',
      `source "${lib}"; production_main_tool_pins "$1" ${keys}; echo "rc=$? sqlite=\${PRG_MAIN_PINS[SQLITE_VERSION]:-}"`, 'reader', f.work,
    ], { encoding: 'utf8', ...SPAWN_GUARD });
    const ok = read('SQLITE_VERSION');
    expect(ok.stdout.trim(), ok.stderr).toBe('rc=0 sqlite=3.51.2');
    const refused = read('SQLITE_VERSION COMPOSE_VERSION');
    expect(refused.stdout.trim()).toMatch(/^rc=1 /);
    expect(refused.stderr).toContain('no real value for COMPOSE_VERSION');
  });
});

describe('the release rules on a production deploy', () => {
  // Defect caught: a deploy ships what CI never proved: uncommitted changes, a
  // commit main does not have, or a commit whose CI has not finished green.
  it('refuses uncommitted, unpushed and unproven work', () => {
    const cases: Array<[string, (f: Fixture) => void, string]> = [
      ['uncommitted', (f) => writeFileSync(join(f.work, 'scratch.txt'), 'x\n'), 'not clean'],
      ['unpushed', (f) => {
        writeFileSync(join(f.work, 'extra.txt'), 'x\n');
        sh(f.work, 'git', ['add', '-A']);
        sh(f.work, 'git', ['commit', '-q', '-m', 'not pushed']);
      }, 'is not on main'],
      ['CI still running', (f) => f.answerCi(['in_progress']), 'not green on every run yet'],
      ['CI unreadable', (f) => f.answerCi(null), 'could not be read'],
    ];
    for (const [name, arrange, fragment] of cases) {
      const f = fixture();
      arrange(f);
      const res = runDeploy(f);
      expect(res.rc, `${name}: ${res.stderr}`).toBe('rc=1');
      expect(res.stderr, name).toContain('ERROR: this tree may not ship to production:');
      expect(res.stderr, name).toContain(fragment);
      expect(res.stderr.toLowerCase(), name).not.toContain('staging');
    }
  });

  // Defect caught: a safety step switched off, a fork, or red CI ships.
  it('refuses each safety override, a fork origin and red CI', () => {
    const cases: Array<[string, (f: Fixture) => Record<string, string>, string]> = [
      ['SKIP_SMOKE', () => ({ SKIP_SMOKE: 'yes' }), 'SKIP_SMOKE=yes'],
      ...ESCAPE_HATCHES.map((h): [string, (f: Fixture) => Record<string, string>, string] => [h, () => ({ [h]: '0' }), `${h} is set`]),
      ['a fork origin', (f) => {
        sh(f.work, 'git', ['config', 'remote.origin.url', 'git@github.com:someone/footbag-platform.git']);
        return {};
      }, "origin is 'someone/footbag-platform'"],
      ['CI finished red', (f) => { f.answerCi(['success', 'failure']); return {}; }, 'finished red (failure,success)'],
    ];
    for (const [name, arrange, fragment] of cases) {
      const f = fixture();
      const res = runDeploy(f, arrange(f));
      expect(res.rc, `${name}: ${res.stderr}`).toBe('rc=1');
      expect(res.stderr, name).toContain(fragment);
    }
  });

  it('allows a clean tree at the tip of main with CI green', () => {
    const res = runDeploy(fixture());
    expect(res.rc, res.stderr).toBe('rc=0');
    expect(res.stderr).toContain('== Production release gate: clean, on main, CI green on every run for this commit.');
  });

  // Defect caught: on a deploy, an exported fake gh is honoured, so the deploy
  // reports a CI result it does not have.
  it('never honours the test seam, and refuses on it', () => {
    const f = fixture();
    const res = runDeploy(f, { [SEAM]: f.env[SEAM] as string });
    expect(res.rc, res.stderr).toBe('rc=1');
    expect(res.stderr).toContain(`${SEAM} is set; test seams are never honoured on a production deploy`);
    expect(res.stderr).not.toContain(`TEST SEAM: ${SEAM}=`);
  });
});

/**
 * The one relaxation: while the production-live marker reads exactly "false",
 * CI that has not finished warns instead of refusing. aws is a stub on PATH that
 * answers only the marker read, as gh is; a stub given no answer fails the way
 * an unreadable parameter does.
 */
describe('unfinished CI before go-live', () => {
  const MARKER = '/footbag/production/app/production_live';
  const WARNED = 'has not finished for';

  function marker(f: Fixture, answer: string | null): void {
    writeFileSync(
      join(f.bin, 'aws'),
      '#!/usr/bin/env bash\n'
        + `printf 'called\\n' >> ${JSON.stringify(join(f.bin, 'aws-calls'))}\n`
        + `[[ "$1 $2" == "ssm get-parameter" && " $* " == *" --name ${MARKER} "* && " $* " == *" --region us-east-1 "* ]] || exit 1\n`
        + (answer === null ? 'echo "AccessDenied" >&2; exit 1\n' : `printf '%s\\n' ${JSON.stringify(answer)}\n`),
      { mode: 0o755 },
    );
  }
  const onPath = (f: Fixture): Record<string, string> => ({ PATH: `${f.bin}:${process.env.PATH ?? ''}` });

  // Defect caught: testing on production before go-live waits out a CI run on
  // every fix, whether the run is still going or GitHub has not started it.
  it('lets a deploy go on with a warning while production is not live, claiming no green', () => {
    for (const answer of [['in_progress'], ['success', 'in_progress'], []]) {
      const f = fixture();
      f.answerCi(answer);
      marker(f, 'false');
      const res = runDeploy(f);
      expect(res.rc, `${answer}: ${res.stderr}`).toBe('rc=0');
      expect(res.stderr, `${answer}`).toContain(WARNED);
      expect(res.stderr, `${answer}`).not.toContain('CI green');
    }
  });

  // Defect caught: live production takes a commit CI has not proved, because the
  // marker reads live, says something nobody meant, or cannot be read at all.
  it('refuses unless the marker reads exactly false', () => {
    for (const answer of ['true', 'False', 'false ', 'falsey', 'None', '', null]) {
      const f = fixture();
      f.answerCi(['in_progress']);
      marker(f, answer);
      const res = runDeploy(f);
      expect(res.rc, `${answer}: ${res.stderr}`).toBe('rc=1');
      expect(res.stderr, `${answer}`).toContain('is not green on every run yet');
    }
  });

  // Defect caught: a marker read that failed is taken at its word, because it
  // printed something before it failed.
  it('refuses when the marker read fails, whatever it printed', () => {
    const f = fixture();
    f.answerCi(['in_progress']);
    writeFileSync(join(f.bin, 'aws'), '#!/usr/bin/env bash\necho false\nexit 1\n', { mode: 0o755 });
    const res = runDeploy(f);
    expect(res.rc, res.stderr).toBe('rc=1');
    expect(res.stderr).toContain('is not green on every run yet');
  });

  // Defect caught: the relaxation lets through what it was never meant to:
  // code CI has rejected, code with no record on main, a CI answer nobody
  // could read, or a safety step switched off.
  it('still refuses everything else while production is not live', () => {
    const cases: Array<[string, (f: Fixture) => Record<string, string>, string]> = [
      ['red CI', (f) => { f.answerCi(['failure']); return {}; }, 'finished red'],
      ['red beside running', (f) => { f.answerCi(['failure', 'in_progress']); return {}; }, 'finished red'],
      ['a cancelled run', (f) => { f.answerCi(['cancelled']); return {}; }, 'finished red'],
      ['CI unreadable', (f) => { f.answerCi(null); return {}; }, 'could not be read'],
      ['uncommitted', (f) => { writeFileSync(join(f.work, 'scratch.txt'), 'x\n'); return {}; }, 'not clean'],
      ['unpushed', (f) => {
        writeFileSync(join(f.work, 'extra.txt'), 'x\n');
        sh(f.work, 'git', ['add', '-A']);
        sh(f.work, 'git', ['commit', '-q', '-m', 'not pushed']);
        f.answerCi([]);
        return {};
      }, 'is not on main'],
      ['a fork', (f) => {
        sh(f.work, 'git', ['config', 'remote.origin.url', 'git@github.com:someone/footbag-platform.git']);
        return {};
      }, "origin is 'someone/footbag-platform'"],
      ['a safety switch', () => ({ SKIP_SMOKE: 'yes' }), 'SKIP_SMOKE=yes'],
    ];
    for (const [name, arrange, fragment] of cases) {
      const f = fixture();
      f.answerCi(['in_progress']);
      marker(f, 'false');
      const res = runDeploy(f, arrange(f));
      expect(res.rc, `${name}: ${res.stderr}`).toBe('rc=1');
      expect(res.stderr, name).toContain(fragment);
    }
  });

  // Defect caught: a deploy of proven code starts to depend on AWS answering.
  it('does not read the marker when CI is green', () => {
    const f = fixture();
    marker(f, 'true');
    expect(runDeploy(f).rc).toBe('rc=0');
    expect(existsSync(join(f.bin, 'aws-calls'))).toBe(false);
  });

  // Defect caught: stepping the host's operating system reports its commit as
  // proven by CI when CI had not finished.
  it('holds the Amazon Linux step to green CI', () => {
    const f = fixture();
    f.answerCi(['in_progress']);
    marker(f, 'false');
    const step = join(f.work, 'scripts/step-amazon-linux.sh');
    writeFileSync(step, 'source scripts/lib/production-release-gate.sh\nproduction_release_gate_deploy "$PWD"; echo "rc=$?"\n');
    sh(f.work, 'git', ['add', '-A']);
    sh(f.work, 'git', ['commit', '-q', '-m', 'the step']);
    sh(f.work, 'git', ['push', '-q', 'origin', 'main']);
    const env: NodeJS.ProcessEnv = { ...f.env, ...onPath(f) };
    delete env[SEAM];
    const res = spawnSync('bash', [step], { cwd: f.work, encoding: 'utf8', env, ...SPAWN_GUARD });
    expect(res.stdout.trim(), res.stderr).toBe('rc=1');
    expect(res.stderr).toContain('is not green on every run yet');
  });

  // Defect caught: the standalone check says CI proved a commit it did not, or
  // the final member load runs on code CI has not finished with.
  it('warns in the standalone check, claiming no CI result, and refuses it with --ci-green', () => {
    const f = fixture();
    f.answerCi(['in_progress']);
    marker(f, 'false');
    const env: NodeJS.ProcessEnv = { ...f.env, ...onPath(f) };
    delete env[SEAM];
    const check = (...args: string[]) => spawnSync('bash', [join(f.work, 'scripts/verify-production-release.sh'), ...args], {
      cwd: f.work, encoding: 'utf8', env, ...SPAWN_GUARD,
    });
    const relaxed = check();
    expect(relaxed.status, relaxed.stderr).toBe(0);
    const report = closingReport(relaxed.stderr);
    expect(report).toMatch(/Warnings \(1\):/);
    expect(report).toContain(WARNED);
    expect(report).not.toContain('succeeded on every run');
    expect(report).toMatch(/Not proven:[\s\S]*CI/);
    const strict = check('--ci-green');
    expect(strict.status).toBe(1);
    expect(closingReport(strict.stderr)).toContain('is not green on every run yet');
    f.answerCi(['success']);
    expect(check('--ci-green').status, 'green CI passes it').toBe(0);
  });
});

describe('where the gate is called', () => {
  // Defect caught: a production path ships without checking the rules, or
  // staging starts being checked against production's rules.
  it('checks the rules on every production shipping path, and only on its production branch', () => {
    const entry = readFileSync(join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf8');
    // A live line of its own, so a commented-out call does not count.
    const call = entry.search(/^\s*production_release_gate_deploy "\$SCRIPT_DIR" \|\| exit 1$/m);
    expect(call, 'deploy_to_aws.sh calls the gate on a live line').toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(entry.indexOf('if [[ "${DEPLOY_TARGET:-footbag-staging}" == "footbag-production" ]]; then'));
    // After the terminal check, and before the first prompt, so a refusal costs
    // no typed word and no password.
    expect(call).toBeGreaterThan(entry.indexOf('stdin/stdout/stderr are not all TTYs'));
    expect(call).toBeLessThan(entry.indexOf("Type 'APPLY' to confirm"));
    expect(call).toBeLessThan(entry.indexOf('Skip the media upload'));

    for (const leaf of ['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh']) {
      const text = readFileSync(join(REPO_ROOT, leaf), 'utf8');
      const block = /if \[\[ "\$REMOTE" == "footbag-production" \]\]; then\n(?:\s*#[^\n]*\n)*\s*source "\$\{REPO_ROOT\}\/scripts\/lib\/production-release-gate\.sh"\n\s*production_release_gate_deploy "\$REPO_ROOT" \|\| exit 1\nfi/;
      expect(text, leaf).toMatch(block);
      // Ahead of anything that reaches a host.
      expect(text.search(block), leaf).toBeLessThan(text.indexOf('require_pinned_known_hosts || exit 1'));
    }
    // deploy-migrate.sh ships production by handing off to deploy-code.sh, run
    // as a child on a live line, with the typed password on its stdin.
    expect(readFileSync(join(REPO_ROOT, 'scripts/deploy-migrate.sh'), 'utf8'))
      .toMatch(/^\s*bash "\$\{SCRIPT_DIR\}\/deploy-code\.sh" < <\(printf '%s\\n' "\$SUDO_PASS"\) \|\| deploy_rc=\$\?$/m);
  });
});
