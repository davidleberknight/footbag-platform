// Role-aware notation rendering: service-layer shape.
//
// Reads the existing `notation` field on a freestyle_tricks row and produces
// a list of role-classified tokens for the trick-detail template. Display-
// only: never affects ADD math or asserted_adds.
//
// Architectural notes:
//   - Hybrid registry: static sets here in TS for vocabulary
//     not in the DB (rotation, direction, delay/unusual surface, body
//     component, footedness, multiplicity, suffix); DB-driven lookups
//     for modifier slugs+types and core-family slugs+aliases.
//   - Restraint principle: only the four primary roles
//     (core_family, set, rotation, modifier) carry color saturation. Others
//     render muted; unresolved is amber dashed (NOT red error styling).

import {
  FreestyleTrickRow, FreestyleTrickModifierRow, FreestyleTrickAliasRow,
} from '../db/db';

export type NotationRole =
  | 'core_family'
  | 'set'
  | 'rotation'
  | 'modifier'
  | 'delay_surface'
  | 'unusual_surface'
  | 'directionality'
  | 'body_component'
  | 'footedness'
  | 'multiplicity'
  | 'suffix'
  | 'unresolved';

export interface NotationToken {
  text:    string;        // verbatim token from the input (preserved casing)
  role:    NotationRole;  // machine-readable role (underscore form: 'core_family')
  cssRole: string;        // CSS-class-suffix form (hyphenated: 'core-family')
  label:   string;        // educational tooltip text (see ROLE_LABELS)
}

export interface NotationDisplay {
  rawNotation: string;
  tokens:      NotationToken[];
}

// ── Static token sets ─────────────────────────────────────────────────────
// Tokens stored UPPERCASE here to match the authored notation casing.

const ROTATION_TOKENS = new Set([
  'SPINNING', 'INSPINNING', 'SWIRLING', 'WHIRLING', 'GYRO',
]);

const DIRECTION_TOKENS = new Set([
  'REV', 'REVERSE',
]);

// The surface groups follow the IFPA freestyle rules: the normal kicking
// surfaces (inside, outside, toe, knee) and the clipper are delay surfaces;
// any other surface is unusual, and a catch on the upper body is unusual
// and never a delay.
const DELAY_SURFACE_TOKENS = new Set([
  'CLIPPER', 'TOE', 'INSIDE', 'KNEE', 'OUTSIDE',
]);

const UNUSUAL_SURFACE_TOKENS = new Set([
  'SOLE', 'HEEL', 'HEAD', 'NECK', 'SHOULDER', 'FOREHEAD', 'CLOUD', 'THIGH', 'PINCHER',
]);

// ── Static token sets ──────────────────────────────────────────────────────

const FOOTEDNESS_TOKENS = new Set([
  'SAME', 'OP', 'IN', 'OUT',
]);

const MULTIPLICITY_TOKENS = new Set([
  'DOUBLE', 'TRIPLE', 'QUADRUPLE', 'QUINTUPLE',
]);

const SUFFIX_TOKENS = new Set([
  'STALL', 'KICK',
]);

const BODY_COMPONENT_RE = /^\[[A-Z]+\]$/;

// A word the renderer classifies before it looks at the modifier registry. A
// modifier with this name would always render as that word, so the modifier
// editor refuses it.
export function isFixedNotationWord(word: string): boolean {
  const upper = word.toUpperCase();
  return [
    MULTIPLICITY_TOKENS, FOOTEDNESS_TOKENS, DIRECTION_TOKENS, SUFFIX_TOKENS,
    ROTATION_TOKENS, DELAY_SURFACE_TOKENS, UNUSUAL_SURFACE_TOKENS,
  ].some((set) => set.has(upper));
}

// ── Educational tooltip text (worded to match the execution-notation renderer's tooltips) ─

const ROLE_LABELS: Record<NotationRole, string> = {
  core_family:      'Base trick family',
  set:              'Set modifier',
  rotation:         'Rotation modifier',
  modifier:         'Body modifier',
  delay_surface:    'Delay surface',
  unusual_surface:  'Delay surface (non-standard)',
  directionality:   'Direction prefix',
  body_component:   'Body-component flag',
  footedness:       'Footedness indicator',
  multiplicity:     'Repetition prefix',
  suffix:           'Surface suffix',
  unresolved:       'Unrecognized, community notation may be evolving',
};

// Per-token tooltip overrides. Harmonized with the operational renderer's
// WORD_TOKEN_LABELS for consistency. Ambiguous tokens (WHIRL, SWIRL, SAME,
// OP, IN, OUT, TOE) carry layer-disambiguated wording so the same token reads
// distinctly across the semantic and operational layers. Keyed UPPERCASE for
// case-insensitive lookup; bracket-form body-component flags handled
// separately below. An operator's or base trick's label holds its wording and an
// optional closing note in parentheses, never its ADD: an administrator can change
// an ADD, so the figure is read from the dictionary as the label is drawn.
// Barraging is never scored in its own right, so it names what is.
const WORD_TOKEN_LABELS: Record<string, string> = {
  // ── Base trick families (core_family) ─────────────────────────────────
  WHIRL:     'Whirl, base trick family',
  MIRAGE:    'Mirage, base trick family',
  OSIS:      'Osis, base trick family',
  TORQUE:    'Torque, base trick family (quantum osis)',
  BUTTERFLY: 'Butterfly, base trick family',
  EGGBEATER: 'Eggbeater, base trick family (atomic legover)',
  LEGOVER:   'Legover, base trick family',
  PICKUP:    'Pickup, base trick family',
  BLENDER:   'Blender, base trick family (whirling osis)',
  DRIFTER:   'Drifter, base trick family',
  BARFLY:    'Barfly, base trick family',
  SWIRL:     'Swirl, base trick family',

  // ── Body modifiers (modifier) ─────────────────────────────────────────
  PARADOX:   'Paradox, dex relationship',
  SYMPOSIUM: 'Symposium, body modifier',
  DUCKING:   'Ducking, body modifier',
  STEPPING:  'Stepping, set modifier',
  TAPPING:   'Tapping, body modifier (distinct from Stepping)',
  DIVING:    'Diving, body modifier',
  BARRAGING: 'Barraging, a historical naming pattern for Furious-set structures, not a separately scored operator; where a trick is ruled Furious, ADD decomposition uses Furious (+2)',
  WEAVING:   'Weaving, ducking launch set (carried by the duck its launch incorporates)',
  MIRAGING:  'Miraging, historical mirage-family nickname (not a canonical set)',
  BACKSIDE:  'Backside, body modifier (Symposium-equivalent)',
  TERRAGING: 'Terraging, body modifier',
  XDEX:      'X-Dex (scored only where the notation carries [XDEX])',

  // ── Rotation modifiers (rotation) ─────────────────────────────────────
  SPINNING:   'Spinning, rotation modifier',
  WHIRLING:   'Whirling, rotation modifier (underlies Blender)',
  SWIRLING:   'Swirling, whirl-and-swirl launch set',
  BLAZING:    'Blazing, whirl-chassis launch set (an uptime whirl the following trick is performed off of)',
  INSPINNING: 'Inspinning, rotation modifier (distinct from Spinning)',
  GYRO:       'Gyro, rotation modifier (underlies Mobius)',

  // ── Set modifiers (set) ───────────────────────────────────────────────
  BLURRY:   'Blurry, set modifier',
  ATOMIC:   'Atomic, set modifier',
  NUCLEAR:  'Nuclear, set modifier (Paradox + Illusion)',
  QUANTUM:  'Quantum, set modifier',
  PIXIE:    'Pixie, set modifier',
  FAIRY:    'Fairy, set modifier',
  FURIOUS:  'Furious, set modifier (two-dex set)',
  POGO:     'Pogo, set modifier',
  SHOOTING: 'Shooting, set modifier',
  ROOTED:   'Rooted, set modifier (held position)',

  // ── Delay surfaces ────────────────────────────────────────────────────
  CLIPPER: 'Clipper, delay surface (foundational stall)',
  TOE:     'Toe (semantic), delay surface',
  KNEE:    'Knee, delay surface',
  INSIDE:  'Inside, delay surface',
  OUTSIDE: 'Outside, delay surface',

  // ── Unusual surfaces ──────────────────────────────────────────────────
  SOLE:     'Sole, unusual delay surface',
  HEEL:     'Heel, unusual delay surface',
  HEAD:     'Head, unusual surface (upper body)',
  CLOUD:    'Cloud, unusual delay surface (back of shin)',
  NECK:     'Neck, unusual surface (upper body)',
  SHOULDER: 'Shoulder, unusual surface (upper body)',
  FOREHEAD: 'Forehead, unusual surface (upper body)',
  THIGH:    'Thigh, unusual delay surface (bag held between the thighs)',
  PINCHER:  'Pincher, unusual delay surface (bag held in the crook of the leg)',

  // ── Direction prefixes ────────────────────────────────────────────────
  REV:     'Rev, reverse-direction prefix',
  REVERSE: 'Reverse, direction prefix',

  // ── Footedness (semantic context, layer-disambiguated) ───────────────
  SAME: 'Same (semantic), same-foot indicator',
  OP:   'Opposite (semantic), opposite-foot indicator',
  IN:   'In (semantic), inward-arc indicator',
  OUT:  'Out (semantic), outward-arc indicator',

  // ── Multiplicity prefixes ─────────────────────────────────────────────
  DOUBLE:    'Double, repetition prefix',
  TRIPLE:    'Triple, repetition prefix',
  QUADRUPLE: 'Quadruple, repetition prefix',
  QUINTUPLE: 'Quintuple, repetition prefix',
};

// Body-component bracket flags (rare in semantic but possible).
const BODY_COMPONENT_LABELS: Record<string, string> = {
  '[DEX]':  'DEX, dexterity component (controlled flick)',
  '[DEL]':  'DEL, delay component (stall landing)',
  '[BOD]':  'BOD, body-position component',
  '[XBD]':  'XBD, cross-body component',
  '[PDX]':  'PDX, Paradox-relationship marker',
  '[XDEX]': 'XDEX, X-Dex (conditional +1; scored only where [XDEX] is present)',
};

// ── Caller-supplied lookup context ────────────────────────────────────────

export interface NotationLookupContext {
  bySlug:        Map<string, FreestyleTrickRow>;
  aliasToSlug:   Map<string, string>;
  // Modifier lookup excludes tokens already classified by the static rotation
  // set, so SPINNING resolves as rotation and never as a body modifier.
  modifierBySlug: Map<string, FreestyleTrickModifierRow>;
}

export function buildNotationLookupContext(
  allDictRows:    FreestyleTrickRow[],
  allModifiers:   FreestyleTrickModifierRow[],
  allAliases:     FreestyleTrickAliasRow[],
): NotationLookupContext {
  const bySlug         = new Map<string, FreestyleTrickRow>();
  const aliasToSlug    = new Map<string, string>();
  const modifierBySlug = new Map<string, FreestyleTrickModifierRow>();

  for (const r of allDictRows)   bySlug.set(r.slug.toLowerCase(), r);
  for (const a of allAliases)    aliasToSlug.set(a.alias_text.toLowerCase().trim(), a.trick_slug);
  for (const m of allModifiers)  modifierBySlug.set(m.slug.toLowerCase(), m);

  return { bySlug, aliasToSlug, modifierBySlug };
}

// ── Classification (per token, single-pass first-match-wins) ──────────────

function classifyToken(
  raw: string,
  ctx: NotationLookupContext,
): { role: NotationRole; resolvedName: string | null } {
  // 1. Bracketed body component,single-token bracket pair (e.g. [DEX]).
  if (BODY_COMPONENT_RE.test(raw))            return { role: 'body_component',  resolvedName: null };
  // 2. Multiplicity prefix.
  if (MULTIPLICITY_TOKENS.has(raw))           return { role: 'multiplicity',    resolvedName: null };
  // 3. Footedness markers.
  if (FOOTEDNESS_TOKENS.has(raw))             return { role: 'footedness',      resolvedName: null };
  // 4. Directionality.
  if (DIRECTION_TOKENS.has(raw))              return { role: 'directionality',  resolvedName: null };
  // 5. Surface-suffix (STALL, KICK).
  if (SUFFIX_TOKENS.has(raw))                 return { role: 'suffix',          resolvedName: null };
  // 6. Rotation registry (must precede modifier,SPINNING wins as rotation).
  if (ROTATION_TOKENS.has(raw))               return { role: 'rotation',        resolvedName: null };
  // 7. Delay surface registry.
  if (DELAY_SURFACE_TOKENS.has(raw))          return { role: 'delay_surface',   resolvedName: null };
  // 8. Unusual surface registry.
  if (UNUSUAL_SURFACE_TOKENS.has(raw))        return { role: 'unusual_surface', resolvedName: null };

  // 9. DB-driven: modifier registry (split set vs body modifier).
  const lowered = raw.toLowerCase();
  const mod = ctx.modifierBySlug.get(lowered);
  if (mod) {
    return {
      role:         mod.modifier_type === 'set' ? 'set' : 'modifier',
      resolvedName: null,
    };
  }

  // 10. DB-driven: core family (direct slug match).
  if (ctx.bySlug.has(lowered)) {
    return { role: 'core_family', resolvedName: lowered };
  }

  // 11. DB-driven: alias resolution to a slug (e.g. ATW → around-the-world).
  const aliased = ctx.aliasToSlug.get(lowered);
  if (aliased && ctx.bySlug.has(aliased.toLowerCase())) {
    return { role: 'core_family', resolvedName: aliased.toLowerCase() };
  }

  // 12. Fallback.
  return { role: 'unresolved', resolvedName: null };
}

// The ADD the dictionary holds for a token: what an operator adds, or what a base
// trick is worth. Null when it holds none, so no unrecorded figure is printed.
function addFigure(
  word: string,
  role: NotationRole,
  resolvedName: string | null,
  ctx: NotationLookupContext,
): string | null {
  if (role === 'core_family') {
    const adds = ctx.bySlug.get(resolvedName ?? '')?.adds;
    return adds && Number.isFinite(Number(adds)) ? `${adds} ADD` : null;
  }
  if (role !== 'set' && role !== 'modifier' && role !== 'rotation') return null;
  const bonus = ctx.modifierBySlug.get(word.toLowerCase())?.add_bonus;
  if (bonus === undefined || word === 'BARRAGING') return null;
  return bonus === 0 ? '0 ADD' : `+${bonus} ADD`;
}

/** The label with the figure in its closing parentheses, ahead of any note. */
function withAddFigure(label: string, figure: string | null): string {
  if (figure === null) return label;
  const noted = /^(.*) \((.*)\)$/.exec(label);
  return noted ? `${noted[1]} (${figure}; ${noted[2]})` : `${label} (${figure})`;
}

// ── Public shape function ────────────────────────────────────────────────

/**
 * Tokenize the notation by whitespace and classify each token. Returns null
 * when the input is null/empty/whitespace.
 *
 * For `core_family` tokens the tooltip resolves to the canonical slug:
 *   'WHIRL'     → 'Core trick family: whirl'
 *   'ATW'       → 'Core trick family: around-the-world'   (alias resolution)
 * Other roles use the static label without per-token enrichment.
 */
export function shapeNotationDisplay(
  notation: string | null | undefined,
  ctx:      NotationLookupContext,
): NotationDisplay | null {
  if (typeof notation !== 'string') return null;
  const trimmed = notation.trim();
  if (trimmed.length === 0)         return null;

  const rawTokens = trimmed.split(/\s+/).filter(t => t.length > 0);
  if (rawTokens.length === 0)       return null;

  const tokens: NotationToken[] = rawTokens.map(text => {
    const { role, resolvedName } = classifyToken(text, ctx);
    // Per-token label preference order:
    //   1. WORD_TOKEN_LABELS[UPPER(text)],per-token override plus its stored ADD
    //   2. BODY_COMPONENT_LABELS[text]   ,bracketed body-component flags
    //   3. ROLE_LABELS[role] + resolved  ,core_family with slug suffix
    //   4. ROLE_LABELS[role]             ,generic role fallback
    const upper = text.toUpperCase();
    const wordLabel = WORD_TOKEN_LABELS[upper];
    const bracketLabel = role === 'body_component' ? BODY_COMPONENT_LABELS[text] : undefined;
    const baseLabel = ROLE_LABELS[role];
    const fallback = role === 'core_family' && resolvedName
      ? `${baseLabel}: ${resolvedName}`
      : baseLabel;
    const label = wordLabel !== undefined
      ? withAddFigure(wordLabel, addFigure(upper, role, resolvedName, ctx))
      : bracketLabel ?? fallback;
    return { text, role, cssRole: role.replace(/_/g, '-'), label };
  });

  return { rawNotation: trimmed, tokens };
}
