/**
 * NewsService -- the news feed's items: their creation as a side effect of the
 * platform's own flows, the rules an authored item must meet, and how an item
 * is shaped for display.
 *
 * Owns:
 *   - Automatic items. A flow that publishes something newsworthy (an event
 *     going public, its results' first publication, a public sanctioned
 *     event's cancellation) emits one item through
 *     `emitAutomaticItem`, inside that flow's own transaction. One source
 *     entity yields at most one automatic item of each type, however often
 *     its flow runs: a repeat leaves the first item standing and returns it.
 *     The item keeps the entity it was created for (`source_entity_id`) apart
 *     from the entity it links to, which an administrator may change, so a
 *     moved item neither lets its own entity post again nor blocks another's.
 *   - The wording of the automatic event items (`eventItemText`, kept pure in
 *     its own module so the persona seed words a seeded event's item the same
 *     way): a free event's opening, a sanction grant, the first results, and a
 *     cancellation.
 *     Each names the event, its dates and its location, the organizer's words
 *     escaped so the body renders them exactly as typed. When one of those
 *     facts changes, `rewordEventItems` rewrites the event's items to match,
 *     leaving any title or body an administrator has changed, and the item's
 *     address and publication date, as they are.
 *   - Removal of an entity's items with it: deleting an event deletes the
 *     automatic items created for it, wherever they link now, and every item a
 *     person wrote that links to it. An automatic item created for another
 *     event stays. `recordsOfItemsForEntity` gives what the deletion's audit row
 *     keeps of each, its title and body included, a member's post too.
 *   - The authored-item rules: a title of at most 200 characters, in letters
 *     an address can be made from, and a Markdown body, both required, and a publication date that defaults to
 *     the moment of writing.
 *   - The public address of every item, the blog's included: its publication
 *     date and its title, folded by the one slug rule (`newItemAddress`), an
 *     automatic event item taking the event's name from its hashtag. It is
 *     unique among news items, and for blog posts among one author's, and stays
 *     as it is once the item is public, so a shared link outlives an edit.
 *   - Display shaping: the label (News for an item in IFPA's voice, written by
 *     an administrator or created automatically; Community for a member's
 *     approved post in the feed; Blog, on the administrators' pages only, for
 *     a blog post), and the body rendered from Markdown to HTML. No item
 *     carries a byline: an author who wants their name on a Community post
 *     writes it into the text. The author's own edit of a member post, and
 *     its after-publication review, belong to the broadcast service.
 *   - The public news pages, for any visitor, rendered identically for every
 *     viewer whether signed in or not:
 *       - `/news`, the current UTC year's items, with an empty state when it
 *         has none; `/news/year/:year`, another year's items, which exists only
 *         while that year holds items. Items are listed newest first, each as
 *         a dated item card (date, label, headline, excerpt; an event
 *         item's cover as its thumbnail). An item about an event describes
 *         the event: its dates as the card's date, its registration status
 *         beside the label while it is upcoming, its location and host club
 *         on the meta line, and its description as the excerpt when it has
 *         one and no person wrote the item's text: an announcement, or an
 *         automatic item whose body an administrator changed, gives the
 *         opening of that text; the card carries no hashtag. An item about a
 *         canceled event shows its publication date and its own words, and
 *         nothing of the event. The year navigation links only to
 *         years holding items, the current year by its landing address.
 *       - `/news/{date}_{title}`, one item's page in the detail-page order: an event
 *         item's cover, the label and date, an event item's
 *         media line, the body, the link to the event or the club, and the
 *         back link to the item's year. An item about a canceled event has no
 *         cover, media line or event link, since the event has no public page.
 *       - The home page band: the three newest items, as the year pages'
 *         cards, excerpt and cover included.
 *     An item's own page about an event that is not canceled carries that
 *     event's hashtag, linked to its gallery only while media carries it, and
 *     the event's honoured cover; a
 *     news item has no hashtag or cover of its own. An item about a club
 *     links to the club only while the club's page is public; an archived
 *     club leaves the item standing without the link.
 *
 * Visibility invariant: a hidden item, an item whose publication time has not
 *   arrived, and an item about an event that is not publicly visible appear on
 *   no public surface; such an item's own page is not found. The one exception
 *   is the news that an event is canceled, shown while the event is. One filter
 *   in the statement layer applies it to every public read.
 *
 * Does not own:
 *   - When an item is due. The flow that emits it decides; this service only
 *     records it.
 *   - The member's announcement and its approval, which the broadcast service
 *     owns; an approval with the feed among its places produces the post.
 *   - Blog posts. They share the table and the authored-item rules, but the
 *     blog service owns their pages, and no news surface shows one.
 *   - The administrators' news pages (writing, editing, hiding, restoring and
 *     deleting items), which the admin news service owns, applying the
 *     authored-item rules here.
 *
 * Required patterns:
 *   - `emitAutomaticItem`, `rewordEventItems`, `recordsOfItemsForEntity` and
 *     `deleteItemsForEntity` are synchronous and open no transaction of their own, so they run inside the
 *     caller's: an item never outlives a rolled-back change, and a change never
 *     lands without its item.
 *   - An automatic item is created with no author: it speaks for the platform.
 *     It records the administrator who changes its body, which no page shows;
 *     what makes an item automatic is its type, never a missing author.
 *   - Authored text is cleaned with the shared write-time sanitizer before it
 *     is validated: the title as a single line, the body as Markdown, which
 *     keeps its indentation. The body is stored as written and rendered only
 *     for display, by the news Markdown renderer, which shows raw HTML as text
 *     and renders only web and site links.
 *   - An authored title holds only letters with an a to z form, and a refusal
 *     quotes the words that do not. An automatic item is exempt: it carries its
 *     event's own name.
 *
 * Persistence: `news_items` (insert, the title and body of an automatic event
 *   item, and delete; the public reads), reading the
 *   item's event through `events` and `tags`, and its club through
 *   `clubs_open` and `tags`.
 * Side effects: none of its own; the calling flow writes the audit row for
 *   the act that emitted or removed the item.
 */
import { randomUUID } from 'node:crypto';
import { newsItems } from '../db/db';
import { newsExcerpt, renderNewsMarkdown } from '../lib/newsMarkdown';
import { INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText } from '../lib/textSanitizer';
import type { DatedItemMeta, DatedItemView } from '../types/datedItem';
import type { PageViewModel } from '../types/page';
import { coverPhotoImage, eventCoverPhotos, type CoverPhotoImage, type CoverPhotoView } from './entityCoverPhoto';
import { personLocation } from './countryUtils';
import { eventDateRange, eventStatusBadge, getAdjacentArchiveYears, isEventOver } from './eventListing';
import { eventItemText, type EventNewsFacts, type EventNewsKind } from './eventNewsText';
import { mediaService } from './mediaService';
import { eventNameOfTag, newsAddress } from './newsAddress';
import { NotFoundError, ValidationError } from './serviceErrors';
import { runSqliteRead } from './sqliteRetry';
import { titleAddressRefusal } from './typedTokenRules';

export type NewsType =
  | 'event_published'
  | 'event_results'
  | 'event_canceled'
  | 'club_created'
  | 'club_archived'
  | 'member_honor'
  | 'vote_results'
  | 'announcement'
  | 'community_post'
  | 'blog_post'
  | 'system';

/** The types only the platform's own flows create, one per source entity. */
export type AutomaticNewsType = Exclude<NewsType, 'announcement' | 'community_post' | 'blog_post'>;

type EventAutomaticNewsType = 'event_published' | 'event_results' | 'event_canceled';

/** The wordings an event item of each type can have been created with. An event
 *  is published once, by its opening or by its sanction. */
const EVENT_ITEM_KINDS: Record<EventAutomaticNewsType, readonly EventNewsKind[]> = {
  event_published: ['opened', 'sanctioned'],
  event_results: ['results'],
  event_canceled: ['canceled'],
};

/** An item's label. Blog marks a blog post on the administrators' pages; no
 *  news surface shows a blog post. */
export type NewsLabel = 'News' | 'Community' | 'Blog';

export const NEWS_TITLE_MAX_LENGTH = 200;

/** What an audit row keeps of an item deleted with its entity. */
export interface DeletedNewsItemRecord {
  newsItemId: string;
  newsType: NewsType;
  publishedAt: string;
  entityType: string | null;
  entityId: string | null;
  authorMemberId: string | null;
  title: string;
  body: string;
}

export interface EmitAutomaticItemInput {
  newsType: AutomaticNewsType;
  entityType: string;
  entityId: string;
  title: string;
  body: string;
  publishedAt: string;
  actorId: string;
  nowIso: string;
}

export type EmitAutomaticItemResult =
  | { status: 'created'; newsItemId: string }
  | { status: 'already_held'; newsItemId: string };

export interface AuthoredNewsInput {
  title: unknown;
  body: unknown;
  /** An ISO-8601 instant, a date or date and time with no zone (read as
   *  UTC), or empty for the moment of writing. */
  publishedAt?: unknown;
  /** An item the platform wrote from an event: it carries the event's own name
   *  and details, which may hold letters an address cannot. */
  automatic?: boolean;
}

export interface ValidAuthoredNews {
  title: string;
  body: string;
  publishedAt: string;
}

/** A news item row as a read returns it. */
export interface NewsItemRow {
  id: string;
  news_type: NewsType;
  title: string;
  body: string;
  published_at: string;
  address_slug: string;
}

/** A public read's row: the item, plus the event it is about when it has one. */
export interface PublicNewsItemRow extends NewsItemRow {
  entity_type: string | null;
  entity_id: string | null;
  author_member_id: string | null;
  event_id: string | null;
  event_title: string | null;
  event_description: string | null;
  event_start_date: string | null;
  event_end_date: string | null;
  event_city: string | null;
  event_region: string | null;
  event_country: string | null;
  event_status: string | null;
  event_registration_status: string | null;
  event_registration_deadline: string | null;
  event_time_zone: string | null;
  event_host_club: string | null;
  payment_enabled: number | null;
  competitor_fee_cents: number | null;
  attendee_fee_cents: number | null;
  is_attendee_registration_open: number | null;
  not_held: number | null;
  has_enterable_division: number | null;
  event_tag_normalized: string | null;
  event_tag_display: string | null;
  /** Present only while the club's page is public. */
  club_id: string | null;
  club_tag_normalized: string | null;
}

/** The current year's page and each other year's page: one year's items, newest first. */
export interface NewsYearContent {
  year: number;
  items: DatedItemView[];
}

/** One item's own page. */
export interface NewsItemContent {
  label: NewsLabel;
  dateText: string;
  bodyHtml: string;
  coverPhoto: CoverPhotoImage | null;
  /** The event the item is about, with its hashtag and gallery, or null. */
  event: {
    href: string;
    linkLabel: string;
    hashtag: { display: string; galleryHref: string | null };
    galleryLabel: string;
  } | null;
  /** The club the item is about, while its page is public, or null. */
  club: { href: string; linkLabel: string } | null;
}

export interface NewsItemView {
  id: string;
  title: string;
  label: NewsLabel;
  publishedAt: string;
  bodyHtml: string;
}

export { eventItemText, type EventNewsFacts, type EventNewsKind } from './eventNewsText';

/** An item's own page. A blog post's is the blog service's. */
export function newsItemHref(addressSlug: string): string {
  return `/news/${addressSlug}`;
}

/** A blog post's own page, under its author's name. */
export function blogPostHref(authorSlug: string, addressSlug: string): string {
  return `/blog/${authorSlug}/${addressSlug}`;
}

/**
 * The address a new item takes, or one whose date or title changed before it was
 * public: the first free one for its date and name. Runs inside the transaction
 * that writes it, so no other item can take it between.
 */
export function newItemAddress(item: {
  newsType: NewsType; publishedAt: string; name: string; authorMemberId: string | null; exceptId?: string;
}): string {
  const except = item.exceptId ?? '';
  return newsAddress(item.publishedAt, item.name, (address) => (item.newsType === 'blog_post'
    ? newsItems.blogAddressTaken.get(address, item.authorMemberId, except)
    : newsItems.addressTaken.get(address, except)) !== undefined);
}

function newNewsItemId(): string {
  return `news_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

export function newsLabelFor(newsType: NewsType): NewsLabel {
  if (newsType === 'community_post') return 'Community';
  if (newsType === 'blog_post') return 'Blog';
  return 'News';
}

/** An item the platform's own flow created. Its type says so; an author does
 *  not, since an administrator who changes its body is recorded as one. */
export function isAutomaticNews(newsType: NewsType): newsType is AutomaticNewsType {
  return newsType !== 'announcement' && !isMemberPost(newsType);
}

/** Whether a person wrote the item's text: an announcement, or an automatic
 *  item whose body an administrator changed. */
function isPersonWritten(row: PublicNewsItemRow): boolean {
  return row.news_type === 'announcement' || row.author_member_id !== null;
}

/** Whether an item shows its event's own facts. A canceled event has no public
 *  page, so an item about one shows only its own date and words. */
function showsItsEvent(row: PublicNewsItemRow): boolean {
  return row.event_id !== null && row.event_status !== 'canceled';
}

/** A member's post, Community or blog: the member's words, never edited. */
export function isMemberPost(newsType: NewsType): boolean {
  return newsType === 'community_post' || newsType === 'blog_post';
}

const NEWS_LABEL_CSS_CLASS = 'badge-muted';

export function newsYearOf(iso: string): number {
  return Number(iso.slice(0, 4));
}

/** The address of a year's news: the current year's is the news landing page. */
function newsYearHref(year: number, currentYear: number): string {
  return year === currentYear ? '/news' : `/news/year/${year}`;
}

export function newsDateText(publishedAt: string): string {
  const day = publishedAt.slice(0, 10);
  return eventDateRange(day, day);
}

function stripTagHash(tagNormalized: string): string {
  return tagNormalized.startsWith('#') ? tagNormalized.slice(1) : tagNormalized;
}

function eventHrefFromTag(tagNormalized: string): string {
  return `/events/${stripTagHash(tagNormalized)}`;
}

/**
 * One item as a list entry: its label, headline linking to its page, excerpt,
 * and an event item's cover as the thumbnail. An item about an event describes
 * the event rather than the post: the event's dates in place of the publication
 * date, its registration status beside the label while it is upcoming, its
 * location and host club on the meta line, and its description as the excerpt
 * when it has one, unless a person wrote the item's text. The hashtag is left
 * to the event's own page. An item about a canceled event is a plain entry.
 */
export function toNewsDatedItem(
  row: PublicNewsItemRow,
  opts: { thumbUrl: string | null; nowIso: string },
): DatedItemView {
  const view = newsService.shapeNewsItem(row);
  const meta: DatedItemMeta[] = [];
  const bodyExcerpt = newsExcerpt(row.body);
  let date = newsDateText(row.published_at);
  let status: DatedItemView['status'] = null;
  let excerpt = bodyExcerpt === '' ? null : bodyExcerpt;
  if (showsItsEvent(row) && row.event_start_date && row.event_end_date && row.event_status) {
    date = eventDateRange(row.event_start_date, row.event_end_date);
    const over = isEventOver(
      { status: row.event_status, end_date: row.event_end_date, time_zone: row.event_time_zone }, opts.nowIso,
    );
    if (!over) {
      status = eventStatusBadge({
        status: row.event_status,
        registration_status: row.event_registration_status ?? '',
        registration_deadline: row.event_registration_deadline,
        start_date: row.event_start_date,
        end_date: row.event_end_date,
        time_zone: row.event_time_zone,
        not_held: row.not_held ?? 0,
        is_attendee_registration_open: row.is_attendee_registration_open ?? 0,
        competitor_fee_cents: row.competitor_fee_cents,
        attendee_fee_cents: row.attendee_fee_cents,
        payment_enabled: row.payment_enabled ?? 0,
        has_enterable_division: row.has_enterable_division ?? 0,
      }, opts.nowIso);
    }
    const location = personLocation(row.event_city, row.event_region, row.event_country);
    if (location) meta.push({ text: location.text });
    if (row.event_host_club) meta.push({ text: row.event_host_club });
    const description = row.event_description?.trim() ?? '';
    if (description !== '' && !isPersonWritten(row)) excerpt = description;
  }
  return {
    date,
    title: row.title,
    href: newsItemHref(row.address_slug),
    label: { text: view.label, cssClass: NEWS_LABEL_CSS_CLASS },
    status,
    meta,
    excerpt,
    image: opts.thumbUrl ? { thumbUrl: opts.thumbUrl } : null,
  };
}

/** Every row as a list entry, the event items' covers looked up in one read. */
function toNewsDatedItems(rows: PublicNewsItemRow[], nowIso: string): DatedItemView[] {
  const eventIds = rows.flatMap((r) => (r.event_id && showsItsEvent(r) ? [r.event_id] : []));
  const covers = eventIds.length > 0 ? eventCoverPhotos(eventIds) : new Map<string, CoverPhotoView>();
  return rows.map((row) => toNewsDatedItem(row, {
    thumbUrl: row.event_id ? covers.get(row.event_id)?.thumbUrl ?? null : null,
    nowIso,
  }));
}

const MONTH_WORDS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_WORD = new RegExp(`(?<![a-z])(${MONTH_WORDS.join('|')})`, 'i');
const CLOCK_TIME = /\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[ap]m)?/i;
// The zones the date parser knows by name, with any offset from them, or an
// offset straight after a time of day.
const NAMED_ZONE = /(?<![a-z])(?:utc?|gmt|z|[ecmp][sd]t)(?![a-z])(?:\s*[+-]\d{1,2}(?::?\d{2})?)?/i;
const OFFSET_AFTER_TIME = /(:\d{2}(?:\.\d+)?\s*(?:[ap]m\s*)?)[+-]\d{1,2}(?::?\d{2})?(?!\d)/i;

/** Whether a `YYYY-MM-DD` day is on the calendar. */
function isCalendarDay(day: string): boolean {
  const parsed = Date.parse(`${day}T00:00Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === day;
}

/**
 * Whether a date in words or slashes, given without its time or zone, names a
 * day on the calendar. The parser moves a day its month does not have into the
 * next month, so the month typed is no longer the month read.
 */
function isWrittenCalendarDay(dayText: string): boolean {
  const word = MONTH_WORD.exec(dayText)?.[1].toLowerCase();
  const [first, second] = (dayText.match(/\d+/g) ?? []).map(Number);
  // In figures alone the month comes first, or second after a year.
  const typedMonth = word ? MONTH_WORDS.indexOf(word) + 1 : first > 31 ? second : first;
  return new Date(Date.parse(`${dayText} UTC`)).getUTCMonth() + 1 === typedMonth;
}

/**
 * The instant a typed date names, or null for one that names none: text the
 * parser cannot read, a bare number, or a day not on the calendar. A date, or a
 * date and time, written with no zone is UTC, as every stored time is; the
 * server's own zone never shifts it.
 */
function typedInstant(typed: string): string | null {
  // The parser reads a bare number as a month or a year.
  if (/^[+-]?\d+(?:\.\d+)?$/.test(typed)) return null;
  // A remark in brackets, such as a zone's long name, says nothing the parser reads.
  const text = typed.replace(/\([^)]*\)/g, ' ').trim();
  const zoneless = text.replace(NAMED_ZONE, ' ').replace(OFFSET_AFTER_TIME, '$1');
  const isoDay = /^\d{4}-\d{2}-\d{2}/.exec(text)?.[0];
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}\S*))?$/.exec(text);
  const inUtc = iso ? `${iso[1]}T${iso[2] ?? '00:00'}Z` : `${text} UTC`;
  const parsed = Date.parse(zoneless === text ? inUtc : text);
  if (Number.isNaN(parsed)) return null;
  const isRealDay = isoDay !== undefined
    ? isCalendarDay(isoDay)
    : isWrittenCalendarDay(zoneless.replace(CLOCK_TIME, ' '));
  return isRealDay ? new Date(parsed).toISOString() : null;
}

export const newsService = {
  /**
   * Records the one automatic item for a source entity, or finds the item a
   * previous run of the same flow left. Runs inside the caller's transaction.
   */
  emitAutomaticItem(input: EmitAutomaticItemInput): EmitAutomaticItemResult {
    const id = newNewsItemId();
    // An event may be titled in any script, so its address takes the name in its
    // hashtag, which is always plain letters.
    const eventTag = input.entityType === 'event'
      ? newsItems.eventHashtag.get(input.entityId) as { tag_normalized: string } | undefined
      : undefined;
    const addressName = eventTag ? eventNameOfTag(eventTag.tag_normalized) : input.title;
    const result = newsItems.insertAutomatic.run(
      id, input.nowIso, input.actorId, input.nowIso, input.actorId,
      input.publishedAt, input.newsType, input.title, input.body,
      input.entityType, input.entityId, input.entityId,
      newItemAddress({
        newsType: input.newsType, publishedAt: input.publishedAt, name: addressName, authorMemberId: null,
      }),
    );
    if (result.changes === 1) return { status: 'created', newsItemId: id };
    const existing = newsItems.findAutomatic.get(input.newsType, input.entityId) as { id: string } | undefined;
    if (!existing) {
      throw new Error('automatic news insert was skipped but no item holds its place');
    }
    return { status: 'already_held', newsItemId: existing.id };
  },

  /**
   * Rewords an event's automatic items after its facts change, inside the
   * caller's transaction. A title and a body are judged separately, and each is
   * rewritten only while it still reads exactly as the facts before the change
   * worded it, so an administrator's own words stay.
   */
  rewordEventItems(input: {
    eventId: string; before: EventNewsFacts; after: EventNewsFacts; actorId: string; nowIso: string;
  }): void {
    const rows = newsItems.listAutomaticForEvent.all(input.eventId) as Array<{
      id: string; news_type: EventAutomaticNewsType; title: string; body: string;
    }>;
    for (const row of rows) {
      const wordings = EVENT_ITEM_KINDS[row.news_type].map((kind) => ({
        before: eventItemText(kind, input.before), after: eventItemText(kind, input.after),
      }));
      const title = wordings.find((w) => w.before.title === row.title)?.after.title ?? row.title;
      const body = wordings.find((w) => w.before.body === row.body)?.after.body ?? row.body;
      if (title === row.title && body === row.body) continue;
      newsItems.updateWords.run(title, body, input.nowIso, input.actorId, row.id);
    }
  },

  /**
   * What the audit row of an entity's deletion keeps of each item that goes with
   * it, read before `deleteItemsForEntity` removes them.
   */
  recordsOfItemsForEntity(entityType: string, entityId: string): DeletedNewsItemRecord[] {
    const rows = newsItems.listForDeletedEntity.all(entityId, entityType, entityId) as Array<{
      id: string; news_type: NewsType; published_at: string; entity_type: string | null; entity_id: string | null;
      author_member_id: string | null; title: string; body: string;
    }>;
    return rows.map((row) => ({
      newsItemId: row.id,
      newsType: row.news_type,
      publishedAt: row.published_at,
      entityType: row.entity_type,
      entityId: row.entity_id,
      authorMemberId: row.author_member_id,
      title: row.title,
      body: row.body,
    }));
  },

  /**
   * Deletes the automatic items created for one entity, wherever they link now,
   * and every item a person wrote that links to it. Runs inside the caller's
   * transaction.
   */
  deleteItemsForEntity(entityType: string, entityId: string): number {
    return newsItems.deleteForEntity.run(entityId, entityType, entityId).changes;
  },

  /**
   * Cleans and checks an administrator's or member's item, gathering every
   * field error into one refusal.
   */
  validateAuthoredInput(input: AuthoredNewsInput, nowIso: string): ValidAuthoredNews {
    const fieldErrors: Record<string, string> = {};

    const title = sanitizeUserText(typeof input.title === 'string' ? input.title : '', 'single_line');
    const body = sanitizeUserText(typeof input.body === 'string' ? input.body : '', 'markdown');

    const addressRefusal = input.automatic || title.status === 'invalid_encoding' ? null : titleAddressRefusal(title.text);
    let cleanTitle = '';
    if (title.status === 'invalid_encoding') {
      fieldErrors.title = INVALID_TEXT_ENCODING_MESSAGE;
    } else if (title.text === '') {
      fieldErrors.title = 'Title is required.';
    } else if ([...title.text].length > NEWS_TITLE_MAX_LENGTH) {
      fieldErrors.title = `Title must be ${NEWS_TITLE_MAX_LENGTH} characters or fewer.`;
    } else if (addressRefusal !== null) {
      fieldErrors.title = addressRefusal;
    } else {
      cleanTitle = title.text;
    }

    let cleanBody = '';
    if (body.status === 'invalid_encoding') {
      fieldErrors.body = INVALID_TEXT_ENCODING_MESSAGE;
    } else if (body.text === '') {
      fieldErrors.body = 'Body is required.';
    } else {
      cleanBody = body.text;
    }

    let publishedAt = nowIso;
    const rawDate = typeof input.publishedAt === 'string' ? input.publishedAt.trim() : '';
    if (rawDate !== '') {
      const instant = typedInstant(rawDate);
      if (instant === null) {
        fieldErrors.publishedAt = 'Publish date must be a valid date and time.';
      } else {
        publishedAt = instant;
      }
    }

    if (Object.keys(fieldErrors).length > 0) {
      throw new ValidationError('Some fields need attention.', { fieldErrors });
    }
    return { title: cleanTitle, body: cleanBody, publishedAt };
  },

  /** Shapes one item for display: its label and its rendered body. */
  shapeNewsItem(row: Omit<NewsItemRow, 'address_slug'>): NewsItemView {
    const label = newsLabelFor(row.news_type);
    return {
      id: row.id,
      title: row.title,
      label,
      publishedAt: row.published_at,
      bodyHtml: renderNewsMarkdown(row.body, { memberAuthored: isMemberPost(row.news_type) }),
    };
  },

  /** The year whose news the landing page shows: the current UTC year. */
  currentNewsYear(nowIso: string): number {
    return newsYearOf(nowIso);
  },

  /**
   * The newest public items as list entries for the home page band, drawn as
   * the year pages draw them: date, label, headline, excerpt and an event
   * item's cover.
   */
  listNewestItems(nowIso: string, count: number): DatedItemView[] {
    return runSqliteRead('listNewestNewsItems', () => {
      const rows = newsItems.listPublicNewest.all(nowIso, count) as PublicNewsItemRow[];
      return toNewsDatedItems(rows, nowIso);
    });
  },

  /**
   * A year's news page: the current year's at `/news`, which shows an empty
   * state when it has no items, or another year's, which exists only while it
   * holds items. The year navigation links only to years holding items.
   */
  getNewsYearPage(year: number, nowIso: string): PageViewModel<NewsYearContent> {
    const currentYear = newsYearOf(nowIso);
    if (!Number.isInteger(year) || year < 1000 || year > currentYear) {
      throw new NotFoundError('No news for that year.');
    }
    return runSqliteRead('getNewsYearPage', () => {
      const rows = newsItems.listPublicByYear.all(nowIso, String(year)) as PublicNewsItemRow[];
      const isCurrent = year === currentYear;
      if (rows.length === 0 && !isCurrent) throw new NotFoundError('No news for that year.');

      const yearsHoldingItems = (newsItems.listPublicYears.all(nowIso) as Array<{ year: number }>)
        .map((r) => r.year);
      const navYears = yearsHoldingItems.includes(year) ? yearsHoldingItems : [...yearsHoldingItems, year];
      const { previousYear, nextYear } = getAdjacentArchiveYears(navYears, year);

      const items = toNewsDatedItems(rows, nowIso);

      return {
        seo: isCurrent
          ? { title: 'News', description: 'News from IFPA and posts from the footbag community.' }
          : { title: `${year} News`, description: `News from IFPA and posts from the footbag community in ${year}.` },
        page: isCurrent
          ? {
            sectionKey: 'news',
            pageKey: 'news_index',
            title: 'Footbag News',
            intro: 'News from IFPA and posts from the footbag community.',
          }
          : {
            sectionKey: 'news',
            pageKey: 'news_year',
            title: `Footbag News From ${year}`,
            intro: `News from IFPA and posts from the footbag community in ${year}.`,
          },
        navigation: {
          siblings: {
            previous: previousYear !== null
              ? { label: String(previousYear), href: newsYearHref(previousYear, currentYear) } : undefined,
            next: nextYear !== null
              ? { label: String(nextYear), href: newsYearHref(nextYear, currentYear) } : undefined,
          },
          ...(isCurrent ? {} : { contextLinks: [{ label: 'Back to Footbag News', href: '/news' }] }),
        },
        content: { year, items },
      };
    });
  },

  /**
   * One item's own page, in the detail-page order: an event item's cover, the
   * item's facts, an event item's media line, the body, the link to the event,
   * and the link back to the item's year. An item about a canceled event has
   * no cover, media line or event link.
   */
  getNewsItemPage(addressSlug: string, nowIso: string): PageViewModel<NewsItemContent> {
    return runSqliteRead('getNewsItemPage', () => {
      const row = newsItems.getPublicByAddress.get(addressSlug, nowIso) as PublicNewsItemRow | undefined;
      if (!row) throw new NotFoundError('News item not found.');
      const view = newsService.shapeNewsItem(row);
      const currentYear = newsYearOf(nowIso);
      const itemYear = newsYearOf(row.published_at);

      let event: NewsItemContent['event'] = null;
      let cover: CoverPhotoView | null = null;
      if (row.event_id && showsItsEvent(row) && row.event_tag_normalized && row.event_tag_display) {
        const galleryHref = mediaService.getEntityGalleryHref(row.event_tag_normalized);
        event = {
          href: eventHrefFromTag(row.event_tag_normalized),
          linkLabel: 'View Event',
          hashtag: { display: row.event_tag_display, galleryHref },
          galleryLabel: 'View Event Gallery',
        };
        cover = eventCoverPhotos([row.event_id]).get(row.event_id) ?? null;
      }
      const club: NewsItemContent['club'] = row.club_id && row.club_tag_normalized
        ? { href: `/clubs/${stripTagHash(row.club_tag_normalized)}`, linkLabel: 'View Club' }
        : null;

      const description = newsExcerpt(row.body);
      return {
        seo: {
          title: row.title,
          ...(description !== '' ? { description } : {}),
          ...(cover ? { imageUrl: cover.absoluteDisplayUrl } : {}),
        },
        page: { sectionKey: 'news', pageKey: 'news_item', title: row.title },
        navigation: {
          contextLinks: [itemYear === currentYear
            ? { label: 'Back to Footbag News', href: '/news' }
            : { label: `Back to Footbag News From ${itemYear}`, href: `/news/year/${itemYear}` }],
        },
        content: {
          label: view.label,
          dateText: newsDateText(row.published_at),
          bodyHtml: view.bodyHtml,
          coverPhoto: cover ? coverPhotoImage(cover, row.event_title ?? row.title) : null,
          event,
          club,
        },
      };
    });
  },
};
