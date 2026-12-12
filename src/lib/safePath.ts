/**
 * Redirect-target guard for request-supplied paths (?returnTo=, Referer).
 * Accepts only same-origin absolute paths: must start with a single '/'
 * ('//' is a protocol-relative external URL) and must not contain a
 * backslash (some user agents normalize '\' to '/', reopening the '//'
 * escape), nor a control character (browsers strip tab, CR and LF while
 * parsing a URL, so '/<TAB>/evil.com' rendered as a link opens '//evil.com').
 * Anything else falls back to a caller-chosen safe default.
 * Single shared definition so the guard cannot drift or be weakened in
 * one copy.
 */
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;

export function isSafePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    !CONTROL_CHARACTER.test(value)
  );
}

/**
 * Pages that are valid only for the one payment they show, opened by the
 * redirect that completes or abandons a checkout and carrying its reference.
 * Sign-in never returns to one. Logging out returns to the page's path alone,
 * so the reference is gone; and a return address taken from a page the
 * departing member was on names their payment, not the next member's. Either
 * way the page would answer not-found.
 */
const ONE_PAYMENT_PAGES = ['/payments/success', '/payments/cancel'];
const ONE_PAYMENT_PAGE_PREFIXES = ['/payments/checkout/'];

/**
 * Where sign-in may send a member afterwards: a safe path that is not one of
 * the pages bound to a single payment. Routing is case-insensitive and
 * tolerates a trailing slash, so the comparison is too.
 */
export function isLoginReturnTarget(value: unknown): value is string {
  if (!isSafePath(value)) return false;
  const path = value.split(/[?#]/, 1)[0].toLowerCase().replace(/\/+$/, '');
  return !ONE_PAYMENT_PAGES.includes(path)
    && !ONE_PAYMENT_PAGE_PREFIXES.some((prefix) => `${path}/`.startsWith(prefix));
}
