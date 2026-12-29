import { describe, it, expect } from 'vitest';
import { waitInMinutes } from '../../src/lib/waitText';

describe('waitInMinutes', () => {
  // Defect caught: a member is told to come back before the limit lets them
  // through, or reads "1 minutes" or "0 minutes".
  it('rounds up to whole minutes, never under one, and matches the noun to the number', () => {
    const told: Array<[number, string]> = [
      [0, '1 minute'],
      [1, '1 minute'],
      [60, '1 minute'],
      [61, '2 minutes'],
      [2857, '48 minutes'],
      [3600, '60 minutes'],
    ];
    for (const [seconds, words] of told) expect(waitInMinutes(seconds), `${seconds} seconds`).toBe(words);
    expect(waitInMinutes(undefined), 'no wait named').toBe('1 minute');
  });
});
