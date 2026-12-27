/**
 * A trick's records are aggregated across every spelling that canonicalizes to it:
 * its canonical name and all of its alias names. Records filed under two different
 * alias spellings of one trick (Alpine PLO and Weaving Magellan both resolve to
 * Puck) both list and both count; records are deduplicated only by durable record
 * id, so two distinct rows are never collapsed just because they share a canonical
 * trick, and superseded rows still participate in progression.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

import {
  setTestEnv,
  createTestDb,
  cleanupTestDb,
  importApp,
} from '../fixtures/testDb';
import {
  insertFreestyleTrick,
  insertFreestyleTrickAlias,
  insertFreestyleRecord,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3770');

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // Puck: two current records, each filed under a different alias spelling.
  insertFreestyleTrick(db, {
    slug: 'puck', canonical_name: 'puck', adds: '4', base_trick: 'legover',
    trick_family: 'legover', category: 'compound', review_status: 'expert_reviewed', is_active: 1,
    operational_notation: 'TOE > SAME IN [DEX] >> DUCK [BOD] >> OP OUT [DEX] > SAME TOE [DEL]',
  });
  insertFreestyleTrickAlias(db, 'alpine_plo', 'puck', 'Alpine PLO');
  insertFreestyleTrickAlias(db, 'weaving_magellan', 'puck', 'Weaving Magellan');
  insertFreestyleRecord(db, {
    trick_name: 'Alpine PLO', display_name: 'Krzysztof Sobotka', value_numeric: 24,
    confidence: 'probable', person_id: null,
  });
  insertFreestyleRecord(db, {
    trick_name: 'Weaving Magellan', display_name: 'Derek Littlefield', value_numeric: 17,
    confidence: 'probable', person_id: null,
  });

  // A second trick with a canonical-spelled record, an alias-spelled record, and a
  // superseded record, to prove canonical+alias aggregation, progression, and no
  // id-collapse.
  insertFreestyleTrick(db, {
    slug: 'aggtrick', canonical_name: 'aggtrick', adds: '3', base_trick: 'legover',
    trick_family: 'legover', category: 'compound', review_status: 'expert_reviewed', is_active: 1,
    operational_notation: 'SET > OP OUT [DEX] > SAME TOE [DEL]',
  });
  insertFreestyleTrickAlias(db, 'aggalias', 'aggtrick', 'aggalias');
  const canonicalId = insertFreestyleRecord(db, {
    trick_name: 'aggtrick', display_name: 'Canon Holder', value_numeric: 30,
    confidence: 'probable', person_id: null,
  });
  insertFreestyleRecord(db, {
    trick_name: 'aggalias', display_name: 'Alias Holder', value_numeric: 12,
    confidence: 'probable', person_id: null,
  });
  insertFreestyleRecord(db, {
    trick_name: 'aggtrick', display_name: 'Old Holder', value_numeric: 21,
    confidence: 'probable', person_id: null, superseded_by: canonicalId,
  });

  // Two records, one of them beaten, both under the trick's one name.
  insertFreestyleTrick(db, {
    slug: 'singlename', canonical_name: 'singlename', adds: '3', base_trick: 'legover', trick_family: 'legover',
    category: 'compound', review_status: 'expert_reviewed', is_active: 1,
  });
  const singleId = insertFreestyleRecord(db, { trick_name: 'Singlename', display_name: 'Single Holder', value_numeric: 9 });
  insertFreestyleRecord(db, {
    trick_name: 'singlename ', display_name: 'Single Beaten', value_numeric: 8, superseded_by: singleId,
  });

  // The only current record and the one it beat were set under different names.
  insertFreestyleTrick(db, {
    slug: 'renamed', canonical_name: 'renamed', adds: '3', base_trick: 'legover', trick_family: 'legover',
    category: 'compound', review_status: 'expert_reviewed', is_active: 1,
  });
  insertFreestyleTrickAlias(db, 'earliername', 'renamed', 'earliername');
  const renamedId = insertFreestyleRecord(db, { trick_name: 'renamed', display_name: 'Renamed Holder', value_numeric: 9 });
  insertFreestyleRecord(db, {
    trick_name: 'earliername', display_name: 'Renamed Beaten', value_numeric: 8, superseded_by: renamedId,
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('GET /freestyle/tricks/:slug — records aggregate across canonical aliases', () => {
  it('Puck lists both alias-spelled records with their own names, values, and holders', async () => {
    const res = await request(await createApp()).get('/freestyle/tricks/puck');
    expect(res.status).toBe(200);
    // Both records display: names, holders, and their distinct values.
    expect(res.text).toContain('Alpine PLO');
    expect(res.text).toContain('Weaving Magellan');
    expect(res.text).toContain('Krzysztof Sobotka');
    expect(res.text).toContain('Derek Littlefield');
    expect(res.text).toContain('24');
    expect(res.text).toContain('17');
  });

  // Defect caught: two records of one holder list side by side with nothing saying
  // which name each was set under, or a trick whose records all carry one name grows a
  // column repeating it.
  it('names each record, unlinked, only when the records carry more than one name', async () => {
    const table = async (slug: string) => {
      const { text } = await request(await createApp()).get(`/freestyle/tricks/${slug}`);
      const html = text.match(/<section id="passback-records"[\s\S]*?<\/section>/)![0];
      const names = [...html.matchAll(/<td class="col-trick">\s*([\s\S]*?)\s*<\/td>/g)]
        .map(m => m[1].match(/<span class="trick-name">([^<]*)<\/span>/)?.[1]);
      return { html, names, headed: html.includes('<th class="col-trick">') };
    };
    const puck = await table('puck');
    expect(puck.headed).toBe(true);
    expect(puck.names).toEqual(['Alpine PLO', 'Weaving Magellan']);
    expect(puck.html).not.toContain('href="/freestyle/tricks/');
    // A beaten record's name counts too, and one name written twice is one name.
    expect((await table('aggtrick')).names).toEqual(['aggtrick', 'aggalias', 'aggtrick']);
    expect((await table('renamed')).names).toEqual(['renamed', 'earliername']);
    const single = await table('singlename');
    expect(single.headed).toBe(false);
    expect(single.names).toEqual([]);
    expect(single.html).toContain('Single Beaten');
  });

  // Defect caught: a record filed under a folk or variant name retitles the
  // canonical trick in the page's meta description (search snippets read
  // "records for Alpine PLO" on the Puck page).
  it('the meta description names the canonical trick, never a record\'s alias spelling', async () => {
    const res = await request(await createApp()).get('/freestyle/tricks/puck');
    expect(res.status).toBe(200);
    const meta = res.text.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? '';
    expect(meta).toMatch(/\bPuck\b/);
    expect(meta).not.toMatch(/Alpine PLO|Weaving Magellan/);
  });

  it('aggregates canonical and alias spellings, keeps superseded rows in progression, and never collapses distinct records', async () => {
    const res = await request(await createApp()).get('/freestyle/tricks/aggtrick');
    expect(res.status).toBe(200);
    // Canonical-spelled and alias-spelled current records both aggregate (two
    // distinct rows, not collapsed to one because they share a canonical trick).
    expect(res.text).toContain('Canon Holder');
    expect(res.text).toContain('Alias Holder');
    // The superseded record still participates in progression.
    expect(res.text).toContain('Old Holder');
  });
});
