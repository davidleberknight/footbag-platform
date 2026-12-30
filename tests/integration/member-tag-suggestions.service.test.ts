/**
 * The popular tags a member's upload and edit forms suggest.
 *
 * `#curated` marks the curator's media and is applied automatically; a member's
 * tag input refuses it. It is also among the most used tags on the site, so a
 * suggestion list built from usage alone would offer a member a tag that their
 * save then rejects. The shared type-ahead ranking keeps it, because on the
 * public browse filters it narrows to the curator's media.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertEvent, insertMember, insertTag, insertMediaItem, attachMediaTag,
  insertDiscipline, insertEventOrganizer, insertRegistration,
  insertResultsUpload, insertResultEntry, insertResultParticipant,
} from '../fixtures/factories';

// The instant the recent-events window is measured from, passed in so the
// window never moves with the wall clock.
const NOW = new Date('2026-11-04T00:00:00.000Z');

const { dbPath } = setTestEnv('4687');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let hashtagDiscoveryService: typeof import('../../src/services/hashtagDiscoveryService').hashtagDiscoveryService;

// Five community tags, each shared by two members: exactly the number of
// suggestions a member is offered, so dropping `#curated` must not cost one.
const COMMUNITY_TAGS = ['#mts_one', '#mts_two', '#mts_three', '#mts_four', '#mts_five'];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  const memberA = insertMember(db, { id: 'mts-a', slug: 'mts_a', login_email: 'a@mts.test' });
  const memberB = insertMember(db, { id: 'mts-b', slug: 'mts_b', login_email: 'b@mts.test' });
  const system = insertMember(db, { id: 'mts-system', slug: 'mts_hacky', login_email: 'hacky@mts.test', is_system: 1 });

  const itemA = insertMediaItem(db, { uploader_member_id: memberA, caption: 'A' });
  const itemB = insertMediaItem(db, { uploader_member_id: memberB, caption: 'B' });
  for (const tag of COMMUNITY_TAGS) {
    const tagId = insertTag(db, { tag_normalized: tag, tag_display: tag });
    attachMediaTag(db, itemA, tagId);
    attachMediaTag(db, itemB, tagId);
  }

  // A tag that merely begins "#by" is an ordinary tag; "#by_" alone marks an
  // uploader. Each is on one member's item only, so neither joins the popular set.
  attachMediaTag(db, itemA, insertTag(db, { tag_normalized: '#bypass_kick', tag_display: '#bypass_kick' }));
  attachMediaTag(db, itemA, insertTag(db, { tag_normalized: '#by_mts_a', tag_display: '#by_mts_a' }));

  // The most used tag of all, carried only by the curator's media.
  const curatedTag = insertTag(db, { tag_normalized: '#curated', tag_display: '#curated' });
  for (const caption of ['C1', 'C2', 'C3']) {
    attachMediaTag(db, insertMediaItem(db, { uploader_member_id: system, caption }), curatedTag);
  }

  // Events around NOW: two public ones inside the year either side, one public
  // one just outside it, and a draft inside it. None carries media.
  const event = (id: string, tag: string, start: string, status: 'reg_open' | 'completed' | 'draft') => insertEvent(db, {
    id, title: id, start_date: start, end_date: start, status,
    hashtag_tag_id: insertTag(db, { tag_normalized: tag, tag_display: tag, standard_type: 'event' }),
  });
  event('mts-worlds', '#event_2026_worlds_japan', '2026-08-10', 'completed');
  event('mts-upcoming', '#event_2027_spring_jam', '2027-03-01', 'reg_open');
  event('mts-old', '#event_2025_old_open', '2025-10-01', 'completed');
  event('mts-draft', '#event_2026_secret_meet', '2026-09-01', 'draft');

  // A second member's own events, each related to them a different way.
  const own = insertMember(db, { id: 'mts-own', slug: 'mts_own', login_email: 'own@mts.test' });
  const ownEvent = (id: string, tag: string, start: string, status: 'reg_open' | 'completed' | 'draft' | 'canceled') =>
    insertEvent(db, {
      id, title: id, start_date: start, end_date: start, status,
      hashtag_tag_id: insertTag(db, { tag_normalized: tag, tag_display: tag, standard_type: 'event' }),
    });
  const placeIn = (eventId: string) => {
    const division = insertDiscipline(db, eventId);
    const entry = insertResultEntry(db, eventId, insertResultsUpload(db, eventId, own), division);
    insertResultParticipant(db, entry, 'Own Member', { member_id: own });
  };
  insertEventOrganizer(db, ownEvent('mts-own-draft', '#event_2026_own_draft', '2026-12-01', 'draft'), own);
  insertEventOrganizer(db, ownEvent('mts-own-canceled', '#event_2026_own_canceled', '2026-10-01', 'canceled'), own);
  insertRegistration(db, 'mts-upcoming', own, { status: 'confirmed' });
  insertRegistration(db, ownEvent('mts-own-pending', '#event_2026_own_pending', '2026-12-15', 'reg_open'), own, { status: 'pending' });
  placeIn('mts-worlds');
  placeIn('mts-old');

  // A later year on its own: two events already held, and more upcoming ones
  // than the list has room for beside them.
  event('mts-l-held', '#event_2029_just_held', '2029-12-20', 'completed');
  event('mts-l-before', '#event_2029_midsummer', '2029-06-20', 'completed');
  for (let month = 2; month <= 7; month++) {
    event(`mts-l-${month}`, `#event_2030_future_${month}`, `2030-0${month}-10`, 'reg_open');
  }
  db.close();

  hashtagDiscoveryService = (await import('../../src/services/hashtagDiscoveryService')).hashtagDiscoveryService;
  hashtagDiscoveryService.rebuildTagStats();
});

afterAll(() => cleanupTestDb(dbPath));

describe('popular tags suggested to a member', () => {
  it('never offers #curated, and still offers the full set of community tags', () => {
    const offered = hashtagDiscoveryService
      .getTagSuggestionsForMember('mts-a', 'mts_a')
      .popularTags.map((t) => t.normalized);
    expect(offered).not.toContain('#curated');
    expect([...offered].sort()).toEqual([...COMMUNITY_TAGS].sort());
  });

  // An underscore is a wildcard in SQL LIKE, so an unescaped "#by_" pattern hid
  // every tag beginning "#by" plus one more character, not only uploader tags.
  it('offers a tag that begins "#by" and never an uploader "#by_" tag', () => {
    const offered = hashtagDiscoveryService.suggestTags('by', 10).map((t) => t.normalized);
    expect(offered).toContain('#bypass_kick');
    expect(offered).not.toContain('#by_mts_a');
  });

  // An entry field asks the type-ahead to leave out what a member cannot apply,
  // while a search field keeps it.
  it('leaves #curated out of the type-ahead for an entry field only', () => {
    expect(hashtagDiscoveryService.suggestTags('cur', 10, { entry: true }).map((t) => t.normalized))
      .not.toContain('#curated');
    expect(hashtagDiscoveryService.suggestTags('cur', 10).map((t) => t.normalized)).toContain('#curated');
  });

  // The same usage ranking feeds the tag type-ahead the public browse filters
  // share, where #curated is a legitimate filter to the curator's media.
  it('leaves #curated in the shared type-ahead ranking the browse filters use', () => {
    const shared = hashtagDiscoveryService.suggestTags('', 10).map((t) => t.normalized);
    expect(shared).toContain('#curated');
  });
});

describe('recent events suggested to a member', () => {
  // Defect caught: a member sharing from an event nobody has tagged yet cannot
  // pick its hashtag, because suggestions only offer hashtags media already
  // carries; or a draft's hashtag, or a long-past event's, is offered.
  it('offers public events within a year either side, media or not, those already held first, never a draft', () => {
    const offered = hashtagDiscoveryService
      .getTagSuggestionsForMember('mts-a', 'mts_a', NOW)
      .recentEventTags.map((t) => t.normalized);
    // ordering-is-the-contract: events already held, then the soonest upcoming.
    expect(offered).toEqual(['#event_2026_worlds_japan', '#event_2026_own_pending', '#event_2027_spring_jam']);
  });

  // Defect caught: a season of scheduled events fills the short list, so a member
  // home from last week's event is not offered its hashtag.
  it('puts events already held first, newest first, and fills the rest with the soonest upcoming', () => {
    const offered = hashtagDiscoveryService
      .getTagSuggestionsForMember('mts-a', 'mts_a', new Date('2029-12-29T12:00:00.000Z'))
      .recentEventTags.map((t) => t.normalized);
    // ordering-is-the-contract: the order decides which events make the list.
    expect(offered).toEqual([
      '#event_2029_just_held', '#event_2029_midsummer',
      '#event_2030_future_2', '#event_2030_future_3', '#event_2030_future_4', '#event_2030_future_5',
    ]);
  });
});

describe("the member's own events suggested to them", () => {
  // Defect caught: an organizer cannot find their own new event's hashtag (it is
  // a draft, or they have not placed in it yet), a registrant cannot find the
  // event they are going to, or the list fills with long-past events, a canceled
  // one, an unconfirmed registration's, or another member's draft.
  it('offers events they placed in, are registered for or organize, inside the window, newest first', () => {
    const suggestions = hashtagDiscoveryService.getTagSuggestionsForMember('mts-own', 'mts_own', NOW);
    // ordering-is-the-contract: newest start date first.
    expect(suggestions.participatedEventTags.map((t) => t.normalized)).toEqual([
      '#event_2027_spring_jam', '#event_2026_own_draft', '#event_2026_worlds_japan',
    ]);
    // Everyone's recent events then offer only what is not already the member's own:
    // the event they hold only a pending registration for.
    expect(suggestions.recentEventTags.map((t) => t.normalized)).toEqual(['#event_2026_own_pending']);
  });
});
