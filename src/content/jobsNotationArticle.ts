/**
 * jobsNotationArticle.ts
 * ======================
 *
 * Ben Job's 1995 notation proposal, the source for the freestyle compositional
 * grammar, as content for an ordinary site page. The words are the author's;
 * only spelling slips are corrected and the mail header and greeting are left
 * out. The explanation of the symbols and the worked examples are held as rows,
 * so the page lays them out as tables.
 *
 * Per the codified notation-tradition exception, naming Ben Job is permitted.
 */

export const JOBS_NOTATION_ARTICLE_TITLE = 'By the Way, Not the Name';

/** A worked example. `slug` is the dictionary trick it names, where there is one. */
export interface JobsNotationExample {
  name: string;
  notation: string;
  slug?: string;
}

export const JOBS_NOTATION_ARTICLE = {
  opening: [
    'This paper presents a notation for describing footbag tricks and representing the relationships that exist between them. Additionally, it presents the means for generating a comprehensive list of possible variations.',
    'Break a trick down. You get a series of movements preceded by a set and followed by a catch (or kick). The set and catch options are few and easily listable. The series of movements, though allowing of more variation, are similarly listable. Represented as a formula, this information provides us with the means to logically generate trick variations. As the precision of the formula increases, that is, as more of the finite number of basic movements are incorporated into the formula, we approach the specification of every trick possible. Consider the following:',
  ],
  baseFormula:
    '(toe | clip) >\n[(same | op)(in | out) dexterity]* >\n(same | op)(toe | clip)',
  symbols: [
    { symbol: 'same, op', meaning: 'always relative to the leg previously referred to' },
    { symbol: 'in', meaning: 'inside' },
    { symbol: 'out', meaning: 'outside' },
    { symbol: '|', meaning: 'choice ("or")' },
    { symbol: '[ ]', meaning: 'enclosed dex is optional' },
    { symbol: '>', meaning: 'followed by' },
    { symbol: '*', meaning: 'the preceding term can occur/re-occur 0 or more times' },
  ],
  afterSymbols:
    'From this simple formula, most non-modified leg dexterities can be derived. Because of the structure of the formula, a "truth table" of moves can be generated, leaving no move undiscovered.',
  // Every example below is the 1995 notation as written, inconsistencies
  // included; none is changed to match today's dictionary notation.
  firstExamples: [
    { name: 'Clipper to Clipper', notation: 'clip > op clip' },
    { name: 'Mirage', notation: 'toe > op in dex > op toe', slug: 'mirage' },
    { name: 'Paradox Dbl Legover', notation: 'clip > same in dex > op out dex > same toe', slug: 'paradox_double_leg_over' },
    { name: 'Flurry', notation: 'clip > op in dex > same in dex > op out dex > same toe', slug: 'flurry' },
  ] as JobsNotationExample[],
  modifiersIntro:
    'Only slight modifications are needed to account for other modifiers and their associated possibilities. For example, Pogo, Symposium, Spinning, and Gyro moves can be formed by adding "(no plant while)" and "(forward | backward) spin". The formula,',
  modifierFormula:
    '(toe | clip) >\n[(no plant while)]\n[(same | op)(in | out) dexterity | (for | back) spin]* >\n(same | op)(toe | clip)',
  modifierExampleIntro: 'describes variations such as:',
  modifierExamples: [
    {
      name: 'Pogo Paradox Symposium Blur',
      notation: 'clip > (no plant while) op in dex > op in dex > (no plant while) op in dex > op toe',
    },
  ] as JobsNotationExample[],
  closing:
    'The set and catch options can be filled in with all the choices: inside, outside, knee, the unusual surfaces. What elements that may comprise a trick have yet to be accounted for? Just a few: stomping ["(both legs plant)"], blind, hop-over, carry (Wrap), duck, dive, jumping/flying, Swirl/Twirl cross-body dex, swing (Pendulum, Rake). Not many other types of primitive movements exist. Since the acceptable tricks are just combinations of these primitives; and since each primitive may be easily implemented within the formula; the possibility of a master formula for all tricks becomes complete.',
  legNote: 'Note: "same", "op" and "no plant" are relative to the leg previously referred to.',
  moreExamples: [
    { name: 'Ripwalk', notation: 'clip > op in dex > op out dex > op clip', slug: 'ripwalk' },
    { name: 'Double Over Down', notation: 'toe > same out dex > same out dex > op clip', slug: 'double_over_down' },
    { name: 'Eggbeater', notation: 'toe > op out dex > op out dex > same toe', slug: 'eggbeater' },
    { name: 'Symposium Mirage', notation: 'toe > (no plant while) > op in dex > op toe', slug: 'symposium_mirage' },
    { name: 'Symposium Whirl', notation: 'toe > (no plant while) > op in dex > op clip', slug: 'symposium_whirl' },
    { name: 'Pdx Blur', notation: 'clip > same in dex > op in dex > op toe', slug: 'paradox_blur' },
    { name: 'Barfly', notation: 'clip > same out dex > same out dex > op clip', slug: 'barfly' },
    { name: 'Double Pickup', notation: 'clip > op in dex > same in dex > same toe', slug: 'double_pickup' },
    { name: 'Dada Curve', notation: 'clip > op in dex > (no plant while) op out dex > op clip', slug: 'dada_curve' },
    { name: 'Gyro Ripwalk', notation: 'clip > (back)spin > same in dex > op out dex > op clip' },
  ] as JobsNotationExample[],
};
