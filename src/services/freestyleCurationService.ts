/**
 * FreestyleCurationService -- admin-facing curation of freestyle dictionary content.
 *
 * Owns:
 *   - The admin browse of freestyle trick dictionary rows: listing every row
 *     regardless of activation or review status, text search over canonical name
 *     and slug, and filters by active flag and review status.
 *   - The admin edit surface for one trick: rendering its editable row fields
 *     and its attached aliases, sources, and modifier links, saving edits to the
 *     trick row's structural and editorial prose fields and its curator-set page
 *     and browse facts (the derivatives and naming notes, the trick it reverses,
 *     its public family override, its kind, its place in a terminal's
 *     "Tricks that land here" list, its curator formula breakdown, fallback
 *     operators and expanded notation, and the lines under its two notation
 *     headings), so no database-backed field freezes once
 *     the live database is the source of truth, adding,
 *     reclassifying, or removing the trick's aliases,
 *     attaching or detaching links to the existing registry sources, and attaching
 *     or detaching links to the existing registry modifiers.
 *   - Creation of dictionary provenance-source registry rows: listing the existing
 *     sources and creating a new one with a curator-supplied permanent id, so
 *     post-cutover media and assertions can cite a new source. Editing, deleting,
 *     and merging sources are not owned here.
 *   - The modifier registry (`freestyle_trick_modifiers`), the single home of a
 *     modifier's ADD: listing it, creating a modifier, and editing one. A new
 *     slug may not be a modifier, trick or alias slug, nor a word the notation
 *     renderer reads first as something else. An ADD change saves only once
 *     confirmed, after a confirm page lists every linked trick whose stored ADD
 *     matches its computed ADD now and would not after; a trick's own ADD is
 *     never rewritten. The rotational bonus is always saved equal to the ADD.
 *     The editor also owns each modifier's beginner note, the one-line text
 *     trick pages show beside it.
 *     Each create and edit writes its save file first and appends one
 *     `freestyle.modifier.created` or `freestyle.modifier.updated` audit row in
 *     the same transaction as the row.
 *   - The family editor (`freestyle_families`, `freestyle_family_sublabels`):
 *     listing the roster and editing one family's name, parent, tier, display
 *     order, teaching text, related families, shared-structure line, trick-page
 *     note and folded trick family labels. Families are edited, never created
 *     or deleted, here. A save is refused, with every reason and the submitted
 *     values kept, when a field fails its own check or the edited roster breaks a
 *     family rule it did not break before (the rules in freestyleFamilyRules: a
 *     two-level roster whose branches hang from root family parents, no catch
 *     surface as a family parent, related families and folded labels that name
 *     real families and labels). A newly folded label must name a trick family
 *     label some trick carries. An unchanged submit writes nothing; a save writes
 *     its save file first, then the row, its folded labels and one
 *     `freestyle.family.updated` audit row in one transaction.
 *   - The set editor (`freestyle_sets`): listing the sets, creating one, and
 *     editing one set's name, group, formula, plain explanation, related sets
 *     (each a set and an optional link label) and whether it is held off the
 *     encyclopedia list. Sets are never deleted, and a slug is never edited. A
 *     save is refused, with every reason and the submitted values kept, when a
 *     field fails its own check or the sets would break a set rule they did not
 *     break before (the rules in freestyleSetRules: a slug of lowercase letters,
 *     digits and underscores naming one set, a group the encyclopedia defines,
 *     related sets naming other sets once each). A new set goes at the end of
 *     its group. An unchanged submit writes nothing; a save writes its save file
 *     first, then the row and one `freestyle.set.created` or
 *     `freestyle.set.updated` audit row in one transaction.
 *   - The glossary editor (`freestyle_glossary_terms`): listing the A–Z glossary
 *     entries, adding one, editing one entry's term, definition, aliases and
 *     deeper link with its label, and removing one straight from its edit page,
 *     which says the removal takes effect at once. A slug
 *     is never edited, because other pages link to its anchor. A save is refused,
 *     with every reason and the submitted values kept, when a field fails its own
 *     check or the glossary would break a glossary rule it did not break before
 *     (the rules in freestyleGlossaryRules). An unchanged submit writes nothing;
 *     each save or removal writes its save file first, then the row change and one
 *     `freestyle.glossary_term.created`, `.updated` or `.removed` audit row in one
 *     transaction.
 *   - The operator editor (`freestyle_operators`): listing the operators, adding
 *     one, and editing one operator's name, kind, definition, decomposition and
 *     its note, worked examples, source note, whether it awaits a curator's
 *     confirmation, and its group and position on the operators page. An
 *     operator holds no ADD, is never removed, and its slug is never edited. A
 *     save is refused, with every reason and the submitted values kept, when a
 *     field breaks the rules in freestyleOperatorRules or a new slug is already
 *     an operator's or an alias's. An unchanged submit writes nothing; a save
 *     writes its save file first, then the row and one
 *     `freestyle.operator.created` or `freestyle.operator.updated` audit row in
 *     one transaction.
 *   - The notation authoring funnel: the backlog of Emerging Vocabulary rulings
 *     that still need an execution notation, authoring a notation draft for one
 *     with its provenance, and publishing an authored candidate as a new active
 *     canonical trick. A resolved ruling is history: authoring refuses it, in the
 *     service, so its draft cannot drift from the trick published from it.
 *
 * Does not own:
 *   - The public freestyle section pages (FreestyleService is public, read-only).
 *   - Freestyle ontology and doctrine (the content modules and doctrine docs).
 *   - The separate media-source registry.
 *
 * Text cleaning: every curator-typed text field on every write path (trick names,
 * prose, notations, alias texts and reasons, provenance notes, source labels and
 * notes) is cleaned with the shared write-time text sanitizer before
 * its own checks run, so required, length and uniqueness rules judge what will be
 * stored, and an alias or published trick's slug is derived from the cleaned
 * text. Notations use the notation shape, which keeps `<`, `>` and `[ ]` because
 * they are syntax. A stored value from before that cleaning existed may be untidy:
 * every edit form keeps it exactly as stored when it comes back as the form showed
 * it, whichever other fields change, and saves and audits it when the curator
 * tidies it. A required text must hold a character a reader can see.
 *
 * Write discipline: updateTrickScalars validates the submitted fields for row
 * shape (canonical name required, ADD numeric/empty/"modifier", category and
 * review status within the existing allowed values, a change of category to
 * modifier or operator only for a slug one of those registries holds, the active
 * flag a boolean, the
 * browse sort position a whole number zero or greater with a
 * cleared field meaning the unset zero, each
 * editorial prose field within a length cap, a non-empty base trick, reverse-pair
 * base or terminal naming a dictionary row, a terminal and its whole-number
 * position of 1 or more set or cleared together, a family override naming a
 * family on the roster, a kind from the schema's set, and no change to the ADD of a
 * modifier row, whose own ADD
 * changes only in the modifier editor) plus two
 * structural doctrine checks. The core-primitive column is not editable here: the
 * loaders write it and nothing reads it. When the ADD is numeric and the execution notation
 * carries scoring brackets, the scoring-bracket count must equal the ADD; rows
 * with no scoring brackets are not checked, because a blank notation is the
 * recorded state of the rows whose operator contribution is still unruled, and
 * refusing them would lock a curator out of exactly the rows a ruling will move.
 * When the curator changes the display name, the name must fold back to the slug
 * under the curated exception list, the same gate the content pipeline applies,
 * so a save the pipeline would later reject is refused here instead; a name the
 * curator did not touch is never re-judged, which keeps a row whose stored name
 * predates the one-time normalization editable in its other fields.
 *
 * Turning the active flag on is refused while an alias holds the trick's slug,
 * because the one word would then name two tricks. Turning it off is refused while
 * another record needs the trick active: its aliases and modifier links, live media
 * carrying its hashtag, other tricks filed under it as their family, another active
 * trick built on it as its base, or an open Emerging Vocabulary ruling linked to it.
 * Source links, audit rows, resolved rulings, records history and saved gallery
 * criteria stay valid after retirement and never block. Only a change of the flag
 * is judged, and both refusals come before the save file is written.
 *
 * Terminal-contact validation is deliberately absent rather than missing: the
 * corpus uses several notation registers whose terminal is legitimately neither
 * a stall nor a kick, and the terminal-contact vocabulary is itself an open
 * doctrine question. Operator-reference consistency is likewise deferred: the
 * reference is a curated subset today, authoritative where an entry exists, and
 * a membership rule would refuse half the linked corpus.
 *
 * addAlias derives the alias slug from the display
 * text with the pipeline's normalization, and rejects a slug that equals any
 * canonical trick slug (checked across every row regardless of status) or an
 * existing alias slug (the global primary key); it leaves source_id and notes
 * unset, and writes the alias's public-display state from the class the curator
 * picked rather than letting it take the column default, so a community name or a
 * genuine structural name is shown by default and every other class is
 * search-only. updateAlias sets both fields on an existing alias, keeping the class
 * editable for the life of the row and letting a curator show a search-only class,
 * or hide a shown one (a structural name held pending a ruling), as a deliberate
 * exception; where the display state disagrees with what the class implies it
 * requires a reason and writes it to the alias's notes in the same statement, so
 * an exception and its explanation cannot be stored apart, and it clears that note
 * when the row returns to agreeing with its class. An edit that leaves the reason
 * blank keeps the standing one, because the field records a judgement rather than
 * re-confirming it. It is scoped to the alias's own trick and records the previous
 * class and display state, whether the save diverges, and the reason, on its audit
 * entry. removeAlias is scoped to the alias's own trick. attachSource links one
 * existing registry source with an optional external URL and asserted ADD (the
 * other link columns stay unset), rejecting an unknown source id or a duplicate
 * link; detachSource is keyed on both the trick and the source. attachModifier
 * links one existing registry modifier at an apply order that defaults to 1 when
 * blank, rejecting an unknown modifier or the exact (trick, modifier, apply order)
 * triple already linked, while allowing the same modifier at a different order;
 * detachModifier is keyed on the full triple. Each write and its one audit entry
 * commit together in a single transaction; the trick slug identity key is not
 * editable. Every write path first runs the pre-go-live persona guard, so a seeded
 * test persona cannot author freestyle content in a developer checkout; in staging
 * and production the guard is a no-op and the admin remains the audit actor.
 *
 * Source creation write discipline: createSource takes a curator-supplied id and
 * validates it as the permanent primary key (lowercase letters, digits, hyphen,
 * underscore; first and last character alphanumeric; unique, a duplicate rejected
 * distinctly). The source type must be one of the documented values, the label is
 * required, and the retrieval timestamp is required in the ISO-8601 UTC form the
 * existing rows use and is never silently defaulted. URL and notes are optional.
 * The insert and its one audit entry commit together behind the persona guard.
 *
 * Reported outcomes: each alias, source-link and modifier-link action, source and
 * modifier create, modifier save and glossary-term removal returns its ending with
 * the message the page it returns to shows, from CURATION_SUCCESS (which the
 * consecutive-kicks record delete also reads), so a curator sees that the change
 * took. A link someone else had already made carries an informational sentence
 * instead; the curator's own repeat is reported as such and the page shows no
 * message for it, since it changed nothing.
 *
 * Persistence: reads and writes freestyle_tricks, freestyle_trick_aliases,
 * freestyle_trick_source_links, freestyle_trick_modifier_links,
 * freestyle_trick_sources, freestyle_ev_adjudications, freestyle_families,
 * freestyle_family_sublabels, freestyle_sets, freestyle_glossary_terms,
 * freestyle_operators and freestyle_trick_modifiers (including each modifier's
 * browse placement, set on edit); reads
 * freestyle_trick_modifiers, and media_items, media_tags and tags to count a
 * trick's live media. Appends freestyle.trick.updated,
 * freestyle.trick.published, freestyle.trick_alias.created/updated/deleted,
 * freestyle.trick_source_link.created/deleted,
 * freestyle.trick_modifier_link.created/deleted,
 * freestyle.trick_source.created, freestyle.family.updated,
 * freestyle.set.created/updated, freestyle.glossary_term.created/updated/removed,
 * freestyle.operator.created/updated and freestyle.adjudication_notation.authored
 * to audit_entries, an edit with each changed field's value before and after and
 * a removal with what was removed. Publishing a trick also overwrites its ruling's
 * state, so the publishing entry, whichever of the two trick actions it is, keeps
 * the ruling's changed values before and after too, and freestyle.trick.published
 * keeps the curator's choices on the form. A trick edit also goes through the curated-authoring adapter,
 * which writes the committed save file first on a developer machine before go-live
 * and writes nothing elsewhere; a file that cannot be written refuses the save.
 */
import {
  freestyleTricks,
  freestyleEvAdjudications,
  type FreestyleEvAdjudicationRow,
  freestyleTrickAliases,
  freestyleTrickSources,
  freestyleTrickSourceLinks,
  freestyleTrickModifiers,
  freestyleTrickModifierLinks,
  freestyleFamilies,
  freestyleSets,
  freestyleGlossaryTerms,
  freestyleOperators,
  transaction,
} from '../db/db';
import { appendAuditEntry, findStandingOwnAct } from './auditService';
import { auditChangesBetween, type AuditChangeSet } from '../lib/auditChanges';
import { ForbiddenError, NotFoundError, ValidationError } from './serviceErrors';
import { PageViewModel } from '../types/page';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import type { ActionEnding } from '../lib/actionOutcome';
import { checkAddMatchesScoringBrackets } from '../lib/freestyleNotation';
import { trickNameToSlug } from './freestyleRecordShaping';
import { linksBeyondBase, MODIFIER_TYPE_LABEL } from './freestyleService';
import {
  DISPLAY_NAME_ROW_EXCEPTIONS,
  GENUINE_HYPHEN_TOKENS,
} from '../content/freestyleDisplayNameExceptions';
// Current: decision-group titles come from the generated Emerging Vocabulary module, frozen at
// go-live as a temporarily accepted deviation (schedule risk to go-live; a large, low-priority
// refactor). Target: they are read from the decision-group database table and the module is
// deleted, in the post-go-live cleanup of the maintainers' private plan.
import { EMERGING_DECISION_GROUPS } from '../content/freestyleObservationalUniverse';
import { familyRecord, familyRecords, type FamilyRecord } from './freestyleFamilyRegistry';
import { familyRosterProblems, FAMILY_TIERS, type FamilyRuleInput } from './freestyleFamilyRules';
import { canonicalSets, findCanonicalSetBySlug, type SetRecord } from './freestyleSetRegistry';
import { setRosterProblems, SET_SLUG_PATTERN, type SetRuleInput } from './freestyleSetRules';
import { SET_SUBTYPE_SPECS } from '../content/freestyleCanonicalSets';
import { glossaryTerms, findGlossaryTerm, type GlossaryTermRecord } from './freestyleGlossaryRegistry';
import { operatorRecords, findOperator, type OperatorRecord } from './freestyleOperatorRegistry';
import {
  operatorProblems,
  modifierBrowseProblems,
  OPERATOR_KINDS,
  OPERATOR_SLUG_PATTERN,
  type OperatorRuleInput,
} from './freestyleOperatorRules';
import { OPERATOR_INDEX_AXES } from '../content/freestyleOperatorIndex';
import { MODIFIER_CLUSTERS, isModifierCluster } from '../content/freestyleModifierClusters';
import {
  glossaryProblems,
  isSitePath,
  GLOSSARY_SLUG_PATTERN,
  type GlossaryRuleInput,
} from './freestyleGlossaryRules';
import {
  NOTATION_EVIDENCE_BASES,
  NOTATION_DERIVATION_METHODS,
  NOTATION_CONVENTIONS,
  CONVENTION_DERIVATION,
  isNotationEvidenceBasis,
  isNotationDerivationMethod,
  isNotationConvention,
  notationBasisLabel,
  notationMethodLabel,
  notationConventionTitle,
  type ProvenanceOption,
  type NotationConvention,
} from '../content/freestyleNotationProvenance';
import { countScoringBrackets } from '../lib/freestyleNotation';
import { trickDisplayName } from '../lib/trickDisplayName';
import { formatUtcTimestamp } from '../lib/utcTimestamp';
import {
  getCuratedAuthoringAdapter,
  type CuratedSaveReceipt,
  type SaveItemBody,
} from '../adapters/curatedAuthoringAdapter';
import { writeAll, writeFileThenCommit } from './curatedSaveFlow';
import { isFixedNotationWord } from './notationRendering';
import { isSeededTestPersonaMemberId } from '../lib/personaGuards';
import { hasVisibleCharacter, linesToStore, textToStore } from '../lib/recordFormText';
import {
  cleanUserText,
  sanitizeUserText,
  INVALID_TEXT_ENCODING_MESSAGE,
  type TextShape,
} from '../lib/textSanitizer';

// One typed field, cleaned before any of its own checks run. Unreadable text is
// recorded beside the form's other field errors and reads as empty, so the
// caller's required and length checks skip it rather than replacing its message.
function cleanField(
  raw: string | undefined,
  shape: TextShape,
  field: string,
  fieldErrors: Record<string, string>,
): string {
  const result = sanitizeUserText(raw ?? '', shape);
  if (result.status === 'invalid_encoding') {
    fieldErrors[field] = INVALID_TEXT_ENCODING_MESSAGE;
    return '';
  }
  return result.text;
}

// A pre-check rejects a duplicate before each insert, but two writers in separate
// processes can both pass that check and race to the same key; the primary-key /
// unique constraint is the authoritative backstop. Map its violation to the same
// ValidationError the pre-check raises, so the losing writer sees the clean
// "already exists" message instead of an unhandled 500.
function isDuplicateKeyError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

interface CurationTrickDbRow {
  slug: string;
  canonical_name: string;
  adds: string | null;
  trick_family: string | null;
  is_active: number;
  review_status: string;
}

export interface FreestyleBrowseRow {
  slug: string;
  displayName: string;
  adds: string;
  family: string;
  isActive: boolean;
  activeLabel: string;
  reviewStatusLabel: string;
  editHref: string;
}

interface FilterOption {
  value: string;
  label: string;
  selected: boolean;
}

export interface FreestyleBrowseFilters {
  query: string;
  activeOptions: FilterOption[];
  reviewStatusOptions: FilterOption[];
  isFiltered: boolean;
}

export interface FreestyleBrowseContent {
  rows: FreestyleBrowseRow[];
  totalCount: number;
  filters: FreestyleBrowseFilters;
  hasRows: boolean;
}

export interface FreestyleBrowseFilterInput {
  query?: string;
  active?: string;        // '', 'active', or 'inactive'
  reviewStatus?: string;  // '', 'curated', 'expert_reviewed', or 'pending'
}

export interface FreestyleTrickEditAlias {
  slug: string;
  text: string;
  type: string;
  typeOptions: FilterOption[];
  isDisplayed: boolean;
  displayLabel: string;
  /** True when the publication state is set against what the class implies, so
   *  the form can mark the reason required and say which way it diverges. */
  divergesFromClass: boolean;
  /** The standing reason for that divergence, shown so a curator sees why the
   *  exception exists before changing it. */
  divergenceReason: string;
  /** What the alias's source says it is. Provenance, not a publication judgement:
   *  it survives a change to the class or the display state. */
  provenanceNote: string;
  /** Sources this alias may cite, with its own selected, so the form round-trips
   *  provenance rather than offering only to clear it. */
  sourceOptions: FilterOption[];
  /** True when the application already owns the row. */
  isCuratorOwned: boolean;
  /** Said plainly on a committed row, because saving takes it over. */
  ownerLabel: string;
  /** This row's own refused fields, keyed by field name; empty on every other row. */
  fieldErrors: Record<string, string>;
  updateHref: string;
  deleteHref: string;
}

export interface FreestyleTrickEditSource {
  sourceId: string;
  label: string;
  type: string;
  url: string | null;
  externalUrl: string | null;
  assertedAdds: number | null;
  detachHref: string;
}

export interface FreestyleTrickEditModifierLink {
  slug: string;
  name: string;
  type: string;
  addBonus: number;
  applyOrder: number;
  detachHref: string;
}

export interface FreestyleTrickEditFields {
  canonicalName: string;
  adds: string;
  movementNotation: string;
  executionNotation: string;
  family: string;
  baseTrick: string;
  category: string;
  isActive: boolean;
  activeLabel: string;
  sortOrder: string;
  reviewStatus: string;
  reviewStatusLabel: string;
  description: string;
  shortDescription: string;
  executionSummary: string;
  learningNotes: string;
  prerequisiteNotes: string;
  pronunciation: string;
  operationalNotationSource: string;
  aboutDerivatives: string;
  aboutNamingNote: string;
  reversePairBase: string;
  familyOverride: string;
  trickKind: string;
  reviewAspect: string;
  terminalCohort: string;
  terminalCohortPosition: string;
  addDerivation: string;
  formulaOperator: string;
  expandedNotation: string;
  movementNotationSubtitle: string;
  executionNotationSubtitle: string;
}

/** One kind of record that needs a trick to stay active, and where to resolve it. */
export interface FreestyleBlockingReference {
  label: string;
  /** Where to resolve the whole kind, or null when each trick is linked instead. */
  resolveHref: string | null;
  tricks: { name: string; editHref: string }[];
}

export interface FreestyleTrickEditContent {
  slug: string;
  fields: FreestyleTrickEditFields;
  categoryOptions: FilterOption[];
  reviewStatusOptions: FilterOption[];
  trickKindOptions: FilterOption[];
  reviewAspectOptions: FilterOption[];
  aliases: FreestyleTrickEditAlias[];
  sources: FreestyleTrickEditSource[];
  modifierLinks: FreestyleTrickEditModifierLink[];
  hasAliases: boolean;
  hasSources: boolean;
  hasModifierLinks: boolean;
  backHref: string;
  saved: boolean;
  /** The trick was just published from the notation backlog onto this page. */
  published: boolean;
  outcome: OutcomeNoticeView | null;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
  deactivationRefusal: string;
  blockingReferences: FreestyleBlockingReference[];
  hasBlockingReferences: boolean;
  addAliasHref: string;
  aliasTypeOptions: FilterOption[];
  /** Sources a new alias may cite, headed by the no-source curator assertion. */
  aliasSourceOptions: FilterOption[];
  aliasFormText: string;
  aliasFormProvenanceNote: string;
  aliasError: string;
  hasAliasError: boolean;
  /** Each form on this page keeps its own field messages, since several share
   *  field names (a source, a type, a provenance note). */
  aliasFieldErrors: Record<string, string>;
  attachSourceHref: string;
  sourceOptions: FilterOption[];
  hasUnlinkedSources: boolean;
  sourceFormExternalUrl: string;
  sourceFormAssertedAdds: string;
  sourceError: string;
  hasSourceError: boolean;
  sourceFieldErrors: Record<string, string>;
  attachModifierHref: string;
  modifierOptions: FilterOption[];
  modifierFormApplyOrder: string;
  modifierError: string;
  hasModifierError: boolean;
  modifierFieldErrors: Record<string, string>;
}

/** The alias fields the add-alias form submits. */
export interface FreestyleAliasInput {
  aliasText?: string;
  aliasType?: string;
  /** The source this alias's evidence comes from; empty means a curator assertion. */
  sourceId?: string;
  /** What that source says the alias is. */
  provenanceNote?: string;
}

/** The fields the per-alias edit form submits. */
export interface FreestyleAliasClassInput {
  aliasType?: string;
  aliasDisplay?: string;
  /** Why this alias is published against what its class implies, or held back
   *  against it. Required only when the two disagree. */
  divergenceReason?: string;
  /** The source this alias's evidence comes from. Absent leaves it as it was;
   *  the empty string is the deliberate choice of "a curator's own assertion". */
  sourceId?: string;
  /** What the source says the alias is. Absent leaves it as it was. */
  provenanceNote?: string;
}

/** The source-link fields the attach-source form submits. */
export interface FreestyleSourceLinkInput {
  sourceId?: string;
  externalUrl?: string;
  assertedAdds?: string;
}

/** The modifier-link fields the attach-modifier form submits. */
export interface FreestyleModifierLinkInput {
  modifierSlug?: string;
  applyOrder?: string;
}

/**
 * The editable scalar fields submitted by the edit form: the structural fields
 * plus the editorial prose fields, so every database-backed field on the trick
 * row has an in-app edit path and no content freezes once the live database is
 * the source of truth.
 */
export interface FreestyleTrickScalarInput {
  canonicalName?: string;
  adds?: string;
  movementNotation?: string;
  executionNotation?: string;
  family?: string;
  baseTrick?: string;
  category?: string;
  reviewStatus?: string;
  isActive?: boolean;
  sortOrder?: string;
  description?: string;
  shortDescription?: string;
  executionSummary?: string;
  learningNotes?: string;
  prerequisiteNotes?: string;
  pronunciation?: string;
  operationalNotationSource?: string;
  aboutDerivatives?: string;
  aboutNamingNote?: string;
  reversePairBase?: string;
  familyOverride?: string;
  trickKind?: string;
  reviewAspect?: string;
  terminalCohort?: string;
  terminalCohortPosition?: string;
  addDerivation?: string;
  formulaOperator?: string;
  expandedNotation?: string;
  movementNotationSubtitle?: string;
  executionNotationSubtitle?: string;
}

/**
 * The success message each curator action reports on the page it returns to,
 * so a curator sees that the change took.
 */
export const CURATION_SUCCESS = {
  aliasAdded:       'Alias added.',
  aliasSaved:       'Alias saved.',
  aliasRemoved:     'Alias removed.',
  sourceAttached:   'Source attached.',
  sourceDetached:   'Source detached.',
  modifierAttached: 'Modifier attached.',
  modifierDetached: 'Modifier detached.',
  sourceCreated:    'Source created.',
  modifierCreated:  'Modifier created.',
  modifierSaved:    'Modifier saved.',
  recordDeleted:    'Record deleted.',
  termRemoved:      'Term removed.',
} as const;

/**
 * How an attach on the trick edit page ended, with its message. A link that
 * already exists is a repeat and writes nothing: the curator's own standing
 * attach is an own repeat, which the page returns to with no message, and one
 * someone else made carries the informational sentence.
 */
export interface CurationLinkOutcome {
  ending: Exclude<ActionEnding, 'refused'>;
  text: string;
}

/** Whether an edit form's save wrote anything: a submit that matches the stored
 *  row writes no row and no audit entry, and claims no save. */
export type CurationSaveResult = { status: 'saved' } | { status: 'unchanged' };

/** A curator action that landed, with the success message the page shows. */
export interface CurationActionOutcome {
  ending: 'advance' | 'own_repeat';
  text: string;
}

function linkRepeat(
  actorMemberId: string,
  createdAction: string,
  deletedAction: string,
  entityType: string,
  entityId: string,
  heldText: string,
  doneText: string,
): CurationLinkOutcome {
  return findStandingOwnAct(actorMemberId, createdAction, deletedAction, entityType, entityId)
    ? { ending: 'own_repeat', text: doneText }
    : { ending: 'already_held', text: heldText };
}

/** Options for re-rendering the edit page after a save or a validation failure. */
export interface EditPageOptions {
  saved?: boolean;
  published?: boolean;
  /** An attach that found its link already in place, carried across the redirect. */
  outcome?: OutcomeNoticeView | null;
  submitted?: FreestyleTrickScalarInput;
  fieldErrors?: Record<string, string>;
  aliasError?: string;
  aliasFieldErrors?: Record<string, string>;
  aliasSubmitted?: FreestyleAliasInput;
  /** A refused edit of one existing alias: that row shows what was submitted
   *  and its own field messages. */
  aliasEdit?: { aliasSlug: string; submitted: FreestyleAliasClassInput; fieldErrors: Record<string, string> };
  sourceError?: string;
  sourceFieldErrors?: Record<string, string>;
  sourceSubmitted?: FreestyleSourceLinkInput;
  modifierError?: string;
  modifierFieldErrors?: Record<string, string>;
  modifierSubmitted?: FreestyleModifierLinkInput;
}

interface CurationEditDbRow {
  slug: string;
  canonical_name: string;
  adds: string | null;
  notation: string | null;
  operational_notation: string | null;
  trick_family: string | null;
  base_trick: string | null;
  category: string | null;
  is_active: number;
  sort_order: number;
  review_status: string;
  description: string | null;
  short_description: string | null;
  execution_summary: string | null;
  learning_notes: string | null;
  prerequisite_notes: string | null;
  pronunciation: string | null;
  operational_notation_source: string | null;
  about_derivatives: string | null;
  about_naming_note: string | null;
  reverse_pair_base: string | null;
  family_override: string | null;
  trick_kind: string | null;
  review_aspect: string | null;
  terminal_cohort: string | null;
  terminal_cohort_position: number | null;
  add_derivation: string | null;
  formula_operator: string | null;
  expanded_notation: string | null;
  movement_notation_subtitle: string | null;
  execution_notation_subtitle: string | null;
}
interface AliasDbRow {
  alias_slug: string;
  alias_text: string;
  alias_type: string;
  alias_display: number;
  /** Where the evidence for this alias came from, or null for a curator's own assertion. */
  source_id: string | null;
  /** What that source says the alias is. Provenance, never a publication judgement. */
  provenance_note: string | null;
  /** Why the display state diverges from the class, when it does. */
  display_reason: string | null;
  /** Who owns the row and may rewrite it. Independent of where its evidence came from. */
  alias_origin_producer: string;
}
interface FullAliasDbRow extends AliasDbRow { trick_slug: string; }
interface SourceLinkDbRow {
  source_id: string;
  source_label: string;
  source_type: string;
  source_url: string | null;
  external_url: string | null;
  asserted_adds: number | null;
}
interface SourceLinkKeyDbRow {
  trick_slug: string;
  source_id: string;
  external_url: string | null;
  external_ref: string | null;
  asserted_adds: number | null;
  asserted_notation: string | null;
  asserted_category: string | null;
  notes: string | null;
}
interface SourceRegistryRow { id: string; source_label: string; }
interface ModifierLinkDbRow {
  modifier_slug: string;
  modifier_name: string;
  modifier_type: string;
  add_bonus: number;
  apply_order: number;
}
interface ModifierRegistryRow { slug: string; modifier_name: string; modifier_type: string; }
interface ModifierLinkKeyDbRow { trick_slug: string; modifier_slug: string; apply_order: number; }

// The category set is broad and has no schema CHECK, so the allowed values are
// read from the data rather than hardcoded (the data carries values beyond the
// schema comment's examples, and some rows carry none).
function allowedCategories(): string[] {
  return (freestyleTricks.listDistinctCategories.all() as { category: string }[]).map((r) => r.category);
}

// Categories that say a row stands for a modifier or operator rather than a trick.
// The public pages drop such a row, so publishing a trick never files one there.
const NON_TRICK_CATEGORIES: ReadonlySet<string> = new Set(['modifier', 'operator']);

function publishableCategories(): string[] {
  return allowedCategories().filter((c) => !NON_TRICK_CATEGORIES.has(c));
}

// An unchecked checkbox submits nothing, so absence is the hidden state.
function aliasDisplayFrom(submitted: string | undefined): 0 | 1 {
  return submitted === 'on' || submitted === '1' ? 1 : 0;
}

// A modifier's or operator's slug is its own page's address, so no alias takes it.
function isModifierOrOperatorSlug(slug: string): boolean {
  return freestyleTrickModifiers.getBySlug.get(slug) !== undefined || findOperator(slug) !== null;
}

const REVIEW_STATUS_LABELS: Record<string, string> = {
  curated: 'Curated',
  expert_reviewed: 'Expert reviewed',
  pending: 'Pending',
};
const REVIEW_STATUS_VALUES = ['curated', 'expert_reviewed', 'pending'];

// The review statuses the admin surface manages. Deliberately the same three the
// browse filter offers; the schema's fourth value is not part of this surface.
const EDITABLE_REVIEW_STATUSES = REVIEW_STATUS_VALUES;

// What a row is when it is not a trick the browse lists. An empty choice stores
// NULL, which is a trick. The schema CHECK holds the same set.
const TRICK_KIND_LABELS: Record<string, string> = {
  '':               'Trick',
  modifier:         'Modifier',
  operator:         'Operator',
  surface:          'Surface',
  'pending-review': 'Pending review',
};
const TRICK_KIND_VALUES = ['modifier', 'operator', 'surface', 'pending-review'];

// The aspect of a trick's definition still under review. An empty choice stores
// NULL, a settled definition with no notice on the page. The schema CHECK holds
// the same set; the trick page's notice wording is shaped in the page service.
const REVIEW_ASPECT_LABELS: Record<string, string> = {
  '':         'Settled',
  add:        'ADD accounting',
  identity:   'Canonical identity',
  positional: 'Positional interpretation',
  notation:   'Exact notation',
};
const REVIEW_ASPECT_VALUES = ['add', 'identity', 'positional', 'notation'];

const CANONICAL_NAME_MAX = 200;
// Upper bound on each editorial prose field, a safety cap against oversized
// payloads rather than an editorial length rule; the longest field (learning
// notes) comfortably fits.
const PROSE_MAX = 4000;

// The alias classes the column stores, offered whole by the alias forms. No CHECK
// constrains the column, so the admin surface is the enforcement point, and a
// curator who cannot name a row's real class cannot classify it correctly.
const ALIAS_TYPE_LABELS: Record<string, string> = {
  common:     'Common (community nickname)',
  historical: 'Historical (superseded name)',
  technical:  'Technical (abbreviation or spelling variant)',
  structural: 'Structural (decomposition used as a name)',
  positional: 'Positional (same-side or opposite-side marker)',
  typo:       'Typo (misspelling)',
  suppressed: 'Suppressed',
  ambiguous:  'Ambiguous',
};
const ALIAS_TYPES = Object.keys(ALIAS_TYPE_LABELS);

// The classes a reader sees by default: a community name and a genuine
// structural name of the same movement. Every other class resolves in search but
// is never shown. Public "Also called" display follows the class: an alias's type
// decides its display state when it is created, and a curator changes that state
// only as a deliberate exception (a structural name held hidden pending a ruling).
const SHOWN_ALIAS_TYPES = ['common', 'structural'];
// The single definition of what a class implies about publication. Both the add
// and the edit path read it, and the curated-override loader carries the same
// rule in Python because the two cannot share an implementation; a test pins the
// two definitions equivalent rather than a configuration layer existing to hold
// one line.
const displayDefaultForAliasType = (aliasType: string): number =>
  (SHOWN_ALIAS_TYPES.includes(aliasType) ? 1 : 0);
/** Shortest reason that can carry a judgement rather than a keystroke. */
const ALIAS_REASON_MIN = 12;
const ALIAS_REASON_MAX = 500;
/** Room for what a source says an alias is, without room for an essay. */
const ALIAS_PROVENANCE_NOTE_MAX = 500;

/**
 * Why this display name may not be stored under this slug, or null when it may.
 *
 * The same three tests the content pipeline's naming gate applies, in the same
 * order, so a name accepted here is one the pipeline will accept on its next
 * run. A name is fine when the curator has approved it verbatim for this slug;
 * otherwise it must carry no underscore, its hyphens must sit only inside the
 * approved compound adjectives, and folding it must reproduce the slug.
 *
 * The slug is never rewritten to follow the name. It is the primary key every
 * identifier surface derives from, so the name follows it, not the reverse.
 */
function displayNameViolation(slug: string, name: string): string | null {
  if (DISPLAY_NAME_ROW_EXCEPTIONS.get(slug) === name) return null;
  if (name.includes('_')) {
    return 'Display name carries an underscore. Write the readable name; the slug keeps the underscores.';
  }
  const withoutApprovedHyphens = GENUINE_HYPHEN_TOKENS.reduce(
    (acc, token) => acc.replace(new RegExp(`\\b${token}\\b`, 'gi'), ''),
    name,
  );
  if (withoutApprovedHyphens.includes('-')) {
    return 'Display name carries a hyphen used as a separator. Only genuine compound adjectives keep one.';
  }
  if (trickNameToSlug(name) !== slug) {
    return `Display name does not fold back to the slug "${slug}". Rename it so it does.`;
  }
  return null;
}
const ALIAS_TEXT_MAX = 200;
const ALIAS_TEXT_TOO_LONG = `Alias text must be ${ALIAS_TEXT_MAX} characters or fewer.`;

// Pre-go-live guardrail, parallel to the curated-media one. It fires only where a
// curator write touches the committed pre-go-live source of truth in a developer
// checkout (where the curated-authoring adapter declares writesAuthoringFiles:
// on in dev and the integration-test fixture, off in staging and production).
// There, a seeded
// test persona must never author freestyle dictionary content; real maintainer
// accounts carry ordinary member ids and pass. In staging and production this is
// a no-op, so any admin may curate. The admin remains the audit actor of record.
/** True when this actor's removal of this alias from this trick is the last act
 *  on the alias. The alias slug alone does not name the trick, so the audit row's
 *  trick must match too. */
function ownAliasRemovalStands(trickSlug: string, aliasSlug: string, actorMemberId: string): boolean {
  const own = findStandingOwnAct(
    actorMemberId, 'freestyle.trick_alias.deleted', 'freestyle.trick_alias.created',
    'freestyle_trick_alias', aliasSlug,
  );
  if (!own) return false;
  return (JSON.parse(own.metadata_json) as { trickSlug?: string }).trickSlug === trickSlug;
}

function saveAlias(aliasSlug: string, trickSlug: string, record: SaveItemBody | null): () => CuratedSaveReceipt {
  return () => getCuratedAuthoringAdapter().saveItem('aliases', aliasSlug, {
    alias_slug: aliasSlug, trick_slug: trickSlug, ...(record ?? { removed: true }),
  });
}

function saveSourceLink(trickSlug: string, sourceId: string, record: SaveItemBody | null): () => CuratedSaveReceipt {
  return () => getCuratedAuthoringAdapter().saveItem('source_links', `${trickSlug}__${sourceId}`, {
    trick_slug: trickSlug, source_id: sourceId, ...(record ?? { removed: true }),
  });
}

function saveModifierLink(trickSlug: string, modifierSlug: string, applyOrder: number, removed: boolean): () => CuratedSaveReceipt {
  return () => getCuratedAuthoringAdapter().saveItem('modifier_links', `${trickSlug}__${modifierSlug}__${applyOrder}`, {
    trick_slug: trickSlug, modifier_slug: modifierSlug, apply_order: applyOrder, ...(removed ? { removed: true } : {}),
  });
}

function assertActorMayCurateFreestyle(actorMemberId: string): void {
  if (getCuratedAuthoringAdapter().writesAuthoringFiles && isSeededTestPersonaMemberId(actorMemberId)) {
    throw new ForbiddenError(
      'Freestyle dictionary content cannot be edited by a test persona in a pre-go-live developer checkout.',
    );
  }
}

// ── The notation-authoring backlog ─────────────────────────────────────────

interface NotationBacklogDbRow {
  candidate_id: string;
  submitted_name: string;
  normalized_name: string;
  ev_state: string;
  evidence_state: string;
  object_type: string;
  blocker_id: string;
  blocker_subtype: string;
  owner: string;
  source: string;
  confidence: string;
  matched_existing_object: string;
  match_type: string;
  proposed_formula: string;
  residual_home: string;
  note: string;
  published_trick_slug: string | null;
}

export interface FreestyleNotationBacklogRow {
  candidateId: string;
  submittedName: string;
  normalizedName: string;
  evidenceLabel: string;
  rulingLabel: string;
  objectType: string;
  blockerId: string;
  blockerTitle: string;
  blockerSubtype: string;
  owner: string;
  source: string;
  confidence: string;
  matchedObject: string;
  matchType: string;
  proposedFormula: string;
  residualHome: string;
  note: string;
  trickSlug: string;
  hasTrickRow: boolean;
  trickHref: string;
  authorHref: string;
}

export interface FreestyleNotationBacklogGroup {
  blockerId: string;
  blockerTitle: string;
  count: number;
  rows: FreestyleNotationBacklogRow[];
}

export interface FreestyleNotationBacklogContent {
  groups: FreestyleNotationBacklogGroup[];
  totalCount: number;
  hasRows: boolean;
  draftsHref: string;
  draftCount: number;
}

// ── Authoring one ruling's notation ────────────────────────────────────────

interface AuthoringDbRow extends NotationBacklogDbRow {
  final_disposition: string;
  version: number;
  authored_notation: string | null;
  notation_evidence_basis: string | null;
  notation_derivation_method: string | null;
  notation_convention_id: string | null;
  notation_provenance_note: string | null;
  notation_authored_at: string | null;
  notation_authored_by: string | null;
}

export interface FreestyleNotationAuthoringInput {
  notation?: string;
  evidenceBasis?: string;
  derivationMethod?: string;
  conventionId?: string;
  provenanceNote?: string;
}

export interface FreestyleNotationAuthoringContent {
  candidateId: string;
  submittedName: string;
  /** What the ruling already settled, so the curator is not asked to restate it. */
  settled: FreestyleNotationBacklogRow;
  /** The form's current values: the saved draft, or what was just submitted. */
  fields: {
    notation: string;
    evidenceBasis: string;
    derivationMethod: string;
    conventionId: string;
    provenanceNote: string;
  };
  basisOptions: FilterOption[];
  methodOptions: FilterOption[];
  conventionOptions: FilterOption[];
  basisHelp: ProvenanceOption[];
  methodHelp: ProvenanceOption[];
  conventionSummaries: NotationConvention[];
  /** Information, not a gate: the difficulty this notation will have to match is
   *  asserted when the canonical trick is created, and does not exist yet. */
  scoringBracketCount: number;
  bracketCountLine: string;
  isAuthored: boolean;
  authoredAt: string;
  authoredBy: string;
  saveHref: string;
  backlogHref: string;
  /** Messages for the banner, the way every other admin form on this surface
   *  reports a refusal; `fieldErrors` carries the same messages keyed by field
   *  name, for the page to show each beside its own input. */
  errorList: string[];
  hasErrors: boolean;
  fieldErrors: Record<string, string>;
  saved: boolean;
  /** Why this ruling's notation can no longer be authored, or empty when it can. */
  refusal: string;
  authorable: boolean;
}

export interface FreestyleNotationDraftRow {
  candidateId: string;
  submittedName: string;
  notation: string;
  scoringBracketCount: number;
  basisLabel: string;
  methodLabel: string;
  conventionTitle: string;
  provenanceNote: string;
  authoredAt: string;
  authoredBy: string;
  blockerId: string;
  owner: string;
  authorHref: string;
  publishHref: string;
  publishable: boolean;
}

export interface FreestyleNotationDraftsContent {
  rows: FreestyleNotationDraftRow[];
  totalCount: number;
  hasRows: boolean;
  backlogHref: string;
}

// ── Publishing an authored draft as a canonical trick ──────────────────────

/** Only what a curator decides at publication. Everything the draft already
 *  settled (the movement, what it rests on, how it was produced) is carried from
 *  the ruling and never re-entered here, so the two can never disagree. */
export interface FreestyleTrickPublicationInput {
  canonicalName?: string;
  adds?: string;
  baseTrick?: string;
  category?: string;
  familyOverride?: string;
  description?: string;
  /** Pipe-separated display texts; each becomes one alias row. */
  aliases?: string;
  sourceId?: string;
  sourceUrl?: string;
  sourceAssertedNotation?: string;
  /** Pipe-separated registry modifier slugs, in the order they apply. */
  modifierLinks?: string;
}

export interface FreestyleTrickPublicationContent {
  candidateId: string;
  submittedName: string;
  /** What the ruling settled, shown so the curator is not asked to restate it. */
  settled: FreestyleNotationBacklogRow;
  /** Carried from the draft: displayed, never re-entered. */
  notation: string;
  scoringBracketCount: number;
  evidenceBasisLabel: string;
  derivationLabel: string;
  conventionTitle: string;
  provenanceNote: string;
  fields: {
    canonicalName: string;
    adds: string;
    baseTrick: string;
    category: string;
    familyOverride: string;
    description: string;
    aliases: string;
    sourceId: string;
    sourceUrl: string;
    sourceAssertedNotation: string;
    modifierLinks: string;
  };
  categoryOptions: FilterOption[];
  sourceOptions: FilterOption[];
  /** Whether the notation's own evidence basis obliges a source link, and
   *  whether that link must record what the source itself wrote. */
  sourceRequired: boolean;
  assertedNotationRequired: boolean;
  /** Why this ruling cannot be published, empty when it can. */
  refusal: string;
  publishable: boolean;
  publishHref: string;
  draftsHref: string;
  errorList: string[];
  hasErrors: boolean;
  /** The same messages keyed by field name, each shown beside its own input. */
  fieldErrors: Record<string, string>;
}

// Readable words for the two ledger vocabularies this queue displays. A curator
// reading a work queue should not have to translate the record's own shorthand,
// and an unmapped value falls through as itself rather than being hidden.
const EVIDENCE_STATE_LABELS: Record<string, string> = {
  'compositional-name-only': 'Name only, composition understood',
  'partial-structure':       'Partial structure',
  'folk-name-only':          'Folk name only',
  'contradictory':           'Contradictory evidence',
  'none':                    'No evidence recorded',
  'not-applicable':          'Not applicable',
};

const EV_STATE_LABELS: Record<string, string> = {
  authoring:           'Awaiting authoring',
  parser:              'Parser-held',
  doctrine:            'Doctrine-held',
  undefined_operator:  'Undefined operator',
  deferred:            'Deferred',
};

// The curator decision groups by the id each ruling carries, so the queue says
// what released a name rather than only which code gated it. Titles come from
// the generated corpus module, which is the single home for the group registry;
// a group with no entry shows its id alone rather than an invented title.
const DECISION_GROUP_TITLES: Record<string, string> = Object.fromEntries(
  EMERGING_DECISION_GROUPS.map((g) => [g.id, g.title]),
);

// An execution notation is a line, not an essay: the longest in the corpus is well
// under this, and the cap is here to reject a pasted document rather than to
// shape authoring.
const NOTATION_MAX = 500;

/** One ruling's settled facts, shaped the same way wherever they are shown: in
 *  the queue, and beside the notation field on the authoring form. */
function shapeBacklogRow(r: NotationBacklogDbRow): FreestyleNotationBacklogRow {
  return {
    candidateId:     r.candidate_id,
    submittedName:   r.submitted_name,
    normalizedName:  r.normalized_name,
    evidenceLabel:   EVIDENCE_STATE_LABELS[r.evidence_state] ?? r.evidence_state,
    rulingLabel:     EV_STATE_LABELS[r.ev_state] ?? r.ev_state,
    objectType:      r.object_type,
    blockerId:       r.blocker_id,
    blockerTitle:    DECISION_GROUP_TITLES[r.blocker_id] ?? '',
    blockerSubtype:  r.blocker_subtype,
    owner:           r.owner,
    source:          r.source,
    confidence:      r.confidence,
    matchedObject:   r.matched_existing_object,
    matchType:       r.match_type,
    proposedFormula: r.proposed_formula,
    residualHome:    r.residual_home,
    note:            r.note,
    trickSlug:       r.published_trick_slug ?? '',
    hasTrickRow:     r.published_trick_slug !== null,
    trickHref:       r.published_trick_slug ? `/admin/freestyle/tricks/${r.published_trick_slug}/edit` : '',
    authorHref:      `/admin/freestyle/notation-backlog/${r.candidate_id}/author`,
  };
}

// ── Publication and the adjudication record ────────────────────────────────
//
// A trick held out of the dictionary with is_active = 0 and review_status
// 'pending' is a candidate: the observational surface lists exactly that set and
// joins each one's ruling to it. Leaving that set IS publication, so a save that
// takes a row out of it is the moment the name stops being a candidate.
//
// Where the name carries a ruling, publication resolves it: the ruling records
// that the name became canonical and which trick row it resolved to. The ruling
// itself stays. It is the record of how the name was decided, and deleting it on
// publication would destroy exactly the history the migration off the committed
// ledger existed to keep.

/** True when this save takes the row out of the held-out candidate set. */
function publicationCrossed(
  current: { is_active: number; review_status: string },
  next: { isActive: number; reviewStatus: string },
): boolean {
  const wasCandidate = current.is_active === 0 && current.review_status === 'pending';
  const isCandidate  = next.isActive === 0 && next.reviewStatus === 'pending';
  return wasCandidate && !isCandidate;
}

/** The ledger's comparison key: alphanumerics of the name, lowercased. */
function adjudicationNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Why a ruling's notation can no longer be authored, or null when it can. A
 *  resolved ruling is history: its published trick carries its own copy of the
 *  notation, so rewriting the ruling's draft would let the two drift apart, and a
 *  resolved ruling is on neither the backlog nor the drafts list, so nobody would
 *  see the drift. Held and non-trick rulings stay authorable, because publication
 *  refuses them and a draft on them loses nothing. */
function authoringRefusal(row: AuthoringDbRow): string | null {
  if (row.final_disposition !== 'C') {
    return 'This ruling is already resolved, so its notation can no longer be changed here.';
  }
  return null;
}

// ── Publishing a draft as a canonical trick ────────────────────────────────

/** Why this ruling cannot be published, or null when it can.
 *
 *  Read entirely from the durable adjudication fields; there is no workflow
 *  state and this gate does not add one. Each clause refuses a different way of
 *  publishing something nobody decided:
 *
 *  - A resolved ruling has already been published or archived.
 *  - A ruling with no authored movement has nothing to publish.
 *  - A set-operator or an observational name is not a trick.
 *  - A doctrine or undefined-operator state is an identity hold, whether or not
 *    a question id is attached to it.
 *  - A question id always names an OPEN doctrine question, because the content
 *    build refuses a row citing a closed one. Publishing would settle the name
 *    by action rather than by ruling.
 *  - A source-recovery hold means nobody has established where the name came
 *    from. A movement being supported says nothing about whether the name is
 *    attested, and publishing would answer that by side effect. */
function publicationRefusal(row: AuthoringDbRow): string | null {
  if (row.final_disposition !== 'C') {
    return 'This ruling is already resolved, so there is nothing left to publish.';
  }
  if (!row.authored_notation) {
    return 'Author the execution notation before publishing.';
  }
  if (row.object_type !== 'complete-trick') {
    return `This ruling is about a ${row.object_type}, which is not a trick.`;
  }
  if (row.ev_state === 'doctrine' || row.ev_state === 'undefined_operator') {
    return 'This name is held on an identity question, so it cannot be published yet.';
  }
  if (row.blocker_id.startsWith('Q')) {
    return `This name is held on the open doctrine question ${row.blocker_id}, `
         + 'so publishing it would settle the question by action rather than by ruling.';
  }
  if (row.blocker_id === 'source-recovery') {
    return 'This name is held pending recovery of its source, so its attestation is '
         + 'not established. An execution notation does not settle that.';
  }
  return null;
}

// The two evidence bases that claim an outside source: one says the source wrote
// a notation, the other says it wrote prose. Both oblige the published trick to
// link to the source it rests on. Footage, testimony and platform structure rest
// on no registered source, and a link is never invented to make one look sourced.
const NOTATION_BASES_NEEDING_SOURCE = new Set(['source-notation', 'source-prose']);

/** The citation line a reader sees beneath the notation, written from the same
 *  claims the structured columns carry: what the notation rests on, what was
 *  done to produce it, the convention where one governed it, and the curator's
 *  own note when the ruling carried one. Readers get a sentence; an audit gets
 *  the fields. */
function publicationCitationLine(row: AuthoringDbRow): string {
  const basis  = notationBasisLabel(row.notation_evidence_basis ?? '');
  const method = notationMethodLabel(row.notation_derivation_method ?? '');
  const parts = [`${basis}, ${method.toLowerCase()}`];
  if (row.notation_convention_id) {
    parts.push(`under the ${notationConventionTitle(row.notation_convention_id).toLowerCase()}`);
  }
  const line = `Notation: ${parts.join(', ')}.`;
  return row.notation_provenance_note ? `${line} ${row.notation_provenance_note}` : line;
}

/**
 * Resolve the published name's ruling, inside the caller's transaction.
 *
 * Three cases, and the quiet one is the common one:
 *
 *  - No ruling for this name. Most canonical tricks were never adjudicated, so
 *    this is ordinary and silent. Warning here would train a curator to ignore
 *    the warning that matters.
 *  - A ruling bound to this trick, or bound to nothing and matching the name.
 *    Resolved, and the link recorded where it was absent.
 *  - A ruling for this name bound to a DIFFERENT trick row. Two records disagree
 *    about which trick the name is, and publishing through that would write the
 *    contradiction into the record where nobody is looking. Refused, the way
 *    this service already refuses an alias that collides with a canonical slug.
 *
 * Returns the resolved ruling's id and what each changed column was and became,
 * for the caller's audit entry, or null when there was nothing to resolve.
 */
function resolveAdjudicationOnPublication(
  slug: string,
  canonicalName: string,
  actorMemberId: string,
  // The funnel knows exactly which ruling it is publishing, so it names it
  // rather than letting the lookup find one: a curator may publish under a
  // display name that no longer matches the corpus spelling the ruling was filed
  // under, and matching by name would then resolve nothing.
  knownCandidateId?: string,
): { candidateId: string; changes: AuditChangeSet } | null {
  const ruling = rulingForPublication(slug, canonicalName, knownCandidateId);
  if (!ruling) return null;
  const candidateId = ruling.candidate_id;
  const stored = () => freestyleEvAdjudications.getForAuthoring.get(candidateId) as Record<string, unknown>;
  const before = stored();
  freestyleEvAdjudications.resolveOnPublication.run(slug, slug, actorMemberId, candidateId);
  const resolvedColumns = [
    'ev_state', 'hold_kind', 'match_type', 'final_disposition', 'matched_existing_object', 'published_trick_slug',
  ];
  return { candidateId, changes: auditChangesBetween(before, stored(), resolvedColumns).forAudit() };
}

/** The save-file write for a publication's ruling, the columns the statement above sets. */
function saveRulingResolution(slug: string, candidateId: string): () => CuratedSaveReceipt {
  return () => getCuratedAuthoringAdapter().saveRulingFields(candidateId, {
    ev_state: 'canonical',
    hold_kind: 'canonical',
    match_type: 'promoted-canonical',
    final_disposition: 'A',
    matched_existing_object: slug,
    published_trick_slug: slug,
  });
}

const DEACTIVATION_REFUSED = 'This trick cannot be made inactive while these depend on it:';

function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

// What needs this trick to stay active, one entry per kind that has any. Source
// links, audit rows, resolved rulings, records history and saved gallery criteria
// are absent on purpose: they stay valid after a trick is retired.
function blockingReferences(slug: string): FreestyleBlockingReference[] {
  type TrickRef = { slug: string; canonical_name: string };
  const toLinks = (rows: TrickRef[]) => rows.map((r) => ({
    name: r.canonical_name,
    editHref: `/admin/freestyle/tricks/${r.slug}/edit`,
  }));

  const aliases = freestyleTrickAliases.listForCuration.all(slug).length;
  const modifierLinks = freestyleTrickModifiers.listLinksByTrickSlug.all(slug).length;
  const media = (freestyleTricks.countLiveMediaWithTag.get(`#${slug}`) as { n: number }).n;
  const family = freestyleTricks.listOtherFamilyMembers.all(slug, slug) as TrickRef[];
  const built = freestyleTricks.listOtherActiveOnBase.all(slug, slug) as TrickRef[];
  const rulings = (freestyleEvAdjudications.countOpenByTrickSlug.get(slug) as { n: number }).n;

  const references: FreestyleBlockingReference[] = [];
  if (aliases > 0) {
    references.push({ label: counted(aliases, 'alias', 'aliases'), resolveHref: '#trick-aliases', tricks: [] });
  }
  if (modifierLinks > 0) {
    references.push({ label: counted(modifierLinks, 'modifier link', 'modifier links'), resolveHref: '#trick-modifier-links', tricks: [] });
  }
  if (media > 0) {
    references.push({ label: `${counted(media, 'clip', 'clips')} tagged #${slug}`, resolveHref: `/media/browse?context=${slug}`, tricks: [] });
  }
  if (family.length > 0) {
    references.push({ label: `${counted(family.length, 'trick', 'tricks')} in this family`, resolveHref: null, tricks: toLinks(family) });
  }
  if (built.length > 0) {
    references.push({ label: `${counted(built.length, 'active trick', 'active tricks')} using this as base`, resolveHref: null, tricks: toLinks(built) });
  }
  if (rulings > 0) {
    references.push({ label: counted(rulings, 'open Emerging Vocabulary ruling', 'open Emerging Vocabulary rulings'), resolveHref: '/admin/freestyle/emerging-vocabulary', tricks: [] });
  }
  return references;
}

function rulingForPublication(
  slug: string,
  canonicalName: string,
  knownCandidateId?: string,
): FreestyleEvAdjudicationRow | null {
  const byId = knownCandidateId
    ? (freestyleEvAdjudications.getForAuthoring.get(knownCandidateId) as
        FreestyleEvAdjudicationRow | undefined)
    : undefined;
  const linked = byId
    ?? (freestyleEvAdjudications.getByTrickSlug.get(slug) as FreestyleEvAdjudicationRow | undefined);
  const byName = linked
    ?? (freestyleEvAdjudications.getByNormalizedName.get(adjudicationNameKey(canonicalName)) as
      FreestyleEvAdjudicationRow | undefined);
  if (!byName) return null;

  if (byName.published_trick_slug !== null && byName.published_trick_slug !== slug) {
    throw new ValidationError(
      `The ruling for "${byName.submitted_name}" is recorded against `
      + `"${byName.published_trick_slug}", so publishing it as "${slug}" would make two `
      + 'records disagree about which trick this name is. Resolve the ruling first.',
      { fieldErrors: { isActive: 'This name is already ruled to be a different trick.' } },
    );
  }

  return byName;
}

const SOURCE_ID_MAX = 100;
const SOURCE_LABEL_MAX = 200;
const SOURCE_URL_MAX = 500;
const SOURCE_NOTES_MAX = PROSE_MAX;
const SOURCE_TYPES = ['curated', 'scraped', 'expert', 'imported'];

// A curator-supplied source id is a permanent primary key referenced by the
// trick-to-source links, so it can never be renamed through this surface and its
// shape is constrained: lowercase letters, digits, hyphen, and underscore,
// beginning and ending with a letter or digit.
const SOURCE_ID_PATTERN = /^[a-z0-9]([a-z0-9_-]*[a-z0-9])?$/;
// The retrieval timestamp matches the ISO-8601 UTC form the existing source rows
// carry, for example 2026-04-20T00:00:00.000Z.
const SOURCE_RETRIEVED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface SourceCurationDbRow {
  id: string;
  source_type: string;
  source_label: string;
  source_url: string | null;
  retrieved_at: string;
  notes: string | null;
}

export interface FreestyleSourceInput {
  id?: string;
  sourceType?: string;
  sourceLabel?: string;
  sourceUrl?: string;
  retrievedAt?: string;
  notes?: string;
}

export interface FreestyleSourceRegistryRow {
  id: string;
  sourceType: string;
  sourceLabel: string;
  sourceUrl: string;
  retrievedAt: string;
  notes: string;
}

export interface FreestyleSourceRegistryContent {
  rows: FreestyleSourceRegistryRow[];
  totalCount: number;
  hasRows: boolean;
  typeOptions: FilterOption[];
  // The form's submitted values on a re-render (so a rejected create preserves
  // what the curator typed), any inline error, and the retrieval-timestamp field
  // value: the submitted value when re-rendering, otherwise a current-timestamp
  // prefill the curator confirms or edits before submitting.
  submitted: FreestyleSourceInput;
  retrievedAtValue: string;
  error?: string;
  /** A refused field's message keyed by its name, shown beside its input. */
  fieldErrors: Record<string, string>;
  /** The result of the action that just returned here (a create), or null. */
  outcome: OutcomeNoticeView | null;
}

export const freestyleCurationService = {
  getBrowsePage(filter: FreestyleBrowseFilterInput = {}): PageViewModel<FreestyleBrowseContent> {
    const query = (filter.query ?? '').trim();
    const activeFilter = filter.active === 'active' || filter.active === 'inactive' ? filter.active : '';
    const reviewFilter = REVIEW_STATUS_VALUES.includes(filter.reviewStatus ?? '') ? (filter.reviewStatus as string) : '';

    const needle = query.toLowerCase();
    const all = freestyleTricks.listForCuration.all() as CurationTrickDbRow[];

    const rows: FreestyleBrowseRow[] = all
      .filter((r) => {
        if (needle && !(r.canonical_name.toLowerCase().includes(needle) || r.slug.toLowerCase().includes(needle))) {
          return false;
        }
        if (activeFilter === 'active' && r.is_active !== 1) return false;
        if (activeFilter === 'inactive' && r.is_active !== 0) return false;
        if (reviewFilter && r.review_status !== reviewFilter) return false;
        return true;
      })
      .map((r) => ({
        slug: r.slug,
        displayName: r.canonical_name,
        adds: r.adds ?? '',
        family: r.trick_family ?? '',
        isActive: r.is_active === 1,
        activeLabel: r.is_active === 1 ? 'Active' : 'Inactive',
        reviewStatusLabel: REVIEW_STATUS_LABELS[r.review_status] ?? r.review_status,
        editHref: `/admin/freestyle/tricks/${r.slug}/edit`,
      }));

    const activeOptions: FilterOption[] = [
      { value: '',         label: 'Any Active State', selected: activeFilter === '' },
      { value: 'active',   label: 'Active',           selected: activeFilter === 'active' },
      { value: 'inactive', label: 'Inactive',         selected: activeFilter === 'inactive' },
    ];
    const reviewStatusOptions: FilterOption[] = [
      { value: '', label: 'Any Review Status', selected: reviewFilter === '' },
      ...REVIEW_STATUS_VALUES.map((v) => ({ value: v, label: REVIEW_STATUS_LABELS[v], selected: reviewFilter === v })),
    ];

    return {
      seo:  { title: 'Freestyle Content' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_browse', title: 'Freestyle Content',
        instructions: {
          what: 'Lists every trick in the dictionary, including the inactive and unreviewed ones the public pages hide.',
          how: 'Search by name or address, filter by active or review status, then open a trick to edit it.',
        },
      },
      content: {
        rows,
        totalCount: rows.length,
        filters: {
          query,
          activeOptions,
          reviewStatusOptions,
          isFiltered: query !== '' || activeFilter !== '' || reviewFilter !== '',
        },
        hasRows: rows.length > 0,
      },
    };
  },

  // The notation-authoring backlog: the rulings whose identity and difficulty
  // are settled and whose movement is not. Read-only, and read from the
  // adjudication table rather than the generated corpus module, because the
  // table is what a curator will author into and a queue read from the
  // projection would lag whatever was just written.
  //
  // Each row carries what is already settled about the name, so a curator
  // authoring notation is not asked to re-establish facts the funnel has:
  // what the ruling decided, what evidence it rests on, what released it, who
  // owns it, where the difficulty derivation came from, and the trick row if
  // one already exists. Aliases and folk names still live in the corpus module
  // and join later, with the authoring form that needs them.
  getNotationBacklogPage(): PageViewModel<FreestyleNotationBacklogContent> {
    const rows = freestyleEvAdjudications.listNotationBacklog.all() as NotationBacklogDbRow[];

    // A candidate that already has a held-out trick row links to it; one that
    // exists only as a ruling has nothing to link to yet, which is the ordinary
    // case in this queue.
    const shaped: FreestyleNotationBacklogRow[] = rows.map(shapeBacklogRow);

    // Grouped by what released each name, because a curator works a decision
    // group at a time: one answer settles a whole cluster.
    const byBlocker = new Map<string, FreestyleNotationBacklogRow[]>();
    for (const row of shaped) {
      const list = byBlocker.get(row.blockerId) ?? [];
      list.push(row);
      byBlocker.set(row.blockerId, list);
    }
    const groups: FreestyleNotationBacklogGroup[] = [...byBlocker.entries()].map(([id, list]) => ({
      blockerId:    id,
      blockerTitle: DECISION_GROUP_TITLES[id] ?? '',
      count:        list.length,
      rows:         list,
    }));

    const drafts = freestyleEvAdjudications.listAuthoredDrafts.all() as { candidate_id: string }[];

    return {
      seo:  { title: 'Notation Authoring Backlog' },
      page: {
        sectionKey: 'admin',
        pageKey:    'admin_freestyle_notation_backlog',
        title:      'Notation Authoring Backlog',
        instructions: {
          what: 'Lists rulings whose identity and difficulty are settled and whose execution notation is not yet written.',
          why: 'Each needs a notation before it can become a trick in the dictionary.',
          how: 'Open a ruling to write its notation.',
        },
      },
      content: {
        groups,
        totalCount: shaped.length,
        hasRows:    shaped.length > 0,
        draftsHref: '/admin/freestyle/notation-drafts',
        draftCount: drafts.length,
      },
    };
  },

  // The authoring form for one ruling. Shows what the ruling already settled
  // beside the notation field, so a curator authoring a movement is not asked to
  // re-establish the identity, the evidence or the decision that released it.
  // Returns null for an unknown id (the controller maps null to 404).
  getNotationAuthoringPage(
    candidateId: string,
    opts: { submitted?: FreestyleNotationAuthoringInput; fieldErrors?: Record<string, string>; saved?: boolean } = {},
  ): PageViewModel<FreestyleNotationAuthoringContent> | null {
    const row = freestyleEvAdjudications.getForAuthoring.get(candidateId) as AuthoringDbRow | undefined;
    if (!row) return null;

    const sub = opts.submitted;
    const fields = {
      notation:         sub ? (sub.notation ?? '') : (row.authored_notation ?? ''),
      evidenceBasis:    sub ? (sub.evidenceBasis ?? '') : (row.notation_evidence_basis ?? ''),
      derivationMethod: sub ? (sub.derivationMethod ?? '') : (row.notation_derivation_method ?? ''),
      conventionId:     sub ? (sub.conventionId ?? '') : (row.notation_convention_id ?? ''),
      provenanceNote:   sub ? (sub.provenanceNote ?? '') : (row.notation_provenance_note ?? ''),
    };

    const brackets = countScoringBrackets(fields.notation);
    const fieldErrors = opts.fieldErrors ?? {};

    return {
      seo:  { title: `Author Notation: ${row.submitted_name}` },
      page: {
        sectionKey: 'admin',
        pageKey:    'admin_freestyle_notation_authoring',
        title:      `Author notation: ${row.submitted_name}`,
        instructions: {
          what: 'Writes the execution notation for one ruling, with where it came from and what was done to produce it.',
          how: 'Fill in the notation and its provenance, then save the draft.',
          headsUp: [
            'Saving a draft does not create a trick.',
            'A ruling that is already resolved cannot be changed.',
            'Each save is recorded in the audit log.',
          ],
        },
      },
      content: {
        candidateId:   row.candidate_id,
        submittedName: row.submitted_name,
        settled:       shapeBacklogRow(row),
        fields,
        basisOptions: NOTATION_EVIDENCE_BASES.map((o) => ({
          value: o.value, label: o.label, selected: fields.evidenceBasis === o.value,
        })),
        methodOptions: NOTATION_DERIVATION_METHODS.map((o) => ({
          value: o.value, label: o.label, selected: fields.derivationMethod === o.value,
        })),
        conventionOptions: NOTATION_CONVENTIONS.map((c) => ({
          value: c.id, label: c.title, selected: fields.conventionId === c.id,
        })),
        basisHelp:           [...NOTATION_EVIDENCE_BASES],
        methodHelp:          [...NOTATION_DERIVATION_METHODS],
        conventionSummaries: [...NOTATION_CONVENTIONS],
        scoringBracketCount: brackets,
        // Said as information rather than as a verdict: the difficulty this count
        // will have to match is asserted when the canonical trick is created, so
        // there is nothing yet to check it against.
        bracketCountLine: brackets === 1
          ? 'This notation carries 1 scoring bracket.'
          : `This notation carries ${brackets} scoring brackets.`,
        isAuthored:  row.authored_notation !== null,
        authoredAt:  row.notation_authored_at ? formatUtcTimestamp(row.notation_authored_at) : '',
        authoredBy:  row.notation_authored_by ?? '',
        saveHref:    `/admin/freestyle/notation-backlog/${row.candidate_id}/author`,
        backlogHref: '/admin/freestyle/notation-backlog',
        errorList: Object.values(fieldErrors),
        hasErrors: Object.keys(fieldErrors).length > 0,
        fieldErrors,
        saved: opts.saved === true,
        refusal:    authoringRefusal(row) ?? '',
        authorable: authoringRefusal(row) === null,
      },
    };
  },

  // Save an authored notation and its provenance. Validates the shape of the
  // record only: that the two claims are answered from the vocabularies, that a
  // derivation names a registered convention and nothing else carries one, and
  // that the notation is present and within its cap. What makes a notation
  // publishable — the difficulty it must match, the collisions it must avoid, the
  // family it must inherit — is checked when the canonical trick is created,
  // because none of it can be checked against a record that does not exist yet.
  //
  // The previous notation and its provenance go into the audit entry. The ledger
  // is curation history rather than personal data, and a notation that was
  // replaced is exactly what an audit of this surface needs to be able to read.
  // A submit that matches the stored draft writes nothing.
  saveAuthoredNotation(
    candidateId: string,
    input: FreestyleNotationAuthoringInput,
    actorMemberId: string,
  ): CurationSaveResult {
    assertActorMayCurateFreestyle(actorMemberId);
    const current = freestyleEvAdjudications.getForAuthoring.get(candidateId) as AuthoringDbRow | undefined;
    if (!current) throw new NotFoundError(`No adjudication "${candidateId}"`);

    // Refused here rather than only on the form, so a direct post cannot rewrite
    // a resolved ruling's history.
    const refusal = authoringRefusal(current);
    if (refusal) throw new ValidationError(refusal, { fieldErrors: { authoring: refusal } });

    const fieldErrors: Record<string, string> = {};

    // Notation brackets are syntax, so the notation is cleaned without the markup
    // step that would take `<DEX>` for a tag.
    const cleanedNotation = cleanField(input.notation, 'notation', 'notation', fieldErrors);
    if (fieldErrors.notation) {
      // Already refused as unreadable.
    } else if (!hasVisibleCharacter(cleanedNotation)) {
      fieldErrors.notation = 'An execution notation is required.';
    } else if (cleanedNotation.length > NOTATION_MAX) {
      fieldErrors.notation = `Notation must be ${NOTATION_MAX} characters or fewer.`;
    }

    const evidenceBasis = (input.evidenceBasis ?? '').trim();
    if (!evidenceBasis) {
      fieldErrors.evidenceBasis = 'Say where the notation came from.';
    } else if (!isNotationEvidenceBasis(evidenceBasis)) {
      fieldErrors.evidenceBasis = 'Choose one of the listed answers.';
    }

    const derivationMethod = (input.derivationMethod ?? '').trim();
    if (!derivationMethod) {
      fieldErrors.derivationMethod = 'Say what was done to produce it.';
    } else if (!isNotationDerivationMethod(derivationMethod)) {
      fieldErrors.derivationMethod = 'Choose one of the listed answers.';
    }

    // The convention belongs to exactly one method. Typing a rule nobody ratified
    // is what the registry exists to prevent: a derivation that names an
    // unratified convention cannot later be excluded from corroborating it.
    const conventionId = (input.conventionId ?? '').trim();
    if (derivationMethod === CONVENTION_DERIVATION) {
      if (!conventionId) {
        fieldErrors.conventionId = 'Name the convention this was derived under.';
      } else if (!isNotationConvention(conventionId)) {
        fieldErrors.conventionId = 'Choose a ratified convention from the list.';
      }
    } else if (conventionId) {
      fieldErrors.conventionId = 'A convention belongs only to a derivation.';
    }

    const provenanceNote = cleanField(input.provenanceNote, 'multi_line', 'provenanceNote', fieldErrors);
    if (provenanceNote.length > PROSE_MAX) {
      fieldErrors.provenanceNote = `Provenance note must be ${PROSE_MAX} characters or fewer.`;
    }

    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Some fields need attention.', { fieldErrors });
    }

    const conventionForSave = derivationMethod === CONVENTION_DERIVATION ? conventionId : null;
    const notation = textToStore(input.notation, cleanedNotation, current.authored_notation, 'multi_line') ?? cleanedNotation;
    const noteForSave = textToStore(
      input.provenanceNote, nullIfEmpty(provenanceNote), current.notation_provenance_note, 'multi_line');
    if (notation === current.authored_notation
        && evidenceBasis === current.notation_evidence_basis
        && derivationMethod === current.notation_derivation_method
        && conventionForSave === (current.notation_convention_id ?? null)
        && noteForSave === current.notation_provenance_note) {
      return { status: 'unchanged' };
    }
    writeFileThenCommit(() => getCuratedAuthoringAdapter().saveRulingFields(candidateId, {
      authored_notation: notation,
      notation_evidence_basis: evidenceBasis,
      notation_derivation_method: derivationMethod,
      notation_convention_id: conventionForSave,
      notation_provenance_note: noteForSave,
    }),() => transaction(() => {
      freestyleEvAdjudications.saveAuthoredNotation.run(
        notation,
        evidenceBasis,
        derivationMethod,
        conventionForSave,
        noteForSave,
        actorMemberId,
        actorMemberId,
        candidateId,
      );
      appendAuditEntry({
        actionType:    'freestyle.adjudication_notation.authored',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_ev_adjudication',
        entityId:      candidateId,
        metadata:      {
          submittedName:    current.submitted_name,
          notation,
          evidenceBasis,
          derivationMethod,
          conventionId:     conventionForSave,
          provenanceNote:   noteForSave,
          scoringBrackets:  countScoringBrackets(notation),
          // What this replaced. Null throughout on a first authoring, which is
          // how the log distinguishes writing from rewriting.
          previousNotation:         current.authored_notation,
          previousEvidenceBasis:    current.notation_evidence_basis,
          previousDerivationMethod: current.notation_derivation_method,
          previousConventionId:     current.notation_convention_id,
          previousProvenanceNote:   current.notation_provenance_note,
        },
      });
    }));
    return { status: 'saved' };
  },

  // The publication form for one authored draft. Everything the draft already
  // holds is shown and never re-asked; what remains is what only a curator can
  // decide about the canonical row. Returns null for an unknown ruling.
  getTrickPublicationPage(
    candidateId: string,
    opts: { submitted?: FreestyleTrickPublicationInput; fieldErrors?: Record<string, string> } = {},
  ): PageViewModel<FreestyleTrickPublicationContent> | null {
    const row = freestyleEvAdjudications.getForAuthoring.get(candidateId) as AuthoringDbRow | undefined;
    if (!row) return null;

    const refusal = publicationRefusal(row);
    const sub = opts.submitted;
    const fieldErrors = opts.fieldErrors ?? {};
    const notation = row.authored_notation ?? '';

    return {
      seo:  { title: `Publish: ${row.submitted_name}` },
      page: {
        sectionKey: 'admin',
        pageKey:    'admin_freestyle_trick_publication',
        title:      `Publish: ${row.submitted_name}`,
        instructions: {
          what: 'Creates the dictionary trick from this authored draft.',
          how: 'Check the details and publish.',
          headsUp: [
            'Publishing makes the trick public and removes the ruling from the backlog.',
            'Publishing is refused, with the reason shown, when something is missing.',
            'Publishing is recorded in the audit log.',
          ],
        },
      },
      content: {
        candidateId:   row.candidate_id,
        submittedName: row.submitted_name,
        settled:       shapeBacklogRow(row),
        // Inherited from the draft, displayed and never re-entered.
        notation,
        scoringBracketCount: countScoringBrackets(notation),
        evidenceBasisLabel:  notationBasisLabel(row.notation_evidence_basis ?? ''),
        derivationLabel:     notationMethodLabel(row.notation_derivation_method ?? ''),
        conventionTitle:     row.notation_convention_id ? notationConventionTitle(row.notation_convention_id) : '',
        provenanceNote:      row.notation_provenance_note ?? '',
        // What only a curator can decide.
        fields: {
          canonicalName: sub ? (sub.canonicalName ?? '') : row.submitted_name.toLowerCase(),
          adds:          sub ? (sub.adds ?? '') : '',
          baseTrick:     sub ? (sub.baseTrick ?? '') : '',
          category:      sub ? (sub.category ?? '') : 'compound',
          familyOverride: sub ? (sub.familyOverride ?? '') : '',
          description:   sub ? (sub.description ?? '') : '',
          aliases:       sub ? (sub.aliases ?? '') : '',
          sourceId:      sub ? (sub.sourceId ?? '') : '',
          sourceUrl:     sub ? (sub.sourceUrl ?? '') : '',
          sourceAssertedNotation: sub ? (sub.sourceAssertedNotation ?? '') : '',
          modifierLinks: sub ? (sub.modifierLinks ?? '') : '',
        },
        categoryOptions: publishableCategories().map((c) => ({
          value: c, label: c, selected: (sub?.category ?? 'compound') === c,
        })),
        sourceOptions: (freestyleTrickSources.listAll.all() as { id: string; source_label: string }[])
          .map((s) => ({ value: s.id, label: s.source_label, selected: (sub?.sourceId ?? '') === s.id })),
        // A source link is required only where the notation claims to rest on a
        // source; footage, testimony and platform structure require none, and
        // one is never invented to make a row look sourced.
        sourceRequired:          NOTATION_BASES_NEEDING_SOURCE.has(row.notation_evidence_basis ?? ''),
        assertedNotationRequired: (row.notation_evidence_basis ?? '') === 'source-notation',
        refusal:    refusal ?? '',
        publishable: refusal === null,
        publishHref: `/admin/freestyle/notation-backlog/${row.candidate_id}/publish`,
        draftsHref:  '/admin/freestyle/notation-drafts',
        errorList:  Object.values(fieldErrors),
        hasErrors:  Object.keys(fieldErrors).length > 0,
        fieldErrors,
      },
    };
  },

  // Create the canonical trick from an authored draft, and resolve the ruling in
  // the same transaction. Everything is validated before anything is written: a
  // trick that exists while its aliases were refused is a worse outcome than a
  // refusal, and there is no second transaction that could leave one behind.
  publishCanonicalTrick(
    candidateId: string,
    input: FreestyleTrickPublicationInput,
    actorMemberId: string,
  ): string {
    assertActorMayCurateFreestyle(actorMemberId);
    const draft = freestyleEvAdjudications.getForAuthoring.get(candidateId) as AuthoringDbRow | undefined;
    if (!draft) throw new NotFoundError(`No adjudication "${candidateId}"`);

    // 1. The ruling is publishable at all.
    const refusal = publicationRefusal(draft);
    if (refusal) throw new ValidationError(refusal, { fieldErrors: { publication: refusal } });

    const fieldErrors: Record<string, string> = {};
    const notation = draft.authored_notation ?? '';
    const basis = draft.notation_evidence_basis ?? '';

    // 3. The name folds to a slug, under the same rule the trick editor applies.
    //    Cleaned first, so the slug is derived from what will be stored.
    const canonicalName = cleanField(input.canonicalName, 'single_line', 'canonicalName', fieldErrors);
    if (fieldErrors.canonicalName) {
      // Already refused as unreadable.
    } else if (!canonicalName) {
      fieldErrors.canonicalName = 'Official name is required.';
    } else if (canonicalName.length > CANONICAL_NAME_MAX) {
      fieldErrors.canonicalName = `Official name must be ${CANONICAL_NAME_MAX} characters or fewer.`;
    } else {
      const naming = displayNameViolation(trickNameToSlug(canonicalName), canonicalName);
      if (naming) fieldErrors.canonicalName = naming;
    }
    const slug = canonicalName ? trickNameToSlug(canonicalName) : '';
    if (canonicalName && !slug) {
      fieldErrors.canonicalName = 'The name must contain at least one letter or number.';
    }

    // 4. Nothing already owns that slug or name, as a trick or as an alias.
    if (slug) {
      if (freestyleTricks.getForCurationBySlug.get(slug)) {
        fieldErrors.canonicalName = `"${slug}" is already a trick in the dictionary.`;
      } else if (freestyleTrickAliases.getByAliasSlug.get(slug)) {
        fieldErrors.canonicalName = `"${slug}" is already an alias of another trick.`;
      }
    }

    // 5. The difficulty and the scoring brackets agree, checked by the one
    //    implementation that already does this for the trick editor.
    const adds = (input.adds ?? '').trim();
    if (!/^\d+$/.test(adds)) {
      fieldErrors.adds = 'ADD must be a whole number.';
    } else {
      const bracketCheck = checkAddMatchesScoringBrackets(adds, notation);
      if (bracketCheck && !bracketCheck.ok) {
        const noun = bracketCheck.bracketCount === 1 ? 'scoring bracket' : 'scoring brackets';
        fieldErrors.adds =
          `The authored notation shows ${bracketCheck.bracketCount} ${noun} but ADD is `
          + `${bracketCheck.add}; they must match.`;
      }
    }

    // 6. The base exists, because the family is derived from it.
    const baseTrick = (input.baseTrick ?? '').trim();
    if (!baseTrick) {
      fieldErrors.baseTrick = 'Name the base trick this is built on.';
    } else if (!freestyleTricks.getForCurationBySlug.get(baseTrick)) {
      fieldErrors.baseTrick = `"${baseTrick}" is not a trick in the dictionary.`;
    }

    const category = (input.category ?? '').trim();
    if (!category) {
      fieldErrors.category = 'Choose a category.';
    } else if (NON_TRICK_CATEGORIES.has(category)) {
      fieldErrors.category = 'A modifier or operator is not published here. Choose a trick category.';
    } else if (!allowedCategories().includes(category)) {
      fieldErrors.category = 'Choose a category the dictionary already uses.';
    }

    // 7. The family defaults to the base's own slug, never to the family the base
    //    sits in. Inheriting the base's family transitively would put a compound
    //    straight into its grandparent's family and silently make the override
    //    unnecessary in exactly the cases that need one: a base that is itself a
    //    compound of another family. The dictionary carries those as explicit
    //    corrections, and publication has to produce the same default the rest of
    //    the dictionary was built with, or a row published here would be
    //    classified by a different rule from its neighbours.
    //
    //    The first three branches are the dictionary's rule written whole. Only
    //    the last is reachable from this form, because publication refuses a row
    //    with no base and refuses a name whose slug is already taken, which is
    //    what a trick standing as its own base would need. They are kept so the
    //    two derivations can be read against each other rather than inferred.
    const derivedFamily = (() => {
      if (category === 'modifier') return '';
      if (!baseTrick) return slug;
      return baseTrick === slug ? slug : baseTrick;
    })();
    const familyOverride = (input.familyOverride ?? '').trim();
    if (familyOverride
        && (freestyleTricks.countFamilyMembers.get(familyOverride) as { n: number }).n === 0) {
      fieldErrors.familyOverride = `No trick carries the family "${familyOverride}".`;
    }
    const family = familyOverride || derivedFamily;

    // 8. Aliases: same rules the alias editor applies, checked before any write.
    //    Each text is cleaned before its slug is derived, so a slug never carries
    //    markup the stored text does not.
    const aliasTexts = cleanField(input.aliases, 'single_line', 'aliases', fieldErrors)
      .split('|').map((a) => a.trim()).filter(Boolean);
    const aliasRows: { slug: string; text: string }[] = [];
    for (const text of aliasTexts) {
      const aliasSlug = trickNameToSlug(text);
      if (text.length > ALIAS_TEXT_MAX) {
        fieldErrors.aliases = ALIAS_TEXT_TOO_LONG;
      } else if (!aliasSlug) {
        fieldErrors.aliases = `"${text}" does not produce a usable alias.`;
      } else if (aliasSlug === slug) {
        fieldErrors.aliases = `"${text}" is the trick's own name, not an alias of it.`;
      } else if (freestyleTricks.getForCurationBySlug.get(aliasSlug)) {
        fieldErrors.aliases = `"${aliasSlug}" is already a canonical trick slug.`;
      } else if (freestyleTrickAliases.getByAliasSlug.get(aliasSlug)) {
        fieldErrors.aliases = `"${aliasSlug}" is already an alias.`;
      } else if (isModifierOrOperatorSlug(aliasSlug)) {
        fieldErrors.aliases = `"${aliasSlug}" is already a modifier or operator slug, so it cannot be an alias.`;
      } else if (aliasRows.some((a) => a.slug === aliasSlug)) {
        fieldErrors.aliases = `"${aliasSlug}" is listed twice.`;
      } else {
        aliasRows.push({ slug: aliasSlug, text });
      }
    }

    // 9. Source links must match what the notation claims to rest on.
    const sourceId = (input.sourceId ?? '').trim();
    const sourceUrl = (input.sourceUrl ?? '').trim();
    const assertedNotation = cleanField(
      input.sourceAssertedNotation, 'notation', 'sourceAssertedNotation', fieldErrors);
    if (sourceId && !freestyleTrickSources.getById.get(sourceId)) {
      fieldErrors.sourceId = 'Choose a registered source.';
    }
    if (NOTATION_BASES_NEEDING_SOURCE.has(basis) && !sourceId) {
      fieldErrors.sourceId =
        'The notation rests on a source, so the trick must link to the source it rests on.';
    }
    if (basis === 'source-notation' && sourceId && !hasVisibleCharacter(assertedNotation)) {
      fieldErrors.sourceAssertedNotation =
        'The notation was taken from a source that wrote one, so record what that source wrote.';
    }
    if (assertedNotation && !sourceId) {
      fieldErrors.sourceAssertedNotation = 'Name the source that stated this notation.';
    }
    if (sourceUrl && !sourceId) {
      fieldErrors.sourceUrl = 'Choose the source this address belongs to, or clear the address.';
    }

    // 10. Modifier links, when given, name real modifiers.
    const modifierSlugs = (input.modifierLinks ?? '').split('|').map((m) => m.trim()).filter(Boolean);
    for (const modifierSlug of modifierSlugs) {
      if (!freestyleTrickModifiers.getBySlug.get(modifierSlug)) {
        fieldErrors.modifierLinks = `"${modifierSlug}" is not a registered modifier.`;
      }
    }

    const description = nullIfEmpty(cleanField(input.description, 'multi_line', 'description', fieldErrors));
    if (description && description.length > PROSE_MAX) {
      fieldErrors.description = `Description must be ${PROSE_MAX} characters or fewer.`;
    }

    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Some fields need attention.', { fieldErrors });
    }

    const sortOrder = ((freestyleTricks.maxSortOrder.get() as { max_sort: number }).max_sort) + 1;

    // Refused before any file is written, so a name ruled to be another trick
    // leaves nothing to take back.
    const ruling = rulingForPublication(slug, canonicalName, candidateId);
    const saved: (() => CuratedSaveReceipt)[] = [
      () => getCuratedAuthoringAdapter().saveItem('published_tricks', slug, {
        slug, canonical_name: canonicalName, adds, base_trick: baseTrick,
        trick_family: family === '' ? null : family, category, description,
        operational_notation: notation, operational_notation_source: publicationCitationLine(draft),
        notation_evidence_basis: draft.notation_evidence_basis,
        notation_derivation_method: draft.notation_derivation_method,
        notation_convention_id: draft.notation_convention_id,
        sort_order: sortOrder,
      }),
      ...aliasRows.map((alias) => saveAlias(alias.slug, slug, {
        alias_text: alias.text, alias_type: 'common', alias_display: 1,
        display_reason: null, source_id: null, provenance_note: null,
      })),
      ...(sourceId
        ? [saveSourceLink(slug, sourceId, {
          external_url: sourceUrl === '' ? null : sourceUrl, asserted_adds: null,
          asserted_notation: assertedNotation === '' ? null : assertedNotation, notes: null,
        })]
        : []),
      ...modifierSlugs.map((modifierSlug, i) => saveModifierLink(slug, modifierSlug, i + 1, false)),
      ...(ruling ? [saveRulingResolution(slug, ruling.candidate_id)] : []),
    ];

    writeFileThenCommit(writeAll(saved), () => transaction(() => {
      freestyleTricks.insertPublished.run(
        slug, canonicalName, adds, baseTrick, family === '' ? null : family, category, description,
        notation,
        // The reader-facing citation line, written from the same claims the
        // structured columns carry, because a reader gets prose and an audit
        // gets fields.
        publicationCitationLine(draft),
        draft.notation_evidence_basis,
        draft.notation_derivation_method,
        draft.notation_convention_id,
        sortOrder,
      );
      for (const alias of aliasRows) {
        // Class and display follow the alias contract's default: a community
        // nickname is displayed, and a divergence needs a reason, which is the
        // alias editor's business and not this form's.
        // No source and no provenance note: these aliases are the curator's own,
        // given on the publication form alongside the trick, and the row records
        // that rather than implying evidence nobody cited. Editing one later can
        // attach a source without any of this changing who owns it.
        freestyleTrickAliases.insert.run(alias.slug, alias.text, slug, 'common', 1, null, null);
      }
      if (sourceId) {
        freestyleTrickSourceLinks.insertForPublication.run(
          slug, sourceId, sourceUrl === '' ? null : sourceUrl,
          assertedNotation === '' ? null : assertedNotation,
        );
      }
      modifierSlugs.forEach((modifierSlug, i) => {
        freestyleTrickModifierLinks.insert.run(slug, modifierSlug, i + 1);
      });

      const resolved = resolveAdjudicationOnPublication(slug, canonicalName, actorMemberId, candidateId);

      appendAuditEntry({
        actionType:    'freestyle.trick.published',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_trick',
        entityId:      slug,
        metadata:      {
          candidateId,
          submittedName: draft.submitted_name,
          canonicalName,
          adds,
          baseTrick,
          family,
          familyOverridden: familyOverride !== '',
          category,
          description,
          aliasSlugs: aliasRows.map((a) => a.slug),
          aliasTexts: aliasRows.map((a) => a.text),
          sourceId: sourceId === '' ? null : sourceId,
          sourceUrl: sourceUrl === '' ? null : sourceUrl,
          sourceAssertedNotation: assertedNotation === '' ? null : assertedNotation,
          // In the order they were applied.
          modifierSlugs,
          notationEvidenceBasis:    draft.notation_evidence_basis,
          notationDerivationMethod: draft.notation_derivation_method,
          notationConventionId:     draft.notation_convention_id,
          resolvedAdjudication:     resolved?.candidateId ?? null,
          ...(resolved ? { changes: resolved.changes } : {}),
        },
      });
    }));

    return slug;
  },

  // The authored drafts: a movement written, no canonical trick yet. The backlog
  // drops a ruling the moment its notation is saved, so without this view the
  // work would be invisible the next morning.
  getNotationDraftsPage(): PageViewModel<FreestyleNotationDraftsContent> {
    const rows = freestyleEvAdjudications.listAuthoredDrafts.all() as AuthoringDbRow[];

    const shaped: FreestyleNotationDraftRow[] = rows.map((r) => ({
      candidateId:         r.candidate_id,
      submittedName:       r.submitted_name,
      notation:            r.authored_notation ?? '',
      scoringBracketCount: countScoringBrackets(r.authored_notation ?? ''),
      basisLabel:          notationBasisLabel(r.notation_evidence_basis ?? ''),
      methodLabel:         notationMethodLabel(r.notation_derivation_method ?? ''),
      conventionTitle:     r.notation_convention_id ? notationConventionTitle(r.notation_convention_id) : '',
      provenanceNote:      r.notation_provenance_note ?? '',
      authoredAt:          r.notation_authored_at ? formatUtcTimestamp(r.notation_authored_at) : '',
      authoredBy:          r.notation_authored_by ?? '',
      blockerId:           r.blocker_id,
      owner:               r.owner,
      authorHref:          `/admin/freestyle/notation-backlog/${r.candidate_id}/author`,
      publishHref:         `/admin/freestyle/notation-backlog/${r.candidate_id}/publish`,
      // A draft whose ruling cannot be published still lists here and still
      // edits; the publication page states the refusal rather than the row
      // hiding a link with no explanation.
      publishable:         publicationRefusal(r) === null,
    }));

    return {
      seo:  { title: 'Authored Notation Drafts' },
      page: {
        sectionKey: 'admin',
        pageKey:    'admin_freestyle_notation_drafts',
        title:      'Authored Notation Drafts',
        instructions: {
          what: 'Lists movements with a notation written but not yet published as tricks.',
          how: 'Open a draft to publish it.',
        },
      },
      content: {
        rows:        shaped,
        totalCount:  shaped.length,
        hasRows:     shaped.length > 0,
        backlogHref: '/admin/freestyle/notation-backlog',
      },
    };
  },

  // Edit page: the trick's editable scalar fields plus its attached aliases,
  // sources, and modifier links (the attached rows are read-only here). Returns
  // null when the slug has no row (the controller maps null to 404). `opts`
  // re-renders the form after a save (saved banner) or a validation failure
  // (the admin's submitted values plus per-field errors).
  getTrickEditPage(slug: string, opts: EditPageOptions = {}): PageViewModel<FreestyleTrickEditContent> | null {
    const row = freestyleTricks.getForCurationBySlug.get(slug) as CurationEditDbRow | undefined;
    if (!row) return null;

    // Each alias carries its own class selector and display state, so both fields
    // that decide whether it reaches a reader are editable here rather than only
    // settable when the alias is first added.
    const aliases: FreestyleTrickEditAlias[] = (freestyleTrickAliases.listForCuration.all(slug) as AliasDbRow[])
      .map((a) => {
        // A refused edit of this row comes back holding what the curator typed.
        const edit = opts.aliasEdit?.aliasSlug === a.alias_slug ? opts.aliasEdit : undefined;
        const typeSelected = edit ? (edit.submitted.aliasType ?? '') : a.alias_type;
        const sourceSelected = edit?.submitted.sourceId !== undefined ? edit.submitted.sourceId : (a.source_id ?? '');
        return {
        slug: a.alias_slug,
        text: a.alias_text,
        type: a.alias_type,
        typeOptions: ALIAS_TYPES.map((t) => ({
          value: t,
          label: ALIAS_TYPE_LABELS[t] ?? t,
          selected: t === typeSelected,
        })),
        isDisplayed: edit
          ? aliasDisplayFrom(edit.submitted.aliasDisplay) === 1
          : a.alias_display === 1,
        displayLabel: a.alias_display === 1 ? 'Shown beside the trick name' : 'Search only',
        divergesFromClass: a.alias_display !== displayDefaultForAliasType(a.alias_type),
        divergenceReason: edit ? (edit.submitted.divergenceReason ?? '') : (a.display_reason ?? ''),
        provenanceNote: edit?.submitted.provenanceNote !== undefined
          ? edit.submitted.provenanceNote
          : (a.provenance_note ?? ''),
        // The source options carry the row's own selection, so the form round-trips
        // provenance instead of silently offering to clear it.
        sourceOptions: [
          { value: '', label: 'No source (curator assertion)', selected: !sourceSelected },
          ...(freestyleTrickSources.listAll.all() as { id: string; source_label: string }[])
            .map((s) => ({ value: s.id, label: s.source_label, selected: s.id === sourceSelected })),
        ],
        fieldErrors: edit?.fieldErrors ?? {},
        // Shown so a curator can see that editing this row will take it over.
        isCuratorOwned: a.alias_origin_producer === 'curator-application',
        ownerLabel: a.alias_origin_producer === 'curator-application'
          ? 'Maintained here'
          : 'From committed input; editing takes ownership',
        updateHref: `/admin/freestyle/tricks/${slug}/aliases/${encodeURIComponent(a.alias_slug)}`,
        deleteHref: `/admin/freestyle/tricks/${slug}/aliases/${encodeURIComponent(a.alias_slug)}/delete`,
        };
      });

    // On a failed add-alias re-render, keep the submitted text and type; otherwise
    // the form starts empty with the default type.
    const aliasFormText = opts.aliasSubmitted?.aliasText ?? '';
    const selectedAliasType = opts.aliasSubmitted?.aliasType ?? 'common';
    const aliasTypeOptions: FilterOption[] = ALIAS_TYPES.map((t) => ({
      value: t,
      label: ALIAS_TYPE_LABELS[t] ?? t,
      selected: t === selectedAliasType,
    }));
    // The registry's real sources, plus the ordinary case of none. "No source" is
    // a curator asserting the alias themselves, not a placeholder for provenance
    // somebody should supply later, and it says nothing about who owns the row.
    const aliasSourceSelected = opts.aliasSubmitted?.sourceId ?? '';
    const aliasSourceOptions: FilterOption[] = [
      { value: '', label: 'No source (curator assertion)', selected: aliasSourceSelected === '' },
      ...(freestyleTrickSources.listAll.all() as { id: string; source_label: string }[])
        .map((s) => ({ value: s.id, label: s.source_label, selected: s.id === aliasSourceSelected })),
    ];
    const aliasError = opts.aliasError ?? '';
    const sourceLinks = freestyleTrickSourceLinks.listForCuration.all(slug) as SourceLinkDbRow[];
    const sources: FreestyleTrickEditSource[] = sourceLinks.map((s) => ({
      sourceId:     s.source_id,
      label:        s.source_label,
      type:         s.source_type,
      url:          s.source_url,
      externalUrl:  s.external_url,
      assertedAdds: s.asserted_adds,
      detachHref:   `/admin/freestyle/tricks/${slug}/sources/${encodeURIComponent(s.source_id)}/delete`,
    }));

    // The attach-source select offers only registry sources not already linked to
    // this trick; the service still rejects a duplicate defensively.
    const linkedSourceIds = new Set(sourceLinks.map((s) => s.source_id));
    const sourceSelectedId = opts.sourceSubmitted?.sourceId ?? '';
    const sourceOptions: FilterOption[] = (freestyleTrickSources.listAll.all() as SourceRegistryRow[])
      .filter((r) => !linkedSourceIds.has(r.id))
      .map((r) => ({ value: r.id, label: r.source_label, selected: r.id === sourceSelectedId }));
    const sourceError = opts.sourceError ?? '';

    // The attach-modifier select offers every registry modifier: the same modifier
    // can legitimately recur on a trick at a different apply order, so it is not
    // filtered by what is already linked.
    const modifierSelectedSlug = opts.modifierSubmitted?.modifierSlug ?? '';
    const modifierOptions: FilterOption[] = (freestyleTrickModifiers.listAll.all() as ModifierRegistryRow[])
      .map((m) => ({
        value: m.slug,
        label: `${m.modifier_name} (${MODIFIER_TYPE_LABEL[m.modifier_type] ?? m.modifier_type})`,
        selected: m.slug === modifierSelectedSlug,
      }));
    const modifierError = opts.modifierError ?? '';
    const modifierLinks: FreestyleTrickEditModifierLink[] = (freestyleTrickModifiers.listLinksByTrickSlug.all(slug) as ModifierLinkDbRow[])
      .map((m) => ({
        slug: m.modifier_slug,
        name: m.modifier_name,
        type: MODIFIER_TYPE_LABEL[m.modifier_type] ?? m.modifier_type,
        addBonus: m.add_bonus,
        applyOrder: m.apply_order,
        detachHref: `/admin/freestyle/tricks/${slug}/modifiers/${encodeURIComponent(m.modifier_slug)}/${m.apply_order}/delete`,
      }));

    // On a validation re-render, show what the admin submitted; otherwise the DB.
    const sub = opts.submitted;
    const category     = sub ? (sub.category ?? '') : (row.category ?? '');
    const reviewStatus = sub ? (sub.reviewStatus ?? '') : row.review_status;
    const isActive     = sub ? sub.isActive === true : row.is_active === 1;

    const fields: FreestyleTrickEditFields = {
      canonicalName:     sub ? (sub.canonicalName ?? '') : row.canonical_name,
      adds:              sub ? (sub.adds ?? '') : (row.adds ?? ''),
      movementNotation:  sub ? (sub.movementNotation ?? '') : (row.notation ?? ''),
      executionNotation: sub ? (sub.executionNotation ?? '') : (row.operational_notation ?? ''),
      family:            sub ? (sub.family ?? '') : (row.trick_family ?? ''),
      baseTrick:         sub ? (sub.baseTrick ?? '') : (row.base_trick ?? ''),
      category,
      isActive,
      activeLabel:       isActive ? 'Active' : 'Inactive',
      sortOrder:         sub ? (sub.sortOrder ?? '') : String(row.sort_order),
      reviewStatus,
      reviewStatusLabel: REVIEW_STATUS_LABELS[reviewStatus] ?? reviewStatus,
      description:               sub ? (sub.description ?? '') : (row.description ?? ''),
      shortDescription:          sub ? (sub.shortDescription ?? '') : (row.short_description ?? ''),
      executionSummary:          sub ? (sub.executionSummary ?? '') : (row.execution_summary ?? ''),
      learningNotes:             sub ? (sub.learningNotes ?? '') : (row.learning_notes ?? ''),
      prerequisiteNotes:         sub ? (sub.prerequisiteNotes ?? '') : (row.prerequisite_notes ?? ''),
      pronunciation:             sub ? (sub.pronunciation ?? '') : (row.pronunciation ?? ''),
      operationalNotationSource: sub ? (sub.operationalNotationSource ?? '') : (row.operational_notation_source ?? ''),
      aboutDerivatives:          sub ? (sub.aboutDerivatives ?? '') : (row.about_derivatives ?? ''),
      aboutNamingNote:           sub ? (sub.aboutNamingNote ?? '') : (row.about_naming_note ?? ''),
      reversePairBase:           sub ? (sub.reversePairBase ?? '') : (row.reverse_pair_base ?? ''),
      familyOverride:            sub ? (sub.familyOverride ?? '') : (row.family_override ?? ''),
      trickKind:                 sub ? (sub.trickKind ?? '') : (row.trick_kind ?? ''),
      reviewAspect:              sub ? (sub.reviewAspect ?? '') : (row.review_aspect ?? ''),
      terminalCohort:            sub ? (sub.terminalCohort ?? '') : (row.terminal_cohort ?? ''),
      terminalCohortPosition:    sub
        ? (sub.terminalCohortPosition ?? '')
        : (row.terminal_cohort_position === null ? '' : String(row.terminal_cohort_position)),
      addDerivation:             sub ? (sub.addDerivation ?? '') : (row.add_derivation ?? ''),
      formulaOperator:           sub ? (sub.formulaOperator ?? '') : (row.formula_operator ?? ''),
      expandedNotation:          sub ? (sub.expandedNotation ?? '') : (row.expanded_notation ?? ''),
      movementNotationSubtitle:  sub ? (sub.movementNotationSubtitle ?? '') : (row.movement_notation_subtitle ?? ''),
      executionNotationSubtitle: sub ? (sub.executionNotationSubtitle ?? '') : (row.execution_notation_subtitle ?? ''),
    };
    const trickKindOptions: FilterOption[] = ['', ...TRICK_KIND_VALUES]
      .map((v) => ({ value: v, label: TRICK_KIND_LABELS[v] ?? v, selected: v === fields.trickKind }));
    const reviewAspectOptions: FilterOption[] = ['', ...REVIEW_ASPECT_VALUES]
      .map((v) => ({ value: v, label: REVIEW_ASPECT_LABELS[v] ?? v, selected: v === fields.reviewAspect }));

    const categoryOptions: FilterOption[] = [
      { value: '', label: '(None)', selected: category === '' },
      ...allowedCategories().map((c) => ({ value: c, label: c, selected: c === category })),
    ];
    const reviewStatusOptions: FilterOption[] = EDITABLE_REVIEW_STATUSES
      .map((v) => ({ value: v, label: REVIEW_STATUS_LABELS[v], selected: v === reviewStatus }));

    const fieldErrors = opts.fieldErrors ?? {};
    // The deactivation refusal carries links, so it renders as its own list rather
    // than as one of the plain error lines.
    const errorList = Object.values(fieldErrors).filter((message) => message !== DEACTIVATION_REFUSED);
    const blocking = fieldErrors.isActive === DEACTIVATION_REFUSED ? blockingReferences(row.slug) : [];

    return {
      seo:  { title: 'Freestyle Content' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_edit', title: trickDisplayName(row.canonical_name),
        instructions: {
          what: 'Edits one trick\'s fields, and its aliases, sources and modifier links.',
          how: 'The trick\'s fields save with their own button. Aliases, sources and modifier links each save separately.',
          headsUp: [
            'A trick is hidden by making it inactive. It is never deleted.',
            'Every change is recorded in the audit log.',
          ],
        },
      },
      content: {
        slug: row.slug,
        fields,
        categoryOptions,
        reviewStatusOptions,
        trickKindOptions,
        reviewAspectOptions,
        aliases,
        sources,
        modifierLinks,
        hasAliases:       aliases.length > 0,
        hasSources:       sources.length > 0,
        hasModifierLinks: modifierLinks.length > 0,
        backHref:         '/admin/freestyle/tricks',
        saved:            opts.saved === true,
        published:        opts.published === true,
        outcome:          opts.outcome ?? null,
        fieldErrors,
        errorList,
        hasErrors:        errorList.length > 0,
        deactivationRefusal: DEACTIVATION_REFUSED,
        blockingReferences:  blocking,
        hasBlockingReferences: blocking.length > 0,
        addAliasHref:     `/admin/freestyle/tricks/${row.slug}/aliases`,
        aliasTypeOptions,
        aliasSourceOptions,
        aliasFormText,
        aliasFormProvenanceNote: opts.aliasSubmitted?.provenanceNote ?? '',
        aliasError,
        hasAliasError:    aliasError !== '',
        aliasFieldErrors: opts.aliasFieldErrors ?? {},
        attachSourceHref: `/admin/freestyle/tricks/${row.slug}/sources`,
        sourceOptions,
        hasUnlinkedSources:     sourceOptions.length > 0,
        sourceFormExternalUrl:  opts.sourceSubmitted?.externalUrl ?? '',
        sourceFormAssertedAdds: opts.sourceSubmitted?.assertedAdds ?? '',
        sourceError,
        hasSourceError:   sourceError !== '',
        sourceFieldErrors: opts.sourceFieldErrors ?? {},
        attachModifierHref: `/admin/freestyle/tricks/${row.slug}/modifiers`,
        modifierOptions,
        modifierFormApplyOrder: opts.modifierSubmitted?.applyOrder ?? '',
        modifierError,
        hasModifierError: modifierError !== '',
        modifierFieldErrors: opts.modifierFieldErrors ?? {},
      },
    };
  },

  // Scalar-row update: validate the editable row fields (row-shape rules only,
  // not the doctrine QC), including the editorial prose fields so no
  // database-backed field freezes once the live database is the source of truth,
  // then update the trick and append one audit entry in a single transaction.
  // slug is the identity key and is not editable; attached aliases, sources, and
  // modifier links are untouched. Throws NotFoundError for an unknown slug and
  // ValidationError (with per-field messages) on bad input.
  //
  // A save that takes a trick out of the held-out pending state publishes it,
  // and publication also resolves the name's adjudication where one exists; see
  // resolveAdjudicationOnPublication below for what that means and why it
  // commits inside this method's transaction rather than after it.
  //
  // An unchanged submit writes nothing.
  updateTrickScalars(slug: string, input: FreestyleTrickScalarInput, actorMemberId: string): CurationSaveResult {
    assertActorMayCurateFreestyle(actorMemberId);
    const current = freestyleTricks.getForCurationBySlug.get(slug) as CurationEditDbRow | undefined;
    if (!current) throw new NotFoundError(`No freestyle trick "${slug}"`);

    const fieldErrors: Record<string, string> = {};

    const canonicalName = cleanField(input.canonicalName, 'single_line', 'canonicalName', fieldErrors);
    if (fieldErrors.canonicalName) {
      // Already refused as unreadable.
    } else if (!canonicalName) {
      fieldErrors.canonicalName = 'Official name is required.';
    } else if (canonicalName.length > CANONICAL_NAME_MAX) {
      fieldErrors.canonicalName = `Official name must be ${CANONICAL_NAME_MAX} characters or fewer.`;
    }

    const addsRaw = (input.adds ?? '').trim();
    const adds = addsRaw === '' ? null : addsRaw;
    if (adds !== null && adds !== 'modifier' && !/^\d+$/.test(adds)) {
      fieldErrors.adds = 'ADD must be empty, a whole number, or "modifier".';
    } else if (
      (current.category === 'modifier' || current.trick_kind === 'modifier' || current.trick_kind === 'operator')
      && adds !== (current.adds ?? null)
    ) {
      // A modifier's or operator's own ADD lives in the modifier registry and changes
      // in the modifier editor, so an edit here would put this row out of step with it.
      fieldErrors.adds =
        "A modifier's or operator's own ADD is not changed here. It changes in the modifier editor.";
    }

    const categoryRaw = (input.category ?? '').trim();
    const category = categoryRaw === '' ? null : categoryRaw;
    if (category !== null && !allowedCategories().includes(category)) {
      fieldErrors.category = 'Category must be one of the existing category values.';
    } else if (category !== null && category !== current.category
        && NON_TRICK_CATEGORIES.has(category) && !isModifierOrOperatorSlug(slug)) {
      // Filed there, the row leaves every trick list, and no modifier or operator
      // page would show it. A row already there keeps its category.
      fieldErrors.category = 'Only a registered modifier or operator can have this category.';
    }

    const reviewStatus = (input.reviewStatus ?? '').trim();
    if (!EDITABLE_REVIEW_STATUSES.includes(reviewStatus)) {
      fieldErrors.reviewStatus = 'Review status must be curated, expert reviewed, or pending.';
    }

    const isActive = input.isActive === true ? 1 : 0;

    // Only a change of the flag is judged, so a row already in either state stays
    // editable however many references it carries. Both refuse before the save
    // file is written.
    if (isActive === 1 && current.is_active === 0) {
      const alias = freestyleTrickAliases.getByAliasSlug.get(slug) as FullAliasDbRow | undefined;
      if (alias) {
        const owner = freestyleTricks.getForCurationBySlug.get(alias.trick_slug) as CurationEditDbRow;
        fieldErrors.isActive = `"${slug}" is an alias of "${owner.canonical_name}", so it cannot be made active.`;
      }
    } else if (isActive === 0 && current.is_active === 1 && blockingReferences(slug).length > 0) {
      fieldErrors.isActive = DEACTIVATION_REFUSED;
    }

    // Browse sort position. The column is NOT NULL and its unset state is zero
    // (the load order the retiring content pipeline stamped), so a cleared field
    // means "unset" rather than "unknown" and stores zero. A negative or
    // non-integer value is rejected: ordering is a whole-number position, and
    // silently coercing one would move the row somewhere the curator did not ask.
    const sortOrderRaw = (input.sortOrder ?? '').trim();
    let sortOrder = 0;
    if (sortOrderRaw !== '') {
      if (!/^\d+$/.test(sortOrderRaw)) {
        fieldErrors.sortOrder = 'Sort position must be a whole number, zero or greater.';
      } else {
        sortOrder = Number(sortOrderRaw);
      }
    }

    // Notation brackets are syntax, so both notations are cleaned without the
    // markup step that would take `<DEX>` for a tag.
    const movementNotation  = nullIfEmpty(cleanField(input.movementNotation, 'notation', 'movementNotation', fieldErrors));
    const executionNotation = nullIfEmpty(cleanField(input.executionNotation, 'notation', 'executionNotation', fieldErrors));
    const family            = emptyToNull(input.family);
    const baseTrick         = emptyToNull(input.baseTrick);

    // The base names a dictionary row, the same rule publication applies, because
    // the family and a trick page's educational links are read from it.
    if (baseTrick !== null && !freestyleTricks.getForCurationBySlug.get(baseTrick)) {
      fieldErrors.baseTrick = `"${baseTrick}" is not a trick in the dictionary.`;
    }

    // The trick this one reverses, and the terminal whose "Tricks that land here"
    // list names it, each name a dictionary row: the page links to it.
    const reversePairBase = emptyToNull(input.reversePairBase);
    if (reversePairBase !== null && !freestyleTricks.getForCurationBySlug.get(reversePairBase)) {
      fieldErrors.reversePairBase = `"${reversePairBase}" is not a trick in the dictionary.`;
    }
    const terminalCohort = emptyToNull(input.terminalCohort);
    if (terminalCohort !== null && !freestyleTricks.getForCurationBySlug.get(terminalCohort)) {
      fieldErrors.terminalCohort = `"${terminalCohort}" is not a trick in the dictionary.`;
    }
    // A place in that list means nothing without the list, so the two are set
    // or cleared together.
    const positionRaw = (input.terminalCohortPosition ?? '').trim();
    let terminalCohortPosition: number | null = null;
    if (positionRaw !== '') {
      if (!/^\d+$/.test(positionRaw) || Number(positionRaw) < 1) {
        fieldErrors.terminalCohortPosition = 'Position must be a whole number, 1 or greater.';
      } else if (terminalCohort === null) {
        fieldErrors.terminalCohortPosition = 'A position needs the terminal trick it is a place under.';
      } else {
        terminalCohortPosition = Number(positionRaw);
      }
    } else if (terminalCohort !== null) {
      fieldErrors.terminalCohortPosition = 'Give this trick\'s position in the terminal trick\'s list.';
    }

    // The public family must be one the browse shows; a family that is not on
    // the list would file the trick under nothing.
    const familyOverride = emptyToNull(input.familyOverride);
    if (familyOverride !== null && familyRecord(familyOverride) === null) {
      fieldErrors.familyOverride = `"${familyOverride}" is not a public family.`;
    }

    const trickKind = emptyToNull(input.trickKind);
    if (trickKind !== null && !TRICK_KIND_VALUES.includes(trickKind)) {
      fieldErrors.trickKind = 'Kind must be trick, modifier, operator, surface, or pending review.';
    }

    const reviewAspect = emptyToNull(input.reviewAspect);
    if (reviewAspect !== null && !REVIEW_ASPECT_VALUES.includes(reviewAspect)) {
      fieldErrors.reviewAspect = 'Under review must be settled, ADD accounting, canonical identity, positional interpretation, or exact notation.';
    }

    // The formula and the notation-heading subtitles are single lines. The
    // breakdown and the operators keep their brackets and plus signs, and the
    // expanded notation is notation, so none is cleaned as markup. Each is capped
    // like a notation line, to refuse a pasted document.
    const line = (raw: string | undefined, field: string): string | null =>
      nullIfEmpty(cleanField(raw, 'notation', field, fieldErrors));
    const addDerivation             = line(input.addDerivation, 'addDerivation');
    const formulaOperator           = line(input.formulaOperator, 'formulaOperator');
    const expandedNotation          = line(input.expandedNotation, 'expandedNotation');
    const movementNotationSubtitle  = nullIfEmpty(cleanField(input.movementNotationSubtitle, 'single_line', 'movementNotationSubtitle', fieldErrors));
    const executionNotationSubtitle = nullIfEmpty(cleanField(input.executionNotationSubtitle, 'single_line', 'executionNotationSubtitle', fieldErrors));
    const lineFields: Array<[keyof FreestyleTrickScalarInput, string | null, string]> = [
      ['addDerivation', addDerivation, 'Difficulty breakdown'],
      ['formulaOperator', formulaOperator, 'Fallback operators'],
      ['expandedNotation', expandedNotation, 'Expanded notation'],
      ['movementNotationSubtitle', movementNotationSubtitle, 'Movement-notation subtitle'],
      ['executionNotationSubtitle', executionNotationSubtitle, 'Execution-notation subtitle'],
    ];
    for (const [key, value, label] of lineFields) {
      if (value !== null && value.length > NOTATION_MAX) {
        fieldErrors[key] = `${label} must be ${NOTATION_MAX} characters or fewer.`;
      }
    }

    // Editorial prose fields are free text; the only row-shape rule is a length
    // cap that rejects an oversized payload. Empty clears the field to null.
    const prose = (raw: string | undefined, field: string): string | null =>
      nullIfEmpty(cleanField(raw, 'multi_line', field, fieldErrors));
    const description               = prose(input.description, 'description');
    const shortDescription          = prose(input.shortDescription, 'shortDescription');
    const executionSummary          = prose(input.executionSummary, 'executionSummary');
    const learningNotes             = prose(input.learningNotes, 'learningNotes');
    const prerequisiteNotes         = prose(input.prerequisiteNotes, 'prerequisiteNotes');
    const pronunciation             = prose(input.pronunciation, 'pronunciation');
    const aboutDerivatives          = prose(input.aboutDerivatives, 'aboutDerivatives');
    const aboutNamingNote           = prose(input.aboutNamingNote, 'aboutNamingNote');
    const operationalNotationSource = nullIfEmpty(cleanField(
      input.operationalNotationSource, 'notation', 'operationalNotationSource', fieldErrors));
    const proseFields: Array<[keyof FreestyleTrickScalarInput, string | null, string]> = [
      ['description', description, 'Description'],
      ['shortDescription', shortDescription, 'Short description'],
      ['executionSummary', executionSummary, 'Execution summary'],
      ['learningNotes', learningNotes, 'Learning notes'],
      ['prerequisiteNotes', prerequisiteNotes, 'Prerequisite notes'],
      ['pronunciation', pronunciation, 'Pronunciation'],
      ['operationalNotationSource', operationalNotationSource, 'Execution-notation source'],
      ['aboutDerivatives', aboutDerivatives, 'Derivatives note'],
      ['aboutNamingNote', aboutNamingNote, 'Naming note'],
    ];
    for (const [key, value, label] of proseFields) {
      if (value !== null && value.length > PROSE_MAX) {
        fieldErrors[key] = `${label} must be ${PROSE_MAX} characters or fewer.`;
      }
    }

    // Scoring-bracket parity: when the ADD is numeric and the execution notation
    // carries scoring brackets, their count must equal the ADD. Rows with no
    // scoring brackets (a blank field, or primitive markers like `[set] > toe`)
    // are not checked here.
    const bracketCheck = checkAddMatchesScoringBrackets(adds, executionNotation ?? '');
    if (bracketCheck && !bracketCheck.ok) {
      const noun = bracketCheck.bracketCount === 1 ? 'scoring bracket' : 'scoring brackets';
      fieldErrors.executionNotation =
        `Execution notation shows ${bracketCheck.bracketCount} ${noun} but ADD is ${bracketCheck.add}; they must match.`;
    }

    // The naming rule, applied only to a name the curator actually changed. A row
    // whose stored name predates the one-time normalization stays editable in its
    // other fields: refusing it would strand exactly the rows most in need of
    // correction behind a rule about a field the curator did not touch.
    // Only when the name is otherwise sound: an empty name has already failed on
    // a plainer ground, and replacing that message with one about folding back to
    // a slug would answer a question the curator did not ask.
    const nameForSave = textToStore(input.canonicalName, canonicalName, current.canonical_name, 'single_line');
    const nameChanged = nameForSave !== current.canonical_name;
    if (!fieldErrors.canonicalName && nameChanged) {
      const naming = displayNameViolation(slug, nameForSave);
      if (naming) fieldErrors.canonicalName = naming;
    }

    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Some fields need attention.', { fieldErrors });
    }

    // Each text field is judged by what the save would store for it, so a value
    // stored before cleaning existed is neither an edit when it is left alone nor
    // missed when the curator tidies it.
    const text = {
      notation: textToStore(input.movementNotation, movementNotation, current.notation, 'multi_line'),
      operational_notation: textToStore(input.executionNotation, executionNotation, current.operational_notation, 'multi_line'),
      description: textToStore(input.description, description, current.description, 'multi_line'),
      short_description: textToStore(input.shortDescription, shortDescription, current.short_description, 'multi_line'),
      execution_summary: textToStore(input.executionSummary, executionSummary, current.execution_summary, 'multi_line'),
      learning_notes: textToStore(input.learningNotes, learningNotes, current.learning_notes, 'multi_line'),
      prerequisite_notes: textToStore(input.prerequisiteNotes, prerequisiteNotes, current.prerequisite_notes, 'multi_line'),
      pronunciation: textToStore(input.pronunciation, pronunciation, current.pronunciation, 'single_line'),
      operational_notation_source: textToStore(input.operationalNotationSource, operationalNotationSource, current.operational_notation_source, 'multi_line'),
      about_derivatives: textToStore(input.aboutDerivatives, aboutDerivatives, current.about_derivatives, 'multi_line'),
      about_naming_note: textToStore(input.aboutNamingNote, aboutNamingNote, current.about_naming_note, 'multi_line'),
      add_derivation: textToStore(input.addDerivation, addDerivation, current.add_derivation, 'single_line'),
      formula_operator: textToStore(input.formulaOperator, formulaOperator, current.formula_operator, 'single_line'),
      expanded_notation: textToStore(input.expandedNotation, expandedNotation, current.expanded_notation, 'single_line'),
      movement_notation_subtitle: textToStore(input.movementNotationSubtitle, movementNotationSubtitle, current.movement_notation_subtitle, 'single_line'),
      execution_notation_subtitle: textToStore(input.executionNotationSubtitle, executionNotationSubtitle, current.execution_notation_subtitle, 'single_line'),
    };
    const changedFields: string[] = [];
    if (nameChanged)                                            changedFields.push('canonical_name');
    if (adds !== (current.adds ?? null))                        changedFields.push('adds');
    if (text.notation !== current.notation) changedFields.push('notation');
    if (text.operational_notation !== current.operational_notation) changedFields.push('operational_notation');
    if (family !== (current.trick_family ?? null))              changedFields.push('trick_family');
    if (baseTrick !== (current.base_trick ?? null))             changedFields.push('base_trick');
    if (category !== (current.category ?? null))                changedFields.push('category');
    if (isActive !== current.is_active)                         changedFields.push('is_active');
    if (sortOrder !== current.sort_order)                       changedFields.push('sort_order');
    if (reviewStatus !== current.review_status)                 changedFields.push('review_status');
    if (text.description !== current.description) changedFields.push('description');
    if (text.short_description !== current.short_description) changedFields.push('short_description');
    if (text.execution_summary !== current.execution_summary) changedFields.push('execution_summary');
    if (text.learning_notes !== current.learning_notes) changedFields.push('learning_notes');
    if (text.prerequisite_notes !== current.prerequisite_notes) changedFields.push('prerequisite_notes');
    if (text.pronunciation !== current.pronunciation) changedFields.push('pronunciation');
    if (text.operational_notation_source !== current.operational_notation_source) changedFields.push('operational_notation_source');
    if (text.about_derivatives !== current.about_derivatives) changedFields.push('about_derivatives');
    if (text.about_naming_note !== current.about_naming_note) changedFields.push('about_naming_note');
    if (reversePairBase !== (current.reverse_pair_base ?? null))   changedFields.push('reverse_pair_base');
    if (familyOverride !== (current.family_override ?? null))      changedFields.push('family_override');
    if (trickKind !== (current.trick_kind ?? null))                changedFields.push('trick_kind');
    if (reviewAspect !== (current.review_aspect ?? null))          changedFields.push('review_aspect');
    if (terminalCohort !== (current.terminal_cohort ?? null))      changedFields.push('terminal_cohort');
    if (terminalCohortPosition !== (current.terminal_cohort_position ?? null)) changedFields.push('terminal_cohort_position');
    if (text.add_derivation !== current.add_derivation)       changedFields.push('add_derivation');
    if (text.formula_operator !== current.formula_operator)   changedFields.push('formula_operator');
    if (text.expanded_notation !== current.expanded_notation) changedFields.push('expanded_notation');
    if (text.movement_notation_subtitle !== current.movement_notation_subtitle) changedFields.push('movement_notation_subtitle');
    if (text.execution_notation_subtitle !== current.execution_notation_subtitle) changedFields.push('execution_notation_subtitle');
    if (changedFields.length === 0) return { status: 'unchanged' };

    // The row leaving the held-out candidate set is publication, and the ruling
    // for the name resolves with it. Both writes and the audit entry commit
    // together: a published trick whose ruling still reads as an open candidate,
    // or a resolved ruling whose trick never went live, are each a record that
    // contradicts itself, and a second transaction is how that happens.
    const publishing = publicationCrossed(current, { isActive, reviewStatus });

    // The authoring file is written first, carrying only what this save changed.
    // A save that reached only the database would look done and be lost at the
    // next rebuild, so a file that cannot be written refuses the save.
    const submitted: Record<string, string | number | null> = {
      canonical_name: nameForSave, adds, trick_family: family, base_trick: baseTrick,
      category, is_active: isActive, sort_order: sortOrder, review_status: reviewStatus,
      reverse_pair_base: reversePairBase, family_override: familyOverride, trick_kind: trickKind,
      review_aspect: reviewAspect,
      terminal_cohort: terminalCohort, terminal_cohort_position: terminalCohortPosition,
      ...text,
    };
    const savedFields = Object.fromEntries(changedFields.map((field) => [field, submitted[field] ?? null]));

    // A save that publishes also resolves the name's ruling, so the file for that
    // goes with it, and a name ruled to be another trick refuses before any write.
    const publishedRuling = publishing ? rulingForPublication(slug, nameForSave) : null;

    writeFileThenCommit(
      writeAll([
        () => getCuratedAuthoringAdapter().saveTrickFields(slug, savedFields),
        ...(publishedRuling ? [saveRulingResolution(slug, publishedRuling.candidate_id)] : []),
      ]),
      () => {
        transaction(() => {
          freestyleTricks.updateScalars.run(
            nameForSave, adds, text.notation, text.operational_notation,
            family, baseTrick, category, isActive, sortOrder, reviewStatus,
            text.description, text.short_description, text.execution_summary, text.learning_notes,
            text.prerequisite_notes, text.pronunciation, text.operational_notation_source,
            text.about_derivatives, text.about_naming_note, reversePairBase,
            familyOverride, trickKind, reviewAspect, terminalCohort, terminalCohortPosition,
            text.add_derivation, text.formula_operator, text.expanded_notation,
            text.movement_notation_subtitle, text.execution_notation_subtitle, slug,
          );
          const resolvedAdjudication = publishing
            ? resolveAdjudicationOnPublication(slug, nameForSave, actorMemberId)
            : null;
          appendAuditEntry({
            actionType:    'freestyle.trick.updated',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_trick',
            entityId:      slug,
            metadata:      {
              changedFields,
              // The ruling's columns share no name with the trick's, so both sets of
              // changes read as one table on the audit page.
              changes: {
                ...auditChangesBetween({ ...current }, submitted, changedFields).forAudit(),
                ...resolvedAdjudication?.changes,
              },
              published: publishing,
              // Present only when a ruling was resolved, so the trail says which
              // record moved rather than only that a publication happened.
              ...(resolvedAdjudication ? { resolvedAdjudication: resolvedAdjudication.candidateId } : {}),
            },
          });
        });
      },
    );
    return { status: 'saved' };
  },

  // Add one alias to a trick. The alias slug is derived from the submitted display
  // text with the same normalization the pipeline uses, so it is always in the
  // lowercase-underscore form. Rejected (ValidationError, re-rendered inline) when
  // the text is empty or over-long, the type is not a recognized one, the derived
  // slug is empty, or the slug collides: an alias slug may not equal any canonical
  // trick slug (checked across every row regardless of status), a registered
  // modifier or operator, nor an existing alias slug (the global primary key). An
  // alias this trick already has is a repeat only when every submitted field matches
  // it; otherwise the answer says it is already there. The insert and its audit
  // entry commit in one transaction.
  addAlias(trickSlug: string, input: FreestyleAliasInput, actorMemberId: string): CurationLinkOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const trick = freestyleTricks.getForCurationBySlug.get(trickSlug) as CurationEditDbRow | undefined;
    if (!trick) throw new NotFoundError(`No freestyle trick "${trickSlug}"`);

    // Cleaned before the slug is derived from it, so markup in the submitted text
    // can neither reach the stored text nor shape the slug.
    const aliasText = cleanUserText(input.aliasText ?? '', 'single_line', 'aliasText');
    if (!aliasText) {
      throw new ValidationError('Alias text is required.');
    }
    if (aliasText.length > ALIAS_TEXT_MAX) {
      throw new ValidationError(ALIAS_TEXT_TOO_LONG);
    }

    const aliasType = (input.aliasType ?? '').trim();
    if (!ALIAS_TYPES.includes(aliasType)) {
      throw new ValidationError('Choose an alias type.');
    }

    const aliasSlug = trickNameToSlug(aliasText);
    if (!aliasSlug) {
      throw new ValidationError('Alias text must contain at least one letter or number.');
    }

    // An alias may never equal a canonical trick slug, active or not.
    if (freestyleTricks.getForCurationBySlug.get(aliasSlug)) {
      throw new ValidationError(`"${aliasSlug}" is already a canonical trick slug, so it cannot be an alias.`);
    }

    // alias_slug is the global primary key: reject a duplicate distinctly from a
    // slug already owned by a different trick.
    const existing = freestyleTrickAliases.getByAliasSlug.get(aliasSlug) as FullAliasDbRow | undefined;
    if (existing && existing.trick_slug !== trickSlug) {
      throw new ValidationError(`"${aliasSlug}" is already an alias of another trick ("${existing.trick_slug}").`);
    }
    if (!existing && isModifierOrOperatorSlug(aliasSlug)) {
      throw new ValidationError(`"${aliasSlug}" is already a modifier or operator slug, so it cannot be an alias.`);
    }

    const aliasDisplay = displayDefaultForAliasType(aliasType);

    // A new alias may cite a real source or none. None is not a gap to be filled
    // later: it is the ordinary case of a curator asserting an alias on their own
    // authority, and it says nothing about who owns the row, which is always the
    // curator here.
    const sourceId = (input.sourceId ?? '').trim() || null;
    if (sourceId !== null && !freestyleTrickSources.getById.get(sourceId)) {
      throw new ValidationError('Choose a source that exists, or none.');
    }
    const provenanceNote = cleanUserText(input.provenanceNote ?? '', 'multi_line', 'provenanceNote') || null;
    if ((provenanceNote ?? '').length > ALIAS_PROVENANCE_NOTE_MAX) {
      throw new ValidationError(
        `The provenance note must be ${ALIAS_PROVENANCE_NOTE_MAX} characters or fewer.`);
    }

    if (existing) {
      const heldText = `"${aliasSlug}" is already an alias of this trick.`;
      const identical = aliasText === existing.alias_text
        && aliasType === existing.alias_type
        && sourceId === (existing.source_id ?? null)
        && provenanceNote === existing.provenance_note;
      if (!identical) return { ending: 'already_held', text: heldText };
      return linkRepeat(
        actorMemberId, 'freestyle.trick_alias.created', 'freestyle.trick_alias.deleted',
        'freestyle_trick_alias', aliasSlug, heldText, CURATION_SUCCESS.aliasAdded,
      );
    }

    try {
      writeFileThenCommit(
        saveAlias(aliasSlug, trickSlug, {
          alias_text: aliasText, alias_type: aliasType, alias_display: aliasDisplay,
          display_reason: null, source_id: sourceId, provenance_note: provenanceNote,
        }),
        () => transaction(() => {
          freestyleTrickAliases.insert.run(
            aliasSlug, aliasText, trickSlug, aliasType, aliasDisplay,
            sourceId, provenanceNote);
          appendAuditEntry({
            actionType:    'freestyle.trick_alias.created',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_trick_alias',
            entityId:      aliasSlug,
            metadata:      { trickSlug, aliasSlug, aliasText, aliasType, aliasDisplay },
          });
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new ValidationError(`"${aliasSlug}" is already an alias.`);
      }
      throw err;
    }
    return { ending: 'advance', text: CURATION_SUCCESS.aliasAdded };
  },

  // Set an existing alias's semantic class and its public-display state. Both
  // fields decide whether the alias reaches a reader, so both are editable here:
  // the class is the judgement (nickname, superseded name, abbreviation,
  // decomposition, positional marker, misspelling) and the display state follows
  // it, a curator setting the two against each other only where a trick's page
  // genuinely needs the exception. Rejected (ValidationError) when the class is not
  // a stored one. Unknown or wrong-trick alias is a NotFoundError (mapped to 404).
  // The update and its audit entry, carrying both the previous and the new values,
  // commit in one transaction. A submit that changes nothing on a row already
  // maintained here writes nothing.
  updateAlias(
    trickSlug: string,
    aliasSlug: string,
    input: FreestyleAliasClassInput,
    actorMemberId: string,
  ): CurationActionOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const existing = freestyleTrickAliases.getByAliasSlug.get(aliasSlug) as FullAliasDbRow | undefined;
    if (!existing || existing.trick_slug !== trickSlug) {
      throw new NotFoundError(`No alias "${aliasSlug}" on trick "${trickSlug}"`);
    }

    const aliasType = (input.aliasType ?? '').trim();
    if (!ALIAS_TYPES.includes(aliasType)) {
      throw new ValidationError('Choose an alias type.');
    }
    const aliasDisplay = aliasDisplayFrom(input.aliasDisplay);

    // A publication state that follows the class needs no defending. One set
    // against it is a judgement the class cannot record, and an unexplained one
    // is indistinguishable later from a mistake: the curated overrides all carry
    // a reason by convention, and this is where that convention becomes a rule,
    // because after cutover this surface is the only writer.
    const diverges = aliasDisplay !== displayDefaultForAliasType(aliasType);
    const submittedReason = textToStore(
      input.divergenceReason, cleanUserText(input.divergenceReason ?? '', 'multi_line', 'divergenceReason'),
      existing.display_reason, 'multi_line') ?? '';
    // An existing reason still standing is the row's own explanation, so leaving
    // the field untouched on an unrelated edit is not an unexplained exception.
    const reason = hasVisibleCharacter(submittedReason) ? submittedReason : (diverges ? existing.display_reason ?? '' : '');
    if (diverges && (!hasVisibleCharacter(reason) || reason.trim().length < ALIAS_REASON_MIN)) {
      throw new ValidationError(
        aliasDisplay === 1
          ? 'Publishing an alias whose class would keep it hidden needs a reason saying why this trick needs it beside the name.'
          : 'Holding back an alias whose class would publish it needs a reason saying why a reader should not see it.',
      );
    }
    if (reason.length > ALIAS_REASON_MAX) {
      throw new ValidationError(`The reason must be ${ALIAS_REASON_MAX} characters or fewer.`);
    }
    // Agreeing with the class clears any reason a previous exception left, so a
    // stale explanation cannot outlive the exception it explained. It reaches the
    // reason only: provenance is a different fact, and clearing it here would
    // erase where an alias came from every time somebody adjusted its class.
    const displayReason = diverges ? reason : null;

    // Provenance changes only when the curator edits it. A field the form did not
    // submit is absent rather than empty, and absent means "leave it as it was";
    // the empty string is a deliberate choice, and on the source it means the
    // curator is asserting the alias on nobody else's authority.
    const sourceId = input.sourceId === undefined
      ? existing.source_id
      : (input.sourceId.trim() || null);
    if (sourceId !== null && !freestyleTrickSources.getById.get(sourceId)) {
      throw new ValidationError('Choose a source that exists, or none.');
    }
    const provenanceNote = input.provenanceNote === undefined
      ? existing.provenance_note
      : textToStore(
        input.provenanceNote, nullIfEmpty(cleanUserText(input.provenanceNote, 'multi_line', 'provenanceNote')),
        existing.provenance_note, 'multi_line');
    if ((provenanceNote ?? '').length > ALIAS_PROVENANCE_NOTE_MAX) {
      throw new ValidationError(
        `The provenance note must be ${ALIAS_PROVENANCE_NOTE_MAX} characters or fewer.`);
    }

    // Saving a row already maintained here as it stands changes nothing. A committed
    // row is still written, because saving it is how a curator takes it over.
    if (existing.alias_origin_producer === 'curator-application'
        && aliasType === existing.alias_type
        && aliasDisplay === existing.alias_display
        && displayReason === existing.display_reason
        && sourceId === (existing.source_id ?? null)
        && provenanceNote === existing.provenance_note) {
      return { ending: 'own_repeat', text: CURATION_SUCCESS.aliasSaved };
    }

    writeFileThenCommit(saveAlias(aliasSlug, trickSlug, {
      alias_text: existing.alias_text, alias_type: aliasType, alias_display: aliasDisplay,
      display_reason: displayReason, source_id: sourceId, provenance_note: provenanceNote,
    }), () => transaction(() => {
      freestyleTrickAliases.updateClassForTrick.run(
        aliasType, aliasDisplay, displayReason, sourceId, provenanceNote,
        aliasSlug, trickSlug);
      appendAuditEntry({
        actionType:    'freestyle.trick_alias.updated',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_trick_alias',
        entityId:      aliasSlug,
        metadata:      {
          trickSlug,
          aliasSlug,
          aliasText:          existing.alias_text,
          aliasType,
          aliasDisplay,
          previousAliasType:    existing.alias_type,
          previousAliasDisplay: existing.alias_display,
          // Recorded on the entry as well as the row: the row keeps only the
          // standing reason, while the log keeps the one given at the time.
          divergesFromClass:    diverges,
          divergenceReason:     displayReason,
          previousDivergenceReason: existing.display_reason,
          // Provenance and ownership travel on the entry too, because this edit
          // is what moves the row out of committed authority and the trail should
          // say so rather than leaving it to be inferred from a later refresh.
          sourceId,
          provenanceNote,
          previousSourceId:       existing.source_id,
          previousProvenanceNote: existing.provenance_note,
          previousOwner:          existing.alias_origin_producer,
          owner:                  'curator-application',
        },
      });
    }));
    return { ending: 'advance', text: CURATION_SUCCESS.aliasSaved };
  },

  // Remove one alias from a trick. Scoped to the trick both in the ownership check
  // and in the delete statement, so an edit page cannot remove another trick's
  // alias. The delete and its audit entry (carrying the removed text and type, so
  // the change is recoverable) commit in one transaction. Unknown or wrong-trick
  // alias is a NotFoundError (mapped to 404).
  removeAlias(trickSlug: string, aliasSlug: string, actorMemberId: string): CurationActionOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const existing = freestyleTrickAliases.getByAliasSlug.get(aliasSlug) as FullAliasDbRow | undefined;
    if (!existing || existing.trick_slug !== trickSlug) {
      // This actor's own removal of the alias from this trick: their repeat has
      // nothing left to remove, and reports that removal's success.
      if (ownAliasRemovalStands(trickSlug, aliasSlug, actorMemberId)) {
        return { ending: 'own_repeat', text: CURATION_SUCCESS.aliasRemoved };
      }
      throw new NotFoundError(`No alias "${aliasSlug}" on trick "${trickSlug}"`);
    }

    writeFileThenCommit(saveAlias(aliasSlug, trickSlug, null), () => transaction(() => {
      freestyleTrickAliases.deleteForTrick.run(aliasSlug, trickSlug);
      appendAuditEntry({
        actionType:    'freestyle.trick_alias.deleted',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_trick_alias',
        entityId:      aliasSlug,
        metadata:      {
          trickSlug,
          aliasSlug,
          aliasText:        existing.alias_text,
          aliasType:        existing.alias_type,
          aliasDisplay:     existing.alias_display,
          divergenceReason: existing.display_reason,
          sourceId:         existing.source_id,
          provenanceNote:   existing.provenance_note,
          owner:            existing.alias_origin_producer,
        },
      });
    }));
    return { ending: 'advance', text: CURATION_SUCCESS.aliasRemoved };
  },

  // Attach one existing registry source to a trick. Rejected (ValidationError,
  // re-rendered inline) when no source is chosen, the id is not a registry source,
  // or the asserted ADD is neither empty nor a whole number. A source the trick is
  // already linked to saves nothing: the curator's own identical submit repeats its
  // outcome, and one with other details is told the link stands. external_url is trimmed to NULL when
  // blank; external_ref, asserted_notation, asserted_category, and notes stay unset
  // in this surface (notes is saved as null, so the save file records the row whole). The insert and its audit entry commit in one transaction.
  // Creating new registry sources is not part of this surface.
  attachSource(trickSlug: string, input: FreestyleSourceLinkInput, actorMemberId: string): CurationLinkOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const trick = freestyleTricks.getForCurationBySlug.get(trickSlug) as CurationEditDbRow | undefined;
    if (!trick) throw new NotFoundError(`No freestyle trick "${trickSlug}"`);

    const sourceId = (input.sourceId ?? '').trim();
    const source = (freestyleTrickSources.listAll.all() as SourceRegistryRow[]).find((r) => r.id === sourceId);
    if (!source) {
      throw new ValidationError('Choose a source from the list.');
    }

    const externalUrl = emptyToNull(input.externalUrl);
    const assertedRaw = (input.assertedAdds ?? '').trim();
    if (assertedRaw !== '' && !/^\d+$/.test(assertedRaw)) {
      throw new ValidationError('Asserted ADD must be empty or a whole number.');
    }
    const assertedAdds = assertedRaw === '' ? null : parseInt(assertedRaw, 10);

    const held = freestyleTrickSourceLinks.getLink.get(trickSlug, sourceId) as SourceLinkKeyDbRow | undefined;
    if (held) {
      const heldText = `This trick is already linked to "${source.source_label}".`;
      if (externalUrl !== (held.external_url ?? null) || assertedAdds !== (held.asserted_adds ?? null)) {
        return { ending: 'already_held', text: heldText };
      }
      return linkRepeat(
        actorMemberId, 'freestyle.trick_source_link.created', 'freestyle.trick_source_link.deleted',
        'freestyle_trick_source_link', `${trickSlug}:${sourceId}`, heldText, CURATION_SUCCESS.sourceAttached,
      );
    }

    try {
      writeFileThenCommit(
        saveSourceLink(trickSlug, sourceId, {
          external_url: externalUrl, asserted_adds: assertedAdds, asserted_notation: null, notes: null,
        }),
        () => transaction(() => {
          freestyleTrickSourceLinks.insert.run(trickSlug, sourceId, externalUrl, assertedAdds);
          appendAuditEntry({
            actionType:    'freestyle.trick_source_link.created',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_trick_source_link',
            entityId:      `${trickSlug}:${sourceId}`,
            metadata:      { trickSlug, sourceId, externalUrl, assertedAdds },
          });
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new ValidationError(`This trick is already linked to "${source.source_label}".`);
      }
      throw err;
    }
    return { ending: 'advance', text: CURATION_SUCCESS.sourceAttached };
  },

  // Detach one source link from a trick. getLink is keyed on both the trick and
  // the source, so an unknown or wrong-trick link is a NotFoundError (mapped to
  // 404) and an edit page can never detach another trick's link. The delete and
  // its audit entry (carrying the removed link's fields for recovery) commit in
  // one transaction.
  detachSource(trickSlug: string, sourceId: string, actorMemberId: string): CurationActionOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const link = freestyleTrickSourceLinks.getLink.get(trickSlug, sourceId) as SourceLinkKeyDbRow | undefined;
    if (!link) {
      // This actor's own detach of the source from this trick: their repeat has
      // nothing left to detach, and reports that detach's success.
      const ownDetach = findStandingOwnAct(
        actorMemberId, 'freestyle.trick_source_link.deleted', 'freestyle.trick_source_link.created',
        'freestyle_trick_source_link', `${trickSlug}:${sourceId}`,
      );
      if (ownDetach) return { ending: 'own_repeat', text: CURATION_SUCCESS.sourceDetached };
      throw new NotFoundError(`No source link "${sourceId}" on trick "${trickSlug}"`);
    }

    writeFileThenCommit(saveSourceLink(trickSlug, sourceId, null), () => transaction(() => {
      freestyleTrickSourceLinks.deleteForTrick.run(trickSlug, sourceId);
      appendAuditEntry({
        actionType:    'freestyle.trick_source_link.deleted',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_trick_source_link',
        entityId:      `${trickSlug}:${sourceId}`,
        metadata:      {
          trickSlug,
          sourceId,
          externalUrl:      link.external_url,
          externalRef:      link.external_ref,
          assertedAdds:     link.asserted_adds,
          assertedNotation: link.asserted_notation,
          assertedCategory: link.asserted_category,
          notes:            link.notes,
        },
      });
    }));
    return { ending: 'advance', text: CURATION_SUCCESS.sourceDetached };
  },

  // Attach one registry modifier to a trick at an apply order. The apply order
  // defaults to 1 when blank (the schema default), and the resolved integer is
  // what is stored and audited. Rejected (ValidationError, re-rendered inline)
  // when no modifier is chosen, the slug is not a registry modifier, the apply
  // order is not a whole number of 1 or more, or the exact triple (trick,
  // modifier, apply order) is already linked. The same modifier at a different
  // apply order is allowed. The insert and its audit entry commit in one
  // transaction. The modifier registry itself is not edited here.
  attachModifier(trickSlug: string, input: FreestyleModifierLinkInput, actorMemberId: string): CurationLinkOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const trick = freestyleTricks.getForCurationBySlug.get(trickSlug) as CurationEditDbRow | undefined;
    if (!trick) throw new NotFoundError(`No freestyle trick "${trickSlug}"`);

    const modifierSlug = (input.modifierSlug ?? '').trim();
    const modifier = freestyleTrickModifiers.getBySlug.get(modifierSlug) as ModifierRegistryRow | undefined;
    if (!modifier) {
      throw new ValidationError('Choose a modifier from the list.');
    }

    const orderRaw = (input.applyOrder ?? '').trim();
    let applyOrder: number;
    if (orderRaw === '') {
      applyOrder = 1;
    } else if (/^\d+$/.test(orderRaw) && parseInt(orderRaw, 10) >= 1) {
      applyOrder = parseInt(orderRaw, 10);
    } else {
      throw new ValidationError('Apply order must be a whole number of 1 or more.');
    }

    if (freestyleTrickModifierLinks.getLink.get(trickSlug, modifierSlug, applyOrder)) {
      return linkRepeat(
        actorMemberId, 'freestyle.trick_modifier_link.created', 'freestyle.trick_modifier_link.deleted',
        'freestyle_trick_modifier_link', `${trickSlug}:${modifierSlug}:${applyOrder}`,
        `"${modifier.modifier_name}" is already linked at apply order ${applyOrder}.`,
        CURATION_SUCCESS.modifierAttached,
      );
    }

    try {
      writeFileThenCommit(saveModifierLink(trickSlug, modifierSlug, applyOrder, false), () => transaction(() => {
        freestyleTrickModifierLinks.insert.run(trickSlug, modifierSlug, applyOrder);
        appendAuditEntry({
          actionType:    'freestyle.trick_modifier_link.created',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_trick_modifier_link',
          entityId:      `${trickSlug}:${modifierSlug}:${applyOrder}`,
          metadata:      { trickSlug, modifierSlug, applyOrder, modifierName: modifier.modifier_name },
        });
      }));
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new ValidationError(`"${modifier.modifier_name}" is already linked at apply order ${applyOrder}.`);
      }
      throw err;
    }
    return { ending: 'advance', text: CURATION_SUCCESS.modifierAttached };
  },

  // Detach one modifier link from a trick. Keyed on the full triple (trick,
  // modifier, apply order), so an unknown or wrong-trick link is a NotFoundError
  // (mapped to 404) and an edit page can never detach a different link. The delete
  // and its audit entry commit in one transaction.
  detachModifier(trickSlug: string, modifierSlug: string, applyOrder: number, actorMemberId: string): CurationActionOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const link = freestyleTrickModifierLinks.getLink.get(trickSlug, modifierSlug, applyOrder) as ModifierLinkKeyDbRow | undefined;
    if (!link) {
      throw new NotFoundError(`No modifier link "${modifierSlug}" at apply order ${applyOrder} on trick "${trickSlug}"`);
    }

    writeFileThenCommit(saveModifierLink(trickSlug, modifierSlug, applyOrder, true), () => transaction(() => {
      freestyleTrickModifierLinks.deleteForTrick.run(trickSlug, modifierSlug, applyOrder);
      appendAuditEntry({
        actionType:    'freestyle.trick_modifier_link.deleted',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_trick_modifier_link',
        entityId:      `${trickSlug}:${modifierSlug}:${applyOrder}`,
        metadata:      { trickSlug, modifierSlug, applyOrder },
      });
    }));
    return { ending: 'advance', text: CURATION_SUCCESS.modifierDetached };
  },

  // The dictionary provenance-source registry: the existing registry rows plus the
  // create form. This is the trick-dictionary provenance registry (who or what
  // asserted a trick's existence, ADD, or notation), distinct from the separate
  // media-source registry. Read-only; no persona guard on the read. `opts` re-renders
  // the create form after a validation failure with the submitted values and error.
  getSourceRegistryPage(
    opts: {
      submitted?: FreestyleSourceInput; error?: string; fieldErrors?: Record<string, string>;
      outcome?: OutcomeNoticeView | null;
    } = {},
  ): PageViewModel<FreestyleSourceRegistryContent> {
    const dbRows = freestyleTrickSources.listForCuration.all() as SourceCurationDbRow[];
    const rows: FreestyleSourceRegistryRow[] = dbRows.map((r) => ({
      id:          r.id,
      sourceType:  r.source_type,
      sourceLabel: r.source_label,
      sourceUrl:   r.source_url ?? '',
      retrievedAt: formatUtcTimestamp(r.retrieved_at),
      notes:       r.notes ?? '',
    }));
    const submitted = opts.submitted ?? {};
    const typeOptions: FilterOption[] = SOURCE_TYPES.map((t) => ({
      value: t, label: t, selected: submitted.sourceType === t,
    }));

    return {
      seo:  { title: 'Freestyle Sources' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_sources', title: 'Dictionary Provenance Source Creation',
        instructions: {
          what: 'Creates a source for the Trick Dictionary: who or what asserted that a trick exists, or gave its ADD or its notation.',
          why: 'So a new source can be cited when it is linked to a trick.',
          how: 'Fill in the new source, including its permanent id, and save.',
          headsUp: [
            'A source\'s id is permanent, and sources cannot be edited or deleted here.',
            'This is not the media-source registry.',
            'Creating a source is recorded in the audit log.',
          ],
        },
      },
      content: {
        rows,
        totalCount: rows.length,
        hasRows: rows.length > 0,
        typeOptions,
        submitted,
        retrievedAtValue: (submitted.retrievedAt ?? '').trim() || new Date().toISOString(),
        error: opts.error,
        fieldErrors: opts.fieldErrors ?? {},
        outcome: opts.outcome ?? null,
      },
    };
  },

  // Create one dictionary provenance-source row. The curator supplies the id, which
  // becomes the permanent primary key the trick-to-source links reference, so it is
  // shape-validated and must be unique; a duplicate is rejected distinctly. The
  // source type must be one of the documented values, the label is required, and the
  // retrieval timestamp is required in the ISO-8601 UTC form the existing rows use
  // (never silently defaulted, since it is provenance that may describe an earlier
  // retrieval). URL and notes are optional. The insert and its audit entry commit in
  // one transaction behind the persona guard; no other row is created or edited.
  createSource(input: FreestyleSourceInput, actorMemberId: string): CurationActionOutcome {
    assertActorMayCurateFreestyle(actorMemberId);

    const id = (input.id ?? '').trim();
    if (!id) {
      throw new ValidationError('Source ID is required.');
    }
    if (id.length > SOURCE_ID_MAX) {
      throw new ValidationError(`Source ID must be ${SOURCE_ID_MAX} characters or fewer.`);
    }
    if (!SOURCE_ID_PATTERN.test(id)) {
      throw new ValidationError('Source ID may use only lowercase letters, digits, hyphens, and underscores, and must begin and end with a letter or digit.');
    }
    if (freestyleTrickSources.getById.get(id)) {
      throw new ValidationError(`Source ID "${id}" already exists. A source ID is a permanent identifier and must be unique.`);
    }

    const sourceType = (input.sourceType ?? '').trim();
    if (!SOURCE_TYPES.includes(sourceType)) {
      throw new ValidationError('Choose a source type from the list.');
    }

    const sourceLabel = cleanUserText(input.sourceLabel ?? '', 'single_line', 'sourceLabel');
    if (!hasVisibleCharacter(sourceLabel)) {
      throw new ValidationError('Source label is required.');
    }
    if (sourceLabel.length > SOURCE_LABEL_MAX) {
      throw new ValidationError(`Source label must be ${SOURCE_LABEL_MAX} characters or fewer.`);
    }

    const retrievedAt = (input.retrievedAt ?? '').trim();
    if (!retrievedAt) {
      throw new ValidationError('A retrieval timestamp is required.');
    }
    // A day the month does not have still parses, rolled over into the next month,
    // so the date read back must be the date typed.
    const retrievedTime = SOURCE_RETRIEVED_AT_PATTERN.test(retrievedAt) ? Date.parse(retrievedAt) : Number.NaN;
    if (Number.isNaN(retrievedTime) || new Date(retrievedTime).toISOString() !== retrievedAt) {
      throw new ValidationError('The retrieval timestamp must be an ISO-8601 UTC value such as 2026-04-20T00:00:00.000Z.');
    }

    const sourceUrl = (input.sourceUrl ?? '').trim();
    if (sourceUrl.length > SOURCE_URL_MAX) {
      throw new ValidationError(`Source URL must be ${SOURCE_URL_MAX} characters or fewer.`);
    }
    const notes = cleanUserText(input.notes ?? '', 'multi_line', 'notes');
    if (notes.length > SOURCE_NOTES_MAX) {
      throw new ValidationError(`Notes must be ${SOURCE_NOTES_MAX} characters or fewer.`);
    }

    try {
      writeFileThenCommit(
        () => getCuratedAuthoringAdapter().saveItem('sources', id, {
          id, source_type: sourceType, source_label: sourceLabel, source_url: sourceUrl || null,
          retrieved_at: retrievedAt, notes: notes || null,
        }),
        () => transaction(() => {
          freestyleTrickSources.insert.run(id, sourceType, sourceLabel, sourceUrl || null, retrievedAt, notes || null);
          appendAuditEntry({
            actionType:    'freestyle.trick_source.created',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_trick_source',
            entityId:      id,
            metadata:      { id, sourceType, sourceLabel },
          });
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new ValidationError(`Source ID "${id}" already exists.`);
      }
      throw err;
    }
    return { ending: 'advance', text: CURATION_SUCCESS.sourceCreated };
  },

  // The modifier registry: every modifier with its ADD and type, and the form
  // that creates one. A failed create re-renders with the submitted values.
  getModifierRegistryPage(
    opts: {
      submitted?: FreestyleModifierInput; error?: string; fieldErrors?: Record<string, string>;
      outcome?: OutcomeNoticeView | null;
    } = {},
  ): PageViewModel<FreestyleModifierRegistryContent> {
    const rows = (freestyleTrickModifiers.listAll.all() as ModifierDbRow[]).map((r) => ({
      slug:      r.slug,
      name:      r.modifier_name,
      addBonus:  r.add_bonus,
      typeLabel: MODIFIER_TYPE_LABEL[r.modifier_type] ?? r.modifier_type,
      editHref:  `/admin/freestyle/modifiers/${r.slug}/edit`,
    }));
    const submitted = opts.submitted ?? {};
    return {
      seo:  { title: 'Freestyle Modifiers' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_modifiers', title: 'Freestyle Modifiers',
        instructions: {
          what: 'Lists every freestyle modifier with its ADD, and creates a new one.',
          why: 'A modifier\'s ADD is scored on every trick that links it, so the registry is where it is kept and changed.',
          how: 'Fill in the new modifier and save, or open one below to edit it.',
          headsUp: [
            'A modifier\'s slug is permanent once it is created.',
            'A new modifier\'s ADD is live on every public page as soon as a trick links it.',
            'Creating or editing a modifier is recorded in the audit log.',
          ],
        },
      },
      content: {
        rows,
        hasRows: rows.length > 0,
        typeOptions: modifierTypeOptions(submitted.modifierType),
        submitted,
        error: opts.error,
        fieldErrors: opts.fieldErrors ?? {},
        outcome: opts.outcome ?? null,
      },
    };
  },

  // The edit form for one modifier. Throws NotFoundError for an unknown slug.
  getModifierEditPage(
    slug: string,
    opts: { submitted?: FreestyleModifierInput; error?: string; fieldErrors?: Record<string, string> } = {},
  ): PageViewModel<FreestyleModifierEditContent> {
    const row = freestyleTrickModifiers.getBySlug.get(slug) as ModifierDbRow | undefined;
    if (!row) throw new NotFoundError(`No freestyle modifier "${slug}"`);
    const submitted: FreestyleModifierInput = opts.submitted ?? {
      modifierName: row.modifier_name,
      addBonus:     String(row.add_bonus),
      modifierType: row.modifier_type,
      notes:        row.notes ?? '',
      beginnerNote: row.beginner_note ?? '',
      browseGroup:       row.browse_group ?? '',
      browseOrder:       row.browse_order === null ? '' : String(row.browse_order),
      browseFullSection: row.browse_full_section === 1 ? '1' : '',
    };
    return {
      seo:  { title: `Edit Modifier ${trickDisplayName(row.modifier_name)}` },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_modifier_edit', title: `Edit Modifier ${trickDisplayName(row.modifier_name)}`,
        instructions: {
          what: 'Edits one freestyle modifier: its name, ADD, type and notes.',
          why: 'So the modifier vocabulary is kept in the running application.',
          how: 'Change the fields and save. An ADD change asks you to confirm it first.',
          headsUp: [
            'An ADD change is live at once on every trick that links this modifier.',
            'This never changes a trick\'s own stored ADD; correct any trick the confirm page lists in the trick editor.',
          ],
        },
      },
      content: {
        slug:        row.slug,
        formAction:  `/admin/freestyle/modifiers/${row.slug}/edit`,
        cancelHref:  '/admin/freestyle/modifiers',
        submitted,
        typeOptions: modifierTypeOptions(submitted.modifierType),
        browseGroupOptions:       browseGroupOptions(submitted.browseGroup),
        browseFullSectionChecked: submitted.browseFullSection === '1',
        error:       opts.error,
        fieldErrors: opts.fieldErrors ?? {},
      },
    };
  },

  // Create one modifier. The slug is permanent and must not collide with any
  // modifier, trick or alias slug, nor be a word the notation renderer reads as
  // something else. The registry row, its save file and its audit entry land
  // together behind the persona guard.
  createModifier(input: FreestyleModifierInput, actorMemberId: string): CurationActionOutcome {
    assertActorMayCurateFreestyle(actorMemberId);
    const slug = (input.slug ?? '').trim();
    if (!slug) throw new ValidationError('Modifier slug is required.');
    if (!MODIFIER_SLUG_PATTERN.test(slug)) {
      throw new ValidationError('Modifier slug may use only lowercase letters, digits and underscores, and must begin with a letter.');
    }
    if (freestyleTrickModifiers.getBySlug.get(slug)) {
      throw new ValidationError(`A modifier "${slug}" already exists.`);
    }
    if (freestyleTricks.getForCurationBySlug.get(slug) || freestyleTrickAliases.getByAliasSlug.get(slug)) {
      throw new ValidationError(`"${slug}" is already a trick or alias slug, so it cannot also be a modifier.`);
    }
    if (isFixedNotationWord(slug)) {
      throw new ValidationError(`"${slug}" is a word notation already reads as something else, so notation would never show it as this modifier.`);
    }
    const fields = validateModifierFields(input);
    try {
      writeFileThenCommit(
        () => getCuratedAuthoringAdapter().saveItem('modifiers', slug, modifierSaveBody(slug, fields)),
        () => transaction(() => {
          freestyleTrickModifiers.insert.run(
            slug, fields.name, fields.addBonus, fields.addBonus, fields.type, fields.notes,
            fields.beginnerNote, new Date().toISOString(),
          );
          appendAuditEntry({
            actionType:    'freestyle.modifier.created',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_modifier',
            entityId:      slug,
            metadata:      { slug, addBonus: fields.addBonus, modifierType: fields.type },
          });
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) throw new ValidationError(`A modifier "${slug}" already exists.`);
      throw err;
    }
    return { ending: 'advance', text: CURATION_SUCCESS.modifierCreated };
  },

  // Edit one modifier. A change to its ADD is not saved until it comes back
  // confirmed: the first submit returns the confirm page, listing every linked
  // trick whose stored ADD matches its computed ADD now and would not after. A
  // trick's own ADD is never rewritten here. Throws NotFoundError for an unknown
  // slug and ValidationError on bad input.
  updateModifier(
    slug: string,
    input: FreestyleModifierInput,
    actorMemberId: string,
    opts: { confirmed: boolean },
  ): UpdateModifierResult {
    const current = freestyleTrickModifiers.getBySlug.get(slug) as ModifierDbRow | undefined;
    if (!current) throw new NotFoundError(`No freestyle modifier "${slug}"`);
    const typed = validateModifierFields(input);
    const fields: ModifierFields = {
      ...typed,
      name:         textToStore(input.modifierName, typed.name, current.modifier_name, 'single_line'),
      notes:        textToStore(input.notes, typed.notes, current.notes, 'multi_line'),
      beginnerNote: textToStore(input.beginnerNote, typed.beginnerNote, current.beginner_note, 'single_line'),
    };

    const changed: string[] = [];
    if (fields.name !== current.modifier_name) changed.push('modifier_name');
    if (fields.addBonus !== current.add_bonus) changed.push('add_bonus');
    if (fields.type !== current.modifier_type) changed.push('modifier_type');
    if (fields.notes !== (current.notes ?? null)) changed.push('notes');
    if (fields.beginnerNote !== (current.beginner_note ?? null)) changed.push('beginner_note');
    if (fields.browseGroup !== current.browse_group) changed.push('browse_group');
    if (fields.browseOrder !== current.browse_order) changed.push('browse_order');
    if (fields.browseFullSection !== (current.browse_full_section === 1)) changed.push('browse_full_section');
    if (changed.length === 0) return { status: 'unchanged' };

    const addChanged = changed.includes('add_bonus');
    // The confirm page writes nothing, so the persona guard sits on the save.
    if (addChanged && !opts.confirmed) {
      return { status: 'confirm', page: modifierConfirmPage(current, fields, input) };
    }

    assertActorMayCurateFreestyle(actorMemberId);
    writeFileThenCommit(
      () => getCuratedAuthoringAdapter().saveItem('modifiers', slug, modifierSaveBody(slug, fields)),
      () => transaction(() => {
        freestyleTrickModifiers.update.run(
          fields.name, fields.addBonus, fields.addBonus, fields.type, fields.notes,
          fields.beginnerNote, fields.browseGroup, fields.browseOrder, fields.browseFullSection ? 1 : 0, slug,
        );
        appendAuditEntry({
          actionType:    'freestyle.modifier.updated',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_modifier',
          entityId:      slug,
          metadata:      {
            slug, changedFields: changed,
            changes: auditChangesBetween({ ...current }, modifierSaveBody(slug, fields), changed).forAudit(),
          },
        });
      }),
    );
    return { status: 'saved', text: CURATION_SUCCESS.modifierSaved };
  },

  // The family roster: every family with its tier and parent, each linking to its
  // edit form. Families are edited, never created or deleted, here.
  getFamilyListPage(): PageViewModel<FreestyleFamilyListContent> {
    const records = familyRecords();
    const nameOf = new Map(records.map((r) => [r.slug, r.displayName] as const));
    const rows = records.map((r) => ({
      slug:        r.slug,
      name:        r.displayName,
      tierLabel:   FAMILY_TIER_LABELS[r.tier],
      parentName:  r.parentSlug === null ? '' : (nameOf.get(r.parentSlug) ?? r.parentSlug),
      sortOrder:   r.sortOrder,
      editHref:    `/admin/freestyle/families/${r.slug}/edit`,
    }));
    return {
      seo:  { title: 'Freestyle Families' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_families', title: 'Freestyle Families',
        instructions: {
          what: 'Lists every freestyle trick family with its tier and parent, in display order.',
          why: 'How families are named, grouped and taught is kept in the running application.',
          how: 'Open a family to edit it.',
          headsUp: [
            'Which tricks belong to a family is set on each trick, not here.',
            'Editing a family is recorded in the audit log.',
          ],
        },
      },
      content: { rows, hasRows: rows.length > 0 },
    };
  },

  // The edit form for one family. Throws NotFoundError for an unknown slug.
  getFamilyEditPage(
    slug: string,
    opts: { submitted?: FreestyleFamilyInput; errors?: string[]; fieldErrors?: Record<string, string>; saved?: boolean } = {},
  ): PageViewModel<FreestyleFamilyEditContent> {
    const record = familyRecord(slug);
    if (!record) throw new NotFoundError(`No freestyle family "${slug}"`);
    const submitted: FreestyleFamilyInput = opts.submitted ?? familyInputOf(record);
    const parentOptions: FilterOption[] = [
      { value: '', label: 'None (a root family)', selected: (submitted.parentSlug ?? '') === '' },
      ...familyRecords()
        .filter((r) => r.parentSlug === null && r.tier === 'family_parent' && r.slug !== slug)
        .map((r) => ({ value: r.slug, label: r.displayName, selected: submitted.parentSlug === r.slug })),
    ];
    return {
      seo:  { title: `Edit Family ${record.displayName}` },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_family_edit', title: `Edit Family ${record.displayName}`,
        instructions: {
          what: 'Edits one freestyle family: its name, parent, tier, display order and the teaching text its page shows.',
          why: 'So how families are named, grouped and taught is kept in the running application.',
          how: 'Change the fields and save. List fields take one entry per line.',
          headsUp: [
            'Moving a family to minor lineage takes down its page and every link to it.',
            'A family parent that has branches cannot be moved to minor lineage.',
            'The slug is permanent.',
          ],
        },
      },
      content: {
        slug:          record.slug,
        formAction:    `/admin/freestyle/families/${record.slug}/edit`,
        cancelHref:    '/admin/freestyle/families',
        submitted,
        parentOptions,
        tierOptions:   FAMILY_TIERS.map((t) => ({ value: t, label: FAMILY_TIER_LABELS[t], selected: submitted.tier === t })),
        errors:        opts.errors ?? [],
        hasErrors:     (opts.errors ?? []).length > 0,
        fieldErrors:   opts.fieldErrors ?? {},
        saved:         opts.saved === true,
      },
    };
  },

  // Edit one family. Every field is validated, and the edited roster must still
  // meet the family rules; any rule the edit would break refuses the save with
  // every reason. An unchanged submit writes nothing. The row, its folded labels,
  // its save file and its audit entry land together behind the persona guard.
  // Throws NotFoundError for an unknown slug and ValidationError on bad input.
  updateFamily(slug: string, input: FreestyleFamilyInput, actorMemberId: string): UpdateFamilyResult {
    const current = familyRecord(slug);
    if (!current) throw new NotFoundError(`No freestyle family "${slug}"`);
    const typed = validateFamilyFields(input);
    const fields: FamilyFields = {
      ...typed,
      displayName:          textToStore(input.displayName, typed.displayName, current.displayName, 'single_line'),
      hook:                 textToStore(input.hook, typed.hook, current.hook, 'single_line'),
      description:          textToStore(input.description, typed.description, current.description, 'multi_line'),
      plainLanguageReading: textToStore(
        input.plainLanguageReading, typed.plainLanguageReading, current.plainLanguageReading, 'single_line'),
      importance:           textToStore(input.importance, typed.importance, current.importance, 'multi_line'),
      howToRecognize:       linesToStore(
        input.howToRecognize, typed.howToRecognize, current.howToRecognize, current.howToRecognize.join('\n')),
      sharedStructure:      textToStore(input.sharedStructure, typed.sharedStructure, current.sharedStructure, 'single_line'),
      trickPageNote:        textToStore(input.trickPageNote, typed.trickPageNote, current.trickPageNote, 'multi_line'),
    };

    // The edited roster must meet every family rule the current one meets.
    const roster = familyRecords();
    const asRule = (r: FamilyRecord): FamilyRuleInput => ({
      slug: r.slug, parentSlug: r.parentSlug, tier: r.tier, sortOrder: r.sortOrder,
      relatedFamilySlugs: r.relatedFamilySlugs, foldedLabels: r.foldedLabels,
    });
    const nameOf = (s: string): string => roster.find((r) => r.slug === s)?.displayName ?? s;
    const before = new Set(familyRosterProblems(roster.map(asRule), nameOf).map((p) => `${p.slug}|${p.message}`));
    const after = familyRosterProblems(roster.map((r) => (r.slug === slug
      ? {
          slug, parentSlug: fields.parentSlug, tier: fields.tier, sortOrder: fields.sortOrder,
          relatedFamilySlugs: fields.relatedFamilySlugs, foldedLabels: fields.foldedLabels,
        }
      : asRule(r))), nameOf);
    const introduced = after.filter((p) => !before.has(`${p.slug}|${p.message}`));
    const errors = [
      ...introduced.map((p) => (p.slug === slug ? p.message : `${nameOf(p.slug)}: ${p.message}`)),
      // A newly folded label must fold something: some trick is filed under it.
      ...fields.foldedLabels
        .filter((label) => !current.foldedLabels.includes(label))
        .filter((label) => !freestyleFamilies.trickFamilyLabelExists.get(label))
        .map((label) => `No trick is filed under "${label}", so it has nothing to fold.`),
    ];
    if (errors.length > 0) throw new FamilyValidationError(errors);

    const changed: string[] = [];
    if (fields.displayName !== current.displayName) changed.push('display_name');
    if (fields.parentSlug !== current.parentSlug) changed.push('parent_slug');
    if (fields.tier !== current.tier) changed.push('tier');
    if (fields.sortOrder !== current.sortOrder) changed.push('sort_order');
    if (fields.hook !== current.hook) changed.push('hook');
    if (fields.description !== current.description) changed.push('description');
    if (fields.plainLanguageReading !== current.plainLanguageReading) changed.push('plain_language_reading');
    if (fields.importance !== current.importance) changed.push('importance');
    if (!sameList(fields.howToRecognize, current.howToRecognize)) changed.push('how_to_recognize');
    if (!sameList(fields.relatedFamilySlugs, current.relatedFamilySlugs)) changed.push('related_family_slugs');
    if (fields.sharedStructure !== current.sharedStructure) changed.push('shared_structure');
    if (fields.trickPageNote !== current.trickPageNote) changed.push('trick_page_note');
    if (!sameList(fields.foldedLabels, current.foldedLabels)) changed.push('folded_labels');
    if (changed.length === 0) return { status: 'unchanged' };

    assertActorMayCurateFreestyle(actorMemberId);
    const now = new Date().toISOString();
    writeFileThenCommit(
      () => getCuratedAuthoringAdapter().saveItem('families', slug, familySaveBody(slug, fields)),
      () => transaction(() => {
        freestyleFamilies.update.run(
          fields.displayName, fields.parentSlug, fields.tier, fields.sortOrder, fields.hook,
          fields.description, fields.plainLanguageReading, fields.importance,
          JSON.stringify(fields.howToRecognize), JSON.stringify(fields.relatedFamilySlugs),
          fields.sharedStructure, fields.trickPageNote, now, actorMemberId, slug,
        );
        if (changed.includes('folded_labels')) {
          freestyleFamilies.deleteSublabelsOfFamily.run(slug);
          for (const label of fields.foldedLabels) {
            freestyleFamilies.insertSublabel.run(label, slug, now, actorMemberId, now, actorMemberId);
          }
        }
        appendAuditEntry({
          actionType:    'freestyle.family.updated',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_family',
          entityId:      slug,
          metadata:      {
            slug, changedFields: changed,
            changes: auditChangesBetween(
              familySaveBody(slug, current), familySaveBody(slug, fields), changed,
            ).forAudit(),
          },
        });
      }),
    );
    return { status: 'saved' };
  },

  // Every set, in display order, each linking to its edit form, and the link to
  // create one. Sets are never deleted here.
  getSetListPage(): PageViewModel<FreestyleSetListContent> {
    const rows = canonicalSets().map((s) => ({
      slug:       s.slug,
      name:       s.displayName,
      groupLabel: setGroupLabel(s.subtype),
      heldLabel:  s.heldFromEncyclopediaList ? 'Held off the list' : '',
      editHref:   `/admin/freestyle/sets/${s.slug}/edit`,
    }));
    return {
      seo:  { title: 'Freestyle Sets' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_sets', title: 'Freestyle Sets',
        instructions: {
          what: 'Lists every freestyle set with its group, in display order, and creates a new one.',
          why: 'The set vocabulary is kept in the running application, so a set is added or corrected without a deployment.',
          how: 'Create a set, or open one below to edit it.',
          headsUp: [
            'A new set has its own page, encyclopedia entry and sitemap entry as soon as it is saved.',
            'A set\'s slug is permanent once it is created, and sets are never deleted here.',
            'Creating or editing a set is recorded in the audit log.',
          ],
        },
      },
      content: { rows, hasRows: rows.length > 0, newHref: '/admin/freestyle/sets/new' },
    };
  },

  // The form that creates a set. A refused create re-renders it with the
  // submitted values and every reason.
  getSetNewPage(
    opts: { submitted?: FreestyleSetInput; errors?: string[]; fieldErrors?: Record<string, string> } = {},
  ): PageViewModel<FreestyleSetFormContent> {
    const submitted: FreestyleSetInput = opts.submitted ?? {};
    return {
      seo:  { title: 'New Set' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_set_new', title: 'New Set',
        instructions: {
          what: 'Creates a freestyle set: its slug, name, group, formula, plain explanation and related sets.',
          why: 'So a set missing from the encyclopedia is added in the running application.',
          how: 'Fill in the set and save. The page shows the standard set layout; a teaching guide is added separately in code.',
          headsUp: [
            'The slug is permanent and becomes the page address.',
            'The set is live on its page, the encyclopedia list and the sitemap as soon as it is saved.',
          ],
        },
      },
      content: setFormContent('/admin/freestyle/sets', submitted, opts.errors ?? [], false, true, opts.fieldErrors),
    };
  },

  // The edit form for one set. Throws NotFoundError for an unknown slug.
  getSetEditPage(
    slug: string,
    opts: { submitted?: FreestyleSetInput; errors?: string[]; fieldErrors?: Record<string, string>; saved?: boolean } = {},
  ): PageViewModel<FreestyleSetFormContent> {
    const record = findCanonicalSetBySlug(slug);
    if (!record) throw new NotFoundError(`No freestyle set "${slug}"`);
    const submitted: FreestyleSetInput = opts.submitted ?? setInputOf(record);
    return {
      seo:  { title: `Edit Set ${record.displayName}` },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_set_edit', title: `Edit Set ${record.displayName}`,
        instructions: {
          what: 'Edits one freestyle set: its name, group, formula, plain explanation, related sets, and whether it is held off the encyclopedia list.',
          why: 'So the set vocabulary is kept in the running application.',
          how: 'Change the fields and save. Related sets take one per line.',
          headsUp: [
            'A change shows on the set page, the encyclopedia and every page that names the set as soon as it is saved.',
            'The slug is permanent.',
          ],
        },
      },
      content: {
        ...setFormContent(
          `/admin/freestyle/sets/${record.slug}/edit`, submitted, opts.errors ?? [], opts.saved === true, false, opts.fieldErrors,
        ),
        slug: record.slug,
      },
    };
  },

  // Create one set. The slug is permanent and names one set only; it may equal
  // a trick or modifier slug, because a name that is both has both pages. The
  // new set goes at the end of its group. The row, its save file and its audit
  // entry land together behind the persona guard. Returns the stored slug. Throws
  // SetValidationError on bad input.
  createSet(input: FreestyleSetInput, actorMemberId: string): string {
    const slug = (input.slug ?? '').trim();
    const errors: string[] = [];
    if (!slug) errors.push('Slug is required.');
    else if (!SET_SLUG_PATTERN.test(slug)) errors.push('Slug may use only lowercase letters, digits and underscores.');
    else if (findCanonicalSetBySlug(slug)) errors.push(`A set "${slug}" already exists.`);
    let validated: SetFields | null = null;
    try {
      validated = validateSetFields(input);
    } catch (err) {
      if (!(err instanceof SetValidationError)) throw err;
      errors.push(...err.reasons);
    }
    if (errors.length > 0 || validated === null) throw new SetValidationError(errors);
    const fields: SetFields = validated;

    const sortOrder = (freestyleSets.maxSortOrder.get() as { max_order: number }).max_order + SET_ORDER_STEP;
    const introduced = introducedSetProblems(slug, { slug, setGroup: fields.setGroup, sortOrder, relatedSetSlugs: fields.relatedSets.map((r) => r.slug) });
    if (introduced.length > 0) throw new SetValidationError(introduced);

    assertActorMayCurateFreestyle(actorMemberId);
    const now = new Date().toISOString();
    try {
      writeFileThenCommit(
        () => getCuratedAuthoringAdapter().saveItem('sets', slug, setSaveBody(slug, sortOrder, fields)),
        () => transaction(() => {
          freestyleSets.insert.run(
            slug, fields.displayName, fields.setGroup, sortOrder, fields.formula, fields.explanation,
            JSON.stringify(fields.relatedSets), fields.heldFromList ? 1 : 0,
            now, actorMemberId, now, actorMemberId,
          );
          appendAuditEntry({
            actionType:    'freestyle.set.created',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_set',
            entityId:      slug,
            metadata:      { slug, changedFields: [...SET_FIELD_NAMES] },
          });
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) throw new SetValidationError([`A set "${slug}" already exists.`]);
      throw err;
    }
    return slug;
  },

  // Edit one set. Every field is validated, and the edited sets must still meet
  // the set rules; any rule the edit would break refuses the save with every
  // reason. An unchanged submit writes nothing. The row, its save file and its
  // audit entry land together behind the persona guard. Throws NotFoundError for
  // an unknown slug and SetValidationError on bad input.
  updateSet(slug: string, input: FreestyleSetInput, actorMemberId: string): UpdateSetResult {
    const current = findCanonicalSetBySlug(slug);
    if (!current) throw new NotFoundError(`No freestyle set "${slug}"`);
    const typed = validateSetFields(input);
    const fields: SetFields = {
      ...typed,
      displayName: textToStore(input.displayName, typed.displayName, current.displayName, 'single_line'),
      formula:     textToStore(input.formula, typed.formula, current.formula, 'single_line'),
      explanation: textToStore(input.explanation, typed.explanation, current.movementExplanation, 'multi_line'),
      relatedSets: linesToStore(
        input.relatedSets, typed.relatedSets, current.storedRelatedSets, relatedSetLines(current.storedRelatedSets)),
    };
    const introduced = introducedSetProblems(slug, {
      slug, setGroup: fields.setGroup, sortOrder: current.sortOrder,
      relatedSetSlugs: fields.relatedSets.map((r) => r.slug),
    });
    if (introduced.length > 0) throw new SetValidationError(introduced);

    const changed: string[] = [];
    if (fields.displayName !== current.displayName) changed.push('display_name');
    if (fields.setGroup !== current.subtype) changed.push('set_group');
    if (fields.formula !== current.formula) changed.push('formula');
    if (fields.explanation !== current.movementExplanation) changed.push('explanation');
    if (JSON.stringify(fields.relatedSets) !== JSON.stringify(current.storedRelatedSets)) changed.push('related_sets');
    if (fields.heldFromList !== current.heldFromEncyclopediaList) changed.push('held_from_list');
    if (changed.length === 0) return { status: 'unchanged' };

    assertActorMayCurateFreestyle(actorMemberId);
    const now = new Date().toISOString();
    writeFileThenCommit(
      () => getCuratedAuthoringAdapter().saveItem('sets', slug, setSaveBody(slug, current.sortOrder, fields)),
      () => transaction(() => {
        freestyleSets.update.run(
          fields.displayName, fields.setGroup, fields.formula, fields.explanation,
          JSON.stringify(fields.relatedSets), fields.heldFromList ? 1 : 0, now, actorMemberId, slug,
        );
        appendAuditEntry({
          actionType:    'freestyle.set.updated',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_set',
          entityId:      slug,
          metadata:      {
            slug, changedFields: changed,
            changes: auditChangesBetween(
              setSaveBody(slug, current.sortOrder, {
                displayName: current.displayName, setGroup: current.subtype, formula: current.formula,
                explanation: current.movementExplanation, relatedSets: current.storedRelatedSets,
                heldFromList: current.heldFromEncyclopediaList,
              }),
              setSaveBody(slug, current.sortOrder, fields), changed,
            ).forAudit(),
          },
        });
      }),
    );
    return { status: 'saved' };
  },

  // Every glossary entry in A to Z order, each linking to its edit form, and the
  // link to add one.
  getGlossaryListPage(opts: { outcome?: OutcomeNoticeView | null } = {}): PageViewModel<FreestyleGlossaryListContent> {
    const rows = sortedGlossary(glossaryTerms()).map((t) => ({
      slug:       t.slug,
      term:       t.term,
      definition: t.definition,
      editHref:   `/admin/freestyle/glossary/${t.slug}/edit`,
    }));
    return {
      seo:  { title: 'Freestyle Glossary Terms' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_glossary', title: 'Freestyle Glossary Terms',
        instructions: {
          what: 'Lists every term on the public A to Z freestyle glossary and adds a new one.',
          why: 'The glossary is kept in the running application, so a term is added, corrected or removed without a deployment.',
          how: 'Add a term, or open one below to edit or remove it.',
          headsUp: [
            'A change shows on the public glossary as soon as it is saved.',
            'A term\'s slug is permanent once it is added, because other pages link to it.',
            'Adding, editing or removing a term is recorded in the audit log.',
          ],
        },
      },
      content: {
        rows, hasRows: rows.length > 0, newHref: '/admin/freestyle/glossary/new', outcome: opts.outcome ?? null,
      },
    };
  },

  // The form that adds a glossary term. A refused add re-renders it with the
  // submitted values and every reason.
  getGlossaryNewPage(
    opts: { submitted?: FreestyleGlossaryTermInput; errors?: string[] } = {},
  ): PageViewModel<FreestyleGlossaryTermFormContent> {
    return {
      seo:  { title: 'New Glossary Term' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_glossary_new', title: 'New Glossary Term',
        instructions: {
          what: 'Adds a term to the public A to Z freestyle glossary: its slug, term, definition, aliases and an optional deeper link.',
          why: 'So a word players use is explained on the glossary without a deployment.',
          how: 'Fill in the term and save. The page places it alphabetically.',
          headsUp: [
            'The slug is permanent and becomes the term\'s address on the glossary page.',
            'The term is live on the glossary as soon as it is saved.',
          ],
        },
      },
      content: glossaryFormContent('/admin/freestyle/glossary', opts.submitted ?? {}, opts.errors ?? [], false, true, null),
    };
  },

  // The edit form for one glossary term. Throws NotFoundError for an unknown slug.
  getGlossaryEditPage(
    slug: string,
    opts: { submitted?: FreestyleGlossaryTermInput; errors?: string[]; saved?: boolean } = {},
  ): PageViewModel<FreestyleGlossaryTermFormContent> {
    const record = findGlossaryTerm(slug);
    if (!record) throw new NotFoundError(`No glossary term "${slug}"`);
    return {
      seo:  { title: `Edit Glossary Term ${record.term}` },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_glossary_edit', title: `Edit Glossary Term ${record.term}`,
        instructions: {
          what: 'Edits one term on the public A to Z freestyle glossary, or removes it.',
          why: 'So the glossary is corrected in the running application.',
          how: 'Change the fields and save. Aliases take one per line.',
          headsUp: [
            'A change shows on the public glossary as soon as it is saved.',
            'Removing the term takes effect at once, and links to it stop working.',
            'The slug is permanent.',
          ],
        },
      },
      content: glossaryFormContent(
        `/admin/freestyle/glossary/${record.slug}/edit`, opts.submitted ?? glossaryInputOf(record),
        opts.errors ?? [], opts.saved === true, false, record.slug,
      ),
    };
  },

  // Add one glossary term. The slug is permanent. The row, its save file and its
  // audit entry land together behind the persona guard. Returns the stored slug.
  // Throws GlossaryValidationError on bad input.
  createGlossaryTerm(input: FreestyleGlossaryTermInput, actorMemberId: string): string {
    const slug = (input.slug ?? '').trim();
    const errors: string[] = [];
    if (!slug) errors.push('Slug is required.');
    else if (!GLOSSARY_SLUG_PATTERN.test(slug)) {
      errors.push('Slug may use only lowercase letters and digits, in words joined by single hyphens.');
    } else if (findGlossaryTerm(slug)) errors.push(`A glossary term "${slug}" already exists.`);
    let validated: GlossaryFields | null = null;
    try {
      validated = validateGlossaryFields(input);
    } catch (err) {
      if (!(err instanceof GlossaryValidationError)) throw err;
      errors.push(...err.reasons);
    }
    if (errors.length > 0 || validated === null) throw new GlossaryValidationError(errors);
    const fields: GlossaryFields = validated;

    const introduced = introducedGlossaryProblems(slug, glossaryRuleInput(slug, fields));
    if (introduced.length > 0) throw new GlossaryValidationError(introduced);

    assertActorMayCurateFreestyle(actorMemberId);
    const now = new Date().toISOString();
    try {
      writeFileThenCommit(
        () => getCuratedAuthoringAdapter().saveItem('glossary_terms', slug, glossarySaveBody(slug, fields)),
        () => transaction(() => {
          freestyleGlossaryTerms.insert.run(
            slug, fields.term, fields.definition, JSON.stringify(fields.aliases),
            fields.moreHref, fields.moreLabel, now, actorMemberId, now, actorMemberId,
          );
          appendAuditEntry({
            actionType:    'freestyle.glossary_term.created',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_glossary_term',
            entityId:      slug,
            metadata:      { slug, changedFields: [...GLOSSARY_FIELD_NAMES] },
          });
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) throw new GlossaryValidationError([`A glossary term "${slug}" already exists.`]);
      throw err;
    }
    return slug;
  },

  // Edit one glossary term. Every field is validated, and the edited glossary must
  // still meet the glossary rules; any rule the edit would break refuses the save
  // with every reason. An unchanged submit writes nothing. Throws NotFoundError for
  // an unknown slug and GlossaryValidationError on bad input.
  updateGlossaryTerm(slug: string, input: FreestyleGlossaryTermInput, actorMemberId: string): UpdateGlossaryTermResult {
    const current = findGlossaryTerm(slug);
    if (!current) throw new NotFoundError(`No glossary term "${slug}"`);
    const typed = validateGlossaryFields(input);
    const fields: GlossaryFields = {
      term:       textToStore(input.term, typed.term, current.term, 'single_line'),
      definition: textToStore(input.definition, typed.definition, current.definition, 'multi_line'),
      aliases:    linesToStore(input.aliases, typed.aliases, current.aliases, current.aliases.join('\n')),
      moreHref:   textToStore(input.moreHref, typed.moreHref, current.moreHref, 'single_line'),
      moreLabel:  textToStore(input.moreLabel, typed.moreLabel, current.moreLabel, 'single_line'),
    };
    const introduced = introducedGlossaryProblems(slug, glossaryRuleInput(slug, fields));
    if (introduced.length > 0) throw new GlossaryValidationError(introduced);

    const changed: string[] = [];
    if (fields.term !== current.term) changed.push('term');
    if (fields.definition !== current.definition) changed.push('definition');
    if (JSON.stringify(fields.aliases) !== JSON.stringify(current.aliases)) changed.push('aliases');
    if (fields.moreHref !== current.moreHref) changed.push('more_href');
    if (fields.moreLabel !== current.moreLabel) changed.push('more_label');
    if (changed.length === 0) return { status: 'unchanged' };

    assertActorMayCurateFreestyle(actorMemberId);
    const now = new Date().toISOString();
    writeFileThenCommit(
      () => getCuratedAuthoringAdapter().saveItem('glossary_terms', slug, glossarySaveBody(slug, fields)),
      () => transaction(() => {
        freestyleGlossaryTerms.update.run(
          fields.term, fields.definition, JSON.stringify(fields.aliases),
          fields.moreHref, fields.moreLabel, now, actorMemberId, slug,
        );
        appendAuditEntry({
          actionType:    'freestyle.glossary_term.updated',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_glossary_term',
          entityId:      slug,
          metadata:      {
            slug, changedFields: changed,
            changes: auditChangesBetween(
              glossarySaveBody(slug, current), glossarySaveBody(slug, fields), changed,
            ).forAudit(),
          },
        });
      }),
    );
    return { status: 'saved' };
  },

  // Remove one glossary term. Its save file records the removal so a rebuild does
  // not bring it back from the staged content. Throws NotFoundError for an unknown
  // slug, including a second removal of the same term.
  removeGlossaryTerm(slug: string, actorMemberId: string): CurationActionOutcome {
    const current = findGlossaryTerm(slug);
    if (!current) throw new NotFoundError(`No glossary term "${slug}"`);
    assertActorMayCurateFreestyle(actorMemberId);
    writeFileThenCommit(
      () => getCuratedAuthoringAdapter().saveItem('glossary_terms', slug, { slug, removed: true }),
      () => transaction(() => {
        freestyleGlossaryTerms.deleteBySlug.run(slug);
        appendAuditEntry({
          actionType:    'freestyle.glossary_term.removed',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_glossary_term',
          entityId:      slug,
          metadata:      {
            slug, changedFields: [...GLOSSARY_FIELD_NAMES],
            changes: auditChangesBetween(glossarySaveBody(slug, current), null, GLOSSARY_FIELD_NAMES).forAudit(),
          },
        });
      }),
    );
    return { ending: 'advance', text: CURATION_SUCCESS.termRemoved };
  },

  // Every operator, each linking to its edit form, and the link to add one.
  // Operators are never removed here.
  getOperatorListPage(): PageViewModel<FreestyleOperatorListContent> {
    const groupName = new Map(OPERATOR_INDEX_AXES.map((a) => [a.axisKey, a.axisName] as const));
    const rows = operatorRecords().map((o) => ({
      slug:       o.slug,
      name:       o.name,
      kindLabel:  OPERATOR_KIND_LABELS[o.kind],
      groupLabel: o.pageGroup ? groupName.get(o.pageGroup) ?? o.pageGroup : '',
      editHref:   `/admin/freestyle/operators/${o.slug}/edit`,
    }));
    return {
      seo:  { title: 'Freestyle Operators' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_operators', title: 'Freestyle Operators',
        instructions: {
          what: 'Lists every freestyle operator with its kind and its group on the operators page, and adds a new one.',
          why: 'What each operator is, and where the operators page lists it, is kept in the running application, so it is corrected without a deployment.',
          how: 'Add an operator, or open one below to edit it.',
          headsUp: [
            'An operator holds no ADD; a modifier\'s ADD is changed in the modifier editor.',
            'An operator\'s slug is permanent once it is added, and operators are never removed here.',
            'Adding or editing an operator is recorded in the audit log.',
          ],
        },
      },
      content: { rows, hasRows: rows.length > 0, newHref: '/admin/freestyle/operators/new' },
    };
  },

  // The form that adds an operator. A refused add re-renders it with the
  // submitted values and every reason.
  getOperatorNewPage(
    opts: { submitted?: FreestyleOperatorInput; errors?: string[] } = {},
  ): PageViewModel<FreestyleOperatorFormContent> {
    return {
      seo:  { title: 'New Operator' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_operator_new', title: 'New Operator',
        instructions: {
          what: 'Adds a freestyle operator: its slug, name, kind, definition and the rest of its reference entry, and optionally its place on the operators page.',
          why: 'So an operator missing from the reference is added in the running application.',
          how: 'Fill in the operator and save. Worked examples take one per line.',
          headsUp: [
            'The slug is permanent and becomes the operator\'s page address.',
            'An operator in a group is listed on the operators page as soon as it is saved.',
          ],
        },
      },
      content: operatorFormContent('/admin/freestyle/operators', opts.submitted ?? {}, opts.errors ?? [], false, true, null),
    };
  },

  // The edit form for one operator. Throws NotFoundError for an unknown slug.
  getOperatorEditPage(
    slug: string,
    opts: { submitted?: FreestyleOperatorInput; errors?: string[]; saved?: boolean } = {},
  ): PageViewModel<FreestyleOperatorFormContent> {
    const record = findOperator(slug);
    if (!record) throw new NotFoundError(`No freestyle operator "${slug}"`);
    return {
      seo:  { title: `Edit Operator ${record.name}` },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_operator_edit', title: `Edit Operator ${record.name}`,
        instructions: {
          what: 'Edits one freestyle operator: what it is, its reference entry and its place on the operators page.',
          why: 'So the operator reference is kept in the running application.',
          how: 'Change the fields and save. Worked examples take one per line.',
          headsUp: [
            'A change shows on the operators page and wherever a page states what the operator is, as soon as it is saved.',
            'The slug is permanent.',
          ],
        },
      },
      content: operatorFormContent(
        `/admin/freestyle/operators/${record.slug}/edit`, opts.submitted ?? operatorInputOf(record),
        opts.errors ?? [], opts.saved === true, false, record.slug,
      ),
    };
  },

  // Add one operator. The slug is permanent; it may equal a modifier's, and then
  // the two describe the same thing, but not an alias's, whose address already
  // leads to a trick. The row, its save file and its audit entry
  // land together behind the persona guard. Returns the stored slug. Throws
  // OperatorValidationError on bad input.
  createOperator(input: FreestyleOperatorInput, actorMemberId: string): string {
    const slug = (input.slug ?? '').trim();
    const errors: string[] = [];
    if (!slug) errors.push('Slug is required.');
    else if (!OPERATOR_SLUG_PATTERN.test(slug)) errors.push('Slug may use only lowercase letters, digits and underscores.');
    else if (findOperator(slug)) errors.push(`An operator "${slug}" already exists.`);
    else if (freestyleTrickAliases.getByAliasSlug.get(slug)) errors.push(`"${slug}" is already an alias of another trick.`);
    let validated: OperatorFields | null = null;
    try {
      validated = validateOperatorFields(input);
    } catch (err) {
      if (!(err instanceof OperatorValidationError)) throw err;
      errors.push(...err.reasons);
    }
    if (errors.length > 0 || validated === null) throw new OperatorValidationError(errors);
    const fields: OperatorFields = validated;

    assertActorMayCurateFreestyle(actorMemberId);
    const now = new Date().toISOString();
    try {
      writeFileThenCommit(
        () => getCuratedAuthoringAdapter().saveItem('operators', slug, operatorSaveBody(slug, fields)),
        () => transaction(() => {
          freestyleOperators.insert.run(
            slug, fields.name, fields.kind, fields.definition, fields.decomposition,
            fields.decompositionNote, JSON.stringify(fields.workedExamples), fields.sourceNote,
            fields.confirmationPending ? 1 : 0, fields.pageGroup, fields.pageOrder,
            now, actorMemberId, now, actorMemberId,
          );
          appendAuditEntry({
            actionType:    'freestyle.operator.created',
            actorType:     'admin',
            actorMemberId,
            entityType:    'freestyle_operator',
            entityId:      slug,
            metadata:      { slug, changedFields: [...OPERATOR_FIELD_NAMES] },
          });
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) throw new OperatorValidationError([`An operator "${slug}" already exists.`]);
      throw err;
    }
    return slug;
  },

  // Edit one operator. Every field is validated; an unchanged submit writes
  // nothing. The row, its save file and its audit entry land together behind the
  // persona guard. Throws NotFoundError for an unknown slug and
  // OperatorValidationError on bad input.
  updateOperator(slug: string, input: FreestyleOperatorInput, actorMemberId: string): UpdateOperatorResult {
    const current = findOperator(slug);
    if (!current) throw new NotFoundError(`No freestyle operator "${slug}"`);
    const typed = validateOperatorFields(input);
    const fields: OperatorFields = {
      ...typed,
      name:              textToStore(input.name, typed.name, current.name, 'single_line'),
      definition:        textToStore(input.definition, typed.definition, current.definition, 'multi_line'),
      decomposition:     textToStore(input.decomposition, typed.decomposition, current.decomposition, 'single_line'),
      decompositionNote: textToStore(
        input.decompositionNote, typed.decompositionNote, current.decompositionNote, 'multi_line'),
      workedExamples:    linesToStore(
        input.workedExamples, typed.workedExamples, current.workedExamples, current.workedExamples.join('\n')),
      sourceNote:        textToStore(input.sourceNote, typed.sourceNote, current.sourceNote, 'multi_line'),
    };

    const changed: string[] = [];
    if (fields.name !== current.name) changed.push('name');
    if (fields.kind !== current.kind) changed.push('kind');
    if (fields.definition !== current.definition) changed.push('definition');
    if (fields.decomposition !== current.decomposition) changed.push('decomposition');
    if (fields.decompositionNote !== current.decompositionNote) changed.push('decomposition_note');
    if (JSON.stringify(fields.workedExamples) !== JSON.stringify(current.workedExamples)) changed.push('worked_examples');
    if (fields.sourceNote !== current.sourceNote) changed.push('source_note');
    if (fields.confirmationPending !== current.confirmationPending) changed.push('confirmation_pending');
    if (fields.pageGroup !== current.pageGroup) changed.push('page_group');
    if (fields.pageOrder !== current.pageOrder) changed.push('page_order');
    if (changed.length === 0) return { status: 'unchanged' };

    assertActorMayCurateFreestyle(actorMemberId);
    const now = new Date().toISOString();
    writeFileThenCommit(
      () => getCuratedAuthoringAdapter().saveItem('operators', slug, operatorSaveBody(slug, fields)),
      () => transaction(() => {
        freestyleOperators.update.run(
          fields.name, fields.kind, fields.definition, fields.decomposition, fields.decompositionNote,
          JSON.stringify(fields.workedExamples), fields.sourceNote, fields.confirmationPending ? 1 : 0,
          fields.pageGroup, fields.pageOrder, now, actorMemberId, slug,
        );
        appendAuditEntry({
          actionType:    'freestyle.operator.updated',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_operator',
          entityId:      slug,
          metadata:      {
            slug, changedFields: changed,
            changes: auditChangesBetween(
              operatorSaveBody(slug, current), operatorSaveBody(slug, fields), changed,
            ).forAudit(),
          },
        });
      }),
    );
    return { status: 'saved' };
  },
};

// ── Operator editor ───────────────────────────────────────────────────────

export interface FreestyleOperatorInput {
  slug?:                string;   // add only
  name?:                string;
  kind?:                string;
  definition?:          string;
  decomposition?:       string;
  decompositionNote?:   string;
  workedExamples?:      string;   // one per line
  sourceNote?:          string;
  confirmationPending?: string;   // "1" when checked
  pageGroup?:           string;   // '' = not listed on the operators page
  pageOrder?:           string;
}

/** An operator save refused for one or more reasons, each shown to the editor. */
export class OperatorValidationError extends ValidationError {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join(' '));
    this.name = 'OperatorValidationError';
  }
}

export interface FreestyleOperatorListRow {
  slug:       string;
  name:       string;
  kindLabel:  string;
  groupLabel: string;
  editHref:   string;
}

export interface FreestyleOperatorListContent {
  rows:    FreestyleOperatorListRow[];
  hasRows: boolean;
  newHref: string;
}

export interface FreestyleOperatorFormContent {
  /** Set on the edit form only; the add form takes the slug as a field. */
  slug?:               string;
  isNew:               boolean;
  formAction:          string;
  cancelHref:          string;
  submitted:           FreestyleOperatorInput;
  kindOptions:         FilterOption[];
  groupOptions:        FilterOption[];
  confirmationChecked: boolean;
  errors:              string[];
  hasErrors:           boolean;
  saved:               boolean;
}

export type UpdateOperatorResult = { status: 'saved' } | { status: 'unchanged' };

interface OperatorFields {
  name:                string;
  kind:                string;
  definition:          string;
  decomposition:       string | null;
  decompositionNote:   string | null;
  workedExamples:      readonly string[];
  sourceNote:          string | null;
  confirmationPending: boolean;
  pageGroup:           string | null;
  pageOrder:           number | null;
}

/** The fields an add records, named as the audit row names them. */
const OPERATOR_FIELD_NAMES = [
  'name', 'kind', 'definition', 'decomposition', 'decomposition_note', 'worked_examples',
  'source_note', 'confirmation_pending', 'page_group', 'page_order',
] as const;
const OPERATOR_NAME_MAX = 80;
// The decomposition and a worked example are single lines on a page.
const OPERATOR_LINE_MAX = 400;
// No operator needs more than a dozen worked examples.
const OPERATOR_EXAMPLES_MAX = 12;

const OPERATOR_KIND_LABELS: Readonly<Record<string, string>> = {
  'core':                'Core operator',
  'set':                 'Set',
  'body':                'Body',
  'compound-set':        'Compound set',
  'compound-body':       'Compound body',
  'historical-nickname': 'Historical name',
  'quantifier':          'Quantifier',
};

function operatorInputOf(r: OperatorRecord): FreestyleOperatorInput {
  return {
    name:                r.name,
    kind:                r.kind,
    definition:          r.definition,
    decomposition:       r.decomposition ?? '',
    decompositionNote:   r.decompositionNote ?? '',
    workedExamples:      r.workedExamples.join('\n'),
    sourceNote:          r.sourceNote ?? '',
    confirmationPending: r.confirmationPending ? '1' : '',
    pageGroup:           r.pageGroup ?? '',
    pageOrder:           r.pageOrder === null ? '' : String(r.pageOrder),
  };
}

function operatorFormContent(
  formAction: string,
  submitted: FreestyleOperatorInput,
  errors: string[],
  saved: boolean,
  isNew: boolean,
  slug: string | null,
): FreestyleOperatorFormContent {
  return {
    ...(slug !== null ? { slug } : {}),
    isNew,
    formAction,
    cancelHref:   '/admin/freestyle/operators',
    submitted,
    kindOptions:  [
      ...(isNew && !submitted.kind ? [{ value: '', label: 'Choose a kind', selected: true }] : []),
      ...OPERATOR_KINDS.map((k) => ({ value: k, label: OPERATOR_KIND_LABELS[k] ?? k, selected: submitted.kind === k })),
    ],
    groupOptions: [
      { value: '', label: 'Not listed on the operators page', selected: !submitted.pageGroup },
      ...OPERATOR_INDEX_AXES.map((a) => ({ value: a.axisKey, label: a.axisName, selected: submitted.pageGroup === a.axisKey })),
    ],
    confirmationChecked: submitted.confirmationPending === '1',
    errors,
    hasErrors: errors.length > 0,
    saved,
  };
}

// Validates each field and the operator rules together; collects every problem
// so the editor sees them all at once.
function validateOperatorFields(input: FreestyleOperatorInput): OperatorFields {
  const errors: string[] = [];
  const name = cleanUserText(input.name ?? '', 'single_line', 'name');
  if (name.length > OPERATOR_NAME_MAX) errors.push(`Name must be ${OPERATOR_NAME_MAX} characters or fewer.`);
  const kind = (input.kind ?? '').trim();
  const definition = cleanUserText(input.definition ?? '', 'multi_line', 'definition');
  if (definition.length > PROSE_MAX) errors.push(`Definition must be ${PROSE_MAX} characters or fewer.`);
  const decomposition = cleanUserText(input.decomposition ?? '', 'single_line', 'decomposition');
  if (decomposition.length > OPERATOR_LINE_MAX) errors.push(`Decomposition must be ${OPERATOR_LINE_MAX} characters or fewer.`);
  const decompositionNote = cleanUserText(input.decompositionNote ?? '', 'multi_line', 'decompositionNote');
  if (decompositionNote.length > PROSE_MAX) errors.push(`Decomposition note must be ${PROSE_MAX} characters or fewer.`);
  const sourceNote = cleanUserText(input.sourceNote ?? '', 'multi_line', 'sourceNote');
  if (sourceNote.length > PROSE_MAX) errors.push(`Source note must be ${PROSE_MAX} characters or fewer.`);
  const workedExamples = (input.workedExamples ?? '').split(/\r?\n/)
    .map((line) => cleanUserText(line, 'single_line', 'workedExamples'))
    .filter((line) => line.length > 0);
  if (workedExamples.length > OPERATOR_EXAMPLES_MAX) errors.push(`Worked examples takes at most ${OPERATOR_EXAMPLES_MAX} lines.`);
  if (workedExamples.some((w) => w.length > OPERATOR_LINE_MAX)) {
    errors.push(`Each worked example must be ${OPERATOR_LINE_MAX} characters or fewer.`);
  }
  const pageGroup = (input.pageGroup ?? '').trim() || null;
  const orderRaw = (input.pageOrder ?? '').trim();
  let pageOrder: number | null = null;
  if (orderRaw !== '') {
    if (/^\d+$/.test(orderRaw)) pageOrder = Number(orderRaw);
    else errors.push('Position on the operators page must be a whole number zero or greater.');
  }
  const rule: OperatorRuleInput = { slug: 'x', name, kind, definition, pageGroup, pageOrder };
  for (const p of operatorProblems([rule])) {
    if (p.field !== 'slug') errors.push(p.message);
  }
  if (errors.length > 0) throw new OperatorValidationError(errors);
  return {
    name, kind, definition,
    decomposition:       nullIfEmpty(decomposition),
    decompositionNote:   nullIfEmpty(decompositionNote),
    workedExamples,
    sourceNote:          nullIfEmpty(sourceNote),
    confirmationPending: input.confirmationPending === '1',
    pageGroup, pageOrder,
  };
}

function operatorSaveBody(slug: string, f: OperatorFields): SaveItemBody {
  return {
    slug,
    name:                 f.name,
    kind:                 f.kind,
    definition:           f.definition,
    decomposition:        f.decomposition,
    decomposition_note:   f.decompositionNote,
    worked_examples:      f.workedExamples,
    source_note:          f.sourceNote,
    confirmation_pending: f.confirmationPending,
    page_group:           f.pageGroup,
    page_order:           f.pageOrder,
  };
}

// ── Glossary editor ───────────────────────────────────────────────────────

export interface FreestyleGlossaryTermInput {
  slug?:       string;   // add only
  term?:       string;
  definition?: string;
  aliases?:    string;   // one per line
  moreHref?:   string;
  moreLabel?:  string;
}

/** A glossary save refused for one or more reasons, each shown to the editor. */
export class GlossaryValidationError extends ValidationError {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join(' '));
    this.name = 'GlossaryValidationError';
  }
}

export interface FreestyleGlossaryListRow {
  slug:       string;
  term:       string;
  definition: string;
  editHref:   string;
}

export interface FreestyleGlossaryListContent {
  rows:    FreestyleGlossaryListRow[];
  hasRows: boolean;
  newHref: string;
  /** The result of the action that just returned here (a removal), or null. */
  outcome: OutcomeNoticeView | null;
}

export interface FreestyleGlossaryTermFormContent {
  /** Set on the edit form only; the add form takes the slug as a field. */
  slug?:      string;
  isNew:      boolean;
  formAction: string;
  cancelHref: string;
  /** Where the Remove button posts; set on the edit form only. */
  removeHref: string | null;
  submitted:  FreestyleGlossaryTermInput;
  errors:     string[];
  hasErrors:  boolean;
  saved:      boolean;
}

export type UpdateGlossaryTermResult = { status: 'saved' } | { status: 'unchanged' };

interface GlossaryFields {
  term:       string;
  definition: string;
  aliases:    readonly string[];
  moreHref:   string | null;
  moreLabel:  string | null;
}

/** The fields an add or a removal records, named as the audit row names them. */
const GLOSSARY_FIELD_NAMES = ['term', 'definition', 'aliases', 'more_href', 'more_label'] as const;
const GLOSSARY_TERM_MAX = 80;
// A definition is one sentence, and a deeper link and its label are single lines.
const GLOSSARY_LINE_MAX = 400;
// No term needs more than a dozen other spellings.
const GLOSSARY_ALIASES_MAX = 12;

// The same order the public glossary page uses, so the editor list reads like the page.
function sortedGlossary(terms: readonly GlossaryTermRecord[]): GlossaryTermRecord[] {
  return [...terms].sort((a, b) => {
    const byTerm = a.term.localeCompare(b.term, 'en', { sensitivity: 'base', numeric: true });
    return byTerm !== 0 ? byTerm : a.slug.localeCompare(b.slug, 'en');
  });
}

function glossaryInputOf(r: GlossaryTermRecord): FreestyleGlossaryTermInput {
  return {
    term:       r.term,
    definition: r.definition,
    aliases:    r.aliases.join('\n'),
    moreHref:   r.moreHref ?? '',
    moreLabel:  r.moreLabel ?? '',
  };
}

function glossaryFormContent(
  formAction: string,
  submitted: FreestyleGlossaryTermInput,
  errors: string[],
  saved: boolean,
  isNew: boolean,
  slug: string | null,
): FreestyleGlossaryTermFormContent {
  return {
    ...(slug !== null ? { slug } : {}),
    isNew,
    formAction,
    cancelHref: '/admin/freestyle/glossary',
    removeHref: slug !== null ? `/admin/freestyle/glossary/${slug}/remove` : null,
    submitted,
    errors,
    hasErrors:  errors.length > 0,
    saved,
  };
}

function glossaryRuleInput(slug: string, f: GlossaryFields): GlossaryRuleInput {
  return { slug, term: f.term, aliases: f.aliases, moreHref: f.moreHref, moreLabel: f.moreLabel };
}

/**
 * The glossary-rule problems a save would add: the rules run over every entry with
 * this one as submitted, and a problem the glossary already had is not this save's
 * to fix.
 */
function introducedGlossaryProblems(slug: string, edited: GlossaryRuleInput): string[] {
  const entries = glossaryTerms();
  const asRule = (r: GlossaryTermRecord): GlossaryRuleInput => ({
    slug: r.slug, term: r.term, aliases: r.aliases, moreHref: r.moreHref, moreLabel: r.moreLabel,
  });
  const termOf = (s: string): string => entries.find((r) => r.slug === s)?.term ?? s;
  const before = new Set(glossaryProblems(entries.map(asRule)).map((p) => `${p.slug}|${p.message}`));
  const roster = entries.some((r) => r.slug === slug)
    ? entries.map((r) => (r.slug === slug ? edited : asRule(r)))
    : [...entries.map(asRule), edited];
  return glossaryProblems(roster)
    .filter((p) => !before.has(`${p.slug}|${p.message}`))
    .map((p) => (p.slug === slug ? p.message : `${termOf(p.slug)}: ${p.message}`));
}

// Validates each field on its own; the glossary rules are checked by the caller.
// Collects every problem so the editor sees them all at once.
function validateGlossaryFields(input: FreestyleGlossaryTermInput): GlossaryFields {
  const errors: string[] = [];
  const term = cleanUserText(input.term ?? '', 'single_line', 'term');
  if (!hasVisibleCharacter(term)) errors.push('Term is required.');
  else if (term.length > GLOSSARY_TERM_MAX) errors.push(`Term must be ${GLOSSARY_TERM_MAX} characters or fewer.`);

  const definition = cleanUserText(input.definition ?? '', 'single_line', 'definition');
  if (!hasVisibleCharacter(definition)) errors.push('Definition is required.');
  else if (definition.length > GLOSSARY_LINE_MAX) errors.push(`Definition must be ${GLOSSARY_LINE_MAX} characters or fewer.`);

  const aliases = (input.aliases ?? '').split(/\r?\n/)
    .map((line) => cleanUserText(line, 'single_line', 'aliases'))
    .filter((line) => line.length > 0);
  if (aliases.length > GLOSSARY_ALIASES_MAX) errors.push(`Aliases takes at most ${GLOSSARY_ALIASES_MAX} entries.`);
  if (aliases.some((a) => a.length > GLOSSARY_TERM_MAX)) {
    errors.push(`Each alias must be ${GLOSSARY_TERM_MAX} characters or fewer.`);
  }

  const moreHref = cleanUserText(input.moreHref ?? '', 'single_line', 'moreHref');
  const labelText = cleanUserText(input.moreLabel ?? '', 'single_line', 'moreLabel');
  // A label nobody can see would leave a link with no words, so it counts as none.
  const moreLabel = hasVisibleCharacter(labelText) ? labelText : '';
  if ((moreHref === '') !== (moreLabel === '')) {
    errors.push('A deeper link and its label go together: give both or neither.');
  } else if (moreHref !== '' && !isSitePath(moreHref)) {
    errors.push('The deeper link must be a path on this site, starting with a single "/".');
  }
  if (moreHref.length > GLOSSARY_LINE_MAX || moreLabel.length > GLOSSARY_LINE_MAX) {
    errors.push(`The deeper link and its label must each be ${GLOSSARY_LINE_MAX} characters or fewer.`);
  }

  if (errors.length > 0) throw new GlossaryValidationError(errors);
  return {
    term, definition, aliases,
    moreHref:  moreHref === '' ? null : moreHref,
    moreLabel: moreLabel === '' ? null : moreLabel,
  };
}

function glossarySaveBody(slug: string, f: GlossaryFields): SaveItemBody {
  return {
    slug,
    term:       f.term,
    definition: f.definition,
    aliases:    f.aliases,
    more_href:  f.moreHref,
    more_label: f.moreLabel,
  };
}

// ── Set editor ────────────────────────────────────────────────────────────

export interface FreestyleSetInput {
  slug?:         string;   // create only
  displayName?:  string;
  setGroup?:     string;
  formula?:      string;
  explanation?:  string;
  relatedSets?:  string;   // one per line: "slug" or "slug | link label"
  heldFromList?: string;   // "1" when checked
}

/** A set save refused for one or more reasons, each shown to the editor. */
export class SetValidationError extends ValidationError {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join(' '));
    this.name = 'SetValidationError';
  }
}

export interface FreestyleSetListRow {
  slug: string;
  name: string;
  groupLabel: string;
  heldLabel: string;
  editHref: string;
}

export interface FreestyleSetListContent {
  rows: FreestyleSetListRow[];
  hasRows: boolean;
  newHref: string;
}

export interface FreestyleSetFormContent {
  /** Set on the edit form only; the create form takes the slug as a field. */
  slug?: string;
  isNew: boolean;
  formAction: string;
  cancelHref: string;
  submitted: FreestyleSetInput;
  groupOptions: FilterOption[];
  heldChecked: boolean;
  errors: string[];
  hasErrors: boolean;
  /** A field refused for its shape, keyed by its name, shown beside its input. */
  fieldErrors: Record<string, string>;
  saved: boolean;
}

export type UpdateSetResult = { status: 'saved' } | { status: 'unchanged' };

interface SetFields {
  displayName:  string;
  setGroup:     string;
  formula:      string;
  explanation:  string;
  relatedSets:  readonly { slug: string; label: string }[];
  heldFromList: boolean;
}

/** The fields a create records, named as the audit row names them. */
const SET_FIELD_NAMES = ['display_name', 'set_group', 'formula', 'explanation', 'related_sets', 'held_from_list'] as const;
const SET_NAME_MAX = 80;
// A formula and a related-set label are single lines on a page.
const SET_LINE_MAX = 400;
// No set needs more than a dozen related sets.
const SET_RELATED_MAX = 12;
// The gap between seeded display orders, so a new set lands after every other.
const SET_ORDER_STEP = 10;

function setGroupLabel(key: string): string {
  return SET_SUBTYPE_SPECS.find((s) => s.key === key)?.label ?? key;
}

/** Related sets as the form shows them: one a line, with the link label if any. */
function relatedSetLines(related: SetRecord['storedRelatedSets']): string {
  return related.map((s) => (s.label ? `${s.slug} | ${s.label}` : s.slug)).join('\n');
}

function setInputOf(r: SetRecord): FreestyleSetInput {
  return {
    displayName:  r.displayName,
    setGroup:     r.subtype,
    formula:      r.formula,
    explanation:  r.movementExplanation,
    relatedSets:  relatedSetLines(r.storedRelatedSets),
    heldFromList: r.heldFromEncyclopediaList ? '1' : '',
  };
}

function setFormContent(
  formAction: string,
  submitted: FreestyleSetInput,
  errors: string[],
  saved: boolean,
  isNew: boolean,
  fieldErrors: Record<string, string> = {},
): FreestyleSetFormContent {
  return {
    isNew,
    formAction,
    cancelHref:   '/admin/freestyle/sets',
    submitted,
    groupOptions: [
      ...(isNew && !submitted.setGroup ? [{ value: '', label: 'Choose a group', selected: true }] : []),
      ...SET_SUBTYPE_SPECS.map((s) => ({ value: s.key, label: s.label, selected: submitted.setGroup === s.key })),
    ],
    heldChecked:  submitted.heldFromList === '1',
    errors,
    hasErrors:    errors.length > 0,
    fieldErrors,
    saved,
  };
}

/**
 * The set-rule problems a save would add: the rules run over every set with this
 * one as submitted, and a problem the sets already had is not this save's to fix.
 */
function introducedSetProblems(slug: string, edited: SetRuleInput): string[] {
  const sets = canonicalSets();
  const nameOf = (s: string): string => sets.find((r) => r.slug === s)?.displayName ?? s;
  const asRule = (r: SetRecord): SetRuleInput => ({
    slug: r.slug, setGroup: r.subtype, sortOrder: r.sortOrder,
    relatedSetSlugs: r.storedRelatedSets.map((s) => s.slug),
  });
  const before = new Set(setRosterProblems(sets.map(asRule), nameOf).map((p) => `${p.slug}|${p.message}`));
  const roster = sets.some((r) => r.slug === slug)
    ? sets.map((r) => (r.slug === slug ? edited : asRule(r)))
    : [...sets.map(asRule), edited];
  return setRosterProblems(roster, nameOf)
    .filter((p) => !before.has(`${p.slug}|${p.message}`))
    .map((p) => (p.slug === slug ? p.message : `${nameOf(p.slug)}: ${p.message}`));
}

// Validates each field on its own; the set rules are checked by the caller.
// Collects every problem so the editor sees them all at once.
function validateSetFields(input: FreestyleSetInput): SetFields {
  const errors: string[] = [];
  const displayName = cleanUserText(input.displayName ?? '', 'single_line', 'displayName');
  if (!hasVisibleCharacter(displayName)) errors.push('Display name is required.');
  else if (displayName.length > SET_NAME_MAX) errors.push(`Display name must be ${SET_NAME_MAX} characters or fewer.`);

  const setGroup = (input.setGroup ?? '').trim();
  if (!SET_SUBTYPE_SPECS.some((s) => s.key === setGroup)) errors.push('Choose a set group from the list.');

  const formula = cleanUserText(input.formula ?? '', 'single_line', 'formula');
  if (formula.length > SET_LINE_MAX) errors.push(`Formula must be ${SET_LINE_MAX} characters or fewer.`);

  const explanation = cleanUserText(input.explanation ?? '', 'multi_line', 'explanation');
  if (!hasVisibleCharacter(explanation)) errors.push('Plain explanation is required.');
  else if (explanation.length > PROSE_MAX) errors.push(`Plain explanation must be ${PROSE_MAX} characters or fewer.`);

  const lines = (input.relatedSets ?? '').split(/\r?\n/)
    .map((line) => cleanUserText(line, 'single_line', 'relatedSets'))
    .filter((line) => line.length > 0);
  if (lines.length > SET_RELATED_MAX) errors.push(`Related sets takes at most ${SET_RELATED_MAX} entries.`);
  const relatedSets = lines.map((line) => {
    const bar = line.indexOf('|');
    const slug = (bar === -1 ? line : line.slice(0, bar)).trim();
    const label = bar === -1 ? '' : line.slice(bar + 1).trim();
    if (!SET_SLUG_PATTERN.test(slug)) {
      errors.push(`"${slug}" in related sets is not a set slug: use lowercase letters, digits and underscores.`);
    }
    if (label.length > SET_LINE_MAX) errors.push(`Each related-set label must be ${SET_LINE_MAX} characters or fewer.`);
    return { slug, label };
  });

  if (errors.length > 0) throw new SetValidationError(errors);
  return { displayName, setGroup, formula, explanation, relatedSets, heldFromList: input.heldFromList === '1' };
}

function setSaveBody(slug: string, sortOrder: number, f: SetFields): SaveItemBody {
  return {
    slug,
    display_name:   f.displayName,
    set_group:      f.setGroup,
    sort_order:     sortOrder,
    formula:        f.formula,
    explanation:    f.explanation,
    related_sets:   f.relatedSets.map((r) => ({ slug: r.slug, label: r.label })),
    held_from_list: f.heldFromList,
  };
}

// ── Family editor ─────────────────────────────────────────────────────────

export interface FreestyleFamilyInput {
  displayName?:          string;
  parentSlug?:           string;
  tier?:                 string;
  sortOrder?:            string;
  hook?:                 string;
  description?:          string;
  plainLanguageReading?: string;
  importance?:           string;
  howToRecognize?:       string;   // one cue per line
  relatedFamilySlugs?:   string;   // one family slug per line
  sharedStructure?:      string;
  trickPageNote?:        string;
  foldedLabels?:         string;   // one trick family label per line
}

const FAMILY_TIER_LABELS: Readonly<Record<(typeof FAMILY_TIERS)[number], string>> = {
  family_parent: 'Family parent',
  minor_lineage: 'Minor lineage',
};
const FAMILY_NAME_MAX = 80;
// The hook, the plain reading, the shared-structure line and each list entry are
// single lines on a page.
const FAMILY_LINE_MAX = 400;
// No family needs more than a dozen recognition cues, related families or labels.
const FAMILY_LIST_MAX = 12;
const FAMILY_SORT_MAX = 100000;
const FAMILY_SLUG_PATTERN = /^[a-z0-9_-]+$/;

interface FamilyFields {
  displayName:          string;
  parentSlug:           string | null;
  tier:                 (typeof FAMILY_TIERS)[number];
  sortOrder:            number;
  hook:                 string | null;
  description:          string | null;
  plainLanguageReading: string | null;
  importance:           string | null;
  howToRecognize:       readonly string[];
  relatedFamilySlugs:   readonly string[];
  sharedStructure:      string | null;
  trickPageNote:        string | null;
  foldedLabels:         readonly string[];
}

/** A family save refused for one or more reasons, each shown to the editor. */
export class FamilyValidationError extends ValidationError {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join(' '));
    this.name = 'FamilyValidationError';
  }
}

export interface FreestyleFamilyListRow {
  slug: string;
  name: string;
  tierLabel: string;
  parentName: string;
  sortOrder: number;
  editHref: string;
}

export interface FreestyleFamilyListContent {
  rows: FreestyleFamilyListRow[];
  hasRows: boolean;
}

export interface FreestyleFamilyEditContent {
  slug: string;
  formAction: string;
  cancelHref: string;
  submitted: FreestyleFamilyInput;
  parentOptions: FilterOption[];
  tierOptions: FilterOption[];
  errors: string[];
  hasErrors: boolean;
  /** A field refused for its shape, keyed by its name, shown beside its input. */
  fieldErrors: Record<string, string>;
  saved: boolean;
}

export type UpdateFamilyResult = { status: 'saved' } | { status: 'unchanged' };

function familyInputOf(r: FamilyRecord): FreestyleFamilyInput {
  return {
    displayName:          r.displayName,
    parentSlug:           r.parentSlug ?? '',
    tier:                 r.tier,
    sortOrder:            String(r.sortOrder),
    hook:                 r.hook ?? '',
    description:          r.description ?? '',
    plainLanguageReading: r.plainLanguageReading ?? '',
    importance:           r.importance ?? '',
    howToRecognize:       r.howToRecognize.join('\n'),
    relatedFamilySlugs:   r.relatedFamilySlugs.join('\n'),
    sharedStructure:      r.sharedStructure ?? '',
    trickPageNote:        r.trickPageNote ?? '',
    foldedLabels:         r.foldedLabels.join('\n'),
  };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** The non-empty lines of a list field, each cleaned as one line. */
function familyLines(raw: string | undefined, field: string): string[] {
  return (raw ?? '').split(/\r?\n/)
    .map((line) => cleanUserText(line, 'single_line', field))
    .filter((line) => line.length > 0);
}

// Validates each field on its own; the roster rules are checked by the caller.
// Collects every problem so the editor sees them all at once.
function validateFamilyFields(input: FreestyleFamilyInput): FamilyFields {
  const errors: string[] = [];
  const displayName = cleanUserText(input.displayName ?? '', 'single_line', 'displayName');
  if (!hasVisibleCharacter(displayName)) errors.push('Display name is required.');
  else if (displayName.length > FAMILY_NAME_MAX) errors.push(`Display name must be ${FAMILY_NAME_MAX} characters or fewer.`);

  const tierRaw = (input.tier ?? '').trim();
  const tier = (FAMILY_TIERS as readonly string[]).includes(tierRaw)
    ? (tierRaw as (typeof FAMILY_TIERS)[number])
    : null;
  if (tier === null) errors.push('Choose a tier from the list.');

  const sortRaw = (input.sortOrder ?? '').trim();
  if (!/^\d+$/.test(sortRaw) || Number(sortRaw) > FAMILY_SORT_MAX) {
    errors.push(`Display order must be a whole number from 0 to ${FAMILY_SORT_MAX}.`);
  }

  const line = (raw: string | undefined, field: string, label: string): string | null => {
    const v = cleanUserText(raw ?? '', 'single_line', field);
    if (v.length > FAMILY_LINE_MAX) errors.push(`${label} must be ${FAMILY_LINE_MAX} characters or fewer.`);
    return nullIfEmpty(v);
  };
  const prose = (raw: string | undefined, field: string, label: string): string | null => {
    const v = cleanUserText(raw ?? '', 'multi_line', field);
    if (v.length > PROSE_MAX) errors.push(`${label} must be ${PROSE_MAX} characters or fewer.`);
    return nullIfEmpty(v);
  };
  const list = (raw: string | undefined, field: string, label: string, slugs: boolean): string[] => {
    const lines = familyLines(raw, field);
    if (lines.length > FAMILY_LIST_MAX) errors.push(`${label} takes at most ${FAMILY_LIST_MAX} entries.`);
    for (const l of lines) {
      if (l.length > FAMILY_LINE_MAX) errors.push(`Each entry in ${label.toLowerCase()} must be ${FAMILY_LINE_MAX} characters or fewer.`);
      if (slugs && !FAMILY_SLUG_PATTERN.test(l)) errors.push(`"${l}" in ${label.toLowerCase()} is not a slug: use lowercase letters, digits, hyphens and underscores.`);
    }
    if (new Set(lines).size !== lines.length) errors.push(`${label} lists an entry twice.`);
    return lines;
  };

  const parentRaw = (input.parentSlug ?? '').trim();
  const fields = {
    displayName,
    parentSlug:           parentRaw === '' ? null : parentRaw,
    tier:                 tier ?? 'minor_lineage',
    sortOrder:            Number(sortRaw),
    hook:                 line(input.hook, 'hook', 'Hook'),
    description:          prose(input.description, 'description', 'Description'),
    plainLanguageReading: line(input.plainLanguageReading, 'plainLanguageReading', 'Plain-language reading'),
    importance:           prose(input.importance, 'importance', 'Why it matters'),
    howToRecognize:       list(input.howToRecognize, 'howToRecognize', 'How to recognize one', false),
    relatedFamilySlugs:   list(input.relatedFamilySlugs, 'relatedFamilySlugs', 'Related families', true),
    sharedStructure:      line(input.sharedStructure, 'sharedStructure', 'Shared structure'),
    trickPageNote:        prose(input.trickPageNote, 'trickPageNote', 'Trick-page note'),
    foldedLabels:         [...list(input.foldedLabels, 'foldedLabels', 'Folded labels', true)].sort(),
  };
  if (errors.length > 0) throw new FamilyValidationError(errors);
  return fields;
}

function familySaveBody(slug: string, f: FamilyFields): SaveItemBody {
  return {
    slug,
    display_name:           f.displayName,
    parent_slug:            f.parentSlug,
    tier:                   f.tier,
    sort_order:             f.sortOrder,
    hook:                   f.hook,
    description:            f.description,
    plain_language_reading: f.plainLanguageReading,
    importance:             f.importance,
    how_to_recognize:       f.howToRecognize,
    related_family_slugs:   f.relatedFamilySlugs,
    shared_structure:       f.sharedStructure,
    trick_page_note:        f.trickPageNote,
    folded_labels:          f.foldedLabels,
  };
}

// ── Modifier registry ─────────────────────────────────────────────────────

export interface FreestyleModifierInput {
  slug?:         string;
  modifierName?: string;
  addBonus?:     string;
  modifierType?: string;
  notes?:        string;
  beginnerNote?: string;
  // Edit only: where the browse-by-modifier view lists the modifier.
  browseGroup?:       string;   // '' = the catch-all group
  browseOrder?:       string;   // '' = no position
  browseFullSection?: string;   // "1" when checked
}

// The types the registry carries; the schema's comment names the same three.
export const MODIFIER_TYPES = ['body', 'set', 'rotational-qualifier'] as const;
const MODIFIER_SLUG_PATTERN = /^[a-z][a-z0-9_]*$/;
const MODIFIER_NAME_MAX = 80;
const MODIFIER_NOTES_MAX = 2000;
// The beginner note is a single line on a trick page.
const MODIFIER_LINE_MAX = 400;
// No modifier adds more than a handful; a larger number is a typing slip.
const MODIFIER_ADD_MAX = 9;

interface ModifierDbRow {
  slug: string;
  modifier_name: string;
  add_bonus: number;
  add_bonus_rotational: number;
  modifier_type: string;
  notes: string | null;
  beginner_note: string | null;
  browse_group: string | null;
  browse_order: number | null;
  browse_full_section: number;
}

interface ModifierFields {
  name: string;
  addBonus: number;
  type: string;
  notes: string | null;
  beginnerNote: string | null;
  browseGroup: string | null;
  browseOrder: number | null;
  browseFullSection: boolean;
}

export interface FreestyleModifierRegistryRow {
  slug: string;
  name: string;
  addBonus: number;
  typeLabel: string;
  editHref: string;
}

export interface FreestyleModifierRegistryContent {
  rows: FreestyleModifierRegistryRow[];
  hasRows: boolean;
  typeOptions: FilterOption[];
  submitted: FreestyleModifierInput;
  error?: string;
  /** A refused field's message keyed by its name, shown beside its input. */
  fieldErrors: Record<string, string>;
  /** The result of the action that just returned here (a create or save), or null. */
  outcome: OutcomeNoticeView | null;
}

export interface FreestyleModifierEditContent {
  slug: string;
  formAction: string;
  cancelHref: string;
  submitted: FreestyleModifierInput;
  typeOptions: FilterOption[];
  browseGroupOptions: FilterOption[];
  browseFullSectionChecked: boolean;
  error?: string;
  /** A refused field's message keyed by its name, shown beside its input. */
  fieldErrors: Record<string, string>;
}

export interface FreestyleModifierAffectedTrick {
  name: string;
  editHref: string;
  storedAdd: string;
  computedAfter: number;
}

export interface FreestyleModifierConfirmContent {
  slug: string;
  name: string;
  addBefore: number;
  addAfter: number;
  affected: FreestyleModifierAffectedTrick[];
  hasAffected: boolean;
  formAction: string;
  cancelHref: string;
  // The submitted form, carried through the confirm page unchanged.
  submitted: FreestyleModifierInput;
}

export type UpdateModifierResult =
  | { status: 'saved'; text: string }
  | { status: 'unchanged' }
  | { status: 'confirm'; page: PageViewModel<FreestyleModifierConfirmContent> };

function modifierTypeOptions(selected: string | undefined): FilterOption[] {
  return MODIFIER_TYPES.map((t) => ({ value: t, label: MODIFIER_TYPE_LABEL[t] ?? t, selected: selected === t }));
}

function validateModifierFields(input: FreestyleModifierInput): ModifierFields {
  const name = cleanUserText(input.modifierName ?? '', 'single_line', 'modifierName');
  if (!hasVisibleCharacter(name)) throw new ValidationError('Modifier name is required.');
  if (name.length > MODIFIER_NAME_MAX) {
    throw new ValidationError(`Modifier name must be ${MODIFIER_NAME_MAX} characters or fewer.`);
  }
  const addRaw = (input.addBonus ?? '').trim();
  if (!/^\d+$/.test(addRaw) || Number(addRaw) > MODIFIER_ADD_MAX) {
    throw new ValidationError(`ADD must be a whole number from 0 to ${MODIFIER_ADD_MAX}.`);
  }
  const type = (input.modifierType ?? '').trim();
  if (!(MODIFIER_TYPES as readonly string[]).includes(type)) {
    throw new ValidationError('Choose a modifier type from the list.');
  }
  const notes = cleanUserText(input.notes ?? '', 'multi_line', 'notes');
  if (notes.length > MODIFIER_NOTES_MAX) {
    throw new ValidationError(`Notes must be ${MODIFIER_NOTES_MAX} characters or fewer.`);
  }
  const beginnerNote = cleanUserText(input.beginnerNote ?? '', 'single_line', 'beginnerNote');
  if (beginnerNote.length > MODIFIER_LINE_MAX) {
    throw new ValidationError(`Beginner note must be ${MODIFIER_LINE_MAX} characters or fewer.`);
  }
  const browseGroup = (input.browseGroup ?? '').trim() || null;
  const orderRaw = (input.browseOrder ?? '').trim();
  if (orderRaw !== '' && !/^\d+$/.test(orderRaw)) {
    throw new ValidationError('Browse position must be a whole number zero or greater.');
  }
  const browseOrder = orderRaw === '' ? null : Number(orderRaw);
  const browseProblems = modifierBrowseProblems({ group: browseGroup, order: browseOrder });
  if (browseProblems.length > 0) throw new ValidationError(browseProblems.join(' '));
  return {
    name, addBonus: Number(addRaw), type, notes: nullIfEmpty(notes),
    beginnerNote: nullIfEmpty(beginnerNote),
    browseGroup, browseOrder, browseFullSection: input.browseFullSection === '1',
  };
}

function modifierSaveBody(slug: string, fields: ModifierFields): Record<string, string | number | null> {
  return {
    slug,
    modifier_name: fields.name,
    add_bonus: fields.addBonus,
    add_bonus_rotational: fields.addBonus,
    modifier_type: fields.type,
    notes: fields.notes,
    beginner_note: fields.beginnerNote,
    browse_group: fields.browseGroup,
    browse_order: fields.browseOrder,
    browse_full_section: fields.browseFullSection ? 1 : 0,
  };
}

// The browse groups a modifier can be placed in, with the catch-all as "none".
function browseGroupOptions(selected: string | undefined): FilterOption[] {
  return [
    { value: '', label: 'None (listed under Other tracked operators)', selected: !selected },
    ...MODIFIER_CLUSTERS.filter((c) => isModifierCluster(c.key))
      .map((c) => ({ value: c.key, label: c.label, selected: selected === c.key })),
  ];
}

// Computed ADD is the base trick's ADD plus the bonus of each linked modifier the
// public trick page adds up, which leaves out one the base's own ADD already
// counts. A trick is listed when that matches its stored ADD now and would not
// with the new bonus.
function modifierConfirmPage(
  current: ModifierDbRow,
  fields: ModifierFields,
  input: FreestyleModifierInput,
): PageViewModel<FreestyleModifierConfirmContent> {
  const bonus = new Map(
    (freestyleTrickModifiers.listAll.all() as ModifierDbRow[]).map((m) => [m.slug, m.add_bonus]),
  );
  const rows = freestyleTrickModifiers.listLinkedTrickModifiers.all(current.slug) as {
    trick_slug: string; canonical_name: string; adds: string | null; base_adds: string | null; modifier_slug: string;
  }[];
  const byTrick = new Map<string, typeof rows>();
  for (const r of rows) byTrick.set(r.trick_slug, [...(byTrick.get(r.trick_slug) ?? []), r]);

  const affected: FreestyleModifierAffectedTrick[] = [];
  for (const [trickSlug, links] of byTrick) {
    const first = links[0]!;
    if (!first.adds || !/^\d+$/.test(first.adds) || !first.base_adds || !/^\d+$/.test(first.base_adds)) continue;
    const stored = Number(first.adds);
    const baseAdds = Number(first.base_adds);
    const baseSlug = (freestyleTricks.getForCurationBySlug.get(trickSlug) as CurationEditDbRow).base_trick;
    const carriedByBase = new Map(baseSlug === null ? [] : [[
      baseSlug,
      (freestyleTrickModifiers.listLinksByTrickSlug.all(baseSlug) as ModifierLinkDbRow[])
        .map((m) => ({ slug: m.modifier_slug })),
    ]]);
    // The links the trick page adds up under the given bonuses.
    const shown = (bonusOf: (m: string) => number) => linksBeyondBase(
      links.map((l) => ({ modifier_slug: l.modifier_slug, add_bonus: bonusOf(l.modifier_slug) })),
      trickSlug, baseSlug, carriedByBase, baseAdds, stored,
    );
    const total = (shownLinks: readonly { add_bonus: number }[]) =>
      shownLinks.reduce((sum, l) => sum + l.add_bonus, baseAdds);
    const before = (m: string) => bonus.get(m) ?? 0;
    const after = (m: string) => (m === current.slug ? fields.addBonus : before(m));

    const shownNow = shown(before);
    if (total(shownNow) !== stored || total(shown(after)) === stored) continue;
    affected.push({
      name: first.canonical_name,
      editHref: `/admin/freestyle/tricks/${trickSlug}/edit`,
      storedAdd: first.adds,
      computedAfter: total(shownNow.map((l) => ({ add_bonus: after(l.modifier_slug) }))),
    });
  }

  return {
    seo:  { title: `Confirm ADD Change for ${trickDisplayName(current.modifier_name)}` },
    page: {
      sectionKey: 'admin', pageKey: 'admin_freestyle_modifier_add_confirm',
      title: `Confirm ADD Change for ${trickDisplayName(current.modifier_name)}`,
      instructions: {
        what: 'The confirm step before a modifier\'s ADD changes.',
        why: 'The new ADD is scored at once on every trick that links this modifier.',
        how: 'Check the tricks listed below, then save the change or cancel it.',
      },
    },
    content: {
      slug:      current.slug,
      name:      current.modifier_name,
      addBefore: current.add_bonus,
      addAfter:  fields.addBonus,
      affected,
      hasAffected: affected.length > 0,
      formAction: `/admin/freestyle/modifiers/${current.slug}/edit`,
      cancelHref: `/admin/freestyle/modifiers/${current.slug}/edit`,
      submitted: {
        modifierName: input.modifierName ?? '',
        addBonus:     input.addBonus ?? '',
        modifierType: input.modifierType ?? '',
        notes:        input.notes ?? '',
        beginnerNote: input.beginnerNote ?? '',
        browseGroup:       input.browseGroup ?? '',
        browseOrder:       input.browseOrder ?? '',
        browseFullSection: input.browseFullSection ?? '',
      },
    },
  };
}

function emptyToNull(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

// A cleaned field already carries no edge whitespace; empty clears it to null.
function nullIfEmpty(value: string): string | null {
  return value === '' ? null : value;
}
