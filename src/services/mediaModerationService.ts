/**
 * MediaModerationService -- member reports against media, and the administrator's
 * takedown decision on them.
 *
 * Owns:
 *   - Member and administrator flagging of a media item (`media_flags`)
 *   - The takedown queue page-model an administrator decides from; a reporter
 *     or uploader who is a prospective member is shown by id, never
 *     named or linked
 *   - The two decisions, Delete and No Action, and the clearing of a single flag
 *   - Taking the caption, one hashtag or the link off an item a member
 *     uploaded, which are their own choices and so are removed, never
 *     rewritten: with a reason, an audit row (`media.member_item_moderated`)
 *     carrying the value before and after, and the member emailed, in one
 *     transaction. The uploader's own `#by_` hashtag is never offered and is
 *     refused if posted, and an item already taken down offers its caption
 *     alone. Served on the admin media edit
 *     address, which reaches the platform's own items through the curator
 *     service; an administrator's own upload is refused here, since they edit
 *     it as its owner
 *   - `media_items.moderation_status`, which nothing else in the application writes
 *   - Detaching a decided profile picture from its member. A profile picture is
 *     reportable and decidable like any other item, but the profile resolves it
 *     through the member's own avatar pointer rather than through a read that
 *     filters on moderation status, so the decision clears that pointer in the
 *     same transaction or the picture stays on the profile.
 *
 * Does not own:
 *   - Upload, edit and owner-initiated delete of media (CuratorMediaService)
 *   - Public gallery and item page shaping (MediaService), except the flag block
 *     that surface renders, which this service supplies
 *   - The generic work-queue card and its resolution (AdminWorkQueueService); the
 *     queue row raised here is a pointer closed by the decision below
 *
 * Required patterns:
 *   - A report names one reason from the closed `reason_code` set, each value a
 *     rule of the published Community Standards. The reporter's own words are optional
 *     except on `other`, capped, and stored only in `media_flags.reason_text`.
 *   - One report per (media, reporter) pair: a repeat from the same member is a
 *     no-op, never a second count, which is what the unique index makes certain.
 *   - Flagging never changes visibility. Only an administrator's Delete decision
 *     does, so nothing here shadow-bans by degrees.
 *   - Delete hides the row first, then removes the stored objects, because hiding
 *     is what every public read honours and the objects are what the storage origin
 *     still serves. A failed object removal leaves the item hidden and is reported
 *     to the administrator, and deciding the same item again retries it.
 *   - A failed object removal also raises its own work-queue card, one per item,
 *     because a banner and a log line are gone the moment the administrator closes
 *     the tab while the bytes stay served. The card closes on the first removal
 *     that succeeds, whether from the dedicated retry or from a later decision.
 *   - The first open report on an item raises one work-queue twin; later reports on
 *     an item that already has an open twin raise none. The decision closes it in
 *     the same transaction, so a settled item cannot leave a card behind.
 *   - Rate limiting per reporter comes from `media_flag_rate_limit_per_hour`.
 *   - Tier 1 benefits are required to report, checked here as well as at the route.
 *   - Removing an item, or the caption, a hashtag or the link from one, takes
 *     a mandatory reason, because the member loses something and is emailed
 *     why. Closing with no action and clearing one report take an optional one.
 *   - The reporter's words and an administrator's reason are cleaned with the
 *     shared sanitizer before validation, so the required and length checks
 *     apply to what is stored.
 *
 * Invariants preserved:
 *   - The audit ledger and the work-queue row carry no member free text: the
 *     reporter's words stay in `media_flags.reason_text`, which account erasure
 *     clears, and the ledger records the reason code and the platform's own wording.
 *   - Flagging patterns are counted from the reports themselves; nothing
 *     IP-derived is stored, read or displayed.
 *   - A decision another administrator already took reports as settled rather than
 *     overwriting their reason.
 *   - An administrator never decides or clears a report about an item they uploaded
 *     themselves: they would be both the subject and the judge, and the decision
 *     is final one way and unappealable the other. Deciding a report the
 *     administrator filed is deliberately allowed, because that is the designed
 *     path for an administrator who finds an abusive item: report it from the
 *     administrative control, then decide it.
 *
 * Transaction discipline:
 *   Each decision writes the media row, its open flags, the queue twin, the
 *   audit row, the uploader's mail and each reporter's outcome mail in one
 *   transaction, so a rolled-back decision cannot announce itself. The mail is
 *   best-effort: a recipient who cannot be mailed is skipped and the decision
 *   still stands. Object-storage
 *   removal happens after it commits, and so does lowering the count of a
 *   hashtag taken off an item.
 *
 * Persistence:
 *   media_flags, media_items, media_tags, tag_stats, work_queue_items,
 *   audit_entries, members.
 *
 * Side effects:
 *   - audit_entries append: `media.flagged`, `media.deleted`, `media.flag_resolved`,
 *     `media.flag_cleared`, `media.member_item_moderated`
 *   - outbox enqueue of a mail to the member when a caption, hashtag or link is
 *     taken off their item, naming the item and how to appeal
 *   - work-queue insert of `media_flag_review`, and its close on a decision; a
 *     reported item deleted outright has it closed by the path that deletes it
 *   - work-queue insert of `media_takedown_storage_removal` on a failed object
 *     removal, and its close on a removal that succeeds or when the item is
 *     deleted outright
 *   - outbox enqueue of a receipt to a member who files a report
 *   - outbox enqueue of the uploader's decision mail, naming the item
 *   - outbox enqueue of the outcome (removed, or left up) to each member who
 *     reported the item in the case that ends, never carrying the
 *     administrator's reason; the administrator who ends it is not mailed. A
 *     case runs from the report that raised the item's open queue card to the
 *     decision, or to the clearing of the last open report, which tells them
 *     the item stays up. A report cleared while others are open is answered
 *     then, with the others, and one from an earlier case never again
 *   - object-storage delete on a Delete decision
 *
 * Service shape: factory `createMediaModerationService(deps)`, which takes the
 * media storage adapter so tests can inject a fake.
 */
import { randomUUID } from 'crypto';
import { media, mediaFlags, mediaTags, queryCuratorMediaTags, transaction, workQueue } from '../db/db';
import { logger } from '../config/logger';
import { MediaStorageAdapter, getMediaStorageAdapter } from '../adapters/mediaStorageAdapter';
import { ForbiddenError, NotFoundError, RateLimitedError, ValidationError } from './serviceErrors';
import { hit as rateLimitHit } from './rateLimitService';
import { readIntConfig } from './configReader';
import { hasTier1Benefits } from './tierPredicates';
import { appendAuditEntry } from './auditService';
import { runSqliteRead } from './sqliteRetry';
import { INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText, type TextShape } from '../lib/textSanitizer';
import { waitInMinutes } from '../lib/waitText';
import { UPLOADER_TAG_PREFIX } from './curatorMediaService';
import { MEDIA_FLAG_REVIEW_TASK, MEDIA_STORAGE_REMOVAL_TASK } from './deletedMediaReports';
import { emailService } from './emailService';
import { hashtagDiscoveryService } from './hashtagDiscoveryService';
import { workQueueService } from './workQueueService';
import { formatDateDisplay } from './dateFormat';
import { youTubeThumbnailUrl } from './videoMedia';
import type { PageViewModel } from '../types/page';
import type { OutcomeNoticeView, OutcomeTone } from '../lib/outcomeNotice';

/** Which published conduct rule the reporter says the item breaks. */
export type FlagReasonCode =
  | 'illegal_or_harassing'
  | 'infringes_rights'
  | 'impersonation'
  | 'false_information'
  | 'spam'
  | 'other';

/**
 * The reasons a reporter picks from. Each names a rule of the published
 * Community Standards, so a decision is defensible against a rule the member
 * could read before they reported.
 */
export const FLAG_REASONS: readonly { value: FlagReasonCode; label: string }[] = [
  { value: 'illegal_or_harassing', label: 'Harassment, threats, private details, or unsafe or illegal content' },
  { value: 'infringes_rights',     label: 'Posted without the right to (copyright, music or someone\'s image)' },
  { value: 'impersonation',        label: 'Pretends to be someone else' },
  { value: 'false_information',    label: 'False results, records or claims' },
  { value: 'spam',                 label: 'Spam or hidden selling' },
  { value: 'other',                label: 'Something else' },
];

const REASON_LABELS: Record<FlagReasonCode, string> =
  Object.fromEntries(FLAG_REASONS.map((r) => [r.value, r.label])) as Record<FlagReasonCode, string>;

export const FLAG_DETAIL_MAX_LEN = 500;
export const DECISION_REASON_MAX_LEN = 500;

/** How far back a reporter's other reports are counted for the pattern line. */
const PATTERN_WINDOW_DAYS = 30;

/** The task type whose card points at this surface. */
const TASK_TYPE = MEDIA_FLAG_REVIEW_TASK;
/** The card raised when a takedown's stored files outlive the decision. */
const STORAGE_TASK_TYPE = MEDIA_STORAGE_REMOVAL_TASK;

export type FlagResult =
  | { status: 'recorded'; flagId: string }
  | { status: 'already_flagged' };

export type DecisionResult =
  | { status: 'decided'; storageRemoved: boolean; uploaderNotified: boolean }
  // The item was hidden before this decision arrived: another administrator got
  // there first, or this is a retry of a removal whose objects survived.
  | { status: 'already_hidden'; storageRemoved: boolean }
  | { status: 'already_settled' };

export type ClearFlagResult =
  | { status: 'cleared' }
  | { status: 'already_settled' };

export type RetryRemovalResult =
  | { status: 'removed' }
  | { status: 'still_failing' }
  // The item is visible, so there is no takedown whose files could be owed.
  | { status: 'not_applicable' };

/**
 * The banner an administrator reads after a decision, keyed by the outcome the
 * decision produced. Each carries its own tone: a moderation outcome that left
 * the files in place is not the same event as one that removed them, and an
 * administrator who arrived second changed nothing at all; rendering them
 * identically is what this table exists to prevent. A hidden item whose stored
 * files survived is the one outcome that still needs them, so it says so
 * plainly rather than reporting a clean removal.
 */
const DECISION_NOTICES = {
  deleted:            ['ok',   'The item is hidden and its stored files were removed.'],
  deleted_no_storage: ['no',   'The item is hidden, but its stored files could not be removed. Run Remove again to retry.'],
  no_action:          ['ok',   'The reports are closed and the item is unchanged.'],
  already_settled:    ['info', 'Another administrator decided that item first, so nothing changed.'],
  already_hidden:     ['ok',   'That item was already hidden. The stored files were removed.'],
  already_hidden_no_storage: ['no', 'That item was already hidden, and its stored files still could not be removed.'],
  cleared:            ['ok',   'The report is cleared.'],
  retry_removed:      ['ok',   'The stored files are removed.'],
  retry_failed:       ['no',   'The stored files still could not be removed. The item stays on the list below until they go.'],
  retry_not_needed:   ['info', 'That item is visible, so it has no stored files owed.'],
  flagged:            ['ok',   'Your report was added.'],
  already_flagged:    ['info', 'You have already reported that item, so nothing changed.'],
} as const satisfies Record<string, readonly [OutcomeTone, string]>;

/** The outcome of an administrator's moderation action, as the banner reports it. */
export type ModerationNoticeKey = keyof typeof DECISION_NOTICES;

export function deleteDecisionNotice(result: DecisionResult): ModerationNoticeKey {
  if (result.status === 'decided') return result.storageRemoved ? 'deleted' : 'deleted_no_storage';
  if (result.status === 'already_hidden') {
    return result.storageRemoved ? 'already_hidden' : 'already_hidden_no_storage';
  }
  return 'already_settled';
}

export function noActionDecisionNotice(result: DecisionResult): ModerationNoticeKey {
  return result.status === 'decided' ? 'no_action' : 'already_settled';
}

export function retryRemovalNotice(result: RetryRemovalResult): ModerationNoticeKey {
  if (result.status === 'removed') return 'retry_removed';
  return result.status === 'still_failing' ? 'retry_failed' : 'retry_not_needed';
}

export function adminFlagNotice(result: FlagResult): ModerationNoticeKey {
  return result.status === 'recorded' ? 'flagged' : 'already_flagged';
}

export function clearFlagNotice(result: ClearFlagResult): ModerationNoticeKey {
  return result.status === 'cleared' ? 'cleared' : 'already_settled';
}

function isModerationNoticeKey(value: string): value is ModerationNoticeKey {
  return Object.prototype.hasOwnProperty.call(DECISION_NOTICES, value);
}

export interface FlaggedReportViewModel {
  flagId: string;
  reasonLabel: string;
  detail: string | null;
  reportedAtIso: string;
  reportedAtDisplay: string;
  reporterDisplay: string;
  reporterHref: string | null;
  patternNote: string | null;
  clearHref: string;
}

export interface FlaggedMediaViewModel {
  mediaId: string;
  caption: string | null;
  thumbHref: string | null;
  mediaHref: string;
  uploaderDisplay: string;
  uploaderHref: string | null;
  isHidden: boolean;
  statusLabel: string;
  flagCountLabel: string;
  reports: FlaggedReportViewModel[];
  deleteHref: string;
  noActionHref: string;
  /** Where a caption, hashtag or link is taken off; null for a hidden item with no caption. */
  removePartHref: string | null;
}

/** A hidden item whose stored files are still there. */
export interface PendingRemovalViewModel {
  mediaId: string;
  caption: string | null;
  uploaderDisplay: string;
  uploaderHref: string | null;
  removedAtDisplay: string;
  decisionReason: string | null;
  retryHref: string;
}

export interface AdminMediaFlagsContent {
  items: FlaggedMediaViewModel[];
  hasItems: boolean;
  emptyMessage: string;
  reasonMaxLength: number;
  pendingRemoval: PendingRemovalViewModel[];
  hasPendingRemoval: boolean;
  pendingRemovalNote: string;
}

interface ModerationRow {
  id: string;
  uploader_member_id: string;
  media_type: string;
  caption: string | null;
  s3_key_thumb: string | null;
  s3_key_display: string | null;
  video_platform: string | null;
  /** The file's storage key for an uploaded video, the site's own id for a linked one. */
  video_id: string | null;
  video_url: string | null;
  thumbnail_url: string | null;
  is_avatar: number;
  uploaded_at: string;
  moderation_status: string;
  moderation_reason: string | null;
  uploader_display_name: string;
  uploader_slug: string;
  uploader_login_email: string;
  uploader_is_system: number;
}

/** What an administrator can take off an item a member uploaded. */
export const MODERATED_PARTS = ['caption', 'hashtag', 'link'] as const;
export type ModeratedPart = typeof MODERATED_PARTS[number];

/** The admin media edit page as it serves an item a member uploaded. */
export interface CaptionModerationContent {
  mediaId: string;
  uploaderDisplayName: string;
  itemHref: string;
  caption: string;
  hasCaption: boolean;
  formAction: string;
  reason: string;
  /** False on an item already taken down, which offers only its caption. */
  offersHashtagsAndLink: boolean;
  /** Every hashtag but the uploader's own. */
  hashtagOptions: { value: string; label: string; selected: boolean }[];
  hashtagReason: string;
  externalUrl: string | null;
  linkReason: string;
  errorMessage: string | null;
  outcome: OutcomeNoticeView | null;
}

interface AwaitingRemovalRow {
  id: string;
  caption: string | null;
  moderation_reason: string | null;
  removed_at: string;
  queue_item_id: string;
  opened_at: string;
  uploader_member_id: string;
  uploader_display_name: string;
  uploader_slug: string;
  // 0 for a prospective member, who is never named on an admin page.
  uploader_is_nameable: 0 | 1;
}

interface OpenFlagRow {
  id: string;
  media_id: string;
  reason_code: FlagReasonCode;
  reason_text: string | null;
  reported_at: string;
  reporter_member_id: string;
  reporter_display_name: string;
  reporter_slug: string;
  // 0 for a prospective member, who is never named on an admin page.
  reporter_is_nameable: 0 | 1;
  media_type: string;
  caption: string | null;
  s3_key_thumb: string | null;
  thumbnail_url: string | null;
  video_platform: string | null;
  video_id: string | null;
  moderation_status: string;
  uploader_member_id: string;
  uploader_display_name: string;
  uploader_slug: string;
  uploader_is_nameable: 0 | 1;
}

// A person the page may name gets their name and a profile link; one it may
// not (a prospective member) is shown by id with no link, the same
// treatment the audit log gives a member it cannot name.
function adminPersonRef(
  id: string, displayName: string, slug: string, isNameable: 0 | 1,
): { display: string; href: string | null } {
  return isNameable
    ? { display: displayName, href: `/members/${slug}` }
    : { display: id, href: null };
}

function isFlagReasonCode(value: unknown): value is FlagReasonCode {
  return typeof value === 'string' && FLAG_REASONS.some((r) => r.value === value);
}

/** The detail a reporter may add: optional, capped, and required on 'other'. */
// Cleans submitted text, refusing damaged input as a message for its field, so
// the form shows it beside that field.
function cleanModerationText(raw: unknown, shape: TextShape, field: string): string {
  if (typeof raw !== 'string') return '';
  const result = sanitizeUserText(raw, shape);
  if (result.status === 'invalid_encoding') {
    throw new ValidationError(INVALID_TEXT_ENCODING_MESSAGE, { fieldErrors: { [field]: INVALID_TEXT_ENCODING_MESSAGE } });
  }
  return result.text;
}

function validateDetail(raw: unknown, reasonCode: FlagReasonCode): string | null {
  const text = cleanModerationText(raw, 'multi_line', 'reasonText');
  if (text.length === 0) {
    if (reasonCode === 'other') {
      const message = 'Your report was not sent. Say what is wrong with this item, then press Send Report.';
      throw new ValidationError(message, { fieldErrors: { reasonText: message } });
    }
    return null;
  }
  if (text.length > FLAG_DETAIL_MAX_LEN) {
    const message = `Keep the description under ${FLAG_DETAIL_MAX_LEN} characters.`;
    throw new ValidationError(message, { fieldErrors: { reasonText: message } });
  }
  return text;
}

/** An administrator's reason where one is optional; null when none was given. */
function optionalDecisionReason(raw: unknown): string | null {
  const text = cleanModerationText(raw, 'single_line', 'reason');
  if (text.length > DECISION_REASON_MAX_LEN) {
    throw new ValidationError(`Keep the reason under ${DECISION_REASON_MAX_LEN} characters.`, {
      reason: `Keep the reason under ${DECISION_REASON_MAX_LEN} characters.`,
    });
  }
  return text || null;
}

/** The reason for taking something of a member's away, which is emailed to them. */
function requireDecisionReason(raw: unknown): string {
  const reason = optionalDecisionReason(raw);
  if (reason === null) {
    throw new ValidationError('A reason is required.', { reason: 'A reason is required.' });
  }
  return reason;
}

/**
 * An administrator may not decide or clear a report about an item they uploaded
 * themselves: they would be both the subject and the judge, and the decision is
 * final in one direction and unappealable in the other. The platform refuses
 * the same shape elsewhere, where an administrator cannot approve their own
 * legacy-identity help request, resolve their own identity dispute, or revoke
 * their own role. An administrator wanting their own upload gone deletes it
 * through their own media routes, as any member does.
 *
 * Deciding a report the administrator filed themselves is deliberately allowed.
 * That is not a loophole but the designed path: an administrator who finds an
 * abusive item reports it from the administrative control and then decides it,
 * which is one act with two steps rather than two administrators.
 */
function assertNotDecidingOwnUpload(row: ModerationRow, adminMemberId: string): void {
  if (row.uploader_member_id === adminMemberId) {
    throw new ValidationError(
      'You cannot decide a report about your own upload. Another administrator must review it.',
    );
  }
}

/**
 * Which item a decision mail is about, in words the uploader recognises. The
 * Community Standards promise to say what was removed, and a member with many
 * uploads cannot tell from "one of your media items" which one it was; the
 * removed item is no longer viewable, so a link would not tell them either.
 */
function describeItemForUploader(row: {
  media_type: string;
  caption: string | null;
  uploaded_at: string;
}): string {
  const kind = row.media_type === 'video' ? 'video' : 'photo';
  const caption = (row.caption ?? '').trim();
  const captionPart = caption ? `captioned "${caption}"` : 'with no caption';
  return `your ${kind} ${captionPart}, uploaded on ${formatDateDisplay(row.uploaded_at, { style: 'long' })}`;
}

function loadItemForModeration(mediaId: string): ModerationRow {
  const row = runSqliteRead('getMediaItemForModeration', () =>
    media.getMediaItemForModeration.get(mediaId),
  ) as ModerationRow | undefined;
  if (!row) {
    throw new NotFoundError(`Media item not found: ${mediaId}`);
  }
  return row;
}

/** A report the service refused: what was sent, and the message for each field. */
export interface RefusedReport {
  reasonCode: string;
  reasonText: string;
  fieldErrors: Record<string, string>;
}

/** The reporting control the public item page renders, or nothing. */
export interface MediaFlagBlockViewModel {
  actionHref: string;
  /** The page the form is on, which it goes back to. */
  returnHref: string;
  /** True on a refused report, which comes back with the form showing. */
  isOpen: boolean;
  reasons: { value: FlagReasonCode; label: string; selected: boolean }[];
  /** False when no listed reason is chosen, so the prompt shows instead. */
  hasChosenReason: boolean;
  reasonError: string | null;
  detail: string;
  detailError: string | null;
  /** The Community Standards the reasons are drawn from. */
  standardsHref: string;
  detailMaxLength: number;
  alreadyFlagged: boolean;
  alreadyFlaggedMessage: string;
}

/**
 * Whether this viewer may report this item, and the control if they may.
 *
 * Nothing renders for a visitor who is not signed in, for a member without Tier
 * 1 benefits, or on a member's own item, which they can simply delete. The
 * flagging story states the benefit gate and, unlike its sibling media stories,
 * asks for no benefit text in the control's place, so none is shown. A member
 * who already reported it reads whether that report still waits for a review.
 */
export function buildMediaFlagBlock(input: {
  mediaId: string;
  viewerMemberId: string | null;
  isOwnItem: boolean;
  returnHref: string;
  refused: RefusedReport | null;
}): MediaFlagBlockViewModel | null {
  if (!input.viewerMemberId || input.isOwnItem) return null;
  if (!hasTier1Benefits(input.viewerMemberId)) return null;

  const existing = runSqliteRead('findFlagByMediaAndReporter', () =>
    mediaFlags.findFlagByMediaAndReporter.get(input.mediaId, input.viewerMemberId),
  ) as { id: string; status: string } | undefined;
  const { refused } = input;

  return {
    actionHref: `/media/item/${input.mediaId}/flag`,
    returnHref: input.returnHref,
    isOpen: refused !== null,
    reasons: FLAG_REASONS.map((r) => ({ ...r, selected: r.value === refused?.reasonCode })),
    hasChosenReason: isFlagReasonCode(refused?.reasonCode),
    reasonError: refused?.fieldErrors['reasonCode'] ?? null,
    detail: refused?.reasonText ?? '',
    detailError: refused?.fieldErrors['reasonText'] ?? null,
    standardsHref: '/community-standards',
    detailMaxLength: FLAG_DETAIL_MAX_LEN,
    alreadyFlagged: existing != null,
    alreadyFlaggedMessage: existing?.status === 'resolved'
      ? 'You reported this item. An administrator has reviewed it.'
      : 'You reported this item. An administrator will review it.',
  };
}

export interface MediaModerationServiceDeps {
  storage: MediaStorageAdapter;
}

/** An administrator taking one thing off a member's item, once it is allowed. */
interface RemovalAct {
  row: ModerationRow;
  adminMemberId: string;
  reason: string;
}

/** Whether anything was taken off, and the sentence that says so. */
export interface RemovalResult {
  changed: boolean;
  text: string;
}

// The ledger row and the member's email of one removal, inside the transaction
// that makes it, so a rolled-back removal can neither be on record nor
// announce itself.
function recordRemovalInTx(
  act: RemovalAct,
  removed: { before: Record<string, unknown>; after: Record<string, unknown>; whatRemoved: string },
): void {
  const auditId = appendAuditEntry({
    actionType:    'media.member_item_moderated',
    actorType:     'admin',
    actorMemberId: act.adminMemberId,
    entityType:    'media_item',
    entityId:      act.row.id,
    reasonText:    act.reason,
    metadata:      {
      uploaderMemberId: act.row.uploader_member_id,
      before: removed.before,
      after:  removed.after,
    },
  });
  emailService.sendActNotice({
    template: 'media_item_part_removed',
    params: {
      memberName:      act.row.uploader_display_name,
      whatRemoved:     removed.whatRemoved,
      // Read before the removal, so a cleared caption still names the item.
      itemDescription: describeItemForUploader(act.row),
      note:            act.reason,
    },
    memberId: act.row.uploader_member_id,
    actId:    auditId,
  });
}

function clearCaption(act: RemovalAct): RemovalResult {
  const changed = transaction(() => {
    const res = media.clearCaptionByAdmin.run(new Date().toISOString(), act.adminMemberId, act.row.id);
    if (res.changes === 0) return false;
    recordRemovalInTx(act, {
      before: { caption: act.row.caption ?? '' },
      after:  { caption: '' },
      whatRemoved: 'the caption',
    });
    return true;
  });
  return {
    changed,
    text: changed
      ? 'The caption has been cleared, the text is recorded in the audit log, and the member has been emailed your reason.'
      : 'The caption was already empty, so nothing changed.',
  };
}

function removeLink(act: RemovalAct): RemovalResult {
  const changed = transaction(() => {
    const externalUrl = memberItemLink(act.row);
    if (externalUrl === null) return false;
    media.updateMediaItemExternalUrl.run(
      null, null, new Date().toISOString(), act.adminMemberId,
      act.row.id, act.row.uploader_member_id,
    );
    recordRemovalInTx(act, {
      before: { externalUrl },
      after:  { externalUrl: null },
      whatRemoved: 'the external link',
    });
    return true;
  });
  return {
    changed,
    text: changed
      ? 'The link has been removed, the change is recorded in the audit log, and the member has been emailed your reason.'
      : 'The item already had no link, so nothing changed.',
  };
}

// A hashtag is matched on its lowercase form, so it is found however it was
// written. The uploader's own hashtag says whose item this is and holds it in
// their Personal Gallery, so it is never one that can be taken off.
function removeHashtag(act: RemovalAct, posted: unknown): RemovalResult {
  const wanted = typeof posted === 'string' ? posted.trim().toLowerCase() : '';
  if (wanted === '') throw new ValidationError('Choose a hashtag to remove.');
  if (wanted.startsWith(UPLOADER_TAG_PREFIX)) {
    throw new ValidationError('The uploader\'s own hashtag cannot be removed.');
  }
  const removed = transaction(() => {
    const before = queryCuratorMediaTags([act.row.id]);
    const target = before.find((t) => t.tag_normalized === wanted);
    if (!target) return null;
    const kept = before.filter((t) => t !== target);
    const nowIso = new Date().toISOString();
    mediaTags.deleteMediaTagsByMediaId.run(act.row.id);
    for (const tag of kept) {
      mediaTags.insertMediaTag.run(
        `mtag_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        nowIso, act.adminMemberId, nowIso, act.adminMemberId,
        act.row.id, tagIdOf(tag.tag_normalized), tag.tag_display,
      );
    }
    recordRemovalInTx(act, {
      before: { tags: before.map((t) => t.tag_display) },
      after:  { tags: kept.map((t) => t.tag_display) },
      whatRemoved: `the hashtag ${target.tag_display}`,
    });
    return target;
  });
  if (!removed) {
    return { changed: false, text: 'That hashtag was already off this item, so nothing changed.' };
  }
  // A profile picture was never in its hashtags' counts, so taking one off it
  // would lower somebody else's.
  if (act.row.is_avatar === 0) {
    hashtagDiscoveryService.decrementTagStats([tagIdOf(removed.tag_normalized)]);
  }
  return {
    changed: true,
    text: `The hashtag ${removed.tag_display} has been removed, the change is recorded in the audit log, and the member has been emailed your reason.`,
  };
}

function tagIdOf(tagNormalized: string): string {
  return (mediaTags.findTagByNormalized.get(tagNormalized) as { id: string }).id;
}

/** The link saved on an item that is up, or null. */
function memberItemLink(row: ModerationRow): string | null {
  const item = runSqliteRead('getMemberMediaItemById', () =>
    media.getMemberMediaItemById.get(row.id, row.uploader_member_id),
  ) as { external_url: string | null } | undefined;
  return item?.external_url ?? null;
}

export function createMediaModerationService(deps: MediaModerationServiceDeps) {
  const { storage } = deps;

  function thumbHrefFor(row: OpenFlagRow): string | null {
    if (row.s3_key_thumb) return storage.constructURL(row.s3_key_thumb);
    if (row.thumbnail_url) return row.thumbnail_url;
    return row.video_platform === 'youtube' && row.video_id ? youTubeThumbnailUrl(row.video_id) : null;
  }

  /** The storage objects a takedown removes. A URL reference hosts no bytes. */
  function storageKeysFor(row: ModerationRow): string[] {
    const keys: string[] = [];
    if (row.s3_key_thumb) keys.push(row.s3_key_thumb);
    if (row.s3_key_display) keys.push(row.s3_key_display);
    if (row.video_platform === 's3' && row.video_id) {
      keys.push(row.video_id);
      // The small poster made at upload is stored in no column; its key is the
      // video's with this ending. The large one is the row's thumbnail address.
      if (row.video_id.endsWith('-video.mp4')) {
        keys.push(`${row.video_id.slice(0, -'-video.mp4'.length)}-poster-thumb.jpg`);
      }
    }
    if (row.thumbnail_url?.startsWith('/media-store/')) {
      keys.push(row.thumbnail_url.slice('/media-store/'.length));
    }
    return [...new Set(keys)];
  }

  /**
   * Remove the item's stored objects and leave the queue telling the truth
   * about the result: a failure raises one card for the item, a success closes
   * whichever card an earlier failure left open. Deduplicated per item, so a
   * retry that fails again does not stack a second card.
   */
  async function removeStoredObjectsAndRecord(row: ModerationRow, actorId: string): Promise<boolean> {
    const allRemoved = await removeStoredObjects(row);
    const nowIso = new Date().toISOString();

    if (allRemoved) {
      workQueue.resolveOpenByEntity.run(
        nowIso, actorId, 'removed', 'Stored files removed.',
        nowIso, actorId,
        STORAGE_TASK_TYPE, 'media_item', row.id,
      );
      return true;
    }

    transaction(() => {
      const open = workQueue.findOpenByEntity.get(
        STORAGE_TASK_TYPE, 'media_item', row.id,
      ) as { id: string } | undefined;
      if (open) return;
      workQueueService.enqueue({
        actorId,
        taskType:      STORAGE_TASK_TYPE,
        entityType:    'media_item',
        entityId:      row.id,
        reasonText:    'This item is hidden, but its stored files were not removed and are still served to anyone holding their address.',
        detailText:    null,
      });
    });
    return false;
  }

  async function removeStoredObjects(row: ModerationRow): Promise<boolean> {
    // One call for the item's files, so the edge cache is cleared in a single
    // request along with the stored objects.
    try {
      await storage.deleteMany(storageKeysFor(row));
      return true;
    } catch (err) {
      // Warn rather than error: the item is already hidden from every read, the
      // administrator is told in the same response, and deciding the item again
      // retries the removal.
      logger.warn('mediaModerationService: storage delete failed on takedown', {
        mediaId: row.id,
        error: (err as Error).message,
      });
      return false;
    }
  }

  /**
   * The uploader is told what was decided. The system member is not a person.
   *
   * `wasReported` chooses the wording, because a takedown reaches this from two
   * doors. Telling somebody a member reported their picture when nobody did is
   * a false account of why it came down, and it invites them to go looking for
   * a reporter who does not exist.
   */
  function notifyUploader(
    row: ModerationRow,
    displayDecision: string,
    reason: string | null,
    auditId: string,
    wasReported: boolean,
  ): boolean {
    if (row.uploader_is_system === 1) return false;
    return emailService.sendActNotice({
      template: 'media_moderation_decision',
      params: {
        memberName: row.uploader_display_name,
        itemDescription: describeItemForUploader(row),
        displayDecision,
        note: reason,
        wasReported,
        isAvatar: row.is_avatar === 1,
      },
      memberId: row.uploader_member_id,
      actId: auditId,
    });
  }

  function recordFlag(input: {
    mediaId: string;
    actorMemberId: string;
    actorIsAdmin: boolean;
    reasonCode: unknown;
    reasonText: unknown;
  }): FlagResult {
    if (!isFlagReasonCode(input.reasonCode)) {
      throw new ValidationError('Choose a reason.', { fieldErrors: { reasonCode: 'Choose a reason.' } });
    }
    const reasonCode = input.reasonCode;
    const detail = validateDetail(input.reasonText, reasonCode);

    if (!input.actorIsAdmin) {
      if (!hasTier1Benefits(input.actorMemberId)) {
        throw new ForbiddenError('Reporting media is a Tier 1 benefit.');
      }
    }

    const row = loadItemForModeration(input.mediaId);

    // An item already taken down is decided and shown to nobody, so there is
    // nothing left to report: it answers as one that does not exist, whoever
    // asks.
    if (row.moderation_status !== 'active') {
      throw new NotFoundError(`Media item not found: ${input.mediaId}`);
    }

    // An administrator may flag any item, including a profile picture, which is
    // how one reaches the takedown queue. A member cannot: no public surface
    // offers a picture for reporting, so a report of one could only be a
    // crafted request, and it answers as it would for any item that surface
    // does not carry.
    if (!input.actorIsAdmin && row.is_avatar === 1) {
      throw new NotFoundError(`Media item not found: ${input.mediaId}`);
    }

    // One report per reporter per item, open or already resolved: the unique
    // index says so, and the story says a repeat is not a second count.
    const existing = runSqliteRead('findFlagByMediaAndReporter', () =>
      mediaFlags.findFlagByMediaAndReporter.get(input.mediaId, input.actorMemberId),
    ) as { id: string } | undefined;
    if (existing) return { status: 'already_flagged' };

    // Counted once the report is known to be a new one, so a repeat spends none
    // of the allowance.
    if (!input.actorIsAdmin) {
      const max = readIntConfig('media_flag_rate_limit_per_hour', 10);
      const rl = rateLimitHit(`media-flag:${input.actorMemberId}`, max, 60);
      if (!rl.allowed) {
        throw new RateLimitedError(
          `Too many reports. Try again in ${waitInMinutes(rl.retryAfterSeconds)}.`,
          rl.retryAfterSeconds,
        );
      }
    }

    const flagId = `mediaflag_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const nowIso = new Date().toISOString();
    const actorToken = input.actorIsAdmin ? 'admin-act-as' : 'member-self';

    transaction(() => {
      mediaFlags.insertFlag.run(
        flagId, nowIso, actorToken, nowIso, actorToken,
        input.mediaId, input.actorMemberId, reasonCode, detail, nowIso,
      );

      // One card per item, not per report: the decision is taken on the item, so
      // a second card would be a second thing to close for work already queued.
      const openTwin = workQueue.findOpenByEntity.get(
        TASK_TYPE, 'media_item', input.mediaId,
      ) as { id: string } | undefined;
      if (!openTwin) {
        workQueueService.enqueue({
          actorId:       input.actorMemberId,
          taskType:      TASK_TYPE,
          entityType:    'media_item',
          entityId:      input.mediaId,
          // Platform wording only. What the reporter wrote stays on the report.
          reasonText:    'A member reported this media item for review.',
          detailText:    null,
        });
      }

      const auditId = appendAuditEntry({
        actionType: 'media.flagged',
        actorType:  input.actorIsAdmin ? 'admin' : 'member',
        actorMemberId: input.actorMemberId,
        entityType: 'media_item',
        entityId:   input.mediaId,
        reasonText: `Reported as: ${REASON_LABELS[reasonCode]}`,
        metadata:   { flagId, reasonCode, mediaType: row.media_type },
      });

      // A member who reports is told the report arrived, queued with the report
      // so a rolled-back report sends nothing. An administrator reporting an item
      // is the first step of deciding it and needs no receipt.
      if (!input.actorIsAdmin) {
        emailService.sendActNotice({
          template: 'media_report_received_reporter',
          params:   {},
          memberId: input.actorMemberId,
          actId:    auditId,
        });
      }
    });

    return { status: 'recorded', flagId };
  }

  function reportersOwedOutcome(mediaId: string): string[] {
    return (mediaFlags.listReporterIdsOwedOutcome.all(mediaId) as
      Array<{ reporter_member_id: string }>).map((r) => r.reporter_member_id);
  }

  // Each member who reported the item learns the outcome and nothing else: the
  // reason is addressed to the uploader. An administrator who reported the item
  // and then ended the case already knows.
  function tellReporters(reporterIds: string[], adminMemberId: string, removed: boolean, auditId: string): void {
    for (const reporterId of reporterIds) {
      if (reporterId === adminMemberId) continue;
      emailService.sendActNotice({
        template: 'media_report_outcome_reporter',
        params:   { removed },
        memberId: reporterId,
        actId:    auditId,
      });
    }
  }

  function settleFlagsAndQueue(input: {
    row: ModerationRow;
    adminMemberId: string;
    reason: string | null;
    resolutionLabel: 'deleted' | 'no_action';
    nowIso: string;
    hide: boolean;
  }): { settled: boolean; uploaderNotified: boolean } {
    let settled = false;
    let uploaderNotified = false;
    transaction(() => {
      if (input.hide) {
        // The decisive write, guarded on the item still being visible, so a
        // second decision can never write over the first. Within one process
        // the caller's own status check settles that, because nothing awaits
        // between its read and this transaction; the condition here is what
        // holds if a second process is ever serving the same database.
        const res = media.setMediaItemRemovedByAdmin.run(
          input.reason, input.nowIso, input.adminMemberId, input.row.id,
        );
        if (res.changes === 0) return;

        // A hidden gallery item leaves every public read on its own, because
        // those reads filter on the moderation status. A profile picture does
        // not: the profile resolves it through the member's own pointer, which
        // knows nothing about moderation, so hiding the row alone would take a
        // decided picture off the takedown queue and leave it on the profile.
        if (input.row.is_avatar === 1) {
          media.clearMemberAvatar.run(
            input.nowIso, input.adminMemberId, input.row.uploader_member_id, input.row.id,
          );
          // And out of the avatar slot, which only one row per member may hold.
          // Without this the decided picture keeps the slot, and the member's
          // own next upload deletes this row to make room, taking the reports
          // that justified the decision with it through the cascade on
          // media_flags. The decision would erase its own evidence by way of
          // the one action every surface invites the member to take.
          media.clearAvatarFlag.run(input.nowIso, input.adminMemberId, input.row.id);
        }
      }

      // Read before the flags and the card close, which is what ends the case.
      const reporterIds = reportersOwedOutcome(input.row.id);
      const flagRes = mediaFlags.resolveOpenFlagsForMedia.run(
        input.nowIso, input.adminMemberId, input.resolutionLabel, input.reason,
        input.nowIso, input.adminMemberId, input.row.id,
      );
      // For No Action the flags are the decisive write: closing reports that
      // another administrator already closed settles nothing.
      if (!input.hide && flagRes.changes === 0) return;

      workQueue.resolveOpenByEntity.run(
        input.nowIso, input.adminMemberId, input.resolutionLabel, input.reason,
        input.nowIso, input.adminMemberId,
        TASK_TYPE, 'media_item', input.row.id,
      );

      const auditId = appendAuditEntry({
        actionType: input.resolutionLabel === 'deleted' ? 'media.deleted' : 'media.flag_resolved',
        actorType:  'admin',
        actorMemberId: input.adminMemberId,
        entityType: 'media_item',
        entityId:   input.row.id,
        reasonText: input.reason,
        metadata:   {
          mediaType:      input.row.media_type,
          // A profile picture and a gallery photo are both `photo`, and the
          // ledger has to tell them apart: one of them was somebody's face on
          // their own profile.
          isAvatar:       input.row.is_avatar === 1,
          uploaderMemberId: input.row.uploader_member_id,
          flagsResolved:  flagRes.changes,
        },
      });
      // No Action is only reachable on a reported item: it is the decision to
      // leave a report's subject alone, so there was always a report. A Delete
      // was reported only when it closed a report.
      uploaderNotified = input.resolutionLabel === 'deleted'
        ? notifyUploader(input.row, 'Removed', input.reason, auditId, flagRes.changes > 0)
        : notifyUploader(input.row, 'No action taken', input.reason, auditId, true);
      tellReporters(reporterIds, input.adminMemberId, input.resolutionLabel === 'deleted', auditId);
      settled = true;
    });
    return { settled, uploaderNotified };
  }

  return {
    /** A member reports an item. Visibility is untouched either way. */
    flagMediaItem(input: {
      mediaId: string;
      reporterMemberId: string;
      reasonCode: unknown;
      reasonText: unknown;
    }): FlagResult {
      return recordFlag({
        mediaId:       input.mediaId,
        actorMemberId: input.reporterMemberId,
        actorIsAdmin:  false,
        reasonCode:    input.reasonCode,
        reasonText:    input.reasonText,
      });
    },

    /** An administrator raises a report themselves, to keep the queue consistent. */
    setFlagAsAdmin(input: {
      mediaId: string;
      adminMemberId: string;
      reasonCode: unknown;
      reasonText: unknown;
    }): FlagResult {
      return recordFlag({
        mediaId:       input.mediaId,
        actorMemberId: input.adminMemberId,
        actorIsAdmin:  true,
        reasonCode:    input.reasonCode,
        reasonText:    input.reasonText,
      });
    },

    /** An administrator withdraws one report without deciding the item. The
     *  reason is optional and stays internal. Clearing the last open report
     *  ends the case, so everyone who reported in it is told the item stays up. */
    clearFlag(input: { flagId: string; adminMemberId: string; reason: unknown }): ClearFlagResult {
      const reason = optionalDecisionReason(input.reason);
      const flag = runSqliteRead('findFlagById', () =>
        mediaFlags.findFlagById.get(input.flagId),
      ) as { id: string; media_id: string; reporter_member_id: string; status: string } | undefined;
      if (!flag) throw new NotFoundError(`Media flag not found: ${input.flagId}`);
      // Clearing the last report closes the card, which ends the case as surely
      // as a decision does.
      const row = loadItemForModeration(flag.media_id);
      assertNotDecidingOwnUpload(row, input.adminMemberId);

      const nowIso = new Date().toISOString();
      let cleared = false;
      transaction(() => {
        const res = mediaFlags.resolveFlagById.run(
          nowIso, input.adminMemberId, 'cleared', reason,
          nowIso, input.adminMemberId, input.flagId,
        );
        if (res.changes === 0) return;

        // The card exists per item, so it closes only when the last open report
        // on that item goes. Otherwise the queue would lose an item still
        // carrying live reports.
        const remaining = mediaFlags.countOpenFlagsForMedia.get(flag.media_id) as { n: number };
        // Read before the card closes, which is what ends the case. This report
        // is owed an answer even on an item that has no card.
        const reporterIds = [...new Set([flag.reporter_member_id, ...reportersOwedOutcome(flag.media_id)])];
        if (remaining.n === 0) {
          workQueue.resolveOpenByEntity.run(
            nowIso, input.adminMemberId, 'cleared', reason,
            nowIso, input.adminMemberId,
            TASK_TYPE, 'media_item', flag.media_id,
          );
        }

        const auditId = appendAuditEntry({
          actionType: 'media.flag_cleared',
          actorType:  'admin',
          actorMemberId: input.adminMemberId,
          entityType: 'media_item',
          entityId:   flag.media_id,
          reasonText: reason,
          metadata:   { flagId: input.flagId },
        });
        // An item that is not up cannot be said to stay up.
        if (remaining.n === 0 && row.moderation_status === 'active') {
          tellReporters(reporterIds, input.adminMemberId, false, auditId);
        }
        cleared = true;
      });

      return cleared ? { status: 'cleared' } : { status: 'already_settled' };
    },

    /**
     * The admin media edit page for an item a member uploaded. Its caption,
     * hashtags and link are the member's own choices, so an administrator only
     * takes one off, and never rewrites or adds one. An item already taken down
     * offers its caption alone, because nobody is shown its hashtags or link.
     * Null for an item the platform's own account uploaded, which the curator
     * edit page serves instead, so one address reaches both.
     */
    getCaptionModerationPage(mediaId: string, opts: {
      errorMessage?: string | null;
      /** What a refused form was removing and what it held, so each value
       *  comes back on the form it was typed on. */
      refused?: { remove: ModeratedPart; reason: string; hashtag: string };
      outcome?: OutcomeNoticeView | null;
    } = {}): PageViewModel<CaptionModerationContent> | null {
      const row = runSqliteRead('getMediaItemForModeration', () =>
        media.getMediaItemForModeration.get(mediaId),
      ) as ModerationRow | undefined;
      if (!row || row.uploader_is_system === 1) return null;
      const caption = row.caption ?? '';
      const isUp = row.moderation_status === 'active';
      const removable = isUp
        ? queryCuratorMediaTags([row.id])
          .filter((t) => !t.tag_normalized.startsWith(UPLOADER_TAG_PREFIX))
          .sort((a, b) => a.tag_normalized.localeCompare(b.tag_normalized))
        : [];
      const { refused } = opts;
      const reasonTypedFor = (part: ModeratedPart): string => (refused?.remove === part ? refused.reason : '');
      const chosen = refused?.hashtag.trim().toLowerCase();
      return {
        seo:  { title: 'Moderate a Member\'s Media Item', noindex: true },
        page: {
          sectionKey: 'admin', pageKey: 'admin_media_caption_moderation',
          title: 'Moderate a Member\'s Media Item',
          instructions: {
            what: 'An item a member uploaded, and what an administrator can take off it here: its caption, a hashtag or its link.',
            why: 'These are the member\'s own choices, so one that breaks the Community Standards is removed, never rewritten.',
            how: 'Give the reason and remove one thing at a time. To take the whole item down, use the takedown queue.',
            headsUp: [
              'The member is emailed your reason.',
              'What you remove is kept in the audit log, and the member can add it again.',
            ],
          },
        },
        content: {
          mediaId: row.id,
          uploaderDisplayName: row.uploader_display_name,
          itemHref: `/media/item/${row.id}`,
          caption,
          hasCaption: caption !== '',
          formAction: `/admin/curator/media/${row.id}/edit`,
          reason: reasonTypedFor('caption'),
          offersHashtagsAndLink: isUp,
          hashtagOptions: removable.map((t) => ({
            value: t.tag_normalized, label: t.tag_display, selected: t.tag_normalized === chosen,
          })),
          hashtagReason: reasonTypedFor('hashtag'),
          externalUrl: isUp ? memberItemLink(row) : null,
          linkReason: reasonTypedFor('link'),
          errorMessage: opts.errorMessage ?? null,
          outcome: opts.outcome ?? null,
        },
      };
    },

    /**
     * Take one thing off an item a member uploaded: its caption, one hashtag or
     * its link. Each needs a reason, keeps what it removed in the audit row and
     * emails the member the reason, in one transaction. Something already off
     * the item writes nothing. An administrator's own upload is refused here:
     * they edit it as its owner. The answer is the sentence the page shows and
     * whether anything changed.
     */
    removeFromMemberItem(input: {
      mediaId: string;
      adminMemberId: string;
      remove: ModeratedPart;
      hashtag: unknown;
      reason: unknown;
    }): RemovalResult {
      const reason = requireDecisionReason(input.reason);
      const row = loadItemForModeration(input.mediaId);
      if (row.uploader_is_system === 1) {
        throw new NotFoundError(`Member media item not found: ${input.mediaId}`);
      }
      if (row.uploader_member_id === input.adminMemberId) {
        throw new ValidationError(
          'This is your own item. Edit it from your own media, as its owner.',
          { reason: 'This is your own item.' },
        );
      }
      const act: RemovalAct = { row, adminMemberId: input.adminMemberId, reason };
      if (input.remove === 'caption') return clearCaption(act);
      // Neither is offered on an item already taken down, so a form still open
      // from before the takedown finds nothing to act on.
      if (row.moderation_status !== 'active') {
        throw new NotFoundError(`Member media item is not up: ${input.mediaId}`);
      }
      return input.remove === 'link' ? removeLink(act) : removeHashtag(act, input.hashtag);
    },

    /** Delete: the item is hidden, then its stored objects are removed. */
    async decideDelete(input: {
      mediaId: string;
      adminMemberId: string;
      reason: unknown;
    }): Promise<DecisionResult> {
      const reason = requireDecisionReason(input.reason);
      const row = loadItemForModeration(input.mediaId);
      assertNotDecidingOwnUpload(row, input.adminMemberId);

      // Already hidden, so this is the retry path for an object removal that
      // failed earlier. Nothing is decided twice: no second audit row, no second
      // mail to the uploader, just another attempt at the bytes.
      if (row.moderation_status !== 'active') {
        const retried = await removeStoredObjectsAndRecord(row, input.adminMemberId);
        return { status: 'already_hidden', storageRemoved: retried };
      }

      const { settled, uploaderNotified } = settleFlagsAndQueue({
        row, adminMemberId: input.adminMemberId, reason,
        resolutionLabel: 'deleted', nowIso: new Date().toISOString(), hide: true,
      });
      if (!settled) return { status: 'already_settled' };

      const storageRemoved = await removeStoredObjectsAndRecord(row, input.adminMemberId);
      return { status: 'decided', storageRemoved, uploaderNotified };
    },

    /** No Action: the reports are closed and the item stays exactly as it is.
     *  The reason is optional, and any given is emailed to the uploader. */
    decideNoAction(input: {
      mediaId: string;
      adminMemberId: string;
      reason: unknown;
    }): DecisionResult {
      const reason = optionalDecisionReason(input.reason);
      const row = loadItemForModeration(input.mediaId);
      assertNotDecidingOwnUpload(row, input.adminMemberId);
      const nowIso = new Date().toISOString();

      const { settled, uploaderNotified } = settleFlagsAndQueue({
        row, adminMemberId: input.adminMemberId, reason,
        resolutionLabel: 'no_action', nowIso, hide: false,
      });
      if (!settled) return { status: 'already_settled' };
      return { status: 'decided', storageRemoved: true, uploaderNotified };
    },

    /**
     * Try again to remove a hidden item's stored files. Its own act rather than
     * a repeat of the decision: the decision needs a reason and a retry has
     * nothing new to say, so asking for one again would be typing that nothing
     * records.
     */
    async retryStorageRemoval(input: { mediaId: string; adminMemberId: string }): Promise<RetryRemovalResult> {
      const row = loadItemForModeration(input.mediaId);
      if (row.moderation_status === 'active') return { status: 'not_applicable' };

      const removed = await removeStoredObjectsAndRecord(row, input.adminMemberId);
      return { status: removed ? 'removed' : 'still_failing' };
    },

    /** The takedown queue an administrator reads and decides from. */
    getAdminMediaFlagsPage(opts?: {
      errorMessage?: string;
      // The notice key a decision's redirect carried; an unrecognised one shows
      // no banner.
      decision?: string | null;
    }): PageViewModel<AdminMediaFlagsContent> {
      const decided = opts?.decision && isModerationNoticeKey(opts.decision)
        ? DECISION_NOTICES[opts.decision]
        : null;
      const rows = runSqliteRead('listOpenFlagsWithMedia', () =>
        mediaFlags.listOpenFlagsWithMedia.all(),
      ) as OpenFlagRow[];

      const windowStart = new Date(Date.now() - PATTERN_WINDOW_DAYS * 86_400_000).toISOString();
      const reporterCounts = new Map<string, number>();
      for (const r of rows) {
        if (reporterCounts.has(r.reporter_member_id)) continue;
        const c = runSqliteRead('countFlagsByReporterSince', () =>
          mediaFlags.countFlagsByReporterSince.get(r.reporter_member_id, windowStart),
        ) as { n: number };
        reporterCounts.set(r.reporter_member_id, c.n);
      }

      const byMedia = new Map<string, FlaggedMediaViewModel>();
      for (const r of rows) {
        let item = byMedia.get(r.media_id);
        if (!item) {
          item = {
            mediaId:   r.media_id,
            caption:   r.caption,
            thumbHref: thumbHrefFor(r),
            mediaHref: `/media/item/${r.media_id}`,
            uploaderDisplay: adminPersonRef(r.uploader_member_id, r.uploader_display_name, r.uploader_slug, r.uploader_is_nameable).display,
            uploaderHref:    adminPersonRef(r.uploader_member_id, r.uploader_display_name, r.uploader_slug, r.uploader_is_nameable).href,
            isHidden:    r.moderation_status !== 'active',
            statusLabel: r.moderation_status === 'active' ? 'Visible' : 'Hidden',
            flagCountLabel: '',
            reports: [],
            deleteHref:   `/admin/media-flags/${r.media_id}/delete`,
            noActionHref: `/admin/media-flags/${r.media_id}/no-action`,
            // A report about the caption, a hashtag or the link alone is
            // answered by taking that off, which leaves the item up. An item
            // already hidden offers its caption alone.
            removePartHref: r.moderation_status === 'active' || r.caption
              ? `/admin/curator/media/${r.media_id}/edit`
              : null,
          };
          byMedia.set(r.media_id, item);
        }
        const recent = reporterCounts.get(r.reporter_member_id) ?? 1;
        item.reports.push({
          flagId:      r.id,
          reasonLabel: REASON_LABELS[r.reason_code] ?? r.reason_code,
          detail:      r.reason_text,
          reportedAtIso:     r.reported_at,
          reportedAtDisplay: r.reported_at.slice(0, 10),
          reporterDisplay: adminPersonRef(r.reporter_member_id, r.reporter_display_name, r.reporter_slug, r.reporter_is_nameable).display,
          reporterHref:    adminPersonRef(r.reporter_member_id, r.reporter_display_name, r.reporter_slug, r.reporter_is_nameable).href,
          patternNote: recent > 1
            ? `${recent} reports from this member in the last ${PATTERN_WINDOW_DAYS} days`
            : null,
          clearHref: `/admin/media-flags/flags/${r.id}/clear`,
        });
      }

      const items = [...byMedia.values()];
      for (const item of items) {
        item.flagCountLabel = item.reports.length === 1
          ? '1 open report'
          : `${item.reports.length} open reports`;
      }

      const awaiting = runSqliteRead('listMediaAwaitingStorageRemoval', () =>
        mediaFlags.listMediaAwaitingStorageRemoval.all(),
      ) as AwaitingRemovalRow[];
      const pendingRemoval: PendingRemovalViewModel[] = awaiting.map((r) => ({
        mediaId:         r.id,
        caption:         r.caption,
        uploaderDisplay: adminPersonRef(r.uploader_member_id, r.uploader_display_name, r.uploader_slug, r.uploader_is_nameable).display,
        uploaderHref:    adminPersonRef(r.uploader_member_id, r.uploader_display_name, r.uploader_slug, r.uploader_is_nameable).href,
        removedAtDisplay: r.removed_at.slice(0, 10),
        decisionReason:  r.moderation_reason,
        retryHref:       `/admin/media-flags/${r.id}/retry-removal`,
      }));

      return {
        seo:  { title: 'Flagged Media', noindex: true },
        page: {
          sectionKey: 'admin',
          pageKey:    'admin-media-flags',
          title:      'Flagged Media',
          instructions: {
            what: 'Lists media that members have reported.',
            why: 'A reported item comes down only when an administrator decides.',
            how: 'For each item, remove it, giving a reason, or close it with no action. You can also clear a single report.',
            headsUp: [
              'Removing an item deletes its files for good.',
              'The reason for removing an item, or any reason you give for closing it with no action, is sent to the uploader.',
              'Any reason you give for clearing a single report stays internal.',
              'Clearing the last open report on an item emails its reporters that the item stays up.',
              'You cannot decide a report on your own upload.',
            ],
          },
          // Every caller of the error path is a refusal: a decision rejected
          // for its reason text, or one aimed at an item that is gone. Carried
          // without a tone it rendered in the neutral treatment, which reads
          // as a note about the page rather than as the request being turned
          // down.
          ...(opts?.errorMessage ? { notice: opts.errorMessage, noticeTone: 'no' as const } : {}),
          ...(decided && !opts?.errorMessage
            ? { notice: decided[1], noticeTone: decided[0] }
            : {}),
        },
        navigation: { contextLinks: [{ label: 'Back to Admin', href: '/admin' }] },
        content: {
          items,
          hasItems: items.length > 0,
          emptyMessage: 'No media is awaiting review.',
          reasonMaxLength: DECISION_REASON_MAX_LEN,
          pendingRemoval,
          hasPendingRemoval: pendingRemoval.length > 0,
          pendingRemovalNote: 'These items are hidden, but their stored files were not removed and are still served to anyone who has their address. Retrying removes them.',
        },
      };
    },
  };
}

// Default instance for controllers. Tests that need a fake storage adapter build
// the service through `createMediaModerationService(deps)` instead.
export function getDefaultMediaModerationService(): ReturnType<typeof createMediaModerationService> {
  return createMediaModerationService({ storage: getMediaStorageAdapter() });
}
