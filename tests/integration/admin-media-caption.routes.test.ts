/**
 * Administrator removal of a member media item's caption, one of its hashtags
 * or its link, through the admin media edit address that also curates the
 * platform's own items, and the link to it from the takedown queue.
 *
 * A member's caption is their own words, so an administrator clears it rather
 * than rewriting it. The act takes a mandatory reason, appends an audit row
 * naming the administrator, the item and the caption before and after, and
 * emails the member, together. A caption already empty writes nothing; an
 * administrator's own upload is refused here, since they edit it as its owner;
 * and the platform's own item still opens the curator's edit form.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp, seedEmailTemplates } from '../fixtures/testDb';
import {
  insertMember,
  completeOnboarding,
  insertMediaItem,
  insertMediaFlag,
  insertTagStat,
  createTestSessionJwt,
} from '../fixtures/factories';
import { flashValueOf } from '../fixtures/flashCookie';
import { expectCsrfReject } from '../fixtures/expectCsrfReject';

const { dbPath } = setTestEnv('4177');

let createApp: Awaited<ReturnType<typeof importApp>>;

const ADMIN_ID = 'cc_admin';
const UPLOADER_ID = 'cc_uploader';
const SYSTEM_ID = 'cc_system';

const ITEM = 'media_cc_member';
const ITEM_EMPTY = 'media_cc_empty';
const ITEM_ADMIN_OWN = 'media_cc_admin_own';
const ITEM_SYSTEM = 'media_cc_system';
const ITEM_FLAGGED_BARE = 'media_cc_flagged_bare';
const ITEM_TAGGED = 'media_cc_tagged';
const ITEM_SAME_TAG = 'media_cc_same_tag';
const ITEM_DOWN = 'media_cc_down';
const ITEM_DOWN_BARE = 'media_cc_bare_down';

const CAPTION = 'Zqx a caption naming another member in abuse';
const REASON = 'The caption harasses another member.';

const cookie = (memberId: string, role: 'admin' | 'member') =>
  `__Host-footbag_session=${createTestSessionJwt({ memberId, role })}`;
const admin = () => cookie(ADMIN_ID, 'admin');
const editPath = (id: string) => `/admin/curator/media/${id}/edit`;

function db<T>(fn: (conn: BetterSqlite3.Database) => T): T {
  const conn = new BetterSqlite3(dbPath);
  try {
    return fn(conn);
  } finally {
    conn.close();
  }
}

function captionOf(mediaId: string): string | null {
  return (db((conn) => conn.prepare('SELECT caption FROM media_items WHERE id = ?').get(mediaId)) as
    { caption: string | null }).caption;
}

function moderations(mediaId: string): Array<{
  id: string; actor_member_id: string; reason_text: string; metadata_json: string;
}> {
  return db((conn) => conn.prepare(
    "SELECT id, actor_member_id, reason_text, metadata_json FROM audit_entries"
    + " WHERE action_type = 'media.member_item_moderated' AND entity_type = 'media_item' AND entity_id = ?",
  ).all(mediaId)) as Array<{ id: string; actor_member_id: string; reason_text: string; metadata_json: string }>;
}

function noticesTo(memberId: string): Array<{ idempotency_key: string; body_text: string }> {
  return db((conn) => conn.prepare(
    "SELECT idempotency_key, body_text FROM outbox_emails"
    + " WHERE recipient_member_id = ? AND template_key = 'media_item_part_removed'",
  ).all(memberId)) as Array<{ idempotency_key: string; body_text: string }>;
}

function clear(mediaId: string, body: Record<string, string>, as = admin()) {
  return request(createApp()).post(editPath(mediaId)).set('Cookie', as).type('form').send(body);
}

beforeAll(async () => {
  const conn = createTestDb(dbPath);
  seedEmailTemplates(conn);
  insertMember(conn, { id: ADMIN_ID, slug: 'cc_admin', display_name: 'CC Admin', login_email: 'cc-admin@example.com', is_admin: 1 });
  insertMember(conn, { id: UPLOADER_ID, slug: 'cc_uploader', display_name: 'CC Uploader', login_email: 'cc-uploader@example.com' });
  insertMember(conn, { id: SYSTEM_ID, slug: 'cc_footbag_hacky', display_name: 'Footbag Hacky', real_name: 'Footbag Hacky', is_system: 1 });
  for (const id of [ADMIN_ID, UPLOADER_ID]) completeOnboarding(conn, id);

  insertMediaItem(conn, { id: ITEM, uploader_member_id: UPLOADER_ID, caption: CAPTION, tags: ['#by_cc_uploader'] });
  insertMediaItem(conn, { id: ITEM_EMPTY, uploader_member_id: UPLOADER_ID, caption: null, tags: ['#by_cc_uploader'] });
  insertMediaItem(conn, { id: ITEM_ADMIN_OWN, uploader_member_id: ADMIN_ID, caption: 'The admin\'s own words', tags: ['#by_cc_admin', '#cc_own_tag'] });
  insertMediaItem(conn, { id: ITEM_TAGGED, uploader_member_id: UPLOADER_ID, caption: 'A tagged clip', tags: ['#by_cc_uploader', '#CC_Mean_Words', '#CC_Kept'] });
  insertMediaItem(conn, { id: ITEM_SAME_TAG, uploader_member_id: UPLOADER_ID, caption: null, tags: ['#by_cc_uploader', '#CC_Mean_Words'] });
  insertMediaItem(conn, { id: ITEM_DOWN, uploader_member_id: UPLOADER_ID, caption: 'Taken down words', moderation_status: 'removed_by_admin', tags: ['#by_cc_uploader', '#cc_down'] });
  const setLink = conn.prepare("UPDATE media_items SET external_url = 'https://example.com/hidden-shop', external_url_validated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?");
  for (const id of [ITEM_ADMIN_OWN, ITEM_TAGGED, ITEM_DOWN]) setLink.run(id);
  const tagId = (normalized: string) => (conn.prepare('SELECT id FROM tags WHERE tag_normalized = ?').get(normalized) as { id: string }).id;
  insertTagStat(conn, { tag_id: tagId('#cc_mean_words'), usage_count: 2 });
  insertTagStat(conn, { tag_id: tagId('#cc_kept'), usage_count: 1 });
  insertMediaItem(conn, { id: ITEM_SYSTEM, uploader_member_id: SYSTEM_ID, caption: 'A curated clip', tags: ['#cc_curated'] });
  insertMediaItem(conn, { id: ITEM_FLAGGED_BARE, uploader_member_id: UPLOADER_ID, caption: null, tags: ['#by_cc_uploader'] });
  insertMediaItem(conn, { id: ITEM_DOWN_BARE, uploader_member_id: UPLOADER_ID, caption: null, moderation_status: 'removed_by_admin', tags: ['#by_cc_uploader'] });
  // All reported, so all appear on the takedown queue.
  insertMediaFlag(conn, { media_id: ITEM_DOWN, reporter_member_id: ADMIN_ID, reason_code: 'illegal_or_harassing' });
  insertMediaFlag(conn, { media_id: ITEM_DOWN_BARE, reporter_member_id: ADMIN_ID, reason_code: 'spam' });
  insertMediaFlag(conn, { media_id: ITEM, reporter_member_id: ADMIN_ID, reason_code: 'illegal_or_harassing' });
  insertMediaFlag(conn, { media_id: ITEM_FLAGGED_BARE, reporter_member_id: ADMIN_ID, reason_code: 'spam' });
  conn.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the takedown queue links a reported item to where part of it is taken off', () => {
  it('links every item still up, captioned or not, and not a hidden one with nothing left to take off', async () => {
    const res = await request(createApp()).get('/admin/media-flags').set('Cookie', admin());
    expect(res.status).toBe(200);
    // Every item is listed, so the absence below is not an empty queue.
    for (const id of [ITEM, ITEM_FLAGGED_BARE, ITEM_DOWN, ITEM_DOWN_BARE]) {
      expect(res.text).toContain(`/admin/media-flags/${id}/delete`);
    }
    // An administrator facing a report about words, a hashtag or a link alone,
    // with no way to take them off, can only take the whole item down.
    expect(res.text).toContain(`href="${editPath(ITEM)}"`);
    expect(res.text).toContain(`href="${editPath(ITEM_FLAGGED_BARE)}"`);
    // A hidden item offers its caption alone, so it is linked while it has one,
    // and without one the link leads to a page with nothing to do.
    expect(res.text).toContain(`href="${editPath(ITEM_DOWN)}"`);
    expect(res.text).not.toContain(`href="${editPath(ITEM_DOWN_BARE)}"`);
  });
});

describe('the edit address serves a member item as moderation, and a platform item as curation', () => {
  it('offers a member item a reason to clear its caption, and no caption field to rewrite', async () => {
    const res = await request(createApp()).get(editPath(ITEM)).set('Cookie', admin());
    expect(res.status).toBe(200);
    expect(res.text).toContain(CAPTION);
    const at = res.text.indexOf(`action="${editPath(ITEM)}"`);
    expect(at).toBeGreaterThan(-1);
    const form = res.text.slice(at, res.text.indexOf('</form>', at));
    expect(form).toContain('name="reason"');
    // A caption field here would let an administrator put words under the member's name.
    expect(form).not.toContain('name="caption"');
    expect(res.text).not.toContain('name="caption"');
  });

  it('still opens the curator edit form for the platform\'s own item', async () => {
    const res = await request(createApp()).get(editPath(ITEM_SYSTEM)).set('Cookie', admin());
    expect(res.status).toBe(200);
    // The curator's own item lost to the moderation page could not be edited at all.
    expect(res.text).toContain('name="caption"');
    expect(res.text).toContain('A curated clip');
  });
});

describe('a clear without a reason, or of the administrator\'s own upload, is refused', () => {
  it('refuses a missing reason at 422 with the form still offered, and writes nothing', async () => {
    const res = await clear(ITEM, { reason: '  ' });
    expect(res.status).toBe(422);
    expect(res.text).toContain(`action="${editPath(ITEM)}"`);
    expect(res.text).toContain('name="reason"');
    expect(captionOf(ITEM)).toBe(CAPTION);
    expect(moderations(ITEM)).toHaveLength(0);
    expect(noticesTo(UPLOADER_ID)).toHaveLength(0);
  });

  it('refuses the administrator\'s own upload at 422, writing nothing', async () => {
    const res = await clear(ITEM_ADMIN_OWN, { reason: REASON });
    expect(res.status).toBe(422);
    expect(captionOf(ITEM_ADMIN_OWN)).toBe('The admin\'s own words');
    expect(moderations(ITEM_ADMIN_OWN)).toHaveLength(0);
  });

  it('reports an already empty caption without writing anything', async () => {
    const res = await clear(ITEM_EMPTY, { reason: REASON });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(editPath(ITEM_EMPTY));
    expect(moderations(ITEM_EMPTY)).toHaveLength(0);
    expect(noticesTo(UPLOADER_ID)).toHaveLength(0);
  });
});

describe('the clear empties the caption, records it, and tells the member', () => {
  it('empties it even when a caption is posted, and returns to the edit address', async () => {
    const res = await clear(ITEM, { reason: REASON, caption: 'Words an administrator wrote.' });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(editPath(ITEM));
    // Cleared, never rewritten.
    expect(captionOf(ITEM)).toBeNull();
  });

  it('audits the caption before and after with the reason, the item and the administrator', () => {
    const rows = moderations(ITEM);
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_member_id).toBe(ADMIN_ID);
    expect(rows[0].reason_text).toBe(REASON);
    // Without the text before, a clear made in error cannot be reviewed or undone.
    expect(JSON.parse(rows[0].metadata_json)).toEqual({
      uploaderMemberId: UPLOADER_ID, before: { caption: CAPTION }, after: { caption: '' },
    });
  });

  it('emails the uploader the reason, keyed on the act', () => {
    const [audit] = moderations(ITEM);
    const mail = noticesTo(UPLOADER_ID);
    expect(mail).toHaveLength(1);
    expect(mail[0].idempotency_key).toBe(`media_item_part_removed:${audit.id}:${UPLOADER_ID}`);
    expect(mail[0].body_text).toContain(REASON);
  });

  // Defect caught: a member with many uploads is told something was taken off
  // "one of" them and cannot tell which, or sends their appeal nowhere.
  it('names the item by the caption it had, and says how long there is to appeal', () => {
    const [mail] = noticesTo(UPLOADER_ID);
    expect(mail.body_text).toContain(`your photo captioned "${CAPTION}", uploaded on `);
    expect(mail.body_text).toMatch(/\bappeal within 30 days\b/);
  });

  it('writes nothing more when the clear is submitted again', async () => {
    const res = await clear(ITEM, { reason: REASON });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(editPath(ITEM));
    expect(moderations(ITEM)).toHaveLength(1);
    expect(noticesTo(UPLOADER_ID)).toHaveLength(1);
  });
});

const TAG_REASON = 'That hashtag insults another member.';
const LINK_REASON = 'The link leads to a shop.';
const LINK = 'https://example.com/hidden-shop';
/** How an email names ITEM_TAGGED, up to the date. */
const ITEM_TAGGED_NAMED = 'your photo captioned "A tagged clip", uploaded on ';

const tagsOf = (mediaId: string) => (db((conn) => conn.prepare(
  'SELECT tag_display FROM media_tags WHERE media_id = ? ORDER BY tag_display COLLATE NOCASE',
).all(mediaId)) as Array<{ tag_display: string }>).map((r) => r.tag_display);
const linkOf = (mediaId: string) => db((conn) => conn.prepare(
  'SELECT external_url, external_url_validated_at FROM media_items WHERE id = ?',
).get(mediaId)) as { external_url: string | null; external_url_validated_at: string | null };
const usageOf = (tagNormalized: string) => (db((conn) => conn.prepare(
  'SELECT s.usage_count AS n FROM tag_stats s JOIN tags t ON t.id = s.tag_id WHERE t.tag_normalized = ?',
).get(tagNormalized)) as { n: number } | undefined)?.n;
const noticesCarrying = (reason: string) => noticesTo(UPLOADER_ID).filter((m) => m.body_text.includes(reason));

/** The one form on the page that says it removes the given thing. */
function formFor(html: string, what: 'hashtag' | 'link'): string {
  const forms = (html.match(/<form\b[\s\S]*?<\/form>/g) ?? [])
    .filter((f) => f.includes('name="remove"') && f.includes(`value="${what}"`));
  expect(forms).toHaveLength(1);
  return forms[0];
}

describe('taking one hashtag or the link off a member\'s item', () => {
  // Defect caught: an administrator facing one bad hashtag or link can only
  // take the whole item down, or is offered the hashtag that says whose it is.
  it('offers each hashtag but the uploader\'s own, and the link, each on a form of its own', async () => {
    const res = await request(createApp()).get(editPath(ITEM_TAGGED)).set('Cookie', admin());
    expect(res.status).toBe(200);
    const values = [...formFor(res.text, 'hashtag').matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
    expect(values.filter(Boolean)).toEqual(['#cc_kept', '#cc_mean_words']);
    expect(formFor(res.text, 'link')).toContain('name="reason"');
    expect(res.text).toContain(LINK);
    // Two inputs under one id leave a label pointing at the wrong form's field.
    const ids = [...res.text.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(new Set(ids).size);

    const bare = await request(createApp()).get(editPath(ITEM_EMPTY)).set('Cookie', admin());
    expect(bare.status).toBe(200);
    expect(bare.text).not.toContain('name="remove"');
  });

  it('refuses a missing reason, no hashtag chosen and the uploader\'s hashtag at 422, writing nothing', async () => {
    const refusals: Array<[string, Record<string, string>]> = [
      ['no reason for a hashtag', { remove: 'hashtag', hashtag: '#cc_mean_words', reason: ' ' }],
      ['no reason for the link', { remove: 'link', reason: '' }],
      ['no hashtag chosen', { remove: 'hashtag', reason: TAG_REASON }],
      ['the uploader hashtag', { remove: 'hashtag', hashtag: '#by_cc_uploader', reason: TAG_REASON }],
      ['the uploader hashtag, recased', { remove: 'hashtag', hashtag: '#By_CC_Uploader', reason: TAG_REASON }],
    ];
    for (const [name, body] of refusals) {
      const res = await clear(ITEM_TAGGED, body);
      expect(res.status, name).toBe(422);
      expect(res.text, name).toContain('class="form-error-banner"');
      // What was typed comes back on the form it was typed on, and no other.
      const typed = body.reason.trim();
      if (typed) {
        expect(formFor(res.text, 'hashtag'), name).toContain(`value="${typed}"`);
        expect(formFor(res.text, 'link'), name).not.toContain(typed);
      }
    }
    const kept = await clear(ITEM_TAGGED, refusals[0][1]);
    expect(formFor(kept.text, 'hashtag')).toMatch(/<option value="#cc_mean_words" selected/);
    expect(tagsOf(ITEM_TAGGED)).toEqual(['#by_cc_uploader', '#CC_Kept', '#CC_Mean_Words']);
    expect(linkOf(ITEM_TAGGED).external_url).toBe(LINK);
    expect(moderations(ITEM_TAGGED)).toHaveLength(0);
  });

  it('refuses the administrator\'s own item, writing nothing', async () => {
    const bodies: Record<string, string>[] = [
      { remove: 'hashtag', hashtag: '#cc_own_tag', reason: TAG_REASON }, { remove: 'link', reason: LINK_REASON },
    ];
    for (const body of bodies) {
      expect((await clear(ITEM_ADMIN_OWN, body)).status).toBe(422);
    }
    expect(tagsOf(ITEM_ADMIN_OWN)).toEqual(['#by_cc_admin', '#cc_own_tag']);
    expect(linkOf(ITEM_ADMIN_OWN).external_url).toBe(LINK);
    expect(moderations(ITEM_ADMIN_OWN)).toHaveLength(0);
  });

  // Defect caught: the removal takes every hashtag, flattens how the member
  // wrote the others, leaves the count of the removed one standing, or sends a
  // second email for a second click.
  it('takes off the one hashtag, records before and after, emails once, and a repeat changes nothing', async () => {
    const answers = [];
    for (let i = 0; i < 2; i += 1) {
      answers.push(await clear(ITEM_TAGGED, { remove: 'hashtag', hashtag: '#CC_Mean_Words', reason: TAG_REASON }));
    }
    for (const res of answers) {
      expect(res.status).toBe(303);
      expect(res.headers['location']).toBe(editPath(ITEM_TAGGED));
    }
    expect(flashValueOf(answers[0])).toContain('#CC_Mean_Words');
    expect(flashValueOf(answers[1])).not.toBe(flashValueOf(answers[0]));

    expect(tagsOf(ITEM_TAGGED)).toEqual(['#by_cc_uploader', '#CC_Kept']);
    const rows = moderations(ITEM_TAGGED);
    expect(rows).toHaveLength(1);
    expect(rows[0].actor_member_id).toBe(ADMIN_ID);
    expect(rows[0].reason_text).toBe(TAG_REASON);
    const metadata = JSON.parse(rows[0].metadata_json);
    expect(metadata.uploaderMemberId).toBe(UPLOADER_ID);
    expect([...metadata.before.tags].sort()).toEqual(['#CC_Kept', '#CC_Mean_Words', '#by_cc_uploader']);
    expect([...metadata.after.tags].sort()).toEqual(['#CC_Kept', '#by_cc_uploader']);

    const mail = noticesCarrying(TAG_REASON);
    expect(mail).toHaveLength(1);
    expect(mail[0].idempotency_key).toBe(`media_item_part_removed:${rows[0].id}:${UPLOADER_ID}`);
    expect(mail[0].body_text).toContain('#CC_Mean_Words');
    expect(mail[0].body_text).toContain(ITEM_TAGGED_NAMED);

    // Two items carried the removed hashtag, one still does; the other
    // hashtag's count is as it was.
    expect(usageOf('#cc_mean_words')).toBe(1);
    expect(usageOf('#cc_kept')).toBe(1);
    expect(tagsOf(ITEM_SAME_TAG)).toContain('#CC_Mean_Words');
    expect((await request(createApp()).get(`/media/item/${ITEM_TAGGED}`)).status).toBe(200);
  });

  it('takes off the link, records before and after, emails once, and a repeat changes nothing', async () => {
    const before = await request(createApp()).get(`/media/item/${ITEM_TAGGED}`);
    expect(before.text).toContain(LINK);
    const answers = [];
    for (let i = 0; i < 2; i += 1) answers.push(await clear(ITEM_TAGGED, { remove: 'link', reason: LINK_REASON }));
    for (const res of answers) expect(res.status).toBe(303);
    expect(flashValueOf(answers[1])).not.toBe(flashValueOf(answers[0]));

    expect(linkOf(ITEM_TAGGED)).toEqual({ external_url: null, external_url_validated_at: null });
    const rows = moderations(ITEM_TAGGED).filter((r) => r.reason_text === LINK_REASON);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].metadata_json)).toEqual({
      uploaderMemberId: UPLOADER_ID, before: { externalUrl: LINK }, after: { externalUrl: null },
    });
    const mail = noticesCarrying(LINK_REASON);
    expect(mail).toHaveLength(1);
    // The member is told it was the link, not something else of theirs.
    expect(mail[0].body_text).toContain(ITEM_TAGGED_NAMED);
    const besidesTheReason = mail[0].body_text.replace(LINK_REASON, '').replace(ITEM_TAGGED_NAMED, '');
    expect(besidesTheReason).toMatch(/\blink\b/);
    expect(besidesTheReason).not.toMatch(/caption|hashtag/i);
    // The item stays up, without its link, and keeps its words and hashtags.
    const after = await request(createApp()).get(`/media/item/${ITEM_TAGGED}`);
    expect(after.status).toBe(200);
    expect(after.text).not.toContain(LINK);
    expect(captionOf(ITEM_TAGGED)).toBe('A tagged clip');
    expect(tagsOf(ITEM_TAGGED)).toEqual(['#by_cc_uploader', '#CC_Kept']);
  });

  // An item already taken down shows nobody its hashtags or link, so only its
  // caption is offered, and a stale form for the others finds nothing.
  it('offers only the caption on an item already taken down, and still clears it', async () => {
    const page = await request(createApp()).get(editPath(ITEM_DOWN)).set('Cookie', admin());
    expect(page.status).toBe(200);
    expect(page.text).toContain('Taken down words');
    expect(page.text).not.toContain('name="remove"');
    expect((await clear(ITEM_DOWN, { remove: 'link', reason: LINK_REASON })).status).toBe(404);
    expect((await clear(ITEM_DOWN, { remove: 'hashtag', hashtag: '#cc_down', reason: TAG_REASON })).status).toBe(404);
    expect(linkOf(ITEM_DOWN).external_url).toBe(LINK);
    expect(tagsOf(ITEM_DOWN)).toEqual(['#by_cc_uploader', '#cc_down']);
    expect((await clear(ITEM_DOWN, { reason: REASON })).status).toBe(303);
    expect(captionOf(ITEM_DOWN)).toBeNull();
    const mail = noticesTo(UPLOADER_ID).filter((m) => m.body_text.includes('captioned "Taken down words"'));
    expect(mail).toHaveLength(1);
  });

  // Defect caught: a form naming something else is read as a caption clear.
  it('refuses a form that names nothing it can remove, and leaves the caption', async () => {
    const res = await clear(ITEM_TAGGED, { remove: 'photo', reason: REASON });
    expect(res.status).toBe(422);
    expect(captionOf(ITEM_TAGGED)).toBe('A tagged clip');
  });
});

describe('the clear is administrator-only and same-origin', () => {
  it('refuses a member, redirects a visitor, and refuses a cross-origin post', async () => {
    const member = await clear(ITEM_EMPTY, { reason: REASON }, cookie(UPLOADER_ID, 'member'));
    expect(member.status).toBe(403);
    const visitor = await request(createApp()).post(editPath(ITEM_EMPTY)).type('form').send({ reason: REASON });
    expect(visitor.status).toBe(302);
    expect(visitor.headers['location']).toContain('/login');
    await expectCsrfReject(createApp(), 'post', editPath(ITEM_EMPTY), { body: { reason: REASON }, cookie: admin() });
  });
});
