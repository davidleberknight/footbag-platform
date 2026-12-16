import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { countScoringBrackets } from '../../src/lib/freestyleNotation';

/**
 * Fusion, Cold Fusion, and ID are Paradon-chassis Down compounds whose one added
 * outward dexterity is same-side, established by footbag.org move 167's mixed
 * OP OUT > OP OUT > SAME OUT sequence. The all-OP-OUT operational form is an
 * unsupported atomic-butterfly analogy; this rejects it, holds each notation's
 * scoring brackets to the row's ADD, and guards that Fusion's operational
 * notation agrees with its semantic JOB notation.
 */

const root = process.cwd();
const snapshot = JSON.parse(
  fs.readFileSync(path.join(root, 'tests', 'fixtures', 'freestyleDictionarySnapshot.json'), 'utf8'),
) as { tricks: Array<Record<string, string | null>> };

const bySlug = new Map(snapshot.tricks.map(t => [t.slug, t]));

const FUSION_FAMILY = ['fusion', 'cold_fusion', 'id'];

describe('Fusion-family added dexterity is SAME OUT', () => {
  // Defect caught: the added dex written opposite-side again, the analogy the
  // source page contradicts, or a notation that scores a different ADD from
  // the one the row states.
  it('no Fusion-family notation runs three opposite-side out dexes, and each scores its ADD', () => {
    for (const slug of FUSION_FAMILY) {
      const row = bySlug.get(slug);
      expect(row, `${slug} missing from snapshot`).toBeDefined();
      const op = row!.operational_notation ?? '';
      expect(op, slug).not.toMatch(/OP OUT \[DEX\] > OP OUT \[DEX\] > OP OUT \[DEX\]/);
      expect(countScoringBrackets(op), slug).toBe(Number(row!.adds));
    }
  });

  it('Fusion operational notation agrees with its semantic JOB notation', () => {
    const fusion = bySlug.get('fusion');
    expect(fusion?.notation).toBeTruthy();
    expect(fusion?.notation).toBe(fusion?.operational_notation);
  });
});
