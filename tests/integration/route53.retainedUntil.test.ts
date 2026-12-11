/**
 * The end date for the retained subdomains, as the production Terraform tree
 * accepts it: empty, or a real calendar day no later than the agreed one.
 * Terraform evaluates the tree's own declaration, copied into a throwaway
 * module with no provider, so nothing is reached and no real state is read.
 *
 * Beside it, the class of fault: Terraform's ordering operators take numbers
 * only, so a condition ordering against a quoted string fails every plan that
 * evaluates it, and a static check of the tree does not report it.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { listFiles, REPO_ROOT } from '../fixtures/sourceTree';
import { requireToolInCI } from '../fixtures/toolAvailability';

describe('the end date for the retained subdomains', () => {
  const tfAvailable = requireToolInCI('terraform');

  // Defects caught: production's plan failing whenever a date is set; or a day
  // past the agreed one, or no day at all, accepted.
  it.skipIf(!tfAvailable)('accepts none or a day up to the agreed one, and refuses any other by name', () => {
    const declaration = /\nvariable "legacy_retained_until" \{\n[\s\S]*?\n\}\n/.exec(
      readFileSync(join(REPO_ROOT, 'terraform/production/route53.tf'), 'utf-8'),
    )?.[0];
    expect(declaration, 'the variable declaration').toBeDefined();
    const mod = createScratchDir('retained-until');
    try {
      writeFileSync(join(mod, 'main.tf'), declaration!);
      const plan = (day: string): { status: number | null; out: string } => {
        const r = spawnSync('terraform', [`-chdir=${mod}`, 'plan', '-input=false', '-no-color', `-var=legacy_retained_until=${day}`],
          { encoding: 'utf-8', ...SPAWN_GUARD });
        return { status: r.status, out: r.stdout + r.stderr };
      };
      for (const day of ['', '2026-12-31', '2027-01-31']) {
        const r = plan(day);
        expect(r.status, `"${day}": ${r.out}`).toBe(0);
      }
      for (const day of ['2027-02-01', '2027-01-32', '2026-02-30', '31-01-2027']) {
        const r = plan(day);
        expect(r.status, `"${day}" was accepted`).not.toBe(0);
        expect(r.out, day).toContain('Invalid value for variable');
      }
    } finally {
      removeScratch(mod);
    }
  });
});

describe('ordering in the Terraform trees', () => {
  /** Each line that orders against a quoted string, comments aside. */
  const stringOrderings = (source: string): string[] =>
    source.split('\n').filter((line) => {
      const bare = line.replace(/"(?:[^"\\]|\\.)*"/g, '\u0001').replace(/#.*$/, '');
      return /[<>]=?\s*\u0001|\u0001\s*[<>]/.test(bare);
    });

  it('is never against a quoted string', () => {
    // The matcher sees the fault and leaves an event pattern's operator alone.
    expect(stringOrderings('condition = var.day <= "2027-01-31"')).toHaveLength(1);
    expect(stringOrderings('severity = [{ numeric = [">=", 7] }]')).toEqual([]);
    const files = readdirSync(join(REPO_ROOT, 'terraform'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .flatMap((d) => listFiles(`terraform/${d.name}`, /\.tf$/).map((f) => `terraform/${d.name}/${f}`));
    expect(files).toContain('terraform/production/route53.tf');
    const found = files.flatMap((f) =>
      stringOrderings(readFileSync(join(REPO_ROOT, f), 'utf-8')).map((line) => `${f}: ${line.trim()}`));
    expect(found).toEqual([]);
  });
});
