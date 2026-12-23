/**
 * Upper-body stalls score their one ADD as an unusual surface, not a delay.
 *
 * The IFPA freestyle rules count a catch on the upper body as an
 * unusual-surface add and never as a delay add, because a delay needs the
 * legs or feet. A trick page's difficulty block therefore credits a head,
 * forehead, neck or shoulder stall to the unusual-surface bucket, while a
 * knee stall, a basic leg surface, keeps its stall credit.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cachedGet } from '../fixtures/cachedGet';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertTrickAsRebuilt } from '../fixtures/stagedFormula';

const { dbPath } = setTestEnv('3902');

let createApp: Awaited<ReturnType<typeof importApp>>;
const page = cachedGet(() => createApp());

const UPPER_BODY = [
  { slug: 'head_stall',     surface: 'HEAD' },
  { slug: 'forehead_stall', surface: 'FOREHEAD' },
  { slug: 'neck_stall',     surface: 'NECK' },
  { slug: 'shoulder_stall', surface: 'SHOULDER' },
];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  for (const { slug, surface } of UPPER_BODY) {
    insertTrickAsRebuilt(db, {
      slug, canonical_name: slug.replace('_', ' '), adds: '1',
      base_trick: slug, trick_family: slug, category: 'surface',
      notation: `${surface} STALL`, operational_notation: `SET > SAME ${surface} [UNS]`,
    });
  }
  insertTrickAsRebuilt(db, {
    slug: 'knee_stall', canonical_name: 'knee stall', adds: '1',
    base_trick: 'knee_stall', trick_family: 'knee_stall', category: 'surface',
    notation: 'KNEE STALL', operational_notation: 'SET > SAME KNEE [DEL]',
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

/** The difficulty block's derivation formula, or null when none renders. */
function addDerivation(html: string): string | null {
  const m = html.match(/<code class="trick-add-analysis-derivation">([\s\S]*?)<\/code>/);
  return m ? m[1]! : null;
}

describe('upper-body stall difficulty block', () => {
  // Defect caught: a reader of a neck or head stall's page is told its one ADD
  // is a stall, the delay the IFPA rules never award on the upper body.
  it('credits each upper-body stall to the unusual-surface bucket, never a stall', async () => {
    for (const { slug } of UPPER_BODY) {
      const res = await page(`/freestyle/tricks/${slug}`);
      expect(res.status, slug).toBe(200);
      const derivation = addDerivation(res.text);
      expect(derivation, slug).toContain('UNS(1)');
      expect(derivation, slug).not.toContain('stall(1)');
    }
  });

  // Defect caught: the correction overreaching to the knee, a basic leg
  // surface whose catch is a delay.
  it('keeps the stall credit on a knee stall', async () => {
    const res = await page('/freestyle/tricks/knee_stall');
    expect(res.status).toBe(200);
    expect(addDerivation(res.text)).toContain('stall(1)');
  });
});
