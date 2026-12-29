/**
 * AvatarService -- member avatar upload, processing, and atomic replacement.
 *
 * Owns:
 *   - Avatar input validation (JPEG/PNG magic-byte detection, 5 MB cap)
 *   - The words each of its refusals is told in
 *   - Processing to thumb + display variants via the image-processing adapter
 *   - Atomic avatar swap: prior avatar row deleted and the new one inserted,
 *     tagged `#by_<slug>`, and audited in one transaction
 *   - The address a stored avatar is served from, which every reader resolves
 *     through `buildAvatarUrl` rather than turning a storage key into a URL by
 *     hand: the storage adapter differs before and after go-live.
 *
 * Does not own:
 *   - The form the photo arrives on, or any other field of it. MemberService
 *     runs the one profile save and hands this service the photo together with
 *     the write of the other changed fields.
 *   - Taking a picture down. That is a moderation act, and
 *     MediaModerationService owns it, whether an administrator reached it from
 *     a report or from the member's record. A second removal path here would
 *     hide the row one way and delete it another, and the two would drift.
 *   - Image transformation internals (ImageProcessingAdapter)
 *   - Storage/CDN mechanics (MediaStorageAdapter)
 *   - Non-avatar member media (CuratorMediaService) or avatar rendering
 *     (profile shaping reads the keys)
 *
 * Required patterns:
 *   - One avatar per member (partial UNIQUE index `ux_media_avatar_per_member`);
 *     replacement is delete-then-insert inside the transaction.
 *   - Storage keys are per upload, `{memberId}/detached/{mediaId}-thumb.jpg`
 *     and `-display.jpg`, the media id generated before the puts, so every
 *     served address belongs to one upload and its bytes never change; the
 *     same media id is the `?v=` cache-bust version.
 *   - Storage puts happen BEFORE the transaction opens; a failed put means
 *     the DB never changes, whatever was already stored is removed, and
 *     PhotoStorageUnavailableError is raised. If the transaction fails, the just-stored objects
 *     are deleted (best effort, a failed delete logged at error, because
 *     nothing tries it again) and the transaction's error propagates.
 *   - A caller's own synchronous write (`alongside`) runs inside the same
 *     transaction, so the photo and that write land together or not at all.
 *   - Replacement reads the prior avatar's stored keys inside the transaction
 *     and, once it commits, deletes those objects through the storage adapter,
 *     which also clears their addresses from the edge cache. Best effort: a
 *     failed delete is logged at error and never fails the member's upload.
 *   - Per-member upload throttle (config-tunable, admin-exempt).
 *
 * Persistence:
 *   media_items, media_tags, tags, audit_entries, members.avatar_media_id,
 *   work_queue_items, and whatever the caller's `alongside` write touches.
 *
 * Side effects:
 *   - audit_entries append (media.member_uploaded, mediaType avatar)
 *   - work-queue close of the replaced picture's open report, emailing nobody
 *   - storage adapter puts (thumb + display)
 *   - storage adapter deletes with edge-cache clear (the replaced avatar's
 *     objects; the new objects when the transaction fails)
 *
 * Service shape: factory `createAvatarService({ storage, imageProcessor })`
 * with the `getDefaultAvatarService()` default wiring; tests inject stubs.
 */
import { randomUUID } from 'crypto';
import { media, mediaTags as mediaTagsDb, transaction, ExistingAvatarRow } from '../db/db';
import { detectImageType, RENDITION_IMAGE_MIME } from '../lib/imageProcessing';
import { waitInMinutes } from '../lib/waitText';
import { notAPictureMessage, photoTooLargeMessage } from '../lib/photoRefusalText';
import { MediaStorageAdapter, getMediaStorageAdapter } from '../adapters/mediaStorageAdapter';
import { ImageProcessingAdapter, getImageProcessingAdapter } from '../adapters/imageProcessingAdapter';
import { RateLimitedError, ValidationError } from './serviceErrors';
import { rejectImageAsValidation } from './imageRejection';
import { closeReportsOfDeletedMediaInTx } from './deletedMediaReports';
import { storeUploadedFiles } from './uploadStorage';
import { hit as rateLimitHit } from './rateLimitService';
import { readIntConfig } from './configReader';
import { runSqliteRead } from './sqliteRetry';
import { appendAuditEntry } from './auditService';
import { logger } from '../config/logger';

export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
export const AVATAR_TOO_LARGE_MESSAGE = photoTooLargeMessage(AVATAR_MAX_BYTES, 'press Save');
export const AVATAR_NOT_A_PICTURE_MESSAGE = notAPictureMessage('press Save');

// The name is recorded for the member's reference only, so a very long one is
// cut rather than refused.
const SOURCE_FILENAME_MAX_LEN = 120;

// Avatars carry exactly one tag: the uploader marker `#by_<member_slug>`.
// No `#curated`, no event/club/freeform tags. The marker names the
// uploader; every gallery leaves avatars out. Mirrors the FH avatar
// handling in scripts/seed_fh_curator.py seed_item.
const UPLOADER_TAG_PREFIX = '#by_';

export interface AvatarServiceDeps {
  storage: MediaStorageAdapter;
  imageProcessor: ImageProcessingAdapter;
}

// Default-wired factory for controllers. Test seams continue to use
// `createAvatarService(deps)` with fakes. See `getDefaultCuratorMediaService`
// for the rationale (controllers must not import adapter getters).
export function getDefaultAvatarService(): ReturnType<typeof createAvatarService> {
  return createAvatarService({
    storage: getMediaStorageAdapter(),
    imageProcessor: getImageProcessingAdapter(),
  });
}

/**
 * The address a stored avatar is served from, with a cache-bust version tied to
 * the media item id. Lives here because this service owns the avatar's whole
 * lifecycle, and every reader of one has to agree on the address: the storage
 * adapter differs before and after go-live, so the key is never turned into a
 * URL by hand, and the version suffix is the only thing that makes a replaced
 * picture visible through a browser or edge cache.
 */
export function buildAvatarUrl(thumbKey: string | null, mediaId: string | null): string | null {
  if (!thumbKey) return null;
  const base = getMediaStorageAdapter().constructURL(thumbKey);
  return mediaId ? `${base}?v=${encodeURIComponent(mediaId)}` : base;
}

export function createAvatarService(deps: AvatarServiceDeps) {
  const { storage, imageProcessor } = deps;
  return {
    async uploadAvatar(
      memberId: string,
      slug: string,
      fileBuffer: Buffer,
      sourceFilename: string,
      opts: {
        actorIsAdmin?: boolean;
        /** Database writes that must land with the photo; synchronous. */
        alongside?: () => void;
      } = {},
    ): Promise<void> {
      // Per-member upload throttle; admins are exempt. The controller is the
      // source of truth for the role flag, matching the gallery inputs.
      if (!opts.actorIsAdmin) {
        const max = readIntConfig('avatar_upload_rate_limit_per_hour', 10);
        const rl = rateLimitHit(`avatar-upload:${memberId}`, max, 60);
        if (!rl.allowed) {
          throw new RateLimitedError(
            `You have changed your photo too many times. Choose it again and press Save in ${waitInMinutes(rl.retryAfterSeconds)}, or press Save now without it.`,
            rl.retryAfterSeconds,
          );
        }
      }
      if (fileBuffer.length > AVATAR_MAX_BYTES) {
        throw new ValidationError(AVATAR_TOO_LARGE_MESSAGE);
      }

      // Cheap reject before crossing the worker process boundary; the worker
      // re-validates as defense-in-depth.
      const imageType = detectImageType(fileBuffer);
      if (!imageType) {
        throw new ValidationError(AVATAR_NOT_A_PICTURE_MESSAGE);
      }

      const processed = await rejectImageAsValidation(imageProcessor.processAvatar(fileBuffer));

      // A fresh key per upload, so the bytes behind any address ever served
      // never change and the immutable year-long edge cache stays truthful.
      const mediaId = randomUUID();
      const thumbKey = `${memberId}/detached/${mediaId}-thumb.jpg`;
      const displayKey = `${memberId}/detached/${mediaId}-display.jpg`;

      await storeUploadedFiles(storage, [
        { key: thumbKey, data: processed.thumb },
        { key: displayKey, data: processed.display },
      ]);

      const now = new Date().toISOString();

      // Delete old avatar (if any) and insert new one in a single transaction.
      // ON DELETE SET NULL on members.avatar_media_id handles detaching automatically.
      // ON DELETE CASCADE on media_tags.media_id wipes any prior avatar's
      // tag rows automatically as part of the deleteMediaItem.
      const uploaderTag = `${UPLOADER_TAG_PREFIX}${slug.toLowerCase()}`;
      let replacedKeys: string[] = [];
      try {
        transaction(() => {
          const existing = runSqliteRead('getExistingAvatar', () =>
            media.getExistingAvatarMediaId.get(memberId),
          ) as ExistingAvatarRow | undefined;

          if (existing) {
            closeReportsOfDeletedMediaInTx(existing.id, { actorId: memberId, administratorId: null }, now);
            media.deleteMediaItem.run(existing.id);
            replacedKeys = [existing.s3_key_thumb, existing.s3_key_display];
          }

          media.insertAvatarPhoto.run(
            mediaId, now, now,
            memberId, now,
            thumbKey, displayKey,
            processed.widthPx, processed.heightPx,
            sourceFilename.slice(0, SOURCE_FILENAME_MAX_LEN), RENDITION_IMAGE_MIME,
          );

          // Single tag: `#by_<slug>`. Reuse the existing tag row if one is
          // already in the tags table (every member upload of this member
          // points at the same tag id), otherwise create it.
          const tagRow = mediaTagsDb.findTagByNormalized.get(uploaderTag) as { id: string } | undefined;
          let tagId: string;
          if (tagRow) {
            tagId = tagRow.id;
          } else {
            tagId = `tag_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
            mediaTagsDb.insertTag.run(tagId, now, memberId, now, memberId, uploaderTag, uploaderTag);
          }
          const mediaTagId = `mtag_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
          mediaTagsDb.insertMediaTag.run(mediaTagId, now, memberId, now, memberId, mediaId, tagId, uploaderTag);

          media.setMemberAvatar.run(mediaId, now, memberId);

          // Audit the state change inside the same transaction so a failed append
          // rolls back the whole avatar swap. Matches the member-photo path's
          // 'media.member_uploaded' taxonomy (mediaType distinguishes avatar/photo).
          appendAuditEntry({
            actionType: 'media.member_uploaded',
            actorType: 'member',
            actorMemberId: memberId,
            entityType: 'media_item',
            entityId: mediaId,
            metadata: { mediaType: 'avatar' },
          });

          opts.alongside?.();
        });
      } catch (err) {
        // The new objects were stored before the transaction opened; nothing
        // will ever reference them, so remove them rather than leave orphans.
        // The transaction's own failure is the signal that must propagate.
        try {
          await storage.deleteMany([thumbKey, displayKey]);
        } catch (cleanupErr) {
          logger.error('avatarService: compensating storage delete failed; objects orphaned', {
            keys: [thumbKey, displayKey],
            error: (cleanupErr as Error).message ?? String(cleanupErr),
          });
        }
        throw err;
      }

      // The replaced picture is unreachable from the database once the swap
      // commits. Deleting it through the adapter also clears its addresses
      // from the edge cache. The member's new avatar is already live, so a
      // failure does not fail the upload; it is an error because the old
      // picture stays reachable and nothing tries the delete again.
      if (replacedKeys.length > 0) {
        try {
          await storage.deleteMany(replacedKeys);
        } catch (err) {
          logger.error('avatarService: storage delete of replaced avatar failed', {
            keys: replacedKeys,
            error: (err as Error).message ?? String(err),
          });
        }
      }
    },
  };
}
