/**
 * About Freestyle Footbag is retired; its address keeps working.
 *
 * Freestyle Competition is the one home for the competition formats. The old
 * /freestyle/about address answers a permanent redirect to Competition's
 * formats section, the old footbag.org FAQ that pointed at About lands there in
 * one hop, and no page sends a visitor through the retired address.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('3969');

let createApp: Awaited<ReturnType<typeof importApp>>;
const getPage = cachedGet(() => createApp());

const FORMATS = '/freestyle/competition#competition-formats';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the retired About address', () => {
  // Defect caught: an old About bookmark dead-ends, or lands on a Competition
  // section that is not on the page.
  it('redirects permanently to the formats section on Freestyle Competition', async () => {
    const res = await getPage('/freestyle/about');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe(FORMATS);
    const competition = await getPage('/freestyle/competition');
    expect(competition.status).toBe(200);
    expect(competition.text).toContain('id="competition-formats"');
  });

  // Defect caught: a citation of the old footbag.org FAQ pays a redirect chain
  // through the retired address instead of landing in one hop.
  it('sends the old footbag.org FAQ straight to the formats section', async () => {
    const res = await getPage('/faq/show/941275559');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe(FORMATS);
  });

  // Defect caught: the site still sends visitors through the retired address
  // rather than to the page that replaced it.
  it('is linked from no freestyle page, and Getting Started links the formats', async () => {
    for (const path of ['/freestyle', '/freestyle/start', '/freestyle/competition']) {
      const res = await getPage(path);
      expect(res.status, path).toBe(200);
      expect(res.text, `${path} links the retired address`).not.toContain('href="/freestyle/about"');
    }
    const start = await getPage('/freestyle/start');
    expect(start.text).toContain(`href="${FORMATS}"`);
  });
});
