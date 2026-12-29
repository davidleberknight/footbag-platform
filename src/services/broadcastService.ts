/**
 * BroadcastService -- composing a send to an audience, and the record of what
 * was sent.
 *
 * Owns:
 *   - The compose surface: validating a subject and a plain-text body, applying
 *     the list's subject prefix, and handing the send to the one enqueue path
 *     by naming the audience.
 *   - The check page an administrator reads between composing and sending: the
 *     email as recipients will receive it, its sender, its list and how many
 *     people it reaches, with a box to tick for each thing to check.
 *   - The community announcement an organizer-tier member writes: the
 *     member's form (with its Community Standards agreement and its places:
 *     the announce list, the news feed as a Community post, or the blog as the
 *     member's own post, or the list with one of the other two, never the feed
 *     and the blog together), the announcement row, and the decisions on it.
 *     A post only on the blog publishes on submit, as the member's blog post,
 *     recorded as an approved announcement with no deciding administrator, and
 *     raises a `member_post_review` work-queue item an administrator clears
 *     afterwards. Any other places hold the row and raise an
 *     `announcement_review` item; nothing is published. Another administrator
 *     approves it as written, which publishes it to each place the member
 *     chose in one step: the announce list under the member's name, and a
 *     Community post in the news feed or a blog post on the blog with the
 *     member as its author and the subject as its title. Or the administrator
 *     sends it back with a note the member is emailed. A member has at most
 *     one awaiting review; while it waits the form reopens it, a submit
 *     changes it in place, and the member may withdraw it, which closes its
 *     review item. A preview of the form shows what each chosen place would
 *     carry and writes nothing; it refuses what a submit would, except a
 *     missing agreement tick. An organizer of a sanctioned event whose last day has
 *     ended by the date where it is, or by the UTC date when it names no zone, may
 *     mark the announcement as that event's after-event summary; only an
 *     event the member currently organizes and whose summary has not been sent
 *     is accepted, a summary must include the announce list among its places,
 *     and once the announcement is approved it meets that sanctioning
 *     obligation.
 *   - The member's own posts: the My Posts list of their blog posts and
 *     Community posts with any announcement waiting, and the author's edit of
 *     a published post's title and body. An edit is live at once, keeps the
 *     post's address, date, places and visibility, and opens (or updates) the post's
 *     one `member_post_review` item. A hidden post is not editable.
 *   - The broadcast archive: one row per send, written when the send lands, and
 *     the admin surfaces that read it back, with who sent it, the event it was
 *     for, and on one send's page how many copies were sent, bounced and held
 *     back.
 *
 * Does not own:
 *   - Who receives the message. The composer names a list; the enqueue path
 *     resolves that list to recipients, applies the suppression gate and the
 *     deliverability filters, and decides the stream. This service only counts
 *     that audience for the check page, from the resolver's own query.
 *   - The unsubscribe control. The drain mints the one-click headers for the
 *     sends that carry them, and decides which those are. The standing footer
 *     here carries no link and unsubscribes nobody: it says which list the
 *     message came from and that Email Preferences is where to change that.
 *   - Delivery itself, or its outcome. The archive row records intent and
 *     content; the delivery figures are counted when the page is read, from the
 *     per-recipient copies the row's send key finds, and are not shown once the
 *     send is past those copies' retention window.
 *
 * Required patterns:
 *   - A send, its archive row and its audit row are one transaction. A send
 *     recorded nowhere is a message the platform cannot account for.
 *   - Every send carries an idempotency key minted with the compose form, so a
 *     resubmitted form collapses onto the send it already made rather than
 *     mailing the audience twice. The key also carries a fingerprint of the
 *     sender, subject and body, so a form resubmitted with any of them changed
 *     is not taken for that send: it is refused, inside the send's
 *     transaction, rather than reported sent while nothing went out.
 *   - An administrator's send is refused until every box on the check page is
 *     ticked, checked here and not only by the browser. The check page writes
 *     nothing and refuses whatever the send would refuse.
 *   - An archived list accepts no further sends, and a group-backed list is
 *     refused here rather than allowed to fail deep in the audience resolver.
 *   - The subject and body are cleaned with the shared write-time sanitizer
 *     before validation and before the send fingerprint is taken. Every body is
 *     cleaned as Markdown, keeping text in angle brackets and each line's
 *     leading spaces, because the email sends it as typed and an announcement's
 *     post renders it as Markdown. An announcement with the feed or the blog
 *     among its places must have a subject that also fits a news item's title.
 *   - Emailed bodies are plain text. The subject stored on the archive row is
 *     the subject that went out, prefix included, so the record shows what
 *     recipients actually saw. The send, its archive row, the check page and an
 *     announcement's preview take the subject and body from one function, which ends every
 *     message to a list its members manage with the standing footer. The
 *     length limits and the send fingerprint read only the typed text.
 *   - Only a member's approved announcement carries a sender name, the
 *     member's, beside the list's address. An administrator's own send to any
 *     list carries none, and the archive row keeps the bare address: it names
 *     the member by id, which erasure clears.
 *   - Announcement decisions: the administrator never edits the member's
 *     words or changes their places, and cannot approve their own. Approval
 *     re-checks that the author still holds Tier 2 or Tier 3 and is a full
 *     member, counts the daily limit from the member's announcements approved
 *     in the last 24 hours whatever their places (a sent-back one never
 *     counts), and lets a ticked override through, recorded on its audit row.
 *     A blog-only post published on submit counts toward the same limit, and
 *     one over it is held for review instead. Approval refuses an
 *     announcement whose version changed after the administrator opened it,
 *     and publishes the text it reads inside its transaction, so a member's
 *     change is never published unread.
 *     With the list among its places, a list nobody can receive refuses the
 *     approval and leaves it waiting. The send, the archive row, the post, the
 *     decision, the item's close, the audit row and the member's
 *     email are one transaction, guarded on the announcement still pending, and
 *     the announcement's id is the send's token, so approving twice publishes
 *     once.
 *   - Repeats: a repeated submit finds its row by the form's token; a decision
 *     submitted again is recognised from the administrator's standing audit
 *     row before the shared work-queue rate limit is touched. A decision
 *     reports whether the member's email was queued, and its repeat reads that
 *     from the outbox.
 *   - The audit rows carry no member text: the words stay on the announcement
 *     and archive rows, which erasure reaches and the ledger does not. An
 *     author's edit records the changed field names only.
 *   - One open review item per post: a new or edited post updates the open
 *     `member_post_review` item's payload rather than raising a second.
 *
 * Persistence: email_archives (write/read), mailing_lists (read),
 * mailing_list_subscriptions (read: the check page's count),
 * member_announcements (write/read), news_items (insert: the Community post or
 * blog post, through the news service's authored-item rules; update: the
 * author's title and body; read: the author's posts), events and
 * event_organizers (read: the summary choices), work_queue_items (insert,
 * payload update and resolve, through the work-queue enqueue for the review
 * items), outbox_emails (written through the enqueue path, never directly;
 * read for repeats and delivery figures), ses_events (read: bounces), members
 * (read: a send's sender name), events (read: a send's event title).
 *
 * Side effects: outbox enqueue, audit_entries append (including
 * `announce.published` and `news.item.author_updated`), work-queue insert,
 * update and resolve, news emission (the Community post or blog post), member
 * act-notice email.
 */
import { createHash, randomUUID } from 'crypto';

import {
  account,
  emailArchives,
  mailingLists,
  mailingListSubscriptions,
  memberAnnouncements,
  newsItems,
  outbox,
  transaction,
  workQueue,
  type EmailArchiveRow,
  type MailingListRow,
} from '../db/db';
import { config } from '../config/env';
import { appendAuditEntry, findStandingOwnAct } from './auditService';
import { getCommunicationService, WITHHELD_AT_SEND_PREFIX } from './communicationService';
import { readIntConfig } from './configReader';
import { actNoticeQueued, emailService } from './emailService';
import { addDaysIso } from './eventResultsObligation';
import { enforceWorkQueueResolveLimit } from './identityAccessService';
import {
  blogPostHref, NEWS_TITLE_MAX_LENGTH, newItemAddress, newsDateText, newsItemHref, newsService,
} from './newsService';
import { isTier2Plus } from './tierPredicates';
import { titleAddressRefusal } from './typedTokenRules';
import { workQueueService } from './workQueueService';
import { ConflictError, NotFoundError, ValidationError } from './serviceErrors';
import { applyListPrefix } from '../lib/listSubject';
import { renderNewsMarkdown } from '../lib/newsMarkdown';
import { dateInZone } from '../lib/placeTime';
import { INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText } from '../lib/textSanitizer';
import type { PageViewModel } from '../types/page';
import type { OutcomeTone } from '../lib/outcomeNotice';

const SUBJECT_MAX = 300;
const BODY_MAX = 20000;
const ARCHIVE_PAGE_SIZE = 100;

/**
 * The community announce list an organizer-tier member composes to. It is a
 * mailing list like any other, so the send rides the same path; what differs is
 * who may write to it and how often.
 */
export const ANNOUNCE_LIST_SLUG = 'announce';

const DAY_IN_MINUTES = 24 * 60;

const COUNTS_NOT_KEPT = 'No longer kept';

const ALREADY_SENT_CHANGED =
  'This announcement was already sent, so your changes were not sent. To send another announcement, open the compose page again.';

const FORM_ALREADY_USED =
  'An email was already sent from this form, so these changes were not sent. To send them as a new email, check it again.';

const FORM_EXPIRED = 'This form has expired. Open the compose page again and resend.';

/** The work-queue task type a held announcement raises. */
const ANNOUNCEMENT_REVIEW_TASK_TYPE = 'announcement_review';

/** The work-queue task type a post raises when it goes up or changes with no
 *  administrator reading it first. */
const MEMBER_POST_REVIEW_TASK_TYPE = 'member_post_review';

const POST_BODY_TOO_LONG = `Body must be ${BODY_MAX} characters or fewer.`;
const STALE_APPROVAL =
  'The member changed this announcement after you opened it. Read the new text, then decide.';
const WITHDRAWN_REASON = 'Closed: the member withdrew the announcement.';

const RETURN_COMMENT_MAX = 500;

/** What an administrator confirms on the check page before a list email goes
 *  out, in the order the page asks. Every one is required. */
const SEND_CHECKS = [
  { name: 'checkedAudience', label: 'This is the right list, and the number of people looks right.' },
  { name: 'checkedText',     label: 'I have proofread the subject and the whole message.' },
  { name: 'checkedDetails',  label: 'I have checked the names, dates, times, places and web addresses.' },
] as const;
const CHECKS_REQUIRED =
  'Tick every box to confirm you have checked the email. Nothing has been sent.';

const AGREE_REQUIRED =
  'Tick the box to confirm you have read and agree to the Community Standards.';
const ONE_PENDING =
  'You already have an announcement waiting for review. You can submit another once it is decided.';
const PENDING_EDITABLE =
  'Your announcement is waiting for review. You can change it below, or withdraw it.';
const SELF_APPROVE =
  'You cannot approve your own announcement. Another administrator must review it.';
const OVER_LIMIT =
  'This member has had an announcement approved in the last 24 hours. Tick Allow an Extra Announcement Today to approve it anyway.';
const TIER_LAPSED =
  'This member no longer holds Tier 2 or Tier 3, so the announcement cannot be published. Send it back to the member.';

const SUMMARY_EVENT_UNAVAILABLE =
  'That event cannot take an after-event summary from you: you do not organize it, or its summary has already been sent.';
const PLACES_REQUIRED = 'Choose where to publish it: by email, in the news feed or on the blog, or both.';
export const FEED_AND_BLOG = 'Choose the news feed or the blog, not both.';
const SUMMARY_NEEDS_LIST =
  'An after-event summary must go to the announcements list. Tick By email to the announcements list, or choose no event.';
const FEED_SUBJECT_TOO_LONG = `Subject: at most ${NEWS_TITLE_MAX_LENGTH} characters for a news feed or blog post.`;

/** Where a member's announcement is published: the announce list, the news
 *  feed as a Community post, the blog as the member's own post, or the list
 *  with one of the two. A post has one home, so never the feed and the blog. */
type PublishTo = 'list' | 'feed' | 'both' | 'blog' | 'list_blog';

/** The places the ticked boxes name, or null when none is ticked. The feed and
 *  the blog together are refused by the caller before this is asked. */
function publishToOf(list: boolean, feed: boolean, blog: boolean): PublishTo | null {
  if (feed) return list ? 'both' : 'feed';
  if (blog) return list ? 'list_blog' : 'blog';
  if (list) return 'list';
  return null;
}

const includesList = (p: PublishTo): boolean => p === 'list' || p === 'both' || p === 'list_blog';
const includesFeed = (p: PublishTo): boolean => p === 'feed' || p === 'both';
const includesBlog = (p: PublishTo): boolean => p === 'blog' || p === 'list_blog';

/** The places an approval email names, completing "was approved". */
const APPROVED_PLACES_PHRASE: Record<PublishTo, string> = {
  list: ' and sent to the announcements list',
  feed: ' and published in the footbag.org news feed',
  both: ', sent to the announcements list and published in the footbag.org news feed',
  blog: ' and published on the footbag.org blog',
  list_blog: ', sent to the announcements list and published on the footbag.org blog',
};

/**
 * The sanctioned events a member organizes that have ended, by the date where
 * each is, and still owe their summary.
 */
function summaryEventChoices(memberId: string): Array<{ id: string; title: string; end_date: string }> {
  const now = new Date();
  // Read a day wide of UTC, since it is already tomorrow at some events.
  const rows = memberAnnouncements.listSummaryEventChoices.all(
    memberId, addDaysIso(dateInZone(now, null), 1),
  ) as Array<{ id: string; title: string; end_date: string; time_zone: string | null }>;
  return rows.filter((e) => e.end_date < dateInZone(now, e.time_zone));
}

export type SubmitAnnouncementResult =
  /** The announcement is held for review and its review item raised. */
  | { status: 'submitted' }
  /** A blog-only announcement went up as it was submitted, and its
   *  after-publication review item was raised. */
  | { status: 'published'; newsItemId: string }
  /** A blog-only announcement over the daily limit, held for review instead. */
  | { status: 'held'; reason: 'daily_limit' }
  /** The member's change to the announcement already waiting for review. */
  | { status: 'saved' }
  /** This form was already submitted; the first submit's outcome stands. */
  | { status: 'own_repeat'; outcome: 'submitted' | 'published' | 'saved' | 'held_daily_limit' };

export type UpdateOwnPostResult =
  | { status: 'updated' }
  /** Nothing differed from the post as stored, so nothing was written. */
  | { status: 'unchanged' };

export type WithdrawAnnouncementResult =
  | { status: 'withdrawn' }
  /** Nothing of theirs was waiting for review. */
  | { status: 'already_held' };

/** What the payload of a post's review item records happened to it. */
interface MemberPostReviewPayload {
  published: boolean;
  edited: boolean;
}

/**
 * Raises the after-publication review of one post, or adds to the open one:
 * a post has one open review however often it changes, so the item that is
 * already waiting records the change rather than a second item being raised.
 * Runs inside the caller's transaction.
 */
function raiseMemberPostReview(
  newsItemId: string,
  happened: 'published' | 'edited',
  actorId: string,
  nowIso: string,
): string {
  const open = workQueue.findOpenByEntity.get(MEMBER_POST_REVIEW_TASK_TYPE, 'news_item', newsItemId) as
    | { id: string }
    | undefined;
  if (open) {
    const row = workQueue.findById.get(open.id) as { reason_text: string | null } | undefined;
    const payload = { ...parseMemberPostReviewPayload(row?.reason_text ?? null), [happened]: true };
    workQueue.updateOpenPayload.run(JSON.stringify(payload), nowIso, actorId, open.id);
    return open.id;
  }
  const payload: MemberPostReviewPayload = { published: happened === 'published', edited: happened === 'edited' };
  return workQueueService.enqueue({
    actorId,
    taskType: MEMBER_POST_REVIEW_TASK_TYPE,
    entityType: 'news_item',
    entityId: newsItemId,
    reasonText: JSON.stringify(payload),
    detailText: null,
  }).id;
}

/** The review payload as stored, or neither flag where it cannot be read. */
export function parseMemberPostReviewPayload(raw: string | null): MemberPostReviewPayload {
  try {
    const parsed = JSON.parse(raw ?? '') as Partial<MemberPostReviewPayload>;
    return { published: parsed.published === true, edited: parsed.edited === true };
  } catch {
    return { published: false, edited: false };
  }
}

/** `memberNotified`: whether the decision queued the member's email. */
export type AnnouncementDecisionResult =
  /** Published: the archive row when the list was among its places, the
   *  Community post when the feed was, the blog post when the blog was. */
  | { status: 'approved'; archiveId: string | null; newsItemId: string | null; memberNotified: boolean }
  | { status: 'returned'; memberNotified: boolean }
  /** This administrator's own decision, submitted again: what the first submit left. */
  | { status: 'own_repeat'; decision: 'approved' | 'returned'; memberNotified: boolean }
  /** Another decision already settled it. */
  | { status: 'item_closed'; decision: 'approved' | 'returned' };

interface AnnouncementRow {
  id: string;
  member_id: string;
  subject: string;
  body_text: string;
  status: 'pending' | 'approved' | 'returned';
  admin_comment: string | null;
  publish_to: PublishTo;
  version: number;
}

/**
 * The review item and the announcement it names. Anything else, or an item
 * that never was an announcement review, is not found: no action of this type
 * applies to it.
 */
function loadAnnouncementReview(queueItemId: string): {
  item: { id: string };
  announcement: AnnouncementRow;
} {
  const item = workQueue.findById.get(queueItemId) as
    | { id: string; task_type: string; entity_type: string; entity_id: string }
    | undefined;
  if (!item || item.task_type !== ANNOUNCEMENT_REVIEW_TASK_TYPE) {
    throw new NotFoundError('That queue item is no longer open.');
  }
  const announcement = memberAnnouncements.findById.get(item.entity_id) as AnnouncementRow | undefined;
  if (!announcement) throw new NotFoundError('That queue item is no longer open.');
  return { item, announcement };
}

/**
 * What a decision on an announcement no longer pending reports. The
 * administrator's own standing act, submitted again with the same fields, is
 * their first success; anything else already settled it.
 */
function settledDecision(
  announcement: AnnouncementRow,
  adminMemberId: string,
  actionType: 'announce.approved' | 'announce.returned',
  comment?: string,
): AnnouncementDecisionResult | null {
  if (announcement.status === 'pending') return null;
  const decision = announcement.status;
  const other = actionType === 'announce.approved' ? 'announce.returned' : 'announce.approved';
  const own = findStandingOwnAct(adminMemberId, actionType, other, 'member_announcement', announcement.id);
  const sameFields = comment === undefined || comment === announcement.admin_comment;
  if (own && sameFields) {
    const template = actionType === 'announce.approved' ? 'announce_approved' : 'announce_returned';
    return { status: 'own_repeat', decision, memberNotified: actNoticeQueued(template, own.id) };
  }
  return { status: 'item_closed', decision };
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/** A submitted compose form, checked and trimmed. */
interface ValidCompose {
  subject: string;
  bodyText: string;
  sendToken: string;
}

function validateCompose(input: ComposeInput): ValidCompose {
  // Cleaned before every check and before the send fingerprint, so a resubmitted
  // form whose text cleans to the same words is recognised as the same send.
  const cleanSubject = sanitizeUserText(input.subject ?? '', 'single_line');
  // Sent as plain text, so a word in angle brackets is the writer's own and stays.
  const cleanBody = sanitizeUserText(input.bodyText ?? '', 'markdown');
  const subject = cleanSubject.status === 'ok' ? cleanSubject.text : '';
  const bodyText = cleanBody.status === 'ok' ? cleanBody.text : '';
  const sendToken = (input.sendToken ?? '').trim();

  const errors: Record<string, string> = {};
  if (cleanSubject.status === 'invalid_encoding') errors.subject = INVALID_TEXT_ENCODING_MESSAGE;
  else if (!subject) errors.subject = 'Subject: required.';
  else if (subject.length > SUBJECT_MAX) errors.subject = `Subject: at most ${SUBJECT_MAX} characters.`;
  if (cleanBody.status === 'invalid_encoding') errors.bodyText = INVALID_TEXT_ENCODING_MESSAGE;
  else if (!bodyText) errors.bodyText = 'Message: required.';
  else if (bodyText.length > BODY_MAX) errors.bodyText = `Message: at most ${BODY_MAX} characters.`;
  if (!sendToken) {
    // Without it the send has no idempotency key, and a re-submitted form
    // would mail the whole list a second time.
    errors.bodyText = 'This form has expired. Open the compose page again and resend.';
  }
  if (Object.keys(errors).length) {
    throw new ValidationError('Some fields need attention.', { fieldErrors: errors });
  }
  return { subject, bodyText, sendToken };
}

/** A submitted announcement form: the compose fields, the agreement tick, the
 *  places and the event it is a summary of. */
export type AnnouncementInput = ComposeInput & {
  agree?: string; summaryEventId?: string; publishList?: string; publishFeed?: string;
  publishBlog?: string;
};

/**
 * The one check of an announcement form, for its preview and its submit, so
 * the two refuse the same things. Only a submit requires the agreement tick.
 */
function validateAnnouncement(
  input: AnnouncementInput,
  memberId: string,
  opts: { requireAgreement: boolean },
): { compose: ValidCompose; places: PublishTo; summaryEventId: string | null } {
  let compose: ValidCompose | null = null;
  let fieldErrors: Record<string, string> = {};
  try {
    compose = validateCompose(input);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    fieldErrors = { ...(err.fieldErrors ?? {}) };
  }
  if (opts.requireAgreement && input.agree !== '1') fieldErrors.agree = AGREE_REQUIRED;
  const wantsFeed = input.publishFeed === '1';
  const wantsBlog = input.publishBlog === '1';
  // A post has one home: the news feed or the blog, never both.
  const publishTo = wantsFeed && wantsBlog
    ? null
    : publishToOf(input.publishList === '1', wantsFeed, wantsBlog);
  if (wantsFeed && wantsBlog) fieldErrors.publishTo = FEED_AND_BLOG;
  else if (!publishTo) fieldErrors.publishTo = PLACES_REQUIRED;
  // The post takes the subject as its title, so it must fit one, and its
  // address is made from it. Refused here, while the member can change it,
  // rather than at an administrator's approval.
  if (compose && publishTo && (includesFeed(publishTo) || includesBlog(publishTo)) && !fieldErrors.subject) {
    const addressRefusal = titleAddressRefusal(compose.subject);
    if ([...compose.subject].length > NEWS_TITLE_MAX_LENGTH) fieldErrors.subject = FEED_SUBJECT_TOO_LONG;
    else if (addressRefusal !== null) fieldErrors.subject = addressRefusal;
  }
  // Marked as an event's after-event summary only for an event this member
  // organizes that still owes one, and only when it goes to the list, since
  // the obligation is a summary sent to the list.
  const summaryEventId = input.summaryEventId ? input.summaryEventId : null;
  if (summaryEventId && !summaryEventChoices(memberId).some((e) => e.id === summaryEventId)) {
    fieldErrors.summaryEventId = SUMMARY_EVENT_UNAVAILABLE;
  } else if (summaryEventId && publishTo && !includesList(publishTo)) {
    fieldErrors.summaryEventId = SUMMARY_NEEDS_LIST;
  }
  if (!compose || !publishTo || Object.keys(fieldErrors).length) {
    throw new ValidationError('Some fields need attention.', { fieldErrors });
  }
  return { compose, places: publishTo, summaryEventId };
}

/**
 * What a send under this form's token already did: nothing, the same send
 * (this sender, this subject, this body), or a different one. The outbox rows
 * are keyed by token and by a fingerprint of the three, because a row's body
 * is cleared once it is delivered and cannot be compared afterwards.
 */
function priorSendUnder(compose: ValidCompose, actorMemberId: string): 'none' | 'same' | 'changed' {
  const key = sendKey(compose, actorMemberId);
  const tokenKey = `broadcast:${compose.sendToken}`;
  if (outbox.findAnyInKeyRange.get(`${key}:`, `${key};`)) return 'same';
  if (outbox.findAnyInKeyRange.get(`${tokenKey}:`, `${tokenKey};`)) return 'changed';
  return 'none';
}

/** The idempotency key a send under this form carries; the enqueue path adds
 *  the recipient. */
function sendKey(compose: ValidCompose, actorMemberId: string): string {
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([actorMemberId, compose.subject, compose.bodyText]))
    .digest('hex')
    .slice(0, 16);
  return `broadcast:${compose.sendToken}:${fingerprint}`;
}

export interface ComposeInput {
  subject?: string;
  bodyText?: string;
  /** Minted with the form; the same token twice is the same send. */
  sendToken?: string;
}

/** Which of the check page's boxes are ticked. */
export type SendChecks = Record<(typeof SEND_CHECKS)[number]['name'], boolean>;

/** The page an administrator reads and confirms before a list email goes out. */
export interface SendCheckContent {
  caution: string;
  listName: string;
  /** Everyone the send would reach, from the query the send itself uses. */
  recipientCount: number;
  fromIdentityDisplay: string;
  /** The email as recipients receive it, prefix and standing footer included. */
  subjectAsSent: string;
  messageAsSent: string;
  /** The typed text, carried by both of the page's forms. */
  subject: string;
  bodyText: string;
  sendToken: string;
  sendAction: string;
  editAction: string;
  checks: Array<{ name: string; label: string; isChecked: boolean }>;
  errorList: string[];
}

export type SendOutcome =
  /** The send was enqueued and the archive row written. */
  | { status: 'sent'; archiveId: string; recipients: number; enqueued: number; suppressed: number }
  /** This form was already submitted; every recipient row already existed. */
  | { status: 'noop'; reason: 'already_sent' }
  /** The list resolved to nobody, so there was nothing to send or to record. */
  | { status: 'noop'; reason: 'no_recipients' };

interface ArchiveRowWithNames extends EmailArchiveRow {
  mailing_list_name: string | null;
  sender_name: string | null;
  event_title: string | null;
}

export interface ComposeContent {
  slug: string;
  listName: string;
  formAction: string;
  backHref: string;
  sendToken: string;
  subject: string;
  bodyText: string;
  subjectPrefixDisplay: string;
  hasSubjectPrefix: boolean;
  fromIdentityDisplay: string;
  recipientCount: number;
  hasRecipients: boolean;
  subjectMax: number;
  bodyMax: number;
  notice: string;
  noticeTone?: OutcomeTone;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
}

/**
 * What each send outcome says on the compose page it returns to, and the tone
 * it takes. One field cannot carry all three: a send that went out and a send
 * that reached nobody would read identically, and the sender could not tell the
 * message left from the message that did not.
 */
const COMPOSE_NOTICES: Record<string, [OutcomeTone, string]> = {
  sent:          ['ok',   'Queued. It goes out in paced batches over the next little while.'],
  already_sent:  ['ok',   'Queued. It goes out in paced batches over the next little while.'],
  no_recipients: ['no',   'Nothing was sent: nobody on this list has a deliverable address right now.'],
  // The member's announcement form: nothing is sent yet, so it says what
  // happens next instead.
  submitted:     ['ok',   'Submitted for review. You will get an email when it is published, or if an administrator sends it back with a note.'],
  saved:         ['ok',   'Saved. Your announcement is still waiting for review.'],
  held_daily_limit: ['info', 'You have already published today, so this one waits for an administrator. You will get an email when it is published.'],
};

/** What each outcome on the member's own posts says on their posts list. */
const MEMBER_POST_NOTICES: Record<string, [OutcomeTone, string]> = {
  published:      ['ok',   'Published on the blog. An administrator reads every new post after it goes up.'],
  saved:          ['ok',   'Saved. Your changes are live.'],
  withdrawn:      ['ok',   'Withdrawn. Nothing was published. Your text is kept on the announcement form.'],
  nothing_pending: ['info', 'There is no announcement waiting for review.'],
};

/** The member's announcement form: the compose form plus the agreement box and
 *  where their last announcement stands. */
export interface AnnounceContent extends ComposeContent {
  agreeChecked: boolean;
  /** The places, ticked as submitted or as the sent-back one chose. */
  publishListChecked: boolean;
  publishFeedChecked: boolean;
  publishBlogChecked: boolean;
  /** Said while one of theirs awaits review. */
  pendingNotice: string | null;
  /** True while the form holds the announcement waiting for review, which a
   *  submit changes rather than adding a second. */
  isEditingPending: boolean;
  submitLabel: string;
  /** Where the withdraw form posts, while one is waiting; null otherwise. */
  withdrawAction: string | null;
  /** The administrator's note on the one sent back, while it is the latest. */
  returnedNotice: string | null;
  /** How many subscribers receive these, in the singular for one. */
  recipientLine: string;
  /** The sanctioned events whose after-event summary this can be, for one of
   *  their organizers; empty for everyone else, and the choice is not shown. */
  summaryEventOptions: Array<{ value: string; label: string; selected: boolean }>;
  hasSummaryEventOptions: boolean;
  /** One card per chosen place after a preview; empty otherwise. */
  previewCards: AnnouncementPreviewCard[];
  hasPreview: boolean;
}

/** One chosen place as a preview shows it: the email's subject and plain text,
 *  or the post's title and its rendered body. */
export interface AnnouncementPreviewCard {
  place: 'list' | 'feed' | 'blog';
  title: string;
  isEmail: boolean;
  subject: string;
  /** The email's text; empty on a post's card. */
  bodyText: string;
  /** The post's rendered Markdown; empty on the email's card. */
  bodyHtml: string;
}

/** One row of the member's own posts: the announcement waiting for review, or
 *  a published or hidden post. */
export interface MemberPostRowViewModel {
  title: string;
  /** Where a post appears; null for the announcement still waiting. */
  whereLabel: string | null;
  publishedText: string | null;
  statusLabel: string;
  /** The post's public page, while it shows. */
  viewHref: string | null;
  /** Where the member changes it, while they may. */
  editHref: string | null;
  /** Where the waiting announcement's withdraw form posts. */
  withdrawAction: string | null;
}

export interface MemberPostsContent {
  rows: MemberPostRowViewModel[];
  hasRows: boolean;
  /** Said to a member who has posts but no longer holds the tier to edit them. */
  tierNotice: string | null;
  notice: string;
  noticeTone?: OutcomeTone;
}

export interface MemberPostEditContent {
  formAction: string;
  title: string;
  body: string;
  titleMax: number;
  bodyMax: number;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
}

export interface BroadcastRowViewModel {
  id: string;
  subject: string;
  senderLabel: string;
  audienceLabel: string;
  recipientCount: number;
  sentAtDisplay: string;
  detailHref: string;
}

export interface BroadcastIndexContent {
  rows: BroadcastRowViewModel[];
  hasRows: boolean;
  resultSummary: string;
  prevPageHref: string | null;
  nextPageHref: string | null;
}

export interface BroadcastDetailContent {
  id: string;
  subject: string;
  bodyText: string;
  senderLabel: string;
  audienceLabel: string;
  fromIdentityDisplay: string;
  recipientCount: number;
  sentAtDisplay: string;
  /** Each a figure, or a line saying the figures are no longer kept. */
  copiesSentDisplay: string;
  copiesBouncedDisplay: string;
  copiesHeldBackDisplay: string;
  backHref: string;
}

/** Stored timestamps are UTC; naming the zone stops a reader taking it as local. */
function tsDisplay(iso: string): string {
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

function audienceLabelOf(row: ArchiveRowWithNames): string {
  if (row.archive_type === 'mailing_list') {
    return row.mailing_list_name ?? row.mailing_list_id ?? 'A mailing list';
  }
  if (row.archive_type === 'event_participants') return `Participants of ${row.event_title}`;
  return 'Community announcements';
}

/** Whose message it was; erasing a member's account clears the link to them. */
function senderLabelOf(row: ArchiveRowWithNames): string {
  return row.sender_name ?? 'No longer on record';
}

/**
 * How delivery went for one send, counted from its per-recipient copies, or
 * null where they cannot be counted: the send recorded no key to find them by,
 * or it is older than the window those copies are kept for, past which a count
 * would report the deleted ones as never sent.
 */
function deliveryCountsOf(row: ArchiveRowWithNames): { sent: number; bounced: number; held_back: number } | null {
  if (!row.send_key) return null;
  const keptDays = readIntConfig('outbox_retention_days', 90);
  if (Date.parse(row.sent_at) < Date.now() - keptDays * DAY_IN_MINUTES * 60_000) return null;
  return outbox.countDeliveryInKeyRange.get(
    WITHHELD_AT_SEND_PREFIX, `${row.send_key}:`, `${row.send_key};`,
  ) as { sent: number; bounced: number; held_back: number };
}

/** The subject and body a list's recipients receive: the one source for the
 *  send, its archive row, the check page and the preview, so none can differ
 *  from another. A
 *  list its members cannot manage is not in Email Preferences, so a message to
 *  it does not point there. */
function emailAsSent(list: MailingListRow, compose: ValidCompose): { subject: string; bodyText: string } {
  const footer = list.is_member_manageable === 1
    ? `\n\n--\nYou received this because you subscribe to ${list.name}. To change which emails you receive, log in to footbag.org and open Email Preferences from your profile.`
    : '';
  return { subject: applyListPrefix(list.subject_prefix, compose.subject), bodyText: `${compose.bodyText}${footer}` };
}

/**
 * The list a send names, refusing the two states that cannot receive one. An
 * archived list is closed to new sends by the archive contract. A group-backed
 * list resolves through the group's roster, which arrives with the groups
 * build; refusing it here is what keeps the failure a plain message to the
 * administrator instead of an unhandled one from deep in the resolver.
 */
function sendableList(slug: string): MailingListRow {
  const list = mailingLists.getBySlug.get(slug) as MailingListRow | undefined;
  if (!list) throw new NotFoundError(`No mailing list "${slug}"`);
  if (list.status === 'archived') {
    throw new ValidationError('This list is archived and accepts no further sends.');
  }
  if (list.recipient_source === 'group') {
    throw new ValidationError(
      'This list takes its recipients from a group roster, which the groups feature supplies. Sending to a group is not available yet.',
    );
  }
  return list;
}

/**
 * The send itself, run inside a transaction the caller holds, so a caller with
 * writes of its own (an approval closing its review in the same step) keeps the
 * send, the archive row and the audit row in one commit with them.
 */
function sendToListInTx(
  list: MailingListRow,
  compose: ValidCompose,
  actorMemberId: string,
  opts: {
    archiveType?: 'mailing_list' | 'announce';
    actorType?: 'admin' | 'member';
    /** Whose words go out, where that is not the actor: an administrator
     *  approving a member's announcement sends it under the member's name, so
     *  the archive names the member as sender while the audit row names the
     *  administrator who acted. */
    senderMemberId?: string;
    /** The name recipients see beside the list's address, for a member's words. */
    senderName?: string;
  },
): SendOutcome {
  const { subject: sentSubject, bodyText } = emailAsSent(list, compose);
  const senderMemberId = opts.senderMemberId ?? actorMemberId;
  const archiveId = `bcast_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const now = new Date().toISOString();

  // Checked inside the transaction, so two overlapping submits of one form
  // cannot both pass it: the same send under this form reports it was sent,
  // and a changed one is refused rather than reported sent.
  const prior = priorSendUnder(compose, senderMemberId);
  if (prior === 'same') return { status: 'noop', reason: 'already_sent' };
  if (prior === 'changed') throw new ValidationError(ALREADY_SENT_CHANGED);

  const key = sendKey(compose, senderMemberId);
  const enqueued = getCommunicationService().enqueue({
    audience: { kind: 'list', slug: list.slug },
    subject: sentSubject,
    bodyText,
    idempotencyKey: key,
    fromIdentity: list.from_identity ?? undefined,
    senderName: opts.senderName,
  });

  if (enqueued.recipients === 0) return { status: 'noop', reason: 'no_recipients' };
  // Every row already existed, so this is the same form submitted again. The
  // send it made is already archived; a second row would double-count one
  // message in the record.
  if (enqueued.enqueued === 0 && enqueued.duplicates > 0) {
    return { status: 'noop', reason: 'already_sent' };
  }

  emailArchives.insertArchive.run(
    archiveId, now, actorMemberId, now, actorMemberId,
    opts.archiveType ?? 'mailing_list', list.slug, null,
    senderMemberId, list.from_identity, sentSubject, bodyText, now, enqueued.enqueued, key,
  );

  appendAuditEntry({
    actionType: 'mailing_list.broadcast_sent',
    actorType: opts.actorType ?? 'admin',
    actorMemberId,
    entityType: 'mailing_list',
    entityId: list.slug,
    // The subject and body live on the archive row this names; the audit log
    // keeps no typed text, which a member announcement would carry.
    metadata: {
      archiveId,
      recipients: enqueued.recipients,
      enqueued: enqueued.enqueued,
      suppressed: enqueued.suppressed,
    },
  });

  return {
    status: 'sent',
    archiveId,
    recipients: enqueued.recipients,
    enqueued: enqueued.enqueued,
    suppressed: enqueued.suppressed,
  };
}

export const broadcastService = {
  /**
   * The compose form for one list, or null when no list holds that slug. The
   * form carries a fresh send token, which becomes the send's idempotency key,
   * so submitting the same rendered page twice sends once.
   */
  getComposePage(
    slug: string,
    opts: {
      submitted?: ComposeInput;
      fieldErrors?: Record<string, string>;
      notice?: string;
    } = {},
  ): PageViewModel<ComposeContent> | null {
    const list = mailingLists.getBySlug.get(slug) as MailingListRow | undefined;
    if (!list) return null;

    const summary = mailingLists.getWithCounts.get(slug) as { subscribed_count: number } | undefined;
    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);
    const submitted = opts.submitted;
    const outcome = opts.notice ? COMPOSE_NOTICES[opts.notice] : undefined;

    return {
      seo: { title: 'Mailing Lists', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_mailing_list_compose', title: 'Compose a Message',
        instructions: {
          what: 'Sends one plain-text email to everyone subscribed to this list.',
          how: 'Write the subject and message, then check the email on the next page and send it from there.',
          headsUp: [
            'Nothing is sent from this page. Once you send from the next page, it cannot be undone.',
            'The list\'s subject prefix is added to your subject.',
            'Anyone who has unsubscribed, bounced or is otherwise undeliverable is left out.',
            'The send is recorded in the broadcast archive and the audit log.',
          ],
        },
      },
      content: {
        slug: list.slug,
        listName: list.name,
        formAction: `/admin/mailing-lists/${list.slug}/compose`,
        backHref: `/admin/mailing-lists/${list.slug}`,
        // A resubmitted form keeps its token, so the retry collapses onto the
        // send it already made; a freshly opened form gets a new one.
        sendToken: submitted?.sendToken || randomUUID(),
        subject: submitted?.subject ?? '',
        bodyText: submitted?.bodyText ?? '',
        subjectPrefixDisplay: list.subject_prefix,
        hasSubjectPrefix: list.subject_prefix.length > 0,
        fromIdentityDisplay: list.from_identity ?? 'The platform default sender',
        recipientCount: summary?.subscribed_count ?? 0,
        hasRecipients: (summary?.subscribed_count ?? 0) > 0,
        subjectMax: SUBJECT_MAX,
        bodyMax: BODY_MAX,
        notice: outcome ? outcome[1] : '',
        ...(outcome ? { noticeTone: outcome[0] } : {}),
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  /**
   * The page between composing and sending: the email exactly as the send would
   * make it, how many people it reaches, and the boxes to tick. Writes nothing.
   * Refuses what the send would refuse, and a list with nobody to receive it,
   * so an administrator never proofreads an email that cannot go out.
   *
   * The form carries the text as typed, not as shown: cleaning is not stable
   * when repeated, so posting cleaned text would send other words than these.
   */
  getSendCheckPage(
    slug: string,
    input: ComposeInput,
    actorMemberId: string,
    opts: { checks?: SendChecks; errorList?: string[] } = {},
  ): PageViewModel<SendCheckContent> {
    const list = sendableList(slug);
    const compose = validateCompose(input);
    if (priorSendUnder(compose, actorMemberId) === 'changed') {
      throw new ValidationError(FORM_ALREADY_USED, { fieldErrors: { sendToken: FORM_ALREADY_USED } });
    }
    const recipientCount = mailingListSubscriptions.listActiveSubscribersBySlug.all(slug).length;
    if (recipientCount === 0) throw new ValidationError(COMPOSE_NOTICES.no_recipients![1]);
    const email = emailAsSent(list, compose);
    const composeHref = `/admin/mailing-lists/${list.slug}/compose`;
    return {
      seo: { title: 'Mailing Lists', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_mailing_list_send_check', title: 'Check Before Sending',
        instructions: {
          what: 'Shows the email exactly as members will receive it. Opening this page sends nothing.',
          how: 'Read the whole email, tick each box once you have checked it, then send.',
        },
      },
      content: {
        caution: 'This emails everyone on the list. Once sent, it cannot be stopped or taken back.',
        listName: list.name,
        recipientCount,
        fromIdentityDisplay: list.from_identity ?? 'The platform default sender',
        subjectAsSent: email.subject,
        messageAsSent: email.bodyText,
        subject: input.subject ?? '',
        bodyText: input.bodyText ?? '',
        sendToken: compose.sendToken,
        sendAction: `${composeHref}/send`,
        editAction: `${composeHref}/edit`,
        checks: SEND_CHECKS.map((c) => ({ ...c, isChecked: opts.checks?.[c.name] === true })),
        errorList: opts.errorList ?? [],
      },
    };
  },

  /**
   * Sends a composed message to one list and records it, once every box on the
   * check page is ticked; a missing tick is refused under the field `checks`.
   * The enqueue path resolves the audience and applies every delivery rule;
   * this method decides only what was written and that it was written down.
   */
  sendToList(
    slug: string,
    input: ComposeInput & { checks: SendChecks },
    actorMemberId: string,
    opts: {
      archiveType?: 'mailing_list' | 'announce';
      /** Who is sending, recorded as it happened: an administrator mailing a
       *  list, or a member announcing to the community. */
      actorType?: 'admin' | 'member';
    } = {},
  ): SendOutcome {
    const list = sendableList(slug);
    const compose = validateCompose(input);
    if (!SEND_CHECKS.every((c) => input.checks[c.name])) {
      throw new ValidationError(CHECKS_REQUIRED, { fieldErrors: { checks: CHECKS_REQUIRED } });
    }
    let outcome: SendOutcome = { status: 'noop', reason: 'no_recipients' };
    // The enqueue writes outbox rows in this same database, so it belongs
    // inside the transaction: a send that lands with no archive row is a
    // message the platform cannot account for afterwards.
    transaction(() => {
      outcome = sendToListInTx(list, compose, actorMemberId, opts);
    });
    return outcome;
  },

  /**
   * The form an organizer-tier member writes a community announcement on. The
   * same shape the administrator's compose form takes, pointed at the announce
   * list and at the member's own action, plus where the member's last
   * announcement stands: one awaiting review is said so, and one sent back
   * opens in the form with its text and the administrator's note.
   */
  getAnnouncePage(
    memberKey: string,
    memberId: string,
    opts: {
      submitted?: ComposeInput;
      agreeChecked?: boolean;
      summaryEventId?: string;
      /** The places as submitted, on a re-rendered refusal. */
      publishList?: boolean;
      publishFeed?: boolean;
      publishBlog?: boolean;
      /**
       * The place a link asked for (`list` or `blog`), ticked on a fresh form
       * only. Any other value is ignored.
       */
      presetPlace?: string;
      fieldErrors?: Record<string, string>;
      notice?: string;
      /** What `previewAnnouncement` returned for the submitted text. */
      previewCards?: AnnouncementPreviewCard[];
    } = {},
  ): PageViewModel<AnnounceContent> | null {
    const previewCards = opts.previewCards ?? [];
    const summaryChoices = summaryEventChoices(memberId);
    const latest = memberAnnouncements.findLatestForMember.get(memberId) as
      | {
        subject: string; body_text: string; status: string; admin_comment: string | null;
        publish_to: PublishTo; summary_event_id: string | null;
      }
      | undefined;
    const isReturned = latest?.status === 'returned';
    const pending = memberAnnouncements.findPendingForMemberFull.get(memberId) as
      | { subject: string; body_text: string; publish_to: PublishTo; summary_event_id: string | null }
      | undefined;
    // A refusal keeps what was ticked; a sent-back or waiting announcement
    // reopens with its places; a fresh form ticks the place the link that
    // opened it asked for, and otherwise asks, with none ticked.
    const returnedPlaces = !opts.submitted
      ? (pending ? pending.publish_to : isReturned && latest ? latest.publish_to : null)
      : null;
    const preset = !opts.submitted && !returnedPlaces ? opts.presetPlace : undefined;
    const publishListChecked = opts.publishList ?? (returnedPlaces ? includesList(returnedPlaces) : preset === 'list');
    const publishFeedChecked = opts.publishFeed ?? (returnedPlaces ? includesFeed(returnedPlaces) : false);
    const publishBlogChecked = opts.publishBlog ?? (returnedPlaces ? includesBlog(returnedPlaces) : preset === 'blog');
    // A waiting or sent-back announcement fills a fresh form; a re-rendered
    // refusal keeps what was just typed instead.
    const submitted = opts.submitted
      ?? (pending
        ? { subject: pending.subject, bodyText: pending.body_text }
        : isReturned && latest ? { subject: latest.subject, bodyText: latest.body_text } : undefined);
    // The event follows the row that fills the form, so a summary resubmitted
    // as it stands still meets its event's obligation. An event no longer
    // among the choices matches no option, which leaves "no event" chosen.
    const reopened = pending ?? (isReturned ? latest : undefined);
    const summaryEventId = opts.submitted ? opts.summaryEventId : reopened?.summary_event_id;
    const vm = this.getComposePage(ANNOUNCE_LIST_SLUG, { ...opts, submitted });
    if (!vm) return null;
    const n = vm.content.recipientCount;
    const comment = latest?.admin_comment ?? '';
    // The note is quoted as the administrator wrote it; a note ending in its own
    // full stop or mark takes no second one after the closing quote.
    const afterQuote = /[.!?]$/.test(comment) ? '' : '.';
    return {
      ...vm,
      seo: { ...vm.seo, title: 'Community Announcement' },
      page: {
        ...vm.page,
        title: 'Send a Community Announcement',
        intro: `Share news with the footbag community: an event you are running, a project, news worth the community's attention. Send it by email to the members who subscribed to community announcements, publish it in the news feed as a Community post or on the blog as your own post, or both. Emails go out from ${vm.content.fromIdentityDisplay}. A post only on the blog goes up as soon as you submit it, and an administrator reads it afterwards. An email or a news feed post waits for an administrator to approve it first.`,
      },
      navigation: { contextLinks: [{ label: 'Back to My Profile', href: `/members/${memberKey}` }] },
      content: {
        ...vm.content,
        formAction: `/members/${memberKey}/announce`,
        backHref: `/members/${memberKey}`,
        agreeChecked: opts.agreeChecked ?? false,
        publishListChecked,
        publishFeedChecked,
        publishBlogChecked,
        pendingNotice: pending ? PENDING_EDITABLE : null,
        isEditingPending: Boolean(pending),
        submitLabel: pending ? 'Save Changes' : 'Submit',
        withdrawAction: pending ? `/members/${memberKey}/announce/withdraw` : null,
        returnedNotice: !pending && isReturned && comment
          ? `An administrator sent your last announcement back with this note: "${comment}"${afterQuote} Your text is below to change and submit again.`
          : null,
        recipientLine: n === 1
          ? '1 member currently receives these.'
          : `${n} members currently receive these.`,
        summaryEventOptions: summaryChoices.map((e) => ({
          value: e.id,
          label: `${e.title} (ended ${e.end_date})`,
          selected: e.id === summaryEventId,
        })),
        hasSummaryEventOptions: summaryChoices.length > 0,
        previewCards,
        hasPreview: previewCards.length > 0,
      },
    };
  },

  /**
   * What each place the member ticked would show, from the cleaned text a
   * submit would store. Refuses what a submit would refuse, except that the
   * agreement tick is asked for only when the announcement is submitted.
   * Writes nothing.
   */
  previewAnnouncement(input: AnnouncementInput, memberId: string): AnnouncementPreviewCard[] {
    const { compose, places } = validateAnnouncement(input, memberId, { requireAgreement: false });
    const cards: AnnouncementPreviewCard[] = [];
    if (includesList(places)) {
      const list = mailingLists.getBySlug.get(ANNOUNCE_LIST_SLUG) as MailingListRow | undefined;
      if (!list) throw new NotFoundError(`No mailing list "${ANNOUNCE_LIST_SLUG}"`);
      cards.push({ place: 'list', title: 'By Email', isEmail: true, ...emailAsSent(list, compose), bodyHtml: '' });
    }
    if (includesFeed(places) || includesBlog(places)) {
      const isFeed = includesFeed(places);
      cards.push({
        place: isFeed ? 'feed' : 'blog',
        title: isFeed ? 'In the News Feed' : 'On the Blog',
        isEmail: false,
        subject: compose.subject,
        bodyText: '',
        bodyHtml: renderNewsMarkdown(compose.bodyText, { memberAuthored: true }),
      });
    }
    return cards;
  },

  /**
   * A member's community announcement. One only for the blog goes up now as
   * the member's blog post, and an administrator reads it afterwards; over the
   * member's daily allowance it waits instead. Anything for the announcements
   * list or the news feed is held: the submit writes the announcement and
   * raises its review item, and the send happens only when another
   * administrator approves it. A member already waiting on one changes that
   * one rather than starting a second, and it stays waiting. The same form
   * submitted twice finds the row its first submit wrote and reports that
   * outcome.
   */
  submitAnnouncement(input: AnnouncementInput, memberId: string): SubmitAnnouncementResult {
    const { compose: valid, places, summaryEventId } = validateAnnouncement(input, memberId, { requireAgreement: true });

    const perDay = readIntConfig('announce_send_rate_limit_per_day', 1);
    let result: SubmitAnnouncementResult = { status: 'submitted' };
    try {
      transaction(() => {
        const prior = memberAnnouncements.findBySubmitToken.get(valid.sendToken) as
          | {
            id: string; member_id: string; subject: string; body_text: string; status: string;
            summary_event_id: string | null; publish_to: PublishTo; version: number;
            news_item_id: string | null;
          }
          | undefined;
        const pending = memberAnnouncements.findPendingForMember.get(memberId) as { id: string } | undefined;
        if (prior) {
          if (prior.member_id === memberId && prior.subject === valid.subject
            && prior.body_text === valid.bodyText && prior.publish_to === places
            && prior.summary_event_id === summaryEventId) {
            // The first submit's outcome, read from the row it left: a post
            // that went up, a change saved to the one waiting, a blog post
            // waiting, which only the daily limit makes it do, or any other
            // new one waiting.
            const outcome = prior.status === 'approved' && prior.news_item_id && places === 'blog'
              ? 'published'
              : prior.status !== 'pending' ? 'submitted'
                : prior.version > 1 ? 'saved'
                  : places === 'blog' ? 'held_daily_limit' : 'submitted';
            result = { status: 'own_repeat', outcome };
            return;
          }
          // The token belongs to a submit this form can no longer stand for,
          // unless it is the waiting announcement's own form saved again with
          // more changes; a fresh form carries a fresh one.
          if (!pending || pending.id !== prior.id) {
            throw new ValidationError(FORM_EXPIRED, { fieldErrors: { bodyText: FORM_EXPIRED } });
          }
        }
        const now = new Date().toISOString();
        // The member's change to the one already waiting: it stays waiting,
        // whatever places it now names, and keeps its one review item.
        if (pending) {
          memberAnnouncements.updatePending.run(
            valid.subject, valid.bodyText, places, summaryEventId, valid.sendToken,
            now, memberId, pending.id, memberId,
          );
          result = { status: 'saved' };
          return;
        }
        // A post only on the blog goes up now, unless the member has already
        // published their day's allowance; then it waits like any other, so
        // an administrator can allow the extra one.
        if (places === 'blog') {
          const since = new Date(Date.parse(now) - DAY_IN_MINUTES * 60_000).toISOString();
          const publishedToday = (memberAnnouncements.countApprovedSince.get(memberId, since) as { n: number }).n;
          if (publishedToday < perDay) {
            const post = newsService.validateAuthoredInput({ title: valid.subject, body: valid.bodyText }, now);
            const newsItemId = `news_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
            newsItems.insertAuthored.run(
              newsItemId, now, memberId, now, memberId,
              post.publishedAt, 'blog_post', post.title, post.body, null, null, memberId,
              newItemAddress({
                newsType: 'blog_post', publishedAt: post.publishedAt, name: post.title, authorMemberId: memberId,
              }),
            );
            const annId = `mann_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
            memberAnnouncements.insertPublished.run(
              annId, now, memberId, now, memberId,
              memberId, valid.sendToken, valid.subject, valid.bodyText, now, newsItemId,
            );
            const queueItemId = raiseMemberPostReview(newsItemId, 'published', memberId, now);
            appendAuditEntry({
              actionType: 'announce.published',
              actorType: 'member',
              actorMemberId: memberId,
              entityType: 'member_announcement',
              entityId: annId,
              // The words are on the post and the announcement row; the
              // ledger keeps none.
              metadata: { publishTo: places, newsItemId, work_queue_item_id: queueItemId },
            });
            result = { status: 'published', newsItemId };
            return;
          }
          result = { status: 'held', reason: 'daily_limit' };
        }
        const id = `mann_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        memberAnnouncements.insert.run(
          id, now, memberId, now, memberId,
          memberId, valid.sendToken, valid.subject, valid.bodyText, summaryEventId, places,
        );
        // The queue row names the announcement and carries none of its words,
        // which stay on the announcement row the item page reads.
        workQueueService.enqueue({
          actorId: memberId,
          taskType: ANNOUNCEMENT_REVIEW_TASK_TYPE,
          entityType: 'member_announcement',
          entityId: id,
          reasonText: null,
          detailText: null,
        });
      });
    } catch (err) {
      // Two overlapping submits: the second meets the one-pending index.
      if (isUniqueViolation(err)) throw new ConflictError(ONE_PENDING);
      throw err;
    }
    return result;
  },

  /**
   * The member withdraws the announcement waiting for review: nothing of it is
   * published, its review item closes, and its text stays for the form to
   * reopen. Withdrawing when nothing is waiting changes nothing and says so.
   * The queue row records the close; a pending state withdrawn writes no audit
   * row.
   */
  withdrawPendingAnnouncement(memberId: string): WithdrawAnnouncementResult {
    let result: WithdrawAnnouncementResult = { status: 'already_held' };
    transaction(() => {
      if (!memberAnnouncements.findPendingForMember.get(memberId)) return;
      const nowIso = new Date().toISOString();
      workQueue.closeOpenAnnouncementReviewsForMember.run(nowIso, WITHDRAWN_REASON, nowIso, memberId, memberId);
      memberAnnouncements.withdrawPendingForMember.run(nowIso, memberId, memberId);
      result = { status: 'withdrawn' };
    });
    return result;
  },

  /**
   * The member's own posts: the announcement waiting for review first, then
   * every blog post and Community post they wrote, newest first, hidden ones
   * included so the member sees what became of them. A row they may change
   * carries its edit link; a hidden post, or any row once the member no longer
   * holds Tier 2 or Tier 3, carries none. The waiting announcement can be
   * withdrawn either way.
   */
  getMemberPostsPage(
    memberKey: string,
    memberId: string,
    opts: { notice?: string } = {},
  ): PageViewModel<MemberPostsContent> {
    const canEdit = isTier2Plus(memberId);
    const pending = memberAnnouncements.findPendingForMemberFull.get(memberId) as
      | { subject: string; created_at: string }
      | undefined;
    const posts = newsItems.listMemberPostsForAuthor.all(memberId) as Array<{
      id: string; news_type: 'community_post' | 'blog_post'; title: string; published_at: string; is_public: 0 | 1;
      address_slug: string;
    }>;
    const rows: MemberPostRowViewModel[] = [];
    if (pending) {
      rows.push({
        title: pending.subject,
        whereLabel: null,
        publishedText: null,
        statusLabel: 'Waiting for review',
        viewHref: null,
        editHref: canEdit ? `/members/${memberKey}/announce` : null,
        withdrawAction: `/members/${memberKey}/announce/withdraw`,
      });
    }
    for (const p of posts) {
      const isBlog = p.news_type === 'blog_post';
      const isPublic = p.is_public === 1;
      rows.push({
        title: p.title,
        whereLabel: isBlog ? 'Blog' : 'News feed (Community post)',
        publishedText: newsDateText(p.published_at),
        statusLabel: isPublic ? 'Published' : 'Hidden by an administrator',
        viewHref: !isPublic ? null : isBlog ? blogPostHref(memberKey, p.address_slug) : newsItemHref(p.address_slug),
        editHref: isPublic && canEdit ? `/members/${memberKey}/posts/${p.id}/edit` : null,
        withdrawAction: null,
      });
    }
    const outcome = opts.notice ? MEMBER_POST_NOTICES[opts.notice] : undefined;
    return {
      seo: { title: 'My Posts', noindex: true },
      page: {
        sectionKey: 'members', pageKey: 'member_posts_list', title: 'My Posts',
        intro: 'Your blog posts, your Community posts in the news feed, and any announcement waiting for review. A change to a published post shows straight away, and an administrator reads it afterwards.',
      },
      navigation: { contextLinks: [{ label: 'Back to My Profile', href: `/members/${memberKey}` }] },
      content: {
        rows,
        hasRows: rows.length > 0,
        tierNotice: canEdit || rows.length === 0
          ? null
          : 'Editing your posts needs Tier 2 or Tier 3. You can still read them here.',
        notice: outcome ? outcome[1] : '',
        ...(outcome ? { noticeTone: outcome[0] } : {}),
      },
    };
  },

  /**
   * The form for changing one of the member's own published posts: its title
   * and its text. Null for a post that is not theirs, not a member post, gone,
   * or hidden by an administrator, which the controller answers as not found.
   */
  getMemberPostEditPage(
    memberKey: string,
    memberId: string,
    postId: string,
    opts: { submitted?: { title: string; body: string }; fieldErrors?: Record<string, string> } = {},
  ): PageViewModel<MemberPostEditContent> | null {
    const post = newsItems.getMemberPostForAuthor.get(postId, memberId) as
      | { id: string; title: string; body: string; is_public: 0 | 1 }
      | undefined;
    if (!post || post.is_public !== 1) return null;
    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);
    return {
      seo: { title: 'Edit Your Post', noindex: true },
      page: {
        sectionKey: 'members', pageKey: 'member_post_edit', title: 'Edit Your Post',
        intro: 'Change the title or the text. Your changes show as soon as you save, and an administrator reads the post again afterwards. The date and where it appears stay as they are.',
      },
      navigation: { contextLinks: [{ label: 'Back to My Posts', href: `/members/${memberKey}/posts` }] },
      content: {
        formAction: `/members/${memberKey}/posts/${post.id}/edit`,
        title: opts.submitted?.title ?? post.title,
        body: opts.submitted?.body ?? post.body,
        titleMax: NEWS_TITLE_MAX_LENGTH,
        bodyMax: BODY_MAX,
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  /**
   * The author changes the title and text of their own published post. The
   * change shows at once; its date, where it appears and whether it shows stay
   * as they were, and the post's after-publication review item is raised or
   * added to. The audit row names the fields changed, never their words. A
   * save that changes nothing writes nothing.
   */
  updateOwnPost(memberId: string, postId: string, input: { title?: string; body?: string }): UpdateOwnPostResult {
    if (!isTier2Plus(memberId)) throw new NotFoundError('Post not found.');
    const nowIso = new Date().toISOString();
    const valid = newsService.validateAuthoredInput({ title: input.title, body: input.body }, nowIso);
    if (valid.body.length > BODY_MAX) {
      throw new ValidationError('Some fields need attention.', { fieldErrors: { body: POST_BODY_TOO_LONG } });
    }
    let result: UpdateOwnPostResult = { status: 'unchanged' };
    transaction(() => {
      const post = newsItems.getMemberPostForAuthor.get(postId, memberId) as
        | { id: string; news_type: string; title: string; body: string; is_public: 0 | 1 }
        | undefined;
      if (!post || post.is_public !== 1) throw new NotFoundError('Post not found.');
      const fields = [
        ...(post.title !== valid.title ? ['title'] : []),
        ...(post.body !== valid.body ? ['body'] : []),
      ];
      if (fields.length === 0) return;
      if (newsItems.updateAuthorContent.run(valid.title, valid.body, nowIso, memberId, postId, memberId).changes !== 1) {
        throw new NotFoundError('Post not found.');
      }
      raiseMemberPostReview(postId, 'edited', memberId, nowIso);
      appendAuditEntry({
        actionType: 'news.item.author_updated',
        actorType: 'member',
        actorMemberId: memberId,
        entityType: 'news_item',
        entityId: postId,
        metadata: { newsType: post.news_type, fields },
      });
      result = { status: 'updated' };
    });
    return result;
  },

  /**
   * Another administrator approves a held announcement as written, which
   * publishes it to each place the member chose: the announce list under the
   * member's name, and a Community post in the news feed or a blog post on the
   * blog. The member's daily
   * limit is counted here, from what was approved, and the administrator may
   * tick to allow one more, which the audit row records. A repeat of the
   * administrator's own approval reports it without publishing again or
   * spending a rate-limit slot.
   */
  approveAnnouncement(input: {
    queueItemId: string;
    adminMemberId: string;
    allowExtra: boolean;
    /** The announcement's version as the administrator read it: a change the
     *  member made since is refused rather than published unread. */
    seenVersion: number;
  }): AnnouncementDecisionResult {
    const { item, announcement } = loadAnnouncementReview(input.queueItemId);
    const settled = settledDecision(announcement, input.adminMemberId, 'announce.approved');
    if (settled) return settled;

    enforceWorkQueueResolveLimit(input.adminMemberId);
    if (announcement.member_id === input.adminMemberId) {
      throw new ValidationError(SELF_APPROVE);
    }
    // The access the story grants is Tier 2 or Tier 3; an author who has lost
    // it, or whose account is no longer a full member's, cannot be sent for.
    const author = account.findNotificationContactById.get(announcement.member_id) as
      | { display_name: string; slug: string }
      | undefined;
    if (!author || !account.findOwnSlugById.get(announcement.member_id)
      || !isTier2Plus(announcement.member_id)) {
      throw new ValidationError(TIER_LAPSED);
    }

    if (announcement.version !== input.seenVersion) throw new ValidationError(STALE_APPROVAL);
    const places = announcement.publish_to;
    const list = includesList(places) ? sendableList(ANNOUNCE_LIST_SLUG) : null;
    const perDay = readIntConfig('announce_send_rate_limit_per_day', 1);
    let result: AnnouncementDecisionResult = {
      status: 'approved', archiveId: null, newsItemId: null, memberNotified: false,
    };
    transaction(() => {
      // Read again inside the transaction: what is published is what the
      // administrator read, never a change the member saved in between.
      const current = memberAnnouncements.findById.get(announcement.id) as AnnouncementRow | undefined;
      if (!current || current.status !== 'pending' || current.version !== input.seenVersion
        || current.publish_to !== places) {
        throw new ValidationError(STALE_APPROVAL);
      }
      const compose = validateCompose({
        subject: current.subject,
        bodyText: current.body_text,
        // The announcement's own id is the send's token, so a second approval
        // can never mail the list twice.
        sendToken: current.id,
      });
      const now = new Date();
      const nowIso = now.toISOString();
      const since = new Date(now.getTime() - DAY_IN_MINUTES * 60_000).toISOString();
      const approvedToday = (memberAnnouncements.countApprovedSince.get(
        announcement.member_id, since,
      ) as { n: number }).n;
      const overLimit = approvedToday >= perDay;
      if (overLimit && !input.allowExtra) throw new ValidationError(OVER_LIMIT);

      let archiveId: string | null = null;
      if (list) {
        const sent = sendToListInTx(list, compose, input.adminMemberId, {
          archiveType: 'announce',
          actorType: 'admin',
          senderMemberId: announcement.member_id,
          senderName: `${author.display_name} via IFPA Announcements`,
        });
        // Nobody can receive it: refused, and the announcement stays waiting,
        // because marking it approved would record a send that never happened.
        if (sent.status === 'noop' && sent.reason === 'no_recipients') {
          throw new ValidationError(COMPOSE_NOTICES.no_recipients[1]);
        }
        if (sent.status !== 'sent') {
          throw new Error(`announcement ${announcement.id} was already sent while still pending`);
        }
        archiveId = sent.archiveId;
      }

      // The post: the member's words under the news feed's own rules,
      // published now with the member as its author. A Community post shows
      // no byline; a blog post shows its author on the blog.
      let newsItemId: string | null = null;
      let postHref: string | null = null;
      const postType = includesFeed(places) ? 'community_post' : includesBlog(places) ? 'blog_post' : null;
      if (postType) {
        const post = newsService.validateAuthoredInput(
          { title: compose.subject, body: compose.bodyText }, nowIso,
        );
        newsItemId = `news_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
        const address = newItemAddress({
          newsType: postType, publishedAt: post.publishedAt, name: post.title, authorMemberId: announcement.member_id,
        });
        postHref = postType === 'blog_post' ? blogPostHref(author.slug, address) : newsItemHref(address);
        newsItems.insertAuthored.run(
          newsItemId, nowIso, input.adminMemberId, nowIso, input.adminMemberId,
          post.publishedAt, postType, post.title, post.body, null, null,
          announcement.member_id, address,
        );
      }

      if (memberAnnouncements.markApproved.run(
        input.adminMemberId, nowIso, archiveId, newsItemId, nowIso, input.adminMemberId,
        announcement.id, input.seenVersion,
      ).changes !== 1) {
        throw new Error(`announcement ${announcement.id} left pending between its read and its approval`);
      }
      workQueue.resolve.run(
        nowIso, input.adminMemberId, 'approved', null, nowIso, input.adminMemberId, item.id,
      );
      const auditId = appendAuditEntry({
        actionType: 'announce.approved',
        actorType: 'admin',
        actorMemberId: input.adminMemberId,
        entityType: 'member_announcement',
        entityId: announcement.id,
        // The words are on the archive row and the post this names; the
        // ledger keeps none.
        metadata: {
          publishTo: places,
          archiveId,
          newsItemId,
          limitOverridden: overLimit,
          work_queue_item_id: item.id,
        },
      });
      const memberNotified = emailService.sendActNotice({
        template: 'announce_approved',
        params: {
          memberName: author.display_name,
          subject: announcement.subject,
          placesPhrase: APPROVED_PLACES_PHRASE[places],
          postUrl: postHref
            ? `${config.publicBaseUrl.replace(/\/+$/, '')}${postHref}`
            : null,
        },
        memberId: announcement.member_id,
        actId: auditId,
      });
      result = { status: 'approved', archiveId, newsItemId, memberNotified };
    });
    return result;
  },

  /**
   * An administrator sends a held announcement back to the member with a
   * required note. Nothing is sent to the list and nothing counts against the
   * member's daily limit; the member is emailed the note, never their own body.
   * The closed review item keeps the note, so any administrator can see why.
   */
  returnAnnouncement(input: {
    queueItemId: string;
    adminMemberId: string;
    comment: string;
  }): AnnouncementDecisionResult {
    const cleaned = sanitizeUserText(input.comment ?? '', 'multi_line');
    const comment = cleaned.status === 'ok' ? cleaned.text : '';
    if (cleaned.status === 'invalid_encoding') throw new ValidationError(INVALID_TEXT_ENCODING_MESSAGE);
    if (!comment) throw new ValidationError('A note to the member is required.');
    if (comment.length > RETURN_COMMENT_MAX) {
      throw new ValidationError(`The note must be ${RETURN_COMMENT_MAX} characters or fewer.`);
    }

    const { item, announcement } = loadAnnouncementReview(input.queueItemId);
    const settled = settledDecision(announcement, input.adminMemberId, 'announce.returned', comment);
    if (settled) return settled;

    enforceWorkQueueResolveLimit(input.adminMemberId);
    const author = account.findNotificationContactById.get(announcement.member_id) as
      | { display_name: string }
      | undefined;
    let memberNotified = false;
    transaction(() => {
      const nowIso = new Date().toISOString();
      if (memberAnnouncements.markReturned.run(
        comment, input.adminMemberId, nowIso, nowIso, input.adminMemberId, announcement.id,
      ).changes !== 1) {
        throw new Error(`announcement ${announcement.id} left pending between its read and its return`);
      }
      workQueue.resolve.run(
        nowIso, input.adminMemberId, 'returned', comment, nowIso, input.adminMemberId, item.id,
      );
      const auditId = appendAuditEntry({
        actionType: 'announce.returned',
        actorType: 'admin',
        actorMemberId: input.adminMemberId,
        entityType: 'member_announcement',
        entityId: announcement.id,
        // The note stays on the announcement row and its closed review item,
        // which erasure reaches; the ledger, which it cannot, keeps none of it.
        metadata: { work_queue_item_id: item.id },
      });
      if (author) {
        memberNotified = emailService.sendActNotice({
          template: 'announce_returned',
          params: { memberName: author.display_name, subject: announcement.subject, comment },
          memberId: announcement.member_id,
          actId: auditId,
        });
      }
    });
    return { status: 'returned', memberNotified };
  },

  /**
   * The send history, newest first, a page at a time, so every send stays
   * reachable however long the history grows.
   */
  getBroadcastIndexPage(requestedPage = 1): PageViewModel<BroadcastIndexContent> {
    const page = requestedPage > 0 ? Math.floor(requestedPage) : 1;
    const total = (emailArchives.countAll.get() as { n: number }).n;
    const offset = (page - 1) * ARCHIVE_PAGE_SIZE;
    const totalPages = Math.max(1, Math.ceil(total / ARCHIVE_PAGE_SIZE));
    const pageHref = (p: number) => (p > 1 ? `/admin/broadcasts?page=${p}` : '/admin/broadcasts');
    const rows = (emailArchives.listRecent.all(ARCHIVE_PAGE_SIZE, offset) as ArchiveRowWithNames[]).map((row) => ({
      id: row.id,
      subject: row.subject,
      senderLabel: senderLabelOf(row),
      audienceLabel: audienceLabelOf(row),
      recipientCount: row.recipient_count,
      sentAtDisplay: tsDisplay(row.sent_at),
      detailHref: `/admin/broadcasts/${row.id}`,
    }));

    return {
      seo: { title: 'Broadcasts', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_broadcasts', title: 'Broadcasts',
        instructions: {
          what: 'Every email sent to a mailing list, an event\'s participants or the community, one entry per send.',
          why: 'To check what went out, when, who sent it, and to which group.',
          how: 'Open an entry to read the subject and message as sent.',
          headsUp: ['No recipient is named here.'],
        },
      },
      content: {
        rows,
        hasRows: rows.length > 0,
        resultSummary: `Showing ${total === 0 ? 0 : offset + 1} to ${offset + rows.length} of ${total} send${total === 1 ? '' : 's'}.`,
        prevPageHref: page > 1 ? pageHref(page - 1) : null,
        nextPageHref: page < totalPages ? pageHref(page + 1) : null,
      },
    };
  },

  /** One archived send, or null when no row holds that id. */
  getBroadcastDetailPage(id: string): PageViewModel<BroadcastDetailContent> | null {
    const row = emailArchives.getById.get(id) as ArchiveRowWithNames | undefined;
    if (!row) return null;
    const counts = deliveryCountsOf(row);
    const countDisplay = (n: number | undefined) => (n === undefined ? COUNTS_NOT_KEPT : String(n));

    return {
      seo: { title: 'Broadcasts', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_broadcast_detail', title: row.subject,
        instructions: {
          what: 'One send: its subject, its message, and how many copies were queued.',
        },
      },
      content: {
        id: row.id,
        subject: row.subject,
        bodyText: row.body_text,
        senderLabel: senderLabelOf(row),
        audienceLabel: audienceLabelOf(row),
        fromIdentityDisplay: row.from_identity ?? 'The platform default sender',
        recipientCount: row.recipient_count,
        sentAtDisplay: tsDisplay(row.sent_at),
        copiesSentDisplay: countDisplay(counts?.sent),
        copiesBouncedDisplay: countDisplay(counts?.bounced),
        copiesHeldBackDisplay: countDisplay(counts?.held_back),
        backHref: '/admin/broadcasts',
      },
    };
  },
};
