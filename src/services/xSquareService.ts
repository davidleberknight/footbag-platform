/**
 * XSquareService -- public X-Square landing page (read-only).
 *
 * Serves:
 *   - GET /x-square (public): canonical X-Square section entry. X-Square is the discipline of
 *     2-Square, 4-Square and 5-Square.
 *
 * Rendering contract:
 *   - getXSquarePage() returns PageViewModel<XSquareContent>.
 *   - Static hero carrying the 2-Square artwork as its mascot, an explainer, then 2-Square and
 *     4-Square, each with its cartoon icon beside the heading, an optional curated demo clip (4-Square's
 *     followed by a link to browse every #x_square clip once a live clip beyond the demo carries it)
 *     and internal "More info" links (its rules page under /rules/x-square/, labelled unofficial as that
 *     page is titled, and the court setup section of the equipment page).
 */
import { PageViewModel } from '../types/page';
import { SportSectionContent, SportSectionGame } from '../types/sportSection';
import { loadSiteVideo } from './siteMediaService';
import { hashtagBrowseLink } from './mediaService';
import { sportHashtag } from './sportCategories';

export type XSquareContent = SportSectionContent;

const TWO_SQUARE: SportSectionGame = {
  slug: 'two-square',
  title: '2-Square',
  iconSrc: '/img/sideline-icon-twosquare.svg',
  iconAlt: 'Two figures playing footbag across a line',
  paragraphs: [
    [{ text: '2-Square takes the classic schoolyard square game and combines it with footbag. Score points against your opponent by making the bag drop in their square while keeping it from dropping in yours.' }],
  ],
  demoVideo: null,
  browseVideos: null,
  moreInfo: [
    {
      label: 'Unofficial 2-Square Rules',
      href: '/rules/x-square/2-square',
      external: false,
    },
    {
      label: 'Court Setup',
      href: '/equipment#square-games',
      external: false,
    },
  ],
};

const FOUR_SQUARE: SportSectionGame = {
  slug: 'four-square',
  title: '4-Square',
  iconSrc: '/img/sideline-icon-twosquare.svg',
  iconAlt: 'Players in a four-square footbag layout',
  paragraphs: [
    [{ text: '4-Square is the four-player variant of the same idea: four squares, four players, score points by landing the footbag in someone else\'s square without letting it land in your own. Fast, social, and easy to set up on any flat surface.' }],
  ],
  // Filled per request from the curated 4-Square demo slot, with the link on
  // to every X-Square clip.
  demoVideo: null,
  browseVideos: null,
  moreInfo: [
    {
      label: 'Unofficial 4-Square Rules',
      href: '/rules/x-square/4-square',
      external: false,
    },
    {
      label: 'Court Setup',
      href: '/equipment#square-games',
      external: false,
    },
  ],
};

// IFPA has no adopted 5-Square wording yet, so the block says only what the
// site already states: the court's fifth square, and the scoring all three
// X-Square games share. There is no 5-Square rules page or demo clip.
const FIVE_SQUARE: SportSectionGame = {
  slug: 'five-square',
  title: '5-Square',
  iconSrc: '/img/sideline-icon-twosquare.svg',
  iconAlt: 'Players in a five-square footbag layout',
  paragraphs: [
    [{ text: '5-Square adds a fifth square in the center of the 4-Square court. The game is the same: score points by landing the footbag in another player\'s square without letting it land in your own.' }],
  ],
  demoVideo: null,
  browseVideos: null,
  moreInfo: [
    {
      label: 'Court Setup',
      href: '/equipment#square-games',
      external: false,
    },
  ],
};

export const xSquareService = {
  getXSquarePage(): PageViewModel<XSquareContent> {
    const demoVideo = loadSiteVideo('four_square_demo');
    const browseVideos = hashtagBrowseLink(
      sportHashtag('x_square'), 'Browse X-Square Videos', demoVideo ? 1 : 0,
    );
    return {
      seo: { title: 'X-Square' },
      page: {
        sectionKey: 'x-square',
        pageKey: 'x_square_home',
        title: 'X-Square',
        intro: '2-Square, 4-Square and 5-Square.',
      },
      content: {
        mascot: { src: '/img/sideline-icon-twosquare.svg', alt: 'Two figures playing footbag across a line' },
        explainer: {
          heading: 'What Is X-Square?',
          paragraphs: [
            [{ text: 'X-Square covers 2-Square, 4-Square and 5-Square. Each player defends a square and scores by making the footbag drop in another player\'s square. All three are sideline games. A tournament director may offer X-Square, and each of its games, either for fun or as a competition.' }],
          ],
        },
        games: [TWO_SQUARE, { ...FOUR_SQUARE, demoVideo, browseVideos }, FIVE_SQUARE],
      },
    };
  },
};
