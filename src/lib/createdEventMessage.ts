/**
 * What an organizer is told about an event they just created. A sanctioned
 * event is a private draft; a free one is open at once, unless its days have
 * already passed, when it is neither open nor upcoming.
 */
export type CreatedEventState = 'draft' | 'open' | 'over';

export const CREATED_EVENT_MESSAGES: Record<CreatedEventState, string> = {
  draft: 'Event created as a draft. It is not public until its sanction is approved.',
  open: 'Event created. It is open for registration and listed under Upcoming Events.',
  over: 'Event created. Its last day has passed, so it is not open for registration.',
};
