/**
 * How an event is listed: one dated item for an upcoming or a completed event,
 * and the status badge every event surface shows.
 *
 * The contract: an open event reads as closed once its cutoff day has ended,
 * while its organizers have paused registration, or while it offers no
 * registration type a member could take, because the form refuses a
 * registration then; the cutoff day itself still reads as open. An upcoming
 * item carries that badge; a completed item carries none and names its
 * hashtag. The date is one range, the location the site's one location form,
 * and a gallery is a link only when there is one.
 */
import { describe, it, expect } from 'vitest';
import { eventStatusBadge, toEventDatedItem, type EventListingRow } from '../../src/services/eventListing';

const open: EventListingRow = {
  title: 'Mountain Open',
  description: 'Two days of net and freestyle.',
  start_date: '2031-05-20',
  end_date: '2031-05-21',
  city: 'Boulder',
  region: 'CO',
  country: 'United States',
  host_club: 'Boulder Footbag Club',
  status: 'reg_open',
  registration_status: 'open',
  registration_deadline: '2031-05-10',
  time_zone: null,
  tag_normalized: '#event_2031_mountain_open',
  tag_display: '#event_2031_mountain_open',
  is_attendee_registration_open: 0,
  competitor_fee_cents: null,
  attendee_fee_cents: null,
  payment_enabled: 0,
  has_enterable_division: 1,
  not_held: 0,
};

const before = '2031-05-01T00:00:00.000Z';

describe('the registration status badge', () => {
  // Defect caught: a card or event page says registration is open over a page
  // that offers no way to register, because the event's only type carries a
  // fee it cannot take, or a competitor has no division to enter.
  it('reads closed when no registration type a member could take is on offer', () => {
    const feeWithoutPayment = { ...open, competitor_fee_cents: 2500 };
    expect(eventStatusBadge(feeWithoutPayment, before).cssClass).toBe('badge-closed');
    expect(eventStatusBadge({ ...feeWithoutPayment, payment_enabled: 1 }, before).cssClass).toBe('badge-reg_open');
    const nothingToEnter = { ...open, has_enterable_division: 0 };
    expect(eventStatusBadge(nothingToEnter, before).cssClass).toBe('badge-closed');
  });

  // Defect caught: an event whose competitors cannot register yet whose free
  // spectator registration is open reads as closed, turning spectators away.
  it('reads open while a free spectator registration is on offer, even with no competitor type', () => {
    const spectatorsOnly = { ...open, competitor_fee_cents: 2500, is_attendee_registration_open: 1 };
    expect(eventStatusBadge(spectatorsOnly, before).cssClass).toBe('badge-reg_open');
    expect(eventStatusBadge({ ...open, has_enterable_division: 0, is_attendee_registration_open: 1 }, before).cssClass)
      .toBe('badge-reg_open');
  });

  // Defect caught: a visitor is told registration is open when the form will
  // refuse them, or an event on its last registration day reads as closed.
  it('reads open through the cutoff day, and closed after it or while paused', () => {
    expect(eventStatusBadge(open, '2031-05-10T23:00:00.000Z')).toEqual({ text: 'Registration open', cssClass: 'badge-reg_open' });
    expect(eventStatusBadge(open, '2031-05-11T00:00:00.000Z')).toEqual({ text: 'Registration closed', cssClass: 'badge-closed' });
    expect(eventStatusBadge({ ...open, registration_status: 'closed' }, '2031-05-01T00:00:00.000Z'))
      .toEqual({ text: 'Registration closed', cssClass: 'badge-closed' });
    expect(eventStatusBadge({ ...open, registration_deadline: null }, '2031-05-20T08:00:00.000Z').text).toBe('Registration open');
  });

  // Defect caught: a jam that listed no competitions is shown for ever as an
  // event whose results somebody still owes.
  it('never says results are pending for an ended event that owes none', () => {
    const after = '2031-06-01T00:00:00.000Z';
    expect(eventStatusBadge(open, after).text).toBe('Results pending');
    expect(eventStatusBadge({ ...open, owes_no_results: 1 }, after)).toEqual({ text: 'Registration closed', cssClass: 'badge-closed' });
    expect(eventStatusBadge({ ...open, owes_no_results: 1, not_held: 1 }, after).text).toBe('Not held');
  });
});

describe('an event as a dated item', () => {
  // Defect caught: an upcoming event's card loses its link, its date range,
  // where it is, its host, its status or its hashtag, so a visitor cannot plan
  // to go or learn the tag to share their photos under; or a hashtag no media
  // carries links to an empty gallery.
  it('shapes an upcoming event with its range, location, host, status and plain hashtag', () => {
    const item = toEventDatedItem(open, { todayIso: '2031-05-01T00:00:00.000Z' });
    expect(item.href).toBe('/events/event_2031_mountain_open');
    expect(item.date).toBe('20–21 May 2031');
    expect(item.label).toEqual({ text: 'Registration open', cssClass: 'badge-reg_open' });
    expect(item.meta).toEqual([
      { text: 'Boulder, CO, United States' },
      { text: 'Boulder Footbag Club' },
      { text: '#event_2031_mountain_open', isHashtag: true },
    ]);
    expect(item.excerpt).toBe(open.description);
  });

  // Defect caught: a completed event shows a registration badge, or its
  // hashtag does not open the gallery its media fills, or the gallery link is
  // missing, or a blank description renders an empty line.
  it('shapes a completed event with its linked hashtag, its gallery and no badge', () => {
    const item = toEventDatedItem(
      { ...open, status: 'completed', description: '   ', host_club: null, region: null },
      { todayIso: '', galleryHref: '/media/browse?context=event_2031_mountain_open' },
    );
    expect(item.label).toBeNull();
    expect(item.excerpt).toBeNull();
    expect(item.meta).toEqual([
      { text: 'Boulder, United States' },
      { text: '#event_2031_mountain_open', href: '/media/browse?context=event_2031_mountain_open', isHashtag: true },
      { text: 'Gallery', href: '/media/browse?context=event_2031_mountain_open' },
    ]);
  });

  // Defect caught: a past event that listed no competitions promises results
  // that can never come, or drops back among the upcoming ones.
  it('says nothing about results for a past event that owes none', () => {
    const opts = { todayIso: '2031-06-01T00:00:00.000Z' };
    expect(toEventDatedItem(open, opts).results).toEqual({ href: null });
    const item = toEventDatedItem({ ...open, owes_no_results: 1 }, opts);
    expect(item.results).toBeNull();
    expect(item.label).toBeNull();
    // Results published all the same are still linked.
    expect(toEventDatedItem({ ...open, owes_no_results: 1, has_results: 1 }, opts).results?.href).toContain('#results');
  });
});
