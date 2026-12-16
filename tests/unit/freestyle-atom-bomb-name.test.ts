/**
 * Flailing Symposium Mirage is Atom Bomb's name, not a second trick.
 *
 * FootbagMoves gives Flailing Symposium Mirage as Atom Bomb's technical name and
 * Shred Global prints the two as one entry. The written symposium adds its own
 * ADD, so the name reads 6, Atom Bomb's count: it resolves to Atom Bomb, shows
 * there as its structural name, and no separate candidate proposes it at 4.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OBSERVATIONAL_UNIVERSE } from '../../src/content/freestyleObservationalUniverse';

const REPO_ROOT = join(__dirname, '..', '..');
const read = (...parts: string[]) => readFileSync(join(REPO_ROOT, ...parts), 'utf8').split('\n');

const overrides = read('freestyle', 'inputs', 'base_dictionary', 'alias_overrides.csv');

describe('Flailing Symposium Mirage resolves to Atom Bomb', () => {
  // Defect caught: the name kept as its own candidate and offered for authoring
  // as a 4-ADD trick beside Atom Bomb, so one movement gets two dictionary
  // entries. Read from the generated Emerging Vocabulary, which is what the
  // public page shows.
  it('is resolved to Atom Bomb, not left for a decision or a ruling', () => {
    const row = OBSERVATIONAL_UNIVERSE.find(r => r.name === 'Flailing Symposium Mirage');
    expect(row, 'the name has left the Emerging Vocabulary').toBeDefined();
    expect(row!.resolvedTarget).toBe('alias:atom_bomb');
    expect(['decide', 'ruling']).not.toContain(row!.publicSection);
  });

  // Defect caught: its structural name left hidden on Atom Bomb's page on a
  // hold that the count ruling already settled.
  it('carries no pending hold on its Atom Bomb alias', () => {
    const ov = overrides.find(l => l.startsWith('flailing_symposium_mirage,'));
    expect(ov, 'the alias override row').toBeDefined();
    expect(ov).not.toContain('Pending ruling:');
  });
});
