/**
 * What typing into a club or event hashtag field leaves once the field's fixed
 * prefix is removed, written by hand from the rule: the field already shows
 * #club_ and the club's country, or #event_ and the first day's year, so a pasted copy of it is
 * dropped and nothing else is touched. The server (stripStandardPrefix) and
 * the browser script (hashtag-field.js) each run this one table, so the two
 * cannot drift apart.
 */
export interface PrefixCase {
  kind: 'club' | 'event';
  typed: string;
  rest: string;
  /** The club's country as its hashtag spells it, where the field shows one. */
  country?: string;
}

export const PREFIX_CASES: readonly PrefixCase[] = [
  { kind: 'event', typed: '#event_2026_beaver_open', rest: 'beaver_open' },
  { kind: 'event', typed: 'event_2024_jam', rest: 'jam' },
  { kind: 'event', typed: '#EVENT_2026_Jam', rest: 'Jam' },
  { kind: 'event', typed: '  #event_2026_padded  ', rest: 'padded' },
  // Only a four-digit year completes the prefix; anything else is the slug.
  { kind: 'event', typed: '#event_jam', rest: '#event_jam' },
  { kind: 'event', typed: 'beaver_open', rest: 'beaver_open' },
  { kind: 'club', typed: '#club_tokyo', rest: 'tokyo' },
  { kind: 'club', typed: 'club_tokyo', rest: 'tokyo' },
  { kind: 'club', typed: '#Club_Tokyo', rest: 'Tokyo' },
  // A name that merely starts with the letters "club" is not the prefix.
  { kind: 'club', typed: 'clubhouse', rest: 'clubhouse' },
  { kind: 'club', typed: 'tokyo', rest: 'tokyo' },
  { kind: 'club', typed: '#club_japan_tokyo', country: 'japan', rest: 'tokyo' },
  { kind: 'club', typed: '#club_tokyo', country: 'japan', rest: 'tokyo' },
  // Typed without #club_, the country may open the city's own name.
  { kind: 'club', typed: 'mexico_city', country: 'mexico', rest: 'mexico_city' },
];
