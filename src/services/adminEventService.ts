/**
 * AdminEventService -- the administrator's event record: finding any event,
 * and the corrections and cancellations an organizer's own surfaces do not
 * reach.
 *
 * Owns:
 *   - The event lookup and the per-event record page
 *   - The preview and confirm pages of each correction and cancellation
 *   - The frame of the administrator's Add Entrant and Edit Entry pages, whose
 *     form EventService shapes as it does the organizers'
 *   - The frame of the administrator's registration summary page, whose counts
 *     EventService shapes as it does for the organizers
 *
 * Does not own:
 *   - Any write. Every correction and cancellation is EventService's, which
 *     holds the rules, the audit row and the organizers' or registrants'
 *     notices for both doors, organizer and administrator.
 *   - Organizer assignment (AdminEventOrganizerService), a Board-awarded
 *     sanction (EventService through its own admin page), and published
 *     results (AdminEventResultService).
 *
 * Required patterns:
 *   - Every page sits behind the admin gate at the route.
 *   - Every correction previews before it writes, and the preview writes
 *     nothing. Which corrections need a reason is EventService's to decide, for
 *     the preview and the write alike.
 *
 *   - A refused event-details or competition correction shows its form again
 *     with everything submitted.
 *
 * Persistence: reads events, event_disciplines, event_organizers,
 *   registrations, clubs and old club records; writes nothing itself.
 */
import { eventOrganizers, eventRegistrations, eventWrites } from '../db/db';
import {
  eventService, emptyEventForm, entrySearchRefusal, type EventCorrection, type EventFormValues, type DivisionPartsStep,
  type DivisionInput, type EntryFormContent, type EntryFormState, type EventHostRow, type HostClubRow, type PickerRequest,
  type RegistrationSummaryContent,
} from './eventService';
import { NotFoundError } from './serviceErrors';
import { canonicalCountryName } from './countryUtils';
import { auditHistoryHref } from './auditLogService';
import { locationPickers } from './memberService';
import type { PageViewModel } from '../types/page';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import { timeZoneOptions } from '../lib/placeTime';
import { cleanUserText } from '../lib/textSanitizer';

const LOOKUP_LIMIT = 50;

const STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  pending_approval: 'Awaiting sanction decision',
  reg_open: 'Registration open',
  closed: 'Registration closed',
  completed: 'Completed',
  canceled: 'Canceled',
};

interface AdminEventRow {
  id: string;
  title: string;
  description: string;
  start_date: string;
  end_date: string;
  start_time: string | null;
  end_time: string | null;
  time_zone: string | null;
  city: string;
  region: string | null;
  country: string;
  registration_deadline: string | null;
  is_tshirt_size_collected: number;
  is_attendee_registration_open: number;
  status: string;
  sanction_status: string;
  payment_enabled: number;
  currency: string;
  competitor_fee_cents: number | null;
  attendee_fee_cents: number | null;
  tag_normalized: string;
}

export interface AdminEventLookupContent {
  query: string;
  results: Array<{ title: string; recordHref: string; facts: string[]; statusLabel: string }>;
  hasResults: boolean;
  /** Said above the results when more events match than are listed. */
  moreNote: string | null;
  emptyMessage: string;
}

export interface AdminEventRecordContent {
  eventId: string;
  errorMessage: string | null;
  identifyingFacts: string[];
  statusLabel: string;
  publicHref: string | null;
  auditHistoryHref: string;
  organizersHref: string;
  organizers: Array<{ name: string; recordHref: string }>;
  hasOrganizers: boolean;
  detailsAction: string;
  values: EventFormValues;
  countryOptions: Array<{ value: string; label: string; selected: boolean }>;
  /** The event was imported with no city, so the form may leave it blank. */
  cityOptional: boolean;
  /** The event was imported with only its year, which a date box cannot show. */
  yearOnlyDates: boolean;
  timeZoneOptions: Array<{ value: string; label: string; selected: boolean }>;
  hostClubOptions: Array<{ value: string; label: string; selected: boolean }>;
  /** Shown while an imported event names an old club record as its host. */
  oldHostHint: string | null;
  /** The reason as typed on a refused details form. */
  detailsReason: string;
  /** The details form was refused, so it opens with the page. */
  detailsOpen: boolean;
  /** Offered once the event has opened: grant or revoke its sanction. */
  sanctionOptions: Array<{ value: string; label: string; selected: boolean }> | null;
  clearDescriptionAction: string | null;
  divisions: Array<{ name: string; entriesLabel: string; correctHref: string; removeAction: string }>;
  hasDivisions: boolean;
  /** Add Entrant, while the event's corrections are open; null after. */
  addEntrantHref: string | null;
  /** The event's registration summary, as its organizers see it. */
  summaryHref: string;
  registrations: Array<{
    name: string;
    statusLabel: string;
    /** Edit Entry, on a confirmed competitor registration while corrections are open. */
    editHref: string | null;
    /** The member's administrator record, where their Active Player standing is corrected. */
    memberRecordHref: string;
    /** Canceling the registration; null once the event is canceled. */
    cancelAction: string | null;
    attendedLabel: string | null;
    /** Marking or unmarking attendance, on a confirmed registration. */
    attendance: { action: string; setTo: 'yes' | 'no'; summary: string; buttonLabel: string } | null;
  }>;
  hasRegistrations: boolean;
  cancelEventAction: string | null;
}

/** A details form as it was submitted, shown again when it is refused. */
export interface SubmittedDetails { values: EventFormValues; sanctionState: string; reason: string }

export interface AdminEventDivisionContent {
  eventTitle: string;
  divisionName: string;
  errorMessage: string | null;
  reason: string;
  step: DivisionPartsStep;
}

export interface AdminEventConfirmContent {
  eventTitle: string;
  caution: string | null;
  changes: EventCorrection['changes'];
  hasChanges: boolean;
  noChangeMessage: string | null;
  /** Null when none was given; the page then leaves its line out. */
  reason: string | null;
  summary: string;
  hiddenFields: Array<{ name: string; value: string }>;
  confirmAction: string;
  confirmLabel: string;
  cancelHref: string;
}

function readEvent(eventId: string): AdminEventRow {
  const row = eventWrites.findById.get(eventId) as AdminEventRow | undefined;
  if (!row) throw new NotFoundError('Event not found.');
  return row;
}

function recordHref(eventId: string): string {
  return `/admin/events/${encodeURIComponent(eventId)}`;
}

function centsInput(cents: number | null): string {
  if (cents === null) return '';
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

function formOf(row: AdminEventRow, host: EventHostRow): EventFormValues {
  return {
    ...emptyEventForm(),
    title: row.title,
    description: row.description,
    startDate: row.start_date,
    endDate: row.end_date,
    startTime: row.start_time ?? '',
    endTime: row.end_time ?? '',
    timeZone: row.time_zone ?? '',
    city: row.city,
    region: row.region ?? '',
    country: row.country,
    registrationDeadline: row.registration_deadline ?? '',
    tshirtSizeCollected: row.is_tshirt_size_collected === 1,
    attendeeRegistrationOpen: row.is_attendee_registration_open === 1,
    competitorFee: centsInput(row.competitor_fee_cents),
    spectatorFee: centsInput(row.attendee_fee_cents),
    hostClubId: host.host_club_id ?? '',
  };
}

function hostClubLabel(club: HostClubRow): string {
  const place = [club.name, club.city, canonicalCountryName(club.country) ?? club.country].filter(Boolean).join(', ');
  return club.status === 'active' ? place : `${place} (${club.status})`;
}

/** The submitted details as hidden fields, so the confirm step re-posts exactly what was previewed. */
export function detailsHiddenFields(values: EventFormValues, sanctionState: string, reason: string): Array<{ name: string; value: string }> {
  return [
    { name: 'title', value: values.title },
    { name: 'description', value: values.description },
    { name: 'start_date', value: values.startDate },
    { name: 'end_date', value: values.endDate },
    { name: 'start_time', value: values.startTime },
    { name: 'end_time', value: values.endTime },
    { name: 'time_zone', value: values.timeZone },
    { name: 'city', value: values.city },
    { name: 'region', value: values.region },
    { name: 'country', value: values.country },
    { name: 'registration_deadline', value: values.registrationDeadline },
    { name: 'tshirt_size_collected', value: values.tshirtSizeCollected ? '1' : '0' },
    { name: 'attendee_registration_open', value: values.attendeeRegistrationOpen ? '1' : '0' },
    { name: 'competitor_fee', value: values.competitorFee },
    { name: 'spectator_fee', value: values.spectatorFee },
    { name: 'host_club', value: values.hostClubId },
    { name: 'sanction_state', value: sanctionState },
    { name: 'reason', value: reason },
  ];
}

function confirmPage(title: string, content: AdminEventConfirmContent): PageViewModel<AdminEventConfirmContent> {
  return {
    seo: { title, noindex: true },
    page: {
      sectionKey: '',
      pageKey: 'admin_event_confirm',
      title,
      instructions: { what: 'Review this before it is written.' },
    },
    // Shown as it will be stored, so a box holding only spaces shows no reason.
    content: { ...content, reason: cleanUserText(content.reason ?? '', 'single_line', 'reason') || null },
  };
}

export const adminEventService = {
  /** The words for a page that says the event's organizers are emailed: the first when it has any, else the second. */
  organizerMailWords(eventId: string, whenOrganized: string, whenNone: string): string {
    return eventOrganizers.listForEvent.all(eventId).length > 0 ? whenOrganized : whenNone;
  },

  /** Find any event, whatever its status, by part of its title or hashtag, or its id. */
  getEventLookupPage(query: string): PageViewModel<AdminEventLookupContent> {
    const q = query.trim();
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // Like the club lookup, the page lists only what a search finds.
    const found = (q ? eventWrites.searchForAdmin.all(q, like, q, LOOKUP_LIMIT + 1) : []) as Array<{
      id: string; title: string; start_date: string; city: string; country: string; status: string; tag_normalized: string;
    }>;
    const rows = found.slice(0, LOOKUP_LIMIT);
    return {
      seo: { title: 'Event Records', noindex: true },
      page: {
        sectionKey: '',
        pageKey: 'admin_event_lookup',
        title: 'Event Records',
        instructions: {
          what: 'Find any event, in any status, to correct it or cancel it.',
          why: 'Organizers keep their own events; this covers what they cannot reach, and events nobody is left to run.',
          how: 'Search by part of the title or hashtag, or paste the event id, then open its record.',
        },
      },
      content: {
        query: q,
        results: rows.map((r) => ({
          title: r.title,
          recordHref: recordHref(r.id),
          facts: [
            r.start_date,
            [r.city, canonicalCountryName(r.country) ?? r.country].filter(Boolean).join(', '),
            r.tag_normalized,
          ],
          statusLabel: STATUS_LABELS[r.status] ?? r.status,
        })),
        hasResults: rows.length > 0,
        moreNote: found.length > LOOKUP_LIMIT
          ? `More than ${LOOKUP_LIMIT} events match. Narrow the search to see the rest.` : null,
        emptyMessage: q ? 'No event matches that search.' : 'Search by part of an event\'s title or hashtag, or paste its id.',
      },
    };
  },

  /** One event's record and the corrections an administrator can make on it. */
  getEventRecordPage(
    eventId: string,
    opts: { notice?: OutcomeNoticeView | null; errorMessage?: string; submitted?: SubmittedDetails } = {},
  ): PageViewModel<AdminEventRecordContent> {
    const row = readEvent(eventId);
    const base = recordHref(row.id);
    const organizers = eventOrganizers.listForEvent.all(row.id) as Array<{ member_id: string; display_name: string }>;
    const divisions = eventWrites.listDivisions.all(row.id) as Array<{ id: string; name: string; confirmed_count: number }>;
    const registrations = eventRegistrations.listStandingForEvent.all(row.id) as Array<{
      id: string; member_id: string; status: string; registration_type: string; display_name: string; attended_at: string | null;
    }>;
    const correctionsOpen = eventService.correctionsOpenById(row.id);
    const isOpen = ['reg_open', 'closed', 'completed'].includes(row.status);
    const isTerminal = row.status === 'completed' || row.status === 'canceled';
    const host = eventWrites.findHost.get(row.id) as EventHostRow;
    const values = opts.submitted?.values ?? formOf(row, host);
    const sanction = opts.submitted?.sanctionState || (row.sanction_status === 'approved' ? 'approved' : 'none');
    return {
      seo: { title: row.title, noindex: true },
      page: {
        sectionKey: '',
        pageKey: 'admin_event_record',
        title: row.title,
        ...(opts.notice ? { notice: opts.notice.text, noticeTone: opts.notice.tone } : {}),
        instructions: {
          what: 'One event\'s record, and the corrections and cancellations an administrator can make on it.',
          why: 'An event\'s organizers keep their own event; this covers what they cannot reach, such as a competition with confirmed entries, the sanction itself, or an event nobody is left to run.',
          how: 'Open a correction, change what is wrong, give a reason if you wish, and review it before it is written.',
          headsUp: [
            organizers.length > 0
              ? 'Every correction is recorded with each value before and after, and the event\'s organizers are emailed with any reason you give.'
              : 'Every correction is recorded with each value before and after.',
            'Canceling the event or a registration emails the people it affects, with your reason.',
            'Payments are not changed here: refunds go through the Treasurer.',
          ],
        },
      },
      navigation: { contextLinks: [{ label: 'Back to Event Records', href: '/admin/events' }] },
      content: {
        eventId: row.id,
        errorMessage: opts.errorMessage ?? null,
        identifyingFacts: [
          `${row.start_date} to ${row.end_date}`,
          [row.city, row.region, canonicalCountryName(row.country) ?? row.country].filter(Boolean).join(', '),
          row.tag_normalized,
          row.id,
        ],
        statusLabel: STATUS_LABELS[row.status] ?? row.status,
        publicHref: isOpen ? `/events/${encodeURIComponent(row.tag_normalized.slice(1))}` : null,
        auditHistoryHref: auditHistoryHref('event', row.id),
        organizersHref: `${base}/organizers`,
        organizers: organizers.map((o) => ({ name: o.display_name, recordHref: `/admin/members/${encodeURIComponent(o.member_id)}` })),
        hasOrganizers: organizers.length > 0,
        detailsAction: `${base}/details`,
        values,
        // An imported country the list lacks stays choosable, so another field
        // can be corrected without inventing one.
        countryOptions: [
          ...(row.country !== '' && canonicalCountryName(row.country) === null
            ? [{ value: row.country, label: row.country, selected: values.country === row.country }]
            : []),
          ...locationPickers(values.country, '').countryOptions,
        ],
        cityOptional: row.city === '',
        yearOnlyDates: /^\d{4}$/.test(row.start_date),
        timeZoneOptions: timeZoneOptions(values.timeZone),
        hostClubOptions: [
          { value: '', label: 'None recorded', selected: values.hostClubId === '' },
          ...(eventWrites.listHostClubs.all(host.host_club_id) as HostClubRow[]).map((c) => ({
            value: c.id, label: hostClubLabel(c), selected: c.id === values.hostClubId,
          })),
        ],
        oldHostHint: host.old_record_name === null
          ? null
          : `This event was imported with an old club record as its host: ${host.old_record_name}. Choosing a club here replaces it.`,
        detailsReason: opts.submitted?.reason ?? '',
        detailsOpen: opts.submitted !== undefined,
        sanctionOptions: isOpen
          ? [
            { value: 'approved', label: 'Sanctioned by IFPA', selected: sanction === 'approved' },
            { value: 'none', label: 'Not sanctioned', selected: sanction !== 'approved' },
          ]
          : null,
        clearDescriptionAction: row.description !== '' ? `${base}/description/clear` : null,
        divisions: divisions.map((d) => ({
          name: d.name,
          entriesLabel: d.confirmed_count === 1 ? '1 confirmed entry' : `${d.confirmed_count} confirmed entries`,
          correctHref: `${base}/divisions/${encodeURIComponent(d.id)}`,
          removeAction: `${base}/divisions/${encodeURIComponent(d.id)}/remove`,
        })),
        hasDivisions: divisions.length > 0,
        addEntrantHref: correctionsOpen ? `${base}/registrations/add` : null,
        summaryHref: `${base}/summary`,
        registrations: registrations.map((r) => ({
          name: r.display_name,
          statusLabel: r.status === 'confirmed' ? 'Confirmed' : 'Awaiting payment',
          editHref: correctionsOpen && r.status === 'confirmed' && r.registration_type === 'competitor'
            ? `${base}/registrations/${encodeURIComponent(r.id)}/edit`
            : null,
          memberRecordHref: `/admin/members/${encodeURIComponent(r.member_id)}`,
          cancelAction: row.status === 'canceled' ? null : `${base}/registrations/${encodeURIComponent(r.id)}/cancel`,
          attendedLabel: r.attended_at ? 'Attended' : null,
          attendance: r.status === 'confirmed'
            ? {
              action: `${base}/registrations/${encodeURIComponent(r.id)}/attendance`,
              setTo: r.attended_at ? 'no' : 'yes',
              summary: r.attended_at ? 'Remove the Attendance Mark' : 'Mark Attended',
              buttonLabel: r.attended_at ? 'Review Removing the Attendance Mark' : 'Review Marking Attended',
            }
            : null,
        })),
        hasRegistrations: registrations.length > 0,
        cancelEventAction: isTerminal ? null : `${base}/cancel`,
      },
    };
  },

  /** The parts form for correcting one division, or a refused one as it was submitted. */
  getDivisionPage(
    eventId: string, divisionId: string, refused?: { input: DivisionInput; reason: string; errorMessage: string },
  ): PageViewModel<AdminEventDivisionContent> {
    const found = eventService.getDivisionCorrectionStep(eventId, divisionId, refused?.input);
    const title = `Correct ${found.divisionName}`;
    return {
      seo: { title, noindex: true },
      page: {
        sectionKey: '',
        pageKey: 'admin_event_division',
        title,
        instructions: {
          what: `Correct the parts of a competition of ${found.eventTitle}.`,
          why: 'An organizer cannot change a competition once a registration in it is confirmed.',
          how: 'Choose the corrected parts, give a reason if you wish, and review the change before it is written.',
          headsUp: [
            found.namedFromParts
              ? 'Changing the player class, who may enter, or singles or doubles gives the competition a new name made from them. Every entry in it stays.'
              : 'The competition keeps its name, and every entry in it stays.',
            ...(found.isDoubles ? ['Changing doubles to singles takes the partner off every entry.'] : []),
          ],
        },
      },
      navigation: { contextLinks: [{ label: `Back to ${found.eventTitle}`, href: recordHref(eventId) }] },
      content: {
        eventTitle: found.eventTitle,
        divisionName: found.divisionName,
        errorMessage: refused?.errorMessage ?? null,
        reason: refused?.reason ?? '',
        step: found.step,
      },
    };
  },

  /** The preview of any correction, from what EventService says it would change. */
  correctionConfirmPage(opts: {
    eventId: string; title: string; correction: EventCorrection; reason: string; summary: string;
    hiddenFields: Array<{ name: string; value: string }>; confirmAction: string; confirmLabel: string;
  }): PageViewModel<AdminEventConfirmContent> {
    const row = readEvent(opts.eventId);
    return confirmPage(opts.title, {
      eventTitle: row.title,
      caution: null,
      changes: opts.correction.changes,
      hasChanges: opts.correction.changes.length > 0,
      noChangeMessage: opts.correction.changes.length > 0 ? null : 'That is what the event already holds. Nothing would change.',
      reason: opts.reason,
      summary: opts.summary,
      hiddenFields: opts.hiddenFields,
      confirmAction: opts.confirmAction,
      confirmLabel: opts.confirmLabel,
      cancelHref: recordHref(opts.eventId),
    });
  },

  /**
   * The administrator's Add Entrant (`registrationId` null) or Edit Entry
   * form on any event: the organizers' form, with an optional reason, previewed
   * before it writes.
   */
  getEntryPage(
    adminMemberId: string, eventId: string, registrationId: string | null, form?: EntryFormState, picker?: PickerRequest,
  ): PageViewModel<EntryFormContent> {
    const found = eventService.getAdminEntryForm(adminMemberId, eventId, registrationId, form, picker);
    const title = registrationId === null ? 'Add Entrant' : 'Edit Entry';
    return {
      seo: { title, noindex: true },
      page: {
        sectionKey: '',
        pageKey: registrationId === null ? 'admin_event_entry_add' : 'admin_event_entry_edit',
        title,
        eyebrow: found.eventTitle,
        instructions: {
          what: 'Add a member to this event or change an entry when its organizers cannot.',
          how: 'Search for the member by name, choose the competitions and any doubles partner, and give a reason if you wish. You confirm before anything is saved.',
          headsUp: ['The member is emailed.', 'Any reason you give is kept in the audit log.'],
        },
        ...entrySearchRefusal(found.content),
      },
      navigation: { contextLinks: [{ label: `Back to ${found.eventTitle}`, href: recordHref(eventId) }] },
      content: found.content,
    };
  },

  /** Any event's registration summary: the counts its organizers see, read-only. */
  getRegistrationSummaryPage(eventId: string): PageViewModel<RegistrationSummaryContent> {
    const found = eventService.getAdminRegistrationSummary(eventId);
    return {
      seo: { title: `Registration Summary: ${found.eventTitle}`, noindex: true },
      page: {
        sectionKey: '',
        pageKey: 'admin_event_registration_summary',
        title: 'Registration Summary',
        eyebrow: found.eventTitle,
        instructions: {
          what: "How registration for this event stands right now, as its organizers see it. Counts are confirmed registrations unless a line says otherwise.",
          how: 'Read the counts here; nothing on this page changes the event.',
        },
      },
      navigation: { contextLinks: [{ label: `Back to ${found.eventTitle}`, href: recordHref(eventId) }] },
      content: found.content,
    };
  },

  /** The preview of an added or changed entry: its divisions and payment before and after, then the final button. */
  entryConfirmPage(opts: {
    eventId: string; title: string; caution: string; changes: EventCorrection['changes']; reason: string;
    hiddenFields: Array<{ name: string; value: string }>; confirmAction: string; confirmLabel: string;
  }): PageViewModel<AdminEventConfirmContent> {
    const row = readEvent(opts.eventId);
    return confirmPage(opts.title, {
      eventTitle: row.title,
      caution: opts.caution,
      changes: opts.changes,
      hasChanges: opts.changes.length > 0,
      noChangeMessage: null,
      reason: opts.reason,
      summary: 'The people it affects are emailed with any reason you give.',
      hiddenFields: opts.hiddenFields,
      confirmAction: opts.confirmAction,
      confirmLabel: opts.confirmLabel,
      cancelHref: recordHref(opts.eventId),
    });
  },

  /** The preview of a cancellation: who it tells, then the final button. */
  cancellationConfirmPage(opts: {
    eventId: string; title: string; caution: string; reason: string; confirmAction: string; confirmLabel: string;
  }): PageViewModel<AdminEventConfirmContent> {
    const row = readEvent(opts.eventId);
    return confirmPage(opts.title, {
      eventTitle: row.title,
      caution: opts.caution,
      changes: [],
      hasChanges: false,
      noChangeMessage: null,
      reason: opts.reason,
      summary: 'The people it affects are emailed with the reason you give here.',
      hiddenFields: [{ name: 'reason', value: opts.reason }, { name: 'confirmed', value: '1' }],
      confirmAction: opts.confirmAction,
      confirmLabel: opts.confirmLabel,
      cancelHref: recordHref(opts.eventId),
    });
  },
};
