/**
 * Tier-status predicates composing getTierStatus and activePlayerService.getStatus.
 *
 * Admin short-circuit: any member with `is_admin = 1` satisfies all tier
 * predicates regardless of their member_tier_grants state. On the ledger,
 * MembershipTieringService keeps admins at Tier 2+: every path that makes a
 * member an admin grants Tier 2 when they hold less, and a Tier 3 removal or
 * auto-link revert that would leave an admin below Tier 2 grants it back in the
 * same transaction. An administrator's tier override is a deliberate correction
 * and is applied as chosen, and the schema does not enforce the floor, so this
 * short-circuit is what guarantees an admin every entitlement.
 *
 * Unknown-member handling: predicates return `false` (no entitlement) when
 * `getTierStatus` throws `NotFoundError`. Callers always pass an
 * authenticated member id, so unknown ids are normally programmer errors,
 * but a member soft-deleted mid-session (rare; staging cleanup edge case)
 * is the one path where the throw can surface; treating it as "no
 * entitlement" keeps the HTTP layer's 403 path coherent rather than
 * leaking the NotFoundError to the 500 handler.
 */
import { account } from '../db/db';
import { getTierStatus } from './membershipTieringService';
import { getStatus as getActivePlayerStatus } from './activePlayerService';
import { NotFoundError } from './serviceErrors';

interface IsAdminRow {
  is_admin: number;
}

function isAdmin(memberId: string): boolean {
  const row = account.getIsAdmin.get(memberId) as IsAdminRow | undefined;
  return row?.is_admin === 1;
}

function safeTierStatus(memberId: string): string | null {
  try {
    return getTierStatus(memberId).tier_status;
  } catch (err) {
    if (err instanceof NotFoundError) return null;
    throw err;
  }
}

export function hasTier1Benefits(memberId: string): boolean {
  if (isAdmin(memberId)) return true;
  const tier = safeTierStatus(memberId);
  if (tier === null) return false;
  if (tier !== 'tier0') return true;
  return getActivePlayerStatus(memberId).is_active_player === 1;
}

/**
 * Create-club eligibility. A member may create a club only if they hold Tier 1
 * benefits (Tier 1+, admin, or a Tier 0 member with a current Active Player
 * period). A Tier 0 member without current Active Player status cannot create a
 * club; they earn Active Player first by attending a qualifying event, by being
 * vouched for, or, if they have never held it, by joining their first club that
 * has a co-leader. Creating a club grants no Active Player period.
 */
export function mayCreateClub(memberId: string): boolean {
  return hasTier1Benefits(memberId);
}

export function isTier2Plus(memberId: string): boolean {
  if (isAdmin(memberId)) return true;
  const tier = safeTierStatus(memberId);
  return tier === 'tier2' || tier === 'tier3';
}

export function isTier3(memberId: string): boolean {
  if (isAdmin(memberId)) return true;
  return safeTierStatus(memberId) === 'tier3';
}
