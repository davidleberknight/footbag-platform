/**
 * The member runner's account-ruling fit check, driven for real in a scratch tree.
 *
 * The recorded account rulings in the private checkout are fingerprinted against
 * the people and proposals they rule on. A fix to the source data can remove one
 * of those, and only the member load reads the rulings, so the mismatch used to
 * surface only at a deploy, quoted in its closing report as boilerplate. These
 * cases pin the read-only check the local rebuild runs, the preview build reaching
 * the same check, and a refusal whose last line names the rulings.
 *
 * The runner is copied into a scratch tree with a stand-in interpreter in the
 * place it looks for its virtual environment: the stand-in records each Python
 * step it is asked to run, writes the honours join, and reports the rulings as
 * fitting or not as the case sets. Inline `-c` programs go to the real python3,
 * so the runner's own summarising runs as written. The database is a real SQLite
 * file holding the one table the runner probes.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RUNNER_REL = 'legacy_data/member_data_scripts/run_legacy_members.sh';
const HAS_SQLITE = requireToolInCI('sqlite3');
const HAS_PYTHON = requireToolInCI('python3', '--version');

const RULING_FILES = [
  'stage_a_adjudication.csv',
  'entitlement_dispositions.csv',
  'person_link_holds.csv',
  'review_resolutions.csv',
];

// The stand-in interpreter. Every call is logged one per line as its argv. The
// honours join writes a one-row CSV carrying the board column the runner counts;
// the fit check writes the report the runner summarises and exits by STUB_FIT.
const STUB_PYTHON = `#!/usr/bin/env bash
if [[ "$1" == "-c" ]]; then exec python3 "$@"; fi
printf '%s\\n' "$*" >> "$STUB_LOG"
script="$(basename "$1")"
out=""; report=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --report) report="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$script" in
  extract_legacy_honors.py)
    printf 'legacy_member_id,legacy_was_board_at_cutover\\n1,0\\n' > "$out" ;;
  refit_rulings.py)
    {
      printf 'file,ruling,status,stored_fingerprint,fitted_fingerprint\\n'
      printf 'review_resolutions.csv,distinct a|b,current,x,x\\n'
      if [[ "$STUB_FIT" == "unfit" ]]; then
        printf 'person_link_holds.csv,duplicate_person master_person::gone1,group_or_candidate_gone,y,\\n'
      fi
    } > "$report"
    [[ "$STUB_FIT" == "unfit" ]] && exit 1
    exit 0 ;;
esac
exit 0
`;

function scaffold(opts: { rulings?: boolean } = {}): string {
  const { rulings = true } = opts;
  const root = createScratchDir('run-legacy-members');
  const mds = path.join(root, 'legacy_data/member_data_scripts');
  fs.mkdirSync(mds, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, RUNNER_REL), path.join(root, RUNNER_REL));
  const venvBin = path.join(root, 'legacy_data/footbag_venv/bin');
  fs.mkdirSync(venvBin, { recursive: true });
  fs.writeFileSync(path.join(venvBin, 'python'), STUB_PYTHON, { mode: 0o755 });
  const publish = path.join(root, 'footbag_private_repo/legacy-publish');
  fs.mkdirSync(publish, { recursive: true });
  fs.writeFileSync(path.join(publish, 'legacy_members.csv'), 'legacy_member_id\n1\n');
  const overrides = path.join(root, 'footbag_private_repo/private_data/stage_a_overrides');
  fs.mkdirSync(overrides, { recursive: true });
  if (rulings) {
    for (const f of RULING_FILES) fs.writeFileSync(path.join(overrides, f), 'header\nrow\n');
  }
  fs.mkdirSync(path.join(root, 'database'), { recursive: true });
  const db = spawnSync(
    'sqlite3',
    [path.join(root, 'database/footbag.db'),
      "CREATE TABLE historical_persons (person_id TEXT); INSERT INTO historical_persons VALUES ('p1');"],
    { encoding: 'utf-8', ...SPAWN_GUARD },
  );
  expect(db.status).toBe(0);
  return root;
}

function runRunner(root: string, args: string[], fit: 'fit' | 'unfit') {
  const log = path.join(root, 'python-calls.log');
  fs.writeFileSync(log, '');
  const env: Record<string, string | undefined> = {
    ...process.env,
    STUB_LOG: log,
    STUB_FIT: fit,
    FOOTBAG_DB_PATH: path.join(root, 'database/footbag.db'),
  };
  delete env.DEPLOY_TARGET;
  const r = spawnSync('bash', [path.join(root, RUNNER_REL), ...args], {
    cwd: root, env, encoding: 'utf-8', ...SPAWN_GUARD,
  });
  const calls = fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean);
  return { ...r, calls };
}

const lastLine = (s: string) => s.trimEnd().split('\n').pop() ?? '';

describe.skipIf(!HAS_SQLITE || !HAS_PYTHON)('run_legacy_members.sh account-ruling fit check', () => {
  let root = '';
  afterEach(() => { if (root) removeScratch(root); root = ''; });

  it('--check-rulings passes on fitting rulings, reading only, and leaves the load working copy alone', () => {
    // Defect: the check a local rebuild runs reaches the reconciliation or the
    // load, or overwrites the honours-joined copy the last load left under out/.
    root = scaffold();
    const r = runRunner(root, ['--check-rulings'], 'fit');
    expect(r.status, r.stderr).toBe(0);
    const scripts = r.calls.map((c) => path.basename(c.split(' ')[0]));
    expect(scripts).toEqual(['extract_legacy_honors.py', 'refit_rulings.py']);
    const refit = r.calls.find((c) => c.includes('refit_rulings.py')) ?? '';
    expect(refit).not.toMatch(/--apply/);
    expect(refit).not.toMatch(/legacy_members_final\.csv/);
    expect(fs.existsSync(path.join(root, 'legacy_data/member_data_scripts/out/legacy_members_final.csv'))).toBe(false);
  });

  it('--check-rulings refuses on a ruling that no longer fits, and its last line names the ruling', () => {
    // Defect: a source-data fix orphans a ruling and the run passes, or it fails
    // with a last line a closing report quotes as boilerplate, so the operator
    // cannot tell which ruling to fix without digging through the output.
    root = scaffold();
    const r = runRunner(root, ['--check-rulings'], 'unfit');
    expect(r.status).toBe(1);
    const last = lastLine(r.stderr);
    expect(last).toContain('person_link_holds.csv');
    expect(last).toContain('master_person::gone1');
    expect(last).toContain('group_or_candidate_gone');
    expect(last).not.toContain('distinct a|b');
  });

  it('--check-rulings refuses when the ruling files are missing instead of passing unchecked', () => {
    // Defect: a machine whose private checkout lacks the rulings reports the
    // check as passed, so the rebuild claims a fit nothing verified.
    root = scaffold({ rulings: false });
    const r = runRunner(root, ['--check-rulings'], 'fit');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/--check-rulings: REFUSING/);
    expect(r.calls.some((c) => c.includes('refit_rulings.py'))).toBe(false);
  });

  it('--check-rulings refuses a write flag', () => {
    // Defect: the read-only check accepts --apply and a caller believes it ran
    // the load, or the check quietly turns into one.
    root = scaffold();
    const r = runRunner(root, ['--check-rulings', '--apply'], 'fit');
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
  });

  it('--load --dry-run, the preview build, refuses on a ruling that no longer fits and passes on fitting ones', () => {
    // Defect: the preview exits before the fit check, so an --all-data preview
    // build reports success and the mismatch waits for the real deploy.
    root = scaffold();
    const bad = runRunner(root, ['--load', '--dry-run'], 'unfit');
    expect(bad.status).toBe(1);
    expect(bad.stdout).not.toMatch(/dry-run complete/);
    expect(lastLine(bad.stderr)).toContain('master_person::gone1');

    const good = runRunner(root, ['--load', '--dry-run'], 'fit');
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toMatch(/dry-run complete/);
    expect(good.calls.some((c) => c.includes('refit_rulings.py'))).toBe(true);
    expect(good.calls.some((c) => c.includes('reconcile_legacy_members.py'))).toBe(false);
  });
});
