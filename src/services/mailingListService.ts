/**
 * MailingListService -- administration of the mailing lists themselves.
 *
 * Owns:
 *   - Creating, editing and archiving the platform's subscription-backed
 *     mailing lists, and the per-list subscriber analytics an administrator
 *     reads before sending to one.
 *   - The exceptional manual adjustment of one member's subscription, which an
 *     administrator makes on that member's behalf and which carries a mandatory
 *     reason.
 *   - The shaping of the admin list surfaces: the index, the create and edit
 *     forms, and the per-list detail page carrying the analytics.
 *
 * Does not own:
 *   - Who receives a send. The send path resolves a list to recipients; this
 *     service never enumerates subscribers for delivery.
 *   - The member's own subscription choices, which the member makes for
 *     themselves, or the one-click withdrawal a mail client fires.
 *   - Group-backed lists. A group's roster is the record of who is on such a
 *     list, so those lists are created and retired by the group they belong to,
 *     and this service refuses to create one or to adjust a subscription on
 *     one.
 *
 * Required patterns:
 *   - Every write appends one audit row inside the same transaction, so a list
 *     cannot change without the ledger saying who changed it, and, on an edit,
 *     each changed field's value before and after.
 *   - A write that moves nothing writes no audit row: saving a list with no
 *     field changed, archiving an already archived list, or setting a
 *     subscription to the status it already holds leaves the ledger and the
 *     list's updated date alone.
 *   - An edit that does not carry the restricted-sending setting leaves it as
 *     stored; the edit form does not offer it.
 *   - The administrator alerts list is never archived, because urgent alerts
 *     go to it and nothing else would carry them. Nor can it be opened to
 *     members: its edit form offers no such setting, and a save carrying it is
 *     refused.
 *   - The name, description, subject prefix and adjustment reason are cleaned
 *     with the shared write-time sanitizer before validation; the slug derives
 *     from the cleaned name.
 *   - The slug is derived once at creation and never rewritten. Subscriptions,
 *     outbox rows and broadcast archive rows all reference a list by slug, so a
 *     rewritten slug would orphan every one of them.
 *   - Archiving preserves everything. The list stops appearing in the member
 *     subscription screen and in new send flows; its subscriptions and its
 *     history stay exactly as they were.
 *   - The member whose subscription is adjusted is chosen in the detail page's
 *     member picker, which searches the administrator's member lookup
 *     (AdminMemberService). On a list members manage it offers only onboarded
 *     members who hold a subscription on it; on an administrators-only list,
 *     any onboarded member, whom the adjustment adds; on the administrator
 *     alerts list, current administrators only. The choice is posted by member
 *     id, and the adjustment refuses any other member.
 *   - A subscription a bounce or a spam report paused, on a list members
 *     manage, is the member's own to change: every administrator change to it is
 *     refused, not only the one that would subscribe them, or two changes would
 *     do what one may not. No list takes a member whose address is stopped.
 *   - A list's sender is blank, meaning the platform default, or one of the
 *     send-only addresses, stored in its one canonical form.
 *
 * Persistence: mailing_lists (read/write), mailing_list_subscriptions
 * (status write, insert, counts and one member's status read), members (read).
 *
 * Side effects: audit_entries append on every successful write.
 */
import { randomUUID } from 'crypto';

import {
  account,
  mailingLists,
  mailingListSubscriptions,
  transaction,
  type MailingListRow,
  type MailingListWithCountsRow,
} from '../db/db';
import { isAdministrator } from './adminActGuards';
import { adminMemberService } from './adminMemberService';
import { personLocation } from './countryUtils';
import { PICKER_LIMIT, buildMemberPicker, type MemberPickerView, type PickIntent } from './memberPicker';
import { appendAuditEntry, findOwnLatestAudit } from './auditService';
import { auditChangesBetween } from '../lib/auditChanges';
import { SEND_ONLY_ADDRESSES, sendOnlyAddress } from '../lib/sendOnlyAddresses';
import { ConflictError, NotFoundError, ValidationError } from './serviceErrors';
import {
  INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText, type TextShape,
} from '../lib/textSanitizer';
import type { PageViewModel } from '../types/page';
import type { OutcomeTone } from '../lib/outcomeNotice';

const NAME_MAX = 100;
const DESCRIPTION_MAX = 500;
const SUBJECT_PREFIX_MAX = 32;
const FROM_IDENTITY_MAX = 254;
const REASON_MAX = 500;

/**
 * The statuses an administrator may set by hand. A bounce and a complaint are
 * facts the mail provider reported, not decisions anyone makes here, so neither
 * is offered. Nor does choosing one of these release such a subscription on a
 * list members manage: resuming that mail is the member's own act.
 */
export const ADMIN_SETTABLE_SUBSCRIPTION_STATUSES = [
  'subscribed',
  'unsubscribed',
  'suppressed',
] as const;

export type AdminSettableSubscriptionStatus =
  typeof ADMIN_SETTABLE_SUBSCRIPTION_STATUSES[number];

export interface MailingListCounts {
  subscribed: number;
  unsubscribed: number;
  bounced: number;
  complained: number;
  suppressed: number;
  total: number;
}

export interface MailingListSummary {
  slug: string;
  name: string;
  description: string;
  status: string;
  isArchived: boolean;
  isMemberManageable: boolean;
  isGroupBacked: boolean;
  sourceGroupId: string | null;
  fromIdentity: string | null;
  subjectPrefix: string;
  restrictedSending: boolean;
  counts: MailingListCounts;
}

export interface MailingListInput {
  name?: string;
  description?: string;
  isMemberManageable?: boolean;
  fromIdentity?: string;
  subjectPrefix?: string;
  restrictedSending?: boolean;
}

export type ArchiveOutcome =
  /** The list was active and is now archived. */
  | { status: 'archived' }
  /** The list was already archived, so nothing moved. */
  | { status: 'noop'; reason: 'already_archived' }
  /** The list takes its recipients from a group roster, so the group retires it, not this page. */
  | { status: 'refused'; reason: 'group_backed' }
  /** Urgent alerts go to this list, so archiving it would silence every one of them. */
  | { status: 'refused'; reason: 'admin_alerts' };

export type SubscriptionAdjustmentOutcome =
  /** The subscription moved to the requested status, or was added as subscribed. */
  | { status: 'adjusted' }
  /** No row moved: the subscription already had that status. */
  | { status: 'noop'; reason: 'unchanged' };

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

/** True when the list already stored is this actor's own create with the same
 *  values in every field the create writes. A same-named list with any other
 *  value is not a repeat and stays a conflict. */
function isOwnIdenticalCreate(
  actorMemberId: string,
  slug: string,
  fields: {
    name: string;
    description: string;
    isMemberManageable: number;
    fromIdentity: string | null;
    subjectPrefix: string;
  },
): boolean {
  const row = mailingLists.getBySlug.get(slug) as
    | {
        name: string;
        description: string;
        is_member_manageable: number;
        from_identity: string | null;
        subject_prefix: string;
        status: string;
      }
    | undefined;
  // An archived list is not the one the create made live, so a re-post does not
  // report it created.
  if (!row || row.status !== 'active') return false;
  const identical = row.name === fields.name
    && row.description === fields.description
    && row.is_member_manageable === fields.isMemberManageable
    && (row.from_identity ?? null) === fields.fromIdentity
    && row.subject_prefix === fields.subjectPrefix;
  return identical
    && findOwnLatestAudit(actorMemberId, 'mailing_list.created', 'mailing_list', slug) !== null;
}

/**
 * The slug a new list is filed under, derived from its name. Hyphen-separated
 * to match the lists the platform seeds for itself, so an administrator reading
 * a list of slugs sees one convention rather than two.
 */
function slugForName(name: string): string {
  // NFKD splits an accented letter into its base plus a combining mark, and the
  // marks are dropped so an accented name yields the letter rather than a
  // separator where the accent stood.
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{Mn}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function countsOf(row: MailingListWithCountsRow): MailingListCounts {
  return {
    subscribed: row.subscribed_count,
    unsubscribed: row.unsubscribed_count,
    bounced: row.bounced_count,
    complained: row.complained_count,
    suppressed: row.suppressed_count,
    total: row.total_count,
  };
}

function shapeSummary(row: MailingListWithCountsRow): MailingListSummary {
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    status: row.status,
    isArchived: row.status === 'archived',
    isMemberManageable: row.is_member_manageable === 1,
    isGroupBacked: row.recipient_source === 'group',
    sourceGroupId: row.source_group_id,
    fromIdentity: row.from_identity,
    subjectPrefix: row.subject_prefix,
    restrictedSending: row.restricted_sending === 1,
    counts: countsOf(row),
  };
}

function cleanedStored(stored: string, shape: TextShape): string {
  const result = sanitizeUserText(stored, shape);
  return result.status === 'ok' ? result.text : stored;
}

/**
 * Shared field validation for creation and editing. Returns the cleaned values
 * alongside any per-field messages, so both paths apply one rule set.
 */
function validateFields(input: MailingListInput): {
  name: string;
  description: string;
  isMemberManageable: number;
  fromIdentity: string | null;
  subjectPrefix: string;
  restrictedSending: number;
  errors: Record<string, string>;
} {
  const errors: Record<string, string> = {};

  // Each typed field is cleaned before its checks, and the name before the slug
  // and the uniqueness check derive from it, so all of them judge what is stored.
  const cleanName = sanitizeUserText(input.name ?? '', 'single_line');
  const name = cleanName.status === 'ok' ? cleanName.text : '';
  if (cleanName.status === 'invalid_encoding') errors.name = INVALID_TEXT_ENCODING_MESSAGE;
  else if (!name) errors.name = 'Name: required.';
  else if (name.length > NAME_MAX) errors.name = `Name: at most ${NAME_MAX} characters.`;

  const cleanDescription = sanitizeUserText(input.description ?? '', 'multi_line');
  const description = cleanDescription.status === 'ok' ? cleanDescription.text : '';
  if (cleanDescription.status === 'invalid_encoding') {
    errors.description = INVALID_TEXT_ENCODING_MESSAGE;
  } else if (description.length > DESCRIPTION_MAX) {
    errors.description = `Description: at most ${DESCRIPTION_MAX} characters.`;
  }

  const cleanPrefix = sanitizeUserText(input.subjectPrefix ?? '', 'single_line');
  const subjectPrefix = cleanPrefix.status === 'ok' ? cleanPrefix.text : '';
  if (cleanPrefix.status === 'invalid_encoding') {
    errors.subjectPrefix = INVALID_TEXT_ENCODING_MESSAGE;
  } else if (subjectPrefix.length > SUBJECT_PREFIX_MAX) {
    errors.subjectPrefix = `Subject prefix: at most ${SUBJECT_PREFIX_MAX} characters.`;
  }

  const fromRaw = (input.fromIdentity ?? '').trim();
  const fromIdentity = sendOnlyAddress(fromRaw);
  // Empty means the platform's default sender. A value that is not an address,
  // or one the platform may not send as, would be rejected by the mail provider
  // at send time, which is far too late to tell whoever typed it; and one that
  // people read would collect every reply to a broadcast.
  if (fromRaw && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(fromRaw)) {
    errors.fromIdentity = 'From address: enter a complete email address, or leave it empty for the default sender.';
  } else if (fromRaw.length > FROM_IDENTITY_MAX) {
    errors.fromIdentity = `From address: at most ${FROM_IDENTITY_MAX} characters.`;
  } else if (fromRaw && !fromIdentity) {
    errors.fromIdentity = `From address: use ${SEND_ONLY_ADDRESSES.join(' or ')}, or leave it empty for the default sender.`;
  }

  return {
    name,
    description,
    isMemberManageable: input.isMemberManageable === true ? 1 : 0,
    fromIdentity,
    subjectPrefix,
    restrictedSending: input.restrictedSending === true ? 1 : 0,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Admin page view-models
// ---------------------------------------------------------------------------

export interface MailingListIndexRowViewModel {
  slug: string;
  name: string;
  description: string;
  statusLabel: string;
  isArchived: boolean;
  audienceLabel: string;
  manageabilityLabel: string;
  subscribedCount: number;
  bouncedCount: number;
  complainedCount: number;
  totalCount: number;
  detailHref: string;
}

export interface MailingListIndexContent {
  rows: MailingListIndexRowViewModel[];
  totalCount: number;
  archivedCount: number;
  hasArchived: boolean;
  newHref: string;
}

export interface MailingListFormFields {
  name: string;
  description: string;
  isMemberManageable: boolean;
  fromIdentity: string;
  subjectPrefix: string;
}

export interface MailingListFormContent {
  formAction: string;
  isNew: boolean;
  fields: MailingListFormFields;
  /** Why this list is never open to members, shown in place of the setting;
   *  empty on every list that offers it. */
  closedToMembersReason: string;
  nameMax: number;
  descriptionMax: number;
  subjectPrefixMax: number;
  fromIdentityMax: number;
  backHref: string;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
}

export interface MailingListCountRowViewModel {
  label: string;
  value: number;
  explanation: string;
}

export interface MailingListDetailContent {
  slug: string;
  name: string;
  description: string;
  statusLabel: string;
  isArchived: boolean;
  isGroupBacked: boolean;
  audienceLabel: string;
  manageabilityLabel: string;
  fromIdentityDisplay: string;
  subjectPrefixDisplay: string;
  countRows: MailingListCountRowViewModel[];
  totalCount: number;
  editHref: string;
  composeHref: string;
  archiveAction: string;
  adjustAction: string;
  backHref: string;
  canArchive: boolean;
  /** Why the list offers no archive action; empty when it does. */
  cannotArchiveReason: string;
  canAdjust: boolean;
  canCompose: boolean;
  cannotComposeReason: string;
  statusOptions: Array<{ value: string; label: string; selected: boolean }>;
  reasonMax: number;
  adjustFormId: string;
  /** The picker choosing whose subscription to change. */
  adjustPicker: MemberPickerView;
  /** The adjustment opens already expanded while it is in use. */
  adjustOpen: boolean;
  /** The reason as typed, kept while the picker draws the page again. */
  adjustReasonValue: string;
  savedNotice: string;
  savedNoticeTone?: OutcomeTone;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
}

/** What each administrative outcome says on the page it redirects back to. */
/**
 * What each outcome says on the detail page it returns to, and the tone it
 * takes. The outcomes share one field: acts that happened, acts that found the
 * work already done, and refusals. Rendered in a single treatment
 * they were indistinguishable, so a send that reached nobody read exactly like
 * a send that went out.
 */
const DETAIL_NOTICES: Record<string, [OutcomeTone, string]> = {
  created:          ['ok',   'List created. It is active and appears in the member subscription screen if members may manage it.'],
  saved:            ['ok',   'Saved.'],
  archived:         ['ok',   'List archived. Its subscriptions and its past sends are kept; it is no longer offered to members or to new sends.'],
  already_archived: ['info', 'This list was already archived, so nothing changed.'],
  adjusted:         ['ok',   'Subscription updated, and the change is recorded against you in the audit history.'],
  unchanged:        ['info', 'Nothing changed: that member\'s subscription already had the status you chose.'],
  sent:             ['ok',   'Message queued for the list. It goes out in paced batches, and it is recorded under Broadcasts.'],
  already_sent:     ['info', 'That message was already sent. Nothing went out a second time.'],
  no_recipients:    ['no',   'Nothing was sent: this list resolved to no deliverable subscribers.'],
  group_backed:     ['no',   'This list takes its recipients from a group roster, so it is retired by turning off that group\'s mail, not here.'],
  admin_alerts:     ['no',   'Urgent alerts to administrators go to this list, so it cannot be archived.'],
};

/** Why a list offers no archive action, or an empty string when it does. A
 *  refused archive gives the same sentence the page shows. */
function cannotArchiveReasonOf(row: MailingListRow): string {
  if (row.status === 'archived') {
    return 'This list is archived. Its subscriptions and its history are kept, and nothing further is sent to it.';
  }
  if (row.recipient_source === 'group') return DETAIL_NOTICES.group_backed![1];
  if (row.slug === ADMIN_ALERTS_LIST_SLUG) return DETAIL_NOTICES.admin_alerts![1];
  return '';
}

/**
 * The detail-page notice for a flash payload. A send's payload carries the
 * number of copies queued, `sent:<queued>`, so the sender sees what went out.
 * The send's audience already leaves out every subscriber whose address cannot
 * take mail, so the notice says so rather than counting them; the list's own
 * status counts on the same page give the breakdown, and bounces arrive later
 * and show per message in the email log. Any other payload is a fixed key, and
 * a send payload that does not parse falls back to the plain send notice
 * rather than showing nothing.
 */
function detailNotice(notice: string): [OutcomeTone, string] | undefined {
  const sent = /^sent:(\d+)$/.exec(notice);
  if (!sent) return DETAIL_NOTICES[notice] ?? (notice.startsWith('sent:') ? DETAIL_NOTICES.sent : undefined);
  const queued = Number(sent[1]);
  return [
    'ok',
    `Message queued for ${queued} subscriber${queued === 1 ? '' : 's'}. Anyone whose address cannot take mail was left out. It goes out in paced batches and is recorded under Broadcasts; any bounces show in the email log as they come back.`,
  ];
}

function audienceLabelOf(row: { recipient_source: string }): string {
  return row.recipient_source === 'group' ? 'A group roster' : 'Its own subscribers';
}

function manageabilityLabelOf(row: { is_member_manageable: number }): string {
  return row.is_member_manageable === 1 ? 'Members manage it' : 'Administrators only';
}

function fieldsFromRow(row: MailingListRow): MailingListFormFields {
  return {
    name: row.name,
    description: row.description,
    isMemberManageable: row.is_member_manageable === 1,
    fromIdentity: row.from_identity ?? '',
    subjectPrefix: row.subject_prefix,
  };
}

function emptyFields(): MailingListFormFields {
  return { name: '', description: '', isMemberManageable: true, fromIdentity: '', subjectPrefix: '' };
}

function fieldsFromInput(input: MailingListInput): MailingListFormFields {
  return {
    name: input.name ?? '',
    description: input.description ?? '',
    isMemberManageable: input.isMemberManageable === true,
    fromIdentity: input.fromIdentity ?? '',
    subjectPrefix: input.subjectPrefix ?? '',
  };
}

interface FormPageOptions {
  submitted?: MailingListInput;
  fieldErrors?: Record<string, string>;
}

interface DetailPageOptions {
  /** The outcome key the redirect carried, which names the banner to show. */
  notice?: string;
  fieldErrors?: Record<string, string>;
  /** What the adjustment form submitted, kept while the picker or a refusal
   *  draws the page again. */
  form?: SubscriptionAdjustForm;
}

/** The adjustment form as submitted: the chosen member, the other fields, and
 *  a picker control's request, which draws the page again with nothing written. */
export interface SubscriptionAdjustForm {
  memberId: string;
  status: string;
  reason: string;
  intent: PickIntent | null;
  query: string;
}

const ADJUST_FORM_ID = 'adjust-subscription-form';
const PICKER_KEY = 'subscriber';
const NOT_CHOSEN = 'Search for the member by name and choose them.';
const PAUSED_SUBSCRIPTION = 'This subscription is paused because mail bounced or was reported as spam. Only the member can change it, on their Email Preferences page.';
const STOPPED_ADDRESS = 'Mail to this member\'s address is stopped. They must resume it on their Email Preferences page before you can subscribe them.';
const NOT_YET_SUBSCRIBED = 'This member is not on the list yet, so the only state you can choose is Subscribed.';

/** The list the platform's internal alerts go to, tied to the administrator role. */
const ADMIN_ALERTS_LIST_SLUG = 'admin-alerts';

/** Why members can never be allowed to manage a list themselves, or an empty
 *  string when they can. A refused save gives the same sentence the form shows. */
function closedToMembersReasonOf(slug: string): string {
  return slug === ADMIN_ALERTS_LIST_SLUG
    ? 'Urgent alerts to administrators go to this list, so members cannot be allowed to subscribe to it.'
    : '';
}

interface SubscriberRow {
  id: string; display_name: string;
  city: string | null; region: string | null; country: string | null;
}

/** True on a list administrators fill themselves. Members choose their own place
 *  on a list they manage, and a group's roster fills a group-backed one. */
function isAdministratorsOnly(list: MailingListRow): boolean {
  return list.is_member_manageable !== 1 && list.recipient_source !== 'group';
}

function heldStatus(slug: string, memberId: string): string | undefined {
  return (mailingListSubscriptions.findStatus.get(slug, memberId) as { status: string } | undefined)?.status;
}

/** A member the adjustment can act on: one who holds a subscription on this
 *  list or, on an administrators-only list, any onboarded member. The
 *  administrator alerts list takes current administrators and nobody else. */
function findAdjustableMember(list: MailingListRow, memberId: string): SubscriberRow | undefined {
  const id = memberId.trim();
  if (id === '') return undefined;
  const member = account.findActiveMemberById.get(id) as SubscriberRow | undefined;
  if (!member) return undefined;
  if (list.slug === ADMIN_ALERTS_LIST_SLUG) return isAdministrator(id) ? member : undefined;
  if (!isAdministratorsOnly(list) && heldStatus(list.slug, id) === undefined) return undefined;
  return member;
}

/** Why this member's subscription may not move to the state asked for, or null
 *  when it may. A repeat of the state already held is not a change, so nothing
 *  refuses it. */
function adjustmentRefusal(list: MailingListRow, memberId: string, status: string): string | null {
  if (list.recipient_source === 'group') return null;
  const held = heldStatus(list.slug, memberId);
  if (held === status) return null;
  if (held === undefined && status !== 'subscribed') return NOT_YET_SUBSCRIBED;
  if (!isAdministratorsOnly(list) && (held === 'bounced' || held === 'complained')) return PAUSED_SUBSCRIPTION;
  if (status === 'subscribed') {
    const address = account.emailRecoveryStateById.get(memberId) as { email_status: string } | undefined;
    if (address?.email_status !== 'ok') return STOPPED_ADDRESS;
  }
  return null;
}

function pickerHint(list: MailingListRow): string {
  if (list.slug === ADMIN_ALERTS_LIST_SLUG) return 'Only current administrators can be put on this list.';
  if (isAdministratorsOnly(list)) return 'Any member can be put on this list.';
  return 'Only members who hold a subscription on this list are listed.';
}

function subscriberPicker(list: MailingListRow, formAction: string, form: SubscriptionAdjustForm | undefined): MemberPickerView {
  const intent = form?.intent ?? null;
  const chosenId = intent?.kind === 'choose' && intent.key === PICKER_KEY ? intent.memberId : form?.memberId ?? '';
  const chosen = findAdjustableMember(list, chosenId);
  const search = intent?.kind === 'search' && intent.key === PICKER_KEY
    ? adminMemberService.lookupMembersForPicker(form?.query ?? '', {
      limit: PICKER_LIMIT,
      accept: (id) => findAdjustableMember(list, id) !== undefined,
    })
    : null;
  return buildMemberPicker({
    formId: ADJUST_FORM_ID,
    formAction,
    fieldName: 'member_id',
    fieldKey: PICKER_KEY,
    label: 'Member',
    searchLabel: 'Name or login email',
    openLabel: 'Choose Member',
    rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name}` },
    chosen: chosen
      ? { memberId: chosen.id, displayName: chosen.display_name, location: personLocation(chosen.city, chosen.region, chosen.country)?.text ?? null }
      : null,
    intent,
    openOnLoad: true,
    query: form?.query ?? '',
    search: search && { ...search, rateLimited: false, retryAfterSeconds: null },
    notFoundHint: pickerHint(list),
  });
}

function formPage(
  isNew: boolean,
  formAction: string,
  baseFields: MailingListFormFields,
  opts: FormPageOptions,
  closedToMembersReason = '',
): PageViewModel<MailingListFormContent> {
  const fieldErrors = opts.fieldErrors ?? {};
  const errorList = Object.values(fieldErrors);
  return {
    seo: { title: 'Mailing Lists', noindex: true },
    page: {
      sectionKey: 'admin',
      pageKey: isNew ? 'admin_mailing_list_new' : 'admin_mailing_list_edit',
      title: isNew ? 'New Mailing List' : 'Edit Mailing List',
      instructions: {
        what: 'Creates a mailing list, or changes a list\'s settings.',
        headsUp: [
          'A list\'s web address is set when it is created and cannot be changed later, because every subscription and past send refers to it.',
          'A new list takes its recipients from its own subscribers.',
        ],
      },
    },
    content: {
      formAction,
      isNew,
      fields: opts.submitted ? fieldsFromInput(opts.submitted) : baseFields,
      closedToMembersReason,
      nameMax: NAME_MAX,
      descriptionMax: DESCRIPTION_MAX,
      subjectPrefixMax: SUBJECT_PREFIX_MAX,
      fromIdentityMax: FROM_IDENTITY_MAX,
      backHref: '/admin/mailing-lists',
      fieldErrors,
      errorList,
      hasErrors: errorList.length > 0,
    },
  };
}

export const mailingListService = {
  /** Every list, archived ones included, with its subscriber counts by status. */
  listMailingLists(): MailingListSummary[] {
    const rows = mailingLists.listWithCounts.all() as MailingListWithCountsRow[];
    return rows.map(shapeSummary);
  },

  /** One list with its counts, or null when no list holds that slug. */
  getMailingList(slug: string): MailingListSummary | null {
    const row = mailingLists.getWithCounts.get(slug) as MailingListWithCountsRow | undefined;
    return row ? shapeSummary(row) : null;
  },

  /** The admin index: every list, active first, with the counts that matter at a glance. */
  getMailingListIndexPage(): PageViewModel<MailingListIndexContent> {
    const rows = (mailingLists.listWithCounts.all() as MailingListWithCountsRow[]).map((row) => ({
      slug: row.slug,
      name: row.name,
      description: row.description,
      statusLabel: row.status === 'archived' ? 'Archived' : 'Active',
      isArchived: row.status === 'archived',
      audienceLabel: audienceLabelOf(row),
      manageabilityLabel: manageabilityLabelOf(row),
      subscribedCount: row.subscribed_count,
      bouncedCount: row.bounced_count,
      complainedCount: row.complained_count,
      totalCount: row.total_count,
      detailHref: `/admin/mailing-lists/${row.slug}`,
    }));
    const archivedCount = rows.filter((r) => r.isArchived).length;

    return {
      seo: { title: 'Mailing Lists', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_mailing_lists', title: 'Mailing Lists',
        instructions: {
          what: 'The lists the platform can send to.',
          why: 'To manage who receives each kind of mailing.',
          how: 'Open a list to see its subscribers, change its settings, adjust one member\'s subscription, or write a message to it. Create a new list from here.',
          headsUp: [
            'A list takes its recipients either from its own subscribers, who manage themselves, or from a group\'s roster.',
            'A list backed by a group\'s roster is created by turning on that group\'s mail, not here.',
            'Archiving keeps every subscription and past send, and stops the list being offered.',
            'Creating, editing and archiving are recorded in the audit log.',
          ],
        },
      },
      content: {
        rows,
        totalCount: rows.length,
        archivedCount,
        hasArchived: archivedCount > 0,
        newHref: '/admin/mailing-lists/new',
      },
    };
  },

  /** The create form. */
  getNewListPage(opts: FormPageOptions = {}): PageViewModel<MailingListFormContent> {
    return formPage(true, '/admin/mailing-lists/new', emptyFields(), opts);
  },

  /** The edit form for one list, or null when no list holds that slug. */
  getEditListPage(slug: string, opts: FormPageOptions = {}): PageViewModel<MailingListFormContent> | null {
    const row = mailingLists.getBySlug.get(slug) as MailingListRow | undefined;
    if (!row) return null;
    return formPage(false, `/admin/mailing-lists/${slug}/edit`, fieldsFromRow(row), opts, closedToMembersReasonOf(slug));
  },

  /**
   * One list's detail page: what it is, who it reaches, its subscriber counts,
   * and the two administrative actions. Null when no list holds that slug.
   */
  getMailingListDetailPage(
    slug: string,
    opts: DetailPageOptions = {},
  ): PageViewModel<MailingListDetailContent> | null {
    const row = mailingLists.getWithCounts.get(slug) as MailingListWithCountsRow | undefined;
    if (!row) return null;

    const isArchived = row.status === 'archived';
    const isGroupBacked = row.recipient_source === 'group';
    const cannotArchiveReason = cannotArchiveReasonOf(row);
    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);
    const outcome = opts.notice ? detailNotice(opts.notice) : undefined;

    return {
      seo: { title: 'Mailing Lists', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_mailing_list_detail', title: row.name,
        instructions: {
          what: 'One list: its subscribers by status, its settings, and the actions for it.',
          how: 'Edit or archive the list, write to it, or adjust one member\'s subscription.',
          headsUp: ['Adjusting a member\'s subscription is for exceptions. It takes a reason and is recorded in the audit log. Only the member can resume mail that bounced or that they reported as spam.'],
        },
      },
      content: {
        slug: row.slug,
        name: row.name,
        description: row.description,
        statusLabel: isArchived ? 'Archived' : 'Active',
        isArchived,
        isGroupBacked,
        audienceLabel: audienceLabelOf(row),
        manageabilityLabel: manageabilityLabelOf(row),
        fromIdentityDisplay: row.from_identity ?? 'The platform default sender',
        subjectPrefixDisplay: row.subject_prefix ? `[${row.subject_prefix}]` : 'None',
        countRows: [
          { label: 'Subscribed', value: row.subscribed_count, explanation: 'Receives mail sent to this list.' },
          { label: 'Unsubscribed', value: row.unsubscribed_count, explanation: 'Withdrew, and stays withdrawn until they opt back in.' },
          { label: 'Bounced', value: row.bounced_count, explanation: 'The mail provider could not deliver to the address.' },
          { label: 'Complained', value: row.complained_count, explanation: 'The recipient marked a message as spam.' },
          { label: 'Suppressed', value: row.suppressed_count, explanation: 'Held off the list by an administrator.' },
        ],
        totalCount: row.total_count,
        editHref: `/admin/mailing-lists/${row.slug}/edit`,
        composeHref: `/admin/mailing-lists/${row.slug}/compose`,
        archiveAction: `/admin/mailing-lists/${row.slug}/archive`,
        adjustAction: `/admin/mailing-lists/${row.slug}/subscriptions/adjust`,
        backHref: '/admin/mailing-lists',
        canArchive: cannotArchiveReason === '',
        cannotArchiveReason,
        // A group-backed list's membership is the group roster, so there is no
        // subscription here for an administrator to move.
        canAdjust: !isGroupBacked,
        // An archived list is closed to new sends, and a group-backed list
        // resolves through a roster the groups feature supplies.
        canCompose: !isArchived && !isGroupBacked,
        cannotComposeReason: isArchived
          ? 'This list is archived, so nothing further is sent to it.'
          : isGroupBacked
            ? 'This list takes its recipients from a group roster, which the groups feature supplies. Sending to a group is not available yet.'
            : '',
        statusOptions: ADMIN_SETTABLE_SUBSCRIPTION_STATUSES.map((value) => ({
          value,
          label: value.charAt(0).toUpperCase() + value.slice(1),
          selected: value === opts.form?.status,
        })),
        reasonMax: REASON_MAX,
        adjustFormId: ADJUST_FORM_ID,
        adjustPicker: subscriberPicker(row, `/admin/mailing-lists/${row.slug}/subscriptions/adjust`, opts.form),
        adjustOpen: opts.form !== undefined,
        adjustReasonValue: opts.form?.reason ?? '',
        savedNotice: outcome ? outcome[1] : '',
        ...(outcome ? { savedNoticeTone: outcome[0] } : {}),
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  /**
   * Creates a subscription-backed list and returns its slug. A group-backed
   * list is never created here: enabling a group's mail is what creates one,
   * and the group's roster is what fills it.
   */
  createList(input: MailingListInput, actorMemberId: string): string {
    const fields = validateFields(input);

    const slug = slugForName(fields.name);
    if (!fields.errors.name && !slug) {
      fields.errors.name = 'Name: use at least one letter or digit.';
    }
    if (Object.keys(fields.errors).length) {
      throw new ValidationError('Some fields need attention.', { fieldErrors: fields.errors });
    }
    // This actor's own create, with every submitted field the same as the stored
    // list, is a repeat: it reports the first create's success and writes nothing.
    if (isOwnIdenticalCreate(actorMemberId, slug, fields)) return slug;

    const now = new Date().toISOString();
    try {
      transaction(() => {
        mailingLists.insertList.run(
          slug, now, fields.name, fields.description,
          fields.isMemberManageable, fields.fromIdentity,
          fields.subjectPrefix,
        );
        appendAuditEntry({
          actionType: 'mailing_list.created',
          actorType: 'admin',
          actorMemberId,
          entityType: 'mailing_list',
          entityId: slug,
          metadata: {
            name: fields.name,
            isMemberManageable: fields.isMemberManageable === 1,
          },
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError('A mailing list with that name already exists.');
      }
      throw err;
    }
    return slug;
  },

  /**
   * Updates a list's editable fields. The slug and the status are not among
   * them: the slug is the reference every subscription and every archived send
   * holds, and the status moves only through archiving. A save that changes no
   * field writes nothing.
   */
  updateList(slug: string, input: MailingListInput, actorMemberId: string): void {
    const current = mailingLists.getBySlug.get(slug) as MailingListRow | undefined;
    if (!current) throw new NotFoundError(`No mailing list "${slug}"`);

    const fields = validateFields(input);
    const closedToMembers = closedToMembersReasonOf(slug);
    if (closedToMembers && fields.isMemberManageable === 1) fields.errors.isMemberManageable = closedToMembers;
    if (Object.keys(fields.errors).length) {
      throw new ValidationError('Some fields need attention.', { fieldErrors: fields.errors });
    }

    // An edit that does not carry the setting has made no choice about it.
    if (input.restrictedSending === undefined) fields.restrictedSending = current.restricted_sending;

    // Stored text goes through the same cleaner before comparing, so an
    // unchanged resubmission of a value saved before cleaning existed is not
    // recorded as a change merely because the cleaner tidied it.
    const changedFields: string[] = [];
    if (fields.name !== cleanedStored(current.name, 'single_line')) changedFields.push('name');
    if (fields.description !== cleanedStored(current.description, 'multi_line')) changedFields.push('description');
    if (fields.isMemberManageable !== current.is_member_manageable) changedFields.push('is_member_manageable');
    if (fields.fromIdentity !== current.from_identity) changedFields.push('from_identity');
    if (fields.subjectPrefix !== cleanedStored(current.subject_prefix, 'single_line')) changedFields.push('subject_prefix');
    if (fields.restrictedSending !== current.restricted_sending) changedFields.push('restricted_sending');
    if (changedFields.length === 0) return;

    const now = new Date().toISOString();
    try {
      transaction(() => {
        mailingLists.updateList.run(
          fields.name, fields.description, fields.isMemberManageable,
          fields.fromIdentity, fields.subjectPrefix, fields.restrictedSending,
          now, slug,
        );
        appendAuditEntry({
          actionType: 'mailing_list.updated',
          actorType: 'admin',
          actorMemberId,
          entityType: 'mailing_list',
          entityId: slug,
          metadata: {
            changedFields,
            changes: auditChangesBetween<string>({ ...current }, {
              name: fields.name, description: fields.description,
              is_member_manageable: fields.isMemberManageable, from_identity: fields.fromIdentity,
              subject_prefix: fields.subjectPrefix, restricted_sending: fields.restrictedSending,
            }, changedFields).forAudit(),
          },
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError('A mailing list with that name already exists.');
      }
      throw err;
    }
  },

  /**
   * Archives a list. Every subscription and every past send is preserved; the
   * list simply stops being offered to members and to new sends. Archiving one
   * that is already archived changes nothing and is reported as such. A
   * group-backed list is refused: it is retired with its group's mail. So is
   * the administrator alerts list, which urgent alerts go to.
   */
  archiveList(slug: string, actorMemberId: string): ArchiveOutcome {
    const current = mailingLists.getBySlug.get(slug) as MailingListRow | undefined;
    if (!current) throw new NotFoundError(`No mailing list "${slug}"`);
    if (current.status === 'archived') {
      return { status: 'noop', reason: 'already_archived' };
    }
    // A group's roster is the record of who is on its list, so the list is
    // retired with the group's mail, never archived here on its own.
    if (current.recipient_source === 'group') {
      return { status: 'refused', reason: 'group_backed' };
    }
    if (current.slug === ADMIN_ALERTS_LIST_SLUG) {
      return { status: 'refused', reason: 'admin_alerts' };
    }

    const now = new Date().toISOString();
    transaction(() => {
      mailingLists.archiveList.run(now, slug);
      appendAuditEntry({
        actionType: 'mailing_list.archived',
        actorType: 'admin',
        actorMemberId,
        entityType: 'mailing_list',
        entityId: slug,
      });
    });
    return { status: 'archived' };
  },

  /**
   * The exceptional manual adjustment of one member's subscription, made on
   * that member's behalf. A member-manageable list is the member's own to
   * control, so a change made for them carries a mandatory reason and lands in
   * the ledger naming the administrator who made it, and one a bounce or a spam
   * report paused is not changed here at all. On an administrators-only list
   * this is also how a member who was never on it is added.
   */
  adjustSubscription(
    slug: string,
    memberId: string,
    status: string,
    reason: string,
    actorMemberId: string,
  ): SubscriptionAdjustmentOutcome {
    const list = mailingLists.getBySlug.get(slug) as MailingListRow | undefined;
    if (!list) throw new NotFoundError(`No mailing list "${slug}"`);

    const errors: Record<string, string> = {};
    // Only a member the picker could offer.
    const member = findAdjustableMember(list, memberId);
    if (!member) errors.member_id = NOT_CHOSEN;
    if (!ADMIN_SETTABLE_SUBSCRIPTION_STATUSES.includes(status as AdminSettableSubscriptionStatus)) {
      errors.status = 'Status: choose one of the listed values.';
    } else if (member) {
      const refusal = adjustmentRefusal(list, member.id, status);
      if (refusal) errors.status = refusal;
    }
    const cleanReason = sanitizeUserText(reason ?? '', 'single_line');
    const trimmedReason = cleanReason.status === 'ok' ? cleanReason.text : '';
    if (cleanReason.status === 'invalid_encoding') errors.reason = INVALID_TEXT_ENCODING_MESSAGE;
    else if (!trimmedReason) errors.reason = 'Reason: required for a change made on a member\'s behalf.';
    else if (trimmedReason.length > REASON_MAX) errors.reason = `Reason: at most ${REASON_MAX} characters.`;
    if (!member || Object.keys(errors).length) {
      throw new ValidationError('Some fields need attention.', { fieldErrors: errors });
    }

    // A group-backed list has no subscription to adjust: being in the group is
    // what puts a member on it, so the only honest way to take them off is to
    // remove them from the group.
    if (list.recipient_source === 'group') {
      throw new ValidationError(
        'This list takes its recipients from a group roster. Change the group\'s membership instead.',
      );
    }

    const now = new Date().toISOString();
    let changed = 0;
    transaction(() => {
      const held = heldStatus(slug, member.id);
      const result = held === undefined
        ? mailingListSubscriptions.upsertSubscribed.run(
          `mls_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          now, actorMemberId, now, actorMemberId, slug, member.id, now,
        )
        : mailingLists.adminSetSubscriptionStatus.run(
          status, now, now, actorMemberId, slug, member.id, status,
        );
      changed = result.changes;
      // Nothing moved: the row already carries the status asked for. Recording
      // that as an adjustment would put a change in the ledger that never
      // happened.
      if (changed > 0) {
        appendAuditEntry({
          actionType: 'mailing_list.subscription_adjusted',
          actorType: 'admin',
          actorMemberId,
          entityType: 'mailing_list',
          entityId: slug,
          reasonText: trimmedReason,
          metadata: { memberId: member.id, before: held ?? 'none', after: status },
        });
      }
    });

    return changed > 0
      ? { status: 'adjusted' }
      : { status: 'noop', reason: 'unchanged' };
  },
};
