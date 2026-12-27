/**
 * The subject as a mailing list's recipients see it. A list's prefix is a
 * label, so it goes in front in brackets rather than being folded into the
 * words the sender wrote. A list with no prefix leaves the subject as it is.
 */
export function applyListPrefix(prefix: string, subject: string): string {
  return prefix ? `[${prefix}] ${subject}` : subject;
}
