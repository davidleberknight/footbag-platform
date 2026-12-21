/**
 * The lifetime phrase every link-bearing email and page states: singular for
 * exactly one hour, plural otherwise.
 */
import { describe, it, expect } from 'vitest';
import { hourPhrase } from '../../src/lib/hourPhrase';

describe('hourPhrase', () => {
  // Defect caught: a one-hour reset link is stated as "1 hours".
  it('reads one hour in the singular', () => {
    expect(hourPhrase(1)).toBe('1 hour');
  });

  // Defect caught: a multi-hour or zero lifetime loses its plural.
  it('reads every other count in the plural', () => {
    expect(hourPhrase(0)).toBe('0 hours');
    expect(hourPhrase(2)).toBe('2 hours');
    expect(hourPhrase(24)).toBe('24 hours');
  });
});
