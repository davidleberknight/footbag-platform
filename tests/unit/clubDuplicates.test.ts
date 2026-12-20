/**
 * The one rule for when two club records may be the same club. A missed match
 * lets a duplicate club be listed; a false certain match refuses a real club.
 */
import { describe, it, expect } from 'vitest';
import { duplicateStrength, sameClubIdentity, type ClubIdentity } from '../../src/services/clubDuplicates';

function club(name: string, city: string | null = null, region: string | null = null): ClubIdentity {
  return { name, city, region, country: 'Testland' };
}

describe('duplicateStrength', () => {
  it.each([
    ['accents', club('Footbag Medellín', 'A'), club('footbag medellin', 'B'), 'certain'],
    ['punctuation and spacing', club('Foot-Bag  Erie', 'A'), club('Footbag Erie!', 'B'), 'certain'],
    ['one city, different names', club('Circle Kickers', 'Medellín'), club('Net Crew', 'medellin'), 'possible'],
    ['one city name in two states', club('A', 'Portland', 'Oregon'), club('B', 'Portland', 'Maine'), null],
    ['a state only one record names', club('A', 'Portland', 'Oregon'), club('B', 'Portland'), 'possible'],
    ['the first of two cities', club('A', 'Calgary / Edmonton'), club('B', 'Calgary'), 'possible'],
    ['neither record naming a city', club('A'), club('B'), null],
    ['one record naming no city', club('A', 'Turku'), club('B', ''), null],
    ['names that differ only in another script', club('東京 Footbag', 'A'), club('大阪 Footbag', 'B'), null],
    ['one name in another script', club('東京 Footbag', 'A'), club('東京  FOOTBAG', 'B'), 'certain'],
    ['names made only of punctuation', club('!!!', 'A'), club('???', 'B'), null],
  ] as const)('%s', (_why, a, b, expected) => {
    expect(duplicateStrength(a, b)).toBe(expected);
    expect(duplicateStrength(b, a)).toBe(expected);
  });
});

describe('sameClubIdentity', () => {
  it('ignores a recased name and sees a changed city', () => {
    expect(sameClubIdentity(club('lowercase crew', 'Erie'), club('Lowercase Crew', 'erie'))).toBe(true);
    expect(sameClubIdentity(club('Crew', 'Erie'), club('Crew', 'Reno'))).toBe(false);
  });
});
