/**
 * An administrator's decision on a member's held community announcement, from
 * its work-queue item page.
 *
 * Contract verified:
 *   - the item page shows the announcement as the member wrote it, names its
 *     author, and offers exactly the two declared decisions
 *   - the item page names the places the member chose
 *   - approving publishes to each place chosen. To the announce list under the
 *     member's name: one message per subscriber from the list address, the
 *     member's name beside it and the standing text on managing emails at its
 *     end, and an announce archive row naming the member as sender. To the news feed: a
 *     public Community post with the member as author. Then the announcement
 *     approved with both records, the item resolved, an audit row naming the
 *     approving administrator with no member text, and the member emailed with
 *     the post's link when there is one
 *   - an administrator cannot approve their own announcement, and an author no
 *     longer at Tier 2 or 3 cannot be sent for; both leave it waiting
 *   - the daily limit is counted at approval from what was approved in the last
 *     24 hours, whatever its places; over it the approval is refused unless the override is ticked,
 *     which the audit row records; a sent-back announcement never counts
 *   - with the list among its places, a list nobody can receive refuses the
 *     approval, publishes nothing, and leaves it waiting
 *   - sending back requires a note of at most 500 characters, closes the item,
 *     and emails the member the note but never their body
 *   - the same decision submitted twice acts once and spends no rate-limit slot;
 *     a decision someone else already made is reported, not repeated
 *   - only an administrator reaches the decisions, and the shared resolve rate
 *     limit answers 429 with Retry-After
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { newsItemPath } from '../fixtures/newsItemPath';
import request from '../fixtures/supertestWithOrigin';
import { flashValueOf } from '../fixtures/flashCookie';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberTierGrant,
  insertMailingListSubscription,
  insertMemberAnnouncement,
  insertWorkQueueItem,
  insertEmailArchive,
  insertSystemConfig,
  createTestSessionJwt,
} from '../fixtures/factories';
import { isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('4471');

const ADMIN       = 'ar_admin_001';
const OTHER_ADMIN = 'ar_admin_002';
// A fresh organizer-tier author per case, so one case's sends never count
// against another's daily limit and its mail is read on its own.
let AUTHOR = '';
let AUTHOR_SLUG = '';
let authorSeq = 0;
const LAPSED      = 'ar_lapsed_001';
const SUB_ONE     = 'ar_sub_001';
const SUB_TWO     = 'ar_sub_002';
const AUTHOR_NAME = 'Annie Author';

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

function cookieFor(memberId: string, admin = true): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, ...(admin ? { role: 'admin' as const } : {}) })}`;
}

let seq = 0;
/** A held announcement and its open review item. */
function seedHeld(
  memberId = AUTHOR,
  words?: { subject?: string; body_text?: string; publish_to?: 'list' | 'feed' | 'both' | 'blog' | 'list_blog' },
): { annId: string; itemId: string } {
  seq += 1;
  const annId = insertMemberAnnouncement(db, {
    member_id: memberId,
    subject: words?.subject ?? `Club meetup ${seq}`,
    body_text: words?.body_text ?? `Meet at the park, gate ${seq}.\n\nBring a bag.`,
    publish_to: words?.publish_to ?? 'list',
  });
  const itemId = insertWorkQueueItem(db, {
    task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: annId,
    created_by: memberId,
  });
  return { annId, itemId };
}

/** The announcement version the item page renders into its approve form. */
function renderedVersion(itemId: string): number {
  const row = db.prepare(
    `SELECT a.version FROM member_announcements AS a
       JOIN work_queue_items AS w ON w.entity_id = a.id WHERE w.id = ?`,
  ).get(itemId) as { version: number } | undefined;
  return row?.version ?? 0;
}

/** The approve form as posted from an item page opened just before: it
 *  carries the version that page read, unless the case supplies its own. */
function approve(itemId: string, body: string, as = ADMIN) {
  const withVersion = body.includes('seen_version=') ? body : `${body}&seen_version=${renderedVersion(itemId)}`;
  return request(createApp()).post(`/admin/work-queue/${itemId}/announcement/approve`)
    .set('Cookie', cookieFor(as)).type('form').send(withVersion);
}
function sendBack(itemId: string, comment: string, as = ADMIN) {
  return request(createApp()).post(`/admin/work-queue/${itemId}/announcement/send-back`)
    .set('Cookie', cookieFor(as)).type('form').send({ comment });
}
/** The approve form as the item page renders it: hidden "0", then the box when ticked. */
const UNTICKED = 'allow_extra=0';
const TICKED = 'allow_extra=0&allow_extra=1';

function annRow(id: string) {
  return db.prepare('SELECT status, email_archive_id, news_item_id, decided_by_member_id, admin_comment FROM member_announcements WHERE id = ?')
    .get(id) as {
      status: string; email_archive_id: string | null; news_item_id: string | null;
      decided_by_member_id: string | null; admin_comment: string | null;
    };
}
function newsRow(id: string | null) {
  return db.prepare('SELECT news_type, title, body, author_member_id, is_public, entity_type, entity_id FROM news_items WHERE id = ?')
    .get(id) as {
      news_type: string; title: string; body: string; author_member_id: string | null;
      is_public: number; entity_type: string | null; entity_id: string | null;
    } | undefined;
}
function postsBy(memberId: string): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM news_items WHERE author_member_id = ? AND news_type = 'community_post'")
    .get(memberId) as { c: number }).c;
}
/** An announcement of this member's already approved, decided at a given time. */
function seedApproved(decidedAt: string, publishTo: 'list' | 'feed' | 'both' = 'list'): void {
  insertMemberAnnouncement(db, {
    member_id: AUTHOR, status: 'approved', decided_by_member_id: ADMIN, decided_at: decidedAt, publish_to: publishTo,
  });
}
function itemRow(id: string) {
  return db.prepare('SELECT status, decision_label FROM work_queue_items WHERE id = ?').get(id) as { status: string; decision_label: string | null };
}
function listMail(subjectLike: string) {
  return db.prepare(
    "SELECT recipient_member_id, from_identity, stream, body_text FROM outbox_emails WHERE mailing_list_id = 'announce' AND subject = ?",
  ).all(subjectLike) as Array<{ recipient_member_id: string; from_identity: string; stream: string; body_text: string }>;
}
/** The text every message to the announce list ends with. */
const FOOTER = '\n\n--\nYou received this because you subscribe to Community Announcements. To change which emails you receive, log in to footbag.org and open Email Preferences from your profile.';
function memberMail(template: string) {
  return db.prepare(
    'SELECT subject, body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = ? ORDER BY created_at, id',
  ).all(AUTHOR, template) as Array<{ subject: string; body_text: string | null }>;
}
function auditsFor(annId: string, actionType: string) {
  return db.prepare(
    'SELECT actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = ?',
  ).all(annId, actionType) as Array<{ actor_type: string; actor_member_id: string; reason_text: string | null; metadata_json: string }>;
}

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'ar_admin', login_email: 'ar-admin@example.com', is_admin: 1 });
  insertMember(db, { id: OTHER_ADMIN, slug: 'ar_admin_two', login_email: 'ar-admin2@example.com', is_admin: 1 });
  insertMember(db, { id: LAPSED, slug: 'ar_lapsed', login_email: 'ar-lapsed@example.com' });
  insertMemberTierGrant(db, { member_id: LAPSED, new_tier_status: 'tier1', new_underlying_tier_status: 'tier1', reason_code: 'purchase.tier1' });
  insertMember(db, { id: SUB_ONE, slug: 'ar_sub_one', login_email: 'ar-one@example.com' });
  insertMember(db, { id: SUB_TWO, slug: 'ar_sub_two', login_email: 'ar-two@example.com' });
  createApp = await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

beforeEach(() => {
  db.prepare('DELETE FROM mailing_list_subscriptions').run();
  insertMailingListSubscription(db, { member_id: SUB_ONE, list_slug: 'announce', status: 'subscribed' });
  insertMailingListSubscription(db, { member_id: SUB_TWO, list_slug: 'announce', status: 'subscribed' });
  authorSeq += 1;
  AUTHOR = `ar_author_${authorSeq}`;
  AUTHOR_SLUG = `ar_author_${authorSeq}`;
  insertMember(db, {
    id: AUTHOR, slug: AUTHOR_SLUG, login_email: `ar-author-${authorSeq}@example.com`,
    display_name: AUTHOR_NAME, real_name: AUTHOR_NAME,
  });
  insertMemberTierGrant(db, { member_id: AUTHOR, new_tier_status: 'tier2', new_underlying_tier_status: 'tier2', reason_code: 'purchase.tier2' });
});

describe('the held announcement on its item page', () => {
  // Defect caught: the administrator decides without seeing the words, or
  // without knowing whose they are, or has no control to decide with.
  it('shows the subject, each paragraph and the author, with the two decisions', async () => {
    const { itemId } = seedHeld(AUTHOR, { subject: 'Spring jam at the park', body_text: 'First paragraph here.\n\nSecond paragraph here.' });
    const res = await request(createApp()).get(`/admin/work-queue/${itemId}`).set('Cookie', cookieFor(ADMIN));
    expect(res.status).toBe(200);
    expect(res.text).toContain('<h3>Spring jam at the park</h3>');
    expect(res.text).toMatch(/class="broadcast-body"[^>]*>First paragraph here\.\n\nSecond paragraph here\.</);
    expect(res.text).toContain(`href="/members/${AUTHOR_SLUG}"`);
    expect(res.text).toContain(`action="/admin/work-queue/${itemId}/announcement/approve"`);
    expect(res.text).toContain(`action="/admin/work-queue/${itemId}/announcement/send-back"`);
    expect(res.text).toMatch(/<input type="hidden" name="allow_extra" value="0" \/>\s*<label><input type="checkbox"[^>]*name="allow_extra" value="1"/);
    expect(res.text).not.toContain(`/admin/work-queue/${itemId}/park`);
    expect(res.text).toContain('data-announcement-places');
  });

  // Defect caught: the administrator approves without knowing the post will
  // also reach the news feed, where it must be news rather than opinion.
  it('names a different line for each set of places the member chose', async () => {
    const lines = new Set<string>();
    for (const publish_to of ['list', 'feed', 'both', 'blog', 'list_blog'] as const) {
      const { itemId, annId } = seedHeld(AUTHOR, { publish_to });
      const res = await request(createApp()).get(`/admin/work-queue/${itemId}`).set('Cookie', cookieFor(ADMIN));
      // A member holds one pending announcement at a time.
      db.prepare("UPDATE member_announcements SET status = 'returned' WHERE id = ?").run(annId);
      const line = /<p data-announcement-places>([^<]+)<\/p>/.exec(res.text);
      expect(line, `places line for ${publish_to}`).not.toBeNull();
      lines.add(line![1]!);
    }
    expect(lines.size).toBe(5);
  });

  it('refuses the decisions to a non-administrator', async () => {
    const { itemId, annId } = seedHeld();
    const res = await request(createApp()).post(`/admin/work-queue/${itemId}/announcement/approve`)
      .set('Cookie', cookieFor(AUTHOR, false)).type('form').send(UNTICKED);
    expect(res.status).toBe(403);
    expect(annRow(annId).status).toBe('pending');
  });
});

describe('approving what was read', () => {
  // Defect caught: the approve form carries no version, so every approval
  // from the page is refused, or one carrying an old version is taken.
  it('carries the version the page read in its approve form', async () => {
    const { itemId } = seedHeld();
    const res = await request(createApp()).get(`/admin/work-queue/${itemId}`).set('Cookie', cookieFor(ADMIN));
    expect(res.text).toContain('<input type="hidden" name="seen_version" value="1" />');
  });

  // Defect caught: a member saves a change after the administrator opened
  // the item, and the approval publishes and mails text nobody read.
  it('refuses an approval read before the member changed it, publishing and mailing nothing', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, { publish_to: 'list' });
    const pageBefore = await request(createApp()).get(`/admin/work-queue/${itemId}`).set('Cookie', cookieFor(ADMIN));
    const seen = /name="seen_version" value="(\d+)"/.exec(pageBefore.text)![1]!;
    // The member's own save from their form.
    db.prepare("UPDATE member_announcements SET body_text = 'Changed after it was read', version = version + 1 WHERE id = ?").run(annId);
    const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    const outboxBefore = count('outbox_emails');
    const archivesBefore = count('email_archives');

    const res = await approve(itemId, `${UNTICKED}&seen_version=${seen}`);
    expect(res.status).toBe(422);
    expect(annRow(annId).status).toBe('pending');
    expect(itemRow(itemId).status).toBe('open');
    expect(count('outbox_emails')).toBe(outboxBefore);
    expect(count('email_archives')).toBe(archivesBefore);

    // Read again, it approves.
    const again = await approve(itemId, UNTICKED);
    expect(again.status).toBe(303);
    expect(annRow(annId).status).toBe('approved');
  });
});

describe('approving', () => {
  // Defect caught: approval sends nothing, sends under the administrator's
  // name or nobody's, so a subscriber takes a member's words for IFPA's own,
  // tells the subscriber nothing about managing the emails, leaves the item
  // open, puts the member's words in the ledger, or never tells the member.
  it('sends it to the list under the member\'s name and records every side of it', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Approved and out', body_text: 'Meet at the park.\n\nBring a bag.' });
    const res = await approve(itemId, UNTICKED);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/work-queue');

    const mail = listMail('Approved and out');
    expect(mail.map((m) => m.recipient_member_id).sort()).toEqual([SUB_ONE, SUB_TWO]);
    for (const m of mail) {
      expect(m.from_identity).toBe('Annie Author via IFPA Announcements <announce@footbag.org>');
      expect(m.stream).toBe('bulk');
      expect(m.body_text).toBe(`Meet at the park.\n\nBring a bag.${FOOTER}`);
    }

    const ann = annRow(annId);
    expect(ann.status).toBe('approved');
    expect(ann.decided_by_member_id).toBe(ADMIN);
    // The archive names the member by id, which erasure clears, so its sender
    // is the address alone; its text is the text subscribers got.
    const archive = db.prepare(
      'SELECT archive_type, sender_member_id, recipient_count, from_identity, body_text FROM email_archives WHERE id = ?',
    ).get(ann.email_archive_id);
    expect(archive).toEqual({
      archive_type: 'announce', sender_member_id: AUTHOR, recipient_count: 2,
      from_identity: 'announce@footbag.org', body_text: `Meet at the park.\n\nBring a bag.${FOOTER}`,
    });

    expect(itemRow(itemId)).toEqual({ status: 'resolved', decision_label: 'approved' });

    const audit = auditsFor(annId, 'announce.approved');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_type).toBe('admin');
    expect(audit[0]!.actor_member_id).toBe(ADMIN);
    expect(JSON.parse(audit[0]!.metadata_json)).toMatchObject({ archiveId: ann.email_archive_id, limitOverridden: false });
    expect(JSON.stringify(audit)).not.toContain('Approved and out');
    // The list send's own record names the administrator who acted.
    const sent = db.prepare(
      "SELECT actor_type, actor_member_id FROM audit_entries WHERE action_type = 'mailing_list.broadcast_sent' AND metadata_json LIKE ?",
    ).all(`%${ann.email_archive_id}%`) as Array<{ actor_type: string; actor_member_id: string }>;
    expect(sent).toEqual([{ actor_type: 'admin', actor_member_id: ADMIN }]);

    const notice = memberMail('announce_approved');
    expect(notice.length).toBeGreaterThanOrEqual(1);
    expect(notice.at(-1)!.body_text).toContain('Approved and out');
    // The list alone: no Community post, and the email links none.
    expect(ann.news_item_id).toBeNull();
    expect(postsBy(AUTHOR)).toBe(0);
    expect(notice.at(-1)!.body_text).not.toContain('/news/');
  });

  // Defect caught: a feed-only approval still mails the list, publishes no
  // post, credits the administrator as author, or the member is never given
  // the link.
  it('publishes a feed-only announcement as a Community post, with no email to the list', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, {
      subject: 'Feed only news', body_text: 'The **new** club meets Tuesdays.', publish_to: 'feed',
    });
    const res = await approve(itemId, UNTICKED);
    expect(res.status).toBe(303);

    const ann = annRow(annId);
    expect(ann.status).toBe('approved');
    expect(ann.email_archive_id).toBeNull();
    expect(listMail('Feed only news')).toHaveLength(0);
    expect(db.prepare("SELECT COUNT(*) AS c FROM email_archives WHERE subject = 'Feed only news'").get()).toEqual({ c: 0 });

    expect(newsRow(ann.news_item_id)).toEqual({
      news_type: 'community_post', title: 'Feed only news', body: 'The **new** club meets Tuesdays.',
      author_member_id: AUTHOR, is_public: 1, entity_type: null, entity_id: null,
    });
    expect(JSON.parse(auditsFor(annId, 'announce.approved')[0]!.metadata_json))
      .toMatchObject({ publishTo: 'feed', archiveId: null, newsItemId: ann.news_item_id });

    // Public at once, labelled Community, with its Markdown rendered.
    const page = await request(createApp()).get(newsItemPath(db, ann.news_item_id!));
    expect(page.status).toBe(200);
    expect(page.text).toContain('<strong>new</strong>');
    expect(page.text).toContain('Community');
    const feed = await request(createApp()).get('/news');
    expect(feed.text).toContain(newsItemPath(db, ann.news_item_id!));

    const notice = memberMail('announce_approved');
    expect(notice).toHaveLength(1);
    expect(notice[0]!.body_text).toContain(newsItemPath(db, ann.news_item_id!));
  });

  // Defect caught: a blog approval mails the list, publishes into the news
  // feed instead of the blog, drops the member as author, or the email links
  // the member to a news page that does not show the post.
  it('publishes a blog-only announcement as a blog post under its author, with no email to the list', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, {
      subject: 'My own view', body_text: 'I think *kicking* is great.', publish_to: 'blog',
    });
    expect((await approve(itemId, UNTICKED)).status).toBe(303);

    const ann = annRow(annId);
    expect(ann.status).toBe('approved');
    expect(ann.email_archive_id).toBeNull();
    expect(listMail('My own view')).toHaveLength(0);
    expect(newsRow(ann.news_item_id)).toEqual({
      news_type: 'blog_post', title: 'My own view', body: 'I think *kicking* is great.',
      author_member_id: AUTHOR, is_public: 1, entity_type: null, entity_id: null,
    });
    expect(postsBy(AUTHOR)).toBe(0);

    const post = await request(createApp()).get(newsItemPath(db, ann.news_item_id!));
    expect(post.status).toBe(200);
    expect(post.text).toContain(AUTHOR_NAME);
    expect((await request(createApp()).get(newsItemPath(db, ann.news_item_id!).replace(`/blog/${AUTHOR_SLUG}/`, '/news/'))).status).toBe(404);

    const notice = memberMail('announce_approved');
    expect(notice).toHaveLength(1);
    expect(notice[0]!.body_text).toContain(newsItemPath(db, ann.news_item_id!));
    expect(notice[0]!.body_text).not.toContain('/news/');
  });

  // Defect caught: an approval for the list and the blog publishes to only one.
  it('publishes to the list and the blog in one approval', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'List and blog', publish_to: 'list_blog' });
    expect((await approve(itemId, UNTICKED)).status).toBe(303);
    const ann = annRow(annId);
    const mail = listMail('List and blog');
    expect(mail.map((m) => m.recipient_member_id).sort()).toEqual([SUB_ONE, SUB_TWO]);
    expect(newsRow(ann.news_item_id)?.news_type).toBe('blog_post');
    // The note on managing emails belongs to the email, never to the post.
    expect(mail.every((m) => m.body_text.endsWith(FOOTER))).toBe(true);
    expect(newsRow(ann.news_item_id)?.body).not.toContain('Email Preferences');
  });

  // Defect caught: an approval for both places publishes to only one of them.
  it('publishes to both places in one approval', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Both places', publish_to: 'both' });
    expect((await approve(itemId, UNTICKED)).status).toBe(303);
    const ann = annRow(annId);
    expect(listMail('Both places').map((m) => m.recipient_member_id).sort()).toEqual([SUB_ONE, SUB_TWO]);
    expect(ann.email_archive_id).not.toBeNull();
    expect(newsRow(ann.news_item_id)?.news_type).toBe('community_post');
    const notice = memberMail('announce_approved');
    expect(notice).toHaveLength(1);
    expect(notice[0]!.body_text).toContain(newsItemPath(db, ann.news_item_id!));
  });

  // Defect caught: a feed-only announcement is refused because nobody is on
  // the list, although no email is part of it.
  it('approves a feed-only announcement when nobody is subscribed to the list', async () => {
    db.prepare('DELETE FROM mailing_list_subscriptions').run();
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'No list needed', publish_to: 'feed' });
    expect((await approve(itemId, UNTICKED)).status).toBe(303);
    expect(annRow(annId).status).toBe('approved');
    expect(postsBy(AUTHOR)).toBe(1);
  });

  // Defect caught: a refused approval for both places still leaves the post
  // standing, so the feed shows what the list never got and the
  // announcement is still waiting.
  it('publishes no post when the list half of a both approval is refused', async () => {
    db.prepare('DELETE FROM mailing_list_subscriptions').run();
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Half refused', publish_to: 'both' });
    expect((await approve(itemId, UNTICKED)).status).toBe(422);
    expect(annRow(annId).status).toBe('pending');
    expect(postsBy(AUTHOR)).toBe(0);
  });

  // Defect caught: a double click on a feed approval publishes the post twice.
  it('publishes one post when a feed approval is submitted twice', async () => {
    const { itemId } = seedHeld(AUTHOR, { subject: 'Feed twice', publish_to: 'feed' });
    expect((await approve(itemId, UNTICKED)).status).toBe(303);
    const again = await approve(itemId, UNTICKED);
    expect(again.status).toBe(303);
    expect(flashValueOf(again)).toMatch(/^work_queue_resolved:/);
    expect(postsBy(AUTHOR)).toBe(1);
    expect(memberMail('announce_approved')).toHaveLength(1);
  });

  // Defect caught: a double click mails the list twice or files a second
  // approval.
  it('sends once when approved twice, reporting the first approval', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Twice clicked' });
    expect((await approve(itemId, UNTICKED)).status).toBe(303);
    const again = await approve(itemId, UNTICKED);
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe('/admin/work-queue');
    // The administrator's own repeat reports the first approval's success.
    expect(flashValueOf(again)).toMatch(/^work_queue_resolved:/);
    expect(listMail('Twice clicked')).toHaveLength(2);
    expect(auditsFor(annId, 'announce.approved')).toHaveLength(1);
  });

  // Defect caught: a second administrator's click on an already decided
  // announcement sends it or overwrites the decision.
  it('reports a decision another administrator already made without acting', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Decided elsewhere' });
    expect((await sendBack(itemId, 'Needs a date.', OTHER_ADMIN)).status).toBe(303);
    const res = await approve(itemId, UNTICKED);
    // Answered with the closed item and the note it was sent back with, never
    // as this administrator's own success.
    expect(res.status).toBe(404);
    expect(res.text).toContain('Needs a date.');
    expect(listMail('Decided elsewhere')).toHaveLength(0);
    expect(annRow(annId).status).toBe('returned');
  });

  // Defect caught: an administrator approves their own announcement with
  // nobody else in the loop.
  it('refuses an administrator approving their own announcement and leaves it waiting', async () => {
    const { itemId, annId } = seedHeld(ADMIN, { subject: 'My own words' });
    const res = await approve(itemId, UNTICKED);
    expect(res.status).toBe(422);
    expect(res.text).toContain('class="form-error-banner"');
    expect(annRow(annId).status).toBe('pending');
    expect(itemRow(itemId).status).toBe('open');
    expect(listMail('My own words')).toHaveLength(0);
    // Another administrator can.
    expect((await approve(itemId, UNTICKED, OTHER_ADMIN)).status).toBe(303);
    expect(annRow(annId).status).toBe('approved');
  });

  // Defect caught: an author who lost organizer tier after submitting is
  // still sent for.
  it('refuses an author no longer at Tier 2 or 3', async () => {
    const { itemId, annId } = seedHeld(LAPSED, { subject: 'Lapsed author' });
    const res = await approve(itemId, UNTICKED);
    expect(res.status).toBe(422);
    expect(annRow(annId).status).toBe('pending');
    expect(listMail('Lapsed author')).toHaveLength(0);
  });

  // Defect caught: approving to a list nobody receives records a send that
  // never happened and closes the member's announcement.
  it('refuses when nobody can receive it, and leaves it waiting', async () => {
    db.prepare('DELETE FROM mailing_list_subscriptions').run();
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Into the void' });
    const res = await approve(itemId, UNTICKED);
    expect(res.status).toBe(422);
    expect(annRow(annId).status).toBe('pending');
    expect(itemRow(itemId).status).toBe('open');
    expect(db.prepare("SELECT COUNT(*) AS c FROM email_archives WHERE subject = 'Into the void'").get()).toEqual({ c: 0 });
  });
});

describe('the daily limit, counted at approval', () => {
  // Defect caught: a member gets several announcements out in one day, or the
  // override cannot be used, or is used without a trace.
  it('refuses one over the limit unless the override is ticked, which the audit row records', async () => {
    seedApproved(isoDaysFromNow(-0.5));
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Second today' });

    const refused = await approve(itemId, UNTICKED);
    expect(refused.status).toBe(422);
    expect(annRow(annId).status).toBe('pending');
    expect(listMail('Second today')).toHaveLength(0);

    const ticked = await approve(itemId, TICKED);
    expect(ticked.status).toBe(303);
    expect(annRow(annId).status).toBe('approved');
    expect(JSON.parse(auditsFor(annId, 'announce.approved')[0]!.metadata_json).limitOverridden).toBe(true);
  });

  // Defect caught: yesterday's send, or one that was sent back and never
  // went out, blocks today's.
  // Defect caught: a feed-only approval does not count, so a member gets an
  // email out the same day as a post, past the one-a-day limit.
  it('counts an approval to the news feed alone against the limit', async () => {
    seedApproved(isoDaysFromNow(-0.5), 'feed');
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'After a post' });
    expect((await approve(itemId, UNTICKED)).status).toBe(422);
    expect(annRow(annId).status).toBe('pending');
  });

  it('counts only what was approved in the last 24 hours', async () => {
    seedApproved(isoDaysFromNow(-1.1));
    insertMemberAnnouncement(db, { member_id: AUTHOR, status: 'returned', admin_comment: 'No.' });
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Only one today' });
    expect((await approve(itemId, UNTICKED)).status).toBe(303);
    expect(annRow(annId).status).toBe('approved');
    expect(JSON.parse(auditsFor(annId, 'announce.approved')[0]!.metadata_json).limitOverridden).toBe(false);
  });
});

describe('sending back', () => {
  // Defect caught: the member is never told why, gets their own body echoed
  // into a mailbox, or the item stays open.
  it('closes the item and emails the member the note, never the body', async () => {
    const { itemId, annId } = seedHeld(AUTHOR, { subject: 'Sent back one', body_text: 'Body words that stay private.' });
    const before = memberMail('announce_returned').length;
    const res = await sendBack(itemId, 'Please add the start time.');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/work-queue');

    expect(annRow(annId)).toMatchObject({ status: 'returned', admin_comment: 'Please add the start time.', decided_by_member_id: ADMIN });
    expect(itemRow(itemId)).toEqual({ status: 'resolved', decision_label: 'returned' });
    expect(listMail('Sent back one')).toHaveLength(0);

    const mail = memberMail('announce_returned');
    expect(mail).toHaveLength(before + 1);
    expect(mail.at(-1)!.body_text).toContain('Please add the start time.');
    expect(mail.at(-1)!.body_text).toContain('Sent back one');
    expect(mail.at(-1)!.body_text).not.toContain('Body words that stay private.');

    const audit = auditsFor(annId, 'announce.returned');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_member_id).toBe(ADMIN);
    expect(JSON.stringify(audit)).not.toContain('Please add the start time.');
  });

  // Defect caught: an empty or overlong note reaches the member, or the
  // refusal closes the item anyway.
  it('requires a note of at most 500 characters', async () => {
    const { itemId, annId } = seedHeld();
    expect((await sendBack(itemId, '   ')).status).toBe(422);
    expect((await sendBack(itemId, 'x'.repeat(501))).status).toBe(422);
    expect(annRow(annId).status).toBe('pending');
    expect(itemRow(itemId).status).toBe('open');
    expect((await sendBack(itemId, 'x'.repeat(500))).status).toBe(303);
    expect(annRow(annId).status).toBe('returned');
  });

  // Defect caught: a second send-back with a different note is taken for a
  // repeat of the first and reported as done, while the member only ever saw
  // the first note.
  it('does not take a changed note for a repeat of the first send-back', async () => {
    const { itemId, annId } = seedHeld();
    const first = await sendBack(itemId, 'Note A.');
    expect(flashValueOf(first)).toMatch(/^work_queue_resolved:/);
    const before = memberMail('announce_returned').length;
    const changed = await sendBack(itemId, 'Note B.');
    expect(changed.status).toBe(404);
    expect(changed.text).toContain('Note A.');
    expect(changed.text).not.toContain('Note B.');
    expect(memberMail('announce_returned')).toHaveLength(before);
    expect(annRow(annId).admin_comment).toBe('Note A.');
  });

  // Defect caught: a member's account is erased and the note about them stays
  // readable on the closed item; or one member's erasure clears another's.
  it('loses the note on the closed item with the member\'s account, and only theirs', async () => {
    const { memberService } = await import('../../src/services/memberService');
    const page = async (id: string) => (await request(createApp()).get(`/admin/work-queue/${id}`).set('Cookie', cookieFor(ADMIN))).text;
    const sentBackTo = async (memberId: string, over: { is_deceased?: 0 | 1 } = {}): Promise<string> => {
      insertMember(db, { id: memberId, slug: memberId, login_email: `${memberId}@example.com` });
      const { itemId } = seedHeld(memberId);
      await sendBack(itemId, `Leave out the phone number, ${memberId}.`);
      expect(await page(itemId)).toContain(`Leave out the phone number, ${memberId}.`);
      if (over.is_deceased) db.prepare("UPDATE members SET is_deceased = 1, deceased_at = '2026-01-02T00:00:00.000Z' WHERE id = ?").run(memberId);
      return itemId;
    };
    const erased = await sentBackTo('ar_erased');
    const deceased = await sentBackTo('ar_deceased', { is_deceased: 1 });
    const staying = await sentBackTo('ar_staying');
    expect((await memberService.purgeAccountPII('ar_erased')).status).toBe('purged');
    expect((await memberService.scrubDeceasedMemberPII('ar_deceased')).status).toBe('scrubbed');
    expect(await page(erased)).not.toContain('Leave out the phone number');
    expect(await page(deceased)).not.toContain('Leave out the phone number');
    expect(await page(staying)).toContain('Leave out the phone number, ar_staying.');
  });

  // Defect caught: a double click emails the member twice.
  it('emails once when the same send-back is submitted twice', async () => {
    const { itemId, annId } = seedHeld();
    const before = memberMail('announce_returned').length;
    expect((await sendBack(itemId, 'Twice.')).status).toBe(303);
    const again = await sendBack(itemId, 'Twice.');
    expect(again.status).toBe(303);
    expect(flashValueOf(again)).toMatch(/^work_queue_resolved:/);
    expect(memberMail('announce_returned')).toHaveLength(before + 1);
    expect(auditsFor(annId, 'announce.returned')).toHaveLength(1);
  });
});

describe('what the administrator is told about the member\'s email', () => {
  const setMailbox = (status: 'ok' | 'bounced') =>
    db.prepare('UPDATE members SET email_status = ? WHERE id = ?').run(status, AUTHOR);
  const decisions = [
    ['approval', 'announce_approved', (itemId: string) => approve(itemId, UNTICKED)],
    ['send-back', 'announce_returned', (itemId: string) => sendBack(itemId, 'Please add the date.')],
  ] as const;

  // Defect caught: the administrator is told the member was emailed when the
  // member's address bounces and nothing was queued, so nobody follows up; or
  // the repeat answers from the address as it is now, not from what the first
  // submit left.
  it.each(decisions)('claims no email when the author\'s address bounces: %s, and its repeat', async (_name, template, decide) => {
    setMailbox('bounced');
    const { itemId } = seedHeld(AUTHOR);
    const first = await decide(itemId);
    expect(first.status).toBe(303);
    expect(memberMail(template)).toHaveLength(0);
    expect(flashValueOf(first)).toBe('work_queue_resolved:quiet');

    setMailbox('ok');
    expect(flashValueOf(await decide(itemId))).toBe('work_queue_resolved:quiet');
    expect(memberMail(template)).toHaveLength(0);
  });

  // Defect caught: an email that was queued goes unreported, or its repeat
  // denies it once the address starts to bounce.
  it.each(decisions)('reports the email when one was queued: %s, and its repeat', async (_name, template, decide) => {
    const { itemId } = seedHeld(AUTHOR);
    expect(flashValueOf(await decide(itemId))).toBe('work_queue_resolved:notified');
    expect(memberMail(template)).toHaveLength(1);

    setMailbox('bounced');
    expect(flashValueOf(await decide(itemId))).toBe('work_queue_resolved:notified');
    expect(memberMail(template)).toHaveLength(1);
  });

  // Defect caught: with the email switched off, the administrator is still
  // told the member received their note.
  it('claims no email when the send-back email is switched off', async () => {
    db.prepare("UPDATE email_templates SET is_enabled = 0 WHERE template_key = 'announce_returned'").run();
    try {
      const { itemId } = seedHeld(AUTHOR);
      expect(flashValueOf(await sendBack(itemId, 'Please add the date.'))).toBe('work_queue_resolved:quiet');
      expect(memberMail('announce_returned')).toHaveLength(0);
    } finally {
      db.prepare("UPDATE email_templates SET is_enabled = 1 WHERE template_key = 'announce_returned'").run();
    }
  });
});

describe('the shared resolve rate limit', () => {
  // Defect caught: a repeat spends a slot, so the administrator is throttled
  // for clicking twice; or the limit is not enforced on these decisions.
  it('spends no slot on a repeat and answers 429 with Retry-After past the limit', async () => {
    const rl = await import('../../src/services/rateLimitService');
    rl.resetRateLimitForTests();
    insertSystemConfig(db, { config_key: 'work_queue_resolve_rate_limit_per_hour', value_json: '1' });
    try {
      const a = seedHeld(AUTHOR, { subject: 'Within the limit' });
      expect((await approve(a.itemId, UNTICKED)).status).toBe(303);
      expect((await approve(a.itemId, UNTICKED)).status).toBe(303);

      const b = seedHeld(AUTHOR, { subject: 'Past the limit' });
      const blocked = await sendBack(b.itemId, 'Too many.');
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
      expect(annRow(b.annId).status).toBe('pending');
    } finally {
      insertSystemConfig(db, { config_key: 'work_queue_resolve_rate_limit_per_hour', value_json: '120' });
      rl.resetRateLimitForTests();
    }
  });
});
