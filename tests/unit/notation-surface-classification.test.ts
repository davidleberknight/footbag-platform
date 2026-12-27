/**
 * The Movement Notation surface tokens: each one's hover label and colour
 * group agree with how the IFPA freestyle rules score a catch on it.
 *
 * The rules count a catch on the upper body as an unusual-surface add and
 * never a delay add; they count the knee among the normal kicking surfaces,
 * so a knee catch is a delay; and they count a lower-body surface such as the
 * sole or heel as unusual, so a delay on it carries both elements. The table
 * below is written from those rules, independently of the renderer, and fixes
 * each token's full hover label as well as its group.
 *
 * PEAK, the cap-brim catch in Peak Stall's notation, is outside both surface
 * groups and stays unrecognised: how its scoring reconciles with the rules
 * waits on a rules-expert ruling, so it is pinned here as it stands.
 */
import { describe, it, expect } from 'vitest';

import type { FreestyleTrickModifierRow, FreestyleTrickRow } from '../../src/db/db';
import { buildNotationLookupContext, shapeNotationDisplay } from '../../src/services/notationRendering';

type Scoring = 'delay' | 'unusual' | 'unusual_and_delay';

const SURFACES: ReadonlyArray<{ token: string; scoring: Scoring; label: string }> = [
  // Normal kicking surfaces: a catch on one is a delay only.
  { token: 'CLIPPER',  scoring: 'delay',             label: 'Clipper, delay surface (foundational stall)' },
  { token: 'TOE',      scoring: 'delay',             label: 'Toe (semantic), delay surface' },
  { token: 'INSIDE',   scoring: 'delay',             label: 'Inside, delay surface' },
  { token: 'OUTSIDE',  scoring: 'delay',             label: 'Outside, delay surface' },
  { token: 'KNEE',     scoring: 'delay',             label: 'Knee, delay surface' },
  // Lower-body unusual surfaces: a delay on one is unusual and a delay.
  { token: 'SOLE',     scoring: 'unusual_and_delay', label: 'Sole, unusual delay surface' },
  { token: 'HEEL',     scoring: 'unusual_and_delay', label: 'Heel, unusual delay surface' },
  { token: 'CLOUD',    scoring: 'unusual_and_delay', label: 'Cloud, unusual delay surface (back of shin)' },
  { token: 'THIGH',    scoring: 'unusual_and_delay', label: 'Thigh, unusual delay surface (bag held between the thighs)' },
  { token: 'PINCHER',  scoring: 'unusual_and_delay', label: 'Pincher, unusual delay surface (bag held in the crook of the leg)' },
  // Upper-body surfaces: unusual, never a delay.
  { token: 'HEAD',     scoring: 'unusual',           label: 'Head, unusual surface (upper body)' },
  { token: 'NECK',     scoring: 'unusual',           label: 'Neck, unusual surface (upper body)' },
  { token: 'SHOULDER', scoring: 'unusual',           label: 'Shoulder, unusual surface (upper body)' },
  { token: 'FOREHEAD', scoring: 'unusual',           label: 'Forehead, unusual surface (upper body)' },
];

function shaped(token: string): { role: string; cssRole: string; label: string } {
  const display = shapeNotationDisplay(token, buildNotationLookupContext([], [], []));
  const t = display?.tokens[0];
  expect(t, `${token} renders as a token`).toBeDefined();
  return t!;
}

describe('Movement Notation surface tokens', () => {
  // A reader hovering Neck would be told it is a delay, or Knee that it is an
  // unusual surface, against how the rules score the catch.
  it('groups each surface by whether the rules score it as an unusual surface', () => {
    for (const s of SURFACES) {
      const t = shaped(s.token);
      const want = s.scoring === 'delay' ? 'delay_surface' : 'unusual_surface';
      expect(t.role, s.token).toBe(want);
      expect(t.cssRole, s.token).toBe(want.replace('_', '-'));
    }
  });

  it('gives each surface its full hover label', () => {
    for (const s of SURFACES) expect(shaped(s.token).label, s.token).toBe(s.label);
  });

  it('leaves PEAK unrecognised, pending the rules-expert ruling on Peak Stall', () => {
    const t = shaped('PEAK');
    expect(t.role).toBe('unresolved');
    expect(t.label).toBe('Unrecognized, community notation may be evolving');
  });
});

describe('Movement Notation ADD figures', () => {
  const ctx = buildNotationLookupContext(
    [{ slug: 'whirl', adds: '4' }, { slug: 'osis', adds: null }] as FreestyleTrickRow[],
    [
      { slug: 'blurry', modifier_type: 'set', add_bonus: 2 },
      { slug: 'spinning', modifier_type: 'body', add_bonus: 3 },
      { slug: 'nuclear', modifier_type: 'set', add_bonus: 2 },
      { slug: 'rooted', modifier_type: 'set', add_bonus: 0 },
    ] as FreestyleTrickModifierRow[],
    [],
  );
  const labelOf = (token: string) => shapeNotationDisplay(token, ctx)!.tokens.map((t) => t.label).join('|');

  // Defect caught: an administrator changes a modifier's or a trick's ADD and the
  // hover label goes on stating the old figure beside a total worked out from the new.
  it('states the ADD the dictionary holds, keeping any note', () => {
    expect(labelOf('BLURRY')).toBe('Blurry, set modifier (+2 ADD)');
    expect(labelOf('SPINNING')).toBe('Spinning, rotation modifier (+3 ADD)');
    expect(labelOf('NUCLEAR')).toBe('Nuclear, set modifier (+2 ADD; Paradox + Illusion)');
    expect(labelOf('ROOTED')).toBe('Rooted, set modifier (0 ADD; held position)');
    expect(labelOf('WHIRL')).toBe('Whirl, base trick family (4 ADD)');
  });

  // Defect caught: a figure nobody recorded is printed for a word the dictionary
  // gives no ADD.
  it('states no figure where the dictionary holds none', () => {
    expect(labelOf('OSIS')).toBe('Osis, base trick family');
    expect(labelOf('PIXIE')).toBe('Pixie, set modifier');
    expect(labelOf('GYRO')).toBe('Gyro, rotation modifier (underlies Mobius)');
  });
});
