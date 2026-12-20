// The one rule for when two club records may be the same club. Creating a club,
// changing a club's details, confirming an old club at sign-up and the
// administrators' cleanup queue all ask it here, so no path can miss a duplicate
// another path would catch.
//
// Two strengths of match, both within one country:
//   certain   the same name once capitals, accents, punctuation and spacing are
//             ignored. Two listed clubs never share a name within one country.
//   possible  the same city, and the same state or province when both records name
//             one. Many real cities hold two clubs, so this asks and never refuses.
//
// A city written in another language does not match, which is why an administrator
// can also combine two clubs this rule does not pair.

import { createHash } from 'crypto';
import { clubs, legacyClubCandidates } from '../db/db';
import { extractPrimaryCity } from './clubTag';
import { ValidationError } from './serviceErrors';
import { hasUnconvertibleLetters, slugifyForTag } from './slugify';

export type DuplicateStrength = 'certain' | 'possible';

/** What the rule compares. */
export interface ClubIdentity {
  name: string;
  city: string | null;
  region: string | null;
  country: string | null;
}

/**
 * One record the rule matched: a listed club, or an old record a member could
 * still confirm, which has no page yet.
 */
export interface PossibleDuplicate {
  kind: 'club' | 'old_record';
  id: string;
  strength: DuplicateStrength;
  name: string;
  city: string;
  region: string | null;
  country: string;
  /** Null for an old record, which has no page. */
  clubHref: string | null;
}

/**
 * Text reduced to what makes it the same name. A word in a script the fold cannot
 * convert would vanish and leave two different names equal, so such text is
 * compared as written apart from its capitals.
 */
function comparisonKey(text: string | null): string {
  const value = (text ?? '').trim();
  if (value === '') return '';
  if (hasUnconvertibleLetters(value)) return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  return slugifyForTag(value).replace(/_/g, '');
}

/** How strongly two records in one country match, or null when they do not. */
export function duplicateStrength(a: ClubIdentity, b: ClubIdentity): DuplicateStrength | null {
  const name = comparisonKey(a.name);
  if (name !== '' && name === comparisonKey(b.name)) return 'certain';

  const city = comparisonKey(extractPrimaryCity(a.city ?? ''));
  if (city === '' || city !== comparisonKey(extractPrimaryCity(b.city ?? ''))) return null;
  const regionA = comparisonKey(a.region);
  const regionB = comparisonKey(b.region);
  return regionA !== '' && regionB !== '' && regionA !== regionB ? null : 'possible';
}

/**
 * Whether two descriptions read the same to the rule, so a change between them
 * (capitals, an accent, a comma) can create no duplicate and asks nothing.
 */
export function sameClubIdentity(a: ClubIdentity, b: ClubIdentity): boolean {
  return (['name', 'city', 'region', 'country'] as const)
    .every((field) => comparisonKey(a[field]) === comparisonKey(b[field]));
}

/**
 * Every record that may be the same club as the one described: certain matches
 * first, listed clubs before old records. Archived clubs and junk, archived or
 * already-listed old records are never returned.
 */
export function findPossibleDuplicates(
  wanted: ClubIdentity & { country: string; excludeClubId?: string; excludeRecordId?: string },
): PossibleDuplicate[] {
  const found: PossibleDuplicate[] = [];

  const liveClubs = clubs.listByCountryForDuplicateCheck.all(wanted.country) as Array<{
    club_id: string; name: string; city: string; region: string | null; country: string; club_key: string;
  }>;
  for (const club of liveClubs) {
    if (club.club_id === wanted.excludeClubId) continue;
    const strength = duplicateStrength(wanted, club);
    if (!strength) continue;
    found.push({
      kind: 'club', id: club.club_id, strength,
      name: club.name, city: club.city, region: club.region, country: club.country,
      clubHref: `/clubs/${encodeURIComponent(club.club_key)}`,
    });
  }

  const oldRecords = legacyClubCandidates.listDuplicateCheckCandidatesByCountry.all(wanted.country) as Array<{
    id: string; display_name: string; city: string | null; region: string | null; country: string;
  }>;
  for (const record of oldRecords) {
    if (record.id === wanted.excludeRecordId) continue;
    const strength = duplicateStrength(wanted, { ...record, name: record.display_name });
    if (!strength) continue;
    found.push({
      kind: 'old_record', id: record.id, strength,
      name: record.display_name, city: record.city ?? '', region: record.region, country: record.country,
      clubHref: null,
    });
  }

  const rank = (d: PossibleDuplicate): number =>
    (d.strength === 'certain' ? 0 : 2) + (d.kind === 'club' ? 0 : 1);
  return found.sort((a, b) =>
    rank(a) - rank(b) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
}

/** One side of a pair an administrator compares. */
export interface DuplicateSide extends ClubIdentity {
  kind: 'club' | 'old_record';
  id: string;
}

/** Two records that may be one club; the first is a listed club whenever either is. */
export interface DuplicatePair {
  sides: [DuplicateSide, DuplicateSide];
  strength: DuplicateStrength;
  /**
   * Names this pair as its two records read now, so a ruling on it stops
   * applying by itself once either one's name or city changes.
   */
  key: string;
}

/** The pair of these two records, in one fixed order whichever way round they are given. */
export function duplicatePair(a: DuplicateSide, b: DuplicateSide, strength: DuplicateStrength): DuplicatePair {
  const rank = (s: DuplicateSide): string => `${s.kind === 'club' ? 0 : 1}:${s.id}`;
  const sides: [DuplicateSide, DuplicateSide] = rank(a) < rank(b) ? [a, b] : [b, a];
  const reading = sides.map((s) => [comparisonKey(s.name), comparisonKey(s.city)]);
  const hash = createHash('sha256').update(JSON.stringify(reading)).digest('hex').slice(0, 16);
  return { sides, strength, key: `duplicate:${sides[1].id}:${hash}` };
}

/**
 * Every pair an administrator should look at: a listed club with anything the
 * rule matches it to, and two old records only when they share a name, because
 * two unconfirmed records in one city are no evidence of anything.
 */
export function listPossibleDuplicatePairs(): DuplicatePair[] {
  const pairs = new Map<string, DuplicatePair>();
  const add = (a: DuplicateSide, b: DuplicateSide, strength: DuplicateStrength): void => {
    const pair = duplicatePair(a, b, strength);
    pairs.set(`${pair.sides[0].id} ${pair.sides[1].id}`, pair);
  };

  const listed = clubs.listOpenForDuplicateCheck.all() as Array<{
    club_id: string; name: string; city: string; region: string | null; country: string;
  }>;
  for (const { club_id: id, ...club } of listed) {
    for (const match of findPossibleDuplicates({ ...club, excludeClubId: id })) {
      add({ kind: 'club', id, ...club }, match, match.strength);
    }
  }

  const byName = new Map<string, DuplicateSide[]>();
  const records = legacyClubCandidates.listOpenForDuplicateCheck.all() as Array<{
    id: string; display_name: string; city: string | null; region: string | null; country: string;
  }>;
  for (const { display_name: name, ...record } of records) {
    const side: DuplicateSide = { kind: 'old_record', name, ...record };
    const key = `${record.country.toLowerCase()} ${comparisonKey(name)}`;
    const same = byName.get(key) ?? [];
    for (const other of same) {
      if (duplicateStrength(side, other) === 'certain') add(side, other, 'certain');
    }
    byName.set(key, [...same, side]);
  }
  return [...pairs.values()];
}

/**
 * An old record that cannot become a club of its own, because a listed club holds
 * its name or nothing in its name tells the two hashtags apart. Most likely they
 * are one club, so this is settled by an administrator, never by a number.
 * `listed` is the club it collides with, when the rule can name one.
 */
export class IndistinctClubError extends ValidationError {
  constructor(message: string, public readonly listed: PossibleDuplicate | null) {
    super(message);
  }
}

/**
 * A change of a club's details that the rule stopped: refused when a listed club
 * already has the name, otherwise waiting for the editor to say theirs is a
 * different club. Carries the matches so the form can show them.
 */
export class PossibleDuplicateError extends ValidationError {
  constructor(
    message: string,
    public readonly matches: PossibleDuplicate[],
    public readonly refused: boolean,
  ) {
    super(message, { fieldErrors: refused ? { name: message } : { form: message } });
  }
}
