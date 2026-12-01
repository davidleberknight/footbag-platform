/**
 * scripts/lib/terraform-instance-guard.sh -- the refusal of a saved plan that
 * deletes or replaces the web instance, shared by scripts/terraform-apply.sh and
 * the scripts that apply a saved plan of their own.
 *
 * The instance's disk holds the member database between backups. A plan that
 * replaces it on an innocent edit, a provider upgrade or a taint must be
 * stopped before the confirmation, and a plan the guard cannot read must be
 * refused rather than read as clean. Each case sources the library in a bash
 * child and prints what it decided.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

const LIB = join(process.cwd(), 'scripts/lib/terraform-instance-guard.sh');
const ADDR = 'aws_lightsail_instance.web';
const HAS_JQ = requireToolInCI('jq', '--version');

let dir: string;
beforeEach(() => {
  dir = createScratchDir('terraform-instance-guard');
});
afterEach(() => {
  removeScratch(dir);
});

/** Runs the two guard functions on a plan and reports each outcome. */
function decide(planJson: string, planLog: string | null, replaceAddr = '') {
  const logPath = join(dir, 'plan.log');
  if (planLog !== null) writeFileSync(logPath, planLog);
  const r = spawnSync(
    'bash',
    [
      '-c',
      [
        'source "$1"',
        'if tfig_instance_deletes "$2" "$3" "$4"; then echo "read=ok deletes=[$TFIG_DELETES]"; else echo "read=fail error=[$TFIG_ERROR]"; exit 0; fi',
        'if tfig_refuse_instance_change "$2" "$TFIG_DELETES" "$5" production; then echo "allowed"; else echo "refused=[$TFIG_REFUSAL]"; printf "%s\\n" "$TFIG_REFUSAL_DETAIL"; fi',
      ].join('\n'),
      'guard',
      LIB,
      ADDR,
      planJson,
      planLog === null ? join(dir, 'missing.log') : logPath,
      replaceAddr,
    ],
    { encoding: 'utf-8', ...SPAWN_GUARD },
  );
  return r.stdout ?? '';
}

const plan = (actions: string[]) =>
  JSON.stringify({ resource_changes: [{ address: ADDR, change: { actions } }, { address: 'aws_s3_bucket.media', change: { actions: ['delete', 'create'] } }] });

describe.skipIf(!HAS_JQ)('terraform-instance-guard.sh -- reading the saved plan as JSON', () => {
  it('refuses a replacement of the web instance outside the replacement route', () => {
    const out = decide(plan(['delete', 'create']), null);
    expect(out).toMatch(/deletes=\[delete\+create\]/);
    expect(out).toMatch(/refused=\[this plan would delete and create aws_lightsail_instance\.web\.\]/);
    expect(out).toMatch(/--replace-instance/);
  });

  it('refuses an outright destroy even on the replacement route', () => {
    const out = decide(plan(['delete']), null, ADDR);
    expect(out).toMatch(/refused=\[this plan would destroy aws_lightsail_instance\.web without recreating it \(delete\)\.\]/);
  });

  // Defect caught: a replacement of some other resource (a rotated secret)
  // taken as licence to replace the web instance in the same plan, losing the
  // member database written since the last backup.
  it('refuses a replacement of the web instance while another address is being replaced', () => {
    const out = decide(plan(['delete', 'create']), null, 'random_id.origin_verify_secret');
    expect(out).toMatch(/refused=\[this plan would delete and create aws_lightsail_instance\.web\.\]/);
  });

  it('lets the replacement route replace the instance', () => {
    expect(decide(plan(['create', 'delete']), null, ADDR)).toMatch(/allowed/);
  });

  // A replacement of another resource is not the instance's; the guard must not
  // stop every apply that replaces anything.
  it('allows an in-place update of the instance beside another resource replaced', () => {
    const out = decide(plan(['update']), null);
    expect(out).toMatch(/deletes=\[\]/);
    expect(out).toMatch(/allowed/);
  });

  it('refuses a plan whose JSON it cannot parse, rather than reading it as clean', () => {
    expect(decide('{ this is not json', null)).toMatch(/read=fail error=\[could not read the saved plan/);
  });
});

describe('terraform-instance-guard.sh -- the text fallback', () => {
  // With no JSON the human-readable plan is read; a destroy and a replacement
  // are worded differently there and must still be told apart.
  it('reads a destroy from the plan text', () => {
    const out = decide('', `  # ${ADDR} will be destroyed\n  - resource "aws_lightsail_instance" "web" {\n`);
    expect(out).toMatch(/deletes=\[delete\]/);
    expect(out).toMatch(/refused=/);
  });

  it('reads a taint-forced replacement from the plan text', () => {
    const out = decide('', `  # ${ADDR} is tainted, so must be replaced\n`);
    expect(out).toMatch(/deletes=\[delete\+create\]/);
  });

  it('reads a clean plan text as no delete', () => {
    expect(decide('', '  # aws_s3_bucket.media will be updated in-place\n')).toMatch(/allowed/);
  });

  // No JSON and no readable text is a plan nobody looked at.
  it('refuses when the plan text cannot be read', () => {
    expect(decide('', null)).toMatch(/read=fail error=\[could not read the plan text/);
  });
});
