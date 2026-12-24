/**
 * Every new password is stored with the number of the hashing scheme it was
 * made under. After the scheme is raised, a hash stored under the old number
 * would be taken for an old one and derived again at the next sign-in.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt } from '../fixtures/factories';

// Stands in for a release that raised the scheme, which the schema's default
// for the column does not follow.
const RAISED_VERSION = 2;
vi.mock('../../src/lib/passwordHash', async (importOriginal) => ({
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  ...(await importOriginal<typeof import('../../src/lib/passwordHash')>()),
  CURRENT_PASSWORD_HASH_VERSION: 2,
}));

const { dbPath } = setTestEnv('3976');

let createApp: Awaited<ReturnType<typeof importApp>>;
const OLD = 'OrigPass!1';
const NEW = 'BrandNew!2';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const hash = await hashTestPassword(OLD);
  for (const name of ['reset', 'change']) {
    insertMember(db, {
      id: `hashver-${name}`, slug: `hashver_${name}`, login_email: `hashver-${name}@example.com`,
      password_hash: hash, password_hash_version: 1, password_version: 1,
    });
  }
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

function storedVersion(email: string): unknown {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare('SELECT password_hash_version FROM members WHERE login_email = ?').get(email);
  db.close();
  return row;
}

describe('the hashing scheme recorded beside a new password', () => {
  it('is the current one after a reset', async () => {
    const app = createApp();
    const email = 'hashver-reset@example.com';
    const sent = await request(app).post('/password/forgot').type('form').send({ email });
    const token = sent.text.match(/\/password\/reset\?t(?:=|&#x3D;)([A-Za-z0-9_-]+)/)?.[1];
    const res = await request(app).post(`/password/reset?t=${token}`).type('form')
      .send({ newPassword: NEW, confirmPassword: NEW });
    expect(res.status).toBe(303);
    expect(storedVersion(email)).toEqual({ password_hash_version: RAISED_VERSION });
  });

  it('is the current one after a password change', async () => {
    const res = await request(createApp())
      .post('/members/hashver_change/edit/password')
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'hashver-change', passwordVersion: 1 })}`)
      .type('form')
      .send({ oldPassword: OLD, newPassword: NEW, confirmPassword: NEW });
    expect(res.status).toBe(303);
    expect(storedVersion('hashver-change@example.com')).toEqual({ password_hash_version: RAISED_VERSION });
  });

  it('is the current one on a new account', async () => {
    const email = 'hashver-newcomer@example.com';
    const res = await request(createApp()).post('/register').type('form').send({
      email, password: NEW, confirmPassword: NEW,
      givenNames: 'Newcomer', familyName: 'Jones', displayName: 'Newcomer Jones', bylaws_agreed: '1',
    });
    expect(res.status).toBe(303);
    expect(storedVersion(email)).toEqual({ password_hash_version: RAISED_VERSION });
  });
});
