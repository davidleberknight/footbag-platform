/**
 * Where a person's name leads: the one place the rule is applied.
 *
 * A name leads to the person's profile when the viewer can open it, otherwise
 * to their history page when the viewer can open that, otherwise nowhere, and it
 * renders as plain text. A member can open any member's profile and any
 * historical record's page; not every record's page is public, and the rest
 * would send anyone else to log in. Everyone else, a registrant
 * still onboarding included, can open only the profile of a Hall of Fame or Big
 * Add Posse honoree, which stays published after the honoree deletes their
 * account.
 *
 * The viewer is a required argument, so no page can name a person without
 * saying who is reading. The SQL layer resolves the slug of the member whose
 * profile stands, through their account or their claimed historical record, and
 * says beside it whether they are an honoree, and beside a record's id whether
 * its page is public; this module does no lookup.
 */

/** Who is reading. A registrant still onboarding is not a member. */
export interface PersonLinkViewer {
  isMember: boolean;
}

/** The person named, as the SQL layer resolved them. */
export interface PersonLinkTarget {
  /** The slug of the member whose profile stands, or null when there is none. */
  memberSlug: string | null;
  /** 1 or true when that member is in the Hall of Fame or the Big Add Posse. */
  memberIsHonoree: number | boolean | null;
  /** The historical record's id, or null when the person has none. */
  personId: string | null;
  /** 1 or true when that record's page is public, and null when there is no record. */
  personHasPublicPage: number | boolean | null;
}

export function personHref(viewer: PersonLinkViewer, person: PersonLinkTarget): string | null {
  if (person.memberSlug && (viewer.isMember || person.memberIsHonoree)) {
    return `/members/${person.memberSlug}`;
  }
  return viewer.isMember || person.personHasPublicPage ? historyHref(person.personId) : null;
}

/** A historical record's own page, for a caller that holds the record alone. */
export function historyHref(personId: string | null): string | null {
  return personId ? `/history/${personId}` : null;
}
