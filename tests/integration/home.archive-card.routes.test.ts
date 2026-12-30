/**
 * The Legacy Archive card on the home page renders only when a deployment
 * provides the archive base URL, and links to exactly that URL, the landing
 * page; the home page links no specific archive page. This file boots with
 * ARCHIVE_URL set before the config singleton loads; the default-env absence
 * case lives with the other home-page assertions in app.routes.test.ts.
 *
 * The main nav carries an archive item for signed-in members only, with the
 * same target as the card: a visitor or a prospective member (a registrant
 * still in onboarding) never gets it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { seedTier1Member, seedMemberMidWizard, type Persona } from '../fixtures/personas';

const { dbPath } = setTestEnv('3214');

process.env.ARCHIVE_URL = 'https://archive.example.test';

let createApp: Awaited<ReturnType<typeof importApp>>;
let member: Persona;
let prospective: Persona;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  const cfg = await import('../../src/config/env');
  expect(cfg.config.archiveUrl).toBe('https://archive.example.test');
  createApp = await importApp();
  const seedDb = new BetterSqlite3(dbPath);
  seedDb.pragma('foreign_keys = ON');
  member = seedTier1Member(seedDb);
  prospective = seedMemberMidWizard(seedDb);
  seedDb.close();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET / — Legacy Archive card when the archive URL is configured', () => {
  it('renders the card linking to the configured archive base URL', async () => {
    const res = await request(createApp()).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/<div class="card-title">Legacy Archive<\/div>/);
    expect(res.text).toContain('href="https://archive.example.test"');
  });

  it('emits no archive URL other than the landing page', async () => {
    const res = await request(createApp()).get('/');
    const occurrences = res.text.match(/https:\/\/archive\.example\.test[^"]*/g) ?? [];
    expect(occurrences.length).toBeGreaterThan(0);
    for (const url of occurrences) {
      expect(url).toBe('https://archive.example.test');
    }
  });
});

describe('Main nav: members-only archive item', () => {
  // /rules has no archive card, so every archive link on it is a nav item:
  // one in the header nav and one in the footer nav.
  const archiveLinks = (html: string) =>
    (html.match(/href="https:\/\/archive\.example\.test"/g) ?? []).length;

  it('gives a signed-in member the archive item in the header and footer nav', async () => {
    // Defect: a member can reach the archive from no page but home.
    const res = await request(createApp()).get('/rules').set('Cookie', member.cookieHeader);
    expect(res.status).toBe(200);
    expect(archiveLinks(res.text)).toBe(2);
  });

  it('draws every archive link as one that leaves the site', async () => {
    // Defect: the archive replaces the page a member was on, with no sign
    // beforehand that the link leaves the site.
    for (const [path, expected] of [['/', 3], ['/rules', 2]] as const) {
      const res = await request(createApp()).get(path).set('Cookie', member.cookieHeader);
      const anchors = res.text.match(/<a [^>]*href="https:\/\/archive\.example\.test"[\s\S]*?<\/a>/g) ?? [];
      expect(anchors, path).toHaveLength(expected);
      for (const anchor of anchors) {
        expect(anchor, path).toContain('target="_blank"');
        expect(anchor, path).toContain('title="https://archive.example.test"');
        expect(anchor, path).toContain('external-link-icon');
      }
    }
  });

  it('never shows the archive item to a visitor', async () => {
    // Defect: a visitor is offered a link to an archive that only refuses them.
    const res = await request(createApp()).get('/rules');
    expect(res.status).toBe(200);
    expect(archiveLinks(res.text)).toBe(0);
  });

  it('never shows the archive item to a prospective member', async () => {
    // Defect: a registrant still in onboarding is offered an archive they cannot enter.
    const res = await request(createApp()).get('/rules').set('Cookie', prospective.cookieHeader);
    expect(res.status).toBe(200);
    expect(archiveLinks(res.text)).toBe(0);
  });
});
