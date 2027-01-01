# Content authority — where each freestyle fact is owned

This document names the single authoritative source for every public freestyle
datum, so a change is made in one place and every other surface derives from it
or references it. It describes the system as it is today; it settles no doctrine
and changes no value.

## The rule

Every concept has exactly one home. Other surfaces either read from that home at
render time, are generated from it, or (where neither is practical) must be kept
consistent with it by hand and are treated as secondary. A secondary surface that
disagrees with its home is a bug, not an alternative reading.

## Authoritative sources

| Concept | Authoritative home | Secondary surfaces (must stay consistent) |
|---|---|---|
| Trick ADD value | `freestyle_tricks.adds` (database, loaded from the curator CSVs) | the per-trick breakdown in `freestyle_tricks.add_derivation`, whose total is always `adds`; the ADD-analysis page |
| Operational (execution) notation | `freestyle_tricks.operational_notation` (database) | none: the database column is the only source, for the 12 foundational moves too; `freestyle_tricks.expanded_notation` only spells a shorthand out beneath it |
| JOB notation form (`freestyle_tricks.notation`) | `freestyle/doctrine/JOB_NOTATION.md` (the semantic-label form: decomposition vs name) | this document continues to govern source priority and operational-notation truth; `JOB_NOTATION.md` governs only the label's form |
| Aliases (folk / historical / spelling) | `freestyle_trick_aliases` table (from `red_additions` aliases column + `trick_aliases.csv`) | every rendering surface reads this table; the `aliases_json` column is deprecated and no page reads it |
| Which aliases a trick's page shows | the policy in `docs/FREESTYLE.md`, "Which names a trick shows"; each alias's own setting is `freestyle_trick_aliases.alias_display` | the freestyle skills and `POSITIONAL_IDENTITY.md` point to the policy and never restate it |
| Operator / modifier ADD, structure, X-Dex | the `freestyle_trick_modifiers` registry for ADD (modifier editor), and the `freestyle_operators` table for structure and X-Dex (operator editor) | each operator's definition and reference entry in `freestyle_operators`, the registry's beginner notes, and the glossary operator text |
| Family classification | `freestyle_tricks.trick_family` (database) | the public display roster in the `freestyle_families` table (edited at `/admin/freestyle/families`; its tier rules in `freestyleFamilyTiers.ts`) and the per-trick `freestyle_tricks.family_override` column are display-only and never change the canonical column |
| ADD-analysis prose (component table, notes, worked examples, disagreement reasons) | `src/content/freestyleAddAnalysisContent.ts` | the ADD-analysis template renders it verbatim |
| Doctrine rulings (Red / curator) | `freestyle/doctrine/RED_RULINGS.md` and the rest of this directory | per-row CSV provenance cites, never restates, a ruling |

## The ADD-authority order (arithmetic-closes policy)

When a trick's published ADD, its notation bracket count, and an outside source's
number do not all agree, they are reconciled in this order:

1. **The published `adds` value is the official one.** The additive
   operator-weight arithmetic is diagnostic: it explains the number, it does not
   override it.
2. **The bracket count of the operational notation equals the published ADD.**
   This is enforced per row when a row is authored; a divergence is a data bug to
   fix, not a reading to publish. (The three core stalls carry a documented
   `[set]`-shorthand notation that is intentionally not bracket-counted.)
3. **An outside source's number is recorded, not adopted.** Where FootbagMoves or
   PassBack scores a trick differently, the platform publishes its structural
   value and records the divergence on the affected trick's source-link row in
   `freestyle_trick_source_links`: that source's `asserted_adds`, with the reason
   and any provenance in its `notes`. A cohort case is recorded on each member
   trick's row. Frequency is evidence, never authority.

The same selective-incorporation rule governs every ontology-coupled field: an
outside corpus (FootbagMoves, PassBack, footbag.org) may contribute observational
volume, alias tradition, and per-trick operational notation, but its structural
decomposition, family placement, and ADD claims are never adopted without
independent adjudication under canonical doctrine; an external label that
conflicts with a canonical decomposition becomes a folk alias, never a
replacement.

## Known duplications still to consolidate

These concepts are currently authored in more than one place. The authoritative
home is named; the secondary copies are hand-maintained and are a standing drift
risk until each is generated from, or reduced to a link to, its home. Fixing them
changes public rendering, so each is a scoped change, not a silent edit.

- **Tier-1 body-operator definitions** — authored in the operator index, the
  glossary, and `symbolicModifierEducation`. No single declared home yet.
- **The glossary ADD-accounting table** — a hand-authored copy of what
  `freestyleAddAnalysisContent.ts` owns.
- **Notation-token definitions** — authored in the glossary, the operators page,
  and the notation article.
- **Family cards** — `glossaryFamilyCards` is authored independently of the
  public-families / tier rosters.

Consolidating these four is tracked as active work in the maintainers' private tracker.
