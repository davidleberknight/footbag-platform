import latinAscii from '../public/js/latin-ascii.json';

// The one comparison behind every search by name. A person types what their keyboard has,
// so "zurich" and "Zürich" each find both spellings; a name in another script is matched as
// typed, because nothing standard says what it would become.
//
// The letters come from the same Unicode CLDR Latin-ASCII table that makes slugs and
// hashtags. This is not the slug rule itself: a slug has no room for other scripts,
// punctuation or spaces, and a name does.
const LATIN_ASCII: Readonly<Record<string, string>> = latinAscii.map;

// German and Nordic names are also written with two letters where the table gives one
// ("Mueller" for "Müller"), which is how passports and results lists often spell them.
const TWO_LETTER: Readonly<Record<string, string>> = { ä: 'ae', ö: 'oe', ü: 'ue', ø: 'oe', å: 'aa' };

// An accent is dropped only from a Latin letter. In other scripts the mark makes a
// different letter: Cyrillic й is not и, Japanese が is not か.
const ACCENTED_LATIN = /(\p{Script=Latin})\p{Mn}+/gu;
const PLAIN_ASCII = /^[\x20-\x7e]*$/;

// A converted query shorter than this would match most names there are.
const MIN_CONVERTED_LENGTH = 2;

/** The name holds the query as it was typed, capitals aside. */
export const NAME_MATCH_AS_TYPED = 2;
/** The name holds the query only once accents and special letters are converted. */
export const NAME_MATCH_CONVERTED = 1;
export const NAME_NO_MATCH = 0;

interface Forms {
  typed: string;
  /** Each letter as the table converts it: "müller" reads "muller". */
  plain: string;
  /** With the two-letter spellings first: "müller" reads "mueller". */
  twoLetter: string;
}

function toPlain(lowered: string): string {
  const unaccented = lowered.normalize('NFD').replace(ACCENTED_LATIN, '$1').normalize('NFC');
  let out = '';
  for (const ch of unaccented) out += LATIN_ASCII[ch] ?? ch;
  return out.toLowerCase().replace(/'/g, '');
}

/**
 * The key that puts text in A to Z order whatever its capitals or accents, so "Édition"
 * and "éclair" both sort among the E's instead of after Z.
 */
export function letterSortKey(text: string): string {
  return formsOf(text).plain;
}

function formsOf(text: string): Forms {
  if (PLAIN_ASCII.test(text)) {
    const typed = text.toLowerCase();
    const plain = typed.replace(/'/g, '');
    return { typed, plain, twoLetter: plain };
  }
  // Composed first, so an accent pasted as a separate character is the same letter.
  const typed = text.normalize('NFC').toLowerCase();
  return {
    typed,
    plain: toPlain(typed),
    twoLetter: toPlain(typed.replace(/[äöüøå]/g, (ch) => TWO_LETTER[ch])),
  };
}

/**
 * What a person typed into a search, ready to be measured and compared: an accent pasted as
 * a separate character joins its letter first, so one accented letter counts as one and
 * stays under a search's minimum length.
 */
export function typedQuery(raw: string): string {
  return raw.normalize('NFC').trim();
}

// One search compares one query with every row, so its forms are kept between rows.
let lastQuery = '';
let lastQueryForms: Forms = formsOf('');

function queryForms(query: string): Forms {
  if (query !== lastQuery) {
    lastQueryForms = formsOf(query);
    lastQuery = query;
  }
  return lastQueryForms;
}

function holdsConverted(text: string, query: string): boolean {
  return query.length >= MIN_CONVERTED_LENGTH && text.includes(query);
}

/**
 * How a name matches what a person typed: as typed, only once converted, or not at all.
 * Each converted spelling is compared with its own kind, so "Mueller" finds "Müller" and
 * never "Muller". An empty query matches nothing.
 */
export function nameMatchRank(name: string | null | undefined, query: string): number {
  if (!name || !query) return NAME_NO_MATCH;
  const wanted = queryForms(query);
  const held = formsOf(name);
  if (held.typed.includes(wanted.typed)) return NAME_MATCH_AS_TYPED;
  return holdsConverted(held.plain, wanted.plain) || holdsConverted(held.twoLetter, wanted.twoLetter)
    ? NAME_MATCH_CONVERTED
    : NAME_NO_MATCH;
}

/**
 * Sorts names found only by converting after every other match, whatever found those (the
 * spelling typed, an exact id, an email address). Ranks that both are or both are not
 * compare equal, so the caller's own order decides between them.
 */
export function convertedLast(rankA: number, rankB: number): number {
  return Number(rankA === NAME_MATCH_CONVERTED) - Number(rankB === NAME_MATCH_CONVERTED);
}

/** The rows that match, converted ones last, otherwise in the order given. */
export function matchingRows<T>(rows: readonly T[], rankOf: (row: T) => number): T[] {
  return rows
    .map((row) => ({ row, rank: rankOf(row) }))
    .filter((r) => r.rank !== NAME_NO_MATCH)
    .sort((a, b) => convertedLast(a.rank, b.rank))
    .map((r) => r.row);
}
