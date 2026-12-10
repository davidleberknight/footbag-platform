/**
 * The browser half of the staging data-rights check, driven against a stand-in
 * site of its own on the loopback address, never the app under test.
 *
 * Contract: it passes only when the member's data downloads, the deletion goes
 * through, the old sign-in is refused and the player's result opens the history
 * page; and it submits no deletion unless the account it would delete signs in
 * as, and downloads as, the throwaway account the run built.
 */
import { test, expect } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { proveDataRights } from '../../scripts/internal/verify-data-rights-browser';
import { realClaimEmail } from '../../src/testkit/realClaimLogin';

const RECORD = '777';
const PROFILE = '/members/casey_kicker';
const EVENT = '/events/event_2002_worlds';

/** What the stand-in gets wrong, each a way the real site could. */
interface Fault {
  buildStatus?: number;
  /** The record is a person's: the test account's address does not sign in to it. */
  someoneElses?: boolean;
  downloadsHtml?: boolean;
  downloadNames?: string;
  noResult?: boolean;
  deleteStatus?: number;
  stillSignsIn?: boolean;
  signInStatusAfter?: number;
  memberLinkStays?: boolean;
  noHistoryLink?: boolean;
  historyStatus?: number;
}

let server: http.Server;
let base: string;
let fault: Fault;
let deleted: boolean;
let deletions: number;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    const signedIn = (req.headers.cookie ?? '').includes('s=1');
    const page = (body: string, status = 200, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'text/html', ...headers });
      res.end(`<!doctype html><title>x</title>${signedIn ? `<header><a href="${PROFILE}">Me</a></header>` : ''}<main>${body}</main>`);
    };
    const login = (error = '') => `${error && `<p role="alert">${error}</p>`}<form method="POST" action="/login"><input name="email"><input name="password" type="password"><button type="submit">Log In</button></form>`;
    if (path === '/dev/build-claim') {
      if (fault.buildStatus) return page('refused', fault.buildStatus);
      return page('', 302, { location: PROFILE, 'set-cookie': 's=1' });
    }
    if (path === '/login' && req.method === 'GET') return page(login());
    if (path === '/login') {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => {
        const own = new URLSearchParams(body).get('email') === realClaimEmail(RECORD) && !fault.someoneElses;
        if (deleted && fault.signInStatusAfter) return page(login('later'), fault.signInStatusAfter);
        if (own && (!deleted || fault.stillSignsIn)) return page('', 302, { location: PROFILE, 'set-cookie': 's=1' });
        return page(login('no'));
      });
      return;
    }
    if (path === PROFILE) return page(`<a href="${EVENT}">Worlds</a><a href="${PROFILE}/download">Download</a>`);
    if (path === `${PROFILE}/download`) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="footbag-my-data.json"' });
      res.end(fault.downloadsHtml ? '<html>' : JSON.stringify({
        exportedAt: '2026-01-01T00:00:00.000Z',
        member: { login_email: fault.downloadNames ?? realClaimEmail(RECORD), slug: 'casey_kicker' },
      }));
      return;
    }
    if (path === `${PROFILE}/delete` && req.method === 'GET') {
      return page(`<form method="POST" action="${PROFILE}/delete"><button type="submit">Delete</button></form>`);
    }
    if (path === `${PROFILE}/delete`) {
      deletions += 1;
      if (fault.deleteStatus) return page('refused', fault.deleteStatus);
      deleted = true;
      return page('gone');
    }
    if (path === EVENT) {
      if (fault.noResult) return page('no results');
      const gone = deleted && !fault.memberLinkStays;
      if (gone && fault.noHistoryLink) return page('Casey Kicker');
      return page(`<a href="/history/other">Robin Other</a> <a href="${gone ? '/history/casey' : PROFILE}">Casey Kicker</a>`);
    }
    if (path === '/history/casey') return page('Casey Kicker', fault.historyStatus ?? 200);
    return page('not found', 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
test.beforeEach(() => { fault = {}; deleted = false; deletions = 0; });

test('passes on a site that keeps all four promises', async ({ browser }) => {
  const said: string[] = [];
  await proveDataRights(browser, base, RECORD, (line) => said.push(line));
  expect(said).toHaveLength(4);
  expect(deletions).toBe(1);
});

// Defect caught: a person's account, or one the check cannot judge afterwards,
// deleted by the check.
const UNTOUCHED: [string, Fault][] = [
  ['no account is built', { buildStatus: 409 }],
  ['the account is not the one the run built', { someoneElses: true }],
  ['the download is not JSON', { downloadsHtml: true }],
  ['the download names another account', { downloadNames: 'someone@example.com' }],
  ['no event result names the player', { noResult: true }],
];
for (const [label, wrong] of UNTOUCHED) {
  test(`deletes nothing when ${label}`, async ({ browser }) => {
    fault = wrong;
    await expect(proveDataRights(browser, base, RECORD, () => {})).rejects.toThrow('Nothing was deleted');
    expect(deletions).toBe(0);
  });
}

// Defect caught: the check passing while a member's deletion did not do what
// the site says it does.
const BROKEN: [string, Fault][] = [
  ['the deletion is refused', { deleteStatus: 422 }],
  ['the old sign-in still works', { stillSignsIn: true }],
  ['the sign-in is rate-limited, so it was never judged', { signInStatusAfter: 429 }],
  ['the result still opens the member page', { memberLinkStays: true }],
  ['the result opens nothing', { noHistoryLink: true }],
  ['the history page is broken', { historyStatus: 500 }],
];
for (const [label, wrong] of BROKEN) {
  test(`fails when ${label}`, async ({ browser }) => {
    fault = wrong;
    await expect(proveDataRights(browser, base, RECORD, () => {})).rejects.toThrow();
    expect(deletions).toBe(1);
  });
}
