/**
 * conceptsAnchors.ts
 *
 * Single source of truth for deep-link URLs, and the labels naming where they land,
 * from the modifier teaching pages into
 * Freestyle Concepts (/freestyle/concepts). The A–Z Glossary at
 * /freestyle/glossary holds only short definitions and is not a deep-link target
 * for these callers.
 *
 * Every link lands on an element the page renders: an id="term-{slug}" anchor for
 * a foundational move or the clipper surface, the How Modifiers Work section
 * for a modifier, the Timing and Sets section for a launch set, or the Jobs
 * notation subsection. Unknown terms fall back to the bare Concepts URL
 * (fail-graceful).
 *
 * Observational-layer separation: this module produces deep-link URLs only.
 * No DB reads, no canonical mutation. Pure function.
 */

const CONCEPTS_PATH = '/freestyle/concepts';

// Foundational moves and the clipper surface, each anchored by its own
// id="term-{slug}" on the page.
const FOUNDATIONAL_TRICK_TERMS: ReadonlySet<string> = new Set([
  'clipper',
  'mirage',
  'legover',
  'pickup',
  'illusion',
  'whirl',
  'butterfly',
  'swirl',
  'osis',
  'around_the_world',
  'orbit',
]);

// A foundational term whose rendered anchor slug differs from its display form.
// The foundational-moves list anchors each move by its underscore slug
// (id="term-around_the_world"), but callers may pass the spaced or hyphenated
// display name.
const FOUNDATIONAL_ANCHOR_SLUG_OVERRIDES: ReadonlyMap<string, string> = new Map([
  ['around-the-world', 'around_the_world'],
  ['around the world', 'around_the_world'],
  ['around_the_world', 'around_the_world'],
]);

// Modifiers, explained together in the How Modifiers Work section.
const MODIFIER_TERMS: ReadonlySet<string> = new Set([
  'stepping',
  'paradox',
  'spinning',
  'ducking',
  'symposium',
  'cross-body',
]);

// Launch sets, explained in the Timing and Sets section.
const SET_TERMS: ReadonlySet<string> = new Set([
  'pixie',
  'fairy',
]);

const REFERENCE_SECTION_ANCHORS: ReadonlyMap<string, string> = new Map([
  ['jobs-notation', 'jobs-notation'],
  ['job-notation', 'jobs-notation'],
  ['job notation', 'jobs-notation'],
  ['jobs notation', 'jobs-notation'],
]);

const CONCEPTS_NAME = 'Freestyle Concepts';

/** A deep link into Freestyle Concepts: where it lands and the label naming that place. */
export interface ConceptsLink {
  href:  string;
  label: string;
}

/**
 * Map a term to its deep link on /freestyle/concepts, the label and the anchor
 * decided together so a label never names a section the link does not open.
 *
 * Falls back to the top of the Concepts page when no anchor exists for the term.
 */
export function conceptsLinkForTerm(term: string): ConceptsLink {
  const normalized = term.trim().toLowerCase();
  const anchorOverride = FOUNDATIONAL_ANCHOR_SLUG_OVERRIDES.get(normalized);
  if (anchorOverride) {
    return { href: `${CONCEPTS_PATH}#term-${anchorOverride}`, label: `Around the World in ${CONCEPTS_NAME}` };
  }
  if (FOUNDATIONAL_TRICK_TERMS.has(normalized)) {
    const name = normalized.charAt(0).toUpperCase() + normalized.slice(1);
    return { href: `${CONCEPTS_PATH}#term-${normalized}`, label: `${name} in ${CONCEPTS_NAME}` };
  }
  if (MODIFIER_TERMS.has(normalized)) {
    return { href: `${CONCEPTS_PATH}#section-modifiers`, label: `How Modifiers Work in ${CONCEPTS_NAME}` };
  }
  if (SET_TERMS.has(normalized)) {
    return { href: `${CONCEPTS_PATH}#section-timing-sets`, label: `Timing and Sets in ${CONCEPTS_NAME}` };
  }
  const refAnchor = REFERENCE_SECTION_ANCHORS.get(normalized);
  if (refAnchor) return { href: `${CONCEPTS_PATH}#${refAnchor}`, label: `JOB Notation in ${CONCEPTS_NAME}` };
  return { href: CONCEPTS_PATH, label: CONCEPTS_NAME };
}

/**
 * Map a term to its deep-link URL on /freestyle/concepts.
 *
 * Falls back to the bare Concepts URL when no anchor exists for the term.
 */
export function conceptsHrefForTerm(term: string): string {
  return conceptsLinkForTerm(term).href;
}
