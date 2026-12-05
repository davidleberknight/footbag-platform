import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { JOBS_NOTATION_ARTICLE, JOBS_NOTATION_ARTICLE_TITLE } from '../../src/content/jobsNotationArticle';

const { dbPath } = setTestEnv('3419');

// Handlebars escapes these characters in {{ }} output; the article is compared
// against the page in its rendered form.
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
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('Jobs notation article page', () => {
  // Story criterion: the page reproduces Ben Job's notation article verbatim
  // with its source attribution. Defect caught: the article text truncated,
  // re-wrapped or swapped, or the attribution losing the article's title.
  it('serves Ben Job\'s article verbatim with the historical attribution', async () => {
    const res = await page('/freestyle/notation-article');
    expect(res.status).toBe(200);
    const body = /<pre class="notation-article-text"[^>]*>([\s\S]*?)<\/pre>/.exec(res.text)?.[1];
    expect(body).toBe(escapeHbs(JOBS_NOTATION_ARTICLE));
    const source = /<p class="source-note">([\s\S]*?)<\/p>/.exec(res.text)?.[1] ?? '';
    expect(source).toContain(escapeHbs(JOBS_NOTATION_ARTICLE_TITLE));
  });

  it('prints the mailing-list address only inside the reproduced message', async () => {
    const article = await page('/freestyle/notation-article');
    // The verbatim header is the one place the address appears.
    expect(article.text.split('footbag@footbag.org').length - 1).toBe(1);
    expect(article.text).toMatch(/<pre class="notation-article-text"[^>]*>[\s\S]*To: footbag@footbag\.org[\s\S]*<\/pre>/);
    const concepts = await page('/freestyle/concepts');
    expect(concepts.text).not.toContain('footbag@footbag.org');
    expect(concepts.text).toMatch(/message to the\s+footbag\.org mailing list, October 31, 1995\./);
  });

  it('reproduces the article without the footbag.org page chrome', async () => {
    const res = await page('/freestyle/notation-article');
    // Site navigation, copyright, and implementation credits surrounding the
    // archived copy are page chrome, not the article, and must not appear.
    expect(res.text).toContain('class="notation-article-text"');
    expect(res.text).not.toContain('Website implementation by');
  });
});

describe('Freestyle Concepts Jobs-notation section — source-location prose removed', () => {
  const concepts = async () => (await page('/freestyle/concepts')).text;

  it('links to the article page and keeps only the historical citation', async () => {
    const html = await concepts();
    expect(html).toContain('href="/freestyle/notation-article"');
    // Defect caught: the pointer from the excerpt to the whole article falls
    // back to a text link instead of the standard button that closes an excerpt.
    expect(html).toContain('<a class="btn btn-outline" href="/freestyle/notation-article">');
    expect(html).toContain('To See the Entire Article, Press Here.');
    expect(html).toContain('Source: <em>By the Way, Not the Name</em>');
  });

  it('no longer prints the source-link or reproduction-location prose', async () => {
    const html = await concepts();
    expect(html).not.toContain('Read Ben Job');
    expect(html).not.toContain('reproduced under');
  });
});
