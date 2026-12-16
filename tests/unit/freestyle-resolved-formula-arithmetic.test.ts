/**
 * Every published Difficulty breakdown adds up, to the ADD the dictionary stores.
 *
 * A trick page shows its curator breakdown beside the row's own ADD, so a
 * breakdown whose terms fall short shows a reader arithmetic that does not
 * reach the total printed next to it. Each term is either a value in
 * parentheses ("paradox(+1)", "whirl(3)") or a bracket token ("[DEX]"), worth
 * one; the terms on the left of "=" must sum to the stated total, and the
 * stated total must be the trick's stored ADD.
 *
 * Asserted against the dictionary snapshot fixture, which mirrors the built
 * dictionary, so the two sides are independently maintained declarations.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESOLVED_ADD_FORMULAS } from '../../freestyle/inputs/curator_content/freestyleResolvedFormulas';

const snapshot = JSON.parse(readFileSync(
  join(process.cwd(), 'tests/fixtures/freestyleDictionarySnapshot.json'), 'utf8',
)) as { tricks: Array<{ slug: string; adds: string | null }> };
const storedAdd = new Map(snapshot.tricks.map(t => [t.slug, Number(t.adds)]));

/** The terms' sum and the stated total of one breakdown. */
function arithmetic(derivation: string): { sum: number; total: number } {
  const [lhs, rhs = ''] = derivation.split('=');
  const valued = [...lhs.matchAll(/\(\+?(\d+)\)/g)].reduce((a, m) => a + Number(m[1]), 0);
  const tokens = lhs.match(/\[[A-Z]+\]/g)?.length ?? 0;
  return { sum: valued + tokens, total: Number(/(\d+)\s*ADD/.exec(rhs)?.[1]) };
}

describe('the published Difficulty breakdowns', () => {
  // Defect caught: a breakdown whose terms do not reach the total printed
  // beside it, as the leading-dexterity tricks did before their lead was named.
  it('each sums to its stated total, and that total is the stored ADD', () => {
    const wrong = RESOLVED_ADD_FORMULAS.flatMap(f => {
      const { sum, total } = arithmetic(f.derivation);
      const stored = storedAdd.get(f.slug);
      return sum === total && total === stored ? [] : [`${f.slug}: terms ${sum}, stated ${total}, stored ${stored}`];
    });
    expect(wrong).toEqual([]);
  });

  // Defect caught: the scored lead in front of a trick's base credited to
  // miraging, which carries no registry weight, or left out of the breakdown.
  it('never credits the unnamed miraging lead to miraging', () => {
    const slugs = [
      'armageddon', 'mofly', 'paratoxic', 'big_apple_sauce', 'spinning_miraging_symposium_torque',
      'miraging_dragon', 'miraging_dyno', 'miraging_eclipse', 'miraging_flail', 'miraging_pickup',
      'miraging_symposium_butterfly', 'miraging_symposium_double_over_down',
      'miraging_symposium_eggbeater', 'miraging_symposium_whirl',
    ];
    for (const slug of slugs) {
      const f = RESOLVED_ADD_FORMULAS.find(x => x.slug === slug);
      expect(f, slug).toBeDefined();
      expect(f!.derivation, slug).not.toMatch(/miraging/i);
    }
  });
});
