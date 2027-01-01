# Red rulings ledger

The expert rulings in effect for the freestyle dictionary, and where each one's
canonical home is. Rules expert Red Husted's answers arrived in a numbered
correspondence series ("pt" batches) and later consolidated waves; the verbatim
transcripts and follow-up notes (`red-correction*-pt*.txt`, `red-followup-*.md`)
are person-attributed correspondence held in the maintainers' private
repository, while the derived per-batch adjudication logs stay frozen in
`legacy_data/inputs/curated/tricks/` (`red_corrections_pt*.csv`,
`red_corrections_consolidated.csv`). This ledger
summarizes the rulings IN FORCE — it does not restate every per-row note; the
per-row provenance lives where each ruling is applied.

## Where rulings live

- **Operator ADD values, structure, X-Dex behavior:**
  the modifier registry is the single authority for ADD (seeded before cutover by
  `freestyle/inputs/base_dictionary/trick_modifiers.csv`), and the
  `freestyle_operators` table for structure and X-Dex. This ledger names
  which operators carry expert rulings; it never duplicates their values.
- **Per-row rulings (identities, equivalences, ADDs, structures):** the provenance
  notes on the rows themselves in
  `freestyle/inputs/curated/tricks/red_additions_2026_04_20.csv` and
  `red_corrections_2026_04_20.csv`, each citing its pt batch.
- **Family and identity doctrine:** the sibling documents in this directory
  (`DOWN_FAMILY.md`, `POSITIONAL_IDENTITY.md`, `MIRROR_RULE.md`,
  `OPERATOR_DERIVATIONS.md`).
- **Who rules what** (curator ruling, 2026-11-23): the rules expert rules footbag
  doctrine, meaning what a movement physically is, how it scores, and what a word
  means in the movement. The curator owns the site's notation: how a ruled
  movement is written, which syntax a terminal or path takes, and whether the
  notation can express a distinction. Whether an old folk name stays as an
  alternate name is a curator decision; what its words mean in the movement is the
  rules expert's.

## Supersession method

A later Red statement supersedes an earlier one, and both are preserved in the row
note — the trail is never erased. Expert answers override all inferred
decomposition; inference that fails to close is deferred, never silently "fixed".
Where Red's wording clashes with the schema's terms (for example calling a modifier
a "base"), the mismatch is raised as a governance question rather than resolved by
silently reshaping either side.

## Structural doctrine in force

- **Frontier and combo compatibility** (Frontier paper answer). The frontier of
  unhit tricks and combos is too vast to enumerate, so the encyclopedia never
  publishes a bounded list of what has not been hit. "Physically impossible" is not
  a permanent category, because future players may make currently unimaginable
  things possible; any ceiling statement is dated, never final. The one hard, useful
  distinction is combo compatibility: whether the terminal contact and state of one
  move can feed the required entry and contact of the next. Fog does not chain into
  Blurry Whirl because Fog ends on a toe stall and Blurry Whirl requires a clipper
  entry, so the link is state-transition incompatible, not impossible. Canonical
  home: `freestyle/doctrine/papers/4_Frontier.md`.
- **Direction is structural, not a qualifier** (pt6). A direction-reversed move is
  its own canonical entry: mirage ≠ illusion, spinning ≠ inspinning, ATW ≠
  reverse-ATW, drifter ≠ reverse-drifter. `reverse` is never a modifier row.
  Within-trick CW/CCW execution variants the community treats as one trick stay one
  row.
- **Toe-dexterity catch foot reads by component-relative side markers** (maintainer
  ruling on the four-atom correction). Each `SAME` / `OP` side marker in the
  operational notation is read against the previous side-bearing component, not a
  fixed setting foot, so two opposite markers chain back to the setting foot. The
  four basic toe dexterities split by catching foot: mirage and illusion (two `OP`
  markers) return to the setting toe and the dexing leg does not catch; pickup and
  legover (`OP` dex, `SAME` catch) are caught by the dexing foot. The four set-entry
  and multi-dex compounds resolve by the same chain: pixie-mirage and fairy-mirage
  catch on the setting toe (their teaching prose corrected from "opposite toe"),
  while quantum-mirage and pixie-same-side-illusion catch on the opposite (dexing)
  toe (their prose already correct). Canonical home: the per-component marker rule
  in `POSITIONAL_IDENTITY.md`.
- **What five notation marks mean** (curator ruling, 2026-12-29). Each line below is
  the approved public wording, followed by its evidence. A mark's own meaning is kept
  apart from the mechanics a complete formula implies and from habits of the current
  dictionary.
  - "`(back)` or `(front)` before SPIN says which side of your body passes the bag
    first as you turn: your back or your chest." Original source: the 1995 JOB article
    writes "(forward | backward)spin". Expert ruling: inspinning differs from spinning
    in rotation direction (pt14). Site: agrees with the Spinning and Inspinning
    definitions.
  - "(plant) indicates that a foot is placed on the ground at this point in the trick.
    Not every plant is explicitly written in the notation." Original source: the
    footbag.org move list writes `(plant)` and explains it in words on Haze ("a plant
    after the first dex"). The 1995 article has no such mark; it proposes only "(both
    legs plant)", for stomping. No expert ruling defines the mark in general; the one on
    Spyro says which foot plants there.
  - "SWING indicates a swinging movement of the leg while carrying the bag on the foot,
    as in Pendulum and Rake." Original source: the 1995 article lists "swing (Pendulum,
    Rake)" among the primitive movements. Dictionary: fits all seven uses, Pendulum,
    Rake and five Whirling Rake tricks. No expert ruling.
  - "`(across body)` before a duck means the bag travels across your body, under your
    chin, before you duck." Expert definition: "a ducking set where the bag travels
    across the body, under the chin, before the duck", attributed to the rules expert in
    a June 2026 audit note; his original message was not found. No original source uses
    the mark. Confirmation is asked in `RED_QUEUE.md`.
  - "`(no plant while)` means the leg referred to just before it does not plant during
    the step that follows." Original source: the 1995 article, "'same', 'op' and 'no
    plant' are relative to the leg previously referred to". The jump, the landing and
    which leg circles the bag come from the rest of the formula, not from the mark.

  `>>` and `(same foot)` have no approved meaning; both are in `RED_QUEUE.md`. The
  Royale ruling's "no-plant links" is not a general definition of `>>`.
- **Double-drifter cells preserve the drifter lead** (maintainer ruling). High Plains
  Drifter and Toe Double Drifter are the clipper-set and toe-set cells of one
  double-drifter structure; both keep the drifter base's opposite-side inward lead dex
  (`OP IN`). High Plains Drifter's lead was corrected from `SAME IN` to `OP IN` to match
  its footbag.org source and the toe-set sibling; names, clipper terminal, and 4 ADD
  unchanged. Home: the high-plains-drifter operational-notation correction, regression
  in `tests/unit/freestyle-drifter-paradon-doctrine.test.ts`.
- **Mind Bender is Ducking Paradox Blender** (curator ruling). FootbagMoves gives
  Ducking Paradox Blender as Mind Bender's technical name and the Stanford list
  writes "Ducking Paradox Blender (Mind Bender)"; the second row had no source of
  its own. The two are folded into Mind Bender, which takes the `OP IN` dexterity
  footbag.org's Stepping Ducking Paradox Blender writes, and shows Ducking Paradox
  Blender as its structural name. Home: the identity-folds sweep.
- **A scored lead no operator names is a leading dexterity** (curator ruling).
  Where a trick's notation scores an inward dexterity in front of its chassis
  that no registered operator names (the "miraging" lead, which carries no
  registry weight), its breakdown writes it as "leading dexterity(+1)":
  Armageddon, Big Apple Sauce, Mofly, Paratoxic, Spinning Miraging Symposium
  Torque. A trailing swirl dexterity is written "out dex(1)", as Double Over
  Down Swirl and Pixie Quantum Double Over Down Swirl do. Home: the curated
  formulas, regression in `tests/unit/freestyle-resolved-formula-arithmetic.test.ts`.
- **Flying is an unnamed body event** (curator ruling). The modifier registry
  holds no flying operator; a flying move scores as the body event its notation
  writes, `BOD(1)`, as Flying Clipper's breakdown shows. Home: the curated
  formulas.
- **Miraging Dragon is filed on Dragon** (curator ruling). Like Drifter on
  Clipper Stall, it is filed on the catch its notation lands on; its breakdown
  is leading dexterity(+1) + dragon(2). Home: its additions row, regression in
  `tests/unit/freestyle-resolved-formula-arithmetic.test.ts`.
- **Blurrier is Stepping Barfly** (curator ruling). footbag.org's Blurrier notation is
  one stepping dexterity on the clipper-set Down cell, which the ratified grid makes
  Barfly; the 5 ADD is stepping plus barfly. The unsourced Stepping Barfly row is
  folded into Blurrier and shown as its structural name. Home: the identity-folds
  sweep.
- **Pixie Paradon is a paradon** (maintainer ruling). It is a pixie set into a paradon:
  footbag.org's move page gives it 5 ADD and
  `TOE > SAME IN [DEX] > OP OUT [DEX] > SAME OUT [DEX] > OP CLIP [XBD] [DEL]`, the
  paradon's double dexterity ending in a clipper delay. It keeps its name and the
  paradon family its base gives it. "Pixie Paradon (Dimmiest)" stays separate until
  evidence shows it is the same movement. Home: the pixie_paradon operational-notation
  correction, regression in `tests/unit/freestyle-drifter-paradon-doctrine.test.ts`.
- **Clipper Symposium Whirl is a symposium whirl** (curator; answered by shipped
  structure). `CLIP > SAME SYMP [DEX] > OP IN [DEX] > OP CLIP [XBD] [DEL]`, whirl family,
  4 ADD (symposium +1 on whirl); no data change.
- **Osis-suffix compositional default** (curator). An osis-suffix compound terminates in
  the osis spin-to-clipper structure after its preceding material. This is a
  compositional default only; it does not by itself author or settle every osis-suffix
  row, and the separate osis spin-polarity, side-relationship, and catch-interpretation
  questions stay open.
- **Blink's back-swirl path token is a narrow documented exception** (curator). Blink
  ships at 2 ADD with a `BACK SWIRL` path token outside the ratified in/out path
  vocabulary, sanctioned as a Blink-specific exception. It does not open a general
  rotational-path register or ratify the provisional Atlas path vocabulary.
- **Timing can individuate operators** (latest timing clarification). Red's latest
  timing clarification settles the tested pairs: Atomic is an uptime set and
  Illusioning is a distinct downtime move, so they do not merge; hippy Atomic and
  leggy Atomic are execution styles of Atomic, not separate canonical tricks.
  This ruling supersedes the earlier merge reading for that pair. The broader
  rule — whether timing always individuates every dex sequence — remains an open
  Identity question unless separately ruled. Older terminology is preserved in
  provenance or alias notes where it blurred the distinction.
- **The downs are one family** (Wave 3 follow-up, 2026-07-02): a single structural
  decomposition with set/foot variants. Full doctrine, grid, and the still-open
  embedded-base labeling half in `DOWN_FAMILY.md`. The earlier pt7 ruling that the
  down-pattern names (double-over down, down double-down, down diver) are DIFFERENT
  tricks stands within it: they are distinct bases of the one family, and "down"
  itself is a naming pattern, not a modifier.
- **Stalls are common anchor positions, not a universal base layer** (pt5). The
  ontology supports non-stall tricks, body primitives, sets, and modifiers; a trick
  whose base is unclear is deferred, never forced into a stall decomposition.
- **Multiplicity is descriptive unless community usage stabilizes a name** (pt3).
  "Double / Triple X" describes repeated dexterity or body-spin events; it earns a
  canonical row only on stabilized named identity (double-leg-over yes).
  James-ratified identity/publication threshold: a count-prefixed form
  earns its own canonical row only when evidence supports a stabilized trick
  identity rather than a literal instruction to repeat a movement — either stable
  community use of the count form as the trick's own independent name, or a
  structural reason it must be represented independently (anchoring a family or
  base, carrying established descendants, or resolving a decomposition ambiguity).
  Otherwise the count stays a descriptive multiplicity on the base and earns no
  row; double-over-down, double-leg-over, Double Fairy (a valid set, rules-expert
  ruling, 2026-10-18), the stabilized double-spinning forms, and triple-mirage
  qualify, while records-only counts such as Double Dyno and Double
  Whip do not. This governs row identity only: descriptive-multiplicity rendering
  is handled separately, and the ADD treatment of an unregistered count prefix
  remains the Red-blocked count-quantifier scoring question.
- **Inside / outside are naming adjectives, not modifiers** (pt7); "Symp" is
  shorthand for Symposium.
- **1-ADD delay and body tricks are included** in the dictionary; **Spyro is a
  trick, not a general modifier concept** (naming has largely shifted toward
  Inspin); **Gyro = spinning and dexing with the same foot that set the bag**.
- **Swirling and Tapping are sets; Whirling is not** (rules-expert ruling,
  2026-10-18). Swirling and Tapping are launch sets, and their set-versus-modifier
  status is settled, not pending. Whirling is not a set: Blazing is the Whirling
  set (see Blazing under Operator rulings in force), and whirling stays a body
  modifier in the registry, with its mid-chain operator reading (the injected
  rotational dex in the operator reference) unchanged. Neither set is a
  first-class By-modifier browse group; existing modifier-link relationships may
  remain available through secondary tracked-group surfaces without reclassifying
  them. Admission to the curated By Set browse roster is a separate
  browse-curation decision. This ruling reclassifies no other token.
- **Railing, Surfing, Splicing and Floating are first-class named sets, even if
  uncommon** (rules-expert ruling, 2026-10-18). Each keeps its composite definition
  in the registry; being a composition does not make a named set any less a set.
- **A reverse swirling name opens on the reverse swirling set** (rules-expert ruling
  by email, recorded 2026-11-23): "The prefix identifies the set." A reverse swirling
  compound is that set performed into the named base, so its parent is the base with
  the prefix removed. "SAME SYMP means same-side symposium": the `SAME SYMP [DEX]`
  component three reverse swirling rows carry is a same-side symposium dexterity.
  "Reverse Swirling Osis is represented correctly": its form
  `SET > OP IN [DEX] > (front) SPIN [BOD] > OP CLIP [XBD] [DEL]` stands. "Reverse
  Swirling Paradox Torque should be based on the reverse-swirling form; if that is
  unavailable, use the torque form": the dictionary has no reverse swirling torque,
  so it is built on Torque. The ruling does not say which side the set's own dexterity
  takes, nor whether a base keeps its own side markers after the set.
- **Cross-body and side are independent** (curator ruling, 2026-11-23): the
  `[XBD]` cross-body flag records the body relationship of a component, and
  `SAME` or `OP` records its side; neither determines the other, so a cross-body
  terminal is written on either side. This is a rule of the notation model.
- **A sourced path the in and out vocabulary cannot write takes an explicit path
  token** (curator ruling, 2026-11-23): where a movement genuinely follows a path
  that `IN` and `OUT` cannot faithfully encode, the notation names the path rather
  than forcing it into those terms for uniformity. Blink's `BACK SWIRL` dexterity
  is the case in use.
- **A trick's operator links are its complete operator membership** (curator
  ruling, 2026-12-23). A trick links every registered operator mechanically present
  in it, not only what it adds over its parent. A trick does not inherit its parent's
  operators by being built on it: it carries a parent's operator only where that
  operator remains part of its own mechanics, which the parent relationship alone
  does not show. Membership is separate from how many times an operator occurs; how a
  repeated operator is written and scored is the open repeated-operator question in
  the queue. Many stored tricks drop an operator their parent links; each is a
  discrepancy to review (an omission, a real mechanical difference, a doubtful parent,
  or a question for the rules expert), never relinked in bulk or assumed a defect.
  Until reviewed, How It's Built shows the Base Trick line, not a construction path,
  wherever a step drops a parent operator. Home: the modifier links; the review is in
  the maintainers' private tracker.

## Operator rulings in force

Values for all of these live in the `freestyle_operators` table and the modifier
registry (`trick_modifiers.csv` before cutover); the registry notes cite the
ruling batches.

- **Pogo** (the +1 adjudication): Red's pt-series answer was that pogo is a set and
  does not add ADD. The corpus contradicted the modifier half uniformly — every
  pogo compound sits one tier above its pogo-less base, with no counter-example —
  and the curator adjudicated pogo the modifier as count-bearing, overriding the
  earlier reading, while the STANDALONE pogo set keeps its 0-ADD identity (both
  halves recorded in the registry and the pogo row's provenance; evidence dossier
  at `exploration/pogo-add-doctrine-packet/CURATOR_PACKET.md`).
- **Blurry implies paradox** (rules-expert ruling by email, recorded 2026-11-23; part
  of registry Q01): "Blurry implies paradox. 'Stepping paradox' may be a better
  description." Blurry is the stepping set carrying a paradox, scored as its parts
  (stepping +1, paradox +1), so the registry weighs it +2. Blurry Drifter, Blurry
  Symposium Whirl and Blurry Whirling Swirl take that composition, which their
  notation already records. Left open: the published names whose notation carries no
  paradox (Blurriest; Blurrage and Blizzard, which outside sources call Blurry Barrage
  and Blurry Illusion), and whether a paradox bracket records physical content in
  general.
- **X-Dex on the atomic whirl** (rules-expert ruling by email, recorded 2026-11-23):
  "The whirl is eligible for X-Dex. Atomic Whirl and Atomic Symposium Whirl score the
  X-Dex; fold their derived rows into Reactor and Gary Coleman, following the Atom
  Smasher / Atomic Mirage precedent." Reactor is the atomic whirl at 5 and Gary
  Coleman the atomic symposium whirl at 6, each carrying the other name as a shown
  structural name with no separate row. Ego (Atomic Ducking Whirl) carries the same
  X-Dex on its whirl, so it stands at 6.
- **Atomic Miraging Butterfly is 6** (rules-expert ruling by email, recorded
  2026-11-23): "It is 6 ADD. The middle inward dexterity correctly earns X-Dex."
  Atomic(+1), the leading inward dexterity (+1) and its X-Dex (+1) on butterfly (3),
  as FootbagMoves records. This supersedes the 2026-06-20 row reading that a
  butterfly base cannot receive it.
- **Spyro** (rules-expert ruling by email, recorded 2026-11-23; the spyro half of
  registry Q14): "Spyro means Giro with a plant: the foot that normally would not
  touch the ground makes contact with it." A spyro is a gyro whose free foot plants.
  The ruling defines the movement and states no weight; the twisting half of Q14
  stays open.
- **Pogo Clipper ends in a stall** (rules-expert ruling by email, recorded 2026-11-23;
  registry Q12): "The terminal contact is a stall, not a kick." Pogo Clipper is the
  pogo set into a clipper stall, and its same-side form follows the plain form.
- **Furious = Barraging** (pt14; rules-expert ruling, 2026-10-18): the same
  concept, with Furious the canonical and commonly used name. Compounds named for
  the Barraging set take the Furious name (rules-expert ruling, 2026-10-18):
  "since they are Barraging sets, they are Furious", so Barraging Mirage becomes
  Furious Mirage, and likewise for each barraging-named compound. The two whose
  Furious name already belonged to another trick are that trick (rules-expert
  ruling, 2026-10-19): "Barraging Barfly is Nemesis, but it's explained more like
  Furious Barfly", and "Barraging Eggbeater is actually Furious Eggbeater, which is
  Clownface." Barraging Barfly folds into Nemesis and Barraging Eggbeater into Clown
  Face, each former name kept as an alias. Barraging Legover is Flurry by the same
  rule (curator ruling, 2026-12-12): footbag.org move 110 gives Flurry as a leg
  over straight after a barrage and PassBack lists "Flurry (Barraging Legover)",
  so the Furious Legover row folds into Flurry, and "barraging legover" and
  "furious legover" are its aliases.
- **Inspinning** (pt14): any spin counts the same, so inspinning carries spinning's
  weight; it differs in rotation direction (front where spinning is back).
- **Nuclear** (pt9, pt14): structurally a paradox dex plus a downtime illusioning
  dex; nuclear itself carries no X-Dex — Sumo (Nuclear Mirage) is the named
  exception whose extra count is an X-Dex on the following far mirage. Sumo's X-Dex
  scores (rules-expert ruling by email, recorded 2026-11-23; registry Q11): Sumo is 5,
  and Nuclear Ducking Mirage, with its Sumo Thong twin, is 6.
- **Atomic and X-Dex**: atomic is a flat +1 on every base with no rotational class;
  X-Dex is a separate, receiver-gated +1 that fires only where the notation carries
  `[XDEX]` on an eligible far-form receiver dex, never inferred from an operator
  name. The earlier reading that "the illusioning naming merged into atomic" is
  **superseded by the latest timing clarification:** Atomic is an uptime set and
  Illusioning is a distinct downtime move, so they do not merge (see the
  timing-individuates entry under Structural doctrine in force). The atomic +1 and
  X-Dex rules are unaffected. The atomic entry in the `freestyle_operators` table
  is the canonical statement of the atomic +1 / X-Dex doctrine.
- **Terraging** (pt8; rules-expert ruling by email, recorded 2026-11-23, the count half
  of registry Q05):
  its own +3 element, NOT a parallel form of barraging (correcting pt6 phrasing).
  Terraging is "a triple Outside-In dex/set from a clipper": three outside-in
  dexterities off a clipper, which is the registry's +3 by the bracket count. The
  shipped two-dexterity notations and footbag.org's double-pixie Terrage each carry
  one dexterity fewer. The ruling does not give each dexterity's side or Terrage's
  entry surface, so no terraging notation is written yet; Q05 stays open for them.
- **Shooting** (pt7, pt9): both a set and a modifier, at the same weight, holding
  on rotational bases.
- **Rooted** (pt8): a unique set with one initial dexterity attached; non-scoring
  like the standalone pogo set.
- **Sailing** (pt9; rules-expert ruling by email, recorded 2026-11-23): a set worth
  2 ADD. "The second component of the sailing set is atomic": a pixie dexterity
  followed by atomic's opposite-side outward dexterity
  (`TOE > SAME IN [DEX] > OP OUT [DEX] >`), the count unchanged. Pixie Eggbeater and
  Sailing Legover are therefore one movement written two ways (curator ruling,
  2026-11-23); both are names of Pigbeater (curator ruling, 2026-12-31, below). Modifier
  behavior is not classified.
- **Backside** (pt9): a body modifier.
- **Flailing** (curator-relayed): flailing is a Symposium Atomic set. This answers
  the standing confirm-or-deny in the negative: flailing is NOT the prefix form of
  flail. Flail remains a symposium illusion in its own right, and flailing is a
  distinct set combining the symposium and atomic treatments. The set's weight is
  corpus-settled at +2 by the six published atomic-symposium compounds; the proof is
  in `OPERATOR_DERIVATIONS.md`. A Symposium written beside it adds its own ADD
  (rules-expert ruling by email, recorded 2026-11-23): "The written symposium adds an
  ADD to the first op-dex." Atom Bomb (Flailing Symposium Mirage) is 6 and Bill Ted's
  Excellent Adventure is 6, the X-Dex FootbagMoves writes on its eggbeater being
  unruled.
- **Blazing** (curator-relayed, 2026-08-21): blazing is a Whirling set, an uptime
  whirl that the following trick is performed off of (Red's example: Blazing
  Paradox Mirage). This closes the open movement/notation half of the blazing
  question; the +1 count is unchanged and remains the corpus-derived ruling in
  `OPERATOR_DERIVATIONS.md`, read now as the set's scoring contribution rather
  than a body-modifier bonus. Blazing is therefore a named whirl-chassis set, not
  a body modifier and not an alias of whirling. The rules-expert ruling of
  2026-10-18 confirms it as the uptime Whirling set at 1 ADD; whirling itself is
  not a set. The registry stores count-bearing sets in the same table as
  modifiers, so blazing's `modifier_type=set` records it as a set within that
  shared storage model; the storage convention is not a claim that it modifies.
- **Blazing and flailing side reference** (curator-relayed, 2026-09-17): the side
  the set originates from establishes the reference. A following component on that
  side is same-side; crossing to the other side is opposite. This closes both
  halves of the blazing question rather than one: the following component's
  relation directly, and the opening dexterity's side by making it definitional,
  since the set's origin is the reference rather than a separate fact to
  establish. It closes the flailing positional question on the same terms, which
  asked where a positional qualifier lands inside the atomic-symposium chassis.
  The corpus already reads this way and was waiting on the rule rather than
  disagreeing with it: every published flailing name carrying the same-side
  qualifier shows a same-side token on the component after the set's dexterity,
  and the two carrying no qualifier show the opposite, six rows for six. What this
  unblocks is the eight blazing compound notations, the bare blazing row, and the
  flailing identities whose notation was held for this reason alone.
- **The blazing dex is the set, and the move after it is judged on its own**
  (curator-relayed, 2026-09-19): blazing works the way stepping does. Its dex
  belongs to the set, and what follows is evaluated independently. In blazing
  paradox whirl the paradox contribution belongs to the whirl's own dex, because
  that whirl independently satisfies the paradox requirements; blazing neither
  creates that relationship nor alters it.
  This settles what the paradox rides on, and it settles it by removing the
  question. The collision was never in the notation: it came from describing the
  seven already-authored compounds as crossing the component after the set to the
  opposite side. They do no such thing. Each carries its base's chain over
  unchanged and replaces only the set, and all seven bases happen to open on an
  opposite-side dex, which is why the wrong generalisation fitted every one of
  them. Paradox whirl is the first base that opens same-side, so it was the first
  to expose the description rather than the rule.
  What follows: a base chain is preserved under a set, never rewritten to suit
  it. The same-side dex of the paradox whirl stays same-side, which is also why
  the outside source's second front-whirl reading is not needed. Any prose
  asserting that a component following a set sits opposite it describes the
  blazing chassis's own whirl, not a rule about bases, and is worth re-reading
  against this.
- **Near and far** (curator ruling, 2026-09-18): in this context near is the
  same-side form and far the opposite-side form, so a far-qualified name and an
  opposite-side reading are one claim rather than two. This is the platform's
  working equivalence for the positional vocabulary, consistent with the
  source-register mapping already recorded in `POSITIONAL_IDENTITY.md`.
- **Butterfly implies far** (curator ruling, 2026-09-18): the butterfly default is
  the far, opposite-side execution, and only a near execution needs asserting,
  which is why the same-side form is the separately named row. A far-qualified
  butterfly name is therefore the base trick under a spelling that states what the
  base already means, not a variant of it. Infinity names the clipper-set
  butterfly; the set is what distinguishes it, not the side.
- **Ripped Warrior is the far form; Stepping Ducking Butterfly Same Side is its
  pair** (curator ruling). FootbagMoves gives Ripped Warrior the technical name
  Stepping Ducking Far Butterfly and `CLIP > OP IN [DEX] >> DUCK [BOD] >> OP OUT [DEX] > OP CLIP [XBD] [DEL]`,
  PassBack records it as the opposite-side form, and FootbagMoves lists the
  same-side form separately. By butterfly-implies-far the plain name Stepping
  Ducking Butterfly is Ripped Warrior's, shown as its structural name; the
  same-side form is the row Stepping Ducking Butterfly Same Side. Home: the two
  rows' corrections, regression in `tests/unit/freestyle-ripped-warrior-pair.test.ts`.
- **Surging = spinning + stepping**: not a primitive modifier and never a
  `trick_modifiers` row; the standalone `surging` dictionary row keeps its
  named-trick identity while compounds decompose.
- **Pogo, quantum, furious, atomic, pixie, fairy, nuclear, blurry, shooting,
  rooted are sets** that also act as modifiers (the set/modifier dual role, pt-series
  classification carried in the registry's `modifier_type` column).

## Identity and equivalence rulings in force

Each lives as a row (with pt-cited provenance) in the curated CSVs; the notable ones:

- **Toe Blur = Quantum Mirage, 3 ADD** (curator ruling, 2026-10-25), consistent
  with the toe-prefix convention below; Blur remains Stepping Paradox Mirage,
  4 ADD. This resolves the conflict between this ledger's two entries. The earlier
  pt10 adjudication, recorded here as "Toe Blur = Stepping Paradox Mirage
  (supersedes the pt2 'Quantum Mirage' equivalence, whose math did not close)",
  is **superseded** by this ruling and kept for the record.
- **Tripwalk and Quantum Butterfly Same Side are distinct movements** (curator
  ruling, 2026-12-12). The unqualified Quantum Butterfly is the far-side, planted
  Tripwalk form (`TOE > OP IN [DEX] >> OP OUT [DEX] > OP CLIP [XBD] [DEL]`), as
  footbag.org move 135 and FootbagMoves name it. The same-side form (`TOE > OP IN
  [DEX] > SAME OUT [DEX] > OP CLIP [XBD] [DEL]`) is a distinct canonical under the
  positional-identity core rule, attested by FootbagMoves' "Quantum Butterfly (same
  side)" and PassBack's "Quantum near Butterfly". Pixie Quantum Butterfly, named
  without a qualifier, is built on Tripwalk.
- Quantum is the modern naming replacing the older "toe" prefix (pt2); toe-X names
  are aliases of quantum-X canonicals.
- Omelette = Illusioning Pickup (pt6); Omelette resolves to the atomic_illusion
  canonical. The earlier reading that "atomic pickup" is Omelette's alias (on the
  ground that "illusioning merged into atomic") is **superseded** by the later
  formula-identity ruling: Atomic and Illusioning are distinct (Atomic uptime,
  Illusioning downtime), and the **Atomic Pickup structural identity is
  scrambled_eggbeater, not Omelette**. That structural-target question is settled; no
  public "atomic pickup" alias is registered in this pass (none exists, and alias
  publication needs direct naming evidence independent of the superseded Omelette
  association).
- Flail = Symposium Illusion (pt6). Fury = Furious Paradox Mirage (pt6, replacing
  the pt4 decomposition). Merkon = spinning legover (pt5). Smog = Pixie Double Leg
  Over, Smudge = Pixie Illusion, Haze = Stepping Double Leg Over (pt7). Smoke =
  Pixie Drifter, Plasma = Quantum Double Down, Grave Digger = Stepping Same-Side
  Torque, Nemesis = Furious Barfly (pt8).
- The surging compounds (pt2): Bigwalk = Surging Butterfly, Surge = Surging Paradox
  Mirage, Surreal = Surging Paradox Whirl, Surgery = Surging Symposium Reverse
  Whirl, Venom = Surging Barfly.
- **Jani Walker is a Furious Butterfly** (pt8; rules-expert ruling by email, recorded
  2026-11-23, registry Q13): "Its movement is a Furious Butterfly." Its notation
  (`CLIP > OP IN [DEX] > SAME IN [DEX] > OP OUT [DEX] > OP CLIP [XBD] [DEL]`, 5 ADD) is
  the furious set on butterfly, 2 + 3. Barraging is Furious, so footbag.org's
  "Barraging Butterfly" reading is the one now ruled. The Furious Butterfly row is
  folded into Jani Walker (curator ruling, 2026-11-23), its name shown as Jani
  Walker's structural name. The Sidewinder = fairy gyro Jani Walker identity is not
  ruled by this answer.
- **Spinning Symposium Whirl is a shown descriptive name of Sole Survivor** (curator
  ruling, 2026-12-29). Sole Survivor stays the canonical name, with one entry and its
  formula and 5 ADD unchanged. This supersedes hiding the name as resting on Red's list
  alone. Support: the rules expert's pt10 scoring example, "Spinning Symposium Whirl =
  Whirl(3) + Spinning(1) + Symposium(1) = 5", and the Stanford list's "Spinning
  Symposium Whirl (Whirlwind)". The Spinning page calls the step "Sole Survivor
  (Spinning Symposium Whirl)". The ruling does not cover the name Whirlwind, on which
  the sources divide: PassBack and the Stanford list give it to this movement,
  footbag.org and FootbagMoves to Spinning Paradox Symposium Whirl, 6 ADD.
  - To carry out: in `src/services/symbolicModifierEducation.ts` the progression step and the
    example point at the merged slug `spinning_symposium_whirl`; point both at `sole_survivor`
    with the combined label. In `alias_overrides.csv` show `spinning_symposium_whirl` and
    replace its reason with this ruling, citing the scoring example first. Update
    `freestyle.modifier-family.routes` and `freestyle.glossary-anchors.routes`, which insert
    the old slug.
  - Done when `/freestyle/modifier/spinning` links to Sole Survivor twice, each time with the
    combined label and 5 ADD; Montage still reads 7 ADD there; and Sole Survivor's page shows
    the name while the dictionary lists do not.
- **How a ruling is written in the Name Archive ledger.** The generator marks a row "Other name
  for a Dictionary trick" when `final_disposition` is `A` or `owner` is `mechanical`, whatever
  its blocker, so a cleared target or a new blocker alone changes nothing. Every entry ruled in
  the archive rulings below takes all the values of its outcome in
  `EV_FORMULA_IDENTITY_ROWS.csv`:
  - Another name for a trick: `ev_state` `alias`, `final_disposition` `A`,
    `matched_existing_object` the live trick's slug, `blocker_id` empty, `owner` `mechanical`.
  - Under investigation: `ev_state` `doctrine`, `final_disposition` `C`,
    `matched_existing_object`, `match_type` and `hold_kind` empty, `object_type`
    `complete-trick`, `blocker_id` the question, `owner` that question's owner.
  - Community name on record: `ev_state` `folk`, `final_disposition` `F`,
    `matched_existing_object`, `match_type`, `hold_kind` and `blocker_id` empty, `object_type`
    `observational-name`, `owner` `none`.
  - A name with no row gets one at the end of the file; the loader checks row order.
  - Generator change needed first. A trick name or alias that matches the entry, its stored slug
    (which can drop a side word), the name in its brackets, or another spelling in its group now
    overrides the ledger. So Surging Double Down
    (Venom) would still lead to Venom, and Sailing ss DLO (Fracture) would take the target of
    Sailing ss Double Legover. Make a ledger ruling of "under investigation" or "community name"
    on an entry's whole name win over all of these and leave it no resolved target, and list spellings separately where their
    rulings differ. Never delete an approved alias to get this result. Sailing ss Double Legover
    and Sailing ss Butterfly have no ruling and keep their present targets.
  - A Blurry row still blocked by Q01 stays under investigation even with an alias.
  - `28_load_ev_adjudications.py` refuses to change a seeded row's blocker, owner, note,
    object type, evidence state or formula, and the generator reads the database. So after the
    ledger is edited, rebuild the development database from scratch (`./run_dev.sh --reset`)
    before regenerating; a plain refresh stops with an error.
- **Public wording of ten open questions** (curator ruling, 2027-01-01). These ten are only in
  `RED_QUEUE.md`. Register each in `QUESTION_REGISTRY.csv` with the exact title, summary and open
  line below, before any name is tied to it: the generator stops on an unregistered question. The
  owner is `james+red`, as for the other open questions in that queue, except Catacomb, which is
  under "With the curator" and is `james`. The entries describe unresolved questions, not
  provisional answers, and no page refers to internal process.
  - "Whether Scattered and Broken are one set"
    - Title: Scattered and Broken
    - Summary: Whether Scattered and Broken describe the same set.
    - Open: Whether there is a mechanical difference between them.
  - "Whether each generic-set Miraging trick is Quantum, Stepping, or either"
    - Title: Miraging in Older Names
    - Summary: What Miraging means in historical trick names.
    - Open: Whether it refers to a Quantum set, a Stepping set or either, depending on the trick.
  - "What the historical Illusioning names are"
    - Title: Illusioning in Older Names
    - Summary: What Illusioning means in historical trick names.
    - Open: Which movements these names describe and whether they correspond to established tricks.
  - "Spun Down compounds"
    - Title: Spinning Down Variations
    - Summary: Whether spinning variations of Barfly and Double Over Down describe distinct tricks.
    - Open: Whether their mechanical differences remain when preceded by a spin.
  - "What defines Zulu"
    - Title: What Makes a Zulu
    - Summary: The movement of the head and bag during a Zulu.
    - Open: How Zulu differs from Ducking, Diving and Weaving, and how the setting surface affects the movement.
  - "The X-Dex on three same-side Flailing tricks"
    - Title: Same-Side Tricks With a Flailing Set
    - Summary: The movement and scoring of certain same-side Flailing tricks.
    - Open: Whether additional X-Dex points apply and how the movements are performed.
  - "Which trick Fracture is"
    - Title: Same-Side Tricks With a Sailing Set
    - Summary: How a same-side variation affects the dexterities of a trick with a Sailing set.
    - Open: The exact movements of Fracture and related tricks.
  - "Down-family embedded-base coordinate frame"
    - Title: Dexterity Sides in Down Tricks
    - Summary: How the sides of successive dexterities are represented in Down tricks.
    - Open: Which reference foot determines the side of each dexterity.
  - "Catacomb and Pixie Reverse Swirl"
    - Title: Same-Side Drifters and Reverse Swirls
    - Summary: Whether names such as Catacomb and Casket describe movements distinct from their corresponding Reverse Swirl tricks.
    - Open: The mechanical differences, if any, between a same-side Drifter and a Reverse Swirl.
  - "Tombstone vs stepping reverse swirl shared notation"
    - Title: Dexterity Sides After a Plant
    - Summary: How planting a foot affects the side of a subsequent dexterity, particularly in Tapping tricks.
    - Open: Whether the reference for the next dexterity changes after the plant.
  - Done when each is listed on the Emerging Vocabulary page in these words, and every name ruled
    under one of them links to it.
- **Six Blurry names belong to their tricks** (curator ruling, 2026-12-29). Search-only names:
  Blurry Mirage (Blur), Blurry Double Legover (Fog), Blurry Eggbeater (Bedwetter), Blurry
  Ducking Illusion (Avalanche), Blurry Ducking Mirage (Spike Hammer) and Blurry Ducking Torque
  (Gauntlet). Stepping Paradox stays the preferred structural wording. The Stanford attribution
  for Avalanche has not been independently verified; that is a limit on the source, not a
  reason to keep the name open. No formula, ADD or trick name changes.
  - To carry out: add the six to `alias_additions.csv`, unshown. In
    `EV_FORMULA_IDENTITY_ROWS.csv` give their rows, and the longer forms (Blurry Mirage (Blur),
    Blurry Eggbeater (Bed Wetter), Blurry Ducking Illusion (Avalanche), Blurry Ducking Mirage
    (Spike Hammer), Blurry Ducking Torque (Gauntlet)), the values of another name for a trick,
    and take them off Q01.
  - Done when each leads to its trick in search and the Name Archive, and none is listed under
    the Blurry question.
- **Blurry in a historical name does not prove a paradox** (curator ruling, 2026-12-29). Blurry
  as a structural descriptor implies paradox; Blurry inside an established historical name or
  alias does not by itself. Ripwalk, Ripped Warrior, Riptide and Locomotion keep their
  non-paradox formulas and ADD values: the rules expert ruled Ripwalk "Stepping Butterfly" and
  rejected "Stepping Paradox Butterfly" (2026-05-10). Blurriest keeps its formula, 5 ADD and
  review notice, and Blizzard, Blurrage and Golden Shower keep theirs, until he answers
  (`RED_QUEUE.md`, registry Q01). Historical names stay searchable; a mechanically misleading
  one is not made a structural name.
  - To carry out: take Ripwalk out of Q01's `exact_question` in `QUESTION_REGISTRY.csv`. Nothing
    on the site changes.
- **The Blurry set's formula puts the paradox on the next dexterity** (curator ruling,
  2026-12-29): `CLIP > OP IN [DEX] > (paradox on the next dex)`. The qualifier is a requirement
  on the following component, not a movement of the set, as Atomic's and Quantum's are. The set
  page's explanatory wording, the historical move-set list and every trick's formula and ADD
  stay.
  - To carry out: make four places agree: the `blurry` entry of `freestyleSets.ts`, the `blurry`
    entry of `freestyleOperators.ts`, the Blurry entry of
    `src/services/symbolicSetEducation.ts` (the formula twice and its under-review note), and
    `SET_REVIEW_ASPECTS` in `src/content/freestyleCanonicalSets.ts`, where the review notice goes
    once the formula is checked on the page. Blurriest keeps its own notice.
  - Also to correct, in wording the curator approved on 2027-01-01:
    - History (`src/content/freestyleHistoryNarrative.ts`): "when Blurry, which adds a fast
      rotation to tricks players already knew, came into the vocabulary" becomes "when Blurry,
      which combines Stepping with a paradox on the next dexterity, came into the vocabulary".
    - ADD Analysis (`src/content/freestyleAddAnalysisContent.ts`): "Blurry is scored per trick, not
      a fixed weight" becomes "Blurry: +2 ADD (Stepping +1 and Paradox +1)." A separate note
      reads "Blurriest's recorded ADD remains under review." The first is the established
      scoring rule, and the second an unresolved historical example.
  - Done when the set page and the operators page show the one formula, the set shows no review
    notice, and no trick's formula or ADD has changed.
- **Sets, modifiers, body events, tricks and groupings are different things** (curator ruling,
  2026-12-29). Nothing is forced into a set-or-modifier choice, and appearing on an encyclopedia
  page does not establish what a movement is. Tapping and Stepping are sets. Spyro is a specific
  trick, its ADD still open. Flying is a body event: no operator and no registered body modifier.
  Muted may keep the No-plant grouping, which describes how it is performed and is not a
  mechanical class. Symple, Zulu and Weaving wait on the rules expert, and No-plant is not to be
  presented as Symple's classification. No formula, ADD or new operator.
  - To carry out, Tapping and Stepping: the hidden rows in
    `freestyle/inputs/base_dictionary/tricks.csv` say "body modifier; +1 ADD universally"; make
    them say set. Correct the same text in `freestyle/scripts/build_symbolic_grammar_2.py`. Check
    dependencies before removing or deactivating any entry: `/freestyle/tricks/stepping` and
    `/freestyle/tricks/tapping` redirect through these rows. Their `modifier` kind in
    `freestyleTrickKindOverrides.ts` keeps them out of the trick lists, and no kind exists for a
    set, so it stays.
  - To carry out, labels: Muted, Flying and Symple share one group whose single label is
    "No-plant" (`src/content/freestyleOperatorIndex.ts`). Give each its own: Muted keeps it, and
    Symple shows none. Flying is called a body modifier in its `freestyleOperators.ts` entry, its
    Glossary line and the ADD Analysis row "Midtime body modifiers"; the
    approved wording (curator ruling, 2027-01-01) is "A contact or trick performed with the whole
    body in the air." on the operators page and "A trick or contact performed in midair, as in the
    Flying Clipper kick." in the Glossary, and Flying leaves that row. Flying is treated everywhere
    as a body event, never a registered modifier: where it needs a label, the label is "Body
    event", and the Glossary's "Flying Modifier Page" link loses the word Modifier. Flying also has a page of its own, `/freestyle/modifier/flying`; a
    stored operator on Flying Clipper; and, in `src/services/freestyleService.ts`, breakdown chains
    such as "flying > inside" and comments that call it an operator. Correct the
    comments. Whether the page keeps that address, and what the chains should say, is for the
    curator. Spyro is carried out under "Five corrections where a page contradicts a ruling" below.
  - Done when no page calls Tapping or Stepping a body modifier, or Flying a modifier, and Symple
    carries no classification label.
- **"The same circle, but the trick continues on the other side"** (curator ruling, 2026-12-29)
  replaces "the same circle, finishing on the other side" in three links between set pages:
  Tapping to Atomic, Slapping to Quantum and Scattered to Shattered, in `freestyleSets.ts`. No
  other wording changes.
- **Five Double Down names off a clipper follow their own source** (curator ruling, 2026-12-29).
  Search-only: Clipper far Double Down is Barfly; Clipper near Double Down and Clipper set ss
  Double Over Down are Down Double-Down; Clipper far Symp. Double Down is Superfly; Clipper near
  Symp. Double Down is Shaft. PassBack counts sides of the body, so off a clipper "far" is the
  setting leg and "near" the other (`DOWN_FAMILY.md`, "Coordinate frames"). This supersedes the
  2026-07-14 readings of these five names.
  - To carry out: retarget the five rows and their notes in `alias_additions.csv`, and the same
    five in `EV_FORMULA_IDENTITY_ROWS.csv`; regenerate. Correct "the six down-family folk
    positional names" in `tests/unit/observational-universe-consistency.test.ts`.
  - Done when each name, in its "Symp." and "Symposium" spellings alike, leads to one trick.
- **Near, "ss" and "same side" in other names** (curator ruling, 2026-12-30). The convention and
  its limit are in `POSITIONAL_IDENTITY.md`. No formula or ADD changes.
  - Search-only: Pixie near Butterfly (Parkwalk), Pixie ss Illusion (Pixie Same Side Illusion) and
    Pixie ss Mirage (Smear Same Side). Setting surface, directions, sides and catch agree with
    the sources for all three.
  - No trick, community name on record: Barraging near Butterfly and Barraging Butterfly (same
    side). Both are historical names of Sunilwalk, which the dictionary does not hold:
    FootbagMoves writes `CLIP > OP IN > SAME IN >> SAME OUT > OP CLIP`, 5 ADD.
  - No trick, under investigation: Pixie near Drifter, Pixie ss Drifter and its longer form Pixie
    ss Drifter (Catacomb), with
    "Catacomb and Pixie Reverse Swirl", and Atomic Pickup (same side), with the post-plant entry
    "Tombstone vs stepping reverse swirl shared notation", both in `RED_QUEUE.md`.
  - To carry out: add the three names to `alias_additions.csv`, unshown. In
    `EV_FORMULA_IDENTITY_ROWS.csv` correct Pixie ss Drifter (Catacomb), and give each of the other
    eight names here a row, appended where it has none: the generator reads them onto Dimwalk,
    Smudge, Smear, Jani Walker, Smoke and Scrambled Eggbeater by dropping the side word. Their
    stored slugs drop the side word
    too, so `publicObservationalUniverse` in `src/services/freestyleService.ts` hides them as
    already published; have it match a ruled name on the whole name. Regenerate.
  - Done when the three lead to their same-side trick, the other six lead to none, and neither
    search nor the archive sends any of them to the tricks just listed.
- **Fracture leads to no trick until the rules expert answers** (curator ruling, 2026-12-30). The
  evidence and question are in `RED_QUEUE.md`, "Which trick Fracture is". Jakub Worek's record of
  three consecutive Fractures keeps its name, source and 5 ADD and is not reassigned.
  - To carry out: take Fracture out of the aliases of the Sailing Double Leg Over row in
    `red_additions_2026_04_20.csv`, and do not add it to the same-side row. Leave that row's old
    description, which a later correction matches by its text. Leave the record's row in
    `records_master.csv`. Add Fracture to `freestyleRecordCuratorReview.ts` with the approved
    note: "Historical sources describe Fracture as a same-side Sailing Double Leg Over, but
    disagree on its precise movements. Its corresponding Trick Dictionary entry has not yet been
    confirmed." Mark Sailing ss DLO (Fracture) and Fracture under investigation. Fracture leaves
    the hold list in `src/content/freestyleEvReviewHold.ts` once its question is registered.
  - Done when the records page and the player's page show the record with its date, video and note
    and no trick link; neither Sailing Double Leg Over page shows the name or the record; and a
    search for Fracture leads to no trick.
- **The five notation definitions go on the site, then the pop-ups go** (curator ruling,
  2026-12-29). The definitions are under "What five notation marks mean".
  - To carry out first: add the five lines to the notation section of
    `src/views/freestyle/concepts.hbs`, and links to that guide and to the Freestyle Glossary on
    every page that shows notation, set pages included. Then compare every mark the pop-ups label,
    `(rooted)`, DIVE and SYMP among them, with the guide; any missing explanation is new wording
    for the curator.
  - To carry out last: remove the `title` from every notation token, and the code that only serves
    it (`src/services/notationRendering.ts`, `src/services/operationalNotationRendering.ts`,
    `src/views/partials/trick-notation.hbs`, `src/views/partials/dictionary-trick-row.hbs`). The
    ruling has the pop-ups go once the guide explains every mark they cover. They cover `>>`,
    which has no approved meaning, so this step waits for the rules expert's answer on it.
  - Done when the guide shows the five lines and both links are on every page with notation; and,
    after that answer, no notation token has a `title`.
- **Seven historical names belong to the paradox trick** (curator ruling, 2026-12-30).
  Spinning Ducking far Whirl and Alpine Spinning Whirl are Maelstrom; Spinning Ducking far
  Blender is Gangsta Party; Spinning far Blender is Spender; Spinning far Drifter and Void
  are Lotus; Barraging far Mirage is Fury. Void is a shown name, on Lotus's page; the other
  six are search-only. These are rulings on specific names: "far" still means the opposite
  side and never implies a paradox by itself (`POSITIONAL_IDENTITY.md`). No formula,
  canonical name or ADD changes.
  - Formulas: each paradox trick and its plain counterpart (Spinning Ducking Whirl,
    Spinning Ducking Blender, Spinning Blender, Spinning Drifter, Furious Mirage) have the
    same dexterity directions, component sides and catch, and differ in scoring by `[PDX]`
    alone, so the names are settled by what their sources scored.
  - PassBack: its dictionary gives all seven names to these tricks, Void being its own name
    for "Spinning far Drifter". Its records score Void 5 and Spender 6, the paradox values.
  - FootbagMoves writes a paradox in all five and lists "Lotus / Void" as one trick.
    footbag.org gives Lotus as Spinning Paradox Drifter and Fury as Barraging Paradox
    Mirage, 5 ADD each. The rules expert: "barraging paradox mirage (which is called Fury)"
    (pt1).
  - Alpine Spinning Whirl rests on PassBack's dictionary evidence alone.
  - To carry out, names: in `red_additions_2026_04_20.csv` move `void` from Spinning
    Drifter to Lotus and `alpine spinning whirl` from Spinning Ducking Whirl to Maelstrom;
    replace the "Pending ruling" reason on `alpine_spinning_whirl` in
    `alias_overrides.csv`; add the other five to `alias_additions.csv`, not shown.
  - To carry out, Name Archive: in `EV_FORMULA_IDENTITY_ROWS.csv` point Spinning Ducking far
    Blender, Spinning Ducking far Whirl, Spinning far Blender, Spinning far Drifter and
    Lotus / Void at the ruled tricks; take `void` off the hold list in
    `src/content/freestyleEvReviewHold.ts`; regenerate the archive and confirm that Alpine
    Spinning Whirl, Barraging far Mirage and Void also lead to the ruled tricks.
  - To carry out, records: leave Nick Landes's two Void records (13 completions,
    2015-04-16; 5 completions, 2010-02-15) as stored, with their name, technical name
    "Spinning Drifter (op)", counts, videos and PassBack source. The moved name links them.
  - Done when each name leads in search to its ruled trick and no other; Lotus shows Void
    and Spinning Drifter does not; both records read Void, link to Lotus and show 5 ADD.
- **Pigbeater is Pixie Eggbeater, and Paste is Pixie Pickup** (curator ruling, 2026-12-31).
  Each pair is one trick. Pigbeater (4 ADD) and Paste (3 ADD) are canonical and keep their
  formulas; Pixie Eggbeater and Pixie Pickup are shown names on them. Sailing Legover moves
  to Pigbeater, still shown. Pixie far Eggbeater and Pixie far Pickup are search-only names
  of Pigbeater and Paste.
  - Support: within each pair the setting surface, dexterity directions, component sides and
    catch all match, and only `>>` against `>` differs. The Stanford list heads its entries
    "Pixie Eggbeater (Pig Beater)" and "Pixie Pickup (Paste)". FootbagMoves gives the Pixie
    names as the technical names, and also lists each again with no steps. PassBack's
    records give "Pixie Eggbeater" for Pigbeater and "Pixie Pickup (op)" for Paste.
  - Limit: these are rulings on two movements. They do not make `>>` and `>` equivalent or
    interchangeable anywhere else. What `>>` means stays with the rules expert
    (`RED_QUEUE.md`); if he finds a mechanical distinction, review both identities and the
    formulas.
  - To carry out, data: in `red_additions_2026_04_20.csv` remove the Pixie Eggbeater and
    Pixie Pickup rows, and put `pixie eggbeater` and `sailing legover` in Pigbeater's
    aliases and `pixie pickup` in Paste's. Remove both retired tricks' rows from
    `red_corrections_2026_04_20.csv`, and Pixie Eggbeater from
    `freestyleFamilyOverrides.ts`. In `alias_overrides.csv` add both retired names as shown
    structural names, and name Pigbeater in `sailing_legover`'s note. In
    `alias_additions.csv` add the two "far" names, not shown.
  - To carry out, Name Archive: point Pixie far Eggbeater and Pixie far Pickup at Pigbeater
    and Paste in `EV_FORMULA_IDENTITY_ROWS.csv`, regenerate, and confirm that Sailing
    Legover leads to Pigbeater and nothing names a retired trick.
  - To carry out, tests: in `tests/integration/freestyle.identity-folds.test.ts` add both
    merges and change Sailing Legover's survivor to Pigbeater; bring
    `tests/fixtures/freestyleDictionarySnapshot.json` into line.
  - Done when the old addresses of Pixie Eggbeater, Pixie Pickup and Sailing Legover each
    redirect in one step to the kept page; search and the Name Archive lead there; Pigbeater
    and Paste keep their records, three tagged media items each and the tricks built on
    them; neither retired trick is active; and the dictionary's counts are two lower, one at
    3 ADD and one at 4.
  - Left as they are: Railing Legover, whose steps differ from Pigbeater's only in where
    `>>` falls, waits on that question. Pigbeater Same Side and Sailing Legover Same Side
    also match apart from `>>`, but the second is one of the derived formulas the Fracture
    question covers. Paste Same Side and Double Around the World match in the same way and
    have not been ruled on.
- **Lotus is Spinning Paradox Drifter** (curator ruling, 2026-12-31). One trick. Lotus is
  canonical and keeps its formula and 5 ADD. Spinning Paradox Drifter and Void are shown
  names on it; Spinning far Drifter is search-only. Its description is to read: "A spinning
  paradox drifter: a spin from a clipper set, followed by a paradox drifter dexterity and a
  clipper stall."
  - Support: the setting surface, back spin, opposite-side inward dexterity with the
    paradox, and same-side clipper catch all match; only `>>` against `>` differs. The
    Spinning Paradox Drifter row was built here from a pattern, with no source of its own,
    and its formula is step for step the clipper-set formula footbag.org gives Lotus, move
    279, also named there "Spinning Paradox Drifter". FootbagMoves gives Lotus's technical
    name as "Spinning Pdx Drifter". No saved source lists the two as separate tricks.
  - Limit: as with Pigbeater and Paste, this does not make `>>` and `>` equivalent, and
    Lotus is reviewed with them if the rules expert finds a mechanical distinction.
  - To carry out, data: in `red_additions_2026_04_20.csv` remove the Spinning Paradox
    Drifter row, put `spinning paradox drifter` in Lotus's aliases beside `void`, give Lotus
    the ruled description, and give it the modifier links `spinning|paradox`, which only the
    retired row holds, so that Lotus is listed under both modifiers. Remove the retired
    trick's rows from `red_corrections_2026_04_20.csv`. In `alias_overrides.csv` add the
    retired name as a shown structural name.
  - To carry out, Name Archive and tests: point Spinning Pdx Drifter at Lotus in
    `EV_FORMULA_IDENTITY_ROWS.csv` and regenerate; add the merge to
    `tests/integration/freestyle.identity-folds.test.ts`; bring
    `tests/fixtures/freestyleDictionarySnapshot.json` into line.
  - Done when the old address redirects in one step to Lotus; search and the Name Archive
    lead there; Lotus shows both names and the ruled description, keeps its footbag.org
    source link and gains the two Void records; the retired trick is not active; and the
    dictionary's counts are one lower, at 5 ADD.
- **Symposium Atomic Butterfly is Legbreaker, and its formula is corrected** (curator
  ruling, 2026-12-31). This corrects a wrongly derived formula; it is not a merge.
  Legbreaker is canonical at 5 ADD, unchanged, and Flailing Butterfly is a shown name.
  Symposium Atomic Butterfly, Flailing far Butterfly and Symp. Atomic far Butterfly are
  search-only. The no-plant belongs to the first dexterity:
  - Was: `TOE > OP OUT [DEX] > (no plant while) OP OUT [BOD] [DEX] > OP CLIP [XBD] [DEL]`
  - Now: `TOE > (no plant while) OP OUT [DEX] [BOD] >> OP OUT [DEX] > OP CLIP [XBD] [DEL]`
  - The position of Symposium matters: Symposium Atomic Butterfly and Atomic Symposium
    Butterfly are not interchangeable structural names. Atomic Symposium Butterfly stays a
    separate trick with its formula and 5 ADD; the old formula wrongly repeated it.
  - Support: FootbagMoves writes Legbreaker, "Flailing Butterfly", with the new steps at 5
    ADD. The Stanford list writes "Flailing Butterfly (Leg Breaker)" as `Z-!0-0-X`, the
    no-plant on the first dexterity. PassBack gives Legbreaker as "Flailing far Butterfly,
    Symp. Atomic far Butterfly". Flailing is a Symposium Atomic set (above). The entry's own
    note put the no-plant "on the atomic-butterfly first dex"; the old formula was derived
    later, with no source.
  - Dolomite is a separate trick, unchanged, as is Paradon. FootbagMoves, PassBack and the
    Stanford list each list Legbreaker and Dolomite separately: Dolomite's second dexterity
    is on the same side (`Same Out`; Stanford `Z.-!0+0-X`) and Legbreaker's on the opposite.
    Our two formulas differ only in where `>>` falls, because Dolomite is built on Paradon's
    ruled `OP OUT > OP OUT` core. That is the accepted limit recorded below under "Paradon
    and atomic butterfly are distinct tricks", not evidence of one movement.
  - Classification, checked against the new formula: the opening no-plant dexterity is the
    Flailing set (+2) and the rest is the butterfly (3), so the trick takes the modifier
    link `flailing` in place of `symposium`, and the base butterfly in place of atomic
    butterfly. It stays in the butterfly family. Atom Bomb is linked to Flailing the same
    way.
  - Its description is to read: "A butterfly with a flailing set: off the toe, an outward
    dexterity with the support leg off the ground, followed by the butterfly's outward
    dexterity and a clipper catch."
  - To carry out, data: in `red_additions_2026_04_20.csv` and `red_corrections_2026_04_20.csv`
    move the trick's rows to the new name, with the new formula, base, link and description,
    and `flailing butterfly` and `symposium atomic butterfly` as its aliases. In
    `alias_overrides.csv` make Flailing Butterfly a shown structural name and Symposium
    Atomic Butterfly not shown. In `alias_additions.csv` add the two "far" names, not
    shown. In `freestyleResolvedFormulas.ts` rename the entry and derive it as
    flailing(+2) + butterfly(3) = 5 ADD. In `src/services/freestyleService.ts` rename it in
    the ADD-breakdown list. Remove Legbreaker from
    `src/content/freestyleObservationalTricks.ts`.
  - To carry out, Name Archive and tests: point Flailing Butterfly, Flailing far Butterfly
    and Flailing Butterfly (Leg Breaker) at Legbreaker in `EV_FORMULA_IDENTITY_ROWS.csv`,
    regenerate, and confirm that Legbreaker leads there too; add the rename to
    `tests/integration/freestyle.identity-folds.test.ts`; bring
    `tests/fixtures/freestyleDictionarySnapshot.json` into line.
  - Done when the old address redirects in one step to Legbreaker; search and the Name
    Archive lead there; its source credits are kept (it has no records or tagged media
    today); the total and the number of tricks at each ADD are unchanged; and it is listed
    under Flailing, not Symposium.
- **Stampede and Bill and Ted's Bogus Journey are added, and Flailing far Symp. Mirage is
  Atom Bomb** (curator ruling, 2026-12-31). Flailing far Symp. Mirage is a search-only name
  of Atom Bomb, whose formula and 6 ADD stand. The two new tricks take FootbagMoves'
  formulas:
  - Stampede, 5 ADD, shown name Flailing Same Side Symposium Mirage:
    `TOE > (no plant while) OP OUT [DEX] [BOD] >> (no plant while) SAME IN [DEX] [BOD] > OP TOE [DEL]`.
    Scoring: mirage (2) + flailing (2) + symposium (1) = 5.
  - Bill and Ted's Bogus Journey, 6 ADD, shown name Flailing Same Side Symposium Double
    Legover:
    `TOE > (no plant while) OP OUT [DEX] [BOD] >> (no plant while) SAME IN [DEX] [BOD] > OP OUT [DEX] > SAME TOE [DEL]`.
    Scoring: double leg over (3) + flailing (2) + symposium (1) = 6.
  - The symposium's 1 is the rules expert's ruling under "Flailing" above. Neither trick
    scores an X-Dex in FootbagMoves.
  - Stampede's description is to read: "A same-side symposium mirage with a flailing set:
    off the toe, an outward dexterity with the support leg off the ground, followed by a
    same-side inward dexterity without an intervening plant, and a toe catch."
  - Bogus Journey's description is to read: "A same-side symposium double leg over with a
    flailing set: off the toe, an outward dexterity with the support leg off the ground,
    followed by a same-side inward dexterity without an intervening plant, then an outward
    dexterity and a toe catch."
  - Identity check, 2026-12-31, against every stored formula, active or not: no trick has
    Bogus Journey's steps. Tap (3 ADD) has Stampede's set, sides, directions and catch, but
    no no-plant on either dexterity; Stampede's two no-plants score 2 more. They are
    separate tricks. Atom Bomb differs from Stampede by an opposite-side second dexterity,
    which scores an X-Dex.
  - Sources: FootbagMoves gives both names, formulas and ADD values. The Stanford list gives
    the same steps for "Flailing ss Symposium Mirage (Stampede)", `Z-!0.+!1-Z`, and
    "Flailing ss Nova (Bill & Ted's Bogus Journey)", `Z-!0.+!1-0+Z`, with no ADD. The two
    may not be independent (`reconciliation/STANFORD.md`), so count them as one line of
    evidence. Neither trick has been verified by video: FootbagMoves marks both "No Video
    Available". No page may suggest otherwise.
  - These additions do not interpret `>>` or change the positional doctrine.
  - To carry out, data: in `red_additions_2026_04_20.csv` add both tricks, Stampede on
    mirage and Bogus Journey on double leg over, each with the modifier links
    `flailing|symposium`; file them in the Mirage and Double Leg Over families, as Atom Bomb
    and Nova are. Put each formula and its FootbagMoves source in
    `red_corrections_2026_04_20.csv`, and each scoring line in
    `freestyleResolvedFormulas.ts`. In `alias_overrides.csv` show the two Flailing Same Side
    names as structural names. In `alias_additions.csv` add, not shown, Flailing far Symp.
    Mirage (Atom Bomb), Flailing ss Symposium Mirage (Stampede), Flailing ss Symposium
    Double Legover and Flailing ss Nova (both Bogus Journey). The page title must read "Bill
    and Ted's Bogus Journey", apostrophe included.
  - To carry out, Name Archive and tests: in `EV_FORMULA_IDENTITY_ROWS.csv` point those
    names, and Flailing ss Symposium Mirage (Stampede), at the ruled tricks, and drop the
    working totals that say the written Symposium "adds nothing". Mark Flailing ss Symposium
    Double Over Down, Your Sister, Flailing Dolomite (Your Sister) and Flailing ss Symposium
    Whirl as under investigation (`RED_QUEUE.md`). Regenerate; bring
    `tests/fixtures/freestyleDictionarySnapshot.json` into line.
  - Done when both pages show their name, shown name, formula, ADD and scoring; every name
    above leads in search and the Name Archive where it is ruled to; both tricks are listed
    under Flailing, Symposium and their family; the four held names lead to no trick; and
    these additions alone raise the dictionary's count by two, one at 5 ADD and one at 6.
- **Nine names that two sources tie to different tricks** (curator ruling, 2026-12-31).
  These settle specific historical names. They do not change what "far", Barraging,
  Furious or any other structural word means, and authorize no formula, ADD, new trick or
  merge. Four entries move:
  - Barraging Barfly Swirl, from Furious Barfly Swirl to Nemesis Swirl (7), search-only.
    FootbagMoves gives it as Nemesis Swirl's technical name, and the rules expert ruled
    "Barraging Barfly is Nemesis, but it's explained more like Furious Barfly".
  - Stepping far Symp. Double Down, from Stepping Symposium Paradon to Torch-R Rack (6),
    search-only. PassBack gives it to Torch-R-Rack. This reverses the 2026-07-14 reading
    that "far" names the Paradon cell here; Stepping Symposium Paradon keeps its entry.
  - Whirlygig, from Stepping Symposium Whirl to Blurry Symposium Whirl (6), a shown name.
    FootbagMoves and the Stanford list call it Blurry Symposium Whirl, and PassBack's
    record scores it 6. Against: PassBack's dictionary, "Stepping far Symp. Whirl", names
    no paradox.
  - Big Apple Sauce / Chilly Pilly Sauce and Big Applesauce, from Spinning Miraging
    Symposium Torque to Big Apple Sauce (8), search-only. FootbagMoves gives both names to
    one trick with a paradox. PassBack and the Stanford list name the movement without one.
    The trick's slug is `big_apple_sauce` and its page title, Spinning Paradox Miraging
    Symposium Torque, does not change. Confirmed 2027-01-01 with the earlier ruling in view.
    - Superseded: the earlier curator ruling that bound the folk name to the paradox-free trick,
      Spinning Miraging Symposium Torque (7). Its evidence stays on record: PassBack's "Big
      Applesauce", "Spinning far Miraging Symp. Torque", and the Stanford list's "Spinning
      Miraging Symposium Torque (Big Apple Sauce)", neither naming a paradox. Mark that ruling
      superseded where it is still stated as in force: `red_corrections_2026_04_20.csv`,
      `display_name_exceptions.csv` and `alias_overrides.csv`.
    - For later review, no change now: FootbagMoves scores the trick 9, with an X-Dex, and
      footbag.org move 190 writes the paradox on the second dexterity, where ours is on the first.
      Neither trick's formula or ADD changes.

  Five stay:
  - Pogo far Mirage on Pogo Mirage (3), search-only.
  - Superduperfly on Spinning Superfly (6), search-only and provisional: see "Spun Down
    compounds" in `RED_QUEUE.md`.
  - Swifter on Stepping Swirl (4), a shown name. PassBack: "Somtimes used to refer to
    'Drifter Swirl', but usually 'Stepping far Swirl'", and both its Swifter records are of
    Stepping Swirl. FootbagMoves and the Stanford list use Swifter for Drifter Swirl. That
    historical use is recorded here only: no second alias.
  - Slapdown on Quantum Butterfly Same Side (4), a shown name. PassBack, FootbagMoves and
    the Stanford list all give these steps. Slapping itself stays undefined.
  - Illusioning Symposium Eggbeater on Atomic Symposium Eggbeater (5), search-only and
    provisional, not a settled identity: see "What the historical Illusioning names are"
    in `RED_QUEUE.md`.

  To carry out:
  - Names: in `red_additions_2026_04_20.csv` move the aliases `barraging barfly swirl`,
    `stepping far symp double down`, `whirlygig` and `big applesauce` to the ruled rows. In
    `alias_overrides.csv` keep them unshown except `whirlygig`, and correct the reason on
    `stepping_far_symp_double_down`, which calls it an abbreviation of the canonical name.
    Add Chilly Pilly Sauce to `alias_additions.csv`, not shown.
  - Name Archive: in `EV_FORMULA_IDENTITY_ROWS.csv` point Stepping far Symp. Double Down and
    Big Apple Sauce / Chilly Pilly Sauce at the ruled tricks; take `whirlygig` and `swifter`
    off the hold list in `src/content/freestyleEvReviewHold.ts`; regenerate; bring
    `tests/fixtures/freestyleDictionarySnapshot.json` into line.
  - Records: leave David Clavens's Whirlygig record (9 completions, 2010-09-01) and both
    Swifter records as stored.
  - Media: `curated/freestyle_tricks/stepping_symposium_whirl_826b4288.meta.json` starts at
    `t=244`, where PassBack lists Clavens's "Unique 3-Dex" record; his Whirlygig record is
    at `t=430` of the same video. A person watches the clip before any tag changes.
  - Done when each name leads in search to its ruled trick and no other; Blurry Symposium
    Whirl shows Whirlygig and Stepping Symposium Whirl does not; the Whirlygig record links
    there and shows 6 ADD; and the trick count and every ADD are unchanged. Nothing here
    blocks launch.
- **POD is a name of Pixie Double Over Down** (curator ruling, 2026-11-22, confirmed
  2026-12-31). POD is a search-only name of Pixie Double Over Down (5). The Name Archive's
  historical entry "POD, Pixie Over Down" belongs there too. Pixie Over Down stays a separate
  canonical trick (4), and searching its full name leads to its own page: PassBack's combined
  name is a historical label, not our canonical term. No formula, ADD, merge or new trick.
  - Evidence for the name: FootbagMoves calls POD "Pixie ss Double Over Down", 5,
    `Toe > Same In (DEX) >> Same Out (DEX) > Same Out (DEX) > Op Clip (XBD)(DEL)`, our Pixie
    Double Over Down step for step. PassBack gives "POD, Pixie Over Down" as "Pixie DOD,
    Pixie near Double Down", with a dex count of 3.
  - Why the footage ruling of 2026-07-13 does not settle the name: it established a movement,
    the setting leg performing the pixie dexterity and returning for one downtime over. The
    clip comes from a pixie-set compilation whose listed items include "Pixie Over Down", and
    the viewing choice offered POD as the label for the single over-down. So it stands as
    evidence for the trick Pixie Over Down, not for what POD meant historically. The
    2026-07-14 move of POD to Pixie Over Down rested on it and is not in force.
  - To carry out: in `EV_FORMULA_IDENTITY_ROWS.csv` point "POD, Pixie Over Down" at
    `pixie_double_over_down`, clear its footage-based formula, `verified-footage` state and
    retarget note, and regenerate. The `pod` alias is already right. Correct the provenance
    note on the `pixie over down` row of `red_additions_2026_04_20.csv`, which still says the
    alias moves there.
  - Tests: extend `tests/unit/freestyle-pixie-over-down.test.ts` so POD and the archive entry
    lead to Pixie Double Over Down, and the full name "Pixie Over Down" to its own page.
  - "Pixie near Double Down" is a search-only name of Pixie Double Over Down too (curator
    ruling, 2026-12-31), on the same PassBack evidence. Add it to `alias_additions.csv`, not
    shown; in `EV_FORMULA_IDENTITY_ROWS.csv` point its entry there and replace the "never
    pixie_double_over_down" hold. It is the only name in decision group D1, which closes.
    In `tests/unit/observational-universe-consistency.test.ts` turn the hold test into one
    that requires this target, and take D1 out of the group list; in
    `tests/integration/admin.emerging-vocabulary.routes.test.ts` filter on another group.
  - Done when searching "POD" opens Pixie Double Over Down, searching "Pixie Over Down" opens
    Pixie Over Down, the archive entry links to Pixie Double Over Down, and both tricks keep
    their formula and ADD.
- **Names that rest on an undefined word** (curator ruling, 2026-12-31). Four principles
  govern them:
  - An undefined structural term does not by itself invalidate an independently established
    historical trick identity.
  - A name is not classed as another name for a dictionary trick when no such trick has been
    established.
  - Where a source's mechanics conflict with the proposed trick, the mapping is held unless
    enough independent evidence establishes the identity.
  - Unresolved names are grouped under the existing investigations, not given one each.

  Two names stay:
  - Frantic Legover on Pixie Quantum Legover (4), a shown name. PassBack's record of it is
    "Pixie Quantum Legover (op)", 4 ADD. This is one trick's historical identity, not a
    definition of Frantic.
  - Spinning near Double Down on Bullwhip (5), search-only and provisional: see "Spun Down
    compounds" in `RED_QUEUE.md`.

  These lead to no trick and read "Under investigation":
  - Little Apple, under Spyro. It leaves Gyro Symposium Mirage's page and its search.
    FootbagMoves calls it "Spyro Symposium Mirage" and writes the steps of our Gyro Symposium
    Mirage, but by the rules expert's ruling a spyro plants the free foot and a gyro does not.
  - Leaning Mirage (Leaning Jowler) and Leaning Jowler, under Leaning. They leave Surging
    Mirage: FootbagMoves writes a front spin, Surging Mirage has a back spin, and a reversed
    direction is a different trick.
  - Twinspinning Mirage (Tornado), under Twinspinning.
  - Phasing Mirage (Phase), Phasing Osis (Spiral) and Phasing Dyno (Downward Spiral), under
    Phasing.
  - Twenty more Name Archive entries, each marked as another name for a dictionary trick
    while naming none, grouped by their "Undefined operators" entry in `RED_QUEUE.md`:
    - Arctic: Arctic Butterfly (Arc Walk).
    - Frantic: Frantic Mirage (Frenzy).
    - Fusing: Fusing Mirage (Philibuster).
    - Leaning: Leaning Osis (Macon Bacon); Leaning Torque (Timberwulff).
    - Neutron: Johny Quest / Neutron Smasher; Neutron Smasher / Johny Quest; Neutron DLO
      (Cataclysm); Neutron Mirage (Neutron Smasher) (Johnny Quest).
    - Slapping: Slapping Diving Butterfly (Alpine Slap Down); Slapping Illusion (Slap);
      Slapping Legover (Toe Schmoe); Slapping Osis (Osmosis).
    - Slicing: Slicing Infinity (Lawn Moir).
    - Twisted: Twisted Mirage (Twist).
    - Wonton: Pixie Wonton Butterfly (Wookie); Wonton Butterfly (Frontside Tripwalk); Wonton
      Illusion (Frontside Toe Blizzard); Wonton Mirage (Frontside Toe Blur).
    - Wrecking: Wrecking Torque (Spinning Mobius).
  - None of the twenty was found as a dictionary trick, other name or record (checked
    2026-12-31). For three, the sources disagree on the technical name: PassBack gives Lawn
    Moir as "Slicing far Butterfly" and Twist as "Rev. Swirl", and FootbagMoves gives Slap
    as "Slapping Mirage".

  To carry out:
  - Names: delete `little apple` from the gyro symposium mirage row of
    `red_additions_2026_04_20.csv` and Leaning Jowler from `alias_additions.csv`, whose
    reason wrongly says its steps match Surging Mirage exactly.
  - Name Archive: in `EV_FORMULA_IDENTITY_ROWS.csv` give every held entry the investigation
    named above (Q02, or Q14 for Little Apple) and no target. Little Apple has no row: append
    one. Keep each entry's name and source. Take `frantic legover` and `little apple` off the hold list in
    `src/content/freestyleEvReviewHold.ts`; regenerate; bring
    `tests/fixtures/freestyleDictionarySnapshot.json` into line.
  - Done when each held name reads "Under investigation", links to its investigation and
    leads to no trick in search; Gyro Symposium Mirage no longer shows Little Apple; Pixie
    Quantum Legover still shows Frantic Legover and its record still links there; and the
    trick count, formulas and ADD are unchanged. Nothing here blocks launch.
- **Shown and search-only names: nine side-word names, Merlin, Toxic and Golden Shower**
  (curator ruling, 2026-12-31). The general policy is in `docs/FREESTYLE.md`, "Which names a
  trick shows". Under it:
  - Magellan (3) shows Pixie Same Side Legover, the side being what separates it from Pixie
    Legover. Pixie Same Legover, footbag.org's spelling, stays search-only as a historical
    variant.
  - Search-only: Nuclear near Butterfly (Barfry, whose catch is with the rules expert),
    Nuclear far Butterfly (Matador), Stepping Opposite Side Butterfly (Ripwalk), Stepping
    Ducking far Double Over Down (Leviathon), Inspinning Same Side Butterfly (Inspinning
    Butterfly), Stepping Opposite Side Reverse Whirl (Stepping Reverse Whirl), Stepping
    Opposite Reaper (Stepping Double Switch Over) and Stepping Opposite Osis (Torque).
  - Merlin stays shown on Miraging Symposium Mirage (4) and Toxic on Miraging Symposium
    Whirl (5). The questions open on those tricks do not put the names in doubt.
  - Golden Shower becomes search-only on Stepping Ducking Symposium Eggbeater (6),
    provisionally, until the rules expert answers the identity question already put to him.
    PassBack gives it as "Stepping Ducking far Symp. Eggbeater"; FootbagMoves as "Blurry
    Ducking Eggbeater", 6, with a paradox and no symposium.
  - Earlier rulings on single names stand and are not reopened. No formula, ADD, canonical
    name, classification or trick count changes.
  - To carry out, names: in `alias_additions.csv` add Pixie Same Side Legover to Magellan,
    shown, as a structural name. In `alias_overrides.csv` keep the nine existing names unshown and
    replace each "Pending ruling: whether a side word written in full belongs in a shown
    name." with its reason above; add Golden Shower as `retype,common,0` with its reason.
  - To carry out, Name Archive and tests: regenerate; Golden Shower's entries stay in the
    archive, as does every source spelling; bring
    `tests/fixtures/freestyleDictionarySnapshot.json` into line.
  - Done when Magellan shows Pixie Same Side Legover and both spellings find it; no alias
    carries the pending side-word reason; Stepping Ducking Symposium Eggbeater shows no
    Golden Shower, though search still finds it; and Merlin and Toxic still show. Nothing
    here blocks launch.
- **Fifteen held names with no steps on record** (curator ruling, 2026-12-31). All fifteen
  become findable in the Name Archive, and none leads to a dictionary trick. The general
  policy is in `docs/FREESTYLE.md`, "How Emerging Vocabulary classifies an unsettled name".
  - Under investigation, each linked to its existing investigation: Frantic Clipper
    (Frantic), Fusing Clipper (Fusing), Slapping DLO (Slapping), Symple ATW and Symple
    Reverse ATW (Symple), Scattered Whirl ("Whether Scattered and Broken are one set" in
    `RED_QUEUE.md`) and Double Whip (how double and triple names score).
  - Community name on record: Delusional Butterfly, Quasi Whirl, Warped DLO, Peeking Osis,
    Splicing Infinity, Flailing Blacula, Reverse Walkover and Symposium Bubba Beater. No
    investigation is opened for these.
  - Pawel Nowak's Double Whip record (6, 2018) stays with its review note. Uncertainty about
    a movement's identity or scoring does not invalidate a documented achievement.
  - No formula, ADD, alias or dictionary trick is added or changed, and no question goes to
    the rules expert. Each name keeps its source, spelling and provenance.
  - None of the fifteen was found as a dictionary trick or an alias (checked 2026-12-31).
  - To carry out, hold list: remove all fifteen from `src/content/freestyleEvReviewHold.ts`.
  - To carry out, `EV_FORMULA_IDENTITY_ROWS.csv`: set the blocker to Q02 on the Frantic,
    Fusing, Slapping and two Symple rows, each with its `undefined-operator:` subtype, and to
    Q03 on Double Whip. The eight community names need no change there: with no blocker they
    already classify as community names on record.
  - To carry out, Scattered Whirl: the generator accepts only a blocker in
    `QUESTION_REGISTRY.csv`, and the Scattered question is only in `RED_QUEUE.md`. Register
    that existing question, so the page has a section to link to, in the words of "Public wording
    of ten open questions" above.
  - To carry out, generated data and tests: regenerate the universe file and its statistics;
    bring the archive total in `tests/integration/freestyle.observational.routes.test.ts` and
    the hold-list tests into line.
  - Done when an archive search for each of the fifteen finds it with the outcome above, the
    outcome filter lists it, the seven link to their investigation, none links to a trick,
    and the Double Whip record and its note are unchanged. Nothing here blocks launch.
- **Held names that a source ties to a trick** (curator ruling, 2026-12-31). No formula,
  ADD, new trick or merge is authorized, and no question goes to the rules expert.
  - Shown on the trick's page: Your Mom on Atomic Symposium Paradon (6); Super Ego on Atomic
    Ducking Blender (6); Double Helix on Symposium Reverse Whirling Swirl (5), whose formula
    stays under its existing review in `RED_QUEUE.md`; Double Over Downing Osis on Motion (5).
  - Search-only: BS Fusion (Atomic Symposium Paradon), BS Pigbeater (Pandemonium), BS Reactor
    (Gary Coleman), Clipper far DSO (Reaper), Clipper far Grifter (Royale), Rev. Big Apple
    (Spinning Symposium Flux), Whirlwind Swirl (Swirlwind), Xbd Outside Stall (Dragon), Toe
    set os Double Over Down Flapper (Ricochet), Whipping Osis (Dyno), Illusioning far Clipper
    (Reverse Drifter), Toe near Triage (Trixie), Twisting near Toe (Blink) and Flaming Tard
    (Stepping Eggbeater). Flaming Tard keeps its provenance, but the trick's page does not
    show it, because the nickname contains a slur.
  - Search-only and provisional: Kiss of the Scorpion on Pixie Spinning Double Over Down (6),
    until the Down movement discrepancy is resolved (`RED_QUEUE.md`, "Spun Down compounds");
    and Pixie ss Original Tap on Sailing Mirage Same Side (4). The steps of the second are
    identical, `Toe > Same In (DEX) >> Same Out (DEX) > Same In (DEX) > Op Toe (DEL)`, which
    FootbagMoves gives as Tap Dance, but no source connects the two names.
  - Under investigation, leading to no trick: Torquescrew (the generic-set Miraging entry),
    Scorpions Toe Nail ("Spun Down compounds"), Zulu Le Loup ("What defines Zulu"), Massacre
    ("What the historical Illusioning names are"), Your Sister ("The X-Dex on three same-side
    Flailing tricks"), all in `RED_QUEUE.md`; and Frenzy (Frantic, Q02). As with Leaning
    Jowler, a different spin direction, catching side or setting surface is a real
    discrepancy even where the sources agree on a name.
  - Community name on record, leading to no trick: Bubba Beater and Bubba Legover.
  - X-Dex discrepancies kept for later review: FootbagMoves scores Your Mom and Super Ego 7,
    each with an X-Dex our formulas do not have. It writes Your Mom
    `Toe > Op Out (DEX) >> (no plant while) Op Out (DEX)(XDEX)(BOD) > Same Out (DEX) > Op Clip (XBD)(DEL)`
    and Super Ego
    `Toe > Op Out (DEX) >> Duck (BOD) >> Op Front Whirl (DEX)(XDEX) > (back) Spin (BOD) > Same Clip (XBD)(DEL)`.
    Both tricks keep 6.
  - The Name Archive and the trick page are separate. The archive keeps a name whose alias is
    search-only; the alias setting governs only the trick's page. Longer entries keep their
    own names and provenance and follow the short name's target or outcome: Atomic Blacula
    (Your Mom), Symposium Scattered Swirl (Double Helix) and Flaming Tard / Wet Dream to
    their tricks; Bubba Flail (Massacre), Flailing Dolomite (Your Sister), Toe Spinning Double
    Down (Scorpion's Toe Nail) and Zulu Infinity (Zulu Le Loup) to their investigations.
  - To carry out, names: in `alias_additions.csv` add the twenty names that lead to a trick,
    four shown and sixteen not, each with its reason. Add none for the other names.
  - To carry out, Name Archive: take all twenty-seven off the hold list in
    `src/content/freestyleEvReviewHold.ts`. In `EV_FORMULA_IDENTITY_ROWS.csv` give each name
    and each longer entry its target, or its investigation and no target; release Bubba
    Legover from its pending curator decision. `namesShownOnTheirTrick` in
    `src/services/freestyleService.ts` lists only shown aliases today: make it list
    search-only ones too, each linked to its trick, and correct its comment.
  - To carry out, investigations: the Miraging, Spun Down, Zulu, Illusioning and Flailing
    questions are only in `RED_QUEUE.md`. Register each existing question in
    `QUESTION_REGISTRY.csv`, as for Scattered Whirl above, so the page has a section to link
    to.
  - To carry out, generated data and tests: regenerate the universe file and its statistics;
    bring `tests/fixtures/freestyleDictionarySnapshot.json`, the archive total and the
    hold-list tests into line, and add a test that a search-only name stays in the archive
    and off its trick's page.
  - Done when each name leads in search and the Name Archive where it is ruled to; only the
    four shown names appear on their trick's page; the longer entries are all still listed;
    and trick count, formulas and ADD are unchanged. Nothing here blocks launch.
- **Held names whose movement a source describes** (curator ruling, 2026-12-31). No formula,
  ADD, dictionary entry or merge is authorized, and no question goes to the rules expert.
  - Search-only: Triple ATW in-out (Triple Around the World), Triple ATW out-in (Triple
    Orbit), Midtime Toe near Mirage (Pixie) and Midtime Toe near Illusion (Fairy). PassBack
    gives the last two as the archaic meanings of Pixie and Fairy.
  - Under investigation, leading to no trick: Ill Frenzy and Kill Frenzy (Frootie), Johny
    Quest and Neutron Smasher (Neutron), Johny Vodka (Fyro) and Slapping Clipper (Slapping),
    all Q02; Double-dex Twist, Far Triple Over Down, Toe set os Triple Over Down and Toe set
    ss Triple Over Down (Q03); Toe midtime near Whirr (Terraging, Q05); Butterfly Symp. Blink
    and Spyro Symposium Torquescrew (Twisting and Spyro, Q14); and Mama Curve ("What the
    historical Illusioning names are" in `RED_QUEUE.md`).
  - Community name on record, leading to no trick: Flaming Homer, Jolimont ss Mirage, Null
    Butterfly, Smiling Far Butterfly, Toe set os Double Over Down Dragon, Toe set os Double
    Over Downing Osis, Wiggle Butterfly and Butterfly Swivel, which has no known formula.
  - Entries already public that claim another name for a dictionary trick while naming none
    take the outcome of their match. Under investigation: Orpheus and Triple Over Down
    (Orpheus), Double Reverse Swirl (Revstein), all Q03, and Gyro Symposium Torque Screw
    (Moirius), Q14. Community name on record: Fairy ss Eggbeater (Flaming Homer), Symposium
    Whirling Swirling Mirage (Croxton), Double Butterfly Dragon (Pteradon), Paradon Osis
    (Ocean) and 84 / Wiggle Walk. The entry Fairy ss Eggbeater is Flaming Homer's own
    technical name and makes the same claim, so it takes the same outcome.
  - Candidates for a later dictionary entry, an internal note with no public label. Each is
    FootbagMoves' name, technical name, ADD and formula, and it marks each "No Video
    Available". None was found in the dictionary by formula (checked 2026-12-31).
    - Flaming Homer, Fairy ss Eggbeater, 4:
      `Toe > Same Out (DEX) >> Same Out (DEX) > Op Out (DEX) > Same Toe (DEL)`
    - Croxton, Jolimont ss Mirage, 5:
      `Clip > (no plant while) Op Front Whirl (DEX)(BOD) > Op Back Swirl (DEX) >> Op In (DEX) > Op Toe (DEL)`
    - Nullwalk, Null Butterfly, 5:
      `Clip > Op In (DEX) > Same Out (DEX) >> Op Out (DEX) > Op Clip (XBD)(DEL)`
    - Smile, Smiling Far Butterfly, 5:
      `Clip > Same Back Swirl (DEX) > Op In (DEX) >> Op Out (DEX) > Op Clip (XBD)(DEL)`
    - Pteradon, Toe set os Double Over Down Dragon, 4:
      `Toe >> Op Out (DEX) >> Same Out (DEX) >> Op Dragon (XBD)(DEL)`
    - Ocean, Toe set os Double Over Downing Osis, 5:
      `Toe >> Op Out (DEX) > Same Out (DEX) >> (back) Spin (BOD) > Same Clip (XBD)(DEL)`
    - 84 / Wiggle Walk, Wiggle Butterfly, 5:
      `Toe > Same In (DEX) > Same Out (DEX) >> Op Out (DEX) > Op Clip (XBD)(DEL)`
  - The candidates wait for version 2 unless later evidence gives a compelling reason to add
    one before launch.
  - To carry out, names: in `alias_additions.csv` add the four search-only names, unshown,
    each with its reason. Add none for the other names.
  - To carry out, Name Archive: take all twenty-six off the hold list in
    `src/content/freestyleEvReviewHold.ts`. In `EV_FORMULA_IDENTITY_ROWS.csv` give each name
    under investigation its blocker and no target; on the entries already public, clear
    `same-formula-row` and the alias disposition, and give the investigated ones their
    blocker. Mama Curve needs the Illusioning question registered, as above. Keep every name
    and source spelling.
  - To carry out, generated data and tests: regenerate the universe file and its statistics;
    bring `tests/fixtures/freestyleDictionarySnapshot.json`, the archive total and the
    hold-list tests into line. With the two entries above, the hold list keeps only Fracture,
    once the rulings on Void, Swifter, Whirlygig, Frantic Legover and Little Apple are built.
  - Done when the four names lead to their trick in search and the Name Archive; every other
    name above is listed with its outcome and no trick; and trick count, formulas and ADD are
    unchanged. Nothing here blocks launch.
- **Five corrections where a page contradicts a ruling** (curator ruling, 2026-12-31). No
  formula, ADD or new trick is authorized, and no question goes to the rules expert.
  - Barraging. In the `furious` note of `trick_modifiers.csv`, replace "Barraging is a legacy
    name pattern for this same set, not a separate timing-defined operator; barraging-named
    tricks decompose to Furious and keep their names for continuity." with "The Trick
    Dictionary uses Furious for this set. Historical Barraging names are retained for
    search." In `freestyleOperators.ts`, the Barraging definition ends "Barraging is a
    historical name for the Furious set. The Trick Dictionary uses Furious for this set." in
    place of its first and last sentences, and its source note reads "Historical name,
    retained for search."
  - Barraging, elsewhere: `symbolic_grammar/glossary_crosslinks.csv` and
    `symbolic_modifier_groups.csv` still call it a "+1 universal body modifier"; correct both
    to the historical name for the Furious set (+2). The header and describe name of
    `tests/unit/freestyleVariantClusterConsistency.test.ts` say Furious and Barraging are
    distinct; bring them into line. The other Barraging text agrees with the ruling.
  - Build lines. The line is made from registered modifier links, so it drops a leading
    dexterity. Make it take every scored part from the stored breakdown, in that order, once
    each. Big Apple Sauce (8) reads "Osis → Torque → + spinning + leading dexterity +
    paradox + symposium", and Spinning Miraging Symposium Torque (7), Paratoxic (6), Mofly
    (6) and Armageddon (6) gain the same part. Add a test that each line's parts, with the
    parent trick, add up to the stored ADD.
  - Spyro's text, in `red_additions_2026_04_20.csv` and `red_corrections_2026_04_20.csv`.
    Description: "A gyro in which the foot that normally stays off the ground touches down."
    Technique: "Spin as in a gyro, but plant the foot that would normally stay off the
    ground. That plant distinguishes a spyro from an ordinary gyro." Learning: "Make sure the
    foot touches the ground during the movement." Prerequisites: "A comfortable gyro." State
    no timing for the plant.
  - Spyro joins the trick lists at its stored 1 ADD and keeps its review notice; this does
    not settle what Spyro adds. Surging stays off the lists and findable through search
    until its investigation closes. Remove `spyro`, its comment and the header's mention of
    it from `freestyleTrickKindOverrides.ts`. Three tests expect Spyro to be hidden:
    `freestyle.routes.test.ts`, `freestyle.curator-content.routes.test.ts` (`NOT_TRICKS`)
    and any count in `freestyle.trick-kind-filter.routes.test.ts`. Bring list totals and
    `tests/fixtures/freestyleDictionarySnapshot.json` into line. In
    `symbolic_grammar/symbolic_topology_groups.csv` Spyro sits in a group described as "Pure
    delay surface", though it ends in a kick; move it or correct the description.
  - Solestice. In `freestyleRecordCuratorReview.ts` the note becomes "An osis caught on the
    flapper, the cross-body sole delay. Which side it is caught on is not yet confirmed."
    Nick Polini's record, its 4 ADD and its mark stay, and it gets no dictionary entry.
  - Done when the Furious and Barraging pages, the five build lines, the Spyro page and lists
    and the Trick Records note read as above; Surging is in search and no list; and formulas
    and ADD are unchanged. Nothing here blocks launch.
- **Name Archive entries that say they are another name for a trick** (curator ruling,
  2026-12-31). An entry may say so only when it leads to a live trick. An earlier ruling on a
  name always wins. No formula, ADD, new trick or merge is authorized, and no question goes
  to the rules expert.
  - Before adding any name, check existing aliases, trick names, conflicting targets and
    earlier rulings. Never move a name search already resolves: record the clash for review.
  - Linked entries that name their trick: 64 names in them do not lead to it in search.
    Forty-two become search-only names of the trick their entry links to: Bubba PS Eggbeater,
    DOD Osis, Double Drifter, Tamboura, Far Double Switchover, Cower, Grab Your Balls and
    Squeeze, Barrifter, Paradon Flapper, Slapping Butterfly, Poisonous Toe, S&M Smasher,
    Ducking PS Whirl, Fairy DLO, Toe ss Eggbeater, Fairy ss Pickup, Pixie Ducking DLO, Pixie
    Miraging Butterfly, Pixie Spinning Blender, Pixie Spinning Whirl, Pixie ss Legover, Toe ss
    DLO, Triple Pixie, Quantum DOD, Gyro Diving Symposium Whirl, Gyro Double Down, Spinning
    Double Down, Spinning Motion, Spinning PS Whirling Swirl, Paradox Miraging Symposium
    Mirage, Quasi Butterfly, Quasi Illusion, Quasi Symposium Whirl, Symposium DLO, Paradox
    Symposium Blur, Blazing Whirl, Reverse Whirling Osis, Paradox Flux, Nuclear Symposium DLO,
    Slapping Weaving Butterfly, Illusioning Clipper and Stepping DDD.
  - For nine more the Stanford list's steps differ from the trick's in a side or a direction. A
    source naming a trick does not by itself override conflicting mechanics, and the Stanford
    list and FootbagMoves count as one witness. Curator ruling, 2027-01-01:
    - Search-only: Double Butterfly on Paradon. The footbag.org steps and our own movement
      description, one leg circling twice, support it. How the second side is written stays
      with the Down-family entry in `RED_QUEUE.md`.
    - Search-only and provisional, the trick's formula being unresolved ("Five formulas the
      sources write differently" in `RED_QUEUE.md`): Double Mirage on Barrage, Warped Mirage on
      Warp, Fairy Spinning Legover on Fairy Merkon, Surfing Blender on Big Papa Smurf and Quasi
      Mirage on Paradox Blur. Double Mirage is also a general description: the Stanford list
      writes it from any set, while FootbagMoves' "Clipper set Double Mirage" is Barrage. Only
      the Stanford list uses the name Quasi Mirage, and approving it, or the other Quasi names,
      does not define a Quasi operator.
    - Community name on record, no target: Pixie Gyro Torque, Surging Blender and Surging
      Double Down. The names already approved on Pixie Mobius, Margaritaville and Venom stand.
      Pixie Gyro Torque (Pixie Mobius), Stanford `Z+1.\-1/-X`, has the second dexterity
      opposite, ours same. Surging Blender (Margaritaville), Stanford `X\+1.-1\+X`, has the
      first dexterity same, ours opposite; FootbagMoves has the same sides but names it Surging
      Paradox Blender, and with and without paradox are separate tricks here. Surging Double
      Down (Venom), Stanford `X\-1.-0+0-X`, has the first dexterity opposite; ours, footbag.org
      and FootbagMoves have it same, and PassBack says "Surging far Double Down".
  - Three were already ruled: Chilly Pilly Sauce, Leaning Mirage and POD.
  - Seven are not added, and the clash is recorded for review: Stepping Butterfly (search
    leads to Ripwalk, the archive to Sidewalk); Miraging Swirl (its sources use Swifter for
    Drifter Swirl, the archive links Stepping Swirl); Nobius (the source's name points at
    Surging Same Side Osis, its steps at Gyro Blender); Illusioning Legover (the Illusioning
    question); Spyro Legover and Spyro Gyro (a spyro plants the free foot, a gyro does not);
    and Fairy Gyro Symposium Torque (the Stanford list's two spins run the other way round
    from Genuphobia's).
  - Entries that name no trick, 134 on the page. Three go to a trick already ruled: Lotus /
    Void, Atomic Blacula (Your Mom) and Symposium Scattered Swirl (Double Helix). Sixty-one
    are under investigation, each under one existing question:
    - Undefined words (Q02): Phasing Dyno (Downward Spiral), Phasing Mirage (Phase), Phasing
      Osis (Spiral), Johny Quest / Neutron Smasher, Neutron Smasher / Johny Quest, Slapping
      Diving Butterfly (Alpine Slap Down), Slapping Illusion (Slap), Slapping Legover (Toe
      Schmoe), Slicing Infinity (Lawn Moir), Twisted Mirage (Twist), Wonton Butterfly
      (Frontside Tripwalk), Wonton Illusion (Frontside Toe Blizzard), Wonton Mirage
      (Frontside Toe Blur), Twinspinning Mirage (Tornado), Wrecking Torque (Spinning Mobius)
      and Zipwalk.
    - Count words (Q03): Double Wauxpin (Paradauxpin), double-dex Drifter/(midtime)
      Barraging far Clipper, Triple Over Down (Orpheus), Orpheus, Double Whirling Swirl
      (Whirring Swirl), Double Spinning Double Down (Spinning Scorpion's Tail) and Dwirl.
    - Repeated operators (Q04): Spinning Miraging Symposium Miraging Refraction (Anonymous).
    - Terraging (Q05): Terraging ss Clipper (Terawhirl).
    - Cross-body rake (Q06): Crossbody Rake (XBD Rake), Fairy ss XBD Rake (Swish), Fairy XBD
      Rake (Freak), Pixie Butterfly XBD Rake (Dimwalk Rake), Pixie Ducking Butterfly XBD Rake
      (Phoenix Rake), Pixie XBD Rake (Swerve), Spinning Ducking PS Whirling XBD Rake (Montage
      Rake), Super Fly XBD Rake (Super Fly Swatter) and Sasquatch / Warlock.
    - Inward on a gyro (Q09): Inward Gyro Torque (Inward Mobius).
    - The osis spin and catch (Q10): Atomic ss Osis, Barraging far Osis, Ducking Far Osis,
      Fairy ss Osis, Far Osis, Ferocious / Flow, Illusioning far Osis, Miraging far Osis and
      Pixie ss Osis (Maverick).
    - Twisting and Spyro (Q14): Gyro Symposium Torque Screw (Moirius).
    - In `RED_QUEUE.md` only, to be registered first. Generic Miraging: Miraging Double
      Switchover (Kilo), Miraging far Clipper, Miraging Gyro Toe (Jughandle) and Clipper far
      (downtime) Miraging Symp. Mirage. Illusioning: Bubba Flail (Massacre). Spun Down
      compounds: Toe Spinning Double Down (Scorpion's Toe Nail), Spinning Double Down Swirl
      (Scorpion's Tail Swirl), Fairy Spinning Double Down (Fairy Tail) and Gyro Shaft
      (Symposium Bullwhip). Zulu: Zulu Far Clipper (Red Ribbon) and Zulu Infinity (Zulu Le
      Loup). Same-side Flailing X-Dex: Flailing Dolomite (Your Sister). Fracture and
      same-side Sailing: Sailing ss DLO (Fracture), Sailing ss Butterfly (Sail Down) and Fairy
      ss DLO (Glaucoma). Down-family frame: Far Double Over Down.
  - Seven entries hold something that is not a name (curator ruling, 2027-01-01). The policy
    is in `docs/FREESTYLE.md`, "How Emerging Vocabulary classifies an unsettled name".
    - Corrected: X(unwrap) reads "Unwrap", community name on record, no target, because the X
      is the Stanford list's clipper symbol. "Torch-r Rack torture rack (Stepping Superfly)"
      reads "Torch-r Rack (Stepping Superfly)" and leads to Torch-R Rack (6), because footbag.org
      move 281 gives "torture rack" as the pronunciation; that search name stays. DLO
      ("dee-ell-oh"), Double Legover reads "DLO, Double Legover" and leads to Double Leg Over,
      because the quoted part is PassBack's pronunciation.
    - Not listed publicly: L(wrap) and its folded L_(walk), the Stanford list's steps for
      Wrap and Walk Over; Smear>Fairy ss [Legover/Pickup], a PassBack two-trick combination;
      Calf Stall w/ leg in "Whirl" position, PassBack's description of its Cloud; and
      Whirl/swirl, which names two tricks and was not found in the footbag.org move data.
      The names Wrap, Walk Over, Cloud Stall, Whirl and Swirl are unaffected.
  - The other sixty-six are community names on record. They take no blocker and no target.
  - To carry out, in this order. First make the archive list search-only names, as ruled under
    "Held names that a source ties to a trick": until then each new search-only name can drop
    its own entry from the page. Then add the forty-two, and the six from the nine, to
    `alias_additions.csv`, unshown, each with its reason; the five provisional ones say so. Set
    `review_aspect` to `notation` on Barrage, Warp, Fairy Merkon and Big Papa Smurf in
    `red_corrections_2026_04_20.csv`, which shows the existing "Exact notation under review."
    notice. Paradox Blur keeps its ADD notice, since a trick holds one. Then, in `EV_FORMULA_IDENTITY_ROWS.csv`, clear `same-formula-row`
    from the entries above, give each its outcome's values ("How a ruling is written in the
    Name Archive ledger"), and regenerate. The file has 256
    `same-formula-row` rows: the rest are folded into another entry or already settled, and
    each duplicate takes its entry's outcome.
  - To carry out the seven corrections: keep every source row and spelling as imported, in the
    ledger, `promotion_candidates_deferred.csv`, `RECONCILIATION.csv` and
    `CLASSIFIED_UNIVERSE.csv`, and add the reason above to each ledger note. Give the five
    unlisted rows (L_(walk) included, or it would take L(wrap)'s place) an internal object
    type, `not-a-name`, and have `build_observational_universe_content.py` leave such rows out
    of the published file and list them in its internal report. `source-fragment` and
    `malformed` do not do this: both are published as "Set aside after review". For the three
    corrections, have the generator publish the corrected name from one committed map of
    source name to public name. Both act on every run, so a new import cannot bring the old
    entries back. Add no public outcome.
  - Tests, kept as permanent regression tests: every entry reading "Other name for a
    Dictionary trick" has a live trick; each added name is found by search and is absent from
    its trick's page; no trick name or existing alias changes target; every entry under
    investigation links to its investigation; no entry listed before the build drops
    out, except the seven entries just above; each of the five tricks with a provisional name shows its review
    notice; none of the five unlisted rows is published; the three corrected names are, and
    their old spellings are not; and Wrap, Walk Over, Cloud Stall, Whirl, Swirl and "torture
    rack" still lead to their tricks.
  - Done when those tests pass and the trick count, formulas and ADD are unchanged. Nothing
    here blocks launch.
- **Linked archive names that do not name their trick** (curator ruling, 2026-12-31). The
  other 53 linked entries. No formula, ADD, new trick or merge is authorized, and no question
  goes to the rules expert. Removing a target does not prove a name is a distinct trick: it
  means the proposed identity has not been sufficiently established. These rulings settle
  single names; they do not say what "far" means or that it implies a paradox.
  - Fourteen were already ruled and stand, each pointing at the trick that survives the ruled
    merges: Pixie far Eggbeater (Pigbeater), Pixie far Pickup (Paste), Spinning far Drifter
    (Lotus), Spinning far Blender (Spender), Spinning Ducking far Blender (Gangsta Party),
    Spinning Ducking far Whirl (Maelstrom), Pixie ss Double Over Down (Pixie Double Over
    Down), Flaming Tard / Wet Dream (Stepping Eggbeater), Illusioning Symp. Eggbeater (Atomic
    Symposium Eggbeater, provisional), Leviathan and Leviathan / Christina Aguilera
    (Leviathon), Shmoe (Schmoe), Pixie op Toe / Toe ss Mirage (Pixie), and Pixie ss Drifter
    (Catacomb), which leads to no trick.
  - Search-only, spelling: Fairy DLO (ss) (Fairy Double Leg Over Same Side), Fairy ss Mirage
    (Fairy Same Side Mirage), Baragging far Symp. Mirage (Rage), Symp. Tomahwak (Mullet).
  - Search-only, historical descriptions: Atomic far Butterfly (Atomic Butterfly), Fairy far
    Mirage (Fairy Mirage), Fairy near Pickup (Fairy Pickup Same Side), Pixie Ducking far DLO
    (Goliath), Pixie far DLO (Smog), Pixie far Legover (Pixie Legover), Pixie near Legover
    (Magellan), Quantum far Mirage (Quantum Mirage), Quantum far Torque (Quantum Torque),
    Stepping Ducking Far Butterfly (Ripped Warrior), Stepping Far Butterfly Swirl (Stepping
    Butterfly Swirl), Stepping Far Dyno (Stepping Dyno).
  - Search-only: Pixie ss Pickup on Paste Same Side. This maps the name only; whether Paste
    Same Side and Double Around the World are one trick stays open.
  - Community name on record, no target: Far Guay, Far Legover, Far Pickup, Far Reverse Whirl,
    Far Symposium Reverse Whirl, Ducking Far Legover, Ducking Far Pickup, Fairy ss Clipper,
    Fairy ss Swirl, Pixie ss Eggbeater, Symp Mirage (same side), Toe set Gyro Torque, Far
    Dyno, Fairy ss Barrage and Fairy ss Legover.
  - Under investigation, no target: Inward Gyro Guay, Inward Gyro Mirage, Inward Gyro Reverse
    Guay and Inward Gyro Symposium Mirage (inward on a gyro, Q09); Pixie ss DLO (the Fracture
    question, `RED_QUEUE.md`); Fairy ss Drifter (Casket), with Catacomb; and Illusioning far
    Symp. Butterfly, with Mama Curve, which is PassBack's name for it (Illusioning).
  - Source steps against ours, for the provenance. Stanford list: Far Guay `X.+1+L`, Far
    Legover `X.+0+Z`, Far Pickup `X.+1+Z`, Far Reverse Whirl `X.+0-X` and Far Symposium
    Reverse Whirl `X.+!0-X` have a same-side dexterity where ours is opposite; Ducking Far
    Legover `X^+0+Z` and Ducking Far Pickup `X^+1+Z` also start from a clipper, ours from a
    toe; Fairy ss Clipper `Z+0.-X` has the catch opposite; Fairy ss Swirl `Z+0.-6+X` the
    second dexterity opposite; Pixie ss DLO `Z+1_.+1-0+Z` and Pixie ss Eggbeater
    `Z+1_.+0-0+Z` the last dexterity opposite; the Inward Gyro names `X./-1+L`, `X./-1-Z`,
    `X./-0+L` and `X./-!1-Z` a front spin, ours a back spin. FootbagMoves: Toe set Gyro
    Torque (Tobius), `Toe >> (back) Spin (BOD) >> Op In (DEX) > (front) Spin (BOD) > Op Clip
    (XBD)(DEL)`, against Mobius's clipper set and same-side dexterity.
  - Far Dyno: FootbagMoves gives "Dyno (far)" and "Dyno (same side)" the same steps, so it
    does not tell the two apart. Fairy ss Barrage `Z+0_.+1+1-Z` and Fairy ss Legover
    `Z+0_.+0+Z` match our steps, but the Stanford list has Fairy Barrage as a separate trick
    and PassBack has Double Orbit as one.
  - Superseded: the five readings of 2026-07-14 in `EV_FORMULA_IDENTITY_ROWS.csv`, which
    called the four Inward Gyro names a "redundant restatement" of the plain gyro tricks and
    Toe set Gyro Torque an "entry surface only divergence" of Mobius. Keep each note, and add
    that this ruling supersedes it. The other dropped targets were intake matches, not
    rulings.
  - To carry out, after the steps of the entry above: add to `alias_additions.csv`, unshown,
    the seventeen search-only names and the eight from the first group not yet added (Pixie ss
    Double Over Down, Wet Dream, Illusioning Symp. Eggbeater, Leviathan, Christina Aguilera,
    Shmoe, Pixie op Toe and Toe ss Mirage). In `EV_FORMULA_IDENTITY_ROWS.csv` retarget or
    clear each entry and set its blocker. The Catacomb question is only in `RED_QUEUE.md`:
    register it with the others ("Public wording of ten open questions").
  - Done when the tests of the entry above pass for these names too, and the trick count,
    formulas and ADD are unchanged. Nothing here blocks launch.
- Terrage and Barrage are standalone AND compositional; Merkon is standalone;
  Sidewalk, Tombstone, Flail, and Omelette are common names that belong in the
  dictionary; Royale and Ripstein are primary entries; Eclipse counts its hop-over
  portion; Atom Smasher's count includes an X-Dex.
- Bedwetter start-delay eligibility (curator-relayed): Bedwetter may begin from
  either a clipper delay or an osis delay and remains Bedwetter from either
  start; the canonical formula writes the clipper start as the default form
  without narrowing that eligibility. This settles the start-delay question
  only; that Bedwetter and Shooting Legover are two distinct movements is a
  separate rules-expert ruling, recorded below.
- **Probe and clipper stall are distinct tricks** (curator ruling, 2026-11-23):
  Probe is the clipper stall reached from a blind set off the opposite shoulder,
  passing behind the head (footbag.org newmoves 35). Both keep their rows; the
  shared compact formula `SET > OP CLIP [XBD] [DEL]` is an accepted limit of the
  notation, and the distinction lives in each trick's structural definition.
- **Paradon and atomic butterfly are distinct tricks** (curator ruling,
  2026-11-23): they differ in which leg sets and which leg circles, and in
  Paradon's hop. Both keep their rows; the shared formula
  `TOE > OP OUT [DEX] > OP OUT [DEX] > OP CLIP [XBD] [DEL]` is the same accepted
  limit, and Paradon's `OP OUT > OP OUT` core stays the ruled Down-grid chassis.
  Dolomite and Legbreaker carry the same limit, differing only in where `>>` falls
  (curator ruling, 2026-12-31). Include both pairs in any review of what the notation can
  express.
- **Gyro and spinning compounds are distinct tricks** (rules-expert ruling by email,
  recorded 2026-11-23): "Keep them distinct even where their notation collides. Both
  receive an ADD for the turn." The gyro and spinning forms of Barfly, Butterfly Swirl,
  Double Over Down and Symposium Swirl keep their rows; their shared formula is an
  accepted limit of the notation, and both operators keep the +1 the registry gives
  them. The ruling does not define what distinguishes the two turns.
- **Butterfly and reverse whirl are distinct tricks** (rules-expert ruling by email,
  recorded 2026-11-23): "The defining physical distinction is knee-driven versus
  hip-driven." Butterfly and Reverse Whirl, and their pairs Dimwalk / Pixie Reverse
  Whirl, Ripwalk / Stepping Reverse Whirl, Spinning Butterfly / Spinning Reverse Whirl,
  Nuclear Butterfly / Nuclear Reverse Whirl, Fairy Butterfly / Fairy Reverse Whirl and
  Blazing Butterfly / Bling Blang, keep their rows; the shared formula is an accepted
  limit of the notation. Footbag.org's reverse whirl description gives the sides: the
  reverse whirl's dexterity is driven from the knee with the ankle circling the bag, the
  butterfly's from the hip through the upper leg.
- **Bedwetter and Shooting Legover are distinct tricks** (rules-expert ruling by email,
  recorded 2026-11-23): "They are two distinct movements." Both keep their rows; the
  shared formula `CLIP > OP IN [DEX] > OP OUT [PDX] [DEX] > OP OUT [DEX] > SAME TOE [DEL]`
  is an accepted limit of the notation. Stepping Paradox Eggbeater, Bedwetter's
  footbag.org technical name (newmoves 108), stays Bedwetter's.
- **Surging and Spinning Mirage are distinct tricks** (rules-expert ruling by email,
  recorded 2026-11-23): "They are distinct movements despite the notation collision."
  Both keep their rows; the shared formula `CLIP > (back) SPIN [BOD] > OP IN [DEX] > OP TOE [DEL]`
  is an accepted limit of the notation. Whether surging is a set, a modifier or a trick
  is a separate question this does not decide.
- **Reverse Torque and Same-Side Blender are distinct movements** (rules-expert ruling
  by email, recorded 2026-11-23): "Reverse Torque is an Outside-In dexterity to Far Osis.
  Same-Side Blender, or Blender, is an Inside-Out dexterity to Same-Side Osis." In the
  notation, outside-in is `OUT` and inside-out is `IN`; a far osis is an `OP CLIP` catch
  and a same-side osis a `SAME CLIP` one. Reverse Torque's stored notation
  (`SET > SAME IN [DEX] > (back) SPIN [BOD] > SAME CLIP [XBD] [DEL]`) writes an inward
  dexterity to a same-side catch and disagrees with the ruled movement; its correction
  is open.
- **Vudoo, not Voodoo** (rules-expert ruling by email, recorded 2026-11-23): "Correct
  the name from 'Voodoo' to Vudoo. It was created by Tuan Vu and scores 6 ADD by X-Dex
  standards. Keep Symposium Blur as a separate trick." Its notation is footbag.org move
  157's with an X-Dex on the opposite-side second dexterity; "voodoo" stays a hidden
  search name. Stepping Vudoo is called Voulez-Vu: Tuan Vu confirmed the name and that
  he hit it first. No source gives Voulez-Vu's ADD, so it has no row. The creator is
  recorded here as provenance only; public pages credit no person for a trick.
- **Merlin is Miraging Symposium Mirage** (rules-expert ruling by email, recorded
  2026-11-23), distinct from Symposium Miraging Mirage. Both rows stay; their stored
  formula is identical and does not yet record what distinguishes them.
- **Royale's paradox dexterity is opposite-side** (rules-expert ruling by email,
  recorded 2026-12-01): "It would be the opposite side." Royale, the paradox reverse
  drifter, keeps the reverse drifter's opposite-side outward dexterity under the
  paradox: `CLIP >> OP OUT [DEX] [PDX] >> SAME CLIP [XBD] [DEL]`, 4 ADD. Home: the
  royale operational-notation correction. Its two `>>` no-plant links stand (curator):
  a no-plant entry off a clipper set is attested in ripstein, mobius and bullwhip, and
  a no-plant dexterity straight into a clipper terminal in tapping clipper; link
  markers add no ADD. Whether one general rule decides which side
  a paradox dexterity takes was asked in the same email and not answered; it stays
  open.
- **Bubba is not a modern prefix** (rules-expert answer by email, recorded
  2026-12-01): "Bubba is an old school freestyle concept, basically meaning a near
  outside-in dex from a clipper. I'd be hesitant to use it in modern freestyle
  terminology, especially combined with more complicated/higher-ADD tricks." No
  prefix value is ruled, so the Bubba-prefixed names (Bubba Butterfly, Bubba Legover,
  Bubba Paradox Flail, Bubba same-side Mirage, Symposium Bubba Barfly, Symposium
  Bubba Mirage) are not authored as dictionary entries, and Chainsaw Massacre's
  breakdown is not derived from a bubba prefix. Standalone bubba (2 ADD) and
  symposium bubba (3 ADD) are unchanged.
- **Inward and outward are little-used words** (rules-expert answer by email,
  recorded 2026-12-01): "Inward and Outward terminology isn't used much currently.
  Inspinning and Backspinning are used more regularly in current times." This
  answers neither what inward and outward mean in the alpine names nor what inward
  means on a gyro; both questions stay open, and the withdrawn Inward Gyro names stay
  withdrawn.
- **The osis spin-to-catch question is deferred** (rules expert, by email, recorded
  2026-12-01). It stays open.

## Adjacent adjudications recorded here for completeness

- The curator micro-ruling session of 2026-07-02 (thirteen one-line calls: duplicate
  merges, alias rebinds, notation corrections, holds) is recorded at
  `exploration/curator-rulings-2026-07-02/RULINGS.md`, and each applied change cites
  it in row provenance.
- The evidence-derived operator rulings (alpine, motion, screw, blazing's count)
  are curator-applied derivations from the written record, not Red answers; their
  proofs live in `OPERATOR_DERIVATIONS.md`.
