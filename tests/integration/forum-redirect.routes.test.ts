/**
 * Forum short link: /forum sends every visitor, signed in or not, to the
 * off-site community forum, and nothing in the request can change the target.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('4099');

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

const FORUM = 'https://modified.in/';

function forumLinks(html: string): string[] {
  return html.match(new RegExp(`<a href="${FORUM}"[\\s\\S]*?</a>`, 'g')) ?? [];
}

// Every external link opens in a new tab, shows its full address on hover, and
// carries the icon that says it leaves the site.
function expectLeavesTheSite(link: string): void {
  expect(link).toContain('target="_blank"');
  expect(link).toMatch(/rel="[^"]*noopener/);
  expect(link).toContain(`title="${FORUM}"`);
  expect(link).toContain('external-link-icon');
}

describe('GET /forum — off-site forum link', () => {
  it('redirects an anonymous visitor to the forum', async () => {
    const res = await request(createApp()).get('/forum');
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('https://modified.in/');
  });

  it('ignores request query input when building the redirect target', async () => {
    const res = await request(createApp())
      .get('/forum?redirect=https://attacker.example&path=/evil');
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe('https://modified.in/');
  });

  // A visitor who cannot see a way to the forum from the site chrome never finds it.
  it('is linked from the site navigation on every page', async () => {
    const res = await request(createApp()).get('/clubs');
    expect(res.status).toBe(200);
    // Once in the header and once in the footer.
    expect(forumLinks(res.text)).toHaveLength(2);
    for (const link of forumLinks(res.text)) expectLeavesTheSite(link);
  });

  // A home-page visitor scanning the section cards would never learn the forum exists.
  it('is featured as a card button on the home page', async () => {
    const res = await request(createApp()).get('/');
    expect(res.status).toBe(200);
    const card = forumLinks(res.text).find((link) => link.includes('btn '));
    expect(card).toBeDefined();
    expectLeavesTheSite(card!);
    // No link hides the destination behind the site's own short address.
    expect(res.text).not.toContain('href="/forum"');
  });
});
