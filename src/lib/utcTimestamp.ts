/** A stored ISO-8601 UTC timestamp as a reader sees it: `2026-08-20 15:21:21 UTC`. */
export function formatUtcTimestamp(iso: string): string {
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}
