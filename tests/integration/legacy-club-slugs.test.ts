import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { deriveClubTag } from '../../src/services/clubTag';

// The derivation's own cases live in tests/fixtures/clubHashtagCases.json; here it
// runs over a batch, as a load does, and every result is held to the format.
function derive(name: string, country: string, city: string, seen: Set<string>): string {
  const tag = deriveClubTag(name, country, city, '', (t) => seen.has(t));
  if (tag === null) throw new Error(`no hashtag for ${name}`);
  return tag;
}

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DUPLICATE_OVERRIDES = path.join(
  REPO_ROOT, 'legacy_data', 'overrides', 'club_duplicates.csv',
);

// The curator's duplicate adjudication is read here rather than restated. A
// second copy of it is exactly how a pair declared once fails to reach a loader:
// the retired Caracas club stayed publicly listed because a loader carried its
// own hardcoded list that never gained that pair.
function loadDuplicatePairs(): Array<{ keep: string; drop: string }> {
  const [, ...lines] = fs.readFileSync(DUPLICATE_OVERRIDES, 'utf8').split('\n');
  const pairs: Array<{ keep: string; drop: string }> = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    // The two keys are the leading fields and never contain a comma, so the
    // quoted reason that follows them needs no CSV parser here.
    const [keep, drop] = line.split(',');
    if (keep?.trim() && drop?.trim()) pairs.push({ keep: keep.trim(), drop: drop.trim() });
  }
  return pairs;
}

const DUPLICATE_PAIRS = loadDuplicatePairs();
const DROPPED_KEYS = new Set(DUPLICATE_PAIRS.map((p) => p.drop));

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_]*[a-z0-9]$/;

describe('slug format validation', () => {
  it('all generated slugs satisfy the format contract', () => {
    const testCases: Array<{ name: string; country: string; city: string }> = [
      { name: 'Denver Footbag', country: 'USA', city: 'Denver' },
      { name: 'Helsinki Hacky Sack Club', country: 'Finland', city: 'Helsinki' },
      { name: 'Łódź Freestyle', country: 'Poland', city: 'Łódź' },
      { name: 'München Footbag', country: 'Germany', city: 'München' },
      { name: 'São Paulo FC', country: 'Brazil', city: 'São Paulo' },
      { name: 'Bow No Bones', country: 'UK', city: '' },
      { name: 'Footbag Empire', country: 'Russia', city: 'Russia' },
      { name: 'Rain City Shred', country: 'USA', city: 'Seattle/Olympia' },
      { name: 'TSB The Shred Brothers', country: 'Bulgaria', city: 'Sofia - Pernik - Varna' },
    ];

    const seen = new Set<string>();
    const violations: string[] = [];

    for (const tc of testCases) {
      const tag = derive(tc.name, tc.country, tc.city, seen);
      seen.add(tag);
      const slug = tag.slice('#club_'.length);

      if (!tag.startsWith('#club_')) {
        violations.push(`${tc.name}: missing #club_ prefix: ${tag}`);
      }
      if (!SLUG_PATTERN.test(slug)) {
        violations.push(`${tc.name}: slug '${slug}' fails pattern check`);
      }
      if (/__/.test(slug)) {
        violations.push(`${tc.name}: slug '${slug}' has consecutive underscores`);
      }
      if (tag.length > 100) {
        violations.push(`${tc.name}: tag '${tag}' exceeds 100 chars (${tag.length})`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('slugs are unique across the batch', () => {
    const testCases = [
      { name: 'Rose City Club', country: 'USA', city: 'Portland' },
      { name: 'Club B', country: 'USA', city: 'Portland' },
      { name: 'Club C', country: 'USA', city: 'Portland' },
      { name: 'Club D', country: 'USA', city: 'Denver' },
      { name: 'Club E', country: 'Canada', city: 'Portland' },
    ];

    const seen = new Set<string>();
    const tags: string[] = [];
    for (const tc of testCases) {
      const tag = derive(tc.name, tc.country, tc.city, seen);
      seen.add(tag);
      tags.push(tag);
    }

    const unique = new Set(tags);
    expect(unique.size).toBe(tags.length);
  });
});

describe('curator duplicate adjudication', () => {
  it('the override file declares at least one pair, so the readers have something to honour', () => {
    expect(DUPLICATE_PAIRS.length).toBeGreaterThan(0);
  });

  it('every retired key is retired exactly once', () => {
    expect(DROPPED_KEYS.size).toBe(DUPLICATE_PAIRS.length);
  });

  it('no retired key is also a kept key, so no merge chains or cycles exist', () => {
    const keptKeys = new Set(DUPLICATE_PAIRS.map((p) => p.keep));
    for (const dropped of DROPPED_KEYS) {
      expect(keptKeys).not.toContain(dropped);
    }
  });

  it('a retired key never yields a club tag, so the kept row keeps its own', () => {
    const seen = new Set<string>();
    const clubs = [
      { key: '1042652245', name: 'Les Pieds a Gilles', country: 'Switzerland', city: 'Lausanne' },
      { key: '1488489195', name: 'Les Pieds a Gilles', country: 'Switzerland', city: 'Lausanne' },
      { key: '944090321', name: '1. Rien N\'est Hacky', country: 'France', city: 'Paris' },
      { key: 'zion-fr', name: 'RNH Footbag', country: 'France', city: 'Paris' },
    ];

    const generatedTags: string[] = [];
    for (const club of clubs) {
      if (DROPPED_KEYS.has(club.key)) continue;
      const tag = derive(club.name, club.country, club.city, seen);
      seen.add(tag);
      generatedTags.push(tag);
    }

    expect(generatedTags).toEqual(['#club_switzerland_lausanne_les_pieds_gilles', '#club_france_paris_1_rien_nest']);
  });
});
