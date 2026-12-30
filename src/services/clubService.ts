/**
 * ClubService -- club lifecycle and roster.
 *
 * Owns:
 *   - Club lifecycle: create (with standard hashtag reservation), edit,
 *     activate/deactivate, archive
 *   - The one write onto a club's own content, whoever performs it: a co-leader
 *     editing the club they lead, and an administrator correcting a club its
 *     leaders cannot or will not put right. The authority is an argument, not a
 *     second implementation, so the field rules cannot drift between the two
 *     doors onto the same act.
 *   - The club's hashtag move, which only an administrator makes: the hashtag
 *     is the club's permanent handle and its address, so no co-leader moves it.
 *   - Candidate promotion: a legacy club candidate becomes a live clubs row
 *     (admin override, or a wizard confirmation applied when onboarding
 *     completes; ClubCleanupService and MemberOnboardingService delegate here).
 *     The checks and the web-address validation (network I/O) run in
 *     preparePromotion, before any transaction; the writes run in
 *     promoteCandidateInTx inside the caller's transaction
 *   - Duplicate clubs, judged by the one rule in clubDuplicates on every path
 *     that adds a club or changes its name or place. Creation shows what it
 *     matches and lets the creator take over an old record
 *     (`attachCandidateToClub`, which promotion shares)
 *   - Combining two records of one club (`combineClubs`), on an
 *     administrator's decision from the cleanup queue or the club's admin
 *     record: in one transaction everything naming the extra record moves to
 *     the kept one and the extra one is archived. Its hashtag stays reserved
 *     and nothing redirects from it. The Active Player ledger is append-only
 *     and goes on naming the old club. The rows of somebody who has died or
 *     deleted their account move too, but only a club's current people are
 *     counted, take a co-leader's place, or reopen an inactive kept club.
 *     Every member it puts in the kept club is mailed, a waiting Yes it applied
 *     included, and its preview mails nobody. A waiting Yes on the extra record
 *     outlasts whatever its holder answered on the kept one
 *   - The audit entry of a combine, a promotion or a creation that takes over an
 *     old record names by id and state everything it moved, closed or dropped,
 *     so a mistake can be put right by hand; that list never holds a person's
 *     name, an address or what a member typed
 *   - Co-leader management: a flat, equal set of co-leaders (creator is the
 *     first; self-volunteer adds more; step-down and leave
 *     remove one's own)
 *   - Roster management (self-service join, leave, make primary)
 *   - The club's cover photo pointer (`clubs.cover_media_id`): who may set or
 *     clear it, and where it shows
 *   - A member's report that a club is no longer active, filed and withdrawn
 *     from the club's page: one per member per club, filed by a member with
 *     Tier 1 benefits who is not a co-leader, on an active club only, rate
 *     limited per member (`club_report_rate_limit_per_hour`). Its maker sees and
 *     may withdraw a standing report whatever their tier has become. Where the club
 *     has shown a sign of life from anyone else within the last year the
 *     member confirms first. A report never changes the club and writes no
 *     audit row; ClubCleanupService decides whether it reaches an admin.
 *
 * Does not own:
 *   - Media (MediaGalleryService). A cover photo is an ordinary member photo,
 *     uploaded through entityCoverPhoto and CuratorMediaService.
 *   - Payments (PaymentService)
 *
 * Required patterns:
 *   - SA only: no `deleted_at` on `clubs`; use `clubs_all` for archived queries.
 *   - Co-leaders are a flat equal set (`role='co-leader'`), max 5 per club; a
 *     member co-leads at most three clubs and holds at most three current
 *     clubs, each cap counted before insert (`clubCaps`). A
 *     co-leader acts only on themselves (edit own contact, step down, leave);
 *     removing another co-leader is admin-only. Zero co-leaders is a tolerated
 *     leaderless state: the club persists and stays listed, and only a member
 *     with Tier 1 benefits may join it. A Tier 0 member's first join grants an
 *     Active Player period, and the co-leaders' join email is the human check
 *     on that grant, so a club with nobody to receive it refuses the join.
 *   - Standard hashtag (`#club_{slug}`) persisted via `mediaTags.insertStandardTag` at
 *     creation; permanent (not HD). A standardized hashtag is reserved for
 *     good: an administrator's move gives the club a new tag row and leaves the
 *     old one in place, so no other club can take the old hashtag. The club that
 *     gave it up can move back to it, onto the same row.
 *   - Every club hashtag opens with the club's country token, on every path that
 *     makes one: country, city, then the club's own name where it has one
 *     (`defaultClubSlug`), and a creator or an
 *     administrator varies only the part after the country. No path adds a number
 *     to tell two clubs apart; promotion refuses a candidate nothing distinguishes.
 *   - The slug, typed or made by default, folds by the one rule (`slugifyForTag`).
 *     A city holding letters with no a to z form gives no default, so the creator
 *     types a hashtag. A country page groups its regions, and names their anchors,
 *     by the same rule; a region in another script keeps its own spelling and takes
 *     a numbered anchor.
 *     A typed slug first loses a pasted `#club_` and country
 *     (`stripStandardPrefix`), so the prefix is never stored twice. A typed slug that the strip or the fold
 *     changes creates nothing: `createClub` answers `slug_folded` so the creator
 *     sees the permanent hashtag before it is fixed. An administrator's hashtag
 *     move judges its typed slug by the same strip and `checkTypedSlug` rules.
 *   - Every path that writes a club row's location applies `resolveClubRegion`,
 *     creation and co-leader edit alike: a country with an official state or
 *     province set must name one, stored as the FULL NAME, with a submitted
 *     code folded to it. On an edit the region is resolved against whichever
 *     country the row will carry once the edit lands, since changing the
 *     country changes both whether a region is required and which names count. The country page groups by
 *     region only when every club in that country has one, so a single
 *     region-less row flattens the whole country into one list. This is the
 *     opposite of the member column, which stores the two-letter code for the
 *     roster; nothing joins them and they must not be unified. The fold
 *     happens at the write path only: correcting a misspelling already on a row
 *     stays a curated-data fix made at source, so the render layer is never
 *     taught a geography table.
 *   - Every path that writes a club row's city (creation, co-leader edit,
 *     administrator correction, promotion) applies the member city casing
 *     rule: a city with no capital letter has each word capitalized, and any
 *     other city is stored as written.
 *   - On creation and content edit, the typed name, description, city and
 *     region are cleaned with the shared sanitizer before validation, so the
 *     required, length, region-match and duplicate-name checks see what is
 *     stored; a comparison with a stored value reads it cleaned too. A club
 *     description is at most 2000 characters.
 *   - A club may say the days, time and place it kicks, all optional and
 *     written on creation and content edit. The time is local to the zone the
 *     leader chose, so a time needs a zone and at least one day; the club page
 *     shows it with the UTC time of the next session. A place that holds a
 *     contact detail is withheld from a non-member by the description's own
 *     test, and the days and time still show.
 *   - A content edit checks the club's website only when the address changed or
 *     is hidden. A changed address that fails refuses the save; an unchanged one
 *     never does, and a hidden one that passes is shown again, which is audited
 *     as `external_url_shown`. The check is network I/O and runs before the
 *     transaction, so the write reads the row and the co-leader's role again
 *     and changes only the fields the submission moved.
 *   - Every club row names a country: creation requires one, and promotion
 *     refuses a candidate that carries none, since nobody triggering it can
 *     supply one. The clubs index lists only countries that name a country
 *     page, so a blank country already on a row never renders a nameless link.
 *   - A club's country is stored as the country picker's canonical name, the
 *     one spelling members and events use too, so a club lands on the same
 *     country page and in the same duplicate checks as its neighbours.
 *     Creation and an administrator's correction refuse a country the picker
 *     does not offer and fold an alias to its canonical name; promotion folds
 *     the candidate's country when the picker recognises it and otherwise keeps
 *     the curated country as written. A club does not move between countries: its
 *     co-leaders cannot change the country, and only an administrator's
 *     correction of a mistake reaches it.
 *   - Club display names are not required to be globally unique; the hashtag is the
 *     canonical identifier. Within one country a name is still held by at most
 *     one listed club, ignoring capitals, accents and punctuation, blocked with
 *     no override on creation, edit and promotion alike; a club's own row never
 *     collides with itself, so a co-leader can recase or repunctuate their own
 *     name. An old record holding the name stops creation until the creator
 *     says it is their club or chooses another name; on an edit it asks and never
 *     refuses, since an editor cannot take the record over. A club in the same city
 *     never blocks: the creator or co-leader says theirs is different, and an
 *     administrator sees the matches before saving. That answer covers only the
 *     clubs the form listed, so one listed since is shown before anything is
 *     saved. An archived club, and an
 *     archived or junk candidate, never matches, because archiving frees the
 *     name.
 *   - A sign-up answer about an old record that cannot become its own club
 *     waits on the affiliation row as `needs_review`, and is applied when an
 *     administrator gives the record a club, or its creator takes the record
 *     over. The answer of somebody who has since died or deleted their account
 *     is not applied: their row joins the old roster with the rest.
 *   - A sign-up Yes about a club the person says is not active anymore keeps
 *     the past membership and nothing else: no membership, no leadership, no
 *     revival and no new club. Confirming an old club at sign-up is never a
 *     first-time join, so only a join from a club's page grants the Active
 *     Player period.
 *   - A club has no club-level contact field; it is reachable through its
 *     co-leaders' own contact. The creator's own contact serves the new club,
 *     so creation requires no contact field, only that it shows. Promoted candidates derive their
 *     hashtag by the rule the data pipeline shares (`deriveClubTag`), with the club id
 *     derived deterministically from the legacy key so promotion is idempotent
 *     and concurrency-safe (PK collision resolves as already-promoted).
 *   - A successful leadership claim, like a new current affiliation, revives an
 *     inactive club to 'active'. Archiving is final: an archived club refuses a
 *     claim and is never revived.
 *   - Co-leader contact exposure (`showContact` on `ClubLeader`) is role-based
 *     and member-scoped: current co-leaders' emails render to authenticated
 *     viewers only. Nobody becomes a co-leader with a hidden email: creating a
 *     club and volunteering refuse without the member's own agreement to show
 *     it, and a claim at sign-up without it ends in membership only. The
 *     agreement (MemberService's `agreeToContactInTx`) is applied in the
 *     transaction that gives the role. On the
 *     club detail page, leader identities are member-visible too: the
 *     view-model carries an empty leaders list for anonymous viewers.
 *   - When showContact is false the contact email is absent from the rendered HTML in
 *     every form: no mailto anchor, no email class attribute, no copy-paste fallback.
 *     The template branches on showContact alone, never on status; tests assert the
 *     absence of contact artifacts in the HTML. Leaders with a non-renderable status are
 *     filtered out in the service before rendering, not in the template. A viewer who is not a
 *     member (a signed-out visitor, or a registrant still onboarding) sees neither the leaders
 *     section nor the club member roster; a bounded prompt renders in place of the roster, to log
 *     in for a visitor and to finish onboarding for a registrant. In place of the Join control the
 *     same viewer is told joining needs membership, with log-in back to the club page or the
 *     onboarding wizard (membershipPrompt).
 *   - showContact fails closed for unknown or newly-introduced leader statuses: a new status maps
 *     to false unless its mapping explicitly chooses true with documented justification.
 *   - Only a member who co-leads the club here is shown or counted as its leader.
 *     Nobody from the old records is, whatever role those records give them: a
 *     `club_bootstrap_leaders` row only decides who is asked at sign-up whether
 *     they lead the club. A confirmed claim, made when the claiming member
 *     completes onboarding, makes them a live co-leader in `club_leaders`, with
 *     the edit permissions and contact exposure every co-leader holds, unless the
 *     club is at its five-co-leader cap, they already co-lead three clubs, or
 *     their email is hidden and they did not agree to show it.
 *   - An active club carried over from the old site says that nobody has signed
 *     on, on its page and its country card, until its first member joins. Past
 *     memberships count, so the note never returns.
 *   - A member holding any current club affiliation holds exactly one primary.
 *     Every path that creates an affiliation makes it primary when the member
 *     held none, and leaving the primary promotes the earliest-joined survivor
 *     in the same transaction, so no survivor is left without a primary. Which
 *     held affiliation is primary changes only through the member's explicit swap,
 *     which clears the outgoing designation before setting the incoming one
 *     because the one-primary index is enforced row by row.
 *   - The club roster reads both memberships a club can have: the imported
 *     affiliations and the members who joined here. A person holding one of
 *     each is listed once, as their live member identity. Every other imported
 *     name, contacts and leaders included, is marked unconfirmed. Every member count,
 *     on a club card and on the world map, covers only living members who
 *     joined here, each once per club and once per country, and a country counts
 *     only the clubs its directory lists; a club or a country with none shows
 *     no number. Leaving, or an administrator's removal, retires every imported row
 *     the roster shows as that member's, so nobody stays listed at a club they left,
 *     and the departure's audit entry holds each retired row's id and earlier status.
 *   - Cover photo: the creator, and later any current co-leader from the club
 *     page, may upload a cover photo; removing it takes no Tier 1 benefits; a
 *     member who does not co-lead the club is refused both as not-found. An
 *     upload goes through the Share Media photo path and its
 *     Tier 1 benefits gate, owned by the uploader and tagged with the club's
 *     hashtag, so it is also in the club's gallery. The club is created in its
 *     own transaction first and the photo uploaded after, outside any
 *     transaction; a refused photo leaves the club created. Setting the cover
 *     only moves the pointer, so a replaced photo stays in the gallery;
 *     removing it clears the pointer and deletes nothing. Both are audited, and
 *     a repeat is recognised before acting. The cover is honoured on read only
 *     while it is an active, non-avatar photo still carrying the club's
 *     hashtag, with no other photo standing in; it shows at the top of the
 *     club page as its share image.
 *
 * Persistence:
 *   clubs, clubs_open, clubs_active, clubs_all, club_leaders, club_bootstrap_leaders,
 *   legacy_club_candidates, legacy_person_club_affiliations,
 *   member_club_affiliations, club_member_reports, club_viability_signals (promotion stamps the
 *   new club id onto the candidate's wizard flags), members, tags,
 *   media_tags, member_gallery_tags, member_gallery_exclude_tags and tag_stats
 *   (a hashtag move or a combine carries them to the new tag), events (a combine
 *   repoints the host; promotion and adoption link what the old record hosted),
 *   club_insight_notes (a combine repoints them), audit_entries, outbox_emails,
 *   media_items (read for the cover; a cover upload writes it and its tags
 *   through CuratorMediaService).
 *
 * Side effects:
 *   - audit_entries append (a combine lists by id what it moved or dropped;
 *     including club.cover_photo_set and club.cover_photo_removed; media.member_uploaded through CuratorMediaService;
 *     member.profile_updated through MemberService when a member taking the role agrees to show their email)
 *   - object storage put of a cover photo's renditions, through
 *     CuratorMediaService's storage adapter
 *   - outbox_emails enqueue (join/leave notifications to the member and
 *     current club leaders; co-leader-volunteered notifications to existing leaders; an
 *     administrator's correction of a club's content or hashtag to every
 *     current co-leader, since they are a flat equal set with no first among
 *     them, queued best-effort inside the correction's transaction; a combine
 *     to every member moved, the same way)
 *
 * Service shape: singleton object (no external adapters of its own; media
 * storage is reached only through entityCoverPhoto).
 */
import {
  PublicClubDetailRow,
  PublicClubRow,
  MemberCountRow,
  account,
  auditEntries,
  clubs,
  clubBootstrapLeaders,
  clubInsightNotes,
  clubLeaders,
  clubMemberReports,
  clubViabilitySignals,
  legacyClubCandidates,
  legacyPersonClubAffiliations,
  mediaTags,
  memberClubAffiliations,
  clubContent,
  clubCombine,
  rehearse,
  savepoint,
  tagRetirement,
  tagStats,
  transaction,
  type ClubBootstrapLeaderRow,
  type LegacyClubCandidateRow,
  type LegacyPersonClubAffiliationRow,
} from '../db/db';
import { emailService } from './emailService';
import { MAX_COLEADERS_PER_CLUB, MAX_CURRENT_CLUBS_PER_MEMBER, memberAtColeadCap } from './clubCaps';
import {
  CONTACT_CONSENT_REFUSAL, NO_CONTACT_CONSENT, agreeToContactInTx, contactConsentView, contactEmailShown,
  locationPickers, whatsappDigits,
  type ContactConsent, type ContactConsentView,
} from './memberService';
import { mediaService, type EntityHashtag, type EntityMediaBlock } from './mediaService';
import { historyHref } from './personLink';
import { logger } from '../config/logger';
import { describeError } from '../lib/logRedaction';
import { assertAdministrator } from './adminActGuards';
import { ConflictError, ForbiddenError, NotFoundError, RateLimitedError, ValidationError } from './serviceErrors';
import { hit as rateLimitHit } from './rateLimitService';
import { readIntConfig } from './configReader';
import { formatDateDisplay } from './dateFormat';
import {
  COVER_PHOTO_TIER_NOTE, clubCoverPhotos, coverPhotoImage, isCoverCandidate, refusedCoverChange, uploadCoverPhoto as uploadEntityCoverPhoto,
  type CoverPhotoChange, type CoverPhotoFile, type CoverPhotoImage, type CoverPhotoSection, type CoverPhotoUploader,
} from './entityCoverPhoto';
import { validateExternalUrl } from '../lib/externalUrlValidator';
import {
  NO_KICK_TIMES, kickTimesFormView, kickTimesFrom, type KickTimesFormView, type KickTimesInput,
} from '../lib/kickTimesForm';
import { CLOCK_TIME_MESSAGE, isClockTime, isTimeZone, kickTimesPhrase } from '../lib/placeTime';
import { sanitizeUserText, INVALID_TEXT_ENCODING_MESSAGE } from '../lib/textSanitizer';
import { waitInMinutes } from '../lib/waitText';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import {
  loginReturningTo, onboardingMembershipPrompt, onboardingWizardHref, visitorMembershipPrompt,
  type MembershipPromptView,
} from './membershipPrompt';
import { appendAuditEntry, findOwnLatestAudit, findStandingOwnAct } from './auditService';
import { applyClubJoinInTx as applyActivePlayerClubJoinInTx, getStatus as getActivePlayerStatus } from './activePlayerService';
import { getTierStatus, tierBadgeShort } from './membershipTieringService';
import { hasTier1Benefits as actorHasTier1Benefits } from './tierPredicates';
import { runSqliteRead } from './sqliteRetry';
import { PageViewModel } from '../types/page';
import {
  canonicalCountryName,
  countryCode,
  countrySlug,
  personLocation,
  subdivisionsForCountry,
} from './countryUtils';
import {
  CITY_TOO_LONG_MESSAGE, COUNTRY_CHOICE_MESSAGE, PLACE_NAME_MAX, REGION_TOO_LONG_MESSAGE, capitalizeLowercaseCity,
} from './memberLocationRules';
import { descriptionMentionsIndividuals } from '../lib/clubDescriptionPrivacy';
import { hasUnconvertibleLetters, slugifyForTag } from './slugify';
import { checkTypedSlug, stripStandardPrefix } from './typedTokenRules';
import { CLUB_FILLER_WORDS, defaultClubSlug, deriveClubTag, stableClubId } from './clubTag';
import {
  IndistinctClubError, PossibleDuplicateError, findPossibleDuplicates, sameClubIdentity, type PossibleDuplicate,
} from './clubDuplicates';
import { randomUUID } from 'crypto';

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string };
  return e?.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

// Candidate promotion can collide on the clubs TEXT primary key (extended
// code PRIMARYKEY) or on the tag uniqueness index (extended code UNIQUE);
// both mean another writer got there first.
function isConstraintViolation(err: unknown): boolean {
  const e = err as { code?: string };
  return e?.code === 'SQLITE_CONSTRAINT_UNIQUE' || e?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

const PUBLIC_CLUB_KEY_PATTERN = /^club_[a-z0-9_]+$/;

// A country's clubs page sits at its short token ("/clubs/usa"), the same
// token a club hashtag's country slot carries.
function slugifyCountry(country: string): string {
  return countrySlug(country);
}

// Legacy club regions are free text, so one physical region arrives spelled
// several ways: an extra internal space, a hyphen where a space belongs, an
// accented or a plain vowel. Grouping on the raw string splits one region into
// several sections, and two spellings that slug identically collide onto the
// same anchor id, which sends a region link to the wrong section. This fold is
// the grouping key only. Stored values stay exactly as the legacy database
// holds them, because the seed is the record of what the source said. A region
// the rule cannot convert whole is keyed by its own spelling, so two regions in
// another script never merge.
function foldRegion(region: string): string {
  const slug = hasUnconvertibleLetters(region) ? '' : slugifyForTag(region);
  return slug || region.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

// A region's anchor is its folded name. One with no folded name is numbered by
// its place on the page; the hyphen keeps that apart from every folded name.
function regionAnchor(key: string, index: number): string {
  return /^[a-z0-9_]+$/.test(key) ? key : `other-${index + 1}`;
}

export const CLUB_REGION_REQUIRED_MESSAGE =
  'State or province is required for clubs in the USA and Canada.';
export const CLUB_REGION_NAME_MESSAGE =
  "Enter the full state or province name for the club's country, such as Colorado for the USA or Ontario for Canada.";

// The same limit the club forms declare, held here too because a form's limit
// binds only a browser that honours it.
const CLUB_DESCRIPTION_MAX_LEN = 2000;
const KICK_PLACE_MAX_LEN = 150;
const CLUB_DESCRIPTION_TOO_LONG_MESSAGE =
  `Club description must be ${CLUB_DESCRIPTION_MAX_LEN} characters or fewer.`;

// One typed club field, cleaned. Unreadable text is recorded beside the form's
// other field errors and reads as empty, so the caller's own checks skip it.
function cleanClubText(
  raw: string,
  shape: 'single_line' | 'multi_line',
  field: string,
  fieldErrors: Record<string, string>,
): string {
  const result = sanitizeUserText(raw, shape);
  if (result.status === 'invalid_encoding') {
    fieldErrors[field] = INVALID_TEXT_ENCODING_MESSAGE;
    return '';
  }
  return result.text;
}

// A stored club value read the way a cleaned submission is, so a comparison
// never mistakes an older value stored before cleaning existed for a different
// one. Text that cannot be cleaned is compared as it stands.
function comparableClubText(stored: string | null, shape: 'single_line' | 'multi_line'): string {
  const result = sanitizeUserText(stored ?? '', shape);
  return result.status === 'ok' ? result.text : (stored ?? '');
}

export type ClubRegionResolution =
  | { status: 'ok'; region: string | null }
  | { status: 'missing' }
  | { status: 'unrecognized' };

/**
 * The state or province a club row stores, resolved from whatever was offered.
 *
 * Clubs store the FULL NAME ("New York"), the opposite of the member column,
 * which stores the two-letter code ("NY"). That is deliberate and the two must
 * not be unified: the member column feeds the Official IFPA Roster,
 * where a fixed-width code is the reconcilable form, while a club's region is
 * read by visitors as a heading on the country page, where the name is what
 * reads. Nothing joins the two columns.
 *
 * A country with an official state or province set must name one, because the
 * country page groups by region only when every club in that country has one:
 * a single region-less club flattens the whole country into one list. A country
 * with no such set keeps a free-text region, unchanged.
 *
 * This resolves at the write path, which is not the same as folding a spelling
 * at render time. Correcting a misspelling or a postal abbreviation already on
 * a row stays a curated-data fix, made at source, so the render layer is never
 * taught a geography table.
 */
export function resolveClubRegion(country: string, region: string | null): ClubRegionResolution {
  const subdivisions = subdivisionsForCountry(country);
  if (subdivisions.length === 0) return { status: 'ok', region };
  const offered = region?.trim() ?? '';
  if (!offered) return { status: 'missing' };
  const wanted = offered.toLowerCase();
  const match = subdivisions.find(
    (s) => s.label.toLowerCase() === wanted || s.code.toLowerCase() === wanted,
  );
  return match ? { status: 'ok', region: match.label } : { status: 'unrecognized' };
}

export const CLUB_HASHTAG_INDISTINCT_MESSAGE =
  'Another club already has the hashtag for this place, and nothing in this club\'s name tells the two apart. '
  + 'If they are the same club, combine them. If not, give this one a name that sets it apart.';

/**
 * Join an old record to the club it turned out to be, inside the caller's
 * transaction: later sign-ups resolve to that club, the people the record lists
 * show on its roster, the events it hosted become the club's, and the activity
 * answers and notes left against the record count for the club instead of sitting
 * in the cleanup queue.
 */
function attachCandidateToClub(
  candidateId: string,
  clubId: string,
  now: string,
  excludeAffiliationId?: string,
): {
  flagsStamped: number; notesStamped: number; answersApplied: number; eventsLinked: number;
  /** The members whose waiting Yes put them in the club, for the caller to tell. */
  added: Array<{ memberId: string; displayName: string }>;
  /** What came with the record, by id, for the caller's audit entry. */
  trace: CombineTrace;
} {
  const rosterBefore = rosterOf(candidateId);
  if (legacyClubCandidates.setMappedClubId.run(clubId, now, 'club_service', candidateId).changes !== 1) {
    throw new ConflictError('That old record already belongs to a club. Please start again.');
  }
  // A member who said Yes to this record before anyone could say which club it
  // was has been waiting for this; their answer is applied as if given now. A row
  // nobody holds any more, its link having been undone, joins the old roster with
  // the rest. So does the row of somebody who has died, or whose deleted account
  // still holds its record: they can no longer act, so their Yes adds nobody and
  // lists no club again, and the rosters and counts leave them out. An erasure
  // that lets go of the record retires the row, so it never reaches here.
  const waiting = legacyPersonClubAffiliations.listAwaitingReviewByCandidate.all(candidateId) as Array<{
    affiliation_id: string; member_id: string | null; display_name: string | null;
  }>;
  let answersApplied = 0;
  const added: Array<{ memberId: string; displayName: string }> = [];
  for (const { affiliation_id: affiliationId, member_id: memberId, display_name: displayName } of waiting) {
    legacyPersonClubAffiliations.reopenAfterReview.run('club_service', affiliationId);
    if (!memberId) continue;
    const answer = clubService.confirmAffiliationInTx(affiliationId, memberId, 'confirm');
    if (answer.branch !== 'confirmed') continue;
    answersApplied += 1;
    // Somebody already in the club gains no place, and a person the old site
    // listed twice gains one, so each is named once and only when added.
    if (answer.newAffiliationId) added.push({ memberId, displayName: displayName ?? '' });
  }
  if (excludeAffiliationId) {
    legacyPersonClubAffiliations.setAllPromotedByCandidateExcept.run(
      clubId, 'club_service', candidateId, excludeAffiliationId,
    );
  } else {
    legacyPersonClubAffiliations.setAllPromotedByCandidate.run(clubId, 'club_service', candidateId);
  }
  const flags = idsOf(clubViabilitySignals.stampClubIdForCandidateFlags.all(clubId, candidateId));
  const notes = idsOf(clubInsightNotes.stampClubIdForCandidateNotes.all(clubId, candidateId));
  const events = idsOf(legacyClubCandidates.linkHostedEvents.all(clubId, now, 'club_service', candidateId));
  return {
    flagsStamped: flags.length, notesStamped: notes.length, answersApplied, eventsLinked: events.length, added,
    trace: {
      people: added.map((p) => ({ member_id: p.memberId })),
      roster_rows: rosterChanges(rosterBefore, rosterOf(candidateId)),
      moved_event_ids: events,
      activity_answer_ids: flags,
      note_ids: notes,
    },
  };
}

interface RosterRowState { id: string; status: string }

const rosterOf = (recordId: string): RosterRowState[] =>
  clubCombine.listRecordRoster.all(recordId) as RosterRowState[];

/** Each old-roster row whose answer changed, with the answer it held before. */
function rosterChanges(before: RosterRowState[], after: RosterRowState[]): object[] {
  const now = new Map(after.map((r) => [r.id, r.status]));
  return before
    .filter((r) => now.get(r.id) !== r.status)
    .map((r) => ({ id: r.id, status_before: r.status, status_after: now.get(r.id) }));
}

// Every refusal a promotion makes, and what it would create, read from the
// candidate as it stands now. Shared by the check made where the member is asked
// and the re-check made inside the transaction that writes the club.
// `distinctiveName` is the name an administrator gives a club whose recorded one
// cannot tell it from its neighbour.
function planPromotion(
  candidateId: string,
  region: string | null,
  distinctiveName: string | null = null,
):
  | { branch: 'already_promoted'; clubId: string }
  | {
      branch: 'promotable';
      candidate: LegacyClubCandidateRow;
      promotedName: string;
      promotedCountry: string;
      promotedRegion: string | null;
      tagNormalized: string;
      clubId: string;
    } {
  const candidate = legacyClubCandidates.findById.get(candidateId) as
    | LegacyClubCandidateRow | undefined;
  if (!candidate) {
    throw new NotFoundError('Candidate not found.');
  }
  if (candidate.classification === 'junk') {
    throw new ValidationError(
      'This old record is marked junk, so it was not made a club. An administrator can promote it to dormant first.',
    );
  }
  // Archiving a candidate is terminal. The guard sits here rather than only
  // on the listings so it holds for every route into promotion at once: the
  // admin action, a page an admin left open before archiving, and the
  // member's own wizard confirmation.
  if (candidate.lifecycle_state === 'archived') {
    throw new ValidationError(
      'This club record was archived and cannot be promoted. Create a new club instead.',
    );
  }
  if (candidate.mapped_club_id) {
    return { branch: 'already_promoted', clubId: candidate.mapped_club_id };
  }
  // A live club names its country, as the create form requires: the clubs
  // index groups and links every club by it, so a club created without one
  // renders a nameless link. Promotion creates a club row and holds the same
  // rule; nobody triggering it can supply a country, so it refuses.
  if (!candidate.country || !candidate.country.trim()) {
    throw new ValidationError(
      'This old record names no country, and every club needs one, so it was not made a club. '
      + 'An administrator can combine it with a listed club or archive it.',
    );
  }
  // The new club carries the canonical name, as every club row does. A
  // curated country no spelling of which the picker knows is kept as
  // written rather than refused, because nobody triggering a promotion can
  // supply another.
  const promotedCountry = canonicalCountryName(candidate.country) ?? candidate.country.trim();
  // The candidate's own region wins where it has one: it descends from the
  // curated club seed, and curated data outranks anything supplied later.
  // Where it has none and the country requires one, the caller must supply
  // it, because a club created without it flattens the country page's
  // grouping for every other club in that country.
  const regionResolution = resolveClubRegion(promotedCountry, candidate.region ?? region ?? null);
  if (regionResolution.status === 'missing') {
    throw new ValidationError(CLUB_REGION_REQUIRED_MESSAGE);
  }
  if (regionResolution.status === 'unrecognized') {
    throw new ValidationError(CLUB_REGION_NAME_MESSAGE);
  }
  // Two listed clubs never share a name within one country, however the second
  // one came to be listed.
  const promotedName = distinctiveName ?? candidate.display_name;
  if (promotedName.length > 150) throw new ValidationError('Club name must be 150 characters or fewer.');
  const listed = findPossibleDuplicates({
    name: promotedName,
    city: candidate.city,
    region: regionResolution.region,
    country: promotedCountry,
    excludeRecordId: candidateId,
  }).filter((d) => d.kind === 'club');
  if (listed[0]?.strength === 'certain') {
    throw new IndistinctClubError(
      `A club named "${listed[0].name}" already exists in ${listed[0].country}. `
      + 'If they are the same club, combine them. If not, give this one a name that sets it apart.',
      listed[0],
    );
  }
  // A club the hashtag rule cannot tell from its neighbour is most likely that
  // neighbour recorded twice, and its hashtag would be its permanent address, so
  // it is refused here rather than given a number.
  const tagNormalized = deriveClubTag(
    promotedName,
    promotedCountry,
    candidate.city ?? '',
    regionResolution.region ?? '',
    (tag) => mediaTags.findTagByNormalized.get(tag) !== undefined,
  );
  if (tagNormalized === null) {
    throw new IndistinctClubError(CLUB_HASHTAG_INDISTINCT_MESSAGE, listed[0] ?? null);
  }
  return {
    branch: 'promotable',
    candidate,
    promotedName,
    promotedCountry,
    promotedRegion: regionResolution.region,
    tagNormalized,
    clubId: stableClubId(candidate.legacy_club_key),
  };
}

// The heading shows the spelling most of the region's clubs use, so one mistyped
// row cannot rename the whole section. A tie goes to the spelling the fold had to
// change least, which prefers a single-spaced form over a doubled-space one, and
// any remaining tie is broken by codepoint so the heading never depends on the
// order rows came back in.
function dominantRegionLabel(labelCounts: Map<string, number>): string {
  const foldNoise = (label: string): number => label.length - foldRegion(label).length;
  return [...labelCounts.entries()].sort(
    (a, b) =>
      b[1] - a[1] ||
      foldNoise(a[0]) - foldNoise(b[0]) ||
      (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  )[0][0];
}

// Serialize a value for embedding in a <script type="application/json"> island.
// JSON.stringify leaves '<', '>', and '&' raw, so a DB-sourced string such as a
// club country containing "</script>" would terminate the island and inject
// markup. Escaping them to their \uXXXX form keeps the payload inside the island
// while remaining valid JSON (JSON.parse restores the original characters). The
// strict CSP already blocks script execution; output encoding must not depend on
// it.
function toJsonIsland(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function normalizePublicClubKeyToStoredTag(clubKey: string): string {
  if (!PUBLIC_CLUB_KEY_PATTERN.test(clubKey)) {
    throw new ValidationError('clubKey must match pattern club_{slug}.', {
      field: 'clubKey',
      value: clubKey,
    });
  }
  return `#${clubKey}`;
}

// ── Create-club result ───────────────────────────────────────────────────────

/** Records that may be the same club, as a form lists them. */
export interface ClubMatchList {
  items: Array<{
    name: string;
    location: string;
    /** A listed club links to its page; an old record has no page yet. */
    clubHref: string | null;
    /** Set on an old record, which a creator can say is the club being created. */
    recordId: string | null;
    isPicked: boolean;
  }>;
  hasItems: boolean;
  hasOldRecords: boolean;
  /**
   * The ids listed, which the form sends back beside the answer, because
   * "different from these" says nothing about a club listed since.
   */
  shownIds: string;
  /** Whether "mine is a different club" is an answer that lets the form through. */
  offersDifferent: boolean;
}

/** A co-leader's word that theirs is a different club, and the ids it was given about. */
interface DifferentAnswer {
  confirmDifferent?: boolean;
  shownClubIds?: string;
}

/** A limit no club of any name gets past, so the form is not worth filling in. */
type CreateLimitRefusal = { branch: 'colead_cap_reached' | 'affiliation_cap'; message: string };

type CreateClubResult =
  | { branch: 'created'; clubId: string; clubKey: string }
  | { branch: 'own_repeat'; clubKey: string }
  | CreateLimitRefusal
  /** A listed club has the name, so the create is refused with a link to it. */
  | { branch: 'name_taken'; message: string; existingClubName: string; existingClubHref: string }
  /** An old record has the name: the creator says it is their club or picks another name. */
  | { branch: 'record_name_taken'; message: string; matches: ClubMatchList }
  /** Other records in the same city, waiting for the creator's answer. */
  | { branch: 'matches_found'; message: string; matches: ClubMatchList }
  | { branch: 'tag_conflict'; tagNormalized: string; matches: ClubMatchList }
  /**
   * The typed hashtag folds to a different token. Nothing is created: the
   * hashtag is permanent, so the creator sees the folded form before it is fixed.
   */
  | { branch: 'slug_folded'; slug: string; tagNormalized: string; matches: ClubMatchList };

// A join's writes: the affiliation, or the refusal that left nothing written.
type JoinWriteResult = {
  affiliationId: string | null;
  isPrimary: number;
  refusal: 'no_leader' | 'cap_reached' | null;
};

/**
 * The refusal after a join attempt by a member without Tier 1 benefits on a
 * club with no current co-leader. A flash carries no links, so it points at
 * the note the club page shows below it, which does.
 */
export const NO_LEADER_JOIN_REFUSAL =
  'This club has no co-leader right now, so you cannot join it yet. See below for ways to get '
  + 'Tier 1 IFPA Member benefits, or to get the club a co-leader.';

/**
 * After a member's current club ends, keep them holding exactly one primary:
 * when no surviving current club is primary, the one joined earliest becomes
 * primary. A primary the member still holds is never moved. Runs inside the
 * caller's transaction and returns the club made primary, or null.
 */
export function promotePrimarySuccessorInTx(memberId: string, now: string, actor: string): string | null {
  const row = memberClubAffiliations.findPrimarySuccessor.get(memberId, memberId) as
    | { club_id: string; has_primary: number } | undefined;
  if (!row || row.has_primary === 1) return null;
  memberClubAffiliations.setPrimary.run(now, actor, memberId, row.club_id);
  return row.club_id;
}

/**
 * When a member's membership of a club ends, retire the imported rows its
 * roster shows as theirs. Runs inside the caller's transaction and returns each
 * row with the status it held, because every status becomes the same one and
 * only the caller's audit entry keeps the earlier.
 */
export function retireRosterRowsInTx(
  clubId: string, memberId: string, now: string, actor: string,
): Array<{ id: string; status_before: string }> {
  const rows = legacyPersonClubAffiliations.listRosterRowsForMemberAtClub.all(clubId, memberId) as
    Array<{ id: string; status_before: string }>;
  legacyPersonClubAffiliations.retireRosterRowsForMemberAtClub.run(now, actor, clubId, memberId);
  return rows;
}

/**
 * A club that has shown a sign of life from someone other than the reporting
 * member within this many days is plainly still going, so a member's report
 * that it is no longer active is held rather than shown to an administrator.
 * A year, well inside the two-year quiet-club period: a club quiet for two
 * years already reaches the queue on its own, so a report only adds anything
 * for a club that has gone quiet more recently than that.
 */
export const CLUB_REPORT_RECENT_ACTIVITY_DAYS = 365;

/** The longest note a member may add to a report that a club is no longer active. */
export const CLUB_REPORT_NOTE_MAX_LEN = 500;

// The moment before which a club's latest sign of life no longer counts as
// recent activity for a member's report.
export function clubReportRecentCutoff(nowMs: number = Date.now()): string {
  return new Date(nowMs - CLUB_REPORT_RECENT_ACTIVITY_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

// A report's optional note: cleaned like any member text, empty meaning none.
function cleanReportNote(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const result = sanitizeUserText(raw, 'multi_line');
  if (result.status === 'invalid_encoding') {
    throw new ValidationError(INVALID_TEXT_ENCODING_MESSAGE, { fieldErrors: { note: INVALID_TEXT_ENCODING_MESSAGE } });
  }
  const text = result.text.trim();
  if (text.length === 0) return null;
  if (text.length > CLUB_REPORT_NOTE_MAX_LEN) {
    const message = `Keep the note under ${CLUB_REPORT_NOTE_MAX_LEN} characters.`;
    throw new ValidationError(message, { fieldErrors: { note: message } });
  }
  return text;
}

/** Shown to a member who already co-leads as many clubs as a member may lead. */
export const COLEAD_CAP_VOLUNTEER_REFUSAL =
  'You already co-lead three clubs, the most a member can lead. To lead this one, step down at one of them first.';

/** Shown to a member whose edit of a club is refused because they do not co-lead it. */
export const CLUB_EDIT_REFUSAL =
  "Your changes were not saved. Only a club's co-leaders can edit its details, and you do not co-lead this one. "
  + 'Ask a co-leader to make the change, or an IFPA admin if the club has none.';

const CLUB_CAP_JOIN_LEAD =
  'You are already in three clubs, the most a member can hold. To join this one, leave one of them first from ';

/** The refusal of a join by a member already in three clubs. */
export const CLUB_CAP_JOIN_REFUSAL = `${CLUB_CAP_JOIN_LEAD}your profile.`;

/** The same words on the club page, in place of the Join control, with the profile linked. */
function clubCapJoinNote(viewerSlug: string | null): ClubNoteSegment[] {
  return [
    { text: CLUB_CAP_JOIN_LEAD },
    viewerSlug ? { text: 'your profile', href: `/members/${viewerSlug}` } : { text: 'your profile' },
    { text: '.' },
  ];
}

/** A run of the note's text; one carrying `href` renders as a link. */
export interface ClubNoteSegment {
  text: string;
  href?: string;
}

/**
 * Shown on the club page in place of the Join control to a member without
 * Tier 1 benefits on a club with no current co-leader: every way through,
 * linked where the site has a page for it. The closing pointer to other clubs
 * is left out for a member already at the current-club cap, for whom it is
 * not true.
 */
function noLeaderJoinNote(viewerSlug: string | null, atClubCap: boolean): ClubNoteSegment[] {
  const upgrade: ClubNoteSegment = viewerSlug
    ? { text: 'upgrading your membership', href: `/members/${viewerSlug}#membership` }
    : { text: 'upgrading your membership' };
  return [
    { text: 'This club has no co-leader right now, so joining it takes Tier 1 IFPA Member benefits. You can get them by ' },
    upgrade,
    { text: ', by attending an ' },
    { text: 'event', href: '/events' },
    { text: ' listed on this site, or by asking a Tier 2 IFPA Organizer Member or Tier 3 IFPA Director to vouch for you. '
      + "Or ask a member with Tier 1 IFPA Member benefits to volunteer as this club's co-leader; once it has one, "
      + 'you can join.'
      + (atClubCap ? '' : ' You can also join any club that has a co-leader.') },
  ];
}

type VolunteerResult =
  | { branch: 'volunteered'; clubLeaderId: string }
  | { branch: 'club_not_found' }
  | { branch: 'not_member' }
  | { branch: 'not_eligible' }
  | { branch: 'already_coleader' }
  | { branch: 'colead_cap_reached' }
  | { branch: 'cap_reached' }
  | { branch: 'contact_hidden' };

// Thrown inside the volunteer transaction to roll back a join made in it when
// the leadership checks that follow refuse; never escapes the service.
class VolunteerRefusal extends Error {
  constructor(readonly branch: 'not_member' | 'not_eligible' | 'colead_cap_reached' | 'cap_reached' | 'contact_hidden') {
    super(branch);
  }
}

function formatCandidateLocation(parts: Array<string | null>): string {
  return parts.filter((p): p is string => p !== null && p.trim() !== '').join(', ');
}

/** The refusal when a club's name is taken in its country. */
function nameTakenMessage(match: PossibleDuplicate, canJoin: boolean): string {
  return `A club named "${match.name}" already exists in ${match.country}. `
    + (canJoin ? 'If it is your club, open its page to join it. ' : '')
    + 'If yours is a different club, give it a different name.';
}

const SHOWN_IDS_SEPARATOR = ',';

/** Whether the form listed every one of these. */
function allWereShown(found: PossibleDuplicate[], shownIds: string | undefined): boolean {
  const shown = (shownIds ?? '').split(SHOWN_IDS_SEPARATOR);
  return found.every((d) => shown.includes(d.id));
}

/**
 * The matches as a form lists them, with the old record the person already picked.
 * `offersDifferent` is false where a name is taken, because there the only ways
 * forward are claiming the record or choosing another name.
 */
export function shapeClubMatches(
  found: PossibleDuplicate[],
  opts: { offersDifferent: boolean; pickedRecordId?: string },
): ClubMatchList {
  const items = found.map((m) => ({
    name: m.name,
    location: formatCandidateLocation([m.city, m.region, m.country]),
    clubHref: m.clubHref,
    recordId: m.kind === 'old_record' ? m.id : null,
    isPicked: m.kind === 'old_record' && m.id === opts.pickedRecordId,
  }));
  return {
    items,
    hasItems: items.length > 0,
    hasOldRecords: items.some((i) => i.recordId !== null),
    shownIds: found.map((m) => m.id).join(SHOWN_IDS_SEPARATOR),
    offersDifferent: opts.offersDifferent,
  };
}

// ── Shared view-model types ────────────────────────────────────────────────────

export interface PublicClubSummary {
  clubId: string;
  clubKey: string;
  clubHref: string;
  name: string;
  city: string;
  region: string | null;
  country: string;
  externalUrl: string | null;
  standardTagNormalized: string;
  standardTagDisplay: string;
  leaders: ClubLeaderSummary[];   // ≤ LEADER_SUMMARY_CAP; empty when no member co-leads the club
  leadersOverflow: number;        // count beyond the cap; 0 when total ≤ cap
  vitality: ClubVitalitySignals;  // pre-shaped display signals for the metadata row
  /** Carried over from the old site, and nobody has ever joined it here. */
  noneJoinedYet: boolean;
}

// Cap on visible leader names per club card on /clubs/:country. Names beyond
// this cap collapse into the leadersOverflow count. Detail page (/clubs/:key)
// uses ClubLeader and is uncapped.
export const LEADER_SUMMARY_CAP = 2;

// Conservative status labels for /clubs/:country chip rows and /clubs/:key
// snapshot. Service-shaped; templates render the strings as-is. Avoids
// "active" wording (which would imply real-time activity tracking the
// platform does not yet do) and avoids governance-flavored words.
export type ClubStatusLabel =
  | 'Known leaders'      // active club with at least one co-leader
  | 'Member activity'    // active club with no leaders but members who joined here
  | 'Historical club'    // clubs.status='inactive' (deactivated; preserved publicly)
  | 'Needs update';      // active club with no leaders and nobody who joined here

export interface ClubVitalitySignals {
  // Raw counts (also surfaced for tests + future use).
  knownLeadersCount: number;
  memberCount: number;
  hasExternalLink: boolean;

  // Pre-shaped display strings so templates remain logic-light.
  statusLabel: ClubStatusLabel;
  statusLabelKebab: string;        // CSS hook, e.g. 'historical-club'
  knownLeadersText: string;        // '3' or 'None known yet'
  knownLeadersNoun: string;        // pre-pluralized 'leader' / 'leaders'
  memberNoun: string;              // pre-pluralized 'member' / 'members'
  memberCountText: string;         // '12' or 'Unknown'

  // Country-page metadata-row chips, in display order. Composition rules:
  // - include a leaders chip only when knownLeadersCount > 0
  // - include a members chip only when memberCount > 0
  // - append the statusLabel chip only for 'Historical club', a curated decision
  //   the counts cannot imply
  //
  // A club the platform knows nothing about therefore shows no chips. The list is
  // what the platform can say, never what it has failed to learn: 'Needs update'
  // named the second, and a visitor read it as a claim about the club.
  metaChips: string[];
}

// Lightweight projection of ClubLeader for country-page card rendering.
export interface ClubLeaderSummary {
  displayName: string;
}

// One roster entry on the club detail page. The single members list carries
// members who joined here and imported names together; rendering consumes
// pre-shaped fields only. href points at the live member profile when the person has
// claimed a member account, otherwise at the historical-person page,
// and is null when neither exists. statusNote labels an imported name as
// unconfirmed; null for a member who joined here.
export interface ClubMemberSummary {
  name: string;
  href: string | null;
  statusNote: string | null;
  /** 'Male' / 'Female' when the claimed member opted gender into public
   *  visibility, else null. The club detail roster is member-visible. */
  genderLabel: string | null;
  /** Membership-tier badge (the tier with its IFPA name) for a
   *  claimed member; null for Tier 0 and for unclaimed historical rows. */
  tierBadge: string | null;
  /** True when the claimed member currently holds Active Player status. */
  isActivePlayer: boolean;
  isHof: boolean;
  isBap: boolean;
  isBoard: boolean;
  /** City and country of the claimed member, joined for display; null when
   *  neither is on file or the row is an unclaimed historical person. */
  location: string | null;
}

// View-model for a club leader on /clubs/:key: a member who co-leads the club
// here. Rendering only consumes pre-shaped fields.
export interface ClubLeader {
  claimedMemberId: string;      // members.id
  displayName: string;
  role: 'leader' | 'co-leader';
  roleLabel: string;            // pre-shaped display text for the role enum
  showContact: boolean;         // member-visible-by-role gate: true only for current leaders shown to an authenticated viewer
  contactEmail?: string;        // present only when showContact === true
  // WhatsApp is opt-in per co-leader on top of the same authenticated-viewer
  // gate, so a co-leader who has not opted in never exposes a number even to
  // members who can see their email.
  showWhatsapp: boolean;
  whatsappHref?: string;        // present only when showWhatsapp === true
  whatsappLabel?: string;       // present only when showWhatsapp === true
}

/**
 * What the club page needs beyond the club itself: the outcome of the action
 * that redirected here, and, when a co-leader's save was refused, what they
 * submitted and why it was refused.
 */
const JOIN_NEEDS_MEMBERSHIP = 'You must be an IFPA member to join this club. Membership is free.';
const JOIN_NEEDS_ONBOARDING = 'Finish setting up your membership to join this club.';

export interface ClubPageOptions {
  /** The outcome of the action that redirected here, carrying its own tone:
   *  a refusal must not render in the treatment that means it worked. */
  notice?: OutcomeNoticeView | null;
  editErrors?: Record<string, string> | null;
  editValues?: Record<string, string> | null;
  /** The records that stopped the edit, and whether they refuse it or only ask. */
  editDuplicates?: { matches: PossibleDuplicate[]; refused: boolean } | null;
  /** What a volunteer refused for want of the email box had ticked. */
  volunteerRefused?: ContactConsent | null;
  /** A signed-in registrant still onboarding, who reads the page as a non-member. */
  onboardingMemberId?: string;
}

export interface ClubEditForm {
  values: {
    name: string;
    description: string;
    city: string;
    region: string;
    country: string;
    externalUrl: string;
  };
  errors: Record<string, string>;
  // Pre-shaped so the template renders the error summary without counting keys.
  hasErrors: boolean;
  /** The website in the box is one the club page does not show, which the form says. */
  websiteHidden: boolean;
  kick: KickTimesFormView;
  duplicates: ClubMatchList;
}

/** When and where a club kicks as it is stored, each NULL when not given. */
interface StoredKickTimes {
  kick_days: string | null;
  kick_time: string | null;
  kick_place: string | null;
  time_zone: string | null;
}

const KICK_FIELDS = ['kick_days', 'kick_time', 'time_zone', 'kick_place'] as const;

/** A club's stored kicking times as its forms take them. */
export function storedKickTimes(row: StoredKickTimes): KickTimesInput {
  return {
    days: row.kick_days ?? '', time: row.kick_time ?? '', place: row.kick_place ?? '', timeZone: row.time_zone ?? '',
  };
}

/**
 * Reads the submitted kicking times into their stored form. All are optional;
 * a time needs a zone to be local to and a day to fall on.
 */
function readKickTimes(input: KickTimesInput, fieldErrors: Record<string, string>): StoredKickTimes {
  const place = cleanClubText(input.place, 'single_line', 'kick_place', fieldErrors);
  if (place.length > KICK_PLACE_MAX_LEN) {
    fieldErrors.kick_place = `Kicking place must be ${KICK_PLACE_MAX_LEN} characters or fewer.`;
  }
  const time = input.time.trim();
  if (time && !isClockTime(time)) fieldErrors.kick_time = CLOCK_TIME_MESSAGE;
  if (time && !input.days) fieldErrors.kick_days = 'Choose at least one day for this time.';
  if (input.timeZone ? !isTimeZone(input.timeZone) : time !== '') {
    fieldErrors.time_zone = 'Choose the time zone for this time.';
  }
  return {
    kick_days: input.days || null,
    kick_time: time || null,
    kick_place: place || null,
    time_zone: input.timeZone || null,
  };
}

/**
 * Who is writing a club's own content, and under what authority.
 *
 * A co-leader edits the club they lead. An administrator corrects a club whose
 * leaders cannot or will not put it right, and may say why; with no reason
 * given it is null, and the co-leaders' email leaves it out.
 * Carrying the authority in the argument is what lets one implementation serve
 * both, so the validation, the region resolution and the duplicate-name block
 * can never disagree between the two doors onto the same act.
 */
export type ClubWriteActor =
  | { kind: 'leader'; memberId: string }
  | { kind: 'administrator'; memberId: string; reason: string | null };

/** A club's own fields as an edit submits them; one left out is left as it is. */
export interface ClubContentInput {
  name?: string;
  description?: string;
  city?: string;
  region?: string;
  country?: string;
  externalUrl?: string;
  kickTimes?: KickTimesInput;
}

/** The editable fields of a club as they are stored. */
interface ClubContentRow extends StoredKickTimes {
  id: string;
  name: string;
  description: string | null;
  city: string;
  region: string | null;
  country: string;
  external_url: string | null;
  external_url_validated_at: string | null;
  external_url_quarantine_reason: string | null;
}

/** What the field rules make of a submission: every value to store, and which of them moved. */
interface ClubContentEdit {
  values: Pick<ClubContentRow, 'name' | 'description' | 'city' | 'region' | 'country'> & StoredKickTimes;
  changed: ClubFieldChange[];
}

/**
 * What a save does with the club's website: `enter` stores an address that has
 * just passed its check, or none; `show` releases the hidden one that has just
 * passed; `leave` touches nothing.
 */
type ClubWebsiteDecision =
  | { act: 'leave' }
  | { act: 'show'; url: string }
  | { act: 'enter'; url: string | null };

/** The club holds an address its page does not show, because it has not passed its check. */
function clubWebsiteHidden(row: ClubContentRow): boolean {
  return row.external_url !== null
    && !(row.external_url_validated_at !== null && row.external_url_quarantine_reason === null);
}

/**
 * Whether two addresses are the same one, however each is written: one stored
 * without its final slash is not changed by the check's own spelling of it.
 */
function sameWebsite(a: string, b: string): boolean {
  const spelled = (url: string): string => {
    const trimmed = url.trim();
    return URL.canParse(trimmed) ? new URL(trimmed).toString() : trimmed;
  };
  return spelled(a) === spelled(b);
}

/** What a website decision moves on this row, read when the write happens. */
function websiteChanges(row: ClubContentRow, website: ClubWebsiteDecision): ClubFieldChange[] {
  if (website.act === 'leave') return [];
  if (row.external_url === website.url) {
    return clubWebsiteHidden(row) ? [{ field: 'external_url_shown', before: false, after: true }] : [];
  }
  // Only the address that was checked is ever shown, so one entered since is left alone.
  return website.act === 'enter' ? [{ field: 'external_url', before: row.external_url, after: website.url }] : [];
}

/** The submission cut down to the fields it moved, so writing it touches no other. */
function movedInput(input: ClubContentInput, changed: ClubFieldChange[]): ClubContentInput {
  const moved = new Set(changed.map((c) => c.field));
  const kept: ClubContentInput = {};
  for (const field of ['name', 'description', 'city', 'region', 'country'] as const) {
    if (moved.has(field)) kept[field] = input[field];
  }
  // The kicking fields are judged together, so they move together.
  if (KICK_FIELDS.some((field) => moved.has(field))) kept.kickTimes = input.kickTimes;
  return kept;
}

/** One field a club write moved, with the value before and the value after. */
export interface ClubFieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

/**
 * How each club field is named to a co-leader being told it was corrected.
 *
 * The stored column names are the platform's words, not theirs, and a notice
 * saying `external_url` moved tells a reader less than one saying the club's
 * website did.
 */
const CLUB_CHANGE_PHRASE: Record<string, string> = {
  name:         "the club's name",
  description:  "the club's description",
  city:         "the club's city",
  region:       "the club's region",
  country:      "the club's country",
  kick_days:    'the days the club kicks',
  kick_time:    'the time the club kicks',
  time_zone:    "the club's time zone",
  kick_place:   'the place the club kicks',
  external_url: "the club's website address",
  external_url_shown: "the club's website address, which now shows on the club's page",
  hashtag:     "the club's hashtag, which is the address its page sits at",
};

/** "the club's city", "the club's city and its country", and so on. */
function describeClubChanges(changed: ClubFieldChange[]): string {
  const phrases = changed.map((c) => CLUB_CHANGE_PHRASE[c.field] ?? c.field);
  if (phrases.length === 1) return phrases[0]!;
  return `${phrases.slice(0, -1).join(', ')} and ${phrases[phrases.length - 1]!}`;
}

export interface PublicClubDetail extends PublicClubSummary {
  description: string;
  // True when a legacy free-text description carries embedded personal data
  // (member lists, names, or contact handles) and has been withheld from the
  // anonymous public shell, shown to logged-in members only. The template then
  // renders an archival note in place of the description.
  descriptionGated: boolean;
  /** When and where the club kicks, on one line; null when it has not said. */
  kicks: string | null;
  countrySlug: string;
  members: ClubMemberSummary[]; // full roster: members who joined here plus imported names labeled unconfirmed
  leaders: ClubLeader[];
  viewerIsMember: boolean;
  viewerCanJoin: boolean;
  // Why the Join control is absent for this viewer: the club has no co-leader
  // to vet a newcomer, and the viewer lacks Tier 1 benefits.
  joinBlockedNote: ClubNoteSegment[] | null;
  /**
   * What a non-member sees where a member would join: membership is required
   * and how to get it. Null for a member.
   */
  joinPrompt: MembershipPromptView | null;
  /**
   * Where the roster's sign-in card sends a non-member: log-in returning here
   * for a visitor, the onboarding wizard for a registrant still onboarding.
   */
  membersGateHref: string | null;
  /** The roster card's link reads "finish onboarding" rather than "log in". */
  membersGateIsOnboarding: boolean;
  /** Co-leaders edit club content directly; there is no suggestion loop. */
  viewerIsLeader: boolean;
  // No live co-leader: drives the "could use a co-leader" nudge above the
  // standing volunteer affordance. Computed from live co-leaders only.
  isLeaderless: boolean;
  // Standing volunteer-to-co-lead affordance: true only for an authenticated
  // viewer who passes the full volunteerToCoLeadClub eligibility gate.
  viewerCanVolunteer: boolean;
  /** Volunteering would also make this viewer a member, so the page says so first. */
  volunteerAlsoJoins: boolean;
  volunteerHref: string | null;
  /** The box the volunteer form carries while the viewer's email is hidden. */
  volunteerConsent: ContactConsentView | null;
  // Why an otherwise-eligible member cannot lead here: they already lead their
  // own club. Without this the volunteer control is simply absent and a guest
  // member is told nothing.
  volunteerBlockedNote: string | null;
  // Whether the leadership block renders at all: the volunteer control, or
  // the note explaining why it is not offered.
  showLeadershipBlock: boolean;
  contentEditHref: string | null;
  // Where a co-leader asks for a different club hashtag, which only an
  // administrator changes; null for everyone else.
  hashtagChangeHref: string | null;
  // The co-leader edit form's field values and per-field errors. Shaped only
  // for a co-leader of this club, and read unmasked: the public read hides an
  // unverified or quarantined URL, so prefilling the editor from it would make
  // "I left that field alone" indistinguishable from "clear the URL".
  editForm: ClubEditForm | null;
  joinHref: string | null;
  // The club's hashtag for the page's media line, linked to its gallery when
  // media carries it, and the label of the gallery link beside it (null when
  // no media carries it, which leaves the hashtag a plain token).
  hashtag: EntityHashtag;
  media: EntityMediaBlock | null;
  // An inactive club is hidden from the directory but still reachable by direct
  // link; the detail page shows a warning so it does not look like an active one.
  isInactive: boolean;
  // The viewer's report that the club is no longer active, on an active club they
  // do not co-lead. reportHref is set when they may file one, which takes Tier 1
  // benefits; reportedOn and withdrawReportHref when theirs is standing, whatever
  // their tier, which replaces the form with a Withdraw button.
  reportHref: string | null;
  reportedOn: string | null;
  withdrawReportHref: string | null;
  // The club's cover photo at the top of the page; null when it has none.
  coverPhoto: CoverPhotoImage | null;
  // The co-leaders' Cover Photo section; shaped only for a co-leader of this club.
  coverPhotoSection: CoverPhotoSection | null;
}

// Single shaping site for the vitality signals. Pure function over the
// pre-fetched counts so both country-page (bulk) and detail-page (single)
// paths reach the same display strings via identical logic.
function computeVitality(
  row: PublicClubRow,
  knownLeadersCount: number,
  memberCount: number,
): ClubVitalitySignals {
  const hasExternalLink =
    row.external_url !== null && row.external_url.trim() !== '';

  let statusLabel: ClubStatusLabel;
  if (row.status === 'inactive') {
    statusLabel = 'Historical club';
  } else if (knownLeadersCount > 0) {
    statusLabel = 'Known leaders';
  } else if (memberCount > 0) {
    statusLabel = 'Member activity';
  } else {
    statusLabel = 'Needs update';
  }

  const knownLeadersText =
    knownLeadersCount > 0 ? String(knownLeadersCount) : 'None known yet';
  const memberCountText =
    memberCount > 0 ? String(memberCount) : 'Unknown';

  // A chip is a statement the platform can stand behind. A legacy club nobody
  // has claimed has no leaders and no members recorded, which says what this
  // platform knows about it and nothing about the club itself, so it carries no
  // chips at all: no chip is the honest neutral reading, and a reader is not
  // asked to decode an internal signal model to get there.
  const chips: string[] = [];
  if (knownLeadersCount > 0) {
    chips.push(`${knownLeadersCount} leader${knownLeadersCount === 1 ? '' : 's'}`);
  }
  if (memberCount > 0) {
    chips.push(`${memberCount} registered member${memberCount === 1 ? '' : 's'}`);
  }
  // A club deactivated on purpose is different: somebody decided that, so it is
  // worth saying. The counts already imply the two positive labels.
  if (statusLabel === 'Historical club') {
    chips.push(statusLabel);
  }

  return {
    knownLeadersCount,
    memberCount,
    hasExternalLink,
    statusLabel,
    statusLabelKebab: statusLabel.toLowerCase().replace(/\s+/g, '-'),
    knownLeadersText,
    memberCountText,
    knownLeadersNoun: knownLeadersCount === 1 ? 'leader' : 'leaders',
    memberNoun: memberCount === 1 ? 'member' : 'members',
    metaChips: chips,
  };
}

function toPublicClubSummary(
  row: PublicClubRow,
  vitality: ClubVitalitySignals,
  noneJoinedYet: boolean,
  leaders: ClubLeaderSummary[] = [],
  leadersOverflow: number = 0,
): PublicClubSummary {
  const clubKey = row.tag_normalized.startsWith('#')
    ? row.tag_normalized.slice(1)
    : row.tag_normalized;
  return {
    clubId: row.club_id,
    clubKey,
    clubHref: `/clubs/${clubKey}`,
    name: row.name,
    city: row.city,
    region: row.region,
    country: row.country,
    externalUrl: row.external_url,
    standardTagNormalized: row.tag_normalized,
    standardTagDisplay: row.tag_display,
    leaders,
    leadersOverflow,
    vitality,
    noneJoinedYet,
  };
}

// The active clubs carried over from the old site that nobody has ever joined here.
function neverJoinedClubIds(): Set<string> {
  const rows = clubs.listCarriedOverNeverJoined.all() as Array<{ club_id: string }>;
  return new Set(rows.map((r) => r.club_id));
}

// Directory discovery ordering: a visitor browsing "find a club near you" should
// meet live clubs first, with dormant and archival records sinking so the archive
// never dominates discovery. Clubs with known leaders lead, clubs members have
// joined here follow, then "Needs update" rows with neither, then deactivated
// "Historical club" rows. Imported names are not activity, so a club with only
// those ranks with the ones that have nothing recorded. Records stay listed and searchable, just lower. Equal
// rank falls back to alphabetical.
function clubDiscoveryRank(s: PublicClubSummary): number {
  switch (s.vitality.statusLabel) {
    case 'Historical club': return 3;
    case 'Needs update':    return 2;
    case 'Member activity': return 1;
    default:                return 0;
  }
}

function byClubDiscovery(a: PublicClubSummary, b: PublicClubSummary): number {
  return (
    clubDiscoveryRank(a) - clubDiscoveryRank(b) ||
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  );
}

function toPublicClubDetail(
  row: PublicClubDetailRow,
  vitality: ClubVitalitySignals,
  noneJoinedYet: boolean,
  members: ClubMemberSummary[],
  leaders: ClubLeader[],
): PublicClubDetail {
  const summary = toPublicClubSummary(row, vitality, noneJoinedYet);
  const detail: PublicClubDetail = {
    ...summary,
    leaders,
    description: row.description,
    descriptionGated: false,
    kicks: kickTimesPhrase(row, new Date()),
    countrySlug: slugifyCountry(row.country),
    members,
    viewerIsMember: false,
    viewerCanJoin: false,
    joinBlockedNote: null,
    joinPrompt: null,
    membersGateHref: null,
    membersGateIsOnboarding: false,
    viewerIsLeader: false,
    isLeaderless: false,
    viewerCanVolunteer: false,
    volunteerAlsoJoins: false,
    volunteerHref: null,
    volunteerConsent: null,
    volunteerBlockedNote: null,
    showLeadershipBlock: false,
    contentEditHref: null,
    hashtagChangeHref: null,
    editForm: null,
    joinHref: null,
    hashtag: { display: row.tag_display, galleryHref: null },
    media: null,
    isInactive: row.status === 'inactive',
    reportHref: null,
    reportedOn: null,
    withdrawReportHref: null,
    coverPhoto: null,
    coverPhotoSection: null,
  };
  return detail;
}

// AffiliationRow (shape returned by db.ts listMembersByClubId): one old name on
// the club's roster (toClubMemberSummary).
interface AffiliationRow {
  person_id: string | null;
  person_has_page: number;    // 1 when the historical record has a page to link
  person_name: string;
  resolution_status: 'confirmed_current' | 'promoted' | 'pending';
  member_id: string | null;   // the member holding this identity; NULL when nobody does
  member_slug: string | null; // that member's profile, unless they are deceased or erased
  member_gender: string | null;
  member_show_gender: number | null;
  member_city: string | null;
  member_country: string | null;
  member_is_hof: number | null;
  member_is_bap: number | null;
  member_is_board: number | null;
  member_tier_status: string | null;
  member_is_active_player: number | null;
}

// A member who joined this club on the platform. The imported roster and the
// live one carry the same person differently, so they are read separately and
// merged for display: this row already knows its member identity, where an
// imported row only reaches one through the competition record or old account it names.
interface LiveMemberRow {
  person_id: string | null;
  person_has_page: number;
  member_id: string;
  person_name: string;
  member_slug: string | null;
  member_gender: string | null;
  member_show_gender: number | null;
  member_city: string | null;
  member_country: string | null;
  member_is_hof: number | null;
  member_is_bap: number | null;
  member_is_board: number | null;
  member_tier_status: string | null;
  member_is_active_player: number | null;
}

// A live affiliation is a member saying so themselves, so the rest of the row
// is shaped as a confirmed one.
function liveMemberToAffiliationRow(row: LiveMemberRow): AffiliationRow {
  return { ...row, resolution_status: 'confirmed_current' };
}

// Shapes one roster entry for the club detail members list. Confirmed members
// who have claimed a member account link to their live member profile;
// everyone else links to the historical-person page when one exists. An
// imported name with no current membership beside it carries a status note,
// whatever the old record's own status, so it is never presented as one.
function toClubMemberSummary(row: AffiliationRow, origin: 'imported' | 'joined_here'): ClubMemberSummary {
  let href: string | null = null;
  if (row.resolution_status !== 'pending' && row.member_slug) {
    href = `/members/${row.member_slug}`;
  } else if (row.person_has_page === 1) {
    // A record holding only a name has no page, so its name shows unlinked.
    href = historyHref(row.person_id);
  }
  // The roster renders only for member viewers (gated by the caller), so
  // an opted-in member's gender is shown here; 'undisclosed' publishes nothing.
  const genderLabel =
    row.member_show_gender === 1 && (row.member_gender === 'male' || row.member_gender === 'female')
      ? (row.member_gender === 'male' ? 'Male' : 'Female')
      : null;
  const tierBadge = tierBadgeShort(row.member_tier_status);
  return {
    name: row.person_name,
    href,
    statusNote: origin === 'imported' ? '(historical member, unconfirmed current)' : null,
    genderLabel,
    tierBadge,
    isActivePlayer: row.member_is_active_player === 1,
    isHof: row.member_is_hof === 1,
    isBap: row.member_is_bap === 1,
    isBoard: row.member_is_board === 1,
    // The roster shows city and country only, never the region.
    location: personLocation(row.member_city, null, row.member_country)?.text ?? null,
  };
}

// ── Clubs index ────────────────────────────────────────────────────────────────

export interface CountrySummary {
  country: string;
  countryCode: string;
  countrySlug: string;
  countryHref: string;
  total: number;
  memberCount: number;
  memberBin: 0 | 1 | 2 | 3 | 4 | 5 | 6;
}

// Bin boundaries for the /clubs world-map choropleth. The input is a country's
// count of living members who joined one of its clubs here; imported names are
// never counted. Six lit bins + bin 0 (the country has clubs but no such
// member) give a 6-step sequential green ramp. The boundaries are a fixed
// editorial bucketing, not fitted to the current figures.
//   0       no members         → no fill class beyond .has-clubs
//   1-2     trace              → bin 1
//   3-9     small              → bin 2
//   10-29   medium-small       → bin 3
//   30-99   medium             → bin 4
//   100-299 large              → bin 5
//   300+    outlier            → bin 6
export function memberCountBin(n: number): 0 | 1 | 2 | 3 | 4 | 5 | 6 {
  if (n <= 0)   return 0;
  if (n < 3)    return 1;
  if (n < 10)   return 2;
  if (n < 30)   return 3;
  if (n < 100)  return 4;
  if (n < 300)  return 5;
  return 6;
}

export interface ClubsIndexContent {
  countries: CountrySummary[];
  // No total, of clubs or of countries. The directory lists every recorded club
  // whether or not anyone has confirmed it still exists, so a total would claim
  // a size for the active club network that this platform cannot know.
  mapDataJson: string;
}

// ── Country page ───────────────────────────────────────────────────────────────

export interface RegionGroup {
  region: string | null;
  regionSlug: string | null;
  clubs: PublicClubSummary[];
}

export interface CountryPageContent {
  country: string;
  countrySlug: string;
  hasMultipleRegions: boolean;
  regions: RegionGroup[];
}

// ── Service ────────────────────────────────────────────────────────────────────

export type ClubRouteResult =
  | { template: 'clubs/detail'; vm: PageViewModel<{ club: PublicClubDetail }> }
  | { template: 'clubs/country'; vm: PageViewModel<CountryPageContent> };

/**
 * Join/leave notification fan-out: one email to the member, one to each
 * current club leader (skipping the member when they are themselves a
 * leader). Best-effort by contract: the affiliation change is already
 * committed, so a notification failure must never surface as a failed
 * join/leave; it logs and moves on. Idempotency keys ride the affiliation
 * row id plus its post-write version: rejoining reuses the same row (the
 * affiliation table holds one row per member-club pair for life), so the
 * version is what separates a fresh join/leave event from a double-submit
 * of the same one.
 */
function enqueueClubMembershipEmails(opts: {
  kind: 'join' | 'leave';
  memberId: string;
  clubId: string;
  clubName: string;
  notificationKey: string;
}): void {
  try {
    const member = account.findContactInfoById.get(opts.memberId) as
      | { id: string; display_name: string; login_email: string | null }
      | undefined;
    const leaders = clubLeaders.listCurrentLeadersForClubPage.all(opts.clubId) as Array<{
      member_id: string; display_name: string; login_email: string | null;
    }>;

    if (member?.login_email) {
      emailService.send({
        template: 'club_membership_member',
        params: {
          kind: opts.kind,
          memberName: member.display_name,
          clubName: opts.clubName,
        },
        recipientEmail: member.login_email,
        recipientMemberId: member.id,
        idempotencyKey: `club-${opts.kind}:${opts.notificationKey}:member`,
      });
    }

    for (const leader of leaders) {
      if (!leader.login_email || leader.member_id === opts.memberId) continue;
      emailService.send({
        template: 'club_membership_leader',
        params: {
          kind: opts.kind,
          leaderName: leader.display_name,
          memberName: member?.display_name ?? 'A member',
          clubName: opts.clubName,
        },
        recipientEmail: leader.login_email,
        recipientMemberId: leader.member_id,
        idempotencyKey: `club-${opts.kind}:${opts.notificationKey}:leader:${leader.member_id}`,
      });
    }
  } catch (err) {
    logger.error('club membership notification enqueue failed', {
      kind: opts.kind,
      clubId: opts.clubId,
      ...describeError(err),
    });
  }
}

// Notify a club's existing co-leaders that a member self-added to the
// leadership team. Best-effort after the volunteer write commits.
function enqueueVolunteerLeadershipEmails(opts: {
  memberId: string;
  clubId: string;
  clubName: string;
  clubLeaderId: string;
}): void {
  try {
    const member = account.findContactInfoById.get(opts.memberId) as
      | { id: string; display_name: string; login_email: string | null }
      | undefined;
    const leaders = clubLeaders.listCurrentLeadersForClubPage.all(opts.clubId) as Array<{
      member_id: string; display_name: string; login_email: string | null;
    }>;
    const joinerName = member?.display_name ?? 'A member';

    for (const leader of leaders) {
      if (!leader.login_email || leader.member_id === opts.memberId) continue;
      emailService.send({
        template: 'club_volunteer_leadership',
        params: {
          leaderName: leader.display_name,
          joinerName,
          clubName: opts.clubName,
        },
        recipientEmail: leader.login_email,
        recipientMemberId: leader.member_id,
        idempotencyKey: `club-coleader-volunteered:${opts.clubLeaderId}:leader:${leader.member_id}`,
      });
    }
  } catch (err) {
    logger.error('club co-leader volunteer notification enqueue failed', {
      clubId: opts.clubId,
      ...describeError(err),
    });
  }
}

/**
 * The co-leader edit form's state: the club's stored values, or the values the
 * co-leader just submitted when the save was refused, so a single bad field
 * does not discard everything else they typed.
 *
 * Values come from the edit read rather than the public one. The public read
 * masks an external URL that has not passed verification or has been
 * quarantined, and an editor prefilled from that would show an empty box for a
 * URL the club still holds, making an untouched save look like a deletion.
 */
function buildClubEditForm(
  clubId: string,
  opts?: Pick<ClubPageOptions, 'editErrors' | 'editValues' | 'editDuplicates'>,
): ClubEditForm | null {
  const row = clubContent.findClubContentForEdit.get(clubId) as ClubContentRow | undefined;
  if (!row) return null;

  const submitted = opts?.editValues ?? null;
  const pick = (key: string, stored: string | null): string =>
    submitted && typeof submitted[key] === 'string' ? submitted[key] : (stored ?? '');

  const errors = opts?.editErrors ?? {};
  return {
    websiteHidden: clubWebsiteHidden(row) && pick('external_url', row.external_url) === row.external_url,
    values: {
      name:        pick('name', row.name),
      description: pick('description', row.description),
      city:        pick('city', row.city),
      region:      pick('region', row.region),
      country:     pick('country', row.country),
      externalUrl: pick('external_url', row.external_url),
    },
    errors,
    hasErrors: Object.keys(errors).length > 0,
    kick: kickTimesFormView(kickTimesFrom(submitted ?? {}) ?? storedKickTimes(row)),
    duplicates: shapeClubMatches(opts?.editDuplicates?.matches ?? [], {
      offersDifferent: opts?.editDuplicates?.refused === false,
    }),
  };
}

export class ClubService {
  /** Resolve GET /clubs/:key to the correct page (club detail or country). */
  resolveByKey(
    key: string,
    isAuthenticated: boolean,
    viewerMemberId?: string | null,
    opts?: ClubPageOptions,
  ): ClubRouteResult {
    if (key.startsWith('club_')) {
      return { template: 'clubs/detail', vm: this.getPublicClubPage(key, isAuthenticated, viewerMemberId, opts) };
    }
    return { template: 'clubs/country', vm: this.getPublicCountryPage(key, isAuthenticated) };
  }

  getPublicClubsIndexPage(): PageViewModel<ClubsIndexContent> {
    return runSqliteRead('clubService.getPublicClubsIndexPage', () => {
      const rows = clubs.listActive.all() as PublicClubRow[];

      // A club whose country names no country page (blank, or nothing that
      // slugifies) is left out: it has no destination, and listing it would
      // render a nameless link to the bare clubs path.
      const countryTotals = new Map<string, number>();
      for (const row of rows) {
        if (!slugifyCountry(row.country)) continue;
        countryTotals.set(row.country, (countryTotals.get(row.country) ?? 0) + 1);
      }

      const affiliationRows = clubs.listAffiliationCountsByCountry.all() as Array<{
        country: string;
        member_count: number;
      }>;
      const memberCounts = new Map<string, number>();
      for (const r of affiliationRows) {
        memberCounts.set(r.country, r.member_count);
      }

      const countries: CountrySummary[] = [...countryTotals.entries()].map(([country, total]) => {
        const memberCount = memberCounts.get(country) ?? 0;
        return {
          country,
          countryCode: countryCode(country),
          countrySlug: slugifyCountry(country),
          countryHref: `/clubs/${slugifyCountry(country)}`,
          total,
          memberCount,
          memberBin: memberCountBin(memberCount),
        };
      });

      return {
        seo: { title: 'Clubs' },
        page: {
          sectionKey: 'clubs',
          pageKey: 'clubs_index',
          title: 'Clubs',
          intro: 'Find a footbag club near you, or around the world.',
        },
        content: {
          countries,
          mapDataJson: toJsonIsland(
            countries.map(({ countryCode: code, countrySlug: slug, country: name, total, memberCount, memberBin }) =>
              ({ code, slug, name, total, memberCount, memberBin }),
            ),
          ),
        },
      };
    });
  }

  /**
   * Browse href for a member's free-text country: the country page when any
   * active club resolves to it, otherwise the all-clubs index. A free-text
   * country that matches no country page must never become a 404 link.
   */
  countryBrowseHref(country: string | null): string {
    if (!country || !country.trim()) return '/clubs';
    return runSqliteRead('clubService.countryBrowseHref', () => {
      const slug = slugifyCountry(country);
      const rows = clubs.listActive.all() as PublicClubRow[];
      return rows.some((row) => slugifyCountry(row.country) === slug) ? `/clubs/${slug}` : '/clubs';
    });
  }

  getPublicCountryPage(countrySlug: string, isAuthenticated: boolean): PageViewModel<CountryPageContent> {
    return runSqliteRead('clubService.getPublicCountryPage', () => {
      const rows = clubs.listActive.all() as PublicClubRow[];

      const matchedRows = rows.filter(
        (row) => slugifyCountry(row.country) === countrySlug,
      );

      if (matchedRows.length === 0) {
        throw new NotFoundError('No clubs found for country.', {
          field: 'countrySlug',
          value: countrySlug,
        });
      }

      const country = matchedRows[0].country;

      const neverJoined = neverJoinedClubIds();

      const memberCountRows = clubs.listMemberCountsForAllClubs.all() as MemberCountRow[];
      const memberCountByClubId = new Map<string, number>();
      for (const mr of memberCountRows) {
        memberCountByClubId.set(mr.club_id, mr.member_count);
      }

      // The co-leaders each club's own page names, grouped by club in one read.
      const leaderRows = clubLeaders.listCurrentLeadersForAllClubs.all() as Array<{
        club_id: string; display_name: string;
      }>;
      const leadersByClubId = new Map<string, ClubLeaderSummary[]>();
      for (const lr of leaderRows) {
        if (!leadersByClubId.has(lr.club_id)) leadersByClubId.set(lr.club_id, []);
        leadersByClubId.get(lr.club_id)!.push({ displayName: lr.display_name });
      }

      const summarizeLeaders = (clubId: string): { leaders: ClubLeaderSummary[]; leadersOverflow: number; total: number } => {
        const all = leadersByClubId.get(clubId) ?? [];
        return {
          leaders: all.slice(0, LEADER_SUMMARY_CAP),
          leadersOverflow: Math.max(0, all.length - LEADER_SUMMARY_CAP),
          total: all.length,
        };
      };
      const buildSummary = (row: PublicClubRow): PublicClubSummary => {
        const { leaders, leadersOverflow, total: knownLeadersCount } = summarizeLeaders(row.club_id);
        const memberCount = memberCountByClubId.get(row.club_id) ?? 0;
        const vitality = computeVitality(row, knownLeadersCount, memberCount);
        // Leader identities are member-visible here as on the detail page:
        // anonymous viewers get the count chips but never leader names.
        return toPublicClubSummary(
          row,
          vitality,
          neverJoined.has(row.club_id),
          isAuthenticated ? leaders : [],
          isAuthenticated ? leadersOverflow : 0,
        );
      };

      // Only group by region when ALL clubs have a named region and 2+ distinct
      // named regions exist. If any club lacks a region, use a single flat group.
      const allHaveRegion = matchedRows.every((r) => r.region);
      const distinctNamedRegions = new Set(
        matchedRows.filter((r) => r.region).map((r) => foldRegion(r.region!)),
      );
      const useRegions = allHaveRegion && distinctNamedRegions.size > 1;

      let regions: RegionGroup[];
      if (useRegions) {
        // One bucket per physical region, keyed by the folded spelling, so
        // variant spellings of one region land in a single section under a
        // single anchor instead of fragmenting or colliding.
        const buckets = new Map<string, { labelCounts: Map<string, number>; clubs: PublicClubSummary[] }>();
        for (const row of matchedRows) {
          const key = foldRegion(row.region!);
          let bucket = buckets.get(key);
          if (!bucket) {
            bucket = { labelCounts: new Map(), clubs: [] };
            buckets.set(key, bucket);
          }
          bucket.labelCounts.set(row.region!, (bucket.labelCounts.get(row.region!) ?? 0) + 1);
          bucket.clubs.push(buildSummary(row));
        }
        regions = [...buckets.entries()]
          .map(([key, bucket]) => ({
            region: dominantRegionLabel(bucket.labelCounts),
            key,
            clubs: bucket.clubs.sort(byClubDiscovery),
          }))
          .sort((a, b) => a.region.localeCompare(b.region, undefined, { sensitivity: 'base' }))
          .map(({ key, ...group }, index) => ({ ...group, regionSlug: regionAnchor(key, index) }));
      } else {
        regions = [{
          region: null,
          regionSlug: null,
          clubs: matchedRows.map(buildSummary).sort(byClubDiscovery),
        }];
      }

      return {
        seo: { title: `${country} Clubs` },
        page: {
          sectionKey: 'clubs',
          pageKey: 'clubs_country',
          title: `Clubs in ${country}`,
        },
        navigation: {
          contextLinks: [{ label: 'Back to Clubs', href: '/clubs' }],
        },
        content: {
          country,
          countrySlug,
          hasMultipleRegions: useRegions,
          regions,
        },
      };
    });
  }

  getPublicClubPage(
    clubKey: string,
    isAuthenticated: boolean,
    viewerMemberId?: string | null,
    opts?: ClubPageOptions,
  ): PageViewModel<{ club: PublicClubDetail }> {
    const tagNormalized = normalizePublicClubKeyToStoredTag(clubKey);

    return runSqliteRead('clubService.getPublicClubPage', () => {
      const row = clubs.getByTagNormalized.get(tagNormalized) as PublicClubDetailRow | undefined;

      if (!row) {
        throw new NotFoundError('Club not found.', {
          field: 'clubKey',
          value: clubKey,
        });
      }

      // The old names on the roster, each marked unconfirmed (toClubMemberSummary).
      const affiliationRows = clubs.listMembersByClubId.all(row.club_id) as AffiliationRow[];

      // Leader identities on the detail page are member-visible: names render
      // to authenticated viewers only (gated below, where the view-model is
      // composed). Contact email is member-visible by role: current
      // co-leaders expose it to authenticated viewers.
      const liveLeaderRows = clubLeaders.listCurrentLeadersForClubPage.all(row.club_id) as Array<{
        member_id: string;
        role: 'leader' | 'co-leader';
        display_name: string;
        login_email: string | null;
        whatsapp: string | null;
        whatsapp_visible: number;
      }>;
      const leaders: ClubLeader[] = liveLeaderRows.map((l) => {
        const digits = isAuthenticated && l.whatsapp_visible === 1 && l.whatsapp
          ? whatsappDigits(l.whatsapp)
          : null;
        const leader: ClubLeader = {
          displayName: l.display_name,
          role:        l.role,
          roleLabel:   l.role === 'leader' ? 'Leader' : 'Co-leader',
          claimedMemberId: l.member_id,
          showContact: isAuthenticated && !!l.login_email,
          showWhatsapp: digits !== null,
        };
        if (isAuthenticated && l.login_email) leader.contactEmail = l.login_email;
        if (digits) {
          leader.whatsappHref = `https://wa.me/${digits}`;
          leader.whatsappLabel = l.whatsapp as string;
        }
        return leader;
      });
      // A lone "(Co-leader)" reads as a contradiction when no leader is shown
      // beside it; present the single known leader entry as Leader. The stored
      // role is unchanged; only the display label adjusts.
      if (leaders.length === 1 && leaders[0].role === 'co-leader') {
        leaders[0].roleLabel = 'Leader';
      }

      // Members-only roster (DATA_GOVERNANCE §7): the list renders only for
      // member viewers, as the controller gates it. One alphabetical list carries both.
      // Both rosters, merged: the imported one and the members who joined here.
      // A member who confirmed their imported affiliation holds a row in each,
      // so the imported row is dropped where the live one exists and the person
      // is listed once, as themselves.
      const liveMemberRows = clubs.listLiveMembersByClubId.all(row.club_id) as LiveMemberRow[];
      const liveMemberIds = new Set(liveMemberRows.map((r) => r.member_id));
      const memberRows = affiliationRows
        .filter((r) => !r.member_id || !liveMemberIds.has(r.member_id));
      const members: ClubMemberSummary[] = isAuthenticated
        ? [
            ...memberRows.map((r) => toClubMemberSummary(r, 'imported')),
            ...liveMemberRows.map((r) => toClubMemberSummary(liveMemberToAffiliationRow(r), 'joined_here')),
          ].sort((a, b) => a.name.localeCompare(b.name))
        : [];

      // Vitality signals: the member count covers only members who joined here,
      // so it can be smaller than the roster above, which also lists imported
      // names. Run the bulk member-count query once, look up this one club_id
      // from the result.
      const memberCountRows = clubs.listMemberCountsForAllClubs.all() as MemberCountRow[];
      const memberCount = memberCountRows.find((r) => r.club_id === row.club_id)?.member_count ?? 0;
      const vitality = computeVitality(row, leaders.length, memberCount);

      // Leader identities are member-visible like the roster: the anonymous
      // public never receives leader names. Gated here at the data level so
      // no template branch can leak them. Vitality above still counts the
      // full leader set; its chips render on the public country page.
      const club = toPublicClubDetail(
        row, vitality, neverJoinedClubIds().has(row.club_id), members, isAuthenticated ? leaders : [],
      );

      // A legacy free-text description that embeds member lists or contact data
      // is roster/contact-class data: member-only, never on the anonymous shell.
      // Withhold it here at the data level (no template branch can leak it) and
      // let the view render an archival note; logged-in members see the full text.
      if (!isAuthenticated && descriptionMentionsIndividuals(club.description)) {
        club.description = '';
        club.descriptionGated = true;
      }
      // The kicking place is free text too, so one holding a contact detail is
      // withheld the same way; the days and time still show.
      if (!isAuthenticated && row.kick_place && descriptionMentionsIndividuals(row.kick_place)) {
        club.kicks = kickTimesPhrase({ ...row, kick_place: null }, new Date());
      }

      club.isLeaderless = leaders.length === 0;

      // The media block and the linked hashtag show only when media carries
      // the club's hashtag.
      const galleryHref = mediaService.getEntityGalleryHref(row.tag_normalized);
      if (galleryHref) {
        club.media = { galleryHref, buttonLabel: 'View Club Gallery' };
        club.hashtag = { display: club.hashtag.display, galleryHref };
      }

      // The cover is the page's share image too, absolute because a social
      // preview is fetched from outside the site.
      const cover = clubCoverPhotos([row.club_id]).get(row.club_id) ?? null;
      club.coverPhoto = cover ? coverPhotoImage(cover, club.name) : null;

      // A non-member is told that joining, and seeing the roster, takes
      // membership: a visitor is sent to log in and back here, a registrant
      // still onboarding to finish it.
      if (!isAuthenticated) {
        const clubHref = `/clubs/${encodeURIComponent(clubKey)}`;
        const onboardingId = opts?.onboardingMemberId;
        club.joinPrompt = onboardingId
          ? onboardingMembershipPrompt(JOIN_NEEDS_ONBOARDING, onboardingId)
          : visitorMembershipPrompt(JOIN_NEEDS_MEMBERSHIP, 'Log In to Join', clubHref);
        club.membersGateIsOnboarding = onboardingId != null;
        club.membersGateHref = onboardingId ? onboardingWizardHref(onboardingId) : loginReturningTo(clubHref);
      }

      if (viewerMemberId) {
        const viewerAff = memberClubAffiliations.findCurrentByMemberAndClub.get(viewerMemberId, row.club_id) as
          | { id: string; is_primary: number } | undefined;
        club.viewerIsMember = viewerAff != null;
        if (!viewerAff) {
          const viewerCount = (memberClubAffiliations.countCurrentByMemberId.get(viewerMemberId) as { c: number }).c;
          const atClubCap = viewerCount >= MAX_CURRENT_CLUBS_PER_MEMBER;
          const needsLeader = club.isLeaderless && !actorHasTier1Benefits(viewerMemberId);
          if (needsLeader || atClubCap) {
            const viewer = account.findOwnSlugById.get(viewerMemberId) as { slug: string | null } | undefined;
            const slug = viewer?.slug ?? null;
            club.joinBlockedNote = needsLeader ? noLeaderJoinNote(slug, atClubCap) : clubCapJoinNote(slug);
          } else {
            club.viewerCanJoin = true;
          }
        }
        if (club.viewerCanJoin) {
          club.joinHref = `/clubs/${encodeURIComponent(clubKey)}/join`;
        }

        // Co-leaders edit club content directly; other eligible members reach
        // leadership via the volunteer affordance below.
        const viewerLeadership = clubLeaders.memberInClubLeadership.get(row.club_id, viewerMemberId) as
          | { id: string } | undefined;
        club.viewerIsLeader = viewerLeadership != null;
        if (club.viewerIsLeader) {
          club.contentEditHref = `/clubs/${encodeURIComponent(clubKey)}/content/edit`;
          club.editForm = buildClubEditForm(row.club_id, opts);
          const leader = account.findOwnSlugById.get(viewerMemberId) as { slug: string | null } | undefined;
          if (leader?.slug) {
            club.hashtagChangeHref = `/members/${leader.slug}/contact-admin`
              + `?category=club_hashtag_correction&club=${encodeURIComponent(clubKey)}`;
          }
          // The upload follows the Share Media gate, Tier 1 benefits; any
          // co-leader may remove the cover.
          const mayUpload = actorHasTier1Benefits(viewerMemberId);
          const base = `/clubs/${encodeURIComponent(clubKey)}`;
          club.coverPhotoSection = {
            thumbUrl: cover?.thumbUrl ?? null,
            thumbAlt: club.coverPhoto?.alt ?? '',
            uploadAction: mayUpload ? `${base}/cover-photo` : null,
            tierNote: mayUpload ? null : COVER_PHOTO_TIER_NOTE,
            removeAction: cover ? `${base}/cover-photo/remove` : null,
          };
        }

        // Standing volunteer affordance: shown only to a viewer who passes the
        // full volunteerToCoLeadClub gate: a current member, or a non-member
        // who can join (volunteering joins them in the same step); Tier 1
        // benefits; co-leading fewer than three clubs; club under the
        // 5-co-leader cap; and not already a co-leader here.
        const canBecomeMember = club.viewerIsMember || club.viewerCanJoin;
        if (!club.viewerIsLeader && leaders.length < MAX_COLEADERS_PER_CLUB) {
          const tier = getTierStatus(viewerMemberId);
          const ap = getActivePlayerStatus(viewerMemberId);
          const hasTier1Benefits = (tier != null && tier.tier_status !== 'tier0') || ap.is_active_player === 1;
          const atColeadCap = memberAtColeadCap(viewerMemberId);
          if (canBecomeMember && hasTier1Benefits && !atColeadCap) {
            club.viewerCanVolunteer = true;
            club.volunteerAlsoJoins = !club.viewerIsMember;
            club.volunteerHref = `/clubs/${encodeURIComponent(clubKey)}/volunteer`;
            club.volunteerConsent = contactConsentView(
              viewerMemberId, 'club leader',
              opts?.volunteerRefused ?? NO_CONTACT_CONSENT, opts?.volunteerRefused ? CONTACT_CONSENT_REFUSAL.volunteer : null,
            );
          } else if (hasTier1Benefits && atColeadCap) {
            // The co-lead cap stops them whether or not they are in this club,
            // so say so; someone co-leading three clubs is usually in those
            // three and not in this one. The other blockers (tier benefits, the
            // five-co-leader cap) are deliberately not explained here: a note
            // naming the wrong reason is worse than none.
            club.volunteerBlockedNote = COLEAD_CAP_VOLUNTEER_REFUSAL;
          }
        }

        club.showLeadershipBlock =
          club.viewerCanVolunteer || club.volunteerBlockedNote != null;

        // A co-leader makes the club inactive directly, so only another member is
        // offered the report, and only on an active club. Filing one takes Tier 1
        // benefits; seeing and withdrawing a report already standing does not, so a
        // member whose tier lapsed is never held to a report they cannot take back.
        if (row.status === 'active' && !club.viewerIsLeader) {
          const base = `/clubs/${encodeURIComponent(clubKey)}`;
          const report = clubMemberReports.findByClubAndMember.get(row.club_id, viewerMemberId) as
            | { status: string; reported_at: string } | undefined;
          if (report?.status === 'standing') {
            club.reportedOn = formatDateDisplay(report.reported_at);
            club.withdrawReportHref = `${base}/report/withdraw`;
          } else if (actorHasTier1Benefits(viewerMemberId)) {
            club.reportHref = `${base}/report`;
          }
        }
      }

      return {
        seo: { title: club.standardTagDisplay, ...(cover ? { imageUrl: cover.absoluteDisplayUrl } : {}) },
        page: {
          sectionKey: 'clubs',
          pageKey: 'clubs_detail',
          title: club.name,
        },
        navigation: {
          breadcrumbs: [
            { label: 'Clubs', href: '/clubs' },
            { label: club.country, href: `/clubs/${club.countrySlug}` },
            { label: club.name },
          ],
        },
        content: { club, actionNotice: opts?.notice ?? null },
      };
    });
  }

  /**
   * Promote a bootstrap leader candidate to a live co-leader and stamp the
   * member's affiliation. Called by the wizard's 'club_affiliations'
   * confirm/correct branches. Leading takes Tier 1 benefits held before the
   * claim: a Tier 0 member without a current Active Player period is affiliated
   * but not made a co-leader; branch reports `affiliated_only`. Claiming an old
   * club is not a first-time join, so it grants no Active Player period.
   *
   * Behavior:
   *   - Marks `club_bootstrap_leaders.status='claimed'` + stamps claimed_member_id.
   *   - Inserts `member_club_affiliations` (source='legacy_claim', is_current=1).
   *     Idempotent: existing affiliation is left in place.
   *   - Inserts a flat `club_leaders` co-leader row. A member co-leads at most
   *     three clubs, so a member who already co-leads three is affiliated
   *     here but not made a co-leader; branch reports `affiliated_only`.
   *   - Application cap: max 5 co-leaders per club. At the cap the affiliation
   *     still lands and the club_leaders insert is skipped; branch reports
   *     `affiliated_only`.
   *   - Members must be able to reach a co-leader: a member whose email is
   *     hidden and who did not agree here to show it is affiliated but not made
   *     a co-leader; branch reports `affiliated_only`. The agreement is applied
   *     only when everything else would make them one.
   *   - Idempotency: if this member already co-leads the club, the existing row
   *     is preserved; branch reports `idempotent`.
   *   - Current-club cap: a co-leader is always a current member of the club,
   *     so a member already holding three other current clubs gets neither the
   *     co-leader row nor the affiliation, and `capHit` is set. A club they
   *     already hold never counts as a fourth.
   *   - One club, one question: the member's still-pending membership
   *     suggestions about this same club are superseded in the same
   *     transaction (the claim already answers the relationship and collects
   *     the activity signal), so the wizard never asks about the club twice.
   *     At the current-club cap they are kept as former membership instead.
   *
   * All writes happen in a single transaction so a partial failure rolls back.
   */
  claimLeadership(
    bootstrapLeaderId: string, actorMemberId: string, consent: ContactConsent = NO_CONTACT_CONSENT,
  ): ReturnType<ClubService['claimLeadershipInTx']> {
    return transaction(() => this.claimLeadershipInTx(bootstrapLeaderId, actorMemberId, consent));
  }

  /**
   * The same claim inside the caller's transaction, so the wizard commits the
   * card's answer and the step's completion together. The transaction helper
   * does not nest, so the two entry points are separated.
   */
  claimLeadershipInTx(
    bootstrapLeaderId: string,
    actorMemberId: string,
    consent: ContactConsent = NO_CONTACT_CONSENT,
  ): {
    branch: 'promoted_co_leader' | 'affiliated_only' | 'idempotent';
    clubId: string;
    clubLeaderId: string | null;
    affiliationId: string | null;
    actualRole: 'co-leader' | null;
    supersededMembershipRows: number;
    /**
     * The member already held three other current clubs, so neither the
     * co-leader row nor the affiliation was written: a co-leader is always a
     * current member of the club. The caller must say so rather than report a
     * club added.
     */
    capHit: boolean;
  } {
    const leader = clubBootstrapLeaders.findById.get(bootstrapLeaderId) as
      | ClubBootstrapLeaderRow
      | undefined;
    if (!leader) {
      throw new NotFoundError(`Bootstrap leader candidate not found: ${bootstrapLeaderId}`);
    }
    if (leader.status !== 'provisional') {
      throw new ConflictError(
        `Bootstrap leader candidate is not provisional (current status: ${leader.status})`,
      );
    }

    const clubId = leader.club_id;
    const now = new Date().toISOString();

    // Archiving is final: nothing about an archived club is claimed, joined or
    // revived. The wizard never offers one, so this refuses only a stale page.
    const club = clubs.findById.get(clubId) as
      | { club_id: string; status: string }
      | undefined;
    if (club?.status === 'archived') {
      throw new ConflictError(`Club is archived; its leadership cannot be claimed: ${clubId}`);
    }

    let branch:        'promoted_co_leader' | 'affiliated_only' | 'idempotent' = 'idempotent';
    let actualRole:    'co-leader' | null = null;
    let clubLeaderId:  string | null = null;
    let affiliationId: string | null = null;
    let supersededMembershipRows = 0;
    let capHit = false;

    const updated = clubBootstrapLeaders.setStatusClaimed.run(
      actorMemberId,
      'onboarding_service',
      bootstrapLeaderId,
    );
    if (updated.changes === 0) {
      throw new ConflictError(
        `Bootstrap leader candidate status changed concurrently: ${bootstrapLeaderId}`,
      );
    }

    // Current-club cap, decided before leadership because a co-leader is
    // always a current member of the club: a member already holding three
    // other clubs gets neither row. A club the member already holds is not a
    // fourth club, so it never counts against them.
    const alreadyCurrent = memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, clubId) !== undefined;
    const currentCount = (memberClubAffiliations.countCurrentByMemberId.get(actorMemberId) as { c: number }).c;
    capHit = !alreadyCurrent && currentCount >= MAX_CURRENT_CLUBS_PER_MEMBER;

    // Leading takes Tier 1 benefits, so a Tier 0 member without a current
    // Active Player period becomes a member here and not a co-leader.
    const tier = getTierStatus(actorMemberId);
    const ap = getActivePlayerStatus(actorMemberId);
    const mayLead = (tier != null && tier.tier_status !== 'tier0') || ap.is_active_player === 1;

    // Idempotency: member already co-leads this club? Preserve existing row.
    const existing = clubLeaders.memberInClubLeadership.get(clubId, actorMemberId) as
      | { id: string; role: 'co-leader' }
      | undefined;
    if (existing) {
      branch = 'idempotent';
      actualRole = existing.role;
      clubLeaderId = existing.id;
    } else if (capHit || !mayLead || memberAtColeadCap(actorMemberId)) {
      // A member already co-leading three clubs cannot co-lead this one; they
      // still become a club affiliate below.
      branch = 'affiliated_only';
      actualRole = null;
    } else {
      // App-level 5-co-leader cap. Best-effort under better-sqlite3's
      // serialized writes; not schema-enforced. Two concurrent claims
      // could theoretically push count to 6, but BetterSqlite3 serializes
      // write transactions per process, so the race window only opens
      // across multiple processes/replicas.
      const cap = (clubLeaders.countByClubId.get(clubId) as { c: number }).c;
      if (cap >= MAX_COLEADERS_PER_CLUB || !agreeToContactInTx(actorMemberId, consent)) {
        branch = 'affiliated_only';
        actualRole = null;
      } else {
        clubLeaderId = `cl_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        clubLeaders.insertClubLeader.run(
          clubLeaderId, now, 'onboarding_service', now, 'onboarding_service',
          clubId, actorMemberId, 'co-leader', now,
        );
        actualRole = 'co-leader';
        branch = 'promoted_co_leader';
      }
    }

    // Affiliation insert is independent of the co-leader cap: members who
    // don't get a leadership row still become club members.
    // First current club is primary; each later one is secondary.
    if (capHit) {
      // At the cap the claim is answered but lands nothing current: the
      // bootstrap row is claimed, and the member's past tie to the club is
      // kept as a former membership, as a membership Yes at the cap is.
      affiliationId = null;
    } else {
      const isPrimary = currentCount === 0 ? 1 : 0;
      affiliationId = `mca_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      try {
        memberClubAffiliations.insertAffiliation.run(
          affiliationId, now, 'onboarding_service', now, 'onboarding_service',
          actorMemberId, clubId, isPrimary, 'legacy_claim',
        );
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // UNIQUE(member_id, club_id) is lifelong, so this fires for two
        // different rows. One the member currently holds, which happens
        // when two legacy candidates map to the same club: nothing to do,
        // they are already in it. One they previously left, or an admin
        // ended for them: that row has to come back, or the claim reports
        // a membership the member does not hold. The statement's own
        // is_current = 0 guard is what tells the two apart, so the live
        // row is never touched and its primary flag is never recomputed.
        const revived = memberClubAffiliations.reactivate.run(
          isPrimary, now, 'onboarding_service', actorMemberId, clubId,
        ).changes;
        const existing = revived > 0
          ? memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, clubId) as
            { id: string } | undefined
          : undefined;
        affiliationId = existing?.id ?? null;
      }
    }

    // Revival: a successful leadership claim makes an inactive club live
    // again, in the same transaction, so the new leader's club is
    // immediately visible in listings. An archived club was refused above,
    // and a claim at the club cap lands nobody in the club, so revives nothing.
    if (club?.status === 'inactive' && !capHit) {
      clubs.updateStatus.run('active', now, 'onboarding_service', clubId);
      appendAuditEntry({
        actionType:    'club.revived_by_leadership_claim',
        actorType:     'member',
        actorMemberId,
        entityType:    'club',
        entityId:      clubId,
        metadata:      { prior_status: club.status, bootstrap_leader_id: bootstrapLeaderId },
      });
    }

    // One club, one question: a confirmed leadership claim answers the
    // member's relationship to this club, so any still-pending membership
    // suggestion about the same club is superseded in the same
    // transaction rather than surfacing as a duplicate wizard card.
    const anchors = account.findLegacyAndHpIdsById.get(actorMemberId) as
      | { legacy_member_id: string | null; historical_person_id: string | null }
      | undefined;
    const resolvePending = capHit
      ? legacyPersonClubAffiliations.formerOnlyPendingForClubAndAnchors
      : legacyPersonClubAffiliations.supersedePendingForClubAndAnchors;
    const superseded = resolvePending.run(
      clubId,
      'onboarding_service',
      anchors?.legacy_member_id ?? null, anchors?.legacy_member_id ?? null,
      anchors?.historical_person_id ?? null, anchors?.historical_person_id ?? null,
      clubId,
    );
    supersededMembershipRows = superseded.changes;

    return {
      branch, clubId, clubLeaderId, affiliationId, actualRole, supersededMembershipRows, capHit,
    };
  }

  /**
   * A member who did lead a club and says it is not active anymore. The offer to
   * lead it is closed and their open membership suggestions about it are kept
   * as former membership; they join nothing and lead nothing, and the club is
   * not revived. Runs in the caller's transaction and returns how many
   * membership suggestions it closed.
   */
  settleInactiveClubLeadershipInTx(bootstrapLeaderId: string, actorMemberId: string): number {
    const leader = clubBootstrapLeaders.findById.get(bootstrapLeaderId) as ClubBootstrapLeaderRow | undefined;
    if (!leader) {
      throw new NotFoundError(`Bootstrap leader candidate not found: ${bootstrapLeaderId}`);
    }
    clubBootstrapLeaders.setStatusRejected.run('onboarding_service', bootstrapLeaderId);
    const anchors = account.findLegacyAndHpIdsById.get(actorMemberId) as
      | { legacy_member_id: string | null; historical_person_id: string | null }
      | undefined;
    return legacyPersonClubAffiliations.formerOnlyPendingForClubAndAnchors.run(
      leader.club_id,
      'onboarding_service',
      anchors?.legacy_member_id ?? null, anchors?.legacy_member_id ?? null,
      anchors?.historical_person_id ?? null, anchors?.historical_person_id ?? null,
      leader.club_id,
    ).changes;
  }

  /**
   * Confirm or decline a legacy affiliation suggestion from the onboarding
   * wizard's club_affiliations task.
   *
   * Behavior:
   *   - 'confirm' / 'correct' (pending row): atomic transition to
   *     'confirmed_current' with resolved_club_id stamped (schema CHECK
   *     enforces both fields move together), plus an insert into
   *     member_club_affiliations (source='legacy_claim', is_current=1).
   *     Exceptions: at the current-club cap the Yes is recorded as a
   *     former membership instead (see Multi-club safety below), and so is a
   *     Yes about a club the member says is not active anymore, which joins
   *     nothing, revives nothing and needs no live club.
   *     Confirming an old club is not a first-time join, so it grants no
   *     Active Player period.
   *   - 'decline' (pending row): transition to 'rejected'. No affiliation
   *     row written.
   *   - non-pending row: idempotent no-op; returns the existing
   *     resolved_club_id if any.
   *
   * Scope restriction: confirmation requires the parent
   * legacy_club_candidates row to carry mapped_club_id (the wizard promotes
   * an unmapped candidate via promoteCandidate BEFORE invoking the confirm
   * transition); a confirm that reaches this method against a still-unmapped
   * candidate raises NotFoundError as an anti-enumeration safeguard.
   * Decline needs no live club row and works on unmapped candidates.
   *
   * Multi-club safety: a member may hold at most three current club
   * affiliations, one of them primary. The first current club is
   * primary (is_primary=1); each later one is secondary (is_primary=0).
   * If the member already has three is_current=1 rows, the confirm is a
   * cap hit: the member's Yes is still a true answer about the past, so
   * the row resolves 'former_only' (no member_club_affiliations insert),
   * the historical membership is kept, and the method returns branch
   * 'cap_hit'. The card resolves and never blocks completing the task;
   * a member who wants this club current swaps affiliations from the
   * clubs pages after onboarding. The cap is enforced at the service
   * layer (count-before-write), matching the 5-leader cap pattern in
   * claimLeadership. The UNIQUE(member_id, club_id) index catches
   * idempotent re-inserts of the same member-club pair.
   *
   * All writes happen in a single transaction so a partial failure rolls back.
   */
  confirmAffiliation(
    affiliationRowId: string,
    actorMemberId: string,
    userDecision: 'confirm' | 'correct' | 'decline',
  ): ReturnType<ClubService['confirmAffiliationInTx']> {
    return transaction(() => this.confirmAffiliationInTx(affiliationRowId, actorMemberId, userDecision));
  }

  /**
   * The same answer inside the caller's transaction, so the wizard commits the
   * card's answer and the step's completion together. The transaction helper
   * does not nest, so the two entry points are separated.
   */
  confirmAffiliationInTx(
    affiliationRowId: string,
    actorMemberId: string,
    userDecision: 'confirm' | 'correct' | 'decline',
    opts: {
      /**
       * The listed club the member says an old record with no club of its own is.
       * Only this member is recorded there; the record is merged by an
       * administrator, never on one person's word.
       */
      listedClubId?: string;
      /** A Yes that cannot be placed until an administrator settles the record. */
      holdForReview?: boolean;
      /** The member says the club is not active anymore. */
      clubNotActive?: boolean;
    } = {},
  ): {
    branch: 'confirmed' | 'declined' | 'idempotent' | 'cap_hit' | 'needs_review' | 'former_only';
    affiliationRowId: string;
    resolvedClubId: string | null;
    newAffiliationId: string | null;
  } {
    const affiliation = legacyPersonClubAffiliations.findById.get(affiliationRowId) as
      | LegacyPersonClubAffiliationRow
      | undefined;
    if (!affiliation) {
      throw new NotFoundError(`Legacy affiliation row not found: ${affiliationRowId}`);
    }

    // Idempotency: a row already resolved produces a no-op result.
    if (affiliation.resolution_status !== 'pending') {
      return {
        branch:           'idempotent',
        affiliationRowId,
        resolvedClubId:   affiliation.resolved_club_id,
        newAffiliationId: null,
      };
    }

    const candidate = legacyClubCandidates.findById.get(affiliation.legacy_club_candidate_id) as
      | LegacyClubCandidateRow
      | undefined;
    if (!candidate) {
      throw new NotFoundError(
        `Legacy club candidate not found for affiliation: ${affiliationRowId}`,
      );
    }
    if (userDecision === 'decline') {
      // Decline rejects the suggestion only; it needs no live club row, so
      // unmapped candidates decline without promotion.
      const updated = legacyPersonClubAffiliations.setResolutionStatusRejected.run(
        'onboarding_service',
        affiliationRowId,
      );
      if (updated.changes === 0) {
        // Concurrent transition raced ahead. Re-read and surface as idempotent.
        const after = legacyPersonClubAffiliations.findById.get(affiliationRowId) as
          | LegacyPersonClubAffiliationRow
          | undefined;
        return {
          branch:           'idempotent',
          affiliationRowId,
          resolvedClubId:   after?.resolved_club_id ?? null,
          newAffiliationId: null,
        };
      }
      return {
        branch:           'declined',
        affiliationRowId,
        resolvedClubId:   null,
        newAffiliationId: null,
      };
    }

    if (opts.clubNotActive) {
      const clubId = candidate.mapped_club_id ?? opts.listedClubId ?? null;
      legacyPersonClubAffiliations.setResolutionStatusFormerOnly.run(
        clubId, 'onboarding_service', affiliationRowId,
      );
      return { branch: 'former_only', affiliationRowId, resolvedClubId: clubId, newAffiliationId: null };
    }

    if (opts.holdForReview && !candidate.mapped_club_id) {
      legacyPersonClubAffiliations.setResolutionStatusNeedsReview.run('onboarding_service', affiliationRowId);
      return { branch: 'needs_review', affiliationRowId, resolvedClubId: null, newAffiliationId: null };
    }

    // Anti-enumeration safeguard: a confirm against a candidate without
    // mapped_club_id (not yet promoted to a real clubs row) must not reach
    // this method unless the member named the listed club it is; the wizard
    // promotes first. Surface as NotFoundError with identical shape to the
    // "row missing" case.
    const resolvedClubId = candidate.mapped_club_id ?? opts.listedClubId;
    if (!resolvedClubId) {
      throw new NotFoundError(`Legacy affiliation row not confirmable: ${affiliationRowId}`);
    }

    // 'confirm' or 'correct': transition status + stamp resolved_club_id +
    // insert member_club_affiliations atomically. The current-club cap is
    // checked before the transition; a capped confirm records the Yes as
    // former membership so the card resolves and never blocks onboarding.
    const now = new Date().toISOString();
    // At the current-club cap, the member's Yes is still a true answer about
    // the past: the row resolves 'former_only' (no member_club_affiliations
    // insert), so the historical membership is kept and the member who wants
    // this club current swaps affiliations from the clubs pages later.
    const currentCount = (memberClubAffiliations.countCurrentByMemberId.get(actorMemberId) as { c: number }).c;
    if (currentCount >= MAX_CURRENT_CLUBS_PER_MEMBER) {
      legacyPersonClubAffiliations.setResolutionStatusFormerOnly.run(
        resolvedClubId,
        'onboarding_service',
        affiliationRowId,
      );
      return {
        branch:           'cap_hit',
        affiliationRowId,
        resolvedClubId,
        newAffiliationId: null,
      };
    }

    const updated = legacyPersonClubAffiliations.setResolutionStatusConfirmed.run(
      resolvedClubId,
      'onboarding_service',
      affiliationRowId,
    );
    if (updated.changes === 0) {
      throw new ConflictError(
        `Legacy affiliation status changed concurrently: ${affiliationRowId}`,
      );
    }
    // First current club is primary; each later one is secondary.
    const isPrimary = currentCount === 0 ? 1 : 0;
    let newAffiliationId: string | null = `mca_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    try {
      memberClubAffiliations.insertAffiliation.run(
        newAffiliationId, now, 'onboarding_service', now, 'onboarding_service',
        actorMemberId, resolvedClubId, isPrimary, 'legacy_claim',
      );
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // UNIQUE(member_id, club_id) is lifelong, so this fires both for a
      // club the member currently holds (two legacy candidates resolving
      // to one club) and for one they previously left or an admin ended.
      // The first needs nothing; the second has to be brought back, or the
      // card reports a membership the member does not hold. The reactivate
      // statement only matches an is_current = 0 row, which is what keeps
      // the live case untouched and its primary flag intact.
      const revived = memberClubAffiliations.reactivate.run(
        isPrimary, now, 'onboarding_service', actorMemberId, resolvedClubId,
      ).changes;
      const existing = revived > 0
        ? memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, resolvedClubId) as
          { id: string } | undefined
        : undefined;
      newAffiliationId = existing?.id ?? null;
    }

    // Revival: a confirmed current affiliation returns an inactive club
    // to 'active' (demote is reversible by interest). Archived clubs
    // revive only via a leadership claim.
    if (newAffiliationId) {
      const club = clubs.findById.get(resolvedClubId) as
        | { club_id: string; status: string }
        | undefined;
      if (club && club.status === 'inactive') {
        clubs.updateStatus.run('active', now, 'onboarding_service', resolvedClubId);
        appendAuditEntry({
          actionType:    'club.revived_by_affiliation',
          actorType:     'member',
          actorMemberId,
          entityType:    'club',
          entityId:      resolvedClubId,
          metadata:      { prior_status: 'inactive', affiliation_id: newAffiliationId },
        });
      }
    }

    return {
      branch:           'confirmed',
      affiliationRowId,
      resolvedClubId,
      newAffiliationId,
    };
  }

  /**
   * The opening line of a co-leader's request to change a club's hashtag, so
   * the administrator reads which club is meant. Null for a key naming no
   * club: a stale or hand-edited link still opens the empty form.
   */
  hashtagChangeRequestOpening(clubKey: string): string | null {
    if (!PUBLIC_CLUB_KEY_PATTERN.test(clubKey)) return null;
    const row = runSqliteRead('clubs.getByTagNormalized', () =>
      clubs.getByTagNormalized.get(normalizePublicClubKeyToStoredTag(clubKey)) as PublicClubRow | undefined);
    return row ? `Club: ${row.name} (${row.tag_normalized})\nNew hashtag: ` : null;
  }

  resolveClubIdByKey(clubKey: string): string {
    const tagNormalized = normalizePublicClubKeyToStoredTag(clubKey);
    const row = clubs.getByTagNormalized.get(tagNormalized) as PublicClubRow | undefined;
    if (!row) {
      throw new NotFoundError('Club not found.');
    }
    return row.club_id;
  }

  /** The listed clubs an old record may already be; empty once it has a club. */
  listedClubsMatchingRecord(candidateId: string): PossibleDuplicate[] {
    const record = legacyClubCandidates.findById.get(candidateId) as LegacyClubCandidateRow | undefined;
    if (!record?.country || record.mapped_club_id) return [];
    return findPossibleDuplicates({
      name: record.display_name, city: record.city, region: record.region,
      country: canonicalCountryName(record.country) ?? record.country,
      excludeRecordId: candidateId,
    }).filter((d) => d.kind === 'club');
  }

  // ── Candidate promotion ─────────────────────────────────────────────────────

  /**
   * Promote a legacy club candidate to a live `clubs` row.
   *
   * Idempotent by construction: the club id derives deterministically from
   * the candidate's legacy key, the candidate's `mapped_club_id` records the
   * promotion, and a concurrent promotion of the same candidate loses on the
   * clubs primary key and resolves as `already_promoted` against the winner's
   * row. Junk candidates are never promotable. The candidate's external URL
   * is published only when it passes validation (run before the transaction;
   * a failing or absent URL leaves the column NULL and the original value
   * stays on the candidate row). Imported 'pending' affiliations on the
   * candidate carry forward to 'promoted' with the new club id stamped, and
   * the candidate's wizard activity flags get the new club id stamped so
   * those signals feed the viability gates instead of the candidate-flag
   * cleanup group. An admin's promotion additionally stamps the candidate
   * with the moment it was made: that decision becomes part of the club's
   * record, so the cleanup rules never demote a club an admin just created
   * and a later member report of inactivity reaches an admin as a
   * contradiction rather than settling the club by rule.
   */
  async promoteCandidate(
    candidateId: string,
    actorId: string,
    opts: {
      actorType: 'member' | 'admin';
      reasonText?: string | null;
      trigger?: 'stage1' | 'admin_queue';
      /**
       * Set when promotion is triggered by a member confirming their own
       * affiliation card: that row stays 'pending' through the bulk
       * 'promoted' carry-forward so the confirm transition that follows
       * records the member's answer.
       */
      excludeAffiliationId?: string;
      /**
       * The state or province to give the new club, supplied by whoever
       * triggered the promotion when the candidate carries none and its
       * country requires one. Ignored when the candidate already has one.
       */
      region?: string | null;
      /** The name an administrator gives a club its recorded name cannot set apart. */
      distinctiveName?: string | null;
    },
  ): Promise<{ branch: 'promoted' | 'already_promoted'; clubId: string }> {
    const prepared = await this.preparePromotion(candidateId, opts.region ?? null, opts.distinctiveName ?? null);
    if (prepared.branch === 'already_promoted') {
      return { branch: 'already_promoted', clubId: prepared.clubId };
    }
    return transaction(() => this.promoteCandidateInTx(candidateId, actorId, {
      ...opts,
      externalUrl: prepared.externalUrl,
    }));
  }

  /**
   * The part of a promotion that cannot run inside a transaction: every
   * refusal a promotion would make, checked now so the caller can show it on
   * the step that asked, and the candidate's web address validated (DNS, Safe
   * Browsing, reachability), which is network I/O. The validated address is
   * handed to promoteCandidateInTx, which re-checks everything else.
   */
  async preparePromotion(
    candidateId: string,
    region: string | null,
    distinctiveName: string | null = null,
  ): Promise<
    | { branch: 'already_promoted'; clubId: string }
    | { branch: 'promotable'; externalUrl: string | null }
  > {
    const plan = planPromotion(candidateId, region, distinctiveName);
    if (plan.branch === 'already_promoted') return plan;
    let externalUrl: string | null = null;
    if (plan.candidate.external_url) {
      const validated = await validateExternalUrl(plan.candidate.external_url);
      if (validated.valid && validated.normalizedUrl) {
        externalUrl = validated.normalizedUrl;
      }
    }
    return { branch: 'promotable', externalUrl };
  }

  /**
   * The writes of a promotion, inside the caller's transaction, given the web
   * address preparePromotion validated. Re-checks every refusal, because the
   * candidate can be archived, junked or promoted between the two; a
   * concurrent or out-of-band creation of the same club converges rather than
   * failing. The onboarding wizard calls this from the transaction that
   * completes onboarding, so a club confirmed by someone who never finishes
   * is never created.
   */
  promoteCandidateInTx(
    candidateId: string,
    actorId: string,
    opts: {
      actorType: 'member' | 'admin';
      reasonText?: string | null;
      trigger?: 'stage1' | 'admin_queue';
      excludeAffiliationId?: string;
      region?: string | null;
      distinctiveName?: string | null;
      externalUrl: string | null;
    },
  ): { branch: 'promoted' | 'already_promoted'; clubId: string } {
    const plan = planPromotion(candidateId, opts.region ?? null, opts.distinctiveName ?? null);
    if (plan.branch === 'already_promoted') return plan;
    const { candidate, promotedName, promotedCountry, promotedRegion, tagNormalized, clubId } = plan;
    const externalUrl = opts.externalUrl;

    const now = new Date().toISOString();
    const tagId = `tag_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

    try {
      savepoint(() => {
        mediaTags.insertStandardTag.run(
          tagId, now, 'club_service', now, 'club_service',
          tagNormalized, tagNormalized, 'club',
        );
        clubs.insertClub.run(
          clubId, now, 'club_service', now, 'club_service',
          promotedName, candidate.description ?? '',
          capitalizeLowercaseCity(candidate.city ?? ''), promotedRegion, promotedCountry,
          null, null, null, null,
          tagId,
        );
        if (externalUrl) {
          clubContent.updateClubExternalUrl.run(externalUrl, now, now, 'club_service', clubId);
        }
        // An admin promoting a candidate is a person deciding the club is real,
        // and that decision joins the club's record. The viability rules read it
        // the way they read an established-at-import classification, so the club
        // is not demoted out from under the admin who created it, and a member
        // who later reports it inactive contradicts the record and reaches an
        // admin. A member-triggered promotion needs no marker: the affiliation
        // confirm that follows it puts a live member on the club.
        if (opts.actorType === 'admin') {
          legacyClubCandidates.setAdminPromotedAt.run(now, now, 'club_service', candidateId);
        }
        const { flagsStamped, notesStamped, eventsLinked, trace } = attachCandidateToClub(
          candidateId, clubId, now, opts.excludeAffiliationId,
        );
        appendAuditEntry({
          actionType: opts.actorType === 'admin'
            ? 'admin.club_cleanup.promote'
            : 'club.promoted_from_candidate',
          actorType: opts.actorType,
          actorMemberId: actorId,
          entityType: 'club',
          entityId: clubId,
          reasonText: opts.reasonText ?? null,
          metadata: {
            candidate_id: candidateId,
            legacy_club_key: candidate.legacy_club_key,
            tag_normalized: tagNormalized,
            classification: candidate.classification,
            trigger: opts.trigger ?? null,
            viability_flags_stamped: flagsStamped,
            insight_notes_stamped: notesStamped,
            hosted_events_linked: eventsLinked,
            ...trace,
          },
        });
      });
    } catch (err) {
      if (isConstraintViolation(err)) {
        // The deterministic id makes a concurrent promotion of the same
        // candidate collide here; the winner's row is the promotion.
        const reread = legacyClubCandidates.findById.get(candidateId) as
          | LegacyClubCandidateRow | undefined;
        if (reread?.mapped_club_id) {
          return { branch: 'already_promoted', clubId: reread.mapped_club_id };
        }
        // The clubs row exists but the candidate was never stamped (a prior
        // out-of-band creation for the same legacy key). Converge by
        // stamping instead of failing.
        const existing = clubs.findById.get(clubId) as { club_id: string } | undefined;
        if (existing) {
          legacyClubCandidates.setMappedClubId.run(clubId, now, 'club_service', candidateId);
          // Converging on an out-of-band clubs row still carries the
          // candidate's wizard flags and hosted events forward to that club.
          clubViabilitySignals.stampClubIdForCandidateFlags.all(clubId, candidateId);
          clubInsightNotes.stampClubIdForCandidateNotes.all(clubId, candidateId);
          legacyClubCandidates.linkHostedEvents.all(clubId, now, 'club_service', candidateId);
          return { branch: 'already_promoted', clubId };
        }
      }
      throw err;
    }

    return { branch: 'promoted', clubId };
  }

  // ── Club creation ───────────────────────────────────────────────────────────

  /**
   * The creation form's countries, each with the short name that opens its
   * clubs' hashtags, so the form can show the fixed part before anything is sent.
   */
  /** The words the create form's script leaves out of a club's own name. */
  readonly hashtagFillerWords = CLUB_FILLER_WORDS;

  countryOptions(selected: string): Array<{ value: string; label: string; selected: boolean; hashtagToken: string }> {
    return locationPickers(selected, '').countryOptions
      .map((option) => ({ ...option, hashtagToken: slugifyCountry(option.value) }));
  }

  /** The limit that stops this member creating any club, or null: said in place of the form, and again on submit. */
  createLimitRefusal(memberId: string): CreateLimitRefusal | null {
    // A member co-leads at most three clubs; the creator becomes the new
    // club's first co-leader, so a member already at that cap cannot create.
    if (memberAtColeadCap(memberId)) {
      return {
        branch: 'colead_cap_reached',
        message: 'You already co-lead three clubs, the most a member can lead. To create a new club, step down at one of them first.',
      };
    }
    if ((memberClubAffiliations.countCurrentByMemberId.get(memberId) as { c: number }).c >= MAX_CURRENT_CLUBS_PER_MEMBER) {
      return { branch: 'affiliation_cap', message: 'You are already in 3 clubs. Leave one before creating a new club.' };
    }
    return null;
  }

  createClub(
    actorMemberId: string,
    input: {
      name: string;
      description: string;
      city: string;
      region: string;
      country: string;
      slug: string;
      kickTimes?: KickTimesInput;
      /** Set when the creator said theirs is different from the clubs the form listed. */
      confirmNearMatches?: boolean;
      /** The ids the form listed, as `ClubMatchList.shownIds` gave them. */
      shownClubIds?: string;
      /** The listed old record the creator said is the club they are creating. */
      adoptRecordId?: string;
      /** The creator's agreement to be reachable, asked while their email is hidden. */
      contactConsent?: ContactConsent;
    },
  ): CreateClubResult {
    const consent = input.contactConsent ?? NO_CONTACT_CONSENT;
    // The typed text is cleaned before every check below, so a markup-only
    // name fails the required check, the limits count what is stored, and the
    // duplicate check compares the stored form.
    const fieldErrors: Record<string, string> = {};
    const name = cleanClubText(input.name, 'single_line', 'name', fieldErrors);
    const description = cleanClubText(input.description, 'multi_line', 'description', fieldErrors);
    const city = capitalizeLowercaseCity(cleanClubText(input.city, 'single_line', 'city', fieldErrors));
    const region = cleanClubText(input.region, 'single_line', 'region', fieldErrors) || null;
    // Stored as the picker's canonical name, the one spelling every club,
    // member and event row uses, so the club lands on the same country page and
    // in the same duplicate checks as its neighbours however it was typed.
    const submittedCountry = input.country.trim();
    const country = canonicalCountryName(submittedCountry) ?? '';

    // A field already refused for unreadable text keeps that message.
    if (!fieldErrors.name) {
      if (!name) fieldErrors.name = 'Club name is required.';
      else if (name.length > 150) fieldErrors.name = 'Club name must be 150 characters or fewer.';
    }
    if (!fieldErrors.description && description.length > CLUB_DESCRIPTION_MAX_LEN) {
      fieldErrors.description = CLUB_DESCRIPTION_TOO_LONG_MESSAGE;
    }
    if (!fieldErrors.city && !city) fieldErrors.city = 'City is required.';
    if (city.length > PLACE_NAME_MAX) fieldErrors.city = CITY_TOO_LONG_MESSAGE;
    if (region !== null && region.length > PLACE_NAME_MAX) fieldErrors.region = REGION_TOO_LONG_MESSAGE;
    if (!submittedCountry) fieldErrors.country = 'Country is required.';
    else if (!country) fieldErrors.country = COUNTRY_CHOICE_MESSAGE;

    // The country page groups clubs by state or province only when every club
    // in that country has one, so a single region-less club flattens the whole
    // country into one long list.
    const regionResolution = resolveClubRegion(country, region);
    if (!fieldErrors.region) {
      if (regionResolution.status === 'missing') {
        fieldErrors.region = CLUB_REGION_REQUIRED_MESSAGE;
      } else if (regionResolution.status === 'unrecognized') {
        fieldErrors.region = CLUB_REGION_NAME_MESSAGE;
      }
    }
    const storedRegion = regionResolution.status === 'ok' ? regionResolution.region : null;

    const kick = readKickTimes(input.kickTimes ?? NO_KICK_TIMES, fieldErrors);

    // A typed hashtag folds by the one rule, like the default made from the city and name,
    // and every check below judges the folded form. The field already shows
    // `#club_` and the country, which the creator cannot vary, so a whole hashtag
    // pasted into it loses that prefix rather than storing it twice; the fold
    // notice below compares against the raw value, so the creator sees the
    // removal before anything is saved.
    const countryToken = slugifyCountry(country);
    const rawSlug = input.slug.trim();
    const typedSlug = stripStandardPrefix(rawSlug, 'club', countryToken);
    // A typed hashtag is judged by the shared slug rules (letters with no a to z
    // form are refused, then the length bounds); one made by default by the
    // checks below.
    const typedCheck = typedSlug ? checkTypedSlug(typedSlug, 'club', countryToken) : null;
    const defaultSlug = hasUnconvertibleLetters(city) ? '' : defaultClubSlug(name, country, city);
    const slug = typedCheck ? (typedCheck.ok ? typedCheck.slug : '') : defaultSlug;
    if (typedCheck && !typedCheck.ok) {
      fieldErrors.slug = typedCheck.message;
    } else if (!slug && typedSlug) {
      fieldErrors.slug = 'The hashtag may only contain lowercase letters, digits and underscores.';
    } else if (!slug) {
      fieldErrors.slug = 'We could not make a hashtag from the city name. Please enter one.';
    } else if (slug.length < 2) {
      fieldErrors.slug = 'The hashtag needs at least 2 characters after #club_.';
    } else if (!/^[a-z0-9_]+$/.test(slug)) {
      // Checked before the start-and-end rule, which would otherwise answer a
      // hyphen or a space with a message about the first and last characters.
      fieldErrors.slug = 'The hashtag may only contain lowercase letters, digits and underscores.';
    } else if (!/^[a-z0-9][a-z0-9_]*[a-z0-9]$/.test(slug)) {
      fieldErrors.slug = 'The hashtag must start and end with a letter or digit.';
    } else if (/__/.test(slug)) {
      fieldErrors.slug = 'The hashtag cannot contain two underscores in a row.';
    }

    if (!consent.email && !contactEmailShown(actorMemberId)) fieldErrors.show_email = CONTACT_CONSENT_REFUSAL.createClub;

    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Please fix the errors below.', { fieldErrors });
    }

    const clubKey = `club_${countryToken}_${slug}`;
    const tagNormalized = `#${clubKey}`;
    if (tagNormalized.length > 100) {
      throw new ValidationError('Please fix the errors below.', {
        fieldErrors: { slug: 'The hashtag is too long. Including #club_, it must be 100 characters or fewer.' },
      });
    }

    // A repeated submit finds the club its first submit made: every field the
    // form carries as stored, led by this actor, and created by them. It
    // reports that club rather than the exact-name or co-lead-cap refusal the
    // first submit's club now triggers. A submission that changed any field is
    // not a repeat, so it meets that refusal instead of a success it did not get.
    const sameClub = clubs.findByNameAndCountry.get(name, country) as
      | {
          club_id: string; name: string; country: string; club_key: string;
          description: string | null; city: string; region: string | null;
        } & StoredKickTimes
      | undefined;
    if (
      sameClub
      && comparableClubText(sameClub.name, 'single_line') === name
      && sameClub.country === country
      && comparableClubText(sameClub.description, 'multi_line') === description
      && comparableClubText(sameClub.city, 'single_line') === city
      && sameClub.region === storedRegion
      && KICK_FIELDS.every((field) => sameClub[field] === kick[field])
      && sameClub.club_key === clubKey
      && clubLeaders.memberInClubLeadership.get(sameClub.club_id, actorMemberId)
      && findOwnLatestAudit(actorMemberId, 'club.created', 'club', sameClub.club_id)
    ) {
      return { branch: 'own_repeat', clubKey: sameClub.club_key };
    }

    const limit = this.createLimitRefusal(actorMemberId);
    if (limit) return limit;
    const currentCount = (memberClubAffiliations.countCurrentByMemberId.get(actorMemberId) as { c: number }).c;

    const duplicates = findPossibleDuplicates({ name, city, region: storedRegion, country });
    const listedWithName = duplicates.find((d) => d.strength === 'certain' && d.clubHref !== null);
    if (listedWithName?.clubHref) {
      return {
        branch: 'name_taken',
        message: nameTakenMessage(listedWithName, true),
        existingClubName: listedWithName.name,
        existingClubHref: listedWithName.clubHref,
      };
    }
    // Only a record the check just listed can be taken over, so a crafted id
    // reaches no other record. Saying one record is this club also answers for
    // the rest of the list.
    const adopted = duplicates.find((d) => d.kind === 'old_record' && d.id === input.adoptRecordId);
    const recordWithName = duplicates.find((d) => d.strength === 'certain');
    if (recordWithName && !adopted) {
      // Another record in the same city is not what took the name, but it may
      // still be the creator's club, so the whole list is offered.
      return {
        branch: 'record_name_taken',
        message: nameTakenMessage(recordWithName, false),
        matches: shapeClubMatches(duplicates, { offersDifferent: false }),
      };
    }
    const matches = shapeClubMatches(duplicates, { offersDifferent: !recordWithName, pickedRecordId: adopted?.id });
    // An answer covers only the clubs it was given about. When another has been
    // listed since, the whole list is put to the creator again.
    const saidDifferent = input.confirmNearMatches === true && allWereShown(duplicates, input.shownClubIds);
    if (matches.hasItems && !adopted && !saidDifferent) {
      return {
        branch: 'matches_found',
        message: `There is already a club recorded in ${city}. Check whether one of these is yours.`,
        matches,
      };
    }

    const existingTag = mediaTags.findTagByNormalized.get(tagNormalized) as { id: string } | undefined;
    if (existingTag) {
      return { branch: 'tag_conflict', tagNormalized, matches };
    }

    // Last before creating: every refusal and the duplicate question have had
    // their say, so the creator is never asked to confirm a hashtag the next
    // submit would refuse. Capitals alone are lowered silently, as they always were.
    if (typedSlug && slug !== rawSlug.toLowerCase()) {
      return { branch: 'slug_folded', slug, tagNormalized, matches };
    }

    const now = new Date().toISOString();
    const tagId = `tag_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const clubId = `club_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const clubLeaderId = `cl_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const affiliationId = `mca_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const isPrimary = currentCount === 0 ? 1 : 0;
    const acknowledged = duplicates.filter((d) => d !== adopted && allWereShown([d], input.shownClubIds));

    try {
      transaction(() => {
        mediaTags.insertStandardTag.run(
          tagId, now, 'club_service', now, 'club_service',
          tagNormalized, tagNormalized, 'club',
        );
        clubs.insertClub.run(
          clubId, now, 'club_service', now, 'club_service',
          name, description, city, storedRegion, country,
          kick.kick_days, kick.kick_time, kick.kick_place, kick.time_zone,
          tagId,
        );
        if (!agreeToContactInTx(actorMemberId, consent)) {
          throw new ValidationError('Please fix the errors below.', { fieldErrors: { show_email: CONTACT_CONSENT_REFUSAL.createClub } });
        }
        clubLeaders.insertClubLeader.run(
          clubLeaderId, now, 'club_service', now, 'club_service',
          clubId, actorMemberId, 'co-leader', now,
        );
        memberClubAffiliations.insertAffiliation.run(
          affiliationId, now, 'club_service', now, 'club_service',
          actorMemberId, clubId, isPrimary, 'member_self_service',
        );
        const attached = adopted ? attachCandidateToClub(adopted.id, clubId, now) : null;
        appendAuditEntry({
          actionType: 'club.created',
          actorType: 'member',
          actorMemberId,
          entityType: 'club',
          entityId: clubId,
          metadata: {
            club_name: name,
            tag_normalized: tagNormalized,
            city,
            country,
            // What the creator was shown and created beside, so an administrator
            // can check the collision.
            near_matches_acknowledged: acknowledged.length > 0 ? acknowledged.map((d) => d.name) : null,
            adopted_candidate_id: adopted?.id ?? null,
            ...attached?.trace,
          },
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        const recheck = mediaTags.findTagByNormalized.get(tagNormalized) as { id: string } | undefined;
        if (recheck) {
          return { branch: 'tag_conflict', tagNormalized, matches };
        }
      }
      throw err;
    }

    return { branch: 'created', clubId, clubKey };
  }

  // ── Self-service club management ────────────────────────────────────────────

  joinClub(
    actorMemberId: string,
    clubId: string,
  ): {
    branch: 'joined_primary' | 'joined_secondary' | 'already_member' | 'no_leader' | 'cap_reached' | 'club_not_found';
    affiliationId: string | null;
  } {
    const club = clubs.findById.get(clubId) as { club_id: string; name: string; status: string } | undefined;
    if (!club || club.status === 'archived') {
      return { branch: 'club_not_found', affiliationId: null };
    }

    const existing = memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, clubId) as
      | { id: string; is_primary: number } | undefined;
    if (existing) {
      // This member's own join is the one standing: their repeat reports that
      // join, in the slot the affiliation now holds, and writes nothing. An
      // affiliation that came some other way (onboarding, a claim) is already
      // held, which the page says without claiming a join.
      const ownJoin = findStandingOwnAct(
        actorMemberId, 'club.member_joined', 'club.member_left', 'member_club_affiliation', existing.id,
      );
      if (ownJoin) {
        return {
          branch: existing.is_primary === 1 ? 'joined_primary' : 'joined_secondary',
          affiliationId: existing.id,
        };
      }
      return { branch: 'already_member', affiliationId: null };
    }

    let joined: JoinWriteResult = { affiliationId: null, isPrimary: 0, refusal: 'cap_reached' };
    transaction(() => {
      joined = this.joinWriteInTx(actorMemberId, club, new Date().toISOString());
    });
    const { affiliationId, isPrimary } = joined;

    if (!affiliationId) {
      return { branch: joined.refusal ?? 'cap_reached', affiliationId: null };
    }

    this.enqueueJoinEmails(actorMemberId, club, affiliationId);

    return {
      branch: isPrimary ? 'joined_primary' : 'joined_secondary',
      affiliationId,
    };
  }

  /**
   * The writes of a member's own join, inside the caller's transaction, so a
   * volunteer who is not yet a member joins and co-leads in one commit. Writes
   * nothing, and names the refusal, when a member without Tier 1 benefits joins
   * a club with no current co-leader, or at the current-club cap. The
   * caller has already refused an archived club and handled an affiliation the
   * member already holds.
   *
   * The leaderless refusal exists because a first join grants a Tier 0 member
   * an Active Player period, and with it Tier 1 benefits such as media upload.
   * The co-leaders' join email, asking them to report a name they do not
   * recognise, is the human check on that grant; a club with no co-leader has
   * nobody to make it.
   */
  private joinWriteInTx(
    actorMemberId: string,
    club: { club_id: string; name: string; status: string },
    now: string,
  ): JoinWriteResult {
    const clubId = club.club_id;
    if (!actorHasTier1Benefits(actorMemberId)
      && (clubLeaders.countByClubId.get(clubId) as { c: number }).c === 0) {
      return { affiliationId: null, isPrimary: 0, refusal: 'no_leader' };
    }
    const currentCount = (memberClubAffiliations.countCurrentByMemberId.get(actorMemberId) as { c: number }).c;
    if (currentCount >= MAX_CURRENT_CLUBS_PER_MEMBER) {
      return { affiliationId: null, isPrimary: 0, refusal: 'cap_reached' };
    }
    const isPrimary = currentCount === 0 ? 1 : 0;
    let affiliationId: string | null = `mca_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    try {
      memberClubAffiliations.insertAffiliation.run(
        affiliationId, now, 'club_service', now, 'club_service',
        actorMemberId, clubId, isPrimary, 'member_self_service',
      );
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Rejoin after a leave: UNIQUE(member_id, club_id) keeps one row per
      // pair for life, so the violation here means a deactivated row exists
      // (a CURRENT row was already handled by the already_member branch).
      // Reactivate it; reporting this as cap_reached would wrongly tell a
      // zero-club member they are at the club cap.
      const revived = memberClubAffiliations.reactivate.run(
        isPrimary, now, 'club_service', actorMemberId, clubId,
      );
      if (revived.changes === 1) {
        const row = memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, clubId) as
          | { id: string } | undefined;
        affiliationId = row?.id ?? null;
      } else {
        affiliationId = null;
      }
    }

    if (affiliationId) {
      appendAuditEntry({
        actionType: 'club.member_joined',
        actorType: 'member',
        actorMemberId,
        entityType: 'member_club_affiliation',
        entityId: affiliationId,
        metadata: { club_id: clubId, club_name: club.name, is_primary: isPrimary },
      });

      // Revival: a new current member returns an inactive club to
      // 'active' (demote is reversible by interest). Archived clubs are
      // not joinable at all (guarded above), and archiving is final, so
      // revival-by-join applies to inactive only.
      if (club.status === 'inactive') {
        clubs.updateStatus.run('active', now, 'club_service', clubId);
        appendAuditEntry({
          actionType:    'club.revived_by_affiliation',
          actorType:     'member',
          actorMemberId,
          entityType:    'club',
          entityId:      clubId,
          metadata:      { prior_status: 'inactive', affiliation_id: affiliationId },
        });
      }

      // The one-time club-join Active Player grant co-commits with the
      // self-join affiliation in this same transaction.
      applyActivePlayerClubJoinInTx({ type: 'member', id: actorMemberId }, actorMemberId,affiliationId);
    }
    return { affiliationId, isPrimary, refusal: affiliationId ? null : 'cap_reached' };
  }

  /** Join notifications to the member and the club's co-leaders, after the join commits. */
  private enqueueJoinEmails(
    actorMemberId: string,
    club: { club_id: string; name: string },
    affiliationId: string,
  ): void {
    const current = memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, club.club_id) as
      | { id: string; version: number } | undefined;
    enqueueClubMembershipEmails({
      kind: 'join',
      memberId: actorMemberId,
      clubId: club.club_id,
      clubName: club.name,
      notificationKey: `${affiliationId}:v${current?.version ?? 1}`,
    });
  }

  leaveClub(
    actorMemberId: string,
    clubId: string,
    opts: { confirmed?: boolean } = {},
  ):
    | { branch: 'left' }
    | { branch: 'own_repeat' }
    | { branch: 'not_member' }
    | { branch: 'needs_confirmation'; clubName: string; isSoleCoLeader: boolean } {
    const existing = memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, clubId) as
      | { id: string; is_primary: number; version: number } | undefined;
    if (!existing) {
      // A left affiliation keeps its row, so a repeated leave is traced to the
      // member's own departure from it; anything else is simply not a member.
      const former = memberClubAffiliations.findAnyByMemberAndClub.get(actorMemberId, clubId) as
        | { id: string } | undefined;
      if (former && findOwnLatestAudit(actorMemberId, 'club.member_left', 'member_club_affiliation', former.id)) {
        return { branch: 'own_repeat' };
      }
      return { branch: 'not_member' };
    }

    // A co-leader who leaves also vacates leadership; the last co-leader out
    // leaves the club leaderless, a tolerated state (no sole-leader block).
    const leadership = clubLeaders.memberInClubLeadership.get(clubId, actorMemberId) as
      | { id: string; role: 'co-leader' } | undefined;

    // Leaving takes effect at once and takes any leadership with it. Rejoining
    // is possible, but not guaranteed on the same terms: the co-leader role is
    // not restored with the affiliation and the club may fill its five slots
    // first. Too consequential for a single mis-click, so every leave is
    // confirmed, and the only co-leader is told the stronger consequence, that
    // the club has no member-visible contact until someone steps up. Leaving is
    // still allowed either way; a leaderless club is tolerated.
    if (!opts.confirmed) {
      const coLeaderCount = leadership
        ? (clubLeaders.countByClubId.get(clubId) as { c: number }).c
        : 0;
      const clubRow = clubs.findById.get(clubId) as { club_id: string; name: string } | undefined;
      return {
        branch: 'needs_confirmation',
        clubName: clubRow?.name ?? 'your club',
        isSoleCoLeader: leadership != null && coLeaderCount === 1,
      };
    }

    const now = new Date().toISOString();

    transaction(() => {
      memberClubAffiliations.deactivate.run(now, 'club_service', actorMemberId, clubId);

      if (leadership) {
        clubLeaders.removeByMemberAndClub.run(actorMemberId, clubId);
      }

      // The imported rows naming this member at the club are retired with the
      // live one. The club roster reads them, so leaving any behind would keep
      // the member on the roster of a club they have just left. 'former_only'
      // keeps the historical fact that they were once in it.
      const legacyRetired = retireRosterRowsInTx(clubId, actorMemberId, now, 'club_service');

      // Leaving clears the departing row's flag. A member holding any current
      // club holds exactly one primary, so when the primary was the club left,
      // the surviving club joined earliest becomes primary; the member can
      // change it with Make Primary. A primary the member still holds is
      // never moved.
      const promoted = promotePrimarySuccessorInTx(actorMemberId, now, 'club_service');

      appendAuditEntry({
        actionType: 'club.member_left',
        actorType: 'member',
        actorMemberId,
        entityType: 'member_club_affiliation',
        entityId: existing.id,
        metadata: {
          club_id: clubId,
          was_primary: existing.is_primary,
          had_leadership: leadership?.role ?? null,
          promoted_primary_club_id: promoted,
          legacy_affiliations_retired: legacyRetired.length,
          ...(legacyRetired.length > 0 ? { legacy_rows_retired: legacyRetired } : {}),
        },
      });
    });

    // Leaders are re-read AFTER the transaction, so a leaving co-leader is
    // already off the leadership list and receives only the member email.
    const clubRow = clubs.findById.get(clubId) as { club_id: string; name: string } | undefined;
    enqueueClubMembershipEmails({
      kind: 'leave',
      memberId: actorMemberId,
      clubId,
      clubName: clubRow?.name ?? 'your club',
      notificationKey: `${existing.id}:v${existing.version + 1}`,
    });

    return { branch: 'left' };
  }

  /**
   * A member's report, from the club's own page, that the club is no longer
   * active. Open to a member with Tier 1 benefits who is not one of its
   * co-leaders (a co-leader makes the club inactive directly), on an active
   * club only: an inactive club already says so on its page.
   *
   * A report never changes the club. It reaches an administrator through the
   * cleanup queue, and only when the club's own record leaves room for doubt;
   * it is never read by the rules that make clubs inactive in bulk. Where the
   * club has shown a sign of life from anyone else within the last year, the
   * member is shown that first and asked to confirm, and a confirmed report is
   * kept but held until the activity ages out.
   *
   * One report per member per club: reporting again refiles it with the new
   * note. A resubmission carrying the note already on file is the same report
   * submitted twice, answered as the first one was without spending a
   * rate-limit slot.
   */
  reportClubInactive(
    actorMemberId: string,
    clubId: string,
    opts: { note?: string | null; confirmed?: boolean } = {},
  ):
    | { branch: 'reported' }
    | { branch: 'own_repeat' }
    | { branch: 'not_offered' }
    | { branch: 'needs_confirmation'; clubName: string } {
    const club = clubs.findById.get(clubId) as { club_id: string; name: string; status: string } | undefined;
    if (!club || club.status !== 'active') {
      throw new NotFoundError('Club not found.');
    }
    if (!actorHasTier1Benefits(actorMemberId)) {
      throw new ForbiddenError('Reporting a club is a Tier 1 benefit.');
    }
    // A co-leader makes the club inactive directly, so their page offers no
    // report. One can still arrive from a page loaded before they became a
    // co-leader; it files nothing and returns them to the club page, which
    // now shows them the co-leader's controls.
    if (clubLeaders.memberInClubLeadership.get(clubId, actorMemberId)) {
      return { branch: 'not_offered' };
    }
    const note = cleanReportNote(opts.note);

    const existing = clubMemberReports.findByClubAndMember.get(clubId, actorMemberId) as
      | { id: string; status: string; note_text: string | null } | undefined;
    if (existing?.status === 'standing' && existing.note_text === note) {
      return { branch: 'own_repeat' };
    }

    if (!opts.confirmed) {
      const sign = clubMemberReports.latestOtherSignForClub.get(clubId, actorMemberId) as
        { latest_sign_at: string };
      if (sign.latest_sign_at >= clubReportRecentCutoff()) {
        return { branch: 'needs_confirmation', clubName: club.name };
      }
    }

    const max = readIntConfig('club_report_rate_limit_per_hour', 10);
    const rl = rateLimitHit(`club-report:${actorMemberId}`, max, 60);
    if (!rl.allowed) {
      throw new RateLimitedError(
        `Too many reports. Try again in ${waitInMinutes(rl.retryAfterSeconds)}.`,
        rl.retryAfterSeconds,
      );
    }

    // No audit row: the report table is the record of the member's act, and
    // an audit row on the club would read as the member acting on the club,
    // which the quiet-club rule counts as a sign of life.
    transaction(() => {
      const now = new Date().toISOString();
      if (existing) {
        clubMemberReports.refileReport.run(now, note, now, actorMemberId, existing.id);
      } else {
        clubMemberReports.insertReport.run(
          `cmr_${randomUUID().replace(/-/g, '').slice(0, 24)}`, now, actorMemberId, now, actorMemberId,
          clubId, actorMemberId, now, note,
        );
      }
    });
    return { branch: 'reported' };
  }

  /**
   * Withdraw the member's standing report on a club. A withdrawal already made
   * is the member's own repeat; with no report standing and none withdrawn,
   * there is nothing to take back.
   */
  withdrawClubReport(
    actorMemberId: string,
    clubId: string,
  ): { branch: 'withdrawn' } | { branch: 'own_repeat' } | { branch: 'not_reported' } {
    const existing = clubMemberReports.findByClubAndMember.get(clubId, actorMemberId) as
      | { id: string; status: string } | undefined;
    if (!existing) return { branch: 'not_reported' };
    if (existing.status === 'withdrawn') return { branch: 'own_repeat' };
    if (existing.status !== 'standing') return { branch: 'not_reported' };
    const now = new Date().toISOString();
    clubMemberReports.withdrawReport.run(now, actorMemberId, existing.id);
    return { branch: 'withdrawn' };
  }

  /**
   * Make the named club the member's primary. The form names its target, so a
   * second submit asks for the state the first one made: a target that is
   * already primary changes nothing, and reports the member's own earlier change
   * when there was one.
   */
  makePrimaryAffiliation(
    actorMemberId: string,
    targetClubKey: string,
  ): {
    branch: 'made_primary' | 'own_repeat' | 'already_held' | 'not_member' | 'not_enough_clubs';
  } {
    const current = memberClubAffiliations.listCurrentWithClubName.all(actorMemberId) as
      Array<{ id: string; club_id: string; club_key: string; club_name: string; is_primary: number }>;
    if (current.length < 2) {
      return { branch: 'not_enough_clubs' };
    }

    const incoming = current.find((c) => c.club_key === targetClubKey);
    if (!incoming) {
      return { branch: 'not_member' };
    }
    if (incoming.is_primary) {
      const own = findOwnLatestAudit(actorMemberId, 'club.primary_swapped', 'member', actorMemberId);
      const ownTarget = own
        ? (JSON.parse(own.metadata_json) as { new_primary_club_id?: string }).new_primary_club_id
        : undefined;
      return { branch: ownTarget === incoming.club_id ? 'own_repeat' : 'already_held' };
    }

    const now = new Date().toISOString();
    transaction(() => {
      // Clear before setting: the one-primary index is checked per row, so
      // promoting the incoming club while the outgoing one still holds the
      // flag trips it. Both statements are in this transaction, so the gap
      // with no primary never exists outside it.
      memberClubAffiliations.clearPrimary.run(now, 'club_service', actorMemberId);
      memberClubAffiliations.setPrimary.run(now, 'club_service', actorMemberId, incoming.club_id);

      appendAuditEntry({
        actionType: 'club.primary_swapped',
        actorType: 'member',
        actorMemberId,
        entityType: 'member',
        entityId: actorMemberId,
        metadata: {
          old_primary_club_id: current.find((c) => c.is_primary)?.club_id ?? null,
          new_primary_club_id: incoming.club_id,
        },
      });
    });

    return { branch: 'made_primary' };
  }

  /**
   * A co-leader's save of their own club's details, reported as one of the
   * endings a repeated submit can have. A save that changes nothing is
   * usually the co-leader's own save submitted twice: when the club's latest
   * content write is theirs it repeats the first success; otherwise the
   * details already read as submitted and it says nothing needed updating.
   */
  async editClubContentAsLeader(
    clubId: string,
    input: ClubContentInput,
    memberId: string,
    opts: DifferentAnswer = {},
  ): Promise<'advance' | 'own_repeat' | 'already_held'> {
    const changed = await this.editClubContent(clubId, input, { kind: 'leader', memberId }, opts);
    if (changed.length > 0) return 'advance';
    const latest = auditEntries.findLatestForEntity.get(
      'club', clubId, 'club.content_edited', 'club.content_corrected',
    ) as { actor_member_id: string | null } | undefined;
    return latest?.actor_member_id === memberId ? 'own_repeat' : 'already_held';
  }

  /** Refuse, with the reason, a save by a member who does not co-lead the club. */
  assertMayEditContent(clubId: string, memberId: string): void {
    if (!clubLeaders.memberInClubLeadership.get(clubId, memberId)) throw new ForbiddenError(CLUB_EDIT_REFUSAL);
  }

  // The row an edit is judged against, and a co-leader's right to edit it. Both
  // are read again when the write happens, since either can change meanwhile.
  private contentRowForEdit(clubId: string, actor: ClubWriteActor): ClubContentRow {
    const row = clubContent.findClubContentForEdit.get(clubId) as ClubContentRow | undefined;
    if (!row) throw new NotFoundError('Club not found.');
    if (actor.kind === 'leader') this.assertMayEditContent(clubId, actor.memberId);
    return row;
  }

  /**
   * A club's own information is written here, whoever writes it.
   *
   * A club leader or co-leader (an authoritative editor) edits their own club
   * directly, with no approval gate. An administrator corrects a club its
   * leaders cannot or will not put right. The act is the same
   * act, so it is one implementation with the actor made explicit: the field
   * rules, the region resolution and the per-country duplicate-name block
   * cannot drift apart between the two doors onto it.
   *
   * A field the submission omits is left alone, so a partial form never blanks
   * the rest of the row. A changed website passes URL verification before
   * touching the live row; a failed verification changes nothing and surfaces
   * the validator's error. A website nobody changed never stops a save: one
   * already shown is not checked, and a hidden one is checked again and shown
   * if it passes.
   *
   * That check waits on the network, so the rules run twice: on the row as
   * first read, which refuses bad input before anything is fetched and finds
   * the fields the submission moves; then inside the write, on the row as it
   * reads by then, with those fields alone. What someone else saved meanwhile
   * is kept, and each recorded "before" is the value really replaced.
   *
   * The actors differ in these ways. The leadership check binds a co-leader
   * alone. Only an administrator's write reaches the country, because a club
   * does not move between countries and only a correction of a mistake does.
   * An administrator's write records any reason given and says 'admin' in the
   * ledger under its own action type; both record each changed field before
   * and after. And an administrator's write tells the club's co-leaders what
   * changed, because a correction is a past event on a record they are
   * responsible for. A submission that would move nothing writes nothing and
   * comes back empty for either actor.
   *
   * With `preview` set every rule runs and nothing is written, which is what
   * lets an administrator's confirmation screen show the same before and after
   * the commit will record.
   *
   * Returns the fields the write moved, in the order the form presents them.
   */
  async editClubContent(
    clubId: string,
    input: ClubContentInput,
    actor: ClubWriteActor,
    opts: { preview?: boolean } & DifferentAnswer = {},
  ): Promise<ClubFieldChange[]> {
    const club = this.contentRowForEdit(clubId, actor);
    const submitted = this.applyContentRules(club, input, actor, opts);
    const website = await this.decideWebsite(club, input.externalUrl);

    // A submission that changes nothing writes nothing and comes back empty.
    // For a co-leader that is usually their own save submitted twice, which
    // `editClubContentAsLeader` reports; for an administrator it is a preview
    // that found nothing to correct, and the surface says so.
    const wanted = [...submitted.changed, ...websiteChanges(club, website)];
    if (opts.preview || wanted.length === 0) return wanted;

    const moved = movedInput(input, submitted.changed);
    const actorMemberId = actor.memberId;
    const now = new Date().toISOString();
    return transaction((): ClubFieldChange[] => {
      // The website check above can take a while, and the role can go meanwhile.
      if (actor.kind === 'administrator') assertAdministrator(actorMemberId);
      const current = this.contentRowForEdit(clubId, actor);
      const { values, changed: fieldsChanged } = this.applyContentRules(current, moved, actor, opts);
      const websiteChanged = websiteChanges(current, website);
      const changed = [...fieldsChanged, ...websiteChanged];
      if (changed.length === 0) return changed;

      clubContent.updateClubProfile.run(
        values.name, values.description ?? '', values.city, values.region, values.country,
        values.kick_days, values.kick_time, values.kick_place, values.time_zone,
        now,
        actorMemberId,
        clubId,
      );
      if (website.act !== 'leave' && websiteChanged.length > 0) {
        clubContent.updateClubExternalUrl.run(
          website.url, website.url ? now : null, now, actorMemberId, clubId,
        );
      }
      // Either actor records each changed field's value before and after. A
      // club is a shared record its co-leaders all edit, and the ledger is how
      // a value one of them overwrote is recovered. An administrator's
      // correction adds any reason given.
      const changes = Object.fromEntries(
        changed.map((c) => [c.field, { before: c.before, after: c.after }]),
      );
      const auditId = appendAuditEntry(actor.kind === 'administrator'
        ? {
          actionType:    'club.content_corrected',
          actorType:     'admin',
          actorMemberId,
          entityType:    'club',
          entityId:      clubId,
          reasonText:    actor.reason,
          metadata:      { changes },
        }
        : {
          actionType:    'club.content_edited',
          actorType:     'member',
          actorMemberId,
          entityType:    'club',
          entityId:      clubId,
          reasonText:    null,
          metadata:      { changes },
        });
      // A correction is a past event on a record the co-leaders are
      // responsible for, which is what the notification rule sends by mail;
      // the dashboard carries obligations the platform is waiting on, and this
      // is not one.
      if (actor.kind === 'administrator') {
        this.notifyLeadersOfCorrection(
          clubId,
          current.name,
          describeClubChanges(changed),
          actor.reason,
          auditId,
        );
      }
      return changed;
    });
  }

  // What this save does with the website, checking the address where it must.
  private async decideWebsite(club: ClubContentRow, submitted: string | undefined): Promise<ClubWebsiteDecision> {
    if (submitted === undefined) return { act: 'leave' };
    const typed = submitted.trim();
    if (typed === '') return { act: 'enter', url: null };
    if (club.external_url !== null && sameWebsite(typed, club.external_url)) {
      if (!clubWebsiteHidden(club)) return { act: 'leave' };
      const recheck = await validateExternalUrl(club.external_url);
      return recheck.valid ? { act: 'show', url: club.external_url } : { act: 'leave' };
    }
    const validated = await validateExternalUrl(typed);
    if (!validated.valid) {
      throw new ValidationError('Please fix the errors below.', {
        fieldErrors: { external_url: validated.error ?? 'That URL did not pass verification.' },
      });
    }
    return { act: 'enter', url: validated.normalizedUrl };
  }

  // Every field rule but the website's, judged against the row given. Refuses a
  // submission that breaks one; otherwise says what to store and what moved.
  private applyContentRules(
    club: ClubContentRow,
    input: ClubContentInput,
    actor: ClubWriteActor,
    opts: DifferentAnswer,
  ): ClubContentEdit {
    const fieldErrors: Record<string, string> = {};

    // The typed text is cleaned before every check below, as on creation. A
    // field already refused for unreadable text keeps that message.
    const cleanedName = input.name === undefined
      ? undefined : cleanClubText(input.name, 'single_line', 'name', fieldErrors);
    if (cleanedName !== undefined && !fieldErrors.name) {
      if (!cleanedName) fieldErrors.name = 'Club name is required.';
      else if (cleanedName.length > 150) fieldErrors.name = 'Club name must be 150 characters or fewer.';
    }
    // Cleaning also collapses line endings, because a browser sends a
    // textarea's line breaks as CRLF whatever value it was given while the
    // column holds LF. Without that a multi-line description posted back with
    // no edit never equals what is stored: the confirmation reports a change
    // nobody made, committing it writes an audit row claiming a change no
    // reader can see, and the "nothing to update" refusal cannot fire.
    const cleanedDescription = input.description === undefined
      ? undefined : cleanClubText(input.description, 'multi_line', 'description', fieldErrors);
    if (
      cleanedDescription !== undefined && !fieldErrors.description
      && cleanedDescription.length > CLUB_DESCRIPTION_MAX_LEN
    ) {
      fieldErrors.description = CLUB_DESCRIPTION_TOO_LONG_MESSAGE;
    }
    const cleanedCity = input.city === undefined
      ? undefined : cleanClubText(input.city, 'single_line', 'city', fieldErrors);
    if (cleanedCity !== undefined && !fieldErrors.city && !cleanedCity) fieldErrors.city = 'City is required.';

    // A field whose cleaned value matches the stored value read the same way
    // keeps the stored value, so resubmitting an older value stored before
    // cleaning existed is neither reported nor recorded as a change.
    const keepIfSame = (
      submitted: string | undefined, stored: string | null, shape: 'single_line' | 'multi_line',
    ): string | null | undefined =>
      submitted !== undefined && comparableClubText(stored, shape) === submitted ? stored : submitted;
    const name = keepIfSame(cleanedName, club.name, 'single_line') as string | undefined;
    const description = keepIfSame(cleanedDescription, club.description, 'multi_line');
    const city = keepIfSame(
      cleanedCity === undefined ? undefined : capitalizeLowercaseCity(cleanedCity), club.city, 'single_line',
    ) as string | undefined;
    if (city !== undefined && city !== club.city && city.length > PLACE_NAME_MAX) fieldErrors.city = CITY_TOO_LONG_MESSAGE;
    // A club does not move between countries, so its leaders cannot change the
    // country: it is set when the club is created. Only an administrator's
    // correction of a mistaken country reaches it, held to the country rule
    // every club and member write obeys: a changed country must be one the
    // picker offers and is stored as its canonical name, while the value
    // already on the row passes untouched, so correcting another field is never
    // blocked over a country nobody changed.
    let country: string | undefined;
    const submittedCountry = actor.kind === 'administrator' ? input.country?.trim() : undefined;
    if (submittedCountry !== undefined) {
      if (!submittedCountry) {
        fieldErrors.country = 'Country is required.';
      } else if (submittedCountry === club.country) {
        country = club.country;
      } else {
        const canonical = canonicalCountryName(submittedCountry);
        if (canonical) country = canonical;
        else fieldErrors.country = COUNTRY_CHOICE_MESSAGE;
      }
    }

    // Region is resolved against whichever country the row will carry once
    // this edit lands, because changing the country changes whether a region
    // is required at all and which names are recognised.
    const effectiveCountry = country ?? club.country;
    let storedRegion: string | null | undefined;
    if (input.region !== undefined || country !== undefined) {
      const submittedRegion = input.region !== undefined
        ? cleanClubText(input.region, 'single_line', 'region', fieldErrors) || null
        : club.region;
      if (submittedRegion !== null && submittedRegion.length > PLACE_NAME_MAX
        && submittedRegion !== comparableClubText(club.region, 'single_line')) {
        fieldErrors.region = REGION_TOO_LONG_MESSAGE;
      }
      const regionResolution = resolveClubRegion(effectiveCountry, submittedRegion);
      if (fieldErrors.region) {
        // Unreadable or too long, already refused; no region is resolved from it.
      } else if (regionResolution.status === 'missing') {
        fieldErrors.region = CLUB_REGION_REQUIRED_MESSAGE;
      } else if (regionResolution.status === 'unrecognized') {
        fieldErrors.region = CLUB_REGION_NAME_MESSAGE;
      } else {
        storedRegion = regionResolution.region;
      }
    }

    const kick: StoredKickTimes = input.kickTimes ? readKickTimes(input.kickTimes, fieldErrors) : club;

    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Please fix the errors below.', { fieldErrors });
    }

    // A change of name or place obeys the same duplicate rule creation does. The
    // club's own row is not a collision with itself, which is what lets a leader
    // recase their name. A listed club holding the name is refused. Anything else
    // the rule finds waits for the co-leader's word that theirs is different; an
    // administrator reads those matches on the confirmation page instead. An old
    // record has no page to send the editor to, so its name asks, never refuses.
    const proposed = {
      name: name ?? club.name,
      city: city ?? club.city,
      region: storedRegion !== undefined ? storedRegion : club.region,
      country: effectiveCountry,
    };
    if (!sameClubIdentity(proposed, club)) {
      const matches = findPossibleDuplicates({ ...proposed, excludeClubId: club.id });
      const taken = matches.filter((m) => m.kind === 'club' && m.strength === 'certain');
      if (taken[0]) {
        throw new PossibleDuplicateError(nameTakenMessage(taken[0], false), taken, true);
      }
      const saidDifferent = opts.confirmDifferent === true && allWereShown(matches, opts.shownClubIds);
      if (matches[0] && actor.kind === 'leader' && !saidDifferent) {
        // No listed club holds the name here, so a first match that is certain is an old record.
        const clash = matches[0].strength === 'certain'
          ? `An old footbag.org record named "${matches[0].name}" already exists in `
            + `${formatCandidateLocation([matches[0].city, matches[0].region, matches[0].country])}.`
          : `There is another club in ${proposed.city}.`;
        throw new PossibleDuplicateError(
          `${clash} If yours is a different club, tick the box and save again.`,
          matches,
          false,
        );
      }
    }

    // In the order the edit form presents them, because this list is what the
    // administrator's confirmation screen reads back before committing, and a
    // review screen whose rows arrive in an order nobody chose is harder to
    // check than one that follows the form.
    const changed: ClubFieldChange[] = [];
    const note = (field: string, before: unknown, after: unknown): void => {
      if (before !== after) changed.push({ field, before, after });
    };
    const values: ClubContentEdit['values'] = {
      ...proposed,
      description: description ?? club.description,
      kick_days: kick.kick_days, kick_time: kick.kick_time, kick_place: kick.kick_place, time_zone: kick.time_zone,
    };
    for (const field of ['name', 'description', 'city', 'region', 'country', ...KICK_FIELDS] as const) {
      note(field, club[field], values[field]);
    }
    return { values, changed };
  }

  /**
   * Tell a club's current co-leaders that an administrator corrected the club
   * they lead, and what was corrected.
   *
   * Every current co-leader is written to rather than one of them: they are a
   * flat equal set with no first among them, so there is no co-leader the
   * others could be expected to hear it from. A club with none is a tolerated
   * state, and then there is simply nobody to tell.
   *
   * Queued inside the correction's transaction, keyed on its audit row and
   * the co-leader, so each correction tells each co-leader once.
   */
  private notifyLeadersOfCorrection(
    clubId: string,
    clubName: string,
    whatChanged: string,
    reason: string | null,
    correctionAuditId: string,
  ): void {
    const leaders = clubLeaders.listCurrentLeadersForClubPage.all(clubId) as Array<{
      member_id: string;
      display_name: string;
    }>;
    leaders.forEach((leader) => {
      emailService.sendActNotice({
        template: 'club_record_corrected',
        params:   {
          leaderName: leader.display_name,
          clubName,
          whatChanged,
          note: reason,
        },
        memberId: leader.member_id,
        actId:    correctionAuditId,
      });
    });
  }

  // ── Cover photo ─────────────────────────────────────────────────────────────

  // The club a co-leader acts on by its key, or not-found: a member who does
  // not co-lead the club is told nothing about it.
  requireLedClub(clubKey: string, actorMemberId: string): PublicClubRow {
    const row = clubs.getByTagNormalized.get(normalizePublicClubKeyToStoredTag(clubKey)) as PublicClubRow | undefined;
    if (!row || !clubLeaders.memberInClubLeadership.get(row.club_id, actorMemberId)) {
      throw new NotFoundError('Club not found.');
    }
    return row;
  }

  /**
   * Upload a photo and make it the club's cover. Any current co-leader may.
   * The photo is the co-leader's own, tagged with the club's hashtag, through
   * the Share Media photo path; the upload runs before, and outside, the
   * transaction that moves the pointer. The earlier cover, if any, stays in
   * the gallery. The same file submitted again is the first submit's success.
   */
  async uploadCoverPhoto(uploader: CoverPhotoUploader, clubKey: string, file: CoverPhotoFile): Promise<CoverPhotoChange> {
    const club = this.requireLedClub(clubKey, uploader.memberId);
    const upload = await uploadEntityCoverPhoto(uploader, club.tag_normalized, file);
    if (upload.status === 'refused') return refusedCoverChange(upload);
    const mediaId = upload.mediaId;
    return transaction((): CoverPhotoChange => {
      const row = this.requireLedClub(clubKey, uploader.memberId);
      const current = (clubContent.findCoverMediaId.get(row.club_id) as { cover_media_id: string | null }).cover_media_id;
      if (current === mediaId) {
        const own = findStandingOwnAct(
          uploader.memberId, 'club.cover_photo_set', 'club.cover_photo_removed', 'club', row.club_id,
          { metadataKey: 'media_id', id: mediaId },
        );
        return { branch: own ? 'own_repeat' : 'already_held' };
      }
      if (!isCoverCandidate(mediaId, row.tag_normalized)) {
        return { branch: 'refused', message: 'That photo does not carry the club\'s hashtag.', httpStatus: 422 };
      }
      const now = new Date().toISOString();
      clubContent.setCoverMedia.run(mediaId, now, uploader.memberId, row.club_id);
      appendAuditEntry({
        actionType: 'club.cover_photo_set',
        actorType: 'member',
        actorMemberId: uploader.memberId,
        entityType: 'club',
        entityId: row.club_id,
        metadata: { media_id: mediaId, previous_media_id: current },
      });
      return { branch: 'changed' };
    });
  }

  /**
   * Clear the club's cover pointer. Any current co-leader may, whatever their
   * tier. The photo itself is not deleted; it stays in the gallery. Removing a
   * cover already gone repeats cleanly.
   */
  removeCoverPhoto(actorMemberId: string, clubKey: string): CoverPhotoChange {
    return transaction((): CoverPhotoChange => {
      const row = this.requireLedClub(clubKey, actorMemberId);
      const current = (clubContent.findCoverMediaId.get(row.club_id) as { cover_media_id: string | null }).cover_media_id;
      if (current === null) {
        const own = findStandingOwnAct(actorMemberId, 'club.cover_photo_removed', 'club.cover_photo_set', 'club', row.club_id);
        return { branch: own ? 'own_repeat' : 'already_held' };
      }
      const now = new Date().toISOString();
      clubContent.setCoverMedia.run(null, now, actorMemberId, row.club_id);
      appendAuditEntry({
        actionType: 'club.cover_photo_removed',
        actorType: 'member',
        actorMemberId,
        entityType: 'club',
        entityId: row.club_id,
        metadata: { previous_media_id: current },
      });
      return { branch: 'changed' };
    });
  }

  /**
   * A member with Tier 1 benefits self-adds as a co-leader. Immediate, no
   * approval step. This single write backs the standing club-page volunteer
   * affordance.
   *
   * Eligibility (all required): the actor is a current member of the club, or
   * joins it in this same commit, held to every rule their own join is (the
   * current-club cap included); has Tier 1 benefits (Tier 1+ OR Active
   * Player, which the route also requires before this runs); co-leads fewer
   * than three clubs; the club is under the 5-co-leader cap; the actor
   * does not already co-lead this club; and members can see the actor's
   * contact email, which the actor may agree to in this same commit. A
   * refusal leaves no join behind.
   *
   * On a self-add to a club that already has co-leaders, the existing
   * co-leaders are notified. A member stepping up is a positive viability
   * signal: an inactive club returns to 'active' in the same transaction. The
   * add is audit-logged.
   */
  volunteerToCoLeadClub(
    actorMemberId: string,
    clubId: string,
    consent: ContactConsent = NO_CONTACT_CONSENT,
  ): VolunteerResult {
    const club = clubs.findById.get(clubId) as
      | { club_id: string; name: string; status: string } | undefined;
    if (!club || club.status === 'archived') {
      return { branch: 'club_not_found' };
    }

    const here = clubLeaders.memberInClubLeadership.get(clubId, actorMemberId) as
      | { id: string } | undefined;
    if (here) {
      return { branch: 'already_coleader' };
    }

    const now = new Date().toISOString();
    const clubLeaderId = `cl_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    let existingCount = 0;
    let joinedAffiliationId: string | null = null;
    try {
      transaction(() => {
        // Tier 1 benefits = Tier 1+ OR an active Active-Player period, read
        // before any join below: confirming an old club grants no Active Player
        // period, so only standing already held counts toward leading it.
        const tier = getTierStatus(actorMemberId);
        const ap = getActivePlayerStatus(actorMemberId);
        const hasTier1Benefits = (tier != null && tier.tier_status !== 'tier0') || ap.is_active_player === 1;
        if (!hasTier1Benefits) throw new VolunteerRefusal('not_eligible');

        // A co-leader is always a current member, so a volunteer who is not
        // yet in the club joins it first, in this same commit, exactly as their
        // own join would. Any refusal after it rolls the join back too.
        const affiliation = memberClubAffiliations.findCurrentByMemberAndClub.get(actorMemberId, clubId);
        if (!affiliation) {
          joinedAffiliationId = this.joinWriteInTx(actorMemberId, club, now).affiliationId;
          if (!joinedAffiliationId) throw new VolunteerRefusal('not_member');
        }

        if (memberAtColeadCap(actorMemberId)) {
          throw new VolunteerRefusal('colead_cap_reached');
        }

        existingCount = (clubLeaders.countByClubId.get(clubId) as { c: number }).c;
        if (existingCount >= MAX_COLEADERS_PER_CLUB) throw new VolunteerRefusal('cap_reached');

        // Last, so agreeing shows the email only of someone who gets the role.
        if (!agreeToContactInTx(actorMemberId, consent)) throw new VolunteerRefusal('contact_hidden');

        clubLeaders.insertClubLeader.run(
          clubLeaderId, now, 'club_service', now, 'club_service',
          clubId, actorMemberId, 'co-leader', now,
        );
        appendAuditEntry({
          actionType: 'club.coleader_volunteered',
          actorType:  'member',
          actorMemberId,
          entityType: 'club_leader',
          entityId:   clubLeaderId,
          metadata:   { club_id: clubId, club_name: club.name },
        });
        // A member stepping up to co-lead is a positive viability signal; an
        // inactive club returns to 'active' in the same transaction.
        if (club.status === 'inactive') {
          clubs.updateStatus.run('active', now, 'club_service', clubId);
          appendAuditEntry({
            actionType: 'club.revived_by_leadership_claim',
            actorType:  'member',
            actorMemberId,
            entityType: 'club',
            entityId:   clubId,
            metadata:   { prior_status: 'inactive', club_leader_id: clubLeaderId },
          });
        }
      });
    } catch (err) {
      if (err instanceof VolunteerRefusal) return { branch: err.branch };
      // A member appears at most once per club (ux_club_leaders); a co-lead of
      // this club landed between the pre-check and the insert.
      if (isUniqueViolation(err)) {
        return { branch: 'already_coleader' };
      }
      throw err;
    }

    if (joinedAffiliationId) this.enqueueJoinEmails(actorMemberId, club, joinedAffiliationId);

    // Existing co-leaders are notified only when the club already had some.
    if (existingCount > 0) {
      enqueueVolunteerLeadershipEmails({
        memberId: actorMemberId,
        clubId,
        clubName: club.name,
        clubLeaderId,
      });
    }

    return { branch: 'volunteered', clubLeaderId };
  }

  /**
   * A co-leader steps down: their own `club_leaders` row is removed while their
   * club affiliation is preserved (they remain a member). A co-leader acts only
   * on themselves; the last co-leader stepping down leaves the club leaderless,
   * a tolerated state. Removing another co-leader is admin-only.
   */
  stepDownFromLeader(
    actorMemberId: string,
    clubId: string,
    opts: { confirmed?: boolean } = {},
  ):
    | { branch: 'stepped_down' }
    | { branch: 'own_repeat' }
    | { branch: 'not_leader' }
    | { branch: 'needs_confirmation'; clubName: string; isSoleCoLeader: boolean } {
    const leadership = clubLeaders.memberInClubLeadership.get(clubId, actorMemberId) as
      | { id: string; role: 'co-leader' } | undefined;
    if (!leadership) {
      // The seat row goes with the act, so a repeated step-down is traced to
      // the member's own audit row naming this club, if no later seat undid it.
      if (auditEntries.findStandingOwnStepDown.get(actorMemberId, clubId)) {
        return { branch: 'own_repeat' };
      }
      return { branch: 'not_leader' };
    }

    // The member can volunteer again, so this is reversible in principle, but
    // not on demand: the club may fill its five co-leader slots first. Too
    // consequential for a single mis-click, so it is confirmed, and the last
    // co-leader is told the club is left with no member-visible contact.
    if (!opts.confirmed) {
      const coLeaderCount = (clubLeaders.countByClubId.get(clubId) as { c: number }).c;
      const clubRow = clubs.findById.get(clubId) as { club_id: string; name: string } | undefined;
      return {
        branch: 'needs_confirmation',
        clubName: clubRow?.name ?? 'your club',
        isSoleCoLeader: coLeaderCount === 1,
      };
    }

    transaction(() => {
      clubLeaders.removeByMemberAndClub.run(actorMemberId, clubId);

      appendAuditEntry({
        actionType: 'club.coleader_stepped_down',
        actorType: 'member',
        actorMemberId,
        entityType: 'club_leader',
        entityId: leadership.id,
        metadata: { club_id: clubId },
      });
    });

    return { branch: 'stepped_down' };
  }

  markClubInactive(
    actorMemberId: string,
    clubId: string,
  ): {
    branch: 'marked_inactive' | 'already_inactive' | 'not_leader';
  } {
    const leadership = clubLeaders.memberInClubLeadership.get(clubId, actorMemberId) as
      | { id: string; role: 'leader' | 'co-leader' } | undefined;
    if (!leadership) {
      return { branch: 'not_leader' };
    }

    const club = clubs.findById.get(clubId) as { club_id: string; name: string; status: string } | undefined;
    if (!club) {
      return { branch: 'not_leader' };
    }
    if (club.status === 'inactive') {
      return { branch: 'already_inactive' };
    }

    const now = new Date().toISOString();
    transaction(() => {
      clubs.updateStatus.run('inactive', now, 'club_service', clubId);

      appendAuditEntry({
        actionType: 'club.marked_inactive',
        actorType: 'member',
        actorMemberId,
        entityType: 'club',
        entityId: clubId,
        metadata: { club_name: club.name, old_status: club.status },
      });
    });

    return { branch: 'marked_inactive' };
  }

  reactivateClub(
    actorMemberId: string,
    clubId: string,
  ): {
    branch: 'reactivated' | 'already_active' | 'not_leader';
  } {
    const leadership = clubLeaders.memberInClubLeadership.get(clubId, actorMemberId) as
      | { id: string; role: 'leader' | 'co-leader' } | undefined;
    if (!leadership) {
      return { branch: 'not_leader' };
    }

    const club = clubs.findById.get(clubId) as { club_id: string; name: string; status: string } | undefined;
    if (!club) {
      return { branch: 'not_leader' };
    }
    if (club.status === 'active') {
      return { branch: 'already_active' };
    }

    const now = new Date().toISOString();
    transaction(() => {
      clubs.updateStatus.run('active', now, 'club_service', clubId);

      appendAuditEntry({
        actionType: 'club.reactivated',
        actorType: 'member',
        actorMemberId,
        entityType: 'club',
        entityId: clubId,
        metadata: { club_name: club.name, old_status: club.status },
      });
    });

    return { branch: 'reactivated' };
  }

  /**
   * Move the club's hashtag, which is also the address its public page sits at.
   *
   * The hashtag is the club's permanent handle, so only an administrator moves
   * it, correcting one that is wrong. The move gives the
   * club a new tag row and carries every media item, gallery criterion and
   * usage count carrying the old hashtag onto it, so they follow the club. The
   * old tag row stays: a standardized hashtag is reserved permanently, so no
   * other club can take it, and with no club holding it nobody
   * can apply it to media either. The club that gave it up can move back to it,
   * onto that same row, which its own audit entry proves. The new hashtag meets the rules creation holds
   * it to, at most 100 characters included.
   *
   * The old address dies at that moment and nothing redirects from it, which is
   * why the administrator's door previews first: a link already shared to the
   * old address stops working, and that is worth seeing before it happens
   * rather than after.
   */
  updateClubHashtag(
    clubId: string,
    newSlug: string,
    actor: Extract<ClubWriteActor, { kind: 'administrator' }>,
    opts: { preview?: boolean } = {},
  ):
    | { branch: 'updated'; newClubKey: string; oldTag: string; newTag: string }
    | { branch: 'not_found' }
    | { branch: 'tag_conflict' }
    | { branch: 'invalid_slug'; message: string } {
    const club = clubs.findByIdWithHashtag.get(clubId) as
      | { club_id: string; name: string; country: string; hashtag_tag_id: string; tag_normalized: string }
      | undefined;
    if (!club) return { branch: 'not_found' };

    // The same rules creation holds a typed hashtag to: it always opens with the
    // club's own country, the shown prefix is not stored twice, then the shared
    // fold, script and length checks.
    const countryToken = slugifyCountry(club.country);
    const check = checkTypedSlug(stripStandardPrefix(newSlug, 'club', countryToken), 'club', countryToken);
    if (!check.ok) return { branch: 'invalid_slug', message: check.message };

    const newClubKey = `club_${countryToken}_${check.slug}`;
    const tagNormalized = `#${newClubKey}`;
    const tagDisplay = tagNormalized;

    const existing = mediaTags.findTagByNormalized.get(tagNormalized) as
      { id: string; unheld: number } | undefined;

    // A hashtag this club gave up is the one taken tag it may move to.
    const heldBefore = existing?.unheld === 1
      && auditEntries.clubGaveUpHashtag.get(clubId, tagNormalized) !== undefined;
    if (existing && existing.id !== club.hashtag_tag_id && !heldBefore) {
      return { branch: 'tag_conflict' };
    }

    const moved = {
      branch: 'updated' as const,
      // The hashtag IS the public URL key, so the old /clubs/:key slug is dead
      // after this write; callers must redirect to the new key.
      newClubKey,
      oldTag: club.tag_normalized,
      newTag: tagNormalized,
    };
    if (opts.preview) return moved;

    const actorMemberId = actor.memberId;
    const now = new Date().toISOString();

    // Moving to the hashtag the club already holds is a no-op its caller
    // reports before reaching here.
    if (existing?.id === club.hashtag_tag_id) {
      throw new Error(`updateClubHashtag called with the club's own hashtag: ${clubId}`);
    }

    transaction(() => {
      const newTagId = existing?.id ?? `tag_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      if (!existing) {
        mediaTags.insertStandardTag.run(
          newTagId, now, actorMemberId, now, actorMemberId, tagNormalized, tagDisplay, 'club',
        );
      }
      clubs.updateHashtagTagId.run(newTagId, now, actorMemberId, clubId);
      mediaTags.moveMediaTagsToTag.run(newTagId, tagDisplay, now, actorMemberId, club.hashtag_tag_id);
      mediaTags.moveGalleryCriteriaToTag.run(newTagId, club.hashtag_tag_id);
      mediaTags.moveGalleryExcludesToTag.run(newTagId, club.hashtag_tag_id);
      mediaTags.moveTagStatsToTag.run(newTagId, now, club.hashtag_tag_id);

      const auditId = appendAuditEntry({
        actionType: 'club.hashtag_corrected',
        actorType: 'admin',
        actorMemberId,
        entityType: 'club',
        entityId: clubId,
        reasonText: actor.reason,
        metadata: { old_tag: club.tag_normalized, new_tag: tagNormalized },
      });
      this.notifyLeadersOfCorrection(
        clubId,
        club.name,
        describeClubChanges([{ field: 'hashtag', before: club.tag_normalized, after: tagNormalized }]),
        actor.reason,
        auditId,
      );
    });

    return moved;
  }

  // ── Combining two records of one club ───────────────────────────────────────

  /**
   * Fold one record into another that is the same club: everyone and everything
   * moves to the kept one, and the other is archived for good. A listed club is
   * never folded into an old record. The preview runs the same writes and rolls
   * them back, so what an administrator is shown is what will happen.
   *
   * A repeat of the same act reports what the first one did and writes nothing;
   * a record already settled some other way answers `already_held`.
   */
  combineClubs(
    kept: ClubRecordRef,
    extra: ClubRecordRef,
    actor: Extract<ClubWriteActor, { kind: 'administrator' }>,
    opts: { preview?: boolean } = {},
  ): CombineResult {
    if (kept.kind === extra.kind && kept.id === extra.id) {
      throw new ValidationError('Choose two different clubs.');
    }
    const keptSide = readCombineSide(kept);
    const extraSide = readCombineSide(extra);
    if (kept.kind === 'old_record' && extra.kind === 'club') {
      throw new ValidationError('A listed club cannot be combined into an old record.');
    }

    const work = (): CombineResult => {
      const entityType = extra.kind === 'club' ? 'club' : 'legacy_club_candidate';
      const names = { keptName: keptSide.name, extraName: extraSide.name };
      const earlier = auditEntries.findLatestForEntity.get(
        entityType, extra.id, COMBINE_ACTION, COMBINE_ACTION,
      ) as { actor_member_id: string | null; metadata_json: string } | undefined;
      if (earlier) {
        const recorded = JSON.parse(earlier.metadata_json) as { kept_id: string; counts: CombineCounts };
        const own = earlier.actor_member_id === actor.memberId && recorded.kept_id === kept.id;
        return { status: own ? 'own_repeat' : 'already_held', ...names, counts: recorded.counts };
      }
      if (!readCombineSide(kept).open || !readCombineSide(extra).open) {
        return { status: 'already_held', ...names, counts: NOTHING_MOVED };
      }

      const now = new Date().toISOString();
      const by = actor.memberId;
      const moved = extra.kind === 'club'
        ? moveClubInto(extra.id, kept.id, now, by)
        : moveOldRecordInto(extra.id, kept, now, by);
      const auditId = appendAuditEntry({
        actionType: COMBINE_ACTION,
        actorType: 'admin',
        actorMemberId: by,
        entityType,
        entityId: extra.id,
        reasonText: actor.reason,
        metadata: {
          kept_id: kept.id,
          // The name a club's own history is found by.
          ...(kept.kind === 'club' ? { club_id: kept.id } : { legacy_club_candidate_id: kept.id }),
          counts: moved.counts,
          kept_reactivated: moved.reactivated,
          ...moved.trace,
        },
      });
      if (!opts.preview) {
        for (const person of moved.people) {
          emailService.sendActNotice({
            template: 'club_combined_member',
            params: {
              memberName: person.displayName,
              extraClubName: extraSide.name,
              keptClubName: keptSide.name,
              leadership: person.leadership,
            },
            memberId: person.memberId,
            actId: auditId,
          });
        }
      }
      return { status: 'combined', ...names, counts: moved.counts };
    };
    return opts.preview ? rehearse(work) : transaction(work);
  }
}

/** One of the two records an administrator combines. */
export interface ClubRecordRef {
  kind: 'club' | 'old_record';
  id: string;
}

export interface CombineCounts {
  members: number;
  coLeaders: number;
  /** Co-leaders the kept club had no room for, who stay on as members. */
  coLeadersSteppedDown: number;
  events: number;
  photos: number;
  oldRecords: number;
}

export interface CombineResult {
  status: 'combined' | 'own_repeat' | 'already_held';
  keptName: string;
  extraName: string;
  counts: CombineCounts;
}

const COMBINE_ACTION = 'admin.club_cleanup.combine';

const NOTHING_MOVED: CombineCounts = {
  members: 0, coLeaders: 0, coLeadersSteppedDown: 0, events: 0, photos: 0, oldRecords: 0,
};

/** A record as combining sees it; `open` while nothing has settled it yet. */
function readCombineSide(ref: ClubRecordRef): { name: string; open: boolean } {
  if (ref.kind === 'club') {
    const club = clubs.findClubForAdminRecord.get(ref.id) as { name: string; status: string } | undefined;
    if (!club) throw new NotFoundError('No club with that id.');
    return { name: club.name, open: club.status !== 'archived' };
  }
  const record = legacyClubCandidates.findById.get(ref.id) as LegacyClubCandidateRow | undefined;
  if (!record) throw new NotFoundError('Candidate not found.');
  return {
    name: record.display_name,
    open: !record.mapped_club_id && !record.lifecycle_state && record.classification !== 'junk',
  };
}

/** What a combine moved, dropped or closed, by id and state, so its audit entry can be undone by hand. */
type CombineTrace = Record<string, ReadonlyArray<string | object> | string | null>;

type CombinedPerson = { memberId: string; displayName: string; leadership: 'co_leader' | 'stepped_down' | 'none' };

function idsOf(rows: unknown[]): string[] {
  return (rows as Array<{ id: string }>).map((r) => r.id);
}

const clubStatusOf = (id: string): string =>
  (clubs.findClubForAdminRecord.get(id) as { status: string }).status;

/** Repoints everything naming one listed club at another, then archives it. */
function moveClubInto(extraId: string, keptId: string, now: string, by: string): {
  counts: CombineCounts;
  people: CombinedPerson[];
  reactivated: boolean;
  trace: CombineTrace;
} {
  const extra = clubs.findByIdWithHashtag.get(extraId) as { hashtag_tag_id: string };
  const kept = clubs.findByIdWithHashtag.get(keptId) as { hashtag_tag_id: string; tag_normalized: string };

  // Someone in both clubs holds one place afterwards, primary if either was.
  // The outgoing row gives up its primary mark before the kept one takes it,
  // because one member never holds two.
  const people = clubCombine.listCurrentMembers.all(keptId, extraId) as Array<{
    member_id: string; is_primary: number; display_name: string; is_current_person: number;
    kept_affiliation_id: string | null; kept_is_current: number | null;
  }>;
  const currentPeople = people.filter((p) => p.is_current_person === 1);
  for (const person of people) {
    if (!person.kept_affiliation_id) continue;
    memberClubAffiliations.deactivate.run(now, by, person.member_id, extraId);
    if (!person.kept_is_current) {
      clubLeaders.reactivateAffiliation.run(person.is_primary, now, by, person.kept_affiliation_id);
    } else if (person.is_primary) {
      memberClubAffiliations.setPrimary.run(now, by, person.member_id, keptId);
    }
  }
  clubCombine.moveAffiliations.run(keptId, now, by, extraId, keptId);

  const leadership = new Map<string, 'co_leader' | 'stepped_down'>();
  let coLeaders = 0;
  for (const leader of clubCombine.listLeaders.all(extraId) as Array<{
    id: string; member_id: string; is_current_person: number;
  }>) {
    const alreadyLeads = clubLeaders.memberInClubLeadership.get(keptId, leader.member_id) !== undefined;
    // Somebody who has died or deleted their account takes no place under the
    // limit, so their row always moves and they are not counted.
    if (leader.is_current_person === 0) {
      if (alreadyLeads) clubLeaders.deleteLeaderRow.run(extraId, leader.member_id);
      else clubCombine.moveLeader.run(keptId, now, by, leader.id);
      leadership.set(leader.member_id, 'co_leader');
      continue;
    }
    const held = (clubLeaders.countByClubId.get(keptId) as { c: number }).c;
    if (!alreadyLeads && held < MAX_COLEADERS_PER_CLUB) {
      clubCombine.moveLeader.run(keptId, now, by, leader.id);
      coLeaders += 1;
    } else {
      clubLeaders.deleteLeaderRow.run(extraId, leader.member_id);
    }
    leadership.set(
      leader.member_id,
      alreadyLeads || held < MAX_COLEADERS_PER_CLUB ? 'co_leader' : 'stepped_down',
    );
  }

  const movedEventIds = idsOf(clubCombine.listHostedEventIds.all(extraId));
  const movedOldRecordIds = idsOf(clubCombine.listOldRecordIds.all(extraId));
  const events = clubCombine.moveHostedEvents.run(keptId, now, by, extraId).changes;
  const answerIds = idsOf(clubCombine.moveActivityAnswers.all(keptId, extraId));
  const noteIds = idsOf(clubCombine.moveNotes.all(keptId, extraId));
  const dismissedReportIds = idsOf(clubMemberReports.dismissStandingByClub.all(now, by, extraId));
  const oldRecords = clubCombine.moveOldRecords.run(keptId, now, by, extraId).changes;
  const rosterRowIds = idsOf(clubCombine.moveRosterRows.all(keptId, now, by, extraId));
  const movedOldLeaderIds = idsOf(clubCombine.moveOldLeaders.all(keptId, now, by, extraId, keptId));
  const closedOldLeaderIds = idsOf(clubCombine.listProvisionalOldLeaders.all(extraId));
  clubLeaders.supersedeProvisionalForClub.run(now, by, extraId);

  // The extra club keeps its own tag row, so its old hashtag stays reserved.
  const photos = (clubCombine.readTagUse.get(extra.hashtag_tag_id) as { usage_count: number }).usage_count;
  const tags = [extra.hashtag_tag_id, kept.hashtag_tag_id] as const;
  const [extraMedia, keptMedia] = tags.map((t) => idsOf(tagRetirement.listMediaIdsByTagId.all(t)));
  const galleryIds = idsOf(tagRetirement.listGalleryIdsIncludingTag.all(extra.hashtag_tag_id));
  const excluding = new Set(tags.flatMap((t) => idsOf(tagRetirement.listGalleryIdsExcludingTag.all(t))));
  clubCombine.dropMediaTagsAlreadyHeld.run(...tags);
  clubCombine.dropGalleryCriteriaAlreadyHeld.run(...tags);
  clubCombine.dropGalleryExcludesAlreadyHeld.run(...tags);
  mediaTags.moveMediaTagsToTag.run(kept.hashtag_tag_id, kept.tag_normalized, now, by, extra.hashtag_tag_id);
  mediaTags.moveGalleryCriteriaToTag.run(kept.hashtag_tag_id, extra.hashtag_tag_id);
  mediaTags.moveGalleryExcludesToTag.run(kept.hashtag_tag_id, extra.hashtag_tag_id);
  clubCombine.dropContradictingExcludes.run(kept.hashtag_tag_id, kept.hashtag_tag_id);
  for (const id of idsOf(tagRetirement.listGalleryIdsExcludingTag.all(kept.hashtag_tag_id))) excluding.delete(id);
  tagRetirement.deleteTagStat.run(extra.hashtag_tag_id);
  const use = clubCombine.readTagUse.get(kept.hashtag_tag_id) as {
    usage_count: number; distinct_member_count: number; last_used_at: string | null;
  };
  if (use.usage_count > 0) {
    tagStats.upsertTagStat.run(
      kept.hashtag_tag_id, use.usage_count, use.distinct_member_count, use.last_used_at, now, now, now,
    );
  }

  const coverOf = (id: string): string | null =>
    (clubContent.findCoverMediaId.get(id) as { cover_media_id: string | null }).cover_media_id;
  const carriedCover = coverOf(keptId) ? null : coverOf(extraId);
  if (carriedCover) clubContent.setCoverMedia.run(carriedCover, now, by, keptId);

  // A club that was listed must not vanish because the record kept was the
  // inactive one.
  const extraStatusBefore = clubStatusOf(extraId);
  const reactivated = clubStatusOf(keptId) === 'inactive' && (extraStatusBefore === 'active' || currentPeople.length > 0);
  if (reactivated) clubs.updateStatus.run('active', now, by, keptId);
  clubs.updateStatus.run('archived', now, by, extraId);

  return {
    counts: {
      members: currentPeople.length,
      coLeaders,
      coLeadersSteppedDown: [...leadership.values()].filter((l) => l === 'stepped_down').length,
      events, photos, oldRecords,
    },
    people: currentPeople.map((p) => ({
      memberId: p.member_id, displayName: p.display_name, leadership: leadership.get(p.member_id) ?? 'none',
    })),
    reactivated,
    trace: {
      people: people.map((p) => ({
        member_id: p.member_id, was_primary: p.is_primary === 1,
        already_in_kept: p.kept_is_current === 1, leadership: leadership.get(p.member_id) ?? 'none',
      })),
      moved_event_ids: movedEventIds,
      moved_old_record_ids: movedOldRecordIds,
      moved_media_ids: extraMedia.filter((id) => !keptMedia.includes(id)),
      media_ids_already_held: extraMedia.filter((id) => keptMedia.includes(id)),
      gallery_ids: galleryIds,
      galleries_no_longer_excluding: [...excluding],
      roster_row_ids: rosterRowIds,
      moved_old_leader_ids: movedOldLeaderIds,
      closed_old_leader_ids: closedOldLeaderIds,
      activity_answer_ids: answerIds,
      note_ids: noteIds,
      dismissed_report_ids: dismissedReportIds,
      carried_cover_media_id: carriedCover,
      extra_status_before: extraStatusBefore,
    },
  };
}

/**
 * Joins an old record to the listed club it is, or folds it into another old
 * record of the same club. The second keeps every person and answer on one
 * record, and somebody named by both is asked about the club once.
 */
function moveOldRecordInto(
  extraId: string, kept: ClubRecordRef, now: string, by: string,
): { counts: CombineCounts; people: CombinedPerson[]; reactivated: boolean; trace: CombineTrace } {
  const extraRoster = rosterOf(extraId);
  const rosterRowIds = extraRoster.map((r) => r.id);
  if (kept.kind === 'club') {
    // Applying a waiting Yes lists an inactive club again.
    const statusBefore = clubStatusOf(kept.id);
    const { answersApplied, eventsLinked, added, trace } = attachCandidateToClub(extraId, kept.id, now);
    return {
      counts: { ...NOTHING_MOVED, members: answersApplied, events: eventsLinked, oldRecords: 1 },
      people: added.map((p) => ({ ...p, leadership: 'none' })),
      reactivated: clubStatusOf(kept.id) !== statusBefore,
      trace: { ...trace, roster_row_ids: rosterRowIds },
    };
  }
  const rosterBefore = [...extraRoster, ...rosterOf(kept.id)];
  const movedEventIds = idsOf(clubCombine.listRecordEventIds.all(extraId));
  clubCombine.carryAwaitingAnswers.run(now, by, kept.id, extraId);
  clubCombine.closeRepeatedRosterRows.run(now, by, extraId, kept.id);
  clubCombine.moveRecordRoster.run(kept.id, now, by, extraId, kept.id);
  const answerIds = idsOf(clubCombine.moveRecordAnswers.all(kept.id, extraId));
  const noteIds = idsOf(clubCombine.moveRecordNotes.all(kept.id, extraId));
  const events = clubCombine.moveRecordEvents.run(kept.id, now, by, extraId).changes;
  legacyClubCandidates.archiveCandidate.run(now, by, extraId);
  const keptRoster = rosterOf(kept.id);
  const nowKept = new Set(keptRoster.map((r) => r.id));
  return {
    counts: { ...NOTHING_MOVED, events, oldRecords: 1 },
    people: [],
    reactivated: false,
    trace: {
      moved_event_ids: movedEventIds,
      roster_row_ids: rosterRowIds,
      moved_roster_row_ids: rosterRowIds.filter((id) => nowKept.has(id)),
      roster_rows: rosterChanges(rosterBefore, [...keptRoster, ...rosterOf(extraId)]),
      activity_answer_ids: answerIds,
      note_ids: noteIds,
    },
  };
}

export const clubService = new ClubService();
