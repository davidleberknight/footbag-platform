# Red queue — the open questions

The human-readable list of every open freestyle doctrine question awaiting the
rules expert (Red Husted) or the curator. `QUESTION_REGISTRY.csv` is the
machine-readable grain (Q01 through Q15); this document enumerates the same open
work by subject, one entry per operator, so each question can be answered on its
own. Each entry names the rows or names it affects, the exact fact that unlocks it,
and the condition that closes it.

## Working this queue

The maintenance rule is: when a question is answered, integrate the answer, record
the ruling, and delete the entry here. No tombstones. What follows is what
"integrate" involves, in order, because several steps are enforced mechanically and
skipping one produces a confusing failure rather than a clean error.

**1. Record the ruling.** Expert and curator rulings go in `RED_RULINGS.md`, or in
the standing doctrine document that owns the topic. A ruling derived from the
written record rather than from expert judgement carries its proof and its
adversarial checks in `OPERATOR_DERIVATIONS.md`, so a later ruling that changes it
has a chain to amend instead of an unexplained edit.

**2. Delete this entry.** The queue lists open work only.

**3. Update the machine-readable registry.** Before cutover, `QUESTION_REGISTRY.csv` is the grain
behind this document and is wired into the build: the observational-universe content
generator loads it and exits outright if it is missing, because doctrine blockers
cannot be validated without it. An Emerging Vocabulary row names a question there as
its blocker, so leaving a closed question's status stale leaves rows blocked on a
question that is answered.

**4. If the ruling defines an operator, update the operator authority.** An
operator's structure and X-Dex behaviour are owned by the `freestyle_operators`
table, changed through the operator editor, and its ADD by the modifier
registry: the `inputs/base_dictionary/trick_modifiers.csv` seed before
cutover, and the `freestyle_trick_modifiers` table, changed through the modifier
editor, after. The generator cross-checks these: a
ledger row still claiming an operator is undefined while the registry defines it is
reported as a reconciliation defect, and the registry wins.

**5. Clear the rows the answer unblocks, then, before cutover, re-run the generator
and read its warnings.** It reports rows gated on an operator the registry now defines, rows whose
owner disagrees with their question's owner, and names the live database has resolved
that the ledger still holds. Those warnings are the checklist for what the ruling left
half-done.

**6. Author the affected trick rows through the right path for the moment.** After
cutover the live database is the source of truth and every edit goes through the
audited admin surfaces — the trick edit page for scalar fields, the seven editorial
prose fields, aliases, source links and modifier links. The committed-CSV rebuild path
is pre-go-live history and is not used to edit a live row.

**7. Before cutover, rebuild and run the QC.** `run_freestyle.sh` rebuilds the freestyle tables from
the committed inputs; the trick-dictionary QC is a hard gate and must pass, including
the alias-versus-active-canonical collision check. The media-coverage QC is advisory.

**8. Apply the publication gate before promoting anything to accepted canonical
status.** It is set out in the freestyle maintainer guide under publication
governance, and its central rule is that arithmetic validity is not structural
certainty: when the ADD number is settled but the structure is contested, the trick is
held, not published. Holding it is the contract working, not a coverage gap.

A question none of this resolves stays here, or the affected name stays in Emerging
Vocabulary, visibly and honestly. Parking a name is a correct outcome, not a failure.
Frequency of attestation is evidence, never authority.

## Undefined operators

One operator, one definition: defining an operator unblocks every name that uses
it, so all of these map to the registry's single operator-definitions gate (Q02),
enumerated here per operator. ADD status is noted where it is already settled;
otherwise the weight is part of the ask. Close condition for each: the rules expert
defines the movement, and its weight where the weight is not yet evidenced.

- **Slapping.** Confirm or deny. An outside source defines a bare Slap; is slapping
  its prefix form? No "Slapping X" compound exists to cross-check, so this is a
  single yes/no, not an open derivation.
- **Arctic.** Undefined. Affected names: Arctic Butterfly, Arctic Whirl (the
  "frigidosis Pixie" and "Arc Walk" readings are on file but are not usable
  definitions).
- **Neutron.** Undefined. Affected names: Neutron Smasher, Neutron Double Legover,
  Neutron Drifter (folk aliases recorded, no structure).
- **Frootie.** Undefined. Affected names: Frootie Illusion, Frootie Legover, Frootie
  Mirage.
- **Fyro.** Undefined. Affected names: Fyro Torque (the Pyro Torque spelling folds
  into this token), Fyro Double Legover, Fyro Mirage.
- **Leaning.** Undefined. Affected names: Leaning Mirage, Leaning Osis (the "stepping
  inspinning" reading is recorded, not confirmed).
- **Twisting.** A degenerate structure with no exemplar; Toe Spinning Toe and the
  "What!?" name hang on it (registry Q14).
- **Twisted.** Undefined. Affected names: Twisted Butterfly, Twisted Mirage, Twisted
  PS Whirl, Twisted Torque (the "Dragon set Swirling Paradox" reading is recorded,
  not confirmed).
- **Snapping.** Undefined. Affected names: Snapping Butterfly, Snapping Symposium
  Mirage.
- **Wonton.** Undefined. Affected names: Wonton Butterfly, Wonton Illusion, Wonton
  Mirage, Pixie Wonton Butterfly.
- **Wrecking.** Undefined. Affected names: Wrecking Mirage, Wrecking Pickup, Wrecking
  Torque.
- **Slicing.** Undefined. Affected names: Slicing Butterfly, Slicing far Butterfly,
  Slicing Infinity (Lawn Moir's base reading, pending a notation authoring attempt).
- **Spyro's weight.** The rules expert ruled what spyro is: a gyro whose free foot
  plants (see the Spyro ruling). He did not say what it adds; every stored spyro
  total already reads it as gyro's +1, the plant scoring nothing. Ask: does the plant
  add anything? Its held names (spyro illusion, spyro mirage, spyro whirl, fairy
  spyro mirage) sit under registry Q14 with twisting, so they stay held until both
  halves are answered; Colossus (`colossus`, 6 ADD, technical name Spyro Diving
  Symposium Whirl) keeps its opening held until the weight is confirmed.
- **Zipper.** Undefined. Affected name: Zipper Stepping Op Butterfly Zipper.
- **Blistering.** Undefined, and open since the batch that answered its paired
  question (sailing) left this one unanswered; the ask is the movement. No canonical
  row; ADD unevidenced.
- **Symple.** The first question is what kind of token this is, since it attaches to
  entry primitives (Symple ATW, Symple Reverse ATW, Symple Guay) as readily as to
  bases: a distinct operator, or a spelling of a "simple" (bare) reading that folds
  into no operator. Affected names: Symple Butterfly and its same-side form, Symple
  Legover, Symple Pickup, Symple Reverse Swirl (same-side and far), Miraging Symple
  Butterfly, Spyro Symple Drifter. No canonical row, so its ADD is unevidenced.
  Unlock: whether symple names an operator at all, and if so its movement and weight.
  Close: Red identifies symple as an operator (with movement and weight) or as a
  spelling or variant that folds into an existing token.
- **Frantic.** Confirm or deny, not define: a folk reading records Frantic as a
  pixie-quantum stack, so the question is whether frantic is a distinct operator or a
  name for the pixie-plus-quantum combination (Frenzy is a folk alias of Frantic
  Mirage). Affected names: Frantic Butterfly, Frantic Clipper, Frantic Flail, Frantic
  Illusion, Frantic Legover, Frantic Mirage (Frenzy), Frantic Pickup. No canonical
  row; ADD unevidenced. Unlock: the pixie-quantum reading composes it from defined
  operators with no new weight; a distinct ruling needs its own movement and weight.
  Close: Red confirms the pixie-quantum reading or defines frantic as its own
  operator.
- **Fusing.** Confirm or deny whether fusing is the operator or prefix form of the
  fusion movement the platform already carries (fusion and its descendants cold_fusion
  and id), rather than a separate primitive. Affected names: Fusing Butterfly, Fusing
  Clipper, Fusing Legover, Fusing Mirage (Philibuster), Fusing Pickup, Fusing
  same-side Illusion, Fusing same-side Mirage. No canonical row; ADD unevidenced.
  Unlock: a fusing-equals-fusion ruling authors the band off the fusion structure; a
  distinct ruling needs its own movement and weight. Close: Red ties fusing to fusion
  or defines it independently.
- **Phasing.** Define: what is phasing structurally? The folk layer records
  per-compound aliases (Phase for Phasing Mirage, Spiral for Phasing Osis, Downward
  Spiral for Phasing Dyno, Frankenstein for Phasing same-side Swirl), but none
  decompose the operator itself. Affected names: Phasing Blender, Phasing Dyno,
  Phasing Mirage, Phasing Osis, Phasing Pickup, Phasing near Swirl, Phasing same-side
  Swirl. No canonical row; ADD unevidenced. Unlock: the movement and weight, which
  authors the phasing band. Close: Red defines phasing.
- **Slaying.** Define: what is slaying structurally? No narrowing evidence is on
  file. Affected names: Slaying Butterfly, Slaying Illusion, Slaying Mirage, Slaying
  same-side Flail, Slaying same-side Symposium Mirage. No canonical row; ADD
  unevidenced. Unlock: the movement and weight. Close: Red defines slaying.
- **Sonic.** Confirm or deny, not define: a folk reading records Sonic as a
  double-spinning movement, so the question is whether sonic is a distinct operator or
  a name for double spinning. Affected names: Sonic Illusion, Sonic Legover, Sonic
  Mirage, Sonic Pickup, Sonic Torque. No canonical row; ADD unevidenced. Unlock: a
  sonic-equals-double-spinning ruling scores it off the count-prefix answer; a
  distinct ruling needs its own movement and weight. Close: Red confirms the
  double-spinning reading or defines sonic independently.
- **Twinspinning.** Confirm or deny, not define: a folk reading records Twinspinning
  as nuclear inspinning, so the question is whether twinspinning is a distinct
  operator or a name for the nuclear-inspinning movement (Tornado is a folk alias of
  Twinspinning Mirage). Affected names: Twinspinning Illusion, Twinspinning Legover,
  Twinspinning Mirage (Tornado), Twinspinning Pickup, Twinspinning same-side Mirage.
  No canonical row; ADD unevidenced. Unlock: a twinspinning-equals-nuclear-inspinning
  ruling authors it off that structure; a distinct ruling needs its own movement and
  weight. Close: Red confirms the nuclear-inspinning reading or defines twinspinning
  independently.

## Notation and positional questions

Each is separable and answered on its own.

- **Blurry names whose notation carries no paradox (registry Q01).** The rules expert
  ruled that blurry implies paradox. Blurriest (5 ADD, no paradox bracket), and
  Blurrage, Ripwalk and Blizzard, which outside sources call Blurry Barrage, Blurry
  Butterfly and Blurry Illusion, carry none. Does each carry a paradox its notation
  omits, or is its blurry name looser usage? And is a paradox bracket physical content
  in general, or a writer's convention? The answer settles whether each blurry-form
  spelling of a live canonical is an alias or a distinct paradox-bearing variant.
- **Osis spin-to-catch relationship (registry Q10).** What is the structural
  relationship between the osis spin and its catch (the Butterfly near Osis hold)?
  The same question decides `double_spinning_clipper` and `gyro_osis`, which share a
  two-spin terminal-clipper formula on different asserted bases: whether Osis
  structurally embeds a spin.
- **Inward-on-a-gyro direction (registry Q09).** What does an inward qualifier denote
  on a gyro, whose base already carries its own OUT direction? It decides the
  withdrawn Inward Gyro batch. Asked by email; the rules expert answered that inward
  and outward are little used today, inspinning and backspinning being the current
  terms, which does not say what inward means on a gyro.
- **Directional-syntax tokens (registry Q08).** Are the unresolved directional tokens
  in folk names (the alpine rows' inward and outward-style syntax) sanctioned path
  vocabulary, and how do they map onto the ratified IN and OUT terms? The same email
  answer applies: the words are little used today, and their meaning in the movement
  is still unruled. Both questions were asked again by email on 2026-12-01 as one
  yes-or-no: in the old names, does "inward" mean inspinning and "outward" mean
  backspinning?
- **Which side a paradox dexterity takes.** Is there one general rule? The corpus
  applies paradox inconsistently: paradox drifter, paradox mirage and paradox torque
  keep their base's opposite-side dexterity, while paradox whirl's notation flips it
  to same-side. The rules expert ruled Royale, the paradox reverse drifter,
  opposite-side, matching its base, but the general rule was asked in the same email
  and not answered. Asked again by email on 2026-12-01, narrowed to paradox whirl:
  should it keep whirl's opposite side, and does a paradox always keep its base
  trick's side? Close: a ruled general rule, or a per-trick ruling on paradox
  whirl.
- **Chainsaw Massacre without bubba.** Published at 7 ADD under the old name "Bubba
  Paradox Symposium Eggbeater". The rules expert advised against bubba as a modern
  prefix, so its breakdown cannot rest on one. Asked by email on 2026-12-01: how is it
  described today, and does 7 ADD stand? Close: a ruled description, or the 7 ADD
  confirmed with its components.
- **Down-family embedded-base coordinate frame.** Red has ruled the downs one family
  (a single structural decomposition with set and foot variants), which settles the
  grid; what remains is one line of doctrine: which coordinate frame names the
  embedded base of an operator compound, entry-relative after stripping operator
  contacts, with or without the body-spin frame inversion. It decides the three
  base-label tension rows (shooting star, tapping double over down, venom; detail in
  `DOWN_FAMILY.md`). No ADD changes ride on it.
- **What distinguishes the gyro turn.** The rules expert ruled gyro and spinning
  compounds distinct, each adding one for its turn, without saying what distinguishes
  the turns. The ratified-rulings record reads gyro as spinning with the dexterity on
  the setting foot; the operator reference reads it as a half turn where spinning is a
  full one. Ask: which is the definition? Close: record it, align the operator
  reference, and remove this entry.
- **What distinguishes Merlin from Symposium Miraging Mirage.** The rules expert ruled
  Merlin (Miraging Symposium Mirage) distinct from Symposium Miraging Mirage. Both store
  `SET > OP IN [DEX] > (no plant while) OP IN [BOD] [DEX] > OP TOE [DEL]` at 4 ADD, and
  Symposium Miraging Mirage's own review note places its symposium on the first
  dexterity, where its formula puts it on the second. FootbagMoves gives Merlin 5 with
  an X-Dex. Ask: what physically distinguishes the two, and is Merlin 4 or 5? Close:
  record the answer, correct the formula that differs, and remove this entry.
- **Reverse Torque's notation, and whether it is Flux.** The rules expert ruled Reverse
  Torque an outward dexterity to a far osis; its stored notation
  `SET > SAME IN [DEX] > (back) SPIN [BOD] > SAME CLIP [XBD] [DEL]` writes an inward
  dexterity to a same-side catch. FootbagMoves gives Reverse Torque as Flux's technical
  name, `Set >> Op Out (DEX) > (front) Spin (BOD) > Op Clip (XBD)(DEL)`, which agrees
  with the ruling and matches Flux's stored formula on a toe set; footbag.org gives Flux
  as Atomic Osis and a Stanford list as Illusioning Osis. Ask: are Reverse Torque and
  Flux one movement? The same answer names Same-Side Blender: the ruling describes it
  as Blender's own movement ("Same-Side Blender, or Blender"), while the stored
  `blender_same_side` row writes a `SAME IN` dexterity no source gives. Close: record
  the answer, correct Reverse Torque's notation, fold or keep each row accordingly, and
  remove this entry.

- **The reverse swirling set's dexterity side.** The rules expert ruled that the
  prefix names the set and that Reverse Swirling Osis is represented correctly, but
  the rows still disagree on the set's own dexterity: five open with a same-side
  inward dexterity (`SET > SAME IN [DEX] > …`), while Reverse Swirling Osis, ruled
  correct, opens with an opposite-side one (`SET > OP IN [DEX] > …`). The four rows
  built on pickup, mirage and blender also carry their base's chain with its sides
  flipped. Ask: which side does the reverse swirling set's dexterity take, and does a
  base keep its own sides after it? Reverse Swirling Paradox Torque, ruled built on
  Torque, stays held until then, since rewriting its chain to Torque's needs that
  side. Close: correct the rows the answer changes, release the torque row, write the
  seven openings, and remove this entry.

- **Where the Furious (Barraging) set begins.** The Furious set's formula begins from
  a clipper: `CLIP > OP IN [DEX] > SAME IN [DEX] >`. The tricks built on it do not
  agree. The six on or beside the Furious set page:
  - Furious Mirage (4): `SET > OP IN [DEX] > SAME IN [DEX] > OP IN [DEX] > OP TOE [DEL]`
  - Furious Drifter (5): `SET > OP IN [DEX] > SAME IN [DEX] > OP IN [DEX] > SAME CLIP [XBD] [DEL]`
  - Fury (5): `CLIP > OP IN [DEX] > SAME IN [DEX] > OP IN [PDX] [DEX] > OP TOE [DEL]`
  - Furious Osis (5): `CLIP > OP IN [DEX] > SAME IN [DEX] > (back) SPIN [BOD] > OP CLIP [XBD] [DEL]`
  - Jani Walker (5): `CLIP > OP IN [DEX] > SAME IN [DEX] > OP OUT [DEX] > OP CLIP [XBD] [DEL]`
  - Flurry (4): `CLIP > OP IN [DEX] > SAME IN [DEX] >> OP OUT [DEX] > SAME TOE [DEL]`

  Furious Drifter's `SET >` opening is an explicit operational-notation correction
  in `inputs/curated/tricks/red_corrections_2026_04_20.csv`, whose reason reads
  "Barraging two-dex prefix per the canonical furious_mirage chassis with the drifter
  body verbatim": it takes its opening from Furious Mirage. The other Furious-linked
  rows also open three ways: `CLIP >` (Nemesis, Archnemesis, Furious Barfly Swirl),
  `SET >` (Furious Illusion, Furious Pickup, Furious Butterfly Swirl, Furious
  Symposium Legover, Nebula, Rage) and `TOE >` (Clown Face, Furious Symposium
  Eggbeater). How many rows share an opening is not evidence of which is right. Ask
  for the rules expert: does Furious require a clipper set, or can it begin from
  other setting surfaces? Is the generic `SET >` opening in Furious Mirage and
  Furious Drifter intentional? Should the set formula be generalised, or should the
  two trick formulas be corrected? Every formula stays as stored until this is
  ruled; it does not block launch. Close: record the ruling, correct whichever
  formulas it changes, and remove this entry.

- **How Swirling tricks write the Swirling set.** The Swirling set's formula is
  `CLIP > SAME BACK/FRONT SWIRL [DEX] >`. None of the ten Swirling tricks writes a
  SWIRL token:
  - Swirling Swirl (4): `CLIP > SAME OUT [DEX] > SAME OUT [DEX] > SAME CLIP [XBD] [DEL]`
  - Swirling Paradox Mirage (4): `CLIP > SAME OUT [DEX] > OP IN [PDX] [DEX] > OP TOE [DEL]`
  - Swirling Whirling Swirl (5): `CLIP > SAME OUT [DEX] > OP IN [DEX] > OP OUT [DEX] > SAME CLIP [XBD] [DEL]`
  - Swirling Paradox Symposium Whirl (6): `CLIP > SAME OUT [DEX] > (no plant while) SAME IN [BOD] [PDX] [DEX] > OP CLIP [XBD] [DEL]`
  - Swirling Mirage (3): `SET > SAME OUT [DEX] > OP IN [DEX] > OP TOE [DEL]`
  - Swirling Whirl (4): `SET > SAME OUT [DEX] > OP IN [DEX] > OP CLIP [XBD] [DEL]`
  - Swirling Butterfly (4): `SET > SAME OUT [DEX] > OP OUT [DEX] > OP CLIP [XBD] [DEL]`
  - Swirling Symposium Whirl (5): `SET > SAME OUT [DEX] > (no plant while) OP IN [BOD] [DEX] > OP CLIP [XBD] [DEL]`
  - Swirling Reverse Swirl (4): `CLIP > OP OUT [DEX] > SAME IN [DEX] > SAME CLIP [XBD] [DEL]`
  - Fairy Swirling Swirl (5): `TOE > SAME OUT [DEX] > SAME OUT [DEX] > SAME OUT [DEX] > SAME CLIP [XBD] [DEL]`

  Four separate questions for the rules expert:
  - Notation: does Swirling require an explicit SWIRL token, or is `OUT [DEX]` an
    acceptable equivalent?
  - Setting surface: does Swirling require a clipper set, or can it begin from other
    setting surfaces?
  - Side relationship: why does Swirling Reverse Swirl open with `OP OUT [DEX]` while
    the other Swirling tricks open with `SAME OUT [DEX]`?
  - Compound sets: how should the Swirling component be represented in Fairy Swirling
    Swirl, where the Fairy set opens the chain?

  Whirling's two source-attested notation registers (its operator entry) are context
  only and do not establish the answer for Swirling. The six Reverse Swirling tricks
  are a separate question, "The reverse swirling set's dexterity side" above, and
  are not repeated here. Every formula stays as stored until this is ruled; it does
  not block launch. Close: record the ruling, correct whichever formulas it changes,
  and remove this entry.

- **Torque's setting surface, and whether it is Quantum plus Osis.** Three stored
  sources describe Torque (4 ADD) differently:
  - ADD Analysis teaches it as "Quantum + Osis = Torque = 4 ADD"
    (`src/content/freestyleAddAnalysisContent.ts`); Quantum is a toe set,
    `TOE > OP IN [DEX] > (op side component)`.
  - Its stored notation opens from any set:
    `SET > OP IN [DEX] > (back) SPIN [BOD] > OP CLIP [XBD] [DEL]`.
  - Its stored description opens from a clipper: "A mirage into an osis. For
    example, from a right clipper delay, quickly plant the right leg and bring your
    left leg over the bag, simultaneously hopping off the right leg as you spin to
    the left to catch the bag on a right foot osis."

  Two related but distinct questions for the rules expert. Setting surface: does
  Torque start from a toe, from a clipper, or from either? Decomposition: is
  "Quantum + Osis" a mechanically accurate breakdown of Torque, beside the
  description's "a mirage into an osis"? The ADD is 4 under every reading, which
  does not settle the mechanics. The notation, the description and the ADD Analysis
  example stay as stored until this is ruled; it does not block launch. Close:
  record the ruling, align whichever of the three it changes, and remove this
  entry.

- **Whether Scattered and Broken are one set.** Both are historical whirl-family
  sets in the Sets data (`inputs/curator_content/freestyleSets.ts`):
  - Scattered: `CLIP > OP OUT [DEX] > (same side component)`, "A Reverse Whirl done
    as the set rises: from a clipper set, the other foot circles the bag once, from
    outside to inside, and the trick continues on the setting foot's side."
  - Broken: `CLIP > OP OUT [DEX] > (SAME)`, "From a clipper set, the other foot
    circles the bag once, from outside to inside, as in a Reverse Whirl." Its only
    related set is Scattered.
  - Shattered, for contrast: `CLIP > OP OUT [DEX] > (op side component)`, the same
    circle finishing on the other side.

  The historical sources name them differently: the footbag.org move list gives
  "Broken (clipper reverse whirl)" and "Scattered (Reverse Whirling)", and the
  historical move-set list names both without a definition. The positional notation
  also differs in form: Scattered's "(same side component)" names the side the trick
  continues on, while Broken's "(SAME)" does not say what it is the same as.
  Identical opening dexterities do not by themselves establish identical mechanics.
  Ask for the rules expert: are Scattered and Broken synonymous sets, or
  mechanically distinct, and if distinct, what distinguishes them? Both stay as
  stored until this is ruled; it does not block launch. Close: record the ruling,
  make one an alias of the other or record and write the difference, and remove this
  entry.

  Three Reverse Whirling compounds bear on this. Each links the whirling operator
  while writing a back whirl:
  - Reverse Whirling Rake (3): `SET > OP BACK WHIRL [DEX] > SWING [DEX] > SAME TOE [DEL]`.
  - Reverse Whirling Twirl (5): `CLIP >> OP FRONT SWIRL [DEX] > OP BACK WHIRL [DEX] > (back) SPIN [BOD] > SAME CLIP [XBD] [DEL]`.
  - Symposium Reverse Whirling Swirl (5): `CLIP > OP BACK WHIRL [DEX] > SAME SYMP [DEX] > SAME IN [DEX] > SAME CLIP [XBD] [DEL]`.

  Ask as well: is the reverse whirling in these compounds mechanically the Scattered
  set that footbag.org calls "Reverse Whirling", or a distinct movement? Their
  formulas, links and ADD stay as stored until this is ruled.

- **Surging's order, setting surface and set mechanics.** The Surging set card
  (`inputs/curator_content/freestyleSets.ts`) writes the spin first,
  `SET > (BACK/FRONT) SPIN [BOD] > OP IN [DEX] >`, and explains it as "A spin, then
  a circle: from a clipper set". The standalone Surging trick (3 ADD) also writes
  the spin first, from a clipper: `CLIP > (back) SPIN [BOD] > OP IN [DEX] > OP TOE [DEL]`.
  All eight active Surging compounds write the circle first, then the spin:
  - Surging Mirage (4): `CLIP > OP IN [DEX] >> (back) SPIN [BOD] > SAME IN [DEX] > OP TOE [DEL]`
  - Surging Legover (4): `CLIP > OP IN [DEX] >> (back) SPIN [BOD] > SAME OUT [DEX] > SAME TOE [DEL]`
  - Surging Osis (5): `CLIP > OP IN [DEX] >> (back) SPIN [BOD] > (front) SPIN [BOD] > SAME CLIP [XBD] [DEL]`
  - Surging Same Side Osis (5): `CLIP > SAME IN [DEX] >> (back) SPIN [BOD] > (front) SPIN [BOD] > SAME CLIP [XBD] [DEL]`
  - Surging Whirl (5): `CLIP > OP IN [DEX] >> (back) SPIN [BOD] > SAME IN [DEX] > OP CLIP [XBD] [DEL]`
  - Surging Ducking Torque (7): `CLIP > OP IN [DEX] >> (back) SPIN [BOD] >> DUCK [BOD] >> OP IN [DEX] > (front) SPIN [BOD] > OP CLIP [XBD] [DEL]`
  - Surging Ducking Paradox Torque (8): `CLIP > OP IN [PDX] [DEX] >> (back) SPIN [BOD] >> DUCK [BOD] >> OP IN [DEX] > (front) SPIN [BOD] > OP CLIP [XBD] [DEL]`
  - Surging Ducking Paradox Symposium Whirling Rake (8): `CLIP > OP IN [DEX] >> (back) SPIN [BOD] >> DUCK [BOD] >> OP FRONT WHIRL [DEX] > SAME SYMP [DEX] > SWING [DEX] [PDX] > SAME TOE [DEL]`

  The set card also records that sources break Surging down differently: the
  historical move-set list as spinning miraging, the dictionary as spinning plus
  stepping. Three questions for the rules expert. Order: does the spin come before
  the dexterity, or after it? Setting surface: does Surging require a clipper set,
  or may it start from other setting surfaces? Set mechanics: do the standalone
  Surging trick and the Surging compounds represent the same set? Every formula stays
  as stored until this is ruled; it does not block launch. Close: record the ruling,
  align the set card, the standalone trick and the compounds with it, and remove
  this entry.

- **How Peak Stall reconciles with the IFPA hat-rim rule.** Peak Stall is stored
  at 1 ADD as `SET > SAME PEAK [DEL]`, a catch on the brim of a cap. Its
  description reads "Catching and balancing the bag on the brim of a cap.", and
  its correction row treats the peak, the rim of a ballcap, as a folk-name surface
  stall at stall(1) = 1 ADD. The IFPA freestyle rules (unusual-surface adds) state
  that "catching the footbag on the rim of a hat ... is not considered to have
  unusual surface element, and most certainly is not considered to be a delay."
  The rule is not ambiguous. The question is how the published ADD and notation
  reconcile with it: does Peak Stall keep a published ADD, and if so on what
  element, or does it score 0, and how is its notation written? It stays as stored
  until this is ruled; it does not block launch. The four upper-body stalls (head,
  forehead, neck, shoulder) were corrected to `[UNS]` under the same rule and are
  not part of this question. Close: record the ruling, correct the row and its How
  It's Built line to match, and remove this entry.

- **Whether each generic-set Miraging trick is Quantum, Stepping, or either.**
  Miraging is not a separate set (curator ruling; no registry row, and none is to be
  added). Historically, "miraging" names a leading inward dexterity by the other leg,
  the lead modern terms split by setting surface: Quantum from a toe set,
  Stepping from a clipper set. Both store that lead the same way, `OP IN [DEX]`, and in
  the stored formulas they differ only in the setting surface, for example Quantum
  Symposium Whirl `TOE > OP IN [DEX] > (no plant while) OP IN [BOD] [DEX] > OP CLIP [XBD] [DEL]`
  and Stepping Symposium Whirl, the same from `CLIP`. The tricks below carry a
  Miraging name or alias and open from a generic `SET`, so no stored field records
  which set they use, and none links Quantum or Stepping. Some of these formulas come
  from footbag.org, which writes them from `SET` (Drifter, Double Leg Over, Miraging
  Eclipse); others were assembled in the dictionary as a miraging lead in front of the
  parent's formula (Miraging Symposium Mirage, Eggbeater and Double Over Down). Each is
  listed with its stored formula and, after the
  arrow, any active trick whose formula is identical once `SET` reads as `TOE` or
  `CLIP` ("near": identical when `>>` reads as `>`):
  - Drifter, alias Miraging Clipper (3): `SET > OP IN [DEX] > SAME CLIP [XBD] [DEL]`.
    Stepping Clipper (`CLIP`, exact).
  - Double Leg Over, alias Miraging Legover (3): `SET > OP IN [DEX] > OP OUT [DEX] > SAME TOE [DEL]`.
    Quantum Legover (`TOE`, exact); Schmoe (`CLIP`, near).
  - Torque, aliases Miraging Osis and Stepping Opposite Osis (4):
    `SET > OP IN [DEX] > (back) SPIN [BOD] > OP CLIP [XBD] [DEL]`. None.
  - Miraging Pickup (3): `SET > OP IN [DEX] > OP IN [DEX] > SAME TOE [DEL]`.
    Stepping Pickup (`CLIP`, exact); Legeater (`TOE`, near).
  - Miraging Flail, aliases Creature and Miraging Symposium Illusion (4):
    `SET > OP IN [DEX] > (no plant while) OP OUT [BOD] [DEX] > OP TOE [DEL]`.
    Quantum Flail (`TOE`, exact); Stepping Flail (`CLIP`, exact).
  - Miraging Symposium Mirage, alias Merlin (4), and Symposium Miraging Mirage (4),
    both `SET > OP IN [DEX] > (no plant while) OP IN [BOD] [DEX] > OP TOE [DEL]`.
    Quantum Symposium Mirage (`TOE`, exact); Stepping Symposium Mirage (`CLIP`, exact).
  - Miraging Symposium Whirl, alias Toxic (5):
    `SET > OP IN [DEX] > (no plant while) OP IN [BOD] [DEX] > OP CLIP [XBD] [DEL]`.
    Quantum Symposium Whirl (`TOE`, exact); Stepping Symposium Whirl (`CLIP`, exact).
  - Miraging Dyno (5): `SET > OP IN [DEX] > OP OUT [DEX] > (back) SPIN [BOD] > SAME CLIP [XBD] [DEL]`.
    Stepping Dyno (`CLIP`, exact).
  - Miraging Symposium Butterfly (5):
    `SET > OP IN [DEX] > (no plant while) OP OUT [BOD] [DEX] > OP CLIP [XBD] [DEL]`. None.
  - Miraging Symposium Eggbeater, alias Armaggedon (5):
    `SET > OP IN [DEX] > (no plant while) OP OUT [BOD] [DEX] > OP OUT [DEX] > SAME TOE [DEL]`. None.
  - Miraging Symposium Double Over Down (6):
    `SET > OP IN [DEX] > (no plant while) SAME OUT [BOD] [DEX] > SAME OUT [DEX] > OP CLIP [XBD] [DEL]`. None.
  - Miraging Eclipse (4): `SET > OP IN [DEX] > JUMP [BOD] > OP INSIDE [DEL] > OP TOE [DEL]`.
    None (Quantum Eclipse writes its jump on the dexterity).
  - Miraging Dragon, alias Dragster (3): `SET > OP IN [DEX] > DRAGON [UNS] [DEL]`. None.
  - Miraging Kick (1): `SET > OP IN [DEX] > OP [KICK]`. None.
  - Spinning Miraging Symposium Torque, alias Big Applesauce (7), and Big Apple Sauce
    (8), both opening `SET > (back) SPIN [BOD] > OP IN ... [DEX]`, the spin before
    the lead. None.

  Historical evidence (footbag.org move list): Drifter, "From a clipper ... Or,
  setting from left toe" (either set); Double Leg Over, "The mirage can be set either
  from a clipper or a toe delay" (either); Torque, recorded as `CLIP > OP IN [DEX] ...`
  with the alternative name Stepping Opposite Osis and described from a clipper;
  Miraging Eclipse, "Set the footbag from a right clipper"; Quantum Mirage ("Toe
  Blur"), "two consecutive in to out mirages" from a toe set; Quantum Illusion ("Toe
  Blizzard"), "Basically a miraging reverse mirage" from a toe set. The curator record
  holds that Quantum is the modern name for the older "toe" prefix. The sources
  establish that historical Miraging covers what modern terms split into Quantum and
  Stepping; they do not settle which applies to each trick.

  Historical naming and mechanical classification are separate: a historical name may
  stay the trick's name, or an alias, even where the trick turns out to carry a
  registered set. Ask for the rules expert, for each trick above: does it require a
  toe set (Quantum), a clipper set (Stepping), or permit either? Where it matches a
  Quantum or Stepping trick, is it that trick (one identity, the Miraging name kept as
  a name or alias) or a distinct movement, and if distinct, what distinguishes it?

  Related entries, kept separate: "What distinguishes Merlin from Symposium Miraging
  Mirage" (Merlin's identity, and FootbagMoves' 5 ADD with an X-Dex against the
  stored 4); "Torque's setting surface, and whether it is Quantum plus Osis"; "Whether
  Vudoo is Paradox Merlin"; "Miraging Pincher"; "Surging's order, setting surface and
  set mechanics" (a source reads Surging as spinning miraging); and "Repeated
  same-operator scoring (registry Q04)". The parallel Illusioning question is its own
  entry, "What the historical Illusioning names are", below. For reconsideration, not superseded: the curator ruling "A scored lead no
  operator names is a leading dexterity" writes the Miraging lead as "leading
  dexterity(+1)" because "no registered operator names" it, while Quantum and
  Stepping, both registered, store the same lead. Names, formulas, modifier links,
  parent tricks and published ADD values stay as stored until this is ruled; it does
  not block launch. Close: record the ruling per trick, link or fold accordingly,
  revisit the curator ruling, and remove this entry.

- **What the historical Illusioning names are.** This is the parallel of the Miraging
  question above, kept separate so each can be ruled on its own. Illusioning is not a
  separate set (no registry row, and none is to be added). The rules expert has ruled
  that "Atomic is an uptime set and Illusioning is a distinct downtime move, so they do
  not merge"; that ruling stands unless the rules expert revises it. The stored data
  does not yet follow it in every place, which is the question here. Atomic and
  Tapping are both toe sets, `TOE > OP OUT [DEX] > (op side component)` and
  `TOE > OP OUT [DEX] (plant) > (same side component)` in the Sets data, differing in
  the side the trick continues on, not in the setting surface.

  Four Illusioning names are stored as aliases of Atomic tricks, each suppressed from
  display as "modifier-stack decomposition rather than a nickname". Three were first
  added to the dictionary as "illusioning(+1)" plus symposium plus the base, an
  outward lead in front of the symposium formula, and are now filed as Atomic and link
  Atomic:
  - Illusioning Flail on Atomic Flail, also "Toe Massacre" (4):
    `TOE > OP OUT [DEX] > (no plant while) OP OUT [BOD] [DEX] > OP TOE [DEL]`.
  - Illusioning Symposium Butterfly on Atomic Symposium Butterfly (5):
    `TOE > OP OUT [DEX] > (no plant while) OP OUT [BOD] [DEX] > OP CLIP [XBD] [DEL]`.
  - Illusioning Symposium Eggbeater on Atomic Symposium Eggbeater (5):
    `TOE > OP OUT [DEX] > (no plant while) OP OUT [BOD] [DEX] > OP OUT [DEX] > SAME TOE [DEL]`.
  - Illusioning Symposium Mirage on Atomic Symposium Mirage, also "Slaughter" (4):
    `TOE > OP OUT [DEX] > (no plant while) OP IN [BOD] [DEX] > OP TOE [DEL]`.

  Illusioning Osis is different: it is an alias of Flux (4), which links no Atomic,
  `TOE > OP OUT [DEX] > (front) SPIN [BOD] > OP CLIP [XBD] [DEL]`. footbag.org gives
  Flux the alternative name "Atomic Osis" with that formula; a Stanford list gives
  Illusioning Osis. The entry "Reverse Torque's notation, and whether it is Flux" above
  asks whether Reverse Torque and Flux are one movement, and its answer bears on this
  one.

  Illusioning Kick (1) is the only Illusioning trick that opens from a generic `SET`:
  `SET > OP OUT [DEX] > OP [KICK]`, alias Illusion Kick, a curator-approved dexterity
  kick described as "the direction-reversed sibling of Miraging Kick". No source
  records its setting surface or timing.

  No footbag.org entry uses the word "illusioning"; its move list uses "reverse
  miraging" for the outward lead from a toe set (Atom Smasher, "Basically a reverse
  miraging mirage"; Omelette, "a reverse miraging reverse mirage"). The curator record
  holds Omelette as Illusioning Pickup and files it on Atomic Illusion's formula.

  Ask for the rules expert. Historical identity: given the ruling, are the four
  Illusioning names filed on Atomic tricks the same movements (synonyms), or distinct
  downtime movements that need their own formulas? Illusioning Osis: is it Flux, and
  how does that sit with the Reverse Torque question? Tapping: does any historical
  Illusioning name describe Tapping mechanics (the toe-set outward circle that
  continues on the setting foot's side), without assuming it does? Illusioning Kick:
  what are its setting surface, timing (uptime or downtime), dexterity and side
  relationship? Names, formulas, aliases, links and published ADD values stay as
  stored until this is ruled; it does not block launch. Close: record the ruling per
  name, keep, re-file or separate each, and remove this entry.

- **Tombstone vs stepping reverse swirl shared notation.** Both carry
  `CLIP > OP IN [DEX] >> SAME IN [DEX] > SAME CLIP [XBD] [DEL]`. The bases
  live in different clipper-matrix cells: drifter's dexterity is the opposite
  leg circling inward to a same-side clipper, reverse swirl's is the same leg.
  The stepped forms collide because side re-registration after the plant is
  not consistently encoded; the footbag.org source (newmoves 258) itself
  writes tombstone's second dexterity as SAME IN after the plant. Tombstone
  is expert-attested with a live record; both stay distinct with no merge and
  no formula change. Ask for the rules expert: confirm the post-plant
  registration reading, and whether stepped compounds should re-register
  component sides relative to the planted foot. The same reading governs the
  tapping rows: the stored tapping definition writes the dexterity after the tap
  as SAME, which Tap, Tapping Legover, Tapping Illusion and Spinal Tap carry,
  while tapping pickup, whirl, drifter, eggbeater, clipper and guay keep OP;
  re-registering tapping guay would make it identical to tapping reverse guay.
  Close condition: record the ruling and remove this entry.


- **Spun Down compounds vs the Barfly cell: frame-inversion identity.** The
  spinning and gyro forms of Barfly and Double-Over-Down (four rows), and the
  7-ADD pair spinning ducking superfly / spinning ducking symposium double
  over down, render semantically identical formulas. The unprefixed bases stay
  structurally distinct under the ratified Down grid - Double-Over-Down is the
  toe-set cell, Barfly the clipper-set cell, and Superfly is the
  source-attested Symposium Barfly identity - but the spin prefix replaces the
  original entry, so the set-surface distinction the grid runs on is no longer
  represented in the rendered formula. The unresolved question is whether the
  underlying Down-grid cell identity survives body-spin frame inversion once
  the original set surface is not explicitly written; this is the same
  doctrine class as the Venom "Barfly cell under spin inversion" reading.
  Bullwhip belongs to the same question: footbag.org move 290 gives it the gyro
  barfly notation exactly, its folk alias reads "spinning near double down", and
  the rules expert gave its base trick as gyro at 5 ADD. Whether Bullwhip, gyro
  barfly and gyro double over down are one movement is this ruling's to make.
  Within-segment bracket order is formatting, not evidence of structural
  difference ([DEL] [XBD] versus [XBD] [DEL]; [DEX] [BOD] versus [BOD] [DEX]).
  No merge, alias change, formula change, bracket-order normalization, scoring
  change, or family change is authorized. Close only after the frame-inversion
  question is ruled, the spun compounds' cell identities are recorded
  accordingly, and the seven barfly-family finishes are written in the
  standard flag order (`OP CLIP [XBD] [DEL]`).
- **Near nuclear forms move the catch too (Barfry, Hurl).** Barfry
  (`CLIP > SAME OUT [PDX] [DEX] > SAME OUT [DEX] > SAME CLIP [XBD] [DEL]`, built on
  Matador) and Hurl (`CLIP > SAME OUT [PDX] [DEX] > SAME IN [DEX] > SAME CLIP [XBD] [DEL]`,
  built on nuclear whirl) are the attested near forms ("Nuclear near Butterfly",
  "Nuclear ss Butterfly", "Nuclear ss Whirl"). Against their far forms each moves two
  components to the same side: the base dexterity and the clipper catch. The ratified
  targeting rule moves the catch only when it is the sole off-side element, so the
  stored near configuration goes beyond it; it was derived from the far exemplars
  (far = OP on the base dexterity and the catch). PassBack's near/far is bag-relative
  in the down lineage, which may bear on Barfry. Ask for the rules expert: does a near
  qualifier on a nuclear butterfly or whirl move the catch as well as the dexterity?
  Both openings are held until it is ruled. Close condition: record the ruling, correct
  the two notations if the catch stays opposite, and remove this entry.

## Individual held tricks

- **Miraging Pincher.** What is Miraging Pincher structurally: a Quantum-like uptime
  inward set directly into a Pincher or Squeeze catch, a complete Mirage relationship
  combined with a Pincher terminal, or the "Stepping opposite Squeeze" structure
  recorded by the folk alias? Which component is the set, what is the terminal, and
  how should the trick be notated and scored? The held row (`miraging_pincher`, 3
  ADD, family unset, inactive) carries footbag.org's recorded form
  `CLIP > OP IN [DEX] > OP PINCHER [UNS] [DEL]` under the name "Stepping op Squeeze";
  the three readings imply different set, terminal, and decomposition, so the row
  stays held until one is chosen.
- **Whether Vudoo is Paradox Merlin.** The rules expert ruled Vudoo 6 ADD by X-Dex
  standards and Symposium Blur a separate trick. Its notation is footbag.org move 157's
  with an X-Dex on the second dexterity,
  `CLIP > SAME IN [DEX] [BOD] > (no plant while) OP IN [BOD] [DEX] [XDEX] > OP TOE [DEL]`;
  FootbagMoves gives it as "Paradox Merlin", writing the first dexterity as a paradox
  mark, `Clip >> Same In (DEX)(PDX) > (no plant while) Op In (DEX)(XDEX)(BOD) > Op Toe (DEL)`.
  Ask: is the first dexterity a body mark or a paradox, and is Vudoo Paradox Merlin?
  Close: record the answer, correct the first dexterity if it is a paradox, and remove
  this entry.
- **Bill and Ted's X-Dex.** The rules expert ruled that the written symposium adds an
  ADD, so Bill Ted's Excellent Adventure is 6 or 7. FootbagMoves writes an X-Dex on
  the eggbeater's first dexterity:
  `Toe > (no plant while) Op Out (DEX)(BOD) >> (no plant while) Same Out (DEX)(XDEX)(BOD) > Op Out (DEX) > Same Toe (DEL)`.
  Ask: does that X-Dex score? The row (`bill_ted_s_excellent_adventure`, no notation)
  stays held until ruled.
- **Whether Blizzard is already a symposium move.** Blizzard (`blizzard`, 3 ADD,
  stepping on illusion) stores `SET > OP IN [DEX] > OP OUT [DEX] > OP TOE [DEL]`, with
  the support foot planted, while its own opening, footbag.org's description, calls it
  "a blurry reverse symposium mirage" and has the dexterity done "without planting the
  left foot". Symposium Blizzard (`symposium_blizzard`, 4 ADD) adds exactly that
  no-plant step: `SET > (no plant while) OP IN [BOD] [DEX] > OP OUT [DEX] > OP TOE [DEL]`.
  If the description is right, Symposium Blizzard restates Blizzard and Blizzard's
  notation and ADD are short a symposium; if the notation is right, the two are
  distinct and Blizzard's opening is wrong to say symposium. Ask for the rules expert:
  is Blizzard performed with the support foot planted or without it? Symposium
  Blizzard's opening stays held until that is ruled. Close condition: record the
  ruling, then either fold Symposium Blizzard into Blizzard and correct Blizzard's
  notation and ADD, or correct Blizzard's opening; remove this entry.
- **What "reverse" means in Reverse Magellan.** Reverse Magellan
  (`reverse_magellan`, 3 ADD, built on magellan) stores
  `TOE > OP IN [DEX] >> OP OUT [DEX] > OP TOE [DEL]`, the magellan's
  `TOE > SAME IN [DEX] >> SAME OUT [DEX] > SAME TOE [DEL]` with every side flipped and
  both directions kept. Its opening calls it "the reverse-direction form of the
  magellan", and its Technique Notes run the circles out-in then in-out. Ask for the
  rules expert: does Reverse Magellan reverse the dexterity directions, as its name
  and prose say, or the sides, as its notation records? Close condition: record the
  ruling, correct whichever of the notation or the prose is wrong, and remove this
  entry.

## Scoring and structure questions

- **Backside's structural axis.** What movement axis does backside belong to, and how
  should it be taught? Not whether it exists: it is ruled a body modifier, contributes
  +1 ADD, is distinct from directional naming like "inside", and carries three linked
  compounds across three families (backside symposium smear, backside magellan,
  backside paste). The registry records that the named compound Backside Blur
  decomposes structurally as Stepping Paradox Symposium Mirage while backside itself
  still contributes its own +1, so the expansion does not replace it. What is missing
  is the axis: it is neither a body rotation like spinning nor a head-or-body passage
  like ducking, and naming it either on the strength of the word "backside" would be
  inventing the classification rather than recording one. Until it is ruled, backside
  stays out of the ratified operator axes and its browse entry stays unlinked, the
  same treatment splicing gets for its own open question.
- **Count-quantifier disposition (registry Q03).** How does a bare double or triple
  count prefix score, and are the count-quantifier names (double-dex X, triple-dex X,
  Double Guay and kin) dictionary rows at all? The drafted disposition routes them to
  internal renderer and parser cleanup rather than new trick rows. Double Dyno and
  Double Whip carry the additional ambiguity of their "(rev)" annotation; both are
  records-only. The active row Trixie (`trixie`, 5 ADD, technical name Triple Pixie)
  waits on the same answer: its notation runs three pixie dexterities with an X-Dex on
  the third, and its opening stays held until the triple count is ruled.
- **Repeated same-operator scoring (registry Q04).** When the same scored operator
  appears twice in one compound (miraging then miraging), does the second occurrence
  add again? Four rows sit in this gate, plus the active canonical paradox blur, a
  double-paradox whose asserted ADD waits on the same answer. Bladerunner may be a
  further case, as a candidate the historical names support rather than an
  established fact: FootbagMoves gives its technical name as Atomic Eggbeater, and
  footbag.org gives Eggbeater's as Atomic Legover, which would make it atomic applied
  twice. Its formula is
  `TOE >> OP OUT [DEX] > OP OUT [DEX] > OP OUT [DEX] > SAME TOE [DEL]`; it links atomic
  once and is published at 4 ADD, while FootbagMoves gives 5. Is it atomic applied
  twice, and is it 4 or 5? It stays at 4 until this is ruled.
- **Terraging's three dexterities (registry Q05).** The rules expert ruled terraging "a triple
  Outside-In dex/set from a clipper", which settles its +3. It does not give the side
  of each of the three dexterities, nor whether Terrage, which its stored notation,
  its aliases and every outside source enter from a toe, is entered from a clipper.
  Five rows stay held until then: Terraging Illusion, Terraging Legover and Terraging
  Mirage, which have no execution notation, and Terraging Opposite Clipper and
  Terraging Same Clipper, whose published 4 ADD a three-dexterity reading would make
  5. Ask: which side does each dexterity take, and where does Terrage start? Close:
  write the notations, settle the clipper rows' ADD, and remove this entry.
- **Cross-body rake base (registry Q06).** What is the cross-body rake base
  structurally, a terminal contact posture like clipper, or a raking path? One
  contract, and every rake compound composes defined operators onto it; Snowflake
  needs it now, and a parser-section drain of roughly 47 slugs follows.
- **Three-outward clipper sequence.** A cluster carries three consecutive outward
  dexes resolving to a clipper, which the two-dex Down grid cannot classify: `fusion`
  (`TOE > OP OUT [DEX] > OP OUT [DEX] > SAME OUT [DEX] > OP CLIP [XBD] [DEL]`, labeled
  `base_trick=double_over_down`), and its descendants `cold_fusion` (a `[PDX]` on the
  lead dex) and `id` (a `DUCK` inserted between dexes). Do three outward dexes
  resolving to a clipper contain a two-dex Down chassis plus one added dex, or a
  distinct Triple or Fusion movement whose parity is defined independently of the
  four-cell grid? These three stay bounded row-level holds. `sailing_double_over_down`
  is not one of them; its cell-dex rendering is a separate bounded question.
- **Plasma parity, source evidence needed.** `plasma`
  (`TOE > OP IN [DEX] > OP OUT [DEX] > SAME OUT [DEX] > OP CLIP [XBD] [DEL]`, family
  `plasma`, no base trick, named a quantum double-over-down) has a mixed
  `OP OUT > SAME OUT` core matching neither the double-over-down cell
  (`SAME OUT > SAME OUT`) nor the paradon cell (`OP OUT > OP OUT`). No parity
  normalization by analogy is applied; notation, family, and prose stay unchanged
  pending a provenance audit establishing whether the mixed core is intentional or
  drift.
- **The general osis-suffix rule.** Is there a single rule for what an osis suffix
  contributes across the compounds that carry it? A general answer replaces the
  per-row curator path for the whole osis-suffix band; the general osis-suffix
  compositional default is already ruled, and this is the finer question that remains.

## Records-only and memory riders

These block only a world-record badge or ask a memory question; none gates a
dictionary row. Their live tracking home is the unresolved-world-record-videos item
in the maintainers' private tracker.

- **Stepping Ducking Blurry Whirl.** The folk name reads four operators at 6 ADD
  while the structured name reads two operators at 5; which reading the badge takes is
  open.
- **The Motorfly memory check.** One source carries the name Motorfly with no
  technical name and nothing else appears anywhere; the ask is simply whether anyone
  remembers what it is. A null answer confirms the attested-only class rather than
  failing it.
- **The reported 9-ADD landing.** An account relayed to the project holds that a
  9-ADD trick was landed, but the cleanliness of the landing is disputed. The ask is
  the concrete record: which trick, roughly when, whether footage or witnesses exist,
  and the exact reason the landing is questioned, so the frontier ceiling note can
  move from anonymized testimony to a corroborated or retired entry. Until then the
  documented ceiling stands at 8.

## With the curator

- **Pigbeater and Pixie Eggbeater.** FootbagMoves gives Pigbeater's technical name as
  Pixie Eggbeater, and the two rows differ only by Pigbeater's `>>` no-plant link
  (`TOE > SAME IN [DEX] >> OP OUT [DEX] > OP OUT [DEX] > SAME TOE [DEL]`). Decide whether
  the link marks a distinct movement or whether one row folds into the other. Sailing's
  operator-reference entry (a pixie dexterity then an atomic one, by the rules
  expert's ruling) is also still to write. Close: dispose the pair, write the entry,
  and remove this entry.
- **Orbit canonical name.** Direction is structural, so orbit and around-the-world
  are separate tricks; that is settled and not at issue. What is open is which name
  the orbit row carries as canonical. The dictionary names it by the folk name
  `orbit`, with `reverse around-the-world` as a displayed structural alias, matching
  the one-true-name premise that structural readings are secondary and searchable.
  Two facts pull the other way: the direction ruling itself is written "ATW ≠
  reverse-ATW", naming the orbit side structurally, and orbit has the weakest folk
  attestation of the three direction mirrors — the footbag.org corpus carries no
  orbit row and treats around-the-world as direction-neutral, and no bare-orbit
  competition record exists. Against a change: orbit is a locked core atom named by
  folk convention among the twelve, and `double_orbit`, `triple_orbit`, and
  `orbit_kick` embed the name. Closes when the curator rules whether the folk name
  stays canonical; if it does not, the slug-preserving correction plus
  display-name-exception mechanism is the one the reverse whirl rename used.
