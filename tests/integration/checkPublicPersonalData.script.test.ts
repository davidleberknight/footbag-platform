/**
 * scripts/check-public-personal-data.sh: the closing personal-data checks over
 * the public repository's current files, which gate launch.
 *
 * The public repository never holds member personal data. These cases plant
 * the shapes the check exists to catch in a throwaway repository, and the
 * accepted ones beside them, and run the real script there. The last runs it
 * against this repository, as the readiness sitting does.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/check-public-personal-data.sh');

/**
 * An address assembled at run time, so the planted ones below are never
 * literal addresses in this file, which the check itself scans once tracked.
 */
const at = (local: string, domain: string) => [local, domain].join('@');

function inFixtureRepo(files: Record<string, string>) {
  const root = createScratchDir('public-personal-data');
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
    for (const [name, body] of Object.entries(files)) {
      const full = join(root, name);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body);
    }
    spawnSync('git', ['-C', root, 'add', '-A'], { encoding: 'utf8', ...SPAWN_GUARD });
    const res = spawnSync('bash', [SCRIPT], { cwd: root, encoding: 'utf8', env: { ...process.env, FOOTBAG_CR_REPORT_TO: '' }, ...SPAWN_GUARD });
    return { status: res.status ?? -1, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
  } finally {
    removeScratch(root);
  }
}

describe('check-public-personal-data.sh', () => {
  it.each([
    ['a member address in a fixture', 'tests/a.test.ts', `const to = '${at('jane.player', 'gmail.com')}';\n`, /tests\/a\.test\.ts:1: jane\.player@gmail\.com/],
    ['an address in another case', 'docs/x.md', `Write to ${at('Jane.Player', 'Hotmail.com')}\n`, /docs\/x\.md:1: jane\.player@hotmail\.com/],
    ['a published address outside the file it is accepted in', 'docs/x.md', `${at('julie', 'footbag.org')}\n`, /docs\/x\.md:1: julie@footbag\.org/],
    ['a tracked exploration file', 'exploration/notes.md', 'nothing personal\n', /removed personal-data artifact is tracked again: exploration\/notes\.md/],
    ['the adjudications worklist', 'legacy_data/freestyle_reconciliation/james_adjudications.csv', 'a,b\n', /tracked again: legacy_data\/freestyle_reconciliation\/james_adjudications\.csv/],
    ['a correction transcript', 'legacy_data/inputs/curated/tricks/red-correction-pt13.txt', 'x\n', /tracked again: .*red-correction-pt13\.txt/],
  ])('fails on %s, naming where', (_label, path, body, finding) => {
    // Defect caught: member personal data in the public tree at launch, passed
    // by the gate meant to stop it.
    const r = inFixtureRepo({ [path]: body, 'README.md': 'ok\n' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(finding);
  });

  it('passes placeholders, role addresses, fixtures and published text in its own file', () => {
    // Defect caught: a gate that fails on the tree's legitimate addresses gets
    // run with its failures ignored.
    const r = inFixtureRepo({
      'tests/a.test.ts': [
        "'person@example.com' 'p@test.example.org' 'x@mts.test' 'y@probe.invalid' 'z@host.localhost'",
        "'Admin@Footbag.org' 'queue-finance@footbag.org' 'fam@x.com' 'git@github.com'",
        "'noreply@footbaghalloffame.net' 'bounce@simulator.amazonses.com'",
      ].join('\n') + '\n',
      'ifpa/ArticlesOfIncorporation.md': `- the incorporation filing's officer -- ${at('julie', 'footbag.org')}\n`,
    });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/every email address in the tracked files \(\d+ occurrences\)/);
  });

  it('refuses to report a pass where git tracks nothing', () => {
    // Defect caught: a run outside the checkout reading as a clean tree.
    const r = inFixtureRepo({});
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/git lists no tracked files here; nothing was checked/);
  });

  it('passes on this repository', () => {
    // Defect caught: personal data in the public tree's current files.
    const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { ...process.env, FOOTBAG_CR_REPORT_TO: '' }, ...SPAWN_GUARD });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  });
});
