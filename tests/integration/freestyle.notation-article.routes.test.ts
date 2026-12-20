import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertFreestyleTrick } from '../fixtures/factories';
import { JOBS_NOTATION_ARTICLE_TITLE } from '../../src/content/jobsNotationArticle';

const { dbPath } = setTestEnv('3419');

// Handlebars escapes these characters in {{ }} output.
function escapeHbs(s: string): string {
  return s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/`/g, '&#x60;')
    .replace(/=/g, '&#x3D;');
}
let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertFreestyleTrick(db, { slug: 'mirage', canonical_name: 'mirage' });
  insertFreestyleTrick(db, { slug: 'flurry', canonical_name: 'flurry', is_active: 0 });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('Jobs notation article page', () => {
  // Defect caught: a 1995 example "corrected" to today's dictionary notation,
  // or the note that the examples are reproduced unchanged dropped or moved
  // away from them. The expected rows are copied by hand from the archived
  // original message, notation inconsistencies included.
  it('keeps the 1995 notation examples as written, with the reproduction note after them', async () => {
    const { text } = await page('/freestyle/notation-article');
    for (const notation of [
      'clip &gt; same in dex &gt; op in dex &gt; op toe',
      'toe &gt; (no plant while) &gt; op in dex &gt; op toe',
      'toe &gt; (no plant while) &gt; op in dex &gt; op clip',
    ]) {
      expect(text, notation).toContain(`<code>${notation}</code>`);
    }
    const note = text.indexOf('data-reproduction-note');
    // Gyro Ripwalk is the last row of the More examples table.
    expect(note).toBeGreaterThan(text.indexOf('Gyro Ripwalk'));
    expect(note).toBeLessThan(text.indexOf('class="source-note"'));
  });

  // Defect caught: a formula or worked example lost from the paper, or the
  // source it came from no longer named at the end.
  it('carries both formulas and every worked example, and names its source last', async () => {
    const res = await page('/freestyle/notation-article');
    expect(res.status).toBe(200);
    const formulas = [...res.text.matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) => m[1]);
    expect(formulas).toHaveLength(2);
    expect(formulas[0]).toBe(escapeHbs('(toe | clip) >\n[(same | op)(in | out) dexterity]* >\n(same | op)(toe | clip)'));
    expect(formulas[1]).toContain('[(no plant while)]');
    const rows = [...res.text.matchAll(/<tr>\s*<td>([\s\S]*?)<\/td>\s*<td><code>([\s\S]*?)<\/code><\/td>/g)];
    expect(rows).toHaveLength(15);
    const source = /<p class="source-note">([\s\S]*?)<\/p>/.exec(res.text);
    expect(source?.[1]).toContain(escapeHbs(JOBS_NOTATION_ARTICLE_TITLE));
    expect(res.text.indexOf('<code>', source!.index)).toBe(-1);
  });

  // Defect caught: an example sends the visitor to a page that does not exist.
  it('links an example only when the dictionary shows that trick', async () => {
    const { text } = await page('/freestyle/notation-article');
    expect(text).toContain('<td><a href="/freestyle/tricks/mirage">Mirage</a></td>');
    expect(text).toContain('<td>Flurry</td>');
    expect(text).toContain('<td>Gyro Ripwalk</td>');
  });

  it('prints no mail header or address from the original message', async () => {
    const article = await page('/freestyle/notation-article');
    expect(article.text).not.toContain('footbag@footbag.org');
    expect(article.text).not.toMatch(/Subject:|colorado\.edu/);
    const concepts = await page('/freestyle/concepts');
    expect(concepts.text).not.toContain('footbag@footbag.org');
  });

  // Defect caught: the notation's author dropped from the pages that tell its
  // origin, or the origin repeated on pages that only need to link to it.
  it('credits Ben Job here and in the history page\'s link, and other pages only link', async () => {
    const title = escapeHbs(JOBS_NOTATION_ARTICLE_TITLE);
    const { text: article } = await page('/freestyle/notation-article');
    const paragraph = [...article.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].find((m) => m[1].includes(title));
    expect(paragraph?.[1]).toContain('Ben Job');
    // The history page tells the origin without naming anyone; its link to
    // the article carries the credit.
    const history = (await page('/freestyle/history')).text;
    const link = history.match(/<a [^>]*href="\/freestyle\/notation-article"[^>]*>([^<]*)<\/a>/);
    expect(link?.[1]).toContain('Ben Job');
    for (const path of ['/freestyle/concepts', '/freestyle/sets']) {
      const { text } = await page(path);
      expect(text, path).toContain('href="/freestyle/notation-article"');
      expect(text, path).not.toContain(title);
    }
  });

  it('reproduces the article without the footbag.org page chrome', async () => {
    const res = await page('/freestyle/notation-article');
    // Site navigation, copyright, and implementation credits surrounding the
    // archived copy are page chrome, not the article, and must not appear.
    expect(res.text).not.toContain('Website implementation by');
  });
});

describe('Freestyle Concepts Jobs-notation section — source-location prose removed', () => {
  const concepts = async () => (await page('/freestyle/concepts')).text;

  it('links to the article page with the standard button', async () => {
    const html = await concepts();
    expect(html).toContain('href="/freestyle/notation-article"');
    // Defect caught: the pointer from the excerpt to the whole article falls
    // back to a text link instead of the standard button that closes an excerpt.
    expect(html).toContain('<a class="btn btn-outline" href="/freestyle/notation-article">');
    expect(html).toContain('Read the Original Article');  });

  it('no longer prints the source-link or reproduction-location prose', async () => {
    const html = await concepts();
    expect(html).not.toContain('Read Ben Job');
    expect(html).not.toContain('reproduced under');
  });
});
