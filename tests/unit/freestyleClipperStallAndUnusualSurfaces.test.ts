/**
 * Clipper-stall ADD.
 *
 * Clipper stall is a cross-body surface: its total is xbody(1) + stall(1) = 2,
 * so it is NOT a 1-ADD stall example, while toe stall (a single same-side stall)
 * stays 1. The authoritative operational notation for the two atoms carries
 * scoring brackets that reconcile with those ADD values.
 */
import { describe, it, expect } from 'vitest';
import { countScoringBrackets } from '../../src/lib/freestyleNotation';
import { committedNotation } from '../fixtures/committedNotation';
import { FREESTYLE_ADD_ANALYSIS_CONTENT } from '../../src/content/freestyleAddAnalysisContent';

describe('clipper-stall vs toe-stall ADD in the ADD-analysis content', () => {
  const stallComponent = FREESTYLE_ADD_ANALYSIS_CONTENT.componentClasses.find(c =>
    c.componentClass.startsWith('Stall:'),
  )!;
  const toeExample = FREESTYLE_ADD_ANALYSIS_CONTENT.workedExamples.find(w =>
    w.trickSlug === 'toe_stall',
  )!;

  it('does not list clipper-stall as a 1-ADD stall example', () => {
    expect(stallComponent.example).not.toMatch(/clipper-stall/);
  });

  // Defect caught: the worked example states a toe-stall total the committed
  // notation does not score.
  it('states the toe-stall total its committed notation scores', () => {
    const notation = committedNotation('toe_stall');
    expect(notation, 'toe stall committed notation').toBeDefined();
    expect(toeExample.addLabel).toBe(`${countScoringBrackets(notation!)} ADD`);
  });
});

describe('authoritative stall op-notation reconciles bracket count with ADD', () => {
  it('toe stall is one scoring bracket (1 ADD)', () => {
    expect(countScoringBrackets('SET > SAME TOE [DEL]')).toBe(1);
  });
  it('clipper stall is two scoring brackets (2 ADD)', () => {
    expect(countScoringBrackets('SET > OP CLIP [XBD] [DEL]')).toBe(2);
  });
});
