import { describe, it, expect } from 'vitest';
import { waitInMinutes } from '../../src/lib/waitText';
import { scanSource } from '../fixtures/sourceTree';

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

  // Defect caught: a refusal tells the person to come back in 1740 seconds,
  // which they have to work out in minutes themselves.
  it('is how every service tells a rate limit wait, never the raw seconds', () => {
    const opts = { roots: ['src'], exts: ['.ts'] };
    expect(scanSource('etryAfterSeconds} seconds', opts)).toEqual([]);
    expect(scanSource('${waitInMinutes(', opts)).toContain('src/services/memberService.ts');
  });
});
