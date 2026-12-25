/**
 * Shared refusals for an administrator's act on a member, asked by the service
 * method that writes it.
 *
 * The route gate already admits administrators only. `assertAdministrator` asks
 * the member row again at the write, so a request that reached the service some
 * other way is refused with the same outcome. It guards the administrator's own
 * commit methods, never a preview, a scheduled job, the recovery claim or an
 * act a member performs on their own account.
 *
 * Reads members only; writes nothing.
 */
import { account, adminRole } from '../db/db';
import { ForbiddenError, NotFoundError, ValidationError } from './serviceErrors';

export function isAdministrator(memberId: string): boolean {
  const row = adminRole.getIsAdmin.get(memberId) as { is_admin: number } | undefined;
  return row?.is_admin === 1;
}

export function assertAdministrator(
  actorMemberId: string, message = 'Only an administrator can do this.',
): void {
  if (!isAdministrator(actorMemberId)) throw new ForbiddenError(message);
}

/** A deleted or erased account holds no standing left to correct. */
export function assertStandingCorrectable(memberId: string): void {
  const row = account.findMemberForAdminRecord.get(memberId) as
    | { deleted_at: string | null; account_erased: number }
    | undefined;
  if (!row) throw new NotFoundError(`member ${memberId} not found`);
  if (row.deleted_at !== null || row.account_erased === 1) {
    throw new ValidationError('This account is deleted, so its membership standing cannot be changed.');
  }
}
