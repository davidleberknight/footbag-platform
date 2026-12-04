/**
 * Archive signed-cookie session contract, exercised where a deployment
 * configures an archive cookie signer: every session-cookie issue also sets
 * the three CloudFront-* cookies scoped by the configured parent domain with
 * the session cookie's lifetime, and logout clears all four with matching
 * attributes, so signing out revokes archive access along with the session.
 * This file boots with the signer on; the signer-off default (session cookie
 * only) is pinned alongside the other session assertions in
 * session-refresh.routes.test.ts and app.routes.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt, completeOnboarding } from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';

const { dbPath } = setTestEnv('4038');

const signingKeyPath = path.join(
  os.tmpdir(),
  `footbag-test-archive-signing-${process.pid}.pem`,
);
process.env.ARCHIVE_URL = 'https://archive.example.test';
process.env.ARCHIVE_COOKIE_SIGNER = 'local';
process.env.ARCHIVE_SIGNING_KEY_PATH = signingKeyPath;
process.env.ARCHIVE_COOKIE_DOMAIN = '.example.test';

const LOGIN_EMAIL = 'archlogin@example.com';
const LOGIN_PASSWORD = 'archive-login-password-1';

const ARCHIVE_COOKIE_NAMES = [
  'CloudFront-Policy',
  'CloudFront-Signature',
  'CloudFront-Key-Pair-Id',
];

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db: BetterSqlite3.Database = createTestDb(dbPath);
  insertMember(db, {
    id: 'mem-arch-cookie', slug: 'mem_arch_cookie', login_email: 'archcookie@example.com',
    real_name: 'Archive Cookie Tester', display_name: 'Archive Cookie Tester',
  });
  insertMember(db, {
    id: 'mem-arch-newcomer', slug: 'mem_arch_newcomer', login_email: 'archnewcomer@example.com',
    real_name: 'Archive Newcomer', display_name: 'Archive Newcomer', onboarding: 'none',
  });
  insertMember(db, {
    id: 'mem-arch-prospect', slug: 'mem_arch_prospect', login_email: 'archprospect@example.com',
    real_name: 'Archive Prospect', display_name: 'Archive Prospect', onboarding: 'none',
  });
  insertMember(db, {
    id: 'mem-arch-login', slug: 'mem_arch_login', login_email: LOGIN_EMAIL,
    real_name: 'Archive Login Tester', display_name: 'Archive Login Tester',
    password_hash: await hashTestPassword(LOGIN_PASSWORD),
    email_verified_at: '2025-01-01T00:00:00.000Z',
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => {
  cleanupTestDb(dbPath);
  fs.rmSync(signingKeyPath, { force: true });
});

function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie'];
  return Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
}

describe('session issue with an archive cookie signer configured', () => {
  it('the sliding refresh sets the session cookie plus all three archive cookies', async () => {
    // One-hour TTL: inside the refresh window from the first second.
    const nearExpiry = createTestSessionJwt({ memberId: 'mem-arch-cookie', ttlSeconds: 60 * 60 });
    const res = await request(createApp())
      .get('/members/mem_arch_cookie')
      .set('Cookie', `__Host-footbag_session=${nearExpiry}`);
    expect(res.status).toBe(200);
    const cookies = setCookies(res);
    expect(cookies.filter((c) => c.startsWith('__Host-footbag_session='))).toHaveLength(1);
    for (const name of ARCHIVE_COOKIE_NAMES) {
      const cookie = cookies.find((c) => c.startsWith(`${name}=`));
      expect(cookie, name).toBeDefined();
      expect(cookie).toContain('Domain=.example.test');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
      expect(cookie).toMatch(/Max-Age=86400/);
    }
    // The session cookie itself stays host-only: no Domain attribute.
    const session = cookies.find((c) => c.startsWith('__Host-footbag_session='))!;
    expect(session).not.toContain('Domain=');
  });

  it('the policy cookie decodes to exactly the archive wildcard resource', async () => {
    const nearExpiry = createTestSessionJwt({ memberId: 'mem-arch-cookie', ttlSeconds: 60 * 60 });
    const res = await request(createApp())
      .get('/members/mem_arch_cookie')
      .set('Cookie', `__Host-footbag_session=${nearExpiry}`);
    const policyCookie = setCookies(res).find((c) => c.startsWith('CloudFront-Policy='))!;
    const value = policyCookie.split(';')[0].split('=').slice(1).join('=');
    const base64 = value.replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/');
    const policy = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
    expect(policy.Statement).toHaveLength(1);
    expect(policy.Statement[0].Resource).toBe('https://archive.example.test/*');
    // budget-is-the-contract: the expiry is set from the signing TTL the code
    // declares, and what is asserted is that a cookie is never issued already
    // expired. The comparison is against the clock because the contract is about
    // the clock, and no machine speed can make a future stamp into a past one.
    expect(policy.Statement[0].Condition.DateLessThan['AWS:EpochTime']).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );
  });

  it('a fresh token outside the refresh window issues no cookies at all', async () => {
    const fresh = createTestSessionJwt({ memberId: 'mem-arch-cookie', ttlSeconds: 24 * 60 * 60 });
    const res = await request(createApp())
      .get('/members/mem_arch_cookie')
      .set('Cookie', `__Host-footbag_session=${fresh}`);
    expect(res.status).toBe(200);
    const cookies = setCookies(res);
    expect(cookies.filter((c) => c.startsWith('__Host-footbag_session='))).toHaveLength(0);
    for (const name of ARCHIVE_COOKIE_NAMES) {
      expect(cookies.find((c) => c.startsWith(`${name}=`)), name).toBeUndefined();
    }
  });

  it('a session minted mid-onboarding gains the archive grant on the first request after the wizard completes, once', async () => {
    // The session a newcomer holds from email verification, minted before the
    // wizard: fresh, far outside the expiry refresh window.
    const midOnboarding = createTestSessionJwt({
      memberId: 'mem-arch-newcomer', ttlSeconds: 24 * 60 * 60, member: false,
    });

    // Still a prospective member: no archive grant, no re-issue.
    const before = await request(createApp())
      .get('/')
      .set('Cookie', `__Host-footbag_session=${midOnboarding}`);
    expect(before.status).toBe(200);
    expect(setCookies(before)).toHaveLength(0);

    // The wizard's three tasks complete; the account is now a member.
    const db = new BetterSqlite3(dbPath);
    completeOnboarding(db, 'mem-arch-newcomer');
    db.close();

    // The next request re-issues the session with all three archive cookies,
    // so the Legacy Archive link works without signing in again.
    const after = await request(createApp())
      .get('/')
      .set('Cookie', `__Host-footbag_session=${midOnboarding}`);
    expect(after.status).toBe(200);
    const issued = setCookies(after);
    const session = issued.find((c) => c.startsWith('__Host-footbag_session='));
    expect(session).toBeDefined();
    for (const name of ARCHIVE_COOKIE_NAMES) {
      expect(issued.find((c) => c.startsWith(`${name}=`)), name).toBeDefined();
    }

    // The re-issued session records the grant, so the request after it issues
    // nothing: one re-issue, not one per request.
    const reissued = session!.split(';')[0].split('=').slice(1).join('=');
    const next = await request(createApp())
      .get('/')
      .set('Cookie', `__Host-footbag_session=${reissued}`);
    expect(next.status).toBe(200);
    expect(setCookies(next)).toHaveLength(0);
  });

  it('a token that says member grants a prospective member neither member routes nor the archive', async () => {
    // Near expiry, so the refresh runs: what it issues must follow the account,
    // not the claim.
    const claimsMember = createTestSessionJwt({
      memberId: 'mem-arch-prospect', ttlSeconds: 60 * 60, member: true,
    });
    const res = await request(createApp())
      .get('/archive')
      .set('Cookie', `__Host-footbag_session=${claimsMember}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toMatch(/^\/register\/wizard\//);
    const issued = setCookies(res);
    expect(issued.filter((c) => c.startsWith('__Host-footbag_session='))).toHaveLength(1);
    for (const name of ARCHIVE_COOKIE_NAMES) {
      expect(issued.find((c) => c.startsWith(`${name}=`)), name).toBeUndefined();
    }
  });

  it('a member signing in gets the archive grant, and the session it mints is not re-issued on the next request', async () => {
    const login = await request(createApp())
      .post('/login')
      .type('form')
      .send({ email: LOGIN_EMAIL, password: LOGIN_PASSWORD });
    expect(login.status).toBe(303);
    const issued = setCookies(login);
    for (const name of ARCHIVE_COOKIE_NAMES) {
      expect(issued.find((c) => c.startsWith(`${name}=`)), name).toBeDefined();
    }
    const session = issued.find((c) => c.startsWith('__Host-footbag_session='))!;
    const token = session.split(';')[0].split('=').slice(1).join('=');

    // A sign-in session that failed to record membership would be signed
    // again on every request.
    const next = await request(createApp())
      .get('/')
      .set('Cookie', `__Host-footbag_session=${token}`);
    expect(next.status).toBe(200);
    expect(setCookies(next)).toHaveLength(0);
  });

  it('logout clears all four cookies with matching attributes', async () => {
    const jwt = createTestSessionJwt({ memberId: 'mem-arch-cookie', ttlSeconds: 24 * 60 * 60 });
    const res = await request(createApp())
      .post('/logout')
      .set('Cookie', `__Host-footbag_session=${jwt}`);
    expect(res.status).toBe(303);
    const cookies = setCookies(res);
    const session = cookies.find((c) => c.startsWith('__Host-footbag_session='));
    expect(session).toBeDefined();
    expect(session).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    for (const name of ARCHIVE_COOKIE_NAMES) {
      const cookie = cookies.find((c) => c.startsWith(`${name}=`));
      expect(cookie, name).toBeDefined();
      expect(cookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
      // A clear whose Domain does not match the set is ignored by strict
      // browsers, which would leave working archive access behind.
      expect(cookie).toContain('Domain=.example.test');
    }
  });
});
