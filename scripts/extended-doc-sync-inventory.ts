/**
 * Extended doc sync inventory: the deterministic half of the drift audit.
 *
 * The audit owns document accuracy, the accuracy of the application's service headers
 * and comments, and the accuracy of every operational file the go-live documents name,
 * header and all, against its code. Most of what goes wrong is mechanical (a link to a file that
 * moved, a story identifier no story carries, a route or constant a document names that
 * the code no longer has, a script flag a runbook names that the script does not take),
 * and a model reading for those is slow, costly and misses some. This script finds
 * them exactly. Everything else it hands to the model stage as slices: one slice per
 * service, carrying the service, its controller, its templates, its stories and its
 * data-model and design sections, so one reader sees every source about one thing
 * together and the grouping needs no upkeep. Sections no service claims are read per
 * document.
 *
 * Slices are ranked by what must be correct at go-live. Tier A is every service a
 * production entry point reaches, the design documents' remaining sections, and the
 * private go-live operating documents; tier B is a service nothing in production
 * reaches, a story the user stories mark for a later release, and every other
 * document. A run reads tier A until all of it is recorded, write-path services first.
 *
 * What a run may read is the maintainer's to approve, and the ledger records it as its
 * `scope`: slice ids or id prefixes in the order they are read, and how many one run may
 * read. Given a ledger, a run reads only inside that scope, in its order, at most its
 * per-run count, and reports mechanical findings only for the files the scope covers; a
 * ledger with no scope, a named slice outside it, and a run asking for more than its
 * count are refused. The ledger's `parked` findings sit outside the scope and are not asked.
 *
 * A scope may instead be cut into areas: each gathers every document section, in any
 * document, about one critical subject, so one reader sees every account of it, and
 * every operational file those sections name (a script, its remote half, Terraform,
 * Docker, the go-live code), read whole against every line that names it. A user story
 * names no code file, so an area may also list single files, each read beside every line
 * of the sections that govern it. A file is one
 * unit however many areas name it, and is read once: a later change to it, or to a line
 * about it, is checked by the session that makes it (the per-change doc sync and its
 * tests), never by sending the file back here. A run over areas reads, within its line budget (`runLines`), each area's
 * unread files and then its documents, in the scope's order, and the next run resumes
 * where it stopped. Every section of an area's documents must land in one area or the
 * scope's exclusion. The same areas and file units serve the bug hunt (`--purpose hunt`),
 * which takes its scope from this ledger, hunts an area only once this audit has recorded
 * it and the maintainer has ruled its findings, and keeps its own progress and rulings in
 * its own ledger.
 *
 * Modes:
 *   --inventory --out <file> [--ledger <file>] [--private-root <dir>] [--tier A|B]
 *               [--limit <n>] [--slice <id>[,<id>...]]
 *       Build the slices, run the mechanical checks and the read-only parity gates, and
 *       select the slices to read: the named ones, or else the stale slices of the tier
 *       (by default tier A while any of it is stale, then tier B), in reading order, at
 *       most `--limit` (for areas, `--limit` file packs' worth of lines). A slice is stale
 *       when the ledger has never recorded it, or a file read with it.
 *       Each read's numbered text, a pack of file units (`kind: file`) or a slice's
 *       documents (`kind: doc`), is written to `<out>.slices/<name>.txt` for the agents. `--private-root` names the
 *       private operations checkout's link inside this repository; its go-live
 *       operating documents become tier A slices. Nothing else there is audited.
 *   --record --results <file> --ledger <file> --from <inventory file>
 *       Mark the slices the inventory selected as read at their current content, and
 *       fold the run's open findings and the maintainer's rulings into the ledger. A
 *       finding a ruling now carries is dropped from the open list.
 *   --status --ledger <file> [--private-root <dir>]
 *       Print the approved scope's position and next slices, the parked findings, then per
 *       tier the slices recorded and stale, the stale slices that carry a document, and
 *       the open findings. Writes nothing.
 *   --set-scope --scope <file> --ledger <file> [--private-root <dir>]
 *       Prove the maintainer's approved scope (every section named exists once, every
 *       section of its documents lands in one area or the exclusion) and write it into the
 *       ledger, keeping its other records; print each area's size and the runs it needs.
 *   --accept-edits --ledger <file> --from <fresh inventory file> [--units <id>[,<id>...]]
 *       After the asking session applies the approved edits, with no finding left open:
 *       record the edited area documents and every file unit whose code is unchanged at
 *       their new fingerprints. With `--units`, record at once exactly the named file units
 *       the session itself fixed, code or document lines, at their current fingerprints,
 *       with other findings still open; each must have been read and be named by no open
 *       finding. Neither decides what is due, since a unit once read stays read; they keep
 *       the recorded fingerprint at the text as checked.
 *   --rebase-fingerprints --ledger <file> --from <fresh inventory file> --texts <run dir>[,<run dir>...]
 *       Carry every recorded file unit to the current fingerprint where the only difference
 *       is how the fingerprint is taken: the unit's text as it was read, found in the named
 *       run folders by its recorded fingerprint, must fingerprint now exactly as the fresh
 *       inventory's unit does. Any other unit stays due. Writes only the ledger's units.
 *   --purpose hunt --scope-from <doc sync ledger>, with --inventory, --status or --record
 *       The bug hunt's view of the same scope: `--ledger` is then the hunt's own ledger,
 *       which holds file units hunted and rulings and never a scope; the inventory writes
 *       each due unit's text and lists the areas waiting on this audit.
 *
 * Read-only against the repository: it writes only the files named by its flags.
 * Refuses an unknown mode, option or slice, and a missing required flag.
 *
 * The canonical document paths it reads default to the repository's own and can be
 * pointed elsewhere through EXTENDED_DOC_SYNC_* environment variables, which is
 * how its test drives it against a fixture repository.
 *
 * Run: npx tsx scripts/extended-doc-sync-inventory.ts <mode> [flags]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { commentLines, extractEntities, isSearchable } from './lib/doc-entities';

const env = (name: string, fallback: string): string => process.env[name] ?? fallback;
const STORIES_DOC = env('EXTENDED_DOC_SYNC_STORIES_DOC', 'docs/USER_STORIES.md');
const JOBS_DOC = env('EXTENDED_DOC_SYNC_JOBS_DOC', 'docs/BACKGROUND_JOBS.md');
const DECISIONS_DOC = env('EXTENDED_DOC_SYNC_DECISIONS_DOC', 'docs/DESIGN_DECISIONS.md');
const DATA_MODEL_DOC = env('EXTENDED_DOC_SYNC_DATA_MODEL_DOC', 'docs/DATA_MODEL.md');
const GOVERNANCE_DOC = env('EXTENDED_DOC_SYNC_GOVERNANCE_DOC', 'docs/DATA_GOVERNANCE.md');
const GLOSSARY_DOC = env('EXTENDED_DOC_SYNC_GLOSSARY_DOC', 'docs/GLOSSARY.md');
const SCHEMA = env('EXTENDED_DOC_SYNC_SCHEMA', 'database/schema.sql');
// The module holding every prepared statement group the services import.
const DB_MODULE = env('EXTENDED_DOC_SYNC_DB_MODULE', 'src/db/db.ts');
const ROUTE_STORIES = env('EXTENDED_DOC_SYNC_ROUTE_STORIES', 'tests/fixtures/crawl/routeStories.ts');
// The documents the doc-governance rule holds to pure design, where stale-language
// tokens are drift rather than ordinary prose.
const CANONICAL = env(
  'EXTENDED_DOC_SYNC_CANONICAL',
  [STORIES_DOC, JOBS_DOC, DECISIONS_DOC, DATA_MODEL_DOC, 'docs/TESTING.md', 'docs/DEV_ONBOARDING.md',
    'PROJECT_SUMMARY_CONCISE.md'].join(','),
).split(',').filter(Boolean);
// The design documents a go-live build must honour: sections of these no service
// claims are still read before launch.
const DESIGN_DOCS = [STORIES_DOC, JOBS_DOC, DECISIONS_DOC, DATA_MODEL_DOC, GOVERNANCE_DOC];
const GATES = env(
  'EXTENDED_DOC_SYNC_GATES',
  'scripts/ci/check_audit_catalogue.sh,scripts/ci/check_config_seed_parity.sh,scripts/ci/assert_claude_harness.sh',
).split(',').filter(Boolean);
// What production runs: the web server and the workers its containers start. The
// development-only testkit is never production's, whatever imports it.
const ENTRY_POINTS = ['src/server.ts', 'src/worker.ts', 'src/imageWorker.ts', 'src/transcodeWorker.ts'];
const NOT_PRODUCTION = /^src\/testkit\//;
// Each router's mount point in the application.
const ROUTE_MOUNTS: Record<string, string> = {
  'src/routes/publicRoutes.ts': '', 'src/routes/seoRoutes.ts': '', 'src/routes/adminRoutes.ts': '/admin',
  'src/routes/ipcRoutes.ts': '/ipc', 'src/routes/healthRoutes.ts': '/health', 'src/testkit/devRoutes.ts': '/dev',
};

// The working corpus and vendored trees are not documentation of this system.
const SKIP = /^(exploration\/|node_modules\/|aws\/dist\/|legacy_data\/footbag_venv\/|scripts\/\.venv\/|curated\/|\.claude\/worktrees\/)/;
// The code whose comments the audit reads: the application.
const AUDITED_CODE = /^src\//;
// Every tree whose code can use a column, a constant or a script flag a document names.
const ALL_CODE = /^(src|scripts|tests|legacy_data|freestyle|terraform|docker|ops|database|\.claude\/hooks)\//;
const CODE_EXT = /\.(ts|tsx|js|mjs|cjs|hbs|css|sh|py|sql|tf)$/;
const CONFIG_FILE = /(\.(ya?ml|toml|conf|service|timer|env[\w.-]*|example)$|(^|\/)Dockerfile[\w.-]*$|(^|\/)\.env[\w.-]*$)/;
// Documents the audit leaves to other owners: the harness has its own review, the
// freestyle trees their own maintainer, and the legacy pipeline its own gates.
const UNAUDITED_DOCS = /^(\.claude\/|\.github\/|freestyle\/|legacy_data\/|tests\/|scripts\/)/;
const SECTION_MAX_LINES = 400;
// One reader's slice of a document or a directory, kept to a careful read.
const SLICE_MAX_LINES = 800;
// The private operations checkout's go-live operating documents, the only ones it
// audits: they describe this code's operation and the launch it gates, where the
// checkout's other files track or record work.
const PRIVATE_AUDITED_DOCS = ['AWS_OPERATIONS.md', 'DEVOPS_GUIDE.md', 'GO_LIVE_PLAN.md', 'PRODUCTION_READINESS_RUNBOOK.md']; // all private
// The private operations documents the private-repository rule says public text must
// mark as private whenever it names them.
const PRIVATE_OPS_DOCS = ['AWS_OPERATIONS.md', 'DEVOPS_GUIDE.md', 'VAULT_GOVERNANCE.md']; // all three private
const DEFERRED = /<<\s*V[23] SCOPE\s*>>/;

function usage(code: number): never {
  (code === 0 ? process.stdout : process.stderr).write(
    'Usage: npx tsx scripts/extended-doc-sync-inventory.ts --inventory --out <file> [--ledger <file>] [--private-root <dir>]\n' +
    '         [--tier A|B] [--limit <n>] [--slice <id>[,<id>...]]\n' +
    '       npx tsx scripts/extended-doc-sync-inventory.ts --record --results <file> --ledger <file> --from <inventory file>\n' +
    '       npx tsx scripts/extended-doc-sync-inventory.ts --status --ledger <file> [--private-root <dir>]\n' +
    '       npx tsx scripts/extended-doc-sync-inventory.ts --set-scope --scope <file> --ledger <file> [--private-root <dir>]\n' +
    '       npx tsx scripts/extended-doc-sync-inventory.ts --accept-edits --ledger <file> --from <fresh inventory file> [--units <id>[,<id>...]]\n' +
    '       npx tsx scripts/extended-doc-sync-inventory.ts --rebase-fingerprints --ledger <file> --from <fresh inventory file> --texts <run dir>[,<run dir>...]\n' +
    '       add --purpose hunt --scope-from <doc sync ledger> to --inventory, --status or --record for the bug hunt\n',
  );
  process.exit(code);
}

function refuse(message: string): never {
  process.stderr.write(`extended-doc-sync-inventory: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv: string[]): { mode: string; flags: Record<string, string> } {
  const modes = ['--inventory', '--record', '--status', '--set-scope', '--accept-edits', '--rebase-fingerprints'];
  const valued = ['--out', '--ledger', '--results', '--from', '--private-root', '--tier', '--limit', '--slice', '--scope', '--purpose', '--scope-from', '--units', '--texts'];
  let mode = '';
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') usage(0);
    if (modes.includes(a)) {
      if (mode) usage(2);
      mode = a.slice(2);
    } else if (valued.includes(a) && argv[i + 1]) {
      flags[a.slice(2)] = argv[++i];
    } else {
      process.stderr.write(`extended-doc-sync-inventory: unknown option '${a}'\n`);
      usage(2);
    }
  }
  if (!mode) usage(2);
  const need: Record<string, string[]> = {
    inventory: ['out'], record: ['results', 'ledger', 'from'], status: ['ledger'], 'set-scope': ['scope', 'ledger'], 'accept-edits': ['ledger', 'from'], 'rebase-fingerprints': ['ledger', 'from', 'texts'],
  };
  for (const f of need[mode]) {
    if (!flags[f]) refuse(`--${mode} needs --${f}`);
  }
  // The hunt reads its scope from the doc sync's ledger and keeps its own progress
  // apart, so it needs both, and a scope given to a doc run would be ignored.
  if (flags.purpose && !['doc', 'hunt'].includes(flags.purpose)) refuse(`--purpose must be doc or hunt, not '${flags.purpose}'`);
  if (flags.purpose === 'hunt' && mode === 'set-scope') refuse('the hunt sets no scope; it reads the doc sync\'s');
  if (flags.purpose === 'hunt' && mode === 'accept-edits') refuse('the hunt accepts no edits; the doc sync does');
  if (flags.purpose === 'hunt' && mode === 'rebase-fingerprints') refuse('the hunt rebases nothing; the doc sync does');
  if (flags.texts && mode !== 'rebase-fingerprints') refuse('--texts goes only with --rebase-fingerprints');
  if (flags.purpose === 'hunt' && mode !== 'record' && !flags['scope-from']) refuse('--purpose hunt needs --scope-from <doc sync ledger>');
  if (flags.purpose === 'hunt' && mode !== 'record' && !flags.ledger) refuse('--purpose hunt needs --ledger <hunt ledger>');
  if (flags['scope-from'] && flags.purpose !== 'hunt') refuse('--scope-from goes only with --purpose hunt');
  if (flags.units && mode !== 'accept-edits') refuse('--units goes only with --accept-edits');
  if (flags.tier && !['A', 'B'].includes(flags.tier)) refuse(`--tier must be A or B, not '${flags.tier}'`);
  if (flags.limit && !/^[1-9]\d*$/.test(flags.limit)) refuse(`--limit must be a positive whole number, not '${flags.limit}'`);
  // A named slice is read whatever its tier; naming both leaves unclear which selection was meant.
  if (flags.slice && (flags.tier || flags.limit)) refuse('--slice cannot be given with --tier or --limit');
  return { mode, flags };
}

function git(args: string[], root: string): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
}

function read(root: string, rel: string): string {
  const abs = path.join(root, rel);
  return existsSync(abs) ? readFileSync(abs, 'utf8') : '';
}

/** Content hashes of the working-tree files, so an uncommitted edit counts as a change. */
function contentHashes(root: string, files: string[]): Record<string, string> {
  if (files.length === 0) return {};
  const out = execFileSync('git', ['hash-object', '--stdin-paths'], {
    cwd: root, input: files.join('\n'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).trim().split('\n');
  return Object.fromEntries(files.map((f, i) => [f, out[i]]));
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// GitHub's heading anchor: lowercase, punctuation other than hyphen and underscore
// dropped, spaces to hyphens.
function slug(heading: string): string {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

/** Whether a repository path a document names exists, allowing a module named without its extension. */
function pathExists(root: string, p: string): boolean {
  const abs = path.join(root, p);
  return ['', '.ts', '.js', '.sh', '.py', '/index.ts'].some((ext) => existsSync(abs + ext));
}

// A documentation unit is one heading section and carries the hash of its own text; a
// code unit is one commented file and carries the file's hash.
interface Cite { file: string; line: number }
interface Unit {
  id: string; file: string; start: number; end: number; heading: string; lines: number; hash: string; group?: string;
  // A file unit's document lines that name it, and the scripts it hands work to.
  cites?: Cite[]; halves?: string[];
  // A file unit's fingerprint without the document lines: what decides whether its code changed.
  codeHash?: string;
}
interface Finding { check: string; file: string; line: number; detail: string }
type Tier = 'A' | 'B';
// An area's slice also names the file units its sections cite, read with it.
interface Slice { id: string; tier: Tier; writePath: boolean; units: Unit[]; hash: string; lines: number; files?: string[] }
// The maintainer's approved scope: the slices a run may read, each a slice id or an id
// prefix, in the order they are read, and how many one run may read. Findings outside it
// are parked, never asked, until the scope covers them.
// An area gathers every section, in any document, about one critical subject, so one
// reader sees every account of it together, and every file those sections name. A
// section is `<file>#<heading>` and carries its subtree; where two references nest, the
// deeper one decides. `files` adds the code under a directory whole, or one file read
// beside the sections that govern it. `exclude` names
// sections that wait outside the scope. Every section of a document an area or an
// exclusion names must land in exactly one of them.
interface AreaFile { path: string; sections: string[] }
interface Area { id: string; title: string; sections: string[]; files?: Array<string | AreaFile> }
// `runLines` bounds what one run over an area scope reads, in place of a slice count.
interface Scope { slices: string[]; perRun?: number; runLines?: number; areas?: Area[]; exclude?: string[]; ruling?: string }
interface Ledger {
  head?: string;
  scope?: Scope;
  slices?: Record<string, string>;
  // File units read, by id, at the fingerprint they were read at.
  units?: Record<string, string>;
  // The same file units, by id, at the fingerprint of their code alone.
  code?: Record<string, string>;
  findings?: Array<{ id?: string; slice?: string }>;
  parked?: Array<{ id?: string }>;
  rulings?: Array<{ id: string }>;
}

function vocabulary(root: string, codeFiles: string[]) {
  const schema = read(root, SCHEMA);
  const tables = [...schema.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)/gi)].map((m) => m[1]);
  const stories = [...read(root, STORIES_DOC).matchAll(/^###\s+([A-Z]+_\w+)/gm)].map((m) => m[1]);
  const jobs = [...read(root, JOBS_DOC).matchAll(/^###\s+(SYS_\w+)/gm)].map((m) => m[1]);
  // An entry is written either `**Term:**` or `**Term**:`; reading only one form loses
  // most of the glossary.
  const glossary = [...read(root, GLOSSARY_DOC).matchAll(/^\*\*([^*]+?)(?::\*\*|\*\*:)/gm)].map((m) => m[1].trim());
  const services = codeFiles.filter((f) => /^src\/services\/[^/]+\.ts$/.test(f)).map((f) => path.basename(f, '.ts'));
  return { tables, stories, jobs, glossary, services };
}

function docUnits(root: string, docs: string[]): Unit[] {
  const units: Unit[] = [];
  for (const file of docs) {
    const lines = read(root, file).split('\n');
    const starts: Array<{ line: number; heading: string }> = [{ line: 1, heading: '(preamble)' }];
    let fence = false;
    lines.forEach((l, i) => {
      if (/^\s*```/.test(l)) fence = !fence;
      const m = !fence && /^(#{1,3})\s+(.+)$/.exec(l);
      if (m) starts.push({ line: i + 1, heading: m[2].trim() });
    });
    starts.forEach((s, i) => {
      const end = (starts[i + 1]?.line ?? lines.length + 1) - 1;
      if (end < s.line) return;
      // A section too long for one careful read is split, never skipped.
      for (let a = s.line; a <= end; a += SECTION_MAX_LINES) {
        const b = Math.min(end, a + SECTION_MAX_LINES - 1);
        const hash = sha(lines.slice(a - 1, b).join('\n'));
        units.push({ id: `doc:${file}#${a}`, file, start: a, end: b, heading: s.heading, lines: b - a + 1, hash });
      }
    });
  }
  return units;
}

function commentUnits(root: string, codeFiles: string[], hashes: Record<string, string>): Unit[] {
  const units: Unit[] = [];
  for (const file of codeFiles) {
    if (!CODE_EXT.test(file)) continue;
    const lines = read(root, file).split('\n');
    const comments = commentLines(lines, file);
    if (comments.size === 0) continue;
    if (file !== DB_MODULE) {
      units.push({ id: `comments:${file}`, file, start: 1, end: lines.length, heading: '(comments)', lines: comments.size, hash: hashes[file] });
      continue;
    }
    // The statement module is one unit per exported group, so each group is read with the
    // service that uses it rather than all of them in one oversized read.
    const starts = [1];
    lines.forEach((l, i) => { if (i > 0 && /^export\s+(?:const|function)\s+\w+/.test(l)) starts.push(i + 1); });
    starts.forEach((a, k) => {
      const b = (starts[k + 1] ?? lines.length + 1) - 1;
      const count = [...comments].filter((n) => n >= a && n <= b).length;
      const group = /^export\s+(?:const|function)\s+(\w+)/.exec(lines[a - 1])?.[1];
      if (count === 0 && !group) return;
      units.push({
        id: `comments:${file}#${a}`, file, start: a, end: b, heading: group ?? '(preamble)', lines: Math.max(count, 1),
        hash: sha(lines.slice(a - 1, b).join('\n')), group,
      });
    });
  }
  return units;
}

/**
 * One slice's text, numbered by source line. A documentation section is copied whole.
 * A source file contributes only its comment blocks, each followed by the code line it
 * describes, because the comment is the claim and the line beside it is what it is
 * about; the reader opens the rest of the file only where it needs to.
 */
function sliceText(root: string, units: Unit[]): string {
  return units.map((u) => {
    const lines = read(root, u.file).split('\n');
    const keep = new Set<number>();
    if (u.id.startsWith('comments:')) {
      const comments = new Set([...commentLines(lines, u.file)].filter((n) => n >= u.start && n <= u.end));
      for (const n of comments) {
        keep.add(n);
        if (comments.has(n + 1)) continue;
        let next = n + 1;
        while (next <= lines.length && lines[next - 1].trim() === '') next++;
        if (next <= lines.length) keep.add(next);
      }
    } else {
      for (let n = u.start; n <= u.end; n++) keep.add(n);
    }
    const body: string[] = [];
    let last = 0;
    for (const n of [...keep].sort((a, b) => a - b)) {
      // Marks omitted code; a gap of blank lines omits nothing.
      if (last && lines.slice(last, n - 1).some((l) => l.trim() !== '')) body.push('...');
      body.push(`${n}: ${lines[n - 1]}`);
      last = n;
    }
    return `=== ${u.id} ===\n${body.join('\n')}`;
  }).join('\n\n') + '\n';
}

/** The relative modules a source file imports, resolved to repository paths. */
function importsOf(root: string, file: string, known: Set<string>): string[] {
  const out: string[] = [];
  for (const m of read(root, file).matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|^import\s+)['"](\.{1,2}\/[^'"]+)['"]/gm)) {
    const base = path.normalize(path.join(path.dirname(file), m[1])).replace(/\.js$/, '');
    const hit = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((c) => known.has(c));
    if (hit) out.push(hit);
  }
  return out;
}

/** Every source file a production entry point reaches by import, the testkit excluded. */
function reachable(root: string, srcFiles: Set<string>): Set<string> {
  const seen = new Set<string>();
  const queue = ENTRY_POINTS.filter((f) => srcFiles.has(f));
  while (queue.length) {
    const f = queue.pop()!;
    if (seen.has(f) || NOT_PRODUCTION.test(f)) continue;
    seen.add(f);
    queue.push(...importsOf(root, f, srcFiles));
  }
  return seen;
}

/** Every mounted route as `METHOD /path`, with the controller file that serves it. */
function routeTable(root: string, srcFiles: Set<string>): Array<{ key: string; path: string; controller?: string }> {
  const out: Array<{ key: string; path: string; controller?: string }> = [];
  for (const [file, mount] of Object.entries(ROUTE_MOUNTS)) {
    const text = read(root, file);
    // The controller each imported name comes from.
    const controllers = new Map<string, string>();
    for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = importsOf(root, file, srcFiles).find((t) => t.endsWith(`${path.basename(m[2])}.ts`));
      for (const name of m[1].split(',').map((n) => n.trim().split(/\s+as\s+/).pop()!).filter(Boolean)) {
        if (target) controllers.set(name, target);
      }
    }
    for (const line of text.split('\n')) {
      const r = /\.(get|post|put|patch|delete)\(\s*['"`](\/[^'"`]*)['"`]/.exec(line);
      if (!r) continue;
      const p = `${mount}${r[2] === '/' && mount ? '' : r[2]}` || '/';
      const handler = [...line.matchAll(/\b(\w+)\.\w+\s*[,)]/g)].map((h) => controllers.get(h[1])).find(Boolean);
      out.push({ key: `${r[1].toUpperCase()} ${p}`, path: p, controller: handler });
    }
  }
  return out;
}

/** The stories each route serves, from the route-to-story ledger the crawl suite keeps exact. */
function routeStories(root: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of read(root, ROUTE_STORIES).matchAll(/'((?:GET|POST|PUT|PATCH|DELETE) \/[^']*)':\s*\{\s*stories:\s*\[([^\]]*)\]/g)) {
    out.set(m[1], [...m[2].matchAll(/'([^']+)'/g)].map((s) => s[1]));
  }
  return out;
}

const isDeferred = (root: string, u: Unit): boolean => {
  if (DEFERRED.test(u.heading)) return true;
  const body = read(root, u.file).split('\n').slice(u.start, u.end).find((l) => l.trim() !== '');
  return Boolean(body && DEFERRED.test(body));
};

/** Units packed in order into slices of at most the line budget; a larger unit is a slice alone. */
function chunk(prefix: string, units: Unit[], tier: Tier): Array<Omit<Slice, 'hash' | 'lines' | 'writePath'>> {
  const out: Array<Omit<Slice, 'hash' | 'lines' | 'writePath'>> = [];
  let cur: Unit[] = [];
  let size = 0;
  for (const u of units) {
    if (cur.length && size + u.lines > SLICE_MAX_LINES) {
      out.push({ id: `${prefix}#${out.length + 1}`, tier, units: cur });
      cur = [];
      size = 0;
    }
    cur.push(u);
    size += u.lines;
  }
  if (cur.length) out.push({ id: out.length === 0 ? prefix : `${prefix}#${out.length + 1}`, tier, units: cur });
  return out;
}

/**
 * The slices, derived from the code so they need no upkeep. Each service owns its
 * controller (the one named for it, else the first that imports it), that controller's
 * templates, the helpers only it imports first, the story sections its controller's
 * routes serve, the data-model sections of the tables its SQL names most, and the
 * design and governance sections that name it. What no service claims is read per
 * directory or per document.
 */
function buildSlices(
  root: string, srcFiles: string[], dUnits: Unit[], cUnits: Unit[], privateFiles: Set<string>,
  vocab: ReturnType<typeof vocabulary>,
): Slice[] {
  const src = new Set(srcFiles);
  const live = reachable(root, src);
  const unitOf = new Map(cUnits.map((u) => [u.file, u]));
  const claimedFiles = new Set<string>();
  const claimedDocs = new Set<string>();
  const services = srcFiles.filter((f) => /^src\/services\/[^/]+Service\.ts$/.test(f)).sort();
  const nameOf = (f: string): string => path.basename(f, '.ts');
  const stem = (f: string): string => nameOf(f).replace(/(Service|Controller)$/, '').toLowerCase();
  const members = new Map<string, Set<string>>(services.map((s) => [s, new Set([s])]));
  const claim = (service: string, file: string): void => {
    if (claimedFiles.has(file) || !src.has(file)) return;
    claimedFiles.add(file);
    members.get(service)!.add(file);
  };
  services.forEach((s) => claimedFiles.add(s));

  // Controllers: the one named for the service, then any other to the first service it imports.
  const controllers = srcFiles.filter((f) => /^src\/controllers\/[^/]+\.ts$/.test(f)).sort();
  const importedServices = new Map(controllers.map((c) => [c, importsOf(root, c, src).filter((i) => services.includes(i)).sort()]));
  for (const c of controllers) {
    const named = services.find((s) => stem(s) === stem(c));
    if (named) claim(named, c);
  }
  for (const c of controllers) {
    const first = importedServices.get(c)?.[0];
    if (first) claim(first, c);
  }
  // Helpers in the services directory go with the first service that imports them.
  const helpers = srcFiles.filter((f) => /^src\/services\/[^/]+\.ts$/.test(f) && !services.includes(f)).sort();
  for (const h of helpers) {
    const owner = services.find((s) => importsOf(root, s, src).includes(h));
    if (owner) claim(owner, h);
  }
  // Statement groups go with the service named for them, else the first that imports them.
  const groupUnits = cUnits.filter((u) => u.group);
  const dbImports = new Map(services.map((s) => {
    const names = new Set<string>();
    for (const m of read(root, s).matchAll(/import\s*\{([^}]+)\}\s*from\s*['"][./]+db\/db['"]/g)) {
      for (const n of m[1].split(',')) names.add(n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]);
    }
    return [s, names] as const;
  }));
  const groupOwner = new Map<string, string>();
  for (const g of groupUnits) {
    const importers = services.filter((s) => dbImports.get(s)!.has(g.group!));
    const owner = importers.find((s) => g.group!.toLowerCase().startsWith(stem(s))) ?? importers[0];
    if (owner) groupOwner.set(g.id, owner);
  }
  // A service's SQL is its own text and the statement groups it imports.
  const sqlOf = new Map(services.map((s) => [s, [read(root, s), ...groupUnits
    .filter((g) => dbImports.get(s)!.has(g.group!))
    .map((g) => read(root, g.file).split('\n').slice(g.start - 1, g.end).join('\n'))].join('\n')]));
  // Templates a claimed controller renders.
  for (const s of services) {
    for (const f of [...members.get(s)!].filter((m) => m.startsWith('src/controllers/'))) {
      for (const m of read(root, f).matchAll(/render\(\s*['"]([\w/-]+)['"]/g)) claim(s, `src/views/${m[1]}.hbs`);
    }
  }

  // Story sections, through the routes each controller serves.
  const storyOwner = new Map<string, string>();
  const rs = routeStories(root);
  const controllerOwner = new Map<string, string>();
  for (const s of services) for (const f of members.get(s)!) if (f.startsWith('src/controllers/')) controllerOwner.set(f, s);
  for (const r of routeTable(root, src)) {
    const owner = r.controller ? controllerOwner.get(r.controller) : undefined;
    if (!owner) continue;
    for (const story of rs.get(r.key) ?? []) if (!storyOwner.has(story)) storyOwner.set(story, owner);
  }
  const docsBy = new Map<string, Unit[]>(services.map((s) => [s, []]));
  const deferred: Unit[] = [];
  const add = (s: string, u: Unit): void => {
    if (claimedDocs.has(u.id)) return;
    claimedDocs.add(u.id);
    if ([STORIES_DOC, JOBS_DOC].includes(u.file) && isDeferred(root, u)) deferred.push(u);
    else docsBy.get(s)!.push(u);
  };
  const serviceText = sqlOf;
  for (const u of dUnits) {
    if (u.file === STORIES_DOC || u.file === JOBS_DOC) {
      const id = /^([A-Z]+_\w+)/.exec(u.heading)?.[1];
      // A job is owned by the service its section names.
      const owner = id && (storyOwner.get(id)
        ?? services.find((s) => new RegExp(`\\b${escapeRe(nameOf(s))}\\b`).test(sliceText(root, [u]))));
      if (owner) add(owner, u);
      else if (isDeferred(root, u)) { claimedDocs.add(u.id); deferred.push(u); }
    } else if (u.file === DATA_MODEL_DOC) {
      // A data-model section goes to the service whose SQL uses the most of the tables it
      // names in code quotes, ties going to the one naming them most often.
      const text = sliceText(root, [u]);
      const tables = vocab.tables.filter((t) => text.includes(`\`${t}\``));
      if (tables.length === 0) continue;
      const score = (s: string): [number, number] => {
        const counts = tables.map((t) => (serviceText.get(s)!.match(new RegExp(`\\b${escapeRe(t)}\\b`, 'g')) ?? []).length);
        return [counts.filter((n) => n > 0).length, counts.reduce((a, b) => a + b, 0)];
      };
      const best = services.map((s) => [s, score(s)] as const).filter(([, [k]]) => k > 0)
        .sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1])[0];
      if (best) add(best[0], u);
    } else if (u.file === DECISIONS_DOC || u.file === GOVERNANCE_DOC) {
      const text = sliceText(root, [u]);
      const best = services.map((s) => [s, (text.match(new RegExp(`\\b${escapeRe(nameOf(s))}\\b`, 'g')) ?? []).length] as const)
        .filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])[0];
      if (best) add(best[0], u);
    }
  }

  const slices: Array<Omit<Slice, 'hash' | 'lines' | 'writePath'>> = [];
  for (const s of services) {
    const code = [...members.get(s)!].sort().map((f) => unitOf.get(f)).filter((u): u is Unit => Boolean(u));
    code.push(...groupUnits.filter((g) => groupOwner.get(g.id) === s));
    // The service file itself is read even when it carries no comment: a missing header is a finding.
    if (!unitOf.has(s)) code.unshift({ id: `comments:${s}`, file: s, start: 1, end: 1, heading: '(no comments)', lines: 1, hash: sha(read(root, s)) });
    slices.push({ id: `service:${nameOf(s)}`, tier: live.has(s) ? 'A' : 'B', units: [...code, ...docsBy.get(s)!] });
  }
  if (deferred.length) slices.push(...chunk('stories:deferred', deferred, 'B'));
  // Commented application files no service claims, per directory.
  const byDir = new Map<string, Unit[]>();
  for (const u of cUnits.filter((x) => (x.group ? !groupOwner.has(x.id) : !claimedFiles.has(x.file)))) {
    const dir = path.dirname(u.file);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir)!.push(u);
  }
  for (const [dir, units] of [...byDir].sort()) {
    const tier: Tier = units.some((u) => live.has(u.file)) ? 'A' : 'B';
    slices.push(...chunk(`dir:${dir}`, units, tier));
  }
  // Document sections no service claims, per document.
  const byDoc = new Map<string, Unit[]>();
  for (const u of dUnits.filter((x) => !claimedDocs.has(x.id))) {
    if (!byDoc.has(u.file)) byDoc.set(u.file, []);
    byDoc.get(u.file)!.push(u);
  }
  for (const [file, units] of [...byDoc].sort()) {
    const tier: Tier = DESIGN_DOCS.includes(file) || privateFiles.has(file) ? 'A' : 'B';
    slices.push(...chunk(`doc:${file}`, units, tier));
  }
  const writes = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i;
  return slices.map((s) => ({
    ...s,
    writePath: s.id.startsWith('service:') && writes.test(sqlOf.get(`src/services/${s.id.slice('service:'.length)}.ts`) ?? ''),
    hash: sha(s.units.map((u) => `${u.id}:${u.hash}`).join('\n')),
    lines: s.units.reduce((n, u) => n + u.lines, 0),
  }));
}

/** The order slices are read in: tier A first; within a tier, write-path services, then go-live documents, then the rest. */
function readingOrder(slices: Slice[], privateFiles: Set<string>): Slice[] {
  const rank = (s: Slice): number => (s.writePath ? 0 : s.units.some((u) => privateFiles.has(u.file)) ? 1 : 2);
  return [...slices].sort((a, b) => a.tier.localeCompare(b.tier) || rank(a) - rank(b) || a.id.localeCompare(b.id));
}

function mechanical(
  root: string, docs: string[], allCode: string[], vocab: ReturnType<typeof vocabulary>, privateFiles: Set<string>,
): Finding[] {
  const findings: Finding[] = [];
  const anchors = new Map<string, Set<string>>();
  const anchorsOf = (file: string): Set<string> => {
    if (!anchors.has(file)) {
      anchors.set(file, new Set([...read(root, file).matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(m[1]))));
    }
    return anchors.get(file)!;
  };
  const known = new Set([...vocab.stories, ...vocab.jobs]);
  const canonical = new Set(CANONICAL);
  // A gitignored path (a run's generated output) legitimately exists only after a run.
  const ignored = (p: string): boolean =>
    spawnSync('git', ['check-ignore', '-q', p], { cwd: root }).status === 0;
  for (const file of docs) {
    const lines = read(root, file).split('\n');
    let fence = false;
    lines.forEach((text, i) => {
      if (/^\s*```/.test(text)) fence = !fence;
      if (fence) return;
      const line = i + 1;
      // A link written inside inline code is an example, not a link.
      const prose = text.replace(/`[^`]*`/g, '');
      for (const m of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
        const target = m[1];
        // A bare number in brackets-then-parentheses is trick notation, not a link.
        if (/^(https?:|mailto:)/.test(target) || /^[+-]?\d+$/.test(target)) continue;
        const [p, anchor] = target.split('#');
        const resolved = p ? path.normalize(path.join(path.dirname(file), p)) : file;
        if (p && !existsSync(path.join(root, resolved))) {
          findings.push({ check: 'broken-link', file, line, detail: `link target ${target} does not exist` });
        } else if (anchor && resolved.endsWith('.md') && !anchorsOf(resolved).has(anchor.toLowerCase())) {
          findings.push({ check: 'broken-anchor', file, line, detail: `no heading for #${anchor} in ${resolved}` });
        }
      }
      for (const m of text.matchAll(/`((?:src|scripts|tests|docs|database|terraform|docker|legacy_data|ifpa|\.claude)\/[^`\s]+)`/g)) {
        // A trailing :line or :symbol locates inside the file; a placeholder is not a path.
        const p = m[1].replace(/(\.\w+):[\w.-]+$/, '$1').replace(/\/$/, '');
        if (/[*<>{}$…]/.test(p) || ignored(p)) continue;
        if (!pathExists(root, p)) {
          findings.push({ check: 'missing-path', file, line, detail: `path ${p} does not exist` });
        }
      }
      for (const m of text.matchAll(/\b(?:V|M|A|EO|CL|GO|SYS)_[A-Z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*\b/g)) {
        // Story and job identifiers are mixed case; an all-capitals name is a file or constant.
        if (!/[a-z]/.test(m[0])) continue;
        if (!known.has(m[0])) {
          findings.push({ check: 'unknown-story-id', file, line, detail: `${m[0]} names no story or job heading` });
        }
      }
      if (canonical.has(file)) {
        const stale = /Last updated:|\bas of (?:\d|today|now)\b|\bsprint\b/i.exec(text);
        if (stale) findings.push({ check: 'stale-token', file, line, detail: `"${stale[0]}" in a canonical document` });
        if (/\bcurrently\b/i.test(text)) {
          findings.push({ check: 'stale-token-candidate', file, line, detail: '"currently" (drift only if it states build status)' });
        }
      }
      // A locator after "see", "per", "under" or "from" names a section by number alone
      // unless a title follows it: a parenthesis, a dash, a quote, or a capitalised or
      // code-quoted heading word. Public documents may keep a bracketed or "the §N" number
      // beside a self-contained sentence; the private documents cite sections by title
      // only, so there every section number is flagged.
      const locator = privateFiles.has(file)
        ? /§\s?\d+(?:\.\d+)*[a-z]?/gi
        : /\b(?:see|per|under|from)\s+§\s?\d+(?:\.\d+)*[a-z]?/gi;
      for (const m of text.matchAll(locator)) {
        const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 3);
        if (!/^\s*[(—"“]/.test(after) && !/^,?\s+the\b/.test(after) && !/^\s+[A-Z`*"“]/.test(after)) {
          findings.push({ check: 'bare-locator', file, line, detail: `"${m[0]}" has no title beside it` });
        }
      }
    });
  }
  const dataModel = read(root, DATA_MODEL_DOC);
  for (const t of vocab.tables) {
    if (!new RegExp(`\\b${t}\\b`).test(dataModel)) {
      findings.push({ check: 'table-absent-from-data-model', file: SCHEMA, line: 0, detail: `table ${t} is never named in ${DATA_MODEL_DOC}` });
    }
  }
  findings.push(...quantityMismatches(root, docs, vocab.glossary));
  findings.push(...unmarkedPrivateDocs(root, docs, allCode, privateFiles));
  findings.push(...unreadColumns(root, allCode));
  findings.push(...unknownRoutes(root, docs, allCode));
  findings.push(...unknownIdentifiers(root, docs, allCode));
  findings.push(...scriptFlags(root, docs.filter((d) => privateFiles.has(d))));
  return findings;
}

/**
 * One quantity stated with different values in different places: a glossary term's
 * price, retention or period. A value restated in several documents drifts when one copy
 * is updated, and the reader of a stale copy acts on a wrong number. The quantity is
 * tied to the nearest glossary term before it in the same clause, because that term is
 * what the number is about; a number with no such term is the model stage's to read.
 * One finding per quantity, listing every value with where it is stated.
 */
function quantityMismatches(root: string, docs: string[], terms: string[]): Finding[] {
  const usable = terms.filter((t) => t.length >= 3);
  if (usable.length === 0) return [];
  const termRe = new RegExp(`\\b(${usable.map(escapeRe).join('|')})\\b`, 'g');
  // A money amount (a range such as $50-100 is not one value), or a count of days, months or years.
  const amountRe = /\\?\$\s?(\d[\d,]*(?:\.\d+)?)(?![\d,]*\s*-\s*\d)|\b(\d[\d,]*)[\s-](days?|months?|years?)\b/g;
  const seen = new Map<string, Array<{ value: number; file: string; line: number }>>();
  for (const file of docs) {
    let fence = false;
    read(root, file).split('\n').forEach((text, i) => {
      if (/^\s*```/.test(text)) fence = !fence;
      if (fence) return;
      const hits = [...text.matchAll(termRe)].map((m) => ({ term: m[1], end: (m.index ?? 0) + m[0].length }));
      for (const a of text.matchAll(amountRe)) {
        const at = a.index ?? 0;
        const before = hits.filter((h) => h.end <= at && at - h.end <= 60 && !/[.;,]/.test(text.slice(h.end, at)));
        const owner = before[before.length - 1];
        if (!owner) continue;
        const unit = a[1] !== undefined ? 'money' : a[3].replace(/s$/, '');
        const value = Number((a[1] ?? a[2]).replace(/,/g, ''));
        const key = `${owner.term} (${unit})`;
        if (!seen.has(key)) seen.set(key, []);
        seen.get(key)!.push({ value, file, line: i + 1 });
      }
    });
  }
  const findings: Finding[] = [];
  for (const [key, uses] of seen) {
    if (new Set(uses.map((u) => u.value)).size < 2) continue;
    const where = uses.map((u) => `${u.value} at ${u.file}:${u.line}`).join('; ');
    findings.push({ check: 'quantity-mismatch', file: uses[0].file, line: uses[0].line, detail: `${key} is stated as ${where}` });
  }
  return findings;
}

/**
 * Public text that names a private operations document without saying it is private.
 * The private-repository rule requires the word on the same line, because the bare name
 * reads as a file in this repository that a reader will then fail to find. The private
 * documents themselves are exempt: they are the files.
 */
function unmarkedPrivateDocs(root: string, docs: string[], codeFiles: string[], privateFiles: Set<string>): Finding[] {
  const nameRe = new RegExp(`\\b(${PRIVATE_OPS_DOCS.map(escapeRe).join('|')})\\b`);
  const findings: Finding[] = [];
  for (const file of [...docs, ...codeFiles]) {
    if (privateFiles.has(file)) continue;
    read(root, file).split('\n').forEach((text, i) => {
      const m = nameRe.exec(text);
      if (m && !/private/i.test(text)) {
        findings.push({ check: 'unmarked-private-doc', file, line: i + 1, detail: `${m[1]} named without marking it private` });
      }
    });
  }
  return findings;
}

/**
 * A schema column no application code, script or loader names. A column nothing reads or
 * writes is either dead, so its data-model entry describes nothing, or read under a name
 * built at run time, which a reader of the code cannot follow either. Tests and the schema's
 * own migrations do not count as use. Generic and single-word names are skipped, as the
 * per-change doc sync skips them, because a search for them finds the word, not the column.
 */
function unreadColumns(root: string, codeFiles: string[]): Finding[] {
  const schemaLines = read(root, SCHEMA).split('\n');
  const columns = new Map<string, number>();
  schemaLines.forEach((l, i) => {
    for (const e of extractEntities(l, SCHEMA)) {
      if (e.kind === 'column' && isSearchable(e) && !columns.has(e.name)) columns.set(e.name, i + 1);
    }
  });
  if (columns.size === 0) return [];
  const used = new Set<string>();
  for (const f of codeFiles) {
    if (f === SCHEMA || f.startsWith('database/') || f.startsWith('tests/')) continue;
    for (const m of read(root, f).matchAll(/\b[a-z][a-z0-9]*_[a-z0-9_]+\b/g)) used.add(m[0]);
  }
  return [...columns].filter(([c]) => !used.has(c)).map(([c, line]) => ({
    check: 'column-unread', file: SCHEMA, line, detail: `column ${c} is named by no code outside the schema and tests`,
  }));
}

/**
 * A site address a document names, in code quotes, that no route serves. A reader sent
 * to it gets the not-found page, and a story naming it describes a page that moved. Only
 * addresses under a section the site actually serves are judged, so a file path or a
 * host path is never mistaken for one; a placeholder segment (`:key`, `<slug>`, `{id}`,
 * `*`) matches any segment.
 */
function unknownRoutes(root: string, docs: string[], allCode: string[]): Finding[] {
  const src = new Set(allCode.filter((f) => AUDITED_CODE.test(f)));
  const routes = routeTable(root, src).map((r) => r.path.split('/').filter(Boolean));
  // A path a router registers through a named constant, the routes the application
  // registers itself, and the fixed list of old addresses the site still redirects.
  for (const [file, mount] of Object.entries(ROUTE_MOUNTS)) {
    for (const m of read(root, file).matchAll(/['"`](\/[\w./:-]*)['"`]/g)) routes.push(`${mount}${m[1]}`.split('/').filter(Boolean));
  }
  for (const m of read(root, 'src/lib/legacyRedirects.ts').matchAll(/['"`](\/[\w./-]+)['"`]/g)) routes.push(m[1].split('/').filter(Boolean));
  // A mount point named alone is the section, not a page.
  const mounts = new Set(Object.values(ROUTE_MOUNTS).filter(Boolean).map((m) => m.slice(1)));
  // What the application serves itself (a static mount, a report endpoint) serves every path under it.
  const prefixes: string[][] = [];
  for (const line of read(root, 'src/app.ts').split('\n')) {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
    for (const m of line.matchAll(/['"`](\/[\w./-]+)['"`]/g)) {
      const segs = m[1].split('/').filter(Boolean);
      if (!(segs.length === 1 && mounts.has(segs[0]))) prefixes.push(segs);
    }
  }
  if (routes.length === 0) return [];
  const sections = new Set([...routes, ...prefixes].map((r) => r[0]).filter(Boolean));
  const placeholder = (s: string): boolean => /^[:*]|^<.*>$|^\{.*\}$|^\.\.\.$|…/.test(s);
  const matches = (p: string, s: string): boolean => p.startsWith(':') || placeholder(s) || p === s;
  const served = (segs: string[]): boolean =>
    routes.some((r) => r.length === segs.length && r.every((p, i) => matches(p, segs[i])))
    || prefixes.some((r) => r.length <= segs.length && r.every((p, i) => matches(p, segs[i])));
  const findings: Finding[] = [];
  for (const file of docs) {
    let fence = false;
    read(root, file).split('\n').forEach((text, i) => {
      if (/^\s*```/.test(text)) fence = !fence;
      if (fence) return;
      for (const m of text.matchAll(/`(?:(?:GET|POST|PUT|PATCH|DELETE)\s+)?(\/[\w\-/:.<>{}*…]*)`/g)) {
        const addr = m[1].replace(/[?#].*$/, '').replace(/\/$/, '');
        const segs = addr.split('/').filter(Boolean);
        if (segs.length === 0 || !sections.has(segs[0]) || /\.\w+$/.test(addr)) continue;
        if (segs.length === 1 && mounts.has(segs[0])) continue;
        // A device file shares the development section's first segment.
        if (/^\/dev\/(?:null|tty|zero|u?random|std(?:in|out|err)|fd\/)/.test(addr)) continue;
        if (!served(segs)) findings.push({ check: 'unknown-route', file, line: i + 1, detail: `${addr} matches no served route` });
      }
    });
  }
  return findings;
}

/**
 * An environment variable or constant a document names, in code quotes, that appears
 * in no code or configuration file. A reader who sets it changes nothing, and a runbook
 * naming it describes a setting that was renamed or removed.
 */
function unknownIdentifiers(root: string, docs: string[], allCode: string[]): Finding[] {
  const known = new Set<string>();
  const tracked = git(['ls-files', '--cached', '--others', '--exclude-standard'], root).split('\n')
    .filter((f) => f && !SKIP.test(f) && !f.endsWith('.md') && (CODE_EXT.test(f) || CONFIG_FILE.test(f) || allCode.includes(f)));
  for (const f of tracked) {
    const abs = path.join(root, f);
    if (!existsSync(abs) || statSync(abs).size > 2 * 1024 * 1024) continue;
    for (const m of readFileSync(abs, 'utf8').matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) known.add(m[0]);
  }
  const findings: Finding[] = [];
  for (const file of docs) {
    let fence = false;
    read(root, file).split('\n').forEach((text, i) => {
      if (/^\s*```/.test(text)) fence = !fence;
      if (fence) return;
      for (const m of text.matchAll(/`\$?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:=[^`]*)?`/g)) {
        if (!known.has(m[1])) findings.push({ check: 'unknown-identifier', file, line: i + 1, detail: `${m[1]} appears in no code or configuration file` });
      }
    });
  }
  return findings;
}

/**
 * A script or one of its flags, named in a go-live operating document, that the script
 * does not have. A cutover step run as written then fails at the moment it is needed.
 * Commands in code blocks are read too, joined across trailing-backslash continuations,
 * and a flag is judged only up to the end of its command.
 */
function scriptFlags(root: string, docs: string[]): Finding[] {
  const findings: Finding[] = [];
  for (const file of docs) {
    const lines = read(root, file).split('\n');
    for (let i = 0; i < lines.length; i++) {
      let text = lines[i];
      const line = i + 1;
      while (text.endsWith('\\') && i + 1 < lines.length) text = `${text.slice(0, -1)} ${lines[++i]}`;
      for (const m of text.matchAll(/(?:^|[\s`(])((?:\.\/)?scripts\/[\w./-]+\.(?:sh|ts|py))\b/g)) {
        const script = m[1].replace(/^\.\//, '');
        const after = text.slice((m.index ?? 0) + m[0].length);
        // A wrapper's own flags end where the command it runs begins.
        const command = (after.split(/`|\s(?:\||&&|;|\|\|)\s/)[0] ?? '')
          .split(/\s(?=(?:\.\/|aws|bash|npm|npx|node|sudo|ssh|terraform|git|scripts\/)\S*)/)[0];
        if (!existsSync(path.join(root, script))) {
          findings.push({ check: 'missing-script', file, line, detail: `${script} does not exist` });
          continue;
        }
        // A flag may be parsed by a helper or remote half the script names.
        const own = read(root, script);
        const helpers = [...own.matchAll(/\b((?:lib|internal)\/[\w.-]+\.(?:sh|ts|py))\b/g)].map((h) => read(root, `scripts/${h[1]}`));
        const body = [own, ...helpers].join('\n');
        for (const f of command.matchAll(/(?:^|\s)(--[a-z][a-z0-9-]*)/g)) {
          if (!body.includes(f[1])) findings.push({ check: 'unknown-script-flag', file, line, detail: `${script} takes no ${f[1]}` });
        }
      }
    }
  }
  return findings;
}

// ---- Areas, file units, and the checks on what the go-live documents name ----

// A run's file units are packed into reads of about this many lines.
const FILE_SLICE_MAX_LINES = 2500;
// What a go-live document can name: what an operator runs and what it builds.
const NAMEABLE = /^(scripts|terraform|docker|ops|database|src)\/|^deploy_to_aws\.sh$/;
// Never handed to a reader: values files, secrets, environment files and binaries.
const NEVER_READ = /(\.tfvars$|secret|(^|\/)\.env|^docker\/env\/|__pycache__)/i;
// Not what runs production or what an operator reaches for at and after go-live: test
// and development support, the merge-time gates, staging's own infrastructure, the
// schema and curated content (the features' and the data model's), and the retired
// pipeline.
const NOT_OPERATIONAL = /^(src\/testkit|src\/content|src\/dev-bootstrap|scripts\/ci|scripts\/e2e|scripts\/pentest|terraform\/staging|database\/schema\.sql)(\/|$)/;
// Only text a reader can judge.
const TEXT_FILE = /\.(sh|ts|js|mjs|cjs|py|tf|hbs|sql|ya?ml|conf|json|service|timer|toml)$|(^|\/)Dockerfile[\w.-]*$/;
// A directory named whole is read whole only when it is this small; a larger one is too
// broad to be the subject of one statement.
const DIR_CITE_MAX_FILES = 40;
const EXCLUDED = '(excluded)';
// Commands whose own flags a script header may quote.
const EXTERNAL_COMMAND = /\b(aws|terraform|ssh|scp|docker|git|npm|npx|node|curl|sudo|systemctl|openssl|jq|rsync|sqlite3|gh|tsx)\s/;

interface Section { file: string; heading: string; level: number; start: number; end: number }

/** Every heading of a document, read outside code fences, with the lines its subtree covers. */
function sections(root: string, file: string): Section[] {
  const lines = read(root, file).split('\n');
  const heads: Array<{ line: number; level: number; heading: string }> = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*```/.test(l)) fence = !fence;
    const m = !fence && /^(#{1,6})\s+(.+)$/.exec(l);
    if (m) heads.push({ line: i + 1, level: m[1].length, heading: m[2].trim() });
  });
  return heads.map((h, i) => {
    const next = heads.slice(i + 1).find((n) => n.level <= h.level);
    return { file, heading: h.heading, level: h.level, start: h.line, end: (next?.line ?? lines.length + 1) - 1 };
  });
}

function resolveSection(root: string, ref: string, cache: Map<string, Section[]>): Section {
  const i = ref.indexOf('#');
  if (i < 1) refuse(`a section is <file>#<heading>, not '${ref}'`);
  const file = ref.slice(0, i);
  const heading = ref.slice(i + 1);
  if (!cache.has(file)) cache.set(file, sections(root, file));
  const hits = cache.get(file)!.filter((s) => s.heading === heading);
  if (hits.length !== 1) refuse(`${hits.length ? 'more than one' : 'no'} heading '${heading}' in ${file}`);
  return hits[0];
}

/**
 * The area, or the exclusion, each unit of an area's documents belongs to. The deepest
 * section containing the unit decides, so an area can take one subsection of a section
 * another area or the exclusion holds. A unit nothing claims is refused, because a
 * section silently left out of every area is a section never checked.
 */
function assignAreas(root: string, scope: Scope, dUnits: Unit[]): Map<string, string> {
  const cache = new Map<string, Section[]>();
  const refs: Array<{ owner: string; ref: string; s: Section }> = [];
  for (const a of scope.areas ?? []) for (const r of a.sections) refs.push({ owner: a.id, ref: r, s: resolveSection(root, r, cache) });
  for (const r of scope.exclude ?? []) refs.push({ owner: EXCLUDED, ref: r, s: resolveSection(root, r, cache) });
  const seen = new Map<string, string>();
  for (const r of refs) {
    if (seen.has(r.ref)) refuse(`section ${r.ref} is named by both ${seen.get(r.ref)} and ${r.owner}`);
    seen.set(r.ref, r.owner);
  }
  const files = new Set(refs.map((r) => r.s.file));
  const out = new Map<string, string>();
  const orphans = new Set<string>();
  for (const u of dUnits.filter((x) => files.has(x.file))) {
    const best = refs.filter((r) => r.s.file === u.file && r.s.start <= u.start && u.start <= r.s.end)
      .sort((a, b) => b.s.level - a.s.level || b.s.start - a.s.start)[0];
    if (best) out.set(u.id, best.owner);
    else orphans.add(`${u.file}#${u.heading}`);
  }
  if (orphans.size) refuse(`sections no area or exclusion claims: ${[...orphans].join('; ')}`);
  return out;
}

/** A file's opening comment block, the header that says what it is and does. */
function headerOf(lines: string[], file: string): number[] {
  const comments = commentLines(lines, file);
  const out: number[] = [];
  for (let n = 1; n <= lines.length; n++) {
    if (n === 1 && lines[0].startsWith('#!')) continue;
    if (comments.has(n)) out.push(n);
    else if (lines[n - 1].trim() !== '') break;
  }
  return out;
}

/** The paragraph around a document line, so a claim is read with its sentence, capped either side. */
function paragraph(lines: string[], n: number): [number, number] {
  const stop = (k: number): boolean => k < 1 || k > lines.length || lines[k - 1].trim() === '' || /^#{1,6}\s/.test(lines[k - 1]);
  let a = n;
  let b = n;
  while (a > n - 6 && !stop(a - 1)) a--;
  while (b < n + 6 && !stop(b + 1)) b++;
  return [a, b];
}

/**
 * The code files some document units name: by path, by a base name only one file
 * carries, or by a directory small enough to be read whole. A base name several files
 * carry is returned as unresolved rather than guessed.
 */
function namedFiles(root: string, units: Unit[], candidates: string[]): { cites: Map<string, Cite[]>; unresolved: Set<string> } {
  const byBase = new Map<string, string[]>();
  for (const f of candidates) byBase.set(path.basename(f), [...(byBase.get(path.basename(f)) ?? []), f]);
  const known = new Set(candidates);
  const cites = new Map<string, Cite[]>();
  const unresolved = new Set<string>();
  const cite = (f: string, c: Cite): void => {
    const list = cites.get(f) ?? [];
    if (!list.some((x) => x.file === c.file && x.line === c.line)) list.push(c);
    cites.set(f, list);
  };
  for (const u of units) {
    const lines = read(root, u.file).split('\n');
    for (let n = u.start; n <= u.end; n++) {
      const text = lines[n - 1] ?? '';
      const c = { file: u.file, line: n };
      const pathed = new Set<string>();
      for (const m of text.matchAll(/(?:^|[^\w/.-])(?:\.\/)?((?:scripts|terraform|docker|ops|database|src)\/[\w./-]*\w)/g)) {
        pathed.add(path.basename(m[1]));
        if (known.has(m[1])) { cite(m[1], c); continue; }
        // Only an infrastructure directory is a subject in itself; naming a code
        // directory points at a family of files, not at what each one does.
        if (!/^(terraform|docker|ops)\//.test(m[1])) continue;
        const under = candidates.filter((f) => f.startsWith(`${m[1]}/`));
        if (under.length && under.length <= DIR_CITE_MAX_FILES) under.forEach((f) => cite(f, c));
      }
      for (const m of text.matchAll(/(?:^|[^\w/.-])([\w.-]+\.(?:sh|tf|ts|py|ya?ml|conf))\b/g)) {
        if (pathed.has(m[1])) continue;
        // Application files share base names (index.ts, config.ts), so only operator
        // and infrastructure files are recognised by base name alone.
        const hits = (byBase.get(m[1]) ?? []).filter((f) => /^(scripts|terraform|docker|ops)\/|^deploy_to_aws\.sh$/.test(f));
        if (hits.length === 1) cite(hits[0], c);
        else if (hits.length > 1) unresolved.add(m[1]);
      }
    }
  }
  return { cites, unresolved };
}

/**
 * A file unit's text: the whole file numbered with blank lines dropped, its libraries' headers,
 * and every document line that names it, each with its line number so the reader can cite it.
 */
function fileUnitText(root: string, file: string, cites: Cite[]): string {
  const src = read(root, file);
  const lines = src.split('\n');
  const body = lines.map((l, i) => (l.trim() === '' ? '' : `${i + 1}: ${l}`)).filter(Boolean);
  const libs = [...new Set([...src.matchAll(/\b(lib\/[\w.-]+\.(?:sh|ts|py))\b/g)].map((m) => `scripts/${m[1]}`))]
    .filter((p) => p !== file && existsSync(path.join(root, p)));
  const libText = libs.map((p) => {
    const ll = read(root, p).split('\n');
    return `--- header of ${p} ---\n${headerOf(ll, p).map((n) => `${n}: ${ll[n - 1]}`).join('\n')}`;
  });
  const byDoc = new Map<string, Set<number>>();
  for (const c of cites) {
    const [a, b] = paragraph(read(root, c.file).split('\n'), c.line);
    const set = byDoc.get(c.file) ?? new Set<number>();
    for (let k = a; k <= b; k++) set.add(k);
    byDoc.set(c.file, set);
  }
  const citeText = [...byDoc].sort(([a], [b]) => a.localeCompare(b)).map(([f, set]) => {
    const dl = read(root, f).split('\n');
    const out: string[] = [];
    let last = 0;
    for (const k of [...set].sort((x, y) => x - y)) {
      if (last && k > last + 1) out.push('...');
      out.push(`${k}: ${dl[k - 1]}`);
      last = k;
    }
    return `--- ${f}: the lines that name this file ---\n${out.join('\n')}`;
  });
  return [`=== file:${file} ===`, ...body, ...libText, ...citeText].join('\n');
}

const CITES_HEADING = /^--- .+: the lines that name this file ---$/;

/**
 * A file unit's fingerprint: its text with the document lines' numbers left out. An edit
 * elsewhere in a document moves the numbers of every line below it, and a unit whose file
 * and whose lines are unchanged is not due for that. The file's own numbering stays in, since
 * it moves only when the file changes.
 */
function unitFingerprint(text: string): string {
  let cited = false;
  const kept = text.split('\n').map((l) => {
    if (l.startsWith('--- ')) cited = CITES_HEADING.test(l);
    else if (cited) return l.replace(/^\d+: /, '');
    return l;
  });
  return sha(kept.join('\n'));
}

/**
 * The file units of every area: each file its sections name, each remote half such a
 * script names, the code under the area's own directories, and the single files it lists
 * beside the sections that govern them. A file is one unit
 * however many areas name it, carrying every area's lines about it, so it is read once
 * and reread only when the file or a line about it changes.
 */
function buildFileUnits(root: string, scope: Scope, assigned: Map<string, string>, dUnits: Unit[], candidates: string[]) {
  const cites = new Map<string, Cite[]>();
  const areasOf = new Map<string, Set<string>>();
  const unresolved = new Set<string>();
  const cache = new Map<string, Section[]>();
  const add = (f: string, area: string, cs: Cite[]): void => {
    const list = cites.get(f) ?? [];
    for (const c of cs) if (!list.some((x) => x.file === c.file && x.line === c.line)) list.push(c);
    cites.set(f, list);
    areasOf.set(f, (areasOf.get(f) ?? new Set()).add(area));
  };
  for (const a of scope.areas ?? []) {
    const named = namedFiles(root, dUnits.filter((u) => assigned.get(u.id) === a.id), candidates);
    named.unresolved.forEach((n) => unresolved.add(n));
    for (const [f, cs] of named.cites) add(f, a.id, cs);
    for (const entry of a.files ?? []) {
      if (typeof entry === 'string') {
        for (const f of candidates.filter((x) => x.startsWith(`${entry.replace(/\/$/, '')}/`) && CODE_EXT.test(x))) add(f, a.id, []);
        continue;
      }
      if (!candidates.includes(entry.path)) refuse(`${a.id} names a file the audit cannot read: ${entry.path}`);
      if (!entry.sections?.length) refuse(`${a.id} names no section that governs ${entry.path}`);
      add(entry.path, a.id, entry.sections.flatMap((ref) => {
        const { file, start, end } = resolveSection(root, ref, cache);
        return Array.from({ length: end - start + 1 }, (_, k) => ({ file, line: start + k }));
      }));
    }
    // A script's remote half does the work the script describes, so it is read with it.
    for (const f of [...cites.keys()].filter((x) => areasOf.get(x)!.has(a.id) && x.startsWith('scripts/'))) {
      for (const m of read(root, f).matchAll(/\b(internal\/[\w.-]+\.(?:sh|ts|py))\b/g)) {
        const half = `scripts/${m[1]}`;
        if (candidates.includes(half)) add(half, a.id, cites.get(f)!);
      }
    }
  }
  const units: Unit[] = [...cites].sort(([a], [b]) => a.localeCompare(b)).map(([file, cs]) => {
    const text = fileUnitText(root, file, cs);
    return {
      id: `file:${file}`, file, start: 1, end: read(root, file).split('\n').length, heading: '(file)',
      lines: text.split('\n').length, hash: unitFingerprint(text), codeHash: sha(fileUnitText(root, file, [])), cites: cs,
    };
  });
  return { units, areasOf, unresolved: [...unresolved].sort() };
}

/** The design decisions a passage names by title, so a restated rule is read beside its home. */
function decisionsNamed(root: string, text: string, dUnits: Unit[]): Unit[] {
  return dUnits.filter((u) => u.file === DECISIONS_DOC && u.heading !== '(preamble)').filter((u) => {
    const title = u.heading.replace(/^[\d.]+\s+/, '');
    return title.length > 3 && new RegExp(`["“]${escapeRe(title)}["”]`, 'i').test(text);
  });
}

/**
 * What a go-live document or a script header states that the code plainly contradicts:
 * a credential file redirected into a script that opens it itself, a Terraform address
 * or a parameter path nothing defines, a design decision cited by a title none has, and a
 * flag or path a script's header names that its code never reads.
 */
function goLiveChecks(root: string, docs: string[], fileUnits: Unit[], candidates: string[]): Finding[] {
  const findings: Finding[] = [];
  const tf = candidates.filter((f) => f.endsWith('.tf')).map((f) => read(root, f)).join('\n');
  const defined = new Set<string>();
  for (const m of tf.matchAll(/^\s*resource\s+"([\w-]+)"\s+"([\w-]+)"/gm)) defined.add(`${m[1]}.${m[2]}`);
  for (const m of tf.matchAll(/^\s*data\s+"([\w-]+)"\s+"([\w-]+)"/gm)) defined.add(`data.${m[1]}.${m[2]}`);
  for (const m of tf.matchAll(/^\s*module\s+"([\w-]+)"/gm)) defined.add(`module.${m[1]}`);
  const corpus = candidates.filter((f) => !f.endsWith('.md')).map((f) => read(root, f)).join('\n');
  const titles = new Set(sections(root, DECISIONS_DOC).map((s) => s.heading.replace(/^[\d.]+\s+/, '').toLowerCase()));
  for (const file of docs) {
    const lines = read(root, file).split('\n');
    for (let i = 0; i < lines.length; i++) {
      let text = lines[i];
      const line = i + 1;
      while (text.endsWith('\\') && i + 1 < lines.length) text = `${text.slice(0, -1)} ${lines[++i]}`;
      // A redirect is judged against the script it feeds, on the same command.
      if (/<\s*\S*AWS\S*\.txt/.test(text)) {
        // Each script once, however often the line names it.
        const named = new Set([...text.matchAll(/(?:^|[\s`(])((?:\.\/)?scripts\/[\w./-]+\.sh)\b/g)].map((m) => m[1].replace(/^\.\//, '')));
        for (const script of named) {
          const own = read(root, script);
          if (/^[^#\n]*\brequire_operator_credential\b/m.test(own) && !/-t 0\b|--with-stdin/.test(own)) {
            findings.push({ check: 'credential-redirect', file, line, detail: `${script} opens the credential file itself, so the redirect feeds the password to its first prompt` });
          }
        }
      }
      for (const m of text.matchAll(/`([^`]+)`/g)) {
        const code = m[1];
        for (const a of code.matchAll(/\b((?:data\.)?aws_[a-z0-9_]+\.[\w-]+|module\.[\w-]+)/g)) {
          if (!/[<>{}*]/.test(code) && !defined.has(a[1])) {
            findings.push({ check: 'unknown-terraform-reference', file, line, detail: `${a[1]} is defined by no Terraform file` });
          }
        }
        const p = /^(\/footbag\/[\w<>${}./-]+)$/.exec(code.trim());
        const last = p?.[1].split('/').filter(Boolean).pop() ?? '';
        if (p && last && !/[<>${}*]/.test(last) && !corpus.includes(last)) {
          findings.push({ check: 'unknown-parameter-path', file, line, detail: `${p[1]}: no code or Terraform names ${last}` });
        }
      }
      for (const re of [/(?:DESIGN_DECISIONS|design decisions?)\W{0,3}["“]([^"”]{3,80})["”]/gi, /["“]([^"”]{3,80})["”]\s+(?:design\s+)?decision\b/gi]) {
        for (const m of text.matchAll(re)) {
          if (!titles.has(m[1].trim().toLowerCase())) {
            findings.push({ check: 'unknown-decision', file, line, detail: `no design decision is titled "${m[1].trim()}"` });
          }
        }
      }
    }
  }
  for (const u of fileUnits.filter((x) => /^(scripts\/|deploy_to_aws\.sh$)/.test(x.file) && /\.(sh|ts|py)$/.test(x.file))) {
    const lines = read(root, u.file).split('\n');
    const header = new Set(headerOf(lines, u.file));
    const own = lines.filter((_, i) => !header.has(i + 1)).join('\n');
    const helpers = [...own.matchAll(/\b((?:lib|internal)\/[\w.-]+\.(?:sh|ts|py))\b/g)].map((h) => read(root, `scripts/${h[1]}`));
    const body = [own, ...helpers].join('\n');
    for (const n of header) {
      const text = lines[n - 1];
      for (const f of text.matchAll(/(?:^|[\s`(])(--[a-z][a-z0-9-]+)\b/g)) {
        const before = text.slice(0, f.index ?? 0);
        // A flag of another command or another script, quoted in the header, is not this script's.
        if (EXTERNAL_COMMAND.test(before) || /scripts\/[\w./-]+/.test(before.replace(u.file, ''))) continue;
        if (!body.includes(f[1])) findings.push({ check: 'header-flag', file: u.file, line: n, detail: `the header names ${f[1]}, which the code never reads` });
      }
      for (const p of text.matchAll(/\b((?:scripts|terraform|docker)\/[\w./-]*\w)/g)) {
        if (!/[<>*{}]/.test(p[1]) && !pathExists(root, p[1])) findings.push({ check: 'header-path', file: u.file, line: n, detail: `the header names ${p[1]}, which does not exist` });
      }
    }
  }
  return findings;
}

function runGates(root: string): Array<{ gate: string; status: number | null; tail: string }> {
  return GATES.filter((g) => existsSync(path.join(root, g))).map((gate) => {
    const r = spawnSync('bash', [gate], { cwd: root, encoding: 'utf8', timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
    const tail = r.status === 0 ? '' : `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n').slice(-15).join('\n');
    return { gate, status: r.status, tail };
  });
}

/**
 * The private checkout's go-live operating documents, as paths through its link in this
 * repository, read only where the checkout tracks them. A link that is missing or is not
 * a git checkout is refused, so a run never reports the private documents consistent
 * without having read them.
 */
function privateDocs(root: string, privateRoot: string): string[] {
  const dir = path.join(root, privateRoot);
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: dir, encoding: 'utf8' });
  if (!existsSync(dir) || r.status !== 0) refuse(`--private-root ${privateRoot} is not a git checkout`);
  return r.stdout.split('\n').filter((f) => PRIVATE_AUDITED_DOCS.includes(f))
    .map((f) => `${privateRoot.replace(/\/$/, '')}/${f}`);
}

function finishSlice(s: Omit<Slice, 'hash' | 'lines'>): Slice {
  return { ...s, hash: sha(s.units.map((u) => `${u.id}:${u.hash}`).join('\n')), lines: s.units.reduce((n, u) => n + u.lines, 0) };
}

function enumerate(root: string, privateRoot?: string, scope?: Scope) {
  const tracked = git(['ls-files', '--cached', '--others', '--exclude-standard'], root).split('\n')
    .filter((f) => f && !SKIP.test(f) && existsSync(path.join(root, f)));
  const base = enumerateSlices(root, tracked, privateRoot);
  const nameable = tracked.filter((f) => NAMEABLE.test(f) && TEXT_FILE.test(f) && !NEVER_READ.test(f) && !NOT_OPERATIONAL.test(f));
  // The Python data loaders are retired; a Python file is read only while a shell or
  // TypeScript file the operator runs still calls it.
  const callers = nameable.filter((f) => !f.endsWith('.py')).map((f) => read(root, f)).join('\n');
  const candidates = nameable.filter((f) => !f.endsWith('.py') || callers.includes(path.basename(f)));
  if (!scope?.areas?.length) return { ...base, candidates, fileUnits: [] as Unit[], unresolved: [] as string[] };
  // An area's documents are read by area, never also per document; what an exclusion
  // holds waits in a later-tier slice of its own, so it is visible but outside the scope.
  const assigned = assignAreas(root, scope, base.dUnits);
  const areaDocs = new Set([...assigned.keys()].map((id) => base.dUnits.find((u) => u.id === id)!.file));
  const { units: fileUnits, areasOf, unresolved } = buildFileUnits(root, scope, assigned, base.dUnits, candidates);
  const areaSlices = scope.areas.map((a) => finishSlice({
    id: a.id, tier: 'A', writePath: false,
    units: base.dUnits.filter((u) => assigned.get(u.id) === a.id),
    files: fileUnits.filter((f) => areasOf.get(f.file)!.has(a.id)).map((f) => f.id),
  }));
  const deferred = [...areaDocs].sort().flatMap((file) => chunk(`deferred:${file}`, base.dUnits.filter((u) => u.file === file && assigned.get(u.id) === EXCLUDED), 'B'))
    .map((s) => finishSlice({ ...s, writePath: false }));
  const kept = base.slices.filter((s) => !(s.id.startsWith('doc:') && areaDocs.has(s.units[0]?.file)));
  return { ...base, candidates, fileUnits, unresolved, slices: [...areaSlices, ...kept, ...deferred] };
}

function enumerateSlices(root: string, tracked: string[], privateRoot?: string) {
  const privateFiles = new Set(privateRoot ? privateDocs(root, privateRoot) : []);
  const docs = [...tracked.filter((f) => f.endsWith('.md') && !UNAUDITED_DOCS.test(f)), ...privateFiles];
  const allCode = tracked.filter((f) => ALL_CODE.test(f) && !f.endsWith('.md'));
  const srcFiles = allCode.filter((f) => AUDITED_CODE.test(f));
  // git refuses a path that passes through a symbolic link, so the private documents,
  // reached through the checkout's link, are hashed here instead.
  const hashes: Record<string, string> = {
    ...contentHashes(root, srcFiles),
    ...Object.fromEntries([...privateFiles].map((f) => [f, sha(read(root, f))])),
  };
  const vocab = vocabulary(root, srcFiles);
  const dUnits = docUnits(root, docs);
  const cUnits = commentUnits(root, srcFiles, hashes);
  const slices = readingOrder(buildSlices(root, srcFiles, dUnits, cUnits, privateFiles, vocab), privateFiles);
  return { privateFiles, docs, allCode, vocab, slices, dUnits };
}

const loadLedger = (p?: string): Ledger | null => (p && existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);
/**
 * Each slice and each file unit is read once. A later change to one already read does not
 * make it due again: the session that makes the change checks it with the per-change doc
 * sync and its tests, so a bug fix never sends whole files back to this audit or the hunt.
 * The fingerprint is still recorded, as what was read.
 */
const unitRead = (ledger: Ledger | null | undefined, id: string): boolean => ledger?.units?.[id] !== undefined;
const sliceRead = (ledger: Ledger | null | undefined, id: string): boolean => ledger?.slices?.[id] !== undefined;
/** A slice is stale while its own text or any file unit read with it has never been recorded. */
const isStale = (ledger: Ledger | null, s: Slice): boolean =>
  (s.units.length > 0 && !sliceRead(ledger, s.id)) || (s.files ?? []).some((id) => !unitRead(ledger, id));
const fileName = (id: string): string => `${id.replace(/[^\w.-]+/g, '_')}.txt`;

/** A slice's place in the approved scope, or -1 when the scope does not cover it. */
const scopeIndex = (scope: Scope | undefined, s: Slice): number =>
  (scope ? scope.slices.findIndex((p) => s.id.startsWith(p)) : 0);

/**
 * The ledger a run reads from must carry the maintainer's approved scope: a run reads
 * nothing outside it, at most its per-run count, so no session widens a pass by itself.
 * A run with no ledger at all (a fixture, a first look) is not limited.
 */
function approvedScope(ledger: Ledger | null): Scope | undefined {
  if (!ledger) return undefined;
  if (!ledger.scope?.slices?.length) refuse('the ledger records no approved scope; only the maintainer sets it');
  return ledger.scope;
}

/**
 * File units packed into reads of at most FILE_SLICE_MAX_LINES lines (a larger file alone),
 * largest first into the first read with room, so a run needs the fewest readers.
 */
function pack(units: Unit[]): Unit[][] {
  const bins: Array<{ units: Unit[]; size: number }> = [];
  for (const u of [...units].sort((a, b) => b.lines - a.lines || a.id.localeCompare(b.id))) {
    const bin = bins.find((b) => b.size + u.lines <= FILE_SLICE_MAX_LINES);
    if (bin) {
      bin.units.push(u);
      bin.size += u.lines;
    } else {
      bins.push({ units: [u], size: u.lines });
    }
  }
  return bins.map((b) => b.units.sort((x, y) => x.id.localeCompare(y.id)));
}

// What one run may read by default, in lines: about eight readers of a file pack each,
// which keeps a run inside one session's workflow and its agents' contexts.
const RUN_LINES = 20000;
const runSize = (scope: Scope): string =>
  (scope.areas?.length ? `${scope.runLines ?? RUN_LINES} lines a run` : `${scope.perRun ?? 'any number of'} slice(s) a run`);
const runLines = (scope: Scope | undefined, flags: Record<string, string>): number =>
  (flags.limit ? Number(flags.limit) * FILE_SLICE_MAX_LINES : scope?.runLines ?? RUN_LINES);

/**
 * What a run over an area scope reads, within its line budget: the areas in the scope's
 * order, each area's unread files first and then its documents once every file it names
 * has been read, so the documents are judged against code already checked. A run stops
 * where the budget runs out and the next run resumes there; a file larger than the whole
 * budget is still read, alone. When all that is left fits within a tenth over the budget,
 * the run takes it all, so no run is spent on a small tail.
 */
function budgetPlan(
  areas: Slice[], fileDue: (id: string) => boolean, docDue: (s: Slice) => boolean, unitById: Map<string, Unit>, budget: number,
): Array<{ slice: Slice; files: Unit[]; doc: boolean }> {
  const plan: Array<{ slice: Slice; files: Unit[]; doc: boolean }> = [];
  const taken = new Set<string>();
  let used = 0;
  const left = new Set<string>();
  let docLeft = 0;
  for (const s of areas) {
    (s.files ?? []).filter(fileDue).forEach((id) => left.add(id));
    if (docDue(s)) docLeft += s.lines;
  }
  if ([...left].reduce((n, id) => n + unitById.get(id)!.lines, docLeft) <= budget * 1.1) budget = Infinity;
  for (const s of areas) {
    const due = (s.files ?? []).filter((id) => fileDue(id) && !taken.has(id)).map((id) => unitById.get(id)!);
    const entry = { slice: s, files: [] as Unit[], doc: false };
    for (const u of due) {
      if (used && used + u.lines > budget) break;
      entry.files.push(u);
      taken.add(u.id);
      used += u.lines;
    }
    const filesDone = entry.files.length === due.length;
    if (filesDone && docDue(s) && (used === 0 || used + s.lines <= budget)) {
      entry.doc = true;
      used += s.lines;
    }
    if (entry.files.length || entry.doc) plan.push(entry);
    if (!filesDone || (docDue(s) && !entry.doc)) break;
  }
  return plan;
}

/** The slices a run reads: the named ones, or the stale ones of the lowest open tier, in the scope's order, at most its count. */
function select(slices: Slice[], scope: Scope | undefined, flags: Record<string, string>, stale: (s: Slice) => boolean) {
  const inScope = (s: Slice): boolean => scopeIndex(scope, s) >= 0;
  if (flags.slice) {
    const ids = flags.slice.split(',').filter(Boolean);
    const unknown = ids.filter((id) => !slices.some((s) => s.id === id));
    if (unknown.length) refuse(`slices not in the inventory: ${unknown.join(', ')}`);
    const outside = ids.filter((id) => !inScope(slices.find((s) => s.id === id)!));
    if (outside.length) refuse(`slices outside the approved scope: ${outside.join(', ')}`);
    if (scope?.perRun && ids.length > scope.perRun) refuse(`the approved scope allows ${scope.perRun} slice(s) a run`);
    return { selected: slices.filter((s) => ids.includes(s.id)), tier: 'named' };
  }
  const limit = flags.limit ? Number(flags.limit) : scope?.perRun;
  if (scope?.perRun && limit! > scope.perRun) refuse(`the approved scope allows ${scope.perRun} slice(s) a run`);
  const open = slices.filter((s) => inScope(s) && stale(s));
  // The lowest open tier first; within it, the scope's own order, because the
  // maintainer listed what comes first.
  const tier = flags.tier ?? (open.some((s) => s.tier === 'A') ? 'A' : 'B');
  return {
    selected: open.filter((s) => s.tier === tier).sort((a, b) => scopeIndex(scope, a) - scopeIndex(scope, b)).slice(0, limit),
    tier,
  };
}

function inventory(root: string, flags: Record<string, string>): void {
  if (flags.purpose === 'hunt') {
    huntInventory(root, flags);
    return;
  }
  const ledger = loadLedger(flags.ledger);
  const scope = approvedScope(ledger);
  const { privateFiles, docs, allCode, vocab, slices, dUnits, fileUnits, unresolved } =
    enumerate(root, flags['private-root'], scope);
  const unitById = new Map(fileUnits.map((u) => [u.id, u]));
  const stale = (s: Slice): boolean => isStale(ledger, s);
  const inScope = (s: Slice): boolean => scopeIndex(scope, s) >= 0;
  const { selected, tier } = select(slices, scope, flags, stale);
  // Mechanical findings are reported for the files the scope covers, so a run asks only
  // within what the maintainer approved.
  const scopeSlices = slices.filter(inScope);
  const scopeUnits = fileUnits.filter((u) => scopeSlices.some((s) => s.files?.includes(u.id)));
  const scopeFiles = new Set([...scopeSlices.flatMap((s) => s.units.map((u) => u.file)), ...scopeUnits.map((u) => u.file)]);
  const areaDocs = [...new Set(slices.filter((s) => s.files).flatMap((s) => s.units.map((u) => u.file)))];
  const allFindings = [
    ...mechanical(root, docs, allCode, vocab, privateFiles),
    // Whether a name exists is judged against all the code, staging's included, so a
    // name the scope does not read is not reported missing.
    ...goLiveChecks(root, areaDocs, scopeUnits, allCode),
  ];
  const findings = scope ? allFindings.filter((f) => scopeFiles.has(f.file)) : allFindings;
  const textDir = `${flags.out.replace(/\.json$/, '')}.slices`;
  mkdirSync(textDir, { recursive: true });
  const reads: Array<{ id: string; kind: string; tier: Tier; textPath: string; lines: number; units: string[] }> = [];
  const fileDue = (id: string): boolean => !unitRead(ledger, id);
  const docDue = (s: Slice): boolean => s.units.length > 0 && !sliceRead(ledger, s.id);
  const plan = scope?.areas?.length && !flags.slice
    ? budgetPlan(slices.filter((s) => s.files && inScope(s)).sort((a, b) => scopeIndex(scope, a) - scopeIndex(scope, b)),
      fileDue, docDue, unitById, runLines(scope, flags))
    : selected.map((s) => ({ slice: s, files: (s.files ?? []).filter(fileDue).map((id) => unitById.get(id)!), doc: docDue(s) }));
  for (const { slice: s, files, doc } of plan) {
    // Each file the area names, read whole against every line about it, before the
    // area's documents; a file already read is not read again.
    pack(files).forEach((group, k) => {
      const id = `${s.id}/files#${k + 1}`;
      const textPath = path.join(textDir, fileName(id));
      writeFileSync(textPath, `${group.map((u) => fileUnitText(root, u.file, u.cites ?? [])).join('\n\n')}\n`);
      reads.push({ id, kind: 'file', tier: s.tier, textPath, lines: group.reduce((n, u) => n + u.lines, 0), units: group.map((u) => u.id) });
    });
    if (!doc) continue;
    // A design decision the documents cite by title is read beside them, so a rule they
    // restate is compared with its home.
    const text = sliceText(root, s.units);
    const decisions = s.files ? decisionsNamed(root, text, dUnits) : [];
    const textPath = path.join(textDir, fileName(s.id));
    writeFileSync(textPath, decisions.length ? `${text}\n${sliceText(root, decisions)}` : text);
    reads.push({ id: s.id, kind: 'doc', tier: s.tier, textPath, lines: s.lines + decisions.reduce((n, u) => n + u.lines, 0), units: s.units.map((u) => u.id) });
  }
  const coverage = scope?.areas?.length ? {
    areas: scope.areas.map((a) => {
      const s = slices.find((x) => x.id === a.id)!;
      const units = (s.files ?? []).map((id) => unitById.get(id)!);
      return {
        id: a.id, title: a.title, sections: s.units.length, docLines: s.lines, fileUnits: units.length,
        fileLines: units.reduce((n, u) => n + u.lines, 0), staleFileUnits: units.filter((u) => !unitRead(ledger, u.id)).length,
      };
    }),
    excludedLines: slices.filter((s) => s.id.startsWith('deferred:')).reduce((n, s) => n + s.lines, 0),
    unresolvedNames: unresolved,
  } : null;
  const result = {
    head: git(['rev-parse', 'HEAD'], root).trim(),
    purpose: 'doc',
    scope: scope ?? null,
    tier,
    slices: slices.map((s) => ({
      id: s.id, tier: s.tier, writePath: s.writePath, hash: s.hash, lines: s.lines, stale: stale(s),
      units: s.units.map((u) => u.id), ...(s.files ? { files: s.files } : {}),
    })),
    fileUnits: fileUnits.map((u) => ({ id: u.id, hash: u.hash, codeHash: u.codeHash, lines: u.lines, stale: !unitRead(ledger, u.id) })),
    coverage,
    read: reads,
    priorRulings: ledger?.rulings ?? [],
    openFindings: ledger?.findings ?? [],
    mechanical: findings,
    gates: runGates(root),
  };
  writeFileSync(flags.out, `${JSON.stringify(result, null, 2)}\n`);
  const failedGates = result.gates.filter((g) => g.status !== 0).length;
  const count = (t: Tier): string => `${slices.filter((s) => s.tier === t && stale(s)).length}/${slices.filter((s) => s.tier === t).length}`;
  process.stdout.write(
    `slices: ${slices.length}; stale tier A ${count('A')}, tier B ${count('B')}; ` +
    `selected (${tier}): ${plan.length} slices, ${reads.length} reads, ${reads.reduce((n, r) => n + r.lines, 0)} lines; ` +
    `mechanical findings: ${findings.length}; gates failing: ${failedGates}\n`,
  );
}

/**
 * The bug hunt's inventory over the same approved scope, read from the doc sync's
 * ledger, which is the one home for it. An area is hunted only once the doc sync has
 * recorded it, so the hunt reads documents already in sync with the code as the code's
 * expected behaviour. Its units are the area's file units, each hunted once; a later fix
 * to one is checked by the session that makes it, not hunted again. The hunt's own
 * ledger records them and the maintainer's rulings, and never a scope.
 */
function huntInventory(root: string, flags: Record<string, string>): void {
  const docLedger = loadLedger(flags['scope-from']);
  if (!docLedger) refuse(`no doc sync ledger at ${flags['scope-from']}`);
  const scope = approvedScope(docLedger)!;
  if (!scope.areas?.length) refuse('the hunt follows an area scope, and the doc sync ledger records none');
  const hunt: Ledger = loadLedger(flags.ledger) ?? {};
  if (hunt.scope) refuse('the hunt ledger holds no scope; the doc sync ledger is its one home');
  const { slices, fileUnits } = enumerate(root, flags['private-root'], scope);
  const unitById = new Map(fileUnits.map((u) => [u.id, u]));
  const areas = slices.filter((s) => s.files);
  // An area is ready once the doc sync has read it and the maintainer has ruled its
  // findings, so the hunt judges code against documents already brought into line.
  const unruled = (s: Slice): boolean =>
    (docLedger!.findings ?? []).some((f) => f.slice === s.id || (f.slice ?? '').startsWith(`${s.id}/`));
  const ready = (s: Slice): boolean => !isStale(docLedger, s) && !unruled(s);
  const huntStale = (s: Slice): boolean => s.files!.some((id) => !unitRead(hunt, id));
  const waiting = areas.filter((s) => huntStale(s) && !ready(s)).map((s) => s.id);
  if (flags.slice) {
    const early = flags.slice.split(',').filter((id) => waiting.includes(id));
    if (early.length) refuse(`not yet recorded, or with findings unruled, by the doc sync: ${early.join(', ')}`);
  }
  const unitDue = (id: string): boolean => !unitRead(hunt, id);
  let plan: Array<{ slice: Slice; files: Unit[]; doc: boolean }>;
  let tier = 'A';
  if (flags.slice) {
    const { selected } = select(areas, scope, flags, () => true);
    plan = selected.map((s) => ({ slice: s, files: s.files!.filter(unitDue).map((id) => unitById.get(id)!), doc: false }));
    tier = 'named';
  } else {
    // The areas in order, as far as the doc sync has recorded them, within the budget.
    const order = areas.sort((a, b) => scopeIndex(scope, a) - scopeIndex(scope, b));
    const firstWaiting = order.findIndex((s) => waiting.includes(s.id));
    plan = budgetPlan(firstWaiting < 0 ? order : order.slice(0, firstWaiting), unitDue, () => false, unitById, runLines(scope, flags));
  }
  const textDir = `${flags.out.replace(/\.json$/, '')}.units`;
  mkdirSync(textDir, { recursive: true });
  const taken = new Map<string, { id: string; file: string; hash: string; lines: number; textPath: string; cites: Cite[]; slices: string[] }>();
  const reads = plan.map(({ slice: s, files }) => {
    for (const u of files) {
      if (taken.has(u.id)) {
        taken.get(u.id)!.slices.push(s.id);
        continue;
      }
      const textPath = path.join(textDir, fileName(u.id));
      writeFileSync(textPath, `${fileUnitText(root, u.file, u.cites ?? [])}\n`);
      taken.set(u.id, { id: u.id, file: u.file, hash: u.hash, lines: u.lines, textPath, cites: u.cites ?? [], slices: [s.id] });
    }
    return { id: s.id, kind: 'hunt', tier: s.tier, lines: files.reduce((n, u) => n + u.lines, 0), units: files.map((u) => u.id) };
  });
  const selected = plan.map((p) => p.slice);
  const result = {
    head: git(['rev-parse', 'HEAD'], root).trim(),
    purpose: 'hunt',
    scope,
    tier,
    read: reads,
    huntUnits: [...taken.values()],
    waitingOnDocSync: waiting,
    priorRulings: hunt.rulings ?? [],
  };
  writeFileSync(flags.out, `${JSON.stringify(result, null, 2)}\n`);
  const done = areas.filter((s) => !huntStale(s)).length;
  process.stdout.write(
    `hunt: ${areas.length} scope slices, ${done} hunted, ${waiting.length} waiting on doc sync; ` +
    `selected ${selected.length} slices, ${taken.size} units, ${[...taken.values()].reduce((n, u) => n + u.lines, 0)} lines\n`,
  );
}

/**
 * After the asking session applies the edits the maintainer approved, the documents those
 * edits touched read as changed, and with them every file unit whose citing lines moved.
 * Rereading them would check again what was just ruled, so this records the fresh
 * inventory's fingerprints for every area document and file unit read before whose code
 * has not changed since. A unit whose code changed stays due. It refuses while any finding
 * is open, because an edit is accepted only once every finding has been ruled.
 */
function acceptEdits(flags: Record<string, string>): void {
  const ledger = loadLedger(flags.ledger);
  if (!ledger) refuse(`no ledger at ${flags.ledger}`);
  if (flags.units) {
    acceptOwnChanges(ledger, flags);
    return;
  }
  if (ledger.findings?.length) refuse(`${ledger.findings.length} findings are still open; rule them before accepting edits`);
  const inv = JSON.parse(readFileSync(flags.from, 'utf8'));
  if (inv.purpose !== 'doc') refuse(`${flags.from} is not a doc sync inventory`);
  const areaIds = new Set((ledger.scope?.areas ?? []).map((a) => a.id));
  const slices = { ...(ledger.slices ?? {}) };
  const units = { ...(ledger.units ?? {}) };
  const accepted: string[] = [];
  for (const s of inv.slices as Array<{ id: string; hash: string }>) {
    if (areaIds.has(s.id) && slices[s.id] && slices[s.id] !== s.hash) {
      slices[s.id] = s.hash;
      accepted.push(s.id);
    }
  }
  for (const u of inv.fileUnits as Array<{ id: string; hash: string; codeHash: string }>) {
    if (units[u.id] && units[u.id] !== u.hash && ledger.code?.[u.id] === u.codeHash) {
      units[u.id] = u.hash;
      accepted.push(u.id);
    }
  }
  writeFileSync(flags.ledger, `${JSON.stringify({ ...ledger, head: inv.head, slices, units }, null, 2)}\n`);
  process.stdout.write(`accepted ${accepted.length} edited entries${accepted.length ? `: ${accepted.join(', ')}` : ''}\n`);
}

/**
 * The asking session's own fix to a file, code or a line about it, is checked against the
 * file's header and tested as it is made, so rereading the whole file for it spends a run
 * on nothing. This records, at their current fingerprints, exactly the file units the
 * session names, as soon as their fixes are in, without waiting for the rest of the ledger.
 * Anything not named stays due, and a later change by anyone moves the fingerprint again,
 * so a file someone else changed is still read. It refuses a unit never read, since there
 * is no check to carry forward, and a unit an open finding still names on either side,
 * since its fix is not done.
 */
function acceptOwnChanges(ledger: Ledger, flags: Record<string, string>): void {
  const inv = JSON.parse(readFileSync(flags.from, 'utf8'));
  if (inv.purpose !== 'doc') refuse(`${flags.from} is not a doc sync inventory`);
  const fresh = new Map<string, { hash: string; codeHash: string }>(
    (inv.fileUnits as Array<{ id: string; hash: string; codeHash: string }>).map((u) => [u.id, u]),
  );
  const named = flags.units.split(',').map((id) => id.trim()).filter(Boolean);
  const open = (ledger.findings ?? []) as Array<{ id?: string; sideA?: { file?: string }; sideB?: { file?: string } }>;
  const units = { ...(ledger.units ?? {}) };
  const code = { ...(ledger.code ?? {}) };
  for (const id of named) {
    if (!units[id] || !fresh.has(id)) refuse(`${id} has never been read; only a read file carries a check forward`);
    const file = id.replace(/^file:/, '');
    const naming = open.filter((f) => f.sideA?.file === file || f.sideB?.file === file).map((f) => f.id);
    if (naming.length) refuse(`${id} is still named by open findings (${naming.join(', ')}); rule them first`);
  }
  for (const id of named) {
    units[id] = fresh.get(id)!.hash;
    code[id] = fresh.get(id)!.codeHash;
  }
  writeFileSync(flags.ledger, `${JSON.stringify({ ...ledger, units, code }, null, 2)}\n`);
  process.stdout.write(`accepted ${named.length} checked files: ${named.join(', ')}\n`);
}

/**
 * When the way a unit is fingerprinted changes, every recorded unit would read as due and
 * the next runs would reread text already checked. This carries a recorded unit to its
 * current fingerprint only when that is provably the same text: the text it was read as,
 * found in a run folder by the fingerprint the ledger holds for it, fingerprints now exactly
 * as the fresh inventory's unit does. A unit whose saved text is missing, or whose file or
 * lines changed since, stays due.
 */
function rebaseFingerprints(flags: Record<string, string>): void {
  const ledger = loadLedger(flags.ledger);
  if (!ledger) refuse(`no ledger at ${flags.ledger}`);
  const inv = JSON.parse(readFileSync(flags.from, 'utf8'));
  if (inv.purpose !== 'doc') refuse(`${flags.from} is not a doc sync inventory`);
  const saved = new Map<string, string>();
  for (const dir of flags.texts.split(',').map((d) => d.trim()).filter(Boolean)) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) refuse(`no run folder at ${dir}`);
    for (const sub of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
      for (const f of readdirSync(path.join(dir, sub.name)).filter((n) => n.endsWith('.txt'))) {
        for (const part of readFileSync(path.join(dir, sub.name, f), 'utf8').split(/^(?==== file:)/m)) {
          if (!part.startsWith('=== file:')) continue;
          const text = part.replace(/\n+$/, '');
          saved.set(sha(text), text);
        }
      }
    }
  }
  const units = { ...(ledger.units ?? {}) };
  const rebased: string[] = [];
  const due: string[] = [];
  for (const u of inv.fileUnits as Array<{ id: string; hash: string }>) {
    const was = units[u.id];
    if (!was || was === u.hash) continue;
    const text = saved.get(was);
    if (text && unitFingerprint(text) === u.hash) {
      units[u.id] = u.hash;
      rebased.push(u.id);
    } else due.push(u.id);
  }
  writeFileSync(flags.ledger, `${JSON.stringify({ ...ledger, units }, null, 2)}\n`);
  process.stdout.write(`rebased ${rebased.length} file units; ${due.length} changed and stay due${due.length ? `: ${due.join(', ')}` : ''}\n`);
}

function record(flags: Record<string, string>): void {
  const results = JSON.parse(readFileSync(flags.results, 'utf8'));
  // The hashes come from the inventory the run read, never through a model.
  const inv = JSON.parse(readFileSync(flags.from, 'utf8'));
  const prior: Ledger = loadLedger(flags.ledger) ?? {};
  const rulings = [...(prior.rulings ?? []), ...(results.rulings ?? [])];
  if (flags.purpose === 'hunt') {
    // A hunt's defects go to the bug list the maintainer approves, never to its ledger.
    if (results.findings) refuse('a hunt records rulings only; its findings go to the approved bug list');
    if (inv.purpose !== 'hunt') refuse(`${flags.from} is not a hunt inventory`);
    const units = { ...(prior.units ?? {}) };
    for (const u of inv.huntUnits ?? []) units[u.id] = u.hash;
    // The same ledger holds the features and each story's progress, so everything else in it is kept.
    writeFileSync(flags.ledger, `${JSON.stringify({ ...prior, head: inv.head, units, rulings }, null, 2)}\n`);
    process.stdout.write(`hunt ledger: ${(inv.huntUnits ?? []).length} units recorded this run, ${Object.keys(units).length} in all; ${rulings.length} rulings\n`);
    return;
  }
  if (inv.purpose === 'hunt') refuse(`${flags.from} is a hunt inventory`);
  const hashOf = new Map<string, string>((inv.slices ?? []).map((s: { id: string; hash: string }) => [s.id, s.hash]));
  const unitHash = new Map<string, string>((inv.fileUnits ?? []).map((u: { id: string; hash: string }) => [u.id, u.hash]));
  const codeHash = new Map<string, string>((inv.fileUnits ?? []).map((u: { id: string; codeHash: string }) => [u.id, u.codeHash]));
  const reads: Array<{ id: string; kind?: string; units?: string[] }> = inv.read ?? [];
  const slices = { ...(prior.slices ?? {}) };
  const units = { ...(prior.units ?? {}) };
  const code = { ...(prior.code ?? {}) };
  let fileCount = 0;
  for (const r of reads) {
    if (r.kind === 'file') {
      for (const id of r.units ?? []) {
        units[id] = unitHash.get(id)!;
        code[id] = codeHash.get(id)!;
        fileCount++;
      }
    } else {
      slices[r.id] = hashOf.get(r.id)!;
    }
  }
  const ruled = new Set(rulings.map((r) => r.id));
  const findings = [...(prior.findings ?? []), ...(results.findings ?? [])].filter((f) => !f.id || !ruled.has(f.id));
  // The approved scope and the parked findings are the maintainer's, kept across every record.
  const parked = (prior.parked ?? []).filter((f) => !f.id || !ruled.has(f.id));
  const ledger: Ledger = {
    head: inv.head, ...(prior.scope ? { scope: prior.scope } : {}), slices,
    ...(Object.keys(units).length ? { units, code } : {}), findings, ...(parked.length ? { parked } : {}), rulings,
  };
  writeFileSync(flags.ledger, `${JSON.stringify(ledger, null, 2)}\n`);
  const sliceCount = reads.filter((r) => r.kind !== 'file').length;
  process.stdout.write(
    `ledger: ${sliceCount} slices and ${fileCount} file units recorded this run, ${Object.keys(slices).length} slices in all; ` +
    `${findings.length} open findings, ${rulings.length} rulings\n`,
  );
}

/**
 * Sets the approved scope from a file, after proving it: every section it names exists
 * once, and every section of a document it names lands in exactly one area or the
 * exclusion. The ledger's other records are kept. Only the maintainer decides a scope;
 * this writes what they approved.
 */
function setScope(root: string, flags: Record<string, string>): void {
  const scope: Scope = JSON.parse(readFileSync(flags.scope, 'utf8'));
  if (scope.areas?.length && !scope.slices?.length) scope.slices = scope.areas.map((a) => a.id);
  if (!scope.slices?.length) refuse('a scope names at least one slice or area');
  if (scope.perRun !== undefined && !(Number.isInteger(scope.perRun) && scope.perRun > 0)) refuse('perRun must be a positive whole number');
  if (scope.runLines !== undefined && !(Number.isInteger(scope.runLines) && scope.runLines > 0)) refuse('runLines must be a positive whole number');
  const ids = (scope.areas ?? []).map((a) => a.id);
  if (new Set(ids).size !== ids.length) refuse('two areas share an id');
  const { slices, fileUnits } = enumerate(root, flags['private-root'], scope);
  const prior = loadLedger(flags.ledger) ?? {};
  writeFileSync(flags.ledger, `${JSON.stringify({ ...prior, scope }, null, 2)}\n`);
  for (const a of scope.areas ?? []) {
    const s = slices.find((x) => x.id === a.id)!;
    const lines = (s.files ?? []).reduce((n, id) => n + fileUnits.find((u) => u.id === id)!.lines, 0);
    process.stdout.write(`${a.id}: ${s.units.length} sections, ${s.lines} document lines; ${s.files!.length} files, ${lines} lines\n`);
  }
  // Each file is read once, in the first area that names it, so the areas' file counts
  // overlap and the scope's total is the distinct set.
  const fileLines = fileUnits.reduce((n, u) => n + u.lines, 0);
  process.stdout.write(`file units in the scope: ${fileUnits.length}, ${fileLines} lines, each read once\n`);
  if (scope.areas?.length) {
    const docLines = slices.filter((s) => s.files).reduce((n, s) => n + s.lines, 0);
    const budget = scope.runLines ?? RUN_LINES;
    process.stdout.write(`runs at ${budget} lines a run: about ${Math.ceil((fileLines + docLines) / budget)}\n`);
  }
  process.stdout.write(`scope set: ${scope.slices.length} entries, ${runSize(scope)}\n`);
}

function status(root: string, flags: Record<string, string>): void {
  if (flags.purpose === 'hunt') {
    huntStatus(root, flags);
    return;
  }
  const ledger = loadLedger(flags.ledger);
  if (!ledger) refuse(`no ledger at ${flags.ledger}`);
  const { slices, fileUnits } = enumerate(root, flags['private-root'], ledger.scope);
  const isOpen = (s: Slice): boolean => isStale(ledger, s);
  if (ledger.scope?.slices?.length) {
    const scope = ledger.scope;
    const covered = slices.filter((s) => scopeIndex(scope, s) >= 0);
    const stale = covered.filter(isOpen).sort((a, b) => scopeIndex(scope, a) - scopeIndex(scope, b));
    process.stdout.write(`approved scope: ${covered.length - stale.length}/${covered.length} slices recorded, ` +
      `${runSize(scope)}${scope.ruling ? `; ${scope.ruling}` : ''}\n`);
    for (const s of stale.slice(0, 5)) {
      const due = (s.files ?? []).filter((id) => !unitRead(ledger, id)).length;
      process.stdout.write(`  next in scope: ${s.id} (${s.lines} lines${s.files ? `, ${due} files to read` : ''})\n`);
    }
    if (fileUnits.length) {
      process.stdout.write(`file units: ${fileUnits.filter((u) => unitRead(ledger, u.id)).length}/${fileUnits.length} recorded\n`);
    }
  } else {
    process.stdout.write('approved scope: none recorded; no run may read until the maintainer sets one\n');
  }
  process.stdout.write(`parked findings, outside the scope and not asked: ${ledger.parked?.length ?? 0}\n`);
  for (const t of ['A', 'B'] as Tier[]) {
    const all = slices.filter((s) => s.tier === t);
    const stale = all.filter(isOpen);
    process.stdout.write(`tier ${t}: ${all.length - stale.length}/${all.length} slices recorded\n`);
    for (const s of stale.slice(0, 5)) process.stdout.write(`  next: ${s.id} (${s.lines} lines${s.writePath ? ', write path' : ''})\n`);
  }
  const docStale = slices.filter((s) => isOpen(s) && s.units.some((u) => u.id.startsWith('doc:')));
  process.stdout.write(`stale slices carrying a document: ${docStale.length}\n`);
  const open = new Map<string, number>();
  for (const f of (ledger.findings ?? []) as Array<{ check?: string; severity?: string }>) {
    const k = f.severity ?? f.check ?? 'unsorted';
    open.set(k, (open.get(k) ?? 0) + 1);
  }
  for (const [k, n] of [...open].sort()) process.stdout.write(`open findings: ${k}: ${n}\n`);
  process.stdout.write(`rulings recorded: ${ledger.rulings?.length ?? 0}\n`);
}

function huntStatus(root: string, flags: Record<string, string>): void {
  const docLedger = loadLedger(flags['scope-from']);
  if (!docLedger) refuse(`no doc sync ledger at ${flags['scope-from']}`);
  const scope = approvedScope(docLedger)!;
  const hunt: Ledger = loadLedger(flags.ledger) ?? {};
  const { slices, fileUnits } = enumerate(root, flags['private-root'], scope);
  const areas = slices.filter((s) => s.files).sort((a, b) => scopeIndex(scope, a) - scopeIndex(scope, b));
  const huntStale = (s: Slice): boolean => s.files!.some((id) => !unitRead(hunt, id));
  const open = areas.filter(huntStale);
  const waiting = new Set(open.filter((s) => isStale(docLedger, s)).map((s) => s.id));
  process.stdout.write(`hunt: ${areas.length - open.length}/${areas.length} scope slices hunted, ${waiting.size} waiting on doc sync\n`);
  for (const s of open.slice(0, 5)) {
    const due = s.files!.filter((id) => !unitRead(hunt, id)).length;
    process.stdout.write(`  next: ${s.id} (${due} units${waiting.has(s.id) ? ', waiting on doc sync' : ''})\n`);
  }
  process.stdout.write(`rulings recorded: ${hunt.rulings?.length ?? 0}\n`);
}

function main(): void {
  const { mode, flags } = parseArgs(process.argv.slice(2));
  const root = git(['rev-parse', '--show-toplevel'], process.cwd()).trim();
  if (mode === 'inventory') inventory(root, flags);
  else if (mode === 'status') status(root, flags);
  else if (mode === 'set-scope') setScope(root, flags);
  else if (mode === 'accept-edits') acceptEdits(flags);
  else if (mode === 'rebase-fingerprints') rebaseFingerprints(flags);
  else record(flags);
}

main();
