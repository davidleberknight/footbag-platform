/**
 * symbolicModifierEducation.ts
 *
 * Hand-authored educational pages for modifier-family teaching surfaces.
 *
 * Design philosophy:
 *   - These are TEACHING SURFACES, not symbolic report generators.
 *   - Lead with the body and the mechanics; the cohort of tricks is evidence,
 *     not the primary content.
 *   - Coach-like, embodied prose — not engineering-manual.
 *   - "The same idea on other bases" framing for cross-base reach.
 *   - Single template + per-modifier authored content object.
 *
 * Adding new modifiers: register an object in MODIFIER_PAGE_CONTENT.
 *
 * Definition authority: a core operator's "What it is" line is its definition in
 * the freestyle_operators table, read when the page is built, never authored
 * here. Everything pedagogical on these pages (subtitle,
 * how it changes the base trick, progression, examples, related concepts)
 * stays authored locally.
 */
import { trickDisplayName } from '../lib/trickDisplayName';
import type { FreestyleTrickRow } from '../db/db';
import { conceptsHrefForTerm } from './conceptsAnchors';
import { coreOperatorDefinition } from './freestyleOperatorRegistry';

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export interface ModifierProgressionStep {
  slug:           string;
  modifierAdded:  string;   // e.g., "anchor", "+ spinning", "+ symposium"
  rationale:      string;   // educational; coach-like
}

export interface ModifierCrossBaseExample {
  slug:           string;   // resolved against dict
  baseLabel:      string;   // e.g., "on osis base", "on torque base"
}

export interface ModifierRelatedModifier {
  name:           string;   // e.g., "gyro"
  prose:          string;   // 1-sentence relationship description
}

// Per-modifier authored content (input shape; static).
//
// Pages use the concept-first frozen template: the page teaches the concept
// through a few short sections (Definition / How it changes the base trick /
// Progression / Representative examples / Related concepts). Foundational operators leave
// `definition` unset and take their canonical definition line from the operator
// reference at build time.
export interface ModifierEducationInput {
  slug:                 string;     // modifier slug; matches route param
  displayName:          string;     // e.g., "Spinning"
  pageTitle:            string;
  pageSubtitle:         string;     // the page's search description; not rendered on the page
  // ── Concept-first frozen template (the standard for operator pages) ──
  // What it is. Core operators leave this unset: their definition comes from
  // the operators table when the page is built. A local value is only for
  // modifiers that are not core operators.
  definition?:          string;
  howItChangesBase?:    string;     // How <Operator> changes the base trick (operator-first; modifies, never replaces)
  // ── Shared ──
  // Section 4: Progression chain (3-5 steps; first is anchor base)
  progression: {
    anchorBaseLabel:    string;   // e.g., "on whirl"
    steps:              ModifierProgressionStep[];
  };
  // Section 5: "The same idea on other bases" (3-6 cross-base examples)
  crossBase: {
    framingLine:        string;   // 1 sentence framing
    examples:           ModifierCrossBaseExample[];
  };
  // Section 6: Related modifiers (2-4)
  relatedModifiers:     ModifierRelatedModifier[];
}

// Per-modifier output shape (dict-row-resolved view-model).
export interface ModifierProgressionStepResolved extends ModifierProgressionStep {
  canonicalName: string;
  adds:          string | null;
  detailHref:    string;
  stepNumber:    number;
  isPilot:       boolean;
}

export interface ModifierCrossBaseExampleResolved extends ModifierCrossBaseExample {
  canonicalName: string;
  adds:          string | null;
  detailHref:    string;
  isPilot:       boolean;
}

export interface ModifierFamilyPageContent {
  slug:                 string;
  displayName:          string;
  pageTitle:            string;
  pageSubtitle:         string;
  // Concept-first frozen template (present when the page is on the standard).
  definition?:          string;
  howItChangesBase?:    string;
  progression: {
    anchorBaseLabel: string;
    steps:           ModifierProgressionStepResolved[];
  };
  crossBase: {
    framingLine: string;
    examples:    ModifierCrossBaseExampleResolved[];
  };
  relatedModifiers:     ModifierRelatedModifier[];
  conceptsHref:         string;
  layerSource:          'observational';
  /** Operator -> base-atom cross-link (spinning -> spin); null when none. Set by
   *  the freestyle service, which owns the atom<->operator map. */
  baseAtom:             { label: string; href: string } | null;
}

// ─────────────────────────────────────────────────────────────────────────
// Authored content — SPINNING (the only modifier authored so far)
// ─────────────────────────────────────────────────────────────────────────

const SPINNING_CONTENT: ModifierEducationInput = {
  slug:        'spinning',
  displayName: 'Spinning',
  pageTitle:   'Spinning',
  pageSubtitle: 'A body-rotation operator: a full-body rotation carried through the middle of the trick, with the underlying trick unchanged.',
  howItChangesBase:
    'A Whirl becomes a Spinning Whirl and a Mirage a Spinning Mirage; the same works on Osis, Torque and many other tricks. The spin adds no dexterity, so the trick\'s dex count stays the same.',
  progression: {
    anchorBaseLabel: 'on Whirl',
    steps: [
      {
        slug:          'whirl',
        modifierAdded: 'anchor (no Spinning yet)',
        rationale:
          'The rotational Whirl dex on its own, with the body not yet turning. Spinning will carry the body through this same dex.',
      },
      {
        slug:          'spinning_whirl',
        modifierAdded: '+ Spinning',
        rationale:
          'The full-body rotation added to the Whirl. The Whirl dex is unchanged; the body now turns through it. The clearest single case for the operator.',
      },
      {
        slug:          'spinning_symposium_whirl',
        modifierAdded: '+ Symposium',
        rationale:
          'Spinning combined with a no-plant discipline: the body rotates while the support leg stays off the ground through the dex.',
      },
      {
        slug:          'montage',
        modifierAdded: '+ Ducking + Paradox (Montage)',
        rationale:
          'Spinning stacked with three other body operators (Ducking, Paradox, and Symposium) on a Whirl. The rotation is still the same component added at the second step.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'These examples illustrate how the same rotational operator composes across different trick families.',
    examples: [
      {
        slug:      'spinning_mirage',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'spinning_whirl',
        baseLabel: 'Whirl family',
      },
      {
        slug:      'spinning_drifter',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'spinning_symposium_whirl',
        baseLabel: 'Multiple operators',
      },
      {
        slug:      'montage',
        baseLabel: 'Advanced composition',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'gyro',
      prose: 'About a half turn of the whole body, where Spinning is a full turn.',
    },
    {
      name:  'Inspinning',
      prose: 'The same full turn with your chest passing the bag first.',
    },
    {
      name:  'paradox',
      prose: 'The hips pivot so the body switches sides around a dexterity, rather than the whole body turning. It can be combined with Spinning.',
    },
    {
      name:  'Symposium',
      prose: 'The support leg stays off the ground until the dexterity is complete. It can be combined with Spinning, as in Montage.',
    },
    {
      name:  'Ducking',
      prose: 'Your head dips so the bag passes around your neck. It can be combined with Spinning, as in Montage.',
    },
    {
      name:  'whirling',
      prose: 'A set in which a leg circles the bag in a Whirl as it rises. The leg does the circling, where Spinning turns the whole body.',
    },
    {
      name:  'swirling',
      prose: 'A set in which the setting foot swirls the bag, circling it across the body. The leg does the circling, where Spinning turns the whole body.',
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — PARADOX
// ─────────────────────────────────────────────────────────────────────────

const PARADOX_CONTENT: ModifierEducationInput = {
  slug:        'paradox',
  displayName: 'Paradox',
  pageTitle:   'Paradox',
  pageSubtitle: 'An operator that changes the relationship between the body, the support leg, and the dexterity.',
  howItChangesBase:
    'A Mirage becomes a Paradox Mirage and a Whirl a Paradox Whirl; the same works on Torque, Blender and other tricks. The dex still happens once, so the dex count stays the same.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:          'mirage',
        modifierAdded: 'anchor (no Paradox yet)',
        rationale:
          'The Mirage dex on its own, with the body staying on its starting side. Paradox will switch the body across this same dex.',
      },
      {
        slug:          'paradox_mirage',
        modifierAdded: '+ Paradox',
        rationale:
          'The cleanest case: the same mirage dex with the side-switch added. A low-ADD compound (3) where the relationship is at its most visible.',
      },
      {
        slug:          'paradox_whirl',
        modifierAdded: '+ Paradox on a rotational base',
        rationale:
          'The same relationship on a Whirl, showing that the side-switch holds on a rotational dex as readily as on a hippy one.',
      },
      {
        slug:          'paradox_symposium_whirl',
        modifierAdded: '+ Symposium (the PS stack)',
        rationale:
          'Paradox combined with a second operator. The body switches sides while the support leg stays off the ground; this is the PS stack.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'The same side-switch relationship, applied different ways. These show that Paradox transforms a base rather than belonging to one family.',
    examples: [
      {
        slug:      'paradox_mirage',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'paradox_whirl',
        baseLabel: 'Whirl family',
      },
      {
        slug:      'paradox_drifter',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'paradox_symposium_whirl',
        baseLabel: 'Multiple operators',
      },
      {
        slug:      'food_processor',
        baseLabel: 'Advanced composition',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'symposium',
      prose: 'The support leg stays off the ground until the dexterity is complete. Players call the pair PS, Paradox Symposium.',
    },
    {
      name:  'Atomic',
      prose: 'A set that adds 1 ADD. It can be combined with Paradox like any modifier, but the two together are not Nuclear.',
    },
    {
      name:  'miraging',
      prose: 'A plain description of a Mirage movement, not a set and not a scored modifier. Paradox can be added to Mirage-family tricks such as Mirage and Drifter.',
    },
    {
      name:  'nuclear',
      prose: 'A set that adds 2 ADD: one for its dexterity and one for the paradox on that same dexterity.',
    },
    {
      name:  'x-dex',
      prose: 'A separate +1 for an extra dexterity, scored wherever the notation marks a dexterity [XDEX]. A paradox dexterity never carries it.',
    },
    {
      name:  'cross-body traversal',
      prose: 'The notation\'s [XBD] marks the working foot reaching across to work the bag behind the other leg, whichever foot it is. It describes where the foot works, not the hips\' pivot that paradox adds.',
    },
    {
      name:  'whirl',
      prose: 'Paradox Whirl adds a paradox to the Whirl\'s circling dexterity.',
    },
    {
      name:  'Mirage',
      prose: 'A simple example of Paradox: Paradox Mirage adds it to a single dexterity.',
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — DUCKING
// ─────────────────────────────────────────────────────────────────────────

const DUCKING_CONTENT: ModifierEducationInput = {
  slug:        'ducking',
  displayName: 'Ducking',
  pageTitle:   'Ducking',
  pageSubtitle: 'A body operator: the player passes beneath the bag, changing the bag\'s path relative to the body, while the underlying trick is unchanged.',
  howItChangesBase:
    'A Whirl becomes a Ducking Whirl and a Mirage a Ducking Mirage; the same works on Butterfly, Osis and many other tricks. The duck adds no dexterity, so the dex count stays the same.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:          'butterfly',
        modifierAdded: 'anchor (no Ducking yet)',
        rationale:
          'The Butterfly dex on its own, with the player not yet ducking. Ducking will add the body movement around this same dex.',
      },
      {
        slug:          'ducking_butterfly',
        modifierAdded: '+ Ducking',
        rationale:
          'The duck added to the Butterfly. The wing motion is unchanged; the player now passes beneath the bag during it. The clearest single case for the operator.',
      },
      {
        slug:          'ducking_whirl',
        modifierAdded: '+ Ducking on a rotational base',
        rationale:
          'The same duck on a Whirl, showing it composes onto a rotational base as readily as onto a wing motion.',
      },
      {
        slug:          'phoenix',
        modifierAdded: '+ Pixie (the Pixie Ducking Butterfly stack)',
        rationale:
          'Phoenix is the technical reading Pixie Ducking Butterfly: a Pixie set in front of the same duck. Folk single-token names often carry Ducking inside them.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'These examples illustrate how the same Ducking operator composes across different trick families, including a folk Alpine naming pattern.',
    examples: [
      {
        slug:      'ducking_mirage',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'ducking_whirl',
        baseLabel: 'Whirl family',
      },
      {
        slug:      'ducking_drifter',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'mind_bender',
        baseLabel: 'Multiple operators',
      },
      {
        slug:      'gyro_ducking_symposium_torque',
        baseLabel: 'Alpine pattern (folk naming)',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'diving',
      prose: 'The sister body operator: the bag crosses over the opposite side of the neck and comes back down on the side it started from.',
    },
    {
      name:  'zulu',
      prose: 'A ducking set in which the bag passes over the side of your neck opposite the set, then comes down across your body on the side opposite the set.',
    },
    {
      name:  'weaving',
      prose: 'A ducking set in which the bag is caught on the same foot that set it.',
    },
    {
      name:  'alpine',
      prose: 'A player name for a trick split into a rising half and a falling half by a duck or a dive, not a modifier of its own. The modifier inside is still ducking or diving.',
    },
    {
      name:  'spinning',
      prose: 'A full turn of the whole body rather than a duck. It can be combined with Ducking, as in Montage.',
    },
    {
      name:  'paradox',
      prose: 'The hips pivot so the body switches sides around a dexterity. It can be combined with Ducking.',
    },
    {
      name:  'Symposium',
      prose: 'The support leg stays off the ground until the dexterity is complete. It can be combined with Ducking.',
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — SYMPOSIUM (synthesized from the no-plant doctrine,
// the documented execution, the rooted/antisymposium inverse, and the PS
// stack; example slugs are active canonical rows)
// ─────────────────────────────────────────────────────────────────────────
const SYMPOSIUM_CONTENT: ModifierEducationInput = {
  slug:        'symposium',
  displayName: 'Symposium',
  pageTitle:   'Symposium',
  pageSubtitle: 'A no-plant discipline: the support leg stays off the ground through the dexterity.',
  howItChangesBase:
    'A Mirage becomes a Symposium Mirage and a Whirl a Symposium Whirl; it works on almost any trick. It adds no dexterity, so the dex count stays the same. If the support foot plants during the dex, that dex is no longer symposium.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:          'mirage',
        modifierAdded: 'anchor (no Symposium yet)',
        rationale:
          'The in-to-out hippy dex on its own, planted normally. Symposium will hold the support leg off the ground through this same dex.',
      },
      {
        slug:          'symposium_mirage',
        modifierAdded: '+ Symposium',
        rationale:
          'The same mirage dex performed with no plant: symposium in isolation, on a low-ADD base (3) where the constraint is easiest to read.',
      },
      {
        slug:          'symposium_whirl',
        modifierAdded: '+ Symposium on a rotational base',
        rationale:
          'The same no-plant discipline carried through a Whirl, showing that it holds on a rotational dex as readily as on a hippy one.',
      },
      {
        slug:          'paradox_symposium_whirl',
        modifierAdded: '+ Paradox (the PS stack)',
        rationale:
          'Symposium combined with a second operator. Paradox switches sides between the dexes while Symposium keeps the support leg up throughout; this is the PS stack.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'The same no-plant constraint, used different ways. These show that Symposium is compositional rather than tied to one shape.',
    examples: [
      {
        slug:      'symposium_mirage',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'symposium_whirl',
        baseLabel: 'Whirl family',
      },
      {
        slug:      'symposium_torque',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'symposium_eggbeater',
        baseLabel: 'Double dex',
      },
      {
        slug:      'witchdoctor',
        baseLabel: 'Multiple operators',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'paradox',
      prose: 'The hips pivot so the body switches sides around a dexterity. Players call the pair PS, Paradox Symposium.',
    },
    {
      name:  'rooted',
      prose: 'The opposite of Symposium: the setting foot plants and the other leg stays off the ground.',
    },
    {
      name:  'spinning',
      prose: 'A full turn of the whole body, not a rule about planting. The two can be combined.',
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — GYRO (a closely related rotational operator alongside
// spinning and inspinning; a half turn where spinning is a full one; folk-aliased as mobius
// on torque; example slugs are active canonical rows)
// ─────────────────────────────────────────────────────────────────────────
const GYRO_CONTENT: ModifierEducationInput = {
  slug:        'gyro',
  displayName: 'Gyro',
  pageTitle:   'Gyro',
  pageSubtitle: 'A rotational operator that changes the body\'s orientation during a trick, while the underlying dexterity stays the same.',
  howItChangesBase:
    'A Torque becomes a Gyro Torque, the trick known as Mobius, and a Mirage a Gyro Mirage; the same works on Whirl, Osis and other tricks. The turn adds no dexterity, so the dex count stays the same.',
  progression: {
    anchorBaseLabel: 'on Whirl',
    steps: [
      {
        slug:          'whirl',
        modifierAdded: 'anchor (no Gyro yet)',
        rationale:
          'The rotational Whirl dex on its own, with the body not yet turning. Gyro will carry the body through a half turn around this same dex.',
      },
      {
        slug:          'gyro_whirl',
        modifierAdded: '+ Gyro',
        rationale:
          'The half rotation added to the Whirl. The Whirl dex is unchanged; the body now half-turns through it. The clearest single case for the operator.',
      },
      {
        slug:          'gyro_symposium_whirl',
        modifierAdded: '+ Symposium',
        rationale:
          'Gyro combined with a no-plant discipline: the body half-turns while the support leg stays off the ground through the dex.',
      },
      {
        slug:          'gyro_ducking_symposium_torque',
        modifierAdded: '+ Ducking (deepest stack)',
        rationale:
          'Gyro stacked with Ducking and Symposium, a deep Gyro compound (known by the folk name Alpine Big Apple). The half rotation is still the same component added at the second step.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'These examples illustrate how the same Gyro operator composes across different trick families.',
    examples: [
      {
        slug:      'gyro_mirage',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'gyro_whirl',
        baseLabel: 'Whirl family',
      },
      {
        slug:      'mantis',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'gyro_symposium_mirage',
        baseLabel: 'Multiple operators',
      },
      {
        slug:      'mobius',
        baseLabel: 'Recognizable named trick',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'spinning',
      prose: 'A full turn of the whole body, where Gyro is about a half turn.',
    },
    {
      name:  'Inspinning',
      prose: 'A full turn with your chest passing the bag first, where Gyro is about a half turn.',
    },
    {
      name:  'paradox',
      prose: 'The hips pivot so the body switches sides around a dexterity, rather than the body turning. It can be combined with Gyro.',
    },
    {
      name:  'Symposium',
      prose: 'The support leg stays off the ground until the dexterity is complete. It can be combined with Gyro.',
    },
    {
      name:  'Ducking',
      prose: 'Your head dips so the bag passes around your neck. It can be combined with Gyro.',
    },
    {
      name:  'whirling',
      prose: 'A set in which a leg circles the bag in a Whirl as it rises. The leg does the circling, where Gyro turns the whole body about half way.',
    },
    {
      name:  'swirling',
      prose: 'A set in which the setting foot swirls the bag, circling it across the body. The leg does the circling, where Gyro turns the whole body about half way.',
    },
  ],
};

// Diving is Ducking's sister operator: same body-operator structure, same
// composition with the dex families, written DIVE [BOD] where a duck is
// DUCK [BOD]. The pages are authored as complements, parallel everywhere
// except the single defining distinction (in a duck the bag passes around the
// neck; in a dive it crosses over the opposite side of the neck and comes back
// down on the side it started from).
const DIVING_CONTENT: ModifierEducationInput = {
  slug:        'diving',
  displayName: 'Diving',
  pageTitle:   'Diving',
  pageSubtitle: 'A body operator: the bag passes over the opposite side of the neck and comes back down on the side it started from, while the underlying trick is unchanged.',
  howItChangesBase:
    'A Whirl becomes a Diving Whirl and a Mirage a Diving Mirage; the same works on Butterfly, Osis and many other tricks. The dive adds no dexterity, so the dex count stays the same.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:          'butterfly',
        modifierAdded: 'anchor (no Diving yet)',
        rationale:
          'The Butterfly dex on its own, with no dive yet. Diving will add the body movement around this same dex.',
      },
      {
        slug:          'diving_butterfly',
        modifierAdded: '+ Diving',
        rationale:
          'The dive added to the Butterfly. The wing motion is unchanged; the bag now passes over the opposite side of the neck and back during it. The clearest single case for the operator.',
      },
      {
        slug:          'diving_whirl',
        modifierAdded: '+ Diving on a rotational base',
        rationale:
          'The same dive on a Whirl, showing it composes onto a rotational base as readily as onto a wing motion.',
      },
      {
        slug:          'darkwalk',
        modifierAdded: '+ Pixie (the Pixie Diving Butterfly stack)',
        rationale:
          'Darkwalk is the technical reading Pixie Diving Butterfly: a Pixie set in front of the same dive. Folk single-token names often carry Diving inside them.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'These examples illustrate how the same Diving operator composes across different trick families, including a folk Alpine naming pattern.',
    examples: [
      {
        slug:      'diving_mirage',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'diving_whirl',
        baseLabel: 'Whirl family',
      },
      {
        slug:      'diving_drifter',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'stepping_diving_mirage',
        baseLabel: 'Multiple operators',
      },
      {
        slug:      'tapping_diving_mirage',
        baseLabel: 'Alpine pattern (folk naming)',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'ducking',
      prose: 'The sister body operator: in a duck the bag passes around the neck, while in a dive it crosses over the opposite side of the neck and comes back down on the side it started from. The notation writes one DUCK and the other DIVE.',
    },
    {
      name:  'zulu',
      prose: 'A ducking set: the bag passes over the side of your neck opposite the set, with a duck rather than a dive.',
    },
    {
      name:  'weaving',
      prose: 'A ducking set in which the bag is caught on the same foot that set it.',
    },
    {
      name:  'alpine',
      prose: 'A player name for a trick split into a rising half and a falling half by a duck or a dive, not a modifier of its own. The modifier inside is still ducking or diving.',
    },
    {
      name:  'spinning',
      prose: 'A full turn of the whole body rather than a dive. It can be combined with Diving.',
    },
    {
      name:  'paradox',
      prose: 'The hips pivot so the body switches sides around a dexterity. It can be combined with Diving.',
    },
    {
      name:  'Symposium',
      prose: 'The support leg stays off the ground until the dexterity is complete. It can be combined with Diving.',
    },
  ],
};

// Tapping is canonically a +1 modifier on the midtime-body axis: the operator
// index classifies it that way intentionally, and the ADD-math derives it as a
// modifier bonus (tapping(+1) + base), the same pattern as the other body-axis
// modifiers. Its mechanic is an outward circle with the opposite foot off a toe
// set, which the notation writes as a leading dex (TOE > OP OUT [DEX]), scored
// as a +1 modifier rather than as a dex of the base trick. Its
// set entry is Holden-only ("Atomic same-side"), kept as a historical
// cross-reference, not its identity.
const TAPPING_CONTENT: ModifierEducationInput = {
  slug:        'tapping',
  displayName: 'Tapping',
  pageTitle:   'Tapping',
  pageSubtitle: 'A +1 modifier that adds a quick tap ahead of the base trick, leaving the underlying trick recognizable.',
  howItChangesBase:
    'A Whirl becomes a Tapping Whirl and a Butterfly a Tapping Butterfly, the trick known as Tapdown; the same works on clipper, Drifter and other tricks.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:          'butterfly',
        modifierAdded: 'anchor (no Tapping yet)',
        rationale:
          'The Butterfly dex on its own, with no tap ahead of it. Tapping will prepend a quick dexterity tap before this same dex.',
      },
      {
        slug:          'tapping_butterfly',
        modifierAdded: '+ Tapping',
        rationale:
          'The tap added ahead of the Butterfly. The wing motion is unchanged; a quick toe-set dex now precedes it. The clearest single case for the operator.',
      },
      {
        slug:          'tapping_whirl',
        modifierAdded: '+ Tapping on a rotational base',
        rationale:
          'The same tap ahead of a Whirl, showing it prepends onto a rotational base as readily as onto a wing motion.',
      },
      {
        slug:          'tapping_double_leg_over',
        modifierAdded: '+ Tapping on a longer base',
        rationale:
          'The tap ahead of a Double Leg-Over, showing it composes onto a longer dex chain while the base stays recognizable.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'These examples illustrate how the same Tapping operator prepends its tap across different trick families.',
    examples: [
      {
        slug:      'tap',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'tapping_whirl',
        baseLabel: 'Whirl family',
      },
      {
        slug:      'tapping_clipper',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'tapping_legover',
        baseLabel: 'Leg-over family',
      },
      {
        slug:      'tapping_drifter',
        baseLabel: 'Longer compound',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'ducking',
      prose: 'Another +1 modifier, like Tapping, but your head dips so the bag passes around your neck instead of a tap.',
    },
    {
      name:  'diving',
      prose: 'Another +1 modifier, like tapping, but the bag passes over the opposite side of your neck instead of a tap.',
    },
    {
      name:  'slapping',
      prose: 'A short toe-set sibling of Tapping in the same family; its circle goes from inside to outside, where Tapping\'s goes from outside to inside.',
    },
    {
      name:  'quantum',
      prose: 'A toe set like Tapping\'s, in which the other foot circles the bag from inside to outside and the trick finishes on the other side.',
    },
    {
      name:  'Atomic',
      prose: 'The historical move-set list treats the Tapping set as Atomic finishing on the same side. That is another reading, not what Tapping is here.',
    },
    {
      name:  'stepping',
      prose: 'A set, by contrast: Stepping changes how the trick opens, where Tapping adds a tap before the trick.',
    },
  ],
};

const INSPINNING_CONTENT: ModifierEducationInput = {
  slug:        'inspinning',
  displayName: 'Inspinning',
  pageTitle:   'Inspinning',
  pageSubtitle: 'A rotational operator: a full-body rotation in the forward direction, the chest passing the bag first, with the underlying dexterity unchanged.',
  definition:
    'Inspinning is a body-rotation operator: a full-body rotation in the forward direction, where the chest passes the bag first, carried through the dexterity while the dexterity itself is unchanged. It is the opposite direction from spinning, whose default rotation passes the back first. Inspinning, spinning, and gyro are closely related rotational operators that all contribute the same rotational body event, SPIN [BOD], and differ in direction and orientation. It is a +1 body modifier.',
  howItChangesBase:
    'A Mirage becomes an Inspinning Mirage and a Butterfly an Inspinning Butterfly; the same works on Osis, Legover and other tricks. The turn adds no dexterity, so the dex count stays the same.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:          'mirage',
        modifierAdded: 'anchor (no Inspinning yet)',
        rationale:
          'The Mirage dex on its own, with the body not yet turning. Inspinning will carry the body through a forward rotation around this same dex.',
      },
      {
        slug:          'inspinning_mirage',
        modifierAdded: '+ Inspinning',
        rationale:
          'The forward rotation added to the Mirage. The Mirage dex is unchanged; the body now turns the other way around it. The clearest single case for the operator.',
      },
      {
        slug:          'inspinning_butterfly',
        modifierAdded: '+ Inspinning on a wing base',
        rationale:
          'The same forward rotation on a Butterfly, showing it composes onto a wing motion as readily as onto a basic dex.',
      },
      {
        slug:          'inspinning_paradox_mirage',
        modifierAdded: '+ Paradox (multiple operators)',
        rationale:
          'Inspinning combined with a Paradox side-switch on a Mirage: the forward rotation and the side-switch run together in different body regions.',
      },
    ],
  },
  crossBase: {
    framingLine:
      'These examples illustrate how the same Inspinning operator composes across different trick families.',
    examples: [
      {
        slug:      'inspinning_mirage',
        baseLabel: 'Basic dex',
      },
      {
        slug:      'inspinning_clipper',
        baseLabel: 'Cross-body',
      },
      {
        slug:      'inspinning_legover',
        baseLabel: 'Leg-over family',
      },
      {
        slug:      'inspinning_butterfly',
        baseLabel: 'Wing motion',
      },
      {
        slug:      'inspinning_paradox_mirage',
        baseLabel: 'Multiple operators',
      },
    ],
  },
  relatedModifiers: [
    {
      name:  'spinning',
      prose: 'The same full turn with your back passing the bag first.',
    },
    {
      name:  'gyro',
      prose: 'About a half turn of the whole body, where Inspinning is a full turn.',
    },
    {
      name:  'paradox',
      prose: 'The hips pivot so the body switches sides around a dexterity, rather than the body turning. It can be combined with Inspinning.',
    },
    {
      name:  'Symposium',
      prose: 'The support leg stays off the ground until the dexterity is complete. It can be combined with Inspinning.',
    },
    {
      name:  'Ducking',
      prose: 'Your head dips so the bag passes around your neck. It can be combined with Inspinning.',
    },
    {
      name:  'whirling',
      prose: 'A set in which a leg circles the bag in a Whirl as it rises. The leg does the circling, where Inspinning turns the whole body.',
    },
    {
      name:  'swirling',
      prose: 'A set in which the setting foot swirls the bag, circling it across the body. The leg does the circling, where Inspinning turns the whole body.',
    },
  ],
};

// Registry — modifier-family pedagogy pages.
const MODIFIER_PAGE_CONTENT: Record<string, ModifierEducationInput> = {
  spinning:   SPINNING_CONTENT,
  paradox:    PARADOX_CONTENT,
  ducking:    DUCKING_CONTENT,
  diving:     DIVING_CONTENT,
  symposium:  SYMPOSIUM_CONTENT,
  gyro:       GYRO_CONTENT,
  tapping:    TAPPING_CONTENT,
  inspinning: INSPINNING_CONTENT,
};

// ─────────────────────────────────────────────────────────────────────────
// Public surface
// ─────────────────────────────────────────────────────────────────────────

/**
 * Returns true when a modifier-family page exists for the given slug.
 */
export function hasModifierFamilyPage(slug: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODIFIER_PAGE_CONTENT, slug);
}

/**
 * Build the modifier-family page content for a given slug. Resolves dict
 * rows for every progression step + cross-base example. Returns null when
 * the slug has no authored content.
 */
export function buildModifierFamilyPage(
  slug: string,
  allDictRows: readonly FreestyleTrickRow[],
): ModifierFamilyPageContent | null {
  const input = MODIFIER_PAGE_CONTENT[slug];
  if (!input) return null;

  const dictBySlug = new Map<string, FreestyleTrickRow>();
  for (const row of allDictRows) dictBySlug.set(row.slug, row);

  // Resolve progression steps
  const resolvedSteps: ModifierProgressionStepResolved[] = input.progression.steps.map((step, idx) => {
    const row = dictBySlug.get(step.slug);
    return {
      ...step,
      canonicalName: trickDisplayName(row?.canonical_name ?? step.slug),
      adds:          row?.adds ?? null,
      detailHref:    `/freestyle/tricks/${step.slug}`,
      stepNumber:    idx + 1,
      isPilot:       !!row,   // the step is a dictionary row, so its name links to the trick's page
    };
  });

  // Resolve cross-base examples
  const resolvedCrossBase: ModifierCrossBaseExampleResolved[] = input.crossBase.examples.map(ex => {
    const row = dictBySlug.get(ex.slug);
    return {
      ...ex,
      canonicalName: trickDisplayName(row?.canonical_name ?? ex.slug),
      adds:          row?.adds ?? null,
      detailHref:    `/freestyle/tricks/${ex.slug}`,
      isPilot:       !!row,
    };
  });

  return {
    slug:               input.slug,
    displayName:        input.displayName,
    pageTitle:          input.pageTitle,
    pageSubtitle:       input.pageSubtitle,
    // A core operator's definition wins; a local value only covers modifiers
    // that are not core operators.
    definition:         coreOperatorDefinition(input.slug) ?? input.definition,
    howItChangesBase:   input.howItChangesBase,
    progression: {
      anchorBaseLabel: input.progression.anchorBaseLabel,
      steps:           resolvedSteps,
    },
    crossBase: {
      framingLine: input.crossBase.framingLine,
      examples:    resolvedCrossBase,
    },
    relatedModifiers: input.relatedModifiers,
    conceptsHref:     conceptsHrefForTerm(input.slug),
    layerSource:      'observational',
    // Defaulted null here; the freestyle service overrides with the operator's
    // base-atom cross-link (it owns the atom<->operator map).
    baseAtom:         null,
  };
}
