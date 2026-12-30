/**
 * Which addresses leave this site. A reader relies on the answer: a link that
 * leaves opens a new tab and carries a mark, and a link to a page of this site
 * does neither, whichever way its author wrote the address.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const originalBaseUrl = process.env.PUBLIC_BASE_URL;

let isExternalHref: typeof import('../../src/lib/externalLinkMarkup').isExternalHref;

// The configuration reads the base address when it is first imported, so the
// module is imported only once the address is set.
beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = 'https://www.footbag.org';
  ({ isExternalHref } = await import('../../src/lib/externalLinkMarkup'));
});

afterAll(() => {
  if (originalBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = originalBaseUrl;
});

describe('isExternalHref', () => {
  // Defect: a link to a page of this site is marked as leaving it.
  it.each([
    ['the canonical host', 'https://www.footbag.org/events'],
    ['the host without www', 'https://footbag.org/events'],
    ['plain http', 'http://www.footbag.org/events'],
    ['mixed case', 'HTTPS://WWW.Footbag.ORG/events'],
    ['a site path', '/events'],
  ])('keeps %s on this site', (_name, href) => {
    expect(isExternalHref(href)).toBe(false);
  });

  // Defect: a link to another site opens in place of the page with no mark
  // that it leaves, because its address resembles this site's.
  it.each([
    ['another site', 'https://example.com/events'],
    ['the archive', 'https://archive.footbag.org/'],
    ['a host that starts with this one', 'https://footbag.org.example.com/'],
    ['a host that ends with this one', 'https://notfootbag.org/'],
    ['this host as a user name', 'https://footbag.org@example.com/'],
    ['another port', 'https://www.footbag.org:8443/'],
    ['an address that cannot be parsed', 'https://[footbag.org/'],
  ])('marks %s as leaving it', (_name, href) => {
    expect(isExternalHref(href)).toBe(true);
  });
});
