/**
 * View-model shapes shared by the sport section landing pages that present a
 * list of games (X-Square, Golf, Sideline), all rendered through the
 * `sport-section` partial.
 */
import type { SiteVideo } from '../services/siteMediaService';

export interface SportSectionMoreInfoLink {
  label: string;
  href: string;
  external: boolean;
}

// A game's demo clip is a curated site-media slot, so it carries hashtags and
// is found by browsing media like any other video.
export type SportSectionDemoVideo = SiteVideo;

export interface SportSectionGame {
  slug: string;
  title: string;
  iconSrc: string | null;
  iconAlt: string;
  paragraphs: SportSectionProseSegment[][];
  demoVideo: SportSectionDemoVideo | null;
  // The way on from the game's demo to every clip carrying the sport's
  // hashtag; null unless a live clip beyond the demo carries it, so the link
  // never repeats the clip the page already plays.
  browseVideos: { label: string; href: string } | null;
  moreInfo: SportSectionMoreInfoLink[];
}

/** A run of paragraph text; one carrying `href` renders as an internal link. */
export interface SportSectionProseSegment {
  text: string;
  href?: string;
  /** The link leaves the site, so it renders through the externalLink helper. */
  external?: boolean;
}

export interface SportSectionExplainer {
  /** Anchor for an explainer that is itself a subsection a link elsewhere opens. */
  id?: string;
  heading: string;
  paragraphs: SportSectionProseSegment[][];
}

export interface SportSectionContent {
  mascot: { src: string; alt: string } | null;
  explainer: SportSectionExplainer | null;
  games: SportSectionGame[];
}
