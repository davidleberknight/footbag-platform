/**
 * AdminBootstrapService -- production administrator bootstrap: the first
 * administrator, and the recovery when none of the others can serve.
 *
 * Owns the single-shot SSM-token claim. The operator's script stores one JSON
 * value: the token, the profile slug of the one member who may claim it, the
 * operator's reason and the expiry. That member, signed in and submitting the
 * matching token before it expires, receives is_admin=1 plus the Tier 2
 * invariant grant (nothing, for a claimant already at Tier 2 or 3) plus one
 * admin.bootstrap_grant audit row in one transaction. The service writes that
 * row itself, so it is written whatever the claimant's tier; it carries the
 * operator's reason, whether the tier grant applied, and the ids of every
 * member who already held the role.
 *
 * The grant does not ask whether an administrator exists: one who is lost still
 * holds the role, and that is when recovery is needed. It only ever adds an
 * administrator. What closes the path is the value itself, which names one
 * member and one day, and the claimant's own flag, which a second concurrent
 * claim finds set; the SSM parameter is deleted after a successful grant as
 * cleanup. Every failure shape (absent, mismatch, malformed, expired, another
 * member's token, a claimant who already holds the role, an account the role is
 * refused for, such as the platform's own) returns the same non-revealing result and leaves the parameter in place, so the endpoint
 * cannot be used to probe token state.
 *
 * Side effects, in the grant's transaction: the audit row, the admin-alerts
 * subscription, the role notice to the new administrator, and a recovery notice
 * to every other administrator who can sign in.
 *
 * The claim is rate-limited per IP and per member over a configurable window
 * (config keys bootstrap_claim_rate_limit_max_per_ip / _per_member, default 5;
 * bootstrap_claim_rate_limit_window_minutes, default 60). Both limits throw
 * RateLimitedError, which the controller maps to HTTP 429 with Retry-After and
 * the same non-revealing body as every other failure shape.
 *
 * Does not own: steady-state admin grants (A_Manage_Admin_Role) or the
 * dev/staging allowlist bootstrap (src/dev-bootstrap/runtime.ts).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { account, adminRole, registration, transaction } from '../db/db';
import { config } from '../config/env';
import { getSecretsAdapter } from '../adapters/secretsAdapter';
import { adminRoleRefusal, applyAdminTier2InvariantGrantInTx } from './membershipTieringService';
import { appendAuditEntry } from './auditService';
import { emailService } from './emailService';
import { recordOperationalError } from './operationalErrors';
import { hit as rateLimitHit } from './rateLimitService';
import { readIntConfig } from './configReader';
import { RateLimitedError } from './serviceErrors';

function tokenParameterName(): string {
  // footbagEnv is unset on workstations (no AWS prefix); the development
  // name keeps the flow exercisable locally against the stub adapter.
  return `/footbag/${config.footbagEnv ?? 'development'}/app/bootstrap/admin_token`;
}

function constantTimeMatch(a: string, b: string): boolean {
  // Hash both sides so the comparison length never depends on the inputs.
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** What the operator's script stored: the token and the one use it is good for. */
interface StoredClaim {
  token: string;
  memberSlug: string;
  reason: string;
  expiresAtMs: number;
}

const EXPIRES_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Read the stored value, or null when any part of it is missing or not what the script writes. */
function parseStoredClaim(stored: string): StoredClaim | null {
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { token, member, reason, expires_at: expiresAt } = value as Record<string, unknown>;
  if (typeof token !== 'string' || !token) return null;
  if (typeof member !== 'string' || !member.trim()) return null;
  if (typeof reason !== 'string' || !reason.trim()) return null;
  if (typeof expiresAt !== 'string' || !EXPIRES_AT.test(expiresAt)) return null;
  const expiresAtMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresAtMs)) return null;
  return { token, memberSlug: member.trim().toLowerCase(), reason: reason.trim(), expiresAtMs };
}

export type BootstrapClaimResult = { status: 'granted' } | { status: 'invalid' };

async function claimBootstrapAdmin(
  memberId: string,
  submittedToken: string,
  ip: string,
): Promise<BootstrapClaimResult> {
  const windowMinutes = readIntConfig('bootstrap_claim_rate_limit_window_minutes', 60);
  const ipRl = rateLimitHit(`bootstrap-claim-ip:${ip}`, readIntConfig('bootstrap_claim_rate_limit_max_per_ip', 5), windowMinutes);
  if (!ipRl.allowed) {
    throw new RateLimitedError('Too many attempts. Please try again later.', ipRl.retryAfterSeconds);
  }
  const memberRl = rateLimitHit(`bootstrap-claim:${memberId}`, readIntConfig('bootstrap_claim_rate_limit_max_per_member', 5), windowMinutes);
  if (!memberRl.allowed) {
    throw new RateLimitedError('Too many attempts. Please try again later.', memberRl.retryAfterSeconds);
  }

  const token = submittedToken.trim();
  if (!token) return { status: 'invalid' };

  const stored = await getSecretsAdapter().getAbsolute(tokenParameterName());
  if (stored === undefined) return { status: 'invalid' };
  const claim = parseStoredClaim(stored);
  if (!claim) return { status: 'invalid' };
  if (!constantTimeMatch(token, claim.token)) return { status: 'invalid' };
  if (Date.now() >= claim.expiresAtMs) return { status: 'invalid' };
  const claimant = account.findOwnSlugById.get(memberId) as { slug: string } | undefined;
  if (claimant?.slug.toLowerCase() !== claim.memberSlug) return { status: 'invalid' };
  if (adminRoleRefusal(memberId) !== null) return { status: 'invalid' };

  const now = new Date().toISOString();
  const granted = transaction(() => {
    // Named one by one as member_id, the key a member's own history is read by.
    const existingAdmins = (adminRole.listAllHolderIds.all() as { id: string }[]).map((r) => ({ member_id: r.id }));
    // Changes nothing for a claimant who already holds the role, so a second
    // concurrent claim, whose synchronous transaction runs after this one
    // commits, grants nothing and writes nothing.
    if (registration.grantFirstAdmin.run(now, memberId).changes === 0) return false;
    // The tier primitive writes the Tier 2 ledger row when the claimant is
    // below Tier 2, and nothing when they already hold it, so the grant's
    // audit row is written here, once, whatever the claimant's tier: the role
    // change is the event being recorded, and a claimant who already held
    // Tier 2 (an honour or a purchase) is made administrator all the same.
    const via = { via: 'bootstrap_claim', env: config.footbagEnv ?? 'development' };
    const tier = applyAdminTier2InvariantGrantInTx(memberId, 'admin_bootstrap.admin_tier2', via, { emitAudit: false });
    const auditId = appendAuditEntry({
      actionType:    'admin.bootstrap_grant',
      actorType:     'system',
      actorMemberId: null,
      entityType:    'member',
      entityId:      memberId,
      reasonText:    claim.reason,
      metadata:      {
        from: tier.fromTier, to: tier.applied ? 'tier2' : tier.fromTier, tier2_granted: tier.applied,
        existing_admins: existingAdmins,
        ...via,
      },
    });
    emailService.sendActNotice({
      template: 'admin_role_change', params: { action: 'granted' }, memberId, actId: auditId,
    });
    for (const other of adminRole.listOtherAdministratorsAbleToSignIn.all(memberId) as { id: string }[]) {
      emailService.sendActNotice({
        template: 'admin_added_by_recovery', params: {}, memberId: other.id, actId: auditId,
      });
    }
    return true;
  });

  // The same non-revealing shape every other failure returns, and the token is
  // left for the operator.
  if (!granted) return { status: 'invalid' };

  // Consume the single shot. Deletion failure leaves the grant in place
  // (it committed) but the token open until it expires: loud operational signal
  // so the operator deletes the parameter by hand.
  try {
    await getSecretsAdapter().deleteAbsolute(tokenParameterName());
  } catch (err) {
    recordOperationalError({
      actionType: 'admin.bootstrap_token_delete_failed',
      entityType: 'member',
      entityId:   memberId,
      reasonText: 'Bootstrap admin granted but the SSM token parameter could not be deleted; delete it manually.',
      cause:      err,
      metadata:   { parameter: tokenParameterName() },
    });
  }

  return { status: 'granted' };
}

export const adminBootstrapService = { claimBootstrapAdmin };
