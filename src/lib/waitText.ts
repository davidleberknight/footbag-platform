/**
 * The wait a rate limit sets, in whole minutes rounded up, so nobody is told to
 * come back too soon. A limit that names no wait is told as one minute.
 */
export function waitInMinutes(seconds = 60): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}
