/**
 * Whether free text a person wrote carries a contact detail, and whether a
 * club's description names people or their contacts.
 *
 * A contact detail is an email address, a chat handle or a phone number. It
 * keeps a club description, and an honoree's biography, off the pages anyone
 * can read. One check serves both, so a detail one page keeps back is never
 * shown by the other.
 *
 * Legacy club descriptions are free-text imports that sometimes embed a member
 * roster, personal names, or contact handles. Governance keeps club rosters and
 * contact data member-only and off public surfaces, so a description carrying
 * that class of data is withheld from the anonymous shell, shown to logged-in
 * members only, and left out of the public snapshot developers run on.
 *
 * The signals are explicit, verifiable markers of embedded personal data, not a
 * count of capitalized words, which mostly fires on place names, organisation
 * names and founder credits; a member roster in practice always carries a label
 * such as "Members:". A long digit run inside a page address is an id, not a
 * number; "contact" allows a colon but ignores the generic "contact me / us".
 */
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const EMAIL_SPELLED_OUT = /\S\s*[([]\s*at\s*[)\]]\s*\S/i;
const DESC_ROSTER_LABEL = /\b(?:members?|roster|players?|line-?up|crew|local)\s*:/i;
const DESC_CONTACT_NAME = /\b[Cc]ontact:?\s+(?!Me\b|Us\b|Info\b)[A-Z][a-z]+/;

// Word edges that know every alphabet: "\b" sees only unaccented letters, so it
// would find the word "ig" inside "regelmäßig".
const WORD_START = '(?<![\\p{L}\\p{N}_])';
const WORD_END = '(?![\\p{L}\\p{N}_])';

// An app whose name is also an ordinary word (an aim, a snap, a signal) counts
// only where a handle is given with it: after a colon or an @, or after the
// capitalised service name.
const CHAT_APP = new RegExp(`${WORD_START}(?:msn|icq|skype|snapchat|insta(?:gram)?|kik|whatsapp)${WORD_END}\\s*:?\\s*\\S`, 'iu');
const CHAT_LABEL = new RegExp(`${WORD_START}(?:aim|snap|ig|telegram|discord|signal|messenger)${WORD_END}\\s*[:@]\\s*\\S`, 'iu');
const AIM_NAME = new RegExp(`${WORD_START}AIM\\s+\\S`, 'u');

const PHONE_LIKE_RUN = /\+?\d[\d\-().\s]{7,}\d/g;
// Ten or eleven digits standing alone; part of a page address they are an id.
const BARE_PHONE = /(?<![\w/=.-])\d{10,11}(?![\w/-])/;
// After a word asking for a call, seven digits are enough, however they are split.
const LABELLED_PHONE = /\b(?:call|phone|tel|telephone|mobile|cell|text)\b(?:\s+(?:me|us|at|on|is|number|no))*[\s:.]*(\+?\(?\d[\d\-()./\s]{5,}\d)/gi;

// Figures that are no phone number: years and full dates, and the game scores
// of a match. Each is one only with no other digits joined on, which would make
// it part of a longer number.
const SEPARATOR = '[-().\\s]+';
const NOT_AFTER_DIGITS = '(?<![\\d+][-().\\s]*)';
const NOT_BEFORE_DIGITS = '(?![-().\\s]*\\d)';
const YEAR = '(?:19|20)\\d\\d';
const DATE = `(?:[0-3]?\\d[./-][0-3]?\\d[./-]${YEAR}|${YEAR}[./-][0-3]?\\d[./-][0-3]?\\d)`;
const YEARS_AND_DATES = new RegExp(
  `${NOT_AFTER_DIGITS}(?:${DATE}|${YEAR})(?:${SEPARATOR}(?:${DATE}|${YEAR}))*${NOT_BEFORE_DIGITS}`, 'g',
);
// A game is won at 15 or 21 and rarely runs far past it, so a larger number, or
// one written with a leading zero, is not a score.
const SCORE = '(?:[12]?\\d|3[0-5])';
const GAME_SCORES = new RegExp(
  `${NOT_AFTER_DIGITS}(?<!\\()${SCORE}-${SCORE}(?:\\s+${SCORE}-${SCORE})+${NOT_BEFORE_DIGITS}`, 'g',
);

function isFormattedPhone(run: string): boolean {
  return run.replace(/\D/g, '').length >= 9 && /^\+|[-().\s]/.test(run);
}

/**
 * Whether the text holds an email address, a chat handle, or a phone number.
 * Every phone-like run is looked at, because a date or a score often stands
 * before the number.
 */
export function textHasContactDetail(text: string): boolean {
  if ([EMAIL, EMAIL_SPELLED_OUT, CHAT_APP, CHAT_LABEL, AIM_NAME].some((p) => p.test(text))) return true;
  const undated = text.replace(YEARS_AND_DATES, ';');
  // A number given after "call" or "phone" is one, even shaped like a score.
  if (BARE_PHONE.test(undated)
    || [...undated.matchAll(LABELLED_PHONE)].some((run) => run[1]!.replace(/\D/g, '').length >= 7)) return true;
  return [...undated.replace(GAME_SCORES, ';').matchAll(PHONE_LIKE_RUN)].some((run) => isFormattedPhone(run[0]));
}

export function descriptionMentionsIndividuals(text: string): boolean {
  if (!text) return false;
  return textHasContactDetail(text) || DESC_ROSTER_LABEL.test(text) || DESC_CONTACT_NAME.test(text);
}
