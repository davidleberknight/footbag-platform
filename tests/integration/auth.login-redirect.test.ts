/**
 * Where the sign-in gate sends a visitor who is not signed in, and where
 * sign-in returns them afterwards.
 *
 * A GET returns to itself. A form post cannot: after sign-in the browser asks
 * for the return address with a GET, and a post-only address answers that with
 * not-found. A post therefore returns to the page the form was on, read from a
 * same-origin Referer, and falls back to a bare sign-in when there is no usable
 * page to return to.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt } from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';

const { dbPath } = setTestEnv('4612');

let createApp: Awaited<ReturnType<typeof importApp>>;

const SLUG = 'login_redirect_member';
// A member-only post whose form lives on a different page.
const AVATAR_POST = `/members/${SLUG}/avatar`;
const EDIT_PAGE = `/members/${SLUG}/edit`;
// A signed-in-only post (the onboarding wizard), behind the other gate.
const WIZARD_POST = '/register/wizard/club_affiliations/none';
const WIZARD_PAGE = '/register/wizard/club_affiliations';

// A second member, who signs in on the same browser after the first logs out.
const NEXT_SLUG = 'login_redirect_next';
const NEXT_EMAIL = 'login-redirect-next@example.com';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: 'login-redirect-001', slug: SLUG, login_email: 'login-redirect@example.com' });
  insertMember(db, {
    id: 'login-redirect-002',
    slug: NEXT_SLUG,
    login_email: NEXT_EMAIL,
    password_hash: await hashTestPassword(process.env.STUB_PASSWORD!),
    email_verified_at: '2025-01-01T00:00:00.000Z',
  });
  // A registrant who has verified but answered none of the onboarding tasks.
  insertMember(db, {
    id: 'login-redirect-prospect',
    slug: PROSPECT_SLUG,
    login_email: PROSPECT_EMAIL,
    password_hash: await hashTestPassword(process.env.STUB_PASSWORD!),
    email_verified_at: '2025-01-01T00:00:00.000Z',
    onboarding: 'none',
  });
  db.close();
  createApp = await importApp();
});

const PROSPECT_SLUG = 'login_redirect_prospect';
const PROSPECT_EMAIL = 'login-redirect-prospect@example.com';
// The first onboarding task, the one a registrant with nothing answered owes next.
const FIRST_WIZARD_TASK = '/register/wizard/personal_details';

describe('sign-in resumes onboarding for a registrant', () => {
  // Defect caught: a registrant coming back to finish onboarding signs in from a
  // public page's login link and lands on that page, losing the thread of the wizard.
  it('a registrant with a return address lands on their next onboarding task, and a member on the address', async () => {
    const prospect = await request(createApp())
      .post('/login')
      .type('form')
      .send({ email: PROSPECT_EMAIL, password: process.env.STUB_PASSWORD!, returnTo: '/events' });
    expect(prospect.status).toBe(303);
    expect(prospect.headers.location).toBe(FIRST_WIZARD_TASK);

    const member = await request(createApp())
      .post('/login')
      .type('form')
      .send({ email: NEXT_EMAIL, password: process.env.STUB_PASSWORD!, returnTo: '/events' });
    expect(member.status).toBe(303);
    expect(member.headers.location).toBe('/events');
  });
});

describe('logout returns only to a page that can be opened again', () => {
  // Defect caught: logging out from a page a form post rendered (a refused wizard
  // step) sends the visitor back to the post-only address, which answers not-found.
  it('from a post-only address lands on the home page, and from an ordinary page returns there', async () => {
    const session = `__Host-footbag_session=${createTestSessionJwt({ memberId: 'login-redirect-001' })}`;
    const logoutFrom = (page: string) => request(createApp())
      .post('/logout')
      .set('Cookie', session)
      .set('Referer', `http://127.0.0.1${page}`)
      .type('form')
      .send({});

    const fromPost = await logoutFrom(WIZARD_POST);
    expect(fromPost.status).toBe(303);
    expect(fromPost.headers.location).toBe('/');

    const fromPage = await logoutFrom('/events');
    expect(fromPage.status).toBe(303);
    expect(fromPage.headers.location).toBe('/events');
  });

  // Defect caught: a Referer whose path opens with two slashes is a
  // protocol-relative address, so returning there sends the visitor off-site.
  it('a Referer path opening with two slashes lands on the home page', async () => {
    const res = await request(createApp())
      .post('/logout')
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'login-redirect-001' })}`)
      .set('Referer', 'http://127.0.0.1//events')
      .type('form')
      .send({});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/');
  });

  // Defect caught: logging out from a page only its owner may open leaves that
  // page as the login's return address, so the next member to log in on the
  // same computer lands on a not-found page.
  it('from a page that needs a login ends on the home page, saying so, and the next member lands on their own page', async () => {
    // Pages guarded by the member gate, by the wizard's gate and by the profile
    // page itself.
    for (const page of [EDIT_PAGE, WIZARD_PAGE, `/members/${SLUG}`]) {
      const browser = request.agent(createApp());
      const loggedOut = await browser
        .post('/logout')
        .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'login-redirect-001' })}`)
        .set('Referer', `http://127.0.0.1${page}`)
        .type('form')
        .send({});
      let next: string = loggedOut.headers.location;
      const visited = [next];
      let shown = await browser.get(next);
      while (shown.status >= 300 && shown.status < 400 && visited.length < 5) {
        next = shown.headers.location;
        visited.push(next);
        shown = await browser.get(next);
      }
      expect(shown.status, page).toBe(200);
      expect(visited.at(-1), page).toBe('/');
      expect(shown.text, page).toContain('You have been logged out.');

      // The notice was shown, so opening the page again asks for a login.
      const reopened = await browser.get(page);
      expect(reopened.headers.location, page).toMatch(/^\/login(\?|$)/);
      expect((await browser.get(reopened.headers.location)).status, page).toBe(200);

      const loginPage = await browser.get('/login');
      expect(loginPage.status, page).toBe(200);
      expect(loginPage.text, page).not.toMatch(/name="returnTo"/);
      const signIn = await browser.post('/login').type('form')
        .send({ email: NEXT_EMAIL, password: process.env.STUB_PASSWORD! });
      expect(signIn.headers.location, page).toBe(`/members/${NEXT_SLUG}`);
    }
  });

  // Defect caught: the logout rule catches everyone, so a visitor who follows a
  // link to a member page is sent home instead of asked to log in.
  it('a visitor who has not just logged out still gets the login page and its return address', async () => {
    const res = await request(createApp()).get(`/login?returnTo=${encodeURIComponent(EDIT_PAGE)}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`name="returnTo" value="${EDIT_PAGE}"`);
  });
});

describe('the login page opened by someone already logged in', () => {
  // Defect caught: a member who logged in from another tab presses the log-in
  // button on the page they were reading and loses that page; or the button
  // takes them off-site or to another payment's page; or a registrant is let
  // out of the unfinished sign-up.
  it('goes to the page the link names when it is one a login may return to, else to their own page', async () => {
    const openAs = (memberId: string, query: string) => request(createApp())
      .get(`/login${query}`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId })}`);
    const named = (page: string) => `?returnTo=${encodeURIComponent(page)}`;
    const cases = [
      { member: 'login-redirect-001', query: named('/clubs?country=usa'), to: '/clubs?country=usa' },
      { member: 'login-redirect-001', query: '', to: `/members/${SLUG}` },
      { member: 'login-redirect-001', query: named('//evil.example'), to: `/members/${SLUG}` },
      { member: 'login-redirect-001', query: named('/payments/success?ref=x'), to: `/members/${SLUG}` },
    ];
    for (const { member, query, to } of cases) {
      const res = await openAs(member, query);
      expect(res.status, query).toBe(303);
      expect(res.headers.location, query).toBe(to);
    }

    const prospect = await openAs('login-redirect-prospect', named('/clubs'));
    expect(prospect.headers.location).toBe(FIRST_WIZARD_TASK);
  });
});

describe('a refused login keeps the email address typed', () => {
  const typedEmail = (html: string): string | undefined => html.match(/<input[^>]*id="email"[^>]*>/)?.[0];

  // Defect caught: a member who mistypes the password has to type the address
  // again too; or the password itself is written back into the page.
  it('after a wrong password and after a form that cannot be read, and never the password', async () => {
    const wrong = await request(createApp()).post('/login').type('form')
      .send({ email: NEXT_EMAIL, password: 'Mistyped!Pass9' });
    expect(wrong.status).toBe(200);
    expect(typedEmail(wrong.text)).toContain(`value="${NEXT_EMAIL}"`);
    expect(wrong.text).not.toContain('Mistyped!Pass9');

    // The password arrives twice, which the form reader refuses.
    const unreadable = await request(createApp()).post('/login').type('form')
      .send(`email=${encodeURIComponent(NEXT_EMAIL)}&password=one&password=two`);
    expect(unreadable.status).toBe(422);
    expect(typedEmail(unreadable.text)).toContain(`value="${NEXT_EMAIL}"`);
  });

  // Defect caught: an address carrying markup is written into the page as markup.
  it('as text, never as markup', async () => {
    const res = await request(createApp()).post('/login').type('form')
      .send({ email: '"><script>alert(1)</script>', password: 'Mistyped!Pass9' });
    expect(res.text).not.toContain('<script>alert(1)</script>');
  });
});

afterAll(() => cleanupTestDb(dbPath));

describe('sign-in gate on a form post', () => {
  // Defect caught: a visitor whose session lapsed while a form was open signs
  // in and is sent to the post-only address, which answers not-found, instead
  // of back to the form they were filling in.
  it('returns to the same-origin page the form was on, query included, behind either gate', async () => {
    const cases = [
      { post: AVATAR_POST, page: `${EDIT_PAGE}?tab=photo` },
      { post: WIZARD_POST, page: WIZARD_PAGE },
    ];
    for (const { post, page } of cases) {
      const res = await request(createApp())
        .post(post)
        .set('Referer', `http://127.0.0.1${page}`)
        .type('form')
        .send({});
      expect(res.status, post).toBe(302);
      expect(res.headers.location, post).toBe(`/login?returnTo=${encodeURIComponent(page)}`);
    }
  });

  // Defect caught: with no page to go back to, the gate falls back to the post
  // address itself, so sign-in lands the visitor on a not-found page.
  it('with no Referer, sends to a bare sign-in', async () => {
    const res = await request(createApp()).post(AVATAR_POST).type('form').send({});
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  // Defect caught: a Referer naming an address that answers only a post (a
  // confirmation page a post rendered) is taken as the page to return to, and
  // sign-in lands on not-found.
  it('with a Referer naming an address no GET serves, sends to a bare sign-in', async () => {
    // The club leave confirmation is rendered by a post to this address.
    const LEAVE_POST = '/clubs/club_somewhere/leave';
    const res = await request(createApp())
      .post(LEAVE_POST)
      .set('Referer', `http://127.0.0.1${LEAVE_POST}`)
      .type('form')
      .send({});
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  // Defect caught: a form that posts back to the address that shows it (the
  // profile and password forms) loses its return path, so a member whose
  // session lapsed on it signs in to their profile instead of the form.
  it('returns to a form that posts to its own page', async () => {
    const res = await request(createApp())
      .post(EDIT_PAGE)
      .set('Referer', `http://127.0.0.1${EDIT_PAGE}`)
      .type('form')
      .send({});
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/login?returnTo=${encodeURIComponent(EDIT_PAGE)}`);
  });

  // Defect caught: a Referer whose path is protocol-relative becomes the
  // return address, and sign-in redirects the visitor off the site; a Referer
  // that is not a URL at all crashes the gate.
  it('ignores a Referer that is unsafe or not a URL', async () => {
    // The backslash form is the one a browser normalises into '//', so it must
    // be refused by the same rule.
    const referers = ['http://127.0.0.1//evil.example/', 'http://127.0.0.1/\\evil.example/', 'not a url at all'];
    for (const referer of referers) {
      const res = await request(createApp())
        .post(AVATAR_POST)
        .set('Referer', referer)
        .type('form')
        .send({});
      expect(res.status, referer).toBe(302);
      expect(res.headers.location, referer).toBe('/login');
    }
  });
});

describe('sign-in gate on a GET', () => {
  // Defect caught: the post rule leaks into GETs, so a visitor opening a
  // member page while signed out is returned to wherever they came from (or
  // nowhere) instead of the page they asked for.
  it('returns to the requested address itself, whatever the Referer says', async () => {
    const res = await request(createApp())
      .get(`${EDIT_PAGE}?tab=photo`)
      .set('Referer', 'http://127.0.0.1/clubs');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/login?returnTo=${encodeURIComponent(`${EDIT_PAGE}?tab=photo`)}`);
  });
});

describe('sign-in never returns to a page bound to one transaction', () => {
  // Defect caught: a member logs out on a payment's confirmation or cancel page
  // (or the checkout page), the logout returns to that page's path, its gate
  // sends the visitor to sign in returning there, and whoever signs in next
  // lands on a not-found page under the signed-in banner, because the page is
  // valid only with the payment reference it was opened with, for the member
  // who paid.
  it('after logging out on one, the next member to sign in lands on their own page', async () => {
    const departing = `__Host-footbag_session=${createTestSessionJwt({ memberId: 'login-redirect-001' })}`;
    const pages = [
      `/payments/success?session_id=cs_test_one&returnTo=${encodeURIComponent(`/members/${SLUG}`)}`,
      `/payments/cancel?session_id=cs_test_one&returnTo=${encodeURIComponent(`/members/${SLUG}`)}`,
      '/payments/checkout/cs_test_one',
    ];
    for (const page of pages) {
      const app = createApp();
      const logout = await request(app)
        .post('/logout')
        .set('Cookie', departing)
        .set('Referer', `http://127.0.0.1${page}`)
        .type('form')
        .send({});
      expect(logout.status, page).toBe(303);

      // The logout lands on the page's address, now signed out, and its gate
      // sends the visitor to sign in.
      const landing = await request(app).get(logout.headers.location);
      expect(landing.status, page).toBe(302);
      const loginPage = await request(app).get(landing.headers.location);
      expect(loginPage.status, page).toBe(200);

      // The sign-in form carries no return address to the page, so it neither
      // says the visitor was reaching gated content nor sends them back there.
      expect(loginPage.text, page).not.toMatch(/name="returnTo"/);
      const signIn = await request(app)
        .post('/login')
        .type('form')
        .send({ email: NEXT_EMAIL, password: process.env.STUB_PASSWORD! });
      expect(signIn.status, page).toBe(303);
      expect(signIn.headers.location, page).toBe(`/members/${NEXT_SLUG}`);
    }
  });

  // Defect caught: a sign-in carrying one of these pages, reference and all,
  // as its return address sends the member there, though the reference is the
  // one the payment provider's redirect carried and need not be theirs.
  it('a sign-in naming such a page, reference included, lands on the member\'s own page', async () => {
    const res = await request(createApp())
      .post('/login')
      .type('form')
      .send({
        email: NEXT_EMAIL,
        password: process.env.STUB_PASSWORD!,
        returnTo: '/payments/success?session_id=cs_test_two',
      });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${NEXT_SLUG}`);
  });

  // Defect caught: a failed sign-in re-renders the form still carrying such a
  // page as its return address, so the member's next, successful try lands on
  // the not-found page; an ordinary return address survives the same failure.
  it('a failed sign-in drops such a page from the re-rendered form and keeps an ordinary one', async () => {
    const refused = await request(createApp())
      .post('/login')
      .type('form')
      .send({ email: NEXT_EMAIL, password: 'not-the-password', returnTo: '/payments/success?session_id=cs_test_three' });
    expect(refused.text).toMatch(/name="password"/);
    expect(refused.text).not.toMatch(/name="returnTo"/);
    const kept = await request(createApp())
      .post('/login')
      .type('form')
      .send({ email: NEXT_EMAIL, password: 'not-the-password', returnTo: '/donate' });
    expect(kept.text).toMatch(/name="returnTo" value="\/donate"/);
  });

  // Defect caught: the rule over-reaches and drops an ordinary return address,
  // so a member signing in from a gated page loses the way back to it.
  it('still returns to an ordinary page', async () => {
    const loginPage = await request(createApp()).get(`/login?returnTo=${encodeURIComponent('/donate')}`);
    expect(loginPage.text).toMatch(/name="returnTo" value="\/donate"/);
    const res = await request(createApp())
      .post('/login')
      .type('form')
      .send({ email: NEXT_EMAIL, password: process.env.STUB_PASSWORD!, returnTo: '/donate' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/donate');
  });
});
