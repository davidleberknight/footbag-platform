/**
 * What an organizer is told about an event they just created. A sanctioned
 * event is a private draft; a free one is open at once, unless it has already
 * started, when online registration has closed, or its days have already
 * passed, when it is neither open nor upcoming.
 */
export type CreatedEventState = 'draft' | 'open' | 'under_way' | 'over';

export const CREATED_EVENT_MESSAGES: Record<CreatedEventState, string> = {
  draft: 'Event created as a draft. It is not public until its sanction is approved.',
  open: 'Event created. It is listed under Upcoming Events. Members can register once you add competitions on this page.',
  under_way: 'Event created. It has already started, so online registration is closed.',
  over: 'Event created. Its last day has passed, so it is not open for registration.',
};
