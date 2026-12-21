/**
 * A deployment without a Legacy Archive emits no archive link of any kind, and
 * the own profile of a member with an imported legacy account draws no archive
 * block.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertLegacyMember } from '../fixtures/factories';
import { seedTier1Member, type Persona } from '../fixtures/personas';

const { dbPath } = setTestEnv('4063');

delete process.env.ARCHIVE_URL;

const IMPORTED_ID = '900021';

let createApp: Awaited<ReturnType<typeof importApp>>;
let owner: Persona;

beforeAll(async () => {
  const db: BetterSqlite3.Database = createTestDb(dbPath);
  db.pragma('foreign_keys = ON');
  insertLegacyMember(db, { legacy_member_id: IMPORTED_ID, import_source: 'legacy_site_data' });
  owner = seedTier1Member(db, { overrides: { legacy_member_id: IMPORTED_ID } });
  db.close();
  const cfg = await import('../../src/config/env');
  expect(cfg.config.archiveUrl).toBeNull();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('no archive configured', () => {
  it('emits no archive link from any service entry point', async () => {
    // A link here points at a host the deployment does not have.
    const { archiveLinkService: svc } = await import('../../src/services/archiveLinkService');
    const member = { isMember: true };
    expect(svc.landingHref()).toBeNull();
    expect(svc.moveListHref()).toBeNull();
    expect(svc.archiveUrlFor({ kind: 'memberProfile', legacyMemberId: IMPORTED_ID }, member)).toBeNull();
    expect(svc.memberArchiveLinks(IMPORTED_ID, member)).toBeNull();
    expect(svc.redirectTargetFor('newmoves/listall/', member)).toBeNull();
  });

  it('draws no archive block on the owner\'s own profile', async () => {
    const res = await request(createApp()).get(`/members/${owner.slug}`).set('Cookie', owner.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('data-archive-links');
  });

  it('answers the hop with not-found', async () => {
    const res = await request(createApp()).get('/archive?to=newmoves%2Flistall%2F').set('Cookie', owner.cookieHeader);
    expect(res.status).toBe(404);
  });
});
