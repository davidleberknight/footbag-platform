/**
 * A member's profile address as an administrator pastes it into a search box:
 * the whole address from the browser, the address without its scheme, or the
 * path alone, with any page beneath the profile, query or fragment left on.
 * The host is not compared, because the answer is only a search key.
 */
const PROFILE_ADDRESS = /^(?:(?:https?:\/\/)?[^/\s]+)?\/members\/([a-z0-9_-]+)(?:[/?#]\S*)?$/i;

/**
 * The profile slug in a pasted profile address, lowercase as slugs are stored,
 * or null when the text is anything else (a name, an email, an id, a bare slug).
 */
export function slugInProfileAddress(text: string): string | null {
  return PROFILE_ADDRESS.exec(text.trim())?.[1].toLowerCase() ?? null;
}
