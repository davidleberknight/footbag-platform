import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

/**
 * The semantic JOB-notation locks in the curated corrections cite a live
 * canonical authority for their label form. The former notation style guide was
 * removed from the repository, so no correction may still cite it, and the
 * JOB-notation doctrine's name-form exception registry must agree with the
 * canonical data it describes.
 */

const root = process.cwd();
const corrections = fs.readFileSync(
  path.join(root, 'freestyle', 'inputs', 'curated', 'tricks', 'red_corrections_2026_04_20.csv'),
  'utf8',
);
const snapshot = JSON.parse(
  fs.readFileSync(path.join(root, 'tests', 'fixtures', 'freestyleDictionarySnapshot.json'), 'utf8'),
) as { tricks: Array<{ slug: string; notation: string | null }> };

const notationBySlug = new Map(snapshot.tricks.map(t => [t.slug, t.notation]));

const RETIRED_GUIDE = 'NOTATION_' + 'STYLE_GUIDE';

/** The doctrine's name-form exception registry, read from its table rows:
 *  | `slug` | `VALUE` | class | basis | */
function exceptionRegistry(): Map<string, string> {
  const doc = fs.readFileSync(path.join(root, 'freestyle', 'doctrine', 'JOB_NOTATION.md'), 'utf8');
  const section = doc.split('## Name-form exception registry')[1]?.split('\n## ')[0] ?? '';
  const out = new Map<string, string>();
  for (const m of section.matchAll(/^\| `([a-z0-9_]+)` \| `([^`]+)` \|/gm)) out.set(m[1]!, m[2]!);
  return out;
}

describe('JOB-notation authority', () => {
  // Defect caught: a correction keeps citing a guide that no longer exists, so a
  // reader following the citation finds nothing.
  it('cites the retired notation style guide nowhere in the corrections', () => {
    expect(corrections.includes(RETIRED_GUIDE)).toBe(false);
  });

  // Defect caught: the doctrine lists a name-form exception whose canonical JOB
  // value has since changed, or that no longer exists, so the registry
  // justifies a label the dictionary does not carry.
  it('keeps every registered name-form exception in step with canonical data', () => {
    const registry = exceptionRegistry();
    expect(registry.size, 'exception registry rows read from the doctrine').toBeGreaterThan(0);
    for (const [slug, value] of registry) {
      expect(notationBySlug.get(slug), `${slug} snapshot notation`).toBe(value);
    }
  });
});
