/**
 * What typing a profile URL, a club hashtag or an event hashtag gives, written
 * by hand from the rule: the value folded by the one rule, or the refusal in the
 * words the person reads. The server (checkTypedSlug) and the browser script
 * that checks the field as it is entered (hashtag-field.js) each run this one
 * table, so the line under the field can never show a value the server would
 * store differently, or pass one it would refuse.
 *
 * The length cases sit at the real limits: a profile URL is 2 to 70 characters;
 * a club hashtag is at least 2 after #club_ and at most 100 with it (94 after);
 * an event hashtag is at most 100 with #event_ and its four-digit year (88 after).
 */
export interface TypedSlugCase {
  kind: 'profile' | 'club' | 'event';
  typed: string;
  slug?: string;
  message?: string;
  /** The club's country as its hashtag spells it, counted toward the length. */
  country?: string;
}

const UNCONVERTIBLE_HASHTAG = 'The hashtag needs letters a to z or digits, and these letters have no a to z form.';

export const TYPED_SLUG_CASES: readonly TypedSlugCase[] = [
  { kind: 'profile', typed: 'Zoë Müller', slug: 'zoe_muller' },
  { kind: 'profile', typed: "O'Brien-Smith", slug: 'obrien_smith' },
  { kind: 'profile', typed: 'ab', slug: 'ab' },
  { kind: 'profile', typed: 'a', message: 'Profile URL must be at least 2 characters.' },
  { kind: 'profile', typed: '!!', message: 'Profile URL must be at least 2 characters.' },
  { kind: 'profile', typed: 'a'.repeat(70), slug: 'a'.repeat(70) },
  { kind: 'profile', typed: 'a'.repeat(71), message: 'Profile URL must be 70 characters or fewer.' },
  { kind: 'profile', typed: '東京', message: 'Your profile URL needs letters a to z or digits, and these letters have no a to z form.' },

  { kind: 'club', typed: 'Tōkyō Kickers', slug: 'tokyo_kickers' },
  { kind: 'club', typed: 'ab', slug: 'ab' },
  { kind: 'club', typed: 'a', message: 'The hashtag needs at least 2 characters after #club_.' },
  { kind: 'club', typed: 'a'.repeat(94), slug: 'a'.repeat(94) },
  { kind: 'club', typed: 'a'.repeat(95), message: 'The hashtag is too long. Including #club_, it must be 100 characters or fewer.' },
  { kind: 'club', typed: 'a'.repeat(90), country: 'usa', slug: 'a'.repeat(90) },
  { kind: 'club', typed: 'a'.repeat(91), country: 'usa', message: 'The hashtag is too long. Including #club_, it must be 100 characters or fewer.' },
  { kind: 'club', typed: 'Москва', message: UNCONVERTIBLE_HASHTAG },

  { kind: 'event', typed: 'Doo Jam!', slug: 'doo_jam' },
  { kind: 'event', typed: 'doo', slug: 'doo' },
  { kind: 'event', typed: '!!!', message: 'The hashtag needs at least one letter or digit after the year.' },
  { kind: 'event', typed: 'a'.repeat(88), slug: 'a'.repeat(88) },
  { kind: 'event', typed: 'a'.repeat(89), message: 'The hashtag is too long. Including #event_ and the year, it must be 100 characters or fewer.' },
  { kind: 'event', typed: '北京 open', message: UNCONVERTIBLE_HASHTAG },
];
