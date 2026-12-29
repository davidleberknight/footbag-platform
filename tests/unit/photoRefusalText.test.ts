/**
 * The sentences a refused picture gets. The size named is the size enforced,
 * and the button is named only where the form asked for it, because a form with
 * a Share or Create button must not tell the person to press Save.
 */
import { describe, it, expect } from 'vitest';
import {
  notAPictureMessage, photosTooLargeMessage, photoTooLargeMessage, posterNotAPictureMessage,
  posterTooLargeMessage, tooManyPhotosMessage,
} from '../../src/lib/photoRefusalText';

const MB = 1024 * 1024;

describe('a refused picture', () => {
  // Defect caught: the message names a size above the one enforced, so a file
  // cut down to it is refused again.
  it('names the limit in whole megabytes, never rounded up', () => {
    const told: Array<[number, string]> = [[5 * MB, 'is 5 MB.'], [25 * MB, 'is 25 MB.'], [6 * MB - 1, 'is 5 MB.']];
    for (const [bytes, figure] of told) expect(photoTooLargeMessage(bytes), `${bytes} bytes`).toContain(figure);
  });

  // Defect caught: a group of photos or a video's poster is refused by a size
  // or count other than the one enforced.
  it('names the limit in force for a group of photos and a poster', () => {
    expect(tooManyPhotosMessage(7)).toMatch(/more than 7\b.*at most 7 photos/);
    expect(photosTooLargeMessage(50 * MB)).toContain('more than 50 MB');
    expect(posterTooLargeMessage(26 * MB - 1)).toContain('is 25 MB.');
  });

  // Defect caught: a curator whose poster is refused is not told that the
  // video did not go up either, or which of the two files to change.
  it('says the video was not added and names its poster', () => {
    for (const message of [posterNotAPictureMessage(), posterTooLargeMessage(25 * MB)]) {
      expect(message).toMatch(/^This video was not added, because its poster /);
    }
  });

  // Defect caught: a person on Share Media is told to press a button that page
  // does not have, or one on Edit Profile is not told to press the one it has.
  it('names the button only for the form that gives one', () => {
    for (const message of [notAPictureMessage, (then?: string) => photoTooLargeMessage(MB, then)]) {
      expect(message('press Save')).toMatch(/, then press Save\.$/);
      expect(message()).toMatch(/[a-z]\.$/);
      expect(message()).not.toContain('press');
    }
  });
});
