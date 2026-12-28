/**
 * AdminMemberService -- the administrator's member-management surface.
 *
 * Owns the member lookup, the per-member record, and the confirmation
 * view-models for every correction reached from that record. Writes nothing
 * itself: each correction is resolved and validated here, previewed with
 * nothing written, and committed by the service that owns the data. The name,
 * the profile URL, the login email, the password reset link sent to a member
 * whose mail was stopped (one press, with no preview, because it changes
 * nothing on the record) and the undoing of a wrong claim go to
 * IdentityAccessService, the tier change and the honor and
 * governance flags to MembershipTieringService, the Active Player expiry to
 * ActivePlayerService, the profile-picture removal to MediaModerationService,
 * which owns every takedown whether or not a report led to it, and the deletion
 * of a registration that broke the rules to AccountDeletionService, the one path
 * every account deletion takes, and an account restriction, its lifting and the
 * recording of the IFPA board's discipline decision to MemberDisciplineService.
 * Keeping the
 * writes there is what stops this surface becoming a second home for member
 * rules.
 *
 * Audience: admin only. The record sits at the internal-and-admin-only
 * sensitivity level and may therefore show the member's owner-and-admin-private
 * fields, including birth date, gender and contact details. The route gate is
 * the only thing standing in front of it, so no method here is reachable from a
 * member or public route.
 *
 * The lookup reads the whole member population rather than a visibility view,
 * because the record exists to reach exactly the members those views exclude:
 * someone who opted out of member search, someone inside the deletion grace
 * period, and someone marked deceased whose flag may need reversing. The one
 * exclusion is a prospective member: they are not a member, so the
 * lookup never finds them and their record answers as an unknown id.
 *
 * The same query also finds the old footbag.org accounts, claimed or not
 * (through AdminLegacyAccountService), and the historical competition records
 * (through AdminHistoricalRecordService), each in a group of its own, so an
 * administrator reaches a person before any modern account exists and never
 * mistakes one kind of row for another. Every group matches a name in each of
 * its curated nickname forms, with or without its accents, and lists a name
 * spelled as typed ahead of both.
 *
 * Reading a record writes nothing. The corrections each write one audit row
 * through their owning service.
 *
 * A page here promises only what will happen: a confirmation that would change
 * nothing offers no confirm button (the tier change excepted, which records a
 * reason given for the tier already held), a control the write would refuse for this account's state
 * is not offered, and no page says the member is emailed unless the notice
 * reaches them. A deceased member whose contact details were cleared can still be
 * corrected; an erased account cannot, which the erasure log decides.
 *
 * A reason is optional unless the member loses something and is told why, or
 * the reason is the only record of a serious act: changing the login email,
 * undoing a claim, clearing a biography, removing a picture, restricting or
 * deleting an account, and board discipline. Whether a tier or an Active Player
 * correction needs one is asked of the service that writes it.
 */
import { account, auditEntries, media } from '../db/db';
import {
  adminOverride, getTierStatus, tierAfterBoardStanding, tierBadgeShort, tierOverrideNeedsReason, TIER_NAMES,
  type MemberTier,
} from './membershipTieringService';
import {
  correctExpiry as correctActivePlayerExpiry,
  expiryCorrectionNeedsReason,
  getStatus as getActivePlayerStatus,
} from './activePlayerService';
import { identityAccessService } from './identityAccessService';
import { contactEmailLocked, locationPickers, memberService, type ProfileEditInput, type RegionOption } from './memberService';
import { deceasedMarkingService } from './deceasedMarkingService';
import { getDefaultAccountDeletionService } from './accountDeletionService';
import {
  EXPELLED_LIFT_BLOCKED, memberDisciplineService, refuseDisciplineTarget,
  type CheckedDecision, type DecisionInput, type DisciplineOutcome, type RestrictionEffect,
} from './memberDisciplineService';
import { assertAdministrator, assertStandingCorrectable } from './adminActGuards';
import { findOwnLatestAudit } from './auditService';
import { memberOnboardingService } from './memberOnboardingService';
import { buildAvatarUrl } from './avatarService';
import { getDefaultMediaModerationService } from './mediaModerationService';
import { NotFoundError, ValidationError } from './serviceErrors';
import { readIntConfig } from './configReader';
import { formatDateDisplay } from './dateFormat';
import type { PageViewModel } from '../types/page';
import type { OutcomeTone } from '../lib/outcomeNotice';
import { cleanUserText, optionalReason } from '../lib/textSanitizer';
import { slugInProfileAddress } from '../lib/profileAddress';
import { NAME_MATCH_CONVERTED, convertedLast, typedQuery } from '../lib/nameSearch';
import { personLocation } from './countryUtils';
import { nicknameQueryVariants } from './nameVariantsService';
import { adminLegacyAccountService, type AdminLegacyAccountView } from './adminLegacyAccountService';
import { adminHistoricalRecordService, type MemberFindRecordView } from './adminHistoricalRecordService';
import { memberCorrectionRequest } from './adminWorkQueueService';

const LOOKUP_LIMIT = 25;
/** SQLite reads a negative LIMIT as none. */
const NO_LIMIT = -1;
const MIN_LOOKUP_QUERY = 2;

const TIER_LABEL: Record<MemberTier, string> = TIER_NAMES;

/**
 * What a committed correction did, carried across the redirect as a short code
 * rather than a sentence: the wording belongs to this service, and a cookie is
 * no place to keep prose.
 */
export type CorrectionOutcome =
  | 'name_corrected'
  | 'name_unchanged'
  | 'tier_changed'
  | 'tier_recorded'
  | 'tier_unchanged'
  | 'active_player_corrected'
  | 'active_player_ended'
  | 'active_player_unchanged'
  | 'active_player_not_applicable'
  | 'deceased_marked'
  | 'deceased_marked_donation_cancel_failed'
  | 'deceased_already_marked'
  | 'deceased_reverted'
  | 'deceased_grace_elapsed'
  | 'account_deleted'
  | 'account_already_deleted'
  | 'account_delete_storage_failed'
  | 'slug_corrected'
  | 'slug_unchanged'
  | 'avatar_removed'
  | 'avatar_removed_storage_pending'
  | 'avatar_already_removed'
  | 'profile_corrected'
  | 'profile_unchanged'
  | 'bio_cleared'
  | 'bio_already_empty'
  | 'account_restricted'
  | 'account_already_restricted'
  | 'restriction_lifted'
  | 'account_not_restricted'
  | 'discipline_recorded'
  | 'discipline_already_recorded'
  | 'member_expelled'
  | 'member_expelled_storage_failed'
  | 'login_email_replaced'
  | 'login_email_unchanged'
  | 'login_email_provider_unreachable'
  | 'reset_link_sent'
  | 'reset_link_provider_unreachable'
  | 'claim_undone'
  | 'claim_nothing_to_undo';

/** Answered by the review page and by the commit alike. */
const SAME_TIER_NO_REASON = 'The member already holds this tier. Nothing would change.';

// Each outcome carries its tone. A correction that landed and a correction that
// found nothing to change are different events, and painting both of them, plus
// the two refusals, in one warning amber would hide which one happened.
const OUTCOME_NOTICE: Record<CorrectionOutcome, [OutcomeTone, string]> = {
  name_corrected:   ['ok',   'The name has been corrected, and the change is recorded in the audit log.'],
  name_unchanged:   ['info', 'Those are the names the record already held, so nothing changed.'],
  tier_changed:     ['ok',   'The membership tier has been changed, and the change is recorded in the audit log.'],
  tier_recorded:    ['info', 'The member already held that tier. The reason is recorded in the tier ledger, and no email was sent.'],
  tier_unchanged:   ['info', SAME_TIER_NO_REASON],
  active_player_corrected: ['ok',   'The Active Player expiry has been corrected, and the change is recorded in the audit log.'],
  active_player_ended:     ['ok',   'Active Player standing has ended, and the change is recorded in the audit log.'],
  active_player_unchanged: ['info', 'That is the expiry the record already held, so nothing changed.'],
  active_player_not_applicable:
    ['no', 'Active Player is a Tier 0 standing and this member holds a paid or governance tier, so the expiry was not changed.'],
  deceased_marked:
    ['ok', 'The member is marked deceased. Their honors, media and competition results are untouched, and the platform will send them nothing.'],
  deceased_marked_donation_cancel_failed:
    ['no', 'The member is marked deceased, but their recurring donation could not be cancelled. Cancel it in the Stripe dashboard.'],
  deceased_already_marked: ['info', 'This member is already marked deceased, so nothing was changed.'],
  deceased_reverted: ['ok', 'The deceased marking has been removed, and the reversal is recorded in the audit log.'],
  deceased_grace_elapsed:
    ['no', 'The window for reversing this marking has passed, so nothing was changed. Past that window the member\'s contact details are cleared, and full account deletion is the remaining path.'],
  account_deleted:
    ['ok', 'The account is deleted and the member has been emailed your reason. Their media is gone, and their personal details are erased when the grace period ends.'],
  account_already_deleted: ['info', 'This account was already deleted, so nothing was changed.'],
  account_delete_storage_failed:
    ['no', "The account was not deleted, because some of the member's media could not be removed from storage. Try again. A recurring donation, if they had one, has already been cancelled."],
  slug_corrected:
    ['ok', 'The profile URL has been corrected and the uploader hashtag moved with it, so the member\'s media and galleries still resolve. The old URL no longer works.'],
  slug_unchanged: ['info', 'That is the profile URL the record already held, so nothing changed.'],
  avatar_removed:
    ['ok', 'The profile picture has been removed, its stored files are deleted, and the member has been told. They can upload another.'],
  profile_corrected:
    ['ok', "The member's profile details have been corrected, and every changed value is recorded in the audit log."],
  profile_unchanged: ['info', 'Those are the details the record already held, so nothing changed.'],
  bio_cleared:
    ['ok', "The member's biography has been cleared, the text is recorded in the audit log, and the member has been emailed your reason."],
  bio_already_empty: ['info', 'The biography was already empty, so nothing changed.'],
  account_restricted:
    ['ok', 'The account is restricted. The member is signed out, cannot sign in, and has been emailed your reason.'],
  account_already_restricted: ['info', 'This account was already restricted, so nothing changed.'],
  restriction_lifted:
    ['ok', 'The restriction is lifted. The member can sign in again and has been emailed.'],
  account_not_restricted: ['info', 'This account was not restricted, so nothing changed.'],
  discipline_recorded:
    ['ok', "The board's decision is recorded, and the member has been emailed it."],
  discipline_already_recorded:
    ['info', 'This decision was already on file, so nothing changed and no further email was sent.'],
  member_expelled:
    ['ok', 'The expulsion is recorded. The account is deleted, its email address cannot register again, and the member has been emailed the decision.'],
  member_expelled_storage_failed:
    ['no', "The expulsion is recorded, the account is restricted and its email address barred, but some of the member's media could not be removed from storage, so the account is not deleted yet. Record the same decision again to finish."],
  login_email_replaced:
    ['ok', 'The login email has been changed. The member is logged out everywhere, and both addresses have been emailed.'],
  login_email_unchanged: ['info', 'That is the login email the account already had, so nothing changed.'],
  login_email_provider_unreachable:
    ['no', 'The mail provider could not be reached, so nothing was changed. Please try again in a few minutes.'],
  reset_link_sent: ['ok', 'A password reset link is on its way to the member.'],
  reset_link_provider_unreachable:
    ['no', 'The mail provider could not be reached, so nothing was sent. Please try again in a few minutes.'],
  claim_undone:
    ['ok', 'The claim has been undone, and the member has been emailed your reason. The records can be claimed or linked again.'],
  claim_nothing_to_undo: ['info', 'This member holds no claimed record, so nothing changed.'],
  avatar_already_removed: ['info', 'That picture has already been taken down.'],
  avatar_removed_storage_pending:
    ['ok', 'The profile picture has been removed and the member has been told. Its stored files could not be deleted and the failure is logged for an operator; the member\'s next upload writes over them.'],
};

/** The outcomes whose notice says the member was emailed, as they read when the member was not. */
const NOT_EMAILED_NOTICE: Partial<Record<CorrectionOutcome, string>> = {
  account_deleted:
    'The account is deleted. The member was not emailed. Their media is gone, and their '
    + 'personal details are erased when the grace period ends.',
  avatar_removed:
    'The profile picture has been removed and its stored files are deleted. The member was not emailed. They can upload another.',
  avatar_removed_storage_pending:
    'The profile picture has been removed. The member was not emailed. Its stored files could not be deleted and the failure is logged for an operator; the member\'s next upload writes over them.',
  bio_cleared:
    "The member's biography has been cleared, and the text is recorded in the audit log. The member was not emailed.",
  account_restricted:
    'The account is restricted. The member is signed out and cannot sign in. The member was not emailed.',
  restriction_lifted:
    'The restriction is lifted. The member can sign in again. The member was not emailed.',
  discipline_recorded:
    "The board's decision is recorded. The member was not emailed.",
  member_expelled:
    'The expulsion is recorded. The account is deleted, and its email address cannot register again. The member was not emailed.',
  claim_undone:
    'The claim has been undone. The member was not emailed. The records can be claimed or linked again.',
};

function isCorrectionOutcome(value: string): value is CorrectionOutcome {
  return Object.prototype.hasOwnProperty.call(OUTCOME_NOTICE, value);
}

/**
 * The tiers this surface sets. Director standing is deliberately absent: it is
 * governance standing rather than a membership tier, it carries a ledger row
 * recording the tier the member returns to and a badge every surface reads, and
 * it is conferred in exactly one place, which is the board surface. Offering it
 * here would be a second route that writes neither, leaving a former director
 * wearing the badge with nothing able to take it off.
 */
const MEMBER_RECORD_TIER_VALUES: readonly MemberTier[] = ['tier0', 'tier1', 'tier2'];

/**
 * Refuses a tier set here on a sitting director, for the same reason: it would
 * end the standing without its ledger row or its badge, and the board surface
 * would then find no standing to remove.
 */
function refuseDirectorTierChange(current: MemberTier): void {
  if (current === 'tier3') {
    throw new ValidationError('This member is a current director. Change their standing on the Honor Tier Grants page.');
  }
}

interface TierOption {
  value: MemberTier;
  label: string;
  selected: boolean;
}

/** The tier choices, with the member's current tier already chosen. */
function tierOptionsFor(current: MemberTier): TierOption[] {
  return MEMBER_RECORD_TIER_VALUES.map((value) => ({
    value,
    label: TIER_LABEL[value],
    selected: value === current,
  }));
}

/** The member row the record renders and the corrections resolve against. */
interface AdminMemberRow {
  id: string;
  slug: string | null;
  created_at: string;
  login_email: string | null;
  email_verified_at: string | null;
  email_status: string;
  last_login_at: string | null;
  family_name: string | null;
  given_names: string | null;
  real_name: string;
  display_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  gender: string | null;
  birth_date: string | null;
  phone: string | null;
  whatsapp: string | null;
  bio: string | null;
  email_visibility: string;
  phone_visible: number;
  whatsapp_visible: number;
  first_competition_year: number | null;
  show_competitive_results: number;
  show_first_competition_year: number;
  show_gender: number;
  searchable: number;
  is_admin: number;
  is_system: number;
  is_board: number;
  is_hof: number;
  is_bap: number;
  is_deceased: number;
  deceased_at: string | null;
  restricted_at: string | null;
  restriction_reason: string | null;
  restricted_until: string | null;
  deleted_at: string | null;
  deletion_grace_expires_at: string | null;
  /** Set by a full erasure and by a deceased member's contact cleanup alike. */
  personal_data_purged_at: string | null;
  /** 1 only once a full erasure ran. */
  account_erased: number;
  legacy_member_id: string | null;
  historical_person_id: string | null;
  ifpa_join_date: string | null;
}

interface LookupResultView {
  memberId: string;
  displayName: string;
  recordHref: string;
  /**
   * What tells two same-named members apart at a glance: the profile URL, then
   * where they are. A lookup whose rows carry only a display name cannot do the
   * one job it has.
   */
  facts: string[];
  /** Membership standing and the admin-only account states, as status chips. */
  badges: string[];
}

/** One group of the find that is not member accounts: its rows and its count line. */
interface LookupGroupView<TRow> {
  results: TRow[];
  hasResults: boolean;
  summary: string;
}

export interface AdminMemberLookupContent {
  query: string;
  hasQuery: boolean;
  /** Member accounts, the group every correction starts from. */
  results: LookupResultView[];
  hasResults: boolean;
  resultSummary: string;
  /** The result cap was reached, so the set shown is not the whole match. */
  hasMore: boolean;
  /** Old footbag.org accounts, claimed or not, kept apart so no row is mistaken for a member account. */
  legacyAccounts: LookupGroupView<AdminLegacyAccountView>;
  /** Historical competition records, kept apart for the same reason. */
  historicalRecords: LookupGroupView<MemberFindRecordView>;
  errorMessage?: string;
}

function groupSummary(count: number, hasMore: boolean, noun: { one: string; many: string; none: string }): string {
  if (count === 0) return noun.none;
  if (hasMore) return `More than ${LOOKUP_LIMIT} ${noun.many} match. Narrow the search to see the rest.`;
  return count === 1 ? `One ${noun.one} matches.` : `${count} ${noun.many} match.`;
}

function emptyGroup<TRow>(): LookupGroupView<TRow> {
  return { results: [], hasResults: false, summary: '' };
}

interface FactRow {
  label: string;
  value: string;
}

/** The record's correction forms that carry typed fields, by the action each posts. */
export type MemberCorrectionForm =
  | 'name' | 'slug' | 'tier' | 'activePlayer' | 'profile' | 'avatar' | 'bio' | 'delete'
  | 'restrict' | 'lift' | 'discipline' | 'loginEmail' | 'claimUndo';

/**
 * A refused correction, handed back to the record so the form the
 * administrator was filling in comes back open, holding what they typed, with
 * each refused field's message beside its input.
 */
export interface MemberRecordRefusal {
  form: MemberCorrectionForm;
  /** One message per refused field, keyed by the field's name. */
  fieldErrors?: Record<string, string>;
  /** The form's text fields as submitted, keyed by field name; a refused field is absent and shows blank. */
  values: Partial<Record<string, string>>;
  /** The profile form's fields as submitted, read the way a save reads them. */
  profile?: ProfileEditInput;
}

export interface AdminMemberRecordContent {
  memberId: string;
  displayName: string;
  slugLabel: string;
  profileHref: string | null;
  isSystemAccount: boolean;
  /**
   * The identifying strip under the hero: who this is and what state they are
   * in, before the administrator reads anything else or acts on anything.
   */
  identifyingFacts: string[];
  stateLabels: string[];
  identity: FactRow[];
  standing: FactRow[];
  accountState: FactRow[];
  contact: FactRow[];
  identityLinks: FactRow[];
  hasIdentityLinks: boolean;
  /** Current values, so each form opens on what the record already holds. */
  form: {
    givenNames: string;
    familyName: string;
    displayName: string;
    slug: string;
    tierOptions: TierOption[];
    activePlayerExpiryDate: string;
    /** Blank until a refusal hands back what was typed: the current address
     *  stands under Contact, and a prefilled box invites a slip. */
    loginEmail: string;
  };
  /** False where nobody can log in: a deceased, deleted, erased or platform account. */
  canChangeLoginEmail: boolean;
  loginEmailAction: string;
  /** Offered only where the write would send it: a member who can log in and whose mail was stopped. */
  canSendResetLink: boolean;
  resetLinkAction: string;
  claimUndoAction: string;
  /**
   * The member's current profile details, so the correction form opens on what
   * the record holds rather than on blanks that would wipe it.
   */
  profileForm: {
    city: string;
    region: string;
    /** The state or province picker the member forms use: the stored country's
     *  entries with the stored one selected, every entry for the script that
     *  swaps the list when the country changes, and whether the field is hidden
     *  or required, so an administrator picks the same codes a member does. */
    regionOptions: RegionOption[];
    regionTemplateOptions: RegionOption[];
    regionFieldHidden: boolean;
    regionRequired: boolean;
    country: string;
    phone: string;
    whatsapp: string;
    birthDay: string;
    birthMonth: string;
    birthYear: string;
    /** Pre-shaped with the current value marked, so the template selects
     *  nothing itself and never compares a stored code. */
    emailVisibilityOptions: Array<{ value: string; label: string; selected: boolean }>;
    emailVisibilityLocked: boolean;
    genderOptions: Array<{ value: string; label: string; selected: boolean }>;
    firstCompetitionYear: string;
    phoneVisible: boolean;
    whatsappVisible: boolean;
    searchable: boolean;
    showCompetitiveResults: boolean;
    showFirstCompetitionYear: boolean;
    showGender: boolean;
    /** `slot` is the one-based position the labels name, computed here because
     *  a template does no arithmetic. */
    links: Array<{ slot: number; label: string; url: string }>;
  };
  /** False once the account is erased: a corrected name or address would be personal data written back. */
  canCorrectIdentity: boolean;
  /** False once the account is deleted or erased: no standing is left to change. */
  canChangeStanding: boolean;
  /**
   * False once the account is deleted or erased. Deletion is
   * final: the member opens a new account and an administrator links it out of
   * band. Offering a correction form on one of those records would let an
   * administrator write personal data back onto a record the platform has
   * already promised to have erased.
   */
  canCorrectProfile: boolean;
  profileAction: string;
  nameAction: string;
  slugAction: string;
  tierAction: string;
  /** A sitting director's tier is set on the board page, so no form is offered here. */
  isCurrentDirector: boolean;
  activePlayerAction: string;
  /**
   * Whether this member has a picture to take down. The control is absent when
   * there is none, rather than offered and then refused.
   */
  hasAvatar: boolean;
  avatarRemoveAction: string;
  /** Whether there is a biography to clear on a record that can be corrected;
   *  the control is absent otherwise rather than offered and then refused. */
  canClearBio: boolean;
  bioClearAction: string;
  /** Which of the two deceased controls this record offers, and where it posts.
   *  Neither, once the window for undoing a marking has passed. */
  canMarkDeceased: boolean;
  canRevertDeceased: boolean;
  deceasedMarkAction: string;
  deceasedRevertAction: string;
  deceasedGraceNote: string;
  /**
   * Whether this account may be deleted from here. Absent for an administrator
   * (who hands the role on first), the platform's own account, and an account
   * already deleted or erased.
   */
  canDeleteAccount: boolean;
  /** Whether an act's notice reaches this member, so no panel promises one that does not. */
  memberIsEmailed: boolean;
  /** The same answer as one sentence, for an act that emails its reason. */
  reasonEmailNote: string;
  deleteAccountAction: string;
  /**
   * The restriction and the board's decisions. Offered only for an account an
   * administrator may act on: not an administrator, the platform's own
   * account, or a deleted one.
   */
  canRestrict: boolean;
  restrictAction: string;
  /** Whether a standing restriction may be lifted from here; a board suspension cannot. */
  canLift: boolean;
  liftAction: string;
  /** Why a standing restriction cannot be lifted here, or null. */
  liftBlockedNote: string | null;
  canRecordDiscipline: boolean;
  disciplineAction: string;
  disciplineForm: {
    decidedBy: string;
    outcomeOptions: Array<{ value: string; label: string; selected: boolean }>;
    noticeDate: string;
    hearingDate: string;
    decisionDate: string;
    suspendedUntil: string;
    noticeReasons: string;
    memberResponse: string;
  };
  /** The member's recorded board decisions, newest first. */
  decisions: Array<{ heading: string; facts: FactRow[] }>;
  hasDecisions: boolean;
  /** Named for where each one goes, since all three leave this record. */
  elsewhereLinks: Array<{ label: string; href: string }>;
  errorMessage?: string;
  /** The refused form's messages, keyed by form and then by field name. */
  fieldErrors: Partial<Record<MemberCorrectionForm, Record<string, string>>>;
  /** Which form a refusal reopens, so its messages are in view. */
  openForm: Partial<Record<MemberCorrectionForm, boolean>>;
  /** Each form's reason as typed: blank on a fresh record, kept on a refusal.
   *  Opened from the member's own request, the form it asks for starts filled in. */
  reasons: Record<MemberCorrectionForm, string>;
}

interface ChangeRow {
  label: string;
  before: string;
  after: string;
}

interface HiddenField {
  name: string;
  value: string;
}

export interface AdminMemberConfirmContent {
  memberId: string;
  displayName: string;
  /**
   * The member's profile URL and id, on the screen where the administrator
   * commits. Display names are not unique, so a confirmation carrying only a
   * name cannot tell two people apart at the moment that matters most.
   */
  slugLabel: string;
  summary: string;
  changes: ChangeRow[];
  hasChanges: boolean;
  noChangeMessage: string | null;
  /** False where confirming would do nothing, so the page offers only the way back. */
  canConfirm: boolean;
  /**
   * Null when the administrator gave none, and on the deceased marking, which
   * has one motive and collects nothing to show here.
   */
  reason: string | null;
  /**
   * One sentence of caution, present only on the corrections that cannot be
   * taken back by repeating them. The reversible ones carry none deliberately:
   * an amber band on every confirmation is an amber band an administrator stops
   * reading, and then it is worth nothing on the three that need it.
   */
  caution?: string;
  /**
   * Present only where the thing being decided is an image. An administrator
   * asked to destroy a picture has to be able to see which picture, and a
   * confirmation that names it in words alone cannot tell two of them apart.
   */
  previewImage?: { src: string; alt: string };
  hiddenFields: HiddenField[];
  confirmAction: string;
  confirmLabel: string;
  cancelHref: string;
}

function recordHref(memberId: string): string {
  return `/admin/members/${memberId}`;
}

function readMember(memberId: string): AdminMemberRow {
  const row = account.findMemberForAdminRecord.get(memberId) as AdminMemberRow | undefined;
  // A prospective member is not a member and has no admin record, so
  // the record and every correction reached from it answer as for an unknown id.
  if (!row || !memberOnboardingService.isOnboardingComplete(row.id)) {
    throw new NotFoundError('No member with that id.');
  }
  return row;
}

/**
 * The account states an administrator needs to see at a glance, because each
 * one changes what the other surfaces will do with this member.
 */
function stateLabelsFor(row: {
  is_system: number;
  is_deceased: number;
  deleted_at: string | null;
  personal_data_purged_at: string | null;
  searchable: number;
  email_verified_at: string | null;
  is_admin: number;
  restricted_at: string | null;
}): string[] {
  const labels: string[] = [];
  if (row.is_system === 1) labels.push('System account');
  if (row.restricted_at) labels.push('Restricted');
  if (row.is_deceased === 1) labels.push('Deceased');
  if (row.deleted_at) labels.push('Deleted');
  if (row.personal_data_purged_at) labels.push('Personal data purged');
  if (row.searchable === 0) labels.push('Not in member search');
  if (!row.email_verified_at && row.is_system === 0) labels.push('Email unverified');
  if (row.is_admin === 1) labels.push('Administrator');
  return labels;
}

function displayOrDash(value: string | null | undefined): string {
  return value && value.trim() !== '' ? value : '—';
}

function dateOrDash(iso: string | null): string {
  return iso ? formatDateDisplay(iso.slice(0, 10)) : '—';
}

/**
 * The state of a member's mailbox, said in words. The stored value is a code
 * the delivery pipeline writes; an administrator reading the record needs to
 * know whether mail reaches this member, not which code stands for that.
 */
const EMAIL_STATUS_LABEL: Record<string, string> = {
  ok:        'Delivering normally',
  bounced:   'Bounced, so the platform no longer sends to it',
  complained: 'Marked as spam by the recipient, so sending has stopped',
};

/** For each stop, the audit act that recorded it and the words once its date is known. */
const DATED_EMAIL_STATUS: Record<string, { act: string; label: (date: string) => string }> = {
  bounced: {
    act: 'email.bounce_recorded',
    label: (date) => `Bounced on ${date}, so the platform no longer sends to it`,
  },
  complained: {
    act: 'email.complaint_recorded',
    label: (date) => `Marked as spam by the recipient on ${date}, so sending has stopped`,
  },
};

function emailStatusLabel(memberId: string, status: string): string {
  const dated = DATED_EMAIL_STATUS[status];
  const recorded = dated && auditEntries.findLatestForEntity.get('member', memberId, dated.act, dated.act) as
    | { occurred_at: string }
    | undefined;
  if (dated && recorded) return dated.label(dateOrDash(recorded.occurred_at));
  return EMAIL_STATUS_LABEL[status] ?? status;
}

const GENDER_LABEL: Record<string, string> = {
  male:        'Male',
  female:      'Female',
  undisclosed: 'Not disclosed',
};

function genderLabel(gender: string | null): string {
  if (!gender) return '—';
  return GENDER_LABEL[gender] ?? gender;
}

/**
 * The single sentence at the top of a record whose account is in a state that
 * changes what the rest of the platform does with this member. An
 * administrator who misses it would otherwise read the record as ordinary.
 */
function recordNotice(row: AdminMemberRow): string | undefined {
  // A deceased member's contact cleanup and a full erasure both stamp the purge
  // date; only the erasure log tells which of the two ran.
  if (row.is_deceased === 1 && row.personal_data_purged_at && row.account_erased === 0) {
    return 'This member is marked deceased. The platform sends them no email, and their contact '
      + 'details have been cleared.';
  }
  if (row.personal_data_purged_at) {
    return 'This account has been through erasure. Its personal data is gone and cannot be restored.';
  }
  if (row.is_deceased === 1) {
    return 'This member is marked deceased. The platform sends them no email, and their contact '
      + 'details are cleared once the grace period ends.';
  }
  if (row.deleted_at) {
    return 'This account is deleted and inside its grace period. Deletion cannot be undone, '
      + 'and the platform sends them no email meanwhile.';
  }
  return undefined;
}

/**
 * Whether an act's notice reaches this member: the mailer skips a deceased,
 * deleted or erased member, an account with no address, and a mailbox that
 * bounced or complained. A page that promises an email asks this first.
 */
function getsEmail(row: AdminMemberRow): boolean {
  return row.is_deceased === 0 && !row.deleted_at && !row.personal_data_purged_at
    && Boolean(row.login_email) && row.email_status === 'ok';
}

/** A sentence that promises the member an email, or what is true where none reaches them. */
function emailNote(row: AdminMemberRow, promise: string): string {
  return getsEmail(row) ? promise : 'The member is not emailed.';
}

/** The notice for an outcome, in the words that are true of this member. */
function outcomeNoticeFor(row: AdminMemberRow, outcome: CorrectionOutcome): [OutcomeTone, string] {
  const [tone, text] = OUTCOME_NOTICE[outcome];
  // The deletion's own notice goes out before the account closes, so an outcome
  // that deleted the account asks about the member as they stood then.
  const closedByThis = outcome === 'account_deleted' || outcome === 'member_expelled';
  const reached = getsEmail(closedByThis ? { ...row, deleted_at: null } : row);
  return [tone, reached ? text : NOT_EMAILED_NOTICE[outcome] ?? text];
}

/**
 * Every confirmation page. One that would change nothing offers no confirm
 * button, unless confirming still records something (`recordsReason`).
 */
function confirmEnvelope(
  title: string,
  shaped: Omit<AdminMemberConfirmContent, 'canConfirm'>,
  opts: { recordsReason?: boolean } = {},
): PageViewModel<AdminMemberConfirmContent> {
  const content = { ...shaped, canConfirm: shaped.hasChanges || opts.recordsReason === true };
  return {
    seo:  { title, noindex: true },
    page: {
      sectionKey: '', pageKey: 'admin_member_confirm', title,
      instructions: { what: 'Review this correction before it is written.' },
    },
    content,
  };
}

function deceasedGraceDays(): number {
  return readIntConfig('deceased_cleanup_grace_days', 30);
}

/** What the grace window means, said once and used wherever it is explained. */
function deceasedGraceNote(): string {
  return `A marking made in error can be removed within ${deceasedGraceDays()} days. Past that `
    + "window the member's contact details are cleared, so there is nothing left to restore.";
}

/**
 * Whether this account may be deleted by an administrator. An administrator
 * hands their role to someone else first, the platform's own account attributes
 * curated media, and an account already deleted or erased has nothing left to
 * delete. A deceased member whose contact details alone were cleared can still
 * be deleted: the rest of their account is still held.
 */
function accountIsDeletable(row: AdminMemberRow): boolean {
  return row.is_admin === 0 && row.is_system === 0 && !row.deleted_at && row.account_erased === 0;
}

function refuseUndeletable(row: AdminMemberRow): void {
  if (row.is_admin === 1) {
    throw new ValidationError("An administrator's account cannot be deleted. Remove their administrator role first.");
  }
  if (row.is_system === 1) {
    throw new ValidationError("The platform's own account cannot be deleted.");
  }
  if (row.deleted_at || row.account_erased === 1) {
    throw new ValidationError('This account is already deleted.');
  }
}

const MAX_REASON = 500;

const REASON_MISSING = 'Enter the reason for this correction.';

/** The reason for an act that always needs one. */
function requireReason(raw: string): string {
  // Cleaned before the checks, so a reason that is only markup counts as empty
  // and the limit measures what the audit row will hold.
  const reason = cleanUserText(raw, 'single_line', 'reason');
  if (!reason) throw new ValidationError(REASON_MISSING);
  // Capped here as well as at the write, so an over-long reason is refused
  // before an administrator is asked to confirm rather than after.
  if (reason.length > MAX_REASON) {
    throw new ValidationError(`The reason must be ${MAX_REASON} characters or fewer.`);
  }
  return reason;
}

/**
 * Whether this record's profile may be corrected at all.
 *
 * A deleted account is gone: the member opens a new one and an administrator
 * links it out of band, rather than the old record being edited back to life.
 * An erased account has had its personal data erased, and a correction that
 * filled those fields in again would undo an erasure the platform has already
 * carried out. Neither is a validation failure to report; the control is simply
 * not offered, and the write refuses if one is crafted anyway. A deceased member
 * whose contact details were cleared is neither: their record stays published,
 * so it can still be put right.
 */
function profileIsCorrectable(row: AdminMemberRow): boolean {
  return row.deleted_at === null && row.account_erased === 0 && row.slug !== null;
}

/** The same rule at the write, so a crafted submission cannot reach past it. */
function requireCorrectableProfile(row: AdminMemberRow): void {
  if (row.account_erased === 1) {
    throw new ValidationError(
      "This account's personal data has been erased. Correcting it would write that data back, so "
      + 'there is nothing to correct here.',
    );
  }
  if (row.deleted_at !== null) {
    throw new ValidationError(
      'This account is deleted. A member who wants to come back opens a new account and asks an '
      + 'administrator to link it, rather than this record being edited back into use.',
    );
  }
  if (!row.slug) {
    throw new ValidationError('This member has no profile URL, so there is no profile to correct.');
  }
}

/**
 * The correction form's starting values: what the record holds right now.
 *
 * Every field is prefilled because the write is a whole-profile replace, as the
 * member's own save is. A form opening on blanks would clear the fields an
 * administrator did not mean to touch.
 */
const EMAIL_VISIBILITY_OPTIONS = [
  { value: 'private', label: 'Nobody' },
  { value: 'members', label: 'Signed-in members' },
];

/** The choices the save would keep: only the one while a role needs the email to show. */
function emailVisibilityOptionsFor(
  memberId: string, chosen: string,
): AdminMemberRecordContent['profileForm']['emailVisibilityOptions'] {
  const options = contactEmailLocked(memberId)
    ? EMAIL_VISIBILITY_OPTIONS.filter((o) => o.value === 'members')
    : EMAIL_VISIBILITY_OPTIONS;
  return options.map((o) => ({ ...o, selected: o.value === chosen }));
}

const GENDER_OPTIONS = [
  { value: 'undisclosed', label: 'Undisclosed' },
  { value: 'female', label: 'Female' },
  { value: 'male', label: 'Male' },
];

/**
 * The gender choices. A member who never gave one starts on a blank choice that
 * posts back as blank, so saving the form untouched records nothing for them.
 */
function genderOptionsFor(row: AdminMemberRow, chosen: string): AdminMemberRecordContent['profileForm']['genderOptions'] {
  const options = row.gender === null
    ? [{ value: '', label: 'Not recorded' }, ...GENDER_OPTIONS]
    : GENDER_OPTIONS;
  return options.map((o) => ({ ...o, selected: o.value === chosen }));
}

function profileFormFor(row: AdminMemberRow, submitted?: ProfileEditInput): AdminMemberRecordContent['profileForm'] {
  if (submitted) return submittedProfileForm(row, submitted);
  const parts = memberService.getBirthDateParts(row.id);
  const pickers = locationPickers(row.country ?? '', row.region ?? '');
  return {
    city:                  row.city ?? '',
    region:                row.region ?? '',
    regionOptions:         pickers.regionOptions,
    regionTemplateOptions: pickers.regionTemplateOptions,
    regionFieldHidden:     pickers.regionFieldHidden,
    regionRequired:        pickers.regionRequired,
    country:               row.country ?? '',
    phone:                row.phone ?? '',
    whatsapp:             row.whatsapp ?? '',
    birthDay:             parts.day,
    birthMonth:           parts.month,
    birthYear:            parts.year,
    emailVisibilityOptions: emailVisibilityOptionsFor(row.id, row.email_visibility),
    emailVisibilityLocked: contactEmailLocked(row.id),
    genderOptions: genderOptionsFor(row, row.gender ?? ''),
    firstCompetitionYear: row.first_competition_year === null ? '' : String(row.first_competition_year),
    phoneVisible:            row.phone_visible === 1,
    whatsappVisible:         row.whatsapp_visible === 1,
    searchable:              row.searchable === 1,
    showCompetitiveResults:  row.show_competitive_results === 1,
    showFirstCompetitionYear: row.show_first_competition_year === 1,
    showGender:              row.show_gender === 1,
    links: memberService.listMemberLinkSlots(row.id)
      .map((l, i) => ({ slot: i + 1, label: l.label, url: l.url })),
  };
}

// The profile form as the administrator submitted it, so a refused correction
// comes back holding every value they typed rather than the stored record. A
// box is ticked exactly when its submission would store it ticked.
function submittedProfileForm(row: AdminMemberRow, input: ProfileEditInput): AdminMemberRecordContent['profileForm'] {
  const ticked = (value: string | string[]): boolean =>
    (Array.isArray(value) ? value[value.length - 1] : value) === '1';
  const pickers = locationPickers(input.country, input.region);
  return {
    city:                  input.city,
    region:                input.region,
    regionOptions:         pickers.regionOptions,
    regionTemplateOptions: pickers.regionTemplateOptions,
    regionFieldHidden:     pickers.regionFieldHidden,
    regionRequired:        pickers.regionRequired,
    country:               input.country,
    phone:                 input.phone,
    whatsapp:              input.whatsapp,
    birthDay:              input.birthDay,
    birthMonth:            input.birthMonth,
    birthYear:             input.birthYear,
    emailVisibilityOptions: emailVisibilityOptionsFor(row.id, input.emailVisibility),
    emailVisibilityLocked: contactEmailLocked(row.id),
    genderOptions: genderOptionsFor(row, input.gender),
    firstCompetitionYear:     input.firstCompetitionYear,
    phoneVisible:             ticked(input.phoneVisible),
    whatsappVisible:          ticked(input.whatsappVisible),
    searchable:               ticked(input.searchable),
    showCompetitiveResults:   ticked(input.showCompetitiveResults),
    showFirstCompetitionYear: ticked(input.showFirstCompetitionYear),
    showGender:               ticked(input.showGender),
    links: input.links.map((l, i) => ({ slot: i + 1, label: l.label, url: l.url })),
  };
}

/** Plain names for the profile fields, so a confirmation reads as English. */
const PROFILE_FIELD_LABEL: Record<string, string> = {
  city: 'City',
  region: 'Region',
  country: 'Country',
  recordCountry: 'Country on the competition record',
  phone: 'Phone',
  whatsapp: 'WhatsApp',
  birthDate: 'Date of birth',
  emailVisibility: 'Who can see the contact email',
  phoneVisible: 'Phone shown to members',
  whatsappVisible: 'WhatsApp shown to members',
  searchable: 'Listed in member search',
  firstCompetitionYear: 'First competition year',
  showCompetitiveResults: 'Competition results shown',
  showFirstCompetitionYear: 'First competition year shown',
  showGender: 'Gender shown to members',
  gender: 'Gender',
  links: 'Links',
};

/**
 * A stored value as a confirmation screen should read it. The flags are stored
 * as 0 and 1 and an administrator is being asked to approve a change, so they
 * are shown as the words they mean rather than as the digits they are.
 */
function displayFieldValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(none)';
  if (value === 0) return 'No';
  if (value === 1) return 'Yes';
  if (Array.isArray(value)) return value.length > 0 ? value.join('; ') : '(none)';
  return String(value);
}

/**
 * The whole submission, carried across the confirmation so the commit writes
 * exactly what was previewed rather than re-reading a form the administrator
 * has since left.
 */
function profileHiddenFields(input: ProfileEditInput, reason: string | null): HiddenField[] {
  const fields: HiddenField[] = [
    { name: 'city', value: input.city },
    { name: 'region', value: input.region },
    { name: 'country', value: input.country },
    { name: 'phone', value: input.phone },
    { name: 'whatsapp', value: input.whatsapp },
    { name: 'birthDay', value: input.birthDay },
    { name: 'birthMonth', value: input.birthMonth },
    { name: 'birthYear', value: input.birthYear },
    { name: 'emailVisibility', value: input.emailVisibility },
    { name: 'gender', value: input.gender },
    { name: 'firstCompetitionYear', value: input.firstCompetitionYear },
  ];
  // A checkbox posts nothing when unticked, so each flag is carried as its
  // resolved value rather than by its presence, which is what a hidden field
  // cannot express.
  for (const [name, value] of [
    ['phoneVisible', input.phoneVisible],
    ['whatsappVisible', input.whatsappVisible],
    ['searchable', input.searchable],
    ['showCompetitiveResults', input.showCompetitiveResults],
    ['showFirstCompetitionYear', input.showFirstCompetitionYear],
    ['showGender', input.showGender],
  ] as const) {
    const resolved = Array.isArray(value) ? value[value.length - 1] : value;
    fields.push({ name, value: resolved === '1' ? '1' : '0' });
  }
  // Repeated names rather than indexed ones, matching the member's own form, so
  // one request assembler reads both and there is no second naming convention
  // for the same submission.
  for (const link of input.links) {
    fields.push({ name: 'link_label', value: link.label });
    fields.push({ name: 'link_url', value: link.url });
  }
  fields.push({ name: 'reason', value: reason ?? '' });
  return fields;
}

/**
 * The picture currently on the member's profile, or null.
 *
 * Read from the member's own pointer rather than from the avatar media row,
 * because a taken-down picture keeps its row: the row carries the reason and
 * the decision, and the takedown detaches it by clearing this pointer. Asking
 * the media table instead would report a removed picture as still present, and
 * offer an administrator a control that refuses.
 */
function currentAvatar(memberId: string): { id: string; s3_key_thumb: string } | null {
  const pointer = account.findMemberAvatarPointer.get(memberId) as
    | { avatar_media_id: string | null }
    | undefined;
  if (!pointer?.avatar_media_id) return null;
  const row = media.getExistingAvatarMediaId.get(memberId) as
    | { id: string; s3_key_thumb: string }
    | undefined;
  return row && row.id === pointer.avatar_media_id ? row : null;
}

/**
 * A tier this surface may set. Rejects director standing explicitly rather than
 * relying on the dropdown to omit it, because a crafted submission does not go
 * through the dropdown.
 */
function isTier(value: string): value is MemberTier {
  return MEMBER_RECORD_TIER_VALUES.includes(value as MemberTier);
}

/**
 * The stored Active Player expiry is a moment; the form takes a date. A
 * corrected date means the standing runs to the end of that day, so a member
 * corrected to today keeps the day out rather than losing it at midnight.
 */
/** Whether two stored expiry moments fall on the same calendar day. */
function sameExpiryDate(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return a.slice(0, 10) === b.slice(0, 10);
}

function expiryDateToMoment(dateValue: string): string | null {
  const date = dateValue.trim();
  if (!date) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ValidationError('Enter the expiry as a date, or leave it blank to end the standing.');
  }
  const moment = new Date(`${date}T23:59:59.999Z`);
  if (Number.isNaN(moment.getTime())) {
    throw new ValidationError('Enter a real calendar date.');
  }
  return moment.toISOString();
}

/** Whether an administrator may restrict this account or record a board decision on it. */
function accountIsDisciplinable(row: AdminMemberRow): boolean {
  return row.is_admin === 0 && row.is_system === 0 && !row.deleted_at && !row.personal_data_purged_at;
}

/** Why this account's standing restriction cannot be lifted, as the record says it, or null. */
function liftBlockedNoteFor(row: AdminMemberRow): string | null {
  const reason = row.restricted_at && !row.deleted_at ? memberDisciplineService.liftBlockedReason(row) : null;
  if (reason === null || reason === EXPELLED_LIFT_BLOCKED) return reason;
  return `This restriction is a suspension the board decided. It lifts by itself on ${dateOrDash(row.restricted_until)}, and no administrator can lift it sooner.`;
}

const DISCIPLINE_OUTCOME_LABEL: Record<DisciplineOutcome, string> = {
  suspended:      'Suspended',
  expelled:       'Expelled',
  other_sanction: 'Sanctioned in another way',
  no_action:      'No action',
};

const DISCIPLINE_OUTCOME_ORDER: readonly DisciplineOutcome[] = ['suspended', 'expelled', 'other_sanction', 'no_action'];

/** The decision form's fields as typed, cleaned the way every admin text field is. */
function cleanDecisionInput(input: DecisionInput): DecisionInput {
  return {
    ...input,
    decidedBy: cleanUserText(input.decidedBy, 'single_line', 'decided_by'),
    reason:    cleanUserText(input.reason, 'single_line', 'reason'),
    noticeReasons:  cleanUserText(input.noticeReasons, 'multi_line', 'notice_reasons'),
    memberResponse: cleanUserText(input.memberResponse, 'multi_line', 'member_response'),
  };
}

function outcomeLabel(d: { outcome: DisciplineOutcome; suspendedUntil: string | null }): string {
  return d.outcome === 'suspended' && d.suspendedUntil
    ? `Suspended until ${formatDateDisplay(d.suspendedUntil)}`
    : DISCIPLINE_OUTCOME_LABEL[d.outcome];
}

/** What recording each outcome does to the account, said before it is done. */
function decisionSummary(row: AdminMemberRow, d: CheckedDecision, effect: RestrictionEffect): string {
  if (effect === 'none') {
    return 'A later decision is already on file, so this one is recorded and changes no restriction. '
      + emailNote(row, 'The member is emailed the decision.');
  }
  switch (d.outcome) {
    case 'suspended':
      if (effect === 'lifts') {
        return 'The end date has passed, so the decision is recorded and any restriction on the account '
          + `is lifted. ${emailNote(row, 'The member is emailed the decision.')}`;
      }
      return 'The account is restricted until the end date: the member is signed out and cannot sign '
        + 'in, and the restriction lifts by itself on that date. No administrator can lift it sooner, '
        + `because the board's decision is final. ${emailNote(row,
          'The member is emailed the decision, the reason, and that any challenge must be brought within one year.')}`;
    case 'expelled':
      return "The member's email address is barred from registering again, and the account is deleted "
        + 'as an administrator deletion deletes it: media, Community posts and blog posts at once, '
        + 'upcoming registrations withdrawn, any '
        + 'recurring donation cancelled, and personal details erased after the grace period. Past '
        + `competition results stay. ${emailNote(row,
          'The member is emailed the decision in place of the ordinary deletion notice.')}`;
    case 'other_sanction':
      return 'The decision is recorded and any restriction on the account is lifted, since the board has '
        + 'ruled. Carry out the sanction itself with the corrections on the record. '
        + emailNote(row, 'The member is emailed the decision.');
    case 'no_action':
      return 'The decision is recorded and any restriction on the account is lifted, since the board has '
        + `ruled. ${emailNote(row, 'The member is emailed that no action is taken.')}`;
  }
}

export const adminMemberService = {
  /** Whether an act's notice reaches this member, for another administrator page that promises one. */
  memberGetsEmail(memberId: string): boolean {
    return getsEmail(readMember(memberId));
  },

  /**
   * The lookup. An administrator names a member by exact id, profile URL or
   * login email, or by part of their display name in any of its nickname forms.
   * The same query also finds old footbag.org accounts and historical records,
   * each listed in a group of its own so it is always clear which is which.
   */
  getMemberLookupPage(rawQuery: string): PageViewModel<AdminMemberLookupContent> {
    const query = typedQuery(rawQuery);
    const title = 'Members';
    let results: LookupResultView[] = [];
    let hasMore = false;
    let errorMessage: string | undefined;
    let legacyAccounts = emptyGroup<AdminLegacyAccountView>();
    let historicalRecords = emptyGroup<MemberFindRecordView>();

    if (query !== '' && query.length < MIN_LOOKUP_QUERY) {
      errorMessage = `Enter at least ${MIN_LOOKUP_QUERY} letters of the name, or a login email.`;
    } else if (query !== '') {
      const variants = nicknameQueryVariants(query);
      // One over the cap, so a full page of results can be told apart from a
      // set that was truncated. The extra row is dropped before rendering.
      // The profile URL is stored lowercase, so the exact-key comparison is made
      // against the lowered query; otherwise an administrator who types it with
      // any capital misses the member entirely. A pasted profile address is
      // searched as the slug it holds.
      const key = slugInProfileAddress(query) ?? query.toLowerCase();
      // Each member with how their name matched. A nickname form is not what was
      // typed, so it ranks with the converted spellings.
      const found = new Map<string, number>();
      for (const [i, variant] of variants.entries()) {
        for (const { id, match_rank: rank } of account.findMemberIdsForAdminSearch.all(
          variant, query, key, key, LOOKUP_LIMIT + 1,
        ) as Array<{ id: string; match_rank: number }>) {
          if (!found.has(id)) found.set(id, i === 0 ? rank : NAME_MATCH_CONVERTED);
        }
      }
      const rows = [...found.keys()].map((id) => readMember(id)).sort((a, b) =>
        convertedLast(found.get(a.id)!, found.get(b.id)!)
        || a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' })
        || a.id.localeCompare(b.id));
      hasMore = rows.length > LOOKUP_LIMIT;
      results = rows.slice(0, LOOKUP_LIMIT).map((row) => {
        const tier = getTierStatus(row.id);
        const location = [row.city, row.region, row.country].filter(Boolean).join(', ');
        return {
          memberId:    row.id,
          displayName: row.display_name,
          recordHref:  recordHref(row.id),
          facts:       [row.slug, location].filter((f): f is string => Boolean(f)),
          // The short chip form, which is the one home for a tier on a row
          // surface. Tier 0 carries none, so an ordinary member's row stays
          // quiet and the chips that appear all mean something. The two honors
          // show wherever the tier does; board standing is the Tier 3 chip.
          badges:      [
            tierBadgeShort(tier.tier_status),
            row.is_hof ? 'Hall of Fame' : null,
            row.is_bap ? 'Big Add Posse' : null,
            ...stateLabelsFor(row),
          ].filter((b): b is string => Boolean(b)),
        };
      });

      const legacy = adminLegacyAccountService.findAccountsForAdmin(query, variants, LOOKUP_LIMIT);
      legacyAccounts = {
        results: legacy.results,
        hasResults: legacy.results.length > 0,
        summary: groupSummary(legacy.results.length, legacy.hasMore, {
          one: 'old account', many: 'old accounts', none: 'No old footbag.org account matches.',
        }),
      };
      const records = adminHistoricalRecordService.findRecordsForMemberFind(query, LOOKUP_LIMIT);
      historicalRecords = {
        results: records.results,
        hasResults: records.results.length > 0,
        summary: groupSummary(records.results.length, records.hasMore, {
          one: 'historical record', many: 'historical records', none: 'No historical record matches.',
        }),
      };
    }

    const resultSummary = query === ''
      ? 'Search for a member by name or login email.'
      : results.length === 0
        ? 'No member matches that search.'
        : hasMore
          ? `More than ${LOOKUP_LIMIT} members match. Narrow the search to see the rest.`
          : results.length === 1
            ? 'One member matches.'
            : `${results.length} members match.`;

    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_members', title,
        instructions: {
          what: 'Finds anyone the platform holds: member accounts, old footbag.org accounts and historical records, by part of the name, a nickname form, a login or old email, or an id.',
          why: 'It reaches accounts that member search hides: those held back from search, those inside the deletion grace period, and those marked deceased.',
          how: 'Type at least two characters, then open a result. Every correction starts from the member\'s record.',
          headsUp: ['This page shows private details.'],
        },
      },
      content: {
        query,
        hasQuery:   query !== '',
        results,
        hasResults: results.length > 0,
        resultSummary,
        hasMore,
        legacyAccounts,
        historicalRecords,
        errorMessage,
      },
    };
  },

  /**
   * The lookup's matches as plain rows, for an administrator's form that picks
   * one member (assigning an event organizer): the same population and the
   * same matching (exact id, profile address or login email, or part of the
   * name), keeping only the members `accept` takes, at most `limit` of them.
   */
  lookupMembersForPicker(
    rawQuery: string,
    opts: { limit: number; accept: (memberId: string) => boolean },
  ): { tooShort: boolean; hasMore: boolean; results: Array<{ memberId: string; displayName: string; location: string | null }> } {
    const query = typedQuery(rawQuery);
    if (query.length < MIN_LOOKUP_QUERY) return { tooShort: true, hasMore: false, results: [] };
    const key = slugInProfileAddress(query) ?? query.toLowerCase();
    // Every match is read, not the first page of them: `accept` turns matches
    // away, and a member sorting after many it turns away is still offered.
    const matches = account.findMemberIdsForAdminSearch.all(key, query, key, key, NO_LIMIT) as Array<{ id: string }>;
    const ids: string[] = [];
    for (const { id } of matches) {
      if (ids.length > opts.limit) break;
      if (opts.accept(id)) ids.push(id);
    }
    const rows = ids.slice(0, opts.limit).map((id) => {
      const row = readMember(id);
      return {
        memberId: row.id,
        displayName: row.display_name,
        location: personLocation(row.city, row.region, row.country)?.text ?? null,
      };
    });
    return { tooShort: false, hasMore: ids.length > opts.limit, results: rows };
  },

  /**
   * The member record: everything an administrator acts on, in one place.
   *
   * `requestId` names the work queue item the administrator came from. When it
   * is this member's own open request to correct their name or profile URL, that
   * form's reason starts by saying so; any other id is ignored. The member's
   * message is never shown here.
   */
  getMemberRecordPage(
    memberId: string,
    opts: {
      outcome?: string | null; errorMessage?: string; refusal?: MemberRecordRefusal; requestId?: string;
    } = {},
  ): PageViewModel<AdminMemberRecordContent> {
    const row = readMember(memberId);
    const refusal = opts.refusal;
    const request = opts.requestId ? memberCorrectionRequest(opts.requestId, row.id) : null;
    const requestReason = (form: 'name' | 'slug'): string => (request?.kind === form
      ? `Requested by the member through the contact form on ${formatDateDisplay(request.openedAt.slice(0, 10), { style: 'long' })}.`
      : '');
    // The refused form's own fields come back as typed; a field the refusal
    // left out (the one sent in a shape the form never sends) shows blank.
    const kept = (form: MemberCorrectionForm, field: string, stored: string): string =>
      refusal?.form === form ? (refusal.values[field] ?? '') : stored;
    const tier = getTierStatus(row.id);
    const activePlayer = getActivePlayerStatus(row.id);
    const links = account.findIdentityLinks.get(row.id) as
      | {
          legacy_member_id: string | null;
          legacy_claimed_at: string | null;
          historical_person_id: string | null;
          historical_person_name: string | null;
        }
      | undefined;

    const identityLinks: FactRow[] = [];
    if (links?.legacy_member_id) {
      identityLinks.push({ label: 'Old footbag.org account', value: links.legacy_member_id });
      identityLinks.push({ label: 'Claimed', value: dateOrDash(links.legacy_claimed_at) });
    }
    if (links?.historical_person_id) {
      identityLinks.push({
        label: 'Historical record',
        value: links.historical_person_name ?? links.historical_person_id,
      });
    }

    const expiresAt = activePlayer.active_player_expires_at;
    const decisionRows = memberDisciplineService.listDecisions(row.id);
    const location = [row.city, row.region, row.country].filter(Boolean).join(', ');
    // A correction just applied outranks the account's standing state, because
    // it is the answer to what the administrator did a moment ago.
    const outcomeNotice = opts.outcome && isCorrectionOutcome(opts.outcome)
      ? outcomeNoticeFor(row, opts.outcome)
      : undefined;

    return {
      // The tab title is fixed rather than the member's name: the layout
      // prefixes it with the site name, and a member whose own name carries
      // that word would read as nonsense there.
      seo:  { title: 'Member Record', noindex: true },
      page: {
        sectionKey: '',
        pageKey:    'admin_member_record',
        title:      row.display_name,
        // A standing note about the account (deceased, deletion pending) is not
        // an outcome, so it carries no tone and reads neutral.
        notice:     outcomeNotice ? outcomeNotice[1] : recordNotice(row),
        ...(outcomeNotice ? { noticeTone: outcomeNotice[0] } : {}),
        instructions: {
          what: 'Shows one member\'s standing and details, and offers every correction an administrator can make to them.',
          why: 'It is the one place to fix what a member cannot fix for themselves.',
          how: 'Open the correction you need, fill it in, and review it on the confirm page before it is written.',
          headsUp: [
            'A reason is optional except where the form says it is required.',
            'Every correction is recorded in the member\'s audit history.',
            emailNote(row, 'Correcting the name, profile address, tier, Active Player standing or profile, undoing a claim, or removing the profile photo, emails the member, and the email includes any reason you give.')
              + (identityAccessService.mayBeSentResetLink(row)
                ? ' The one exception is the password reset link, which takes no reason.'
                : ''),
            'Changing the login email logs the member out everywhere and emails both addresses, without your reason.',
            'Removing a profile photo deletes the files for good.',
            getsEmail(row)
              ? 'Deleting an account is permanent: their media goes at once, and the member is emailed your reason.'
              : 'Deleting an account is permanent: their media goes at once. The member is not emailed.',
            getsEmail(row)
              ? 'Restricting an account signs the member out at once and emails them your reason. Record a suspension or expulsion only once the IFPA board has decided it.'
              : 'Restricting an account signs the member out at once. The member is not emailed. Record a suspension or expulsion only once the IFPA board has decided it.',
            'Marking someone deceased sends nothing.',
          ],
        },
      },
      navigation: {
        contextLinks: [{ label: 'Back to the Member Lookup', href: '/admin/members' }],
      },
      content: {
        memberId:        row.id,
        displayName:     row.display_name,
        slugLabel:       displayOrDash(row.slug),
        profileHref:     row.slug ? `/members/${row.slug}` : null,
        isSystemAccount: row.is_system === 1,
        identifyingFacts: [
          row.slug ? `Profile URL ${row.slug}` : null,
          `Member id ${row.id}`,
          location || null,
        ].filter((f): f is string => Boolean(f)),
        // The short chip form here; the fuller label has its own row in the
        // membership block below, where there is room for it.
        stateLabels: [tierBadgeShort(tier.tier_status), ...stateLabelsFor(row)]
          .filter((b): b is string => Boolean(b)),
        identity: [
          { label: 'Display name', value: row.display_name },
          { label: 'Recorded legal name', value: displayOrDash(row.real_name) },
          { label: 'Given names', value: displayOrDash(row.given_names) },
          { label: 'Family name', value: displayOrDash(row.family_name) },
          { label: 'Member id', value: row.id },
          { label: 'Profile URL', value: displayOrDash(row.slug) },
        ],
        standing: [
          { label: 'Membership tier', value: TIER_LABEL[tier.tier_status] },
          {
            label: 'Underlying tier',
            value: tier.underlying_tier_status ? TIER_LABEL[tier.underlying_tier_status] : '—',
          },
          {
            label: 'Active Player',
            value: activePlayer.is_active_player === 1 ? 'Current' : 'None',
          },
          { label: 'Active Player expiry', value: dateOrDash(expiresAt) },
          {
            label: 'Honors and roles',
            value: [
              row.is_hof ? 'Hall of Fame' : null,
              row.is_bap ? 'Big Add Posse' : null,
              row.is_board ? 'IFPA Board' : null,
            ].filter(Boolean).join(', ') || '—',
          },
        ],
        accountState: [
          { label: 'Registered', value: dateOrDash(row.created_at) },
          { label: 'Email verified', value: dateOrDash(row.email_verified_at) },
          { label: 'Email delivery', value: emailStatusLabel(row.id, row.email_status) },
          { label: 'Last signed in', value: dateOrDash(row.last_login_at) },
          { label: 'Deceased', value: row.is_deceased === 1 ? dateOrDash(row.deceased_at) : 'No' },
          { label: 'Restricted', value: row.restricted_at ? dateOrDash(row.restricted_at) : 'No' },
          ...(row.restricted_at ? [
            { label: 'Restriction reason', value: displayOrDash(row.restriction_reason) },
            { label: 'Board suspension ends', value: dateOrDash(row.restricted_until) },
          ] : []),
          { label: 'Deleted', value: dateOrDash(row.deleted_at) },
          { label: 'Deletion grace ends', value: dateOrDash(row.deletion_grace_expires_at) },
          { label: 'Personal data purged', value: dateOrDash(row.personal_data_purged_at) },
        ],
        contact: [
          { label: 'Login email', value: displayOrDash(row.login_email) },
          { label: 'Location', value: location || '—' },
          { label: 'Phone', value: displayOrDash(row.phone) },
          { label: 'WhatsApp', value: displayOrDash(row.whatsapp) },
          { label: 'Date of birth', value: dateOrDash(row.birth_date) },
          { label: 'Gender', value: genderLabel(row.gender) },
          { label: 'IFPA joined', value: dateOrDash(row.ifpa_join_date) },
        ],
        identityLinks,
        hasIdentityLinks: identityLinks.length > 0,
        form: {
          givenNames:  kept('name', 'given_names', row.given_names ?? ''),
          familyName:  kept('name', 'family_name', row.family_name ?? ''),
          displayName: kept('name', 'display_name', row.display_name),
          slug:        kept('slug', 'slug', row.slug ?? ''),
          tierOptions: refusal?.form === 'tier'
            ? tierOptionsFor(tier.tier_status).map((o) => ({ ...o, selected: o.value === refusal.values['tier'] }))
            : tierOptionsFor(tier.tier_status),
          activePlayerExpiryDate: kept('activePlayer', 'expires_on', expiresAt ? expiresAt.slice(0, 10) : ''),
          loginEmail:  kept('loginEmail', 'login_email', ''),
        },
        canChangeLoginEmail: row.is_system === 0 && row.is_deceased === 0
          && !row.deleted_at && !row.personal_data_purged_at,
        loginEmailAction:   `/admin/members/${row.id}/login-email`,
        canSendResetLink:   identityAccessService.mayBeSentResetLink(row),
        resetLinkAction:    `/admin/members/${row.id}/reset-link`,
        claimUndoAction:    `/admin/members/${row.id}/claim/undo`,
        nameAction:         `/admin/members/${row.id}/name`,
        slugAction:         `/admin/members/${row.id}/slug`,
        tierAction:         `/admin/members/${row.id}/tier`,
        isCurrentDirector:  tier.tier_status === 'tier3',
        profileForm:        profileFormFor(row, refusal?.form === 'profile' ? refusal.profile : undefined),
        canCorrectIdentity: row.account_erased === 0,
        canChangeStanding:  !row.deleted_at && row.account_erased === 0,
        canCorrectProfile:  profileIsCorrectable(row),
        profileAction:      `/admin/members/${row.id}/profile`,
        activePlayerAction: `/admin/members/${row.id}/active-player`,
        hasAvatar:          currentAvatar(row.id) !== null,
        avatarRemoveAction: `/admin/members/${row.id}/avatar/remove`,
        canClearBio:        profileIsCorrectable(row) && (row.bio ?? '') !== '',
        bioClearAction:     `/admin/members/${row.id}/bio/clear`,
        canMarkDeceased:     row.is_deceased === 0 && row.is_system === 0 && row.account_erased === 0,
        canRevertDeceased:   row.is_deceased === 1 && !deceasedMarkingService.reversalWindowPassed(row),
        deceasedMarkAction:   `/admin/members/${row.id}/deceased`,
        deceasedRevertAction: `/admin/members/${row.id}/deceased/revert`,
        deceasedGraceNote:    deceasedGraceNote(),
        canDeleteAccount:     accountIsDeletable(row),
        memberIsEmailed:      getsEmail(row),
        reasonEmailNote:      emailNote(row, 'The member is emailed the reason you give.'),
        deleteAccountAction:  `/admin/members/${row.id}/delete`,
        canRestrict:          accountIsDisciplinable(row) && !row.restricted_at,
        restrictAction:       `/admin/members/${row.id}/restrict`,
        canLift:              accountIsDisciplinable(row) && memberDisciplineService.canLift(row),
        liftAction:           `/admin/members/${row.id}/restrict/lift`,
        liftBlockedNote:      liftBlockedNoteFor(row),
        canRecordDiscipline:  accountIsDisciplinable(row),
        disciplineAction:     `/admin/members/${row.id}/discipline`,
        disciplineForm: {
          decidedBy:      kept('discipline', 'decided_by', ''),
          outcomeOptions: DISCIPLINE_OUTCOME_ORDER.map((value) => ({
            value,
            label:    DISCIPLINE_OUTCOME_LABEL[value],
            selected: refusal?.form === 'discipline' && refusal.values['outcome'] === value,
          })),
          noticeDate:     kept('discipline', 'notice_date', ''),
          hearingDate:    kept('discipline', 'hearing_date', ''),
          decisionDate:   kept('discipline', 'decision_date', ''),
          suspendedUntil: kept('discipline', 'suspended_until', ''),
          noticeReasons:  kept('discipline', 'notice_reasons', ''),
          memberResponse: kept('discipline', 'member_response', ''),
        },
        decisions: decisionRows.map((d) => ({
          heading: `${outcomeLabel({ outcome: d.outcome, suspendedUntil: d.suspended_until })}, decided ${dateOrDash(d.decision_date)}`,
          facts: [
            { label: 'Decided by', value: d.decided_by },
            { label: 'Notice given', value: dateOrDash(d.notice_date) },
            { label: 'Opportunity to be heard', value: dateOrDash(d.hearing_date) },
            { label: 'Reason', value: d.reason },
            { label: 'Reasons given in the notice', value: d.notice_reasons },
            { label: "The member's response", value: d.member_response ?? 'None received' },
            { label: 'Recorded', value: dateOrDash(d.created_at) },
          ],
        })),
        hasDecisions: decisionRows.length > 0,
        elsewhereLinks: [
          { label: "This member's history in the audit log", href: `/admin/audit-log?member=${row.id}` },
          { label: 'The Honor Tier Grant Page, Where a Grant Names Its Own Member', href: '/admin/honor-grants' },
          { label: 'The Admin Roles Page, Where a Grant Names Its Own Member', href: '/admin/admin-roles' },
        ],
        errorMessage:       opts.errorMessage,
        fieldErrors: refusal ? { [refusal.form]: refusal.fieldErrors ?? {} } : {},
        openForm:    refusal ? { [refusal.form]: true } : {},
        reasons: {
          name:         kept('name', 'reason', requestReason('name')),
          slug:         kept('slug', 'reason', requestReason('slug')),
          tier:         kept('tier', 'reason', ''),
          activePlayer: kept('activePlayer', 'reason', ''),
          profile:      kept('profile', 'reason', ''),
          avatar:       kept('avatar', 'reason', ''),
          bio:          kept('bio', 'reason', ''),
          delete:      kept('delete', 'reason', ''),
          restrict:     kept('restrict', 'reason', ''),
          lift:         kept('lift', 'reason', ''),
          discipline:   kept('discipline', 'reason', ''),
          loginEmail:   kept('loginEmail', 'reason', ''),
          claimUndo:    kept('claimUndo', 'reason', ''),
        },
      },
    };
  },

  /**
   * Preview a name correction: resolve the member, run the same rules the
   * commit will run, and show what would change. Nothing is written.
   */
  previewNameCorrection(
    memberId: string,
    input: { givenNames: string; familyName: string; displayName: string },
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    // Running the correction against the member's current names tells us both
    // that the input is legal and exactly which names would move, without a
    // second copy of the rules living here.
    const preview = identityAccessService.previewMemberNames(row.id, input);

    const changes: ChangeRow[] = [
      { label: 'Given names', before: displayOrDash(row.given_names), after: displayOrDash(preview.givenNames) },
      { label: 'Family name', before: displayOrDash(row.family_name), after: displayOrDash(preview.familyName) },
      { label: 'Display name', before: row.display_name, after: preview.displayName },
      { label: 'Recorded legal name', before: displayOrDash(row.real_name), after: preview.realName },
      ...preview.recordLines,
    ].filter((c) => c.before !== c.after);

    return confirmEnvelope('Confirm: Correct the Member Name', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: 'The corrected name is held to every rule a name is held to at registration. '
        + "The member's profile URL, their provenance tags, and their galleries are untouched. "
        + 'Their old competition record, and the results that carried the old name, change to match the display name.',
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: changes.length > 0 ? null : 'These are the names the record already holds. Nothing would change.',
      reason,
      hiddenFields: [
        { name: 'given_names',  value: input.givenNames },
        { name: 'family_name',  value: input.familyName },
        { name: 'display_name', value: input.displayName },
        { name: 'reason',       value: reason ?? '' },
      ],
      confirmAction: `/admin/members/${row.id}/name/confirm`,
      confirmLabel:  'Yes, Correct the Name',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit a name correction. Re-resolves and re-validates before writing. */
  applyNameCorrection(
    actorId: string,
    memberId: string,
    input: { givenNames: string; familyName: string; displayName: string },
    rawReason: string,
  ): CorrectionOutcome {
    const reason = optionalReason(rawReason, MAX_REASON);
    const result = identityAccessService.correctMemberNames(actorId, memberId, input, reason);
    return result.status === 'corrected' ? 'name_corrected' : 'name_unchanged';
  },

  /** Preview a new login email, run through every check the commit runs. Nothing is written. */
  previewLoginEmailChange(
    actorId: string, memberId: string, rawEmail: string, rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const change = identityAccessService.previewLoginEmail(actorId, row.id, rawEmail);
    const reason = requireReason(rawReason);
    return confirmEnvelope('Confirm: Change the Login Email', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: 'The member is logged out everywhere, and any unused password reset link stops working. '
        + 'Both addresses are emailed. The member gets back in by choosing Forgot Password with the new address.',
      changes: change.unchanged
        ? []
        : [{ label: 'Login email', before: displayOrDash(change.before), after: change.after }],
      hasChanges:      !change.unchanged,
      noChangeMessage: change.unchanged ? 'This is the login email the account already has. Nothing would change.' : null,
      caution: 'Whoever controls the new address controls the account. Check who is asking before you go on.',
      reason,
      hiddenFields: [
        { name: 'login_email', value: change.after },
        { name: 'reason',      value: reason },
      ],
      confirmAction: `/admin/members/${row.id}/login-email/confirm`,
      confirmLabel:  'Yes, Change the Login Email',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit a new login email. Re-resolves and re-validates before writing. */
  async applyLoginEmailChange(
    actorId: string, memberId: string, rawEmail: string, rawReason: string,
  ): Promise<CorrectionOutcome> {
    const row = readMember(memberId);
    const result = await identityAccessService.replaceLoginEmail(actorId, row.id, rawEmail, requireReason(rawReason));
    if (result.status === 'provider_unreachable') return 'login_email_provider_unreachable';
    return result.status === 'already_held' ? 'login_email_unchanged' : 'login_email_replaced';
  },

  /** Send a reset link to a member whose mail was stopped. A press that repeats
   *  one from seconds ago reports what that one did. */
  async sendResetLink(actorId: string, memberId: string): Promise<CorrectionOutcome> {
    const row = readMember(memberId);
    const result = await identityAccessService.sendResetLinkByAdministrator(actorId, row.id);
    return result.status === 'provider_unreachable' ? 'reset_link_provider_unreachable' : 'reset_link_sent';
  },

  /**
   * Preview undoing the claims a member confirmed: what goes is read from the
   * undo itself, rehearsed and rolled back. Nothing is written.
   */
  previewClaimUndo(actorId: string, memberId: string, rawReason: string): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    const effects = identityAccessService.previewClaimUndo(actorId, row.id, reason);
    const changes: ChangeRow[] = [];
    if (effects) {
      const gone = (label: string, before: string, after = 'None'): void => { changes.push({ label, before, after }); };
      if (effects.removesAccountId) gone('Old footbag.org account', effects.removesAccountId);
      if (effects.removesRecordName) gone('Competition record', effects.removesRecordName);
      if (effects.removesTierGrant) gone('Membership tier', TIER_LABEL[effects.tierBefore], TIER_LABEL[effects.tierAfter]);
      if (effects.removesHof) gone('Hall of Fame', 'Yes', 'No');
      if (effects.removesBap) gone('Big Add Posse', 'Yes', 'No');
      if (effects.clearsRecordDeceasedMark) gone('Deceased mark on the competition record', 'Yes', 'No');
      if (effects.clearedFields.length > 0) {
        gone('Details the claim filled in', effects.clearedFields.join(', '), 'Cleared');
      }
      if (effects.restoresFirstCompetitionYear) {
        gone('First competition year', 'From the claimed record', 'The one the member entered');
      }
    }
    return confirmEnvelope('Confirm: Undo a Claim', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: 'Every record this member claimed is taken off their account and can be claimed or linked again. '
        + 'They stay a member, and the details they entered themselves stay as they are. '
        + emailNote(row, 'They are emailed your reason.'),
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: changes.length > 0 ? null : 'This member holds no claimed record. Nothing would change.',
      reason,
      hiddenFields:  [{ name: 'reason', value: reason }],
      confirmAction: `/admin/members/${row.id}/claim/undo/confirm`,
      confirmLabel:  'Yes, Undo the Claim',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit the undo through the service that owns every claim. */
  applyClaimUndo(actorId: string, memberId: string, rawReason: string): CorrectionOutcome {
    const row = readMember(memberId);
    const result = identityAccessService.undoClaim(actorId, row.id, requireReason(rawReason));
    return result.status === 'already_held' ? 'claim_nothing_to_undo' : 'claim_undone';
  },

  /** Preview a tier change. Nothing is written. */
  previewTierChange(
    memberId: string,
    rawTier: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    const tier = rawTier.trim();
    if (!isTier(tier)) {
      throw new ValidationError(
        'Choose one of the three membership tiers. Director standing is set on the Honor Tier Grants page.',
      );
    }
    assertStandingCorrectable(row.id);
    const current = getTierStatus(row.id);
    refuseDirectorTierChange(current.tier_status);
    if (!reason && tierOverrideNeedsReason(current.tier_status, tier)) throw new ValidationError(REASON_MISSING);
    const endsActivePlayer = current.tier_status === 'tier0' && tier !== 'tier0'
      && getActivePlayerStatus(row.id).is_active_player === 1;

    const changes: ChangeRow[] = current.tier_status === tier
      ? []
      : [{ label: 'Membership tier', before: TIER_LABEL[current.tier_status], after: TIER_LABEL[tier] }];

    return confirmEnvelope('Confirm: Change the Membership Tier', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: `${emailNote(row, 'The member is emailed about a change to their membership status.')} ${endsActivePlayer
        ? 'This ends their Active Player period.'
        : 'Active Player standing is managed separately from the membership tier.'}`,
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: changes.length > 0
        ? null
        : reason
          ? 'The member already holds this tier. Recording it again writes a ledger entry carrying the new reason, and sends no email.'
          : SAME_TIER_NO_REASON,
      reason,
      hiddenFields: [
        { name: 'tier',   value: tier },
        { name: 'reason', value: reason ?? '' },
      ],
      confirmAction: `/admin/members/${row.id}/tier/confirm`,
      confirmLabel:  'Yes, Change the Tier',
      cancelHref:    recordHref(row.id),
    }, { recordsReason: reason !== null });
  },

  /** Commit a tier change through the service that owns the tier ledger. */
  applyTierChange(
    actorId: string,
    memberId: string,
    rawTier: string,
    rawReason: string,
  ): CorrectionOutcome {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    const tier = rawTier.trim();
    if (!isTier(tier)) {
      throw new ValidationError(
        'Choose one of the three membership tiers. Director standing is set on the Honor Tier Grants page.',
      );
    }
    const wasTier = getTierStatus(row.id).tier_status;
    refuseDirectorTierChange(wasTier);
    if (!reason && tierOverrideNeedsReason(wasTier, tier)) throw new ValidationError(REASON_MISSING);
    // The ledger owner records a same-tier correction as a reason-only entry and
    // sends no email, or writes nothing without a reason, and the notice must
    // say which of the three happened.
    const result = adminOverride(actorId, row.id, tier, reason);
    switch (result.status) {
      case 'changed':   return 'tier_changed';
      case 'recorded':  return 'tier_recorded';
      case 'unchanged': return 'tier_unchanged';
    }
  },

  /**
   * Preview a profile-URL correction. Nothing is written, and the confirmation
   * states what the member's shared links meet: the old address stops working.
   */
  previewSlugCorrection(
    memberId: string,
    rawSlug: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    // Runs the rules the commit runs, so an address the rules refuse never
    // reaches a confirmation screen.
    const { slug, tagLines } = identityAccessService.previewMemberSlug(memberId, rawSlug);

    const changes: ChangeRow[] = slug === row.slug
      ? []
      : [{ label: 'Profile URL', before: displayOrDash(row.slug), after: slug }, ...tagLines];

    return confirmEnvelope('Confirm: Correct the Profile URL', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: "The member's uploader hashtag moves with them, so their uploaded media and the galleries "
        + 'built on that tag keep resolving. Galleries keep the spelling in their own identifiers, '
        + 'which were fixed when each was created. The old profile URL stops working and nothing '
        + 'redirects from it, so a link the member has already shared will lead nowhere.',
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: changes.length > 0 ? null : 'That is the profile URL the record already holds. Nothing would change.',
      caution: 'The old address stops resolving the moment this is applied, and links already shared '
        + 'to it lead nowhere.',
      reason,
      hiddenFields: [
        { name: 'slug',   value: slug },
        { name: 'reason', value: reason ?? '' },
      ],
      confirmAction: `/admin/members/${row.id}/slug/confirm`,
      confirmLabel:  'Yes, Correct the Profile URL',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit the profile-URL correction through the service that owns the rules. */
  applySlugCorrection(
    actorId: string,
    memberId: string,
    rawSlug: string,
    rawReason: string,
  ): CorrectionOutcome {
    const reason = optionalReason(rawReason, MAX_REASON);
    const result = identityAccessService.correctMemberSlug(actorId, memberId, rawSlug, reason);
    return result.status === 'corrected' ? 'slug_corrected' : 'slug_unchanged';
  },

  /**
   * Preview marking a member deceased, or reversing that marking. Nothing is
   * written. The confirmation spells out what follows, because most of what an
   * administrator expects to happen deliberately does not.
   */
  previewDeceasedChange(
    memberId: string,
    reverting: boolean,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const alreadyMarked = row.is_deceased === 1;
    if (!reverting) deceasedMarkingService.assertMarkable(row.id);

    if (reverting && !alreadyMarked) {
      throw new ValidationError('This member is not marked deceased.');
    }
    if (reverting && deceasedMarkingService.reversalWindowPassed(row)) {
      throw new ValidationError(OUTCOME_NOTICE.deceased_grace_elapsed[1]);
    }
    if (!reverting && alreadyMarked) {
      throw new ValidationError('This member is already marked deceased.');
    }

    const changes: ChangeRow[] = [{
      label:  'Deceased',
      before: alreadyMarked ? dateOrDash(row.deceased_at) : 'No',
      after:  reverting ? 'No' : 'Yes',
    }];
    const tier = getTierStatus(row.id);
    const leavesBoard = !reverting && tier.tier_status === 'tier3';
    if (leavesBoard) {
      changes.push({
        label:  'Membership tier',
        before: TIER_LABEL[tier.tier_status],
        after:  TIER_LABEL[tierAfterBoardStanding({ ...tier, is_admin: row.is_admin })],
      });
    }

    const summary = reverting
      ? 'The marking is removed and a linked historical record follows. Event registrations '
        + 'withdrawn by the marking are not reinstated, so a member returning to an event registers again. '
        + 'Board standing the marking ended is not restored; an administrator sets it again. '
        + `${deceasedGraceNote()}`
      : "The member's honors, uploaded media, competition results and club history all stay exactly as "
        + 'they are. A linked historical record is marked to match, the member is withdrawn from events '
        + 'that have not happened yet, sign-in stops, and the platform sends them nothing. Their contact '
        + `details are cleared after ${deceasedGraceDays()} days. Any recurring donation is cancelled, `
        + 'and removing the marking does not restart it. The member no longer appears on club rosters '
        + `or in member search.${leavesBoard ? ' Their board standing ends.' : ''}`;

    return confirmEnvelope(
      reverting ? 'Confirm: Remove the Deceased Marking' : 'Confirm: Mark the Member Deceased',
      {
        memberId:    row.id,
        displayName: row.display_name,
        slugLabel:   displayOrDash(row.slug),
        summary,
        changes,
        hasChanges:      true,
        noChangeMessage: null,
        // Only the marking cautions. Removing one is the reversal itself, and
        // it refuses rather than half-succeeding once the window has passed.
        ...(reverting ? {} : {
          caution: `This is reversible for ${deceasedGraceDays()} days and not after. Past that `
            + "window the member's contact details are cleared, and full account deletion is the "
            + 'only remaining path.',
        }),
        reason:          null,
        hiddenFields:    [],
        confirmAction: reverting
          ? `/admin/members/${row.id}/deceased/revert/confirm`
          : `/admin/members/${row.id}/deceased/confirm`,
        confirmLabel: reverting ? 'Yes, Remove the Marking' : 'Yes, Mark as Deceased',
        cancelHref:   recordHref(row.id),
      },
    );
  },

  /** Commit the marking, or its reversal, through the service that owns it. */
  async applyDeceasedChange(
    actorId: string,
    memberId: string,
    reverting: boolean,
  ): Promise<CorrectionOutcome> {
    if (!reverting) {
      const marked = await deceasedMarkingService.markDeceased(actorId, memberId);
      if (marked.status === 'already_held') return 'deceased_already_marked';
      return marked.recurringDonationCancelFailures > 0
        ? 'deceased_marked_donation_cancel_failed'
        : 'deceased_marked';
    }
    const result = deceasedMarkingService.revertDeceased(actorId, memberId);
    return result.status === 'reverted' ? 'deceased_reverted' : 'deceased_grace_elapsed';
  },

  /**
   * Preview deleting a registration that broke the rules: a fake name, a bogus
   * location, an account a club's co-leaders reported. Nothing is written. The
   * confirmation names everything that goes, because none of it comes back.
   */
  previewAccountDeletion(
    memberId: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    refuseUndeletable(row);
    const graceDays = readIntConfig('member_cleanup_grace_days', 90);

    return confirmEnvelope('Confirm: Delete the Account', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: "The member's photos, videos, galleries, Community posts and blog posts are deleted "
        + 'now, and any announcement waiting for approval is withdrawn. They are withdrawn from '
        + 'events that have not happened yet, any recurring donation is cancelled, and they can no '
        + 'longer sign in. Their past competition results stay on the site. Their personal details '
        + `are erased after ${graceDays} days, and their email address cannot register again until `
        + `then. ${emailNote(row, 'The member is emailed that an administrator deleted the account, with your reason.')}`,
      changes: [{ label: 'Account', before: 'Active', after: 'Deleted' }],
      hasChanges:      true,
      noChangeMessage: null,
      caution: 'This cannot be undone. The media and posts are gone the moment this is applied, and the '
        + 'platform has no way to bring the account back.',
      reason,
      hiddenFields: [{ name: 'reason', value: reason }],
      confirmAction: `/admin/members/${row.id}/delete/confirm`,
      confirmLabel:  'Yes, Delete the Account',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit the deletion through the service that owns every account deletion. */
  async applyAccountDeletion(
    actorId: string,
    memberId: string,
    rawReason: string,
  ): Promise<CorrectionOutcome> {
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    // A deletion already landed: this administrator's own reports as it was,
    // anyone else's (the member's own, or another administrator's) as held.
    if (row.deleted_at) {
      return findOwnLatestAudit(actorId, 'auth.account_deleted', 'member', row.id)
        ? 'account_deleted'
        : 'account_already_deleted';
    }
    refuseUndeletable(row);
    const result = await getDefaultAccountDeletionService().requestAccountDeletion({
      memberId: row.id,
      byAdmin:  { adminMemberId: actorId, reason },
    });
    switch (result.status) {
      case 'deleted':          return 'account_deleted';
      case 'already_deleted':  return 'account_already_deleted';
      case 'storage_failed':   return 'account_delete_storage_failed';
      case 'not_found':        throw new NotFoundError('member not found');
      case 'administrator':
        throw new ValidationError("An administrator's account cannot be deleted. Remove their administrator role first.");
    }
  },

  /**
   * Preview restricting the account. Nothing is written. A restriction is
   * protective and reversible, so the confirmation carries no caution.
   */
  previewRestriction(
    actorId: string,
    memberId: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    refuseDisciplineTarget(actorId, row);
    if (row.restricted_at) throw new ValidationError('This account is already restricted.');
    return confirmEnvelope('Confirm: Restrict the Account', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: 'The member is signed out at once and cannot sign in while the restriction stands. '
        + 'Their membership, tier, profile, media and results are unchanged, and an announcement '
        + `waiting for approval is returned unsent. ${emailNote(row, 'The member is emailed your reason, that the IFPA '
          + 'board decides any further action under Article X of the bylaws, and how to respond.')}`,
      changes: [{ label: 'Account', before: 'Active', after: 'Restricted' }],
      hasChanges:      true,
      noChangeMessage: null,
      reason,
      hiddenFields: [{ name: 'reason', value: reason }],
      confirmAction: `/admin/members/${row.id}/restrict/confirm`,
      confirmLabel:  'Yes, Restrict the Account',
      cancelHref:    recordHref(row.id),
    });
  },

  applyRestriction(actorId: string, memberId: string, rawReason: string): CorrectionOutcome {
    readMember(memberId);
    const reason = requireReason(rawReason);
    const result = memberDisciplineService.restrict(actorId, memberId, reason);
    return result.status === 'restricted' ? 'account_restricted' : 'account_already_restricted';
  },

  /** Preview lifting the restriction. Nothing is written. */
  previewLift(
    actorId: string,
    memberId: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    refuseDisciplineTarget(actorId, row);
    if (!row.restricted_at) throw new ValidationError('This account is not restricted.');
    const blocked = memberDisciplineService.liftBlockedReason(row);
    if (blocked) throw new ValidationError(blocked);
    return confirmEnvelope('Confirm: Lift the Restriction', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: `The member can sign in again at once. ${emailNote(row,
        'The member is emailed that the restriction is lifted, with any reason you give.')}`,
      changes: [{ label: 'Account', before: 'Restricted', after: 'Active' }],
      hasChanges:      true,
      noChangeMessage: null,
      reason,
      hiddenFields: [{ name: 'reason', value: reason ?? '' }],
      confirmAction: `/admin/members/${row.id}/restrict/lift/confirm`,
      confirmLabel:  'Yes, Lift the Restriction',
      cancelHref:    recordHref(row.id),
    });
  },

  applyLift(actorId: string, memberId: string, rawReason: string): CorrectionOutcome {
    readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    const result = memberDisciplineService.lift(actorId, memberId, reason);
    return result.status === 'lifted' ? 'restriction_lifted' : 'account_not_restricted';
  },

  /**
   * Preview recording the board's decision. Nothing is written. The bylaws'
   * notice and hearing checks run here as they run at the write, so a decision
   * the bylaws did not allow never reaches the confirmation.
   */
  previewDiscipline(
    actorId: string,
    memberId: string,
    input: DecisionInput,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const { decision: d, effect, repeat } = memberDisciplineService.previewDecision(
      actorId, row.id, cleanDecisionInput(input),
    );
    // Entering an expulsion again is how a deletion storage refused is finished,
    // so it still confirms; any other repeat would change nothing.
    const alreadyOnFile = repeat && d.outcome !== 'expelled';
    return confirmEnvelope("Confirm: Record the Board's Decision", {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary:     decisionSummary(row, d, effect),
      changes: [
        { label: 'Outcome', before: '—', after: outcomeLabel(d) },
        { label: 'Decided by', before: '—', after: d.decidedBy },
        { label: 'Notice given', before: '—', after: dateOrDash(d.noticeDate) },
        { label: 'Opportunity to be heard', before: '—', after: dateOrDash(d.hearingDate) },
        { label: 'Decision date', before: '—', after: dateOrDash(d.decisionDate) },
        { label: 'Reasons given in the notice', before: '—', after: d.noticeReasons },
        { label: "The member's response", before: '—', after: d.memberResponse ?? 'None received' },
      ],
      hasChanges:      !alreadyOnFile,
      noChangeMessage: alreadyOnFile
        ? 'This decision is already on file. Nothing would change, and no further email would be sent.'
        : null,
      ...(d.outcome === 'expelled' ? {
        caution: 'This cannot be undone. The account and its media are deleted, and the email address '
          + 'can never register again.',
      } : {}),
      reason: d.reason,
      hiddenFields: [
        { name: 'decided_by',      value: d.decidedBy },
        { name: 'outcome',         value: d.outcome },
        { name: 'notice_date',     value: d.noticeDate },
        { name: 'hearing_date',    value: d.hearingDate },
        { name: 'decision_date',   value: d.decisionDate },
        { name: 'suspended_until', value: d.suspendedUntil ?? '' },
        { name: 'reason',          value: d.reason },
        { name: 'notice_reasons',  value: d.noticeReasons },
        { name: 'member_response', value: d.memberResponse ?? '' },
      ],
      confirmAction: `/admin/members/${row.id}/discipline/confirm`,
      confirmLabel:  'Yes, Record the Decision',
      cancelHref:    recordHref(row.id),
    });
  },

  async applyDiscipline(actorId: string, memberId: string, input: DecisionInput): Promise<CorrectionOutcome> {
    readMember(memberId);
    const result = await memberDisciplineService.recordDecision(actorId, memberId, cleanDecisionInput(input));
    switch (result.status) {
      case 'recorded':                return 'discipline_recorded';
      case 'already_recorded':        return 'discipline_already_recorded';
      case 'expelled':                return 'member_expelled';
      case 'expelled_storage_failed': return 'member_expelled_storage_failed';
    }
  },

  /** Preview an Active Player expiry correction. Nothing is written. */
  previewActivePlayerCorrection(
    memberId: string,
    rawExpiryDate: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    const newMoment = expiryDateToMoment(rawExpiryDate);
    assertStandingCorrectable(row.id);
    // Refused here, as the write refuses it, so nobody confirms a correction
    // that cannot land.
    if (getTierStatus(row.id).tier_status !== 'tier0') {
      throw new ValidationError(OUTCOME_NOTICE.active_player_not_applicable[1]);
    }
    const current = getActivePlayerStatus(row.id);
    const currentMoment = current.active_player_expires_at;
    if (!reason && expiryCorrectionNeedsReason(currentMoment, newMoment)) throw new ValidationError(REASON_MISSING);

    // Compared on the date, matching what the ledger owner compares. The stored
    // value is a moment and the form offers a date, so comparing moments would
    // put a row on the confirmation whose before and after read identically.
    const changes: ChangeRow[] = sameExpiryDate(currentMoment, newMoment)
      ? []
      : [{
          label:  'Active Player expiry',
          before: dateOrDash(currentMoment),
          after:  newMoment ? dateOrDash(newMoment) : 'Standing ended',
        }];

    return confirmEnvelope('Confirm: Correct the Active Player Expiry', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: 'A correction is the one path that may move an expiry earlier, which is how a '
        + `standing granted in error is taken back. Active Player is a Tier 0 status. ${emailNote(row,
          'The member is emailed that their standing was corrected, and told any reason you give.')}`,
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: changes.length > 0 ? null : 'That is the expiry the record already holds. Nothing would change.',
      reason,
      hiddenFields: [
        { name: 'expires_on', value: rawExpiryDate.trim() },
        { name: 'reason',     value: reason ?? '' },
      ],
      confirmAction: `/admin/members/${row.id}/active-player/confirm`,
      confirmLabel:  'Yes, Correct the Expiry',
      cancelHref:    recordHref(row.id),
    });
  },

  /**
   * Preview a correction of the member's profile details. Nothing is written.
   *
   * The rules are the member's own: the same validation runs on the same path,
   * so a correction cannot set a value the member's own surface would refuse,
   * and the confirmation cannot promise a change the commit would decline.
   */
  async previewProfileCorrection(
    memberId: string,
    input: ProfileEditInput,
    rawReason: string,
  ): Promise<PageViewModel<AdminMemberConfirmContent>> {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    requireCorrectableProfile(row);

    const moved = await memberService.updateOwnProfile(
      row.slug!, input, { kind: 'administrator', memberId: 'preview', reason }, { preview: true },
    );
    const changes: ChangeRow[] = moved.map((c) => ({
      label:  PROFILE_FIELD_LABEL[c.field] ?? c.field,
      before: displayFieldValue(c.before),
      after:  displayFieldValue(c.after),
    }));

    return confirmEnvelope('Confirm: Correct the Profile Details', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: "The member's own profile is the ordinary path for these fields, and this surface is "
        + 'the backstop for when they cannot use it. Every value here passes the same rules their '
        + 'own form applies. Their written biography is not touched: it is their words, and clearing '
        + 'it is its own action on the member record.',
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: changes.length > 0 ? null : 'Those are the details the record already holds. Nothing would change.',
      reason,
      hiddenFields: profileHiddenFields(input, reason),
      confirmAction: `/admin/members/${row.id}/profile/confirm`,
      confirmLabel:  'Yes, Correct the Details',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit a profile correction through the service that owns the member. */
  async applyProfileCorrection(
    actorId: string,
    memberId: string,
    input: ProfileEditInput,
    rawReason: string,
  ): Promise<CorrectionOutcome> {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    requireCorrectableProfile(row);

    const moved = await memberService.updateOwnProfile(
      row.slug!, input, { kind: 'administrator', memberId: actorId, reason },
    );
    return moved.length > 0 ? 'profile_corrected' : 'profile_unchanged';
  },

  /**
   * Preview clearing the member's biography. Nothing is written. The bio is
   * their own words, so an administrator can clear it and never rewrite it.
   */
  previewBioClear(
    memberId: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    requireCorrectableProfile(row);
    const { before } = memberService.clearBioByAdministrator(
      row.slug!, { memberId: 'preview', reason }, { preview: true },
    );
    const hasChanges = before !== '';
    return confirmEnvelope('Confirm: Clear the Biography', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: 'The biography is the member\'s own words, so it is cleared rather than rewritten. '
        + (getsEmail(row)
          ? 'The text is kept in the audit log with your reason, the member is emailed the reason, '
            + 'and they can write a new one.'
          : 'The text is kept in the audit log with your reason. The member is not emailed.'),
      changes: hasChanges ? [{ label: 'Biography', before, after: '(empty)' }] : [],
      hasChanges,
      noChangeMessage: hasChanges ? null : 'The biography is already empty. Nothing would change.',
      reason,
      hiddenFields: [{ name: 'reason', value: reason }],
      confirmAction: `/admin/members/${row.id}/bio/clear/confirm`,
      confirmLabel:  'Yes, Clear the Biography',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit a biography clear through the service that owns the member. */
  applyBioClear(actorId: string, memberId: string, rawReason: string): CorrectionOutcome {
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    requireCorrectableProfile(row);
    const result = memberService.clearBioByAdministrator(row.slug!, { memberId: actorId, reason });
    return result.cleared ? 'bio_cleared' : 'bio_already_empty';
  },

  /** Preview a profile-picture removal. Nothing is written. */
  previewAvatarRemoval(
    memberId: string,
    rawReason: string,
  ): PageViewModel<AdminMemberConfirmContent> {
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    const avatar = currentAvatar(row.id);
    if (!avatar) {
      throw new ValidationError('This member has no profile picture to remove.');
    }

    // The before-and-after of a removal is a presence, not a value: there is no
    // copy of the image to put in a ledger, so what the row records is that one
    // was there and is not any more.
    const changes: ChangeRow[] = [{
      label:  'Profile picture',
      before: 'Set by the member',
      after:  'Removed',
    }];

    return confirmEnvelope('Confirm: Remove the Profile Picture', {
      memberId:    row.id,
      displayName: row.display_name,
      slugLabel:   displayOrDash(row.slug),
      summary: 'The picture comes off the profile and its stored files are deleted. The account, '
        + `the membership and everything else on the record are untouched${getsEmail(row)
          ? ', and the member is emailed the reason you give here.'
          : '. The member is not emailed.'} They can upload another, so this stops a picture `
        + 'rather than a person.',
      changes,
      hasChanges:      true,
      noChangeMessage: null,
      caution: 'This cannot be undone. The stored files are deleted, and only the member can put a '
        + 'picture back by uploading a new one.',
      reason,
      previewImage: {
        // Through the avatar service's own address builder, so this screen
        // resolves the picture exactly as the profile does, under whichever
        // storage adapter is configured.
        src: buildAvatarUrl(avatar.s3_key_thumb, avatar.id) ?? '',
        // Short deliberately. The line above already names whose record this
        // is, and an object missing from storage renders its alt text inside
        // the thumbnail's box: a sentence there overflows and makes the
        // decision screen look broken at the moment it must look trustworthy.
        alt: 'Current profile picture',
      },
      hiddenFields: [{ name: 'reason', value: reason }],
      confirmAction: `/admin/members/${row.id}/avatar/remove/confirm`,
      confirmLabel:  'Yes, Remove the Picture',
      cancelHref:    recordHref(row.id),
    });
  },

  /**
   * Commit a profile-picture removal through the takedown every removed item
   * goes through. This surface is the second door onto that one act, not a
   * second way of performing it: an administrator standing on a member's record
   * has no report in front of them, and that is the only difference.
   */
  async applyAvatarRemoval(
    actorId: string,
    memberId: string,
    rawReason: string,
  ): Promise<CorrectionOutcome> {
    assertAdministrator(actorId);
    const row = readMember(memberId);
    const reason = requireReason(rawReason);
    const avatar = currentAvatar(row.id);
    if (!avatar) {
      throw new ValidationError('This member has no profile picture to remove.');
    }
    const result = await getDefaultMediaModerationService().decideDelete({
      mediaId: avatar.id,
      adminMemberId: actorId,
      reason,
    });
    // Another administrator's takedown of the same picture landed first, so this
    // one changed nothing and was not refused.
    if (result.status !== 'decided') return 'avatar_already_removed';
    return result.storageRemoved ? 'avatar_removed' : 'avatar_removed_storage_pending';
  },

  /** Commit an Active Player expiry correction through the ledger's owner. */
  applyActivePlayerCorrection(
    actorId: string,
    memberId: string,
    rawExpiryDate: string,
    rawReason: string,
  ): CorrectionOutcome {
    const row = readMember(memberId);
    const reason = optionalReason(rawReason, MAX_REASON);
    const newMoment = expiryDateToMoment(rawExpiryDate);
    const result = correctActivePlayerExpiry(actorId, row.id, newMoment, reason);
    switch (result.status) {
      case 'corrected':
        return result.expiresAt ? 'active_player_corrected' : 'active_player_ended';
      case 'unchanged':
        return 'active_player_unchanged';
      case 'not_applicable':
        return 'active_player_not_applicable';
    }
  },
};
