/**
 * Member reporting of media: POST /media/item/:mediaId/flag, and the reporting
 * control the item page renders.
 *
 * Reporting is a Tier 1 benefit. A report names one reason from the closed set
 * and may carry the reporter's own words; it raises one work-queue card for the
 * item, and it never changes what anyone can see, because only an
 * administrator's decision moves an item. A second report from the same member
 * on the same item is not a second count. The reporter's words stay on the
 * report: they never reach the append-only audit ledger or the queue row.
 *
 * This suite pins the benefit gate, the one-report-per-reporter rule, the
 * single queue card per item, the audit row and what it may carry, the
 * unchanged visibility, the validation floors, the rate limit, and overposting
 * safety on the report form.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  completeOnboarding,
  insertMemberTierGrant,
  insertMediaFlag,
  insertMediaItem,
  insertMemberGallery,
  insertGalleryCriterionTag,
  insertSystemConfig,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4181');

let createApp: Awaited<ReturnType<typeof importApp>>;

const UPLOADER_ID = 'aaaaaaaa-0000-0000-0000-0000000mf001';
const REPORTER_ID = 'bbbbbbbb-0000-0000-0000-0000000mf002';
const REPORTER2_ID = 'cccccccc-0000-0000-0000-0000000mf003';
const TIER0_ID = 'dddddddd-0000-0000-0000-0000000mf004';
// Holds Tier 1 standing but has not finished onboarding, so is not a member.
const PENDING_T1_ID = 'eeeeeeee-0000-0000-0000-0000000mf005';
const GALLERY_ID = 'gallery_mf_uploader';

const ITEM_ID = 'media_mf_main';
const OWN_ITEM_ID = 'media_mf_own';
const SPARE_ITEMS = ['media_mf_r1', 'media_mf_r2', 'media_mf_r3'];
// Reported only by the rate-limit case.
const LIMIT_ITEM = 'media_mf_limit';
// Reported first with nothing said, then properly.
const REFUSED_ITEM = 'media_mf_refused';
// Reported from inside a gallery and from a hashtag result.
const PLACE_ITEMS = ['media_mf_p1', 'media_mf_p2', 'media_mf_p3'];
// Its one report is closed, open, or closed beside another member's open one.
const CLOSED_ITEM = 'media_mf_closed';
// Taken down before anyone reports it.
const REMOVED_ITEM = 'media_mf_removed';

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role: 'member' })}`;
}

interface FlagRow {
  id: string;
  media_id: string;
  reporter_member_id: string;
  reason_code: string;
  reason_text: string | null;
  status: string;
}

/** The item page's report form alone, or an empty string when it offers none. */
function reportForm(html: string, mediaId: string): string {
  const start = html.indexOf(`action="/media/item/${mediaId}/flag"`);
  return start === -1 ? '' : html.slice(start, html.indexOf('</form>', start));
}

function readDb(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath, { readonly: true });
}

function flagsFor(mediaId: string): FlagRow[] {
  const db = readDb();
  const rows = db
    .prepare('SELECT id, media_id, reporter_member_id, reason_code, reason_text, status FROM media_flags WHERE media_id = ? ORDER BY id')
    .all(mediaId) as FlagRow[];
  db.close();
  return rows;
}

function queueRowsFor(mediaId: string): { id: string; task_type: string; status: string; reason_text: string | null; detail_text: string | null }[] {
  const db = readDb();
  const rows = db
    .prepare("SELECT id, task_type, status, reason_text, detail_text FROM work_queue_items WHERE entity_type = 'media_item' AND entity_id = ? ORDER BY id")
    .all(mediaId) as { id: string; task_type: string; status: string; reason_text: string | null; detail_text: string | null }[];
  db.close();
  return rows;
}

function auditRowsFor(mediaId: string): { action_type: string; actor_type: string; actor_member_id: string | null; reason_text: string | null; metadata_json: string }[] {
  const db = readDb();
  const rows = db
    .prepare("SELECT action_type, actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_type = 'media_item' AND entity_id = ? ORDER BY id")
    .all(mediaId) as { action_type: string; actor_type: string; actor_member_id: string | null; reason_text: string | null; metadata_json: string }[];
  db.close();
  return rows;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);

  insertMember(db, { id: UPLOADER_ID, slug: 'mf_uploader', display_name: 'MF Uploader', login_email: 'mf-uploader@example.com' });
  insertMember(db, { id: REPORTER_ID, slug: 'mf_reporter', display_name: 'MF Reporter', login_email: 'mf-reporter@example.com' });
  insertMember(db, { id: REPORTER2_ID, slug: 'mf_reporter_two', display_name: 'MF Reporter Two', login_email: 'mf-reporter2@example.com' });
  insertMember(db, { id: TIER0_ID, slug: 'mf_tier0', display_name: 'MF Tier Zero', login_email: 'mf-tier0@example.com' });
  for (const id of [UPLOADER_ID, REPORTER_ID, REPORTER2_ID, TIER0_ID]) completeOnboarding(db, id);
  insertMember(db, {
    id: PENDING_T1_ID, slug: 'mf_pending', display_name: 'MF Pending',
    login_email: 'mf-pending@example.com', onboarding: 'none',
  });
  insertMemberTierGrant(db, { member_id: PENDING_T1_ID, new_tier_status: 'tier1' });

  insertMemberTierGrant(db, { member_id: UPLOADER_ID, new_tier_status: 'tier1' });
  insertMemberTierGrant(db, { member_id: REPORTER_ID, new_tier_status: 'tier1' });
  insertMemberTierGrant(db, { member_id: REPORTER2_ID, new_tier_status: 'tier1' });

  insertMediaItem(db, { id: ITEM_ID, uploader_member_id: UPLOADER_ID, caption: 'A shred line', tags: ['#by_mf_uploader'] });
  insertMediaItem(db, { id: OWN_ITEM_ID, uploader_member_id: REPORTER_ID, caption: 'My own photo', tags: ['#by_mf_reporter'] });
  insertMediaItem(db, {
    id: REMOVED_ITEM, uploader_member_id: UPLOADER_ID, caption: 'Taken down',
    tags: ['#by_mf_uploader'], moderation_status: 'removed_by_admin',
  });
  for (const id of [...SPARE_ITEMS, LIMIT_ITEM, REFUSED_ITEM, ...PLACE_ITEMS, CLOSED_ITEM]) {
    insertMediaItem(db, { id, uploader_member_id: UPLOADER_ID, caption: `Spare ${id}`, tags: ['#by_mf_uploader'] });
  }
  insertMediaFlag(db, {
    media_id: CLOSED_ITEM, reporter_member_id: REPORTER_ID, reason_code: 'spam',
    status: 'resolved', resolved_at: new Date().toISOString(),
    resolved_by_admin_member_id: UPLOADER_ID, resolution_label: 'no_action',
  });
  insertMediaFlag(db, { media_id: CLOSED_ITEM, reporter_member_id: REPORTER2_ID, reason_code: 'spam' });
  // A named gallery holding the uploader's items, so the item page is also
  // reached through the gallery viewer route.
  const byTag = db.prepare("SELECT id FROM tags WHERE tag_normalized = '#by_mf_uploader'").get() as { id: string };
  insertMemberGallery(db, { id: GALLERY_ID, owner_member_id: UPLOADER_ID, created_by: UPLOADER_ID, name: 'MF Uploads' });
  insertGalleryCriterionTag(db, GALLERY_ID, byTag.id);

  // A low ceiling so the rate-limit case costs three requests rather than
  // eleven. The key and the window are the production ones.
  insertSystemConfig(db, { config_key: 'media_flag_rate_limit_per_hour', value_json: '2' });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('POST /media/item/:mediaId/flag — the benefit gate', () => {
  it('redirects an unauthenticated visitor to log in and records nothing', async () => {
    const res = await request(createApp())
      .post(`/media/item/${ITEM_ID}/flag`)
      .type('form')
      .send({ reason_code: 'spam' });
    expect(res.status).toBe(302);
    expect(res.headers['location']).toContain('/login');
    expect(flagsFor(ITEM_ID)).toHaveLength(0);
  });

  it('403s a member without Tier 1 benefits and records nothing', async () => {
    const res = await request(createApp())
      .post(`/media/item/${ITEM_ID}/flag`)
      .set('Cookie', cookieFor(TIER0_ID))
      .type('form')
      .send({ reason_code: 'spam' });
    expect(res.status).toBe(403);
    expect(flagsFor(ITEM_ID)).toHaveLength(0);
  });
});

describe('POST /media/item/:mediaId/flag — recording a report', () => {
  it('records the report, raises one queue card, audits it, and changes nothing about visibility', async () => {
    const before = await request(createApp()).get(`/media/item/${ITEM_ID}`);
    expect(before.status).toBe(200);

    const res = await request(createApp())
      .post(`/media/item/${ITEM_ID}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'infringes_rights', reason_text: 'That is my photograph.' });

    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(`/media/item/${ITEM_ID}`);

    const flags = flagsFor(ITEM_ID);
    expect(flags).toHaveLength(1);
    expect(flags[0].reporter_member_id).toBe(REPORTER_ID);
    expect(flags[0].reason_code).toBe('infringes_rights');
    expect(flags[0].reason_text).toBe('That is my photograph.');
    expect(flags[0].status).toBe('open');

    const queue = queueRowsFor(ITEM_ID);
    expect(queue).toHaveLength(1);
    expect(queue[0].task_type).toBe('media_flag_review');
    expect(queue[0].status).toBe('open');

    // The queue row is a pointer, never a copy of what the member wrote.
    expect(queue[0].detail_text).toBeNull();
    expect(queue[0].reason_text).not.toContain('my photograph');

    const audit = auditRowsFor(ITEM_ID);
    expect(audit).toHaveLength(1);
    expect(audit[0].action_type).toBe('media.flagged');
    expect(audit[0].actor_type).toBe('member');
    expect(audit[0].actor_member_id).toBe(REPORTER_ID);
    expect(JSON.parse(audit[0].metadata_json).reasonCode).toBe('infringes_rights');
    // The ledger is permanent and erasure cannot reach it, so the reporter's
    // own words must never land in it.
    expect(audit[0].reason_text).not.toContain('my photograph');
    expect(audit[0].metadata_json).not.toContain('my photograph');

    // No shadow banning: the item reads exactly as it did before the report.
    const after = await request(createApp()).get(`/media/item/${ITEM_ID}`);
    expect(after.status).toBe(200);
    expect(after.text).toContain('A shred line');
  });

  it('does not count a repeat report from the same member, and raises no second card', async () => {
    const res = await request(createApp())
      .post(`/media/item/${ITEM_ID}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'spam', reason_text: 'Still wrong.' });

    expect(res.status).toBe(303);
    const flags = flagsFor(ITEM_ID);
    expect(flags).toHaveLength(1);
    expect(flags[0].reason_code).toBe('infringes_rights');
    expect(queueRowsFor(ITEM_ID)).toHaveLength(1);
    expect(auditRowsFor(ITEM_ID)).toHaveLength(1);
  });

  it('records a second member’s report on the same item without a second card', async () => {
    const res = await request(createApp())
      .post(`/media/item/${ITEM_ID}/flag`)
      .set('Cookie', cookieFor(REPORTER2_ID))
      .type('form')
      .send({ reason_code: 'illegal_or_harassing' });

    expect(res.status).toBe(303);
    expect(flagsFor(ITEM_ID)).toHaveLength(2);
    expect(queueRowsFor(ITEM_ID)).toHaveLength(1);
    expect(auditRowsFor(ITEM_ID)).toHaveLength(2);
  });

  it('404s an unknown media id and records nothing', async () => {
    const res = await request(createApp())
      .post('/media/item/media_does_not_exist/flag')
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'spam' });
    expect(res.status).toBe(404);
    expect(flagsFor('media_does_not_exist')).toHaveLength(0);
  });
});

describe('POST /media/item/:mediaId/flag — what the form will not accept', () => {
  it('records nothing when no reason is chosen', async () => {
    const res = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[0]}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_text: 'No reason picked.' });
    expect(res.status).toBe(422);
    // Defect caught: the member's words are gone, and nothing says which field
    // was refused.
    const form = reportForm(res.text, SPARE_ITEMS[0]);
    expect(form).toContain('>No reason picked.</textarea>');
    expect(form).toContain('id="report-reason-error"');
    expect(flagsFor(SPARE_ITEMS[0])).toHaveLength(0);
  });

  it('records nothing for an unrecognized reason code', async () => {
    const res = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[0]}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'because_i_say_so' });
    expect(res.status).toBe(422);
    expect(flagsFor(SPARE_ITEMS[0])).toHaveLength(0);
  });

  it('records nothing when "Something else" carries no description', async () => {
    const res = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[0]}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'other', reason_text: '   ' });
    expect(res.status).toBe(422);
    expect(flagsFor(SPARE_ITEMS[0])).toHaveLength(0);
  });

  // Defect caught: a member presses Send Report with "Something else" and no
  // detail, the page comes back as if nothing happened, and they believe an
  // administrator will look at an item nobody was told about.
  it('returns the form open with the choice kept, says why beside the box, and takes the corrected resend', async () => {
    const send = (body: Record<string, string>) => request(createApp())
      .post(`/media/item/${REFUSED_ITEM}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send(body);
    const res = await send({ reason_code: 'other', reason_text: '' });
    expect(res.status).toBe(422);
    expect(res.text).toMatch(/<details class="media-report" open>/);
    const form = reportForm(res.text, REFUSED_ITEM);
    expect(form).toMatch(/<option value="other" selected>/);
    // Exactly one choice is marked, or the browser shows a different one.
    expect(form.match(/ selected>/g)).toHaveLength(1);
    const box = form.indexOf('id="report-detail"');
    const message = form.indexOf('id="report-detail-error"');
    expect(message).toBeGreaterThan(box);
    expect(form).not.toContain('id="report-reason-error"');
    expect(flagsFor(REFUSED_ITEM)).toHaveLength(0);
    expect(queueRowsFor(REFUSED_ITEM)).toHaveLength(0);

    const again = await send({ reason_code: 'other', reason_text: 'It shows my address.' });
    expect(again.status).toBe(303);
    expect(flagsFor(REFUSED_ITEM).map((f) => [f.reason_code, f.reason_text])).toEqual([['other', 'It shows my address.']]);
  });

  // Defect caught: a refused report on a missing item draws an item page, or
  // fails with a server error.
  it('404s a refused report on an unknown item', async () => {
    const res = await request(createApp())
      .post('/media/item/media_does_not_exist/flag')
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'other' });
    expect(res.status).toBe(404);
  });

  // Defect caught: a report repeating its reason (a hand-made request) records
  // whichever reason the code read, or throws a server error.
  it('records nothing, at 422 with a way back, when a field is posted twice', async () => {
    const res = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[0]}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send('reason_code=spam&reason_code=other');
    expect(res.status).toBe(422);
    expect(res.text).toContain(`href="/media/item/${SPARE_ITEMS[0]}"`);
    expect(flagsFor(SPARE_ITEMS[0])).toHaveLength(0);
  });

  it('records nothing when the description runs past its cap', async () => {
    const res = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[0]}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'spam', reason_text: 'x'.repeat(501) });
    expect(res.status).toBe(422);
    const form = reportForm(res.text, SPARE_ITEMS[0]);
    expect(form).toContain(`>${'x'.repeat(501)}</textarea>`);
    expect(form).toContain('id="report-detail-error"');
    expect(flagsFor(SPARE_ITEMS[0])).toHaveLength(0);
  });

  it('persists only the report fields when the body carries extras', async () => {
    const res = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[0]}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({
        reason_code: 'spam',
        reason_text: 'Promotional repost.',
        status: 'resolved',
        resolution_label: 'deleted',
        resolved_by_admin_member_id: REPORTER_ID,
        reporter_member_id: UPLOADER_ID,
        media_id: ITEM_ID,
        id: 'mediaflag_crafted',
      });

    expect(res.status).toBe(303);
    const flags = flagsFor(SPARE_ITEMS[0]);
    expect(flags).toHaveLength(1);
    expect(flags[0].id).not.toBe('mediaflag_crafted');
    expect(flags[0].status).toBe('open');
    expect(flags[0].reporter_member_id).toBe(REPORTER_ID);

    const db = readDb();
    const hidden = db
      .prepare('SELECT moderation_status FROM media_items WHERE id = ?')
      .get(SPARE_ITEMS[0]) as { moderation_status: string };
    db.close();
    expect(hidden.moderation_status).toBe('active');
  });
});

describe('reporting an item keeps the reporter\'s place', () => {
  const unescape = (s: string) => s.replace(/&#x3D;/g, '=').replace(/&amp;/g, '&');
  const attr = (html: string, re: RegExp) => { const m = html.match(re); return m ? unescape(m[1]) : null; };
  const pager = (html: string) => ({
    back: attr(html, /data-back-href="([^"]*)"/),
    prev: attr(html, /data-prev-href="([^"]*)"/),
    next: attr(html, /data-next-href="([^"]*)"/),
  });
  // The report as the page renders it: its own hidden fields, with a reason.
  const sendFrom = async (path: string, mediaId: string, body: Record<string, string>) => {
    const page = await request(createApp()).get(path).set('Cookie', cookieFor(REPORTER_ID));
    const form = reportForm(page.text, mediaId);
    const hidden = Object.fromEntries([...form.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)"/g)]
      .map((m) => [m[1], unescape(m[2])]));
    const res = await request(createApp())
      .post(`/media/item/${mediaId}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID)).type('form').send({ ...hidden, ...body });
    return { page, res };
  };

  // Defect caught: a member reports an item part way through a gallery and is
  // put on a page with no way back to the gallery and no Previous or Next,
  // whether the report was taken or refused.
  it('returns to the gallery, or to the hashtag result, the item was opened from', async () => {
    // Three reports pass this fixture's low hourly ceiling, which is not the subject.
    const { resetRateLimitForTests } = await import('../../src/services/rateLimitService');
    const places: Array<[string, string]> = [
      [PLACE_ITEMS[0], `/media/${GALLERY_ID}/${PLACE_ITEMS[0]}`],
      [PLACE_ITEMS[1], `/media/item/${PLACE_ITEMS[1]}?tag=by_mf_uploader&exclude=mf_nothing&sort=caption_asc`],
      [PLACE_ITEMS[2], `/media/item/${PLACE_ITEMS[2]}?back=%2Fmembers%2Fmf_uploader`],
    ];
    for (const [mediaId, path] of places) {
      const { page, res: refused } = await sendFrom(path, mediaId, { reason_code: 'other', reason_text: '' });
      const place = pager(page.text);
      expect(place.back, path).toBeTruthy();
      expect(refused.status, path).toBe(422);
      expect(pager(refused.text), path).toEqual(place);

      // The refused page is itself a place to send from.
      const hidden = attr(reportForm(refused.text, mediaId), /name="return_to" value="([^"]*)"/);
      const sent = await request(createApp())
        .post(`/media/item/${mediaId}/flag`)
        .set('Cookie', cookieFor(REPORTER_ID)).type('form')
        .send({ reason_code: 'spam', return_to: hidden ?? '' });
      expect(sent.status, path).toBe(303);
      const landed = await request(createApp())
        .get(sent.headers['location']).set('Cookie', cookieFor(REPORTER_ID));
      expect(landed.status, path).toBe(200);
      expect(pager(landed.text), path).toEqual(place);
      resetRateLimitForTests();
    }
    const inGallery = await request(createApp()).get(places[0][1]);
    expect(pager(inGallery.text).back).toBe(`/media/${GALLERY_ID}`);
    expect(pager(inGallery.text).prev).toMatch(new RegExp(`^/media/${GALLERY_ID}/`));
  });

  // Defect caught: a crafted form sends a member off the site, or to a page
  // that is not there.
  it('ignores a return address that is off the site, and one naming a gallery that is gone', async () => {
    for (const returnTo of ['https://evil.example/x', '//evil.example/x', '/\\evil.example']) {
      const res = await request(createApp())
        .post(`/media/item/${PLACE_ITEMS[0]}/flag`)
        .set('Cookie', cookieFor(REPORTER_ID)).type('form')
        .send({ reason_code: 'spam', return_to: returnTo });
      expect(res.status, returnTo).toBe(303);
      expect(res.headers['location'], returnTo).toBe(`/media/item/${PLACE_ITEMS[0]}`);
    }
    for (const returnTo of [`/media/gallery_gone/${LIMIT_ITEM}`, '/media/%E0%A4%A/x', '//evil.example/x']) {
      const res = await request(createApp())
        .post(`/media/item/${LIMIT_ITEM}/flag`)
        .set('Cookie', cookieFor(REPORTER_ID)).type('form')
        .send({ reason_code: 'other', return_to: returnTo });
      expect(res.status, returnTo).toBe(422);
      expect(res.text, returnTo).toContain(`Spare ${LIMIT_ITEM}`);
      expect(res.text, returnTo).not.toContain('evil.example');
    }
  });
});

describe('POST /media/item/:mediaId/flag — the reporter\'s words are cleaned', () => {
  const CLEAN_ITEM_ID = 'media_mf_clean';

  beforeAll(() => {
    const db = new BetterSqlite3(dbPath);
    insertMediaItem(db, { id: CLEAN_ITEM_ID, uploader_member_id: UPLOADER_ID, caption: 'Clean target', tags: ['#by_mf_uploader'] });
    db.close();
  });

  // Defect caught: "Something else" with a description that is only markup
  // passes the required check, recording a report that says nothing.
  it('records nothing when "Something else" carries only markup', async () => {
    const res = await request(createApp())
      .post(`/media/item/${CLEAN_ITEM_ID}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'other', reason_text: '<b></b>' });
    expect(res.status).toBe(422);
    // What the member typed comes back as text, never as live markup.
    expect(reportForm(res.text, CLEAN_ITEM_ID)).toContain('&lt;b&gt;&lt;/b&gt;</textarea>');
    expect(flagsFor(CLEAN_ITEM_ID)).toHaveLength(0);
  });

  // Defect caught: the reporter's description is stored with live markup, a
  // control character, CRLF line ends or a decomposed accent, and the
  // administrator's queue shows it raw.
  it('stores the cleaned description', async () => {
    const res = await request(createApp())
      .post(`/media/item/${CLEAN_ITEM_ID}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'other', reason_text: 'Café <b>spam</b>\u0085 here\r\n\r\nmore' });
    expect(res.status).toBe(303);
    const flags = flagsFor(CLEAN_ITEM_ID);
    expect(flags.map((f) => f.reason_text)).toEqual(['Café spam here\n\nmore']);
  });
});

describe('POST /media/item/:mediaId/flag — an item already taken down', () => {
  // Defect caught: a member with the page still open reports a removed item, the
  // takedown queue gains a report that Remove cannot close, and closing it with
  // no action tells the uploader their removed item was left alone.
  it('answers as for an item that does not exist, and records nothing', async () => {
    const report = (mediaId: string) => request(createApp())
      .post(`/media/item/${mediaId}/flag`)
      .set('Cookie', cookieFor(REPORTER_ID))
      .type('form')
      .send({ reason_code: 'spam' });
    expect((await report('media_mf_never_existed')).status).toBe(404);
    expect((await report(REMOVED_ITEM)).status).toBe(404);
    expect(flagsFor(REMOVED_ITEM)).toHaveLength(0);
    expect(queueRowsFor(REMOVED_ITEM)).toHaveLength(0);
    expect(auditRowsFor(REMOVED_ITEM)).toHaveLength(0);
  });
});

describe('POST /media/item/:mediaId/flag — the rate limit', () => {
  it('refuses a member past the hourly ceiling with 429 and Retry-After', async () => {
    // The ceiling is two an hour in this fixture, and the buckets are cleared
    // between tests, so the ceiling is reached inside this one. A repeat on an
    // item this member already reported lands on the report they filed, so it
    // spends none of the allowance, before the ceiling or at it.
    const first = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[1]}/flag`)
      .set('Cookie', cookieFor(REPORTER2_ID))
      .type('form')
      .send({ reason_code: 'spam' });
    expect(first.status).toBe(303);

    const report = (mediaId: string) => request(createApp())
      .post(`/media/item/${mediaId}/flag`)
      .set('Cookie', cookieFor(REPORTER2_ID))
      .type('form')
      .send({ reason_code: 'spam' });
    expect((await report(SPARE_ITEMS[1])).status).toBe(303);
    // The member's second new report of the hour, still within the two.
    expect((await report(LIMIT_ITEM)).status).toBe(303);
    expect(flagsFor(LIMIT_ITEM)).toHaveLength(1);
    expect((await report(LIMIT_ITEM)).status).toBe(303);

    const overLimit = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[2]}/flag`)
      .set('Cookie', cookieFor(REPORTER2_ID))
      .type('form')
      .send({ reason_code: 'spam' });

    expect(overLimit.status).toBe(429);
    expect(overLimit.headers['retry-after']).toBeDefined();
    expect(flagsFor(SPARE_ITEMS[2])).toHaveLength(0);
  });
});

describe('the reporting control on the item page', () => {
  it('offers the control to an eligible member', async () => {
    const res = await request(createApp())
      .get(`/media/item/${SPARE_ITEMS[1]}`)
      .set('Cookie', cookieFor(REPORTER_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain(`/media/item/${SPARE_ITEMS[1]}/flag`);
    expect(res.text).toContain('Report This Item');
    // A reporter who cannot reach the rules picks a reason without knowing
    // what each one forbids. Within the report form: the site footer links
    // the standards on every page.
    const reportForm = res.text.slice(
      res.text.indexOf(`action="/media/item/${SPARE_ITEMS[1]}/flag"`),
      res.text.indexOf('</form>', res.text.indexOf(`action="/media/item/${SPARE_ITEMS[1]}/flag"`)),
    );
    expect(reportForm).toContain('href="/community-standards"');
    // A reporter who is not told that volunteers review reports, before they
    // send, expects a prompt answer and reports again. Within the report form:
    // the site header carries a submit of its own.
    const form = res.text.indexOf(`action="/media/item/${SPARE_ITEMS[1]}/flag"`);
    const formEnd = res.text.indexOf('</form>', form);
    const notice = res.text.indexOf('data-volunteer-notice', form);
    const submit = res.text.indexOf('type="submit"', form);
    expect(form).toBeGreaterThan(-1);
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(submit);
    expect(submit).toBeLessThan(formEnd);
  });

  it('shows a member who already reported an item that they did, and no second form', async () => {
    const res = await request(createApp())
      .get(`/media/item/${ITEM_ID}`)
      .set('Cookie', cookieFor(REPORTER_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain('You reported this item');
    expect(res.text).not.toContain('Report This Item');
  });

  // Defect caught: a reporter whose report was decided still reads that an
  // administrator will look at it, and waits for an answer already given.
  it('promises a review only while this member\'s own report is open', async () => {
    const lineFor = async (memberId: string) => {
      const res = await request(createApp())
        .get(`/media/item/${CLOSED_ITEM}`).set('Cookie', cookieFor(memberId));
      expect(res.text).not.toContain('Report This Item');
      return res.text;
    };
    const closed = await lineFor(REPORTER_ID);
    expect(closed).toContain('has reviewed it');
    expect(closed).not.toContain('will review it');
    const open = await lineFor(REPORTER2_ID);
    expect(open).toContain('will review it');
    expect(open).not.toContain('has reviewed it');
  });

  it('offers nothing on the viewer’s own item', async () => {
    const res = await request(createApp())
      .get(`/media/item/${OWN_ITEM_ID}`)
      .set('Cookie', cookieFor(REPORTER_ID));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Report This Item');
  });

  it('offers nothing to a member without Tier 1 benefits', async () => {
    const res = await request(createApp())
      .get(`/media/item/${ITEM_ID}`)
      .set('Cookie', cookieFor(TIER0_ID));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Report This Item');
  });

  it('offers nothing to a visitor who is not signed in', async () => {
    const res = await request(createApp()).get(`/media/item/${ITEM_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Report This Item');
  });

  // A registrant still onboarding reads the item pages as a signed-out visitor
  // does, even when they hold Tier 1 standing: the report form would post to a
  // members-only route that sends them back into the wizard.
  it('offers nothing to a registrant still onboarding, on either item route', async () => {
    for (const path of [`/media/item/${SPARE_ITEMS[1]}`, `/media/${GALLERY_ID}/${SPARE_ITEMS[1]}`]) {
      const res = await request(createApp()).get(path).set('Cookie', cookieFor(PENDING_T1_ID));
      expect(res.status, path).toBe(200);
      expect(res.text, path).toContain(`Spare ${SPARE_ITEMS[1]}`);
      expect(res.text, path).not.toContain(`/media/item/${SPARE_ITEMS[1]}/flag`);
    }
  });

  it('offers the control on the gallery item route to an eligible member', async () => {
    const res = await request(createApp())
      .get(`/media/${GALLERY_ID}/${SPARE_ITEMS[1]}`)
      .set('Cookie', cookieFor(REPORTER_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain(`/media/item/${SPARE_ITEMS[1]}/flag`);
  });

  it('refuses the report form to that registrant, so offering it would be a dead end', async () => {
    const res = await request(createApp())
      .post(`/media/item/${SPARE_ITEMS[1]}/flag`)
      .set('Cookie', cookieFor(PENDING_T1_ID))
      .type('form')
      .send({ reason_code: 'spam' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toMatch(/^\/register\/wizard/);
    expect(flagsFor(SPARE_ITEMS[1]).filter((f) => f.reporter_member_id === PENDING_T1_ID)).toHaveLength(0);
  });
});
