---
paths:
  - "tests/**"
  - "run_all_tests.sh"
  - "legacy_data/tests/**"
  - "vitest*.config.ts"
  - "src/testkit/**"
  - "scripts/ci/run_clean_room.sh"
  - "scripts/test-*.sh"
  - "scripts/e2e/**"
  - "scripts/lib/aws-isolation.sh"
  - "scripts/ci/check_ci_parity.sh"
---

# Testing rules

Every behaviour change lands with tests covering its intent and its known failure modes; only the test's shape is negotiable.

Strategy and rationale (how to derive, layer and verify tests, and why each rule below exists) live in `docs/TESTING.md`. This file is the operational rule set; the `write-tests` skill is the procedure.

## Mandate

1. **Every bug fix includes a regression test** that fails against the pre-fix code and passes after the fix. The fix states why the existing suite missed it and names the defect class, and the test catches the class, not only the instance: a bug in a class with a sweep lands as a row of that sweep.
2. **Every new feature covers its edge cases**, not only the happy path; the lists below are the floor. Where a generative sweep already proves a floor item for the route, the floor item is the sweep row, not a new per-route case.
3. **Every service contract change includes shape assertions**: a new method, return shape, error class or validation each gets an assertion on what it adds, inside a case that exercises it. A field the types already guarantee needs none.
4. **Tests land in the same diff as the code they cover.** Never "add tests later".
5. **An unexpected `logger.error()` fails the test.** A global spy in `tests/setup-env.ts` fails any test producing a `logger.error()` not opted in via `expectLoggedError(pattern)`.
6. **Every test is demonstrated to fail** (the demonstrated-failure requirement). Break the code it covers (invert the condition, delete the guard, return the other branch), confirm it goes red for that reason, and restore. Do this for every new test before it lands; a bug-fix test, or a story test that finds the site breaking a criterion, is first run red against the unfixed code, before the fix goes in, and that red is its demonstration. On the high-risk areas (auth and session, payments, member privacy, identity claim, erasure, and any destructive, irreversible or outward-facing action) an agent that did not write the tests does the breaking in the writer's place: one break for each distinct outcome the tests claim, and where two guards protect an outcome, both removed together. Every surviving break gets a stronger test. The `write-tests` skill carries the procedure and the report; `docs/TESTING.md` the rationale.
7. **Every assertion names the defect it catches** (the name-the-defect mandate). State in one sentence what a visitor, member, admin or operator would experience if the code broke the way the assertion detects. If the only sentence is "somebody changed this copy on purpose", it is a change-detector and is not written. No test asserts human-edited site wording (page copy, headings, curated and authored text): a case finds its target by seeded data, an element id or attribute, a link target, or an exported constant. Technical text the code composes from data (a count, "Page 2 of 13", a status label) may be asserted. The change-detector entry in `docs/TESTING.md` carries the detail.
8. **Every success criterion of the motivating story ends in one of four statuses:** checked (a permanent check), covered (an existing test a planted one-line break turns red), probed and holding (seen on a walk, its test still to be written), or gap. For a deployed story the proof is a journey from the user's side: a seeded persona through the real pages, the real job run through the job registry where the criterion involves a background job, and the mail the stub captured, asserting both what the user sees and the side effects (database, audit and outbox rows). A walk of the real pages is followed by two checks of their own, of the server log and of the audit log, which the `story-check` skill owns. Assertions prefer figures, counts, order, roles and the presence or absence of a form to wording. The check is keyed on the story id plus the criterion's own text, never a criterion identifier.
9. **The oracle is independent of the code under test.** Write each expected value by hand from the seeded rows and the story's success-criterion text; never compute it by calling the service, helper or query the test exercises. Two lists may be checked against each other only when both are independently maintained declarations.

Do not ask whether to add tests. Add each one that catches a named defect no existing test or sweep catches, shown by planting the one-line break and running what `scripts/test-targets.sh` prints: it is already covered only when a test that goes red checks the same outcome, judged by that test's own name and assertion. Cover for a whole story journey is judged as the `write-tests` skill says, without a break. Where a sweep owns the class, add its row instead. Never edit or delete an existing test case, except to append a row to an existing sweep; pruning is its own approved pass.

## Scope of a verification run

What runs per change is the test-targets line in root `CLAUDE.md`; the full gate is the maintainer's, and every full-suite command is an ask rule in `.claude/settings.json`. The mapping from a changed path to its tests and the extra check its kind needs is `scripts/test-targets.sh`. Neither is restated here. What each mode of `./run_all_tests.sh` proves is owned by the local-runner-tiers section of `docs/TESTING.md`, and `./run_all_tests.sh --help` owns the flags. Green vitest is not a green gate: a secret-scan finding is invisible to every vitest tier.

**Run vitest from the repository root, or pass `--config vitest.config.ts`.** Otherwise vitest's built-in defaults apply silently, and `tests/setup-env.ts` refuses the run.

A CI job or step must be reachable from `npm run test:quick` or the bare runner, or carry a written reason it is not; `scripts/ci/check_ci_parity.sh` enforces this in both directions.

## What "edge cases" means

For every public-facing route, each item that applies to it (a sweep row counts, per mandate 2), beside the usual happy path, auth and authorization gates, not-found and invalid-input cases:

- Happy path renders the data and state the story promises, not static copy.
- Draft/unpublished content — must not appear in public responses.
- Route ordering — more-specific routes match before catch-alls.
- Anti-enumeration — endpoints that could leak existence (login, password reset, email verify, claim lookup) must return identical UX for "exists" vs "does not exist" cases.
- Rate-limit behavior — exceeds-limit returns 429 with `Retry-After`.
- CSRF — state-changing verbs (POST/PATCH/PUT/DELETE) reject requests without a matching CSRF token.

For every service method, beside its output shape and business rules:

- Transaction atomicity — multi-row writes either all land or none.
- Failure between steps — where a step commits before a later send, provider call or write, a failure there leaves nothing lost, doubled or reported done.
- Member state — a path that mails, lists or counts members covers deceased, purged, unverified and bounced members beside a live one.
- Idempotency — repeating an operation with the same key returns the same id/outcome; a state-changing form on a path the submitted-twice rule covers, submitted twice, reports the first outcome and leaves domain, audit, outbox and rate-limit row counts unchanged.
- Error classes — every `throw` path has a test that asserts the thrown class and the message shape.
- Boundary values — the ones the method's own logic decides on, from zero rows, one row, N rows, N+1 rows, empty strings, unicode, NULLs and extreme dates; a boundary no branch reads is not a case.
- Edge cases from the relevant `docs/USER_STORIES.md` story (success criteria) and the owning service's file-header JSDoc (ownership boundary and required service-layer patterns; current method shapes are authoritative in TypeScript and tests). Read the story before writing the test.

For every pure function / shaping helper: locale, normalization and case-folding edges, and round-trip stability where the contract promises idempotency.

For every schema change or factory change:

- The factory inserts a row that satisfies all NOT NULL / CHECK / FK constraints.
- The factory's auto-creation of dependent rows (e.g. `legacy_members` stub on passing `legacy_member_id`) is exercised by a test that proves the dependent row appears.
- The factory applies the same value normalization as the production write path (lowercasing, trimming, stored-form invariants). After changing such an invariant, the change reaches every file that uses the factory, so `scripts/test-targets.sh` reports it as needing the full gate: factories are shared, so regressions surface in other files' tests.

## Scheduled jobs

A clock-driven job (an entry in the job registry) is tested in three layers, each case naming the defect it catches:

- **The work.** The job's work called directly with an injected `now`: counts, rows written, mail enqueued, each skip reason.
- **The due decision.** Whether the scheduler runs the job, tested separately with an injected clock, never inside the job-body tests.
- **The outcome.** Start from a state a running stack is actually in (for a daily job, the worker has already run today), run the job on demand through its registry entry and the same run recorder the scheduler uses, then assert what the member or admin sees and every side effect (job-run row, outbox, audit and domain rows).

On development and staging the testkit runs any registry job on demand at the real current time. Production cannot reach it. A shared environment's clock is never moved.

## Real data shapes and the real path

The strategy behind these four rules is in `docs/TESTING.md`. Each closes a class of defect that passed the whole suite.

- **One test per real data shape.** A story that reads migrated data is tested once per distinct shape the built database holds (counted, with a sample record id), never on one representative record.
- **Factory parity.** A factory's column pattern (set, null, blank) matches what the pipeline builds, or the difference is named beside the factory. Never set a column by hand in a factory that the pipeline leaves empty, without that name.
- **The real path.** A test helper or `src/testkit/` journey calls the entry a controller calls, never a function that entry wraps; for a scheduled job the entry is its job-registry entry. Drive a journey over HTTP through the real forms where the story is a journey.
- **The real starting state.** A test, seed or testkit journey starts from a state the running stack is actually in, never one that only the scheduler's future behaviour would produce. A test of a form submits from the state a real person starts in (a fresh account with nothing on file, for a form a new member meets), using only what the page renders: the options a select offers, the box a text input is. A body posted with values the page never offers proves the server's validation, not the form. A test of a refused submission also checks that the re-rendered form offers a valid way forward, and that resubmitting it as rendered, with the one correction a person would make, succeeds.
- **Whole-population invariants.** A rule over migrated data is checked over the whole built database in `scripts/validate-realdata-ri.sh` or a built-database Python check, and skips rather than passes on an empty table.

## Adversarial testing

Before calling a test suite complete, try to break the feature. Common attacks:

- Oversized payloads (1 MB subject line, 100 KB email body).
- Unicode mischief (RTL override, zero-width joiners, homoglyph substitutions).
- SQL-injection attempts in every free-text input.
- XSS attempts in every field that lands in a Handlebars template.
- Timing attacks against anti-enumeration endpoints (login, password reset, claim lookup).
- Race conditions — two simultaneous inserts of one idempotency key; two simultaneous claims of one legacy account. A deterministic pre-commit of the winner's unique value proves the constraint-to-error mapping; only genuinely concurrent requests (`Promise.all` against the running app) prove interleaving safety where there is an async boundary; a synchronous single-transaction service cannot race in-process, so the simulation is the correct evidence there.
- Expired/wrong-type/replay-attack tokens; a second POST of a token whose use already did its job reports the first outcome and starts no session.
- Mass assignment / overposting — a state-changing form or JSON body carrying extra fields that target privileged columns (`is_admin`, `tier`, `id`, `slug`, `login_email`, `password_hash`, verification/email-status flags). The handler must persist only its whitelisted fields; the test posts the crafted extras and asserts every privileged column is untouched and no shadow row is conjured by an injected id or slug.

If an adversarial test reveals a hole, fix it *and* keep the test.

## Anti-patterns (forbidden)

Three scans in `scripts/ci/assert_conventions.sh` are advisory and print a warning rather than failing: vacuous assertion forms, tool-gated skips, and `cachedGet` writes inside a case. Every other check named below fails the build.

- **No test may be flaky.** A test whose verdict can change with machine load, scheduling, the clock, file order, parallelism, the network or randomness is a defect, even if it has never failed: wait on the event itself, never on a fixed delay, and never let a wall-clock measurement decide pass or fail. A time limit a test shortens in the code it drives (a script's timeout seam) is short only in a case whose expected verdict is that limit running out; a case expected to succeed gets a limit well above what it needs and still under the spawn guard, because the code's own clock is then the test's clock. A flaky test is fixed at its root or deleted; it is never retried, quarantined, or re-run until green. The conventions gate refuses a fixed-delay wait in tests.
- **No mocking the DB.** Integration tests run against a real SQLite file per `tests/CLAUDE.md`.
- **No hand-rolled row inserts.** All test data comes from the shared factories in `tests/fixtures/factories.ts` (which re-exports `src/testkit/personaRowBuilders.ts`); a table without a factory gets one. The conventions gate enforces it, with exactly two exemptions: an insert into a table the file itself creates, matched by name; and a statement whose subject is the database refusing a row, which a factory typed to the valid shape cannot build, marked `factory-cannot-express: <why>` on or just above that statement. Per statement, never per file.
- **A test judges the working tree, never git.** The suite runs before a commit, so it judges the files about to be committed: no test reads the index, the history or `git grep`. A scan over source reads the folders it names through `tests/fixtures/sourceTree.ts`, never the whole checkout minus an exclusion list. A test that builds a throwaway repository to drive a script that itself runs git is outside this rule.
- **A measured bound is measured in the same window as the thing it bounds.** Sample the reference alongside the subject and compare medians from one window; use `performance.now()`, which is monotonic and sub-millisecond; state the resolution the assertion actually has, measured by injecting a known asymmetry.
- **No mocking framework internals.** Don't mock Express, Handlebars, JWT, argon2, or SES adapter internals. Use the stub adapters and real middleware.
- **No timestamp / random / UUID leakage.** Comparing against `Date.now()`, `randomUUID()` or `crypto.randomBytes()` without freezing the source is flake: freeze time, seed randomness, or assert shape, not value. A fixture compared against SQLite's own clock (tier and Active-Player expiry, grace windows) anchors to now with the runtime-relative helpers in `tests/fixtures/clock.ts` (`isoDaysFromNow`), because fake timers cannot move SQLite's clock and an absolute date flips meaning once the wall clock passes it. The conventions gate rejects an unfrozen source inside an `expect(...)`; a bound derived from a budget the code under test declares says so on the line with `budget-is-the-contract:`.
- **No assertion on incidental ordering.** Never read `[0]` out of an unordered result. An `ORDER BY` on a non-unique column is the same defect: `created_at` ties inside one millisecond. Ending the order on the row's id makes it stable, not newest (ids are a prefix plus a random UUID); that tiebreaker is right for a paginated production read, never for identity in a test. Select on a key the test controls (an idempotency key, a per-case email) or snapshot ids before the action and take the new ones: `tests/fixtures/rowPinning.ts` holds both shapes and asserts how many rows matched. A test genuinely about ordering says so on the line with `ordering-is-the-contract:`, which is also how it satisfies the gate. The tell is a failure in the full suite that never happens alone.
- **No test budget that depends on what else is running** (the test-budget rule). A suite whose assertions are real network round-trips runs one file at a time (`--no-file-parallelism`, as `scripts/test-smoke.sh` does). A test that passes alone and fails in the suite is fixed by removing the contention, not by a bigger number. Keep a per-test timeout above the code's own internal budget, so a timeout means the code decided; the gate rejects a timeout equal to the configured default. Files run in a seeded shuffled order; reproduce an order-dependent failure with the `VITEST_SEED` the run printed.
- **No global state leakage between test files.** Each file owns its temp DB path; no fixture file assumes rows seeded by another file.
- **No content-module self-assertion.** Importing a content module or table and asserting that it contains its own entries, or has its own size, restates the source. Assert what the module drives instead: the render or derivation that consumes it, checked against the module's own entries read at test time, never against the output of a helper under test.
- **No table inflation.** An `.each` row earns its place by exercising a distinct branch or boundary. Rows that run one code path N times are one case: loop inside the assertion and name the failing item in its message.
- **No trivially-true or duplicate checks.** A `typeof` the types guarantee, bare truthiness on a typed field, or a standalone `it('returns 200')` whose status a sibling case or the route-wiring crawl already asserts defends nothing. Assert the status inside the case that checks the body.
- **No repeated requests to one page** (the repeated-requests anti-pattern). A read-only suite asserting many things about one page shares one response per path through `cachedGet` in `tests/fixtures/cachedGet.ts`; the fixture's header says when a suite keeps its own request.
- **No test double that parses unstructured tool output is written from memory.** Where the consumer asks for a contracted shape (an AWS `--query` scalar, a match on a name it already knows, strings it supplied itself), an acknowledged fake is fine. Where it parses output the tool never promised to keep stable (an error message, a banner, a human-readable listing), the fixture carries a sample captured from a real run and a note of where it came from, and a test shows that sample parses to the expected fields, so a parser matching nothing fails. `tests/fixtures/stripeGoldenPayloads.ts` is the worked example: keep the provider's full structure including ignored fields, record the capture date, and commit nothing of uncertain provenance.
- **No fixture smaller than the thing it stands for, where a size is what the code decides on.** Where the code compares against a length, size, count or duration, build the fixture at the real input's scale, state in a comment the real magnitude and where that figure came from, and pin the bound from both sides: a value longer than the real one is accepted, and the refusal lands exactly one byte past the limit. A literal copied from curated data is held to its source.
- **No silent skips.** `.skip`, `.todo`, `xit` are forbidden in committed code. If a test can't land, the feature can't either.
- **No "tested manually" as a substitute.** Manual verification is for UI/visual checks. Logic is tested by the suite.
- **No tests that run on the dev DB.** Tests always use `setTestEnv` + `createTestDb` from `tests/fixtures/testDb.ts`.
- **No test artifacts under the project root.** Temp DBs, WAL sidecars and scratch files go under `os.tmpdir()` with a `footbag-test-` prefix (`setTestEnv` builds the database path, `tests/fixtures/scratchDir.ts` everything else; a conventions check refuses a temp path spelled any other way).
- **No unbounded process spawn.** Every synchronous spawn (`spawnSync`, `execFileSync`, `execSync`) passes the shared bound from `tests/fixtures/spawnGuard.ts`, because a blocked event loop cannot fire `testTimeout` and the suite would hang instead of failing; `SIGKILL`, since a script waiting on input can ignore `SIGTERM`. The gate enforces it at file level. The bound catches a hang and nothing else: it sits far above any healthy run on an overloaded machine, and reaching it fails the test by name.
- **No invented secret-shaped literals.** A fake AWS key id (`AKIA…`/`ASIA…`) or any other
  credential-shaped value in a test is copied from one `.gitleaks.toml` already allowlists; a new
  one fails the pre-commit secret scan. If none fits, ask; never extend the allowlist.

## Coverage floor

Thresholds are set in `vitest.config.ts` and enforced by the CI `coverage` job on every push. Each sits about a point under measured coverage; only a human raises one, and none is lowered to admit new code.

Auth, session, member privacy, payments, identity claim and erasure have no per-path threshold; their floor is the demonstrated-failure requirement.

New source files land with tests that each catch a named defect. Where that leaves coverage under the floor, report the drop and the uncovered lines to the maintainer rather than adding a test that only executes them; an uncovered line with no defect sentence is a candidate for deletion.

## Adapter parity

An adapter change lands with the three-test contract in `.claude/rules/adapter-conventions.md`, which also holds the stub-strictness rule.

## Tests never write real data (hard invariant, by design)

No test, test fixture, or local test-runner entry point writes into the irreplaceable real-data trees — `legacy_data/` and `curated/` — nor into the project root. Every test write goes to `os.tmpdir()` through the helpers the anti-patterns above name, or to `mktemp` in a script. Never construct a writable path from `path.join(process.cwd(), ...)`: the `footbag-test-` prefix under `os.tmpdir()` is what lets `tests/global-setup.ts` sweep a SIGKILL/OOM leak.

The only script permitted to write a real-data path is the loader tool `scripts/reset-local-db.sh`, and only where there is nothing to clobber: CI on a clean checkout, and the clean-room gate's throwaway worktree. It is never run against a working checkout holding the machine-local legacy material (the site mirror and the member dump). To reproduce a loader failure on such a machine, use `scripts/ci/run_clean_room.sh`. To test against current data, rebuild the local dev database with `./run_dev.sh --from-csv` or `./run_dev.sh --all-data` as the test needs. Either wipes the dev database, so ask the human first every time; it is allowed, not blocked. The real-data tests (`tests/dev/` and the runner's real-data rows) are the exception: before running them, rebuild with `./run_dev.sh --all-data`, which applies the member load and seeds the personas, without asking.

`./run_all_tests.sh` is safe on a workstation holding real `legacy_data/` by design: it keeps the loader gate inside the clean room's worktree, and it fingerprints `legacy_data/`, `curated/`, `freestyle/inputs/` and both Terraform values files before and after the run, aborting non-zero if any of them changed. A new gate writes only to tmp.

Any pytest gate over the legacy suite (`legacy_data/tests/`) runs with `PYTHONPYCACHEPREFIX` pointed at a throwaway temp dir and `-p no:cacheprovider`, because pytest otherwise writes bytecode and a cache next to the source it collects. The fingerprint prunes `__pycache__`, `*.pyc` and `.pytest_cache`, so a stray manual pytest run cannot masquerade as a real-data change.

## Tests never mutate live infrastructure (hard invariant, by design)

No test writes, deletes, or arms anything in production, and none does in staging outside the destructive staging tier described below: no `put-parameter`, no object written to a bucket, no host file changed, no card charged, no mail to a real recipient.

The default suite reaches AWS not at all, enforced rather than trusted. `tests/setup-env.ts` breaks credential resolution for every worker and everything it spawns, from the single declaration in `tests/fixtures/awsIsolation.ts`: no profile, no config or credentials file, no environment keys, and the instance metadata endpoint disabled. Never widen the exception or drop a credential source; the gate enforces it.

`tests/fixtures/machineIsolation.ts` denies the rest of the workstation the same way: the home directory, the deployment-environment variable, the media directories, and the SSH client through a stub `ssh` at the front of `PATH` that refuses to connect. A suite that runs the real client passes `-F` with a configuration file of its own; a suite that needs an alias to resolve puts its own `ssh` in front, visibly, in the file that depends on it. The gate enforces the stub.

The runner's shell gates follow the same invariant: a gate that must not reach AWS runs its commands through `aws_isolated_run` from `scripts/lib/aws-isolation.sh`, so a gate that starts reaching AWS fails at once on every machine. The gate fails the build if a gate declared offline stops running under it.

Isolation lives in the shared declaration; extend it, never isolate per file.

Two tiers reach a deployed environment, both staging. The opt-in smoke tier behind `RUN_STAGING_SMOKE=1`, run through `npm run test:smoke` or the read-only `--staging` rows of the runner, exists to prove live wiring and sets its own profile; it may make only calls that mutate nothing, the same condition the adapter three-test contract in `.claude/rules/adapter-conventions.md` puts on a staging smoke. The destructive staging tier, the `gate_staging_*` rows only the bare `./run_all_tests.sh --staging` schedules, writes to staging on persona-owned targets and on the named curated-content forms, and undoes every change it makes; a registry job it runs on demand at the real current time does only what the scheduler's next due tick would, and is not a write to undo; it passes the shared isolation through its own named opt-in rather than widening the shared declaration. Nothing automated writes to production.
