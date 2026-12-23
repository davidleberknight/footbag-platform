/**
 * Tapping is a set: its one home is its Set Encyclopedia page.
 *
 * Pins:
 *   - Tapping's old modifier address and its trick address each reach the
 *     set page in one permanent redirect
 *   - The set page carries the teaching content: the four progression steps
 *     on Butterfly and the five example tricks, in order, each linked to its
 *     trick; an example with no sentence of its own renders no empty paragraph
 *   - The page keeps its Related Sets links
 *   - The Operators page links Tapping to its set page, and a body modifier
 *     to its own modifier page
 *   - Tapping and Swirling are listed by the dictionary's By set view, with
 *     their tricks, and neither is a group of the By modifier view
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertFreestyleTrick,
  insertFreestyleTrickModifier,
  insertFreestyleTrickModifierLink,
} from '../fixtures/factories';
import { seedStagedSets } from '../fixtures/stagedSets';
import { seedStagedOperators } from '../fixtures/stagedOperators';
import { STAGED_SETS } from '../../freestyle/inputs/curator_content/freestyleSets';

const { dbPath } = setTestEnv('3901');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

// The progression and examples the maintainer moved onto the set page.
const STEPS = ['butterfly', 'tapdown', 'tapping_whirl', 'tapping_double_leg_over'];
const EXAMPLES = ['tap', 'tapping_whirl', 'tapping_clipper', 'tapping_legover', 'tapping_drifter'];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  seedStagedSets(db);
  seedStagedOperators(db);

  // Browse placement is left to the factory, which seeds what the rebuild
  // seeds for each slug from the staged curator content.
  insertFreestyleTrickModifier(db, { slug: 'tapping', modifier_type: 'set' });
  insertFreestyleTrickModifier(db, { slug: 'swirling', modifier_type: 'set' });
  insertFreestyleTrickModifier(db, { slug: 'spinning', modifier_type: 'body' });

  // Tapping's own row is a modifier-category row, as the rebuild stores it.
  insertFreestyleTrick(db, {
    slug: 'tapping', canonical_name: 'tapping', adds: null, base_trick: 'tapping', category: 'modifier', is_active: 1,
  });

  const trick = (slug: string, adds: string, base: string, links: string[]) => {
    insertFreestyleTrick(db, {
      slug, canonical_name: slug.replace(/_/g, ' '), adds, base_trick: base, trick_family: base,
      category: links.length ? 'compound' : 'dex', review_status: 'expert_reviewed', is_active: 1,
    });
    links.forEach((m, i) => insertFreestyleTrickModifierLink(db, slug, m, i + 1));
  };
  trick('butterfly', '3', 'butterfly', []);
  trick('tapdown', '4', 'butterfly', ['tapping']);
  trick('tapping_whirl', '4', 'whirl', ['tapping']);
  trick('tapping_double_leg_over', '4', 'double_leg_over', ['tapping']);
  trick('tap', '3', 'mirage', ['tapping']);
  trick('tapping_clipper', '3', 'clipper', ['tapping']);
  trick('tapping_legover', '3', 'legover', ['tapping']);
  trick('tapping_drifter', '4', 'drifter', ['tapping']);
  trick('swirling_whirl', '4', 'whirl', ['swirling']);
  trick('spinning_whirl', '4', 'whirl', ['spinning']);

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('Tapping\'s old addresses reach its set page', () => {
  // Defect caught: a visitor following an old link to the Tapping modifier
  // guide lands on a retired page, or reaches the set page through a chain.
  it('the modifier address redirects once to the set page, which renders', async () => {
    const res = await page('/freestyle/modifier/tapping');
    expect(res.status).toBe(301);
    expect(res.headers['location']).toBe('/freestyle/sets/tapping');
    expect((await page('/freestyle/sets/tapping')).status).toBe(200);
  });

  // Defect caught: the trick address for Tapping sends the visitor to the
  // retired modifier address, a second hop, instead of the set page.
  it('the trick address redirects once to the set page', async () => {
    const res = await page('/freestyle/tricks/tapping');
    expect(res.status).toBe(301);
    expect(res.headers['location']).toBe('/freestyle/sets/tapping');
  });
});

describe('the Tapping set page carries the teaching content', () => {
  // Defect caught: the moved progression loses a step, reorders it, or shows
  // a step without a link to its trick.
  it('shows the four progression steps in order, each linked', async () => {
    const { text } = await page('/freestyle/sets/tapping');
    const ids = [...text.matchAll(/<li id="set-step-(\d+)-([a-z_]+)">/g)].map(m => `${m[1]}-${m[2]}`);
    expect(ids).toEqual(STEPS.map((s, i) => `${i + 1}-${s}`));
    for (const slug of STEPS) expect(text, slug).toContain(`href="/freestyle/tricks/${slug}"`);
  });

  // Defect caught: the moved examples lose a trick or reorder, or an example
  // with no sentence of its own leaves an empty paragraph under its name.
  it('shows the five example tricks in order, with no empty example paragraph', async () => {
    const { text } = await page('/freestyle/sets/tapping');
    const section = /aria-label="Example tricks">([\s\S]*?)<\/section>/.exec(text)?.[1] ?? '';
    const linked = [...section.matchAll(/class="cross-base-name" href="\/freestyle\/tricks\/([a-z_]+)"/g)].map(m => m[1]);
    expect(linked).toEqual(EXAMPLES);
    expect(section).not.toMatch(/<p class="cross-base-prose">\s*<\/p>/);
  });

  // Defect caught: a page whose examples do carry sentences loses them to the
  // guard that hides empty ones.
  it('still shows the example sentences on a set whose examples have them', async () => {
    const { text } = await page('/freestyle/sets/stepping');
    expect(text).toMatch(/<p class="cross-base-prose">[^<\s][^<]*<\/p>/);
  });

  // Defect caught: moving the teaching content drops the set's related sets.
  it('keeps a link to each of its related sets', async () => {
    const { text } = await page('/freestyle/sets/tapping');
    const related = STAGED_SETS.find(s => s.slug === 'tapping')!.relatedSets;
    expect(related.length).toBeGreaterThan(0);
    const section = /aria-label="Related sets">([\s\S]*?)<\/section>/.exec(text)?.[1] ?? '';
    for (const r of related) expect(section, r.slug).toContain(`href="/freestyle/sets/${r.slug}"`);
  });
});

describe('the Operators page links each operator to its own page', () => {
  // Defect caught: the Operators page sends a reader to Tapping's retired
  // modifier address, a redirect hop, instead of its set page; or the fix
  // sends a body modifier away from its own modifier page.
  it('links Tapping to its set page and a body modifier to its modifier page', async () => {
    const { text } = await page('/freestyle/operators');
    const row = (slug: string) => new RegExp(`id="operator-${slug}"[\\s\\S]*?</article>`).exec(text)?.[0] ?? '';
    const tapping = row('tapping');
    const spinning = row('spinning');
    expect(tapping.match(/href="\/freestyle\/sets\/tapping"/g)?.length ?? 0).toBe(2);
    expect(tapping).not.toContain('/freestyle/modifier/');
    expect(spinning.match(/href="\/freestyle\/modifier\/spinning"/g)?.length ?? 0).toBe(2);
  });
});

describe('Tapping and Swirling are browsed as sets', () => {
  // Defect caught: a ruled set stays out of the By set view, so its tricks
  // cannot be browsed by the set that launches them.
  it('By set has a group for each, listing its tricks', async () => {
    for (const [slug, trickSlug] of [['tapping', 'tapdown'], ['swirling', 'swirling_whirl']] as const) {
      const res = await page(`/freestyle/tricks?view=set&set=${slug}`);
      expect(res.status, slug).toBe(200);
      expect(res.text, slug).toContain(`id="set-${slug}"`);
      expect(res.text, slug).toContain(`href="/freestyle/tricks/${trickSlug}"`);
    }
  });

  // Defect caught: a ruled set is still presented as a modifier group. The
  // body modifier beside them keeps its group, so the absence is not an
  // empty view.
  it('By modifier has no group for either, while a body modifier keeps its own', async () => {
    expect((await page('/freestyle/tricks?view=modifier&modifier=spinning')).status).toBe(200);
    for (const slug of ['tapping', 'swirling']) {
      expect((await page(`/freestyle/tricks?view=modifier&modifier=${slug}`)).status, slug).toBe(404);
    }
  });
});
