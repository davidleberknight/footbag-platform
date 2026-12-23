/**
 * Times local to a place: what an organizer or club leader typed, shown with
 * its time zone and the UTC time beside it. Every expected value is worked out
 * by hand from the zone's published offset on that date.
 */
import { describe, expect, it } from 'vitest';
import {
  dateInZone, datedTimePhrase, eventTimePhrases, isClockTime, isTimeZone, kickTimesPhrase, timeZoneOptions,
} from '../../src/lib/placeTime';

describe('a dated local time', () => {
  it.each([
    // New Zealand is 13 hours ahead in January, 12 in July.
    ['2027-01-09', '09:00', 'Pacific/Auckland', '9 January 2027, 9:00 am NZT (8:00 pm UTC, 8 January 2027)'],
    ['2027-07-10', '13:30', 'Pacific/Auckland', '10 July 2027, 1:30 pm NZT (1:30 am UTC)'],
    // California is 8 hours behind in January, 7 in July.
    ['2027-01-31', '18:00', 'America/Los_Angeles', '31 January 2027, 6:00 pm PT (2:00 am UTC, 1 February 2027)'],
    ['2027-07-10', '09:00', 'America/Los_Angeles', '10 July 2027, 9:00 am PT (4:00 pm UTC)'],
    // Japan is 9 hours ahead all year.
    ['2026-08-10', '09:00', 'Asia/Tokyo', '10 August 2026, 9:00 am Japan Time (12:00 am UTC)'],
    // India is on the half hour.
    ['2027-03-01', '12:00', 'Asia/Kolkata', '1 March 2027, 12:00 pm India Time (6:30 am UTC)'],
  ])('%s %s in %s', (date, time, zone, expected) => {
    expect(datedTimePhrase(date, time, zone)).toBe(expected);
  });

  it('uses the offset in force on each side of a clock change', () => {
    // New Zealand clocks go back at 3 am on 4 April 2027.
    expect(datedTimePhrase('2027-04-03', '12:00', 'Pacific/Auckland')).toContain('(11:00 pm UTC, 2 April 2027)');
    expect(datedTimePhrase('2027-04-04', '12:00', 'Pacific/Auckland')).toContain('(12:00 am UTC)');
  });
});

describe('an event’s times', () => {
  const event = { start_date: '2027-07-10', end_date: '2027-07-12', time_zone: 'Asia/Tokyo' };

  it('puts the start on the first day and the end on the last', () => {
    expect(eventTimePhrases({ ...event, start_time: '09:00', end_time: '17:00' })).toEqual({
      starts: '10 July 2027, 9:00 am Japan Time (12:00 am UTC)',
      ends: '12 July 2027, 5:00 pm Japan Time (8:00 am UTC)',
    });
  });

  it('shows only what was given', () => {
    expect(eventTimePhrases({ ...event, start_time: null, end_time: '17:00' }).starts).toBeNull();
    expect(eventTimePhrases({ ...event, start_time: null, end_time: null, time_zone: null }))
      .toEqual({ starts: null, ends: null });
  });
});

describe('the date at a place', () => {
  it('is the place’s own, and UTC where no zone is known', () => {
    const instant = new Date('2027-01-10T01:00:00.000Z');
    expect(dateInZone(instant, 'America/Los_Angeles')).toBe('2027-01-09');
    expect(dateInZone(instant, null)).toBe('2027-01-10');
    expect(dateInZone(new Date('2027-01-09T11:00:00.000Z'), 'Pacific/Auckland')).toBe('2027-01-10');
  });
});

describe('when a club kicks', () => {
  const club = { kick_days: 'sat', kick_time: '09:00', kick_place: 'Memorial Park', time_zone: 'Pacific/Auckland' };
  const january = new Date('2027-01-05T00:00:00.000Z');

  it('names the UTC day where it differs, and follows the clock change', () => {
    expect(kickTimesPhrase(club, january)).toBe('Saturdays, 9:00 am NZT (Fridays, 8:00 pm UTC), Memorial Park');
    expect(kickTimesPhrase(club, new Date('2027-07-05T00:00:00.000Z')))
      .toBe('Saturdays, 9:00 am NZT (Fridays, 9:00 pm UTC), Memorial Park');
  });

  it('wraps the week in both directions', () => {
    expect(kickTimesPhrase({ ...club, kick_days: 'mon' }, january)).toContain('(Sundays, 8:00 pm UTC)');
    expect(kickTimesPhrase({ ...club, kick_days: 'sun', kick_time: '18:00', time_zone: 'America/Los_Angeles' }, january))
      .toContain('Sundays, 6:00 pm PT (Mondays, 2:00 am UTC)');
  });

  it('lists several days in week order', () => {
    expect(kickTimesPhrase({ ...club, kick_days: 'thu,mon,tue', kick_time: '18:00' }, january))
      .toBe('Mondays, Tuesdays and Thursdays, 6:00 pm NZT (5:00 am UTC), Memorial Park');
  });

  it('shows whatever part the club gave, and nothing when it gave none', () => {
    expect(kickTimesPhrase({ ...club, kick_time: null, time_zone: null }, january)).toBe('Saturdays, Memorial Park');
    expect(kickTimesPhrase({ kick_days: null, kick_time: null, kick_place: null, time_zone: null }, january)).toBeNull();
  });
});

describe('what the forms accept', () => {
  it('takes a time of day and refuses anything else', () => {
    expect(['00:00', '09:30', '23:59'].every(isClockTime)).toBe(true);
    expect(['24:00', '9:30', '09:60', '', '09:30:00'].some(isClockTime)).toBe(false);
  });

  it('takes only a zone it offers', () => {
    expect(isTimeZone('Pacific/Auckland')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
    const chosen = timeZoneOptions('Pacific/Auckland').filter((o) => o.selected);
    expect(chosen).toEqual([
      { value: 'Pacific/Auckland', label: 'New Zealand Time (Pacific/Auckland)', selected: true },
    ]);
  });
});
