/**
 * GolfService -- public Footbag Golf landing page (read-only).
 *
 * Serves:
 *   - GET /golf (public): canonical golf section entry.
 *
 * Rendering contract:
 *   - getGolfPage() returns PageViewModel<GolfContent>.
 *   - Static hero carrying the golf artwork as its mascot, then the Footbag Golf section with its
 *     curated demo clip (absent until the curator seed stores it), a link to browse every #golf clip
 *     once a live clip beyond the demo carries it, and internal "More info" links (the golf rules, the golf section of the
 *     equipment page). The section repeats no icon, since the hero carries the artwork.
 */
import { PageViewModel } from '../types/page';
import { SportSectionContent, SportSectionGame } from '../types/sportSection';
import { loadSiteVideo } from './siteMediaService';
import { hashtagBrowseLink } from './mediaService';
import { sportHashtag } from './sportCategories';

export type GolfContent = SportSectionContent;

const FOOTBAG_GOLF: SportSectionGame = {
  slug: 'footbag-golf',
  title: 'Footbag Golf',
  iconSrc: null,
  iconAlt: '',
  paragraphs: [
    [{ text: 'In the same way disc golf combines traditional golf with disc throwing, footbag golf combines it with kicking. Set up a small course with obstacles and trees, pick a target hole, and try to kick the footbag into it in as few shots as possible.' }],
  ],
  // Filled per request from the curated golf demo slot, with the link on to
  // every golf clip.
  demoVideo: null,
  browseVideos: null,
  moreInfo: [
    {
      label: 'IFPA Footbag Golf Rules (Article IV)',
      href: '/rules/golf/footbag-golf',
      external: false,
    },
    {
      label: 'Golf Equipment',
      href: '/equipment#golf',
      external: false,
    },
  ],
};

export const golfService = {
  getGolfPage(): PageViewModel<GolfContent> {
    const demoVideo = loadSiteVideo('golf_demo');
    const browseVideos = hashtagBrowseLink(
      sportHashtag('golf'), 'Browse Golf Videos', demoVideo ? 1 : 0,
    );
    return {
      seo: { title: 'Golf' },
      page: {
        sectionKey: 'golf',
        pageKey: 'golf_home',
        title: 'Footbag Golf',
        intro: 'Kick a footbag around a course in as few kicks as possible.',
      },
      content: {
        mascot: { src: '/img/sideline-icon-golf.svg', alt: 'Footbag flying toward a golf flag' },
        explainer: null,
        games: [{ ...FOOTBAG_GOLF, demoVideo, browseVideos }],
      },
    };
  },
};
