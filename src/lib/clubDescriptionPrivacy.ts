/**
 * Whether free text a person wrote carries a contact detail, and whether a
 * club's description names people or their contacts.
 *
 * A contact detail is an email address, a chat handle or a phone number. It
 * keeps a club description, and an honoree's biography, off the pages anyone
 * can read.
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
 * such as "Members:". A phone match in a club description must be formatted (a
 * separator or a leading +) so a bare social media URL id is not read as a
 * number; "contact" allows a colon but ignores the generic "contact me / us". A
 * biography has wider phone and handle patterns of its own.
 */
const DESC_EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const DESC_IM_HANDLE = /\b(?:aim|msn|icq|skype|snap(?:chat)?|insta(?:gram)?|ig|kik|whatsapp)\b\s*:?\s*\S/i;
const DESC_ROSTER_LABEL = /\b(?:members?|roster|players?|line-?up|crew|local)\s*:/i;
const DESC_CONTACT_NAME = /\b[Cc]ontact:?\s+(?!Me\b|Us\b|Info\b)[A-Z][a-z]+/;

const PHONE_LIKE_RUN = /\+?\d[\d\-().\s]{7,}\d/;

// Two or more years in a row ("1986 1987 1988", "1994-1996"), with no other
// digits joined on, which would make them part of a longer number.
const YEAR = '(?:19|20)\\d\\d';
const YEAR_LIST = new RegExp(`(?<![\\d+][-().\\s]*)${YEAR}(?:[-().\\s]+${YEAR})+(?![-().\\s]*\\d)`, 'g');

// A biography is running prose, so an app whose name is also an ordinary word
// (an aim, a snap, a signal) counts only where a handle is given with it: after
// a colon or an @, or after the capitalised service name.
const BIO_EMAIL_SPELLED_OUT = /\S\s*[([]\s*at\s*[)\]]\s*\S/i;
const BIO_CHAT_APP = /\b(?:msn|icq|skype|snapchat|insta(?:gram)?|kik|whatsapp)\b\s*:?\s*\S/i;
const BIO_CHAT_LABEL = /\b(?:aim|snap|ig|telegram|discord|signal|messenger)\b\s*[:@]\s*\S/i;
const BIO_AIM_NAME = /\bAIM\s+\S/;
// Ten or eleven digits standing alone; part of a page address they are an id.
const BIO_BARE_PHONE = /(?<![\w/=.-])\d{10,11}(?![\w/-])/;
// After a word asking for a call, seven digits are enough, however they are split.
const BIO_LABELLED_PHONE = /\b(?:call|phone|tel|telephone|mobile|cell|text)\b(?:\s+(?:me|us|at|on|is|number|no))*[\s:.]*(\+?\(?\d[\d\-()./\s]{5,}\d)/gi;

function isFormattedPhone(run: string): boolean {
  return run.replace(/\D/g, '').length >= 9 && /^\+|[-().\s]/.test(run);
}

/** Whether the text holds an email address, a chat handle, or a phone number as its first phone-like run. */
export function textHasContactDetail(text: string): boolean {
  if (DESC_EMAIL.test(text) || DESC_IM_HANDLE.test(text)) return true;
  // A phone-like run: nine or more digits AND actual phone formatting (a leading
  // + or a grouping separator), so a bare long digit run such as a Facebook group
  // URL id does not trip it.
  const phone = text.match(PHONE_LIKE_RUN);
  return phone !== null && isFormattedPhone(phone[0]);
}

/**
 * Whether a biography holds a contact detail. A player's story is full of
 * years, so a list of them is not read as a phone number, and every phone-like
 * run is looked at, because a date or a score often stands before the number.
 */
export function biographyHasContactDetail(bio: string): boolean {
  const text = bio.replace(YEAR_LIST, ';');
  if ([DESC_EMAIL, BIO_EMAIL_SPELLED_OUT, BIO_CHAT_APP, BIO_CHAT_LABEL, BIO_AIM_NAME, BIO_BARE_PHONE].some((p) => p.test(text))) return true;
  return [...text.matchAll(new RegExp(PHONE_LIKE_RUN, 'g'))].some((run) => isFormattedPhone(run[0]))
    || [...text.matchAll(BIO_LABELLED_PHONE)].some((run) => run[1]!.replace(/\D/g, '').length >= 7);
}

export function descriptionMentionsIndividuals(text: string): boolean {
  if (!text) return false;
  return textHasContactDetail(text) || DESC_ROSTER_LABEL.test(text) || DESC_CONTACT_NAME.test(text);
}
