/**
 * Browse-shell top-nav consistency guard.
 *
 * The view-toggle nav (`<nav class="trick-view-toggle">`) is one shared
 * template block on every browse view. The dictionary offers exactly four
 * views (add, family, set, modifier): each view marks itself as the one
 * current item and links to the other three. A request for any other view
 * value renders the default By ADD view.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import { insertFreestyleTrick } from '../fixtures/factories';

const { dbPath } = setTestEnv('3526');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  // One active trick so each view renders a normal page; the nav itself is
  // static (not data-dependent).
  insertFreestyleTrick(db, { slug: 'mirage', canonical_name: 'mirage', adds: '2', base_trick: 'mirage', trick_family: 'mirage', category: 'dex', notation: 'MIRAGE', operational_notation: 'SET > OP IN [DEX] > OP TOE [DEL]', review_status: 'expert_reviewed', is_active: 1 });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// view param → expected active label.
const VIEWS: Array<[string, string]> = [
  ['add', 'By ADD'],
  ['family', 'By family'],
  ['set', 'By set'],
  ['modifier', 'By modifier'],
];

// View values the dictionary does not offer; each renders the default view.
const REMOVED_VIEWS = ['movement-system', 'topology', 'dex-count', 'component', 'category'];

function navBlock(html: string): string {
  const m = html.match(/<nav class="trick-view-toggle".*?<\/nav>/s);
  expect(m, 'trick-view-toggle nav not found').not.toBeNull();
  return m![0];
}

async function fetchNav(view: string): Promise<string> {
  const res = await page(`/freestyle/tricks?view=${view}`);
  expect(res.status).toBe(200);
  return navBlock(res.text);
}

describe('Browse-shell nav — consistency across the four views', () => {
  // Defect caught: a view's nav loses the link to another view, or grows a
  // link to a view the dictionary no longer serves, so a visitor cannot
  // switch views or lands on a dead value that silently falls back to By ADD.
  it('every view links to exactly the other three views', async () => {
    for (const [view] of VIEWS) {
      const nav = await fetchNav(view);
      const linked = [...nav.matchAll(/href="\/freestyle\/tricks\?view=([a-z-]+)"/g)].map(m => m[1]).sort();
      const others = VIEWS.map(([v]) => v).filter(v => v !== view).sort();
      expect(linked, `${view} nav links`).toEqual(others);
    }
  });

  // Defect caught: an empty set or modifier view leaks the database table it
  // read from into the page.
  it('an empty set or modifier view renders no group and names no database table', async () => {
    // The fixture's one trick carries no modifier link, so both views are empty.
    for (const view of ['modifier', 'set']) {
      const nav = await fetchNav(view);
      expect(nav, `${view} view renders its nav`).toContain('aria-current="page"');
      const res = await page(`/freestyle/tricks?view=${view}`);
      expect(res.text, `${view} view renders no group`).not.toContain(`id="${view}-`);
      expect(res.text).not.toContain('freestyle_trick_modifier_links');
    }
  });

  it('a removed view value renders the default By ADD view', async () => {
    for (const view of REMOVED_VIEWS) {
      const nav = await fetchNav(view);
      const active = nav.match(/<span[^>]*class="trick-view-toggle-active"[^>]*>([^<]+)<\/span>/);
      expect(active?.[1].trim(), `?view=${view} falls back to By ADD`).toBe('By ADD');
    }
  });

  it('each view marks the correct active nav item', async () => {
    for (const [view, activeLabel] of VIEWS) {
      const nav = await fetchNav(view);
      const active = nav.match(/<span[^>]*class="trick-view-toggle-active"[^>]*>([^<]+)<\/span>/);
      expect(active, `${view} has an active nav item`).not.toBeNull();
      expect(active![1].trim(), `${view} active label`).toBe(activeLabel);
      // Exactly one active item per view.
      const activeCount = (nav.match(/trick-view-toggle-active/g) ?? []).length;
      expect(activeCount, `${view} has exactly one active nav item`).toBe(1);
      // A screen reader hears which view is current only through aria-current,
      // carried by the same single active item.
      expect(nav, `${view} active item is announced as current`)
        .toMatch(/<span[^>]*aria-current="page"[^>]*class="trick-view-toggle-active"/);
      expect((nav.match(/aria-current="page"/g) ?? []).length, `${view} has exactly one current item`).toBe(1);
    }
  });
});
