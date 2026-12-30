/**
 * media_items (uploader, source_filename) uniqueness: the
 * ux_media_items_source_filename_per_uploader partial index.
 *
 * A curated item's file name is its stable key: the landing pages and the
 * curated save files find an item by it, so one uploader holds one active item
 * per name. A member photo carries the hash of its uploaded bytes and is
 * outside the rule, because phones and cameras give different photos the same
 * name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMember, insertMediaItem } from '../fixtures/factories';

const { dbPath } = setTestEnv('3173');

let db: ReturnType<typeof createTestDb>;
let uploader: string;

beforeAll(() => {
  db = createTestDb(dbPath);
  uploader = insertMember(db, { id: 'mem-filename-uploader', slug: 'filename_uploader' });
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

const add = (
  source_filename: string,
  source_sha256: string | null,
  moderation_status: 'active' | 'removed_by_admin' = 'active',
) =>
  insertMediaItem(db, {
    uploader_member_id: uploader, source_filename, source_sha256, moderation_status,
  });

describe('media_items (uploader, source_filename) uniqueness', () => {
  // Defect caught: a curated clip is saved twice under one name, and the page
  // that looks its slot up by name shows whichever row comes back first.
  it('refuses a second active item under one name when neither carries an upload hash', () => {
    add('demo-loop.mp4', null);
    expect(() => add('demo-loop.mp4', null)).toThrow(/UNIQUE constraint failed/i);
  });

  // Defect caught: a member's second photo from a camera that restarts its
  // numbering is refused, or their avatar's file name blocks a photo.
  it('lets different photos share a name with each other and with an unhashed item', () => {
    add('IMG_0001.jpg', null);
    add('IMG_0001.jpg', 'a'.repeat(64));
    add('IMG_0001.jpg', 'b'.repeat(64));
    expect(db.prepare('SELECT COUNT(*) AS n FROM media_items WHERE source_filename = ?').get('IMG_0001.jpg'))
      .toEqual({ n: 3 });
  });

  // Defect caught: a clip that was taken down keeps its name for ever, so its
  // replacement cannot be saved.
  it('frees the name once the first item is no longer active', () => {
    add('replaced.mp4', null, 'removed_by_admin');
    expect(() => add('replaced.mp4', null)).not.toThrow();
  });
});
