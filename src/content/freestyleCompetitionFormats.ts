/**
 * Beginner-facing descriptions of the judged freestyle competition formats.
 *
 * Prose only. Official IFPA rules wording is supplied separately and is not
 * part of this module; these are plain introductions for a newcomer.
 */

export interface CompetitionFormat {
  key:   string;
  name:  string;
  blurb: string;
}

export const COMPETITION_FORMATS: readonly CompetitionFormat[] = [
  {
    key:   'routines',
    name:  'Routines',
    blurb:
      'Choreographed routines to music, performed alone (up to 2 minutes) or in pairs (up to ' +
      '3 minutes). Judges score presentation, composition (the variety of tricks), difficulty ' +
      'and execution. Pairs are also judged on how well they play together.',
  },
  {
    key:   'shred30',
    name:  '30 Second Shred',
    blurb:
      'Players have 30 seconds by default to land tricks. Judges count the total ADDs, the ' +
      'number of contacts with the bag, and the number of different tricks that meet a minimum ' +
      'ADD value. The score rewards both difficulty and variety. A drop does not end the run. ' +
      'The clock keeps running.',
  },
  {
    key:   'sick3',
    name:  'Sick 3',
    blurb:
      'Players link three tricks into one string. Judges score the string mainly on the ' +
      'difficulty of its three tricks.',
  },
  {
    key:   'sick-trick',
    name:  'Sick Trick',
    blurb:
      'Players compete to land a single trick, with the emphasis on difficulty.',
  },
  {
    key:   'circle',
    name:  'Circle Contest',
    blurb:
      'Three or four players take turns in a circle. Each turn ends at the first basic kick, ' +
      'basic delay, hand catch, drop or pass. Judges compare players on variety (the range of ' +
      'tricks) and density (the difficulty sustained across a run). A round may have one or ' +
      'two phases.',
  },
  {
    key:   'battle',
    name:  'Battle',
    blurb:
      'Two players go head to head, taking turns.',
  },
  {
    key:   'request',
    name:  'Request',
    blurb:
      'Specific tricks are called out and the player must land them on demand. It tests range ' +
      'and reliability rather than a single rehearsed run.',
  },
];
