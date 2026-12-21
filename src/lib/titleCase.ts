/**
 * Title Case for platform-authored interface chrome: button and call-to-action
 * labels, page titles, hero titles, and section headings.
 *
 * This module is the single definition of that rule. The view-layer rule
 * describes it in prose and points here; `tests/unit/heading-case-conformance.test.ts`
 * imports this function to check the templates and services against it. Rule,
 * gate, and any bulk fix therefore all read one word list, so the three cannot
 * drift apart the way a prose-only rule did.
 *
 * Two things this deliberately does not do, because both would re-case text the
 * platform does not own:
 *
 * - A word carrying an uppercase letter anywhere but the first position is left
 *   exactly as written. That covers acronyms (ADD, IFPA), the notation the
 *   freestyle surface uses, and any name whose owner capitalises it their own
 *   way. Forcing such a word through the rule would corrupt real data.
 * - Nothing here runs at render time. By the time a heading reaches a template
 *   it is one string, and this function cannot tell an authored literal from an
 *   interpolated member or club name inside it. Casing is applied where the
 *   literal is written, and interpolated values are shown verbatim.
 */

/**
 * The words that stay lowercase inside a title, unless they land first or last,
 * or open a new part of it after a colon, a question mark or the like.
 * Kept as an ordered array as well as a set so the view-layer rule and any
 * message can render the list in a stable order rather than a hash order.
 */
export const TITLE_CASE_MINOR_WORDS: readonly string[] = [
  'a',
  'an',
  'as',
  'the',
  'and',
  'or',
  'nor',
  'but',
  'to',
  'of',
  'in',
  'on',
  'at',
  'by',
  'for',
];

const MINOR_WORD_SET = new Set(TITLE_CASE_MINOR_WORDS);

/**
 * True when the token is an HTML character reference rather than a word.
 * Named references are case-sensitive, so casing `&amp;` yields `&Amp;`, which
 * no longer decodes and renders as literal text on the page.
 */
function isHtmlEntity(word: string): boolean {
  return /^&(?:#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);$/.test(word);
}

/** True when the word carries an uppercase letter past its first character. */
function hasInteriorCapital(word: string): boolean {
  return /\p{Lu}/u.test(word.slice(1));
}

/**
 * Uppercase the first letter, leaving every other character untouched.
 *
 * Letter-aware rather than ASCII-aware: searching for `[a-zA-Z]` would skip
 * past an accented initial and capitalise mid-word, turning "Uber" spelled with
 * an umlaut into a word with a capital in second position. A letter whose
 * uppercase form is a different length (the German sharp s uppercases to two
 * characters) is left exactly as written rather than silently respelled.
 */
function capitaliseFirstLetter(segment: string): string {
  const index = segment.search(/\p{L}/u);
  if (index === -1) return segment;
  const letter = String.fromCodePoint(segment.codePointAt(index)!);
  const upper = letter.toUpperCase();
  if (upper.length !== letter.length) return segment;
  return segment.slice(0, index) + upper + segment.slice(index + letter.length);
}

/**
 * Prefixes that are not words on their own. When one opens a hyphenated
 * compound, the part after the hyphen stays lowercase ("Co-leader",
 * "Non-member", "Re-send"), because the prefix and what follows read as one
 * word rather than two.
 */
export const TITLE_CASE_HYPHEN_PREFIXES: readonly string[] = [
  'co',
  're',
  'pre',
  'non',
  'sub',
  'multi',
  'anti',
  'semi',
  'un',
  'de',
  'ex',
  'e',
  'mis',
  'bi',
  'tri',
  'inter',
  'intra',
];

const HYPHEN_PREFIX_SET = new Set(TITLE_CASE_HYPHEN_PREFIXES);

/** The letters of a word, lowercased, for comparing against a word list. */
function bareLetters(word: string): string {
  // Letters only, so a trailing question mark or a wrapping paren does not stop
  // a word being recognised. Letter-aware, so a word whose letters are not ASCII
  // is not mistaken for a shorter listed word once its non-ASCII characters are
  // stripped.
  return word.replace(/[^\p{L}]/gu, '').toLowerCase();
}

/**
 * Case one hyphen-free segment. A segment starting with a digit, or carrying an
 * uppercase letter past its first character, is left exactly as written.
 */
function caseSegment(segment: string, isEdge: boolean): string {
  if (segment.length === 0) return segment;
  if (/^[^\p{L}]*\d/u.test(segment)) return segment;
  if (hasInteriorCapital(segment)) return segment;
  if (!isEdge && MINOR_WORD_SET.has(bareLetters(segment))) return segment.toLowerCase();
  return capitaliseFirstLetter(segment);
}

/** Lowercase the first letter of a segment that has no interior capital. */
function lowercaseFirstLetter(segment: string): string {
  if (hasInteriorCapital(segment)) return segment;
  const index = segment.search(/\p{L}/u);
  if (index === -1) return segment;
  const letter = String.fromCodePoint(segment.codePointAt(index)!);
  const lower = letter.toLowerCase();
  if (lower.length !== letter.length) return segment;
  return segment.slice(0, index) + lower + segment.slice(index + letter.length);
}

/**
 * Apply the rule to one whitespace-delimited word. `isEdge` marks the first and
 * last words of the title, and the first after a colon or a sentence end, where
 * a minor word is capitalised like any other.
 *
 * A hyphen separates words: each part of a hyphenated compound is cased as a
 * word of its own ("Run-Quality Ladder", "How-To", "Consecutive-Kicks Record"),
 * with a minor word inside the compound kept lowercase ("Around-the-World").
 * The exception is a compound opened by a prefix that is not a word on its own
 * (the prefix list above): the prefix is capitalised and the rest stays
 * lowercase ("Co-leader").
 *
 * A word starting with a digit is left exactly as written, which keeps ordinals
 * intact: without it "45th" becomes "45Th" and "1st Place" becomes "1St Place".
 * It also covers the game names "2-Square" and "4-Square".
 */
function caseWord(word: string, isEdge: boolean): string {
  if (word.length === 0) return word;
  if (isHtmlEntity(word)) return word;
  if (/^[^\p{L}]*\d/u.test(word)) return word;

  const segments = word.split('-');
  if (segments.length === 1) return caseSegment(word, isEdge);

  const head = caseSegment(segments[0], true);
  if (HYPHEN_PREFIX_SET.has(bareLetters(segments[0])) && !/[^\p{L}]$/u.test(segments[0])) {
    return [head, ...segments.slice(1).map(lowercaseFirstLetter)].join('-');
  }
  const lastIndex = segments.length - 1;
  return [
    head,
    ...segments.slice(1).map((segment, i) => caseSegment(segment, i + 1 === lastIndex)),
  ].join('-');
}

/**
 * Return the Title Case form of an interface label or heading.
 *
 * Idempotent: applying it to its own output changes nothing, which is what lets
 * the conformance gate assert `toTitleCase(text) === text` rather than needing a
 * separate predicate.
 */
export function toTitleCase(text: string): string {
  // Split on whitespace runs while keeping them, so the original spacing,
  // including a non-breaking space, survives the round trip untouched.
  const parts = text.split(/(\s+)/);
  const wordIndices = parts
    .map((part, i) => (part.trim().length > 0 ? i : -1))
    .filter((i) => i !== -1);
  if (wordIndices.length === 0) return text;

  const first = wordIndices[0];
  const last = wordIndices[wordIndices.length - 1];

  return parts
    .map((part, i) => {
      if (part.trim().length === 0) return part;
      const opensPart = i > first && /[:?!.]$/.test(parts[i - 2]);
      return caseWord(part, i === first || i === last || opensPart);
    })
    .join('');
}
