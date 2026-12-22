/**
 * scripts/github-ruleset.sh -- the public repository's protect-main ruleset,
 * held to the committed copy.
 *
 * A ruleset switched off or loosened in the web interface leaves no record, so
 * what is pinned here is that the comparison sees what the ruleset does and
 * nothing else (GitHub's ids, links, timestamps and rule order are not drift,
 * while enforcement, a rule or a bypass entry is), that an apply writes the
 * committed copy to the right ruleset and judges itself by reading it back, and
 * that it writes nothing without a confirmation.
 *
 * Hermetic: gh is a stand-in keeping the repository's rulesets in a scratch
 * file, and the origin remote is supplied through the script's announced seam.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/github-ruleset.sh');
const COMMITTED = JSON.parse(readFileSync(join(process.cwd(), 'scripts/github-ruleset-protect-main.json'), 'utf-8'));
const REPO = 'example-owner/footbag-platform';
const scratch = createScratchDir('github-ruleset');
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * The shape `gh api repos/<repo>/rulesets/<id>` returns, from a capture of the
 * live repository on 2026-11-10, owner renamed. It carries a required status
 * check and a bypass entry and is disabled, so it differs from the committed
 * copy on every axis the comparison must see.
 */
const LIVE_CAPTURE = {
  id: 14395608,
  name: 'protect-main',
  target: 'branch',
  source_type: 'Repository',
  source: REPO,
  enforcement: 'disabled',
  conditions: { ref_name: { exclude: [], include: ['~DEFAULT_BRANCH'] } },
  rules: [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    {
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: false,
        do_not_enforce_on_create: false,
        required_status_checks: [{ context: 'Type-check and test', integration_id: 15368 }],
      },
    },
  ],
  node_id: 'RRS_lACqUmVwb3NpdG9yec5F9vaPzgDbqNg',
  created_at: '2026-03-27T15:27:45.684+13:00',
  updated_at: '2026-03-27T15:30:32.852+13:00',
  bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
  current_user_can_bypass: 'always',
  _links: { self: { href: `https://api.github.com/repos/${REPO}/rulesets/14395608` } },
};

/** The committed copy as GitHub would return it: bookkeeping added, rules in another order. */
const MATCHING = {
  ...COMMITTED,
  id: 14395608,
  source_type: 'Repository',
  source: REPO,
  node_id: 'RRS_x',
  created_at: '2026-03-27T15:27:45.684+13:00',
  updated_at: '2026-11-10T09:00:00.000+13:00',
  current_user_can_bypass: 'never',
  rules: [...COMMITTED.rules].reverse(),
};

/**
 * Other rulesets that apply to the default branch, each by a different
 * condition. The first is the shape of the disabled leftover the live
 * repository carried on 2026-11-24.
 */
const REACHING_MAIN = [
  {
    id: 13930881, name: 'Protect main and require PR workflow', target: 'branch', enforcement: 'disabled',
    conditions: { ref_name: { exclude: [], include: ['~DEFAULT_BRANCH'] } }, rules: [{ type: 'pull_request' }],
  },
  { id: 21, name: 'every branch', target: 'branch', enforcement: 'active', conditions: { ref_name: { exclude: [], include: ['~ALL'] } }, rules: [] },
  { id: 22, name: 'main by name', target: 'branch', enforcement: 'evaluate', conditions: { ref_name: { exclude: [], include: ['refs/heads/main'] } }, rules: [] },
];

/** Rulesets that never touch the default branch, which --apply must leave alone. */
const NOT_REACHING_MAIN = [
  { id: 31, name: 'release branches', target: 'branch', enforcement: 'active', conditions: { ref_name: { exclude: [], include: ['refs/heads/release/*'] } }, rules: [] },
  { id: 32, name: 'all tags', target: 'tag', enforcement: 'active', conditions: { ref_name: { exclude: [], include: ['~ALL'] } }, rules: [] },
];

const onBranches = (id: number, name: string, include: string[], exclude: string[] = []) => ({
  id, name, target: 'branch', enforcement: 'active', conditions: { ref_name: { include, exclude } }, rules: [{ type: 'pull_request' }],
});

/**
 * Rulesets whose conditions may or may not take in the default branch: an
 * include that could match it by a wildcard or an unknown keyword, or an
 * exclusion that could take it out again.
 */
const UNCLEAR_ON_MAIN = [
  onBranches(51, 'every top-level branch', ['refs/heads/*']),
  onBranches(52, 'one letter free', ['refs/heads/ma?n']),
  onBranches(53, 'a bracket set', ['refs/heads/[lm]ain']),
  onBranches(54, 'all but some', ['~ALL'], ['refs/heads/m*']),
  onBranches(55, 'a keyword this script does not know', ['~SOME_NEW_KEYWORD']),
  onBranches(56, 'an escaped letter', ['refs/heads/m\\ain']),
  onBranches(57, 'all but an escaped letter', ['~ALL'], ['refs/heads/m\\ain']),
];

/** Rulesets that name the default branch only to leave it out, which an exclusion always does. */
const EXCLUDING_MAIN = [
  onBranches(61, 'all but the default', ['~ALL'], ['~DEFAULT_BRANCH']),
  onBranches(62, 'all but main by name', ['refs/heads/*'], ['refs/heads/main']),
];

let dir: string;
let caseNo = 0;
const stateFile = () => join(dir, 'rulesets.json');
const callLog = () => join(dir, 'calls.log');

/**
 * gh, over a file holding the repository's rulesets as an array. A PUT or POST
 * stores the --input body under the ruleset's id; FAKE_GH_WRITE_IGNORED accepts
 * the write and keeps the old state, as a write GitHub silently narrowed would.
 */
function ghStub(): string {
  const path = join(dir, 'gh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `state=${JSON.stringify(stateFile())}`,
      `printf '%s\\n' "$*" >> ${JSON.stringify(callLog())}`,
      '[[ "$1" == api ]] || exit 64; shift',
      'method=GET; input=""',
      'while [[ $# -gt 0 ]]; do case "$1" in --method) method="$2"; shift 2 ;; --input) input="$2"; shift 2 ;; *) path="$1"; shift ;; esac; done',
      'case "$method $path" in',
      '  "GET repos/"*"/rulesets?per_page=100") jq "[.[] | {id, name}]" "$state" ;;',
      '  "GET repos/"*"/rulesets/"*) id="${path##*/}"; jq -e --argjson i "$id" ".[] | select(.id == \\$i)" "$state" || { echo "HTTP 404: Not Found" >&2; exit 1; } ;;',
      '  "GET repos/"*) echo "{\\"default_branch\\": \\"${FAKE_GH_DEFAULT_BRANCH:-main}\\"}" ;;',
      '  "DELETE repos/"*"/rulesets/"*)',
      '    [[ -n "${FAKE_GH_WRITE_IGNORED:-}" ]] && exit 0',
      '    id="${path##*/}"; jq --argjson i "$id" "[.[] | select(.id != \\$i)]" "$state" > "$state.new" && mv "$state.new" "$state" ;;',
      '  "PUT repos/"*"/rulesets/"*|"POST repos/"*"/rulesets")',
      '    [[ -n "${FAKE_GH_WRITE_IGNORED:-}" ]] && { echo "{}"; exit 0; }',
      '    id="${path##*/}"; [[ "$method" == POST ]] && id=777',
      '    jq --argjson i "$id" --slurpfile body "$input" "[.[] | select(.id != \\$i)] + [\\$body[0] + {id: \\$i, node_id: \\"RRS_new\\"}]" "$state" > "$state.new" && mv "$state.new" "$state"',
      '    echo "{}" ;;',
      '  *) echo "unexpected gh call: $method $path" >&2; exit 64 ;;',
      'esac',
    ].join('\n'),
  );
  chmodSync(path, 0o755);
  return path;
}

function run(args: string[], rulesets: unknown[], extra: Record<string, string> = {}) {
  writeFileSync(stateFile(), JSON.stringify(rulesets));
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    input: '',
    env: {
      ...process.env,
      GITHUB_RULESET_GH_BIN: ghStub(),
      GITHUB_RULESET_ORIGIN_URL: `git@github.com:${REPO}.git`,
      TMPDIR: dir,
      ...extra,
    },
    ...SPAWN_GUARD,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const calls = () => (existsSync(callLog()) ? readFileSync(callLog(), 'utf-8') : '');
const writesMade = () => calls().split('\n').filter((l) => /--method (PUT|POST|DELETE)/.test(l));
const stored = () => JSON.parse(readFileSync(stateFile(), 'utf-8')) as Array<Record<string, unknown>>;

beforeEach(() => {
  caseNo += 1;
  dir = join(scratch, `case-${caseNo}`);
  mkdirSync(dir, { recursive: true });
});

describe('github-ruleset.sh: arguments', () => {
  it('needs exactly one mode, and takes --yes only with --apply', () => {
    // Defect caught: a run that guesses whether to write, or a --yes that seems
    // to mean something on a read.
    expect(run([], [MATCHING]).status).toBe(2);
    expect(run(['--verify', '--apply'], [MATCHING]).status).toBe(2);
    expect(run(['--verify', '--yes'], [MATCHING]).status).toBe(2);
    expect(calls()).toBe('');
    expect(run(['--verify'], [MATCHING]).status).toBe(0);
  });

  it('names the repository from the origin remote in either URL form, and refuses one that is not GitHub', () => {
    // Defect caught: a ruleset written to the wrong repository, or a remote
    // that names none read as some default.
    for (const url of [
      `https://github.com/${REPO}.git`, `https://github.com/${REPO}`, `git@github.com:${REPO}.git`, `ssh://git@github.com/${REPO}.git`,
    ]) {
      rmSync(callLog(), { force: true });
      const r = run(['--verify'], [MATCHING], { GITHUB_RULESET_ORIGIN_URL: url });
      expect(r.status, url).toBe(0);
      expect(calls(), url).toContain(`repos/${REPO}/rulesets`);
    }
    const bad = run(['--verify'], [MATCHING], { GITHUB_RULESET_ORIGIN_URL: 'git@gitlab.com:someone/thing.git' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/not a GitHub repository/);
  });

  it('never prints a credential carried in the origin URL, whether or not the URL is GitHub', () => {
    // Defect caught: a token stored in the remote as user:token@ printed into
    // the terminal, a log or an agent transcript by a message that echoes the
    // remote.
    const token = 'not-a-real-token-value';
    const good = run(['--verify'], [MATCHING], { GITHUB_RULESET_ORIGIN_URL: `https://x-access-token:${token}@github.com/${REPO}.git` });
    expect(good.status, good.stderr).toBe(0);
    expect(calls()).toContain(`repos/${REPO}/rulesets`);
    const bad = run(['--verify'], [MATCHING], { GITHUB_RULESET_ORIGIN_URL: `https://someone:${token}@gitlab.com/someone/thing.git` });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/not a GitHub repository/);
    for (const r of [good, bad]) expect(`${r.stdout}${r.stderr}`).not.toContain(token);
  });
});

describe('github-ruleset.sh: --verify', () => {
  it("ignores GitHub's bookkeeping and rule order, and reports every real difference", () => {
    // Defect caught: a comparison that fails on ids and timestamps, so a healthy
    // ruleset always reads as drift; or one that misses a ruleset switched off,
    // a rule added or a bypass entry widened.
    expect(run(['--verify'], [MATCHING]).status).toBe(0);
    const drift = run(['--verify'], [LIVE_CAPTURE]);
    expect(drift.status).toBe(1);
    expect(drift.stdout).toMatch(/^[-+].*"enforcement"/m);
    expect(drift.stdout).toMatch(/^\+.*required_status_checks/m);
    expect(drift.stdout).toMatch(/^-.*"bypass_mode": "pull_request"/m);
    expect(drift.stdout).toMatch(/^\+.*"bypass_mode": "always"/m);
    expect(drift.stdout).not.toMatch(/updated_at|node_id/);
    expect(writesMade()).toEqual([]);
  });

  it('reports a main that does not yet require a pull request as a difference, writing nothing', () => {
    // Defect caught: a ruleset blocking only deletion and force pushes read as
    // matching the committed copy, so main stays open to direct pushes with
    // --verify reporting it healthy.
    const noPullRequest = { ...MATCHING, rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }] };
    const r = run(['--verify'], [noPullRequest]);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^-.*"type": "pull_request"/m);
    expect(r.stderr).toMatch(/differs from github-ruleset-protect-main\.json/);
    expect(writesMade()).toEqual([]);
  });

  it('reports a missing ruleset, and refuses two of the same name', () => {
    // Defect caught: no ruleset read as a match, or one of two duplicates
    // compared while the other goes on doing something else.
    const missing = run(['--verify'], [{ id: 1, name: 'something-else', rules: [] }]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/no ruleset named protect-main/);
    // Defect caught: before launch, when main takes direct pushes by design,
    // the missing ruleset read as an outage to fix now rather than the
    // expected pre-launch state that the post-launch switch-on closes.
    expect(missing.stderr).toMatch(/expected until pull requests are switched on after launch/);
    const twice = run(['--verify'], [MATCHING, { ...MATCHING, id: 2 }]);
    expect(twice.status).toBe(1);
    expect(twice.stderr).toMatch(/more than one ruleset named protect-main/);
  });

  it('reports every other ruleset that reaches the default branch, and none that does not', () => {
    // Defect caught: a second, unheld set of rules on main (a disabled leftover
    // that someone re-enables in the web interface) read as healthy, or a
    // ruleset on another branch or on tags reported and then deleted by --apply.
    const r = run(['--verify'], [MATCHING, ...REACHING_MAIN, ...NOT_REACHING_MAIN]);
    expect(r.status).toBe(1);
    for (const s of REACHING_MAIN) expect(r.stdout).toContain(`ruleset ${s.id}, "${s.name}"`);
    for (const s of NOT_REACHING_MAIN) expect(r.stdout).not.toContain(`ruleset ${s.id},`);
    expect(r.stderr).toMatch(new RegExp(`${REACHING_MAIN.length} other ruleset\\(s\\)`));
    expect(writesMade()).toEqual([]);
    expect(run(['--verify'], [MATCHING, ...NOT_REACHING_MAIN]).status).toBe(0);
  });

  it('names a ruleset whose wildcard may reach the default branch, and does not claim that none does', () => {
    // Defect caught: a second set of rules holding main by a wildcard, while
    // the run says it proved that no other ruleset reaches main.
    for (const s of UNCLEAR_ON_MAIN) {
      const r = run(['--verify'], [MATCHING, s]);
      expect(r.status, `${s.name}: ${r.stderr}`).toBe(3);
      expect(r.stdout, s.name).toContain(`ruleset ${s.id}, "${s.name}"`);
      expect(r.stderr, s.name).not.toMatch(/no other ruleset reaches/);
      expect(r.stderr, s.name).toMatch(/Not proven:\n {2}- whether 1 other ruleset\(s\)/);
    }
    // A known difference still decides the run beside one that cannot be
    // judged, which the report goes on listing as not proven.
    for (const known of [[MATCHING, REACHING_MAIN[0]], [LIVE_CAPTURE]]) {
      const r = run(['--verify'], [...known, UNCLEAR_ON_MAIN[0]]);
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/Not proven:\n {2}- whether 1 other ruleset\(s\)/);
    }
  });

  it('counts an exclusion: a ruleset that leaves the default branch out does not reach it', () => {
    // Defect caught: a ruleset kept for every other branch reported as a second
    // set of rules on main, or one whose exclusion names some other branch
    // taken for one that spares main.
    const healthy = run(['--verify'], [MATCHING, ...EXCLUDING_MAIN]);
    expect(healthy.status, healthy.stderr).toBe(0);
    for (const stillReaches of [
      onBranches(63, 'all but releases', ['~ALL'], ['refs/heads/release/*']),
      onBranches(64, 'releases, and main by name', ['refs/heads/release/*', 'refs/heads/main']),
    ]) {
      const r = run(['--verify'], [MATCHING, stillReaches]);
      expect(r.status, stillReaches.name).toBe(1);
      expect(r.stderr, stillReaches.name).toMatch(/1 other ruleset\(s\) .* reach main/);
    }
  });

  it('reports a single leftover ruleset as a difference', () => {
    // Defect caught: a count check that only fires on several leftovers, so
    // the one disabled leftover the repository really carries reads as healthy.
    const r = run(['--verify'], [MATCHING, REACHING_MAIN[0]]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/1 other ruleset\(s\)/);
  });

  it('matches a ruleset naming the default branch by the name the repository gives it', () => {
    // Defect caught: the default branch assumed to be main, so on a repository
    // whose default branch is named otherwise a ruleset naming that branch's
    // own ref is missed, and one naming main is reported though it touches
    // nothing the ruleset guards.
    const onTrunk = { ...REACHING_MAIN[2], id: 41, name: 'trunk by name', conditions: { ref_name: { exclude: [], include: ['refs/heads/trunk'] } } };
    const r = run(['--verify'], [MATCHING, onTrunk, REACHING_MAIN[2]], { FAKE_GH_DEFAULT_BRANCH: 'trunk' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('ruleset 41,');
    expect(r.stdout).not.toContain(`ruleset ${REACHING_MAIN[2].id},`);
  });
});

describe('github-ruleset.sh: --apply', () => {
  it('replaces the drifted ruleset with the committed copy, by its id, and proves it by reading back', () => {
    // Defect caught: a write to another ruleset, a write of something other
    // than the committed copy, or success claimed on GitHub's acceptance alone.
    const r = run(['--apply', '--yes'], [LIVE_CAPTURE, { id: 5, name: 'other' }]);
    expect(r.status, r.stderr).toBe(0);
    expect(writesMade()).toEqual([
      `api --method PUT repos/${REPO}/rulesets/14395608 --input ${join(process.cwd(), 'scripts/github-ruleset-protect-main.json')}`,
    ]);
    const after = stored().find((s) => s.id === 14395608);
    expect(after?.enforcement).toBe('active');
    expect(stored().find((s) => s.id === 5)).toEqual({ id: 5, name: 'other' });
  });

  it('creates the ruleset when there is none', () => {
    // Defect caught: an apply that can only update, leaving a deleted ruleset
    // deleted.
    const r = run(['--apply', '--yes'], []);
    expect(r.status, r.stderr).toBe(0);
    expect(writesMade()).toHaveLength(1);
    expect(writesMade()[0]).toMatch(new RegExp(`--method POST repos/${REPO}/rulesets --input`));
  });

  it('writes nothing when the live ruleset already matches', () => {
    // Defect caught: a re-run that rewrites a healthy setting every time.
    const r = run(['--apply', '--yes'], [MATCHING]);
    expect(r.status).toBe(0);
    expect(writesMade()).toEqual([]);
  });

  it('fails when GitHub accepts the write but the ruleset still differs', () => {
    // Defect caught: success judged by the API's status, which a write GitHub
    // narrowed or ignored also returns.
    const r = run(['--apply', '--yes'], [LIVE_CAPTURE], { FAKE_GH_WRITE_IGNORED: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/still differs/);
  });

  it('writes nothing without a confirmation, and refuses with no terminal and no --yes', () => {
    // Defect caught: a repository setting changed on nobody's word.
    const r = run(['--apply'], [LIVE_CAPTURE]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no terminal to confirm on/);
    expect(writesMade()).toEqual([]);
    const strays = run(['--apply'], [MATCHING, ...REACHING_MAIN]);
    expect(strays.status).toBe(1);
    expect(writesMade()).toEqual([]);
  });

  it('deletes every other ruleset that reaches the default branch, by its id, and leaves the rest', () => {
    // Defect caught: a leftover ruleset left on main to be re-enabled later,
    // a delete aimed at protect-main itself, or a ruleset on other branches or
    // on tags deleted along with the leftovers.
    const r = run(['--apply', '--yes'], [MATCHING, ...REACHING_MAIN, ...NOT_REACHING_MAIN]);
    expect(r.status, r.stderr).toBe(0);
    expect(writesMade().sort()).toEqual(REACHING_MAIN.map((s) => `api --method DELETE repos/${REPO}/rulesets/${s.id}`).sort());
    expect(stored().map((s) => s.id).sort()).toEqual([MATCHING.id, ...NOT_REACHING_MAIN.map((s) => s.id)].sort());
  });

  it('never deletes a ruleset that leaves the default branch out, or one it cannot judge', () => {
    // Defect caught: a ruleset guarding every branch but main, deleted for good
    // as though it were a leftover on main.
    const kept = [...EXCLUDING_MAIN, ...UNCLEAR_ON_MAIN];
    const r = run(['--apply', '--yes'], [LIVE_CAPTURE, REACHING_MAIN[0], ...kept]);
    expect(writesMade().filter((c) => c.includes('DELETE'))).toEqual([`api --method DELETE repos/${REPO}/rulesets/${REACHING_MAIN[0].id}`]);
    expect(stored().map((s) => s.id).sort()).toEqual([LIVE_CAPTURE.id, ...kept.map((s) => s.id)].sort());
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).not.toMatch(/no other ruleset reach/);

    // With nothing else to change there is nothing to confirm or write.
    rmSync(callLog(), { force: true });
    const idle = run(['--apply'], [MATCHING, UNCLEAR_ON_MAIN[0]]);
    expect(idle.status, idle.stderr).toBe(3);
    expect(writesMade()).toEqual([]);
  });

  it('fails when GitHub accepts a delete but the ruleset is still there', () => {
    // Defect caught: a delete judged done on the API's status alone, leaving a
    // second set of rules on main behind a run reported clean.
    const r = run(['--apply', '--yes'], [MATCHING, REACHING_MAIN[0]], { FAKE_GH_WRITE_IGNORED: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/still reach main/);
  });
});
