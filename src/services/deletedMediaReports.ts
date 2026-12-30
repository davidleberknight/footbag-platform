import { workQueue } from '../db/db';

/** The takedown queue's card, one per media item with an open report. */
export const MEDIA_FLAG_REVIEW_TASK = 'media_flag_review';

/** The card raised when a takedown hid an item but its stored files survived. */
export const MEDIA_STORAGE_REMOVAL_TASK = 'media_takedown_storage_removal';

/**
 * Closes every open card about an item that is being deleted: the takedown
 * queue's, whose reports go with the item's row, and the one saying a removed
 * item's stored files are still there, whose retry needs that row. Either left
 * open would send an administrator to something that no longer exists. Every path
 * that deletes a media item runs this inside the transaction that deletes the
 * row, and sends no email: nobody decided the report, so there is no decision to
 * tell.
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
  for (const taskType of [MEDIA_FLAG_REVIEW_TASK, MEDIA_STORAGE_REMOVAL_TASK]) {
    workQueue.resolveOpenByEntity.run(
      nowIso, by.administratorId, 'deleted', 'Closed: the item was deleted.',
      nowIso, by.actorId,
      taskType, 'media_item', mediaId,
    );
  }
}
