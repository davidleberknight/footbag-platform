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
  pageSubtitle:         string;     // sits below the H1; one-line frame
  // Prominent working-model framing rendered under the subtitle. Set where the
  // operational reading is the encyclopedia's consistent model rather than
  // settled community consensus (paradox / cross-body).
  workingModelNote?:    string;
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
  workingModelNote?:    string;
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
    'Spinning transforms an existing base trick rather than introducing a new dexterity: a Whirl becomes a Spinning Whirl, a Mirage becomes a Spinning Mirage, and the same holds on Osis, Torque, and other bases. Spinning is applied to an existing trick: the base trick remains recognizable, while the added body rotation changes how that trick is executed. The rotation and the dexterity are independent structural events, so Spinning does not change the dex count, and it composes onto many different bases.',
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
      prose: 'A closely related rotational operator, with a different orientation. It records a rotational body event, like Spinning, not a dexterity.',
    },
    {
      name:  'inspinning',
      prose: 'A closely related rotational operator, in the opposite rotational direction (the chest passes the bag first). The same kind of body event as Spinning.',
    },
    {
      name:  'paradox',
      prose: 'A side-switch hip relationship rather than a whole-body turn; a different body region that often stacks with Spinning in multi-operator compounds.',
    },
    {
      name:  'symposium',
      prose: 'A no-plant leg discipline. Stacks with Spinning in higher-ADD compounds such as Montage.',
    },
    {
      name:  'ducking',
      prose: 'A head dip carried through the dex. Another body operator that stacks with Spinning, in a different body region.',
    },
    {
      name:  'whirling',
      prose: 'An uptime set system with a rotational character; a rotation in the set layer, distinct from Spinning\'s whole-body turn through the dex.',
    },
    {
      name:  'swirling',
      prose: 'A cross-body rotational dex system in the Whirl and Swirl family: rotation at the dex layer rather than the whole-body rotation that Spinning records.',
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
  workingModelNote:
    'The relationships described here are the working model this encyclopedia uses for consistent notation and indexing. Experienced players do not agree on every Paradox and cross-body case, and exceptions or alternate readings exist.',
  howItChangesBase:
    'Paradox transforms an existing base trick rather than introducing a new dexterity: a Mirage becomes a Paradox Mirage, a Whirl becomes a Paradox Whirl, and the same holds on Torque, Blender, and other bases. The dex still happens once; what changes is the side relationship the body holds around it. Paradox is applied to an existing trick: the base trick remains recognizable, and Paradox changes the relationship in which that trick is executed. Because it transforms a base rather than adding a contact, it does not change the dex count, and it composes onto many different bases.',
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
      prose: 'The +1 body modifier Paradox most often stacks with; the pair is the shorthand PS (Paradox Symposium).',
    },
    {
      name:  'atomic',
      prose: 'A +1 uptime launch set. It stacks with Paradox like any modifier, but the two do not combine into Nuclear.',
    },
    {
      name:  'miraging',
      prose: 'Descriptive Mirage-family language for the inward standalone movement, not a launch set and not a scored operator; Paradox commonly transforms Mirage-family bases such as Mirage and Drifter.',
    },
    {
      name:  'nuclear',
      prose: 'A +2 set that reads as Paradox plus a downtime Illusion dex. Paradox is one of its two components.',
    },
    {
      name:  'x-dex',
      prose: 'A separate conditional +1, scored only where the notation carries [XDEX] on a far dex. A Paradox dex never carries it.',
    },
    {
      name:  'cross-body traversal',
      prose: 'The [XBD] component records a cross-body landing across the centreline, independent of SAME/OP. It marks body configuration or traversal, not the paradox relationship on a dexterity.',
    },
    {
      name:  'whirl',
      prose: 'A common rotational base for Paradox; Paradox Whirl is a core example of the relationship on an arc-shaped dex.',
    },
    {
      name:  'mirage',
      prose: 'The anchor base for learning Paradox; Paradox Mirage is the cleanest single-dex case.',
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
    'Ducking transforms an existing base trick rather than introducing a new dexterity: a Whirl becomes a Ducking Whirl, a Mirage becomes a Ducking Mirage, and the same holds on Butterfly, Osis, and other bases. Ducking is applied to an existing trick: the underlying trick remains recognizable, while Ducking modifies how that trick is executed by inserting the ducking body movement into it. The duck and the dexterity are independent structural events, so Ducking does not change the dex count, and it composes onto many different bases.',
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
      prose: 'A launch set whose launch incorporates the ducking body movement: the bag passes across the body, under the chin, before the duck.',
    },
    {
      name:  'weaving',
      prose: 'A launch set whose launch incorporates the ducking body movement, with the bag caught on the same foot that performed it.',
    },
    {
      name:  'alpine',
      prose: 'A folk compositional label, not an operator: it names a trick split into uptime and downtime by inserting a duck or dive. The body operator inside is still ducking or diving.',
    },
    {
      name:  'spinning',
      prose: 'A whole-body rotation rather than a duck; a different body operator that stacks with Ducking in deep compounds such as Montage.',
    },
    {
      name:  'paradox',
      prose: 'A side-switch hip relationship; a different body region that often stacks with Ducking.',
    },
    {
      name:  'symposium',
      prose: 'A no-plant leg discipline; stacks with Ducking in higher-ADD compounds.',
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
    'Symposium changes how a dex is supported, not what the dex is: the same kick or stall is performed, but with no plant underneath it, and that constraint is worth +1. The underlying trick remains recognizable; Symposium modifies how that trick is executed rather than replacing it. Because it constrains an existing dex rather than adding one, it does not change the dex count and is not itself a dexterity, which is why it composes onto almost any base rather than belonging to a single family. Its defining feature is that the support leg never replants during the dex; replanting converts the move back to its ordinary planted form.',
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
      prose: 'The other +1 body modifier it most often stacks with; the pair is the shorthand PS (Paradox Symposium).',
    },
    {
      name:  'rooted',
      prose: 'The inverse discipline: the setting foot stays on the ground throughout (antisymposium), where Symposium keeps it off.',
    },
    {
      name:  'spinning',
      prose: 'A body rotation rather than a plant discipline; the two live in different body regions and stack freely.',
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — GYRO (a closely related rotational operator alongside
// spinning and inspinning; distinguished by orientation, not amount; folk-aliased as mobius
// on torque; example slugs are active canonical rows)
// ─────────────────────────────────────────────────────────────────────────
const GYRO_CONTENT: ModifierEducationInput = {
  slug:        'gyro',
  displayName: 'Gyro',
  pageTitle:   'Gyro',
  pageSubtitle: 'A rotational operator that changes the body\'s orientation during a trick, while the underlying dexterity stays the same.',
  howItChangesBase:
    'Gyro transforms an existing base trick rather than introducing a new dexterity: a Torque becomes a Gyro Torque (the recognizable named trick Mobius), a Mirage becomes a Gyro Mirage, and the same holds on Whirl, Osis, and other dex-bearing bases. The underlying trick remains recognizable; Gyro modifies how that trick is executed rather than replacing it, by turning the body during the dexterity. The rotation and the dexterity are independent structural events, so Gyro does not change the dex count; what it changes is the orientation of the body at the moment the dexterity is performed.',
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
      prose: 'The full-rotation operator closely related to Gyro: a complete turn, where Gyro is an approximate half turn. Combine the two for any amount of rotation.',
    },
    {
      name:  'inspinning',
      prose: 'The opposite-direction rotational operator (the chest passes the bag first). The same kind of body event as Gyro, varied by direction rather than amount.',
    },
    {
      name:  'paradox',
      prose: 'A side-switch hip relationship rather than a body rotation; a different body region that often stacks with Gyro.',
    },
    {
      name:  'symposium',
      prose: 'A no-plant leg discipline; stacks with Gyro in higher-ADD compounds.',
    },
    {
      name:  'ducking',
      prose: 'A body movement in which the player passes beneath the bag. Another body operator that stacks with Gyro, in a different body region.',
    },
    {
      name:  'whirling',
      prose: 'An uptime set system with a rotational character; a rotation in the set layer, distinct from Gyro\'s half-rotation body event.',
    },
    {
      name:  'swirling',
      prose: 'A cross-body rotational dex system in the Whirl and Swirl family: rotation at the dex layer rather than the body rotation that Gyro records.',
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
    'Diving transforms an existing base trick rather than introducing a new dexterity: a Whirl becomes a Diving Whirl, a Mirage becomes a Diving Mirage, and the same holds on Butterfly, Osis, and other bases. Diving is applied to an existing trick: the underlying trick remains recognizable, while Diving modifies how that trick is executed by inserting the diving body movement into it. The dive and the dexterity are independent structural events, so Diving does not change the dex count, and it composes onto many different bases.',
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
      prose: 'A launch set in the same head-and-body-arc family, whose launch incorporates the ducking movement rather than diving.',
    },
    {
      name:  'weaving',
      prose: 'A launch set in the same family, whose launch incorporates the ducking movement, with the bag caught on the same foot that performed it.',
    },
    {
      name:  'alpine',
      prose: 'A folk compositional label, not an operator: it names a trick split into uptime and downtime by inserting a duck or a dive. The body operator inside is still diving or ducking.',
    },
    {
      name:  'spinning',
      prose: 'A whole-body rotation rather than a dive; a different body operator that stacks with Diving in deep compounds.',
    },
    {
      name:  'paradox',
      prose: 'A side-switch hip relationship; a different body region that often stacks with Diving.',
    },
    {
      name:  'symposium',
      prose: 'A no-plant leg discipline; stacks with Diving in higher-ADD compounds.',
    },
  ],
};

// Tapping is canonically a +1 modifier on the midtime-body axis: the operator
// index classifies it that way intentionally, and the ADD-math derives it as a
// modifier bonus (tapping(+1) + base), the same pattern as the other body-axis
// modifiers. Its mechanic is a quick tap, which the notation writes as a leading
// toe-set dex (TOE > OP OUT [DEX]); the page reconciles the two senses (mechanic
// written as a dex, role scored as a +1 modifier) rather than choosing one. Its
// set entry is Holden-only ("Atomic same-side"), kept as a historical
// cross-reference, not its identity.
const TAPPING_CONTENT: ModifierEducationInput = {
  slug:        'tapping',
  displayName: 'Tapping',
  pageTitle:   'Tapping',
  pageSubtitle: 'A +1 modifier that adds a quick tap ahead of the base trick, leaving the underlying trick recognizable.',
  howItChangesBase:
    'Tapping transforms an existing base trick by prepending a quick tap: a Mirage becomes a Tapping Mirage, a Whirl becomes a Tapping Whirl, and the same holds on Butterfly, clipper, Drifter, and other bases. The underlying trick remains recognizable; Tapping adds a short toe-set tap ahead of it rather than replacing it, preserving the recognizable base identity. Because SAME/OP is component-relative, the inserted Tapping dex can re-author a downstream base component\'s side coordinate: in Tapdown, the Butterfly dex is encoded as SAME OUT rather than its standalone OP OUT coordinate because the inserted Tapping dex becomes the most recent side-bearing reference. The leg relation changes; the OUT direction does not. The platform scores the tap as a +1 modifier on the base, the same modifier-bonus pattern the other midtime-body modifiers follow.',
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
      prose: 'A midtime-body modifier like Tapping, scored the same +1 way; its mechanic is the player passing beneath the bag rather than a tap.',
    },
    {
      name:  'diving',
      prose: 'Another midtime-body modifier, the bag passing over the player rather than a tap; the same +1 modifier role.',
    },
    {
      name:  'slapping',
      prose: 'A short toe-set sibling of Tapping in the same family, leading with an inward dex rather than an outward tap.',
    },
    {
      name:  'quantum',
      prose: 'A toe-set system related to Tapping\'s toe-set launch, with an inward dex resolving to an op-side terminal.',
    },
    {
      name:  'atomic',
      prose: 'The set a historical compilation equates with the Tapping launch, the "Atomic same-side" reading; an alternative reading, not Tapping\'s primary identity.',
    },
    {
      name:  'stepping',
      prose: 'A launch set, by contrast: Stepping sets how the trick is launched, where Tapping adds a tap dexterity ahead of the base.',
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
    'Inspinning transforms an existing base trick rather than introducing a new dexterity: a Mirage becomes an Inspinning Mirage, a Butterfly becomes an Inspinning Butterfly, and the same holds on Osis, Legover, and other bases. The underlying trick remains recognizable; Inspinning modifies how that trick is executed by carrying the body through a forward rotation rather than replacing the dexterity. The rotation and the dexterity are independent structural events, so Inspinning does not change the dex count; what it changes is the direction the body turns.',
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
      prose: 'The default-direction member of the closely related rotational operators: a full rotation that passes the back first. Inspinning is the same rotation in the forward direction.',
    },
    {
      name:  'gyro',
      prose: 'A closely related rotational operator, varied by orientation (an approximate half rotation) rather than by direction. The same kind of body event as Inspinning.',
    },
    {
      name:  'paradox',
      prose: 'A side-switch hip relationship rather than a body rotation; a different body region that often stacks with Inspinning.',
    },
    {
      name:  'symposium',
      prose: 'A no-plant leg discipline; stacks with Inspinning in higher-ADD compounds.',
    },
    {
      name:  'ducking',
      prose: 'A body movement in which the player passes beneath the bag. Another body operator that stacks with Inspinning, in a different body region.',
    },
    {
      name:  'whirling',
      prose: 'An uptime set system with a rotational character; a rotation in the set layer, distinct from Inspinning\'s whole-body rotation.',
    },
    {
      name:  'swirling',
      prose: 'A cross-body rotational dex system in the Whirl and Swirl family: rotation at the dex layer rather than the whole-body rotation that Inspinning records.',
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
    workingModelNote:   input.workingModelNote,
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
