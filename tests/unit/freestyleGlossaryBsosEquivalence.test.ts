/**
 * BSOS and BSOR are one concept on this platform, and the glossary says why.
 *
 * The two abbreviations expand differently, to "both sides one string" and
 * "both sides one run". That looks like it could be two achievements of
 * different scope, and the outside compilation the equivalence came from flags
 * its own confidence in it as low.
 *
 * It is one concept here because of what this site's own vocabulary says: a run
 * is a continuous flow of linked tricks, and the run entry carries string as an
 * alias with no string entry of its own. Under those definitions the two expansions name the same
 * continuous sequence, so the two abbreviations describe the same achievement.
 *
 * That reasoning is the thing worth pinning. If the definition of a run ever
 * changed so that a string were a segment within one, the equivalence would stop
 * following and this entry would need reopening rather than quietly standing.
 */
import { describe, it, expect } from 'vitest';
import { STAGED_GLOSSARY_TERMS as GLOSSARY_TERMS } from '../../freestyle/inputs/curator_content/freestyleGlossaryTerms';

const bsos = GLOSSARY_TERMS.find(t => t.slug === 'bsos');

describe('BSOS and BSOR', () => {
  it('are one entry, not two concepts', () => {
    // No second entry of its own: a BSOR concept beside this one would be the
    // site asserting a distinction it does not hold.
    const rivals = GLOSSARY_TERMS.filter(t => t.term.toUpperCase() === 'BSOR');
    expect(rivals).toEqual([]);
  });

  it('explains the equivalence rather than asserting it', () => {
    // A definition saying only that the other abbreviation "means the same
    // thing" leaves a reader to take it on trust.
    expect(bsos, 'the BSOS entry').toBeDefined();
    expect(bsos!.definition).not.toMatch(/means the same thing/i);
  });
});

describe('the reason the equivalence holds', () => {
  it('string has no entry defining it as a smaller unit', () => {
    expect(GLOSSARY_TERMS.some(t => t.slug === 'string')).toBe(false);
  });
});
