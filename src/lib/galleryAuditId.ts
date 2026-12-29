/**
 * The name a member gallery goes by in its own audit entries.
 *
 * A member gallery's id is its public address, made of the owner's profile
 * address and the gallery's name. The ledger is immutable and account erasure
 * cannot reach it, so those entries never hold the id itself. A plain
 * SHA-256 would be no protection, because both halves can be guessed, hashed
 * and compared. A keyed hash still gives every entry about one gallery the same
 * value, which is how a repeated delete finds the member's own earlier one.
 *
 * The key is derived from the session secret under a fixed purpose label, as
 * the other keyed hashes here are, so no further secret has to be provisioned.
 */
import { createHmac } from 'node:crypto';
import { config } from '../config/env';

function hashKey(): Buffer {
  return createHmac('sha256', config.sessionSecret).update('gallery-audit-id-v1').digest();
}

/** The member gallery's id, hashed under the derived key. */
export function memberGalleryAuditId(galleryId: string): string {
  return createHmac('sha256', hashKey()).update(galleryId).digest('hex');
}
