/**
 * MemberDisciplineService -- an administrator's protective restriction of an
 * account, and the record of the IFPA board's decision on a member under the
 * bylaws' discipline article.
 *
 * Owns:
 *   - Restricting an account and lifting a restriction: the state on the member
 *     row, the end of every session (the password version moves on), the
 *     return of an announcement waiting for approval, the audit row and the
 *     member's notice.
 *   - Recording a board decision: the date checks the bylaws set, the decision
 *     row, what each outcome does to the account, and the decision notice.
 *     An expulsion bars the login address by keyed hash and then deletes the
 *     account through AccountDeletionService, the one path every deletion takes.
 *   - The daily pass that lifts ended board suspensions and deletes decisions
 *     past retention.
 *
 * Does not own:
 *   - Refusing a restricted account at sign-in and on every request
 *     (IdentityAccessService and the session middleware read the restriction).
 *   - Refusing a barred address at registration (IdentityAccessService).
 *   - The record page and the confirmation pages (AdminMemberService).
 *   - The notice and the hearing themselves: the board runs those, and the
 *     platform records only what it decided.
 *
 * Required patterns:
 *   - An administrator cannot act on their own account, another
 *     administrator, the platform's own account, or a deleted account.
 *   - Restricting, lifting and recording a decision each re-read that their
 *     actor is an administrator.
 *   - The decision's notice says what the decision did to the restriction and
 *     no more: that it was lifted only when this decision lifted one, and that
 *     the member cannot sign in only when a suspension runs now.
 *   - A restriction is protective and changes nothing else: no tier, no
 *     cancellation, no public content.
 *   - A board suspension's restriction is the board's final decision, so an
 *     administrator cannot lift it; it lifts on its end date. Nor can they lift
 *     an expelled member's, whose deletion the storage refused; recording the
 *     same decision again finishes it.
 *   - The decision's audit row names neither the login address nor who
 *     decided, which may be a person, and carries neither the reasons the
 *     notice gave nor the member's response; all stay on the decision row.
 *   - Each act's writes, audit row and notice are one transaction.
 *   - A resubmitted decision identical to any on the member's file is a repeat:
 *     it writes and sends nothing, and says the decision is already on file. A
 *     repeated expulsion carries on to a deletion the first left unfinished.
 *   - A decision dated before another on file, entered late, is recorded,
 *     audited and emailed but changes no restriction: the later decision
 *     stands. An expulsion always takes effect.
 *   - Once an expulsion is on file every decision but the same one again is
 *     refused, and the daily pass never lifts that member's restriction.
 *
 * Persistence: members (restriction columns, password_version),
 *   membership_discipline_decisions, barred_email_hashes, work_queue_items and
 *   member_announcements (an announcement waiting for approval), audit_entries.
 *
 * Side effects:
 *   - audit_entries append (`auth.account_restricted`,
 *     `auth.account_restriction_lifted`, `member.discipline_recorded`)
 *   - outbox enqueue (`account_restricted`, `account_restriction_lifted`,
 *     `membership_discipline_decided`; an expulsion's notice is sent by the
 *     deletion)
 *
 * Service shape: singleton; the expulsion's deletion reaches storage through
 * the deletion service's own accessor.
 */
import { randomUUID } from 'crypto';
import {
  memberAnnouncements, memberDiscipline, transaction, workQueue,
} from '../db/db';
import { appendAuditEntry } from './auditService';
import { emailService } from './emailService';
import { assertAdministrator, boardSuspensionRuns, isExpelled } from './adminActGuards';
import { getDefaultAccountDeletionService } from './accountDeletionService';
import { NotFoundError, ValidationError } from './serviceErrors';
import { barredEmailHash } from '../lib/barredEmailHash';
import { formatDateDisplay } from './dateFormat';
import { logger } from '../config/logger';

export type DisciplineOutcome = 'suspended' | 'expelled' | 'other_sanction' | 'no_action';

const OUTCOMES: readonly DisciplineOutcome[] = ['suspended', 'expelled', 'other_sanction', 'no_action'];

/** The bylaws' notice period before a suspension or expulsion. */
const NOTICE_DAYS = 15;
/**
 * How long before a suspension or expulsion takes effect the member's
 * opportunity to be heard must come, counted back from the decision date.
 */
const RESPONSE_LEAD_DAYS = 5;

/** Why a running board suspension cannot be lifted by an administrator. */
const SUSPENSION_LIFT_BLOCKED =
  "This restriction is a suspension the board decided, and the board's decision is final. "
  + 'It lifts by itself on its end date.';
/** Why an expelled member's restriction cannot be lifted, and what to do instead. */
export const EXPELLED_LIFT_BLOCKED =
  "This member was expelled, and the board's decision is final. "
  + 'Record the same decision again to finish deleting the account.';
/** The longest reasons the board's notice gives, as pasted from it. */
const NOTICE_REASONS_MAX = 2000;
/** The longest member's response, as pasted from their email or letter. */
const MEMBER_RESPONSE_MAX = 10000;
/** The bylaws' window for challenging a decision, counted from the purge. */
const RETENTION_DAYS = 365;

interface DisciplineMemberRow {
  id: string;
  display_name: string;
  login_email_normalized: string | null;
  is_admin: number;
  is_system: number;
  deleted_at: string | null;
  personal_data_purged_at: string | null;
  restricted_at: string | null;
  restricted_by: string | null;
  restriction_reason: string | null;
  restricted_until: string | null;
}

export interface DecisionRow {
  id: string;
  decided_by: string;
  outcome: DisciplineOutcome;
  notice_date: string;
  hearing_date: string;
  decision_date: string;
  suspended_until: string | null;
  reason: string;
  notice_reasons: string;
  member_response: string | null;
  created_at: string;
}

export interface DecisionInput {
  decidedBy: string;
  outcome: string;
  noticeDate: string;
  hearingDate: string;
  decisionDate: string;
  suspendedUntil: string;
  reason: string;
  noticeReasons: string;
  memberResponse: string;
}

/** A decision whose fields have passed every check. */
export interface CheckedDecision {
  decidedBy: string;
  outcome: DisciplineOutcome;
  noticeDate: string;
  hearingDate: string;
  decisionDate: string;
  suspendedUntil: string | null;
  reason: string;
  noticeReasons: string;
  /** Null when the member sent no response. */
  memberResponse: string | null;
}

export type RestrictResult = { status: 'restricted' } | { status: 'already_restricted' };
export type LiftResult = { status: 'lifted' } | { status: 'not_restricted' };
export type DecisionResult =
  | { status: 'recorded'; outcome: Exclude<DisciplineOutcome, 'expelled'> }
  | { status: 'already_recorded' }
  | { status: 'expelled' }
  | { status: 'expelled_storage_failed' };

function readRow(memberId: string): DisciplineMemberRow {
  const row = memberDiscipline.readMember.get(memberId) as DisciplineMemberRow | undefined;
  if (!row) throw new NotFoundError('No member with that id.');
  return row;
}

/**
 * The accounts no administrator may restrict or record a decision on. Their
 * own, because nobody judges their own case; another administrator, who hands
 * the role on first; the platform's own account; and a deleted account, which
 * has nothing left to restrict.
 */
export function refuseDisciplineTarget(
  actorId: string,
  row: { id: string; is_admin: number; is_system: number; deleted_at: string | null; personal_data_purged_at: string | null },
): void {
  if (row.id === actorId) throw new ValidationError('You cannot act on your own account.');
  if (row.is_admin === 1) {
    throw new ValidationError("An administrator's account cannot be restricted. Remove their administrator role first.");
  }
  if (row.is_system === 1) throw new ValidationError("The platform's own account cannot be restricted.");
  if (row.deleted_at || row.personal_data_purged_at) throw new ValidationError('This account is deleted.');
}

function todayIso(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function parseDate(value: string, label: string): string {
  const date = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
    throw new ValidationError(`Enter the ${label} as a date.`);
  }
  return date;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Check a decision against the bylaws. The platform records the board's
 * decision and runs none of its procedure, but a suspension or expulsion
 * recorded with less notice than the bylaws give, or with the member's
 * opportunity to be heard later than the bylaws allow, is one the bylaws did
 * not allow, so it is refused rather than carried out.
 */
export function checkDecision(input: DecisionInput, now: Date = new Date()): CheckedDecision {
  const outcome = input.outcome.trim() as DisciplineOutcome;
  if (!OUTCOMES.includes(outcome)) throw new ValidationError('Choose the outcome the board decided.');
  const decidedBy = input.decidedBy.trim();
  if (!decidedBy) throw new ValidationError('Enter who decided: the board, or the committee or person it authorized.');
  if (decidedBy.length > 200) throw new ValidationError('Who decided must be 200 characters or fewer.');
  const reason = input.reason.trim();
  if (!reason) throw new ValidationError('Enter the reason the board gave.');
  if (reason.length > 500) throw new ValidationError('The reason must be 500 characters or fewer.');
  const noticeReasons = input.noticeReasons.trim();
  if (!noticeReasons) throw new ValidationError('Enter the reasons given in the notice.');
  if (noticeReasons.length > NOTICE_REASONS_MAX) {
    throw new ValidationError(`The reasons given in the notice must be ${NOTICE_REASONS_MAX} characters or fewer.`);
  }
  const memberResponse = input.memberResponse.trim() || null;
  if (memberResponse !== null && memberResponse.length > MEMBER_RESPONSE_MAX) {
    throw new ValidationError(`The member's response must be ${MEMBER_RESPONSE_MAX} characters or fewer.`);
  }
  const noticeDate = parseDate(input.noticeDate, 'notice date');
  const hearingDate = parseDate(input.hearingDate, 'opportunity to be heard');
  const decisionDate = parseDate(input.decisionDate, 'decision date');
  if (decisionDate > todayIso(now)) throw new ValidationError('The decision date cannot be in the future.');
  if (hearingDate < noticeDate) throw new ValidationError('The opportunity to be heard cannot come before the notice.');
  if (decisionDate < hearingDate) throw new ValidationError('The decision cannot come before the opportunity to be heard.');
  if ((outcome === 'suspended' || outcome === 'expelled') && daysBetween(noticeDate, decisionDate) < NOTICE_DAYS) {
    throw new ValidationError(
      `The bylaws give a member ${NOTICE_DAYS} days' notice before a suspension or expulsion, `
      + 'so the decision date must be at least that long after the notice date.',
    );
  }
  if ((outcome === 'suspended' || outcome === 'expelled')
    && daysBetween(hearingDate, decisionDate) < RESPONSE_LEAD_DAYS) {
    throw new ValidationError(
      `The bylaws give the member an opportunity to be heard at least ${RESPONSE_LEAD_DAYS} days before a `
      + 'suspension or expulsion takes effect, so the opportunity to be heard must be at least '
      + `${RESPONSE_LEAD_DAYS} days before the decision date.`,
    );
  }
  let suspendedUntil: string | null = null;
  if (outcome === 'suspended') {
    suspendedUntil = parseDate(input.suspendedUntil, 'suspension end date');
    if (suspendedUntil <= decisionDate) {
      throw new ValidationError('The suspension must end after the decision date.');
    }
  }
  return {
    decidedBy, outcome, noticeDate, hearingDate, decisionDate, suspendedUntil, reason,
    noticeReasons, memberResponse,
  };
}

function sameDecision(row: DecisionRow, d: CheckedDecision): boolean {
  return row.decided_by === d.decidedBy && row.outcome === d.outcome
    && row.notice_date === d.noticeDate && row.hearing_date === d.hearingDate
    && row.decision_date === d.decisionDate && row.suspended_until === d.suspendedUntil
    && row.reason === d.reason && row.notice_reasons === d.noticeReasons
    && row.member_response === d.memberResponse;
}

function decisionsOnFile(memberId: string): DecisionRow[] {
  return memberDiscipline.listDecisionsForMember.all(memberId) as DecisionRow[];
}

/**
 * How a decision stands against those on file: a repeat of one of them, or
 * superseded by one the board decided later. Every one is compared, because a
 * decision dated earlier than another is recorded beside it, not on top. An
 * expulsion is never superseded.
 */
function againstDecisionsOnFile(memberId: string, d: CheckedDecision): { repeat: boolean; superseded: boolean } {
  const onFile = decisionsOnFile(memberId);
  return {
    repeat:     onFile.some((row) => sameDecision(row, d)),
    superseded: d.outcome !== 'expelled' && onFile.some((row) => row.decision_date > d.decisionDate),
  };
}

/** Nothing follows an expulsion but the same decision again, which finishes the deletion. */
function refuseFurtherDecision(memberId: string): void {
  if (isExpelled(memberId)) throw new ValidationError(EXPELLED_LIFT_BLOCKED);
}

export type RestrictionEffect = 'restricts' | 'lifts' | 'none';

/** What a decision other than an expulsion does to the member's restriction. */
function restrictionEffect(d: CheckedDecision, superseded: boolean, now: Date): RestrictionEffect {
  if (superseded) return 'none';
  return d.outcome === 'suspended' && d.suspendedUntil! > todayIso(now) ? 'restricts' : 'lifts';
}

/** Return an announcement the member has waiting for approval, unsent. */
function returnHeldAnnouncements(memberId: string, actorId: string, nowIso: string): void {
  workQueue.closeOpenAnnouncementReviewsForMember.run(
    nowIso, 'Closed: the member\'s account was restricted; the announcement was not sent.',
    nowIso, actorId, memberId,
  );
  memberAnnouncements.withdrawPendingForMember.run(nowIso, actorId, memberId);
}

/** Lift a standing restriction inside the caller's transaction; the caller writes the notice. */
function liftInTx(
  memberId: string, actor: { id: string | null; type: 'admin' | 'system' }, reason: string | null, nowIso: string,
): string | null {
  const res = memberDiscipline.lift.run(nowIso, actor.id ?? 'system', memberId);
  if (res.changes === 0) return null;
  return appendAuditEntry({
    actionType:    'auth.account_restriction_lifted',
    actorType:     actor.type,
    actorMemberId: actor.id,
    entityType:    'member',
    entityId:      memberId,
    reasonText:    reason,
  });
}

export const memberDisciplineService = {
  readMember(memberId: string): DisciplineMemberRow {
    return readRow(memberId);
  },

  listDecisions(memberId: string): DecisionRow[] {
    return decisionsOnFile(memberId);
  },

  /**
   * Why no administrator may lift this member's restriction, or null when one
   * may. An expulsion outranks a suspension: it has no end date to wait for.
   */
  liftBlockedReason(row: { id: string; restricted_until: string | null }, now: Date = new Date()): string | null {
    if (isExpelled(row.id)) return EXPELLED_LIFT_BLOCKED;
    return boardSuspensionRuns(row, now) ? SUSPENSION_LIFT_BLOCKED : null;
  },

  /** Whether an administrator may lift this member's restriction now. */
  canLift(row: { id: string; restricted_at: string | null; restricted_until: string | null }, now: Date = new Date()): boolean {
    return row.restricted_at !== null && this.liftBlockedReason(row, now) === null;
  },

  restrict(actorId: string, memberId: string, reason: string): RestrictResult {
    return transaction(() => {
      assertAdministrator(actorId);
      const row = readRow(memberId);
      refuseDisciplineTarget(actorId, row);
      if (row.restricted_at) return { status: 'already_restricted' } as const;
      const nowIso = new Date().toISOString();
      memberDiscipline.restrict.run(nowIso, actorId, reason, null, nowIso, actorId, memberId);
      returnHeldAnnouncements(memberId, actorId, nowIso);
      const auditId = appendAuditEntry({
        actionType:    'auth.account_restricted',
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'member',
        entityId:      memberId,
        reasonText:    reason,
      });
      emailService.sendActNotice({
        template: 'account_restricted',
        params:   { memberName: row.display_name, note: reason },
        memberId,
        actId:    auditId,
      });
      return { status: 'restricted' } as const;
    });
  },

  /** Lift a restriction. The reason is optional: the member gets back what they
   *  lost, so nothing is owed an explanation. */
  lift(actorId: string, memberId: string, reason: string | null): LiftResult {
    return transaction(() => {
      assertAdministrator(actorId);
      const row = readRow(memberId);
      refuseDisciplineTarget(actorId, row);
      if (!row.restricted_at) return { status: 'not_restricted' } as const;
      const blocked = this.liftBlockedReason(row);
      if (blocked) throw new ValidationError(blocked);
      const nowIso = new Date().toISOString();
      const auditId = liftInTx(memberId, { id: actorId, type: 'admin' }, reason, nowIso);
      if (auditId) {
        emailService.sendActNotice({
          template: 'account_restriction_lifted',
          params:   { memberName: row.display_name, note: reason },
          memberId,
          actId:    auditId,
        });
      }
      return { status: 'lifted' } as const;
    });
  },

  /**
   * Check a decision as recording it would, writing nothing, and say what it
   * would do to the member's restriction, and whether it is already on file.
   */
  previewDecision(
    actorId: string, memberId: string, input: DecisionInput, now: Date = new Date(),
  ): { decision: CheckedDecision; effect: RestrictionEffect; repeat: boolean } {
    refuseDisciplineTarget(actorId, readRow(memberId));
    const decision = checkDecision(input, now);
    const { repeat, superseded } = againstDecisionsOnFile(memberId, decision);
    if (!repeat) refuseFurtherDecision(memberId);
    return { decision, effect: restrictionEffect(decision, superseded, now), repeat };
  },

  /**
   * Record the board's decision and carry it out. A suspension restricts the
   * account until its end date; an expulsion bars the address and deletes the
   * account; any other outcome lifts a standing restriction, since the board
   * has ruled. A decision older than one on file changes no restriction, and
   * an expelled member takes no further decision.
   */
  async recordDecision(actorId: string, memberId: string, input: DecisionInput): Promise<DecisionResult> {
    const decision = checkDecision(input);
    const now = new Date();
    const nowIso = now.toISOString();

    const committed = transaction(() => {
      assertAdministrator(actorId);
      const row = readRow(memberId);
      // A repeat of an expulsion whose deletion failed part-way finds the
      // account restricted and its decision already standing, and carries on
      // to the deletion rather than writing the decision twice.
      const { repeat, superseded } = againstDecisionsOnFile(memberId, decision);
      if (repeat) return { row, repeat };
      refuseDisciplineTarget(actorId, row);
      refuseFurtherDecision(memberId);

      const decisionId = `discipline_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      memberDiscipline.insertDecision.run(
        decisionId, nowIso, actorId, memberId, decision.decidedBy, decision.outcome,
        decision.noticeDate, decision.hearingDate, decision.decisionDate, decision.suspendedUntil,
        decision.reason, decision.noticeReasons, decision.memberResponse,
      );
      // The notice's reasons and the member's response stay on the decision
      // row: the audit row carries none of the member's own words.
      const auditId = appendAuditEntry({
        actionType:    'member.discipline_recorded',
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'member',
        entityId:      memberId,
        reasonText:    decision.reason,
        metadata: {
          decision_id:     decisionId,
          outcome:         decision.outcome,
          notice_date:     decision.noticeDate,
          hearing_date:    decision.hearingDate,
          decision_date:   decision.decisionDate,
          suspended_until: decision.suspendedUntil,
        },
      });

      if (decision.outcome === 'expelled') {
        // Barred and locked out now, inside the same transaction as the
        // decision, so nothing the deletion below does or fails to do leaves
        // the member able to act or to register again.
        if (row.login_email_normalized) {
          memberDiscipline.insertBarredHash.run(barredEmailHash(row.login_email_normalized), nowIso, actorId);
        }
        memberDiscipline.restrict.run(nowIso, actorId, decision.reason, null, nowIso, actorId, memberId);
        returnHeldAnnouncements(memberId, actorId, nowIso);
        return { row, repeat: false };
      }

      const effect = restrictionEffect(decision, superseded, now);
      let restrictionLifted = false;
      if (effect === 'restricts') {
        memberDiscipline.restrict.run(
          nowIso, actorId, decision.reason, decision.suspendedUntil, nowIso, actorId, memberId,
        );
        if (!row.restricted_at) returnHeldAnnouncements(memberId, actorId, nowIso);
      } else if (effect === 'lifts') {
        restrictionLifted = liftInTx(memberId, { id: actorId, type: 'admin' }, decision.reason, nowIso) !== null;
      }
      emailService.sendActNotice({
        template: 'membership_discipline_decided',
        params: {
          memberName: row.display_name,
          outcome:    decision.outcome,
          untilDate:  decision.suspendedUntil ? formatDateDisplay(decision.suspendedUntil) : '',
          note:       decision.reason,
          isRestrictedNow: effect === 'restricts',
          restrictionLifted,
        },
        memberId,
        actId: auditId,
      });
      return { row, repeat: false };
    });

    if (decision.outcome !== 'expelled') {
      return committed.repeat
        ? { status: 'already_recorded' }
        : { status: 'recorded', outcome: decision.outcome };
    }
    if (committed.row.deleted_at) return { status: 'expelled' };
    const deletion = await getDefaultAccountDeletionService().requestAccountDeletion({
      memberId,
      byAdmin: { adminMemberId: actorId, reason: decision.reason, notice: 'expelled' },
    });
    switch (deletion.status) {
      case 'deleted':
      case 'already_deleted':
        return { status: 'expelled' };
      case 'storage_failed':
        return { status: 'expelled_storage_failed' };
      case 'not_found':
        throw new NotFoundError('member not found');
      case 'administrator':
        throw new ValidationError("An administrator's account cannot be deleted. Remove their administrator role first.");
    }
  },

  /**
   * The daily pass: lift every board suspension whose end date has come, and
   * delete every decision past the bylaws' challenge window. Each lift re-reads
   * its row inside its own transaction, so a restriction changed after the
   * listing is left as it now stands.
   */
  runDailyPass(now: Date = new Date()): { lifted: number; decisionsDeleted: number } {
    const today = todayIso(now);
    const nowIso = now.toISOString();
    const ids = (memberDiscipline.listEndedSuspensions.all(today) as { id: string }[]).map((r) => r.id);
    let lifted = 0;
    for (const memberId of ids) {
      try {
        const done = transaction(() => {
          const row = readRow(memberId);
          if (row.restricted_until === null || row.restricted_until > today || row.deleted_at) return false;
          if (isExpelled(memberId)) return false;
          const auditId = liftInTx(memberId, { id: null, type: 'system' }, 'The board suspension ended.', nowIso);
          if (!auditId) return false;
          emailService.sendActNotice({
            template: 'account_restriction_lifted',
            params:   { memberName: row.display_name, note: 'Your suspension has ended.' },
            memberId,
            actId:    auditId,
          });
          return true;
        });
        if (done) lifted += 1;
      } catch (err) {
        logger.error('SYS_Apply_Membership_Discipline: suspension lift failed', {
          memberId,
          errorClass: err instanceof Error ? err.name : typeof err,
        });
      }
    }
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86_400_000).toISOString();
    const decisionsDeleted = memberDiscipline.deleteDecisionsPastRetention.run(cutoff).changes;
    return { lifted, decisionsDeleted };
  },
};
