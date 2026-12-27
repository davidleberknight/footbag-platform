import { defineConfig } from 'vitest/config';
import os from 'node:os';
import { workerLimit } from './tests/fixtures/heavyJobSlot';

// Vitest runs ~one worker per CPU, and each worker boots the whole app graph
// before its first assertion. On a box where cores far outnumber RAM (e.g. WSL2
// reporting 20 host cores against ~8 GB) the concurrent boots oversubscribe
// memory and stretch beforeAll hooks past their ceiling. Cap workers to memory
// ONLY when RAM is the bottleneck; CPU-balanced machines and CI keep vitest's
// default parallelism.
//
// Two separate reservations, because they scale differently and folding them
// together is what went wrong before. The per-worker budget is deliberately
// larger than a worker's own footprint, covering the page cache its SQLite
// databases run on. The system reservation is a flat subtraction taken off the
// top first: the operating system, the container daemon, an editor, a
// development server left running alongside, an agent session. That figure does
// not shrink when fewer workers run, so dividing it among workers hides it
// entirely.
//
// Dividing total memory by the per-worker budget alone claims the whole machine.
// On a box with 20 cores and 7.6 GB it authorised six workers against a 7.2 GB
// budget, leaving under 400 MB for everything else, and a full run was killed by
// the memory guard partway through whichever gate happened to be running when
// something else on the box grew. The shortfall is invisible where cores are the
// binding constraint, which is why it only ever bit the smallest machine.
const SYSTEM_RESERVE_GB = 2;
const WORKER_BUDGET_GB = 1.2;
const cpuCount = os.cpus().length;
const usableGb = Math.max(0, os.totalmem() / 1024 ** 3 - SYSTEM_RESERVE_GB);
const memWorkerCap = Math.max(1, Math.floor(usableGb / WORKER_BUDGET_GB));
const ramBound = memWorkerCap < cpuCount;
// A VM that is CPU- or disk-slow but RAM-adequate slips past the memory cap and
// runs full parallelism, so each worker's cold app-graph compile in beforeAll
// can blow the hook ceiling. VITEST_MAX_FORKS lets such a box throttle workers
// without editing config. It only ever lowers the memory limit: a run asking for
// more than the machine holds takes every other process on it down too.
const workerCap = workerLimit(ramBound ? memWorkerCap : null, process.env.VITEST_MAX_FORKS);

// File order is an input to the suite, and until now it was an accidental one.
// Vitest orders files by its cached durations when that cache exists and by file
// size when it does not, so this machine (which has the cache) runs a different
// order from a fresh install, which is what the runner and the clean room both
// are. An order dependence therefore cannot be found here and is found on the
// push instead. Shuffling makes it findable; seeding makes a red reproducible.
//
// Files only, never the cases inside one: a suite that builds state across its
// own `it` blocks is an ordinary shape here, and shuffling within a file would
// break working suites instead of exposing broken ones.
//
// The seed is printed on every run and honoured from VITEST_SEED, so reproducing
// a failure is copying one number back. A fixed seed is the whole point of the
// variable; do not read it as a way to switch the shuffle off.
const seed = process.env.VITEST_SEED
  ? Number.parseInt(process.env.VITEST_SEED, 10)
  : Date.now() % 1_000_000;
console.log(`[vitest] file order seed ${seed} (VITEST_SEED=${seed} to reproduce)`);

export default defineConfig({
  test: {
    // Both ceilings exist to end a hang and never to judge speed: a limit a
    // healthy test can reach on an overloaded machine lets the load decide the
    // verdict. They sit above the shared spawn bound, so a hung child is
    // reported as the command that hung rather than as a bare timeout.
    testTimeout: 900_000,
    hookTimeout: 900_000,
    // Worker threads rather than child processes. A process pool has to manage
    // fork lifecycle itself, and a child that dies or never signals ready can
    // park the whole run with no test executing and no timeout to end it, which
    // reads as an eternally slow suite rather than a failure. Threads carry no
    // such lifecycle. Each worker still gets its own module registry, so the
    // per-file env isolation the integration suites rely on is unchanged.
    pool: 'threads' as const,
    // Vitest's default, declared rather than inherited, because forty test
    // files depend on it and none of them says so. Each assigns process.env at
    // module scope and never puts it back: production argon2 cost, a live SES
    // adapter, FOOTBAG_ENV=production, a one-megabyte video cap, media
    // directories pointing into trees the file deletes afterwards. Isolation is
    // the only reason those stay inside the file that set them, because the
    // defaults below are all `??=`, which is a default and not a reset, and
    // would decline to correct an inherited value. Turning this off to buy
    // speed would leak all forty into whatever ran next, silently and according
    // to file order. Measured, not assumed: with isolation off, a value one
    // file sets is visible to the next; with it on, it is not.
    isolate: true,
    ...(workerCap ? { maxWorkers: workerCap } : {}),
    // Read by tests/global-setup.ts, which refuses a --maxWorkers above it.
    provide: { workerLimit: workerCap },
    sequence: { shuffle: { files: true, tests: false }, seed },
    // Proof, inside the worker, that this file is the config in force. A run
    // that resolves some other config, or none, silently takes vitest's own
    // defaults for every value above, and the first symptom is a timeout at a
    // ceiling that appears nowhere in this tree. tests/setup-env.ts refuses to
    // run without this marker and names the cause instead.
    env: { FOOTBAG_VITEST_CONFIG_LOADED: '1' },
    setupFiles: ['./tests/setup-env.ts'],
    // Sweep stale `footbag-test-*` artifacts from os.tmpdir() at session
    // start and end. Per-test afterAll() handles the happy path; this hook
    // is the safety net for worker timeouts / OOM / SIGKILL / WAL-races
    // that leave per-test cleanup unrun. See tests/global-setup.ts.
    globalSetup: './tests/global-setup.ts',
    // Smoke (tests/smoke/) is filtered out by the `--exclude` flags on the
    // `npm test` and `npm run test:coverage` scripts in package.json rather
    // than here, because a config-level exclude wins over a positional filter
    // and would also block `npm run test:smoke`, which passes `tests/smoke/` as
    // one. The browser specs under tests/e2e/ are Playwright's and never run
    // under vitest, so they are excluded here: otherwise any name filter that
    // happens to match one, `npx vitest run deploy` for instance, loads it and
    // fails. Vitest's default `exclude` is replaced when you set this field, so
    // the standard defaults are preserved below.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.{idea,git,cache,output,temp}/**',
      '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build}.config.*',
      // Isolated git worktrees under .claude/worktrees/ hold a frozen copy of
      // the tree; running their stale test files (e.g. fixtures that point at
      // since-moved paths) produces spurious failures in the main run.
      '**/.claude/worktrees/**',
      // The private operations checkout, linked at the repo root, archives
      // retired test files beside the code they tested; that code is gone from
      // this tree, so collecting them through the link fails every run.
      'footbag_private_repo/**',
      'tests/e2e/**',
    ],
    coverage: {
      provider: 'v8',
      reportsDirectory: './tests/coverage',
      include: ['src/**/*.ts'],
      // Entry-point files orchestrate boot but contain no testable logic
      // worth a dedicated suite; their callees are covered. Type-only
      // surfaces have no executable code.
      exclude: ['src/server.ts', 'src/worker.ts', 'src/imageWorker.ts', 'src/transcodeWorker.ts', 'src/types/**'],
      // A floor, not a target: each number sits about a point under measured
      // coverage so ordinary refactoring does not redden the build, while a
      // real drop still trips it. Raised deliberately when coverage improves;
      // never lowered to admit new code.
      thresholds: {
        statements: 90,
        branches: 81,
        functions: 94,
        lines: 91,
      },
    },
  },
});
