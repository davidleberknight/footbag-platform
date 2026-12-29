/**
 * NetService -- public footbag-net landing page (read-only).
 *
 * Serves (public):
 *   - GET /net: portal landing (hero/mascot, narrative with the demo clip, a short match-highlights
 *     video once its curated item is stored, Singles/Doubles competition-format cards, a link to
 *     browse every #net video once a live clip beyond the page's demo carries #net, and Explore
 *     cards linking the events pages, the net rules and the net equipment section).
 *
 * Rendering contract:
 *   - The page method returns PageViewModel<NetHomeContent>. Its content is authored in this file,
 *     so the page reads no competition data; results live on the event and player pages.
 */
import { PageViewModel } from '../types/page';
import { loadSiteVideo, loadSiteVideoMedia } from './siteMediaService';
import { VideoMedia } from './videoMedia';
import { hashtagBrowseLink } from './mediaService';
import { sportHashtag } from './sportCategories';

// ---------------------------------------------------------------------------
// View-model types
// ---------------------------------------------------------------------------

interface NetLandingExplainer {
  heading:    string;
  paragraphs: string[];
}

interface NetCompetitionFormat {
  slug:           'singles' | 'doubles';
  title:          string;
  paragraph:      string;
  media:          VideoMedia | null;
}

interface NetDemoVideo {
  mp4Url:    string;
  posterUrl: string;
  caption:   string;
}

interface NetHighlights {
  heading: string;
  caption: string;
  media:   VideoMedia;
}

interface NetExploreCard {
  slug:       'events' | 'rules' | 'equipment';
  label:      string;
  href:       string;
  paragraph:  string;
  linkLabel:  string;
}

interface NetHomeContent {
  mascotSrc:             string;
  mascotAlt:             string;
  intro:                 NetLandingExplainer;
  demoVideo:             NetDemoVideo | null;
  highlights:            NetHighlights | null;
  competitionFormats:    NetCompetitionFormat[];
  // The way on from the page's videos to every clip carrying #net; null while
  // no live clip beyond the page's demo carries it, so the link always leads
  // to more than the demo the page already plays.
  browseNetVideos:       { label: string; href: string } | null;
  exploreCards:          NetExploreCard[];
}

// ---------------------------------------------------------------------------
// Landing-page static content (adapted from FootbagWorldwide /games/net,
// IFPA 2025). Held in-file so the landing stays thin and no DB call is needed.
// ---------------------------------------------------------------------------
const NET_LANDING_INTRO: NetLandingExplainer = {
  heading: 'What Is Footbag Net?',
  paragraphs: [
    'Footbag Net is an acrobatic discipline of footbag played on a badminton court. Players volley the footbag back and forth using only their feet or lower leg. Similar to Sepak Takraw, footbag net blends the court strategy of beach volleyball with the jumping and kicking skills of martial arts. Players demonstrate remarkable agility by flying through the air to spike the footbag over the net, or to block that spike on defense.',
  ],
};

// A few minutes of real play, for the visitor the demo clip has interested and
// who is not ready for a full-length match. The section is only its video, so
// it is left out whole until the curator seed has stored that video.
function netHighlights(): NetHighlights | null {
  const media = loadSiteVideoMedia('net_highlights', 'World Footbag Championships 2010, Open Doubles Net Final Highlights');
  if (!media) return null;
  return {
    heading: 'Match Highlights',
    caption: 'The open doubles final at the 2010 World Footbag Championships: a two-and-a-half-hour match in four minutes.',
    media,
  };
}

// Each format's video is a curated media row, read per request so a card shows
// its video only once the curator seed has stored it; the card's text stands
// without it.
function netCompetitionFormats(): NetCompetitionFormat[] {
  return [
    {
      slug:          'singles',
      title:         'Singles',
      paragraph:     'In singles, each player has one or two kicks to return the footbag over the net. Skilled players can often use the first kick to set up a spike with the second kick.',
      media:         loadSiteVideoMedia('net_singles', 'IFPA World Footbag Championships 2019, Open Singles Net Finals'),
    },
    {
      slug:          'doubles',
      title:         'Doubles',
      paragraph:     'In doubles, teams have three kicks total to return the footbag, and teammates must alternate kicks. Doubles opens the door to set-and-spike plays, crossing blocks, and dramatic rallies.',
      media:         loadSiteVideoMedia('net_doubles', 'IFPA World Footbag Championships 2019, Mixed Doubles Net Final'),
    },
  ];
}

const NET_EXPLORE_CARDS: NetExploreCard[] = [
  { slug: 'events',    label: 'Events',    href: '/events',                paragraph: 'Net events from every year.',                                             linkLabel: 'Event Archive' },
  { slug: 'rules',     label: 'Rules',     href: '/rules/net/footbag-net', paragraph: 'The official IFPA rules of footbag net: court, service, scoring and fouls.', linkLabel: 'Net Rules' },
  { slug: 'equipment', label: 'Equipment', href: '/equipment#net',         paragraph: 'Net footbags, shoes, and how to set up a full-size or Mini Net court.',   linkLabel: 'Net Equipment' },
];

// ---------------------------------------------------------------------------

export const netService = {
  getNetHomePage(): PageViewModel<NetHomeContent> {
    const demoVideo = loadSiteVideo('net_demo');
    return {
      seo:  { title: 'Net' },
      page: {
        sectionKey: 'net',
        pageKey:    'net_home',
        title:      'Footbag Net',
        intro:      'Fast-paced foot volleyball over a 5-foot net.',
      },
      content: {
        mascotSrc:           '/img/net-mascot.svg',
        mascotAlt:           'Footbag net icon',
        intro:               NET_LANDING_INTRO,
        demoVideo,
        highlights:          netHighlights(),
        competitionFormats:  netCompetitionFormats(),
        browseNetVideos:     hashtagBrowseLink(sportHashtag('net'), 'Browse Net Videos', demoVideo ? 1 : 0),
        exploreCards:        NET_EXPLORE_CARDS,
      },
    };
  },

};
