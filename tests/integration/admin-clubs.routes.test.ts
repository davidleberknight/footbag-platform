/**
 * Administrator correction of a club's own content and of the hashtag that is
 * its address.
 *
 * A club's co-leaders are the ordinary path for these fields; this surface is
 * the backstop for when they cannot or will not use it. So the suite pins that
 * the correction obeys the co-leaders' own rules rather than a looser set, that
 * the reason is optional, that the audit row says an administrator made it and
 * carries each changed value before and after, that every current co-leader is
 * told, and that a hashtag move takes the club's public address with it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertClub, insertClubLeader, insertTag, completeOnboarding, createTestSessionJwt,
  insertMediaItem, insertMemberGallery, insertGalleryCriterionTag, insertTagStat,
} from '../fixtures/factories';
import { checkTypedSlug } from '../../src/services/typedTokenRules';

const { dbPath } = setTestEnv('3440');

// The refusal club creation gives a typed hashtag, which the administrator's
// door must give too. The shared rule is proven on its own in its unit suite.
function sharedClubRefusal(typed: string): string {
  const check = checkTypedSlug(typed, 'club');
  if (check.ok) throw new Error(`expected ${typed} to be refused`);
  return check.message;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

const ADMIN_ID   = 'ac_admin';
const LEADER_ID  = 'ac_leader';
const COLEAD_ID  = 'ac_colead';
const CLUB_ID    = 'club-test-ac-main';
const RIVAL_ID   = 'club-test-ac-rival';
const GONE_ID    = 'club-test-ac-archived';

let createApp: Awaited<ReturnType<typeof importApp>>;
let conn: BetterSqlite3.Database;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}

function leaderCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: LEADER_ID })}`;
}

function clubRow(id = CLUB_ID): {
  name: string; description: string; city: string; region: string | null;
  country: string; external_url: string | null; status: string; version: number;
} {
  return conn.prepare(
    'SELECT name, description, city, region, country, external_url, status, version'
    + ' FROM clubs WHERE id = ?',
  ).get(id) as {
    name: string; description: string; city: string; region: string | null;
    country: string; external_url: string | null; status: string; version: number;
  };
}

function clubTag(id = CLUB_ID): string {
  return (conn.prepare(
    'SELECT t.tag_normalized FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?',
  ).get(id) as { tag_normalized: string }).tag_normalized;
}

function auditRows(actionType: string, clubId = CLUB_ID): Array<{
  actor_type: string; actor_member_id: string | null;
  reason_text: string | null; metadata_json: string;
}> {
  return conn.prepare(
    'SELECT actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries'
    + ' WHERE action_type = ? AND entity_id = ? ORDER BY id',
  ).all(actionType, clubId) as Array<{
    actor_type: string; actor_member_id: string | null;
    reason_text: string | null; metadata_json: string;
  }>;
}

function noticesTo(memberId: string): Array<{ template_key: string; body_text: string }> {
  return conn.prepare(
    "SELECT template_key, body_text FROM outbox_emails"
    + " WHERE recipient_member_id = ? AND template_key = 'club_record_corrected'",
  ).all(memberId) as Array<{ template_key: string; body_text: string }>;
}

function noticeKeysTo(memberId: string): string[] {
  return (conn.prepare(
    "SELECT idempotency_key FROM outbox_emails"
    + " WHERE recipient_member_id = ? AND template_key = 'club_record_corrected'",
  ).all(memberId) as Array<{ idempotency_key: string }>).map((r) => r.idempotency_key);
}

function auditIds(actionType: string, clubId = CLUB_ID): string[] {
  return (conn.prepare(
    'SELECT id FROM audit_entries WHERE action_type = ? AND entity_id = ?',
  ).all(actionType, clubId) as Array<{ id: string }>).map((r) => r.id);
}

/** The whole club form, as the record posts it, with fields overridden. */
function submission(over: Record<string, string> = {}): Record<string, string> {
  return {
    name:         'Aukland Footbag',
    description:  'The original description.',
    city:         'Aukland',
    region:       '',
    country:      'New Zealand',
    external_url: '',
    reason:       'The city is misspelled and the leaders have both gone quiet.',
    ...over,
  };
}

beforeAll(async () => {
  conn = createTestDb(dbPath);
  insertMember(conn, {
    id: ADMIN_ID, slug: 'ac-admin', display_name: 'Ada Admin', real_name: 'Ada Admin',
    login_email: 'ac-admin@example.com', is_admin: 1,
  });
  insertMember(conn, {
    id: LEADER_ID, slug: 'ac-leader', display_name: 'Lea Leader', real_name: 'Lea Leader',
    login_email: 'ac-leader@example.com',
  });
  insertMember(conn, {
    id: COLEAD_ID, slug: 'ac-colead', display_name: 'Cal Colead', real_name: 'Cal Colead',
    login_email: 'ac-colead@example.com',
  });
  completeOnboarding(conn, ADMIN_ID);
  completeOnboarding(conn, LEADER_ID);
  completeOnboarding(conn, COLEAD_ID);

  // A publicly addressable hashtag, because the club's page and its gallery are
  // reached through it and a hashtag move has to be seen to take them along.
  insertClub(conn, {
    id: CLUB_ID,
    hashtag_tag_id: insertTag(conn, {
      tag_normalized: '#club_new_zealand_ac_main', tag_display: '#club_new_zealand_ac_main', standard_type: 'club',
    }),
    name: 'Aukland Footbag',
    description: 'The original description.',
    city: 'Aukland',
    region: null,
    country: 'New Zealand',
  });
  // Same country, different name: what a rename must not be allowed to collide
  // with, since two clubs never share an exact name within one country.
  insertClub(conn, {
    id: RIVAL_ID,
    hashtag_tag_id: insertTag(conn, {
      tag_normalized: '#club_new_zealand_ac_rival', tag_display: '#club_new_zealand_ac_rival', standard_type: 'club',
    }),
    name: 'Wellington Footbag',
    city: 'Wellington',
    country: 'New Zealand',
  });
  // An archived club: the public listings drop it, and the record exists to
  // reach exactly the clubs those listings exclude.
  insertClub(conn, {
    id: GONE_ID,
    hashtag_tag_id: insertTag(conn, {
      tag_normalized: '#club_new_zealand_ac_archived', tag_display: '#club_new_zealand_ac_archived', standard_type: 'club',
    }),
    name: 'Dunedin Footbag',
    city: 'Dunedin',
    country: 'New Zealand',
    status: 'archived',
  });
  insertClubLeader(conn, { id: 'cl-test-ac-1', club_id: CLUB_ID, member_id: LEADER_ID });
  insertClubLeader(conn, { id: 'cl-test-ac-2', club_id: CLUB_ID, member_id: COLEAD_ID });

  createApp = await importApp();
});

afterAll(() => {
  conn.close();
  cleanupTestDb(dbPath);
});

describe('the club lookup reaches every club, not only the listed ones', () => {
  it('prompts before a search and finds a club by part of its name', async () => {
    const empty = await request(createApp()).get('/admin/clubs').set('Cookie', adminCookie());
    expect(empty.status).toBe(200);

    const found = await request(createApp())
      .get('/admin/clubs?q=aukland').set('Cookie', adminCookie());
    expect(found.status).toBe(200);
    expect(found.text).toContain('Aukland Footbag');
    expect(found.text).toContain(`/admin/clubs/${CLUB_ID}`);
  });

  it('finds a club by its hashtag written any of the three ways it appears', async () => {
    const withHash = await request(createApp())
      .get('/admin/clubs?q=%23club_new_zealand_ac_main').set('Cookie', adminCookie());
    const withPrefix = await request(createApp())
      .get('/admin/clubs?q=club_new_zealand_ac_main').set('Cookie', adminCookie());
    const bare = await request(createApp())
      .get('/admin/clubs?q=new_zealand_ac_main').set('Cookie', adminCookie());

    expect(withHash.text).toContain(`/admin/clubs/${CLUB_ID}`);
    expect(withPrefix.text).toContain(`/admin/clubs/${CLUB_ID}`);
    expect(bare.text).toContain(`/admin/clubs/${CLUB_ID}`);
  });

  it('reaches an archived club, which the public directory does not list', async () => {
    const res = await request(createApp())
      .get('/admin/clubs?q=dunedin').set('Cookie', adminCookie());
    expect(res.text).toContain('Dunedin Footbag');
    expect(res.text).toContain('Archived');
  });

  it('refuses a search too short to mean anything, rather than matching everything', async () => {
    const res = await request(createApp()).get('/admin/clubs?q=a').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('at least 2 characters');
    expect(res.text).not.toContain('Aukland Footbag');
  });
});

describe('the club record opens on what the club holds', () => {
  it('prefills every correctable field and names the co-leaders who will be told', async () => {
    const res = await request(createApp())
      .get(`/admin/clubs/${CLUB_ID}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('value="Aukland Footbag"');
    expect(res.text).toContain('value="Aukland"');
    expect(res.text).toContain('value="New Zealand"');
    // The platform owns the '#club_' and country in front, so only the part that moves is
    // offered for editing.
    expect(res.text).toContain('value="ac_main"');
    expect(res.text).toContain('Lea Leader');
    expect(res.text).toContain('Cal Colead');
  });

  // Defect caught: a club whose country was corrected keeps its old country in
  // the editable part, so saving it untouched names two countries.
  it('offers the part after the country, even when the hashtag opens with a former country', async () => {
    const id = insertClub(conn, {
      id: 'club-test-ac-moved-country',
      hashtag_tag_id: insertTag(conn, {
        tag_normalized: '#club_usa_ac_paris', tag_display: '#club_usa_ac_paris', standard_type: 'club',
      }),
      name: 'Ac Paris Footbag',
      city: 'Paris',
      country: 'France',
    });
    const res = await request(createApp()).get(`/admin/clubs/${id}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    const field = /<input[^>]*name="hashtag_slug"[^>]*>/.exec(res.text)?.[0];
    expect(field).toContain('value="ac_paris"');
    expect(res.text).toContain('<span class="hashtag-prefix">#club_france_</span>');
  });

  // Defect caught: the record of an archived club, which has no public page,
  // links to one that answers not found; or an inactive club, whose page still
  // opens, loses its link.
  it('links to the public page only when the club has one', async () => {
    insertClub(conn, {
      id: 'club-test-ac-inactive',
      hashtag_tag_id: insertTag(conn, {
        tag_normalized: '#club_new_zealand_ac_inactive', tag_display: '#club_new_zealand_ac_inactive', standard_type: 'club',
      }),
      name: 'Ac Inactive Footbag', city: 'Picton', country: 'New Zealand', status: 'inactive',
    });
    for (const [id, key, hasPage] of [
      [CLUB_ID, clubTag().slice(1), true],
      ['club-test-ac-inactive', 'club_new_zealand_ac_inactive', true],
      [GONE_ID, 'club_new_zealand_ac_archived', false],
    ] as const) {
      const publicPage = await request(createApp()).get(`/clubs/${key}`);
      expect(publicPage.status, id).toBe(hasPage ? 200 : 404);
      const record = await request(createApp()).get(`/admin/clubs/${id}`).set('Cookie', adminCookie());
      expect(record.status, id).toBe(200);
      expect(record.text.includes(`href="/clubs/${key}"`), id).toBe(hasPage);
      expect(record.text.includes('View the Public Club Page'), id).toBe(hasPage);
    }
  });

  it('is a 404 for a club id that resolves to nothing', async () => {
    const res = await request(createApp())
      .get('/admin/clubs/club-test-nobody').set('Cookie', adminCookie());
    expect(res.status).toBe(404);
  });

  // Defect caught: the refused form draws the record again, that fails too for
  // an unknown club, and the escaped error can end the whole server.
  it.each(['content', 'content/confirm', 'hashtag', 'hashtag/confirm'])(
    'answers 404 to a form the page never sends, for a club id that resolves to nothing: %s',
    async (action) => {
      const res = await request(createApp())
        .post(`/admin/clubs/club-test-nobody/${action}`)
        .set('Cookie', adminCookie())
        .type('form')
        .send('reason=a&reason=b');
      expect(res.status).toBe(404);
    },
  );
});

describe('the details preview writes nothing and reports what would move', () => {
  it('names each changed field with its value before and after', async () => {
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Auckland' }));

    expect(res.status).toBe(200);
    expect(res.text).toContain('City');
    expect(res.text).toContain('Aukland');
    expect(res.text).toContain('Auckland');
    expect(clubRow().city).toBe('Aukland');
    expect(auditRows('club.content_corrected')).toHaveLength(0);
  });

  it('says so plainly when the submission would change nothing', async () => {
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission());

    expect(res.status).toBe(200);
    expect(res.text).toContain('Nothing would change');
  });

  // Defect caught: a correction with no reason is turned back, or its preview
  // shows an empty reason line.
  it('previews a correction with no reason, leaving the reason line out', async () => {
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Auckland', reason: '   ' }));

    expect(res.status).toBe(200);
    expect(res.text).toContain(`action="/admin/clubs/${CLUB_ID}/content/confirm"`);
    expect(res.text).not.toContain('Reason:');
    expect(clubRow().city).toBe('Aukland');
  });

  it("holds the administrator to the co-leaders' own rules, not a looser set", async () => {
    const blank = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ name: '' }));
    expect(blank.status).toBe(422);
    expect(blank.text).toContain('Club name is required.');

    const collision = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ name: 'Wellington Footbag' }));
    expect(collision.status).toBe(422);
    expect(collision.text).toContain('already exists in New Zealand');
    expect(collision.text).toContain('View Wellington Footbag');
    expect(clubRow().name).toBe('Aukland Footbag');

    // A real state of the wrong country: told only to type a name such as the
    // one they typed, the administrator never learns the country decided it.
    const wrongCountry = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ country: 'Canada', region: 'Colorado' }));
    expect(wrongCountry.status).toBe(422);
    expect(wrongCountry.text).toContain(escapeHtml(
      "Enter the full state or province name for the club's country, such as Colorado for the USA or Ontario for Canada.",
    ));
  });

  // Defect caught: an administrator moves a club into a city that already has one
  // and is never told, so the correction itself creates the duplicate.
  it('names the club already in the corrected city before anything is saved', async () => {
    const tagId = insertTag(conn, {
      tag_normalized: '#club_new_zealand_nelson', tag_display: '#club_new_zealand_nelson', standard_type: 'club',
    });
    insertClub(conn, { hashtag_tag_id: tagId, name: 'Nelson Regulars', city: 'Nelson', country: 'New Zealand' });

    const moved = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`).set('Cookie', adminCookie()).type('form')
      .send(submission({ city: 'Nelson' }));
    expect(moved.status).toBe(200);
    expect(moved.text).toContain('href="/clubs/club_new_zealand_nelson"');

    const elsewhere = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`).set('Cookie', adminCookie()).type('form')
      .send(submission({ city: 'Auckland' }));
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.text).not.toContain('Nelson Regulars');
  });

  it('holds a corrected country to the country rule: an alias folds, a non-country is refused', async () => {
    // Broken, an administrator's typed country lands the club on a country
    // page of its own spelling, or a non-country becomes a country page.
    const sameCountry = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ country: 'Aotearoa' }));
    expect(sameCountry.status).toBe(200);
    expect(sameCountry.text).toContain('Nothing would change');

    const folded = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ country: 'uk' }));
    expect(folded.status).toBe(200);
    expect(folded.text).toContain('United Kingdom');

    const refused = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ country: 'Freedonia' }));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('Country must be one of the countries offered in the list');
    expect(clubRow().country).toBe('New Zealand');
  });
});

describe('the correction reason is optional, and cleaned before it is stored', () => {
  const CLEAN_ID = 'club-test-ac-clean';
  const CLEAN_LEADER_ID = 'ac_clean_leader';
  const NOTE_HEADING = "Administrator's note:";

  beforeAll(() => {
    insertClub(conn, {
      id: CLEAN_ID,
      hashtag_tag_id: insertTag(conn, {
        tag_normalized: '#club_new_zealand_ac_clean', tag_display: '#club_new_zealand_ac_clean', standard_type: 'club',
      }),
      name: 'Napier Footbag',
      description: 'The original description.',
      city: 'Napeir',
      region: null,
      country: 'New Zealand',
    });
    insertMember(conn, {
      id: CLEAN_LEADER_ID, slug: 'ac-clean-leader', display_name: 'Nia Leader',
      login_email: 'ac-clean-leader@example.com',
    });
    insertClubLeader(conn, { id: 'cl-test-ac-clean', club_id: CLEAN_ID, member_id: CLEAN_LEADER_ID });
  });

  // Defect caught: a reason that is only markup is stored as a blank one, or
  // mailed to the co-leaders as an empty note; or a real reason is stored in
  // the ledger and mailed with its markup and control characters.
  it('stores a markup-only reason as none, then records a real one cleaned', async () => {
    const confirm = (over: Record<string, string>) => request(createApp())
      .post(`/admin/clubs/${CLEAN_ID}/content/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ name: 'Napier Footbag', city: 'Napier', ...over }));

    expect((await confirm({ reason: '<b></b>' })).status).toBe(303);
    expect(clubRow(CLEAN_ID).city).toBe('Napier');
    expect(auditRows('club.content_corrected', CLEAN_ID).map((a) => a.reason_text)).toEqual([null]);
    const unexplained = noticesTo(CLEAN_LEADER_ID).map((n) => n.body_text);
    expect(unexplained).toHaveLength(1);
    expect(unexplained.filter((body) => body.includes(NOTE_HEADING))).toEqual([]);

    const done = await confirm({ description: 'A second look.', reason: 'Misspelled <b>city</b>\u0085 fixed' });
    expect(done.status).toBe(303);
    expect(auditRows('club.content_corrected', CLEAN_ID).filter((a) => a.reason_text === 'Misspelled city fixed'))
      .toHaveLength(1);
    expect(noticesTo(CLEAN_LEADER_ID).filter((n) => n.body_text.includes(`${NOTE_HEADING}\nMisspelled city fixed`)))
      .toHaveLength(1);
  });

  // Defect caught: a hashtag move with no reason is refused, or lands with a
  // blank reason in the ledger or an empty note in the co-leaders' email.
  it('moves a hashtag with no reason, storing none and mailing none', async () => {
    const move = (step: string) => request(createApp())
      .post(`/admin/clubs/${CLEAN_ID}/${step}`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'ac_clean_moved', reason: '' });

    const preview = await move('hashtag');
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Reason:');
    expect((await move('hashtag/confirm')).status).toBe(303);
    expect(clubTag(CLEAN_ID)).toBe('#club_new_zealand_ac_clean_moved');
    expect(auditRows('club.hashtag_corrected', CLEAN_ID).map((a) => a.reason_text)).toEqual([null]);
    const [auditId] = auditIds('club.hashtag_corrected', CLEAN_ID);
    const aboutTheMove = conn.prepare(
      'SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND idempotency_key = ?',
    ).all(CLEAN_LEADER_ID, `club_record_corrected:${auditId}:${CLEAN_LEADER_ID}`) as Array<{ body_text: string }>;
    expect(aboutTheMove).toHaveLength(1);
    expect(aboutTheMove.filter((n) => n.body_text.includes(NOTE_HEADING))).toEqual([]);
  });
});

describe('a correction to a club nobody leads', () => {
  // Defect caught: the administrator is told co-leaders were emailed when the
  // club has none, so nobody writes to the people the change affects.
  it('does not report telling co-leaders, where a led club does', async () => {
    const leaderId = insertMember(conn, {
      id: 'ac_told_leader', slug: 'ac-told-leader', display_name: 'Tola Leader',
      login_email: 'ac-told-leader@example.com',
    });
    const reported: Record<string, string> = {};
    for (const key of ['led', 'unled']) {
      const clubId = `club-test-ac-${key}`;
      insertClub(conn, { id: clubId, name: `Club ${key}`, city: 'Napir', region: null, country: 'New Zealand' });
      if (key === 'led') insertClubLeader(conn, { id: `cl-test-ac-${key}`, club_id: clubId, member_id: leaderId });
      const res = await request(createApp())
        .post(`/admin/clubs/${clubId}/content/confirm`)
        .set('Cookie', adminCookie())
        .type('form')
        .send(submission({ name: `Club ${key}`, city: 'Napier' }));
      expect(res.status).toBe(303);
      expect(clubRow(clubId).city).toBe('Napier');
      const flash = (res.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
      const shown = await request(createApp())
        .get(`/admin/clubs/${clubId}`).set('Cookie', `${adminCookie()}; ${flash}`);
      reported[key] = shown.text.match(/class="form-success-banner"[^>]*>([\s\S]*?)<\/div>/)?.[1]?.trim() ?? '';
    }
    expect(noticesTo(leaderId)).toHaveLength(1);
    expect(reported.led).toContain('co-leaders have been told');
    expect(reported.unled).not.toBe('');
    expect(reported.unled).not.toContain('have been told');
  });

  // Defect caught: either review page promises an email to the co-leaders of a
  // club that has none, or stops promising it where there is somebody to tell.
  it('promises the co-leaders an email on neither review page, where a led club gets it on both', async () => {
    const promise = escapeHtml("The club's co-leaders are emailed any reason you give.");
    const living = insertMember(conn, {
      id: 'ac_promised_leader', slug: 'ac-promised-leader', login_email: 'ac-promised-leader@example.com',
    });
    // Somebody who has died keeps their row, and is not told anything.
    const departed = insertMember(conn, {
      id: 'ac_departed_leader', slug: 'ac-departed-leader', login_email: 'ac-departed-leader@example.com', is_deceased: 1,
    });
    const leaders: Record<string, string | null> = { promised: living, vacant: null, departed };
    for (const [key, leaderId] of Object.entries(leaders)) {
      const clubId = `club-test-ac-${key}`;
      insertClub(conn, {
        id: clubId, name: `Club ${key}`, city: 'Timaru', country: 'New Zealand',
        hashtag_tag_id: insertTag(conn, {
          tag_normalized: `#club_new_zealand_ac_${key}`, tag_display: `#club_new_zealand_ac_${key}`, standard_type: 'club',
        }),
      });
      if (leaderId) insertClubLeader(conn, { id: `cl-test-ac-${key}`, club_id: clubId, member_id: leaderId });
      const review = (form: string, body: Record<string, string>) => request(createApp())
        .post(`/admin/clubs/${clubId}/${form}`).set('Cookie', adminCookie()).type('form').send(body);
      for (const page of [
        await review('content', submission({ name: `Club ${key}`, city: 'Gore' })),
        await review('hashtag', { hashtag_slug: `ac_${key}_moved`, reason: '' }),
      ]) {
        expect(page.status, key).toBe(200);
        expect(page.text, key).toContain('/confirm"');
        expect(page.text.includes(promise), key).toBe(key === 'promised');
      }
    }
  });
});

describe('a confirmed details correction', () => {
  it('writes the club, records who did it and why, and tells every co-leader', async () => {
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Auckland', description: 'A corrected description.' }));

    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(`/admin/clubs/${CLUB_ID}`);

    const row = clubRow();
    expect(row.city).toBe('Auckland');
    expect(row.description).toBe('A corrected description.');

    const audit = auditRows('club.content_corrected');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_type).toBe('admin');
    expect(audit[0]!.actor_member_id).toBe(ADMIN_ID);
    expect(audit[0]!.reason_text).toBe(submission().reason);
    expect(JSON.parse(audit[0]!.metadata_json).changes).toMatchObject({
      city:        { before: 'Aukland', after: 'Auckland' },
      description: { before: 'The original description.', after: 'A corrected description.' },
    });

    // Both co-leaders, because they are a flat equal set with no first among
    // them, so there is no co-leader the others would hear it from.
    expect(noticesTo(LEADER_ID)).toHaveLength(1);
    expect(noticesTo(COLEAD_ID)).toHaveLength(1);
    expect(noticesTo(LEADER_ID)[0]!.body_text).toContain("the club's city");
    expect(noticesTo(LEADER_ID)[0]!.body_text).toContain(submission().reason);
  });

  it('reports the correction on the record it returns to', async () => {
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({ city: 'Auckland', description: 'A corrected description.', country: 'Australia' }));
    const flash = (res.headers['set-cookie'] as unknown as string[])
      .map((c) => c.split(';')[0]).join('; ');

    const shown = await request(createApp())
      .get(`/admin/clubs/${CLUB_ID}`).set('Cookie', `${adminCookie()}; ${flash}`);
    expect(shown.status).toBe(200);
    expect(shown.text).toContain('have been corrected');
  });

  it('writes nothing at all when the submission moves nothing', async () => {
    const before = auditRows('club.content_corrected').length;
    const current = clubRow();

    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(submission({
        name: current.name, description: current.description, city: current.city,
        region: current.region ?? '', country: current.country,
      }));

    expect(res.status).toBe(303);
    expect(auditRows('club.content_corrected')).toHaveLength(before);
    expect(clubRow().version).toBe(current.version);
  });

  it('persists only the fields the form owns, whatever else is posted with them', async () => {
    const before = clubRow();
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/content/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        ...submission({ city: 'Tāmaki Makaurau', country: before.country, name: before.name, description: before.description }),
        status:  'archived',
        id:      'club-test-somewhere-else',
        version: '9999',
      });

    expect(res.status).toBe(303);
    const after = clubRow();
    expect(after.city).toBe('Tāmaki Makaurau');
    expect(after.status).toBe('active');
    expect(clubRow('club-test-somewhere-else')).toBeUndefined();
  });
});

describe("a co-leader's own edit is still their own act", () => {
  it('records the member action type with no reason, not the administrator one', async () => {
    const before = auditRows('club.content_corrected').length;
    const res = await request(createApp())
      .post('/clubs/club_new_zealand_ac_main/content/edit')
      .set('Cookie', leaderCookie())
      .type('form')
      .send({
        name: 'Aukland Footbag', description: 'Written by a leader.',
        city: clubRow().city, region: '', country: clubRow().country, external_url: '',
      });

    expect(res.status).toBe(303);
    const own = auditRows('club.content_edited');
    expect(own.length).toBeGreaterThan(0);
    expect(own[own.length - 1]!.actor_type).toBe('member');
    expect(own[own.length - 1]!.actor_member_id).toBe(LEADER_ID);
    expect(own[own.length - 1]!.reason_text).toBeNull();
    expect(auditRows('club.content_corrected')).toHaveLength(before);
  });
});

describe('the hashtag is the club address, so moving it is its own act', () => {
  // A correction above moved the club to another country. A hashtag always opens
  // with the club's own country, so the club goes home before its address moves.
  beforeAll(() => {
    conn.prepare("UPDATE clubs SET country = 'New Zealand' WHERE id = ?").run(CLUB_ID);
  });

  it('warns before it moves, and writes nothing at the preview', async () => {
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'auckland_footbag', reason: 'The city was misspelled in the address too.' });

    expect(res.status).toBe(200);
    expect(res.text).toContain('#club_new_zealand_ac_main');
    expect(res.text).toContain('#club_new_zealand_auckland_footbag');
    expect(res.text).toContain('cannot be undone');
    expect(clubTag()).toBe('#club_new_zealand_ac_main');

    // Broken, the form or its review page does not say that the club's page
    // moves with the hashtag, and the administrator breaks shared links unwarned.
    const moves = "The hashtag is also the address of the club's page, so the page moves with it "
      + 'and every photo already carrying the hashtag follows.';
    expect(res.text).toContain(escapeHtml(moves));
    const record = await request(createApp()).get(`/admin/clubs/${CLUB_ID}`).set('Cookie', adminCookie());
    expect(record.text).toContain(moves);
  });

  it('refuses a hashtag that is not one, and one another tag already holds', async () => {
    const bad = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'x', reason: 'Trying a single character.' });
    expect(bad.status).toBe(422);
    expect(bad.text).toContain(escapeHtml(sharedClubRefusal('x')));

    const taken = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'ac_rival', reason: "Trying another club's address." });
    expect(taken.status).toBe(422);
    expect(taken.text).toContain('already holds that hashtag');
    expect(clubTag()).toBe('#club_new_zealand_ac_main');
  });

  // Defect caught: the administrator's door judged a typed hashtag by a looser
  // rule than club creation, so letters with no a to z form got a generic
  // refusal instead of the reason, and a pasted #club_ was stored twice.
  it('holds a typed hashtag to the same rules club creation does', async () => {
    const cyrillic = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'Москва', reason: 'Trying a Cyrillic address.' });
    expect(cyrillic.status).toBe(422);
    expect(cyrillic.text).toContain(escapeHtml(sharedClubRefusal('Москва')));

    const pasted = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: '#club_new_zealand_auckland_kick', reason: 'Pasting the whole hashtag.' });
    expect(pasted.status).toBe(200);
    expect(pasted.text).toContain('#club_new_zealand_auckland_kick');
    expect(pasted.text).not.toContain('#club_club_');
    expect(clubTag()).toBe('#club_new_zealand_ac_main');
  });

  it('writes nothing when the submitted hashtag is the one already held', async () => {
    const preview = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'ac_main', reason: 'Re-confirming the address.' });
    expect(preview.text).toContain('Nothing would change');

    const confirmed = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'ac_main', reason: 'Re-confirming the address.' });
    expect(confirmed.status).toBe(303);
    expect(auditRows('club.hashtag_corrected')).toHaveLength(0);
  });

  it('moves the address, takes the public page with it, and tells the co-leaders', async () => {
    const reason = 'The city was misspelled in the address too.';
    const tagStamp = () => conn.prepare(
      'SELECT t.updated_by, t.version FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?',
    ).get(CLUB_ID) as { updated_by: string; version: number };
    const res = await request(createApp())
      .post(`/admin/clubs/${CLUB_ID}/hashtag/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: 'auckland_footbag', reason });

    expect(res.status).toBe(303);
    expect(clubTag()).toBe('#club_new_zealand_auckland_footbag');
    // The club's new tag row names the administrator who moved it.
    const stampAfter = tagStamp();
    expect(stampAfter.updated_by).toBe(ADMIN_ID);

    const audit = auditRows('club.hashtag_corrected');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_type).toBe('admin');
    expect(audit[0]!.reason_text).toBe(reason);
    expect(JSON.parse(audit[0]!.metadata_json)).toMatchObject({
      old_tag: '#club_new_zealand_ac_main', new_tag: '#club_new_zealand_auckland_footbag',
    });

    // The old address is dead and nothing redirects from it; the new one serves.
    const dead = await request(createApp()).get('/clubs/club_new_zealand_ac_main');
    expect(dead.status).toBe(404);
    const live = await request(createApp()).get('/clubs/club_new_zealand_auckland_footbag');
    expect(live.status).toBe(200);

    // Picked out by what it says rather than by position: outbox ids are random,
    // so "the last one" is not a thing a query can ask for.
    const aboutTheHashtag = noticesTo(LEADER_ID).filter((n) => n.body_text.includes('hashtag'));
    expect(aboutTheHashtag).toHaveLength(1);
    expect(aboutTheHashtag[0]!.body_text).toContain(reason);
  });
});

describe('a moved hashtag stays reserved, and what carried it follows the club', () => {
  const MOVER_ID = 'club-test-ac-mover';
  const LONG_ID = 'club-test-ac-long';
  const STATS_ID = 'club-test-ac-stats';
  const STATS_OLD_TAG_ID = 'tag-_club_new_zealand_ac_stats';
  // The media factory attaches a tag by this id, so the club's own tag uses it.
  const OLD_TAG_ID = 'tag-_club_new_zealand_ac_mover';

  function moveTo(clubId: string, slug: string) {
    return request(createApp())
      .post(`/admin/clubs/${clubId}/hashtag/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ hashtag_slug: slug, reason: 'Correcting the club address.' });
  }

  function editGalleryCriteria(galleryId: string, criteriaTags: string) {
    return request(createApp())
      .post(`/members/ac-admin/galleries/${galleryId}/edit`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Club Sessions', description: '', sortOrder: 'upload_desc', criteriaTags, excludeTags: '' });
  }

  beforeAll(() => {
    insertClub(conn, {
      id: MOVER_ID,
      hashtag_tag_id: insertTag(conn, {
        id: OLD_TAG_ID, tag_normalized: '#club_new_zealand_ac_mover', tag_display: '#club_new_zealand_ac_mover', standard_type: 'club',
      }),
      name: 'Mover Footbag',
      city: 'Hamilton',
      country: 'New Zealand',
    });
    insertClub(conn, {
      id: LONG_ID,
      hashtag_tag_id: insertTag(conn, {
        tag_normalized: '#club_new_zealand_ac_long', tag_display: '#club_new_zealand_ac_long', standard_type: 'club',
      }),
      name: 'Long Address Footbag',
      city: 'Napier',
      country: 'New Zealand',
    });
  });

  // Defect caught: a moved hashtag is freed for reuse, so a later club takes
  // the old address and inherits whatever still points at it; or the media and
  // galleries that carried it are stranded on a tag no club holds.
  it('carries media and gallery criteria to the new hashtag and keeps the old one from any other club', async () => {
    const mediaId = insertMediaItem(conn, { uploader_member_id: ADMIN_ID, tags: ['#club_new_zealand_ac_mover'] });
    const galleryId = insertMemberGallery(conn, { owner_member_id: ADMIN_ID, created_by: ADMIN_ID });
    insertGalleryCriterionTag(conn, galleryId, OLD_TAG_ID);

    const res = await moveTo(MOVER_ID, 'ac_mover_hamilton');
    expect(res.status).toBe(303);
    expect(clubTag(MOVER_ID)).toBe('#club_new_zealand_ac_mover_hamilton');

    const newTagId = (conn.prepare('SELECT hashtag_tag_id AS id FROM clubs WHERE id = ?').get(MOVER_ID) as { id: string }).id;
    expect(newTagId).not.toBe(OLD_TAG_ID);
    expect(conn.prepare('SELECT tag_id, tag_display FROM media_tags WHERE media_id = ?').all(mediaId))
      .toEqual([{ tag_id: newTagId, tag_display: '#club_new_zealand_ac_mover_hamilton' }]);
    expect(conn.prepare('SELECT tag_id FROM member_gallery_tags WHERE gallery_id = ?').all(galleryId))
      .toEqual([{ tag_id: newTagId }]);
    // The old row survives with its old value, which is what reserves it.
    expect(conn.prepare('SELECT tag_normalized FROM tags WHERE id = ?').get(OLD_TAG_ID))
      .toEqual({ tag_normalized: '#club_new_zealand_ac_mover' });

    const taken = await moveTo(RIVAL_ID, 'ac_mover');
    expect(taken.status).toBe(422);
    expect(taken.text).toContain('already holds that hashtag');
    expect(clubTag(RIVAL_ID)).toBe('#club_new_zealand_ac_rival');
  });

  // Defect caught: the usage counts stay on the old tag after a move, so until
  // the daily rebuild the tag lists show the dead hashtag and leave out the
  // club's new one; or a member can still type the old hashtag, and their media
  // lands on a tag no club holds and never reaches the club's gallery.
  it('moves the usage counts and stops anyone applying or being offered the old hashtag', async () => {
    insertClub(conn, {
      id: STATS_ID,
      hashtag_tag_id: insertTag(conn, {
        id: STATS_OLD_TAG_ID, tag_normalized: '#club_new_zealand_ac_stats', tag_display: '#club_new_zealand_ac_stats', standard_type: 'club',
      }),
      name: 'Stats Footbag',
      city: 'Nelson',
      country: 'New Zealand',
    });
    insertTagStat(conn, { tag_id: STATS_OLD_TAG_ID, usage_count: 7, distinct_member_count: 3 });

    const res = await moveTo(STATS_ID, 'ac_counted');
    expect(res.status).toBe(303);
    const newTagId = (conn.prepare('SELECT hashtag_tag_id AS id FROM clubs WHERE id = ?').get(STATS_ID) as { id: string }).id;
    expect(conn.prepare('SELECT tag_id, usage_count, distinct_member_count FROM tag_stats WHERE tag_id IN (?, ?)')
      .all(STATS_OLD_TAG_ID, newTagId))
      .toEqual([{ tag_id: newTagId, usage_count: 7, distinct_member_count: 3 }]);

    const suggested = await request(createApp()).get('/tags/suggest?q=club_new_zealand_ac_').set('Cookie', adminCookie());
    expect(suggested.status).toBe(200);
    expect(suggested.text).toContain('#club_new_zealand_ac_counted');
    expect(suggested.text).not.toContain('#club_new_zealand_ac_stats');

    const galleryId = insertMemberGallery(conn, { owner_member_id: ADMIN_ID, created_by: ADMIN_ID });
    const refused = await editGalleryCriteria(galleryId, '#club_new_zealand_ac_stats');
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('no longer available');
    expect(conn.prepare('SELECT COUNT(*) AS n FROM member_gallery_tags WHERE gallery_id = ?').get(galleryId))
      .toEqual({ n: 0 });

    // An archived club still holds its own hashtag, so it stays usable, and so
    // does the club's new one.
    const kept = await editGalleryCriteria(galleryId, '#club_new_zealand_ac_archived #club_new_zealand_ac_counted');
    expect(kept.status).toBe(303);
    const criteria = (conn.prepare(
      'SELECT t.tag_normalized FROM member_gallery_tags g JOIN tags t ON t.id = g.tag_id WHERE g.gallery_id = ?',
    ).all(galleryId) as Array<{ tag_normalized: string }>).map((r) => r.tag_normalized);
    expect(criteria).toEqual(expect.arrayContaining(['#club_new_zealand_ac_archived', '#club_new_zealand_ac_counted']));
    expect(criteria).not.toContain('#club_new_zealand_ac_stats');
  });

  // Defect caught: an admin moves a club to a hashtag longer than club
  // creation allows. The limit is 100 characters including the prefix and
  // the country, so for New Zealand an 82-character slug is the longest that
  // lands and 83 is refused.
  it('holds the new hashtag to the 100-character limit creation holds it to', async () => {
    const tooLong = await moveTo(LONG_ID, 'a'.repeat(83));
    expect(tooLong.status).toBe(422);
    expect(tooLong.text).toContain('it must be 100 characters or fewer');
    expect(clubTag(LONG_ID)).toBe('#club_new_zealand_ac_long');

    const longest = await moveTo(LONG_ID, 'b'.repeat(82));
    expect(longest.status).toBe(303);
    expect(clubTag(LONG_ID)).toBe(`#club_new_zealand_${'b'.repeat(82)}`);
  });
});

describe('each correction notice is keyed on the correction it reports', () => {
  // Defect caught: a notice keyed on the send time mails a co-leader twice when
  // the same correction's send is retried, while a key naming only the club and
  // leader collapses a second correction onto the first so it is never told.
  it('every co-leader holds one notice per correction, keyed on its audit row', () => {
    const corrections = [
      ...auditIds('club.content_corrected'),
      ...auditIds('club.hashtag_corrected'),
    ];
    // Three details corrections and one hashtag move were confirmed above.
    expect(corrections).toHaveLength(4);
    for (const leader of [LEADER_ID, COLEAD_ID]) {
      expect(noticeKeysTo(leader).sort(), leader).toEqual(
        corrections.map((id) => `club_record_corrected:${id}:${leader}`).sort(),
      );
    }
  });
});

describe('a multi-line description resubmitted unchanged changes nothing', () => {
  // A browser sends a textarea's line breaks as CRLF whatever value it was
  // given, while the database holds LF. Without normalisation the two never
  // match, so an administrator previewing a correction they have not written is
  // told the description changed, confirming it writes an audit row claiming a
  // change no reader can see, and the refusal below can never fire. The text
  // here carries real line breaks for that reason: a single-line description
  // cannot express the defect at all.
  const MULTILINE = 'The first line of it.\nThe second line of it.\nAnd a third.';

  const rivalForm = (description: string): Record<string, string> => ({
    name:         'Wellington Footbag',
    description,
    city:         'Wellington',
    region:       '',
    country:      'New Zealand',
    external_url: '',
    reason:       'Setting up the line-ending case.',
  });

  it('accepts the description with the line breaks a browser would send', async () => {
    const res = await request(createApp())
      .post(`/admin/clubs/${RIVAL_ID}/content/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(rivalForm(MULTILINE));
    expect(res.status).toBe(303);
    expect(clubRow(RIVAL_ID).description).toBe(MULTILINE);
  });

  it('reports no change when the same text comes back with CRLF line breaks', async () => {
    const asBrowserSends = MULTILINE.replace(/\n/g, '\r\n');
    const preview = await request(createApp())
      .post(`/admin/clubs/${RIVAL_ID}/content`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(rivalForm(asBrowserSends));

    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Nothing would change');
  });

  it('writes no audit row and leaves the stored text alone on that resubmission', async () => {
    const before = auditRows('club.content_corrected', RIVAL_ID).length;
    const res = await request(createApp())
      .post(`/admin/clubs/${RIVAL_ID}/content/confirm`)
      .set('Cookie', adminCookie())
      .type('form')
      .send(rivalForm(MULTILINE.replace(/\n/g, '\r\n')));

    expect(res.status).toBe(303);
    expect(auditRows('club.content_corrected', RIVAL_ID)).toHaveLength(before);
    // Stored exactly as it went in: normalisation collapses CRLF, it does not
    // strip the line breaks themselves.
    expect(clubRow(RIVAL_ID).description).toBe(MULTILINE);
  });
});
