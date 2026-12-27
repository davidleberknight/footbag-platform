/**
 * A member's own posts: the list of their blog posts, Community posts and any
 * announcement waiting for review, and the form that changes a published post.
 *
 * Contract verified:
 *   - the list and the edit form are owner-only: another member's path is a
 *     404, so the path cannot be used to discover slugs; a signed-out visitor
 *     is sent to sign in
 *   - the list shows every post the member wrote, hidden ones included, and
 *     the announcement waiting; an Edit control is offered only on a shown
 *     post and only while the member holds Tier 2 or Tier 3
 *   - an edit changes the title and body at once and nothing else: the date,
 *     the place and whether it shows stay as they were
 *   - every edit is reviewed after the fact: one open review item per post,
 *     however often it changes, and the audit row names fields, never words
 *   - a save that changes nothing writes nothing and reports the same success
 *   - a hidden post, another member's post and an automatic item cannot be
 *     edited; a refused edit keeps what was typed and the corrected form saves
 *   - a member who lost their tier still reads their list but cannot edit
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { newsItemPath } from '../fixtures/newsItemPath';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberAnnouncement,
  insertMemberTierGrant,
  insertNewsItem,
  insertWorkQueueItem,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3097');

const AUTHOR      = 'mp_author_001';
const AUTHOR_SLUG = 'mp_author';
const OTHER       = 'mp_other_001';
const OTHER_SLUG  = 'mp_other';
const LAPSED      = 'mp_lapsed_001';
const LAPSED_SLUG = 'mp_lapsed';

const PUBLISHED_AT = '2026-03-04T10:00:00.000Z';

let createApp: Awaited<ReturnType<typeof importApp>>;

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface PostRow {
  title: string; body: string; published_at: string; is_public: number;
  news_type: string; entity_type: string | null; entity_id: string | null; version: number;
}

function postRow(id: string): PostRow {
  return withDb((db) => db.prepare(
    'SELECT title, body, published_at, is_public, news_type, entity_type, entity_id, version FROM news_items WHERE id = ?',
  ).get(id) as PostRow);
}

function openReviews(postId: string): Array<{ id: string; reason_text: string | null }> {
  return withDb((db) => db.prepare(
    `SELECT id, reason_text FROM work_queue_items
      WHERE task_type = 'member_post_review' AND entity_type = 'news_item' AND entity_id = ? AND status = 'open'`,
  ).all(postId) as Array<{ id: string; reason_text: string | null }>);
}

function editAudits(postId: string): Array<{ actor_member_id: string; metadata_json: string; reason_text: string | null }> {
  return withDb((db) => db.prepare(
    `SELECT actor_member_id, metadata_json, reason_text FROM audit_entries
      WHERE action_type = 'news.item.author_updated' AND entity_id = ?`,
  ).all(postId) as Array<{ actor_member_id: string; metadata_json: string; reason_text: string | null }>);
}

function seedPost(o: { id: string; author?: string; type?: 'blog_post' | 'community_post'; isPublic?: 0 | 1; title?: string; body?: string }): string {
  return withDb((db) => insertNewsItem(db, {
    id: o.id,
    news_type: o.type ?? 'blog_post',
    title: o.title ?? 'My first jam',
    body: o.body ?? 'We kicked all afternoon.',
    published_at: PUBLISHED_AT,
    is_public: o.isPublic ?? 1,
    author_member_id: o.author ?? AUTHOR,
    created_by: o.author ?? AUTHOR,
  }));
}

function edit(memberId: string, slug: string, postId: string, fields: Record<string, string>) {
  return request(createApp())
    .post(`/members/${slug}/posts/${postId}/edit`)
    .set('Cookie', cookieFor(memberId)).type('form').send(new URLSearchParams(fields).toString());
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: AUTHOR, slug: AUTHOR_SLUG, login_email: 'mp-author@example.com' });
  insertMember(db, { id: OTHER,  slug: OTHER_SLUG,  login_email: 'mp-other@example.com' });
  insertMember(db, { id: LAPSED, slug: LAPSED_SLUG, login_email: 'mp-lapsed@example.com' });
  for (const id of [AUTHOR, OTHER]) {
    insertMemberTierGrant(db, {
      member_id: id, new_tier_status: 'tier2',
      new_underlying_tier_status: 'tier2', reason_code: 'purchase.tier2',
    });
  }
  insertMemberTierGrant(db, {
    member_id: LAPSED, new_tier_status: 'tier1',
    new_underlying_tier_status: 'tier1', reason_code: 'purchase.tier1',
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => {
    db.prepare("DELETE FROM work_queue_items WHERE task_type IN ('member_post_review','announcement_review')").run();
    db.prepare('DELETE FROM member_announcements').run();
    db.prepare('DELETE FROM news_items').run();
  });
});

describe('who reaches the posts list and the edit form', () => {
  // Defect caught: a signed-out visitor sees a member's list or form.
  it('sends a signed-out visitor to sign in', async () => {
    const res = await request(createApp()).get(`/members/${AUTHOR_SLUG}/posts`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  // Defect caught: another member's list, form or submit is reachable, or
  // answers differently from a missing route, so slugs can be probed.
  it('404s another member reaching for the author\'s list, form and submit, and changes nothing', async () => {
    const postId = seedPost({ id: 'news_mp_probe' });
    const list = await request(createApp()).get(`/members/${AUTHOR_SLUG}/posts`).set('Cookie', cookieFor(OTHER));
    expect(list.status).toBe(404);
    const form = await request(createApp())
      .get(`/members/${AUTHOR_SLUG}/posts/${postId}/edit`).set('Cookie', cookieFor(OTHER));
    expect(form.status).toBe(404);
    const post = await edit(OTHER, AUTHOR_SLUG, postId, { title: 'Hijacked', body: 'Not mine' });
    expect(post.status).toBe(404);
    expect(postRow(postId).title).toBe('My first jam');
  });

  // Defect caught: a member edits someone else's post through their own path.
  it('404s a member editing another member\'s post through their own path, and changes nothing', async () => {
    const postId = seedPost({ id: 'news_mp_theirs', author: OTHER });
    const form = await request(createApp())
      .get(`/members/${AUTHOR_SLUG}/posts/${postId}/edit`).set('Cookie', cookieFor(AUTHOR));
    expect(form.status).toBe(404);
    const res = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Hijacked', body: 'Not mine' });
    expect(res.status).toBe(404);
    expect(postRow(postId).title).toBe('My first jam');
    expect(openReviews(postId)).toHaveLength(0);
  });

  // Defect caught: an automatic news item or an administrator's item is
  // reachable as the member's own post because it names them.
  it('404s editing an item that is not a member post', async () => {
    const postId = withDb((db) => insertNewsItem(db, {
      id: 'news_mp_admin', news_type: 'announcement', author_member_id: AUTHOR, title: 'Admin item',
    }));
    const res = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Changed', body: 'Changed' });
    expect(res.status).toBe(404);
    expect(postRow(postId).title).toBe('Admin item');
  });
});

describe('the posts list', () => {
  // Defect caught: the list misses a post, offers Edit on a hidden post (whose
  // restore would publish unread words), or drops the waiting announcement.
  it('lists the waiting announcement and every post, with Edit only on shown posts', async () => {
    const shown = seedPost({ id: 'news_mp_shown', title: 'Shown blog post' });
    const community = seedPost({ id: 'news_mp_comm', type: 'community_post', title: 'Club news' });
    const hidden = seedPost({ id: 'news_mp_hidden', title: 'Hidden post', isPublic: 0 });
    withDb((db) => insertMemberAnnouncement(db, { member_id: AUTHOR, subject: 'Waiting one', publish_to: 'list' }));

    const res = await request(createApp()).get(`/members/${AUTHOR_SLUG}/posts`).set('Cookie', cookieFor(AUTHOR));
    expect(res.status).toBe(200);
    for (const title of ['Shown blog post', 'Club news', 'Hidden post', 'Waiting one']) {
      expect(res.text, title).toContain(title);
    }
    expect(res.text).toContain(`href="/members/${AUTHOR_SLUG}/posts/${shown}/edit"`);
    expect(res.text).toContain(`href="/members/${AUTHOR_SLUG}/posts/${community}/edit"`);
    expect(res.text).not.toContain(`/posts/${hidden}/edit`);
    // Each shown post links to its own public page: the blog or the news feed.
    expect(res.text).toContain(`href="${withDb((db) => newsItemPath(db, shown))}"`);
    expect(res.text).toContain(`href="${withDb((db) => newsItemPath(db, community))}"`);
    expect(res.text).not.toContain(`href="${withDb((db) => newsItemPath(db, hidden))}"`);
    // The waiting announcement is changed on its own form, and can be withdrawn.
    expect(res.text).toContain(`href="/members/${AUTHOR_SLUG}/announce"`);
    expect(res.text).toContain(`action="/members/${AUTHOR_SLUG}/announce/withdraw"`);
  });

  // Defect caught: a member who lost their tier is offered an Edit that the
  // form then refuses, or loses the read of what they wrote.
  it('shows a lapsed member their posts with no Edit, and refuses the form', async () => {
    const postId = seedPost({ id: 'news_mp_lapsed', author: LAPSED, title: 'Lapsed post' });
    const list = await request(createApp()).get(`/members/${LAPSED_SLUG}/posts`).set('Cookie', cookieFor(LAPSED));
    expect(list.status).toBe(200);
    expect(list.text).toContain('Lapsed post');
    expect(list.text).toContain('data-posts-tier-notice');
    expect(list.text).not.toContain(`/posts/${postId}/edit`);

    const form = await request(createApp())
      .get(`/members/${LAPSED_SLUG}/posts/${postId}/edit`).set('Cookie', cookieFor(LAPSED));
    expect(form.status).toBe(403);
    const res = await edit(LAPSED, LAPSED_SLUG, postId, { title: 'Changed', body: 'Changed' });
    expect(res.status).toBe(403);
    expect(postRow(postId).title).toBe('Lapsed post');
  });

  // Defect caught: a member who lost their tier while an announcement waited is
  // offered an Edit that the form refuses, or loses the way to withdraw it.
  it('offers a lapsed member no Edit on the announcement waiting, and still lets them withdraw it', async () => {
    withDb((db) => insertMemberAnnouncement(db, { member_id: LAPSED, subject: 'Lapsed while waiting', publish_to: 'list' }));

    const list = await request(createApp()).get(`/members/${LAPSED_SLUG}/posts`).set('Cookie', cookieFor(LAPSED));
    expect(list.text).toContain('Lapsed while waiting');
    expect(list.text).toContain('data-posts-tier-notice');
    expect(list.text).not.toContain(`href="/members/${LAPSED_SLUG}/announce"`);
    expect(list.text).toContain(`action="/members/${LAPSED_SLUG}/announce/withdraw"`);

    const res = await request(createApp()).post(`/members/${LAPSED_SLUG}/announce/withdraw`)
      .set('Cookie', cookieFor(LAPSED)).type('form').send('');
    expect(res.status).toBe(303);
    expect(flashValueOf(res)).toBe('member_post_result:withdrawn');
  });

  // Defect caught: a member with nothing written gets an empty table, or a
  // tier notice they have no posts to need.
  it('shows the empty state to a member with nothing written', async () => {
    const res = await request(createApp()).get(`/members/${AUTHOR_SLUG}/posts`).set('Cookie', cookieFor(AUTHOR));
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="empty-state"');
    expect(res.text).not.toContain('id="member-posts"');
    expect(res.text).not.toContain('data-posts-tier-notice');
  });
});

describe('editing a published post', () => {
  // Defect caught: an edit does not reach the public page, moves the post's
  // date, link or visibility, raises no review, or writes the member's words
  // into the audit ledger.
  it('changes the title and body at once, keeps everything else, and raises one review', async () => {
    const postId = seedPost({ id: 'news_mp_edit' });
    const form = await request(createApp())
      .get(`/members/${AUTHOR_SLUG}/posts/${postId}/edit`).set('Cookie', cookieFor(AUTHOR));
    expect(form.status).toBe(200);
    expect(form.text).toContain(`action="/members/${AUTHOR_SLUG}/posts/${postId}/edit"`);
    expect(form.text).toContain('value="My first jam"');

    const res = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'My first jam, fixed', body: 'We kicked all evening.' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${AUTHOR_SLUG}/posts`);
    expect(flashValueOf(res)).toBe('member_post_result:saved');

    expect(postRow(postId)).toMatchObject({
      title: 'My first jam, fixed', body: 'We kicked all evening.',
      published_at: PUBLISHED_AT, is_public: 1, news_type: 'blog_post', entity_type: null, entity_id: null,
    });
    // The address stays the one the post was published at, under its old title.
    const page = await request(createApp()).get(`/blog/${AUTHOR_SLUG}/${PUBLISHED_AT.slice(0, 10).replace(/-/g, '_')}_my_first_jam`);
    expect(page.text).toContain('We kicked all evening.');

    const reviews = openReviews(postId);
    expect(reviews).toHaveLength(1);
    expect(JSON.parse(reviews[0]!.reason_text!)).toEqual({ published: false, edited: true });

    const audits = editAudits(postId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actor_member_id).toBe(AUTHOR);
    expect(JSON.parse(audits[0]!.metadata_json)).toEqual({ newsType: 'blog_post', fields: ['title', 'body'] });
    expect(audits[0]!.metadata_json).not.toContain('evening');

    // The list it lands on says so.
    const list = await request(createApp()).get(`/members/${AUTHOR_SLUG}/posts`)
      .set('Cookie', `${cookieFor(AUTHOR)}; ${flashCookieOf(res)}`);
    expect(list.text).toContain('class="form-success-banner"');
  });

  // Defect caught: a Community post cannot be edited, or its edit moves it
  // out of the news feed.
  it('edits a Community post in place, keeping it a Community post', async () => {
    const postId = seedPost({ id: 'news_mp_comm_edit', type: 'community_post' });
    const res = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Club news, updated', body: 'We kicked all afternoon.' });
    expect(res.status).toBe(303);
    expect(postRow(postId)).toMatchObject({ title: 'Club news, updated', news_type: 'community_post' });
    expect(JSON.parse(editAudits(postId)[0]!.metadata_json)).toEqual({ newsType: 'community_post', fields: ['title'] });
  });

  // Defect caught: every edit raises a fresh item, so one post floods the
  // queue; or a second edit loses the record that it was also published
  // unreviewed.
  it('keeps one open review per post across edits, adding to what it records', async () => {
    const postId = seedPost({ id: 'news_mp_twice' });
    // The review its unreviewed publication raised, still open.
    withDb((db) => insertWorkQueueItem(db, {
      id: 'wq_mp_open', task_type: 'member_post_review', entity_type: 'news_item', entity_id: postId,
      created_by: AUTHOR, reason_text: JSON.stringify({ published: true, edited: false }),
    }));
    expect((await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'One', body: 'First change.' })).status).toBe(303);
    expect((await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Two', body: 'Second change.' })).status).toBe(303);
    const reviews = openReviews(postId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.id).toBe('wq_mp_open');
    expect(JSON.parse(reviews[0]!.reason_text!)).toEqual({ published: true, edited: true });
    expect(editAudits(postId)).toHaveLength(2);
  });

  // Defect caught: a double click or an unchanged save writes a second audit
  // row and bumps the post, or reports a refusal.
  it('writes nothing for a save that changes nothing, and reports the same success', async () => {
    const postId = seedPost({ id: 'news_mp_same' });
    const res = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'My first jam', body: 'We kicked all afternoon.' });
    expect(res.status).toBe(303);
    expect(flashValueOf(res)).toBe('member_post_result:saved');
    expect(postRow(postId).version).toBe(1);
    expect(editAudits(postId)).toHaveLength(0);
    expect(openReviews(postId)).toHaveLength(0);
  });

  // Defect caught: an author edits a post an administrator hid, so restoring
  // it later publishes words no administrator read.
  it('404s the form and the submit for a hidden post, and changes nothing', async () => {
    const postId = seedPost({ id: 'news_mp_hid', isPublic: 0 });
    const form = await request(createApp())
      .get(`/members/${AUTHOR_SLUG}/posts/${postId}/edit`).set('Cookie', cookieFor(AUTHOR));
    expect(form.status).toBe(404);
    const res = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Sneaky', body: 'Changed while hidden' });
    expect(res.status).toBe(404);
    expect(postRow(postId)).toMatchObject({ title: 'My first jam', is_public: 0 });
  });

  // Defect caught: a refused edit loses what the member typed, or the form
  // as re-rendered cannot be corrected and saved.
  it('refuses an empty title at 422 keeping the text, and saves the corrected form', async () => {
    const postId = seedPost({ id: 'news_mp_refuse' });
    const refused = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: '', body: 'Kept across the refusal' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('class="form-error-banner"');
    expect(refused.text).toContain('Kept across the refusal');
    expect(postRow(postId).title).toBe('My first jam');

    const corrected = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Now titled', body: 'Kept across the refusal' });
    expect(corrected.status).toBe(303);
    expect(postRow(postId).title).toBe('Now titled');
  });

  // Defect caught: the edit takes a body past the limit a new post is held
  // to, or refuses one exactly at it.
  it('takes a body of exactly 20000 characters and refuses one past it', async () => {
    const postId = seedPost({ id: 'news_mp_long' });
    const atLimit = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Long', body: 'x'.repeat(20000) });
    expect(atLimit.status).toBe(303);
    const over = await edit(AUTHOR, AUTHOR_SLUG, postId, { title: 'Longer', body: 'y'.repeat(20001) });
    expect(over.status).toBe(422);
    expect(postRow(postId).title).toBe('Long');
  });

  // Defect caught: posted extras change the post's date, visibility, type or
  // author, columns the form never offers.
  it('ignores posted extras aimed at the date, visibility, type and author', async () => {
    const postId = seedPost({ id: 'news_mp_extra' });
    const res = await edit(AUTHOR, AUTHOR_SLUG, postId, {
      title: 'Extra', body: 'Body', published_at: '2020-01-01T00:00:00.000Z', is_public: '0',
      news_type: 'announcement', author_member_id: OTHER,
    });
    expect(res.status).toBe(303);
    expect(postRow(postId)).toMatchObject({ title: 'Extra', published_at: PUBLISHED_AT, is_public: 1, news_type: 'blog_post' });
    expect(withDb((db) => db.prepare('SELECT author_member_id FROM news_items WHERE id = ?').get(postId))).toEqual({ author_member_id: AUTHOR });
  });
});

describe('the Posts section on the member\'s own profile', () => {
  // Defect caught: the way to the list and the way to write are missing, or a
  // member with no tier and nothing written is shown a section with nothing in it.
  it('offers My Posts and the write form to an organizer-tier member, and nothing to a lapsed one with no posts', async () => {
    const own = await request(createApp()).get(`/members/${AUTHOR_SLUG}`).set('Cookie', cookieFor(AUTHOR));
    expect(own.text).toContain(`href="/members/${AUTHOR_SLUG}/posts"`);
    expect(own.text).toContain(`href="/members/${AUTHOR_SLUG}/announce"`);

    const lapsed = await request(createApp()).get(`/members/${LAPSED_SLUG}`).set('Cookie', cookieFor(LAPSED));
    expect(lapsed.text).not.toContain('id="profile-posts"');
  });

  // Defect caught: a member who lost their tier can no longer find what they
  // wrote, or is offered the write form the route refuses.
  it('offers a lapsed member with posts My Posts and no write form', async () => {
    seedPost({ id: 'news_mp_lapsed_prof', author: LAPSED });
    const res = await request(createApp()).get(`/members/${LAPSED_SLUG}`).set('Cookie', cookieFor(LAPSED));
    expect(res.text).toContain(`href="/members/${LAPSED_SLUG}/posts"`);
    expect(res.text).not.toContain(`href="/members/${LAPSED_SLUG}/announce"`);
  });
});
