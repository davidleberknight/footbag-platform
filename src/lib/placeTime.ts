/**
 * Times of day that are local to a place: an event's start and end, and when a
 * club kicks. Each is stored as the wall-clock time its organizer or leader
 * typed plus the time zone they chose, and is always shown with the zone named
 * and the UTC time beside it, with the UTC date or day where that differs.
 *
 * The person chooses the zone; it is never worked out from the country, since
 * many countries have several. Zones, their names and their clock changes come
 * from the runtime's own time zone data, so no table is kept here.
 */
import { formatDate } from './handlebarsHelpers';

const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The days a club can kick, in week order, as stored and as shown. */
export const KICK_DAYS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'mon', label: 'Monday' },
  { value: 'tue', label: 'Tuesday' },
  { value: 'wed', label: 'Wednesday' },
  { value: 'thu', label: 'Thursday' },
  { value: 'fri', label: 'Friday' },
  { value: 'sat', label: 'Saturday' },
  { value: 'sun', label: 'Sunday' },
];

/** Told when a time cannot be read, as where a browser offers a plain text box. */
export const CLOCK_TIME_MESSAGE = 'Enter the time on the 24-hour clock, such as 18:30.';

/** Whether a value is a time of day as a time field submits it, such as 18:30. */
export function isClockTime(value: string): boolean {
  return CLOCK_TIME.test(value);
}

let zoneIds: ReadonlySet<string> | null = null;
function allZoneIds(): ReadonlySet<string> {
  zoneIds ??= new Set(Intl.supportedValuesOf('timeZone'));
  return zoneIds;
}

/** Whether a value is one of the zones the form offers. */
export function isTimeZone(value: string): boolean {
  return allZoneIds().has(value);
}

// Named as of today: a year-round name such as NZT is only given for a date
// when the place's clocks change, which an old date may predate.
function genericName(timeZone: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'shortGeneric' })
    .formatToParts(new Date())
    .find((p) => p.type === 'timeZoneName')?.value ?? timeZone;
}

// An abbreviation is only given in the English of a country that uses it (NZT
// in New Zealand's, PT in the United States'), so each is asked in turn.
const ENGLISH_LOCALES = ['en-US', 'en-NZ', 'en-AU', 'en-CA', 'en-GB'];
const zoneNames = new Map<string, string>();

/**
 * A zone's name the year round: its abbreviation where English has one (NZT,
 * PT, CET), otherwise words (Japan Time).
 */
export function timeZoneName(timeZone: string): string {
  let name = zoneNames.get(timeZone);
  if (name === undefined) {
    name = ENGLISH_LOCALES.map((l) => genericName(timeZone, l)).find((n) => /^[A-Z]{2,5}$/.test(n))
      ?? genericName(timeZone, 'en-US');
    zoneNames.set(timeZone, name);
  }
  return name;
}

let zoneChoices: ReadonlyArray<{ value: string; label: string }> | null = null;

/** Every zone as a form choice, such as "New Zealand Time (Pacific/Auckland)". */
export function timeZoneOptions(selected: string): Array<{ value: string; label: string; selected: boolean }> {
  zoneChoices ??= [...allZoneIds()].map((value) => {
    const words = new Intl.DateTimeFormat('en-US', { timeZone: value, timeZoneName: 'longGeneric' })
      .formatToParts(new Date())
      .find((p) => p.type === 'timeZoneName')?.value ?? value;
    return { value, label: `${words} (${value.replace(/_/g, ' ')})` };
  }).sort((a, b) => a.label.localeCompare(b.label, 'en'));
  return zoneChoices.map((c) => ({ ...c, selected: c.value === selected }));
}

// How far a zone's clock is ahead of UTC at an instant, in milliseconds.
function offsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(instant));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wallClock = Date.UTC(
    part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'),
  );
  return wallClock - Math.floor(instant / 1000) * 1000;
}

// The instant a zone's clock shows a date and time. The offset is read twice
// because the first reading may fall on the other side of a clock change.
function instantOf(date: string, time: string, timeZone: string): Date {
  const wallClock = Date.parse(`${date}T${time}:00.000Z`);
  const near = wallClock - offsetMs(wallClock, timeZone);
  return new Date(wallClock - offsetMs(near, timeZone));
}

/** The date it is in a zone at an instant, or the UTC date where no zone is known. */
export function dateInZone(instant: Date, timeZone: string | null): string {
  const shift = timeZone ? offsetMs(instant.getTime(), timeZone) : 0;
  return new Date(instant.getTime() + shift).toISOString().slice(0, 10);
}

function clockPhrase(time: string): string {
  const [hour, minute] = time.split(':');
  const h = Number(hour);
  return `${h % 12 === 0 ? 12 : h % 12}:${minute} ${h < 12 ? 'am' : 'pm'}`;
}

/**
 * A dated local time with its zone and UTC beside it:
 * "9 January 2027, 9:00 am NZT (8:00 pm UTC, 8 January 2027)".
 */
export function datedTimePhrase(date: string, time: string, timeZone: string): string {
  const utc = instantOf(date, time, timeZone).toISOString();
  const utcDate = utc.slice(0, 10);
  const utcPhrase = `${clockPhrase(utc.slice(11, 16))} UTC${utcDate === date ? '' : `, ${formatDate(utcDate)}`}`;
  return `${formatDate(date)}, ${clockPhrase(time)} ${timeZoneName(timeZone)} (${utcPhrase})`;
}

export interface EventTimes {
  start_date: string;
  end_date: string;
  start_time: string | null;
  end_time: string | null;
  time_zone: string | null;
}

/** An event's start and end as shown on its page and in its emails; null where none was given. */
export function eventTimePhrases(event: EventTimes): { starts: string | null; ends: string | null } {
  const zone = event.time_zone;
  return {
    starts: zone && event.start_time ? datedTimePhrase(event.start_date, event.start_time, zone) : null,
    ends: zone && event.end_time ? datedTimePhrase(event.end_date, event.end_time, zone) : null,
  };
}

export interface KickTimes {
  kick_days: string | null;
  kick_time: string | null;
  kick_place: string | null;
  time_zone: string | null;
}

/** A stored day list ("mon,thu") as positions in the week, in week order. */
function dayPositions(stored: string | null): number[] {
  const days = new Set((stored ?? '').split(','));
  return KICK_DAYS.flatMap((d, i) => (days.has(d.value) ? [i] : []));
}

function dayPhrase(positions: number[]): string {
  const names = [...positions].sort((a, b) => a - b).map((i) => `${KICK_DAYS[i].label}s`);
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** A stored day list ("mon,thu") as it is read: "Mondays and Thursdays". */
export function kickDaysPhrase(stored: string | null): string {
  return dayPhrase(dayPositions(stored));
}

/**
 * When and where a club kicks, or null when it has not said:
 * "Saturdays, 9:00 am NZT (Fridays, 8:00 pm UTC), Memorial Park". The UTC time
 * is that of the next session, so it follows the place's clock changes.
 */
export function kickTimesPhrase(club: KickTimes, now: Date): string | null {
  const days = dayPositions(club.kick_days);
  const parts: string[] = [];
  if (days.length > 0) parts.push(dayPhrase(days));
  if (days.length > 0 && club.kick_time && club.time_zone) {
    const today = Date.parse(`${dateInZone(now, club.time_zone)}T00:00:00.000Z`);
    const weekday = (new Date(today).getUTCDay() + 6) % 7;
    const daysAhead = Math.min(...days.map((d) => (d - weekday + 7) % 7));
    const next = today + daysAhead * MS_PER_DAY;
    const utc = instantOf(new Date(next).toISOString().slice(0, 10), club.kick_time, club.time_zone).toISOString();
    const shift = Math.round((Date.parse(`${utc.slice(0, 10)}T00:00:00.000Z`) - next) / MS_PER_DAY);
    const utcDays = shift === 0 ? '' : `${dayPhrase(days.map((d) => (d + shift + 7) % 7))}, `;
    parts.push(
      `${clockPhrase(club.kick_time)} ${timeZoneName(club.time_zone)} (${utcDays}${clockPhrase(utc.slice(11, 16))} UTC)`,
    );
  }
  if (club.kick_place) parts.push(club.kick_place);
  return parts.length > 0 ? parts.join(', ') : null;
}
