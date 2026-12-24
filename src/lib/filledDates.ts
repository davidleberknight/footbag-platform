/**
 * The default dates of a log an administrator browses. A browse with no dates
 * chosen covers a recent window, filled into the form so the reader sees it; a
 * lookup (one person, one entity, one recipient) keeps its whole span unless
 * the reader narrows it.
 *
 * The filled-in dates come back with whatever the reader does next, so the page
 * also sends which dates it filled in, and a date still equal to its mark was
 * not chosen: a lookup drops it and a browse is given the window afresh.
 * Comparing with the mark rather than with today's window still holds when the
 * page was opened before midnight. A date the reader changed is always kept.
 */
export interface FilledDates {
  fromDate?: string | null;
  toDate?: string | null;
  filledFrom?: string | null;
  filledTo?: string | null;
}

export function withFilledDates<Q extends FilledDates>(
  q: Q,
  isLookup: boolean,
  window: { from: string; to: string },
): Q {
  const unchosenFrom = q.fromDate && q.fromDate === q.filledFrom ? q.fromDate : undefined;
  const unchosenTo = q.toDate && q.toDate === q.filledTo ? q.toDate : undefined;
  const chosenFrom = unchosenFrom ? undefined : q.fromDate || undefined;
  const chosenTo = unchosenTo ? undefined : q.toDate || undefined;
  if (isLookup) {
    return { ...q, fromDate: chosenFrom, toDate: chosenTo, filledFrom: undefined, filledTo: undefined };
  }
  const halfCleared = (unchosenFrom && !q.toDate) || (unchosenTo && !q.fromDate);
  if (chosenFrom || chosenTo || halfCleared) {
    return { ...q, filledFrom: unchosenFrom, filledTo: unchosenTo };
  }
  return { ...q, fromDate: window.from, toDate: window.to, filledFrom: window.from, filledTo: window.to };
}

/** The marks as a link or a form carries them, beside the dates themselves. */
export function setFilledParams(p: URLSearchParams, q: FilledDates): void {
  if (q.filledFrom) p.set('filled_from', q.filledFrom);
  if (q.filledTo) p.set('filled_to', q.filledTo);
}
