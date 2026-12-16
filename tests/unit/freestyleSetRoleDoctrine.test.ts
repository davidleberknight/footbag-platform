/**
 * Set-role doctrine in the operator authority.
 *
 * A set realization integrates a dex into the bag's launch; a standalone
 * realization performs the movement independently after the launch. Canonical
 * set-versus-standalone identity follows structural role, not execution timing,
 * and paradox is a relationship on one dexterity. This suite rejects the two
 * false constructions the operator authority once carried: uptime given as the
 * reason something is a set, and paradox described between two dexes. The
 * doctrine's positive wording is the curator's and is not pinned here.
 */
import { describe, it, expect } from 'vitest';
import {
  stagedCoreDefinition as getTier1OperatorDefinition,
  STAGED_REFERENCE_ENTRIES as OPERATOR_REFERENCE_ENTRIES,
} from '../fixtures/stagedOperatorReference';

describe('a set is a structural role, not a timing', () => {
  it('no operator authority entry presents "uptime" as the reason something is a set', () => {
    expect(OPERATOR_REFERENCE_ENTRIES.length).toBeGreaterThan(0);
    for (const e of OPERATOR_REFERENCE_ENTRIES) {
      expect(e.oneLineMeaning, e.slug).not.toMatch(/uptime set/i);
      expect(e.lineageNote, e.slug).not.toMatch(/uptime set/i);
    }
  });
});

describe('Paradox is a single-dex relationship in the operator authority', () => {
  it('the tier-1 definition never places paradox between two dexes', () => {
    const def = getTier1OperatorDefinition('paradox');
    expect(def).not.toBeNull();
    expect(def!.definition).not.toMatch(/between two dex/i);
  });
});
