/**
 * The freestyle media page's way through to browsing every freestyle clip by
 * hashtag: a link to the #freestyle gallery, offered only while a live clip
 * carries #freestyle, because a hashtag links only where media carries it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertFreeformTag,
  insertVideoMediaItem,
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
