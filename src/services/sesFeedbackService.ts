/**
 * SesFeedbackService -- SES bounce/complaint feedback intake.
 *
 * Owns the processing of SNS-delivered SES feedback notifications: permanent
 * bounces mark the matching member's email_status 'bounced', complaints mark
 * it 'complained', the member's currently-subscribed mailing-list rows are
 * flipped to the matching 'bounced'/'complained' status, and each reported
 * address that belongs to a member appends an audit row naming that member.
 * Escalation-only writes: an admin-set 'suppressed' status is never
 * overwritten, and a complaint outranks a bounce. A subscription-confirmation
 * message changes nothing on the platform, so it writes no audit row: it
 * surfaces the one-time SubscribeURL on the operator log line for out-of-band
 * confirmation. The URL is a bearer token; the confirmation URL is logged only
 * when it is an HTTPS SNS endpoint within a length bound, and is never
 * auto-fetched. The log is not a void:
 * it ships to CloudWatch and is retained, so the distinction being drawn is
 * which surface holds the token, not whether it is written down at all.
 *
 * Idempotency: the inbound SNS MessageId is claimed in ses_events (INSERT OR
 * IGNORE) inside the same transaction as the status writes; a redelivery whose
 * id is already present short-circuits, so status flips and audit rows happen
 * exactly once. Parallel to the stripe_events webhook idempotency.
 *
 * Tracing: the notification also names the message the provider is reporting
 * on, by an identifier the outbox row kept when it was sent. That identifier
 * and the row it resolves to are recorded on the claim, which is what lets a
 * bounce name the send that produced it. Resolving to nothing is ordinary
 * rather than exceptional -- the per-recipient outbox copy ages out on the
 * outbox retention window -- and the address half of the work proceeds either
 * way, a dead mailbox being a fact about the mailbox and not about the message.
 *
 * A bounce or complaint on a work-queue area's address (a group, not a member)
 * switches that area's digest off by appending a config row, and emails every
 * administrator once, naming the area; an area already off is left alone.
 *
 * Persistence: writes members.email_status and mailing_list_subscriptions
 * status; reads outbox_emails to resolve the reported message; claims
 * ses_events; appends audit_entries; appends system_config (an area switch set
 * to 0); reads system_config_current.
 *
 * Side effects: admin-alerts outbox enqueue when an area is switched off.
 *
 * Transport is not this service's concern: the worker reads the feedback from
 * its queue under the runtime role and checks that each message names the
 * expected topic before handing it over.
 */
import { randomUUID } from 'crypto';
import {
  auth, sesFeedback, mailingListSubscriptions, sesEvents, outbox, systemConfig, transaction,
} from '../db/db';
import { appendAuditEntry } from './auditService';
import { emailService } from './emailService';
import { readIntConfig } from './configReader';
import { WORK_QUEUE_TOPICS, WORK_QUEUE_TOPIC_KEYS, topicRouteConfigKey } from './workQueueTaskTypes';
import { logger } from '../config/logger';
import { safeSubscribeUrlForLog } from '../lib/snsSignature';

export type SesFeedbackResult =
  | { status: 'processed'; kind: 'bounce' | 'complaint'; recipients: number; membersUpdated: number }
  | { status: 'duplicate'; kind: 'bounce' | 'complaint' | 'subscription_confirmation' }
  | { status: 'subscription_pending' }
  | {
    status: 'ignored';
    reason: 'transient_bounce' | 'not_spam_feedback' | 'unknown_type' | 'malformed';
  };

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function processSnsMessage(rawBody: string): SesFeedbackResult {
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return { status: 'ignored', reason: 'malformed' };
  }

  if (envelope.Type === 'SubscriptionConfirmation') {
    // Claim the message id first, exactly as the notification path does, so a
    // repeat of one confirmation logs nothing a second time.
    const confirmationId = typeof envelope.MessageId === 'string' ? envelope.MessageId : null;
    const seenAt = new Date().toISOString();
    let outcome: SesFeedbackResult = { status: 'subscription_pending' };
    transaction(() => {
      if (confirmationId) {
        const claim = sesEvents.insertEventOrIgnore.run(
          confirmationId, seenAt, 'subscription_confirmation', seenAt, 0, null, null,
        );
        if (claim.changes === 0) {
          outcome = { status: 'duplicate', kind: 'subscription_confirmation' };
          return;
        }
      }
      // A pending subscription changes nothing on the platform, so it writes no
      // audit row; this operator log line is its whole trail. The one-time
      // SubscribeURL is a bearer confirmation token. The confirmation URL is
      // logged only when it is an HTTPS SNS endpoint within a length bound, and
      // is never auto-fetched; the token is single-use and expires, which is
      // what makes the log an acceptable home for it.
      logger.warn('ses_feedback.subscription_confirmation_pending', {
        topicArn:     envelope.TopicArn,
        subscribeUrl: safeSubscribeUrlForLog(envelope.SubscribeURL),
      });
    });
    return outcome;
  }

  if (envelope.Type !== 'Notification' || typeof envelope.Message !== 'string') {
    return { status: 'ignored', reason: 'unknown_type' };
  }

  // SNS assigns one MessageId per message and reuses it across delivery retries,
  // so it is the idempotency key for redelivered bounce/complaint notifications.
  const snsMessageId = typeof envelope.MessageId === 'string' ? envelope.MessageId : null;

  let message: Record<string, unknown>;
  try {
    message = JSON.parse(envelope.Message) as Record<string, unknown>;
  } catch {
    return { status: 'ignored', reason: 'malformed' };
  }

  // The mail envelope names the message the provider is reporting on, and its
  // identifier is the one the outbox row kept when the message was sent. It is a
  // different thing from the notification's own identifier above, which says
  // which report this is; the two are easy to confuse and never interchangeable.
  const mail = (message.mail ?? {}) as Record<string, unknown>;
  const mailMessageId = typeof mail.messageId === 'string' ? mail.messageId : null;

  if (message.notificationType === 'Bounce') {
    const bounce = (message.bounce ?? {}) as Record<string, unknown>;
    if (bounce.bounceType !== 'Permanent') {
      // Transient bounces (mailbox full, greylisting) self-heal; recording a
      // permanent status for them would wrongly silence the member.
      return { status: 'ignored', reason: 'transient_bounce' };
    }
    const recipients = (Array.isArray(bounce.bouncedRecipients) ? bounce.bouncedRecipients : [])
      .map((r) => (r as Record<string, unknown>).emailAddress)
      .filter((v): v is string => typeof v === 'string');
    return applyStatus('bounce', recipients, snsMessageId, mailMessageId);
  }

  if (message.notificationType === 'Complaint') {
    const complaint = (message.complaint ?? {}) as Record<string, unknown>;
    // A complaint feedback type of 'not-spam' is the opposite report: the
    // recipient told their provider this mail was wrongly filtered. Treating it
    // like an abuse report would let a member's vote of confidence be the thing
    // that stops their mail, and terminally, since nothing downgrades a
    // complained mailbox. Every other type, and an absent one, is a complaint.
    if (complaint.complaintFeedbackType === 'not-spam') {
      return { status: 'ignored', reason: 'not_spam_feedback' };
    }
    const recipients = (Array.isArray(complaint.complainedRecipients) ? complaint.complainedRecipients : [])
      .map((r) => (r as Record<string, unknown>).emailAddress)
      .filter((v): v is string => typeof v === 'string');
    return applyStatus('complaint', recipients, snsMessageId, mailMessageId);
  }

  return { status: 'ignored', reason: 'unknown_type' };
}

/**
 * A work-queue area's address is a group no member holds, so nothing above
 * reaches it, and the outbox suppresses only member addresses. The platform
 * cannot see which member of the group failed, so the remedy is the area's
 * switch: it goes off with an appended config row, and every administrator is
 * told once, naming the area. An area already off is left alone, so a burst of
 * bounces from the last digest raises one alert, not several. Runs inside the
 * caller's transaction, so the switch, the alert and the notification claim
 * commit together.
 */
function switchOffTopicAddress(normalized: string, snsMessageId: string | null, now: string): void {
  const topic = WORK_QUEUE_TOPIC_KEYS.find((t) => WORK_QUEUE_TOPICS[t].address === normalized);
  if (!topic) return;
  const key = topicRouteConfigKey(topic);
  if (readIntConfig(key, 0) !== 1) return;
  systemConfig.insert.run(
    `cfg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
    now,
    key,
    '0',
    now,
    'Mail to the queue address bounced or was reported as spam',
    null,
  );
  const areaLabel = WORK_QUEUE_TOPICS[topic].label;
  emailService.sendToAdmins({
    template: 'work_queue_topic_route_disabled',
    params: { areaLabel },
    idempotencyKeyPrefix: `work-queue-topic-route-disabled:${snsMessageId ?? now}:${topic}`,
  });
  logger.warn('work-queue area digest switched off after a bounce or complaint', { topic });
}

function applyStatus(
  kind: 'bounce' | 'complaint',
  recipients: string[],
  snsMessageId: string | null,
  mailMessageId: string | null,
): SesFeedbackResult {
  const now = new Date().toISOString();
  let membersUpdated = 0;
  let duplicate = false;
  let outboxEmailId: string | null = null;
  transaction(() => {
    // Which send this report is about, where the platform still holds the row.
    // A message that aged out of the outbox retention window, or one sent by
    // something other than this platform on the same identity, resolves to
    // nothing; the address half below still applies, because a dead mailbox is
    // a fact about the mailbox whether or not the message is still on file.
    if (mailMessageId) {
      const match = outbox.findIdByProviderMessageId.get(mailMessageId) as
        { id: string } | undefined;
      outboxEmailId = match?.id ?? null;
    }
    // Claim the SNS MessageId first. A redelivery whose id is already recorded
    // returns changes=0; short-circuit so the status flips and audit rows are
    // written exactly once. A notification without a MessageId cannot be deduped
    // and is processed (dropping real feedback over a missing key is worse).
    if (snsMessageId) {
      // The recipient count travels with the claim. One notification can name
      // several bounced or complained addresses, and the health view reports
      // recipients, not notifications, so counting rows would undercount.
      const claim = sesEvents.insertEventOrIgnore.run(
        snsMessageId, now, kind, now, recipients.length, mailMessageId, outboxEmailId,
      );
      if (claim.changes === 0) {
        duplicate = true;
        return;
      }
    }
    for (const email of recipients) {
      const normalized = normalizeEmail(email);
      const res = kind === 'bounce'
        ? sesFeedback.markBounced.run(now, normalized)
        : sesFeedback.markComplained.run(now, normalized);
      membersUpdated += res.changes;
      if (kind === 'bounce') {
        mailingListSubscriptions.markBouncedForEmail.run(now, now, 'SES hard bounce', normalized);
      } else {
        mailingListSubscriptions.markComplainedForEmail.run(now, now, 'SES complaint', normalized);
      }
      // Audited only when it moved a member's email status, and then naming the
      // member by id: the log holds nothing about an address no member holds,
      // no repeat of a status already set, and no form of the address itself,
      // because it outlives an erasure.
      const member = auth.findOnboardedMemberIdByEmail.get(normalized) as { id: string } | undefined;
      if (member && res.changes > 0) {
        appendAuditEntry({
          actionType:    kind === 'bounce' ? 'email.bounce_recorded' : 'email.complaint_recorded',
          actorType:     'system',
          actorMemberId: null,
          entityType:    'member',
          entityId:      member.id,
          reasonText:    null,
          metadata:      { outbox_email_id: outboxEmailId },
        });
      }
      switchOffTopicAddress(normalized, snsMessageId, now);
    }
  });
  if (duplicate) {
    return { status: 'duplicate', kind };
  }
  return { status: 'processed', kind, recipients: recipients.length, membersUpdated };
}

export const sesFeedbackService = { processSnsMessage };
