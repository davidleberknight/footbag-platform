/**
 * An administrator's club corrections when they are refused, and the one move
 * back a club is allowed. A refused correction comes back holding everything
 * that was typed, with its own form open, so one fix and one press finishes it.
 * A club may move back to a hashtag it held itself, taking its media with it,
 * while the hashtag stays closed to every other club. The commit methods ask
 * again whether the actor is an administrator.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertClub, insertClubLeader, insertTag, insertTagStat, insertMediaItem, insertMemberGallery,
  insertGalleryCriterionTag, insertGalleryExcludeTag, insertMemberTierGrant, createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7775');

const ADMIN = 'acr-admin';
let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const cookie = (): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`;

/** A club whose tag row carries the id the photo factory gives that tag. */
function club(word: string): string {
  const tag = `#club_finland_${word}`;
  return insertClub(db, {
    id: `acr-${word}`, name: `Acr ${word}`, description: `Stored text of ${word}.`,
    city: `Town ${word}`, region: null, country: 'Finland',
    hashtag_tag_id: insertTag(db, { id: `tag-_${tag.slice(1)}`, tag_normalized: tag, tag_display: tag, standard_type: 'club' }),
  });
}

function post(path: string, body: Record<string, string | string[]>) {
  return request(createApp()).post(path).set('Cookie', cookie()).type('form').send(body);
}

const tagOf = (clubId: string): { id: string; tag: string } => db.prepare(
  'SELECT t.id, t.tag_normalized AS tag FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?',
).get(clubId) as { id: string; tag: string };

/** The one form on the page that posts to this address, with its disclosure. */
function disclosureOf(html: string, action: string): { open: boolean; form: string } {
  // Split on the corrections' own disclosures: a form holds a help one inside it.
  const block = html.split('<details class="admin-action-disclosure"').find((d) => d.includes(`action="${action}"`));
  if (!block) throw new Error(`no form posts to ${action}`);
  return {
    open: /^[^>]*\sopen(\s|>|=)/.test(block),
    form: block.slice(block.indexOf('<form'), block.indexOf('</form>')),
  };
}

/** What a form would send if the administrator pressed its button untouched. */
function rendered(form: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = (raw: string): string => raw.replace(/&#x27;/g, "'").replace(/&quot;/g, '"')
    .replace(/&#x3D;/g, '=').replace(/&amp;/g, '&');
  for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
    const name = /\sname="([^"]*)"/.exec(tag)?.[1];
    if (!name || (/type="(checkbox|radio)"/.test(tag) && !/\schecked/.test(tag))) continue;
    out[name] = text(/\svalue="([^"]*)"/.exec(tag)?.[1] ?? '');
  }
  for (const [, name, value] of form.matchAll(/<textarea[^>]*\sname="([^"]*)"[^>]*>([\s\S]*?)<\/textarea>/g)) {
    out[name!] = text(value!);
  }
  for (const [, name, options] of form.matchAll(/<select[^>]*\sname="([^"]*)"[^>]*>([\s\S]*?)<\/select>/g)) {
    out[name!] = text(/<option[^>]*value="([^"]*)"[^>]*\sselected/.exec(options!)?.[1] ?? '');
  }
  return out;
}

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
  insertMember(db, { id: ADMIN, slug: 'acr_admin', login_email: 'acr-admin@example.com', is_admin: 1 });
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('a refused correction of the club details', () => {
  const typed = {
    name: 'Acr taken', description: 'A long description typed by hand.', city: 'Newtown', region: 'Lapland',
    country: 'Finland', external_url: 'https://example.com/typed', reason: 'The leaders went quiet.',
    kick_tue: '1', kick_time: '19:30', kick_place: 'The sports hall', time_zone: 'Europe/Helsinki',
  };

  // Defect caught: every refusal throws away a long description and the reason,
  // and shows the page with the form shut, so the administrator starts again.
  it.each(['content', 'content/confirm'])('comes back from %s with everything typed, its form open', async (door) => {
    const word = door === 'content' ? 'taken' : 'taken2';
    club(word);
    const clubId = club(`refused_${word}`);
    const base = `/admin/clubs/${clubId}`;
    const res = await post(`${base}/${door}`, { ...typed, name: `Acr ${word}` });

    expect(res.status).toBe(422);
    const details = disclosureOf(res.text, `${base}/content`);
    expect(details.open).toBe(true);
    expect(rendered(details.form)).toMatchObject({ ...typed, name: `Acr ${word}` });
    const other = disclosureOf(res.text, `${base}/hashtag`);
    expect(other.open).toBe(false);
    expect(rendered(other.form)).toMatchObject({ hashtag_slug: `refused_${word}`, reason: '' });

    // The one thing wrong is corrected and the page sent as it stands.
    const again = await post(`${base}/content/confirm`, {
      ...rendered(details.form), name: `Acr free ${word}`, external_url: '',
    });
    expect(again.status).toBe(303);
    expect(db.prepare('SELECT name, description, city FROM clubs WHERE id = ?').get(clubId)).toEqual({
      name: `Acr free ${word}`, description: typed.description, city: typed.city,
    });
  });

  // Defect caught: a box the administrator emptied comes back filled with the
  // stored value, so the refusal names a box that is not empty.
  it('leaves a box the administrator emptied empty', async () => {
    const clubId = club('blank');
    const res = await post(`/admin/clubs/${clubId}/content`, {
      ...typed, name: 'Acr blank', city: '', description: '', country: 'Norway',
    });
    expect(res.status).toBe(422);
    expect(rendered(disclosureOf(res.text, `/admin/clubs/${clubId}/content`).form)).toMatchObject({
      city: '', description: '', region: typed.region, reason: typed.reason, country: 'Norway',
    });
  });

  // Defect caught: one field sent twice loses every other field typed.
  it('keeps the readable fields when one arrives in a shape the form never sends', async () => {
    const clubId = club('twice');
    const res = await post(`/admin/clubs/${clubId}/content`, { ...typed, city: ['One', 'Two'] });
    expect(res.status).toBe(422);
    expect(rendered(disclosureOf(res.text, `/admin/clubs/${clubId}/content`).form)).toMatchObject({
      description: typed.description, reason: typed.reason,
    });
  });
});

describe('a refused correction of the club hashtag', () => {
  // Defect caught: the refused hashtag and the reason vanish, so the
  // administrator cannot see what was wrong with what they typed.
  it.each(['hashtag', 'hashtag/confirm'])('comes back from %s with the hashtag and reason, its form open', async (door) => {
    const word = door === 'hashtag' ? 'tagword' : 'tagword2';
    const clubId = club(word);
    const base = `/admin/clubs/${clubId}`;
    const res = await post(`${base}/${door}`, { hashtag_slug: 'x', reason: 'The town is misspelled.' });
    expect(res.status).toBe(422);
    const tag = disclosureOf(res.text, `${base}/hashtag`);
    expect(tag.open).toBe(true);
    expect(rendered(tag.form)).toMatchObject({ hashtag_slug: 'x', reason: 'The town is misspelled.' });
    const details = disclosureOf(res.text, `${base}/content`);
    expect(details.open).toBe(false);
    expect(rendered(details.form)).toMatchObject({ description: `Stored text of ${word}.`, reason: '' });
  });

  // Defect caught: the page opens a correction form nobody asked for.
  it('opens neither form on an ordinary visit', async () => {
    const clubId = club('visit');
    const page = await request(createApp()).get(`/admin/clubs/${clubId}`).set('Cookie', cookie());
    for (const door of ['content', 'hashtag']) {
      expect(disclosureOf(page.text, `/admin/clubs/${clubId}/${door}`).open, door).toBe(false);
    }
  });
});

describe('a club moving back to a hashtag it held itself', () => {
  const move = (clubId: string, slug: string) =>
    post(`/admin/clubs/${clubId}/hashtag/confirm`, { hashtag_slug: slug, reason: 'Moving the address.' });

  // Defect caught: a hashtag moved by mistake can never be put back; or it
  // comes back without the photos, galleries and counts that followed the club.
  it('takes its old hashtag back, with its media, gallery and counts', async () => {
    const clubId = club('goback');
    const first = tagOf(clubId);
    const mediaId = insertMediaItem(db, { uploader_member_id: ADMIN, tags: [first.tag] });
    const galleryId = insertMemberGallery(db, { owner_member_id: ADMIN, created_by: ADMIN });
    insertGalleryCriterionTag(db, galleryId, first.id);
    const withoutThem = insertMemberGallery(db, { owner_member_id: ADMIN, created_by: ADMIN });
    insertGalleryExcludeTag(db, withoutThem, first.id);
    const excluded = () => db.prepare('SELECT tag_id FROM member_gallery_exclude_tags WHERE gallery_id = ?').all(withoutThem);
    insertTagStat(db, { tag_id: first.id, usage_count: 7, distinct_member_count: 3 });

    expect((await move(clubId, 'mistake')).status).toBe(303);
    const mistake = tagOf(clubId);
    expect(mistake.tag).toBe('#club_finland_mistake');
    // All of it went to the mistaken hashtag, so finding it on the first one below means it came back.
    expect(db.prepare('SELECT tag_id FROM media_tags WHERE media_id = ?').all(mediaId)).toEqual([{ tag_id: mistake.id }]);
    expect(db.prepare('SELECT tag_id FROM member_gallery_tags WHERE gallery_id = ?').all(galleryId))
      .toEqual([{ tag_id: mistake.id }]);
    expect(excluded()).toEqual([{ tag_id: mistake.id }]);
    expect(db.prepare('SELECT tag_id FROM tag_stats WHERE tag_id IN (?, ?)').all(first.id, mistake.id))
      .toEqual([{ tag_id: mistake.id }]);

    const preview = await post(`/admin/clubs/${clubId}/hashtag`, { hashtag_slug: 'goback', reason: '' });
    expect(preview.status).toBe(200);
    expect(tagOf(clubId)).toEqual(mistake);

    expect((await move(clubId, 'goback')).status).toBe(303);
    expect(tagOf(clubId)).toEqual(first);
    expect(db.prepare('SELECT tag_id, tag_display FROM media_tags WHERE media_id = ?').all(mediaId))
      .toEqual([{ tag_id: first.id, tag_display: first.tag }]);
    expect(db.prepare('SELECT tag_id FROM member_gallery_tags WHERE gallery_id = ?').all(galleryId))
      .toEqual([{ tag_id: first.id }]);
    expect(excluded()).toEqual([{ tag_id: first.id }]);
    expect(db.prepare('SELECT tag_id, usage_count FROM tag_stats WHERE tag_id IN (?, ?)').all(first.id, mistake.id))
      .toEqual([{ tag_id: first.id, usage_count: 7 }]);
    expect((await request(createApp()).get('/clubs/club_finland_goback')).status).toBe(200);
    expect((await request(createApp()).get('/clubs/club_finland_mistake')).status).toBe(404);

    // The mistaken one is now a hashtag this club held, on the same terms.
    expect((await move(clubId, 'mistake')).status).toBe(303);
    expect(tagOf(clubId)).toEqual(mistake);
  });

  // Defect caught: opening the way back for one club opens it for every club,
  // so a stranger inherits the address and whatever still points at it.
  it('keeps that hashtag from every other club, and a club from a hashtag in use', async () => {
    const owner = club('owner');
    const stranger = club('stranger');
    expect((await move(owner, 'owner_new')).status).toBe(303);
    expect((await move(stranger, 'owner')).status).toBe(422);
    expect(tagOf(stranger).tag).toBe('#club_finland_stranger');

    // Held by a living club, and never held by the one asking.
    expect((await move(stranger, 'owner_new')).status).toBe(422);
    expect(tagOf(stranger).tag).toBe('#club_finland_stranger');
  });
});

describe('the commit methods ask again whether the actor is an administrator', () => {
  // Defect caught: a member whose administrator role was removed still changes
  // clubs and their leaders through a request that had already passed the door.
  it('refuses all four writes to somebody who is not one, writing nothing', async () => {
    const { adminClubService } = await import('../../src/services/adminClubService');
    const { adminClubLeadershipService } = await import('../../src/services/adminClubLeadershipService');
    const { ForbiddenError } = await import('../../src/services/serviceErrors');
    const { kickTimesFrom } = await import('../../src/lib/kickTimesForm');
    const clubId = club('roles');
    const plain = insertMember(db, { id: 'acr-plain', slug: 'acr_plain', login_email: 'acr-plain@example.com' });
    const leader = insertMember(db, { id: 'acr-leader', slug: 'acr_leader', login_email: 'acr-leader@example.com' });
    const chosen = insertMember(db, {
      id: 'acr-chosen', slug: 'acr_chosen', login_email: 'acr-chosen@example.com', email_visibility: 'members',
    });
    insertMemberTierGrant(db, { member_id: chosen, new_tier_status: 'tier1', reason_code: 'purchase.tier1' });
    insertClubLeader(db, { club_id: clubId, member_id: leader });
    const state = () => ({
      club: db.prepare('SELECT * FROM clubs WHERE id = ?').get(clubId),
      leaders: db.prepare('SELECT member_id FROM club_leaders WHERE club_id = ?').all(clubId),
      audits: db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get(),
    });
    const before = state();
    const input = {
      name: 'Acr renamed', description: '', city: 'Town', region: '', country: 'Finland', externalUrl: '',
      kickTimes: kickTimesFrom({} as Parameters<typeof kickTimesFrom>[0]),
    };

    await expect((async () => adminClubService.applyContentCorrection(plain, clubId, input, ''))())
      .rejects.toBeInstanceOf(ForbiddenError);
    expect(() => adminClubService.applyHashtagCorrection(plain, clubId, 'roles_new', '')).toThrow(ForbiddenError);
    expect(() => adminClubLeadershipService.assignLeader(plain, clubId, chosen, '')).toThrow(ForbiddenError);
    expect(() => adminClubLeadershipService.demoteLeader(plain, clubId, leader, 'to_member', '')).toThrow(ForbiddenError);
    expect(state()).toEqual(before);

    expect(adminClubLeadershipService.assignLeader(ADMIN, clubId, chosen, '').ending).toBe('advance');
  });

  // Defect caught: somebody whose role is removed while the site waits on the
  // website check still has their correction saved.
  it('refuses a details correction whose actor stopped being one while the website was checked', async () => {
    const { adminClubService } = await import('../../src/services/adminClubService');
    const { ForbiddenError } = await import('../../src/services/serviceErrors');
    const { getHttpReachabilityAdapter } = await import('../../src/adapters/httpReachabilityAdapter');
    const clubId = club('meanwhile');
    const actor = insertMember(db, {
      id: 'acr-was-admin', slug: 'acr_was_admin', login_email: 'acr-was-admin@example.com', is_admin: 1,
    });
    const correct = (externalUrl: string) => adminClubService.applyContentCorrection(actor, clubId, {
      name: 'Acr meanwhile', description: 'Corrected.', city: 'Town meanwhile', region: '', country: 'Finland',
      externalUrl, kickTimes: undefined,
    }, '');
    const stored = () => db.prepare('SELECT description, external_url FROM clubs WHERE id = ?').get(clubId);

    expect(await correct('https://one.example.org/')).toBe('content_corrected_no_co_leader');
    const before = stored();
    expect(before).toEqual({ description: 'Corrected.', external_url: 'https://one.example.org/' });

    const check = vi.spyOn(getHttpReachabilityAdapter(), 'check').mockImplementationOnce(async (url) => {
      db.prepare('UPDATE members SET is_admin = 0 WHERE id = ?').run(actor);
      return { reachable: true, status: 200, finalUrl: url };
    });
    await expect(correct('https://two.example.org/')).rejects.toBeInstanceOf(ForbiddenError);
    expect(check).toHaveBeenCalledTimes(1);
    check.mockRestore();
    expect(stored()).toEqual(before);
  });
});
