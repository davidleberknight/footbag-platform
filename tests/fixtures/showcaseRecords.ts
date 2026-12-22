/**
 * The permanent showcase records as the historical loader seeds them: the event
 * under its hashtag, its one division, the first-place result, the participant
 * on that result, and the Footbag Hacky historical person the participant is
 * linked to. The result carries no upload and the participant no member,
 * because the loader writes neither.
 *
 * `omit` leaves out one record and whatever cannot exist without it, so a suite
 * can stand for a load that dropped that link. Without the person, the
 * participant is still seeded, by name alone.
 */
import type BetterSqlite3 from 'better-sqlite3';

import {
  insertDiscipline,
  insertEvent,
  insertHistoricalPerson,
  insertResultEntry,
  insertResultParticipant,
  insertTag,
} from './factories';

export type ShowcaseRecord = 'tag' | 'event' | 'result' | 'participant' | 'person';

const EVENT_ID = 'event_2025_beaver_open';
const PERSON_ID = 'hp-footbag-hacky';
const RESULT_ID = `result_${EVENT_ID}_bring_back_the_hack_1`;

export function seedShowcaseRecords(db: BetterSqlite3.Database, omit?: ShowcaseRecord): void {
  if (omit !== 'person') {
    insertHistoricalPerson(db, {
      person_id: PERSON_ID, person_name: 'Footbag Hacky', country: 'New Zealand',
      event_count: 1, placement_count: 1,
    });
  }
  // Every event carries a hashtag, so a load without this one's has another.
  const tag = omit === 'tag' ? '#event_2025_other_open' : `#${EVENT_ID}`;
  const tagId = insertTag(db, { tag_normalized: tag, tag_display: tag, standard_type: 'event' });
  if (omit === 'event') return;

  insertEvent(db, {
    id: EVENT_ID, hashtag_tag_id: tagId, title: 'Showcase Open',
    start_date: '2025-08-30', end_date: '2025-09-01',
    status: 'completed', registration_status: 'closed',
  });
  const disciplineId = insertDiscipline(db, EVENT_ID, { name: 'Most Fun', discipline_category: 'freestyle' });
  if (omit === 'result') return;

  insertResultEntry(db, EVENT_ID, null, disciplineId, { id: RESULT_ID, placement: 1 });
  if (omit === 'participant') return;

  insertResultParticipant(db, RESULT_ID, 'Footbag Hacky', {
    historical_person_id: omit === 'person' ? null : PERSON_ID,
  });
}
