/**
 * What an event owes once it ends: every event its results, a sanctioned one
 * also its after-event summary, both within twenty days of its last day. An
 * unsanctioned event's results are done with any upload, with its organizer's
 * "Event Not Held", or when it lists no competitions; a sanctioned event's only once every division has results.
 * A sanctioned event past the deadline with results still owed shows the
 * "sanctioning requirements not met" badge; a summary still unsent keeps it
 * owed without the badge.
 */
import { describe, it, expect } from 'vitest';
import { eventObligations } from '../../src/services/eventService';
import { resultsObligationMet } from '../../src/services/eventResultsObligation';

const SANCTIONED = { end_date: '2026-06-01', sanction_status: 'approved' };
const FREE = { end_date: '2026-06-01', sanction_status: 'none' };
const NONE = { hasResults: false, missingDivisionCount: 2, notHeld: false, excusedDivisionCount: 0 };
const COMPLETE = { hasResults: true, missingDivisionCount: 0, notHeld: false, excusedDivisionCount: 0 };
const PARTIAL = { hasResults: true, missingDivisionCount: 1, notHeld: false, excusedDivisionCount: 0 };
const NOT_HELD = { hasResults: false, missingDivisionCount: 2, notHeld: true, excusedDivisionCount: 0 };

describe('eventObligations', () => {
  it('owes nothing on the event\'s last day, before it has ended', () => {
    // An organizer must not be told results are owed while the event is still running.
    expect(eventObligations(SANCTIONED, NONE, false, '2026-06-01')).toMatchObject({ ended: false, resultsOwed: false, summaryOwed: false });
  });

  it('owes results and the summary of a sanctioned event the day after it ends', () => {
    expect(eventObligations(SANCTIONED, NONE, false, '2026-06-02')).toMatchObject({
      ended: true, resultsOwed: true, summaryOwed: true, deadline: '2026-06-21', overdue: false, showBadge: false,
    });
  });

  it('shows the badge from the twenty-first day after the last day, not on the twentieth', () => {
    // The rule gives twenty days; a badge a day early would brand an organizer who met it.
    expect(eventObligations(SANCTIONED, NONE, false, '2026-06-21').showBadge).toBe(false);
    expect(eventObligations(SANCTIONED, NONE, false, '2026-06-22').showBadge).toBe(true);
  });

  it('keeps a sanctioned event owed, with the badge, while one division still has no results', () => {
    // One division published while another is owed would otherwise pass as complete.
    expect(eventObligations(SANCTIONED, PARTIAL, true, '2026-07-30')).toMatchObject({ resultsOwed: true, showBadge: true });
  });

  it('clears the badge once every division has results, while an unsent summary stays owed', () => {
    expect(eventObligations(SANCTIONED, COMPLETE, false, '2026-07-30')).toMatchObject({ resultsOwed: false, summaryOwed: true, showBadge: false });
  });

  it('never owes an unsanctioned event a summary or shows it the badge', () => {
    expect(eventObligations(FREE, NONE, false, '2026-07-30')).toMatchObject({ resultsOwed: true, summaryOwed: false, showBadge: false });
  });

  it('clears an unsanctioned event with any results, or with Event Not Held', () => {
    // An unsanctioned organizer who uploaded one division, or said the event did not
    // happen, must not be chased for more.
    expect(eventObligations(FREE, PARTIAL, false, '2026-07-30').resultsOwed).toBe(false);
    expect(eventObligations(FREE, NOT_HELD, false, '2026-07-30').resultsOwed).toBe(false);
  });

  it('counts the deadline across a month end', () => {
    expect(eventObligations({ end_date: '2026-12-20', sanction_status: 'approved' }, NONE, false, '2027-01-10').deadline).toBe('2027-01-09');
  });
});

describe('resultsObligationMet', () => {
  it('never lets Event Not Held excuse a sanctioned event', () => {
    // A sanctioned event owes every division; a statement that it did not run is not results.
    expect(resultsObligationMet(true, NOT_HELD)).toBe(false);
    expect(resultsObligationMet(false, NOT_HELD)).toBe(true);
  });

  it('does not count a sanctioned event with no divisions and no results as complete', () => {
    // An event with nothing uploaded must not pass because it lists no divisions.
    expect(resultsObligationMet(true, { hasResults: false, missingDivisionCount: 0, notHeld: false, excusedDivisionCount: 0 })).toBe(false);
    expect(resultsObligationMet(true, COMPLETE)).toBe(true);
  });

  it('counts an unsanctioned event that lists no competitions as owing nothing', () => {
    // Defect caught: the organizer of a jam with no competitions is chased for
    // results that cannot exist.
    const nothingListed = { hasResults: false, missingDivisionCount: 0, notHeld: false, excusedDivisionCount: 0 };
    expect(resultsObligationMet(false, nothingListed)).toBe(true);
    expect(resultsObligationMet(false, { ...nothingListed, missingDivisionCount: 1 })).toBe(false);
  });

  it('counts a sanctioned event complete when every division is excused, though none has results', () => {
    // An organizer whose only division was granted an exception would otherwise keep
    // the badge and the dashboard item with nothing left that they could do.
    expect(resultsObligationMet(true, { hasResults: false, missingDivisionCount: 0, notHeld: false, excusedDivisionCount: 1 })).toBe(true);
    expect(resultsObligationMet(true, { hasResults: false, missingDivisionCount: 1, notHeld: false, excusedDivisionCount: 1 })).toBe(false);
  });
});
