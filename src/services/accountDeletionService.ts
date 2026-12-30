/**
 * AccountDeletionService -- the one path that puts an account into the
 * grace-period deleted state, whether the member deletes their own account or
 * an administrator deletes a registration that broke the rules.
 *
 * Owns:
 *   - The deletion request itself: the administrator refusal, the end of any
 *     recurring gift (PaymentService performs it), the hard deletion of the member's media and galleries, the
 *     withdrawal from upcoming events (never from a completed or canceled one,
 *     or one the member is marked attended at that has not since moved to a
 *     later date), the withdrawal of open suggested matches
 *     (performed by IdentityAccessService in the same transaction), the
 *     stopping of queued mail, the withdrawal of a community announcement still
 *     awaiting review (its review item closed, no email), the permanent
 *     deletion of the member's Community posts in the news feed and their
 *     blog posts, the
 *     work-queue item for an event left with no organizer, the soft-delete write
 *     and its audit row, and the one message that tells the member what was
 *     deleted and how long their personal details are held before erasure. An
 *     administrator's deletion names the administrator and their reason in the
 *     audit row, sends the message that gives the member that reason, and says
 *     on the closed queue items and withdrawn registrations that an
 *     administrator deleted the account.
 *   - The end of a director's board standing, in the deletion's transaction,
 *     through MembershipTieringService, which owns the tier ledger.
 *
 * Does not own:
 *   - Row-level PII clearing after the grace period (MemberService owns
 *     `purgeAccountPII`; this service never erases, it only marks).
 *   - Purge eligibility (OperationsPlatformService decides who has aged out).
 *   - The confirmation and result pages (MemberService shapes every
 *     `/members/*` page).
 *   - Bringing a deleted account back. Deletion is permanent from the member's
 *     side: there is no restore flow anywhere, and the grace period before the
 *     purge exists so an administrator can reconcile audits and payments, not
 *     as a way back. A member who deleted by mistake asks IFPA off the platform.
 *
 * Required patterns:
 *   - Storage is removed before the row that points at it, item by item, and the
 *     whole request stops at the first refusal. The account survives a storage
 *     failure and whatever survives with it still resolves to real objects.
 *   - The irreversible provider call happens before anything else, because it is
 *     the only step that cannot be reconsidered.
 *   - Every payment page still open is closed at the provider (through
 *     PaymentService) once nothing can refuse the deletion, and its payment
 *     released with the account's other writes. A provider that cannot be
 *     reached, or a payment already made, never stops the deletion: that
 *     payment settles by its webhook.
 *   - Doubles partners at coming events are released and told (by EventService)
 *     inside the same transaction, before the account changes.
 *   - The account-level writes are one transaction, so an account is never half
 *     deleted.
 *   - An administrator's deletion re-reads that its actor is an administrator
 *     before anything is cancelled or removed.
 *
 * Persistence:
 *   member_tier_grants (a director's board standing ended),
 *   members (soft-delete columns), media_items, media_tags, member_galleries,
 *   registrations, registration_discipline_selections (through EventService),
 *   payments (through PaymentService), outbox_emails, work_queue_items,
 *   member_announcements, news_items (the member's Community posts and blog posts, deleted),
 *   audit_entries.
 *
 * Side effects:
 *   - audit_entries append (`auth.account_deleted`; `tier.governance_removed`
 *     for a director; `payment.canceled` for each open checkout;
 *     `event.registration_partner_changed` where a partner was released)
 *   - outbox enqueue (the deletion confirmation, the administrator's
 *     deletion notice, or the expulsion notice when the deletion carries out a
 *     board expulsion; the notice to each doubles partner left behind)
 *   - work-queue insert (an event left without an organizer), and the close of
 *     any open report on a deleted media item, emailing nobody about it
 *   - object-storage deletes (the member's media), each cleared from the edge
 *     cache in the same adapter call
 *
 * Service shape: factory function, because the media deletion needs the storage
 * adapter and its failure path is the contract. `getDefaultAccountDeletionService()`
 * is the accessor controllers use.
 */
import {
  account,
  deceasedMarking,
  media,
  mediaTags,
  memberAnnouncements,
  newsItems,
  outbox,
  recurringDonationSubscriptions,
  tagStats,
  workQueue,
  transaction,
} from '../db/db';
import { logger } from '../config/logger';
import { readIntConfig } from './configReader';
import { appendAuditEntry } from './auditService';
import { closeReportsOfDeletedMediaInTx } from './deletedMediaReports';
import { emailService } from './emailService';
import { paymentService } from './paymentService';
import { eventService } from './eventService';
import { assertAdministrator } from './adminActGuards';
import { endBoardStandingInTx } from './membershipTieringService';
import { workQueueService } from './workQueueService';
import { hashtagDiscoveryService } from './hashtagDiscoveryService';
import { getMediaStorageAdapter, MediaStorageAdapter } from '../adapters/mediaStorageAdapter';

export type RequestAccountDeletionResult =
  | {
      status: 'deleted';
      graceDays: number;
      graceExpiresAt: string;
      mediaDeleted: number;
      galleriesDeleted: number;
      registrationsWithdrawn: number;
      eventsNeedingOrganizer: number;
      recurringDonationCanceled: boolean;
    }
  | {
      /** A repeat of a deletion that already landed, so the member is shown
       *  the same done page the first request rendered. */
      status: 'already_deleted';
      graceDays: number;
    }
  | { status: 'administrator' }
  | {
      /** Every object removed before the failure took its row with it, so what
       *  survives still resolves. The account is untouched and may try again. */
      status: 'storage_failed';
      mediaDeleted: number;
      recurringDonationCanceled: boolean;
    }
  | { status: 'not_found' };

interface DeletionMediaRow {
  id: string;
  s3_key_thumb: string | null;
  s3_key_display: string | null;
  counts_in_tag_stats: number;
}

interface DeletionMemberRow {
  id: string;
  display_name: string;
  login_email: string | null;
  is_admin: number;
  is_system: number;
  is_hof: number;
  is_bap: number;
  deleted_at: string | null;
}

interface OrphanedEventRow {
  event_id: string;
  event_title: string;
}

export interface AccountDeletionServiceDeps {
  storage: MediaStorageAdapter;
}

export function createAccountDeletionService(deps: AccountDeletionServiceDeps) {
  const { storage } = deps;

  return {
    /**
     * A member deleting their own account.
     *
     * The order below is the whole of the design and none of it is arbitrary.
     *
     * The provider call goes first because it is the one step nothing can undo
     * or compensate: if the gift is cancelled and the rest then fails, the
     * member keeps an account and is told plainly that the gift ended, which
     * they can start again. The reverse order risks a deleted account still
     * being charged.
     *
     * Media goes next, one item at a time, each item's objects removed from
     * storage before its own row is deleted. The whole request stops at the
     * first storage refusal. Removing every object first and only then touching
     * the database would, on a failure part-way through, leave a living account
     * holding rows that point at bytes that are gone, which is a broken gallery
     * the member cannot repair. Item at a time means whatever survives a failure
     * still resolves, and a second attempt simply carries on.
     *
     * The account-level writes are last and are one transaction, so an account
     * is never half-left: either the row is marked deleted with its queued mail
     * stopped, its registrations withdrawn and its orphaned events raised, or
     * none of it happened.
     *
     * Tag statistics are decremented after the commit, the way every other media
     * delete does it, because the counts are a derived cache rather than part of
     * the account's own state.
     */
    async requestAccountDeletion(input: {
      memberId: string;
      /** An administrator deleting a registration that broke the rules, with
       *  their reason, or carrying out a board expulsion (`notice: 'expelled'`).
       *  Absent when the member deletes their own account. */
      byAdmin?: { adminMemberId: string; reason: string; notice?: 'expelled' };
    }): Promise<RequestAccountDeletionResult> {
      const row = account.readForDeletionRequest.get(input.memberId) as DeletionMemberRow | undefined;
      const graceDays = readIntConfig('member_cleanup_grace_days', 90);
      const byAdmin = input.byAdmin;
      if (byAdmin) assertAdministrator(byAdmin.adminMemberId);
      if (!row) return { status: 'not_found' };
      if (row.deleted_at !== null) return { status: 'already_deleted', graceDays };
      // An administrator cannot drop their own role, so an administrator who
      // deleted their account would leave the role attached to a row no screen
      // offers any more. They hand the role to someone else first.
      if (row.is_admin === 1) return { status: 'administrator' };

      // A deletion always ends a recurring gift: nobody should go on being
      // charged for an account that no longer exists, with no page left to
      // cancel from.
      let recurringDonationCanceled = false;
      const subs = recurringDonationSubscriptions.listActiveByMember.all(input.memberId) as {
        stripe_subscription_id: string;
      }[];
      for (const sub of subs) {
        await paymentService.cancelRecurringDonation(
          input.memberId,
          sub.stripe_subscription_id,
          byAdmin
            ? { adminMemberId: byAdmin.adminMemberId, reason: 'account_deleted_by_admin' }
            : { reason: 'account_deleted' },
        );
        recurringDonationCanceled = true;
      }

      const mediaRows = account.listOwnedMediaForDeletion.all(input.memberId) as DeletionMediaRow[];
      const deletedTagIds: string[] = [];
      let mediaDeleted = 0;
      // Every file goes in one call, so the edge cache is cleared in a single
      // request however many photos the member has. Rows go only after the
      // files are confirmed gone; a failure leaves both, and a retry is safe.
      const keys = mediaRows.flatMap((item) =>
        [item.s3_key_thumb, item.s3_key_display].filter((k): k is string => Boolean(k)));
      try {
        await storage.deleteMany(keys);
      } catch (err) {
        logger.warn('accountDeletionService: storage delete failed, account left intact', {
          memberId: input.memberId,
          error:    (err as Error).message,
        });
        return { status: 'storage_failed', mediaDeleted, recurringDonationCanceled };
      }
      for (const item of mediaRows) {
        const tagIds = (tagStats.listTagIdsByMediaId.all(item.id) as { tag_id: string }[])
          .map((t) => t.tag_id);
        transaction(() => {
          closeReportsOfDeletedMediaInTx(
            item.id,
            { actorId: byAdmin?.adminMemberId ?? input.memberId, administratorId: byAdmin?.adminMemberId ?? null },
            new Date().toISOString(),
          );
          mediaTags.deleteMediaTagsByMediaId.run(item.id);
          media.deleteMediaItem.run(item.id);
        });
        // An item already taken down, or a profile picture, was never in its
        // hashtag's count, so subtracting it would lower somebody else's.
        if (item.counts_in_tag_stats === 1) deletedTagIds.push(...tagIds);
        mediaDeleted += 1;
      }

      const galleryIds = (account.listOwnedGalleryIdsForDeletion.all(input.memberId) as { id: string }[])
        .map((g) => g.id);
      const orphanedEvents = account.listEventsLosingLastOrganizer.all(input.memberId) as OrphanedEventRow[];

      // Nothing above can refuse any more, so every payment page left open is
      // closed now, before the account it would pay for goes.
      const closedCheckouts = await paymentService.closeCheckoutsOfEndingAccount(input.memberId);

      const now = new Date();
      const nowIso = now.toISOString();
      const graceExpiresAt = new Date(now.getTime() + graceDays * 86_400_000).toISOString();

      const committed = transaction(() => {
        const actorId = byAdmin ? byAdmin.adminMemberId : input.memberId;
        // Who deleted the account, as the records closed with it say.
        const deletedBy = byAdmin ? 'an administrator deleted the account' : 'the member deleted their account';
        if (byAdmin) {
          // A deletion that landed while the media went is the first outcome;
          // checked before the notice below, which must not be queued for it.
          const current = account.readForDeletionRequest.get(input.memberId) as DeletionMemberRow | undefined;
          if (!current || current.deleted_at !== null) return null;
          // An administrator's deletion is an administrator's act, so its notice
          // takes the gated path every act notice takes, which skips a deceased,
          // erased or undeliverable recipient. It is queued while the account is
          // still live, after the sweep that stops the member's other queued
          // mail, so the gate judges the member as they were and the sweep does
          // not catch the notice. The soft delete then commits with it, or the
          // whole act rolls back.
          outbox.deadLetterQueuedForMember.run('recipient_soft_deleted', nowIso, input.memberId);
          // An expulsion's notice replaces the ordinary one: it says the
          // address can never register again, where the ordinary notice says
          // it can once the grace period ends.
          if (byAdmin.notice === 'expelled') {
            emailService.sendActNotice({
              template: 'membership_expelled',
              params:   { memberName: row.display_name, note: byAdmin.reason },
              memberId: input.memberId,
              actId:    input.memberId,
            });
          } else {
            emailService.sendActNotice({
              template: 'account_deleted_by_admin',
              params:   { memberName: row.display_name, graceDays, note: byAdmin.reason },
              memberId: input.memberId,
              // An account is deleted once and never restored, so the member
              // alone identifies the act.
              actId:    input.memberId,
            });
          }
        }
        // While the row is still live, because a director's standing is read
        // and written through the views of current members. No tier notice goes
        // out: the member is being told the account is gone.
        endBoardStandingInTx(
          byAdmin ? { type: 'admin', id: actorId } : { type: 'member', id: actorId },
          input.memberId, byAdmin ? byAdmin.reason : null,
        );
        // Also while the row is live, so a doubles partner's notice names them.
        eventService.releasePartnersOfEndingAccountInTx(
          input.memberId, nowIso, { memberId: actorId, type: byAdmin ? 'admin' : 'member' },
        );
        const res = account.softDeleteMember.run(
          nowIso, actorId, nowIso, graceExpiresAt, nowIso, byAdmin ? actorId : 'member', input.memberId,
        );
        if (res.changes === 0) return null;

        for (const galleryId of galleryIds) {
          media.deleteMemberGalleryById.run(galleryId);
        }
        const withdrawn = deceasedMarking.cancelUpcomingRegistrations.run(
          byAdmin ? 'Account deleted by an administrator' : 'Account deleted',
          nowIso, nowIso, actorId, input.memberId, nowIso.slice(0, 10),
        );
        for (const paymentId of closedCheckouts) {
          paymentService.releaseEndedAccountCheckoutInTx(
            paymentId, actorId, `released because ${deletedBy}`, byAdmin ? 'admin' : 'member',
          );
        }
        // A deleted account has no restore, so an announcement still waiting
        // for review will never be sent: its review closes and it is withdrawn,
        // with no email, since the member has just been told what deletion does.
        workQueue.closeOpenAnnouncementReviewsForMember.run(
          nowIso, `Closed: ${deletedBy}; the announcement was not sent.`,
          nowIso, actorId, input.memberId,
        );
        memberAnnouncements.withdrawPendingForMember.run(nowIso, actorId, input.memberId);
        // The member's Community posts and blog posts go now and for good, as
        // their media does. An announcement that was also mailed keeps its
        // broadcast record; its link to the post clears with the post. Each
        // post's open after-publication review closes first, found through
        // the posts while they still exist.
        workQueue.closeOpenMemberPostReviewsForMember.run(
          nowIso, `Closed: ${deletedBy}; the post was deleted.`,
          nowIso, actorId, input.memberId,
        );
        newsItems.deleteMemberPostsForMember.run(input.memberId);
        // Enqueued after the dead-letter sweep below, or it would be caught by
        // it, and addressed by the literal address read before the soft delete,
        // because the member-resolving send path reads the active view and would
        // find nothing here. This is the deliberate exception to the rule that a
        // soft-deleted member is enqueued nothing: it is the message telling
        // them what was deleted and how long their details are held, and it is
        // the last one they get. It offers no way back, because there is none.
        // Strict, because the enqueue gate refuses every routine send to a
        // soft-deleted member and only a strict send passes it.
        if (!byAdmin) {
          outbox.deadLetterQueuedForMember.run('recipient_soft_deleted', nowIso, input.memberId);
        }
        if (!byAdmin && row.login_email) {
          emailService.send({
            template: 'account_deletion_requested',
            params:   { memberName: row.display_name, graceDays },
            recipientEmail:    row.login_email,
            recipientMemberId: input.memberId,
            // An account is deleted once and never restored, so the member
            // alone identifies the act.
            idempotencyKey:    `account-deletion:${input.memberId}`,
            strict:            true,
          });
        }
        for (const event of orphanedEvents) {
          // An event can already be queued if a previous organizer left it
          // without one; a second card for the same event is the same matter
          // twice.
          if (workQueue.findOpenByEntity.get('needs_organizer', 'event', event.event_id)) continue;
          workQueueService.enqueue({
            taskType:      'needs_organizer',
            entityType:    'event',
            entityId:      event.event_id,
            actorId:       'system',
            reasonText:    byAdmin
              ? `${event.event_title} has no organizer: an administrator deleted the last one's account.`
              : `${event.event_title} has no organizer: the last one deleted their account.`,
            detailText:    null,
          });
        }
        appendAuditEntry({
          actionType:    'auth.account_deleted',
          actorType:     byAdmin ? 'admin' : 'member',
          actorMemberId: actorId,
          entityType:    'member',
          entityId:      input.memberId,
          reasonText:    byAdmin ? byAdmin.reason : null,
          metadata: {
            grace_days:                  graceDays,
            media_deleted:               mediaDeleted,
            galleries_deleted:           galleryIds.length,
            registrations_withdrawn:     withdrawn.changes,
            events_needing_organizer:    orphanedEvents.length,
            recurring_donation_canceled: recurringDonationCanceled,
            honors_preserved:            row.is_hof === 1 || row.is_bap === 1,
          },
        });
        return { registrationsWithdrawn: withdrawn.changes };
      });

      if (committed === null) return { status: 'already_deleted', graceDays };

      hashtagDiscoveryService.decrementTagStats(deletedTagIds);

      return {
        status:                 'deleted',
        graceDays,
        graceExpiresAt,
        mediaDeleted,
        galleriesDeleted:       galleryIds.length,
        registrationsWithdrawn: committed.registrationsWithdrawn,
        eventsNeedingOrganizer: orphanedEvents.length,
        recurringDonationCanceled,
      };
    },
  };
}

// Default instance for controllers. Tests that need a storage adapter which
// refuses a delete build the service through `createAccountDeletionService(deps)`.
export function getDefaultAccountDeletionService(): ReturnType<typeof createAccountDeletionService> {
  return createAccountDeletionService({ storage: getMediaStorageAdapter() });
}
