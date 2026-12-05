/**
 * Integration tests for GET /freestyle/combo-analysis.
 *
 * The run-level page parallel to ADD Analysis: the run-quality terms, five
 * worked combos, and further reading. Page copy only; no database seeding
 * beyond the schema.
 *
 * Verifies:
 *   - the route renders its three sections, in order, with their anchors
 *   - the run-quality table keeps the per-row anchors the glossary links into
 *   - the five worked examples render in order
 *   - every same-page link lands on an element the page renders
 *   - every further-reading link the content module defines renders
 *   - no unreproducible statistic or prescriptive framing appears
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { FREESTYLE_COMBO_ANALYSIS_CONTENT } from '../../src/content/freestyleComboAnalysisContent';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';

const { dbPath } = setTestEnv('3120');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  // Page is pure page copy; a schema-loaded DB is sufficient.
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle/combo-analysis — route + page structure', () => {
  it('renders its three sections in order, each with its anchor', async () => {
    const res = await page('/freestyle/combo-analysis');
    expect(res.status).toBe(200);
    let lastIdx = -1;
    for (const id of ['run-quality', 'worked-examples', 'further-reading']) {
      const idx = res.text.indexOf(`id="${id}"`);
      expect(idx, `Missing or out-of-order section: ${id}`).toBeGreaterThan(lastIdx);
      lastIdx = idx;
    }
  });

  // Defect caught: the back link the service shapes stops rendering, leaving
  // the page with no way back to the freestyle landing.
  it('renders the back link to /freestyle', async () => {
    const res = await page('/freestyle/combo-analysis');
    expect(res.text).toContain('<p class="page-back-link"><a href="/freestyle" class="action-link">');
  });

  it('every same-page link lands on an element the page renders', async () => {
    // Defect caught: a link inside the page points at a section that was cut,
    // so following it goes nowhere.
    const res = await page('/freestyle/combo-analysis');
    const fragments = [...res.text.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!);
    for (const id of fragments) {
      expect(res.text, `no element carries id="${id}"`).toContain(`id="${id}"`);
    }
  });
});

describe('GET /freestyle/combo-analysis — run-quality table', () => {
  it('renders the 12 run-quality + format + concept entries with anchor ids', async () => {
    const res = await page('/freestyle/combo-analysis');
    const expectedAnchors = [
      'run-quality-tiltless', 'run-quality-guiltless', 'run-quality-tripless',
      'run-quality-fearless', 'run-quality-beastly', 'run-quality-godly',
      'run-quality-genuine', 'run-quality-bop',
      'format-sick3', 'format-shred-30',
      'concept-density', 'concept-run',
    ];
    for (const id of expectedAnchors) {
      expect(res.text, `Missing run-quality anchor: ${id}`).toContain(`id="${id}"`);
    }
  });
});

describe('GET /freestyle/combo-analysis — worked examples', () => {
  it('renders all 5 worked-example anchors in canonical order', async () => {
    const res = await page('/freestyle/combo-analysis');
    const expected = [
      'example-canonical-pair',
      'example-walking-ladder',
      'example-cross-family-launch',
      'example-difficulty-stacking',
      'example-breadth-via-length',
    ];
    let lastIdx = -1;
    for (const id of expected) {
      const idx = res.text.indexOf(`id="${id}"`);
      expect(idx, `Missing worked-example anchor: ${id}`).toBeGreaterThan(lastIdx);
      lastIdx = idx;
    }
  });

  // Defect caught: an unreproducible frequency count returns to the example.
  it('canonical-pair example carries no frequency count', async () => {
    const res = await page('/freestyle/combo-analysis');
    const exampleIdx = res.text.indexOf('id="example-canonical-pair"');
    const nextIdx    = res.text.indexOf('id="example-walking-ladder"');
    expect(exampleIdx).toBeGreaterThan(0);
    const slice = res.text.slice(exampleIdx, nextIdx);
    expect(slice).not.toMatch(/17/);
    expect(slice).not.toMatch(/most common two-trick transition/);
  });

  // Defect caught: the unreproducible corpus-maximum claim returns to the example.
  it('breadth example carries no corpus-maximum magnitude claim', async () => {
    const res = await page('/freestyle/combo-analysis');
    const exampleIdx = res.text.indexOf('id="example-breadth-via-length"');
    expect(exampleIdx).toBeGreaterThan(0);
    const slice = res.text.slice(exampleIdx, res.text.indexOf('id="further-reading"'));
    expect(slice).not.toMatch(/22 ADD/);
    expect(slice).not.toMatch(/corpus maximum/i);
    expect(slice).not.toMatch(/Greg Solis/);
  });
});

describe('GET /freestyle/combo-analysis — further reading', () => {
  // Defect caught: a further-reading link the content module defines is dropped.
  it('renders every further-reading link the content defines', async () => {
    const res = await page('/freestyle/combo-analysis');
    const reading = res.text.slice(res.text.indexOf('id="further-reading"'));
    expect(FREESTYLE_COMBO_ANALYSIS_CONTENT.crossLinks.length).toBeGreaterThan(0);
    for (const link of FREESTYLE_COMBO_ANALYSIS_CONTENT.crossLinks) {
      expect(reading, `Missing further-reading link: ${link.href}`).toContain(`href="${link.href}"`);
    }
  });
});

describe('GET /freestyle/combo-analysis — reproducibility discipline', () => {
  it('contains none of the unreproducible exact statistics', async () => {
    const res = await page('/freestyle/combo-analysis');
    expect(res.text).toContain('id="worked-examples"');
    const forbidden = [
      '395', '22 years', '22-ADD', '22 ADD',
      '0.695', '0.863', '0.126',
      'out-degree', 'in-degree', 'hub score', 'authority score', 'PageRank',
      'corpus maximum', 'Greg Solis', 'Brad Nelson',
      '≥5.0', '≤3.5', '17 documented',
    ];
    for (const phrase of forbidden) {
      expect(
        res.text.includes(phrase),
        `Unreproducible figure present on the page: "${phrase}"`,
      ).toBe(false);
    }
  });

  it('does not substitute the distinct historical Sick 3 corpus figures', async () => {
    const res = await page('/freestyle/combo-analysis');
    expect(res.text).toContain('id="run-quality"');
    for (const phrase of ['308', '117 normalized', '94%', '17-ADD']) {
      expect(
        res.text.includes(phrase),
        `Historical Sick 3 substitution present: "${phrase}"`,
      ).toBe(false);
    }
  });
});

describe('GET /freestyle/combo-analysis — wording discipline', () => {
  it('never uses prescriptive "is wrong" / "incorrect" framing on documented patterns', async () => {
    const res = await page('/freestyle/combo-analysis');
    expect(res.text).toContain('id="worked-examples"');
    const forbidden = [
      'is wrong',
      'incorrect',
      'must use',
      'should always',
    ];
    for (const phrase of forbidden) {
      expect(
        res.text.toLowerCase().includes(phrase.toLowerCase()),
        `Forbidden phrase appeared: "${phrase}"`,
      ).toBe(false);
    }
  });
});

describe('Inbound links to the analysis pages', () => {
  it('Concepts links to both analysis pages, so neither depends on a landing tile', async () => {
    // The landing carries no tile for either page; Concepts is where a reader
    // following difficulty or run vocabulary finds them.
    const res = await page('/freestyle/concepts');
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/freestyle/combo-analysis"');
    expect(res.text).toContain('href="/freestyle/add-analysis"');
  });
});
