/**
 * Casing conformance for platform-authored interface chrome: heading tags,
 * button labels and links standing alone in templates, and the page titles and
 * link labels services author.
 *
 * The rule itself is `toTitleCase`, which this imports rather than restating, so
 * the rule and the gate that enforces it cannot drift apart. Prose alone is what
 * let two casing systems coexist across the site and pass every gate; this is
 * the check that closes that.
 *
 * Two kinds of text are deliberately out of range, and both are handled here
 * mechanically rather than by author discipline:
 *
 * - Anything carrying an interpolation is skipped, because the platform never
 *   re-cases a value it did not write: a member, club, event or trick name is
 *   shown exactly as its owner entered it.
 * - The notation panels of a trick page are excepted below: what they head is
 *   notation, which has its own case. A link inside a sentence follows the
 *   sentence, and a sentence is not a label.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { toTitleCase } from '../../src/lib/titleCase';

const ROOT = process.cwd();
const VIEWS = path.join(ROOT, 'src', 'views');
const SERVICES = path.join(ROOT, 'src', 'services');
const CONTROLLERS = path.join(ROOT, 'src', 'controllers');

/**
 * Templates whose headings name technical notation, each on its own with the
 * reason, so every other freestyle template, and any new one, is checked like
 * the rest of the site.
 */
const PANEL = 'trick-page reference panel: notation prose';
const EDITORIAL_SURFACES = new Map<string, string>([
  ['partials/trick-modifier-layering.hbs', PANEL],
  ['partials/trick-structural.hbs', PANEL],
]);

/** Service files excepted from the page-title and label scans, each with the reason. */
const EXCEPTED_SERVICES = new Map<string, string>([
  ['countryUtils.ts', 'country names: proper nouns the platform does not author'],
]);

function allFiles(dir: string, ext: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return allFiles(full, ext);
    return e.name.endsWith(ext) ? [full] : [];
  });
}

function viewKey(file: string): string {
  return path.relative(VIEWS, file).split(path.sep).join('/');
}

function isEditorial(file: string): boolean {
  return EDITORIAL_SURFACES.has(viewKey(file));
}

/**
 * Strip nested elements together with their content, so only the text the
 * heading itself carries is checked. A chip or badge sitting inside a heading is
 * its own label and is not part of the heading's sentence.
 */
function directText(inner: string): string {
  let text = inner;
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<([a-z][a-z0-9]*)\b[^>]*>(?:(?!<\1\b)[\s\S])*?<\/\1>/gi, ' ');
  } while (text !== previous);
  return text.replace(/\s+/g, ' ').trim();
}

/** A Handlebars expression or block tag, triple-stache first so it wins. */
const INTERPOLATION = /\{\{\{[\s\S]*?\}\}\}|\{\{[\s\S]*?\}\}/g;

/**
 * A stand-in for an interpolated value: it carries no letters, so the casing
 * rule passes it through untouched, while still counting as a word for the
 * first-and-last-word exception. That is what lets a heading like
 * "Current administrators ({{n}})" be checked at all — the count is the last
 * word, so the word before it is an ordinary one that must be capitalised.
 */
const PLACEHOLDER = '';

function maskInterpolations(text: string): { masked: string; parts: string[] } {
  const parts: string[] = [];
  const masked = text.replace(INTERPOLATION, (match) => {
    parts.push(match);
    return PLACEHOLDER;
  });
  return { masked, parts };
}

function restoreInterpolations(text: string, parts: string[]): string {
  let i = 0;
  return text.replace(new RegExp(PLACEHOLDER, 'g'), () => parts[i++] ?? PLACEHOLDER);
}

interface Offender {
  file: string;
  line: number;
  found: string;
  expected: string;
}

/** Line number of a character offset, 1-indexed. */
function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

function checkLiteral(
  offenders: Offender[],
  file: string,
  source: string,
  index: number,
  text: string,
): number {
  // A fragment left behind by a stripped child element is not a heading.
  if (text.length === 0 || text.includes('<')) return 0;
  // A sentence is not a label. Some page titles are a line of prose introducing
  // the page rather than naming it, and a trailing full stop is what separates
  // the two: no label ends in one.
  if (/\.\s*$/.test(text) && /\s/.test(text)) return 0;
  // An interpolated value keeps its own casing, so it is masked out rather than
  // the whole heading being skipped: the words the platform did author are
  // still the platform's to case.
  const { masked, parts } = maskInterpolations(text);
  if (!/[a-zA-Z]/.test(masked)) return 0;
  const expected = restoreInterpolations(toTitleCase(masked), parts);
  if (expected !== text) {
    offenders.push({
      file: path.relative(ROOT, file),
      line: lineOf(source, index),
      found: text,
      expected,
    });
  }
  return 1;
}

function report(offenders: Offender[]): string {
  return offenders
    .map((o) => `${o.file}:${o.line}  "${o.found}"  ->  "${o.expected}"`)
    .join('\n');
}

const HEADING = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi;
const BUTTON = /<(a|button)\b([^>]*\bclass="[^"]*\bbtn\b[^"]*"[^>]*)>([\s\S]*?)<\/\1>/gi;
// Quoted titles, plus a backtick template literal carrying no substitution: a
// static one is an ordinary string wearing different punctuation, and leaving
// it unscanned is a hole an author cannot be expected to know about.
const SERVICE_TITLE = /\btitle:\s*(?:(['"])([^'"\\\n]*)\1|`([^`$\\\n]*)`)/g;

const LINK = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
// What ends a line of running text: a block's tag, or a template branch, whose
// two sides are different pages.
const BOUNDARY = /<\/?(?:p|li|ul|ol|div|td|th|tr|dd|dt|dl|h[1-6]|nav|section|article|main|header|footer|label|figcaption|blockquote|summary|details|form|button|br)\b[^>]*>|\{\{[#/](?:if|unless|each|with)\b[^}]*\}\}|\{\{else[^}]*\}\}/gi;

/** The words around a link in its own line of text, other links left out. */
function wordsBeside(source: string, start: number, end: number): string {
  const before = source.slice(Math.max(0, start - 2000), start).split(BOUNDARY).pop() ?? '';
  const after = source.slice(end, end + 2000).split(BOUNDARY)[0] ?? '';
  return `${before} ${after}`
    .replace(/<a\b[\s\S]*?<\/a>/gi, ' ')
    .replace(/\{\{!--[\s\S]*?--\}\}/g, ' ')
    .replace(/<[^>]*>|&[a-z#0-9]+;/gi, ' ');
}

/** The object literal a position sits in, from its brace to the matching one. */
function enclosingObject(source: string, index: number): string {
  let open = index;
  for (let depth = 0; open > 0; open--) {
    if (source[open] === '}') depth++;
    else if (source[open] === '{' && depth-- === 0) break;
  }
  let close = open + 1;
  for (let depth = 1; close < source.length && depth > 0; close++) {
    if (source[close] === '{') depth++;
    else if (source[close] === '}') depth--;
  }
  return source.slice(open, close);
}

// A label with a destination beside it is a link; one without is a dropdown
// option or tooltip prose, which this scan cannot tell apart.
const SERVICE_LABEL = /\blabel:\s*(['"])([^'"\\\n]*)\1/g;

const headingOffenders: Offender[] = [];
const linkOffenders: Offender[] = [];
const labelOffenders: Offender[] = [];
let linksScanned = 0;
let labelsScanned = 0;
// What the rule would flag on each editorial template, were it not excepted.
const editorialOffenders: Offender[] = [];
const buttonOffenders: Offender[] = [];
const titleOffenders: Offender[] = [];
let headingsScanned = 0;
let buttonsScanned = 0;
let titlesScanned = 0;

for (const file of allFiles(VIEWS, '.hbs')) {
  const source = fs.readFileSync(file, 'utf8');
  const editorial = isEditorial(file);

  for (const m of source.matchAll(HEADING)) {
    // On an editorial surface only the page title is chrome, and every one of
    // those is interpolated from the service layer, so its headings are only
    // collected, to show the exception is still needed.
    if (editorial) {
      checkLiteral(editorialOffenders, file, source, m.index, directText(m[2]));
      continue;
    }
    headingsScanned += checkLiteral(
      headingOffenders,
      file,
      source,
      m.index,
      directText(m[2]),
    );
  }

  for (const m of source.matchAll(LINK)) {
    if (/\bbtn\b/.test(m[1]) || /[a-z]/i.test(wordsBeside(source, m.index, m.index + m[0].length))) continue;
    const text = directText(m[2]);
    // An address is written as it is typed.
    if (/^\S*[.@/]\S*$/.test(text)) continue;
    linksScanned += checkLiteral(linkOffenders, file, source, m.index, text);
  }
  // The external-link helper writes its own anchor, so its label is read where it is written.
  for (const m of source.matchAll(/\{\{\{externalLink\b[^}]*\blabel="([^"]+)"/g)) {
    if (/[a-z]/i.test(wordsBeside(source, m.index, m.index + m[0].length))) continue;
    linksScanned += checkLiteral(linkOffenders, file, source, m.index, m[1]);
  }

  // A button is chrome wherever it sits, including on an editorial page.
  for (const m of source.matchAll(BUTTON)) {
    buttonsScanned += checkLiteral(buttonOffenders, file, source, m.index, directText(m[3]));
  }
}

// Controllers author page titles too. Leaving them unscanned is how one auth
// response came to return two casings of the same title in one object.
for (const file of [...allFiles(SERVICES, '.ts'), ...allFiles(CONTROLLERS, '.ts')]) {
  if ([...EXCEPTED_SERVICES.keys()].some((name) => file.endsWith(name))) continue;
  const source = fs.readFileSync(file, 'utf8');
  for (const m of source.matchAll(SERVICE_TITLE)) {
    titlesScanned += checkLiteral(titleOffenders, file, source, m.index, (m[2] ?? m[3]).trim());
  }
  for (const m of source.matchAll(SERVICE_LABEL)) {
    if (!/\bhref\s*[:,}]/.test(enclosingObject(source, m.index))) continue;
    labelsScanned += checkLiteral(labelOffenders, file, source, m.index, m[2].trim());
  }
}

describe('interface chrome casing conformance', () => {
  it('every template heading outside the editorial surfaces is Title Case', () => {
    expect(headingOffenders, report(headingOffenders)).toEqual([]);
  });

  it('every button and call-to-action label is Title Case', () => {
    expect(buttonOffenders, report(buttonOffenders)).toEqual([]);
  });

  it('every template link standing alone is Title Case', () => {
    // A link in a list or on a card reads as a control, and looks unfinished beside a capitalised button.
    expect(linkOffenders, report(linkOffenders)).toEqual([]);
  });

  it('every service-authored link label is Title Case', () => {
    expect(labelOffenders, report(labelOffenders)).toEqual([]);
  });

  it('every service-authored page title is Title Case', () => {
    expect(titleOffenders, report(titleOffenders)).toEqual([]);
  });

  it('the scanners still find the population they police', () => {
    // A regex that silently stops matching would make every check above pass
    // while asserting nothing. These floors sit well under the real counts, so
    // they survive ordinary editing and fail on a scanner that broke.
    expect(headingsScanned, 'heading scanner found almost nothing').toBeGreaterThan(100);
    expect(buttonsScanned, 'button scanner found almost nothing').toBeGreaterThan(100);
    expect(titlesScanned, 'service page-title scanner found almost nothing').toBeGreaterThan(50);
    expect(linksScanned, 'template link scanner found almost nothing').toBeGreaterThan(80);
    expect(labelsScanned, 'service label scanner found almost nothing').toBeGreaterThan(80);
  });

  it('every named exception still exists, so the list cannot rot', () => {
    const viewKeys = new Set(allFiles(VIEWS, '.hbs').map(viewKey));
    for (const [key, reason] of EDITORIAL_SURFACES) {
      expect(viewKeys.has(key), `editorial exception matches no template: ${key} (${reason})`).toBe(true);
    }
    const serviceFiles = allFiles(SERVICES, '.ts');
    for (const [name, reason] of EXCEPTED_SERVICES) {
      expect(
        serviceFiles.some((file) => file.endsWith(name)),
        `service exception matches no file: ${name} (${reason})`,
      ).toBe(true);
    }
  });

  it('every editorial exception still carries a heading the rule would flag', () => {
    // An exception a template no longer needs leaves it unchecked for nothing:
    // a chrome heading added to it later would pass unseen.
    const flagged = new Set(editorialOffenders.map((o) => path.relative(VIEWS, path.join(ROOT, o.file))
      .split(path.sep).join('/')));
    const unneeded = [...EDITORIAL_SURFACES.keys()].filter((key) => !flagged.has(key));
    expect(unneeded, 'editorial exceptions no heading needs; drop them').toEqual([]);
  });
});
