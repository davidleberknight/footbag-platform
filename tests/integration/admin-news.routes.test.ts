/**
 * The administrators' news desk: GET /admin/news, the write form at
 * /admin/news/new, one item's page at /admin/news/:newsId with its edit,
 * hide and restore controls, and the permanent delete behind its confirm page.
 *
 * An administrator lists every item whatever its state, writes a News item
 * after previewing it, edits a News item, the entity it links to included (an
 * automatic one records the administrator who changes its body), never edits a
 * Community post, hides an item and restores
 * it, and deletes one permanently. Hiding or deleting a member's post needs a
 * reason, which the member is emailed; on any other item it is optional. Every act writes one audit
 * row; an edit records each changed value before and after.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { newsItemPath } from '../fixtures/newsItemPath';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createTestSessionJwt,
  insertClub,
  insertEvent,
  insertMember,
  insertMemberAnnouncement,
  insertNewsItem,
  insertTag,
  insertWorkQueueItem,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7404');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-00000000nw01';
const MEMBER_ID = 'bbbbbbbb-0000-0000-0000-00000000nw02';
const AUTHOR_ID = 'bbbbbbbb-0000-0000-0000-00000000nw03';

const CLUB_TAG = '#club_news_desk_portland';
const EVENT_TAG = '#event_2027_news_desk_jam';
let clubId: string;
let eventId: string;

const admin = () => `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
const member = () => `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID, role: 'member' })}`;

async function get(path: string, cookie?: string) {
  const req = request(await createApp()).get(path);
  if (cookie) req.set('Cookie', cookie);
  return req;
}
async function post(path: string, cookie: string | undefined, body: Record<string, string>) {
  const req = request(await createApp()).post(path).type('form').send(body);
  if (cookie) req.set('Cookie', cookie);
  return req;
}

interface NewsRow {
  news_type: string; title: string; body: string; published_at: string; is_public: number;
  entity_type: string | null; entity_id: string | null; author_member_id: string | null; version: number;
}
function newsRow(id: string): NewsRow | undefined {
  return db.prepare(
    `SELECT news_type, title, body, published_at, is_public, entity_type, entity_id, author_member_id, version
     FROM news_items WHERE id = ?`,
  ).get(id) as NewsRow | undefined;
}
function audits(id: string, actionType: string) {
  return db.prepare(
    'SELECT actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_type = ? AND entity_id = ? AND action_type = ?',
  ).all('news_item', id, actionType) as { actor_member_id: string; reason_text: string | null; metadata_json: string }[];
}
function noticesTo(memberId: string, templateKey: string): number {
  return (db.prepare(
    'SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id = ? AND template_key = ?',
  ).get(memberId, templateKey) as { n: number }).n;
}
function newsIdFrom(location: string): string {
  const m = /^\/admin\/news\/(news_[0-9a-f]+)$/.exec(location);
  if (!m) throw new Error(`not an item page: ${location}`);
  return m[1];
}

const validBody = (overrides: Record<string, string> = {}) => ({
  title: 'Board meeting minutes are out',
  body: 'The board met on **Sunday**.',
  hashtag: '',
  publishedAt: '',
  step: 'save',
  ...overrides,
});

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID, slug: 'nw_admin', display_name: 'News Admin', login_email: 'nw-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: 'nw_member', display_name: 'News Member', login_email: 'nw-member@example.com' });
  insertMember(db, { id: AUTHOR_ID, slug: 'nw_author', display_name: 'Post Author', login_email: 'nw-author@example.com' });

  const clubTagId = insertTag(db, { standard_type: 'club', tag_normalized: CLUB_TAG, tag_display: CLUB_TAG });
  clubId = insertClub(db, { hashtag_tag_id: clubTagId, name: 'Portland Kickers' });
  const eventTagId = insertTag(db, { tag_normalized: EVENT_TAG, tag_display: EVENT_TAG });
  eventId = insertEvent(db, { hashtag_tag_id: eventTagId, title: 'News Desk Jam', start_date: '2027-02-05', end_date: '2027-02-06' });

  // Old filler, so the list runs to a second page.
  for (let i = 0; i < 52; i += 1) {
    insertNewsItem(db, { id: `news_filler_${String(i).padStart(2, '0')}`, title: `Filler ${i}`, published_at: '2001-01-01T00:00:00.000Z' });
  }

  createApp = await importApp();
});

afterAll(() => { db.close(); cleanupTestDb(dbPath); });

describe('GET /admin/news', () => {
  it('refuses a member who is not an administrator', async () => {
    const res = await get('/admin/news', member());
    expect(res.status).toBe(403);
  });

  it('lists every item newest first with its state and where it came from', async () => {
    insertNewsItem(db, { id: 'news_list_auto', news_type: 'event_published', title: 'List Automatic', entity_type: 'event', entity_id: eventId, published_at: '2026-03-01T00:00:00.000Z' });
    insertNewsItem(db, { id: 'news_list_hidden', title: 'List Hidden', is_public: 0, published_at: '2026-02-01T00:00:00.000Z', author_member_id: ADMIN_ID });
    insertNewsItem(db, { id: 'news_list_future', news_type: 'community_post', title: 'List Scheduled', author_member_id: AUTHOR_ID, published_at: '2099-01-01T00:00:00.000Z' });

    const res = await get('/admin/news', admin());
    expect(res.status).toBe(200);
    const rowOf = (href: string) => {
      const m = new RegExp(`<tr>(?:(?!</tr>).)*href="${href}"(?:(?!</tr>).)*</tr>`, 's').exec(res.text);
      if (!m) throw new Error(`no row for ${href}`);
      return m[0];
    };
    // A hidden or future item missing from the list would leave it unreachable to moderate.
    expect(rowOf('/admin/news/news_list_auto')).toMatch(/<td>Public<\/td>\s*<td>Automatic<\/td>/);
    expect(rowOf('/admin/news/news_list_hidden')).toMatch(/<td>Hidden<\/td>\s*<td>Administrator<\/td>/);
    expect(rowOf('/admin/news/news_list_future')).toMatch(/<td>Community<\/td>\s*<td>Scheduled<\/td>\s*<td>Member<\/td>/);
    // ordering-is-the-contract: the newest publication comes first.
    expect(res.text.indexOf('news_list_future')).toBeLessThan(res.text.indexOf('news_list_auto'));
    expect(res.text.indexOf('news_list_auto')).toBeLessThan(res.text.indexOf('news_list_hidden'));
    expect(res.text).toContain('Page 1 of 2');
  });

  // Defect caught: an item visitors cannot see, because its event is not
  // public, reads as public to the administrator who has to act on it.
  it('says an item is not shown while its event is not public, in the list and on its page', async () => {
    const NOT_SHOWN = 'Not shown: its event is not public';
    const eventIn = (status: 'draft' | 'pending_approval' | 'reg_open' | 'closed' | 'completed' | 'canceled') => {
      const tag = `#event_2027_state_${status}`;
      return insertEvent(db, {
        hashtag_tag_id: insertTag(db, { tag_normalized: tag, tag_display: tag }), status, title: `State ${status}`,
        start_date: '2027-03-05', end_date: '2027-03-06',
      });
    };
    const events = {
      draft: eventIn('draft'), pending: eventIn('pending_approval'), open: eventIn('reg_open'),
      closed: eventIn('closed'), completed: eventIn('completed'), canceled: eventIn('canceled'),
    };
    const past = '2026-04-01T00:00:00.000Z';
    const about = (entityId: string) => ({ entity_type: 'event', entity_id: entityId, published_at: past });
    const cases: Array<[id: string, item: Parameters<typeof insertNewsItem>[1], state: string]> = [
      ['draft', about(events.draft), NOT_SHOWN],
      ['pending', about(events.pending), NOT_SHOWN],
      ['canceled', about(events.canceled), NOT_SHOWN],
      ['canceled_opening', { ...about(events.canceled), news_type: 'event_published' }, NOT_SHOWN],
      ['cancellation', { ...about(events.canceled), news_type: 'event_canceled' }, 'Public'],
      // Linked elsewhere by an administrator, a cancellation follows that event.
      ['cancellation_of_draft', { ...about(events.draft), news_type: 'event_canceled' }, NOT_SHOWN],
      ['open', about(events.open), 'Public'],
      ['closed', about(events.closed), 'Public'],
      ['completed', about(events.completed), 'Public'],
      ['club', { entity_type: 'club', entity_id: clubId, published_at: past }, 'Public'],
      ['unlinked', { published_at: past }, 'Public'],
      ['blog', { news_type: 'blog_post', author_member_id: AUTHOR_ID, published_at: past }, 'Public'],
      ['hidden', { ...about(events.draft), is_public: 0 }, 'Hidden'],
      ['scheduled', { ...about(events.draft), published_at: '2099-01-02T00:00:00.000Z' }, 'Scheduled'],
    ];
    for (const [id, item] of cases) insertNewsItem(db, { ...item, id: `news_state_${id}`, title: `State item ${id}` });

    const list = (await get('/admin/news', admin())).text;
    for (const [id, , state] of cases) {
      const row = list.split('<tr>').find((r) => r.includes(`href="/admin/news/news_state_${id}"`)) ?? '';
      const cells = [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((m) => m[1].trim());
      expect(cells.filter((c) => ['Public', 'Hidden', 'Scheduled', NOT_SHOWN].includes(c)), id).toEqual([state]);
      const facts = [...(await get(`/admin/news/news_state_${id}`, admin())).text.matchAll(/<span>(.*?)<\/span>/g)].map((m) => m[1]);
      expect(facts.filter((c) => ['Public', 'Hidden', 'Scheduled', NOT_SHOWN].includes(c)), id).toEqual([state]);
      // What visitors meet agrees with the label. A blog post has its own pages.
      if (id === 'blog') continue;
      const address = newsItemPath(db, `news_state_${id}`);
      expect((await get(address)).status, id).toBe(state === 'Public' ? 200 : 404);
    }
  });

  it('pages the older items and answers not found past the last page', async () => {
    const second = await get('/admin/news?page=2', admin());
    expect(second.status).toBe(200);
    expect(second.text).toContain('Page 2 of 2');
    expect(second.text).toContain('/admin/news/news_filler_00');
    const past = await get('/admin/news?page=9', admin());
    expect(past.status).toBe(404);
  });
});

describe('writing a News item', () => {
  it('previews the rendered item and saves nothing', async () => {
    const before = (db.prepare('SELECT COUNT(*) AS n FROM news_items').get() as { n: number }).n;
    const res = await post('/admin/news', admin(), validBody({ step: 'preview', title: 'Preview Only Title' }));
    expect(res.status).toBe(200);
    // The preview is the Markdown rendered, so the admin sees what visitors will.
    expect(res.text).toMatch(/id="admin-news-preview"[\s\S]*<strong>Sunday<\/strong>/);
    expect(res.text).toContain('value="Preview Only Title"');
    expect((db.prepare('SELECT COUNT(*) AS n FROM news_items').get() as { n: number }).n).toBe(before);
  });

  // Defect caught: a wrong hashtag goes unnoticed until the item is public,
  // because the preview leaves out the event or club the item's page links to;
  // or the preview offers a link the item's page never shows.
  it('previews the link to the event or club the item\'s page will show, and no other', async () => {
    const canceledTag = '#event_2027_news_desk_off';
    insertEvent(db, {
      hashtag_tag_id: insertTag(db, { tag_normalized: canceledTag, tag_display: canceledTag }), status: 'canceled',
    });
    const closedTag = '#club_news_desk_closed';
    insertClub(db, {
      hashtag_tag_id: insertTag(db, { standard_type: 'club', tag_normalized: closedTag, tag_display: closedTag }), status: 'archived',
    });
    const linkIn = (html: string) => {
      if (!html.includes('id="admin-news-preview"')) throw new Error('no preview on the page');
      return /<a [^>]*id="admin-news-preview-link"[^>]*href="([^"]*)"/.exec(html)?.[1] ?? null;
    };
    const preview = async (path: string, hashtag: string) =>
      linkIn((await post(path, admin(), validBody({ step: 'preview', hashtag }))).text);

    expect(await preview('/admin/news', EVENT_TAG)).toBe('/events/event_2027_news_desk_jam');
    expect(await preview('/admin/news', 'club_news_desk_portland')).toBe('/clubs/club_news_desk_portland');
    expect(await preview('/admin/news', '')).toBeNull();
    expect(await preview('/admin/news', canceledTag)).toBeNull();
    expect(await preview('/admin/news', closedTag)).toBeNull();

    // An edit previews what its form names: the stored link, then a changed one.
    const id = insertNewsItem(db, { title: 'Linked already', entity_type: 'event', entity_id: eventId, author_member_id: ADMIN_ID });
    expect(await preview(`/admin/news/${id}`, EVENT_TAG)).toBe('/events/event_2027_news_desk_jam');
    expect(await preview(`/admin/news/${id}`, CLUB_TAG)).toBe('/clubs/club_news_desk_portland');
  });

  it('saves a News item linked to a club by its hashtag, with its administrator as author', async () => {
    const res = await post('/admin/news', admin(), validBody({ title: 'Kickers open a new park session', hashtag: 'club_news_desk_portland' }));
    expect(res.status).toBe(303);
    const id = newsIdFrom(res.headers.location);
    expect(newsRow(id)).toMatchObject({
      news_type: 'announcement', title: 'Kickers open a new park session', is_public: 1,
      entity_type: 'club', entity_id: clubId, author_member_id: ADMIN_ID,
    });
    const created = audits(id, 'news.item.created');
    expect(created).toHaveLength(1);
    expect(created[0].actor_member_id).toBe(ADMIN_ID);

    // The public page links to the club it is about.
    const page = await get(newsItemPath(db, id));
    expect(page.status).toBe(200);
    expect(page.text).toMatch(/id="news-club-link" href="\/clubs\/club_news_desk_portland"/);
  });

  it('refuses a missing title and an unknown hashtag, keeps the typing, and saves once corrected', async () => {
    const res = await post('/admin/news', admin(), validBody({ title: '', hashtag: '#no_such_thing', body: 'Kept as typed.' }));
    expect(res.status).toBe(422);
    expect(res.text).toMatch(/<textarea id="news-body" name="body"[^>]*>Kept as typed\.<\/textarea>/);
    expect(res.text.match(/class="form-field-error"/g)).toHaveLength(2);
    expect(res.text).toContain('value="#no_such_thing"');

    const fixed = await post('/admin/news', admin(), validBody({ title: 'Corrected', hashtag: EVENT_TAG, body: 'Kept as typed.' }));
    expect(fixed.status).toBe(303);
    expect(newsRow(newsIdFrom(fixed.headers.location))).toMatchObject({ entity_type: 'event', entity_id: eventId });
  });

  it('reads a publish time with no zone as UTC and keeps a future item off the public pages', async () => {
    const res = await post('/admin/news', admin(), validBody({ title: 'Scheduled post', publishedAt: '2099-01-02 03:04' }));
    expect(res.status).toBe(303);
    const id = newsIdFrom(res.headers.location);
    // A zone shift here would publish the item hours early or late.
    expect(newsRow(id)!.published_at).toBe('2099-01-02T03:04:00.000Z');
    expect((await get(newsItemPath(db, id))).status).toBe(404);
  });
});

describe('editing an item', () => {
  it('saves a changed News item and records each changed value before and after', async () => {
    const id = insertNewsItem(db, { title: 'Old headline', body: 'Same body.', author_member_id: ADMIN_ID, published_at: '2026-05-01T10:00:00.000Z' });
    const res = await post(`/admin/news/${id}`, admin(), validBody({ title: 'New headline', body: 'Same body.', publishedAt: '2026-05-01 10:00' }));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/admin/news/${id}`);
    expect(newsRow(id)).toMatchObject({ title: 'New headline', version: 2 });
    const updated = audits(id, 'news.item.updated');
    expect(updated).toHaveLength(1);
    expect(JSON.parse(updated[0].metadata_json).changes).toEqual({ title: { before: 'Old headline', after: 'New headline' } });

    // Saving the same values again changes nothing and records nothing.
    await post(`/admin/news/${id}`, admin(), validBody({ title: 'New headline', body: 'Same body.', publishedAt: '2026-05-01 10:00' }));
    expect(audits(id, 'news.item.updated')).toHaveLength(1);
    expect(newsRow(id)!.version).toBe(2);
  });

  // Defect caught: correcting a headline moves the item within its minute, so
  // it changes places in the feed with one published seconds from it; or a time
  // the administrator did change is not taken.
  it('keeps the stored second when the form comes back with the time it showed, and takes a new time', async () => {
    const id = insertNewsItem(db, { title: 'Seconds matter', body: 'Body.', author_member_id: ADMIN_ID, published_at: '2026-05-04T10:20:41.318Z' });
    const shown = /<input[^>]*name="publishedAt"[^>]*value="([^"]*)"/.exec((await get(`/admin/news/${id}`, admin())).text)?.[1] ?? '';
    expect(shown).not.toBe('');
    expect((await post(`/admin/news/${id}`, admin(), validBody({ title: 'Seconds mattered', body: 'Body.', publishedAt: shown }))).status).toBe(303);
    expect(newsRow(id)).toMatchObject({ title: 'Seconds mattered', published_at: '2026-05-04T10:20:41.318Z' });
    expect(JSON.parse(audits(id, 'news.item.updated')[0].metadata_json).changes)
      .toEqual({ title: { before: 'Seconds matter', after: 'Seconds mattered' } });

    expect((await post(`/admin/news/${id}`, admin(), validBody({ title: 'Seconds mattered', body: 'Body.', publishedAt: '2026-05-04 10:21' }))).status).toBe(303);
    expect(newsRow(id)!.published_at).toBe('2026-05-04T10:21:00.000Z');
  });

  // Defect caught: correcting a headline breaks every link already shared.
  it('keeps the address of an item that has been public when its title changes', async () => {
    const id = insertNewsItem(db, { title: 'Shared headline', body: 'Body.', author_member_id: ADMIN_ID, published_at: '2026-05-02T10:00:00.000Z' });
    const before = newsItemPath(db, id);
    await post(`/admin/news/${id}`, admin(), validBody({ title: 'Corrected headline', body: 'Body.', publishedAt: '2026-05-02 10:00' }));
    expect(newsRow(id)!.title).toBe('Corrected headline');
    expect(newsItemPath(db, id)).toBe(before);
    expect((await get(before)).status).toBe(200);
  });

  // Defect caught: a scheduled item collides with itself and gains a number, or
  // goes public under a title it no longer has.
  it('lets a scheduled item follow its title, and keeps its address when only the body changes', async () => {
    const created = await post('/admin/news', admin(), validBody({ title: 'Address to come', publishedAt: '2099-02-03 04:05' }));
    const id = newsIdFrom(created.headers.location);
    expect(newsItemPath(db, id)).toBe('/news/2099_02_03_address_to_come');
    await post(`/admin/news/${id}`, admin(), validBody({ title: 'Address to come', body: 'A new body.', publishedAt: '2099-02-03 04:05' }));
    expect(newsRow(id)!.body).toBe('A new body.');
    expect(newsItemPath(db, id)).toBe('/news/2099_02_03_address_to_come');
    await post(`/admin/news/${id}`, admin(), validBody({ title: 'A later title', body: 'A new body.', publishedAt: '2099-02-03 04:05' }));
    expect(newsItemPath(db, id)).toBe('/news/2099_02_03_a_later_title');
  });

  // Defect caught: a published item is put off to a later time and retitled while
  // it waits, and every link shared while it was public stops working. The later
  // time may be another day, or later the same day, where the address still
  // carries the item's own date.
  it('keeps the address of an item that was public, then rescheduled, then retitled', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-10T09:00:00.000Z') });
    try {
      for (const [later, slug] of [['2026-05-12 20:00', 'shared_then_moved_a_day'], ['2026-05-10 20:00', 'shared_then_moved_an_hour']]) {
        const title = slug.replace(/_/g, ' ');
        const created = await post('/admin/news', admin(), validBody({ title, publishedAt: '2026-05-10 08:00' }));
        const id = newsIdFrom(created.headers.location);
        const shared = newsItemPath(db, id);
        expect(shared).toBe(`/news/2026_05_10_${slug}`);
        expect((await get(shared)).status).toBe(200);

        await post(`/admin/news/${id}`, admin(), validBody({ title, publishedAt: later }));
        expect((await get(shared)).status, later).toBe(404);
        await post(`/admin/news/${id}`, admin(), validBody({ title: `${title} retitled`, publishedAt: later }));
        expect(newsRow(id)!.title).toBe(`${title} retitled`);
        expect(newsItemPath(db, id), later).toBe(shared);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // Defect caught: an item never public yet keeps the address of a date it no
  // longer has, because being rescheduled is taken for having been public.
  it('lets an item rescheduled before it was ever public follow its new date and title', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-10T09:00:00.000Z') });
    try {
      const created = await post('/admin/news', admin(), validBody({ title: 'Never yet seen', publishedAt: '2026-05-10 18:00' }));
      const id = newsIdFrom(created.headers.location);
      await post(`/admin/news/${id}`, admin(), validBody({ title: 'Never yet seen', publishedAt: '2026-05-10 20:00' }));
      await post(`/admin/news/${id}`, admin(), validBody({ title: 'Still unseen', publishedAt: '2026-05-10 20:00' }));
      expect(newsItemPath(db, id)).toBe('/news/2026_05_10_still_unseen');
      await post(`/admin/news/${id}`, admin(), validBody({ title: 'Still unseen', publishedAt: '2026-05-13 20:00' }));
      expect(newsItemPath(db, id)).toBe('/news/2026_05_13_still_unseen');
    } finally {
      vi.useRealTimers();
    }
  });

  // Defect caught: an administrator cannot correct what an automatic item links
  // to, or correcting it breaks its shared address or forgets which event it was
  // created for.
  it('moves an automatic item to the event or club its form names, and refuses an unknown one', async () => {
    const tagId = insertTag(db, { tag_normalized: '#event_2027_news_desk_open', tag_display: '#event_2027_news_desk_open' });
    const ownEvent = insertEvent(db, { hashtag_tag_id: tagId, title: 'News Desk Open', start_date: '2027-03-05', end_date: '2027-03-06' });
    const id = insertNewsItem(db, {
      news_type: 'event_published', title: 'New event: 東京オープン', body: 'Body.', entity_type: 'event', entity_id: ownEvent,
      published_at: '2026-05-03T10:00:00.000Z',
    });
    const address = newsItemPath(db, id);
    const sourceOf = () => db.prepare('SELECT source_entity_id FROM news_items WHERE id = ?').pluck().get(id);
    const field = /<input[^>]*id="news-hashtag"[^>]*>/.exec((await get(`/admin/news/${id}`, admin())).text)?.[0] ?? '';
    expect(field).toContain('name="hashtag"');
    expect(field).toContain('value="#event_2027_news_desk_open"');
    expect(field).not.toContain('readonly');

    const fields = { title: 'New event: 東京オープン', body: 'Body.', publishedAt: '2026-05-03 10:00' };
    const refused = await post(`/admin/news/${id}`, admin(), validBody({ ...fields, hashtag: '#no_such_thing' }));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('value="#no_such_thing"');
    expect(newsRow(id)).toMatchObject({ entity_type: 'event', entity_id: ownEvent });

    expect((await post(`/admin/news/${id}`, admin(), validBody({ ...fields, hashtag: EVENT_TAG }))).status).toBe(303);
    expect(newsRow(id)).toMatchObject({ title: fields.title, entity_type: 'event', entity_id: eventId });
    expect(sourceOf()).toBe(ownEvent);
    expect(newsItemPath(db, id)).toBe(address);
    expect((await get(address)).text).toContain(`id="news-event-link" href="/events/${EVENT_TAG.slice(1)}"`);
    expect(JSON.parse(audits(id, 'news.item.updated')[0].metadata_json).changes)
      .toEqual({ entityId: { before: ownEvent, after: eventId } });

    expect((await post(`/admin/news/${id}`, admin(), validBody({ ...fields, hashtag: CLUB_TAG }))).status).toBe(303);
    expect(newsRow(id)).toMatchObject({ entity_type: 'club', entity_id: clubId });
    expect(sourceOf()).toBe(ownEvent);
  });

  // Defect caught: correcting a headline silently cuts an item off from what it
  // is about, because the form has no hashtag to show for it.
  it('keeps a link that has no hashtag when the empty field is saved, and clears one the administrator empties', async () => {
    const honor = insertNewsItem(db, {
      news_type: 'member_honor', title: 'A new honor', body: 'Body.', entity_type: 'member', entity_id: AUTHOR_ID,
    });
    expect((await post(`/admin/news/${honor}`, admin(), validBody({ title: 'An honor', body: 'Body.', hashtag: '' }))).status).toBe(303);
    expect(newsRow(honor)).toMatchObject({ title: 'An honor', entity_type: 'member', entity_id: AUTHOR_ID });

    const linked = insertNewsItem(db, { title: 'About the club', author_member_id: ADMIN_ID, entity_type: 'club', entity_id: clubId });
    expect((await post(`/admin/news/${linked}`, admin(), validBody({ title: 'About a club', hashtag: '' }))).status).toBe(303);
    expect(newsRow(linked)).toMatchObject({ title: 'About a club', entity_type: null, entity_id: null });
  });

  // Defect caught: an administrator's rewrite of an automatic item stays behind
  // the event's description, or a corrected headline, a new date or a hide and
  // restore replaces that description with text nobody wrote.
  it('shows an automatic item\'s text in the list once an administrator changes its body, and not before', async () => {
    const tagId = insertTag(db, { tag_normalized: '#event_2024_news_desk_text', tag_display: '#event_2024_news_desk_text' });
    const event = insertEvent(db, {
      hashtag_tag_id: tagId, title: 'Text Open', start_date: '2024-08-05', end_date: '2024-08-06', description: 'What the organizer wrote.',
    });
    const id = insertNewsItem(db, {
      news_type: 'event_published', title: 'Text Open opens', body: 'What the platform wrote.', entity_type: 'event', entity_id: event,
      published_at: '2024-05-01T10:00:00.000Z',
    });
    const address = newsItemPath(db, id);
    const excerpt = async (): Promise<string | undefined> => {
      const list = await get('/news/year/2024');
      const card = list.text.split('<article class="card">').find((c) => c.includes(`href="${address}"`));
      expect(card).not.toContain('News Admin');
      return /<p class="card-description">([^<]*)<\/p>/.exec(card ?? '')?.[1];
    };
    const save = (fields: Record<string, string>) => post(`/admin/news/${id}`, admin(), validBody({
      title: 'Text Open is on', body: 'What the platform wrote.', publishedAt: '2024-05-02 10:00',
      hashtag: '#event_2024_news_desk_text', ...fields,
    }));

    expect((await save({})).status).toBe(303);
    expect(newsRow(id)).toMatchObject({ title: 'Text Open is on', published_at: '2024-05-02T10:00:00.000Z', author_member_id: null });
    await post(`/admin/news/${id}/reject`, admin(), { reason: '' });
    await post(`/admin/news/${id}/restore`, admin(), {});
    expect(newsRow(id)).toMatchObject({ is_public: 1, author_member_id: null });
    expect(await excerpt()).toBe('What the organizer wrote.');

    expect((await save({ body: 'What the administrator wrote.' })).status).toBe(303);
    expect(newsRow(id)!.author_member_id).toBe(ADMIN_ID);
    expect(await excerpt()).toBe('What the administrator wrote.');
    expect((await get(address)).text).not.toContain('News Admin');
    // It is still the platform's item: the desk says so and it can still be edited.
    const desk = await get(`/admin/news/${id}`, admin());
    expect(desk.text).toMatch(/id="admin-news-facts">[\s\S]*?<span>Automatic<\/span>/);
    expect(desk.text).toContain('name="title"');
  });

  // Defect caught: an administrator whose text another one replaced has no entry
  // for it in their own audit history.
  it('shows a replaced text in the audit history of the administrator who wrote it', async () => {
    const earlier = insertMember(db, { slug: 'nw_admin_earlier', login_email: 'nw-admin-earlier@example.com', is_admin: 1 });
    const id = insertNewsItem(db, {
      news_type: 'event_published', title: 'Two hands', body: 'The first text.', entity_type: 'event', entity_id: eventId,
      source_entity_id: 'event_two_hands', author_member_id: earlier, published_at: '2024-06-01T10:00:00.000Z',
    });
    const res = await post(`/admin/news/${id}`, admin(), validBody({
      title: 'Two hands', body: 'The second text.', hashtag: EVENT_TAG, publishedAt: '2024-06-01 10:00',
    }));
    expect(res.status).toBe(303);
    const historyOf = async (memberId: string) => (await get(`/admin/audit-log?member=${memberId}`, admin())).text;
    expect(await historyOf(earlier)).toContain('The first text.');
    expect(await historyOf(ADMIN_ID)).toContain('The first text.');
    expect(await historyOf(MEMBER_ID)).not.toContain('The first text.');
  });

  // Defect caught: an administrator cannot correct an automatic item because its
  // event's own name is not English, or moving its date loses its event address.
  it('lets an automatic item keep its event\'s foreign name, and refuses the same in a written one', async () => {
    const fields = { title: 'New event: 東京ジャム', body: '東京で大会が開催されます。', publishedAt: '2099-02-03 04:05' };
    const tagId = insertTag(db, { tag_normalized: '#event_2099_tokyo_jam', tag_display: '#event_2099_tokyo_jam' });
    const foreignEvent = insertEvent(db, { hashtag_tag_id: tagId, title: '東京ジャム', start_date: '2099-03-05', end_date: '2099-03-06' });
    const automatic = insertNewsItem(db, {
      news_type: 'event_published', title: 'New event: 東京ジャム', entity_type: 'event', entity_id: foreignEvent,
      published_at: '2099-01-01T00:00:00.000Z',
    });
    const before = newsItemPath(db, automatic);
    expect((await post(`/admin/news/${automatic}`, admin(), validBody(fields))).status).toBe(303);
    expect(newsRow(automatic)).toMatchObject({ title: fields.title, body: fields.body });
    expect(newsItemPath(db, automatic)).toBe(before);

    const written = insertNewsItem(db, { news_type: 'announcement', title: 'Written by hand' });
    const refused = await post(`/admin/news/${written}`, admin(), validBody(fields));
    expect(refused.status).toBe(422);
    expect(newsRow(written)!.title).toBe('Written by hand');
  });

  it('never edits a Community post', async () => {
    const id = insertNewsItem(db, { news_type: 'community_post', title: 'A member wrote this', author_member_id: AUTHOR_ID });
    const page = await get(`/admin/news/${id}`, admin());
    expect(page.status).toBe(200);
    expect(page.text).toContain('id="admin-news-community-post"');
    expect(page.text).not.toContain('name="title"');

    const res = await post(`/admin/news/${id}`, admin(), validBody({ title: 'Rewritten by an admin' }));
    expect(res.status).toBe(404);
    expect(newsRow(id)!.title).toBe('A member wrote this');
  });

  // Defect caught: an administrator rewrites a member's blog post under the
  // member's name.
  it('never edits a blog post', async () => {
    const id = insertNewsItem(db, { news_type: 'blog_post', title: 'A member blogged this', author_member_id: AUTHOR_ID });
    const page = await get(`/admin/news/${id}`, admin());
    expect(page.status).toBe(200);
    expect(page.text).toContain('id="admin-news-community-post"');
    expect(page.text).not.toContain('name="title"');

    const res = await post(`/admin/news/${id}`, admin(), validBody({ title: 'Rewritten by an admin' }));
    expect(res.status).toBe(404);
    expect(newsRow(id)!.title).toBe('A member blogged this');
  });

  it('answers not found for an unknown item', async () => {
    expect((await get('/admin/news/news_nope', admin())).status).toBe(404);
    expect((await get('/admin/news/news_nope/delete', admin())).status).toBe(404);
    expect((await post('/admin/news/news_nope/reject', admin(), { reason: 'x' })).status).toBe(404);
  });
});

describe('hiding and restoring', () => {
  it('hides a Community post with a reason, emails its member once, and restores it', async () => {
    const id = insertNewsItem(db, { news_type: 'community_post', title: 'Park jam Saturday', author_member_id: AUTHOR_ID, published_at: '2026-04-01T00:00:00.000Z' });

    const refused = await post(`/admin/news/${id}/reject`, admin(), { reason: '' });
    expect(refused.status).toBe(422);
    expect(refused.text).toMatch(/id="news-hide-reason"[\s\S]*?class="form-field-error"/);
    expect(refused.text).toMatch(/<[^>]*id="news-hide-reason"[^>]*\brequired\b/);
    expect(newsRow(id)!.is_public).toBe(1);
    expect(audits(id, 'news.item.rejected')).toHaveLength(0);
    expect(noticesTo(AUTHOR_ID, 'news_post_hidden')).toBe(0);

    const res = await post(`/admin/news/${id}/reject`, admin(), { reason: 'Opinion, not news.' });
    expect(res.status).toBe(303);
    expect(newsRow(id)!.is_public).toBe(0);
    expect(audits(id, 'news.item.rejected')).toEqual([expect.objectContaining({ reason_text: 'Opinion, not news.' })]);
    expect(noticesTo(AUTHOR_ID, 'news_post_hidden')).toBe(1);
    expect((await get(newsItemPath(db, id))).status).toBe(404);

    // A second hide changes nothing: no second audit row, no second email.
    await post(`/admin/news/${id}/reject`, admin(), { reason: 'Opinion, not news.' });
    expect(audits(id, 'news.item.rejected')).toHaveLength(1);
    expect(noticesTo(AUTHOR_ID, 'news_post_hidden')).toBe(1);

    const restored = await post(`/admin/news/${id}/restore`, admin(), {});
    expect(restored.status).toBe(303);
    expect(newsRow(id)!.is_public).toBe(1);
    expect(audits(id, 'news.item.restored')).toHaveLength(1);
    expect((await get(newsItemPath(db, id))).status).toBe(200);
  });

  // Defect caught: hiding a blog post leaves it on the blog, never tells its
  // author, or tells them it was taken off the news feed it was never in.
  it('hides a blog post off the blog and emails its member naming the blog', async () => {
    const id = insertNewsItem(db, { news_type: 'blog_post', title: 'Blog to hide', author_member_id: AUTHOR_ID, published_at: '2026-04-02T00:00:00.000Z' });
    expect((await get(newsItemPath(db, id))).status).toBe(200);
    const before = noticesTo(AUTHOR_ID, 'news_post_hidden');

    const res = await post(`/admin/news/${id}/reject`, admin(), { reason: 'Off topic.' });
    expect(res.status).toBe(303);
    expect(newsRow(id)!.is_public).toBe(0);
    expect((await get(newsItemPath(db, id))).status).toBe(404);
    expect(noticesTo(AUTHOR_ID, 'news_post_hidden')).toBe(before + 1);
    const mail = db.prepare(
      "SELECT subject, body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'news_post_hidden' AND body_text LIKE ?",
    ).get(AUTHOR_ID, '%Blog to hide%') as { subject: string; body_text: string };
    expect(mail.subject).toContain('blog post');
    expect(mail.body_text).toContain('from the blog');
    expect(mail.body_text).not.toContain('news feed');
  });

  it('hides a News item without emailing anyone', async () => {
    const id = insertNewsItem(db, { title: 'Admin item to hide', author_member_id: ADMIN_ID });
    const outboxBefore = (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n;
    const res = await post(`/admin/news/${id}/reject`, admin(), { reason: 'Posted twice.' });
    expect(res.status).toBe(303);
    expect(newsRow(id)!.is_public).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n).toBe(outboxBefore);
  });

  // Defect caught: taking down an item no member wrote demands a reason nobody
  // is sent, or records blank text where none was given.
  it('hides and deletes a News item with no reason, recording none', async () => {
    const id = insertNewsItem(db, { title: 'Quietly taken down', author_member_id: ADMIN_ID });
    const page = await get(`/admin/news/${id}`, admin());
    expect(page.text).toMatch(/<[^>]*id="news-hide-reason"/);
    expect(page.text).not.toMatch(/<[^>]*id="news-hide-reason"[^>]*\brequired\b/);

    expect((await post(`/admin/news/${id}/reject`, admin(), { reason: ' ' })).status).toBe(303);
    expect(newsRow(id)!.is_public).toBe(0);
    expect(audits(id, 'news.item.rejected').map((a) => a.reason_text)).toEqual([null]);

    expect((await post(`/admin/news/${id}/delete`, admin(), { reason: '' })).status).toBe(303);
    expect(newsRow(id)).toBeUndefined();
    expect(audits(id, 'news.item.deleted').map((a) => a.reason_text)).toEqual([null]);
  });

  // Defect caught: an unknown item answers about its missing reason, as though
  // it were there.
  it('answers not found for an unknown item whatever reason is given', async () => {
    expect((await post('/admin/news/news_nope/reject', admin(), { reason: '' })).status).toBe(404);
    expect((await post('/admin/news/news_nope/delete', admin(), { reason: '' })).status).toBe(404);
  });
});

describe('a member post\'s after-publication review', () => {
  function reviewOf(postId: string) {
    return db.prepare(
      "SELECT status, resolved_by_member_id, decision_label FROM work_queue_items WHERE task_type = 'member_post_review' AND entity_id = ?",
    ).get(postId) as { status: string; resolved_by_member_id: string | null; decision_label: string | null };
  }

  // Defect caught: hiding a post leaves its review open, so the queue asks an
  // administrator to review what another already took down.
  it('closes when an administrator hides the post, naming them', async () => {
    const id = insertNewsItem(db, { news_type: 'blog_post', title: 'Reviewed by hiding', author_member_id: MEMBER_ID });
    insertWorkQueueItem(db, { task_type: 'member_post_review', entity_type: 'news_item', entity_id: id, created_by: MEMBER_ID });
    expect((await post(`/admin/news/${id}/reject`, admin(), { reason: 'Off topic.' })).status).toBe(303);
    expect(reviewOf(id)).toEqual({ status: 'resolved', resolved_by_member_id: ADMIN_ID, decision_label: 'hidden' });
  });

  // Defect caught: deleting a post leaves its review open on a post that no
  // longer exists.
  it('closes when an administrator deletes the post, naming them', async () => {
    const id = insertNewsItem(db, { news_type: 'blog_post', title: 'Reviewed by deleting', author_member_id: MEMBER_ID });
    insertWorkQueueItem(db, { task_type: 'member_post_review', entity_type: 'news_item', entity_id: id, created_by: MEMBER_ID });
    expect((await post(`/admin/news/${id}/delete`, admin(), { reason: 'Spam.' })).status).toBe(303);
    expect(reviewOf(id)).toEqual({ status: 'resolved', resolved_by_member_id: ADMIN_ID, decision_label: 'deleted' });
  });

  // Defect caught: an administrator hides their own post and restores it, which
  // closes its review, so it stays public though nobody else ever read it.
  it('stays open when the post\'s own author, an administrator, hides and restores it', async () => {
    const id = insertNewsItem(db, { news_type: 'blog_post', title: 'My own hidden post', author_member_id: ADMIN_ID });
    insertWorkQueueItem(db, { task_type: 'member_post_review', entity_type: 'news_item', entity_id: id, created_by: ADMIN_ID });
    expect((await post(`/admin/news/${id}/reject`, admin(), { reason: 'Second thoughts.' })).status).toBe(303);
    expect(newsRow(id)!.is_public).toBe(0);
    expect(audits(id, 'news.item.rejected')).toHaveLength(1);
    expect((await post(`/admin/news/${id}/restore`, admin(), {})).status).toBe(303);
    expect(newsRow(id)!.is_public).toBe(1);
    expect(reviewOf(id)).toEqual({ status: 'open', resolved_by_member_id: null, decision_label: null });
  });

  // Defect caught: a review of a post its administrator author deleted stays
  // open, with nothing left to read.
  it('closes when the post\'s own author, an administrator, deletes it', async () => {
    const id = insertNewsItem(db, { news_type: 'community_post', title: 'My own deleted post', author_member_id: ADMIN_ID });
    insertWorkQueueItem(db, { task_type: 'member_post_review', entity_type: 'news_item', entity_id: id, created_by: ADMIN_ID });
    expect((await post(`/admin/news/${id}/delete`, admin(), { reason: 'Not needed.' })).status).toBe(303);
    expect(reviewOf(id)).toEqual({ status: 'resolved', resolved_by_member_id: ADMIN_ID, decision_label: 'deleted' });
  });
});

describe('deleting an item', () => {
  it('confirms first, requires a reason, then deletes and emails the member', async () => {
    const id = insertNewsItem(db, { news_type: 'community_post', title: 'Delete me', author_member_id: AUTHOR_ID });
    const announcementId = insertMemberAnnouncement(db, { member_id: AUTHOR_ID, status: 'approved', publish_to: 'feed', news_item_id: id });

    const confirm = await get(`/admin/news/${id}/delete`, admin());
    expect(confirm.status).toBe(200);
    expect(confirm.text).toMatch(new RegExp(`<form method="POST" action="/admin/news/${id}/delete"`));
    expect(confirm.text).toContain('notice notice-warn');

    const refused = await post(`/admin/news/${id}/delete`, admin(), { reason: '' });
    expect(refused.status).toBe(422);
    expect(newsRow(id)).toBeDefined();
    expect(audits(id, 'news.item.deleted')).toHaveLength(0);
    expect(noticesTo(AUTHOR_ID, 'news_post_deleted')).toBe(0);

    const res = await post(`/admin/news/${id}/delete`, admin(), { reason: 'Spam.' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/news');
    expect(newsRow(id)).toBeUndefined();
    const deleted = audits(id, 'news.item.deleted');
    expect(deleted).toEqual([expect.objectContaining({ reason_text: 'Spam.' })]);
    expect(noticesTo(AUTHOR_ID, 'news_post_deleted')).toBe(1);
    // The announcement it came from stays, no longer pointing at a post.
    expect(db.prepare('SELECT news_item_id FROM member_announcements WHERE id = ?').get(announcementId))
      .toEqual({ news_item_id: null });
  });

  // Defect caught: a member appeals a deletion and the administrator who takes
  // the appeal finds no text to judge, because the log dropped the post's words.
  it('keeps a deleted member post\'s title and body in the audit log, Community and blog alike', async () => {
    for (const news_type of ['community_post', 'blog_post'] as const) {
      const words = { title: `Appealed ${news_type}`, body: `The words of the **${news_type}**.` };
      const id = insertNewsItem(db, { news_type, ...words, author_member_id: AUTHOR_ID });
      expect((await post(`/admin/news/${id}/delete`, admin(), { reason: 'Spam.' })).status, news_type).toBe(303);
      expect(newsRow(id), news_type).toBeUndefined();
      const deleted = audits(id, 'news.item.deleted');
      expect(deleted, news_type).toHaveLength(1);
      expect(JSON.parse(deleted[0].metadata_json), news_type)
        .toMatchObject({ newsType: news_type, authorMemberId: AUTHOR_ID, ...words });
    }
  });

  it('refuses a reason over 500 characters and accepts exactly 500', async () => {
    const id = insertNewsItem(db, { title: 'Reason bounds', author_member_id: ADMIN_ID });
    const tooLong = await post(`/admin/news/${id}/delete`, admin(), { reason: 'x'.repeat(501) });
    expect(tooLong.status).toBe(422);
    expect(newsRow(id)).toBeDefined();
    const atLimit = await post(`/admin/news/${id}/delete`, admin(), { reason: 'x'.repeat(500) });
    expect(atLimit.status).toBe(303);
    expect(newsRow(id)).toBeUndefined();
  });
});

describe('a club item on the public page', () => {
  it('drops the club link once the club is archived, keeping the item', async () => {
    const tagId = insertTag(db, { standard_type: 'club', tag_normalized: '#club_news_desk_gone', tag_display: '#club_news_desk_gone' });
    const goneClub = insertClub(db, { hashtag_tag_id: tagId, status: 'archived' });
    const id = insertNewsItem(db, { title: 'About a closed club', entity_type: 'club', entity_id: goneClub });
    const page = await get(newsItemPath(db, id));
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('id="news-club-link"');
  });
});
