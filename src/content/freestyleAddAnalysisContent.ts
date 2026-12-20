/**
 * freestyleAddAnalysisContent.ts
 * ===============================
 *
 * Curator-authored content for the ADD Analysis page (/freestyle/add-analysis).
 * This module supplies:
 *
 *   How ADD is built: the bracket rule, the component contribution table and
 *     the short notes beneath it
 *   Worked examples (six tricks, low to high)
 *   Why sources disagree: the three recurring reasons
 *
 * Plus: philosophy intro paragraph and cross-link inventory.
 *
 * The page teaches how to read a formula; the dictionary and the trick pages
 * own the formulas themselves, and the operator reference and Freestyle
 * Concepts own the per-operator detail.
 *
 * Reversibility
 * -------------
 * All content is curator-authored TypeScript: no database persistence,
 * no SQL, no schema. Editing this file changes the page immediately on
 * next request, and the layer can be revised without mutating canonical
 * trick data.
 *
 * Discipline
 * ----------
 *   - No ADD value changes to any canonical row
 *   - No resolutions of still-open doctrinal questions
 *   - No fabricated formulas
 *   - Wording uses the settled lexicon: "differs from", "decomposes
 *     differently", never "wrong"
 */

export interface AddAnalysisComponent {
  /** Pre-shaped label, e.g. "A stall on a recognized catch surface". */
  componentClass: string;
  /** Pre-shaped contribution, e.g. "1 ADD" or "+1 on non-rotational". */
  contribution: string;
  /** Pre-shaped example string. */
  example: string;
}

export interface AddAnalysisWorkedExample {
  trickName:    string;
  /** Slug for /freestyle/tricks/:slug cross-link; null when no detail page. */
  trickSlug:    string | null;
  /** Pre-shaped ADD label, e.g. "1 ADD" / "5 ADD". */
  addLabel:     string;
  /** Pre-shaped components string. */
  components:   string;
  /**
   * Pre-shaped ADD derivation string: a single explicit additive line
   * showing operator weights → total. Distinct from `components`
   * (free-form attribution prose); derivation is the additive math,
   * components is the structure.
   * Example: 'stepping(+1) + paradox(+1) + whirl(3) = 5 ADD'.
   */
  derivation:   string;
  /** One-line "why" prose. */
  whyNote:      string;
}

export interface AddAnalysisCrossLink {
  label: string;
  href:  string;
}

export interface AddAnalysisContent {
  philosophyParagraph:      string;
  editorialTruthRule:       string;
  incompletenessNote:       string;
  spinNote:                 string;
  bracketRuleNote:          string;
  xdexNote:                 string;
  delayNote:                string;
  compositeNote:            string;
  componentClasses:         readonly AddAnalysisComponent[];
  workedExamples:           readonly AddAnalysisWorkedExample[];
  closingParagraphs:        readonly string[];
  crossLinks:               readonly AddAnalysisCrossLink[];
}

// ─────────────────────────────────────────────────────────────────────────
// Philosophy intro
// ─────────────────────────────────────────────────────────────────────────

const PHILOSOPHY_PARAGRAPH =
  "This page shows how a trick's ADD score is built from its parts. " +
  'For most tricks the parts are settled; where a breakdown is still ' +
  'approximate, the page says so. Many tricks can be broken down more than ' +
  'one way, from the short name players use to a longer one naming every ' +
  'part, and each way reaches the same score.';

// ─────────────────────────────────────────────────────────────────────────
// How ADD is built: component contribution table
// ─────────────────────────────────────────────────────────────────────────

const COMPONENT_CLASSES: readonly AddAnalysisComponent[] = [
  // Foundational atomic-flag primitives, the building blocks a
  // foundational trick decomposes into when its operational chain is
  // walked flag-by-flag. Each contributes 1 ADD. Treated as
  // educational accounting, not parser-truth doctrine; the goal is for
  // readers to see where the ADDs come from when reading a foundational
  // trick's name.
  {
    componentClass: 'Stall: a catch on a recognized surface',
    contribution:   '1 ADD',
    example:        'toe-stall, neck-stall',
  },
  {
    componentClass: 'Dexterity (dex): one bag-foot interaction',
    contribution:   '1 ADD',
    example:        'inside dex, outside dex, hippy, leggy',
  },
  {
    componentClass: 'Cross-body (xbody): a cross-body position',
    contribution:   '1 ADD',
    example:        'the kick portion of a clipper; the body-cross in Whirl',
  },
  {
    componentClass: 'Spin: a turn built into a base trick',
    contribution:   '1 ADD',
    example:        'osis: spin(1) + xbody(1) + stall(1) = 3 ADD',
  },
  {
    componentClass: 'Unusual surface: a catch on a body surface other than the standard toe / instep / outstep / knee',
    contribution:   '1 ADD',
    example:        'head-stall, shoulder-stall, cloud (calf), sole-stall, neck-stall, thigh catch, pincher',
  },
  // Operator / modifier contributions, applied on top of a base trick. The
  // per-operator detail (X-Dex conditions, composite readings, historical
  // names) lives on the operator reference and in Freestyle Concepts; each
  // row here gives only the component, its score and one example.
  {
    componentClass: 'Set / Uptime modifiers: Pixie, Fairy, Atomic, Quantum, Nuclear, Blurry, Furious',
    contribution:   'Pixie / Fairy / Quantum / Atomic +1; Nuclear +2; Furious +2; Blurry is scored per trick, not a fixed weight',
    example:        'quantum + osis = torque = 4 ADD',
  },
  {
    componentClass: 'Paradox and symposium: paradox pivots the hips during one dexterity, so the body switches sides around it ([PDX]); in symposium the support foot stays off the ground during the dex',
    contribution:   '+1 each',
    example:        'paradox + mirage (2) = 3 ADD',
  },
  {
    componentClass: 'Midtime body modifiers: Spinning, Ducking, Diving, Swirling, Stepping, Tapping, Gyro, Whirling, flying',
    contribution:   '+1 on most tricks',
    example:        'spinning + osis = spinning osis = 4 ADD',
  },
  {
    componentClass: 'Positional / directional cues: same-side (ss) / far / near / reverse / op',
    contribution:   '+0. These cues describe position or direction and add no ADD on their own.',
    example:        'same-side, far, near, and reverse all count as +0',
  },
];

const EDITORIAL_TRUTH_RULE =
  "When a trick's published ADD differs from what adding up its parts gives, " +
  'the published ADD is the official one; the sum only helps find where they differ.';

const INCOMPLETENESS_NOTE =
  "Some compound tricks are folk-named: they exist in the community but their " +
  "structural breakdown isn't settled yet. " +
  'They count as full tricks; their structural reading is what’s pending.';

// Disambiguates the three things the word "spin" means on this page, so the
// spin-flag primitive, the spinning operator, and the rotational-character rule
// are not read as one concept. The template follows it with a link to the
// spinning modifier page.
const SPIN_NOTE =
  '"Spin" is used three ways. A spin can be built into a base trick, as in ' +
  'osis. The spinning operator adds 1 on top of a trick, so spinning osis is 4. ' +
  'And calling a move rotational only describes it; it adds nothing.';

// How the bracketed notation relates to the score: each scoring bracket counts
// one toward the expected ADD. Not every trick has complete notation, and the
// published ADD stays the official value, so the rule promises no agreement.
const BRACKET_RULE_NOTE =
  "A trick's notation describes its movements. When execution notation " +
  'includes scoring brackets, each counts one ADD toward the expected score: ' +
  '[DEX] a dexterity, [BOD] a body move such as a spin or a duck, [XBD] a ' +
  'cross-body position, [PDX] a paradox, [DEL] a stall (the catch), [UNS] a ' +
  'catch on an unusual surface, and [XDEX] the X-Dex extra point.';

// The X-Dex is the most misread contributor. The notation decides it, so the
// page states only that rule; the template links to the X-Dex entry in
// Freestyle Concepts, which owns the detail.
const XDEX_NOTE =
  "The X-Dex is one extra point, scored only where a trick's notation carries " +
  "an [XDEX] bracket on a dexterity. It counts on its own, never as part of a modifier's score.";

// The stall is the one bracket a reader tends to assume rather than count, so
// the multiple-stall case (jump-class tricks) is named explicitly. This passage
// is also the single place the prose accounts for the bracket reading DEL: the
// notation abbreviates delay, the older word for the same catch, while every
// trick name and every other surface says stall.
const DELAY_NOTE =
  'A stall is a controlled catch, and it counts one. The notation writes it ' +
  '[DEL], from delay, the older word for the same catch. Most tricks end in a ' +
  'single stall; a jump-class trick catches in mid-flight and again on landing, ' +
  'so it shows two [DEL] brackets and counts both.';

// Composite operators: names that are shorthand for a combination, scored as
// the sum of their parts. One settled example; the operator reference carries
// the rest.
const COMPOSITE_NOTE =
  'A few operator names are shorthand for a combination, and they score as the ' +
  'sum of their parts: Nuclear is a Paradox plus a downtime Illusion, adding two.';

// ─────────────────────────────────────────────────────────────────────────
// Worked examples: six tricks, low to high
// ─────────────────────────────────────────────────────────────────────────

// Worked examples, ordered by ascending ADD, showing the additive arithmetic
// explicitly. Each teaches a different scoring idea: a single stall, a dex
// plus a stall, three primitives, an operator on a base, an explicit [XDEX],
// and two stopping depths reaching one total. Treated as educational
// accounting, not parser-truth doctrine.
const WORKED_EXAMPLES: readonly AddAnalysisWorkedExample[] = [
  {
    trickName:  'Toe-stall',
    trickSlug:  'toe_stall',
    addLabel:   '1 ADD',
    components: 'One stall on the top of the toe.',
    derivation: 'stall(1) = 1 ADD',
    whyNote:    'The simplest catch, on a standard surface. The bag comes to rest on the toe.',
  },
  {
    trickName:  'Mirage',
    trickSlug:  'mirage',
    addLabel:   '2 ADD',
    components: 'One dex and one stall: from a toe set, a foot circles the bag once, then the bag is caught on a toe.',
    derivation: 'dex(1) + stall(1) = 2 ADD',
    whyNote:    'The basic dexterity trick. Many tricks build on it, including Paradox Mirage, Atom Smasher, Blur and Witchdoctor.',
  },
  {
    trickName:  'Whirl',
    trickSlug:  'whirl',
    addLabel:   '3 ADD',
    components: 'One cross-body, one dex and one stall: the support leg circles the bag, then the bag is caught on a clipper.',
    derivation: 'xbody(1) + dex(1) + stall(1) = 3 ADD',
    whyNote:    'A rotational dex ending in an opposite clipper. Many tricks build on it, including Paradox Whirl, Spinning Whirl, Ducking Whirl, Blurry Whirl and Symposium Whirl.',
  },
  {
    trickName:  'Paradox Mirage',
    trickSlug:  'paradox_mirage',
    addLabel:   '3 ADD',
    components: 'Paradox (+1) on mirage (2).',
    derivation: 'paradox(+1) + mirage(2) = 3 ADD',
    whyNote:    'Shows how an operator stacks onto a trick. Paradox pivots the hips during the mirage\'s dex, so the body switches sides around it, and adds 1.',
  },
  {
    trickName:  'Atom Smasher',
    trickSlug:  'atom_smasher',
    addLabel:   '4 ADD',
    components: 'Atomic operator (+1) + mirage (2) + a separate [XDEX] component (+1).',
    derivation: 'atomic(+1) + mirage(2) + xdex(+1) = 4 ADD',
    whyNote:    "Atom Smasher's notation carries an [XDEX] bracket on the far Mirage dex, which adds 1 more, so it scores one above Atomic plus Mirage.",
  },
  {
    trickName:  'Mobius',
    trickSlug:  'mobius',
    addLabel:   '5 ADD',
    components: 'Gyro (+1) on torque (4), or the longer breakdown below.',
    derivation: 'gyro(+1) + torque(4) = 5 ADD   (deep form: spinning(+1) + ss(+0) + quantum(+1) + osis(3) = 5 ADD)',
    whyNote:    'Two ways of breaking down the same trick reach the same total. Players say Mobius; the longer forms name its parts.',
  },
];

// ─────────────────────────────────────────────────────────────────────────
// Why sources disagree: the three recurring reasons
// ─────────────────────────────────────────────────────────────────────────

const CLOSING_PARAGRAPHS: readonly string[] = [
  'Three recurring reasons disagreements exist:',
  'Position or score: IFPA treats same-side, far, near and reverse as cues of position or direction, adding no ADD on their own. Some other sources add points for them.',
  'Short or long names: many tricks can be broken down to more than one depth. Players use the short name; a longer breakdown names more parts. Both reach the same ADD.',
  'Changing conventions: the way operators are counted has changed over time, and some older conventions, such as rotational escalation and recursive Atomic, give different totals from today\'s.',
];

// ─────────────────────────────────────────────────────────────────────────
// Cross-link inventory
// ─────────────────────────────────────────────────────────────────────────

const CROSS_LINKS: readonly AddAnalysisCrossLink[] = [
  { label: 'Trick Dictionary',                 href: '/freestyle/tricks' },
  { label: 'Freestyle Concepts: Trick Naming & Notation', href: '/freestyle/concepts#section-notation' },
  { label: 'Freestyle Concepts: ADD Accounting',          href: '/freestyle/concepts#section-add-accounting' },
  { label: 'Freestyle History',                href: '/freestyle/history' },
];

// ─────────────────────────────────────────────────────────────────────────
// Public assembled content
// ─────────────────────────────────────────────────────────────────────────

export const FREESTYLE_ADD_ANALYSIS_CONTENT: AddAnalysisContent = {
  philosophyParagraph:    PHILOSOPHY_PARAGRAPH,
  editorialTruthRule:     EDITORIAL_TRUTH_RULE,
  incompletenessNote:     INCOMPLETENESS_NOTE,
  spinNote:               SPIN_NOTE,
  bracketRuleNote:        BRACKET_RULE_NOTE,
  xdexNote:               XDEX_NOTE,
  delayNote:              DELAY_NOTE,
  compositeNote:          COMPOSITE_NOTE,
  componentClasses:       COMPONENT_CLASSES,
  workedExamples:         WORKED_EXAMPLES,
  closingParagraphs:      CLOSING_PARAGRAPHS,
  crossLinks:             CROSS_LINKS,
};
