// Hashtag derivation for clubs promoted from legacy candidates.
//
// A club's hashtag is its permanent public address, so it names the country and
// the place, and a club sharing its place is told apart by its own name, never by
// a number. The club data pipeline derives launch clubs by the same rule, so a
// promoted club and its pre-populated neighbour read alike; one table of cases
// runs against both. Text folds by the platform's one rule (`slugifyForTag`).

import { createHash } from 'crypto';
import { countrySlug } from './countryUtils';
import { slugifyForTag } from './slugify';

/**
 * Deterministic club id for a promoted candidate. Must produce the same id
 * the data pipeline derives for the same legacy key, so a platform-promoted
 * club and a pipeline-pre-populated club for one candidate land on the
 * identical row, and concurrent promotions collide on the clubs primary key
 * instead of duplicating the club. Parity is pinned by a unit test.
 */
export function stableClubId(legacyClubKey: string): string {
  return 'club_' + createHash('sha1').update(legacyClubKey, 'utf8').digest('hex').slice(0, 24);
}

// Words that say "footbag club" in a club's name and so tell no two clubs apart.
const GENERIC_CLUB_WORDS = new Set([
  'footbag', 'club', 'hacky', 'sack', 'hackysack', 'fc',
  'the', 'a', 'of', 'de', 'du', 'la', 'le',
]);

// Multi-city values ("Calgary / Edmonton", "X and Y") keep only the first
// city; parentheticals are dropped. Empty input yields ''.
export function extractPrimaryCity(city: string): string {
  if (!city || !city.trim()) return '';
  const cleaned = city.replace(/\s*\([^)]*\)\s*/g, ' ');
  const parts = cleaned.trim().split(/\s*\/\s*|\s+-\s+|\s+&\s+|\s+and\s+/i);
  return parts.length ? parts[0].trim() : '';
}

/**
 * What a club's name says beyond its place and the words every club shares;
 * empty when the club is named only for its city or country.
 */
function distinctiveClubName(name: string, country: string, city: string): string {
  const place = new Set([
    ...slugifyForTag(extractPrimaryCity(city)).split('_'),
    ...slugifyForTag(country).split('_'),
    ...countrySlug(country).split('_'),
  ]);
  return slugifyForTag(name.replace(/\s*\([^)]*\)\s*/g, ' '))
    .split('_')
    .filter((word) => !GENERIC_CLUB_WORDS.has(word) && !place.has(word))
    .join('_');
}

/**
 * A club's `#club_{country}_{city}` hashtag, or null when no honest one is free.
 * The country slot holds the country's short token ("usa", "czech"), the same
 * token its clubs page address uses. A club whose city's plain hashtag is taken
 * adds what is distinctive in its name, then its state or province; with no
 * city, its name follows the country.
 */
export function deriveClubTag(
  name: string,
  country: string,
  city: string,
  region: string,
  isTaken: (tagNormalized: string) => boolean,
): string | null {
  const citySlug = slugifyForTag(extractPrimaryCity(city));
  const regionSlug = slugifyForTag(region);
  const own = distinctiveClubName(name, country, city);

  const bodies: string[] = [];
  if (citySlug) {
    bodies.push(citySlug);
    if (own) bodies.push(`${citySlug}_${own}`);
    if (regionSlug && regionSlug !== citySlug) {
      bodies.push(`${regionSlug}_${citySlug}`);
      if (own) bodies.push(`${regionSlug}_${citySlug}_${own}`);
    }
  } else {
    bodies.push(own || slugifyForTag(name));
  }
  for (const body of bodies) {
    const candidate = `#club_${countrySlug(country)}_${body}`;
    if (body && !isTaken(candidate)) return candidate;
  }
  return null;
}
