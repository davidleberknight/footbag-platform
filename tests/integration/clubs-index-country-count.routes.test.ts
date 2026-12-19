/**
 * The clubs landing page lists countries and claims no totals.
 *
 * A club total would count every loaded row, including legacy entries nobody
 * has confirmed still exist, so a reader would take the size of the archive for
 * the size of the active club network. The list of countries speaks for itself
 * and carries no number either.
 *
 * The list holds the distinct countries among the clubs the public directory
 * shows. A country whose only club is hidden is not listed, because a visitor
 * who clicked through would find nothing there.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertClub, insertTag } from '../fixtures/factories';

const { dbPath } = setTestEnv('3241');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

/** Countries with a listed club, each with the address of its page. */
const LISTED = { USA: 'usa', Canada: 'canada', Poland: 'poland' } as const;

beforeAll(async () => {
  const db = createTestDb(dbPath);

  let n = 0;
  const club = (country: string, name: string, status: 'active' | 'inactive') => {
    n += 1;
    const tagId = insertTag(db, {
      standard_type: 'club', tag_normalized: `#club_count_${n}`,
    });
    insertClub(db, {
      id: `club-count-${n}`, hashtag_tag_id: tagId, name,
      city: 'Somewhere', country, status,
    });
  };

  // Two clubs in one country, one each in two others: three countries listed.
  club('USA', 'Count Club One', 'active');
  club('USA', 'Count Club Two', 'active');
  club('Canada', 'Count Club Three', 'active');
  club('Poland', 'Count Club Four', 'active');
  // A country whose only club is not listed, so it must not be either.
  club('Georgia', 'Count Club Hidden', 'inactive');
  // A listed club with no country. It names no country page to link to, so it
  // must not render a nameless link to the bare index.
  club('', 'Count Club Countryless', 'active');

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the clubs landing page lists the countries that have clubs', () => {
  // Defect caught: a country with clubs missing from the list, a country shown
  // once per club, or a country whose page would be empty.
  it('lists each country of a public club once, and no other', async () => {
    const res = await page('/clubs');
    expect(res.status).toBe(200);
    for (const [country, slug] of Object.entries(LISTED)) {
      expect(res.text.split(`href="/clubs/${slug}"`).length - 1, country).toBe(1);
    }
    expect(res.text).not.toContain('href="/clubs/georgia"');
    expect(res.text).not.toContain('Count Club Hidden');
  });

  // Defect caught: a headline number a visitor reads as the size of the active
  // club network.
  it('claims no total of countries or clubs, on the landing page or a country page', async () => {
    const index = await page('/clubs');
    expect(index.text).not.toMatch(/\d+ countries/);
    expect(index.text).not.toMatch(/\d+ clubs/);

    const country = await page('/clubs/usa');
    expect(country.status).toBe(200);
    expect(country.text).not.toMatch(/\d+ clubs/);
  });

  it('renders no country link for a club with no country', async () => {
    const res = await page('/clubs');
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/href="\/clubs\/"/);
    expect(res.text).toContain('href="/clubs/usa"');
  });
});
