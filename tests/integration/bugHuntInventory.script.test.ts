/**
 * Story and bug hunt inventory: the deterministic half of checking the site story by story.
 * It must follow each story to all the code it reaches and no other, hand out each piece of
 * code once and to the topic that owns it, move a story through its steps without a code
 * change bringing it back, finish none while a finding is open, and name the stories, people
 * and pages of the topic to work on. For a hunt it must give every hunter the
 * true guard chain of each route its units hold, rank every unit by the cost of a defect
 * without ever leaving one out, point at the risky lines in the run's files only, name
 * the stories the run's routes serve and no other, and cut the run so every unit
 * lands in exactly one hunter's bounded pack, using as few hunters as its lines allow.
 *
 * Each case drives the script against a throwaway repository it builds in the layout of
 * the real one, some with a hunt inventory written by hand in the shape the doc sync emits.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = resolve(__dirname, '../..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'bug-hunt-inventory.ts');
// The project's own tsx binary, never npx, so the run cannot depend on the network.
const TSX = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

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

/** Start the throwaway repository at `repo`; the script lists files and names a commit. */
function startRepo(): void {
  mkdirSync(repo, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgsign', 'false');
}

function finishRepo(): void {
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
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
  const r = run(['--inventory', '--from', huntInventory(name, units), '--out', out]);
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
  startRepo();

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
  write('src/controllers/homeController.ts', 'export const homeController = {\n  home(req, res) { res.send(req.birthDate); },\n};\n');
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
  finishRepo();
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

describe('bug-hunt-inventory: the stories of a run', () => {
  it('lists only the stories the run\'s routes serve', () => {
    // A story outside the run's routes is work no hunter will read.
    const { stories } = inventory('stories-1', [{ file: 'src/routes/adminRoutes.ts' }]);
    expect(stories.map((s: { id: string }) => s.id)).toEqual(['A_Flag_Thing']);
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
    const groups = summary.filter((p) => p.kind === 'class').map((p) => JSON.parse(readFileSync(p.file, 'utf8')));
    // One hunter a group: a hunter for each class would read the same controllers nine times.
    expect(groups).toHaveLength(2);
    expect(groups.flatMap((g) => g.classes).sort()).toEqual([
      'anti-enumeration', 'auth-gate', 'cache', 'cookies', 'csrf', 'headers', 'pii-logs', 'rate-limit', 'redirects',
    ]);
    for (const g of groups) {
      expect(g.routes).toHaveLength(inv.routes.length);
      expect(g.unparsedRoutes).toHaveLength(1);
    }
    const redirects = groups.find((g) => g.classes.includes('redirects'));
    // A redirect, and personal data: the hits of every class of the group, not of its first.
    expect(redirects.recipeHits.map((h: { file: string }) => h.file)).toEqual(expect.arrayContaining(['src/controllers/thingController.ts', 'src/controllers/homeController.ts']));
    const thing = unitPacks.find((p) => p.body.units.some((u: Unit) => u.file === 'src/controllers/thingController.ts'))!;
    const handlers = thing.body.routes.map((x: Route) => x.handler);
    expect(handlers).toEqual(expect.arrayContaining(['thingController.postKeep', 'thingController.postDrop', 'thingController.getThing']));
  });
});

describe('bug-hunt-inventory: argument guards', () => {
  it('refuses an unknown option, a flag of another mode, a missing required file, and an inventory that is not a hunt\'s', () => {
    // A silently ignored flag would write nowhere, and an inventory from the doc sync's own
    // pass would hunt documents instead of the run's code.
    const unknown = run(['--inventory', '--nope']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unknown option '--nope'");
    const ledger = run(['--inventory', '--from', huntInventory('guard-ledger', []), '--out', join(scratch, 'o.json'), '--ledger', join(scratch, 'l.json')]);
    expect(ledger.status).toBe(2);
    expect(ledger.stderr).toContain('--ledger does not go with --inventory');
    const noOut = run(['--inventory', '--from', huntInventory('guard', [])]);
    expect(noOut.status).toBe(2);
    expect(noOut.stderr).toContain('--inventory needs --out');
    const missing = run(['--pack', '--out', join(scratch, 'x')]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('--pack needs --inventory');
    const docRun = run(['--inventory', '--from', huntInventory('doc', [{ file: 'scripts/clean.sh' }], 'doc'), '--out', join(scratch, 'o.json')]);
    expect(docRun.status).toBe(2);
    expect(docRun.stderr).toContain('is not a hunt inventory');
  });
});

describe('bug-hunt-inventory: the site topic by topic', () => {
  // A second repository: a page one story serves end to end, a scheduled job, a file too large
  // for one hunter, a schema with a rule in it, and code no story reaches.
  let firstRepo = '';
  let ledger = '';
  let work = '';
  let findings = '';

  const storiesDoc = (lending = 'Members lend things.'): string => [
    '# Stories', '', '### M_Lend_Thing', '', lending, '', '### V_Browse_Things', '', 'Visitors browse things.', '',
    '### A_Audit_Things', '', 'Admins audit things.', '', '### M_Trade_Thing', '', 'Members trade things.', '',
  ].join('\n');
  type Topic = {
    name: string; risk: string; stories: string[]; owns?: string[];
    code?: Record<string, string[]>; start?: Record<string, string>;
  };
  const LENDING: Topic = { name: 'Lending', risk: 'high', stories: ['M_Lend_Thing', 'SYS_Sweep_Things', 'M_Trade_Thing'] };
  const BROWSING: Topic = { name: 'Browsing', risk: 'low', stories: ['V_Browse_Things'] };
  const HOSTING: Topic = { name: 'Hosting', risk: 'none', stories: ['A_Audit_Things'] };
  const TOPICS = [LENDING, BROWSING, HOSTING];

  type State = {
    topics?: unknown; stories?: Record<string, { hash: string; done: string[] }>;
    units?: Record<string, string>; rulings?: unknown[]; runs?: unknown[]; reopened?: unknown[];
  };
  const state = (): State => JSON.parse(readFileSync(ledger, 'utf8'));
  const setState = (s: State): void => writeFileSync(ledger, JSON.stringify(s));
  const ok = (args: string[]): string => {
    const r = run(args);
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };
  const refused = (args: string[], why: string): void => {
    const r = run(args);
    expect(r.status, `${args.join(' ')}\n${r.stdout}`).toBe(2);
    expect(r.stderr).toContain(why);
  };
  const status = (...extra: string[]): string => ok(['--stories', '--ledger', ledger, '--work', work, ...extra]);
  const trace = (name: string, stories: string) => {
    const out = join(scratch, `${name}.json`);
    const said = ok(['--trace', '--story', stories, '--ledger', ledger, '--out', out]);
    return { path: out, said, ...JSON.parse(readFileSync(out, 'utf8')) };
  };
  const ids = (units: Array<{ id: string }>): string[] => units.map((u) => u.id).sort();
  const base = (story: string): string[] => ['--story', story, '--ledger', ledger];
  const record = (step: string, story: string, ...extra: string[]): string => ok(['--record-step', step, ...base(story), ...extra]);
  /** Every step before the tests. */
  const hunt = (story: string, ...extra: string[]): void => {
    record('check', story);
    record('answers', story);
    record('hunt', story, '--from', trace(`hunt-${story.split(',')[0]}`, story).path, ...extra);
    record('walk', story);
  };
  const finish = (story: string): string => record('tests', story, '--findings', findings);
  const setFindings = (list: unknown): void => writeFileSync(findings, JSON.stringify({ findings: list }));

  beforeAll(() => {
    firstRepo = repo;
    repo = join(scratch, 'site');
    ledger = join(scratch, 'site-ledger.json');
    work = join(scratch, 'site-work');
    findings = join(work, 'lending', 'findings.json');
    mkdirSync(dirname(findings), { recursive: true });
    startRepo();
    write('src/app.ts', [
      "import { publicRouter } from './routes/publicRoutes';",
      "import { banner } from './middleware/banner';",
      'app.use(banner);',
      "app.use('/', publicRouter);",
      '',
    ].join('\n'));
    write('src/routes/publicRoutes.ts', [
      "import { lendController } from '../controllers/lendController';",
      "import { browseController } from '../controllers/browseController';",
      "import { requireMember } from '../middleware/requireMember';",
      "publicRouter.post('/lend/confirm', requireMember, lendController.postLend);",
      "publicRouter.get('/lend', requireMember, lendController.getLend);",
      "publicRouter.get('/things', browseController.list);",
      '',
    ].join('\n'));
    write('src/middleware/banner.ts', 'export function banner(req, res, next) { next(); }\n');
    write('src/middleware/requireMember.ts', 'export function requireMember(req, res, next) { next(); }\n');
    write('src/controllers/lendController.ts', [
      "import { lendService } from '../services/lendService';",
      'export const lendController = {',
      "  getLend(req, res) { res.render('lend/form', lendService.form()); },",
      '  postLend(req, res) { lendService.lend(req.body.id); },',
      '};',
      '',
    ].join('\n'));
    write('src/controllers/browseController.ts', [
      "import { loans } from '../db/db';",
      "import { things } from '../services/things';",
      'export const browseController = { list(req, res) { res.send([loans.list.all(), things()]); } };',
      '',
    ].join('\n'));
    write('src/services/things.ts', 'export function things() { return []; }\n');
    write('src/services/lendService.ts', [
      "import { loans } from '../db/db';",
      "import { stockService } from './stockService';",
      "import { repair } from './repair';",
      'export const lendService = {',
      '  form() { return { left: stockService.count() }; },',
      '  lend(id) { loans.insert.run(id); },',
      '  mend(id) { repair(id); },',
      '};',
      '',
    ].join('\n'));
    // A service that is an instance of a class: one method used must not reach the others.
    write('src/services/stockService.ts', [
      "import { shelf } from './shelf';",
      "import { scrap } from './scrap';",
      'export class StockService {',
      '  count() { return shelf(); }',
      '  clear() { scrap(); }',
      '}',
      'export const stockService = new StockService();',
      '',
    ].join('\n'));
    write('src/services/shelf.ts', 'export function shelf() { return 3; }\n');
    write('src/services/scrap.ts', 'export function scrap() { return 0; }\n');
    write('src/services/repair.ts', 'export function repair(id) { return id; }\n');
    write('src/services/sweepService.ts', 'export const sweepService = { sweep() { return 1; } };\n');
    write('src/services/jobRegistry.ts', [
      "import { sweepService } from './sweepService';",
      'export const JOBS = [',
      "  { name: 'SYS_Sweep_Things', run: (ctx) => sweepService.sweep(ctx.now) },",
      '];',
      '',
    ].join('\n'));
    write('src/views/lend/form.hbs', "{{> loan-row}}\n<script src=\"{{{asset 'js/lend.js'}}}\" defer></script>\n");
    write('src/views/partials/loan-row.hbs', '<li></li>\n');
    write('src/public/js/lend.js', 'el.innerHTML = value;\n');
    // The real database module is about 9,000 lines; past one hunter's 2,500 a file is
    // taken function by function.
    write('src/db/db.ts', [
      'export const loans = {',
      "  insert: db.prepare('UPDATE loans SET held = ?'),",
      "  list: db.prepare('SELECT * FROM members'),",
      "  drop: db.prepare('DELETE FROM loans'),",
      '};',
      ...Array.from({ length: 9000 }, (_, i) => `// ${i}`),
      '',
    ].join('\n'));
    const long = (name: string, lines: number): void =>
      write(`src/services/${name}.ts`, `export function ${name}() {\n${'  step();\n'.repeat(lines - 2)}}\n`);
    long('sevenThousand', 7000);
    long('fiveThousand', 5000);
    long('thirteenThousand', 13000);
    write('src/services/manyParts.ts', `${Array.from({ length: 30 }, (_, i) => `export function part${i}() { return ${i}; }\n`).join('')}${'//\n'.repeat(2500)}`);
    write('database/schema.sql', [
      'CREATE TABLE loans (id TEXT);',
      '',
      '-- A lent thing is never deleted.',
      'CREATE TRIGGER trg_loans_no_delete',
      'BEFORE DELETE ON loans',
      'BEGIN',
      "  SELECT RAISE(ABORT, 'kept');",
      'END;',
      '',
      'CREATE VIEW loans_open AS',
      'SELECT id FROM loans;',
      '',
    ].join('\n'));
    write('tests/fixtures/crawl/routeStories.ts', [
      'export const ROUTE_STORIES = {',
      "  'GET /lend': { stories: ['M_Lend_Thing'] },",
      "  'POST /lend/confirm': { stories: ['M_Lend_Thing'] },",
      "  'GET /things': { stories: ['V_Browse_Things'] },",
      '};',
      "export const STORIES_WITHOUT_ROUTE = { 'M_Trade_Thing': { status: 'designed-not-deployed' } };",
      '',
    ].join('\n'));
    write('docs/USER_STORIES.md', storiesDoc());
    write('docs/BACKGROUND_JOBS.md', '# Jobs\n\n### SYS_Sweep_Things\n\nSweeps things.\n');
    finishRepo();
  });

  beforeEach(() => {
    setState({ topics: TOPICS, units: {}, rulings: [{ id: 'kept' }] });
    setFindings([]);
    write('docs/USER_STORIES.md', storiesDoc());
  });

  afterAll(() => { repo = firstRepo; });

  it('traces a story to its guards, handlers, services, statements, templates and scripts, and to nothing they do not use', () => {
    // Code the trace misses is never hunted; code it wrongly adds is paid for in every story.
    expect(ids(trace('lend', 'M_Lend_Thing').huntUnits)).toEqual([
      'file:src/controllers/lendController.ts', 'file:src/db/db.ts#loans.insert', 'file:src/middleware/requireMember.ts',
      'file:src/public/js/lend.js', 'file:src/services/lendService.ts', 'file:src/services/shelf.ts', 'file:src/services/stockService.ts',
      'file:src/views/lend/form.hbs', 'file:src/views/partials/loan-row.hbs',
    ]);
    expect(ids(trace('sweep', 'SYS_Sweep_Things').huntUnits)).toEqual(['file:src/services/sweepService.ts']);
  });

  it('tells the hunter of a shared unit which other stories use it, and leaves them off a unit nobody shares', () => {
    // A shared service is read once; a hunter told only of its own story would check it for
    // that story, and nobody would ever check it for the rest.
    const routes = readFileSync(join(repo, 'src/routes/publicRoutes.ts'), 'utf8');
    try {
      write('src/routes/publicRoutes.ts', routes.replace("'/things', ", "'/things', requireMember, "));
      const t = trace('shared', 'M_Lend_Thing');
      const out = join(scratch, 'shared-inv.json');
      ok(['--inventory', '--from', t.path, '--out', out]);
      const users = (f: string): string[] => JSON.parse(readFileSync(out, 'utf8')).units.find((u: Unit) => u.file === f).alsoServes;
      expect(users('src/middleware/requireMember.ts')).toEqual(['V_Browse_Things']);
      expect(users('src/services/lendService.ts')).toEqual([]);
    } finally {
      write('src/routes/publicRoutes.ts', routes);
    }
  });

  it('gives a function of a file too large for one hunter as its own numbered text, and points only at its own lines', () => {
    // Handing over the whole file overloads the hunter; a hint outside the function sends it
    // to read code another story owns.
    const t = trace('large', 'M_Lend_Thing');
    // The hash of the story's own section; another one would call every story changed.
    const hash = createHash('sha256').update('### M_Lend_Thing\n\nMembers lend things.\n').digest('hex');
    expect(t.storyText).toEqual([{ id: 'M_Lend_Thing', file: 'docs/USER_STORIES.md', line: 3, hash }]);
    const insert = t.huntUnits.find((u: { id: string }) => u.id.endsWith('#loans.insert'));
    expect(insert).toMatchObject({ lines: 1, start: 2, end: 2 });
    expect(readFileSync(insert.textPath, 'utf8')).toContain("2\t  insert: db.prepare('UPDATE loans SET held = ?')");
    const out = join(scratch, 'large-inv.json');
    ok(['--inventory', '--from', t.path, '--out', out]);
    const inv = JSON.parse(readFileSync(out, 'utf8'));
    const dbHits = inv.recipeHits.filter((h: { file: string }) => h.file === 'src/db/db.ts');
    expect(dbHits.map((h: { line: number }) => h.line)).toEqual([2]);
    expect(inv.stories.map((s: { id: string }) => s.id)).toEqual(['M_Lend_Thing']);
    expect(inv.routes.map((r: Route) => r.path)).toEqual(['/lend/confirm', '/lend']);
  });

  it('reads code once: neither another story nor a later change to the code brings a hunted unit back', () => {
    // Reading code twice doubles the cost of the check; a fix that made its file due again
    // would never let a topic finish.
    const t = trace('once', 'M_Lend_Thing');
    hunt('M_Lend_Thing', '--tokens', 'opus=1200,sonnet=30');
    const after = state();
    expect(Object.keys(after.units!).sort()).toEqual(ids(t.huntUnits));
    expect(after.runs).toContainEqual(expect.objectContaining({ step: 'hunt', stories: ['M_Lend_Thing'], tokens: { opus: 1200, sonnet: 30 } }));
    expect(after.rulings).toEqual([{ id: 'kept' }]);
    const service = readFileSync(join(repo, 'src/services/lendService.ts'), 'utf8');
    try {
      write('src/services/lendService.ts', `${service}// A fix.\n`);
      expect(trace('again', 'M_Lend_Thing').huntUnits).toEqual([]);
    } finally {
      write('src/services/lendService.ts', service);
    }
    // The other story still gets the statement of the shared file nobody has read.
    expect(ids(trace('browse', 'V_Browse_Things').huntUnits)).toEqual([
      'file:src/controllers/browseController.ts', 'file:src/db/db.ts#loans.list', 'file:src/services/things.ts',
    ]);
  });

  it('names each story, its person and its first page, and moves a story on one step at a time', () => {
    // The maintainer tests the same stories by hand from this list, so a wrong page or a
    // story left out sends them to the wrong place.
    const first = status();
    // The page a person opens, not the address its form posts to.
    expect(first).toMatch(/Lend Thing \| M_Lend_Thing \| member \| \/lend$/m);
    expect(first).toContain('Sweep Things | SYS_Sweep_Things | no one: a background job | no page of its own');
    // Not deployed, and proved elsewhere: neither is offered.
    expect(first).not.toContain('M_Trade_Thing');
    expect(first).not.toContain('A_Audit_Things');
    const after = (step: () => void, next: string): void => {
      step();
      const now = status('--topic', 'Lending');
      expect(now).toMatch(/Text check: 1 of 1 stories[^\n]*\n {4}Sweep Things/);
      expect(now).toMatch(new RegExp(`${next}: 1 of 1 stories[^\\n]*\\n {4}Lend Thing`));
      expect(now).not.toContain('Browsing');
    };
    after(() => record('check', 'M_Lend_Thing'), 'Answers');
    after(() => record('answers', 'M_Lend_Thing'), 'Bug hunt');
    after(() => record('hunt', 'M_Lend_Thing', '--from', trace('steps', 'M_Lend_Thing').path), 'Page walk');
    after(() => record('walk', 'M_Lend_Thing'), 'New tests');
  });

  it('names the next topic in order after the one being worked on, and says when all are finished', () => {
    // A topic left out of the order is never started.
    const first = status();
    expect(first).toContain('Now: Lending');
    expect(first).toContain('Next in order: Browsing');
    expect(first).toContain('Topics after those: none');
    hunt('M_Lend_Thing,SYS_Sweep_Things');
    finish('M_Lend_Thing,SYS_Sweep_Things');
    expect(status()).toContain('Now: Browsing');
    hunt('V_Browse_Things');
    finish('V_Browse_Things');
    expect(status()).toContain('Every topic is finished.');
  });

  it('reads a ledger whose steps carry the joined names, so finished work is not done again', () => {
    // The checked stories would otherwise go back to the start and be paid for twice.
    const { hash } = trace('joined', 'M_Lend_Thing').storyText[0];
    setState({ ...state(), stories: { M_Lend_Thing: { hash, done: ['prepare'] } } });
    expect(status('--topic', 'Lending')).toMatch(/Answers: 1 of 1 stories[^\n]*\n {4}Lend Thing/);
    record('answers', 'M_Lend_Thing');
    expect(state().stories!.M_Lend_Thing.done).toEqual(['check', 'answers', 'hunt']);
  });

  it('leaves a shared file to the topic that owns it, which reads it whole', () => {
    // Read by an earlier topic in passing, the file would be judged against one story's
    // outcomes; read by its owner only where a story was seen to use it, the rest would never
    // be read at all.
    setState({ ...state(), topics: [LENDING, { ...BROWSING, owns: ['src/db/db.ts', 'src/services/shelf.ts'] }, HOSTING] });
    const lend = trace('leaves', 'M_Lend_Thing');
    expect(lend.leftTo).toEqual({ 'file:src/db/db.ts#loans.insert': 'Browsing', 'file:src/services/shelf.ts': 'Browsing' });
    expect(lend.said).toContain('Left to the topic that reads it, Browsing: 2 units');
    expect(ids(lend.huntUnits)).not.toContain('file:src/services/shelf.ts');
    expect(ids(lend.huntUnits)).toContain('file:src/services/lendService.ts');
    expect(ids(trace('owns', 'V_Browse_Things').huntUnits)).toEqual([
      'file:src/controllers/browseController.ts', 'file:src/db/db.ts#loans.drop', 'file:src/db/db.ts#loans.insert',
      'file:src/db/db.ts#loans.list', 'file:src/services/shelf.ts', 'file:src/services/things.ts',
    ]);
  });

  it('gives a topic that leaves shared code only what no other story still to be hunted uses', () => {
    // A topic mostly checked already would otherwise read every other topic's code on the
    // way; left to a topic that has already been hunted, the code would never be read.
    const routes = readFileSync(join(repo, 'src/routes/publicRoutes.ts'), 'utf8');
    try {
      write('src/routes/publicRoutes.ts', routes.replace("'/things', ", "'/things', requireMember, "));
      setState({ ...state(), topics: [{ ...LENDING, leavesShared: true }, BROWSING, HOSTING] });
      const guard = 'file:src/middleware/requireMember.ts';
      const lend = trace('own-only', 'M_Lend_Thing');
      expect(lend.leftTo).toEqual({ [guard]: 'Browsing' });
      expect(ids(lend.huntUnits)).toContain('file:src/services/lendService.ts');
      expect(ids(trace('takes-it', 'V_Browse_Things').huntUnits)).toContain(guard);
      setState({ ...state(), stories: { V_Browse_Things: { hash: 'h', done: ['check', 'answers', 'hunt'] } } });
      expect(ids(trace('nobody-left', 'M_Lend_Thing').huntUnits)).toContain(guard);
    } finally {
      write('src/routes/publicRoutes.ts', routes);
    }
  });

  it('gives each rule of the schema to its owner as a unit, from its comment to its end', () => {
    // The rules decide what a payment or a tier may become; read as one large file they pass
    // the size a hunter holds, and skipped they are never checked at all.
    setState({ ...state(), topics: [{ ...LENDING, owns: ['database/schema.sql'] }, BROWSING, HOSTING] });
    const rules = trace('rules', 'M_Lend_Thing').huntUnits.filter((u: { file: string }) => u.file === 'database/schema.sql');
    expect(rules.map((u: { id: string; start: number; end: number }) => [u.id, u.start, u.end])).toEqual([
      ['file:database/schema.sql#loans_open', 10, 11], ['file:database/schema.sql#trg_loans_no_delete', 3, 8],
    ]);
    expect(readFileSync(rules[1].textPath, 'utf8')).toContain('8\tEND;');
  });

  it('starts a story on the page its topic names, and takes from the topic the code the trace cannot find', () => {
    // A form reached from another page has an address nobody can open, and a story that looks
    // to have no code would pass with its code unread.
    const audit: Topic = { name: 'Audit', risk: 'low', stories: ['A_Audit_Things'] };
    setState({ ...state(), topics: [audit] });
    expect(status()).toMatch(/A_Audit_Things \|[^\n]*\| no page of its own \| no code found/);
    setState({ ...state(), topics: [{ ...audit, start: { A_Audit_Things: '/audit' }, code: { A_Audit_Things: ['src/services/scrap.ts'] } }] });
    expect(status()).toMatch(/A_Audit_Things \| administrator \| \/audit$/m);
    expect(ids(trace('named', 'A_Audit_Things').huntUnits)).toEqual(['file:src/services/scrap.ts']);
  });

  it('brings a finished story back only when its own text changes, and then without a second hunt', () => {
    // Text reworded outside the process was never checked; hunting its code again would pay
    // twice for the same reading.
    hunt('M_Lend_Thing');
    finish('M_Lend_Thing');
    expect(status('--topic', 'Lending')).toContain('Lending (high risk): 1 of 2 stories finished');
    write('docs/USER_STORIES.md', storiesDoc('Members lend and return things.'));
    expect(status('--topic', 'Lending')).toMatch(/Lend Thing \|[^\n]*its text changed since it was checked/);
    refused(['--record-step', 'tests', ...base('M_Lend_Thing'), '--findings', findings], 'the text changed since it was checked: M_Lend_Thing');
    record('check', 'M_Lend_Thing');
    expect(status('--topic', 'Lending')).toMatch(/Answers: 1 of 1 stories[^\n]*\n {4}Lend Thing/);
    // The maintainer's own answers reword a story, and that sends nothing back.
    write('docs/USER_STORIES.md', storiesDoc('Members lend a thing, then return it.'));
    record('answers', 'M_Lend_Thing');
    expect(status('--topic', 'Lending')).toMatch(/Page walk: 1 of 1 stories[^\n]*\n {4}Lend Thing/);
    record('walk', 'M_Lend_Thing');
    // Nor does a ruling made on the walk, once its answer is recorded.
    write('docs/USER_STORIES.md', storiesDoc('Members lend a thing and see it is lent.'));
    record('answers', 'M_Lend_Thing');
    expect(status('--topic', 'Lending')).toMatch(/New tests: 1 of 1 stories[^\n]*\n {4}Lend Thing/);
  });

  it('names a story whose text changed, however far down the order its topic is', () => {
    // Seen only when its topic comes up, a story reworded by other work stays unchecked for weeks.
    setState({ ...state(), topics: [{ name: 'Audit', risk: 'low', stories: ['A_Audit_Things'] }, BROWSING, LENDING] });
    record('check', 'M_Lend_Thing');
    expect(status()).not.toContain('Text changed');
    write('docs/USER_STORIES.md', storiesDoc('Members lend and return things.'));
    expect(status()).toContain('Text changed since it was checked: M_Lend_Thing (Lending)');
  });

  it('waits for a session that is recording, and keeps what it wrote', async () => {
    // Two sessions recording at once would otherwise each write back what it read, and the
    // work of one would be done and paid for again.
    const lock = `${ledger}.lock`;
    writeFileSync(lock, '');
    const second = spawn(TSX, [SCRIPT, '--record-step', 'check', ...base('M_Lend_Thing')], { cwd: repo });
    let said = '';
    const ended = new Promise<number | null>((done) => { second.on('close', done); });
    try {
      await Promise.race([ended, new Promise<void>((seen) => {
        second.stderr.on('data', (d: Buffer) => { said += d; if (said.includes('waiting for another session')) seen(); });
      })]);
      expect(said).toContain('waiting for another session');
      setState({ ...state(), stories: { V_Browse_Things: { hash: 'h', done: ['check'] } } });
      rmSync(lock);
      expect(await ended).toBe(0);
    } finally {
      rmSync(lock, { force: true });
      second.kill('SIGKILL');
    }
    expect(Object.keys(state().stories!).sort()).toEqual(['M_Lend_Thing', 'V_Browse_Things']);
    // A run that ended, refused ones included, leaves nothing for the next to wait for.
    refused(['--record-step', 'walk', ...base('M_Lend_Thing')], 'the answers step comes first for: M_Lend_Thing');
    expect(existsSync(lock)).toBe(false);
  });

  it('counts the serious findings nobody has settled, and finishes no story while any finding is open', () => {
    // A topic recorded as finished with a finding open is a known bug launched unnoticed.
    hunt('M_Lend_Thing');
    const open = [{ title: 'Lent twice', severity: 'high' }, { title: 'Wrong total', severity: 'medium' }, { title: 'Odd gap', severity: 'low' }];
    setFindings(open);
    expect(status()).toContain('Not settled, medium or worse: 2 in lending');
    refused(['--record-step', 'tests', ...base('M_Lend_Thing'), '--findings', findings], '3 finding(s) not settled, the first: Lent twice');
    setFindings(open.map((f) => ({ ...f, settled: 'fixed' })));
    expect(status()).not.toContain('Not settled');
    finish('M_Lend_Thing');
    // A finding nobody can rank would drop out of the count above.
    setFindings([{ title: 'No rank', severity: 'bad' }]);
    refused(['--stories', '--ledger', ledger, '--work', work], 'each finding needs a title and a severity');
  });

  it('lists the code no story reaches, and a deployed story no topic holds', () => {
    // Either one left unsaid is never checked before launch.
    setState({ ...state(), topics: TOPICS.slice(0, 2) });
    const out = join(scratch, 'unreached.txt');
    expect(status('--unreached', out)).toContain('In no topic: A_Audit_Things');
    const left = readFileSync(out, 'utf8').split('\n').map((l) => l.split('\t')[1]);
    expect(left).toEqual(expect.arrayContaining([
      'src/services/repair.ts', 'src/services/scrap.ts', 'src/middleware/banner.ts', 'src/db/db.ts#loans.drop',
    ]));
    for (const f of ['src/services/shelf.ts', 'src/services/things.ts', 'src/db/db.ts#loans.insert', 'src/services/sweepService.ts']) {
      expect(left).not.toContain(f);
    }
    // Code left unread by a finished hunt has no other way back to a reader.
    setState({ ...state(), stories: { V_Browse_Things: { hash: 'h', done: ['check', 'answers', 'hunt'] } } });
    status('--unreached', out);
    expect(readFileSync(out, 'utf8')).toContain('src/services/things.ts');
  });

  it('lists a general rule no topic holds, gives it to every hunter, and brings back only the rule that changed', () => {
    // A rule under no story's heading is otherwise given to nobody, and the site breaks it unseen.
    const withRules = (money: string): string => [
      '# Stories', '', 'What this document is.', '', '## Table of Contents', '', '- Lending', '',
      '# 1. Global Behaviors', '', 'Rules for every story.', '', 'Times: every time is in UTC.', '',
      `Money: ${money}`, '', 'More about money, under no label.', '',
      '# 2. Later', '', '<< V2 SCOPE >> Not yet.', '',
      '# 3. Lending', '', '## 3.1 Things', '', 'Only members lend.', '', storiesDoc().replace('# Stories\n\n', ''),
      '# 4. Members', '', 'A member is a person.', '',
    ].join('\n');
    write('docs/USER_STORIES.md', withRules('any currency.'));
    expect(status()).toContain('In no topic: RULE_Times, RULE_Money, RULE_Things, RULE_Members\n');
    // The rules under a heading go only to its own stories; the global ones go to a job too.
    const t = trace('rules-lend', 'M_Lend_Thing');
    expect(ids(t.rules)).toEqual(['RULE_Money', 'RULE_Things', 'RULE_Times']);
    expect(ids(trace('rules-job', 'SYS_Sweep_Things').rules)).toEqual(['RULE_Money', 'RULE_Times']);
    // Lines a hunter can open: a rule keeps the paragraphs after it, and the opening line is kept.
    const text = withRules('any currency.').split('\n');
    const linesOf = (id: string): string => {
      const r = t.rules.find((x: { id: string }) => x.id === id);
      return text.slice(r.line - 1, r.end).join('\n');
    };
    expect(linesOf('RULE_Times')).toContain('Rules for every story.');
    expect(linesOf('RULE_Times')).not.toContain('any currency.');
    expect(linesOf('RULE_Money')).toContain('More about money, under no label.');
    expect(linesOf('RULE_Money')).not.toContain('Not yet.');
    const inv = join(scratch, 'rules-inv.json');
    const out = join(scratch, 'rules-packs');
    ok(['--inventory', '--from', t.path, '--out', inv]);
    ok(['--pack', '--inventory', inv, '--out', out]);
    const packs: Pack[] = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).packs;
    expect(new Set(packs.map((p) => p.kind))).toEqual(new Set(['class', 'units']));
    for (const p of packs) expect(ids(JSON.parse(readFileSync(p.file, 'utf8')).rules ?? []), p.file).toEqual(['RULE_Money', 'RULE_Things', 'RULE_Times']);

    const rules = 'RULE_Times,RULE_Money,RULE_Things,RULE_Members';
    setState({ ...state(), topics: [{ name: 'Rules', risk: 'high', stories: rules.split(',') }, ...TOPICS] });
    // A rule has no code of its own, and that is no fault of its topic.
    expect(status('--topic', 'Rules')).not.toContain('no code found');
    expect(trace('rules-only', rules).said).not.toContain('No code found');
    hunt(rules);
    finish(rules);
    expect(status('--topic', 'Rules')).toContain('4 of 4 stories finished');
    write('docs/USER_STORIES.md', withRules('dollars only.'));
    const after = status('--topic', 'Rules');
    expect(after).toContain('3 of 4 stories finished');
    expect(after).toContain('| RULE_Money |');
    expect(after).not.toContain('| RULE_Times |');
    // Two parts under one name would leave one of them unread, so the script stops instead.
    write('docs/USER_STORIES.md', `${withRules('any currency.')}\n# 5. Members\n\nSomething else.\n`);
    refused(['--stories', '--ledger', ledger, '--work', work], 'both named RULE_Members');
  });

  it('checks the text of a topic whole, and splits only its hunt, in its own order, at what one session holds', () => {
    // Two stories that contradict each other, read in different sessions, are never compared; and
    // a hunt too large runs a session out of room before its findings are written down.
    const many = Array.from({ length: 11 }, (_, i) => `M_Extra_${i}`);
    write('docs/USER_STORIES.md', `${storiesDoc()}\n${many.map((id) => `### ${id}\n\nText.\n`).join('\n')}`);
    const topic = (stories: string[], code = {}): void => setState({ ...state(), topics: [{ name: 'Many', risk: 'high', stories, code }] });
    topic(many);
    expect(status()).toContain('Text check: 11 of 11 stories\n');
    expect(status()).toContain('M_Extra_10');
    record('check', many.join(','));
    record('answers', many.join(','));
    expect(status()).toContain('Bug hunt: 10 of 11 stories');
    expect(status()).not.toContain('M_Extra_10');
    const code = { M_Extra_0: ['src/services/sevenThousand.ts'], M_Extra_1: ['src/services/fiveThousand.ts'], M_Extra_2: ['src/services/things.ts'], M_Extra_3: ['src/services/thirteenThousand.ts'] };
    // Exactly at the 12,000 lines a session holds is one part; one line more is not.
    topic(['M_Extra_0', 'M_Extra_1', 'M_Extra_2'], code);
    expect(status()).toContain('Bug hunt: 2 of 3 stories; 12000 lines of code nobody has hunted\n');
    topic(['M_Extra_3', 'M_Extra_0'], code);
    expect(status()).toContain('Bug hunt: 1 of 2 stories; 13000 lines of code nobody has hunted, over the 12000 one session holds');
  });

  it('replaces a ruling given again, names it, and says when no cost was given', () => {
    // Two answers under one id leave a hunter to pick the one the maintainer took back; a step
    // recorded without its cost goes unnoticed until the next stage has nothing to compare with.
    const rulings = join(scratch, 'rulings.json');
    const give = (list: unknown): void => writeFileSync(rulings, JSON.stringify({ rulings: list }));
    record('check', 'M_Lend_Thing');
    give([{ id: 'limit', ruling: 'three at once' }]);
    const first = record('answers', 'M_Lend_Thing', '--rulings', rulings, '--tokens', 'opus=5');
    expect(first).not.toContain('replaced');
    expect(first).toContain('cost: opus=5\n');
    give([{ id: 'limit', ruling: 'five at once' }]);
    const again = record('answers', 'M_Lend_Thing', '--rulings', rulings);
    expect(again).toContain('rulings replaced: limit; cost: not given\n');
    expect(state().rulings).toEqual([{ id: 'kept' }, { id: 'limit', ruling: 'five at once' }]);
  });

  it('packs the parts of one large file together, with its stories and without the rulings about other files', () => {
    // Counted as files, the statements of one module would each fill a twelfth of a hunter; every
    // ruling about other code is wasted reading; and a ruling about what a person should get names
    // no file, so left out it is reported again as a bug.
    setState({ ...state(), topics: [{ ...LENDING, code: { SYS_Sweep_Things: ['src/services/manyParts.ts'] } }, BROWSING, HOSTING],
      rulings: [{ text: 'manyParts keeps its order' }, { text: 'thingController answers late' }, { text: 'a member may lend to anyone' }] });
    const t = trace('parts', 'SYS_Sweep_Things');
    expect(t.huntUnits.length).toBeGreaterThan(20);
    const inv = join(scratch, 'parts-inv.json');
    const out = join(scratch, 'parts-packs');
    ok(['--inventory', '--from', t.path, '--out', inv]);
    ok(['--pack', '--inventory', inv, '--out', out]);
    const summary: Pack[] = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).packs;
    expect(summary).toHaveLength(1);
    const pack = JSON.parse(readFileSync(summary[0].file, 'utf8'));
    expect(pack.stories).toEqual(['SYS_Sweep_Things']);
    expect(pack.rulings).toEqual([{ text: 'manyParts keeps its order' }, { text: 'a member may lend to anyone' }]);
  });

  it('sets the topics only when each story and shared file exists and has one topic, and keeps the rest of the ledger', () => {
    const file = join(scratch, 'topics.json');
    const set = (topics: unknown): string[] => {
      writeFileSync(file, JSON.stringify(topics));
      return ['--set-topics', file, '--ledger', ledger];
    };
    const a = { name: 'A', risk: 'high', stories: ['M_Lend_Thing'], owns: ['src/services/shelf.ts'] };
    refused(set([{ ...a, stories: ['M_Nope'] }]), 'no such story: M_Nope');
    refused(set([a, { ...a, name: 'B', owns: [] }]), 'in two topics: M_Lend_Thing');
    refused(set([a, { ...a, name: 'B', stories: ['V_Browse_Things'] }]), 'in two topics: src/services/shelf.ts');
    refused(set([{ ...a, risk: 'some' }]), 'a risk of high, low or none');
    refused(set([{ ...a, owns: ['src/nope.ts'] }]), 'not application code: src/nope.ts');
    refused(set([{ ...a, code: { M_Lend_Thing: ['src/nope.ts'] } }]), 'not application code: src/nope.ts');
    refused(set([{ ...a, start: { V_Browse_Things: '/things' } }]), 'not a story of A: V_Browse_Things');
    ok(set([a]));
    expect(state()).toMatchObject({ topics: [{ name: 'A' }], rulings: [{ id: 'kept' }] });
  });

  it('puts a file back to be read once more only when it was read and a reason is given', () => {
    // Reading twice is the cost this ledger exists to avoid, so each exception says why.
    hunt('M_Lend_Thing');
    const again = (file: string, ...why: string[]): string[] => ['--reopen', file, '--ledger', ledger, ...why];
    refused(again('src/services/lendService.ts'), '--reopen needs --why');
    refused(again('src/services/things.ts', '--why', 'x'), 'not read yet: src/services/things.ts');
    ok(again('src/services/lendService.ts,src/db/db.ts', '--why', 'read with no outcomes'));
    expect(ids(trace('reopened', 'M_Lend_Thing').huntUnits)).toEqual(['file:src/db/db.ts#loans.insert', 'file:src/services/lendService.ts']);
    expect(state().reopened).toEqual([expect.objectContaining({ why: 'read with no outcomes' })]);
  });

  it("counts a session's cost with its helper agents and re-read tokens, each reply once", () => {
    // A count that misses the helpers or the re-reads hides most of what a stage spent.
    const reply = (id: string, model: string, fresh: number, again: number, out: number): string => JSON.stringify({
      type: 'assistant',
      message: { id, model, usage: { input_tokens: 1, cache_creation_input_tokens: fresh, cache_read_input_tokens: again, output_tokens: out } },
    });
    const record = join(scratch, 'sitting.jsonl');
    writeFileSync(record, [
      reply('a', 'claude-opus-5-5', 100, 1000, 2), reply('a', 'claude-opus-5-5', 100, 1000, 9),
      reply('b', 'claude-opus-5-5', 10, 2000, 5), '{"message":{"usage"',
    ].join('\n'));
    const helpers = join(scratch, 'sitting', 'subagents', 'run');
    mkdirSync(helpers, { recursive: true });
    writeFileSync(join(helpers, 'one.jsonl'), reply('c', 'claude-sonnet-5-5', 40, 300, 4));
    const r = run(['--cost', '--session', record]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('new: opus=126,sonnet=45\nread again: opus=3000,sonnet=300\nreplies: 3, helper agents: 1\n');
    refused(['--cost', '--session', join(scratch, 'absent.jsonl')], 'no session record at');
  });

  it('refuses a step, story or hunt it cannot stand behind', () => {
    // Each of these would otherwise record work that was not done.
    const lend = base('M_Lend_Thing');
    const both = trace('both', 'M_Lend_Thing,SYS_Sweep_Things').path;
    refused(['--record-step', 'guess', ...lend], "no step 'guess'");
    refused(['--record-step', 'hunt', ...lend], '--from goes with the hunt step');
    refused(['--record-step', 'check', ...lend, '--from', both], '--from goes with the hunt step');
    refused(['--record-step', 'answers', ...lend], 'the check step comes first for: M_Lend_Thing');
    refused(['--record-step', 'check', ...lend, '--tokens', 'opus'], '--tokens takes model=number');
    record('check', 'M_Lend_Thing');
    refused(['--record-step', 'hunt', ...lend, '--from', both], 'the answers step comes first for: M_Lend_Thing');
    record('answers', 'M_Lend_Thing');
    refused(['--record-step', 'hunt', ...lend, '--from', trace('other', 'V_Browse_Things').path], 'that hunt read the code of: V_Browse_Things');
    // Recording one of the two would leave the other's code marked as read.
    refused(['--record-step', 'hunt', ...lend, '--from', both], 'that hunt read the code of: M_Lend_Thing, SYS_Sweep_Things');
    refused(['--record-step', 'tests', ...lend], 'the tests step needs --findings');
    refused(['--trace', '--story', 'M_Nope', '--ledger', ledger, '--out', join(scratch, 'n.json')], 'no such story: M_Nope');
    refused(['--stories', '--ledger', ledger, '--work', work, '--topic', 'Nope'], "no topic 'Nope'");
    refused(['--stories', '--ledger', join(scratch, 'absent.json'), '--work', work], 'no ledger at');
    refused(['--stories', '--ledger', ledger, '--work', work, '--findings', 'x'], '--findings does not go with --stories');
  });
});
