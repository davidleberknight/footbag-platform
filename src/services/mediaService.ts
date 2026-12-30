/**
 * MediaGalleryService -- public media page shaping for the /media URL space.
 *
 * (Implementation file is `mediaService.ts`. Member/curator media WRITES live
 * in `curatorMediaService.ts`; the avatar sub-service lives in
 * `avatarService.ts` via the factory `createAvatarService`.)
 *
 * Owns:
 *   - /media hub page read (collection cards: the browse card, then one card
 *     per sport whose hashtag at least one live item carries, leading to the
 *     sport's collection page where one exists and to its hashtag browse page
 *     otherwise; then the Member galleries card, linking to the
 *     member-galleries list page). Curated galleries have no hub card: each is
 *     reached through its sport's page. A member viewer also gets a Share Your
 *     Media card after the Member galleries card: the upload form for a member holding Tier 1
 *     benefits, the Tier 1 benefit text and upgrade link otherwise; a visitor
 *     or a registrant still onboarding never sees it
 *   - /media/member-galleries and /media/curated-galleries list page reads
 *     (member-owned named galleries, and the system member's named galleries,
 *     each with at least one matching item, newest matching upload first,
 *     paged with `?page=` at the shared page size, excluding the auto-default
 *     Personal Gallery; a page past the last is not found). Both are shaped by
 *     one helper, so their order, paging and entries match; only the member
 *     list carries an owner line. The curated list leaves out a gallery whose
 *     hashtags include all of another listed curated gallery's, since it can
 *     only hold part of that gallery's items; it stays reachable at its URL.
 *     The curated list is linked from no visitor page and left out of the
 *     sitemap; it stays reachable at its URL.
 *     The Member galleries hub card appears on the same has-items
 *     rule. Every gallery's item count and newest matching upload are read in
 *     one statement per list (`listNamedGallerySummariesByOwnerKind`), never
 *     per gallery
 *   - Profile Media section view-model (getMemberProfileMedia, consumed by
 *     memberService): the member's named galleries as link cards plus a view-all
 *     link, not an inline thumbnail grid
 *   - Gallery covers on those two lists' cards and as the named-gallery page's
 *     share image (`seo.imageUrl`, absolute from `config.publicBaseUrl`): the
 *     gallery's chosen cover while it is still one of its photos, otherwise its
 *     newest photo, none when it shows no photo. Read in one statement for the
 *     galleries a page shows (`listGalleryCovers`), never per gallery
 *   - The gallery link on an event, club or player page (getEntityGalleryHref,
 *     consumed by eventService, clubService, historyService and memberService):
 *     the link to the ad-hoc gallery of that page's one hashtag, locking the
 *     hashtag as the gallery's context, decided by a one-row existence read
 *     with no total and no items shown on the page; null when nothing carries it
 *   - /media/:galleryId named-gallery page read (tag-AND membership), paged
 *     over its whole matching set with `?page=` like browse. Its editable
 *     filter prefills the gallery's topic criteria as removable include chips and
 *     submits to /media/browse, so refining or broadening the initial set
 *     happens on the dynamic surface; the owner `#by_*` criterion stays a
 *     locked context tag.
 *   - /media/:galleryId/:mediaId named-gallery item-detail read (one item with
 *     prev/next over the gallery's whole ordered set and a back link to the
 *     gallery)
 *   - /media/item/:mediaId standalone item-detail read: the same viewer reached
 *     from any tag-query surface (browse, profile, teaching). The `?tag=` /
 *     `?exclude=` / `?sort=` context rebuilds the ordered set so prev/next walk
 *     it; with no resolvable context (or an item no longer in the set) it
 *     renders a single item with no pager and a `?back=` return link. Both
 *     item-detail pages link the item's external URL once it is validated, and
 *     both carry their own address in the report form, so a report returns to
 *     the place the item was opened from. `getRefusedReportPage` draws that
 *     same page again for a refused report, with the form open.
 *   - Item-detail prev/next wrap modulo the ordered set (next past the end
 *     returns to the first item, previous before the start to the last); a
 *     one-item set hides the pager. Every list surface (named gallery, browse,
 *     profile preview, teaching examples) emits an in-site `itemHref` so a tile
 *     click opens the viewer rather than a raw media-store file.
 *   - /media/browse read, in two states. The landing carries the site's one
 *     hashtag index: Popular Tags, the recent-events and tutorials highlight,
 *     and the alphabetical All Tags list, all shaped by HashtagDiscoveryService
 *     and nested here as `content.hashtagIndex`. The results state is the
 *     paginated outcome of an on-the-fly tag query.
 *   - /media/freestyle-tutorials: permanent 301 redirect to /freestyle/media,
 *     where the freestyle media surface lives (registered before
 *     /media/:galleryId so the literal path matches first)
 *
 * Does not own:
 *   - Any media or gallery write: uploads, edits, deletes, gallery
 *     management, tagging (CuratorMediaService)
 *   - Tag stats recomputation (HashtagDiscoveryService.rebuildTagStats, run via
 *     OperationsPlatformService)
 *   - S3 lifecycle management
 *
 * Required patterns:
 *   - Read-only: no persistence writes, no audit rows, no outbox enqueues.
 *   - Named-gallery and browse page reads filter `moderation_status = 'active'` and
 *     `is_avatar = 0`; default ordering follows `member_galleries.sort_order`.
 *   - Every paged media surface (browse results, named gallery, member-galleries
 *     and curated-galleries lists) reads its page size from the `media_page_size` config key, shapes
 *     one pagination block (numbered links with first, last and gaps, "Page X
 *     of Y") through `shapePagination`, and treats a page past the last as not
 *     found. Browse results and named galleries add the large-result notice
 *     above the grid whenever the set spans more than one page, and from page 2
 *     the tab title ends "(page X of Y)". A browse result's tab title names what
 *     selects it (uploader name or hashtags, then "without" and any excluded
 *     ones), so no two results share a title. Each sets `seo.canonicalPath` to the
 *     address its pager gives the current page, so every page and every hashtag
 *     result names itself as canonical. Item-detail prev/next locate the item
 *     in the whole ordered set, never in a capped window.
 *   - A hashtag query is resolved in one place, `resolveTagQuery`, for the
 *     results page, its filter and the item opened from it: every hashtag asked
 *     for is one group that must match, and a set or style word's group holds
 *     every hashtag that names it. A hashtag no media carries empties the result
 *     and is named on the page.
 *   - `/media/browse` accepts repeatable `?tag=` and `?exclude=`, normalized to
 *     `#<lowercase>`, deduplicated; include wins over same-token exclude. Mode is
 *     `browse` (form pane only) when no token resolves, otherwise `results`
 *     (form + paginated tile grid); pagination prev/next reproduce the canonical
 *     repeated-arg form.
 *   - Results mode carries an editable tag filter (`content.filter`): one no-JS
 *     GET form whose controls all defer to a single "Apply Hashtag Filters"
 *     submit. Active include and exclude tags prefill two space-separated text
 *     fields that progressively enhance into chip tokenizers with autocomplete;
 *     co-occurring tags (minus active / `#by_*`) are
 *     quick-add submit chips; a locked context tag is read-only with a hidden
 *     input. Common controls lead and the rarer exclude field sits in a
 *     collapsed disclosure, which `hasExcludeTags` renders open whenever an
 *     exclusion is in force so the control behind the current set is never
 *     hidden. On submit the controller folds the whole state into one canonical
 *     shareable URL via `canonicalFilterPath` and redirects (PRG), so the
 *     service owns every URL and the controller stays thin.
 *   - Browse results and a named gallery render one shared set header
 *     (`content.setHeader`), because they are the same query model with
 *     different seeds. A set whose only include criterion is one member's
 *     uploader tag, with nothing excluded, is headed by that member's display
 *     name instead of a tag query, on browse and on their Personal Gallery; a
 *     gallery somebody named keeps its own name whatever it holds. An unresolvable
 *     `#by_*` (deleted or purged member) falls back to the query header rather
 *     than naming anyone. Otherwise the header's `byMember` chip lifts from any
 *     `#by_<slug>` criterion, linked to that member's public gallery, so the
 *     prose reads "by *Member Name*"; on a named gallery the owner's name leads
 *     to their profile instead when the viewer can open it.
 *   - Viewer-aware shaping (`viewer: ViewerContext`): the member-galleries list
 *     and the identity set header link a member's display name to their member
 *     profile when the viewer can open it (`personHref`): a member viewer
 *     always, and everyone when the member is an honoree, whose profile is
 *     public. A registrant still onboarding reads these pages as a signed-out
 *     visitor does; the name shows unlinked otherwise. Any other `#by_*` chip is a different control and
 *     links to that member's public gallery, for every viewer, so a signed-out
 *     visitor never meets a dead name. The item viewer's uploader credit carries
 *     the uploader's badges on the same principle: the membership tier and
 *     Active Player status are member-visible and render for a member viewer
 *     only, while Hall of Fame, Big Add Posse and Board are public wherever the
 *     member appears and render for everyone. Both are read from
 *     `member_membership_status_current` and `members_active` in the same lookup
 *     that resolves the `#by_<slug>` display name, so the credit costs no extra
 *     query. The item viewer's own-item and reporting controls read the
 *     viewer's identity only for a member viewer; a registrant still onboarding
 *     is shaped exactly as a signed-out visitor. The owner holding Tier 1
 *     benefits is offered Edit This Item (`ownerEditHref`), whose form leads
 *     on to the delete; an owner without them, whom that form refuses, is
 *     offered Delete This Item (`ownerDeleteHref`) in its place.
 *   - Share reports: the item pages and the named-gallery page take the share
 *     outcome the controller consumed from the flash, and show it once
 *     (`notices`): on an item page only to its owner and only when the report
 *     is about that item, with the item's hashtags and the owner's galleries it
 *     shows in, worked out at render from each gallery's include and exclude
 *     hashtags; on a gallery page when the report names that gallery. The
 *     outcome arrives as an argument, so the read stays read-only.
 *   - Player credits on the item viewer: each `#player_<slug>` tag that names a
 *     member (by slug, from `members_onboarded`) or exactly one canonical
 *     historical person (by folded name, from `historical_persons`) becomes a
 *     credit naming that person, and the tag stays among the chips. A member
 *     viewer follows the credit to the person's page, and everyone follows an
 *     honoree's to their profile; for any other member a signed-out visitor
 *     goes to the public counterpart, a record's history page or a member's
 *     player gallery, so the link never lands on a member-only profile.
 *
 * Service shape: singleton object (storage adapter used only to construct
 * read URLs).
 */
import { trickDisplayName } from '../lib/trickDisplayName';
import {
  CuratorGalleryRow,
  CuratorSlotMediaRow,
  FhNamedGalleryTagRow,
  GallerySortOrder,
  countGalleryItemsByCriteria,
  countGalleryItemsByTagGroups,
  listGalleryCovers,
  media,
  queryCooccurringTags,
  queryCuratorMediaTags,
  queryGalleryItemsByCriteria,
  queryGalleryItemsByTagGroups,
  queryGalleryItemsByCriteriaGrouped,
  queryGalleryItemNeighbours,
  queryTagGroupItemNeighbours,
  queryRecentCommunityMedia,
  queryMemberDisplayNamesBySlugs,
  mediaPlayerCredits,
  type PlayerCreditPersonRow,
  queryStyleTermTagIds,
  queryTagIdsByNormalized,
  resolveTrickTags,
} from '../db/db';
import { tierBadgeShort } from './membershipTieringService';
import { getMediaStorageAdapter } from '../adapters/mediaStorageAdapter';
import { config } from '../config/env';
import { isSafePath } from '../lib/safePath';
import { runSqliteRead } from './sqliteRetry';
import { readIntConfig } from './configReader';
import { hasTier1Benefits } from './tierPredicates';
import { buildTierBenefitNotice } from './tierBenefitNotice';
import { NotFoundError } from './serviceErrors';
import {
  type PageLink,
  type Pagination,
  resolvePage as resolveSharedPage,
  shapePagination as shapeSharedPagination,
} from '../lib/pagination';
import {
  UPLOADER_TAG_PREFIX, foldedTagsLine, getDefaultCuratorMediaService, parseTagList,
} from './curatorMediaService';
import type { ShareOutcome } from '../lib/flashCookie';
import { PLAYER_TAG_PREFIX, slugifyForTag, typedTag } from './slugify';
import { personHref } from './personLink';
import { buildMediaFlagBlock, type MediaFlagBlockViewModel, type RefusedReport } from './mediaModerationService';
import { PageViewModel } from '../types/page';
import { VideoMedia, expandVideoFromMediaItem } from './videoMedia';
import { isLinkOnlyPlatform, videoPlatformLabel } from '../lib/videoPlatforms';
import {
  hashtagDiscoveryService,
  tagToBrowseHref,
  type HashtagIndexContent,
} from './hashtagDiscoveryService';
import {
  RELATED_SPORTS_HASHTAG,
  SPORT_LABELS,
  sportHashtag,
  type SportCategory,
} from './sportCategories';
import { FOUNDATIONS_SECTION_ID, FREESTYLE_MEDIA_STRUCTURE } from '../content/freestyleMedia';
import { TRICKS_MOSAIC, mosaicClipFilename, type MosaicAtom } from '../content/freestyleTricksMosaic';

// Items per page on every paged media surface, an administrator-tunable value
// kept inside a range the grid lays out well; out-of-range values fall back to
// the nearest bound.
export const DEFAULT_MEDIA_PAGE_SIZE = 24;
const MIN_MEDIA_PAGE_SIZE = 12;
const MAX_MEDIA_PAGE_SIZE = 96;

export function mediaPageSize(): number {
  const n = readIntConfig('media_page_size', DEFAULT_MEDIA_PAGE_SIZE);
  return Math.min(MAX_MEDIA_PAGE_SIZE, Math.max(MIN_MEDIA_PAGE_SIZE, n));
}

export type { PageLink };

function resolvePage(rawPage: unknown, total: number, pageSize: number): { page: number; totalPages: number } {
  return resolveSharedPage(rawPage, total, pageSize, 'media');
}

// The shared pager block plus the notice a multi-page hashtag result carries.
function shapePagination(args: {
  page: number;
  totalPages: number;
  pageSize: number;
  total: number;
  href: (p: number) => string;
  withLargeSetNotice: boolean;
}): GalleryPagination {
  const shared = shapeSharedPagination(args);
  return {
    ...shared,
    largeSetNotice: args.withLargeSetNotice && shared.isMultiPage
      ? `This is a large result set: ${args.total.toLocaleString('en-US')} items on ${args.totalPages} pages. To narrow it, add more hashtags to include or exclude in the hashtag filters.`
      : null,
  };
}

// The tab title of a paged page: unchanged on the first page, and from page 2
// carrying the position so a screen-reader user knows the page changed.
function pagedTitle(title: string, pagination: GalleryPagination): string {
  return pagination.page > 1 ? `${title} (page ${pagination.page} of ${pagination.totalPages})` : title;
}

// The tab title of one hashtag result: each result is a page of its own with
// its own canonical, so its title names what selects it (the uploader's name
// for a `#by_*` tag, the hashtags otherwise, then any excluded ones), or two
// results would read as duplicates to a search engine.
function resultTabTitle(chips: { byMember: TagChip | null; criteriaTags: TagChip[]; excludeTags: TagChip[] }): string {
  const include = [chips.byMember, ...chips.criteriaTags]
    .filter((c): c is TagChip => c !== null)
    .map((c) => c.display);
  const exclude = chips.excludeTags.map((c) => c.display);
  return ['Browse Media', ...include, ...(exclude.length > 0 ? ['without', ...exclude] : [])].join(' ');
}

// Chip-shape for tag rendering: each tag display string carries an
// optional href. `#by_<slug>` chips render the member's display name
// (e.g. "Jane Doe") instead of the raw tag, linked to that member's
// public gallery (the `#by_<slug>` browse view), the same for every
// viewer. Slugs that don't resolve to an active, non-purged member
// fall back to the raw `#by_<slug>` tag string.
// Other tag namespaces have no destination page; they get null hrefs
// and render plain with the raw tag string.
export interface TagChip {
  display: string;
  href: string | null;
}

export interface ViewerContext {
  // True for a viewer who is a member: signed in with onboarding complete. A
  // registrant still onboarding passes false, because every member enhancement
  // this flag unlocks (profile links, member-visible badges) is closed to them.
  authenticated: boolean;
  // Who the viewer is, supplied only by the surfaces that offer a control bound
  // to the viewer's own identity: the two item-page routes and the hub's Share
  // Your Media card. Every other media surface shapes the same for every
  // signed-in reader and passes neither. Read only when `authenticated` is
  // true: a registrant still onboarding carries a session identity but is
  // offered no control bound to it.
  memberId?: string | null;
  slug?: string | null;
}

/** Standing behind an uploader credit. The tier and Active Player halves are
 *  for signed-in readers; the honours are public wherever the member appears,
 *  so they carry no viewer condition. */
interface MemberBadges {
  tierBadge: string | null;
  isActivePlayer: boolean;
  isHof: boolean;
  isBap: boolean;
  isBoard: boolean;
}

// One read resolves both halves of a `#by_<slug>` tag: the display name every
// surface renders, and the membership standing only the item viewer's uploader
// credit renders. Keeping them in one lookup means the credit costs no extra
// query.
function collectMemberInfoForByTags(tagDisplays: string[]): {
  names: Map<string, string>;
  badges: Map<string, MemberBadges>;
} {
  const slugs = new Set<string>();
  for (const t of tagDisplays) {
    if (t.startsWith(UPLOADER_TAG_PREFIX)) slugs.add(t.slice(UPLOADER_TAG_PREFIX.length));
  }
  if (slugs.size === 0) return { names: new Map(), badges: new Map() };
  const rows = queryMemberDisplayNamesBySlugs([...slugs]);
  return {
    names: new Map(rows.map((r) => [r.slug, r.display_name])),
    badges: new Map(rows.map((r) => [r.slug, {
      tierBadge: tierBadgeShort(r.tier_status),
      isActivePlayer: r.is_active_player === 1,
      isHof: r.is_hof === 1,
      isBap: r.is_bap === 1,
      isBoard: r.is_board === 1,
    }])),
  };
}

// `buildOtherHref`, when supplied, sets the chip href for non-`#by_*`
// tags. Hero criteria/exclude callers omit it so chips render as plain.
// Item-tile callers pass `tagToBrowseHref` so each chip links to the
// on-the-fly /media/browse view for that tag.
//
// A `#by_<slug>` tag renders the member's display name linked to that member's
// public per-uploader gallery (the `#by_<slug>` browse view), the same for every
// viewer. Member galleries are public; the member profile (which is signed-in
// only) is deliberately not the target here, so a logged-out visitor still has a
// working "more from this uploader" link rather than a dead name.
function shapeTagChip(
  display: string,
  viewer: ViewerContext,
  memberNamesBySlug: Map<string, string>,
  buildOtherHref?: () => string,
): TagChip {
  if (display.startsWith(UPLOADER_TAG_PREFIX)) {
    const slug = display.slice(UPLOADER_TAG_PREFIX.length);
    const memberName = memberNamesBySlug.get(slug);
    if (memberName) {
      return {
        display: memberName,
        href: tagToBrowseHref(display),
      };
    }
  }
  return { display, href: buildOtherHref ? buildOtherHref() : null };
}

// The person each `#player_<slug>` tag credits. A member is matched by their
// own slug first, since that is the token their player tag carries; any slug
// left over is matched against canonical historical records by folded name, and
// a slug two records share credits nobody rather than guessing. An honoree's
// credit leads everyone to their profile. Any other member's profile is for
// members, so an anonymous viewer is sent to the public counterpart instead: a
// record's history page, or a member's player gallery.
function resolvePlayerCredits(tagDisplays: string[], viewer: ViewerContext): TagChip[] {
  const playerTags = tagDisplays.filter((t) => t.toLowerCase().startsWith(PLAYER_TAG_PREFIX));
  if (playerTags.length === 0) return [];
  const slugOf = (t: string) => t.slice(PLAYER_TAG_PREFIX.length).toLowerCase();

  const members = new Map(
    queryMemberDisplayNamesBySlugs([...new Set(playerTags.map(slugOf))])
      .map((r) => [r.slug.toLowerCase(), { name: r.display_name, isHonoree: r.is_hof === 1 || r.is_bap === 1 }]),
  );
  const unmatched = playerTags.map(slugOf).filter((s) => !members.has(s));
  const persons = new Map<string, PlayerCreditPersonRow[]>();
  if (unmatched.length > 0) {
    const wanted = new Set(unmatched);
    for (const p of mediaPlayerCredits.listCanonicalPersons.all() as PlayerCreditPersonRow[]) {
      const slug = slugifyForTag(p.person_name);
      if (!wanted.has(slug)) continue;
      persons.set(slug, [...(persons.get(slug) ?? []), p]);
    }
  }

  const linkViewer = { isMember: viewer.authenticated };
  const credits: TagChip[] = [];
  for (const tag of playerTags) {
    const slug = slugOf(tag);
    const member = members.get(slug);
    if (member) {
      credits.push({
        display: member.name,
        href: personHref(linkViewer, {
          memberSlug: slug, memberIsHonoree: member.isHonoree, personId: null, personHasPublicPage: null,
        }) ?? tagToBrowseHref(tag),
      });
      continue;
    }
    const matches = persons.get(slug) ?? [];
    if (matches.length !== 1) continue;
    const p = matches[0];
    // A record holding only a name has no page, so the credit leads to the
    // media featuring the player instead, as a member credit does when signed out.
    const pageHref = personHref(linkViewer, {
      memberSlug: p.linked_member_slug,
      memberIsHonoree: p.linked_is_honoree,
      personId: p.has_page === 1 ? p.person_id : null,
      // Only canonical records are matched, and every one of those is public.
      personHasPublicPage: true,
    });
    credits.push({
      display: p.person_name,
      href: pageHref ?? tagToBrowseHref(tag),
    });
  }
  return credits;
}

// Splits raw criterion/exclude tag rows into the prose-attribution
// chip (`byMember`) and the remaining hashtag chips. A `#by_<slug>`
// criterion that resolves to an active member is lifted into
// `byMember` so the template can render "by <Name>" prose; an
// unresolved `#by_*` stays in `criteriaTags` as the raw tag.
// `#by_*` tags in the exclude list are stripped defensively
// (validateTags rejects them on input, so this is belt-and-braces).
function shapeGalleryChips(
  tagRows: { tag_display: string }[],
  excludeTagRows: { tag_display: string }[],
  viewer: ViewerContext,
  memberNamesBySlug: Map<string, string>,
): { byMember: TagChip | null; criteriaTags: TagChip[]; excludeTags: TagChip[] } {
  let byMember: TagChip | null = null;
  const criteriaTags: TagChip[] = [];
  for (const t of tagRows) {
    if (
      byMember === null &&
      t.tag_display.startsWith(UPLOADER_TAG_PREFIX) &&
      memberNamesBySlug.has(t.tag_display.slice(UPLOADER_TAG_PREFIX.length))
    ) {
      byMember = shapeTagChip(t.tag_display, viewer, memberNamesBySlug);
    } else {
      criteriaTags.push(shapeTagChip(t.tag_display, viewer, memberNamesBySlug));
    }
  }
  const excludeTags = excludeTagRows
    .filter((t) => !t.tag_display.startsWith(UPLOADER_TAG_PREFIX))
    .map((t) => shapeTagChip(t.tag_display, viewer, memberNamesBySlug));
  return { byMember, criteriaTags, excludeTags };
}

// Count-and-criteria prose for a set the visitor assembled from hashtags.
export interface SetQueryLine {
  totalItems: number;
  totalItemsNoun: string;
  byMember: TagChip | null;
  criteriaTags: TagChip[];
  excludeTags: TagChip[];
  excludeTagsNoun: string;
}

// The header every set surface renders. Browse results, a named gallery and a
// member's own gallery are the same query with different seeds, so they say
// what the visitor is looking at the same way.
export interface SetHeaderView {
  title: string;
  // The member profile behind an identity heading, when the viewer can open it.
  // Null otherwise, including on every non-identity header.
  titleHref: string | null;
  // One plain line when the set is exactly one member's uploads.
  identityLine: string | null;
  // How many items that member's set holds; null when `query` carries the count.
  countLine: string | null;
  // Count-and-criteria prose otherwise; null when there is nothing to say.
  query: SetQueryLine | null;
}

/**
 * A set is one member's gallery when its only include criterion is that
 * member's uploader tag and nothing is excluded. Three routes reach that set
 * (`?tag=by_<slug>`, `?context=by_<slug>`, and the auto-created personal
 * gallery at its own id), and all three read as that person rather than as a
 * tag query. A gallery somebody named can hold the same set, and keeps the name
 * they gave it (`keepsOwnTitle`).
 *
 * The display name is public, so it heads the page for every viewer; the link
 * to the member profile is added for a member viewer, and for everyone when the
 * member is an honoree, whose profile is public. A named gallery's caller links
 * its owner's name in the query prose the same way. A `#by_*` chip anywhere else
 * links to that member's public gallery, so a signed-out visitor never meets a
 * dead name.
 *
 * A `#by_*` tag whose member does not resolve (soft deleted, or personal data
 * purged) yields no identity at all, and the header falls back to the plain
 * query prose rather than rendering a name the database deliberately withholds.
 */
function shapeSetHeader(args: {
  fallbackTitle: string;
  keepsOwnTitle: boolean;
  includeTagDisplays: string[];
  chips: { byMember: TagChip | null; criteriaTags: TagChip[]; excludeTags: TagChip[] };
  totalItems: number;
  memberNamesBySlug: Map<string, string>;
  memberBadgesBySlug: Map<string, MemberBadges>;
  viewer: ViewerContext;
}): SetHeaderView {
  const { fallbackTitle, includeTagDisplays, chips, totalItems, memberNamesBySlug, memberBadgesBySlug, viewer } = args;
  const totalItemsNoun = totalItems === 1 ? 'item' : 'items';

  const onlyInclude = includeTagDisplays.length === 1 ? includeTagDisplays[0] : null;
  const slug = onlyInclude && onlyInclude.startsWith(UPLOADER_TAG_PREFIX)
    ? onlyInclude.slice(UPLOADER_TAG_PREFIX.length) : null;
  const memberName = slug ? memberNamesBySlug.get(slug) : undefined;

  if (memberName && chips.excludeTags.length === 0 && !args.keepsOwnTitle) {
    const badges = slug ? memberBadgesBySlug.get(slug) : undefined;
    return {
      title: memberName,
      titleHref: personHref({ isMember: viewer.authenticated }, {
        memberSlug: slug, memberIsHonoree: badges?.isHof === true || badges?.isBap === true,
        personId: null, personHasPublicPage: null,
      }),
      identityLine: `Photos and videos uploaded by ${memberName}.`,
      countLine: `Showing ${totalItems} ${totalItemsNoun}.`,
      query: null,
    };
  }

  return {
    title: fallbackTitle,
    titleHref: null,
    identityLine: null,
    countLine: null,
    query: {
      totalItems,
      totalItemsNoun,
      byMember: chips.byMember,
      criteriaTags: chips.criteriaTags,
      excludeTags: chips.excludeTags,
      excludeTagsNoun: chips.excludeTags.length === 1 ? 'tag' : 'tags',
    },
  };
}

// A resolved ontology cross-link from a media tag to a canonical freestyle page.
export interface MediaDestination {
  kind: 'trick';
  // The word the tile shows before the label, shaped here so the template never
  // derives a label from the raw kind.
  kindLabel: 'Trick';
  label: string;
  href: string;
}

export interface GalleryItem {
  mediaId: string;
  mediaType: 'photo' | 'video';
  caption: string | null;
  // Non-empty image alt text: the caption, or a generic fallback when blank, so
  // a content image is never published with an empty alt.
  alt: string;
  thumbnailUrl: string;     // photo thumb; video tiles read media.thumbnailUrl via the partial
  displayHref: string;      // photo full-size; videos use media.videoUrl via the partial
  // Intrinsic pixel size of the photo, when known, so the viewer can reserve the
  // image's aspect box before it loads and avoid layout shift. Null for videos
  // (the facade carries its own fixed 16/9 box) and for photos with no stored size.
  width: number | null;
  height: number | null;
  uploadedAtIso: string;
  uploadedAtDisplay: string;
  // Per-tile chips: non-`#by_*` link to /media/browse?tag=…; `#by_*` lifts to
  // the member's display name linked to that member's public gallery.
  tags: TagChip[];
  // Ontology cross-links resolved from this item's tags: trick tags (slug or
  // alias) link to the trick page. Deduped by destination, so a tag and its
  // alias pointing at the same page render once. Empty when nothing resolves
  // (unknown/utility tags stay plain, never a broken link).
  destinations: MediaDestination[];
  // Video tiles render a click-to-play facade via partials/video-facade.hbs
  // fed by this canonical shape. Null for photos and for link-only videos.
  media: VideoMedia | null;
  // A link-only video (TikTok, Instagram) is never embedded: its tile shows
  // the platform name in place of a thumbnail, and its item page links out to
  // the post. Null for every other item.
  linkOut: { href: string; label: string; platformLabel: string } | null;
  // Link to the in-site viewer page for this item. Every list surface sets it
  // so a tile always opens the viewer rather than a raw media-store file: the
  // named-gallery context uses `/media/{galleryId}/{mediaId}`; browse, profile,
  // and teaching tiles use `/media/item/{mediaId}` carrying their tag-query (or
  // `?back=`) context so the viewer rebuilds the same ordered set for prev/next.
  itemHref: string | null;
  // True for tiles whose poster carries a burnt-in lower-left caption (the
  // demo-mosaic source clips): the tile masks that corner with a clean
  // trick-name label overlay instead of showing the caption below the image.
  captionMask?: boolean;
}

// The gallery link of an event, club or player page: one link to the gallery
// of the media carrying that page's hashtag (in the media line on an event or
// club page, in the media block on a person's page). The page shows no items
// itself; the gallery holds them. The owning service names the link for the
// kind of gallery it opens.
export interface EntityMediaBlock {
  galleryHref: string;
  buttonLabel: string;
}

// A page's own hashtag, shown in its media line near the top of the page body.
// It links to the hashtag's gallery when media carries it and is a plain token
// otherwise, so presence of media shows the same way on every page that has one.
export interface EntityHashtag {
  display: string;
  galleryHref: string | null;
}

export interface GalleryPagination extends Pagination {
  // The notice above the grid on a multi-page hashtag result; null otherwise.
  largeSetNotice: string | null;
}

// Owner attribution surfaced on hub cards and gallery hero blocks so
// readers can tell who curated each gallery. `isSystem` lets the
// template render "Footbag Hacky" without linking to a member profile
// for the curator account.
export interface GalleryOwner {
  displayName: string;
  slug: string;
  isSystem: boolean;
}

// One media-collection card on the /media hub. A null href is a collection with
// no live destination yet; the hub drops it before rendering, so every card the
// page shows links somewhere. `accent` marks the browse-by-hashtag card, which
// leads the grid with a distinct green treatment at the same card size.
export interface MediaHubCard {
  title: string;
  description: string;
  href: string | null;
  cta: string | null;
  accent?: boolean;
}

// One sport's card in the hub's Watch by Sport row: its title links to the
// sport's collection, so the card needs no button of its own.
export interface MediaHubSportCard {
  title: string;
  description: string;
  href: string;
}

export interface MediaHubContent {
  // The browse-by-hashtag card, which leads the hub.
  browseCard: MediaHubCard;
  // One card per sport that has media, in the hub's sport order; empty when
  // no sport has any, and the row is then not drawn.
  sportCards: MediaHubSportCard[];
  // The gallery-list cards and the member's Share Your Media card, after the
  // sport row; each one shown has a live destination.
  cards: MediaHubCard[];
}

// One named-gallery link card in the profile Media section.
export interface ProfileGalleryCard {
  name: string;
  description: string;
  /** The cover photo's thumbnail; null when the gallery shows no photo. */
  coverThumbUrl: string | null;
  itemCount: number;
  itemCountNoun: string;
  href: string;
}

// The profile Media section: the member's named galleries as link cards plus a
// single "view all media" link. No inline thumbnails. `hasContent` is false when
// the member has neither a named gallery nor any upload, so the caller hides the
// section; an anonymous viewer of a HoF/BAP profile receives this empty shape.
export interface ProfileMediaView {
  galleries: ProfileGalleryCard[];
  allMediaHref: string | null;
  hasContent: boolean;
}

// One row on a gallery list page (/media/member-galleries or
// /media/curated-galleries): a named gallery with its item count. On the
// member list it carries owner attribution: the display name always, and
// `ownerHref`, the owner's profile link, only for a member viewer (member
// profiles are not visitor-visible). On the curated list every gallery is the
// system member's, so both are null and no owner line renders.
export interface NamedGalleryListItem {
  id: string;
  name: string;
  description: string;
  /** The cover photo's thumbnail; null when the gallery shows no photo. */
  coverThumbUrl: string | null;
  itemCount: number;
  itemCountNoun: string;
  href: string;
  ownerDisplayName: string | null;
  ownerHref: string | null;
}

export interface NamedGalleryListContent {
  galleries: NamedGalleryListItem[];
  hasGalleries: boolean;
  /** Shown in place of the grid when no gallery of this kind has an item. */
  emptyText: string;
  pagination: GalleryPagination;
}

// One folder in the Freestyle Media section. Only a folder whose backing
// gallery has items is listed; an empty or unseeded one is left off until it
// has content, so the page never offers a folder it cannot open.
export interface FreestyleMediaFolderView {
  label: string;
  // The card's button label, "Watch" plus the card's own title, so each
  // button names the folder it opens and no two buttons share a label.
  watchLabel: string;
  description: string;
  itemCount: number;
  href: string;
}

// One section of the Freestyle Media page: an optional heading plus its folders.
// A null heading renders the folders as top-level cards.
export interface FreestyleMediaSectionView {
  heading: string | null;
  folders: FreestyleMediaFolderView[];
}

// The Freestyle Media content model, rendered identically by /freestyle/media
// and reached from the /media hub's single Freestyle card. Both read the shared
// FREESTYLE_MEDIA_STRUCTURE definition, so the two surfaces never diverge.
export interface FreestyleMediaContent {
  sections: FreestyleMediaSectionView[];
  // The Foundations of Freestyle section: the twelve foundational moves' clips,
  // in the landing mosaic's reading order, each linking to its trick page. Null
  // when none of the twelve clips is loaded yet.
  foundations: FreestyleFoundationsView | null;
  // The way through from the curated collections to browsing every freestyle
  // clip by hashtag: the #freestyle gallery, whose filter bar narrows by any
  // other hashtag. Null when no live item carries #freestyle, since a hashtag
  // links only where media carries it.
  browseByHashtag: { label: string; href: string } | null;
}

export interface FreestyleFoundationsView {
  sectionId: string;
  heading: string;
  intro: string;
  tiles: GalleryItem[];
}


// Named-gallery page at /media/<id>: hero with "Named Gallery: <name>"
// + criteria/exclude pill strip, description as a caption paragraph
// below the hero, then a flat item grid in the gallery's sort_order.
// Owner attribution renders in the hero block.
//
// `byMember` is the lifted-out `#by_<slug>` criterion: when a gallery filters
// by a specific member, that chip renders as prose attribution ("by Jane Doe")
// instead of among the hashtag chips. Null when no `#by_*` criterion applies or
// the slug doesn't resolve to an active member (the raw `#by_<slug>` tag then
// stays in criteriaTags).
export interface NamedGalleryHero {
  id: string;
  name: string;
  description: string;
  byMember: TagChip | null;
  criteriaTags: TagChip[];
  excludeTags: TagChip[];
  owner: GalleryOwner;
  externalLinks: Array<{ label: string; url: string }>;
}

export interface NamedGalleryContent {
  gallery: NamedGalleryHero;
  // The shared set header, so a gallery says what it is the same way browse
  // results do. A gallery whose only criterion is one member's uploader tag
  // reads as that person rather than as its stored name.
  setHeader: SetHeaderView;
  items: GalleryItem[];
  totalItems: number;
  // Pre-pluralized nouns so the hero subtitle never counts in the template.
  totalItemsNoun: string;   // 'item' / 'items'
  excludeTagsNoun: string;  // 'tag' / 'tags'
  // The page of the whole matching set this render shows, with its pager and
  // the large-result notice.
  pagination: GalleryPagination;
  // Five site-wide popular tags, shown only when the gallery is empty so the
  // empty state is a teachable moment; absent otherwise.
  popularTags?: BrowseTagChip[];
  // The editable tag filter (an on-the-view refinement that never mutates the
  // saved gallery), or null when the gallery is not worth filtering.
  filter: TagFilterView | null;
  // What the share or save that landed here did, shown once.
  notices: ShareNotices | null;
}

// Single-item viewer rendered by both /media/:galleryId/:mediaId (named-gallery
// context) and /media/item/:mediaId (tag-query / single context). `title` is the
// hero h1: the gallery name when viewed within a named gallery, otherwise the
// item's own title. `itemTitle` is the item's own title rendered as a heading
// directly above the media; it is set only when the hero shows the gallery name
// (so the item title appears exactly once and is never duplicated above and in
// the hero). `position` is the "current of total" marker, present only when the
// pager shows. `backHref`/`backLabel` return to wherever the item was opened
// from. Prev/next walk the context's ordered set and wrap modulo; `showPager` is
// false for a one-item set, hiding the pager. uploadedBy lifts the item's
// `#by_<slug>` tag to a member chip; tags are the item's remaining hashtags.
// The uploader credit on the item viewer: the member chip every viewer sees,
// the honours every viewer sees, and the membership standing only a signed-in
// reader sees. `tierBadge` is null and `isActivePlayer` false for an anonymous
// viewer and for a Tier 0 uploader holding no Active Player status.
export interface UploaderAttribution extends TagChip {
  tierBadge: string | null;
  isActivePlayer: boolean;
  isHof: boolean;
  isBap: boolean;
  isBoard: boolean;
}

export interface MediaItemContent {
  title: string;
  itemTitle: string | null;
  backHref: string;
  backLabel: string;
  item: GalleryItem;
  // Attribution: `uploadedBy` is the member uploader chip (display name linked
  // to that member's public gallery, plus their membership badges for a
  // signed-in reader); `curatedHref`, when set, marks a curated item and links
  // to the full curated collection. They are mutually exclusive.
  uploadedBy: UploaderAttribution | null;
  curatedHref: string | null;
  // One credit per player hashtag that names a member or a canonical
  // historical person, in tag order. The hashtag itself stays among `tags`.
  players: TagChip[];
  tags: TagChip[];
  // The off-site address saved with the item, null until it is validated.
  externalUrl: string | null;
  showPager: boolean;
  position: { current: number; total: number } | null;
  prevHref: string | null;
  nextHref: string | null;
  // The reporting control, shaped by the moderation service, or null where this
  // viewer has no business being offered one.
  flag: MediaFlagBlockViewModel | null;
  // The owner's Edit This Item link: the uploader viewing their own item while
  // holding the Tier 1 benefits the edit form needs; null for anyone else.
  ownerEditHref: string | null;
  // The Delete This Item link, for the uploader the edit form would refuse;
  // null for anyone else, and for an owner who reaches it from that form.
  ownerDeleteHref: string | null;
  // What the share or save that landed here did, shown once above the item.
  notices: ShareNotices | null;
}

/**
 * The report of a share or a save on the page it landed on, one tone each:
 * what happened, what already held, and what was refused. Each is a list of
 * sentences, empty when that tone has nothing to say.
 */
export interface ShareNotices {
  success: string[];
  info: string[];
  refusal: string[];
}

function joinedList(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')}, ${names[names.length - 1]}`;
}

/**
 * The owner's named galleries an item shows in, worked out from each gallery's
 * include and exclude hashtags against the item's own, as the gallery itself
 * decides at request time. The Personal Gallery is left out: every share lands
 * there, so naming it says nothing, and "your galleries" everywhere else means
 * the named ones.
 */
function galleriesShowingItem(ownerMemberId: string, itemTagsNormalized: Set<string>): string[] {
  return getDefaultCuratorMediaService().listGalleriesForOwner(ownerMemberId)
    .filter((g) => !g.isDefault
      && g.criteriaTags.length > 0
      && g.criteriaTags.every((t) => itemTagsNormalized.has(t.toLowerCase()))
      && !g.excludeTags.some((t) => itemTagsNormalized.has(t.toLowerCase())))
    .map((g) => g.name);
}

function refusalLines(outcome: ShareOutcome): string[] {
  return outcome.rejected.map((r) => {
    const reason = r.reason.replace(/\.$/, '');
    return r.filename ? `Not shared: ${r.filename}: ${reason}.` : `Not shared: ${reason}.`;
  });
}

function itemShareNotices(
  outcome: ShareOutcome,
  ownerMemberId: string,
  itemTags: { display: string; normalized: string }[],
): ShareNotices {
  const many = outcome.count > 1;
  const success: string[] = [];
  const info: string[] = [];
  if (outcome.saved) success.push('Saved.');
  else success.push(many ? `Shared ${outcome.count} photos.` : 'Shared.');
  success.push(`${many ? 'Their' : 'Its'} hashtags: ${itemTags.map((t) => t.display).join(' ')}.`);
  const showsIn = galleriesShowingItem(ownerMemberId, new Set(itemTags.map((t) => t.normalized)));
  if (showsIn.length > 0) {
    success.push(`${many ? 'They show' : 'It shows'} in your galleries: ${joinedList(showsIn)}.`);
  }
  if (outcome.gallery?.created) {
    success.push(`Gallery ${outcome.gallery.name} saved, at /media/${outcome.gallery.id}.`);
  } else if (outcome.gallery) {
    info.push(`You already have a gallery named ${outcome.gallery.name} with these hashtags.`);
  }
  const foldLine = foldedTagsLine(outcome.folded);
  if (foldLine) success.push(foldLine);
  return { success, info, refusal: refusalLines(outcome) };
}

function galleryShareNotices(outcome: ShareOutcome): ShareNotices {
  const success: string[] = [];
  const info: string[] = [];
  const g = outcome.gallery!;
  if (outcome.saved) {
    success.push('Saved.');
  } else if (g.created) {
    success.push(`Gallery ${g.name} saved. It shows everything you share that carries ${g.tags.join(' ')}.`);
  } else {
    info.push(`You already have a gallery named ${g.name} with these hashtags.`);
  }
  const foldLine = foldedTagsLine(outcome.folded);
  if (foldLine && success.length > 0) success.push(foldLine);
  return { success, info, refusal: refusalLines(outcome) };
}

// Request inputs for the standalone /media/item/:mediaId viewer. `rawTags` /
// `rawExcludes` are the normalized-on-the-way-in tag-query context; `rawSort`
// selects the ordered-set order; `rawBack` is a no-context return path, used
// only when no tag context resolves (validated as a safe in-site path).
export interface MediaItemArgs {
  mediaId: string;
  rawContext?: string[];
  rawTags: string[];
  rawExcludes: string[];
  rawSort: unknown;
  rawBack: unknown;
}

// /media/browse: the on-the-fly tag browse + temp gallery surface. Not a
// named-gallery URL bookmark (no `member_galleries` row). Two render modes:
//
//   mode === 'browse'  → form pane only, no results pane. Bare /media/browse
//                        and submitted-but-unresolved-tags both land here.
//   mode === 'results' → form pane + results pane. At least one criteria
//                        token resolved to a `tags` row.
//
// `formIncludeText` / `formExcludeText` are the space-joined echo of what
// the user submitted (after normalization), so the form re-fills correctly.
// `unresolvedTokens` lists submitted criteria tokens that no live media carries, so
// the page can name what emptied the result without 404-ing the URL.
export interface MediaBrowseArgs {
  rawTags: string[];
  rawExcludes: string[];
  rawContext?: string[];
  rawPage: unknown;
}

export interface BrowseTagChip {
  display: string;
  normalized: string;
  href: string;
}

export interface MediaBrowseContent {
  mode: 'browse' | 'results';
  // Pre-shaped so the template never compares the raw mode code.
  isResultsMode: boolean;
  // Pre-pluralized nouns for the results hero subtitle.
  totalItemsNoun: string;
  excludeTagsNoun: string;
  formIncludeText: string;
  formExcludeText: string;
  unresolvedTokens: string[];
  byMember: TagChip | null;
  criteriaTags: TagChip[];
  excludeTags: TagChip[];
  items: GalleryItem[];
  totalItems: number;
  pagination: GalleryPagination | null;
  // The five-chip nudge under an empty result set. Absent in browse mode, where
  // the hashtag index below is the discovery surface.
  popularTags?: BrowseTagChip[];
  // The hashtag index the landing renders: popular tags, the recent-events and
  // tutorials highlight, and the alphabetical community index. Null in results
  // mode, where the visitor has already chosen what to look at.
  hashtagIndex: HashtagIndexContent | null;
  // The shared set header, so results say what they are the same way a named
  // gallery does. Null on the landing, which is not a set.
  setHeader: SetHeaderView | null;
  // The editable tag filter, present in results mode. The viewer removes an
  // active tag (each chip's `removeHref`), adds a free-text tag via the add
  // form, or clicks a co-occurring suggestion. Null in browse mode, where the
  // search form is the entry point.
  filter: TagFilterView | null;
}

// One locked (owner-scoping `#by_*`) tag in the filter bar, shown as a read-only
// label the visitor cannot edit; preserved across a submit via `contextInputs`.
export interface FilterChip {
  display: string;
}

// One co-occurring tag offered beneath the filter as a clickable chip that adds
// itself to the include field. `value` is the hash-stripped token. The chip
// carries no count: a number inside a control is noise.
export interface SuggestionChip {
  display: string;
  value: string;
}

// The editable tag filter shared by every dynamic gallery surface. The service
// owns all filtering; the template renders one no-JS GET form whose controls all
// defer to a single "Apply hashtag filters" submit. The active include/exclude
// tags (a named gallery's topic criteria plus any visitor refinement) prefill two
// chip-input fields (`includeText` / `excludeText`, space-separated hashtags,
// each with its '#') that progressively enhance into tokenizers with autocomplete and are
// fully editable/removable; `suggestions` are context-aware co-occurring tags
// offered as click-to-add chips; `contextChips` / `contextInputs` carry only the
// locked owner-scoping `#by_*` tag. `addAction` is the form's GET target.
//
// Excluding is the rarer intent, so the exclude field sits inside a collapsed
// disclosure beneath the everyday controls. `hasExcludeTags` opens that
// disclosure on render, so an exclusion already in force is never hidden from
// the visitor who set it.
export interface TagFilterView {
  contextChips: FilterChip[];
  contextInputs: { name: string; value: string }[];
  includeText: string;
  excludeText: string;
  hasExcludeTags: boolean;
  suggestions: SuggestionChip[];
  addAction: string;
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function formatUploadedAt(iso: string): string {
  const datePart = iso.slice(0, 10);
  const [year, mm, dd] = datePart.split('-');
  const month = parseInt(mm, 10);
  const day = parseInt(dd, 10);
  if (!month || !day) return year ?? iso;
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

// Normalize a tag display to its slug body: drop a leading '#', lowercase, and
// fold hyphens to underscores (media tags and trick slugs are underscore-form).
function tagBody(display: string): string {
  return display.replace(/^#/, '').toLowerCase().replace(/-/g, '_');
}

// Resolve every item's tags to their trick pages, deduped per item by href, in
// one batched DB query across all items on the page. A tag that names no trick
// resolves to nothing and stays a plain tag.
function attachDestinations(items: GalleryItem[]): void {
  if (items.length === 0) return;
  const candidateBodies = new Set<string>();
  for (const it of items) for (const t of it.tags) candidateBodies.add(tagBody(t.display));
  const trickByBody = new Map<string, { canonicalSlug: string; canonicalName: string }>();
  for (const r of resolveTrickTags([...candidateBodies])) {
    if (!trickByBody.has(r.matched)) trickByBody.set(r.matched, { canonicalSlug: r.canonicalSlug, canonicalName: r.canonicalName });
  }
  for (const it of items) {
    const dests: MediaDestination[] = [];
    const seen = new Set<string>();
    for (const t of it.tags) {
      const body = tagBody(t.display);
      const trick = trickByBody.get(body);
      if (trick) {
        const href = `/freestyle/tricks/${trick.canonicalSlug}`;
        if (!seen.has(href)) { dests.push({ kind: 'trick', kindLabel: 'Trick', label: trickDisplayName(trick.canonicalName), href }); seen.add(href); }
      }
    }
    it.destinations = dests;
  }
}

function shapeItem(
  row: CuratorGalleryRow,
  tags: TagChip[],
  constructURL: (key: string) => string,
): GalleryItem {
  let thumbnailUrl: string;
  let displayHref: string;
  let media: VideoMedia | null = null;
  let linkOut: GalleryItem['linkOut'] = null;

  if (row.media_type === 'video' && isLinkOnlyPlatform(row.video_platform) && row.video_url) {
    const platformLabel = videoPlatformLabel(row.video_platform);
    linkOut = { href: row.video_url, label: `Watch on ${platformLabel}`, platformLabel };
    thumbnailUrl = '';
    displayHref = row.video_url;
  } else if (row.media_type === 'video') {
    media = expandVideoFromMediaItem(row, {
      constructURL,
      videoTitle: row.caption ?? '',
    });
    thumbnailUrl = media?.thumbnailUrl ?? '';
    displayHref = media?.videoUrl ?? '';
  } else {
    thumbnailUrl = row.s3_key_thumb ? constructURL(row.s3_key_thumb) : '';
    displayHref = row.s3_key_display ? constructURL(row.s3_key_display) : '';
  }

  const caption = row.caption?.trim();
  return {
    mediaId: row.id,
    mediaType: row.media_type,
    caption: row.caption,
    alt: caption && caption.length > 0 ? caption : 'Footbag media',
    thumbnailUrl,
    displayHref,
    width: row.media_type === 'photo' ? row.width_px : null,
    height: row.media_type === 'photo' ? row.height_px : null,
    uploadedAtIso: row.uploaded_at,
    uploadedAtDisplay: formatUploadedAt(row.uploaded_at),
    tags,
    destinations: [],   // resolved in a batch by attachDestinations()
    media,
    linkOut,
    itemHref: null,
  };
}

interface NamedGalleryWithOwnerRow {
  id: string;
  name: string;
  description: string;
  sort_order: 'upload_desc' | 'upload_asc' | 'caption_asc';
  owner_member_id: string;
  is_system: number;
  owner_display_name: string | null;
  owner_slug: string | null;
}

function shapeOwner(row: NamedGalleryWithOwnerRow): GalleryOwner {
  return {
    displayName: row.owner_display_name ?? 'Unknown',
    slug: row.owner_slug ?? '',
    isSystem: row.is_system === 1,
  };
}

// The thumbnail address of the photo that stands for each listed gallery: its
// chosen cover while that is still one of its photos, otherwise its newest.
// Read in one statement for the whole list, never per gallery; a gallery
// showing no photo is absent from the map.
function galleryCoverThumbUrls(galleryIds: string[]): Map<string, string> {
  if (galleryIds.length === 0) return new Map();
  const adapter = getMediaStorageAdapter();
  return new Map(
    listGalleryCovers(galleryIds).map((c) => [c.gallery_id, adapter.constructURL(c.s3_key_thumb)]),
  );
}

// The named galleries of one owner kind (member-owned, or the system member's
// curated galleries) that hold at least one matching item, by the same
// tag-AND match their pages render, newest matching upload first. Membership
// is computed at request time, so a gallery can be empty at creation and again
// later when its items are deleted or retagged; an empty one is absent. One
// statement for every gallery, never one per gallery.
interface NamedGallerySummaryRow {
  id: string;
  name: string;
  description: string;
  created_at: string;
  owner_slug: string;
  owner_display_name: string;
  /** 1 when the owner is an honoree, whose profile everyone can open. */
  owner_is_honoree: number;
  item_count: number;
  latest_uploaded_at: string;
}
type GalleryOwnerKind = 'member' | 'curated';
function namedGallerySummaries(kind: GalleryOwnerKind): NamedGallerySummaryRow[] {
  return media.listNamedGallerySummariesByOwnerKind.all(kind === 'curated' ? 1 : 0) as NamedGallerySummaryRow[];
}

// A gallery holds the items carrying all of its hashtags and none of its
// excluded ones. So a gallery whose hashtags include all of another listed
// gallery's, and which excludes at least what that gallery excludes, can only
// ever hold part of that gallery's items: the individual-shred era galleries
// within Individual Shred Videos. The curated list shows the wider gallery
// alone, so it does not repeat the same clips; each part stays reachable at
// its own URL. Galleries with identical hashtags are both kept.
function withoutPartGalleries(rows: NamedGallerySummaryRow[]): NamedGallerySummaryRow[] {
  const criteria = new Map(rows.map((row) => {
    const tags = media.listGalleryTagSetsNormalized.all(row.id, row.id) as
      Array<{ kind: 'criteria' | 'exclude'; tag_normalized: string }>;
    const of = (kind: string) => new Set(tags.filter((t) => t.kind === kind).map((t) => t.tag_normalized));
    return [row.id, { include: of('criteria'), exclude: of('exclude') }];
  }));
  const holdsAll = (outer: Set<string>, inner: Set<string>) => [...inner].every((t) => outer.has(t));
  return rows.filter((part) => {
    const p = criteria.get(part.id)!;
    return !rows.some((whole) => {
      if (whole.id === part.id) return false;
      const w = criteria.get(whole.id)!;
      return p.include.size > w.include.size && holdsAll(p.include, w.include) && holdsAll(p.exclude, w.exclude);
    });
  });
}

// One gallery list page, member or curated: the same order, paging, covers and
// entry layout, so the two lists cannot drift apart. A gallery with no matching
// items offers a visitor nothing, so it is left off the list; it stays
// reachable at its own URL and reappears once an item matches. The rest order
// by their newest matching upload, newest first, so a gallery that just gained
// an item rises and an abandoned one sinks; the gallery id breaks ties so the
// order, and so every page boundary, is stable. `owner` is null on the curated
// list, whose galleries all belong to the system member and carry no owner line.
function shapeGalleryListPage(opts: {
  rows: NamedGallerySummaryRow[];
  rawPage: unknown;
  basePath: string;
  title: string;
  intro: string;
  pageKey: string;
  emptyText: string;
  owner: { href: (row: NamedGallerySummaryRow) => string | null } | null;
}): PageViewModel<NamedGalleryListContent> {
  const total = opts.rows.length;
  const pageSize = mediaPageSize();
  const { page, totalPages } = resolvePage(opts.rawPage, total, pageSize);
  // A list of galleries has no hashtag filter to narrow with, so it pages
  // without the large-result notice.
  const pageHref = (p: number) => (p === 1 ? opts.basePath : `${opts.basePath}?page=${p}`);
  const pagination = shapePagination({
    page,
    totalPages,
    pageSize,
    total,
    href: pageHref,
    withLargeSetNotice: false,
  });

  const offset = (page - 1) * pageSize;
  const pageRows = opts.rows.slice(offset, offset + pageSize);
  // Covers only for the galleries this page shows.
  const covers = galleryCoverThumbUrls(pageRows.map((g) => g.id));
  const galleries: NamedGalleryListItem[] = pageRows.map((g) => {
    const itemCount = g.item_count;
    return {
      id: g.id,
      name: g.name,
      description: g.description,
      coverThumbUrl: covers.get(g.id) ?? null,
      itemCount,
      itemCountNoun: itemCount === 1 ? 'item' : 'items',
      href: `/media/${g.id}`,
      ownerDisplayName: opts.owner == null ? null : g.owner_display_name,
      ownerHref: opts.owner == null ? null : opts.owner.href(g),
    };
  });
  return {
    seo: { title: pagedTitle(opts.title, pagination), canonicalPath: pageHref(page) },
    page: {
      sectionKey: 'media',
      pageKey: opts.pageKey,
      title: opts.title,
      intro: opts.intro,
    },
    content: { galleries, hasGalleries: galleries.length > 0, emptyText: opts.emptyText, pagination },
  };
}

// Upper bound on resolved include/exclude tags carried into the standalone item
// viewer. The viewer route is public; each tag adds a query placeholder, so the
// list is bounded. Overflow is
// dropped, so an overlong link still opens its item.
const ITEM_CONTEXT_TAG_CAP = 12;

// A gallery is a query over media items. The item viewer takes that query as a
// context so it can rebuild the same ordered set the tile was clicked in:
//   named  — a stored member_galleries row (criteria/exclude/sort from the DB)
//   query  — an ad-hoc tag query carried in the URL (browse, profile)
//   single — no rebuildable set: one item, no pager, a caller-supplied back link
type GalleryContext =
  | { kind: 'named'; galleryId: string }
  | {
      kind: 'query';
      contextNormalized: string[];
      includeNormalized: string[];
      excludeNormalized: string[];
      sort: GallerySortOrder;
    }
  | { kind: 'single'; backHref: string; backLabel: string; pageHref: string };

function sanitizeSort(raw: unknown): GallerySortOrder {
  return raw === 'upload_asc' || raw === 'caption_asc' ? raw : 'upload_desc';
}

// The hero h1 for the standalone viewer, which has no gallery name to show.
function titleFor(row: CuratorGalleryRow): string {
  const caption = row.caption?.trim();
  return caption && caption.length > 0 ? caption : 'Media';
}

// Re-encode a tag-query context onto the standalone viewer URL so the set the
// user clicked into is byte-identical to the set the viewer rebuilds. Context
// tokens stay `?context=`, so a locked uploader hashtag is still locked on the
// way back. The default sort is omitted so the common browse link stays `?tag=…`.
function buildItemContextQueryString(
  contextNormalized: string[],
  includeNormalized: string[],
  excludeNormalized: string[],
  sort: GallerySortOrder,
): string {
  const base = [
    buildContextQueryString(contextNormalized),
    buildBrowseQueryString(includeNormalized, excludeNormalized),
  ].filter((s) => s.length > 0).join('&');
  if (sort === 'upload_desc') return base;
  const sortParam = `sort=${encodeURIComponent(sort)}`;
  return base.length > 0 ? `${base}&${sortParam}` : sortParam;
}

interface ResolvedItemSet {
  row: PublicItemRow;                  // the requested item
  position: number;                    // its 1-based place in the ordered set
  total: number;                       // the set size; 1 hides the pager
  prevId: string;                      // wraps from the first item to the last
  nextId: string;                      // wraps from the last item to the first
  encodeItemHref: (id: string) => string;
  pageHref: string;                    // this item's page, with the place it was opened from
  backHref: string;
  backLabel: string;
  // The collection the item is being viewed within: the named gallery's name,
  // or null when there is no collection (a tag-query/single view). Drives the
  // hero: when set, the hero shows the collection and the item's own title sits
  // as a heading directly above the media; when null, the hero is the item's
  // own title (and no separate heading, so the title is never shown twice).
  collectionTitle: string | null;
}

/** One item with the external URL its item page links to, null until checked. */
type PublicItemRow = CuratorGalleryRow & { external_url: string | null };

function loadPublicItem(mediaId: string): PublicItemRow {
  const row = media.getPublicMediaItemById.get(mediaId) as PublicItemRow | undefined;
  if (!row) {
    throw new NotFoundError(`media item ${mediaId} not found`);
  }
  return row;
}

// The one-item fallback: the item shows on its own with no pager. Used by the
// single context, and when a query context cannot locate the item in its set
// (it no longer carries the criteria).
function singleItemSet(mediaId: string, backHref: string, backLabel: string, pageHref: string): ResolvedItemSet {
  const row = loadPublicItem(mediaId);
  return {
    row,
    position: 1,
    total: 1,
    prevId: mediaId,
    nextId: mediaId,
    encodeItemHref: (id) => `/media/item/${encodeURIComponent(id)}`,
    pageHref,
    backHref,
    backLabel,
    collectionTitle: null,
  };
}

function resolveItemSet(ctx: GalleryContext, mediaId: string): ResolvedItemSet {
  if (ctx.kind === 'single') {
    return singleItemSet(mediaId, ctx.backHref, ctx.backLabel, ctx.pageHref);
  }

  if (ctx.kind === 'named') {
    const gallery = media.getNamedGalleryById.get(ctx.galleryId) as
      | NamedGalleryWithOwnerRow
      | undefined;
    if (!gallery) {
      throw new NotFoundError(`gallery ${ctx.galleryId} not found`);
    }
    const tagIds = (media.listFhNamedGalleryTags.all(ctx.galleryId) as FhNamedGalleryTagRow[]).map((t) => t.id);
    const excludeTagIds = (media.listFhNamedGalleryExcludeTags.all(ctx.galleryId) as FhNamedGalleryTagRow[])
      .map((t) => t.id);
    // The whole ordered set the gallery pages through, so prev/next follow the
    // gallery's sort to every item. A named-gallery item URL asserts
    // membership, so an item not in the set is a genuine 404.
    const place = queryGalleryItemNeighbours(tagIds, gallery.sort_order, excludeTagIds, mediaId);
    if (!place) {
      throw new NotFoundError(`item ${mediaId} not found in gallery ${ctx.galleryId}`);
    }
    const gid = encodeURIComponent(gallery.id);
    const encodeItemHref = (id: string) => `/media/${gid}/${encodeURIComponent(id)}`;
    return {
      row: loadPublicItem(mediaId),
      ...place,
      encodeItemHref,
      pageHref: encodeItemHref(mediaId),
      backHref: `/media/${gid}`,
      backLabel: 'Back to Gallery',
      collectionTitle: gallery.name,
    };
  }

  // kind === 'query'
  const { contextNormalized, includeNormalized, excludeNormalized, sort } = ctx;
  const browseBack = buildFilterPath('/media/browse', contextNormalized, includeNormalized, excludeNormalized);
  const { groups, excludeTagIds } = resolveTagQuery(contextNormalized, includeNormalized, excludeNormalized);
  const place = queryTagGroupItemNeighbours(groups, sort, excludeTagIds, mediaId);
  const ctxQuery = buildItemContextQueryString(contextNormalized, includeNormalized, excludeNormalized, sort);
  const encodeItemHref = (id: string) => `/media/item/${encodeURIComponent(id)}?${ctxQuery}`;
  if (!place) {
    // The query matches nothing, or the item no longer carries what it asks for:
    // the tile was just rendered, so never dead-end; show it on its own, back to
    // results.
    return singleItemSet(mediaId, browseBack, 'Back to Results', encodeItemHref(mediaId));
  }
  return {
    row: loadPublicItem(mediaId),
    ...place,
    encodeItemHref,
    pageHref: encodeItemHref(mediaId),
    backHref: browseBack,
    backLabel: 'Back to Results',
    collectionTitle: null,
  };
}

// The place an item page's own address says it was opened from: a gallery, or a
// hashtag query or return link. Null for anything that is not a page of this item.
function itemPlaceFromHref(
  href: unknown, mediaId: string,
): { kind: 'named'; galleryId: string } | { kind: 'item'; args: MediaItemArgs } | null {
  if (!isSafePath(href)) return null;
  let segments: string[];
  let query: URLSearchParams;
  try {
    const url = new URL(href, config.publicBaseUrl);
    segments = url.pathname.split('/').slice(1).map(decodeURIComponent);
    query = url.searchParams;
  } catch {
    return null;
  }
  const [section, place, id] = segments;
  if (segments.length !== 3 || section !== 'media' || id !== mediaId) return null;
  if (place !== 'item') return { kind: 'named', galleryId: place };
  const tags = (name: string) => query.getAll(name).flatMap(parseTagList);
  return {
    kind: 'item',
    args: {
      mediaId,
      rawContext: tags('context'),
      rawTags: tags('tag'),
      rawExcludes: tags('exclude'),
      rawSort: query.get('sort') ?? undefined,
      rawBack: query.get('back') ?? undefined,
    },
  };
}

// Shapes one item-viewer page for any context. Computes prev/next once, wrapping
// modulo the ordered set; lifts the item's `#by_<slug>` tag to an uploader chip
// linked to that member's gallery, lifts `#curated` to a curated-collection
// attribution, and renders the remaining hashtags as browseable chips.
// The twelve Foundations of Freestyle clips, found by file name. The landing
// mosaic's atom list owns their membership and order, never a hashtag; a clip
// not loaded yet is left out.
function foundationClips(): Array<{ atom: MosaicAtom; row: CuratorSlotMediaRow }> {
  return TRICKS_MOSAIC.flatMap((atom) => {
    const row = media.getCuratorMediaByFilename.get(mosaicClipFilename(atom.slug)) as
      | CuratorSlotMediaRow
      | undefined;
    return row ? [{ atom, row }] : [];
  });
}

// Shared decision for the caption-correction overlay: an item carries the mask
// when it is one of the Foundations clips, whose burnt-in lower-left caption is
// obsolete. Keyed on the same file-name list that defines the Foundations
// section, so the section and the detail viewer reach the same answer from one
// place, with the clean title always coming from the media record's caption.
function itemCarriesMosaicCaption(mediaId: string): boolean {
  return foundationClips().some((c) => c.row.id === mediaId);
}

// The Foundations of Freestyle section of the Freestyle Media page: each loaded
// clip as the shared gallery tile, in the mosaic's reading order. The poster
// opens the clip in the item viewer, its burnt-in caption masked with the move's
// clean name, and a trick link under it opens that move's page. Null when none
// of the twelve clips is loaded.
function shapeFoundations(): FreestyleFoundationsView | null {
  const adapter = getMediaStorageAdapter();
  const tiles = foundationClips().flatMap(({ atom, row }): GalleryItem[] => {
    if (row.media_type !== 'video') return [];
    const video = expandVideoFromMediaItem(row, {
      constructURL: (k) => adapter.constructURL(k),
      videoTitle: atom.label,
    });
    if (!video) return [];
    return [{
      mediaId: row.id,
      mediaType: 'video',
      caption: atom.label,
      alt: atom.label,
      thumbnailUrl: video.thumbnailUrl,
      displayHref: video.videoUrl,
      width: null,
      height: null,
      uploadedAtIso: '',
      uploadedAtDisplay: '',
      tags: [],
      destinations: [{ kind: 'trick', kindLabel: 'Trick', label: atom.label, href: `/freestyle/tricks/${atom.slug}` }],
      media: video,
      linkOut: null,
      itemHref: `/media/item/${encodeURIComponent(row.id)}`,
      captionMask: true,
    }];
  });
  if (tiles.length === 0) return null;
  return {
    sectionId: FOUNDATIONS_SECTION_ID,
    heading: 'Foundations of Freestyle',
    intro: 'The twelve foundational freestyle footbag moves. Almost every trick is built from these core movements.',
    tiles,
  };
}

function buildItemPage(
  ctx: GalleryContext,
  mediaId: string,
  viewer: ViewerContext,
  outcome: ShareOutcome | null = null,
  refusedReport: RefusedReport | null = null,
): PageViewModel<MediaItemContent> {
  const set = resolveItemSet(ctx, mediaId);
  const row = set.row;

  const itemTagRows = queryCuratorMediaTags([mediaId]);
  const { names: memberNamesBySlug, badges: memberBadgesBySlug } =
    collectMemberInfoForByTags(itemTagRows.map((r) => r.tag_display));

  let uploadedBy: UploaderAttribution | null = null;
  let uploaderSlug: string | null = null;
  let isCurated = false;
  const tags: TagChip[] = [];
  for (const tr of itemTagRows) {
    if (tr.tag_normalized === CURATED_TAG) {
      // Curator provenance is surfaced as its own attribution linking to the
      // full curated collection (the curated counterpart of a member's uploader
      // attribution), so `#curated` is lifted out rather than also listed as a tag.
      isCurated = true;
    } else if (tr.tag_display.startsWith(UPLOADER_TAG_PREFIX)) {
      const slug = tr.tag_display.slice(UPLOADER_TAG_PREFIX.length);
      if (uploaderSlug === null) uploaderSlug = slug;
      if (uploadedBy === null && memberNamesBySlug.has(slug)) {
        const chip = shapeTagChip(tr.tag_display, viewer, memberNamesBySlug);
        const badges = memberBadgesBySlug.get(slug);
        uploadedBy = {
          ...chip,
          // Tier and Active Player are member-visible standing, so an anonymous
          // visitor gets the uploader's name and gallery link and nothing about
          // where they sit in the membership. The honours are public wherever
          // the member appears and carry no such condition.
          tierBadge: viewer.authenticated ? (badges?.tierBadge ?? null) : null,
          isActivePlayer: viewer.authenticated && badges?.isActivePlayer === true,
          isHof: badges?.isHof === true,
          isBap: badges?.isBap === true,
          isBoard: badges?.isBoard === true,
        };
      }
    } else {
      tags.push(shapeTagChip(tr.tag_display, viewer, memberNamesBySlug, () => tagToBrowseHref(tr.tag_normalized)));
    }
  }
  // A curated item links to all curated media; a member upload links to that
  // member's gallery (via uploadedBy). The two are mutually exclusive in practice.
  const curatedHref = isCurated ? tagToBrowseHref(CURATED_TAG) : null;

  const adapter = getMediaStorageAdapter();
  const item = shapeItem(row, [], (k) => adapter.constructURL(k));
  // The detail viewer reuses the gallery tile's caption-correction overlay so
  // the obsolete burnt-in caption never reappears when an item is opened.
  item.captionMask = itemCarriesMosaicCaption(row.id);
  const showPager = set.total > 1;
  // The item's own title. When the item is viewed within a named gallery the
  // hero shows the gallery name and this sits as a heading above the media;
  // otherwise the hero is this title and no separate heading renders.
  const itemTitle = titleFor(row);
  const heroTitle = set.collectionTitle ?? itemTitle;
  // The viewer's identity drives the own-item and reporting controls, which
  // are member actions; a viewer who is not a member is shaped as a visitor.
  const viewerMemberId = viewer.authenticated ? (viewer.memberId ?? null) : null;
  const viewerSlug = viewer.authenticated ? (viewer.slug ?? null) : null;
  // The uploader tag is the item's ownership record on this surface, so the
  // viewer's own slug settles it without another query.
  const isOwnItem = uploaderSlug != null && viewerSlug != null && uploaderSlug === viewerSlug;
  const ownerItemHref = isOwnItem && viewerMemberId
    ? `/members/${viewerSlug}/media/${encodeURIComponent(mediaId)}`
    : null;
  const mayEdit = viewerMemberId !== null && hasTier1Benefits(viewerMemberId);
  const ownerEditHref = ownerItemHref && mayEdit ? `${ownerItemHref}/edit` : null;
  const ownerDeleteHref = ownerItemHref && !mayEdit ? `${ownerItemHref}/delete` : null;
  // A report is shown only beside the item it is about, to its owner.
  const notices = outcome && isOwnItem && viewerMemberId && outcome.mediaId === mediaId
    ? itemShareNotices(outcome, viewerMemberId, itemTagRows.map((r) => ({ display: r.tag_display, normalized: r.tag_normalized })))
    : null;

  return {
    seo: { title: itemTitle },
    page: {
      sectionKey: 'media',
      pageKey: 'media_gallery_item',
      title: heroTitle,
    },
    content: {
      title: heroTitle,
      itemTitle: set.collectionTitle != null ? itemTitle : null,
      backHref: set.backHref,
      backLabel: set.backLabel,
      item,
      uploadedBy,
      curatedHref,
      players: resolvePlayerCredits(itemTagRows.map((r) => r.tag_display), viewer),
      tags,
      externalUrl: set.row.external_url,
      showPager,
      position: showPager ? { current: set.position, total: set.total } : null,
      prevHref: showPager ? set.encodeItemHref(set.prevId) : null,
      nextHref: showPager ? set.encodeItemHref(set.nextId) : null,
      flag: buildMediaFlagBlock({
        mediaId, viewerMemberId, isOwnItem, returnHref: set.pageHref, refused: refusedReport,
      }),
      ownerEditHref,
      ownerDeleteHref,
      notices,
    },
  };
}

// How many live items carry the hashtag.
function hashtagMediaCount(tagNormalized: string): number {
  const tagIds = queryTagIdsByNormalized([tagNormalized]).map((t) => t.id);
  return countGalleryItemsByCriteria(tagIds);
}

// Whether at least one live item carries the hashtag. A hashtag is linked only
// where media carries it, so a link never opens an empty set.
function hashtagHasMedia(tagNormalized: string): boolean {
  return hashtagMediaCount(tagNormalized) > 0;
}

// A labelled link to the browse page for one hashtag, or null unless more live
// items carry it than `ownClipCount`. A section page offers it after its own
// videos, so a visitor can go on to every clip carrying the section's hashtag;
// a page passes the count of its own demo clip, so the link appears only when
// it leads to more media than the clip the page already plays.
export function hashtagBrowseLink(
  tagNormalized: string,
  label: string,
  ownClipCount = 0,
): { label: string; href: string } | null {
  return hashtagMediaCount(tagNormalized) > ownClipCount
    ? { label, href: tagToBrowseHref(tagNormalized) }
    : null;
}

// The hub's sport row, in its display order, one entry for every sport, so a
// sport added to the sport list cannot be left off. A sport's media title is
// its sport name unless given here (sideline play is Hack on the media
// pages). `collectionHref` is the sport's own collection page where it has
// one; every other sport leads to the browse page for its hashtag.
const MEDIA_HUB_SPORTS: Record<SportCategory, { title?: string; description: string; collectionHref?: string }> = {
  freestyle: {
    description: 'Tutorials and demos, records footage, and curated freestyle videos.',
    collectionHref: '/freestyle/media',
  },
  net: { description: 'Net matches and demonstrations.' },
  sideline: { title: 'Hack', description: 'Circle kicking and open play.' },
  golf: { description: 'Footbag golf demonstrations.' },
  x_square: { description: '2-Square, 4-Square and 5-Square demonstrations.' },
  consecutives: { description: 'Consecutive kicks demonstrations.' },
};

const RELATED_SPORTS_GALLERY_ID = 'gallery_chinlone';

// One card per sport whose hashtag at least one live item carries, then
// Related Sports on the same rule. Related Sports leads to the chinlone
// gallery while it is seeded, else to the browse page for its hashtag.
function mediaHubSportCards(galleries: NamedGalleryWithOwnerRow[]): MediaHubSportCard[] {
  const cards: MediaHubSportCard[] = [];
  for (const sport of Object.keys(MEDIA_HUB_SPORTS) as SportCategory[]) {
    const tag = sportHashtag(sport);
    if (!hashtagHasMedia(tag)) continue;
    const card = MEDIA_HUB_SPORTS[sport];
    cards.push({
      title: card.title ?? SPORT_LABELS[sport],
      description: card.description,
      href: card.collectionHref ?? tagToBrowseHref(tag),
    });
  }
  if (hashtagHasMedia(RELATED_SPORTS_HASHTAG)) {
    cards.push({
      title: 'Related Sports',
      description: 'Media from sports closely related to footbag.',
      href: galleries.some((g) => g.id === RELATED_SPORTS_GALLERY_ID)
        ? `/media/${RELATED_SPORTS_GALLERY_ID}`
        : tagToBrowseHref(RELATED_SPORTS_HASHTAG),
    });
  }
  return cards;
}

// The hub's Share Your Media card, the same route in as the profile's Upload
// Media control. Upload controls render only for a member holding Tier 1
// benefits; a member without them sees the benefit text and its upgrade link in
// the same place, and a visitor or a registrant still onboarding sees no card.
function shareMediaCard(viewer: ViewerContext): MediaHubCard[] {
  const memberId = viewer.authenticated ? (viewer.memberId ?? null) : null;
  const slug = viewer.authenticated ? (viewer.slug ?? null) : null;
  if (memberId == null || slug == null) return [];
  if (hasTier1Benefits(memberId)) {
    return [{
      title: 'Share Your Media',
      description: 'Upload photos or add video links, and organize them into your own galleries.',
      href: `/members/${slug}/media/upload`,
      cta: 'Share Media',
    }];
  }
  const notice = buildTierBenefitNotice(slug, 'media');
  return [{
    title: 'Share Your Media',
    description: `${notice.lead} ${notice.explanation}`,
    href: notice.upgradeHref,
    cta: notice.upgradeLabel,
  }];
}

export const mediaService = {
  getMediaHubPage(viewer: ViewerContext = { authenticated: false }): PageViewModel<MediaHubContent> {
    return runSqliteRead('mediaService.getMediaHubPage', () => {
      const galleries = media.listAllNamedGalleries.all() as NamedGalleryWithOwnerRow[];

      // The hub does not list each gallery inline: member-owned named
      // galleries live behind the Member galleries card and its list page,
      // which links only while at least one such gallery has a matching item;
      // an empty gallery offers a visitor nothing, so it does not count. The
      // system member's curated galleries are reached through their sport's
      // card rather than a card of their own, since every clip on the hub's
      // sport row is already curated.
      const hasMemberGalleries = namedGallerySummaries('member').length > 0;

      // The browse-by-hashtag card leads with a distinct green treatment. The
      // sport row follows, so a visitor can choose a sport without knowing its
      // hashtag; each sport is its one card on the hub. Then the Member
      // galleries card and, for a member, Share Your Media.
      const browseCard: MediaHubCard = {
        title: 'Browse by Hashtag',
        description: 'Find every photo and video matching a set of hashtags.',
        href: '/media/browse',
        cta: 'Browse Tags',
        accent: true,
      };
      const cards: MediaHubCard[] = [
        {
          title: 'Member Galleries',
          description: 'Photo and video galleries created by IFPA members.',
          href: hasMemberGalleries ? '/media/member-galleries' : null,
          cta: hasMemberGalleries ? 'Browse Member Galleries' : null,
        },
        ...shareMediaCard(viewer),
      ];

      // Only surface a card that has a live destination, so the hub never
      // reads as a list of placeholders. A gallery-list card reappears the
      // moment one of its galleries gains a matching item, as a sport does.
      const liveCards = cards.filter((c) => c.href != null);

      return {
        seo: { title: 'Media Galleries' },
        page: {
          sectionKey: 'media',
          pageKey: 'media_hub',
          title: 'Footbag Media',
          intro: 'Browse by hashtag or visit named galleries.',
        },
        content: { browseCard, sportCards: mediaHubSportCards(galleries), cards: liveCards },
      };
    });
  },

  getMemberGalleriesPage(
    viewer: ViewerContext = { authenticated: false },
    rawPage?: unknown,
  ): PageViewModel<NamedGalleryListContent> {
    return runSqliteRead('mediaService.getMemberGalleriesPage', () => shapeGalleryListPage({
      rows: namedGallerySummaries('member'),
      rawPage,
      basePath: '/media/member-galleries',
      title: 'Member Galleries',
      intro: 'Photo and video galleries created by IFPA members.',
      pageKey: 'media_member_galleries',
      emptyText: 'No member galleries yet.',
      // The owner's name links when the viewer can open the owner's profile: a
      // member viewer always, everyone else only an honoree's. Without a link
      // the owner's display name still shows.
      owner: {
        href: (g) => personHref({ isMember: viewer.authenticated }, {
          memberSlug: g.owner_slug, memberIsHonoree: g.owner_is_honoree, personId: null, personHasPublicPage: null,
        }),
      },
    }));
  },

  // The curated-galleries list: the system member's named galleries, shaped
  // exactly as the member-galleries list but with no owner line, since every
  // one is IFPA's. Takes no viewer, because nothing on it varies by viewer.
  getCuratedGalleriesPage(rawPage?: unknown): PageViewModel<NamedGalleryListContent> {
    return runSqliteRead('mediaService.getCuratedGalleriesPage', () => shapeGalleryListPage({
      rows: withoutPartGalleries(namedGallerySummaries('curated')),
      rawPage,
      basePath: '/media/curated-galleries',
      title: 'Curated Galleries',
      intro: 'Photo and video galleries curated by IFPA.',
      pageKey: 'media_curated_galleries',
      emptyText: 'No curated galleries yet.',
      owner: null,
    }));
  },

  // The profile Media section: the member's named galleries shaped as link cards
  // (name, description, item count, gallery URL), plus a "view all media" link.
  // The profile points at the galleries the member deliberately created rather
  // than embedding a thumbnail grid; the "view all" link covers every upload,
  // including the auto Personal Gallery that the named-gallery list excludes.
  // Item counts use the same tag-AND match the gallery page renders.
  getMemberProfileMedia(memberId: string, ownerSlug: string): ProfileMediaView {
    return runSqliteRead('mediaService.getMemberProfileMedia', () => {
      const galleryRows = media.listMemberNamedGalleriesByOwner.all(memberId) as Array<{
        id: string; name: string; description: string;
      }>;
      const covers = galleryCoverThumbUrls(galleryRows.map((g) => g.id));
      const galleries: ProfileGalleryCard[] = galleryRows.map((g) => {
        const tagIds = (media.listFhNamedGalleryTags.all(g.id) as FhNamedGalleryTagRow[]).map((t) => t.id);
        const excludeTagIds = (media.listFhNamedGalleryExcludeTags.all(g.id) as FhNamedGalleryTagRow[])
          .map((t) => t.id);
        const itemCount = countGalleryItemsByCriteria(tagIds, excludeTagIds);
        return {
          name: g.name,
          description: g.description,
          coverThumbUrl: covers.get(g.id) ?? null,
          itemCount,
          itemCountNoun: itemCount === 1 ? 'item' : 'items',
          href: `/media/${encodeURIComponent(g.id)}`,
        };
      });

      const hasUploads = (media.listMemberUploadedMedia.all(memberId, 1) as CuratorGalleryRow[]).length > 0;
      const allMediaHref = hasUploads
        ? `/media/browse?context=by_${encodeURIComponent(ownerSlug)}`
        : null;

      return {
        galleries,
        allMediaHref,
        hasContent: galleries.length > 0 || allMediaHref != null,
      };
    });
  },

  getFreestyleMediaSection(): PageViewModel<FreestyleMediaContent> {
    return runSqliteRead('mediaService.getFreestyleMediaSection', () => {
      const byId = new Map(
        (media.listAllNamedGalleries.all() as NamedGalleryWithOwnerRow[]).map((g) => [g.id, g]),
      );
      const foundations = shapeFoundations();
      const sections: FreestyleMediaSectionView[] = FREESTYLE_MEDIA_STRUCTURE.map((section) => ({
        heading: section.heading,
        folders: section.folders.flatMap((f): FreestyleMediaFolderView[] => {
          // The Foundations card jumps to this page's own section, and shows
          // only when that section has clips to show.
          if ('pageSection' in f) {
            return foundations
              ? [{ label: f.label, watchLabel: `Watch ${f.label}`, description: f.description, itemCount: foundations.tiles.length, href: `#${foundations.sectionId}` }]
              : [];
          }
          const g = byId.get(f.galleryId);
          // A gallery not seeded yet, or one with no items, is left off.
          if (g == null) return [];
          const tagIds = (media.listFhNamedGalleryTags.all(g.id) as FhNamedGalleryTagRow[]).map(
            (t) => t.id,
          );
          const excludeTagIds = (
            media.listFhNamedGalleryExcludeTags.all(g.id) as FhNamedGalleryTagRow[]
          ).map((t) => t.id);
          const itemCount = countGalleryItemsByCriteria(tagIds, excludeTagIds);
          if (itemCount === 0) return [];
          return [{ label: f.label, watchLabel: `Watch ${f.label}`, description: g.description, itemCount, href: `/media/${g.id}` }];
        }),
      })).filter((section) => section.folders.length > 0);
      const browseByHashtag = hashtagBrowseLink(FREESTYLE_HASHTAG, 'Browse All Freestyle Media by Hashtag');
      return {
        seo: { title: 'Freestyle Media' },
        page: {
          sectionKey: 'freestyle',
          pageKey: 'freestyle_media',
          title: 'Freestyle Media',
          intro:
            'Freestyle videos: tutorials, trick demos, record runs and shred clips.',
        },
        content: { sections, foundations, browseByHashtag },
      };
    });
  },

  getNamedGalleryPage(
    galleryId: string,
    refine: { rawTags: string[]; rawExcludes: string[]; curated?: string; rawPage?: unknown } = { rawTags: [], rawExcludes: [] },
    viewer: ViewerContext = { authenticated: false },
    outcome: ShareOutcome | null = null,
  ): PageViewModel<NamedGalleryContent> {
    return runSqliteRead('mediaService.getNamedGalleryPage', () => {
      const gallery = media.getNamedGalleryById.get(galleryId) as
        | (NamedGalleryWithOwnerRow & { is_default: number })
        | undefined;
      if (!gallery) {
        throw new NotFoundError(`gallery ${galleryId} not found`);
      }

      const tagRows = media.listFhNamedGalleryTags.all(galleryId) as FhNamedGalleryTagRow[];
      const excludeTagRows = media.listFhNamedGalleryExcludeTags.all(galleryId) as FhNamedGalleryTagRow[];
      const tagIds = tagRows.map((t) => t.id);
      const excludeTagIds = excludeTagRows.map((t) => t.id);

      // The saved gallery query is the locked context; a visitor may refine it
      // transiently via ?tag=/?exclude= without mutating the saved row. The
      // refinement layers onto the criteria/exclude sets at view time only.
      // A refine tag that the gallery already requires (or excludes) is dropped:
      // re-adding it would duplicate a tag id in the AND-of-N query, whose
      // `HAVING COUNT(DISTINCT tag_id) = N` can then never match (so the gallery
      // would render empty), and it would also show the tag twice in the chips.
      const galleryCriteriaNorm = new Set(tagRows.map((t) => t.tag_display.toLowerCase()));
      const galleryExcludeNorm = new Set(excludeTagRows.map((t) => t.tag_display.toLowerCase()));
      const refineInclude = uniqStrings((refine.rawTags ?? []).map(normalizeTagToken).filter(notEmpty))
        .filter((t) => !galleryCriteriaNorm.has(t));
      const refineExclude = uniqStrings((refine.rawExcludes ?? []).map(normalizeTagToken).filter(notEmpty))
        .filter((t) => !refineInclude.includes(t) && !galleryExcludeNorm.has(t) && !galleryCriteriaNorm.has(t));
      const refineRows = (refineInclude.length + refineExclude.length) > 0
        ? queryTagIdsByNormalized([...refineInclude, ...refineExclude]) : [];
      const refineByNorm = new Map(refineRows.map((r) => [r.tag_normalized, r]));
      const refineIncludeRows = refineInclude.map((n) => refineByNorm.get(n))
        .filter((r): r is { id: string; tag_normalized: string; tag_display: string } => r != null);
      const refineExcludeRows = refineExclude.map((n) => refineByNorm.get(n))
        .filter((r): r is { id: string; tag_normalized: string; tag_display: string } => r != null);
      // De-dupe the AND-of-N ids defensively: a duplicate tag id breaks the
      // distinct-count HAVING clause.
      const effectiveTagIds = [...new Set([...tagIds, ...refineIncludeRows.map((r) => r.id)])];
      const effectiveExcludeTagIds = [...new Set([...excludeTagIds, ...refineExcludeRows.map((r) => r.id)])];

      // The whole matching set, one page at a time: this is a public
      // unauthenticated route, so each render stays bounded at the page size
      // however broad the gallery criteria are, and every item stays reachable.
      const total = countGalleryItemsByCriteria(effectiveTagIds, effectiveExcludeTagIds);
      const pageSize = mediaPageSize();
      const { page, totalPages } = resolvePage(refine.rawPage, total, pageSize);
      const rows = queryGalleryItemsByCriteriaGrouped(
        effectiveTagIds, gallery.sort_order, effectiveExcludeTagIds, pageSize, (page - 1) * pageSize,
      );
      const refineQuery = buildBrowseQueryString(refineInclude, refineExclude);
      const galleryPath = `/media/${encodeURIComponent(gallery.id)}`;
      const pageHref = (p: number) => {
        const query = [refineQuery, p === 1 ? '' : `page=${p}`].filter((s) => s.length > 0).join('&');
        return query.length > 0 ? `${galleryPath}?${query}` : galleryPath;
      };
      const pagination = shapePagination({
        page,
        totalPages,
        pageSize,
        total,
        href: pageHref,
        withLargeSetNotice: true,
      });

      // Editable, context-aware filter. The gallery's TOPIC criteria prefill the
      // removable include chips so a visitor can refine or broaden the initial
      // set; the owner-scoping `#by_*` criterion stays a locked context tag (it
      // cannot be lifted by editing, per the member-gallery scoping invariant).
      // The gallery's own exclude criteria prefill the (editable) exclude field.
      // Apply submits to /media/browse with the edited set, so removing a
      // criterion broadens on the dynamic surface. Suggestion candidates are
      // co-occurring tags within the gallery's base set.
      const toRef = (r: { tag_normalized: string; tag_display: string }): TagRef => ({
        normalized: r.tag_normalized, display: r.tag_display,
      });
      const isUploaderTag = (display: string): boolean =>
        display.toLowerCase().startsWith(UPLOADER_TAG_PREFIX);
      const ownerContextTags: TagRef[] = tagRows
        .filter((t) => isUploaderTag(t.tag_display))
        .map((t) => ({ normalized: t.tag_display.toLowerCase(), display: t.tag_display }));
      const topicCriteriaTags: TagRef[] = tagRows
        .filter((t) => !isUploaderTag(t.tag_display))
        .map((t) => ({ normalized: t.tag_display.toLowerCase(), display: t.tag_display }));
      const galleryExcludeTagRefs: TagRef[] = excludeTagRows
        .map((t) => ({ normalized: t.tag_display.toLowerCase(), display: t.tag_display }));
      const baseSetSize = countGalleryItemsByCriteria(tagIds, excludeTagIds);
      const suggRows = queryCooccurringTags(tagIds.map((id) => [id]), tagIds, excludeTagIds, FILTER_SUGGESTION_LIMIT);
      const curatedTagRow = queryTagIdsByNormalized([CURATED_TAG])[0];
      const curatedTagId = curatedTagRow?.id ?? null;
      const curatedCount = countCuratedInSet(effectiveTagIds.map((id) => [id]), effectiveExcludeTagIds, curatedTagId);
      const filter = buildTagFilterView({
        basePath: '/media/browse',
        contextTags: ownerContextTags,
        contextInUrl: true,
        includeTags: [...topicCriteriaTags, ...refineIncludeRows.map(toRef)],
        excludeTags: [...galleryExcludeTagRefs, ...refineExcludeRows.map(toRef)],
        setSize: baseSetSize,
        candidates: suggRows.map((r) => ({ normalized: r.tag_normalized, display: r.tag_display, count: r.n })),
        curatedCount,
      });

      // Per-item tag rows for tile-level chip rendering.
      const itemTagRows = rows.length > 0 ? queryCuratorMediaTags(rows.map((r) => r.id)) : [];

      // Member-name lookup must cover both gallery-level criteria/exclude
      // `#by_*` tags AND item-level `#by_*` chips, so each tile chip lifts
      // to the member display name.
      const { names: memberNamesBySlug, badges: memberBadgesBySlug } = collectMemberInfoForByTags([
        ...tagRows.map((r) => r.tag_display),
        ...excludeTagRows.map((r) => r.tag_display),
        ...itemTagRows.map((r) => r.tag_display),
      ]);
      const chips = shapeGalleryChips(tagRows, excludeTagRows, viewer, memberNamesBySlug);
      // The owner's own name leads to their profile when the viewer can open it.
      const ownerSlug = gallery.owner_slug;
      if (ownerSlug && chips.byMember?.href === tagToBrowseHref(`${UPLOADER_TAG_PREFIX}${ownerSlug}`)) {
        const badges = memberBadgesBySlug.get(ownerSlug);
        const profileHref = personHref({ isMember: viewer.authenticated }, {
          memberSlug: ownerSlug, memberIsHonoree: badges?.isHof === true || badges?.isBap === true,
          personId: null, personHasPublicPage: null,
        });
        if (profileHref) chips.byMember = { ...chips.byMember, href: profileHref };
      }

      const tagsByMediaId = new Map<string, TagChip[]>();
      for (const tr of itemTagRows) {
        const chip = shapeTagChip(
          tr.tag_display,
          viewer,
          memberNamesBySlug,
          () => tagToBrowseHref(tr.tag_normalized),
        );
        const list = tagsByMediaId.get(tr.media_id);
        if (list) list.push(chip);
        else tagsByMediaId.set(tr.media_id, [chip]);
      }

      const adapter = getMediaStorageAdapter();
      const galleryIdToken = encodeURIComponent(gallery.id);
      // A Foundations clip carries a burnt-in lower-left poster caption; mask it
      // per tile with a clean label overlay, using the same file-name list the
      // detail viewer applies per item.
      const foundationIds = new Set(foundationClips().map((c) => c.row.id));
      const items: GalleryItem[] = rows.map((row) => {
        const item = shapeItem(row, tagsByMediaId.get(row.id) ?? [], (k) => adapter.constructURL(k));
        item.itemHref = `/media/${galleryIdToken}/${encodeURIComponent(item.mediaId)}`;
        if (foundationIds.has(row.id)) item.captionMask = true;
        return item;
      });
      attachDestinations(items);

      // When the gallery is empty, the empty state offers five site-wide
      // popular tags as a teachable jumping-off point.
      const emptyResultSuggestions = rows.length === 0
        ? hashtagDiscoveryService.getPopularTags(5) : undefined;

      const setHeader = shapeSetHeader({
        fallbackTitle: `Named Gallery: ${gallery.name}`,
        keepsOwnTitle: gallery.is_default !== 1,
        includeTagDisplays: tagRows.map((r) => r.tag_display),
        chips,
        totalItems: total,
        memberNamesBySlug,
        memberBadgesBySlug,
        viewer,
      });

      // The gallery's share image is its cover's display rendition, absolute
      // because a social preview is fetched from outside the site.
      const cover = listGalleryCovers([galleryId])[0];
      const imageUrl = cover
        ? config.publicBaseUrl.replace(/\/+$/, '') + adapter.constructURL(cover.s3_key_display)
        : undefined;

      return {
        seo: {
          title: pagedTitle(`Gallery ${gallery.name}`, pagination),
          canonicalPath: pageHref(page),
          ...(imageUrl ? { imageUrl } : {}),
        },
        page: {
          sectionKey: 'media',
          pageKey: 'media_named_gallery',
          title: gallery.name,
          intro: gallery.description || undefined,
        },
        content: {
          gallery: {
            id: gallery.id,
            name: gallery.name,
            description: gallery.description,
            byMember: chips.byMember,
            criteriaTags: chips.criteriaTags,
            excludeTags: chips.excludeTags,
            owner: shapeOwner(gallery),
            externalLinks: (media.listGalleryExternalLinksForPublic.all(galleryId) as Array<{
              label: string; url: string;
            }>).map((r) => ({ label: r.label, url: r.url })),
          },
          setHeader,
          items,
          totalItems: total,
          totalItemsNoun: total === 1 ? 'item' : 'items',
          excludeTagsNoun: chips.excludeTags.length === 1 ? 'tag' : 'tags',
          pagination,
          popularTags: emptyResultSuggestions?.length ? emptyResultSuggestions : undefined,
          filter,
          // A gallery saved on its own, or its settings saved, reports it here.
          notices: outcome?.gallery && outcome.gallery.id === gallery.id && outcome.mediaId === null
            ? galleryShareNotices(outcome)
            : null,
        },
      };
    });
  },

  getNamedGalleryItemPage(
    galleryId: string,
    mediaId: string,
    viewer: ViewerContext = { authenticated: false },
    outcome: ShareOutcome | null = null,
    refusedReport: RefusedReport | null = null,
  ): PageViewModel<MediaItemContent> {
    return runSqliteRead('mediaService.getNamedGalleryItemPage', () =>
      buildItemPage({ kind: 'named', galleryId }, mediaId, viewer, outcome, refusedReport));
  },

  // The item page a refused report was sent from, with the report form open. An
  // address that is not a page of this item, or names a gallery the item has
  // left, gets the item on its own.
  getRefusedReportPage(
    returnTo: unknown,
    mediaId: string,
    viewer: ViewerContext,
    refused: RefusedReport,
  ): PageViewModel<MediaItemContent> {
    const place = itemPlaceFromHref(returnTo, mediaId);
    if (place?.kind === 'named') {
      try {
        return mediaService.getNamedGalleryItemPage(place.galleryId, mediaId, viewer, null, refused);
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
    }
    const args = place?.kind === 'item' ? place.args : { mediaId, rawTags: [], rawExcludes: [], rawSort: undefined, rawBack: undefined };
    return mediaService.getMediaItemPage(args, viewer, null, refused);
  },

  // Standalone item viewer reached from any tag-query surface. The tag context
  // rebuilds the ordered set so prev/next walk it; with no resolvable context
  // the item shows on its own (no pager) with a validated `?back=` return link.
  getMediaItemPage(
    args: MediaItemArgs,
    viewer: ViewerContext = { authenticated: false },
    outcome: ShareOutcome | null = null,
    refusedReport: RefusedReport | null = null,
  ): PageViewModel<MediaItemContent> {
    return runSqliteRead('mediaService.getMediaItemPage', () => {
      const context = uniqStrings((args.rawContext ?? []).map(normalizeTagToken).filter(notEmpty))
        .slice(0, ITEM_CONTEXT_TAG_CAP);
      const include = uniqStrings(args.rawTags.map(normalizeTagToken).filter(notEmpty))
        .filter((t) => !context.includes(t))
        .slice(0, ITEM_CONTEXT_TAG_CAP);
      // Context and include win over exclude on the same token (an item cannot
      // both carry and lack a tag); strip the conflict before capping, mirroring
      // browse.
      const exclude = uniqStrings(args.rawExcludes.map(normalizeTagToken).filter(notEmpty))
        .filter((t) => !include.includes(t) && !context.includes(t))
        .slice(0, ITEM_CONTEXT_TAG_CAP);
      const sort = sanitizeSort(args.rawSort);

      if (include.length === 0 && context.length === 0) {
        const back = isSafePath(args.rawBack) ? args.rawBack : '/media/browse';
        const label = isSafePath(args.rawBack) ? 'Back' : 'Browse media';
        const pageHref = `/media/item/${encodeURIComponent(args.mediaId)}`
          + (isSafePath(args.rawBack) ? `?back=${encodeURIComponent(args.rawBack)}` : '');
        return buildItemPage(
          { kind: 'single', backHref: back, backLabel: label, pageHref }, args.mediaId, viewer, outcome, refusedReport,
        );
      }
      return buildItemPage(
        { kind: 'query', contextNormalized: context, includeNormalized: include, excludeNormalized: exclude, sort },
        args.mediaId,
        viewer,
        outcome,
        refusedReport,
      );
    });
  },

  // /media/browse: on-the-fly tag browse + temp gallery. Not a named-gallery
  // bookmark. See MediaBrowseContent doc-comment for the two render modes.
  getMediaBrowsePage(
    args: MediaBrowseArgs,
    viewer: ViewerContext = { authenticated: false },
  ): PageViewModel<MediaBrowseContent> {
    return runSqliteRead('mediaService.getMediaBrowsePage', () => {
      // Context tokens (`?context=`, e.g. a club/event gallery) and visitor
      // `?tag=` are includes; both join the AND set. Only an owner-scoping
      // `#by_*` context tag is locked; every other tag is removable.
      const contextNormalized = uniqStrings((args.rawContext ?? []).map(normalizeTagToken).filter(notEmpty));
      const includeNormalized = uniqStrings(args.rawTags.map(normalizeTagToken).filter(notEmpty))
        .filter((t) => !contextNormalized.includes(t));
      const excludeNormalizedRaw = uniqStrings(args.rawExcludes.map(normalizeTagToken).filter(notEmpty));
      // A token can't be both required and excluded; context/include win over
      // exclude, so the gallery is never vacuously empty.
      const excludeNormalized = excludeNormalizedRaw
        .filter((t) => !includeNormalized.includes(t) && !contextNormalized.includes(t));

      // Each keeps its '#', so the field sent back reads as these hashtags by
      // the one typed-hashtag rule, which joins words typed without a '#'.
      const formIncludeText = includeNormalized.join(' ');
      const formExcludeText = excludeNormalized.join(' ');

      // Every hashtag asked for is one group that must match; the display chips
      // stay on the submitted tokens, whatever a style word expands to.
      const {
        contextRows, includeRows, excludeRows, groups, submittedTagIds, excludeTagIds,
      } = resolveTagQuery(contextNormalized, includeNormalized, excludeNormalized);

      // Member-name lookup for `#by_*` lift across hero criteria/exclude
      // chips AND any per-item chips we surface in the results pane.
      const allCriteriaDisplays = [
        ...contextRows.map((r) => r.tag_display),
        ...includeRows.map((r) => r.tag_display),
        ...excludeRows.map((r) => r.tag_display),
      ];

      // What emptied the result, as opposed to hashtags that merely never meet
      // on one item. Only an empty result can hold a hashtag no live media carries.
      const total = countGalleryItemsByTagGroups(groups, excludeTagIds);
      const unresolvedTokens = total > 0 ? [] : [...contextNormalized, ...includeNormalized]
        .filter((_, i) => countGalleryItemsByTagGroups([groups[i]]) === 0)
        .map(stripHash);

      // Browse mode: no criterion matches any hashtag → no results pane. Hero echoes
      // submitted tokens via formInclude/ExcludeText only; chip lists empty.
      if (groups.every((g) => g.length === 0)) {
        // The landing is the site's one hashtag index: the search form, then the
        // popular tags, the recent-events and tutorials highlight, and the
        // alphabetical community index. There is no second index page.
        const hashtagIndex = hashtagDiscoveryService.getHashtagIndexContent();
        return {
          seo: { title: 'Browse Media' },
          page: {
            sectionKey: 'media',
            pageKey: 'media_browse',
            title: 'Browse Media',
          },
          content: {
            mode: 'browse',
            isResultsMode: false,
            totalItemsNoun: 'items',
            excludeTagsNoun: 'tags',
            formIncludeText,
            formExcludeText,
            unresolvedTokens,
            byMember: null,
            criteriaTags: [],
            excludeTags: [],
            items: [],
            totalItems: 0,
            pagination: null,
            hashtagIndex,
            setHeader: null,
            filter: null,
          },
        };
      }

      // Results mode.
      const pageSize = mediaPageSize();
      const { page, totalPages } = resolvePage(args.rawPage, total, pageSize);
      const offset = (page - 1) * pageSize;
      const rows = queryGalleryItemsByTagGroups(groups, pageSize, offset, excludeTagIds);

      const itemTagRows = rows.length > 0 ? queryCuratorMediaTags(rows.map((r) => r.id)) : [];

      const { names: memberNamesBySlug, badges: memberBadgesBySlug } = collectMemberInfoForByTags([
        ...allCriteriaDisplays,
        ...itemTagRows.map((r) => r.tag_display),
      ]);
      const heroChips = shapeGalleryChips(includeRows, excludeRows, viewer, memberNamesBySlug);

      const tagsByMediaId = new Map<string, TagChip[]>();
      for (const tr of itemTagRows) {
        const chip = shapeTagChip(
          tr.tag_display,
          viewer,
          memberNamesBySlug,
          () => tagToBrowseHref(tr.tag_normalized),
        );
        const list = tagsByMediaId.get(tr.media_id);
        if (list) list.push(chip);
        else tagsByMediaId.set(tr.media_id, [chip]);
      }

      const adapter = getMediaStorageAdapter();
      // Each tile opens the standalone viewer carrying this browse query, so the
      // viewer rebuilds the same ordered set for wrapping prev/next. Browse has
      // no sort control, so the set follows the default upload-desc order.
      const itemContextQuery = buildItemContextQueryString(contextNormalized, includeNormalized, excludeNormalized, 'upload_desc');
      const items: GalleryItem[] = rows.map((row) => {
        const item = shapeItem(row, tagsByMediaId.get(row.id) ?? [], (k) => adapter.constructURL(k));
        item.itemHref = `/media/item/${encodeURIComponent(item.mediaId)}?${itemContextQuery}`;
        return item;
      });
      attachDestinations(items);

      const baseQuery = [buildContextQueryString(contextNormalized), buildBrowseQueryString(includeNormalized, excludeNormalized)]
        .filter((s) => s.length > 0).join('&');
      const pageHref = (p: number) => (p === 1 ? `/media/browse?${baseQuery}` : `/media/browse?${baseQuery}&page=${p}`);
      const pagination = shapePagination({
        page,
        totalPages,
        pageSize,
        total,
        href: pageHref,
        withLargeSetNotice: true,
      });

      const emptyResultSuggestions = total === 0
        ? hashtagDiscoveryService.getPopularTags(5) : undefined;

      // Suggestion row drawn from tags that co-occur in the current result set,
      // so the viewer narrows by tags actually present rather than a static
      // popular list. Empty when the set yields nothing to co-occur with.
      const suggestionRows = queryCooccurringTags(groups, submittedTagIds, excludeTagIds, FILTER_SUGGESTION_LIMIT);
      // Curated opt-in: how many of the current results are curator-published,
      // so the "Curated" suggestion appears only when it would narrow them.
      const curatedTagId = queryTagIdsByNormalized([CURATED_TAG])[0]?.id ?? null;
      const curatedCount = countCuratedInSet(groups, excludeTagIds, curatedTagId);
      const filter = shapeBrowseFilter({
        contextNormalized,
        includeNormalized,
        excludeNormalized,
        contextRows,
        includeRows,
        excludeRows,
        suggestionRows,
        setSize: total,
        curatedCount,
      });

      const setHeader = shapeSetHeader({
        fallbackTitle: 'Browse Media',
        keepsOwnTitle: false,
        includeTagDisplays: [...contextRows, ...includeRows].map((r) => r.tag_display),
        chips: heroChips,
        totalItems: total,
        memberNamesBySlug,
        memberBadgesBySlug,
        viewer,
      });

      return {
        seo: {
          title: pagedTitle(
            resultTabTitle(shapeGalleryChips([...contextRows, ...includeRows], excludeRows, viewer, memberNamesBySlug)),
            pagination,
          ),
          canonicalPath: pageHref(page),
        },
        page: {
          sectionKey: 'media',
          pageKey: 'media_browse',
          title: 'Browse Media',
        },
        content: {
          mode: 'results',
          isResultsMode: true,
          setHeader,
          totalItemsNoun: total === 1 ? 'item' : 'items',
          excludeTagsNoun: heroChips.excludeTags.length === 1 ? 'tag' : 'tags',
          formIncludeText,
          formExcludeText,
          unresolvedTokens,
          byMember: heroChips.byMember,
          criteriaTags: heroChips.criteriaTags,
          excludeTags: heroChips.excludeTags,
          items,
          totalItems: total,
          pagination,
          popularTags: emptyResultSuggestions?.length ? emptyResultSuggestions : undefined,
          hashtagIndex: null,
          filter,
        },
      };
    });
  },

  // The gallery of the media carrying one hashtag, for the page of the event,
  // club or player that hashtag names. Null when nothing carries it, so the page
  // shows no media block and its hashtag stays a plain token. A one-row
  // existence read rather than a count, so the page never computes a total. The
  // link locks the hashtag as the gallery's context so a visitor stays inside
  // it while refining.
  getEntityGalleryHref(tagNormalized: string): string | null {
    return runSqliteRead('mediaService.getEntityGalleryHref', () => {
      const tagRow = queryTagIdsByNormalized([tagNormalized])[0];
      if (!tagRow) return null;
      if (queryGalleryItemsByCriteria([tagRow.id], 1, 0).length === 0) return null;
      return `/media/browse?context=${encodeURIComponent(stripHash(tagRow.tag_normalized))}`;
    });
  },

  // Recent member-authored community media for the teaching empty state shown
  // to a member who has not uploaded anything yet. Topical chips only; the
  // uploader marker is not surfaced. Returns an empty array when no member has
  // shared media yet (the caller hides the example strip in that case). The
  // recency set is not a tag query, so each tile opens the viewer as a single
  // item (no prev/next) returning to `backHref` (the member's gallery page).
  listRecentCommunityMedia(limit: number, backHref: string): GalleryItem[] {
    return runSqliteRead('mediaService.listRecentCommunityMedia', () => {
      const rows = queryRecentCommunityMedia(limit, ['photo', 'video']);
      if (rows.length === 0) return [];
      const itemTagRows = queryCuratorMediaTags(rows.map((r) => r.id));
      const tagsByMediaId = new Map<string, TagChip[]>();
      for (const tr of itemTagRows) {
        if (tr.tag_normalized.toLowerCase().startsWith(UPLOADER_TAG_PREFIX)) continue;
        const chip = shapeTagChip(
          tr.tag_display,
          { authenticated: true },
          new Map(),
          () => tagToBrowseHref(tr.tag_normalized),
        );
        const list = tagsByMediaId.get(tr.media_id);
        if (list) list.push(chip);
        else tagsByMediaId.set(tr.media_id, [chip]);
      }
      const adapter = getMediaStorageAdapter();
      const safeBack = isSafePath(backHref) ? backHref : '/media/browse';
      const backParam = `back=${encodeURIComponent(safeBack)}`;
      const items = rows.map((row) => {
        const item = shapeItem(row, tagsByMediaId.get(row.id) ?? [], (k) => adapter.constructURL(k));
        item.itemHref = `/media/item/${encodeURIComponent(item.mediaId)}?${backParam}`;
        return item;
      });
      attachDestinations(items);
      return items;
    });
  },
};

// An incoming tag token in its stored form, folded by the one rule, so a search
// for "#Zürich" finds what was saved as "#zurich". Returns the empty string for
// inputs that fold to nothing.
export function normalizeTagToken(raw: string): string {
  return typedTag(raw);
}

function stripHash(t: string): string {
  return t.startsWith('#') ? t.slice(1) : t;
}

// Token-based search expansion for /media/browse. A handful of recognized
// set/style terms expand to ALL the tags that name them, so a visitor who
// searches "pixie" finds every pixie video in one go: the bare tag, its
// `#<term>_*` compounds (e.g. #pixie_barrage) and the tag of every trick that
// carries the modifier, a folk name included (#pigbeater). NOT a general synonym
// engine; it does not rename tags, retag media, or change displayed hashtags.
// Any token not in this list matches exactly.
const SET_STYLE_TERMS: ReadonlySet<string> = new Set<string>([
  'pixie', 'fairy', 'atomic', 'miraging', 'stepping', 'barraging', 'furious',
]);

// The exact tag and the `#<term>_*` compound prefix a set/style term matches.
function styleTermTagPatterns(term: string): { exacts: string[]; prefix: string } {
  return { exacts: [`#${term}`], prefix: `#${term}` };
}

interface QueryTagRow {
  tag_normalized: string;
  tag_display: string;
}

/** What a hashtag query asks for, resolved once for every surface that runs it. */
interface ResolvedTagQuery {
  /** One row per context and include token, in the order given. A token with no
   *  hashtag of its own stands as typed, so the page still names it. */
  contextRows: QueryTagRow[];
  includeRows: QueryTagRow[];
  /** Only the excluded tokens that name a hashtag; the rest exclude nothing. */
  excludeRows: QueryTagRow[];
  /** One group of tag ids per required token; an item must match every group. */
  groups: string[][];
  /** The ids of the tokens' own hashtags, without what a style word expands to. */
  submittedTagIds: string[];
  excludeTagIds: string[];
}

// Context tokens match exactly. An include token that is a set or style word
// matches its bare tag, its `#<term>_*` compounds and the tag of every trick
// carrying that modifier; any other include token matches exactly.
function resolveTagQuery(
  contextNormalized: string[],
  includeNormalized: string[],
  excludeNormalized: string[],
): ResolvedTagQuery {
  const required = [...contextNormalized, ...includeNormalized];
  const all = uniqStrings([...required, ...excludeNormalized]);
  const byNormalized = new Map(
    (all.length === 0 ? [] : queryTagIdsByNormalized(all)).map((r) => [r.tag_normalized, r]),
  );
  const exactIds = (n: string): string[] => {
    const row = byNormalized.get(n);
    return row ? [row.id] : [];
  };
  const expandedIds = (n: string): string[] => {
    const term = stripHash(n);
    if (!SET_STYLE_TERMS.has(term)) return exactIds(n);
    const { exacts, prefix } = styleTermTagPatterns(term);
    // The term doubles as the modifier slug for the ontology link, so tags of
    // folk-named tricks carrying it (#pigbeater for pixie) are matched too.
    return queryStyleTermTagIds(exacts, prefix, term);
  };
  const groups = [...contextNormalized.map(exactIds), ...includeNormalized.map(expandedIds)];
  const shown = (n: string): QueryTagRow => byNormalized.get(n) ?? { tag_normalized: n, tag_display: n };
  return {
    contextRows: contextNormalized.map(shown),
    includeRows: includeNormalized.map(shown),
    excludeRows: excludeNormalized.filter((n) => byNormalized.has(n)).map(shown),
    groups,
    submittedTagIds: required.flatMap(exactIds),
    excludeTagIds: excludeNormalized.flatMap(exactIds),
  };
}

function notEmpty(s: string): boolean {
  return s.length > 0;
}

function uniqStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of items) {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function buildBrowseQueryString(includeNormalized: string[], excludeNormalized: string[]): string {
  const parts: string[] = [];
  for (const t of includeNormalized) parts.push(`tag=${encodeURIComponent(stripHash(t))}`);
  for (const t of excludeNormalized) parts.push(`exclude=${encodeURIComponent(stripHash(t))}`);
  return parts.join('&');
}

// Locked-context tokens as repeated `?context=` params. Context tags are part
// of the AND set; an owner-scoping `#by_*` context tag renders locked and every
// other one renders as a removable include; carrying them in every filter href
// keeps a viewer inside the surface's gallery (e.g. a club's media) while they
// refine within it.
function buildContextQueryString(contextNormalized: string[]): string {
  return contextNormalized.map((t) => `context=${encodeURIComponent(stripHash(t))}`).join('&');
}

// Canonical path for a tag set on a given surface: the bare basePath when
// empty, otherwise the repeated-arg query form (`context=` first, then `tag=`,
// then `exclude=`). Every editable-filter href (remove, add-suggestion,
// add-form redirect) is built from this so the rendered URL is always
// shareable. `contextNormalized` is empty for surfaces whose context is encoded
// in the path itself (a trick slug, a named-gallery id); it is populated only
// where the context rides in the query string (`/media/browse?context=`).
function buildFilterPath(
  basePath: string,
  contextNormalized: string[],
  includeNormalized: string[],
  excludeNormalized: string[],
): string {
  const parts: string[] = [];
  const ctx = buildContextQueryString(contextNormalized);
  const tags = buildBrowseQueryString(includeNormalized, excludeNormalized);
  if (ctx) parts.push(ctx);
  if (tags) parts.push(tags);
  const q = parts.join('&');
  return q.length === 0 ? basePath : `${basePath}?${q}`;
}

// How many co-occurring tags to offer in the suggestion row.
export const FILTER_SUGGESTION_LIMIT = 12;

// The curator-content marker. Curator-vs-community is the primary filtering
// axis, so it is surfaced as a dedicated always-on Source control rather than a
// raw suggestion chip.
const CURATED_TAG = '#curated';
// The hashtag every freestyle clip carries; its gallery is where the freestyle
// media page sends a visitor to browse by hashtag.
const FREESTYLE_HASHTAG = '#freestyle';

// Human-readable labels for known hashtags, so the filter reads as a product
// surface rather than developer jargon. Unknown tags fall back to a title-cased
// slug (`#some_thing` → "Some Thing"). The raw tag stays available for the URL
// and for the active-chip text; this only friendlies discovery affordances.
const TAG_LABELS: Record<string, string> = {
  '#curated': 'Curated',
  '#freestyle': 'Freestyle',
  '#trick': 'Tricks',
  '#tricks_of_the_trade': 'Tricks of the Trade',
  '#passback_records': 'PassBack Records',
  '#passback_tutorials': 'PassBack Tutorials',
  '#passback_advanced': 'PassBack Advanced',
  '#passback_beginner': 'PassBack Beginner',
  '#bap': 'Big-Add Posse',
  '#individual_shred_videos': 'Shred Clips',
  '#bap_originators': 'Originators (1992)',
  '#bap_golden_age': 'Golden Age (1995-1999)',
  '#bap_expansion': 'Expansion (2000-2009)',
  '#bap_modern': 'Modern (2010-2019)',
  '#bap_current': 'Current (2020-present)',
  '#shred_global': 'Shred Global',
  '#anz_trikz': 'Anz Trikz',
  '#footbag_finland': 'Footbag Finland',
  '#footbag_org': 'footbag.org',
};

function friendlyTagLabel(display: string): string {
  const known = TAG_LABELS[display.toLowerCase()];
  if (known) return known;
  // Fallback: drop the leading '#', split on underscores, title-case each word.
  return stripHash(display)
    .split('_')
    .filter((w) => w.length > 0)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// Below this many items in the current set, a filter is pointless — you can see
// everything at a glance — so the bar is suppressed unless a refinement is
// already active. One tunable constant; the real gate is also that a tag exists
// that actually splits the set (see buildTagFilterView).
export const MIN_FILTERABLE_ITEMS = 5;

// A tag in its normalized (#lowercase) and display forms: the input shape for
// the shared filter-view builder.
export interface TagRef {
  normalized: string;
  display: string;
}

// A co-occurring tag with how many items in the current set carry it. A tag is
// a useful filter only when it splits the set (0 < count < setSize); a tag on
// every item (or none) changes nothing and is never suggested.
export interface SuggestionCandidate {
  normalized: string;
  display: string;
  count: number;
}

// Builds the editable tag filter for any dynamic gallery surface — or returns
// `null` when the filter would not help, so the surface renders no bar. This is
// the one content-driven gate every surface (browse, trick, named gallery,
// event/club) flows through:
//
//   - `setSize` is how many items the current set holds.
//   - `candidates` are co-occurring tags with their per-set counts; only those
//     that split the set (0 < count < setSize) are offered, so a tag on every
//     item (universal noise like `#freestyle` on an all-curated trick) never
//     appears and a single-item set has nothing to suggest.
//   - The bar shows iff a refinement is already active OR the set is at least
//     `minItems` AND a splitting tag exists. Otherwise → null.
//
// `basePath` is the surface URL; `contextTags` are the locked tags shown
// without a remove control. When `contextInUrl` is true they ride in the query
// string as `?context=` (so `/media/browse` can lock a club/event tag); when
// false the path itself encodes them (a trick slug, a named-gallery id) and
// they stay out of the query string. Include/exclude tags always come from the
// query string: each chip gets a `removeHref` dropping just that tag.
export function buildTagFilterView(args: {
  basePath: string;
  contextTags: TagRef[];
  contextInUrl: boolean;
  includeTags: TagRef[];
  excludeTags: TagRef[];
  setSize: number;
  candidates: SuggestionCandidate[];
  // How many items in the current set carry `#curated`. Drives the "Curated"
  // opt-in suggestion (include = view the curated subset; ⊘ = exclude it for
  // community-only). 0/omitted when the surface has no curator content.
  curatedCount?: number;
  minItems?: number;
}): TagFilterView | null {
  const includeNormalized = args.includeTags.map((t) => t.normalized);
  const excludeNormalized = args.excludeTags.map((t) => t.normalized);
  const contextNormalized = args.contextTags.map((t) => t.normalized);
  // Context rides the query string only when it is not already encoded in the
  // path; the owner-scoping `#by_*` tag rides as `?context=` so it survives a
  // submit to /media/browse and cannot be lifted by editing.
  const contextUrlTokens = args.contextInUrl ? contextNormalized : [];
  const active = new Set([...contextNormalized, ...includeNormalized, ...excludeNormalized]);

  // Context-aware suggestions: co-occurring tags that actually split the current
  // set and are not already active. `#curated` is held to the same rule (some
  // but not all of the set is curated) and, when offered, is pinned first.
  const partitioning = (args.candidates ?? [])
    .filter((c) => c.normalized !== CURATED_TAG && c.count > 0 && c.count < args.setSize && !active.has(c.normalized))
    .sort((a, b) => b.count - a.count || a.normalized.localeCompare(b.normalized))
    .slice(0, FILTER_SUGGESTION_LIMIT);
  const curatedCount = args.curatedCount ?? 0;
  const offerCurated = curatedCount > 0 && curatedCount < args.setSize && !active.has(CURATED_TAG);
  const suggestions: SuggestionChip[] = [
    ...(offerCurated ? [{ display: friendlyTagLabel(CURATED_TAG), value: stripHash(CURATED_TAG) }] : []),
    ...partitioning.map((c) => ({ display: friendlyTagLabel(c.display), value: stripHash(c.normalized) })),
  ];

  // Show the filter when there is anything to act on: an active tag (criteria or
  // refinement), a set large enough to be worth filtering, or a suggestion.
  const minItems = args.minItems ?? MIN_FILTERABLE_ITEMS;
  if (active.size === 0 && args.setSize < minItems && suggestions.length === 0) return null;

  const contextChips: FilterChip[] = args.contextTags.map((t) => ({ display: t.display }));
  const contextInputs = contextUrlTokens.map((t) => ({ name: 'context', value: stripHash(t) }));
  return {
    contextChips,
    contextInputs,
    includeText: includeNormalized.join(' '),
    excludeText: excludeNormalized.join(' '),
    hasExcludeTags: excludeNormalized.length > 0,
    suggestions,
    addAction: args.basePath,
  };
}

// Folds a free-text add submission from an editable filter form into the
// current tag set and returns the canonical path for `basePath` to redirect to,
// or null when nothing was added (the caller then renders normally). `addMode`
// chooses include vs exclude; a blank tag is a no-op. Include wins over exclude
// on the same token, matching the read path.
export function resolveTagFilterAdd(args: {
  basePath: string;
  rawContext?: string[];
  rawTags: string[];
  rawExcludes: string[];
  newTag: unknown;
  addMode: unknown;
}): string | null {
  const token = typeof args.newTag === 'string' ? normalizeTagToken(args.newTag) : '';
  if (token.length === 0) return null;
  const context = uniqStrings((args.rawContext ?? []).map(normalizeTagToken).filter(notEmpty));
  const include = uniqStrings(args.rawTags.map(normalizeTagToken).filter(notEmpty));
  const exclude = uniqStrings(args.rawExcludes.map(normalizeTagToken).filter(notEmpty));
  // A token already locked as context is left as-is (can't be re-added).
  if (!context.includes(token)) {
    if (args.addMode === 'exclude') {
      if (!exclude.includes(token) && !include.includes(token)) exclude.push(token);
    } else if (!include.includes(token)) {
      include.push(token);
    }
  }
  return buildFilterPath(args.basePath, context, include, exclude);
}

// Canonical filter path for an "Apply Hashtag Filters" submit. The filter form
// posts its include and exclude fields, any quick-add suggestion chip, and an
// `apply` marker; the controller folds them here and redirects (PRG), so every
// applied filter lands on one clean shareable URL (normalized, de-duped, empty
// and raw-cased tokens dropped) however the visitor assembled it.
export function canonicalFilterPath(args: {
  basePath: string;
  rawContext?: string[];
  rawTags: string[];
  rawExcludes: string[];
}): string {
  const context = uniqStrings((args.rawContext ?? []).map(normalizeTagToken).filter(notEmpty));
  const include = uniqStrings(args.rawTags.map(normalizeTagToken).filter(notEmpty))
    .filter((t) => !context.includes(t));
  // Context and include win over exclude on the same token, matching the read path.
  const exclude = uniqStrings(args.rawExcludes.map(normalizeTagToken).filter(notEmpty))
    .filter((t) => !include.includes(t) && !context.includes(t));
  return buildFilterPath(args.basePath, context, include, exclude);
}

// The /media/browse case of buildTagFilterView. Context tags (from `?context=`,
// e.g. a club/event gallery) lock and ride in the URL; include/exclude are the
// visitor's removable refinements. `setSize` is the full result count and
// `suggestionRows` carry per-tag counts, so the shared builder keeps only
// splitting tags and suppresses the bar on thin context-only sets.
// How many items in the given set carry `#curated`, for the "Curated" opt-in.
// The set is the hashtag groups and excludes its page queried; requiring the
// curated id as one more group and counting yields the curated subset size.
function countCuratedInSet(
  setTagIdGroups: string[][],
  setExcludeIds: string[],
  curatedTagId: string | null,
): number {
  if (!curatedTagId) return 0;
  return countGalleryItemsByTagGroups([...setTagIdGroups, [curatedTagId]], setExcludeIds);
}

function shapeBrowseFilter(args: {
  contextNormalized: string[];
  includeNormalized: string[];
  excludeNormalized: string[];
  contextRows: { tag_normalized: string; tag_display: string }[];
  includeRows: { tag_normalized: string; tag_display: string }[];
  excludeRows: { tag_normalized: string; tag_display: string }[];
  suggestionRows: { tag_normalized: string; tag_display: string; n: number }[];
  setSize: number;
  curatedCount?: number;
}): TagFilterView | null {
  const toRef = (r: { tag_normalized: string; tag_display: string }): TagRef => ({
    normalized: r.tag_normalized,
    display: r.tag_display,
  });
  // Reuse the resolved order from the normalized arrays so chip order matches
  // the URL; map rows by normalized form.
  const byNormalized = new Map(
    [...args.contextRows, ...args.includeRows, ...args.excludeRows].map((r) => [r.tag_normalized, r]),
  );
  const pick = (ns: string[]): TagRef[] =>
    ns.map((n) => byNormalized.get(n)).filter((r): r is { tag_normalized: string; tag_display: string } => r != null).map(toRef);
  // Consistent with named galleries: only the owner-scoping `#by_` context stays
  // locked; any other context tag (club / event / trick) is an editable include
  // the visitor can remove to broaden.
  const lockedContext = args.contextNormalized.filter((t) => t.startsWith(UPLOADER_TAG_PREFIX));
  const editableContext = args.contextNormalized.filter((t) => !t.startsWith(UPLOADER_TAG_PREFIX));
  return buildTagFilterView({
    basePath: '/media/browse',
    contextTags: pick(lockedContext),
    contextInUrl: true,
    includeTags: pick([...editableContext, ...args.includeNormalized]),
    excludeTags: pick(args.excludeNormalized),
    setSize: args.setSize,
    candidates: args.suggestionRows.map((r) => ({ normalized: r.tag_normalized, display: r.tag_display, count: r.n })),
    curatedCount: args.curatedCount,
  });
}
