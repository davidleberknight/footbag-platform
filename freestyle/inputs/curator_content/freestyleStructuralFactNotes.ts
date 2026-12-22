// Staged curator content: loader 28a seeds these notes into
// freestyle_trick_modifiers.beginner_note on every rebuild, and the app reads
// the column, edited in the modifier editor. Deleted with the pipeline at cutover.
/**
 * Beginner-facing one-line notes for the structural-fact block on trick-detail
 * pages (the "Modifier(s)" row). Plain English, glossary-tooltip brevity: one
 * sentence, no notation tokens, no curator/process language.
 *
 * Sourcing: the entries for modifiers that carry a curator feel-card `feel`
 * string are paraphrased from that human-authored copy with the remaining
 * notation jargon ("X-dex", "PS X shorthand", etc.) removed. The entries marked
 * NEEDS-CURATOR below are derived for well-defined operators that lack curator
 * copy; they state only the established, uncontested mechanic and should be
 * confirmed by the curator. Frontier / undefined operators (terraging,
 * surfing, floating, splicing, warping, backside, shooting) are intentionally
 * absent: their mechanics are not settled, so no note is shown rather than a
 * guessed one.
 */
export const MODIFIER_BEGINNER_NOTES: ReadonlyMap<string, string> = new Map([
  // ── Paraphrased from curator feel cards (jargon removed) ──
  ['pixie',      'From a toe set, the foot that set the bag circles it once, from inside to outside, before the trick begins.'],
  ['fairy',      'From a toe set, the foot that set the bag circles it once, from outside to inside, before the trick begins.'],
  ['stepping',   'From a clipper set, the other foot circles the bag from inside to outside, then plants and becomes the support foot.'],
  ['atomic',     'From a toe set, the other foot circles the bag once, from outside to inside, before the trick begins (+1). An X-Dex, where marked, counts separately in the dictionary’s breakdown.'],
  ['quantum',    'From a toe set, the other foot circles the bag once, from inside to outside, before the trick begins (+1).'],
  ['blurry',     'Stepping momentum combined with a paradox side-change.'],
  ['nuclear',    'From a clipper set, the same foot circles the bag once, from outside to inside, while the hips pivot so the body switches sides (+2).'],
  // No 'barraging' entry: it is a legacy name for the Furious set, not an
  // active operator, so it never earns a structural-fact chip of its own.
  ['furious',    'From a clipper set, the other foot circles the bag twice, both from inside to outside, before the trick begins (+2).'],
  ['paradox',    'A hip pivot during a dex that switches your body to the other side without changing the foot that set the bag.'],
  ['spinning',   'A full-body turn carried through the middle of the trick.'],
  ['ducking',    'A head dip near the top so the bag passes around the neck.'],
  ['symposium',  'You jump off your supporting foot, circle the bag with that same leg and land back on it.'],

  // ── Well-defined operators with no curator feel card (NEEDS-CURATOR review) ──
  ['gyro',       'A half body turn carried into the middle of the trick, on the same foot that set the bag.'],
  ['diving',     'A duck where the bag passes over the opposite side of the neck and comes back down on the side it started from.'],
  ['weaving',    'A duck where the bag passes over the same side of the neck and comes back down on the side it started from.'],
  ['zulu',       'A duck where the bag passes over the opposite side of the neck and comes down on the other side.'],
  ['swirling',   'From a clipper set, the same foot swirls the bag across the body before the trick begins (+1).'],
  ['inspinning', 'A forward body turn carried through the middle of the trick.'],
  ['whirling',   'A rotation modifier: a rotational opening run before the base (whirling osis is the blender).'],
  ['tapping',    'From a toe set, the other foot circles the bag once, from outside to inside, and the trick continues from there (+1).'],
  ['sailing',    'From a toe set, the foot that set the bag circles it from inside to outside, then the other foot circles it from outside to inside, before the trick begins (+2).'],
  ['railing',    'Sailing done rooted, adding the same 2 ADD as Sailing.'],
]);

export function resolveModifierBeginnerNote(slug: string): string | null {
  return MODIFIER_BEGINNER_NOTES.get(slug) ?? null;
}
