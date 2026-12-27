/**
 * GET /freestyle/tricks/:slug — structured relationship model.
 *
 * Pins these additive surfaces:
 *   1. Quantity ladder (spin -> double_spin -> triple_spin): a cross-family
 *      progression rendered with a current-rung marker + rationale, NOT a family.
 *   2. Swing elements: the pendulum/rake movement-neighbour pair lists each
 *      other as closest relatives, under the open-terminal rationale.
 *   3. Related Tricks carries no family group and no per-row reasons.
 *   4. Orphan-neighbour overlays: double_kick / miraging_kick / toe_clipper
 *      surface their curated movement neighbours.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertFreestyleTrick,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3571');
let createApp: Awaited<ReturnType<typeof importApp>>;
const getPage = cachedGet(() => createApp());

const t = (slug: string, fam: string, adds: string, cat: 'body' | 'dex' | 'compound' = 'compound') =>
  ({ slug, canonical_name: slug.replace(/_/g, ' '), trick_family: fam, base_trick: fam, category: cat, adds, is_active: 1 as const });

beforeAll(async () => {
  const db = createTestDb(dbPath);
  for (const r of [
    // Spin ladder spans three different trick_family values.
    t('spin', 'spin', '1', 'body'),
    t('double_spin', 'double_spin', '2', 'body'),
    t('triple_spin', 'spin', '3'),
    // Orbit ladder: one rung gives no ADD, and the third has no active row.
    t('orbit', 'orbit', '2', 'dex'),
    t('double_orbit', 'orbit', '3'),
    { ...t('triple_orbit', 'orbit', '4'), is_active: 0 as const, review_status: 'pending' },
    // Swing-element pair.
    t('pendulum', 'pendulum', '2'),
    t('rake', 'rake', '2'),
    // Orphan body primitives + their curated neighbour targets.
    t('double_kick', 'double_kick', '1', 'body'),
    t('double_knee', 'double_knee', '1', 'body'),
    t('miraging_kick', 'miraging_kick', '1', 'dex'),
    t('toe_clipper', 'toe_clipper', '2'),
    t('flying_inside', 'clipper', '2'),
    t('flying_outside', 'clipper', '2'),
    t('flying_clipper', 'clipper', '2'),
    t('mirage', 'mirage', '2', 'dex'),
  ]) insertFreestyleTrick(db, r);
  // The factory fills in an ADD it is not given, so the empty one is set here.
  db.prepare("UPDATE freestyle_tricks SET adds = NULL WHERE slug = 'double_orbit'").run();
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

async function page(slug: string): Promise<string> {
  const res = await getPage(`/freestyle/tricks/${slug}`);
  expect(res.status).toBe(200);
  return res.text;
}

describe('Quantity ladder (cross-family, not a family)', () => {
  it('renders the Spin ladder with all three rungs + rationale on each member', async () => {
    for (const slug of ['spin', 'double_spin', 'triple_spin']) {
      const html = await page(slug);
      expect(html).toContain('trick-quantity-ladder');
      expect(html).toContain('Spin ladder');
      expect(html).toContain('full 360-degree body rotation');
      expect(html).toContain('ladder-step-current');   // the current rung is marked
    }
  });
  it('marks the current rung and keeps double_spin in its own family', async () => {
    const html = await page('double_spin');
    expect(html).toContain('ladder-step-current');
    // double_spin links the other two rungs (cross-family), not re-homed.
    expect(html).toContain('/freestyle/tricks/spin');
    expect(html).toContain('/freestyle/tricks/triple_spin');
  });

  // The ladder counts repetitions, so a rung keeps its place; it is named plainly.
  // Defect caught: a public page announces which tricks the dictionary has not
  // filled in, or a rung that gives no ADD prints the bare word "ADD".
  it('names a rung with no page plainly, and prints an ADD only where there is a number', async () => {
    const html = await page('orbit');
    const ladder = html.slice(html.indexOf('trick-quantity-ladder'), html.indexOf('</ol>', html.indexOf('trick-quantity-ladder')));
    expect(ladder).toMatch(/double orbit/i);
    expect(ladder).toMatch(/triple orbit/i);
    expect(html).not.toMatch(/not yet in the dictionary/i);
    expect(ladder).not.toContain('href="/freestyle/tricks/triple_orbit"');
    expect(ladder).toContain('<span class="ladder-step-add">2 ADD</span>');
    expect(ladder.match(/class="ladder-step-add"/g)).toHaveLength(1);
  });
});

// The closest-relatives block of a page, from its opening tag to the end of
// its list, so a link found there is one the block itself renders.
function closestRelatives(html: string): string {
  const start = html.indexOf('data-section="closest-relatives"');
  expect(start, 'the page renders no closest relatives').toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</ul>', start));
}

// Defect caught: the swing-element pair, in families of their own, stop
// pointing at each other, or lose the line explaining the open terminal.
describe('Swing elements (movement neighbours, not a family)', () => {
  it('lists pendulum and rake as each other\'s closest relatives, under the open-terminal rationale', async () => {
    const pendulum = closestRelatives(await page('pendulum'));
    expect(pendulum).toContain('class="relationship-why"');
    expect(pendulum).toContain('href="/freestyle/tricks/rake"');
    expect(closestRelatives(await page('rake'))).toContain('href="/freestyle/tricks/pendulum"');
  });
});

describe('Related groups + regressions', () => {
  it('Related Tricks carries no Same-family group and no per-row reasons', async () => {
    const html = await page('spin');
    // Same-family relating is owned by the Family ladder; Related Tricks no
    // longer carries a Same-family group, and per-row reasons are retired.
    expect(html).not.toContain('Same family');
    expect(html).not.toContain('related-trick-reason');
  });
});

describe('Orphan-neighbour overlays + modifier glosses', () => {
  it('double_kick surfaces its flying-contact set and the double_knee sibling', async () => {
    const block = closestRelatives(await page('double_kick'));
    expect(block).toContain('/freestyle/tricks/flying_clipper');
    expect(block).toContain('/freestyle/tricks/double_knee');   // mutual sibling pair
  });
  it('miraging_kick relates to mirage; toe_clipper to flying_clipper', async () => {
    expect(await page('miraging_kick')).toContain('/freestyle/tricks/mirage');
    expect(await page('toe_clipper')).toContain('/freestyle/tricks/flying_clipper');
  });
});
