// The club hashtag rule: country, city, then the club's own name where it has one.
//
// A club's hashtag is its permanent public address, so it says which club it is
// whether or not another shares its city today, and never by a number. The create
// form suggests it and a promoted legacy candidate takes it. The club data
// pipeline derives launch clubs by the same rule, so a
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

// Words that say only what kind of body a club is, so they are not a name of its
// own; the last three are the German and Finnish marks of a registered society.
const GENERIC_CLUB_WORDS = new Set([
  'footbag', 'club', 'hacky', 'sack', 'hackysack', 'fc',
  'association', 'alliance', 'team',
  'the', 'a', 'of', 'de', 'du', 'la', 'le',
  'e', 'v', 'ry',
]);

/** The same words for the create form's script, which suggests by this rule. */
export const CLUB_FILLER_WORDS = [...GENERIC_CLUB_WORDS].join(' ');

const MAX_TAG_LENGTH = 100;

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
 * empty when the club is named only for its city or country, or when no letter
 * is left, because a bare number says nothing about the club.
 */
function distinctiveClubName(name: string, country: string, city: string): string {
  const place = new Set([
    ...slugifyForTag(extractPrimaryCity(city)).split('_'),
    ...slugifyForTag(country).split('_'),
    ...countrySlug(country).split('_'),
  ]);
  const own = slugifyForTag(name.replace(/\s*\([^)]*\)\s*/g, ' '))
    .split('_')
    .filter((word) => !GENERIC_CLUB_WORDS.has(word) && !place.has(word))
    .join('_');
  return /[a-z]/.test(own) ? own : '';
}

// Whole words are dropped from the end until the hashtag fits its length limit.
function fitted(prefix: string, body: string): string {
  let kept = body;
  while (prefix.length + kept.length > MAX_TAG_LENGTH && kept.includes('_')) {
    kept = kept.slice(0, kept.lastIndexOf('_'));
  }
  return kept;
}

/**
 * What follows the country in a club's hashtag by default: its city, then its own
 * name where it has one. With no city, its name alone.
 */
export function defaultClubSlug(name: string, country: string, city: string): string {
  const citySlug = slugifyForTag(extractPrimaryCity(city));
  const own = distinctiveClubName(name, country, city);
  const body = citySlug ? [citySlug, own].filter(Boolean).join('_') : own || slugifyForTag(name);
  return fitted(`#club_${countrySlug(country)}_`, body);
}

/**
 * A club's `#club_{country}_{city}_{own name}` hashtag, or null when no honest one
 * is free. The country slot holds the country's short token ("usa", "czech"), the
 * same token its clubs page address uses. Where that hashtag is taken, the state or
 * province goes before the city, which tells two cities of one name apart.
 */
export function deriveClubTag(
  name: string,
  country: string,
  city: string,
  region: string,
  isTaken: (tagNormalized: string) => boolean,
): string | null {
  const prefix = `#club_${countrySlug(country)}_`;
  const citySlug = slugifyForTag(extractPrimaryCity(city));
  const regionSlug = slugifyForTag(region);
  const body = defaultClubSlug(name, country, city);

  const bodies = [body];
  if (citySlug && regionSlug && regionSlug !== citySlug) {
    bodies.push(fitted(prefix, `${regionSlug}_${body}`));
  }
  for (const candidate of bodies) {
    if (candidate && !isTaken(prefix + candidate)) return prefix + candidate;
  }
  return null;
}
