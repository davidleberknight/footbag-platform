/**
 * freestyleCanonicalSets.ts
 * ==========================
 *
 * The parts of the Set Encyclopedia that are page prose or routing rather than set
 * data: the set groups a set is listed under, with each group's label and intro,
 * and the redirects for set slugs that are not sets. The sets themselves live in
 * the freestyle_sets table, read through the set registry and edited in the set
 * editor.
 *
 * Rules that always hold:
 *
 * - Surface mechanics (sole, cloud, head, etc.) are NOT sets.
 * - Component mechanics (ducking, diving, bare spinning/inspinning,
 *   gyro) are body modifiers, never sets.
 */

export type SetSubtype =
  | 'true-core'
  | 'composite-derived'
  | 'rotational'
  | 'whirl-swirl'
  | 'uns'
  | 'rooted-antisymposium';

// ─────────────────────────────────────────────────────────────────────
// Subtype display metadata
// ─────────────────────────────────────────────────────────────────────

export interface SubtypeSpec {
  key: SetSubtype;
  label: string;
  intro: string;
}

export const SET_SUBTYPE_SPECS: readonly SubtypeSpec[] = [
  {
    key:   'true-core',
    label: 'Core Sets',
    intro:
      'The basic sets: a toe or clipper set, and the simplest moves that start a trick ' +
      'from it. Most other sets build on these.',
  },
  {
    key:   'composite-derived',
    label: 'Combined Sets',
    intro:
      'Sets that put two or more moves together, such as two dexterities in a row, or ' +
      'that build on a core set.',
  },
  {
    key:   'rotational',
    label: 'Spinning Sets',
    intro:
      'Sets that include a full turn of the body. Most add a spin or inspin to another set, ' +
      'and each has its own name.',
  },
  {
    key:   'whirl-swirl',
    label: 'Whirl and Swirl Sets',
    intro:
      'Sets from a clipper in which a leg circles across the body, as in a Whirl or ' +
      'Swirl. Most are a Whirl or Reverse Whirl circle done as the set rises.',
  },
  {
    key:   'uns',
    label: 'Unusual-Surface Sets',
    intro:
      'These sets start from a pinch, a dragon or a frigidosis rather than a toe stall or ' +
      'clipper. The moves that follow work as in any other set.',
  },
  {
    key:   'rooted-antisymposium',
    label: 'Rooted Sets',
    intro: 'Sets made with the setting foot on the ground.',
  },
] as const;

/**
 * Sets whose stored formula is under review, keyed by slug to the aspect under
 * review. A listed set's page shows the same review notice a trick page shows
 * for that aspect, so a disputed formula never reads as an established
 * definition. Blurry is listed because its formula carries a second dexterity
 * that none of its tricks carries, while Blurry is ruled the stepping set with
 * a paradox on the trick's own first dexterity.
 */
export const SET_REVIEW_ASPECTS: Readonly<Record<string, 'notation'>> = {
  blurry: 'notation',
};
