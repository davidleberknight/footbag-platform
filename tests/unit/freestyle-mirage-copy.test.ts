/**
 * The four basic single-dex toe tricks — mirage, illusion, pickup, legover — are
 * defined by two switches: the direction the dexterity travels, and which foot
 * catches. Their operational notation reads each side marker against the
 * previous side-bearing component, so two opposite markers return the bag to the
 * setting foot (mirage and illusion), while an opposite dex followed by a same
 * catch stays on the dexing foot (pickup and legover). Mirage and illusion
 * differ only by dex direction, as do pickup and legover; mirage and pickup
 * share a direction but differ by catching foot, as do illusion and legover.
 *
 * This checks the shipped notation of the four resolves to the catch foot each
 * trick is defined by, and that no technique note contradicts it: the
 * setting-toe tricks (mirage, illusion, the mirage/illusion-terminal compounds
 * flail and double illusion, and fairy-mirage) are never described as caught on
 * the opposite toe, and pickup and legover never as caught on the setting foot.
 * It does not reject the phrase "opposite toe" corpus-wide: that phrase is
 * correct for tricks whose catch genuinely lands opposite the setting foot.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { committedNotation } from '../fixtures/committedNotation';

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8');

const RED_CORR = read('freestyle/inputs/curated/tricks/red_corrections_2026_04_20.csv');

const OPP_TOE = /opposite[- ](toe|foot)/i;

// The `new` value of a red_corrections execution_summary row (prose carries no
// embedded double quotes).
function execSummary(slug: string): string {
  const m = RED_CORR.match(new RegExp(`^${slug},execution_summary,,"([^"]*)"`, 'm'));
  if (!m) throw new Error(`no execution_summary found for ${slug}`);
  return m[1];
}

// ── Relational-token semantics ──────────────────────────────────────────────

type Foot = 'setting' | 'dexing';

// Each side marker flips (OP) or keeps (SAME) the side relative to the previous
// side-bearing component. The chain starts at the setting foot.
function resolveCatchFoot(markers: ('OP' | 'SAME')[]): Foot {
  let onSettingSide = true; // origin: the setting foot
  for (const m of markers) if (m === 'OP') onSettingSide = !onSettingSide;
  return onSettingSide ? 'setting' : 'dexing';
}

function notationFor(slug: string): string {
  const notation = committedNotation(slug);
  if (!notation) throw new Error(`no committed operational notation for ${slug}`);
  return notation;
}
const sideMarkers = (n: string) => (n.match(/\b(OP|SAME)\b/g) ?? []) as ('OP' | 'SAME')[];
const dexDirection = (n: string) => (n.match(/\b(IN|OUT)\b/)?.[1] ?? '') as 'IN' | 'OUT' | '';

const EXPECTED: Record<string, { dir: 'IN' | 'OUT'; catch: Foot }> = {
  mirage: { dir: 'IN', catch: 'setting' },
  illusion: { dir: 'OUT', catch: 'setting' },
  pickup: { dir: 'IN', catch: 'dexing' },
  legover: { dir: 'OUT', catch: 'dexing' },
};

// Defect caught: a notation edit that flips a side marker or the dex direction,
// so the movement notation describes a different trick from the one named.
describe('relational-token semantics resolve the catch foot', () => {
  it('each basic toe dexterity dexes its way and is caught by its foot', () => {
    for (const [slug, expected] of Object.entries(EXPECTED)) {
      const notation = notationFor(slug);
      expect(dexDirection(notation), slug).toBe(expected.dir);
      expect(resolveCatchFoot(sideMarkers(notation)), slug).toBe(expected.catch);
    }
  });
});

// ── Settled catch prose ─────────────────────────────────────────────────────

// Defect caught: a technique note telling a player that a setting-toe trick
// lands on the opposite toe, or that a dexing-foot trick returns to the setting
// foot.
describe('catch prose never contradicts the catching foot', () => {
  it('no setting-toe trick is described as caught on the opposite toe', () => {
    for (const slug of ['mirage', 'illusion', 'flail', 'double_illusion', 'fairy_mirage']) {
      expect(execSummary(slug), slug).not.toMatch(OPP_TOE);
    }
  });
  it('neither dexing-foot trick is described as caught on the setting foot', () => {
    expect(execSummary('pickup')).not.toMatch(/on the (toe of the )?setting (toe|foot)/i);
    expect(execSummary('legover')).not.toMatch(/catch on the toe of the setting foot/i);
  });
});

// ── Unrelated overclaim guard (Mirage is one of several simple first dexes) ──

const OVERCLAIM_SOURCES = [
  'src/views/freestyle/start.hbs',
  'freestyle/inputs/curator_content/freestyleFamilies.ts',
];

describe('Mirage teaching copy does not overclaim its position', () => {
  // Defect caught: teaching copy telling a beginner Mirage is the one simplest
  // or first dexterity, when it is one of several.
  it('neither teaching source calls Mirage the simplest or the first dexterity', () => {
    for (const rel of OVERCLAIM_SOURCES) {
      const text = read(rel);
      expect(text, rel).not.toMatch(/(?<!one of )the simplest complete dexterity/i);
      expect(text, rel).not.toMatch(/(?<!one of )the first dexterit(y|ies) a player learns/i);
    }
  });
});
