/**
 * Every old event page that redirects to an event reaches one the loaded
 * database holds (development only, opt-in, read-only).
 *
 * The redirect map is fixed data, so it can only go wrong against the real
 * events: an event dropped from the load, or loaded under another address,
 * turns an outside link into a redirect to the not-found page. A test database
 * cannot show that, so this reads the whole built one.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

import { LEGACY_EVENT_KEYS } from '../../src/lib/legacyEventRedirects';

const INVOKED = process.env.RUN_PERSONA_CRAWL === '1';

describe.skipIf(!INVOKED)('old event pages against the loaded events', () => {
  it('every mapped event exists under its mapped address', () => {
    // The shared harness sets an in-memory database, which holds no events.
    const envDb = process.env.FOOTBAG_DB_PATH;
    const dbPath = envDb && envDb !== ':memory:' ? envDb : path.join(process.cwd(), 'database', 'footbag.db');
    if (!fs.existsSync(dbPath)) throw new Error(`no database at ${dbPath}; load the operator dataset first`);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const rows = db
        .prepare('SELECT t.tag_normalized AS tag FROM events e JOIN tags t ON t.id = e.hashtag_tag_id')
        .all() as Array<{ tag: string }>;
      const held = new Set(rows.map((r) => r.tag));
      const missing = Object.entries(LEGACY_EVENT_KEYS).filter(([, key]) => !held.has(`#${key}`));
      expect(missing).toEqual([]);
    } finally {
      db.close();
    }
  });
});
