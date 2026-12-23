// Minimal env defaults so static imports of src/config/env.ts do not throw
// in unit-test contexts that do not otherwise configure the environment.
// Integration tests set FOOTBAG_DB_PATH etc. explicitly before importing
// src/app; those still override the defaults below.
//
// The JWT keypair path is set per-vitest-worker (unique per process.pid) so
// that both `config.jwtLocalKeypairPath` (read eagerly when env.ts loads)
// and the test factory's `signJwtLocalSync(process.env.JWT_LOCAL_KEYPAIR_PATH, ...)`
// (read at call time) resolve to the same file. Without this, per-test-file
// overrides of JWT_LOCAL_KEYPAIR_PATH run after env.ts has already frozen
// the default, producing signer/verifier keypair mismatches.
import * as os from 'node:os';
import * as path from 'node:path';
import { threadId } from 'node:worker_threads';
import { vi, beforeEach, afterEach } from 'vitest';
import type { MockInstance } from 'vitest';

import { NO_AWS_CREDENTIALS } from './fixtures/awsIsolation';
import {
  MACHINE_ENV_TO_CLEAR,
  machineIsolationRoot,
  noMachineState,
} from './fixtures/machineIsolation';
import { reportKilledSpawns } from './fixtures/spawnGuard';

// A child killed at the shared spawn bound fails its test by name, in every
// suite, instead of being read as whatever answer it had printed so far.
reportKilledSpawns();

// Refuse to run under a vitest configuration that is not this repository's.
//
// vitest.config.ts stamps FOOTBAG_VITEST_CONFIG_LOADED into every worker. Its
// absence means some other config was resolved, or none: a run started outside
// the repository root, an editor integration carrying its own config, or a
// vitest resolved from elsewhere. Such a run takes vitest's built-in defaults
// for testTimeout, hookTimeout, the worker cap, the pool, the temp-artifact
// sweep in globalSetup and the worktree exclusions, and nothing says so.
//
// The first symptom is a timeout at a ceiling that appears nowhere in the tree,
// which is not a debuggable failure: it sends the reader looking for a number
// that does not exist. It cost a second operator two rounds of correspondence
// over a 15000ms timeout, which is vitest's browser-mode default and is
// unreachable from any commit in this repository.
if (process.env.FOOTBAG_VITEST_CONFIG_LOADED !== '1') {
  throw new Error(
    "tests/setup-env.ts ran without this repository's vitest config, so every timeout, " +
      'the worker cap, the temp-artifact sweep and the worktree exclusions are vitest defaults ' +
      'rather than this tree\'s. Run vitest from the repository root (npx vitest run tests/...), ' +
      'or pass --config vitest.config.ts. A timeout reported by such a run names a ceiling that ' +
      'is not configured anywhere here.',
  );
}

// Worker threads share a process.pid, so use threadId to keep each vitest
// worker's keypair file distinct. Falls back to pid when threadId is 0
// (single-process runs).
const workerTag = `${process.pid}-${threadId}`;

// The app judges a scheduled job that has never run by how long the site has
// been up, which it reads from the process. Every worker shares the process of
// the whole run, so late in a long run each freshly built app would look hours
// old and warn that its background worker has stopped. Count from this file's
// start instead, as a site that has just started does. The clock is captured
// here so that a file's fake timers cannot replace it.
const monotonicNs = process.hrtime.bigint.bind(process.hrtime);
const fileStartedNs = monotonicNs();
process.uptime = () => Number(monotonicNs() - fileStartedNs) / 1e9;

process.env.PORT                    ??= '3000';
process.env.NODE_ENV                ??= 'test';
process.env.LOG_LEVEL               ??= 'error';
// Break AWS credential resolution for this worker and everything it spawns,
// unless this is the opt-in staging smoke run, which exists to reach real AWS
// and sets its own profile. A spawned child inherits this environment, so every
// operator script a test runs is unauthenticated by default.
//
// Default-deny rather than per-file, because per-file is what failed: a case
// proving a file-mode check passes had to get past every local refusal to be
// meaningful, so it reached the AWS call, and on a maintainer's workstation the
// ambient profile is a real operator identity. It overwrote a live Safe Browsing
// key in staging's Parameter Store with its own fixture value, and the suite
// reported a clean pass. Any single file remembering to isolate itself is a rule
// the next file can forget; this cannot be forgotten, only deliberately opted
// out of by the one suite that means it.
// The same default-deny applied to the rest of the machine: the home directory
// operator keys live under, the deployment-environment variable, and the two
// media directories whose defaults point at gitignored trees inside the checkout,
// one of which holds real member media on a maintainer's workstation. A test that
// inherits any of these is answered by the filesystem rather than by the code,
// and passes or fails according to whose machine it runs on. The staging smoke
// tier opts out of both blocks together: it exists to reach real AWS, and the
// script it runs resolves an operator credential beneath the real home.
if (process.env.RUN_STAGING_SMOKE !== '1') {
  Object.assign(process.env, NO_AWS_CREDENTIALS);
  for (const key of MACHINE_ENV_TO_CLEAR) delete process.env[key];
  Object.assign(process.env, noMachineState(machineIsolationRoot(workerTag)));
}

process.env.FOOTBAG_DB_PATH         ??= ':memory:';
process.env.PUBLIC_BASE_URL         ??= 'http://localhost';
process.env.SESSION_SECRET          ??= 'test-default-secret';
process.env.JWT_SIGNER              ??= 'local';
process.env.JWT_LOCAL_KEYPAIR_PATH  ??= path.join(
  os.tmpdir(),
  // Swept prefix: this is a real keypair path, and a worker killed before its
  // teardown leaves the file behind. The session sweep is what reclaims it.
  `footbag-test-jwt-${workerTag}.pem`,
);
process.env.SES_ADAPTER             ??= 'stub';
// Arming switches are mandatory-explicit under prod-mode boots; 'armed' is
// inert below FOOTBAG_ENV=production and matches the live adapters in the
// production-shaped boot files. Cases proving the unset behavior delete them.
process.env.PAYMENTS_ARMED          ??= 'armed';
process.env.EMAIL_SEND_ARMED        ??= 'armed';
// The two link-protection switches take the opposite default for the same
// reason: they are NOT inert below production, and the production-shaped boot
// files run the stub screening and reachability adapters, so 'dark' is the
// value that agrees with them. Cases proving the armed pairing set both sides.
process.env.URL_SCREENING_ARMED     ??= 'dark';
process.env.REACHABILITY_ARMED      ??= 'dark';
process.env.AWS_REGION              ??= 'us-east-1';
// Tests use the stub SecretsAdapter by default. Tests that exercise the live
// path inject a fake SSM client via createLiveSecretsAdapter({ ssmClient: fake }).
process.env.SECRETS_ADAPTER         ??= 'stub';
// Required by `getImageProcessingAdapter` and `getVideoTranscodingAdapter`
// (they refuse to construct without a value, mirroring `transcodeDispatchClient`).
// Tests that inject fakes via the *ForTests setters never reach this value;
// it exists so any test that does construct the real adapter doesn't trip the
// guard. Default is fine because the value never leaves test space.
process.env.INTERNAL_EVENT_SECRET   ??= 'test-internal-event-secret';

// The transcode admission gate compares real host memory against a floor, so
// left on it would make unrelated video-route tests pass or fail with the
// machine's memory weather. Disabled process-wide; the gate's own tests
// enable it deterministically through the createImageWorkerApp seams.
process.env.VIDEO_MIN_HOST_AVAILABLE_MB ??= '0';

// Seeded preview-user password used by integration tests that insert the
// Footbag Hacky test account and then authenticate as it. Tests read
// `process.env.STUB_PASSWORD` with no string fallback so no credential
// literal is ever committed. Local dev's gitignored `.env` file overrides
// this default; CI uses the default below.
process.env.STUB_PASSWORD           ??= 'test-stub-password-do-not-use-in-prod';

// Cheap argon2 cost for the suite. Memory-hard hashing at the production
// default across ~20 parallel forks oversubscribes RAM/threads and times out
// unrelated boot hooks. env.ts only honours this under the Vitest runner, so it
// cannot weaken hashing in a real process. A file that needs production cost
// (security.login-timing) overrides this to '0' before importing the app.
process.env.FOOTBAG_CHEAP_PASSWORD_HASH ??= '1';

// Rate-limit state is in-process; tests accumulating within a worker would
// otherwise trip the login/password-change limits. Clear buckets before each
// test so isolation matches per-test expectations.
beforeEach(async () => {
  const mod = await import('../src/services/rateLimitService');
  mod.resetRateLimitForTests();
});

// ── logger.error() guard ────────────────────────────────────────────────────
//
// logger.error() is the project's "something went wrong that an operator
// must see" signal. Two rules follow:
//   1. In tests, any unexpected logger.error() call fails the test. Tests
//      that deliberately exercise an error path call expectLoggedError(...)
//      before the action that triggers it.
//   2. In staging/prod, the same call lands in CloudWatch and an alarm
//      surfaces it to the operator (separate terraform wiring).
//
// Logger import is dynamic and deferred to beforeEach (not beforeAll) so
// that any test-file beforeAll that mutates process.env (e.g.
// PUBLIC_BASE_URL in tests/unit/requireOriginPin.test.ts) has already run
// before src/config/env.loadConfig() reads from process.env. Setup-file
// beforeAll hooks fire before test-file beforeAll hooks, so installing
// the spy in beforeAll would lock in stale env values for tests that
// override them. beforeEach runs after all beforeAll hooks; the
// idempotent guard ensures the spy is installed exactly once per worker.
let errorSpy: MockInstance<typeof import('../src/config/logger').logger.error> | undefined;
const expectedErrorPatterns: Array<string | RegExp> = [];

export function expectLoggedError(pattern: string | RegExp): void {
  expectedErrorPatterns.push(pattern);
}

beforeEach(async () => {
  if (errorSpy) return;
  const { logger } = await import('../src/config/logger');
  errorSpy = vi.spyOn(logger, 'error');
});

afterEach((ctx) => {
  if (!errorSpy) return;
  const unexpected = errorSpy.mock.calls.filter((args) => {
    const msg = String(args[0]);
    return !expectedErrorPatterns.some((p) =>
      typeof p === 'string' ? msg.includes(p) : p.test(msg),
    );
  });
  errorSpy.mockClear();
  expectedErrorPatterns.length = 0;
  if (unexpected.length === 0) return;
  const summary = unexpected
    .map((args) => `  - ${String(args[0])}`)
    .join('\n');
  throw new Error(
    `${ctx.task.name}: ${unexpected.length} unexpected logger.error() call(s):\n` +
    `${summary}\n\nCall expectLoggedError(pattern) in the test if deliberate.`,
  );
});
