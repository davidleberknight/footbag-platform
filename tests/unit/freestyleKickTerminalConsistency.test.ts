/**
 * Terminal-type consistency across the 1 ADD inventory.
 *
 * Every 1 ADD trick's operational notation ends in an explicit terminal-type
 * marker: [DEL] for a stall/delay ending, the non-scoring [KICK] for a
 * kick ending, or [UNS] for a catch on the upper body. This covers the
 * kick-only cross-body clipper and the airborne flying kicks, which carry
 * [KICK] like the rest of the kick cohort while their ADD source (the scoring
 * bracket) is unchanged. The IFPA freestyle rules count an upper-body catch as
 * an unusual-surface add and never as a delay, because the delay add needs the
 * legs or feet, so an upper-body stall ends on [UNS] alone.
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

// The upper-body catch surfaces the notation writes, listed by hand from the
// IFPA rule's upper-body examples (head, neck, shoulder) and the forehead.
const UPPER_BODY_SURFACES = ['HEAD', 'NECK', 'SHOULDER', 'FOREHEAD'];
const UPPER_BODY_CATCH = new RegExp(`\\b(${UPPER_BODY_SURFACES.join('|')})\\s+\\[`);

describe('1 ADD inventory carries an explicit terminal-type marker', () => {
  it('has the full 1 ADD population in the fixture', () => {
    expect(oneAddRows.length).toBeGreaterThanOrEqual(25);
  });

  it('every non-exempt 1 ADD row ends in [DEL] or [KICK], or [UNS] on an upper-body catch', () => {
    for (const row of oneAddRows) {
      if (TERMINAL_EXEMPT.has(row.slug)) continue;
      const notation = row.operational_notation ?? '';
      const terminal = UPPER_BODY_CATCH.test(notation) ? /\[UNS\]$/ : /\[(DEL|KICK)\]$/;
      expect(notation, row.slug).toMatch(terminal);
    }
  });

  // Defect caught: an upper-body catch written as a delay, so its notation and
  // its How It's Built line credit a leg stall the IFPA rules never award there.
  it('an upper-body catch carries the unusual-surface bracket and no delay bracket', () => {
    const upperBody = snapshot.tricks.filter(t => UPPER_BODY_CATCH.test(t.operational_notation ?? ''));
    expect(upperBody.map(t => t.slug).sort()).toEqual(
      ['forehead_stall', 'head_stall', 'neck_stall', 'shoulder_stall'],
    );
    for (const row of upperBody) {
      expect(row.operational_notation, row.slug).toMatch(/\[UNS\]/);
      expect(row.operational_notation, row.slug).not.toMatch(/\[DEL\]/);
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
