/**
 * The community announcement an organizer-tier member submits for review.
 *
 * Contract verified:
 *   - the surface is organizer-tier and owner-only: a signed-out visitor, a
 *     Tier 1 member, and a member reaching for someone else's path are all
 *     refused, the last as a 404 so the path cannot be used to discover slugs
 *   - submitting holds the announcement and raises one review item for the
 *     moderation area; nothing reaches the list or the archive
 *   - the form requires the Community Standards agreement tick; without it the
 *     submit is refused with the subject and body kept, and the corrected form
 *     goes through
 *   - a member may have one announcement awaiting review; a second is refused
 *     with the text kept
 *   - the form asks where the announcement is published (the announce list,
 *     the news feed, or both), refuses neither, keeps the choice across a
 *     refusal and on a sent-back one, and holds a subject for the feed to a
 *     news title's length
 *   - a link may preset the list or the blog on a fresh form, never the feed,
 *     and never over a sent-back announcement's own places
 *   - a preview shows the announcement as each chosen place would carry it,
 *     refuses what a submit would refuse apart from a missing agreement tick,
 *     keeps the whole form, and stores nothing
 *   - the same rendered form submitted twice holds one announcement
 *   - one sent back opens in the form with its text and the administrator's note
 *   - an after-event summary sent back or withdrawn reopens with its event
 *     chosen while that event still owes its summary
 *   - the shortcut appears on an organizer's profile and not on a Tier 1 one
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { newsItemPath } from '../fixtures/newsItemPath';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import BetterSqlite3 from 'better-sqlite3';
import { Window } from 'happy-dom';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { isoDaysFromNow } from '../fixtures/clock';
import {
  insertEvent,
  insertEventOrganizer,
  insertMember,
  insertMailingListSubscription,
  insertMemberAnnouncement,
  insertMemberTierGrant,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3096');

const ORGANIZER   = 'an_org_001';
const ORG_SLUG    = 'an_organizer';
const PLAIN       = 'an_plain_001';
const PLAIN_SLUG  = 'an_plain';
const SUB_ONE     = 'an_sub_001';

const ANNOUNCE = `/members/${ORG_SLUG}/announce`;

let createApp: Awaited<ReturnType<typeof importApp>>;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let WORK_QUEUE_TASK_TYPES: typeof import('../../src/services/workQueueTaskTypes').WORK_QUEUE_TASK_TYPES;

function organizerCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ORGANIZER })}`;
}
function plainCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: PLAIN })}`;
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface HeldRow { id: string; subject: string; body_text: string; status: string }

function heldRows(): HeldRow[] {
  return withDb((db) => db.prepare(
    'SELECT id, subject, body_text, status FROM member_announcements WHERE member_id = ? ORDER BY created_at, id',
  ).all(ORGANIZER) as HeldRow[]);
}

function reviewItems(): Array<{ entity_type: string; entity_id: string; reason_text: string | null; detail_text: string | null }> {
  return withDb((db) => db.prepare(
    `SELECT entity_type, entity_id, reason_text, detail_text FROM work_queue_items
      WHERE task_type = 'announcement_review' AND status = 'open'`,
  ).all() as Array<{ entity_type: string; entity_id: string; reason_text: string | null; detail_text: string | null }>);
}

function listMailCount(): number {
  return withDb((db) => (db.prepare(
    "SELECT COUNT(*) AS c FROM outbox_emails WHERE mailing_list_id = 'announce'",
  ).get() as { c: number }).c);
}

function archiveCount(): number {
  return withDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM email_archives').get() as { c: number }).c);
}

/** The send token the rendered form carries. */
function tokenFrom(html: string): string {
  const m = html.match(/name="sendToken" value="([^"]+)"/);
  if (!m) throw new Error('announce form carried no send token');
  return m[1]!;
}

async function formToken(): Promise<string> {
  const form = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
  return tokenFrom(form.text);
}

/** The body a browser posts for the form as rendered, each box ticked or not:
 *  the hidden "0" always, then the box's "1" when ticked. The places default
 *  to the announce list alone. */
function formBody(
  fields: { subject: string; bodyText: string; sendToken: string },
  ticked: boolean,
  places: { list?: boolean; feed?: boolean; blog?: boolean } = { list: true },
): string {
  const p = new URLSearchParams({ sendToken: fields.sendToken, subject: fields.subject, bodyText: fields.bodyText });
  p.append('agree', '0');
  if (ticked) p.append('agree', '1');
  p.append('publishList', '0');
  if (places.list) p.append('publishList', '1');
  p.append('publishFeed', '0');
  if (places.feed) p.append('publishFeed', '1');
  p.append('publishBlog', '0');
  if (places.blog) p.append('publishBlog', '1');
  return p.toString();
}

function postCount(): number {
  return withDb((db) => (db.prepare(
    "SELECT COUNT(*) AS c FROM news_items WHERE news_type IN ('blog_post','community_post')",
  ).get() as { c: number }).c);
}

function postReviews(): Array<{ entity_id: string; reason_text: string | null }> {
  return withDb((db) => db.prepare(
    "SELECT entity_id, reason_text FROM work_queue_items WHERE task_type = 'member_post_review' AND status = 'open'",
  ).all() as Array<{ entity_id: string; reason_text: string | null }>);
}

function heldPlaces(): string[] {
  return withDb((db) => (db.prepare(
    'SELECT publish_to FROM member_announcements WHERE member_id = ? ORDER BY created_at, id',
  ).all(ORGANIZER) as Array<{ publish_to: string }>).map((r) => r.publish_to));
}

function submit(body: string) {
  return request(createApp()).post(ANNOUNCE).set('Cookie', organizerCookie()).type('form').send(body);
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ORGANIZER, slug: ORG_SLUG,   login_email: 'an-org@example.com' });
  insertMember(db, { id: PLAIN,     slug: PLAIN_SLUG, login_email: 'an-plain@example.com' });
  // Tier is held in the append-only grant ledger the tier predicates read, not
  // on the member row.
  insertMemberTierGrant(db, {
    member_id: ORGANIZER, new_tier_status: 'tier2',
    new_underlying_tier_status: 'tier2', reason_code: 'purchase.tier2',
  });
  insertMemberTierGrant(db, {
    member_id: PLAIN, new_tier_status: 'tier1',
    new_underlying_tier_status: 'tier1', reason_code: 'purchase.tier1',
  });
  insertMember(db, { id: SUB_ONE, slug: 'an_sub_one', login_email: 'an-one@example.com' });
  insertMailingListSubscription(db, { member_id: SUB_ONE, list_slug: 'announce', status: 'subscribed' });
  db.close();
  createApp = await importApp();
  WORK_QUEUE_TASK_TYPES = (await import('../../src/services/workQueueTaskTypes')).WORK_QUEUE_TASK_TYPES;
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => {
    db.prepare("DELETE FROM work_queue_items WHERE task_type IN ('announcement_review','member_post_review')").run();
    db.prepare('DELETE FROM member_announcements').run();
    db.prepare('DELETE FROM news_items').run();
    db.prepare('DELETE FROM outbox_emails').run();
  });
});

describe('who may submit an announcement', () => {
  it('sends an unauthenticated visitor to sign in', async () => {
    const res = await request(createApp()).get(ANNOUNCE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  it('refuses a Tier 1 member posting an announcement, and holds nothing', async () => {
    const res = await request(createApp())
      .post(`/members/${PLAIN_SLUG}/announce`).set('Cookie', plainCookie()).type('form')
      .send(formBody({ subject: 'Not mine to send', bodyText: 'Body', sendToken: 'tok-plain' }, true));
    expect(res.status).toBe(403);
    expect(withDb((db) => db.prepare('SELECT COUNT(*) AS c FROM member_announcements').get())).toEqual({ c: 0 });
  });

  // Defect caught: a Tier 1 organizer, asked for their event's summary, sends
  // it themselves by marking an announcement as the summary, or an attempt
  // clears what the event still owes.
  it('refuses the after-event summary from an organizer below Tier 2, and the event still owes it', async () => {
    const eventId = withDb((db) => {
      const id = insertEvent(db, {
        title: 'Summary Owed Open', status: 'completed', sanction_status: 'approved',
        start_date: isoDaysFromNow(-6).slice(0, 10), end_date: isoDaysFromNow(-5).slice(0, 10),
      });
      insertEventOrganizer(db, id, PLAIN);
      return id;
    });
    const summary = `${formBody({ subject: 'How it went', bodyText: 'Forty players.', sendToken: 'tok-summary' }, true)}&summaryEventId=${eventId}`;
    const res = await request(createApp())
      .post(`/members/${PLAIN_SLUG}/announce`).set('Cookie', plainCookie()).type('form').send(summary);
    expect(res.status).toBe(403);
    expect(withDb((db) => db.prepare('SELECT COUNT(*) AS c FROM member_announcements').get())).toEqual({ c: 0 });
    expect(withDb((db) => db.prepare("SELECT COUNT(*) AS c FROM work_queue_items WHERE task_type = 'announcement_review'").get())).toEqual({ c: 0 });
  });

  it('404s an organizer reaching for another member\'s announce form', async () => {
    const res = await request(createApp())
      .get(`/members/${PLAIN_SLUG}/announce`).set('Cookie', organizerCookie());
    expect(res.status).toBe(404);
  });

  // Defect caught: a field repeated by a hand-made request goes in with
  // whichever value the code read, or the refused form loses the message.
  it('refuses a field posted twice at 422, keeps the message, and holds nothing', async () => {
    const res = await submit('subject=One&subject=Two&bodyText=Kept+typed+message&sendToken=tok-shape&agree=0&agree=1&publishList=0&publishList=1');
    expect(res.status).toBe(422);
    expect(res.text).toContain('Kept typed message');
    expect(heldRows()).toHaveLength(0);
  });
});

describe('the announce form', () => {
  // Defect caught: the form has no agreement box, so no submit a member can
  // make from the page is ever accepted; or the box posts somewhere else.
  it('carries the agreement box linking the Community Standards, posting to the member\'s own path', async () => {
    const res = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`action="${ANNOUNCE}"`);
    expect(res.text).toMatch(/<input type="checkbox" id="agree" name="agree" value="1"/);
    expect(res.text).toContain('href="/community-standards"');
    expect(res.text).toContain('data-volunteer-notice');
    // One subscriber is counted in the singular.
    expect(res.text).toContain('1 member currently receives these.');
    // The form asks where to publish, with neither place chosen for the member.
    expect(res.text).toMatch(/<input type="checkbox" id="publishList" name="publishList" value="1"\s*\/>/);
    expect(res.text).toMatch(/<input type="checkbox" id="publishFeed" name="publishFeed" value="1"\s*\/>/);
    expect(res.text).toMatch(/<input type="checkbox" id="publishBlog" name="publishBlog" value="1"\s*\/>/);
  });
});

describe('where an announcement is published', () => {
  // Defect caught: a submit choosing no place is held, and approving it would
  // publish nowhere; or the refusal drops the text, so the member retypes it.
  it('refuses a submit choosing neither place, keeping the text, and takes the corrected form', async () => {
    const fields = { subject: 'Jam on Sunday', bodyText: 'Kept across the refusal', sendToken: await formToken() };
    const refused = await submit(formBody(fields, true, {}));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('class="form-error-banner"');
    expect(refused.text).toContain('Kept across the refusal');
    expect(heldRows()).toHaveLength(0);

    const corrected = await submit(formBody({ ...fields, sendToken: tokenFrom(refused.text) }, true, { feed: true }));
    expect(corrected.status).toBe(303);
    expect(heldPlaces()).toEqual(['feed']);
  });

  // Defect caught: the member's choice is lost, so an approval publishes to
  // the wrong place.
  it('holds the places chosen: both boxes as both', async () => {
    const res = await submit(formBody(
      { subject: 'Both ways', bodyText: 'Body', sendToken: await formToken() }, true, { list: true, feed: true },
    ));
    expect(res.status).toBe(303);
    expect(heldPlaces()).toEqual(['both']);
  });

  // Defect caught: a refusal re-renders with the member's places unticked, so
  // resubmitting the page as rendered is refused again or goes somewhere else.
  it('keeps the ticked places across a refusal', async () => {
    const refused = await submit(formBody(
      { subject: '', bodyText: 'Body', sendToken: await formToken() }, true, { feed: true },
    ));
    expect(refused.status).toBe(422);
    expect(refused.text).toMatch(/name="publishFeed" value="1" checked/);
    expect(refused.text).not.toMatch(/name="publishList" value="1" checked/);
  });

  // Defect caught: a subject too long for a news title is held for the feed,
  // and its approval then fails on the post's own rules.
  it('refuses a subject longer than a news title when the feed is chosen, and holds it for the list alone', async () => {
    // A news title holds 200 characters; the email subject holds 300.
    const subject = 'x'.repeat(201);
    const refused = await submit(formBody({ subject, bodyText: 'Body', sendToken: await formToken() }, true, { feed: true }));
    expect(refused.status).toBe(422);
    expect(heldRows()).toHaveLength(0);

    const fits = await submit(formBody({ subject: 'x'.repeat(200), bodyText: 'Body', sendToken: await formToken() }, true, { feed: true }));
    expect(fits.status).toBe(303);
    withDb((db) => db.prepare('DELETE FROM member_announcements').run());

    const listOnly = await submit(formBody({ subject, bodyText: 'Body', sendToken: await formToken() }, true, { list: true }));
    expect(listOnly.status).toBe(303);
    expect(heldPlaces()).toEqual(['list']);
  });

  // Defect caught: the body loses its indentation, so a nested Markdown list
  // or an indented line in the email arrives flattened.
  it('keeps each line\'s leading spaces in the held body', async () => {
    const bodyText = 'Schedule:\n\n- Saturday\n  - Net at noon\n- Sunday';
    expect((await submit(formBody({ subject: 'Indented', bodyText, sendToken: await formToken() }, true, { feed: true }))).status).toBe(303);
    expect(heldRows()[0]!.body_text).toBe(bodyText);
  });

  // Defect caught: a resubmit of one form with its places changed is taken
  // for the first submit, so the change is silently dropped.
  it('does not take a resubmit with changed places for a post already published', async () => {
    const token = await formToken();
    const fields = { subject: 'Changed places', bodyText: 'Body', sendToken: token };
    expect((await submit(formBody(fields, true, { blog: true }))).status).toBe(303);
    const changed = await submit(formBody(fields, true, { list: true }));
    expect(changed.status).toBe(422);
    expect(heldPlaces()).toEqual(['blog']);
    expect(reviewItems()).toHaveLength(0);
    expect(postCount()).toBe(1);
  });

  // Defect caught: the list with the blog goes up unreviewed, mailing the
  // list with no administrator having read it.
  it('holds the list with the blog for review, publishing nothing', async () => {
    expect((await submit(formBody(
      { subject: 'My view, mailed', bodyText: 'Body', sendToken: await formToken() }, true, { list: true, blog: true },
    ))).status).toBe(303);
    expect(heldPlaces()).toEqual(['list_blog']);
    expect(heldRows()[0]!.status).toBe('pending');
    expect(reviewItems()).toHaveLength(1);
    expect(postCount()).toBe(0);
  });

  // Defect caught: a post is held for the news feed and the blog together, so
  // one approval publishes the same words in two homes; or the refusal drops
  // the member's choices and the corrected form cannot be sent.
  it('refuses the news feed and the blog together, keeping both ticked, and takes the corrected form', async () => {
    const fields = { subject: 'Two homes', bodyText: 'Kept across the refusal', sendToken: await formToken() };
    const refused = await submit(formBody(fields, true, { feed: true, blog: true }));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('class="form-error-banner"');
    // The refusal names the conflict, not a missing place the member did choose.
    const { FEED_AND_BLOG } = await import('../../src/services/broadcastService');
    expect(refused.text).toContain(FEED_AND_BLOG);
    expect(refused.text).toMatch(/name="publishFeed" value="1" checked/);
    expect(refused.text).toMatch(/name="publishBlog" value="1" checked/);
    expect(heldRows()).toHaveLength(0);

    const corrected = await submit(formBody({ ...fields, sendToken: tokenFrom(refused.text) }, true, { blog: true }));
    expect(corrected.status).toBe(303);
    expect(heldPlaces()).toEqual(['blog']);
  });

  // Defect caught: a subject too long for a post title is held for the blog,
  // and its approval then fails on the post's own rules.
  it('refuses a subject longer than a news title when the blog is chosen', async () => {
    const refused = await submit(formBody({ subject: 'x'.repeat(201), bodyText: 'Body', sendToken: await formToken() }, true, { blog: true }));
    expect(refused.status).toBe(422);
    expect(heldRows()).toHaveLength(0);
  });

  // Defect caught: a sent-back blog announcement reopens without the blog
  // ticked, so resubmitting it as rendered sends it nowhere or elsewhere.
  it('reopens a sent-back blog announcement with the blog ticked', async () => {
    withDb((db) => insertMemberAnnouncement(db, {
      member_id: ORGANIZER, subject: 'Returned post', body_text: 'Body', status: 'returned',
      admin_comment: 'Shorten it.', publish_to: 'list_blog',
    }));
    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    expect(page.text).toMatch(/name="publishBlog" value="1" checked/);
    expect(page.text).toMatch(/name="publishList" value="1" checked/);
    expect(page.text).not.toMatch(/name="publishFeed" value="1" checked/);
  });

  // Defect caught: a sent-back announcement reopens with no places ticked, so
  // the member has to remember and re-choose where it was going.
  it('reopens a sent-back announcement with its places ticked', async () => {
    withDb((db) => insertMemberAnnouncement(db, {
      member_id: ORGANIZER, subject: 'Returned', body_text: 'Body', status: 'returned',
      admin_comment: 'Shorten it.', publish_to: 'feed',
    }));
    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    expect(page.text).toMatch(/name="publishFeed" value="1" checked/);
    expect(page.text).not.toMatch(/name="publishList" value="1" checked/);
  });

  // Defect caught: the blog page's "write a blog post" link opens a form with
  // nothing ticked, or the wrong place ticked, so the member's post goes to
  // the announce list or nowhere.
  it('ticks the place a link asked for on a fresh form, and only that place', async () => {
    const blog = await request(createApp()).get(`${ANNOUNCE}?place=blog`).set('Cookie', organizerCookie());
    expect(blog.text).toMatch(/name="publishBlog" value="1" checked/);
    expect(blog.text).not.toMatch(/name="publishList" value="1" checked/);
    expect(blog.text).not.toMatch(/name="publishFeed" value="1" checked/);

    const list = await request(createApp()).get(`${ANNOUNCE}?place=list`).set('Cookie', organizerCookie());
    expect(list.text).toMatch(/name="publishList" value="1" checked/);
    expect(list.text).not.toMatch(/name="publishBlog" value="1" checked/);
  });

  // Defect caught: a crafted place ticks a box the member never chose, or the
  // feed, which a link never presets.
  it('ignores a place a link may not preset', async () => {
    for (const place of ['feed', 'bogus']) {
      const page = await request(createApp()).get(`${ANNOUNCE}?place=${place}`).set('Cookie', organizerCookie());
      expect(page.text, place).not.toMatch(/value="1" checked/);
    }
  });

  // Defect caught: following a link overrides a sent-back announcement's own
  // places, so resubmitting it as rendered publishes it somewhere else.
  it('keeps a sent-back announcement\'s places over a link\'s preset', async () => {
    withDb((db) => insertMemberAnnouncement(db, {
      member_id: ORGANIZER, subject: 'Returned', body_text: 'Body', status: 'returned',
      admin_comment: 'Shorten it.', publish_to: 'feed',
    }));
    const page = await request(createApp()).get(`${ANNOUNCE}?place=blog`).set('Cookie', organizerCookie());
    expect(page.text).toMatch(/name="publishFeed" value="1" checked/);
    expect(page.text).not.toMatch(/name="publishBlog" value="1" checked/);
  });
});

describe('submitting an announcement', () => {
  // Defect caught: a post whose title makes no address goes up, the member is not
  // shown which words to change, or an email only for the announce list is held
  // to the rule for published posts.
  it('refuses a blog or news title no address can hold, quoting it, but not a list-only subject', async () => {
    const foreign = { subject: 'Jam in 東京', bodyText: 'See you there.' };
    const before = postCount();
    for (const places of [{ blog: true }, { feed: true }]) {
      const res = await submit(formBody({ ...foreign, sendToken: await formToken() }, true, places));
      expect(res.status, JSON.stringify(places)).toBe(422);
      expect(res.text).toMatch(/(&quot;|")東京(&quot;|")/);
    }
    expect(postCount()).toBe(before);
    expect(heldRows()).toHaveLength(0);
    expect((await submit(formBody({ ...foreign, sendToken: await formToken() }, true))).status).toBe(303);
  });

  // Defect caught: the announcement still goes straight to the list, or is
  // held with no review item, so nobody ever sees it.
  it('holds it for review with one review item and sends nothing', async () => {
    const res = await submit(formBody({ subject: 'Worlds is open', bodyText: 'Registration opens Monday.', sendToken: await formToken() }, true));

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(ANNOUNCE);
    expect(flashValueOf(res)).toBe('announce_result:submitted');

    const held = heldRows();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ subject: 'Worlds is open', body_text: 'Registration opens Monday.', status: 'pending' });

    const items = reviewItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.entity_type).toBe('member_announcement');
    expect(items[0]!.entity_id).toBe(held[0]!.id);
    // The queue row carries none of the member's words.
    expect(items[0]!.reason_text).toBeNull();
    expect(items[0]!.detail_text).toBeNull();
    expect(WORK_QUEUE_TASK_TYPES.announcement_review!.kind).toBe('waiting');
    expect(WORK_QUEUE_TASK_TYPES.announcement_review!.routeTopic).toBe('moderation');

    expect(listMailCount()).toBe(0);
    expect(archiveCount()).toBe(0);

    // The member lands on the form told it was submitted.
    const page = await request(createApp()).get(ANNOUNCE)
      .set('Cookie', `${organizerCookie()}; ${flashCookieOf(res)}`);
    expect(page.text).toContain('class="form-success-banner"');
  });

  // Defect caught: the box is not enforced, or a refusal loses what the
  // member typed, or the corrected form is still refused.
  it('refuses a submit without the tick, keeping the text, and takes the corrected form', async () => {
    const token = await formToken();
    const fields = { subject: 'Club night', bodyText: 'Kept across the refusal', sendToken: token };

    const refused = await submit(formBody(fields, false));
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('value="Club night"');
    expect(refused.text).toContain('Kept across the refusal');
    expect(refused.text).toContain('class="form-error-banner"');
    expect(refused.text).not.toMatch(/name="agree" value="1" checked/);
    expect(heldRows()).toHaveLength(0);

    // Resubmitted as rendered, with the box ticked.
    const corrected = await submit(formBody({ ...fields, sendToken: tokenFrom(refused.text) }, true));
    expect(corrected.status).toBe(303);
    expect(heldRows()).toHaveLength(1);
  });

  it('refuses a submit with no subject and keeps the text and the tick', async () => {
    const res = await submit(formBody({ subject: '', bodyText: 'Kept across the failure', sendToken: await formToken() }, true));
    expect(res.status).toBe(422);
    expect(res.text).toMatch(/Subject: required/);
    expect(res.text).toContain('Kept across the failure');
    expect(res.text).toMatch(/name="agree" value="1" checked/);
    expect(heldRows()).toHaveLength(0);
  });

  // Defect caught: a double click holds two copies and raises two review items.
  it('holds one announcement when the same form is submitted twice, reporting the first submit', async () => {
    const body = formBody({ subject: 'Once only', bodyText: 'Body', sendToken: await formToken() }, true);
    const first = await submit(body);
    const second = await submit(body);
    expect(first.status).toBe(303);
    expect(second.status).toBe(303);
    expect(flashValueOf(second)).toBe('announce_result:submitted');
    expect(heldRows()).toHaveLength(1);
    expect(reviewItems()).toHaveLength(1);
  });

  // Defect caught: a member queues several announcements before anyone has
  // looked at the first, or cannot correct the one waiting.
  it('reopens the waiting announcement and changes it in place, keeping one review item', async () => {
    expect((await submit(formBody({ subject: 'First', bodyText: 'Body one', sendToken: await formToken() }, true))).status).toBe(303);

    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    expect(page.text).toContain('data-announce-pending');
    expect(page.text).toContain('value="First"');
    expect(page.text).toContain('Body one');
    expect(page.text).toMatch(/name="publishList" value="1" checked/);
    expect(page.text).toContain(`action="${ANNOUNCE}/withdraw"`);

    // Resubmitted as rendered, with the body changed and the feed added.
    const saved = await submit(formBody({ subject: 'First', bodyText: 'Body changed', sendToken: tokenFrom(page.text) }, true, { list: true, feed: true }));
    expect(saved.status).toBe(303);
    expect(saved.headers.location).toBe(ANNOUNCE);
    expect(flashValueOf(saved)).toBe('announce_result:saved');
    const held = heldRows();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ body_text: 'Body changed', status: 'pending' });
    expect(heldPlaces()).toEqual(['both']);
    expect(reviewItems()).toHaveLength(1);
    expect(listMailCount()).toBe(0);

    // The same save submitted twice reports the save and changes nothing more.
    const again = await submit(formBody({ subject: 'First', bodyText: 'Body changed', sendToken: tokenFrom(page.text) }, true, { list: true, feed: true }));
    expect(again.status).toBe(303);
    expect(flashValueOf(again)).toBe('announce_result:saved');
    expect(heldRows()).toHaveLength(1);
  });

  // Defect caught: a waiting announcement changed to the blog alone goes up
  // unreviewed although an administrator is already reading it.
  it('keeps a waiting announcement waiting when it is changed to the blog alone', async () => {
    expect((await submit(formBody({ subject: 'Held', bodyText: 'Body', sendToken: await formToken() }, true))).status).toBe(303);
    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    const saved = await submit(formBody({ subject: 'Held', bodyText: 'Body', sendToken: tokenFrom(page.text) }, true, { blog: true }));
    expect(saved.status).toBe(303);
    expect(heldRows()[0]!.status).toBe('pending');
    expect(heldPlaces()).toEqual(['blog']);
    expect(postCount()).toBe(0);
  });

  // Defect caught: a sent-back announcement leaves the member a blank form and
  // no idea why, or still counts as waiting so they cannot resubmit.
  it('opens a sent-back announcement in the form with the note, ready to resubmit', async () => {
    withDb((db) => insertMemberAnnouncement(db, {
      member_id: ORGANIZER, subject: 'Returned subject', body_text: 'Returned body text',
      status: 'returned', admin_comment: 'Please add the venue.',
    }));
    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    expect(page.text).toContain('value="Returned subject"');
    expect(page.text).toContain('Returned body text');
    expect(page.text).toContain('data-announce-returned');
    expect(page.text).toContain('Please add the venue.');
    // A note ending in its own full stop takes no second one after the quote.
    expect(page.text).not.toContain('venue.&quot;.');
    expect(page.text).not.toContain('venue.".');
    expect(page.text).not.toContain('data-announce-pending');

    const resubmit = await submit(formBody({ subject: 'Returned subject', bodyText: 'Returned body text, at the park.', sendToken: tokenFrom(page.text) }, true));
    expect(resubmit.status).toBe(303);
    expect(heldRows().map((r) => r.status)).toEqual(['returned', 'pending']);
  });
});

/** The preview cards the page shows, each place's markup by its key. */
function previewCards(html: string): Record<string, string> {
  const window = new Window();
  window.document.write(html);
  const cards = Array.from(window.document.querySelectorAll('[data-announce-preview]'));
  return Object.fromEntries(cards.map((c) => [c.getAttribute('data-announce-preview') ?? '', c.innerHTML]));
}

/** Every table's rows, so a write anywhere shows. */
function databaseContents(): Record<string, string> {
  return withDb((db) => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
    return Object.fromEntries(tables.map((t) => [
      t.name, JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all()),
    ]));
  });
}

function preview(body: string) {
  return submit(`${body}&step=preview`);
}

describe('previewing an announcement', () => {
  const MARKED_UP = { subject: 'Jam on Sunday', bodyText: 'Bring **shoes** to the park.' };
  const LIST_FOOTER = '\n\n--\nYou received this because you subscribe to Community Announcements. To change which emails you receive, log in to footbag.org and open Email Preferences from your profile.';

  // Defect caught: a chosen place is missing from the preview, one not chosen
  // is shown, or the email and the post are drawn alike, so the member learns
  // how it looks only after everyone else has seen it.
  it('shows one card per chosen place, the email as typed and the post as formatted', async () => {
    const cases = [
      { places: { list: true }, keys: ['list'] },
      { places: { feed: true }, keys: ['feed'] },
      { places: { blog: true }, keys: ['blog'] },
      { places: { list: true, feed: true }, keys: ['list', 'feed'] },
    ];
    for (const { places, keys } of cases) {
      const res = await preview(formBody({ ...MARKED_UP, sendToken: await formToken() }, true, places));
      const name = JSON.stringify(places);
      expect(res.status, name).toBe(200);
      const cards = previewCards(res.text);
      expect(Object.keys(cards), name).toEqual(keys);
      for (const key of keys) {
        expect(cards[key], name).toContain('Jam on Sunday');
        // The email ends with the standing text on managing emails, which the
        // member sees before sending; a post carries none.
        if (key === 'list') {
          expect(cards[key], name).toContain(`Bring **shoes** to the park.${LIST_FOOTER}<`);
        } else {
          expect(cards[key], name).toContain('Bring <strong>shoes</strong> to the park.');
          expect(cards[key], name).not.toContain('Email Preferences');
        }
      }
    }
  });

  // Defect caught: the email card shows the bare subject, so the member does
  // not see the list's label recipients will.
  it('puts the list\'s prefix on the email\'s subject and not on the post\'s title', async () => {
    const setPrefix = (prefix: string): string => withDb((db) => {
      const { subject_prefix } = db.prepare("SELECT subject_prefix FROM mailing_lists WHERE slug = 'announce'").get() as { subject_prefix: string };
      db.prepare("UPDATE mailing_lists SET subject_prefix = ? WHERE slug = 'announce'").run(prefix);
      return subject_prefix;
    });
    const original = setPrefix('Test Label');
    try {
      const res = await preview(formBody({ ...MARKED_UP, sendToken: await formToken() }, true, { list: true, blog: true }));
      const cards = previewCards(res.text);
      expect(cards.list).toContain('[Test Label] Jam on Sunday');
      expect(cards.blog).toContain('Jam on Sunday');
      expect(cards.blog).not.toContain('Test Label');
    } finally {
      setPrefix(original);
    }
  });

  // Defect caught: the preview shows the raw text, so what goes out differs
  // from what the member checked.
  it('shows the text as it would be stored, not as it was typed', async () => {
    const res = await preview(formBody(
      { subject: '  Jam   <b>on</b> Sunday ', bodyText: 'One   two\n\n\n\nthree  ', sendToken: await formToken() }, true,
    ));
    const cards = previewCards(res.text);
    expect(cards.list).toContain('Jam on Sunday');
    expect(cards.list).toContain(`One two\n\nthree${LIST_FOOTER}<`);
  });

  // Defect caught: markup in the member's message runs in the page.
  it('shows typed markup and script links as text in both kinds of card', async () => {
    const bodyText = '<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>\n\n[press](javascript:alert(3))';
    const res = await preview(formBody({ subject: 'Markup', bodyText, sendToken: await formToken() }, true, { list: true, feed: true }));
    expect(res.status).toBe(200);
    const cards = previewCards(res.text);
    for (const key of ['list', 'feed']) {
      expect(cards[key], key).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(cards[key], key).toContain('&lt;img src=x onerror=alert(2)&gt;');
      expect(cards[key], key).not.toMatch(/<script|<img|href="javascript/i);
    }
  });

  // Defect caught: a preview holds, publishes, mails or logs something, or
  // loses what the member entered or the token that makes the submit count once.
  it('stores nothing and keeps the text, the places, the tick and the send token', async () => {
    const sendToken = await formToken();
    const before = databaseContents();
    const res = await preview(formBody({ ...MARKED_UP, sendToken }, true, { list: true, blog: true }));
    expect(res.status).toBe(200);
    expect(databaseContents()).toEqual(before);
    expect(tokenFrom(res.text)).toBe(sendToken);
    expect(res.text).toContain('value="Jam on Sunday"');
    expect(res.text).toMatch(/<textarea[^>]*>Bring \*\*shoes\*\* to the park\.<\/textarea>/);
    expect(res.text).toMatch(/name="publishList" value="1" checked/);
    expect(res.text).toMatch(/name="publishBlog" value="1" checked/);
    expect(res.text).not.toMatch(/name="publishFeed" value="1" checked/);
    expect(res.text).toMatch(/name="agree" value="1" checked/);
    expect(res.text).not.toContain('class="form-error-banner"');
  });

  // Defect caught: a preview drops the event the summary is for, so the submit
  // that follows no longer meets the event's sanctioning obligation; or it
  // passes a summary the submit would refuse.
  it('keeps the chosen event, and refuses a summary that skips the announcements list', async () => {
    const eventId = withDb((db) => {
      const id = insertEvent(db, {
        title: 'Summary Preview Open', status: 'completed', sanction_status: 'approved',
        start_date: isoDaysFromNow(-6).slice(0, 10), end_date: isoDaysFromNow(-5).slice(0, 10),
      });
      insertEventOrganizer(db, id, ORGANIZER);
      return id;
    });
    const withEvent = async (places: { list?: boolean; blog?: boolean }) => preview(
      `${formBody({ ...MARKED_UP, sendToken: await formToken() }, true, places)}&summaryEventId=${eventId}`,
    );
    const shown = await withEvent({ list: true });
    expect(shown.status).toBe(200);
    expect(shown.text).toContain(`<option value="${eventId}" selected>`);
    const refused = await withEvent({ blog: true });
    expect(refused.status).toBe(422);
    expect(previewCards(refused.text)).toEqual({});
  });

  // Defect caught: a member must agree to the standards before seeing their
  // own draft; or the preview ticks the box for them.
  it('previews without the agreement tick, leaving the box unticked', async () => {
    const res = await preview(formBody({ ...MARKED_UP, sendToken: await formToken() }, false));
    expect(res.status).toBe(200);
    expect(Object.keys(previewCards(res.text))).toEqual(['list']);
    expect(res.text).not.toMatch(/name="agree" value="1" checked/);
    expect(res.text).not.toContain('class="form-error-banner"');
  });

  // Defect caught: a preview passes what the submit then refuses, or shows a
  // card for an announcement that cannot be published.
  it('refuses what a submit would refuse, keeping the text and showing no card', async () => {
    const cases = [
      { subject: '', places: { list: true } },
      { subject: 'No place', places: {} },
      { subject: 'Two homes', places: { feed: true, blog: true } },
      { subject: 'x'.repeat(201), places: { blog: true } },
    ];
    for (const { subject, places } of cases) {
      const body = formBody({ subject, bodyText: 'Kept across the refusal', sendToken: await formToken() }, true, places);
      const res = await preview(body);
      const name = `${subject.slice(0, 10)} ${JSON.stringify(places)}`;
      expect(res.status, name).toBe(422);
      expect(res.text, name).toContain('class="form-error-banner"');
      expect(res.text, name).toMatch(/<textarea[^>]*>Kept across the refusal<\/textarea>/);
      expect(previewCards(res.text), name).toEqual({});
    }
    expect(heldRows()).toHaveLength(0);
  });

  // Defect caught: previewing spends the form's token, so the submit after it
  // is refused, or the pair publishes or holds the announcement twice.
  it('publishes or holds once when the previewed form is then submitted', async () => {
    const fields = { subject: 'Previewed first', bodyText: 'Body', sendToken: await formToken() };
    const blog = formBody(fields, true, { blog: true });
    const shown = await preview(blog);
    expect(shown.status).toBe(200);
    expect(postCount()).toBe(0);
    const posted = await submit(formBody({ ...fields, sendToken: tokenFrom(shown.text) }, true, { blog: true }));
    expect(flashValueOf(posted)).toBe('member_post_result:published');
    expect(postCount()).toBe(1);

    const listFields = { subject: 'Previewed for the list', bodyText: 'Body', sendToken: await formToken() };
    const listShown = await preview(formBody(listFields, true));
    const held = await submit(formBody({ ...listFields, sendToken: tokenFrom(listShown.text) }, true));
    expect(flashValueOf(held)).toBe('announce_result:submitted');
    expect(heldRows().filter((r) => r.subject === 'Previewed for the list')).toHaveLength(1);
    expect(reviewItems()).toHaveLength(1);
  });

  // Defect caught: previewing a change to the waiting announcement saves it, or
  // the page falls back to the stored text and the change is lost.
  it('previews a change to the waiting announcement without saving it', async () => {
    expect((await submit(formBody({ subject: 'Waiting', bodyText: 'Stored body', sendToken: await formToken() }, true))).status).toBe(303);
    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    const res = await preview(formBody({ subject: 'Waiting', bodyText: 'Changed body', sendToken: tokenFrom(page.text) }, true, { feed: true }));
    expect(res.status).toBe(200);
    const cards = previewCards(res.text);
    expect(Object.keys(cards)).toEqual(['feed']);
    expect(cards.feed).toContain('Changed body');
    expect(res.text).toMatch(/<textarea[^>]*>Changed body<\/textarea>/);
    expect(res.text).toContain('data-announce-pending');
    expect(heldRows()).toHaveLength(1);
    expect(heldRows()[0]).toMatchObject({ body_text: 'Stored body', status: 'pending' });
    expect(heldPlaces()).toEqual(['list']);
  });

  // Defect caught: the form offers no preview, or Enter in the subject field
  // starts previewing where it used to submit.
  it('is offered on the form after the submit button, which Enter still presses', async () => {
    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    const window = new Window();
    window.document.write(page.text);
    const buttons = Array.from(window.document.querySelectorAll(`form[action="${ANNOUNCE}"] button[type="submit"]`));
    expect(buttons.map((b) => [b.getAttribute('name'), b.getAttribute('value')])).toEqual([[null, null], ['step', 'preview']]);
  });
});

describe('a post only on the blog', () => {
  // Defect caught: a blog-only post still waits for an administrator, goes up
  // with no after-the-fact review, goes up under the wrong author or type, or
  // mails the list.
  it('publishes at once as the member\'s blog post and raises one after-publication review', async () => {
    const res = await submit(formBody(
      { subject: 'My view on kicks', bodyText: 'Opinion, welcome.', sendToken: await formToken() }, true, { blog: true },
    ));
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${ORG_SLUG}/posts`);
    expect(flashValueOf(res)).toBe('member_post_result:published');

    const post = withDb((db) => db.prepare(
      "SELECT id, title, body, news_type, author_member_id, is_public FROM news_items WHERE news_type IN ('blog_post','community_post')",
    ).all()) as Array<{ id: string; title: string; body: string; news_type: string; author_member_id: string; is_public: number }>;
    expect(post).toHaveLength(1);
    expect(post[0]).toMatchObject({
      title: 'My view on kicks', body: 'Opinion, welcome.', news_type: 'blog_post', author_member_id: ORGANIZER, is_public: 1,
    });

    // Recorded as published, with no administrator as its decider, so it
    // counts against the day's allowance.
    const ann = withDb((db) => db.prepare(
      'SELECT status, decided_by_member_id, news_item_id, publish_to FROM member_announcements WHERE member_id = ?',
    ).all(ORGANIZER));
    expect(ann).toEqual([{ status: 'approved', decided_by_member_id: null, news_item_id: post[0]!.id, publish_to: 'blog' }]);

    expect(reviewItems()).toHaveLength(0);
    const reviews = postReviews();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.entity_id).toBe(post[0]!.id);
    expect(JSON.parse(reviews[0]!.reason_text!)).toEqual({ published: true, edited: false });
    expect(WORK_QUEUE_TASK_TYPES.member_post_review!.routeTopic).toBe('moderation');

    const audit = withDb((db) => db.prepare(
      "SELECT actor_type, actor_member_id, metadata_json FROM audit_entries WHERE action_type = 'announce.published' AND metadata_json LIKE ?",
    ).all(`%${post[0]!.id}%`)) as Array<{ actor_type: string; actor_member_id: string; metadata_json: string }>;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: 'member', actor_member_id: ORGANIZER });
    expect(audit[0]!.metadata_json).not.toContain('Opinion');

    expect(listMailCount()).toBe(0);
    expect(archiveCount()).toBe(0);
    // It is live on the blog.
    const page = await request(createApp()).get(withDb((db) => newsItemPath(db, post[0]!.id)));
    expect(page.status).toBe(200);
  });

  // Defect caught: a double click publishes the post twice or raises two reviews.
  it('publishes once when the same form is submitted twice, reporting the first outcome', async () => {
    const body = formBody({ subject: 'Once on the blog', bodyText: 'Body', sendToken: await formToken() }, true, { blog: true });
    expect((await submit(body)).status).toBe(303);
    const second = await submit(body);
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(`/members/${ORG_SLUG}/posts`);
    expect(flashValueOf(second)).toBe('member_post_result:published');
    expect(postCount()).toBe(1);
    expect(postReviews()).toHaveLength(1);
  });

  // Defect caught: the daily allowance is skipped for blog posts, so a member
  // floods the blog unreviewed; or one over it is refused instead of waiting.
  it('holds a second blog post the same day for review instead of publishing it', async () => {
    expect((await submit(formBody({ subject: 'First today', bodyText: 'Body', sendToken: await formToken() }, true, { blog: true }))).status).toBe(303);
    const second = await submit(formBody({ subject: 'Second today', bodyText: 'Body', sendToken: await formToken() }, true, { blog: true }));
    expect(second.status).toBe(303);
    expect(second.headers.location).toBe(ANNOUNCE);
    expect(flashValueOf(second)).toBe('announce_result:held_daily_limit');
    expect(postCount()).toBe(1);
    const statuses = heldRows().map((r) => `${r.subject}:${r.status}`).sort();
    expect(statuses).toEqual(['First today:approved', 'Second today:pending']);
    expect(reviewItems()).toHaveLength(1);
  });

  // Defect caught: a double click on a post held by the daily limit replaces
  // the reason it is waiting with the plain submitted message, or holds it twice.
  it('reports the daily limit again when the held post\'s form is submitted twice', async () => {
    expect((await submit(formBody({ subject: 'Went up', bodyText: 'Body', sendToken: await formToken() }, true, { blog: true }))).status).toBe(303);
    const token = await formToken();
    const held = formBody({ subject: 'Held twice', bodyText: 'Body', sendToken: token }, true, { blog: true });
    expect(flashValueOf(await submit(held))).toBe('announce_result:held_daily_limit');

    const again = await submit(held);
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe(ANNOUNCE);
    expect(flashValueOf(again)).toBe('announce_result:held_daily_limit');
    expect(heldRows().filter((r) => r.subject === 'Held twice')).toHaveLength(1);
    expect(reviewItems()).toHaveLength(1);

    // A change saved to it is a save, and so is that save submitted again.
    const changed = formBody({ subject: 'Held twice', bodyText: 'Changed', sendToken: token }, true, { blog: true });
    expect(flashValueOf(await submit(changed))).toBe('announce_result:saved');
    expect(flashValueOf(await submit(changed))).toBe('announce_result:saved');
  });
});

describe('withdrawing the announcement waiting for review', () => {
  // Defect caught: a member cannot pull back what is waiting, the review item
  // stays open for an administrator to approve, or the text is lost.
  it('withdraws it, closes its review, and keeps the text for the form', async () => {
    expect((await submit(formBody({ subject: 'Changed my mind', bodyText: 'Kept text', sendToken: await formToken() }, true))).status).toBe(303);
    const res = await request(createApp()).post(`${ANNOUNCE}/withdraw`).set('Cookie', organizerCookie()).type('form').send('');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${ORG_SLUG}/posts`);
    expect(flashValueOf(res)).toBe('member_post_result:withdrawn');
    expect(heldRows().map((r) => r.status)).toEqual(['returned']);
    expect(reviewItems()).toHaveLength(0);
    expect(listMailCount()).toBe(0);

    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    expect(page.text).toContain('Kept text');
    expect(page.text).not.toContain('data-announce-pending');

    // A second withdraw finds nothing waiting and says so, changing nothing.
    const again = await request(createApp()).post(`${ANNOUNCE}/withdraw`).set('Cookie', organizerCookie()).type('form').send('');
    expect(again.status).toBe(303);
    expect(flashValueOf(again)).toBe('member_post_result:nothing_pending');
    expect(heldRows().map((r) => r.status)).toEqual(['returned']);
  });

  // Defect caught: a member withdraws someone else's announcement through
  // their path, or the path tells a probe which slugs exist.
  it('404s a withdraw on another member\'s path, leaving theirs waiting', async () => {
    withDb((db) => insertMemberAnnouncement(db, { member_id: PLAIN, subject: 'Plain waiting' }));
    const res = await request(createApp()).post(`/members/${PLAIN_SLUG}/announce/withdraw`)
      .set('Cookie', organizerCookie()).type('form').send('');
    expect(res.status).toBe(404);
    expect(withDb((db) => db.prepare("SELECT status FROM member_announcements WHERE member_id = ?").get(PLAIN))).toEqual({ status: 'pending' });
  });
});

describe('an after-event summary that comes back to its member', () => {
  const ADMIN = 'an_admin_001';
  const CO_ORGANIZER = 'an_coorg_001';
  const WORDS = { subject: 'How the open went', bodyText: 'Forty players over two days.' };

  beforeAll(() => {
    withDb((db) => {
      insertMember(db, { id: ADMIN, slug: 'an_admin', login_email: 'an-admin@example.com', is_admin: 1 });
      insertMember(db, { id: CO_ORGANIZER, slug: 'an_coorg', login_email: 'an-coorg@example.com' });
    });
  });

  /** A sanctioned event the member organizes, ended and owing its summary. */
  function owingEvent(title: string): string {
    return withDb((db) => {
      const id = insertEvent(db, {
        title, status: 'completed', sanction_status: 'approved',
        start_date: isoDaysFromNow(-6).slice(0, 10), end_date: isoDaysFromNow(-5).slice(0, 10),
      });
      insertEventOrganizer(db, id, ORGANIZER);
      return id;
    });
  }

  async function openForm(): Promise<string> {
    const page = await request(createApp()).get(ANNOUNCE).set('Cookie', organizerCookie());
    expect(page.status).toBe(200);
    return page.text;
  }

  /** What a browser posts for the page's form as rendered, plus any changes. */
  function renderedBody(html: string, changes: Record<string, string> = {}): string {
    const window = new Window();
    window.document.write(html);
    const p = new URLSearchParams();
    const form = `form[action="${ANNOUNCE}"]`;
    for (const el of Array.from(window.document.querySelectorAll(`${form} input, ${form} textarea`))) {
      const name = el.getAttribute('name');
      if (!name || (el.getAttribute('type') === 'checkbox' && !el.hasAttribute('checked'))) continue;
      p.append(name, el.tagName === 'TEXTAREA' ? el.textContent ?? '' : el.getAttribute('value') ?? '');
    }
    p.append('summaryEventId', selectedEvent(html));
    for (const [name, value] of Object.entries(changes)) p.set(name, value);
    return p.toString();
  }

  /** The event the form has chosen; empty is its "no event" choice. */
  function selectedEvent(html: string): string {
    const window = new Window();
    window.document.write(html);
    const select = window.document.querySelector('select[name="summaryEventId"]');
    if (!select) throw new Error('the form offers no event choice');
    return select.querySelector('option[selected]')?.getAttribute('value') ?? '';
  }

  async function submitSummary(eventId: string): Promise<void> {
    const body = renderedBody(await openForm(), {
      subject: WORDS.subject, bodyText: WORDS.bodyText, publishList: '1', agree: '1', summaryEventId: eventId,
    });
    expect((await submit(body)).status).toBe(303);
  }

  async function withdraw(): Promise<void> {
    const res = await request(createApp()).post(`${ANNOUNCE}/withdraw`)
      .set('Cookie', organizerCookie()).type('form').send('');
    expect(flashValueOf(res)).toBe('member_post_result:withdrawn');
  }

  function summaryRows(): Array<{ status: string; summary_event_id: string | null }> {
    return withDb((db) => db.prepare(
      'SELECT status, summary_event_id FROM member_announcements WHERE member_id = ? ORDER BY status DESC',
    ).all(ORGANIZER) as Array<{ status: string; summary_event_id: string | null }>);
  }

  // Defect caught: an organizer in California is asked for the summary of an
  // event still on its last day there, or one in New Zealand cannot choose an
  // event that is over until UTC catches up.
  it('offers an event once its last day has ended where it is', async () => {
    const today = isoDaysFromNow(0).slice(0, 10);
    const yesterday = isoDaysFromNow(-1).slice(0, 10);
    const ending = (title: string, day: string, zone: string | null): string => {
      const id = owingEvent(title);
      withDb((db) => db.prepare('UPDATE events SET start_date = ?, end_date = ?, time_zone = ? WHERE id = ?').run(day, day, zone, id));
      return id;
    };
    const california = ending('Evening Before Open', yesterday, 'America/Los_Angeles');
    const auckland = ending('Next Morning Open', today, 'Pacific/Auckland');
    const plainToday = ending('Plain Today Open', today, null);
    const plainYesterday = ending('Plain Yesterday Open', yesterday, null);
    const offeredAt = async (hour: string): Promise<string[]> => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${today}T${hour}:00.000Z`));
      try {
        const html = await openForm();
        return [california, auckland, plainToday, plainYesterday].filter((id) => html.includes(`<option value="${id}"`));
      } finally {
        vi.useRealTimers();
      }
    };
    expect(await offeredAt('05:00')).toEqual([plainYesterday]);
    expect(await offeredAt('14:00')).toEqual([california, auckland, plainYesterday]);
  });

  // Defect caught: a sent-back summary reopens as an ordinary announcement, so
  // it is mailed on resubmission and the event still owes its summary.
  it('reopens a sent-back summary with its event chosen', async () => {
    const eventId = owingEvent('Sent Back Open');
    await submitSummary(eventId);
    const itemId = withDb((db) => (db.prepare(
      "SELECT id FROM work_queue_items WHERE task_type = 'announcement_review' AND status = 'open'",
    ).get() as { id: string }).id);
    await request(createApp()).post(`/admin/work-queue/${itemId}/announcement/send-back`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN, role: 'admin' })}`)
      .type('form').send({ comment: 'Please name the winners.' });
    expect(summaryRows()).toEqual([{ status: 'returned', summary_event_id: eventId }]);

    const html = await openForm();
    expect(html).toContain('data-announce-returned');
    expect(selectedEvent(html)).toBe(eventId);
  });

  // Defect caught: a withdrawn summary loses its event, so sending the form
  // back in as it stands no longer meets the event's obligation.
  it('reopens a withdrawn summary with its event chosen, and resubmits it for that event', async () => {
    const eventId = owingEvent('Withdrawn Open');
    await submitSummary(eventId);
    await withdraw();

    const html = await openForm();
    expect(selectedEvent(html)).toBe(eventId);

    expect((await submit(renderedBody(html, { agree: '1' }))).status).toBe(303);
    expect(summaryRows()).toEqual([
      { status: 'returned', summary_event_id: eventId },
      { status: 'pending', summary_event_id: eventId },
    ]);
  });

  // Defect caught: a member who decides the text is no summary has the event
  // put back by a refusal or a preview, or by the form that reopens the
  // announcement now waiting, and marks it without choosing to.
  it('keeps "no event" once the member has chosen it', async () => {
    const eventId = owingEvent('Changed To Ordinary Open');
    await submitSummary(eventId);
    await withdraw();
    const html = await openForm();
    expect(selectedEvent(html)).toBe(eventId);

    const refused = await submit(renderedBody(html, { summaryEventId: '' }));
    expect(refused.status).toBe(422);
    expect(selectedEvent(refused.text)).toBe('');
    const previewed = await preview(renderedBody(html, { summaryEventId: '' }));
    expect(previewed.status).toBe(200);
    expect(selectedEvent(previewed.text)).toBe('');

    expect((await submit(renderedBody(refused.text, { agree: '1' }))).status).toBe(303);
    expect(summaryRows()).toEqual([
      { status: 'returned', summary_event_id: eventId },
      { status: 'pending', summary_event_id: null },
    ]);
    expect(selectedEvent(await openForm())).toBe('');
  });

  // Defect caught: a summary a fellow organizer has since sent leaves the
  // reopened form naming an event it can no longer take, so it is refused.
  it('chooses no event when the event\'s summary has since been sent, and still submits', async () => {
    const eventId = owingEvent('Already Summarized Open');
    const stillOwing = owingEvent('Still Owing Open');
    await submitSummary(eventId);
    await withdraw();
    withDb((db) => insertMemberAnnouncement(db, {
      member_id: CO_ORGANIZER, status: 'approved', decided_by_member_id: ADMIN, summary_event_id: eventId,
    }));

    const html = await openForm();
    expect(html).toContain(WORDS.bodyText);
    expect(html).toContain(`value="${stillOwing}"`);
    expect(html).not.toContain(`value="${eventId}"`);
    expect(selectedEvent(html)).toBe('');
    expect((await submit(renderedBody(html, { agree: '1' }))).status).toBe(303);
    expect(summaryRows()).toEqual([
      { status: 'returned', summary_event_id: eventId },
      { status: 'pending', summary_event_id: null },
    ]);
  });
});

describe('reaching the form', () => {
  it('is offered on an organizer\'s own profile', async () => {
    const res = await request(createApp())
      .get(`/members/${ORG_SLUG}`).set('Cookie', organizerCookie());
    expect(res.text).toContain(ANNOUNCE);
  });

  it('is not offered on a Tier 1 member\'s profile', async () => {
    const res = await request(createApp())
      .get(`/members/${PLAIN_SLUG}`).set('Cookie', plainCookie());
    expect(res.text).not.toContain('/announce');
  });
});
