/**
 * scripts/ci/check_terraform_apply_route.sh -- the conventions gate that keeps
 * every Terraform apply on the reviewed route.
 *
 * The wrapper, scripts/terraform-apply.sh, holds the refusal of a plan that
 * deletes or replaces the web instance, the DNS check and the typed APPLY. A
 * script that runs `terraform apply` itself skips them, and its first run could
 * destroy the instance's disk on a typed word. The gate refuses such a line in
 * any script but the wrapper and the reasoned allowlist, and reads printed text
 * and comments as text, so a message naming an apply does not fail the build.
 *
 * Each case scans a scratch tree through the gate's own root seam.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const GATE = join(process.cwd(), 'scripts/ci/check_terraform_apply_route.sh');

let root: string;

beforeEach(() => {
  root = createScratchDir('terraform-apply-route');
  mkdirSync(join(root, 'scripts', 'internal'), { recursive: true });
  // Every tree the gate passes holds at least one script.
  writeFileSync(join(root, 'scripts', 'terraform-apply.sh'), '"$TF_BIN" -chdir="$TF_DIR" apply "$TF_PLAN"\n');
});

afterEach(() => {
  removeScratch(root);
});

function script(path: string, lines: string[]): void {
  writeFileSync(join(root, 'scripts', path), ['#!/usr/bin/env bash', ...lines].join('\n') + '\n');
}

function gate() {
  const r = spawnSync('bash', [GATE], {
    encoding: 'utf-8',
    env: { ...process.env, TERRAFORM_APPLY_ROUTE_ROOT: root },
    ...SPAWN_GUARD,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('check_terraform_apply_route.sh -- direct applies are refused', () => {
  // The shape arming.sh had: a bare apply that skipped the wrapper's refusals.
  it('refuses a bare terraform apply in a script off the allowlist, naming its line', () => {
    script('arming.sh', ['echo ok', 'if ! terraform -chdir="$TF_DIR" apply; then', '  exit 1', 'fi']);
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FAIL: scripts\/arming\.sh:3 runs terraform apply directly/);
  });

  // The shape the saved-plan scripts had: the binary held in a variable.
  it('refuses an apply through a variable holding the binary, in a remote half too', () => {
    script('internal/some-remote.sh', ['"$TF_BIN" -chdir="$WORK" apply -input=false "$PLAN_FILE"']);
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FAIL: scripts\/internal\/some-remote\.sh:2/);
  });

  // Defect caught: the allowlist matched by prefix, so a copy or a new script
  // named after an allowlisted one applies with no gate of its own.
  it('refuses a script whose name only starts with an allowlisted one', () => {
    script('apply-account-baseline.sh-copy.sh', ['"$TF_BIN" -chdir="$TF_DIR" apply "$TF_PLAN"']);
    script('terraform-apply.sh-old.sh', ['terraform -chdir="$TF_DIR" apply']);
    const r = gate();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/FAIL: scripts\/apply-account-baseline\.sh-copy\.sh:2/);
    expect(r.stderr).toMatch(/FAIL: scripts\/terraform-apply\.sh-old\.sh:2/);
  });

  // A tree the gate could not read must not pass as clean.
  it('fails when it finds no script to scan', () => {
    const empty = createScratchDir('terraform-apply-route-empty');
    const r = spawnSync('bash', [GATE], {
      encoding: 'utf-8',
      env: { ...process.env, TERRAFORM_APPLY_ROUTE_ROOT: empty },
      ...SPAWN_GUARD,
    });
    removeScratch(empty);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/nothing was checked/);
  });
});

describe('check_terraform_apply_route.sh -- what it lets through', () => {
  // The allowlisted scripts own an exact-change gate; refusing them would fail
  // every build on the tree as it stands.
  it('passes the same direct apply in an allowlisted script', () => {
    script('apply-account-baseline.sh', ['if ! "$TF_BIN" -chdir="$TF_DIR" apply -input=false "$TF_PLAN"; then', '  exit 1', 'fi']);
    expect(gate().status).toBe(0);
  });

  // The route the gate asks for, and the text that only names an apply: a hint,
  // a listing, a check message and a comment are not runs.
  it('passes the wrapper call and lines that only print or mention an apply', () => {
    script('caller.sh', [
      'bash "$TERRAFORM_APPLY_CMD" --target "$TARGET"',
      'echo "  3. terraform -chdir=$TF_DIR apply (publishes the switch)"',
      'check_skip "adapter: not checkable yet; terraform apply publishes the switch, the next deploy syncs it"',
      'cr_die "terraform apply failed. Resume with --from-step 2 once fixed."',
      '# terraform apply is never run here',
    ]);
    const r = gate();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/OK: 2 scripts scanned/);
  });
});

// Each script that applies through the wrapper names it through a test seam.
// The suites drive the seam, so none of them sees the default; a default
// pointing anywhere else would apply with no instance refusal and no typed
// confirmation, through a name the gate above cannot see as an apply.
describe('the scripts that apply through the wrapper', () => {
  it.each([
    ['scripts/arming.sh', 'ARMING_TERRAFORM_APPLY'],
    ['scripts/activate-notification-feeds.sh', 'FEEDS_TERRAFORM_APPLY'],
    ['scripts/apply-snapshot-retention.sh', 'RETENTION_TERRAFORM_APPLY'],
    ['scripts/enable-cloudfront.sh', 'ENABLE_CLOUDFRONT_TERRAFORM'],
    ['scripts/reconfirm-alarm-subscriptions.sh', 'RECONFIRM_TERRAFORM'],
  ])('%s defaults its apply to scripts/terraform-apply.sh when %s is unset', (script, seam) => {
    const text = readFileSync(join(process.cwd(), script), 'utf-8');
    const defaults = [...text.matchAll(new RegExp(`^\\w+="\\$\\{${seam}:-(.+)\\}"$`, 'gm'))].map((m) => m[1]);
    expect(defaults, script).toHaveLength(1);
    expect(defaults[0], script).toMatch(/^\$(REPO_ROOT\/scripts|\{SCRIPT_DIR\})\/terraform-apply\.sh$/);
  });
});
