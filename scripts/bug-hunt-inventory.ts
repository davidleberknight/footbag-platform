/**
 * Story and bug hunt inventory: the deterministic half of checking the site topic by topic.
 *
 * Working out which code a story reaches, which of it has been read, what guards each route
 * and where the risky calls sit is mechanical, so this script does it exactly, for no model
 * tokens, and hands every session the part it needs.
 *
 * The unit of work is a topic: one kind of person doing one thing. The hunt ledger holds the
 * state: `topics` (the maintainer's order; each a name, a risk and its stories, and where
 * needed `owns`, the shared files it reads for everyone, `leavesShared`, for a topic that
 * reads only what no other story uses, `code`, the files of a story the trace cannot follow,
 * and `start`, the page a story begins on), `stories` (each one's text
 * hash and the steps done), `units` (code read), `rulings`, `runs` (each step's tokens by
 * model) and `reopened`.
 *
 * A story has five steps, in order: check (its text for staleness), answers (the maintainer's),
 * hunt (its unread code), walk (its pages, as the person it serves, and the fixes) and tests.
 * Steps of different topics run side by side. A topic with no risk to check here (one proved elsewhere) is never offered.
 *
 * A code unit is hunted once, by the topic that owns its file or else by the first to reach it.
 * A later change to it, a fix included, never makes it due again: the session that changes
 * code checks it. A story is checked again only when its own text no longer matches the text
 * it was checked against.
 *
 * Text outside every story (each global rule, a section's opening) is an item too, named
 * `RULE_...`, placed in a topic and taken through the steps like a story, so a changed rule
 * makes only itself due. It has no code of its own; every hunt it applies to is given it.
 *
 * Modes:
 *   --stories --ledger <file> --work <dir> [--topic <name>] [--unreached <file>]
 *       The topic to work on now and the next in order (or the one named), by the topics'
 *       order alone, never by which files two sessions would both change: for each open step its stories, who the person is and where to start in the
 *       browser, and for the hunt the lines still to read. A hunt takes the stories in the
 *       topic's order up to what one session holds; every other step takes them all. Lists every
 *       story of any topic whose text changed since it was checked, the serious findings under `--work` that nobody has
 *       settled, and a deployed story or general rule in no topic. `--unreached` writes the application code
 *       nobody has read and no story still to be hunted brings, so it is never missed.
 *   --trace --story <ids> --ledger <file> --out <file>
 *       The hunt inventory of the named stories: where each one's text is and its hash
 *       (`storyText`), the lines of each general rule that holds for them (`rules`), and
 *       every code unit to read, each with the
 *       path of its text and the other stories using it, since a shared unit is read this once
 *       for all of them. A file another topic owns is left to it, and said so. A file larger
 *       than one hunter's pack is taken function by function, the schema rule by rule.
 *   --record-step <check|answers|hunt|walk|tests> --story <ids> --ledger <file>
 *       [--from <hunt inventory>] [--findings <file>] [--rulings <file>] [--tokens <model=n,...>]
 *       Record a step done for the named stories, once the steps before it are. Only `check`
 *       and `answers` accept a story whose text has changed. `hunt` needs `--from`, names every
 *       story that hunt was made for, and records its units as read. `tests` needs
 *       `--findings` and is refused while one is not settled. The ledger is read again just
 *       before it is written, and held until then, so another session's step is kept. A ruling given again
 *       replaces the one with its id, and is named.
 *   --set-topics <file> --ledger <file>
 *       Set the maintainer's approved topics, in order. Every story must exist, in one topic
 *       only, and every file named must be application code.
 *   --reopen <files> --why <reason> --ledger <file>
 *       Put files already read back to be read once more, with the reason kept.
 *   --inventory --from <hunt inventory> --out <file>
 *       Give each unit of the hunt inventory its risk rank, model, owning skill and
 *       search-recipe hits. Build the route-by-middleware matrix of the whole application
 *       (each route's full guard chain: the application's own middleware, its router's, and
 *       its own), keep the run's routes, and list the run's stories. A route
 *       declaration the parser cannot read is listed, never dropped.
 *   --pack --inventory <file> --out <dir>
 *       Cut the run into work packs: packs of units, every unit in exactly one, each
 *       carrying its files' routes and recipe hits, the stories it serves, the run's general
 *       rules, every ruling but
 *       those about other files, and at most PACK_MAX_LINES lines of unit text (a single larger unit is a
 *       pack alone); and, only when the run holds a route, one pack per group of cross-cutting
 *       classes carrying the run's routes, general rules and those classes' recipe hits. Writes one file per
 *       pack and a summary.
 *   --cost [--session <record file>]
 *       What a session has cost so far, its helper agents included, by model: tokens newly
 *       read or written, in the form `--tokens` takes, and tokens read again from the cache,
 *       which grow with every call a long session makes. Defaults to the session running it.
 *
 * Rank decides which model hunts a unit and in what order, never whether it is hunted.
 *
 * Read-only against the repository: it writes only the files its flags name. Refuses an
 * unknown mode or option, a missing required flag, and an inventory that is not a hunt's.
 *
 * Run: npx tsx scripts/bug-hunt-inventory.ts <mode> [flags]
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

import { CodeGraph } from './lib/story-trace';

const STORIES_DOC = 'docs/USER_STORIES.md';
const JOBS_DOC = 'docs/BACKGROUND_JOBS.md';
const APP = 'src/app.ts';
const ROUTES_DIR = 'src/routes/';
const CONTROLLERS_DIR = 'src/controllers/';
// Every served route's stories, kept complete by the route-wiring crawl.
const ROUTE_STORIES = 'tests/fixtures/crawl/routeStories.ts';
const JOB_REGISTRY = 'src/services/jobRegistry.ts';

const SCHEMA = 'database/schema.sql';

// The code a visitor, member or administrator reaches: not the test harness, styles or types.
const SITE_CODE = /^src\/(?!testkit\/|dev-bootstrap\/|types\/).*\.(ts|hbs)$|^src\/public\/js\/.*\.js$|^database\/schema\.sql$/;
const STEPS = ['check', 'answers', 'hunt', 'walk', 'tests'] as const;
type Step = (typeof STEPS)[number];
const STEP_NAMES: Record<Step, string> = { check: 'Text check', answers: 'Answers', hunt: 'Bug hunt', walk: 'Page walk', tests: 'New tests' };
// A ledger can hold these two names, each of which covered several of the steps.
const JOINED_STEPS: Record<string, Step[]> = { prepare: ['check', 'hunt'], sitting: ['answers', 'walk', 'tests'] };
const SEVERITIES = ['catastrophic', 'high', 'medium', 'low'];
// What one session holds: a hunt of 13,000 to 15,000 lines has left about twenty findings.
const TOPIC_STORIES = 10;
const TOPIC_LINES = 12000;
// A session holds the ledger for seconds; past this, the one that held it was killed.
const LOCK_WAIT_MS = 60_000;
// Past this many, the other stories using a shared unit are counted, not named.
const SHARED_NAMED = 12;
// Who the person is, from the story's prefix.
const PEOPLE: Record<string, string> = {
  V: 'visitor', M: 'member', EO: 'event organizer', CL: 'club leader', GO: 'group owner', A: 'administrator', SYS: 'no one: a background job',
  RULE: 'everyone: a general rule',
};

// The application code the route matrix is built from, whatever the run hunts, so every
// route's middleware chain and named path constants resolve.
const APP_CODE = /^src\/.*\.ts$/;
const PACK_MAX_FILES = 12;
// One hunter's reading, in lines of unit text: the size of one doc sync reader's pack, so
// a hunter reads its files whole and keeps room for its probes and the catalog.
const PACK_MAX_LINES = 2500;

// The rank rule the hunt uses: the cost of a defect in the file. Five is a surface where
// a defect reaches identity, money, privacy or an action that cannot be taken back; four a
// write path or code shaping member or migrated data; three a read path rendering member
// data; two any other application or operational code; one content and styling.
const RANK5 = /(^database\/|auth|session|password|jwt|token|captcha|origin|csrf|payment|stripe|donat|reconcil|erasure|delet|export|privacy|deceas|claim|identity|bootstrap|arming|adminRole|deploy|cutover|restore|backup|credential|secret|kms|signing|email|outbox|broadcast|mail|\bses|sns)/i;
const WRITES = /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i;
const MEMBER_DATA = /(member|profile|roster|club|event|history|hof|player|legacy_data\/|pipeline|loader)/i;
const RANK1 = /^(src\/content\/|src\/public\/css\/|src\/views\/(legal|ifpa|rules|equipment|net)\/)/;

/**
 * The search recipes: accelerators that point a hunter at the lines worth reading, never
 * findings on their own. Each names the trees it reads and the classes it serves.
 */
const RECIPES: Array<{ name: string; re: RegExp; roots: RegExp; classes: string[] }> = [
  { name: 'routes-and-guards', re: /router\.(get|post|put|patch|delete)|requireAuth|requireAdmin|requireMember|requireTier1Benefits|requireOriginPin|rateLimitHit/, roots: /^src\//, classes: ['auth-gate', 'csrf', 'rate-limit'] },
  { name: 'redirects-cookies-headers', re: /res\.redirect|res\.cookie|clearCookie|setHeader\(|Cache-Control|Content-Security-Policy/, roots: /^src\//, classes: ['redirects', 'cookies', 'cache', 'headers'] },
  { name: 'sql-and-transactions', re: /db\.prepare|transaction\(|UPDATE audit_entries|DELETE FROM audit_entries|UPDATE member_tier_grants/, roots: /^src\//, classes: [] },
  { name: 'unescaped-template-output', re: /\{\{\{|<script|on[a-zA-Z]+="|style="/, roots: /^src\/views\//, classes: ['headers'] },
  { name: 'secrets-and-pii', re: /password|token|secret|api[_-]?key|metadata_json|logger\.|redact|private[_-]?key|sk_live|whsec|birth|phone/i, roots: /^(src|scripts)\//, classes: ['pii-logs'] },
  { name: 'member-joins-skipping-views', re: /FROM members\b|JOIN members\b/, roots: /^src\/db\/db\.ts$/, classes: [] },
  { name: 'outbound-shell-and-paths', re: /fetch\(|https?\.request|child_process|exec\(|spawn\(|readFile|writeFile|\.\.\//, roots: /^src\//, classes: [] },
  { name: 'runtime-reads', re: /readFileSync|readdirSync|existsSync|process\.cwd/, roots: /^src\//, classes: [] },
  { name: 'infrastructure-posture', re: /AdministratorAccess|0\.0\.0\.0\/0|prevent_destroy|SecureString|"\*"/, roots: /^terraform\//, classes: [] },
  { name: 'operational-script-hazards', re: /set -e|pipefail|trap |rm -rf|DELETE FROM|--force/, roots: /^scripts\/.*\.sh$/, classes: [] },
  { name: 'client-side-script', re: /innerHTML|insertAdjacentHTML|eval\(|localStorage|sessionStorage|fetch\(/, roots: /^src\/public\/js\//, classes: [] },
];

// The classes checked once across the run's route matrix rather than file by file, because
// each one is a property of how every route is guarded, and a file-by-file pass would re-sweep
// it partially in every pack. Each group is one hunter, since every class reads the same
// controllers.
const CROSS_CUTTING: Record<string, string[]> = {
  access: ['auth-gate', 'csrf', 'rate-limit', 'anti-enumeration'],
  response: ['cache', 'cookies', 'redirects', 'pii-logs', 'headers'],
};

interface Unit {
  id: string; file: string; textPath: string; hash: string; slices: string[]; alsoServes: string[];
  rank: number; model: string; skill: string; lines: number; recipeHits: number;
}
// A story or job; or, with its last line and the stories it is `over`, a general rule.
interface Section { id: string; file: string; line: number; hash: string; end?: number; over?: string[] }
interface HuntUnit { id: string; file: string; hash: string; lines: number; textPath: string; slices?: string[]; alsoServes?: string[]; start?: number; end?: number }
interface Topic {
  name: string; risk: 'high' | 'low' | 'none'; stories: string[];
  owns?: string[]; leavesShared?: boolean; code?: Record<string, string[]>; start?: Record<string, string>;
}
interface Finding { title: string; severity: string; settled?: string }
interface StoryState { hash: string; done: Step[] }
interface Ledger {
  topics?: Topic[]; stories?: Record<string, StoryState>; units?: Record<string, string>;
  rulings?: unknown[]; runs?: unknown[]; [other: string]: unknown;
}
interface Route {
  verb: string; path: string; router: string; middleware: string[]; handler: string; stories: string[];
  handlerFile: string | null; handlerLine: number | null; file: string; line: number;
}
interface Hit { recipe: string; file: string; line: number; text: string }

function usage(code: number): never {
  (code === 0 ? process.stdout : process.stderr).write(
    'Usage: npx tsx scripts/bug-hunt-inventory.ts --stories --ledger <file> --work <dir> [--topic <name>] [--unreached <file>]\n' +
    '       npx tsx scripts/bug-hunt-inventory.ts --trace --story <ids> --ledger <file> --out <file>\n' +
    '       npx tsx scripts/bug-hunt-inventory.ts --record-step <check|answers|hunt|walk|tests> --story <ids> --ledger <file>\n' +
    '             [--from <hunt inventory>] [--findings <file>] [--rulings <file>] [--tokens <model=n,...>]\n' +
    '       npx tsx scripts/bug-hunt-inventory.ts --set-topics <file> --ledger <file>\n' +
    '       npx tsx scripts/bug-hunt-inventory.ts --reopen <files> --why <reason> --ledger <file>\n' +
    '       npx tsx scripts/bug-hunt-inventory.ts --inventory --from <hunt inventory> --out <file>\n' +
    '       npx tsx scripts/bug-hunt-inventory.ts --pack --inventory <file> --out <dir>\n' +
    '       npx tsx scripts/bug-hunt-inventory.ts --cost [--session <record file>]\n',
  );
  process.exit(code);
}

function fail(message: string): never {
  process.stderr.write(`bug-hunt-inventory: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv: string[]): { mode: string; flags: Record<string, string> } {
  const modes = ['--inventory', '--pack', '--stories', '--trace', '--record-step', '--set-topics', '--reopen', '--cost'];
  const takesValue = ['record-step', 'set-topics', 'reopen'];
  const valued = ['--out', '--from', '--inventory', '--ledger', '--story', '--work', '--topic', '--unreached', '--findings', '--rulings', '--tokens', '--why', '--session'];
  let mode = '';
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') usage(0);
    if (modes.includes(a) && !(a === '--inventory' && mode === 'pack')) {
      if (mode) usage(2);
      mode = a.slice(2);
      if (takesValue.includes(mode) && argv[i + 1]) flags[mode] = argv[++i];
    } else if (valued.includes(a) && argv[i + 1]) {
      flags[a.slice(2)] = argv[++i];
    } else {
      fail(`unknown option '${a}'`);
    }
  }
  if (!mode) usage(2);
  const need: Record<string, string[]> = {
    inventory: ['from', 'out'], pack: ['inventory', 'out'], stories: ['ledger', 'work'], trace: ['story', 'ledger', 'out'],
    'record-step': ['record-step', 'story', 'ledger'], 'set-topics': ['set-topics', 'ledger'], reopen: ['reopen', 'why', 'ledger'],
    cost: [],
  };
  const may: Record<string, string[]> = { cost: ['session'], stories: ['topic', 'unreached'], 'record-step': ['from', 'findings', 'rulings', 'tokens'] };
  for (const f of need[mode]) if (!flags[f]) fail(`--${mode} needs --${f}`);
  for (const f of Object.keys(flags)) if (![...need[mode], ...(may[mode] ?? [])].includes(f)) fail(`--${f} does not go with --${mode}`);
  return { mode, flags };
}

function git(args: string[], root: string): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
}

function read(root: string, rel: string): string {
  const abs = path.join(root, rel);
  return existsSync(abs) ? readFileSync(abs, 'utf8') : '';
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

function rankOf(file: string, text: string, handlesWrite: boolean): number {
  if (RANK1.test(file)) return 1;
  if (RANK5.test(file)) return 5;
  if (handlesWrite || WRITES.test(text) || (/^(legacy_data|freestyle)\//.test(file) && MEMBER_DATA.test(file))) return 4;
  if (/^src\/(controllers|services|views)\//.test(file) && MEMBER_DATA.test(file)) return 3;
  return 2;
}

// Which skill hunts a unit: the freestyle hunt owns trick content, the pipeline hunt runs
// under the pipeline invariant gate, everything else is this hunt's.
function skillOf(file: string): string {
  if (/^(freestyle\/|src\/content\/freestyle)/.test(file)) return 'freestyle-bug-hunt';
  if (file.startsWith('legacy_data/')) return 'pipeline';
  return 'bug-hunt';
}

/** Split a call's argument list at its top-level commas. */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (const ch of s) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const nameOf = (arg: string): string => arg.replace(/\(.*$/s, '').trim();

/**
 * Every route with its whole guard chain, in the order Express runs it: the application's
 * own middleware registered before the router is mounted, the router's own `use`, then the
 * route's. A declaration spanning lines is joined up to its closing `);`.
 */
function routeMatrix(root: string, files: string[]): { routes: Route[]; unparsed: Array<{ file: string; line: number; text: string }> } {
  // A path written as a named constant resolves to the constant's value.
  const constants = new Map<string, string>();
  for (const f of files.filter((x) => x.startsWith('src/') && x.endsWith('.ts'))) {
    for (const m of read(root, f).matchAll(/export const ([A-Z][A-Z0-9_]*)\s*=\s*'([^']+)'/g)) constants.set(m[1], m[2]);
  }
  // The stories each route serves, so a hunter is handed the expected outcomes its routes
  // must meet; a route the ledger gives none carries an empty list.
  const storiesFor = new Map<string, string[]>();
  for (const m of read(root, ROUTE_STORIES).matchAll(/'((?:GET|POST|PUT|PATCH|DELETE) [^']+)':\s*\{\s*stories:\s*\[([^\]]*)\]/g)) {
    storiesFor.set(m[1], [...m[2].matchAll(/'([^']+)'/g)].map((s) => s[1]));
  }
  const appLines = read(root, APP).split('\n');
  const mounts = new Map<string, { prefix: string; line: number }>();
  const appUses: Array<{ name: string; line: number }> = [];
  appLines.forEach((l, i) => {
    const m = /\bapp\.use\(\s*(?:'([^']*)'\s*,\s*)?([A-Za-z_$][\w$.]*)/.exec(l);
    if (!m) return;
    if (/Router$/.test(m[2])) mounts.set(m[2], { prefix: m[1] ?? '', line: i + 1 });
    else if (!m[1]) appUses.push({ name: m[2], line: i + 1 });
  });
  const routes: Route[] = [];
  const unparsed: Array<{ file: string; line: number; text: string }> = [];
  for (const file of files.filter((f) => f.startsWith(ROUTES_DIR) && f.endsWith('.ts'))) {
    const lines = read(root, file).split('\n');
    const routerUses = new Map<string, string[]>();
    for (let i = 0; i < lines.length; i++) {
      const use = /^(\w+)\.use\((.*)\);/.exec(lines[i]);
      if (use) routerUses.set(use[1], [...(routerUses.get(use[1]) ?? []), ...splitArgs(use[2]).map(nameOf)]);
      const start = /^(\w+)\.(get|post|put|patch|delete|all)\(/.exec(lines[i]);
      if (!start) continue;
      let stmt = lines[i];
      let j = i;
      while (!/\);\s*(\/\/.*)?$/.test(stmt) && j + 1 < lines.length) stmt += `\n${lines[++j]}`;
      const m = /^(\w+)\.(get|post|put|patch|delete|all)\(([\s\S]*)\);\s*(\/\/.*)?$/.exec(stmt);
      const all = m ? splitArgs(m[3]) : [];
      const first = all[0] ?? '';
      const routePath = /^'[^']+'$/.test(first) ? first.slice(1, -1) : constants.get(first);
      const args = all.slice(1);
      // A handler is a controller method, or a factory on one that takes a flag.
      const handlerArg = args[args.length - 1] ?? '';
      const handler = nameOf(handlerArg);
      if (!m || routePath === undefined || !/^\w+\.\w+$/.test(handler)) {
        unparsed.push({ file, line: i + 1, text: lines[i].trim() });
        i = j;
        continue;
      }
      const mount = mounts.get(m[1]);
      const global = appUses.filter((u) => !mount || u.line < mount.line).map((u) => u.name);
      const [ctrl, method] = handler.split('.');
      const ctrlFile = `${CONTROLLERS_DIR}${ctrl}.ts`;
      const ctrlLines = read(root, ctrlFile).split('\n');
      // A method on the controller object, or a function the object lists by name.
      const decl = new RegExp(`^(\\s+(async\\s+)?${method}\\s*\\(|(export\\s+)?(async\\s+)?function\\s+${method}\\s*\\(|(export\\s+)?const\\s+${method}\\s*=)`);
      const at = ctrlLines.findIndex((l) => decl.test(l));
      const prefix = (mount?.prefix ?? '').replace(/\/$/, '');
      const fullPath = prefix && routePath === '/' ? prefix : `${prefix}${routePath}`;
      routes.push({
        verb: m[2].toUpperCase(), path: fullPath, router: m[1],
        // A mounted router's own index is keyed with its trailing slash.
        stories: storiesFor.get(`${m[2].toUpperCase()} ${fullPath}`) ?? storiesFor.get(`${m[2].toUpperCase()} ${fullPath}/`) ?? [],
        middleware: [...global, ...(routerUses.get(m[1]) ?? []), ...args.slice(0, -1).map(nameOf)],
        handler, handlerFile: at >= 0 ? ctrlFile : null, handlerLine: at >= 0 ? at + 1 : null, file, line: i + 1,
      });
      i = j;
    }
  }
  return { routes, unparsed };
}

/**
 * The text of a requirements document that stands outside every story, as items checked like
 * stories. The global rules are one item a rule, so a changed rule brings back that rule and
 * nothing else; any other part's opening text is one item. `over` names the stories under the
 * heading, `*` for all of them. A part put off to a later release is left out.
 */
function ruleSections(file: string, lines: string[], stories: Section[]): Section[] {
  const next = (from: number, stop: RegExp): number => {
    const i = lines.findIndex((l, k) => k > from && stop.test(l));
    return i < 0 ? lines.length : i;
  };
  // The first line is the document's own title, and what follows it describes the document.
  return lines.flatMap((l, i) => (i > 0 && /^#{1,2} /.test(l) ? [i] : [])).flatMap((at) => {
    const title = lines[at].replace(/^#+ (?:[\d.]+ )?/, '');
    const end = next(at, /^#{1,2} |^### [A-Z]+_\w+/);
    const text = lines.slice(at + 1, end).join('\n').trim();
    if (title === 'Table of Contents' || !text || /^<<\s*V[23] SCOPE/.test(text)) return [];
    const under = next(at, lines[at].startsWith('## ') ? /^#{1,2} / : /^# /);
    const all = title === 'Global Behaviors';
    const over = all ? ['*'] : stories.filter((s) => s.file === file && s.line > at && s.line <= under).map((s) => s.id);
    const labels = all ? lines.flatMap((l, i) => (i > at && i < end && /^[A-Z][^:.]{2,60}: /.test(l) ? [i] : [])) : [];
    // The line that opens the rules goes with the first of them, so no text is in no item.
    const starts = [at, ...labels.slice(1)];
    return starts.map((from, k) => {
      const to = starts[k + 1] ?? end;
      const name = labels.length ? lines[labels[k]].split(':')[0] : title;
      return {
        id: `RULE_${name.replace(/\W+/g, '_').replace(/_$/, '')}`, file, line: from + 1, end: to, over,
        hash: sha(lines.slice(from, to).join('\n').trimEnd()),
      };
    });
  });
}

/** Each story, job and general rule's text hash, so only a changed one is checked again. */
function storySections(root: string): Section[] {
  const out: Section[] = [];
  for (const file of [STORIES_DOC, JOBS_DOC]) {
    const lines = read(root, file).split('\n');
    const starts = lines.map((l, i) => ({ m: /^###\s+((?:[A-Z]+|SYS)_\w+)/.exec(l), i })).filter((s) => s.m);
    starts.forEach((s, k) => {
      const end = k + 1 < starts.length ? starts[k + 1].i : lines.length;
      const body = lines.slice(s.i, end).join('\n').replace(/\n#{1,2}\s[\s\S]*$/, '');
      out.push({ id: s.m![1], file, line: s.i + 1, hash: sha(body) });
    });
    out.push(...ruleSections(file, lines, out));
  }
  // Kept by name, one of two rules sharing a name would be lost without a word.
  const twice = out.find((s, i) => s.over && out.findIndex((x) => x.id === s.id) !== i);
  if (twice) fail(`two parts of the documents outside the stories are both named ${twice.id}: ${twice.file}:${twice.line}`);
  return out;
}

function repoFiles(root: string): string[] {
  return git(['ls-files', '--cached', '--others', '--exclude-standard'], root).split('\n')
    .filter((f) => f && existsSync(path.join(root, f)));
}

function inventory(root: string, fromPath: string, out: string): void {
  const hunt = JSON.parse(readFileSync(fromPath, 'utf8'));
  if (hunt.purpose !== 'hunt' || !Array.isArray(hunt.huntUnits)) fail(`${fromPath} is not a hunt inventory`);
  const given: HuntUnit[] = hunt.huntUnits;
  const unitFiles = new Set(given.map((u) => u.file));
  const whole = routeMatrix(root, repoFiles(root).filter((f) => APP_CODE.test(f)));
  // A run of named stories hunts their routes; a run of files, the routes those files hold.
  const named: string[] | undefined = hunt.stories;
  const inRun = (r: { file: string; handlerFile?: string | null; stories?: string[] }): boolean => (named && r.stories
    ? r.stories.some((id) => named.includes(id))
    : unitFiles.has(r.file) || (!!r.handlerFile && unitFiles.has(r.handlerFile)));
  const routes = whole.routes.filter(inRun);
  const unparsed = whole.unparsed.filter(inRun);
  // A write handler ranks high whichever run hunts it, so the whole matrix decides it.
  const writeHandlers = new Set(whole.routes.filter((r) => r.verb !== 'GET' && r.handlerFile).map((r) => r.handlerFile!));
  const texts = new Map([...unitFiles].map((f) => [f, read(root, f)]));
  const hits: Hit[] = [];
  for (const [file, text] of texts) {
    // A file taken function by function is searched only in the functions the run holds.
    const parts = given.filter((u) => u.file === file);
    text.split('\n').forEach((l, i) => {
      if (!parts.some((u) => !u.start || (i + 1 >= u.start && i + 1 <= u.end!))) return;
      for (const r of RECIPES) if (r.roots.test(file) && r.re.test(l)) hits.push({ recipe: r.name, file, line: i + 1, text: l.trim().slice(0, 160) });
    });
  }
  const hitCount = new Map<string, number>();
  for (const h of hits) hitCount.set(h.file, (hitCount.get(h.file) ?? 0) + 1);
  const units: Unit[] = given.map((u) => {
    const rank = rankOf(u.file, texts.get(u.file)!, writeHandlers.has(u.file));
    return {
      id: u.id, file: u.file, textPath: u.textPath, hash: u.hash, slices: u.slices ?? [], alsoServes: u.alsoServes ?? [],
      rank, model: rank >= 4 ? 'opus' : 'sonnet', skill: skillOf(u.file), lines: u.lines, recipeHits: hitCount.get(u.file) ?? 0,
    };
  }).sort((a, b) => b.rank - a.rank || a.file.localeCompare(b.file));
  const served = new Set(named ?? routes.flatMap((r) => r.stories));
  const stories = storySections(root).filter((s) => served.has(s.id));
  const result = {
    head: git(['rev-parse', 'HEAD'], root).trim(),
    units, routes, unparsedRoutes: unparsed, recipeHits: hits, stories, rules: hunt.rules ?? [], priorRulings: hunt.priorRulings ?? [],
  };
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(
    `units: ${units.length} (${units.reduce((n, u) => n + u.lines, 0)} lines); ranks 5-1: ${[5, 4, 3, 2, 1].map((r) => units.filter((u) => u.rank === r).length).join('/')}; ` +
    `routes: ${routes.length} of ${whole.routes.length} (${unparsed.length} unparsed); recipe hits: ${hits.length}; ` +
    `stories: ${stories.length}\n`,
  );
}

function pack(inventoryPath: string, outDir: string): void {
  const inv = JSON.parse(readFileSync(inventoryPath, 'utf8'));
  mkdirSync(outDir, { recursive: true });
  const written: Array<{ file: string; kind: string; model: string; skill: string; units: number; lines: number }> = [];
  const emit = (name: string, body: object, meta: { kind: string; model: string; skill: string; units: number; lines: number }): void => {
    const file = path.join(outDir, `${name}.json`);
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
    written.push({ file, ...meta });
  };
  // A ruling about other files is left out of a pack; one that names no file is about what a
  // person should get, so every hunter has it. The agent that joins the findings has them all.
  const namesAFile = /\.(ts|hbs|js|sql)\b|[a-z](Service|Controller)\b/;
  const rulingsOn = (files: Array<string | null>): unknown[] => {
    // A module is often named without its extension; a plain word such as `db` is not enough.
    const names = [...new Set(files.filter((f) => f).map((f) => path.basename(f!)))].map((n) => (/[A-Z]/.test(n) ? n.replace(/\.ts$/, '') : n));
    return inv.priorRulings.filter((r: unknown) => !namesAFile.test(JSON.stringify(r)) || names.some((n) => JSON.stringify(r).includes(n)));
  };
  // A class is a property of how every route is guarded: with no route in the run there is
  // nothing for it to check. A declaration the parser could not read still counts as one.
  if (inv.routes.length || inv.unparsedRoutes.length) {
    for (const [group, classes] of Object.entries(CROSS_CUTTING)) {
      const recipes = RECIPES.filter((r) => r.classes.some((c) => classes.includes(c))).map((r) => r.name);
      emit(`class-${group}`, {
        classes, routes: inv.routes, unparsedRoutes: inv.unparsedRoutes, stories: inv.stories.map((s: { id: string }) => s.id), rules: inv.rules,
        rulings: rulingsOn([...inv.routes.map((r: Route) => r.handlerFile), ...inv.units.map((u: Unit) => u.file)]),
        recipeHits: inv.recipeHits.filter((h: Hit) => recipes.includes(h.recipe)),
      }, { kind: 'class', model: 'opus', skill: 'bug-hunt', units: 0, lines: 0 });
    }
  }
  // Every unit, packed by skill and model, largest first into the first pack it fits, so a
  // run needs as few hunters as its lines allow (each is one agent of the workflow's few); a
  // unit larger than the budget is a pack alone. A pack lists its units in path order.
  const units: Unit[] = inv.units;
  const groups = new Map<string, Unit[]>();
  for (const u of units) {
    const key = `${u.skill}|${u.model}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(u);
  }
  let n = 0;
  for (const [key, members] of groups) {
    const [skill, model] = key.split('|');
    const bins: Array<{ units: Unit[]; lines: number }> = [];
    for (const u of [...members].sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file))) {
      // Files, not units: a hundred statements of one large file are one short read.
      const bin = bins.find((b) => new Set([...b.units, u].map((x) => x.file)).size <= PACK_MAX_FILES && b.lines + u.lines <= PACK_MAX_LINES);
      if (bin) {
        bin.units.push(u);
        bin.lines += u.lines;
      } else {
        bins.push({ units: [u], lines: u.lines });
      }
    }
    for (const bin of bins) {
      const cur = bin.units.sort((a, b) => a.file.localeCompare(b.file));
      const set = new Set(cur.map((u) => u.file));
      emit(`units-${++n}`, {
        skill, units: cur, stories: [...new Set(cur.flatMap((u) => u.slices))].sort(), rules: inv.rules, rulings: rulingsOn([...set]),
        routes: inv.routes.filter((r: Route) => set.has(r.file) || (r.handlerFile && set.has(r.handlerFile))),
        recipeHits: inv.recipeHits.filter((h: Hit) => set.has(h.file)),
      }, { kind: 'units', model, skill, units: cur.length, lines: bin.lines });
    }
  }
  writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify({ packs: written }, null, 2)}\n`);
  process.stdout.write(
    `packs: ${written.filter((p) => p.kind === 'class').length} cross-cutting, ${written.filter((p) => p.kind === 'units').length} of units ` +
    `(${units.length} units)\n`,
  );
}

function loadLedger(file: string): Ledger {
  if (!existsSync(file)) fail(`no ledger at ${file}`);
  const ledger: Ledger = JSON.parse(readFileSync(file, 'utf8'));
  for (const s of Object.values(ledger.stories ?? {})) s.done = [...new Set(s.done.flatMap((d) => JOINED_STEPS[d] ?? [d]))];
  return ledger;
}

/**
 * Read the ledger to change it: sessions record at the same time, and each would write back
 * what it read, so one waits here until the other has written. Held until this run ends.
 */
function loadToChange(file: string): Ledger {
  const lock = `${file}.lock`;
  const giveUp = Date.now() + LOCK_WAIT_MS;
  for (let told = false; ; ) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (Date.now() > giveUp) fail(`another session still holds the ledger; if none is recording, delete ${lock}`);
    if (!told) process.stderr.write('waiting for another session to finish recording\n');
    told = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  process.on('exit', () => rmSync(lock, { force: true }));
  return loadLedger(file);
}

function saveLedger(file: string, ledger: Ledger): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

const linesOf = (units: Iterable<HuntUnit>): number => [...units].reduce((n, u) => n + u.lines, 0);

/** What the topic modes share: the stories, their routes and jobs, and the code each reaches. */
class Site {
  readonly sections: Map<string, Section>;

  readonly topics: Topic[];

  private readonly routes: Route[];

  private readonly notDeployed: Set<string>;

  private readonly code: Set<string>;

  private readonly graph: CodeGraph;

  private readonly jobs = new Map<string, string[]>();

  private readonly traced = new Map<string, HuntUnit[]>();

  constructor(private readonly root: string, private readonly ledger: Ledger) {
    const files = repoFiles(root);
    this.topics = ledger.topics ?? [];
    this.sections = new Map(storySections(root).map((s) => [s.id, s]));
    this.routes = routeMatrix(root, files.filter((f) => APP_CODE.test(f))).routes;
    this.code = new Set(files.filter((f) => SITE_CODE.test(f)));
    this.graph = new CodeGraph(new Set(files), (f) => read(root, f));
    this.notDeployed = new Set([...read(root, ROUTE_STORIES)
      .matchAll(/'(\w+)':\s*\{\s*status:\s*'designed-not-deployed'/g)].map((m) => m[1]));
    for (const m of read(root, JOB_REGISTRY).matchAll(/name:\s*'(SYS_\w+)'[\s\S]*?run:\s*\([^)]*\)\s*=>\s*(\w+)\.(\w+)/g)) {
      this.jobs.set(m[1], this.graph.resolve(JOB_REGISTRY, m[2], m[3]));
    }
  }

  isDeployed(id: string): boolean {
    return this.sections.has(id) && !this.notDeployed.has(id);
  }

  liveStories(t: Topic): string[] {
    return t.stories.filter((id) => this.isDeployed(id));
  }

  topicOf(id: string): Topic | undefined {
    return this.topics.find((t) => t.stories.includes(id));
  }

  /** Where a person starts on a story: the page the topic names, else the first page serving it. */
  startOf(id: string): string {
    const routes = this.routes.filter((r) => r.stories.includes(id));
    return this.topicOf(id)?.start?.[id] ?? (routes.find((r) => r.verb === 'GET') ?? routes[0])?.path ?? 'no page of its own';
  }

  textChanged(id: string): boolean {
    const state = this.ledger.stories?.[id];
    return !!state?.done.length && state.hash !== this.sections.get(id)!.hash;
  }

  /** The step a story waits for, or nothing when it is finished. */
  next(id: string): Step | undefined {
    if (this.textChanged(id)) return 'check';
    return STEPS.find((s) => !this.ledger.stories?.[id]?.done.includes(s));
  }

  /** The code units a story reaches: whole files, or the parts reached in a file too large for one pack. */
  unitsOf(id: string): HuntUnit[] {
    if (!this.traced.has(id)) {
      const starts = [...(this.jobs.get(id) ?? []), ...(this.topicOf(id)?.code?.[id] ?? []).flatMap((f) => this.graph.membersOf(f))];
      for (const r of this.routes.filter((x) => x.stories.includes(id))) {
        const [ctrl, method] = r.handler.split('.');
        starts.push(...this.graph.resolve(r.file, ctrl, method));
        // The route's own guards. Middleware the application runs on every page belongs to no
        // one story, so it is left to the code no story reaches.
        for (const m of r.middleware) {
          const [name, prop] = m.split('.');
          starts.push(...this.graph.resolve(r.file, name, prop ?? null));
        }
      }
      this.traced.set(id, this.units(this.graph.trace(starts).members.filter((m) => this.code.has(m.file))));
    }
    return this.traced.get(id)!;
  }

  /**
   * The other topic a unit is left to, until that topic has read it: the one that owns its
   * file or, for a topic that leaves shared code to others, the next whose stories reach it.
   */
  leftTo(u: HuntUnit, topic: Topic | undefined): Topic | undefined {
    const toHunt = (t: Topic): string[] => (t.risk === 'none' ? [] : this.liveStories(t).filter((id) => !this.ledger.stories?.[id]?.done.includes('hunt')));
    const owner = this.topics.find((t) => t.owns?.includes(u.file) && toHunt(t).length);
    if (owner || !topic?.leavesShared) return owner === topic ? undefined : owner;
    return this.topics.find((t) => t !== topic && toHunt(t).some((id) => this.unitsOf(id).some((x) => x.id === u.id)));
  }

  /**
   * What hunting a story still has to read, and what it leaves to another topic. A file its
   * own topic owns is read whole, with the first story that reaches it, so no part of it is
   * left out because no story was seen to use it.
   */
  toRead(id: string): { due: HuntUnit[]; left: HuntUnit[] } {
    const topic = this.topicOf(id);
    const owned = (topic?.owns ?? []).filter((f) => {
      const live = this.liveStories(topic!);
      return id === (live.find((s) => this.unitsOf(s).some((u) => u.file === f)) ?? live[0]);
    });
    const all = new Map([...this.unitsOf(id), ...this.unitsIn(owned)].map((u) => [u.id, u]));
    const unread = [...all.values()].filter((u) => !this.isRead(u));
    const left = new Set(unread.filter((u) => this.leftTo(u, topic)));
    return { due: unread.filter((u) => !left.has(u)), left: [...left] };
  }

  /** The stories of a topic to hunt next, in its order, up to one session's worth. */
  nextPart(ids: string[]): { ids: string[]; due: HuntUnit[] } {
    const part: string[] = [];
    let held = new Map<string, HuntUnit>();
    for (const id of ids) {
      const more = new Map([...held, ...this.toRead(id).due.map((u): [string, HuntUnit] => [u.id, u])]);
      if (part.length && (part.length === TOPIC_STORIES || linesOf(more.values()) > TOPIC_LINES)) break;
      held = more;
      part.push(id);
    }
    return { ids: part, due: [...held.values()] };
  }

  unitsIn(files: Iterable<string>): HuntUnit[] {
    return this.units([...files].flatMap((f) => this.graph.membersOf(f).map((k) => this.graph.member(k)!)));
  }

  allUnits(): HuntUnit[] {
    return this.unitsIn(this.code);
  }

  isCode(file: string): boolean {
    return this.code.has(file);
  }

  isRead(u: HuntUnit): boolean {
    const units = this.ledger.units ?? {};
    return units[u.id] !== undefined || units[`file:${u.file}`] !== undefined;
  }

  private units(members: Array<{ file: string; name: string; start: number; end: number }>): HuntUnit[] {
    const out = new Map<string, HuntUnit>();
    const texts = new Map<string, string[]>();
    for (const m of members) {
      if (!texts.has(m.file)) texts.set(m.file, read(this.root, m.file).split('\n'));
      const lines = texts.get(m.file)!;
      // Of the schema only the rules are code: the tables around them are the data model's.
      const part = m.name !== '' && (lines.length > PACK_MAX_LINES || m.file === SCHEMA);
      const id = part ? `file:${m.file}#${m.name}` : `file:${m.file}`;
      if (out.has(id)) continue;
      const text = part ? lines.slice(m.start - 1, m.end).join('\n') : lines.join('\n');
      out.set(id, {
        id, file: m.file, hash: sha(text), lines: part ? m.end - m.start + 1 : lines.length, textPath: path.join(this.root, m.file),
        ...(part ? { start: m.start, end: m.end } : {}),
      });
    }
    return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
}

function storyIds(site: Site, list: string): string[] {
  const ids = [...new Set(list.split(',').map((x) => x.trim()).filter(Boolean))];
  const unknown = ids.filter((id) => !site.sections.has(id));
  if (unknown.length) fail(`no such story: ${unknown.join(', ')}`);
  return ids;
}

/** A topic's findings file, refused when an entry could not be ranked or settled. */
function findingsIn(file: string): Finding[] {
  let list: Finding[] | undefined;
  try {
    list = JSON.parse(readFileSync(file, 'utf8')).findings;
  } catch {
    fail(`no findings file that can be read at ${file}`);
  }
  if (!Array.isArray(list)) fail(`${file} holds no findings list`);
  for (const f of list) if (!f.title || !SEVERITIES.includes(f.severity)) fail(`${file}: each finding needs a title and a severity of ${SEVERITIES.join(', ')}`);
  return list;
}

const unsettled = (list: Finding[]): Finding[] => list.filter((f) => !f.settled);

/** The serious findings nobody has settled, by the folder that holds them. */
function waiting(workDir: string): string[] {
  if (!existsSync(workDir)) return [];
  return readdirSync(workDir).sort().map((d) => ({ d, file: path.join(workDir, d, 'findings.json') })).filter((x) => existsSync(x.file))
    .map((x) => ({ d: x.d, n: unsettled(findingsIn(x.file)).filter((f) => f.severity !== 'low').length })).filter((x) => x.n)
    .map((x) => `Not settled, medium or worse: ${x.n} in ${x.d}`);
}

function showStories(root: string, flags: Record<string, string>): void {
  const ledger = loadLedger(flags.ledger);
  const site = new Site(root, ledger);
  if (!site.topics.length) fail('the ledger names no topics; the maintainer sets them with --set-topics');
  if (flags.topic && !site.topics.some((t) => t.name === flags.topic)) {
    fail(`no topic '${flags.topic}'; the topics are: ${site.topics.map((t) => t.name).join('; ')}`);
  }
  const out: string[] = [];
  const show = (label: string, t: Topic): void => {
    const live = site.liveStories(t);
    const due = live.filter((id) => site.next(id));
    out.push(`${label}${t.name} (${t.risk} risk): ${live.length - due.length} of ${live.length} stories finished`);
    const steps = STEPS.filter((s) => due.some((id) => site.next(id) === s));
    for (const step of steps) {
      const open = due.filter((id) => site.next(id) === step);
      // Only the hunt reads code. A text check takes the topic whole, because stories that
      // contradict each other show only when they are read together.
      const reads = step === 'hunt';
      const part = reads ? site.nextPart(open) : { ids: open, due: [] };
      const lines = linesOf(part.due);
      const left = new Map(part.ids.flatMap((id) => (reads ? site.toRead(id).left : [])).map((u) => [u.id, u]));
      out.push(`  ${STEP_NAMES[step]}: ${part.ids.length} of ${open.length} stories${reads ? `; ${lines} lines of code nobody has hunted` : ''}` +
        `${lines > TOPIC_LINES ? `, over the ${TOPIC_LINES} one session holds` : ''}${left.size ? `; ${linesOf(left.values())} left to the topics that read them` : ''}`);
      for (const id of part.ids) {
        const prefix = id.split('_')[0];
        out.push(`    ${id.slice(prefix.length + 1).replace(/_/g, ' ')} | ${id} | ${PEOPLE[prefix] ?? prefix} | ${site.startOf(id)}` +
          `${site.textChanged(id) ? ' | its text changed since it was checked' : ''}${prefix === 'RULE' || site.unitsOf(id).length ? '' : ' | no code found: name it in the topic'}`);
      }
    }
  };
  const open = site.topics.filter((t) => t.risk !== 'none' && site.liveStories(t).some((id) => site.next(id)));
  if (flags.topic) {
    show('', site.topics.find((t) => t.name === flags.topic)!);
  } else if (open.length) {
    show('Now: ', open[0]);
    if (open[1]) show('Next in order: ', open[1]);
    out.push(`Topics after those: ${open.slice(2).map((t) => t.name).join('; ') || 'none'}`);
  } else {
    out.push('Every topic is finished.');
  }
  const stale = site.topics.flatMap((t) => site.liveStories(t).filter((id) => site.textChanged(id)).map((id) => `${id} (${t.name})`));
  if (stale.length) out.push(`Text changed since it was checked: ${stale.join('; ')}`);
  out.push(...waiting(flags.work));
  const placed = new Set(site.topics.flatMap((t) => t.stories));
  const loose = [...site.sections.keys()].filter((id) => !placed.has(id) && site.isDeployed(id));
  if (loose.length) out.push(`In no topic: ${loose.join(', ')}`);
  const gone = [...placed].filter((id) => !site.sections.has(id));
  if (gone.length) out.push(`Named by a topic but no longer a story: ${gone.join(', ')}`);
  if (flags.unreached) {
    // Only a story still to be hunted will bring its code to a reader.
    const brought = new Set([...site.sections.keys()]
      .filter((id) => site.isDeployed(id) && !ledger.stories?.[id]?.done.includes('hunt'))
      .flatMap((id) => [...site.toRead(id).due, ...site.toRead(id).left].map((u) => u.id)));
    const left = site.allUnits().filter((u) => !brought.has(u.id) && !site.isRead(u));
    writeFileSync(flags.unreached, `${left.map((u) => `${u.lines}\t${u.id.slice('file:'.length)}`).join('\n')}\n`);
    out.push(`Code not read, that no story still to be hunted brings:${left.length} units, ${linesOf(left)} lines`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
}

function traceStories(root: string, flags: Record<string, string>): void {
  const ledger = loadLedger(flags.ledger);
  const site = new Site(root, ledger);
  const ids = storyIds(site, flags.story);
  const due = new Map<string, HuntUnit>();
  const left = new Map<string, string>();
  const reached = new Set<string>();
  for (const id of ids) {
    site.unitsOf(id).forEach((u) => reached.add(u.id));
    const r = site.toRead(id);
    r.left.forEach((u) => left.set(u.id, site.leftTo(u, site.topicOf(id))!.name));
    for (const u of r.due) due.set(u.id, { ...u, slices: [...(due.get(u.id)?.slices ?? []), id] });
  }
  // Shared code is read once, for everyone: its hunter is told which other stories use it.
  const users = new Map<string, string[]>([...due.keys()].map((u) => [u, []]));
  for (const id of site.sections.keys()) {
    if (ids.includes(id) || !site.isDeployed(id)) continue;
    for (const u of site.unitsOf(id)) users.get(u.id)?.push(id);
  }
  const units = [...due.values()];
  const textDir = `${flags.out.replace(/\.json$/, '')}.units`;
  for (const u of units) {
    const others = users.get(u.id)!;
    u.alsoServes = others.length > SHARED_NAMED ? [`${others.length} other stories across the site`] : others;
    if (!u.start) continue;
    mkdirSync(textDir, { recursive: true });
    u.textPath = path.join(textDir, `${u.id.replace(/[^\w.-]+/g, '_')}.txt`);
    const lines = read(root, u.file).split('\n').slice(u.start - 1, u.end);
    writeFileSync(u.textPath, `${u.file}, from line ${u.start}\n${lines.map((l, i) => `${u.start! + i}\t${l}`).join('\n')}\n`);
  }
  // The rules that hold for these stories: one no story repeats is otherwise never put beside the code.
  const rules = [...site.sections.values()].filter((s) => s.over && (ids.includes(s.id) || s.over.some((o) => o === '*' || ids.includes(o))))
    .map(({ id, file, line, end }) => ({ id, file, line, end }));
  const alreadyRead = [...reached].filter((u) => !due.has(u) && !left.has(u));
  writeFileSync(flags.out, `${JSON.stringify({
    head: git(['rev-parse', 'HEAD'], root).trim(), purpose: 'hunt', stories: ids, storyText: ids.map((id) => site.sections.get(id)), huntUnits: units, rules,
    alreadyRead, leftTo: Object.fromEntries(left), priorRulings: ledger.rulings ?? [],
  }, null, 2)}\n`);
  process.stdout.write(`stories: ${ids.length}; to read: ${units.length} units, ${linesOf(units)} lines; already read: ${alreadyRead.length} units\n`);
  for (const t of new Set(left.values())) process.stdout.write(`Left to the topic that reads it, ${t}: ${[...left.values()].filter((n) => n === t).length} units\n`);
  const blind = ids.filter((id) => !id.startsWith('RULE_') && !site.unitsOf(id).length);
  if (blind.length) process.stdout.write(`No code found for: ${blind.join(', ')}. Name it in the topic's code.\n`);
}

function recordStep(root: string, flags: Record<string, string>): void {
  const step = flags['record-step'] as Step;
  if (!STEPS.includes(step)) fail(`no step '${step}'; the steps are: ${STEPS.join(', ')}`);
  if ((step === 'hunt') !== !!flags.from) fail('--from goes with the hunt step, which needs it');
  if (step === 'tests' && !flags.findings) fail('the tests step needs --findings');
  const tokens: Record<string, number> = {};
  for (const t of (flags.tokens ?? '').split(',').filter(Boolean)) {
    const m = /^([\w.-]+)=(\d+)$/.exec(t);
    if (!m) fail(`--tokens takes model=number, not '${t}'`);
    tokens[m[1]] = Number(m[2]);
  }
  const site = new Site(root, loadLedger(flags.ledger));
  const ids = storyIds(site, flags.story);
  // Read again now that the slow work is done, so a step another session recorded is kept.
  const ledger = loadToChange(flags.ledger);
  const doneOf = (id: string): Step[] => ledger.stories?.[id]?.done ?? [];
  for (const before of STEPS.slice(0, STEPS.indexOf(step))) {
    const waiting = ids.filter((id) => !doneOf(id).includes(before));
    if (waiting.length) fail(`the ${before} step comes first for: ${waiting.join(', ')}`);
  }
  // The maintainer's answers change a story's text; after them, new text has not been checked.
  const reworded = step === 'check' || step === 'answers' ? [] : ids.filter((id) => site.textChanged(id));
  if (reworded.length) fail(`the text changed since it was checked: ${reworded.join(', ')}`);
  const open = flags.findings ? unsettled(findingsIn(flags.findings)) : [];
  if (step === 'tests' && open.length) fail(`${open.length} finding(s) not settled, the first: ${open[0].title}`);
  const units = { ...(ledger.units ?? {}) };
  if (flags.from) {
    const hunt = JSON.parse(readFileSync(flags.from, 'utf8'));
    if (hunt.purpose !== 'hunt') fail(`${flags.from} is not a hunt inventory`);
    // Its code is recorded as read, so every story it was read for is recorded with it.
    const traced: string[] = hunt.stories ?? [];
    if (traced.length !== ids.length || ids.some((id) => !traced.includes(id))) fail(`that hunt read the code of: ${traced.join(', ') || 'no named story'}`);
    for (const u of hunt.huntUnits as HuntUnit[]) units[u.id] = u.hash;
  }
  const rulings = flags.rulings ? JSON.parse(readFileSync(flags.rulings, 'utf8')).rulings ?? [] : [];
  // A ruling given again replaces the one with its id, so a changed answer never sits beside the old.
  const idOf = (r: unknown): string | undefined => (r as { id?: string }).id;
  const given = new Set(rulings.map(idOf).filter(Boolean));
  const standing = (ledger.rulings ?? []).filter((r) => !given.has(idOf(r)));
  const replaced = (ledger.rulings ?? []).map(idOf).filter((id) => given.has(id));
  const stories = { ...(ledger.stories ?? {}) };
  // A story checked again goes back for answers, a walk and tests; its code stays read.
  for (const id of ids) {
    const kept = step === 'check' ? doneOf(id).filter((s) => s === 'hunt') : doneOf(id);
    stories[id] = { hash: site.sections.get(id)!.hash, done: STEPS.filter((s) => s === step || kept.includes(s)) };
  }
  const run = { date: new Date().toISOString().slice(0, 10), step, stories: ids, tokens };
  saveLedger(flags.ledger, { ...ledger, stories, units, rulings: [...standing, ...rulings], runs: [...(ledger.runs ?? []), run] });
  process.stdout.write(`recorded: ${STEP_NAMES[step]} for ${ids.length} stories; ${Object.keys(units).length} units read in all; findings open: ${open.length}` +
    `${replaced.length ? `; rulings replaced: ${replaced.join(', ')}` : ''}; cost: ${flags.tokens ?? 'not given'}\n`);
}

function setTopics(root: string, flags: Record<string, string>): void {
  const ledger = loadToChange(flags.ledger);
  const topics: Topic[] = JSON.parse(readFileSync(flags['set-topics'], 'utf8'));
  const site = new Site(root, { ...ledger, topics });
  const seen = new Set<string>();
  const once = (name: string): void => {
    if (seen.has(name)) fail(`in two topics: ${name}`);
    seen.add(name);
  };
  for (const t of topics) {
    if (!t.name || !['high', 'low', 'none'].includes(t.risk) || !Array.isArray(t.stories)) fail('each topic needs a name, a risk of high, low or none, and its stories');
    storyIds(site, t.stories.join(','));
    [...t.stories, ...(t.owns ?? [])].forEach(once);
    const strange = [...Object.keys(t.start ?? {}), ...Object.keys(t.code ?? {})].filter((id) => !t.stories.includes(id));
    if (strange.length) fail(`not a story of ${t.name}: ${strange.join(', ')}`);
    const missing = [...(t.owns ?? []), ...Object.values(t.code ?? {}).flat()].filter((f) => !site.isCode(f));
    if (missing.length) fail(`not application code: ${missing.join(', ')}`);
  }
  saveLedger(flags.ledger, { ...ledger, topics });
  process.stdout.write(`topics: ${topics.length}, ${topics.flatMap((t) => t.stories).length} stories\n`);
}

/** Put files read without the outcomes that matter back to be read once more, and say why. */
function reopen(flags: Record<string, string>): void {
  const ledger = loadToChange(flags.ledger);
  const files = flags.reopen.split(',').map((x) => x.trim()).filter(Boolean);
  const units = { ...(ledger.units ?? {}) };
  for (const f of files) {
    const held = Object.keys(units).filter((id) => id === `file:${f}` || id.startsWith(`file:${f}#`));
    if (!held.length) fail(`not read yet: ${f}`);
    held.forEach((id) => delete units[id]);
  }
  const entry = { date: new Date().toISOString().slice(0, 10), files, why: flags.why };
  saveLedger(flags.ledger, { ...ledger, units, reopened: [...((ledger.reopened as unknown[]) ?? []), entry] });
  process.stdout.write(`to be read once more: ${files.join(', ')}\n`);
}

interface Usage { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number }

/** What a session cost, by model, from its own record and those of its helper agents. */
function cost(root: string, flags: Record<string, string>): void {
  const id = process.env.CLAUDE_CODE_SESSION_ID ?? '';
  if (!flags.session && !id) fail('--cost needs --session outside a running session');
  const record = flags.session ?? path.join(homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
  if (!existsSync(record)) fail(`no session record at ${record}`);
  const helpers = path.join(record.replace(/\.jsonl$/, ''), 'subagents');
  const files = [record, ...(existsSync(helpers)
    ? readdirSync(helpers, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(helpers, f)) : [])];
  // One reply is written as several lines, each repeating its usage: the last one counts.
  const replies = new Map<string, { model: string; usage: Usage }>();
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let message: { id?: string; model?: string; usage?: Usage } | undefined;
      // The line being written while this reads can be cut short.
      try { message = (JSON.parse(line) as { message?: typeof message }).message; } catch { continue; }
      const model = /opus|sonnet|haiku|fable/.exec(message?.model ?? '')?.[0];
      if (message?.id && message.usage && model) replies.set(message.id, { model, usage: message.usage });
    }
  }
  const fresh: Record<string, number> = {};
  const again: Record<string, number> = {};
  for (const { model, usage } of replies.values()) {
    fresh[model] = (fresh[model] ?? 0) + (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
    again[model] = (again[model] ?? 0) + (usage.cache_read_input_tokens ?? 0);
  }
  const show = (n: Record<string, number>): string => Object.keys(n).sort().map((m) => `${m}=${n[m]}`).join(',') || 'none';
  process.stdout.write(`new: ${show(fresh)}\nread again: ${show(again)}\nreplies: ${replies.size}, helper agents: ${files.length - 1}\n`);
}

function main(): void {
  const { mode, flags } = parseArgs(process.argv.slice(2));
  const root = git(['rev-parse', '--show-toplevel'], process.cwd()).trim();
  if (mode === 'cost') return cost(root, flags);
  if (mode === 'inventory') inventory(root, flags.from, flags.out);
  else if (mode === 'stories') showStories(root, flags);
  else if (mode === 'trace') traceStories(root, flags);
  else if (mode === 'record-step') recordStep(root, flags);
  else if (mode === 'set-topics') setTopics(root, flags);
  else if (mode === 'reopen') reopen(flags);
  else pack(flags.inventory, flags.out);
}

main();
