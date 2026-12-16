import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Reverse Swirl is its own family, not a member of the Swirl family: the swirl
// and reverse-swirl movements are distinct terminal identities, the same ruling
// the dictionary already carries for whirl and reverse whirl. A compound built
// on reverse swirl therefore belongs to the reverse-swirl lineage.
//
// The dictionary loader defaults a compound's family to its base's own slug and
// never to the family that base sits in, and the corrections are applied in
// file order, so the last value written wins. The reverse-swirl root's recorded
// base is swirl, so the default alone would put the root back in the Swirl
// family; only its correction keeps it out.

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').split(/\r?\n/);
const corrections = read('freestyle/inputs/curated/tricks/red_corrections_2026_04_20.csv');
const additions = read('freestyle/inputs/curated/tricks/red_additions_2026_04_20.csv');

const slugOf = (s: string) => s.trim().toLowerCase().replace(/[ -]+/g, '_');

/** The last correction wins, so a row's effective value is its final one. */
function finalFamilyCorrection(slug: string): string | undefined {
  const rows = corrections.filter(l => /^[a-z_-]+,trick_family,/.test(l) && slugOf(l.split(',')[0]!) === slug);
  return rows.length ? rows[rows.length - 1]!.split(',')[3] : undefined;
}

describe('the reverse-swirl lineage stays out of the Swirl family', () => {
  // Defect caught: Reverse Swirl, or a compound built on it, listed under the
  // Swirl family, merging two terminal identities the ruling keeps apart.
  it('gives reverse swirl and every compound built on it an effective family other than swirl', () => {
    const rows = additions.slice(1).map(l => l.split(',')).filter(c => c.length > 2);
    const lineage = rows.filter(c => slugOf(c[0]!) === 'rev_swirl' || slugOf(c[2]!) === 'rev_swirl');
    expect(lineage.length, 'reverse-swirl rows in the additions').toBeGreaterThan(1);
    const wrong = lineage
      .map(c => ({ slug: slugOf(c[0]!), family: finalFamilyCorrection(slugOf(c[0]!)) ?? slugOf(c[2]!) }))
      .filter(r => r.family === 'swirl')
      .map(r => r.slug);
    expect(wrong).toEqual([]);
  });

  it('no reverse-swirl row is left pointing at the swirl family', () => {
    const stillSwirl = corrections
      .filter(l => /^[a-z_-]*rev(erse)?[_-]swirl,trick_family,/.test(l))
      .filter(l => l.split(',')[3] === 'swirl')
      .map(l => l.split(',')[0]);
    expect(stillSwirl).toEqual([]);
  });
});
