/**
 * EquipmentService -- public equipment page (read-only).
 *
 * Serves:
 *   - GET /equipment (public, unauthenticated): what you need to play each footbag game. It is the
 *     `equipment` top-level nav section, beside Rules.
 *   - GET /equipment/patterns (public, unauthenticated): printable sewing patterns for making a
 *     footbag, with a short how-to. The equipment page's "Making your own" item links to it, and
 *     the old footbag.org patterns address redirects to it.
 *
 * Rendering contract:
 *   - getEquipmentPage() returns PageViewModel<EquipmentContent>.
 *   - A notice opens the page, saying it is not part of the rulebook and linking the official
 *     footbag definitions, so nobody takes the guidance below it for a rule.
 *   - Opening paragraphs, then one section per topic with a stable anchor id (`footbags`, `shoes`,
 *     `net`, `foot-c`, `freestyle`, `golf`, `square-games`). The net, freestyle, X-Square, golf and
 *     sideline pages deep-link to these anchors, so the ids are a stable contract.
 *   - An item stating an official figure carries `officialRule`, a link to the exact rule section
 *     that governs it; items without one are practical guidance.
 *   - The vendor notice links to the vendor's site; the template renders that link through the
 *     shared external-link helper, like every other offsite link on the site.
 *   - A section may end with a download sentence linking a file the site serves (the Foot-C
 *     set-up PDF); its href carries the asset version token, so a replaced file is never served
 *     stale from the cache.
 *   - An item may end with `moreLink`, a link to a page that carries more on its topic.
 *   - getPatternsPage() returns PageViewModel<EquipmentPatternsContent>: the how-to steps, the
 *     patterns with a Letter and an A4 PDF each, printing advice and the technical details, as
 *     sections with the stable anchors `how-to`, `patterns`, `printing` and `technical`. Every
 *     PDF href carries the asset version token. Each PDF's page is the size of its paper and the
 *     file asks viewers not to scale it when printing, because a pattern works only at its exact
 *     printed size.
 *
 * Governance:
 *   - Equipment is the site's own practical guidance, written by the IFPA secretary, and a sibling
 *     of the rules rather than part of them. The published rules are the single source for every
 *     official equipment requirement, so this page never restates one differently: an official
 *     figure appears as the rule states it and links to that rule. Where the guide describes
 *     current practice that the rule does not fix, the wording says so.
 */
import { PageViewModel } from '../types/page';
import { assetUrl } from '../lib/assetVersion';

export interface EquipmentRuleLinkViewModel {
  label: string;
  href: string;
}

export interface EquipmentItemViewModel {
  lead: string;
  text: string;
  officialRule: EquipmentRuleLinkViewModel | null;
  moreLink?: EquipmentRuleLinkViewModel;
}

export interface EquipmentSectionViewModel {
  id: string;
  heading: string;
  paragraphs: string[];
  items: EquipmentItemViewModel[];
  closingParagraphs: string[];
  download: EquipmentLinkedSentenceViewModel | null;
}

export interface EquipmentLinkedSentenceViewModel {
  before: string;
  linkLabel: string;
  href: string;
  after: string;
}

export interface EquipmentHowToStepViewModel {
  lead: string;
  text: string;
  bullets: string[];
}

export interface EquipmentPatternViewModel {
  name: string;
  shapes: string;
  note: string;
  sheetLabel: string;
  downloads: EquipmentRuleLinkViewModel[];
}

export interface EquipmentPatternsContent {
  howToSteps: EquipmentHowToStepViewModel[];
  howToNotes: string[];
  patternsIntro: string;
  patterns: EquipmentPatternViewModel[];
  printingParagraphs: string[];
  technicalItems: EquipmentItemViewModel[];
  attribution: string;
}

export interface EquipmentContent {
  rulebookNotice: EquipmentLinkedSentenceViewModel;
  introParagraphs: string[];
  vendorNotice: EquipmentLinkedSentenceViewModel;
  sections: EquipmentSectionViewModel[];
  rulesPointer: EquipmentLinkedSentenceViewModel;
}

// ---------------------------------------------------------------------------
// Static content
// ---------------------------------------------------------------------------

const NET_RULES = '/rules/net/footbag-net';
const FREESTYLE_RULES = '/rules/freestyle/footbag-freestyle';
const GOLF_RULES = '/rules/golf/footbag-golf';

function rule(rulePageHref: string, label: string, anchor: string): EquipmentRuleLinkViewModel {
  return { label, href: `${rulePageHref}#${anchor}` };
}

const RULEBOOK_NOTICE: EquipmentLinkedSentenceViewModel = {
  before: 'This page is not part of the official IFPA rulebook. The official footbag definitions are in Article 1 of the rules: ',
  linkLabel: '107.01 Footbag Specifications',
  href: '/rules/general/general#107-01-footbag-specifications',
  after: '.',
};

const INTRO_PARAGRAPHS = [
  'To play footbag you need a footbag and a pair of shoes you can kick in. Net, golf and 4-square (also 2-square and 5-square) need a court or targets, laid out as below.',
];

const VENDOR_NOTICE: EquipmentLinkedSentenceViewModel = {
  before: 'footbag.org doesn\'t sell equipment. For footbags, nets and other gear, see World Footbag (',
  linkLabel: 'worldfootbag.com',
  href: 'https://worldfootbag.com',
  after: '). This is listed for information only and isn\'t an endorsement by IFPA.',
};

const SECTIONS: EquipmentSectionViewModel[] = [
  {
    id: 'footbags',
    heading: 'Footbags',
    paragraphs: ['Which footbag suits you depends on what you want to play.'],
    items: [
      {
        lead: 'Kicking around',
        text: 'for casual play, almost any small kicking bag will do. They\'re sold at toy, sporting goods and outdoor shops, and online.',
        officialRule: null,
      },
      {
        lead: 'Freestyle',
        text: 'freestylers favor softer bags that are easy to stall (catch and hold on the foot). These are typically many-paneled (often 32 panels) and filled with plastic beads, sand or other fillers.',
        officialRule: null,
      },
      {
        lead: 'Net',
        text: 'use a bag made for net play. Net bags use a thicker material and are harder and rounder than freestyle bags. They\'re rarely sold in stores.',
        officialRule: null,
      },
      {
        lead: 'Breaking in a new bag',
        text: 'most freestyle bags are playable straight from the package and soften further with play. Net bags often need breaking in: knead them by hand and kick with them until they soften. Don\'t try to soften a bag by crushing it.',
        officialRule: null,
      },
      {
        lead: 'Making your own',
        text: 'many players sew their own bags from a pattern.',
        officialRule: null,
        moreLink: { label: 'Footbag Sewing Patterns and How-To', href: '/equipment/patterns' },
      },
    ],
    closingParagraphs: [
      'For the widest choice, buy online. Your local club can also tell you where players near you get their bags.',
    ],
    download: null,
  },
  {
    id: 'shoes',
    heading: 'Shoes',
    paragraphs: [
      'Shoes matter as much as the bag. Freestylers look for a flat inside surface, for stalls and delays on the inside of the foot, an uncluttered toe area for toe stalls, and a sole that absorbs landings. The adidas Rod Laver and the Quantum are current favorites, and many players modify or re-lace their shoes for freestyle. Net players also need flat inside and outside surfaces, in a sport shoe built for quick side-to-side movement. The Nike Air Max 90 is currently a popular choice for net.',
    ],
    items: [],
    closingParagraphs: [],
    download: null,
  },
  {
    id: 'net',
    heading: 'Net Equipment',
    paragraphs: ['Footbag net is played on a badminton-sized court with a 5-foot net.'],
    items: [
      {
        lead: 'Court',
        text: 'the same dimensions as a badminton court, 44 feet long and 20 feet wide, except that a center line runs the full length to define the four serving quadrants. The same court is used for singles and doubles.',
        officialRule: rule(NET_RULES, '302.01 Court Dimensions', '302-01-court-dimensions'),
      },
      {
        lead: 'Net',
        text: '5 feet high, measured at center court. Stanchions sit just outside the court. A 1-inch mesh is recommended so the footbag can\'t pass through.',
        officialRule: rule(NET_RULES, '302.02 Net Height and Stanchion Placement', '302-02-net-height-and-stanchion-placement'),
      },
      {
        lead: 'Lines',
        text: 'most net sets come with rope lines, which are fine for casual play. Tournaments usually use 2-inch tape, painted lines, or the lines on a painted gym floor.',
        officialRule: rule(NET_RULES, '302.06 Line Width', '302-06-line-width'),
      },
      {
        lead: 'Net sets',
        text: 'a badminton net works but isn\'t recommended, because players land on the net and it should fall rather than break. A net made for footbag is the safer choice.',
        officialRule: null,
      },
    ],
    closingParagraphs: [],
    download: null,
  },
  {
    id: 'foot-c',
    heading: 'Foot-C or Mini Net',
    paragraphs: [
      'A smaller net game that fits in one quarter of a full-size net court.',
      'Chris Ott, a Footbag Hall of Fame member, created Foot-C as a junior net game, so young players can learn net on a court their size.',
    ],
    items: [
      {
        lead: 'Court',
        text: '10 by 22 feet (3.05 by 6.71 meters).',
        officialRule: null,
      },
      {
        lead: 'Net',
        text: '40 inches high (1.02 meters) and 10 feet across, spanning the court\'s width.',
        officialRule: null,
      },
    ],
    closingParagraphs: [],
    download: {
      before: 'To build your own net, see ',
      linkLabel: 'How to Set Up a Foot-C Net (PDF)',
      href: assetUrl('img/FootC-court-dimensions.pdf'),
      after: '.',
    },
  },
  {
    id: 'freestyle',
    heading: 'Freestyle Equipment',
    paragraphs: ['Freestyle needs no court or net, just a footbag and a flat, open space to play in.'],
    items: [
      {
        lead: 'Playing area',
        text: 'a circle 20 feet (6 meters) across for most competition categories, and about 40 feet (12 meters) across for choreographed routines.',
        officialRule: rule(FREESTYLE_RULES, '502.01 Playing Area', '502-01-playing-area'),
      },
    ],
    closingParagraphs: [],
    download: null,
  },
  {
    id: 'golf',
    heading: 'Golf Equipment',
    paragraphs: ['A footbag golf course is a set of holes, each with a tee box to start from and a target to finish at.'],
    items: [
      {
        lead: 'Hole (target)',
        text: '18 inches in diameter, standing 18 inches off the ground, on an 18-inch base.',
        officialRule: rule(GOLF_RULES, '402.03 Targets', '402-03-targets'),
      },
      {
        // "commonly" marks the 20-foot radius as current practice: the rule
        // allows 20 to 50 feet from the green's edge to the hole, and the
        // linked rule section is where the official range is read.
        lead: 'Green',
        text: 'commonly a circle with a 20-foot radius around the hole, sometimes marked with a 20-foot string tied to the hole\'s post. Players use the string to check whether their lie is on the green. Keep the green as level as possible within 5 feet of the hole, with no obstructions within 5 feet of the target.',
        officialRule: rule(GOLF_RULES, '402.04 Greens', '402-04-greens'),
      },
      {
        lead: 'Tee box',
        text: '6 feet square.',
        officialRule: rule(GOLF_RULES, '403.02 Teeing Off', '403-02-teeing-off'),
      },
      {
        lead: 'Lie marker',
        text: 'some kind of marker to mark where your footbag landed, such as a spare footbag or mini disc.',
        officialRule: rule(GOLF_RULES, '402.02 Markers', '402-02-markers'),
      },
    ],
    closingParagraphs: [],
    download: null,
  },
  {
    id: 'square-games',
    heading: '2-Square and 4-Square Equipment',
    paragraphs: ['Both games are played on a court of squares chalked or taped on any flat surface. These sizes are practical guidance, not official IFPA figures: the X-Square rules are unofficial.'],
    items: [
      {
        lead: 'Court',
        text: '14 by 14 feet (4.26 by 4.26 meters), split into four 7-foot squares (2.13 meters).',
        officialRule: null,
      },
      {
        lead: 'Lines',
        text: '1 to 2 inches wide (2.5 to 5 cm). Street chalk works.',
        officialRule: null,
      },
      {
        lead: '2-square',
        text: 'a two-player version on half the court: two 7-foot squares side by side, 7 by 14 feet (2.13 by 4.26 meters), with the same lines.',
        officialRule: null,
      },
      {
        lead: '5-square',
        text: 'a variation with a fifth square in the center.',
        officialRule: null,
      },
    ],
    closingParagraphs: [],
    download: null,
  },
];

const RULES_POINTER: EquipmentLinkedSentenceViewModel = {
  before: 'For the full rules of each game, see the ',
  linkLabel: 'Footbag Rules',
  href: '/rules',
  after: '.',
};

// ---------------------------------------------------------------------------
// Sewing patterns page content
// ---------------------------------------------------------------------------

// Adapted from the 1995 pattern index and FAQ by Eric Tiffany. The panel counts
// follow the solids themselves: the snub cube has 32 triangles, not 26.
const HOW_TO_STEPS: EquipmentHowToStepViewModel[] = [
  {
    lead: 'Gather materials.',
    text: 'You need:',
    bullets: [
      'a non-woven synthetic suede such as Facile or Ultrasuede (woven or knitted fabric unravels at the seams)',
      'medium-weight polyester thread and a sewing needle',
      'a fine black pen and a few small binder clips',
      'plastic pellets to fill the bag',
    ],
  },
  {
    lead: 'Make templates.',
    text: 'Print a pattern (see Printing below), glue it to thin card (a file folder works) and cut out each shape exactly on its line.',
    bullets: [],
  },
  {
    lead: 'Mark and cut.',
    text: 'On the back of the material, trace the plain template once for each panel. Then line up the notched template and mark the notch corners. Cut out the panels, but not the notches: the marks are your sewing guides.',
    bullets: [],
  },
  {
    lead: 'Sew inside out.',
    text: '',
    bullets: [
      'Clip two panels face to face and sew from notch corner to notch corner, 12 to 16 small stitches per inch, pulling each seam snug.',
      'Where cut edges of different lengths meet, center the shorter one on the longer.',
      'Double the stitch at each corner, where seams tend to loosen.',
      'Follow the picture of the finished bag to place each panel.',
    ],
  },
  {
    lead: 'Trim and turn.',
    text: 'When all but the last seam are sewn, trim the extra material to about 2 mm from the seams. Sew the last seam loosely (the last two on a 32- or 62-panel bag) and turn the bag right side out through the gap.',
    bullets: [],
  },
  {
    lead: 'Fill and close.',
    text: 'Pour in pellets through a paper funnel until you can just pinch through the bag, after working the pellets around to stretch the seams. Pull the last seams tight and tie off. To hide the knot, pass the thread ends into the bag at the corner beside it and out at another corner with a blunt needle, pull the knot inside, and trim the ends.',
    bullets: [],
  },
];

const HOW_TO_NOTES = [
  'Avoid rice, lentils and other food fillers: they break down into dust. To wash a footbag, put it in a mesh laundry bag on a delicate cycle with liquid detergent.',
  'Watching someone sew makes these steps much easier to follow. YouTube has many footbag-making tutorials, including full walkthroughs of a 32-panel bag sewn by hand, simpler bags with fewer panels, and crocheted bags. Search for "how to sew a 32 panel footbag".',
];

function pattern(file: string, name: string, shapes: string, note: string, sheetLabel: string): EquipmentPatternViewModel {
  return {
    name,
    shapes,
    note,
    sheetLabel: `Labeled "${sheetLabel}".`,
    downloads: [
      { label: 'Letter (8.5 × 11 in) PDF', href: assetUrl(`img/patterns/${file}-letter.pdf`) },
      { label: 'A4 PDF', href: assetUrl(`img/patterns/${file}-a4.pdf`) },
    ],
  };
}

function patterns(): EquipmentPatternViewModel[] {
  return [
    pattern('penta', 'Dodecahedron', '12 panels: 12 pentagons.', 'A good bag with few color options.', 'penta'),
    pattern('triocto', 'Cuboctahedron', '14 panels: 6 squares, 8 triangles.', 'Easy to sew, and a good bag.', 'tri-octo'),
    pattern('ocube', 'Truncated octahedron', '14 panels: 8 hexagons, 6 squares.', 'Unusual, and quite round.', 'octacube'),
    pattern('ico', 'Icosahedron', '20 panels: 20 triangles.', 'Hard to sew round, and color patterns are difficult.', 'ico'),
    pattern('rhombicube', 'Rhombicuboctahedron', '26 panels: 18 squares, 8 triangles.', 'Quick to sew, with many color options. For three colors as pictured, cut 12 squares in one color and 6 in another.', 'Rhombicube'),
    pattern('soccer', 'Truncated icosahedron', '32 panels: 12 pentagons, 20 hexagons.', 'The classic soccer-ball footbag: very round, and slow to sew.', 'soccer'),
    pattern('tridodec', 'Icosidodecahedron', '32 panels: 12 pentagons, 20 triangles.', 'Faster to sew than the soccer ball, with more color combinations.', 'tridodec'),
    pattern('snub38', 'Snub cube', '38 panels: 6 squares, 32 triangles.', 'An unusual design: keep the picture beside you as you sew.', 'Snub-38'),
    pattern('rhombico', 'Rhombicosidodecahedron', '62 panels: 12 pentagons, 30 squares, 20 triangles.', 'The roundest bag here, and the longest to sew.', 'rhombico'),
  ];
}

const PATTERNS_INTRO = 'Each pattern sheet shows the finished bag and every panel shape. It doesn\'t show how many of each shape to cut, so use the counts below.';

const PRINTING_PARAGRAPHS = [
  'Download the size that matches your paper: Letter (8.5 by 11 inches) in the US, A4 in most other countries. The two are similar in size, but print each on its own paper. Print at 100% or "Actual size", never "Fit to page". Before you cut, measure the two one-inch scale bars on the sheet with a ruler. If either isn\'t exactly one inch, the panels won\'t fit together and the bag won\'t come out round.',
];

const TECHNICAL_ITEMS: EquipmentItemViewModel[] = [
  {
    lead: 'Shapes',
    text: 'each bag is a Platonic or Archimedean solid: a polyhedron whose faces are regular polygons with edges all the same length, so every seam on a bag is the same length. More panels make a rounder bag, but it takes longer to sew.',
    officialRule: null,
  },
  {
    lead: 'Size',
    text: 'every pattern is drawn for a bag with a radius of 1.125 inches (2.9 cm), an average-size footbag about 2¼ inches (5.7 cm) across. Small changes matter: 0.05 inches more radius makes a noticeably larger, heavier bag.',
    officialRule: null,
  },
  {
    lead: 'Templates',
    text: 'each shape is drawn twice. The plain template is the panel plus a 0.2-inch (5 mm) seam allowance all round. The notched template marks the true panel: the inner corners of its notches are the panel\'s corners, where each seam starts and ends.',
    officialRule: null,
  },
  {
    lead: 'Scale bars',
    text: 'the two one-inch bars, one horizontal and one vertical, show that the sheet printed at exactly the right size in both directions.',
    officialRule: null,
  },
];

const PATTERNS_ATTRIBUTION = 'Patterns by Eric Tiffany, first published in 1995 by Footbag WorldWide.';

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export const equipmentService = {
  getEquipmentPage(): PageViewModel<EquipmentContent> {
    return {
      seo: {
        title: 'Equipment',
        description: 'What you need to play footbag: footbags, shoes, and how to set up net, freestyle, golf, 2-square and 4-square courts.',
      },
      page: {
        sectionKey: 'equipment',
        pageKey: 'equipment_index',
        title: 'Footbag Equipment',
        intro: 'What you need to play each footbag game, from the footbag and shoes to setting up a court or course.',
      },
      content: {
        rulebookNotice: RULEBOOK_NOTICE,
        introParagraphs: INTRO_PARAGRAPHS,
        vendorNotice: VENDOR_NOTICE,
        sections: SECTIONS,
        rulesPointer: RULES_POINTER,
      },
    };
  },

  getPatternsPage(): PageViewModel<EquipmentPatternsContent> {
    return {
      seo: {
        title: 'Sewing Patterns',
        description: 'Free printable patterns for sewing your own footbag, from 12 to 62 panels, with a step-by-step guide.',
      },
      page: {
        sectionKey: 'equipment',
        pageKey: 'equipment_patterns',
        title: 'Footbag Sewing Patterns',
        intro: 'Print a pattern, cut out the panels and sew your own footbag.',
      },
      navigation: { contextLinks: [{ label: 'Back to Footbag Equipment', href: '/equipment' }] },
      content: {
        howToSteps: HOW_TO_STEPS,
        howToNotes: HOW_TO_NOTES,
        patternsIntro: PATTERNS_INTRO,
        patterns: patterns(),
        printingParagraphs: PRINTING_PARAGRAPHS,
        technicalItems: TECHNICAL_ITEMS,
        attribution: PATTERNS_ATTRIBUTION,
      },
    };
  },
};
