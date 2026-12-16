/**
 * Pixie Over Down and the POD abbreviation.
 *
 * Pixie Over Down is the two-dexterity trick at 4 ADD: the pixie dexterity is
 * the first down and the leg returns for one downtime over. POD is
 * FootbagMoves' abbreviation for Pixie ss Double Over Down, whose three-dex
 * notation it prints exactly, so a search for POD lands on Pixie Double Over
 * Down.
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

const aliasesOf = (name: string) =>
  (additions.find(l => l.startsWith(`${name},`))?.split(',')[4] ?? '').split('|');

describe('the POD abbreviation', () => {
  // Defect caught: a search for POD landing on the two-dex trick, when the one
  // source that prints the abbreviation gives it to the three-dex trick.
  it('is not given to Pixie Over Down', () => {
    expect(additions.some(l => l.startsWith('pixie over down,')), 'Pixie Over Down row').toBe(true);
    expect(aliasesOf('pixie over down')).not.toContain('pod');
  });
});

describe('Pixie Over Down', () => {
  // Defect caught: the page still flagging the count as under review after the
  // footage ruling settled it.
  it('carries no definition-under-review notice', () => {
    expect(corrections.filter(l => /^pixie[-_]over[-_]down,review_aspect,/.test(l))).toEqual([]);
  });
});
