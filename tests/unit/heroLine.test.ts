/**
 * Which curator prose may stand as a page's one line under its title, and which
 * opens the body instead.
 */
import { describe, it, expect } from 'vitest';
import { fitsHeroLine } from '../../src/lib/heroLine';

describe('fitsHeroLine', () => {
  // Defect caught: a paragraph set in the hero, or a single sentence pushed
  // out of it. A figure with a decimal point is still one sentence.
  it('takes one sentence, whatever its length, and refuses two', () => {
    expect(fitsHeroLine('A 1.5 turn before the stall, with the hips switching sides.')).toBe(true);
    expect(fitsHeroLine('Spin once. Then stall.')).toBe(false);
  });

  // Defect caught: an empty line drawn under the title.
  it('has no line to show for missing or blank prose', () => {
    for (const blank of [null, undefined, '', '   ']) expect(fitsHeroLine(blank), String(blank)).toBe(false);
  });
});
