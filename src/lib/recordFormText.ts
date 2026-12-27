/**
 * Text rules the freestyle edit forms share, for a trick, a record or any other
 * stored row: which value a save stores for a text field, and whether a text holds
 * anything a reader can see.
 *
 * Submitted text is cleaned before it is stored, and a value stored before cleaning
 * existed may be untidy. The form shows that value as it is, so sending it back
 * untouched is no edit and must leave it alone, while a curator who tidies it has
 * edited it. The two are told apart by the text submitted, never by cleaning both
 * sides, which would make them look the same.
 */
import { normalizeLineEndings } from './multilineText';

/**
 * The box a field is typed in, which decides what a browser does to its line breaks.
 * Not how the text is cleaned: notation typed in a one-line box is still notation.
 */
type FormBox = 'single_line' | 'multi_line';

/**
 * What a browser sends for a field left as the form showed it. A one-line box drops
 * line breaks; a text area sends them as CRLF, read back here as LF, and drops one
 * that opens the text.
 */
function sentUntouched(stored: string, box: FormBox): string {
  if (box === 'single_line') return stored.replace(/[\r\n]/g, '');
  return stored.replace(/\r\n?/g, '\n').replace(/^\n/, '');
}

function leftAsShown(submitted: string | undefined, shown: string, box: FormBox): boolean {
  return normalizeLineEndings(submitted ?? '') === sentUntouched(shown, box);
}

/**
 * The value a save writes for one text field: the stored value itself when the
 * submission left it as shown or its cleaned text already equals it, otherwise the
 * cleaned text. The field changed exactly when the result differs from what is
 * stored.
 */
export function textToStore<Cleaned extends string | null, Stored extends string | null>(
  submitted: string | undefined,
  cleaned: Cleaned,
  stored: Stored,
  box: FormBox,
): Cleaned | Stored {
  const shown = stored ?? '';
  return leftAsShown(submitted, shown, box) || (cleaned ?? '') === shown ? stored : cleaned;
}

/**
 * The same for a list typed in a text area, one entry a line. `shown` is the text the
 * form drew the stored list as.
 */
export function linesToStore<Entry>(
  submitted: string | undefined,
  cleaned: readonly Entry[],
  stored: readonly Entry[],
  shown: string,
): readonly Entry[] {
  return leftAsShown(submitted, shown, 'multi_line') ? stored : cleaned;
}

// Characters that draw nothing: control, format and unassigned code points, spaces,
// those Unicode says to ignore when drawing (joiners, fillers), and the blank braille
// cell. A combining mark needs a character to sit on, so it does not count alone.
const DRAWS_NOTHING = /[\p{C}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\s\u2800]/gu;

/** True when the text holds at least one character a reader can see. */
export function hasVisibleCharacter(text: string | null): boolean {
  return (text ?? '').replace(DRAWS_NOTHING, '') !== '';
}
