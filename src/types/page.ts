export interface SeoMeta {
  title: string;
  fullTitle?: string;
  description?: string;
  // Marks a public page do-not-index (login, register, password, and other thin
  // auth/onboarding pages). The layout emits a robots noindex meta when set.
  noindex?: boolean;
  // An absolute image address for the page's social preview (`og:image`). The
  // layout prefers it over the site logo, which stands in when it is absent.
  imageUrl?: string;
  // The page's own address, as a site path with only the query parameters that
  // identify it (the page number, the hashtags that select a result), for the
  // layout's canonical link and `og:url`. A paged or hashtag-filtered page sets
  // it to the address its own pager links to for the current page, so a search
  // engine indexes each page and each result on its own, and every other
  // parameter (tracking, sort) stays out. Absent, the canonical is the path.
  canonicalPath?: string;
}

import type { OutcomeTone } from '../lib/outcomeNotice';

export interface PageMeta {
  sectionKey: string;
  pageKey: string;
  title: string;
  eyebrow?: string;
  intro?: string;
  notice?: string;
  /**
   * Which of the message tones `notice` carries, when it reports the outcome of
   * something the reader just did. Omitted for a standing notice that reports
   * no outcome, which renders informational. The vocabulary and the treatment
   * each tone takes live in the view-layer rule.
   */
  noticeTone?: OutcomeTone;
  /**
   * The instructions block that opens every administrator page: what the
   * screen does, why it exists, how to use it, and the consequences a reader
   * would not guess. A confirm page names its step in `what` and carries its
   * caution as the heads-up, so `why` and `how` are optional there.
   */
  instructions?: AdminInstructions;
  /**
   * Seconds to wait, when a member search on this page was refused by its
   * rate limit. The page still renders, with the wait notice in its form, and
   * the controller sends it at 429 with this as Retry-After.
   */
  rateLimitRetryAfterSeconds?: number;
}

export interface AdminInstructions {
  what: string;
  why?: string;
  how?: string;
  headsUp?: string[];
}

export interface NavLink {
  label: string;
  href: string;
}

export interface BreadcrumbLink {
  label: string;
  href?: string;
}

export interface ContextLink extends NavLink {
  variant?: 'primary' | 'outline';
}

export interface SiblingNav {
  previous?: NavLink;
  next?: NavLink;
}

export interface NavigationMeta {
  breadcrumbs?: BreadcrumbLink[];
  siblings?: SiblingNav;
  contextLinks?: ContextLink[];
}

// The one error page every failing route renders. The status digit is carried
// in the view-model rather than written into the template, so the number the
// visitor reads is always the status the response actually carries.
export interface ErrorPageContent {
  statusCode: number;
  paragraphs: string[];
  // Paragraphs after the plain ones that carry links, each a run of text and
  // link segments; an `external` link leaves the site.
  linkedParagraphs?: ErrorProseSegment[][];
  actions: NavLink[];
}

export interface ErrorProseSegment {
  text: string;
  href?: string;
  external?: boolean;
}

// A benefit the viewing member does not hold, rendered where the control it
// unlocks would otherwise have been, and on the refusal page behind a form that
// control leads to. Two sentences saying what the benefit is and what unlocks
// it, and the one control that does: the route to buying the tier.
export interface TierBenefitNotice {
  lead: string;
  explanation: string;
  upgradeLabel: string;
  upgradeHref: string;
}

export interface PageViewModel<TContent = Record<string, unknown>> {
  seo: SeoMeta;
  page: PageMeta;
  navigation?: NavigationMeta;
  content: TContent;
}
