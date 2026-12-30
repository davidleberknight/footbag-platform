/**
 * The site header marks a member's own name as the page they are on only while
 * they are on their own pages. Every member's page sits under one address, so
 * a mark keyed on that address alone would tell a member they are on their own
 * page while they read somebody else's profile.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3171');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: 'header-viewer', slug: 'pat_reader' });
  // This slug opens with the viewer's, so matching on the start of the address alone is caught.
  insertMember(db, { id: 'header-other', slug: 'pat_reader_two' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

/** The opening tag of the header link carrying the viewer's own name. */
async function ownNameLink(path: string): Promise<string> {
  const res = await request(createApp()).get(path)
    .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'header-viewer' })}`);
  expect(res.status, path).toBe(200);
  const header = res.text.slice(res.text.indexOf('<header'), res.text.indexOf('</header>'));
  const tag = header.match(/<a href="\/members\/pat_reader"[^>]*>/);
  expect(tag, path).not.toBeNull();
  return tag![0];
}

describe('the member name in the site header', () => {
  it('is marked current on the member\'s own pages and never on another member\'s', async () => {
    expect(await ownNameLink('/members/pat_reader')).toContain('aria-current="true"');
    expect(await ownNameLink('/members/pat_reader/edit')).toContain('aria-current="true"');
    const elsewhere = await ownNameLink('/members/pat_reader_two');
    expect(elsewhere).not.toContain('active');
    expect(elsewhere).not.toContain('aria-current');
  });
});
