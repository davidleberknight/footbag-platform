/**
 * When an organizer's results reminder is due. The seeded event ends on the
 * first of June, so its 20-day deadline is the twenty-first. With a five-day
 * window the first reminder is due from the sixteenth through the
 * twenty-first; a sanctioned event's second is due from the twenty-second; an
 * unsanctioned event has no second.
 */
import { describe, it, expect } from 'vitest';
import { resultsReminderDue } from '../../src/services/eventResultsReminderService';

const END = '2026-06-01';

describe('resultsReminderDue', () => {
  it('is due from the configured days before the deadline through the deadline, and overdue from the day after it', () => {
    // A day off at either edge sends a reminder that says the wrong thing, or none.
    expect(resultsReminderDue(END, '2026-06-15', 5, true)).toBeNull();
    expect(resultsReminderDue(END, '2026-06-16', 5, true)).toBe('due');
    expect(resultsReminderDue(END, '2026-06-21', 5, true)).toBe('due');
    expect(resultsReminderDue(END, '2026-06-22', 5, true)).toBe('overdue');
    expect(resultsReminderDue(END, '2026-09-30', 5, true)).toBe('overdue');
  });

  it('asks an unsanctioned event once, in the same window, and never after the deadline', () => {
    // An unsanctioned organizer gets no overdue mail.
    expect(resultsReminderDue(END, '2026-06-15', 5, false)).toBeNull();
    expect(resultsReminderDue(END, '2026-06-16', 5, false)).toBe('due');
    expect(resultsReminderDue(END, '2026-06-21', 5, false)).toBe('due');
    expect(resultsReminderDue(END, '2026-06-22', 5, false)).toBeNull();
  });

  it('opens nothing for a window outside one to nineteen days', () => {
    // A misconfigured window must not mail organizers before the event has ended.
    expect(resultsReminderDue(END, '2026-06-02', 19, true)).toBe('due');
    expect(resultsReminderDue(END, '2026-06-02', 20, true)).toBeNull();
    expect(resultsReminderDue(END, '2026-06-21', 0, true)).toBeNull();
    expect(resultsReminderDue(END, '2026-06-22', 0, true)).toBe('overdue');
  });

  it('counts the deadline across a month and year end', () => {
    expect(resultsReminderDue('2026-12-20', '2027-01-04', 5, true)).toBe('due');
    expect(resultsReminderDue('2026-12-20', '2027-01-03', 5, true)).toBeNull();
  });
});
