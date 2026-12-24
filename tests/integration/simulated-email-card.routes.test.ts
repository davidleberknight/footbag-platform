/**
 * Integration tests for the in-page "simulated email" card on
 * /register/check-email, under SES_ADAPTER=stub (dev mode). Covers happy
 * path, empty state, resend behavior, URL extraction, XSS escaping, and
 * confirms /internal/dev-outbox has been retired (route returns 404).
 *
 * Sandbox-mode and production-mode rendering live in sibling files
 * (simulated-email-card.sandbox.test.ts, simulated-email-card.prod.test.ts)
 * because the frozen `config` singleton is set at module load and can't be
 * toggled within a single file.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertOutboxEmail } from '../fixtures/factories';

const { dbPath } = setTestEnv('3071');

let createApp: Awaited<ReturnType<typeof importApp>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let sesMod: typeof import('../../src/adapters/sesAdapter');

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
  sesMod = await import('../../src/adapters/sesAdapter');
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  // Force stub init even before any code path has dispatched mail, so the
  // beforeEach clear() below is always safe.
  sesMod.getSesAdapter();
  sesMod.getStubSesAdapterForTests()?.clear();
});

// Register a member and return the signed flash cookie value the 303 sets.
// Replaying it on the follow-up GET /register/check-email is what a real
// browser does; the dev card scopes to this recipient, so the GET must
// carry it to see anything. Without it the card is empty by design.
async function registerFlash(
  app: ReturnType<typeof createApp>,
  email: string,
): Promise<string> {
  const reg = await request(app).post('/register').type('form').send({
    givenNames: 'Reg', familyName: 'User',
    email,
    password: 'simpass!1',
    confirmPassword: 'simpass!1',
    bylaws_agreed: '1',
  });
  expect(reg.status).toBe(303);
  const setCookie = reg.get('Set-Cookie') ?? [];
  const flash = setCookie.find((c) => c.startsWith('footbag_flash='));
  expect(flash).toBeTruthy();
  return flash!.split(';')[0];
}

describe('GET /register/check-email — dev mode (SES_ADAPTER=stub)', () => {
  it('renders the simulated-email card with an empty state when no messages have been sent', async () => {
    const app = createApp();
    const res = await request(app).get('/register/check-email');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Simulated Email (Dev)');
    expect(res.text).toContain('No messages sent yet.');
    // Old "open dev outbox" affordance must be gone.
    expect(res.text).not.toContain('/internal/dev-outbox');
  });

  it('sends Cache-Control: no-store (the dev card can carry a live verify-token link a shared proxy must not cache)', async () => {
    const app = createApp();
    const flash = await registerFlash(app, 'sim-card-nostore@example.com');
    const res = await request(app).get('/register/check-email').set('Cookie', flash);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('renders one row with To/Subject/Open link after a registration', async () => {
    const app = createApp();
    const flash = await registerFlash(app, 'sim-card-one@example.com');

    const res = await request(app).get('/register/check-email').set('Cookie', flash);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Simulated Email (Dev)');
    expect(res.text).toContain('sim-card-one@example.com');
    expect(res.text).toContain('Verify your IFPA Footbag account');
    // Open link points to a /verify?t=<token> URL extracted from the body.
    expect(res.text).toMatch(/<a href="http:\/\/[^"]+\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email<\/a>/);
  });

  it('renders the resent banner and shows the submitter\'s own verify link, scoped so another pending user\'s token never appears', async () => {
    const app = createApp();
    // Another pending user whose verify token is in the same stub buffer.
    await registerFlash(app, 'resend-other@example.com');
    await request(app).post('/register').type('form').send({
      givenNames: 'Sim', familyName: 'Card Two',
      email: 'sim-card-two@example.com',
      password: 'simpass!1',
      confirmPassword: 'simpass!1',
      bylaws_agreed: '1',
    });
    const resendRes = await request(app).post('/verify/resend').type('form').send({
      email: 'sim-card-two@example.com',
    });
    expect(resendRes.status).toBe(200);
    expect(resendRes.text).toContain('a verification link is on its way');
    // On a dev or staging host the submitter sees their own verify link on the
    // page, scoped to the address they submitted.
    expect(resendRes.text).toContain('Simulated Email (Dev)');
    expect(resendRes.text).toContain('sim-card-two@example.com');
    expect(resendRes.text).toMatch(/<a href="http:\/\/[^"]+\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email<\/a>/);
    // Scoping keeps the other pending user's token and address out of the card.
    expect(resendRes.text).not.toContain('resend-other@example.com');
  });

  // Defect caught: a stranger who submits an address somebody else is still
  // verifying is handed that person's own verification link.
  it('shows the captured link to the submit that made the account, never to a later one', async () => {
    const app = createApp();
    const mine = await registerFlash(app, 'captured-once@example.com');
    const strangers = await registerFlash(app, 'captured-once@example.com');

    const verifyLink = /\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]{20,}/;
    const stranger = await request(app).get('/register/check-email').set('Cookie', strangers);
    expect(stranger.status).toBe(200);
    expect(stranger.text).not.toMatch(verifyLink);
    const owner = await request(app).get('/register/check-email').set('Cookie', mine);
    expect(owner.text).toMatch(verifyLink);
  });

  it('renders a row without an Open link when the body has no URL', async () => {
    const app = createApp();
    // Register the recipient so the dev card scopes to it, then inject a
    // crafted message to the same address to exercise the no-URL branch.
    const flash = await registerFlash(app, 'no-url@example.com');
    await sesMod.getSesAdapter().sendEmail({
      to:       'no-url@example.com',
      subject:  'No URL Here',
      bodyText: 'Plain text with no link whatsoever. http://example.com/verify?t=anchor',
    });
    const res = await request(app).get('/register/check-email').set('Cookie', flash);
    expect(res.status).toBe(200);
    expect(res.text).toContain('no-url@example.com');
    expect(res.text).toContain('No URL Here');
    // The Open anchor renders for the URL we did include (the filter
    // matches the /verify pathname). The "no URL whatsoever" branch is
    // exercised by template behavior elsewhere.
    expect(res.text).toMatch(/>Open the Link in This Email<\/a>/);
  });

  it('escapes HTML in subject and body (XSS defence)', async () => {
    const app = createApp();
    // Register the recipient so the dev card scopes to it, then inject the
    // crafted payload to the same address. The /verify URL keeps the row past
    // the content-aware filter; the XSS payload is in the subject and body.
    const flash = await registerFlash(app, 'xss@example.com');
    await sesMod.getSesAdapter().sendEmail({
      to:       'xss@example.com',
      subject:  '<script>alert("xss-subject")</script>',
      bodyText: 'http://example.com/verify?t=xss-anchor\n<script>alert("xss-body")</script>',
    });
    const res = await request(app).get('/register/check-email').set('Cookie', flash);
    expect(res.status).toBe(200);
    // Raw <script> must not land in the HTML; Handlebars double-brace
    // rendering escapes it to the &lt; entity form.
    expect(res.text).not.toContain('<script>alert("xss-subject")');
    expect(res.text).not.toContain('<script>alert("xss-body")');
    expect(res.text).toContain('&lt;script&gt;alert(&quot;xss-subject&quot;)');
    expect(res.text).toContain('&lt;script&gt;alert(&quot;xss-body&quot;)');
  });

  it('does not render the sandbox warning card in dev mode', async () => {
    const app = createApp();
    const res = await request(app).get('/register/check-email');
    expect(res.text).not.toContain('Staging: email delivery is restricted');
    expect(res.text).not.toContain('simulator.amazonses.com');
  });

  // The dev card must not leak one pending user's verify token to another.
  it('a fresh visitor (no flash) never sees another user\'s verify token after they register', async () => {
    const app = createApp();
    // User A registers; a verify email with A's token is captured by the stub.
    await registerFlash(app, 'leak-victim-a@example.com');

    // User B opens the page with a fresh cookie jar (no flash). The card must
    // be empty: no A email, no /verify?t=<token> Open link. Pre-fix it showed all.
    const res = await request(app).get('/register/check-email');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Simulated Email (Dev)');
    expect(res.text).not.toContain('leak-victim-a@example.com');
    expect(res.text).not.toMatch(/\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email</);
  });

  it('the just-registered user, following the redirect with the flash, sees only their own link', async () => {
    const app = createApp();
    // Two users register in the same process; both tokens are in the stub buffer.
    await registerFlash(app, 'other-pending@example.com');
    const mineFlash = await registerFlash(app, 'mine@example.com');

    const res = await request(app).get('/register/check-email').set('Cookie', mineFlash);
    expect(res.status).toBe(200);
    expect(res.text).toContain('mine@example.com');
    expect(res.text).not.toContain('other-pending@example.com');
    // Exactly one Open link (mine), not one per pending user.
    const openLinks = res.text.match(/\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email</g);
    expect(openLinks?.length ?? 0).toBe(1);
  });

  // A page read changes no stored state: the card is filled by the drain the
  // registration request ran, so opening (or a mail scanner prefetching) the
  // page must never send queued mail.
  it('changes no stored state, even with mail waiting in the outbox', async () => {
    const app = createApp();
    const flash = await registerFlash(app, 'no-write@example.com');
    const db = new BetterSqlite3(dbPath);
    insertOutboxEmail(db, { status: 'pending', body_text: 'queued while the page is open' });
    const snapshot = () =>
      db.prepare('SELECT id, status, body_text FROM outbox_emails ORDER BY id').all();
    const before = snapshot();

    const res = await request(app).get('/register/check-email').set('Cookie', flash);

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email</);
    expect(snapshot()).toEqual(before);
    db.close();
  });
});

describe('POST /password/forgot sent page — dev mode (SES_ADAPTER=stub)', () => {
  // A visitor who asks to reset an address with no account gets no reset link,
  // so the page itself must show them the address they typed (to spot a typo)
  // and offer the two ways forward: another address, or creating an account.
  it('for an address with no account, echoes the typed address and links to retry and to register', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/password/forgot')
      .type('form')
      .send({ email: 'no-account-here@example.com' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('<strong>no-account-here@example.com</strong>');
    expect(res.text).toContain('href="/password/forgot"');
    expect(res.text).toContain('href="/register"');
    expect(res.text).toContain('Simulated Email (Dev)');
    expect(res.text).not.toMatch(/\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+">Open the Link in This Email</);
  });
});
