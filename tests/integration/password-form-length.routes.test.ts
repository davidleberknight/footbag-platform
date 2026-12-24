/**
 * The three forms that set a password (change, reset, registration) let an
 * over-long password reach the server, which refuses it by its limit. Each
 * case fills the rendered form as a browser would, so an input that carries a
 * maxlength silently shortens what the person pasted.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { insertMember } from '../fixtures/factories';
import { Browser, theForm, type Page } from '../fixtures/formBrowser';

const { dbPath } = setTestEnv('7541');

let createApp: Awaited<ReturnType<typeof importApp>>;

const CURRENT_PASSWORD = 'OldPassword!1';
const LONGEST_ALLOWED = 'a'.repeat(128);
const ONE_TOO_LONG = 'a'.repeat(129);

const CHANGER = { id: 'pw-length-change', slug: 'pw_length_change' };
const RESETTER = { id: 'pw-length-reset', slug: 'pw_length_reset' };
const RESETTER_EMAIL = 'pw-length-reset@example.com';
const NEWCOMER_EMAIL = 'pw-length-newcomer@example.com';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const password_hash = await hashTestPassword(CURRENT_PASSWORD);
  insertMember(db, { ...CHANGER, login_email: 'pw-length-change@example.com', password_hash });
  insertMember(db, { ...RESETTER, login_email: RESETTER_EMAIL, password_hash });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

/** What a browser keeps of a value pasted into the page's input of this name. */
function pasted(page: Page, name: string, value: string): string {
  const inputs = [...page.html.matchAll(/<input\b[^>]*>/g)].map(([tag]) => tag)
    .filter((tag) => new RegExp(`\\sname="${name}"`).test(tag));
  expect(inputs.length, `one ${name} input on ${page.path}`).toBe(1);
  const limit = /\smaxlength="(\d+)"/.exec(inputs[0]);
  return limit ? value.slice(0, Number(limit[1])) : value;
}

function passwordVersion(memberId: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare('SELECT password_version AS v FROM members WHERE id = ?').get(memberId) as { v: number };
  db.close();
  return row.v;
}

function accountsFor(email: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare('SELECT COUNT(*) AS n FROM members WHERE login_email = ?').get(email) as { n: number };
  db.close();
  return row.n;
}

function expectRefusedByLimit(page: Page): void {
  expect(page.first.status).toBe(422);
  expect(page.html).toMatch(/\b128 characters/);
}

describe('a password one character over the limit, pasted into the rendered form', () => {
  // Defect caught: a member who pastes a 129-character new password is told it
  // was changed, then cannot log in with what they pasted.
  it('is refused on the change page, and the longest allowed one is then accepted', async () => {
    const path = `/members/${CHANGER.slug}/edit/password`;
    const browser = new Browser(createApp()).signedInAs(CHANGER);
    const fill = (page: Page, value: string) => browser.submit(theForm(page, path), {
      oldPassword: pasted(page, 'oldPassword', CURRENT_PASSWORD),
      newPassword: pasted(page, 'newPassword', value),
      confirmPassword: pasted(page, 'confirmPassword', value),
    });

    const refused = await fill(await browser.visit(path), ONE_TOO_LONG);
    expectRefusedByLimit(refused);
    expect(passwordVersion(CHANGER.id)).toBe(1);

    expect((await fill(refused, LONGEST_ALLOWED)).first.status).toBe(303);
    expect(passwordVersion(CHANGER.id)).toBe(2);
  });

  // Defect caught: a member recovering their account with a 129-character
  // password spends the reset link and is still locked out.
  it('is refused on the reset page, and the same link then takes the longest allowed one', async () => {
    const browser = new Browser(createApp());
    const asked = await browser.visit('/password/forgot');
    const sent = await browser.submit(theForm(asked, '/password/forgot'), { email: RESETTER_EMAIL });
    const path = /\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+/.exec(sent.html)?.[0].replace('&#x3D;', '=');
    expect(path, 'reset link on the sent page').toBeDefined();
    const fill = (page: Page, value: string) => browser.submit(theForm(page, path!), {
      newPassword: pasted(page, 'newPassword', value),
      confirmPassword: pasted(page, 'confirmPassword', value),
    });

    const refused = await fill(await browser.visit(path!), ONE_TOO_LONG);
    expectRefusedByLimit(refused);
    expect(passwordVersion(RESETTER.id)).toBe(1);

    expect((await fill(refused, LONGEST_ALLOWED)).first.status).toBe(303);
    expect(passwordVersion(RESETTER.id)).toBe(2);
  });

  // Defect caught: a newcomer who pastes a 129-character password gets an
  // account they cannot log in to with what they pasted.
  it('is refused on the registration page, and the longest allowed one then creates the account', async () => {
    const browser = new Browser(createApp());
    const fill = (page: Page, value: string) => browser.submit(theForm(page, '/register'), {
      givenNames: 'Lena',
      familyName: 'Newcomer',
      email: NEWCOMER_EMAIL,
      password: pasted(page, 'password', value),
      confirmPassword: pasted(page, 'confirmPassword', value),
      bylaws_agreed: '1',
    });

    const refused = await fill(await browser.visit('/register'), ONE_TOO_LONG);
    expectRefusedByLimit(refused);
    expect(accountsFor(NEWCOMER_EMAIL)).toBe(0);

    expect((await fill(refused, LONGEST_ALLOWED)).first.status).toBe(303);
    expect(accountsFor(NEWCOMER_EMAIL)).toBe(1);
  });
});
