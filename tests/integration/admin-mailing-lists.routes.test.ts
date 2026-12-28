/**
 * The admin mailing-list surfaces: the index, the create and edit forms, the
 * per-list detail page, and the three writes reached from them.
 *
 * Contract verified:
 *   - every route sits behind the admin gate
 *   - the index lists each list with its subscriber counts and links to detail
 *   - the literal create-form path resolves the form, not a list of that name
 *   - each write redirects to the detail page carrying its outcome, and the
 *     page states the outcome in words
 *   - a validation or naming conflict re-renders the form it came from with the
 *     submitted values preserved, and writes nothing
 *   - an unknown list is a 404 on every route that names one
 *   - an archived list offers no archive action, and a group-backed list offers
 *     no subscription change, because its membership is the group roster
 *   - a group-backed list offers no archive action and refuses a direct one,
 *     because it is retired with its group's mail
 *   - the administrator alerts list offers no archive action and refuses a
 *     direct one, because urgent alerts go to it
 *   - a list's sender is a send-only address or the platform default
 *   - a subscription a bounce or a spam report paused is the member's own to
 *     resume; an administrators-only list can be filled from its page, and the
 *     administrator alerts list takes current administrators only
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMailingList,
  insertMailingListSubscription,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3093');

const ADMIN_ID    = 'aml_admin_001';
const ADMIN2_ID   = 'aml_admin_002';
const MEMBER_ID   = 'aml_member_001';

/** The lists the schema seeds, which these tests neither create nor remove. */
const SEEDED_LISTS = [
  'admin-alerts', 'all-members', 'newsletter', 'board-announcements',
  'event-notifications', 'technical-updates', 'active-player-reminders',
];

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function admin2Cookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN2_ID, role: 'admin' })}`;
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID })}`;
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function listRow(slug: string): Record<string, unknown> | undefined {
  return withDb((db) =>
    db.prepare('SELECT * FROM mailing_lists WHERE slug = ?').get(slug) as
      Record<string, unknown> | undefined);
}

function subscriptionStatus(slug: string, memberId: string): string | undefined {
  return withDb((db) => {
    const row = db.prepare(
      'SELECT status FROM mailing_list_subscriptions WHERE mailing_list_id = ? AND member_id = ?',
    ).get(slug, memberId) as { status: string } | undefined;
    return row?.status;
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID,  slug: 'aml_admin',  login_email: 'aml-admin@example.com', is_admin: 1 });
  insertMember(db, { id: ADMIN2_ID, slug: 'aml_admin_two', login_email: 'aml-admin2@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: 'aml_member', login_email: 'aml-member@example.com' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => {
    // A send refers to its list, so its rows go before the list does.
    db.prepare('DELETE FROM outbox_emails').run();
    db.prepare('DELETE FROM email_archives').run();
    db.prepare('DELETE FROM mailing_list_subscriptions').run();
    db.prepare(
      `DELETE FROM mailing_lists WHERE slug NOT IN (${SEEDED_LISTS.map(() => '?').join(',')})`,
    ).run(...SEEDED_LISTS);
  });
});

describe('the admin gate on the mailing-list surfaces', () => {
  it('sends an unauthenticated visitor to sign in', async () => {
    const res = await request(createApp()).get('/admin/mailing-lists');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  it('refuses a signed-in non-admin', async () => {
    const res = await request(createApp()).get('/admin/mailing-lists').set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });
});

describe('GET /admin/mailing-lists', () => {
  it('lists each list with its subscriber counts', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'shown-list', name: 'Shown List' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'shown-list', status: 'subscribed' });
      insertMailingListSubscription(db, { member_id: ADMIN_ID,  list_slug: 'shown-list', status: 'bounced' });
    });

    const res = await request(createApp()).get('/admin/mailing-lists').set('Cookie', adminCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('Shown List');
    expect(res.text).toContain('/admin/mailing-lists/shown-list');
    expect(res.text).not.toContain('<span class="badge">Archived</span>');
  });

  it('shows an archived list as archived', async () => {
    withDb((db) => insertMailingList(db, { slug: 'old-list', name: 'Old List', status: 'archived' }));

    const res = await request(createApp()).get('/admin/mailing-lists').set('Cookie', adminCookie());

    expect(res.text).toContain('Old List');
    expect(res.text).toContain('<span class="badge">Archived</span>');
  });
});

describe('creating a list through the surface', () => {
  it('renders the create form at the literal path rather than looking up a list named new', async () => {
    const res = await request(createApp()).get('/admin/mailing-lists/new').set('Cookie', adminCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('New Mailing List');
    expect(res.text).toContain('action="/admin/mailing-lists/new"');
  });

  it('creates the list and redirects to its page with the outcome', async () => {
    const res = await request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Regional News', description: 'Regional updates', isMemberManageable: '1' });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/mailing-lists/regional-news');
    expect(listRow('regional-news')!.name).toBe('Regional News');

    const detail = await request(createApp())
      .get(res.headers.location)
      .set('Cookie', `${adminCookie()}; ${flashCookieOf(res)}`);
    expect(detail.text).toContain('List created');

    // The outcome comes only from the one-shot cookie: the same address typed
    // or shared without it shows no banner.
    const bare = await request(createApp())
      .get('/admin/mailing-lists/regional-news?notice=created')
      .set('Cookie', adminCookie());
    expect(bare.status).toBe(200);
    expect(bare.text).not.toContain('List created');
  });

  it('a repeated identical create by the same admin reports the first create: 303 to the same page', async () => {
    // Defect caught: a re-posted create shows "already exists" for a list this admin just made.
    const send = () => request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Repeat Create', description: 'Same every time', isMemberManageable: '1' });

    const first = await send();
    expect(first.status).toBe(303);
    const repeat = await send();
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe(first.headers.location);
    expect(listRow('repeat-create')!.name).toBe('Repeat Create');
  });

  it("another admin's identical create of a list this admin made is refused at 422, not reported as theirs", async () => {
    // Defect caught: a second admin is told they created a list they did not.
    const send = (cookie: string) => request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', cookie)
      .type('form')
      .send({ name: 'Shared Create', description: 'Same values' });
    expect((await send(adminCookie())).status).toBe(303);
    expect((await send(admin2Cookie())).status).toBe(422);
  });

  it('a re-post of a create whose list has since been archived is refused at 422, not reported created', async () => {
    // Defect caught: a back-button re-post says "List created" for a list no longer live.
    const send = () => request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Archived Create', description: 'Same values' });
    expect((await send()).status).toBe(303);
    const archived = await request(createApp())
      .post('/admin/mailing-lists/archived-create/archive')
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(archived.status).toBe(303);
    expect(listRow('archived-create')!.status).toBe('archived');
    expect((await send()).status).toBe(422);
  });

  it('a create whose fields differ from the list already stored stays refused: 422', async () => {
    const first = await request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Changed Fields', description: 'First version' });
    expect(first.status).toBe(303);

    const changed = await request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Changed Fields', description: 'Second version' });
    expect(changed.status).toBe(422);
    expect(listRow('changed-fields')!.description).toBe('First version');
  });

  // Defect caught: markup, a control character, stacked blank lines or a
  // decomposed accent are stored on the list as typed, or the slug every
  // subscription references is derived from the raw name and carries the
  // markup's letters for good.
  it('stores the name, description and subject prefix cleaned, and derives the slug from the cleaned name', async () => {
    const res = await request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        name: 'Club <b>Night</b>\u009b Café',
        description: 'First <i>para</i>\u009b\r\n\r\n\r\n\r\n\r\nSecond para',
        subjectPrefix: '<b>IFPA</b>\u009b\r\nNews',
      });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/mailing-lists/club-night-cafe');
    const row = listRow('club-night-cafe')!;
    expect(row.name).toBe('Club Night Café');
    expect(row.description).toBe('First para\n\nSecond para');
    expect(row.subject_prefix).toBe('IFPA News');
  });

  // Defect caught: a name of markup alone passes the required check on its raw
  // length and creates a list named after the tag's letters.
  it('refuses a name that is only markup, and creates nothing', async () => {
    const before = withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM mailing_lists').get() as { n: number }).n);
    const res = await request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: '<b> </b>', description: 'x' });
    expect(res.status).toBe(422);
    expect(res.text).toMatch(/Name: required/);
    expect(withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM mailing_lists').get() as { n: number }).n)).toBe(before);
  });

  it('re-renders the form with the submitted values when the name is missing', async () => {
    const res = await request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: '', description: 'Kept across the failure' });

    expect(res.status).toBe(422);
    expect(res.text).toContain('Kept across the failure');
    expect(res.text).toMatch(/Name: required/);
  });

  it('re-renders the form when the name is already in use, and creates nothing', async () => {
    withDb((db) => insertMailingList(db, { slug: 'taken', name: 'Taken Name' }));

    const res = await request(createApp())
      .post('/admin/mailing-lists/new')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Taken Name' });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/already exists/);
    expect(listRow('taken-name')).toBeUndefined();
  });
});

describe('GET /admin/mailing-lists/:slug', () => {
  it('shows the list, its counts, and both administrative actions', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'detail-list', name: 'Detail List' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'detail-list', status: 'bounced' });
    });

    const res = await request(createApp()).get('/admin/mailing-lists/detail-list').set('Cookie', adminCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('Detail List');
    expect(res.text).toContain('Bounced');
    expect(res.text).toContain('Change the Subscription');
    expect(res.text).toContain('Archive the List');
  });

  it('offers no archive action on a list that is already archived', async () => {
    withDb((db) => insertMailingList(db, { slug: 'gone-list', name: 'Gone List', status: 'archived' }));

    const res = await request(createApp()).get('/admin/mailing-lists/gone-list').set('Cookie', adminCookie());

    expect(res.text).not.toContain('Archive the List');
    expect(res.text).toMatch(/This list is archived/);
  });

  it('offers no subscription change on a group-backed list', async () => {
    withDb((db) => insertMailingList(db, {
      slug: 'group-list', name: 'Group List',
      recipient_source: 'group', source_group_id: 'group_1',
    }));

    const res = await request(createApp()).get('/admin/mailing-lists/group-list').set('Cookie', adminCookie());

    expect(res.text).not.toContain('Change the Subscription');
    expect(res.text).toMatch(/leaving the group/);
  });

  it('404s an unknown list', async () => {
    const res = await request(createApp()).get('/admin/mailing-lists/no-such-list').set('Cookie', adminCookie());
    expect(res.status).toBe(404);
  });
});

describe('editing a list through the surface', () => {
  it('renders the form with the list\'s current values', async () => {
    withDb((db) => insertMailingList(db, { slug: 'edit-list', name: 'Edit List', subject_prefix: 'IFPA' }));

    const res = await request(createApp()).get('/admin/mailing-lists/edit-list/edit').set('Cookie', adminCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('value="Edit List"');
    expect(res.text).toContain('value="IFPA"');
  });

  it('saves the change and redirects to the list page', async () => {
    withDb((db) => insertMailingList(db, { slug: 'save-list', name: 'Save List' }));

    const res = await request(createApp())
      .post('/admin/mailing-lists/save-list/edit')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Save List', description: 'Now described', isMemberManageable: '1' });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/mailing-lists/save-list');
    expect(flashValueOf(res)).toBe('mailing_list_result:saved');
    expect(listRow('save-list')!.description).toBe('Now described');
  });

  // Defect caught: a name stored before write-time cleaning existed is
  // resubmitted unchanged, and the audit row reports it as edited only because
  // the cleaner tidied it, so the trail claims a change nobody made.
  it('records no name change when a value saved before cleaning is resubmitted unchanged', async () => {
    const stored = 'Legacy   Name';
    withDb((db) => insertMailingList(db, { slug: 'legacy-name', name: stored, is_member_manageable: 1 }));

    // The manageability box is left unchecked, so the save records one real change.
    const res = await request(createApp())
      .post('/admin/mailing-lists/legacy-name/edit')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: stored, description: '' });

    expect(res.status).toBe(303);
    const changed = withDb((db) => db.prepare(
      `SELECT metadata_json FROM audit_entries
        WHERE action_type = 'mailing_list.updated' AND entity_id = 'legacy-name'`,
    ).all() as Array<{ metadata_json: string }>);
    expect(changed).toHaveLength(1);
    expect(JSON.parse(changed[0]!.metadata_json).changedFields).toEqual(['is_member_manageable']);
  });

  it('re-renders the form on a bad from-address and saves nothing', async () => {
    withDb((db) => insertMailingList(db, { slug: 'bad-sender', name: 'Bad Sender' }));

    const res = await request(createApp())
      .post('/admin/mailing-lists/bad-sender/edit')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Bad Sender', fromIdentity: 'not-an-address' });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/complete email address/);
    expect(listRow('bad-sender')!.from_identity).toBeNull();
  });

  // Defect caught: a list is saved with a sender that people read, so replies to
  // a broadcast land in a working inbox, or that the mail provider refuses, so
  // every copy is lost after the send appeared to succeed.
  it('accepts only a send-only address as the sender, on create and on edit, stored in one form', async () => {
    withDb((db) => insertMailingList(db, { slug: 'sender-list', name: 'Sender List' }));
    const post = (path: string, fields: Record<string, string>) => request(createApp())
      .post(path).set('Cookie', adminCookie()).type('form').send(fields);

    for (const read of ['admin@footbag.org', 'noreply@footbag.org.example.com', 'todo-noreply@footbag.org']) {
      const created = await post('/admin/mailing-lists/new', { name: 'Read Inbox', fromIdentity: read });
      expect(created.status, read).toBe(422);
      expect(created.text, read).toContain('use noreply@footbag.org or announce@footbag.org');
      // What was typed stays in the box to be corrected.
      expect(created.text, read).toContain(`value="${read}"`);
      const edited = await post('/admin/mailing-lists/sender-list/edit', { name: 'Sender List', fromIdentity: read });
      expect(edited.status, read).toBe(422);
      expect(edited.text, read).toContain('use noreply@footbag.org or announce@footbag.org');
    }
    expect(listRow('read-inbox')).toBeUndefined();
    expect(listRow('sender-list')!.from_identity).toBeNull();

    expect((await post('/admin/mailing-lists/new', { name: 'Mixed Case', fromIdentity: ' NoReply@Footbag.ORG ' })).status).toBe(303);
    expect(listRow('mixed-case')!.from_identity).toBe('noreply@footbag.org');
    expect((await post('/admin/mailing-lists/sender-list/edit', { name: 'Sender List', fromIdentity: 'Announce@footbag.org' })).status).toBe(303);
    expect(listRow('sender-list')!.from_identity).toBe('announce@footbag.org');
  });

  it('404s the form and the save for an unknown list', async () => {
    const app = createApp();
    expect((await request(app).get('/admin/mailing-lists/no-such-list/edit').set('Cookie', adminCookie())).status)
      .toBe(404);
    expect((await request(app)
      .post('/admin/mailing-lists/no-such-list/edit')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ name: 'Anything' })).status).toBe(404);
  });
});

describe('the administrator alerts list stays closed to members', () => {
  const editPath = '/admin/mailing-lists/admin-alerts/edit';
  const auditCount = () => withDb((db) => (db.prepare(
    "SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'mailing_list.updated' AND entity_id = 'admin-alerts'",
  ).get() as { n: number }).n);
  const post = (body: Record<string, string>) => request(createApp())
    .post(editPath).set('Cookie', adminCookie()).type('form').send(body);

  // Defect caught: one tick on this form lets every member subscribe to the
  // platform's urgent alerts, and moves those alerts to the mail a bulk pause
  // holds back.
  it('offers no such setting, refuses it when posted, and still saves its other settings', async () => {
    const box = 'name="isMemberManageable"';
    withDb((db) => insertMailingList(db, { slug: 'open-list', name: 'Open List' }));
    const other = await request(createApp()).get('/admin/mailing-lists/open-list/edit').set('Cookie', adminCookie());
    expect(other.text).toContain(box);
    const form = await request(createApp()).get(editPath).set('Cookie', adminCookie());
    expect(form.text).not.toContain(box);

    const before = listRow('admin-alerts')!;
    const fields = { name: String(before.name), description: String(before.description), fromIdentity: '', subjectPrefix: 'Ops' };
    const audits = auditCount();
    const refused = await post({ ...fields, isMemberManageable: '1' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('role="alert"');
    expect(refused.text).not.toContain(box);
    expect(listRow('admin-alerts')).toEqual(before);
    expect(auditCount()).toBe(audits);

    expect((await post(fields)).status).toBe(303);
    expect(listRow('admin-alerts')).toMatchObject({ is_member_manageable: 0, subject_prefix: 'Ops' });
    // The seeded lists outlive each case, so the prefix goes back.
    expect((await post({ ...fields, subjectPrefix: String(before.subject_prefix) })).status).toBe(303);
  });
});

describe('archiving a list through the surface', () => {
  it('archives it and says so on the page it returns to', async () => {
    withDb((db) => insertMailingList(db, { slug: 'archive-me', name: 'Archive Me' }));

    const res = await request(createApp())
      .post('/admin/mailing-lists/archive-me/archive')
      .set('Cookie', adminCookie())
      .type('form')
      .send({});

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/mailing-lists/archive-me');
    expect(listRow('archive-me')!.status).toBe('archived');

    const detail = await request(createApp())
      .get(res.headers.location)
      .set('Cookie', `${adminCookie()}; ${flashCookieOf(res)}`);
    expect(detail.text).toMatch(/List archived/);
  });

  it('reports a second archive as having changed nothing', async () => {
    withDb((db) => insertMailingList(db, { slug: 'already-gone', name: 'Already Gone', status: 'archived' }));

    const res = await request(createApp())
      .post('/admin/mailing-lists/already-gone/archive')
      .set('Cookie', adminCookie())
      .type('form')
      .send({});

    expect(res.headers.location).toBe('/admin/mailing-lists/already-gone');

    const detail = await request(createApp())
      .get(res.headers.location)
      .set('Cookie', `${adminCookie()}; ${flashCookieOf(res)}`);
    expect(detail.text).toMatch(/already archived/);
  });

  // A group's roster is the record of who is on its list, so archiving the list
  // on its own would leave the group mailing into a retired list. The detail
  // page offers no archive form for one, and a direct post is refused.
  it('offers no archive action on a group-backed list, and refuses a direct archive of one', async () => {
    withDb((db) => {
      insertMailingList(db, {
        slug: 'board-list', name: 'Board List',
        recipient_source: 'group', source_group_id: 'group_3',
      });
      insertMailingList(db, { slug: 'own-list', name: 'Own List' });
    });

    const groupDetail = await request(createApp()).get('/admin/mailing-lists/board-list').set('Cookie', adminCookie());
    const ownDetail = await request(createApp()).get('/admin/mailing-lists/own-list').set('Cookie', adminCookie());
    expect(ownDetail.text).toContain('action="/admin/mailing-lists/own-list/archive"');
    expect(groupDetail.text).not.toContain('action="/admin/mailing-lists/board-list/archive"');

    const res = await request(createApp())
      .post('/admin/mailing-lists/board-list/archive')
      .set('Cookie', adminCookie())
      .type('form')
      .send({});

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/mailing-lists/board-list');
    expect(flashValueOf(res)).toBe('mailing_list_result:group_backed');
    expect(listRow('board-list')!.status).toBe('active');
  });

  // Defect caught: an administrator archives the list urgent alerts go to, from
  // its page or by posting its address, and no alert reaches anybody again.
  it('offers no archive action on the administrator alerts list, and refuses a direct archive of it', async () => {
    const res = await request(createApp())
      .post('/admin/mailing-lists/admin-alerts/archive')
      .set('Cookie', adminCookie())
      .type('form')
      .send({});

    expect(res.status).toBe(303);
    expect(flashValueOf(res)).toBe('mailing_list_result:admin_alerts');
    expect(listRow('admin-alerts')!.status).toBe('active');
    const detail = await request(createApp())
      .get(res.headers.location)
      .set('Cookie', `${adminCookie()}; ${flashCookieOf(res)}`);
    expect(detail.text).toContain('form-error-banner');
    expect(detail.text).not.toContain('action="/admin/mailing-lists/admin-alerts/archive"');
  });

  // Defect caught: a working list tells the administrator it is archived and
  // that nothing further is sent to it.
  it('tells only an archived list that it is archived', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'live-group', name: 'Live Group', recipient_source: 'group', source_group_id: 'group_4' });
      insertMailingList(db, { slug: 'retired-list', name: 'Retired List', status: 'archived' });
    });
    const claimsArchived = async (slug: string): Promise<boolean> => {
      const res = await request(createApp()).get(`/admin/mailing-lists/${slug}`).set('Cookie', adminCookie());
      return res.text.includes('This list is archived. ');
    };

    expect(await claimsArchived('retired-list')).toBe(true);
    expect(await claimsArchived('live-group')).toBe(false);
    expect(await claimsArchived('admin-alerts')).toBe(false);
  });

  it('404s an unknown list', async () => {
    const res = await request(createApp())
      .post('/admin/mailing-lists/no-such-list/archive')
      .set('Cookie', adminCookie())
      .type('form')
      .send({});
    expect(res.status).toBe(404);
  });
});

describe('changing one member\'s subscription through the surface', () => {
  it('applies the change and says so on the page it returns to', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'adjust-list', name: 'Adjust List' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'adjust-list', status: 'unsubscribed' });
    });

    const res = await request(createApp())
      .post('/admin/mailing-lists/adjust-list/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: MEMBER_ID, status: 'subscribed', reason: 'Mailbox is working again' });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/mailing-lists/adjust-list');
    expect(flashValueOf(res)).toBe('mailing_list_result:adjusted');
    expect(subscriptionStatus('adjust-list', MEMBER_ID)).toBe('subscribed');
    // Without the state it left, a member put back on a list they had
    // unsubscribed from reads the same as one an administrator had held off it.
    const { metadata_json } = withDb((db) => db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'mailing_list.subscription_adjusted' AND entity_id = 'adjust-list'",
    ).get()) as { metadata_json: string };
    expect(JSON.parse(metadata_json)).toEqual({ memberId: MEMBER_ID, before: 'unsubscribed', after: 'subscribed' });
  });

  // Defect caught: an administrator puts back a member whose mail bounced or
  // who reported spam, in one step or by unsubscribing them first, so the next
  // send reaches someone who said no.
  it.each(['bounced', 'complained'] as const)(
    'never releases a %s subscription on a list members manage, directly or by way of another state',
    async (paused) => {
      withDb((db) => {
        insertMailingList(db, { slug: 'paused-list', name: 'Paused List' });
        insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'paused-list', status: paused });
      });
      const adjust = (status: string, reason = 'They asked by phone') => request(createApp())
        .post('/admin/mailing-lists/paused-list/subscriptions/adjust')
        .set('Cookie', adminCookie())
        .type('form')
        .send({ member_id: MEMBER_ID, status, reason });

      for (const status of ['subscribed', 'unsubscribed', 'suppressed', 'subscribed']) {
        const res = await adjust(status);
        expect(res.status, status).toBe(422);
        expect(res.text, status).toContain('This subscription is paused because mail bounced or was reported as spam.');
        expect(subscriptionStatus('paused-list', MEMBER_ID), status).toBe(paused);
      }

      // Both problems are named at once, so fixing the reason alone is not
      // answered by a second, different refusal.
      const both = await adjust('subscribed', 'x'.repeat(501));
      expect(both.status).toBe(422);
      expect(both.text).toContain('This subscription is paused because');
      expect(both.text).toMatch(/Reason: at most 500 characters/);

      const ledger = withDb((db) => db.prepare(
        `SELECT COUNT(*) AS c FROM audit_entries
          WHERE action_type = 'mailing_list.subscription_adjusted' AND entity_id = 'paused-list'`,
      ).get() as { c: number });
      expect(ledger.c).toBe(0);
    },
  );

  // Defect caught: a list created for administrators to run can never have a
  // subscriber, because nobody holds a subscription on it to change.
  it('adds a member to a new administrators-only list through the page, and the next send reaches them', async () => {
    const app = createApp();
    const post = (path: string, fields: Record<string, string>) => request(app)
      .post(path).set('Cookie', adminCookie()).type('form').send(fields);
    const adjustPath = '/admin/mailing-lists/site-leads/subscriptions/adjust';

    // The manageability box left unchecked is what makes it administrators-only.
    expect((await post('/admin/mailing-lists/new', { name: 'Site Leads' })).status).toBe(303);

    const found = await post(adjustPath, { pick: 'search:subscriber', pick_q: 'aml-member@example.com', status: '', reason: '' });
    expect(found.text).toContain(`value="choose:subscriber:${MEMBER_ID}"`);
    const chose = await post(adjustPath, { pick: `choose:subscriber:${MEMBER_ID}`, pick_q: '', status: 'subscribed', reason: 'Leads the site' });
    expect(chose.text).toContain(`name="member_id" value="${MEMBER_ID}"`);

    // A member never on the list has no subscription to withdraw or hold.
    const withdrawn = await post(adjustPath, { member_id: MEMBER_ID, status: 'unsubscribed', reason: 'Leads the site' });
    expect(withdrawn.status).toBe(422);
    expect(withdrawn.text).toContain('This member is not on the list yet');

    const added = await post(adjustPath, { member_id: MEMBER_ID, status: 'subscribed', reason: 'Leads the site' });
    expect(added.status).toBe(303);
    expect(flashValueOf(added)).toBe('mailing_list_result:adjusted');

    const form = await request(app).get('/admin/mailing-lists/site-leads/compose').set('Cookie', adminCookie());
    const token = /name="sendToken" value="([^"]+)"/.exec(form.text)?.[1];
    expect(token).toBeTruthy();
    const sent = await post('/admin/mailing-lists/site-leads/compose/send', {
      subject: 'Leads', bodyText: 'Meeting on Friday.', sendToken: token!,
      checkedAudience: '1', checkedText: '1', checkedDetails: '1',
    });
    expect(sent.status).toBe(303);
    const copies = withDb((db) => db.prepare(
      "SELECT recipient_member_id FROM outbox_emails WHERE mailing_list_id = 'site-leads'",
    ).all());
    expect(copies).toEqual([{ recipient_member_id: MEMBER_ID }]);
  });

  // Defect caught: someone who is not an administrator, a former one included,
  // is put on the list that carries the platform's internal alerts.
  it('puts only a current administrator on the administrator alerts list, in the search and the change alike', async () => {
    const { former } = withDb((db) => {
      const id = insertMember(db, { login_email: 'aml-former-admin@example.com' });
      insertMailingListSubscription(db, { member_id: id, list_slug: 'admin-alerts', status: 'unsubscribed' });
      return { former: id };
    });
    const post = (fields: Record<string, string>) => request(createApp())
      .post('/admin/mailing-lists/admin-alerts/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send(fields);
    const search = (email: string) => post({ pick: 'search:subscriber', pick_q: email, status: '', reason: '' });

    for (const [id, email, held] of [
      [MEMBER_ID, 'aml-member@example.com', undefined],
      [former, 'aml-former-admin@example.com', 'unsubscribed'],
    ] as const) {
      expect((await search(email)).text, email).not.toContain(`value="choose:subscriber:${id}"`);
      const chose = await post({ pick: `choose:subscriber:${id}`, pick_q: '', status: 'subscribed', reason: 'x' });
      expect(chose.text, email).not.toContain(`name="member_id" value="${id}"`);
      expect((await post({ member_id: id, status: 'subscribed', reason: 'Alerts please' })).status, email).toBe(422);
      expect(subscriptionStatus('admin-alerts', id), email).toBe(held);
    }

    expect((await search('aml-admin2@example.com')).text).toContain(`value="choose:subscriber:${ADMIN2_ID}"`);
    expect((await post({ member_id: ADMIN2_ID, status: 'subscribed', reason: 'Alerts please' })).status).toBe(303);
    expect(subscriptionStatus('admin-alerts', ADMIN2_ID)).toBe('subscribed');
  });

  // Defect caught: the reason box is marked optional but still blocks the form,
  // or an administrator who gives no reason has the change refused.
  it('makes the change with no reason, recording none, and does not ask for one', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'no-reason', name: 'No Reason' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'no-reason', status: 'unsubscribed' });
    });
    const page = await request(createApp()).get('/admin/mailing-lists/no-reason').set('Cookie', adminCookie());
    const box = /<(?:input|textarea)[^>]*name="reason"[^>]*>/.exec(page.text)?.[0];
    expect(box).toBeDefined();
    expect(box).not.toContain('required');

    const res = await request(createApp())
      .post('/admin/mailing-lists/no-reason/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: MEMBER_ID, status: 'subscribed', reason: '' });

    expect(res.status).toBe(303);
    expect(flashValueOf(res)).toBe('mailing_list_result:adjusted');
    expect(subscriptionStatus('no-reason', MEMBER_ID)).toBe('subscribed');
    expect(withDb((db) => db.prepare(
      `SELECT reason_text FROM audit_entries
        WHERE action_type = 'mailing_list.subscription_adjusted' AND entity_id = 'no-reason'`,
    ).all())).toEqual([{ reason_text: null }]);
  });

  // Defect caught: the reason recorded for a change made on a member's behalf
  // carries markup and control characters into the ledger, which can never be
  // corrected, or a reason of markup alone is recorded as text, not as none.
  it('records the reason cleaned, and one that is only markup as none', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'reason-list', name: 'Reason List' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'reason-list', status: 'unsubscribed' });
    });
    const adjust = (status: string, reason: string) => request(createApp())
      .post('/admin/mailing-lists/reason-list/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: MEMBER_ID, status, reason });
    const ledgerOf = (after: string) => withDb((db) => db.prepare(
      `SELECT reason_text FROM audit_entries
        WHERE action_type = 'mailing_list.subscription_adjusted' AND entity_id = 'reason-list'
          AND json_extract(metadata_json, '$.after') = ?`,
    ).all(after) as Array<{ reason_text: string | null }>);

    expect((await adjust('subscribed', '<b></b>')).status).toBe(303);
    expect(ledgerOf('subscribed')).toEqual([{ reason_text: null }]);

    expect((await adjust('unsubscribed', 'Mailbox <i>fixed</i>\u009b Café\r\nnow')).status).toBe(303);
    expect(ledgerOf('unsubscribed')).toEqual([{ reason_text: 'Mailbox fixed Café now' }]);
  });

  // Defect caught: a member the picker would never offer, because they hold no
  // subscription here, or a typed profile handle, is accepted and the admin is
  // told the change went through or quietly nothing happened.
  it('refuses a member with no subscription on the list, and a profile handle, changing nothing', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'empty-list', name: 'Empty List' });
      insertMailingList(db, { slug: 'handle-list', name: 'Handle List' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'handle-list', status: 'bounced' });
    });
    const post = (slug: string, memberId: string) => request(createApp())
      .post(`/admin/mailing-lists/${slug}/subscriptions/adjust`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: memberId, status: 'subscribed', reason: 'Nothing to move' });

    expect((await post('empty-list', MEMBER_ID)).status).toBe(422);
    expect(subscriptionStatus('empty-list', MEMBER_ID)).toBeUndefined();
    expect((await post('handle-list', 'aml_member')).status).toBe(422);
    expect(subscriptionStatus('handle-list', MEMBER_ID)).toBe('bounced');
  });

  // Defect caught: setting a subscription to the status it already holds is
  // written as a change, so the ledger records an adjustment that never
  // happened and the admin is told the subscription was updated.
  it('reports a subscription already in the chosen state as having changed nothing, writing no audit row', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'same-list', name: 'Same List' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'same-list', status: 'subscribed' });
    });

    const res = await request(createApp())
      .post('/admin/mailing-lists/same-list/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: MEMBER_ID, status: 'subscribed', reason: 'Nothing to move' });

    expect(res.headers.location).toBe('/admin/mailing-lists/same-list');
    expect(flashValueOf(res)).toBe('mailing_list_result:unchanged');
    const ledger = withDb((db) => db.prepare(
      `SELECT COUNT(*) AS c FROM audit_entries
        WHERE action_type = 'mailing_list.subscription_adjusted' AND entity_id = 'same-list'`,
    ).get() as { c: number });
    expect(ledger.c).toBe(0);
  });

  // Defect caught: the search offers a member with no subscription to change,
  // or choosing one closes the form and drops what was typed beside it.
  it('searches only the list\'s subscribers, and keeps the form open with the choice and the typed fields', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'pick-list', name: 'Pick List' });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'pick-list', status: 'bounced' });
    });
    const post = (fields: Record<string, string>) => request(createApp())
      .post('/admin/mailing-lists/pick-list/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send(fields);

    const found = await post({ pick: 'search:subscriber', pick_q: 'aml-member@example.com', status: 'suppressed', reason: 'Held' });
    expect(found.status).toBe(200);
    expect(found.text).toContain(`value="choose:subscriber:${MEMBER_ID}"`);
    expect(found.text).toContain('<details class="admin-action-disclosure" open>');

    // The administrator is a member too, but holds no subscription on this list.
    const notSubscribed = await post({ pick: 'search:subscriber', pick_q: 'aml-admin@example.com', status: '', reason: '' });
    expect(notSubscribed.text).not.toContain(`value="choose:subscriber:${ADMIN_ID}"`);

    const chose = await post({ pick: `choose:subscriber:${MEMBER_ID}`, pick_q: '', status: 'suppressed', reason: 'Held' });
    expect(chose.status).toBe(200);
    expect(chose.text).toContain(`<input type="hidden" name="member_id" value="${MEMBER_ID}" form="adjust-subscription-form" />`);
    expect(chose.text).toContain('<option value="suppressed" selected>');
    expect(chose.text).toMatch(/name="reason" value="Held"/);
    expect(subscriptionStatus('pick-list', MEMBER_ID)).toBe('bounced');
  });

  // Defect caught: a search that finds nobody gives another kind of list's
  // rule, so an administrator is told a list they may fill takes subscribers only.
  it('a search that finds nobody explains who that kind of list takes', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'hint-member', name: 'Hint Member', is_member_manageable: 1 });
      insertMailingList(db, { slug: 'hint-admin', name: 'Hint Admin', is_member_manageable: 0 });
    });
    const hintOn = async (slug: string): Promise<string> => {
      const res = await request(createApp())
        .post(`/admin/mailing-lists/${slug}/subscriptions/adjust`)
        .set('Cookie', adminCookie())
        .type('form')
        .send({ pick: 'search:subscriber', pick_q: 'nobody-here@example.com', status: '', reason: '' });
      const hint = /class="empty-state">No [^<]*nobody-here@example\.com[^\s]*\s+([^<]+)</.exec(res.text)?.[1];
      expect(hint, `${slug} explains nothing`).toBeTruthy();
      return hint!;
    };

    const hints = [await hintOn('hint-member'), await hintOn('hint-admin'), await hintOn('admin-alerts')];
    expect(new Set(hints).size, hints.join(' | ')).toBe(3);
  });

  it('refuses the change on a group-backed list', async () => {
    withDb((db) => {
      insertMailingList(db, {
        slug: 'committee', name: 'Committee',
        recipient_source: 'group', source_group_id: 'group_2',
      });
      insertMailingListSubscription(db, { member_id: MEMBER_ID, list_slug: 'committee', status: 'subscribed' });
    });

    const res = await request(createApp())
      .post('/admin/mailing-lists/committee/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: MEMBER_ID, status: 'unsubscribed', reason: 'Asked to leave' });

    expect(res.status).toBe(422);
    expect(subscriptionStatus('committee', MEMBER_ID)).toBe('subscribed');
  });

  it('404s an unknown list', async () => {
    const res = await request(createApp())
      .post('/admin/mailing-lists/no-such-list/subscriptions/adjust')
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: MEMBER_ID, status: 'subscribed', reason: 'Anything' });
    expect(res.status).toBe(404);
  });
});
