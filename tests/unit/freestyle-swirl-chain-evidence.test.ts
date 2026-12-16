import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The swirl-chain terminal-replacement convention is corroborated by published
// compounds and applied to further rows that were authored FROM the convention.
// A derived row conforming to the rule it was generated from is not evidence,
// and carries a marker in its provenance saying so. An independent exemplar
// carrying that marker would be counted out of the evidence it is.

// The published compounds that corroborate the convention.
const INDEPENDENT = ['butterfly_swirl', 'barfly_swirl', 'paradon_swirl', 'double_over_down_swirl'];

// The sentence every derived row carries in its provenance.
const NEVER_EVIDENCE = 'is never evidence for it';

const corrections = readFileSync(
  join(process.cwd(), 'freestyle/inputs/curated/tricks/red_corrections_2026_04_20.csv'),
  'utf8',
).split(/\r?\n/);

const correctionRow = (slug: string) =>
  corrections.find(l => l.startsWith(`${slug},operational_notation,,`));

describe('swirl-chain terminal replacement: evidence provenance', () => {
  // Defect caught: a published exemplar marked as derived, so the evidence for
  // the convention is undercounted and the convention looks uncorroborated.
  it('no independent exemplar carries the not-evidence marker', () => {
    for (const slug of INDEPENDENT) {
      const row = correctionRow(slug);
      expect(row, `red_corrections row for ${slug}`).toBeDefined();
      expect(row!, slug).not.toContain(NEVER_EVIDENCE);
    }
  });
});
