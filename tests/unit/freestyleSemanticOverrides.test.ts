/**
 * Unit tests for the curator description overrides on trick-detail "About",
 * and the Illusioning set's pointer to the Atomic operator.
 */
import { describe, it, expect } from 'vitest';
import { COMPOUND_SEMANTIC_DESCRIPTIONS } from '../../freestyle/inputs/curator_content/freestyleSemanticOverridesData';
import { STAGED_SETS } from '../../freestyle/inputs/curator_content/freestyleSets';

const findCanonicalSetBySlug = (slug: string) => STAGED_SETS.find((s) => s.slug === slug) ?? null;

const getCompoundSemanticDescription = (slug: string): string | null =>
  COMPOUND_SEMANTIC_DESCRIPTIONS.get(slug) ?? null;

describe('dex-kick description overrides', () => {
  it('Around the World Kick does not claim to be the only 1-ADD dex trick', () => {
    const d = getCompoundSemanticDescription('around_the_world_kick') ?? '';
    expect(d).not.toMatch(/only documented/i);
  });
});

describe('Atomic and Illusioning are distinct (no merge)', () => {
  it('illusioning is not a canonical-set entry', () => {
    expect(findCanonicalSetBySlug('illusioning')).toBeNull();
  });

  it('the atomic entry does not link to miraging', () => {
    const atomic = findCanonicalSetBySlug('atomic');
    expect(atomic).not.toBeNull();
    const relatedSlugs = atomic!.relatedSets.map(s => s.slug);
    expect(relatedSlugs).not.toContain('miraging');
  });
});
