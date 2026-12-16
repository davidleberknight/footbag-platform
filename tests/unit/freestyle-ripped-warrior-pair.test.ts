/**
 * Ripped Warrior and Stepping Ducking Butterfly Same Side are a far and
 * same-side pair, not one trick.
 *
 * FootbagMoves gives Ripped Warrior the technical name Stepping Ducking Far
 * Butterfly with an opposite-side butterfly dexterity, PassBack records it as
 * the opposite-side form, and FootbagMoves lists the same-side form separately.
 * A plain butterfly name means the far form (the butterfly-implies-far ruling),
 * so the plain name Stepping Ducking Butterfly belongs to Ripped Warrior as a
 * shown structural name, and the same-side form is the separately named row.
 *
 * These read the committed curator inputs, so a regression fails without a
 * built database.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(__dirname, '..', '..');
const TRICKS = join(REPO_ROOT, 'freestyle', 'inputs', 'curated', 'tricks');
const additions = readFileSync(join(TRICKS, 'red_additions_2026_04_20.csv'), 'utf8').split('\n');
const corrections = readFileSync(join(TRICKS, 'red_corrections_2026_04_20.csv'), 'utf8').split('\n');

/** The new_value of a slug's field correction, for values that carry no comma. */
function correctionValue(slug: string, field: string): string | undefined {
  const row = corrections.find(l => new RegExp(`^${slug},${field},`).test(l));
  return row?.split(',')[3];
}

describe('Ripped Warrior is the far form', () => {
  // Defect caught: the far and same-side butterfly dexterities written alike,
  // collapsing one trick into its partner, or each carrying the other's side.
  it('differs from its same-side partner, with the butterfly dex on its own side', () => {
    const far = correctionValue('ripped-warrior', 'operational_notation');
    const near = correctionValue('stepping-ducking-butterfly-same-side', 'operational_notation');
    expect(far, 'Ripped Warrior notation').toBeDefined();
    expect(near, 'same-side notation').toBeDefined();
    expect(far).not.toBe(near);
    expect(far).not.toContain('SAME OUT [DEX]');
    expect(near).not.toContain('OP OUT [DEX] > OP CLIP');
  });
});

describe('the same-side form is its own row', () => {
  // Defect caught: the same-side trick keeping the plain name the far form owns.
  it('has no row under the plain name the far form owns', () => {
    expect(additions.some(l => l.startsWith('stepping ducking butterfly,'))).toBe(false);
    expect(corrections.filter(l => /^stepping[-_]ducking[-_]butterfly,/.test(l))).toEqual([]);
  });

  // Defect caught: Alpine Ripwalk, which the alpine derivation reads as Stepping
  // Ducking Butterfly (the far form), resolving to the same-side row.
  it('sends Alpine Ripwalk to Ripped Warrior, not to the same-side row', () => {
    const ss = additions.find(l => l.startsWith('stepping ducking butterfly same side,'));
    expect(ss, 'same-side row').toBeDefined();
    expect(ss!.split(',')[4].split('|')).not.toContain('alpine ripwalk');
  });

  // Defect caught: either trick still flagged as an open identity question.
  it('leaves neither trick with an identity notice', () => {
    for (const slug of ['ripped_warrior', 'stepping_ducking_butterfly', 'stepping_ducking_butterfly_same_side']) {
      expect(correctionValue(slug, 'review_aspect'), slug).toBeUndefined();
    }
  });
});
