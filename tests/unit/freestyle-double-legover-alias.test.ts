/**
 * "Double Legover" finds Double Leg Over in search, and is never shown as a name.
 *
 * The dictionary names the trick Double Leg Over, the form of the official
 * footbag.org move list. Competition results and the newer community sources
 * mostly write Double Legover, so a visitor who types that spelling must reach
 * the trick. It is a spelling variant, so it stays search-only: the trick page
 * shows no "Double Legover" beside its name.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE_DICT = join(__dirname, '..', '..', 'freestyle', 'inputs', 'base_dictionary');
const rows = (file: string) =>
  readFileSync(join(BASE_DICT, file), 'utf8').split(/\r?\n/).slice(1).map(l => l.split(','));

describe('the Double Legover spelling', () => {
  // Defect caught: a visitor searching "double legover" finds nothing, though
  // that is how most results and community sources spell the trick.
  it('is an alias of the trick Double Leg Over', () => {
    const alias = rows('trick_aliases.csv').find(r => r[0] === 'double legover');
    expect(alias, 'the alias row').toBeDefined();
    expect(alias![1]).toBe('double leg over');
    const trick = rows('tricks.csv').find(r => r[0] === 'double leg over');
    expect(trick, 'the trick the alias names').toBeDefined();
  });

  // Defect caught: the spelling variant shows on the trick page as if it were
  // a second name for the trick.
  it('is search-only, never displayed', () => {
    const override = rows('alias_overrides.csv').find(r => r[0] === 'double_legover');
    expect(override, 'the alias override row').toBeDefined();
    expect(override![1]).toBe('retype');
    expect(override![3]).toBe('0');
  });
});
