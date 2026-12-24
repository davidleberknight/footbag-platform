/**
 * Whether a club's free-text description names people or their contacts.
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
 * such as "Members:". A phone match must be formatted (a separator or a leading
 * +) so a bare social media URL id is not read as a number; "contact" allows a
 * colon but ignores the generic "contact me / us".
 */
const DESC_EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const DESC_IM_HANDLE = /\b(?:aim|msn|icq|skype|snap(?:chat)?|insta(?:gram)?|ig|kik|whatsapp)\b\s*:?\s*\S/i;
const DESC_ROSTER_LABEL = /\b(?:members?|roster|players?|line-?up|crew|local)\s*:/i;
const DESC_CONTACT_NAME = /\b[Cc]ontact:?\s+(?!Me\b|Us\b|Info\b)[A-Z][a-z]+/;

export function descriptionMentionsIndividuals(text: string): boolean {
  if (!text) return false;
  if (
    DESC_EMAIL.test(text) ||
    DESC_IM_HANDLE.test(text) ||
    DESC_ROSTER_LABEL.test(text) ||
    DESC_CONTACT_NAME.test(text)
  ) {
    return true;
  }
  // A phone-like run: nine or more digits AND actual phone formatting (a leading
  // + or a grouping separator), so a bare long digit run such as a Facebook group
  // URL id does not trip it.
  const phone = text.match(/\+?\d[\d\-().\s]{7,}\d/);
  if (phone && phone[0].replace(/\D/g, '').length >= 9 && /^\+|[-().\s]/.test(phone[0])) {
    return true;
  }
  return false;
}
