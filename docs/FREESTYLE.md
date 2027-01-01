# FREESTYLE.md - the freestyle maintainer guide

The single orientation document for a maintainer of the freestyle subsystem. It
describes what the area is, who owns each fact, and how to change it safely after
go-live, when the live production database is the source of truth. It states
durable intent only; for operational commands it links out rather than copying.

Audience: a maintainer who is not the original author and starts from zero,
working against the live production database. The committed CSV pipeline is
pre-go-live migration tooling, deleted once the final production load is signed
off; this document says where the cutover line falls
for every mechanism it describes.

## 1. Orientation

Freestyle is the footbag-freestyle dictionary and its surrounding surfaces. The
pieces:

- **Public reader surfaces.** The trick index and per-trick detail pages, the
  family pages, the set encyclopedia, the operators and per-modifier pages, the
  A–Z glossary and the Freestyle Concepts chapters, the learn path, freestyle search, the world-records and
  consecutive-kicks records pages, and curated media. These are read-only
  projections of the dictionary tables, shaped by `src/services/freestyleService.ts`
  and its helpers.
- **The dictionary tables.** Nineteen tables (thirteen `freestyle_*`, the
  consecutive-kicks records table, and five `symbolic_*`) hold the trick corpus,
  its provenance and aliases, the modifier registry, the records, and the
  observational symbolic-grammar layer. See section 3.
- **The doctrine record.** `freestyle/doctrine/` holds the standing rulings that
  govern classification, scoring, and naming. See section 6.
- **The code-side exception modules.** `src/content/` holds only the content
  deliberately kept in code rather than the database: validation vocabularies
  and rules, site page copy, and the Emerging Vocabulary content until version 2.
  A conventions check refuses any other file there. The teaching guides live in
  `src/services/`. See sections 2 and 4.
- **The curated media lane.** A separate system from the dictionary, governed by
  the curated-media skill; it attaches reference videos to tricks. Never merged
  with the dictionary tables.
- **The retired build pipeline.** `freestyle/` holds the loaders that rebuilt the
  dictionary from committed CSVs before cutover. It is pre-go-live migration
  tooling and is deleted, with its tests and CI gates, once the final production
  load is signed off. See section 5 and the `freestyle/README.md` runbook.

### The vocabulary in plain words

A one-line reading aid for each term a newcomer meets first. These are not
definitions: each term's entry in `docs/GLOSSARY.md` is authoritative and governs
where the wording differs.

- **Trick**: a named movement that ends in a stall or a kick. See [Trick (freestyle)](GLOSSARY.md).
- **Set**: the launch that starts a trick and places the bag. See [Set (freestyle)](GLOSSARY.md).
- **Dex**: a foot or leg circling the bag while it is in the air. See [Dex](GLOSSARY.md).
- **Surface**: the part of the foot or body that meets the bag. See [Surface (freestyle)](GLOSSARY.md).
- **Modifier**: a change applied to an existing trick. See [Modifier (freestyle)](GLOSSARY.md).
- **Operator**: a named piece that combines with a base trick to build a new one. See [Operator (freestyle)](GLOSSARY.md).
- **Family**: tricks that land into the same structure. See [Family (freestyle)](GLOSSARY.md).
- **ADD**: the count of a trick's scoring components. See [ADD (freestyle)](GLOSSARY.md).

## 2. Post-cutover authority boundaries

After cutover the live production database is the single source of truth for
freestyle content, and every content edit happens in the running application
through the audited admin surfaces. The destructive CSV rebuild is refused on a
cutover-marked host and is never a production maintenance path. The operational
statement of this, and the deploy, backup, and rollback mechanics behind it, are
owned by DEVOPS_GUIDE.md (private GitHub repo), "Freestyle content source of
truth"; this guide points there and does not restate it.

Not everything is database-owned. Freestyle content falls into five authority
classes, and knowing which class a datum sits in is the whole of making a safe edit:

1. **Live-database-owned curation.** Everything a curator edits in the running
   app: trick scalar and editorial-prose fields, aliases, source links, modifier
   links, records, consecutive-kicks records, and provenance-source rows. Section 4 lists the surface for each.
2. **Operator values and code-managed doctrine.** A modifier's ADD lives in the
   modifier registry and is changed in the modifier editor
   (A_Edit_Freestyle_Modifier). What each operator is, its structure and its X-Dex
   behavior live in the `freestyle_operators` table and are changed in the
   operator editor (A_Edit_Freestyle_Operator); the rule and the secondary
   surfaces it binds are in the `footbag-freestyle-dictionary` skill. Doctrine rulings live in
   `freestyle/doctrine/` (section 6).
3. **Generated or spreadsheet-owned symbolic research.** The five `symbolic_*`
   tables load from committed spreadsheets under `freestyle/symbolic_grammar/`;
   they are curator research artifacts. Before cutover the spreadsheets are
   authoritative and the database is a rendered copy, and their loader must not
   run inside a general live rebuild. After cutover they change only through a
   reviewed database migration.
4. **Sealed provenance inputs.** `freestyle/inputs/footbag_org_moves_metadata.ndjson`
   is a sealed, immutable archive artifact: 303 rows of footbag.org move metadata
   (pronunciation, author or holder, and similar) extracted from the legacy dump,
   recorded in the seal manifest in the maintainers' private repository, and preserved
   for provenance and as a future description-upgrade source. No loader consumes it.
5. **Public content derived from the corpus.** In version 2 the Emerging
   Vocabulary universe is computed at request time from database rows: the
   documented names, doctrine questions and decision groups are rows, and
   rulings are recorded in the app. Until then it is served from the code-side
   exception module named above, which ships frozen at go-live. No other
   TypeScript in the app is generated, and curator data lives in the database,
   not in code.

Research material sits outside all five classes. The repository-root `exploration/`
tree and `freestyle/research/` hold research and dated working history; both live in
the maintainers' private repository, each path a symlink into it on a checkout wired to
that repository and absent on a clone without it. Nothing in the build or the
application reads either.

The single-authority rule (authority class 2), the alias and slug identity rules, and the
surface-propagation-by-pointer rule are the invariants every curation edit must
respect. Where a source appears to contradict another, resolve it through the
authority order in the root `CLAUDE.md`.

## 3. The data model (table level)

Nineteen tables are freestyle-owned: thirteen `freestyle_*` tables,
`consecutive_kicks_records`, and five `symbolic_*` tables. Each one's role is
described in `docs/DATA_MODEL.md` (Pipeline-produced canonical content), and
column-level detail lives in the inline comments in `database/schema.sql`.

### Where the code lives

Each file's header comment is its contract; read it before changing the file.
This map says only what each one owns.

**Controllers**

- `src/controllers/freestyleController.ts`: the public freestyle routes. Thin;
  every page is shaped by `freestyleService`.
- `src/controllers/adminFreestyleController.ts`: the admin editors under
  `/admin/freestyle/*`. It parses each form, calls the owning curation service,
  and re-renders with field errors or redirects with the outcome message.
- `src/controllers/emergingVocabController.ts`: the admin Emerging Vocabulary
  workbench. Read-only; a ruling is resolved by publishing its trick.

**Public page services**

- `src/services/freestyleService.ts`: every public freestyle page, read-only,
  plus the admin Emerging Vocabulary workbench page. It also holds the
  first-class trick rule and its lists (see "How notation and difficulty work").
- `src/services/freestyleRelatedTricks.ts`: what kind of row a dictionary row is,
  the family a row is filed under, and the related-tricks panel built from the
  dictionary.
- `src/services/freestyleResolvableSlugs.ts`: which slugs a record's trick name
  or a content-authored slug can link to (active tricks and their aliases).
- `src/services/freestyleRecordShaping.ts`: the one record view model, record
  type names, and the name-to-slug and slug-to-hashtag rules the record pages
  and the dictionary share. Its `trickNameToSlug` is the slug rule, and after
  go-live its only implementation.
- `src/services/freestyleRecordVisibility.ts`: the confidence levels at which a
  world record shows publicly.
- `src/services/freestyleQuantityLadders.ts`: repetition ladders (spin, double
  spin, triple spin), a code-held overlay keyed by trick slug.
- `src/services/coreTrickRegistry.ts`: the twelve core atoms, the set that
  decides whether a trick page renders a trick as atomic or as decomposable.
- `src/services/conceptsAnchors.ts`: the deep links from the modifier teaching
  pages into Freestyle Concepts.

**Registries and their rules (database-backed, editor-shared)**

Each registry reads one table and caches or re-reads it; each rules file holds
the checks that both the admin editor and the pre-go-live rebuild seeder apply,
so one accepts exactly what the other does.

- `freestyleFamilyRegistry.ts` and `freestyleFamilyRules.ts`: the family roster,
  each family's tier, parent and page text, and whether it has a page.
- `freestyleSetRegistry.ts` and `freestyleSetRules.ts`: the sets the Set
  Encyclopedia lists, and which old set routes redirect.
- `freestyleOperatorRegistry.ts` and `freestyleOperatorRules.ts`: the operators,
  and each modifier's place in the browse-by-modifier view.
- `freestyleGlossaryRegistry.ts` and `freestyleGlossaryRules.ts`: the A–Z
  glossary entries.

**Teaching guides and notation display**

- `src/services/symbolicModifierEducation.ts`: the hand-written modifier
  teaching pages. A core operator's one-line definition is read from the
  operator table; everything else on the page is written here.
- `src/services/symbolicSetEducation.ts`: the hand-written set teaching pages,
  kept apart from the set rows on purpose.
- `src/services/symbolicTrickPanels.ts`: a trick page's "Educational" links,
  decided from the trick's base trick and modifier links when the page renders.
- `src/services/symbolicGrammarService.ts`: reads the five `symbolic_*` tables
  (the observational symbolic-grammar layer) and never touches the canonical
  tables.
- `src/services/notationRendering.ts`: colours the tokens of a trick's movement
  notation for display. Never affects ADD.
- `src/services/operationalNotationRendering.ts`: colours the tokens of a
  trick's execution notation for display. Never affects ADD.
- `src/lib/freestyleNotation.ts`: counts the scoring brackets in an execution
  notation and checks that count against a stored ADD.

**Curation (write) services**

- `src/services/freestyleCurationService.ts`: every freestyle admin write except
  records. The trick editor (fields, aliases, source links, modifier links), the
  provenance-source registry, the modifier, family, set, glossary and operator
  editors, and the notation backlog with its author and publish steps. Each save
  writes one audit row in the same transaction.
- `src/services/freestyleRecordCurationService.ts`: freestyle world records:
  browse, create and edit. Records are retired by pointing them at the record
  that beat them, never deleted.
- `src/services/consecutiveKicksCurationService.ts`: consecutive-kicks records:
  browse, create, edit and delete. Its public page is the Consecutives section,
  shaped by `consecutivesService.ts`.

**Code-side content (`src/content/`)**

Data and rules kept in code:

- `freestyleDisplayNameExceptions.ts`: the approved exceptions to the rule that
  a trick's display name folds back to its slug.
- `freestyleNotationProvenance.ts`: the fixed answers a curator picks when
  recording where an authored notation came from and how it was made.
- `freestyleFamilyTiers.ts`: the rules behind a family's display tier (which tier
  each family holds is in the database).
- `freestyleSemanticOverrides.ts`: the rules for when a trick's description is
  shown, and the explainer under a reverse-pair formula.
- `freestyleEvReviewHold.ts`: names kept off the public Emerging Vocabulary page
  while their reconciliation runs.
- `freestyleObservationalTricks.ts`: observed tricks that are not canonical; they
  appear only on the Emerging Vocabulary page.
- `freestyleObservationalUniverse.ts`: the Emerging Vocabulary universe, a
  generated file that ships frozen at go-live (section 2, authority class 5).
- `freestyleCanonicalSets.ts`: the Set Encyclopedia's groups and the redirects
  for slugs that are not sets.
- `freestyleTricksMosaic.ts`: the twelve atoms in the landing mosaic, in reading
  order.
- `freestyleMedia.ts` and `siteMedia.ts`: the freestyle media folders, and the
  fixed media slots pages feature.

Page prose kept in code:

- `freestyleAddAnalysisContent.ts`: the ADD Analysis page, including its worked
  examples.
- `freestyleComboAnalysisContent.ts`: the Combos and Strings page.
- `freestyleCompetitionFormats.ts`: plain introductions to the competition
  formats.
- `freestyleHistoryNarrative.ts`: the History page.
- `freestyleLandingContent.ts`: the order in which the landing teaches the
  twelve foundational moves.
- `freestyleStartNextSteps.ts`: the six lessons that close the getting-started
  page.
- `freestyleModifierClusters.ts` and `freestyleOperatorIndex.ts`: the group
  headings of the browse-by-modifier view and of the operators page.
- `jobsNotationArticle.ts`: the text of the page "The Origin of JOB Notation".

**Doctrine**

- `freestyle/doctrine/`: the rulings in force and their evidence (section 6).
  Its `README.md` indexes it.

### How notation and difficulty work

**Two notations.** Every trick row can carry two notations, in two columns of
`freestyle_tricks`:

- **Movement notation** (`notation`): the trick written as what the movement is,
  in the JOB notation tradition. Its form is governed by
  `freestyle/doctrine/JOB_NOTATION.md`. The admin trick editor calls it the
  movement notation.
- **Execution notation** (`operational_notation`): the trick written token by
  token along its path, with each scoring component as a bracket flag, for
  example `CLIP > OP IN [DEX] >> OP IN [DEX] [PDX] > OP TOE [DEL]`. The glossary
  calls it operational notation; the admin trick editor calls it the execution
  notation. It is the source of truth for what a trick scores. The notation
  backlog authors this notation; a trick published from the backlog gets its
  movement notation afterwards in the trick editor.

**Scoring brackets.** The scoring flags are `[BOD]`, `[DEX]`, `[XBD]`, `[DEL]`,
`[UNS]`, `[PDX]` and `[XDEX]`. `[KICK]` marks a kick ending and never scores, and
other brackets such as `[set]` are ignored. When an execution notation carries
scoring flags, their count must equal the trick's ADD; a notation without any is
not checked. `src/lib/freestyleNotation.ts` is the one counter.

**How a trick finishes.** The last segment of an execution notation, after its
final `>`, is the trick's finish, written as one terminal:

- **The catch.** A side (`SAME` or `OP`, or `SAME/OP` when either side is the
  same trick), then the surface the bag finishes on (`TOE`, `CLIP`, `INSIDE`,
  `SOLE`, `OSIS`, `DRAGON` and the rest), then its flags in a fixed order:
  `[BOD]`, `[XBD]`, `[UNS]`, and last the ending, `[DEL]` for a stall or
  `[KICK]` for a kick. So `OP CLIP [XBD] [DEL]`, never `OP CLIP [DEL] [XBD]`.
  A qualifier that changes neither the catch nor its scoring follows the ending
  in parentheses, as in `(same foot)`.
- **A named finish is written as its catch.** When a name ends on a structure
  that is not a core atom (flapper, rake, a named base), the terminal is the
  catch that structure resolves to, never its name: a flapper finish is
  `SOLE [XBD] [UNS] [DEL]`.
- **One terminal.** In a name with several contacts, the terminal is the last
  contact the bag is stalled or kicked from; every earlier contact is its own
  segment before it. The path to the terminal is those earlier segments; the
  terminal segment never carries a dexterity or a path.
- **A finish that is not a catch** is written in parentheses and scores
  nothing: `(land)` after a body trick ends on the ground, and a set or
  transition that hands the bag on ends at the hand-off, `(into clipper)` or
  `(contact)`.

A name whose finish cannot be written this way, because its final word maps to
no known structure or it ends on an operator with no contact, is an identity or
completeness question, not a notation one, and gets no execution notation until
it is settled.

**Four ADD representations and checks.** Only the first is the official value;
the other three explain it or check it.

1. **The stored ADD** (`freestyle_tricks.adds`). The official value. Every public
   surface shows it, including a record's ADD when the record's trick resolves.
2. **The composed ADD**: the base trick's ADD plus the ADD of each linked
   modifier (from the modifier registry). It explains the stored number and never
   replaces it. It feeds the first-class check, the trick-page breakdown for
   tricks with no curator formula, and the modifier editor's confirm page.
3. **The published breakdown**: a curator's operator-by-operator formula
   (`add_derivation`), stored without its total, because the total is always the
   stored ADD. Two more breakdowns are held in `freestyleService.ts`, outside the
   admin workbench: the core atoms' (`ATOMIC_FLAG_DECOMPOSITIONS`), and the
   composite readings of the few tricks read as a named trick plus modifiers
   (`COMPOSITE_DERIVATIONS`).
4. **The scoring-bracket count** of the execution notation, described above.

Which wins where:

- **Display:** the stored ADD, always.
- **The trick page's ADD breakdown:** the curator formula when there is
  one; else, for a core atom, its held breakdown; else the composed breakdown,
  shown only when its sum equals the stored ADD; else none. The composite
  readings are not shown here.
- **The first-class check:** a trick's composite reading when it has one, since
  that is the curator's reading of how the trick is built; else its curator
  formula or atom breakdown, with the composed ADD. Either way the result must
  equal the stored ADD.
- **Save time:** when the execution notation carries scoring flags, their count
  must equal the stored ADD (below).
- **An outside source's number** is recorded on that source's link row as its
  asserted ADD and is never adopted.

These four were identified by reading `shapeTrickAddAnalysis`,
`deriveComputedAdd`, `assertFirstClassConvergence` and the editorial
decomposition in `freestyleService.ts`, and `checkAddMatchesScoringBrackets` in
`src/lib/freestyleNotation.ts`.

**The save-time bracket check.** The admin trick editor refuses a save when the
ADD is a whole number, the execution notation carries scoring brackets, and the
two counts differ. A row whose execution notation has no scoring brackets is not
checked, because a blank notation is the recorded state of rows whose operator
value is still unruled. Publishing a trick from an authored notation applies the
same check. The rule and its reasons are in the header of
`freestyleCurationService.ts`.

**Changing a modifier's ADD.** The modifier editor saves an ADD change only after
a confirm page lists every linked trick whose stored ADD matches its composed ADD
now and would not after. It never rewrites a trick's stored ADD.

**First-class status.** A trick page shows its first-class treatment only when
two things hold. First, `assertFirstClassConvergence` passes: the row has a
movement notation and a stored ADD, a breakdown exists (a curator formula, a
code-held atom breakdown or a composite reading), the composed ADD equals the
stored ADD, and the slug is not on the doctrine-blocked list. Second, the slug is
on one of the two first-class lists in `freestyleService.ts`. First-class means
foundational and publication quality, not elite or high ADD. The criteria for
adding a slug are in the comment above those lists.

**Who owns each fact.** `freestyle/doctrine/AUTHORITY.md` names the one home of
every freestyle fact and the order in which a published ADD, a bracket count and
an outside source's number are reconciled.

## 4. In-app curation surfaces and the code-managed exceptions

Every built curation surface writes through a prepared statement in one
transaction with one audit entry, behind the admin gate and the pre-go-live
persona guard. There are no unspecified "not yet built" curator surfaces: every
freestyle content type either has a working in-app path or is a deliberately ruled
exception below.

**Built, audited in-app paths:**

- Trick scalar fields and the seven editorial-prose fields: the admin trick edit
  page.
- Aliases (add, reclassify, show or hide, and remove): the admin trick edit page.
- Source links (attach and detach): the admin trick edit page.
- Modifier links (attach and detach): the admin trick edit page.
- World records (create and edit): the admin records surface.
- Consecutive-kicks records (create, edit and delete): the admin
  consecutive-records surface.
- Provenance-source rows (create): the admin dictionary-provenance registry at
  `/admin/freestyle/sources`. Distinct from the media-source registry.
- Modifiers (create and edit, with a confirm step before an ADD change): the
  admin modifier registry at `/admin/freestyle/modifiers`.
- Notation authoring and canonical trick creation: the admin notation backlog at
  `/admin/freestyle/notation-backlog`, its drafts list, the authoring form and the
  publication form. Authoring writes a movement and its provenance onto an
  Emerging Vocabulary ruling; publication creates the canonical trick, attaches
  its aliases, source and modifier links, and resolves the ruling in one
  transaction.

**Deliberately ruled exceptions (no in-app editor by design):**

- **Trick relations are derived and read-only.** A trick page's related tricks
  are computed from the dictionary itself (family, base-trick ancestry, shared
  modifiers and movement neighbourhood), so they follow every edit to those rows.
  A stored relation, with its own editor, is added only for a curator-authored
  relationship that derivation cannot represent.
- **The five symbolic layers are doctrine-blocked or code-managed.** A trick
  page's educational links are decided from the trick's own base trick and
  modifier links when it renders, so no symbolic layer changes when a trick does.
  Equivalence clusters (tricks that reduce to the same symbolic reading) are
  doctrine-blocked; movement archetypes (shared uptime, midtime and downtime
  patterns), topology groups (tricks grouped by movement mechanic), modifier
  groups, and glossary crosslinks are intentionally code-managed. Before
  cutover the committed spreadsheets are authoritative; after cutover the database
  tables are, and the curated layers change only through a reviewed database
  migration.

### What an in-app edit does not reach

An admin edit changes its database row and every surface that reads that row.
These surfaces are held elsewhere, so an edit does not change them:

- **First-class status.** The first-class lists, the doctrine-blocked list, the
  atom breakdowns and the composite readings are held in `freestyleService.ts`.
  Promoting or demoting a trick, or changing one of those breakdowns, is made
  outside the admin workbench.
- **A modifier's ADD and the tricks built on it.** Changing a modifier's ADD
  never rewrites a linked trick's stored ADD, its published breakdown or its
  execution notation. The confirm page lists the tricks that will disagree; each
  is then corrected in the trick editor.
- **A trick's ADD and its published breakdown.** The breakdown is stored as text
  without its total. Changing the ADD does not re-check that text; the save
  checks only its length.
- **Hand-written pages that quote a trick's facts.** The ADD Analysis worked
  examples state each example trick's ADD and breakdown in
  `freestyleAddAnalysisContent.ts`; the teaching guides in
  `symbolicModifierEducation.ts` and `symbolicSetEducation.ts` are maintained
  outside the admin workbench. A trick, set or modifier edit does not change them.
  A set's own explanation is the stored one, and an edit does change it.
- **Slugs named outside the database.** The landing teaching order, the mosaic,
  the core-atom set, the getting-started lessons, the quantity ladders and the
  teaching guides name tricks by slug. Retiring a trick checks database
  references only (aliases, modifier links, live media, family members, tricks
  built on it, open rulings); a slug named outside the database is not checked. Content-authored slugs that no longer
  resolve render as plain text, never as a dead link.
- **Display-name exceptions.** A new exception to the name-folds-to-slug rule is
  an edit to `freestyleDisplayNameExceptions.ts`, not an in-app action. After
  go-live that module is the single source, and each exception's reason is
  recorded beside its entry there.
- **Emerging Vocabulary.** A ruling is resolved in the app only by publishing its
  trick, through the notation backlog or, for a held trick, the trick editor. Any other ruling, and the frozen universe
  file, change outside the admin workbench; recording other rulings in the app is
  version 2 scope
  (the Emerging Vocabulary workbench story in `docs/USER_STORIES.md`). Names on the
  public review hold are cleared in `freestyleEvReviewHold.ts`.
- **Operator definitions outside the operator table.** The operator editor
  changes an operator's definition where the operators page and the modifier
  teaching pages read it. The A–Z glossary entry for the same term is a separate
  row, edited in the glossary editor. `freestyle/doctrine/AUTHORITY.md` lists the
  concepts still written in more than one place.
- **The symbolic-grammar layers.** They change only through a reviewed database
  migration (this section, above).

## 5. Pre-go-live CSV provenance (history, not the current edit model)

This section is historical. Before cutover the committed CSVs under
`freestyle/inputs/` and `freestyle/symbolic_grammar/` were the source of truth:
they were hand-edited and loaded by
the disposable rebuild, with git as the audit trail. The input classes and what
each owned:

- The base-dictionary tricks, modifiers, and aliases CSVs (the original curated
  dictionary the overlays below build on).
- The alias additions and override CSVs.
- The curated expert-review addition and correction overlays.
- The records masters.
- The footbag.org moves snapshot.
- The curator save files under `freestyle/inputs/curator_saves/`, one JSON file per
  item a curator saved through an admin screen on a developer machine, naming its
  target and only the fields overridden, with a null marking a deliberate clear. The
  final loader, `29_apply_curator_saves.py`, applies them after every other input, so
  a save wins over a base input that says otherwise. It lists each base value it
  overrides on its output and in `freestyle/reports/curator_save_overrides.csv`, and a
  file it cannot apply stops the rebuild.
- The legacy footbag.org member tips are not a site input. The per-tip grading
  is private evidence listed in DATA_INVENTORY.md (private GitHub repo).
- The Emerging Vocabulary ruling ledger.
- The `freestyle/symbolic_grammar/` spreadsheets.

After cutover these files and the pipeline are no longer consumed, and they are
deleted once the final production load is signed off; they are never a production
edit path. A maintainer can
read the git history and the provenance columns to understand where any datum came
from, without ever mistaking a CSV for a live edit path. The runbook for the
pipeline is `freestyle/README.md`.

## 6. Doctrine workflow

`freestyle/doctrine/` is the doctrine of record: the rulings in force, the rules
they establish, and their evidence chains. The workflow is `RED_QUEUE.md` (open
questions for the rules expert or curator) to `RED_RULINGS.md` (the ledger of
rulings in effect and where each lives), with derived rulings carrying their
proofs in `OPERATOR_DERIVATIONS.md`. Standing per-topic doctrine documents
(the family, positional-identity, and mirror rules) and `AUTHORITY.md` (the
single-authority map) sit alongside. The `papers/` series is the narrative
doctrine record and `reconciliation/` holds the cross-corpus studies. The
directory's own `README.md` is the authoritative index of what lives where; the
dated working history that produced these consolidations is held in the
maintainers' private archive.

### Who decides

Freestyle decisions go to roles, not to named people. Any qualified admin can
hold a role; every in-app edit is made by an admin on behalf of the platform's
freestyle curator identity.

- **The external rules expert** decides questions of footbag doctrine: what a
  movement physically is, how it scores, and what a word means in the movement. The
  doctrine files call the current rules expert "Red" (Red Husted), and two of
  them carry that name: `RED_QUEUE.md` holds the open questions for the rules
  expert or the curator, and `RED_RULINGS.md` is the ledger of rulings in force.
  Everywhere else this guide says "the rules expert".
- **The curator** owns the site's notation (how a ruled movement is written),
  whether an old folk name stays as an alternate name, promotion of anything
  observational to canonical, and approval of a new browse view. A conflict
  between dictionary layers goes to the curator before implementation.
- **The freestyle maintainer** owns the freestyle data and its generators, pulls
  scoped freestyle work from the maintainers' private tracker, and refreshes the
  freestyle test fixtures.
- **The primary maintainer** owns platform services, templates and tests outside
  the freestyle data.
- **The IFPA governing documents** own the published competition rules, including
  the three run-quality terms the IFPA rules define (section 8).

The split between the rules expert and the curator is recorded in
`freestyle/doctrine/RED_RULINGS.md`, "Where rulings live". Where the rules expert
is unavailable, documentary evidence and precedent can resolve a question;
otherwise it stays open in the doctrine queue (`freestyle/doctrine/RED_QUEUE.md`).
Observed names that depend on an open question may stay under investigation in
Emerging Vocabulary.

## 7. Publication governance (the canonical-trick publication contract)

This section is the publication gate. A trick must not be promoted to accepted
canonical status unless it is structurally legible across the freestyle symbolic
system: a canonical trick is a structurally legible symbolic object, not merely
a database row.

Minimum publication requirements:

1. **Symbolic representation.** Every accepted trick carries at least one of:
   curator-authored notation, a curated equivalence reading, a structural or
   base-lineage rendering, or an explicit pending-curation state. Silent
   semantic absence is not acceptable for non-core tricks.
2. **Structural composition.** Every accepted trick exposes its core/base
   relationship, or an explicit irreducible-core status. Intermediate operators
   may remain compressed but must be explainable somewhere authoritative.
3. **Discoverability across domains.** Every accepted trick appears in the
   semantic and browse domains that apply to it: family, component, topology,
   ADD, glossary and operator linkage, media and records, equivalence chains. A
   trick never exists as an isolated canonical row.
4. **Alias and equivalence governance.** Known aliases, folk names,
   outside-source names, and equivalent readings are mapped, classified,
   rejected, or explicitly deferred; never silently ignored. A trick alias
   typed as a media hashtag is stored as its canonical trick's hashtag, so one
   trick has one gallery and one page.
5. **Honest incompleteness.** Missing decomposition data is a curation gap, not
   proof of atomicity. Pending states render honestly.
6. **No fabricated structure.** Never infer deep decomposition from names,
   auto-generate recursive chains, fabricate operator lineage, or normalize
   away community vocabulary. Curator authority remains primary.

Arithmetic validity is not structural certainty. A trick's ADD arithmetic and
its structural decomposition are independent gates: the math closing (the ADD
value derives cleanly, and any source divergence on the number resolves under
the outlier rules) does not by itself make a trick publishable. When the number
is settled but the structure is contested (which operators compose it, which
base it lands on, or which of several competing readings is canonical), the
trick is held, not published. Holding such a trick is the contract operating as
designed, not a coverage gap; a clean ADD never licenses asserting a structure
the sources do not agree on.

## 8. Terminology ownership

One sentence answers who owns a term's meaning. Canonical structure and scoring
are owned by the dictionary tables, the modifier registry for operator ADD, and
the `freestyle_operators` table for operator structure and X-Dex. The
reader-facing explanation of terms is the public Freestyle Concepts page, with the
public A–Z glossary giving each term a one-line definition that links there. `docs/GLOSSARY.md`
is the project technical glossary, with a one-line developer definition of each freestyle term. This guide points to those homes and never
copies their content, so a term's meaning has exactly one authoritative source. The orientation may give a brief plain-language reading aid for each term. These aids are not full definitions; the glossary remains authoritative and governs where wording differs.

One class of terms is owned here directly, because it describes strings of
tricks, never individual tricks, and therefore lives in no dictionary table: the
run-quality ladder. Tiltless means every trick in a string (an unbroken chain of
linked tricks) is 2+ ADD; Guiltless 3+; Tripless 4+. The IFPA freestyle rules
define those three. Fearless 5+, Beastly 6+ and Godly 7+ are community terms the
rules do not name, and this guide is their authoritative definition. Genuine is
Guiltless excluding the BOP tricks (Butterfly, Osis, Paradox Mirage). The public
A–Z glossary and Freestyle Concepts render all of these for readers.

### Which names a trick shows

This is the one policy for which of a trick's other names its page shows and which are
kept for search only. A curator's ruling on a particular name takes precedence over it,
and the policy does not reopen one.

Shown names:

- Established nicknames with a confirmed movement identity.
- Approved descriptive names that help players understand or recognize the trick.
- Side words, where they make a meaningful distinction between tricks. They are written
  out as Same Side or Opposite Side, never in source shorthand (near, far, ss, os, op).

Search-only names:

- Historical shorthand, abbreviations, spelling variants and superseded terminology.
- Redundant side words.
- Historical technical descriptions that do not improve the public presentation.
- Provisional mappings a curator has explicitly approved.

Unresolved identities:

- A name is not shown while its association with the trick is unresolved.
- Search-only status does not justify an uncertain mapping. Where conflicting mechanical
  evidence makes the trick unreliable, the name leads to no trick, unless a curator has
  explicitly approved a provisional mapping.
- An open question about a trick's mechanics, notation or ADD does not by itself
  invalidate an established name.

This policy governs what a trick's page shows, not what the Name Archive lists. The
archive preserves historical vocabulary: it keeps each name in its source's own spelling,
and never drops one solely because the matching alias is search-only.

### How Emerging Vocabulary classifies an unsettled name

This is the one policy for a name in the Name Archive whose movement identity is not
established. It carries one of two outcomes:

- **Under investigation**, when a specific unresolved question is being investigated. The
  name links to that investigation.
- **Community name on record**, when the name is documented but its movement identity has
  not been established.

These principles govern both:

- A documented community name does not need an established movement formula to appear in
  the Name Archive.
- Recognizable words inside a name are not enough evidence to construct a historical trick
  formula.
- Neither outcome implies recognition as an established dictionary trick, and the absence
  of a dictionary entry does not mean a documented historical trick is invalid. Before one
  is admitted, a curator assesses its movement identity, scoring, source reliability and
  possible duplication.
- No investigation is opened merely to give a community name a home. A community
  submission, a video or a reliable written description can be enough to reconsider one.

The Name Archive records genuine historical and community vocabulary. Source notation,
pronunciation guides, movement descriptions, combinations and other non-name material
belong in the supporting source records, not in the public list of names. This holds for
every import and every curator workflow: such material is kept in the source records with
the reason it is not listed, and no public outcome is added for it.

## 9. Operational safety

Build, test, rebuild, deploy, backup, and rollback commands are owned by
DEVOPS_GUIDE.md (private GitHub repo): the freestyle content source-of-truth and
cutover model in "Freestyle content source of truth", the deploy and rollback
runbooks in "CI/CD, Release Promotion, and Deployment Workflow", and the backup
and disaster-recovery runbooks in "Backup, Restore, and Disaster Recovery". Recovery from a bad edit is a corrective
in-app edit first (every curation write is audited with recoverable metadata);
snapshot restore is for disasters. This guide does not duplicate any of those
instructions; the local rebuild runbook is `freestyle/README.md`.

## 10. Documentation map

Each document owns one thing:

- `docs/FREESTYLE.md` (this guide) - freestyle orientation, authority boundaries,
  the table-level data model and code map, how notation and difficulty work, what
  an in-app edit does not reach, who decides, the trick publication gate, the
  run-quality ladder, which names a trick shows, how Emerging Vocabulary classifies
  an unsettled name, and the doc map.
- `database/schema.sql` - column-level table detail.
- DEVOPS_GUIDE.md (private GitHub repo) - operational commands, the cutover
  model, deploy, backup, and rollback.
- `docs/DATA_MODEL.md` - the platform data model; points here for the freestyle
  and symbolic tables.
- `freestyle/doctrine/` (and its `README.md` index) - the doctrine of record.
- The `freestyle_operators` table and the modifier registry - the operator
  structure and X-Dex authority, and the operator ADD authority.
- The public A–Z glossary and Freestyle Concepts pages, and `docs/GLOSSARY.md` - reader-facing and technical
  term explanation.
- `freestyle/README.md` - the pipeline runbook (pre-go-live migration tooling).
- The freestyle skills and the path-scoped `.claude/rules/*` - the agent-facing
  procedures and per-path rules for the area.

### Invariants every change must respect

Each home below owns its rules. Read it; this guide does not restate it.

- `freestyle/doctrine/AUTHORITY.md`: the one home of each freestyle fact, and the
  ADD reconciliation order.
- `freestyle/doctrine/` (indexed by its `README.md`): the doctrine rulings in
  force and their proofs.
- `.claude/skills/footbag-freestyle-dictionary/SKILL.md` (with its
  `REFERENCE.md`): keeping the dictionary, modifier, alias, glossary and
  sequence layers apart, and carrying every change to every affected surface
  before the change is done.
- `.claude/skills/freestyle-dictionary-surface/SKILL.md`: what a public
  freestyle page or admin editor shows, and the wording rules for anything a
  visitor reads.
- `.claude/skills/add-browse-view/SKILL.md`: the shared trick row every browse
  view renders, and its contract test.
- `.claude/skills/footbag-curated-media/SKILL.md`: the curated media lane.
- `.claude/rules/service-layer.md`, `db-layer.md`, `controller-conventions.md`,
  `view-layer.md` and `comments.md`: the per-path rules for services, SQL,
  controllers, templates and code comments.
- `freestyle/CLAUDE.md`: the rules for the pre-go-live rebuild pipeline.

### Testing the freestyle section

- `docs/TESTING.md`: the testing strategy and what belongs in each test layer.
- `.claude/rules/testing.md`: the binding test rules.
- `tests/CLAUDE.md`: test layout, fixtures and naming, including the freestyle
  dictionary snapshot fixture and who refreshes it.
- `.claude/skills/write-tests/SKILL.md`: the procedure for writing or fixing a
  test.
- `scripts/test-targets.sh`: given the changed paths, prints the test commands to
  run.
