/**
 * The local runner's no-real-data guard: it fingerprints the material on this
 * machine that no rebuild can recreate before the run, and ends the run FATAL
 * when any of it changed by the end.
 *
 * The guard is taken out of run_all_tests.sh and run on its own in a scratch
 * checkout laid out like this one, because the runner as a whole boots far more
 * than the guard needs. The private values files are reached the way the real
 * checkout reaches them: through a link in the Terraform tree to a file in the
 * private operations checkout, so a guard reading the link itself rather than
 * the file it points at is caught.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const RUNNER = readFileSync(join(process.cwd(), 'run_all_tests.sh'), 'utf8');

/** The guard's declarations, exactly as the runner holds them. */
function guardSource(): string {
  const dirs = RUNNER.match(/^REAL_DATA_DIRS=\(.*\)$/m);
  const fingerprint = RUNNER.match(/^fingerprint\(\) \{\n[\s\S]*?^\}$/m);
  const assertUntouched = RUNNER.match(/^assert_real_data_untouched\(\) \{\n[\s\S]*?^\}$/m);
  expect(dirs, 'REAL_DATA_DIRS not found in the runner').not.toBeNull();
  expect(fingerprint, 'fingerprint() not found in the runner').not.toBeNull();
  expect(assertUntouched, 'assert_real_data_untouched() not found in the runner').not.toBeNull();
  return [dirs![0], fingerprint![0], assertUntouched![0]].join('\n');
}

let root: string;

beforeEach(() => {
  root = createScratchDir('real-data-fingerprint');
  const privateDir = join(root, 'footbag_private_repo', 'terraform');
  mkdirSync(privateDir, { recursive: true });
  for (const env of ['production', 'staging']) {
    writeFileSync(join(privateDir, `${env}.tfvars`), `alarm_email_subscription_generation = 1\n`);
    mkdirSync(join(root, 'terraform', env), { recursive: true });
    symlinkSync(`../../footbag_private_repo/terraform/${env}.tfvars`, join(root, 'terraform', env, 'terraform.tfvars'));
  }
  mkdirSync(join(root, 'legacy_data'), { recursive: true });
  writeFileSync(join(root, 'legacy_data', 'members.csv'), 'id\n1\n');
});

afterEach(() => removeScratch(root));

/** Takes the fingerprint, runs `between`, then asks the guard. */
function runGuard(between: string): { status: number | null; stderr: string } {
  const script = [
    'set -uo pipefail',
    guardSource(),
    'declare -A FP_BEFORE=()',
    'for d in "${REAL_DATA_DIRS[@]}"; do FP_BEFORE["$d"]=$(fingerprint "$d"); done',
    between,
    'assert_real_data_untouched',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
  return { status: r.status, stderr: r.stderr ?? '' };
}

describe('the runner\'s real-data guard', () => {
  // Defect caught: a test that rewrites a real values file (a sweep raising a
  // setting in both environments' files) passes the full gate, and the next
  // Terraform apply ships the change to production.
  it.each(['production', 'staging'])('ends the run when the %s values file changed through its link', (env) => {
    const res = runGuard(
      `printf 'alarm_email_subscription_generation = 22\\n' > footbag_private_repo/terraform/${env}.tfvars`,
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`terraform/${env}/terraform.tfvars`);
  });

  // The positive control: an untouched machine passes, so a guard that trips on
  // every run cannot pass the case above.
  it('passes when nothing it watches changed', () => {
    const res = runGuard(':');
    expect(res.status, res.stderr).toBe(0);
  });

  // The guard still sees a write into the legacy data tree beside the values files.
  it('still ends the run when the legacy data tree changed', () => {
    const res = runGuard(`printf 'id\\n1\\n2\\n' > legacy_data/members.csv`);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('legacy_data');
  });
});
