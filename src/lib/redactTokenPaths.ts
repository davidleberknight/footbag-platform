/**
 * Sanitize a request URL for safe logging:
 *
 *   1. Strip single-use token segments from token-bearing routes so a
 *      leaked debug log cannot replay the token and take over the
 *      associated account or password change.
 *
 *   2. Strip PII-bearing query-string values so member-search terms and
 *      similar free-text inputs are never logged: what one member searched
 *      for about another is nobody else's to read. Operators retain the path
 *      and parameter names; the values are redacted.
 *
 * The current set is `q` (every search box but two), `member` (the audit
 * log's, a name or login email), `recipient` (the email log's), `key` (a
 * webhook's shared secret) and `t` (the signed token an unsubscribe link
 * carries, which mail scanners and browsers open as a GET). Add a new param
 * here (with a regression test) when a new free-text or secret-bearing
 * query-string input lands on any route; a search that can hold a person's
 * name is also withheld by the nginx log format, the log group's masking
 * policy and the operator log reads.
 */
const PII_QUERY_PARAMS = ['q', 'member', 'recipient', 'key', 't'] as const;

export function redactTokenPaths(url: string): string {
  let out = url
    .replace(/^\/verify\/[^/?#]+/, '/verify/[redacted]')
    .replace(/^\/password\/reset\/[^/?#]+/, '/password/reset/[redacted]');
  for (const key of PII_QUERY_PARAMS) {
    // Match `?<key>=...` or `&<key>=...` up to the next `&` or `#`, with the
    // marks percent-encoded too, because the sign-in page carries the address
    // asked for inside its own returnTo parameter.
    out = out.replace(
      new RegExp(`((?:[?&]|%(?:25)*(?:3F|26))${key}(?:=|%(?:25)*3D))[^&#]*`, 'gi'),
      '$1[redacted]',
    );
  }
  return out;
}
