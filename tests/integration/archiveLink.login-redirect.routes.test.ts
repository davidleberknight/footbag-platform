/**
 * Links into the Legacy Archive in a deployment whose archive edge cannot check
 * the platform session, so every archive link goes through the platform's own
 * login-gated hop (GET /archive). A specific archive page travels as the `to`
 * key the archive link service emitted; the hop honours only such a key and
 * sends anything else to the landing page.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertLegacyMember } from '../fixtures/factories';
import { seedTier1Member, type Persona } from '../fixtures/personas';

const { dbPath } = setTestEnv('4062');

process.env.ARCHIVE_URL = 'https://archive.example.test';
process.env.ARCHIVE_LOGIN_REDIRECT = '1';

const IMPORTED_ID = '900011';

let createApp: Awaited<ReturnType<typeof importApp>>;
let publicBaseUrl: string;
let owner: Persona;

beforeAll(async () => {
  const db: BetterSqlite3.Database = createTestDb(dbPath);
  db.pragma('foreign_keys = ON');
  insertLegacyMember(db, { legacy_member_id: IMPORTED_ID, import_source: 'legacy_site_data' });
  owner = seedTier1Member(db, { overrides: { legacy_member_id: IMPORTED_ID } });
  db.close();
  const cfg = await import('../../src/config/env');
  expect(cfg.config.archiveLoginRedirect).toBe(true);
  publicBaseUrl = cfg.config.publicBaseUrl;
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('archive links in login-redirect mode', () => {
  it('routes a specific page through the platform hop as an absolute platform URL', async () => {
    // A direct archive-host link here reaches an edge that admits anyone; a
    // relative one is dropped by the external-link helper, so no link renders.
    const { archiveLinkService } = await import('../../src/services/archiveLinkService');
    expect(archiveLinkService.moveListHref())
      .toBe(`${publicBaseUrl}/archive?to=newmoves%2Flistall%2F`);
  });

  it('shows the owner their archived profile through the hop', async () => {
    const res = await request(createApp()).get(`/members/${owner.slug}`).set('Cookie', owner.cookieHeader);
    expect(res.status).toBe(200);
    // Handlebars escapes '=' inside the attribute.
    expect(res.text).toContain(
      `href="${publicBaseUrl}/archive?to&#x3D;members%2Fprofile%2F${IMPORTED_ID}%2F"`,
    );
    expect(res.text).not.toContain(`archive.example.test/members/profile/${IMPORTED_ID}/`);
  });

  it('keeps the header, footer and home-card links to the hop ordinary links', async () => {
    // Defect: the hop is a page of this site, so drawn as an external link it
    // is dropped and the member has no way into the archive.
    const res = await request(createApp()).get('/').set('Cookie', owner.cookieHeader);
    const anchors = res.text.match(/<a [^>]*href="\/archive"[\s\S]*?<\/a>/g) ?? [];
    expect(anchors).toHaveLength(3);
    for (const anchor of anchors) {
      expect(anchor).not.toContain('target=');
      expect(anchor).not.toContain('external-link');
    }
  });
});

describe('GET /archive?to= — the hop into a specific archive page', () => {
  it('sends a member to the archive page a valid key names', async () => {
    const res = await request(createApp())
      .get(`/archive?to=${encodeURIComponent(`members/profile/${IMPORTED_ID}/`)}`)
      .set('Cookie', owner.cookieHeader);
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(`https://archive.example.test/members/profile/${IMPORTED_ID}/`);
  });

  it('sends a member to the landing page for a key no link carries', async () => {
    // Honouring it would make the hop an open redirect or a dead link.
    for (const key of ['https://attacker.example/', 'members/profile/900019/', 'clubs/', '']) {
      const res = await request(createApp())
        .get(`/archive?to=${encodeURIComponent(key)}`)
        .set('Cookie', owner.cookieHeader);
      expect(res.status, `key ${key}`).toBe(303);
      expect(res.headers['location'], `key ${key}`).toBe('https://archive.example.test');
    }
  });

  it('sends a member to the landing page when the key is repeated', async () => {
    // A repeated query parameter arrives as an array, never as a key.
    const res = await request(createApp())
      .get('/archive?to=newmoves%2Flistall%2F&to=newmoves%2Flistall%2F')
      .set('Cookie', owner.cookieHeader);
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('https://archive.example.test');
  });

  it('sends a signed-out visitor to sign in, not to the archive', async () => {
    const res = await request(createApp()).get('/archive?to=newmoves%2Flistall%2F');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toMatch(/^\/login\?returnTo=/);
  });
});
