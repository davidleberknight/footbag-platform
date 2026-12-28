/**
 * FreestyleService -- freestyle section pages (read-only). Every page is public and
 * unauthenticated except one admin page, the Emerging Vocabulary workbench at
 * GET /admin/freestyle/emerging-vocabulary (getInternalEmergingVocabularyPage), which the admin
 * mount gates. Each page method returns PageViewModel<...Content>.
 *
 * Serves:
 *   - Landing: GET /freestyle (getLandingPage).
 *   - Trick dictionary: GET /freestyle/tricks (getFreestyleTricksIndexPage),
 *     GET /freestyle/tricks/:add (all-digits segment; getFreestyleTricksIndexPage with
 *     addTier; the canonical URL for one ADD tier), GET /freestyle/tricks/:slug
 *     (getTrickDetailPage), GET /freestyle/families/:slug
 *     (getFamilyDetailPage; first-class Family Parents only).
 *   - Search: GET /freestyle/search (getFreestyleTrickSearchPage), /freestyle/search/suggest
 *     (getSearchSuggestions).
 *   - Reference: GET /freestyle/glossary (getGlossaryPage; the A–Z term list),
 *     /freestyle/concepts (getConceptsPage; the short conceptual reference), /freestyle/operators
 *     (getOperatorsPage), /freestyle/modifier/:slug (getModifierDetail -> teaching | stub),
 *     /freestyle/notation-article (getJobsNotationArticlePage), /freestyle/emerging-vocabulary
 *     (getObservationalLayerPage; Open Investigations counted by investigation, then the
 *     Name Archive, searched by ?q= over name or source and narrowed by ?outcome=).
 *   - Sets: /freestyle/sets (getSetsEncyclopediaPage, with Holden's compilation from
 *     getHoldenCompilation), /freestyle/sets/:slug (getCanonicalSetDetailPage).
 *   - Analysis: /freestyle/records (getRecordsPage), /freestyle/competition
 *     (getFreestyleCompetitionPage), /freestyle/partnerships (getFreestylePartnershipsPage),
 *     /freestyle/add-analysis (getAddAnalysisPage), /freestyle/combo-analysis
 *     (getComboAnalysisPage), /freestyle/by-the-numbers (getByTheNumbersPage).
 *   - Pedagogy: /freestyle/start (getStartPage, ending with the six next-step lessons),
 *     /freestyle/history (getFreestyleHistoryPage).
 *
 * Rendering contract:
 *   - Every trick-dictionary browse view renders the same shared two-line trick row; the
 *     card-uniformity contract is mechanically tested across all browse views.
 *   - Detail routes for trick and modifier throw NotFoundError on an unknown slug, which renders
 *     404 (anti-enumeration); getCanonicalSetDetailPage and getFamilyDetailPage instead return
 *     null for an unknown or non-first-class slug (the controller maps null to 404).
 *   - A trick's Difficulty breakdown (the readable ADD derivation) renders only on its trick
 *     page and on ADD Analysis; browse rows and the landing show the ADD value alone, and a
 *     trick with no published derivation shows none rather than a placeholder.
 *
 * Ontology layering (load-bearing, never collapsed):
 *   - Canonical curated tricks are the only first-class structures. The observational / emerging-
 *     vocabulary layer is overlap-safe by construction, never inlines into canonical surfaces, and
 *     its entries carry a distinct tracked tag rather than a canonical hashtag chip, so a visible
 *     tag never implies official status. An observational name links to a trick page only where
 *     it already maps to a live Dictionary trick.
 *   - The public family browse layer and modifier clusters are navigation/display layers only and
 *     carry no canonical-ontology weight.
 *   - The deep family / topology / modifier / set doctrine and the curator-content authoring rules
 *     are owned by the freestyle dictionary and dictionary-surface skills and the committed
 *     content modules; current editorial pilots and allow-lists live in the code
 *     and the maintainers' private tracker, not in this contract.
 */
import {
  FreestyleLeaderRow, FreestyleRecordRow, FreestyleTrickRow, FreestyleTrickModifierRow,
  FreestyleTrickRowWithStatus, FreestyleTrickDetailRow,
  FreestyleTrickAliasRow, FreestyleMediaCoveredSourceRow,
  FreestyleTrickModifierLinkRow, FreestyleTrickModifierLinkDetailRow,
  FreestyleModifierLinkPairRow,
  FreestyleWorldChampionRow,
  FreestylePartnershipRow,
  freestyleRecords, freestyleTricks, freestyleTrickModifiers, freestyleTrickAliases,
  freestyleMediaLinks,
  freestyleCompetition, freestylePartnerships, media,
  queryCuratorMediaTags,
  searchFreestyleTricksByText,
} from '../db/db';
import { getMediaStorageAdapter } from '../adapters/mediaStorageAdapter';
import { runSqliteRead } from './sqliteRetry';
import { NotFoundError } from './serviceErrors';
import { PageViewModel } from '../types/page';
import type { SportSectionProseSegment } from '../types/sportSection';
import { PUBLIC_FREESTYLE_RECORD_CONFIDENCES } from './freestyleRecordVisibility';

/** The record whose progression the records page shows, by the maintainer's ruling. */
const FEARLESS_RECORD_NAME = 'Unique Fearless';
import { personHref, type PersonLinkViewer } from './personLink';
import { PLAYER_TAG_PREFIX, slugifyForTag } from './slugify';
import { SPORT_MEDIA_HASHTAGS } from './sportCategories';
import { VideoMedia, expandVideoFromMediaItem } from './videoMedia';
import { shapePartnershipPair } from './playerShaping';
import {
  FreestyleRecordViewModel,
  recordTypeLabel,
  shapeFreestyleRecord,
  stripDisplaySideQualifier,
  trickNameToSlug,
  recordTrickNameToSlug,
  recordCountValue,
  slugToHashtag,
} from './freestyleRecordShaping';
import { trickDisplayName } from '../lib/trickDisplayName';
import { toTitleCase } from '../lib/titleCase';
import { fitsHeroLine } from '../lib/heroLine';
import { FORUM_URL } from '../lib/forumUrl';
import { buildActiveTrickAddsLookup, buildActiveTrickNameLookup, buildActiveTrickSlugResolver } from './freestyleResolvableSlugs';
import {
  NotationDisplay,
  shapeNotationDisplay,
  buildNotationLookupContext,
} from './notationRendering';
import {
  OperationalToken,
  shapeOperationalNotationDisplay,
} from './operationalNotationRendering';
import {
  FreestyleRelatedTrick,
  FreestyleRelativeSideVariants,
  buildRelatedTricks,
  buildRelativeSideVariants,
  buildClosestRelatives,
  observationalNotesFor,
  baseAtomCrossLinkFor,
  trickKindOf,
  rawFamilyOf,
  effectiveFamilyOf,
} from './freestyleRelatedTricks';
import type { FreestyleStructuralRelative, FreestyleObservationalNote } from './freestyleRelatedTricks';
import {
  SymbolicEducationCta,
  buildSymbolicEducationCtas,
} from './symbolicTrickPanels';
import {
  ModifierFamilyPageContent,
  buildModifierFamilyPage,
  hasModifierFamilyPage,
} from './symbolicModifierEducation';
import {
  buildSetEducationContent,
  isSetFirstSlug,
  isRouteMigratedSet,
  type SetEducationContent,
  UPTIME_REINTERPRETATION_LADDERS,
} from './symbolicSetEducation';
import {
  operatorRecords,
  findOperator,
  coreOperatorDefinition,
  operatorPageGroupSlugs,
  operatorPageGroupOf,
  modifierBrowse,
  type ModifierBrowse,
} from './freestyleOperatorRegistry';
import { OPERATOR_INDEX_AXES } from '../content/freestyleOperatorIndex';
import { FOUNDATIONAL_MOVE_ORDER } from '../content/freestyleLandingContent';
import { isCoreTrick } from './coreTrickRegistry';
import {
  HISTORY_NARRATIVE,
  type HistoryNarrative,
} from '../content/freestyleHistoryNarrative';
import { loadSiteVideo, loadSiteVideoMedia } from './siteMediaService';
import { glossaryTerms, type GlossaryTermRecord } from './freestyleGlossaryRegistry';
import {
  familyLabels,
  familyPageHref,
  familyParentLabels,
  familyParentOf,
  familyRecord,
  familyTier,
  familyTrickPageNote,
  familyWithAncestors,
  isOfficialFamilyParent,
  publicDisplayFamilies,
  publicFamilyOrder,
  resolveDisplayFamily,
  type PublicDisplayFamily,
} from './freestyleFamilyRegistry';
import {
  JOBS_NOTATION_ARTICLE, JOBS_NOTATION_ARTICLE_TITLE, type JobsNotationExample,
} from '../content/jobsNotationArticle';
// One bar of the family-endings chart on By the Numbers: a catch surface
// (tricks finishing on it) or a family (its membership).
interface TopologyHistogramRow {
  label: string;
  count: number;
  tier:  'surface' | 'family';
}
import { MODIFIER_CLUSTERS, SET_UPTIME_CLUSTER } from '../content/freestyleModifierClusters';
import { quantityLadderFor } from './freestyleQuantityLadders';
import { SET_REVIEW_ASPECTS, SET_SUBTYPE_SPECS } from '../content/freestyleCanonicalSets';
import {
  canonicalSets,
  findCanonicalSetBySlug,
  type SetRecord,
} from './freestyleSetRegistry';
import { COMPETITION_FORMATS } from '../content/freestyleCompetitionFormats';
import {
  isDescriptionRedundantWithNotation,
  isDescriptionStructuralPlaceholder,
  REV_ZERO_EXPLAINER,
} from '../content/freestyleSemanticOverrides';
import {
  FREESTYLE_ADD_ANALYSIS_CONTENT,
  type AddAnalysisContent,
} from '../content/freestyleAddAnalysisContent';
import {
  FREESTYLE_COMBO_ANALYSIS_CONTENT,
  RUN_QUALITY_ENTRIES,
  type ComboAnalysisContent,
  type ComboAnalysisRunQualityEntry,
} from '../content/freestyleComboAnalysisContent';

// The numeric run-quality ladder for the glossary: Tiltless through Godly, each
// defined by the minimum ADD every trick in a run must reach. Genuine and BOP are
// deliberately excluded because they are not floor-of-ADD tiers (Genuine is
// Guiltless minus BOP; BOP is a named trick set); the combo-analysis authority
// carries all of them. Sourced from that authority so the definitions have one home.
const RUN_QUALITY_LADDER: readonly ComboAnalysisRunQualityEntry[] = [
  'run-quality-tiltless', 'run-quality-guiltless', 'run-quality-tripless',
  'run-quality-fearless', 'run-quality-beastly', 'run-quality-godly',
].map(anchor => {
  const entry = RUN_QUALITY_ENTRIES.find(e => e.anchorId === anchor);
  if (!entry) throw new Error(`run-quality ladder anchor missing from authority: ${anchor}`);
  return entry;
});
import {
  OBSERVATIONAL_TRICKS,
} from '../content/freestyleObservationalTricks';
// Current: Emerging Vocabulary is read from a generated module, frozen at go-live. This is a
// temporarily accepted deviation from the rule that no file under src/ is generated, taken only
// because of schedule risk to go-live and because the refactor is large and low priority; until
// it is done no admin can record or change a ruling in the app.
// Target: these reads come from the Emerging Vocabulary database tables, derived per request, and
// the generated module is deleted, in the post-go-live cleanup of the maintainers' private plan.
import {
  OBSERVATIONAL_UNIVERSE,
  OBSERVATIONAL_UNIVERSE_STATS,
  EMERGING_QUESTIONS,
  EMERGING_DECISION_GROUPS,
  EXTERNAL_ADJUDICATIONS,
  type ObservationalUniverseRow,
  type EmergingQuestion,
  type EmergingDecisionGroup,
} from '../content/freestyleObservationalUniverse';
import { EV_REVIEW_HELD_NAMES } from '../content/freestyleEvReviewHold';
import { personLocation } from './countryUtils';
import { archiveLinkService } from './archiveLinkService';
import {
  START_NEXT_STEPS,
  START_NEXT_STEPS_INTRO,
  type StartNextStep,
  type StartNextStepSource,
} from '../content/freestyleStartNextSteps';

/**
 * The records page's line naming who holds the most current public records:
 * "<name> holds the most trick records, with <n>." or, for a tie, "<a> and <b>
 * hold the most trick records, with <n> each." Rows arrive highest count first.
 */
function recordLeaderSegments(viewer: PersonLinkViewer, rows: FreestyleLeaderRow[]): SportSectionProseSegment[] {
  if (rows.length === 0) return [];
  const top = rows[0].record_count;
  const leaders = rows.filter(r => r.record_count === top);
  const segments: SportSectionProseSegment[] = [];
  leaders.forEach((r, i) => {
    if (i > 0) segments.push({ text: i === leaders.length - 1 ? ' and ' : ', ' });
    const href = personHref(viewer, {
      memberSlug: r.holder_member_slug, memberIsHonoree: r.holder_is_honoree,
      personId: r.person_id, personHasPublicPage: r.holder_has_public_page,
    });
    segments.push(href ? { text: r.holder_name, href } : { text: r.holder_name });
  });
  segments.push({
    text: leaders.length === 1
      ? ` holds the most trick records, with ${top}.`
      : ` hold the most trick records, with ${top} each.`,
  });
  return segments;
}

function labelForType(recordType: string): string {
  return recordTypeLabel(recordType);
}

// ── Media-tag display shaping ───────────────────────────────────────────
// Raw tags come from media_tags.tag_display (e.g., "#torque", "#curated",
// "#trick"). The browse-surface render filters out noise (`#trick` is
// universally redundant on freestyle media; `#freestyle` is redundant on
// freestyle-only surfaces) and sorts the remainder by pedagogical priority so trick-slug tags lead.
//
// Restraint-first: maintainer-named hard requirement. Hashtag
// layer is part of the visible symbolic/navigation language, not hidden
// metadata. Goal: pedagogical readability via repeated exposure.
const MEDIA_TAG_SUPPRESS = new Set(['#trick']);
const MEDIA_TAG_KIND_ORDER: MediaTagDisplay['kind'][] = [
  'trick', 'player', 'source', 'creator', 'content-type', 'event', 'sport', 'quality', 'other',
];
const MEDIA_TAG_KNOWN_SOURCES = new Set([
  '#passback_records', '#tricks_of_the_trade', '#shred_global',
  '#anz_trikz', '#footbag_finland', '#footbag_hof_archive',
]);
const MEDIA_TAG_KNOWN_CONTENT_TYPES = new Set(['#tutorial', '#demo', '#record']);
const MEDIA_TAG_KNOWN_SPORTS = new Set(SPORT_MEDIA_HASHTAGS);
const MEDIA_TAG_KNOWN_QUALITY = new Set(['#curated']);

function classifyMediaTag(tag: string, trickTags: ReadonlySet<string>): MediaTagDisplay['kind'] {
  if (tag.startsWith('#by_'))    return 'creator';
  // A player tag names a person, never a trick, so it must not sort or read
  // among the trick tags.
  if (tag.startsWith(PLAYER_TAG_PREFIX)) return 'player';
  if (tag.startsWith('#event_')) return 'event';
  if (MEDIA_TAG_KNOWN_SOURCES.has(tag))       return 'source';
  if (MEDIA_TAG_KNOWN_CONTENT_TYPES.has(tag)) return 'content-type';
  if (MEDIA_TAG_KNOWN_SPORTS.has(tag))        return 'sport';
  if (MEDIA_TAG_KNOWN_QUALITY.has(tag))       return 'quality';
  // A trick tag is one the dictionary holds, as a trick name or an alias. Any
  // other tag (a set, a club, a member's own word) is not a trick and sorts last,
  // so it never reads among the trick tags.
  return trickTags.has(tag.toLowerCase()) ? 'trick' : 'other';
}

// Every hashtag the trick dictionary holds, trick names and aliases, in the
// lowercase stored form, for telling a trick tag from any other.
function dictionaryTrickTags(): Set<string> {
  const tags = new Set<string>();
  for (const r of freestyleTricks.listAllSlugs.all() as { slug: string }[]) tags.add(`#${r.slug}`);
  for (const r of freestyleTrickAliases.listAllAliasSlugs.all() as { alias_slug: string }[]) tags.add(`#${r.alias_slug}`);
  return tags;
}

export function shapeMediaTagsForBrowse(
  rawTags: readonly string[],
  opts: { surfaceContext?: 'freestyle-only' | 'cross-sport'; trickTags?: ReadonlySet<string> } = {},
): MediaTagDisplay[] {
  const surfaceContext = opts.surfaceContext ?? 'freestyle-only';
  const trickTags = opts.trickTags ?? new Set<string>();
  const seen = new Set<string>();
  const out: MediaTagDisplay[] = [];
  for (const raw of rawTags) {
    if (!raw) continue;
    const tag = raw.trim();
    if (!tag.startsWith('#')) continue;
    if (MEDIA_TAG_SUPPRESS.has(tag)) continue;
    if (surfaceContext === 'freestyle-only' && tag === '#freestyle') continue;
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push({ display: tag, kind: classifyMediaTag(tag, trickTags) });
  }
  out.sort((a, b) => {
    const ai = MEDIA_TAG_KIND_ORDER.indexOf(a.kind);
    const bi = MEDIA_TAG_KIND_ORDER.indexOf(b.kind);
    if (ai !== bi) return ai - bi;
    return a.display.localeCompare(b.display);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Shaped types for templates
// ---------------------------------------------------------------------------

export interface FreestyleRecordGroup {
  recordType: string;
  label: string;
  records: FreestyleRecordViewModel[];
}

/** A row of a trick page's records table: the record, with "Earlier record" when it was beaten. */
export type FreestyleTrickRecordRowViewModel = FreestyleRecordViewModel & { statusLabel: string | null };

/** One step in a record's progression, oldest first, labelled by its status. */
export interface FreestyleRecordProgressionStep {
  value: number | string | null;
  holderName: string;
  holderHref: string | null;
  year: string | null;
  /** "provisional" for an unconfirmed step, "current record" for the standing one, else null. */
  statusLabel: string | null;
}

export interface FreestyleRecordsContent {
  // The opening paragraph: what these records are, linking to the official
  // IFPA records on the Consecutives page.
  introSegments: SportSectionProseSegment[];
  // Who holds the most current public records, each name linked where a
  // person page exists; empty when there are no records.
  leaderSegments: SportSectionProseSegment[];
  // The Unique Fearless record over time, provisional steps labelled as such;
  // empty when no step is recorded, and the section is then not drawn.
  fearlessProgression: FreestyleRecordProgressionStep[];
  groups: FreestyleRecordGroup[];
  totalRecords: number;
  totalHolders: number;
  // Count of records whose canonical identity is under curator review, each
  // shown with a "Needs curator review" status and its open question; drives
  // the explanatory note for that cohort.
  curatorReviewCount: number;
}

export interface FreestyleTrickSearchResult {
  /** Result-kind discriminator, so a mixed-results client branches on the value rather than a missing field. */
  type: 'trick';
  slug: string;
  name: string;
  href: string;
  adds: string | null;
  category: string | null;
  /** The alias the query matched, when the canonical name did not match directly. */
  matchedAlias: string | null;
}

export interface FreestyleFamilySearchResult {
  /** Result-kind discriminator, so a mixed-results client branches on the value rather than a missing field. */
  type: 'family';
  slug: string;
  name: string;
  href: string;
  /** Distinguishes the result kind on mixed surfaces (typeahead badge). */
  typeLabel: 'Family';
}

export interface FreestyleSearchContent {
  query: string;
  hasQuery: boolean;
  tooShort: boolean;
  familyResults: FreestyleFamilySearchResult[];
  hasFamilyResults: boolean;
  results: FreestyleTrickSearchResult[];
  resultCount: number;
  hasMore: boolean;
  /** True when a well-formed query matched neither a family nor a trick. */
  hasNoResults: boolean;
  /** The Emerging Vocabulary page's Name Archive, searched for the same text. */
  nameArchiveHref: string;
  /** The same address with no text, which the suggestions script fills in. */
  nameArchiveBlankHref: string;
}

function nameArchiveSearchHref(query: string): string {
  return `/freestyle/emerging-vocabulary?q=${encodeURIComponent(query)}#name-archive`;
}

const TRICK_SEARCH_MIN_LENGTH = 2;

// Space, hyphen, and underscore are interchangeable in family naming, so the
// query and the candidate names are folded to one separator before matching.
function foldSearchSeparators(s: string): string {
  return s.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
}

// Family names are also written with or without a word break ("Double Leg
// Over" and "double legover", "leg over" and "Legover"), so a query also
// matches a name with every separator removed from both. That joined match
// must begin where one of the name's words begins, so a short word does not
// match across a word break inside a name ("ego" in "doublelegover").
function matchesWithoutWordBreaks(name: string, query: string): boolean {
  const q = foldSearchSeparators(query).replace(/ /g, '');
  const words = foldSearchSeparators(name).split(' ');
  return words.some((_, i) => words.slice(i).join('').startsWith(q));
}

// A trick slug is one lowercase underscore token, and the display name maps onto
// it by joining its words with underscores. Folding the visitor's query the same
// way lets a query typed with spaces match the slug, and leaves a pasted
// underscore form untouched. A hyphen inside a name is a real character rather
// than a separator, but it still becomes an underscore in the slug, so it folds
// here too.
function foldQueryToSlugForm(s: string): string {
  return s.toLowerCase().replace(/[\s_-]+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * Family-page search over the public display roster, gated by exactly the
 * family-detail route's own servability rule (official Family Parent with a
 * public label), so a result can never link to a page that would 404.
 * Case-insensitive substring match on the display label and the slug,
 * separator-folded, or the same name and query with their word breaks removed
 * from the start of one of the name's words; closest (shortest) label first.
 */
function searchPublicFamilies(query: string, limit: number): FreestyleFamilySearchResult[] {
  const q = foldSearchSeparators(query);
  if (q.length < TRICK_SEARCH_MIN_LENGTH) return [];
  return publicDisplayFamilies()
    .flatMap(f => {
      const href = familyPageHref(f.slug);
      return href === null ? [] : [{ ...f, href }];
    })
    .filter(f =>
      foldSearchSeparators(f.label).includes(q) || foldSearchSeparators(f.slug).includes(q)
      || matchesWithoutWordBreaks(f.label, query) || matchesWithoutWordBreaks(f.slug, query))
    .sort((a, b) => a.label.length - b.label.length || a.label.localeCompare(b.label))
    .slice(0, limit)
    .map(f => ({
      type: 'family' as const,
      slug: f.slug,
      name: f.label,
      href: f.href,
      typeLabel: 'Family' as const,
    }));
}

function runTrickSearch(query: string, limit: number): FreestyleTrickSearchResult[] {
  const q = query.trim();
  // The length gate reads the folded form, so a query made only of separators is
  // rejected here rather than reaching the slug arm as an empty pattern, which
  // would match every active trick.
  const slugQ = foldQueryToSlugForm(query);
  if (slugQ.length < TRICK_SEARCH_MIN_LENGTH) return [];
  return runSqliteRead('freestyleTricks.search', () => {
    const rows = searchFreestyleTricksByText(q, slugQ, limit * 4);
    const seen = new Set<string>();
    const out: FreestyleTrickSearchResult[] = [];
    for (const r of rows) {
      if (seen.has(r.slug)) continue;
      seen.add(r.slug);
      const matchedAlias =
        r.matched_alias && r.matched_alias.toLowerCase() !== r.canonical_name.toLowerCase()
          ? toTitleCase(r.matched_alias)
          : null;
      out.push({
        type: 'trick',
        slug: r.slug,
        name: trickDisplayName(r.canonical_name),
        href: `/freestyle/tricks/${r.slug}`,
        adds: r.adds ?? null,
        category: r.category ?? null,
        matchedAlias,
      });
      if (out.length >= limit) break;
    }
    return out;
  });
}

export interface FreestyleLandingExplainer {
  /** Optional section heading. Empty string when no heading should render
   *  (e.g. portal lede paragraphs that sit directly under the hero
   *  without an h2 banner). */
  heading: string;
  paragraphs: string[];
}

export interface FreestyleDemoVideo {
  mp4Url: string;
  posterUrl: string;
  caption: string;
}

// Core Tricks compact symbolic object — see PART H-pre of the IA plan.
// A canonical row is rendered as: #slug + zero-or-more `≡ reading` lines +
// optional symbolic notation + ADD. Atoms typically omit the `≡` and
// symbolic-notation slots; compounds typically surface one or more `≡`
// stopping-depth readings.
//
// Field naming: `addNumeric` (not `add`) avoids collision with the
// Handlebars helper named `add` registered in src/app.ts. The template
// renders `{{addNumeric}}` — using `{{add}}` would resolve to the helper
// and produce "[object Object]undefined" output.
export interface FreestyleCoreTrickCard {
  slug:       string;        // the dictionary slug (drives the anchor and the href)
  addNumeric: number | null; // null when the row is missing or carries no ADD
}

// Featured-strip item — a single compact card on the merged landing
// "Featured" strip. The
// strip merges what were two separate sections (Competition Formats +
// Demonstrations) into one curated grid. Both kinds use the same shape;
// competition-format identity comes from the title (Circle / Sick 3 /
// Shred 30), not from a separate field. The cards carry no hashtag chips:
// the strip is a showcase, and tag browsing has its own entrances.
export interface FreestyleFeaturedItem {
  key:     string;             // stable id for anchors (e.g., "circle", "conlon-1998")
  title:   string;             // display heading (e.g., "Circle", "Footbag 2026: San Marino")
  caption: string | null;      // optional one-line context; never a paragraph
  media:   VideoMedia;         // video-facade payload (required; never null)
}

// One displayable media-tag chip. `kind` drives optional CSS tier styling.
// Built by shapeMediaTagsForBrowse from raw `#`-prefixed tag strings.
export interface MediaTagDisplay {
  display: string;   // verbatim including '#' prefix (e.g., "#torque")
  kind:    'trick' | 'player' | 'source' | 'creator' | 'content-type' | 'event' | 'quality' | 'sport' | 'other';
}

// "Freestyle by the Numbers" landing band: summary cards, each a different
// lens on the same dictionary, computed live (never baked). A card links into
// its matching browse axis where one exists.
export interface FreestyleByNumbersBar {
  label: string;
  count: number;
  percent: number;       // share of the dictionary total (0..100)
  widthBucket: number;   // 5..100; reuses the .gloss-bar-fill--w{n} width classes
}
export interface FreestyleByNumbersCard {
  key: string;
  eyebrow: string;       // the question this histogram answers
  title: string;
  // The dictionary view this histogram counts; null for a summary-only card
  // whose dimension no view groups by, which renders without a link or a
  // Browse label.
  href: string | null;
  // Names the view the card opens; null exactly when href is null.
  browseLabel: string | null;
  footnote: string | null;
  bars: FreestyleByNumbersBar[];
}

// "Freestyle by the Numbers" page: the histogram cards plus the shared
// denominator note naming the population every card is a share of.
export interface FreestyleByTheNumbersContent {
  cards: FreestyleByNumbersCard[];
  note: string;
}

// Compute the five histogram cards from the already-loaded trick rows + the
// modifier-link feed. Trick-kind population only (the row's kind is 'trick'),
// so the counts match the dictionary browse views the cards link into.
// A body primitive that is its own base (the hop-over) is not a dex sequence, so
// empty operational_notation means zero dexterity events, not an unknown/pending
// count. Dex-bearing body compounds resolve to a different base, so they stay
// Unknown until notated.
function isDexlessBodyAtom(r: { category: string | null; base_trick: string | null; slug: string }): boolean {
  return r.category === 'body' && r.base_trick === r.slug;
}

// The one dex counter: every [DEX] token in the trick's resolved execution
// notation, so the dexes a set contributes are counted with the base's. Null
// when the trick has no notation to count (other than a dexless body atom).
// By the Numbers buckets this value and the trick page shows it exactly, so the
// two surfaces cannot disagree about a trick's count.
function countNotatedDexes(r: {
  slug: string; category: string | null; base_trick: string | null; operational_notation: string | null;
}): number | null {
  const op = resolveOperationalNotationRaw(r.operational_notation);
  if (!op || !op.trim()) return isDexlessBodyAtom(r) ? 0 : null;
  return (op.match(/\[DEX\]/g) ?? []).length;
}

function buildFreestyleByNumbers(
  trickRows: readonly FreestyleTrickRow[],
  linkRows: readonly FreestyleTrickModifierLinkRow[],
  familyHistogram: readonly TopologyHistogramRow[],
): { cards: FreestyleByNumbersCard[]; note: string } {
  const tricks = trickRows.filter(r => trickKindOf(r) === 'trick');
  const N = Math.max(1, tricks.length);   // uniform denominator: the trick-kind total
  const inc = <K>(m: Map<K, number>, k: K) => m.set(k, (m.get(k) ?? 0) + 1);

  // Bar width AND percent are both a share of the dictionary total N (not of the
  // largest row), so every card is directly comparable.
  const bar = (label: string, count: number): FreestyleByNumbersBar => ({
    label: toTitleCase(label.replace(/[-_]/g, ' ')),
    count,
    percent: Math.round((count / N) * 100),
    widthBucket: Math.min(100, Math.max(5, Math.round(((count / N) * 100) / 5) * 5)),
  });
  const ordered = (counts: Map<string, number>, order: string[]): FreestyleByNumbersBar[] =>
    order.filter(k => counts.has(k)).map(k => bar(k, counts.get(k)!));
  const top = (counts: Map<string, number>, n: number): FreestyleByNumbersBar[] =>
    [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => bar(k, c));
  // Family endings keeps the terminal ordering: the catch-surface roots
  // clipper/toe lead, then the families.
  const histTop = (hist: readonly TopologyHistogramRow[], n: number): FreestyleByNumbersBar[] =>
    hist.slice(0, n).map(h => bar(h.label, h.count));

  // Buckets the shared counter, which reads the same resolved notation as the
  // dictionary rows, so the histogram counts the notation a reader sees.
  const dexCount = (r: FreestyleTrickRow): string => {
    const n = countNotatedDexes(r);
    if (n === null) return 'Unknown';
    return n >= 3 ? '3+' : String(n);
  };
  const entrySurface = (op: string | null): string | null => {
    const o = (op ?? '').trim().toUpperCase();
    if (o.startsWith('TOE')) return 'toe set';
    if (o.startsWith('CLIP')) return 'clip set';
    return null;
  };

  const add = new Map<string, number>();
  const dex = new Map<string, number>();
  const entry = new Map<string, number>();
  for (const r of tricks) {
    if (r.adds != null) inc(add, String(r.adds));
    inc(dex, dexCount(r));
    const e = entrySurface(r.operational_notation);
    if (e) inc(entry, e);
  }

  const trickKind = new Set(tricks.map(r => r.slug));
  const bodyMods = new Map<string, number>();
  // A trick carrying one modifier at two orders (double spinning) has two link
  // rows; each bar counts tricks, so a (trick, modifier) pair counts once.
  const countedPairs = new Set<string>();
  for (const l of linkRows) {
    if (!trickKind.has(l.trick_slug)) continue;
    const pairKey = `${l.trick_slug}|${l.modifier_slug}`;
    if (countedPairs.has(pairKey)) continue;
    countedPairs.add(pairKey);
    // The modifier registry's type decides the card, the same classification
    // the trick pages' Set and Modifier rows use: a set is how a trick begins,
    // so it joins the catch surfaces on Entry; a body operator goes on Body. A
    // type that is neither is shown on neither card.
    if (l.modifier_type === 'set') {
      inc(entry, l.modifier_slug);
    } else if (l.modifier_type === 'body') {
      inc(bodyMods, l.modifier_slug);
    }
  }

  const unknownDex = dex.get('Unknown') ?? 0;
  // Every numeric ADD the tricks hold, so no scored trick is missing from the chart.
  const addLevels = [...add.keys()]
    .filter(k => parseAddNumeric(k) !== null)
    .sort((a, b) => Number(a) - Number(b));
  const cards: FreestyleByNumbersCard[] = [
    { key: 'difficulty', eyebrow: 'How many scoring elements do tricks have?', title: 'ADD',
      href: '/freestyle/tricks?view=add', browseLabel: 'Browse by ADD', footnote: null, bars: ordered(add, addLevels) },
    // Summary-only: no dictionary view groups tricks by dex count, so this card
    // carries no link. No "Unknown" bar: a trick with no notation has no
    // countable dex, and the page note carries the pending-notation count. The
    // count is of [DEX] tokens in the notation, so a set's own dexes are
    // included, which the footnote says.
    { key: 'dexterity', eyebrow: 'How many dexes do tricks have?', title: 'Dexterity',
      href: null, browseLabel: null, footnote: 'Dex counts include dexes contributed by the set, as written in the trick notation.',
      bars: ordered(dex, ['0', '1', '2', '3+']) },
    // What a trick begins with: the toe or clipper set it starts from, and
    // the named sets the registry types as sets. The set view is where each
    // set's tricks are listed.
    { key: 'entry', eyebrow: 'How do tricks begin?', title: 'Entry Elements',
      href: '/freestyle/tricks?view=set', browseLabel: 'Browse by Set', footnote: null, bars: top(entry, 20) },
    { key: 'terminal', eyebrow: 'How do tricks finish?', title: 'Family Endings',
      href: '/freestyle/tricks?view=family', browseLabel: 'Browse by Family', footnote: null, bars: histTop(familyHistogram, 20) },
    // The body-movement bars are modifiers, so the modifier view is where
    // each one's tricks are listed.
    { key: 'body', eyebrow: 'What body movements shape tricks?', title: 'Body Movements',
      href: '/freestyle/tricks?view=modifier', browseLabel: 'Browse by Modifier', footnote: null, bars: top(bodyMods, 10) },
  ];

  // Name the universe precisely: N is the browsable dictionary-trick total (the
  // trick-kind rows these histograms are shares of), not the whole active
  // canonical corpus, which also includes modifiers, operators, and catch
  // surfaces. The pending rows are part of that total, not additional to it, so
  // they are stated as a subset ("of them") rather than silently dropped.
  const pendingClause = unknownDex === 0
    ? ''
    : `; ${unknownDex} of them still ${unknownDex === 1 ? 'awaits' : 'await'} a complete notation breakdown`;
  const note = `Counts cover ${N} dictionary tricks${pendingClause}.`;
  return { cards, note };
}

export interface FreestyleLandingContent {
  mascotSrc: string;
  mascotAlt: string;
  /** "What is Freestyle?" intro — heading + paragraphs, rendered as the
   *  first section under the hero, ahead of the demo video. */
  intro: FreestyleLandingExplainer;
  demoVideo: FreestyleDemoVideo | null;
  // Featured strip — competition formats + curated demonstrations rendered
  // in one compact grid. Empty array hides the section content.
  featured: FreestyleFeaturedItem[];
  // Coming-soon gating for the Start Here / Go Deeper portal cards.
  totalTricks: number;
  totalRecords: number;
}

// The six next-step lessons at the end of the getting-started page.
const START_NEXT_STEPS_HREF = '/freestyle/start#next-steps';

// One family's own page in the dictionary's family view.
function familyViewHref(slug: string): string {
  return `/freestyle/tricks?view=family&family=${encodeURIComponent(slug)}`;
}

// Where the trick dictionary lists a family's tricks: the family's own page in
// the family view when that view renders it, and otherwise the family-filtered
// dictionary, which lists any family. A foundational catch surface gets no
// family-view page, and a family below the view's member floor is not rendered,
// so a link to its family-view page would land on a not-found page.
function familyBrowseHref(slug: string): string {
  return familyTier(slug) !== 'foundational-terminal-surface' && familyViewRenders(slug)
    ? familyViewHref(slug)
    : `/freestyle/tricks?family=${encodeURIComponent(slug)}`;
}

// A public family renders in the family view only with more than two active
// members (the >2 hard rule). The view and every link into it ask this one
// question, so a link never points at a family the view does not render.
function rendersInFamilyView(members: readonly unknown[] | undefined): boolean {
  return (members?.length ?? 0) > 2;
}

// Whether the family view renders this family, measured from the active
// dictionary per request, as the view itself measures it.
function familyViewRenders(slug: string): boolean {
  if (!publicFamilyOrder().includes(slug)) return false;
  const allRows = runSqliteRead('freestyleTricks.listAllWithPending', () =>
    freestyleTricks.listAllWithPending.all() as FreestyleTrickRowWithStatus[],
  );
  return rendersInFamilyView(buildFamilyMembershipMap(allRows.filter(r => r.is_active === 1)).get(slug));
}

// Getting-started page content: the frame's copy is in the template; the
// service supplies the six next-step lessons that close it.
export interface StartPageContent {
  nextStepsIntro: string;
  nextSteps:      readonly StartNextStep[];
  // The family page the page's own copy links to; null drops the link and
  // keeps the words, as for a family that has no page.
  mirageFamilyHref: string | null;
}

// A next-step lesson's link: its own page, or its family's page while that
// family has one.
function resolveStartNextStep(step: StartNextStepSource): StartNextStep {
  return {
    name:   step.name,
    lesson: step.lesson,
    href:   'familySlug' in step ? familyPageHref(step.familySlug) : step.href,
  };
}

interface TrickRefMediaRow {
  id: string;
  video_id: string | null;
  video_url: string | null;
  thumbnail_url: string | null;
  caption: string | null;
  video_platform: string | null;
  uploaded_at: string;
  source_id: string | null;
  start_seconds: number | null;
  end_seconds: number | null;
}

// Cross-link surface for /freestyle/sets. Each row carries the
// display label, its set/operational notation (or null for variant-tag list
// items that have no notation column), a stable anchor id, and an optional
// `trickHref` resolved against the active trick dictionary. The match rule
// is strict: slugify(label) must equal a public freestyle_tricks.slug. No
// representative-link guesses and no compound-label editorial mapping. The href
// is the page that slug's trick address settles on, so a row that stands for a
// modifier or a set links straight to its modifier or set page.
export interface FreestyleMoveLabel {
  label:     string;
  notation:  string | null;
  matchSlug: string | null;     // slugified label when it matches a public trick slug; else null
  trickHref: string | null;     // where matchSlug's trick address settles; null without a match
  anchorId:  string;            // move-<slugified-label>; stable for every row
}

export interface HoldenCompilationView {
  basicSets:         FreestyleMoveLabel[];
  spinningVariants:   FreestyleMoveLabel[];
  whirlSwirlVariants: FreestyleMoveLabel[];
  unsVariants:        FreestyleMoveLabel[];
  antisymposium:      FreestyleMoveLabel[];
  components:         FreestyleMoveLabel[];
}

export interface UptimeReinterpretationLadderView {
  setName:          string;
  setNotation:      string;
  reinterpretation: string;
  steps:            readonly string[];
  sourceCitation:   string;
  conflictNote:     string | null;
  anchorId:         string;
}

// Section ids on /freestyle/sets below the set list. The two retired set
// addresses redirect permanently to two of them, so an old bookmark lands on
// the matching section; renaming one breaks those redirects.
export const SETS_SECTION_IDS = {
  howSetsAreBuilt: 'how-sets-are-built',
  uptime:          'uptime-reinterpretation',
  holden:          'historical-move-set-reference',
  sources:         'sources',
} as const;

// Underscore slug derivation for /freestyle/sets labels, matching the dictionary
// trick slug form (one lowercase underscore token equal to the hashtag body and
// URL segment). Anchor ids on this page derive from this function regardless of
// whether the label matches a trick — every row gets a stable id for future
// backlinking.
function movesAnchorSlug(label: string): string {
  return label
    .toLowerCase()
    .replace(/\s*\/\s*/g, '_')
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

// What a curated clip is for is carried by the clip, as exactly one of
// #tutorial, #demo or #record, and read from its tags wherever it matters.
// A source-id lookup cannot stand in for it: it says nothing the source id
// does not, it cannot describe a clip that differs from its source, and it
// would spend a fourth meaning of a word this repository already uses for
// membership tier, ADD tier and display tier.

function shapeReferenceMedia(
  row: TrickRefMediaRow,
  rawTags: readonly string[],
  trickTags: ReadonlySet<string>,
): TrickReferenceMediaItem {
  const adapter = getMediaStorageAdapter();
  const media = expandVideoFromMediaItem(row, {
    constructURL: (key) => adapter.constructURL(key),
    videoTitle: row.caption ?? '',
  });
  return {
    mediaId: row.id,
    media,
    caption: row.caption ?? null,
    tags: shapeMediaTagsForBrowse(rawTags, { surfaceContext: 'freestyle-only', trickTags }),
  };
}

// The foundational moves in teaching order, each with its dictionary ADD; null
// when the move's row is missing or carries no ADD.
function shapeCoreTricks(trickRows: FreestyleTrickRow[]): FreestyleCoreTrickCard[] {
  return FOUNDATIONAL_MOVE_ORDER.map(slug => {
    const row = trickRows.find(t => t.slug === slug);
    const parsedAdd = row && row.adds != null ? Number(row.adds) : NaN;
    return { slug, addNumeric: Number.isFinite(parsedAdd) ? parsedAdd : null };
  });
}


// Operators index: compact rows grouped by structural-role axis. Per-row data is
// composed from the modifier table (name + ADD weight), the canonical-set
// formulas (set-only notation), the feel cards + operator reference (descriptor),
// and the teaching-page + doctrine-pending flags (status pill). A row's notation
// line appears only when the modifier exists as a canonical set, so body
// modifiers never carry a fabricated notation.
const operatorTitleCase = (slug: string): string =>
  slug.split('_').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

// An operator's display name on its modifier page: the feel card's name, else the
// glossary entry whose term or alias is the slug's spelling (so the curated
// "X-Dex" reaches the xdex page rather than a title-cased "Xdex"), else the
// title-cased slug. Spellings compare with case and punctuation ignored.
function operatorDisplayName(slug: string, terms: readonly GlossaryTermRecord[]): string {
  const fold = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const key = fold(slug);
  const entry = terms.find(t => fold(t.term) === key || t.aliases.some(a => fold(a) === key));
  return operatorFeelCard(slug)?.name ?? entry?.term ?? operatorTitleCase(slug);
}

function operatorFeelCard(slug: string): ModifierFeelCard | undefined {
  return SET_MODIFIER_FEEL_CARDS.find(c => c.slug === slug)
    ?? BODY_MODIFIER_FEEL_CARDS.find(c => c.slug === slug)
    ?? ENTRY_TOPOLOGY_FEEL_CARDS.find(c => c.slug === slug);
}

// Set-only notation: a modifier carries a notation line only when its stored
// modifier type is a set, so a body modifier never shows a set formula even when
// a Holden-only set reading of it exists.
function operatorNotation(slug: string, modifierType: string | null | undefined): string | null {
  if (modifierType !== 'set') return null;
  return findCanonicalSetBySlug(slug)?.formula ?? null;
}

function operatorAddLabel(row: FreestyleTrickModifierRow | undefined): string | null {
  if (!row) return null;
  return `+${row.add_bonus} ADD`;
}

// The definition line for an operator row or stub. A core operator's definition is
// the one canonical statement of what it is; for any other operator a feel card's
// movement line comes first and the operator's own definition is the fallback.
function operatorDescriptor(slug: string): string | null {
  return coreOperatorDefinition(slug)
    ?? operatorFeelCard(slug)?.feel
    ?? findOperator(slug)?.definition
    ?? null;
}

// The pill on an operator whose decomposition awaits a curator's confirmation and
// that has no guide of its own. No other operator carries one: a page never
// announces content the site has not written.
function operatorStatus(slug: string): { key: string; label: string } | null {
  if (hasModifierFamilyPage(slug) || !findOperator(slug)?.confirmationPending) return null;
  return { key: 'doctrine-pending', label: 'Doctrine-pending' };
}

// Short type label for modifiers outside the curated index (fallback for the
// stub page) and in the editors' type choices; the curated index uses its axis's
// typeLabel directly.
export const MODIFIER_TYPE_LABEL: Readonly<Record<string, string>> = {
  set: 'Set', body: 'Body', 'rotational-qualifier': 'Rotational',
};

// A slug is a known modifier (resolves to a detail page, not a 404) when it is a
// modifier-registry row or an operator.
function isKnownModifier(slug: string, row: FreestyleTrickModifierRow | undefined): boolean {
  return row != null || findOperator(slug) != null;
}

// Alphanumeric-only comparison key. Observational rows use hyphen slugs and the
// database uses underscores, so both collapse to the same key for the membership
// test without mutating either stored form.
function observationalSlugKey(slug: string): string {
  return slug.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Every db-tracked trick name (any status) and every registered alias, as a set
// of comparison keys. The Emerging Vocabulary surface filters its observational
// candidates against this at request time, so a candidate that becomes a
// published, held, or aliased database row stops being open work immediately.
// The generated observational universe is a pure CSV artifact and carries such
// names until this gate removes them; after cutover the live database owns
// publication state, and a build-time gate could not see in-app edits.
function observationalPublishedSlugKeys(): Set<string> {
  const keys = new Set<string>();
  const trickSlugs = runSqliteRead('freestyleTricks.listAllSlugs', () =>
    freestyleTricks.listAllSlugs.all() as { slug: string }[],
  );
  for (const r of trickSlugs) keys.add(observationalSlugKey(r.slug));
  const aliasSlugs = runSqliteRead('freestyleTrickAliases.listAllAliasSlugs', () =>
    freestyleTrickAliases.listAllAliasSlugs.all() as { alias_slug: string }[],
  );
  for (const r of aliasSlugs) keys.add(observationalSlugKey(r.alias_slug));
  return keys;
}

// A name still under synonym / historical-vocabulary reconciliation, which no
// public page shows until that check is done.
function isHeldForReview(r: ObservationalUniverseRow): boolean {
  return EV_REVIEW_HELD_NAMES.has(r.name.trim().toLowerCase());
}

// The public view of the observational names the database has not settled. Two
// exclusions, applied at this service boundary so every PUBLIC consumer gets the
// same gated payload rather than each route re-filtering: a name already published
// or aliased in the database drops out, and a name held for review is suppressed.
// The internal workbench does NOT call this — it shows the full universe with
// provenance.
function publicObservationalUniverse(): ObservationalUniverseRow[] {
  const publishedKeys = observationalPublishedSlugKeys();
  return OBSERVATIONAL_UNIVERSE.filter(
    r => !publishedKeys.has(observationalSlugKey(r.slug)) && !isHeldForReview(r),
  );
}

// The observational names the open list has dropped that an active trick's own page
// shows as another name for it, each with that trick. They are settled, so they
// belong to the Name Archive and to no open work. The archive says nothing the
// trick page does not: a name a curator keeps for search only stays unlisted, and
// so does one that is some trick's own name, one that only inactive tricks carry,
// and one shown on two tricks.
function namesShownOnTheirTrick(
  isActiveTrick: (slug: string) => boolean,
): { row: ObservationalUniverseRow; trickSlug: string }[] {
  const trickSlugs = runSqliteRead('freestyleTricks.listAllSlugs', () =>
    freestyleTricks.listAllSlugs.all() as { slug: string }[],
  );
  const ownNames = new Set(trickSlugs.map(t => observationalSlugKey(t.slug)));
  const shownAliases = runSqliteRead('freestyleTrickAliases.listAll', () =>
    freestyleTrickAliases.listAll.all() as { alias_text: string; trick_slug: string }[],
  );
  const tricksByName = new Map<string, Set<string>>();
  for (const { alias_text, trick_slug } of shownAliases) {
    if (!isActiveTrick(trick_slug)) continue;
    const name = observationalSlugKey(alias_text);
    tricksByName.set(name, (tricksByName.get(name) ?? new Set<string>()).add(trick_slug));
  }
  const droppedKeys = observationalPublishedSlugKeys();
  return OBSERVATIONAL_UNIVERSE.flatMap(row => {
    const key = observationalSlugKey(row.slug);
    if (!row.groupPrimary || !droppedKeys.has(key) || ownNames.has(key) || isHeldForReview(row)) return [];
    // Matched on the whole name. The candidate slug can drop a side or a
    // direction, and the shorter form may name a different trick.
    const [trickSlug, another] = [...(tricksByName.get(observationalSlugKey(row.name)) ?? [])];
    return trickSlug !== undefined && another === undefined ? [{ row, trickSlug }] : [];
  });
}

// One set's own page in the dictionary's set view, and one modifier's in the
// modifier view.
function setViewHref(slug: string): string {
  return `/freestyle/tricks?view=set&set=${encodeURIComponent(slug)}`;
}
function modifierViewHref(slug: string): string {
  return `/freestyle/tricks?view=modifier&modifier=${encodeURIComponent(slug)}`;
}

// A set's entry in the Set Encyclopedia, or null for a set it does not hold.
function setReferenceHref(slug: string): string | null {
  return findCanonicalSetBySlug(slug) ? `/freestyle/sets/${slug}` : null;
}

// A modifier's entry on the Operators & Modifiers reference page, or null when
// the page does not list it. The page lists an operator under its stored page
// group, one entry per slug, anchored at operator-{slug}, and leaves out the
// provisional group, whose operators therefore have no entry there.
function operatorReferenceHref(slug: string): string | null {
  const group = operatorPageGroupOf(slug);
  return group && OPERATOR_INDEX_AXES.some(a => a.axisKey === group && !a.provisional)
    ? `/freestyle/operators#operator-${slug}`
    : null;
}

// Where a modifier's tricks are listed in the dictionary: a launch set has a
// page in the set view, a first-class browse modifier has one in the modifier
// view, and any other modifier has none, so null. Both views hide a section
// with no tricks and answer a not-found page for it, so a modifier no active
// trick carries also has none.
function modifierBrowseHref(
  slug: string,
  browse: ModifierBrowse,
  carried: ReadonlySet<string>,
): string | null {
  if (!carried.has(slug)) return null;
  if (browse.groupOf(slug) === SET_UPTIME_CLUSTER) return setViewHref(slug);
  if (browse.hasFullSection(slug)) return modifierViewHref(slug);
  return null;
}

// The modifiers at least one active trick carries: the ones whose section the
// set and modifier views render. A set's, operator's or modifier's own row is not
// a trick, there or here.
function modifiersCarriedByActiveTricks(): ReadonlySet<string> {
  const allRows = runSqliteRead('freestyleTricks.listAllWithPending', () =>
    freestyleTricks.listAllWithPending.all() as FreestyleTrickRowWithStatus[],
  );
  const active = new Set(allRows.filter(r => r.is_active === 1 && trickKindOf(r) === 'trick').map(r => r.slug));
  const linkRows = runSqliteRead('freestyleTrickModifiers.listTricksByModifier', () =>
    freestyleTrickModifiers.listTricksByModifier.all() as FreestyleTrickModifierLinkRow[],
  );
  return new Set(linkRows.filter(l => active.has(l.trick_slug)).map(l => l.modifier_slug));
}

function buildOperatorIndexAxes(
  modifierRows: readonly FreestyleTrickModifierRow[],
): OperatorIndexAxisGroup[] {
  const rowBySlug = new Map(modifierRows.map(r => [r.slug, r]));
  const browse = modifierBrowse();
  const carried = modifiersCarriedByActiveTricks();
  return OPERATOR_INDEX_AXES.map(axis => ({
    axisKey:  axis.axisKey,
    axisName: axis.axisName,
    provisional: axis.provisional ?? false,
    modifiers: operatorPageGroupSlugs(axis.axisKey).map((slug): OperatorIndexRow => {
      const row = rowBySlug.get(slug);
      return {
        slug,
        // The name saved in the operator editor comes ahead of the modifier's own
        // name and of the names written in code, so a curator's edit shows.
        name:       toTitleCase(findOperator(slug)?.name ?? row?.modifier_name
          ?? operatorFeelCard(slug)?.name ?? operatorTitleCase(slug)),
        typeLabel:  axis.typeLabel,
        addLabel:   operatorAddLabel(row),
        notation:   operatorNotation(slug, row?.modifier_type),
        descriptor: operatorDescriptor(slug),
        status:     operatorStatus(slug),
        pageHref:   modifierPageHref(slug),
        // An operator with no dictionary section falls back to the dictionary
        // search, so the action is never a dead anchor.
        browseHref: modifierBrowseHref(slug, browse, carried) ?? `/freestyle/search?q=${encodeURIComponent(slug)}`,
      };
    }),
  }));
}

const FAMILY_PAGE_EXAMPLE_COUNT = 8;

export interface FreestyleQuantityLadderView {
  ladderLabel: string;
  rationale:   string;
  steps: {
    label:      string;
    slug:       string | null;
    detailHref: string | null;  // null when the rung's trick has no page
    addLabel:   string | null;  // null when the rung's trick has no numeric ADD
    isCurrent:  boolean;
    present:    boolean;        // false = the rung's trick has no page, so it is named without a link
  }[];
}

// Terminal-derived relationship view-model: the curated "what lands here"
// cohort on a terminal atom's page.
export interface TerminalDerivedView {
  tricks: { canonicalName: string; detailHref: string; addLabel: string | null }[];   // null when the trick has no ADD
}

/** Who is reading a trick-detail page.
 *
 *  The page is public and identical for every reader except where a record
 *  holder's name leads, which follows the person-link rule, and the structural
 *  panel, which is curator material rather than teaching material. Shaping
 *  it here rather than hiding it in the template keeps it out of the response a
 *  reader receives, instead of merely out of what the browser paints. */
export interface TrickDetailViewer extends PersonLinkViewer {
  isMaintainer: boolean;
}

export interface FreestyleTrickContent {
  trickName: string;
  slug: string;
  // Phonetic respelling shown as a compact fact chip when the trick has a
  // non-obvious pronunciation (e.g. guay = "gwhy"); null otherwise.
  pronunciation: string | null;
  // One table: the current records, highest count first, then the earlier
  // (superseded) ones, each of those labelled "Earlier record".
  records: FreestyleTrickRecordRowViewModel[];
  // True when the records were set under more than one recorded name, so the
  // table names each.
  showRecordTrickNames: boolean;
  recordCount: number;                      // current holders only (superseded_by IS NULL)
  topValue: number | string | null;
  // Dictionary info, null when trick has no dictionary entry
  dictEntry: FreestyleTrickDictEntry | null;
  // Hero family chip — parent-resolved family; null when the trick's family is
  // a route-out (foundational surface / ecosystem / alt-surface / multi-bag).
  // `href` is the encoded family filter; the template renders it unescaped so
  // the query string survives.
  familyChip: { label: string; slug: string; isMinorLineage: boolean; href: string } | null;
  // At most six tricks a curator related to this one: curated movement
  // neighbours, curated structural relatives, then the stored reverse pair.
  // Never repeats a trick another relationship list on the page names. The
  // family's full membership is never listed; familyBrowse links to it.
  closestRelatives: FreestyleStructuralRelative[];
  // The curated neighbour group's one-line rationale, shown above the list
  // when the page carries one (the swing elements, the held-delay leg-overs).
  closestRelativesNote: string | null;
  // The dictionary's view of the trick's whole family, which stands in for
  // listing the family on the page; null when the trick has no public family.
  familyBrowse: { label: string; href: string } | null;
  // The family's own page, which owns same-family progression; null when the
  // family has no page.
  familyPage: { label: string; href: string } | null;
  // Relative-side variants callout: the same base performed with a different
  // side relationship (base / same-side / far). Null unless the trick is part
  // of a group spanning at least two distinct sides. Carries a glossary
  // deep-link to the SAME / OP explainer. Display projection, not a family.
  relativeSideVariants: FreestyleRelativeSideVariants | null;
  // Clearly-labelled outside-source names cited as relatives of this trick that
  // the platform records under a different canonical reading. Rendered inside
  // Related Tricks as context, never as a canonical link. Empty for most pages.
  observationalNotes: FreestyleObservationalNote[];
  // Terminal-derived cohort. On a terminal-stall atom that is not a public family
  // (toe_stall, clipper_stall), the curated cross-family list of recognizable
  // tricks that finish on this surface; null otherwise. A terminal that IS a
  // family (e.g. inside_stall) has no such list: its family view lists it.
  terminalDerived: TerminalDerivedView | null;
  // Derived one-line relocations of the retired Mechanical Delta and Progressive
  // Readings sections, both rendered in the opening: intuitionDelta ("Compared
  // with X, this adds Y") and buildPath ("Built from A -> B -> + mod = this").
  // Null when the trick is not a modifier-composed compound.
  intuitionDelta: string | null;
  buildPath:      string | null;
  // Quantity ladder this trick belongs to (same base, increasing repetition
  // count) — a cross-family relationship, NOT a family. Null when not a ladder
  // member. A ladder member slug absent from the dictionary renders missing.
  quantityLadder: FreestyleQuantityLadderView | null;
  // Families this trick belongs to beyond its primary family: the parent root
  // of a branch family (branch->root containment) plus any curator
  // dual-memberships. The template builds the `?family=` href from `slug`
  // (single-variable URL). Empty for root-family and route-out tricks.
  additionalFamilies: { label: string; slug: string; isMinorLineage: boolean; href: string }[];
  // Links to the teaching pages a trick's base or modifiers point at, rendered as
  // the last lines of Related Tricks. Empty when none is relevant. Currently
  // triggers: butterfly-wing-topology → walking progression;
  // spinning-family / whirl-rotational-topology → spinning modifier page.
  symbolicEducationCtas: SymbolicEducationCta[];
  // True when Related Tricks has anything to show: a closest relative, an
  // outside-source note, a teaching-page link, a family link or a further
  // family chip.
  hasRelatedSection: boolean;
  // Reference Media, split by each clip's own content-type tag:
  // - tutorialMedia: clips tagged #tutorial
  // - demoMedia: every other clip, including one with no content-type tag
  // A clip tagged #record is left out of both and renders in the Passback
  // Records table below instead.
  tutorialMedia: TrickReferenceMediaItem[];
  demoMedia: TrickReferenceMediaItem[];
  hasReferenceMedia: boolean;            // pre-shaped: tutorialMedia.length || demoMedia.length
  // Link to the full gallery for this trick (the dynamic tag-set gallery at
  // /media/browse?context=<slug>, the slug locked as context), shown when the
  // trick has reference media so the viewer can open it. Null when none.
  referenceGalleryHref: string | null;
  // Label of the gallery link beside the hashtag in the page's media line.
  // Null exactly when referenceGalleryHref is.
  referenceGalleryLabel: string | null;
  // Structural panel (read-only surface). Curator material, not teaching
  // material: it reports the asserted ADD beside the editorial lineage, which can
  // disagree with the published value while the row is correct, and a reader has
  // no way to tell a curation gap from a miscount. So it is shaped only for a
  // maintainer viewer, and null for every ordinary reader.
  notationGrammar: NotationGrammarPanel | null;
  // Role-aware notation rendering. Pre-shaped tokens with role
  // classification + educational tooltip text. Null when notation is empty.
  // Display-only; never affects ADD math.
  notationDisplay: NotationDisplay | null;
  // Curator-authored one-line subtitle under each notation heading; null when
  // the trick's column is empty (the heading then stands alone, never generic
  // filler).
  sectionSubtitles: { movementNotation: string | null; executionNotation: string | null };
  // Curator-authored "About" derivatives line, rendered after the build chain;
  // null when the trick's about_derivatives column is empty.
  aboutDerivatives: string | null;
  // Curator naming note for a community name the alias line leaves out; null
  // when the trick's about_naming_note column is empty.
  aboutNamingNote: string | null;
  // The "Definition under review" notice: the one aspect of the definition an
  // open question could still change, as a line for the page; null when the
  // definition is settled.
  reviewNotice: { heading: string; line: string } | null;
  // Operational notation block. Renders in the
  // "Set notation (operational)" section between semantic notation and
  // editorial decomposition. Null when the row has no operational_notation
  // populated; section omits entirely when null. Adds role-classified
  // token highlighting (warm palette, distinct from semantic's cool
  // palette); the token classification lives in
  // operationalNotationRendering.ts.
  operationalNotation: OperationalNotation | null;
  // Heading + caption for the Execution notation block. Bag-launch sets and
  // explicitly-compositional standalone tricks show one illustrative execution
  // (the entry surface varies), so the heading reads "Example execution" with a
  // clarifying caption; every other trick keeps the canonical "Execution
  // notation" heading and a null caption.
  executionNotationLabel: string;
  executionNotationCaption: string | null;
  // Fully spelled-out operational chain for named-set-shorthand entries,
  // rendered below the Execution notation tokens. Null when absent.
  executionExpanded: string | null;
  // Compact structural-fact block (family base / modifier(s)), rendered right
  // after About. Null when the
  // trick has none of those facts (e.g. a bare family-base atom).
  structuralFacts: TrickStructuralFacts | null;
  // The trick's curator-written prose: the hero's short description and the
  // technique notes (execution, learning and prerequisite paragraphs), with
  // its featured media. Null when the trick has none of that prose.
  ux2Pilot: Ux2PilotData | null;
  // Density classification. Derived from existing data only
  // (modifier count, notation presence, operational notation presence, records,
  // media, ux2Pilot data presence). Read-only signal used
  // to gate flagship-only visual surfaces (token-coloured h1,
  // modifier-layering visualisation, modifier-ecosystem panel) without per-slug
  // allowlists.
  densityTier: 'sparse' | 'standard' | 'flagship';
  // Pre-shaped gate signal for the unified Media block.
  // True when either curated reference media exists (tutorial/demo grids
  // populated) OR editorial prose is authored (ux2Pilot non-null, signalling
  // the row deserves a flagship Media section with empty-state body).
  hasMediaBlock: boolean;
  // Hero quick-stat ADD-derivation strip tokens; null when
  // the trick is a modifier-only row or has no numeric adds. Built from
  // freestyle_trick_modifier_links + base_trick adds + this row's adds.
  // Renders in the hero immediately below the hero-stats chips.
  heroFormula: HeroFormulaToken[] | null;
  // Hero decomposition strip tokens; null when
  // modifier_links.length < 2. Renders between h1 and family-badge as a
  // prominent coloured-token row mirroring the original prototype's title
  // decomposition. Pure presentation; augments the title, does not replace.
  heroDecomposition: HeroDecompositionToken[] | null;
  // Nested modifier-layering visualisation; null when
  // modifier_links.length < 3. The single panel renders below the operational
  // notation block; only Montage clears the threshold in the current
  // dictionary. Pure presentation.
  modifierLayering: ModifierLayering | null;
  // Pre-shaped flag: true when the trick has at least one
  // modifier_links row. Used by trick-about.hbs to suppress the redundant
  // "ADD value" dl row on compound rows where the hero formula + modifier
  // layering already surface the total.
  hasModifierLinks: boolean;
  // Parallel tricks panel data; empty array when no
  // parallels exist (atoms; tricks at unique adds within their family).
  // Cap 4 rows. Rendered between Related Tricks and the Media block as a
  // navigation surface, not a recommendation surface.
  parallelTricks: ParallelTrick[];
  // Modifier substitutions panel data; empty array when
  // no substitution candidates exist. Cap 4 rows. Rendered immediately after
  // parallelTricks. The swap visualisation is the load-bearing signal:
  // "replace ducking with spinning and you get Spender."
  substitutions: ModifierSubstitution[];
  // The worked ADD breakdown: a human-readable ADD derivation for
  // curator-published mechanically-derivable compounds. Null when no
  // resolved formula is published for this slug, and then nothing shows.
  // Browse cards and the landing never show a worked breakdown; trick-detail
  // pages are the only public surface (alongside /freestyle/add-analysis)
  // where it appears. Provenance is curator-internal language and is NOT exposed.
  // Renders in the universal notation card (below Execution notation) for
  // every trick that has a derivation, bases and derivatives alike.
  addAnalysis: TrickAddAnalysisDisclosure | null;
  // True when the trick is first-class: it passes the ADD convergence check
  // and is on one of the first-class lists. Drives first-class-only surfaces
  // elsewhere on the page.
  isFirstClass: boolean;
  // Reverse-pair transform overlay.
  // Populated only for the five curator-locked reverse-direction
  // pairs (illusion, pickup, rev-whirl, rev-swirl, orbit). Surfaces
  // a small "Transform" line below the canonical JOB notation so
  // readers see the structural symmetry between the reverse trick
  // and its base.
  //
  // FOREVER-RULE: deliberately scoped to these five entries; this
  // overlay is an educational pedagogy layer, NOT a general
  // symbolic algebra system. New transform operators or entries
  // require explicit curator approval.
  transform: {
    expression:    string;  // e.g. "rev(0) + mirage"
    baseSlug:      string;
    baseName:      string;
    baseHref:      string;
    baseAdd:       number;  // for ALT-row formula rendering
    totalAdd:      number;  // rev(0) is +0, so totalAdd == baseAdd
    rev0Explainer: string;  // shared rev(0) operator explainer
  } | null;
  // True when the About section has at least one row to show; the section is
  // omitted otherwise.
  aboutHasContent: boolean;
}

/** Curator-published ADD derivation surfaced under a collapsed disclosure
 *  on the trick-detail page. Only `derivation` + `totalAdd` are
 *  user-facing; provenance lives in the content module for curator audit
 *  but does not render publicly. */
export interface TrickAddAnalysisDisclosure {
  /** Human-readable derivation, e.g. 'paradox(+1) + mirage(2) = 3 ADD'. */
  derivation: string;
  /** Total ADD value matching the derivation arithmetic. */
  totalAdd:   number;
}

export interface Ux2PilotData {
  shortDescription: string | null;                  // elevator pitch: the hero's line, or the body's first when it runs past one sentence
  summaryFitsHero: boolean;
  executionParagraphs: string[];                    // pre-split paragraphs; empty array hides the section
  learningParagraphs: string[];                     // pre-split paragraphs; empty array hides the section
  prerequisiteParagraphs: string[];                 // pre-split paragraphs; empty array hides the section
  hasTechniqueNotes: boolean;                       // true when any technique block has content; gates the single disclosure
  featuredMedia: TrickReferenceMediaItem | null;    // single featured media; null = empty state
  featuredMediaEmptyState: string | null;           // copy shown when featuredMedia is null
}

function splitProseParagraphs(prose: string | null): string[] {
  if (!prose) return [];
  return prose
    .split(/\n{2,}/)
    .map(p => p.replace(/\s+/g, ' ').trim())
    .filter(p => p.length > 0);
}

export interface OperationalNotation {
  raw:        string;                            // verbatim string from freestyle_tricks.operational_notation
  tokens:     OperationalToken[];                // O1b: role-classified spans for highlighted rendering
  sourceNote: string | null;                     // O1d: free-form curator-authored provenance/citation; null when absent
}


export interface TrickReferenceMediaItem {
  mediaId: string;
  media: VideoMedia | null;
  caption: string | null;
  // Hashtag chips for the visible symbolic-navigation layer (F7). Shaped via
  // shapeMediaTagsForBrowse: noise (`#trick`, `#freestyle`
  // on freestyle-only surfaces) suppressed; remainder sorted by kind precedence.
  // Empty array when the media row has no surfacing-eligible tags.
  tags: MediaTagDisplay[];
}

export interface FreestyleTrickDictEntry {
  canonicalName: string;
  adds: string | null;          // numeric string or 'modifier'
  addsNumeric: number | null;   // parsed integer or null
  category: string | null;
  description: string | null;
  aliases: string[];
  baseTrick: string | null;     // the base trick's slug (identity / lookup key, never displayed)
  baseTrickName: string | null; // the base trick's display name
  baseTrickHref: string | null; // the base trick's detail page; null when it has no active row
  baseTrickAdds: string | null; // ADD value of the base trick, for composition display
  trickFamily: string | null;   // family grouping slug
  isBase: boolean;              // true when this trick IS the family base (trick_family == own slug)
  isModifier: boolean;
  isCompound: boolean;          // true for category=compound or category=dex with a different base
  appliedModifiers: AppliedModifier[];
  // Family editorial note for major families
  familyNote: string | null;
}

export interface AppliedModifier {
  name: string;
  addBonus: number;
  effectiveBonus: number;       // the applied bonus (equals addBonus)
  // Display-only fields for hero quick-stat formula.
  modifierType: string;         // 'body' | 'set' | other; sourced from freestyle_trick_modifiers.modifier_type
  cssRole: string;              // semantic-notation cssRole for token coloration: 'set' | 'rotation' | 'modifier'
}

// Hero quick-stat ADD-derivation strip.
// One token sequence rendered in the hero, immediately below the hero-stats
// chips, summarising "modifier(+w) + ... + base(N) = TOTAL ADD" with each
// operand role-coloured (cool palette). Atom rows (no modifiers) render the
// short form: "trick-name = N ADD". Rendered by trick-hero.hbs as a single
// quiet line; no h2; no surrounding card. Pure presentation; never affects
// ADD math (asserted ADD remains editorial truth).
export interface HeroFormulaToken {
  kind: 'modifier' | 'base' | 'operator' | 'result';
  // Pre-shaped role booleans; templates branch on these, never on the
  // raw kind code (kind stays for data attributes).
  isOperator: boolean;
  isResult: boolean;
  text: string;          // displayed token text
  weight: string | null; // muted parenthetical weight, e.g. "(+2)" or "(3)"; null for operators/result
  cssRole: string | null;// 'set' | 'rotation' | 'modifier' | 'core-family'; null for operators/result
}

// Hero decomposition strip. Prominent role-coloured token
// row rendered between the h1 and the family badge for compound tricks where
// modifier_links.length >= 2. Augments the existing plain h1 (preserves
// readability and accessibility); does not replace the title text. Atom rows
// and 1-modifier compounds render null (plain h1 only). Pure presentation.
export interface HeroDecompositionToken {
  text: string;          // modifier or base name (lowercase, as in canonical_name)
  cssRole: string;       // 'set' | 'rotation' | 'modifier' | 'core-family'
  kind: 'modifier' | 'base';
}

// Relationship surfaces.
// Parallel tricks: same family + same ADD value + different slug. Up to 4
// rows. Pedagogical lens: "alternative structural solutions at the same
// ADD level." Each row carries the canonical name, ADD value, and a
// concise decomposition string showing the modifier set + base.
export interface ParallelTrick {
  slug: string;
  canonicalName: string;
  detailHref: string;
  adds: string;             // numeric string for display
  decompSummary: string;    // e.g. "pixie + ducking + butterfly" -- no weights, no equals
  modifierCount: number;    // 0-N
}

// Modifier substitution: same base + same modifier count + share N-1 modifiers.
// Up to 4 rows. Pedagogical lens: "replace this modifier with this modifier
// and you get..." Each row exposes the explicit swap (one slug out, one in)
// alongside the substitute trick's name + ADD.
export interface ModifierSubstitution {
  slug: string;
  canonicalName: string;
  detailHref: string;
  adds: string;
  swapFromName: string;     // current trick's unique modifier (lowercase)
  swapFromCssRole: string;
  swapToName: string;       // substitute trick's unique modifier (lowercase)
  swapToCssRole: string;
}

// Modifier layering. Prototype-inspired nested-box
// visualisation surfacing how modifiers stack onto the base trick. Activates
// only when modifier_links.length >= 3 (flagship-density threshold).
// Each ModifierLayer wraps the next deeper layer; the
// innermost layer is the base trick (kind='base'). Rendered by the recursive
// partial src/views/partials/trick-modifier-layer.hbs. Pure presentation.
export interface ModifierLayer {
  kind: 'modifier' | 'base';
  name: string;            // lowercase token
  weight: string;          // '(+1)' for modifiers; '(3)' for base; empty when unknown
  cssRole: string;         // 'set' | 'rotation' | 'modifier' | 'core-family'
  kindLabel: string;       // visible role label: 'core' for the base layer, else the css role word
  inner: ModifierLayer | null;  // deeper layer; null at the base
}

export interface ModifierLayering {
  rootLayer: ModifierLayer; // outermost wrapper; recurse via `inner` to the base
  totalLabel: string;       // 'N ADD' summary line under the nested boxes
}

// ── Structural panel (read-only display) ────────────────────────────
// Computed on every read from the row, its base and its modifier links, so a
// change to any of them shows at once. Asserted `adds` remains authoritative;
// composed values here never override editorial truth.

// Editorial decomposition — surfaces curator-asserted structural lineage
// (base_trick + freestyle_trick_modifier_links). Strict editorial
// decomposition: consults ONLY the explicit join table + base column. Does NOT
// tokenize canonical_name and does NOT parse description text.
//
// Invariants this shaping path preserves:
//   - Editorial-derived `composedAdds` NEVER overrides asserted_adds.
//   - No slug-specific branches anywhere in the shaping path.
//   - Broken-link / sparse-coverage states surface honestly; never invented.
export interface EditorialDecompositionModifier {
  slug:           string;
  name:           string;
  modifierType:   string;          // 'body' | 'set'
  addBonus:       number;          // modifier weight from trick_modifiers
  effectiveBonus: number;          // the applied bonus (equals addBonus)
  notes:          string | null;   // verbatim from trick_modifiers.notes
}

export interface EditorialDecomposition {
  // Base lineage — drawn from `freestyle_tricks.base_trick` and resolved
  // against the dictionary at shape time.
  baseSlug:           string | null;
  baseDisplayName:    string | null;   // canonical display name for rendered prose; baseSlug stays for links
  baseAdds:           number | null;
  baseStatus:         'resolved' | 'broken_link';

  // Modifier composition — drawn from freestyle_trick_modifier_links (strict).
  // Empty when the join table has no rows for this trick — surfaced honestly
  // as `modifierCoverage='absent'`, not silently elided.
  modifiers:          EditorialDecompositionModifier[];
  modifierCoverage:   'present' | 'absent';

  // Composed math from the editorial layer.
  composedAdds:       number | null;   // base.adds + Σ(modifier.effectiveBonus); null if unresolvable
  matchesAsserted:    boolean | null;  // composedAdds === assertedAdds; null when composedAdds null
  derivationText:     string | null;   // pretty-printed; null when composedAdds null

  // Always 'editorial'. Single-purpose attribution so the template never has
  // to infer the source of a decomposition claim.
  sourceLabel:        'editorial';
}

export interface NotationGrammarPanel {
  // Authoritative; a composed value beside it never replaces it.
  assertedAdds:      number | null;

  // Editorial context — surfaces the row's `description` column so named compounds
  // (sumo, sailing, blur, barfly, etc.) carry their human explanation in the panel.
  // Null when the row has no description or the description is empty/whitespace.
  editorialContext: string | null;

  // Editorial decomposition — curator-asserted structural lineage. Null when
  // the row has no usable editorial decomposition data (no base_trick, or
  // self-reference base_trick).
  editorialDecomposition: EditorialDecomposition | null;
}

// Editorial-decomposition shaping (strict):
//
// Inputs:
//   row             — the active trick row (carries base_trick, adds, slug)
//   dictBySlug      — lookup map from slug → FreestyleTrickRow for base resolution
//   modifierLinks   — explicit join-table rows for THIS trick (already fetched)
//
// Output:
//   EditorialDecomposition when the row has structural editorial data worth
//   surfacing; null otherwise.
//
// Render-rule: returns non-null when base_trick is set AND base_trick is not
// a self-reference. Self-referencing rows (e.g. sailing's base_trick=sailing)
// have nothing structural to decompose into; the description (Editorial context
// block) is sufficient.
//
// Invariants this shaping path preserves:
//   - Reads ONLY base_trick + freestyle_trick_modifier_links.
//   - Never tokenizes canonical_name. Never parses description.
//   - composedAdds is presentation-only; never feeds back into asserted_adds.
// Resolve a trick slug to its human display name for rendered decomposition copy:
// the dictionary canonical name when the slug resolves, else the slug with
// separators spaced. Raw slugs stay available for internal linking and identity;
// only rendered prose uses this name. The canonical name is used as stored, never
// lowercased.
function displayNameForSlug(slug: string, dictBySlug: Map<string, FreestyleTrickRow>): string {
  return dictBySlug.get(slug)?.canonical_name ?? slug.replace(/[-_]+/g, ' ');
}

function shapeEditorialDecomposition(
  row: FreestyleTrickDetailRow,
  dictBySlug: Map<string, FreestyleTrickRow>,
  modifierLinks: FreestyleTrickModifierLinkDetailRow[],
): EditorialDecomposition | null {
  const baseSlugRaw = row.base_trick;
  if (!baseSlugRaw || baseSlugRaw.trim().length === 0) return null;
  const baseSlug = baseSlugRaw.trim();
  // Self-reference: sailing→sailing, surging→surging style. Editorial layer
  // has nothing to decompose; suppress.
  if (baseSlug === row.slug) return null;

  // Try to resolve the base. Editorial state is honest about broken links.
  const baseRow = dictBySlug.get(baseSlug) ?? null;
  const baseStatus: 'resolved' | 'broken_link' = baseRow ? 'resolved' : 'broken_link';
  // Human display name for rendered prose; the machine baseSlug stays for links.
  // The derivation formula keeps the name as stored, because a formula is
  // written in lowercase; the name shown on its own takes the display casing.
  const baseName = displayNameForSlug(baseSlug, dictBySlug);
  const baseAdds = baseRow && baseRow.adds && /^\d+$/.test(baseRow.adds)
    ? parseInt(baseRow.adds, 10)
    : null;
  // Modifier list — strict B1: only the explicit join table.
  const modifiers: EditorialDecompositionModifier[] = modifierLinks.map(link => {
    return {
      slug:           link.modifier_slug,
      name:           trickDisplayName(link.modifier_name),
      modifierType:   link.modifier_type,
      addBonus:       link.add_bonus,
      effectiveBonus: link.add_bonus,
      notes:          link.modifier_notes,
    };
  });
  const modifierCoverage: 'present' | 'absent' = modifiers.length > 0 ? 'present' : 'absent';

  // Composed math. Null when base couldn't resolve to a numeric ADD.
  let composedAdds: number | null = null;
  let derivationText: string | null = null;
  if (baseAdds !== null) {
    const totalBonus = modifiers.reduce((s, m) => s + m.effectiveBonus, 0);
    composedAdds = baseAdds + totalBonus;
    if (modifiers.length > 0) {
      const parts = modifiers
        .map(m => `${m.slug}(+${m.effectiveBonus})`)
        .join(' + ');
      derivationText = `${parts} + ${baseName}(${baseAdds}) = ${composedAdds}`;
    } else {
      derivationText = `${baseName}(${baseAdds}) = ${composedAdds}`;
    }
  }

  // matchesAsserted: only meaningful when both numbers are known.
  const assertedAdds = row.adds && /^\d+$/.test(row.adds) ? parseInt(row.adds, 10) : null;
  const matchesAsserted = composedAdds !== null && assertedAdds !== null
    ? composedAdds === assertedAdds
    : null;

  return {
    baseSlug,
    baseDisplayName: trickDisplayName(baseName),
    baseAdds,
    baseStatus,
    modifiers,
    modifierCoverage,
    composedAdds,
    matchesAsserted,
    derivationText,
    sourceLabel: 'editorial',
  };
}

function shapeNotationGrammar(
  row: FreestyleTrickDetailRow,
  dictBySlug: Map<string, FreestyleTrickRow>,
  modifierLinks: FreestyleTrickModifierLinkDetailRow[],
): NotationGrammarPanel {
  const assertedAdds = row.adds !== null && /^\d+$/.test(row.adds) ? parseInt(row.adds, 10) : null;

  // The collapsed structural panel's editorial prose passes through the same
  // suppression the About block applies (single-home policy in
  // isDescriptionStructuralPlaceholder), so ADD-arithmetic shorthand, JOB
  // notation, and bracket-token backfills never resurface here as editorial
  // context. Filter before the null becomes the template's empty-state signal.
  const editorialContext = typeof row.description === 'string'
    && row.description.trim().length > 0
    && !isDescriptionStructuralPlaceholder(row.description)
    ? row.description.trim()
    : null;

  return {
    assertedAdds,
    editorialContext,
    editorialDecomposition: shapeEditorialDecomposition(row, dictBySlug, modifierLinks),
  };
}

export interface FreestyleModifierEntry {
  slug: string;
  name: string;
  addBonus: number;
  addBonusRotational: number;
  modifierType: string;     // 'body' | 'set'
  notes: string | null;
}

// Media-coverage indicator for the trick-dictionary ADD view, in priority order:
//   'tutorial' — at least one clip tagged #tutorial covers this trick
//   'demo'     — clips cover it, but none is tagged #tutorial
//   'record'   — no reference media, but a freestyle record carries its own video
//   'none'     — no media of any kind for this trick
export type TrickMediaCoverage = 'tutorial' | 'demo' | 'record' | 'none';

// A media hashtag links to the trick's gallery when a tagged media item lives
// there, whatever its source. The one coverage state that does not link is a
// trick whose only footage is a competition record's own video: that video sits
// on the record row rather than in the media library, so /media/browse?context=
// <slug> would open an empty gallery. It renders a plain, non-clickable token,
// never a dead link. This is the single
// authoritative linkable-coverage predicate shared by the browse cards and the
// set-detail example rows, and it agrees with the trick-detail gallery gate.
function hasLinkableMediaCoverage(coverage: TrickMediaCoverage): boolean {
  return coverage === 'tutorial' || coverage === 'demo';
}

// The gallery destination for a trick whose coverage is linkable. Every save path
// stores a trick's clips under its canonical slug, so that is the one gallery.
function galleryHrefForTrick(slug: string): string {
  return `/media/browse?context=${encodeURIComponent(slug)}`;
}

export interface FreestyleTrickIndexRow {
  slug: string;
  canonicalName: string;
  hashtag: string;              // derived presentation token: '#' + slug with hyphens converted to underscores
  trickFamily: string | null;   // family slug; used as the target of the hashtag-filter link
  adds: string | null;
  category: string | null;
  description: string | null;
  notation: string | null;      // Jobs notation, opaque text; rendered monospace
  aliases: string[];
  detailHref: string;           // always /freestyle/tricks/:slug for all dict entries
  hasMedia: boolean;            // back-compat boolean; equals (mediaCoverage !== 'none')
  mediaCoverage: TrickMediaCoverage;  // coverage classification by content type
  isExternalOnly: boolean;      // true when row is is_active=0 + review_status='pending' (external placeholder)
  statusBadge: string | null;   // pre-shaped status text; null for plain canonical rows
  placeholderNote: string | null; // pre-shaped note rendered under the row when isExternalOnly = true
}

// The level of the ADD view that holds the active tricks whose ADD is not set.
export const NO_ADD_TIER = 'none';
export type DictionaryAddTier = number | typeof NO_ADD_TIER;

// A level's own address. The last level has no number for the per-tier path, so it
// is named in the query, as the family, set and modifier views name their groups.
function addTierHref(tier: DictionaryAddTier): string {
  return tier === NO_ADD_TIER ? `/freestyle/tricks?view=add&add=${NO_ADD_TIER}` : `/freestyle/tricks/${tier}`;
}

// ADD-grouped bucket for the beginner/default view: one integer ADD level, or the
// level for tricks whose ADD is not set.
export interface FreestyleTrickAddGroup {
  tier: DictionaryAddTier;
  addLabel: string;            // pre-shaped: '1 ADD', '2 ADD', '0 ADD'
  countLabel: string;          // pre-shaped '39 tricks' / '1 trick'; a bare number beside the heading says nothing about what it counts
  anchorId: string;            // pre-shaped section anchor: 'add-0'..'add-N'. Avoids the 0-is-falsy template footgun and stays correct for future 8/9 ADD buckets.
  // Shared trick rows, alphabetical by trick name.
  cards: DictionaryTrickCard[];
}

// ─────────────────────────────────────────────────────────────────────────
// DictionaryTrickCard — the canonical symbolic trick card view-model.
//
// One card system, progressive density, operational notation as the
// visual center of gravity. Browse modes share this shape.
// ─────────────────────────────────────────────────────────────────────────

export interface DictionaryTrickCard {
  slug:                       string;
  hashtag:                    string;                        // '#' + slug (underscored)
  // Media-gallery destination for the hashtag, /media/browse?context=<slug>,
  // set only when the trick has reference media. Null renders the hashtag as a
  // plain identity token, so a clickable hashtag is the sole signal media exists.
  hashtagHref:                string | null;
  displayName:                string;                        // the trick's name in its display form
  href:                       string;                        // /freestyle/tricks/:slug ; the separate "Trick Detail" link target; suppressed when external-only placeholder
  adds:                       string | null;                 // numeric string for display; null when unrated
  addsLabel:                  string;                        // pre-shaped: '4 ADD' / '? ADD' (never empty); consumed by the family- and set-detail member lists
  operationalNotation:        OperationalNotation | null;    // role-tagged tokens; null when pending
  // Folk names / spelling variants / common aliases for the row's inline
  // nicknames, kept distinct from the structural ≡ readings: anything already
  // shown as a ≡ reading, the canonical name/slug, and governance-suppressed
  // aliases are removed.
  commonAliases:              string[];
  isExternalOnly:             boolean;                       // suppresses href; renders placeholder shell
  placeholderNote:            string | null;                 // adjudication-state explainer (status, not prose description)
  mediaCoverage:              TrickMediaCoverage;            // 'tutorial' | 'demo' | 'record' | 'none'; rendered as the row's data-media-coverage attribute
  // A first-class trick's chain, as a plain curator string. These rows
  // deliberately carry no tokenized operational notation, so the row renders
  // this in the notation column instead. Null for every other trick.
  firstClassChainValue:        string | null;
}

export type FreestyleTricksActiveView = 'add' | 'family' | 'set' | 'modifier';

export type SetSubtypeKey =
  | 'true-core'
  | 'composite-derived'
  | 'rotational'
  | 'whirl-swirl'
  | 'uns'
  | 'rooted-antisymposium';

export interface SlugLinkVM {
  slug:  string;
  label: string;
  href:  string;        // link target for the named set (e.g. "/freestyle/sets/pixie")
}

// ─────────────────────────────────────────────────────────────────────────
// Set Encyclopedia (the one /freestyle/sets page).
//
// The set list comes first: each set is its name, linking to its detail page
// at /freestyle/sets/<slug>, and one line saying what it is. The long notation
// lives on the detail page, never in the list. Below the list, in order: how
// sets are built (the grammar and the notation primer), the uptime
// reinterpretation ladders, Holden's compilation reproduced verbatim as an
// archive, and the sources. Each set is listed once; the compilation is the
// archive, not a second list.
// ─────────────────────────────────────────────────────────────────────────

export interface FreestyleSetsEncyclopediaView {
  intro:           string;
  subtypeSections: readonly EncyclopediaSubtypeSection[];
  /** One entry per subtype section, then one per section below the list, in
   *  render order. */
  contents:        readonly EncyclopediaMiniTocEntry[];
  crossLinks:      EncyclopediaCrossLinks;
  sectionIds:      typeof SETS_SECTION_IDS;
  howSetsAreBuilt: {
    canonicalFormula: string;
    softenerNote:     string;
  };
  ladders:         readonly UptimeReinterpretationLadderView[];
  holden:          HoldenCompilationView;
}

export interface EncyclopediaMiniTocEntry {
  anchorId: string;     // matches the rendered <section id="...">
  label:    string;
}

export interface EncyclopediaSubtypeSection {
  key:   SetSubtypeKey;
  label: string;
  /** Curator-authored 2-3 sentence framing of this subtype. Surfaced
   *  under the h2 on /freestyle/sets so each category lands with
   *  immediate context rather than as bare taxonomy. Sourced from
   *  SET_SUBTYPE_SPECS in freestyleCanonicalSets.ts (single source of
   *  truth across encyclopedia + detail surfaces). */
  intro: string;
  count: number;
  cards: readonly EncyclopediaSetCard[];
}

export interface EncyclopediaSetCard {
  slug:            string;
  displayName:     string;
  /** First sentence of movementExplanation; compact + scan-friendly. */
  compactMovement: string;
  /** Resolves to /freestyle/sets/<slug>. */
  detailHref:      string;
}

export interface EncyclopediaCrossLinks {
  dictionarySetLabel:      string;
  dictionarySetHref:       string;
}

// Set detail page content.
// One page per canonical set at /freestyle/sets/<slug>, every one in the same
// order: what it is, the formula, a worked example (only where a teaching guide
// supplies one), example tricks, related sets.
export interface FreestyleSetDetailContent {
  slug:                 string;
  displayName:          string;
  subtype:              SetSubtypeKey;
  subtypeLabel:         string;
  formula:              string;
  /** What it is: the set's stored plain explanation, the one an administrator
   *  edits, on every set. */
  whatItIs:             string;
  /** The guide's notation sentence stating the +N, shown under the formula, or
   *  under What It Is where the set has none; empty where the set has no guide. */
  formulaNote:          string;
  /** The trick pages' review notice, for a set whose stored formula is under
   *  review; null on every settled set. */
  reviewNotice:         { heading: string; line: string } | null;
  // The other sets this one is related to, pre-shaped as links.
  relatedSystems:       readonly SlugLinkVM[];
  exampleTricks:        readonly SetDetailExampleTrick[];
  hasExampleTricks:     boolean;
  /** This set's section of the dictionary's By set view; null when the set has
   *  no section there. */
  setBrowseHref:        string | null;
  /** Subtype-internal sibling navigation: previous/next set within
   *  the same subtype, in set display order (the same order the
   *  encyclopedia card grid uses). Null on the first/last
   *  set within the subtype; the sibling-nav strip suppresses entirely
   *  if both are null. */
  previousSet:          SetDetailSibling | null;
  nextSet:              SetDetailSibling | null;
  /** The set's teaching guide, present only on a set that has one. It supplies
   *  the worked example and the annotated example tricks; null on every other
   *  set, which shows its linked tricks and no worked example. */
  education:            SetEducationContent | null;
}

export interface SetDetailSibling {
  slug:        string;
  displayName: string;
  href:        string;
}

export interface SetDetailExampleTrick {
  slug:                string;
  displayName:         string;
  href:                string;
  adds:                string | null;
  addsLabel:           string;
  operationalNotation: string;
  // Media-gallery destination for this trick's clips, or null when it has none.
  mediaHref:           string | null;
}

// One row in the ?view=modifier projection. Each set/modifier carries the list
// of canonical tricks that use it via freestyle_trick_modifier_links.
// modifierType ('set' | 'body' | 'rotational-qualifier') drives the
// section-header grouping in the template.
//
// Cards are full DictionaryTrickCard view-models (NOT FreestyleTrickIndexRow).
// The dictionary-trick-card partial expects DictionaryTrickCard's shape —
// displayName, href, addsLabel, operationalNotation.tokens,
// tokenizedEquivalences, mediaCoverage, etc. — so the trick titles render
// as linked anchors and the standardized JOB block fires consistently
// across every browse view. An earlier approach used
// FreestyleTrickIndexRow here, which left most card fields blank and
// reduced the rendered output to bare hashtags. The DictionaryTrickCard
// shape closes that gap.
export interface FreestyleModifierGroup {
  modifierSlug: string;
  modifierName: string;
  modifierType: string;
  addBonus: number;
  addBonusRotational: number;
  cards: DictionaryTrickCard[];
  trickCount: number;
}

// The one group the By set or By modifier view shows: a named set (a set /
// uptime system) or a body or timing modifier, and the tricks that use it.
export interface FreestyleBrowseGroup {
  slug: string;          // set or modifier slug; drives the `set-{slug}` / `modifier-{slug}` anchor
  label: string;         // display-cased name (e.g. "Pixie", "Paradox")
  href: string;          // this group's own address in its view
  // The group's reference entry, which its heading links to: a set's Set
  // Encyclopedia page, a modifier's entry on the Operators & Modifiers page.
  // Null when the reference holds no entry, so the heading is plain text.
  referenceHref: string | null;
  cards: DictionaryTrickCard[];
  trickCount: number;
}

// Cross-link from a family-filtered dictionary view to a section in the
// ?view=modifier projection. Surfaces the modifiers used by tricks in the
// active family. Driven entirely by freestyle_trick_modifier_links —
// no schema, ontology, or routing change.
export interface FreestyleRelatedModifierLink {
  modifierSlug: string;
  modifierName: string;
  modifierType: string;
  href: string;          // the modifier's or set's own page in its browse view
}

export interface FreestyleTricksIndexContent {
  // Default beginner/ADD view (always shaped; rendering controlled by activeView).
  addGroups: FreestyleTrickAddGroup[];
  // ADD level selector: one chip per documented level, each linking to the
  // level's own canonical URL (addTierHref); the level on screen is the
  // current chip. Rendered only on the ADD view.
  addJumpChips: { label: string; href: string; isCurrent: boolean }[];
  // Size of the subset a reader is looking at, under the hero: the
  // family-filtered 'M of N tricks', or a tier page's 'X ADD · M tricks'.
  // Null on the unfiltered dictionary, which opens on orientation rather than
  // a total.
  headerCount: string | null;
  activeView: FreestyleTricksActiveView;

  // The family view shows one family at a time: the one family on screen, or
  // empty outside the family view.
  familyGroups: FreestyleFamilyGroup[];
  // Family selector for the family view: one chip per rendered family in the
  // stored family order, each linking to that family's own address, the family
  // on screen marked current. Empty outside the family view.
  familyChips: { label: string; href: string; isCurrent: boolean }[];
  // Every modifier's dictionary tricks, bucketed by which modifier(s) they
  // use. Empty when no active tricks have modifier_links.
  modifierGroups: FreestyleModifierGroup[];
  // The By modifier view shows one modifier at a time: the one on screen, or
  // empty outside the view. Its chips list every modifier the view gives a
  // section, in browse order, each linking to its own address.
  modifierViewGroups: FreestyleBrowseGroup[];
  modifierChips: { label: string; href: string; isCurrent: boolean }[];
  // The By set view, the same way: the one set on screen, and the set chips.
  setViewGroups: FreestyleBrowseGroup[];
  setChips: { label: string; href: string; isCurrent: boolean }[];
  modifiers: FreestyleModifierEntry[];   // body/set modifier reference table
  totalTricks: number;
  activeFamily: string | null;           // when set, dictionary is filtered to this family only (hashtag-click filter)
  // Empty unless activeFamily is set AND the family has modifier-linked tricks.
  relatedModifierGroups: FreestyleRelatedModifierLink[];
  // familyViewIntro: per-view context note for the family browse view.
  // Absence = silence (template branches on the truthy string).
  familyViewIntro: string | null;
  // Per-view section intros, service-shaped like familyViewIntro so the copy
  // standard holds (no hardcoded section copy in the template).
  modifierIntro: string | null;
  setViewIntro: string | null;
  // Self-orienting header for the family filter (?family=<name>): plain-words
  // orientation naming the family and trick count. Null unless a filter is active.
  familyFilterIntro: string | null;
  // Beginner orientation bridge inside the "How tricks are built" disclosure
  // tile on the default view: what the dictionary is, a high-level ADD
  // definition, a single-base build-up example, the three exploration lenses,
  // and (in its own "Where to start" tile) deep links into the glossary.
  landingOnboarding: DictionaryLandingOnboarding;
  // The search card that leads the default landing. Heading only: the input's
  // placeholder already names what search matches, and the glossary is reached
  // from the tile row rather than from a second link beside the form.
  searchSection: { heading: string };
  // The card gathering the browse-navigation control rows. Each row carries a
  // label naming what it controls: without them "By family" appears in two
  // rows meaning two different things (which view, and how a tier sorts).
  // viewTitles are the lens questions, carried as the title of each View
  // entry, so a tooltip explains a view without spending a line of layout on a
  // parallel card grid.
  navSection: {
    heading: string;
    viewLabel: string;
    viewTitles: {
      add: string;
      family: string;
      set: string;
      modifier: string;
    };
  };
  // Label of the control closing the page, which returns to the top of the
  // dictionary rather than making a long list end in a dead stop.
  backToTopLabel: string;
  // Summary labels for the three closed disclosure tiles on the default
  // landing, rendered in this order (beginner to expert): start, built,
  // contents. Each tile's body binds to its existing content field; these are
  // only the always-visible title and one-line hint a reader scans before
  // opening anything.
  landingTiles: {
    start:    { title: string; hint: string };
    built:    { title: string; hint: string };
  };
  // Secondary action beside search: the page-level entry into freestyle media.
  // A button rather than a tile, because it leaves the page. Per-trick media
  // stays on the dictionary rows' own hashtag / Media controls.
  watchVideosButton: { label: string; href: string };
}

export interface DictionaryLandingOnboarding {
  intro: readonly string[];
  definitions: readonly { term: string; plain: string }[];
  example: { label: string; steps: readonly { name: string; note: string }[] };
  lenses: readonly { label: string; note: string }[];
  // How to read a trick's row: its number, its code and its two controls.
  rowReading: string;
  links: readonly { label: string; href: string }[];
}

export interface FreestyleFamilyGroup {
  familySlug: string;
  familyName: string;         // capitalized family name (e.g. "Whirl")
  familyHref: string | null;  // the family's own page; null when it has none
  members: FreestyleTrickIndexRow[];
  // Shared symbolic trick cards, with anchor-first ordering.
  // Anchor = the family's base trick (slug === familySlug) when present.
  cards: DictionaryTrickCard[];
  // Optional cross-link to a symbolic educational surface for this family
  // (e.g., butterfly family → the Butterfly family page). Null when no
  // corresponding surface is shipped.
  crossLink: { label: string; href: string } | null;
  // For a derived branch family (torque/blender under osis; double-leg-over/
  // eggbeater under legover), the display name of its parent root family. Null
  // for a root family.
  branchParentName: string | null;
  // The same cards, partitioned into operator-rung bands (base forms, then
  // 1 Operator / 2 Operators / 3 or More Operators) so the section reads as a
  // progression. Cards remain available flat above for non-rung consumers.
  rungGroups: FreestyleFamilyRungGroup[];
  // True when the family spans more than one rung band (so the template shows
  // band headers); false for a family that is all one rung (no header noise).
  showRungLabels: boolean;
}

// One operator-rung band within a family section.
export interface FreestyleFamilyRungGroup {
  rung: number;     // 0 = base forms; 3 also covers 4+ (the "3 or More Operators" band)
  // "1 Operator" | "2 Operators" | "3 or More Operators"; null for the base-form band,
  // which opens the section and needs no heading.
  label: string | null;
  cards: DictionaryTrickCard[];
}

// ---------------------------------------------------------------------------
// Family detail page (/freestyle/families/:slug)
// ---------------------------------------------------------------------------

// One member-trick link on the family-detail page. The service owns the href
// and every label; the template renders the pair verbatim.
export interface FamilyDetailMemberLink {
  displayName: string;
  href: string;            // /freestyle/tricks/:slug
  addsLabel: string;       // pre-shaped: '4 ADD' / '? ADD'
  // Media-gallery destination for this member's clips, /media/browse?context=<slug>,
  // or null when the member has no curated reference media. Surfaces the media
  // the platform already owns on the family page, matching the browse-row hashtag.
  mediaHref: string | null;
}

export interface FreestyleFamilyDetailContent {
  slug: string;
  displayName: string;
  displayArticle: string;          // 'a' | 'an'; shapes the "What is a/an <Name>?" heading
  // For a derived branch family, the parent family it presents under
  // (barfly and double-over-down present as branches of Down).
  branchParent: { name: string; href: string } | null;
  // The family's curator-authored teaching text, each part edited on its own in
  // the family editor; a part left empty drops its line or section.
  hook: string | null;             // the line under the page title, or the body's first when it runs past one sentence
  hookFitsHero: boolean;
  plainLanguageReading: string | null; // a one-line plain reading above the description
  // What the family is: the authored description, or a one-sentence generated
  // lead when none is authored.
  description: string;
  importance: string | null;       // "Why the family matters"
  howToRecognize: string[];        // "How to recognize one"; [] = no section
  // The family's lowest-ADD members, in ADD order: where a newcomer starts.
  exampleTricks: FamilyDetailMemberLink[];
  memberCount: number;             // every member, not only the examples shown
  allTricksHref: string;           // where the dictionary lists the family's tricks
  siblingFamilies: { name: string; href: string }[];
}

// ---------------------------------------------------------------------------
// Competition content types (canonical-results-derived)
// ---------------------------------------------------------------------------

export interface FreestyleFormatViewModel {
  key:   string;
  name:  string;
  blurb: string;
}

export interface FreestyleMilestoneEntry {
  rank:        number;
  name:        string;
  country:     string | null;
  value:       number;
  detail:      string;   // pre-shaped secondary stat
  profileHref: string | null;
}

export interface FreestyleCompetitionContent {
  /** The opening paragraph, as text and link segments. */
  opening:           { text: string; href?: string }[];
  formatsIntro:      string;
  worldTitlesIntro:  string;
  formats:           FreestyleFormatViewModel[];
  worldChampions:    FreestyleMilestoneEntry[];
  dataNote:          string;
}

// ---------------------------------------------------------------------------
// Partnerships content types
// ---------------------------------------------------------------------------

export interface FreestylePartnershipViewModel {
  personIdA:       string | null;
  personNameA:     string;
  hrefA:           string | null;
  personIdB:       string | null;
  personNameB:     string;
  hrefB:           string | null;
  appearanceCount: number;
  winCount:        number;
  podiumCount:     number;
  yearSpan:        string | null;
}

export interface FreestylePartnershipsContent {
  allRanked:    FreestylePartnershipViewModel[];
  totalShown:   number;
  dataNote:     string;
}

// ---------------------------------------------------------------------------
// History content types (editorial service-layer constants)
// ---------------------------------------------------------------------------

// ── Set-modifier registry entry ───────────────────────────
// One row in a grid of set modifiers. Renders as a compact
// registry tile: name + one-line meaning + optional decomposition + a
// deeplink anchor for cross-reference. Source-agnostic at the view-model
// layer: the service projects the foundational set operators (PIX / AT / Q / BL /
// FAIRY / STEP) AND the full operator reference entries (atomic / quantum /
// blurry / nuclear / barraging / furious) onto the same shape.
export interface FreestyleSetModifierEntry {
  slug:            string;                  // 'atomic', 'pixie', etc. — anchor target
  name:            string;                  // 'Atomic', 'Pixie'
  glyph:           string | null;           // 'AT', 'PIX'; null for entries that are not foundational operators
  oneLineMeaning:  string;                  // short prose; max ~2 sentences
  decomposition:   string | null;           // semantic decomposition string when curator-authoritative
  href:            string | null;           // optional cross-link (e.g. /freestyle/sets#move-pixie)
}

// One row in an abbreviation table. Plain shape: short
// form on the left, plain-language meaning on the right.
export interface FreestyleGlossaryAbbreviationEntry {
  short:   string;                           // 'PDX', 'SS', 'DATW'
  meaning: string;                           // 'Paradox (dex relationship).'
}

// One modifier feel card. Player-facing pedagogical
// view of a modifier: a short movement-first description ("feel"), a
// structural intuition line, a canonical example, and an optional family
// adjacency hint. Distinct from the Surface-B intermediate-operators
// decomposition reference, which carries the structural-decomposition
// view of the same modifiers.
//
// Cards are partitioned into set-cluster and body-cluster arrays at the
// service layer (SET_MODIFIER_FEEL_CARDS / BODY_MODIFIER_FEEL_CARDS) so the
// template renders each pre-shaped list without status-field branching.
export interface ModifierFeelCard {
  slug:         string;                   // 'pixie', 'paradox' — anchors at `modifier-{slug}`
  name:         string;                   // 'Pixie', 'Paradox'
  glyph:        string | null;            // 'PIX', 'STEP' for a foundational set; null otherwise
  feel:         string;                   // one-sentence movement description
  intuition:    string;                   // one-line structural intuition
  example:      string;                   // canonical worked example(s)
  familyHint:   string | null;            // optional observational adjacency
  midtimeBody:  boolean;                  // flag for "midtime body modifiers" sub-cluster
}

// A feel card as the Concepts page renders it: the card plus where its
// tricks are listed in the dictionary (null when no view has a section for
// that modifier, and the card then carries no browse link).
export interface ModifierFeelCardVM extends ModifierFeelCard {
  browseHref: string | null;
}

// Curator-authored. 9 set-cluster cards, rendered top-to-bottom in the
// order below. Each card's phrasing follows the doctrine's wording for what
// the set does to the trick it launches.
const SET_MODIFIER_FEEL_CARDS: readonly ModifierFeelCard[] = [
  {
    slug:        'pixie',
    name:        'Pixie',
    glyph:       'PIX',
    feel:        'Pixie creates tight, compressed uptime dexes.',
    intuition:   'A set primitive that shortens the dex window; pairs naturally with most bases.',
    example:     'Smoke = Pixie Drifter; Phoenix = Pixie Ducking Butterfly.',
    familyHint:  'Pixie frequently branches into Smear, Dimwalk, Phoenix, and Smog.',
    midtimeBody: false,
  },
  {
    slug:        'fairy',
    name:        'Fairy',
    glyph:       'FAIRY',
    feel:        'Fairy sets the bag from a toe stall, then dexes outward on the same side before the base; the outward-circling mirror of Pixie.',
    intuition:   'A set primitive in its own right, the directional opposite of Pixie: Pixie dexes inward, Fairy outward. It pairs with most bases like the other sets.',
    example:     'Appears as both a standalone base and a modifier on other bases.',
    familyHint:  null,
    midtimeBody: false,
  },
  {
    slug:        'stepping',
    name:        'Stepping',
    glyph:       'STEP',
    feel:        'Stepping inserts a foot relocation mid-trick; the kicking foot moves between phases.',
    intuition:   'A launch set that opens the trick from a relocating support foot; stacks across most bases.',
    example:     'Ripwalk = Stepping Butterfly; Tripwalk = Stepping Quantum Butterfly.',
    familyHint:  'Stepping pairs with Paradox to form the Blurry family (Blur, Blurry Whirl, Blurry Torque, Food Processor).',
    midtimeBody: false,
  },
  {
    slug:        'atomic',
    name:        'Atomic',
    glyph:       null,
    feel:        'Atomic launches a single outward, cross-body dexterity from a toe set, before the base.',
    intuition:   'A +1 launch primitive: one outward dex from the toe set. Any X-Dex is a separate +1 marked [XDEX] in the notation, not part of Atomic.',
    example:     'Atom Smasher = Atomic Mirage; Eggbeater = Atomic Legover.',
    familyHint:  'Surfaces in Eggbeater, Silo, Flux, and Legbeater.',
    midtimeBody: false,
  },
  {
    slug:        'quantum',
    name:        'Quantum',
    glyph:       null,
    feel:        'Quantum is a compressed-atomic feel; quicker, with similar cross-body character.',
    intuition:   'A set modifier historically called Toe-Blur; reads as a tighter Atomic.',
    example:     'Quantum Mirage; Tripwalk = Stepping Quantum Butterfly.',
    familyHint:  'Quantum anchors Tripwalk, Legeater, and Plasma.',
    midtimeBody: false,
  },
  {
    slug:        'blurry',
    name:        'Blurry',
    glyph:       null,
    feel:        'Blurry combines Stepping momentum with Paradox-style body positioning.',
    intuition:   'A shorter name for "Stepping plus Paradox" acting together.',
    example:     'Blur = Stepping Paradox Mirage; Blurry Whirl = Stepping Paradox Whirl.',
    familyHint:  'The Blurry family includes Blur, Blurry Whirl, Blurry Torque, and Food Processor.',
    midtimeBody: false,
  },
  {
    slug:        'nuclear',
    name:        'Nuclear',
    glyph:       null,
    feel:        'Nuclear stacks Paradox and a downtime illusioning dex into a single heavy launch character.',
    intuition:   'A set modifier that structurally reads as Paradox + Illusion.',
    example:     'Matador = Nuclear Butterfly; Sumo = Nuclear Mirage.',
    familyHint:  'Nuclear anchors Matador, Sumo, and Venom.',
    midtimeBody: false,
  },
  {
    slug:        'furious',
    name:        'Furious',
    glyph:       null,
    feel:        'Furious circles the bag twice before the trick, each time from inside to outside.',
    intuition:   'A two-circle set that adds 2 ADD to any trick. Older sources also use the name Barraging for this pattern; trick names using Barraging lead to the matching Furious tricks.',
    example:     'Fury = Furious Paradox Mirage; Nemesis = Furious Barfly.',
    familyHint:  null,
    midtimeBody: false,
  },
];

// Curator-authored. Paradox is a dex relationship (a cross-body side-switch
// between dexes), not a body movement, so it stands in its own cluster separate
// from the midtime body operators, alongside the other dex relationships
// (same / opposite, near / far) and X-Dex eligibility in the Dexterities section.
// "Dex relationship" is a deliberately broad temporary label: paradox is not
// always an entry topology, and the eventual section is Entry / Side / Dex
// Relationships.
const ENTRY_TOPOLOGY_FEEL_CARDS: readonly ModifierFeelCard[] = [
  {
    slug:        'paradox',
    name:        'Paradox',
    glyph:       null,
    feel:        'Paradox pivots the hips on a single dex; the body changes sides mid-trick without adding another dex.',
    intuition:   'A dex relationship, not a body movement, and the set foot does not change.',
    example:     'Paradox Whirl; Paradox Mirage.',
    familyHint:  'Paradox pairs naturally with Symposium and stacks inside Nuclear.',
    midtimeBody: false,
  },
];

// Curator-authored. 3 body-cluster cards, rendered top-to-bottom in the
// order below.
const BODY_MODIFIER_FEEL_CARDS: readonly ModifierFeelCard[] = [
  {
    slug:        'spinning',
    name:        'Spinning',
    glyph:       null,
    feel:        'Spinning carries a full-body 360° rotation through the dex moment.',
    intuition:   'A body modifier (flat); pairs with Gyro for 180° rotations.',
    example:     'Spinning Torque; Spinning Butterfly.',
    familyHint:  'Spinning anchors Montage and Surreal; Gyro, its 180° half, anchors Mobius.',
    midtimeBody: true,
  },
  {
    slug:        'ducking',
    name:        'Ducking',
    glyph:       null,
    feel:        'Ducking dips the head near the apex so the bag passes around the neck.',
    intuition:   'A body modifier; one of a four-way family (Ducking, Diving, Weaving, Zulu). Ducking and Diving differ by head motion; Weaving and Zulu are Ducking sets, distinguished by the bag path.',
    example:     'Phoenix = Pixie Ducking Butterfly; Mind-Bender.',
    familyHint:  'Ducking branches into Phoenix, Mind-Bender, Montage, Tomahawk.',
    midtimeBody: true,
  },
  {
    slug:        'symposium',
    name:        'Symposium',
    glyph:       null,
    feel:        'Symposium is a no-plant leg discipline; the support leg stays off the ground through the dex.',
    intuition:   'A body modifier that often stacks with Paradox.',
    example:     'Paradox Symposium Whirl; Mullet.',
    familyHint:  'Symposium pairs naturally with Paradox and underlies Surgery, Mullet, Montage, and Superfly.',
    midtimeBody: false,
  },
];

// The A–Z Glossary (/freestyle/glossary): one alphabetical list of terms, each
// a short definition plus an optional deeper link. Grouped by first letter so
// the template renders letter headings without deriving them.
export interface FreestyleGlossaryEntry {
  term:       string;
  anchorId:   string;        // term-{slug}
  definition: string;
  // Other spellings / abbreviations, joined for display ("also: ss, near");
  // empty string when the term has none, so the template branches on hasAliases.
  hasAliases: boolean;
  aliasText:  string;
  hasMore:    boolean;
  moreHref:   string | null;
  moreLabel:  string | null;
}
export interface FreestyleGlossaryLetterGroup {
  letter:  string;           // 'A'..'Z'
  entries: FreestyleGlossaryEntry[];
}
export interface FreestyleGlossaryContent {
  letters:             FreestyleGlossaryLetterGroup[];
  // Letter jump-links: every group's letter with its in-page anchor.
  letterNav:   { letter: string; href: string }[];
  crossLinks:  { conceptsHref: string; dictionaryHref: string; operatorsHref: string };
}

// Deterministic A–Z order: case-insensitive, accent-insensitive, digits before
// letters, with the anchor slug as the tiebreak so two spellings that collate
// equal still land in one fixed order.
function compareGlossaryLines(a: { term: string; slug: string }, b: { term: string; slug: string }): number {
  const byTerm = a.term.localeCompare(b.term, 'en', { sensitivity: 'base', numeric: true });
  return byTerm !== 0 ? byTerm : a.slug.localeCompare(b.slug, 'en');
}

export function shapeGlossaryLetterGroups(
  terms: readonly GlossaryTermRecord[],
): FreestyleGlossaryLetterGroup[] {
  const lines: { term: string; slug: string; entry: FreestyleGlossaryEntry }[] = [];
  for (const t of terms) {
    lines.push({ term: t.term, slug: t.slug, entry: {
      term:       t.term,
      anchorId:   `term-${t.slug}`,
      definition: t.definition,
      hasAliases: t.aliases.length > 0,
      aliasText:  t.aliases.join(', '),
      hasMore:    t.moreHref !== null,
      moreHref:   t.moreHref,
      moreLabel:  t.moreLabel,
    } });
  }
  lines.sort(compareGlossaryLines);
  const groups: FreestyleGlossaryLetterGroup[] = [];
  for (const line of lines) {
    // An accented first letter files under its plain one. Each letter has one
    // group, even where the sort puts another letter's term between two of its own.
    const first = line.term.charAt(0);
    const letter = (slugifyForTag(first).charAt(0) || first).toUpperCase();
    const group = groups.find(g => g.letter === letter);
    if (group) group.entries.push(line.entry);
    else groups.push({ letter, entries: [line.entry] });
  }
  return groups;
}

// One foundational move as the Concepts page lists it: its name, its ADD and the
// trick page it links to. The list item carries the term-{slug} anchor that the
// modifier teaching pages and other cross-links land on.
export interface ConceptsFoundationalMove {
  slug:     string;
  name:     string;
  addLabel: string | null;   // "2 ADD"; null when the dictionary holds no ADD for it
  href:     string;
}

// Freestyle Concepts (/freestyle/concepts): eight short sections explaining how
// tricks are built, written and scored, each linking to the page that holds the
// detail. Every other word on the page is template prose.
export interface FreestyleConceptsContent {
  // The foundational moves, in teaching order.
  foundationalMoves: readonly ConceptsFoundationalMove[];
  // The dictionary's browse-by-family view, where the families are listed.
  familiesHref: string;
  // The numeric run-quality ladder (Tiltless through Godly). Genuine and BOP are
  // handled separately in the template.
  runQualityLadder: readonly ComboAnalysisRunQualityEntry[];
  // The original footbag.org move list in the members-only Legacy Archive, or
  // null when no archive is configured; the sentence naming it then renders
  // without a link.
  moveListArchiveHref: string | null;
}

// ── Emerging Vocabulary governance surface ────────────────────────────────
// Derived from the generated freestyleObservationalUniverse module
// (overlap-safe: in_db=false, governance_state∉{1,2}). Observational layer
// only — every figure is observationally extrapolated, never canonical.

export interface ObservationalCard {
  name:               string;
  /** Proposed canonical slug; NOT a live route. */
  slug:               string;
  sourceBadge:        string;
  sourceLabel:        string;
  ecosystem:          string;
  parentFamily:       string;
  /** 'ADD 3 (extrapolated)' or null when not derived. NEVER a canonical ADD. */
  addLabel:           string | null;
  /** ADD-accounting string, or null. */
  decomposition:      string | null;
  parserConfidence:   string;   // high | medium | low | ''
  doctrineConfidence: string;   // stable | blocked | policy-dependent | ''
  /** Curator note merged from the legacy curator module, when present. */
  curatorNote:        string | null;
  hasDetails:         boolean;
}

export interface ObservationalSummaryRow {
  name:   string;
  source: string;
}

// One decision group as the admin workbench shows it: a compact curator
// decision whose one answer resolves every member name. Meta comes from the
// generated decision-group registry; members are live-filtered at request time.
export interface EmergingDecisionClusterVM {
  id:             string;
  title:          string;
  question:       string;
  recommendation: string;
  alternatives:   string;
  evidence:       string;
  consequences:   string;
  count:          number;
  /** "(N names)", singular for one name. */
  countLabel:     string;
  cards:          readonly ObservationalCard[];
  /** Database-tracked external members (no universe card). */
  externalNames:  readonly ObservationalSummaryRow[];
}

/** One name waiting on an open investigation. */
export interface ObservedInvestigationNameViewModel {
  name:    string;
  /** The source in words ('Dictionary' for a row the dictionary itself holds out). */
  source:  string;
  /** The live Dictionary trick this name already maps to, or null. */
  trickHref: string | null;
  /** Evidence names only: what part of the movement the record lacks. */
  reason:  string | null;
  /** Evidence names only: what would help. */
  missing: string | null;
  /** Rules-question names only: the trick this spelling is recorded against,
   *  in words, when that trick is not a live Dictionary page; else null. */
  publishedTarget: string | null;
}

// One open investigation: a curator decision group, a rules question, or the
// single evidence investigation. Every name it holds waits on this one answer.
export interface ObservedInvestigationViewModel {
  /** Element id the archive's "Under investigation" links point at. */
  anchor:      string;
  title:       string;
  /** A rules question's plain sentence; null for every other investigation. */
  question:    string | null;
  /** What remains open: a rules question's open line, or a decision group's or
   *  the evidence investigation's own description; null where none is recorded. */
  open:        string | null;
  /** A step only this investigation takes, beyond the page's shared account of
   *  who decides and how, as text and link segments; null where it has none. */
  nextStep:    readonly SportSectionProseSegment[] | null;
  /** Every name waiting on this, cards and list together. */
  nameCount:   number;
  /** "(N names)", singular for one name. */
  nameCountLabel: string;
  /** "Names waiting on this", singular for one name. */
  waitingLabel: string;
  /** Curator decision groups only: each name as an observational card, with
   *  its provisional ADD and breakdown where the record has them. */
  cards:       readonly ObservationalCard[];
  /** The names shown as a list (every name outside the cards). */
  names:       readonly ObservedInvestigationNameViewModel[];
}

/** One name in the Name Archive. */
export interface ObservedArchiveNameViewModel {
  name:         string;
  source:       string;
  /** The one outcome key (the outcome select's option value). */
  outcome:      ObservedArchiveOutcome;
  /** The single outcome label (one of the five archive outcomes). */
  outcomeLabel: string;
  /** Under investigation only: the investigation's anchor on this page. */
  investigationHref: string | null;
  /** Other name for a Dictionary trick only: that live trick, or null. */
  trickHref:    string | null;
  trickName:    string | null;
}

// Page organization: two newcomer sections, then Open Investigations (one
// collapsed entry per open question or decision, counted by investigation, not
// by name), then the Name Archive (every name the page records, each with one
// outcome, searchable by name or source and filterable by outcome), then the
// source key. The curation mechanics behind each investigation
// (recommendations, owner codes, confidence, the working question text) show on
// the admin workbench only.
export interface FreestyleObservationalContent {
  layerNote:           string;
  /** Open Investigations, in page order: curator decision groups, rules
   *  questions, the dictionary's own held-out tricks (one investigation, only
   *  when there are any), then evidence. */
  decisionInvestigations: readonly ObservedInvestigationViewModel[];
  questionInvestigations: readonly ObservedInvestigationViewModel[];
  heldOutInvestigations:  readonly ObservedInvestigationViewModel[];
  evidenceInvestigations: readonly ObservedInvestigationViewModel[];
  /** The section count: investigations, not names. */
  investigationCount:  number;
  archive: {
    total:        number;
    /** True when a search or an outcome is in the request: the archive opens on the matches. */
    isOpen:       boolean;
    names:        readonly ObservedArchiveNameViewModel[];
    /** The archive disclosure's label: how many names match while a search or outcome is in force. */
    summaryLabel: string;
    query:        string;
    outcomeOptions: readonly { value: string; label: string; selected: boolean }[];
    showAllHref:  string;
  };
  /** The footer's three links: the dictionary, then the two reference pages. */
  dictionaryLink:      { label: string; href: string };
  operatorsLink:       { label: string; href: string };
  addAnalysisLink:     { label: string; href: string };
  isEmpty:             boolean;
  /** The archived footbag.org move list; null when the deployment has no archive. */
  moveListArchiveHref: string | null;
  /** The community forum, on another site. */
  forumHref:           string;
}

// Internal (admin) Emerging Vocabulary workbench: the James decision packet
// plus the full-dimension row table with filters. Diagnostics (parser
// confidence, failure class, ledger provenance) are visible ONLY here.
export interface FreestyleEmergingInternalContent {
  decisionGroups: readonly EmergingDecisionClusterVM[];
  warnings:       readonly { kind: string; count: number }[];
  filters:        { dimension: string; value: string; options: readonly { dimension: string; values: readonly string[] }[] };
  rows:           readonly {
    name: string; slug: string; source: string; objectType: string;
    evidenceState: string; blockerId: string; owner: string;
    publicationState: string; publicSection: string; resolvedTarget: string;
    resolutionConflict: boolean; identityKey: string; groupPrimary: boolean;
    alsoRecordedAs: string; parserConfidence: string; failureClass: string;
    ledger: string; rendered: boolean;
  }[];
  rowTotal:       number;
  shownTotal:     number;
  /** The next stage for a released ruling: authoring its movement notation. */
  notationBacklogHref: string;
}

const OBSERVED_SOURCE_LABELS: Record<string, string> = {
  PB: 'PassBack', FM: 'FootbagMoves', SG: 'Stanford shorthand',
  FB: 'Footbag.org', FF: 'Footbag Finland', IFPA: 'IFPA', MULTI: 'Multiple sources',
};

function observedSourceLabel(badge: string): string {
  return OBSERVED_SOURCE_LABELS[badge] ?? badge;
}

// A source as the public page names it: in words, never the internal code. A
// row the dictionary itself holds out of its pages ('external') is named as the
// Dictionary, so every name on the page carries a source.
function publicSourceLabel(code: string): string {
  return code === 'external' ? 'Dictionary' : observedSourceLabel(code);
}

/** The one outcome each Name Archive entry carries; also the outcome filter's values. */
export type ObservedArchiveOutcome =
  | 'represented' | 'not-a-trick' | 'observational' | 'investigating' | 'set-aside';

// The archive's outcome labels, in the order the outcome filter offers them.
const ARCHIVE_OUTCOME_LABELS: ReadonlyArray<readonly [ObservedArchiveOutcome, string]> = [
  ['represented',   'Other name for a Dictionary trick'],
  ['not-a-trick',   'Set or term, not a trick'],
  ['observational', 'Community name on record'],
  ['investigating', 'Under investigation'],
  ['set-aside',     'Set aside after review'],
];

// The noun a count reads with: singular for exactly one.
function countNoun(n: number, singular: string, plural: string): string {
  return n === 1 ? singular : plural;
}

// An investigation's two count labels, from its name count.
function investigationCountLabels(n: number): { nameCount: number; nameCountLabel: string; waitingLabel: string } {
  return {
    nameCount: n,
    nameCountLabel: `(${n} ${countNoun(n, 'name', 'names')})`,
    waitingLabel: `${countNoun(n, 'Name', 'Names')} waiting on this`,
  };
}

// The single site mapping a name's publication state to its archive outcome. A
// name inside an open investigation is under investigation whatever its state;
// otherwise its generated publication state decides.
function archiveOutcomeFor(publicationState: string, inInvestigation: boolean): ObservedArchiveOutcome {
  if (inInvestigation) return 'investigating';
  switch (publicationState) {
    case 'already-represented': return 'represented';
    case 'not-a-trick':         return 'not-a-trick';
    case 'rejected':            return 'set-aside';
    case 'observational':       return 'observational';
    default:                    return 'investigating';
  }
}


function shapeObservationalCard(
  row: ObservationalUniverseRow,
  curatorNotes: ReadonlyMap<string, string>,
): ObservationalCard {
  const note = curatorNotes.get(row.slug) ?? null;
  const addLabel = row.provisionalAdd ? `ADD ${row.provisionalAdd} (provisional)` : null;
  const decomposition = row.decomposition || null;
  return {
    name:               row.name,
    slug:               row.slug,
    sourceBadge:        row.source,
    sourceLabel:        observedSourceLabel(row.source),
    ecosystem:          row.ecosystem,
    parentFamily:       row.parentFamily,
    addLabel,
    decomposition,
    parserConfidence:   row.parserConfidence,
    doctrineConfidence: row.doctrineConfidence,
    curatorNote:        note,
    hasDetails:         Boolean(decomposition) || Boolean(note),
  };
}

// /freestyle/operators view-model. Pure URL promotion of the modifier-
// reference content that lives inside the /freestyle/concepts Operators &
// Modifiers chapter. Both pages
// render the same shared partial `freestyle/partials/modifier-reference`;
// the operators page wraps it with its own hero + breadcrumbs so it can
// serve as a standalone discoverable destination.
// One compact row in the operators index. Mirrors the trick-dictionary /
// set-encyclopedia row contract: identity + a type/ADD pair + an optional
// set-only notation line + a status pill + click-throughs. Notation is present
// ONLY for set-structured modifiers (those with a canonical-set formula); body
// modifiers never carry a fabricated notation line.
export interface OperatorIndexRow {
  slug:        string;
  name:        string;
  typeLabel:   string;                        // 'Set' | 'Body' | 'No-plant'
  addLabel:    string | null;                // '+1 ADD' | null when untracked
  notation:    string | null;                // canonical-set formula; set modifiers only
  descriptor:  string | null;                // one short movement line
  status:      { key: string; label: string } | null;  // set only while its definition awaits confirmation
  // Where "Browse tricks" goes: the operator's section in the set or modifier
  // view when it has one, else the dictionary search, so the action is never a
  // dead anchor. Rendered with a trusted triple-stache so the query string's
  // '=' is not HTML-escaped.
  browseHref: string;
  // The operator's own page: a set's is its Set Encyclopedia page.
  pageHref:   string;
}

export interface OperatorIndexAxisGroup {
  axisKey:   string;
  axisName:  string;
  // True for the provisional / historical group so the template renders it in a
  // section visibly separate from the ratified operators.
  provisional: boolean;
  modifiers: OperatorIndexRow[];
}

export interface FreestyleOperatorsContent {
  // Compact, grouped index (the consistency layer). Per-modifier depth lives on
  // the detail/stub pages; the page tail carries only cross-cutting notes, so the
  // operators surface does not render the per-modifier reference (that stays in
  // the glossary's Modifiers & Operators section, the anchor home).
  indexAxes: OperatorIndexAxisGroup[];
}

// Data-driven detail page for a known modifier that has no hand-authored
// teaching essay yet: what it is, its type + ADD + set-only notation, the tricks
// that commonly use it, and its sibling modifiers. Keeps every modifier slug
// from dead-ending.
export interface ModifierStubContent {
  slug:        string;
  displayName: string;
  typeLabel:   string;
  addLabel:    string | null;
  notation:    string | null;
  whatItIs:    string | null;
  // Per-modifier depth, pulled from the operator reference (the detail page is
  // now the canonical home for this content).
  decomposition:    string | null;
  workedExamples:   readonly string[];
  status:      { key: string; label: string } | null;
  commonTricks:    { slug: string; name: string; adds: string }[];
  relatedModifiers: { slug: string; name: string; href: string }[];
  // Where this modifier's tricks are listed: its dictionary section when it has
  // one, else the dictionary search.
  browseHref:       string;
  // Operator -> base-atom cross-link (spinning -> spin), the reverse of the
  // atom's "See also" link, so the relationship is discoverable from either page.
  baseAtom:         { label: string; href: string } | null;
}

// ---------------------------------------------------------------------------
// Shaping helpers
// ---------------------------------------------------------------------------

function groupByType(viewer: PersonLinkViewer, rows: FreestyleRecordRow[]): FreestyleRecordGroup[] {
  const resolveActiveSlug = buildActiveTrickSlugResolver();
  const trickAdds = buildActiveTrickAddsLookup();
  const trickNames = buildActiveTrickNameLookup();
  const groupMap = new Map<string, FreestyleRecordRow[]>();
  for (const row of rows) {
    const bucket = groupMap.get(row.record_type) ?? [];
    bucket.push(row);
    groupMap.set(row.record_type, bucket);
  }
  return Array.from(groupMap.entries()).map(([recordType, typeRows]) => ({
    recordType,
    label:   labelForType(recordType),
    records: typeRows.map(r => shapeFreestyleRecord(viewer, r, resolveActiveSlug, trickAdds, trickNames)),
  }));
}

// ---------------------------------------------------------------------------
// Trick dictionary helpers
// ---------------------------------------------------------------------------

/** A trick's execution notation: the database operational_notation column,
 *  the single source of truth, or null when the row has none. Both
 *  shapeDictionaryTrickCard (browse) and the trick-detail builder read it
 *  through here so card and detail page stay in sync. */
function resolveOperationalNotationRaw(dbRaw: string | null | undefined): string | null {
  return dbRaw ? dbRaw : null;
}

/** Strip the trailing `= N ADD` from a derivation string. The hero ADD chip
 *  (`{adds} ADD`) is the authoritative ADD display on trick-detail and
 *  first-class browse cards; the breakdown row carries the operator-by-operator
 *  math without restating the total. */
function stripDerivationAddTerminator(s: string): string {
  return s.replace(/\s*=\s*\d+\s*ADD\s*$/, '');
}

/** The modifier-link fallback's inputs, for a compound with no curator-published
 *  formula. Absent for a trick whose base or modifier weights cannot be
 *  resolved, in which case the difficulty block shows the value alone. */
interface ModifierLinkDerivationInput {
  totalAdd:        number;
  baseDisplayName: string;
  baseAdds:        number;
  links:           Array<{ name: string; addBonus: number }>;
}

/** The trick page's Difficulty line. A curator formula wins: its breakdown is
 *  stored without the total, which is the row's own adds, so the line can never
 *  show a total that disagrees with the ADD the rest of the site shows. */
function shapeTrickAddAnalysis(
  row: { slug: string; adds: string | null; add_derivation: string | null } | null | undefined,
  isAtomic = false,
  modifierLinkDerivation?: ModifierLinkDerivationInput,
): TrickAddAnalysisDisclosure | null {
  const slug = row?.slug ?? '';
  const breakdown = row?.add_derivation?.trim() ?? '';
  const rowAdds = row?.adds != null && row.adds !== '' ? Number(row.adds) : NaN;
  if (breakdown && !Number.isNaN(rowAdds)) {
    return {
      derivation:      breakdown,
      totalAdd:        rowAdds,
    };
  }
  // Atomic base trick (no modifiers): its ADD breakdown lives in the atomic
  // flag-decomposition registry rather than a curator formula, so the unified
  // notation card can still render an ADD line for it.
  if (isAtomic) {
    const atomic = ATOMIC_FLAG_DECOMPOSITIONS.get(slug);
    if (atomic) {
      const total = Number(atomic.decomposition.match(/=\s*(\d+)\s*ADD/)?.[1] ?? 0);
      return {
        derivation:      stripDerivationAddTerminator(atomic.decomposition),
        totalAdd:        total,
      };
    }
  }
  // A compound whose difficulty is derivable from its modifier links but which
  // no curator has hand-published. Most of the dictionary sits here, and the
  // breakdown is pedagogy at trick level, so it renders from the same
  // sum-verified derivation the browse rows use rather than being omitted.
  if (modifierLinkDerivation) {
    const { totalAdd, baseDisplayName, baseAdds, links } = modifierLinkDerivation;
    const derived = deriveModifierLinkFormula(totalAdd, baseDisplayName, baseAdds, links);
    if (derived) {
      return {
        derivation:      derived,
        totalAdd,
      };
    }
  }
  return null;
}

// ── First-class trick cohort ─────────────────────────────────────────────
//
// First-class status is curator-governed via two explicit tiers. A trick
// renders as first-class when it appears in either tier; the renderer uses
// `isFirstClass(slug)` to check membership and `getFirstClassTier(slug)`
// to differentiate visual/test-level behavior.
//
// Semantic interpretation: "first-class" means FOUNDATIONAL +
// PUBLICATION-QUALITY, NOT "elite" or "high-ADD". A trick earns the
// secondary JOB/ADD strip when (a) its canonical structure is
// curator-locked, (b) its display + slug are stable, and (c) the trick
// plays a foundational pedagogical role — the 12 core atoms, the
// foundational 1-ADD surface vocabulary (anatomical surface stalls,
// unusual-surface kicks, folk-name surfaces), the operator-first
// 1-ADD primitives (flying-family), and curator-handpicked compound
// showcases. The semantic is the explicit foundational-band reading
// (widened from an implicit "elite-only" reading).
//
// Promotion criteria (apply to BOTH tiers):
//   - passes assertFirstClassConvergence (derivation == computed ==
//     official ADD, no doctrine blocker, notation populated)
//   - stable canonical slug + display name
//   - foundational role OR publication-quality role — an atom of the
//     movement vocabulary, a foundational primitive that introduces a
//     learning dimension (surface family, unusual-surface ADD bucket,
//     flying-operator decomposition, sui-generis self-token notation,
//     …), OR a compound that adds an educational dimension not already
//     covered (operator, family, folk-name equivalence, multi-operator
//     chain)
//   - not in DOCTRINE_BLOCKED_SLUGS
//
// Tier criteria:
//   Tier 1 — JOB + ADD both curator-locked. Atoms with
//     ATOMIC_FLAG_DECOMPOSITIONS entries (providing operationalChain +
//     decomposition strings), or compounds with both curator-authored
//     operational_notation AND a curator formula (add_derivation).
//     Cards render at full osis-grade parity (both first-class rows
//     populated, no incomplete-state line).
//   Tier 2 — ADD curator-locked; Job notation genuinely absent upstream.
//     Rows with a curator formula whose operational_notation
//     column is empty. Cards render the ADD breakdown plus the honest
//     "JOB: notation pending" incomplete-state line.
//
// To promote a slug: verify the criteria above, add to the appropriate
// tier with an inline comment naming the foundational or educational
// dimension it adds. To demote: remove the entry; the renderer falls
// back to standard dictionary-card rendering automatically.
const FIRST_CLASS_TIER_1: ReadonlySet<string> = new Set([
  // 11 atom singletons — full curator data via ATOMIC_FLAG_DECOMPOSITIONS.
  // Orbit deliberately excluded: its base_trick is empty in the DB
  // (it's a foundational move but the convergence rule treats it as
  // compound). Promote in a future slice when the classification is
  // reconciled.
  'osis',                // golden reference; double-pass rotational dex
  'toe_stall',           // foundational stall — surface anchor
  'clipper_stall',       // inside-shoe stall; clipper family root
  'mirage',              // mirage family root; cross-body rotational dex
  'whirl',               // whirl family root; rotational dex
  'butterfly',           // butterfly family root; rotational dex on a different beat
  'swirl',               // reverse-rotation dex atom
  'legover',             // legover family root; dex over supporting leg
  'pickup',              // pickup family root; dex catching from below
  'illusion',            // dex with mid-flight rotation; mirror of mirage
  'around_the_world',    // orbit-class atom (ATW)
  // Compound with full curator data (op-notation + resolved formula).
  'pendulum',            // swing-class compound; only first-class compound at full parity
  // ── Foundational 1-ADD surface vocabulary (atomic; passes convergence;
  //    widens "first-class" from "elite" →
  //    "foundational + publication-quality"). Each entry introduces a
  //    distinct learning dimension. JOB sourced from curator DB
  //    op-notation; ADD from ATOMIC_FLAG_DECOMPOSITIONS below.
  'inside_stall',        // anatomical surface stall (inside-of-foot); base for clipper family
  'outside_stall',       // anatomical surface stall (outside-of-foot)
  'head_stall',          // upper-body unusual-surface catch (head)
  'forehead_stall',      // upper-body unusual-surface catch (forehead)
  'neck_stall',          // upper-body unusual-surface catch (neck)
  'knee_stall',          // anatomical surface stall (knee)
  'shoulder_stall',      // upper-body unusual-surface catch (shoulder)
  'sole_kick',           // unusual-surface kick; introduces the unusual-surface ADD bucket
  'cloud_kick',          // unusual-surface kick (cloud = back of calf/shin); same bucket as sole-kick + cloud-stall exception
  'peak_stall',          // folk-name surface stall (peak = rim of ballcap); universal stall=1 applies to folk surfaces
  // ── Foundational 1-ADD flying-operator primitives. Introduce the
  //    operator-first chain decomposition at the 1-ADD level.
  //    flying(1) = 1 ADD; the operator owns the ADD slot, the surface
  //    is the terminal. See [[feedback_flying_operator_and_folk_surfaces]].
  'flying_inside',       // flying-operator primitive; chain 'flying > inside'
  'flying_outside',      // flying-operator primitive; chain 'flying > outside'
  'double_knee',         // sui-generis self-token JOB ('double knee'); flying-derived ADD
  // ── Foundational 2-ADD primitives (pedagogical ADD-bucket
  //    normalization). Extend the foundational band
  //    upward; each exposes a core ADD bucket explicitly.
  'cloud_stall',         // 2-ADD unusual-surface stall; teaches the unusual-surface(shin) + stall buckets
  'heel_stall',          // 2-ADD unusual-surface stall (heel); the heel is an unusual surface, so delay + UNS
  'dragonfly_kick',      // 2-ADD flying primitive with dex; teaches bod + dex buckets
  'flying_clipper',      // 2-ADD flying primitive with xbody; teaches bod + xbody buckets
  // ── knee-clipper: folk name, not a literal clipper-surface stall;
  //    it reads as a flying knee kick (a jump-kick contacting the bag
  //    cross-body with the knee): bod + xbody = 2 ADD. The knee-surface
  //    sibling of flying-clipper (inside) and toe-clipper (toe).
  'knee_clipper',        // 2-ADD flying knee kick (the knee-surface flying clipper)
  // ── guay: 2-ADD pickup-pattern dex primitive ending in inside-stall
  //    (sibling structure to pickup / legover / illusion / mirage).
  //    Released from DOCTRINE_BLOCKED_SLUGS curator_hold.
  'guay',                // 2-ADD dex + stall primitive; inside-stall terminus variant of pickup
]);

const FIRST_CLASS_TIER_2: ReadonlySet<string> = new Set([
  // Compounds with curator-published ADD derivation but no curator
  // operational notation. Card renders the ADD breakdown + honest
  // "JOB: notation pending" incomplete-state line. Cohort selected for
  // distinct educational dimensions; no redundant siblings.
  'paradox_mirage',          // paradox operator on mirage
  'symposium_mirage',        // symposium operator on mirage
  'atomic_butterfly',        // atomic operator on rotational base
  'ripwalk',                 // folk-name resolution (≡ stepping butterfly)
  'ducking_butterfly',       // ducking operator on rotational base
  'spinning_butterfly',      // spinning operator on rotational base
  'stepping_osis',           // stepping operator on osis (set-modifier showcase)
  'eggbeater',               // folk-name resolution (≡ atomic legover)
  'paradox_symposium_whirl', // multi-operator chain showcase
  // FootbagMoves single-source 8-ADD torque compounds. Sibling-composed
  // notation (not curator-confirmed); promoted under the arithmetic-closes
  // policy with honest single-source provenance.
  'surging_ducking_paradox_torque', // surging + ducking + paradox on torque(4) = 8
  'big_apple_sauce',                 // spinning + paradox + miraging + symposium on torque(4) = 8; FM lists 9
  // FootbagMoves single-source 7-ADD ready-now batch (same provenance posture).
  'margaritaville',                  // surging + paradox on blender(4) = 7
  'swirlwind',                       // spinning + paradox + symposium + whirling on swirl(3) = 7
  'genuphobia',                      // fairy + spyro + symposium on torque(4) = 7
  'redwetter',                       // shooting on eggbeater(3) = 6; FM lists 7
  'big_papa_smurf',                  // surfing on blender(4) = 7 (clean, no divergence)
  'liquifier',                       // splicing on blender(4) = 6; FM lists 7
  // FootbagMoves railing cohort, published at structural value with the
  // FM-7 over-count recorded as a railing-cohort divergence (railing = rooted + sailing = 2).
  'dorshanatrix',                    // railing + symposium on mirage(2) = 5; FM lists 7
  'flying_fish',                     // railing + ducking on mirage(2) = 5; FM lists 7
  'rail_warrior',                    // railing + ducking on butterfly(3) = 6; FM lists 7
  'floatation',                      // floating(3 = quantum+symposium+quantum) + butterfly(3) = 6; FM lists 7
  'warp',                            // warping(3 = two-dex set, 2nd dex symposium) + mirage(2) = 5; FM lists 7
  // Stepping + base batch (leading-[DEX] chassis; stepping=+1; all bases canonical).
  'stepping_mirage',
  'stepping_blender',
  'stepping_reaper',
  'stepping_rev_whirl',
  'stepping_paradox_torque',
  'stepping_diving_mirage',
  'stepping_diving_butterfly',
  'stepping_ducking_drifter',
  'stepping_ducking_symposium_eggbeater',
  // Spinning + base batch (back-spin chassis; spinning=+1; all bases canonical).
  'spinning_eggbeater',
  'spinning_rev_whirl',
  'spinning_tomahawk',
  'spinning_symposium_torque',
  'spinning_whirling_swirl',
  'spinning_ducking_drifter',
  'spinning_diving_symposium_whirl',
  'spinning_ducking_symposium_whirl',
  'spinning_ducking_superfly',
  'spinning_symposium_flux',
  'spinning_symposium_whirling_swirl',
  'spinning_miraging_symposium_torque',
  // Diving + base batch (DIVE [BOD] chassis; diving=+1; all bases canonical).
  'diving_mirage',
  'diving_illusion',
  'diving_legover',
  'diving_pickup',
  'diving_butterfly',
  'diving_whirl',
  'diving_drifter',
  'diving_osis',
  'diving_swirl',
  'diving_eclipse',
  'diving_smudge',
  'diving_symposium_mirage',
  // Fairy + base batch (TOE > SAME OUT [DEX] entry set; fairy=+1; all bases canonical).
  'fairy_butterfly',
  'fairy_drifter',
  'fairy_gyro_drifter',
  'fairy_gyro_torque',
  'fairy_illusion',
  'fairy_merkon',
  'fairy_rev_whirl',
  'fairy_ripstein',
  'fairy_spinning_ducking_osis',
  'fairy_swirling_swirl',
  'fairy_whirl',
  // Furious-set + base batch (two-dex +2 chassis; furious=+2; historical name barraging; all bases canonical).
  'barraging_barfly',
  'jani_walker',
  'flurry',
  'furious_illusion',
  'furious_mirage',
  'furious_pickup',
  'genesis',
  // Symposium + base batch (no-plant first-dex chassis; symposium=+1; all bases canonical).
  'symposium_atomic_butterfly',
  'symposium_blur',
  'symposium_bubba',
  'symposium_mobius',
  'symposium_swirl',
  'symposium_tomahawk',
  'symposium_whirling_swirl',
  'symposium_miraging_mirage',
  // Swirling + base batch (same-side out-dex prefix chassis; swirling=+1; all bases canonical).
  'swirling_butterfly',
  'swirling_mirage',
  'swirling_paradox_mirage',
  'swirling_swirl',
  'swirling_symposium_whirl',
  'swirling_whirl',
  'swirling_whirling_swirl',
  // Pixie + base batch (TOE > SAME IN [DEX] entry set; pixie=+1; all bases canonical; alias-scrubbed).
  'pixie_dolomite',
  'pixie_rev_whirl',
  'pixie_spinning_paradox_blender',
  'pixie_spinning_paradox_symposium_whirl',
  'pixie_spinning_paradox_whirl',
  'pixie_symposium_rev_whirl',
  'pixie_symposium_whirling_swirl',
  // Small remnants (tapping / miraging / paradox; each +1; all bases canonical).
  'tapping_legover',
  'miraging_symposium_butterfly',
  'miraging_symposium_whirl',
  'paradox_fusion',
  // Whirling-X (uptime-whirl operator; OP IN [DEX] prefix + leading-dex flip).
  'whirling_pickup',
  'whirling_whirl',
  'whirling_rake',
  // Blazing Butterfly: the blazing set (an uptime whirl) on butterfly.
  'blazing_butterfly',
  // Settled foundational operators on canonical bases.
  'stepping_guay',
  'diving_guay',
  'tapping_guay',
  'fairy_guay',
  'inspinning_guay',
  'pixie_guay',
  'pixie_clipper',
  'pixie_double_pickup',
  'darkwalk',
  'pixie_ducking_butterfly',
  'guillotine',
  'fairy_torque',
  'diving_clipper',
  'diving_toe_stall',
  'stepping_clipper',
  'gyro_clipper',
  'gyro_diving_butterfly',
  'symposium_whirling_mirage',
  'spinning_butterfly_kick',
  'furious_barfly_swirl',
  'ducking_symposium_reverse_whirl',
  'tapping_double_over_down',
  'gyro_diving_clipper',
  // ── Audit-derived promotions. Each fully
  //    converges with official ADD via mechanical modifier × base
  //    derivation; no composite-modifier expansion, no doctrine block.
  'atomic_torque',           // atomic(+1) + torque(4) = 5 ADD
  'ducking_mirage',          // ducking(+1) + mirage(2) = 3 ADD
  'paradox_drifter',         // paradox(+1) + drifter(3) = 4 ADD
  'spinning_pickup',         // spinning(+1) + pickup(2) = 3 ADD
  'tapping_whirl',           // tapping(+1) + whirl(3) = 4 ADD
  // ── Promotions: 19 slugs already carrying
  //    curator-published derivations (add_derivation)
  //    but never explicitly added to a tier set. Each row's derivation
  //    is settled; promotion is mechanical (set membership only).
  'atom_smasher',            // atomic(+1) + mirage(2) + symposium(+1) = 4 ADD (composite via base-mirage)
  'dimwalk',                 // stepping(+1) + butterfly(3) = 4 ADD
  'ducking_clipper',         // ducking(+1) + clipper-stall(2) = 3 ADD
  'ducking_osis',            // ducking(+1) + osis(3) = 4 ADD
  'ducking_whirl',           // ducking(+1) + whirl(3) = 4 ADD
  'fog',                     // stepping(+1) + paradox(+1) + dlo(3) = 5 ADD
  'orbit',                   // orbit-class atom
  'paradox_blender',         // paradox(+1) + blender(4) = 5 ADD
  'paradox_torque',          // paradox(+1) + torque(4) = 5 ADD
  'rake',                    // 2-ADD primitive
  // 'rev-up' excluded from FIRST_CLASS_TIER_2: structurally
  // distinct from rev-whirl (per curator clarification) but no
  // structural decomposition authored; demoted via is_active=0 in
  // red_corrections.
  'rev_whirl',               // 3-ADD whirl-family primitive
  'smear',                   // pixie(+1) + mirage(2) = 3 ADD
  'spinning_clipper',        // spinning(+1) + clipper-stall(2) = 3 ADD
  'spinning_osis',           // spinning(+1) + osis(3) = 4 ADD
  'spinning_torque',         // spinning(+1) + torque(4) = 5 ADD
  'stepping_whirl',          // stepping(+1) + whirl(3) = 4 ADD
  'symposium_whirl',         // symposium(+1) + whirl(3) = 4 ADD
  'whirling_swirl',          // whirling(+1) + swirl(3) = 4 ADD
  // ── Promotions: 28 slugs covering the remaining
  //    audit-validated promotion candidates. 6 via ATAM bracket-flag
  //    decomposition (squeeze through furious-osis); 22 via parser-
  //    derived modifier × base (or composite for witchdoctor). The
  //    promotion-candidate pool is closed for
  //    all rows except composite-modifier compounds (blurry-* / haze /
  //    food-processor / mantis / nova) and the missing-notation /
  //    doctrine-blocked / folk-name primitive backlog.
  // ATAM bracket-flag (6):
  'squeeze',                 // UNS(1) + stall(1) = 2 ADD
  'barrage',                 // dex(1) + dex(1) + stall(1) = 3 ADD
  'barfly',                  // dex(1) + dex(1) + xbody(1) + stall(1) = 4 ADD
  'high_plains_drifter',     // dex(1) + dex(1) + xbody(1) + stall(1) = 4 ADD
  'paradon',                 // dex(1) + dex(1) + xbody(1) + stall(1) = 4 ADD
  'furious_osis',          // dex(1) + dex(1) + BOD(1) + xbody(1) + stall(1) = 5 ADD
  // Parser-derived modifier × base (21) + composite witchdoctor (1):
  'cross_body_sole_stall',   // xbody(+1) + sole-stall(2) = 3 ADD
  'legeater',                // quantum(+1) + pickup(2) = 3 ADD
  'paste',                   // pixie(+1) + pickup(2) = 3 ADD
  'reverse_drifter',         // [directional: rev] + drifter(3) = 3 ADD
  'scrambled_eggbeater',     // atomic(+1) + pickup(2) = 3 ADD
  'tap',                     // tapping(+1) + mirage(2) = 3 ADD
  'blur',                    // stepping(+1) + paradox(+1) + mirage(2) = 4 ADD
  'hatchet',                 // diving(+1) + whirl(3) = 4 ADD
  'paradox_whirl',           // paradox(+1) + whirl(3) = 4 ADD
  'pigbeater',               // pixie(+1) + eggbeater(3) = 4 ADD
  'spinning_whirl',          // spinning(+1) + whirl(3) = 4 ADD
  'tripwalk',                // quantum(+1) + butterfly(3) = 4 ADD
  'matador',                 // nuclear(+2) + butterfly(3) = 5 ADD
  'phoenix',                 // pixie(+1) + ducking(+1) + butterfly(3) = 5 ADD
  'spinal_tap',              // tapping(+1) + torque(4) = 5 ADD
  'spinning_symposium_whirl',// spinning(+1) + symposium(+1) + whirl(3) = 5 ADD
  'witchdoctor',             // atom-smasher(4) + symposium(+1) = 5 ADD (composite)
  'mind_bender',             // ducking(+1) + paradox(+1) + blender(4) = 6 ADD
  'mullet',                  // ducking(+1) + paradox(+1) + symposium(+1) + whirl(3) = 6 ADD
  'spender',                 // spinning(+1) + paradox(+1) + blender(4) = 6 ADD
  'gauntlet',                // stepping(+1) + ducking(+1) + paradox(+1) + torque(4) = 7 ADD
  'montage',                 // spinning(+1) + ducking(+1) + paradox(+1) + symposium(+1) + whirl(3) = 7 ADD
  // ── Mechanical notation back-fill promotions:
  //    18 ordinary modifier+base compounds + 1 foundational primitive
  //    (sole-stall via ATOMIC). All derive cleanly via standard
  //    modifier × base ADD math; no composite-modifier expansion.
  //    Notation is back-filled into the DB notation column.
  'flail',                   // symposium(+1) + illusion(2) = 3 ADD
  'magellan',                // pixie(+1) + legover(2) = 3 ADD
  'merkon',                  // spinning(+1) + legover(2) = 3 ADD
  'smudge',                  // pixie(+1) + illusion(2) = 3 ADD
  'assassin',                // pixie(+1) + ducking(+1) + mirage(2) = 4 ADD
  'haze',                    // stepping(+1) + dlo(3) = 4 ADD
  'mantis',                  // gyro(+1) + eggbeater(3) = 4 ADD
  'nova',                    // symposium(+1) + dlo(3) = 4 ADD
  'parkwalk',                // pixie(+1) + butterfly(3) = 4 ADD
  'royale',                  // paradox(+1) + reverse-drifter(3) = 4 ADD
  'smog',                    // pixie(+1) + dlo(3) = 4 ADD
  'smoke',                   // pixie(+1) + drifter(3) = 4 ADD
  'tapdown',                 // tapping(+1) + butterfly(3) = 4 ADD
  'tombstone',               // stepping(+1) + drifter(3) = 4 ADD
  'blurriest',               // blurry read flat (+1) + barfly(4) = 5 ADD; whether it carries a paradox is open
  'grave_digger',            // stepping(+1) + torque(4) = 5 ADD
  'tomahawk',                // ducking(+1) + paradox-whirl(4) = 5 ADD
  'big_apple',               // gyro(+1) + symposium(+1) + torque(4) = 6 ADD
  // Foundational 2-ADD primitive parallel to cloud-stall:
  'sole_stall',              // UNS(1) + stall(1) = 2 ADD via ATOMIC
  // ── DATW + DLO promoted from the productive-multiplicity
  //    exception list to FIRST_CLASS_TIER_2. Both have notation +
  //    operational_notation backfilled via red_corrections; base_trick
  //    set to self via correction so isAtomic gate fires; ATOMIC_FLAG_
  //    DECOMPOSITIONS entry carries the bracket-counted structural form.
  'double_around_the_world',
  'double_leg_over',
  //    moved from OBSERVATIONAL_TRICKS module into canonical via
  //    audit-validated derivations. 8 FB.org + 4 PassBack + 1 stepwise
  //    FB.org (paradox-blizzard depends on blizzard, both promoted
  //    same slice). Per feedback_observational_canonical_promotion_cleanup,
  //    each row's observational entry is removed in the same change-set.
  'blizzard',                // stepping(+1) + illusion(2) = 3 ADD (PB)
  'blaze',                   // whirling(+1) + mirage(2) = 3 ADD (PB)
  'bedwetter',               // stepping(+1) + eggbeater(3) = 4 ADD (PB)
  'sole_survivor',           // spinning(+1) + symposium(+1) + whirl(3) = 5 ADD (PB)
  'spinning_paradox_mirage', // spinning(+1) + paradox(+1) + mirage(2) = 4 ADD (FB.org)
  'spinning_paradox_illusion', // spinning(+1) + paradox(+1) + illusion(2) = 4 ADD (FB.org)
  'spinning_paradox_whirl',  // spinning(+1) + paradox(+1) + whirl(3) = 5 ADD (FB.org)
  'paradox_double_leg_over', // paradox(+1) + dlo(3) = 4 ADD (FB.org)
  'paradox_barrage',         // paradox(+1) + barrage(3) = 4 ADD (FB.org)
  'paradox_symposium_mirage', // paradox(+1) + symposium(+1) + mirage(2) = 4 ADD (FB.org)
  'paradox_high_plains_drifter', // paradox(+1) + HPD(4) = 5 ADD (FB.org)
  'stepping_ducking_paradox_blender', // stepping(+1) + ducking(+1) + paradox(+1) + blender(4) = 7 ADD (FB.org)
  'paradox_blizzard',        // paradox(+1) + blizzard(3) = 4 ADD (FB.org; stepwise via blizzard)
  // ── Tricks whose IFPA-derived ADD is 1 more than PassBack's figure;
  //    the IFPA-derived value is the one published.
  'blurrage',                // stepping(+1) + barrage(3) = 4 ADD (PassBack: 3)
  'predator',                // atomic(+1) + dlo(3) = 4 ADD (PassBack: 3)
  'schmoe',                  // stepping(+1) + legover(2) = 3 ADD (PassBack: 2)
  // ── Polish promotions: three ATW-family promoted
  //    rows + three held-stall leg-over family rows + butterfly-kick
  //    correction. Each has its operational notation populated;
  //    membership in FIRST_CLASS_TIER_2 surfaces the JOB+ADD browse-card
  //    row.
  'around_the_world_kick',       // around-the-world chain without the terminal (ss toe) stall = 1 ADD
  'triple_around_the_world',     // dex(3) + stall(1) = 4 ADD
  'double_around_the_world_heel', // dex(2) + unusual-surface(1) + heel-stall(1) = 4 ADD
  'hop_over',                    // inside-stall(1) + bod(1) = 2 ADD
  'walk_over',                   // inside-stall(1) + dex(1) = 2 ADD
  'wrap',                        // inside-stall(1) + dex(1) = 2 ADD
  'butterfly_kick',              // bod(1) + dex(1) = 2 ADD (corrected; was 3 ADD with extra [XBD])
  'eclipse',                     // bod(1) + stall(1) + dex(1) = 3 ADD (airborne hop-over topology; curator-supplied JOB)
  // ── Deferred-candidate promotions (pixie family + toe-blizzard alias):
  //    pixie-opposite-clipper / pixie-same-clipper = pixie(+1) + clipper-stall(2) = 3 ADD;
  //    toe-blizzard is an alias of quantum-illusion (not a new canonical row).
  'pixie_opposite_clipper',      // [DEX] + [XBD] + [DEL] = 3 ADD (sibling JOB from drifter / fairy-clipper)
  'pixie_same_clipper',          // [DEX] + [XBD] + [DEL] = 3 ADD (sibling JOB from drifter / fairy-clipper)
  // ── Inspinning family promotions (settled: inspinning = +1 modifier):
  'inspinning_butterfly',        // (front) SPIN [BOD] + butterfly base = 4 ADD (sibling JOB from spinning-butterfly)
  'inspinning_paradox_illusion', // (front) SPIN [BOD] + paradox-illusion base = 4 ADD (sibling JOB from spinning-paradox-illusion)
  'inspinning_paradox_mirage',   // (front) SPIN [BOD] + paradox-mirage base = 4 ADD (sibling JOB from spinning-paradox-mirage)
  // ── Down-family promotions (settled: down-pattern tricks are distinct):
  'double_over_down',            // [DEX] + [DEX] + [XBD] + [DEL] = 4 ADD (TOE-set chassis; FB.org-confirmed JOB)
  'down_double_down',            // [DEX] + [DEX] + [XBD] + [DEL] = 4 ADD (CLIP-set chassis; FB.org-confirmed JOB)
  'down_diver',                  // diving(+1) + double-over-down(4) = 5 ADD ([BOD] + 4 base tokens; FB.org-confirmed JOB)
  // ── Paradox-family promotions (settled +1 PDX modifier; FB.org-confirmed JOBs):
  'paradox_da_da_curve',         // paradox(+1) + dada-curve(4) = 5 ADD ([PDX] + 4 base tokens)
  'paradox_whirling_swirl',      // paradox(+1) + whirling-swirl(4) = 5 ADD ([PDX] + 4 base tokens)
  // ── Symposium-pixie promotion (symposium = +1 no-plant body modifier; sibling-derived JOB):
  'symposium_pixie',             // symposium(+1) + pixie(2) = 3 ADD ([BOD] + [DEX] + [DEL])
  // ── Ricochet promotion (cross-body sole/flapper terminator; FB.org-confirmed JOB):
  'ricochet',                    // [DEX] + [DEX] + [XBD] + [UNS] + [DEL] = 5 ADD (flapper-stall base)
  // ── Flurricane promotion (gyro(+1) + flurry(4); FB.org-confirmed JOB):
  'flurricane',                  // gyro(+1) + flurry(4) = 5 ADD ([BOD] + 3*[DEX] + [DEL])
  // ── Pixie-swirl promotion (pixie(+1) + swirl(3); FB.org-confirmed JOB):
  'pixie_swirl',                 // pixie(+1) + swirl(3) = 4 ADD ([DEX] + [DEX] + [XBD] + [DEL])
  // ── Down-family follow-ons + flux (FB.org-confirmed JOBs):
  'pixie_double_over_down',      // pixie(+1) + double-over-down(4) = 5 ADD
  'scorpions_tail',              // spinning(+1) + down-double-down(4) = 5 ADD (alias: Spinning Down Double-Down)
  'flux',                        // atomic(+1) + osis(3) = 4 ADD (alias: Atomic Osis)
  // ── Avalanche + spike-hammer (structural twins; 3-operator-stack compressions):
  'avalanche',                   // stepping(+1) + ducking(+1) + paradox-illusion(3) = 5 ADD (alias: Stepping Ducking Paradox Illusion)
  'spike_hammer',                // stepping(+1) + ducking(+1) + paradox-mirage(3) = 5 ADD (alias: Stepping Ducking Paradox Mirage)
  // ── Double-over-down-swirl (extends double-over-down chassis; FB.org-confirmed JOB):
  'double_over_down_swirl',      // [DEX] + [DEX] + [DEX] + [XBD] + [DEL] = 5 ADD (double-over-down + a third out dex into the clipper)
  // ── Quantum-symposium-mirage ('toe X → quantum X' retirement; FB.org-confirmed JOB):
  'quantum_symposium_mirage',    // quantum(+1) + symposium-mirage(3) = 4 ADD ([DEX] + [BOD] + [DEX] + [DEL]); folk-name alias "Backside Symposium Toe Blur"
]);

// Sui-generis primitives whose curator-locked JOB notation IS the
// canonical name itself (no decomposable set + terminator chain).
// double-knee is the founding member; pendulum mirrors the
// pattern conceptually but carries '[DEL] [DEX]' in DB op-notation so
// doesn't trigger the tautology guard. Slugs in this set are exempt
// from the shapeDictionaryTrickCard tautological-JOB filter so the
// self-token JOB renders honestly (e.g. "JOB: double knee") instead
// of falling through to the muted "JOB: notation pending" line.
export const SUI_GENERIS_SELF_TOKEN_SLUGS: ReadonlySet<string> = new Set([
  'double_knee',
]);

/** True when `slug` is in either first-class tier. */
export function isFirstClass(slug: string): boolean {
  return FIRST_CLASS_TIER_1.has(slug) || FIRST_CLASS_TIER_2.has(slug);
}

// Presentation-only family/branch-anchor predicate, used to hoist the notation
// block to the top of the trick-detail page. True for a public family-roster
// slug (resolveDisplayFamily maps a roster slug to itself) or a curator-named
// major-compound anchor. No data or doctrine semantics — display gating only.
const HERO_NOTATION_MAJOR_COMPOUND_ANCHORS: ReadonlySet<string> = new Set(['mobius']);

// Entries whose Execution notation is one illustrative pattern, not a required
// form: the bag-launch sets and the explicitly-compositional standalone tricks,
// which accept varied entry surfaces. For these the Execution heading reads
// "Example execution" with a clarifying caption. Concrete bases (squeeze,
// pendulum, rake) and ordinary compounds carry a canonical execution and keep
// the default "Execution notation" heading.
const EXAMPLE_EXECUTION_SLUGS: ReadonlySet<string> = new Set([
  'pixie', 'fairy', 'atomic',   // bag-launch sets
  'barrage', 'terrage',         // standalone tricks also used compositionally
]);
function isFamilyDisplayAnchor(slug: string): boolean {
  return resolveDisplayFamily(slug) === slug || HERO_NOTATION_MAJOR_COMPOUND_ANCHORS.has(slug);
}

/** Returns the first-class tier for `slug`, or null when not first-class. */
export function getFirstClassTier(slug: string): 'tier-1' | 'tier-2' | null {
  if (FIRST_CLASS_TIER_1.has(slug)) return 'tier-1';
  if (FIRST_CLASS_TIER_2.has(slug)) return 'tier-2';
  return null;
}

// Workbook governance status snapshot — slugs the workbook flags as
// doctrine-blocked (wave2_blocked, add_disagreement, derived_add_mismatch,
// curator_hold). The full registry lives in
// legacy_data/scripts/build_trick_reconciliation_workbook.py; this TS
// snapshot is consumed by the convergence checker for the H7 disqualifying
// gate. Update when workbook status changes for any of these slugs.
// Each entry is an active trick slug, in the dictionary's underscore form, so
// the gate can actually match it.
export const DOCTRINE_BLOCKED_SLUGS: ReadonlySet<string> = new Set([
  // derived_add_mismatch
  // furious-osis excluded: ruled a two-dex set
  // (modifier weight 1 → 2); 3+2=5 now converges.
  // witchdoctor excluded: ruling
  // (atomic-mirage(4) + symposium(+1) = 5) now mechanically supported
  // via COMPOSITE_DERIVATIONS map + deriveComputedAddFromComposite.
  // nemesis excluded: furious is a two-dex set (+2), so barfly(4) +
  // furious(+2) = 6 now converges.
  'sumo',
  // wave2_blocked
  'bullwhip', 'terrage',
  // add_disagreement (open; not doctrine-locked)
  'fury', 'surging',
  // curator_hold
  // guay released: curator resolved as pickup-pattern dex
  // primitive with inside-stall terminus; promoted to first-class.
  // reaper and refraction released: footbag.org's notation for each now
  // answers the question the workbook hold recorded (reaper's dex directions,
  // refraction's decomposition).
  // jani_walker released: the rules expert ruled its movement a Furious
  // Butterfly, and the Furious Butterfly row folded into it.
]);

// Curator-published flag-component decompositions for atomic singletons.
// Each atom's ADD value derives from the count of ATAM bracket-flags in
// its operational notation (Add-Categories doctrine: every [BOD] / [DEX]
// / [XBD] / [DEL] / [UNS] flag = 1 ADD).
//
// Each entry's chain matches the move's operational notation in the
// dictionary. The map stays explicit rather than computed, to keep the
// convergence rule's gate self-documenting.
//
// Orbit deliberately excluded: a foundational move but
// base_trick is empty in the DB; convergence rule (isAtomic check)
// treats it as compound. Future slice should reconcile.
interface AtomicFlagDecomposition {
  decomposition:    string;  // e.g. 'spin(1) + xbod(1) + stall(1) = 3 ADD'
  totalAdd:         number;
  /** Optional curator-authored operational chain in a movement-language
   *  form (lower-case, parenthesized timing, square-bracketed surface
   *  tokens). Distinct from operational_notation column which uses
   *  shouty ATAM form. Surfaced as the strip's Operational row. */
  operationalChain?: string;
}
const ATOMIC_FLAG_DECOMPOSITIONS: ReadonlyMap<string, AtomicFlagDecomposition> = new Map([
  ['toe_stall', {
    decomposition:    'stall(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: 'SET > SAME TOE [DEL]',
  }],
  ['clipper_stall', {
    decomposition:    'xbody(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'SET > OP CLIP [XBD] [DEL]',
  }],
  ['mirage', {
    decomposition:    'dex(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'SET > OP IN [DEX] > OP TOE [DEL]',
  }],
  ['legover', {
    decomposition:    'dex(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'SET > OP OUT [DEX] > SAME TOE [DEL]',
  }],
  ['pickup', {
    decomposition:    'dex(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'SET > OP IN [DEX] > SAME TOE [DEL]',
  }],
  ['illusion', {
    decomposition:    'dex(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'SET > OP OUT [DEX] > OP TOE [DEL]',
  }],
  ['whirl', {
    decomposition:    'xbody(1) + dex(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'SET > OP IN [DEX] > OP CLIP [XBD] [DEL]',
  }],
  ['butterfly', {
    decomposition:    'dex(1) + xbody(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'SET > OP OUT [DEX] > OP CLIP [XBD] [DEL]',
  }],
  ['swirl', {
    decomposition:    'xbody(1) + dex(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'SET > SAME OUT [DEX] > SAME CLIP [XBD] [DEL]',
  }],
  ['osis', {
    decomposition:    'spin(1) + xbod(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'SET > (back or front) SPIN [BOD] > SAME/OP CLIP [XBD] [DEL]',
  }],
  ['around_the_world', {
    // Pedagogical normalization: foundational tricks teach the
    // core ADD buckets directly. Prior 'full-orbit dex(1)' was
    // unnecessarily specialized for a foundational entry; ATW is now read
    // as plain dex + stall, matching the bucket vocabulary used by other
    // foundational primitives.
    decomposition:    'dex(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'TOE > SAME IN [DEX] > SAME TOE [DEL]',
  }],
  // ── Foundational 1-ADD surface vocabulary (added with the
  //    foundational-band first-class widening). Anatomical surface stalls
  //    + unusual-surface kicks + folk-name surfaces. ADD via the universal
  //    stall=1 rule for stalls; via the unusual-surface bucket for the two
  //    kicks. operationalChain mirrors the DB op-notation; ChainSource
  //    falls back to atomic when DB is somehow stripped.
  ['heel_stall', {
    decomposition:    'stall(1) + unusual-surface(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'SET > SAME HEEL [UNS] [DEL]',
  }],
  ['inside_stall', {
    decomposition:    'stall(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > inside',
  }],
  ['outside_stall', {
    decomposition:    'stall(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > outside',
  }],
  ['head_stall', {
    decomposition:    'UNS(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > head',
  }],
  ['forehead_stall', {
    decomposition:    'UNS(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > forehead',
  }],
  ['neck_stall', {
    decomposition:    'UNS(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > neck',
  }],
  ['knee_stall', {
    decomposition:    'stall(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > knee',
  }],
  ['shoulder_stall', {
    decomposition:    'UNS(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > shoulder',
  }],
  ['sole_kick', {
    decomposition:    'UNS(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > sole kick',
  }],
  ['cloud_kick', {
    decomposition:    'UNS(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > cloud kick',
  }],
  ['peak_stall', {
    decomposition:    'stall(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: '[set] > peak',
  }],
  // ── Foundational 1-ADD flying-operator primitives. Operator-first
  //    chain form; flying owns the JOB operator slot. ADD bucket is BOD
  //    (curator: in ADD accounting, flying-operator primitives
  //    count under the body/BOD bucket; the movement-language operator
  //    "flying" still names the JOB chain). double-knee is sui-generis
  //    self-token (no [set] > prefix; exempt from the tautological-JOB
  //    guard via SUI_GENERIS_SELF_TOKEN_SLUGS).
  ['flying_inside', {
    decomposition:    'BOD(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: 'flying > inside',
  }],
  ['flying_outside', {
    decomposition:    'BOD(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: 'flying > outside',
  }],
  ['double_knee', {
    decomposition:    'BOD(1) = 1 ADD',
    totalAdd:         1,
    operationalChain: 'double knee',
  }],
  // ── Foundational 2-ADD primitives (pedagogical ADD-bucket
  //    normalization). Each exposes a core ADD bucket
  //    in a foundational, publication-quality entry. cloud-stall teaches
  //    the unusual-surface bucket pedagogically (parallel to sole-kick /
  //    cloud-kick); dragonfly-kick + flying-clipper extend the flying-
  //    operator pattern to the 2-ADD layer with explicit second buckets
  //    (dex, xbody). flying-clipper's base_trick='clipper' (not self) so
  //    the convergence-rule isAtomic gate doesn't fire; the card path
  //    looks up by slug and renders correctly regardless.
  ['cloud_stall', {
    decomposition:    'UNS(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: '[set] > cloud',
  }],
  ['dragonfly_kick', {
    decomposition:    'BOD(1) + dex(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'flying > dragonfly',
  }],
  ['flying_clipper', {
    decomposition:    'BOD(1) + xbody(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: 'flying > clipper',
  }],
  // ── knee-clipper: curator clarification — folk name, not a
  //    literal clipper-surface stall. Reads as a flying dexterity knee
  //    kick: BOD(1) + xbody(1) = 2 ADD. JOB chain kept as the DB
  //    op_notation '[set] > knee-clipper' for now; the flying-family
  //    operator-first form ('flying > knee-clipper') would be a
  //    follow-up alignment.
  ['knee_clipper', {
    decomposition:    'BOD(1) + xbody(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: '[set] > knee-clipper',
  }],
  // ── guay: pickup-pattern dex primitive ending in inside-stall.
  //    Curator resolution (released from DOCTRINE_BLOCKED curator_hold).
  ['guay', {
    decomposition:    'dex(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: '[set] > leggy in dex > ss inside',
  }],
  // ── rake: swing primitive (scoop then toe-stall); the reverse of
  //    pendulum (pendulum is toe-then-swing). Swing element counts an
  //    ADD unbracketed, as with pendulum.
  ['rake', {
    decomposition:    'swing(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: '[set] > swing toe',
  }],
  // ── ATAM bracket-flag derivations. Each
  //    decomposition translates the operational_notation's ATAM
  //    bracket flags ([BOD] [DEX] [XBD] [DEL] [UNS] [PDX]) into the
  //    foundational bucket vocabulary. operationalChain mirrors the
  //    curator-authored DB op_notation. base_trick varies; the card-
  //    render path uses slug-keyed lookup so the strip renders
  //    correctly regardless of the isAtomic convergence gate.
  ['squeeze', {
    decomposition:    'UNS(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: '[UNS] [DEL]',
  }],
  ['barrage', {
    decomposition:    'dex(1) + dex(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'CLIP > SAME IN [DEX] > SAME IN [DEX] > OP TOE [DEL]',
  }],
  ['barfly', {
    decomposition:    'dex(1) + dex(1) + xbody(1) + stall(1) = 4 ADD',
    totalAdd:         4,
    operationalChain: 'CLIP >> SAME OUT [DEX] > SAME OUT [DEX] > OP CLIP [DEL] [XBD]',
  }],
  ['high_plains_drifter', {
    decomposition:    'dex(1) + dex(1) + xbody(1) + stall(1) = 4 ADD',
    totalAdd:         4,
    operationalChain: 'CLIP > SAME IN [DEX] > SAME IN [DEX] > SAME CLIP [XBD] [DEL]',
  }],
  ['paradon', {
    decomposition:    'dex(1) + dex(1) + xbody(1) + stall(1) = 4 ADD',
    totalAdd:         4,
    operationalChain: 'TOE > OP OUT [DEX] > SAME OUT [DEX] > OP CLIP [XBD] [DEL]',
  }],
  ['furious_osis', {
    decomposition:    'dex(1) + dex(1) + BOD(1) + xbody(1) + stall(1) = 5 ADD',
    totalAdd:         5,
    operationalChain: 'CLIP > OP IN [DEX] > SAME IN [DEX] > (back) SPIN [BOD] > OP CLIP [XBD] [DEL]',
  }],
  // ── Sole-stall foundational primitive.
  //    Parallel to cloud-stall (which was promoted with curator-locked
  //    decomposition in the foundational-band slice). sole-stall is the
  //    sole-of-foot stall — counts under the unusual-surface bucket.
  ['sole_stall', {
    decomposition:    'UNS(1) + stall(1) = 2 ADD',
    totalAdd:         2,
    operationalChain: '[set] > sole',
  }],

  // ── DATW + DLO + rev-whirl first-class promotion via the
  //    ATOMIC_FLAG path. Each row sets base_trick = self (via
  //    red_corrections) so the convergence-rule isAtomic gate fires;
  //    decomposition is the bracket-counted structural form;
  //    operationalChain is the canonical footbag.org notation.
  ['double_around_the_world', {
    decomposition:    'dex(1) + dex(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'TOE > SAME IN [DEX] > SAME IN [DEX] > SAME TOE [DEL]',
  }],
  ['double_leg_over', {
    decomposition:    'dex(1) + dex(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'SET > OP IN [DEX] > OP OUT [DEX] > SAME TOE [DEL]',
  }],
  ['rev_whirl', {
    decomposition:    'xbody(1) + dex(1) + stall(1) = 3 ADD',
    totalAdd:         3,
    operationalChain: 'CLIP > OP OUT [DEX] > OP CLIP [XBD] [DEL]',
  }],
]);

// Curator-published composite-derivation map. Some compounds read most
// honestly as a curator-canonical composite-trick PLUS additional
// modifiers, rather than as a flat base + N modifiers. Example:
// witchdoctor (5 ADD) reads as atom-smasher(4) + symposium(+1) per the
// Per ruling ("Atomic Mirage already 4; witchdoctor = atomic
// mirage + symposium = 5"), NOT as flat atomic(+1) + symposium(+1) +
// mirage(2) which would arithmetically reach only 4.
//
// The map is the SOURCE OF TRUTH for which slugs use composite math.
// The convergence rule prefers the composite reading when an entry
// exists for `slug`; otherwise it falls back to flat deriveComputedAdd.
// Add a new entry when the curator publishes a composite reading.
// Remove an entry when the composite is retracted.
interface CompositeDerivation {
  /** Slug of the curator-canonical composite-base trick whose ADD
   *  carries through (e.g. 'atom_smasher' for witchdoctor). */
  compositeBaseSlug: string;
  /** ADD of the composite-base trick (curator-locked; redundant with
   *  freestyle_tricks.adds but stated here so the rule does not need
   *  to dereference DB rows). */
  compositeBaseAdd:  number;
  /** Modifier slugs applied ON TOP of the composite base, in declared
   *  order. Weights resolved against the modifier table at rule-time
   *  (rotational vs non-rotational chosen by the dictRow's base_trick). */
  additionalModifiers: readonly string[];
  /** Total ADD as the curator publishes it. Must equal
   *  `compositeBaseAdd + sum(modifier weights)` at rule-time and the
   *  freestyle_tricks.adds value. Belt-and-suspenders verification
   *  against curator transcription errors. */
  totalAdd:          number;
  /** Human-readable derivation string for diagnostics. */
  derivation:        string;
}
const COMPOSITE_DERIVATIONS: ReadonlyMap<string, CompositeDerivation> = new Map([
  ['witchdoctor', {
    compositeBaseSlug:   'atom_smasher',
    compositeBaseAdd:    4,
    additionalModifiers: ['symposium'],
    totalAdd:            5,
    derivation:          'atom-smasher(4) + symposium(+1) = 5 ADD',
  }],
]);

export type FirstClassStatus =
  | 'first-class'
  | 'convergence-ready'
  | 'governance-blocked'
  | 'coverage-pending';

export interface FirstClassConvergenceResult {
  status:     FirstClassStatus;
  diagnostic: string;
}

/**
 * Mechanical ADD-math derivation for the first-class convergence check.
 * Pure function; deterministic; reads only the provided rows. Returns
 * null when derivation is impossible (missing base, missing modifier-
 * table row, non-numeric ADD).
 *
 * This derivation handles atomic tricks and simple +1 stacks. Composite-
 * modifier expansion (blurry = stepping + paradox; see workbook's
 * MODIFIER_COMPOSITIONS) is NOT applied at the TS layer — slugs whose
 * official ADD depends on composite-modifier expansion remain
 * non-first-class until their resolved-formula entry is published.
 */
function deriveComputedAdd(
  baseTrick: string | null,
  baseAdd: number | null,
  modifierSlugs: readonly string[],
  modifierTable: Map<string, { add_bonus: number; add_bonus_rotational: number }>,
): number | null {
  // Non-finite covers NaN from a non-numeric adds column: the documented
  // "non-numeric ADD" impossible-derivation case, not an arithmetic input.
  if (baseAdd === null || !Number.isFinite(baseAdd)) return null;
  let total = baseAdd;
  for (const slug of modifierSlugs) {
    const row = modifierTable.get(slug);
    if (!row) return null;
    total += row.add_bonus;
  }
  return total;
}

/**
 * Composite-base ADD derivation for slugs whose curator-canonical
 * reading is `compositeBase + additionalModifiers` rather than flat
 * `base + modifiers`. Used by assertFirstClassConvergence when a slug
 * appears in COMPOSITE_DERIVATIONS. Pure function; deterministic;
 * returns null when a modifier slug is missing from the table.
 */
function deriveComputedAddFromComposite(
  composite: CompositeDerivation,
  modifierTable: Map<string, { add_bonus: number; add_bonus_rotational: number }>,
): number | null {
  let total = composite.compositeBaseAdd;
  for (const slug of composite.additionalModifiers) {
    const row = modifierTable.get(slug);
    if (!row) return null;
    total += row.add_bonus;
  }
  return total;
}

/**
 * Apply the First-Class ADD Convergence Rule (H1-H8) to a candidate
 * slug. Returns the convergence status + a one-line diagnostic. The
 * returned `status` is consumed by the service to gate the isFirstClass field.
 *
 * Rule summary: resolved = notation-complete + accounting-converged +
 * doctrine-clean. The three-way arithmetic equality (executable
 * derivation == computed == official ADD) is the strict gate.
 */
export function assertFirstClassConvergence(
  slug: string,
  dictRow: { canonical_name?: string; adds?: string | number | null;
             notation?: string | null; base_trick?: string | null;
             operational_notation?: string | null;
             add_derivation?: string | null } | null,
  modifierSlugs: readonly string[],
  modifierTable: Map<string, { add_bonus: number; add_bonus_rotational: number }>,
  baseAdd: number | null,
): FirstClassConvergenceResult {
  // H1: canonical row exists
  if (!dictRow) {
    return { status: 'governance-blocked', diagnostic: 'no canonical row' };
  }
  // H7: doctrine-clean
  if (DOCTRINE_BLOCKED_SLUGS.has(slug)) {
    return { status: 'governance-blocked', diagnostic: 'workbook doctrine blocker' };
  }
  // H2: compact notation populated
  if (!dictRow.notation || !dictRow.notation.trim()) {
    return { status: 'coverage-pending', diagnostic: 'compact notation absent' };
  }
  // H3: official ADD populated
  const officialAddStr = dictRow.adds;
  const officialAdd =
    typeof officialAddStr === 'number' ? officialAddStr :
    typeof officialAddStr === 'string' && officialAddStr.trim() !== '' ? Number(officialAddStr) :
    null;
  if (officialAdd === null || Number.isNaN(officialAdd)) {
    return { status: 'coverage-pending', diagnostic: 'official ADD absent' };
  }
  // H4: executable derivation exists — composite reading (curator-
  // published composite-base + modifiers) OR published compound formula
  // OR atomic flag-component decomposition. Composite takes precedence
  // for slugs in COMPOSITE_DERIVATIONS because the composite reading
  // is the curator-canonical interpretation (e.g. witchdoctor reads as
  // atom-smasher + symposium, not as flat atomic + symposium + mirage).
  const composite = COMPOSITE_DERIVATIONS.get(slug);
  // A published formula's total is the row's own adds, so it always agrees with
  // the official ADD; only its presence decides H4.
  const publishedFormula = !!dictRow.add_derivation?.trim();
  const isAtomic = dictRow.base_trick === slug && modifierSlugs.length === 0;
  const atomicDecomp = isAtomic ? ATOMIC_FLAG_DECOMPOSITIONS.get(slug) : undefined;
  if (!composite && !publishedFormula && !atomicDecomp) {
    return {
      status: 'convergence-ready',
      diagnostic: isAtomic
        ? 'no atomic flag-decomposition published; awaiting curator entry'
        : 'no published derivation; awaiting promotion',
    };
  }
  // H5 + H6: three-way convergence (executable derivation == computed == official)
  let computed: number | null;
  if (composite) {
    computed = deriveComputedAddFromComposite(composite, modifierTable);
  } else if (isAtomic) {
    computed = officialAdd;
  } else {
    computed = deriveComputedAdd(dictRow.base_trick ?? null, baseAdd, modifierSlugs, modifierTable);
  }
  if (computed === null) {
    return { status: 'coverage-pending', diagnostic: 'computed ADD not derivable' };
  }
  if (computed !== officialAdd) {
    return { status: 'governance-blocked', diagnostic: `computed ${computed} != official ${officialAdd}` };
  }
  if (composite && composite.totalAdd !== officialAdd) {
    return { status: 'governance-blocked', diagnostic: `composite-derivation total ${composite.totalAdd} != official ${officialAdd}` };
  }
  if (atomicDecomp && atomicDecomp.totalAdd !== officialAdd) {
    return { status: 'governance-blocked', diagnostic: `atomic decomp total ${atomicDecomp.totalAdd} != official ${officialAdd}` };
  }
  return { status: 'first-class', diagnostic: 'convergence-rule passed' };
}

/**
 * Extract modifier word(s) from a compound canonical name by removing base trick words.
 * Returns an array of modifier slugs (one per applied modifier word).
 *
 * Example: "blurry whirl", base="whirl" → ["blurry"]
 * Example: "paradox symposium whirl", base="whirl" → ["paradox", "symposium"]
 * Example: "atom smasher", base="mirage" → [] (name differs too much; use description fallback)
 */
function extractModifierSlugs(canonicalName: string, baseTrick: string): string[] {
  const nameTokens = canonicalName.toLowerCase().split(/\s+/);
  const baseTokens = baseTrick.toLowerCase().split(/\s+/);
  // Remove base tokens from name tokens (left-to-right, greedy)
  const remaining = [...nameTokens];
  for (const bt of baseTokens) {
    const idx = remaining.indexOf(bt);
    if (idx >= 0) remaining.splice(idx, 1);
  }
  return remaining; // these are the modifier words as slug-candidates
}

// Shaping context bundled per request to keep shapeTrickIndexRow's signature
// stable across the index, family, and ADD views.
interface TrickIndexShapingContext {
  aliasesByTrickSlug: Map<string, string[]>;
  // Media coverage by content type. Map<slug, 'tutorial' | 'demo'>; absence
  // from the map means 'none'. shapeTrickIndexRow derives the row's
  // hasMedia boolean and mediaCoverage value from this lookup.
  mediaCoverageBySlug: Map<string, TrickMediaCoverage>;
  // Per-row status overrides for the listAllWithPending path; absent when
  // shaping a plain active row (defaults: isActive=1, reviewStatus='curated').
  statusBySlug?: Map<string, { isActive: number; reviewStatus: string }>;
  // ADD-view two-line row contract: per-trick modifier links
  // (ordered) + a slug→numeric-adds lookup, so shapeDictionaryTrickCard
  // can derive the line-2 "ADD: mod(+b) + base(N)" formula mechanically
  // from validated structured data (not inference). Absent maps degrade
  // gracefully to a bare "ADD: N" line.
  modifierLinksByTrickSlug?: Map<string, { slug: string; name: string; addBonus: number; addBonusRotational: number }[]>;
  addsBySlug?: Map<string, number>;
  // slug → canonical display name, so the line-2 formula renders the base trick by
  // its human name rather than the raw underscore slug.
  namesBySlug?: Map<string, string>;
}

const EXTERNAL_PLACEHOLDER_NOTE =
  'This trick appears in other freestyle sources but is not yet confirmed in the Trick Dictionary.';

// Returns the numeric ADD bucket for a row, or null when the value isn't a
// finite non-negative integer (empty string, null, 'modifier', non-numeric
// text). Used by the ADD-grouping pass on the index page.
function parseAddNumeric(adds: string | null): number | null {
  if (adds === null || adds === undefined) return null;
  const trimmed = adds.trim();
  if (trimmed === '' || trimmed === 'modifier') return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null;
  return n;
}

function byCanonicalNameAlpha(a: { canonicalName: string }, b: { canonicalName: string }): number {
  return a.canonicalName.localeCompare(b.canonicalName, undefined, { sensitivity: 'base' });
}

// ─────────────────────────────────────────────────────────────────────────
// DictionaryTrickCard builder. Consumes the raw DB row plus the alias-table
// data (already loaded by the dictionary builder) and produces the slim
// card view-model.
//
// `commonAliases` carries the folk names / spelling variants for the
// "Also called:" line, gated by each alias's own display flag. See its
// derivation below for the prune rules.
// ─────────────────────────────────────────────────────────────────────────
// ADD-view line-2 formula derivation. Priority: atomic flag decomposition → mechanical modifier-link derivation
// (sum-verified against canonical adds) → null (caller renders bare "ADD: N").
// Never fabricates: the modifier-link branch only emits when the component
// sum equals the row's canonical ADD, guarding against drift.
/** Build `mod(+bonus) + ... + base(N)` from a trick's modifier links.
 *  Emits only when the components sum to the row's canonical ADD, so a drifted
 *  modifier weight yields nothing rather than a formula that does not add up.
 *  Shared by the browse-row derivation and the trick page's difficulty block,
 *  which must agree: the same trick cannot show two different breakdowns. */
function deriveModifierLinkFormula(
  totalAdds: number,
  baseDisplayName: string,
  baseAdds: number,
  links: Array<{ name: string; addBonus: number }>,
): string | null {
  if (!links.length || !Number.isFinite(totalAdds)) return null;
  const parts: string[] = [];
  let sum = baseAdds;
  for (const m of links) {
    parts.push(`${m.name}(+${m.addBonus})`);
    sum += m.addBonus;
  }
  parts.push(`${baseDisplayName}(${baseAdds})`);
  return sum === totalAdds ? parts.join(' + ') : null;
}

function shapeDictionaryTrickCard(
  row: FreestyleTrickRowWithStatus,
  indexRow: FreestyleTrickIndexRow,
): DictionaryTrickCard {
  // The card's operational notation is the row's own stored column. For the
  // 12 core atoms the source-note line is left off, because their notation is
  // the curator-locked core chain rather than a cited source reading.
  const opNotationRaw = resolveOperationalNotationRaw(row.operational_notation);
  const opDisplay = shapeOperationalNotationDisplay(opNotationRaw);
  const dbSourceNote = (!isCoreTrick(indexRow.slug) && row.operational_notation_source && row.operational_notation_source.trim())
    ? row.operational_notation_source.trim()
    : null;
  // Every trick that has notation carries it here, tokenized. A first-class
  // trick's chain also rides `firstClassChainValue` as a plain string, and a
  // surface that renders both would echo itself; the card suppresses its own
  // duplicate at the point of rendering. Nulling the tokens here instead made
  // the browse row fall back to the plain string for those tricks, so a third
  // of the rows rendered as raw unstyled capitals beside tokenized neighbours.
  const operationalNotation: OperationalNotation | null = opDisplay
    ? {
        raw:        opDisplay.raw,
        tokens:     opDisplay.tokens,
        sourceNote: dbSourceNote,
      }
    : null;

  // "Also called" — folk names, spelling variants, and common aliases for the
  // card's second info line. Sourced from the displayed alias set (an alias held
  // out of display never reaches it), then pruned so a name never appears twice
  // and noise stays out: drop parenthetical notes, and an alias that merely
  // re-states the trick's own name with different spacing or hyphenation
  // (orthographic noise). Genuine spelling variants (e.g. a diacritic form)
  // survive. De-duped case-insensitively.
  const stripOrthographic  = (s: string) => s.toLowerCase().replace(/[\s\-_]+/g, '');
  const canonicalStripped  = stripOrthographic(indexRow.canonicalName);
  const slugStripped       = stripOrthographic(indexRow.slug);
  const alsoCalled: string[] = [];
  const alsoCalledSeen = new Set<string>();
  for (const alias of indexRow.aliases) {
    const norm = alias.toLowerCase().trim();
    if (!norm || alsoCalledSeen.has(norm)) continue;
    if (alias.includes('(') || alias.includes(')')) continue;
    const stripped = stripOrthographic(alias);
    if (stripped === canonicalStripped || stripped === slugStripped) continue;
    alsoCalledSeen.add(norm);
    alsoCalled.push(toTitleCase(alias));
  }

  // A first-class trick's chain, as a plain curator string. These rows carry no
  // tokenized operational notation of their own, so without this the notation
  // column would be empty for the whole first-class cohort.
  let firstClassChainValue: string | null = null;
  if (isFirstClass(indexRow.slug)) {
    const atomic = ATOMIC_FLAG_DECOMPOSITIONS.get(indexRow.slug);
    const compactLower = (row.notation ?? indexRow.canonicalName).toLowerCase().trim();
    const canonicalLower = indexRow.canonicalName.toLowerCase().trim();
    // Chain: prefer DB operational_notation → fall back to atomic chain.
    let chainValue: string | null = null;
    if (opNotationRaw && opNotationRaw.trim()) {
      chainValue = opNotationRaw;
    } else if (atomic?.operationalChain) {
      chainValue = atomic.operationalChain;
    }
    if (chainValue) {
      const chainLower = chainValue.toLowerCase().trim();
      // Sui-generis self-token primitives (double-knee, …) carry a
      // canonical chain equal to the trick name itself. The tautology
      // guard would otherwise drop that, which misrepresents curator
      // intent — these slugs are exempted.
      const isSelfTokenJob = SUI_GENERIS_SELF_TOKEN_SLUGS.has(indexRow.slug);
      const tautological = !isSelfTokenJob
        && (chainLower === compactLower || chainLower === canonicalLower);
      if (!tautological) {
        firstClassChainValue = chainValue;
      }
    }
  }

  return {
    slug:                       indexRow.slug,
    hashtag:                    indexRow.hashtag,
    hashtagHref:                hasLinkableMediaCoverage(indexRow.mediaCoverage) ? galleryHrefForTrick(indexRow.slug) : null,
    displayName:                trickDisplayName(indexRow.canonicalName),
    href:                       indexRow.detailHref,
    adds:                       indexRow.adds,
    addsLabel:                  indexRow.adds ? `${indexRow.adds} ADD` : '? ADD',
    operationalNotation,
    commonAliases:              alsoCalled,
    isExternalOnly:             indexRow.isExternalOnly,
    placeholderNote:            indexRow.placeholderNote,
    mediaCoverage:              indexRow.mediaCoverage,
    firstClassChainValue,
  };
}

function shapeTrickIndexRow(
  row: FreestyleTrickRow,
  ctx: TrickIndexShapingContext,
): FreestyleTrickIndexRow {
  // The alias table is the only source: an empty list is a curator's decision,
  // whether each name was hidden or removed, so nothing stands in for it.
  const aliases: string[] = [...(ctx.aliasesByTrickSlug.get(row.slug) ?? [])];

  const status = ctx.statusBySlug?.get(row.slug);
  const isActive = status?.isActive ?? 1;
  const reviewStatus = status?.reviewStatus ?? 'curated';
  const isExternalOnly = isActive === 0 && reviewStatus === 'pending';

  const detailHref = `/freestyle/tricks/${row.slug}`;
  const mediaCoverage: TrickMediaCoverage = ctx.mediaCoverageBySlug.get(row.slug) ?? 'none';
  const hasMedia = mediaCoverage !== 'none';

  let statusBadge: string | null = null;
  let placeholderNote: string | null = null;
  if (isExternalOnly) {
    statusBadge = 'External source, not yet adjudicated';
    placeholderNote = EXTERNAL_PLACEHOLDER_NOTE;
  }

  return {
    slug:            row.slug,
    canonicalName:   row.canonical_name,
    hashtag:         slugToHashtag(row.slug),
    trickFamily:     row.trick_family,
    adds:            row.adds,
    category:        row.category,
    description:     row.description,
    notation:        row.notation,
    aliases,
    detailHref,
    hasMedia,
    mediaCoverage,
    isExternalOnly,
    statusBadge,
    placeholderNote,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Shared family/index shaping helpers. The trick-dictionary index page and
// the family-detail page render the same family groups, so both build their
// row-shaping context, operator-rung lookup, family membership map, and
// FreestyleFamilyGroup through these single builders. A second copy of any
// of them would drift.
// ─────────────────────────────────────────────────────────────────────────

// Assemble the row-shaping context for the trick-dictionary surfaces from the
// full (active + pending) row set: per-row status, alias-table aliases,
// media coverage by content type, record coverage, and the modifier-link data the
// ADD-formula derivation reads. Also returns the raw modifier-link rows so
// callers can derive the operator-rung lookup without a second query.
function buildTrickIndexShapingContext(
  allRows: FreestyleTrickRowWithStatus[],
): { ctx: TrickIndexShapingContext; modifierLinkRows: FreestyleTrickModifierLinkRow[] } {
  // Status lookup for shaping (drives isExternalOnly / statusBadge).
  const statusBySlug = new Map<string, { isActive: number; reviewStatus: string }>();
  for (const r of allRows) {
    statusBySlug.set(r.slug, { isActive: r.is_active, reviewStatus: r.review_status });
  }

  // A browse row prints community nicknames only; a trick's shown structural
  // names appear on its own page. One round trip, group by slug.
  const aliasRows = runSqliteRead('freestyleTrickAliases.listAllNicknames', () =>
    freestyleTrickAliases.listAllNicknames.all() as FreestyleTrickAliasRow[],
  );
  const aliasesByTrickSlug = new Map<string, string[]>();
  for (const ar of aliasRows) {
    const list = aliasesByTrickSlug.get(ar.trick_slug);
    if (list) list.push(ar.alias_text);
    else aliasesByTrickSlug.set(ar.trick_slug, [ar.alias_text]);
  }

  // Tier-aware media coverage. For each trick slug, classify by the
  // strongest source linked to it: tutorial > demo (records collapse
  // into demo for chip purposes; the trick-detail page differentiates).
  // Absent slugs → 'none' (handled at lookup site).
  const mediaCoverageRows = runSqliteRead('freestyleMediaLinks.listCoveredTrickSlugsWithSource', () =>
    freestyleMediaLinks.listCoveredTrickSlugsWithSource.all() as FreestyleMediaCoveredSourceRow[],
  );
  const mediaCoverageBySlug = new Map<string, TrickMediaCoverage>();
  for (const r of mediaCoverageRows) {
    const isTutorial = r.is_tutorial === 1;
    const current = mediaCoverageBySlug.get(r.slug);
    // 'tutorial' wins over 'demo'; once tutorial set, never downgrade.
    if (isTutorial) {
      mediaCoverageBySlug.set(r.slug, 'tutorial');
    } else if (current !== 'tutorial') {
      mediaCoverageBySlug.set(r.slug, 'demo');
    }
  }

  const publicRows = runSqliteRead('freestyleRecords.listPublic', () =>
    freestyleRecords.listPublic.all() as FreestyleRecordRow[],
  );

  // A freestyle record's own video_url is a third coverage lane, ranked below
  // curated tutorial/demo reference media: surface it only when no reference
  // media already covers the trick. A record's trick_name may slugify to an
  // alias (e.g. "2-Bag Juggle" -> 2-bag-juggle), so resolve it onto the
  // canonical trick the browse rows are keyed by, the way the detail page does.
  const aliasToCanonical = new Map(
    runSqliteRead('freestyleTrickAliases.listAllAliasSlugs', () =>
      freestyleTrickAliases.listAllAliasSlugs.all() as { alias_slug: string; trick_slug: string }[],
    ).map(a => [a.alias_slug, a.trick_slug] as [string, string]),
  );
  for (const r of publicRows) {
    if (!r.trick_name || !r.video_url || r.video_url.trim() === '') continue;
    const raw = recordTrickNameToSlug(r.trick_name);
    const slug = aliasToCanonical.get(raw) ?? raw;
    if (slug && !mediaCoverageBySlug.has(slug)) {
      mediaCoverageBySlug.set(slug, 'record');
    }
  }

  // ADD-view formula derivation context (two-line row contract).
  // modifierLinksByTrickSlug: ordered modifier list per trick (for the
  // "mod(+bonus) + base(N)" line-2 ADD formula). addsBySlug: numeric ADD
  // by slug (base lookup + sum-verification). Both built from the same
  // listTricksByModifier query the By-modifier view uses.
  const modifierLinkRows = runSqliteRead('freestyleTrickModifiers.listTricksByModifier', () =>
    freestyleTrickModifiers.listTricksByModifier.all() as FreestyleTrickModifierLinkRow[],
  );
  const modifierLinksByTrickSlug = new Map<string, { slug: string; name: string; addBonus: number; addBonusRotational: number }[]>();
  for (const lr of modifierLinkRows) {
    const arr = modifierLinksByTrickSlug.get(lr.trick_slug) ?? [];
    if (!arr.some(m => m.slug === lr.modifier_slug)) {
      arr.push({ slug: lr.modifier_slug, name: lr.modifier_name, addBonus: lr.add_bonus, addBonusRotational: lr.add_bonus_rotational });
    }
    modifierLinksByTrickSlug.set(lr.trick_slug, arr);
  }
  const addsBySlug = new Map<string, number>();
  const namesBySlug = new Map<string, string>();
  for (const r of allRows) {
    const n = Number(r.adds);
    if (Number.isFinite(n)) addsBySlug.set(r.slug, n);
    namesBySlug.set(r.slug, r.canonical_name);
  }

  return {
    ctx: {
      aliasesByTrickSlug,
      mediaCoverageBySlug,
      statusBySlug,
      modifierLinksByTrickSlug,
      addsBySlug,
      namesBySlug,
    },
    modifierLinkRows,
  };
}

// Operator rung per trick: the COUNT of modifier-link rows. Each link row
// is one (modifier, apply_order), so a repeated operator (double-spinning =
// spinning + spinning) counts twice — rung is the multiset depth, matching
// the adjacency prototype. A trick absent from the link rows has no links
// and is rung 0.
function buildOperatorRungLookup(
  linkRows: FreestyleTrickModifierLinkRow[],
): (slug: string) => number {
  const rungBySlug = new Map<string, number>();
  for (const l of linkRows) {
    rungBySlug.set(l.trick_slug, (rungBySlug.get(l.trick_slug) ?? 0) + 1);
  }
  return (slug: string): number => rungBySlug.get(slug) ?? 0;
}

// Family-view bucketing, multi-membership-aware. Only `kind === 'trick'`
// rows enter (modifiers, set operators, and catch surfaces have their own
// homes). A curator family override (the family_override column) re-buckets a
// row out of its trick_family value. Resolution maps
// each raw label to the public family it renders under: the roster families
// resolve to themselves; sub-labels fold to the family whose terminal they
// conserve; everything else (catch surfaces, modifier ecosystems, sparse
// lineages) resolves to null and is skipped. A derived branch is contained
// in its parent root (every torque member is also an osis member), so each
// membership expands to include its ancestor root and the row appears in
// both buckets. A roster root with no direct member rows (the Down family,
// whose members all carry a variant-branch trick_family) aggregates the
// union of its branches' members. No trick_family data is overwritten.
function buildFamilyMembershipMap<T extends {
  slug: string; trick_family: string | null; family_override: string | null; trick_kind: string | null;
}>(
  activeRows: T[],
): Map<string, T[]> {
  const familyMap = new Map<string, T[]>();
  const addMembership = (families: string[], slug: string): void => {
    for (const f of familyWithAncestors(slug)) {
      if (!families.includes(f)) families.push(f);
    }
  };
  for (const row of activeRows) {
    if (trickKindOf(row) !== 'trick') continue;
    const rawFamily = rawFamilyOf(row);
    const families: string[] = [];
    const primaryFamily = rawFamily ? resolveDisplayFamily(rawFamily) : null;
    if (primaryFamily) addMembership(families, primaryFamily);
    for (const fslug of families) {
      const bucket = familyMap.get(fslug) ?? [];
      bucket.push(row);
      familyMap.set(fslug, bucket);
    }
  }
  // Umbrella aggregation: a roster root with no direct member rows renders as
  // the union of its branches' members, so the one-family bucket exists while
  // every variant keeps its own bucket and label.
  for (const fam of publicDisplayFamilies()) {
    if (fam.parent || familyMap.has(fam.slug)) continue;
    const aggregated: T[] = [];
    const seen = new Set<string>();
    for (const branch of publicDisplayFamilies()) {
      if (branch.parent !== fam.slug) continue;
      for (const row of familyMap.get(branch.slug) ?? []) {
        if (!seen.has(row.slug)) { seen.add(row.slug); aggregated.push(row); }
      }
    }
    if (aggregated.length > 0) familyMap.set(fam.slug, aggregated);
  }
  return familyMap;
}

// True when a family has a page of its own at /freestyle/families/:slug.
function hasFamilyPage(familySlug: string): boolean {
  return familyPageHref(familySlug) !== null;
}

// The tricks a family page lists, one entry per rendered card. A normal family
// lists its own bucket; an umbrella family (variant branches and no raw rows of
// its own, such as Down) lists each variant branch's bucket in turn. A trick has
// one family, so it is in one branch at most and the total counts it once.
function familyPageMembership<T extends { slug: string; trick_family: string | null }>(
  familySlug: string,
  familyMap: ReadonlyMap<string, T[]>,
): { memberRows: T[]; isUmbrella: boolean; variantBranches: PublicDisplayFamily[] } {
  const memberRows = familyMap.get(familySlug) ?? [];
  const variantBranches = publicDisplayFamilies().filter(f => f.parent === familySlug);
  const isUmbrella = variantBranches.length > 0
    && !memberRows.some(r => r.trick_family === familySlug);
  return { memberRows, isUmbrella, variantBranches };
}

// The rows the family-filtered dictionary (/freestyle/tricks?family=<slug>)
// lists. A family lists the members the family view and the family page list,
// from the same map, so the three cannot disagree. A label that is not a family
// (a catch surface, a movement group, a label folded into a family) lists the
// active tricks carrying it, so an old link to it still works. activeFamily is
// null when nothing matches, and the dictionary then renders unfiltered.
function applyDictionaryFamilyFilter<T extends {
  slug: string; trick_family: string | null; family_override: string | null;
  trick_kind: string | null; is_active: number;
}>(
  rows: T[],
  family: string | undefined,
): { activeFamily: string | null; rows: T[] } {
  if (!family) return { activeFamily: null, rows };
  const activeRows = rows.filter(r => r.is_active === 1);
  const members = familyRecord(family)
    ? buildFamilyMembershipMap(activeRows).get(family) ?? []
    : activeRows.filter(r => trickKindOf(r) === 'trick' && rawFamilyOf(r) === family);
  return members.length > 0
    ? { activeFamily: family, rows: members }
    : { activeFamily: null, rows };
}

// Family-slug → optional cross-link label to the family's own page, which owns
// the family's progression. Shown only while that family has a page.
const FAMILY_CROSS_LINK_LABELS: Record<string, string | undefined> = {
  butterfly: 'Butterfly Family Page',
};

function familyCrossLink(familySlug: string): { label: string; href: string } | null {
  const label = FAMILY_CROSS_LINK_LABELS[familySlug];
  const href = familyPageHref(familySlug);
  return label !== undefined && href !== null ? { label, href } : null;
}

function sortFamilyEntries(
  familySlug: string,
  entries: FreestyleTrickRowWithStatus[],
  rungOf: (slug: string) => number,
): FreestyleTrickRowWithStatus[] {
  return entries.slice().sort((a, b) => {
    // Anchor first: the family base trick (slug === familySlug) ranks above
    // all others, even other rung-0 folk/compound entries.
    if (a.slug === familySlug && b.slug !== familySlug) return -1;
    if (b.slug === familySlug && a.slug !== familySlug) return 1;
    // Then operator rung ascending (simplest forms first).
    const ar = rungOf(a.slug);
    const br = rungOf(b.slug);
    if (ar !== br) return ar - br;
    // Then trick name alphabetical within the operator-rung (complexity) band.
    return a.canonical_name.localeCompare(b.canonical_name, undefined, { sensitivity: 'base' });
  });
}

function buildFamilyGroup(
  familySlug: string,
  rows: FreestyleTrickRowWithStatus[],
  ctx: TrickIndexShapingContext,
  rungOf: (slug: string) => number,
): FreestyleFamilyGroup {
  const sorted = sortFamilyEntries(familySlug, rows, rungOf);
  const members = sorted.map(r => shapeTrickIndexRow(r, ctx));
  // Pass the familySlug as the group anchor
  // so semantic tokens matching it carry isFamilyAnchor=true (solid
  // underline at render time).
  const cards   = sorted.map((r, i) => shapeDictionaryTrickCard(r, members[i]!));
  // Display name resolution: the curated public-family label wins
  // (e.g. 'double_leg_over' → 'Double Leg Over'); otherwise default capitalize.
  const familyName =
    familyLabels().get(familySlug)
    ?? (familySlug.charAt(0).toUpperCase() + familySlug.slice(1));
  // Partition the (already rung-sorted) cards into operator-rung bands.
  // Cards are sorted rung-ascending, so each band is contiguous. The 3+
  // band collects rung 3 and above. The anchor heads the base-form band, which
  // opens the section unlabelled, even when it is itself built with operators:
  // placed by its own count it would open a labelled band ahead of the base
  // forms, and the same label would show again below them.
  const rungBandOf = (n: number): { rung: number; label: string | null } =>
    n <= 0 ? { rung: 0, label: null }
    : n === 1 ? { rung: 1, label: '1 Operator' }
    : n === 2 ? { rung: 2, label: '2 Operators' }
    : { rung: 3, label: '3 or More Operators' };
  const rungGroups: FreestyleFamilyRungGroup[] = [];
  sorted.forEach((r, i) => {
    const band = rungBandOf(r.slug === familySlug ? 0 : rungOf(r.slug));
    const last = rungGroups[rungGroups.length - 1];
    if (last && last.rung === band.rung) last.cards.push(cards[i]!);
    else rungGroups.push({ rung: band.rung, label: band.label, cards: [cards[i]!] });
  });
  return {
    familySlug,
    familyName,
    familyHref: familyPageHref(familySlug),
    members,
    cards,
    crossLink: familyCrossLink(familySlug),
    branchParentName: familyParentLabels().get(familySlug) ?? null,
    rungGroups,
    showRungLabels: rungGroups.length > 1,
  };
}

function shapeDictEntry(
  row: FreestyleTrickRow,
  allTricks: FreestyleTrickRow[],
  allModifiers: FreestyleTrickModifierRow[],
  aliasesFromTable: string[],
): FreestyleTrickDictEntry {
  // The freestyle_trick_aliases table is the only source, the same one the browse
  // listing reads, so every surface resolves aliases identically and an empty
  // list is a curator's decision. A name the site does not present as an exact
  // alias (e.g. Infinity on Butterfly) is held out by its row's display gate, the
  // same gate the browse "Also called" line reads.
  const aliases: string[] = [...aliasesFromTable];

  const isModifier = row.category === 'modifier';
  // base_trick holds a slug; a trick whose base is itself (toe_stall) is a base
  // trick and shows no base of its own.
  const hasBase    = !!(row.base_trick && row.base_trick !== row.slug && row.base_trick !== row.canonical_name);
  const isBase     = !hasBase && !isModifier;
  const isCompound = !!(hasBase && (row.category === 'compound' || row.category === 'dex'));

  const baseTrick     = hasBase ? row.base_trick! : null;
  const baseTrickSlug = baseTrick ? trickNameToSlug(baseTrick) : null;

  // Look up base trick row for its ADD value and display name. allTricks holds
  // only active rows, so a base without one renders as plain text, not a link.
  const baseRow     = baseTrickSlug ? allTricks.find(t => t.slug === baseTrickSlug) : null;
  const baseTrickAdds = baseRow?.adds ?? null;
  const baseTrickName = baseTrick ? trickDisplayName(baseRow?.canonical_name ?? baseTrick) : null;
  const baseTrickHref = baseRow ? `/freestyle/tricks/${baseRow.slug}` : null;
  // Extract the applied modifiers (their count drives the modifier-link badge).
  const modifierMap = new Map(allModifiers.map(m => [m.slug, m]));
  let appliedModifiers: AppliedModifier[] = [];

  if (hasBase && baseTrick && !isModifier) {
    const modifierSlugs = extractModifierSlugs(row.canonical_name, baseTrick);
    appliedModifiers = modifierSlugs
      .map(slug => {
        const mod = modifierMap.get(slug);
        if (!mod) return null;
        const effectiveBonus = mod.add_bonus;
        const cssRole = modifierCssRole(mod.slug, mod.modifier_type);
        return {
          name:                mod.modifier_name,
          addBonus:            mod.add_bonus,
          effectiveBonus,
          modifierType:        mod.modifier_type,
          cssRole,
        };
      })
      .filter((m): m is AppliedModifier => m !== null);
  }

  const addsNumeric = row.adds ? parseInt(row.adds, 10) : null;

  // Part 1 — description refinement.
  // Two branches, in priority order:
  //   1. Redundant DB description (literal JOB-notation echo) — suppress.
  //      Primitive trick pages stop rendering the "About" prose block
  //      when the description merely repeats the notation below.
  //   2. Genuine curator prose — pass through unchanged.
  const refinedDescription = (() => {
    if (isDescriptionRedundantWithNotation(row.description, row.notation)) return null;
    // Suppress structural-placeholder backfills (JOB-notation echoes, bracket
    // tokens, ADD-arithmetic shorthand) that belong in the notation and ADD
    // blocks, not in the About prose. This is the single-home suppression
    // policy the SEO meta description already applies.
    if (isDescriptionStructuralPlaceholder(row.description)) return null;
    return row.description;
  })();

  return {
    canonicalName:    row.canonical_name,
    adds:             row.adds,
    addsNumeric:      isNaN(addsNumeric ?? NaN) ? null : addsNumeric,
    category:         row.category,
    description:      refinedDescription,
    aliases:          aliases.map(a => toTitleCase(a)),
    baseTrick,
    baseTrickName,
    baseTrickHref,
    baseTrickAdds,
    trickFamily:      row.trick_family ?? null,
    isBase,
    isModifier,
    isCompound,
    appliedModifiers,
    // The generic base-family paragraph belongs on the family-anchor (base)
    // page only, not repeated on every derivative. Derivatives keep their
    // trick-specific About line, build path, and "compared with base" note.
    // The note is the one for the family the page is filed under (the curator
    // override first), so a branch family's anchor (torque, stored under the
    // osis label) shows its own family's note, not its parent's.
    familyNote:       (() => {
      const family = isFamilyDisplayAnchor(row.slug) ? effectiveFamilyOf(row) : null;
      return family ? familyTrickPageNote(family) : null;
    })(),
  };
}

function shapeModifierEntry(row: FreestyleTrickModifierRow): FreestyleModifierEntry {
  return {
    slug:                row.slug,
    name:                row.modifier_name,
    addBonus:            row.add_bonus,
    addBonusRotational:  row.add_bonus_rotational,
    modifierType:        row.modifier_type,
    notes:               row.notes,
  };
}

// ---------------------------------------------------------------------------
// Editorial prose surface
// ---------------------------------------------------------------------------
// Curator-authored prose backing the universal-shell template's single-page ordering.
// Prose lives in freestyle_tricks columns (short_description / execution_summary
// / learning_notes / prerequisite_notes). Service shapes the row into
// Ux2PilotData when ANY of the prose columns is populated. A row with all four
// columns null falls through to the legacy ordering branch in the shell. No
// service-layer allowlist; section presence is data-driven.

// Featured-media empty-state copy is derived from whether the trick has a
// record holder. Rows with records steer the reader to the Passback Records
// section below; rows without records steer to family-adjacent demonstrations.
const FEATURED_MEDIA_EMPTY_GENERIC =
  "See family-adjacent demonstrations below.";
const FEATURED_MEDIA_EMPTY_WITH_RECORD =
  "See the record-holder demonstration in the records below.";

// The one place a review aspect becomes page wording. A narrow line names the
// single open aspect, so the page never reads as if the whole trick were
// unverified, and every settled fact around it renders unchanged. An unknown
// value shows no notice rather than a wrong one; the schema CHECK holds the set.
export const REVIEW_NOTICE_HEADING = 'Definition under review.';
export const REVIEW_NOTICE_LINES: Readonly<Record<string, string>> = {
  add:        'ADD accounting under review.',
  identity:   'Canonical identity under review.',
  positional: 'Positional interpretation under review.',
  notation:   'Exact notation under review.',
};

function shapeReviewNotice(aspect: string | null): { heading: string; line: string } | null {
  const line = aspect ? REVIEW_NOTICE_LINES[aspect] : undefined;
  return line ? { heading: REVIEW_NOTICE_HEADING, line } : null;
}

function shapeUx2PilotFromRow(
  row: FreestyleTrickDetailRow | undefined,
  recordCount: number,
): Ux2PilotData | null {
  if (!row) return null;
  const hasProse =
    !!row.short_description ||
    !!row.execution_summary ||
    !!row.learning_notes ||
    !!row.prerequisite_notes;
  if (!hasProse) return null;
  const executionParagraphs    = splitProseParagraphs(row.execution_summary);
  const learningParagraphs     = splitProseParagraphs(row.learning_notes);
  const prerequisiteParagraphs = splitProseParagraphs(row.prerequisite_notes);
  return {
    shortDescription:        row.short_description ?? null,
    summaryFitsHero:         fitsHeroLine(row.short_description),
    executionParagraphs,
    learningParagraphs,
    prerequisiteParagraphs,
    hasTechniqueNotes:
      executionParagraphs.length > 0 ||
      learningParagraphs.length > 0 ||
      prerequisiteParagraphs.length > 0,
    featuredMedia:           null,
    featuredMediaEmptyState:
      recordCount > 0
        ? FEATURED_MEDIA_EMPTY_WITH_RECORD
        : FEATURED_MEDIA_EMPTY_GENERIC,
  };
}

// cssRole lookup for the hero quick-stat formula.
// Maps a modifier's slug + type to one of three semantic-notation cssRole
// classes: 'set', 'rotation', 'modifier'. Rotation cssRole reserved for the
// three rotational-flavour body modifiers (spinning/whirling/swirling); other
// body modifiers and unrecognised types fall through to 'modifier'.
const ROTATION_BODY_MODIFIERS = new Set(['spinning', 'whirling', 'swirling']);

function modifierCssRole(slug: string, modifierType: string): string {
  if (modifierType === 'set') return 'set';
  if (ROTATION_BODY_MODIFIERS.has(slug)) return 'rotation';
  return 'modifier';
}

// Hero quick-stat formula builder. Atom rows render the
// short form "trick-name = N ADD". Compound rows render the additive form
// "modifier(+w) + ... + base(N) = TOTAL ADD" with role-coloured operands.
// Source of modifier data is freestyle_trick_modifier_links (authoritative for
// single-token canonical names like "matador" / "phoenix").
// Returns null when the trick is a modifier-only row or has no numeric adds.
function buildHeroFormula(
  canonicalName: string,
  isModifier: boolean,
  modifierLinks: FreestyleTrickModifierLinkDetailRow[],
  baseTrick: string | null,
  baseName: string | null,
  baseAdds: string | null,
  tricksAdds: string | null,
): HeroFormulaToken[] | null {
  if (isModifier) return null;
  const numericAdds = tricksAdds && /^\d+$/.test(tricksAdds) ? tricksAdds : null;
  if (numericAdds === null) return null;
  // Suppress the tautological
  // `<canonical_name> = N ADD` hero-formula for atomic and folk-name
  // rows where no modifier links exist. The hero ADD chip already
  // carries the numeric value; restating `cloud kick = 1 ADD` next to
  // the title was a redundant pseudo-formula in the "compound-description
  // slot" the curator's audit flagged. JOB notation in the lower
  // operational/notation-summary section carries the structural
  // information; the hero stays identity-only.
  if (modifierLinks.length === 0) {
    return null;
  }
  if (!baseTrick) {
    return null;
  }
  // Compound form: modifiers + base = total
  const tokens: HeroFormulaToken[] = [];
  modifierLinks.forEach((link, i) => {
    if (i > 0) {
      tokens.push({ kind: 'operator', isOperator: true, isResult: false, text: '+', weight: null, cssRole: null });
    }
    const effectiveBonus = link.add_bonus;
    tokens.push({
      kind:    'modifier',
      isOperator: false,
      isResult:   false,
      text:    link.modifier_name,
      weight:  `(+${effectiveBonus})`,
      cssRole: modifierCssRole(link.modifier_slug, link.modifier_type),
    });
  });
  tokens.push({ kind: 'operator', isOperator: true, isResult: false, text: '+', weight: null, cssRole: null });
  tokens.push({
    kind:    'base',
    isOperator: false,
    isResult:   false,
    // Display name, never the raw base_trick slug: a compound base is an
    // underscore slug ("ducking_legover") and must read as prose here.
    text:    baseName ?? baseTrick,
    weight:  baseAdds ? `(${baseAdds})` : null,
    cssRole: 'core-family',
  });
  // Drop the `=` operator + `result` (`N ADD`) tokens.
  // The hero ADD chip (`{adds} ADD`) already carries the total; the formula
  // row shows the operator-by-operator math without restating the result.
  return tokens;
}

// Modifier-layering builder. Activates only when
// modifier_links.length >= 3 (flagship-density threshold). Builds an
// innermost-out nested structure: the base trick is the innermost layer; each
// modifier wraps the next one outward; modifier_links[0] becomes the outermost
// wrapper (preserves canonical IFPA reading order: leftmost modifier = applied
// last / outermost in the visual stack). Returns null otherwise (atoms,
// 1-modifier or 2-modifier compounds, modifier-only rows, no base trick, no
// numeric adds). The stack ends in the trick's ADD as its total, so it is also
// null where the base and the modifiers do not add up to that figure.
function buildModifierLayering(
  modifierLinks: FreestyleTrickModifierLinkDetailRow[],
  baseTrick: string | null,
  baseName: string | null,
  baseAdds: string | null,
  tricksAdds: string | null,
  isModifier: boolean,
): ModifierLayering | null {
  if (isModifier) return null;
  if (modifierLinks.length < 3) return null;
  if (!baseTrick || !baseTrick.trim()) return null;
  const numericAdds = tricksAdds && /^\d+$/.test(tricksAdds) ? tricksAdds : null;
  if (numericAdds === null) return null;
  const numericBase = parseAddNumeric(baseAdds);
  if (numericBase === null) return null;
  const partsTotal = modifierLinks.reduce((sum, link) => sum + link.add_bonus, numericBase);
  if (partsTotal !== Number(numericAdds)) return null;

  // Innermost = base trick. Display name, never the raw base_trick slug
  // (compound bases are underscore slugs and the layer names render as prose).
  let layer: ModifierLayer = {
    kind:    'base',
    name:    trickDisplayName(baseName ?? baseTrick),
    weight:  baseAdds ? `(${baseAdds})` : '',
    cssRole: 'core-family',
    kindLabel: 'core',
    inner:   null,
  };

  // Wrap outward: iterate modifier_links in reverse so the first entry ends up
  // as the outermost wrapper.
  for (let i = modifierLinks.length - 1; i >= 0; i--) {
    const link = modifierLinks[i];
    const effectiveBonus = link.add_bonus;
    const cssRole = modifierCssRole(link.modifier_slug, link.modifier_type);
    layer = {
      kind:    'modifier',
      name:    trickDisplayName(link.modifier_name),
      weight:  `(+${effectiveBonus})`,
      cssRole,
      kindLabel: cssRole,
      inner:   layer,
    };
  }

  return {
    rootLayer:  layer,
    totalLabel: `${numericAdds} ADD`,
  };
}

// Per-trick modifier-link map. Built once per request from
// the existing listTricksByModifier query (which returns one row per
// (modifier, trick) pair joined to modifier metadata). Used by buildParallel
// Tricks + buildSubstitutions to look up any trick's modifier set without
// hitting the DB per candidate.
interface ModifierLinkInfo {
  slug: string;          // modifier slug
  name: string;          // modifier_name (lowercase by service convention)
  type: string;          // 'body' | 'set'
  cssRole: string;       // 'set' | 'rotation' | 'modifier'
}

// ─────────────────────────────────────────────────────────────────────────
// Compact structural-fact block for the trick-detail page: family base,
// modifier(s) and dex count. Consolidates data already computed elsewhere
// (resolveDisplayFamily, the trick's modifier links) into one
// scan-at-a-glance panel rendered high on the page, so a reader grasps the
// trick's structure without scrolling into the deeper reference sections.
// ─────────────────────────────────────────────────────────────────────────

export interface TrickStructuralFact {
  name: string;
  slug: string;
  href: string;          // the page the link settles on, never a redirecting URL
  note: string | null;   // one-line beginner explanation; null when none is known
}

export interface TrickStructuralFacts {
  familyBase:      TrickStructuralFact | null;
  // The trick's linked operators, split by what the registry says each one is,
  // so a set is never labelled a modifier.
  sets:            readonly TrickStructuralFact[];
  modifiers:       readonly TrickStructuralFact[];
  // The dex count as display words ("No dexes", "1 dex", "3 dexes"); null when
  // the trick has no notation to count. No explanatory note: the execution
  // notation just above already shows the dexes being counted.
  dexterity:       string | null;
  hasAny:          boolean;
}

function dexCountLabel(n: number): string {
  if (n === 0) return 'No dexes';
  return n === 1 ? '1 dex' : `${n} dexes`;
}

function buildStructuralFacts(
  row: { slug: string; base_trick: string | null; trick_family: string | null; category: string | null; operational_notation: string | null },
  isBase: boolean,
  modifierLinks: ModifierLinkInfo[],
  canonicalNameOf: (slug: string) => string | null,
  registryNameOf: (modifierSlug: string) => string | null,
  beginnerNoteOf: (modifierSlug: string) => string | null,
): TrickStructuralFacts {
  // Family base — the family root; suppressed on the base's own page so it
  // does not point at itself. Named by the root trick's own canonical name, so
  // a root such as around_the_world reads as the trick reads elsewhere.
  let familyBase: TrickStructuralFact | null = null;
  const familyRoot = resolveDisplayFamily(row.slug);
  if (familyRoot && !isBase && familyRoot !== row.slug) {
    familyBase = {
      name: trickDisplayName(canonicalNameOf(familyRoot) ?? familyRoot),
      slug: familyRoot,
      href: `/freestyle/tricks/${familyRoot}`,
      note: null,
    };
  }

  // Set(s) and modifier(s) — deduped by slug (one can appear at multiple orders).
  // Note = the beginner one-liner when one is known for the operator.
  const seenMod = new Set<string>();
  const sets: TrickStructuralFact[] = [];
  const modifiers: TrickStructuralFact[] = [];
  for (const link of modifierLinks) {
    if (seenMod.has(link.slug)) continue;
    seenMod.add(link.slug);
    (link.type === 'set' ? sets : modifiers).push({
      name: toTitleCase(registryNameOf(link.slug) ?? operatorTitleCase(link.slug)),
      slug: link.slug,
      href: modifierPageHref(link.slug),
      note: beginnerNoteOf(link.slug),
    });
  }

  const dexes = countNotatedDexes(row);
  const dexterity = dexes === null ? null : dexCountLabel(dexes);

  const hasAny = !!familyBase || sets.length > 0 || modifiers.length > 0 || dexterity !== null;
  return { familyBase, sets, modifiers, dexterity, hasAny };
}

// Fallback modifier links for the structural-fact block when a trick has no DB
// modifier links (folk-named compounds, curated-base rows). Recovers the
// operators from the row's curator formula_operator string: split on '+', and
// keep only tokens that are registered modifiers. Descriptive operator notes
// (e.g. 'atomic + x-dex', 'kick (terminal stall removed)') thus self-filter to
// their real modifiers (atomic) or to nothing.
function deriveModifierLinksFromOperator(
  formulaOperator: string | null | undefined,
  modifierRows: readonly FreestyleTrickModifierRow[],
): ModifierLinkInfo[] {
  const operator = formulaOperator ?? '';
  if (!operator) return [];
  const bySlug = new Map(modifierRows.map(r => [r.slug, r]));
  const out: ModifierLinkInfo[] = [];
  const seen = new Set<string>();
  for (const part of operator.split('+')) {
    const ms = trickNameToSlug(part.trim());
    if (!ms || seen.has(ms)) continue;
    const reg = bySlug.get(ms);
    if (!reg) continue;
    seen.add(ms);
    out.push({
      slug:    ms,
      name:    reg.modifier_name.toLowerCase(),
      type:    reg.modifier_type,
      cssRole: modifierCssRole(ms, reg.modifier_type),
    });
  }
  return out;
}

function buildModifierLinkMap(
  rows: FreestyleTrickModifierLinkRow[],
): Map<string, ModifierLinkInfo[]> {
  const map = new Map<string, ModifierLinkInfo[]>();
  for (const r of rows) {
    if (!map.has(r.trick_slug)) map.set(r.trick_slug, []);
    map.get(r.trick_slug)!.push({
      slug:    r.modifier_slug,
      name:    r.modifier_name.toLowerCase(),
      type:    r.modifier_type,
      cssRole: modifierCssRole(r.modifier_slug, r.modifier_type),
    });
  }
  return map;
}

// Parallel tricks builder. Definition: same trick_family
// + same adds value + different slug. Restricted to numeric adds (parallels
// only make sense at a defined ADD level). Cap at 4 results. Returns
// rows sorted by canonical_name for stable rendering.
function buildParallelTricks(
  trick: FreestyleTrickRow,
  allDictRows: FreestyleTrickRow[],
  modifierLinkMap: Map<string, ModifierLinkInfo[]>,
): ParallelTrick[] {
  if (!trick.adds || !/^\d+$/.test(trick.adds)) return [];
  if (!trick.trick_family) return [];
  const dictBySlug = new Map(allDictRows.map(x => [x.slug, x] as const));
  return allDictRows
    .filter(r =>
      r.slug !== trick.slug &&
      r.trick_family === trick.trick_family &&
      r.adds === trick.adds,
    )
    .sort((a, b) => a.canonical_name.localeCompare(b.canonical_name))
    .slice(0, 4)
    .map(r => {
      const mods = modifierLinkMap.get(r.slug) ?? [];
      const decompParts = mods.map(m => m.name);
      decompParts.push(displayNameForSlug(r.base_trick ?? r.canonical_name, dictBySlug));
      return {
        slug:           r.slug,
        canonicalName:  r.canonical_name,
        detailHref:     `/freestyle/tricks/${r.slug}`,
        adds:           r.adds ?? '',
        decompSummary:  decompParts.join(' + '),
        modifierCount:  mods.length,
      };
    });
}

// Modifier substitutions builder. Definition: same
// base_trick + same modifier_count + share N-1 modifiers + different slug.
// The "share N-1" rule isolates exactly one modifier swap; substitutes with
// 2+ different modifiers fall outside the substitution lens. Cap at 4 results;
// sort by substitute's modifier_name for stable rendering.
function buildSubstitutions(
  trick: FreestyleTrickRow,
  currentTrickMods: ModifierLinkInfo[],
  allDictRows: FreestyleTrickRow[],
  modifierLinkMap: Map<string, ModifierLinkInfo[]>,
): ModifierSubstitution[] {
  if (!trick.base_trick) return [];
  if (currentTrickMods.length === 0) return [];
  const ourSlugSet = new Set(currentTrickMods.map(m => m.slug));
  const out: ModifierSubstitution[] = [];
  for (const r of allDictRows) {
    if (r.slug === trick.slug) continue;
    if (r.base_trick !== trick.base_trick) continue;
    const theirMods = modifierLinkMap.get(r.slug) ?? [];
    if (theirMods.length !== currentTrickMods.length) continue;
    const theirSlugSet = new Set(theirMods.map(m => m.slug));
    let shared = 0;
    for (const s of ourSlugSet) if (theirSlugSet.has(s)) shared++;
    if (shared !== currentTrickMods.length - 1) continue;
    const fromMod = currentTrickMods.find(m => !theirSlugSet.has(m.slug));
    const toMod = theirMods.find(m => !ourSlugSet.has(m.slug));
    if (!fromMod || !toMod) continue;
    out.push({
      slug:            r.slug,
      canonicalName:   r.canonical_name,
      detailHref:      `/freestyle/tricks/${r.slug}`,
      adds:            r.adds ?? '',
      swapFromName:    fromMod.name,
      swapFromCssRole: fromMod.cssRole,
      swapToName:      toMod.name,
      swapToCssRole:   toMod.cssRole,
    });
  }
  out.sort((a, b) => a.swapToName.localeCompare(b.swapToName));
  return out.slice(0, 4);
}

// The links an ADD breakdown sums. A trick's links follow one of two
// conventions: some list its whole composition from the root (a compound
// built on Paradox Mirage keeps its paradox link, which places it under
// Paradox when browsing by modifier, though the base's ADD already counts
// it), others list only what is added on top of the base (Bladerunner's
// atomic is a second atomic on an eggbeater that already carries one). The
// stored ADD tells them apart: when the links as listed already sum to it,
// all are shown; otherwise each modifier the base carries is removed once per
// occurrence on the base, and that list is used only if it then sums to the
// stored ADD. Anything else is left as stored. The test is stored links and
// ADD, never a name; a trick that is its own base removes nothing.
export function linksBeyondBase<L extends { modifier_slug: string; add_bonus: number }>(
  modifierLinks: L[],
  slug: string,
  baseTrick: string | null,
  modifierLinkMap: ReadonlyMap<string, readonly { slug: string }[]>,
  baseAdds: number | null,
  trickAdds: number | null,
): L[] {
  if (!baseTrick || baseTrick === slug || baseAdds === null || trickAdds === null) {
    return modifierLinks;
  }
  const sumOf = (links: L[]) =>
    links.reduce((total, link) => total + Number(link.add_bonus), baseAdds);
  if (sumOf(modifierLinks) === trickAdds) return modifierLinks;
  const carried = new Map<string, number>();
  for (const m of modifierLinkMap.get(baseTrick) ?? []) {
    carried.set(m.slug, (carried.get(m.slug) ?? 0) + 1);
  }
  const beyond = modifierLinks.filter(link => {
    const left = carried.get(link.modifier_slug) ?? 0;
    if (left === 0) return true;
    carried.set(link.modifier_slug, left - 1);
    return false;
  });
  return sumOf(beyond) === trickAdds ? beyond : modifierLinks;
}

// Hero decomposition builder. Returns a role-coloured
// token sequence (modifier(s) + base) for any compound trick with at least
// one modifier link. Returns null for atoms (zero modifier links) and
// modifier-only rows. Tokens render in lowercase to match the canonical_name
// convention. The builder is defensive: any missing data (no base trick name,
// modifier-only row) yields null, falling back to the plain h1.
function buildHeroDecomposition(
  modifierLinks: FreestyleTrickModifierLinkDetailRow[],
  baseTrick: string | null,
  baseName: string | null,
  isModifier: boolean,
): HeroDecompositionToken[] | null {
  if (isModifier) return null;
  if (modifierLinks.length < 1) return null;
  if (!baseTrick || !baseTrick.trim()) return null;
  const tokens: HeroDecompositionToken[] = modifierLinks.map(link => ({
    text:    link.modifier_name.toLowerCase(),
    cssRole: modifierCssRole(link.modifier_slug, link.modifier_type),
    kind:    'modifier' as const,
  }));
  tokens.push({
    // Display name, never the raw base_trick slug (compound bases are
    // underscore slugs and this strip is prominent prose under the h1).
    text:    (baseName ?? baseTrick).toLowerCase(),
    cssRole: 'core-family',
    kind:    'base' as const,
  });
  return tokens;
}


// Density classification. Derived from existing data only;
// no schema dependency. Inputs: modifier-link count, semantic notation presence,
// operational notation presence, record count, media availability, ux2Pilot
// presence. Read-only signal that gates
// flagship-only surfaces (token-coloured h1, modifier-layering panel,
// modifier-ecosystem block) without per-slug allowlists.
function classifyDensityTier(args: {
  modifierLinkCount: number;
  hasSemanticNotation: boolean;
  hasOperationalNotation: boolean;
  recordCount: number;
  hasReferenceMedia: boolean;
  hasUx2Prose: boolean;
}): 'sparse' | 'standard' | 'flagship' {
  // Flagship: a row has been authored to flagship-tier richness, OR it carries
  // 3+ modifier-links AND has operational notation AND has records (the
  // densest naturally-occurring signal in the live dictionary).
  if (args.hasUx2Prose) return 'flagship';
  if (
    args.modifierLinkCount >= 3 &&
    args.hasOperationalNotation &&
    args.recordCount > 0
  ) {
    return 'flagship';
  }
  // Sparse: atom rows (no modifier-links) with no operational notation, no
  // record holders, and no tagged reference media. Toe Stall, base butterfly,
  // base mirage, etc. The page reads short and focused.
  if (
    args.modifierLinkCount === 0 &&
    !args.hasOperationalNotation &&
    args.recordCount === 0 &&
    !args.hasReferenceMedia
  ) {
    return 'sparse';
  }
  // Standard: everything in between. Most compound tricks land here.
  return 'standard';
}

// The family-endings chart: the two catch surfaces, then every public browse
// family, all measured now. A surface's bar counts the active tricks whose
// notation finishes on it, read from the last component of the same notation the
// dictionary rows show. A family's bar is measured from the same membership the
// family browse renders. The browse draws one card per member of a family's membership, and
// only for a family with more than two members, so a family's bar is its
// membership size under that floor: the same count the browse shows, without
// shaping every card to get it. A family below the floor gets no bar, as it gets
// no browse section, because a zero would read as a measurement. Measured per
// request, so a trick published or retired in the app moves its family's bar at
// once. Largest first, then by label, so the order is a property of the data.
function measureFamilyHistogram(): TopologyHistogramRow[] {
  const allRows = runSqliteRead('freestyleTricks.listAllWithPending', () =>
    freestyleTricks.listAllWithPending.all() as FreestyleTrickRowWithStatus[],
  );
  const active = allRows.filter(r => r.is_active === 1);
  let clipper = 0;
  let toe = 0;
  for (const r of active) {
    const last = (resolveOperationalNotationRaw(r.operational_notation) ?? '').split('>').pop()!.toUpperCase();
    if (/\bCLIP\b/.test(last)) clipper++;
    else if (/\bTOE\b/.test(last)) toe++;
  }
  const familyMap = buildFamilyMembershipMap(active);
  const families: TopologyHistogramRow[] = [];
  for (const family of publicDisplayFamilies()) {
    const members = familyMap.get(family.slug)?.length ?? 0;
    if (members > 2) families.push({ label: family.label, count: members, tier: 'family' });
  }
  families.sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label));
  return [
    { label: 'Clipper Stall', count: clipper, tier: 'surface' },
    { label: 'Toe Stall',     count: toe,     tier: 'surface' },
    ...families,
  ];
}

// Retired standalone nicknames that name exactly one canonical set. Barraging was
// a legacy name for the Furious set (the two-dex, +2 set), never a set or modifier
// of its own; its old modifier, trick, AND set URLs all redirect permanently to
// the Furious set page so the name keeps working without presenting a standalone
// identity. Maps the old slug to its canonical set slug.
const RETIRED_SET_NICKNAME_REDIRECTS: ReadonlyMap<string, string> = new Map([
  ['barraging', 'furious'],
]);

// A hand-authored modifier teaching page. A modifier carries no hashtag of its
// own: only a trick has one.
export type ModifierTeachingPageContent = ModifierFamilyPageContent;

// A canonical set with no active trick row: a set that migrated out of, or never
// entered, the trick corpus, so its set page is its one home. Pixie and fairy are
// active tricks as well as sets and keep both pages.
function isSetWithoutActiveTrick(slug: string): boolean {
  if (!findCanonicalSetBySlug(slug)) return false;
  const row = runSqliteRead('freestyleTricks.categoryBySlug', () =>
    freestyleTricks.categoryBySlug.get(slug) as { category: string | null; is_active: number } | undefined,
  );
  return !(row && row.is_active === 1);
}

// Where /freestyle/modifier/:slug redirects, or null to render the modifier page.
// A set is a launch system, not a modifier applied after launch, so its teaching
// home is the Set Encyclopedia: a set with an authored set page, a retired set
// nickname, and a set-only slug (a modifier registered in the set role with no
// active trick row, such as railing) all land on the set page. A ducking set that
// is registered as a body modifier (zulu, weaving) keeps its modifier page.
function modifierRouteTarget(slug: string): string | null {
  if (isSetFirstSlug(slug)) return `/freestyle/sets/${slug}`;
  const retiredSet = RETIRED_SET_NICKNAME_REDIRECTS.get(slug);
  if (retiredSet) return `/freestyle/sets/${retiredSet}`;
  if (isSetWithoutActiveTrick(slug)) {
    const row = runSqliteRead('freestyleTrickModifiers.getBySlug', () =>
      freestyleTrickModifiers.getBySlug.get(slug) as FreestyleTrickModifierRow | undefined,
    );
    if (row?.modifier_type === 'set') return `/freestyle/sets/${slug}`;
  }
  return null;
}

// The href for a modifier link: the page its route settles on, so no link hops
// through a redirect.
function modifierPageHref(slug: string): string {
  return modifierRouteTarget(slug) ?? `/freestyle/modifier/${slug}`;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface NotationExampleRow {
  name: string;
  notation: string;
  href: string | null;  // null when the dictionary shows no such trick
}

interface JobsNotationArticleContent {
  articleTitle: string;
  article: typeof JOBS_NOTATION_ARTICLE;
  firstExamples: NotationExampleRow[];
  modifierExamples: NotationExampleRow[];
  moreExamples: NotationExampleRow[];
}

export const freestyleService = {
  getRecordsPage(viewer: PersonLinkViewer): PageViewModel<FreestyleRecordsContent> {
    const rows = runSqliteRead('freestyleRecords.listPublic', () =>
      freestyleRecords.listPublic.all() as FreestyleRecordRow[],
    );

    const groups = groupByType(viewer, rows);
    const holderSet = new Set(rows.map(r => r.person_id ?? r.holder_name));
    const shapedRecords = groups.flatMap(g => g.records);
    const fearlessProgression = (runSqliteRead('freestyleRecords.listProgressionByTrickName', () =>
      freestyleRecords.listProgressionByTrickName.all(FEARLESS_RECORD_NAME) as FreestyleRecordRow[],
    )).map((row): FreestyleRecordProgressionStep => {
      const shaped = shapeFreestyleRecord(viewer, row);
      const standing = row.superseded_by == null
        && (PUBLIC_FREESTYLE_RECORD_CONFIDENCES as readonly string[]).includes(row.confidence);
      return {
        value:       shaped.countValue,
        holderName:  shaped.holderName,
        holderHref:  shaped.holderHref,
        year:        shaped.achievedDate ? shaped.achievedDate.slice(0, 4) : null,
        statusLabel: row.confidence === 'provisional' ? 'provisional' : standing ? 'current record' : null,
      };
    });
    const leaderRows = runSqliteRead('freestyleRecords.listLeaders', () =>
      freestyleRecords.listLeaders.all() as FreestyleLeaderRow[],
    );
    const leaderSegments = recordLeaderSegments(viewer, leaderRows);
    const curatorReviewCount = shapedRecords.filter(r => r.reviewNote != null).length;

    return {
      seo: {
        title: 'Trick Records',
        description:
          'Documented freestyle footbag trick achievements: the most consecutive completions of a trick, on record.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_records',
        title:      'Trick Records',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        introSegments: [
          { text: 'This page lists documented freestyle trick records. Records for consecutive kicks are listed separately on the ' },
          { text: 'Consecutives page', href: '/consecutives' },
          { text: '.' },
        ],
        leaderSegments,
        fearlessProgression,
        groups,
        totalRecords: rows.length,
        totalHolders: holderSet.size,
        curatorReviewCount,
      },
    };
  },

  /**
   * Combined typeahead suggestions: up to three family pages first (the broader
   * hub destinations, never many), then tricks filling the remainder of the
   * limit, the trick the query names in full ahead of the rest. Family items carry
   * `typeLabel`; trick items keep their exact shape, so the JSON change is purely
   * additive for the client.
   */
  getSearchSuggestions(query: string, limit = 10): Array<FreestyleFamilySearchResult | FreestyleTrickSearchResult> {
    const families = searchPublicFamilies(query, 3);
    const tricks = runTrickSearch(query, Math.max(limit - families.length, 1));
    return [...families, ...tricks];
  },

  getFreestyleTrickSearchPage(rawQuery: string): PageViewModel<FreestyleSearchContent> {
    const query = (rawQuery ?? '').trim();
    const hasQuery = query.length > 0;
    const tooShort = hasQuery && query.length < TRICK_SEARCH_MIN_LENGTH;
    const PAGE_LIMIT = 50;
    const familyResults = hasQuery && !tooShort ? searchPublicFamilies(query, 5) : [];
    const found = hasQuery && !tooShort ? runTrickSearch(query, PAGE_LIMIT + 1) : [];
    const hasMore = found.length > PAGE_LIMIT;
    const results = hasMore ? found.slice(0, PAGE_LIMIT) : found;
    return {
      seo: {
        title: hasQuery ? `Search: ${query}` : 'Search Tricks',
        description: 'Search the freestyle Trick Dictionary by trick name or alias.',
        // A parameterizable search-results surface is kept out of the index; the
        // trick, set, and modifier detail pages it links to carry the indexable
        // content and are listed in the sitemap.
        noindex: true,
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_search',
        title:      'Search Tricks',
        intro:      'Find a trick or family page by name.',
      },
      navigation: {
        breadcrumbs: [
          { label: 'Freestyle',        href: '/freestyle' },
          { label: 'Trick Dictionary', href: '/freestyle/tricks' },
          { label: 'Search' },
        ],
      },
      content: {
        query,
        hasQuery,
        tooShort,
        familyResults,
        hasFamilyResults: familyResults.length > 0,
        results,
        resultCount: results.length,
        hasMore,
        hasNoResults: hasQuery && !tooShort && familyResults.length === 0 && results.length === 0,
        nameArchiveHref: nameArchiveSearchHref(query),
        nameArchiveBlankHref: nameArchiveSearchHref(''),
      },
    };
  },

  /**
   * Build the trick-detail page view-model.
   *
   * The page never lists the trick's whole family. Related Tricks owns at most
   * six closest relatives a curator related to the trick (curated neighbours,
   * curated structural relatives, the stored reverse pair) plus the links to
   * the family's view and page, which own the family's membership. The trick's
   * own lineage is the opening's build path, not a list.
   * The page's opening carries two derived one-liners, `intuitionDelta` and
   * `buildPath`, both null for atoms and link-less tricks.
   *
   * Notation placement: every trick renders one universal notation card
   * (`trick-notation`) reading Movement notation -> Execution notation -> ADD,
   * the same for bases and derivatives.
   */
  getTrickDetailPage(
    rawSlug: string,
    viewer: TrickDetailViewer,
  ): PageViewModel<FreestyleTrickContent> {
    // An active canonical trick always renders at its own slug: the alias
    // override must not fire when the raw slug is itself an active trick, or an
    // alias row that shadows the slug would replace the trick's own page. Only
    // when the raw slug is not an active canonical row does a record or media
    // link's alias slug resolve to its canonical trick so the alias URL renders
    // the canonical page. getBySlug filters is_active = 1, so a row here means
    // the raw slug is an active canonical trick.
    const rawActiveRow = runSqliteRead('freestyleTricks.getBySlug', () =>
      freestyleTricks.getBySlug.get(rawSlug) as FreestyleTrickDetailRow | undefined,
    );
    let slug: string;
    if (rawActiveRow) {
      slug = rawSlug;
    } else {
      const aliasCanonical = runSqliteRead('freestyleTrickAliases.getCanonicalForAlias', () =>
        freestyleTrickAliases.getCanonicalForAlias.get(rawSlug) as { trick_slug: string } | undefined,
      );
      slug = aliasCanonical?.trick_slug ?? rawSlug;
    }

    // Every public record (current + superseded), so this trick can aggregate its
    // records across canonical + alias spellings below. publicRows is the
    // current-only view used for the hero-title lookup and the has-records set.
    const allPublicRows = runSqliteRead('freestyleRecords.listAllPublic', () =>
      freestyleRecords.listAllPublic.all() as FreestyleRecordRow[],
    );
    const publicRows = allPublicRows.filter(r => !r.superseded_by);

    // Also check dictionary for slug resolution (trick may have no records).
    // Reuse the raw-slug row when it was already an active canonical trick to
    // avoid a second lookup.
    const dictRow = rawActiveRow ?? runSqliteRead('freestyleTricks.getBySlug', () =>
      freestyleTricks.getBySlug.get(slug) as FreestyleTrickDetailRow | undefined,
    );

    // Match records to this trick by its canonical slug or any of its alias
    // slugs, so a record whose trick_name is spelled as an alias (e.g.
    // "2-Bag Juggle" for 2-bag-juggling) still lists on the canonical page.
    const aliasSlugs = runSqliteRead('freestyleTrickAliases.getAliasSlugsForTrick', () =>
      (freestyleTrickAliases.getAliasSlugsForTrick.all(slug) as { alias_slug: string }[]).map(a => a.alias_slug),
    );
    const matchSlugs = new Set<string>([slug, ...aliasSlugs]);
    const recordTrickName = publicRows.find(r => r.trick_name && matchSlugs.has(recordTrickNameToSlug(r.trick_name)))?.trick_name;
    // Display form of the canonical name for a dictionary trick (separators to
    // spaces, then title-cased, so "clipper-stall" reads "Clipper Stall", while a
    // genuine compound-adjective hyphen survives); null for a record-only page
    // that has no dictionary row.
    const canonicalDisplayName = dictRow ? trickDisplayName(dictRow.canonical_name) : null;
    const trickName = recordTrickName ?? canonicalDisplayName;

    if (!trickName) {
      throw new NotFoundError(`No freestyle trick found for slug: ${slug}`);
    }

    // The hero title and breadcrumb show the canonical trick name. When this is a
    // dictionary trick the canonical name wins: a matched competition record may
    // carry a folk name, an abbreviation, or the name of a specific variant (the
    // op-side "Infinity" for butterfly), and it still lists on the page, but it
    // must never retitle the canonical trick. Only a record-only page (no
    // dictionary row) falls back to the record-derived name. A trailing side
    // qualifier ("(op)", "(ss)", ...) stays on the slug and on `trickName` (the
    // record-lookup key) but reads as jargon in a heading, so it is stripped here.
    const displayTrickName = stripDisplaySideQualifier(canonicalDisplayName ?? trickName);

    // All records for this trick (current + superseded), ordered by value DESC.
    // Aggregate every public record whose trick_name canonicalizes to this trick's
    // canonical slug or any of its alias slugs, so records filed under multiple
    // alias spellings of one trick (Alpine PLO and Weaving Magellan both resolve to
    // Puck) all list here. Dedup by durable record id, never by name or canonical
    // slug, so two distinct records under the same canonical trick both survive.
    const trickRecordsById = new Map<string, FreestyleRecordRow>();
    for (const r of allPublicRows) {
      if (r.trick_name && matchSlugs.has(recordTrickNameToSlug(r.trick_name))) {
        trickRecordsById.set(r.id, r);
      }
    }
    // Highest count first; a record whose value is a text follows the counted ones.
    const allTrickRows = [...trickRecordsById.values()]
      .sort((a, b) => (b.value_numeric ?? -1) - (a.value_numeric ?? -1));

    const currentRows = allTrickRows.filter(r => !r.superseded_by);
    // Every record here resolves to this trick, by its slug or an alias, so its
    // table shows this trick's ADD; a record-only page has none to show.
    const pageTrickAddsValue = dictRow?.adds != null && /^\d+$/.test(String(dictRow.adds))
      ? Number(dictRow.adds)
      : null;
    const pageTrickAdds = pageTrickAddsValue === null ? undefined : () => pageTrickAddsValue;
    const earlierRows = allTrickRows.filter(r => r.superseded_by);
    // A record's name is never a link here: the reader is already on its trick's page.
    const shapeRow = (r: FreestyleRecordRow, statusLabel: string | null): FreestyleTrickRecordRowViewModel => (
      { ...shapeFreestyleRecord(viewer, r, undefined, pageTrickAdds), trickHref: null, statusLabel });
    const trickRecordRows: FreestyleTrickRecordRowViewModel[] = [
      ...currentRows.map(r => shapeRow(r, null)),
      ...earlierRows.map(r => shapeRow(r, 'Earlier record')),
    ];
    // One trick can hold records under several of its names (one per side, say), and
    // two of them read alike unless each says which name it was set under.
    const showRecordTrickNames =
      new Set(allTrickRows.map(r => r.trick_name?.trim().toLowerCase())).size > 1;

    const topValue = currentRows[0] ? recordCountValue(currentRows[0]) : null;

    // Load all tricks and all modifiers for composition computation in shapeDictEntry
    const allDictRows = runSqliteRead('freestyleTricks.listAll', () =>
      freestyleTricks.listAll.all() as FreestyleTrickRow[],
    );
    const allModifierRows = runSqliteRead('freestyleTrickModifiers.listAll', () =>
      freestyleTrickModifiers.listAll.all() as FreestyleTrickModifierRow[],
    );
    // Every modifier link across the active dictionary, for the structural-
    // neighbors adjacency layer (it reconstructs each trick's operator multiset
    // from these triples to compute the ±1-operator relation).
    const allModifierLinks = runSqliteRead('freestyleTrickModifiers.listAllModifierLinks', () =>
      freestyleTrickModifiers.listAllModifierLinks.all() as FreestyleModifierLinkPairRow[],
    );

    const aliasTextsFromTable = dictRow
      ? runSqliteRead('freestyleTrickAliases.getAliasTextsForTrick', () =>
          (freestyleTrickAliases.getAliasTextsForTrick.all(dictRow.slug) as { alias_text: string }[])
            .map(a => a.alias_text),
        )
      : [];
    const dictEntry = dictRow
      ? shapeDictEntry(dictRow, allDictRows, allModifierRows, aliasTextsFromTable)
      : null;

    // Family-context resolution. The family chip and family links must agree
    // with the family-view browse: resolve the row to the public family it
    // renders under, not the raw trick_family. Sub-labels fold to the family
    // whose terminal they conserve; labels that are not families (catch
    // surfaces, modifier ecosystems, sparse lineages) resolve to null, so the
    // page names no misleading "<label> family". The family override column
    // takes precedence over trick_family, which is never overwritten.
    const effectiveFamilySlug = dictRow ? effectiveFamilyOf(dictRow) : null;

    const hasRecords       = currentRows.length > 0;
    const trickTag         = slugToHashtag(slug);
    const seoTitle         = `Trick ${trickTag}`;
    // A structural-placeholder description (formula backfill or thin
    // restatement) must not leak into the meta description; fall back to the
    // generic line. Same policy as the on-page About block.
    const seoDescriptionBody = dictEntry?.description
      && !isDescriptionStructuralPlaceholder(dictEntry.description)
        ? dictEntry.description
        : 'Freestyle footbag trick reference.';
    // The meta description names the trick as the heading does: a matched
    // record's folk or variant name (Infinity on butterfly) never retitles it.
    const topValueSentence = topValue === null
      ? ''
      : ` Current record: ${topValue}${typeof topValue === 'number' ? ' kicks' : ''}.`;
    const seoDescription   = hasRecords
      ? `Freestyle footbag passback records for ${displayTrickName}.${topValueSentence}`
      : `${displayTrickName}: ${seoDescriptionBody}`;

    return {
      seo: {
        title:       seoTitle,
        description: seoDescription,
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_trick_detail',
        title:      displayTrickName,
      },
      navigation: {
        breadcrumbs: [
          { label: 'Freestyle', href: '/freestyle' },
          { label: 'Trick Dictionary', href: '/freestyle/tricks' },
          { label: displayTrickName },
        ],
      },
      content: (() => {
        // Load modifier_links once; consumed by both notationGrammar (editorial
        // decomposition table) and the hero quick-stat formula.
        const modifierLinks: FreestyleTrickModifierLinkDetailRow[] = dictRow
          ? runSqliteRead('freestyleTrickModifiers.listLinksByTrickSlug', () =>
              freestyleTrickModifiers.listLinksByTrickSlug.all(slug) as FreestyleTrickModifierLinkDetailRow[],
            )
          : [];

        // The hero surfaces (formula, decomposition strip, modifier layering)
        // show the base trick as prose, so resolve its canonical display name
        // once here; the machine base_trick slug stays the identity/lookup key.
        // A compound base without a dictionary row falls back to the slug with
        // separators read as spaces, so an underscore slug never renders.
        const heroBaseName: string | null = dictEntry?.baseTrick
          ? (allDictRows.find(r => r.slug === dictEntry.baseTrick)?.canonical_name
              ?? dictEntry.baseTrick.replace(/[-_]+/g, ' '))
          : null;

        // Load all (modifier, trick) pairs once and build a Map for
        // parallel + substitution shaping. Reuses an existing prepared
        // statement (listTricksByModifier); no new query needed.
        const allLinkRows = runSqliteRead('freestyleTrickModifiers.listTricksByModifier', () =>
          freestyleTrickModifiers.listTricksByModifier.all() as FreestyleTrickModifierLinkRow[],
        );
        const modifierLinkMap = buildModifierLinkMap(allLinkRows);
        const currentTrickMods: ModifierLinkInfo[] =
          dictRow ? (modifierLinkMap.get(slug) ?? []) : [];
        // The links every ADD breakdown on this page sums: a modifier the base
        // already carries is left out when its ADD already counts it, which
        // the stored totals decide (linksBeyondBase).
        const addsOf = (value: string | null | undefined): number | null =>
          value != null && /^\d+$/.test(value) ? Number(value) : null;
        const breakdownLinks = linksBeyondBase(
          modifierLinks,
          slug,
          dictRow?.base_trick ?? null,
          modifierLinkMap,
          addsOf(allDictRows.find(r => r.slug === dictRow?.base_trick)?.adds),
          addsOf(dictRow?.adds),
        );

        // Load all curator-tagged media for this trick once. Split by each
        // clip's content-type tag:
        //   - tutorialMedia: tagged #tutorial
        //   - demoMedia: every other clip
        //   - dropped (#record): renders in the Passback Records table below
        //     instead, to avoid duplicating record-clip data
        const allRefMedia = runSqliteRead('media.listMediaByTrickTag', () =>
          media.listMediaByTrickTag.all(`#${slug}`) as TrickRefMediaRow[],
        );
        // Batch-load hashtag chips for every reference-media row in one round-trip.
        // Builds mediaId → raw-tag-array map; shapeReferenceMedia applies the
        // browse-surface suppression policy.
        const tagRows = allRefMedia.length > 0
          ? runSqliteRead('media.queryCuratorMediaTags',
              () => queryCuratorMediaTags(allRefMedia.map(r => r.id)))
          : [];
        const tagsByMediaId = new Map<string, string[]>();
        for (const t of tagRows) {
          const arr = tagsByMediaId.get(t.media_id);
          if (arr) arr.push(t.tag_display);
          else tagsByMediaId.set(t.media_id, [t.tag_display]);
        }
        // Reference media tagged with the trick (curator clips + member uploads).
        // Every tagged clip counts as the trick's media, whatever its source: it
        // sits in the trick's gallery, so the hashtag and the gallery link are
        // honest about what a visitor will find there. A record-source clip is
        // counted but not bucketed, because it renders in the Passback Records
        // table below and would otherwise appear on the page twice.
        const tutorialMedia: TrickReferenceMediaItem[] = [];
        const demoMedia: TrickReferenceMediaItem[] = [];
        let refMediaCount = 0;
        const trickTags = allRefMedia.length > 0 ? dictionaryTrickTags() : new Set<string>();
        for (const r of allRefMedia) {
          const clipTags = tagsByMediaId.get(r.id) ?? [];
          refMediaCount++;
          if (clipTags.includes('#record')) continue;
          const shaped = shapeReferenceMedia(r, clipTags, trickTags);
          // A clip is a tutorial only if it says so. Anything else is a
          // demonstration, including a clip carrying no content-type tag: the
          // instructional claim is the one that has to be made rather than
          // assumed, and this is also what the dictionary index reads, so the
          // two surfaces agree.
          if (clipTags.includes('#tutorial')) {
            tutorialMedia.push(shaped);
          } else {
            demoMedia.push(shaped);
          }
        }
        const hasReferenceMedia = refMediaCount > 0;
        // The trick's full gallery is the dynamic tag-set gallery for its
        // canonical slug. The token rides as a locked context (matching
        // club/event/member gallery links) so it renders non-removable in the
        // gallery's filter bar.
        const referenceGalleryHref = hasReferenceMedia
          ? `/media/browse?context=${encodeURIComponent(slug)}`
          : null;

        const familySlug = effectiveFamilySlug;
        const familyName = familySlug
          ? (familyLabels().get(familySlug)
             ?? (familySlug.charAt(0).toUpperCase() + familySlug.slice(1).replace(/[-_]/g, ' ')))
          : null;
        // Families beyond the primary one: branch->root containment (a branch
        // family's parent root, via familyWithAncestors). Lets a multi-family trick (e.g. a torque-family
        // trick, also an osis member) echo on its own page what By-family browse
        // already shows.
        // Family display tier (current editorial standard, reversible): a Minor
        // Lineage is shown with a muted qualifier rather than as a first-class
        // family. Derived live from descendant count; trick_family is untouched.
        const familyIsMinorLineage = (fam: string): boolean =>
          familyTier(fam) === 'minor-lineage';

        const additionalFamilies: { label: string; slug: string; isMinorLineage: boolean; href: string }[] = (() => {
          if (!effectiveFamilySlug) return [];
          const extras = new Set<string>(familyWithAncestors(effectiveFamilySlug));
          extras.delete(effectiveFamilySlug);
          return [...extras].map(fam => {
            const label = familyLabels().get(fam)
              ?? (fam.charAt(0).toUpperCase() + fam.slice(1).replace(/[-_]/g, ' '));
            return { label: `${label} Family`, slug: fam, isMinorLineage: familyIsMinorLineage(fam), href: `/freestyle/tricks?family=${encodeURIComponent(fam)}` };
          });
        })();

        // The curated movement neighbourhoods (kick/stall pairs, dex-kick
        // variants, surface stalls, the swing-element pair) lead the closest
        // relatives. Only the curated `neighborhood` rule is read here; the
        // family / modifier-prefix / parent / grandparent rules are never shown,
        // since the family view and the progression own those relationships.
        const neighbours: FreestyleRelatedTrick[] = dictRow
          ? buildRelatedTricks(dictRow, allDictRows).filter(r => r.rule === 'neighborhood')
          : [];
        const isSwingElement = slug === 'pendulum' || slug === 'rake';
        const isHeldDelayLegover =
          slug === 'wrap' || slug === 'walk_over' || slug === 'hop_over' || slug === 'eclipse';
        const closestRelativesNote = neighbours.length === 0 ? null
          : isSwingElement
            ? 'Completed by the swing action itself; the terminal is open (stall, kick, hand catch, or a follow-on trick).'
            : isHeldDelayLegover
              ? 'Continuous-control held-stall leg-over lineage. Walk-over is the Stepping variant, Hop-over the jumping variant, and Eclipse the airborne extension.'
              : null;

        // Quantity ladder (same base, increasing repetition count). Cross-family;
        // never re-homes trick_family. A member with no page keeps its rung, since
        // the ladder counts repetitions, named without a link; a rung states an ADD
        // only where the trick has a number.
        const quantityLadder: FreestyleQuantityLadderView | null = (() => {
          const lad = quantityLadderFor(slug);
          if (!lad) return null;
          return {
            ladderLabel: lad.label,
            rationale:   lad.rationale,
            steps: lad.members.map(m => {
              const row = allDictRows.find(r => r.slug === m);
              return {
                label:      trickDisplayName(row ? row.canonical_name : m),
                slug:       row ? m : null,
                detailHref: row ? `/freestyle/tricks/${m}` : null,
                addLabel:   row && parseAddNumeric(row.adds) !== null ? `${row.adds} ADD` : null,
                isCurrent:  m === slug,
                present:    !!row,
              };
            }),
          };
        })();

        // Derived relocations of the retired Mechanical Delta + Progressive
        // A compact parent-delta line and a base-chain build path, both rendered
        // in the page's opening. Both are derived from base_trick + modifier
        // links, so they cover every modifier-composed compound, not only
        // curated flagship pages.
        // No generated opening sentence is shaped here: a page whose stored
        // description is empty or hidden as a placeholder opens with nothing
        // rather than a sentence assembled from the trick's parts.
        const { derivedDelta, derivedBuildPath } = ((): { derivedDelta: string | null; derivedBuildPath: string | null } => {
          if (!dictRow || !dictRow.base_trick || dictRow.base_trick === dictRow.slug) {
            return { derivedDelta: null, derivedBuildPath: null };
          }
          const rowBySlug = new Map(allDictRows.map(r => [r.slug, r] as const));
          const modsBySlug = new Map<string, string[]>();
          for (const l of allModifierLinks) {
            const arr = modsBySlug.get(l.trick_slug) ?? [];
            arr.push(l.modifier_slug);
            modsBySlug.set(l.trick_slug, arr);
          }
          const nameOf = (s: string): string => trickDisplayName(rowBySlug.get(s)?.canonical_name ?? s);
          const thisMods = modsBySlug.get(dictRow.slug) ?? [];
          const parentMods = [...(modsBySlug.get(dictRow.base_trick) ?? [])];
          // Modifiers this trick adds over its immediate parent (multiset diff).
          const addedMods = thisMods.filter(m => {
            const i = parentMods.indexOf(m);
            if (i >= 0) { parentMods.splice(i, 1); return false; }
            return true;
          });
          // Base chain, root-first, excluding self.
          const ancestors: string[] = [];
          const seen = new Set<string>([dictRow.slug]);
          let cur: string | null = dictRow.base_trick;
          while (cur && !seen.has(cur) && rowBySlug.has(cur)) {
            seen.add(cur);
            ancestors.unshift(nameOf(cur));
            const next: string | null = rowBySlug.get(cur)!.base_trick;
            cur = next && next !== cur ? next : null;
          }
          const thisName = trickDisplayName(dictRow.canonical_name);
          const hasBuildPath = !!(addedMods.length && ancestors.length);
          return {
            // The path adds only what this trick adds to its parent: the chain
            // already names the parent, and with it the operators the parent
            // carries. Suppress the parent-delta line when a build path is
            // shown: a "Compared with X, this adds Y and Z" line would only
            // repeat that same modifier list.
            // Keep the delta only when there is no build path, where it is the
            // sole structural line rather than a duplicate of How it's built.
            derivedDelta: addedMods.length && !hasBuildPath
              ? `Compared with ${nameOf(dictRow.base_trick)}, ${thisName} adds ${addedMods.join(' and ')}.`
              : null,
            derivedBuildPath: hasBuildPath
              ? `${ancestors.join(' → ')} → + ${addedMods.join(' + ')} = ${thisName}`
              : null,
          };
        })();

        // The closest relatives never repeat a trick the relative-side variants
        // or the quantity ladder already name, and read by display name, as
        // the page title does.
        const relativeSideVariants = dictRow ? buildRelativeSideVariants(dictRow, allDictRows) : null;
        const shownElsewhere = new Set<string>([
          ...(relativeSideVariants?.variants ?? []).map(v => v.slug),
          ...(quantityLadder?.steps ?? []).flatMap(s => (s.slug ? [s.slug] : [])),
        ]);
        const closestRelatives = dictRow
          ? buildClosestRelatives(dictRow, allDictRows, {
              neighbours: neighbours.map(n => ({ slug: n.slug, reason: n.ruleLabel })),
              exclude:    shownElsewhere,
            }).map(r => ({ ...r, canonicalName: trickDisplayName(r.canonicalName) }))
          : [];

        const shaped = {
          trickName: displayTrickName,
          slug,
          pronunciation: dictRow?.pronunciation ?? null,
          trickTag,
          records:          trickRecordRows,
          showRecordTrickNames,
          recordCount:      currentRows.length,
          topValue,
          dictEntry,
          familyChip:       familySlug
            ? { label: `${familyName} Family`, slug: familySlug, isMinorLineage: familyIsMinorLineage(familySlug), href: `/freestyle/tricks?family=${encodeURIComponent(familySlug)}` }
            : null,
          additionalFamilies,
          closestRelatives,
          closestRelativesNote,
          familyBrowse: familySlug
            ? { label: `Browse All ${familyName} Family Tricks`, href: familyBrowseHref(familySlug) }
            : null,
          familyPage: (() => {
            const href = familySlug ? familyPageHref(familySlug) : null;
            return href ? { label: `About the ${familyName} Family`, href } : null;
          })(),
          relativeSideVariants: relativeSideVariants && {
            ...relativeSideVariants,
            variants: relativeSideVariants.variants.map(v => ({ ...v, canonicalName: trickDisplayName(v.canonicalName) })),
          },
          observationalNotes: [...observationalNotesFor(slug)],
          // Terminal-derived cohort (curated): on a terminal atom that is not a
          // public family, the cross-family "what lands here" list. A terminal
          // that IS a family carries no such list; its family view lists it.
          terminalDerived: ((): TerminalDerivedView | null => {
            // allDictRows (listAll) is already is_active = 1, so an inactive
            // member simply drops out. The curated order is the position column.
            const tricks = allDictRows
              .filter(r => r.terminal_cohort === slug)
              .sort((a, b) => (a.terminal_cohort_position ?? 0) - (b.terminal_cohort_position ?? 0))
              .map(r => ({ canonicalName: trickDisplayName(r.canonical_name), detailHref: `/freestyle/tricks/${r.slug}`, addLabel: parseAddNumeric(r.adds) === null ? null : `${r.adds} ADD` }));
            return tricks.length ? { tricks } : null;
          })(),
          intuitionDelta: derivedDelta,
          buildPath:      derivedBuildPath,
          quantityLadder,
          // The same modifiers the Structural Facts block shows: the trick's own
          // links, or the curator-published operator when it has none, so the
          // two never disagree about whether a trick carries a modifier.
          symbolicEducationCtas:   dictRow
            ? buildSymbolicEducationCtas({
                slug,
                baseTrick:     dictRow.base_trick,
                modifierSlugs: (currentTrickMods.length > 0
                  ? currentTrickMods
                  : deriveModifierLinksFromOperator(dictRow.formula_operator, allModifierRows)
                ).map(m => m.slug),
                familyPageHrefOf: familyPageHref,
              })
            : [],
          structuralFacts: (() => {
            if (!dictRow) return null;
            // Folk-named compounds with no DB modifier links fall back to the
            // curator-published operator so the block still shows their modifiers.
            const modsForFacts = currentTrickMods.length > 0
              ? currentTrickMods
              : deriveModifierLinksFromOperator(dictRow.formula_operator, allModifierRows);
            const facts = buildStructuralFacts(
              { slug: dictRow.slug, base_trick: dictRow.base_trick, trick_family: dictRow.trick_family, category: dictRow.category, operational_notation: dictRow.operational_notation },
              dictEntry?.isBase ?? false,
              modsForFacts,
              s => allDictRows.find(r => r.slug === s)?.canonical_name ?? null,
              ms => allModifierRows.find(r => r.slug === ms)?.modifier_name ?? null,
              ms => allModifierRows.find(r => r.slug === ms)?.beginner_note ?? null,
            );
            return facts.hasAny ? facts : null;
          })(),
          tutorialMedia,
          demoMedia,
          hasReferenceMedia,
          referenceGalleryHref,
          referenceGalleryLabel: referenceGalleryHref ? 'View Trick Gallery' : null,
          notationGrammar: viewer.isMaintainer && dictRow
            ? shapeNotationGrammar(
                dictRow,
                new Map(allDictRows.map(r => [r.slug, r])),
                modifierLinks,
              )
            : null,
          sectionSubtitles: {
            movementNotation:  dictRow?.movement_notation_subtitle ?? null,
            executionNotation: dictRow?.execution_notation_subtitle ?? null,
          },
          aboutDerivatives: dictRow?.about_derivatives ?? null,
          aboutNamingNote:  dictRow?.about_naming_note ?? null,
          reviewNotice: shapeReviewNotice(dictRow?.review_aspect ?? null),
          notationDisplay: (() => {
            if (!dictRow) return null;
            // Rendering hygiene: when the Movement (JOB) string is byte-identical
            // to the Execution (operational) string, the two notation blocks would
            // render the same tokens. Suppress the Movement block; the Execution
            // block carries the notation. The underlying data is left untouched.
            const movementRaw = (dictRow.notation ?? '').trim();
            const execRaw = (resolveOperationalNotationRaw(dictRow.operational_notation) ?? '').trim();
            if (movementRaw && execRaw && movementRaw === execRaw) return null;
            // The same hygiene against the far more common tautology: for most
            // tricks the stored Movement string is the trick's own name, so the
            // section renders a heading, a subtitle and a code block that repeat
            // the h1 the reader just read. It earns its place only where the
            // notation actually says something the name does not.
            const squash = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
            if (movementRaw && squash(movementRaw) === squash(dictRow.canonical_name)) return null;
            return shapeNotationDisplay(
              dictRow.notation,
              buildNotationLookupContext(
                allDictRows,
                allModifierRows,
                runSqliteRead('freestyleTrickAliases.listAll', () =>
                  freestyleTrickAliases.listAll.all() as FreestyleTrickAliasRow[],
                ),
              ),
            );
          })(),
          operationalNotation: (() => {
            // Shape into role-classified tokens for the trick-detail template.
            // Null when the row carries no operational notation; the section
            // then omits entirely. shapeOperationalNotationDisplay handles
            // null/empty/whitespace-only input safely. The optional
            // curator-authored sourceNote (provenance/citation line) renders
            // only when the operational_notation_source column is populated.
            const opNotationRaw = resolveOperationalNotationRaw(dictRow?.operational_notation);
            const display = shapeOperationalNotationDisplay(opNotationRaw);
            if (!display) return null;
            const rawSource = dictRow?.operational_notation_source;
            const sourceNote = rawSource && rawSource.trim() ? rawSource.trim() : null;
            return { raw: display.raw, tokens: display.tokens, sourceNote };
          })(),
          executionNotationLabel: EXAMPLE_EXECUTION_SLUGS.has(slug)
            ? 'Example Execution'
            : 'Execution Notation',
          executionNotationCaption: EXAMPLE_EXECUTION_SLUGS.has(slug)
            ? 'One common execution; the entry surface can vary.'
            : null,
          // Fully spelled-out operational chain for entries whose Execution
          // notation uses a named-set shorthand (e.g. '(railing set)'). Shown on
          // the trick page below the shorthand tokens; null when absent or
          // identical to the displayed form.
          executionExpanded: (() => {
            const expanded = (dictRow?.expanded_notation ?? '').trim();
            if (!expanded) return null;
            const opRaw = (resolveOperationalNotationRaw(dictRow?.operational_notation) ?? '').trim();
            return expanded === opRaw ? null : expanded;
          })(),
          ux2Pilot: shapeUx2PilotFromRow(dictRow, currentRows.length),
          densityTier: classifyDensityTier({
            modifierLinkCount: dictEntry?.appliedModifiers?.length ?? 0,
            hasSemanticNotation: !!(dictRow?.notation && dictRow.notation.trim()),
            hasOperationalNotation: !!(
              dictRow?.operational_notation && dictRow.operational_notation.trim()
            ),
            recordCount: currentRows.length,
            hasReferenceMedia,
            hasUx2Prose: shapeUx2PilotFromRow(dictRow, currentRows.length) !== null,
          }),
          hasMediaBlock:
            hasReferenceMedia ||
            shapeUx2PilotFromRow(dictRow, currentRows.length) !== null,
          heroFormula: dictEntry
            ? buildHeroFormula(
                dictEntry.canonicalName,
                dictEntry.isModifier,
                breakdownLinks,
                dictEntry.baseTrick,
                heroBaseName,
                dictEntry.baseTrickAdds,
                dictEntry.adds,
              )
            : null,
          heroDecomposition: dictEntry
            ? buildHeroDecomposition(
                breakdownLinks,
                dictEntry.baseTrick,
                heroBaseName,
                dictEntry.isModifier,
              )
            : null,
          modifierLayering: dictEntry
            ? buildModifierLayering(
                breakdownLinks,
                dictEntry.baseTrick,
                heroBaseName,
                dictEntry.baseTrickAdds,
                dictEntry.adds,
                dictEntry.isModifier,
              )
            : null,
          hasModifierLinks: modifierLinks.length > 0,
          parallelTricks: dictRow
            ? buildParallelTricks(dictRow, allDictRows, modifierLinkMap)
            : [],
          substitutions: dictRow
            ? buildSubstitutions(
                dictRow,
                currentTrickMods,
                allDictRows,
                modifierLinkMap,
              )
            : [],
          ...(() => {
            // First-class trick cohort. Two gates: convergence-rule pass
            // AND cohort-tier membership (FIRST_CLASS_TIER_1 ∪
            // FIRST_CLASS_TIER_2 via isFirstClass helper). The flag drives
            // first-class-only surfaces elsewhere on the page; the notation
            // card itself is now universal.
            const modifierBonusTable = new Map<string, { add_bonus: number; add_bonus_rotational: number }>();
            for (const row of allModifierRows) {
              modifierBonusTable.set(row.slug, {
                add_bonus:            row.add_bonus,
                add_bonus_rotational: row.add_bonus_rotational,
              });
            }
            const modifierSlugs = breakdownLinks.map(l => l.modifier_slug);
            const baseRow = dictRow?.base_trick
              ? allDictRows.find(r => r.slug === dictRow.base_trick)
              : null;
            const baseAddNum = baseRow?.adds != null && baseRow.adds !== ''
              ? Number(baseRow.adds)
              : null;
            const convergence = assertFirstClassConvergence(
              slug,
              dictRow ?? null,
              modifierSlugs,
              modifierBonusTable,
              baseAddNum,
            );
            const firstClassPasses =
              convergence.status === 'first-class'
              && isFirstClass(slug);
            // The ADD derivation renders in the unified notation card for every
            // trick that has one — bases, derivatives, and the core atoms (whose
            // atomic flag-decomposition, e.g. spin(1) + xbod(1) + stall(1), is a
            // real breakdown). shapeTrickAddAnalysis returns null when no formula
            // exists, so the line simply omits.
            const isAtomicTrick = dictRow?.base_trick === slug && modifierSlugs.length === 0;
            const trickAddNum = dictRow?.adds != null && dictRow.adds !== ''
              ? Number(dictRow.adds)
              : null;
            const linkDerivation = baseRow && baseAddNum !== null && trickAddNum !== null
              && dictRow?.base_trick && dictRow.base_trick !== slug && breakdownLinks.length
              ? {
                totalAdd:        trickAddNum,
                baseDisplayName: baseRow.canonical_name,
                baseAdds:        baseAddNum,
                links:           breakdownLinks.map(l => ({
                  name:     allModifierRows.find(m => m.slug === l.modifier_slug)?.modifier_name
                            ?? l.modifier_slug,
                  addBonus: modifierBonusTable.get(l.modifier_slug)?.add_bonus ?? 0,
                })),
              }
              : undefined;
            const addAnalysis = shapeTrickAddAnalysis(dictRow ?? { slug, adds: null, add_derivation: null }, isAtomicTrick, linkDerivation);
            return {
              isFirstClass: firstClassPasses,
              addAnalysis,
            };
          })(),
          transform: (() => {
            // Reverse-pair formula: populated only for a trick whose curator
            // has named the trick it reverses (reverse_pair_base). The formula
            // writes the base in notation form, its slug with hyphens; the link
            // carries the base's display name, and the ADD is the base's own.
            const baseSlug = dictRow?.reverse_pair_base ?? null;
            if (!baseSlug) return null;
            const base = allDictRows.find(r => r.slug === baseSlug);
            const baseAdd = base?.adds != null ? Number.parseInt(base.adds, 10) : NaN;
            if (!base || !Number.isFinite(baseAdd)) return null;
            return {
              expression:    `rev(0) + ${base.slug.replace(/_/g, '-')}`,
              baseSlug:      base.slug,
              baseName:      trickDisplayName(base.canonical_name),
              baseHref:      `/freestyle/tricks/${base.slug}`,
              baseAdd,
              totalAdd:      baseAdd,  // rev(0) is +0 ADD
              rev0Explainer: REV_ZERO_EXPLAINER,
            };
          })(),
        };
        // The About section renders only when one of its rows has something to
        // show; each term mirrors one row of the About partial, so a trick with
        // none of them (no displayed description, base, build path, aliases or
        // notes) carries no empty heading.
        const d = shaped.dictEntry;
        const aboutHasContent = !!d && (
          !!d.description
          || (!!shaped.ux2Pilot?.shortDescription && !shaped.ux2Pilot.summaryFitsHero)
          || d.isModifier
          || !!shaped.buildPath
          || (!!d.baseTrick && !shaped.modifierLayering)
          || d.aliases.length > 0
          || !!shaped.aboutDerivatives
          || !!shaped.aboutNamingNote
          || !!shaped.intuitionDelta
          || !!d.familyNote
        );
        // Related Tricks holds the closest relatives, the outside-source notes,
        // the teaching-page links and the family links, so it renders when any
        // of them has something to show.
        const hasRelatedSection = shaped.closestRelatives.length > 0
          || shaped.observationalNotes.length > 0
          || shaped.symbolicEducationCtas.length > 0
          || shaped.familyBrowse !== null
          || shaped.additionalFamilies.length > 0;
        return { ...shaped, aboutHasContent, hasRelatedSection };
      })(),
    };
  },

  getFreestyleCompetitionPage(viewer: PersonLinkViewer): PageViewModel<FreestyleCompetitionContent> {
    // Competition formats: static beginner prose.
    const formats: FreestyleFormatViewModel[] = COMPETITION_FORMATS.map(f => ({
      key:   f.key,
      name:  f.name,
      blurb: f.blurb,
    }));

    // World champions: wins at World Championship events.
    const championRows = runSqliteRead('freestyleCompetition.listWorldChampions', () =>
      freestyleCompetition.listWorldChampions.all() as FreestyleWorldChampionRow[],
    );
    const worldChampions: FreestyleMilestoneEntry[] = championRows.map((r, i) => {
      const country = personLocation(null, null, r.country)?.text ?? null;
      return {
        rank: i + 1, name: r.person_name, country,
        value: r.world_titles, detail: country ?? '',
        profileHref: personHref(viewer, {
          memberSlug: r.member_slug, memberIsHonoree: r.member_is_honoree,
          personId: r.person_id, personHasPublicPage: r.person_has_public_page,
        }),
      };
    });

    return {
      seo: {
        title: 'Freestyle Competition',
        description:
          'Freestyle footbag competition formats and the players with the most world titles.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_competition',
        title:      'Freestyle Competition',
        intro:
          'The judged freestyle formats and the players with the most world titles.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        opening: [
          { text: 'Freestyle results are documented from 1980 onward. Unfamiliar terms are explained in the ' },
          { text: 'Freestyle Glossary', href: '/freestyle/glossary' },
          { text: '.' },
        ],
        formatsIntro:
          'The judged formats you will see across documented freestyle results. Each is a ' +
          'different test of skill, from choreographed routines to single best-trick contests.',
        worldTitlesIntro: 'Wins at events documented as World Championships.',
        formats,
        worldChampions,
        dataNote: 'Freestyle singles only, from documented World Footbag Championships ' +
                  'results. Intermediate and novice divisions are not counted.',
      },
    };
  },

  getFreestylePartnershipsPage(viewer: PersonLinkViewer): PageViewModel<FreestylePartnershipsContent> {
    const rows = runSqliteRead('freestylePartnerships.listTopPartnerships', () =>
      freestylePartnerships.listTopPartnerships.all() as FreestylePartnershipRow[],
    );

    function shapePartnership(r: FreestylePartnershipRow): FreestylePartnershipViewModel {
      const first = r.first_year;
      const last = r.last_year;
      let span: string | null = null;
      if (first !== null && last !== null) {
        span = first === last ? String(first) : `${first}–${last}`;
      }
      return {
        ...shapePartnershipPair(viewer, r),
        appearanceCount: r.appearance_count,
        winCount:        r.win_count,
        podiumCount:     r.podium_count,
        yearSpan:        span,
      };
    }

    const allRanked = rows.map(shapePartnership);

    return {
      seo: {
        title: 'Freestyle Partnerships',
        description: 'Freestyle doubles pairs ranked by how often they competed together.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_partnerships',
        title:      'Freestyle Partnerships',
        intro:      'Freestyle doubles pairs ranked by how often they competed together.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Competition', href: '/freestyle/competition' }],
      },
      content: {
        allRanked,
        totalShown: allRanked.length,
        dataNote: 'Only documented freestyle doubles results are counted.',
      },
    };
  },

  getFreestyleHistoryPage(): PageViewModel<HistoryNarrative> {
    return {
      seo: {
        title: 'Freestyle History',
        description:
          'How freestyle footbag evolved from a handful of tricks into a movement language, ' +
          'with names, notation, classification, and the institutions that preserved it.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_history',
        title:      'Freestyle History',
        intro:      'How freestyle became a language.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: HISTORY_NARRATIVE,
    };
  },

  /**
   * Build the trick-dictionary index view-model.
   *
   * `view` selects the browse lens (family / category / topology / add / …) and
   * Outside the family view, `family` narrows the dictionary to a single
   * family (the hashtag-click filter). In the family, set and modifier views,
   * `family`, `set` and `modifier` instead name the one group the view shows;
   * without one each view opens on its first group in stored order, and a
   * named group the view does not render throws NotFoundError.
   *
   * The ADD view shows one level at a time, each level alphabetical. `addTier` (the numeric
   * /freestyle/tricks/:add path segment) names the level, and that numeric
   * path is the canonical public URL for it; without one, the ADD view opens
   * on the lowest documented level. NO_ADD_TIER names the last level, the tricks
   * whose ADD is not set. A tier with no documented tricks throws NotFoundError,
   * like an unknown trick slug.
   */
  getFreestyleTricksIndexPage(
    family?: string,
    view?: string,
    addTier?: DictionaryAddTier,
    set?: string,
    modifier?: string,
  ): PageViewModel<FreestyleTricksIndexContent> {
    // Active + pending external rows. Pending rows surface as labeled
    // placeholders; they never claim canonical status.
    const allRowsUnfiltered = runSqliteRead('freestyleTricks.listAllWithPending', () =>
      freestyleTricks.listAllWithPending.all() as FreestyleTrickRowWithStatus[],
    );

    // ---- View toggle --------------------------------------------------
    const allowedViews: FreestyleTricksActiveView[] = ['add', 'family', 'set', 'modifier'];
    const requestedView = (view ?? 'add') as FreestyleTricksActiveView;
    // A value outside the allow-list, including an inbound link to a view the
    // dictionary no longer offers, falls through to the default ADD view
    // rather than erroring.
    const activeView: FreestyleTricksActiveView = allowedViews.includes(requestedView)
      ? requestedView
      : 'add';

    // Apply optional family filter (driven by the family chip's ?family=). In the
    // family view the parameter instead names the one family shown, chosen
    // below from the unfiltered groups, so it filters nothing here.
    const { activeFamily, rows: allRows } = applyDictionaryFamilyFilter(
      allRowsUnfiltered, activeView === 'family' ? undefined : family);

    // Row-shaping context + modifier-link rows, via the builder shared with
    // the family-detail page.
    const { ctx, modifierLinkRows: addFormulaLinkRows } =
      buildTrickIndexShapingContext(allRowsUnfiltered);

    // Active rows only for category / family groupings (existing semantics:
    // pending rows belong only in the ADD view as placeholders).
    const activeRows = allRows.filter(r => r.is_active === 1);

    // Only `kind === 'trick'`
    // rows surface on the five trick-browse views. Modifiers, set operators,
    // catch surfaces, and pending-review rows are routed to their own homes
    // (the operators page, /freestyle/sets, the glossary), by the row's trick_kind.
    const isTrickRow = (row: { trick_kind: string | null }): boolean =>
      trickKindOf(row) === 'trick';

    // ---- Family groups (preserved for ?view=family) -------------------
    //
    // Each group also emits a `cards: DictionaryTrickCard[]`
    // array in sortFamilyEntries order (the family base trick first when
    // present, then operator rung ascending, then name alphabetical) and an
    // optional crossLink to a symbolic educational surface (e.g., butterfly
    // family → the Butterfly family page).
    // Bucketing (overrides, sub-label folds, ancestor containment, umbrella
    // aggregation) lives in the builder shared with the family-detail page.
    const familyMap = buildFamilyMembershipMap(activeRows);
    // Section ordering: the 26 public families, the 18 roots first then the 8
    // derived branches. Only these render; any label that is not a family
    // resolved to null above and never entered familyMap.
    const FAMILY_ORDER = publicFamilyOrder();

    // Operator-rung lookup, from the listTricksByModifier rows already loaded.
    const rungOf = buildOperatorRungLookup(addFormulaLinkRows);

    const familyGroups: FreestyleFamilyGroup[] = [];
    for (const fslug of FAMILY_ORDER) {
      const rows = familyMap.get(fslug);
      // A public family renders only with the documented minimum of three active
      // members (the >2 hard rule). The count is the final aggregated membership
      // for the family (overrides, branch folds, umbrella aggregation already
      // applied), derived at render time, so a family drops below the floor or
      // reappears automatically as its membership changes.
      if (rows && rendersInFamilyView(rows)) {
        familyGroups.push(buildFamilyGroup(fslug, rows, ctx, rungOf));
      }
    }

    // ---- ADD groups (the new beginner default view) -------------------
    // Canonical browse excludes external / unadjudicated placeholders (is_active=0
    // + review_status='pending', the "External source, not yet adjudicated" rows);
    // those belong to Emerging Vocabulary, not the dictionary. Canonical-but-
    // incomplete tricks (adjudicated, JOB not yet authored) stay visible, with
    // nothing marking them. Modifiers are excluded. A trick whose ADD is empty or
    // not a number lands in a last group of its own, present only while one exists.
    //
    // Builds the dictionary-trick-card view-model alongside
    // the legacy `tricks` shape. The By ADD template branch renders the
    // `cards` array via the shared partial; other views remain on `tricks`.
    interface AddBucketEntry { row: FreestyleTrickRowWithStatus; indexRow: FreestyleTrickIndexRow; }
    const addBuckets = new Map<DictionaryAddTier, AddBucketEntry[]>();
    for (const row of allRows) {
      if (!isTrickRow(row)) continue;
      const indexRow = shapeTrickIndexRow(row, ctx);
      if (indexRow.isExternalOnly) continue;
      const tier = parseAddNumeric(row.adds) ?? NO_ADD_TIER;
      const bucket = addBuckets.get(tier) ?? [];
      bucket.push({ row, indexRow });
      addBuckets.set(tier, bucket);
    }
    const tierLabel = (tier: DictionaryAddTier): string =>
      tier === NO_ADD_TIER ? 'Tricks Without an ADD' : `${tier} ADD`;
    const addGroups: FreestyleTrickAddGroup[] = [];
    const buildGroup = (tier: DictionaryAddTier, entries: AddBucketEntry[]): FreestyleTrickAddGroup => {
      // A level lists its tricks alphabetically by canonical name.
      const sorted = entries.slice().sort((a, b) => byCanonicalNameAlpha(a.indexRow, b.indexRow));
      return {
        tier,
        addLabel: tierLabel(tier),
        countLabel: `${sorted.length} ${sorted.length === 1 ? 'trick' : 'tricks'}`,
        anchorId: `add-${tier}`,
        cards:  sorted.map(e => shapeDictionaryTrickCard(e.row, e.indexRow)),
      };
    };
    const tiers: DictionaryAddTier[] = [...addBuckets.keys()]
      .filter((t): t is number => t !== NO_ADD_TIER)
      .sort((a, b) => a - b);
    if (addBuckets.has(NO_ADD_TIER)) tiers.push(NO_ADD_TIER);
    for (const tier of tiers) {
      addGroups.push(buildGroup(tier, addBuckets.get(tier) ?? []));
    }

    // The family view shows one family at a time, like the ADD view's levels.
    // ?family= names it; without one the view opens on the first family in the
    // stored family order. A named family the view does not render is a 404.
    const shownFamilyGroup = activeView === 'family'
      ? (family ? familyGroups.find(g => g.familySlug === family) : familyGroups[0]) ?? null
      : null;
    if (activeView === 'family' && family && !shownFamilyGroup) {
      throw new NotFoundError(`No freestyle family view for ${family}`);
    }
    // Family selector: one chip per rendered family, in the stored family
    // order, each linking to that family's own address; the family on screen
    // is the current chip.
    const familyChips: { label: string; href: string; isCurrent: boolean }[] = activeView === 'family'
      ? familyGroups.map(g => ({
          label: g.familyName,
          href: familyViewHref(g.familySlug),
          isCurrent: g.familySlug === shownFamilyGroup?.familySlug,
        }))
      : [];

    // The ADD view shows one level at a time. The canonical per-tier route
    // (/freestyle/tricks/:add) names the level; a requested tier with no
    // bucket is a 404, like an unknown trick slug. Without one, the
    // unfiltered ADD view opens on the lowest documented level (1 ADD on the
    // live dictionary), so the page never carries the whole corpus.
    const shownTier = addTier
      ?? (activeView === 'add' && !activeFamily ? tiers[0] ?? null : null);
    const tierGroup = shownTier != null
      ? addGroups.find(grp => grp.tier === shownTier) ?? null
      : null;
    if (addTier != null && !tierGroup) {
      throw new NotFoundError(`No freestyle tricks at ADD level ${addTier}`);
    }

    // ADD level selector: one chip per documented level. Inside a family the
    // list already shows every level of that family as its own section, so a
    // chip jumps to that section and the visitor stays in the family.
    // Otherwise each chip links to that level's canonical URL, so a selection
    // survives reload and the back/forward buttons. The level on screen is the
    // current chip.
    const addJumpChips: { label: string; href: string; isCurrent: boolean }[] = tiers
      .map(tier => ({
        label: tierLabel(tier),
        href: activeFamily ? `#add-${tier}` : addTierHref(tier),
        isCurrent: tier === shownTier,
      }));

    // Trick count drives the totalTricks view-model field (used for
    // view-model completeness; never surfaced as a lead stat).
    const canonicalCount = allRows.filter(
      r => r.is_active === 1 && isTrickRow(r),
    ).length;
    // The unfiltered documented-trick total anchors the header count's "of N"
    // and the unfiltered "N documented tricks" line.
    const canonicalCountUnfiltered = allRowsUnfiltered.filter(
      r => r.is_active === 1 && isTrickRow(r),
    ).length;
    const tierCardCount = tierGroup ? tierGroup.cards.length : 0;
    const headerCount = addTier != null
      ? `${tierLabel(addTier)} · ${tierCardCount} ${tierCardCount === 1 ? 'trick' : 'tricks'}`
      : activeFamily
        ? `${canonicalCount} of ${canonicalCountUnfiltered} tricks`
        : null;
    // Load modifier reference table (still shaped; rendering currently disabled)
    const modifierRows = runSqliteRead('freestyleTrickModifiers.listAll', () =>
      freestyleTrickModifiers.listAll.all() as FreestyleTrickModifierRow[],
    );
    const modifiers = modifierRows.map(shapeModifierEntry);

    // ---- Modifier groups (?view=modifier projection) -------------------
    // Group active dictionary tricks (tricks only, like every browse view) by
    // which modifier(s) they use via the
    // freestyle_trick_modifier_links table. Each modifier becomes a section;
    // tricks within a section are alphabetical. Modifiers with zero matched
    // tricks are skipped (table-driven, not enumerated). Sets-type
    // modifiers are surfaced before body-type modifiers via the SQL ORDER BY.
    const allActiveTrickRows = allRows.filter(r => r.is_active === 1 && isTrickRow(r));
    const allActiveTrickRowsBySlug = new Map<string, FreestyleTrickRowWithStatus>();
    for (const r of allActiveTrickRows) allActiveTrickRowsBySlug.set(r.slug, r);

    const linkRows = runSqliteRead('freestyleTrickModifiers.listTricksByModifier', () =>
      freestyleTrickModifiers.listTricksByModifier.all() as FreestyleTrickModifierLinkRow[],
    );
    const modifierGroupAccumulator = new Map<string, {
      modifierSlug: string;
      modifierName: string;
      modifierType: string;
      addBonus: number;
      addBonusRotational: number;
      tricks: FreestyleTrickRowWithStatus[];
    }>();
    for (const lr of linkRows) {
      // Only include tricks that survive the activeFamily filter applied earlier
      // and that exist in the active set (modifier-category rows excluded).
      const trickRow = allActiveTrickRowsBySlug.get(lr.trick_slug);
      if (!trickRow) continue;
      let bucket = modifierGroupAccumulator.get(lr.modifier_slug);
      if (!bucket) {
        bucket = {
          modifierSlug: lr.modifier_slug,
          modifierName: lr.modifier_name,
          modifierType: lr.modifier_type,
          addBonus: lr.add_bonus,
          addBonusRotational: lr.add_bonus_rotational,
          tricks: [],
        };
        modifierGroupAccumulator.set(lr.modifier_slug, bucket);
      }
      // Avoid duplicate tricks within a bucket when a modifier appears at
      // multiple apply_orders for the same trick.
      if (!bucket.tricks.some(t => t.slug === trickRow.slug)) {
        bucket.tricks.push(trickRow);
      }
    }
    const modifierGroups: FreestyleModifierGroup[] = [...modifierGroupAccumulator.values()].map(b => {
      // Sort tricks by ADD ascending then slug alphabetical for stable
      // section ordering. Shape both views: indexRow (intermediate) +
      // DictionaryTrickCard (the partial's view-model) so the cards
      // surface the full standardized JOB block + linked title + ADD chip
      // + media chip, consistent with by-ADD / by-family / by-movement-
      // system views.
      // Structural ordering within a modifier group (was ADD-then-slug): base
      // family first, then ADD ascending, then operator rung, then name — so the
      // tricks that share a structural anchor sit together inside the modifier.
      const sorted = [...b.tricks].sort((x, y) => {
        const xf = x.trick_family ?? '';
        const yf = y.trick_family ?? '';
        if (xf !== yf) return xf.localeCompare(yf, undefined, { sensitivity: 'base' });
        const xa = parseAddNumeric(x.adds) ?? Number.POSITIVE_INFINITY;
        const ya = parseAddNumeric(y.adds) ?? Number.POSITIVE_INFINITY;
        if (xa !== ya) return xa - ya;
        const xr = rungOf(x.slug);
        const yr = rungOf(y.slug);
        if (xr !== yr) return xr - yr;
        return x.canonical_name.localeCompare(y.canonical_name, undefined, { sensitivity: 'base' });
      });
      const indexRows = sorted.map(r => shapeTrickIndexRow(r, ctx));
      const cards     = sorted.map((r, i) => shapeDictionaryTrickCard(r, indexRows[i]!));
      return {
        modifierSlug: b.modifierSlug,
        modifierName: b.modifierName,
        modifierType: b.modifierType,
        addBonus: b.addBonus,
        addBonusRotational: b.addBonusRotational,
        cards,
        trickCount: sorted.length,
      };
    });

    // Cross-link block: when the dictionary is filtered to one family, surface
    // the modifiers used by tricks in that family as deep-links into the sets
    // projection. The accumulator is already family-scoped (allRows was
    // filtered by activeFamily upstream), so a non-empty bucket means at least
    // one in-family trick links to that modifier.
    // A launch set links to its page in the set view and a first-class browse
    // modifier to its page in the modifier view; a modifier with neither page
    // gets no link, so the list never points at a page that does not exist.
    // Where each modifier is listed in the browse views, read once for this page.
    const browse = modifierBrowse();
    const relatedModifierGroups: FreestyleRelatedModifierLink[] = activeFamily
      ? [...modifierGroupAccumulator.values()].flatMap(b => {
          // A bucket here is non-empty by construction, so its modifier is
          // carried by an active trick and its section renders.
          const href = modifierBrowseHref(b.modifierSlug, browse, new Set([b.modifierSlug]));
          return href ? [{
            modifierSlug: b.modifierSlug,
            modifierName: toTitleCase(b.modifierName),
            modifierType: b.modifierType,
            href,
          }] : [];
        })
      : [];

    // Modifier clusters (organizational UX): bucket the active modifier groups
    // into the browse groups each modifier is placed in, for the By-modifier
    // browse. Modifiers placed in no group fall through to 'other'; empty groups
    // are dropped. The set-uptime group is skipped: the launch sets are
    // first-class ?view=set sections and do not repeat here.
    // Group → per-modifier subsections (the deep-link granularity), in each
    // modifier's browse order, unplaced stragglers alphabetical.
    // Each subsection reuses the already-shaped modifier group's cards, so the
    // structural within-group ordering matches the rest of the dictionary.
    // Standard within-group row order for the set and modifier browse
    // sections: ADD ascending, then name alphabetical. The modifier groups'
    // own structural (family-first) order predates the per-modifier
    // subsections and reads as no order without visible family boundaries.
    const byAddThenName = (a: DictionaryTrickCard, b: DictionaryTrickCard): number => {
      const aAdd = a.adds === null ? Number.POSITIVE_INFINITY : Number(a.adds);
      const bAdd = b.adds === null ? Number.POSITIVE_INFINITY : Number(b.adds);
      if (aAdd !== bAdd) return aAdd - bAdd;
      return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' });
    };

    // By modifier: every modifier the browse gives a section of its own, flat,
    // in browse order (its group's order, then its stored order within the
    // group). The launch sets browse under By set and never appear here.
    const modifierViewGroups: FreestyleBrowseGroup[] = MODIFIER_CLUSTERS
      .filter(c => c.key !== SET_UPTIME_CLUSTER)
      .flatMap(c => modifierGroups
        .filter(g => browse.hasFullSection(g.modifierSlug)
          && browse.groupOf(g.modifierSlug) === c.key && g.cards.length > 0)
        .sort((a, b) => {
          const da = browse.orderOf(a.modifierSlug) ?? undefined;
          const db2 = browse.orderOf(b.modifierSlug) ?? undefined;
          if (da !== undefined && db2 !== undefined) return da - db2;
          if (da !== undefined) return -1;
          if (db2 !== undefined) return 1;
          return a.modifierName.localeCompare(b.modifierName, undefined, { sensitivity: 'base' });
        }))
      .map(g => ({
        slug:       g.modifierSlug,
        label:      g.modifierName.charAt(0).toUpperCase() + g.modifierName.slice(1),
        href:       modifierViewHref(g.modifierSlug),
        referenceHref: operatorReferenceHref(g.modifierSlug),
        cards:      [...g.cards].sort(byAddThenName),
        trickCount: g.trickCount,
      }));

    // By set: the set / uptime systems, in each set's browse order. Body and
    // timing operators stay under By modifier.
    const setViewGroups: FreestyleBrowseGroup[] = browse.membersOf(SET_UPTIME_CLUSTER)
      .map(slug => modifierGroups.find(g => g.modifierSlug === slug))
      .filter((g): g is FreestyleModifierGroup => g !== undefined && g.cards.length > 0)
      .map(g => ({
        slug:       g.modifierSlug,
        label:      g.modifierName.charAt(0).toUpperCase() + g.modifierName.slice(1),
        href:       setViewHref(g.modifierSlug),
        referenceHref: setReferenceHref(g.modifierSlug),
        cards:      [...g.cards].sort(byAddThenName),
        trickCount: g.trickCount,
      }));

    // The set and modifier views show one group at a time, like the family
    // view: ?set= or ?modifier= names it, without one the view opens on its
    // first group in browse order, and a named group the view does not render
    // is a 404. Each view's chips list its groups in the same order and link to
    // each group's own address.
    const shownGroup = (
      viewKey: 'set' | 'modifier', groups: FreestyleBrowseGroup[], requested: string | undefined,
    ): FreestyleBrowseGroup | null => {
      if (activeView !== viewKey) return null;
      const shown = (requested ? groups.find(g => g.slug === requested) : groups[0]) ?? null;
      if (requested && !shown) throw new NotFoundError(`No freestyle ${viewKey} view for ${requested}`);
      return shown;
    };
    const chipsFor = (
      viewKey: 'set' | 'modifier', groups: FreestyleBrowseGroup[], shown: FreestyleBrowseGroup | null,
    ): { label: string; href: string; isCurrent: boolean }[] => (activeView === viewKey
      ? groups.map(g => ({ label: g.label, href: g.href, isCurrent: g.slug === shown?.slug }))
      : []);
    const shownSet = shownGroup('set', setViewGroups, set);
    const shownModifier = shownGroup('modifier', modifierViewGroups, modifier);

    const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

    // Family-filter self-orienting header (the hashtag-click ?family=<name>
    // state). Plain words: name the family and its trick count, then say in
    // everyday language that every member shares the same ending while modifiers
    // and difficulty vary. Null unless a family filter is active.
    const activeFamilyName = activeFamily
      ? (familyLabels().get(activeFamily)
          ?? (activeFamily.charAt(0).toUpperCase() + activeFamily.slice(1).replace(/[-_]/g, ' ')))
      : null;
    const familyFilterIntro = activeFamily && activeFamilyName
      ? `The ${activeFamilyName} family: ${canonicalCount} ${plural(canonicalCount, 'trick', 'tricks')}. `
        + `Each ends in ${/^[aeiou]/i.test(activeFamilyName) ? 'an' : 'a'} `
        + `${activeFamilyName}; the set, modifiers and ADD vary.`
      : null;

    return {
      seo: {
        title: addTier != null
          ? `Freestyle Trick Dictionary · ${tierLabel(addTier)}`
          : 'Freestyle Trick Dictionary',
        description: typeof addTier === 'number'
          ? `${addTier}-ADD tricks in the freestyle footbag Trick Dictionary: ` +
            `${tierCardCount} documented at this ADD level.`
          : `The freestyle footbag Trick Dictionary: ${canonicalCount} named tricks, ` +
            'browsable by ADD, family, set or modifier.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_tricks_index',
        title:      'Trick Dictionary',
        intro:      'Look up any named freestyle trick, or browse them by ADD, family, set or modifier.',
      },
      navigation: {
        breadcrumbs: addTier != null
          ? [
              { label: 'Freestyle', href: '/freestyle' },
              { label: 'Trick Dictionary', href: '/freestyle/tricks' },
              { label: tierLabel(addTier) },
            ]
          : undefined,
        contextLinks: addTier != null ? undefined : [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        addGroups: tierGroup ? [tierGroup] : addGroups,
        addJumpChips,
        headerCount,
        activeView,
        familyGroups: shownFamilyGroup ? [shownFamilyGroup] : [],
        familyChips,
        modifierGroups,
        modifierViewGroups: shownModifier ? [shownModifier] : [],
        modifierChips: chipsFor('modifier', modifierViewGroups, shownModifier),
        setViewGroups: shownSet ? [shownSet] : [],
        setChips: chipsFor('set', setViewGroups, shownSet),
        modifiers,
        activeFamily,
        relatedModifierGroups,
        totalTricks: canonicalCount,
        landingOnboarding: {
          intro: [
            'This is a reference for tricks, the named moves players do. Many tricks combine a base move with sets and modifiers. Each scoring element adds 1 to the calculated total.',
            'ADD stands for Additional Degree of Difficulty. It counts a trick’s scoring elements without directly measuring how hard the trick is to perform. Foundational moves include Toe Stall (1 ADD), Mirage (2 ADD) and Whirl (3 ADD). Some tricks reach 7 or more.',
            'The published ADD remains official if the calculated total differs.',
          ],
          definitions: [
            { term: 'ADD', plain: 'a count of a trick’s scoring elements.' },
            { term: 'Dex', plain: 'a dexterity move, where your leg circles the bag.' },
            { term: 'Family', plain: 'a group of tricks that share the same ending.' },
            { term: 'Modifier', plain: 'something that changes a trick rather than standing on its own, like Spinning or Paradox.' },
          ],
          example: {
            label: 'Build-up example',
            steps: [
              { name: 'Toe Stall', note: 'a simple base move · 1 ADD' },
              { name: 'Legover', note: '+ one dexterity · 2 ADD' },
              { name: 'Double Leg Over', note: '+ another dexterity · 3 ADD' },
              { name: 'Nova', note: '+ Symposium, jumping off the foot that circles the bag · 4 ADD' },
            ],
          },
          lenses: [
            { label: 'By ADD', note: 'from lowest to highest ADD' },
            { label: 'By Family', note: 'grouped by the ending they share' },
            { label: 'By Set', note: 'grouped by the named set they start with' },
            { label: 'By Modifier', note: 'grouped by the modifier they use, like Spinning or Paradox' },
          ],
          rowReading:
            'In each trick’s row, the number in parentheses is its ADD and the code after it is the trick’s ' +
            'notation. Detail opens the trick’s page. Media opens its videos.',
          // Title Case with no closing stop; the one that asks a question keeps
          // its question mark. A label that names a Concepts section matches
          // that section's heading.
          links: [
            { label: 'Start With the Six Vocabulary Lessons', href: START_NEXT_STEPS_HREF },
            { label: 'What Is an ADD?', href: '/freestyle/concepts#section-add-accounting' },
            { label: 'How Tricks Are Written and Scored', href: '/freestyle/concepts#section-notation' },
            { label: 'Tricks, Sets, and Modifiers', href: '/freestyle/concepts#section-core-concepts' },
            { label: 'Look Up a Term in the Glossary', href: '/freestyle/glossary' },
          ],
        },
        searchSection: { heading: 'Look Up a Trick' },
        navSection: {
          heading:   'Navigate the Trick Dictionary',
          viewLabel: 'View:',
          viewTitles: {
            add:      'How many scoring elements does the trick have?',
            family:   'Which ending does the trick share?',
            set:      'Which named set does the trick open with?',
            modifier: 'Which modifiers does the trick use?',
          },
        },
        backToTopLabel: 'Back to Top',
        landingTiles: {
          start:    { title: 'Where to Start',           hint: 'Six short lessons, then ADD, notation and the Glossary.' },
          built:    { title: 'How Tricks Are Built',     hint: 'ADD, dex, families and modifiers, with a worked example.' },
        },
        watchVideosButton: { label: 'Watch Videos', href: '/freestyle/media' },
        // Per-view context note for the family browse view.
        familyViewIntro: 'Tricks grouped by family: every trick in a family ends the same way.',
        modifierIntro: 'Tricks grouped by the twist added, like Spinning or Ducking.',
        setViewIntro: 'Tricks grouped by the set they start with, like Pixie or Atomic.',
        familyFilterIntro,
      },
    };
  },

  /**
   * GET /freestyle/add-analysis
   *
   * Educational ADD-accounting page. Pure curator content; no DB access.
   * Content lives in src/content/freestyleAddAnalysisContent.ts so it
   * stays reversible without code changes.
   */
  getAddAnalysisPage(): PageViewModel<AddAnalysisContent> {
    // Every trick link this page renders is hand-authored against IFPA
    // structural names. Some of those names belong to retired structural rows
    // that are held inactive while the same name is an alias of an active
    // folk-named canonical; those link straight to the active canonical page
    // (the displayed name stays the structural one). A name that resolves
    // nowhere active drops its slug so the template renders plain text, never
    // a dead link. Applied uniformly to every link-carrying block.
    const resolveActive = buildActiveTrickSlugResolver();
    const resolveSlug = (slug: string | null): string | null =>
      slug ? resolveActive(slug) : null;
    const content: AddAnalysisContent = {
      ...FREESTYLE_ADD_ANALYSIS_CONTENT,
      workedExamples: FREESTYLE_ADD_ANALYSIS_CONTENT.workedExamples.map(r => ({
        ...r, trickSlug: resolveSlug(r.trickSlug),
      })),
    };
    return {
      seo: {
        title:       'ADD Analysis (Freestyle)',
        description:
          'How freestyle’s difficulty system is constructed, where its components come from, and why sources sometimes count the same trick differently.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_add_analysis',
        title:      'ADD Analysis',
        intro:      "How a trick's ADD is counted from its parts, and why sources sometimes disagree.",
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content,
    };
  },

  /**
   * GET /freestyle/combo-analysis
   *
   * How tricks link into runs: the run-quality terms and worked combos. It
   * works at the level above single tricks, as ADD Analysis works at the
   * level of one trick's parts. Page copy only; no database access.
   */
  getComboAnalysisPage(): PageViewModel<ComboAnalysisContent> {
    return {
      seo: {
        title:       'Combos and Strings (Freestyle)',
        description:
          'How freestyle tricks connect into runs: the run-quality terms from Tiltless to Godly, and five example combos with their ADD totals.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_combo_analysis',
        title:      'Combos and Strings',
        intro:      'How freestyle tricks link into strings and runs.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: FREESTYLE_COMBO_ANALYSIS_CONTENT,
    };
  },

  /** The novice entry page: a first session for a visitor with no freestyle
   *  background. Copy lives in the template (static, like About); the service
   *  supplies the frame and the six next-step lessons that close the page. The
   *  demo video renders on the freestyle landing alone, so the two pages a
   *  newcomer crosses in sequence do not repeat it. */
  getStartPage(): PageViewModel<StartPageContent> {
    return {
      seo: {
        title: 'Getting Started',
        description:
          'New to freestyle footbag? What it is, what you need, and your first kicks, stalls, and tricks.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_start',
        title:      'Getting Started With Freestyle',
        intro:      'Everything you need for a first session: no experience assumed.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        nextStepsIntro:      START_NEXT_STEPS_INTRO,
        nextSteps:           START_NEXT_STEPS.map(resolveStartNextStep),
        mirageFamilyHref:    familyPageHref('mirage'),
      },
    };
  },

  getJobsNotationArticlePage(): PageViewModel<JobsNotationArticleContent> {
    // A name links only to a trick the dictionary shows, never to a missing page.
    const shapeExamples = (rows: JobsNotationExample[]) => rows.map(({ name, notation, slug }) => ({
      name,
      notation,
      href: slug && runSqliteRead('freestyleTricks.getBySlug', () => freestyleTricks.getBySlug.get(slug))
        ? `/freestyle/tricks/${slug}`
        : null,
    }));
    return {
      seo: {
        title:       'The Origin of JOB Notation',
        description: 'Ben Job\'s 1995 proposal for writing freestyle tricks as formulas, the historical source of the Trick Dictionary\'s notation.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_notation_article',
        title:      'The Origin of JOB Notation',
        intro:      'This article presents the original proposal for writing freestyle tricks as formulas.',
      },
      navigation: {
        breadcrumbs: [
          { label: 'Freestyle', href: '/freestyle' },
          { label: 'Freestyle Concepts', href: '/freestyle/concepts' },
          { label: 'The Origin of JOB Notation' },
        ],
      },
      content: {
        articleTitle: JOBS_NOTATION_ARTICLE_TITLE,
        article:      JOBS_NOTATION_ARTICLE,
        firstExamples:    shapeExamples(JOBS_NOTATION_ARTICLE.firstExamples),
        modifierExamples: shapeExamples(JOBS_NOTATION_ARTICLE.modifierExamples),
        moreExamples:     shapeExamples(JOBS_NOTATION_ARTICLE.moreExamples),
      },
    };
  },

  /**
   * GET /freestyle/modifier/:slug
   *
   * Observational symbolic-grammar layer — hand-authored modifier-family
   * teaching page. Pilot scope: spinning only.
   * Throws NotFoundError when no authored page exists for the requested slug.
   */
  getModifierFamilyPage(slug: string): PageViewModel<ModifierTeachingPageContent> {
    if (!hasModifierFamilyPage(slug)) {
      throw new NotFoundError(`No modifier-family page for slug "${slug}"`);
    }
    const allDictRows = runSqliteRead('freestyleTricks.listAll', () =>
      freestyleTricks.listAll.all() as FreestyleTrickRow[],
    );
    const built = buildModifierFamilyPage(slug, allDictRows);
    if (!built) {
      throw new NotFoundError(`No modifier-family page for slug "${slug}"`);
    }
    const atom = baseAtomCrossLinkFor(slug);
    const content: ModifierTeachingPageContent = {
      ...built,
      baseAtom: atom ? { label: `${operatorTitleCase(atom)} (base trick)`, href: `/freestyle/tricks/${atom}` } : null,
    };
    return {
      seo: {
        title:       `${content.displayName} (Freestyle modifier)`,
        description: content.pageSubtitle,
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    `freestyle_modifier_${slug}`,
        title:      content.pageTitle,
      },
      navigation: {
        breadcrumbs: [
          { label: 'Freestyle', href: '/freestyle' },
          { label: content.displayName },
        ],
      },
      content,
    };
  },

  getConceptsPage(): PageViewModel<FreestyleConceptsContent> {
    const allDictRows = runSqliteRead('freestyleTricks.listAll', () =>
      freestyleTricks.listAll.all() as FreestyleTrickRow[],
    );
    // The foundational moves in teaching order, each named as the dictionary
    // names it. A move whose row is missing keeps its slug as its name.
    const nameOf = new Map(allDictRows.map(r => [r.slug, r.canonical_name] as const));
    const foundationalMoves: ConceptsFoundationalMove[] = shapeCoreTricks(allDictRows).map(t => ({
      slug:     t.slug,
      name:     trickDisplayName(nameOf.get(t.slug) ?? t.slug),
      addLabel: t.addNumeric === null ? null : `${t.addNumeric} ADD`,
      href:     `/freestyle/tricks/${t.slug}`,
    }));

    return {
      seo: {
        title: 'Freestyle Concepts',
        description:
          'How freestyle footbag tricks are built, written and scored: tricks, sets and modifiers, contact surfaces, dexterities, timing, notation, ADD and runs.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_concepts',
        title:      'Freestyle Concepts',
        intro:      'How freestyle tricks are built, named, and scored.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        foundationalMoves,
        familiesHref:     '/freestyle/tricks?view=family',
        // The numeric run-quality ladder, from the combo-analysis authority.
        runQualityLadder: RUN_QUALITY_LADDER,
        moveListArchiveHref: archiveLinkService.moveListHref(),
      },
    };
  },

  getGlossaryPage(): PageViewModel<FreestyleGlossaryContent> {
    const letters = shapeGlossaryLetterGroups(glossaryTerms());
    return {
      seo: {
        title: 'Freestyle Glossary',
        description:
          'A to Z glossary of freestyle footbag terms: sets, dexterities, contact surfaces, operators, modifiers, notation, and abbreviations, each with a short definition.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_glossary',
        title:      'Freestyle Glossary',
        intro:      'Short definitions of the terms players use, A to Z.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        letters,
        letterNav: letters.map(g => ({ letter: g.letter, href: `#letter-${g.letter}` })),
        crossLinks: {
          conceptsHref:   '/freestyle/concepts',
          dictionaryHref: '/freestyle/tricks',
          operatorsHref:  '/freestyle/operators',
        },
      },
    };
  },

  getObservationalLayerPage(
    filter: { query?: string; outcome?: string } = {},
  ): PageViewModel<FreestyleObservationalContent> {
    // Layer-separation invariant: observational entries surface ONLY here.
    // Content-module-driven (the generated freestyleObservationalUniverse). The
    // generated universe is a pure CSV artifact and carries every documented
    // name, including ones now published, held, or aliased in the database; that
    // db-tracked-and-alias exclusion is applied at request time
    // (publicObservationalUniverse), so an in-app publish / hold / alias edit
    // takes effect immediately. A name a trick's own page shows returns in the Name
    // Archive alone (namesShownOnTheirTrick). The lifecycle classification (object type,
    // evidence, blocker, owner, section) is never re-derived at request time.
    // Duplicate identities render once (groupPrimary). Rejected rows appear only
    // in the Name Archive, set aside; the generator has already folded junk
    // scrape strings out of the module.
    const universe = publicObservationalUniverse();
    const primaries = universe.filter(r => r.groupPrimary);
    const visible = primaries.filter(r => r.publicationState !== 'rejected');
    const inSection = (s: string) => visible.filter(r => r.publicSection === s);

    // The one site that resolves a name's recorded target to a live Dictionary
    // trick. Each recorded target (the generator writes 'canonical:', 'alias:'
    // or 'ledger:' before it) is looked up as an active trick slug, then as an
    // alias slug whose trick is active, shown or not. A name links only when its
    // targets resolve to exactly one active trick: none means the target is
    // missing or inactive, and two different tricks are a conflict for a curator
    // to settle, so neither links. Names are never matched by similarity.
    const activeNames = new Map(runSqliteRead('freestyleTricks.listAll', () =>
      (freestyleTricks.listAll.all() as FreestyleTrickRow[]).map(t => [t.slug, t.canonical_name] as const),
    ));
    const aliasTrick = new Map(runSqliteRead('freestyleTrickAliases.listAllAliasSlugs', () =>
      (freestyleTrickAliases.listAllAliasSlugs.all() as { alias_slug: string; trick_slug: string }[])
        .filter(a => activeNames.has(a.trick_slug))
        .map(a => [a.alias_slug, a.trick_slug] as const),
    ));
    const liveTrick = (slug: string): { href: string; name: string } =>
      ({ href: `/freestyle/tricks/${slug}`, name: trickDisplayName(activeNames.get(slug) ?? slug) });
    const liveTrickFor = (resolvedTarget: string): { href: string; name: string } | null => {
      const slugs = new Set<string>();
      for (const part of resolvedTarget.split(';')) {
        const target = part.trim().replace(/^(canonical|alias|ledger):/, '');
        const slug = !target ? null : activeNames.has(target) ? target : aliasTrick.get(target) ?? null;
        if (slug) slugs.add(slug);
      }
      if (slugs.size !== 1) return null;
      const [slug] = [...slugs] as [string];
      return liveTrick(slug);
    };

    // External / unadjudicated rows tracked in the database (is_active=0 +
    // review_status='pending'). Distinct from the generated observational
    // universe above (which is in_db=false): these are real freestyle_tricks
    // rows held out of canonical browse. Where the ruling ledger has
    // adjudicated one (the generated EXTERNAL_ADJUDICATIONS map), it joins its
    // lifecycle section here; the remainder surface as unadjudicated.
    const externalRows = runSqliteRead('freestyleTricks.listExternalPending', () =>
      freestyleTricks.listExternalPending.all() as {
        slug: string; canonical_name: string; adds: string | null;
        base_trick: string | null; trick_family: string | null; category: string | null;
      }[],
    );
    const externalBySection = new Map<string, { name: string; source: string; blockerId: string }[]>();
    const externalUnadjudicated: { name: string; source: string }[] = [];
    for (const x of externalRows) {
      const adj = EXTERNAL_ADJUDICATIONS[x.slug];
      if (!adj) {
        externalUnadjudicated.push({ name: x.canonical_name, source: publicSourceLabel('external') });
        continue;
      }
      const list = externalBySection.get(adj.publicSection) ?? [];
      list.push({ name: x.canonical_name, source: 'external', blockerId: adj.blockerId });
      externalBySection.set(adj.publicSection, list);
    }
    externalUnadjudicated.sort((a, b) => a.name.localeCompare(b.name));
    const externalWithBlocker = (blockerId: string) =>
      [...externalBySection.values()].flat().filter(x => x.blockerId === blockerId);

    // Every name an investigation holds is also an archive entry, under
    // investigation and linked to that investigation's anchor.
    const archiveEntries: ObservedArchiveNameViewModel[] = [];
    const underInvestigation = (name: string, source: string, anchor: string): void => {
      archiveEntries.push({
        name, source, outcome: 'investigating',
        outcomeLabel: '', investigationHref: `#${anchor}`, trickHref: null, trickName: null,
      });
    };
    const rowName = (r: ObservationalUniverseRow, anchor: string): ObservedInvestigationNameViewModel => {
      const source = publicSourceLabel(r.source);
      underInvestigation(r.name, source, anchor);
      return {
        name: r.name, source, trickHref: liveTrickFor(r.resolvedTarget)?.href ?? null,
        reason: null, missing: null, publishedTarget: null,
      };
    };
    const externalName = (name: string, anchor: string): ObservedInvestigationNameViewModel => {
      const source = publicSourceLabel('external');
      underInvestigation(name, source, anchor);
      return { name, source, trickHref: null, reason: null, missing: null, publishedTarget: null };
    };
    // A rules-question name whose spelling is recorded against a trick carries
    // that target in words beside it; where the target is a live trick, the
    // name's link stands in for the note.
    const rulingName = (r: ObservationalUniverseRow, anchor: string): ObservedInvestigationNameViewModel => {
      const entry = rowName(r, anchor);
      const target = (r.resolvedTarget.replace(/^(canonical|alias|ledger):/, '').split(';')[0] ?? '')
        .replace(/_/g, ' ');
      return { ...entry, publishedTarget: entry.trickHref === null && target !== '' ? target : null };
    };

    // Curator-note overrides: the hand-authored notes from the curator module,
    // keyed by slug, shown on a decision group's cards.
    const curatorNotes = new Map<string, string>();
    for (const t of OBSERVATIONAL_TRICKS) {
      if (t.curatorNote) curatorNotes.set(t.folkSlug, t.curatorNote);
    }

    // Curator decision groups, in registry order. Meta from the generated
    // decision-group registry; members live-filtered. A group with no names left
    // is not an open investigation and does not render.
    const decisionInvestigations: ObservedInvestigationViewModel[] = [];
    for (const g of EMERGING_DECISION_GROUPS as readonly EmergingDecisionGroup[]) {
      const memberRows = inSection('decide').filter(r => r.blockerId === g.id);
      const externals = externalWithBlocker(g.id);
      if (memberRows.length + externals.length === 0) continue;
      const anchor = `decision-${g.id}`;
      // Each group member renders as its observational card; the database's
      // own held-out members, which have no card, render as a list.
      for (const r of memberRows) underInvestigation(r.name, publicSourceLabel(r.source), anchor);
      const cards = memberRows.map(r => shapeObservationalCard(r, curatorNotes));
      const names = externals.map(x => externalName(x.name, anchor));
      decisionInvestigations.push({
        // The group's description is what remains open, so it reads under the
        // same label as a rules question's open line.
        anchor, title: g.title, question: null, open: g.publicQuestion,
        nextStep: null,
        ...investigationCountLabels(cards.length + names.length), cards, names,
      });
    }

    // Rules questions, in registry order: the question's plain title, sentence
    // and open line from the registry; the working question text stays on the
    // admin workbench. A row joins a question ONLY via its ledger blocker.
    const questionInvestigations: ObservedInvestigationViewModel[] = [];
    for (const q of EMERGING_QUESTIONS as readonly EmergingQuestion[]) {
      const gated = inSection('ruling').filter(r => r.blockerId === q.id);
      const externals = externalWithBlocker(q.id);
      if (gated.length + externals.length === 0) continue;
      const anchor = `question-${q.id}`;
      const names = [...gated.map(r => rulingName(r, anchor)), ...externals.map(x => externalName(x.name, anchor))];
      questionInvestigations.push({
        anchor, title: q.publicTitle, question: q.publicSummary, open: q.publicOpen,
        nextStep: null,
        ...investigationCountLabels(names.length), cards: [], names,
      });
    }

    // Database rows held out with no recorded question form one investigation
    // after the rules questions, present only when there are any; their
    // archive entries point here.
    const HELD_OUT_ANCHOR = 'held-out';
    const heldOutNames: ObservedInvestigationNameViewModel[] = externalUnadjudicated.map(x => {
      underInvestigation(x.name, x.source, HELD_OUT_ANCHOR);
      return { name: x.name, source: x.source, trickHref: null, reason: null, missing: null, publishedTarget: null };
    });
    const heldOutInvestigations: ObservedInvestigationViewModel[] = heldOutNames.length === 0 ? [] : [{
      anchor: HELD_OUT_ANCHOR,
      title: 'Tricks Held Out of the Dictionary',
      question: null,
      open: null,
      // The one step the page's shared account does not cover: a held-out
      // trick goes back to the Dictionary.
      nextStep: [{ text: 'A curator settles each trick\'s open question and returns it to the Dictionary or sets it aside.' }],
      ...investigationCountLabels(heldOutNames.length),
      cards: [],
      names: heldOutNames,
    }];

    // One evidence investigation: each identity is unrecoverable without new
    // sources; each name says which part of the movement the record lacks,
    // from the reason the generator recorded, then what would suffice.
    const EVIDENCE_REASONS: Record<string, string> = {
      'ambiguous-terminal-mechanic': 'How the trick finishes is not on record.',
      'unknown-modifier-token':      'One word in the name has no known meaning.',
      'folk-name-opacity':           'The name does not say what the movement is.',
    };
    const GENERIC_EVIDENCE_REASON = 'The record does not show enough of the movement to write it down.';
    const reasonFor = (r: ObservationalUniverseRow): string =>
      EVIDENCE_REASONS[r.failureClass] ?? GENERIC_EVIDENCE_REASON;
    const missingFor = (r: ObservationalUniverseRow): string =>
      r.evidenceState === 'none'
        ? 'Needed: video or notation of the movement.'
        : 'Needed: video, notation, or a clearer source for this form.';
    const EVIDENCE_ANCHOR = 'needs-evidence';
    const evidenceNames: ObservedInvestigationNameViewModel[] = [
      ...inSection('evidence').map(r => ({
        ...rowName(r, EVIDENCE_ANCHOR), reason: reasonFor(r), missing: missingFor(r),
      })),
      ...(externalBySection.get('evidence') ?? []).map(x => ({
        ...externalName(x.name, EVIDENCE_ANCHOR),
        reason: GENERIC_EVIDENCE_REASON,
        missing: 'Needed: video, notation, or a clearer source.',
      })),
    ];
    const evidenceInvestigations: ObservedInvestigationViewModel[] = evidenceNames.length === 0 ? [] : [{
      anchor: EVIDENCE_ANCHOR,
      title: 'Needs Evidence',
      // Its description is what remains open, under the same label.
      question: null,
      open: 'These names are on record, but not enough of each movement is written down to ' +
        'describe it. Each one says what is missing and what would help.',
      // Kept beside the names: where to send a source, at the point of need.
      nextStep: [
        { text: 'Someone finds a source that describes the movement. Share it on the ' },
        { text: 'community forum', href: FORUM_URL, external: true },
        { text: '.' },
      ],
      ...investigationCountLabels(evidenceNames.length),
      cards: [],
      names: evidenceNames,
    }];
    const investigationCount =
      decisionInvestigations.length + questionInvestigations.length
      + heldOutInvestigations.length + evidenceInvestigations.length;

    // The Name Archive: every name the page records, each with exactly one
    // outcome. The settled names come from the archive section, rejected rows
    // included (set aside after review), and the names an alias has settled since;
    // the names under investigation were collected above as each investigation was
    // shaped.
    for (const r of primaries.filter(p => p.publicSection === 'archive')) {
      const outcome = archiveOutcomeFor(r.publicationState, false);
      const trick = outcome === 'represented' ? liveTrickFor(r.resolvedTarget) : null;
      archiveEntries.push({
        name: r.name, source: publicSourceLabel(r.source), outcome, outcomeLabel: '',
        investigationHref: null, trickHref: trick?.href ?? null, trickName: trick?.name ?? null,
      });
    }
    for (const { row, trickSlug } of namesShownOnTheirTrick(slug => activeNames.has(slug))) {
      const trick = liveTrick(trickSlug);
      archiveEntries.push({
        name: row.name, source: publicSourceLabel(row.source), outcome: 'represented', outcomeLabel: '',
        investigationHref: null, trickHref: trick.href, trickName: trick.name,
      });
    }
    const outcomeLabel = new Map(ARCHIVE_OUTCOME_LABELS);
    for (const e of archiveEntries) e.outcomeLabel = outcomeLabel.get(e.outcome) ?? '';
    archiveEntries.sort((a, b) => a.name.localeCompare(b.name));

    // Search and outcome filter. The query matches a name or a source label,
    // case-insensitively; an unknown outcome value narrows nothing. Either one
    // being present opens the archive on its matches.
    const query = (filter.query ?? '').trim().slice(0, 100);
    const needle = query.toLowerCase();
    const outcomeParam = (filter.outcome ?? '').trim();
    const chosenOutcome = outcomeLabel.has(outcomeParam as ObservedArchiveOutcome)
      ? (outcomeParam as ObservedArchiveOutcome) : null;
    const isOpen = query !== '' || outcomeParam !== '';
    const archiveNames = archiveEntries.filter(e =>
      (chosenOutcome === null || e.outcome === chosenOutcome)
      && (needle === '' || e.name.toLowerCase().includes(needle) || e.source.toLowerCase().includes(needle)));

    return {
      seo: {
        title: 'Emerging Vocabulary',
        description:
          'Freestyle trick names and movement ideas being reviewed, with evidence and ' +
          'decisions still needed. Established tricks are in the Trick Dictionary.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_observational',
        title:      'Emerging Vocabulary',
        intro:      'Freestyle trick names awaiting evidence or a decision before they join the Trick Dictionary.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        layerNote:
          'Every name on this page comes from an outside source. Being listed does not ' +
          'make a name a trick, and it does not mean the name is waiting to join the Dictionary.',
        decisionInvestigations,
        questionInvestigations,
        evidenceInvestigations,
        investigationCount,
        heldOutInvestigations,
        archive: {
          total:        archiveEntries.length,
          isOpen,
          names:        archiveNames,
          summaryLabel: isOpen
            ? `${archiveNames.length} of ${archiveEntries.length} ${countNoun(archiveEntries.length, 'name', 'names')} `
              + `${countNoun(archiveNames.length, 'matches', 'match')}.`
            : 'Show all names',
          query,
          outcomeOptions: [
            { value: 'all', label: 'All Outcomes', selected: chosenOutcome === null },
            ...ARCHIVE_OUTCOME_LABELS.map(([value, label]) => ({ value, label, selected: value === chosenOutcome })),
          ],
          showAllHref: '/freestyle/emerging-vocabulary?outcome=all#name-archive',
        },
        dictionaryLink:  { label: 'Trick Dictionary',      href: '/freestyle/tricks' },
        operatorsLink:   { label: 'Operators & Modifiers', href: '/freestyle/operators' },
        addAnalysisLink: { label: 'ADD Analysis',          href: '/freestyle/add-analysis' },
        isEmpty:     investigationCount === 0 && archiveEntries.length === 0,
        moveListArchiveHref: archiveLinkService.moveListHref(),
        forumHref: FORUM_URL,
      },
    };
  },

  /**
   * Internal (admin) Emerging Vocabulary workbench: the curator decision
   * packet plus the full-dimension row table with query-param filters.
   * Diagnostics (parser confidence, failure class, ledger provenance) render
   * only here, never on the public page.
   */
  getInternalEmergingVocabularyPage(filter?: { dimension?: string; value?: string }): PageViewModel<FreestyleEmergingInternalContent> {
    const publishedKeys = observationalPublishedSlugKeys();
    const curatorNotes = new Map<string, string>();
    for (const t of OBSERVATIONAL_TRICKS) {
      if (t.curatorNote) curatorNotes.set(t.folkSlug, t.curatorNote);
    }
    const shape = (r: ObservationalUniverseRow) => shapeObservationalCard(r, curatorNotes);
    const rendered = (r: ObservationalUniverseRow) => !publishedKeys.has(observationalSlugKey(r.slug));

    // A held-out name waits for a decision until its trick is published; the
    // ruling ledger keeps the entry after that.
    const published = (slug: string) => runSqliteRead('freestyleTricks.getBySlug', () =>
      freestyleTricks.getBySlug.get(slug) !== undefined,
    );

    const decisionGroups: EmergingDecisionClusterVM[] = EMERGING_DECISION_GROUPS.map((g: EmergingDecisionGroup) => {
      const memberRows = OBSERVATIONAL_UNIVERSE.filter(r => r.groupPrimary && r.blockerId === g.id && rendered(r));
      const externalNames = Object.entries(EXTERNAL_ADJUDICATIONS)
        .filter(([slug, x]) => x.blockerId === g.id && !published(slug))
        .map(([, x]) => ({ name: x.name, source: 'external' }));
      const count = memberRows.length + externalNames.length;
      return {
        id: g.id, title: g.title, question: g.question,
        recommendation: g.recommendation, alternatives: g.alternatives,
        evidence: g.evidence, consequences: g.consequences,
        count,
        countLabel: investigationCountLabels(count).nameCountLabel,
        cards: memberRows.map(shape),
        externalNames,
      };
    }).filter(g => g.count > 0);

    const FILTERABLE = ['objectType', 'evidenceState', 'blockerId', 'owner', 'publicationState', 'publicSection', 'source'] as const;
    type Filterable = (typeof FILTERABLE)[number];
    const dimension = FILTERABLE.includes((filter?.dimension ?? '') as Filterable)
      ? (filter!.dimension as Filterable) : '';
    const value = dimension ? (filter?.value ?? '') : '';
    const all = OBSERVATIONAL_UNIVERSE;
    const shown = dimension && value ? all.filter(r => String(r[dimension]) === value) : all;
    const options = FILTERABLE.map(d => ({
      dimension: d,
      values: [...new Set(all.map(r => String(r[d])).filter(Boolean))].sort(),
    }));

    return {
      seo: { title: 'Emerging Vocabulary Workbench', description: 'Internal Emerging Vocabulary adjudication workbench.' },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'internal_emerging_vocabulary',
        title:      'Emerging Vocabulary Workbench',
        instructions: {
          what: 'The curator\'s working list of observed names awaiting a ruling, and the table behind the public Emerging Vocabulary page.',
          why: 'To see which observed names still need a ruling, and the evidence for each.',
          how: 'Filter the table by a dimension and a value. Open the notation backlog for rulings ready for a notation.',
        },
      },
      navigation: { breadcrumbs: [{ label: 'Internal' }, { label: 'Emerging Vocabulary Workbench' }] },
      content: {
        decisionGroups,
        warnings: Object.entries(OBSERVATIONAL_UNIVERSE_STATS.reconciliationWarnings)
          .map(([kind, count]) => ({ kind, count })),
        filters: { dimension, value, options },
        rows: shown.map(r => ({
          name: r.name, slug: r.slug, source: r.source, objectType: r.objectType,
          evidenceState: r.evidenceState, blockerId: r.blockerId, owner: r.owner,
          publicationState: r.publicationState, publicSection: r.publicSection,
          resolvedTarget: r.resolvedTarget, resolutionConflict: r.resolutionConflict,
          identityKey: r.identityKey, groupPrimary: r.groupPrimary,
          alsoRecordedAs: r.alsoRecordedAs.join('; '), parserConfidence: r.parserConfidence,
          failureClass: r.failureClass, ledger: r.ledger, rendered: rendered(r),
        })),
        rowTotal: all.length,
        shownTotal: shown.length,
        notationBacklogHref: '/admin/freestyle/notation-backlog',
      },
    };
  },

  getOperatorsPage(): PageViewModel<FreestyleOperatorsContent> {
    // Compact, browseable index of the modifier vocabulary, grouped by
    // structural role, in the same row idiom as the trick dictionary and
    // set encyclopedia. The advanced-reference blocks below the index are
    // retained for now (theory split deferred) and render from the shared
    // advanced-reference partial.
    const modifierRows = runSqliteRead('freestyleTrickModifiers.listAll', () =>
      freestyleTrickModifiers.listAll.all() as FreestyleTrickModifierRow[],
    );
    return {
      seo: {
        title: 'Freestyle Operators & Modifiers',
        description:
          'The established freestyle modifiers, each with its type, its ADD ' +
          'and the tricks that use it.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_operators',
        title:      'Operators & Modifiers',
        intro:      'The movement ideas that transform one trick into many related variations.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        indexAxes: buildOperatorIndexAxes(modifierRows),
      },
    };
  },

  // Detail resolution for /freestyle/modifier/:slug. A hand-authored teaching
  // page wins; any other known modifier falls back to a data-driven stub; an
  // unknown slug throws NotFound (404). No modifier dead-ends.
  getModifierDetail(slug: string):
    | { kind: 'teaching'; vm: PageViewModel<ModifierTeachingPageContent> }
    | { kind: 'stub';     vm: PageViewModel<ModifierStubContent> } {
    if (hasModifierFamilyPage(slug)) {
      return { kind: 'teaching', vm: this.getModifierFamilyPage(slug) };
    }
    return { kind: 'stub', vm: this.getModifierStubPage(slug) };
  },

  // A set is a launch system, not a modifier applied after launch: its teaching
  // home is the Set Encyclopedia, so a set's /freestyle/modifier/:slug path
  // redirects there and the launch is taught in one place. Returns the set path,
  // or null to let the modifier route render.
  modifierRouteRedirectTarget(slug: string): string | null {
    return modifierRouteTarget(slug);
  },

  // Modifier and operator rows live in freestyle_tricks for decomposition and
  // ADD math, but they are not tricks: the trick-detail route redirects them to
  // the page their modifier route settles on (the operator / modifier page, or a
  // set's own page) so they never render as a trick-detail entry.
  // A set with an active trick row is not redirected (pixie and fairy are
  // dual-role tricks); a set with none (whirling, railing, atomic) resolves to
  // its set page. Pure alias slugs
  // (a historical name or abbreviation with no canonical row of their own)
  // redirect to the canonical trick URL, keeping one canonical URL per trick.
  /**
   * GET /freestyle/tricks redirect decision. `?view=emerging` is a legacy or
   * guessed alias for the dedicated Emerging Vocabulary surface; without the
   * redirect the unknown view falls through to the default 'add' view silently,
   * producing a confusing "looked like a new surface but rendered the same
   * content" result. Returns the redirect target, or null to render the index.
   */
  tricksIndexRedirectTarget(view: string | undefined): string | null {
    return view === 'emerging' ? '/freestyle/emerging-vocabulary' : null;
  },

  trickRouteRedirectTarget(slug: string): string | null {
    // A retired standalone nickname (barraging) resolves straight to its
    // canonical set page in one hop, ahead of the alias-chain walk, because its
    // set target is not an active trick row the chain could land on.
    const retiredSet = RETIRED_SET_NICKNAME_REDIRECTS.get(slug);
    if (retiredSet) return `/freestyle/sets/${retiredSet}`;

    // Resolve the full redirect chain in one pass so any hyphenated spelling,
    // alias, alias-of-alias, or retired-with-survivor slug lands on the terminal
    // active canonical URL in a single 301, never a chain of hops. A visited set
    // and a bounded depth make a cyclic or malformed alias chain terminate
    // cleanly (fall through to a controlled 404) rather than loop or throw.
    const MAX_HOPS = 8;
    const visited = new Set<string>();
    let current = slug;
    let moved = false; // whether we have left the originally requested slug

    for (let hop = 0; hop < MAX_HOPS; hop++) {
      if (visited.has(current)) break; // cycle guard
      visited.add(current);

      // A trick slug is a single lowercase underscore token with no hyphens, so a
      // hyphenated request is a legacy or mistyped form: normalize and re-resolve.
      if (current.includes('-')) {
        const underscored = current.replace(/-/g, '_');
        if (underscored !== current) {
          current = underscored;
          moved = true;
          continue;
        }
      }

      // A migrated set or a modifier/operator lives on its own route; redirect there.
      if (isRouteMigratedSet(current)) return `/freestyle/sets/${current}`;
      const row = runSqliteRead('freestyleTricks.categoryBySlug', () =>
        freestyleTricks.categoryBySlug.get(current) as { category: string | null; is_active: number } | undefined,
      );
      if (row && (row.category === 'modifier' || row.category === 'operator')) {
        // The page the modifier route itself settles on, so a set stored as a
        // modifier row (stepping) reaches its set page in one hop.
        return modifierPageHref(current);
      }

      // An active canonical trick is the terminal target. Redirect to it only when
      // we arrived here from a different requested slug; an active canonical always
      // renders at its own URL, one canonical URL per trick.
      if (row && row.is_active === 1) {
        return moved ? `/freestyle/tricks/${current}` : null;
      }

      // Not an active canonical row: a pure alias, or a slug shadowing an inactive
      // archived row. Follow its alias edge and keep resolving toward the canonical.
      const alias = runSqliteRead('freestyleTrickAliases.getCanonicalForAlias', () =>
        freestyleTrickAliases.getCanonicalForAlias.get(current) as { trick_slug: string } | undefined,
      );
      if (alias && alias.trick_slug !== current) {
        current = alias.trick_slug;
        moved = true;
        continue;
      }

      // An operator slug with no trick row at all (backside, xdex), or only an
      // inactive set row (rooted), names a modifier, not a trick: send it to the
      // page its modifier route settles on, in one hop.
      if (!row || row.category === 'set') {
        const modifierRow = runSqliteRead('freestyleTrickModifiers.getBySlug', () =>
          freestyleTrickModifiers.getBySlug.get(current) as FreestyleTrickModifierRow | undefined,
        );
        if (isKnownModifier(current, modifierRow)) return modifierPageHref(current);
      }

      // A set that migrated out of the trick corpus has its set page as its home.
      if (isSetWithoutActiveTrick(current)) return `/freestyle/sets/${current}`;

      // Dead end: unknown slug, or a retired row with no registered survivor.
      break;
    }

    // No live canonical was reached: render the original slug, which the detail
    // service turns into a controlled 404 when it has no active row or record.
    return null;
  },

  getModifierStubPage(slug: string): PageViewModel<ModifierStubContent> {
    const row = runSqliteRead('freestyleTrickModifiers.getBySlug', () =>
      freestyleTrickModifiers.getBySlug.get(slug) as FreestyleTrickModifierRow | undefined,
    );
    if (!isKnownModifier(slug, row)) {
      throw new NotFoundError(`No modifier "${slug}"`);
    }
    const trickRows = runSqliteRead('freestyleTrickModifiers.listActiveTricksByModifierSlug', () =>
      freestyleTrickModifiers.listActiveTricksByModifierSlug.all(slug) as {
        slug: string; canonical_name: string; adds: number | null; trick_family: string | null;
      }[],
    );
    // The heading is chrome, so it takes the operator's display name, never the
    // registry's lowercase modifier_name.
    const glossary    = runSqliteRead('freestyleGlossaryTerms.listAll', () => glossaryTerms());
    const displayName = operatorDisplayName(slug, glossary);
    const axisKey     = operatorPageGroupOf(slug);
    const axis        = axisKey ? OPERATOR_INDEX_AXES.find(a => a.axisKey === axisKey) : undefined;
    const operator    = findOperator(slug);
    const typeLabel   = axis?.typeLabel
      ?? (row ? MODIFIER_TYPE_LABEL[row.modifier_type] ?? 'Modifier' : 'Modifier');
    const status      = operatorStatus(slug);
    // Siblings come from the operator-index axis. Set primitives (pixie, atomic,
    // and the rest) live in the Set Encyclopedia rather than the operator index,
    // so for a set slug fall back to its canonical-set related systems so its
    // detail page still offers the directional-mirror and kin links.
    const siblingSlugs = axis
      ? operatorPageGroupSlugs(axis.axisKey)
      : (findCanonicalSetBySlug(slug)?.relatedSystems ?? []).map(r => r.slug);
    const relatedModifiers = siblingSlugs
      .filter(s => s !== slug)
      .map(s => {
        const name = operatorDisplayName(s, glossary);
        const sRow = runSqliteRead('freestyleTrickModifiers.getBySlug', () =>
          freestyleTrickModifiers.getBySlug.get(s) as FreestyleTrickModifierRow | undefined,
        );
        // Link each sibling to the surface that actually resolves: the target it
        // redirects to, else its modifier page, else its set-encyclopedia page,
        // else drop it rather than render a link that 404s (a related system can
        // be a canonical set, e.g. rooting, which has no modifier page).
        const redirect = this.modifierRouteRedirectTarget(s);
        let href: string | null = null;
        if (redirect) href = redirect;
        else if (isKnownModifier(s, sRow)) href = `/freestyle/modifier/${s}`;
        else if (findCanonicalSetBySlug(s)) href = `/freestyle/sets/${s}`;
        return { slug: s, name, href };
      })
      .filter((m): m is { slug: string; name: string; href: string } => m.href !== null);
    const commonTricks = trickRows.slice(0, 12).map(t => ({
      slug: t.slug,
      name: trickDisplayName(t.canonical_name),
      adds: t.adds != null ? String(t.adds) : '?',
    }));
    return {
      seo: {
        title:       `${displayName} (Freestyle modifier)`,
        description: operatorDescriptor(slug) ?? `${displayName}: freestyle modifier reference.`,
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    `freestyle_modifier_${slug}`,
        title:      displayName,
      },
      navigation: {
        breadcrumbs: [
          { label: 'Freestyle', href: '/freestyle' },
          { label: 'Operators & Modifiers', href: '/freestyle/operators' },
          { label: displayName },
        ],
      },
      content: {
        slug,
        displayName,
        typeLabel,
        addLabel:    operatorAddLabel(row),
        notation:    operatorNotation(slug, row?.modifier_type),
        whatItIs:    operatorDescriptor(slug),
        decomposition:  operator?.decomposition ?? null,
        workedExamples: operator?.workedExamples ?? [],
        status,
        commonTricks,
        relatedModifiers,
        browseHref:  modifierBrowseHref(slug, modifierBrowse(), modifiersCarriedByActiveTricks()) ?? `/freestyle/search?q=${encodeURIComponent(slug)}`,
        baseAtom:    (() => {
          const atom = baseAtomCrossLinkFor(slug);
          return atom ? { label: `${operatorTitleCase(atom)} (base trick)`, href: `/freestyle/tricks/${atom}` } : null;
        })(),
      },
    };
  },

  /**
   * Canonical set slugs whose /freestyle/sets/:slug page renders directly.
   * Drives the sitemap enumeration of set-detail pages, parallel to the
   * freestyle trick pages.
   */
  listSitemapSetSlugs(): string[] {
    return canonicalSets().map((s) => s.slug);
  },

  /**
   * Modifier slugs whose /freestyle/modifier/:slug page renders directly. The
   * known-modifier universe is the modifier table and the operators (the same
   * gate as the detail route). Every slug the
   * route 301-redirects is excluded (set-first slugs and retired set nicknames,
   * which land on a /freestyle/sets/:slug page the set collector already
   * lists), using the route's own redirect decision so the two cannot drift.
   * Drives the sitemap enumeration of modifier pages, parallel to the freestyle
   * trick and set pages.
   */
  listSitemapModifierSlugs(): string[] {
    const rows = runSqliteRead('freestyleTrickModifiers.listAll', () =>
      freestyleTrickModifiers.listAll.all() as FreestyleTrickModifierRow[],
    );
    const slugs = new Set<string>(operatorRecords().map((o) => o.slug));
    for (const r of rows) slugs.add(r.slug);
    return [...slugs].filter((s) => !this.modifierRouteRedirectTarget(s)).sort();
  },

  /**
   * Family slugs whose /freestyle/families/:slug page renders directly: the
   * curated first-class Family Parents (same gate as getFamilyDetailPage).
   * Minor lineages have no page and are excluded. Drives the sitemap
   * enumeration of family pages, parallel to the set and modifier pages.
   */
  listSitemapFamilySlugs(): string[] {
    return publicDisplayFamilies()
      .filter((f) => isOfficialFamilyParent(f.slug))
      .map((f) => f.slug);
  },

  /**
   * GET /freestyle/families/:slug — Family detail page.
   * Renders only for a curated first-class Family Parent; minor lineages,
   * raw trick_family labels, and unknown slugs all return null, which the
   * controller maps to 404 (anti-enumeration, same as the set pages).
   * Projects the glossary family card's teaching text and the family's
   * lowest-ADD members. An umbrella family (Down: variant branches, no raw
   * rows of its own) draws its members from every variant.
   */
  getFamilyDetailPage(slug: string): PageViewModel<FreestyleFamilyDetailContent> | null {
    if (!hasFamilyPage(slug)) return null;

    const displayName =
      familyLabels().get(slug)
      ?? (slug.charAt(0).toUpperCase() + slug.slice(1));
    // Indefinite article for the "What is a/an <Name>?" heading: vowel-initial
    // family names (Illusion, Osis) read "an", everything else "a".
    const displayArticle = /^[aeiou]/i.test(displayName) ? 'an' : 'a';

    const allRows = runSqliteRead('freestyleTricks.listAllWithPending', () =>
      freestyleTricks.listAllWithPending.all() as FreestyleTrickRowWithStatus[],
    );
    const { ctx, modifierLinkRows } = buildTrickIndexShapingContext(allRows);
    const rungOf = buildOperatorRungLookup(modifierLinkRows);
    const familyMap = buildFamilyMembershipMap(allRows.filter(r => r.is_active === 1));

    const { memberRows, isUmbrella, variantBranches } = familyPageMembership(slug, familyMap);
    const group = buildFamilyGroup(slug, memberRows, ctx, rungOf);

    const memberLinkOf = (card: DictionaryTrickCard): FamilyDetailMemberLink => ({
      displayName: card.displayName,
      href:        card.href,
      addsLabel:   card.addsLabel,
      mediaHref:   card.hashtagHref,
    });

    // Umbrella family: a roster root with variant branches and no raw
    // trick_family rows of its own, so its members come from every variant.
    const memberCards: DictionaryTrickCard[] = isUmbrella
      ? variantBranches.flatMap(branch =>
          buildFamilyGroup(branch.slug, familyMap.get(branch.slug) ?? [], ctx, rungOf).cards)
      : group.cards;

    // A card whose ADD is not a number sorts after every numbered one.
    const addsOf = (c: DictionaryTrickCard): number => {
      const adds = parseInt(c.addsLabel, 10);
      return Number.isNaN(adds) ? Number.POSITIVE_INFINITY : adds;
    };
    const exampleTricks = [...memberCards]
      .sort((a, b) => addsOf(a) - addsOf(b) || a.displayName.localeCompare(b.displayName))
      .slice(0, FAMILY_PAGE_EXAMPLE_COUNT)
      .map(memberLinkOf);

    const record = familyRecord(slug);

    const familyLabelOf = (s: string): string =>
      familyLabels().get(s)
      ?? (s.charAt(0).toUpperCase() + s.slice(1).replace(/[-_]/g, ' '));
    // A related family with its own page links there; anything else stays on the
    // family-filtered dictionary.
    const siblingFamilies = (record?.relatedFamilySlugs ?? []).map(s => ({
      name: familyLabelOf(s),
      href: familyPageHref(s) ?? `/freestyle/tricks?family=${s}`,
    }));

    const parentSlug = familyParentOf().get(slug) ?? null;
    const branchParent = parentSlug
      ? {
          name: familyParentLabels().get(slug) ?? familyLabelOf(parentSlug),
          href: familyPageHref(parentSlug) ?? familyBrowseHref(parentSlug),
        }
      : null;

    const orientation = `The ${displayName} family groups the tricks that share the ${displayName.toLowerCase()} structure, from its simplest form to deep operator compounds.`;

    return {
      seo: {
        title: `${displayName} Family (freestyle trick family)`,
        description:
          `${displayName} freestyle trick family: what it is, why it matters, how to ` +
          `recognize one, example tricks, and related families.`,
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    `freestyle_family_${slug}`,
        title:      `${displayName} Family`,
      },
      navigation: {
        breadcrumbs: [
          { label: 'Freestyle',        href: '/freestyle' },
          { label: 'Trick Dictionary', href: '/freestyle/tricks' },
          { label: 'Families',         href: '/freestyle/tricks?view=family' },
          { label: displayName },
        ],
      },
      content: {
        slug,
        displayName,
        displayArticle,
        branchParent,
        hook:                 record?.hook ?? null,
        hookFitsHero:         fitsHeroLine(record?.hook),
        plainLanguageReading: record?.plainLanguageReading ?? null,
        description:          record?.description ?? orientation,
        importance:           record?.importance ?? null,
        howToRecognize:       [...(record?.howToRecognize ?? [])],
        exampleTricks,
        memberCount:   memberCards.length,
        allTricksHref: familyBrowseHref(slug),
        siblingFamilies,
      },
    };
  },

  /**
   * GET /freestyle/sets/:slug — the redirect for a legacy set name whose set
   * lives under another name (barraging, whose set is Furious). Returns the
   * redirect path, or null when the slug is a live set (render it) or unknown
   * (404).
   */
  setRouteRedirectTarget(slug: string): string | null {
    const retiredSet = RETIRED_SET_NICKNAME_REDIRECTS.get(slug);
    return retiredSet ? `/freestyle/sets/${retiredSet}` : null;
  },

  /**
   * GET /freestyle/sets/:slug — Set detail page.
   * Returns null when the slug does not resolve to
   * a canonical-set entry; controller maps null → 404.
   */
  getCanonicalSetDetailPage(slug: string): PageViewModel<FreestyleSetDetailContent> | null {
    const set = findCanonicalSetBySlug(slug);
    if (!set) return null;

    const subtypeLabel = SET_SUBTYPE_SPECS.find(s => s.key === set.subtype)?.label ?? set.subtype;

    // Example tricks: tricks linked to this set's slug in the modifier-link
    // table. Sets without a registered modifier (most holden-only entries)
    // produce an empty array.
    const linkRows = runSqliteRead('freestyleTrickModifiers.listTricksByModifier', () =>
      freestyleTrickModifiers.listTricksByModifier.all() as FreestyleTrickModifierLinkRow[],
    );
    const allActiveRows = runSqliteRead('freestyleTricks.listAll', () =>
      freestyleTricks.listAll.all() as FreestyleTrickRow[],
    );
    const rowsBySlug = new Map<string, FreestyleTrickRow>(
      allActiveRows.map(r => [r.slug, r]),
    );
    // Per-trick media coverage, built the same way the browse rows build it, so
    // the set page surfaces the clips the platform already owns.
    const allWithPending = runSqliteRead('freestyleTricks.listAllWithPending', () =>
      freestyleTricks.listAllWithPending.all() as FreestyleTrickRowWithStatus[],
    );
    const { ctx: setCtx } = buildTrickIndexShapingContext(allWithPending);
    // Record-only coverage gets no gallery link: a record's own video is not a
    // curated gallery item, so the link would dead-end on an empty gallery. The
    // linkable case resolves its gallery token the same way the browse rows and
    // the trick detail page do, so a trick whose clips are tagged only under a
    // folded alias links on that alias rather than on a canonical slug the
    // gallery holds nothing under.
    const mediaHrefFor = (s: string): string | null => {
      const cov = setCtx.mediaCoverageBySlug.get(s) ?? 'none';
      return hasLinkableMediaCoverage(cov) ? galleryHrefForTrick(s) : null;
    };
    const linkedTrickSlugs = new Set<string>(
      linkRows.filter(l => l.modifier_slug === set.slug).map(l => l.trick_slug),
    );
    const exampleTricks: SetDetailExampleTrick[] = [...linkedTrickSlugs]
      .map(s => rowsBySlug.get(s))
      .filter((r): r is FreestyleTrickRow => r !== undefined)
      .sort((a, b) => a.canonical_name.localeCompare(b.canonical_name))
      .map(row => ({
        slug:                row.slug,
        displayName:         trickDisplayName(row.canonical_name),
        href:                `/freestyle/tricks/${row.slug}`,
        adds:                row.adds ?? null,
        addsLabel:           row.adds ? `${row.adds} ADD` : '? ADD',
        operationalNotation: row.operational_notation ?? '',
        mediaHref:           mediaHrefFor(row.slug),
      }));

    // Only a set with its own section in the dictionary's By set view links to it.
    const browse = modifierBrowse();
    const setBrowseHref =
      browse.groupOf(set.slug) === SET_UPTIME_CLUSTER
        ? modifierBrowseHref(set.slug, browse, modifiersCarriedByActiveTricks())
        : null;
    const education = buildSetEducationContent(set.slug, allActiveRows);

    // Sibling navigation: previous / next set within the same subtype,
    // in set display order (matches the encyclopedia card grid order). Null
    // on the first / last set within the subtype.
    const subtypeSiblings = canonicalSets().filter(s => s.subtype === set.subtype);
    const siblingIdx = subtypeSiblings.findIndex(s => s.slug === set.slug);
    const buildSibling = (s: SetRecord | undefined): SetDetailSibling | null =>
      s ? { slug: s.slug, displayName: s.displayName, href: `/freestyle/sets/${s.slug}` } : null;
    const previousSet = siblingIdx > 0
      ? buildSibling(subtypeSiblings[siblingIdx - 1])
      : null;
    const nextSet = siblingIdx >= 0 && siblingIdx < subtypeSiblings.length - 1
      ? buildSibling(subtypeSiblings[siblingIdx + 1])
      : null;

    return {
      seo: {
        title:       `${set.displayName} (set system)`,
        description:
          `${set.displayName} canonical set ontology: formula, movement explanation, ` +
          `related systems, and example tricks.`,
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_set_detail',
        title:      set.displayName,
      },
      navigation: {
        breadcrumbs: [
          { label: 'Freestyle', href: '/freestyle' },
          { label: 'Sets',      href: '/freestyle/sets' },
          { label: set.displayName },
        ],
      },
      content: {
        slug:                  set.slug,
        displayName:           set.displayName,
        subtype:               set.subtype,
        subtypeLabel,
        formula:               set.formula,
        whatItIs:              set.movementExplanation,
        formulaNote:           education ? education.jobNotation : '',
        reviewNotice:          shapeReviewNotice(SET_REVIEW_ASPECTS[set.slug] ?? null),
        relatedSystems:        set.relatedSystems.map(r => ({
          slug:  r.slug,
          label: r.label,
          href:  `/freestyle/sets/${r.slug}`,
        })),
        exampleTricks,
        hasExampleTricks:      exampleTricks.length > 0,
        setBrowseHref,
        previousSet,
        nextSet,
        education,
      },
    };
  },

  /**
   * GET /freestyle/sets — Set Encyclopedia, the one set page.
   *
   * The set list first, each set a name and one line linking to its detail
   * page at /freestyle/sets/:slug; then how sets are built, the uptime
   * reinterpretation ladders, Holden's compilation verbatim, and the sources.
   * Tricks grouped by set are the dictionary's By set view, linked once.
   */
  getSetsEncyclopediaPage(): PageViewModel<FreestyleSetsEncyclopediaView> {
    // Compact movement: first sentence of the explanation. Splits on
    // ". " (period-space) which preserves abbreviations within a sentence.
    // Falls back to the full string when no sentence-break is found.
    const compactFirstSentence = (full: string): string => {
      const cleaned = full.trim();
      const sentenceBreak = cleaned.indexOf('. ');
      if (sentenceBreak === -1) return cleaned;
      // Include the period; drop the trailing space.
      return cleaned.slice(0, sentenceBreak + 1);
    };

    const shapeEncyclopediaCard = (s: SetRecord): EncyclopediaSetCard => ({
      slug:            s.slug,
      displayName:     s.displayName,
      compactMovement: compactFirstSentence(s.movementExplanation),
      detailHref:      `/freestyle/sets/${s.slug}`,
    });

    const subtypeSections: EncyclopediaSubtypeSection[] = SET_SUBTYPE_SPECS.map(spec => {
      // A set held off the list while its status is undecided keeps its page.
      const cards = canonicalSets()
        .filter(s => s.subtype === spec.key && !s.heldFromEncyclopediaList)
        .map(shapeEncyclopediaCard);
      return {
        key:   spec.key,
        label: spec.label,
        intro: spec.intro,
        count: cards.length,
        cards,
      };
    }).filter(section => section.count > 0);

    // The section ids are the targets of the permanent redirects from the two
    // retired set addresses, so they stay stable.
    const contents: EncyclopediaMiniTocEntry[] = [
      ...subtypeSections.map(section => ({
        anchorId: `set-subtype-${section.key}`,
        label:    section.label,
      })),
      { anchorId: SETS_SECTION_IDS.howSetsAreBuilt, label: 'How Sets Are Built' },
      { anchorId: SETS_SECTION_IDS.uptime,          label: 'How Sets Relate to Other Moves' },
      { anchorId: SETS_SECTION_IDS.holden,          label: 'Historical Move-Set Reference' },
      { anchorId: SETS_SECTION_IDS.sources,         label: 'Sources and Attribution' },
    ];

    const crossLinks: EncyclopediaCrossLinks = {
      dictionarySetLabel:  'Trick Dictionary: Tricks Grouped by Set',
      dictionarySetHref:   '/freestyle/tricks?view=set',
    };

    const ladders: UptimeReinterpretationLadderView[] = UPTIME_REINTERPRETATION_LADDERS.map(l => ({
      setName:          l.setName,
      setNotation:      l.setNotation,
      reinterpretation: l.reinterpretation,
      steps:            l.steps,
      sourceCitation:   l.sourceCitation,
      conflictNote:     l.conflictNote,
      anchorId:         `ladder-${movesAnchorSlug(l.setName)}`,
    }));

    return {
      seo: {
        title:       'Set Encyclopedia',
        description:
          'Every named freestyle set, how it sends the bag up to begin a trick and ' +
          'how it is built, with the historical community list of set notation.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_sets_encyclopedia',
        title:      'Set Encyclopedia',
        intro:      'Each named set, the movement that sends the bag up and begins a trick, has its own entry here.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: {
        intro:
          'A set sends the bag up and places it for the rest of the trick. A named set, such as ' +
          'Pixie or Stepping, adds a movement as the bag rises.',
        subtypeSections,
        contents,
        crossLinks,
        sectionIds: SETS_SECTION_IDS,
        howSetsAreBuilt: {
          canonicalFormula: '(toe | clip) > [(same | op)(in | out) dexterity]* > (same | op)(toe | clip)',
          softenerNote:
            'The dictionary\'s notation adds more moves to this base: swirls and twirls, body moves such ' +
            'as Ducking, Diving and Spinning, Symposium (jumping off the foot that circles the bag, while ' +
            'the other foot stays off the ground during the dex), unusual surfaces and tricks with a spin ' +
            'after the dex, such as Torque.',
        },
        ladders,
        holden: this.getHoldenCompilation(),
      },
    };
  },

  /**
   * Chris Holden's community compilation of set names and notation (circa
   * 2003), reproduced verbatim as an archive on /freestyle/sets. Its names,
   * groupings and formulas are the compilation's own and may differ from the
   * platform's; a name links only where it is exactly a live trick slug, to the
   * page that slug's trick address settles on.
   */
  getHoldenCompilation(): HoldenCompilationView {
    // Every row keeps its move-<slug> anchor so links into a single
    // compilation entry still resolve on /freestyle/sets.
    const trickRows = runSqliteRead('freestyleTricks.listAll', () =>
      freestyleTricks.listAll.all() as FreestyleTrickRow[],
    );
    const trickSlugs = new Set<string>(trickRows.map(r => r.slug));

    const shape = (label: string, notation: string | null): FreestyleMoveLabel => {
      const slug = movesAnchorSlug(label);
      const isTrick = trickSlugs.has(slug);
      return {
        label,
        notation,
        matchSlug: isTrick ? slug : null,
        trickHref: isTrick ? this.trickRouteRedirectTarget(slug) ?? `/freestyle/tricks/${slug}` : null,
        anchorId:  `move-${slug}`,
      };
    };
    const shapeBare = (label: string): FreestyleMoveLabel => shape(label, null);

    return {
        basicSets: [
          shape('Pixie',                       'TOE > SAME IN [DEX] >'),
          shape('Fairy',                       'TOE > SAME OUT [DEX] >'),
          shape('Nuclear',                     'CLIP > SAME OUT >'),
          shape('Miraging',                    'SET > OP IN [DEX] >'),
          shape('Stepping',                    'CLIP > OP IN [DEX] >'),
          shape('Quantum',                     'TOE > OP IN [DEX] > (op side component)'),
          shape('Slapping',                    'TOE > OP IN [DEX] > (same side component)'),
          shape('Bubba',                       'CLIP > OP OUT [DEX] >'),
          shape('Atomic',                      'TOE > OP OUT [DEX] > (op side component)'),
          shape('Tapping',                     'TOE > OP OUT [DEX] (plant) > (same side component)'),
          shape('Terraging (Double Pixie)',    'TOE > SAME IN [DEX] > SAME IN [DEX] >'),
          shape('Barraging (High Stepping)',   'CLIP > OP IN [DEX] > SAME IN [DEX] >'),
          shape('Sailing (Pixie Illusion)',    'TOE > SAME IN [DEX] > OP OUT [DEX] >'),
          shape('Blurry (Stepping Paradox)',   'CLIP > OP IN [DEX] > OP OUT [DEX] > (op side)'),
          shape('Frantic',                     'TOE > SAME IN [DEX] > OP IN [DEX] >'),
          shape('Flailing',                    'SET > (no plant while) OP OUT [BOD] [DEX] >'),
          shape('Fairy Atomic',                'TOE > SAME OUT [DEX] > OP OUT [DEX] >'),
          shape('Shooting',                    'CLIP > OP IN [DEX] > OP OUT [PDX][DEX] >'),
          shape('Furious',                     'CLIP > OP IN [DEX] > SAME IN [DEX] > OP IN [DEX] >'),
          shape('Infracting',                  'Opposite of a Refraction, done as a set'),
        ],
        spinningVariants: [
          'Fairy Spinning', 'Pixie Inspinning', 'Sonic', 'Peeking', 'Leaning',
          'Go-Go', 'Surging', 'Twinspinning', 'Neutron',
        ].map(shapeBare),
        whirlSwirlVariants: [
          'Swirling', 'Whirling', 'Blazing', 'Scattered', 'Shattered',
          'Pogo', 'Blistering', 'Broken',
        ].map(shapeBare),
        unsVariants: [
          'Finchy', 'Pixie Pinching', 'Twisted', 'Snapping', 'Arctic',
        ].map(shapeBare),
        antisymposium: [
          'Rooting / Rooted', 'Zoid',
        ].map(shapeBare),
        components: [
          'Ducking', 'Diving', 'Spinning', 'Inspinning', 'Gyro',
        ].map(shapeBare),
    };
  },

  /**
   * "Freestyle by the Numbers": the histogram cards that summarize how the
   * dictionary distributes across difficulty, dexterity count, entry set,
   * family ending, and body movement. A card whose dimension a dictionary view
   * groups by links to that view; the dexterity card is summary-only, because
   * no view groups tricks by dex count. Every card shares one denominator so
   * the cards are directly comparable.
   */
  getByTheNumbersPage(): PageViewModel<FreestyleByTheNumbersContent> {
    const trickRows = runSqliteRead('freestyleTricks.listAll', () =>
      freestyleTricks.listAll.all() as FreestyleTrickRow[],
    );
    const linkRows = runSqliteRead('freestyleTrickModifiers.listTricksByModifier', () =>
      freestyleTrickModifiers.listTricksByModifier.all() as FreestyleTrickModifierLinkRow[],
    );
    const { cards, note } = buildFreestyleByNumbers(trickRows, linkRows, measureFamilyHistogram());

    return {
      seo: {
        title: 'Freestyle by the Numbers',
        description: 'How the freestyle Trick Dictionary breaks down by difficulty, dexterity count, entry set, family ending, and body movement.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_by_the_numbers',
        title:      'Freestyle by the Numbers',
        intro:      'How the tricks in the Trick Dictionary are spread by ADD, dex count, beginning, family ending and body movement.',
      },
      navigation: {
        contextLinks: [{ label: 'Back to Freestyle Footbag', href: '/freestyle' }],
      },
      content: { cards, note },
    };
  },

  getLandingPage(): PageViewModel<FreestyleLandingContent> {
    const typeCounts = runSqliteRead('freestyleRecords.countPublicByType', () =>
      freestyleRecords.countPublicByType.all() as { record_type: string; n: number }[],
    );

    const trickRows = runSqliteRead('freestyleTricks.listAll', () =>
      freestyleTricks.listAll.all() as FreestyleTrickRow[],
    );

    const totalRecords = typeCounts.reduce((sum, r) => sum + r.n, 0);

    // Merged Featured strip: competition formats and demonstrations in one
    // compact curated grid. Formats lead because they're conceptual anchors
    // of the vocabulary; demonstrations follow as exemplars.
    // No prose paragraphs; captions are one-line context max.
    // Every featured clip is a curated media row; a card whose row the curator
    // seed has not stored yet is left out of the strip rather than shown empty.
    const featuredCards: Array<Omit<FreestyleFeaturedItem, 'media'> & { media: VideoMedia | null }> = [
      {
        key:     'circle',
        title:   'Circle Contest',
        caption: 'Players take turns, judged on variety and density.',
        media:   loadSiteVideoMedia('freestyle_circle', 'Worlds 2017 Open Circle Finals'),
      },
      {
        key:     'sick3',
        title:   'Sick 3',
        caption: 'Three tricks linked into one string.',
        media:   loadSiteVideoMedia('freestyle_sick_3', 'World Footbag Championships 2022: Sick 3'),
      },
      {
        key:     'shred30',
        title:   'Shred 30',
        caption: 'Thirty seconds, scored on difficulty and variety.',
        media:   loadSiteVideoMedia('freestyle_shred_30', 'Taishi Ishida, World Footbag Championships 2020 Shred 30'),
      },
      {
        key:     'reese-1988',
        title:   '1988 World Footbag Championships: Freestyle Routine',
        caption: 'Featuring Rick Reese.',
        media:   loadSiteVideoMedia('freestyle_reese_1988', 'Rick Reese, Worlds 1988 Freestyle Routine'),
      },
      {
        key:     'conlon-1998',
        title:   "1998 World Footbag Championships Women's Freestyle Finals",
        caption: 'Samantha Conlon and Carol Wedemeyer.',
        media:   loadSiteVideoMedia('freestyle_conlon_1998', "1998 Worlds Women's Freestyle Finals"),
      },
      {
        key:     'worlds-2023-team',
        title:   'World Footbag Championships 2023: Team Freestyle Finals (1st Place)',
        caption: 'Scott Davidson and Tuan Vu. Medellín, Colombia.',
        media:   loadSiteVideoMedia('freestyle_worlds_2023_team', 'Worlds 2023 Team Freestyle Finals, 1st Place'),
      },
      {
        key:     'san-marino-2026',
        title:   'Footbag 2026: San Marino',
        caption: 'Featuring Jim Penske; footage by jay7bah.',
        media:   loadSiteVideoMedia('freestyle_san_marino_2026', 'Footbag 2026: San Marino'),
      },
      {
        key:     'fountain-shred',
        title:   'Fountain Shred',
        caption: 'A sideline shred at the 2017 World Footbag Championships in Portland.',
        media:   loadSiteVideoMedia('fountain_shred', 'Fountain Shred'),
      },
    ];
    const featured = featuredCards.filter(
      (card): card is FreestyleFeaturedItem => card.media !== null,
    );

    return {
      seo: {
        title: 'Freestyle',
        description: 'Freestyle footbag: what it is, how to start, and the records, competition, and history behind the sport.',
      },
      page: {
        sectionKey: 'freestyle',
        pageKey:    'freestyle_landing',
        title:      'Freestyle Footbag',
        intro: 'Learn freestyle footbag, from your first trick to the full Trick Dictionary.',
      },
      content: {
        mascotSrc: '/img/freestyle-mascot.svg',
        mascotAlt: 'Freestyle footbag mascot icon',
        intro: {
          heading: 'What Is Freestyle Footbag?',
          paragraphs: [
            // The one answer to what freestyle is: Start links here rather
            // than repeating it. Freestyle Concepts covers how tricks are
            // built in depth.
            'Freestyle footbag is keeping a small bag in the air while linking tricks. Most tricks use the feet and legs, but players can also catch and roll the bag on the head, shoulders and chest. Tricks are built from simple parts: "Spinning Whirl" is a Whirl with a spin added.',
          ],
        },
        demoVideo: loadSiteVideo('freestyle_demo'),
        featured,
        totalTricks:  trickRows.length,
        totalRecords,
      },
    };
  },
};
