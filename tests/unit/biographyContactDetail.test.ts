/**
 * Which free text holds a way to contact the person. An honoree's biography and
 * a club's description are public, so one that holds a contact detail is kept
 * from visitors, and one that only tells a story is not.
 */
import { describe, it, expect } from 'vitest';
import { descriptionMentionsIndividuals, textHasContactDetail } from '../../src/lib/clubDescriptionPrivacy';

describe('textHasContactDetail', () => {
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
    ['a number after a range of years', 'Kicking since 1998 - 2005 and again now. Ring 555-010-0199.'],
    ['a number joined to a full date', 'Since 12.10.2005 555-010-0199'],
    ['a number joined to game scores', 'Won 15-12 15-11 555-010-0199'],
    ['a number written in pairs with a leading zero', 'Ring 06-12 34-56 07-89'],
    ['a number in pairs too large to be scores', 'Ring 44-12 78-56 90-89'],
    ['a number shaped like scores after a word asking for a call', 'Call 15-12 15-11 15-19'],
    ['a number whose first digits look like a year', 'Ring 2012 555-0199'],
    ['a number whose first digits look like game scores', 'Ring 15-12 15-11 199'],
    ['a number whose last digits look like a year', 'Ring 555-010 1999'],
    ['a number whose last digits look like game scores', 'Ring 555 15-12 15-11'],
  ])('finds %s', (_what, text) => {
    expect(textHasContactDetail(text)).toBe(true);
    // A club's description is held to the same check.
    expect(descriptionMentionsIndividuals(text)).toBe(true);
  });

  // Defect caught: a harmless story disappears from an honoree's public page,
  // or a club's description from its own, because one of its words is also the
  // name of an app, or its figures look like a phone number.
  it.each([
    ['ordinary words that are also app names', 'My aim is to keep the circle going. Snap a photo with me, a clear signal of joy.'],
    ['years and a best run', 'World champion 1998, 1999, 2001 and 1994-1996. Best run 12,034.'],
    ['a call that is no phone call', 'Every close call in 1998 and 1999 taught me to text less and kick more.'],
    ['a page address ending in a long number', 'See facebook.com/groups/1234567890 for our circle.'],
    ['an accented word that ends like an app name', 'Wir spielen regelmäßig: jeden Montag im Park.'],
    ['full dates', 'We toured from 12.10.2005 - 14.10.2005 and again on 2006-07-01.'],
    ['a run of game scores', 'Won the final 15-12 15-11 15-9 in Montreal, and lost the next 21-19 19-21 23-21.'],
    ['nothing', ''],
  ])('leaves %s alone', (_what, text) => {
    expect(textHasContactDetail(text)).toBe(false);
    expect(descriptionMentionsIndividuals(text)).toBe(false);
  });
});
