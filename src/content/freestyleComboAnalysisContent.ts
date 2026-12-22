/**
 * freestyleComboAnalysisContent.ts
 * =================================
 *
 * Page copy for the public `/freestyle/combo-analysis` page: how tricks link
 * into runs. Pure editorial content; no database access.
 *
 * Page sections: run-quality terminology, worked examples, further reading.
 */

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export interface ComboAnalysisRunQualityEntry {
  /** Anchor id, e.g. 'run-quality-guiltless'. */
  anchorId:   string;
  /** Term as displayed, e.g. 'Guiltless'. */
  term:       string;
  /** One-line definition. */
  definition: string;
}

export interface ComboAnalysisWorkedExample {
  /** Anchor id, e.g. 'example-canonical-pair'. */
  anchorId:    string;
  /** Title, e.g. 'Example 1: Blurry Whirl → Whirl (opener to closer)'. */
  title:       string;
  /** Pre-shaped plain-text diagram. */
  diagram:     string;
  /** Total ADD line, e.g. 'Total: 8 ADD across 2 tricks'. */
  totalLine:   string;
  /** One short prose paragraph: what's happening. */
  whatHappens: string;
  /** Why-it-works bullet points. */
  whyItWorks:  readonly string[];
}

export interface ComboAnalysisCrossLink {
  href:        string;
  label:       string;
  description: string;
}

export interface ComboAnalysisContent {
  runQualityIntro:   string;
  runQualityEntries: readonly ComboAnalysisRunQualityEntry[];
  workedExamples:    readonly ComboAnalysisWorkedExample[];
  crossLinks:        readonly ComboAnalysisCrossLink[];
}

// ─────────────────────────────────────────────────────────────────────────
// Run-quality terminology
// ─────────────────────────────────────────────────────────────────────────

const RUN_QUALITY_INTRO =
  'These describe the difficulty floor of a string, an unbroken chain of linked tricks, ' +
  'not the difficulty of any individual trick. A "guiltless" string means every trick ' +
  'in it cleared the 3-ADD threshold; the first trick below 3 ends the string. The IFPA ' +
  'rules define Tiltless, Guiltless and Tripless; Fearless, Beastly and Godly are community ' +
  'terms that extend the same idea. The IFPA rules also define a run, run density and ' +
  'Shred. Genuine and BOP are community terms, and Sick 3 is a competition format.';

export const RUN_QUALITY_ENTRIES: readonly ComboAnalysisRunQualityEntry[] = [
  { anchorId: 'run-quality-tiltless',  term: 'Tiltless',  definition: 'Every trick in the string reaches at least 2 ADD.' },
  { anchorId: 'run-quality-guiltless', term: 'Guiltless', definition: 'Every trick reaches at least 3 ADD.' },
  { anchorId: 'run-quality-tripless',  term: 'Tripless',  definition: 'Every trick reaches at least 4 ADD.' },
  { anchorId: 'run-quality-fearless',  term: 'Fearless',  definition: 'Every trick reaches at least 5 ADD.' },
  { anchorId: 'run-quality-beastly',   term: 'Beastly',   definition: 'Every trick reaches at least 6 ADD.' },
  { anchorId: 'run-quality-godly',     term: 'Godly',     definition: 'Every trick reaches at least 7 ADD.' },
  { anchorId: 'run-quality-genuine',   term: 'Genuine',   definition: 'A Guiltless string that uses no BOP tricks.' },
  { anchorId: 'run-quality-bop',       term: 'BOP',       definition: 'Butterfly, Osis and Paradox Mirage, three 3-ADD tricks that a Genuine string leaves out.' },
  { anchorId: 'format-sick3',          term: 'Sick 3',    definition: 'A competition format in which players link three tricks into a single string, judged primarily on difficulty.' },
  { anchorId: 'format-shred-30',       term: 'Shred',     definition: 'A timed competition, normally lasting 30 seconds, scored on total ADD, contacts and the number of different tricks performed.' },
  { anchorId: 'concept-density',       term: 'Run Density', definition: 'How hard a run\'s tricks are to link, each set straight from the end of the one before.' },
  { anchorId: 'concept-run',           term: 'Run',       definition: 'One or more strings, separated by kicks, delays, drops or hand catches.' },
];

// ─────────────────────────────────────────────────────────────────────────
// Worked examples
// ─────────────────────────────────────────────────────────────────────────

const WORKED_EXAMPLES: readonly ComboAnalysisWorkedExample[] = [
  {
    anchorId:    'example-canonical-pair',
    title:       'Example 1: Blurry Whirl → Whirl',
    diagram:     'blurry whirl  →  whirl\n   5 ADD          3 ADD',
    totalLine:   'Total: 8 ADD across two tricks, averaging 4 ADD per trick',
    whatHappens: 'Blurry Whirl (5 ADD) is followed by Whirl (3 ADD). Both are in the Whirl family.',
    whyItWorks:  [],
  },
  {
    anchorId:    'example-walking-ladder',
    title:       'Example 2: Smear → Dimwalk → Ripwalk',
    diagram:     'smear  →  dimwalk  →  ripwalk\n3 ADD      4 ADD      4 ADD',
    totalLine:   'Total: 11 ADD across three tricks, averaging approximately 3.7 ADD per trick',
    whatHappens: 'Smear (3 ADD) is followed by Dimwalk (4 ADD) and Ripwalk (4 ADD). Each trick contains two consecutive dexterities.',
    whyItWorks:  [],
  },
  {
    anchorId:    'example-cross-family-launch',
    title:       'Example 3: Butterfly → Blurry Whirl',
    diagram:     'butterfly   →   blurry whirl\n  3 ADD            5 ADD',
    totalLine:   'Total: 8 ADD across two tricks, averaging 4 ADD per trick',
    whatHappens: 'Butterfly (3 ADD) is followed by Blurry Whirl (5 ADD). They are in different families, Butterfly and Whirl.',
    whyItWorks:  [],
  },
  {
    anchorId:    'example-difficulty-stacking',
    title:       'Example 4: Food Processor → Mobius',
    diagram:     'food processor  →  mobius\n   6 ADD             5 ADD',
    totalLine:   'Total: 11 ADD across two tricks, averaging 5.5 ADD per trick',
    whatHappens: 'Food Processor (Blurry Blender, 6 ADD) is followed directly by Mobius (5 ADD), with no lower-ADD trick between them.',
    whyItWorks:  [],
  },
  {
    anchorId:    'example-breadth-via-length',
    title:       'Example 5: A Seven-Trick Chain',
    diagram:     'butterfly → whirl → osis → dimwalk → osis → butterfly → swirl\n    3        3       3        4       3        3         3',
    totalLine:   'Total: 22 ADD across seven tricks, averaging approximately 3.1 ADD per trick',
    whatHappens: 'Every trick is 3 or 4 ADD, so the total comes from the length of the chain rather than from any one trick. The chain moves through the Butterfly, Whirl, Osis and Swirl families.',
    whyItWorks:  [],
  },
];

// ─────────────────────────────────────────────────────────────────────────
// Further reading
// ─────────────────────────────────────────────────────────────────────────

const CROSS_LINKS: readonly ComboAnalysisCrossLink[] = [
  { href: '/freestyle/add-analysis', label: 'ADD Analysis', description: 'how a single trick\'s ADD is built.' },
  { href: '/freestyle/tricks',       label: 'Trick Dictionary',          description: 'every trick, by ADD, family, set or modifier.' },
  { href: '/freestyle/history',      label: 'Freestyle History',         description: 'the eras and the players who shaped them.' },
];

// ─────────────────────────────────────────────────────────────────────────
// Final export
// ─────────────────────────────────────────────────────────────────────────

export const FREESTYLE_COMBO_ANALYSIS_CONTENT: ComboAnalysisContent = {
  runQualityIntro:   RUN_QUALITY_INTRO,
  runQualityEntries: RUN_QUALITY_ENTRIES,
  workedExamples:    WORKED_EXAMPLES,
  crossLinks:        CROSS_LINKS,
};
