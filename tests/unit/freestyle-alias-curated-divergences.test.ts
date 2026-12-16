/**
 * The aliases whose publication state is set against their class on purpose.
 *
 * A community name and a genuine structural name are shown by default; every
 * other class is search-only. Two kinds of override depart from that. Four
 * community nicknames are hidden, each ruled individually: two a reader can
 * reconstruct from the canonical name, one held pending doctrine, one naming a
 * narrower move than the trick it points at. And a structural name whose display
 * would settle an open question early is held hidden pending a ruling; it keeps
 * its class and says which question holds it, so lifting the hold lets the class
 * decide again.
 *
 * The checks here are that every departure from a class is explained, and that
 * a held name keeps the class that would show it once the hold lifts. Which
 * names a curator rules on is the curator's business, so no list of them is
 * restated here.
 *
 * The reasons are asserted as present, not as exact text. Rewording a ruling is
 * a curator's business; leaving one unexplained is not.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAboutNamingNote } from '../../freestyle/inputs/curator_content/freestyleAboutDerivatives';

const REPO_ROOT = join(__dirname, '..', '..');
const OVERRIDES = join(REPO_ROOT, 'freestyle', 'inputs', 'base_dictionary', 'alias_overrides.csv');

/** The publication state a class implies when nobody has ruled otherwise. */
const SHOWN_CLASSES = ['common', 'structural'];
const defaultDisplayFor = (aliasType: string): number => (SHOWN_CLASSES.includes(aliasType) ? 1 : 0);
/** The reason a shown-class name carries while its question is open. */
const PENDING = 'Pending ruling:';
/** The reason a structural name carries when a curator ruling keeps it hidden. */
const RULED_HIDDEN = 'Hidden by ruling:';

interface Override {
  aliasSlug: string;
  action: string;
  aliasType: string;
  aliasDisplay: number;
  note: string;
}

/**
 * The curated overrides, parsed far enough for this file's purpose.
 *
 * The note is a quoted free-text field carrying commas, so the split has to
 * respect quoting: a naive comma split would truncate every reason and make the
 * "carries a reason" assertions pass on fragments.
 */
function overrides(): Override[] {
  const text = readFileSync(OVERRIDES, 'utf8');
  const rows: Override[] = [];
  for (const line of text.split('\n').slice(1)) {
    if (!line.trim()) continue;
    const cells: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') { quoted = !quoted; continue; }
      if (ch === ',' && !quoted) { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    const [aliasSlug, action, aliasType, aliasDisplay, ...rest] = cells;
    rows.push({
      aliasSlug, action, aliasType,
      aliasDisplay: Number(aliasDisplay),
      note: rest.join(',').trim(),
    });
  }
  return rows;
}

const retypes = () => overrides().filter(o => o.action === 'retype');
const diverging = () => retypes().filter(o => o.aliasDisplay !== defaultDisplayFor(o.aliasType));

/** Every override carrying a hold, whether or not its display still diverges:
 *  a held name shown by mistake no longer diverges, so it must be found by its
 *  reason rather than by its divergence. */
const heldBy = (prefix: string) => retypes().filter(o => o.note.startsWith(prefix));

describe('the curated overrides that diverge from their class', () => {
  // Defect caught: a name hidden by a ruling or held on an open question is
  // shown on its trick's page, or is filed under a search-only class so that
  // lifting the hold would not let the class show it.
  it('keeps every held name a hidden structural name', () => {
    const held = [...heldBy(PENDING), ...heldBy(RULED_HIDDEN)];
    expect(heldBy(PENDING).length).toBeGreaterThan(0);
    expect(heldBy(RULED_HIDDEN).length).toBeGreaterThan(0);
    for (const o of held) {
      expect(o.aliasType, `${o.aliasSlug} is held under a search-only class`).toBe('structural');
      expect(o.aliasDisplay, `${o.aliasSlug} is held but shown`).toBe(0);
    }
  });

  // Defect caught: a name hidden while it waits on a question gives no hint of
  // which question, so nobody can tell when to lift the hold.
  it('names the question behind every pending hold', () => {
    for (const o of heldBy(PENDING)) {
      expect(o.note.length, `${o.aliasSlug} names no question`).toBeGreaterThan(PENDING.length + 10);
    }
  });

  // Defect caught: an alias shown or hidden against its class with no recorded
  // reason, which is how the old default hid almost every structural name.
  it('records a reason for every override that departs from its class', () => {
    const diverge = diverging();
    expect(diverge.length).toBeGreaterThan(0);
    const unexplained = diverge.filter(o => o.note.length <= 20).map(o => o.aliasSlug);
    expect(unexplained).toEqual([]);
  });
});

describe('the name that points at a narrower move than its trick', () => {
  it('is explained to readers on the trick it points at, since the alias line cannot', () => {
    // The ruling's other half. Hiding the alias is only defensible because the
    // page says what the name means instead; if this prose goes, the hiding
    // becomes an unexplained omission.
    const note = getAboutNamingNote('butterfly') ?? '';
    expect(note).toContain('Infinity');
  });
});
