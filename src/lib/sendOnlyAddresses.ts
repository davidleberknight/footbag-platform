/**
 * The addresses the platform may send mail as and that nobody reads. A mailing
 * list's sender is one of these: a reply to a broadcast then never lands in a
 * working inbox, and the mail provider never refuses the copies after the send
 * appeared to succeed. The same addresses are the permitted-sender list in the
 * production infrastructure values, and a test holds the two equal.
 */
export const SEND_ONLY_ADDRESSES: readonly string[] = [
  'noreply@footbag.org',
  'announce@footbag.org',
];

/** The stored form of a send-only address, or null when the address is not one. */
export function sendOnlyAddress(address: string): string | null {
  const wanted = address.trim().toLowerCase();
  return SEND_ONLY_ADDRESSES.find((known) => known === wanted) ?? null;
}
