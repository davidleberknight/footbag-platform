/**
 * ArchiveLinkService -- every link the platform emits into the Legacy Archive.
 *
 * The archive is the preserved original footbag.org, a members-only static
 * mirror on its own host. The platform links its landing page and a small set
 * of specific archive pages, each built from a stored key (a fixed page path,
 * or a legacy account id the member load imported), never from request input.
 * A crawl file www.footbag.org/<path>/index.html is served at
 * <archiveUrl>/<path>/, so the archive-relative path is the key.
 *
 * Owns:
 *   - The landing-page target the home card and the members' nav item share.
 *   - The archive URL of each supported target: a fixed page on the allowlist,
 *     a legacy member's archived profile, a legacy member's archived gallery.
 *   - Which of those targets exist, so the platform emits no dead link: a
 *     profile only for an account the member load imported from the old site's
 *     data, minus the accounts the mirror holds no page for; a gallery only
 *     where the platform holds evidence that the account had one.
 *   - The keys the login-gated hop (GET /archive?to=) accepts. It answers only
 *     a key this service would itself have emitted, so the hop can never send
 *     a visitor anywhere but the archive host.
 *
 * Required patterns:
 *   - Every archive link is for signed-in members, and every rendering of one
 *     says so beside it. A fixed page is linked for every viewer, as the
 *     landing page is: the archive edge (or the platform's hop) asks a visitor
 *     to sign in. A member's own archived pages are linked only for a member.
 *   - With archiveLoginRedirect set, a specific link goes through the
 *     platform's own hop as an absolute platform URL, because the archive edge
 *     in that deployment cannot check a platform session.
 *   - No archiveUrl configured means no archive links at all.
 *
 * Persistence: legacy_members (read-only, the import source of one account).
 * Side effects: none.
 */
import { config } from '../config/env';
import { legacyMembers } from '../db/db';
import { runSqliteRead } from './sqliteRetry';

export type ArchiveTarget =
  | { kind: 'page'; path: string }
  | { kind: 'memberProfile'; legacyMemberId: string }
  | { kind: 'memberGallery'; legacyMemberId: string };

export interface ArchiveViewer {
  isMember: boolean;
}

export interface ArchiveLinkView {
  href: string;
  label: string;
}

export interface MemberArchiveLinksView {
  links: ArchiveLinkView[];
  note: string;
}

/** Fixed archive pages the platform may link, as archive-relative paths. */
export const ARCHIVE_PAGE_PATHS: readonly string[] = ['newmoves/listall/'];

/** The old site's full move list, linked from the freestyle pages. */
export const ARCHIVE_MOVE_LIST_PATH = 'newmoves/listall/';

// Legacy accounts the member load imported whose profile page the old site
// itself answered with an error, so the mirror holds no page for them.
const PROFILE_IDS_WITHOUT_PAGE: ReadonlySet<string> = new Set(['41407', '71999']);

// The import source the member load stamps on an account taken from the old
// site's own data, as opposed to a platform-seeded stand-in or a test row.
const LEGACY_SITE_IMPORT_SOURCE = 'legacy_site_data';

const LEGACY_ID_PATTERN = /^\d+$/;

export const ARCHIVE_LINK_NOTE =
  'From the original footbag.org, in the Legacy Archive, for signed-in members.';

function archiveBase(): string | null {
  return config.archiveUrl ? config.archiveUrl.replace(/\/+$/, '') : null;
}

/** The archive-relative path of a target, or null when its shape is not one
 *  the platform links. Pure: no configuration and no database. */
function archivePathFor(target: ArchiveTarget): string | null {
  switch (target.kind) {
    case 'page':
      return ARCHIVE_PAGE_PATHS.includes(target.path) ? target.path : null;
    case 'memberProfile':
      if (!LEGACY_ID_PATTERN.test(target.legacyMemberId)) return null;
      if (PROFILE_IDS_WITHOUT_PAGE.has(target.legacyMemberId)) return null;
      return `members/profile/${target.legacyMemberId}/`;
    case 'memberGallery':
      if (!LEGACY_ID_PATTERN.test(target.legacyMemberId)) return null;
      return `gallery/member/${target.legacyMemberId}/`;
  }
}

/** The target a hop key names, or null for a key no emitted link carries. */
function targetFromKey(key: string): ArchiveTarget | null {
  if (ARCHIVE_PAGE_PATHS.includes(key)) return { kind: 'page', path: key };
  const profile = /^members\/profile\/(\d+)\/$/.exec(key);
  if (profile) return { kind: 'memberProfile', legacyMemberId: profile[1] };
  const gallery = /^gallery\/member\/(\d+)\/$/.exec(key);
  if (gallery) return { kind: 'memberGallery', legacyMemberId: gallery[1] };
  return null;
}

function isImportedFromLegacySite(legacyMemberId: string): boolean {
  const row = runSqliteRead('findImportSource', () =>
    legacyMembers.findImportSource.get(legacyMemberId),
  ) as { import_source: string | null } | undefined;
  return row?.import_source === LEGACY_SITE_IMPORT_SOURCE;
}

// The platform holds no record of which legacy accounts had a gallery: the
// member load imports no gallery data, and the mirror is not on the app host.
// Until such a record exists no gallery link is emitted, because a link to a
// gallery the account never had is a dead link.
function hasArchivedGallery(_legacyMemberId: string): boolean {
  return false;
}

/** Whether the archive holds the page a target names. */
function targetExists(target: ArchiveTarget): boolean {
  if (archivePathFor(target) === null) return false;
  switch (target.kind) {
    case 'page':
      return true;
    case 'memberProfile':
      return isImportedFromLegacySite(target.legacyMemberId);
    case 'memberGallery':
      return isImportedFromLegacySite(target.legacyMemberId)
        && hasArchivedGallery(target.legacyMemberId);
  }
}

export const archiveLinkService = {
  /**
   * The link for one archive target, or null. Pure over configuration: it
   * checks the target's shape, the viewer and the deployment, not whether the
   * page exists; a caller holding a legacy account id uses memberArchiveLinks,
   * which does.
   */
  archiveUrlFor(target: ArchiveTarget, viewer: ArchiveViewer): { href: string } | null {
    const base = archiveBase();
    if (!base) return null;
    if (!viewer.isMember && target.kind !== 'page') return null;
    const path = archivePathFor(target);
    if (path === null) return null;
    if (config.archiveLoginRedirect) {
      return { href: `${config.publicBaseUrl}/archive?to=${encodeURIComponent(path)}` };
    }
    return { href: `${base}/${path}` };
  },

  /** The archive landing page target the home card and nav item share, or
   *  null for a deployment without an archive. Public: the target itself is
   *  member-gated at the archive edge or by the platform's hop. */
  landingHref(): string | null {
    if (!config.archiveUrl) return null;
    return config.archiveLoginRedirect ? '/archive' : config.archiveUrl;
  },

  /** The old site's full move list, or null for a deployment without an
   *  archive. Linked for every viewer, as the landing page is. */
  moveListHref(): string | null {
    return this.archiveUrlFor({ kind: 'page', path: ARCHIVE_MOVE_LIST_PATH }, { isMember: false })?.href ?? null;
  },

  /**
   * A member's own archived pages, for their own profile: the archived
   * profile and, where the account had one, the archived galleries. Null when
   * there is nothing to link, so the profile draws no empty block.
   */
  memberArchiveLinks(legacyMemberId: string | null, viewer: ArchiveViewer): MemberArchiveLinksView | null {
    if (!legacyMemberId) return null;
    const links: ArchiveLinkView[] = [];
    const profile: ArchiveTarget = { kind: 'memberProfile', legacyMemberId };
    const profileLink = this.archiveUrlFor(profile, viewer);
    if (profileLink && targetExists(profile)) {
      links.push({ href: profileLink.href, label: 'Your Archived Profile' });
    }
    const gallery: ArchiveTarget = { kind: 'memberGallery', legacyMemberId };
    const galleryLink = this.archiveUrlFor(gallery, viewer);
    if (galleryLink && targetExists(gallery)) {
      links.push({ href: galleryLink.href, label: 'Your Archived Galleries' });
    }
    return links.length > 0 ? { links, note: ARCHIVE_LINK_NOTE } : null;
  },

  /**
   * Where the login-gated hop sends a member: the archive page a valid key
   * names, else the landing page. Null for a deployment without an archive.
   * Only a key this service would emit is honoured, so the target is always
   * on the archive host.
   */
  redirectTargetFor(key: string | undefined, viewer: ArchiveViewer): string | null {
    const base = archiveBase();
    if (!base || !config.archiveUrl) return null;
    if (key === undefined) return config.archiveUrl;
    const target = targetFromKey(key);
    if (!target || !targetExists(target)) return config.archiveUrl;
    if (!viewer.isMember && target.kind !== 'page') return config.archiveUrl;
    return `${base}/${archivePathFor(target)}`;
  },
};
