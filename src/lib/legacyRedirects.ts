/**
 * Where an old footbag.org address goes on this site, as a permanent redirect.
 *
 * Three steps, first match wins:
 *  1. the hand-kept list of addresses outside pages cite, each to the public
 *     page carrying what the citing page sends its reader for;
 *  2. an old event page, to that same event;
 *  3. a section rule, to the landing page of the section that replaced the old
 *     one, so a reader starts in the right place.
 * An old section with no single successor (the FAQ, the reference wiki) has no
 * rule and answers the standard not-found page. Old member pages never have
 * one: the same answer for every address reveals nothing about who has an
 * account. No address is redirected into the members-only archive, because a
 * reader arriving from an outside page would meet a sign-in wall and a crawler
 * cannot pass it.
 *
 * Each target is a fixed path on this site, never built from the request, and is
 * never itself an old address, so every redirect is a single hop. The bare
 * footbag.org host is sent to www at the edge with its path kept, so the
 * application sees each source on one host only.
 *
 * Keys and prefixes are lowercase without a trailing slash;
 * `legacyRedirectTarget` folds a request path the same way, matching Express's
 * case-insensitive, slash-tolerant route matching.
 */
import { LEGACY_EVENT_KEYS } from './legacyEventRedirects';

const LEGACY_REDIRECTS: Readonly<Record<string, string>> = Object.freeze({
  // The freestyle move list, cited for its list of tricks.
  '/movelist': '/freestyle/tricks',
  // The same move list under its older address, cited for its breakdown by ADD.
  '/freestyle/index.html': '/freestyle/tricks?view=add',
  // The rulebook's general chapter, cited for the footbag specifications.
  '/rules/chapter/100': '/rules/general/general',
  // The IFPA rulebook chapters, one per sport, cited sport by sport.
  '/rules/chapter/200': '/rules/consecutives/footbag-consecutive',
  '/rules/chapter/300': '/rules/net/footbag-net',
  '/rules/chapter/400': '/rules/golf/footbag-golf',
  '/rules/chapter/500': '/rules/freestyle/footbag-freestyle',
  '/reference/-/footbag_net_rules': '/rules/net/footbag-net',
  // The FAQ on where footbag came from: the 1972 origin and the Hacky Sack brand.
  '/faq/show/941272106': '/hof',
  // The FAQ on what freestyle is: routines to music, alone or in pairs.
  '/faq/show/941275559': '/freestyle/competition#competition-formats',
  // The FAQ on world records, which are the consecutive-kicks records.
  '/faq/show/941274599': '/consecutives',
  // The short tutorial on reading Jobs notation.
  '/freestyle/5-minute-notation.html': '/freestyle/concepts#jobs-notation',
  // Event pages cited for their results.
  '/events/show/1741024635': '/events/event_2025_worlds_france',
  '/events/show/1226679678': '/events/event_2009_worlds_germany',
  '/events/show/1646387871': '/events/event_2022_worlds_poland',
  '/events/show/1646855336': '/events/event_2022_22nd_annual_ifpa_european_footbag_championships',
  '/events/show/1668541701': '/events/event_2022_xxii_polish_footbag_championships_warsaw',
  '/events/show/1624971880': '/events/event_2021_21st_ifpa_european_footbag_net_championships',
  '/events/show/1600984774': '/events/event_2020_xx_polish_footbag_championships_warsaw',
  '/worlds2003/results.html': '/events/event_2003_worlds_czech_republic',
  '/worlds96/results.html': '/events/event_1996_worlds_canada',
  '/worlds2011': '/events/event_2011_worlds_finland',
  '/worlds2015': '/events/event_2015_worlds_denmark',
  '/events/show/1265745512': '/events/event_2010_worlds_united_states',
  '/events/show/1706036811': '/events/event_2024_worlds_canada',
  '/events/show/1776258399': '/events/event_2026_26th_ifpa_european_footbag_championships',
  '/events/show/1774365796': '/events/event_2026_44th_annual_east_coast_footbag_championships',
  '/events/show/1043096425': '/events/event_1985_east_coast_championships_3rd_annual',
  // The Hall of Fame's founding page.
  '/worlds97/hall-of-fame.html': '/hof',
  // The Hall of Fame's member group, cited for its list of members.
  '/groups/list/hof': '/hof',
  '/groups/list/85': '/hof',
  // A club's listing, linked from the club's own site.
  '/clubs/show/nyfa': '/clubs/club_usa_new_york',
  // A club's listing, linked from a footbag maker's posts about the club.
  '/clubs/show/1230848919': '/clubs/club_canada_montreal_aki_quebec',
  // The club directory, cited as where to find a club.
  '/clubs/index': '/clubs',
  // The footbags section, cited for buying and choosing a footbag.
  '/footbags': '/equipment',
  // The sewing patterns for making a footbag, cited by guides to making one;
  // the equipment section's patterns page carries them.
  '/footbags/patterns': '/equipment/patterns',
  // The old sections' single-page addresses.
  '/net.html': '/net',
  '/ifpa.html': '/ifpa',
  '/events.html': '/events',
  '/equipment.html': '/equipment',
});

/**
 * Old sections, by how their addresses open, and the section that replaced each.
 * They are tried before this site's own routes, so an opening must be one no
 * page here can have: an event's address opens `event_`, a club's `club_`, and a
 * news item's with its date.
 */
const LEGACY_SECTIONS: ReadonlyArray<readonly [prefix: string, target: string]> = [
  ['/events/show', '/events'],
  ['/events/list', '/events'],
  ['/events/past', '/events'],
  ['/events/results_year_', '/events'],
  ['/events/vcal', '/events'],
  ['/registration', '/events'],
  ['/calendar', '/events'],
  // Each year's World Championships site: worlds94 to worlds99, then worlds2000 on.
  ['/worlds9', '/events'],
  ['/worlds2', '/events'],
  ['/clubs/show', '/clubs'],
  ['/clubs/list', '/clubs'],
  ['/clubs/clubid_', '/clubs'],
  ['/clubs/country_', '/clubs'],
  ['/clublist', '/clubs'],
  ['/rules/chapter', '/rules'],
  ['/newmoves', '/freestyle/tricks'],
  ['/moves', '/freestyle/tricks'],
  ['/gallery', '/media'],
  ['/news/list', '/news'],
  ['/groups', '/ifpa'],
  ['/footbags/', '/equipment'],
];

const OLD_EVENT_PAGE = /^\/events\/show\/(\d+)$/;

/** The old addresses to register, in the case they are listed. */
export const LEGACY_REDIRECT_PATHS: readonly string[] = Object.keys(LEGACY_REDIRECTS);

/** The route patterns that catch every address the section rules answer. */
export const LEGACY_SECTION_PATTERNS: readonly string[] = LEGACY_SECTIONS.map(([prefix]) => `${prefix}*`);

/**
 * The redirect target for an old address, or undefined when it has none. The
 * query string is not part of `path`, so it never affects the match.
 */
export function legacyRedirectTarget(path: string): string | undefined {
  const key = path.length > 1 ? path.replace(/\/+$/, '').toLowerCase() : path;
  if (Object.prototype.hasOwnProperty.call(LEGACY_REDIRECTS, key)) return LEGACY_REDIRECTS[key];
  const eventId = OLD_EVENT_PAGE.exec(key)?.[1];
  if (eventId !== undefined && Object.prototype.hasOwnProperty.call(LEGACY_EVENT_KEYS, eventId)) {
    return `/events/${LEGACY_EVENT_KEYS[eventId]}`;
  }
  return LEGACY_SECTIONS.find(([prefix]) => key.startsWith(prefix))?.[1];
}
