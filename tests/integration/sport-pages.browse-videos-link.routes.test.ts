/**
 * Each sport page's way on from its demo to every clip carrying the sport's
 * hashtag: a link to that hashtag's browse page, offered only once a live clip
 * beyond the page's own demo carries the hashtag, so the link always leads to
 * more media than the clip the page already plays.
 *
 * Each demo is seeded the way the curator seed stores it, by its slot's source
 * file name, tagged with the sport's hashtag. The browse address each page
 * should link to is written out here by hand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertCuratorVideo, insertVideoMediaItem } from '../fixtures/factories';
import { SITE_MEDIA_SLOTS, SiteMediaSlotKey } from '../../src/content/siteMedia';

const { dbPath } = setTestEnv('7531');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;
const SYSTEM_ID = 'member_sport_browse_system';

interface SportPage {
  path: string;
  demoSlot: SiteMediaSlotKey;
  hashtag: string;
  browseHref: string;
}

const SPORT_PAGES: SportPage[] = [
  { path: '/net',          demoSlot: 'net_demo',            hashtag: '#net',          browseHref: '/media/browse?tag=net' },
  { path: '/golf',         demoSlot: 'golf_demo',           hashtag: '#golf',         browseHref: '/media/browse?tag=golf' },
  { path: '/x-square',     demoSlot: 'four_square_demo',    hashtag: '#x_square',     browseHref: '/media/browse?tag=x_square' },
  { path: '/sideline',     demoSlot: 'circle_kicking_demo', hashtag: '#sideline',     browseHref: '/media/browse?tag=sideline' },
  { path: '/consecutives', demoSlot: 'consecutives_demo',   hashtag: '#consecutives', browseHref: '/media/browse?tag=consecutives' },
];

const demoMediaId = new Map<string, string>();

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID, slug: 'sport_browse_system', is_system: 1 });
  for (const page of SPORT_PAGES) {
    const slot = SITE_MEDIA_SLOTS[page.demoSlot];
    if (!('sourceFilename' in slot) || slot.sourceFilename === undefined) {
      throw new Error(`${page.demoSlot} is not a stored clip`);
    }
    demoMediaId.set(page.path, insertCuratorVideo(db, {
      uploaderMemberId: SYSTEM_ID,
      sourceFilename: slot.sourceFilename,
      slotTag: page.hashtag,
      caption: `seeded ${page.demoSlot}`,
    }));
  }
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

const actionLinks = (html: string): string[] =>
  [...html.matchAll(/<a href="([^"]+)" class="action-link">/g)].map((m) => m[1]);

describe('sport page browse-videos link', () => {
  // Defect caught: a sport page whose only tagged clip is its own demo links
  // to a browse page showing that same demo again, sending the visitor nowhere new.
  it('offers no link while the page demo is the only clip carrying the hashtag', async () => {
    const app = createApp();
    for (const page of SPORT_PAGES) {
      const res = await request(app).get(page.path);
      expect(res.status, page.path).toBe(200);
      expect(res.text, `${page.path} plays its seeded demo`).toContain(`${demoMediaId.get(page.path)}-video.mp4`);
      expect(actionLinks(res.text), page.path).not.toContain(page.browseHref);
    }
  });

  // Defect caught: once a sport has clips beyond its demo, a visitor on the
  // sport's page has no way on to them, or the link opens another sport's set.
  it('links to the sport hashtag browse page once a clip beyond the demo carries it', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    for (const page of SPORT_PAGES) {
      const slug = page.path.slice(1).replace(/-/g, '_');
      insertVideoMediaItem(db, {
        id: `media_video_sport_browse_${slug}`,
        uploader_member_id: SYSTEM_ID,
        video_platform: 'youtube',
        video_id: `ytsport${slug}`,
        video_url: `https://www.youtube.com/watch?v=ytsport${slug}`,
        uploaded_at: '2026-01-01T00:00:00.000Z',
        tags: [page.hashtag],
      });
    }
    db.close();

    const app = createApp();
    for (const page of SPORT_PAGES) {
      const res = await request(app).get(page.path);
      expect(res.status, page.path).toBe(200);
      const links = actionLinks(res.text);
      expect(links, page.path).toContain(page.browseHref);
      const otherHrefs = SPORT_PAGES.filter((p) => p !== page).map((p) => p.browseHref);
      expect(links.filter((h) => otherHrefs.includes(h)), page.path).toEqual([]);
    }
  });
});
