/**
 * The simulated-email card on a production host whose email is dark.
 *
 * Dark production runs the stub sender, so the mail a visitor triggers is
 * captured rather than delivered. The card that shows that captured mail on the
 * page is how a tester finishes a flow there, but on production a page must
 * never show a reset or verification link for an address the visitor merely
 * typed: opening a reset link changes the account's password, and opening a
 * verification link signs the visitor in as that account. The card after
 * registering stays, because it is bound to the address that browser itself
 * just registered.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember } from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';

const { dbPath } = setTestEnv('3478');

// A complete production configuration with email dark, as a production host runs
// before it is armed or while it is disarmed. Adapters that would reach AWS stay
// on their stub or local implementations.
process.env.NODE_ENV = 'production';
process.env.FOOTBAG_ENV = 'production';
process.env.ALLOW_CURATED_SIDECAR_WRITES = '0';
process.env.SES_ADAPTER = 'stub';
process.env.EMAIL_SEND_ARMED = 'dark';
process.env.SESSION_SECRET = 'a'.repeat(48);
process.env.INTERNAL_EVENT_SECRET = 'c'.repeat(48);
process.env.JWT_SIGNER = 'kms';
process.env.JWT_KMS_KEY_ID = 'arn:aws:kms:us-east-1:000000000000:key/abcd-efgh';
process.env.SAFE_BROWSING_ADAPTER = 'stub';
process.env.HTTP_REACHABILITY_ADAPTER = 'stub';
process.env.SECRETS_ADAPTER = 'stub';
process.env.AWS_REGION = 'us-east-1';
process.env.IMAGE_PROCESSOR_URL = 'http://image:4000';
process.env.MEDIA_STORAGE_ADAPTER = 'local';
process.env.PAYMENT_ADAPTER = 'stub';
process.env.PAYMENTS_ARMED = 'dark';
process.env.STRIPE_WEBHOOK_SECRET_STUB = 'whsec_stub_abababababababababababababababababababababababab';
process.env.CAPTCHA_ADAPTER = 'live'; // a production boot refuses the captcha stub
process.env.TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
delete process.env.ALLOW_CURATED_SIDECAR_WRITES;

const RESET_EMAIL = 'dark-prod-reset@example.com';
const REGISTER_EMAIL = 'dark-prod-register@example.com';
const UNVERIFIED_EMAIL = 'dark-prod-unverified@example.com';
// A verification link carries its token in the query. A rendered page escapes the equals sign.
const VERIFY_LINK = /\/verify\?t(?:=|&#x3D;)[A-Za-z0-9_-]{16,}/;
// The stub captcha passes any non-empty answer, standing in for the live widget.
const CAPTCHA = { 'cf-turnstile-response': 'stub-captcha-pass' };

let createApp: Awaited<ReturnType<typeof importApp>>;
let sesMod: typeof import('../../src/adapters/sesAdapter');

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, {
    id: 'dark-prod-reset', slug: 'dark_prod_reset', login_email: RESET_EMAIL,
    password_hash: await hashTestPassword('DarkProdPass1!'),
    email_verified_at: '2025-01-01T00:00:00.000Z',
  });
  insertMember(db, {
    id: 'dark-prod-unverified', slug: 'dark_prod_unverified', login_email: UNVERIFIED_EMAIL,
    password_hash: await hashTestPassword('DarkProdPass1!'),
    email_verified_at: null,
    onboarding: 'none',
  });
  db.close();
  const cfg = await import('../../src/config/env');
  expect(cfg.config.footbagEnv).toBe('production');
  expect(cfg.config.sesAdapter).toBe('stub');
  const captcha = await import('../../src/adapters/captchaAdapter');
  captcha.setCaptchaAdapterForTests(captcha.createStubCaptchaAdapter());
  sesMod = await import('../../src/adapters/sesAdapter');
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  sesMod.getSesAdapter();
  sesMod.getStubSesAdapterForTests()?.clear();
});

/** Every captured message to one address, as the stub sender holds it. */
function capturedTo(address: string): string[] {
  return (sesMod.getStubSesAdapterForTests()?.sentMessages ?? [])
    .filter((m) => m.to === address)
    .map((m) => m.bodyText ?? '');
}

describe('forgot password on dark production', () => {
  // Defect caught: anyone types a member's address into the forgot-password form
  // and the page shows that member's reset link, so they reset the password and
  // take the account over, an administrator's included.
  it('captures the reset mail but never shows its link on the page', async () => {
    const res = await request(createApp())
      .post('/password/forgot')
      .type('form')
      .send({ email: RESET_EMAIL, ...CAPTCHA });
    expect(res.status).toBe(200);
    // The mail was produced and captured, so its absence from the page is the gate, not an empty card.
    expect(capturedTo(RESET_EMAIL).some((body) => /\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+/.test(body))).toBe(true);
    expect(res.text).not.toMatch(/\/password\/reset\?t(?:=|&#x3D;)[A-Za-z0-9_-]+/);
  });
});

describe('verification links on dark production', () => {
  // Defect caught: anyone types a registrant's address into the resend form and the
  // page shows the verification link, which signs the visitor in as that registrant.
  // The registering browser's own card must survive the fix, or a dark production
  // could not be tested at all.
  it('the registering browser sees its own link, and a resend for the same address shows none', async () => {
    const app = createApp();
    const reg = await request(app).post('/register').type('form').send({
      givenNames: 'Dark', familyName: 'Registrant',
      email: REGISTER_EMAIL,
      password: 'DarkProdPass1!',
      confirmPassword: 'DarkProdPass1!',
      bylaws_agreed: '1',
      ...CAPTCHA,
    });
    expect(reg.status).toBe(303);
    const flash = (reg.get('Set-Cookie') ?? []).find((c) => c.startsWith('footbag_flash='));
    expect(flash).toBeTruthy();
    const own = await request(app).get('/register/check-email').set('Cookie', flash!.split(';')[0]);
    expect(own.text).toMatch(VERIFY_LINK);

    // A registrant who signed up earlier and never verified; a resend just after
    // registering sends nothing new, so it would prove nothing here.
    const resend = await request(app)
      .post('/verify/resend')
      .type('form')
      .send({ email: UNVERIFIED_EMAIL, ...CAPTCHA });
    expect(resend.status).toBe(200);
    expect(capturedTo(UNVERIFIED_EMAIL).some((body) => VERIFY_LINK.test(body))).toBe(true);
    expect(resend.text).not.toMatch(VERIFY_LINK);
  });
});
