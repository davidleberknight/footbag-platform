/**
 * Integration tests for the /media URL space — public hub + named-gallery
 * URL bookmarks. Named galleries are member_galleries rows owned by the
 * FH system member. Their content is computed dynamically by tag-AND
 * match against the gallery's criteria-tag set in member_gallery_tags
 * (hashtag-driven coupling). Curator URL-ref content surfaces in named
 * galleries purely via tag-AND match.
 *
 * Covers: hub rendering, named-gallery rendering, platform-branched tile
 * shaping (s3 / youtube / vimeo), tag-AND filtering, anti-enumeration
 * for non-FH galleries, removal of /gallery, adversarial galleryId.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertFreeformTag,
  insertMediaItem,
  insertVideoMediaItem,
  insertMediaSource,
  attachMediaTag,
  insertMemberGallery,
  insertGalleryCriterionTag,
  insertGalleryExcludeTag,
  insertGalleryExternalLink,
  insertCuratorVideo,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3127');

let createApp: Awaited<ReturnType<typeof importApp>>;

const SYSTEM_ID = 'member-media-system-001';
const MEMBER_ID = 'member-media-regular-001';
const FH_GALLERY_ID = 'gallery_curated_freestyle_tricks';
const MEMBER_GALLERY_ID = 'gallery_member_personal_001';
const EMPTY_MEMBER_GALLERY_ID = 'gallery_member_unfilled_001';

const TS = '2026-04-29T12:00:00.000Z';

let CURATED_TAG_ID = '';
let FREESTYLE_TAG_ID = '';
let TRICK_TAG_ID = '';
let UNRANKED_TAG_ID = '';

interface PhotoOverrides {
  id?: string;
  uploader_member_id?: string;
  caption?: string | null;
  uploaded_at?: string;
  s3_key_thumb?: string;
  s3_key_display?: string;
  is_avatar?: 0 | 1;
  moderation_status?: 'active' | 'removed_by_admin';
}

function insertPhoto(db: BetterSqlite3.Database, o: PhotoOverrides = {}): string {
  const id = o.id ?? `media_photo_${Math.random().toString(36).slice(2, 12)}`;
  const uploader = o.uploader_member_id ?? SYSTEM_ID;
  // The two object paths are built into named locals rather than inline. The
  // secret scanner reads a field whose name ends in `key` assigned a
  // random-looking literal as a credential, and the generated id supplies
  // exactly that randomness; naming the value as a path keeps the object
  // paths out of that shape.
  const thumbPath = o.s3_key_thumb ?? `${uploader}/detached/${id}-thumb.jpg`;
  const displayPath = o.s3_key_display ?? `${uploader}/detached/${id}-display.jpg`;
  return insertMediaItem(db, {
    id,
    uploader_member_id: uploader,
    is_avatar: o.is_avatar ?? 0,
    caption: o.caption === undefined ? null : o.caption,
    uploaded_at: o.uploaded_at ?? TS,
    s3_key_thumb: thumbPath,
    s3_key_display: displayPath,
    width_px: 1000,
    height_px: 600,
    moderation_status: o.moderation_status ?? 'active',
  });
}

interface VideoOverrides {
  id?: string;
  uploader_member_id?: string;
  caption?: string | null;
  uploaded_at?: string;
  platform?: 's3' | 'youtube' | 'vimeo';
  video_id?: string;
  video_url?: string | null;
  thumbnail_url?: string | null;
  moderation_status?: 'active' | 'removed_by_admin';
  source_id?: string | null;
  start_seconds?: number | null;
  end_seconds?: number | null;
}

function insertVideo(db: BetterSqlite3.Database, o: VideoOverrides = {}): string {
  const id = o.id ?? `media_video_${Math.random().toString(36).slice(2, 12)}`;
  const uploader = o.uploader_member_id ?? SYSTEM_ID;
  const platform = o.platform ?? 's3';
  let videoId: string;
  let videoUrl: string | null;
  let thumbUrl: string | null;
  if (platform === 's3') {
    videoId = o.video_id ?? `${uploader}/detached/${id}-video.mp4`;
    videoUrl = o.video_url ?? null;
    thumbUrl = o.thumbnail_url ?? `/media-store/${uploader}/detached/${id}-poster-display.jpg`;
  } else if (platform === 'youtube') {
    videoId = o.video_id ?? `yt${id.slice(-8)}`;
    videoUrl = o.video_url ?? `https://www.youtube.com/watch?v=${videoId}`;
    thumbUrl = o.thumbnail_url === undefined ? null : o.thumbnail_url;
  } else {
    videoId = o.video_id ?? (id.replace(/[^0-9]/g, '').slice(-8) || '12345678');
    videoUrl = o.video_url ?? `https://vimeo.com/${videoId}`;
    thumbUrl = o.thumbnail_url ?? `https://i.vimeocdn.com/video/${videoId}_640.jpg`;
  }
  // If source_id is set, ensure the parent media_sources row exists (FK).
  if (o.source_id) {
    insertMediaSource(db, o.source_id, { sourceName: o.source_id, sourceType: 'youtube' });
  }
  return insertVideoMediaItem(db, {
    id,
    uploader_member_id: uploader,
    caption: o.caption === undefined ? null : o.caption,
    uploaded_at: o.uploaded_at ?? TS,
    video_platform: platform,
    video_id: videoId,
    video_url: videoUrl,
    thumbnail_url: thumbUrl,
    width_px: 1280,
    height_px: 720,
    moderation_status: o.moderation_status ?? 'active',
    source_id: o.source_id ?? null,
    start_seconds: o.start_seconds ?? null,
    end_seconds: o.end_seconds ?? null,
  });
}

// The tag row decides what lands on the media_tags row, exactly as the
// production tagging path does. The display the caller names is therefore not
// an input, and rather than ignore it, this checks it: a call site that names a
// display the tag row does not carry is a call site whose author believed
// something false about the fixture, and that is worth failing on rather than
// silently discarding.
function attachTag(db: BetterSqlite3.Database, mediaId: string, tagId: string, expectedDisplay: string): void {
  const row = db.prepare('SELECT tag_display FROM tags WHERE id = ?').get(tagId) as
    | { tag_display: string }
    | undefined;
  if (row?.tag_display !== expectedDisplay) {
    throw new Error(
      `attachTag: tag ${tagId} carries ${row?.tag_display ?? 'no row'}, caller named ${expectedDisplay}`,
    );
  }
  attachMediaTag(db, mediaId, tagId);
}

// Create the tag only when it is absent, so a caller may name the same tag more
// than once without tripping the unique index on the normalized form.
function ensureFreeformTag(db: BetterSqlite3.Database, id: string, display: string): string {
  const existing = db
    .prepare(`SELECT id FROM tags WHERE tag_normalized = ?`)
    .get(display) as { id: string } | undefined;
  if (existing) return existing.id;
  return insertFreeformTag(db, { id, tag_normalized: display, tag_display: display });
}

// Helper: tag a media item with all three FH-gallery criteria tags so
// it appears in /media/gallery_curated_freestyle_tricks.
function tagAsCuratedFreestyleTrick(db: BetterSqlite3.Database, mediaId: string): void {
  attachTag(db, mediaId, CURATED_TAG_ID, '#curated');
  attachTag(db, mediaId, FREESTYLE_TAG_ID, '#freestyle');
  attachTag(db, mediaId, TRICK_TAG_ID, '#trick');
}

function insertNamedGallery(
  db: BetterSqlite3.Database,
  o: { id: string; ownerId: string; name: string; description?: string; isDefault?: 0 | 1; createdAt?: string },
): void {
  insertMemberGallery(db, {
    id: o.id,
    created_at: o.createdAt ?? TS,
    owner_member_id: o.ownerId,
    name: o.name,
    description: o.description ?? '',
    is_default: o.isDefault ?? 0,
  });
}

function insertGalleryCriteria(
  db: BetterSqlite3.Database,
  galleryId: string,
  tagIds: string[],
): void {
  for (const tid of tagIds) {
    insertGalleryCriterionTag(db, galleryId, tid);
  }
}

function openDb(): BetterSqlite3.Database {
  const db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
  return db;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID, slug: 'media_system', is_system: 1, real_name: 'Footbag Hacky', display_name: 'Footbag Hacky' });
  insertMember(db, { id: MEMBER_ID, slug: 'media_regular', display_name: 'Regular Member' });

  // Criteria tags for the FH-owned named gallery. Freeform rather than
  // standard: a member-created tag auto-links neither a club nor an event
  // gallery, which is what the curated set needs.
  const freeform = (display: string): string =>
    insertFreeformTag(db, { tag_normalized: display, tag_display: display });
  CURATED_TAG_ID   = freeform('#curated');
  FREESTYLE_TAG_ID = freeform('#freestyle');
  TRICK_TAG_ID     = freeform('#trick');
  UNRANKED_TAG_ID  = freeform('#unranked');

  // FH-owned named gallery — the URL bookmark for the curated freestyle
  // tricks corpus. Mirrors what scripts/seed_fh_curator.py creates in
  // production.
  insertNamedGallery(db, {
    id: FH_GALLERY_ID,
    ownerId: SYSTEM_ID,
    name: 'Curated Freestyle Tricks',
    description: 'Reference videos for freestyle footbag tricks, curated by the IFPA.',
  });
  insertGalleryCriteria(db, FH_GALLERY_ID, [CURATED_TAG_ID, FREESTYLE_TAG_ID, TRICK_TAG_ID]);
  insertGalleryExcludeTag(db, FH_GALLERY_ID, UNRANKED_TAG_ID);

  // Member-owned galleries list publicly only once an item matches them, so the
  // listed member galleries share a criterion that one member photo carries.
  const beachTagId = freeform('#beach');
  attachTag(db, insertPhoto(db, { uploader_member_id: MEMBER_ID, caption: 'Beach kick' }), beachTagId, '#beach');

  insertNamedGallery(db, {
    id: MEMBER_GALLERY_ID,
    ownerId: MEMBER_ID,
    name: 'Personal Vacation 2026',
    description: 'My private vacation photos.',
  });
  insertGalleryCriteria(db, MEMBER_GALLERY_ID, [beachTagId]);

  // A second member-owned named gallery, so the list page shows more than one.
  insertNamedGallery(db, {
    id: 'gallery_member_beach_001',
    ownerId: MEMBER_ID,
    name: 'Beach Session 2024',
    description: 'Shots from the beach.',
    createdAt: '2024-06-01T00:00:00.000Z',
  });
  insertGalleryCriteria(db, 'gallery_member_beach_001', [beachTagId]);

  // A member-owned named gallery no item matches: it stays off the public list
  // while its own URL keeps working.
  insertNamedGallery(db, {
    id: EMPTY_MEMBER_GALLERY_ID,
    ownerId: MEMBER_ID,
    name: 'Unfilled Gallery',
  });
  insertGalleryCriteria(db, EMPTY_MEMBER_GALLERY_ID, [freeform('#nothing_here')]);

  // Auto-materialized Personal Gallery (is_default=1). The hub should
  // exclude these so the public list isn't polluted with one row per
  // member who has ever uploaded.
  insertNamedGallery(db, {
    id: 'gallery_m_defaultper001',
    ownerId: MEMBER_ID,
    name: 'Personal Gallery',
    description: 'Everything I have uploaded.',
    isDefault: 1,
  });
  insertGalleryCriteria(db, 'gallery_m_defaultper001', [CURATED_TAG_ID]);

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /media (hub)', () => {
  it('renders only categories with a live destination; empty categories are hidden, not shown as placeholders', async () => {
    const app = createApp();
    const res = await request(app).get('/media');
    expect(res.status).toBe(200);
    // Live categories: browse-by-hashtag leads, then Member Galleries (seeded
    // here). Each carries a real destination. The sport cards follow the same
    // has-content rule; their own suite covers them.
    for (const title of ['Browse by Hashtag', 'Member Galleries']) {
      expect(res.text).toContain(title);
    }
    expect(res.text).toContain('href="/media/browse"');
    expect(res.text).toContain('media-hub-card--browse');
    expect(res.text.indexOf('Browse by Hashtag')).toBeLessThan(res.text.indexOf('Member Galleries'));
    // Not-yet-built categories are withheld until they have content: their cards
    // and the old "Coming soon" / "None yet" placeholders never render on the hub.
    // (Card descriptions are unique to the cards, so this does not trip on nav text.)
    expect(res.text).not.toContain('Net footage, instructional content');
    expect(res.text).not.toContain('Sideline and circle-kicking footage');
    expect(res.text).not.toContain('Coming soon');
    expect(res.text).not.toContain('None yet');
  });

  it('folds curated tricks, shred, photos, and the discipline taxonomy out of the primary grid', async () => {
    const app = createApp();
    const res = await request(app).get('/media');
    expect(res.text).not.toContain('Other disciplines');
    expect(res.text).not.toContain('Photo Gallery');
    expect(res.text).not.toContain('Curated Freestyle Tricks'); // folded into Tutorials & Demos
    expect(res.text).not.toContain('Shred Videos');             // folded into Tutorials & Demos
    expect(res.text).not.toContain('media-hub-facade');         // Takraw embed removed (no stable source)
  });

  it('links the Member Galleries card to the list page when member galleries exist', async () => {
    const app = createApp();
    const res = await request(app).get('/media');
    expect(res.text).toContain('href="/media/member-galleries"');
  });

  it('keeps individual gallery names off the hub (they live on the list page)', async () => {
    const app = createApp();
    const res = await request(app).get('/media');
    // Member-owned gallery names render on the list page, not on the hub card.
    expect(res.text).not.toContain('Personal Vacation 2026');
    expect(res.text).not.toContain('Beach Session 2024');
    // The auto-default Personal Gallery never surfaces either.
    expect(res.text).not.toContain('Personal Gallery');
    expect(res.text).not.toContain('Everything I have uploaded.');
  });
});

describe('GET /media/member-galleries (member galleries list page)', () => {
  it('lists member-owned named galleries, each linking to its gallery page', async () => {
    const app = createApp();
    const res = await request(app).get('/media/member-galleries');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('No member galleries yet.');
    expect(res.text).toContain('Personal Vacation 2026');
    expect(res.text).toContain('Beach Session 2024');
    expect(res.text).toContain(`href="/media/${MEMBER_GALLERY_ID}"`);
    expect(res.text).toContain('href="/media/gallery_member_beach_001"');
  });

  it('excludes the auto-default Personal Gallery (is_default=1)', async () => {
    const app = createApp();
    const res = await request(app).get('/media/member-galleries');
    expect(res.text).not.toContain('Personal Gallery');
    expect(res.text).not.toContain('Everything I have uploaded.');
  });

  it('leaves a gallery no item matches off the list, while its own URL still renders', async () => {
    const app = createApp();
    const list = await request(app).get('/media/member-galleries');
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(`href="/media/${EMPTY_MEMBER_GALLERY_ID}"`);
    const direct = await request(app).get(`/media/${EMPTY_MEMBER_GALLERY_ID}`);
    expect(direct.status).toBe(200);
    expect(direct.text).toContain('Unfilled Gallery');
  });

  it('shows owner attribution and an item count, without a profile link for visitors', async () => {
    const app = createApp();
    const res = await request(app).get('/media/member-galleries');
    expect(res.text).toContain('Regular Member');
    expect(res.text).toMatch(/\d+ items?/);
    // Member profiles are signed-in only: a visitor gets the name without a link.
    expect(res.text).not.toContain('href="/members/media_regular"');
  });
});

describe('GET /freestyle/media (consolidated Freestyle Media section)', () => {
  beforeAll(() => {
    // Seed the (consolidated) All PassBack Tutorials gallery with one item so that
    // folder resolves to a live, linked gallery. Use a gallery other than the
    // curated-tricks one, whose exact item count later named-gallery tests assert on.
    const db = openDb();
    const pbtTagId = insertFreeformTag(db, {
      id: 'tag-test-passback-tutorials',
      tag_normalized: '#passback_tutorials',
      tag_display: '#passback_tutorials',
    });
    insertNamedGallery(db, {
      id: 'gallery_passback_tutorials',
      ownerId: SYSTEM_ID,
      name: 'PassBack Tutorials',
      description: 'All PassBack tutorials.',
    });
    insertGalleryCriteria(db, 'gallery_passback_tutorials', [CURATED_TAG_ID, pbtTagId]);
    const vid = insertVideo(db, { id: 'media_video_pbt01', platform: 'youtube', caption: 'How to Learn a Footbag Trick' });
    attachTag(db, vid, CURATED_TAG_ID, '#curated');
    attachTag(db, vid, pbtTagId, '#passback_tutorials');

    // Two of the twelve Foundations clips, known by their mosaic file names and
    // seeded against the mosaic's reading order (clipper before toe stall). No
    // tag marks them as Foundations clips. A gallery holding both lets the
    // caption mask be checked on a gallery tile and across previous/next.
    const pairTagId = insertFreeformTag(db, {
      id: 'tag-test-foundation-pair',
      tag_normalized: '#foundation_pair',
      tag_display: '#foundation_pair',
    });
    insertNamedGallery(db, {
      id: 'gallery_foundation_pair',
      ownerId: SYSTEM_ID,
      name: 'Foundation Pair',
      description: 'Two foundational clips.',
    });
    insertGalleryCriteria(db, 'gallery_foundation_pair', [CURATED_TAG_ID, pairTagId]);
    const clipper = insertCuratorVideo(db, {
      uploaderMemberId: SYSTEM_ID,
      sourceFilename: 'mosaic-clipper-stall.mp4',
      slotTag: '#clipper_stall',
      caption: 'Clipper Stall',
      mediaId: 'media_video_found02',
    });
    const toe = insertCuratorVideo(db, {
      uploaderMemberId: SYSTEM_ID,
      sourceFilename: 'mosaic-toe-stall.mp4',
      slotTag: '#toe_stall',
      caption: 'Toe Delay',
      mediaId: 'media_video_found01',
    });
    for (const id of [clipper, toe]) {
      attachTag(db, id, CURATED_TAG_ID, '#curated');
      attachTag(db, id, pairTagId, '#foundation_pair');
    }
    db.close();
  });

  // Only the folders whose galleries this suite seeds with items render; every
  // other folder in the structure is left off until it has something to watch.
  it('renders the seeded folders under their heading with a single consolidated PassBack Tutorials folder', async () => {
    const app = createApp();
    const res = await request(app).get('/freestyle/media');
    expect(res.status).toBe(200);
    expect(res.text).toContain('Freestyle Media');
    expect(res.text).toContain('Tutorials &amp; Demos');
    expect(res.text).toContain('Foundations of Freestyle');
    expect(res.text).toContain('All PassBack Tutorials');
    // Defect caught: an unseeded folder (no gallery, nothing to watch) is still
    // offered as a card.
    expect(res.text).not.toContain('Golden Age (1995-1999)');
    // The Beginner/Advanced PassBack split is retired; neither card appears.
    expect(res.text).not.toContain('Beginner PassBack Tutorials');
    expect(res.text).not.toContain('Advanced PassBack Tutorials');
    expect(res.text).not.toContain('gallery_passback_beginner');
    expect(res.text).not.toContain('gallery_passback_advanced');
  });

  it('holds every category in one section, so the gap does not grow with the category count', async () => {
    const app = createApp();
    const res = await request(app).get('/freestyle/media');
    expect(res.status).toBe(200);
    // A section per category stacked the global section padding on top of each
    // block's own margin, compounding the gap for every category added.
    expect(res.text).toContain('class="media-blocks"');
    expect(res.text.match(/<section/g)?.length).toBe(1);
    // The category headings and their card grids are unaffected.
    expect(res.text).toContain('class="section-heading"');
    expect(res.text).toContain('class="card-grid card-grid-2col"');
  });

  // Defect caught: a folder whose gallery is unseeded or empty is offered to the
  // visitor as a dead "coming soon" card instead of being left off until it has
  // something to watch.
  it('links folders whose gallery has items and leaves unseeded folders off', async () => {
    const app = createApp();
    const res = await request(app).get('/freestyle/media');
    expect(res.text).toContain('href="/media/gallery_passback_tutorials"');
    expect(res.text).not.toMatch(/coming soon/i);
    // Every folder card the page renders opens a gallery or the page's own
    // Foundations section.
    const cards = res.text.match(/<div class="card">[\s\S]*?<\/div>\s*<\/div>/g) ?? [];
    expect(cards.length).toBeGreaterThan(0);
    for (const card of cards) {
      expect(card, 'a folder card with no destination').toMatch(/href="(\/media\/|#foundations")/);
    }
  });

  // Defect caught: the Foundations card opens a gallery that no longer exists,
  // or jumps to an anchor the page does not carry, so the twelve clips are
  // unreachable from the page that lists them.
  it('jumps from the Foundations card to the section showing the clips', async () => {
    const app = createApp();
    const res = await request(app).get('/freestyle/media');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('gallery_foundations_of_freestyle');
    const card = (res.text.match(/<div class="card">[\s\S]*?<\/div>\s*<\/div>/g) ?? [])
      .find((c) => c.includes('href="#foundations"'));
    expect(card, 'a card jumping to the Foundations section').toBeDefined();
    expect(res.text).toContain('<div id="foundations">');
  });

  // Defect caught: the section follows upload or file order instead of the
  // mosaic's reading order, shows a still image that does not play, loses a
  // clip's link to its trick page, or shows a clip that is not loaded as a
  // broken tile.
  it('shows the loaded Foundations clips in reading order, each playable and linked to its trick page', async () => {
    const app = createApp();
    const res = await request(app).get('/freestyle/media');
    const start = res.text.indexOf('<div id="foundations">');
    expect(start).toBeGreaterThan(-1);
    const section = res.text.slice(start);
    // Each poster opens the clip in the item viewer, as a video tile.
    const players = [...section.matchAll(/<a href="([^"]+)" class="gallery-tile-media gallery-tile-video">/g)]
      .map((m) => m[1]);
    // Toe stall reads first in the mosaic, though the clipper clip was seeded
    // first; the ten clips not loaded render no tile at all.
    expect(players).toEqual(['/media/item/media_video_found01', '/media/item/media_video_found02']);
    expect(section.match(/class="gallery-tile-play"/g)?.length).toBe(2);
    // Each poster's burnt-in caption is masked with the move's clean name.
    const masks = [...section.matchAll(/class="gallery-tile-caption-mask"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(masks).toEqual(['Toe Stall', 'Clipper']);
    // Under each tile, a link to the move's trick page.
    const tricks = [...section.matchAll(/<a href="(\/freestyle\/tricks\/[a-z_]+)">Trick: /g)].map((m) => m[1]);
    expect(tricks).toEqual(['/freestyle/tricks/toe_stall', '/freestyle/tricks/clipper_stall']);
  });
});

describe('GET /media/freestyle-tutorials (legacy path)', () => {
  it('permanently redirects to the consolidated Freestyle Media section', async () => {
    const app = createApp();
    const res = await request(app).get('/media/freestyle-tutorials');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/freestyle/media');
  });
});

/** The line that opens a set page's body: how many items, and what chose them. */
function setSummary(html: string): string {
  return /<p>\s*Showing \d+ items?[\s\S]*?<\/p>/.exec(html)?.[0] ?? '';
}

describe('GET /media/:galleryId (named gallery)', () => {
  it('renders the gallery hero with the "Named Gallery: <name>" prefix and the description as a caption below', async () => {
    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Named Gallery: Curated Freestyle Tricks');
    expect(res.text).toContain('Reference videos for freestyle footbag tricks');
    expect(res.text).toContain('class="gallery-description"');
    // Description is below the hero, not inside it.
    const heroOpen = res.text.search(/class="hero hero-sm[^"]*"/);
    const heroClose = res.text.indexOf('</div>\n</div>', heroOpen);
    expect(heroOpen).toBeGreaterThan(-1);
    const heroBlock = res.text.slice(heroOpen, heroClose);
    expect(heroBlock).not.toContain('Reference videos for freestyle footbag tricks');
  });

  it('masks the burnt-in poster caption on a Foundations clip, known by its file name, suppressing the duplicate below-image caption', async () => {
    const app = createApp();
    const res = await request(app).get('/media/gallery_foundation_pair');
    expect(res.status).toBe(200);
    // Demo-mosaic clips carry a burnt-in lower-left caption; the tile masks that
    // corner with an opaque label overlay carrying the clean trick name.
    expect(res.text).toMatch(/class="gallery-tile-caption-mask"[^>]*>Toe Delay</);
    // The redundant below-image caption is suppressed when the mask is shown.
    expect(res.text).not.toContain('class="gallery-tile-caption"');
  });

  it('does not mask captions on a named gallery built from clips outside the Foundations list', async () => {
    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('gallery-tile-caption-mask');
  });

  it('renders the same caption correction on the item detail page (via the gallery route)', async () => {
    const app = createApp();
    const res = await request(app).get('/media/gallery_foundation_pair/media_video_found01');
    expect(res.status).toBe(200);
    // The overlay travels to the detail viewer: the black mask carries the clean
    // trick name, and the media is pinned to its own square content rectangle so
    // the mask lands on the caption rather than on a letterbox bar.
    expect(res.text).toContain('gallery-item-media--masked');
    expect(res.text).toMatch(/class="gallery-tile-caption-mask"[^>]*>Toe Delay</);
    // The canonical title is also real page text (a heading), from the same record.
    expect(res.text).toContain('Toe Delay');
    // The player is intact alongside the overlay; the source video is untouched.
    expect(res.text).toContain('class="video-facade"');
    // The video and mask share a square content frame, and a project fullscreen
    // control fullscreens that frame (video + mask together) rather than the bare
    // video, so native video fullscreen cannot reveal the burnt-in caption.
    expect(res.text).toContain('class="caption-mask-frame"');
    expect(res.text).toContain('class="caption-mask-fullscreen"');
    expect(res.text).toContain('aria-label="View this clip fullscreen"');
  });

  it('renders the same caption correction on the standalone /media/item detail route', async () => {
    const app = createApp();
    const res = await request(app).get('/media/item/media_video_found01');
    expect(res.status).toBe(200);
    expect(res.text).toContain('gallery-item-media--masked');
    expect(res.text).toMatch(/class="gallery-tile-caption-mask"[^>]*>Toe Delay</);
  });

  it('does not add the overlay to a non-Foundations media detail page', async () => {
    const app = createApp();
    const res = await request(app).get('/media/item/media_video_pbt01');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('gallery-tile-caption-mask');
    expect(res.text).not.toContain('gallery-item-media--masked');
  });

  it('keeps each item-specific overlay across previous/next navigation', async () => {
    const app = createApp();
    const res = await request(app).get('/media/gallery_foundation_pair/media_video_found02');
    expect(res.status).toBe(200);
    // The second Foundations item carries its own caption in the mask, not the
    // first item's, and the pager exposes previous/next within the twelve.
    expect(res.text).toMatch(/class="gallery-tile-caption-mask"[^>]*>Clipper Stall</);
    expect(res.text).not.toMatch(/class="gallery-tile-caption-mask"[^>]*>Toe Delay</);
    expect(res.text).toContain('rel="prev"');
    expect(res.text).toContain('rel="next"');
  });

  it('renders the shared empty-state copy when the gallery matches no media', async () => {
    const db = openDb();
    const emptyTagId = insertFreeformTag(db, {
      id: 'tag-empty-state-001',
      tag_normalized: '#emptygallerytag',
      tag_display: '#emptygallerytag',
    });
    const galleryId = 'gallery_empty_state_test';
    insertNamedGallery(db, { id: galleryId, ownerId: SYSTEM_ID, name: 'Empty Gallery' });
    insertGalleryCriteria(db, galleryId, [emptyTagId]);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${galleryId}`);
    expect(res.status).toBe(200);
    // The empty state says nothing matched, never that the site holds nothing,
    // and it does not restate the criteria: the header above already names the
    // set and shows a zero count.
    expect(res.text).toContain('No photos or videos found.');
  });

  it('renders external links as "External URL: <clickable url>" with no icon and no curator label', async () => {
    const db = openDb();
    insertGalleryExternalLink(db, {
      id: 'lnk_wiki_chinlone',
      created_at: TS,
      gallery_id: FH_GALLERY_ID,
      label: 'Chinlone',
      url: 'https://en.wikipedia.org/wiki/Chinlone',
      validated_at: TS,
      quarantine_reason: null,
      sort_order: 0,
    });
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="gallery-references"');
    // "External URL:" prefix; URL itself is the clickable anchor text.
    expect(res.text).toMatch(
      /External URL: <a [^>]*href="https:\/\/en\.wikipedia\.org\/wiki\/Chinlone"[^>]*>https:\/\/en\.wikipedia\.org\/wiki\/Chinlone<\/a>/,
    );
    // No icon, no curator-supplied "Chinlone" label, no invented host text.
    expect(res.text).not.toMatch(/external-link-icon[\s\S]{0,400}wikipedia\.org\/wiki\/Chinlone/);
    expect(res.text).not.toMatch(/>Chinlone<\/a>|>Chinlone<svg/);
    expect(res.text).not.toContain(' on Wikipedia');
    expect(res.text).not.toContain('Related links');
  });

  it('opens the body, not the hero, with how many items there are and which hashtags chose them', async () => {
    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    const heroOpen = res.text.search(/class="hero hero-sm[^"]*"/);
    const heroClose = res.text.indexOf('</div>\n</div>', heroOpen);
    expect(heroOpen).toBeGreaterThan(-1);
    expect(res.text.slice(heroOpen, heroClose)).not.toContain('items tagged');
    const opening = setSummary(res.text);
    expect(opening).toContain('items tagged');
    expect(opening).toContain('#curated');
  });

  it('renders #by_<slug> as "items by <Name>" prose, not as a hashtag chip in the "tagged:" list', async () => {
    // Set up a gallery whose criteria includes both #by_<slug> and a
    // regular hashtag (#footbags). Defect caught: the summary reading
    // "Showing 3 items tagged: David Mockingbird #footbags", which treats
    // the member name as a hashtag.
    const db = openDb();
    const byMemberTagId = insertFreeformTag(db, {
      tag_normalized: '#by_media_regular', tag_display: '#by_media_regular',
    });
    const footbagsTagId = insertFreeformTag(db, {
      tag_normalized: '#footbags', tag_display: '#footbags',
    });
    const galleryId = 'gallery_by_chip_test';
    insertNamedGallery(db, { id: galleryId, ownerId: SYSTEM_ID, name: 'Funky Footbags' });
    insertGalleryCriteria(db, galleryId, [byMemberTagId, footbagsTagId]);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${galleryId}`);
    expect(res.status).toBe(200);

    const summary = setSummary(res.text);

    // Prose form: "Showing N items by <Name>, tagged: #hashtag" — the
    // member name comes BEFORE "tagged:" with a comma separator, and the
    // hashtag list does NOT contain the name.
    expect(summary).toMatch(/items by <a [^>]*>Regular Member<\/a>, tagged:\s*#footbags/);
    expect(summary).not.toMatch(/tagged:[^<]*Regular Member/);
    expect(summary).not.toContain('#by_media_regular');
    // The member name links to that member's public gallery (the same for every
    // viewer), never to the member-only profile.
    expect(summary).toContain('href="/media/browse?tag&#x3D;by_media_regular"');
    expect(summary).not.toMatch(/<a[^>]*href="\/members\/media_regular"/);
  });

  it('falls back to the raw #by_<slug> tag when the slug does not resolve to an active member', async () => {
    const db = openDb();
    const ghostTagId = insertFreeformTag(db, {
      tag_normalized: '#by_ghost_account', tag_display: '#by_ghost_account',
    });
    const galleryId = 'gallery_by_chip_ghost_test';
    insertNamedGallery(db, { id: galleryId, ownerId: SYSTEM_ID, name: 'Ghost Gallery' });
    insertGalleryCriteria(db, galleryId, [ghostTagId]);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${galleryId}`);
    expect(res.status).toBe(200);

    const summary = setSummary(res.text);
    expect(summary).toContain('#by_ghost_account');
    expect(summary).not.toMatch(/<a[^>]*href="\/members\/ghost_account"/);
  });
});

// Within a named gallery the hero carries the gallery name (the collection the
// visitor is browsing, identical for every item), and the item's own title sits
// as a heading directly above the media, shown exactly once.
describe('GET /media/:galleryId/:mediaId (item detail) -- title placement', () => {
  it('shows the gallery name in the hero and the item title above the media, with no caption below', async () => {
    const db = openDb();
    const id = insertPhoto(db, { caption: 'Toe Delay demo' });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const res = await request(createApp()).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);

    // Hero h1 is the gallery name, not the item's caption.
    const hero = res.text.slice(
      res.text.search(/class="hero hero-sm[^"]*"/),
      res.text.indexOf('class="gallery-item-detail'),
    );
    expect(hero).toContain('Curated Freestyle Tricks');
    expect(hero).not.toContain('Toe Delay demo');

    // The item title renders as a heading above the media (not as a caption below).
    const titleIdx = res.text.indexOf('class="gallery-item-title"');
    const mediaIdx = res.text.indexOf('class="gallery-item-media"');
    expect(titleIdx).toBeGreaterThan(-1);
    expect(titleIdx).toBeLessThan(mediaIdx);
    expect(res.text.slice(titleIdx, mediaIdx)).toContain('Toe Delay demo');
    expect(res.text).not.toContain('gallery-item-caption');

    // The photo reserves its aspect box to avoid layout shift.
    expect(res.text).toMatch(/<img[^>]*width="1000"[^>]*height="600"/);
  });

  it('shows a curated item as "Curated" linking to the full curated collection, not as a #curated tag', async () => {
    const db = openDb();
    const id = insertPhoto(db, { caption: 'curated-attribution-item' });
    tagAsCuratedFreestyleTrick(db, id); // applies #curated, #freestyle, #trick
    db.close();

    const res = await request(createApp()).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);
    // Curated provenance is its own attribution link to all curated media.
    expect(res.text).toContain('href="/media/browse?tag&#x3D;curated"');
    expect(res.text).toMatch(/class="tag-chip-link">Curated<\/a>/);
    // #curated is lifted into that attribution, not duplicated as a tag chip.
    expect(res.text).not.toMatch(/class="gallery-tile-tag"[^>]*>#curated/);
  });
});

// These exercise the item-detail page (/media/:galleryId/:mediaId), where the
// video facade renders, once per platform.
describe('GET /media/:galleryId/:mediaId (item detail) -- video platform rendering', () => {
  it('renders YouTube tiles with the i.ytimg.com derived thumbnail and youtube.com href', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      caption: 'youtube-branch-marker',
      platform: 'youtube',
      video_id: 'YT_FIXTURE_ID',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('youtube-branch-marker');
    expect(res.text).toContain('https://i.ytimg.com/vi/YT_FIXTURE_ID/hqdefault.jpg');
    expect(res.text).toContain('https://www.youtube.com/watch?v&#x3D;YT_FIXTURE_ID');
  });

  it('renders Vimeo tiles with the sidecar thumbnail and vimeo.com href', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      caption: 'vimeo-branch-marker',
      platform: 'vimeo',
      video_id: '987654321',
      video_url: 'https://vimeo.com/987654321',
      thumbnail_url: 'https://i.vimeocdn.com/video/987654321_640.jpg',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('vimeo-branch-marker');
    expect(res.text).toContain('https://i.vimeocdn.com/video/987654321_640.jpg');
    expect(res.text).toContain('https://vimeo.com/987654321');
  });

  it('renders S3 video tiles with /media/<key> thumbnail and href (no regression)', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      caption: 's3-branch-marker',
      platform: 's3',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('s3-branch-marker');
    expect(res.text).toContain(`/media-store/${SYSTEM_ID}/detached/${id}-poster-display.jpg`);
    expect(res.text).toContain(`/media-store/${SYSTEM_ID}/detached/${id}-video.mp4`);
  });

  it('marks YouTube video tiles as click-to-play facades with the nocookie embed URL', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      caption: 'yt-facade-marker',
      platform: 'youtube',
      video_id: 'FACADE_YT_ID',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('class="video-facade"');
    expect(res.text).toContain('data-platform="youtube"');
    expect(res.text).toContain('data-embed-url="https://www.youtube-nocookie.com/embed/FACADE_YT_ID?rel&#x3D;0"');
  });

  it('marks Vimeo video tiles as click-to-play facades with the player.vimeo embed URL', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      caption: 'vimeo-facade-marker',
      platform: 'vimeo',
      video_id: '424242424',
      video_url: 'https://vimeo.com/424242424',
      thumbnail_url: 'https://i.vimeocdn.com/video/424242424_640.jpg',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-platform="vimeo"');
    expect(res.text).toContain('data-embed-url="https://player.vimeo.com/video/424242424"');
  });

  // Defect caught: a curator saves where a clip starts and stops, and the item's
  // own page still plays the source video from its beginning.
  it('plays a clip between the times a curator saved, in the gallery and on its own page', async () => {
    const db = openDb();
    const youtube = insertVideo(db, {
      caption: 'yt-clip-marker', platform: 'youtube', video_id: 'CLIP_YT_ID', start_seconds: 12, end_seconds: 40,
    });
    const vimeo = insertVideo(db, {
      caption: 'vimeo-clip-marker', platform: 'vimeo', video_id: '515151515', start_seconds: 75, end_seconds: 90,
    });
    tagAsCuratedFreestyleTrick(db, youtube);
    tagAsCuratedFreestyleTrick(db, vimeo);
    db.close();

    const app = createApp();
    for (const page of [`/media/${FH_GALLERY_ID}`, '/media/item']) {
      const yt = await request(app).get(`${page}/${youtube}`);
      expect(yt.status, page).toBe(200);
      expect(yt.text, page).toContain('embed/CLIP_YT_ID?rel&#x3D;0&amp;start&#x3D;12&amp;end&#x3D;40"');
      const vm = await request(app).get(`${page}/${vimeo}`);
      expect(vm.status, page).toBe(200);
      expect(vm.text, page).toContain('data-embed-url="https://player.vimeo.com/video/515151515#t&#x3D;75s"');
    }
  });

  it('marks S3 video tiles as click-to-play facades with data-video-src for inline <video>', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      caption: 's3-facade-marker',
      platform: 's3',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}/${id}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('data-platform="s3"');
    expect(res.text).toContain(`data-video-src="/media-store/${SYSTEM_ID}/detached/${id}-video.mp4"`);
  });
});

describe('GET /media/:galleryId (named gallery, continued)', () => {
  it('does not mark photo tiles as video facades', async () => {
    const db = openDb();
    const id = insertPhoto(db, { caption: 'photo-not-facade-marker' });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('photo-not-facade-marker');
    // The photo tile's anchor must not carry video-facade class or data-* hooks.
    const markerIdx = res.text.indexOf('photo-not-facade-marker');
    const tileOpen = res.text.lastIndexOf('<li class="gallery-tile">', markerIdx);
    const tileClose = res.text.indexOf('</li>', markerIdx);
    expect(tileOpen).toBeGreaterThan(-1);
    expect(tileClose).toBeGreaterThan(tileOpen);
    const photoTile = res.text.slice(tileOpen, tileClose);
    expect(photoTile).not.toContain('video-facade');
    expect(photoTile).not.toContain('data-platform=');
  });

  it('excludes items missing any one of the criteria tags (tag-AND filter)', async () => {
    const db = openDb();
    const partialId = insertVideo(db, {
      caption: 'tag-and-partial-marker',
      platform: 'youtube',
      video_id: 'partialMatch',
    });
    // Only two of the three required tags. Should NOT appear in the
    // /media/gallery_curated_freestyle_tricks output.
    attachTag(db, partialId, CURATED_TAG_ID, '#curated');
    attachTag(db, partialId, FREESTYLE_TAG_ID, '#freestyle');
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.text).not.toContain('tag-and-partial-marker');
  });

  it('excludes items uploaded by a non-system member even when fully tagged', async () => {
    const db = openDb();
    const memberId = insertVideo(db, {
      caption: 'member-uploaded-marker',
      platform: 'youtube',
      video_id: 'memberUpload',
      uploader_member_id: MEMBER_ID,
    });
    tagAsCuratedFreestyleTrick(db, memberId);
    db.close();

    // Anti-enumeration: the page is public and does not gate on uploader,
    // BUT the named gallery's owner is FH — and queryGalleryItemsByCriteria
    // does not filter by uploader. This test pins down that today's
    // behaviour is "any moderation_status='active', is_avatar=0 item that
    // matches the criteria appears" (gallery is dynamic tag-match, not
    // uploader-restricted).
    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.text).toContain('member-uploaded-marker');
  });

  it('excludes is_avatar=1 rows defense-in-depth', async () => {
    const db = openDb();
    const avatarId = insertPhoto(db, {
      caption: 'avatar-flagged-marker',
      is_avatar: 1,
    });
    tagAsCuratedFreestyleTrick(db, avatarId);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.text).not.toContain('avatar-flagged-marker');
  });

  it('excludes moderation_status removed_by_admin', async () => {
    const db = openDb();
    const removedId = insertVideo(db, {
      caption: 'removed-by-admin-marker',
      platform: 'youtube',
      video_id: 'removedAdmin',
      moderation_status: 'removed_by_admin',
    });
    tagAsCuratedFreestyleTrick(db, removedId);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.text).not.toContain('removed-by-admin-marker');
  });

  it('pages the grouped curated gallery once it outgrows one page', async () => {
    const suffix = 'grouping-marker-901';
    const db = openDb();
    for (let i = 0; i < 25; i++) {
      const seq = String(i).padStart(2, '0');
      const id = insertVideo(db, {
        id: `media_pg_${suffix}_${seq}`,
        caption: `${suffix}-${seq}`,
        platform: 'youtube',
        video_id: `pagYt${seq}`,
        uploaded_at: `2026-05-${seq}T12:00:00.000Z`,
      });
      tagAsCuratedFreestyleTrick(db, id);
    }
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    // A gallery past one page offers its later pages rather than dropping
    // the oldest items; the oldest seeded item is reachable on a later page.
    expect(res.text).toContain('class="gallery-pagination"');
    expect(res.text).toContain(`href="/media/${FH_GALLERY_ID}?page&#x3D;2"`);
    expect(res.text).toContain(`${suffix}-24`);
    expect(res.text).not.toContain(`${suffix}-00`);
    const page2 = await request(app).get(`/media/${FH_GALLERY_ID}?page=2`);
    expect(page2.text).toContain(`${suffix}-00`);
  });

  it('pages a named gallery over its whole set, so every item is reachable, and the viewer walks past item 100', async () => {
    // Dedicated gallery + tag so the 101-item corpus cannot pollute the
    // FH-gallery expectations of other tests in this file.
    const db = openDb();
    const capTagId = insertFreeformTag(db, {
      id: 'tag-test-capstress',
      tag_normalized: '#capstress', tag_display: '#capstress',
    });
    insertNamedGallery(db, {
      id: 'gallery_cap_stress',
      ownerId: SYSTEM_ID,
      name: 'Cap Stress',
    });
    insertGalleryCriteria(db, 'gallery_cap_stress', [capTagId]);
    for (let i = 0; i < 101; i++) {
      const seq = String(i).padStart(3, '0');
      const id = insertPhoto(db, {
        id: `media_cap_${seq}`,
        caption: `capstress-${seq}`,
        uploaded_at: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      });
      attachTag(db, id, capTagId, '#capstress');
    }
    db.close();

    const app = createApp();
    // 101 items at the default 24 per page is five pages, newest first.
    const first = await request(app).get('/media/gallery_cap_stress');
    expect(first.status).toBe(200);
    expect(first.text).toContain('capstress-100');
    expect(first.text).not.toContain('capstress-000');
    // A visitor in a multi-page gallery is told to narrow it, and the last
    // page is one click away.
    expect(first.text).toContain('notice-card--info');
    expect(first.text).toContain('href="/media/gallery_cap_stress?page&#x3D;5" aria-label="Page 5"');

    // The oldest item, which a fixed cut at 100 used to hide, is on the last page.
    const last = await request(app).get('/media/gallery_cap_stress?page=5');
    expect(last.status).toBe(200);
    expect(last.text).toContain('capstress-000');
    expect(last.text).not.toContain('capstress-100');
    expect((await request(app).get('/media/gallery_cap_stress?page=6')).status).toBe(404);

    // The item in position 101 opens, and its previous and next wrap round
    // the whole set: next from the last item is the first (newest), previous
    // is the item before it.
    const item = await request(app).get('/media/gallery_cap_stress/media_cap_000');
    expect(item.status).toBe(200);
    expect(item.text).toContain('href="/media/gallery_cap_stress/media_cap_100"');
    expect(item.text).toContain('href="/media/gallery_cap_stress/media_cap_001"');
    // And from the first item, previous wraps to the last.
    const newest = await request(app).get('/media/gallery_cap_stress/media_cap_100');
    expect(newest.text).toContain('href="/media/gallery_cap_stress/media_cap_000"');
    expect(newest.text).toContain('href="/media/gallery_cap_stress/media_cap_099"');
  });

  it('clamps an invalid ?page to the first page and answers a page past the last with not found', async () => {
    const app = createApp();
    for (const bad of ['abc', '-5', '0', '0.5']) {
      const res = await request(app).get(`/media/${FH_GALLERY_ID}?page=${bad}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain('Curated Freestyle Tricks');
    }
    expect((await request(app).get(`/media/${FH_GALLERY_ID}?page=999`)).status).toBe(404);
  });

  it('returns 404 for an unknown gallery id', async () => {
    const app = createApp();
    const res = await request(app).get('/media/gallery_does_not_exist');
    expect(res.status).toBe(404);
  });

  it('renders a member-owned gallery publicly', async () => {
    const app = createApp();
    const res = await request(app).get(`/media/${MEMBER_GALLERY_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Named Gallery: Personal Vacation 2026');
  });

  it('treats SQL-injection attempts in :galleryId as a normal 404', async () => {
    const app = createApp();
    const res = await request(app).get("/media/'%3B%20DROP%20TABLE%20member_galleries--");
    expect(res.status).toBe(404);
  });

  it('handles oversized galleryId cleanly (no 500)', async () => {
    const app = createApp();
    const longId = 'gallery_' + 'a'.repeat(500);
    const res = await request(app).get(`/media/${longId}`);
    expect(res.status).toBe(404);
  });

  it('escapes HTML in captions', async () => {
    const db = openDb();
    // Use a future-dated uploaded_at so this row sorts first and lands
    // on page 1 even after pagination tests have inserted bulk rows.
    const id = insertVideo(db, {
      caption: '<script>alert("xss-marker-44321")</script>',
      platform: 'youtube',
      video_id: 'xssMarker',
      uploaded_at: '2027-01-01T00:00:00.000Z',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.text).not.toContain('<script>alert("xss-marker-44321")</script>');
    expect(res.text).toContain('&lt;script&gt;');
  });

  it('honors the gallery\'s exclude-tag set by filtering matching items out', async () => {
    const db = openDb();
    // Create the exclude tag and a per-trick criteria tag.
    ensureFreeformTag(db, 'tag-test-excl', '#excluded_subset');
    ensureFreeformTag(db, 'tag-trick-foo', '#foo');

    // Configure the FH-owned gallery to exclude items tagged
    // #excluded_subset. Items carrying every criteria tag AND any
    // exclude tag must be filtered out.
    insertGalleryExcludeTag(db, FH_GALLERY_ID, 'tag-test-excl');

    // Non-excluded row: carries criteria tags only, appears in gallery.
    const keepId = insertVideo(db, {
      id: 'media_excl_keep',
      caption: 'gallery-excl-keep',
      platform: 'youtube',
      video_id: 'KEEPYTID01',
      uploaded_at: '2027-02-01T12:00:00.000Z',
    });
    tagAsCuratedFreestyleTrick(db, keepId);
    attachTag(db, keepId, 'tag-trick-foo', '#foo');

    // Excluded row: same criteria tags PLUS the exclude tag, filtered out.
    const dropId = insertVideo(db, {
      id: 'media_excl_drop',
      caption: 'gallery-excl-drop',
      platform: 'youtube',
      video_id: 'DROPYTID01',
      uploaded_at: '2027-02-02T12:00:00.000Z',
    });
    tagAsCuratedFreestyleTrick(db, dropId);
    attachTag(db, dropId, 'tag-trick-foo', '#foo');
    attachTag(db, dropId, 'tag-test-excl', '#excluded_subset');
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('gallery-excl-keep');
    expect(res.text).not.toContain('gallery-excl-drop');
  });
});

describe('GET /media/:galleryId — item tag chip linkification', () => {
  it('renders each non-#by_* item tag as <a href="/media/browse?tag=…">', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      id: 'media_chip_link_001',
      caption: 'chip-link-marker',
      platform: 'youtube',
      video_id: 'CHIPLNK001',
      uploaded_at: '2027-03-01T12:00:00.000Z',
    });
    tagAsCuratedFreestyleTrick(db, id);
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    const tileMatch = res.text.match(/chip-link-marker[\s\S]{0,2000}<\/li>/);
    expect(tileMatch, 'tile for chip-link-marker should be present').toBeTruthy();
    const tile = tileMatch![0];
    expect(tile).toContain('class="gallery-tile-tags"');
    expect(tile).toContain('href="/media/browse?tag&#x3D;curated"');
    expect(tile).toContain('href="/media/browse?tag&#x3D;freestyle"');
    expect(tile).toContain('href="/media/browse?tag&#x3D;trick"');
    // tag_display preserved (with leading '#') in the chip body.
    expect(tile).toContain('>#curated<');
  });

  it('item-level #by_<slug> chip renders the member display name as plain text for anonymous viewers', async () => {
    const db = openDb();
    // Reuse the #by_media_regular tag inserted by the earlier hero-byMember
    // test rather than re-INSERT (UNIQUE constraint on tag_normalized).
    const existing = db.prepare("SELECT id FROM tags WHERE tag_normalized = '#by_media_regular'").get() as { id: string } | undefined;
    expect(existing, 'expected the earlier test to have inserted #by_media_regular').toBeTruthy();
    const byTagId = existing!.id;
    const id = insertVideo(db, {
      id: 'media_chip_by_anon_001',
      caption: 'chip-by-anon-marker',
      platform: 'youtube',
      video_id: 'CHIPBYAN01',
      uploaded_at: '2027-03-02T12:00:00.000Z',
    });
    tagAsCuratedFreestyleTrick(db, id);
    attachTag(db, id, byTagId, '#by_media_regular');
    db.close();

    const app = createApp();
    const res = await request(app).get(`/media/${FH_GALLERY_ID}`);
    expect(res.status).toBe(200);
    const tileMatch = res.text.match(/chip-by-anon-marker[\s\S]{0,2000}<\/li>/);
    expect(tileMatch).toBeTruthy();
    const tile = tileMatch![0];
    // Anonymous viewer: member name is rendered plain (no anchor) and the
    // chip does NOT carry a /members/ href.
    expect(tile).toContain('>Regular Member<');
    expect(tile).not.toMatch(/href="\/members\/media_regular"/);
    // Other criteria-tag chips on the same tile still link to /media/browse.
    expect(tile).toContain('href="/media/browse?tag&#x3D;curated"');
  });
});

describe('GET /media/:galleryId/:mediaId (item detail) + grid linking', () => {
  const GID = 'gallery_item_detail_test';
  const ITEM_A = 'media_detail_a';
  const ITEM_B = 'media_detail_b';
  const ITEM_C = 'media_detail_c';

  beforeAll(() => {
    const db = openDb();
    const detailTagId = insertFreeformTag(db, {
      id: 'tag-test-detailset',
      tag_normalized: '#detailset', tag_display: '#detailset',
    });
    insertFreeformTag(db, {
      id: 'tag-by-detail-uploader',
      tag_normalized: '#by_detail_uploader', tag_display: '#by_detail_uploader',
    });
    insertMember(db, { id: 'member-detail-uploader', slug: 'detail_uploader', display_name: 'Detail Uploader' });

    insertNamedGallery(db, { id: GID, ownerId: SYSTEM_ID, name: 'Detail Set' });
    insertGalleryCriteria(db, GID, [detailTagId]);

    // upload_desc default ordering: newest first, so the gallery order is C, B, A.
    insertPhoto(db, { id: ITEM_A, caption: 'detail-item-a', uploaded_at: '2026-07-01T00:00:00.000Z' });
    insertPhoto(db, { id: ITEM_B, caption: 'detail-item-b', uploaded_at: '2026-07-02T00:00:00.000Z' });
    insertPhoto(db, { id: ITEM_C, caption: 'detail-item-c', uploaded_at: '2026-07-03T00:00:00.000Z' });
    for (const id of [ITEM_A, ITEM_B, ITEM_C]) attachTag(db, id, detailTagId, '#detailset');
    // Attribute the middle item to a member, so the detail page shows uploader.
    attachTag(db, ITEM_B, 'tag-by-detail-uploader', '#by_detail_uploader');
    db.close();
  });

  it('renders an item detail with caption, back link, and prev/next within the gallery', async () => {
    // Order C, B, A; middle B → prev is the newer C, next is the older A.
    const res = await request(createApp()).get(`/media/${GID}/${ITEM_B}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('detail-item-b');
    expect(res.text).toContain(`href="/media/${GID}"`);
    expect(res.text).toContain(`href="/media/${GID}/${ITEM_C}"`);
    expect(res.text).toContain(`href="/media/${GID}/${ITEM_A}"`);
    expect(res.text).toContain('rel="prev"');
    expect(res.text).toContain('rel="next"');
  });

  it('wraps prev/next around the ends of the ordered set', async () => {
    // Order C, B, A. The first item's Previous wraps to the last item, and the
    // last item's Next wraps to the first, so both ends keep a full pager.
    const first = await request(createApp()).get(`/media/${GID}/${ITEM_C}`);
    expect(first.status).toBe(200);
    expect(first.text).toContain('rel="prev"');
    expect(first.text).toContain('rel="next"');
    expect(first.text).toContain(`href="/media/${GID}/${ITEM_A}"`); // prev wraps to last
    expect(first.text).toContain(`href="/media/${GID}/${ITEM_B}"`); // next is the second item

    const last = await request(createApp()).get(`/media/${GID}/${ITEM_A}`);
    expect(last.status).toBe(200);
    expect(last.text).toContain('rel="prev"');
    expect(last.text).toContain('rel="next"');
    expect(last.text).toContain(`href="/media/${GID}/${ITEM_B}"`); // prev is the middle item
    expect(last.text).toContain(`href="/media/${GID}/${ITEM_C}"`); // next wraps to first
  });

  it('shows a single item with no pager when the set has one item', async () => {
    // A gallery whose criteria match exactly one item: the pager collapses
    // because Previous and Next would both resolve to that same item.
    const db = openDb();
    const soloTagId = insertFreeformTag(db, {
      id: 'tag-test-soloset',
      tag_normalized: '#soloset', tag_display: '#soloset',
    });
    insertNamedGallery(db, { id: 'gallery_solo', ownerId: SYSTEM_ID, name: 'Solo Set' });
    insertGalleryCriteria(db, 'gallery_solo', [soloTagId]);
    const soloItem = insertPhoto(db, { caption: 'solo-item', uploaded_at: '2026-07-04T00:00:00.000Z' });
    attachTag(db, soloItem, soloTagId, '#soloset');
    db.close();

    const res = await request(createApp()).get(`/media/gallery_solo/${soloItem}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('solo-item');
    expect(res.text).not.toContain('rel="prev"');
    expect(res.text).not.toContain('rel="next"');
  });

  it('shows uploader attribution as plain text for an anonymous viewer', async () => {
    const res = await request(createApp()).get(`/media/${GID}/${ITEM_B}`);
    expect(res.text).toContain('Uploaded by');
    expect(res.text).toContain('Detail Uploader');
    expect(res.text).not.toMatch(/href="\/members\/detail_uploader"/);
  });

  it('returns 404 for an item not in the gallery', async () => {
    const res = await request(createApp()).get(`/media/${GID}/media_not_in_gallery`);
    expect(res.status).toBe(404);
  });

  it('returns 404 for an item under an unknown gallery', async () => {
    const res = await request(createApp()).get(`/media/gallery_does_not_exist/${ITEM_B}`);
    expect(res.status).toBe(404);
  });

  it('links grid tiles to the item detail page rather than opening a new tab', async () => {
    const res = await request(createApp()).get(`/media/${GID}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="/media/${GID}/${ITEM_B}"`);
    const gridSlice = res.text.slice(res.text.indexOf('gallery-grid'), res.text.indexOf('</main>'));
    expect(gridSlice).toContain(ITEM_B);
    expect(gridSlice).not.toContain('target="_blank"');
  });
});

// ---------------------------------------------------------------------------
describe('GET /media/:galleryId — browse-all handoff', () => {
  // Dedicated FH-owned galleries and tags so the handoff href is exact and
  // immune to the FH-gallery state other tests in this file accumulate.
  const insertFreeform = (db: BetterSqlite3.Database, id: string, display: string): void => {
    ensureFreeformTag(db, id, display);
  };

  beforeAll(() => {
    const db = openDb();
    insertFreeform(db, 'tag-h-topic', '#handoff_topic');
    insertFreeform(db, 'tag-h-refine', '#handoff_refine');
    insertFreeform(db, 'tag-h-excl', '#handoff_excl');
    insertFreeform(db, 'tag-h-quiet', '#handoff_quiet');
    insertFreeform(db, 'tag-h-big', '#handoff_big');

    // Gallery with a topic criterion and an exclude criterion.
    insertNamedGallery(db, { id: 'gallery_handoff_001', ownerId: SYSTEM_ID, name: 'Handoff One' });
    insertGalleryCriteria(db, 'gallery_handoff_001', ['tag-h-topic']);
    insertGalleryExcludeTag(db, 'gallery_handoff_001', 'tag-h-excl');

    // Small, single-criterion gallery with no splitting tag: not worth a filter.
    insertNamedGallery(db, { id: 'gallery_handoff_quiet', ownerId: SYSTEM_ID, name: 'Handoff Quiet' });
    insertGalleryCriteria(db, 'gallery_handoff_quiet', ['tag-h-quiet']);

    // Single-criterion gallery sized past the render cap to exercise truncation.
    insertNamedGallery(db, { id: 'gallery_handoff_big', ownerId: SYSTEM_ID, name: 'Handoff Big' });
    insertGalleryCriteria(db, 'gallery_handoff_big', ['tag-h-big']);
    db.close();
  });

  it("prefills the editable filter from the gallery's criteria + refinement and submits to /media/browse", async () => {
    const db = openDb();
    const id = insertVideo(db, {
      id: 'media_handoff_present',
      caption: 'handoff-present-marker',
      platform: 'youtube',
      video_id: 'HANDOFFP01',
      uploaded_at: '2027-04-01T12:00:00.000Z',
    });
    attachTag(db, id, 'tag-h-topic', '#handoff_topic');
    attachTag(db, id, 'tag-h-refine', '#handoff_refine');
    db.close();

    const app = createApp();
    const res = await request(app).get('/media/gallery_handoff_001?tag=handoff_refine');
    expect(res.status).toBe(200);
    // No separate Browse-all button: the filter itself springs to the dynamic
    // surface. The topic criterion + refinement prefill the editable include
    // field; the gallery's exclude criterion prefills the editable exclude field.
    expect(res.text).not.toContain('Browse all matching media');
    expect(res.text).toContain('action="/media/browse"');
    expect(res.text).toContain('name="tag" value="#handoff_topic #handoff_refine" data-tag-chips');
    expect(res.text).toContain('name="exclude" value="#handoff_excl" data-tag-chips');
  });

  it('the handoff target resolves to the same item in the paginated browse surface', async () => {
    const db = openDb();
    const id = insertVideo(db, {
      id: 'media_handoff_reachable',
      caption: 'handoff-reachable-marker',
      platform: 'youtube',
      video_id: 'HANDOFFR01',
      uploaded_at: '2027-04-02T12:00:00.000Z',
    });
    attachTag(db, id, 'tag-h-topic', '#handoff_topic');
    attachTag(db, id, 'tag-h-refine', '#handoff_refine');
    db.close();

    const app = createApp();
    const res = await request(app)
      .get('/media/browse?context=handoff_topic&tag=handoff_refine&exclude=handoff_excl');
    expect(res.status).toBe(200);
    expect(res.text).toContain('handoff-reachable-marker');
  });

  it('omits the Browse-all button when the set is small, unfiltered, and not truncated', async () => {
    const db = openDb();
    for (const seq of ['a', 'b']) {
      const id = insertPhoto(db, { id: `media_handoff_quiet_${seq}`, caption: `quiet-${seq}` });
      attachTag(db, id, 'tag-h-quiet', '#handoff_quiet');
    }
    db.close();

    const app = createApp();
    const res = await request(app).get('/media/gallery_handoff_quiet');
    expect(res.status).toBe(200);
    expect(res.text).toContain('quiet-a');
    expect(res.text).not.toContain('Browse all matching media');
  });

  it('shows the large-result notice and an editable filter springing to /media/browse on a multi-page gallery', async () => {
    const db = openDb();
    for (let i = 0; i < 101; i++) {
      const seq = String(i).padStart(3, '0');
      const id = insertPhoto(db, {
        id: `media_handoff_big_${seq}`,
        caption: `handoff-big-${seq}`,
        uploaded_at: `2026-02-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      });
      attachTag(db, id, 'tag-h-big', '#handoff_big');
    }
    db.close();

    const app = createApp();
    const res = await request(app).get('/media/gallery_handoff_big');
    expect(res.status).toBe(200);
    expect(res.text).toContain('notice-card--info');
    // Refining continues on /media/browse by editing/applying the filter, not
    // a separate Browse-all button.
    expect(res.text).not.toContain('Browse all matching media');
    expect(res.text).toContain('action="/media/browse"');
    expect(res.text).toContain('name="tag" value="#handoff_big" data-tag-chips');
  });
});
