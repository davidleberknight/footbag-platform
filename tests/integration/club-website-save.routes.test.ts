/**
 * What saving a club does with its website, and with a save someone else makes
 * while that website is being checked.
 *
 * A website nobody changed never stops a save and is never recorded as a
 * change. One that is hidden is checked again on each save and shown if it
 * passes. A new address is checked, and one that fails refuses the save. A save
 * that waited on its check writes only the fields its editor changed.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  completeOnboarding, createTestSessionJwt, insertClub, insertClubLeader, insertMember, insertTag,
} from '../fixtures/factories';
import type { StubHttpReachabilityAdapter } from '../../src/adapters/httpReachabilityAdapter';

const { dbPath } = setTestEnv('4894');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
let reach: StubHttpReachabilityAdapter;
const ADMIN = 'cws-admin';
const REASON = 'URL could not be reached. Please verify the link.';

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'cws_admin', login_email: 'cws-admin@example.com', is_admin: 1 });
  createApp = await importApp();
  const adapter = await import('../../src/adapters/httpReachabilityAdapter');
  reach = adapter.getHttpReachabilityAdapter() as StubHttpReachabilityAdapter;
});
afterEach(() => { vi.restoreAllMocks(); reach.clear(); });
afterAll(() => { db.close(); cleanupTestDb(dbPath); });

const cookieFor = (id: string, role?: 'admin'): string =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId: id, ...(role ? { role } : {}) })}`;

let n = 0;
interface Seeded { id: string; key: string; leader: string; form: Record<string, string> }
function seedClub(o: Parameters<typeof insertClub>[1] = {}): Seeded {
  n += 1;
  const id = `cws-club-${n}`;
  const leader = `cws-leader-${n}`;
  const key = `club_cws_${n}`;
  const name = `Website Club ${n}`;
  const row = { description: 'Kicking since 1999.', city: `Webtown ${n}`, region: 'Ontario', country: 'Canada', ...o };
  insertClub(db, {
    id, name, ...row,
    hashtag_tag_id: insertTag(db, { tag_normalized: `#${key}`, tag_display: `#${key}`, standard_type: 'club' }),
  });
  insertMember(db, { id: leader, slug: `cws_leader_${n}`, login_email: `${leader}@example.com` });
  completeOnboarding(db, leader);
  insertClubLeader(db, { club_id: id, member_id: leader });
  return {
    id, key, leader,
    form: {
      name, description: row.description, city: row.city, region: row.region ?? '',
      external_url: row.external_url ?? '',
    },
  };
}

const hidden = (url: string) => ({
  external_url: url, external_url_validated_at: null, external_url_quarantine_reason: REASON,
});

const leaderSave = (c: Seeded, over: Record<string, string> = {}) => request(createApp())
  .post(`/clubs/${c.key}/content/edit`).set('Cookie', cookieFor(c.leader)).type('form').send({ ...c.form, ...over });

const adminPost = (c: Seeded, step: 'content' | 'content/confirm', over: Record<string, string> = {}) => request(createApp())
  .post(`/admin/clubs/${c.id}/${step}`).set('Cookie', cookieFor(ADMIN, 'admin')).type('form')
  .send({ ...c.form, country: 'Canada', reason: '', ...over });

const row = (c: Seeded) => db.prepare(
  `SELECT description, region, country, external_url, external_url_quarantine_reason AS reason,
          external_url_validated_at IS NOT NULL AS validated, version FROM clubs WHERE id = ?`,
).get(c.id) as {
  description: string; region: string | null; country: string; external_url: string | null;
  reason: string | null; validated: number; version: number;
};

const changesOf = (c: Seeded): unknown[] => (db.prepare(
  `SELECT metadata_json FROM audit_entries
    WHERE entity_id = ? AND action_type IN ('club.content_edited', 'club.content_corrected') ORDER BY rowid`,
).pluck().all(c.id) as string[]).map((m) => JSON.parse(m).changes);

const mailTo = (memberId: string): string[] => db.prepare(
  "SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'club_record_corrected'",
).pluck().all(memberId) as string[];

const pageLinks = async (c: Seeded, url: string): Promise<boolean> =>
  (await request(createApp()).get(`/clubs/${c.key}`)).text.includes(`href="${url}"`);

describe('a website nobody changed', () => {
  // Defect caught: an address stored without its final slash reads as changed,
  // so an untouched save writes the log and an administrator's mails every co-leader.
  it('is not a change when it is stored without a final slash', async () => {
    const c = seedClub({ external_url: 'http://www.example.org' });
    const before = row(c);

    expect((await leaderSave(c)).status).toBe(303);
    const review = await adminPost(c, 'content');
    expect(review.status).toBe(200);
    // The review draws each change as its value before, an arrow and its value after.
    expect(review.text).not.toContain('&rarr;');
    expect((await adminPost(c, 'content/confirm')).status).toBe(303);

    expect(row(c)).toEqual(before);
    expect(changesOf(c)).toEqual([]);
    expect(mailTo(c.leader)).toEqual([]);
  });

  // Defect caught: a working website that is briefly down refuses an edit of
  // the description, or is hidden by it.
  it('stays shown, unchecked, when it is shown already', async () => {
    const c = seedClub({ external_url: 'https://up.example.org/' });
    reach.setUnreachable('https://up.example.org/');
    const check = vi.spyOn(reach, 'check');
    expect((await leaderSave(c, { description: 'Now on Sundays.' })).status).toBe(303);
    expect(check).not.toHaveBeenCalled();
    expect(row(c)).toMatchObject({
      description: 'Now on Sundays.', external_url: 'https://up.example.org/', validated: 1, reason: null,
    });
    expect(changesOf(c)).toEqual([{ description: { before: 'Kicking since 1999.', after: 'Now on Sundays.' } }]);
  });

  // Defect caught: the same address typed with its final slash is checked as a
  // new one, so a site that is briefly down refuses the save.
  it('is not a change when it is typed with the final slash it was stored without', async () => {
    const c = seedClub({ external_url: 'http://www.example.org' });
    reach.setUnreachable('http://www.example.org/');
    const before = row(c);
    expect((await leaderSave(c, { external_url: 'http://www.example.org/' })).status).toBe(303);
    expect(row(c)).toEqual(before);
    expect(changesOf(c)).toEqual([]);
  });

  // Defect caught: a dead address carried over from the old site blocks every
  // other edit until someone deletes it.
  it('does not stop the save when it is hidden and still does not answer', async () => {
    const c = seedClub(hidden('http://dead.example.org'));
    reach.setUnreachable('http://dead.example.org/');
    expect((await leaderSave(c, { description: 'New words.' })).status).toBe(303);
    expect(row(c)).toMatchObject({
      description: 'New words.', external_url: 'http://dead.example.org', validated: 0, reason: REASON,
    });

    expect((await adminPost(c, 'content/confirm', { description: 'Admin words.' })).status).toBe(303);
    expect(row(c)).toMatchObject({ description: 'Admin words.', validated: 0, reason: REASON });
  });
});

describe('a hidden website that answers again', () => {
  // Defect caught: the save says nothing needed updating and the club page still
  // shows no website, until someone deletes the address and types it again.
  it.each([
    'https://back.example.org/', 'https://back.example.org',
  ])('is shown once a co-leader saves (%s)', async (url) => {
    const c = seedClub(hidden(url));
    expect(await pageLinks(c, url)).toBe(false);

    expect((await leaderSave(c)).status).toBe(303);
    expect(row(c)).toMatchObject({ external_url: url, validated: 1, reason: null });
    expect(await pageLinks(c, url)).toBe(true);
    expect(changesOf(c)).toEqual([{ external_url_shown: { before: false, after: true } }]);

    const after = row(c);
    expect((await leaderSave(c)).status).toBe(303);
    expect(row(c)).toEqual(after);
  });

  // Defect caught: the administrator's review calls it no change, or the
  // co-leaders are not told their website is back.
  it('is on an administrator\'s review, then shown, and the co-leader is told', async () => {
    const c = seedClub(hidden('https://again.example.org/'));
    const review = await adminPost(c, 'content');
    expect(review.text).toContain('<dd>Hidden &rarr; Shown</dd>');
    expect(row(c).validated).toBe(0);

    expect((await adminPost(c, 'content/confirm')).status).toBe(303);
    expect(row(c)).toMatchObject({ validated: 1, reason: null });
    expect(mailTo(c.leader)).toHaveLength(1);
    expect(mailTo(c.leader)[0]).toContain(c.form.name);
    expect(mailTo(c.leader)[0], 'a change named by its internal field').not.toContain('external_url');
  });

  // Defect caught: a co-leader is never told why visitors see no website.
  it('is said to be hidden on the edit form, and only while it is', async () => {
    const c = seedClub(hidden('https://hint.example.org/'));
    const view = () => request(createApp()).get(`/clubs/${c.key}`).set('Cookie', cookieFor(c.leader));
    expect((await view()).text).toContain('id="club-website-hidden"');
    await leaderSave(c);
    expect((await view()).text).not.toContain('id="club-website-hidden"');
  });

  // Defect caught: a refused save calls the address just typed hidden, when it
  // is not the club's website at all.
  it('is not said of a different address handed back after a refusal', async () => {
    const c = seedClub(hidden('https://mine.example.org/'));
    reach.setUnreachable('https://other.example.org/');
    const refused = await leaderSave(c, { external_url: 'https://other.example.org/' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('value="https://other.example.org/"');
    expect(refused.text).not.toContain('id="club-website-hidden"');
  });
});

describe('a website somebody changed', () => {
  it('refuses the save when the new address fails, and is removed when left blank', async () => {
    const c = seedClub({ external_url: 'https://old.example.org/' });
    reach.setUnreachable('https://typo.example.org/');
    const refused = await leaderSave(c, { external_url: 'https://typo.example.org/', description: 'Lost?' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('https://typo.example.org/');
    expect(refused.text).toContain(REASON);
    expect(row(c)).toMatchObject({ description: 'Kicking since 1999.', external_url: 'https://old.example.org/' });

    expect((await leaderSave(c, { external_url: '' })).status).toBe(303);
    expect(row(c)).toMatchObject({ external_url: null, validated: 0 });
  });
});

describe('a save that waits on its website check', () => {
  /** Runs `meanwhile` while the address is being checked, then lets it pass. */
  function duringTheCheck(meanwhile: () => void): void {
    vi.spyOn(reach, 'check').mockImplementationOnce(async (url) => {
      meanwhile();
      return { reachable: true, status: 200, finalUrl: url };
    });
  }

  // Defect caught: the waiting save puts back every value it read before the
  // wait, and its log row does not say so.
  it('keeps what someone else saved meanwhile', async () => {
    const c = seedClub({ external_url: 'https://first.example.org/' });
    duringTheCheck(() => {
      db.prepare(
        "UPDATE clubs SET country = 'Germany', region = NULL, description = 'Moved.', version = version + 1 WHERE id = ?",
      ).run(c.id);
    });
    expect((await leaderSave(c, { external_url: 'https://second.example.org/' })).status).toBe(303);
    expect(row(c)).toMatchObject({
      country: 'Germany', region: null, description: 'Moved.', external_url: 'https://second.example.org/',
    });
    expect(changesOf(c)).toEqual([
      { external_url: { before: 'https://first.example.org/', after: 'https://second.example.org/' } },
    ]);
  });

  // Defect caught: the kicking fields, which every save submits, put back the
  // place someone else has just corrected.
  it('keeps a kicking place someone else saved meanwhile', async () => {
    const c = seedClub({ kick_place: 'Old Hall' });
    duringTheCheck(() => {
      db.prepare("UPDATE clubs SET kick_place = 'New Hall', version = version + 1 WHERE id = ?").run(c.id);
    });
    const saved = await leaderSave(c, {
      external_url: 'https://hall.example.org/', kick_time: '', kick_place: 'Old Hall', time_zone: '',
    });
    expect(saved.status).toBe(303);
    expect(db.prepare('SELECT kick_place FROM clubs WHERE id = ?').pluck().get(c.id)).toBe('New Hall');
    expect(changesOf(c)).toEqual([{ external_url: { before: null, after: 'https://hall.example.org/' } }]);
  });

  // Defect caught: a field both people changed is logged with the value from
  // before the wait, so the overwritten one cannot be recovered.
  it('logs the value it really replaced', async () => {
    const c = seedClub();
    duringTheCheck(() => {
      db.prepare("UPDATE clubs SET description = 'Theirs.', version = version + 1 WHERE id = ?").run(c.id);
    });
    await leaderSave(c, { external_url: 'https://both.example.org/', description: 'Mine.' });
    expect(changesOf(c)).toEqual([{
      description: { before: 'Theirs.', after: 'Mine.' },
      external_url: { before: null, after: 'https://both.example.org/' },
    }]);
  });

  // Defect caught: a hidden address is checked and a different one, entered
  // meanwhile and never checked, is shown in its place.
  it('shows only the address it checked', async () => {
    const c = seedClub(hidden('https://checked.example.org/'));
    duringTheCheck(() => {
      db.prepare(
        "UPDATE clubs SET external_url = 'https://swapped.example.org/', version = version + 1 WHERE id = ?",
      ).run(c.id);
    });
    await leaderSave(c);
    expect(row(c)).toMatchObject({ external_url: 'https://swapped.example.org/', validated: 0, reason: REASON });
    expect(changesOf(c)).toEqual([]);
  });

  // Defect caught: someone removed as co-leader during the wait still edits the club.
  it('is refused when its editor stopped co-leading meanwhile', async () => {
    const c = seedClub();
    duringTheCheck(() => { db.prepare('DELETE FROM club_leaders WHERE club_id = ?').run(c.id); });
    const res = await leaderSave(c, { external_url: 'https://late.example.org/', description: 'Too late.' });
    expect(res.status).toBe(403);
    expect(row(c)).toMatchObject({ description: 'Kicking since 1999.', external_url: null });
    expect(changesOf(c)).toEqual([]);
  });
});
