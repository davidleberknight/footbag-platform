/**
 * Plain-HTTP bookmark edge probe.
 *
 * Opt-in smoke suite. Old footbag.org bookmarks and inbound links use http://,
 * on both the www host and the bare apex. The CloudFront distribution answers
 * them: every cache behaviour redirects the viewer to https on the same host,
 * and on the apex the edge function then sends the visitor on to the www host.
 * Only the live edge can show this; the unit and integration suites reach the
 * origin, never the distribution. Every request is a GET that is not followed,
 * so nothing is written and no page is rendered.
 *
 * The apex case runs only when the site address is the www host, because before
 * the custom domain moves the apex still belongs to the legacy site and the
 * platform answers on another name.
 *
 * Run with: npm run test:smoke -- --target <staging|production> (the runner
 * asks the environment's host for the address it serves, SMOKE_SITE_URL, and
 * gates behind RUN_STAGING_SMOKE=1).
 *
 * Failure modes (each has a distinct cause):
 *   - SMOKE_SITE_URL empty: the host could not be asked, or records no address.
 *     Operator: bash scripts/set-host-env.sh --target <env>.
 *   - An http:// request on the site host answers anything but one 301 to the
 *     same URL over https: that behaviour's viewer protocol policy left
 *     redirect-to-https (allow-all serves plain HTTP, https-only answers 403),
 *     so a bookmark into that part of the site breaks or stays unencrypted.
 *   - The redirect drops or rewrites the path or query: a bookmark lands on the
 *     wrong page.
 *   - An http:// apex request does not end, through 301s only, at the same
 *     path and query on https://www: the apex record, the apex certificate or
 *     the apex redirect function is missing or broken.
 */
import { describe, it, expect } from 'vitest';

const RUN = process.env.RUN_STAGING_SMOKE === '1';
const base = (process.env.SMOKE_SITE_URL ?? '').replace(/\/$/, '');
const siteHost = base ? new URL(base).host : '';
const apexHost = siteHost.startsWith('www.') ? siteHost.slice('www.'.length) : '';

/** Per-request bound. Every case below is a real round trip to the edge. */
const FETCH_TIMEOUT_MS = 15_000;
/** The apex takes two hops (scheme, then host); a third would be a loop. */
const MAX_HOPS = 3;

/**
 * One path under each cache behaviour the distribution defines, since each
 * behaviour carries its own viewer protocol policy. The redirect is decided at
 * the edge before any origin is asked, so none of these need to exist. The
 * query mixes two parameters and an encoded space, so a redirect that drops,
 * reorders or re-encodes it is caught.
 */
const QUERY = '?a=1&b=x%20y';
const PATHS = [
  '/events',
  '/css/style.css',
  '/js/smoke.js',
  '/img/ifpa-logo.png',
  '/fonts/Inter-Regular.woff2',
  '/media-store/smoke.jpg',
  '/health/live',
];

const getUnfollowed = (url: string): Promise<Response> =>
  fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

describe.skipIf(!RUN)('plain-HTTP bookmarks redirect to HTTPS at the CloudFront edge', () => {
  it('SMOKE_SITE_URL is configured (non-empty)', () => {
    expect(
      siteHost.length > 0,
      'SMOKE_SITE_URL is empty in the test runner: the host could not be asked ' +
        'for the address it serves, or records none. Operator: bash ' +
        'scripts/set-host-env.sh --target <env>, then re-run ' +
        'npm run test:smoke -- --target <env>.',
    ).toBe(true);
  });

  it('answers http:// on the site host with one 301 to the same URL over https, under every behaviour', async () => {
    if (!siteHost) return;
    const wrong: string[] = [];
    for (const path of PATHS) {
      const res = await getUnfollowed(`http://${siteHost}${path}${QUERY}`);
      const location = res.headers.get('location') ?? '';
      const expected = `https://${siteHost}${path}${QUERY}`;
      if (res.status !== 301 || location !== expected) {
        wrong.push(`${path}: ${res.status} -> ${location || '(no location)'}, expected 301 -> ${expected}`);
      }
    }
    expect(wrong, wrong.join('\n')).toEqual([]);
  }, FETCH_TIMEOUT_MS * (PATHS.length + 1));

  it.skipIf(!apexHost)('takes an http:// apex bookmark, through 301s only, to the same path and query on https://www', async () => {
    let url = `http://${apexHost}/events${QUERY}`;
    const hops: string[] = [url];
    for (let i = 0; i < MAX_HOPS; i += 1) {
      const res = await getUnfollowed(url);
      if (res.status !== 301) {
        hops.push(`stopped with ${res.status}`);
        break;
      }
      url = new URL(res.headers.get('location') ?? '', url).toString();
      hops.push(url);
      if (url.startsWith(`https://${siteHost}/`)) break;
    }
    expect(url, hops.join(' -> ')).toBe(`https://${siteHost}/events${QUERY}`);
    expect(hops.some((h) => h.startsWith('stopped')), hops.join(' -> ')).toBe(false);
  }, FETCH_TIMEOUT_MS * (MAX_HOPS + 1));
});
