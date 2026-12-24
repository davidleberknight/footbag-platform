/**
 * Integration tests for the run-quality ladder in the Freestyle Concepts ADD
 * philosophy section.
 *
 * The ladder defines Tiltless through Godly by the minimum ADD every trick in a
 * string must reach. Genuine and BOP are named separately because they are not
 * floor-of-ADD rungs. The tier definitions come from the combo-analysis
 * authority, so the rendered ladder is checked against it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { RUN_QUALITY_ENTRIES } from '../../src/content/freestyleComboAnalysisContent';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';

const { dbPath } = setTestEnv('3567');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

async function concepts(): Promise<string> {
  const res = await page('/freestyle/concepts');
  expect(res.status).toBe(200);
  return res.text;
}

describe('Freestyle Concepts — run-quality ladder', () => {
  // Defect caught: the ladder's section, which other pages link to by its
  // anchor, is missing from the Concepts page.
  it('renders the ladder at its anchor', async () => {
    const html = await concepts();
    expect(html).toContain('id="run-quality"');
  });

  // Defect caught: the ladder drops a rung, or shows a definition that differs
  // from the combo-analysis authority it is meant to be rendered from, so the
  // Concepts page and Combos and Strings tell a reader two different thresholds.
  it('renders each of the six rungs with the definition the combo-analysis authority gives it', async () => {
    const html = await concepts();
    const start = html.indexOf('id="run-quality"');
    const ladder = html.slice(start, html.indexOf('</dl>', start));
    const pairs = [...ladder.matchAll(/<dt>([^<]+)<\/dt>\s*<dd>([^<]+)<\/dd>/g)]
      .map(m => [m[1].trim(), m[2].trim()] as const);
    expect(pairs.length, 'Tiltless through Godly').toBe(6);
    const terms = pairs.map(([term]) => term);
    expect(new Set(terms).size, `each rung once: ${terms.join(', ')}`).toBe(6);
    for (const [term, definition] of pairs) {
      const entry = RUN_QUALITY_ENTRIES.find(e => e.term === term);
      expect(entry, `${term} is an authority entry`).toBeDefined();
      expect(definition, term).toBe(entry!.definition);
    }
  });

  it('treats Genuine and BOP separately, not as rungs of the numeric ladder', async () => {
    const html = await concepts();
    // The numeric ladder itself does not list Genuine or BOP as tiers.
    const start = html.indexOf('id="run-quality"');
    const ladder = html.slice(start, html.indexOf('</dl>', start));
    expect(ladder).toContain('<dt>Godly</dt>');
    expect(ladder).not.toContain('<dt>Genuine</dt>');
    expect(ladder).not.toContain('<dt>BOP</dt>');
  });
});
