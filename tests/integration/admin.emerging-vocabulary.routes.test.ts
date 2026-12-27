/**
 * Emerging Vocabulary workbench (/admin/freestyle/emerging-vocabulary).
 *
 * A keeper curator surface on the admin mount; it outlived the internal QC
 * subsystem. Admin-gated: unauthenticated requests redirect to /login,
 * authenticated non-admins get 403. Renders the curator decision packet (the
 * compact decision groups with question, recommendation, alternatives, evidence,
 * and consequences — presented for decision, never auto-applied) and the
 * full-dimension row table with query-param filters. Diagnostics (parser
 * confidence, failure class, ledger provenance) are operator-only and render
 * here, never on the public page.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import BetterSqlite3 from 'better-sqlite3';
import { insertFreestyleTrick, insertMember, createTestSessionJwt } from '../fixtures/factories';
import { EMERGING_DECISION_GROUPS, EXTERNAL_ADJUDICATIONS } from '../../src/content/freestyleObservationalUniverse';

const { dbPath } = setTestEnv('3223');
let createApp: Awaited<ReturnType<typeof importApp>>;

const MEMBER_ID = 'member-ev-workbench';
const ADMIN_ID  = 'admin-ev-workbench';
const MEMBER_COOKIE = `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID })}`;
const ADMIN_COOKIE  = `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID })}`;
const PATH = '/admin/freestyle/emerging-vocabulary';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: MEMBER_ID, slug: 'member-ev-workbench', display_name: 'Member' });
  insertMember(db, { id: ADMIN_ID,  slug: 'admin-ev-workbench',  display_name: 'Admin', is_admin: 1 });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('workbench access gate', () => {
  it('redirects unauthenticated requests to /login', async () => {
    const res = await request(createApp()).get(PATH);
    expect(res.status).toBe(302);
    expect(res.headers['location']).toMatch(/^\/login\?returnTo=/);
  });

  it('returns 403 for non-admin members', async () => {
    const res = await request(createApp()).get(PATH).set('Cookie', MEMBER_COOKIE);
    expect(res.status).toBe(403);
  });

  it('serves the workbench for admins', async () => {
    const res = await request(createApp()).get(PATH).set('Cookie', ADMIN_COOKIE);
    expect(res.status).toBe(200);
  });
});

describe('workbench content', () => {
  it('renders every populated decision group with its packet fields', async () => {
    const res = await request(createApp()).get(PATH).set('Cookie', ADMIN_COOKIE);
    for (const g of EMERGING_DECISION_GROUPS) {
      if (g.memberCount > 0) {
        expect(res.text, `decision group ${g.id} missing`).toContain(`id="decision-${g.id}"`);
        expect(res.text).toContain(g.title);
      }
    }
    expect(res.text).toContain('Recommended');
    expect(res.text).toContain('Alternatives');
    expect(res.text).toContain('Consequence');
  });

  // Defect caught: a group holding one name reads "(1 names)" on the workbench,
  // as it did while the template wrote the plural itself.
  it('counts each decision group in the singular for one name and the plural otherwise', async () => {
    const res = await request(createApp()).get(PATH).set('Cookie', ADMIN_COOKIE);
    const labels = [...res.text.matchAll(/<summary class="observed-disclosure-summary">([A-Z]\d+): [^<]*<span class="text-muted">\((\d+) (names?)\)<\/span><\/summary>/g)]
      .map(([, id, n, noun]) => ({ id, n: Number(n), noun }));
    const populated = EMERGING_DECISION_GROUPS.filter((g) => g.memberCount > 0);
    expect(labels.map((l) => l.id).sort()).toEqual(populated.map((g) => g.id).sort());
    for (const l of labels) {
      expect(l.noun, `${l.id} counts ${l.n}`).toBe(l.n === 1 ? 'name' : 'names');
    }
    // Both branches are on the page, so the case cannot pass on one alone.
    expect(labels.some((l) => l.n === 1)).toBe(true);
    expect(labels.some((l) => l.n > 1)).toBe(true);
  });

  // Defect caught: a name the curator has already published stays in the packet as
  // though it still waited for a decision.
  it('drops a held-out name from its decision group once its trick is published, and keeps one still held out', async () => {
    const group = EMERGING_DECISION_GROUPS.find((g) => g.memberCount > 0)!;
    const held = EXTERNAL_ADJUDICATIONS as Record<string, (typeof EXTERNAL_ADJUDICATIONS)[string]>;
    const sample = Object.values(held)[0]!;
    held['zz-published-name'] = { ...sample, name: 'Zz Published Name', blockerId: group.id };
    held['zz-waiting-name'] = { ...sample, name: 'Zz Waiting Name', blockerId: group.id };
    const db = new BetterSqlite3(dbPath);
    insertFreestyleTrick(db, { slug: 'zz-published-name', canonical_name: 'zz published name', adds: '3', review_status: 'curated', is_active: 1 });
    insertFreestyleTrick(db, { slug: 'zz-waiting-name', canonical_name: 'zz waiting name', adds: '3', review_status: 'pending', is_active: 0 });
    // The trick editor offers "(None)" as a category, so a name can wait without
    // one. The factory fills a missing category, so it is cleared here.
    db.prepare("UPDATE freestyle_tricks SET category = NULL WHERE slug = 'zz-waiting-name'").run();
    db.close();
    try {
      const res = await request(createApp()).get(PATH).set('Cookie', ADMIN_COOKIE);
      expect(res.status).toBe(200);
      expect(res.text).toContain('Zz Waiting Name');
      expect(res.text).not.toContain('Zz Published Name');
    } finally {
      delete held['zz-published-name'];
      delete held['zz-waiting-name'];
    }
  });

  it('links to the notation backlog, the next stage for a released ruling', async () => {
    // Without it the backlog is reachable only from the dashboard, and a curator
    // finishing a ruling here has no way on to authoring its movement.
    const res = await request(createApp()).get(PATH).set('Cookie', ADMIN_COOKIE);
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/admin/freestyle/notation-backlog"');
  });

  it('renders the full-dimension table with internal diagnostics', async () => {
    const res = await request(createApp()).get(PATH).set('Cookie', ADMIN_COOKIE);
    for (const col of ['Object', 'Evidence', 'Blocker', 'Owner', 'Publication', 'Section', 'Parser', 'Ledger']) {
      expect(res.text).toContain(`<th>${col}</th>`);
    }
  });

  it('points its filter form at its own admin URL', async () => {
    const res = await request(createApp()).get(PATH).set('Cookie', ADMIN_COOKIE);
    expect(res.text).toContain(`action="${PATH}"`);
  });

  it('filters the table by an exact dimension value', async () => {
    const res = await request(createApp())
      .get(`${PATH}?dimension=blockerId&value=D1`)
      .set('Cookie', ADMIN_COOKIE);
    expect(res.status).toBe(200);
    // The table narrows to the one held D1 row (the decision packet above the
    // table still lists every group's members, so assert via the shown count).
    expect(res.text).toContain('Pixie near Double Down');
    expect(res.text).toMatch(/>1 shown</);
  });
});

