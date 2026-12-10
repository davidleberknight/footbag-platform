/**
 * The curated-galleries list shows a gallery that can only ever hold part of
 * another listed curated gallery's items once, as the wider gallery: a gallery
 * holds the items carrying all of its hashtags and none of its excluded ones,
 * so one whose hashtags include all of another's, excluding at least as much,
 * is a part of it. The part stays reachable at its own address.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMemberGallery,
  insertFreeformTag,
  insertGalleryCriterionTag,
  insertGalleryExcludeTag,
  insertMediaItem,
  attachMediaTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7532');

const LIST = '/media/curated-galleries';
const SYSTEM_ID = 'curated-parts-system';

// The whole and a part of it, as Individual Shred Videos and one of its eras.
const WHOLE = 'gallery_parts_shred';
const PART = 'gallery_parts_shred_era';
// Same hashtags as the whole: neither is a part of the other.
const TWIN = 'gallery_parts_shred_twin';
// Shares no hashtag with the others.
const OTHER = 'gallery_parts_other';
// Hashtags include the narrow gallery's, but the narrow gallery excludes a
// hashtag this one does not, so it can hold items the narrow one cannot.
const NARROW = 'gallery_parts_narrow';
const NOT_A_PART = 'gallery_parts_not_a_part';

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: SYSTEM_ID, slug: 'curated_parts_system', is_system: 1 });
  const tag = (name: string) => insertFreeformTag(db, { tag_normalized: `#${name}`, tag_display: `#${name}` });
  const shred = tag('parts_shred');
  const era = tag('parts_era');
  const other = tag('parts_other');
  const wide = tag('parts_wide');
  const extra = tag('parts_extra');
  const banned = tag('parts_banned');

  const gallery = (id: string, include: string[], exclude: string[] = []) => {
    insertMemberGallery(db, { id, owner_member_id: SYSTEM_ID, created_by: SYSTEM_ID, name: `Name ${id}` });
    for (const t of include) insertGalleryCriterionTag(db, id, t);
    for (const t of exclude) insertGalleryExcludeTag(db, id, t);
  };
  const item = (tags: string[]) => {
    const id = insertMediaItem(db, { uploader_member_id: SYSTEM_ID, uploaded_at: '2025-01-01T00:00:00.000Z' });
    for (const t of tags) attachMediaTag(db, id, t);
  };

  gallery(WHOLE, [shred]);
  gallery(PART, [shred, era]);
  gallery(TWIN, [shred]);
  gallery(OTHER, [other]);
  gallery(NARROW, [wide], [banned]);
  gallery(NOT_A_PART, [wide, extra]);
  item([shred, era]);
  item([other]);
  item([wide, extra, banned]);
  item([wide]);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

const listed = (html: string, id: string): boolean =>
  html.includes(`href="/media/${id}" class="card-title card-link"`);

describe('GET /media/curated-galleries leaves out a part of a listed gallery', () => {
  it('lists the wider gallery and not its part, and keeps every gallery that is not a part', async () => {
    const res = await request(createApp()).get(LIST);
    expect(res.status).toBe(200);
    // Defect caught: the era galleries repeat the whole gallery's clips on the list.
    expect(listed(res.text, PART), PART).toBe(false);
    // Defect caught: the rule drops the whole along with its part, or drops a
    // gallery with the same hashtags, or an unrelated one.
    for (const id of [WHOLE, TWIN, OTHER]) {
      expect(listed(res.text, id), id).toBe(true);
    }
    // Defect caught: a gallery dropped as a part when the narrower gallery's
    // excluded hashtag means it can hold clips that gallery never shows.
    expect(listed(res.text, NOT_A_PART), NOT_A_PART).toBe(true);
    expect(listed(res.text, NARROW), NARROW).toBe(true);
  });

  it('keeps the part reachable at its own address', async () => {
    // Defect caught: leaving the part off the list also takes its page away.
    const res = await request(createApp()).get(`/media/${PART}`);
    expect(res.status).toBe(200);
  });
});
