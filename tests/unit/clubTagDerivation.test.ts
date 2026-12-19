/**
 * The hashtag a promoted club receives: its country, its place, and its own name
 * where it shares the place, never a number.
 *
 * The expected hashtags are hand-written in tests/fixtures/clubHashtagCases.json,
 * which the club data pipeline's own test also reads, so a club loaded at launch
 * and the same club promoted later cannot differ.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect } from 'vitest';
import { deriveClubTag, extractPrimaryCity } from '../../src/services/clubTag';

interface Case {
  why: string; name: string; country: string; city: string; region: string; taken: string[]; tag: string | null;
}
const CASES: Case[] = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../fixtures/clubHashtagCases.json'), 'utf8'),
);

describe('deriveClubTag', () => {
  // Defect caught: a promoted club takes a permanent address that names no
  // country, or one a later reader cannot tell from its neighbour's.
  it('gives every shared case its hand-written hashtag', () => {
    expect(CASES.length).toBeGreaterThan(0);
    for (const c of CASES) {
      const taken = new Set(c.taken);
      expect(deriveClubTag(c.name, c.country, c.city, c.region, (t) => taken.has(t)), c.why).toBe(c.tag);
    }
  });

  it('extractPrimaryCity handles separators and empty input', () => {
    expect(extractPrimaryCity('Calgary / Edmonton')).toBe('Calgary');
    expect(extractPrimaryCity('Minneapolis and St. Paul')).toBe('Minneapolis');
    expect(extractPrimaryCity('')).toBe('');
  });
});
