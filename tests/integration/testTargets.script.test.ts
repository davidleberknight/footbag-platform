/**
 * scripts/test-targets.sh — the mechanical target set for verifying a change.
 *
 * The helper turns a list of changed paths into the vitest files that exercise
 * them and the extra checks their kind needs. Each case runs it against real
 * repository paths and pins one mapping row: a row that silently returns
 * nothing sends a change to verification with no test run, and a row that
 * over-reaches turns the per-change loop back into the full suite.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { listFiles, scanSource } from '../fixtures/sourceTree';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/test-targets.sh');
const RUN_NOTE =
  'start these together, each lane its own background call with its output in the scratchpad (big jobs queue for one machine-wide slot, small ones run side by side): the VITEST command; the browser checks, one after the other; the remaining checks, one after another. Keep working until they finish';

function run(args: string[], script = SCRIPT, cwd = process.cwd(), forks = '') {
  const res = spawnSync('bash', [script, ...args], { cwd, env: { ...process.env, VITEST_MAX_FORKS: forks }, encoding: 'utf8', ...SPAWN_GUARD });
  const stdout = res.stdout ?? '';
  const lines = stdout.split('\n');
  const vitestLine = lines.find((l) => l.startsWith('VITEST: ')) ?? '';
  return {
    status: res.status,
    stdout,
    stderr: res.stderr ?? '',
    vitestLine,
    tests: vitestLine ? vitestLine.replace(/^VITEST: npx vitest run --reporter=dot (--maxWorkers=\d+ )?/, '').split(' ') : [],
    checks: lines.filter((l) => l.startsWith('CHECK: ')).map((l) => l.slice(7)),
    notes: lines.filter((l) => l.startsWith('NOTE: ')).map((l) => l.slice(6)),
  };
}

const e2eCheck = (checks: string[]) => checks.find((c) => c.startsWith('npm run test:e2e -- ')) ?? '';

const CANARY = [
  'tests/integration/authorization-matrix.test.ts',
  'tests/integration/csrf.sweep.test.ts',
  'tests/integration/route-guard.presence.test.ts',
  'tests/integration/route-wiring.crawl.test.ts',
];

describe('test-targets.sh — argument guards', () => {
  it('refuses an unknown option rather than treating it as a path', () => {
    const r = run(['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown option '--nope'");
  });

  it('prints its usage, which says it runs no test', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Runs no test and changes nothing');
  });
});

describe('test-targets.sh — how many files run at once', () => {
  const files = listFiles('tests/unit', /\.test\.ts$/).map((f) => `tests/unit/${f}`);
  const line = (count: number, forks = '') => run(files.slice(0, count), SCRIPT, process.cwd(), forks).vitestLine;
  // Below this the machine's own limit is under three, and asking for three is refused.
  const roomForThree = totalmem() / 1024 ** 3 >= 5.6;

  // Defect caught: the usual run after a change queues behind every browser check,
  // or a long one holds up every short one.
  it.skipIf(!roomForThree)('asks for three at a time from four files to ten', () => {
    for (const count of [4, 10]) expect(line(count), `${count} files`).toContain(' --maxWorkers=3 ');
    for (const count of [3, 11]) expect(line(count), `${count} files`).not.toContain('--maxWorkers');
  });

  // Defect caught: a printed command the runner refuses on a machine set lower.
  it('leaves the count alone where the limit in force is lower', () => {
    expect(line(4, '2')).not.toContain('--maxWorkers');
  });
});

describe('test-targets.sh — operator scripts', () => {
  it('maps a kebab script to its camelCase companion test and the conventions gate', () => {
    const r = run(['scripts/activate-payments.sh']);
    expect(r.tests).toContain('tests/integration/activatePayments.script.test.ts');
    expect(r.checks).toEqual(['bash scripts/ci/assert_conventions.sh']);
  });

  it('finds a companion test that keeps the kebab form', () => {
    const r = run(['scripts/deploy-cutover-guard.sh']);
    expect(r.tests).toContain('tests/integration/deploy-cutover-guard.script.test.ts');
  });

  it('reaches a shared library through the scripts that source it', () => {
    // No test names initial-admins.sh; deploy-rebuild.sh sources it, and only
    // its companion test proves the library still works there.
    const r = run(['scripts/lib/initial-admins.sh']);
    expect(r.tests).toContain('tests/integration/deployRebuildReleaseDir.script.test.ts');
  });

  it('defers a library most scripts source to the full gate instead of listing them all', () => {
    const r = run(['scripts/lib/aws-profile.sh']);
    expect(r.notes.join('\n')).toMatch(/aws-profile\.sh is sourced by \d+ scripts \(high fan-out\)/);
    const notNaming = r.tests.filter((f) => !readFileSync(join(process.cwd(), f), 'utf8').includes('aws-profile.sh'));
    expect(notNaming, 'companion tests of the sourcing scripts listed').toEqual([]);
  });

  it('reaches a remote half or step library through the scripts that send or source it', () => {
    // Defect caught: an edit to a host half or the bootstrap's step library
    // prints no vitest line, so it is verified with no test run at all. No
    // suite names either file; bootstrap-host.sh sends the carry half and
    // sources the step library, which bringup-status.sh sources too.
    const carry = run(['scripts/internal/bootstrap-host-carry-remote.sh']);
    expect(carry.tests).toContain('tests/integration/bootstrapHost.script.test.ts');
    expect(carry.checks).toContain('bash scripts/ci/assert_conventions.sh');
    const steps = run(['scripts/internal/bootstrap-host-steps.sh']);
    expect(steps.tests).toContain('tests/integration/bootstrapHost.script.test.ts');
    expect(steps.tests).toContain('tests/integration/bringupStatus.script.test.ts');
  });

  it('reaches a library through a repository-root script that sources it', () => {
    // run_all_tests.sh sources the verdict banner from outside scripts/, and
    // its mode tests are what prove the banner still reads right there.
    const r = run(['scripts/lib/verdict-banner.sh']);
    expect(r.tests).toContain('tests/integration/runnerModes.script.test.ts');
  });
});

describe('test-targets.sh — application source', () => {
  it('maps a service no test names to the route suite of its domain', () => {
    const r = run(['src/services/hofService.ts']);
    expect(r.tests).toContain('tests/integration/hof-bap-index.routes.test.ts');
    // The page the service feeds is measured too: changed content can break its layout.
    expect(r.checks).toEqual([
      'bash scripts/ci/assert_conventions.sh',
      'npm run lint',
      'npm run build',
      'npm run typecheck:tests',
      'RENDERED_STYLE_VIEWS=public/hof npm run test:rendered-style',
    ]);
  });

  it('measures the pages a module outside the controllers renders, or feeds through one that does', () => {
    // The persona listing renders the catalog's own text: a catalog edit alone
    // can push that page sideways at phone width, and an unmeasured page ships red.
    const view = 'RENDERED_STYLE_VIEWS=dev/persona-listing npm run test:rendered-style';
    expect(run(['src/testkit/personaListingRoute.ts']).checks, 'the module rendering the page').toContain(view);
    expect(run(['src/testkit/canonicalPersonas.ts']).checks, 'a module the renderer imports').toContain(view);
    expect(run(['src/lib/controllerErrors.ts']).checks, 'a renderer outside the testkit').toContain(
      'RENDERED_STYLE_VIEWS=errors/error npm run test:rendered-style',
    );
  });

  // Defect caught: a service change is verified without the route suite of a
  // controller from another domain that calls it, so a broken redirect that
  // only that suite checks ships red to CI.
  it('reaches the route suites of every controller importing a service, whatever its domain', () => {
    const r = run(['src/services/curatorMediaService.ts']);
    expect(r.tests).toContain('tests/integration/member-media-edit.routes.test.ts');
    expect(r.tests).toContain('tests/integration/admin.curator.media.routes.test.ts');
  });

  it('maps a controller to its domain route suites without a longer sibling domain', () => {
    const r = run(['src/controllers/adminClubController.ts']);
    expect(r.tests).toContain('tests/integration/admin-clubs.routes.test.ts');
    expect(r.tests.filter((t) => t.includes('admin-club-cleanup'))).toEqual([]);
  });

  // Defect caught: a suite named for its page rather than its controller is
  // never selected, so a change to the wizard or to password reset is verified
  // with no test of it run.
  it('reaches the suites requesting an address a controller handles, whatever they are named', () => {
    const wizard = run(['src/controllers/memberOnboardingController.ts']);
    expect(wizard.tests).toContain('tests/integration/onboarding-wizard.routes.test.ts');
    expect(wizard.tests).toContain('tests/integration/legacy-claim.claim-step.routes.test.ts');
    expect(wizard.notes.filter((n) => n.startsWith('no tests found'))).toEqual([]);

    const signIn = run(['src/controllers/authController.ts']);
    expect(signIn.tests).toContain('tests/integration/password-reset.routes.test.ts');
    expect(signIn.tests).toContain('tests/integration/register.routes.test.ts');
  });

  it('leaves out the suites that only sign in on the way to another page', () => {
    const r = run(['src/controllers/authController.ts']);
    const signInOnly = suitesRequesting('/login').filter(
      (f) => !/['"`]\/(register|password|verify|logout)/.test(readFileSync(join(process.cwd(), f), 'utf8'))
        && !readFileSync(join(process.cwd(), f), 'utf8').includes('authController')
        && !/\/auth[.-]/.test(f),
    );
    expect(signInOnly.length).toBeGreaterThan(10);
    expect(signInOnly.filter((f) => r.tests.includes(f))).toEqual([]);
  });

  it('reaches the suites guarding a high-fan-out file by its path', () => {
    // The schema's own parity checks name it by path and by no other word.
    const r = run(['database/schema.sql']);
    expect(r.tests).toContain('tests/integration/schemaMigrations.parity.test.ts');
    expect(r.tests).toContain('tests/integration/schemaBaseline.script.test.ts');
  });

  it('treats a document inside a high-fan-out directory as a document', () => {
    const r = run(['database/README.md']);
    expect(r.tests).toEqual([]);
    expect(r.checks).toEqual([]);
    expect(r.notes).toEqual(['database/README.md: verify by re-reading']);
  });

  it('maps a page template to the suite named for it and the template conformance checks', () => {
    const r = run(['src/views/freestyle/add-analysis.hbs']);
    expect(r.tests).toContain('tests/integration/freestyle.add-analysis.routes.test.ts');
    expect(r.tests).toContain('tests/unit/template-no-nested-forms.test.ts');
  });

  it('maps the stylesheet to the suites naming it as well as the template checks', () => {
    const r = run(['src/public/css/style.css']);
    expect(r.tests).toContain('tests/integration/asset-caching.routes.test.ts');
    expect(r.tests).toContain('tests/unit/template-class-vocabulary.test.ts');
  });

  it('maps a browser script to the suite naming it rather than reporting it untested', () => {
    const r = run(['src/public/js/video-facade.js']);
    expect(r.tests).toContain('tests/unit/videoFacade.test.ts');
    expect(r.notes.filter((n) => n !== RUN_NOTE)).toEqual([]);
  });
});

describe('test-targets.sh — how to run the targeted set', () => {
  // A targeted set runs for a minute or more; run in the foreground it blocks
  // every other piece of work until it ends.
  it('tells the reader to run the vitest command in the background whenever it prints one', () => {
    const r = run(['src/public/js/video-facade.js']);
    expect(r.tests.length).toBeGreaterThan(0);
    expect(r.notes).toContain(RUN_NOTE);
  });

  it('tells the reader to run a check in the background when it prints only checks', () => {
    const r = run(['tests/e2e/anchor-clearance.spec.ts']);
    expect(r.tests).toEqual([]);
    expect(r.checks.length).toBeGreaterThan(0);
    expect(r.notes).toContain(RUN_NOTE);
  });

  it('prints no run note when there is nothing to run', () => {
    const r = run(['database/README.md']);
    expect(r.tests).toEqual([]);
    expect(r.checks).toEqual([]);
    expect(r.notes).not.toContain(RUN_NOTE);
  });
});

/** Suites that request `path` as a quoted string, optionally with a query. */
function suitesRequesting(path: string, prefixOnly = false): string[] {
  const escaped = path.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const pattern = new RegExp(prefixOnly ? `['"\`]${escaped}[^'"\`]` : `['"\`]${escaped}['"\`?]`);
  return scanSource(path, { roots: ['tests/unit', 'tests/integration'], exts: ['.ts'] })
    .filter((f) => f.endsWith('.test.ts'))
    .filter((f) => pattern.test(readFileSync(join(process.cwd(), f), 'utf8')));
}

describe('test-targets.sh — a page template reaches the suites requesting its route', () => {
  // Route suites reach a page by its URL and rarely name its template, so a
  // selector matching file names alone left most of a page's suites out and
  // reported a change green while those suites were red.
  let concepts: ReturnType<typeof run>;
  beforeAll(() => {
    concepts = run(['src/views/freestyle/concepts.hbs']);
  });

  it('selects every suite that requests the route a changed page template renders', () => {
    const expected = suitesRequesting('/freestyle/concepts');
    expect(expected.length).toBeGreaterThan(10);
    const missing = expected.filter((f) => !concepts.tests.includes(f));
    expect(missing, 'suites requesting /freestyle/concepts left out').toEqual([]);
  });

  it('includes the suites that request the page by URL but never name its template', () => {
    for (const f of [
      'tests/integration/freestyle.routes.test.ts',
      'tests/integration/freestyle.glossary-topics.routes.test.ts',
    ]) {
      expect(concepts.tests, f).toContain(f);
    }
  });

  it('includes a suite that reads the template file directly rather than requesting the page', () => {
    const expected = scanSource('concepts.hbs', { roots: ['tests/unit', 'tests/integration'], exts: ['.ts'] })
      .filter((f) => f.endsWith('.test.ts') && f !== 'tests/integration/testTargets.script.test.ts');
    expect(expected).toContain('tests/unit/freestyle-doctrine-copy.test.ts');
    const missing = expected.filter((f) => !concepts.tests.includes(f));
    expect(missing, 'suites naming concepts.hbs left out').toEqual([]);
  });

  it('prints the page suites as the set to run, with no advice to trim it', () => {
    expect(concepts.tests.length).toBeGreaterThan(10);
    expect(concepts.notes.filter((n) => /budget|re-target|trim/.test(n))).toEqual([]);
  });

  it('follows a parameterized route by its fixed prefix', () => {
    // /freestyle/sets/:slug renders the set detail page; its suites request
    // a concrete slug under /freestyle/sets/.
    const r = run(['src/views/freestyle/set-detail.hbs']);
    const expected = suitesRequesting('/freestyle/sets/', true);
    expect(expected.length).toBeGreaterThan(0);
    const missing = expected.filter((f) => !r.tests.includes(f));
    expect(missing, 'suites requesting a /freestyle/sets/ page left out').toEqual([]);
  });

  it('says so when a template cannot be traced to a route, rather than passing on file names quietly', () => {
    // The error page is rendered by the error handler, never by a route.
    const r = run(['src/views/errors/error.hbs']);
    expect(r.notes).toContain(
      'src/views/errors/error.hbs: no route found that renders it; suites chosen by file name only',
    );
  });
});

describe('test-targets.sh — non-test checks and limits', () => {
  it('gives a harness change the harness checks and no vitest run', () => {
    const r = run(['.claude/rules/testing.md']);
    expect(r.tests).toEqual([]);
    expect(r.checks).toEqual(['bash scripts/ci/assert_claude_harness.sh']);
  });

  // Defect caught: a broken Terraform change is handed over with no check run,
  // and the first to say so is the full gate or a red push.
  it('gives a Terraform change the offline Terraform check, once for several files', () => {
    const r = run(['terraform/staging/s3.tf', 'terraform/production/s3.tf']);
    expect(r.checks).toEqual(['bash scripts/ci/check_terraform_offline.sh']);
    expect(r.notes.filter((n) => n !== RUN_NOTE)).toEqual([]);
  });

  it('verifies a document by re-reading it', () => {
    const r = run(['docs/TESTING.md']);
    expect(r.tests).toEqual([]);
    expect(r.notes).toEqual(['docs/TESTING.md: verify by re-reading']);
  });

  it('never targets the staging smoke tier', () => {
    const r = run(['tests/smoke/captcha.smoke.test.ts']);
    expect(r.tests).toEqual([]);
    expect(r.notes).toContain('tests/smoke/captcha.smoke.test.ts is checked only by the full gate');
  });

  it('says so when it finds no tests rather than printing an empty pass', () => {
    const r = run(['nowhere/unmapped.txt']);
    expect(r.status).toBe(0);
    expect(r.tests).toEqual([]);
    expect(r.notes).toEqual(['no tests found for nowhere/unmapped.txt; name its suites by hand']);
  });

  it('prints every suite a large change reaches, with no advice to re-target', () => {
    // A selection cut down to a fixed size leaves suites out, and a change
    // verified on the remainder is reported green while the dropped ones fail.
    const files = listFiles('tests/unit', /\.test\.ts$/).slice(0, 40).map((f) => `tests/unit/${f}`);
    expect(files).toHaveLength(40);
    const r = run(files);
    expect([...r.tests].sort()).toEqual([...files].sort());
    expect(r.notes.filter((n) => n !== RUN_NOTE)).toEqual([]);
  });
});

describe('test-targets.sh — browser specs and legacy pytest files', () => {
  // A change to a wizard template or a legacy module must reach the browser
  // spec or pytest file that drives it, not just a note deferring to the gate.

  it('runs a changed browser spec on its own', () => {
    const r = run(['tests/e2e/member-onboarding-legacy-claim.spec.ts']);
    expect(r.tests).toEqual([]);
    expect(e2eCheck(r.checks)).toBe('npm run test:e2e -- tests/e2e/member-onboarding-legacy-claim.spec.ts');
  });

  it('runs the whole-site layout check through its own config, never the browser suite', () => {
    // The browser suite's config ignores this spec, so naming it there would run nothing and report green.
    const r = run(['tests/e2e/rendered-style.spec.ts']);
    expect(e2eCheck(r.checks)).toBe('');
    expect(r.checks).toContain('npm run test:rendered-style');
    expect(run(['tests/e2e/helpers/pageWalk.ts']).checks).toContain('npm run test:rendered-style');
  });

  it('reaches the browser spec named for a wizard template', () => {
    const r = run(['src/views/register/wizard/legacy-claim.hbs']);
    expect(e2eCheck(r.checks)).toContain('tests/e2e/member-onboarding-legacy-claim.spec.ts');
  });

  it('never targets the deployed-site checks, which point at a live environment', () => {
    const r = run(['tests/e2e/deployed/deployed-browser.spec.ts']);
    expect(e2eCheck(r.checks)).toBe('');
    expect(r.notes).toContain('tests/e2e/deployed/deployed-browser.spec.ts is checked only by the full gate');
  });

  it('reaches the pytest file naming a changed legacy module', () => {
    // The pipeline environment is machine-local: with it the file is a CHECK,
    // without it a NOTE naming the file. Either way it is not silently dropped.
    const r = run(['legacy_data/member_data_scripts/member_merge.py']);
    expect([...r.checks, ...r.notes].join('\n')).toContain('legacy_data/tests/test_member_merge.py');
  });

  it('reaches the pytest file naming a changed pipeline shell script', () => {
    const r = run(['legacy_data/member_data_scripts/run_legacy_members.sh']);
    expect([...r.checks, ...r.notes].join('\n')).toContain('legacy_data/tests/test_run_legacy_members_wiring.py');
  });

  it('gives a legacy test file the conventions gate, which refuses committed skips there', () => {
    const r = run(['legacy_data/tests/test_member_merge.py']);
    expect(r.checks).toContain('bash scripts/ci/assert_conventions.sh');
  });
});

describe('test-targets.sh — a schema change reaches the tests naming its tables', () => {
  const repo = createScratchDir('test-targets-schema');
  afterAll(() => removeScratch(repo));

  it('reaches every tier naming a dropped table, and nothing naming an untouched one', () => {
    for (const d of ['scripts', 'database', 'tests/e2e', 'tests/integration', 'legacy_data/tests']) {
      mkdirSync(join(repo, d), { recursive: true });
    }
    copyFileSync(SCRIPT, join(repo, 'scripts/test-targets.sh'));
    const schema = 'CREATE TABLE kept_table (\n  id TEXT\n);\nCREATE TABLE dropped_table (\n  id TEXT\n);\n';
    writeFileSync(join(repo, 'database/schema.sql'), schema);
    writeFileSync(join(repo, 'legacy_data/tests/test_dropped.py'), 'SQL = "SELECT 1 FROM dropped_table"\n');
    writeFileSync(join(repo, 'legacy_data/tests/test_kept.py'), 'SQL = "SELECT 1 FROM kept_table"\n');
    writeFileSync(join(repo, 'tests/e2e/dropped.spec.ts'), "const t = 'dropped_table';\n");
    writeFileSync(join(repo, 'tests/integration/dropped.test.ts'), "const t = 'dropped_table';\n");
    const git = (...a: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], {
        cwd: repo,
        encoding: 'utf8',
        ...SPAWN_GUARD,
      });
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '.').status).toBe(0);
    expect(git('commit', '-qm', 'base').status).toBe(0);

    writeFileSync(join(repo, 'database/schema.sql'), 'CREATE TABLE kept_table (\n  id TEXT\n);\n');

    const r = run(['database/schema.sql'], join(repo, 'scripts/test-targets.sh'), repo);
    expect(r.status).toBe(0);
    expect(r.tests).toContain('tests/integration/dropped.test.ts');
    expect(e2eCheck(r.checks)).toBe('npm run test:e2e -- tests/e2e/dropped.spec.ts');
    // The scratch repository has no pipeline environment, so the pytest file
    // arrives in the note that says so.
    const pytestNote = r.notes.find((n) => n.startsWith('pytest files reached')) ?? '';
    expect(pytestNote).toContain('legacy_data/tests/test_dropped.py');
    expect(pytestNote).not.toContain('test_kept.py');
  });
});

describe('test-targets.sh — a test-data builder change reaches the suites calling it', () => {
  // A changed builder default reaches every suite building rows with it, in
  // files named for neither the builder file nor the suite's domain; only the
  // builder's name ties them together.
  const repo = createScratchDir('test-targets-builders');
  const builders = 'src/testkit/rowBuilders.ts';
  const base = [
    "import { x } from './x';",
    '',
    'function sharedDefault(): string {',
    "  return 'United States';",
    '}',
    '',
    'export function insertClub(o: { country?: string } = {}): string {',
    "  return o.country ?? 'USA';",
    '}',
    '',
    'export function insertEvent(): string {',
    '  return sharedDefault();',
    '}',
    '',
  ].join('\n');
  const git = (...a: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], {
      cwd: repo,
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
  const targets = (content: string) => {
    writeFileSync(join(repo, builders), content);
    return run([builders], join(repo, 'scripts/test-targets.sh'), repo);
  };
  const fullGate = `${builders} is high fan-out; the full gate is needed at session end`;

  beforeAll(() => {
    for (const d of ['scripts', 'src/testkit', 'tests/integration']) mkdirSync(join(repo, d), { recursive: true });
    copyFileSync(SCRIPT, join(repo, 'scripts/test-targets.sh'));
    writeFileSync(join(repo, builders), base);
    writeFileSync(join(repo, 'tests/integration/admin-queue.routes.test.ts'), 'insertClub();\n');
    writeFileSync(join(repo, 'tests/integration/events.routes.test.ts'), 'insertEvent();\n');
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '.').status).toBe(0);
    expect(git('commit', '-qm', 'base').status).toBe(0);
  });
  afterAll(() => removeScratch(repo));

  it('selects the suites calling a changed builder, not those calling an untouched one, and needs no full gate', () => {
    const r = targets(base.replace("o.country ?? 'USA'", "o.country ?? 'United States'"));
    expect(r.status).toBe(0);
    expect(r.tests).toContain('tests/integration/admin-queue.routes.test.ts');
    expect(r.tests).not.toContain('tests/integration/events.routes.test.ts');
    expect(r.notes).not.toContain(fullGate);
  });

  // Each case below also changes a builder, so the suites calling it are
  // selected and only the unowned line decides that the full gate is needed.
  const builderChanged = base.replace("o.country ?? 'USA'", "o.country ?? 'United States'");

  it('defers to the full gate when the change also sits in a helper no exported builder owns', () => {
    // The helper feeds insertEvent here, but in general its callers cannot be
    // named from the diff, so the full gate is the only complete check.
    const r = targets(builderChanged.replace("  return 'United States';", "  return 'Canada';"));
    expect(r.tests).toContain('tests/integration/admin-queue.routes.test.ts');
    expect(r.notes).toContain(fullGate);
  });

  it('defers to the full gate when the change also touches an import, which belongs to no builder', () => {
    const r = targets(builderChanged.replace("import { x } from './x';", "import { y } from './y';"));
    expect(r.notes).toContain(fullGate);
  });

  it('reaches the suites still calling a builder the change removes', () => {
    const removed = base.replace(
      "export function insertEvent(): string {\n  return sharedDefault();\n}\n",
      '',
    );
    const r = targets(removed);
    expect(r.tests).toContain('tests/integration/events.routes.test.ts');
  });

  it('defers to the full gate when the file has no change to read', () => {
    const r = targets(base);
    expect(r.notes).toContain(fullGate);
  });
});

describe('test-targets.sh — a database statement change reaches the files using it', () => {
  // The database module is imported by nearly every service, but a change to
  // one statement can only break the files using that statement; deferring
  // every such change to the full gate made a one-line change cost a full run.
  const repo = createScratchDir('test-targets-db');
  const dbFile = 'src/db/db.ts';
  const base = [
    "import { openDatabase } from './openDatabase';",
    '',
    'export const db = openDatabase();',
    '',
    '// Widgets on display.',
    'export const widgets = {',
    '  get countWidgets() { return db.prepare(`',
    '    SELECT COUNT(*) AS n FROM widgets',
    '  `); },',
    '',
    '  get listWidgets() { return db.prepare(`',
    '    SELECT id FROM widgets',
    '  `); },',
    '};',
    'const WIDGET_LIMIT = 10;',
    '',
    'export const gadgets = {',
    '  get countGadgets() { return db.prepare(`',
    '    SELECT COUNT(*) AS n FROM gadgets',
    '  `); },',
    '',
    '  get findGadget() { return db.prepare(`',
    '    SELECT id FROM gadgets WHERE id = ?',
    '  `); },',
    '};',
    '',
    'export const sessions = {',
    '  get findSession() { return db.prepare(`',
    '    SELECT id FROM sessions WHERE id = ?',
    '  `); },',
    '};',
    '',
    'export function transaction<T>(work: () => T): T {',
    '  return work();',
    '}',
    '',
  ].join('\n');
  const git = (...a: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], {
      cwd: repo,
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
  const targets = (content: string) => {
    writeFileSync(join(repo, dbFile), content);
    return run([dbFile], join(repo, 'scripts/test-targets.sh'), repo);
  };
  const fullGate = `${dbFile} is high fan-out; the full gate is needed at session end`;
  const widgetSuite = 'tests/integration/widget.service.test.ts';
  const gadgetSuite = 'tests/integration/gadget.service.test.ts';
  const lazyPrepare = 'tests/unit/db-lazy-prepare.test.ts';

  beforeAll(() => {
    for (const d of ['scripts', 'src/db', 'src/services', 'src/middleware', 'tests/unit', 'tests/integration']) {
      mkdirSync(join(repo, d), { recursive: true });
    }
    copyFileSync(SCRIPT, join(repo, 'scripts/test-targets.sh'));
    writeFileSync(join(repo, dbFile), base);
    writeFileSync(join(repo, 'src/services/widgetService.ts'), "import { widgets } from '../db/db';\nwidgets.countWidgets.get();\n");
    writeFileSync(join(repo, 'src/services/gadgetService.ts'), "import { gadgets } from '../db/db';\ngadgets.findGadget.get();\n");
    writeFileSync(join(repo, widgetSuite), "import '../../src/services/widgetService';\n");
    writeFileSync(join(repo, gadgetSuite), "import '../../src/services/gadgetService';\n");
    writeFileSync(join(repo, lazyPrepare), "const MODULE = 'src/db/db.ts';\n");
    // Names the module only by its bare name, as most of the suite does.
    writeFileSync(join(repo, 'tests/integration/unrelated.test.ts'), "import { db } from '../../src/db/db';\n");
    for (const f of CANARY) writeFileSync(join(repo, f), '// sweep\n');
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '.').status).toBe(0);
    expect(git('commit', '-qm', 'base').status).toBe(0);
  });
  afterAll(() => removeScratch(repo));

  it("selects a changed statement's users' suites and the module's own checks, with no full gate", () => {
    const r = targets(base.replace('SELECT COUNT(*) AS n FROM widgets', 'SELECT COUNT(*) AS n FROM widgets WHERE shown = 1'));
    expect(r.status).toBe(0);
    expect(r.tests).toContain(widgetSuite);
    expect(r.tests).toContain(lazyPrepare);
    expect(r.checks).toContain('bash scripts/ci/assert_conventions.sh');
    // An untouched statement's users, and a suite naming only `db`, are not reached.
    expect(r.tests).not.toContain(gadgetSuite);
    expect(r.tests).not.toContain('tests/integration/unrelated.test.ts');
    expect(r.notes).not.toContain(fullGate);
  });

  it('reaches the suites of files still using a statement the change removes', () => {
    // The removed lines sit below another statement, which owns the gap they
    // leave, so only the removed declaration itself names the statement.
    const r = targets(base.replace('\n  get findGadget() { return db.prepare(`\n    SELECT id FROM gadgets WHERE id = ?\n  `); },\n', '\n'));
    expect(r.tests).toContain(gadgetSuite);
    expect(r.notes).not.toContain(fullGate);
  });

  it('says so when a changed statement has no user, rather than deferring to the full gate', () => {
    const r = targets(base.replace('SELECT id FROM widgets', 'SELECT id, name FROM widgets'));
    expect(r.notes).toContain(`${dbFile}: widgets.listWidgets has no user in src/`);
    expect(r.tests).toContain(lazyPrepare);
    expect(r.notes).not.toContain(fullGate);
  });

  it('passes over a comment between groups, which no test could see', () => {
    const r = targets(base.replace('// Widgets on display.', '// Widgets on public display.'));
    expect(r.notes).not.toContain(fullGate);
  });

  // Each change below also touches a statement, so only the unowned part
  // decides that the full gate is needed.
  const statementChanged = base.replace('FROM gadgets WHERE id = ?', 'FROM gadgets WHERE id = ? AND live = 1');

  it.each([
    ['the transaction helper every service shares', 'return work();', 'return work() as T;'],
    ['an import', "from './openDatabase';", "from './openDb';"],
    ['the connection', 'export const db = openDatabase();', 'export const db = openDatabase(true);'],
    // Its gap sits on the closing line of the group above, which that group owns.
    ['a module-level line removed from just below a group', 'const WIDGET_LIMIT = 10;\n', ''],
    ['a renamed group, whose users still name the old one', 'export const widgets = {', 'export const shownWidgets = {'],
  ])('defers %s to the canary sweeps and the full gate', (_what, from, to) => {
    const r = targets(statementChanged.replace(from, to));
    expect(r.tests).toContain(gadgetSuite);
    for (const f of CANARY) expect(r.tests, f).toContain(f);
    expect(r.notes).toContain(fullGate);
  });

  it('defers to the full gate when a changed statement is used by another high-fan-out file', () => {
    // Middleware, which most of the suite passes through. It exists only in
    // this case: like every importer it names `db` in its import path, which
    // would let the connection case pass without the rule that decides it.
    const middleware = join(repo, 'src/middleware/session.ts');
    writeFileSync(middleware, "import { sessions } from '../db/db';\nsessions.findSession.get();\n");
    try {
      const changed = base.replace('FROM sessions WHERE id = ?', 'FROM sessions WHERE id = ? AND live = 1');
      expect(targets(changed).notes).toContain(fullGate);
    } finally {
      rmSync(middleware);
    }
  });

  it('defers to the full gate when the module has no change to read', () => {
    const r = targets(base);
    for (const f of CANARY) expect(r.tests, f).toContain(f);
    expect(r.tests).toContain(lazyPrepare);
    expect(r.tests).not.toContain('tests/integration/unrelated.test.ts');
    expect(r.notes).toContain(fullGate);
  });
});

describe('test-targets.sh — a database or service change measures only the pages it reaches', () => {
  // The rendered-style check costs one page per view, so a selection that
  // follows every importer of a service measures over a hundred pages for a
  // change to one public read, and the per-change loop costs a full run.
  const repo = createScratchDir('test-targets-views');
  const dbFile = 'src/db/db.ts';
  const newsFile = 'src/services/newsService.ts';
  const dbBase = [
    "import { openDatabase } from './openDatabase';",
    '',
    'export const db = openDatabase();',
    '',
    'const PUBLIC_NEWS_SELECT = `',
    '    SELECT n.id, n.title',
    '    FROM news_items AS n`;',
    '',
    'const MEMBER_COLUMNS = `id, name`;',
    'registerFragment(MEMBER_COLUMNS);',
    '',
    'export const newsItems = {',
    '  get listPublic() { return db.prepare(`',
    '    ${PUBLIC_NEWS_SELECT}',
    '    WHERE n.is_public = 1',
    '  `); },',
    '',
    '  get countAll() { return db.prepare(`',
    '    SELECT COUNT(*) AS n FROM news_items',
    '  `); },',
    '};',
    '',
    'export const members = {',
    '  get listMembers() { return db.prepare(`',
    '    SELECT ${MEMBER_COLUMNS} FROM members',
    '  `); },',
    '};',
    '',
  ].join('\n');
  const newsBase = [
    "import { newsItems } from '../db/db';",
    '',
    'export const newsService = {',
    '  getNewsPage() {',
    '    return newsItems.listPublic.all();',
    '  },',
    '',
    '  emitItem(id: string) {',
    '    return newsItems.countAll.get(id);',
    '  },',
    '};',
    '',
  ].join('\n');
  const files: Record<string, string> = {
    [dbFile]: dbBase,
    [newsFile]: newsBase,
    // Imports the news service only to emit items, never for the public read.
    'src/services/eventService.ts': [
      "import { newsService } from './newsService';",
      '',
      'export const eventService = {',
      '  publish(id: string) {',
      '    newsService.emitItem(id);',
      '  },',
      '};',
      '',
    ].join('\n'),
    'src/services/memberService.ts': [
      "import { members } from '../db/db';",
      '',
      'export const memberService = {',
      '  listMembersPage() {',
      '    return members.listMembers.all();',
      '  },',
      '};',
      '',
    ].join('\n'),
    'src/controllers/newsController.ts': [
      "import { newsService } from '../services/newsService';",
      'export const newsController = {',
      "  index(_req, res) { res.render('news/index', newsService.getNewsPage()); },",
      '};',
      '',
    ].join('\n'),
    'src/controllers/homeController.ts': [
      "import { newsService } from '../services/newsService';",
      'export const homeController = {',
      "  home(_req, res) { res.render('public/home', { news: newsService.getNewsPage() }); },",
      '};',
      '',
    ].join('\n'),
    'src/controllers/eventController.ts': [
      "import { eventService } from '../services/eventService';",
      'export const eventController = {',
      "  index(_req, res) { eventService.publish('x'); res.render('events/index', {}); },",
      '};',
      '',
    ].join('\n'),
    'src/controllers/adminMemberController.ts': [
      "import { memberService } from '../services/memberService';",
      'export const adminMemberController = {',
      "  index(_req, res) { res.render('admin/members/index', memberService.listMembersPage()); },",
      '};',
      '',
    ].join('\n'),
    'src/views/news/index.hbs': '<h1>News</h1>\n',
    'src/views/public/home.hbs': '<h1>Home</h1>\n',
    'src/views/events/index.hbs': '<h1>Events</h1>\n',
    'src/views/admin/members/index.hbs': '<h1>Members</h1>\n',
  };
  const git = (...a: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], {
      cwd: repo,
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
  const targets = (path: string, content: string) => {
    writeFileSync(join(repo, path), content);
    try {
      return run([path], join(repo, 'scripts/test-targets.sh'), repo);
    } finally {
      writeFileSync(join(repo, path), files[path]);
    }
  };
  const measured = (checks: string[]) =>
    (checks.find((c) => c.startsWith('RENDERED_STYLE_VIEWS=')) ?? '')
      .replace(/^RENDERED_STYLE_VIEWS=/, '')
      .replace(/ npm run test:rendered-style$/, '')
      .split(',')
      .filter(Boolean);
  const fullGate = `${dbFile} is high fan-out; the full gate is needed at session end`;

  beforeAll(() => {
    for (const d of ['scripts', 'src/db', 'src/services', 'src/controllers', 'src/views/news', 'src/views/public', 'src/views/events', 'src/views/admin/members', 'tests/integration']) {
      mkdirSync(join(repo, d), { recursive: true });
    }
    copyFileSync(SCRIPT, join(repo, 'scripts/test-targets.sh'));
    for (const [f, c] of Object.entries(files)) writeFileSync(join(repo, f), c);
    for (const f of CANARY) writeFileSync(join(repo, f), '// sweep\n');
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '.').status).toBe(0);
    expect(git('commit', '-qm', 'base').status).toBe(0);
  });
  afterAll(() => removeScratch(repo));

  // Defect caught: a change to a private SQL fragment of the database module
  // is treated as unowned, so no page is measured at all, while the pages
  // showing the read it feeds can break; and once it is attributed, following
  // every importer of the service measures pages that never show that read.
  it('measures the pages showing a read whose SQL fragment changed, and no other page', () => {
    const r = targets(dbFile, dbBase.replace('SELECT n.id, n.title', 'SELECT n.id, n.title, n.body'));
    expect(r.status).toBe(0);
    expect(measured(r.checks).sort()).toEqual(['news/index', 'public/home']);
    expect(r.notes).not.toContain(fullGate);
  });

  // Defect caught: a change inside one service method measures the pages of
  // every service importing the service for another reason, the six-minute run
  // a one-method change was costing.
  it("measures only the pages a service's changed method reaches", () => {
    const r = targets(newsFile, newsBase.replace('listPublic.all();', 'listPublic.all().slice(0, 10);'));
    expect(measured(r.checks).sort()).toEqual(['news/index', 'public/home']);
  });

  // Defect caught: a hunk the narrowing cannot attribute is dropped, so the
  // pages and suites it reaches are never checked; it must fall back to the
  // broad selection, never to fewer pages.
  it('falls back to the broad selection for a change it cannot attribute, keeping what it could', () => {
    // The fragment is also handed to module-level code, which no statement owns.
    const db = targets(dbFile, dbBase.replace('`id, name`', '`id, name, slug`'));
    expect(measured(db.checks)).toContain('admin/members/index');
    for (const f of CANARY) expect(db.tests, f).toContain(f);
    expect(db.notes).toContain(fullGate);
    // A method changes too, so only the import, which belongs to no method,
    // decides that every importer's pages are measured.
    const svc = targets(
      newsFile,
      newsBase.replace('{ newsItems }', '{ newsItems, members }').replace('listPublic.all();', 'listPublic.all().slice(0, 10);'),
    );
    expect(measured(svc.checks).sort()).toEqual(['events/index', 'news/index', 'public/home']);
  });
});

describe('test-targets.sh — a test asset reaches the tests loading it by name', () => {
  // Defect caught: a changed or deleted upload fixture under the testkit is
  // treated as shared code, so the browser spec uploading it is never run and
  // the change is sent to the full gate instead.
  it('runs the browser spec naming the asset, with no full-gate note', () => {
    const asset = 'src/testkit/assets/chinlone_clip.mp4';
    const r = run([asset]);
    expect(e2eCheck(r.checks)).toContain('tests/e2e/click-through.spec.ts');
    // No suite names the asset but this one, so the app-wide sweeps would be noise.
    for (const f of CANARY) expect(r.tests, f).not.toContain(f);
    expect(r.notes).not.toContain(`${asset} is high fan-out; the full gate is needed at session end`);
  });
});

describe('test-targets.sh — a stylesheet change measures only the pages it reaches', () => {
  const repo = createScratchDir('test-targets-css');
  const cssFile = 'src/public/css/style.css';
  const css = [
    ':root { --gap: 8px; }',
    '@font-face { font-family: "Site"; src: url("a.woff2"); }',
    'hr { border: 0; }',
    '.site-nav { color: red; }',
    '/* Tiles sit on the .news-list page. */',
    '.news-list {',
    '  margin: 0;',
    '}',
    '.news-list .btn { color: red; }',
    '.event-card { margin: 0; }',
    '.score-badge { margin: 0; }',
    '.level--gold { margin: 0; }',
    '.picker-row { margin: 0; }',
    ':is(.news-list, .event-table) > li { margin: 0; }',
    ':is(.news-list, li) > em { margin: 0; }',
    'p a:not(.event-table) { margin: 0; }',
    '.used-nowhere { margin: 0; }',
    '.catalog-note { margin: 0; }',
    '@media (max-width: 480px) {',
    '  .event-table { margin: 0; }',
    '  .event-table td { margin: 0; }',
    '}',
    '@keyframes spin { from { opacity: 0; } }',
    '',
  ].join('\n');
  const files: Record<string, string> = {
    [cssFile]: css,
    'src/views/layouts/main.hbs': '<nav class="site-nav">{{> crumbs}}</nav>{{{body}}}\n',
    'src/views/partials/crumbs.hbs': '<ol></ol>\n',
    'src/views/partials/event-card.hbs': '<div class="event-card"></div>\n',
    'src/views/news/index.hbs': '<ul class="news-list"><a class="btn">x</a></ul>\n',
    'src/views/events/detail.hbs': '{{> event-card}}<a class="btn">x</a><b class="level--{{level}}"></b>\n',
    'src/views/events/results.hbs': '<table class="event-table"></table>\n',
    'src/views/members/picker.hbs': '<script src="{{{asset \'js/picker.js\'}}}"></script>\n',
    'src/public/js/picker.js': "row.className = 'picker-row';\n",
    'src/services/scoreService.ts': "export const badge = () => '<i class=\"score-badge\"></i>';\n",
    'src/controllers/scoreController.ts': "import { badge } from '../services/scoreService';\nres.render('events/results', { badge });\n",
    'src/content/catalog.ts': "export const NOTE = '<i class=\"catalog-note\"></i>';\n",
    'tests/unit/a.txt': '',
    'tests/integration/a.txt': '',
  };
  const WHOLE = 'npm run test:rendered-style';
  const only = (...views: string[]) => [`RENDERED_STYLE_VIEWS=${views.join(',')} ${WHOLE}`];
  /** The style check asked for once `from` in the stylesheet reads `to`. */
  const styleCheck = (from: string, to: string) => {
    expect(css.split(from), `"${from}" must occur once`).toHaveLength(2);
    writeFileSync(join(repo, cssFile), css.replace(from, to));
    const r = run([cssFile], join(repo, 'scripts/test-targets.sh'), repo);
    expect(r.status, r.stderr).toBe(0);
    return r.checks.filter((c) => c.endsWith(WHOLE));
  };

  beforeAll(() => {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, f)), { recursive: true });
      writeFileSync(join(repo, f), c);
    }
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    copyFileSync(SCRIPT, join(repo, 'scripts/test-targets.sh'));
    const git = (...a: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, encoding: 'utf8', ...SPAWN_GUARD });
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '.').status).toBe(0);
    expect(git('commit', '-qm', 'base').status).toBe(0);
  });
  afterAll(() => removeScratch(repo));

  // Defect caught: an edit to one page's style measures the whole site, and every
  // session making one waits for a run that proves nothing more.
  it('measures the pages using the class, wherever the class is written', () => {
    expect(styleCheck('  margin: 0;\n}\n.news-list .btn', '  margin: 1px;\n}\n.news-list .btn'), 'a page template').toEqual(only('news/index'));
    expect(styleCheck('.event-card { margin: 0', '.event-card { margin: 1px'), 'a partial').toEqual(only('events/detail'));
    expect(styleCheck('.score-badge { margin: 0', '.score-badge { margin: 1px'), 'a service').toEqual(only('events/results'));
    expect(styleCheck('.level--gold { margin: 0', '.level--gold { margin: 1px'), 'a name built from data').toEqual(only('events/detail'));
    expect(styleCheck('.picker-row { margin: 0', '.picker-row { margin: 1px'), 'a browser script').toEqual(only('members/picker'));
  });

  // Defect caught: a selector is read wrongly, so a page it styles is left out of
  // the run and its broken layout reports a pass.
  it('reads what a selector needs: every name, any alternative, and nothing it excludes', () => {
    expect(styleCheck('.news-list .btn { color: red', '.news-list .btn { color: blue'), 'the rarer of two names').toEqual(only('news/index'));
    expect(styleCheck('.event-table) > li { margin: 0', '.event-table) > li { margin: 1px'), 'alternatives').toEqual(only('events/results', 'news/index'));
    expect(styleCheck('li) > em { margin: 0', 'li) > em { margin: 1px'), 'an alternative with no name').toEqual([WHOLE]);
    expect(styleCheck('a:not(.event-table) { margin: 0', 'a:not(.event-table) { margin: 1px'), 'an excluded name').toEqual([WHOLE]);
    expect(styleCheck('.event-card { margin: 0', '.event-card,\n.news-list { margin: 1px'), 'a list').toEqual(only('events/detail', 'news/index'));
  });

  // Defect caught: taking a rule away, or changing the width it applies at,
  // changes a page nobody then measures.
  it('follows a removed rule, a renamed selector and a changed screen width', () => {
    expect(styleCheck('.event-card { margin: 0; }\n', ''), 'removed').toEqual(only('events/detail'));
    expect(styleCheck('.event-card {', '.news-list li {'), 'renamed').toEqual(only('events/detail', 'news/index'));
    expect(styleCheck('(max-width: 480px)', '(max-width: 640px)'), 'width').toEqual(only('events/results'));
  });

  // Defect caught: rewording a comment costs a browser run.
  it('measures nothing for a comment or a blank line', () => {
    expect(styleCheck('/* Tiles sit on the .news-list page. */', '/* Tiles, .event-card\n   among them. */\n')).toEqual([]);
  });

  // Defect caught: a change every page shows is measured on a few pages, or on
  // none, and the rest of the site breaks unseen.
  it('measures the whole site for a change that reaches every page or cannot be placed', () => {
    const wide: Array<[string, string, string]> = [
      ['a root token', '--gap: 8px', '--gap: 9px'],
      ['a font', 'a.woff2', 'b.woff2'],
      ['a bare element', 'hr { border: 0', 'hr { border: 1px'],
      ['a name in the layout', '.site-nav { color: red', '.site-nav { color: blue'],
      ['an animation', 'from { opacity: 0', 'from { opacity: 1'],
      ['a name used nowhere', '.used-nowhere { margin: 0', '.used-nowhere { margin: 1px'],
      ['a name in a module not followed', '.catalog-note { margin: 0', '.catalog-note { margin: 1px'],
      ['rules let out of their screen width by its closing line',
        '  .event-table { margin: 0; }\n  .event-table td { margin: 0; }\n}\n',
        '}\n  .event-table { margin: 0; }\n  .event-table td { margin: 0; }\n'],
    ];
    for (const [what, from, to] of wide) expect(styleCheck(from, to), what).toEqual([WHOLE]);
    writeFileSync(join(repo, cssFile), css);
    expect(run([cssFile], join(repo, 'scripts/test-targets.sh'), repo).checks, 'no change to read').toContain(WHOLE);
  });
});

describe('test-targets.sh — reading the working tree', () => {
  const repo = createScratchDir('test-targets-repo');
  afterAll(() => removeScratch(repo));

  it('maps modified and untracked files when given no paths', () => {
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(join(repo, 'tests/integration'), { recursive: true });
    copyFileSync(SCRIPT, join(repo, 'scripts/test-targets.sh'));
    writeFileSync(join(repo, 'scripts/foo-bar.sh'), 'echo one\n');
    writeFileSync(join(repo, 'tests/integration/fooBar.script.test.ts'), '// companion\n');
    const git = (...a: string[]) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], {
        cwd: repo,
        encoding: 'utf8',
        ...SPAWN_GUARD,
      });
    expect(git('init', '-q').status).toBe(0);
    expect(git('add', '.').status).toBe(0);
    expect(git('commit', '-qm', 'base').status).toBe(0);

    appendFileSync(join(repo, 'scripts/foo-bar.sh'), 'echo two\n');
    writeFileSync(join(repo, 'scripts/brand-new.sh'), 'echo new\n');

    const r = run([], join(repo, 'scripts/test-targets.sh'), repo);
    expect(r.status).toBe(0);
    expect(r.tests).toEqual(['tests/integration/fooBar.script.test.ts']);
    expect(r.notes).toContain('no tests found for scripts/brand-new.sh; name its suites by hand');
  });
});
