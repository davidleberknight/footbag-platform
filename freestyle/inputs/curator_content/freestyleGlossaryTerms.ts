/**
 * Staged A–Z Glossary content (/freestyle/glossary): a compact lookup of freestyle
 * vocabulary, each term with a one-sentence definition, optional aliases (other
 * spellings and abbreviations players use for the same thing), and an optional
 * link to the deeper material. Loader 28a seeds it into freestyle_glossary_terms;
 * after that the glossary editor owns every value.
 *
 * The inventory answers "I heard a footbag player use this word, what does it
 * mean?". A word that names a trick, set, contest format, equipment item or event
 * with its own page has no entry here: the Trick Dictionary, Set Encyclopedia,
 * Operators & Modifiers, competition and equipment pages own those. Every
 * definition is a shortening of copy that already exists on the site or a plain
 * restatement of community usage recorded in the curated PassBack glossary; where
 * the site has ruled on a term, the site's reading wins. This module coins no new
 * doctrine. Alphabetical ordering is applied when the page is read, not by the
 * order below; entries are grouped here by theme only so a curator can find them.
 * The rules every entry meets are in src/services/freestyleGlossaryRules.ts, which
 * the seeder applies before it writes.
 */

export interface StagedGlossaryTerm {
  /** Displayed term, in established capitalization. */
  term: string;
  /** Stable anchor suffix: the entry renders with id="term-{slug}". */
  slug: string;
  /** One plain-English sentence. No em dashes. */
  definition: string;
  /**
   * Other spellings, abbreviations, or synonyms for the same thing. Rendered
   * beside the term; never a second entry. An alias may not equal another
   * entry's term (that would be a duplicate in disguise).
   */
  aliases?: readonly string[];
  /** Optional deeper-material link; both fields present or both absent. */
  moreHref?: string;
  moreLabel?: string;
}

const CONCEPTS = '/freestyle/concepts';
const COMBO = '/freestyle/combo-analysis';
const ADD_ANALYSIS = '/freestyle/add-analysis';

export const STAGED_GLOSSARY_TERMS: readonly StagedGlossaryTerm[] = [
  // ── Equipment and physical vocabulary ─────────────────────────────────
  {
    term: 'Fill',
    slug: 'fill',
    definition: 'What a bag is stuffed with, most often metal pellets, sometimes plastic or sand.',
    aliases: ['filler'],
  },
  {
    term: 'Broken-in',
    slug: 'broken-in',
    definition: 'A bag whose material has softened with play, so it sits on a surface rather than rolling off.',
    aliases: ['break in'],
  },
  {
    term: 'Mods',
    slug: 'mods',
    definition: 'Modifications players make to shoes to improve their footbag surfaces, most commonly the toe wall mod.',
    aliases: ['shoe mods', 'modifications'],
  },

  // ── Building blocks ────────────────────────────────────────────────────
  {
    term: 'Trick',
    slug: 'trick',
    definition: 'A named footbag movement or combination of movements, most often ending in a stall or a kick.',
    moreHref: `${CONCEPTS}#tricks-sets-modifiers`, moreLabel: 'Tricks, Sets, and Modifiers',
  },
  {
    term: 'Component',
    slug: 'component',
    definition: 'A building block of a trick: a contact, a dex or a body movement.',
    moreHref: `${CONCEPTS}#section-add-accounting`, moreLabel: 'ADD Philosophy',
  },
  {
    term: 'Contact',
    slug: 'contact',
    definition: 'A part of the body meeting the bag, defined by a surface plus a stall or a kick.',
    moreHref: `${CONCEPTS}#section-surfaces`, moreLabel: 'Contact Surfaces and Stalls',
  },
  {
    term: 'Set',
    slug: 'set',
    definition: 'Sending the bag up, which places it for the rest of the trick; also a named set such as Pixie or Stepping, which adds a movement as the bag rises.',
    aliases: ['setting the bag', 'uptime set'],
    moreHref: '/freestyle/sets', moreLabel: 'Set Encyclopedia',
  },
  {
    term: 'Set foot',
    slug: 'set-foot',
    definition: 'The foot (or leg) that sets the bag into the air.',
    aliases: ['set leg'],
  },
  {
    term: 'Support foot',
    slug: 'support-foot',
    definition: 'The foot (or leg) that stays on the ground while the other sets or catches the bag.',
    aliases: ['support leg', 'plant foot'],
  },
  {
    term: 'Modifier',
    slug: 'modifier',
    definition: 'A transformation applied to an existing trick and not normally performed on its own.',
    moreHref: '/freestyle/operators', moreLabel: 'Operators & Modifiers',
  },
  {
    term: 'Operator',
    slug: 'operator',
    definition: 'A named set, body movement or structural relationship that combines with a base trick to build a new named trick.',
    moreHref: '/freestyle/operators', moreLabel: 'Operators & Modifiers',
  },
  {
    term: 'Composition',
    slug: 'composition',
    definition: 'The premise that a trick is usually a base move with operators added, rather than one indivisible thing.',
    moreHref: `${CONCEPTS}#compositional-premise`, moreLabel: 'Tricks as Formulas',
  },
  {
    term: 'Family',
    slug: 'family',
    definition: 'A group of tricks that share the same ending.',
    moreHref: '/freestyle/tricks?view=family', moreLabel: 'Family List',
  },
  {
    term: 'Entry movement',
    slug: 'entry-movement',
    definition: 'A basic movement used inside other tricks that never forms a family of its own.',
    moreHref: `${CONCEPTS}#section-core-concepts`, moreLabel: 'Tricks, Sets, and Modifiers',
  },
  {
    term: 'Body component',
    slug: 'body-component',
    definition: 'Any non-dex movement in a trick, such as a spin or duck, scored in notation as [BOD].',
    aliases: ['BOD'],  },
  {
    term: 'ADD',
    slug: 'add',
    definition: 'Additional Degree of Difficulty, a count of a trick’s scoring elements. Each scoring element adds one point to the calculated total. The published ADD remains official if the totals differ. ADD does not directly measure how hard a trick feels to perform. The IFPA rules use “adds” as short for “additions.”',
    aliases: ['ADDs', 'add count'],
    moreHref: `${CONCEPTS}#section-add-accounting`, moreLabel: 'ADD Philosophy',
  },
  {
    term: 'ADD hunting',
    slug: 'add-hunting',
    definition: 'Chasing high-ADD tricks for the number alone.',
    aliases: ['ADD hunt'],
    moreHref: `${CONCEPTS}#add-philosophy`, moreLabel: 'ADD Philosophy',
  },
  {
    term: 'Technical name',
    slug: 'technical-name',
    definition: 'A trick named from the simplest named version of each of its components: Pixie Ducking Butterfly is the technical name of Phoenix.',
    moreHref: `${CONCEPTS}#section-notation`, moreLabel: 'How Tricks Are Written and Scored',
  },
  {
    term: 'Nickname',
    slug: 'nickname',
    definition: 'The short community name a trick carries alongside its technical name: Ripwalk for Stepping op Butterfly.',
  },

  // ── Contact surfaces and contact types ─────────────────────────────────
  {
    term: 'Contact surface',
    slug: 'contact-surface',
    definition: 'Where the foot or body meets the bag.',
    aliases: ['surface'],
    moreHref: `${CONCEPTS}#section-surfaces`, moreLabel: 'Contact Surfaces and Stalls',
  },
  {
    term: 'Stall',
    slug: 'stall',
    definition: 'Holding the bag still on a contact surface; the IFPA rules and the notation\'s [DEL] mark call this a delay.',
    aliases: ['delay', 'DEL'],
    moreHref: `${CONCEPTS}#section-surfaces`, moreLabel: 'Contact Surfaces and Stalls',
  },
  {
    term: 'Kick',
    slug: 'kick',
    definition: 'A contact that redirects the bag instead of holding it, and carries no ADD of its own.',  },
  {
    term: 'Clipper',
    slug: 'clipper',
    definition: 'A cross-body contact surface: an inside stall with the foot crossed behind the opposite leg.',
    aliases: ['CLIP', 'clipper stall'],
    moreHref: '/freestyle/tricks/clipper_stall', moreLabel: 'Clipper Stall in the Dictionary',
  },
  {
    term: 'Toe player',
    slug: 'toe-player',
    definition: 'A player whose tricks mostly land on toe, as opposed to a clipper player.',
  },
  {
    term: 'Clipper player',
    slug: 'clipper-player',
    definition: 'A player whose tricks mostly land on clipper, as opposed to a toe player.',
  },
  {
    term: 'Cross-body',
    slug: 'cross-body',
    definition: 'The working foot reaches across and works the bag behind the opposite leg, scored in notation as [XBD].',
    aliases: ['crossbody', 'xbd', 'XBD'],
    moreHref: `${CONCEPTS}#term-clipper`, moreLabel: 'Clipper in Freestyle Concepts',
  },
  {
    term: 'Crank',
    slug: 'crank',
    definition: 'Bending the ankle so the inside surface of the shoe flexes upward and flattens.',
  },
  {
    term: 'Roll',
    slug: 'roll',
    definition: 'A contact where the bag rolls across the body from one position to another rather than stopping.',
  },
  {
    term: 'Pincher',
    slug: 'pincher',
    definition: 'A contact where the bag is grabbed behind the knee.',
  },
  {
    term: 'Burger',
    slug: 'burger',
    definition: 'A contact where the bag is trapped between two surfaces, usually a toe stall with the other shoe pressed on top.',
    aliases: ['stallburger'],
  },
  {
    term: 'Transfer',
    slug: 'transfer',
    definition: 'Moving the bag from one contact to another without setting it into the air.',
  },
  {
    term: 'Rooted',
    slug: 'rooted',
    definition: 'Caught or set with the stalling foot on the ground.',  },
  {
    term: 'Magic hop',
    slug: 'magic-hop',
    definition: 'A small hop of the support leg just before and just after the bag is stalled, used to keep rhythm.',
  },

  // ── Dexterities ────────────────────────────────────────────────────────
  {
    term: 'Dex',
    slug: 'dex',
    definition: 'Short for dexterity: the foot circles the bag while it is in the air.',
    aliases: ['dexterity', 'DEX'],
    moreHref: `${CONCEPTS}#section-dexterities`, moreLabel: 'Dexterities',
  },
  {
    term: 'Dexless',
    slug: 'dexless',
    definition: 'A trick or component that contains no dex.',  },
  {
    term: 'Direction',
    slug: 'direction',
    definition: 'Which way the leg circles the bag, in or out. Reversing it usually gives a different named trick, as Mirage becomes Illusion.',
    moreHref: `${CONCEPTS}#section-dexterities`, moreLabel: 'Dexterities',
  },
  {
    term: 'In-dex',
    slug: 'in-dex',
    definition: 'A dex in which the leg circles the bag from inside to outside, as in Mirage and Pickup.',
    moreHref: `${CONCEPTS}#term-in-dex`, moreLabel: 'In-dex in Freestyle Concepts',
  },
  {
    term: 'Out-dex',
    slug: 'out-dex',
    definition: 'A dex in which the leg circles the bag from outside to inside, as in Illusion and Legover.',
    moreHref: `${CONCEPTS}#term-out-dex`, moreLabel: 'Out-dex in Freestyle Concepts',
  },
  {
    term: 'Direction reversal',
    slug: 'rev-zero',
    definition: 'The operator, written rev(0), that reverses a dex\'s in and out direction while adding no difficulty.',
    aliases: ['rev(0)'],  },
  {
    term: 'Same-side',
    slug: 'same-side',
    definition: 'The dex is done with the same leg as the one named just before it in the notation, written SAME or ss.',
    aliases: ['ss', 'SAME'],
    moreHref: `${CONCEPTS}#term-same-side`, moreLabel: 'Relative-Side Relationships',
  },
  {
    term: 'Opposite',
    slug: 'opposite-side',
    definition: 'The dex is done with the other leg from the one named just before it in the notation, written OP or op.',
    aliases: ['op', 'OP', 'opposite side'],
    moreHref: `${CONCEPTS}#term-opposite-side`, moreLabel: 'Relative-Side Relationships',
  },
  {
    term: 'Far',
    slug: 'far',
    definition: 'A positional cue in trick names. It can correspond to opposite-side (OP), depending on the reference point. It adds no difficulty on its own.',
    moreHref: `${CONCEPTS}#term-op-not-xdex`, moreLabel: 'Relative-Side Relationships',
  },
  {
    term: 'Near',
    slug: 'near',
    definition: 'A positional cue in trick names. It can correspond to same-side (SAME), depending on the reference point. It adds no difficulty on its own.',
    moreHref: `${CONCEPTS}#term-op-not-xdex`, moreLabel: 'Relative-Side Relationships',
  },
  {
    term: 'X-Dex',
    slug: 'x-dex',
    definition: 'An extra +1 for a trick with two or more full dexes. The IFPA rules leave it out of official competition ADD; this dictionary counts it only where a trick\'s notation carries [XDEX].',
    aliases: ['Xdex', 'XDEX'],
    moreHref: `${CONCEPTS}#term-x-dex`, moreLabel: 'X-Dex in Freestyle Concepts',
  },
  {
    term: 'Hippy',
    slug: 'hippy',
    definition: 'A dex whose motion comes from the hip: the thigh circles the bag.',  },
  {
    term: 'Leggy',
    slug: 'leggy',
    definition: 'A dex whose motion comes from the knee: the calf circles the bag.',  },
  {
    term: 'Full dex',
    slug: 'full-dex',
    definition: 'A dex that circles the bag entirely, returning the leg to the side it started on.',  },
  {
    term: 'Half dex',
    slug: 'half-dex',
    definition: 'A dex that circles the bag only partway, finishing on the opposite side.',  },
  {
    term: 'Dex window',
    slug: 'dex-window',
    definition: 'The space around the leg a dex passes through.',
    aliases: ['window'],  },
  {
    term: 'Deep',
    slug: 'deep',
    definition: 'A dex that sits high in the window, well away from the shoe.',  },
  {
    term: 'Thin',
    slug: 'thin',
    definition: 'A dex that sits at the edge of the window, close to the shoe, so the bag barely clears the leg.',  },
  {
    term: 'Shoey',
    slug: 'shoey',
    definition: 'A dex that grazes the shoe surface during the circle.',  },
  {
    term: 'Scoopy',
    slug: 'scoopy',
    definition: 'A dex or catch where the leg cups beneath the bag in an arced motion rather than circling or catching cleanly.',
    aliases: ['scooped', 'scoop'],  },

  // ── Execution and result vocabulary ────────────────────────────────────
  {
    term: 'Clean',
    slug: 'clean',
    definition: 'Fully controlled, clearly executed.',  },
  {
    term: 'Sloppy',
    slug: 'sloppy',
    definition: 'Poorly controlled execution: the dex completes but the motion is unclear or the bag\'s path is uneven.',  },
  {
    term: 'Pulled',
    slug: 'pulled',
    definition: 'A set where the bag is dragged through an uptime dex or a spin before the intended component happens.',
    aliases: ['slurry'],  },
  {
    term: 'Froggy',
    slug: 'froggy',
    definition: 'A pulled spin: a spin that drags the bag through before the intended component happens.',  },
  {
    term: 'Over-dexed',
    slug: 'over-dexed',
    definition: 'A dex with more motion than the trick requires.',
    aliases: ['over-dex'],  },
  {
    term: 'Hit',
    slug: 'hit',
    definition: 'To complete a trick; footbag players hit tricks rather than land them.',
  },
  {
    term: 'Handcatch',
    slug: 'handcatch',
    definition: 'Catching the bag in the hand after hitting a trick, written [trick]>hand in string notation.',
    aliases: ['hand'],
  },
  {
    term: 'Seal',
    slug: 'seal',
    definition: 'Hitting a trick with enough control to do something after it: a Whirl sealed with a Mirage.',
    aliases: ['sealed'],
  },
  {
    term: 'Drop',
    slug: 'drop',
    definition: 'The bag hitting the ground; dropless describes a run of tricks performed without one.',
    aliases: ['dropped'],
  },
  {
    term: 'Bail',
    slug: 'bail',
    definition: 'To change a trick on the fly to something easier in order to avoid a drop.',
    aliases: ['bailed'],
  },
  {
    term: 'Footed',
    slug: 'footed',
    definition: 'A trick that was almost hit, but the bag rolled off the stalling foot at the end.',
  },
  {
    term: 'Peak',
    slug: 'peak',
    definition: 'The top of the bag\'s flight, where uptime turns into downtime.',
    aliases: ['peaking'],
    moreHref: `${CONCEPTS}#section-timing-sets`, moreLabel: 'Timing and Sets',
  },
  {
    term: 'Strong side',
    slug: 'strong-side',
    definition: 'A player\'s preferred side for a trick or component.',
  },
  {
    term: 'Flip side',
    slug: 'flip-side',
    definition: 'A player\'s non-preferred side for a trick or component.',
    aliases: ['flipside', 'flip'],
  },
  {
    term: 'Air shred',
    slug: 'air-shred',
    definition: 'To practice a trick without the bag, to get a feel for the motions.',
  },

  // ── Timing ─────────────────────────────────────────────────────────────
  {
    term: 'Uptime',
    slug: 'uptime',
    definition: 'The phase before the peak, while the bag is rising.',
    moreHref: `${CONCEPTS}#section-timing-sets`, moreLabel: 'Timing and Sets',
  },
  {
    term: 'Midtime',
    slug: 'midtime',
    definition: 'The moment at the peak, when the bag hangs briefly before it falls.',
    aliases: ['hangtime'],
    moreHref: `${CONCEPTS}#section-timing-sets`, moreLabel: 'Timing and Sets',
  },
  {
    term: 'Downtime',
    slug: 'downtime',
    definition: 'The phase after the peak, while the bag is falling toward the catch.',
    moreHref: `${CONCEPTS}#section-timing-sets`, moreLabel: 'Timing and Sets',
  },
  {
    term: 'Attack',
    slug: 'attack',
    definition: 'How quickly a player starts the next part of a trick.',
    moreHref: `${CONCEPTS}#term-attack`, moreLabel: 'Timing and Sets',
  },
  {
    term: 'Set realization',
    slug: 'set-realization',
    definition: 'A dex that helps send and position the bag, as in the Quantum and Atomic sets.',
    moreHref: `${CONCEPTS}#term-set-realization`, moreLabel: 'Timing and Sets',
  },
  {
    term: 'Standalone realization',
    slug: 'standalone-realization',
    definition: 'A dex that belongs to the trick itself, after the set and before the catch, as in Mirage.',
    moreHref: `${CONCEPTS}#term-standalone-realization`, moreLabel: 'Timing and Sets',
  },

  // ── Provisional operators: these entries are each page's only way in ───
  {
    term: 'Symple',
    slug: 'symple',
    definition: 'A historical token seen beside Symposium in source material. Whether it names a distinct movement is unresolved.',
    moreHref: '/freestyle/modifier/symple', moreLabel: 'Symple Modifier Page',
  },
  {
    term: 'Muted',
    slug: 'muted',
    definition: 'An active leg held in the air for an entire component without planting.',
    moreHref: '/freestyle/modifier/muted', moreLabel: 'Muted Modifier Page',
  },
  {
    term: 'Flying',
    slug: 'flying',
    definition: 'A body modifier for a trick or contact performed in midair, as in the Flying Clipper kick.',
    aliases: ['flyer'],
    moreHref: '/freestyle/modifier/flying', moreLabel: 'Flying Modifier Page',
  },

  // ── Name shorthand ─────────────────────────────────────────────────────
  {
    term: 'Backside',
    slug: 'backside',
    definition: 'A body modifier worth 1 ADD, as in Backside Magellan. Its precise movement is under review.',
    moreHref: '/freestyle/modifier/backside', moreLabel: 'Backside',
  },
  {
    term: 'Alpine',
    slug: 'alpine',
    definition: 'Shorthand that splits a trick between its uptime and downtime and inserts a duck or dive between them.',  },
  {
    term: 'LIMP',
    slug: 'limp',
    definition: 'The four basic toe tricks as a group: Legover, Illusion, Mirage and Pickup.',
    moreHref: `${CONCEPTS}#section-core-concepts`, moreLabel: 'Tricks, Sets, and Modifiers',
  },

  // ── Strings, runs, and combinations ────────────────────────────────────
  {
    term: 'Run',
    slug: 'run',
    definition: 'One player\'s turn of play, made of one or more strings of linked tricks.',
    moreHref: `${COMBO}#run-quality`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'String notation',
    slug: 'string-notation',
    definition: 'Writing tricks out with an arrow between linked tricks: Mirage>Clipper>ss Legover.',
  },
  {
    term: 'Combo',
    slug: 'combo',
    definition: 'Any number of tricks linked as a group, usually shorter and more deliberately built than a string.',
    moreHref: COMBO, moreLabel: 'Combos and Strings',
  },
  {
    term: 'Link',
    slug: 'link',
    definition: 'Two tricks performed one straight after the other.',
    aliases: ['linked'],
    moreHref: COMBO, moreLabel: 'Combos and Strings',
  },
  {
    term: 'Unique',
    slug: 'unique',
    definition: 'A trick in a string or combo that has not already been done on that side of the body.',
  },
  {
    term: 'Drill',
    slug: 'drill',
    definition: 'A combo done on one side of the body and then repeated exactly on the other.',
  },
  {
    term: 'Rewind',
    slug: 'rewind',
    definition: 'A combo that reverses its order at the halfway point instead of repeating it.',
  },
  {
    term: 'Mirror',
    slug: 'mirror',
    definition: 'A link whose two tricks are mirror images of each other in forward and reverse motion.',
  },
  {
    term: 'Back-to-back',
    slug: 'back-to-back',
    definition: 'The same trick linked two or more times in a row.',
    aliases: ['b2b'],
  },
  {
    term: 'Both sides',
    slug: 'both-sides',
    definition: 'Doing a trick on both sides of the body.',
    aliases: ['bs', 'both-sided'],
  },
  {
    term: 'BSOS',
    slug: 'bsos',
    definition: '"Both sides one string": a trick done on both sides of the body within a single string. BSOR, "both sides one run", is sometimes used in its place.',
    aliases: ['BSOR', 'bee sauce'],
  },
  {
    term: 'Midstring',
    slug: 'midstring',
    definition: 'Doing a trick in the middle of a string rather than in isolation.',
  },
  {
    term: 'Shuffle',
    slug: 'shuffle',
    definition: 'A combo of linked tricks that each begin with a dexing set, such as Pixie or Fairy, as the bag rises.',
    aliases: ['shuffling'],
  },

  // ── Community and play vocabulary ──────────────────────────────────────
  {
    term: 'Shred',
    slug: 'shred',
    definition: 'To play freestyle, especially to play well.',
    aliases: ['shredding'],
  },
  {
    term: 'Passback',
    slug: 'passback',
    definition: 'In a circle, giving the previous player another turn. In an IFPA circle contest, a pass-back is a second try for a player who drops, makes a basic kick or stall, or catches before linking two non-basic moves. Also the PassBack tutorial video series.',
    moreHref: '/freestyle/media', moreLabel: 'Freestyle Media',
  },

  // ── ADD tiers and run quality ──────────────────────────────────────────
  {
    term: 'Tiltless',
    slug: 'tiltless',
    definition: 'A string, an unbroken chain of linked tricks, in which every trick is at least 2 ADD.',
    moreHref: `${COMBO}#run-quality-tiltless`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'Guiltless',
    slug: 'guiltless',
    definition: 'A string, an unbroken chain of linked tricks, in which every trick is at least 3 ADD.',
    moreHref: `${COMBO}#run-quality-guiltless`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'Tripless',
    slug: 'tripless',
    definition: 'A string, an unbroken chain of linked tricks, in which every trick is at least 4 ADD.',
    moreHref: `${COMBO}#run-quality-tripless`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'Fearless',
    slug: 'fearless',
    definition: 'A string in which every trick is at least 5 ADD; a community term the IFPA rules do not name.',
    moreHref: `${COMBO}#run-quality-fearless`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'Beastly',
    slug: 'beastly',
    definition: 'A string in which every trick is at least 6 ADD; a community term the IFPA rules do not name.',
    moreHref: `${COMBO}#run-quality-beastly`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'Godly',
    slug: 'godly',
    definition: 'A string in which every trick is at least 7 ADD; a community term the IFPA rules do not name.',
    moreHref: `${COMBO}#run-quality-godly`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'Genuine',
    slug: 'genuine',
    definition: 'A Guiltless string that uses no BOP tricks.',
    aliases: ['Genuine Guiltless'],
    moreHref: `${COMBO}#run-quality-genuine`, moreLabel: 'Run Quality in Combos and Strings',
  },
  {
    term: 'BOP',
    slug: 'bop',
    definition: 'Butterfly, Osis and Paradox Mirage, three 3-ADD tricks that a Genuine string leaves out.',
    aliases: ['BOPs'],
    moreHref: `${COMBO}#run-quality-bop`, moreLabel: 'Run Quality in Combos and Strings',
  },

  // ── Notation ───────────────────────────────────────────────────────────
  {
    term: 'Paradox',
    slug: 'paradox',
    definition: 'A hip pivot during a dex: the body switches to the other side, as if the set had come from the other leg. It adds 1 ADD; notation marks it [PDX].',
    aliases: ['PDX'],
    moreHref: `${CONCEPTS}#term-paradox-side`, moreLabel: 'Paradox in Freestyle Concepts',
  },
  {
    term: 'Unusual surface',
    slug: 'unusual-surface',
    definition: 'A move ended on a surface other than the inside, outside, toe or knee, such as the sole, heel or upper body; it adds 1 ADD, and notation marks it [UNS].',
    aliases: ['UNS'],
    moreHref: `${ADD_ANALYSIS}#how-add-is-built`, moreLabel: 'How ADD Is Built',
  },
  {
    term: 'Operational notation',
    slug: 'operational-notation',
    definition: 'The step-by-step written form of a trick, from set to catch. Each scoring mark in it adds 1 ADD, though a trick\'s published ADD is the official one.',
    moreHref: `${CONCEPTS}#section-notation`, moreLabel: 'How Tricks Are Written and Scored',
  },
  {
    term: 'JOB notation',
    slug: 'jobs-notation',
    definition: 'The 1995 notation that describes a trick by the movement it is rather than the name it carries.',
    aliases: ["Job's notation", 'Jobs notation'],
    moreHref: `${CONCEPTS}#jobs-notation`, moreLabel: 'JOB Notation',
  },
];
