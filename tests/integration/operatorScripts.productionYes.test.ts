/**
 * No flag supplies a production confirmation in advance.
 *
 * The shared confirmation helper accepts --yes before it looks for a terminal,
 * so every script that changes production has to refuse the flag itself, or a
 * scheduled job, a wrapper or an agent session changes production with nobody
 * at the terminal. Each row is one script's production change refused with
 * --yes before anything outside the run is reached, beside the same script
 * letting the flag through where it is legitimate: staging, a dry run, or the
 * checklist's outbox leg.
 *
 * The stand-ins on PATH log every call and fail, so a refusal that came after
 * the run reached AWS, a host or Terraform shows up as a logged call.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REFUSAL = /--yes does not carry (a production change|this stage)/;

interface Row {
  script: string;
  refused: string[][];
  allowed: string[][];
}

const ROWS: Row[] = [
  { script: 'apply-bucket-tls-baseline.sh', refused: [['--yes']], allowed: [['--dry-run', '--yes']] },
  { script: 'prove-audit-alarms.sh', refused: [['--yes']], allowed: [['--dry-run', '--yes']] },
  { script: 'rotate-operator-key.sh', refused: [['--profile', 'p', '--issue', '--yes']], allowed: [['--profile', 'p', '--issue']] },
  { script: 'authorize-operator-key.sh', refused: [['--target', 'production', '--yes']], allowed: [['--target', 'staging', '--yes']] },
  { script: 'reconcile-host-config.sh', refused: [['--target', 'production', '--yes']], allowed: [['--target', 'staging', '--yes']] },
  { script: 'set-host-env.sh', refused: [['--target', 'production', '--yes']], allowed: [['--target', 'staging', '--yes']] },
  { script: 'send-test-alarm.sh', refused: [['--target', 'production', '--yes']], allowed: [['--target', 'staging', '--yes']] },
  { script: 'create-stripe-endpoint.sh', refused: [['--target', 'production', '--mode', 'live', '--verify', '--repair', '--yes']], allowed: [['--target', 'staging', '--mode', 'test', '--verify', '--repair', '--yes']] },
  { script: 'confirm-alarm-subscription.sh', refused: [['--target', 'production', '--yes']], allowed: [['--target', 'staging', '--yes']] },
  // The allowed run raises the generation in a values file, so it gets a scratch
  // one ({TFVARS}); without it the script writes the operator's real file.
  { script: 'reconfirm-alarm-subscriptions.sh', refused: [['--target', 'production', '--yes']], allowed: [['--target', 'staging', '--tfvars', '{TFVARS}', '--yes']] },
  ...['payments-pause.sh', 'outbound-mail-pause.sh', 'bulk-send-pause.sh'].map((script) => ({
    script,
    refused: [
      ['--target', 'production', '--resume', '--reason', 'r', '--yes'],
      ['--target', 'production', '--pause', '--reason', 'r', '--yes'],
    ],
    allowed: [
      ['--target', 'staging', '--pause', '--reason', 'r', '--yes'],
      ['--target', 'staging', '--resume', '--reason', 'r', '--yes'],
    ],
  })),
  {
    script: 'verify-prod-email.sh',
    refused: [
      ['--profile', 'p', '--read-profile', 'r', '--sender', 'noreply@example.invalid', '--inbox', 'q@example.invalid', '--yes'],
      ['--profile', 'p', '--read-profile', 'r', '--sender', 'noreply@example.invalid', '--suppression-proof', '--yes'],
    ],
    allowed: [['--profile', 'p', '--read-profile', 'r', '--sender', 'noreply@example.invalid', '--outbox', '--yes']],
  },
  {
    script: 'production-cutover.sh',
    refused: [
      ['--target', 'production', '--stage', 'my-removal', '--yes'],
      ['--target', 'production', '--stage', 'nip-io-removal', '--yes'],
    ],
    // Only the dry run: the script has no scratch values file, and every other
    // stage reads the operator's real one.
    allowed: [['--target', 'production', '--stage', 'my-removal', '--dry-run', '--yes']],
  },
];

let dir: string;
let callLog: string;
let bin: string;

beforeEach(() => {
  dir = createScratchDir('production-yes');
  callLog = join(dir, 'calls.log');
  bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin], SPAWN_GUARD);
  for (const tool of ['aws', 'ssh', 'terraform', 'dig', 'curl', 'sqlite3']) {
    const path = join(bin, tool);
    writeFileSync(path, `#!/usr/bin/env bash\necho "${tool} $*" >> ${JSON.stringify(callLog)}\nexit 1\n`);
    chmodSync(path, 0o755);
  }
});

afterEach(() => removeScratch(dir));

// The operator's real values files, read through the links each tree carries. A
// row that writes one has changed the private operations checkout.
const REAL_VALUES_FILES = ['staging', 'production', 'shared'].map((tree) =>
  join(process.cwd(), 'terraform', tree, 'terraform.tfvars'));
const fingerprint = () => REAL_VALUES_FILES.map((p) => (existsSync(p) ? readFileSync(p, 'utf-8') : '<absent>'));

function run(script: string, rawArgs: string[]) {
  const tfvars = join(dir, 'terraform.tfvars');
  writeFileSync(tfvars, 'alarm_email_subscription_generation = 1\n');
  const args = rawArgs.map((a) => (a === '{TFVARS}' ? tfvars : a));
  const res = spawnSync('bash', [join(process.cwd(), 'scripts', script), ...args], {
    encoding: 'utf-8',
    input: '',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    ...SPAWN_GUARD,
  });
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf-8') : '');

describe('operator scripts refuse --yes on a production change', () => {
  for (const row of ROWS) {
    it(`${row.script}: refuses the flag before reaching anything, and lets it through where it is legitimate`, () => {
      // Defect caught: --yes answered the typed APPLY in advance, so a run with
      // no person at a terminal changed production. And a row that wrote the
      // operator's real values file changed the private checkout from a test.
      const before = fingerprint();
      for (const args of row.refused) {
        const r = run(row.script, args);
        expect(r.status, `${row.script} ${args.join(' ')}\n${r.out}`).toBe(2);
        expect(r.out, `${row.script} ${args.join(' ')}`).toMatch(REFUSAL);
        expect(calls(), `${row.script} ${args.join(' ')} reached a tool before refusing`).toBe('');
      }
      for (const args of row.allowed) {
        const r = run(row.script, args);
        expect(r.out, `${row.script} ${args.join(' ')}`).not.toMatch(REFUSAL);
      }
      expect(fingerprint(), `${row.script} wrote a real values file`).toEqual(before);
    });
  }
});
