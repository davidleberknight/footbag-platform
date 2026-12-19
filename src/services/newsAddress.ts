/**
 * The public address of a news item or blog post: its date and its title, as in
 * `2026_12_19_swiss_jam`. Pure, with no database access, so the persona seed
 * addresses an item it seeds exactly as the news service does.
 *
 * An item's address is made once and kept, so a later change of title leaves
 * every shared link working. Two items of one title on one day are told apart by
 * a number, `_2` onwards: the date and title already say what each is.
 */
import { slugifyForTag } from './slugify';

/** The event's own name inside its hashtag: `beaver_open` of `#event_2026_beaver_open`. */
export function eventNameOfTag(tagNormalized: string): string {
  return tagNormalized.replace(/^#?event_\d{4}_/, '');
}

/** The first free address for an item of this date and name. */
export function newsAddress(
  publishedAt: string,
  name: string,
  isTaken: (address: string) => boolean,
): string {
  const base = `${publishedAt.slice(0, 10).replace(/-/g, '_')}_${slugifyForTag(name)}`;
  let address = base;
  for (let n = 2; isTaken(address); n += 1) address = `${base}_${n}`;
  return address;
}
