/**
 * The external links a member put on their profile are personal data: erasing
 * the account deletes them, for an honoree too, whose record otherwise stands
 * and goes on being shown. A member who has died keeps theirs with the rest of
 * the profile, because the deceased scrub clears contact data alone.
 *
 * The erasures here run through the entry point a database restore uses, so a
 * snapshot taken before an erasure cannot bring the links back either.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertMemberLink, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('4392');

const LONG_AGO = '2020-01-01T00:00:00.000Z';
const urlOf = (id: string) => `https://${id}.example.com/me`;

let createApp: Awaited<ReturnType<typeof importApp>>;

function linkOwners(): string[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return (db.prepare('SELECT member_id FROM member_links ORDER BY member_id').all() as Array<{ member_id: string }>)
      .map((r) => r.member_id);
  } finally {
    db.close();
  }
}

function purgeEntry(id: string): string {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return (db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'member.pii_purged' AND entity_id = ?",
    ).get(id) as { metadata_json: string }).metadata_json;
  } finally {
    db.close();
  }
}

async function profile(slug: string) {
  return request(createApp()).get(`/members/${slug}`)
    .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: 'ml_viewer' })}`);
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: 'ml_viewer', slug: 'ml_viewer', login_email: 'ml-viewer@example.com' });
  insertMember(db, { id: 'ml_live', slug: 'ml_live', login_email: 'ml-live@example.com' });
  insertMember(db, { id: 'ml_gone', slug: 'ml_gone', login_email: 'ml-gone@example.com', deleted_at: LONG_AGO });
  insertMember(db, { id: 'ml_hof', slug: 'ml_hof', login_email: 'ml-hof@example.com', is_hof: 1, deleted_at: LONG_AGO });
  insertMember(db, { id: 'ml_died', slug: 'ml_died', login_email: 'ml-died@example.com', is_deceased: 1, deceased_at: LONG_AGO });
  for (const id of ['ml_live', 'ml_gone', 'ml_hof', 'ml_died']) insertMemberLink(db, id, { url: urlOf(id) });
  insertMemberLink(db, 'ml_gone', { url: 'https://second.example.com/', sort_order: 1 });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('profile links when an account is erased', () => {
  // Defect caught: a person asks to be forgotten and their personal site or
  // social profile stays stored, and for an honoree stays on their page.
  it('are deleted for a member and an honoree, and kept for a live or deceased member', async () => {
    expect((await profile('ml_live')).text).toContain(urlOf('ml_live'));

    const { runErasureReplay } = await import('../../src/runErasureReplay');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await runErasureReplay()).toBe(0);
    } finally {
      stdout.mockRestore();
    }

    expect(linkOwners()).toEqual(['ml_died', 'ml_live']);
    const honoree = await profile('ml_hof');
    expect(honoree.status).toBe(200);
    expect(honoree.text).not.toContain(urlOf('ml_hof'));
    expect((await profile('ml_live')).text).toContain(urlOf('ml_live'));

    // The record of the erasure counts what went and never repeats it.
    expect(JSON.parse(purgeEntry('ml_gone'))).toMatchObject({ links_deleted: 2 });
    expect(JSON.parse(purgeEntry('ml_hof'))).toMatchObject({ links_deleted: 1 });
    expect(purgeEntry('ml_gone') + purgeEntry('ml_hof')).not.toContain('example.com');
  });
});
