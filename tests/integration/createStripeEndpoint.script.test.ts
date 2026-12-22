/**
 * scripts/create-stripe-endpoint.sh — creating, verifying and repairing the endpoint.
 *
 * A real run prompts for a live Stripe secret key and talks to the Stripe API,
 * which CI cannot exercise. The script carries two named test seams for exactly
 * this: FOOTBAG_STRIPE_ENDPOINT_CURL_BIN replaces curl, and
 * FOOTBAG_STRIPE_ENDPOINT_TF_BIN replaces the terraform read that resolves the
 * distribution domain. The key may come from the environment only while the
 * curl seam is in use, so no test path can reach the real account.
 *
 * These tests pin what --verify is for. An event-set diff run once, against the
 * creation call's own response, and never again misses an endpoint edited
 * afterwards, or one left behind by a code change that added an event, while
 * Stripe silently stops delivering. So the
 * cases that matter here are the disagreements — missing events, unexpected
 * ones, a wildcard subscription, a stale URL, a version off the pin — and the
 * refusals that keep --repair from papering over the ones it cannot fix.
 *
 * The expected event list is read out of the activation script rather than
 * restated, for the same reason the script itself reads it there: a second copy
 * is a second thing to drift.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { requireToolInCI } from '../fixtures/toolAvailability';

/**
 * The no-terminal case has to create its own absence of a terminal.
 *
 * A controlling terminal is inherited, not chosen: a developer running the
 * suite from their own shell hands one to every process the run spawns, and the
 * script then does the right thing and prompts, on that developer's terminal,
 * until the spawn bound kills it. The case passes only where no terminal
 * happened to be attached, which is the runner and an editor's task pane, so
 * the machine decides the verdict rather than the test. `setsid` puts the
 * script in a session of its own with no controlling terminal, which is the
 * condition the case is about; `--wait` keeps its exit status and its stderr.
 */
const SETSID = requireToolInCI('setsid', '--version');

const SCRIPT = join(process.cwd(), 'scripts/create-stripe-endpoint.sh');
const ACTIVATE = join(process.cwd(), 'scripts/activate-payments.sh');

const DOMAIN = 'd1234abcdef8.cloudfront.net';
const EXPECTED_URL = `https://${DOMAIN}/payments/webhook`;
/** What terraform's `platform_url` output reads once the custom-domain flag is
 *  on: the `www` host, never the bare apex, which only redirects. */
const CANONICAL_ORIGIN = 'https://www.footbag.org';

/** The key every keyed run supplies through the seam. */
const SYNTHETIC_KEY = 'sk_live_synthetic';

/** What curl 7.81.0 printed for `curl -sS http://127.0.0.1:1/`, captured on a
 *  workstation on 2026-11-24, exit status 7. */
const CURL_CONNECT_FAILURE = 'curl: (7) Failed to connect to 127.0.0.1 port 1 after 0 ms: Connection refused';

/** The closing report a run ends with: everything after its heading. */
function closingReport(stderr: string): string {
  const at = stderr.lastIndexOf('==== Closing report: create-stripe-endpoint.sh ====');
  expect(at, `the run ends with a closing report:\n${stderr}`).toBeGreaterThan(-1);
  return stderr.slice(at);
}

/** The dispatcher's event list and pinned version, from their single source. */
function readFromActivationScript(name: string): string {
  const line = readFileSync(ACTIVATE, 'utf-8')
    .split('\n')
    .find((l) => l.startsWith(`${name}=`));
  if (!line) throw new Error(`${name} not found in the activation script`);
  return line.split('"')[1];
}
const REQUIRED_EVENTS = readFromActivationScript('REQUIRED_WEBHOOK_EVENTS').split(/\s+/);
const PINNED_VERSION = readFromActivationScript('STRIPE_API_VERSION');

/** The five events added after the live endpoint was created, in commit 4292d823. */
const ADDED_AFTER_LIVE_ENDPOINT = [
  'refund.failed',
  'refund.updated',
  'charge.dispute.updated',
  'charge.dispute.funds_reinstated',
  'invoice.paid',
];

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Every argv the curl seam saw, one line per invocation. */
  curlCalls: string[];
}

let tmpDir: string;
let fakeCurl: string;
let fakeTerraform: string;
let caseCounter = 0;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'footbag-test-create-stripe-endpoint-'));

  // Answers the two outputs the script reads: the distribution's own name, which
  // the endpoint is created against, and the canonical origin, which is where
  // the cutover moves it. Both are real outputs; answering only the first is how
  // the script came to rebuild the second by hand. FAKE_TF_FAIL names an output
  // to refuse, the way terraform does for an output the state lacks.
  fakeTerraform = join(tmpDir, 'fake-terraform.sh');
  writeFileSync(
    fakeTerraform,
    [
      '#!/usr/bin/env bash',
      'for arg in "$@"; do',
      '  if [[ -n "${FAKE_TF_FAIL:-}" && "$arg" == "$FAKE_TF_FAIL" ]]; then',
      '    echo "Error: Output \\"$arg\\" not found" >&2; exit 1',
      '  fi',
      'done',
      'for arg in "$@"; do',
      `  if [[ "$arg" == "platform_url" ]]; then echo "${CANONICAL_ORIGIN}"; exit 0; fi`,
      'done',
      `echo "${DOMAIN}"`,
      '',
    ].join('\n'),
  );
  chmodSync(fakeTerraform, 0o755);

  // Answers the collection GET from FAKE_LIST and any single-endpoint GET or
  // POST from FAKE_SINGLE, and records every argv so a test can prove that a
  // read-only run wrote nothing. FAKE_CURL_FAIL makes the call fail the way curl
  // -sS does when it cannot connect: its own error line on stderr, then its exit
  // status. CURL_CONNECT_FAILURE is that line as curl printed it.
  fakeCurl = join(tmpDir, 'fake-curl.sh');
  writeFileSync(
    fakeCurl,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'printf "%s\\n" "$*" >> "$FAKE_LOG"',
      'if [[ -n "${FAKE_CURL_FAIL:-}" ]]; then',
      `  echo ${JSON.stringify(CURL_CONNECT_FAILURE)} >&2; exit 7`,
      'fi',
      // A write disabling an endpoint changes what the account lists from then
      // on, as Stripe does, when the case supplies the list that follows it.
      'if [[ " $* " == *" disabled=true "* && -n "${FAKE_LIST_AFTER_DISABLE:-}" ]]; then',
      '  cp "$FAKE_LIST_AFTER_DISABLE" "$FAKE_LIST"',
      'fi',
      'OUT=""; URL=""; prev=""',
      'for arg in "$@"; do',
      '  if [[ "$prev" == "-o" ]]; then OUT="$arg"; fi',
      '  case "$arg" in https://api.stripe.com/*) URL="$arg" ;; esac',
      '  prev="$arg"',
      'done',
      // A create posts to the collection with -d; Stripe answers the new
      // endpoint, read from FAKE_SINGLE, where a case asks for it.
      'if [[ "$URL" == */webhook_endpoints && " $* " == *" -d url="* && -n "${FAKE_CREATE_ANSWERS:-}" ]]; then',
      '  cat "$FAKE_SINGLE" > "$OUT"',
      'elif [[ "$URL" == */webhook_endpoints ]]; then',
      '  cat "$FAKE_LIST" > "$OUT"',
      'else',
      '  cat "$FAKE_SINGLE" > "$OUT"',
      'fi',
      '',
    ].join('\n'),
  );
  chmodSync(fakeCurl, 0o755);
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

interface EndpointOverrides {
  id?: string;
  url?: string;
  apiVersion?: string;
  events?: string[];
  status?: string;
}

function endpoint(overrides: EndpointOverrides = {}): Record<string, unknown> {
  return {
    id: overrides.id ?? 'we_synthetic',
    object: 'webhook_endpoint',
    status: overrides.status ?? 'enabled',
    url: overrides.url ?? EXPECTED_URL,
    api_version: overrides.apiVersion ?? PINNED_VERSION,
    enabled_events: overrides.events ?? REQUIRED_EVENTS,
  };
}

interface RunOptions {
  /** The account's endpoint list, as the collection GET returns it. */
  list?: Record<string, unknown>[];
  /** The whole collection GET body, in place of a list built from `list`. */
  listBody?: Record<string, unknown>;
  /** What a single-endpoint GET or POST returns; defaults to a corrected one. */
  single?: Record<string, unknown>;
  /** The endpoint list the account reads once an endpoint has been disabled. */
  listAfterDisable?: Record<string, unknown>[];
  /** Omit the key so the run has neither a synthetic key nor a terminal. */
  withKey?: boolean;
  /** Detach from the controlling terminal, so the run genuinely has none. */
  noTerminal?: boolean;
  /** Run at a pseudo-terminal and type this at the confirmation, as an operator would on production. */
  typed?: string;
  env?: Record<string, string>;
}

function runScript(args: string[], opts: RunOptions = {}): RunResult {
  caseCounter += 1;
  const listPath = join(tmpDir, `list-${caseCounter}.json`);
  const singlePath = join(tmpDir, `single-${caseCounter}.json`);
  const logPath = join(tmpDir, `curl-${caseCounter}.log`);

  writeFileSync(listPath, JSON.stringify(opts.listBody ?? { object: 'list', data: opts.list ?? [endpoint()] }));
  writeFileSync(singlePath, JSON.stringify(opts.single ?? endpoint()));
  writeFileSync(logPath, '');
  const afterDisablePath = join(tmpDir, `list-after-disable-${caseCounter}.json`);
  if (opts.listAfterDisable) {
    writeFileSync(afterDisablePath, JSON.stringify({ object: 'list', data: opts.listAfterDisable }));
  }

  const env: Record<string, string> = {
    ...process.env,
    // The terraform reads are preceded by settling and proving an identity.
    ...awsIdentityStubEnv(tmpDir),
    FOOTBAG_STRIPE_ENDPOINT_CURL_BIN: fakeCurl,
    FOOTBAG_STRIPE_ENDPOINT_TF_BIN: fakeTerraform,
    FAKE_LIST: listPath,
    FAKE_SINGLE: singlePath,
    FAKE_LOG: logPath,
    ...(opts.listAfterDisable ? { FAKE_LIST_AFTER_DISABLE: afterDisablePath } : {}),
    ...opts.env,
  };
  if (opts.withKey !== false) env.FOOTBAG_STRIPE_ENDPOINT_KEY_VALUE = SYNTHETIC_KEY;

  const [command, argv] = opts.noTerminal
    ? ['setsid', ['--wait', 'bash', SCRIPT, ...args]]
    : ['bash', [SCRIPT, ...args]];

  // At a terminal the script's two streams arrive as one, so both fields carry it.
  const result = opts.typed !== undefined
    ? (() => {
      const r = spawnAtTerminal(['bash', SCRIPT, ...args].map((a) => JSON.stringify(a)).join(' '),
        { typed: `${opts.typed}\n`, env, cwd: process.cwd() });
      // A terminal ends each line with a carriage return as well.
      const shown = r.stdout.replace(/\r\n/g, '\n');
      return { status: r.status, stdout: shown, stderr: `${shown}${r.stderr}` };
    })()
    : spawnSync(command as string, argv as string[], {
      cwd: process.cwd(),
      env,
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });

  const log = existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '';
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    curlCalls: log.split('\n').filter((l) => l.trim() !== ''),
  };
}

describe('create-stripe-endpoint.sh — argument validation', () => {
  it('rejects an unknown argument', () => {
    const result = runScript(['--bogus']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/unknown argument/);
  });

  it('rejects an invalid target', () => {
    const result = runScript(['--target', 'dev', '--mode', 'live', '--verify']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/--target must be production or staging/);
  });

  it('rejects an invalid mode', () => {
    const result = runScript(['--target', 'production', '--mode', 'sandbox', '--verify']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/--mode must be live or test/);
  });

  // Defect caught: a live Stripe key read for, or an endpoint registered on,
  // staging, so real cards could be charged through a test environment.
  // Staging's test mode stays open, because arming reads it there.
  it('refuses live mode on staging before reading any key, and lets staging test mode through', () => {
    const live = runScript(['--target', 'staging', '--mode', 'live', '--verify']);
    expect(live.exitCode).toBe(2);
    expect(live.stderr).toMatch(/--mode live is for production only/);
    expect(live.curlCalls).toHaveLength(0);
    const test = runScript(['--target', 'staging', '--mode', 'test', '--verify', '--dry-run']);
    expect(test.exitCode, test.stderr).toBe(0);
  });

  it('refuses --repair without --verify, so it can never mean "create and also repair"', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--repair']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toMatch(/--repair only applies alongside --verify/);
    expect(result.curlCalls).toHaveLength(0);
  });
});

describe('create-stripe-endpoint.sh — the seam and the terminal guard', () => {
  it('says on stderr that a seam is in use, so a stubbed run is never mistaken for proof', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify']);
    expect(result.stderr).toMatch(/SYNTHETIC: a test seam is in use/);
  });

  it.skipIf(!SETSID)('refuses without a terminal when no synthetic key is supplied', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      withKey: false,
      noTerminal: true,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/no terminal/);
    expect(result.curlCalls).toHaveLength(0);
  });

  it('dry-runs without reading a key or calling out', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify', '--dry-run']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/nothing read/);
    for (const event of REQUIRED_EVENTS) expect(result.stdout).toContain(event);
    expect(result.curlCalls).toHaveLength(0);
  });
});

describe('create-stripe-endpoint.sh --verify — agreement', () => {
  it('passes when the registered set equals the dispatcher\'s', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/exact match/);
    expect(result.stdout).toMatch(/matches the dispatcher/);
  });

  it('is read-only: it issues no POST and no write of any kind', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify']);
    expect(result.exitCode).toBe(0);
    expect(result.curlCalls).toHaveLength(1);
    expect(result.curlCalls[0]).not.toMatch(/-d /);
  });
});

describe('create-stripe-endpoint.sh --verify — disagreement', () => {
  it('names every missing event rather than reporting a count', () => {
    const kept = REQUIRED_EVENTS.filter((e) => !ADDED_AFTER_LIVE_ENDPOINT.includes(e));
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ events: kept })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/MISSING/);
    for (const event of ADDED_AFTER_LIVE_ENDPOINT) expect(result.stderr).toContain(event);
  });

  it('names events registered at the provider that the code does not dispatch', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ events: [...REQUIRED_EVENTS, 'payment_intent.canceled'] })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/UNEXPECTED/);
    expect(result.stderr).toContain('payment_intent.canceled');
  });

  it('treats a wildcard subscription as a disagreement, not a pass', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ events: ['*'] })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/all events/);
  });

  it('accepts the canonical host as well as the distribution name', () => {
    // The endpoint is registered against the distribution's own name and stays
    // there, but an endpoint somebody has moved to the canonical host is this
    // environment's webhook too. Pinning only the first would fail the go-live
    // gate that names this command over a working endpoint.
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ url: 'https://www.footbag.org/payments/webhook' })],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/exact match/);
  });

  it('fails on an endpoint pointing somewhere other than this environment', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ url: 'https://stale.example.net/payments/webhook' })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/MISMATCH url/);
    expect(result.stderr).toContain(EXPECTED_URL);
  });

  it('fails on an API version off the adapter\'s pin', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ apiVersion: '2025-01-01.basil' })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/MISMATCH api_version/);
    expect(result.stderr).toContain(PINNED_VERSION);
  });

  it('fails when nothing is receiving events at all', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/no enabled webhook endpoint/);
  });

  it('fails when a second enabled endpoint is taking a copy of the traffic', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ id: 'we_one' }), endpoint({ id: 'we_two' })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/exactly one is expected/);
    expect(result.stderr).toContain('we_two');
  });

  it('ignores a disabled endpoint when choosing which one to check', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], {
      list: [endpoint({ id: 'we_old', status: 'disabled', events: [] }), endpoint()],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/exact match/);
  });
});

describe('create-stripe-endpoint.sh — creating beside what the account already holds', () => {
  const CREATE = ['--target', 'production', '--mode', 'live'];
  const ELSEWHERE = 'https://elsewhere.example.test/payments/webhook';
  const AT_CANONICAL = `${CANONICAL_ORIGIN}/payments/webhook`;
  const REPAIR_COMMAND = 'bash scripts/create-stripe-endpoint.sh --target production --mode live --verify --repair';
  const writes = (r: RunResult) => r.curlCalls.filter((c) => c.includes('-d '));

  // Defect caught: a second endpoint made beside this environment's own, with a
  // signing secret the host does not hold, and reported as done; or a refusal
  // that sends the operator to a repair which then refuses the same account.
  it.each([
    ['one disabled at its address', [endpoint({ id: 'we_off', status: 'disabled' })]],
    ['one disabled at the canonical address', [endpoint({ id: 'we_off', status: 'disabled', url: AT_CANONICAL })]],
    ['one enabled at its address', [endpoint({ id: 'we_on' })]],
    ['one enabled and one disabled at its address', [endpoint({ id: 'we_on' }), endpoint({ id: 'we_off', status: 'disabled' })]],
  ])('refuses and names a repair that works, with %s', (_label, list) => {
    const result = runScript(CREATE, { typed: 'APPLY', list, env: { FAKE_CREATE_ANSWERS: '1' } });
    expect(writes(result), result.stderr).toHaveLength(0);
    expect(result.exitCode).toBe(1);
    expect(closingReport(result.stderr)).toMatch(/REFUSING to create/);
    expect(closingReport(result.stderr)).toContain(`Run ${REPAIR_COMMAND}`);
    for (const { id } of list) expect(result.stderr).toContain(id);

    const repair = runScript([...CREATE, '--verify', '--repair'], { typed: 'APPLY', list });
    expect(repair.exitCode, repair.stderr).toBe(0);
  });

  // Defect caught: the operator sent straight to a repair that cannot act on
  // this account, with nothing said about what to clear first.
  it.each([
    ['two disabled at its address', [endpoint({ id: 'we_a', status: 'disabled' }), endpoint({ id: 'we_b', status: 'disabled' })], /delete the extras at this address/],
    ['one disabled at its address and one enabled elsewhere', [endpoint({ id: 'we_off', status: 'disabled' }), endpoint({ id: 'we_other', url: ELSEWHERE })], /disable any enabled one elsewhere/],
    ['one at its address on another API version', [endpoint({ id: 'we_old', status: 'disabled', apiVersion: '2025-01-01.basil' })], /api_version is 2025-01-01\.basil.*delete it/],
  ])('refuses and says what to clear first, with %s', (_label, list, clearFirst) => {
    const result = runScript(CREATE, { typed: 'APPLY', list, env: { FAKE_CREATE_ANSWERS: '1' } });
    expect(writes(result), result.stderr).toHaveLength(0);
    expect(result.exitCode).toBe(1);
    expect(closingReport(result.stderr)).toMatch(clearFirst);
    for (const { id } of list) expect(result.stderr).toContain(id);

    const repair = runScript([...CREATE, '--verify', '--repair'], { typed: 'APPLY', list });
    expect(repair.exitCode).toBe(1);
  });

  // Defect caught: an endpoint enabled for something else taking a copy of
  // every event beside the new one.
  it('refuses while an endpoint elsewhere is enabled', () => {
    const result = runScript(CREATE, {
      typed: 'APPLY', list: [endpoint({ id: 'we_other', url: ELSEWHERE })], env: { FAKE_CREATE_ANSWERS: '1' },
    });
    expect(result.exitCode).toBe(1);
    expect(writes(result)).toHaveLength(0);
    expect(result.stderr).toContain('we_other');
  });

  // Defect caught: a retired endpoint for another address blocking this
  // environment from ever getting one of its own.
  it('creates one at its own address when the only other endpoint is disabled elsewhere', () => {
    const result = runScript(CREATE, {
      typed: 'APPLY', list: [endpoint({ status: 'disabled', url: ELSEWHERE })], env: { FAKE_CREATE_ANSWERS: '1' },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(writes(result)).toEqual([expect.stringContaining(`-d url=${EXPECTED_URL} `)]);
  });

  // Defect caught: an unread canonical address taken as "nothing is there", so
  // a disabled endpoint moved to it gains a duplicate and an enabled one is
  // reported as another's to disable.
  it('refuses when a listed endpoint might be at a canonical address it could not read, and creates in an empty account', () => {
    const env = { FAKE_CREATE_ANSWERS: '1', FAKE_TF_FAIL: 'platform_url' };
    for (const status of ['disabled', 'enabled']) {
      const unsure = runScript(CREATE, { typed: 'APPLY', list: [endpoint({ status, url: AT_CANONICAL })], env });
      expect(writes(unsure), unsure.stderr).toHaveLength(0);
      expect(unsure.exitCode).toBe(1);
      expect(closingReport(unsure.stderr), status).toMatch(/REFUSING to create.*platform_url/);
    }

    const empty = runScript(CREATE, { typed: 'APPLY', list: [], env });
    expect(empty.exitCode, empty.stderr).toBe(0);
    expect(writes(empty)).toHaveLength(1);
  });
});

describe('create-stripe-endpoint.sh — the command it hands on', () => {
  // Defect caught: the next command printed on production carrying a redirect
  // from a production credential file, or a bare `< ` with no file
  // named, so the operator pastes a command that cannot run.
  it('names the activation for production with no credential redirect', () => {
    const result = runScript(['--target', 'production', '--mode', 'live'], {
      typed: 'APPLY', list: [], env: { FAKE_CREATE_ANSWERS: '1' },
    });
    expect(result.stdout, result.stderr).toMatch(/Next: bash scripts\/activate-payments\.sh --target production --profile <profile>/);
    expect(result.stdout).not.toMatch(/Next: </);
  });
});

describe('create-stripe-endpoint.sh --verify --expect-disabled', () => {
  // The suite's key is a live one; the check reads the same way in either mode.
  const ARGS = ['--target', 'production', '--mode', 'live', '--verify', '--expect-disabled'];

  // Defect caught: payments disarmed while the endpoint still receives events
  // a dark host rejects, until Stripe disables it itself days later.
  it('passes when this environment\'s endpoint is disabled, writing nothing', () => {
    const result = runScript(ARGS, { list: [endpoint({ id: 'we_here', status: 'disabled' })] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/live endpoint we_here: disabled \(stripe\)/);
    expect(result.curlCalls.filter((c) => c.includes('-d '))).toHaveLength(0);
  });

  it.each([
    ['it is still enabled', [endpoint({ status: 'enabled' })], /still lists this environment's live endpoint as enabled/],
    ['one at its address is disabled and another enabled', [endpoint({ id: 'we_a', status: 'disabled' }), endpoint({ id: 'we_b', status: 'enabled' })], /still lists this environment's live endpoint as enabled/],
    ['no endpoint is at its address at all', [endpoint({ status: 'disabled', url: 'https://elsewhere.example.test/stripe/webhook' })], /lists 0 live endpoints at this environment's address/],
  ])('fails when %s', (_label, list, why) => {
    // Defect caught: an endpoint elsewhere, or a second one here, read as this
    // environment's endpoint being switched off.
    const result = runScript(ARGS, { list });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(why);
  });

  it('refuses the flag without --verify, or with --repair', () => {
    // Defect caught: a check meant to read becoming one that re-enables.
    expect(runScript(['--target', 'production', '--mode', 'live', '--expect-disabled']).exitCode).toBe(2);
    expect(runScript([...ARGS, '--repair']).exitCode).toBe(2);
  });
});

describe('create-stripe-endpoint.sh --verify --expect-disabled --disable', () => {
  // The test endpoint is the only one this disables, so these runs carry a test key.
  const ARGS = ['--target', 'production', '--mode', 'test', '--verify', '--expect-disabled', '--disable'];
  const TEST_KEY = { FOOTBAG_STRIPE_ENDPOINT_KEY_VALUE: 'sk_test_synthetic' };
  const writes = (r: RunResult) => r.curlCalls.filter((c) => c.includes('-d '));

  // Defect caught: the operator still sent to the Dashboard to switch the test
  // endpoint off, or a write trusted without reading the account again.
  it('disables the one enabled test endpoint here, then proves it from a fresh listing', () => {
    const result = runScript(ARGS, { typed: 'APPLY',
      withKey: false, env: TEST_KEY,
      list: [endpoint({ id: 'we_here', status: 'enabled' })],
      listAfterDisable: [endpoint({ id: 'we_here', status: 'disabled' })],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(writes(result)).toEqual([expect.stringMatching(/webhook_endpoints\/we_here .*-d disabled=true/)]);
    // The list, the write, and the list again: the proof reads after the write.
    expect(result.curlCalls).toHaveLength(3);
    expect(result.curlCalls[2]).toMatch(/webhook_endpoints -o/);
    expect(result.stdout).toMatch(/test endpoint we_here: disabled \(stripe\)/);
  });

  // Defect caught: a re-run of a finished close writing again, or failing on
  // the state it was asked to reach.
  it('changes nothing and passes when the endpoint is already disabled', () => {
    const result = runScript(ARGS, { typed: 'APPLY',
      withKey: false, env: TEST_KEY, list: [endpoint({ id: 'we_here', status: 'disabled' })],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(writes(result)).toHaveLength(0);
    expect(result.stdout).toMatch(/Nothing to disable/);
  });

  // Defect caught: a disable that Stripe did not hold reported as done.
  it('fails when the account still lists the endpoint enabled after the write', () => {
    const result = runScript(ARGS, { typed: 'APPLY',
      withKey: false, env: TEST_KEY,
      list: [endpoint({ id: 'we_here', status: 'enabled' })],
      listAfterDisable: [endpoint({ id: 'we_here', status: 'enabled' })],
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/still lists this environment's test endpoint as enabled/);
  });

  // Defect caught: one of two endpoints at the address picked by guess.
  it('writes nothing when more than one endpoint is at this address', () => {
    const result = runScript(ARGS, { typed: 'APPLY',
      withKey: false, env: TEST_KEY,
      list: [endpoint({ id: 'we_a', status: 'enabled' }), endpoint({ id: 'we_b', status: 'disabled' })],
    });
    expect(result.exitCode).toBe(1);
    expect(writes(result)).toHaveLength(0);
  });

  // Defect caught: the endpoint disabled with nobody having typed APPLY.
  it('writes nothing without a confirmation', () => {
    const result = runScript(ARGS, {
      withKey: false, env: TEST_KEY, list: [endpoint({ id: 'we_here', status: 'enabled' })],
    });
    expect(result.exitCode).toBe(1);
    expect(writes(result)).toHaveLength(0);
  });

  // Defect caught: the live endpoint, which carries real money, switched off
  // from here, or a disable with no proof behind it.
  it('refuses --disable in live mode, or without --verify --expect-disabled', () => {
    expect(runScript(['--target', 'production', '--mode', 'live', '--verify', '--expect-disabled', '--disable'], { typed: 'APPLY' }).exitCode).toBe(2);
    expect(runScript(['--target', 'production', '--mode', 'test', '--verify', '--disable'], { typed: 'APPLY', withKey: false, env: TEST_KEY }).exitCode).toBe(2);
  });
});

describe('create-stripe-endpoint.sh --repair', () => {
  const drifted = () => [
    endpoint({ events: REQUIRED_EVENTS.filter((e) => !ADDED_AFTER_LIVE_ENDPOINT.includes(e)) }),
  ];

  it('changes nothing without a confirmation', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify', '--repair'], {
      list: drifted(),
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/no terminal to confirm on|Not confirmed/);
    expect(result.curlCalls.filter((c) => c.includes('-d '))).toHaveLength(0);
  });

  it('corrects the event list and proves it by re-reading the endpoint', () => {
    const result = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: drifted(), single: endpoint() },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Repaired/);
    // One list read, one write, then an independent re-read: the write's own
    // response is never the evidence.
    expect(result.curlCalls).toHaveLength(3);
    expect(result.curlCalls[1]).toMatch(/-d /);
    expect(result.curlCalls[2]).not.toMatch(/-d /);
  });

  it('fails when the endpoint still disagrees after the write', () => {
    const result = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: drifted(), single: endpoint({ events: ['payment_intent.succeeded'] }) },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/still disagrees/);
  });

  it('refuses to repair around an API version it does not change', () => {
    const result = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: [endpoint({ apiVersion: '2025-01-01.basil', events: [] })] },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/REFUSING to repair/);
    expect(result.curlCalls.filter((c) => c.includes('-d '))).toHaveLength(0);
  });

  // The live endpoint's real shape: this environment's URL, disabled, still on
  // the thirteen events it was created with.
  const disabledLive = () => [
    endpoint({
      status: 'disabled',
      events: REQUIRED_EVENTS.filter((e) => !ADDED_AFTER_LIVE_ENDPOINT.includes(e)),
    }),
  ];

  // Defect caught: an endpoint Stripe switched off reported only as "nothing is
  // receiving events", with no way through the script to switch it back on.
  it('reports a disabled endpoint at this environment\'s URL and points at --repair, writing nothing', () => {
    const result = runScript(['--target', 'production', '--mode', 'live', '--verify'], { list: disabledLive() });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/DISABLED/);
    expect(result.stderr).toMatch(/--repair to re-enable it/);
    for (const event of ADDED_AFTER_LIVE_ENDPOINT) expect(result.stderr).toContain(event);
    expect(result.curlCalls.filter((c) => c.includes('-d '))).toHaveLength(0);
  });

  // Defect caught: a repair that sets the events but leaves the endpoint off, or
  // re-enables it without the events the dispatcher needs.
  it('re-enables a disabled endpoint and sets its events in one write, then proves both by re-reading', () => {
    const result = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: disabledLive(), single: endpoint() },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/Repaired/);
    expect(result.curlCalls).toHaveLength(3);
    expect(result.curlCalls[1]).toContain('disabled=false');
    for (const event of REQUIRED_EVENTS) expect(result.curlCalls[1]).toContain(`enabled_events[]=${event}`);
    expect(result.curlCalls[2]).not.toMatch(/-d /);
  });

  // Defect caught: a write Stripe accepted but did not act on, reported as a
  // repair while the endpoint still receives nothing.
  it('fails when the endpoint still reads as disabled after the write', () => {
    const result = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: disabledLive(), single: endpoint({ status: 'disabled' }) },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/not enabled/);
  });

  // Defect caught: a disabled endpoint somewhere else, or one of two disabled
  // here, switched on by guesswork.
  it('re-enables nothing that is not exactly one disabled endpoint at this environment\'s URL', () => {
    const elsewhere = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: [endpoint({ status: 'disabled', url: 'https://stale.example.net/payments/webhook' })] },
    );
    expect(elsewhere.exitCode).toBe(1);
    expect(elsewhere.stderr).toMatch(/no enabled webhook endpoint/);
    expect(elsewhere.stderr).toContain('stale.example.net');
    expect(elsewhere.curlCalls.filter((c) => c.includes('-d '))).toHaveLength(0);

    const two = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: [endpoint({ id: 'we_a', status: 'disabled' }), endpoint({ id: 'we_b', status: 'disabled' })] },
    );
    expect(two.exitCode).toBe(1);
    expect(two.curlCalls.filter((c) => c.includes('-d '))).toHaveLength(0);
  });

  // Defect caught: a repair of an enabled endpoint sending a field it has no
  // reason to touch.
  it('sends no disabled field when repairing an endpoint that is already enabled', () => {
    const result = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: drifted(), single: endpoint() },
    );
    expect(result.exitCode).toBe(0);
    expect(result.curlCalls[1]).not.toContain('disabled=');
  });

  it('refuses to repair around a URL it does not change', () => {
    const result = runScript(
      ['--target', 'production', '--mode', 'live', '--verify', '--repair'],
      { typed: 'APPLY', list: [endpoint({ url: 'https://stale.example.net/payments/webhook', events: [] })] },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/REFUSING to repair/);
    expect(result.curlCalls.filter((c) => c.includes('-d '))).toHaveLength(0);
  });
});

/**
 * The closing report. In a long sitting the operator reads the end of a run, so
 * a run that fails names its reason there, and one that passes says so with no
 * warning an operator would have to chase.
 */
describe('create-stripe-endpoint.sh — the closing report', () => {
  const verify = ['--target', 'production', '--mode', 'live', '--verify'];

  // Defect caught: a passing gate ends with a warning or a failed verdict, so
  // the operator chases a problem that is not there or the sitting stops.
  it('ends a passing --verify with DONE, no warning, and the endpoint it proved', () => {
    const result = runScript(verify);
    expect(result.exitCode, result.stderr).toBe(0);
    const report = closingReport(result.stderr);
    expect(report).toContain('No errors or warnings.');
    expect(report).toMatch(/## VERDICT: DONE +\(exit 0\)/);
    expect(report).toMatch(/Proven:\n {2}- endpoint we_synthetic/);
  });

  // Defect caught: the disagreements a confirmed repair fixed are still listed
  // as errors, so a successful repair exits 1 and the sitting reads it as failed.
  it('ends a proved --repair with DONE and no error', () => {
    const result = runScript([...verify, '--repair'], { typed: 'APPLY',
      list: [endpoint({ events: REQUIRED_EVENTS.filter((e) => !ADDED_AFTER_LIVE_ENDPOINT.includes(e)) })],
      single: endpoint(),
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = closingReport(result.stderr);
    expect(report).toContain('No errors or warnings.');
    expect(report).toMatch(/## VERDICT: DONE +\(exit 0\)/);
    expect(report).toMatch(/Proven:\n {2}- endpoint we_synthetic repaired/);
  });

  // Defect caught: a failed --verify ends on a bare exit 1, so the sitting's log
  // never says which events Stripe is not delivering.
  it('names every missing event in the report of a failed --verify', () => {
    const result = runScript(verify, {
      list: [endpoint({ events: REQUIRED_EVENTS.filter((e) => !ADDED_AFTER_LIVE_ENDPOINT.includes(e)) })],
    });
    expect(result.exitCode).toBe(1);
    const report = closingReport(result.stderr);
    expect(report).toMatch(/Errors \(1\):\n {2}- endpoint we_synthetic: MISSING/);
    for (const event of ADDED_AFTER_LIVE_ENDPOINT) expect(report).toContain(event);
    expect(report).toMatch(/## VERDICT: FAILED +\(exit 1\)/);
  });

  // Defect caught: a Stripe call that cannot connect ends the run on curl's bare
  // status, with curl's own reason never shown.
  it('names curl\'s own reason when a Stripe call cannot connect', () => {
    const result = runScript(verify, { env: { FAKE_CURL_FAIL: '1' } });
    expect(result.exitCode).toBe(1);
    const report = closingReport(result.stderr);
    expect(report).toContain(`listing the account's webhook endpoints: ${CURL_CONNECT_FAILURE}`);
    expect(report).toMatch(/## VERDICT: FAILED +\(exit 1\)/);
  });

  // Defect caught: a Stripe error that quotes the key it was given copies the
  // key into the closing report, which a sitting's log keeps.
  it('names Stripe\'s refusal and masks a key the message quotes', () => {
    const result = runScript(verify, {
      listBody: { error: { type: 'invalid_request_error', message: `Invalid API Key provided: ${SYNTHETIC_KEY}` } },
    });
    expect(result.exitCode).toBe(1);
    const report = closingReport(result.stderr);
    expect(report).toContain('Stripe refused listing the account\'s webhook endpoints: Invalid API Key provided: [redacted]');
    expect(`${result.stdout}${result.stderr}`).not.toContain(SYNTHETIC_KEY);
  });

  // Defect caught: an unreadable distribution domain is refused with no reason,
  // so the operator cannot tell a missing output from a dead credential.
  it('names terraform\'s own reason when the distribution domain cannot be read', () => {
    const result = runScript(verify, { env: { FAKE_TF_FAIL: 'cloudfront_domain' } });
    expect(result.exitCode).toBe(1);
    expect(closingReport(result.stderr)).toContain('Error: Output "cloudfront_domain" not found');
    expect(result.curlCalls).toHaveLength(0);
  });

  // Defect caught: an unread canonical origin silently narrows the addresses
  // accepted, so an endpoint moved to the canonical host later fails with no
  // word of why.
  it('warns, with terraform\'s reason, when the canonical origin cannot be read, and still checks the distribution name', () => {
    const result = runScript(verify, { env: { FAKE_TF_FAIL: 'platform_url' } });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = closingReport(result.stderr);
    expect(report).toMatch(/Warnings \(1\):\n {2}- could not read platform_url .*Output "platform_url" not found/);
    expect(report).toMatch(/## VERDICT: DONE WITH WARNINGS +\(exit 0\)/);
  });

  // Defect caught: an argument refusal ends without its reason in the report.
  it('names an argument refusal in the report and keeps exit 2', () => {
    const result = runScript(['--bogus']);
    expect(result.exitCode).toBe(2);
    expect(closingReport(result.stderr)).toContain('- unknown argument: --bogus');
  });

  // Defect caught: an unconfirmed --repair reports only that it stopped, not
  // that the endpoint is still wrong.
  it('lists the unrepaired disagreement when --repair is not confirmed', () => {
    const result = runScript([...verify, '--repair'], {
      list: [endpoint({ events: [...REQUIRED_EVENTS, 'payment_intent.canceled'] })],
    });
    expect(result.exitCode).toBe(1);
    const report = closingReport(result.stderr);
    expect(report).toContain('endpoint we_synthetic: UNEXPECTED events registered but not dispatched by the code: payment_intent.canceled');
    expect(report).toContain('Not confirmed; nothing was changed.');
  });
});
