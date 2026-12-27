/**
 * Unit tests for the /clubs world-map choropleth bin function.
 *
 * The function takes the number of members who joined a club in the
 * country here. Bin boundaries (1-2 / 3-9 / 10-29 / 30-99 / 100-299 /
 * 300+) are an editorial bucketing: fixed, and never derived from the
 * spread of the current figures.
 */
import { describe, it, expect } from 'vitest';
import { memberCountBin } from '../../src/services/clubService';

describe('memberCountBin', () => {
  it('returns 0 for zero affiliations', () => {
    expect(memberCountBin(0)).toBe(0);
  });

  it('returns 0 for negative input (defensive against bad data)', () => {
    expect(memberCountBin(-1)).toBe(0);
  });

  it('returns 1 at the bottom of the trace bin', () => {
    expect(memberCountBin(1)).toBe(1);
  });

  it('returns 1 at the top of the trace bin (1-2)', () => {
    expect(memberCountBin(2)).toBe(1);
  });

  it('returns 2 at the bottom of the small bin', () => {
    expect(memberCountBin(3)).toBe(2);
  });

  it('returns 2 at the top of the small bin (3-9)', () => {
    expect(memberCountBin(9)).toBe(2);
  });

  it('returns 3 at the bottom of the medium-small bin', () => {
    expect(memberCountBin(10)).toBe(3);
  });

  it('returns 3 at the top of the medium-small bin (10-29)', () => {
    expect(memberCountBin(29)).toBe(3);
  });

  it('returns 4 at the bottom of the medium bin', () => {
    expect(memberCountBin(30)).toBe(4);
  });

  it('returns 4 at the top of the medium bin (30-99)', () => {
    expect(memberCountBin(99)).toBe(4);
  });

  it('returns 5 at the bottom of the large bin', () => {
    expect(memberCountBin(100)).toBe(5);
  });

  it('returns 5 at the top of the large bin (100-299)', () => {
    expect(memberCountBin(299)).toBe(5);
  });

  it('returns 6 at the bottom of the outlier bin', () => {
    expect(memberCountBin(300)).toBe(6);
  });

  it('returns 6 for the current production outlier (USA ~1153)', () => {
    expect(memberCountBin(1153)).toBe(6);
  });
});
