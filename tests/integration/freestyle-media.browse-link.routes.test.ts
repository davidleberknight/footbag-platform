/**
 * The freestyle media page's way through to browsing every freestyle clip by
 * hashtag: a link to the #freestyle gallery, offered only while a live clip
 * carries #freestyle, because a hashtag links only where media carries it.
 * Each folder card's button names the folder it opens.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertFreeformTag,
  insertVideoMediaItem,
  insertMediaItem,
  insertMemberGallery,
  insertGalleryCriterionTag,
  attachMediaTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7504');
let createApp: Awaited<ReturnType<typeof importApp>>;
const SYSTEM_ID = 'member_browse_link_system';
let freestyleTagId: string;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID, slug: 'browse_link_system', is_system: 1 });
  freestyleTagId = insertFreeformTag(db, { tag_normalized: '#freestyle', tag_display: '#freestyle' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

const browseLink = (html: string): RegExpMatchArray | null =>
  html.match(/<a href="([^"]+)" class="action-link">/);

describe('GET /freestyle/media browse-by-hashtag link', () => {
  // Defect caught: the page links to a #freestyle gallery that holds nothing,
  // sending the visitor to an empty page.
  it('offers no link while no live clip carries #freestyle', async () => {
    const res = await request(createApp()).get('/freestyle/media');
    expect(res.status).toBe(200);
    expect(browseLink(res.text)).toBeNull();
  });

  // Defect caught: a visitor on the curated collections has no way through to
  // browsing every freestyle clip by hashtag, or the link opens the wrong gallery.
  it('links to the #freestyle hashtag gallery once a live clip carries #freestyle', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    const id = insertVideoMediaItem(db, {
      id: 'media_video_browse_link',
      uploader_member_id: SYSTEM_ID,
      caption: 'A freestyle clip',
      uploaded_at: '2026-01-01T00:00:00.000Z',
      video_platform: 'youtube',
      video_id: 'ytbrowse01',
      video_url: 'https://www.youtube.com/watch?v=ytbrowse01',
      thumbnail_url: null,
      width_px: 1280,
      height_px: 720,
      moderation_status: 'active',
      source_id: null,
    });
    attachMediaTag(db, id, freestyleTagId);
    db.close();

    const res = await request(createApp()).get('/freestyle/media');
    expect(res.status).toBe(200);
    expect(browseLink(res.text)?.[1]).toBe('/media/browse?tag=freestyle');
  });
});

describe('GET /freestyle/media folder buttons', () => {
  // Defect caught: every folder card's button reads a bare "Watch", so a
  // visitor tabbing through the buttons, or a screen reader listing them,
  // hears one label for many different galleries.
  it('names each folder in its own button', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    for (const galleryId of ['gallery_tricks_of_the_trade', 'gallery_anz_trikz']) {
      const tagId = insertFreeformTag(db, { tag_normalized: `#${galleryId}`, tag_display: `#${galleryId}` });
      insertMemberGallery(db, { id: galleryId, owner_member_id: SYSTEM_ID, created_by: SYSTEM_ID, name: galleryId });
      insertGalleryCriterionTag(db, galleryId, tagId);
      const mediaId = insertMediaItem(db, { uploader_member_id: SYSTEM_ID, uploaded_at: '2025-01-01T00:00:00.000Z' });
      attachMediaTag(db, mediaId, tagId);
    }
    db.close();

    const res = await request(createApp()).get('/freestyle/media');
    expect(res.status).toBe(200);
    const buttons = [...res.text.matchAll(/<a href="([^"]+)" class="btn btn-outline card-link">([^<]*)<\/a>/g)]
      .map(([, href, label]) => ({ href, label }));
    expect(buttons).toContainEqual({ href: '/media/gallery_tricks_of_the_trade', label: 'Watch Tricks of the Trade' });
    expect(buttons).toContainEqual({ href: '/media/gallery_anz_trikz', label: 'Watch Anz Trikz' });
    expect(buttons.map(b => b.label), 'a bare Watch button').not.toContain('Watch');
  });
});
