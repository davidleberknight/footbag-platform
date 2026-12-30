/**
 * The one test of whether an event has met its results obligation, and the
 * deadline it is measured against. The organizers' badge, their dashboard item
 * and the results reminders all read it, so the three can never disagree about
 * what is still owed.
 *
 * Every event that has ended owes its results, on a best-efforts basis. An
 * unsanctioned event meets it with any committed results, with its
 * organizer's "Event Not Held", or by listing no divisions, because results that
 * cannot exist are not owed. A sanctioned event meets it only once every one
 * of its divisions has results or a granted exception, and it has at least one
 * of either, so a sanctioned event that lists no divisions never passes empty.
 *
 * Pure: no database, no clock. Callers read the counts and pass them in.
 */

/** Days an event has after its last day to upload its results. */
export const RESULTS_DEADLINE_DAYS = 20;

/** What the database says about an event's results, read by the caller. */
export interface EventResultsState {
  /** Any results row exists for the event. */
  hasResults: boolean;
  /** How many of the event's divisions have neither results nor a granted exception. */
  missingDivisionCount: number;
  /** How many of the event's divisions have no results and a granted exception. */
  excusedDivisionCount: number;
  /** An organizer has said the event did not take place. */
  notHeld: boolean;
}

/** Whether the event owes nothing more by way of results. */
export function resultsObligationMet(isSanctioned: boolean, state: EventResultsState): boolean {
  if (isSanctioned) {
    return state.missingDivisionCount === 0 && (state.hasResults || state.excusedDivisionCount > 0);
  }
  return state.hasResults || state.notHeld || state.missingDivisionCount + state.excusedDivisionCount === 0;
}

/** The calendar day `days` after an ISO date (YYYY-MM-DD), in UTC. */
export function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The last day of the results window for an event ending on `endDate`. */
export function resultsDeadline(endDate: string): string {
  return addDaysIso(endDate, RESULTS_DEADLINE_DAYS);
}
