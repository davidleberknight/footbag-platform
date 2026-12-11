/**
 * Bug hunt inventory: the deterministic half of the bug hunt. It hunts exactly the units the
 * doc sync's hunt inventory hands it, and must give every hunter the true guard chain of
 * each route those units hold, rank every unit by the cost of a defect without ever leaving
 * one out, point at the risky lines in the run's files only, ask the oracle again only for a
 * story whose text changed, and cut the run so every unit lands in exactly one hunter's
 * bounded pack, using as few hunters as its lines allow.
 *
 * Each case drives the script against a throwaway repository it builds in the layout of
 * the real one, with a hunt inventory written by hand in the shape the doc sync emits.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = resolve(__dirname, '../..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'bug-hunt-inventory.ts');
// The project's own tsx binary, never npx, so the run cannot depend on the network.
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

let scratch = '';
let repo = '';
let oracle = '';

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
  const r = spawnSync(TSX, [SCRIPT, ...args], { cwd: repo, encoding: 'utf8', ...SPAWN_GUARD });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

type Given = { file: string; lines?: number };

/** A hunt inventory in the doc sync's shape, holding the named files as the run's units. */
function huntInventory(name: string, units: Given[], purpose = 'hunt'): string {
  const p = join(scratch, `${name}.hunt.json`);
  writeFileSync(p, JSON.stringify({
    head: 'x', purpose, read: [],
    huntUnits: units.map((u) => ({
      id: `file:${u.file}`, file: u.file, hash: `hash-of-${u.file}`, lines: u.lines ?? 10,
      textPath: `/units/${u.file}.txt`, cites: [], slices: ['area:one'],
    })),
    waitingOnDocSync: [], priorRulings: [],
  }));
  return p;
}

function inventory(name: string, units: Given[]) {
  const out = join(scratch, `${name}.json`);
  const r = run(['--inventory', '--from', huntInventory(name, units), '--oracle', oracle, '--out', out]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(readFileSync(out, 'utf8'));
}

type Route = {
  verb: string; path: string; middleware: string[]; handler: string; stories: string[];
  handlerFile: string | null; handlerLine: number | null;
};
type Unit = { id: string; file: string; rank: number; skill: string; model: string; textPath: string; hash: string; lines: number };
type Pack = { kind: string; file: string; lines: number; model: string };

function packs(name: string, units: Given[]) {
  inventory(name, units);
  const out = join(scratch, `${name}-packs`);
  const r = run(['--pack', '--inventory', join(scratch, `${name}.json`), '--out', out]);
  expect(r.status, r.stderr).toBe(0);
  const summary: Pack[] = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).packs;
  const unitPacks = summary.filter((p) => p.kind === 'units').map((p) => ({ meta: p, body: JSON.parse(readFileSync(p.file, 'utf8')) }));
  return { summary, unitPacks };
}

const ROUTE_FILES = ['src/routes/publicRoutes.ts', 'src/routes/adminRoutes.ts'];
const CONTROLLERS = ['src/controllers/homeController.ts', 'src/controllers/thingController.ts', 'src/controllers/adminThingController.ts'];

beforeAll(() => {
  scratch = createScratchDir('bug-hunt-inventory');
  repo = join(scratch, 'repo');
  oracle = join(scratch, 'oracle');
  mkdirSync(repo, { recursive: true });
  mkdirSync(oracle, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgsign', 'false');

  write('src/app.ts', [
    "import { publicRouter } from './routes/publicRoutes';",
    "import { adminRouter } from './routes/adminRoutes';",
    'app.use(helmet());',
    'app.use(requireOriginPin);',
    "app.use('/admin', adminRouter);",
    'app.use(lateOnly);',
    "app.use('/', publicRouter);",
    '',
  ].join('\n'));
  write('src/routes/publicRoutes.ts', [
    "publicRouter.get('/',             homeController.home);",
    "publicRouter.post('/things/:id/keep', requireMember, thingController.postKeep);",
    'publicRouter.post(',
    "  '/things/:id/drop',",
    '  requireMember,',
    '  thingController.postDrop,',
    ');',
    'publicRouter.get(THING_PATH, thingController.getThing);',
    'publicRouter.get(pathFor(), thingController.getThing);',
    '',
  ].join('\n'));
  write('src/routes/adminRoutes.ts', [
    'adminRouter.use(requireMember, requireAdmin);',
    "adminRouter.post('/things/:id/flag/confirm', adminThingController.confirm(true));",
    '',
  ].join('\n'));
  write('src/services/thingPaths.ts', "export const THING_PATH = '/things/:id';\n");
  write('src/controllers/homeController.ts', 'export const homeController = {\n  home(req, res) { res.send(1); },\n};\n');
  write('src/controllers/thingController.ts', [
    'function postKeep(req, res) { res.redirect(303, "/"); }',
    'export const thingController = {',
    '  postKeep,',
    '  postDrop(req, res) { res.redirect(303, "/"); },',
    '  getThing(req, res) { res.send(1); },',
    '};',
    '',
  ].join('\n'));
  write('src/controllers/adminThingController.ts', 'export const adminThingController = {\n  confirm(flag) { return (req, res) => res.send(flag); },\n};\n');
  write('src/services/sessionService.ts', 'export function startSession() { return 1; }\n');
  write('src/services/thingStore.ts', "export const q = 'UPDATE things SET a = ?';\n");
  write('src/views/members/profile.hbs', '<p>{{name}}</p>\n');
  // Names a browser call in a comment, outside the client-script tree that recipe reads.
  write('src/lib/plainHelper.ts', '// No innerHTML here.\nexport const two = 2;\n');
  write('src/content/aboutText.ts', "export const about = 'About.';\n");
  write('src/public/js/widget.js', 'el.innerHTML = value;\n');
  write('src/public/js/other.js', 'el.innerHTML = other;\n');
  write('scripts/clean.sh', 'rm -rf "$DIR"\n');
  write('legacy_data/scripts/load_members.py', 'print(1)\n');
  write('freestyle/tools/notation.py', 'print(1)\n');
  for (let i = 0; i < 13; i++) write(`src/lib/many/m${String(i).padStart(2, '0')}.ts`, `export const v${i} = ${i};\n`);
  for (const f of ['a', 'b', 'c', 'd', 'e', 'f']) write(`scripts/size/${f}.sh`, 'echo 1\n');
  write('tests/fixtures/crawl/routeStories.ts', [
    'export const ROUTE_STORIES = {',
    "  'POST /things/:id/keep': { stories: ['M_Keep_Thing', 'V_Browse_Things'] },",
    "  'POST /admin/things/:id/flag/confirm': { stories: ['A_Flag_Thing'] },",
    "  'GET /': { none: 'machine-endpoint', why: 'fixture' },",
    '};',
    '',
  ].join('\n'));
  write('docs/USER_STORIES.md', '# Stories\n\n### V_Browse_Things\n\nVisitors browse things.\n\n### M_Keep_Thing\n\nMembers keep things.\n\n### A_Flag_Thing\n\nAdmins flag things.\n');
  write('docs/BACKGROUND_JOBS.md', '# Jobs\n\n### SYS_Sweep_Things\n\nSweeps things.\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
});

afterAll(() => removeScratch(scratch));

describe('bug-hunt-inventory: the route matrix', () => {
  it('gives each route of the run its whole guard chain in run order, its mounted path and its handler line', () => {
    // A hunter judging a route by its own line alone misses a guard the router or the
    // application adds, and reports a missing check that is there, or trusts one that is not.
    const inv = inventory('matrix', [...ROUTE_FILES, ...CONTROLLERS].map((file) => ({ file })));
    const route = (verb: string, p: string): Route => inv.routes.find((r: Route) => r.verb === verb && r.path === p);
    const keep = route('POST', '/things/:id/keep');
    expect(keep.middleware).toEqual(['helmet', 'requireOriginPin', 'lateOnly', 'requireMember']);
    expect(keep).toMatchObject({ handler: 'thingController.postKeep', handlerFile: 'src/controllers/thingController.ts', handlerLine: 1 });
    // The stories the route serves come with it, so its hunter gets those expected outcomes.
    expect(keep.stories).toEqual(['M_Keep_Thing', 'V_Browse_Things']);
    expect(route('GET', '/').stories).toEqual([]);
    // Middleware registered after a router is mounted never runs for that router.
    const flag = route('POST', '/admin/things/:id/flag/confirm');
    expect(flag.middleware).toEqual(['helmet', 'requireOriginPin', 'requireMember', 'requireAdmin']);
    expect(flag).toMatchObject({ handler: 'adminThingController.confirm', handlerFile: 'src/controllers/adminThingController.ts', handlerLine: 2 });
    // A declaration over several lines, and a path held in a constant, are read whole.
    expect(route('POST', '/things/:id/drop')).toMatchObject({ middleware: ['helmet', 'requireOriginPin', 'lateOnly', 'requireMember'], handlerLine: 4 });
    expect(route('GET', '/things/:id')).toMatchObject({ handler: 'thingController.getThing', handlerLine: 5 });
    expect(route('GET', '/')).toMatchObject({ handlerFile: 'src/controllers/homeController.ts', handlerLine: 2 });
    // A route the parser cannot read is listed, so no cross-cutting check misses it.
    expect(inv.unparsedRoutes.map((u: { file: string; line: number }) => `${u.file}:${u.line}`)).toEqual(['src/routes/publicRoutes.ts:9']);
    expect(inv.routes).toHaveLength(5);
  });

  it('keeps only the routes whose route or handler file the run hunts, with the chain the rest of the app gives them', () => {
    // A run handed routes outside its units spends hunters on code the doc sync has not
    // checked yet; a chain built only from the run's files drops the router's and the
    // application's guards and reports a missing admin check that is there.
    const inv = inventory('handler-only', [{ file: 'src/controllers/adminThingController.ts' }]);
    expect(inv.routes.map((r: Route) => `${r.verb} ${r.path}`)).toEqual(['POST /admin/things/:id/flag/confirm']);
    expect(inv.routes[0].middleware).toEqual(['helmet', 'requireOriginPin', 'requireMember', 'requireAdmin']);
    expect(inv.unparsedRoutes).toEqual([]);
    const none = inventory('no-routes', [{ file: 'scripts/clean.sh' }]);
    expect(none.routes).toEqual([]);
    expect(none.stories).toEqual([]);
  });
});

describe('bug-hunt-inventory: units and ranks', () => {
  it('ranks every unit it is given by the cost of a defect there, keeps every one, and carries its text path', () => {
    // A unit missing from the output is never hunted; a wrong rank only changes which model
    // reads it, so it must never be the reason a unit is skipped; a unit without its text
    // path sends the hunter to rebuild what the doc sync already assembled.
    const files = ['src/services/sessionService.ts', 'src/services/thingStore.ts', 'src/controllers/thingController.ts',
      'src/views/members/profile.hbs', 'src/lib/plainHelper.ts', 'src/content/aboutText.ts',
      'legacy_data/scripts/load_members.py', 'freestyle/tools/notation.py', 'src/routes/publicRoutes.ts'];
    const inv = inventory('ranks', files.map((file) => ({ file })));
    expect(inv.units.map((u: Unit) => u.file).sort()).toEqual([...files].sort());
    const unit = (f: string): Unit => inv.units.find((u: Unit) => u.file === f);
    expect(unit('src/services/sessionService.ts')).toMatchObject({ rank: 5, model: 'opus' });
    expect(unit('src/services/thingStore.ts')).toMatchObject({ rank: 4, model: 'opus' });
    // A handler of a write route ranks as a write path.
    expect(unit('src/controllers/thingController.ts').rank).toBe(4);
    expect(unit('src/views/members/profile.hbs')).toMatchObject({ rank: 3, model: 'sonnet' });
    expect(unit('src/lib/plainHelper.ts').rank).toBe(2);
    expect(unit('src/content/aboutText.ts').rank).toBe(1);
    expect(unit('legacy_data/scripts/load_members.py').skill).toBe('pipeline');
    expect(unit('freestyle/tools/notation.py').skill).toBe('freestyle-bug-hunt');
    expect(unit('src/lib/plainHelper.ts')).toMatchObject({
      skill: 'bug-hunt', id: 'file:src/lib/plainHelper.ts', hash: 'hash-of-src/lib/plainHelper.ts',
      textPath: '/units/src/lib/plainHelper.ts.txt',
    });
  });

  it('runs each search recipe over the run\'s own units only, and each over its own trees', () => {
    // A hit in a file the run does not hunt points a hunter at code outside its pack; a
    // recipe outside the code it was written for points at noise.
    const inv = inventory('recipes', ['src/public/js/widget.js', 'scripts/clean.sh', 'src/lib/plainHelper.ts'].map((file) => ({ file })));
    const hits = inv.recipeHits.map((h: { recipe: string; file: string }) => `${h.recipe} ${h.file}`);
    expect(hits).toContain('client-side-script src/public/js/widget.js');
    expect(hits).toContain('operational-script-hazards scripts/clean.sh');
    expect(hits).not.toContain('client-side-script src/public/js/other.js');
    expect(hits).not.toContain('client-side-script src/lib/plainHelper.ts');
  });
});

describe('bug-hunt-inventory: the stories the oracle writes', () => {
  it('lists only the stories the run\'s routes serve, and marks one changed until its row file holds its current text\'s hash', () => {
    // An oracle row written again for an unchanged story costs a model run for nothing; a
    // story whose text changed but keeps its old rows checks the code against a stale
    // expectation; a story outside the run's routes is oracle work no hunter will read.
    const units = [{ file: 'src/routes/adminRoutes.ts' }];
    const first = inventory('stories-1', units);
    expect(first.stories.map((s: { id: string; changed: boolean }) => `${s.id}:${s.changed}`)).toEqual(['A_Flag_Thing:true']);
    // The oracle writes the hash it was handed into the story's row file.
    const hash = first.stories[0].hash;
    writeFileSync(join(oracle, 'A_Flag_Thing.json'), JSON.stringify({ hash, rows: [] }));
    expect(inventory('stories-2', units).stories[0].changed).toBe(false);
    writeFileSync(join(oracle, 'A_Flag_Thing.json'), JSON.stringify({ hash: 'written-from-other-text', rows: [] }));
    expect(inventory('stories-3', units).stories[0].changed).toBe(true);
    writeFileSync(join(oracle, 'A_Flag_Thing.json'), JSON.stringify({ hash, rows: [] }));
    const story = readFileSync(join(repo, 'docs/USER_STORIES.md'), 'utf8');
    try {
      write('docs/USER_STORIES.md', story.replace('Admins flag things.', 'Admins flag two things.'));
      expect(inventory('stories-4', units).stories[0].changed).toBe(true);
    } finally {
      // Other cases read this file; leave it as the fixture built it.
      write('docs/USER_STORIES.md', story);
    }
  });
});

describe('bug-hunt-inventory: packs', () => {
  it('puts every unit in exactly one pack within the line and file bounds, a larger unit alone', () => {
    // A unit in no pack is never hunted and one in two is hunted and reported twice; a pack
    // over the bound overloads its hunter's context. The largest real unit is about 3,300
    // lines of unit text (the production cutover script with the lines that name it, in
    // the go-live scope), so a unit over the bound must still be hunted, alone.
    const units: Given[] = [
      { file: 'scripts/size/a.sh', lines: 1500 }, { file: 'scripts/size/b.sh', lines: 1000 },
      { file: 'scripts/size/c.sh', lines: 2501 },
      ...Array.from({ length: 13 }, (_, i) => ({ file: `src/lib/many/m${String(i).padStart(2, '0')}.ts`, lines: 1 })),
    ];
    const { summary, unitPacks } = packs('bounds', units);
    const packed = unitPacks.flatMap((p) => p.body.units.map((u: Unit) => u.file)).sort();
    expect(packed).toEqual(units.map((u) => u.file).sort());
    for (const p of unitPacks) {
      const lines = p.body.units.reduce((n: number, u: Unit) => n + u.lines, 0);
      expect(p.body.units.length, p.meta.file).toBeLessThanOrEqual(12);
      if (p.body.units.length > 1) expect(lines, p.meta.file).toBeLessThanOrEqual(2500);
    }
    const holding = (f: string) => unitPacks.find((p) => p.body.units.some((u: Unit) => u.file === f))!.body.units.map((u: Unit) => u.file);
    expect(holding('scripts/size/c.sh')).toEqual(['scripts/size/c.sh']);
    // Exactly at the bound is one pack.
    expect(holding('scripts/size/a.sh')).toEqual(['scripts/size/a.sh', 'scripts/size/b.sh']);
    // Thirteen small units of one model are one more than a pack holds.
    const many = unitPacks.filter((p) => p.body.units.some((u: Unit) => u.file.startsWith('src/lib/many/')));
    expect(many.map((p) => p.body.units.length).sort((a, b) => b - a)).toEqual([12, 1]);
    // No route in the run, so no class pack.
    expect(summary.filter((p) => p.kind === 'class')).toEqual([]);
  });

  it('uses as few hunters as the run\'s lines allow', () => {
    // Each pack is one agent; a run cut into more packs than its lines need passes the
    // workflow's agent limit. Four units of one model totalling 5,000 lines fill two packs.
    const units: Given[] = [
      { file: 'scripts/size/c.sh', lines: 1100 }, { file: 'scripts/size/d.sh', lines: 1200 },
      { file: 'scripts/size/e.sh', lines: 1300 }, { file: 'scripts/size/f.sh', lines: 1400 },
    ];
    const { unitPacks } = packs('fewest', units);
    expect(unitPacks).toHaveLength(2);
  });

  it('gives each class pack the run\'s routes only when the run holds one, and a unit pack the routes its files handle', () => {
    // A class pack with no route spends a hunter on nothing; one missing a run route checks
    // a guard on only part of the run; a unit pack without its routes starts its hunter
    // without the guard chain.
    const units = [...ROUTE_FILES, ...CONTROLLERS].map((file) => ({ file }));
    const { summary, unitPacks } = packs('classes', units);
    const inv = JSON.parse(readFileSync(join(scratch, 'classes.json'), 'utf8'));
    const csrf = JSON.parse(readFileSync(summary.find((p) => p.file.endsWith('class-csrf.json'))!.file, 'utf8'));
    expect(csrf.routes).toHaveLength(inv.routes.length);
    expect(csrf.unparsedRoutes).toHaveLength(1);
    const thing = unitPacks.find((p) => p.body.units.some((u: Unit) => u.file === 'src/controllers/thingController.ts'))!;
    const handlers = thing.body.routes.map((x: Route) => x.handler);
    expect(handlers).toEqual(expect.arrayContaining(['thingController.postKeep', 'thingController.postDrop', 'thingController.getThing']));
  });
});

describe('bug-hunt-inventory: argument guards', () => {
  it('refuses an unknown option, the retired ledger flags, a missing required file, and an inventory that is not a hunt\'s', () => {
    // A silently ignored flag would write nowhere, a ledger flag would bring back a second
    // record of what was hunted, and an inventory from the doc sync's own pass would hunt
    // documents instead of the run's code.
    const unknown = run(['--inventory', '--nope']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unknown option '--nope'");
    const ledger = run(['--inventory', '--ledger', join(scratch, 'l.json'), '--out', join(scratch, 'o.json')]);
    expect(ledger.status).toBe(2);
    expect(ledger.stderr).toContain("unknown option '--ledger'");
    const record = run(['--record', '--from', join(scratch, 'o.json')]);
    expect(record.status).toBe(2);
    expect(record.stderr).toContain("unknown option '--record'");
    const noOracle = run(['--inventory', '--from', huntInventory('guard', []), '--out', join(scratch, 'o.json')]);
    expect(noOracle.status).toBe(2);
    expect(noOracle.stderr).toContain('--inventory needs --oracle');
    const missing = run(['--pack', '--out', join(scratch, 'x')]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('--pack needs --inventory');
    const docRun = run(['--inventory', '--from', huntInventory('doc', [{ file: 'scripts/clean.sh' }], 'doc'), '--oracle', oracle, '--out', join(scratch, 'o.json')]);
    expect(docRun.status).toBe(2);
    expect(docRun.stderr).toContain('is not a hunt inventory');
  });
});
