/**
 * Links into the Legacy Archive, in a deployment whose archive edge checks the
 * platform session itself (the direct-link mode). Every link names a page the
 * archive holds: a fixed page on the allowlist, or a legacy account's archived
 * profile when the member load imported that account from the old site and the
 * mirror holds a page for it. A member sees their own archived pages on their
 * own profile; nobody else sees them there.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertLegacyMember } from '../fixtures/factories';
import { seedTier1Member, type Persona } from '../fixtures/personas';

const { dbPath } = setTestEnv('4061');

// A trailing slash, as an operator may write it: links must not double it.
process.env.ARCHIVE_URL = 'https://archive.example.test/';

const IMPORTED_ID = '900001';
const STAND_IN_ID = '900002';
const NO_PAGE_ID = '41407';
const UNKNOWN_ID = '900009';

type Svc = typeof import('../../src/services/archiveLinkService');
let svc: Svc['archiveLinkService'];
let createApp: Awaited<ReturnType<typeof importApp>>;
let owner: Persona;
let otherMember: Persona;
let honoreeOwner: Persona;

const MEMBER = { isMember: true };
const NON_MEMBER = { isMember: false };

beforeAll(async () => {
  const db: BetterSqlite3.Database = createTestDb(dbPath);
  db.pragma('foreign_keys = ON');
  insertLegacyMember(db, { legacy_member_id: IMPORTED_ID, import_source: 'legacy_site_data' });
  insertLegacyMember(db, { legacy_member_id: STAND_IN_ID, import_source: 'system_fixture' });
  insertLegacyMember(db, { legacy_member_id: NO_PAGE_ID, import_source: 'legacy_site_data' });
  insertLegacyMember(db, { legacy_member_id: '900003', import_source: 'legacy_site_data' });
  owner = seedTier1Member(db, { overrides: { legacy_member_id: IMPORTED_ID } });
  otherMember = seedTier1Member(db);
  // An honoree's profile is the one an anonymous visitor may read.
  honoreeOwner = seedTier1Member(db, { overrides: { legacy_member_id: '900003', is_hof: 1 } });
  db.close();
  svc = (await import('../../src/services/archiveLinkService')).archiveLinkService;
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('archiveUrlFor: the link for one target', () => {
  it('maps an allowlisted page to its archive directory URL', () => {
    // A wrong join leaves members on a missing archive page.
    expect(svc.archiveUrlFor({ kind: 'page', path: 'newmoves/listall/' }, MEMBER))
      .toEqual({ href: 'https://archive.example.test/newmoves/listall/' });
  });

  it('refuses a page path off the allowlist', () => {
    // Otherwise any caller could point members at arbitrary archive paths.
    expect(svc.archiveUrlFor({ kind: 'page', path: 'members/' }, MEMBER)).toBeNull();
    expect(svc.archiveUrlFor({ kind: 'page', path: '../newmoves/listall/' }, MEMBER)).toBeNull();
  });

  it('maps a member profile and a member gallery to their archive directories', () => {
    expect(svc.archiveUrlFor({ kind: 'memberProfile', legacyMemberId: IMPORTED_ID }, MEMBER))
      .toEqual({ href: `https://archive.example.test/members/profile/${IMPORTED_ID}/` });
    expect(svc.archiveUrlFor({ kind: 'memberGallery', legacyMemberId: IMPORTED_ID }, MEMBER))
      .toEqual({ href: `https://archive.example.test/gallery/member/${IMPORTED_ID}/` });
  });

  it('refuses an account the mirror holds no profile page for, and a non-numeric id', () => {
    // A link to the old site's own error page is a dead link.
    expect(svc.archiveUrlFor({ kind: 'memberProfile', legacyMemberId: NO_PAGE_ID }, MEMBER)).toBeNull();
    expect(svc.archiveUrlFor({ kind: 'memberProfile', legacyMemberId: '12/../x' }, MEMBER)).toBeNull();
  });

  it('links a fixed page for every viewer but a member\'s archived page only for a member', () => {
    // A visitor reading public freestyle pages would lose the way to the old
    // move list; a non-member must never be handed a member's archived page.
    expect(svc.archiveUrlFor({ kind: 'page', path: 'newmoves/listall/' }, NON_MEMBER))
      .toEqual({ href: 'https://archive.example.test/newmoves/listall/' });
    expect(svc.archiveUrlFor({ kind: 'memberProfile', legacyMemberId: IMPORTED_ID }, NON_MEMBER)).toBeNull();
  });

  it('gives the move list link', () => {
    expect(svc.moveListHref()).toBe('https://archive.example.test/newmoves/listall/');
  });

  it('keeps the landing page target as configured', () => {
    expect(svc.landingHref()).toBe('https://archive.example.test/');
  });
});

describe('memberArchiveLinks: a member\'s own archived pages', () => {
  it('links the archived profile of an account imported from the old site', () => {
    const view = svc.memberArchiveLinks(IMPORTED_ID, MEMBER);
    expect(view?.links.map((l) => l.href))
      .toEqual([`https://archive.example.test/members/profile/${IMPORTED_ID}/`]);
    expect(view?.note.length).toBeGreaterThan(0);
  });

  it('links nothing for a stand-in, a page-less, an unknown or an absent account', () => {
    // Each would be a link to a page the archive does not hold.
    for (const id of [STAND_IN_ID, NO_PAGE_ID, UNKNOWN_ID, null]) {
      expect(svc.memberArchiveLinks(id, MEMBER), `legacy id ${id}`).toBeNull();
    }
  });

  it('links nothing for a viewer who is not a member', () => {
    expect(svc.memberArchiveLinks(IMPORTED_ID, NON_MEMBER)).toBeNull();
  });
});

describe('redirectTargetFor: the keys the login-gated hop honours', () => {
  it('sends a valid page or imported-profile key to that archive page', () => {
    expect(svc.redirectTargetFor('newmoves/listall/', MEMBER))
      .toBe('https://archive.example.test/newmoves/listall/');
    expect(svc.redirectTargetFor(`members/profile/${IMPORTED_ID}/`, MEMBER))
      .toBe(`https://archive.example.test/members/profile/${IMPORTED_ID}/`);
  });

  it('sends every other key to the landing page', () => {
    // Each of these, honoured, is an open redirect or a dead link.
    for (const key of [
      undefined,
      'https://attacker.example/',
      '//attacker.example/',
      'newmoves/listall/../../',
      `members/profile/${UNKNOWN_ID}/`,
      `members/profile/${STAND_IN_ID}/`,
      `members/profile/${NO_PAGE_ID}/`,
      `gallery/member/${IMPORTED_ID}/`,
    ]) {
      expect(svc.redirectTargetFor(key, MEMBER), `key ${key}`).toBe('https://archive.example.test/');
    }
  });
});

describe('the own profile shows the owner\'s archived pages to the owner alone', () => {
  const profileHref = `https://archive.example.test/members/profile/${IMPORTED_ID}/`;

  it('shows the owner their archived profile as an external link', async () => {
    const res = await request(createApp()).get(`/members/${owner.slug}`).set('Cookie', owner.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-archive-links');
    expect(res.text).toMatch(new RegExp(`<a href="${profileHref}" target="_blank"[^>]*class="external-link"`));
  });

  it('shows another member viewing that profile no archive link', async () => {
    const res = await request(createApp()).get(`/members/${owner.slug}`).set('Cookie', otherMember.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('data-archive-links');
    expect(res.text).not.toContain(profileHref);
  });

  it('shows a signed-out visitor reading an honoree\'s profile no archive link', async () => {
    const own = await request(createApp()).get(`/members/${honoreeOwner.slug}`).set('Cookie', honoreeOwner.cookieHeader);
    expect(own.text).toContain('data-archive-links');
    const res = await request(createApp()).get(`/members/${honoreeOwner.slug}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('data-archive-links');
    expect(res.text).not.toContain('members/profile/900003/');
  });

  it('shows an owner whose account was not imported from the old site no archive block', async () => {
    const res = await request(createApp()).get(`/members/${otherMember.slug}`).set('Cookie', otherMember.cookieHeader);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('data-archive-links');
  });
});

describe('the not-found page points an old bookmark at the archive landing page', () => {
  it('links the archive landing page, never a path inside the archive', async () => {
    // A visitor from an old bookmark would not learn where the old content went;
    // a link into the archive interior would recreate a redirect into it.
    const res = await request(createApp()).get('/members/profile/80697');
    expect(res.status).toBe(404);
    expect(res.text).toContain('href="https://archive.example.test/"');
    expect(res.text).not.toContain('href="https://archive.example.test/members/');
  });
});

describe('the public concepts page links the archived move list', () => {
  it('gives a signed-out visitor the link to the archived move list', async () => {
    // Freestyle pages are public: a visitor reading the sources would find no
    // way to the old move list.
    const res = await request(createApp()).get('/freestyle/concepts');
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="https://archive.example.test/newmoves/listall/"');
  });
});

describe('the public Emerging Vocabulary page links the archived move list', () => {
  it('gives a signed-out visitor the footbag.org source line\'s link to the archived move list', async () => {
    // The source line names footbag.org's trick lists; without the link a
    // visitor has no way to the list the names were taken from.
    const res = await request(createApp()).get('/freestyle/emerging-vocabulary');
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="https://archive.example.test/newmoves/listall/"');
  });
});
