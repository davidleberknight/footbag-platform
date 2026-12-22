/**
 * Two members take turns at one computer, on a site whose old-site archive is
 * opened by signed cookies issued at login. One browser is followed throughout:
 * what logging out leaves in it, what the pages then ask for, and where the next
 * person ends up.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, theForm, type Page } from '../fixtures/formBrowser';
import { insertMember } from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { assertSecureSessionCookie } from '../fixtures/assertSecureSessionCookie';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const { dbPath } = setTestEnv('7552');

const scratch = createScratchDir('shared-computer');
process.env.ARCHIVE_URL = 'https://archive.example.test';
process.env.ARCHIVE_COOKIE_SIGNER = 'local';
process.env.ARCHIVE_SIGNING_KEY_PATH = path.join(scratch, 'archive-signing.pem');
process.env.ARCHIVE_COOKIE_DOMAIN = '.example.test';

const SESSION = '__Host-footbag_session';
const ARCHIVE = ['CloudFront-Key-Pair-Id', 'CloudFront-Policy', 'CloudFront-Signature'];
const PASSWORD = 'a shared computer phrase';
const FIRST = { slug: 'shared_first', email: 'shared-first@example.com' };
const NEXT = { slug: 'shared_next', email: 'shared-next@example.com' };
const EDIT_PAGE = `/members/${FIRST.slug}/edit`;

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;

beforeAll(async () => {
  const db: BetterSqlite3.Database = createTestDb(dbPath);
  const password_hash = await hashTestPassword(PASSWORD);
  for (const who of [FIRST, NEXT]) insertMember(db, { slug: who.slug, login_email: who.email, password_hash });
  db.close();
  app = (await importApp())();
});

afterAll(() => {
  cleanupTestDb(dbPath);
  removeScratch(scratch);
});

/** The session and archive cookies one response sets or clears, by name, with
 *  the domain and path a browser matches a clear against. */
function scopes(page: Page): Record<string, { domain?: string; path?: string }> {
  const lines = (page.first.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const attr = (line: string, name: string) => line.match(new RegExp(`;\\s*${name}=([^;]*)`, 'i'))?.[1];
  return Object.fromEntries(lines
    .map((line) => [line.slice(0, line.indexOf('=')), { domain: attr(line, 'Domain'), path: attr(line, 'Path') }] as const)
    .filter(([name]) => name === SESSION || ARCHIVE.includes(name)));
}

const grantsHeld = (browser: Browser) => browser.cookieNames().filter((n) => n === SESSION || ARCHIVE.includes(n));

describe('members taking turns at one computer', () => {
  // Defect caught: the next person at the computer can still open the old-site
  // archive or the last member's pages, or is taken to them by their own login.
  it('leaves no session and no archive access behind, and the next member lands on their own page', async () => {
    const browser = new Browser(app);

    // The first member follows a link to their edit page and logs in there.
    const gate = await browser.visit(EDIT_PAGE);
    expect([gate.status, gate.path]).toEqual([200, '/login']);
    expect(grantsHeld(browser)).toEqual([]);
    const arrived = await browser.submit(theForm(gate, '/login'), { email: FIRST.email, password: PASSWORD });
    expect([arrived.status, arrived.path]).toEqual([200, EDIT_PAGE]);
    expect(arrived.html).toContain('flash-login');
    assertSecureSessionCookie(arrived.first.headers['set-cookie']);
    expect(grantsHeld(browser)).toEqual([...ARCHIVE, SESSION]);

    const home = await browser.submit(theForm(arrived, '/logout'));
    expect([home.status, home.path]).toEqual([200, '/']);
    expect(home.html).toContain('flash-logout');
    expect(grantsHeld(browser)).toEqual([]);
    // Each is cleared where it was set, or a browser keeps it.
    expect(Object.keys(scopes(arrived)).sort()).toEqual([...ARCHIVE, SESSION]);
    expect(scopes(home)).toEqual(scopes(arrived));

    for (const page of [EDIT_PAGE, `/members/${FIRST.slug}`, '/archive']) {
      const asked = await browser.visit(page);
      expect([asked.status, asked.path], page).toEqual([200, '/login']);
    }

    const theirs = await browser.submit(theForm(await browser.visit('/login'), '/login'), {
      email: NEXT.email, password: PASSWORD,
    });
    expect([theirs.status, theirs.path]).toEqual([200, `/members/${NEXT.slug}`]);
    expect(theirs.html).toContain('flash-login');
    expect(grantsHeld(browser)).toEqual([...ARCHIVE, SESSION]);

    const clubs = await browser.visit('/clubs');
    const stayed = await browser.submit(theForm(clubs, '/logout'));
    expect([stayed.status, stayed.path]).toEqual([200, '/clubs']);
    expect(stayed.html).toContain('flash-logout');
    expect(grantsHeld(browser)).toEqual([]);
  });
});
