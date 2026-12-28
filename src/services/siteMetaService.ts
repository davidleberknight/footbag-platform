/**
 * SiteMetaService -- crawler and AI-agent discoverability surfaces (read-only).
 *
 * Serves (all public):
 *   - GET /robots.txt: crawl policy. The production build on its canonical www
 *     host allows every user-agent and points at the sitemap; every other
 *     deployment, including production on a temporary pre-cutover hostname,
 *     disallows all crawling, so only the canonical public site reaches a
 *     search index.
 *   - GET /sitemap.xml: every public, indexable URL as an absolute <loc> entry.
 *   - GET /llms.txt: a Markdown map of the site for AI agents.
 *
 * Rendering contract:
 *   - build* methods return plain strings; the route sets the content type.
 *   - Sitemap URLs are absolute, built from config.publicBaseUrl, and cover only
 *     public content: static hubs, plus per-row event, club, net-team, freestyle
 *     trick, set-detail, modifier-detail and family-detail, public
 *     historical-person (Hall of Fame and Big Add Posse), rules, IFPA, and
 *     named-gallery pages. Every listed URL answers 200 to a signed-out
 *     visitor: a page that asks for a login or redirects elsewhere is not
 *     listed. Member profiles are excluded: the
 *     member listing is a welcome page rather than a public directory, and
 *     member enumeration is a privacy boundary. Individual media-item pages are
 *     excluded too -- high-volume and reachable from the named-gallery and
 *     browse pages already listed. Auth, admin, internal, webhook, and health
 *     routes are never listed.
 *   - robots.txt allows all crawlers (search engines and AI agents alike) on
 *     the canonical production host. Private content is kept out of search by per-response noindex
 *     headers and per-page noindex meta, never by naming paths here: a Disallow
 *     line is publicly readable and would advertise the very paths it hides.
 */
import { config } from '../config/env';
import { blogPostHref, newsItemHref } from './newsService';
import { isEventOver } from './eventListing';
import {
  publicEvents, clubs, freestyleTricks, media, newsItems, publicPlayers,
  type PublicArchiveYearRow, type PublicEventSummaryRow, type PublicPastEventRow,
} from '../db/db';
import { freestyleService } from './freestyleService';
import { listGroupedByCategory } from '../lib/rulesLoader';
import { getIfpaDocs } from '../lib/ifpaLoader';

// Public hub and static-content pages with no per-row enumeration. Listed in
// reading order; dynamic detail URLs are appended below.
const STATIC_PUBLIC_PATHS = [
  '/',
  '/news',
  '/blog',
  '/events',
  '/clubs',
  '/freestyle',
  '/freestyle/tricks',
  '/freestyle/records',
  '/freestyle/competition',
  '/freestyle/partnerships',
  '/freestyle/history',
  '/freestyle/sets',
  '/freestyle/glossary',
  '/freestyle/concepts',
  '/freestyle/operators',
  '/freestyle/notation-article',
  '/freestyle/emerging-vocabulary',
  '/freestyle/by-the-numbers',
  '/freestyle/start',
  '/freestyle/add-analysis',
  '/freestyle/combo-analysis',
  '/freestyle/media',
  '/media',
  '/media/browse',
  '/media/member-galleries',
  '/net',
  '/x-square',
  '/golf',
  '/consecutives',
  '/sideline',
  '/hof',
  '/bap',
  '/legal',
  '/community-standards',
  '/rules',
  '/equipment',
  '/equipment/patterns',
  '/ifpa',
];

function baseUrl(): string {
  return config.publicBaseUrl.replace(/\/+$/, '');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// The public event key is the standardized event hashtag without its leading '#'
// (e.g. '#event_2019_worlds' -> 'event_2019_worlds'), matching the
// GET /events/:eventKey route. Club keys follow the same hashtag-minus-'#' rule.
function keyFromTag(tagNormalized: string): string {
  return tagNormalized.replace('#', '');
}

// Every public, indexable path, deduped (a Set preserves first-insertion order,
// so static hubs lead and dynamic detail URLs follow).
function collectPublicPaths(): string[] {
  const paths = new Set<string>(STATIC_PUBLIC_PATHS);

  // Events: upcoming events, plus every past event grouped by archive year
  // and the per-year archive pages. Together these are the publicly browseable
  // event set.
  const nowIso = new Date().toISOString();
  for (const row of publicEvents.listUpcoming.all(nowIso) as PublicEventSummaryRow[]) {
    if (!isEventOver(row, nowIso)) paths.add(`/events/${keyFromTag(row.tag_normalized)}`);
  }
  const archiveYears = (publicEvents.listArchiveYears.all(nowIso) as PublicArchiveYearRow[])
    .filter((row) => isEventOver(row, nowIso))
    .map((row) => row.archive_year);
  for (const year of new Set(archiveYears)) {
    paths.add(`/events/year/${year}`);
    for (const row of publicEvents.listPastByYear.all(nowIso, year) as PublicPastEventRow[]) {
      if (isEventOver(row, nowIso)) paths.add(`/events/${keyFromTag(row.tag_normalized)}`);
    }
  }

  // News: each earlier year holding public items (the current year is the
  // landing page, which redirects from its year address), and every public
  // item's own page.
  const currentNewsYear = Number(nowIso.slice(0, 4));
  for (const yr of newsItems.listPublicYears.all(nowIso) as Array<{ year: number }>) {
    if (yr.year !== currentNewsYear) paths.add(`/news/year/${yr.year}`);
    for (const row of newsItems.listPublicByYear.all(nowIso, String(yr.year)) as Array<{ address_slug: string }>) {
      paths.add(newsItemHref(row.address_slug));
    }
  }

  // Blog: each earlier year holding public posts, the same way, and every
  // public post's own page.
  for (const yr of newsItems.listPublicBlogYears.all(nowIso) as Array<{ year: number }>) {
    if (yr.year !== currentNewsYear) paths.add(`/blog/year/${yr.year}`);
    for (const row of newsItems.listPublicBlogByYear.all(nowIso, String(yr.year)) as Array<{ address_slug: string; author_slug: string }>) {
      paths.add(blogPostHref(row.author_slug, row.address_slug));
    }
  }

  // Clubs: every open (active or inactive) club detail page.
  for (const row of clubs.listOpen.all() as Array<{ tag_normalized: string }>) {
    paths.add(`/clubs/${keyFromTag(row.tag_normalized)}`);
  }

  // History: the Hall of Fame and Big Add Posse records only. Every canonical
  // record is a public page, but these pages are reached by link from public
  // results, not offered as a directory, so listing every person would turn
  // the sitemap into the browse-all list the record pages are meant not to be.
  // A record claimed by an honoured member redirects to the member profile and
  // is left out too.
  for (const row of publicPlayers.listPublicDetailIds.all() as Array<{ person_id: string }>) {
    paths.add(`/history/${row.person_id}`);
  }

  // Freestyle: every active trick page that renders directly. A row the trick
  // route redirects (a modifier or operator row, sent to its modifier page) is
  // left out, using the route's own redirect decision so the two cannot drift.
  for (const row of freestyleTricks.listAll.all() as Array<{ slug: string }>) {
    if (freestyleService.trickRouteRedirectTarget(row.slug)) continue;
    paths.add(`/freestyle/tricks/${row.slug}`);
  }

  // Freestyle: every canonical set-detail page (parallels the trick pages;
  // alias slugs that redirect are excluded by listSitemapSetSlugs).
  for (const slug of freestyleService.listSitemapSetSlugs()) {
    paths.add(`/freestyle/sets/${slug}`);
  }

  // Freestyle: every modifier-detail page (parallels the set pages; set-first
  // slugs that redirect to a set page are excluded by listSitemapModifierSlugs).
  for (const slug of freestyleService.listSitemapModifierSlugs()) {
    paths.add(`/freestyle/modifier/${slug}`);
  }

  // Freestyle: every first-class family-detail page (parallels the set and
  // modifier pages; minor lineages have no page and are excluded).
  for (const slug of freestyleService.listSitemapFamilySlugs()) {
    paths.add(`/freestyle/families/${slug}`);
  }

  // Media: every named gallery (curator and member). Individual media-item
  // pages are not enumerated: they are high-volume and already reachable from
  // these gallery pages and the /media/browse surfaces listed above.
  for (const row of media.listAllNamedGalleries.all() as Array<{ id: string }>) {
    paths.add(`/media/${row.id}`);
  }

  // Rules: every rule detail page across all categories.
  for (const group of listGroupedByCategory()) {
    for (const p of group.pages) {
      paths.add(`/rules/${p.category}/${p.slug}`);
    }
  }

  // IFPA: every governance document.
  for (const doc of getIfpaDocs()) {
    paths.add(`/ifpa/${doc.slug}`);
  }

  return [...paths];
}

export const siteMetaService = {
  buildRobotsTxt(): string {
    if (config.searchIndexable) {
      return ['User-agent: *', 'Allow: /', '', `Sitemap: ${baseUrl()}/sitemap.xml`, ''].join('\n');
    }
    // Anything that is not the canonical public site keeps its whole URL space
    // out of every index: staging, development, and the temporary pre-cutover
    // hostname the production build also answers on.
    return ['User-agent: *', 'Disallow: /', ''].join('\n');
  },

  buildSitemapXml(): string {
    const base = baseUrl();
    const body = collectPublicPaths()
      .map((p) => `  <url>\n    <loc>${escapeXml(base + p)}</loc>\n  </url>`)
      .join('\n');
    return (
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      `${body}\n` +
      '</urlset>\n'
    );
  },

  buildLlmsTxt(): string {
    const b = baseUrl();
    return [
      '# Footbag Worldwide',
      '',
      '> The home of the International Footbag Players Association (IFPA), the worldwide governing body for footbag sports (commonly known as Hacky Sack). The site covers competitive history, tournament results, the freestyle Trick Dictionary, world records, clubs, and official rules.',
      '',
      '## Browse',
      '',
      `- [News](${b}/news): news from IFPA and posts from the footbag community, by year.`,
      `- [Blog](${b}/blog): members' own writing about footbag, by year.`,
      `- [Events](${b}/events): footbag tournaments worldwide, with results and yearly archives.`,
      `- [Clubs](${b}/clubs): footbag clubs and communities by country.`,
      `- [Freestyle](${b}/freestyle): the freestyle Trick Dictionary, families, and notation.`,
      `- [Freestyle records](${b}/freestyle/records): documented consecutive-completion trick records.`,
      `- [Net](${b}/net): footbag net competition, teams, and events.`,
      `- [Rules](${b}/rules): official IFPA rules for each discipline, plus unofficial X-Square rules.`,
      `- [Equipment](${b}/equipment): footbags, shoes, and how to set up each game's court or targets.`,
      `- [Hall of Fame](${b}/hof): inducted members of the footbag Hall of Fame.`,
      `- [Big Add Posse](${b}/bap): the Big Add Posse freestyle honor roll.`,
      '',
      '## About',
      '',
      `- [IFPA governance](${b}/ifpa): IFPA bylaws, articles, and membership structure.`,
      `- [Legal](${b}/legal): privacy, terms of use, copyright, and trademarks.`,
      '',
    ].join('\n');
  },
};
