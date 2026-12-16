/**
 * Terminal-type consistency across the 1 ADD inventory.
 *
 * Every 1 ADD trick's operational notation ends in an explicit terminal-type
 * marker: [DEL] for a stall/delay ending, or the non-scoring [KICK] for a
 * kick ending. This covers the kick-only cross-body clipper and the airborne
 * flying kicks, which carry [KICK] like the rest of the kick cohort while
 * their ADD source (the scoring bracket) is unchanged.
 *
 * double_knee is the one deliberate exemption: it is a sui-generis
 * self-token primitive whose curator ruling carries no terminal-type marker,
 * and whether its rebound contact reads as a kick terminal is an open
 * curator adjudication, not a normalization to make by analogy.
 *
 * Asserted against the dictionary snapshot fixture, which mirrors the built
 * canonical database.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { countScoringBrackets } from '../../src/lib/freestyleNotation';

interface SnapshotTrick {
  slug: string;
  adds: string | null;
  operational_notation: string | null;
}

const snapshot = JSON.parse(readFileSync(
  join(process.cwd(), 'tests/fixtures/freestyleDictionarySnapshot.json'), 'utf8',
)) as { tricks: SnapshotTrick[] };

const oneAddRows = snapshot.tricks.filter(t => t.adds === '1');

const TERMINAL_EXEMPT = new Set(['double_knee']);

describe('1 ADD inventory carries an explicit terminal-type marker', () => {
  it('has the full 1 ADD population in the fixture', () => {
    expect(oneAddRows.length).toBeGreaterThanOrEqual(25);
  });

  it('every non-exempt 1 ADD row ends in [DEL] or [KICK]', () => {
    for (const row of oneAddRows) {
      if (TERMINAL_EXEMPT.has(row.slug)) continue;
      expect(row.operational_notation ?? '', row.slug).toMatch(/\[(DEL|KICK)\]$/);
    }
  });

  // Defect caught: a kick regressing to a stall ending, which the [DEL]-or-[KICK]
  // check above would accept.
  it('the kick-only clipper and the airborne flying kicks end on the [KICK] terminal', () => {
    const bySlug = new Map(snapshot.tricks.map(t => [t.slug, t]));
    for (const slug of ['clipper', 'flying_inside', 'flying_outside']) {
      expect(bySlug.get(slug)?.operational_notation ?? '', slug).toMatch(/\[KICK\]$/);
    }
  });

  it('the [KICK] marker never counts toward scoring brackets: every 1 ADD row has exactly one', () => {
    for (const row of oneAddRows) {
      expect(countScoringBrackets(row.operational_notation ?? ''), `${row.slug} scoring brackets`).toBe(1);
    }
  });
});
