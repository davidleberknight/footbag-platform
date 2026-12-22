/**
 * BSOS and BSOR are one concept on this platform, and the glossary says why.
 *
 * The two abbreviations expand differently, to "both sides one string" and
 * "both sides one run". That looks like it could be two achievements of
 * different scope, and the outside compilation the equivalence came from flags
 * its own confidence in it as low.
 *
 * It is one concept here because players use the two interchangeably: the
 * community glossary the term comes from records BSOR as sometimes used in
 * place of BSOS. A run is one or more strings, so the expansions differ in
 * scope, and the entry says so in its own words rather than claiming the two
 * name the same sequence.
 *
 * That reasoning is the thing worth pinning. A separate BSOR entry would assert
 * a distinction in usage that players do not draw.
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
