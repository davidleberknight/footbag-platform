/**
 * Correcting a member's profile URL from the administrator member record.
 *
 * The load-bearing case is what a slug drags behind it. Every upload a member
 * makes carries an uploader tag built from their profile URL, and their
 * galleries key their criteria on that tag, so a correction that moves the URL
 * and leaves the tag would silently empty their galleries and orphan their
 * media. That failure is invisible until a member notices their photos have
 * gone, which is why it is tested here rather than left to be discovered.
 *
 * Also covers the registration rules the corrected URL inherits, the collision
 * with another member's URL, and the reason and audit trail every correction
 * carries.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertPersonaNamedGallery, insertMediaItem, insertMemberGallery, insertGalleryCriterionTag,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3435');

const ADMIN_ID = 'sl_admin';
const MOVER_ID = 'sl_mover';
const HOLDER_ID = 'sl_holder';
const PLAIN_ID = 'sl_plain';
const NO_LATIN_ID = 'sl_no_latin';

let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}

function db<T>(fn: (conn: BetterSqlite3.Database) => T): T {
  const conn = new BetterSqlite3(dbPath);
  try {
    return fn(conn);
  } finally {
    conn.close();
  }
}

function slugOf(memberId: string): string | null {
  return (db((conn) => conn.prepare(
    `SELECT slug FROM members WHERE id = ?`,
  ).get(memberId)) as { slug: string | null }).slug;
}

async function correctSlug(
  memberId: string, slug: string, reason = 'member asked for a readable address',
): Promise<{ status: number; text: string }> {
  const res = await request(createApp())
    .post(`/admin/members/${memberId}/slug/confirm`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({ slug, reason });
  return { status: res.status, text: res.text };
}

beforeAll(async () => {
  const conn = createTestDb(dbPath);
  insertMember(conn, {
    id: ADMIN_ID, slug: 'sl_admin', display_name: 'Ada Admin', real_name: 'Ada Admin',
    login_email: 'sl-admin@example.com', is_admin: 1,
  });
  insertMember(conn, {
    id: MOVER_ID, slug: 'member_a1b2c3d4', display_name: 'Mia Mover', real_name: 'Mia Mover',
    given_names: 'Mia', family_name: 'Mover', login_email: 'sl-mover@example.com',
  });
  insertMember(conn, {
    id: HOLDER_ID, slug: 'hattie_holder', display_name: 'Hattie Holder', real_name: 'Hattie Holder',
    given_names: 'Hattie', family_name: 'Holder', login_email: 'sl-holder@example.com',
  });
  insertMember(conn, {
    id: PLAIN_ID, slug: 'percy_plain', display_name: 'Percy Plain', real_name: 'Percy Plain',
    given_names: 'Percy', family_name: 'Plain', login_email: 'sl-plain@example.com',
  });
  // A member whose family name has no Latin form, carrying the unreadable
  // generated address that the slug editor exists to replace.
  insertMember(conn, {
    id: NO_LATIN_ID, slug: 'member_9f8e7d6c', display_name: '世界 你好', real_name: '世界 你好',
    given_names: '世界', family_name: '你好', login_email: 'sl-no-latin@example.com',
  });

  // A gallery whose criteria tag is this member's uploader tag: exactly the
  // structure a correction has to carry with it.
  insertPersonaNamedGallery(conn, {
    galleryId: 'gallery_member_a1b2c3d4_highlights',
    ownerMemberId: MOVER_ID,
    ownerSlug: 'member_a1b2c3d4',
    name: 'Highlights',
  });

  conn.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('correcting a profile URL', () => {
  it('moves the URL', async () => {
    const res = await correctSlug(MOVER_ID, 'mia_mover');
    expect(res.status).toBe(303);
    expect(slugOf(MOVER_ID)).toBe('mia_mover');
  });

  it('carries the uploader tag with it, so the galleries built on it still resolve', () => {
    // The tag row itself moved, keeping its id.
    const oldTag = db((conn) => conn.prepare(
      `SELECT id FROM tags WHERE tag_normalized = ?`,
    ).get('#by_member_a1b2c3d4')) as { id: string } | undefined;
    const newTag = db((conn) => conn.prepare(
      `SELECT id, tag_display FROM tags WHERE tag_normalized = ?`,
    ).get('#by_mia_mover')) as { id: string; tag_display: string } | undefined;

    expect(oldTag).toBeUndefined();
    expect(newTag).toBeDefined();
    expect(newTag!.tag_display).toBe('#by_mia_mover');

    // And the gallery still points at it, because the link is by tag id.
    const galleryTag = db((conn) => conn.prepare(
      `SELECT t.tag_normalized FROM member_galleries g
       JOIN member_gallery_tags gt ON gt.gallery_id = g.id
       JOIN tags t ON t.id = gt.tag_id
       WHERE g.owner_member_id = ?`,
    ).get(MOVER_ID)) as { tag_normalized: string } | undefined;
    expect(galleryTag?.tag_normalized).toBe('#by_mia_mover');
  });

  it('records the old and the new value with the reason', () => {
    const row = db((conn) => conn.prepare(
      `SELECT reason_text, metadata_json FROM audit_entries
       WHERE action_type = 'member.slug_corrected' AND entity_id = ?`,
    ).get(MOVER_ID)) as { reason_text: string; metadata_json: string };
    const meta = JSON.parse(row.metadata_json);

    expect(row.reason_text).toBe('member asked for a readable address');
    expect(meta.before).toBe('member_a1b2c3d4');
    expect(meta.after).toBe('mia_mover');
    expect(meta.uploader_tag_moved).toBe(true);
  });

  // Defect caught: the notice's key carries the send time, so a retried send of
  // the same correction mails the member twice instead of collapsing onto one.
  it('keys the member notice on the correction it reports, never on a clock', () => {
    const auditIds = db((conn) => conn.prepare(
      `SELECT id FROM audit_entries WHERE action_type = 'member.slug_corrected' AND entity_id = ?`,
    ).all(MOVER_ID)) as Array<{ id: string }>;
    const keys = db((conn) => conn.prepare(
      `SELECT idempotency_key FROM outbox_emails
       WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'`,
    ).all(MOVER_ID)) as Array<{ idempotency_key: string }>;
    expect(auditIds).toHaveLength(1);
    expect(keys.map((k) => k.idempotency_key)).toEqual([`member_record_corrected:${auditIds[0].id}:${MOVER_ID}`]);
  });

  it('leaves the gallery identifier alone, since it was fixed when the gallery was made', () => {
    const gallery = db((conn) => conn.prepare(
      `SELECT id FROM member_galleries WHERE owner_member_id = ?`,
    ).get(MOVER_ID)) as { id: string };
    expect(gallery.id).toBe('gallery_member_a1b2c3d4_highlights');
  });

  it('refuses a URL another member already holds', async () => {
    const res = await correctSlug(PLAIN_ID, 'hattie_holder');
    expect(res.status).toBe(422);
    expect(slugOf(PLAIN_ID)).toBe('percy_plain');
  });

  it('holds the corrected URL to the rules registration applies', async () => {
    const refusals: Array<[string, string]> = [
      ['a letter with no Latin form', 'percy_plain_東'],
      ['a reserved site word',  'ifpa_plain'],
      ['not carrying the name', 'someone_else'],
      ['too short',             'p'],
    ];
    for (const [label, slug] of refusals) {
      const res = await correctSlug(PLAIN_ID, slug);
      expect(res.status, label).toBe(422);
    }
    expect(slugOf(PLAIN_ID)).toBe('percy_plain');
  });

  // The rule tying an address to the family name cannot be met by a name with
  // no Latin form, so it does not apply to one. Without that, an administrator
  // could not move this member off their unreadable address either, because the
  // correction runs the same rules registration does.
  it('moves a member whose family name has no Latin form onto a readable address', async () => {
    const res = await correctSlug(NO_LATIN_ID, 'wang_wei');
    expect(res.status).toBe(303);
    expect(slugOf(NO_LATIN_ID)).toBe('wang_wei');
  });

  it('still holds that member to every other rule', async () => {
    for (const [label, slug] of [
      ['a reserved site word', 'ifpa_wei'],
      ['a letter with no Latin form', 'wang_wei_東'],
      ['too short',            'w'],
    ] as Array<[string, string]>) {
      expect((await correctSlug(NO_LATIN_ID, slug)).status, label).toBe(422);
    }
    expect(slugOf(NO_LATIN_ID)).toBe('wang_wei');
  });

  // Defect caught: a profile URL cannot be moved without inventing a reason, or
  // the member's email shows a note nobody wrote.
  it('makes a correction with no reason, holding none and emailing no note', async () => {
    const id = db((conn) => insertMember(conn, {
      id: 'sl_unsaid', slug: 'uma_unsaid', display_name: 'Uma Unsaid', real_name: 'Uma Unsaid',
      given_names: 'Uma', family_name: 'Unsaid', login_email: 'sl-unsaid@example.com',
    }));
    const review = await request(createApp())
      .post(`/admin/members/${id}/slug`).set('Cookie', adminCookie())
      .type('form').send({ slug: 'uma_r_unsaid', reason: '  ' });
    expect(review.status).toBe(200);
    expect(review.text).toContain('name="reason" value=""');

    expect((await correctSlug(id, 'uma_r_unsaid', '  ')).status).toBe(303);
    expect(slugOf(id)).toBe('uma_r_unsaid');
    expect(db((conn) => conn.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'member.slug_corrected' AND entity_id = ?",
    ).all(id))).toEqual([{ reason_text: null }]);
    const mail = db((conn) => conn.prepare(
      "SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'",
    ).all(id)) as Array<{ body_text: string }>;
    expect(mail).toHaveLength(1);
    expect(mail[0].body_text).not.toMatch(/note:|null/);
  });

  it('writes nothing when the URL is the one already held', async () => {
    const before = db((conn) => conn.prepare(
      `SELECT COUNT(*) AS c FROM audit_entries
       WHERE action_type = 'member.slug_corrected' AND entity_id = ?`,
    ).get(PLAIN_ID)) as { c: number };

    const res = await correctSlug(PLAIN_ID, 'percy_plain');
    expect(res.status).toBe(303);

    const after = db((conn) => conn.prepare(
      `SELECT COUNT(*) AS c FROM audit_entries
       WHERE action_type = 'member.slug_corrected' AND entity_id = ?`,
    ).get(PLAIN_ID)) as { c: number };
    expect(after.c).toBe(before.c);
  });

  // An administrator types a URL the way registration takes one: folded by the
  // one rule, so the confirmation shows, and the correction stores, the folded form.
  it('folds a typed URL before previewing and storing it', async () => {
    const preview = await request(createApp())
      .post(`/admin/members/${HOLDER_ID}/slug`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ slug: 'Hättie-Holder 2', reason: 'member asked' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('hattie_holder_2');
    const res = await correctSlug(HOLDER_ID, 'Hättie-Holder 2');
    expect(res.status).toBe(303);
    expect(slugOf(HOLDER_ID)).toBe('hattie_holder_2');
  });

  // Defect caught: the notice names the account twice, or the confirmation says a
  // correction cannot be put back when correcting it back restores the address.
  it('words the member\'s notice once and the caution as what really happens', async () => {
    const mail = db((conn) => conn.prepare(
      `SELECT body_text FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'member_record_corrected'`,
    ).get(MOVER_ID)) as { body_text: string };
    expect(mail.body_text).toContain(
      'has corrected your profile address (links you have already shared to the old one no longer work) on your account.');

    const res = await request(createApp())
      .post(`/admin/members/${PLAIN_ID}/slug`)
      .set('Cookie', adminCookie()).type('form').send({ slug: 'percy_plainer', reason: 'member asked' });
    expect(res.text).toContain('<p class="notice notice-warn" role="alert">The old address stops resolving the '
      + 'moment this is applied, and links already shared to it lead nowhere.</p>');
  });

  it('warns on the confirmation that the old address stops working', async () => {
    const res = await request(createApp())
      .post(`/admin/members/${PLAIN_ID}/slug`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ slug: 'percy_plainer', reason: 'member asked' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('lead nowhere');
  });
});

describe('the hashtag crediting the member as a player', () => {
  const VIEWER_ID = 'sl_viewer';
  const get = (path: string) => request(createApp()).get(path)
    .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: VIEWER_ID })}`);
  const previewSlug = (memberId: string, slug: string) => request(createApp())
    .post(`/admin/members/${memberId}/slug`).set('Cookie', adminCookie()).type('form').send({ slug, reason: 'member asked' });
  const tagRow = (tag: string) => db((conn) => conn.prepare('SELECT id FROM tags WHERE tag_normalized = ?').get(tag));
  const correctionOf = (memberId: string) => db((conn) => (conn.prepare(
    `SELECT metadata_json FROM audit_entries WHERE action_type = 'member.slug_corrected' AND entity_id = ?`,
  ).all(memberId) as Array<{ metadata_json: string }>).map((r) => JSON.parse(r.metadata_json) as Record<string, unknown>));

  beforeAll(async () => {
    db((conn) => {
      const seed = (id: string, name: string) => insertMember(conn, {
        id, slug: id, display_name: name, real_name: name, login_email: `${id}@example.com`,
      });
      seed(VIEWER_ID, 'Vic Viewer');
      seed('pia_player', 'Pia Player');
      seed('una_unfilmed', 'Una Unfilmed');
      seed('rob_rival', 'Rob Rival');
      insertMediaItem(conn, { uploader_member_id: VIEWER_ID, caption: 'Pia at Worlds', tags: ['#by_sl_viewer', '#player_pia_player'] });
      insertMediaItem(conn, { uploader_member_id: VIEWER_ID, caption: 'Someone else', tags: ['#by_sl_viewer', '#player_robbie_rival'] });
      const gallery = insertMemberGallery(conn, { id: 'gallery_sl_pia', owner_member_id: VIEWER_ID, name: 'All of Pia' });
      insertGalleryCriterionTag(conn, gallery, (conn.prepare(
        "SELECT id FROM tags WHERE tag_normalized = '#player_pia_player'",
      ).get() as { id: string }).id);
    });
    const { hashtagDiscoveryService } = await import('../../src/services/hashtagDiscoveryService');
    hashtagDiscoveryService.rebuildTagStats();
  });

  // Defect caught: correcting an address takes the player's media off their
  // profile and empties every gallery built on their old hashtag, unannounced.
  it('moves with the address, so every video and gallery crediting them still does', async () => {
    const preview = await previewSlug('pia_player', 'pippa_player');
    expect(preview.text).toContain('Player hashtag');
    expect(preview.text).toContain('#player_pia_player');
    expect(preview.text).toContain('#player_pippa_player');
    expect(tagRow('#player_pia_player'), 'the preview writes nothing').toBeDefined();

    const before = tagRow('#player_pia_player');
    expect((await correctSlug('pia_player', 'pippa_player')).status).toBe(303);
    expect(tagRow('#player_pippa_player')).toEqual(before);
    expect(tagRow('#player_pia_player')).toBeUndefined();

    const profile = await get('/members/pippa_player');
    const href = /<a[^>]*href="([^"]*)"[^>]*>\s*View Player Gallery/.exec(profile.text)?.[1]?.replace(/&amp;/g, '&').replace(/&#x3D;/g, '=');
    expect(href, 'the profile still leads to their media').toBeDefined();
    const shown = await get(href!);
    expect(shown.text).toContain('Pia at Worlds');
    expect(shown.text).not.toContain('Someone else');
    const gallery = await get('/media/gallery_sl_pia');
    expect(gallery.text).toContain('Pia at Worlds');
    expect(db((conn) => conn.prepare(
      "SELECT COUNT(*) AS n FROM media_tags WHERE tag_display = '#player_pippa_player'",
    ).get())).toEqual({ n: 1 });
    expect(correctionOf('pia_player')).toEqual([expect.objectContaining({
      before: 'pia_player', after: 'pippa_player', player_tag_moved: true, player_media_tags_moved: 1,
    })]);
  });

  // Defect caught: a member with no player media cannot have their address
  // corrected, or the log claims a hashtag moved.
  it('changes nothing for a member no media credits', async () => {
    expect((await previewSlug('una_unfilmed', 'ula_unfilmed')).text).not.toContain('Player hashtag');
    expect((await correctSlug('una_unfilmed', 'ula_unfilmed')).status).toBe(303);
    expect(slugOf('una_unfilmed')).toBe('ula_unfilmed');
    expect(tagRow('#player_ula_unfilmed')).toBeUndefined();
    expect(correctionOf('una_unfilmed')).toEqual([expect.objectContaining({
      player_tag_moved: false, player_media_tags_moved: 0,
    })]);
  });

  // Defect caught: one player's media are credited to another, for good.
  it('is refused, in the review too, where the new hashtag credits somebody else', async () => {
    const preview = await previewSlug('rob_rival', 'robbie_rival');
    expect(preview.status).toBe(422);
    expect(preview.text).toContain('The hashtag #player_robbie_rival is already in use');
    // Defect caught: an administrator correcting an address is told to correct a name.
    expect(preview.text).not.toContain('correct the name');
    const res = await correctSlug('rob_rival', 'robbie_rival');
    expect(res.status).toBe(422);
    expect(slugOf('rob_rival')).toBe('rob_rival');
    expect(correctionOf('rob_rival')).toEqual([]);
  });
});
