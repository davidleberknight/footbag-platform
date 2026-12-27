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
 * Also holds the two readings of a member's discipline that more than one
 * service asks: whether a board suspension still runs, and whether the board
 * has expelled the member.
 *
 * Reads members and the board's decisions only; writes nothing.
 */
import { account, adminRole, memberDiscipline } from '../db/db';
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

/**
 * A board suspension still running today. It ends on its end date, whether or
 * not the daily pass has cleared the date from the row yet.
 */
export function boardSuspensionRuns(row: { restricted_until: string | null }, now: Date = new Date()): boolean {
  return row.restricted_until !== null && row.restricted_until > now.toISOString().slice(0, 10);
}

/**
 * The board has expelled this member. The decision on file is the evidence,
 * because the account can outlast it while its deletion is still finishing.
 */
export function isExpelled(memberId: string): boolean {
  return (memberDiscipline.listDecisionsForMember.all(memberId) as Array<{ outcome: string }>)
    .some((decision) => decision.outcome === 'expelled');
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
