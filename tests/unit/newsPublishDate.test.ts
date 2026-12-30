/**
 * The publish date an administrator types for a news item: a day that does not
 * exist, or a number that is no date, is refused on its own field, and a real
 * date is kept as typed, whichever zone the server runs in.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { newsService } from '../../src/services/newsService';
import { ValidationError } from '../../src/services/serviceErrors';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const NOW = '2026-11-19T12:00:00.000Z';

/** The date an item typed with this publish date is given, or the fields refused. */
function dated(publishedAt: string): string | string[] {
  try {
    return newsService.validateAuthoredInput({ title: 'Jam', body: 'Come along.', publishedAt }, NOW).publishedAt;
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    return Object.keys((err as ValidationError).fieldErrors ?? {});
  }
}

describe('the publish date of a news item', () => {
  // Defect caught: an item is published, and addressed, on a day nobody chose.
  it('refuses a day that does not exist, in every form that names the day', () => {
    for (const typed of [
      '2025-02-31', '2025-02-29', '2026-11-31 10:00', '2025-02-31T10:00:30',
      '2025-02-31T10:00:00Z', '2025-02-31T10:00:00.000Z', '2025-02-31T10:00:00+13:00',
      '31 February 2026', 'February 31, 2026', '29 Feb 2027', '31 November 2026 10:00', '30 February 2026 2:00 pm',
      '31 February 2026 10:00 GMT+1300', '2/30/2026', '2026/02/30', '2/30/03',
    ]) {
      expect(dated(typed), typed).toEqual(['publishedAt']);
    }
  });

  // Defect caught: a stray number is read as a month or a year and stored.
  it('refuses a bare number', () => {
    for (const typed of ['5', '2025', '20250228', '-1', '12.5']) {
      expect(dated(typed), typed).toEqual(['publishedAt']);
    }
  });

  // Defect caught: a real date is refused, or moved by its zone.
  it('keeps a real date, a leap day and a date with a zone included', () => {
    expect(dated('2025-02-28')).toBe('2025-02-28T00:00:00.000Z');
    expect(dated('2028-02-29 09:30')).toBe('2028-02-29T09:30:00.000Z');
    expect(dated('2028-02-29T09:30:00.000Z')).toBe('2028-02-29T09:30:00.000Z');
    expect(dated('2028-03-01T09:30:00+13:00')).toBe('2028-02-29T20:30:00.000Z');
    expect(dated('5 January 2027')).toBe('2027-01-05T00:00:00.000Z');
    expect(dated('29 Feb 2028')).toBe('2028-02-29T00:00:00.000Z');
    expect(dated('2026/02/28')).toBe('2026-02-28T00:00:00.000Z');
    expect(dated('9:30 1/5/2027')).toBe('2027-01-05T09:30:00.000Z');
    expect(dated('5 January 2027 09:30 (UTC)')).toBe('2027-01-05T09:30:00.000Z');
    // The zone moves these across the end of a month; the typed day is still real.
    expect(dated('1 March 2027 09:30 GMT+1300')).toBe('2027-02-28T20:30:00.000Z');
    expect(dated('31 January 2027 20:00 -0800')).toBe('2027-02-01T04:00:00.000Z');
    expect(dated('Sun Jan 31 2027 20:00:00 GMT-0800 (Pacific Standard Time)')).toBe('2027-02-01T04:00:00.000Z');
  });

  // Defect caught: a date typed with no zone is read in the server's own zone,
  // so the item goes up hours early or late, or under the day before.
  it('reads a date with no zone as UTC on a server in any zone', () => {
    const expected: Record<string, string> = {
      '5 January 2027': '2027-01-05T00:00:00.000Z',
      'January 5, 2027 9:30 pm': '2027-01-05T21:30:00.000Z',
      '1/5/2027': '2027-01-05T00:00:00.000Z',
      '2027-01-05 9:30': '2027-01-05T09:30:00.000Z',
      '2027-01-05T09:30:00.000': '2027-01-05T09:30:00.000Z',
      '2027-01-05 09:30': '2027-01-05T09:30:00.000Z',
      '5 January 2027 09:30 EST': '2027-01-05T14:30:00.000Z',
      '5 January 2027 09:30 +1300': '2027-01-04T20:30:00.000Z',
    };
    // A test worker cannot change its own zone, so a process started in the zone answers.
    const service = path.resolve(__dirname, '../../src/services/newsService.ts');
    const script = `
      const { newsService } = require(${JSON.stringify(service)});
      const read = (publishedAt) => newsService.validateAuthoredInput({ title: 'Jam', body: 'Come along.', publishedAt }, ${JSON.stringify(NOW)}).publishedAt;
      console.log(JSON.stringify({
        offset: new Date(${JSON.stringify(NOW)}).getTimezoneOffset(),
        dates: Object.fromEntries(${JSON.stringify(Object.keys(expected))}.map((typed) => [typed, read(typed)])),
      }));`;
    for (const [zone, offset] of [['America/Los_Angeles', 480], ['Pacific/Auckland', -780]] as const) {
      const res = spawnSync(path.resolve(__dirname, '../../node_modules/.bin/tsx'), ['-e', script], {
        encoding: 'utf8', env: { ...process.env, TZ: zone }, ...SPAWN_GUARD,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout.trim().split('\n').at(-1) ?? ''), zone).toEqual({ offset, dates: expected });
    }
  });
});
