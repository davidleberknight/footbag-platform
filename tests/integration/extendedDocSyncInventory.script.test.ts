/**
 * Extended doc sync inventory: the deterministic half of the drift audit. It must put
 * every source about one service in one slice so a reader sees them together, rank the
 * slices so what must be correct at go-live is read first, read again only what changed,
 * and find the mechanical drift exactly (and only that).
 *
 * Each case drives the script against a throwaway repository it builds, with the
 * canonical document paths pointed at fixture files through the script's environment
 * seam.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = resolve(__dirname, '../..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'extended-doc-sync-inventory.ts');
// The project's own tsx binary, never npx, so the run cannot depend on the network.
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

const SEAM = {
  EXTENDED_DOC_SYNC_STORIES_DOC: 'stories.md',
  EXTENDED_DOC_SYNC_JOBS_DOC: 'jobs.md',
  EXTENDED_DOC_SYNC_DECISIONS_DOC: 'decisions.md',
  EXTENDED_DOC_SYNC_DATA_MODEL_DOC: 'model.md',
  EXTENDED_DOC_SYNC_GOVERNANCE_DOC: 'governance.md',
  EXTENDED_DOC_SYNC_GLOSSARY_DOC: 'glossary.md',
  EXTENDED_DOC_SYNC_SCHEMA: 'schema.sql',
  EXTENDED_DOC_SYNC_CANONICAL: 'guide.md',
  EXTENDED_DOC_SYNC_GATES: 'scripts/ok.sh,scripts/bad.sh',
};

const GUIDE = [
  '# Guide',
  '',
  'Last updated: today.',
  '',
  'See [the model](model.md#no-such-heading) and [the job](jobs.md#sys_do_thing).',
  'Code lives in `src/gone.ts` and `src/app`; the story is V_Browse_Things, not V_Ghost_Story;',
  'the plan file is GO_LIVE_PLAN.',
  '',
  '## Second',
  '',
  'Handled per §4 for now.',
  '',
].join('\n');

let scratch = '';
let repo = '';

function write(rel: string, body: string): void {
  const abs = join(repo, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body);
}

function git(...args: string[]): void {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', ...SPAWN_GUARD });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

function run(args: string[]) {
  const r = spawnSync(TSX, [SCRIPT, ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, ...SEAM }, ...SPAWN_GUARD,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

interface SliceOut { id: string; tier: string; writePath: boolean; stale: boolean; units: string[] }

function inventory(name: string, extra: string[] = []) {
  const out = join(scratch, `${name}.json`);
  const r = run(['--inventory', '--out', out, ...extra]);
  expect(r.status, r.stderr).toBe(0);
  const inv = JSON.parse(readFileSync(out, 'utf8'));
  return { ...inv, slice: (id: string): SliceOut => inv.slices.find((s: SliceOut) => s.id === id) };
}

// An approved scope covering every slice, for cases about something other than the scope.
const ALL_SCOPE = { slices: ['service:', 'dir:', 'doc:', 'stories:'] };

function recordRun(name: string, from: string, results: object): string {
  const ledger = join(scratch, `${name}-ledger.json`);
  try {
    readFileSync(ledger);
  } catch {
    writeFileSync(ledger, JSON.stringify({ scope: ALL_SCOPE }));
  }
  const res = join(scratch, `${name}-results.json`);
  writeFileSync(res, JSON.stringify(results));
  const r = run(['--record', '--results', res, '--ledger', ledger, '--from', join(scratch, `${from}.json`)]);
  expect(r.status, r.stderr).toBe(0);
  return ledger;
}

beforeAll(() => {
  scratch = createScratchDir('extended-doc-sync-inventory');
  repo = join(scratch, 'repo');
  mkdirSync(repo, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgsign', 'false');

  // A story a route serves, one marked for a later release, and one no route serves.
  write('stories.md', [
    '# Stories', '', '### V_Browse_Things', '', 'Visitors browse things.', '',
    '### M_Trade_Things', '', '<< V2 SCOPE >> Members trade things.', '',
    '### V_Read_Rules', '', 'Visitors read the rules.', '',
  ].join('\n'));
  write('jobs.md', '# Jobs\n\n### SYS_Do_Thing\n\nDoes the thing.\n');
  write('decisions.md', '# Decisions\n\n## 1.1 Things Are Rows\n\nThe `thingService` owns every thing.\n\n## 1.2 Plain Pages\n\nPages work without scripts.\n');
  write('model.md', '# Model\n\n### 4.1 Things\n\nThe `things` table.\n');
  // Both entry forms the real glossary uses.
  write('glossary.md', '**Thing:** a row.\n**Gizmo**: a part.\n');
  write('schema.sql', 'CREATE TABLE things (\n  thing_name TEXT\n);\nCREATE TABLE orphans (\n  orphan_code TEXT\n);\n');
  // One quantity restated with two values, one restated consistently, and the forms a
  // careless check would misread: a range, and an amount in another clause.
  write('costs-a.md', '# Costs A\n\nA Thing instance ($5/month).\nA Thing in bulk costs $6-9.\n');
  write('costs-b.md', '# Costs B\n\nEach Thing ($7/month) and a Gizmo for $3/month.\nA Thing, and separately $8/month for hosting.\n');
  write('costs-c.md', '# Costs C\n\n- Gizmo: $3.00\n');
  write('src/read.ts', "export const q = 'SELECT thing_name FROM things';\n");
  write('src/ops.ts', '// Recovery steps are in AWS_OPERATIONS.md.\nexport const ops = 1;\n');
  write('src/config.ts', "// The one mode switch.\nexport const mode = process.env.FOOTBAG_THING_MODE;\n");
  write('notes.md', '# Notes\n\nRotation is in AWS_OPERATIONS.md (private GitHub repo).\n');
  // Addresses and settings a document names, each beside one the code does have.
  write('addresses.md', [
    '# Addresses', '',
    'Browse `/things/abc` or `GET /things`; the old `/things/archive/x` is gone.',
    'Host paths such as `/etc/hosts` and `/dev/null` are not site addresses; `/things/<key>` is a placeholder.',
    'Set `FOOTBAG_THING_MODE`, not `FOOTBAG_GONE_FLAG`.', '',
  ].join('\n'));
  write('tests/orphan.test.ts', "// Reads orphan_code only to check the fixture.\nexport const t = 'orphan_code';\n");
  write('tests/fixtures/crawl/routeStories.ts', "export const R = {\n  'GET /things': { stories: ['V_Browse_Things'] },\n};\n");

  // What production runs: the server reaches the router, the controller, the service and
  // its statement group. The second service nothing imports.
  write('src/server.ts', "import './app';\n");
  write('src/app.ts', [
    '// Builds the application from its routers.',
    "import { publicRouter } from './routes/publicRoutes';",
    'export function buildThing() { return publicRouter; }', '',
  ].join('\n'));
  write('src/routes/publicRoutes.ts', [
    "import { thingController } from '../controllers/thingController';",
    'export const publicRouter = { get: (..._a: unknown[]) => undefined };',
    "publicRouter.get('/things',      thingController.index);",
    "publicRouter.get('/things/:key', thingController.byKey);", '',
  ].join('\n'));
  write('src/controllers/thingController.ts', [
    '// Shows things to visitors.',
    "import { thingService } from '../services/thingService';",
    "export const thingController = { index: (res: { render: (v: string) => void }) => res.render('things/index'), byKey: () => thingService };", '',
  ].join('\n'));
  write('src/views/things/index.hbs', '{{!-- Lists every thing. --}}\n<ul></ul>\n');
  write('src/services/thingService.ts', [
    '/**', ' * Owns things: creates and lists them.', ' */',
    "import { things } from '../db/db';",
    'export const thingService = { list: () => things };', '',
  ].join('\n'));
  write('src/db/db.ts', [
    '/** Opens the database and prepares every statement group. */',
    'export const things = {',
    '  // Adds a thing.',
    "  insert: 'INSERT INTO things (thing_name) VALUES (?)',",
    '};',
    'export const orphans = {',
    '  // Lists orphans.',
    "  list: 'SELECT * FROM orphans',",
    '};', '',
  ].join('\n'));
  write('src/services/ghostService.ts', '/**\n * Owns ghosts.\n */\nexport const ghostService = {};\n');

  // The private checkout lives outside this repository and is reached through a link
  // this repository ignores, as the real one is.
  const privy = join(scratch, 'private');
  mkdirSync(privy, { recursive: true });
  const pgit = (...args: string[]): void => {
    const r = spawnSync('git', args, { cwd: privy, encoding: 'utf8', ...SPAWN_GUARD });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  pgit('init', '-q');
  // The operations document the audit reads, naming itself bare as the real one does.
  // Its section locators in the forms a private document may not use, beside their titled
  // forms, and the script commands a runbook gives.
  writeFileSync(join(privy, 'AWS_OPERATIONS.md'), [
    '# Operations',
    '',
    'The Thing ($9/month). See AWS_OPERATIONS.md below.',
    'Journal logs (§6.5 covers the common commands).',
    'Journal logs (§6.6 Reading the journal).',
    'Apply the §4.7 update first.',
    'Recover the host using §4.8 first.',
    'Deploy with `scripts/deploy.sh --target staging --verbose --bogus`.',
    '',
    '```',
    'bash scripts/as-wrapper.sh --account me \\',
    '  ./other.sh --anything',
    'bash scripts/nope.sh --target staging',
    '```',
    '',
  ].join('\n'));
  writeFileSync(join(privy, 'WALK.md'), '# Walk position\n');
  writeFileSync(join(privy, '.gitignore'), 'WALK.md\n');
  // A tracked plan and archived history: work records, not descriptions of the system.
  writeFileSync(join(privy, 'PLAN.md'), '# Plan\n\nThe Thing ($12/month).\n');
  mkdirSync(join(privy, 'archive'), { recursive: true });
  writeFileSync(join(privy, 'archive', 'OLD.md'), '# Old plan\n\nThe Thing ($11/month).\n');
  pgit('add', 'AWS_OPERATIONS.md', 'PLAN.md', '.gitignore', 'archive/OLD.md');
  pgit('-c', 'user.email=f@example.com', '-c', 'user.name=F', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'p');
  symlinkSync(privy, join(repo, 'privy'));
  write('.gitignore', 'privy\n');
  write('guide.md', GUIDE);
  // Section locators in the parenthetical and inline forms, each beside its titled form.
  write('locators.md', [
    '# Locators',
    '',
    'Journal logs (§6.5 covers the common commands).',
    'Journal logs (§6.6 Reading the journal).',
    'Apply the §4.7 update first.',
    'Apply the §4.8 `restart` step first.',
    '',
  ].join('\n'));
  write('src/plain.ts', 'export const plain = 2;\n');
  write('src/long.ts', [
    '/**',
    ' * Counts things.',
    ' */',
    '',
    'export function countThings() {',
    '  const unseenBody = 1;',
    '  const alsoUnseen = 2;',
    '  // Every thing counts once.',
    '  return unseenBody + alsoUnseen;',
    '}',
    '',
  ].join('\n'));
  write('scripts/ok.sh', 'exit 0\n');
  write('scripts/bad.sh', 'echo "catalogue drift: things.removed"\nexit 1\n');
  // A flag the script parses itself, one a helper it names parses, and a wrapper.
  write('scripts/deploy.sh', 'source "$DIR/lib/flags.sh"\ncase "$1" in --target) ;; esac\n');
  write('scripts/lib/flags.sh', 'case "$1" in --verbose) ;; esac\n');
  write('scripts/as-wrapper.sh', 'case "$1" in --account) ;; esac\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
});

afterAll(() => removeScratch(scratch));

describe('extended-doc-sync-inventory: slices', () => {
  it('puts a service with its controller, template, statement group, story, data-model and decision sections in one slice', () => {
    // A reader handed a service without the story it serves or the table section it
    // writes cannot see the two disagree, which is the drift the audit exists to find.
    const inv = inventory('slices');
    const thing = inv.slice('service:thingService');
    expect(thing.units).toEqual(expect.arrayContaining([
      'comments:src/services/thingService.ts', 'comments:src/controllers/thingController.ts',
      'comments:src/views/things/index.hbs', 'comments:src/db/db.ts#2',
      'doc:stories.md#3', 'doc:model.md#3', 'doc:decisions.md#3',
    ]));
    // The statement group it does not import, and the decision that does not name it, stay out.
    expect(thing.units).not.toContain('comments:src/db/db.ts#6');
    expect(thing.units).not.toContain('doc:decisions.md#7');
    // Its statement group inserts, so it is read among the write paths first.
    expect(thing.writePath).toBe(true);
    // Every unit is read once: no unit sits in two slices.
    const all = inv.slices.flatMap((s: SliceOut) => s.units);
    expect(new Set(all).size).toBe(all.length);
  });

  it('writes a selected slice as one numbered text: doc sections whole, and only comments with the code line each describes', () => {
    // A reader that opens whole source files reads every line of code to find a few
    // comments; one missing a comment or a section line leaves a claim unread.
    const inv = inventory('texts', ['--slice', 'service:thingService,dir:src']);
    const text = (id: string): string => readFileSync(inv.read.find((r: { id: string }) => r.id === id).textPath, 'utf8');
    expect(text('service:thingService')).toContain('=== doc:stories.md#3 ===\n3: ### V_Browse_Things\n4: \n5: Visitors browse things.');
    expect(text('service:thingService')).toContain('=== comments:src/db/db.ts#2 ===\n3:   // Adds a thing.\n4:   insert:');
    expect(text('service:thingService')).not.toContain('Lists orphans');
    expect(text('dir:src')).toContain(
      '=== comments:src/long.ts ===\n1: /**\n2:  * Counts things.\n3:  */\n5: export function countThings() {\n' +
      '...\n8:   // Every thing counts once.\n9:   return unseenBody + alsoUnseen;',
    );
    expect(text('dir:src')).not.toContain('const unseenBody');
  });

  it('ranks a service production reaches and the design documents for go-live, and a service nothing reaches and a later-release story after it', () => {
    // A go-live pass that read an unreachable service or a deferred story first would
    // spend its budget on what launch does not depend on; one that ranked the live
    // service late would leave launch-critical drift unread.
    const inv = inventory('tiers');
    expect(inv.slice('service:thingService').tier).toBe('A');
    expect(inv.slice('service:ghostService').tier).toBe('B');
    expect(inv.slice('stories:deferred').tier).toBe('B');
    expect(inv.slice('stories:deferred').units).toEqual(['doc:stories.md#7']);
    // A design section no service claims is still read before launch; another document is not.
    expect(inv.slice('doc:stories.md').tier).toBe('A');
    expect(inv.slice('doc:stories.md').units).toContain('doc:stories.md#11');
    expect(inv.slice('doc:notes.md').tier).toBe('B');
    // Tier A is read first, write paths at its head.
    const order = inv.slices.map((s: SliceOut) => s.id);
    expect(order[0]).toBe('service:thingService');
    expect(order.indexOf('service:ghostService')).toBeGreaterThan(order.indexOf('doc:stories.md'));
  });

  it('gives a new service its own slice with nothing to maintain', () => {
    // A grouping kept by hand goes stale with every new service, and the new one is never read.
    write('src/services/newService.ts', '/**\n * Owns new things.\n */\nexport const newService = {};\n');
    try {
      const inv = inventory('new-service');
      expect(inv.slice('service:newService').units).toEqual(['comments:src/services/newService.ts']);
    } finally {
      rmSync(join(repo, 'src/services/newService.ts'));
    }
  });
});

describe('extended-doc-sync-inventory: reading only what changed', () => {
  it('reads tier A until it is recorded, then tier B, and never reopens a slice already read when its source changes', () => {
    // Without this a rerun pays for the whole repository again, and every bug fix sends
    // its slice back to be read; the session making a change checks it itself.
    const first = inventory('first');
    expect(first.tier).toBe('A');
    expect(first.read.every((r: { tier: string }) => r.tier === 'A')).toBe(true);
    const ledger = recordRun('first', 'first', { findings: [], rulings: [{ id: 'r1' }] });

    const next = inventory('after-a', ['--ledger', ledger]);
    expect(next.tier).toBe('B');
    expect(next.read.map((r: { id: string }) => r.id)).toContain('service:ghostService');
    expect(next.priorRulings).toEqual([{ id: 'r1' }]);

    const before = readFileSync(join(repo, 'src/services/thingService.ts'), 'utf8');
    try {
      write('src/services/thingService.ts', before.replace('creates and lists', 'creates, lists and retires'));
      const changed = inventory('changed', ['--ledger', ledger]);
      expect(changed.tier).toBe('B');
      expect(changed.read.map((r: { id: string }) => r.id)).toContain('service:ghostService');
      expect(changed.read.map((r: { id: string }) => r.id)).not.toContain('service:thingService');
    } finally {
      write('src/services/thingService.ts', before);
    }
  });

  it('records only the slices a limited run read, so the rest are read next time', () => {
    // A run that read one slice and recorded every slice would mark the unread ones
    // checked, and their drift would never be looked at.
    const one = inventory('limited', ['--limit', '1']);
    expect(one.read.map((r: { id: string }) => r.id)).toEqual(['service:thingService']);
    const ledger = recordRun('limited', 'limited', { findings: [], rulings: [] });
    const after = inventory('after-limited', ['--ledger', ledger]);
    expect(after.slice('service:thingService').stale).toBe(false);
    expect(after.slice('doc:stories.md').stale).toBe(true);
    expect(after.read.map((r: { id: string }) => r.id)).toContain('doc:stories.md');
  });

  it('keeps open findings until a ruling carries them, and reports the position from the ledger', () => {
    // A finding dropped before it is ruled is never asked; one kept after its ruling is
    // asked twice; a position kept by hand drifts from what the ledger holds.
    inventory('status-run', ['--limit', '1']);
    const ledger = recordRun('status', 'status-run', {
      findings: [{ id: 'f1', severity: 'S1' }, { id: 'f2', severity: 'S2' }], rulings: [],
    });
    let saved = JSON.parse(readFileSync(ledger, 'utf8'));
    expect(saved.findings.map((f: { id: string }) => f.id)).toEqual(['f1', 'f2']);

    const st = run(['--status', '--ledger', ledger]);
    expect(st.status, st.stderr).toBe(0);
    expect(st.stdout).toMatch(/tier A: 1\/\d+ slices recorded/);
    // The next slices are the stale ones of tier A in reading order, the recorded one gone.
    expect(st.stdout).toContain('next: dir:src (');
    expect(st.stdout).not.toContain('next: service:thingService');
    expect(st.stdout).toContain('open findings: S1: 1');

    inventory('status-run-2', ['--ledger', ledger, '--limit', '1']);
    const res = join(scratch, 'status-2-results.json');
    writeFileSync(res, JSON.stringify({ findings: [], rulings: [{ id: 'f1', ruling: 'not drift' }] }));
    const r = run(['--record', '--results', res, '--ledger', ledger, '--from', join(scratch, 'status-run-2.json')]);
    expect(r.status, r.stderr).toBe(0);
    saved = JSON.parse(readFileSync(ledger, 'utf8'));
    expect(saved.findings.map((f: { id: string }) => f.id)).toEqual(['f2']);
    expect(Object.keys(saved.slices)).toHaveLength(2);
  });
});

describe('extended-doc-sync-inventory: the approved scope', () => {
  function scopedLedger(name: string, extra: object): string {
    const p = join(scratch, `${name}-ledger.json`);
    writeFileSync(p, JSON.stringify({ rulings: [], findings: [], ...extra }));
    return p;
  }

  it('reads only inside the approved scope, in its order, at most its count a run, and reports only its files\' findings', () => {
    // A session told "extended doc sync" with no scope would read whatever the tool ranks
    // first, which is not what the maintainer approved; a run past the count spends what was
    // never agreed; a finding outside the scope would be asked though no one approved it.
    const ledger = scopedLedger('scoped', { scope: { slices: ['doc:guide.md', 'doc:addresses.md'], perRun: 1 } });
    const first = inventory('scoped-1', ['--ledger', ledger]);
    expect(first.read.map((r: { id: string }) => r.id)).toEqual(['doc:guide.md']);
    const files = new Set(first.mechanical.map((f: { file: string }) => f.file));
    expect([...files].sort()).toEqual(['addresses.md', 'guide.md']);
    // The same findings exist outside the scope, and a run with no ledger still reports them.
    expect(inventory('unscoped').mechanical.some((f: { file: string }) => f.file === 'src/ops.ts')).toBe(true);
    expect(files.has('src/ops.ts')).toBe(false);

    recordRun('scoped', 'scoped-1', { findings: [], rulings: [] });
    const second = inventory('scoped-2', ['--ledger', ledger]);
    expect(second.read.map((r: { id: string }) => r.id)).toEqual(['doc:addresses.md']);
    // The record kept the maintainer's scope.
    expect(JSON.parse(readFileSync(ledger, 'utf8')).scope.perRun).toBe(1);
  });

  it('refuses a ledger with no scope, a slice outside it, and a run asking for more than its count', () => {
    // Each would let a session read what the maintainer never approved.
    const out = join(scratch, 'scope-refusals.json');
    const none = scopedLedger('no-scope', {});
    const scoped = scopedLedger('scope-guards', { scope: { slices: ['doc:guide.md', 'doc:addresses.md'], perRun: 1 } });
    const cases: Array<[string[], string]> = [
      [['--ledger', none], 'the ledger records no approved scope'],
      [['--ledger', scoped, '--slice', 'service:thingService'], 'slices outside the approved scope: service:thingService'],
      [['--ledger', scoped, '--limit', '2'], 'the approved scope allows 1 slice(s) a run'],
      [['--ledger', scoped, '--slice', 'doc:guide.md,doc:addresses.md'], 'the approved scope allows 1 slice(s) a run'],
    ];
    for (const [args, message] of cases) {
      const r = run(['--inventory', '--out', out, ...args]);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toContain(message);
    }
    // A named slice inside the scope, within the count, goes through.
    expect(inventory('scope-ok', ['--ledger', scoped, '--slice', 'doc:addresses.md']).read.map((r: { id: string }) => r.id))
      .toEqual(['doc:addresses.md']);
  });

  it('keeps parked findings out of the open list and reports the scope\'s position', () => {
    // A parked finding asked anyway pulls the session outside the scope; one lost on record
    // is never asked once the scope covers it.
    const ledger = scopedLedger('parked', {
      scope: { slices: ['doc:guide.md'], perRun: 1, ruling: 'runbooks first' },
      parked: [{ id: 'p1', severity: 'S1' }],
    });
    inventory('parked-run', ['--ledger', ledger]);
    recordRun('parked', 'parked-run', { findings: [{ id: 'f1', severity: 'S2' }], rulings: [] });
    const saved = JSON.parse(readFileSync(ledger, 'utf8'));
    expect(saved.parked.map((f: { id: string }) => f.id)).toEqual(['p1']);
    expect(saved.findings.map((f: { id: string }) => f.id)).toEqual(['f1']);
    const st = run(['--status', '--ledger', ledger]);
    expect(st.status, st.stderr).toBe(0);
    expect(st.stdout).toContain('approved scope: 1/1 slices recorded, 1 slice(s) a run; runbooks first');
    expect(st.stdout).toContain('parked findings, outside the scope and not asked: 1');
    expect(st.stdout).toContain('open findings: S2: 1');
    expect(st.stdout).not.toContain('open findings: S1');
  });
});

describe('extended-doc-sync-inventory: mechanical checks', () => {
  it('flags each mechanical drift and leaves its valid neighbour alone', () => {
    // Each pair names a real defect a reader would follow (a dead anchor, a missing
    // file, an unknown story) beside the valid form a careless check would also flag.
    const inv = inventory('mechanical');
    const details = inv.mechanical.map((f: { check: string; detail: string }) => `${f.check}: ${f.detail}`);
    const has = (s: string): boolean => details.some((d: string) => d.includes(s));
    expect(has('broken-anchor: no heading for #no-such-heading')).toBe(true);
    expect(has('#sys_do_thing')).toBe(false);
    expect(has('missing-path: path src/gone.ts does not exist')).toBe(true);
    expect(has('path src/app ')).toBe(false);
    expect(has('unknown-story-id: V_Ghost_Story')).toBe(true);
    expect(has('V_Browse_Things')).toBe(false);
    expect(has('GO_LIVE_PLAN')).toBe(false);
    expect(has('stale-token: "Last updated:"')).toBe(true);
    expect(has('bare-locator: "per §4"')).toBe(true);
    // A public document may keep a bracketed or "the §N" number beside a full sentence.
    expect(has('"(§6.5"')).toBe(false);
    expect(has('"the §4.7"')).toBe(false);
    expect(has('table orphans is never named')).toBe(true);
    expect(has('table things is never named')).toBe(false);
  });

  it('flags a site address no route serves, and leaves a served one, a placeholder and a host path alone', () => {
    // A story or runbook sending a reader to an address that moved lands them on the
    // not-found page; a file path read as an address would bury the real ones.
    const inv = inventory('routes');
    const hits = inv.mechanical.filter((f: { check: string }) => f.check === 'unknown-route').map((f: { detail: string }) => f.detail);
    expect(hits).toEqual(['/things/archive/x matches no served route']);
  });

  it('flags a setting a document names that no code or configuration has, and leaves one the code reads', () => {
    // An operator who sets a renamed variable changes nothing and believes the change made.
    const inv = inventory('identifiers');
    const hits = inv.mechanical.filter((f: { check: string }) => f.check === 'unknown-identifier').map((f: { detail: string }) => f.detail);
    expect(hits).toEqual(['FOOTBAG_GONE_FLAG appears in no code or configuration file']);
  });

  it('flags a quantity restated with two values, and only the values that belong to it', () => {
    // A price or retention period copied into several documents drifts when one copy is
    // updated, and a reader of the stale copy plans with the wrong number; a range, or an
    // amount in another clause, attributed to the term would raise a mismatch that is not one.
    const inv = inventory('quantities');
    const q = inv.mechanical.filter((f: { check: string }) => f.check === 'quantity-mismatch');
    expect(q.map((f: { detail: string }) => f.detail)).toEqual([
      'Thing (money) is stated as 5 at costs-a.md:3; 7 at costs-b.md:3',
    ]);
  });

  it('flags a private ops document named without the word private, and leaves a marked mention alone', () => {
    // A private runbook named bare reads as a file in this repository, and a reader goes
    // looking for a runbook that is not here.
    const inv = inventory('private-marks');
    const hits = inv.mechanical.filter((f: { check: string }) => f.check === 'unmarked-private-doc')
      .map((f: { file: string; line: number }) => `${f.file}:${f.line}`);
    expect(hits).toEqual(['src/ops.ts:1']);
  });

  it('flags a schema column no code outside the schema and tests names, and leaves a column code reads', () => {
    // A column nothing reads leaves its data-model entry describing nothing; a test naming
    // it is not use, or a dead column would pass because its own test mentions it.
    const inv = inventory('columns');
    const unread = inv.mechanical.filter((f: { check: string }) => f.check === 'column-unread')
      .map((f: { detail: string }) => f.detail);
    expect(unread).toEqual(['column orphan_code is named by no code outside the schema and tests']);
  });

  it('records a failing parity gate with its output and a passing one as passing', () => {
    // A failing gate dropped from the report hides drift a deterministic check had
    // already found.
    const inv = inventory('gates');
    const bad = inv.gates.find((g: { gate: string }) => g.gate === 'scripts/bad.sh');
    const ok = inv.gates.find((g: { gate: string }) => g.gate === 'scripts/ok.sh');
    expect(bad.status).toBe(1);
    expect(bad.tail).toContain('catalogue drift: things.removed');
    expect(ok.status).toBe(0);
  });
});

describe('extended-doc-sync-inventory: private documents', () => {
  it('reads the private go-live documents only when asked, before launch, nothing else there, and refuses a link that is not a checkout', () => {
    // An operations document describes this code and drifts from it; left out, it is never
    // compared. Its plans, working files and archive record work, not the system, and would
    // bury the real findings; a missing link reported as consistent would hide that
    // nothing was read.
    const without = inventory('no-private');
    expect(without.slices.some((s: SliceOut) => s.id.includes('privy/'))).toBe(false);
    const inv = inventory('with-private', ['--private-root', 'privy']);
    const priv = inv.slices.filter((s: SliceOut) => s.id.includes('privy/'));
    expect(priv.map((s: SliceOut) => s.id)).toEqual(['doc:privy/AWS_OPERATIONS.md']);
    expect(priv[0].tier).toBe('A');
    // Its quantities are compared with the public documents', and the file itself, which
    // is the private document, is not asked to call itself private.
    const q = inv.mechanical.find((f: { check: string }) => f.check === 'quantity-mismatch');
    expect(q.detail).toContain('9 at privy/AWS_OPERATIONS.md:3');
    expect(q.detail).not.toContain('12 at');
    expect(q.detail).not.toContain('11 at');
    expect(inv.mechanical.some((f: { check: string; file: string }) => f.check === 'unmarked-private-doc' && f.file.startsWith('privy/')))
      .toBe(false);
    // A private document cites sections by title only, so any section number with no title
    // is flagged there, in whatever words it sits, and the titled form beside it is not.
    const locators = inv.mechanical.filter((f: { check: string; file: string }) => f.check === 'bare-locator' && f.file.startsWith('privy/'))
      .map((f: { detail: string }) => f.detail);
    expect(locators).toEqual([
      '"§6.5" has no title beside it', '"§4.7" has no title beside it', '"§4.8" has no title beside it',
    ]);

    const refused = run(['--inventory', '--out', join(scratch, 'x.json'), '--private-root', 'nope']);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('--private-root nope is not a git checkout');
  });

  it('flags a script or flag a go-live document gives that the script lacks, and leaves flags the script, its helper or a wrapped command take', () => {
    // A cutover step run as written fails at the moment it is needed when its script was
    // renamed or its flag dropped.
    const inv = inventory('script-flags', ['--private-root', 'privy']);
    const hits = inv.mechanical.filter((f: { check: string }) => /script/.test(f.check))
      .map((f: { check: string; detail: string }) => `${f.check}: ${f.detail}`);
    expect(hits).toEqual([
      'unknown-script-flag: scripts/deploy.sh takes no --bogus',
      'missing-script: scripts/nope.sh does not exist',
    ]);
  });
});

describe('extended-doc-sync-inventory: argument guards', () => {
  it('refuses an unknown option, a mode missing its required file, a bad tier or limit, and an unknown or conflicting slice', () => {
    // A silently ignored flag would write nowhere or read the wrong ledger; a record
    // without its inventory would mark nothing read while the run believed it had.
    const out = join(scratch, 'guards.json');
    const cases: Array<[string[], string]> = [
      [['--inventory', '--nope'], "unknown option '--nope'"],
      [['--record', '--results', 'r.json', '--ledger', 'l.json'], '--record needs --from'],
      [['--inventory', '--out', out, '--tier', 'C'], "--tier must be A or B, not 'C'"],
      [['--inventory', '--out', out, '--limit', '0'], "--limit must be a positive whole number, not '0'"],
      [['--inventory', '--out', out, '--slice', 'service:ghostService', '--limit', '1'], '--slice cannot be given with --tier or --limit'],
      [['--inventory', '--out', out, '--slice', 'service:nobodyService'], 'slices not in the inventory: service:nobodyService'],
      [['--status', '--ledger', join(scratch, 'no-ledger.json')], 'no ledger at'],
    ];
    for (const [args, message] of cases) {
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toContain(message);
    }
    // The same flags in their valid form go through.
    const ok = inventory('guards-ok', ['--tier', 'B', '--limit', '1']);
    expect(ok.read).toHaveLength(1);
    expect(ok.read[0].tier).toBe('B');
  });
});

// A second throwaway repository holding one operations document cut into areas, the
// scripts, Terraform and configuration it names, and a design decision it cites.
describe('extended-doc-sync-inventory: areas and file units', () => {
  let ops = '';
  const PLAN = [
    '# Plan', '',
    'The cutover runs from the operator workstation.', '',
    '## Cutover', '',
    'Run `scripts/cut.sh --target production`.',
    'Feed it: `bash scripts/cut.sh --target production < ~/AWS/AWS_OPERATOR.txt`.',
    'Or `bash scripts/feed.sh < ~/AWS/AWS_OPERATOR.txt`.',
    'The `aws_s3_bucket.archive` bucket stays; `aws_s3_bucket.gone` is new.',
    'Keys live at `/footbag/production/secrets/api_key` and `/footbag/production/secrets/vanished_key`.',
    'This follows the "Things Are Rows" decision, not the "No Such Rule" decision.',
    'The guard.py check runs first; `scripts/old_loader.py` is retired.', '',
    '### Staging notes', '',
    'Staging only: `scripts/stage.sh`.', '',
    '## Rollback', '',
    'Use rollback.sh to restore. Terraform lives in `terraform/production`.', '',
    '## History', '',
    'Old text about `scripts/old.sh`.', '',
  ].join('\n');
  const SCOPE = {
    ruling: 'areas first',
    areas: [
      { id: 'area:1-cutover', title: 'Cutover', sections: ['plan.md#Plan', 'plan.md#Cutover'] },
      { id: 'area:2-rollback', title: 'Rollback', sections: ['plan.md#Rollback'] },
      { id: 'area:3-code', title: 'Code', sections: [], files: ['src/config'] },
    ],
    exclude: ['plan.md#Staging notes', 'plan.md#History'],
  };
  const AREA1_FILES = ['file:scripts/cut.sh', 'file:scripts/feed.sh', 'file:scripts/internal/cut-remote.sh', 'file:scripts/lib/guard.py'];

  function put(rel: string, body: string): void {
    const abs = join(ops, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  function runOps(args: string[]) {
    const r = spawnSync(TSX, [SCRIPT, ...args], { cwd: ops, encoding: 'utf8', env: { ...process.env, ...SEAM }, ...SPAWN_GUARD });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }
  function ok(args: string[]) {
    const r = runOps(args);
    expect(r.status, r.stderr).toBe(0);
    return r;
  }
  function setScope(name: string, scope: object): string {
    const ledger = join(scratch, `${name}-ledger.json`);
    const file = join(scratch, `${name}-scope.json`);
    writeFileSync(file, JSON.stringify(scope));
    ok(['--set-scope', '--scope', file, '--ledger', ledger]);
    return ledger;
  }
  function inv(name: string, args: string[]) {
    const out = join(scratch, `${name}.json`);
    ok(['--inventory', '--out', out, ...args]);
    return JSON.parse(readFileSync(out, 'utf8'));
  }
  function rec(ledger: string, from: string, results: object, extra: string[] = []): void {
    const res = join(scratch, `${from}-results.json`);
    writeFileSync(res, JSON.stringify(results));
    ok(['--record', '--results', res, '--ledger', ledger, '--from', join(scratch, `${from}.json`), ...extra]);
  }
  const readIds = (i: { read: Array<{ id: string; kind: string }> }): string[] => i.read.map((r) => `${r.kind} ${r.id}`);

  beforeAll(() => {
    ops = join(scratch, 'ops-repo');
    mkdirSync(ops, { recursive: true });
    const g = (...args: string[]): void => {
      const r = spawnSync('git', args, { cwd: ops, encoding: 'utf8', ...SPAWN_GUARD });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    };
    g('init', '-q');
    put('decisions.md', '# Decisions\n\n## 1.1 Things Are Rows\n\nEvery thing is a row.\n\n## 1.2 Plain Pages\n\nPages work without scripts.\n');
    put('plan.md', PLAN);
    put('scripts/cut.sh', [
      '#!/usr/bin/env bash',
      '# cut.sh',
      '#',
      '# Cuts production over. Flags: --target and --dry-run.',
      '# The work runs in scripts/internal/cut-remote.sh; scripts/missing.sh is gone.',
      'source "$DIR/lib/creds.sh"',
      'require_operator_credential footbag-production production',
      'case "$1" in --target) ;; esac',
      'python3 "$DIR/lib/guard.py"',
      'cat "$DIR/internal/cut-remote.sh"', '',
    ].join('\n'));
    put('scripts/lib/creds.sh', '# Reads the operator credential.\nrequire_operator_credential() { :; }\n');
    put('scripts/lib/guard.py', '# Refuses a rebuild over live data.\nprint("ok")\n');
    put('scripts/old_loader.py', '# Loads the retired data.\nprint(1)\n');
    put('scripts/internal/cut-remote.sh', '# Runs on the host.\necho remote\n');
    put('scripts/feed.sh', '# Takes the password on standard input.\nif [[ -t 0 ]]; then exit 1; fi\n');
    put('scripts/rollback.sh', '# Restores the last release.\necho back\n');
    put('scripts/stage.sh', '# Staging only.\necho stage\n');
    put('scripts/old.sh', '# Old.\necho old\n');
    put('terraform/production/main.tf', [
      '# The archive bucket and the API key parameter.',
      'resource "aws_s3_bucket" "archive" {',
      '}',
      'resource "aws_ssm_parameter" "api_key" {',
      '  name = "/footbag/production/secrets/api_key"',
      '}', '',
    ].join('\n'));
    put('src/config/env.ts', '// Reads the environment.\nexport const env = process.env;\n');
    put('src/config/limits.ts', '// Request limits.\nexport const limit = 5;\n');
    // Four files that pack into two reads only when the largest go first: 1,000, 1,000,
    // 1,500 and 1,500 lines of unit text, in path order.
    const body = (n: number): string => `${Array.from({ length: n }, (_, k) => `export const v${k} = ${k};`).join('\n')}\n`;
    put('src/big/a.ts', body(999));
    put('src/big/b.ts', body(999));
    put('src/big/c.ts', body(1499));
    put('src/big/d.ts', body(1499));
    g('add', '-A');
    g('-c', 'user.email=f@example.com', '-c', 'user.name=F', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'ops');
  });

  it('sets a scope only when every section of its documents lands in one area or the exclusion', () => {
    // A section left out of every area is never checked, and nothing would say so; a
    // heading renamed since the scope was written would silently cover nothing.
    const file = join(scratch, 'bad-scope.json');
    const ledger = join(scratch, 'bad-scope-ledger.json');
    const cases: Array<[object, string]> = [
      [{
        ...SCOPE,
        areas: [{ ...SCOPE.areas[0], sections: ['plan.md#Cutover'] }, ...SCOPE.areas.slice(1)],
        exclude: ['plan.md#Staging notes'],
      }, 'sections no area or exclusion claims: plan.md#Plan; plan.md#History'],
      [{ ...SCOPE, exclude: [...SCOPE.exclude, 'plan.md#Nope'] }, "no heading 'Nope' in plan.md"],
      [{ ...SCOPE, exclude: [...SCOPE.exclude, 'plan.md#Rollback'] }, 'section plan.md#Rollback is named by both area:2-rollback and (excluded)'],
      [{ ...SCOPE, runLines: 0 }, 'runLines must be a positive whole number'],
    ];
    for (const [scope, message] of cases) {
      writeFileSync(file, JSON.stringify(scope));
      const r = runOps(['--set-scope', '--scope', file, '--ledger', ledger]);
      expect(r.status, message).toBe(2);
      expect(r.stderr, message).toContain(message);
    }
    // The valid scope is written with the areas as its slices, keeping the ledger's other records.
    writeFileSync(ledger, JSON.stringify({ rulings: [{ id: 'kept', title: 't', ruling: 'r' }] }));
    writeFileSync(file, JSON.stringify(SCOPE));
    const r = ok(['--set-scope', '--scope', file, '--ledger', ledger]);
    expect(r.stdout).toContain('area:1-cutover: 2 sections');
    const saved = JSON.parse(readFileSync(ledger, 'utf8'));
    expect(saved.scope.slices).toEqual(['area:1-cutover', 'area:2-rollback', 'area:3-code']);
    expect(saved.rulings.map((x: { id: string }) => x.id)).toEqual(['kept']);
  });

  it('reads an area as every document section on it plus every operational file those sections name, nothing excluded and nothing retired', () => {
    // Drift between two accounts of one subject is found only when one reader sees both;
    // a file named only in an excluded section, or a retired loader, would spend a read
    // on what go-live does not run.
    const ledger = setScope('areas', SCOPE);
    const i = inv('areas-1', ['--ledger', ledger]);
    const slice = (id: string) => i.slices.find((s: { id: string }) => s.id === id);
    expect(slice('area:1-cutover').units).toEqual(['doc:plan.md#1', 'doc:plan.md#5']);
    expect(slice('area:1-cutover').files).toEqual(AREA1_FILES);
    expect(slice('area:2-rollback').units).toEqual(['doc:plan.md#19']);
    expect(slice('area:2-rollback').files).toEqual(['file:scripts/rollback.sh', 'file:terraform/production/main.tf']);
    expect(slice('area:3-code').files).toEqual(['file:src/config/env.ts', 'file:src/config/limits.ts']);
    expect(slice('deferred:plan.md').units).toEqual(['doc:plan.md#15', 'doc:plan.md#23']);
    expect(slice('deferred:plan.md').tier).toBe('B');
    expect(i.slices.some((s: { id: string }) => s.id === 'doc:plan.md')).toBe(false);
    const files = i.fileUnits.map((u: { id: string }) => u.id);
    for (const gone of ['file:scripts/stage.sh', 'file:scripts/old.sh', 'file:scripts/old_loader.py']) expect(files, gone).not.toContain(gone);
    // Each area's files are read before its documents, the areas in the scope's order,
    // as far as one run's budget goes; this fixture fits in one.
    expect(readIds(i)).toEqual([
      'file area:1-cutover/files#1', 'doc area:1-cutover', 'file area:2-rollback/files#1', 'doc area:2-rollback', 'file area:3-code/files#1',
    ]);
  });

  it('gives a file reader the whole file, its libraries\' headers and every line that names it, and a document reader the decisions it cites', () => {
    // A reader that sees only part of a file samples it; one that misses the document's
    // claim cannot compare them; a restated rule read without its home cannot drift-check.
    const ledger = setScope('texts', SCOPE);
    const i = inv('texts-1', ['--ledger', ledger]);
    const fileText = readFileSync(i.read[0].textPath, 'utf8');
    expect(fileText).toContain('=== file:scripts/cut.sh ===');
    expect(fileText).toContain('7: require_operator_credential footbag-production production');
    expect(fileText).toContain('--- header of scripts/lib/creds.sh ---\n1: # Reads the operator credential.');
    expect(fileText).toContain('8: Feed it: `bash scripts/cut.sh --target production < ~/AWS/AWS_OPERATOR.txt`.');
    // The remote half is read with the lines about the script that sends it.
    expect(fileText).toMatch(/=== file:scripts\/internal\/cut-remote\.sh ===\n1: # Runs on the host\.\n2: echo remote\n--- plan\.md: the lines that name this file ---\n[^=]*7: Run `scripts\/cut\.sh/);
    const docText = readFileSync(i.read[1].textPath, 'utf8');
    expect(docText).toContain('Every thing is a row.');
    expect(docText).not.toContain('Pages work without scripts.');
  });

  it('reads each file once, a file-only area by its files, and after a change only a file never read', () => {
    // Rereading a file a session already checked when it changed it sends whole scripts back
    // for every bug fix; a file the documents newly name, never read, must still be read.
    const ledger = setScope('reuse', SCOPE);
    inv('reuse-1', ['--ledger', ledger, '--slice', 'area:1-cutover']);
    rec(ledger, 'reuse-1', { findings: [], rulings: [] });
    const second = inv('reuse-2', ['--ledger', ledger]);
    expect(readIds(second)).toEqual(['file area:2-rollback/files#1', 'doc area:2-rollback', 'file area:3-code/files#1']);
    rec(ledger, 'reuse-2', { findings: [], rulings: [] });
    expect(inv('reuse-3', ['--ledger', ledger]).read).toEqual([]);
    const st = ok(['--status', '--ledger', ledger]);
    expect(st.stdout).toContain('approved scope: 3/3 slices recorded, 20000 lines a run; areas first');
    expect(st.stdout).toContain('file units: 8/8 recorded');
    put('scripts/rollback.sh', '# Restores the last release.\necho back again\n');
    try {
      expect(inv('reuse-4', ['--ledger', ledger]).read).toEqual([]);
      expect(ok(['--status', '--ledger', ledger]).stdout).toContain('approved scope: 3/3 slices recorded');
      put('scripts/verify-back.sh', '# Proves the restore.\necho ok\n');
      put('plan.md', PLAN.replace('Use rollback.sh to restore.', 'Use rollback.sh to restore, then `scripts/verify-back.sh`.'));
      const named = inv('reuse-5', ['--ledger', ledger]);
      expect(named.read.map((r: { id: string; units: string[] }) => [r.id, r.units])).toEqual([
        ['area:2-rollback/files#1', ['file:scripts/verify-back.sh']],
      ]);
    } finally {
      put('scripts/rollback.sh', '# Restores the last release.\necho back\n');
      put('plan.md', PLAN);
      rmSync(join(ops, 'scripts/verify-back.sh'), { force: true });
    }
  });

  it('stops a run at its line budget and resumes there, reading an area\'s documents only after all its files', () => {
    // An area too large for one session's agents fails part way; documents judged before
    // the code they describe has been checked are judged against unverified code.
    const ledger = setScope('budget', { ...SCOPE, runLines: 1 });
    const seen: string[][] = [];
    for (let k = 1; k <= 6; k++) {
      const i = inv(`budget-${k}`, ['--ledger', ledger]);
      seen.push(readIds(i));
      rec(ledger, `budget-${k}`, { findings: [], rulings: [] });
    }
    expect(seen).toEqual([
      ['file area:1-cutover/files#1'], ['file area:1-cutover/files#1'], ['file area:1-cutover/files#1'],
      ['file area:1-cutover/files#1'], ['doc area:1-cutover'], ['file area:2-rollback/files#1'],
    ]);
  });

  it('flags what a go-live document or a script header states that the code contradicts, and leaves each valid neighbour', () => {
    // Each is a step that fails, or leaks, when run as written: a password fed into a
    // confirmation prompt, a resource or parameter that is not there, a decision that
    // does not exist, a header flag the script ignores, a path that moved.
    const ledger = setScope('checks', SCOPE);
    const i = inv('checks-1', ['--ledger', ledger]);
    const hits = i.mechanical
      .filter((f: { check: string }) => ['credential-redirect', 'unknown-terraform-reference', 'unknown-parameter-path', 'unknown-decision', 'header-flag', 'header-path'].includes(f.check))
      .map((f: { check: string; file: string; line: number; detail: string }) => `${f.check} ${f.file}:${f.line} ${f.detail}`);
    expect(hits.sort()).toEqual([
      'credential-redirect plan.md:8 scripts/cut.sh opens the credential file itself, so the redirect feeds the password to its first prompt',
      'header-flag scripts/cut.sh:4 the header names --dry-run, which the code never reads',
      'header-path scripts/cut.sh:5 the header names scripts/missing.sh, which does not exist',
      'unknown-decision plan.md:12 no design decision is titled "No Such Rule"',
      'unknown-parameter-path plan.md:11 /footbag/production/secrets/vanished_key: no code or Terraform names vanished_key',
      'unknown-terraform-reference plan.md:10 aws_s3_bucket.gone is defined by no Terraform file',
    ]);
  });

  it('hunts an area only after the doc sync has recorded it, each file once, keeping rulings and never a scope', () => {
    // A hunt over documents not yet in sync reads stale claims as expected behaviour; a
    // hunt ledger with its own scope would drift from the doc sync's; a defect written to
    // the ledger would bypass the bug list the maintainer approves.
    const docLedger = setScope('hunt-doc', SCOPE);
    const huntLedger = join(scratch, 'hunt-ledger.json');
    const hunt = (name: string, extra: string[] = []) =>
      inv(name, ['--purpose', 'hunt', '--scope-from', docLedger, '--ledger', huntLedger, ...extra]);
    const before = hunt('hunt-0');
    expect(before.read).toEqual([]);
    expect(before.waitingOnDocSync).toEqual(['area:1-cutover', 'area:2-rollback', 'area:3-code']);
    const early = runOps(['--inventory', '--out', join(scratch, 'hunt-x.json'), '--purpose', 'hunt', '--scope-from', docLedger, '--ledger', huntLedger, '--slice', 'area:1-cutover']);
    expect(early.status).toBe(2);
    expect(early.stderr).toContain('not yet recorded, or with findings unruled, by the doc sync: area:1-cutover');

    // The doc sync records the first area only.
    const first = inv('hunt-doc-1', ['--ledger', docLedger, '--slice', 'area:1-cutover']);
    expect(readIds(first)).toEqual(['file area:1-cutover/files#1', 'doc area:1-cutover']);
    rec(docLedger, 'hunt-doc-1', { findings: [], rulings: [] });
    const h1 = hunt('hunt-1');
    expect(h1.read.map((r: { id: string; units: string[] }) => [r.id, r.units])).toEqual([['area:1-cutover', AREA1_FILES]]);
    expect(h1.waitingOnDocSync).toEqual(['area:2-rollback', 'area:3-code']);
    expect(readFileSync(h1.huntUnits[0].textPath, 'utf8')).toContain('=== file:scripts/cut.sh ===');

    const res = join(scratch, 'hunt-1-results.json');
    writeFileSync(res, JSON.stringify({ findings: [{ id: 'x' }] }));
    const refused = runOps(['--record', '--purpose', 'hunt', '--results', res, '--ledger', huntLedger, '--from', join(scratch, 'hunt-1.json')]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('a hunt records rulings only');
    rec(huntLedger, 'hunt-1', { rulings: [{ id: 'r1', title: 't', ruling: 'not a defect' }] }, ['--purpose', 'hunt']);
    const saved = JSON.parse(readFileSync(huntLedger, 'utf8'));
    expect(Object.keys(saved.units).sort()).toEqual(AREA1_FILES);
    expect(saved.scope).toBeUndefined();
    const h2 = hunt('hunt-2');
    expect(h2.read).toEqual([]);
    expect(h2.priorRulings.map((r: { id: string }) => r.id)).toEqual(['r1']);

    // The same ledger holds the state of the story check; a recording that dropped it would
    // send every story back to its first step.
    const stories = { M_Thing: { hash: 'h', done: ['prepare'] } };
    writeFileSync(huntLedger, JSON.stringify({ ...saved, stories }));
    rec(huntLedger, 'hunt-2', { rulings: [] }, ['--purpose', 'hunt']);
    expect(JSON.parse(readFileSync(huntLedger, 'utf8')).stories).toEqual(stories);

    writeFileSync(huntLedger, JSON.stringify({ ...saved, scope: SCOPE }));
    const scoped = runOps(['--inventory', '--out', join(scratch, 'hunt-y.json'), '--purpose', 'hunt', '--scope-from', docLedger, '--ledger', huntLedger]);
    expect(scoped.status).toBe(2);
    expect(scoped.stderr).toContain('the hunt ledger holds no scope');
  });

  it('adds an area of single files, each read beside the sections that govern it, keeps what was recorded, and hunts it only once recorded', () => {
    // A story names no code file, so without the pairing its code is read with nothing to
    // check it against; a scope that grew by an area and lost its records would reread
    // every file; the new area hunted early would take unchecked documents as the truth.
    const ledger = setScope('single', SCOPE);
    inv('single-1', ['--ledger', ledger]);
    rec(ledger, 'single-1', { findings: [], rulings: [] });
    const recorded = JSON.parse(readFileSync(ledger, 'utf8')).units;
    const grown = {
      ...SCOPE,
      areas: [...SCOPE.areas, {
        id: 'area:4-story', title: 'Story', sections: ['decisions.md#1.2 Plain Pages'],
        files: [{ path: 'src/big/a.ts', sections: ['decisions.md#1.2 Plain Pages'] }],
      }],
      exclude: [...SCOPE.exclude, 'decisions.md#Decisions'],
    };
    expect(setScope('single', grown)).toBe(ledger);
    expect(JSON.parse(readFileSync(ledger, 'utf8')).units).toEqual(recorded);

    const huntLedger = join(scratch, 'single-hunt-ledger.json');
    const hunt = (name: string) => inv(name, ['--purpose', 'hunt', '--scope-from', ledger, '--ledger', huntLedger]);
    const before = hunt('single-hunt-1');
    expect(before.waitingOnDocSync).toEqual(['area:4-story']);
    expect(before.read.map((r: { id: string }) => r.id)).toEqual(['area:1-cutover', 'area:2-rollback', 'area:3-code']);

    const i = inv('single-2', ['--ledger', ledger]);
    expect(readIds(i)).toEqual(['file area:4-story/files#1', 'doc area:4-story']);
    // Only the named file, not its neighbours in the directory.
    expect(i.read[0].units).toEqual(['file:src/big/a.ts']);
    const text = readFileSync(i.read[0].textPath, 'utf8');
    expect(text).toContain('1: export const v0 = 0;');
    expect(text).toContain('--- decisions.md: the lines that name this file ---');
    expect(text).toContain('9: Pages work without scripts.');
    expect(text).not.toContain('Every thing is a row.');

    rec(ledger, 'single-2', { findings: [], rulings: [] });
    const after = hunt('single-hunt-2');
    expect(after.waitingOnDocSync).toEqual([]);
    expect(after.read.map((r: { id: string }) => r.id)).toContain('area:4-story');
  });

  it('refuses an area file that is not there and a governing section that is not there', () => {
    // Either would drop code or its requirements from the audit while the area still
    // reads as recorded.
    const file = join(scratch, 'bad-file-scope.json');
    const ledger = join(scratch, 'bad-file-ledger.json');
    const withFile = (entry: object): object => ({ ...SCOPE, areas: [...SCOPE.areas, { id: 'area:4-x', title: 'X', sections: [], files: [entry] }] });
    const cases: Array<[object, string]> = [
      [withFile({ path: 'src/big/gone.ts', sections: ['plan.md#Rollback'] }), 'area:4-x names a file the audit cannot read: src/big/gone.ts'],
      [withFile({ path: 'src/big', sections: ['plan.md#Rollback'] }), 'area:4-x names a file the audit cannot read: src/big'],
      [withFile({ path: 'src/big/a.ts', sections: ['plan.md#Nope'] }), "no heading 'Nope' in plan.md"],
      [withFile({ path: 'src/big/a.ts', sections: [] }), 'area:4-x names no section that governs src/big/a.ts'],
    ];
    for (const [scope, message] of cases) {
      writeFileSync(file, JSON.stringify(scope));
      const r = runOps(['--set-scope', '--scope', file, '--ledger', ledger]);
      expect(r.status, message).toBe(2);
      expect(r.stderr, message).toContain(message);
    }
  });

  it('holds an area\'s hunt while a doc sync finding on it is unruled, and frees it once ruled', () => {
    // A hunter given a document line already found wrong, but not yet ruled on, would take
    // the wrong line as what the code must do.
    const docLedger = setScope('unruled-doc', SCOPE);
    const huntLedger = join(scratch, 'unruled-hunt-ledger.json');
    inv('unruled-1', ['--ledger', docLedger, '--slice', 'area:1-cutover']);
    rec(docLedger, 'unruled-1', { findings: [{ id: 'f1', slice: 'area:1-cutover/files#1' }], rulings: [] });
    const held = inv('unruled-h1', ['--purpose', 'hunt', '--scope-from', docLedger, '--ledger', huntLedger]);
    expect(held.read).toEqual([]);
    expect(held.waitingOnDocSync).toContain('area:1-cutover');
    rec(docLedger, 'unruled-1', { findings: [], rulings: [{ id: 'f1', title: 't', ruling: 'fixed' }] });
    const freed = inv('unruled-h2', ['--purpose', 'hunt', '--scope-from', docLedger, '--ledger', huntLedger]);
    expect(freed.read.map((r: { id: string }) => r.id)).toEqual(['area:1-cutover']);
  });

  it('accepts the approved doc edits only once every finding is ruled, and rereads nothing already read', () => {
    // Accepting while a finding is open records text not yet ruled as checked; rereading a
    // script a session changed sends it back for a check that session already made.
    const ledger = setScope('accept', SCOPE);
    inv('accept-1', ['--ledger', ledger]);
    rec(ledger, 'accept-1', { findings: [{ id: 'f1', slice: 'area:2-rollback' }], rulings: [] });
    put('plan.md', PLAN.replace('Use rollback.sh to restore.', 'Use rollback.sh to restore the last release.'));
    put('scripts/cut.sh', `${readFileSync(join(ops, 'scripts/cut.sh'), 'utf8')}echo changed\n`);
    try {
      inv('accept-2', ['--ledger', ledger]);
      const open = runOps(['--accept-edits', '--ledger', ledger, '--from', join(scratch, 'accept-2.json')]);
      expect(open.status).toBe(2);
      expect(open.stderr).toContain('1 findings are still open');
      rec(ledger, 'accept-1', { rulings: [{ id: 'f1', title: 't', ruling: 'edit the rollback line' }] });
      const r = ok(['--accept-edits', '--ledger', ledger, '--from', join(scratch, 'accept-2.json')]);
      expect(r.stdout).toContain('area:2-rollback');
      expect(r.stdout).toContain('file:scripts/rollback.sh');
      expect(inv('accept-3', ['--ledger', ledger]).read).toEqual([]);
    } finally {
      put('plan.md', PLAN);
      put('scripts/cut.sh', readFileSync(join(ops, 'scripts/cut.sh'), 'utf8').replace('echo changed\n', ''));
    }
  });

  it('accepts the files the asking session fixed at once, refusing one unread or still under an open finding', () => {
    // Accepting a file never read, or still under an open finding, would record unchecked
    // text as read; a file anyone changed after its read is not sent back.
    const ledger = setScope('own', SCOPE);
    inv('own-1', ['--ledger', ledger, '--slice', 'area:1-cutover']);
    rec(ledger, 'own-1', {
      findings: [
        { id: 'f1', slice: 'area:1-cutover/files#1', sideA: { file: 'scripts/cut.sh' }, sideB: { file: 'plan.md' } },
        { id: 'f2', slice: 'area:1-cutover/files#1', sideA: { file: 'scripts/feed.sh' }, sideB: { file: 'plan.md' } },
      ],
      rulings: [],
    });
    const cut = readFileSync(join(ops, 'scripts/cut.sh'), 'utf8');
    const remote = readFileSync(join(ops, 'scripts/internal/cut-remote.sh'), 'utf8');
    put('scripts/cut.sh', `${cut}echo fixed\n`);
    put('scripts/internal/cut-remote.sh', `${remote}echo someone else\n`);
    try {
      inv('own-2', ['--ledger', ledger]);
      const accept = (units: string) =>
        runOps(['--accept-edits', '--ledger', ledger, '--from', join(scratch, 'own-2.json'), '--units', units]);
      const pending = accept('file:scripts/cut.sh');
      expect(pending.status).toBe(2);
      expect(pending.stderr).toContain('file:scripts/cut.sh is still named by open findings (f1)');
      const unreadFile = accept('file:scripts/rollback.sh');
      expect(unreadFile.status).toBe(2);
      expect(unreadFile.stderr).toContain('file:scripts/rollback.sh has never been read');
      rec(ledger, 'own-1', { rulings: [{ id: 'f1', title: 't', ruling: 'fixed in cut.sh' }] });
      const r = accept('file:scripts/cut.sh');
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(readFileSync(ledger, 'utf8')).findings.map((f: { id: string }) => f.id)).toEqual(['f2']);
      const next = inv('own-3', ['--ledger', ledger]);
      const files = next.read.filter((x: { kind: string }) => x.kind === 'file').flatMap((x: { units: string[] }) => x.units);
      expect(files).not.toContain('file:scripts/internal/cut-remote.sh');
      expect(files).not.toContain('file:scripts/cut.sh');
      expect(files).toContain('file:scripts/rollback.sh');
    } finally {
      put('scripts/cut.sh', cut);
      put('scripts/internal/cut-remote.sh', remote);
    }
  });

  it('leaves a file recorded when a document edit moves or rewords the lines about it', () => {
    // A line added near the top of a runbook moves the number of every line below it, and a
    // fix rewords the line about the script it fixed; if either made the script due, every
    // parallel fix to a document would send whole scripts back to be read.
    const ledger = setScope('moved', SCOPE);
    inv('moved-1', ['--ledger', ledger, '--slice', 'area:1-cutover']);
    rec(ledger, 'moved-1', { findings: [], rulings: [] });
    const files = (i: { read: Array<{ kind: string; units: string[] }> }): string[] =>
      i.read.filter((x) => x.kind === 'file').flatMap((x) => x.units);
    put('plan.md', PLAN.replace('The cutover runs from the operator workstation.', 'The cutover runs from the operator workstation.\nIt takes an hour.'));
    try {
      const moved = inv('moved-2', ['--ledger', ledger]);
      expect(files(moved).filter((u) => AREA1_FILES.includes(u))).toEqual([]);
      put('plan.md', PLAN.replace('Run `scripts/cut.sh --target production`.', 'Run `scripts/cut.sh --target production --dry-run` first.'));
      const edited = inv('moved-3', ['--ledger', ledger]);
      expect(files(edited).filter((u) => AREA1_FILES.includes(u))).toEqual([]);
      expect(files(edited)).toContain('file:scripts/rollback.sh');
    } finally {
      put('plan.md', PLAN);
    }
  });

  it('carries a ledger recorded under the old fingerprint forward only for text provably unchanged', () => {
    // Without this, changing how a unit is fingerprinted makes every recorded file due and
    // the next runs reread everything already checked; carrying forward a unit whose
    // lines changed since would record unchecked text as read.
    const ledger = setScope('rebase', SCOPE);
    const runDir = join(scratch, 'rebase-run');
    mkdirSync(runDir, { recursive: true });
    inv('rebase-run/inventory', ['--ledger', ledger, '--slice', 'area:1-cutover']);
    rec(ledger, 'rebase-run/inventory', { findings: [], rulings: [] });
    // Rewrite each recorded unit to the fingerprint the old scheme gave it: the hash of
    // the whole saved text, line numbers and all.
    const saved = readdirSync(join(runDir, 'inventory.slices')).map((f) => readFileSync(join(runDir, 'inventory.slices', f), 'utf8'));
    const oldHash: Record<string, string> = {};
    for (const part of saved.flatMap((t) => t.split(/^(?==== file:)/m))) {
      const m = /^=== (file:\S+) ===/.exec(part);
      if (m) oldHash[m[1]] = createHash('sha256').update(part.replace(/\n+$/, '')).digest('hex');
    }
    expect(Object.keys(oldHash).sort()).toEqual([...AREA1_FILES].sort());
    const led = JSON.parse(readFileSync(ledger, 'utf8'));
    writeFileSync(ledger, JSON.stringify({ ...led, units: { ...led.units, ...oldHash } }));
    const files = (i: { read: Array<{ kind: string; units: string[] }> }): string[] =>
      i.read.filter((x) => x.kind === 'file').flatMap((x) => x.units);
    const feed = readFileSync(join(ops, 'scripts/feed.sh'), 'utf8');
    put('scripts/feed.sh', `${feed}echo changed since\n`);
    try {
      inv('rebase-fresh', ['--ledger', ledger]);
      const fresh = join(scratch, 'rebase-fresh.json');
      const r = ok(['--rebase-fingerprints', '--ledger', ledger, '--from', fresh, '--texts', runDir]);
      expect(r.stdout).toContain('rebased 3 file units; 1 changed and stay due: file:scripts/feed.sh');
      expect(files(inv('rebase-after', ['--ledger', ledger])).filter((u) => AREA1_FILES.includes(u))).toEqual([]);
      const hunt = runOps(['--rebase-fingerprints', '--ledger', ledger, '--from', fresh, '--texts', runDir, '--purpose', 'hunt']);
      expect(hunt.status).toBe(2);
      expect(hunt.stderr).toContain('the hunt rebases nothing');
      const stray = runOps(['--accept-edits', '--ledger', ledger, '--from', fresh, '--texts', runDir]);
      expect(stray.status).toBe(2);
      expect(stray.stderr).toContain('--texts goes only with --rebase-fingerprints');
    } finally {
      put('scripts/feed.sh', feed);
    }
  });

  it('packs files into the fewest reads, and lets a run take a tail that fits within a tenth over its budget', () => {
    // Files packed in path order need a third reader for the same lines; a budget held to
    // the line spends a whole session on a few hundred lines left over.
    const big = { ruling: 'big', areas: [{ id: 'area:big', title: 'Big', sections: [], files: ['src/big'] }] };
    const two = inv('big-1', ['--ledger', setScope('big', { ...big, runLines: 4600 })]);
    expect(two.read.map((x: { units: string[] }) => x.units)).toEqual([
      ['file:src/big/a.ts', 'file:src/big/c.ts'], ['file:src/big/b.ts', 'file:src/big/d.ts'],
    ]);
    const short = inv('big-2', ['--ledger', setScope('big-short', { ...big, runLines: 4500 })]);
    expect(short.read.flatMap((x: { units: string[] }) => x.units)).toHaveLength(3);
  });

  it('refuses a bad purpose, a hunt without its two ledgers, and a doc run given the hunt\'s scope source', () => {
    // A hunt with no doc sync ledger would have no scope to follow; a scope source given
    // to a doc run would be silently ignored.
    const out = join(scratch, 'purpose.json');
    const cases: Array<[string[], string]> = [
      [['--inventory', '--out', out, '--purpose', 'find'], "--purpose must be doc or hunt, not 'find'"],
      [['--inventory', '--out', out, '--purpose', 'hunt', '--ledger', 'h.json'], '--purpose hunt needs --scope-from'],
      [['--inventory', '--out', out, '--purpose', 'hunt', '--scope-from', 'd.json'], '--purpose hunt needs --ledger'],
      [['--inventory', '--out', out, '--scope-from', 'd.json'], '--scope-from goes only with --purpose hunt'],
      [['--inventory', '--out', out, '--units', 'file:a.sh'], '--units goes only with --accept-edits'],
      [['--set-scope', '--scope', 's.json'], '--set-scope needs --ledger'],
      [['--accept-edits', '--ledger', 'd.json'], '--accept-edits needs --from'],
      [['--accept-edits', '--ledger', 'd.json', '--from', 'i.json', '--purpose', 'hunt', '--scope-from', 'd.json'], 'the hunt accepts no edits'],
    ];
    for (const [args, message] of cases) {
      const r = runOps(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toContain(message);
    }
  });
});
