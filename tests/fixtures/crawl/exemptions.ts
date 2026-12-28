/**
 * Typed, reasoned exemptions for the crawls.
 *
 * An exemption is never a silent skip: each names its reason class and says in
 * a sentence why the route cannot be reached or why the finding stands. Every
 * exemption must still match something on every run; one that matches nothing
 * is stale and fails, so a fixed defect or a newly reachable route sheds its
 * exemption instead of leaving a hole for the next route that takes its name.
 *
 * A `known-defect` exemption records a real defect the crawl found and leaves
 * the oracle in place for every other page: it names the page, the defect and
 * what a visitor meets, and is deleted by the change that fixes it.
 */
import type { ExemptionReason, Finding, OracleName, RouteExemption } from './oracles';
import { LEGACY_REDIRECT_PATHS, LEGACY_SECTION_PATTERNS } from '../../../src/lib/legacyRedirects';

export interface FindingExemption {
  oracle: OracleName;
  /** The page (or target) the finding is about. */
  url: RegExp;
  /** The finding's problem text. */
  problem: RegExp;
  /** Where the target was found, when the defect is in the page that rendered it. */
  via?: RegExp;
  reason: Extract<ExemptionReason, 'known-defect' | 'harness-by-design'>;
  why: string;
}

/**
 * Split findings into those an exemption covers and those that stand, and
 * report which exemptions matched nothing.
 */
export function applyFindingExemptions(
  findings: readonly Finding[],
  exemptions: readonly FindingExemption[],
): { open: Finding[]; stale: FindingExemption[] } {
  const used = new Set<FindingExemption>();
  const open: Finding[] = [];
  for (const f of findings) {
    const ex = exemptions.find((e) => e.oracle === f.oracle && e.url.test(f.url) && e.problem.test(f.problem)
      && (!e.via || e.via.test(f.via)));
    if (ex) used.add(ex);
    else open.push(f);
  }
  return { open, stale: exemptions.filter((e) => !used.has(e)) };
}

/**
 * The GET paths that write by design, each the platform's named exception to
 * the rule that opening a page changes nothing. The testkit shortcuts sign a
 * tester in as a persona, or build an account for a real record, from a plain
 * link, and never run in production. The email-verification link verifies and
 * signs the member in on one click, because a link in an email can only make a
 * GET.
 */
const GET_WRITES_BY_DESIGN = [
  /^\/dev\/switch(?:\?|$)/,
  /^\/dev\/login(?:\?|$)/,
  /^\/dev\/build-claim(?:\?|$)/,
  /^\/verify\?t=[^&#]+$/,
];

export function getWritesByDesign(url: string): boolean {
  return GET_WRITES_BY_DESIGN.some((re) => re.test(url));
}

// The public pages that render no meta description today, each an exact path
// (with any query), so a new page without one is still caught.
const NO_DESCRIPTION_PAGES = [
  '', 'bap', 'clubs', 'clubs/usa', 'clubs/club_crawlville(?:_net)?', 'events', 'freestyle/media', 'hof',
  'ifpa', 'login', 'media',
  'media/browse', 'media/member-galleries', 'media/curated-galleries','media/gallery_[a-z0-9_]+', 'members/canary_shown',
  'net', 'password/forgot', 'consecutives', 'register', 'rules', 'rules/[a-z-]+/[a-z0-9-]+', 'sideline',
  'x-square', 'golf', 'history/[A-Za-z0-9_-]+',
  'media/item/[A-Za-z0-9_]+', 'media/gallery_[a-z0-9_]+/[A-Za-z0-9_]+',
];

/** Findings the full crawls raise today that are recorded rather than fixed here. */
export const CRAWL_FINDING_EXEMPTIONS: readonly FindingExemption[] = [
  {
    oracle: 'seo', reason: 'known-defect',
    url: new RegExp(`^/(?:${NO_DESCRIPTION_PAGES.join('|')})(?:\\?.*)?$`),
    problem: /^public page has no meta description$/,
    why: 'These public pages render no meta description, so a search result shows whatever text '
      + 'the engine scrapes; the search-engine readiness standard requires one on every public page.',
  },
  {
    oracle: 'markup', reason: 'known-defect',
    url: /^\/admin\/freestyle\/consecutive-records$/,
    problem: /^unique-landmark /,
    why: 'The consecutive-records admin page renders two landmarks of the same kind with no '
      + 'distinguishing name, so landmark navigation cannot tell them apart.',
  },
  {
    oracle: 'markup', reason: 'known-defect',
    url: /^\/media\/(?:item|gallery_[a-z0-9_]+)\/[A-Za-z0-9_]+(?:\?.*)?$/,
    problem: /^unique-landmark /,
    why: 'The media item viewer renders its pager as a second navigation landmark with no '
      + 'distinguishing name, so landmark navigation cannot tell it from the site navigation.',
  },
  {
    oracle: 'seo', reason: 'harness-by-design',
    url: /^\/dev\/personas$/,
    problem: /^public page has no meta description$/,
    why: 'The persona catalog is development and staging test scaffolding, never served in '
      + 'production and kept out of every index, so it carries no search description.',
  },
  {
    oracle: 'shown-but-refused', reason: 'harness-by-design',
    url: /^\/dev\/login\?as=(?:deceased|deceased_past_revert|deceased_with_record|del_grace_elapsed|del_grace_hof|del_grace_open|purged_hof|purged_member|unverified)$/,
    problem: /^signed-in persona redirected to log in/,
    why: 'The persona catalog offers a login link for each persona whose login is refused, so a '
      + 'tester can see the refusal; landing on the login page is the behaviour being shown.',
  },
  {
    oracle: 'redirect-chain', reason: 'harness-by-design',
    url: /^\/dev\/login\?as=[a-z0-9_]+$/,
    problem: /^redirects more than once: to \/login, then to /,
    via: /^\/dev\/personas$/,
    why: 'A refused login lands on the login page, as a visitor\'s would; a tester already signed in '
      + 'as someone else is then sent on from there to their own page, as any signed-in member is.',
  },
];

/** Fragment-link findings the crawl's seeded data cannot satisfy. */
export const FRAGMENT_FINDING_EXEMPTIONS: readonly FindingExemption[] = [];

/** Duplicate-title findings across the anonymous crawl, recorded rather than fixed here. */
export const TITLE_FINDING_EXEMPTIONS: readonly FindingExemption[] = [
  {
    oracle: 'seo', reason: 'known-defect',
    url: /^\/media\/gallery_[a-z0-9_]+\/[A-Za-z0-9_]+$/,
    problem: /^title "[^"]*" shared by 2 pages: \/media\/gallery_[a-z0-9_]+\/[A-Za-z0-9_]+, \/media\/item\/[A-Za-z0-9_]+\?/,
    why: 'A media item reached through a named gallery and through a tag query is two pages with '
      + 'two canonical addresses and one title, so a search engine indexes the same item twice.',
  },
];

/** Findings only the persona sweep raises, recorded rather than fixed here. */
export const SWEEP_FINDING_EXEMPTIONS: readonly FindingExemption[] = [
  {
    oracle: 'shown-but-refused', reason: 'harness-by-design',
    url: /^\/login$/,
    via: /^\/$/,
    problem: /^registrant still onboarding offered a member action and redirected into the wizard/,
    why: 'The home page renders the same Members card for every viewer, and it opens the login page; '
      + 'a signed-in registrant who follows it lands on the next outstanding onboarding task, which is '
      + 'where signing in takes them. A login link first met on any other page is still a finding.',
  },
];

/** Sitemap findings recorded rather than fixed here. */
export const SITEMAP_FINDING_EXEMPTIONS: ReadonlyArray<{ entry: RegExp; problem: RegExp; reason: 'known-defect'; why: string }> = [];

function group(reason: ExemptionReason, why: string, keys: string[]): RouteExemption[] {
  return keys.map((k) => {
    const [method, ...rest] = k.split(' ');
    return { method, path: rest.join(' '), reason, why };
  });
}

/** Served routes the full crawls cannot reach, each with its reason. */
export const ROUTE_EXEMPTIONS: readonly RouteExemption[] = [
  ...group('machine-caller',
    'Called by a machine with its own authority (a signed provider webhook, the internal job hook, '
    + 'or a mail client\'s one-click unsubscribe), never by a rendered link or form.', [
      'POST /ipc/job-events', 'POST /payments/webhook', 'POST /email/unsubscribe',
    ]),
  ...group('script-requested',
    'Requested by page script (suggestion lookups, the direct-upload signing and finalize calls, '
    + 'and the upload job status poll), never rendered as a link or form.', [
      'GET /tags/suggest', 'GET /freestyle/search/suggest',
      'POST /admin/curator/upload/sign', 'POST /admin/curator/upload/finalize',
      'GET /admin/curator/upload/jobs/:jobId',
    ]),
  ...group('event-stream', 'A server-sent event stream that never ends, so a walk cannot read it.', [
    'GET /admin/curator/upload/jobs/:jobId/events',
  ]),
  ...group('session-ending', 'Ends the crawling persona\'s session, so the walk never follows it.', [
    'POST /logout',
  ]),
  ...group('probed-directly',
    'Re-seeds every persona, so the walk skips it and a dedicated case in this suite probes it.', [
      'POST /dev/personas/refresh',
    ]),
  ...group('compatibility-redirect',
    'The short address of the off-site community forum, kept for anyone who types or cites it; the '
    + 'site\'s own links go straight to the forum, so their hover text shows where they lead.', [
      'GET /forum',
    ]),
  ...group('mailed-token',
    'Reached only from a link mailed to the member carrying a one-time token; no crawl seeds a captured message.', [
      'GET /verify', 'POST /verify/resend', 'GET /email/unsubscribe', 'GET /password/reset', 'POST /password/reset',
    ]),
  ...group('harness-by-design',
    'The captured-mail viewer is test scaffolding the persona catalog names in its instructions '
    + 'rather than links; a tester opens it by address.', [
      'GET /dev/outbox',
    ]),
  ...group('harness-by-design',
    'Builds and claims an account for a real legacy record, a change on shared staging the persona '
    + 'refresh never undoes, so no page offers it; the real-data leg and the build-claim route '
    + 'suite drive it by address.', [
      'GET /dev/build-claim',
    ]),
  ...group('valid-submission-only',
    'The form is rendered only on the page a valid first submission returns (a confirmation step, a '
    + 'checkout, a registration acknowledgement); the empty-body probe stops at validation.', [
      'POST /admin/admin-roles/grant/confirm', 'POST /admin/admin-roles/:memberId/revoke/confirm',
      'POST /admin/mailing-lists/:slug/compose/edit', 'POST /admin/mailing-lists/:slug/compose/send',
      'POST /admin/honor-grants/grant/confirm', 'POST /admin/honor-grants/remove/confirm',
      'POST /admin/honor-grants/board/set/confirm', 'POST /admin/honor-grants/board/remove/confirm',
      'POST /admin/members/:memberId/name/confirm', 'POST /admin/members/:memberId/slug/confirm',
      'POST /admin/members/:memberId/tier/confirm', 'POST /admin/members/:memberId/active-player/confirm',
      'POST /admin/members/:memberId/profile/confirm', 'POST /admin/members/:memberId/avatar/remove/confirm',
      'POST /admin/members/:memberId/bio/clear/confirm',
      'POST /admin/members/:memberId/login-email/confirm', 'POST /admin/members/:memberId/claim/undo/confirm',
      'POST /admin/events/:eventId/results/entries/:entryId/remove/confirm',
      'POST /admin/members/:memberId/deceased/confirm', 'POST /admin/members/:memberId/deceased/revert/confirm',
      'POST /admin/members/:memberId/delete/confirm',
      'POST /admin/members/:memberId/restrict/confirm',
      'POST /admin/members/:memberId/restrict/lift/confirm',
      'POST /admin/members/:memberId/discipline/confirm',
      'POST /admin/historical-records/:personId/deceased/confirm',
      'POST /admin/historical-records/:personId/deceased/revert/confirm',
      'POST /admin/historical-records/:personId/correction/confirm',
      'POST /admin/events/:eventId/results/entries/:entryId/confirm',
      'POST /admin/events/:eventId/results/entries/add/confirm',
      'POST /admin/events/:eventId/results/disciplines/:disciplineId/confirm',
      'POST /admin/work-queue/:id/link-help/approve/confirm',
      'POST /admin/clubs/:clubId/content/confirm', 'POST /admin/clubs/:clubId/hashtag/confirm',
      'POST /admin/club-cleanup/combine/confirm',
      'POST /admin/events/:eventId/details/confirm', 'POST /admin/events/:eventId/description/clear/confirm',
      'POST /admin/events/:eventId/divisions/:divisionId/confirm',
      'POST /admin/events/:eventId/divisions/:divisionId/remove/confirm',
      'POST /admin/events/:eventId/registrations/:registrationId/attendance/confirm',
      'POST /admin/events/:eventId/registrations/add/confirm',
      'POST /admin/events/:eventId/registrations/:registrationId/edit/confirm',
      'POST /events/:eventKey/results',
      'POST /admin/clubs/:clubId/leadership/demote/confirm', 'POST /admin/tags/retire/confirm',
      'POST /history/:personId/claim/confirm', 'GET /register/check-email',
      'GET /payments/success', 'GET /payments/cancel', 'GET /payments/checkout/:sessionId',
      'POST /payments/checkout/:sessionId/confirm', 'POST /payments/checkout/:sessionId/cancel',
      'POST /payments/checkout/:sessionId/decline', 'GET /register/wizard/complete',
    ]),
  ...group('compatibility-redirect',
    'Old footbag.org addresses that outside pages link to; no page of this site links to them.', [
      `GET ${LEGACY_REDIRECT_PATHS.join('|')}`,
      `GET ${LEGACY_SECTION_PATTERNS.join('|')}`,
    ]),
  ...group('compatibility-redirect',
    'The page\'s former address, kept for links already shared; no page of this site links to it.', [
      'GET /freestyle/observational', 'GET /media/freestyle-tutorials', 'GET /freestyle/about',
    ]),
  ...group('unlinked-page',
    'A served page that no rendered page links to, reachable only by typing its address.', [
      'GET /freestyle/tricks/:add(\\d+)',
    ]),
  ...group('fixture-gap',
    'The crawl fixture seeds no row or state that renders a link or form to this route (no '
    + 'avatar, restricted account, deceased record, work-queue item of this kind, payment report, flagged media, curator '
    + 'media, notation candidate, net team, event with results, '
    + 'organizer task, archive configuration, claimable record, second club for the persona, '
    + 'club the cleanup rules would demote, club quiet for two years, admin club or event search '
    + 'result, bounced address, event or club cover photo, or standing report that a club is no '
    + 'longer active).', [
      'POST /events/:eventKey/cover-photo/remove', 'POST /clubs/:key/cover-photo/remove',
      'POST /clubs/:key/report/withdraw',
      'GET /events/:eventKey/results/exception', 'POST /events/:eventKey/results/exception',
      'POST /admin/work-queue/:id/results-exception/grant', 'POST /admin/work-queue/:id/results-exception/decline',
      'POST /members/:memberKey/email-preferences/recover',
      'POST /admin/club-cleanup/apply-rules',
      'POST /admin/club-cleanup/:clubId/contact-coleaders',
      'POST /admin/members/:memberId/avatar/remove',
      'POST /admin/members/:memberId/restrict/lift',
      'POST /admin/members/:memberId/reset-link',
      'POST /admin/historical-records/:personId/deceased','POST /admin/historical-records/:personId/deceased/revert',
      'GET /admin/historical-records/:personId/correction', 'POST /admin/historical-records/:personId/correction',
      'GET /admin/events/:eventId/results',
      'GET /admin/events/:eventId/results/entries/add', 'POST /admin/events/:eventId/results/entries/add',
      'GET /admin/events/:eventId/results/entries/:entryId',
      'POST /admin/events/:eventId/results/entries/:entryId',
      'POST /admin/events/:eventId/results/entries/:entryId/remove',
      'GET /admin/events/:eventId/results/disciplines/:disciplineId',
      'POST /admin/events/:eventId/results/disciplines/:disciplineId',
      'POST /admin/work-queue/:id/resolve', 'POST /admin/work-queue/:id/dismiss', 'POST /admin/work-queue/:id/unpark',
      'POST /admin/work-queue/:id/link-help/dispute-revert',
      'POST /admin/work-queue/:id/link-help/dispute-revert/confirm',
      'POST /admin/email-log/:id/review', 'POST /admin/alarms/:id/acknowledge', 'GET /admin/broadcasts/:id',
      'GET /admin/events/:eventId/divisions/:divisionId', 'POST /admin/events/:eventId/divisions/:divisionId',
      'POST /admin/events/:eventId/divisions/:divisionId/remove',
      'POST /admin/events/:eventId/registrations/:registrationId/cancel',
      'POST /admin/events/:eventId/registrations/:registrationId/attendance',
      'GET /admin/events/:eventId/registrations/add', 'POST /admin/events/:eventId/registrations/add',
      'GET /admin/events/:eventId/registrations/:registrationId/edit',
      'POST /admin/events/:eventId/registrations/:registrationId/edit',
      'POST /admin/tags/retire',
      'GET /admin/freestyle/notation-backlog/:candidateId/author',
      'POST /admin/freestyle/notation-backlog/:candidateId/author',
      'GET /admin/freestyle/notation-backlog/:candidateId/publish',
      'POST /admin/freestyle/notation-backlog/:candidateId/publish',
      'GET /admin/curator/media/:id/edit', 'POST /admin/curator/media/:id/edit', 'POST /admin/curator/media/:id/delete',
      'GET /media/curated-galleries',
      'POST /admin/media-flags/flags/:flagId/clear', 'POST /admin/media-flags/:mediaId/delete',
      'POST /admin/media-flags/:mediaId/no-action', 'POST /admin/media-flags/:mediaId/flag',
      'POST /admin/media-flags/:mediaId/retry-removal',
      'GET /archive', 'POST /clubs/make-primary', 'POST /clubs/:key/reactivate',
      'GET /history/:personId/claim', 'POST /members/:memberKey/vouch',
      'POST /register/wizard/legacy_claim/claim', 'POST /register/wizard/legacy_claim/claim-with-surname',
      'POST /register/wizard/legacy_claim/birth-date',
      'POST /register/wizard/club_affiliations/submit', 'POST /register/wizard/club_affiliations/none',
    ]),
];

/**
 * Private values no crawled page renders to anyone in their audience, so their
 * positive control cannot run in this fixture; the leak check still guards
 * every page against them.
 */
export const CANARY_CONTROL_EXEMPTIONS: ReadonlyArray<{ field: string; reason: 'fixture-gap'; why: string }> = [];
