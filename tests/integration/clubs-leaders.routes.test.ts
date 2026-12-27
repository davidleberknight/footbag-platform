/**
 * The Leaders section on a club's page. It names the members who co-lead the
 * club here, to signed-in members only, and is left out where there are none.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertTag,
  insertClub,
  insertClubLeader,
  insertMember,
  createTestSessionJwt,
  completeOnboarding,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3092');

let createApp: Awaited<ReturnType<typeof importApp>>;
const asVisitor = cachedGet(() => createApp());
const VIEWER = 'leaders-viewer';
const asMember = (path: string) => request(createApp()).get(path)
  .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: VIEWER, role: 'member' })}`);

/** Each leader on the page with the label beside them, in page order. */
const leaders = (html: string) =>
  [...html.matchAll(/class="club-leader-name">([^<]*)<\/span>\s*<span[^>]*>\(([^)]*)\)/g)].map((m) => [m[1], m[2]]);

const hasSection = (html: string) => html.includes('>Leaders</h2>');

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const member = (id: string, name: string) => {
    insertMember(db, { id, slug: id.replace(/-/g, '_'), display_name: name, login_email: `${id}@example.com` });
    completeOnboarding(db, id);
  };
  const club = (key: string, coLeaders: string[]) => {
    const tagId = insertTag(db, { standard_type: 'club', tag_normalized: `#${key}` });
    const clubId = insertClub(db, { id: key, name: `Club ${key}`, hashtag_tag_id: tagId, city: 'Testopolis', country: 'USA' });
    for (const id of coLeaders) insertClubLeader(db, { club_id: clubId, member_id: id });
  };

  member(VIEWER, 'Leaders Viewer');
  member('leader-zelda', 'Zelda Last');
  member('leader-anna', 'Anna First');
  member('leader-solo', 'Sol Alone');

  // Added in reverse order of name.
  club('club_test_leaders', ['leader-zelda', 'leader-anna']);
  club('club_test_solo_coleader', ['leader-solo']);
  club('club_test_no_leaders', []);

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the Leaders section of a club page', () => {
  // Defect caught: a member looking for who runs a club finds a name missing.
  it('names every co-leader to a member, in order of name', async () => {
    expect(leaders((await asMember('/clubs/club_test_leaders')).text)).toEqual([
      ['Anna First', 'Co-leader'],
      ['Zelda Last', 'Co-leader'],
    ]);
  });

  // Defect caught: a club with one person in charge calls them the co-leader
  // of nobody.
  it('calls a lone co-leader the Leader', async () => {
    expect(leaders((await asMember('/clubs/club_test_solo_coleader')).text)).toEqual([['Sol Alone', 'Leader']]);
  });

  // Defect caught: a visitor who is not signed in reads who runs a club.
  it('PRIVACY GATE: shows a visitor neither the section nor a name', async () => {
    const res = await asVisitor('/clubs/club_test_leaders');
    expect(res.status).toBe(200);
    expect(hasSection((await asMember('/clubs/club_test_leaders')).text)).toBe(true);
    expect(hasSection(res.text)).toBe(false);
    expect(res.text).not.toContain('Anna First');
    expect(res.text).not.toContain('Zelda Last');
    expect(res.text).toContain('club-members-gate');
  });

  // Defect caught: an empty heading stands on the page of a club nobody leads.
  it('is left out of a club with no co-leader', async () => {
    const res = await asMember('/clubs/club_test_no_leaders');
    expect(res.status).toBe(200);
    expect(hasSection(res.text)).toBe(false);
  });
});
