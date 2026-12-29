import { workQueue } from '../db/db';

/** The takedown queue's card, one per media item with an open report. */
export const MEDIA_FLAG_REVIEW_TASK = 'media_flag_review';

/**
 * Closes the takedown queue's open card for an item that is being deleted. The
 * item's reports go with its row, so a card left open would send an
 * administrator to a page that no longer exists. Every path that deletes a
 * media item runs this inside the transaction that deletes the row, and sends
 * no email: nobody decided the report, so there is no decision to tell.
 *
 * `administratorId` is the administrator who did the deleting, or null when
 * the item's owner did, because an owner does not settle a report about
 * themselves.
 */
export function closeReportsOfDeletedMediaInTx(
  mediaId: string,
  by: { actorId: string; administratorId: string | null },
  nowIso: string,
): void {
  workQueue.resolveOpenByEntity.run(
    nowIso, by.administratorId, 'deleted', 'Closed: the item was deleted.',
    nowIso, by.actorId,
    MEDIA_FLAG_REVIEW_TASK, 'media_item', mediaId,
  );
}
