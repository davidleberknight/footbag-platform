// rendered-style.ts
//
// The command-line face of the rendered-style helper: measure pages as the
// browser draws them and judge them by the layout rules, without writing a
// one-off script each time. Run as `npm run style -- <command>`.
//
//   check [playwright args]        Run the whole-site check (every view, both
//                                  widths, against the known-findings baseline).
//   url <path...> [options]        Measure pages on a running server and print
//                                  every finding.
//   site [options]                 Audit every page a visitor, and each persona
//                                  named with --as a,b, can reach by links:
//                                  findings by rule, then every combination of
//                                  typeface, size, weight and slant in use.
//                                  Three pages of each kind, or all with --all.
//   capture <path> --out <file>    Save one page's capture as JSON.
//   judge <capture.json...>        Run the rules over saved captures.
//   diff <before.json> <after.json> [--fail-on-change]
//                                  Show what changed between two captures of a
//                                  page: the proof that a stylesheet refactor
//                                  moved only what it meant to.
//   coverage <path...> [options]   List stylesheet rules no measured page used.
//                                  Evidence for a dead-CSS review, never proof:
//                                  a rule may serve a state no page shows.
//
// Options for url, capture and coverage:
//   --base <origin>   Server to measure (default http://127.0.0.1:3000).
//   --as <persona>    Sign in first through the development persona switch.
//   --width <n,n>     Viewport widths (default 390,1280).
//
// It measures and reports; it never changes a page or the database. Captures
// compare only when taken on the same machine, because fonts differ between
// systems.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext } from '@playwright/test';
import { evaluate, formatFinding, layoutShiftNote, tableNamesFromSchema, typeInventory, type Capture, type Finding } from '../tests/e2e/helpers/renderedStyle';
import { diffCaptures, isEmptyDiff, summariseDiff } from '../tests/e2e/helpers/renderedStyleDiff';
import { capture, MEASURE_SCRIPT, measureUrl, VIEW_HEADER } from '../tests/e2e/helpers/renderedStyleCapture';
import { walkViews } from '../tests/e2e/helpers/pageWalk';
import { VIEWERS } from '../tests/fixtures/pageLists';

const REPO_ROOT = path.resolve(__dirname, '..');
const STYLESHEET_PATH = '/css/style.css';

interface Options { base: string; as: string | null; widths: number[]; out: string | null; failOnChange: boolean; all: boolean; rest: string[] }

function parseArgs(argv: string[]): Options {
  const o: Options = { base: 'http://127.0.0.1:3000', as: null, widths: [390, 1280], out: null, failOnChange: false, all: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') o.base = argv[++i];
    else if (a === '--as') o.as = argv[++i];
    else if (a === '--width') o.widths = argv[++i].split(',').map(Number);
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--fail-on-change') o.failOnChange = true;
    else if (a === '--all') o.all = true;
    else o.rest.push(a);
  }
  if (o.widths.some((w) => !Number.isInteger(w) || w < 200)) throw new Error('--width takes whole pixel widths such as 390,1280');
  return o;
}

function ruleContext() {
  return { tableNames: tableNamesFromSchema(fs.readFileSync(path.join(REPO_ROOT, 'database', 'schema.sql'), 'utf8')) };
}

async function withContext<T>(o: Options, fn: (context: BrowserContext) => Promise<T>): Promise<T> {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ baseURL: o.base });
    await context.addInitScript({ path: MEASURE_SCRIPT });
    if (o.as) {
      const res = await context.request.get(`/dev/switch?as=${encodeURIComponent(o.as)}`);
      if (!res.ok()) throw new Error(`persona switch to ${o.as} failed: HTTP ${res.status()} (is ${o.base} a development server?)`);
    }
    return await fn(context);
  } finally {
    await browser.close();
  }
}

function readCapture(file: string): Capture {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Capture;
}

async function cmdUrl(o: Options): Promise<number> {
  if (o.rest.length === 0) throw new Error('url needs at least one path, such as /clubs');
  const ctx = ruleContext();
  let total = 0;
  await withContext(o, async (context) => {
    const page = await context.newPage();
    for (const url of o.rest) {
      for (const width of o.widths) {
        const cap = await measureUrl(page, url, { width, height: width < 600 ? 844 : 800 });
        const findings = evaluate(cap, ctx);
        total += findings.length;
        console.log(`${url} @${width} (${cap.template ?? 'view unknown'}): ${findings.length} finding(s)`);
        for (const f of findings) console.log(`  ${formatFinding(f)}`);
        const shift = layoutShiftNote(cap);
        if (shift) console.log(`  note: ${shift}`);
      }
    }
  });
  return total > 0 ? 1 : 0;
}

/** Enough to finish the site in minutes, few enough that a development server answers each page promptly. */
const SITE_TABS = 4;
/** Findings printed for one rule before the rest are counted. */
const SITE_SHOWN = 15;

async function cmdSite(o: Options): Promise<number> {
  if (o.rest.length > 0) throw new Error('site takes no paths; use url to measure named pages');
  const ctx = ruleContext();
  const findings: Finding[] = [];
  const looks = new Map<string, number>();
  const failed: string[] = [];
  const notes: string[] = [];
  const done = new Set<string>();
  for (const persona of [null, ...(o.as ? o.as.split(',').map((s) => s.trim()).filter(Boolean) : [])]) {
    const who = persona ?? 'visitor';
    const seeds = VIEWERS.find((v) => v.persona === persona)?.seeds ?? ['/'];
    await withContext({ ...o, as: persona }, async (context) => {
      const cookies = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
      const walked = await walkViews(context.request, seeds, cookies || null, o.all ? 20000 : 1500, o.all ? Infinity : undefined);
      if (walked.capped) notes.push(`${who}: the walk stopped at its page budget after ${walked.fetched} pages`);
      // A page the visitor already showed is not measured again for each persona.
      const queue = walked.pages.filter((p) => !done.has(p));
      for (const p of queue) done.add(p);
      console.log(`${who}: ${queue.length} page(s)`);
      await Promise.all(Array.from({ length: SITE_TABS }, async () => {
        const page = await context.newPage();
        for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
          for (const width of o.widths) {
            try {
              await page.setViewportSize({ width, height: width < 600 ? 844 : 800 });
              const res = await page.goto(url, { waitUntil: 'load' });
              if (!res?.ok()) throw new Error(`HTTP ${res?.status() ?? 'none'}`);
              const cap = await capture(page, res.headers()[VIEW_HEADER] ?? null);
              findings.push(...evaluate(cap, ctx));
              for (const [look, n] of typeInventory(cap)) looks.set(look, (looks.get(look) ?? 0) + n);
            } catch (err) {
              failed.push(`${url} @${width}: ${(err as Error).message.split('\n')[0]}`);
            }
          }
        }
      }));
    });
  }

  const byRule = new Map<string, Finding[]>();
  for (const f of findings) byRule.set(f.rule, [...(byRule.get(f.rule) ?? []), f]);
  console.log(`\n${findings.length} finding(s) on ${done.size} page(s)`);
  for (const [rule, list] of [...byRule].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`\n${rule}: ${list.length} on ${new Set(list.map((f) => f.url)).size} page(s)`);
    // One line per distinct fault: a repeated row would otherwise fill the report.
    const distinct = new Map<string, { f: Finding; n: number }>();
    for (const f of list) {
      const key = `${f.template ?? f.url} ${f.selector} ${f.measured}`;
      const seen = distinct.get(key);
      if (seen) seen.n++; else distinct.set(key, { f, n: 1 });
    }
    const shown = [...distinct.values()].sort((a, b) => b.n - a.n);
    for (const { f, n } of shown.slice(0, SITE_SHOWN)) console.log(`  ${n}x ${f.url} ${f.selector}: ${f.measured}`);
    if (shown.length > SITE_SHOWN) console.log(`  and ${shown.length - SITE_SHOWN} more`);
  }
  console.log(`\n${looks.size} combination(s) of typeface, size, weight and slant:`);
  for (const [look, n] of [...looks].sort((a, b) => b[1] - a[1])) console.log(`  ${n}  ${look}`);
  for (const n of notes) console.log(`note: ${n}`);
  for (const f of failed) console.error(`not measured: ${f}`);
  // A page that would not load was not audited, so the run cannot pass.
  if (done.size === 0) throw new Error(`no page answered at ${o.base}; is the server running?`);
  return findings.length > 0 || failed.length > 0 ? 1 : 0;
}

async function cmdCapture(o: Options): Promise<number> {
  if (o.rest.length !== 1 || !o.out) throw new Error('capture needs one path and --out <file>');
  await withContext(o, async (context) => {
    const page = await context.newPage();
    const cap = await measureUrl(page, o.rest[0], { width: o.widths[0], height: o.widths[0] < 600 ? 844 : 800 });
    fs.writeFileSync(o.out as string, JSON.stringify(cap));
    console.log(`wrote ${o.out}: ${cap.elements.length} elements at ${o.widths[0]}px${cap.truncated ? ' (truncated at the element cap)' : ''}`);
  });
  return 0;
}

function cmdJudge(o: Options): number {
  if (o.rest.length === 0) throw new Error('judge needs at least one capture file');
  const ctx = ruleContext();
  let total = 0;
  for (const file of o.rest) {
    const findings = evaluate(readCapture(file), ctx);
    total += findings.length;
    console.log(`${file}: ${findings.length} finding(s)`);
    for (const f of findings) console.log(`  ${formatFinding(f)}`);
  }
  return total > 0 ? 1 : 0;
}

function cmdDiff(o: Options): number {
  if (o.rest.length !== 2) throw new Error('diff needs two capture files: before and after');
  const d = diffCaptures(readCapture(o.rest[0]), readCapture(o.rest[1]));
  if (isEmptyDiff(d)) { console.log('no change'); return 0; }
  for (const line of summariseDiff(d)) console.log(line);
  return o.failOnChange ? 1 : 0;
}

/** Splits the stylesheet into top-level rules with their offsets, descending into @media blocks. */
function stylesheetRules(css: string): Array<{ start: number; end: number; selector: string }> {
  const rules: Array<{ start: number; end: number; selector: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    const selector = m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!selector || selector.startsWith('@') || selector.startsWith('from') || selector.startsWith('to') || /^\d+%$/.test(selector)) continue;
    const bodyStart = m.index + m[0].indexOf('{');
    rules.push({ start: bodyStart, end: m.index + m[0].length, selector: selector.replace(/^@media[^{]*\{\s*/, '') });
  }
  return rules;
}

async function cmdCoverage(o: Options): Promise<number> {
  if (o.rest.length === 0) throw new Error('coverage needs at least one path');
  const used: Array<{ start: number; end: number }> = [];
  let text = '';
  await withContext(o, async (context) => {
    const page = await context.newPage();
    for (const url of o.rest) {
      for (const width of o.widths) {
        await page.setViewportSize({ width, height: 800 });
        await page.coverage.startCSSCoverage({ resetOnNavigation: false });
        await page.goto(url, { waitUntil: 'load' });
        for (const entry of await page.coverage.stopCSSCoverage()) {
          if (!entry.url.includes(STYLESHEET_PATH)) continue;
          text = entry.text ?? text;
          used.push(...entry.ranges);
        }
      }
    }
  });
  if (!text) throw new Error(`no coverage recorded for ${STYLESHEET_PATH}; did the pages load the site stylesheet?`);
  const unused = stylesheetRules(text).filter((r) => !used.some((u) => u.start < r.end && u.end > r.start));
  console.log(`${unused.length} stylesheet rule(s) matched nothing on ${o.rest.length} page(s) at ${o.widths.join(' and ')}px:`);
  for (const r of unused) {
    const state = /:(hover|focus|active|visited|checked|disabled|target|open)|\[open\]|\.is-|\.has-/.test(r.selector) ? '  (state selector: may serve an interaction no load shows)' : '';
    console.log(`  ${r.selector.replace(/\s+/g, ' ')}${state}`);
  }
  return 0;
}

function cmdCheck(o: Options): number {
  const res = spawnSync('npm', ['run', 'test:rendered-style', '--', ...o.rest], { cwd: REPO_ROOT, stdio: 'inherit' });
  return res.status ?? 1;
}

async function main(): Promise<number> {
  const [command, ...argv] = process.argv.slice(2);
  const o = parseArgs(argv);
  switch (command) {
    case 'check': return cmdCheck(o);
    case 'url': return cmdUrl(o);
    case 'site': return cmdSite(o);
    case 'capture': return cmdCapture(o);
    case 'judge': return cmdJudge(o);
    case 'diff': return cmdDiff(o);
    case 'coverage': return cmdCoverage(o);
    default:
      console.error('usage: npm run style -- check|url|site|capture|judge|diff|coverage ... (see the header of scripts/rendered-style.ts)');
      return 2;
  }
}

main().then((code) => process.exit(code), (err: Error) => { console.error(err.message); process.exit(2); });
