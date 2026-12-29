/**
 * An account imported from the old site that nobody has claimed opens nothing
 * here. Its email and username are answered on the log-in and forgotten-password
 * pages exactly as an address the site has never heard of, and its email can
 * register a new account the ordinary way, which claims nothing by itself.
 */
import { describe, it, expect } from 'vitest';
import { Browser, theForm, type Page } from '../fixtures/formBrowser';
import { usePaymentSite } from '../fixtures/paymentJourney';
import { insertLegacyMember } from '../fixtures/factories';
import { rowPin, snapshotIds, theOnlyRow } from '../fixtures/rowPinning';

const site = usePaymentSite('7781');

const OLD_EMAIL = 'old-player@example.com';
const OLD_USERNAME = 'oldplayer77';
const UNKNOWN_EMAIL = 'never-heard-of@example.com';
const UNKNOWN_USERNAME = 'neverheard77';
const PASSWORD = 'a pass phrase of their own';

/** What a page said, with the address that was typed taken out. */
const answer = (page: Page, typed: string) =>
  ({ status: page.first.status, path: page.path, html: page.html.split(typed).join('<typed>') });

const rowsIn = (table: string) => snapshotIds(site.db, rowPin(table, '1 = 1')).size;
const holder = (id: string) => (site.db.prepare(
  'SELECT claimed_by_member_id AS h FROM legacy_members WHERE legacy_member_id = ?',
).get(id) as { h: string | null }).h;

/** Everything the mail provider has been handed, in the order sent: a page may
 *  send its own mail before it answers. */
async function mailed() {
  await site.deliverMail();
  return (await import('../../src/adapters/sesAdapter')).getStubSesAdapterForTests()!.sentMessages;
}

async function tryToLogIn(typed: string) {
  const browser = new Browser(site.app);
  const page = await browser.submit(theForm(await browser.visit('/login'), '/login'), { email: typed, password: PASSWORD });
  return { ...answer(page, typed), signedIn: browser.hasSession() };
}

async function askForReset(typed: string) {
  const browser = new Browser(site.app);
  const form = theForm(await browser.visit('/password/forgot'), '/password/forgot');
  return answer(await browser.submit(form, { email: typed }), typed);
}

describe('an old account nobody has claimed', () => {
  // Defect caught: an old account from the import can be logged in to or sent a
  // reset link, the pages give away that it exists, or its owner is told the
  // address is taken and can never join, or is handed the old account unasked.
  it('cannot log in or be reset, and leaves its address free to register', async () => {
    const oldId = insertLegacyMember(site.db, {
      legacy_member_id: 'NA-1001', legacy_user_id: OLD_USERNAME, legacy_email: OLD_EMAIL,
      real_name: 'Orla Oldplayer', display_name: 'Orla Oldplayer',
    });
    const member = await site.member('reset_control');

    const stranger = await tryToLogIn(UNKNOWN_EMAIL);
    expect([stranger.signedIn, stranger.path]).toEqual([false, '/login']);
    expect(await tryToLogIn(OLD_EMAIL)).toEqual(stranger);
    expect(await tryToLogIn(OLD_USERNAME)).toEqual(stranger);
    expect((await site.logIn(member)).hasSession()).toBe(true);

    const [mailBefore, tokensBefore] = [rowsIn('outbox_emails'), rowsIn('account_tokens')];
    const forStranger = await askForReset(UNKNOWN_EMAIL);
    expect(await askForReset(OLD_EMAIL)).toEqual(forStranger);
    expect(await askForReset(OLD_USERNAME)).toEqual(await askForReset(UNKNOWN_USERNAME));
    expect([rowsIn('outbox_emails'), rowsIn('account_tokens')]).toEqual([mailBefore, tokensBefore]);
    expect(await mailed()).toEqual([]);
    await askForReset(member.email);
    expect((await mailed()).map((m) => m.to)).toEqual([member.email]);
    expect(rowsIn('account_tokens')).toBe(tokensBefore + 1);

    const browser = new Browser(site.app);
    const registered = await browser.submit(theForm(await browser.visit('/register'), '/register'), {
      givenNames: 'Orla', familyName: 'Oldplayer', email: OLD_EMAIL,
      password: PASSWORD, confirmPassword: PASSWORD, bylaws_agreed: '1',
    });
    expect([registered.status, registered.path]).toEqual([200, '/register/check-email']);
    const [mail, ...more] = (await mailed()).slice(1);
    expect([mail?.to, more]).toEqual([OLD_EMAIL, []]);
    const link = /https?:\/\/[^\s/]+(\/verify\?t=[\w-]+)/.exec(mail.bodyText)?.[1];
    expect(link, 'the mail carries the verification link').toBeDefined();
    const opened = await browser.visit(link!);
    expect([opened.status, browser.hasSession()]).toEqual([200, true]);

    const joined = theOnlyRow<{ legacy_member_id: string | null; email_verified_at: string | null }>(
      site.db, rowPin('members', 'login_email_normalized = ?', [OLD_EMAIL]),
    );
    expect(joined.email_verified_at).not.toBeNull();
    expect([joined.legacy_member_id, holder(oldId)]).toEqual([null, null]);
  });
});
