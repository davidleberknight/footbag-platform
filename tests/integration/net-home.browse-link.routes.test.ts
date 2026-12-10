/**
 * The net home page's way on from its videos to every net clip: a link to the
 * #net hashtag gallery, offered only while a live clip carries #net, because a
 * hashtag links only where media carries it.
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

const { dbPath } = setTestEnv('7522');
let createApp: Awaited<ReturnType<typeof importApp>>;
const SYSTEM_ID = 'member_net_browse_system';
let netTagId: string;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID, slug: 'net_browse_system', is_system: 1 });
  netTagId = insertFreeformTag(db, { tag_normalized: '#net', tag_display: '#net' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

const browseLinks = (html: string): string[] =>
  [...html.matchAll(/<a href="([^"]+)" class="action-link">/g)].map((m) => m[1]);

describe('GET /net browse-net-videos link', () => {
  // Defect caught: the net page links to a #net gallery that holds nothing,
  // sending the visitor to an empty page.
  it('offers no link while no live clip carries #net', async () => {
    const res = await request(createApp()).get('/net');
    expect(res.status).toBe(200);
    expect(browseLinks(res.text)).not.toContain('/media/browse?tag=net');
  });

  // Defect caught: a visitor who has watched the net demonstrations has no way
  // on to every net clip, or the link opens the wrong hashtag gallery.
  it('links to the #net hashtag gallery once a live clip carries #net', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    const id = insertVideoMediaItem(db, {
      id: 'media_video_net_browse_link',
      uploader_member_id: SYSTEM_ID,
      caption: 'A net clip',
      uploaded_at: '2026-01-01T00:00:00.000Z',
      video_platform: 'youtube',
      video_id: 'ytnetbrowse1',
      video_url: 'https://www.youtube.com/watch?v=ytnetbrowse1',
      moderation_status: 'active',
    });
    attachMediaTag(db, id, netTagId);
    db.close();

    const res = await request(createApp()).get('/net');
    expect(res.status).toBe(200);
    expect(browseLinks(res.text)).toContain('/media/browse?tag=net');
  });
});
