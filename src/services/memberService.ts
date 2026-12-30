/**
 * MemberService -- member-account page shaping and the PII-purge primitive.
 *
 * Owns:
 *   - Page shaping for /members/* surfaces (own-profile as authenticated personal
 *     home; member-viewable read-only
 *     profile of any other member, with the HoF/BAP exception as the only
 *     anonymous-public render; profile edit, whose one save stores a new avatar
 *     with the other changed fields)
 *   - Member search (`searchMembers`), which lists a claimed historical record
 *     as the member who holds it, under their current display name
 *   - Row-level PII clearing logic (`purgeAccountPII` full erasure;
 *     `scrubDeceasedMemberPII` contact-only erasure that preserves identity,
 *     honors, and historical links)
 *
 * Does not own:
 *   - Login / registration credential verification (IdentityAccessService)
 *   - Legacy-claim flow (IdentityAccessService)
 *   - Tier grants or ledger calculation (MembershipTieringService)
 *   - Active Player rules (ActivePlayerService). `vouchForActivePlayer` is the
 *     member-facing entry point for a Tier 2 or Tier 3 member's vouch: it
 *     resolves the target slug, refuses a target with no profile, one whose
 *     account has ended and one under a board suspension, and delegates
 *     the vouch itself unchanged. Every rule of the vouch, its rate limit, its
 *     ledger rows and its confirmation email belong to that service.
 *   - Purge eligibility orchestration (OperationsPlatformService decides which
 *     members qualify and calls into the row-level primitives)
 *   - Legacy Archive link targets and whether each archived page exists
 *     (ArchiveLinkService); the own profile's Identity & History block shows
 *     the owner's archived pages it returns, and no other viewer sees them
 *
 * The entry points that set deleted_at / is_deceased (AccountDeletionService for
 * the member's own deletion, DeceasedMarkingService for an administrator
 * recording a death) and member data export are separate surfaces, not part of
 * this service; it owns only the row-level purge primitives those surfaces and
 * the purge-eligibility scan invoke. It does shape their `/members/*` pages,
 * because every page under that prefix is shaped here.
 *
 * Required patterns:
 *   - Member search uses the `members_searchable` view; never add WHERE clauses
 *     on top of `members_active` or the bare `members` table for search. A
 *     member who turned search off is not found, nor is the historical record
 *     they hold. The one wider search, over every live, onboarded member, serves
 *     only an administrator's own forms (`includeUnlisted`).
 *   - `searchMembers` is authenticated Tier 0+ only; never callable from public
 *     routes. Minimum 2-character query; substring match on display name; 20-result
 *     cap with `hasMore` flag; no browse-all pagination. Letter case and accents
 *     never matter, and names spelled as typed come first. A live-member row carries
 *     the row-level tier badge and the Active Player badge, which the search
 *     statements read by joining `member_membership_status_current`, whether the
 *     member's own name matched or that of the historical record they hold; an
 *     unclaimed historical row carries neither, because a membership tier belongs
 *     to a live account. It enforces a per-IP and
 *     per-member rate limit (config keys member_search_rate_limit_max_per_ip /
 *     _per_member / _window_minutes). A search is a read and records nothing; a
 *     rate-limit hit logs a warning naming the actor member id, never the caller
 *     IP or the query text. A refused search comes back as data carrying the
 *     refusing quota's wait, which the page carries on its metadata so its
 *     controller answers 429 with Retry-After while the form shows the notice.
 *   - PII purge runs in one transaction; callable only by OperationsPlatformService.
 *     Its provider calls (deleting every customer record the payment provider
 *     holds for the member, their recurring gifts' included, and lifting the
 *     mail provider's suppression of the address), made by both the purge and
 *     the deceased scrub, run before their transaction opens; a failure of any
 *     writes nothing, so the row stays eligible and the next run retries. All
 *     are idempotent, which is what lets
 *     an erasure replay after a restore repeat them.
 *   - An administrator's profile correction or biography clear re-reads that its
 *     actor is an administrator. It reaches a deceased member whose contact
 *     details were cleared, with no date of birth, which the clearing removed;
 *     it carries the country onto the competition record the member holds only
 *     when it changes the member's country.
 *   - Every erasure writes an erasure_log row in the same transaction. The
 *     ledger, not personal_data_purged_at, decides which erasure shapes a row
 *     has received (both shapes must set that column to satisfy the members
 *     credential CHECK), so a contact-scrubbed row can still be fully purged.
 *   - Profile reads resolve through the `members_of_record` view, which is the
 *     single home of the rule that a member's record stands unless the account
 *     was deleted or fully erased, and that an honoree's record always stands.
 *     Never test personal_data_purged_at at a call site to decide whether a
 *     record exists: it says the personal data is gone, never that the record is.
 *   - Own-profile routes are owner-only. Anonymous non-owner viewing is limited
 *     to the explicit HoF/BAP exception; full members may view any member
 *     profile read-only. That exception publishes the honor record rather than
 *     the profile: an anonymous viewer sees display name, country, avatar,
 *     honor badges, bio, the historical competition name, and the
 *     member-controlled competing-since year and competition results. A bio
 *     holding an email address, a phone number or a chat handle is withheld
 *     whole from that viewer. City, region and the
 *     member's own external links are member-visible only, alongside club
 *     affiliations, media and gender. Contact fields never reach an anonymous
 *     page; the login email renders to member viewers only when the owner
 *     opted in (email_visibility 'members'); phone and WhatsApp render the
 *     same way, each gated by its own opt-in. Tier and Active Player badges
 *     are member-visible only. An honoree who deletes their account keeps the
 *     honor record alone: from that moment members see none of the
 *     member-visible details either, except the bio, which they still see whole.
 *   - People must be able to reach a club co-leader and an event organizer, so
 *     the contact email shows to members before either role is taken. This
 *     service owns that rule for every path into a role: whether the email
 *     shows (`contactEmailShown`), the member's own agreement to show it, with
 *     their WhatsApp too if they choose (`agreeToContactInTx`, inside the
 *     transaction that gives the role), the box a form asks it with
 *     (`contactConsentView`), and the lock on the email choice while the member
 *     co-leads a club or organizes an event that was not canceled and whose last
 *     day has not ended (`contactEmailLocked`). Nobody agrees for somebody else.
 *   - The Active Player vouch is the one control another member's profile
 *     carries, and it renders only for a viewer who may use it: a signed-in
 *     Tier 2 or Tier 3 member, on the profile of a Tier 0 member who is not
 *     themselves, whose onboarding is finished, who is living and who is not
 *     under a board suspension. That is why
 *     getMemberProfilePage takes the viewer's member id alongside the privacy
 *     flags. Eligibility is read from the tier grant rather than from the tier
 *     predicates, which grant an administrator every entitlement: the vouch
 *     itself reads the grant and refuses anyone who holds none, and offering a
 *     control that is then refused is the one thing this surface must not do.
 *     A viewer who may not vouch is never shown the control, so the refusal
 *     paths behind it are reached only by a crafted request. The outcome
 *     returns as a code in the flash cookie and becomes here both the sentence
 *     and the tone the page shows: green where the standing changed, neutral
 *     where nothing needed changing, red where the rate limit refused.
 *   - A profile page exists only once its owner is a member. An account is
 *     pending until every onboarding task completes; getMemberProfilePage
 *     returns null for a pending target for every viewer, admins included
 *     (indistinguishable from an unknown slug, so pending accounts are not
 *     enumerable). The pending owner is routed to their next wizard task by
 *     the controller instead of a render.
 *   - Privacy gate is fail-closed: getMemberProfilePage returns null for an
 *     unauthenticated or pending viewer viewing a non-HoF/BAP member, which the
 *     controller maps to a sign-in redirect for a signed-out visitor and to 404
 *     for a signed-in one; an unknown, erased or pending slug gets the same
 *     answer, so neither response reveals whether the slug exists. HoF and BAP
 *     profiles stay publicly visible; any full
 *     member may view any member profile read-only. The 404 carries no "this profile
 *     is private" message, which would itself leak existence. Owner-only sub-routes
 *     (edit, edit/password, galleries, media upload, account :section) return 404 on
 *     slug mismatch, not 403.
 *   - Location and first-competition-year rules are NOT defined here. They live
 *     in `memberLocationRules.ts` because four paths write those columns and
 *     must agree: this service's two (the onboarding wizard's personal-details
 *     step and the profile edit form, which both refuse invalid input) and the
 *     two claim merges in IdentityAccessService (which normalise the same way
 *     but never refuse). A rule enforced on only one path is not a rule:
 *     whatever the wizard refuses could otherwise be stored by editing the
 *     profile afterwards, and the Official IFPA Roster shows whatever
 *     lands.
 *   - Human-authored text (bio, city, region, phone, WhatsApp, link labels) is
 *     cleaned with the shared write-time sanitizer before it is validated, and
 *     the profile's what-changed comparison cleans the stored value the same
 *     way, so an unchanged resubmission is not reported as a change.
 *   - Max 3 external URLs per member; one avatar per member (partial UNIQUE
 *     index `ux_media_avatar_per_member`).
 *   - Avatar upload validates JPEG/PNG only with 5 MB size limit, processes to
 *     thumb and display sizes, and atomically replaces any existing avatar.
 *   - A profile save is one act: every profile rule, the network check of a
 *     changed link and the edit throttle come first, then the avatar's own
 *     throttle, checks and storage, then one transaction holding both writes.
 *     A refusal of either saves neither. The save spends one edit slot, and a
 *     new avatar one avatar slot besides.
 *
 * Persistence:
 *   members, members_active, members_all, members_searchable,
 *   member_membership_status_current (read-only; the tier and Active Player
 *   badges on a search result row),
 *   member_links (deleted on PII purge, an honoree's included; kept by the deceased scrub with the rest of the profile),
 *   member_declared_anchors (deleted on PII purge and deceased scrub),
 *   legacy_members (claim-state columns cleared on PII purge),
 *   legacy_person_club_affiliations (the member's roster rows, and any answer awaiting review, retired to former membership on PII purge, an honoree's excepted),
 *   club_bootstrap_leaders (the member's unclaimed leaderships superseded on PII purge, an honoree's excepted),
 *   mailing_list_subscriptions (deleted on PII purge, bounce and complaint state included),
 *   erasure_log (append-only; one row per applied erasure shape),
 *   audit_entries,
 *   work_queue_items (every queue row about the member has its free text redacted on PII purge and deceased scrub, whatever the task type),
 *   member_messages (every question addressed to the member has its subject, body and note redacted on PII purge and deceased scrub),
 *   member_announcements (deleted on PII purge; on deceased scrub the words of every unsent one cleared and the rows kept; on both, any open review item of theirs closed first, so nothing of theirs is sent afterwards),
 *   club_insight_notes (note text cleared on PII purge and deceased scrub; the row stays so the club evidence trail keeps its shape),
 *   club_member_reports (note text cleared on PII purge and deceased scrub, the same way),
 *   member_onboarding_tasks (answers still held from an unfinished wizard cleared on PII purge and deceased scrub),
 *   outbox (recipient address, subject and rendered body scrubbed on PII purge and deceased scrub),
 *   email_archives (the sender's member id cleared on PII purge only; the subject, the body and the identity it was sent under are the record of what went out in IFPA's name and are never touched, and a deceased member's account still exists so the deceased scrub leaves the link alone),
 *   historical_persons (surfaced in member search via the public-player name index,
 *   so search spans both live members and imported historical identities; written
 *   only by an administrator's profile correction, which brings the country of the
 *   record the member holds into line),
 *   registrations, events, event_organizers_current (read-only; the owner's
 *   upcoming events they hold a confirmed registration for, drawn as every
 *   listed event is, and the events they organize).
 *
 * Side effects:
 *   - audit_entries append (profile/PII mutations)
 *   - a warning log line when member search is rate limited
 *   - outbox_emails enqueue: the notice telling a member an administrator
 *     corrected their profile, queued best-effort inside the correction's
 *     transaction and carrying what changed and any reason given but never the
 *     values
 *   - on PII purge, every customer record of the member's deleted at the
 *     payment provider (PaymentAdapter) and their address lifted off the mail
 *     provider's suppression list (through the communication service); the
 *     deceased scrub makes the same calls
 *
 * Service shape: singleton object. Storing the avatar is delegated to
 * `avatarService.ts`, which takes this service's profile write into its own
 * transaction and owns the stored objects and the avatar's audit row.
 * The profile Media section is delegated to `mediaService.getMemberProfileMedia`.
 */
import { randomUUID } from 'crypto';
import { account, publicPlayers, memberClubAffiliations, memberLinks, clubBootstrapLeaders, clubLeaders, clubInsightNotes, clubMemberReports,declaredAnchors, emailArchives, erasureLog, legacyMembers, legacyPersonClubAffiliations, mailingListSubscriptions, memberAnnouncements, memberDiscipline, memberPurge, memberMessages, mediaFlags, memberOnboarding, outbox, recurringDonationSubscriptions, workQueue, historicalRecordCorrection, transaction, MemberProfileRow, MemberResultRow, MemberSearchRow, HistoricalPersonSearchRow, IdentityLinksRow } from '../db/db';
import { eventOrganizers, eventRegistrations, newsItems } from '../db/db';
import { eventStatusBadge, toEventDatedItem, type EventListingRow, type EventStatusRow } from './eventListing';
import type { DatedItemView } from '../types/datedItem';
import { textHasContactDetail } from '../lib/clubDescriptionPrivacy';
import { formatDateRange } from '../lib/handlebarsHelpers';
import { dateInZone } from '../lib/placeTime';
import { validateExternalUrl } from '../lib/externalUrlValidator';
import { searchRefusalMeta } from '../lib/searchRefusal';
import { cleanUserText, sanitizeUserText, type TextShape } from '../lib/textSanitizer';
import { NAME_MATCH_AS_TYPED, convertedLast, typedQuery } from '../lib/nameSearch';
import {
  assembleBirthDate,
  splitBirthDateParts,
  BIRTH_MONTH_NAMES,
  BirthDateParts,
} from '../lib/birthDate';
import { identityAccessService } from './identityAccessService';
import { memberOnboardingService } from './memberOnboardingService';
import { archiveLinkService, type MemberArchiveLinksView } from './archiveLinkService';
import { NotFoundError, ProfilePhotoRefusedError, RateLimitedError, ValidationError } from './serviceErrors';
import { hit as rateLimitHit } from './rateLimitService';
import { readIntConfig } from './configReader';
import { appendAuditEntry, isMember } from './auditService';
import { runSqliteRead } from './sqliteRetry';
import { playerTagForMemberSlug, playerTagForName } from './slugify';
import { buildAvatarUrl, getDefaultAvatarService } from './avatarService';
import { emailService } from './emailService';
import { PageViewModel, TierBenefitNotice } from '../types/page';
import type { PersonLinkViewer } from './personLink';
import { groupPlayerResults, resultsHaveDetail, withEventGalleries } from './playerShaping';
import type { PlayerEventGroup, PlayerHeroData } from '../types/playerProfile';
import { assertAdministrator, boardSuspensionRuns, isAdministrator } from './adminActGuards';
import { getTierStatus, tierAfterBoardStanding, tierBadgeShort, TIER_NAMES, type MemberTier, type UnderlyingTier } from './membershipTieringService';
import { getStatus as getActivePlayerStatus, applyVouch } from './activePlayerService';
import { memberActionService, type MemberActions } from './memberActionService';
import { mayCreateClub, isTier2Plus, hasTier1Benefits } from './tierPredicates';
import { MAX_COLEADERS_PER_CLUB, MAX_CURRENT_CLUBS_PER_MEMBER, memberAtColeadCap } from './clubCaps';
import { buildTierBenefitNotice } from './tierBenefitNotice';
import { paymentService } from './paymentService';
import { getCommunicationService } from './communicationService';
import { getPaymentAdapter } from '../adapters/paymentAdapter';
import { mediaService, type EntityMediaBlock, type ProfileMediaView } from './mediaService';
import { formatDateDisplay } from './dateFormat';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import { waitInMinutes } from '../lib/waitText';
import {
  canonicalCountryName,
  countryCode,
  countryNames,
  personLocation,
} from './countryUtils';
import {
  firstCompetitionYearMax,
  regionPickerEntries,
  regionRequiredForCountry,
  validateMemberLocationAndYear,
} from './memberLocationRules';

export { regionRequiredForCountry };

const MAX_BIO = 1000;
const SEARCH_LIMIT = 20;
const MAX_MEMBER_LINKS = 3;
const MAX_LINK_LABEL = 80;
// Matches the length the administrator's correction form allows for phone and
// WhatsApp, so the server refuses what that form would never send.
const MAX_PHONE = 40;

// Records a forensic audit row for a member self-service profile/PII mutation.
// Metadata carries the touched field names only (never the new values), so the
// trail stays free of the PII it exists to make traceable. A prospective
// member's edits during onboarding are not audited: the log holds rows about
// members only.
function auditProfileUpdate(memberId: string, fields: readonly string[]): void {
  if (!isMember(memberId)) return;
  appendAuditEntry({
    actionType: 'member.profile_updated',
    actorType: 'member',
    actorMemberId: memberId,
    entityType: 'member',
    entityId: memberId,
    metadata: { fields: [...fields] },
  });
}

export interface MemberSearchEntry {
  displayName: string;
  /** The name on a member's competition record, when the search found them by
   *  it and it differs from their current name; null otherwise. */
  resultsName: string | null;
  /** The person's country as the canonical name, or null when none is on file. */
  location: string | null;
  href: string;
  /** Row-level membership-tier badge; null for Tier 0 and for unclaimed
   *  historical rows, which carry no membership tier of their own. */
  tierBadge: string | null;
  /** True when the claimed member currently holds Active Player status. */
  isActivePlayer: boolean;
  isHof: boolean;
  isBap: boolean;
  isBoard: boolean;
  isHistorical: boolean;
  /** 'Male' / 'Female' when the member opted gender into public visibility, else null. */
  genderLabel: string | null;
  /** The hashtag that credits this person as the player in a media item: a
   *  member's (or claimed record's) own slug, else the record's folded name. */
  playerTag: string;
  /** The member account behind a member row, which a form choosing a member
   *  (a doubles partner, an organizer) posts; null on a historical row. */
  memberId: string | null;
}

export interface MemberSearchResult {
  query: string;
  results: MemberSearchEntry[];
  hasMore: boolean;
  tooShort: boolean;
  /** True when the per-IP or per-member search quota was exceeded; no DB read ran. */
  rateLimited: boolean;
  /** Seconds until the refusing quota opens again; null unless `rateLimited`. */
  retryAfterSeconds: number | null;
}

export interface ActivePlayerView {
  isCurrent: boolean;
  expiresAtDisplay: string | null;
  // True when Active Player was held but has lapsed (a past expiry, no longer
  // current), as opposed to never having earned it. Drives the expired badge
  // and the explanation of which benefits ended.
  hasLapsed: boolean;
  /** What Active Player status gives the member while it is current; null when
   *  it is not held. Sits beside the tier's own description rather than
   *  replacing it, so a Tier 0 Active Player can see both. */
  currentExplanation: string | null;
  lapsedExplanation: string | null;
}

export interface TierStatusView {
  tierBadgeText: string;
  benefitsBlurb: string;
  /** Tier 0 only; null for Tier 1+ since AP is irrelevant there. */
  activePlayer: ActivePlayerView | null;
  /** Tier 3 only; null otherwise. */
  underlyingTierBadgeText: string | null;
  /** Whether this member is on the Official IFPA Roster, stated plainly. The
   *  member can already deduce it from the tier and Active Player badges beside
   *  it; saying it removes the deduction. Own-profile only: the roster's
   *  audience is Tier 2 and above, and printing it on the profile other members
   *  see would let any signed-in member rebuild the roster profile by profile.
   *  Null where a neighbouring sentence in the same block already answers it,
   *  so the reader is not told the same fact twice running. */
  rosterStatusText: string | null;
  showTier1Upgrade: boolean;
  showTier2Upgrade: boolean;
  showUpgradeForm: boolean;
  purchaseTierHref: string | null;
  /** What each upgrade costs, so the member reads the price before committing. */
  tier1PriceDisplay: string;
  tier2PriceDisplay: string;
}

/** The Posts section of the member's own profile: their posts list, and for a
 *  Tier 2 or Tier 3 member the form that writes a new one. */
export interface OwnPostsView {
  myPostsHref: string;
  /** Null for a member who no longer holds the tier to write. */
  writeHref: string | null;
}

/** The Media section as the member's own profile renders it: what mediaService
 *  shapes, plus the routes into sharing. `uploadMediaHref` is null and the
 *  notice present for a member whose benefits do not cover uploading, so the
 *  section never offers a control that would refuse them. */
export interface OwnProfileMediaView extends ProfileMediaView {
  galleriesHref: string;
  uploadMediaHref: string | null;
  benefitNotice: TierBenefitNotice | null;
}

export interface IdentityLinkView {
  legacyAccount: {
    linked: boolean;
    sinceDisplay: string | null;
  };
  // The record's name shows in this block's facts strip when it differs from
  // the member's name; a link would only redirect back to this profile.
  historicalPerson: {
    linked: boolean;
  };
  cta: {
    href: string;
    label: string;
  } | null;
  /** The owner's own pages in the Legacy Archive; null when there are none. */
  archive: MemberArchiveLinksView | null;
}

/** The tier benefit that opens the roster, named so a page can link it for a member the roster admits. */
export const ROSTER_ACCESS_BENEFIT = 'Access the Official IFPA Roster for organizer purposes';

export interface MemberWelcomeTier {
  label: string;
  price: string;
  benefits: ReadonlyArray<string>;
}

// Contact-email visibility is off (private) or members-only; never public.
// A held co-leader/organizer role forces 'members' (enforced in updateOwnProfile).
const VALID_EMAIL_VISIBILITY = new Set(['private', 'members']);

/** One event the member organizes, on their own profile. */
export interface MyEventView {
  title: string;
  dates: string;
  statusLabel: string;
  manageHref: string;
  /** Null where the event would refuse it: its only organizer cannot step down, nor anyone from a canceled event. */
  stepDownAction: string | null;
}

/**
 * The owner's events: the upcoming events they are registered for, each drawn
 * as the site draws any listed event, then the events they organize and the
 * way to create one. Their past events with results are the Competitive
 * Results section.
 */
export interface MyEventsView {
  upcoming: DatedItemView[];
  events: MyEventView[];
  createEventHref: string | null;
  createTierNotice: TierBenefitNotice | null;
}

export interface MyClubsClubView {
  clubName: string;
  clubHref: string;
  isPrimary: boolean;
  designationLabel: string;
  isLeader: boolean;
  leaderRole: string | null;
  leaveHref: string;
  canMarkInactive: boolean;
  canReactivate: boolean;
  canStepDown: boolean;
  // Standing "volunteer to co-lead" affordance for an eligible member of this
  // club; clubIsLeaderless flags the more-urgent no-co-leader case.
  canVolunteer: boolean;
  volunteerHref: string | null;
  clubIsLeaderless: boolean;
  // Offered beside the member's secondary club when they hold two.
  canMakePrimary: boolean;
  makePrimaryHref: string | null;
  makePrimaryClubKey: string | null;
}

export interface MyClubsView {
  clubs: MyClubsClubView[];
  canAddClub: boolean;
  canCreateClub: boolean;
  browseClubsHref: string;
  createClubHref: string | null;
  createTierNotice: TierBenefitNotice | null;
}

/** A validated external link shown on a member's profile: member-supplied
 *  label plus the normalized URL the validator accepted. */
export interface MemberLinkView {
  label: string;
  url: string;
}

export interface OwnProfileContent {
  /** The own profile's Edit Profile button; the edit page itself carries none. */
  editProfileHref?: string;
  /** The newest media crediting the member as a player; absent or null when none does. */
  playerMedia?: EntityMediaBlock | null;
  playerMediaHeading?: string;
  displayName: string;
  bio: string;
  city: string | null;
  region: string | null;
  country: string | null;
  phone: string | null;
  whatsapp: string | null;
  /** The member's gender as other members see it; absent or null when the
   *  member has not chosen to show it. */
  genderLabel?: string | null;
  emailVisibility: string;
  phoneVisible: boolean;
  whatsappVisible: boolean;
  searchable: boolean;
  isAdmin: boolean;
  isHof: boolean;
  isBap: boolean;
  hasLegacyLink: boolean;
  hasHistoricalLink: boolean;
  historicalPersonName: string | null;
  historicalPersonHref: string | null;
  firstCompetitionYear: number | null;
  showCompetitiveResults: boolean;
  /** The stored preference, shown as the edit form's checkbox state. */
  showFirstCompetitionYear: boolean;
  /** Whether the "Competing since" line renders: preference AND a year on file. */
  showCompetingSince: boolean;
  heroData?: PlayerHeroData;
  profileBase?: string;
  avatarThumbUrl: string | null;
  eventGroups?: PlayerEventGroup[];
  resultsHaveDetail?: boolean;
  /** Personal-home dashboard composition. Profile absorbs the dashboard. */
  /** What the platform is waiting on the member for, derived at page draw. */
  actions?: MemberActions;
  membership?: TierStatusView;
  identity?: IdentityLinkView;
  /** Null for a member with no tier to write and nothing written. */
  posts?: OwnPostsView | null;
  search?: SearchBlockView;
  memberSlug?: string;
  myClubs?: MyClubsView;
  myEvents?: MyEventsView;
  /** The member's own media, and the routes into it. Rendered whether or not
   *  they have any, because this section is where sharing media is found. */
  media?: OwnProfileMediaView;
  /** Validated external links (max 3), shown on the profile. */
  links?: MemberLinkView[];
  /** The outcome of a club action that redirected here. Carried apart from
   *  page.notice because these messages are as often a refusal as a
   *  confirmation, so they render in the neutral band rather than the success
   *  one the profile-updated note owns. */
  /** The outcome of a club action that redirected here, with its own tone:
   *  a refusal must not wear the treatment that means the act succeeded. */
  clubActionNotice?: OutcomeNoticeView | null;
}

/** Wraps MemberSearchResult with the form action so the partial can render
 *  the search form unconditionally (form always present, results conditional). */
export interface SearchBlockView {
  formAction: string;
  query: string;
  results: ReadonlyArray<MemberSearchEntry>;
  hasMore: boolean;
  tooShort: boolean;
  /** True when the search quota was exceeded; the block shows a wait-and-retry notice. */
  rateLimited: boolean;
  /** Seconds until the search can run again; null unless `rateLimited`. */
  retryAfterSeconds: number | null;
  /** True when a search was performed (query was non-empty). */
  hasQuery: boolean;
}

/** Why a deletion attempt came back to the confirmation screen. */
export type AccountDeletionNotice = 'administrator' | 'storage_failed' | 'already_deleted';

// What the member reads when a deletion attempt does not go through. Each says
// what stopped it and what to do next, because a refusal that names neither
// reads as the site being broken.
const ACCOUNT_DELETION_NOTICES: Record<AccountDeletionNotice, string> = {
  administrator:
    'Your account still holds the administrator role, and an administrator cannot remove their own role. '
    + 'Ask another administrator to remove it, then delete your account.',
  storage_failed:
    'Some of your photos and videos could not be removed, so your account has not been deleted and you are still signed in. '
    + 'Anything that was removed before the problem is permanently gone and does not come back. Please try again to finish.',
  already_deleted:
    'This account is already scheduled for deletion.',
};

/** The account-deletion confirmation screen. */
export interface AccountDeletionContent {
  memberKey: string;
  formAction: string;
  cancelHref: string;
  /** How long the anonymising purge takes to reach the member's personal
   *  details, which is what the screen tells them. It is retention information,
   *  not a window to come back in: the site offers no restore. */
  graceDays: number;
  mediaCount: number;
  hasMedia: boolean;
  /** A gift still being given, which ends with the account. */
  hasRecurringDonation: boolean;
  /** A Hall of Fame or Big Add Posse member, whose public page outlives the account. */
  isHonoree: boolean;
  /** An administrator is refused, and told where the role is handed over. */
  isAdministrator: boolean;
  adminRolesHref: string;
  /** Why the last attempt came back here, in its tone: a refusal, or an
   *  account already on its way out, which changed nothing and refused nothing. */
  notice: OutcomeNoticeView | null;
}

/** The page a member lands on once the deletion has gone through. */
export interface AccountDeletionDoneContent {
  /** How long the anonymising purge takes to reach them, which is retention
   *  information rather than a window to come back in: the site offers no
   *  restore, and a member who needs one asks IFPA outside the platform. */
  graceDays: number;
  homeHref: string;
}

export interface ProfileEditContent extends OwnProfileContent, LocationPickers {
  memberKey: string;
  loginEmail: string;
  profileUrl: string;
  /** The stored birth date as the three parts the member enters it in. It is
   *  editable here because the date is what matches a member to their legacy
   *  competition records, so a member who registered with a wrong one has to be
   *  able to put it right. */
  birthDay: string;
  birthMonth: string;
  birthYear: string;
  birthMonthOptions: SelectOption[];
  /** The latest first competition year the form takes, the save's own limit. */
  firstCompetitionYearMax: number;
  // True while the member holds a co-leader (or organizer) role: contact-email
  // visibility is required at members-only and the control renders locked.
  emailVisibilityLocked: boolean;
  /** A Hall of Fame or Big Add Posse member, whose bio anyone can read. */
  bioIsPublic: boolean;
  legacyClaimCtaHref:  string | null;
  legacyClaimCtaLabel: string | null;
  /** Former surnames and old emails the member added while signing up: private,
   *  shown so they can see what is kept, and never edited here. */
  declaredAnchors: { anchorTypeLabel: string; anchorValue: string }[];
  /** Current stored gender ('male'/'female'/'undisclosed'); falls back to
   *  'undisclosed' when unset, so the edit control always preselects a value. */
  gender: string;
  /** Whether the member opted gender into public visibility (checkbox state). */
  showGender: boolean;
  error?: string;
  /** One message per refused field, keyed by the field's form name. */
  fieldErrors?: Record<string, string>;
  avatarError?: string;
  /** Fixed-length edit slots (one per allowed link); empty slots carry blank
   *  label/url so the form always renders the full set of inputs. */
  linkSlots: MemberLinkView[];
}

export interface ProfileClubView {
  name: string;
  href: string;
}

/**
 * The vouch control on another member's profile. Present only for a viewer who
 * may actually give the vouch: a signed-in Tier 2 or Tier 3 member looking at a
 * living Tier 0 member who is not themselves and not under a board suspension.
 * Null for everyone else, because a member
 * is never handed a control and then refused when they use it.
 */
export interface VouchActionView {
  /** Where the form posts. */
  href: string;
  /** The submit button's label. */
  label: string;
  /** What the vouch does, read before the click rather than after it. */
  explanation: string;
}

/**
 * The outcome of a vouch, as the profile page reports it back to the voucher.
 *
 * The tone is shaped here rather than left to the template, and it is not
 * decoration: the site's green banner means the thing you asked for happened,
 * and a vouch has three different endings. It granted or extended a standing;
 * or nothing needed changing, which is neither a success nor a refusal; or it
 * was refused outright by the rate limit, which the page must not dress as a
 * success when the request was answered 429.
 */
export type VouchNoticeView = OutcomeNoticeView;

/**
 * What a vouch did, as a code rather than a sentence. It travels from the POST
 * to the profile page that follows it in the flash cookie, and the wording is
 * rebuilt here, so the sentence lives with the surface that shows it instead of
 * in a cookie.
 */
export type VouchOutcome =
  | 'granted'
  | 'extended'
  | 'no_change'
  | 'not_tier0'
  | 'rate_limited';

const VOUCH_OUTCOMES = new Set<string>([
  'granted', 'extended', 'no_change', 'not_tier0', 'rate_limited',
]);

/** Narrows an untrusted flash payload to an outcome this service can shape. */
export function isVouchOutcome(value: string): value is VouchOutcome {
  return VOUCH_OUTCOMES.has(value);
}

/**
 * Whether this member may give a vouch, tested the way the vouch itself tests
 * it: the paid tier the member actually holds, with no administrator
 * short-circuit. The tier predicates grant an administrator every tier
 * entitlement, on the governance rule that an administrator holds Tier 2 or
 * above; ActivePlayerService reads the tier grant instead and refuses anyone
 * who does not. Using the predicate here would render the control to an
 * administrator the vouch would then refuse, which is the one thing the surface
 * must never do. Where the governance rule holds, the two agree.
 */
function holdsVouchingTier(memberId: string): boolean {
  const tier = getTierStatus(memberId).tier_status;
  return tier === 'tier2' || tier === 'tier3';
}

/**
 * Whether a board suspension of this member still runs. The bylaws say a
 * suspended person is not a member meanwhile, so nobody can vouch for them; any
 * Active Player time they already hold stays. A restriction an administrator set
 * without the board carries no end date and does not count.
 */
function isUnderBoardSuspension(memberId: string): boolean {
  const row = memberDiscipline.readMember.get(memberId) as { restricted_until: string | null } | undefined;
  return row !== undefined && boardSuspensionRuns(row);
}

// One idea per sentence, and no claim the code does not keep. An administrator
// can correct a standing that should not have been given, so the promise here
// is that the voucher has no undo of their own, which is the part that is true.
const VOUCH_EXPLANATION =
  'You are a Tier 2 IFPA Organizer Member or Tier 3 IFPA Director, so you can vouch for this member to give them Active ' +
  'Player status. Active Player status carries Tier 1 IFPA Member benefits and a place on the Official IFPA ' +
  'Roster while it is current. It never changes their membership tier. Vouching takes effect at ' +
  'once and notifies them by email. You cannot undo it yourself once it is given.';

// The wording the user story fixes for a target the status does not apply to.
const VOUCH_NOT_TIER0_NOTICE =
  'No change needed - Active Player status applies only to Tier 0 Registered Members.';

const VOUCH_RATE_LIMITED_NOTICE =
  'You have reached the limit for vouches in a short period. Please try again later.';

/**
 * The sentence a voucher reads on the profile they land back on. The date comes
 * from the target's standing as it is now rather than from the vouch, so the
 * no-change case can state the later expiry that made the vouch redundant.
 */
function vouchOutcomeNotice(
  outcome: VouchOutcome,
  displayName: string,
  targetId: string,
): VouchNoticeView {
  if (outcome === 'not_tier0') {
    return { text: VOUCH_NOT_TIER0_NOTICE, tone: 'info' };
  }
  if (outcome === 'rate_limited') {
    return { text: VOUCH_RATE_LIMITED_NOTICE, tone: 'no' };
  }
  const expiresAt = getActivePlayerStatus(targetId).active_player_expires_at;
  // A granted or extended standing always carries a date. Nothing legitimate
  // reaches here without one, so the dateless form states the outcome alone
  // rather than printing an empty date.
  if (!expiresAt) return { text: 'Vouch recorded.', tone: 'ok' };
  const on = formatDateDisplay(expiresAt, { style: 'long' });
  if (outcome === 'granted') {
    return {
      text: `Vouch recorded. ${displayName} has Active Player status until ${on}.`,
      tone: 'ok',
    };
  }
  if (outcome === 'extended') {
    return {
      text: `Vouch recorded. ${displayName} now has Active Player status until ${on}.`,
      tone: 'ok',
    };
  }
  return {
    text: `No change needed. ${displayName} already has Active Player status until ${on}.`,
    tone: 'info',
  };
}

/** Whether the member holds an honor that keeps their page public for life. */
function isHonoree(row: { is_hof: number; is_bap: number }): boolean {
  return Boolean(row.is_hof) || Boolean(row.is_bap);
}

// What an anonymous viewer sees on the HoF/BAP exception is the honor record,
// not the profile: display name, country, avatar, honor badges, a bio holding no
// contact detail, the historical competition name, and the member-controlled competing-since year and
// results. Every other field below empties or nulls for that viewer, including
// the city and region in heroData, which the facts strip under the hero reads.
export interface PublicProfileContent {
  /** Member-visible: media crediting the member as a player; null otherwise. */
  playerMedia: EntityMediaBlock | null;
  playerMediaHeading: string;
  displayName: string;
  /** Member-visible; null for the anonymous HoF/BAP render. */
  city: string | null;
  country: string | null;
  /** Empty for the anonymous HoF/BAP render when it holds a contact detail. */
  bio: string;
  avatarThumbUrl: string | null;
  hofMember: boolean;
  bapMember: boolean;
  historicalPersonName: string | null;
  firstCompetitionYear: number | null;
  showCompetitiveResults: boolean;
  showFirstCompetitionYear: boolean;
  /** Whether the "Competing since" line renders: preference AND a year on file. */
  showCompetingSince: boolean;
  heroData: PlayerHeroData;
  eventGroups: PlayerEventGroup[];
  resultsHaveDetail: boolean;
  // Member-visible fields, null/false for the anonymous HoF/BAP render:
  // the login email when the owner opted in (email_visibility 'members' or
  // 'public'; contact fields never reach an unauthenticated page), and the
  // tier / Active Player badges (visible to logged-in members only).
  contactEmail: string | null;
  contactPhone: string | null;
  contactWhatsapp: string | null;
  /** wa.me chat link for the displayed number, or null when it has no digits. */
  contactWhatsappHref: string | null;
  tierBadgeText: string | null;
  isActivePlayer: boolean;
  /** 'Male' / 'Female' when the member opted gender into public visibility and
   *  the viewer is authenticated, else null. */
  genderLabel: string | null;
  /** Validated external links (max 3), shown to authenticated viewers only;
   *  empty for the anonymous HoF/BAP render. */
  links: MemberLinkView[];
  /** Current club affiliations (primary first), shown to authenticated viewers
   *  only; empty for the anonymous HoF/BAP render. */
  clubs: ProfileClubView[];
  /** Thumbnail preview of the member's uploaded media, shown to authenticated
   *  viewers only; empty for the anonymous HoF/BAP render. */
  media: ProfileMediaView;
  /** The Active Player vouch control, for a viewer who may give this member
   *  one; null for every other viewer, the anonymous render included. */
  vouch: VouchActionView | null;
  /** How the vouch this viewer has just given went; null on a plain read. */
  vouchNotice: VouchNoticeView | null;
}

/** Opens every refusal of a profile save that the photo alone caused. */
export const PHOTO_REFUSED_PREFIX = 'Your profile was not saved, because of the photo.';

/** Shown beside the photo when the photo service is down or too busy, so nothing was saved. */
export const PHOTO_SERVICE_UNAVAILABLE = `${PHOTO_REFUSED_PREFIX} We cannot process photos right now. `
  + 'Choose your photo again and press Save in a few minutes, or press Save now without it.';

/** Closes the refusal of anything else, since a browser never hands a chosen file back. */
export const CHOOSE_PHOTO_AGAIN = 'Choose your photo again before you press Save.';

/** The photo that came with a profile save, or why it could not be read. */
export type ProfilePhoto =
  | { buffer: Buffer; filename: string; uploaderIsAdmin: boolean }
  | { refusal: string };

export interface ProfileEditPageOptions {
  /** Form-level error banner. */
  error?: string;
  /** The photo's own refusal, shown beside the photo. */
  avatarError?: string;
  /** The refused save carried a photo, so `error` also asks for it again. */
  photoWasChosen?: boolean;
  /**
   * What the member just submitted, layered over the stored row. Supplied on a
   * validation or rate-limit re-render so the form returns their work; omitted
   * on a fresh GET, where the stored values are what belongs on the page.
   */
  submitted?: ProfileEditInput;
  /** One message per refused field, keyed by the field's form name, shown
   *  beside that field's input. */
  fieldErrors?: Record<string, string>;
}

export interface ProfileEditInput {
  bio: string;
  city: string;
  region: string;
  country: string;
  phone: string;
  whatsapp: string;
  emailVisibility: string;
  phoneVisible: string | string[];
  whatsappVisible: string | string[];
  searchable: string | string[];
  firstCompetitionYear: string;
  /** The date of birth as the form's three parts; assembled and validated on
   *  save, so the edit surface and the onboarding form accept the same thing. */
  birthDay: string;
  birthMonth: string;
  birthYear: string;
  showCompetitiveResults: string | string[];
  showFirstCompetitionYear: string | string[];
  /** Opt-in: when set, gender is shown to signed-in members on the profile,
   *  member search, and club rosters. */
  showGender: string | string[];
  /** One of male / female / undisclosed when changing the stored value; blank
   *  or unrecognized leaves the current value untouched (no clear-to-null). */
  gender: string;
  /** Label/URL pairs submitted by the edit form; blank pairs are dropped,
   *  non-blank pairs are validated before publication. */
  links: Array<{ label: string; url: string }>;
}

function normalizeText(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

// Text a person typed is cleaned before any rule reads it, so a required check
// refuses input that was only markup and a length limit counts what is stored.
function cleanText(val: unknown, shape: TextShape, fieldName: string): string {
  return typeof val === 'string' ? cleanUserText(val, shape, fieldName) : '';
}

// A stored value passed through the cleaner, for comparing against cleaned
// input. Values saved before cleaning existed may still carry what it removes;
// one the cleaner would refuse outright is compared as stored.
function asCleaned(stored: string | null, shape: TextShape): string | null {
  if (stored === null) return null;
  const result = sanitizeUserText(stored, shape);
  return result.status === 'ok' ? result.text : stored;
}

// WhatsApp is published as a chat link, and a wa.me address names its contact
// by international number in digits alone. Free text would put a value on the
// profile that cannot be dialled or linked, so the stored value has to reduce
// to a plausible international number: seven to fifteen digits once the
// punctuation people write numbers with is stripped. The member's own spelling
// is what the profile displays; the digits are only what the link is built from.
const WHATSAPP_MESSAGE =
  'WhatsApp must be an international phone number, for example +1 555 0100.';

export function whatsappDigits(value: string): string | null {
  const digits = value.replace(/[\s().+-]/g, '');
  return /^\d{7,15}$/.test(digits) ? digits : null;
}

/** What the person ticked on a form that gives them a role: show my email, show my WhatsApp. */
export interface ContactConsent {
  email: boolean;
  whatsapp: boolean;
}

export const NO_CONTACT_CONSENT: ContactConsent = { email: false, whatsapp: false };

/** Why a form was refused without the tick: what did not happen, why, and what to press next. */
export const CONTACT_CONSENT_REFUSAL = {
  createClub: 'Your club was not created, because your email is hidden and members need to be able to reach a club leader. '
    + 'Tick the box to show your email to signed-in members, then press Create Club again.',
  createEvent: 'Your event was not created, because your email is hidden and members need to be able to reach an event organizer. '
    + 'Tick the box to show your email to signed-in members, then press Create Event again.',
  volunteer: 'You are not a co-leader yet, because your email is hidden and members need to be able to reach a club leader. '
    + 'Tick the box to show your email to signed-in members, then press Volunteer to Co-lead This Club again.',
} as const;

export type ContactRole = 'club leader' | 'event organizer';

/** The box a form shows a member whose email is hidden; see the `contact-consent` partial. */
export interface ContactConsentView {
  emailLabel: string;
  emailTicked: boolean;
  /** The second box: only for a saved WhatsApp number that is hidden. */
  offersWhatsapp: boolean;
  whatsappTicked: boolean;
  error: string | null;
}

interface ContactSettingsRow {
  email_visibility: string;
  whatsapp: string | null;
  whatsapp_visible: number;
}

function contactSettings(memberId: string): ContactSettingsRow | undefined {
  return account.findContactSettingsById.get(memberId) as ContactSettingsRow | undefined;
}

// Only a number the pages can turn into a chat link is worth offering to show.
function hidesUsableWhatsapp(settings: ContactSettingsRow): boolean {
  return settings.whatsapp_visible !== 1 && settings.whatsapp !== null && whatsappDigits(settings.whatsapp) !== null;
}

/** Whether signed-in members can see this member's contact email. */
export function contactEmailShown(memberId: string): boolean {
  return contactSettings(memberId)?.email_visibility === 'members';
}

/**
 * The email choice is fixed at members-only while people may need to reach the
 * member: while they co-lead a club, or organize an event that was not canceled
 * and whose last day has not ended where it is.
 */
export function contactEmailLocked(memberId: string): boolean {
  if (clubLeaders.memberCoLeadsAnyClub.get(memberId) !== undefined) return true;
  const now = new Date();
  return (eventOrganizers.listLastDaysForMember.all(memberId, now.toISOString()) as Array<{
    end_date: string; time_zone: string | null;
  }>).some((e) => e.end_date >= dateInZone(now, e.time_zone));
}

/**
 * The box for a form that gives the member a role, holding what they ticked;
 * null when their email already shows, because then there is nothing to ask.
 */
export function contactConsentView(
  memberId: string, role: ContactRole, ticked: ContactConsent = NO_CONTACT_CONSENT, error: string | null = null,
): ContactConsentView | null {
  const settings = contactSettings(memberId);
  if (!settings || settings.email_visibility === 'members') return null;
  return {
    emailLabel: `Show my email to signed-in members, so they can reach me about the ${role === 'club leader' ? 'club' : 'event'}`,
    emailTicked: ticked.email,
    offersWhatsapp: hidesUsableWhatsapp(settings),
    whatsappTicked: ticked.whatsapp,
    error,
  };
}

/**
 * Inside the transaction that gives a member a role: true when members can
 * reach them, turning their own setting on if they agreed to it here. False
 * writes nothing, and the caller gives no role. Recorded as the edit of their
 * own profile that it is, naming the fields and never their values.
 */
export function agreeToContactInTx(memberId: string, consent: ContactConsent): boolean {
  const settings = contactSettings(memberId);
  if (settings?.email_visibility === 'members') return true;
  if (!settings || !consent.email) return false;
  const showWhatsapp = consent.whatsapp && hidesUsableWhatsapp(settings);
  account.showContactToMembers.run(showWhatsapp ? 1 : 0, new Date().toISOString(), 'member', memberId);
  auditProfileUpdate(memberId, showWhatsapp ? ['emailVisibility', 'whatsappVisible'] : ['emailVisibility']);
  return true;
}

/** Why somebody else cannot be given a role while their email is hidden, and what to ask them. */
export function contactHiddenRefusal(name: string, role: ContactRole): string {
  return `${name} was not added, because their email is hidden and members need to be able to reach ${role === 'club leader' ? 'a' : 'an'} ${role}. `
    + 'Ask them to open Edit Profile, set Contact email visibility to Members only and press Save. Then add them again.';
}

export interface PersonalDetailsFormFields {
  city: string; region: string; country: string; gender: string;
  birthDay: string; birthMonth: string; birthYear: string;
  yearValue: string; showCompetitiveResults: boolean;
}

// Spreading a caller's optional overrides straight over the stored values would
// let an absent field blank a present one, so the keys that were not supplied
// are dropped before the merge.
function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export interface SelectOption { value: string; label: string; selected: boolean }

// A picker never silently rewrites what is already stored. Migrated profiles
// carry whatever the legacy import wrote (a bare 'US' rather than the canonical
// name, for instance), and those values are not ours to change, so a stored
// value the list does not contain is offered as its own first option and stays
// selected until the member chooses otherwise.
function selectOptions(
  choices: ReadonlyArray<{ value: string; label: string }>,
  selected: string,
): SelectOption[] {
  const listed = choices.some((c) => c.value === selected);
  const all = selected && !listed ? [{ value: selected, label: selected }, ...choices] : choices;
  return all.map((c) => ({ ...c, selected: c.value === selected }));
}

// The country picker and the state, province or territory picker. A member only
// ever sees their own country's entries: the select is drawn with the chosen
// country's names alone, and hidden when no country is chosen or the chosen one
// has no list, so the form works without a script. Every entry is also drawn,
// inert, in a template the script reads, so choosing a country swaps the list
// at once with no save; each carries whether its country requires a pick.
//
// The region list is the whole vocabulary, so unlike the country picker it
// never re-offers a value it does not list: a refused entry offered back as
// its own option looks like the real one beside it, and choosing it submits
// the refused value again.
export interface RegionOption extends SelectOption {
  // The country picker's name for the entry's country, so the script can match
  // it against the chosen country.
  countryName: string;
  // Whether the entry's country requires a pick, so the script can mark the
  // select required for it.
  required: boolean;
}

export interface LocationPickers {
  countryOptions: SelectOption[];
  /** The chosen country's entries only, with the stored or submitted one selected. */
  regionOptions: RegionOption[];
  /** Every entry of every country with a list, for the script's template. */
  regionTemplateOptions: RegionOption[];
  regionFieldHidden: boolean;
  /** Whether the chosen country requires a pick, for the select's required attribute. */
  regionRequired: boolean;
}

export function locationPickers(country: string, region: string): LocationPickers {
  const countryOptions = selectOptions(countryNames().map((n) => ({ value: n, label: n })), country);
  const chosenCode = countryCode(country.trim()).toUpperCase();
  const wanted = region.trim().toLowerCase();
  const regionTemplateOptions = regionPickerEntries().map((s) => ({
    value: s.value,
    label: s.label,
    countryName: canonicalCountryName(s.countryCode) ?? s.countryCode,
    required: regionRequiredForCountry(s.countryCode),
    // A stored region is a bare code or a name, and a resubmitted pick carries
    // its country; either is matched within the member's own country.
    selected: s.countryCode === chosenCode && wanted !== '' && (
      s.value.toLowerCase() === wanted || s.code.toLowerCase() === wanted || s.label.toLowerCase() === wanted
    ),
  }));
  const regionOptions = regionTemplateOptions.filter((s) => countryCode(s.countryName).toUpperCase() === chosenCode);
  return {
    countryOptions,
    regionOptions,
    regionTemplateOptions: regionTemplateOptions.map((s) => ({ ...s, selected: false })),
    regionFieldHidden: regionOptions.length === 0,
    regionRequired: regionRequiredForCountry(country),
  };
}

// The month of birth is chosen by name rather than typed as a number, so a
// member cannot enter the day and the month the wrong way round whichever
// order their country writes dates in. The value stays the month number, which
// is what the stored date is assembled from.
export function birthMonthOptions(selectedMonth: string): SelectOption[] {
  return BIRTH_MONTH_NAMES.map((label, i) => {
    const value = String(i + 1);
    return { value, label, selected: value === selectedMonth };
  });
}

// Gender appears on cross-member surfaces (profile, search, roster) only when
// the member opted in (show_gender = 1) and a binary value is stored;
// 'undisclosed' publishes nothing. It is member-visible (Sensitivity 2), so an
// unauthenticated viewer never sees it, mirroring the opt-in contact fields.
function genderPublicLabel(
  gender: string | null,
  showGender: number,
  viewerAuthenticated: boolean,
): string | null {
  if (!viewerAuthenticated || showGender !== 1) return null;
  if (gender === 'male') return 'Male';
  if (gender === 'female') return 'Female';
  return null;
}

function resolveHistoricalName(row: MemberProfileRow): string | null {
  return row.historical_person_name &&
    row.historical_person_name.toLowerCase() !== row.display_name.toLowerCase()
    ? row.historical_person_name
    : null;
}


function buildMemberHeroData(
  row: MemberProfileRow,
  { withholdLocality = false }: { withholdLocality?: boolean } = {},
): PlayerHeroData {
  return {
    displayName:          row.display_name,
    honorificNickname:    row.historical_bap_nickname ?? undefined,
    isHof:                Boolean(row.is_hof),
    isBap:                Boolean(row.is_bap),
    isBoard:              Boolean(row.is_board),
    hofInductionYear:     row.historical_hof_induction_year ?? undefined,
    bapInductionYear:     row.historical_bap_induction_year ?? undefined,
    historicalPersonName: resolveHistoricalName(row),
    location:             withholdLocality
      ? personLocation(null, null, row.country)
      : personLocation(row.city, row.region, row.country),
    // No fallback to the linked historical record's first year. Clearing the
    // field is how a member hides the "Competing since" line, and the claim
    // merge has already copied the record's year onto their row, so a read-time
    // fallback would fire exactly when they clear it and put back the value
    // they just removed.
    firstCompetitionYear: row.first_competition_year,
    showFirstCompetitionYear: row.show_first_competition_year !== 0,
  };
}

function rowToContent(row: MemberProfileRow): OwnProfileContent {
  return {
    displayName:     row.display_name,
    bio:             row.bio,
    city:            row.city,
    region:          row.region,
    country:         row.country,
    phone:           row.phone,
    whatsapp:        row.whatsapp,
    emailVisibility: row.email_visibility,
    phoneVisible:    row.phone_visible === 1,
    whatsappVisible: row.whatsapp_visible === 1,
    searchable:      row.searchable === 1,
    isAdmin:         Boolean(row.is_admin),
    isHof:           Boolean(row.is_hof),
    isBap:           Boolean(row.is_bap),
    hasLegacyLink:      row.legacy_member_id !== null,
    hasHistoricalLink:  row.historical_person_id !== null,
    historicalPersonName: row.historical_person_name ?? null,
    historicalPersonHref: row.historical_person_id
      ? `/history/${encodeURIComponent(row.historical_person_id)}`
      : null,
    // Clear-to-hide, with no fallback to the linked historical record: this
    // shape also fills the edit form, so a fallback here would re-offer the
    // cleared year pre-filled and the member's next save would write it back.
    firstCompetitionYear: row.first_competition_year,
    showCompetitiveResults: row.show_competitive_results !== 0,
    // The stored preference, which is what the edit form's checkbox shows.
    showFirstCompetitionYear: row.show_first_competition_year !== 0,
    // Whether the "Competing since" line renders, which needs a year as well as
    // the preference: a member who cleared the year has nothing to print, and
    // rendering on the preference alone emits the label with a blank after it.
    showCompetingSince:
      row.show_first_competition_year !== 0 && row.first_competition_year != null,
    avatarThumbUrl:  buildAvatarUrl(row.avatar_thumb_key, row.avatar_media_id),
  };
}

/** `viewer` decides only where a teammate's name leads. */
function fetchEventGroups(viewer: PersonLinkViewer, row: MemberProfileRow): PlayerEventGroup[] {
  // Results an organizer uploaded name the member directly. They are added to
  // the archive's, never in place of it: a member's first result on this site
  // must not hide everything they placed before it.
  const ownRows = runSqliteRead('listResultsByMemberId', () =>
    account.listResultsByMemberId.all(row.id),
  ) as MemberResultRow[];
  let resultRows: MemberResultRow[] = [];

  let selfPersonId: string | null = null;
  if (row.legacy_member_id) {
    resultRows = runSqliteRead('listResultsByLegacyMemberId', () =>
      account.listResultsByLegacyMemberId.all(row.legacy_member_id),
    ) as MemberResultRow[];
    // Resolve the linked historical person so groupPlayerResults can suppress
    // this member from appearing as their own partner in results rows.
    const linked = runSqliteRead('findLinkedPersonByLegacyId', () =>
      publicPlayers.findLinkedPersonByLegacyId.get(row.legacy_member_id),
    ) as { person_id: string } | undefined;
    selfPersonId = linked?.person_id ?? null;
  }

  // Last, the claimed archival identity. A member who claimed a historical
  // person that never had an old-site account has no legacy id for the lookup
  // above, so without this their profile says they have no competitive results
  // while the archive holds them, and the claim page that persuaded them to
  // claim promised the opposite.
  //
  // Appended rather than inserted: each branch runs only when the one before it
  // found nothing, so this can add results to an empty section and can never
  // change what a member with a working account already sees. The person id is
  // the member's own, so unlike the account branch it needs no lookup to know
  // who to suppress from their own partner list.
  if (resultRows.length === 0 && row.historical_person_id) {
    resultRows = runSqliteRead('listResultsByPersonAnchor', () =>
      account.listResultsByPersonAnchor.all(row.historical_person_id),
    ) as MemberResultRow[];
    selfPersonId = row.historical_person_id;
  }

  // An uploaded result also carries the member's historical identity, so the
  // archive reads above can find it again: each result row counts once.
  const seen = new Set<string>();
  const merged: MemberResultRow[] = [];
  for (const r of [...ownRows, ...resultRows]) {
    const key = [
      r.event_id, r.discipline_name ?? '', r.placement,
      r.participant_display_name, r.participant_member_id ?? '', r.participant_person_id ?? '',
    ].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(r);
  }
  return withEventGalleries(
    groupPlayerResults(viewer, merged, { selfMemberId: row.id, selfPersonId: selfPersonId ?? row.historical_person_id ?? null }),
    (tag) => mediaService.getEntityGalleryHref(tag),
  );
}

function fetchMemberBySlug(slug: string): MemberProfileRow {
  const row = runSqliteRead('getOwnProfile', () =>
    account.findMemberBySlug.get(slug),
  ) as MemberProfileRow | undefined;
  if (!row) throw new NotFoundError(`Member not found: ${slug}`);
  return row;
}

/** A deceased member's record whose contact details have been cleared. */
function wasContactCleared(memberId: string): boolean {
  const row = account.findMemberForAdminRecord.get(memberId) as
    | { personal_data_purged_at: string | null; account_erased: number }
    | undefined;
  return row !== undefined && row.personal_data_purged_at !== null && row.account_erased === 0;
}

export type PurgeAccountPIIResult =
  | {
      status: 'purged';
      honorsPreserved: boolean;
      clearedLegacyMemberId: string | null;
      anchorsDeleted: number;
    }
  | { status: 'already_purged' }
  | { status: 'not_found' };

export type ScrubDeceasedMemberPIIResult =
  | { status: 'scrubbed'; anchorsDeleted: number }
  | { status: 'already_scrubbed' }
  | { status: 'already_purged' }
  | { status: 'not_deceased' }
  | { status: 'not_found' };

// The full member row shape both erasure primitives read before writing.
// fully_purged / contact_scrubbed come from the erasure_log ledger, which is
// the authority on applied erasure shapes; see the file-header pattern note.
type ErasureReadRow = {
  id: string;
  slug: string;
  is_hof: number;
  is_bap: number;
  is_deceased: number;
  legacy_member_id: string | null;
  historical_person_id: string | null;
  personal_data_purged_at: string | null;
  login_email: string | null;
  stripe_customer_id: string | null;
  fully_purged: number;
  contact_scrubbed: number;
};

// Erasure ids follow the audit-id convention: short, prefixed, collision-safe.
function newErasureLogId(): string {
  return `erasure_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

// What an erased outbox row's subject reads as afterwards. The column is NOT
// NULL and several registered templates render the member's own name into the
// subject, so the value is replaced rather than preserved. It stays readable
// because the admin email log renders it.
const ERASED_SUBJECT_PLACEHOLDER = '(subject removed on erasure)';
// The closing note on a held announcement's review when its author is erased.
const ANNOUNCEMENT_ERASED_NOTE = 'Closed on account erasure; the announcement was not sent.';

/**
 * Row-level PII erasure for a member whose grace period elapsed. Eligibility
 * (which members qualify, grace windows) is OperationsPlatformService's
 * decision; this method only performs the clearing, in one transaction:
 *
 *   - credentials and contact fields to NULL (purged branch of the members
 *     credential CHECK); location, birth date, and legacy metadata to NULL
 *   - identity placeholders anonymized, except for an honoree: a HoF/BAP honor
 *     is for life, so the row keeps everything the honoree's permanent public
 *     record is made of, which is slug, display_name, bio and country, and the
 *     honoree stays visible on the site whatever became of their account
 *   - legacy and historical-person links severed on the member row, and the
 *     claimed legacy_members row returns to the claimable pool. An honoree keeps
 *     both links and their claim: the links carry their historical competing
 *     name and their competition results, and releasing the claim would offer an
 *     honoree's old-site identity to somebody else
 *   - the imported club rows those links reached retired to former membership,
 *     a Yes still waiting on an administrator included, and the unclaimed
 *     leaderships the old account carried closed, so the person does not return
 *     to a roster or a club's leaders as somebody nobody holds. A row a living
 *     member now holds stays, and so do an honoree's, whose kept links go on
 *     hiding them; a leadership they had claimed stays hidden by its claimant
 *   - every declared identity anchor deleted
 *   - every external link on their profile deleted, an honoree's included: a
 *     link is personal data and no part of the record the honor keeps
 *   - one member.pii_purged audit row recording what was cleared
 *   - member-authored free text redacted wherever it lives outside the audit
 *     ledger: contact-request text, the note an administrator sent an
 *     announcement back with on its closed review, and the club insight notes left in the
 *     onboarding wizard (the text clears, the evidence row survives). The one
 *     deliberate exception is the note a donor wrote alongside a gift, which is
 *     the gift's own meaning rather than correspondence and is retained: this
 *     method touches no payment or subscription row at all
 *   - outbound mail addressed to them scrubbed: recipient address and rendered
 *     body to NULL, subject replaced (the column is NOT NULL and several
 *     templates render the member's name into it). The member link survives,
 *     which is what keeps the table's addressing CHECK satisfied
 *   - one erasure_log row (account_pii_purge) so backup restores re-apply
 *     the erasure
 *
 * Before that transaction, the copies held by outside providers go: every
 * customer record the payment provider holds for the member (it keeps the
 * transaction records the law requires), and their address on the mail
 * provider's suppression list. A failure of either throws with nothing written,
 * so the row stays eligible and the next run retries it.
 *
 * Runs on never-erased rows and on deceased-contact-scrubbed rows (the full
 * purge upgrades a scrub when a scrubbed account is later deleted).
 * Idempotent: a fully purged row returns 'already_purged' without writes.
 */
async function purgeAccountPII(memberId: string): Promise<PurgeAccountPIIResult> {
  const row = memberPurge.readForPurge.get(memberId) as ErasureReadRow | undefined;
  if (!row) return { status: 'not_found' };
  if (row.fully_purged) return { status: 'already_purged' };

  const stripeCustomerDeleted = await deletePaymentCustomers(memberId, row.stripe_customer_id);
  const sesSuppressionLifted = row.login_email !== null;
  if (row.login_email) {
    await getCommunicationService().liftAddressSuppression(row.login_email);
  }

  const honorsPreserved = Boolean(row.is_hof) || Boolean(row.is_bap);
  const preserveFlag = honorsPreserved ? 1 : 0;
  const now = new Date().toISOString();
  const placeholderName = 'Deleted Member';
  // Slug derives from the member id so the placeholder is unique and the
  // member's chosen slug returns to the available pool. An honoree keeps their
  // own slug instead, so the placeholder goes unused for them.
  const placeholderSlug = `removed_${memberId.replace(/[^a-zA-Z0-9]/g, '').slice(-16).toLowerCase()}`;

  return transaction(() => {
    const res = memberPurge.purgeRow.run(
      preserveFlag, preserveFlag, preserveFlag, preserveFlag,
      placeholderName,
      preserveFlag, placeholderName,
      preserveFlag, 'deleted member',
      preserveFlag, placeholderSlug,
      now, now, 'operations_purge',
      memberId,
    );
    if (res.changes === 0) return { status: 'already_purged' as const };

    // An honoree keeps their claim on the legacy account: the honor is for life,
    // so their old-site identity is never returned to the pool where another
    // person could claim it.
    if (row.legacy_member_id && !honorsPreserved) {
      legacyMembers.clearClaim.run(row.legacy_member_id);
    }
    // The links just cleared were what kept their imported club rows off the
    // rosters and out of the leaders, so the rows are retired. An honoree's
    // links stay, and still do.
    const clubRowsRetired = honorsPreserved ? 0 : legacyPersonClubAffiliations.retireRosterRowsForErasedAnchors.run(
      now, 'operations_purge',
      row.legacy_member_id, row.legacy_member_id, row.historical_person_id, row.historical_person_id,
    ).changes;
    const clubLeadershipsClosed = honorsPreserved ? 0 : clubBootstrapLeaders.supersedeProvisionalForErasedAccount.run(
      now, 'operations_purge', row.legacy_member_id,
    ).changes;
    const anchors = declaredAnchors.deleteAllForMember.run(memberId);
    // Their own sites and social profiles lead straight back to the person. An
    // honoree's go too, because their page is still shown after the erasure.
    const links = memberLinks.deleteAllForMember.run(memberId);
    // Their mailing-list subscriptions, bounce and complaint state included, are
    // personal data with nothing a record needs to keep, so the rows go.
    mailingListSubscriptions.deleteAllForMember.run(memberId);
    // Member-authored contact-request free text lives in work_queue_items, not
    // the audit ledger, so erasure must redact it here, with any note an
    // announcement of theirs was sent back with.
    workQueue.scrubTextForMember.run(now, memberId, memberId);
    // An administrator's direct questions and the member's answers are
    // owner-and-admin private content. Subject, body and note all clear; the
    // rows stay so the queue item's trail keeps its shape.
    memberMessages.scrubTextForMember.run(now, memberId);
    // What they wrote when reporting someone else's media. The report itself
    // stays, because it is what justifies a decision already taken, but their
    // own words go with everything else they authored.
    mediaFlags.scrubTextForMember.run(now, memberId);
    // The club insight notes the member left in the onboarding wizard are
    // member-authored free text too. The text clears; the row stays, so the
    // club evidence trail keeps its shape without keeping their words.
    const insightNotes = clubInsightNotes.clearNotesForMember.run(memberId);
    // Likewise the note on any report they made that a club is no longer
    // active: the words go, the report row stays.
    const reportNotes = clubMemberReports.clearNotesForMember.run(now, 'operations_purge', memberId);
    // Answers still held from an unfinished wizard can carry a note too.
    memberOnboarding.clearHeldAnswersForMember.run(now, 'operations_purge', memberId);
    // Their held announcements go: nothing of theirs is sent after erasure, so
    // any review still open is closed first, and the rows, which hold their
    // own words, are deleted. What was already sent stays on the archive below.
    workQueue.closeOpenAnnouncementReviewsForMember.run(
      now, ANNOUNCEMENT_ERASED_NOTE, now, 'operations_purge', memberId,
    );
    memberAnnouncements.deleteForMember.run(memberId);
    // Anything they broadcast in IFPA's name stays exactly as it was sent,
    // subject, body and sending identity alike: it is a record of what went out,
    // and a group-backed list's archive is the group's own discussion, which a
    // departure does not unwrite. What goes is the link back to them, so an
    // erased account is no longer identifiable as its author.
    const archivesUnlinked = emailArchives.clearSenderForMember.run(now, memberId);
    // Every message the platform addressed to them: the address, the rendered
    // body, and the subject, which several templates fill with their name.
    const outboxRows = outbox.scrubForMember.run(
      ERASED_SUBJECT_PLACEHOLDER, now, memberId, ERASED_SUBJECT_PLACEHOLDER,
    );
    erasureLog.insert.run(newErasureLogId(), now, 'operations_purge', memberId, 'account_pii_purge');

    appendAuditEntry({
      actionType:    'member.pii_purged',
      actorType:     'system',
      actorMemberId: null,
      entityType:    'member',
      entityId:      memberId,
      reasonText:    null,
      metadata: {
        honors_preserved:             honorsPreserved,
        // An honoree keeps both archival links, so the ledger records nothing
        // cleared rather than naming links that are still on the row.
        cleared_legacy_member_id:     honorsPreserved ? null : row.legacy_member_id,
        cleared_historical_person_id: honorsPreserved ? null : row.historical_person_id,
        imported_club_rows_retired:   clubRowsRetired,
        imported_leaderships_closed:  clubLeadershipsClosed,
        anchors_deleted:              anchors.changes,
        links_deleted:                links.changes,
        club_insight_notes_cleared:   insightNotes.changes,
        club_report_notes_cleared:    reportNotes.changes,
        outbox_rows_scrubbed:         outboxRows.changes,
        email_archives_unlinked:      archivesUnlinked.changes,
        stripe_customer_deleted:      stripeCustomerDeleted,
        ses_suppression_lifted:       sesSuppressionLifted,
      },
    });

    return {
      status:                'purged' as const,
      honorsPreserved,
      clearedLegacyMemberId: honorsPreserved ? null : row.legacy_member_id,
      anchorsDeleted:        anchors.changes,
    };
  });
}

/**
 * Deletes every customer record the payment provider holds for a member: the
 * one on their member row, and any other a recurring gift opened (two overlapping
 * checkouts can each open one). Returns whether there was any. One the provider
 * no longer holds counts as deleted, so a run that failed part way can be
 * repeated from the start.
 */
async function deletePaymentCustomers(memberId: string, memberCustomerId: string | null): Promise<boolean> {
  const giftRows = memberPurge.listGiftCustomerIds.all(memberId) as { stripe_customer_id: string }[];
  const customerIds = new Set(giftRows.map((gift) => gift.stripe_customer_id));
  if (memberCustomerId) customerIds.add(memberCustomerId);
  for (const customerId of customerIds) {
    await getPaymentAdapter().deleteCustomer(customerId);
  }
  return customerIds.size > 0;
}

/**
 * Row-level contact erasure for a deceased member whose grace period elapsed.
 * Narrower than the full purge: a deceased member's record keeps honoring
 * their contributions, so identity (real name, display name, bio, slug),
 * locale (city, region, country), honor flags, and the legacy and
 * historical-person links all stay. In one transaction:
 *
 *   - credentials, phone, whatsapp, legacy contact email, street address and
 *     postal code, gender, and birth date to NULL; personal_data_purged_at set
 *     (the members credential CHECK requires it once credentials are NULL)
 *   - every declared identity anchor deleted (member-asserted personal data,
 *     including declared old emails)
 *   - outbound mail addressed to them scrubbed on the same terms as the full
 *     purge: contact data is exactly what this scrub exists to clear, and
 *     nothing about preserving identity requires keeping their mailbox
 *   - one member.deceased_pii_scrubbed audit row
 *   - one erasure_log row (deceased_contact_scrub) so backup restores
 *     re-apply the erasure
 *
 * Before that transaction, the copies of their contact data held by outside
 * providers go: every customer record the payment provider holds for them (it
 * keeps the transaction records the law requires, and the deceased marking has
 * already ended any recurring gift), and their address on the mail provider's
 * suppression list. A failure of either throws with nothing written, so the
 * next run retries.
 *
 * Guarded to is_deceased rows. Idempotent: an already-scrubbed row returns
 * 'already_scrubbed'; a fully purged row returns 'already_purged' because the
 * full purge supersedes the scrub.
 */
async function scrubDeceasedMemberPII(memberId: string): Promise<ScrubDeceasedMemberPIIResult> {
  const row = memberPurge.readForPurge.get(memberId) as ErasureReadRow | undefined;
  if (!row) return { status: 'not_found' };
  if (row.fully_purged) return { status: 'already_purged' };
  if (row.contact_scrubbed) return { status: 'already_scrubbed' };
  if (!row.is_deceased) return { status: 'not_deceased' };

  const stripeCustomerDeleted = await deletePaymentCustomers(memberId, row.stripe_customer_id);
  const sesSuppressionLifted = row.login_email !== null;
  if (row.login_email) {
    await getCommunicationService().liftAddressSuppression(row.login_email);
  }

  const now = new Date().toISOString();
  return transaction(() => {
    const res = memberPurge.scrubDeceasedRow.run(now, now, 'operations_purge', memberId);
    if (res.changes === 0) return { status: 'already_scrubbed' as const };

    const anchors = declaredAnchors.deleteAllForMember.run(memberId);
    // Contact-request free text is contact PII; redact it on the deceased scrub,
    // with any note an announcement of theirs was sent back with.
    workQueue.scrubTextForMember.run(now, memberId, memberId);
    // An administrator's questions and the member's answers are private content
    // about them; the deceased scrub clears the words and keeps the rows.
    memberMessages.scrubTextForMember.run(now, memberId);
    // Anything they wrote reporting another member's media goes the same way.
    mediaFlags.scrubTextForMember.run(now, memberId);
    // A held announcement is never sent for someone who has died: its review
    // closes, and the words of anything unsent clear while the rows stay.
    workQueue.closeOpenAnnouncementReviewsForMember.run(
      now, ANNOUNCEMENT_ERASED_NOTE, now, 'operations_purge', memberId,
    );
    memberAnnouncements.clearOpenTextForMember.run(now, memberId);
    // Same treatment for the wizard's club insight notes: the words go, the
    // evidence row stays.
    const insightNotes = clubInsightNotes.clearNotesForMember.run(memberId);
    const reportNotes = clubMemberReports.clearNotesForMember.run(now, 'operations_purge', memberId);
    memberOnboarding.clearHeldAnswersForMember.run(now, 'operations_purge', memberId);
    // Outbound mail is contact data: the address it was sent to and the body
    // that was rendered for them. This scrub keeps identity, but nothing about
    // identity requires keeping their mailbox or the messages sent to it.
    const outboxRows = outbox.scrubForMember.run(
      ERASED_SUBJECT_PLACEHOLDER, now, memberId, ERASED_SUBJECT_PLACEHOLDER,
    );
    erasureLog.insert.run(newErasureLogId(), now, 'operations_purge', memberId, 'deceased_contact_scrub');

    appendAuditEntry({
      actionType:    'member.deceased_pii_scrubbed',
      actorType:     'system',
      actorMemberId: null,
      entityType:    'member',
      entityId:      memberId,
      reasonText:    null,
      metadata: {
        anchors_deleted:            anchors.changes,
        club_insight_notes_cleared: insightNotes.changes,
        club_report_notes_cleared:  reportNotes.changes,
        outbox_rows_scrubbed:       outboxRows.changes,
        stripe_customer_deleted:    stripeCustomerDeleted,
        ses_suppression_lifted:     sesSuppressionLifted,
      },
    });

    return { status: 'scrubbed' as const, anchorsDeleted: anchors.changes };
  });
}

/** The onboarding personal-details answer, as posted. */
export interface PersonalDetailsInput {
  city?: unknown; region?: unknown; country?: unknown;
  birthDay?: unknown; birthMonth?: unknown; birthYear?: unknown;
  gender?: unknown; yearValue?: unknown;
  showCompetitiveResults?: unknown;
}

export const memberService = {
  purgeAccountPII,
  scrubDeceasedMemberPII,
  regionRequiredForCountry,

  getOwnProfile(
    slug: string,
    opts?: {
      query?: string;
      notice?: string;
      clubActionNotice?: OutcomeNoticeView | null;
      ip?: string;
    },
  ): PageViewModel<OwnProfileContent> {
    const row = fetchMemberBySlug(slug);
    // The owner's own profile exists only once they are a member.
    const eventGroups = fetchEventGroups({ isMember: true }, row);
    const playerMedia = buildPlayerMediaView(slug, row.display_name);
    const heroData = buildMemberHeroData(row);
    const query = opts?.query;
    // The authenticated owner is the search actor; the per-member quota and the
    // audit row key on their id.
    const searchResult =
      query !== undefined && query !== ''
        ? this.searchMembers(query, { actorMemberId: row.id, ip: opts?.ip ?? 'unknown' })
        : null;
    const search: SearchBlockView = {
      formAction: `/members/${slug}`,
      query: searchResult?.query ?? '',
      results: searchResult?.results ?? [],
      hasMore: searchResult?.hasMore ?? false,
      tooShort: searchResult?.tooShort ?? false,
      rateLimited: searchResult?.rateLimited ?? false,
      retryAfterSeconds: searchResult?.retryAfterSeconds ?? null,
      hasQuery: searchResult !== null,
    };
    return {
      seo:  { title: row.display_name, fullTitle: `IFPA Member ${row.display_name}` },
      page: {
        sectionKey: 'members',
        pageKey: 'member_profile',
        title: 'My Profile',
        // The only caller is the profile-updated flash, which reports an edit
        // that was saved, so the notice takes the success tone.
        ...(opts?.notice ? { notice: opts.notice, noticeTone: 'ok' as const } : {}),
        ...searchRefusalMeta(search),
      },
      content: {
        ...rowToContent(row),
        genderLabel: genderPublicLabel(row.gender, row.show_gender, true),
        heroData,
        editProfileHref: `/members/${slug}/edit`,
        profileBase: `/members/${slug}`,
        eventGroups,
        resultsHaveDetail: resultsHaveDetail(eventGroups),
        actions:      memberActionService.collectFor({ memberId: row.id, slug }),
        membership:   buildTierStatusView(row.id, slug),
        identity:     buildIdentityLinkView(row.id, slug),
        posts:        buildOwnPostsView(row.id, slug),
        search,
        myClubs:      buildMyClubsView(row.id, slug),
        myEvents:     buildMyEventsView(row.id, slug),
        media:        buildOwnProfileMediaView(row.id, slug),
        playerMedia:  playerMedia.media,
        playerMediaHeading: playerMedia.heading,
        memberSlug:   slug,
        links:        buildMemberLinksView(row.id),
        ...(opts?.clubActionNotice ? { clubActionNotice: opts.clubActionNotice } : {}),
      },
    };
  },

  /**
   * Read-only profile of another member. Viewer-aware (the one shaping
   * input this service takes besides ownership): an anonymous viewer may
   * see only the explicit HoF/BAP public exception; an authenticated
   * member may view any member profile. That exception publishes the honor
   * record, not the profile: an anonymous viewer sees display name, country,
   * avatar, honor badges, bio, the historical competition name, and the
   * member-controlled competing-since year and results, and nothing else. A bio
   * holding a contact detail is withheld from that viewer. Once an honoree
   * deletes their account, a signed-in member sees that same honor record,
   * with the bio whole.
   * Per-field gates: city, the hero's city and region, and the member's
   * external links are member-visible only; the login email appears only to
   * authenticated viewers of members who opted in (email_visibility
   * 'members'); phone and WhatsApp each render to authenticated viewers on
   * their own opt-in; tier and Active Player badges are member-visible only;
   * competition results honor show_competitive_results. No payment, audit, or
   * edit surfaces.
   * Returns null when the viewer may not see this member (caller 404s or
   * requires auth).
   *
   * The viewer's own member id is the one thing here that is not a privacy
   * gate: it decides whether this page offers the Active Player vouch, which
   * only a Tier 2 or Tier 3 member may give and only to a Tier 0 member who is
   * not themselves. `vouchOutcome` is the result of the vouch the viewer has
   * just given, carried across the redirect by the controller and rendered as
   * the page notice.
   */
  getMemberProfilePage(
    slug: string,
    viewer: { authenticated: boolean; memberId?: string | null },
    opts?: { vouchOutcome?: VouchOutcome },
  ): PageViewModel<PublicProfileContent> | null {
    const row = fetchMemberBySlug(slug);
    // A profile page exists only once its owner is a member: an account still
    // pending in the onboarding wizard has no profile for any viewer, admins
    // included, and the null return is indistinguishable from an unknown slug,
    // so pending accounts are not enumerable here.
    if (!memberOnboardingService.isOnboardingComplete(row.id)) return null;
    const isHof = Boolean(row.is_hof);
    const isBap = Boolean(row.is_bap);
    if (!viewer.authenticated && !isHof && !isBap) return null;
    // An honoree's page outlives their account, and they can no longer sign in
    // to hide anything on it, so what only members could see goes with the
    // account.
    const showsMemberDetails = viewer.authenticated && row.deleted_at === null;

    const eventGroups = row.show_competitive_results !== 0
      ? fetchEventGroups({ isMember: viewer.authenticated }, row)
      : [];
    // The facts strip under the hero is the only place a locality renders on
    // this page, and it reads heroData, so gating content.city alone would
    // change nothing on screen. City and region are member-only: the honor
    // exception publishes the honor record, whose location is the country and
    // nothing finer.
    const heroData = buildMemberHeroData(row, { withholdLocality: !showsMemberDetails });
    // Media crediting the member is member-visible like their uploads: the
    // honor exception publishes the honor record and bio and nothing more.
    const playerMedia = showsMemberDetails ? buildPlayerMediaView(slug, row.display_name) : null;

    const contactEmail =
      showsMemberDetails && row.email_visibility !== 'private'
        ? row.login_email
        : null;
    // Phone and WhatsApp are opt-in per field and never reach an
    // unauthenticated viewer.
    const contactPhone =
      showsMemberDetails && row.phone_visible === 1 ? row.phone : null;
    const contactWhatsapp =
      showsMemberDetails && row.whatsapp_visible === 1 ? row.whatsapp : null;
    // The number the member typed is what shows; the link is built from its
    // digits, because wa.me addresses a contact by digits alone. A stored value
    // predating the format rule may not reduce to a number, and then it renders
    // as text rather than as a link that would not open a chat.
    const contactWhatsappHref = contactWhatsapp
      ? (whatsappDigits(contactWhatsapp) ? `https://wa.me/${whatsappDigits(contactWhatsapp)}` : null)
      : null;
    const tierStatus = getTierStatus(row.id).tier_status;
    const tierBadgeText = showsMemberDetails ? TIER_BADGE_TEXT[tierStatus] : null;
    const isActivePlayer = showsMemberDetails
      ? getActivePlayerStatus(row.id).is_active_player === 1
      : false;

    // Who may vouch, and for whom: a signed-in Tier 2 or Tier 3 member, for a
    // living Tier 0 member other than themselves. Active Player status applies to
    // Tier 0 alone, so offering the control anywhere else would promise a
    // change the vouch would refuse to make. Nor can anyone vouch for a member
    // while a board suspension of theirs runs. A pending account never reaches
    // here, because the early return above gives it no profile at all.
    const viewerMemberId = showsMemberDetails ? (viewer.memberId ?? null) : null;
    const vouch: VouchActionView | null =
      viewerMemberId && viewerMemberId !== row.id
        && tierStatus === 'tier0' && row.is_deceased !== 1
        && holdsVouchingTier(viewerMemberId)
        && !isUnderBoardSuspension(row.id)
        ? {
          href: `/members/${encodeURIComponent(slug)}/vouch`,
          label: 'Vouch for This Member',
          explanation: VOUCH_EXPLANATION,
        }
        : null;

    return {
      seo:  { title: row.display_name, fullTitle: `IFPA Member ${row.display_name}` },
      page: { sectionKey: 'members', pageKey: 'member_public_profile', title: row.display_name },
      navigation: { contextLinks: [] },
      content: {
        displayName:    row.display_name,
        city:           showsMemberDetails ? row.city : null,
        country:        row.country,
        bio:            viewer.authenticated || !textHasContactDetail(row.bio ?? '') ? row.bio : '',
        avatarThumbUrl: buildAvatarUrl(row.avatar_thumb_key, row.avatar_media_id),
        hofMember:      isHof,
        bapMember:      isBap,
        historicalPersonName: resolveHistoricalName(row),
        firstCompetitionYear: row.first_competition_year,
        showCompetitiveResults: row.show_competitive_results !== 0,
        showFirstCompetitionYear: row.show_first_competition_year !== 0,
        showCompetingSince:
          row.show_first_competition_year !== 0 && row.first_competition_year != null,
        heroData,
        eventGroups,
        resultsHaveDetail: resultsHaveDetail(eventGroups),
        contactEmail,
        contactPhone,
        contactWhatsapp,
        contactWhatsappHref,
        tierBadgeText,
        isActivePlayer,
        genderLabel:    genderPublicLabel(row.gender, row.show_gender, showsMemberDetails),
        links:          showsMemberDetails ? buildMemberLinksView(row.id) : [],
        clubs:          showsMemberDetails ? buildPublicProfileClubsView(row.id) : [],
        media:          showsMemberDetails
          ? buildMemberMediaView(row.id, slug)
          : { galleries: [], allMediaHref: null, hasContent: false },
        playerMedia:    playerMedia ? playerMedia.media : null,
        playerMediaHeading: playerMedia ? playerMedia.heading : '',
        vouch,
        vouchNotice: opts?.vouchOutcome
          ? vouchOutcomeNotice(opts.vouchOutcome, row.display_name, row.id)
          : null,
      },
    };
  },

  /**
   * A Tier 2 or Tier 3 member's vouch, given from the profile of the member it
   * is for.
   *
   * The slug is resolved here rather than in the controller, and a target whose
   * onboarding is unfinished is refused exactly as the profile read refuses it:
   * an account with no profile for any viewer cannot be vouched for through
   * one, and the not-found answer keeps a pending account unenumerable. An
   * honoree's page outlives the account, so its slug still resolves after the
   * account is deleted or its owner has died; there is no standing left to give
   * then, and the answer is the same. It is the same while a board suspension
   * runs, because a suspended person is not a member until it ends. Every
   * rule of the vouch itself belongs to ActivePlayerService and is delegated to
   * unchanged; what comes back is the outcome as a code, so the controller
   * hands it to the flash cookie without reading domain state.
   */
  vouchForActivePlayer(voucherMemberId: string, targetSlug: string): VouchOutcome {
    const row = fetchMemberBySlug(targetSlug);
    if (row.deleted_at !== null || row.is_deceased === 1 || !memberOnboardingService.isOnboardingComplete(row.id)
      || isUnderBoardSuspension(row.id)) {
      throw new NotFoundError(`Member not found: ${targetSlug}`);
    }
    const result = applyVouch(voucherMemberId, row.id, null);
    if (result.status === 'granted') return 'granted';
    if (result.status === 'extended') return 'extended';
    // The voucher's own repeat reads as their first vouch did; a standing that
    // already held from someone else's act reads as no change needed.
    if (result.status === 'own_repeat') return result.first;
    if (result.status === 'already_held') return 'no_change';
    // The two no-op reasons that mean the target is not Tier 0 read the same to
    // the voucher: the one the pre-transaction check caught, and the one a tier
    // upgrade landing mid-vouch caught inside it.
    return result.reason === 'no_shorten' ? 'no_change' : 'not_tier0';
  },

  /**
   * The confirmation a member reads before deleting their own account.
   *
   * It exists to make the irreversible parts visible before the fact: the media
   * goes now and restoring does not bring it back, and a recurring gift ends
   * with the account. An
   * administrator sees why they are refused and where the role is handed over,
   * instead of a control that fails when they use it.
   */
  getAccountDeletionPage(
    slug: string,
    opts: {
      notice?: AccountDeletionNotice;
      /** The message refusing a form the page could not read. */
      refusal?: string;
    } = {},
  ): PageViewModel<AccountDeletionContent> {
    const row = fetchMemberBySlug(slug);
    const isAdministrator = row.is_admin === 1;
    const mediaCount = isAdministrator
      ? 0
      : account.listOwnedMediaForDeletion.all(row.id).length;
    const hasRecurringDonation = isAdministrator
      ? false
      : recurringDonationSubscriptions.listActiveByMember.all(row.id).length > 0;
    return {
      seo:  { title: 'Delete Account', noindex: true },
      page: { sectionKey: 'members', pageKey: 'member_delete_account', title: 'Delete Account' },
      content: {
        memberKey:      slug,
        formAction:     `/members/${slug}/delete`,
        cancelHref:     `/members/${slug}`,
        graceDays:      readIntConfig('member_cleanup_grace_days', 90),
        mediaCount,
        hasMedia:       mediaCount > 0,
        hasRecurringDonation,
        isHonoree: isHonoree(row),
        isAdministrator,
        adminRolesHref: '/admin/admin-roles',
        notice: opts.refusal
          ? { text: opts.refusal, tone: 'no' }
          : opts.notice
            ? {
              text: ACCOUNT_DELETION_NOTICES[opts.notice],
              tone: opts.notice === 'already_deleted' ? 'info' : 'no',
            }
            : null,
      },
    };
  },

  /**
   * What a member sees immediately after deleting their account. It is a page
   * rather than a redirect because every member surface answers not-found for
   * them from this moment, so there is nowhere to send them.
   */
  getAccountDeletionDonePage(graceDays: number): PageViewModel<AccountDeletionDoneContent> {
    return {
      seo:  { title: 'Account Deleted', noindex: true },
      page: { sectionKey: 'members', pageKey: 'member_delete_account_done', title: 'Account Deleted' },
      content: { graceDays, homeHref: '/' },
    };
  },

  getProfileEditPage(
    slug: string,
    opts: ProfileEditPageOptions = {},
  ): PageViewModel<ProfileEditContent> {
    const { fieldErrors, avatarError, submitted } = opts;
    const error = opts.error && opts.photoWasChosen ? `${opts.error} ${CHOOSE_PHOTO_AGAIN}` : opts.error;
    const row = fetchMemberBySlug(slug);
    // The pickers and the region-required marker follow what the member just
    // chose, not what is stored, so a re-render after a validation error shows
    // the country they picked with that country's own region control.
    const effectiveCountry = submitted ? normalizeText(submitted.country) : (row.country ?? '');
    const effectiveRegion  = submitted ? normalizeText(submitted.region)  : (row.region ?? '');
    // Same rule for the date: a re-render after a validation error shows the
    // parts the member typed, so the one they need to correct is in front of
    // them rather than replaced by what is still stored.
    const effectiveBirth = submitted
      ? {
          day:   normalizeText(submitted.birthDay),
          month: normalizeText(submitted.birthMonth),
          year:  normalizeText(submitted.birthYear),
        }
      : splitBirthDateParts(row.birth_date);
    const cta = buildIdentityCta(
      slug,
      row.legacy_member_id !== null,
      row.historical_person_id !== null,
    );
    const emailVisibilityLocked = contactEmailLocked(row.id);
    return {
      seo:  { title: 'Edit Profile' },
      page: { sectionKey: 'members', pageKey: 'member_profile_edit', title: 'Edit Profile' },
      navigation: {
        contextLinks: [{ label: 'Back to My Profile', href: `/members/${slug}` }],
      },
      content: {
        ...rowToContent(row),
        ...locationPickers(effectiveCountry, effectiveRegion),
        memberKey: slug,
        loginEmail: row.login_email,
        profileUrl: `/members/${slug}`,
        birthDay:   effectiveBirth.day,
        birthMonth: effectiveBirth.month,
        birthYear:  effectiveBirth.year,
        birthMonthOptions: birthMonthOptions(effectiveBirth.month),
        firstCompetitionYearMax: firstCompetitionYearMax(),
        emailVisibilityLocked,
        bioIsPublic: isHonoree(row),
        legacyClaimCtaHref:  cta?.href  ?? null,
        legacyClaimCtaLabel: cta?.label ?? null,
        declaredAnchors: identityAccessService.listDeclaredAnchors(row.id),
        // Defaults to undisclosed so the edit control preselects a real value
        // even before the member has made an explicit choice.
        gender: row.gender ?? 'undisclosed',
        showGender: row.show_gender !== 0,
        // A validation error must hand the member back their own work. Without
        // this the form re-renders from the stored row, so one bad URL silently
        // discards the rewritten bio, the changed location and both visibility
        // toggles, and the member is told only about the URL.
        ...submittedOverlay(submitted),
        // A locked control posts nothing, so the page shows what the save keeps.
        ...(emailVisibilityLocked ? { emailVisibility: 'members' } : {}),
        error,
        fieldErrors,
        avatarError,
        linkSlots: submitted
          ? submittedLinkSlots(submitted.links)
          : buildMemberLinkSlots(row.id),
      },
    };
  },

  /**
   * Returns the fields this write moves, each with its value before and after.
   *
   * `preview` runs every rule and every comparison and then stops without
   * writing, which is what the administrator's confirmation screen renders. It
   * is the same code path as the commit rather than a second one, so a
   * confirmation can never promise a change the commit would refuse.
   *
   * `photo` is the new avatar the member's own save carried. It is judged only
   * once every other field has passed, and it lands in the same transaction as
   * them; a photo that is refused throws ProfilePhotoRefusedError, one the photo
   * service cannot process throws ImageProcessingError, one that photo storage
   * will not take throws PhotoStorageUnavailableError, and none of them saves
   * anything.
   */
  async updateOwnProfile(
    slug: string,
    input: ProfileEditInput,
    actor: ProfileWriteActor = { kind: 'self' },
    opts: { preview?: boolean; photo?: ProfilePhoto } = {},
  ): Promise<ProfileFieldChange[]> {
    const row = fetchMemberBySlug(slug);
    // Per-member edit throttle; admins are exempt. An administrator correcting
    // somebody else's record is not throttled either: the throttle exists to
    // bound one member's own editing, and the correction is already bounded by
    // being an administrator act on the audit log.
    //
    // A save that changes nothing (most often the same form submitted twice)
    // spends no slot and reports the first save's success, even for a member
    // who is out of edits. The slot is taken only once the save is known to
    // move something, or before the network check of a link the member
    // changed, which is the costly step the throttle bounds.
    const throttled = actor.kind === 'self' && row.is_admin !== 1;
    const bucketKey = `profile-edit:${row.id}`;
    let slotTaken = false;
    const takeSlot = (): void => {
      if (!throttled || slotTaken) return;
      const max = readIntConfig('profile_edit_rate_limit_per_hour', 20);
      const rl = rateLimitHit(bucketKey, max, 60);
      if (!rl.allowed) {
        throw new RateLimitedError(
          `Your profile was not saved, because you have saved changes too many times. Press Save again in ${waitInMinutes(rl.retryAfterSeconds)}.`,
          rl.retryAfterSeconds,
        );
      }
      slotTaken = true;
    };
    // A member's own words are not rewritable by anybody else, so an
    // administrator's correction carries the stored bio through untouched
    // rather than accepting one. Clearing it is its own act with its own
    // reason; there is no path here that puts new prose under their name.
    const bio         = actor.kind === 'self' ? cleanText(input.bio, 'multi_line', 'bio') : (row.bio ?? '');
    const city        = cleanText(input.city, 'single_line', 'city') || null;
    const region      = cleanText(input.region, 'single_line', 'region') || null;
    const country     = normalizeText(input.country) || null;
    const phone       = cleanText(input.phone, 'single_line', 'phone') || null;
    const whatsapp    = cleanText(input.whatsapp, 'single_line', 'whatsapp') || null;
    const birthParts  = {
      day:   normalizeText(input.birthDay),
      month: normalizeText(input.birthMonth),
      year:  normalizeText(input.birthYear),
    };
    let emailVis      = VALID_EMAIL_VISIBILITY.has(input.emailVisibility)
      ? input.emailVisibility
      : 'private';
    // The form locks the control while a role needs the email to show; this
    // holds it whatever was posted.
    if (contactEmailLocked(row.id)) emailVis = 'members';
    const rawPhoneVis = Array.isArray(input.phoneVisible)
      ? input.phoneVisible[input.phoneVisible.length - 1]
      : input.phoneVisible;
    const phoneVisible = rawPhoneVis === '1' ? 1 : 0;
    const rawWhatsappVis = Array.isArray(input.whatsappVisible)
      ? input.whatsappVisible[input.whatsappVisible.length - 1]
      : input.whatsappVisible;
    const whatsappVisible = rawWhatsappVis === '1' ? 1 : 0;
    const rawSearchable = Array.isArray(input.searchable)
      ? input.searchable[input.searchable.length - 1]
      : input.searchable;
    const searchable = rawSearchable === '1' ? 1 : 0;
    const rawYear = normalizeText(input.firstCompetitionYear);
    const rawShow = Array.isArray(input.showCompetitiveResults)
      ? input.showCompetitiveResults[input.showCompetitiveResults.length - 1]
      : input.showCompetitiveResults;
    const showResults = rawShow === '0' ? 0 : 1;
    const rawShowYear = Array.isArray(input.showFirstCompetitionYear)
      ? input.showFirstCompetitionYear[input.showFirstCompetitionYear.length - 1]
      : input.showFirstCompetitionYear;
    const showYear = rawShowYear === '0' ? 0 : 1;
    // Gender public visibility defaults off: only an explicit '1' (the checked
    // box) opts in; absent or '0' stays private.
    const rawShowGender = Array.isArray(input.showGender)
      ? input.showGender[input.showGender.length - 1]
      : input.showGender;
    const showGender = rawShowGender === '1' ? 1 : 0;
    // Gender is editable to one of the three stored values. A blank or unrecognized
    // submission leaves the current value intact (COALESCE in the update), so a
    // save that does not touch the control never clears an existing value.
    const postedGender = normalizeText(input.gender).toLowerCase();
    const genderValue = postedGender === 'male' || postedGender === 'female' || postedGender === 'undisclosed'
      ? postedGender
      : null;

    // An old account may have brought over a biography longer than this form
    // takes. It stands until the member changes it, so it never blocks saving
    // something else, by the member or by an administrator's correction.
    if (bio.length > MAX_BIO && bio !== asCleaned(row.bio ?? '', 'multi_line') && actor.kind === 'self') {
      throw new ValidationError(`Bio must be ${MAX_BIO} characters or fewer.`);
    }
    if (phone && phone.length > MAX_PHONE) {
      throw new ValidationError(`Phone must be ${MAX_PHONE} characters or fewer.`);
    }
    if (whatsapp && whatsapp.length > MAX_PHONE) {
      throw new ValidationError(`WhatsApp must be ${MAX_PHONE} characters or fewer.`);
    }
    // City and country are mandatory profile fields, re-checked here because
    // the onboarding form is not the only way they are written: the edit form
    // pre-fills both from the stored values, so a genuine save always carries
    // them, and only a deliberately-blanked submission is rejected here.
    if (!city || !country) {
      throw new ValidationError(
        !city && !country
          ? 'City and country are required.'
          : !city
            ? 'City is required.'
            : 'Country is required.',
      );
    }
    // Shared with the onboarding form, so the rules cannot be undone by editing
    // the profile afterwards.
    const location = validateMemberLocationAndYear({
      city, region, country, storedRegion: row.region, storedCountry: row.country, rawYear,
    });
    if (whatsapp && whatsappDigits(whatsapp) === null) {
      throw new ValidationError(WHATSAPP_MESSAGE);
    }
    // The date is mandatory member data and the form pre-fills it, so a genuine
    // save always carries it and only a deliberately-blanked one is rejected,
    // exactly as city and country are treated above. The one record that holds
    // none and is asked for none is a deceased member's whose contact details
    // were cleared: the clearing removed the date, and an administrator cannot
    // supply it.
    const noDateGiven = !birthParts.day && !birthParts.month && !birthParts.year;
    const birthDate = actor.kind === 'administrator' && noDateGiven && wasContactCleared(row.id)
      ? null
      : assembleBirthDate(birthParts);

    // Compared before the write, while the stored values are still readable.
    const priorLinks = buildMemberLinksView(row.id);

    // Links the submission carries exactly as stored were verified when they
    // were saved, so they are not fetched again. Changed links are verified
    // (network I/O) before the transaction; the write is sync.
    const submittedLinks = presentMemberLinks(input.links);
    const linksAsStored = submittedLinks.length === priorLinks.length
      && submittedLinks.every((l, i) =>
        l.label === asCleaned(priorLinks[i].label, 'single_line') && l.url === priorLinks[i].url);
    let validatedLinks: MemberLinkView[];
    if (linksAsStored) {
      validatedLinks = priorLinks;
    } else {
      takeSlot();
      validatedLinks = await validateMemberLinks(input.links, actor.kind);
    }
    const writeValues: ProfileWriteValues = {
      bio, city: location.city, region: location.region, country: location.country,
      phone, whatsapp, birthDate,
      emailVisibility: emailVis, phoneVisible, whatsappVisible, searchable,
      firstCompetitionYear: location.firstCompetitionYear, showCompetitiveResults: showResults,
      showFirstCompetitionYear: showYear, showGender, gender: genderValue,
      links: validatedLinks,
    };
    const changes = profileFieldChanges(row, priorLinks, writeValues);
    // One person has one country: an administrator's correction of the member's
    // country also brings the competition record they hold into line. A
    // correction of anything else leaves the published record alone, and so does
    // a member's own edit.
    const heldRecord = actor.kind === 'administrator' && row.historical_person_id !== null
      && changes.some((c) => c.field === 'country')
      ? historicalRecordCorrection.findRecord.get(row.historical_person_id) as { country: string | null } | undefined
      : undefined;
    const recordCountryMoves = heldRecord !== undefined && Boolean(location.country)
      && heldRecord.country !== location.country;
    if (recordCountryMoves) {
      changes.push({ field: 'recordCountry', before: heldRecord!.country, after: location.country });
    }
    const changedFields = changes.map((c) => c.field);
    // A save that moves nothing writes nothing: no version bump, no rewritten
    // links, no audit row and, for a member, no throttle slot. A new photo is a
    // change of its own.
    const { photo } = opts;
    if (opts.preview || (changes.length === 0 && !photo)) return changes;
    takeSlot();

    const writeProfile = (): void => {
      const now = new Date().toISOString();
      if (actor.kind === 'administrator') assertAdministrator(actor.memberId);
      account.updateMemberProfile.run(
        bio,
        location.city,
        location.region,
        location.country,
        phone,
        whatsapp,
        birthDate,
        emailVis,
        phoneVisible,
        whatsappVisible,
        searchable,
        location.firstCompetitionYear,
        location.firstCompetitionYear,
        showResults,
        showYear,
        showGender,
        genderValue,
        now,
        // Who actually made the change. The member's own save says so; an
        // administrator's correction says which administrator, because a row
        // stamped 'member' after somebody else edited it is simply false about
        // its own history.
        actor.kind === 'self' ? 'member' : actor.memberId,
        row.id,
      );
      // Replace-all: links are re-validated on every save, so the prior set is
      // cleared and the validated set re-inserted in slot order.
      memberLinks.deleteAllForMember.run(row.id);
      validatedLinks.forEach((lnk, i) => {
        memberLinks.insert.run(
          `mlink_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          row.id,
          lnk.label,
          lnk.url,
          i,
        );
      });
      if (actor.kind === 'self') {
        auditProfileUpdate(row.id, changedFields);
      } else if (changes.length > 0) {
        // A correction made on somebody else's behalf records the values, not
        // just which fields moved: it is reviewable and reversible only from a
        // trail that says what the value actually was. A member editing their
        // own record keeps recording field names alone, which is why the two
        // branches write different rows rather than one shared one.
        //
        // A correction that moves nothing writes nothing, rather than recording
        // a change that did not happen. An administrator re-confirming the
        // values already on file is not an event.
        if (recordCountryMoves) {
          historicalRecordCorrection.updateRecordCountry.run(location.country, row.historical_person_id);
        }
        const correctionAuditId = appendAuditEntry({
          actionType:    'member.profile_corrected',
          actorType:     'admin',
          actorMemberId: actor.memberId,
          entityType:    'member',
          entityId:      row.id,
          reasonText:    actor.reason,
          metadata: {
            fields: changedFields,
            before: Object.fromEntries(changes.map((c) => [c.field, c.before])),
            after:  Object.fromEntries(changes.map((c) => [c.field, c.after])),
            ...(recordCountryMoves ? { historical_person_id: row.historical_person_id } : {}),
          },
        });
        // Only when something moved. A correction is a past event on somebody's
        // own record, which is what the notification rule sends by mail: the
        // dashboard carries obligations the platform is waiting on, and this is
        // not one.
        notifyRecordCorrected(row, describeProfileChanges(changedFields), actor.reason, correctionAuditId);
      }
    };

    if (!photo) {
      transaction(writeProfile);
      return changes;
    }
    if ('refusal' in photo) throw photoRefused(photo.refusal);
    try {
      await getDefaultAvatarService().uploadAvatar(row.id, slug, photo.buffer, photo.filename, {
        actorIsAdmin: photo.uploaderIsAdmin,
        alongside: changes.length > 0 ? writeProfile : undefined,
      });
    } catch (err) {
      if (err instanceof RateLimitedError) throw photoRefused(err.message, err.retryAfterSeconds);
      if (err instanceof ValidationError) throw photoRefused(err.message);
      throw err;
    }
    return changes;
  },

  /**
   * An administrator clears a member's biography. The bio is the member's own
   * words, so the only thing anyone else may do to it is empty it; nothing here
   * can put prose under their name. The correction records the text before and
   * after, with the reason, and the member is told what was cleared and why, in
   * one transaction. The reason is required, because the member loses their own
   * words and is told why. A bio already empty is not an event and writes nothing.
   * With `preview`, nothing is written and the current text is returned.
   */
  clearBioByAdministrator(
    slug: string,
    actor: { memberId: string; reason: string | null },
    opts: { preview?: boolean } = {},
  ): { before: string; cleared: boolean } {
    if (!actor.reason) throw new ValidationError('Enter the reason for this correction.');
    const row = fetchMemberBySlug(slug);
    const before = row.bio ?? '';
    if (before === '' || opts.preview) return { before, cleared: false };
    let cleared = false;
    transaction(() => {
      assertAdministrator(actor.memberId);
      const now = new Date().toISOString();
      const res = account.clearMemberBio.run(now, actor.memberId, row.id);
      if (res.changes === 0) return;
      const correctionAuditId = appendAuditEntry({
        actionType:    'member.profile_corrected',
        actorType:     'admin',
        actorMemberId: actor.memberId,
        entityType:    'member',
        entityId:      row.id,
        reasonText:    actor.reason,
        metadata:      { fields: ['bio'], before: { bio: before }, after: { bio: '' } },
      });
      notifyRecordCorrected(row, describeProfileChanges(['bio']), actor.reason, correctionAuditId);
      cleared = true;
    });
    return { before, cleared };
  },

  /**
   * Write only the date of birth, for a member answering an administrator's
   * question about it.
   *
   * Separate from the profile edit because that path rewrites every editable
   * field and would need values for all of them. The validation, the audit row
   * and the note back to any open conflict review are the same either way, so a
   * date corrected from the question surface is indistinguishable afterwards
   * from one corrected on the profile.
   */
  correctOwnBirthDate(slug: string, parts: BirthDateParts): boolean {
    return transaction(() => this.correctOwnBirthDateInTx(slug, parts));
  },

  /**
   * The date on file, split for redisplay in a three-part control. Empty parts
   * when none is stored, so a form always has something to render.
   *
   * Keyed by member id rather than slug, because the callers that need it are
   * mid-onboarding surfaces holding the id from the session.
   */
  /**
   * The member's external links in slot order, with an empty slot for each one
   * they could still add. Exposed because the administrator's correction form
   * has to open on the set the record already holds: the write replaces the
   * whole set, so a form that did not carry them would silently drop every link
   * it did not show.
   */
  listMemberLinkSlots(memberId: string): MemberLinkView[] {
    return buildMemberLinkSlots(memberId);
  },

  getBirthDateParts(memberId: string): BirthDateParts {
    const row = account.findBirthDateById.get(memberId) as { birth_date: string | null } | undefined;
    return splitBirthDateParts(row?.birth_date);
  },

  /**
   * The same write for a caller that already holds a transaction, so a member's
   * answer to an administrator's question commits the date and the answer
   * itself together. The transaction helper does not nest, so the two entry
   * points are separated rather than one calling the other.
   */
  correctOwnBirthDateInTx(slug: string, parts: BirthDateParts): boolean {
    const row = fetchMemberBySlug(slug);
    const birthDate = assembleBirthDate(parts);
    // Reported back so a caller can tell a real correction from a member
    // re-entering the date already on file, which is a confirmation.
    if (row.birth_date === birthDate) return false;

    const now = new Date().toISOString();
    account.updateMemberBirthDate.run(birthDate, now, row.id);
    auditProfileUpdate(row.id, ['birthDate']);
    return true;
  },

  getPersonalDetailsPrefill(memberId: string): {
    city: string; region: string; country: string; birthDate: string; gender: string;
    firstCompetitionYear: number | null; showFirstCompetitionYear: boolean;
    showCompetitiveResults: boolean;
  } {
    const row = runSqliteRead('findPersonalDetails', () =>
      account.findPersonalDetails.get(memberId),
    ) as {
      city: string | null; region: string | null; country: string | null; birth_date: string | null;
      gender: string | null;
      first_competition_year: number | null; show_first_competition_year: number;
      show_competitive_results: number;
    } | undefined;
    return {
      city: row?.city ?? '',
      region: row?.region ?? '',
      country: row?.country ?? '',
      birthDate: row?.birth_date ?? '',
      // Defaults to undisclosed so the wizard control preselects a real value
      // even before the member has made an explicit choice.
      gender: row?.gender ?? 'undisclosed',
      firstCompetitionYear: row?.first_competition_year ?? null,
      showFirstCompetitionYear: (row?.show_first_competition_year ?? 0) !== 0,
      showCompetitiveResults: (row?.show_competitive_results ?? 1) !== 0,
    };
  },

  /**
   * The personal-details form's fields: what is on file, with any resubmitted
   * values layered over it.
   */
  getPersonalDetailsForm(
    memberId: string,
    overrides: Partial<PersonalDetailsFormFields> = {},
  ): PersonalDetailsFormFields & LocationPickers & {
    birthMonthOptions: SelectOption[];
  } {
    const p = this.getPersonalDetailsPrefill(memberId);
    const stored = splitBirthDateParts(p.birthDate);
    const fields: PersonalDetailsFormFields = {
      city: p.city, region: p.region, country: p.country,
      birthDay: stored.day, birthMonth: stored.month, birthYear: stored.year,
      gender: p.gender,
      yearValue: p.firstCompetitionYear != null ? String(p.firstCompetitionYear) : '',
      showCompetitiveResults: p.showCompetitiveResults,
      ...definedOnly(overrides),
    };
    return {
      ...fields,
      ...locationPickers(fields.country, fields.region),
      birthMonthOptions: birthMonthOptions(fields.birthMonth),
    };
  },

  setPersonalDetails(memberId: string, input: PersonalDetailsInput): void {
    transaction(() => this.setPersonalDetailsInTx(memberId, input));
  },

  /**
   * The same write for a caller that already holds a transaction, so the
   * onboarding step's save and its completion commit together. The
   * transaction helper does not nest, so the two entry points are separated
   * rather than one calling the other. Validation throws before any write.
   */
  setPersonalDetailsInTx(memberId: string, input: PersonalDetailsInput): void {
    const city = cleanText(input.city, 'single_line', 'city') || null;
    const region = cleanText(input.region, 'single_line', 'region') || null;
    const country = normalizeText(input.country) || null;
    const dobParts = {
      day:   normalizeText(input.birthDay),
      month: normalizeText(input.birthMonth),
      year:  normalizeText(input.birthYear),
    };
    const hasAnyDobPart = Boolean(dobParts.day || dobParts.month || dobParts.year);
    // The wizard is the primary collection point for gender, so a blank
    // submission stores 'undisclosed' rather than leaving the value untouched:
    // the member who skips the choice is treated as not declaring, which keeps
    // them eligible only for Open divisions.
    const postedGender = normalizeText(input.gender).toLowerCase();
    const genderValue = postedGender === 'male' || postedGender === 'female' ? postedGender : 'undisclosed';

    if (!city) {
      throw new ValidationError('City is required.');
    }
    if (!country) {
      throw new ValidationError('Country is required.');
    }
    if (!hasAnyDobPart) {
      throw new ValidationError('Date of birth is required.');
    }
    // Shared with the profile edit form. The stored country is read so that a
    // member re-submitting this step is held to the country rule only if they
    // changed the value, exactly as the edit form treats them; the stored
    // region is read so a region the form does not ask about is kept.
    const stored = runSqliteRead('findPersonalDetails', () =>
      account.findPersonalDetails.get(memberId),
    ) as { country: string | null; region: string | null } | undefined;
    const location = validateMemberLocationAndYear({
      city, region, country,
      storedRegion: stored?.region ?? null,
      storedCountry: stored?.country ?? null,
      rawYear: normalizeText(input.yearValue),
    });
    const firstCompetitionYear = location.firstCompetitionYear;

    const birthDate: string = assembleBirthDate(dobParts);

    // The wizard offers no visibility control for the year, and deliberately: a
    // blank year shows nothing, and one a claim fills in later was never hidden
    // by the member. The profile edit form owns the toggle from then on.
    const showFirstCompetitionYear = 1;

    // The competitive-results flag commits with the other fields so a crash
    // cannot complete the submit while silently dropping the preference
    // (the schema default is visible, and the wizard never re-offers the
    // form). Callers that omit the field leave the flag untouched.
    const hasShowCompetitiveResults = input.showCompetitiveResults !== undefined;
    const showCompetitiveResults =
      input.showCompetitiveResults === true ||
      input.showCompetitiveResults === 'on' ||
      input.showCompetitiveResults === '1' ||
      input.showCompetitiveResults === 'true'
        ? 1
        : 0;

    const now = new Date().toISOString();
    account.updateMemberPersonalDetails.run(
      location.city, location.region, location.country, birthDate, genderValue,
      firstCompetitionYear, firstCompetitionYear, showFirstCompetitionYear,
      now, memberId,
    );
    if (hasShowCompetitiveResults) {
      account.updateMemberShowCompetitiveResults.run(showCompetitiveResults, now, memberId);
    }
    auditProfileUpdate(memberId, [
      'city', 'region', 'country', 'birthDate', 'gender',
      'firstCompetitionYear', 'showFirstCompetitionYear',
      ...(hasShowCompetitiveResults ? ['showCompetitiveResults'] : []),
    ]);
  },

  /**
   * The member search. `opts` narrows it for a form that picks one member:
   * `limit` caps the rows (default 20), `includeHistorical: false` leaves out
   * historical records, which no form can choose, `excludeMemberIds` drops
   * members the form cannot take (the registrant, current organizers), and
   * `fullLocation` shows city and region beside the country, so two members
   * of one name can be told apart. Names spelled as typed come before names
   * found only once accents and special letters are converted.
   * `includeUnlisted` also finds live, onboarded members who turned member
   * search off: only an administrator's own page may pass it.
   */
  searchMembers(
    query: string,
    ctx: { actorMemberId: string; ip: string },
    opts: {
      limit?: number; includeHistorical?: boolean; excludeMemberIds?: readonly string[]; fullLocation?: boolean;
      includeUnlisted?: boolean;
    } = {},
  ): MemberSearchResult {
    const limit = opts.limit ?? SEARCH_LIMIT;
    const excluded = new Set(opts.excludeMemberIds ?? []);
    const trimmed = typedQuery(query);
    if (trimmed.length < 2) {
      return { query: trimmed, results: [], hasMore: false, tooShort: trimmed.length > 0, rateLimited: false, retryAfterSeconds: null };
    }

    // Per-IP and per-member quotas defend the member base against scraping
    // at the legitimate-traffic threshold; member search is held stricter than
    // ordinary page reads because each query enumerates real people. The IP
    // bucket is spent first, and the member bucket only when the IP passes, so
    // a blocked IP does not also burn the member's allowance.
    const windowMinutes = readIntConfig('member_search_rate_limit_window_minutes', 1);
    const ipRl = rateLimitHit(`member-search-ip:${ctx.ip}`, readIntConfig('member_search_rate_limit_max_per_ip', 60), windowMinutes);
    const memberRl = ipRl.allowed
      ? rateLimitHit(`member-search:${ctx.actorMemberId}`, readIntConfig('member_search_rate_limit_max_per_member', 30), windowMinutes)
      : ipRl;
    if (!ipRl.allowed || !memberRl.allowed) {
      // The limiter's own refusal line is how scraping attempts show: it names
      // which of the two limits refused, and carries the signed-in member.
      // The wait is the refusing bucket's own, so the page can say how long.
      const refused = ipRl.allowed ? memberRl : ipRl;
      return {
        query: trimmed, results: [], hasMore: false, tooShort: false, rateLimited: true,
        retryAfterSeconds: refused.retryAfterSeconds ?? windowMinutes * 60,
      };
    }

    // Search current members
    // Excluded members are read and dropped, so the cap still counts only
    // members the caller can take.
    const statement = opts.includeUnlisted ? account.searchMembersForAdministrator : account.searchMembers;
    const memberRows = (runSqliteRead('searchMembers', () =>
      statement.all(trimmed, limit + 1 + excluded.size),
    ) as MemberSearchRow[]).filter((r) => !excluded.has(r.id));

    // Search historical persons
    const historicalRows = opts.includeHistorical === false
      ? []
      : runSqliteRead('searchHistoricalPersons', () =>
        publicPlayers.searchByName.all(trimmed, limit + 1),
      ) as HistoricalPersonSearchRow[];

    // Merge: names spelled as typed first, and within that members first, then
    // historical persons (deduped by linked slug).
    const memberRankBySlug = new Map<string, { rank: number }>();
    const seen = new Set<string>();
    const ranked: Array<{ rank: number; entry: MemberSearchEntry }> = [];

    for (const r of memberRows) {
      seen.add(r.slug);
      const row = { rank: r.match_rank, entry: {
        displayName: r.display_name,
        resultsName: null,
        location: personLocation(opts.fullLocation ? r.city : null, opts.fullLocation ? r.region : null, r.country)?.text ?? null,
        href: `/members/${r.slug}`,
        tierBadge: tierBadgeShort(r.tier_status),
        isActivePlayer: r.is_active_player === 1,
        isHof: Boolean(r.is_hof),
        isBap: Boolean(r.is_bap),
        isBoard: Boolean(r.is_board),
        isHistorical: false,
        // Member search is authenticated-only, so the opted-in label is visible here.
        genderLabel: genderPublicLabel(r.gender, r.show_gender, true),
        playerTag: playerTagForMemberSlug(r.slug),
        memberId: r.id,
      } };
      memberRankBySlug.set(r.slug, row);
      ranked.push(row);
    }

    for (const r of historicalRows) {
      if (r.linked_member_slug && seen.has(r.linked_member_slug)) {
        // The member is listed once, as well placed as the better of their two names.
        const listed = memberRankBySlug.get(r.linked_member_slug);
        if (listed && r.match_rank === NAME_MATCH_AS_TYPED) listed.rank = NAME_MATCH_AS_TYPED;
        continue;
      }
      if (r.linked_member_slug) seen.add(r.linked_member_slug);
      const isClaimed = Boolean(r.linked_member_slug);
      const currentName = r.linked_display_name ?? r.person_name;
      ranked.push({ rank: r.match_rank, entry: {
        displayName: currentName,
        // Only the old name matched, so the row says which name it was found by.
        resultsName: currentName.toLowerCase() === r.person_name.toLowerCase() ? null : r.person_name,
        location: personLocation(null, null, r.country)?.text ?? null,
        href: isClaimed ? `/members/${r.linked_member_slug}` : `/history/${r.person_id}`,
        // A record nobody holds carries the person's honours and no membership
        // standing. One a member holds is that member, matched here because the
        // two names differ, so it shows the badges their own name shows.
        tierBadge: isClaimed ? tierBadgeShort(r.linked_tier_status) : null,
        isActivePlayer: r.linked_is_active_player === 1,
        isHof: Boolean(isClaimed ? r.linked_is_hof : r.hof_member),
        isBap: Boolean(isClaimed ? r.linked_is_bap : r.bap_member),
        isBoard: Boolean(r.linked_is_board),
        isHistorical: !isClaimed,
        genderLabel: genderPublicLabel(r.linked_gender, r.linked_show_gender ?? 0, true),
        playerTag: r.linked_member_slug
          ? playerTagForMemberSlug(r.linked_member_slug)
          : playerTagForName(r.person_name),
        memberId: null,
      } });
    }

    const merged = ranked.sort((a, b) => convertedLast(a.rank, b.rank)).map((r) => r.entry);
    const hasMore = merged.length > limit;
    const results = hasMore ? merged.slice(0, limit) : merged;
    return { query: trimmed, results, hasMore, tooShort: false, rateLimited: false, retryAfterSeconds: null };
  },

  /** The membership-tier explainer rows, single-sourced for the IFPA page. */
  getMembershipTiers(): MemberWelcomeTier[] {
    return welcomeTierContent();
  },

};

// ── Membership view-model helpers ───────────────────────────────────────────
//
// Implements `M_View_Tier_Status` shaping for the member dashboard. Pure
// composition over `getTierStatus` + `getActivePlayerStatus`; no new SQL.

const TIER_BADGE_TEXT = TIER_NAMES;

function welcomeTierContent(): MemberWelcomeTier[] {
  return [
    {
      label: TIER_BADGE_TEXT.tier0,
      price: 'Free',
      benefits: [
        'Browse the platform and search the membership',
        `Earn Active Player status (${readIntConfig('active_player_duration_days', 730)} days) through qualifying event attendance or a vouch, or once by joining your first club that has a co-leader, if you have never held it`,
        'Active Player status unlocks Tier 1 IFPA Member benefits while current, including Official IFPA Roster inclusion',
      ],
    },
    {
      label: TIER_BADGE_TEXT.tier1,
      price: paymentService.getTierPriceDisplay('tier1'),
      benefits: [
        'Lifetime IFPA membership, no annual renewals',
        'Listed on the Official IFPA Roster',
        'Upload photos and videos and manage your media galleries',
        'Create a club and become a Club Leader',
        'Create basic events and become an Event Organizer',
        'Vote in IFPA elections and serve on IFPA committees',
      ],
    },
    {
      label: TIER_BADGE_TEXT.tier2,
      price: paymentService.getTierPriceDisplay('tier2'),
      benefits: [
        'Includes all Tier 1 IFPA Member benefits',
        'Create sanctioned events and enable paid event registration',
        'Request IFPA sponsorship and send community announcements via announce@footbag.org',
        'Vouch for Tier 0 Registered Members to earn or extend Active Player status',
        ROSTER_ACCESS_BENEFIT,
        'Granted automatically by Hall of Fame or Big Add Posse induction (if you hold one and it is not shown, contact the IFPA admin to have it reviewed)',
      ],
    },
    {
      label: TIER_BADGE_TEXT.tier3,
      price: 'Assigned by IFPA',
      benefits: [
        'Director or board-level status assigned by IFPA governance, not purchasable',
        'Holds full IFPA governance authority',
        'Reverts to underlying membership tier (Tier 1 or Tier 2) when governance status ends',
      ],
    },
  ];
}

// What the member's own membership tier gives them. Active Player status is
// described separately, in `currentExplanation` on the Active Player block, so
// a Tier 0 Active Player reads both: the status is temporary and the tier is
// not, which is exactly the member for whom the two must not be conflated.
const ACTIVE_PLAYER_CURRENT_EXPLANATION =
  'You enjoy Tier 1 IFPA Member benefits while Active Player status is current, including Official IFPA Roster inclusion.';

// The Tier 0 text states the routes this member actually has, rather than
// setting a condition for them to resolve: the record already says whether they
// have ever held Active Player status, and the one-time club-join grant reaches
// only a member who never has. Naming it to anyone else advertises a route that
// would refuse them. The vouch is stated as something a Tier 2 or Tier 3 member
// does, because it is theirs to give and not this member's to take.
// Both tiers that may vouch say this, and they say it identically, so it lives
// in one place. The point of the sentence is the route rather than the
// capability: a vouch control sits on the profile of the member being vouched
// for, so naming the capability alone tells a member they have it and not where
// to use it. The search block it points at sits directly below the membership
// block on the same page.
const VOUCH_ROUTE_SENTENCE =
  'You can also vouch for a Tier 0 Registered Member to give them Active Player status: find them with ' +
  'the member search below, then use the vouch control on their profile.';

function tierBenefitsBlurb(tier: MemberTier, hasEverHeldActivePlayer: boolean): string {
  switch (tier) {
    case 'tier0':
      return hasEverHeldActivePlayer
        ? 'You can browse the platform and search the membership. Active Player status gives you Tier 1 IFPA Member benefits while it is current: you earn it by attending a qualifying event, and a Tier 2 IFPA Organizer Member or Tier 3 IFPA Director can also vouch for you.'
        : 'You can browse the platform and search the membership. Active Player status gives you Tier 1 IFPA Member benefits while it is current: you earn it by attending a qualifying event, or once by joining your first club that has a co-leader, and a Tier 2 IFPA Organizer Member or Tier 3 IFPA Director can also vouch for you.';
    case 'tier1':
      return 'You support the IFPA, are listed on the Official IFPA Roster, vote in IFPA elections, and can create clubs and basic events.';
    case 'tier2':
      return `You can create sanctioned events, request IFPA sponsorship, send community announcements, and access the Official IFPA Roster. ${VOUCH_ROUTE_SENTENCE}`;
    case 'tier3':
      return `You hold full IFPA governance authority and revert to your underlying membership tier when governance status ends. ${VOUCH_ROUTE_SENTENCE}`;
  }
}

function formatExpiryDate(iso: string): string {
  return formatDateDisplay(iso);
}

function underlyingTierText(underlying: UnderlyingTier): string {
  return `Reverts to ${TIER_BADGE_TEXT[underlying]} when governance ends.`;
}

function buildTierStatusView(memberId: string, slug: string): TierStatusView {
  const tier = getTierStatus(memberId);
  const ap = getActivePlayerStatus(memberId);
  const isAp = ap.is_active_player === 1;

  let activePlayer: ActivePlayerView | null = null;
  if (tier.tier_status === 'tier0') {
    // A date with no current status means Active Player lapsed; no date at all
    // means it was never earned, so nothing was lost to explain. The date has
    // to come from the runs-to-or-last-ran-to column: once the expiry job
    // processes a lapse it clears the plain expiry, and reading that one would
    // silence the badge for every member who actually expired.
    const hasLapsed = !isAp && ap.active_player_last_expires_at != null;
    activePlayer = {
      isCurrent: isAp,
      expiresAtDisplay: ap.active_player_last_expires_at
        ? formatExpiryDate(ap.active_player_last_expires_at)
        : null,
      hasLapsed,
      currentExplanation: isAp ? ACTIVE_PLAYER_CURRENT_EXPLANATION : null,
      lapsedExplanation: hasLapsed
        ? 'Your Active Player status has ended, so your Tier 1 IFPA Member benefits and your Official IFPA Roster listing have ended. Earn Active Player status again through qualifying event attendance, or a vouch from a Tier 2 IFPA Organizer Member or Tier 3 IFPA Director.'
        : null,
    };
  }

  let underlyingTierBadgeText: string | null = null;
  if (tier.tier_status === 'tier3' && tier.underlying_tier_status) {
    underlyingTierBadgeText = underlyingTierText(
      tierAfterBoardStanding({ ...tier, is_admin: isAdministrator(memberId) ? 1 : 0 }),
    );
  }

  const showTier1Upgrade = tier.tier_status === 'tier0';
  const showTier2Upgrade = tier.tier_status === 'tier0' || tier.tier_status === 'tier1';
  const canUpgrade = showTier1Upgrade || showTier2Upgrade;

  // Roster membership per the IFPA membership rules: Tier 1 and above, plus a
  // Tier 0 member for as long as Active Player status is current.
  //
  // Said only where no other sentence in this block already says it, because
  // the block renders these paragraphs consecutively and a reader who meets the
  // same fact twice running reads the second as a different fact and looks for
  // the difference. The Tier 1 IFPA Member benefits sentence states the listing; both
  // Active Player sentences state what the status carries and what lapsing
  // takes away. What is left unanswered is the Tier 0 member who has never held
  // the status, and Tier 2 and Tier 3, whose benefits mention reading the
  // roster but never being on it.
  let rosterStatusText: string | null = null;
  if (tier.tier_status === 'tier0') {
    if (!isAp && !activePlayer?.hasLapsed) {
      rosterStatusText =
        'You are not on the Official IFPA Roster. Becoming a Tier 1 IFPA Member, or holding current Active Player status, puts you on it.';
    }
  } else if (tier.tier_status !== 'tier1') {
    rosterStatusText = 'You are on the Official IFPA Roster.';
  }

  return {
    tierBadgeText: TIER_BADGE_TEXT[tier.tier_status],
    benefitsBlurb: tierBenefitsBlurb(tier.tier_status, ap.active_player_last_expires_at != null),
    activePlayer,
    underlyingTierBadgeText,
    rosterStatusText,
    showTier1Upgrade,
    showTier2Upgrade,
    showUpgradeForm: canUpgrade,
    purchaseTierHref: canUpgrade ? `/members/${slug}/purchase-tier` : null,
    tier1PriceDisplay: paymentService.getTierPriceDisplay('tier1'),
    tier2PriceDisplay: paymentService.getTierPriceDisplay('tier2'),
  };
}

// The Posts section is where a member finds what they wrote, as the Media
// section is for what they shared: their posts list, and the announcement
// form, which is where an organizer-tier member writes for the announce list,
// the news feed or the blog. It shows for a member holding that tier, and for
// one who has lost it but still has posts or an announcement waiting, so they
// can read and withdraw what is theirs.
function buildOwnPostsView(memberId: string, slug: string): OwnPostsView | null {
  const canWrite = isTier2Plus(memberId);
  const hasPosts = newsItems.listMemberPostsForAuthor.all(memberId).length > 0
    || Boolean(memberAnnouncements.findPendingForMember.get(memberId));
  if (!canWrite && !hasPosts) return null;
  return {
    myPostsHref: `/members/${slug}/posts`,
    writeHref: canWrite ? `/members/${slug}/announce` : null,
  };
}

interface CurrentAffiliationRow {
  id: string;
  club_id: string;
  club_name: string;
  club_key: string;
  club_status: string;
  is_primary: number;
}

function buildPublicProfileClubsView(memberId: string): ProfileClubView[] {
  const rows = memberClubAffiliations.listCurrentWithClubName.all(memberId) as Array<{
    club_name: string;
    club_key: string;
  }>;
  return rows.map((r) => ({
    name: r.club_name,
    href: `/clubs/${encodeURIComponent(r.club_key)}`,
  }));
}

// The profile Media section: the member's named galleries as link cards plus a
// view-all link. mediaService owns the shaping; this stays a thin delegate so the
// profile assembles its sections in one place.
function buildMemberMediaView(memberId: string, slug: string): ProfileMediaView {
  return mediaService.getMemberProfileMedia(memberId, slug);
}

// The same section on the member's own profile, which is the one place sharing
// media is found. It renders whether or not they have any, so it carries the
// routes in as well as the content: a member with nothing yet would otherwise
// have no way to reach the surface that lets them start, and a member whose
// benefits do not cover it would be left to guess why.
function buildOwnProfileMediaView(memberId: string, slug: string): OwnProfileMediaView {
  const base = buildMemberMediaView(memberId, slug);
  const holdsBenefits = hasTier1Benefits(memberId);
  return {
    ...base,
    galleriesHref: `/members/${slug}/galleries`,
    uploadMediaHref: holdsBenefits ? `/members/${slug}/media/upload` : null,
    benefitNotice: holdsBenefits ? null : buildTierBenefitNotice(slug, 'media'),
  };
}

// Media crediting the member as a player, apart from the media they uploaded:
// a member is credited by their own slug, the same token their uploader hashtag
// carries.
interface PlayerMediaView {
  media: EntityMediaBlock | null;
  heading: string;
}

function buildPlayerMediaView(slug: string, displayName: string): PlayerMediaView {
  const tag = playerTagForMemberSlug(slug);
  const galleryHref = mediaService.getEntityGalleryHref(tag);
  return {
    media: galleryHref ? { galleryHref, buttonLabel: 'View Player Gallery' } : null,
    heading: `Media Featuring ${displayName}`,
  };
}

/** An event not yet public reads as where it stands with its organizer; a
 *  public one reads as its status badge does everywhere. */
const MY_EVENT_STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  pending_approval: 'Sanction pending',
};

// The events the member organizes, completed and canceled ones included, each
// with its manage page and, where the event would take it, the step-down control
// the organizer story places on the member's own dashboard; and the way to
// create one. A member without Tier 1 IFPA Member benefits reads what the benefit is and
// how to earn it instead.
function buildMyEventsView(memberId: string, slug: string): MyEventsView {
  const rows = eventOrganizers.listEventsForMember.all(memberId) as Array<EventStatusRow & {
    id: string; title: string; tag_normalized: string; organizer_count: number;
  }>;
  const canCreate = hasTier1Benefits(memberId);
  const todayIso = new Date().toISOString();
  const registered = eventRegistrations.listUpcomingConfirmedForMember.all(memberId, todayIso) as EventListingRow[];
  return {
    upcoming: registered.map((r) => toEventDatedItem(r, {
      todayIso,
      galleryHref: mediaService.getEntityGalleryHref(r.tag_normalized),
    })),
    events: rows.map((r) => {
      const base = `/events/${encodeURIComponent(r.tag_normalized.slice(1))}`;
      return {
        title: r.title,
        dates: formatDateRange(r.start_date === r.end_date ? r.start_date : `${r.start_date}/${r.end_date}`),
        statusLabel: MY_EVENT_STATUS_LABELS[r.status] ?? eventStatusBadge(r, todayIso).text,
        manageHref: `${base}/manage`,
        stepDownAction: r.organizer_count > 1 && r.status !== 'canceled' ? `${base}/step-down` : null,
      };
    }),
    createEventHref: canCreate ? '/events/create' : null,
    createTierNotice: canCreate ? null : buildTierBenefitNotice(slug, 'event'),
  };
}

function buildMyClubsView(memberId: string, slug: string): MyClubsView {
  const rows = memberClubAffiliations.listCurrentWithClubName.all(memberId) as CurrentAffiliationRow[];
  const tier = getTierStatus(memberId);
  const holdsPaidTier = tier != null && tier.tier_status !== 'tier0';
  // Volunteering to co-lead follows the Tier-1-benefits rule (Tier 1+ OR an
  // active Active-Player period).
  const volunteerBenefits = holdsPaidTier || getActivePlayerStatus(memberId).is_active_player === 1;
  // Creating a club takes Tier 1 benefits, and grants no Active Player period.
  const canCreateClubBenefits = mayCreateClub(memberId);
  const atColeadCap = memberAtColeadCap(memberId);

  const clubViews: MyClubsClubView[] = rows.map((r) => {
    const leadership = clubLeaders.memberInClubLeadership.get(r.club_id, memberId) as
      | { id: string; role: 'co-leader' } | undefined;
    const coLeaderCount = (clubLeaders.countByClubId.get(r.club_id) as { c: number }).c;
    // A member co-leads at most three clubs, edits content directly, and can
    // step down at any time (the last co-leader out leaves the club leaderless).
    const canVolunteer = leadership == null && volunteerBenefits && !atColeadCap
      && coLeaderCount < MAX_COLEADERS_PER_CLUB;
    // The form names the club it makes primary, so a second submit of the same
    // page asks for the state the first one made rather than flipping it back.
    const canMakePrimary = rows.length >= 2 && r.is_primary !== 1;

    return {
      clubName: r.club_name,
      clubHref: `/clubs/${encodeURIComponent(r.club_key)}`,
      isPrimary: r.is_primary === 1,
      designationLabel: r.is_primary === 1 ? 'Primary club' : 'Secondary club',
      isLeader: leadership != null,
      leaderRole: leadership ? 'Co-leader' : null,
      leaveHref: `/clubs/${encodeURIComponent(r.club_key)}/leave`,
      canMarkInactive: leadership != null && r.club_status === 'active',
      canReactivate: leadership != null && r.club_status === 'inactive',
      canStepDown: leadership != null,
      canVolunteer,
      volunteerHref: canVolunteer ? `/clubs/${encodeURIComponent(r.club_key)}/volunteer` : null,
      clubIsLeaderless: coLeaderCount === 0,
      canMakePrimary,
      makePrimaryHref: canMakePrimary ? '/clubs/make-primary' : null,
      makePrimaryClubKey: canMakePrimary ? r.club_key : null,
    };
  });

  return {
    clubs: clubViews,
    canAddClub: rows.length < MAX_CURRENT_CLUBS_PER_MEMBER,
    canCreateClub: canCreateClubBenefits && !atColeadCap,
    browseClubsHref: '/clubs',
    createClubHref: canCreateClubBenefits && !atColeadCap ? '/clubs/create' : null,
    // A member ineligible to create a club (a lapsed-AP Tier 0 member) reads
    // what the benefit is and how to earn it, instead of the create path being
    // hidden with nothing said. Having a club already is no reason to withhold
    // it: wanting a second club, or a club of one's own, is not a state the
    // benefit distinguishes. A member already at the co-lead cap is excluded
    // because the benefit is not what stops them, so naming it would
    // misdescribe why the path is closed: a member co-leads at most three clubs.
    createTierNotice: canCreateClubBenefits || atColeadCap
      ? null
      : buildTierBenefitNotice(slug, 'club'),
  };
}

function buildMemberLinksView(memberId: string): MemberLinkView[] {
  const rows = memberLinks.listByMember.all(memberId) as Array<{ label: string; url: string }>;
  return rows.map((r) => ({ label: r.label, url: r.url }));
}

// Fixed-length edit slots: existing links first, then blank pairs so the edit
// form always renders the full set of inputs up to the cap.
// The values a profile save is about to write, in the shape they will be
// stored, so they can be compared against what is already there.
/**
 * Who is performing a profile write. Made explicit rather than inferred,
 * because the act is the same and only the authority and the accountability
 * differ: a member editing their own record is throttled and records field
 * names, and an administrator correcting somebody else's may give a reason,
 * records the values, and may not touch the member's own prose.
 */
export type ProfileWriteActor =
  | { kind: 'self' }
  | { kind: 'administrator'; memberId: string; reason: string | null };

interface ProfileFieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

interface ProfileWriteValues {
  bio: string;
  city: string | null;
  region: string | null;
  country: string | null;
  phone: string | null;
  whatsapp: string | null;
  /** Null only on a deceased member's record whose contact details were cleared. */
  birthDate: string | null;
  emailVisibility: string;
  phoneVisible: number;
  whatsappVisible: number;
  searchable: number;
  firstCompetitionYear: number | null;
  showCompetitiveResults: number;
  showFirstCompetitionYear: number;
  showGender: number;
  /** Null means the submission did not set gender, so the stored value stands. */
  gender: string | null;
  links: MemberLinkView[];
}

// The names of the fields this save actually changes. The audit row exists to
// answer which field a member altered, and a fixed list of every editable field
// answers nothing: it records all of them as changed on every save. Only names
// are produced, never values, so the trail stays free of the personal data it
// exists to make traceable.
/**
 * Plain-English names for the profile fields, for the notice the member reads.
 * Deliberately not the audit row's field keys: a member should not have to
 * recognise a column name to understand what was corrected on their own record.
 */
const PROFILE_CHANGE_PHRASE: Record<string, string> = {
  bio: 'your biography',
  city: 'your city',
  region: 'your region',
  country: 'your country',
  recordCountry: 'the country of the competition record',
  phone: 'your phone number',
  whatsapp: 'your WhatsApp number',
  birthDate: 'your date of birth',
  emailVisibility: 'who can see your contact email',
  phoneVisible: 'whether your phone is shown to members',
  whatsappVisible: 'whether your WhatsApp is shown to members',
  searchable: 'whether you appear in member search',
  firstCompetitionYear: 'your first competition year',
  showCompetitiveResults: 'whether your competition results are shown',
  showFirstCompetitionYear: 'whether your first competition year is shown',
  showGender: 'whether your gender is shown to members',
  gender: 'your gender',
  links: 'your links',
};

/** "your city", "your city and your phone number", "your city, your region and …". */
function describeProfileChanges(fields: string[]): string {
  const phrases = fields.map((f) => PROFILE_CHANGE_PHRASE[f] ?? f);
  if (phrases.length === 1) return phrases[0]!;
  return `${phrases.slice(0, -1).join(', ')} and ${phrases[phrases.length - 1]!}`;
}

/**
 * Tell a member that an administrator corrected their record.
 *
 * Queued inside the correction's transaction, so a rolled-back correction
 * cannot announce itself. The values themselves are not sent, only what
 * changed and any reason given, because the address on file may be exactly what
 * was wrong.
 */
function notifyRecordCorrected(
  row: { id: string; display_name: string },
  whatChanged: string,
  reason: string | null,
  correctionAuditId: string,
): void {
  emailService.sendActNotice({
    template: 'member_record_corrected',
    params:   { memberName: row.display_name, whatChanged, note: reason },
    memberId: row.id,
    actId:    correctionAuditId,
  });
}

/**
 * Each field this write moves, with the value before and the value after.
 *
 * The member's own edit needs only the names; an administrator's correction
 * needs the values for its audit row. One comparison serves both, so the two
 * can never disagree about what changed.
 */
function profileFieldChanges(
  row: MemberProfileRow,
  priorLinks: MemberLinkView[],
  next: ProfileWriteValues,
): ProfileFieldChange[] {
  const changed: ProfileFieldChange[] = [];
  const compare = (name: string, before: unknown, after: unknown): void => {
    if (before !== after) changed.push({ field: name, before, after });
  };
  // Typed text is compared as the cleaner would store it, so resubmitting a
  // value saved before cleaning existed is not reported as a change. The
  // recorded before and after stay the values themselves.
  const compareText = (name: string, before: string | null, after: string | null, shape: TextShape): void => {
    if ((asCleaned(before, shape) || null) !== (asCleaned(after, shape) || null)) {
      changed.push({ field: name, before, after });
    }
  };
  compareText('bio', row.bio ?? '', next.bio, 'multi_line');
  compareText('city', row.city ?? null, next.city, 'single_line');
  compareText('region', row.region ?? null, next.region, 'single_line');
  compare('country', row.country ?? null, next.country);
  compareText('phone', row.phone ?? null, next.phone, 'single_line');
  compareText('whatsapp', row.whatsapp ?? null, next.whatsapp, 'single_line');
  compare('birthDate', row.birth_date ?? null, next.birthDate);
  compare('emailVisibility', row.email_visibility, next.emailVisibility);
  compare('phoneVisible', row.phone_visible, next.phoneVisible);
  compare('whatsappVisible', row.whatsapp_visible, next.whatsappVisible);
  compare('searchable', row.searchable, next.searchable);
  compare('firstCompetitionYear', row.first_competition_year ?? null, next.firstCompetitionYear);
  compare('showCompetitiveResults', row.show_competitive_results, next.showCompetitiveResults);
  compare('showFirstCompetitionYear', row.show_first_competition_year, next.showFirstCompetitionYear);
  compare('showGender', row.show_gender, next.showGender);
  // A submission that set no recognised gender leaves the stored value alone,
  // so there is nothing to compare and nothing changed.
  if (next.gender !== null) compare('gender', row.gender ?? null, next.gender);
  // Links are replaced as a set, so the set is what is compared: same labels
  // and URLs in the same slot order means nothing changed.
  const sameLinks =
    priorLinks.length === next.links.length &&
    priorLinks.every((l, i) =>
      asCleaned(l.label, 'single_line') === asCleaned(next.links[i].label, 'single_line')
      && l.url === next.links[i].url);
  if (!sameLinks) {
    changed.push({
      field:  'links',
      before: priorLinks.map((l) => `${l.label} ${l.url}`),
      after:  next.links.map((l) => `${l.label} ${l.url}`),
    });
  }
  return changed;
}

// A checkbox posts its value only when ticked, so an absent field is a
// deliberate "off" rather than a missing answer. Express may deliver a repeated
// field as an array, which the same rule covers.
function checkedFlag(value: string | string[] | undefined): boolean {
  const raw = Array.isArray(value) ? value[value.length - 1] : value;
  return raw === '1' || raw === 'on' || raw === 'true';
}

// The submitted values, shaped exactly as the form's own fields, so a
// validation re-render returns the member's work instead of the stored row.
function submittedOverlay(submitted?: ProfileEditInput): Partial<ProfileEditContent> {
  if (!submitted) return {};
  const year = normalizeText(submitted.firstCompetitionYear);
  const parsedYear = year === '' ? null : Number.parseInt(year, 10);
  const gender = normalizeText(submitted.gender).toLowerCase();
  return {
    bio:             submitted.bio,
    city:            normalizeText(submitted.city),
    region:          normalizeText(submitted.region),
    country:         normalizeText(submitted.country),
    phone:           normalizeText(submitted.phone),
    whatsapp:        normalizeText(submitted.whatsapp),
    emailVisibility: normalizeText(submitted.emailVisibility),
    phoneVisible:    checkedFlag(submitted.phoneVisible),
    whatsappVisible: checkedFlag(submitted.whatsappVisible),
    searchable:      checkedFlag(submitted.searchable),
    firstCompetitionYear: Number.isFinite(parsedYear) ? parsedYear : null,
    showCompetitiveResults:   checkedFlag(submitted.showCompetitiveResults),
    showFirstCompetitionYear: checkedFlag(submitted.showFirstCompetitionYear),
    showGender:      checkedFlag(submitted.showGender),
    ...(gender === 'male' || gender === 'female' || gender === 'undisclosed'
      ? { gender }
      : {}),
  };
}

// Submitted link pairs in slot order, padded to the full set so the form keeps
// its empty rows. Values are echoed as typed, including the one that failed
// validation, because the member is being asked to correct it.
function submittedLinkSlots(pairs: Array<{ label: string; url: string }>): MemberLinkView[] {
  const slots: MemberLinkView[] = [];
  for (let i = 0; i < MAX_MEMBER_LINKS; i += 1) {
    const pair = pairs[i];
    slots.push({
      label: normalizeText(pair?.label ?? ''),
      url:   normalizeText(pair?.url ?? ''),
    });
  }
  return slots;
}

function buildMemberLinkSlots(memberId: string): MemberLinkView[] {
  const links = buildMemberLinksView(memberId);
  const slots: MemberLinkView[] = [];
  for (let i = 0; i < MAX_MEMBER_LINKS; i += 1) {
    slots.push(links[i] ?? { label: '', url: '' });
  }
  return slots;
}

function photoRefused(reason: string, retryAfterSeconds?: number): ProfilePhotoRefusedError {
  return new ProfilePhotoRefusedError(`${PHOTO_REFUSED_PREFIX} ${reason}`, retryAfterSeconds);
}

/** The submitted link rows the member filled in, labels cleaned, blank rows dropped. */
function presentMemberLinks(
  pairs: Array<{ label: string; url: string }>,
): Array<{ label: string; url: string }> {
  return pairs
    .map((p) => ({ label: cleanText(p.label, 'single_line', 'links'), url: normalizeText(p.url) }))
    .filter((p) => p.label !== '' || p.url !== '');
}

// Validate submitted label/URL pairs before publication. Blank pairs drop out;
// a pair with only one side filled is a user error; each surviving URL runs
// through the shared external-URL validator (scheme allowlist, SSRF guard,
// Safe Browsing, reachability). Returns the normalized links in slot order.
// The validator does network I/O, so this runs before any transaction opens.
// A member's own refused save names the link it was refused for; an
// administrator's correction is of somebody else's profile, so it gets the
// refusal alone.
async function validateMemberLinks(
  pairs: Array<{ label: string; url: string }>,
  actorKind: ProfileWriteActor['kind'],
): Promise<MemberLinkView[]> {
  const present = presentMemberLinks(pairs);

  if (present.length > MAX_MEMBER_LINKS) {
    throw new ValidationError(`You can add at most ${MAX_MEMBER_LINKS} links.`);
  }

  const validated: MemberLinkView[] = [];
  for (const p of present) {
    if (p.label === '') {
      throw new ValidationError('Add a label for each link.');
    }
    if (p.label.length > MAX_LINK_LABEL) {
      throw new ValidationError(`Link labels must be ${MAX_LINK_LABEL} characters or fewer.`);
    }
    if (p.url === '') {
      throw new ValidationError('Add a URL for each link, or clear its label.');
    }
    const result = await validateExternalUrl(p.url, { allowFacebook: true });
    if (!result.valid || !result.normalizedUrl) {
      const reason = result.error ?? 'That link could not be verified.';
      throw new ValidationError(actorKind === 'self'
        ? `Your profile was not saved, because of the link "${p.label}". ${reason}`
        : reason);
    }
    validated.push({ label: p.label, url: result.normalizedUrl });
  }
  return validated;
}

// Claiming belongs to signing up, and the wizard closes its claim surface the
// moment signing up finishes. This profile renders only for a member who has
// finished, so a control pointing back at that surface would bounce every
// reader of it straight to where they already are. The remaining route is the
// one the wizard itself names: the identity-link topic of the contact form,
// which an administrator answers by applying the link. The topic arrives
// selected, because clicking a control that says what it is for has already
// answered the form's first question.
function buildIdentityCta(
  slug: string,
  legacyLinked: boolean,
  hpLinked: boolean,
): IdentityLinkView['cta'] {
  if (legacyLinked && hpLinked) return null;
  const href = `/members/${slug}/contact-admin?category=identity_link_issue`;
  const label = !legacyLinked && !hpLinked
    ? 'Ask an administrator to link your history'
    : !legacyLinked
    ? 'Ask an administrator to link your old footbag.org account'
    : 'Ask an administrator to link your competition history';
  return { href, label };
}

function buildIdentityLinkView(memberId: string, slug: string): IdentityLinkView {
  const row = runSqliteRead('findIdentityLinks', () =>
    account.findIdentityLinks.get(memberId),
  ) as IdentityLinksRow | undefined;
  const claimedAt  = row?.legacy_claimed_at      ?? null;
  const personName = row?.historical_person_name ?? null;
  const legacyLinked = claimedAt !== null;
  const hpLinked     = personName !== null;
  return {
    legacyAccount: {
      linked: legacyLinked,
      sinceDisplay: claimedAt ? formatExpiryDate(claimedAt) : null,
    },
    historicalPerson: {
      linked: hpLinked,
    },
    cta: buildIdentityCta(slug, legacyLinked, hpLinked),
    // The own profile renders only for its owner once they are a member (the
    // controller routes a pending owner to the wizard), so the viewer here is
    // always a member looking at their own legacy account.
    archive: archiveLinkService.memberArchiveLinks(row?.legacy_member_id ?? null, { isMember: true }),
  };
}
