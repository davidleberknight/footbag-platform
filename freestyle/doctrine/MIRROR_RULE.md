# The ducking-mirror rule (zulu, weaving)

Zulu and Weaving are platform-tracked ducking sets whose launch incorporates the
ducking movement; the mechanics after the duck are the base trick, unchanged. The
evidence pass behind this rule is
`exploration/zulu-weaving-notation-2026-06-27/PROMOTION_BATCH_DRAFT.md`.

## The rule

A Zulu or Weaving compound = the matching **Ducking** compound — identical base dex
chain, identical `DUCK [BOD]`, identical ADD — plus a non-scoring annotation for the
one distinguishing launch detail:

- **Zulu**: `(across body)` immediately before the duck (the across-body launch
  path).
- **Weaving**: `(same foot)` on the terminal (the same-foot catch).

Both annotations are unbracketed and non-scoring, in the manner of the existing
`(plant foot)` annotation on wrap / walk-over. Everything else — the launch token
(`TOE` or `SET`), the `DUCK [BOD]` body token, the entire base dex chain after the
duck, the terminal `[DEL]`, and the ADD value — is copied verbatim from the
`ducking_<base>` exemplar.

## Why the ADD is inherited, not new

Weaving's modifier registration already equated its compounds with the ducking
compounds (weaving clipper = ducking clipper, weaving butterfly = ducking
butterfly, same values), demonstrating that the distinguishing launch detail is
ADD-neutral for Weaving. Zulu is the sibling ducking set and takes the same equality
by ruling; its modifier row is registered alongside weaving's in
`freestyle/inputs/base_dictionary/trick_modifiers.csv` so the ADD math derives Zulu compounds
as base plus the duck, equal to the Ducking compound. Operator values live in the
`freestyle_operators` table and the modifier registry, not here.

## Applied scope

The full single-modifier base layer is canonical under this rule: twelve bases
(mirage, clipper, legover, butterfly, whirl, osis, drifter, pickup, illusion, guay,
double-leg-over, toe-stall) times Zulu and Weaving, each mirroring its live
`ducking_<base>` exemplar, with bracket-count == ADD verified per row, and each set's
encyclopedia examples deriving from the modifier links.

## Extension to multi-operator stacks

The mirror generalizes: a zulu/weaving OPERATOR STACK authors mechanically from the
matching canonical **ducking** stack, inheriting its chassis and ADD the same way —
zero new assumptions. The gate is the mirror's existence:

- a stack whose matching ducking stack is canonical authors mechanically;
- a stack whose ducking mirror is not yet canonical is held, and authors when its
  ducking parent lands (the parent authors first; the mirror then inherits).

## Held cases

- Multi-modifier compositions whose ducking mirror is not yet canonical (each
  unblocks when its parent lands).
- Folk names and positional variants over zulu/weaving structures (identity work,
  governed by the alias and positional doctrines, not by this rule).
- The more complex ducking compounds themselves (paradox / symposium / swirl / jump
  / barfly / reverse variants) where the ducking parent is not yet authored.
- What defines Weaving and Zulu is an open question with the rules expert, and eight
  Weaving formulas may not agree with their `(same foot)` mark (`RED_QUEUE.md`). No
  formula changes until it is ruled.

## Notation of the distinguishing detail (settled)

The distinguishing launch detail stays a non-scoring parenthetical annotation, not a
formal notation token. This is a settled curator decision, and it matches the
existing `(plant foot)` precedent on wrap and walk-over: an unbracketed note records
an execution nuance without entering the scoring grammar, so bracket-count still
equals ADD and nothing in the scoring path can count it.

No new token is introduced for the across-body launch or the same-foot catch, and
the structural `SAME` / `OP` side markers are not repurposed to encode them. The
once-considered candidate of flipping Weaving's terminal side from the ducking
exemplar's `OP` to `SAME` is declined: it would overload markers a reader and the
parser rely on for the terminal side, break this rule's copy-the-ducking-exemplar
invariant, and have no analog for Zulu's across-body launch, leaving the two siblings
encoding their distinguishing detail differently. The annotation form keeps them
consistent and invents no syntax. No trick data, notation row, parser behavior, or
ADD value changes under this decision.
