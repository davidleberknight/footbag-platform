/**
 * MembershipTieringService -- membership tier ledger.
 *
 * Owns:
 *   - Membership-tier ledger writes (`member_tier_grants`)
 *   - HoF/BAP Tier 2 grants, the badge and induction-year columns they set, and
 *     the correction that takes a grant made in error back
 *   - Tier 3 governance set/remove, and the board badge that goes with it,
 *     whether an administrator confers it or a director's legacy claim inherits it
 *   - Admin tier corrections
 *   - Admin-role grant and revoke (story A_Manage_Admin_Role)
 *   - The administrator-loss recruitment alert: the revoke-time raise and the
 *     daily sweep that finds administrators who can no longer serve (story
 *     SYS_Detect_Admin_Loss)
 *   - `getTierStatus(memberId)` -- the sole authoritative membership-tier read path
 *   - `paymentGrantedTier(paymentId)` -- whether one payment granted a tier,
 *     read from the ledger row linked to it
 *   - `tierBadgeShort(tierStatus)` -- the one home for the row-level tier badge
 *     label, so the club roster, member search and media uploader credit cannot
 *     drift apart on what a tier is called in a list
 *
 * Does not own:
 *   - Payment row writes and Stripe webhook processing (PaymentService).
 *     This service exposes `applyPurchaseGrant` which PaymentService invokes
 *     inside its webhook-success branch to write the tier-grant ledger row.
 *   - Registration (CompetitionParticipationService)
 *   - Active Player lifecycle (ActivePlayerService -- this service calls
 *     `endOnTierUpgrade` / `endOnTier3Grant` in the same transaction as the tier
 *     write, but does not own the AP ledger)
 *   - Official roster reads (OfficialRosterService)
 *
 * Required patterns:
 *   - Append-only ledger. UPDATE/DELETE blocked by DB triggers.
 *   - `getTierStatus` derives from `member_tier_current` (the authoritative view).
 *   - Every ledger row goes through the one insert helper, which stamps
 *     `created_at` strictly later than the member's newest existing row, read in
 *     the same write transaction. The view takes the latest-stamped row as the
 *     current tier, so a wall clock stepping backward between two writes must
 *     not make the newer row read as older, and no tie is left for an id to
 *     break, since ids rise only within one process. Other columns written alongside (the badge's
 *     `updated_at`, the audit row) keep the true time.
 *   - Lifetime tier semantics: tier0/tier1/tier2/tier3 never expire, never decrement
 *     on refund. Tier 3 is governance-conferred and carries an underlying tier
 *     (tier1 or tier2) the member returns to when governance ends.
 *   - A purchase grant reports whether it granted. The downgrade guard keeps a
 *     member at or above the purchased tier, which is correct, but the member
 *     was charged and received nothing; returning an indistinguishable success
 *     let that over-charge vanish. `PurchaseGrantResult` discriminates the two
 *     so the caller can raise it for an administrator.
 *   - Source-linkage discipline: tier grants link only to `related_payment_id`,
 *     admin overrides, HoF/BAP grants, Tier 3 governance changes, or legacy
 *     migration; no event/vouch/club source FK.
 *   - `governance_set` requires non-null `new_underlying_tier_status`;
 *     `governance_removed` requires non-null `old_underlying_tier_status`.
 *   - HoF/BAP grant on a Tier 3 member writes `governance_set` updating
 *     `new_underlying_tier_status = tier2`; otherwise writes a plain Tier 2 grant.
 *   - At most one honor grant per member per honor: a grant of an honor the
 *     member already holds writes nothing inside the grant transaction (no ledger
 *     row, audit row, or congrats email) and returns `own_repeat` when this
 *     actor's grant with the same induction year is the one standing, otherwise
 *     `already_held`. HoF and BAP are independent; a member may hold one of each.
 *   - "Holds this honor" is decided by the ledger, not by a single row: a grant
 *     counts unless a later removal row withdraws it. The ledger is append-only,
 *     so a grant made in error stays visible as history and the honor can be
 *     granted again afterwards.
 *   - A grant sets its badge column and induction year in the same transaction
 *     as the tier row, and carries a composed reason on both the ledger row and
 *     the audit row. A badge set without its tier row, or an honor grant with a
 *     null reason, are the two failures this prevents.
 *   - Taking back an honor clears the badge and its year, unless the member's
 *     claimed competition record carries the same honor, when both stay. It
 *     leaves the membership tier alone: a member may hold that tier for reasons unconnected
 *     to the honor, and a correction does not guess which.
 *   - Refund does not write a `revoke` row.
 *   - An administrator's reason (tier override, honor removal, board change,
 *     admin-role grant and revoke) is cleaned with the shared text sanitizer
 *     before it is validated, so markup alone never passes as a reason. It is
 *     required where someone loses something: a tier lowered, an honor taken
 *     back, the administrator role revoked. Elsewhere it is optional, and the
 *     rows hold null without one.
 *   - A legacy-claim grant never lowers the member's tier: a member's claimed
 *     bases are evaluated together, so a lower later source never discards a
 *     higher tier an earlier claimed source conferred (a floor guard mirroring
 *     the purchase grant). A sitting director stays at Tier 3, and a claim that
 *     brings Tier 2 raises the tier under the seat instead. A marker row is
 *     still written for every claim, and an audit row only for a claim that
 *     changed the tier or the tier under a seat.
 *   - A claim of a director's legacy account (the board flag set on the current
 *     roster at cutover) writes a second row in the same transaction: a
 *     `governance_set` to Tier 3 with reason `legacy.claim_board_grant`, through
 *     the same write an administrator's board grant uses, so the reversion tier,
 *     the Active Player ending and the badge follow the same rules. The distinct
 *     reason code is what lets a revert of the claim take that standing back
 *     without touching standing an administrator conferred.
 *   - Admin-role grant establishes Tier 2 rather than requiring it: in one
 *     transaction it sets `is_admin=1`, writes a `member_tier_grants` row when
 *     the target holds less than Tier 2 (a Tier 2 or Tier 3 target keeps its
 *     tier), appends an admin-actor audit row recording the tier movement, and
 *     subscribes the member to `admin-alerts`. Administrators are unpaid
 *     volunteers, so none pays for a tier in order to serve. Revoke is self-revoke-guarded (an admin cannot revoke their
 *     own role, so at least one admin always remains); it sets `is_admin=0`,
 *     audits, and unsubscribes the member from `admin-alerts` only, leaving
 *     other list subscriptions untouched. Both queue the affected-member
 *     notification inside the same transaction.
 *   - Every administrator act here that tells its member (a tier override that
 *     changes the tier, board standing set or cleared, an honor grant, an
 *     admin-role grant or revoke) queues that notice best-effort inside the
 *     act's transaction, keyed on the act's audit row. Removing an honor
 *     granted in error leaves the tier alone, so it sends nothing; its audit
 *     row keeps the induction year it cleared, or records that the badge stayed.
 *   - An automatic tier write never leaves a sitting administrator below
 *     Tier 2: a Tier 3 removal or auto-link revert that would do so is followed
 *     in the same transaction by the role's Tier 2 grant, recorded on that
 *     operation's own audit row. An administrator's tier override is a
 *     deliberate correction and is applied as chosen. A purchase, honor or
 *     claim grant never lowers a tier, so needs no check.
 *   - Every admin-provisioning path (steady-state grant plus the bootstrap and
 *     dev-repair callers of the Tier 2 invariant grant) subscribes the member to
 *     `admin-alerts`, so the work-queue fan-out reaches every admin.
 *   - The administrator-loss alert is idempotent per administrator: once an item
 *     names that member, a further raise is a no-op, which is what makes the
 *     daily sweep safe to re-run. Dismissing the item settles the loss and keeps
 *     it settled, since the states the sweep reads outlive the alert; only a
 *     sign-in after the dismissal makes that administrator alertable again. The
 *     revoke-time raise commits inside
 *     the revoke transaction so the role change and its alert cannot separate;
 *     the sweep raises each administrator in its own transaction so one failing
 *     row cannot abort the pass. The sweep reads and alerts only: it changes no
 *     `is_admin` value, because granting and revoking stay deliberate human acts.
 *   - When the sweep finds no administrator who can sign in and has done so
 *     within the inactivity window, it logs that at error level on every run.
 *     The recruitment alert's queue item and mailing list reach only
 *     administrators, so with none left, or none reading, the operator alarm is
 *     the one signal that reaches the System Administrator who recovers the role.
 *   - Tier 0 Active Player ending on purchase, an administrator's tier override
 *     or a Tier 3 grant runs in the same transaction as the tier write (calls
 *     `ActivePlayerService.endOnTierUpgrade` or `endOnTier3Grant`).
 *   - Deleting or expelling a director, or marking one deceased, ends their
 *     board standing through `endBoardStandingInTx`, in the caller's
 *     transaction, with the same ledger and audit rows an administrator's
 *     removal writes. It sends no tier notice: a deletion's own notice covers
 *     it, and a deceased member is sent nothing.
 *   - Board standing is refused for a deceased member, a member the board has
 *     expelled or whose suspension still runs, and the platform's own account
 *     (`boardStandingRefusal`), in the search, on the preview and in the write
 *     alike. An administrator's own restriction does not refuse it, taking a
 *     director off the board is never refused for these states, and the
 *     standing a legacy claim inherits is outside this rule.
 *   - Every administrator act here re-reads that its actor is an administrator
 *     (`assertAdministrator`), and a tier override is refused on a deleted or
 *     erased account.
 *   - The administrator role is refused for a restricted or deceased member and
 *     for the platform's own account (`adminRoleRefusal`), on the preview, the
 *     grant and the recovery claim alike.
 *   - `tierAfterBoardStanding` is the one answer to what a director returns to,
 *     so a page never names a tier the removal would not save. Both read the
 *     underlying tier in force, never the one recorded when the seat was set.
 *
 * Persistence:
 *   member_tier_grants, member_tier_current, members (flag and role fields),
 *   audit_entries, outbox_emails, mailing_list_subscriptions, work_queue_items.
 *
 * Side effects:
 *   - audit_entries append
 *   - outbox_emails enqueue (tier change on an override or a board standing
 *     change, congratulatory HoF/BAP, admin-role change, admin-alerts fan-out
 *     on an administrator-loss raise)
 *   - mailing_list_subscriptions upsert (admin-alerts subscribe on admin
 *     provisioning/grant; unsubscribe on revoke)
 *   - work_queue_items insert (administrator-loss recruitment alert)
 *   - operational-error audit + alarm on a failed sweep row
 *   - alarm (error log line) on every sweep that finds no administrator left
 *
 * Service shape: singleton object (no external adapters).
 */
import {
  account,
  adminRole,
  mailingListSubscriptions,
  memberTier,
  workQueue,
  transaction,
  type MemberTierCurrentRow,
  type MemberTierGrantLatestRow,
} from '../db/db';
import { appendAuditEntry, findStandingOwnAct, type AuditActorType } from './auditService';
import { emailService } from './emailService';
import { ConflictError, NotFoundError, ValidationError } from './serviceErrors';
import {
  assertAdministrator, assertStandingCorrectable, boardSuspensionRuns, isAdministrator, isExpelled,
} from './adminActGuards';
import { endOnTier3Grant, endOnTierUpgrade } from './activePlayerService';
import { workQueueService, ADMIN_LOSS_TASK_TYPE } from './workQueueService';
import { readIntConfig } from './configReader';
import { recordOperationalError } from './operationalErrors';
import { logger } from '../config/logger';
import { uuidv7Hex } from './uuidv7';
import { laterStamp } from '../lib/ledgerStamp';
import { cleanUserText, optionalReason } from '../lib/textSanitizer';
import { TIER_NAMES, type MemberTier } from '../lib/tierNames';

const REASON_TEXT_MAX_LENGTH = 4000;

// The admin-only notification list every admin is subscribed to. Holding the
// admin role is the consent: the work-queue fan-out targets this list, so an
// admin who is not subscribed receives none of those operational alerts.
const ADMIN_ALERTS_LIST_SLUG = 'admin-alerts';
const ADMIN_ROLE_REASON_MAX = 500;

export { TIER_NAMES, type MemberTier };
export type UnderlyingTier = 'tier1' | 'tier2';

// The tier badge for a row-level chip: a club roster entry, a member search
// result, a media uploader credit. Tier 0 carries no badge, so a row shows a
// badge only when the member holds a purchased or governance tier.
export const TIER_BADGE_SHORT: Partial<Record<MemberTier, string>> = {
  tier1: TIER_NAMES.tier1,
  tier2: TIER_NAMES.tier2,
  tier3: TIER_NAMES.tier3,
};

/** The row-level tier badge, or null for Tier 0 and for an unknown value. */
export function tierBadgeShort(tierStatus: string | null | undefined): string | null {
  if (!tierStatus) return null;
  return TIER_BADGE_SHORT[tierStatus as MemberTier] ?? null;
}

export interface TierStatus {
  tier_status: MemberTier;
  underlying_tier_status: UnderlyingTier | null;
}

/**
 * Legacy standings a claim grants from. A director's board standing is granted
 * separately, by `applyLegacyClaimBoardGrantInTx`, on top of the tier these set.
 */
export interface LegacyClaimStandings {
  hasHof: boolean;
  hasBap: boolean;
  everPaidTier2: boolean;
  everPaidTier1Lifetime: boolean;
  tier1AnnualActive: boolean;
}

// UUIDv7-suffixed ID so back-to-back grants (same wall-clock ms) sort in
// insertion order under the view's (created_at, id) tiebreaker, which
// member_tier_current relies on when created_at ties. The shared uuidv7Hex
// generator carries a 48-bit ms timestamp prefix (any two ids minted in
// different ms are lex-comparable) and, within one process, a monotonic
// counter in the same-ms slot so same-ms mints stay strictly increasing and
// resolve in insertion order. Two processes minting in the same ms order
// arbitrarily, which never bites: each grant is its own transaction and real
// tier changes for one member are seconds or more apart.
function newGrantId(): string {
  return `mtg_${uuidv7Hex()}`;
}

function getCurrent(memberId: string): TierStatus {
  const row = memberTier.getCurrent.get(memberId) as MemberTierCurrentRow | undefined;
  if (!row) {
    throw new NotFoundError(`member ${memberId} not found`);
  }
  return {
    tier_status: row.tier_status,
    underlying_tier_status: row.underlying_tier_status,
  };
}

// An administrator's reason, cleaned before the length check so the limit
// measures what the ledger and audit rows hold. Text that cleans to nothing
// comes back null, so a reason that was only markup reads as no reason at all.
function validateReasonText(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const reasonText = cleanUserText(raw, 'single_line', 'reason');
  if (reasonText.length > REASON_TEXT_MAX_LENGTH) {
    throw new ValidationError(
      `reason_text exceeds ${REASON_TEXT_MAX_LENGTH} characters`,
      { length: reasonText.length },
    );
  }
  return reasonText || null;
}

interface InsertGrantArgs {
  actorId: string | null;
  memberId: string;
  changeType: 'grant' | 'revoke' | 'correct' | 'governance_set' | 'governance_removed';
  oldTier: MemberTier | null;
  newTier: MemberTier;
  oldUnderlying: UnderlyingTier | null;
  newUnderlying: UnderlyingTier | null;
  reasonCode: string;
  reasonText: string | null;
  relatedPaymentId: string | null;
  now: string;
}

// The stamp a new ledger row carries: the later of `now` and the member's newest
// existing stamp. member_tier_current takes the row with the latest created_at
// as the member's tier, and the host clock can step backward between two writes
// (a hypervisor time sync, an NTP correction, a resumed VM). A row stamped
// before the one it follows would read as older, leaving the superseded tier in
// force. A row that would not be later is stamped one millisecond after the
// newest, never equal to it: ids rise only within one process, so a tie broken
// by id can still go the wrong way between the web process and the worker, or
// across a restart. Read inside the caller's write transaction, so no row lands
// between this read and the insert.
function ledgerStamp(memberId: string, now: string): string {
  const latest = memberTier.getLatestCreatedAt.get(memberId) as
    | { created_at: string }
    | undefined;
  return laterStamp(latest?.created_at, now);
}

function insertGrant(args: InsertGrantArgs): string {
  const id = newGrantId();
  memberTier.insertGrant.run(
    id,
    ledgerStamp(args.memberId, args.now),
    args.memberId,
    args.actorId,
    args.changeType,
    args.oldTier,
    args.newTier,
    args.oldUnderlying,
    args.newUnderlying,
    args.reasonCode,
    args.reasonText,
    args.relatedPaymentId,
  );
  return id;
}

// Ordinal rank for downgrade guards. Tier 3 (governance) is the ceiling; a
// purchase never lowers a member from a higher tier.
const TIER_RANK: Record<MemberTier, number> = {
  tier0: 0,
  tier1: 1,
  tier2: 2,
  tier3: 3,
};

function audit(opts: {
  actionType: string;
  actorType: AuditActorType;
  actorId: string | null;
  memberId: string;
  reasonText: string | null;
  metadata: Record<string, unknown>;
}): string {
  return appendAuditEntry({
    actionType: opts.actionType,
    actorType: opts.actorType,
    actorMemberId: opts.actorId,
    entityType: 'member',
    entityId: opts.memberId,
    reasonText: opts.reasonText,
    metadata: opts.metadata,
  });
}

// An administrator's tier act notifies its member inside the act's own
// transaction, so the change and its notice commit or roll back together; the
// shared act-notice send skips a member who cannot be mailed and keys on the
// act's audit row.
function enqueueHonorCongrats(
  memberId: string,
  honor: 'hof' | 'bap',
  staysTier3: boolean,
  auditId: string,
): void {
  emailService.sendActNotice({
    memberId,
    template: 'honor_congratulation',
    params: { honor, staysTier3 },
    actId: auditId,
  });
}

function enqueueTierChangeNotice(
  memberId: string,
  newTier: MemberTier,
  reasonText: string | null,
  auditId: string,
): void {
  emailService.sendActNotice({
    memberId,
    template: 'tier_change_notice',
    params: { newTier, reasonText },
    actId: auditId,
  });
}

// Idempotent admin-alerts subscribe, run inside the admin-provisioning or grant
// transaction. A member with no row is inserted as subscribed; a previously
// unsubscribed/bounced row is flipped back. `source` records who/what drove the
// write on the subscription row.
function subscribeAdminAlertsInTx(memberId: string, now: string, source: string): void {
  mailingListSubscriptions.upsertSubscribed.run(
    `mls_${uuidv7Hex()}`, now, source, now, source,
    ADMIN_ALERTS_LIST_SLUG, memberId, now,
  );
}

// Unsubscribe from admin-alerts only, run inside the revoke transaction. Touches
// just this list's row, so the member's other subscriptions are unchanged; a
// member with no row is a harmless no-op.
function unsubscribeAdminAlertsInTx(memberId: string, now: string, source: string): void {
  mailingListSubscriptions.setUnsubscribed.run(
    now, now, source, ADMIN_ALERTS_LIST_SLUG, memberId,
  );
}

/** The reason for revoking the administrator role, which is the only record of
 *  why it was taken away. Granting the role takes an optional one. */
function requireAdminRoleReason(reason: string): string {
  // Cleaned before the checks, so a reason that is only markup counts as empty
  // and the limit measures what the audit row will hold.
  const trimmed = cleanUserText(reason ?? '', 'single_line', 'reason');
  if (trimmed.length === 0) {
    throw new ValidationError('A reason is required.');
  }
  if (trimmed.length > ADMIN_ROLE_REASON_MAX) {
    throw new ValidationError(`Reason must be ${ADMIN_ROLE_REASON_MAX} characters or fewer.`);
  }
  return trimmed;
}

/**
 * Read the member's current lifetime tier and underlying tier (Tier 3 only).
 * Throws NotFoundError if the member id is not in the members table.
 */
export function getTierStatus(memberId: string): TierStatus {
  return getCurrent(memberId);
}

/**
 * Whether this payment granted a membership tier, read from the ledger row the
 * grant linked to it. The member's tier today cannot answer: it may have come
 * from somewhere else, and a later purchase or change moves it.
 */
export function paymentGrantedTier(paymentId: string): boolean {
  return memberTier.findGrantForPayment.get(paymentId) !== undefined;
}

/**
 * Apply a Tier 1 or Tier 2 purchase grant.
 *
 * Tier 0 buyers with current Active Player have their AP ended in the same
 * transaction (membership_upgrade_ended_active_player).
 *
 * Refund preserves tier (the purchase write path is never invoked on refund);
 * this service is the only purchase write path.
 */
/**
 * What a purchase grant did. A grant that changed nothing is not a failure, but
 * it is not nothing either: the member was charged and received no tier, so the
 * caller has to be able to tell the two apart and put the over-charge in front
 * of an administrator.
 */
export type PurchaseGrantResult =
  | { status: 'granted' }
  | { status: 'noop'; reason: 'already_at_or_above'; currentTier: string };

export function applyPurchaseGrant(
  actorId: string,
  memberId: string,
  paymentId: string,
  tier: 'tier1' | 'tier2',
): PurchaseGrantResult {
  return transaction(() => applyPurchaseGrantInTx(actorId, memberId, paymentId, tier));
}

/**
 * Same as `applyPurchaseGrant` but assumes the caller has already opened a
 * transaction. Use this when the tier grant must be atomic with another set of
 * writes (the webhook-success path commits payments.status='succeeded', the
 * payment_status_transitions row, and this grant in one transaction so a charged
 * member is never left without the tier). The caller owns the transaction().
 */
export function applyPurchaseGrantInTx(
  actorId: string,
  memberId: string,
  paymentId: string,
  tier: 'tier1' | 'tier2',
): PurchaseGrantResult {
  const now = new Date().toISOString();
  const current = getCurrent(memberId);

  // Never write a downgrade: a purchase grant only ever raises the tier. Guards
  // the initiation-to-webhook race (an admin tier change landing between
  // startMembershipPurchase eligibility and webhook processing). A charged
  // member already at or above the purchased tier keeps their tier, and the
  // caller is told so: the money was taken and nothing was given for it, which
  // is a refund or credit decision only an administrator can make.
  if (TIER_RANK[tier] <= TIER_RANK[current.tier_status]) {
    return {
      status: 'noop' as const,
      reason: 'already_at_or_above' as const,
      currentTier: current.tier_status,
    };
  }

  // End AP BEFORE writing the tier grant: member_active_player_current
  // gates is_active_player on tier_status='tier0', so once the grant lands
  // and the view reports tier1+, the AP-end branch becomes a silent no-op.
  if (current.tier_status === 'tier0') {
    endOnTierUpgrade(memberId, now);
  }

  insertGrant({
    actorId,
    memberId,
    changeType: 'grant',
    oldTier: current.tier_status,
    newTier: tier,
    oldUnderlying: current.underlying_tier_status,
    newUnderlying: current.tier_status === 'tier3' ? current.underlying_tier_status : null,
    reasonCode: tier === 'tier1' ? 'purchase.tier1' : 'purchase.tier2',
    reasonText: null,
    relatedPaymentId: paymentId,
    now,
  });

  audit({
    actionType: 'tier.purchase_grant',
    actorType: 'member',
    actorId,
    memberId,
    reasonText: null,
    metadata: {
      from: current.tier_status,
      to: tier,
      payment_id: paymentId,
    },
  });

  return { status: 'granted' as const };
}

/**
 * Bring an admin member up to Tier 2, assuming the caller has already opened a
 * transaction. Tier 2+ for the platform admin role is applied when the role is
 * granted, by every path that makes a member an admin, rather than demanded of
 * them first. Writes a standard 'grant' row plus a
 * system-actor audit entry (both greppable markers) and ensures the admin-alerts
 * subscription. Skips the grant silently when the member already holds Tier 2 or
 * higher. Use this when the grant must be atomic with other writes: the bootstrap
 * paths combine `is_admin=1` + audit + tier grant + tier audit in one
 * transaction, and the caller owns the transaction() wrapper.
 *
 * No environment gate; callers gate where required:
 *   - the dev/staging registration-allowlist bootstrap
 *     (src/dev-bootstrap/runtime.ts), reason_code
 *     'dev_admin_register_allowlist.admin_tier2', which keeps a distinctive
 *     action_type so an audit search partitions the dev/staging bootstrap events;
 *   - the production single-shot SSM-token bootstrap, reason_code
 *     'admin_bootstrap.admin_tier2', which falls through to the canonical
 *     admin.bootstrap_grant action_type.
 */
export function applyAdminTier2InvariantGrantInTx(
  memberId: string,
  reasonCode: string,
  auditMetadata: Record<string, unknown>,
  opts: { emitAudit?: boolean } = {},
): { applied: boolean; fromTier: string } {
  const now = new Date().toISOString();
  // Provisioning an admin subscribes them to admin-alerts, so the work-queue
  // fan-out reaches every admin. Runs regardless of the tier-invariant branch
  // below: an admin who already holds Tier 2/3 returns early from the tier grant
  // but still needs the subscription ensured.
  subscribeAdminAlertsInTx(memberId, now, reasonCode);

  const current = getCurrent(memberId);
  if (current.tier_status === 'tier2' || current.tier_status === 'tier3') {
    return { applied: false, fromTier: current.tier_status };
  }
  if (current.tier_status === 'tier0') {
    endOnTierUpgrade(memberId, now);
  }
  const reasonText = 'Admin Tier 2 invariant grant (admin role requires Tier 2+).';
  insertGrant({
    actorId: null,
    memberId,
    changeType: 'grant',
    oldTier: current.tier_status,
    newTier: 'tier2',
    oldUnderlying: null,
    newUnderlying: null,
    reasonCode,
    reasonText,
    relatedPaymentId: null,
    now,
  });
  // The dev/staging registration-allowlist bootstrap keeps a distinctive
  // action_type so an audit search partitions it from the production bootstrap;
  // every other reason_code (the production SSM-token bootstrap) falls through to
  // the canonical admin.bootstrap_grant. A caller that already writes its own
  // audit row for the same event suppresses this one instead, so one event
  // produces one row: the steady-state grant records the tier movement on its
  // own admin.role_granted row rather than claiming to be a bootstrap.
  if (opts.emitAudit !== false) {
    const actionType = reasonCode === 'dev_admin_register_allowlist.admin_tier2'
      ? 'admin.dev_register_allowlist_grant'
      : 'admin.bootstrap_grant';
    audit({
      actionType,
      actorType: 'system',
      actorId: null,
      memberId,
      reasonText,
      metadata: { from: current.tier_status, to: 'tier2', ...auditMetadata },
    });
  }
  return { applied: true, fromTier: current.tier_status };
}

// Ledger reason code for the Tier 2 grant that keeps a sitting administrator at
// the role's floor when another tier write would leave them below it.
const ADMIN_TIER2_INVARIANT_REASON_CODE = 'admin.role_tier2_invariant';

/**
 * The tier a member holds, or returns to, once board standing ends: the tier
 * under it, except that a sitting administrator never goes below Tier 2. One
 * answer for every place that says it before the act (the board pages, the
 * official roster, the member's own profile), so each names what is saved.
 */
export function tierAfterBoardStanding(member: {
  tier_status: string | null; underlying_tier_status: string | null; is_admin: number;
}): UnderlyingTier {
  if (member.is_admin === 1) return 'tier2';
  const held = member.tier_status === 'tier3' ? member.underlying_tier_status : member.tier_status;
  return held === 'tier2' ? 'tier2' : 'tier1';
}

/**
 * Keep a sitting administrator at Tier 2 or above after a tier write that can
 * lower the tier (Tier 3 removal, auto-link revert), in the caller's
 * transaction. These automatic paths keep a sitting administrator at Tier 2
 * (an administrator's tier override is a deliberate correction and is applied
 * as chosen), so a write here that would leave one below Tier 2 is followed by
 * the role's Tier 2 grant through the same helper every admin-provisioning
 * path uses, keeping the ledger consistent. Returns whether
 * the grant was written. The caller's own audit row records the movement, so
 * this writes no audit row of its own: one event, one row.
 */
function keepAdminAtTier2InTx(memberId: string): boolean {
  if (!isAdministrator(memberId)) return false;
  if (TIER_RANK[getCurrent(memberId).tier_status] >= TIER_RANK.tier2) return false;
  return applyAdminTier2InvariantGrantInTx(
    memberId,
    ADMIN_TIER2_INVARIANT_REASON_CODE,
    {},
    { emitAudit: false },
  ).applied;
}


/**
 * Grant the platform admin role to a member (story A_Manage_Admin_Role). The
 * target must not already be an admin. In one transaction this sets
 * `is_admin=1`, applies the role's Tier 2 invariant through the same helper the
 * bootstrap paths use, appends an admin-actor audit row carrying any
 * reason given, subscribes the member to admin-alerts, and queues the affected-member
 * email.
 *
 * Tier 2 is an invariant the grant establishes, not a precondition the target
 * must arrive with: a `member_tier_grants` row is written when they hold less,
 * and the audit row records the movement. A target already at Tier 2 or Tier 3
 * keeps the tier they hold.
 */
/**
 * Why the administrator role is refused for this account, or null when it is
 * not. The grant, its preview and the recovery claim ask this, and the grant
 * form's picker leaves out whoever it refuses, so the role never goes to an
 * account nobody can sign in to.
 */
export function adminRoleRefusal(memberId: string): string | null {
  const row = account.findMemberForAdminRecord.get(memberId) as
    | { is_system: number; is_deceased: number; restricted_at: string | null }
    | undefined;
  if (!row) return null;
  if (row.is_system === 1) return "The platform's own account cannot be made an administrator.";
  if (row.is_deceased === 1) return 'This member is marked deceased, so they cannot be made an administrator.';
  if (row.restricted_at !== null) {
    return "This member's account is restricted, so they cannot be made an administrator.";
  }
  return null;
}

/**
 * Validate an admin-role grant without writing, throwing the same errors
 * grantAdminRole does: the target must exist, must not already be an admin, and
 * must be neither restricted, deceased nor the platform's own account. Returns
 * the cleaned reason, null when none was given, and the target's current tier
 * so a confirmation step can name the change before it commits. grantAdminRole
 * calls this, so the grant rules have one home.
 *
 * Tier 2 is an invariant of the role rather than a precondition on the person:
 * the grant applies it, exactly as the bootstrap paths do, so the one rule has
 * one implementation and an administrator is never turned away from a grant they
 * would then have to enable by hand through a tier override.
 */
export function assertGrantAdminRoleAllowed(
  targetMemberId: string,
  reason: string | null,
): { trimmedReason: string | null; tierStatus: string } {
  const trimmedReason = optionalReason(reason, ADMIN_ROLE_REASON_MAX);
  const current = getCurrent(targetMemberId); // NotFoundError when no such member
  const roleRow = adminRole.getIsAdmin.get(targetMemberId) as { is_admin: number } | undefined;
  if (!roleRow) {
    throw new NotFoundError(`member ${targetMemberId} not found`);
  }
  if (roleRow.is_admin === 1) {
    throw new ConflictError('That member is already an administrator.');
  }
  const refusal = adminRoleRefusal(targetMemberId);
  if (refusal) throw new ValidationError(refusal);
  return { trimmedReason, tierStatus: current.tier_status };
}

/**
 * Whether the role a grant would give already holds: this actor's own grant is
 * the one standing (`own_repeat`), or another act left the member an
 * administrator (`already_held`). Null when the member is not an administrator.
 */
function adminGrantAlreadyHolds(
  adminMemberId: string,
  targetMemberId: string,
): 'own_repeat' | 'already_held' | null {
  const roleRow = adminRole.getIsAdmin.get(targetMemberId) as { is_admin: number } | undefined;
  if (roleRow?.is_admin !== 1) return null;
  return findStandingOwnAct(
    adminMemberId, 'admin.role_granted', 'admin.role_revoked', 'member', targetMemberId,
  ) ? 'own_repeat' : 'already_held';
}

export function grantAdminRole(
  adminMemberId: string,
  targetMemberId: string,
  reason: string | null,
): { status: 'advance' | 'own_repeat' | 'already_held' } {
  optionalReason(reason, ADMIN_ROLE_REASON_MAX);
  assertAdministrator(adminMemberId);
  const held = adminGrantAlreadyHolds(adminMemberId, targetMemberId);
  if (held) return { status: held };
  const { trimmedReason } = assertGrantAdminRoleAllowed(targetMemberId, reason);

  const now = new Date().toISOString();
  transaction(() => {
    adminRole.setAdminFlag.run(1, now, 'admin_role_grant', targetMemberId);
    // Carries the role's Tier 2 invariant and the admin-alerts subscription, the
    // same helper the bootstrap paths use. Its own audit row is suppressed here:
    // this is one event, and the row below is the one that names the actor.
    const tier = applyAdminTier2InvariantGrantInTx(
      targetMemberId,
      'admin.role_grant_tier2',
      {},
      { emitAudit: false },
    );
    const auditId = audit({
      actionType: 'admin.role_granted',
      actorType: 'admin',
      actorId: adminMemberId,
      memberId: targetMemberId,
      reasonText: trimmedReason,
      metadata: tier.applied
        ? { tier_from: tier.fromTier, tier_to: 'tier2' }
        : { tier_from: tier.fromTier, tier_to: tier.fromTier },
    });
    emailService.sendActNotice({
      memberId: targetMemberId,
      template: 'admin_role_change',
      params: { action: 'granted' },
      actId: auditId,
    });
  });

  return { status: 'advance' };
}

/**
 * Validate an admin-role revoke without writing, throwing the same errors
 * revokeAdminRole does: a reason is required, an admin cannot revoke their own
 * role, and the target must exist and currently be an admin. Returns the trimmed
 * reason so a confirmation step can show it before committing. revokeAdminRole
 * calls this, so the revoke rules have one home.
 */
export function assertRevokeAdminRoleAllowed(
  adminMemberId: string,
  targetMemberId: string,
  reason: string,
): { trimmedReason: string } {
  const trimmedReason = requireAdminRoleReason(reason);
  if (targetMemberId === adminMemberId) {
    throw new ValidationError('You cannot revoke your own admin role.');
  }
  const roleRow = adminRole.getIsAdmin.get(targetMemberId) as { is_admin: number } | undefined;
  if (!roleRow) {
    throw new NotFoundError(`member ${targetMemberId} not found`);
  }
  if (roleRow.is_admin !== 1) {
    throw new ConflictError('That member is not an administrator.');
  }
  return { trimmedReason };
}

/** Why an administrator is no longer able to serve, as recorded on the queue
 *  card and in the raise's audit row. */
export type AdminLossReason = 'revoked' | 'deceased' | 'account_deleted' | 'inactive';

const ADMIN_LOSS_REASON_TEXT: Record<AdminLossReason, string> = {
  revoked:         'Admin role revoked; recruit a replacement admin volunteer.',
  deceased:        'Administrator marked deceased; recruit a replacement admin volunteer.',
  account_deleted: 'Administrator deleted their account; recruit a replacement admin volunteer.',
  inactive:        'Administrator has not signed in within the inactivity window; recruit a replacement admin volunteer.',
};

/** Whether a fresh alert is owed for an administrator who already has one on
 *  record. An open alert is the matter still queued; a closed one is an
 *  administrator's ruling that the loss was settled, which stands until that
 *  administrator signs in again and is lost a second time. A closed alert
 *  carrying no resolution timestamp cannot be dated against a sign-in, so it
 *  counts as settled rather than reopening on a missing value. Both timestamps
 *  are the same ISO form, so a string compare orders them. */
function isLossAlertReRaisable(prior: {
  status: string; resolved_at: string | null; last_login_at: string | null;
}): boolean {
  if (prior.status === 'open' || prior.resolved_at === null) return false;
  return prior.last_login_at !== null && prior.last_login_at > prior.resolved_at;
}

/**
 * Raise the administrator-loss recruitment alert for one lost administrator, so
 * the remaining administrators are prompted to recruit rather than letting the
 * team shrink unremarked (story SYS_Detect_Admin_Loss).
 *
 * Synchronous DB writes only, so a caller that already holds a transaction can
 * fold the raise into it and have the loss and its alert commit together. The
 * prior-alert guard makes the raise idempotent per administrator, which is what
 * lets the daily sweep re-run harmlessly: a second call is a no-op and no second
 * email goes out.
 *
 * The guard counts a closed alert, not only an open one. Three of the four loss
 * reasons describe a state that outlives the alert -- a deceased, deleted, or
 * lapsed administrator is still all three tomorrow -- so a guard that looked
 * only for an open item would raise the same alert every day forever and make
 * dismissing it meaningless. Dismissal is the administrator's ruling that the
 * loss is settled, and it sticks. A sign-in after that ruling is what starts the
 * clock again: an administrator who came back and then lapsed a second time has
 * been lost afresh, and is alerted afresh.
 */
function raiseAdminLossAlertInTx(
  lostMemberId: string,
  reason: AdminLossReason,
  actorId: string,
): { raised: boolean } {
  const prior = workQueue.findLatestMemberItemWithLastLogin.get(
    ADMIN_LOSS_TASK_TYPE, lostMemberId,
  ) as { status: string; resolved_at: string | null; last_login_at: string | null } | undefined;
  if (prior !== undefined && !isLossAlertReRaisable(prior)) return { raised: false };

  const { id } = workQueueService.enqueue({
    actorId,
    taskType:      ADMIN_LOSS_TASK_TYPE,
    entityType:    'member',
    entityId:      lostMemberId,
    reasonText:    ADMIN_LOSS_REASON_TEXT[reason],
    detailText:    null,
  });
  audit({
    actionType: 'admin.loss_alert_raised',
    actorType:  actorId === 'system' ? 'system' : 'admin',
    actorId:    actorId === 'system' ? null : actorId,
    memberId:   lostMemberId,
    reasonText: ADMIN_LOSS_REASON_TEXT[reason],
    metadata:   { loss_reason: reason, work_queue_item_id: id },
  });
  return { raised: true };
}

interface LostAdministratorRow {
  id: string;
  deleted_at: string | null;
  is_deceased: number;
  last_login_at: string | null;
  created_at: string;
}

/** The inactivity window, in days, after which an administrator with no sign-in
 *  is surfaced for recruitment follow-up. */
export function adminInactivityAlertDays(): number {
  return readIntConfig('admin_inactivity_alert_days', 180);
}

/**
 * Daily pass: find every administrator who can no longer serve while still
 * holding the role, and raise the recruitment alert for each (story
 * SYS_Detect_Admin_Loss).
 *
 * The pass reads and alerts; the role itself is left exactly as it is, because
 * granting and revoking are deliberate human acts under A_Manage_Admin_Role and
 * an inactivity finding is a prompt for the remaining administrators, not a
 * verdict. Each administrator is raised in its own transaction so one bad row
 * cannot abort the pass, and the prior-alert guard inside the raise makes a
 * re-run produce nothing new, whether the earlier alert is still queued or has
 * already been dismissed.
 *
 * Once no administrator is able to sign in, or every one who is has gone quiet
 * past the window, the recruitment alert reaches nobody: its queue item and its
 * mailing list are read only by administrators. So the pass then logs the total
 * loss at error level, which the operator alarm carries outside the platform to
 * the System Administrator who recovers the role. It logs on every pass while
 * the condition holds, which only an administrator signing in or that recovery
 * ends.
 */
export function runAdminLossSweep(): { examined: number; raised: number; failed: number } {
  const cutoffIso = new Date(Date.now() - adminInactivityAlertDays() * 86_400_000).toISOString();
  const rows = adminRole.listLostAdministrators.all(cutoffIso) as LostAdministratorRow[];

  let raised = 0;
  let failed = 0;
  for (const row of rows) {
    // Ordered by severity of the signal, so an administrator who is both
    // deceased and lapsed is described by the fact that explains the lapse.
    const reason: AdminLossReason = row.deleted_at !== null
      ? 'account_deleted'
      : row.is_deceased === 1
        ? 'deceased'
        : 'inactive';
    try {
      const result = transaction(() => raiseAdminLossAlertInTx(row.id, reason, 'system'));
      if (result.raised) raised += 1;
    } catch (err) {
      failed += 1;
      recordOperationalError({
        actionType: 'admin.loss_alert_failed',
        entityType: 'member',
        entityId:   row.id,
        reasonText: 'Administrator-loss recruitment alert could not be raised.',
        cause:      err,
        metadata:   { loss_reason: reason },
      });
    }
  }
  const serving = adminRole.countServingAdministrators.get(cutoffIso) as { n: number };
  if (serving.n === 0) {
    logger.error('admin.none_left', {
      action: 'No administrator can sign in, or none has within the inactivity window. '
        + 'Reach one of them, or give a member the role with a claim token.',
    });
  }
  return { examined: rows.length, raised, failed };
}

/**
 * Whether the removal a revoke would make already holds: this actor's own revoke
 * is the one standing (`own_repeat`), or another act left the member without the
 * role (`already_held`). Null when the member is an administrator, or unknown
 * (the revoke's own checks then refuse it).
 */
function adminRevokeAlreadyHolds(
  adminMemberId: string,
  targetMemberId: string,
): 'own_repeat' | 'already_held' | null {
  const roleRow = adminRole.getIsAdmin.get(targetMemberId) as { is_admin: number } | undefined;
  if (!roleRow || roleRow.is_admin === 1) return null;
  return findStandingOwnAct(
    adminMemberId, 'admin.role_revoked', 'admin.role_granted', 'member', targetMemberId,
  ) ? 'own_repeat' : 'already_held';
}

/**
 * Revoke the platform admin role from a member (story A_Manage_Admin_Role). An
 * admin cannot revoke their own role, so at least one admin always remains. In
 * one transaction this sets `is_admin=0`, appends an admin-actor audit row with
 * the mandatory reason, unsubscribes the member from admin-alerts only, leaving
 * their other list subscriptions untouched, and raises the administrator-loss
 * recruitment alert so the shrinking admin team is prompted to recruit, and
 * queues the affected-member email. A repeat finds the role already
 * gone and reports `own_repeat` when this actor's revoke is the one standing,
 * `already_held` when another act removed it; neither writes anything.
 */
export function revokeAdminRole(
  adminMemberId: string,
  targetMemberId: string,
  reason: string,
): { status: 'advance' | 'own_repeat' | 'already_held' } {
  requireAdminRoleReason(reason);
  if (targetMemberId === adminMemberId) {
    throw new ValidationError('You cannot revoke your own admin role.');
  }
  const held = adminRevokeAlreadyHolds(adminMemberId, targetMemberId);
  if (held) return { status: held };
  const { trimmedReason } = assertRevokeAdminRoleAllowed(adminMemberId, targetMemberId, reason);

  const now = new Date().toISOString();
  transaction(() => {
    // The actor's role is read again here, inside the write: a request is
    // authorised when it starts, so two administrators revoking each other at
    // once would otherwise both succeed and leave no administrator at all.
    assertAdministrator(adminMemberId, 'Only an administrator can revoke an admin role.');
    adminRole.setAdminFlag.run(0, now, 'admin_role_revoke', targetMemberId);
    unsubscribeAdminAlertsInTx(targetMemberId, now, 'admin_role_revoke');
    const auditId = audit({
      actionType: 'admin.role_revoked',
      actorType: 'admin',
      actorId: adminMemberId,
      memberId: targetMemberId,
      reasonText: trimmedReason,
      metadata: {},
    });
    raiseAdminLossAlertInTx(targetMemberId, 'revoked', adminMemberId);
    emailService.sendActNotice({
      memberId: targetMemberId,
      template: 'admin_role_change',
      params: { action: 'revoked' },
      actId: auditId,
    });
  });

  return { status: 'advance' };
}

const HONOR_REASON_CODE: Record<'hof' | 'bap', string> = {
  hof: 'honor.hof_tier2_grant',
  bap: 'honor.bap_tier2_grant',
};

// The reversing ledger row for a grant made in error. A distinct code, so the
// append-only ledger shows the grant and its withdrawal as two facts rather
// than one ambiguous one, and so `hasHonorGrant` keeps meaning what it says.
const HONOR_REMOVAL_REASON_CODE: Record<'hof' | 'bap', string> = {
  hof: 'honor.hof_grant_removed',
  bap: 'honor.bap_grant_removed',
};

/** Whether the member holds this honour by grant, removals accounted for. */
function holdsHonorNow(memberId: string, honor: 'hof' | 'bap'): boolean {
  return memberTier.hasHonorGrant.get(
    memberId, HONOR_REASON_CODE[honor], HONOR_REMOVAL_REASON_CODE[honor],
  ) !== undefined;
}

/** A current holder of an honor, whichever way it came to them. */
export interface HonorHolderRow {
  id: string;
  display_name: string | null;
  slug: string | null;
  inducted_year: number | null;
  /** 1 where an administrator's grant stands, so there is one to take back. */
  has_standing_grant: 0 | 1;
}

/** Everyone who carries the honor's badge now, by name. */
export function listHonorHolders(honor: 'hof' | 'bap'): HonorHolderRow[] {
  const statement = honor === 'hof' ? memberTier.listCurrentHofHolders : memberTier.listCurrentBapHolders;
  return statement.all(HONOR_REASON_CODE[honor], HONOR_REMOVAL_REASON_CODE[honor]) as HonorHolderRow[];
}

export interface HonorState {
  carriesBadge: boolean;
  inductedYear: number | null;
  backedByRecord: boolean;
}

/**
 * Where a member's honour actually stands, which the grant ledger alone cannot
 * answer.
 *
 * A claim merge sets the badge from the claimed historical record and writes no
 * ledger row, so a member can visibly hold an honour that the ledger knows
 * nothing about. Reading the ledger alone would offer to grant an honour they
 * already hold, and would then let a correction clear a badge the archive backs.
 */
export function honorState(memberId: string, honor: 'hof' | 'bap'): HonorState {
  const row = memberTier.getHonorState.get(memberId) as
    | {
        is_hof: number; is_bap: number;
        hof_inducted_year: number | null; bap_inducted_year: number | null;
        record_hof: number | null; record_bap: number | null;
      }
    | undefined;
  if (!row) return { carriesBadge: false, inductedYear: null, backedByRecord: false };
  return honor === 'hof'
    ? { carriesBadge: row.is_hof === 1, inductedYear: row.hof_inducted_year, backedByRecord: row.record_hof === 1 }
    : { carriesBadge: row.is_bap === 1, inductedYear: row.bap_inducted_year, backedByRecord: row.record_bap === 1 };
}

/**
 * True when the member already holds a tier grant for this exact honor. HoF and
 * BAP are independent, so a member may hold one of each. A badge from a claimed
 * record has no grant and answers false here; `honorState` says who carries the
 * badge. applyHonorGrant re-checks both inside its transaction as the
 * authoritative guard.
 */
export function hasHonorGrant(memberId: string, honor: 'hof' | 'bap'): boolean {
  return holdsHonorNow(memberId, honor);
}

/**
 * Apply a HoF or BAP induction Tier 2 grant.
 *
 * - Current Tier 0/1/2: writes a Tier 2 grant row. Tier 0 members with
 *   current AP have AP ended in the same transaction.
 * - Current Tier 3: writes a governance_set row preserving Tier 3 with
 *   new_underlying_tier_status='tier2' so that future governance removal
 *   reverts to Tier 2 instead of the prior underlying tier.
 * - Duplicate guard: a member holds at most one grant per honor. A grant of an
 *   honor already held writes nothing inside the transaction (no ledger row,
 *   audit row, or congrats email) and returns `own_repeat` when this actor's
 *   grant with the same induction year stands, otherwise `already_held` (HoF and
 *   BAP stay independent). A badge carried from a claimed record has no grant
 *   and is refused, so a review asks both `hasHonorGrant` and `honorState`.
 */
/**
 * The reason an honour grant carries. It is formulaic by nature: the honour was
 * won by vote and the member was inducted, and the only variable is the year.
 * Composing it here means the ledger row and the audit row cannot disagree, and
 * neither is left null on a governance-significant write.
 */
function honorReasonText(honor: 'hof' | 'bap', inductionYear: number | null): string {
  const label = honor === 'hof' ? 'Hall of Fame' : 'Big Add Posse';
  return inductionYear === null
    ? `${label} induction`
    : `${label} induction, ${inductionYear}`;
}

const EARLIEST_INDUCTION_YEAR = 1972;

/**
 * The induction year an administrator supplied, or null when they gave none.
 * The one range check: the grant's review asks it as the grant does.
 */
export function validateInductionYear(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const year = Number(raw);
  if (!Number.isInteger(year)) {
    throw new ValidationError('Enter the induction year as a four-digit year.');
  }
  const thisYear = new Date().getUTCFullYear();
  if (year < EARLIEST_INDUCTION_YEAR || year > thisYear) {
    throw new ValidationError(
      `The induction year must be between ${EARLIEST_INDUCTION_YEAR} and ${thisYear}.`,
    );
  }
  return year;
}

export function applyHonorGrant(
  actorId: string,
  memberId: string,
  honor: 'hof' | 'bap',
  rawInductionYear: number | null = null,
): { status: 'advance' | 'own_repeat' | 'already_held' } {
  const reasonCode = HONOR_REASON_CODE[honor];
  const inductionYear = validateInductionYear(rawInductionYear);
  const reasonText = honorReasonText(honor, inductionYear);

  const result = transaction(() => {
    assertAdministrator(actorId);
    if (holdsHonorNow(memberId, honor)) {
      // The honour already holds, so nothing is written. It is this actor's own
      // repeat only when their grant is the one standing and it carried the same
      // induction year; any other grant, or a different year, left a state this
      // submit did not make.
      const standing = findStandingOwnAct(
        actorId,
        honor === 'hof' ? 'tier.hof_grant' : 'tier.bap_grant',
        honor === 'hof' ? 'tier.hof_grant_removed' : 'tier.bap_grant_removed',
        'member',
        memberId,
      );
      const grantedYear = standing
        ? (JSON.parse(standing.metadata_json) as { induction_year?: number | null }).induction_year ?? null
        : undefined;
      return { status: grantedYear === inductionYear ? 'own_repeat' as const : 'already_held' as const };
    }
    // The badge without a grant row means the honour came from a claimed
    // historical record. There is nothing to grant, and granting anyway would
    // create a ledger row that a later correction could use to clear a badge
    // the archive itself backs.
    if (honorState(memberId, honor).carriesBadge) {
      throw new ConflictError(
        `This member already carries the ${honor.toUpperCase()} honor from a claimed historical `
        + 'record, so there is nothing to grant.',
      );
    }
    const now = new Date().toISOString();
    const current = getCurrent(memberId);

    if (current.tier_status === 'tier3') {
      insertGrant({
        actorId,
        memberId,
        changeType: 'governance_set',
        oldTier: 'tier3',
        newTier: 'tier3',
        oldUnderlying: current.underlying_tier_status,
        newUnderlying: 'tier2',
        reasonCode,
        reasonText,
        relatedPaymentId: null,
        now,
      });
    } else {
      // End AP first (see comment in applyPurchaseGrant).
      if (current.tier_status === 'tier0') {
        endOnTierUpgrade(memberId, now);
      }
      insertGrant({
        actorId,
        memberId,
        changeType: 'grant',
        oldTier: current.tier_status,
        newTier: 'tier2',
        oldUnderlying: null,
        newUnderlying: null,
        reasonCode,
        reasonText,
        relatedPaymentId: null,
        now,
      });
    }

    // The badge and its year, in the same transaction as the tier row. A member
    // inducted without this shows no badge anywhere and is missing from the
    // roster counts for the honour they hold.
    memberTier.applyGrantedHonor.run(
      honor === 'hof' ? 1 : 0,
      honor === 'hof' ? inductionYear : null,
      honor === 'bap' ? 1 : 0,
      honor === 'bap' ? inductionYear : null,
      now,
      actorId,
      memberId,
    );

    const auditId = audit({
      actionType: honor === 'hof' ? 'tier.hof_grant' : 'tier.bap_grant',
      actorType: 'admin',
      actorId,
      memberId,
      reasonText,
      metadata: {
        honor,
        induction_year: inductionYear,
        from: current.tier_status,
        // A sitting director stays at Tier 3; the honor moves the tier under it.
        to: current.tier_status === 'tier3' ? 'tier3' : 'tier2',
        from_underlying: current.underlying_tier_status,
        ...(current.tier_status === 'tier3' ? { to_underlying: 'tier2' } : {}),
      },
    });
    enqueueHonorCongrats(memberId, honor, current.tier_status === 'tier3', auditId);

    return { status: 'advance' as const };
  });

  return { status: result.status };
}

export type RemoveHonorGrantResult =
  | { status: 'removed'; honor: 'hof' | 'bap' }
  | { status: 'not_held'; honor: 'hof' | 'bap' };

/**
 * Take back a Hall of Fame or Big Add Posse honour granted in error.
 *
 * This corrects a mistaken grant; it does not revoke an honour. Both are
 * permanent lifetime honours, and the platform has no mechanism for taking one
 * away, because that is not the platform's to decide. What it can do is undo
 * its own record of a grant that should never have been made.
 *
 * The badge and its year go, unless the member's claimed competition record
 * carries the same honour, when both stay. A reversing ledger row records the
 * correction either way.
 * The ledger is append-only, so the original grant row stays exactly where it
 * is and the trail shows both the grant and its withdrawal. The member's tier
 * is deliberately left alone: they may hold Tier 2 for reasons that have
 * nothing to do with this honour, and guessing which is not something a
 * correction should do. An administrator who also needs the tier changed
 * changes it from the member record, where that decision is explicit.
 */
export function removeHonorGrant(
  actorId: string,
  memberId: string,
  honor: 'hof' | 'bap',
  reasonText: string,
): RemoveHonorGrantResult {
  const validatedReason = validateReasonText(reasonText);
  if (!validatedReason) {
    throw new ValidationError('Enter the reason this honor is being taken back.');
  }

  return transaction(() => {
    assertAdministrator(actorId);
    if (!holdsHonorNow(memberId, honor)) {
      return { status: 'not_held' as const, honor };
    }
    const now = new Date().toISOString();
    const current = getCurrent(memberId);

    // The badge goes only if this grant is the reason the member carries it. A
    // member who also holds the honour through a claimed historical record keeps
    // it: the mistaken grant is what is being corrected, not the archive's own
    // record of their induction.
    const state = honorState(memberId, honor);
    const clearBadge = !state.backedByRecord;
    if (clearBadge) {
      memberTier.clearGrantedHonor.run(
        honor === 'hof' ? 1 : 0,
        honor === 'hof' ? 1 : 0,
        honor === 'bap' ? 1 : 0,
        honor === 'bap' ? 1 : 0,
        now,
        actorId,
        memberId,
      );
    }

    insertGrant({
      actorId,
      memberId,
      changeType: 'correct',
      oldTier: current.tier_status,
      newTier: current.tier_status,
      oldUnderlying: current.underlying_tier_status,
      newUnderlying: current.underlying_tier_status,
      reasonCode: HONOR_REMOVAL_REASON_CODE[honor],
      reasonText: validatedReason,
      relatedPaymentId: null,
      now,
    });

    audit({
      actionType: honor === 'hof' ? 'tier.hof_grant_removed' : 'tier.bap_grant_removed',
      actorType: 'admin',
      actorId,
      memberId,
      reasonText: validatedReason,
      metadata: {
        honor,
        tier_unchanged: current.tier_status,
        badge_cleared: clearBadge,
        badge_kept_from_claimed_record: !clearBadge,
        ...(clearBadge
          ? { changes: { induction_year: { before: state.inductedYear, after: null } } }
          : {}),
      },
    });

    return { status: 'removed' as const, honor };
  });
}

/**
 * Apply the single tier grant produced by a legacy-claim merge.
 *
 * Writes one `member_tier_grants` row at claim time with
 * `reason_code = 'legacy.claim_tier_grant'`. No conditional "exceeds current"
 * logic: every claim produces a marker row even when the resulting tier does
 * not change.
 *
 * Maps this claim's legacy standing to a tier by precedence (first match wins):
 *   - HoF or BAP, or ever paid Tier 2 → `tier2`
 *   - bought Tier 1 Lifetime, or Tier 1 Annual active at cutover → `tier1`
 *   - none of these → `tier0`
 * An account with only honors grants on honors alone, one outcome of the same
 * mapping. A director's board standing and Tier 3 are granted afterwards, in
 * the same transaction, by `applyLegacyClaimBoardGrantInTx`; the tier this
 * writes is the one that standing reverts to.
 *
 * A claim never lowers the member's tier. When a member claims more than one
 * source (e.g. a paid legacy account and, separately, their own competition
 * record with no back-link), the bases are evaluated together in precedence
 * order, so a later source that maps lower must not discard the higher tier an
 * earlier claimed source already conferred. The current tier already reflects
 * every prior claim grant (`member_tier_current` is last-write-wins), so the
 * granted tier is the higher of this claim's mapped tier and the current tier —
 * the same floor guard `applyPurchaseGrant` uses.
 *
 * A sitting director stays at Tier 3. A claim that maps to Tier 2 sets the tier
 * they return to when the seat ends to Tier 2, as an honor granted to a
 * director does; one that maps lower leaves it alone, since a director never
 * returns below Tier 1.
 *
 * Caller owns the transaction so the grant is atomic with the merge writes.
 * A marker row is written for every claim even when the resulting tier does not
 * change, so the ledger carries one row per claim; the audit row is written only
 * when the tier or the underlying tier changes, and names whoever performed the
 * claim. AP is ended only on an actual upgrade out of Tier 0 (same rule as
 * `applyPurchaseGrant`).
 */
export function applyLegacyClaimGrantInTx(
  actor: { type: 'member' | 'admin'; id: string },
  memberId: string,
  standings: LegacyClaimStandings,
  metadata: Record<string, unknown>,
): void {
  const now = new Date().toISOString();
  const current = getCurrent(memberId);
  const { hasHof, hasBap, everPaidTier2, everPaidTier1Lifetime, tier1AnnualActive } = standings;
  const claimBasisTier: MemberTier =
    (hasHof || hasBap || everPaidTier2) ? 'tier2'
      : (everPaidTier1Lifetime || tier1AnnualActive) ? 'tier1'
        : 'tier0';
  // Never write below the member's current tier: an earlier claimed source may
  // already entitle them to a higher tier this claim's basis alone would discard.
  const grantTier: MemberTier =
    TIER_RANK[claimBasisTier] > TIER_RANK[current.tier_status] ? claimBasisTier : current.tier_status;

  const grantUnderlying: UnderlyingTier | null =
    grantTier !== 'tier3' ? null
      : claimBasisTier === 'tier2' ? 'tier2' : current.underlying_tier_status;

  if (current.tier_status === 'tier0' && grantTier !== 'tier0') {
    endOnTierUpgrade(memberId, now);
  }

  insertGrant({
    actorId:          actor.id,
    memberId,
    changeType:       'grant',
    oldTier:          current.tier_status,
    newTier:          grantTier,
    oldUnderlying:    current.underlying_tier_status,
    newUnderlying:    grantUnderlying,
    reasonCode:       'legacy.claim_tier_grant',
    reasonText:       null,
    relatedPaymentId: null,
    now,
  });

  // The ledger row above says this claim was weighed. A claim that moved
  // neither the tier nor the tier under a seat granted nothing, and the claim's
  // own audit row already records it.
  if (grantTier === current.tier_status && grantUnderlying === current.underlying_tier_status) return;

  audit({
    actionType: 'tier.legacy_claim_grant',
    actorType:  actor.type,
    actorId:    actor.id,
    memberId,
    reasonText: null,
    metadata: {
      ...metadata,
      from:                     current.tier_status,
      to:                       grantTier,
      ...(grantTier === 'tier3'
        ? { from_underlying: current.underlying_tier_status, to_underlying: grantUnderlying }
        : {}),
      claim_basis_tier:        claimBasisTier,
      has_hof:                  hasHof,
      has_bap:                  hasBap,
      ever_paid_tier2:          everPaidTier2,
      ever_paid_tier1_lifetime: everPaidTier1Lifetime,
      tier1_annual_active:      tier1AnnualActive,
    },
  });
}

/**
 * The standing a member would hold today had they made no claim: their ledger
 * replayed in order without the claim's own rows.
 *
 * Purchases, honors, administrators' corrections and the role's Tier 2 stand
 * where a row records them: a Tier 2 the administrator role would have given,
 * had the claim not already given it, wrote no row and is not replayed. Three
 * kinds of row copied the tier the member held when they were written, which
 * after a claim may be the claim's, so each is worked out again from the
 * replayed standing: a board seat's underlying tier, the tier a member returns
 * to when the seat ends, and an honor's removal, which moves no tier. A claim
 * already reverted has written its own answer, so the copies after it are
 * sound again.
 */
function standingWithoutClaim(memberId: string): TierStatus {
  let held: TierStatus = { tier_status: 'tier0', underlying_tier_status: null };
  let claimSeen = false;
  for (const row of memberTier.listGrantsInOrder.all(memberId) as Array<{
    change_type: string;
    old_tier_status: MemberTier | null;
    new_tier_status: MemberTier;
    new_underlying_tier_status: UnderlyingTier | null;
    reason_code: string;
  }>) {
    if (row.reason_code === 'legacy.claim_tier_grant' || row.reason_code === 'legacy.claim_board_grant') {
      claimSeen = true;
      continue;
    }
    const recorded: TierStatus = {
      tier_status: row.new_tier_status, underlying_tier_status: row.new_underlying_tier_status,
    };
    if (row.reason_code === 'legacy.auto_link_reported_incorrect') claimSeen = false;
    if (!claimSeen) {
      held = recorded;
    } else if (row.reason_code === 'governance.tier3_set') {
      held = { tier_status: 'tier3', underlying_tier_status: held.tier_status === 'tier2' ? 'tier2' : 'tier1' };
    } else if (row.reason_code === 'governance.tier3_removed') {
      // The seat that ended was the claim's own when the replay holds none.
      if (held.tier_status === 'tier3') {
        held = { tier_status: held.underlying_tier_status ?? 'tier1', underlying_tier_status: null };
      }
    } else if (row.change_type === 'correct' && row.reason_code !== 'admin.correction') {
      continue;
    } else if (row.change_type === 'governance_set' && held.tier_status !== 'tier3') {
      // An honor granted to a member seated only by the claim: it carries Tier 2.
      held = { tier_status: row.new_underlying_tier_status ?? 'tier2', underlying_tier_status: null };
    } else {
      held = recorded;
    }
  }
  return held;
}

/**
 * Reverse a prior legacy-claim tier grant when the member reports the
 * auto-link as incorrect.
 *
 * Writes one `member_tier_grants` row with `change_type = 'revoke'` and
 * `reason_code = 'legacy.auto_link_reported_incorrect'`. The target tier is the
 * one the member would hold had they never claimed, found by replaying their
 * ledger without the claim's rows: a paid, honored, corrected or governance
 * tier of their own is kept, and what came only from the claim goes, a tier a
 * board seat carried forward from it included.
 *
 * Board standing the claim conferred is reverted with it: the board badge is
 * cleared and the audit row records `board_cleared`. Standing an administrator
 * set stays, over the member's own underlying tier rather than the claim's.
 *
 * A sitting administrator never ends below Tier 2: when the restored tier is
 * lower, the role's Tier 2 grant follows in the same transaction (reason code
 * `admin.role_tier2_invariant`) and the audit row records it as
 * `admin_tier2_invariant_to`. This matters because the admin-role grant writes
 * no Tier 2 row for a member already at Tier 2, so a claim can be an
 * administrator's only Tier 2 source.
 *
 * A revert that leaves tier, underlying tier and board standing as they were
 * writes its ledger row and no audit row.
 *
 * Caller owns the transaction so the revoke is atomic with the linkage
 * clear and audit writes.
 */
export function applyAutoLinkRevertGrantInTx(
  actor: { type: 'member' | 'admin'; id: string },
  memberId: string,
  metadata: Record<string, unknown>,
): void {
  const now = new Date().toISOString();
  const current = getCurrent(memberId);

  // member_tier_current is last-write-wins, so the revert writes the standing
  // the member keeps as a fresh row.
  const { tier_status: preservedTier, underlying_tier_status: preservedUnderlying } = standingWithoutClaim(memberId);

  // Board standing the reverted claim conferred goes with it. A seat an
  // administrator set is in the replayed standing and is left alone.
  const clearClaimBoard = current.tier_status === 'tier3' && preservedTier !== 'tier3';

  insertGrant({
    actorId:          actor.id,
    memberId,
    changeType:       'revoke',
    oldTier:          current.tier_status,
    newTier:          preservedTier,
    oldUnderlying:    current.underlying_tier_status,
    newUnderlying:    preservedUnderlying,
    reasonCode:       'legacy.auto_link_reported_incorrect',
    reasonText:       null,
    relatedPaymentId: null,
    now,
  });

  if (clearClaimBoard) {
    memberTier.setBoardFlag.run(0, now, actor.id, memberId);
  }

  // An administrator's Tier 2 may have come only from the reverted claim: the
  // admin grant writes no Tier 2 row for a member already holding it.
  const adminKeptAtTier2 = keepAdminAtTier2InTx(memberId);

  // The ledger row above says the claim was weighed and set aside. A revert that
  // moved neither tier, underlying tier nor board standing took nothing back,
  // and the revert's own audit row already records it.
  if (preservedTier === current.tier_status && preservedUnderlying === current.underlying_tier_status) return;

  audit({
    actionType: 'tier.auto_link_revert',
    actorType:  actor.type,
    actorId:    actor.id,
    memberId,
    reasonText: null,
    metadata: {
      ...metadata,
      from: current.tier_status,
      to:   preservedTier,
      from_underlying: current.underlying_tier_status,
      to_underlying:   preservedUnderlying,
      ...(clearClaimBoard ? { board_cleared: true } : {}),
      ...(adminKeptAtTier2 ? { admin_tier2_invariant_to: 'tier2' } : {}),
    },
  });
}

/**
 * Why this account cannot be put on the board, or null when it can. Asked by
 * the board form's search, its review and the write itself, so all three refuse
 * the same people. A suspended person is not a member while the suspension
 * runs, and an expelled one is not a member from the decision on, though their
 * account can outlast it while its deletion is still finishing. The decision on
 * file tells an expelled member's restriction from an administrator's own,
 * which does not refuse. Never asked about taking a director off.
 */
export function boardStandingRefusal(memberId: string): string | null {
  const row = account.findMemberForAdminRecord.get(memberId) as
    | { is_system: number; is_deceased: number; restricted_until: string | null }
    | undefined;
  if (!row) return null;
  if (row.is_system === 1) return "This is the platform's own account, so it cannot be put on the board.";
  if (row.is_deceased === 1) return 'This member is marked deceased, so they cannot be put on the board.';
  if (isExpelled(memberId)) return 'The board has expelled this member, so they cannot be put on the board.';
  if (boardSuspensionRuns(row)) {
    return 'The board has suspended this member, so they cannot be put on the board until the suspension ends.';
  }
  return null;
}

/**
 * Promote a member to Tier 3 (governance director).
 *
 * Underlying-tier mapping:
 *   Tier 0 source → underlying='tier1' (Tier 0 is never an underlying tier)
 *   Tier 1 source → underlying='tier1'
 *   Tier 2 source → underlying='tier2'
 *
 * Tier 0 members with current Active Player have AP ended in the same
 * transaction (tier3_grant_ended_active_player).
 *
 * Already-Tier-3 members are rejected with ConflictError. A deceased member, a
 * member the board has suspended or expelled and the platform's own account are
 * rejected with ValidationError (`boardStandingRefusal`).
 */
export function setGovernanceTier3(
  actorId: string,
  memberId: string,
  reasonText: string | null = null,
): { ok: true } {
  const reason = validateReasonText(reasonText);
  return transaction(() => {
    assertAdministrator(actorId);
    const current = getCurrent(memberId);
    if (current.tier_status === 'tier3') {
      throw new ConflictError(`member ${memberId} is already Tier 3`);
    }
    const refusal = boardStandingRefusal(memberId);
    if (refusal) throw new ValidationError(refusal);
    const { auditId } = setGovernanceTier3InTx({
      actorId,
      actorType:  'admin',
      memberId,
      current,
      reasonCode: 'governance.tier3_set',
      reasonText: reason,
      metadata:   {},
    });
    // Board standing moves the member to Tier 3, a change of tier like any
    // other an administrator makes, so it sends the same notice.
    enqueueTierChangeNotice(memberId, 'tier3', reason, auditId);
    return { ok: true as const };
  });
}

/**
 * The board-standing write both paths share: the administrator's grant and a
 * director's legacy claim. Writes the `governance_set` row, ends Active Player
 * for a Tier 0 entrant, sets the board badge and audits, all in the caller's
 * transaction. The caller has already established the member is below Tier 3.
 */
function setGovernanceTier3InTx(args: {
  actorId: string;
  actorType: AuditActorType;
  memberId: string;
  current: TierStatus;
  reasonCode: 'governance.tier3_set' | 'legacy.claim_board_grant';
  reasonText: string | null;
  metadata: Record<string, unknown>;
}): { underlying: UnderlyingTier; auditId: string } {
  const { actorId, memberId, current } = args;
  const now = new Date().toISOString();

  const newUnderlying: UnderlyingTier =
    current.tier_status === 'tier2' ? 'tier2' : 'tier1';

  // End AP first (see comment in applyPurchaseGrant).
  if (current.tier_status === 'tier0') {
    endOnTier3Grant(actorId, memberId, now);
  }

  insertGrant({
    actorId,
    memberId,
    changeType: 'governance_set',
    oldTier: current.tier_status,
    newTier: 'tier3',
    oldUnderlying: null,
    newUnderlying,
    reasonCode: args.reasonCode,
    reasonText: args.reasonText,
    relatedPaymentId: null,
    now,
  });

  // The board badge every surface reads, set with the tier it belongs to.
  memberTier.setBoardFlag.run(1, now, actorId, memberId);

  const auditId = audit({
    actionType: 'tier.governance_set',
    actorType: args.actorType,
    actorId,
    memberId,
    reasonText: args.reasonText,
    metadata: {
      ...args.metadata,
      from: current.tier_status,
      to: 'tier3',
      new_underlying: newUnderlying,
    },
  });

  return { underlying: newUnderlying, auditId };
}

export type LegacyClaimBoardGrantResult =
  | { status: 'granted'; underlying: UnderlyingTier }
  | { status: 'noop'; reason: 'already_tier3' };

// The reason a claim-inherited board grant carries on its ledger and audit rows,
// so neither governance-significant write is left without one.
const LEGACY_CLAIM_BOARD_REASON =
  'Director on the legacy Board of Directors roster at cutover, inherited at claim';

/**
 * Grant board standing and Tier 3 to a member claiming the legacy account of a
 * director on the current legacy board roster at cutover (story
 * M_Claim_Legacy_Account, through the board path of A_Grant_HoF_BAP_Board_Status).
 *
 * Runs after `applyLegacyClaimGrantInTx` in the same claim transaction, so the
 * tier the claim's bases granted is the tier the board flag reverts to: Tier 2
 * stays Tier 2, anything lower becomes Tier 1, and a Tier 0 entrant's Active
 * Player status ends, exactly as for an administrator's grant. The row carries
 * its own reason code, `legacy.claim_board_grant`, so a revert of the claim can
 * tell the standing the claim conferred from one an administrator set.
 *
 * A member already at Tier 3 already holds the standing, so nothing is written.
 */
export function applyLegacyClaimBoardGrantInTx(
  actor: { type: 'member' | 'admin'; id: string },
  memberId: string,
  metadata: Record<string, unknown>,
): LegacyClaimBoardGrantResult {
  const current = getCurrent(memberId);
  if (current.tier_status === 'tier3') {
    return { status: 'noop', reason: 'already_tier3' };
  }
  const { underlying } = setGovernanceTier3InTx({
    actorId:    actor.id,
    actorType:  actor.type,
    memberId,
    current,
    reasonCode: 'legacy.claim_board_grant',
    reasonText: LEGACY_CLAIM_BOARD_REASON,
    metadata,
  });
  return { status: 'granted', underlying };
}

/**
 * Remove Tier 3 governance status. Reverts the member to the underlying tier in
 * force when the seat ends, which an honor, a claim or the undoing of a claim
 * may have moved since the seat was set.
 *
 * A sitting administrator never ends below Tier 2: when the underlying tier is
 * Tier 1, the role's Tier 2 grant follows the governance_removed row in the
 * same transaction (reason code `admin.role_tier2_invariant`) and the audit row
 * records it as `admin_tier2_invariant_to`.
 *
 * Rejected with ConflictError if the member is not currently Tier 3.
 */
export function removeGovernanceTier3(
  actorId: string,
  memberId: string,
  reasonText: string | null = null,
): { ok: true } {
  const reason = validateReasonText(reasonText);
  return transaction(() => {
    assertAdministrator(actorId);
    if (getCurrent(memberId).tier_status !== 'tier3') {
      throw new ConflictError(`member ${memberId} is not Tier 3`);
    }
    const { heldTier, auditId } = removeGovernanceTier3InTx({ type: 'admin', id: actorId }, memberId, reason);
    // The notice names the tier the member actually holds now, which for a
    // sitting administrator is the role's Tier 2 rather than the reverted one.
    enqueueTierChangeNotice(memberId, heldTier, reason, auditId);
    return { ok: true as const };
  });
}

/**
 * The board-removal write every path shares: an administrator's removal, and an
 * account deletion, an expulsion or a deceased marking ending the seat of a
 * director who is gone. Writes the ledger row, clears the board badge and
 * audits, in the caller's transaction, and sends nothing: any notice is the
 * caller's.
 */
function removeGovernanceTier3InTx(
  actor: { type: 'member' | 'admin'; id: string },
  memberId: string,
  reason: string | null,
): { heldTier: UnderlyingTier; auditId: string } {
  const now = new Date().toISOString();
  // The underlying tier in force, as every review shows it: a claim, or the
  // undoing of one, moves it after the seat was set. The row that set the seat
  // answers only where the current row carries none.
  const revertTo = getCurrent(memberId).underlying_tier_status
    ?? (memberTier.getLatestGovernanceSet.get(memberId) as MemberTierGrantLatestRow | undefined)
      ?.new_underlying_tier_status;
  if (!revertTo) {
    // Defensive: a Tier 3 member should always have a governance_set row.
    throw new ConflictError(`member ${memberId} is Tier 3 but has no underlying tier on record`);
  }

  insertGrant({
    actorId: actor.id,
    memberId,
    changeType: 'governance_removed',
    oldTier: 'tier3',
    newTier: revertTo,
    oldUnderlying: revertTo,
    newUnderlying: null,
    reasonCode: 'governance.tier3_removed',
    reasonText: reason,
    relatedPaymentId: null,
    now,
  });

  // The badge goes with the standing it records: a member off the board must
  // not keep showing as on it.
  memberTier.setBoardFlag.run(0, now, actor.id, memberId);

  // An administrator who entered Tier 3 from Tier 1 reverts to Tier 1 above;
  // the role's floor then brings them back to Tier 2.
  const adminKeptAtTier2 = keepAdminAtTier2InTx(memberId);
  const heldTier = adminKeptAtTier2 ? 'tier2' : revertTo;

  const auditId = audit({
    actionType: 'tier.governance_removed',
    actorType: actor.type,
    actorId: actor.id,
    memberId,
    reasonText: reason,
    metadata: {
      from: 'tier3',
      to: heldTier,
      revert_to: revertTo,
      ...(adminKeptAtTier2 ? { admin_tier2_invariant_to: 'tier2' } : {}),
    },
  });
  return { heldTier, auditId };
}

/**
 * End the board standing of a member whose account is being deleted or who is
 * being marked deceased, in that act's own transaction, so neither can keep a
 * seat. Sends nothing, and does nothing for a member who is not a director.
 * Returns whether there was any standing to end.
 */
export function endBoardStandingInTx(
  actor: { type: 'member' | 'admin'; id: string },
  memberId: string,
  reason: string | null,
): boolean {
  if (getCurrent(memberId).tier_status !== 'tier3') return false;
  removeGovernanceTier3InTx(actor, memberId, reason);
  return true;
}

/**
 * Whether setting this tier needs a reason. Lowering one takes something away,
 * and the member is emailed why; raising it, or recording the tier already
 * held, does not. The review page asks this too, so it never lets through an
 * act the write then refuses.
 */
export function tierOverrideNeedsReason(currentTier: MemberTier, newTier: MemberTier): boolean {
  return TIER_RANK[newTier] < TIER_RANK[currentTier];
}

export type AdminOverrideResult =
  | { status: 'changed' }
  /** The member already held the tier, and the reason given is on the ledger. */
  | { status: 'recorded' }
  /** The member already held the tier and no reason was given, so nothing was written. */
  | { status: 'unchanged' };

/**
 * Admin manual tier override. Used for corrections of erroneous prior data
 * and for exceptional remediation. A reason is mandatory when the tier is
 * lowered and optional otherwise. Recording again the tier the member already
 * holds writes only its reason, so without one it writes nothing.
 *
 * Underlying tier on the new row mirrors the prior row when newTier is Tier 3
 * (admin can correct a Tier 3 member's tier without changing underlying);
 * for non-Tier-3 newTier, underlying is cleared.
 */
export function adminOverride(
  actorId: string,
  memberId: string,
  newTier: MemberTier,
  reasonText: string | null,
): AdminOverrideResult {
  const validatedReason = validateReasonText(reasonText);

  return transaction((): AdminOverrideResult => {
    assertAdministrator(actorId);
    assertStandingCorrectable(memberId);
    const now = new Date().toISOString();
    const current = getCurrent(memberId);
    const tierChanged = current.tier_status !== newTier;
    if (!validatedReason && tierOverrideNeedsReason(current.tier_status, newTier)) {
      throw new ValidationError('reason_text is required for admin override');
    }
    if (!validatedReason && !tierChanged) return { status: 'unchanged' };

    // Active Player is a Tier 0 status, so a raise ends it, as a purchase does,
    // and first: the current-standing view stops reporting it once the tier
    // row lands.
    if (current.tier_status === 'tier0' && tierChanged) {
      endOnTierUpgrade(memberId, now, { type: 'admin', id: actorId });
    }

    insertGrant({
      actorId,
      memberId,
      changeType: 'correct',
      oldTier: current.tier_status,
      newTier,
      oldUnderlying: current.underlying_tier_status,
      newUnderlying: newTier === 'tier3' ? current.underlying_tier_status : null,
      reasonCode: 'admin.correction',
      reasonText: validatedReason,
      relatedPaymentId: null,
      now,
    });

    const auditId = audit({
      actionType: 'tier.admin_override',
      actorType: 'admin',
      actorId,
      memberId,
      reasonText: validatedReason,
      metadata: {
        from: current.tier_status,
        to: newTier,
      },
    });

    // A same-tier correction (an admin re-recording the current tier with a
    // new reason) is not a status change, so it sends no notification.
    if (tierChanged) enqueueTierChangeNotice(memberId, newTier, validatedReason, auditId);
    return { status: tierChanged ? 'changed' : 'recorded' };
  });
}

