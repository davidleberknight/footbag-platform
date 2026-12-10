/**
 * The /media hub's sport row: one card per sport whose hashtag a live clip
 * carries, in the hub's sport order, each leading to the sport's collection
 * page where one exists and to the browse page for its hashtag otherwise, so a
 * visitor can choose a sport without knowing its hashtag. A sport with no live
 * clip has no card. Each destination is offered by one card only.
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
  insertMemberGallery,
  insertGalleryCriterionTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7521');
let createApp: Awaited<ReturnType<typeof importApp>>;
const SYSTEM_ID = 'member_hub_sports_system';
const tagIds: Record<string, string> = {};
let clip = 0;

function insertClip(
  db: BetterSqlite3.Database,
  tag: string,
  moderation_status: 'active' | 'removed_by_admin' = 'active',
): void {
  clip += 1;
  const id = insertVideoMediaItem(db, {
    id: `media_video_hub_sport_${clip}`,
    uploader_member_id: SYSTEM_ID,
    caption: `Sport clip ${clip}`,
    uploaded_at: '2026-01-01T00:00:00.000Z',
    video_platform: 'youtube',
    video_id: `ythubsp${clip}`,
    video_url: `https://www.youtube.com/watch?v=ythubsp${clip}`,
    moderation_status,
  });
  attachMediaTag(db, id, tagIds[tag]);
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID, slug: 'hub_sports_system', is_system: 1, onboarding: 'none' });
  for (const tag of ['#freestyle', '#net', '#sideline', '#golf', '#x_square', '#consecutives', '#chinlone']) {
    tagIds[tag] = insertFreeformTag(db, { tag_normalized: tag, tag_display: tag });
  }
  // Live clips for five of the seven sport hashtags. Golf's only clip was
  // removed by an administrator, and nothing carries #x_square.
  for (const tag of ['#chinlone', '#consecutives', '#sideline', '#net', '#freestyle']) insertClip(db, tag);
  insertClip(db, '#golf', 'removed_by_admin');
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// The sport row's cards are the ones whose title is the card's link.
const sportCardHrefs = (html: string): string[] =>
  [...html.matchAll(/<div class="card-title"><a href="([^"]+)" class="card-link">/g)].map((m) => m[1]);

// Every card on the hub carries exactly one card-link; the site frame carries none.
const allCardHrefs = (html: string): string[] =>
  [...html.matchAll(/<a href="([^"]+)" class="[^"]*\bcard-link\b[^"]*">/g)].map((m) => m[1]);

describe('GET /media sport row', () => {
  // Defect caught: a visitor cannot find a sport's videos without knowing its
  // hashtag, is offered a sport with nothing to watch (no clip, or only a
  // removed one), meets the sports out of order, or is sent somewhere other
  // than the sport's collection or its hashtag gallery.
  it('shows a card for each sport with a live clip, in order, linking to its collection or hashtag', async () => {
    const res = await request(createApp()).get('/media');
    expect(res.status).toBe(200);
    // ordering-is-the-contract: Freestyle, Net, Hack, Golf, X-Square, Consecutives, Related Sports.
    expect(sportCardHrefs(res.text)).toEqual([
      '/freestyle/media',
      '/media/browse?tag=net',
      '/media/browse?tag=sideline',
      '/media/browse?tag=consecutives',
      // No chinlone gallery is seeded yet, so Related Sports opens its hashtag.
      '/media/browse?tag=chinlone',
    ]);
  });

  // Defect caught: once the chinlone collection exists, Related Sports still
  // opens the bare hashtag instead of the collection, or one destination is
  // offered by two cards on the hub (a sport card beside an old standalone
  // collection card), so the visitor meets the same choice twice.
  it('leads Related Sports to the chinlone gallery and offers each destination once', async () => {
    const db = new BetterSqlite3(dbPath);
    db.pragma('foreign_keys = ON');
    insertMemberGallery(db, {
      id: 'gallery_chinlone',
      owner_member_id: SYSTEM_ID,
      name: 'Chinlone',
    });
    insertGalleryCriterionTag(db, 'gallery_chinlone', tagIds['#chinlone']);
    db.close();

    const res = await request(createApp()).get('/media');
    expect(res.status).toBe(200);
    expect(sportCardHrefs(res.text).at(-1)).toBe('/media/gallery_chinlone');

    const cards = allCardHrefs(res.text);
    expect(cards.length, cards.join(', ')).toBe(new Set(cards).size);
    // ordering-is-the-contract: the browse card, the sport row, then the
    // Curated galleries card (its gallery now has an item); a visitor holds no
    // member gallery or share card here, and no other card exists.
    expect(cards).toEqual([
      '/media/browse',
      '/freestyle/media',
      '/media/browse?tag=net',
      '/media/browse?tag=sideline',
      '/media/browse?tag=consecutives',
      '/media/gallery_chinlone',
      '/media/curated-galleries',
    ]);
  });
});
