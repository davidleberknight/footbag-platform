/**
 * A link lifetime in hours as a reader sees it: "1 hour", "24 hours". The
 * email that carries a link and every page that states its lifetime use this
 * one phrasing, so they never disagree on how the same number reads.
 */
export function hourPhrase(n: number): string {
  return `${n} hour${n === 1 ? '' : 's'}`;
}
