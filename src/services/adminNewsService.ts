/**
 * AdminNewsService -- the administrators' news desk: every news item listed,
 * News items written and edited, any item hidden, restored or deleted.
 *
 * Owns:
 *   - The admin news list (`/admin/news`): every item whatever its state,
 *     newest first by publication date, a page at a time, each with its label,
 *     publication time, whether it is public, hidden, still to be published or
 *     not shown because its event is not public,
 *     and whether an administrator wrote it, the platform created it, or a
 *     member posted it.
 *   - Writing a News item (`/admin/news/new`): a title, a Markdown body, an
 *     optional event or club named by its hashtag, and a publication time
 *     that defaults to now. A preview shows the item as it will appear before
 *     anything is saved, with the link to its event or club. The item's public
 *     address is made from its date and title when it is written, and an edit
 *     of an item that was ever public leaves it alone.
 *   - One item's admin page (`/admin/news/:newsId`): a News item's edit form,
 *     with the same preview, or a member's Community post or blog post shown
 *     as written, since its words are the member's and are never edited; and the hide, restore and
 *     delete controls. An automatic item is edited like any other, the event
 *     or club it links to included; what it was created for never changes.
 *   - Hiding an item, which takes it off every public news surface; restoring a
 *     hidden item; and deleting an item permanently, through a confirm page.
 *     Hiding or deleting a member's post takes a mandatory reason, which the
 *     member is emailed; on any other item the reason is optional.
 *
 * Does not own:
 *   - The authored-item rules (title, body, publication time) and display
 *     shaping, which the news service owns and this service applies.
 *   - The public news pages and their visibility filter (news service).
 *   - Creating a Community post or blog post, which a member's approved
 *     announcement does (broadcast service), and the public blog pages (blog
 *     service).
 *
 * Required patterns:
 *   - Every write and its audit row commit in one transaction; a notice to a
 *     member's post's author is queued inside it, so a rolled-back act sends
 *     nothing.
 *   - An edit records each changed field's value before and after, because it
 *     may land on another administrator's item or on one the platform wrote.
 *     An edit that changes nothing writes nothing. A deletion records the
 *     item's title and body, a member's post included, because an appeal is
 *     judged from what was removed.
 *   - Hiding an item already hidden, or restoring one already public, changes
 *     nothing and writes nothing; the item's page shows the state it holds.
 *   - A written item records its administrator as its author, and an automatic
 *     item the administrator who last changed its body. A change of title, date
 *     or link, a hide and a restore record none. No page shows the author.
 *   - An automatic item is exempt from the rule on a title's letters and keeps
 *     its address, both of which follow its event's own name.
 *   - The hashtag field saved as it was shown keeps the item's link as it is,
 *     so a link to something with no hashtag is not lost by saving. So does the
 *     publication time, which the form shows to the minute.
 *
 * Persistence: `news_items` (insert, update, delete, the admin reads), reading
 *   an item's event through `events` and its club through `clubs_all`, and the
 *   hashtag field through `tags`; the preview's link through the public event
 *   and club reads; `audit_entries` (read: whether an item was ever public);
 *   `work_queue_items` (resolve: hiding or deleting a member's post settles
 *   its open after-publication review, but an administrator's hiding of their
 *   own post does not, since nobody else has read it).
 * Side effects: audit `news.item.created`, `.updated`, `.rejected`,
 *   `.restored` and `.deleted`; the `news_post_hidden` and `news_post_deleted`
 *   notices to a Community post's or blog post's member; work-queue resolve.
 */
import { randomUUID } from 'node:crypto';
import { account, clubs, iterateAuditLog, newsItems, publicEvents, transaction, workQueue } from '../db/db';

/** The after-publication review a member's post raises, which deleting the
 *  post, or another administrator's hiding it, settles. */
const MEMBER_POST_REVIEW_TASK_TYPE = 'member_post_review';
import { appendAuditEntry } from './auditService';
import { emailService } from './emailService';
import { normalizeTagToken } from './mediaService';
import { isAutomaticNews, isMemberPost, newItemAddress, newsLabelFor, newsService, type NewsType, type ValidAuthoredNews } from './newsService';
import { NotFoundError, ValidationError } from './serviceErrors';
import { INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText } from '../lib/textSanitizer';
import { resolvePage, shapePagination, type Pagination } from '../lib/pagination';
import type { PageViewModel } from '../types/page';

const LIST_PATH = '/admin/news';
const LIST_PAGE_SIZE = 50;
const REASON_MAX = 500;

/** The form's fields as typed. */
export interface AdminNewsInput {
  title?: string;
  body?: string;
  hashtag?: string;
  publishedAt?: string;
}

interface AdminNewsRow {
  id: string;
  news_type: NewsType;
  title: string;
  body: string;
  published_at: string;
  is_public: number;
  entity_type: string | null;
  entity_id: string | null;
  author_member_id: string | null;
  address_slug: string;
  event_title: string | null;
  event_tag_display: string | null;
  club_name: string | null;
  club_tag_display: string | null;
  event_lets_it_show: number;
}

interface AdminNewsListRow {
  id: string;
  news_type: NewsType;
  title: string;
  published_at: string;
  is_public: number;
  event_lets_it_show: number;
}

export interface AdminNewsListItem {
  title: string;
  href: string;
  label: string;
  publishedText: string;
  stateLabel: string;
  sourceLabel: string;
}

export interface AdminNewsListContent {
  rows: AdminNewsListItem[];
  hasRows: boolean;
  newHref: string;
  pagination: Pagination;
}

export interface AdminNewsFields {
  title: string;
  body: string;
  hashtag: string;
  publishedAt: string;
}

export interface AdminNewsPreview {
  title: string;
  label: string;
  dateText: string;
  bodyHtml: string;
  /** The link the item's own page will carry to its event or club. */
  entityLink: { href: string; label: string } | null;
}

export interface AdminNewsModeration {
  isHidden: boolean;
  hideAction: string;
  restoreAction: string;
  deleteHref: string;
  /** Whether this item is a member's post, which is not taken down unexplained. */
  reasonRequired: boolean;
  reasonValue: string;
  reasonError: string | null;
}

export interface AdminNewsEditContent {
  isNew: boolean;
  /** A News item: the form is shown. A Community post is shown as written. */
  isEditable: boolean;
  formAction: string;
  fields: AdminNewsFields;
  fieldErrors: Record<string, string>;
  errorList: string[];
  saved: boolean;
  preview: AdminNewsPreview | null;
  /** The facts strip of an existing item. */
  facts: { label: string; publishedText: string; stateLabel: string; sourceLabel: string } | null;
  /** A Community post's title and rendered body, shown as written. */
  communityPost: { title: string; bodyHtml: string } | null;
  moderation: AdminNewsModeration | null;
  backHref: string;
}

export interface AdminNewsDeleteContent {
  title: string;
  action: string;
  cancelHref: string;
  reasonRequired: boolean;
  reasonValue: string;
  reasonError: string | null;
}

export interface AdminNewsPageOptions {
  submitted?: AdminNewsInput;
  fieldErrors?: Record<string, string>;
  preview?: AdminNewsPreview | null;
  saved?: boolean;
  reasonValue?: string;
  reasonError?: string;
}

export type AdminNewsWriteResult =
  | { status: 'created'; newsItemId: string }
  | { status: 'updated' }
  | { status: 'unchanged' };

export type AdminNewsStateResult = { status: 'changed' } | { status: 'already_held' };

const NEWS_INSTRUCTIONS = {
  what: 'Write a News item in IFPA\'s voice. It shows no byline.',
  how: 'Write the body in Markdown: headings, emphasis, lists and links. Preview it before saving.',
  headsUp: [
    'A future publish date keeps the item off the public pages until then.',
    'Changes are recorded in the audit log.',
  ],
};

const COMMUNITY_INSTRUCTIONS = {
  what: 'A member\'s approved post. Its words are the member\'s, so it cannot be edited.',
  how: 'Hide it or delete it, with a reason the member receives by email.',
};

function itemHref(id: string): string {
  return `${LIST_PATH}/${id}`;
}

function timeText(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

/** The stored time as the form shows it: UTC, to the minute. */
function timeField(iso: string): string {
  return iso.slice(0, 16).replace('T', ' ');
}

function stateLabel(
  row: { is_public: number; published_at: string; event_lets_it_show: number }, nowIso: string,
): string {
  if (row.is_public !== 1) return 'Hidden';
  if (row.published_at > nowIso) return 'Scheduled';
  return row.event_lets_it_show === 1 ? 'Public' : 'Not shown: its event is not public';
}

function sourceLabel(newsType: NewsType): string {
  if (newsType === 'announcement') return 'Administrator';
  if (isMemberPost(newsType)) return 'Member';
  return 'Automatic';
}

function hashtagOf(row: AdminNewsRow): string {
  return row.event_tag_display ?? row.club_tag_display ?? '';
}

function loadItem(id: string): AdminNewsRow {
  const row = newsItems.getForAdmin.get(id) as AdminNewsRow | undefined;
  if (!row) throw new NotFoundError('News item not found.');
  return row;
}

/**
 * The event or club a typed hashtag names, or none for an empty field. The
 * item's own hashtag, or the empty field of an item whose entity has none,
 * keeps its link as stored.
 */
function resolveHashtag(
  raw: string | undefined,
  item: AdminNewsRow | null,
  fieldErrors: Record<string, string>,
): { entityType: string | null; entityId: string | null } {
  const typed = (raw ?? '').trim();
  const tag = normalizeTagToken(typed);
  const shown = item ? hashtagOf(item) : '';
  const unchanged = typed === shown || (tag !== '' && tag === normalizeTagToken(shown));
  if (item && unchanged) return { entityType: item.entity_type, entityId: item.entity_id };
  if (typed === '') return { entityType: null, entityId: null };
  const found = tag === ''
    ? undefined
    : newsItems.entityByHashtag.get(tag, tag) as { entity_type: string; entity_id: string } | undefined;
  if (!found) {
    fieldErrors.hashtag = 'No event or club carries this hashtag.';
    return { entityType: null, entityId: null };
  }
  return { entityType: found.entity_type, entityId: found.entity_id };
}

interface ValidNewsForm extends ValidAuthoredNews {
  entityType: string | null;
  entityId: string | null;
}

/**
 * Cleans and checks the form of a new item, or of the stored one being edited,
 * gathering every field error into one refusal.
 */
function validateForm(input: AdminNewsInput, nowIso: string, item: AdminNewsRow | null): ValidNewsForm {
  const fieldErrors: Record<string, string> = {};
  let authored: ValidAuthoredNews | null = null;
  try {
    authored = newsService.validateAuthoredInput({
      title: input.title, body: input.body, publishedAt: input.publishedAt,
      automatic: item !== null && isAutomaticNews(item.news_type),
    }, nowIso);
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    Object.assign(fieldErrors, err.fieldErrors ?? {});
  }
  const entity = resolveHashtag(input.hashtag, item, fieldErrors);
  if (authored === null || Object.keys(fieldErrors).length > 0) {
    throw new ValidationError('Some fields need attention.', { fieldErrors });
  }
  // The form shows the stored time to the minute, so the same minute sent back
  // is no change. A blank field asks for now.
  const sameTime = item !== null && (input.publishedAt ?? '').trim() !== ''
    && timeField(authored.publishedAt) === timeField(item.published_at);
  return { ...authored, ...(sameTime ? { publishedAt: item.published_at } : {}), ...entity };
}

/** A member's post is theirs, so taking it down needs a reason to tell them. */
function reasonRequiredFor(row: AdminNewsRow): boolean {
  return isMemberPost(row.news_type);
}

/** The administrator's reason, or null where the item needs none and none was given. */
function validateReason(raw: string | undefined, row: AdminNewsRow): string | null {
  const cleaned = sanitizeUserText(raw ?? '', 'multi_line');
  if (cleaned.status === 'invalid_encoding') {
    throw new ValidationError(INVALID_TEXT_ENCODING_MESSAGE, { fieldErrors: { reason: INVALID_TEXT_ENCODING_MESSAGE } });
  }
  if (cleaned.text === '') {
    if (!reasonRequiredFor(row)) return null;
    throw new ValidationError('A reason is required.', { fieldErrors: { reason: 'A reason is required.' } });
  }
  if ([...cleaned.text].length > REASON_MAX) {
    const message = `The reason must be ${REASON_MAX} characters or fewer.`;
    throw new ValidationError(message, { fieldErrors: { reason: message } });
  }
  return cleaned.text;
}

/**
 * The link the item's own page carries: to its event or club only while that
 * has a public page, so an item about a canceled event or an archived club
 * previews with none.
 */
function entityLinkOf(entityType: string | null, hashtag: string | undefined): AdminNewsPreview['entityLink'] {
  const tag = normalizeTagToken((hashtag ?? '').trim());
  if (tag === '') return null;
  if (entityType === 'event' && publicEvents.getByStandardTag.get(tag)) {
    return { href: `/events/${tag.slice(1)}`, label: 'View Event' };
  }
  if (entityType === 'club' && clubs.getByTagNormalized.get(tag)) {
    return { href: `/clubs/${tag.slice(1)}`, label: 'View Club' };
  }
  return null;
}

function previewOf(v: ValidNewsForm, newsType: NewsType, hashtag: string | undefined): AdminNewsPreview {
  const view = newsService.shapeNewsItem({
    id: '', news_type: newsType, title: v.title, body: v.body, published_at: v.publishedAt,
  });
  return {
    title: v.title, label: view.label, dateText: timeText(v.publishedAt), bodyHtml: view.bodyHtml,
    entityLink: entityLinkOf(v.entityType, hashtag),
  };
}

/**
 * Whether an item was ever public by its publication time, though it may now
 * wait for a later one. An address is remade with every change until then, so
 * one that no longer carries the item's own date was fixed by being public. A
 * move within one day leaves the date matching, and shows in the item's edits:
 * the time it was moved from had already come.
 */
function wasEverPublic(row: AdminNewsRow, nowIso: string): boolean {
  if (row.published_at <= nowIso) return true;
  if (!row.address_slug.startsWith(`${row.published_at.slice(0, 10).replace(/-/g, '_')}_`)) return true;
  const edits = [...iterateAuditLog({ entityType: 'news_item', entityId: row.id, actionType: 'news.item.updated' })];
  return edits.some((edit) => {
    const { changes } = JSON.parse(edit.metadata_json) as { changes?: { publishedAt?: { before: string } } };
    return changes?.publishedAt !== undefined && changes.publishedAt.before <= edit.occurred_at;
  });
}

/** Emails a Community post's or blog post's member about an administrator's
 *  act on it, naming the kind of post and where it was. */
function noticeCommunityMember(
  row: AdminNewsRow,
  act: 'hidden' | 'deleted',
  reason: string | null,
  auditId: string,
): void {
  if (!isMemberPost(row.news_type) || !row.author_member_id || reason === null) return;
  const author = account.findNotificationContactById.get(row.author_member_id) as
    | { display_name: string }
    | undefined;
  if (!author) return;
  const isBlog = row.news_type === 'blog_post';
  const params = {
    memberName: author.display_name,
    postKind: isBlog ? 'blog post' : 'community post',
    placeName: isBlog ? 'the blog' : 'the news feed',
    title: row.title,
    note: reason,
  };
  if (act === 'hidden') {
    emailService.sendActNotice({ template: 'news_post_hidden', params, memberId: row.author_member_id, actId: auditId });
  } else {
    emailService.sendActNotice({ template: 'news_post_deleted', params, memberId: row.author_member_id, actId: auditId });
  }
}

function moderationOf(row: AdminNewsRow, opts: AdminNewsPageOptions): AdminNewsModeration {
  return {
    isHidden: row.is_public !== 1,
    hideAction: `${itemHref(row.id)}/reject`,
    restoreAction: `${itemHref(row.id)}/restore`,
    deleteHref: `${itemHref(row.id)}/delete`,
    reasonRequired: reasonRequiredFor(row),
    reasonValue: opts.reasonValue ?? '',
    reasonError: opts.reasonError ?? null,
  };
}

export const adminNewsService = {
  /** Every item, newest first, a page at a time. */
  getNewsListPage(rawPage: unknown, nowIso: string): PageViewModel<AdminNewsListContent> {
    const total = (newsItems.countForAdmin.get() as { n: number }).n;
    const { page, totalPages } = resolvePage(rawPage, total, LIST_PAGE_SIZE, 'Admin news');
    const rows = (newsItems.listForAdmin.all(LIST_PAGE_SIZE, (page - 1) * LIST_PAGE_SIZE) as AdminNewsListRow[])
      .map((row) => ({
        title: row.title,
        href: itemHref(row.id),
        label: newsLabelFor(row.news_type),
        publishedText: timeText(row.published_at),
        stateLabel: stateLabel(row, nowIso),
        sourceLabel: sourceLabel(row.news_type),
      }));
    return {
      seo: { title: 'News', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_news', title: 'News',
        instructions: {
          what: 'Lists every news item, newest first: the ones administrators write, the ones the site creates for events, and members\' Community posts and blog posts.',
          how: 'Open an item to edit, hide or delete it, or write a new one.',
          headsUp: [
            'Hiding an item takes it off every public page until it is restored.',
            'Changes are recorded in the audit log.',
          ],
        },
      },
      content: {
        rows,
        hasRows: rows.length > 0,
        newHref: `${LIST_PATH}/new`,
        pagination: shapePagination({
          page, totalPages, pageSize: LIST_PAGE_SIZE, total,
          href: (p) => (p > 1 ? `${LIST_PATH}?page=${p}` : LIST_PATH),
        }),
      },
    };
  },

  /** The blank write form, or the form as typed with its preview or errors. */
  getNewPage(opts: AdminNewsPageOptions = {}): PageViewModel<AdminNewsEditContent> {
    const sub = opts.submitted ?? {};
    const fieldErrors = opts.fieldErrors ?? {};
    return {
      seo: { title: 'News', noindex: true },
      page: { sectionKey: 'admin', pageKey: 'admin_news_new', title: 'New News Item', instructions: NEWS_INSTRUCTIONS },
      content: {
        isNew: true,
        isEditable: true,
        formAction: LIST_PATH,
        fields: {
          title: sub.title ?? '', body: sub.body ?? '', hashtag: sub.hashtag ?? '', publishedAt: sub.publishedAt ?? '',
        },
        fieldErrors,
        errorList: Object.values(fieldErrors),
        saved: false,
        preview: opts.preview ?? null,
        facts: null,
        communityPost: null,
        moderation: null,
        backHref: LIST_PATH,
      },
    };
  },

  /**
   * One item's admin page: a News item's edit form, or a Community post as
   * written, with the moderation controls. Null for an unknown id.
   */
  getItemPage(id: string, nowIso: string, opts: AdminNewsPageOptions = {}): PageViewModel<AdminNewsEditContent> | null {
    const row = newsItems.getForAdmin.get(id) as AdminNewsRow | undefined;
    if (!row) return null;
    const isCommunity = isMemberPost(row.news_type);
    const sub = opts.submitted;
    const fieldErrors = opts.fieldErrors ?? {};
    return {
      seo: { title: 'News', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_news_item',
        title: row.news_type === 'blog_post' ? 'Blog Post' : isCommunity ? 'Community Post' : 'Edit News Item',
        instructions: isCommunity ? COMMUNITY_INSTRUCTIONS : NEWS_INSTRUCTIONS,
      },
      content: {
        isNew: false,
        isEditable: !isCommunity,
        formAction: itemHref(row.id),
        fields: {
          title: sub ? (sub.title ?? '') : row.title,
          body: sub ? (sub.body ?? '') : row.body,
          hashtag: sub ? (sub.hashtag ?? '') : hashtagOf(row),
          publishedAt: sub ? (sub.publishedAt ?? '') : timeField(row.published_at),
        },
        fieldErrors,
        errorList: Object.values(fieldErrors),
        saved: opts.saved === true,
        preview: opts.preview ?? null,
        facts: {
          label: newsLabelFor(row.news_type),
          publishedText: timeText(row.published_at),
          stateLabel: stateLabel(row, nowIso),
          sourceLabel: sourceLabel(row.news_type),
        },
        communityPost: isCommunity
          ? { title: row.title, bodyHtml: newsService.shapeNewsItem(row).bodyHtml }
          : null,
        moderation: moderationOf(row, opts),
        backHref: LIST_PATH,
      },
    };
  },

  /** The confirm page before a permanent delete. Null for an unknown id. */
  getDeleteConfirmPage(id: string, opts: { reasonValue?: string; reasonError?: string } = {}): PageViewModel<AdminNewsDeleteContent> | null {
    const row = newsItems.getForAdmin.get(id) as AdminNewsRow | undefined;
    if (!row) return null;
    return {
      seo: { title: 'News', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_news_delete', title: 'Delete News Item',
        instructions: { what: 'Review deleting this item before it happens.' },
      },
      content: {
        title: row.title,
        action: `${itemHref(row.id)}/delete`,
        cancelHref: itemHref(row.id),
        reasonRequired: reasonRequiredFor(row),
        reasonValue: opts.reasonValue ?? '',
        reasonError: opts.reasonError ?? null,
      },
    };
  },

  /** Checks a new item's form and shapes its preview; saves nothing. */
  previewNewItem(input: AdminNewsInput, nowIso: string): AdminNewsPreview {
    return previewOf(validateForm(input, nowIso, null), 'announcement', input.hashtag);
  },

  /** Checks an edit's form and shapes its preview; saves nothing. */
  previewItemEdit(id: string, input: AdminNewsInput, nowIso: string): AdminNewsPreview {
    const row = loadItem(id);
    if (isMemberPost(row.news_type)) throw new NotFoundError('A member\'s post is not edited.');
    return previewOf(validateForm(input, nowIso, row), row.news_type, input.hashtag);
  },

  /** Writes a News item in IFPA's voice, its administrator recorded as author. */
  createItem(input: AdminNewsInput, actorMemberId: string, nowIso: string): AdminNewsWriteResult {
    const v = validateForm(input, nowIso, null);
    const id = `news_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    transaction(() => {
      const address = newItemAddress({
        newsType: 'announcement', publishedAt: v.publishedAt, name: v.title, authorMemberId: actorMemberId,
      });
      newsItems.insertAuthored.run(
        id, nowIso, actorMemberId, nowIso, actorMemberId,
        v.publishedAt, 'announcement', v.title, v.body, v.entityType, v.entityId, actorMemberId, address,
      );
      appendAuditEntry({
        actionType: 'news.item.created',
        actorType: 'admin',
        actorMemberId,
        entityType: 'news_item',
        entityId: id,
        metadata: { publishedAt: v.publishedAt, entityType: v.entityType, entityId: v.entityId },
      });
    });
    return { status: 'created', newsItemId: id };
  },

  /**
   * Saves an edit to a News item, recording each changed field before and
   * after. A Community post is never edited. An automatic item records the
   * administrator who changes its body.
   */
  updateItem(id: string, input: AdminNewsInput, actorMemberId: string, nowIso: string): AdminNewsWriteResult {
    const row = loadItem(id);
    if (isMemberPost(row.news_type)) throw new NotFoundError('A member\'s post is not edited.');
    const automatic = isAutomaticNews(row.news_type);
    const v = validateForm(input, nowIso, row);
    const authorMemberId = automatic && v.body !== row.body ? actorMemberId : row.author_member_id;

    const changes: Record<string, { before: string | null; after: string | null }> = {};
    const mark = (field: string, before: string | null, after: string | null) => {
      if (before !== after) changes[field] = { before, after };
    };
    mark('title', row.title, v.title);
    mark('body', row.body, v.body);
    mark('publishedAt', row.published_at, v.publishedAt);
    mark('entityType', row.entity_type, v.entityType);
    mark('entityId', row.entity_id, v.entityId);
    if (Object.keys(changes).length === 0) return { status: 'unchanged' };
    // Keyed by field, not inside `changes`: a member's audit history finds an
    // entry only where their id is the value of a key that holds member ids.
    const authorChange = authorMemberId === row.author_member_id ? {} : {
      before: { authorMemberId: row.author_member_id }, after: { authorMemberId },
    };

    transaction(() => {
      // An item still to be published follows its new date and title; one that has
      // been public keeps its address, so links already shared go on working. So
      // does an automatic item, whose address is its event's and not its title's.
      const address = !automatic && !wasEverPublic(row, nowIso)
        ? newItemAddress({
          newsType: row.news_type, publishedAt: v.publishedAt, name: v.title,
          authorMemberId: row.author_member_id, exceptId: id,
        })
        : row.address_slug;
      newsItems.updateContent.run(
        v.title, v.body, v.publishedAt, v.entityType, v.entityId, authorMemberId, address, nowIso, actorMemberId, id,
      );
      appendAuditEntry({
        actionType: 'news.item.updated',
        actorType: 'admin',
        actorMemberId,
        entityType: 'news_item',
        entityId: id,
        metadata: { newsType: row.news_type, changes, ...authorChange },
      });
    });
    return { status: 'updated' };
  },

  /** Hides an item from every public news surface. A member's post needs a reason. */
  hideItem(id: string, rawReason: string | undefined, actorMemberId: string, nowIso: string): AdminNewsStateResult {
    const row = loadItem(id);
    const reason = validateReason(rawReason, row);
    if (row.is_public !== 1) return { status: 'already_held' };
    transaction(() => {
      newsItems.setPublic.run(0, nowIso, actorMemberId, id, 0);
      // Hiding is the review's outcome, so the post's open review closes with it.
      // An administrator cannot clear the review of their own post, which they
      // could restore unread, so hiding it leaves the review for another.
      if (row.author_member_id !== actorMemberId) {
        workQueue.resolveOpenByEntity.run(
          nowIso, actorMemberId, 'hidden', 'Closed: an administrator hid the post.',
          nowIso, actorMemberId, MEMBER_POST_REVIEW_TASK_TYPE, 'news_item', id,
        );
      }
      const auditId = appendAuditEntry({
        actionType: 'news.item.rejected',
        actorType: 'admin',
        actorMemberId,
        entityType: 'news_item',
        entityId: id,
        reasonText: reason,
        metadata: { newsType: row.news_type },
      });
      noticeCommunityMember(row, 'hidden', reason, auditId);
    });
    return { status: 'changed' };
  },

  /** Shows a hidden item again. */
  restoreItem(id: string, actorMemberId: string, nowIso: string): AdminNewsStateResult {
    const row = loadItem(id);
    if (row.is_public === 1) return { status: 'already_held' };
    transaction(() => {
      newsItems.setPublic.run(1, nowIso, actorMemberId, id, 1);
      appendAuditEntry({
        actionType: 'news.item.restored',
        actorType: 'admin',
        actorMemberId,
        entityType: 'news_item',
        entityId: id,
        metadata: { newsType: row.news_type },
      });
    });
    return { status: 'changed' };
  },

  /**
   * Deletes an item permanently. A member's post needs a reason. A Community
   * post's announcement loses its link to the post through the foreign key.
   */
  deleteItem(id: string, rawReason: string | undefined, actorMemberId: string): void {
    const row = loadItem(id);
    const reason = validateReason(rawReason, row);
    transaction(() => {
      // Deleting is the review's outcome, so the post's open review closes with
      // it, the administrator's own post included: nothing is left to read.
      const nowIso = new Date().toISOString();
      workQueue.resolveOpenByEntity.run(
        nowIso, actorMemberId, 'deleted', 'Closed: an administrator deleted the post.',
        nowIso, actorMemberId, MEMBER_POST_REVIEW_TASK_TYPE, 'news_item', id,
      );
      newsItems.deleteById.run(id);
      const auditId = appendAuditEntry({
        actionType: 'news.item.deleted',
        actorType: 'admin',
        actorMemberId,
        entityType: 'news_item',
        entityId: id,
        reasonText: reason,
        metadata: {
          newsType: row.news_type,
          publishedAt: row.published_at,
          entityType: row.entity_type,
          entityId: row.entity_id,
          authorMemberId: row.author_member_id,
          // Kept for a member's post too: the member may appeal, and the
          // administrator who hears it has only this to judge from.
          title: row.title,
          body: row.body,
        },
      });
      noticeCommunityMember(row, 'deleted', reason, auditId);
    });
  },
};
