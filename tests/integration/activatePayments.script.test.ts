/**
 * scripts/activate-payments.sh — env-file rewrite logic and refusal paths.
 *
 * Real runs prompt for live Stripe credentials and touch SSM and a remote
 * host. The synthetic --env-file mode operates on a local file with the
 * secrets supplied via STRIPE_SECRET_KEY_VALUE / STRIPE_WEBHOOK_SECRET_VALUE,
 * skipping ssh and aws entirely; the real-host preamble, up to the terminal
 * guard, is driven end to end against stand-ins (a stub host, a stub AWS
 * identity, a credential line on stdin), so the refusals there come from a
 * real run rather than from the script's text. These tests
 * pin the rewrite contract (replace-or-append with duplicates collapsed),
 * the credential-shape refusals, the SECRETS_ADAPTER=live precondition, the
 * two-step webhook-secret rotation (shift current to previous, install new;
 * then clear previous), the refusal to overwrite an in-service secret outside
 * that rotation, and the masking of every secret-named line in the shown diff.
 *
 * Parameter Store is the declared source for both signing secrets and the
 * deploy syncs them onto the host, so every real-host mode writes those
 * parameters and therefore needs an AWS profile. The synthetic mode reaches no
 * AWS at all, so the parameter writes are pinned through the printed plan and
 * through the refusal that fires before any host is touched.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync, existsSync, readdirSync } from 'node:fs';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { spawnAtTerminal, HAS_PTY_DRIVER } from '../fixtures/ptySession';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';
import { detachedRun, handedOnRun } from '../fixtures/productionPasswordHandoff';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(process.cwd(), 'scripts/activate-payments.sh');

const SECRETS = {
  STRIPE_SECRET_KEY_VALUE: 'sk_test_synthetic123',
  STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_synthetic456',
} as const;

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runScript(args: string[], extraEnv: Record<string, string> = {}, cwd: string = process.cwd()): RunResult {
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf-8',
    ...SPAWN_GUARD,
  });
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

let tmpDir: string;
beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'footbag-test-activate-payments-'));
});
afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

let fileCounter = 0;
function writeEnvFile(lines: string[]): string {
  fileCounter += 1;
  const p = join(tmpDir, `case-${fileCounter}.env`);
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

describe('activate-payments.sh — argument validation', () => {
  it('rejects an unknown argument', () => {
    const result = runScript(['--bogus']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/unknown argument/);
  });

  it('rejects an invalid target', () => {
    const result = runScript(['--target', 'dev', '--dry-run']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/--target must be 'staging' or 'production'/);
  });

  it('rejects a nonexistent --env-file path', () => {
    const result = runScript(['--target', 'staging', '--env-file', join(tmpDir, 'nope.env')], SECRETS);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/does not exist/);
  });

  it('--env-file mode requires both secret env vars', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live']);
    const result = runScript(['--target', 'staging', '--env-file', envFile]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/STRIPE_SECRET_KEY_VALUE and STRIPE_WEBHOOK_SECRET_VALUE/);
  });

  it('--dry-run prints the activation plan without needing secrets', () => {
    const result = runScript(['--target', 'production', '--dry-run']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/aws ssm put-parameter --name \/footbag\/production\/secrets\/stripe_secret_key/);
    expect(result.stdout).toMatch(/alias\/footbag-production/);
    expect(result.stdout).toMatch(/derives PAYMENT_ADAPTER from the arming flag/);
    expect(result.stdout).toMatch(/PAYMENTS-BOOT gate/);
  });

  it('refuses to activate staging (the live payment SDK boots only on production)', () => {
    const result = runScript(['--target', 'staging', '--dry-run']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/staging never activates live payments/);
  });
});

describe('activate-payments.sh — the signing secret is written to Parameter Store', () => {
  it('activation plans a write of the webhook-secret parameter under the environment KMS alias', () => {
    const result = runScript(['--target', 'production', '--dry-run']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(
      /aws ssm put-parameter --name \/footbag\/production\/secrets\/stripe_webhook_secret/,
    );
    expect(result.stdout).toMatch(/alias\/footbag-production/);
  });

  it('rotation plans a write of both the current and the outgoing secret parameters', () => {
    const result = runScript(['--target', 'production', '--dry-run', '--rotate-webhook-secret']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/\/footbag\/production\/secrets\/stripe_webhook_secret\b/);
    expect(result.stdout).toMatch(/\/footbag\/production\/secrets\/stripe_webhook_secret_previous/);
    // Defect caught: the plan listed the secret prompt first, so an operator
    // expected to type the secret before the host was reached, while the real
    // run takes the sudo password, confirms the host and reads its env file first.
    const out = result.stdout;
    const sudo = out.indexOf('Take the host sudo password');
    const stage = out.indexOf('Stage /srv/footbag/env');
    const prompt = out.indexOf('NEW whsec_');
    expect(sudo, out).toBeGreaterThan(-1);
    expect(stage).toBeGreaterThan(sudo);
    expect(prompt).toBeGreaterThan(stage);
  });

  it('completing a rotation plans a return of the outgoing parameter to its placeholder', () => {
    const result = runScript([
      '--target',
      'production',
      '--dry-run',
      '--complete-webhook-rotation',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/\/footbag\/production\/secrets\/stripe_webhook_secret_previous/);
    expect(result.stdout).toMatch(/placeholder/);
  });

  it('rotation against a real host refuses without an AWS profile, before touching the host', () => {
    const result = runScript(['--target', 'production', '--rotate-webhook-secret']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/--profile is required/);
    expect(result.stderr).toMatch(/stripe_\*/);
  });

  it('completing a rotation against a real host refuses without an AWS profile', () => {
    const result = runScript(['--target', 'production', '--complete-webhook-rotation']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/--profile is required/);
  });

  it('the synthetic mode still reaches no AWS, so rotation there needs no profile', () => {
    const envFile = writeEnvFile([
      'SECRETS_ADAPTER=live',
      'PAYMENT_ADAPTER=live',
      'STRIPE_WEBHOOK_SECRET=whsec_inservice000',
    ]);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_rolled111' },
    );
    expect(result.exitCode).toBe(0);
    const written = readFileSync(envFile, 'utf-8');
    expect(written).toMatch(/^STRIPE_WEBHOOK_SECRET=whsec_rolled111$/m);
    expect(written).toMatch(/^STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_inservice000$/m);
  });
});

describe('activate-payments.sh — credential shape refusals', () => {
  it('accepts a test-mode key on production with a pre-live notice (the pre-cutover exercise)', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live', 'PAYMENT_ADAPTER=stub', 'PAYMENTS_ARMED=dark']);
    const result = runScript(['--target', 'production', '--env-file', envFile], SECRETS);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/NOTICE: test-mode key supplied/);
    expect(result.stdout).toMatch(/production-live/);
  });

  // Defect caught: a publishable key, or anything else that is not a server
  // key, installed as the Stripe key, so the first checkout fails on a live site.
  it('refuses a key that is neither a restricted nor a standard server key', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live']);
    const result = runScript(['--target', 'staging', '--env-file', envFile], {
      ...SECRETS,
      STRIPE_SECRET_KEY_VALUE: 'pk_test_wrong_kind',
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/start with rk_live_ or rk_test_ .*or sk_live_ or sk_test_/);
  });

  // Defect caught: the restricted key Stripe recommends for a server refused,
  // so production can only ever hold a key with every permission on the account.
  it('accepts a restricted test key on production with the pre-live notice', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live', 'PAYMENT_ADAPTER=stub', 'PAYMENTS_ARMED=dark']);
    const result = runScript(['--target', 'production', '--env-file', envFile], {
      ...SECRETS,
      STRIPE_SECRET_KEY_VALUE: 'rk_test_synthetic',
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/NOTICE: test-mode key supplied/);
  });

  it('refuses a webhook secret without the whsec_ prefix', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live']);
    const result = runScript(['--target', 'staging', '--env-file', envFile], {
      ...SECRETS,
      STRIPE_WEBHOOK_SECRET_VALUE: 'not-a-webhook-secret',
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/start with whsec_/);
  });

  it('refuses the stub adapter placeholder webhook secret', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live']);
    const result = runScript(['--target', 'staging', '--env-file', envFile], {
      ...SECRETS,
      STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_stub_value',
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/whsec_stub is the stub adapter's placeholder/);
  });
});

describe('activate-payments.sh — restricted keys, run through the shipped code', () => {
  const lines = readFileSync(SCRIPT, 'utf-8').split('\n');
  /** The lines from the one equal to `first` to the next one equal to `last`, inclusive. */
  function lift(first: string, last: string): string[] {
    const start = lines.indexOf(first);
    expect(start, `no line ${first}`).toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > start && l === last);
    expect(end, `no line ${last} after ${first}`).toBeGreaterThan(start);
    return lines.slice(start, end + 1);
  }
  function runBash(dir: string, body: string[], env: Record<string, string> = {}) {
    const file = join(dir, 'scripts', 'harness.sh');
    mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
    writeFileSync(file, body.join('\n') + '\n');
    const res = spawnSync('bash', [file], { encoding: 'utf-8', env: { ...process.env, ...env }, ...SPAWN_GUARD });
    return { exitCode: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  /**
   * The key-shape checks and the origin-hop gate, lifted whole, against a
   * stand-in origin-tls library whose hop reads plaintext and records that it
   * was asked.
   */
  function gateWithStub(key: string) {
    const dir = mkdtempSync(join(tmpDir, 'hop-gate-'));
    const asked = join(dir, 'hop-asked');
    mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'lib', 'origin-tls.sh'), [
      `origin_hop_encrypted() { touch ${JSON.stringify(asked)}; return 1; }`,
      'origin_hop_refusal() { echo "REFUSED: the origin hop is not encrypted ($1)" >&2; }',
    ].join('\n') + '\n');
    const stretch = lines.slice(
      lines.indexOf("  # Stripe's guidance is a restricted key scoped to the calls the service makes;"),
      lines.indexOf('# Production confirms what the pasted key will do, read from its prefix, so a'),
    );
    const res = runBash(dir, [
      'set -euo pipefail',
      'MODE=activate; TARGET=production; ENV_FILE_OVERRIDE=""',
      `STRIPE_KEY=${JSON.stringify(key)}`,
      'if [[ "$MODE" == "activate" ]]; then',
      ...stretch,
      'echo PASSED-THE-GATE',
    ]);
    return { ...res, hopAsked: existsSync(asked) };
  }

  // Defect caught: a live restricted key installed while webhook deliveries
  // still cross the CloudFront-to-origin hop in clear, because the gate keys on
  // the standard live prefix only.
  it.each(['rk_live_synthetic', 'sk_live_synthetic'])('refuses %s on a plaintext origin hop', (key) => {
    const r = gateWithStub(key);
    expect(r.exitCode).toBe(1);
    expect(r.hopAsked).toBe(true);
    expect(r.stderr).toMatch(/REFUSED: the origin hop is not encrypted \(install a live Stripe key\)/);
    expect(r.stdout).not.toContain('PASSED-THE-GATE');
  });

  // Defect caught: a test key, restricted or standard, held back by the live-key
  // gate, so the pre-cutover test-mode exercise cannot run before origin TLS.
  it.each(['rk_test_synthetic', 'sk_test_synthetic123'])('lets %s through without asking about the hop', (key) => {
    const r = gateWithStub(key);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.hopAsked).toBe(false);
    expect(r.stdout).toContain('PASSED-THE-GATE');
  });

  const checkFn = () => lift('endpoint_setup_key_check() {', '}');

  // Defect caught: the endpoint created with a key of the wrong kind or the
  // other mode's account, so it never receives this environment's events, or a
  // second restricted key accepted where only the standard key can create one.
  it.each([
    ['sk_test_setup123', 'rk_test_server123', 0, ''],
    ['sk_live_setup123', 'rk_live_server123', 0, ''],
    ['rk_test_setup123', 'rk_test_server123', 1, 'must be a standard secret key'],
    ['sk_live_setup123', 'rk_test_server123', 1, 'both be live or both be test'],
    ['sk_test_setup123', 'rk_live_server123', 1, 'both be live or both be test'],
  ] as const)('setup key %s with server key %s exits %i', (setup, server, code, message) => {
    const dir = mkdtempSync(join(tmpDir, 'setup-key-'));
    const r = runBash(dir, ['set -euo pipefail', ...checkFn(), `endpoint_setup_key_check ${setup} ${server}`]);
    expect(r.exitCode).toBe(code);
    if (message) expect(r.stderr).toContain(message);
  });

  // Defect caught: the endpoint created with the restricted server key, which
  // holds no webhook permission, so the run fails at Stripe; or the server key
  // written to the curl config where only the setup key should go.
  it('creates the endpoint with the setup key, never the server key', () => {
    const dir = mkdtempSync(join(tmpDir, 'endpoint-key-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const seen = join(dir, 'curl-users');
    const events = 'payment_intent.succeeded checkout.session.expired';
    writeFileSync(join(bin, 'terraform'), '#!/usr/bin/env bash\necho distribution.example.test\n');
    writeFileSync(join(bin, 'curl'), [
      '#!/usr/bin/env bash',
      'cfg=""; out=""; post=0',
      'while [[ $# -gt 0 ]]; do case "$1" in --config) cfg="$2"; shift 2;; -o) out="$2"; shift 2;; -d) post=1; shift 2;; *) shift;; esac; done',
      `grep '^user' "$cfg" >> ${JSON.stringify(seen)}`,
      'if (( post )); then',
      `  printf '{"id":"we_1","status":"enabled","api_version":"v","secret":"whsec_fixture","enabled_events":["payment_intent.succeeded","checkout.session.expired"]}' > "$out"`,
      'else',
      `  printf '{"data":[]}' > "$out"`,
      'fi',
    ].join('\n') + '\n');
    chmodSync(join(bin, 'terraform'), 0o755);
    chmodSync(join(bin, 'curl'), 0o755);
    const r = runBash(dir, [
      'set -euo pipefail',
      'TARGET=staging; STRIPE_API_VERSION=v; ENDPOINT_WORK=""; WEBHOOK_SECRET=""',
      `REQUIRED_WEBHOOK_EVENTS=${JSON.stringify(events)}`,
      'STRIPE_KEY=rk_test_server123; ENDPOINT_KEY=sk_test_setup123',
      ...lift('create_endpoint_via_api() {', '}'),
      'create_endpoint_via_api',
      'echo "SECRET=$WEBHOOK_SECRET"',
    ], { PATH: `${bin}:${process.env.PATH ?? ''}` });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout).toContain('SECRET=whsec_fixture');
    const users = readFileSync(seen, 'utf-8');
    expect(users.split('\n').filter(Boolean)).toHaveLength(2);
    expect(users).toContain('sk_test_setup123');
    expect(users).not.toContain('rk_test_server123');
  });

  // Defect caught: a call to Stripe that never got through is reported as an
  // endpoint already existing, or as one created with the wrong events, so the
  // operator goes looking in the Dashboard for something that is not there.
  it.each([
    ['listing', '(( ! post ))', /could not reach Stripe to list/, 1],
    ['creating', '(( post ))', /no answer from Stripe .* may or may not exist/s, 2],
  ])('says the call did not get through when %s fails, and reports no endpoint state', (_label, fails, says, callsMade) => {
    const dir = mkdtempSync(join(tmpDir, 'endpoint-unreachable-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const seen = join(dir, 'curl-calls');
    writeFileSync(join(bin, 'terraform'), '#!/usr/bin/env bash\necho distribution.example.test\n');
    writeFileSync(join(bin, 'curl'), [
      '#!/usr/bin/env bash',
      'out=""; post=0',
      `echo "$*" >> ${JSON.stringify(seen)}`,
      'while [[ $# -gt 0 ]]; do case "$1" in -o) out="$2"; shift 2;; -d) post=1; shift 2;; *) shift;; esac; done',
      `if ${fails}; then echo "curl: (28) Operation timed out" >&2; exit 28; fi`,
      `printf '{"data":[]}' > "$out"`,
    ].join('\n') + '\n');
    chmodSync(join(bin, 'terraform'), 0o755);
    chmodSync(join(bin, 'curl'), 0o755);
    const r = runBash(dir, [
      'set -euo pipefail',
      'TARGET=production; STRIPE_API_VERSION=v; ENDPOINT_WORK=""; WEBHOOK_SECRET=""',
      'REQUIRED_WEBHOOK_EVENTS=payment_intent.succeeded; ENDPOINT_KEY=sk_test_setup123',
      ...lift('create_endpoint_via_api() {', '}'),
      'create_endpoint_via_api || exit 1',
    ], { PATH: `${bin}:${process.env.PATH ?? ''}` });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(says);
    expect(r.stderr).toContain('curl: (28) Operation timed out');
    expect(r.stderr).not.toMatch(/already exist|does not subscribe/);
    const calls = readFileSync(seen, 'utf-8').split('\n').filter(Boolean);
    expect(calls).toHaveLength(callsMade);
    // Defect caught: a hung connection holding the run open with no limit.
    for (const call of calls) expect(call).toMatch(/--max-time \d+/);
  });

  /**
   * The --create-endpoint call site, lifted whole, at a pseudo-terminal where
   * the setup key is typed as an operator would; the endpoint calls are a
   * stand-in that reports the key it was handed.
   */
  function callSite(serverKey: string, typed: string) {
    const dir = mkdtempSync(join(tmpDir, 'call-site-'));
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    const file = join(dir, 'scripts', 'harness.sh');
    writeFileSync(file, [
      'set -euo pipefail',
      `STRIPE_KEY=${JSON.stringify(serverKey)}; ENDPOINT_KEY=""`,
      ...lift('endpoint_setup_key_check() {', '}'),
      'create_endpoint_via_api() { echo "ENDPOINT-CALLED-WITH=$ENDPOINT_KEY"; }',
      ...lift('  if [[ "$STRIPE_KEY" == rk_* ]]; then', '  ENDPOINT_KEY=""'),
      'echo "AFTER=[$ENDPOINT_KEY]"',
    ].join('\n') + '\n');
    return spawnAtTerminal(`bash ${file}`, { cwd: dir, typed });
  }

  /**
   * Production's activation confirmation, lifted whole and run at a
   * pseudo-terminal with the given pasted key and typed answer, against the
   * real terminal helper.
   */
  function confirmation(key: string, typed: string) {
    const dir = mkdtempSync(join(tmpDir, 'confirm-'));
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    const file = join(dir, 'scripts', 'harness.sh');
    writeFileSync(file, [
      'set -euo pipefail',
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/host-env-remote.sh'))}`,
      `MODE=activate; TARGET=production; ENV_FILE_OVERRIDE=""; STRIPE_KEY=${JSON.stringify(key)}`,
      ...lift('if [[ "$MODE" == "activate" && "$TARGET" == "production" && -z "$ENV_FILE_OVERRIDE" ]]; then', 'fi'),
      'echo CONFIRMED',
    ].join('\n') + '\n');
    return spawnAtTerminal(`bash ${file}`, { cwd: dir, typed });
  }

  // Defect caught: an operator pasting a test key is asked to confirm LIVE
  // payments, or one pasting a live key is told no money moves.
  it.each([
    ['rk_test_server123', /TEST-mode payments on production: the pasted key is a test key \(rk_test_\), so no money moves/, /LIVE/],
    ['sk_test_server123', /the pasted key is a test key \(sk_test_\)/, /LIVE/],
    ['rk_live_server123', /LIVE Stripe payments on production: the pasted key is a live key \(rk_live_\), so payments take real money/, /TEST-mode/],
    ['sk_live_server123', /the pasted key is a live key \(sk_live_\)/, /TEST-mode/],
  ])('confirms %s as what its prefix makes it', (key, says, never) => {
    const r = confirmation(key, 'APPLY\n');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(says);
    expect(r.stdout).not.toMatch(never);
    expect(r.stdout).toContain('CONFIRMED');
    // Defect caught: more of the secret key than its public prefix printed.
    expect(r.stdout).not.toContain('server123');
  });

  // Defect caught: the activation going ahead with nobody confirming it.
  it('stops without the typed APPLY', () => {
    const r = confirmation('rk_test_server123', 'yes\n');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('CONFIRMED');
  });

  // Defect caught: the mode confirmed before the key exists to read it from,
  // which is how a test key came to be confirmed as LIVE.
  it('asks for the confirmation only after the key is read', () => {
    const source = readFileSync(SCRIPT, 'utf-8');
    const read = source.indexOf('read -rs STRIPE_KEY < /dev/tty');
    const confirm = source.indexOf('This activates LIVE Stripe payments on production');
    expect(read).toBeGreaterThan(0);
    expect(confirm).toBeGreaterThan(read);
  });

  // Defect caught: a restricted server key sent to the endpoint calls, which it
  // has no permission for, because the setup key is never asked for; or the
  // setup key left in the shell after the endpoint step.
  it('asks for the setup key when the server key is restricted, and uses it for the endpoint only', () => {
    const r = callSite('rk_test_server123', 'sk_test_setup123\n');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('ENDPOINT-CALLED-WITH=sk_test_setup123');
    expect(r.stdout).toContain('AFTER=[]');
  });

  // Defect caught: a setup key of the other mode accepted at the prompt, so the
  // endpoint is made in the wrong Stripe account.
  it('refuses a typed setup key of the other mode before any endpoint call', () => {
    const r = callSite('rk_test_server123', 'sk_live_setup123\n');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain('ENDPOINT-CALLED-WITH');
    expect(r.stdout + r.stderr).toContain('both be live or both be test');
  });

  // Defect caught: a standard server key, which can create the endpoint, made
  // to type a second key for nothing.
  it('uses a standard server key itself, with no prompt', () => {
    const r = callSite('sk_test_server123', '');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('ENDPOINT-CALLED-WITH=sk_test_server123');
  });
});

describe('activate-payments.sh — env-file rewrite contract', () => {
  it('fails when SECRETS_ADAPTER=live is absent (the live adapter cannot resolve the key)', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=stub', 'PAYMENT_ADAPTER=stub']);
    const result = runScript(['--target', 'staging', '--env-file', envFile], SECRETS);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/SECRETS_ADAPTER=live is not set/);
    expect(readFileSync(envFile, 'utf-8')).toContain('PAYMENT_ADAPTER=stub');
  });

  it('names the SECRETS_ADAPTER=live refusal in the dry run of every mode that reads the host, and makes it in each', () => {
    // Defect caught: the rotate, complete and deactivate dry runs listed no
    // such refusal, so an operator who checked the plan first was refused by a
    // real run on a host without the line; and the refusal explained itself by
    // the activation's key lookup, which a deactivation never makes.
    for (const flag of ['--rotate-webhook-secret', '--complete-webhook-rotation', '--deactivate']) {
      const plan = runScript(['--target', 'production', '--dry-run', flag]);
      expect(plan.exitCode, flag).toBe(0);
      expect(plan.stdout, flag).toContain('SECRETS_ADAPTER=live');
    }
    const keyOnly = runScript(['--target', 'production', '--dry-run', '--rotate-api-key']);
    expect(keyOnly.stdout).not.toContain('SECRETS_ADAPTER=live');

    const envFile = writeEnvFile(['SECRETS_ADAPTER=stub', 'STRIPE_WEBHOOK_SECRET=whsec_x']);
    const refused = runScript(['--target', 'staging', '--env-file', envFile, '--deactivate']);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toMatch(/SECRETS_ADAPTER=live is not set/);
    expect(refused.stderr).not.toMatch(/resolves the Stripe key/);
    expect(readFileSync(envFile, 'utf-8')).toContain('STRIPE_WEBHOOK_SECRET=whsec_x');
    const allowed = runScript(['--target', 'staging', '--env-file', writeEnvFile(['SECRETS_ADAPTER=live']), '--deactivate']);
    expect(allowed.stderr).not.toMatch(/SECRETS_ADAPTER=live is not set/);
  });

  it('appends the webhook secret and leaves PAYMENT_ADAPTER untouched (the deploy derives it)', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live', 'PAYMENT_ADAPTER=stub', 'PAYMENTS_ARMED=dark', 'OTHER=untouched']);
    const result = runScript(['--target', 'staging', '--env-file', envFile], SECRETS);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/GATE: PAYMENTS-BOOT PASS/);
    const rewritten = readFileSync(envFile, 'utf-8');
    expect(rewritten).toContain('PAYMENT_ADAPTER=stub');
    expect(rewritten).not.toContain('PAYMENT_ADAPTER=live');
    expect(rewritten).toContain(`STRIPE_WEBHOOK_SECRET=${SECRETS.STRIPE_WEBHOOK_SECRET_VALUE}`);
    expect(rewritten).toContain('OTHER=untouched');
  });

  it('reaches the PAYMENTS-BOOT gate when run from a directory outside the repository', () => {
    // Defect caught: the gate was called by a working-directory path, so an
    // operator running the script from anywhere but the repository root saw a
    // completed activation reported as failed, after the host was changed.
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live', 'PAYMENTS_ARMED=dark']);
    const result = runScript(['--target', 'staging', '--env-file', envFile], SECRETS, tmpdir());
    expect(result.stdout).toMatch(/GATE: PAYMENTS-BOOT PASS/);
    expect(result.exitCode).toBe(0);
  });

  it('collapses duplicate webhook-secret assignments instead of stacking new ones', () => {
    // An idempotent re-activation: the file already carries the value being
    // installed (duplicated here), so activation proceeds and must leave a
    // single assignment rather than stacking another. PAYMENT_ADAPTER lines
    // pass through verbatim; the deploy owns that key.
    const envFile = writeEnvFile([
      'SECRETS_ADAPTER=live',
      'PAYMENT_ADAPTER=stub',
      'PAYMENTS_ARMED=dark',
      `STRIPE_WEBHOOK_SECRET=${SECRETS.STRIPE_WEBHOOK_SECRET_VALUE}`,
      `STRIPE_WEBHOOK_SECRET=${SECRETS.STRIPE_WEBHOOK_SECRET_VALUE}`,
    ]);
    const result = runScript(['--target', 'staging', '--env-file', envFile], SECRETS);
    expect(result.exitCode).toBe(0);
    const rewritten = readFileSync(envFile, 'utf-8');
    expect(rewritten.match(/^STRIPE_WEBHOOK_SECRET=/gm)).toHaveLength(1);
  });

  it('refuses to overwrite an in-service webhook secret and points to rotation', () => {
    const envFile = writeEnvFile([
      'SECRETS_ADAPTER=live',
      'PAYMENT_ADAPTER=live',
      'STRIPE_WEBHOOK_SECRET=whsec_already_live',
    ]);
    const result = runScript(['--target', 'staging', '--env-file', envFile], SECRETS);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/already set to a different value/);
    expect(result.stderr).toMatch(/--rotate-webhook-secret/);
    // The file is left untouched; the live secret is not replaced.
    expect(readFileSync(envFile, 'utf-8')).toContain('STRIPE_WEBHOOK_SECRET=whsec_already_live');
  });

  it('masks the webhook secret in the displayed diff', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live', 'PAYMENT_ADAPTER=stub', 'PAYMENTS_ARMED=dark']);
    const result = runScript(['--target', 'staging', '--env-file', envFile], SECRETS);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('STRIPE_WEBHOOK_SECRET=********');
    expect(result.stdout).not.toContain(SECRETS.STRIPE_WEBHOOK_SECRET_VALUE);
  });

  it('masks every secret-named line in the diff, not only the changed one', () => {
    // A secret sitting in the diff's unchanged context window must not print in
    // the clear next to the line that actually changed.
    const envFile = writeEnvFile([
      'SECRETS_ADAPTER=live',
      'PAYMENT_ADAPTER=stub',
      'PAYMENTS_ARMED=dark',
      'SESSION_SECRET=session_plaintext_value',
      'INTERNAL_EVENT_SECRET=ipc_plaintext_value',
    ]);
    const result = runScript(['--target', 'staging', '--env-file', envFile], SECRETS);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('session_plaintext_value');
    expect(result.stdout).not.toContain('ipc_plaintext_value');
    expect(result.stdout).toContain('SESSION_SECRET=********');
  });
});

describe('activate-payments.sh — webhook-secret rotation', () => {
  const LIVE_ENV = [
    'SECRETS_ADAPTER=live',
    'PAYMENT_ADAPTER=live',
    'STRIPE_WEBHOOK_SECRET=whsec_current_value',
  ];

  it('shifts the current secret to previous and installs the new one', () => {
    const envFile = writeEnvFile(LIVE_ENV);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_new_value' },
    );
    expect(result.exitCode).toBe(0);
    const rewritten = readFileSync(envFile, 'utf-8');
    expect(rewritten).toContain('STRIPE_WEBHOOK_SECRET=whsec_new_value');
    expect(rewritten).toContain('STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_current_value');
    expect(rewritten.match(/^STRIPE_WEBHOOK_SECRET=/gm)).toHaveLength(1);
    // Rotation must not touch PAYMENT_ADAPTER; the host is already live.
    expect(rewritten).toContain('PAYMENT_ADAPTER=live');
    // The gate observes the open rotation window.
    expect(result.stdout).toMatch(/rotation window is open/);
    // Defect caught: the gate's notice of the open window scrolled past and the
    // run ended without it, so a roll was left open with nobody reminded to
    // close it. It is a warning, listed, and the run still succeeds.
    const report = result.stderr.slice(result.stderr.indexOf('==== Closing report'));
    expect(report).toMatch(/Warnings \(1\):[\s\S]*PAYMENTS-BOOT NOTICE/);
  });

  it('fails the run on a failed boot gate, listing it and claiming nothing after it', () => {
    // Defect caught: the gate refused the rewritten env file and the run still
    // printed the rotation as done, so the operator deployed a host that will
    // not boot its payment adapter.
    const envFile = writeEnvFile([...LIVE_ENV, 'PAYMENTS_ARMED=dark']);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_new_value' },
    );
    expect(result.exitCode).toBe(1);
    const report = result.stderr.slice(result.stderr.indexOf('==== Closing report'));
    expect(report).toMatch(/Errors \(\d+\):[\s\S]*PAYMENTS-BOOT FAIL/);
    expect(result.stdout).not.toMatch(/== webhook signing secret rotated/);
  });

  it('masks both the new and the previous secret in the diff', () => {
    const envFile = writeEnvFile(LIVE_ENV);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_new_value' },
    );
    expect(result.stdout).not.toContain('whsec_new_value');
    expect(result.stdout).not.toContain('whsec_current_value');
    expect(result.stdout).toContain('STRIPE_WEBHOOK_SECRET_PREVIOUS=********');
  });

  it('refuses to rotate when no secret is set yet', () => {
    const envFile = writeEnvFile(['SECRETS_ADAPTER=live', 'PAYMENT_ADAPTER=live']);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_new_value' },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/nothing to rotate/);
  });

  it('refuses to rotate to an identical secret', () => {
    const envFile = writeEnvFile(LIVE_ENV);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_current_value' },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/identical to the current one/);
  });

  it('refuses a second rotation while a window is already open', () => {
    const envFile = writeEnvFile([...LIVE_ENV, 'STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_older_value']);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_new_value' },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/rotation window is open/);
  });

  it('refuses to rotate when PAYMENT_ADAPTER is not live', () => {
    const envFile = writeEnvFile([
      'SECRETS_ADAPTER=live',
      'PAYMENT_ADAPTER=stub',
      'STRIPE_WEBHOOK_SECRET=whsec_current_value',
    ]);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--rotate-webhook-secret'],
      { STRIPE_WEBHOOK_SECRET_VALUE: 'whsec_new_value' },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/PAYMENT_ADAPTER=live is not set/);
  });

  it('completing a rotation clears the previous secret and passes the gate', () => {
    const envFile = writeEnvFile([...LIVE_ENV, 'STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_older_value']);
    const result = runScript(['--target', 'staging', '--env-file', envFile, '--complete-webhook-rotation']);
    expect(result.exitCode).toBe(0);
    const rewritten = readFileSync(envFile, 'utf-8');
    expect(rewritten).not.toMatch(/^STRIPE_WEBHOOK_SECRET_PREVIOUS=/m);
    expect(rewritten).toContain('STRIPE_WEBHOOK_SECRET=whsec_current_value');
    expect(result.stdout).toMatch(/GATE: PAYMENTS-BOOT PASS/);
  });

  it('completing with no open window is an idempotent no-op', () => {
    const envFile = writeEnvFile(LIVE_ENV);
    const result = runScript(['--target', 'staging', '--env-file', envFile, '--complete-webhook-rotation']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/no rotation window to close/);
  });

  it('judges the window from Parameter Store too: a rotation that never reached the host is refused, not closed', () => {
    // Defect caught: a rotation that aborted at its host push leaves the
    // outgoing secret in Parameter Store and none on the host. Judged from the
    // host alone, completion reported "no window"; closing it from the
    // parameter instead would let the next deploy install the new secret with
    // no overlap and fail every delivery still signed with the old one.
    const envFile = writeEnvFile(LIVE_ENV);
    const before = readFileSync(envFile, 'utf-8');
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--complete-webhook-rotation'],
      { STRIPE_WEBHOOK_SECRET_PREVIOUS_PARAM_VALUE: 'whsec_outgoing_in_param' },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toMatch(/no rotation window to close/);
    expect(result.stderr).toMatch(/stopped before its host push/);
    expect(result.stderr).toMatch(/Finish the rotation first/);
    expect(result.stderr).toMatch(/Nothing has been changed/);
    expect(result.stderr).toMatch(/SYNTHETIC: .*STRIPE_WEBHOOK_SECRET_PREVIOUS_PARAM_VALUE/);
    expect(result.stdout + result.stderr).not.toContain('whsec_outgoing_in_param');
    expect(readFileSync(envFile, 'utf-8')).toEqual(before);
  });

  it('says what it found on both sides when a window is open on the host', () => {
    const envFile = writeEnvFile([...LIVE_ENV, 'STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_older_value']);
    const result = runScript(
      ['--target', 'staging', '--env-file', envFile, '--complete-webhook-rotation'],
      { STRIPE_WEBHOOK_SECRET_PREVIOUS_PARAM_VALUE: 'TODO-set-via-cli-after-apply' },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/host STRIPE_WEBHOOK_SECRET_PREVIOUS: set/);
    expect(result.stdout).toMatch(/Parameter Store .*: placeholder/);
    expect(readFileSync(envFile, 'utf-8')).not.toMatch(/^STRIPE_WEBHOOK_SECRET_PREVIOUS=/m);
  });

  it('refuses to judge the window when the previous-secret parameter cannot be read', () => {
    // A real-host run needs a terminal and a host, so the wiring is pinned in
    // the source: the read's own exit status decides, and a failed read stops
    // the run rather than reading as "no window".
    const source = readFileSync(SCRIPT, 'utf-8');
    expect(source).toMatch(
      /if ! SSM_PREV_VALUE="\$\(read_ssm_secret "\$SSM_WEBHOOK_PREV_PARAM"\)"; then[\s\S]{0,400}?exit 1/,
    );
  });
});

// ── the order of writes, and the temp file that holds the key ────────────────
//
// The Parameter Store write is the one irreversible act in this script: it uses
// --overwrite and the replaced value cannot be recovered from here. It therefore
// has to come after every refusal that could still abort the run, and it must
// not be able to leave the plaintext key behind if the run is interrupted.
// Neither property can be executed in CI, because the write path needs AWS and
// the synthetic mode deliberately skips it, so both are pinned against the
// source. The behaviour that IS executable, the new flag, is exercised directly.

describe('activate-payments.sh — write ordering and key-file hygiene', () => {
  const source = readFileSync(SCRIPT, 'utf-8');

  it('writes the Stripe key only after every refusal that can abort the run', () => {
    const keyWrite = source.indexOf('put_ssm_secret "$SSM_PARAM" "$STRIPE_KEY"');
    expect(keyWrite).toBeGreaterThan(-1);
    for (const refusal of [
      'Stripe server keys start with rk_live_ or rk_test_',
      'endpoint_setup_key_check "$ENDPOINT_KEY" "$STRIPE_KEY" || exit 1',
      'webhook signing secrets start with whsec_',
      'SECRETS_ADAPTER=live is not set in the host env file',
      'plain activation will not overwrite it',
      'already holds a different Stripe API key',
    ]) {
      const at = source.indexOf(refusal);
      expect(at, refusal).toBeGreaterThan(-1);
      expect(at, refusal).toBeLessThan(keyWrite);
    }
  });

  it('creates the live endpoint only after every host-side refusal that can abort the run', () => {
    // Defect caught: the endpoint was created through the Stripe API before
    // the host env file was read and its refusals ran, so a host without the
    // live secrets adapter, or one already holding a signing secret, stopped
    // the run with an enabled live endpoint whose secret was then lost.
    const create = source.indexOf('create_endpoint_via_api || exit 1');
    expect(create).toBeGreaterThan(-1);
    for (const refusal of [
      'host_env_fetch "$SSH_ALIAS" "$OLD_LOCAL"',
      'SECRETS_ADAPTER=live is not set in the host env file',
      'CURRENT_WS="$(env_value STRIPE_WEBHOOK_SECRET)"',
      'already holds a different Stripe API key',
    ]) {
      const at = source.indexOf(refusal);
      expect(at, refusal).toBeGreaterThan(-1);
      expect(at, `${refusal} must come before the endpoint is created`).toBeLessThan(create);
    }
    // An existing signing secret is refused before the create, not after it:
    // a newly created endpoint's secret can never equal the one already set.
    const createBranch = source.slice(source.lastIndexOf('\nif ', create), create);
    expect(createBranch).toMatch(/-n "\$CURRENT_WS"/);
  });

  /**
   * The run from the host env read through the endpoint step and the refusals
   * after it, lifted whole, against stand-ins: a host read that hands back a
   * fixture env file, a Parameter Store whose stripe_secret_key holds the given
   * answer, and a Stripe that records every endpoint it is asked to create.
   */
  function activationThroughEndpoint(stored: 'different-key' | 'not-found') {
    const defsStart = source.indexOf('# Reads a Parameter Store value without decrypting');
    const defsEnd = source.indexOf('if (( DRY_RUN )); then');
    const createStart = source.indexOf('create_endpoint_via_api() {');
    const createEnd = source.indexOf('\n}\n', createStart) + 3;
    const regionStart = source.indexOf('if [[ -n "$ENV_FILE_OVERRIDE" ]]; then\n  OLD_LOCAL="$ENV_FILE_OVERRIDE"');
    const regionEnd = source.indexOf('# Parameter Store is the declared source for the signing secrets');
    for (const [name, at] of Object.entries({ defsStart, defsEnd, createStart, regionStart, regionEnd })) {
      expect(at, `${name} anchor not found in the script`).toBeGreaterThan(-1);
    }
    const caseDir = mkdtempSync(join(tmpDir, `endpoint-order-${stored}-`));
    const bin = join(caseDir, 'bin');
    mkdirSync(bin);
    const created = join(caseDir, 'endpoints-created');
    const hostEnv = join(caseDir, 'host.env');
    writeFileSync(hostEnv, 'FOOTBAG_ENV=production\nSECRETS_ADAPTER=live\n');
    writeFileSync(join(bin, 'terraform'), '#!/usr/bin/env bash\necho distribution.example.test\n');
    writeFileSync(join(bin, 'curl'), [
      '#!/usr/bin/env bash',
      'out=""; post=0',
      'while [[ $# -gt 0 ]]; do case "$1" in -o) out="$2"; shift 2;; -d) post=1; shift 2;; *) shift;; esac; done',
      'if (( post )); then',
      `  echo create >> ${JSON.stringify(created)}`,
      `  printf '{"id":"we_1","status":"enabled","api_version":"v","secret":"whsec_fixture","enabled_events":["payment_intent.succeeded"]}' > "$out"`,
      'else',
      `  printf '{"data":[]}' > "$out"`,
      'fi',
    ].join('\n') + '\n');
    writeFileSync(join(bin, 'aws'), stored === 'different-key'
      ? '#!/usr/bin/env bash\necho rk_test_key_in_service\n'
      : '#!/usr/bin/env bash\necho "An error occurred (ParameterNotFound) when calling the GetParameter operation: " >&2; exit 254\n');
    for (const tool of ['terraform', 'curl', 'aws']) chmodSync(join(bin, tool), 0o755);
    const harness = join(caseDir, 'harness.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`,
      'MODE=activate; CREATE_ENDPOINT=1; ENV_FILE_OVERRIDE=""; TARGET=production',
      'SSH_ALIAS=footbag-production; HOST_ENV_PATH=/srv/footbag/env; AWS_PROFILE_ARG=stub',
      'SSM_PARAM=/footbag/production/secrets/stripe_secret_key',
      'STRIPE_API_VERSION=v; REQUIRED_WEBHOOK_EVENTS=payment_intent.succeeded',
      'STRIPE_KEY=sk_test_pasted_now; ENDPOINT_WORK=""; WEBHOOK_SECRET=""',
      `host_env_fetch() { cp ${JSON.stringify(hostEnv)} "$2"; HOST_ENV_FETCHED_SHA256=stub; }`,
      source.slice(defsStart, defsEnd),
      source.slice(createStart, createEnd),
      source.slice(regionStart, regionEnd),
      'echo REACHED-THE-WRITES',
      'cr_finish',
    ].join('\n') + '\n');
    const r = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      // The lifted region fetches the host env into a temp file and this harness
      // carries no cleanup, so the copy is kept inside the case directory.
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, FOOTBAG_CR_REPORT_TO: '', TMPDIR: caseDir },
      ...SPAWN_GUARD,
    });
    // Defect caught: the host env copy written to the system temp directory
    // whatever the operator's TMPDIR says, where nothing of this run removes it.
    expect(
      readdirSync(caseDir).filter((f) => f.startsWith('footbag-env-old.')),
      'the host env copy did not land in the TMPDIR the run was given',
    ).toHaveLength(1);
    const creates = existsSync(created) ? readFileSync(created, 'utf-8').split('\n').filter(Boolean).length : 0;
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', creates };
  }

  it('refuses a different key already in service before creating the endpoint at Stripe', () => {
    // Defect caught: activation with --create-endpoint created a live webhook
    // endpoint at Stripe and only then refused because Parameter Store already
    // held a different key, leaving an enabled endpoint, receiving every event,
    // that nothing records and whose secret is lost.
    const refused = activationThroughEndpoint('different-key');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/already holds a different Stripe API key/);
    expect(refused.creates).toBe(0);
    expect(refused.stdout).not.toContain('REACHED-THE-WRITES');
  });

  it('creates the endpoint once when no key is in service yet', () => {
    // The control: the same guard lets a first activation through to the
    // endpoint step and on to the writes.
    const first = activationThroughEndpoint('not-found');
    expect(first.status, first.stderr).toBe(0);
    expect(first.creates).toBe(1);
    expect(first.stdout).toContain('REACHED-THE-WRITES');
  });

  it('asks about the key in service only when activating, never in the modes that keep it', () => {
    // Defect caught: the early key check running for a signing-secret rotation,
    // its completion or a deactivation, none of which supplies a Stripe key, so
    // every one of them is refused on a host whose key is already in service.
    const start = source.indexOf('# The API key parameter is written with --overwrite');
    expect(start, 'the early key check was not found').toBeGreaterThan(-1);
    const end = source.indexOf('\nfi\n', start) + '\nfi\n'.length;
    const run = (mode: string, override: string) => {
      const harness = join(tmpDir, `early-key-${mode}-${override ? 'synthetic' : 'real'}.sh`);
      writeFileSync(harness, [
        'set -euo pipefail',
        `MODE=${mode}; ENV_FILE_OVERRIDE=${JSON.stringify(override)}; STRIPE_KEY=""`,
        'SSM_PARAM=/x; TARGET=production',
        'read_current_stripe_key() { CURRENT_KEY=rk_test_key_in_service; }',
        source.slice(start, end),
        'echo PASSED',
      ].join('\n') + '\n');
      const r = spawnSync('bash', [harness], { encoding: 'utf-8', ...SPAWN_GUARD });
      return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    };
    for (const mode of ['rotate', 'complete', 'deactivate']) {
      const r = run(mode, '');
      expect(r.status, `${mode}: ${r.stderr}`).toBe(0);
      expect(r.stdout, mode).toContain('PASSED');
    }
    const activating = run('activate', '');
    expect(activating.status).toBe(1);
    expect(activating.stderr).toMatch(/already holds a different Stripe API key/);
    // The synthetic mode reaches no AWS, so it has no parameter to ask about.
    expect(run('activate', '/some/env').status).toBe(0);
  });

  it('the temp file holding the key is the one the registered cleanup shreds', () => {
    // A cleanup naming KEY_TMP while the function assigned a local would leave
    // the plaintext secret behind after an interrupt between creating the file
    // and shredding it. The interrupt itself is run in the next case.
    expect(source).toMatch(/KEY_TMP="\$\(mktemp "\$\{TMPDIR:-\/tmp\}\/footbag-ssm-val\.XXXXXX"\)"/);
    expect(source).toMatch(/^cr_cleanup payments_cleanup$/m);
    expect(source).toMatch(/--value "file:\/\/\$KEY_TMP"/);
  });

  it('destroys every local copy of a secret when the run is interrupted', () => {
    // Defect caught: an interrupt part-way left the plaintext key, the env-file
    // copies or the Stripe curl config in /tmp. The cleanup definitions are run
    // with the closing-report library the script uses, and the run is
    // terminated with each file in place.
    const start = source.indexOf('# A plaintext secret left in /tmp');
    const end = source.indexOf('cr_cleanup payments_cleanup');
    expect(start, 'the cleanup definitions were not found').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const caseDir = mkdtempSync(join(tmpDir, 'cleanup-'));
    const files = {
      key: join(caseDir, 'key'),
      newEnv: join(caseDir, 'new-env'),
      oldEnv: join(caseDir, 'old-env'),
      work: join(caseDir, 'work'),
    };
    const harness = join(caseDir, 'harness.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`,
      source.slice(start, end + 'cr_cleanup payments_cleanup'.length),
      `mkdir -p ${JSON.stringify(files.work)}`,
      `printf secret > ${JSON.stringify(join(files.work, 'curlrc'))}`,
      `printf secret > ${JSON.stringify(files.key)}`,
      `printf secret > ${JSON.stringify(files.newEnv)}`,
      `printf secret > ${JSON.stringify(files.oldEnv)}`,
      `KEY_TMP=${JSON.stringify(files.key)}`,
      `NEW_LOCAL=${JSON.stringify(files.newEnv)}`,
      `OLD_LOCAL=${JSON.stringify(files.oldEnv)}`,
      'OLD_LOCAL_OWNED=1',
      `ENDPOINT_WORK=${JSON.stringify(files.work)}`,
      'kill -TERM $$',
      'echo NOT_REACHED',
    ].join('\n') + '\n');
    const r = spawnSync('bash', [harness], {
      encoding: 'utf-8', env: { ...process.env, FOOTBAG_CR_REPORT_TO: '' }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(143);
    for (const [name, path] of Object.entries(files)) {
      expect(existsSync(path), `${name} survived the interrupt`).toBe(false);
    }
  });

  it('keeps the caller\'s own env file under --env-file when interrupted', () => {
    // The other side of the bound: the old copy is the caller's input there, and
    // shredding it would destroy the file they asked the run to rewrite.
    const start = source.indexOf('# A plaintext secret left in /tmp');
    const end = source.indexOf('cr_cleanup payments_cleanup');
    const caseDir = mkdtempSync(join(tmpDir, 'cleanup-own-'));
    const own = join(caseDir, 'callers.env');
    writeFileSync(own, 'SECRETS_ADAPTER=live\n');
    const harness = join(caseDir, 'harness.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`,
      source.slice(start, end + 'cr_cleanup payments_cleanup'.length),
      `OLD_LOCAL=${JSON.stringify(own)}`,
      'kill -TERM $$',
    ].join('\n') + '\n');
    const r = spawnSync('bash', [harness], {
      encoding: 'utf-8', env: { ...process.env, FOOTBAG_CR_REPORT_TO: '' }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(143);
    expect(existsSync(own)).toBe(true);
  });

  /**
   * The next steps each mode prints at the end, run rather than read: the block
   * is lifted whole and run with the mode set, since the modes that reach it on
   * a real host need a terminal for the secret prompt.
   */
  function nextSteps(mode: string, target = 'production'): string {
    const blockStart = source.lastIndexOf('case "$MODE" in\n  activate)\n    echo "== payment credentials provisioned');
    const blockEnd = source.lastIndexOf('\ncr_finish');
    expect(blockStart, 'the next-steps block was not found').toBeGreaterThan(-1);
    expect(blockEnd).toBeGreaterThan(blockStart);
    const harness = join(tmpDir, `next-steps-${mode}-${target}.sh`);
    writeFileSync(harness, [
      'set -euo pipefail',
      `MODE=${mode}`,
      `TARGET=${target}`,
      // What the credential rule selected earlier in a real run: staging's
      // file, and on production no file at all.
      `OPERATOR_CREDENTIAL_DISPLAY="${target === 'production' ? '' : '~/AWS/AWS_OPERATOR.txt'}"`,
      'payments_cred_file() { echo "${OPERATOR_CREDENTIAL_DISPLAY:-~/AWS/<your credential file>}"; }',
      source.slice(blockStart, blockEnd),
    ].join('\n') + '\n');
    const r = spawnSync('bash', [harness], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  }

  it('names the environment in every deploy it tells the operator to run', () => {
    // Defect caught: a bare ./deploy_to_aws.sh, which defaults to staging, so an
    // operator finishing a production rotation deploys staging and production
    // keeps verifying with the old secret it loaded at start.
    for (const mode of ['rotate', 'complete']) {
      const out = nextSteps(mode);
      expect(out, mode).toMatch(/deploy_to_aws\.sh --target production/);
      expect(out, mode).not.toMatch(/deploy_to_aws\.sh\s*$/m);
    }
  });

  it('prints next-step commands that run as pasted: a profile, and the credential file where the host is reached', () => {
    // Defect caught: the completion command printed without --profile or, on
    // staging, without the credential redirect, so the operator closing a
    // rotation window pastes it and the run exits on the missing profile or
    // password; on production, a redirect from a production credential file or
    // a bare `< ` naming no file, which cannot run at all; and the arming
    // command printed without --profile, so arming falls back to an
    // attestation instead of reading the key parameters and the Stripe endpoint.
    const completion = nextSteps('rotate').replace(/\\\n\s*/g, '');
    expect(completion).toMatch(
      /\n\s*bash scripts\/activate-payments\.sh --target production --profile \S+ --complete-webhook-rotation/,
    );
    expect(completion).not.toMatch(/(^|\s)<\s/m);
    const staging = nextSteps('rotate', 'staging').replace(/\\\n\s*/g, '');
    expect(staging).toMatch(
      /< ~\/AWS\/AWS_OPERATOR\.txt bash scripts\/activate-payments\.sh --target staging --profile \S+ --complete-webhook-rotation/,
    );
    const arming = nextSteps('activate').replace(/\\\n\s*/g, '');
    expect(arming).toMatch(/scripts\/arming\.sh --target production --switch payments --state armed --profile \S+/);
  });

  it('refuses, at activation, a different key already in service, naming the rotation; lets the rest through', () => {
    // Defect caught: activation re-run with another key silently replacing the
    // one in service, which cannot be recovered from here; or a first
    // activation over the placeholder, or a re-run with the same key, refused.
    const blockStart = source.indexOf('  if [[ -n "$CURRENT_KEY" && "$CURRENT_KEY" != TODO-*');
    expect(blockStart, 'the replacement check was not found').toBeGreaterThan(-1);
    const blockEnd = source.indexOf('\n  fi\n', blockStart) + '\n  fi\n'.length;
    expect(blockEnd).toBeGreaterThan(blockStart);
    const check = (current: string) => {
      const harness = join(tmpDir, `replace-${current || 'none'}.sh`);
      writeFileSync(harness, [
        'set -euo pipefail',
        'SSM_PARAM=/x; TARGET=production',
        `CURRENT_KEY=${JSON.stringify(current)}; STRIPE_KEY=rk_test_new`,
        source.slice(blockStart, blockEnd),
        'echo WOULD-WRITE',
      ].join('\n') + '\n');
      const r = spawnSync('bash', [harness], { encoding: 'utf-8', ...SPAWN_GUARD });
      return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    };
    const different = check('rk_test_old');
    expect(different.status).toBe(1);
    expect(different.stdout).not.toContain('WOULD-WRITE');
    expect(different.stderr).toMatch(/already holds a different Stripe API key/);
    expect(different.stderr).toMatch(/--target production --profile <profile> --rotate-api-key/);
    for (const current of ['', 'TODO-placeholder', 'rk_test_new']) {
      const r = check(current);
      expect(r.status, `${current}: ${r.stderr}`).toBe(0);
      expect(r.stdout, current).toContain('WOULD-WRITE');
    }
  });

  /**
   * The read of the key already in Parameter Store, run rather than read. The
   * real-host path needs a terminal for the key prompt, so the read's
   * definitions are run on their own with the closing-report library the script
   * uses, against a stand-in aws on PATH. The errors are the AWS CLI's
   * documented "An error occurred (<Code>) when calling the <Operation>
   * operation" shape with the service's own error codes.
   */
  function readCurrentKey(answer: 'value' | 'not-found' | 'denied') {
    const start = source.indexOf('# Reads a Parameter Store value without decrypting');
    const end = source.indexOf('if (( DRY_RUN )); then');
    expect(start, 'the key-read definitions were not found').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const caseDir = mkdtempSync(join(tmpDir, 'key-read-'));
    const bin = join(caseDir, 'bin');
    mkdirSync(bin);
    const reply = {
      value: `echo ${SECRETS.STRIPE_SECRET_KEY_VALUE}`,
      'not-found': 'echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: " >&2; exit 254',
      denied: 'echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: stub denial" >&2; exit 254',
    }[answer];
    writeFileSync(join(bin, 'aws'), `#!/usr/bin/env bash\n${reply}\n`);
    chmodSync(join(bin, 'aws'), 0o755);
    const harness = join(caseDir, 'harness.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`,
      'AWS_PROFILE_ARG=stub',
      'SSM_PARAM=/footbag/production/secrets/stripe_secret_key',
      source.slice(start, end),
      'read_current_stripe_key',
      'printf "KEY=<%s>\\n" "$CURRENT_KEY"',
      'cr_finish',
    ].join('\n') + '\n');
    const r = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, FOOTBAG_CR_REPORT_TO: '' },
      ...SPAWN_GUARD,
    });
    const stderr = r.stderr ?? '';
    return { status: r.status, stdout: r.stdout ?? '', report: stderr.slice(stderr.indexOf('==== Closing report')) };
  }

  it('stops, with the reason, when the existing key cannot be read', () => {
    // Defect caught: a denied read was taken as "no key there", so activation
    // went on to overwrite a live Stripe key the guard exists to protect.
    const r = readCurrentKey('denied');
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/KEY=/);
    expect(r.report).toMatch(/Errors \(\d+\):[\s\S]*AccessDeniedException/);
  });

  it('treats a parameter that does not exist as holding no key', () => {
    const r = readCurrentKey('not-found');
    expect(r.status, r.report).toBe(0);
    expect(r.stdout).toContain('KEY=<>');
  });

  it('hands back the key the parameter holds, for the replacement check', () => {
    const r = readCurrentKey('value');
    expect(r.status, r.report).toBe(0);
    expect(r.stdout).toContain(`KEY=<${SECRETS.STRIPE_SECRET_KEY_VALUE}>`);
  });

  it('plans the key rotation as a Parameter Store write alone, and refuses the retired override', () => {
    // Defect caught: the rotation mode missing, so the key in service has no
    // route to be replaced; or an old command carrying the retired override
    // running as a plain activation instead of stopping.
    const plan = runScript(['--target', 'production', '--rotate-api-key', '--dry-run']);
    expect(plan.exitCode, plan.stderr).toBe(0);
    expect(plan.stdout).toMatch(/--name \/footbag\/production\/secrets\/stripe_secret_key/);
    expect(plan.stdout).not.toMatch(/--name \/footbag\/production\/secrets\/stripe_webhook_secret/);
    const retired = runScript(['--target', 'production', '--replace-key', '--dry-run']);
    expect(retired.exitCode).toBe(2);
    expect(retired.stderr).toMatch(/unknown argument '--replace-key'/);
  });

  it('refuses a key rotation on staging, which never holds a Stripe key, and in the synthetic mode', () => {
    // Defect caught: a live Stripe key written into staging, whose config
    // loader refuses the live payment SDK; or a synthetic run reporting a
    // rotation it never made.
    const staging = runScript(['--target', 'staging', '--rotate-api-key', '--profile', 'p']);
    expect(staging.exitCode).toBe(1);
    expect(staging.stderr).toMatch(/staging never activates live payments/);
    const synthetic = runScript(
      ['--target', 'production', '--rotate-api-key', '--env-file', writeEnvFile(['SECRETS_ADAPTER=live'])],
    );
    expect(synthetic.exitCode).toBe(2);
    expect(synthetic.stderr).toMatch(/--rotate-api-key writes Parameter Store alone/);
  });

  it('the printed plan states that the checks precede the writes', () => {
    const result = runScript(['--target', 'production', '--dry-run']);
    const checks = result.stdout.indexOf('Check every refusal BEFORE anything is written');
    const keyPut = result.stdout.indexOf('--name /footbag/production/secrets/stripe_secret_key');
    expect(checks).toBeGreaterThan(-1);
    expect(keyPut).toBeGreaterThan(checks);
  });
});

/**
 * Deactivation is what keeps a test-mode exercise from closing a door. The
 * signing secret it installs otherwise outlives disarming, because the deploy
 * re-syncs it from Parameter Store whatever the arming state, and a later plain
 * activation then refuses to replace a secret already in service while the
 * rotation refuses for want of the live adapter disarming removed. Returning
 * both host lines and all three parameters to their pre-activation state makes
 * the next activation a first activation.
 */
describe('activate-payments.sh — deactivation leaves nothing behind', () => {
  const DARK_HOST = [
    'FOOTBAG_ENV=production',
    'SECRETS_ADAPTER=live',
    'PAYMENT_ADAPTER=stub',
    'STRIPE_WEBHOOK_SECRET=whsec_fromtheexercise',
    'STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_abc',
    'SESSION_SECRET=unrelated',
  ];

  it('removes both signing-secret lines and keeps everything else', () => {
    const envFile = writeEnvFile([...DARK_HOST, 'STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_older']);

    const result = runScript(['--target', 'production', '--env-file', envFile, '--deactivate']);
    const after = readFileSync(envFile, 'utf-8');

    expect(result.exitCode).toBe(0);
    expect(after).not.toMatch(/^STRIPE_WEBHOOK_SECRET=/m);
    expect(after).not.toMatch(/^STRIPE_WEBHOOK_SECRET_PREVIOUS=/m);
    expect(after).toMatch(/^SESSION_SECRET=unrelated$/m);
    expect(after).toMatch(/^SECRETS_ADAPTER=live$/m);
  });

  it('leaves the stub twin in place, because a dark host verifies against it', () => {
    const envFile = writeEnvFile(DARK_HOST);

    runScript(['--target', 'production', '--env-file', envFile, '--deactivate']);

    expect(readFileSync(envFile, 'utf-8')).toMatch(/^STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_abc$/m);
  });

  it('refuses on a host still running the live adapter, and changes nothing', () => {
    const envFile = writeEnvFile([
      'FOOTBAG_ENV=production',
      'SECRETS_ADAPTER=live',
      'PAYMENT_ADAPTER=live',
      'STRIPE_WEBHOOK_SECRET=whsec_inservice',
    ]);
    const before = readFileSync(envFile, 'utf-8');

    const result = runScript(['--target', 'production', '--env-file', envFile, '--deactivate']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/disarm payments before removing/);
    // Defect caught: the disarm command printed without --profile, so the
    // operator following it reaches arming's attestation path, not the read.
    expect(result.stderr.replace(/\\\n\s*/g, '')).toMatch(/--switch payments --state dark --profile \S+/);
    expect(readFileSync(envFile, 'utf-8')).toEqual(before);
  });

  // Defect caught: payments armed but not yet deployed leave the host reading
  // dark, so the credentials are cleared and the next deploy starts production
  // on the live payment adapter with no signing secret, which refuses to boot.
  it.each([
    ['armed', 'echo armed', 1, /payments are armed/],
    ['unreadable', 'echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: denied" >&2; exit 254', 1, /AccessDeniedException/],
    ['dark', 'echo dark', 0, null],
    ['never set', 'echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: " >&2; exit 254', 0, null],
  ])('judges darkness from the arming switch too: %s', (_label, answer, status, says) => {
    const source = readFileSync(SCRIPT, 'utf-8');
    const defs = source.slice(source.indexOf('# Reads a Parameter Store value without decrypting'), source.indexOf('if (( DRY_RUN )); then'));
    const start = source.indexOf('case "$MODE" in\n  activate)\n    # First-time activation must not silently');
    expect(start, 'the mode checks were not found').toBeGreaterThan(-1);
    const checks = source.slice(start, source.indexOf('\nesac\n', start) + 6);
    const caseDir = mkdtempSync(join(tmpDir, 'armed-switch-'));
    // Answers for the payments switch alone, so reading any other one fails.
    writeFileSync(join(caseDir, 'aws'), `#!/usr/bin/env bash\n[[ " $* " == *" --name /footbag/production/app/payments_armed "* ]] || exit 97\n${answer}\n`);
    chmodSync(join(caseDir, 'aws'), 0o755);
    const harness = join(caseDir, 'harness.sh');
    writeFileSync(harness, [
      'set -euo pipefail',
      `source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`,
      'MODE=deactivate; TARGET=production; AWS_PROFILE_ARG=stub; ENV_FILE_OVERRIDE=""',
      'SSM_PARAM=/x; CURRENT_WS=whsec_held; PREVIOUS_WS=""',
      defs,
      `OLD_LOCAL=${JSON.stringify(writeEnvFile(DARK_HOST))}`,
      checks,
      'echo REACHED-THE-WRITES',
      'cr_finish',
    ].join('\n') + '\n');
    const r = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${caseDir}:${process.env.PATH ?? ''}`, FOOTBAG_CR_REPORT_TO: '' },
      ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(status);
    expect((r.stdout ?? '').includes('REACHED-THE-WRITES')).toBe(status === 0);
    if (says) expect(r.stderr).toMatch(says);
  });

  it('is a no-op on a host that never held a secret', () => {
    const envFile = writeEnvFile([
      'FOOTBAG_ENV=production',
      'SECRETS_ADAPTER=live',
      'PAYMENT_ADAPTER=stub',
    ]);
    const before = readFileSync(envFile, 'utf-8');

    const result = runScript(['--target', 'production', '--env-file', envFile, '--deactivate']);

    expect(result.exitCode).toBe(0);
    expect(readFileSync(envFile, 'utf-8')).toEqual(before);
  });

  it('needs no secret in the environment, unlike activation', () => {
    const envFile = writeEnvFile(DARK_HOST);

    const result = runScript(['--target', 'production', '--env-file', envFile, '--deactivate']);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toMatch(/STRIPE_SECRET_KEY_VALUE/);
  });

  it('plans all three parameters back to the placeholder, and the refusal that guards it', () => {
    const result = runScript(['--target', 'production', '--deactivate', '--dry-run']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('/footbag/production/secrets/stripe_secret_key');
    expect(result.stdout).toContain('/footbag/production/secrets/stripe_webhook_secret');
    expect(result.stdout).toContain('/footbag/production/secrets/stripe_webhook_secret_previous');
    expect(result.stdout).toMatch(/REFUSE if\s*\n?\s*PAYMENT_ADAPTER=live/);
    expect(result.stdout).toContain('Require the typed APPLY confirmation');
  });

  it('resets the parameters before touching the host, so a deploy between the two cannot undo it', () => {
    const result = runScript(['--target', 'production', '--deactivate', '--dry-run']);
    const params = result.stdout.indexOf('Return all three parameters to the placeholder');
    const host = result.stdout.indexOf('Remove the STRIPE_WEBHOOK_SECRET and');

    expect(params).toBeGreaterThan(-1);
    expect(host).toBeGreaterThan(params);
  });
});

describe('activate-payments.sh — a declined push says what is already written', () => {
  const source = readFileSync(SCRIPT, 'utf-8');

  it('names Parameter Store in every mode that has already written it', () => {
    // Parameter Store is written before the host push in all three modes, by
    // design: a deploy landing between the two reads a placeholder and leaves
    // the host alone, where the reverse order would let it reinstall the secret
    // being removed. The cost is that declining the push leaves a real
    // divergence, and an operator who declined will assume it undid the run.
    const abort = source.slice(source.indexOf('Aborted: env file not pushed'));
    const branch = abort.slice(0, abort.indexOf('exit 1'));
    expect(branch).toMatch(/activate\)/);
    expect(branch).toMatch(/rotate\)/);
    expect(branch).toMatch(/complete\)/);
    expect(branch).toMatch(/deactivate\)/);
  });

  it('tells a declined deactivation that no deploy will finish the removal', () => {
    // The one case that does not resolve by itself: a placeholder parameter
    // means "no outgoing secret", so the deploy skips the host rather than
    // clearing it, and the host keeps a live signing secret indefinitely.
    const abort = source.slice(source.indexOf('Aborted: env file not pushed'));
    const branch = abort.slice(0, abort.indexOf('exit 1'));
    expect(branch).toMatch(/will NOT remove it/);
    expect(branch).toMatch(/Re-run --deactivate/);
  });
});

describe('activate-payments.sh — prompts never read the credential stream', () => {
  const source = readFileSync(SCRIPT, 'utf-8');

  it('reads every hidden secret from the terminal, not stdin', () => {
    // Stdin carries the host sudo password on line one and the rest of the
    // operator's credential file behind it. A prompt left reading stdin would
    // take the next line of that file as the typed answer and install it as a
    // Stripe key or signing secret, with nothing visible to say it happened.
    const hidden = source.split('\n').filter((l) => /\bread -rs\b/.test(l));
    expect(hidden.length).toBeGreaterThan(0);
    hidden.forEach((line) => {
      expect(line).toMatch(/< \/dev\/tty/);
    });
  });

  it('checks the origin hop for a live production key before any secret is written', () => {
    // Defect caught: a live Stripe key goes in, and real money starts moving,
    // while webhook deliveries still cross the CloudFront-to-origin hop in clear.
    // The run that reaches this point needs a terminal for the key prompt, so the
    // wiring is pinned in the source: the check sits behind the live-key
    // condition and comes before the first parameter write.
    const guard = /if \[\[ "\$TARGET" == "production" && \( "\$STRIPE_KEY" == sk_live_\* \|\| "\$STRIPE_KEY" == rk_live_\* \) && -z "\$ENV_FILE_OVERRIDE" \]\]; then[\s\S]*?origin_hop_encrypted[\s\S]*?origin_hop_refusal "install a live Stripe key"[\s\S]*?exit 1/;
    const match = guard.exec(source);
    expect(match, 'live-key origin-hop guard not found').not.toBeNull();
    const firstWrite = source.indexOf('put_ssm_secret "$SSM_PARAM" "$STRIPE_KEY"');
    expect(firstWrite).toBeGreaterThan(0);
    expect(match!.index).toBeLessThan(firstWrite);
  });

  it('routes both typed confirmations through the terminal helper', () => {
    // Both say APPLY: one word for every confirmation in the tree, so an operator
    // has one thing to type and no phrase to look up. What matters here is that
    // each is read through the helper rather than off stdin, which carries the
    // password on this script's path.
    const prompts = source.match(/confirm_from_tty "Type 'APPLY' to continue: " "APPLY"/g) ?? [];
    expect(prompts).toHaveLength(2);
    expect(source).toMatch(/confirm_from_tty "Type 'APPLY' to rotate it: " "APPLY"/);
    // No bare stdin read is left behind to catch a phrase.
    expect(source).not.toMatch(/^\s*read -r CONFIRM\s*$/m);
  });

  /**
   * A real-host run with no terminal, against stand-ins: the credential line on
   * stdin, an alias that resolves, a host that answers the identity question as
   * `hostAnswers` (the target itself by default), and an `aws` whose identity
   * proof the caller may break. Every connection goes to a stub; the host's
   * address is a documentation-range one that routes nowhere. Returns the run
   * and the two files that record whether the host was asked anything and
   * whether a session past the identity question was opened.
   */
  function runRealHostWithoutTerminal(opts: { hostAnswers?: string; awsEnv?: Record<string, string> } = {}) {
    const caseDir = mkdtempSync(join(tmpDir, 'real-host-'));
    const stubDir = join(caseDir, 'bin');
    mkdirSync(stubDir, { recursive: true });
    const asked = join(caseDir, 'host-asked.txt');
    const sessions = join(caseDir, 'sessions.txt');
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.20\\nuser footbag\\n"; exit 0; fi',
      'done',
      `echo "$*" >> "${asked}"`,
      opts.hostAnswers === undefined ? hostIdentityAnswer() : hostIdentityAnswer(opts.hostAnswers),
      `echo "$*" >> "${sessions}"`,
      'exit 0',
    ].join('\n'));
    chmodSync(join(stubDir, 'ssh'), 0o755);
    const pin = join(caseDir, 'pin');
    writeFileSync(pin, '[203.0.113.20]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE\n');
    // The mode is set here rather than left to the machine's umask, which on a
    // group-writable default makes the script refuse the pin before the prompt.
    chmodSync(pin, 0o644);

    // Production's password is handed on, as a calling run hands it, so the
    // run gets past the password and meets the guard under test.
    const result = handedOnRun([
      'bash', SCRIPT, '--target', 'production', '--profile', 'footbag-operator',
    ], 'fixture-sudo-password', {
      ...process.env,
      ...(opts.awsEnv ?? awsIdentityStubEnv(caseDir)),
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      FOOTBAG_KNOWN_HOSTS: pin,
    }, process.cwd());
    return { result, asked, sessions };
  }

  it('refuses production with nothing handed on and no terminal, before asking the host anything', () => {
    // Defect caught: an old `< credential-file` invocation, or a scheduled job,
    // reaching production's host on a password nobody typed.
    const caseDir = mkdtempSync(join(tmpDir, 'real-host-'));
    const stubDir = join(caseDir, 'bin');
    mkdirSync(stubDir, { recursive: true });
    const asked = join(caseDir, 'host-asked.txt');
    writeFileSync(join(stubDir, 'ssh'), [
      '#!/usr/bin/env bash',
      'for a in "$@"; do',
      '  if [[ "$a" == "-G" ]]; then printf "hostname 203.0.113.20\\nuser footbag\\n"; exit 0; fi',
      'done',
      `echo "$*" >> "${asked}"`,
      'exit 0',
    ].join('\n'), { mode: 0o755 });
    const result = detachedRun(['bash', SCRIPT, '--target', 'production', '--profile', 'footbag-operator'], {
      ...process.env, ...awsIdentityStubEnv(caseDir), PATH: `${stubDir}:${process.env.PATH ?? ''}`,
    }, 'fixture-sudo-password\n', process.cwd());
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/typed at the terminal, and this\s+run has none/);
    expect(existsSync(asked)).toBe(false);
  });

  it('refuses the real-host modes outright when there is no terminal to prompt on', () => {
    // Defect caught: with no controlling terminal the run falls through to a
    // prompt that cannot be answered, rather than stopping before it. Run under
    // setsid, which leaves the script no terminal, past every earlier check.
    const { result, sessions } = runRealHostWithoutTerminal();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/no terminal available; this mode has to prompt for secrets/);
    // It stopped at the guard: no session beyond the identity question was opened.
    expect(existsSync(sessions)).toBe(false);
  });

  it('refuses before asking the host anything when the AWS identity cannot be proved', () => {
    // Defect caught: a dead or wrong AWS credential discovered only after the
    // operator has typed the Stripe key and worked through the Dashboard. The
    // proof runs first, and a run it fails never reaches the host.
    const stub = join(tmpDir, 'aws-identity-fails.sh');
    writeFileSync(stub, [
      '#!/usr/bin/env bash',
      'if [[ "$1" == "configure" && "$2" == "list-profiles" ]]; then echo footbag-operator; exit 0; fi',
      'echo "An error occurred (ExpiredToken)" >&2',
      'exit 255',
    ].join('\n'));
    chmodSync(stub, 0o755);
    const { result, asked } = runRealHostWithoutTerminal({
      awsEnv: { AWS_PROFILE_BIN: stub, AWS_IDENTITY_BIN: stub },
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).not.toMatch(/no terminal available/);
    expect(existsSync(asked)).toBe(false);
  });

  it('refuses a host that records another environment before the first prompt', () => {
    // Defect caught: the parameter paths follow the label and the env file
    // follows the host, so a host that is not the target splits one activation
    // across two environments, found only after the operator's work is done.
    const { result, sessions } = runRealHostWithoutTerminal({ hostAnswers: 'staging' });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/records FOOTBAG_ENV=staging/);
    expect(result.stderr).not.toMatch(/no terminal available/);
    expect(existsSync(sessions)).toBe(false);
  });
});

/**
 * --rotate-api-key, the only route that replaces the Stripe API key in
 * service. Run whole at a pseudo-terminal, typing the key and the
 * confirmation as an operator would, against a stand-in `aws` that keeps the
 * parameter's value in a file: get-parameter answers from it and put-parameter
 * replaces it with the file the run passes, so the run's read-back sees what
 * the write left. No host is involved: the mode never reaches one.
 */
describe.skipIf(!HAS_PTY_DRIVER)('activate-payments.sh — Stripe API key rotation', () => {
  const OLD_KEY = 'rk_test_in_service_fake';
  const NEW_KEY = 'rk_test_rotated_fake';

  function rotate(stored: string, typed: string[]) {
    const caseDir = mkdtempSync(join(tmpDir, 'rotate-key-'));
    const bin = join(caseDir, 'bin');
    mkdirSync(bin);
    const state = join(caseDir, 'param-value');
    const calls = join(caseDir, 'calls.log');
    writeFileSync(state, stored);
    writeFileSync(join(bin, 'aws'), [
      '#!/usr/bin/env bash',
      `echo "$*" >> ${JSON.stringify(calls)}`,
      'case "$2" in',
      `  get-parameter) cat ${JSON.stringify(state)}; echo ;;`,
      '  put-parameter)',
      '    while [[ $# -gt 0 ]]; do',
      `      if [[ "$1" == "--value" ]]; then cp "\${2#file://}" ${JSON.stringify(state)}; fi`,
      '      shift',
      '    done',
      '    ;;',
      'esac',
      'exit 0',
    ].join('\n'));
    chmodSync(join(bin, 'aws'), 0o755);
    const r = spawnAtTerminal(
      `bash ${SCRIPT} --target production --profile footbag-operator --rotate-api-key`,
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ...NO_AWS_CREDENTIALS,
          ...awsIdentityStubEnv(caseDir),
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
        typed: typed.map((a) => `${a}\n`).join(''),
      },
    );
    return {
      status: r.status,
      out: `${r.stdout}${r.stderr}`.replace(/\r/g, ''),
      stored: readFileSync(state, 'utf-8'),
      puts: (existsSync(calls) ? readFileSync(calls, 'utf-8') : '').split('\n').filter((c) => c.startsWith('ssm put-parameter')),
    };
  }

  it('replaces the key in service once APPLY is typed, and reads it back', () => {
    // Defect caught: no route to replace a revoked or compromised key, or one
    // that writes without the rotation flag and is refused by the shared writer.
    const r = rotate(OLD_KEY, [NEW_KEY, 'APPLY']);
    expect(r.status, r.out).toBe(0);
    expect(r.stored).toBe(NEW_KEY);
    expect(r.puts).toHaveLength(1);
    expect(r.puts[0]).toMatch(/--name \/footbag\/production\/secrets\/stripe_secret_key/);
    expect(r.puts[0]).toMatch(/--value file:\/\//);
    // Defect caught: more of either key than its public prefix printed.
    expect(r.out).not.toContain('rotated456');
    expect(r.out).not.toContain('inservice123');
    // Defect caught: the operator left believing a live key is already in use,
    // or told to deploy the wrong environment.
    expect(r.out).toMatch(/deploy_to_aws\.sh --target production/);
  });

  it('writes nothing without the typed APPLY', () => {
    // Defect caught: the key in service replaced with nobody confirming it.
    const r = rotate(OLD_KEY, [NEW_KEY, 'yes']);
    expect(r.status).toBe(1);
    expect(r.stored).toBe(OLD_KEY);
    expect(r.puts).toHaveLength(0);
  });

  it('refuses before asking for a key when none is stored yet, naming activation', () => {
    // Defect caught: rotation used as a second way to store a first key, or
    // the operator made to paste a key the run then cannot use.
    const r = rotate('TODO-set-via-cli-after-apply', []);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/holds no Stripe API key yet, so there is nothing to rotate/);
    expect(r.out).not.toMatch(/Stripe secret API key \(input hidden\)/);
    expect(r.puts).toHaveLength(0);
  });

  it('refuses a key of the wrong shape before the confirmation, and writes nothing', () => {
    // Defect caught: a publishable key, which authenticates no server call,
    // installed as the server key.
    const r = rotate(OLD_KEY, ['pk_test_publishable789']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/Stripe server keys start with rk_live_ or rk_test_/);
    expect(r.stored).toBe(OLD_KEY);
    expect(r.puts).toHaveLength(0);
  });

  it('writes nothing when the pasted key is already the one in service', () => {
    // Defect caught: a re-run after a rotation that landed rewriting the
    // parameter and reporting a second rotation.
    const r = rotate(OLD_KEY, [OLD_KEY]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/already holds the pasted key/);
    expect(r.puts).toHaveLength(0);
  });
});
