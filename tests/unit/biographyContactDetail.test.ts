/**
 * Which biographies hold a way to contact the person. An honoree's biography is
 * public, so one that holds a contact detail is kept from visitors, and one
 * that only tells their story is not.
 */
import { describe, it, expect } from 'vitest';
import { biographyHasContactDetail } from '../../src/lib/clubDescriptionPrivacy';

describe('biographyHasContactDetail', () => {
  // Defect caught: an honoree's address, number or chat name, written the way
  // people really write one, is shown to everyone on the internet.
  it.each([
    ['an email address', 'Write to jane@example.com any time.'],
    ['an email address spelled to avoid robots', 'Write to jane (at) example.com or jane [at] example.org.'],
    ['a formatted number', 'Ring (303) 555 0199 any time.'],
    ['a number with no spaces', 'Champion twice. 5550100199'],
    ['a short number after a word asking for a call', 'Call me at 5550199 for a game.'],
    ['a number split by slashes', 'My tel 555/010/0199'],
    ['a chat name on an app nobody mentions otherwise', 'Skype janekicks'],
    ['a labelled chat name', 'Telegram: @janekicks'],
    ['a chat name with a number', 'Discord: janekicks#1234'],
    ['a chat name on a service named by an ordinary word', 'AIM janekicks'],
  ])('finds %s', (_what, bio) => {
    expect(biographyHasContactDetail(bio)).toBe(true);
  });

  // Defect caught: a harmless story disappears from an honoree's public page
  // because one of its words is also the name of an app, or its figures look
  // like a phone number.
  it.each([
    ['ordinary words that are also app names', 'My aim is to keep the circle going. Snap a photo with me, a clear signal of joy.'],
    ['years and a best run', 'World champion 1998, 1999, 2001 and 1994-1996. Best run 12,034.'],
    ['a call that is no phone call', 'Every close call in 1998 and 1999 taught me to text less and kick more.'],
    ['a page address ending in a long number', 'See facebook.com/groups/1234567890 for our circle.'],
    ['nothing', ''],
  ])('leaves %s alone', (_what, bio) => {
    expect(biographyHasContactDetail(bio)).toBe(false);
  });
});
