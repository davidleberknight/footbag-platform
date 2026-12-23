/**
 * symbolicSetEducation.ts
 *
 * Hand-authored educational content for canonical-set teaching surfaces. A set
 * is a launch system, so its page teaches what structural launch the set
 * contributes to an otherwise-unchanged base dexterity, concept before
 * mechanics.
 *
 * This is the PEDAGOGY layer, deliberately separate from the set data in the
 * freestyle_sets table: a set row carries terse facts (name, group, formula,
 * plain explanation, related sets), and must not absorb teaching prose.
 * The freestyle service resolves the authored content below into a view-model,
 * resolving every progression / representative-trick slug against the
 * dictionary so the links are clickable.
 *
 * Every set page has the same sections (the page title names the set): What it
 * is / Formula / Worked example / Example tricks / Related sets. A guide supplies
 * the short definition, the notation sentence that states the +N under
 * the formula, the worked example (its progression on one anchor trick) and the
 * example tricks; a set without a guide shows its plain explanation and its
 * linked tricks instead, and has no worked example. General notation is
 * explained once, on the Set Encyclopedia.
 *
 * Where a set is the uptime form of a trick the reader already knows, the
 * definition names that trick first, so the reader can picture the set before
 * reading the notation: Pixie is an uptime Around the World, Fairy an uptime
 * Orbit, Quantum an uptime Mirage, Atomic an uptime Illusion.
 *
 * Adding a set: register an object in SET_PAGE_CONTENT.
 */
import { trickDisplayName } from '../lib/trickDisplayName';
import type { FreestyleTrickRow } from '../db/db';

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export interface SetEducationProgressionStep {
  slug:        string;
  addedLabel:  string;   // e.g., "anchor (no stepping yet)", "+ stepping"
  rationale:   string;
}

export interface SetEducationExample {
  slug:      string;   // resolved against the dictionary
  baseLabel: string;   // e.g., "Basic dex", "Whirl family"
  prose:     string;
}

// Per-set authored content (input shape; static).
export interface SetEducationInput {
  slug:         string;   // canonical-set slug; matches the /freestyle/sets/:slug param
  displayName:  string;
  definition:     string; // What it is: a few sentences, naming the familiar counterpart trick where there is one
  jobNotation:    string; // The notation sentence shown under the formula, stating the +N; '' to omit
  progression: {
    anchorBaseLabel: string;
    steps:           SetEducationProgressionStep[];
  };
  representativeTricks: {
    examples:    SetEducationExample[];
  };
}

// Per-set output shape (dictionary-row-resolved view-model).
export interface SetEducationProgressionStepResolved extends SetEducationProgressionStep {
  canonicalName: string;
  adds:          string | null;
  detailHref:    string;
  stepNumber:    number;
  isPilot:       boolean;
}

export interface SetEducationExampleResolved extends SetEducationExample {
  canonicalName: string;
  adds:          string | null;
  detailHref:    string;
  isPilot:       boolean;
}

export interface SetEducationContent {
  slug:           string;
  displayName:    string;
  definition:     string;
  jobNotation:    string;
  progression: {
    anchorBaseLabel: string;
    steps:           SetEducationProgressionStepResolved[];
  };
  representativeTricks: {
    examples:    SetEducationExampleResolved[];
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Authored content — STEPPING (the set-page reference implementation)
// ─────────────────────────────────────────────────────────────────────────

const STEPPING_SET_CONTENT: SetEducationInput = {
  slug:         'stepping',
  displayName:  'Stepping',
  definition:
    'Stepping changes how a trick opens, not the trick itself: from a clipper set, the other foot circles the bag once, from inside to outside, then plants and becomes the support foot. The trick starts from there rather than from a still toe or clipper set.',
  jobNotation:
    'Stepping lives in the set portion of the notation, at the front of the chain. So stepping mirage reads CLIP > OP IN [DEX] >> OP IN [DEX] > OP TOE [DEL] and decomposes as stepping(+1) + mirage(2) = 3, where the leading set carries the +1 and the trailing dex and terminal carry the base.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:       'butterfly',
        addedLabel: 'anchor (no Stepping yet)',
        rationale:
          'The Butterfly dexterity on its own, opened from a stationary set. Stepping will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'ripwalk',
        addedLabel: '+ Stepping',
        rationale:
          'Ripwalk is Stepping Butterfly: the Stepping set followed by a Butterfly (4 ADD).',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'stepping_whirl',
        baseLabel: 'Whirl family',
        prose:
          'Stepping Whirl: the Stepping set followed by a Whirl (4 ADD).',
      },
      {
        slug:      'stepping_eggbeater',
        baseLabel: 'Legover Family',
        prose:
          'Stepping Eggbeater: the Stepping set followed by an Eggbeater (4 ADD). Eggbeater is also called Atomic Legover.',
      },
      {
        slug:      'stepping_symposium_mirage',
        baseLabel: 'Multiple operators',
        prose:
          'Stepping Symposium Mirage: the Stepping set followed by a Symposium Mirage (4 ADD).',
      },
    ],
  },
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — the toe-anchored core launches (PIXIE, FAIRY)
// ─────────────────────────────────────────────────────────────────────────

const PIXIE_SET_CONTENT: SetEducationInput = {
  slug:         'pixie',
  displayName:  'Pixie',
  definition:
    'Pixie is an Around the World done as the set rises: from a toe set, the same foot circles the bag once, from inside to outside, before the trick begins. It changes how the bag reaches the trick, not the trick itself.',
  jobNotation:
    'Pixie lives in the set portion of the notation, at the front of the chain. So pixie mirage (the named trick smear) decomposes as pixie(+1) + mirage(2) = 3, the leading set carrying the +1 and the trailing dex and terminal carrying the base.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:       'butterfly',
        addedLabel: 'anchor (no Pixie yet)',
        rationale:
          'The Butterfly dexterity on its own, opened from a stationary set. Pixie will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'dimwalk',
        addedLabel: '+ Pixie',
        rationale:
          'From a toe set, the foot that set the bag circles it from inside to outside, then the Butterfly follows unchanged. This trick has its own name, Dimwalk.',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'smear',
        baseLabel: 'Basic dex',
        prose:
          'Smear is Pixie Mirage: the Pixie set followed by a Mirage (3 ADD).',
      },
      {
        slug:      'smudge',
        baseLabel: 'Illusion family',
        prose:
          'Smudge is Pixie Illusion: the Pixie set followed by an Illusion (3 ADD).',
      },
      {
        slug:      'magellan',
        baseLabel: 'Legover family',
        prose:
          'Pixie opening a legover, carrying its own name, magellan (3 ADD).',
      },
      {
        slug:      'pixie_clipper',
        baseLabel: 'Cross-body',
        prose:
          'Pixie Clipper: the Pixie set followed by a Clipper Stall (3 ADD).',
      },
      {
        slug:      'dimwalk',
        baseLabel: 'Recognizable named trick',
        prose:
          'Dimwalk is Pixie Butterfly: the Pixie set followed by a Butterfly (4 ADD).',
      },
    ],
  },
};

const FAIRY_SET_CONTENT: SetEducationInput = {
  slug:         'fairy',
  displayName:  'Fairy',
  definition:
    'Fairy is an Orbit done as the set rises: from a toe set, the same foot circles the bag once, from outside to inside, before the trick begins. It changes how the bag reaches the trick, not the trick itself.',
  jobNotation:
    'Fairy lives in the set portion of the notation, at the front of the chain. So fairy mirage decomposes as fairy(+1) + mirage(2) = 3, the leading set carrying the +1 and the trailing dex and terminal carrying the base.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:       'mirage',
        addedLabel: 'anchor (no Fairy yet)',
        rationale:
          'The Mirage dexterity on its own, opened from a stationary set. Fairy will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'fairy_mirage',
        addedLabel: '+ Fairy',
        rationale:
          'From a toe set, the foot that set the bag circles it from outside to inside, then the Mirage follows unchanged (3 ADD).',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'fairy_mirage',
        baseLabel: 'Basic dex',
        prose:
          'Fairy Mirage: the Fairy set followed by a Mirage (3 ADD).',
      },
      {
        slug:      'fairy_illusion',
        baseLabel: 'Illusion family',
        prose:
          'Fairy Illusion: the Fairy set followed by an Illusion (3 ADD).',
      },
      {
        slug:      'fairy_legover',
        baseLabel: 'Legover family',
        prose:
          'Fairy opening a legover (3 ADD).',
      },
      {
        slug:      'fairy_butterfly',
        baseLabel: 'Wing family',
        prose:
          'Fairy Butterfly: the Fairy set followed by a Butterfly (4 ADD).',
      },
      {
        slug:      'fairy_drifter',
        baseLabel: 'Cross-body',
        prose:
          'Fairy opening a drifter, a cross-body base (4 ADD).',
      },
    ],
  },
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — the whirl-family launch (SWIRLING)
// ─────────────────────────────────────────────────────────────────────────

const SWIRLING_SET_CONTENT: SetEducationInput = {
  slug:         'swirling',
  displayName:  'Swirling',
  definition:
    'Swirling changes how a trick opens, not the trick itself: from a clipper set, the same foot swirls the bag, circling it across the body, either way, before the trick begins. It opens the Whirl and Swirl group.',
  jobNotation:
    'Swirling lives in the set portion of the notation, at the front of the chain, reading CLIP > SAME BACK/FRONT SWIRL [DEX] >, the cross-body rotational opening with an explicit SWIRL token; the rest of the chain is the unchanged base. So swirling mirage decomposes as swirling(+1) + mirage(2) = 3, the leading SWIRL set carrying the +1 and the trailing dex and terminal carrying the base.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:       'mirage',
        addedLabel: 'anchor (no Swirling yet)',
        rationale:
          'The Mirage dexterity on its own, opened from a stationary set. Swirling will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'swirling_mirage',
        addedLabel: '+ Swirling',
        rationale:
          'The Swirling set followed by a Mirage, which is unchanged (3 ADD).',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'swirling_mirage',
        baseLabel: 'Basic dex',
        prose:
          'Swirling Mirage: the Swirling set followed by a Mirage (3 ADD).',
      },
      {
        slug:      'swirling_butterfly',
        baseLabel: 'Wing family',
        prose:
          'Swirling Butterfly: the Swirling set followed by a Butterfly (4 ADD).',
      },
      {
        slug:      'swirling_swirl',
        baseLabel: 'Swirl family',
        prose:
          'Swirling Swirl: the Swirling set followed by a Swirl (4 ADD).',
      },
      {
        slug:      'swirling_whirl',
        baseLabel: 'Whirl family',
        prose:
          'Swirling opening a whirl (4 ADD).',
      },
    ],
  },
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — the composite +3 launch sets (FLOATING, SURFING, WARPING)
// ─────────────────────────────────────────────────────────────────────────

const FLOATING_SET_CONTENT: SetEducationInput = {
  slug:         'floating',
  displayName:  'Floating',
  definition:
    'Two Quantum circles, the second done without planting: from a toe set, the other foot circles the bag from inside to outside, then the setting foot circles it from inside to outside as a Symposium. Players read it as Quantum Symposium Quantum. It adds 3 ADD.',
  jobNotation:
    'Floating lives in the set portion of the notation, at the front of the chain, reading as the Quantum Symposium Quantum stack; the rest of the chain is the unchanged base. So floating butterfly (the named trick floatation) decomposes as floating(+3) + butterfly(3) = 6, the leading composite set carrying the +3 and the trailing base carrying its own count.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:       'butterfly',
        addedLabel: 'anchor (no Floating yet)',
        rationale:
          'The Butterfly dexterity on its own, opened from a stationary set. Floating will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'floatation',
        addedLabel: '+ Floating',
        rationale:
          'The Floating set followed by a Butterfly, which is unchanged. The trick is named Floatation (6 ADD).',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'floatation',
        baseLabel: 'Wing family',
        prose:
          'Floatation is Floating Butterfly: the Floating set followed by a Butterfly, floating(+3) + butterfly(3) = 6.',
      },
    ],
  },
};

const SURFING_SET_CONTENT: SetEducationInput = {
  slug:         'surfing',
  displayName:  'Surfing',
  definition:
    'A Fairy, then a Swirling circle done without planting: from a toe set, the same foot circles the bag from outside to inside, then the other foot makes the Swirling circle as a Symposium. Players read it as Fairy Symposium Swirling. It adds 3 ADD.',
  jobNotation:
    'Surfing lives in the set portion of the notation, at the front of the chain, reading TOE > SAME OUT [DEX] > (no plant while) OP IN [BOD] > OP OUT [DEX] >, the Fairy Symposium Swirling stack; the rest of the chain is the unchanged base. So surfing blender (the named trick big papa smurf) decomposes as surfing(+3) + blender(4) = 7, the leading composite set carrying the +3 and the trailing base carrying its own count.',
  progression: {
    anchorBaseLabel: 'on Blender',
    steps: [
      {
        slug:       'blender',
        addedLabel: 'anchor (no Surfing yet)',
        rationale:
          'The Blender dexterity on its own, opened from a stationary set. Surfing will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'big_papa_smurf',
        addedLabel: '+ Surfing',
        rationale:
          'The dictionary lists Big Papa Smurf as the Surfing set followed by a Blender (7 ADD).',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'big_papa_smurf',
        baseLabel: 'Blender family',
        prose:
          'The dictionary lists Big Papa Smurf as Surfing Blender, surfing(+3) + blender(4) = 7.',
      },
    ],
  },
};

const WARPING_SET_CONTENT: SetEducationInput = {
  slug:         'warping',
  displayName:  'Warping',
  definition:
    'Two circles, the second done without planting: from a toe set, the other foot circles the bag from outside to inside, then the setting foot circles it from outside to inside as a Symposium. It adds 3 ADD.',
  jobNotation:
    'Warping lives in the set portion of the notation, at the front of the chain, reading TOE > OP OUT [DEX] > (no plant while) OP OUT [BOD] [DEX], a first dex followed by a second dex carried as a no-plant symposium event; the rest of the chain is the unchanged base. So warping mirage (the named trick warp) decomposes as warping(+3) + mirage(2) = 5, the leading two-dex set carrying the +3 and the trailing base carrying its own count.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:       'mirage',
        addedLabel: 'anchor (no Warping yet)',
        rationale:
          'The Mirage dexterity on its own, opened from a stationary set. Warping will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'warp',
        addedLabel: '+ Warping',
        rationale:
          'The dictionary lists Warp as the Warping set followed by a Mirage (5 ADD).',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'warp',
        baseLabel: 'Basic dex',
        prose:
          'The dictionary lists Warp as Warping Mirage, warping(+3) + mirage(2) = 5.',
      },
    ],
  },
};

const ATOMIC_SET_CONTENT: SetEducationInput = {
  slug:         'atomic',
  displayName:  'Atomic',
  definition:
    'Atomic is an Illusion done as the set rises: from a toe set, the other foot circles the bag once, from outside to inside, before the trick begins. It changes how the bag reaches the trick, not the trick itself.',
  jobNotation:
    'Atomic lives in the set portion of the notation, at the front of the chain. So atomic butterfly decomposes as atomic(+1) + butterfly(3) = 4, the leading set carrying the +1 and the trailing base carrying the rest.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:       'butterfly',
        addedLabel: 'anchor (no Atomic yet)',
        rationale:
          'The Butterfly dexterity on its own, opened from a stationary set. Atomic will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'atomic_butterfly',
        addedLabel: '+ Atomic',
        rationale:
          'From a toe set, the other foot circles the bag from outside to inside, then the Butterfly follows unchanged, atomic(+1) + butterfly(3) = 4.',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'atom_smasher',
        baseLabel: 'Named trick',
        prose:
          'Atom Smasher is Atomic Mirage: the Atomic set followed by a Mirage, 4 ADD because it carries an X-Dex.',
      },
      {
        slug:      'reactor',
        baseLabel: 'Rotational',
        prose:
          'Reactor is Atomic Whirl: the Atomic set followed by a Whirl, 5 ADD because it carries an X-Dex.',
      },
      {
        slug:      'atomic_swirl',
        baseLabel: 'Reverse rotational',
        prose:
          'Atomic opening a Swirl, the reverse-direction rotational counterpart of the Whirl, 4 ADD.',
      },
      {
        slug:      'atomic_butterfly',
        baseLabel: 'Butterfly family',
        prose:
          'Atomic Butterfly: the Atomic set followed by a Butterfly (4 ADD).',
      },
      {
        slug:      'atomic_illusion',
        baseLabel: 'Illusion family',
        prose:
          'Atomic opening an illusion, one of the clearest single-dex cases, atomic(+1) + illusion(2) = 3.',
      },
    ],
  },
};

const QUANTUM_SET_CONTENT: SetEducationInput = {
  slug:         'quantum',
  displayName:  'Quantum',
  definition:
    'Quantum is a Mirage done as the set rises: from a toe set, the other foot circles the bag once, from inside to outside, before the trick begins. It changes how the bag reaches the trick, not the trick itself.',
  jobNotation:
    'Quantum lives in the set portion of the notation, at the front of the chain. So quantum mirage decomposes as quantum(+1) + mirage(2) = 3.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:       'mirage',
        addedLabel: 'anchor (no Quantum yet)',
        rationale:
          'The Mirage dexterity on its own, opened from a stationary set. Quantum will change how the bag is delivered into this same dexterity.',
      },
      {
        slug:       'quantum_mirage',
        addedLabel: '+ Quantum',
        rationale:
          'From a toe set, the other foot circles the bag from inside to outside, then the Mirage follows, quantum(+1) + mirage(2) = 3. Also called Toe Blur.',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'quantum_mirage',
        baseLabel: 'Named trick',
        prose:
          'Quantum Mirage: the Quantum set followed by a Mirage (3 ADD). Also called Toe Blur.',
      },
      {
        slug:      'quantum_whirl',
        baseLabel: 'Rotational',
        prose:
          'Quantum Whirl: the Quantum set followed by a Whirl (4 ADD).',
      },
      {
        slug:      'tripwalk',
        baseLabel: 'Butterfly family',
        prose:
          'Tripwalk is Quantum Butterfly: the Quantum set followed by a Butterfly (4 ADD).',
      },
      {
        slug:      'quantum_legover',
        baseLabel: 'Legover family',
        prose:
          'Quantum opening a legover, quantum(+1) + legover(2) = 3.',
      },
      {
        slug:      'quantum_illusion',
        baseLabel: 'Illusion family',
        prose:
          'Quantum opening an Illusion, 3 ADD.',
      },
    ],
  },
};

const NUCLEAR_SET_CONTENT: SetEducationInput = {
  slug:         'nuclear',
  displayName:  'Nuclear',
  definition:
    'From a clipper set, the same foot circles the bag once, from outside to inside, as the bag falls, while the hips pivot so the body switches sides around it. It adds 2 ADD: one for the dexterity and one for the paradox on that same dexterity. It changes how the bag reaches the trick, not the trick itself.',
  jobNotation:
    'Nuclear lives in the set portion of the notation, at the front of the chain: CLIP > SAME OUT [DEX] >. So nuclear butterfly decomposes as nuclear(+2) + butterfly(3) = 5, the leading set carrying the +2 and the trailing base carrying the rest.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:       'butterfly',
        addedLabel: 'anchor (no Nuclear yet)',
        rationale:
          'The Butterfly on its own. Nuclear opens it from a clipper set: the same foot circles the bag once, from outside to inside, while the hips pivot so the body switches sides.',
      },
      {
        slug:       'matador',
        addedLabel: '+ Nuclear',
        rationale:
          'The Nuclear set followed by a Butterfly. The trick is named Matador, nuclear(+2) + butterfly(3) = 5.',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'sumo',
        baseLabel: 'Named trick',
        prose:
          'Sumo is Nuclear Mirage: the Nuclear set followed by a Mirage (5 ADD).',
      },
      {
        slug:      'matador',
        baseLabel: 'Butterfly family',
        prose:
          'Matador is the nuclear butterfly, a named trick, nuclear(+2) + butterfly(3) = 5.',
      },
      {
        slug:      'nuclear_whirl',
        baseLabel: 'Rotational',
        prose:
          'Nuclear opening a Whirl, 5 ADD.',
      },
      {
        slug:      'nuclear_legover',
        baseLabel: 'Legover family',
        prose:
          'Nuclear opening a legover, nuclear(+2) + legover(2) = 4.',
      },
      {
        slug:      'nuclear_illusion',
        baseLabel: 'Illusion family',
        prose:
          'Nuclear opening an Illusion, 4 ADD.',
      },
    ],
  },
};

const FURIOUS_SET_CONTENT: SetEducationInput = {
  slug:         'furious',
  displayName:  'Furious',
  definition:
    'From a clipper set, the other foot circles the bag once, from inside to outside, then that same foot circles it again, from inside to outside, before the trick begins. It changes how the bag reaches the trick, not the trick itself. Older sources also use the name Barraging for this pattern.',
  jobNotation:
    'Furious lives in the set portion of the notation, at the front of the chain, and spans two dexes: CLIP > OP IN [DEX] > SAME IN [DEX] >. So a furious mirage decomposes as furious(+2) + mirage(2) = 4, the leading two-dex set carrying the +2 and the trailing base carrying the rest.',
  progression: {
    anchorBaseLabel: 'on Mirage',
    steps: [
      {
        slug:       'mirage',
        addedLabel: 'anchor (no Furious yet)',
        rationale:
          'The Mirage on its own. Furious opens it with two circles from inside to outside, both by the foot opposite the clipper set.',
      },
      {
        slug:       'furious_mirage',
        addedLabel: '+ Furious',
        rationale:
          'The Furious set followed by a Mirage, furious(+2) + mirage(2) = 4.',
      },
    ],
  },
  representativeTricks: {
    examples: [
      {
        slug:      'furious_mirage',
        baseLabel: 'Basic dex',
        prose:
          'Furious Mirage: the Furious set followed by a Mirage (4 ADD).',
      },
      {
        slug:      'furious_osis',
        baseLabel: 'Osis family',
        prose:
          'Furious Osis: the Furious set followed by an Osis (5 ADD).',
      },
      {
        slug:      'fury',
        baseLabel: 'Named trick',
        prose:
          'Fury is a named trick built on the Furious set (5 ADD).',
      },
      {
        slug:      'jani_walker',
        baseLabel: 'Butterfly family',
        prose:
          'Jani Walker is Furious Butterfly: the Furious set followed by a Butterfly (5 ADD).',
      },
      {
        slug:      'flurry',
        baseLabel: 'Legover family',
        prose:
          'Flurry is Furious Legover: the Furious set followed by a Legover, furious(+2) + legover(2) = 4.',
      },
    ],
  },
};

// ─────────────────────────────────────────────────────────────────────────
// Authored content — TAPPING
// ─────────────────────────────────────────────────────────────────────────

// Its definition is the set card's explanation. Its examples carry no prose,
// and the page omits it rather than fill it.
const TAPPING_SET_CONTENT: SetEducationInput = {
  slug:         'tapping',
  displayName:  'Tapping',
  definition:
    'From a toe set, the other foot circles the bag once, from outside to inside, and the trick continues from there. Tapping is a set worth 1 ADD.',
  jobNotation:
    'Tapping adds 1 ADD to the base trick. Tapdown (Tapping Butterfly) illustrates this: tapping(+1) + butterfly(3) = 4.',
  progression: {
    anchorBaseLabel: 'on Butterfly',
    steps: [
      {
        slug:       'butterfly',
        addedLabel: 'anchor (no Tapping yet)',
        rationale:
          'Butterfly on its own, without the Tapping set.',
      },
      {
        slug:       'tapdown',
        addedLabel: '+ Tapping',
        rationale:
          'Tapdown is Tapping Butterfly: the Tapping set followed by a Butterfly (4 ADD).',
      },
      {
        slug:       'tapping_whirl',
        addedLabel: '+ Tapping on a Whirl',
        rationale:
          'Tapping Whirl: the Tapping set followed by a Whirl (4 ADD).',
      },
      {
        slug:       'tapping_double_leg_over',
        addedLabel: '+ Tapping on a Double Leg Over',
        rationale:
          'Tapping Double Leg Over: the Tapping set followed by a Double Leg Over (4 ADD).',
      },
    ],
  },
  representativeTricks: {
    examples: [
      { slug: 'tap',             baseLabel: 'Basic dex',       prose: '' },
      { slug: 'tapping_whirl',   baseLabel: 'Whirl family',    prose: '' },
      { slug: 'tapping_clipper', baseLabel: 'Cross-body',      prose: '' },
      { slug: 'tapping_legover', baseLabel: 'Leg-over family', prose: '' },
      { slug: 'tapping_drifter', baseLabel: 'Longer compound', prose: '' },
    ],
  },
};

// Registry — set teaching pages.
const SET_PAGE_CONTENT: Record<string, SetEducationInput> = {
  stepping: STEPPING_SET_CONTENT,
  tapping:  TAPPING_SET_CONTENT,
  pixie:   PIXIE_SET_CONTENT,
  fairy:    FAIRY_SET_CONTENT,
  swirling: SWIRLING_SET_CONTENT,
  floating: FLOATING_SET_CONTENT,
  surfing:  SURFING_SET_CONTENT,
  warping:  WARPING_SET_CONTENT,
  atomic:   ATOMIC_SET_CONTENT,
  quantum:  QUANTUM_SET_CONTENT,
  nuclear:  NUCLEAR_SET_CONTENT,
  furious:  FURIOUS_SET_CONTENT,
};

// ─────────────────────────────────────────────────────────────────────────
// Public surface
// ─────────────────────────────────────────────────────────────────────────

/** Returns true when an authored set-teaching page exists for the slug. */
export function hasSetEducationPage(slug: string): boolean {
  return Object.prototype.hasOwnProperty.call(SET_PAGE_CONTENT, slug);
}

// First-class sets that are NOT also tricks, so their TRICK route redirects to
// the set page (a /freestyle/tricks/<slug> request must not render a trick that
// does not exist). They carried legacy modifier assumptions (a modifier stub, a
// trick-route redirect to the modifier page); the route layer now redirects both
// their modifier and trick routes to /freestyle/sets/<slug>. Swirling has an
// authored teaching page, but it stays listed here precisely because its trick
// route must redirect — unlike dual-role sets such as pixie and fairy, which ARE
// tricks and whose trick page renders normally (only their modifier route
// redirects, via hasSetEducationPage). Its ADD-math layer (trick_modifiers,
// operator reference) is unaffected. Whirling is not listed: it is not a set, so
// its modifier and trick routes resolve as a body modifier's do.
const SET_FIRST_MODIFIER_SLUGS: ReadonlySet<string> = new Set(['swirling']);

/** True when the slug is a first-class set whose MODIFIER route redirects to its
 *  set page (an authored set page, or a route-migrated canonical set). Used for
 *  the modifier route, which redirects for every first-class set. */
export function isSetFirstSlug(slug: string): boolean {
  return hasSetEducationPage(slug) || SET_FIRST_MODIFIER_SLUGS.has(slug);
}

/** True only for first-class sets that are not also tricks, whose TRICK route
 *  must redirect to the set page. Dual-role sets (pixie, fairy) are excluded so
 *  their trick page still renders. */
export function isRouteMigratedSet(slug: string): boolean {
  return SET_FIRST_MODIFIER_SLUGS.has(slug);
}

/**
 * Build the set-teaching content for a slug, resolving every progression step
 * and representative-trick slug against the dictionary so links are clickable
 * and carry the canonical name + ADD. Returns null when the slug has no
 * authored content.
 */
export function buildSetEducationContent(
  slug: string,
  allDictRows: readonly FreestyleTrickRow[],
): SetEducationContent | null {
  const input = SET_PAGE_CONTENT[slug];
  if (!input) return null;

  const dictBySlug = new Map<string, FreestyleTrickRow>();
  for (const row of allDictRows) dictBySlug.set(row.slug, row);

  const steps: SetEducationProgressionStepResolved[] = input.progression.steps.map((step, idx) => {
    const row = dictBySlug.get(step.slug);
    return {
      ...step,
      canonicalName: trickDisplayName(row?.canonical_name ?? step.slug),
      adds:          row?.adds ?? null,
      detailHref:    `/freestyle/tricks/${step.slug}`,
      stepNumber:    idx + 1,
      isPilot:       !!row,
    };
  });

  const examples: SetEducationExampleResolved[] = input.representativeTricks.examples.map(ex => {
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
    slug:           input.slug,
    displayName:    input.displayName,
    definition:     input.definition,
    jobNotation:    input.jobNotation,
    progression: {
      anchorBaseLabel: input.progression.anchorBaseLabel,
      steps,
    },
    representativeTricks: {
      examples,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────
// Uptime-reinterpretation ladders, rendered on /freestyle/sets
//
// Each ladder teaches the relationship between a named set and the trick
// structure it comes from, step by step. Honest about disagreement where it
// exists: where the historical compilation and the platform read a set
// differently, both readings are named rather than one silently picked.
// ─────────────────────────────────────────────────────────────────────

export interface UptimeReinterpretationLadder {
  /** Set / system name (e.g. "miraging", "blurry", "surging"). */
  setName: string;
  /** Set's operational notation (verbatim from the historical compilation where present). */
  setNotation: string;
  /** The uptime-reinterpretation reading in plain language. */
  reinterpretation: string;
  /** Two or three short steps showing the relationship between the set and its
   *  structural source; the ladder renders them as visual steps. */
  steps: readonly string[];
  /** Source attribution for this reading; where the ladder records a
   *  disagreement, both readings are named. */
  sourceCitation: string;
  /** Non-null when this reading is not the only published one and the
   *  disagreement is worth surfacing inline. Used sparingly. */
  conflictNote: string | null;
}

export const UPTIME_REINTERPRETATION_LADDERS: readonly UptimeReinterpretationLadder[] = [
  {
    setName:         'Miraging',
    setNotation:     'SET > OP IN [DEX] >',
    reinterpretation:'A description of a Mirage movement, not a set',
    steps: [
      'mirage   (trick)    =  SET > OP IN [DEX] > OP TOE [DEL]',
      'miraging (reading)  =  SET > OP IN [DEX] >   (no toe catch: the circle runs straight into the next move)',
      'Miraging is not a set. It describes the circle of a Mirage. When the other foot circles the bag from inside to outside as it rises from a toe set, the set is Quantum.',
    ],
    sourceCitation:  'The dictionary\'s notation, which agrees with the historical move-set list.',
    conflictNote:    null,
  },
  {
    setName:         'Illusioning',
    setNotation:     'SET > OP OUT [DEX] >   (structurally implied)',
    reinterpretation:'A description of an Illusion movement, not a set',
    steps: [
      'illusion    (trick)   =  SET > OP OUT [DEX] > OP TOE [DEL]',
      'illusioning (reading) =  SET > OP OUT [DEX] >   (by analogy with Miraging)',
      'Illusioning is not a set. It describes the circle of an Illusion. When the other foot circles the bag from outside to inside as it rises from a toe set, the set is Atomic.',
    ],
    sourceCitation:  'Worked out from Mirage and Illusion, which circle in opposite directions. The name is not in the historical move-set list.',
    conflictNote:    null,
  },
  {
    setName:         'Blurry',
    setNotation:     'CLIP > OP IN [DEX] > OP OUT [DEX] >',
    reinterpretation:'Stepping with a paradox on the next dexterity',
    steps: [
      'stepping (set)   =  CLIP > OP IN [DEX] >',
      '+ the hips pivot during the next dexterity, so the body switches sides around it',
      '=  blurry (combined set) =  CLIP > OP IN [DEX] > OP OUT [DEX] >',
    ],
    sourceCitation:  'The historical move-set list (Blurry = Stepping Paradox) and the dictionary agree.',
    conflictNote:    'Exact notation under review: no Blurry trick in the dictionary includes the second dexterity this formula shows.',
  },
  {
    setName:         'Furious',
    setNotation:     'CLIP > OP IN [DEX] > SAME IN [DEX] >',
    reinterpretation:'A two-circle set worth 2 ADD. Older sources also use the name Barraging for this pattern; it is not a separate move.',
    steps: [
      'barraging  =  CLIP > OP IN [DEX] > SAME IN [DEX] >',
      'Trick names using Barraging lead to the matching Furious tricks',
      'an older reading added a third circle (OP IN [DEX]) as "Barraging Paradox Miraging"; the dictionary does not use it',
    ],
    sourceCitation:  'The historical move-set list.',
    conflictNote:    null,
  },
  {
    setName:         'Surging',
    setNotation:     'SET > (BACK/FRONT) SPIN [BOD] > OP IN [DEX] >',
    reinterpretation:'The historical move-set list and the Trick Dictionary break it down differently',
    steps: [
      'Historical move-set list =  spinning miraging  (a spin, then a miraging circle)',
      'Trick Dictionary         =  spinning stepping  (a spin, then the Stepping circle from a clipper set)',
      'Both start with the spin; they differ on whether the circle after it is a miraging circle or the Stepping circle.',
    ],
    sourceCitation:  'The historical move-set list and the Trick Dictionary.',
    conflictNote:    'The historical interpretation is included for reference; the Trick Dictionary uses the Spinning Stepping definition.',
  },
];
