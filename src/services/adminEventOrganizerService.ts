/**
 * AdminEventOrganizerService -- an administrator deciding who runs an event.
 *
 * Owns:
 *   - The list of events that need an organizer (a completed event that never
 *     had one does not), and the per-event screen that assigns or removes an
 *     organizer.
 *   - The audit rows for both writes, and closing or raising the work-queue item
 *     that tells an administrator the event needs attention.
 *
 * Does not own:
 *   - Creating or editing the event itself.
 *   - Raising the queue item when a member's account deletion or deceased
 *     marking orphans an event: AccountDeletionService and
 *     DeceasedMarkingService do that, because each is the act that causes it.
 *     This service is the other end, closing the item when the event has
 *     someone again.
 *
 * Required patterns:
 *   - Organizers are a flat set of equals with no primary, matching club
 *     leadership, so every assignment writes the same role and nothing an
 *     earlier organizer's row holds can block a new one.
 *   - An event has at most five current organizers, a hard limit: assigning a
 *     sixth is refused.
 *   - Members must be able to reach an organizer, so assigning a member whose
 *     contact email is hidden is refused, naming what to ask them. An
 *     administrator never turns it on for them here.
 *   - The member assigned is chosen in the page's member picker, which
 *     searches the administrator's member lookup (AdminMemberService), so it
 *     reaches members who opted out of member search, and offers only live,
 *     onboarded members who do not already organize the event. The choice is
 *     posted by member id, and only a live, onboarded member is assigned.
 *   - An organizer row outlives the member, matching club leadership, so "has
 *     an organizer" is decided by the current-organizer view, which leaves out
 *     deleted and deceased members, rather than by the row existing.
 *   - Both writes take an optional reason, as the sibling club-leadership
 *     surface does. When the event has no organizer the assign form opens with
 *     that as its reason, for the administrator to change or clear; a form
 *     handed back after a submit keeps what was typed, a blank included.
 *   - The reason is cleaned with the shared text sanitizer before it is
 *     validated, so the length check measures what is stored.
 *   - Assignment and removal each keep the work-queue item honest in the same
 *     transaction as the change, so the queue can never disagree with the event.
 *   - The closed work-queue item never names the member assigned: it is filed
 *     under the event, so erasing the member would not reach it. The audit row
 *     records who, by id.
 *   - Assigning someone who already organizes the event, or removing someone
 *     who no longer does, is a repeat and writes nothing: this admin's own
 *     standing act ends as the first submit did, and a state someone else left
 *     ends informational. Both writes return their ending and its sentence.
 *
 * Persistence: event_organizers, work_queue_items, audit_entries.
 *
 * Side effects:
 *   - audit_entries append (`event.organizer_assigned`, `event.organizer_removed`)
 *   - work-queue resolve, and raise when a removal leaves an event with nobody
 *
 * Service shape: singleton object literal; it reaches no adapter.
 */
import { randomUUID } from 'crypto';
import { eventOrganizers, workQueue, transaction } from '../db/db';
import { appendAuditEntry, findStandingOwnAct } from './auditService';
import { workQueueService } from './workQueueService';
import { NotFoundError, ValidationError } from './serviceErrors';
import { PageViewModel } from '../types/page';
import { cleanUserText } from '../lib/textSanitizer';
import { adminMemberService } from './adminMemberService';
import { contactEmailShown, contactHiddenRefusal } from './memberService';
import { personLocation } from './countryUtils';
import { PICKER_LIMIT, buildMemberPicker, type MemberPickerView, type PickIntent } from './memberPicker';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import type { ActionEnding } from '../lib/actionOutcome';

const NEEDS_ORGANIZER_TASK = 'needs_organizer';
// The assign form, and the one picker on it.
const ASSIGN_FORM_ID = 'assign-organizer-form';
const PICKER_KEY = 'organizer';
const ORGANIZER_CAP = 5;
const REASON_MAX = 500;
const NO_ORGANIZER_REASON = 'The event had no organizer.';

interface EventRow {
  id: string;
  title: string;
  start_date: string;
  status: string;
}

interface OrganizerRow {
  member_id: string;
  added_at: string;
  display_name: string;
  slug: string | null;
}

export interface EventOrganizerRowView {
  memberId: string;
  displayName: string;
  addedAt: string;
  profileHref: string | null;
}

export interface AdminEventOrganizerQueueContent {
  events: Array<{ eventId: string; title: string; startDate: string; manageHref: string }>;
  hasEvents: boolean;
  emptyMessage: string;
}

export interface AdminEventOrganizerDetailContent {
  eventId: string;
  eventTitle: string;
  startDate: string;
  organizers: EventOrganizerRowView[];
  hasOrganizers: boolean;
  needsOrganizer: boolean;
  assignHref: string;
  assignFormId: string;
  /** The picker choosing the member to assign. */
  organizerPicker: MemberPickerView;
  /** The reason as typed, kept while the picker draws the page again; on a
   *  first view, the known reason when the event has no organizer. */
  reasonValue: string;
  removeHref: string;
  queueHref: string;
  /** The result of the last assign or remove, carried across its redirect. */
  notice: OutcomeNoticeView | null;
  errorMessage: string | null;
}

/** How an assign or a remove ended, and the sentence that reports it. */
export interface OrganizerChangeOutcome {
  ending: Exclude<ActionEnding, 'refused'>;
  text: string;
}

const ASSIGNED_NOTICE = 'Organizer added.';
const ALREADY_ORGANIZES_NOTICE = 'That member already organizes this event.';
const REMOVED_NOTICE = 'Organizer removed.';
const NOT_ORGANIZER_NOTICE = 'That member does not organize this event.';

/** This admin's own standing act on this organizer of this event, if any. */
function ownStandingAct(
  adminMemberId: string, eventId: string, memberId: string,
  act: 'event.organizer_assigned' | 'event.organizer_removed',
): boolean {
  const reversal = act === 'event.organizer_assigned' ? 'event.organizer_removed' : 'event.organizer_assigned';
  return findStandingOwnAct(
    adminMemberId, act, reversal, 'event', eventId,
    { metadataKey: 'organizer_member_id', id: memberId },
  ) !== null;
}

/** The reason given, or null when there is none. */
function reasonIfGiven(reason: string): string | null {
  // Cleaned before the check, so a reason that is only markup is none and the
  // limit measures what the audit row will hold.
  const trimmed = cleanUserText(reason, 'single_line', 'reason');
  if (trimmed.length > REASON_MAX) {
    throw new ValidationError(`Keep the reason under ${REASON_MAX} characters.`);
  }
  return trimmed || null;
}

function loadEvent(eventId: string): EventRow {
  const row = eventOrganizers.findEvent.get(eventId) as EventRow | undefined;
  if (!row) throw new NotFoundError(`event ${eventId} not found`);
  return row;
}

function shapeOrganizers(eventId: string): EventOrganizerRowView[] {
  return (eventOrganizers.listForEvent.all(eventId) as OrganizerRow[]).map((r) => ({
    memberId:    r.member_id,
    displayName: r.display_name,
    addedAt:     r.added_at,
    profileHref: r.slug ? `/members/${r.slug}` : null,
  }));
}

export const adminEventOrganizerService = {
  getOrganizerQueuePage(): PageViewModel<AdminEventOrganizerQueueContent> {
    const rows = eventOrganizers.listEventsNeedingOrganizer.all() as EventRow[];
    return {
      seo:  { title: 'Events Needing an Organizer', noindex: true },
      page: {
        sectionKey: 'admin',
        pageKey:    'admin_event_organizers',
        title:      'Events Needing an Organizer',
        instructions: {
          what: 'Lists events that have nobody left to run them.',
          how: 'Open an event to assign an organizer.',
        },
      },
      content: {
        events: rows.map((e) => ({
          eventId:     e.id,
          title:       e.title,
          startDate:   e.start_date,
          manageHref:  `/admin/events/${e.id}/organizers`,
        })),
        hasEvents:    rows.length > 0,
        emptyMessage: 'No event needs an organizer.',
      },
    };
  },

  /**
   * The event's organizers and the assign form. `form` is what the
   * administrator submitted: the chosen member, the reason, and a picker
   * control's request, which draws the page again with nothing written.
   */
  getEventOrganizersPage(
    eventId: string,
    opts: {
      notice?: OutcomeNoticeView | null;
      errorMessage?: string;
      form?: { memberId: string; reason: string; intent: PickIntent | null; query: string };
    } = {},
  ): PageViewModel<AdminEventOrganizerDetailContent> {
    const event = loadEvent(eventId);
    const organizers = shapeOrganizers(eventId);
    const needsOrganizer = organizers.length === 0;
    const isFirstView = !opts.form && !opts.errorMessage;
    const intent = opts.form?.intent ?? null;
    const organizerIds = new Set(organizers.map((o) => o.memberId));
    const chosenId = intent?.kind === 'choose' && intent.key === PICKER_KEY ? intent.memberId : opts.form?.memberId ?? '';
    const chosen = chosenId !== ''
      ? eventOrganizers.findMember.get(chosenId) as
        | { id: string; display_name: string; city: string | null; region: string | null; country: string | null }
        | undefined
      : undefined;
    // The administrator's lookup population, which member search hides some
    // of, narrowed to members who can organize and do not already.
    const search = intent?.kind === 'search' && intent.key === PICKER_KEY
      ? adminMemberService.lookupMembersForPicker(opts.form?.query ?? '', {
        limit: PICKER_LIMIT,
        accept: (id) => !organizerIds.has(id) && eventOrganizers.findMember.get(id) !== undefined,
      })
      : null;
    const assignHref = `/admin/events/${event.id}/organizers/assign`;
    const organizerPicker = buildMemberPicker({
      formId: ASSIGN_FORM_ID,
      formAction: assignHref,
      fieldName: 'member_id',
      fieldKey: PICKER_KEY,
      label: 'Member',
      searchLabel: 'Name or login email',
      openLabel: 'Choose Member',
      rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name} as organizer` },
      chosen: chosen
        ? { memberId: chosen.id, displayName: chosen.display_name, location: personLocation(chosen.city, chosen.region, chosen.country)?.text ?? null }
        : null,
      intent,
      openOnLoad: true,
      query: opts.form?.query ?? '',
      search: search && { ...search, rateLimited: false, retryAfterSeconds: null },
      notFoundHint: null,
    });
    return {
      seo:  { title: 'Event Organizers', noindex: true },
      page: {
        sectionKey: 'admin',
        pageKey:    'admin_event_organizer_detail',
        title:      'Event Organizers',
        eyebrow:    event.title,
        instructions: {
          what: 'Shows who runs this event, and assigns or removes an organizer.',
          how: 'Search for a member and choose who to assign, or remove an organizer. Give a reason if you wish.',
          headsUp: [
            'An event has at most five organizers.',
            'Both actions are recorded in the audit log, with any reason you give.',
            'Nobody is emailed.',
            'Removing the last organizer puts the event back in the queue.',
          ],
        },
      },
      navigation: {
        contextLinks: [{ label: 'Back to Events Needing an Organizer', href: '/admin/events/organizers' }],
      },
      content: {
        eventId:       event.id,
        eventTitle:    event.title,
        startDate:     event.start_date,
        organizers,
        hasOrganizers: organizers.length > 0,
        needsOrganizer,
        assignHref,
        assignFormId:  ASSIGN_FORM_ID,
        organizerPicker,
        reasonValue:   opts.form?.reason ?? (needsOrganizer && isFirstView ? NO_ORGANIZER_REASON : ''),
        removeHref:    `/admin/events/${event.id}/organizers/remove`,
        queueHref:     '/admin/events/organizers',
        notice:        opts.notice ?? null,
        errorMessage:  opts.errorMessage ?? null,
      },
    };
  },

  /**
   * Give an event an organizer. Any open work-queue item saying it had none is
   * closed in the same transaction, so the queue cannot go on asking for
   * something that has been done.
   *
   * A member who already organizes the event is a repeat and writes nothing:
   * this admin's own standing assignment reports the first submit's success,
   * and one someone else made reports that nothing changed.
   */
  assignOrganizer(adminMemberId: string, eventId: string, memberId: string, reason: string): OrganizerChangeOutcome {
    const trimmedReason = reasonIfGiven(reason);
    const event = loadEvent(eventId);
    // The member chosen from the member search, by id: only a live, onboarded
    // account can organize. Nobody chosen is a form to finish, not a member
    // who could not be found.
    if (memberId.trim() === '') throw new ValidationError('Only a footbag.org member can organize an event. Search for them by name and choose them.');
    const member = eventOrganizers.findMember.get(memberId.trim()) as
      | { id: string; display_name: string; slug: string }
      | undefined;
    if (!member) throw new NotFoundError('Only a footbag.org member can organize an event. Search for them by name and choose them.');

    if (eventOrganizers.findRow.get(eventId, member.id)) {
      return ownStandingAct(adminMemberId, eventId, member.id, 'event.organizer_assigned')
        ? { ending: 'own_repeat', text: ASSIGNED_NOTICE }
        : { ending: 'already_held', text: ALREADY_ORGANIZES_NOTICE };
    }

    const now = new Date().toISOString();

    transaction(() => {
      // Five organizers is a hard limit, the same one club leadership holds,
      // counted inside the write's transaction so the insert lands against it.
      const count = (eventOrganizers.countLiveForEvent.get(eventId) as { c: number }).c;
      if (count >= ORGANIZER_CAP) {
        throw new ValidationError(
          `This event already has ${ORGANIZER_CAP} organizers, the most an event can have.`,
        );
      }
      if (!contactEmailShown(member.id)) {
        throw new ValidationError(contactHiddenRefusal(member.display_name, 'event organizer'));
      }

      eventOrganizers.insertRow.run(
        `eorg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
        now, adminMemberId, now, adminMemberId,
        eventId, member.id, 'organizer', now,
      );
      workQueue.resolveOpenByEntity.run(
        now, adminMemberId, 'assigned', 'An organizer was assigned.',
        now, adminMemberId,
        NEEDS_ORGANIZER_TASK, 'event', eventId,
      );
      appendAuditEntry({
        actionType:    'event.organizer_assigned',
        actorType:     'admin',
        actorMemberId: adminMemberId,
        entityType:    'event',
        entityId:      eventId,
        reasonText:    trimmedReason,
        metadata:      { organizer_member_id: member.id, event_title: event.title },
      });
    });
    return { ending: 'advance', text: ASSIGNED_NOTICE };
  },

  /**
   * Take an organizer off an event. If that was the last one, the event is
   * queued for an administrator in the same transaction, because an event
   * silently left with nobody is the state this whole surface exists to prevent.
   *
   * A member who no longer organizes the event is a repeat and writes nothing,
   * reported the same way as a repeated assignment.
   */
  removeOrganizer(adminMemberId: string, eventId: string, memberId: string, reason: string): OrganizerChangeOutcome {
    const trimmedReason = reasonIfGiven(reason);
    const event = loadEvent(eventId);
    const existing = eventOrganizers.findRow.get(eventId, memberId) as { id: string } | undefined;
    if (!existing) {
      return ownStandingAct(adminMemberId, eventId, memberId, 'event.organizer_removed')
        ? { ending: 'own_repeat', text: REMOVED_NOTICE }
        : { ending: 'already_held', text: NOT_ORGANIZER_NOTICE };
    }

    transaction(() => {
      eventOrganizers.deleteRow.run(eventId, memberId);
      const remaining = (eventOrganizers.countLiveForEvent.get(eventId) as { c: number }).c;
      if (remaining === 0 && !workQueue.findOpenByEntity.get(NEEDS_ORGANIZER_TASK, 'event', eventId)) {
        workQueueService.enqueue({
          taskType:      NEEDS_ORGANIZER_TASK,
          entityType:    'event',
          entityId:      eventId,
          actorId:       adminMemberId,
          reasonText:    `${event.title} has no organizer.`,
          detailText:    null,
        });
      }
      appendAuditEntry({
        actionType:    'event.organizer_removed',
        actorType:     'admin',
        actorMemberId: adminMemberId,
        entityType:    'event',
        entityId:      eventId,
        reasonText:    trimmedReason,
        metadata:      { organizer_member_id: memberId, event_title: event.title },
      });
    });
    return { ending: 'advance', text: REMOVED_NOTICE };
  },
};
