/**
 * The file name a curator's upload is saved under. It is made from the name the
 * file was uploaded with, by the site's one rule for turning a name into plain
 * letters, joined with hyphens.
 */
import { describe, it, expect } from 'vitest';
import { deriveCuratorSlug } from '../../src/services/curatorMediaService';

describe('a curator upload\'s file name', () => {
  // Defect caught: an accent splits its word in two, or a letter that is not an
  // accented plain one (Polish Ł) is dropped.
  it('converts accented and stroked letters instead of breaking the word', () => {
    expect(deriveCuratorSlug('Zürich Łódź.mp4')).toBe('zurich-lodz');
    expect(deriveCuratorSlug('Zośka_Małopolska 2016.JPG')).toBe('zoska-malopolska-2016');
  });

  // Defect caught: an upload's own path escapes the category folder, or a name
  // with nothing usable, or an endless one, makes an unusable file.
  it('drops any path, falls back to a plain name and bounds the length', () => {
    expect(deriveCuratorSlug('../../etc/My Clip.mov')).toBe('my-clip');
    expect(deriveCuratorSlug('大阪.mp4')).toBe('upload');
    const long = deriveCuratorSlug(`${'a'.repeat(79)} b.mp4`);
    expect(long).toBe('a'.repeat(79));
  });
});
