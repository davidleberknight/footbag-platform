/**
 * Logging in while the session signer is down. The outage passes, so the
 * answer says to try again rather than that the site is broken, and nobody is
 * left holding half a session.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { expectLoggedError } from '../setup-env';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember } from '../fixtures/factories';

const { dbPath } = setTestEnv('3975');

let createApp: Awaited<ReturnType<typeof importApp>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let adapterMod: typeof import('../../src/adapters/jwtSigningAdapter');

const MEMBER_ID = 'signing-outage-001';
const EMAIL = 'signing-outage@example.com';
const PASSWORD = 'OutagePass!1';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, {
    id: MEMBER_ID, slug: 'signing_outage', login_email: EMAIL,
    password_hash: await hashTestPassword(PASSWORD),
  });
  db.close();
  createApp = await importApp();
  adapterMod = await import('../../src/adapters/jwtSigningAdapter');
});

afterEach(() => adapterMod.resetJwtSigningAdapterForTests());
afterAll(() => cleanupTestDb(dbPath));

const login = (password = PASSWORD) => request(createApp()).post('/login').type('form').send({ email: EMAIL, password });

describe('POST /login while the session signer is down', () => {
  // Defect caught: a passing outage answers as a broken site with no word on
  // when to retry, or the operator is not told that signing is what failed.
  it('answers 503 with Retry-After and no cookie, alerts the operator, and works once the signer is back', async () => {
    expectLoggedError('login: session issue failed');
    const { logger } = await import('../../src/config/logger');
    const real = adapterMod.getJwtSigningAdapter();
    adapterMod.setJwtSigningAdapterForTests({
      kid: real.kid,
      signJwt: async () => { throw new Error('signer unavailable'); },
      verifyJwt: (t) => real.verifyJwt(t),
    });

    const refused = await login();
    expect(refused.status).toBe(503);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(refused.get('Set-Cookie') ?? []).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('login: session issue failed'),
      expect.objectContaining({ memberId: MEMBER_ID }),
    );

    // A wrong password is still told so: the outage hides no refusal.
    expect((await login('NotThePassword!1')).status).toBe(200);

    adapterMod.resetJwtSigningAdapterForTests();
    const recovered = await login();
    expect(recovered.status).toBe(303);
    expect(recovered.get('Set-Cookie')?.some((c) => c.startsWith('__Host-footbag_session='))).toBe(true);
  });
});
