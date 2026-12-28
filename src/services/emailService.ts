/**
 * Email service — the single path for sending any platform email.
 *
 * Owns: the render step over `email_templates` rows for the registry defined
 * in `emailTemplateRegistry.ts` (logical send key → typed param shaper;
 * variant template key → stored wording), and stamping the variant
 * `template_key` onto the outbox row. Does not own the outbox/SES transport
 * (`communicationService`) or template authoring (the sidecar seeder
 * pre-go-live; the admin template editor after).
 *
 * Render contract: the wording comes from the `email_templates` row for the
 * shaped variant key — a disabled row suppresses that email type (warn-logged,
 * nothing enqueued); a missing row for a registered key is a seed invariant
 * violation and throws; an unresolved `{token}` is warn-logged, naming the
 * member it goes to, and left literal rather than failing the send. The row's `pii_classification` is the
 * effective value (admin-editable override); the registry carries the
 * canonical default.
 *
 * List settings: a message to a mailing list, or one tagged with the list it
 * belongs to, goes out from that list's sender with that list's subject prefix.
 *
 * Bodies are plain text: the SES transport sends them as a text part, so an
 * interpolated member-supplied value cannot inject mail headers, and a
 * newline in a value only adds body lines.
 *
 * Deliverability: a best-effort send whose target mailbox has a non-ok
 * email_status is suppressed at the outbox enqueue (the transport owns that
 * gate); `strict` sends bypass it, because they are security signals
 * answering an act on the account's own address, where non-delivery is its
 * own risk.
 */
import {
  getCommunicationService,
  type EnqueueResult,
  type EnqueueOutcome,
  type MailingListEnqueueResult,
} from './communicationService';
import {
  account, emailTemplates, inTransaction, mailingLists, outbox,
  type EmailTemplateRow, type MailingListRow,
} from '../db/db';
import { logger } from '../config/logger';
import { applyListPrefix } from '../lib/listSubject';
import { describeError } from '../lib/logRedaction';
import {
  shapeEmail,
  emailTemplateDefaultClassification,
  type EmailPiiClass,
  type EmailTemplateKey,
  type ShapedEmail,
  type TemplateParams,
} from './emailTemplateRegistry';

export { listEmailTemplateKeys } from './emailTemplateRegistry';
export type { EmailPiiClass, EmailTemplateKey, TemplateParams, TierKey } from './emailTemplateRegistry';

/**
 * Effective PII classification for a template_key: the email_templates row's
 * value when present (the admin-editable override), else the registry default;
 * null when the key is unregistered and has no row.
 */
export function emailTemplateClassification(key: string | null | undefined): EmailPiiClass | null {
  if (!key) return null;
  const row = emailTemplates.getByKey.get(key) as EmailTemplateRow | undefined;
  if (row) return row.pii_classification as EmailPiiClass;
  return emailTemplateDefaultClassification(key);
}

const MERGE_TOKEN_RE = /\{([a-z][a-zA-Z0-9]*)\}/g;

function substituteTokens(
  text: string,
  merge: Record<string, string>,
  variant: string,
  field: 'subject' | 'body',
  memberId: string | null,
): string {
  return text.replace(MERGE_TOKEN_RE, (match, token: string) => {
    const value = merge[token];
    if (value === undefined) {
      logger.warn('email template merge token unresolved; left literal', { variant, field, token, memberId });
      return match;
    }
    return value;
  });
}

type RenderOutcome =
  | { status: 'rendered'; subject: string; bodyText: string }
  | { status: 'suppressed' };

/** `memberId` is who the message goes to, for the log; null for a mailing list
 *  or a platform address. */
function renderVariant(shaped: ShapedEmail, memberId: string | null): RenderOutcome {
  const row = emailTemplates.getByKey.get(shaped.variant) as EmailTemplateRow | undefined;
  if (!row) {
    // Every registered variant is seeded from its committed sidecar; a
    // missing row means this database was built without the email-template
    // seed and cannot send mail correctly.
    throw new Error(
      `email_templates row missing for registered template '${shaped.variant}'; `
      + 'run scripts/seed_email_templates.py against this database',
    );
  }
  if (!row.is_enabled) {
    logger.warn('email suppressed: template disabled', { template: shaped.variant });
    return { status: 'suppressed' };
  }
  return {
    status: 'rendered',
    subject: substituteTokens(row.subject_template, shaped.merge, shaped.variant, 'subject', memberId),
    bodyText: substituteTokens(row.body_template, shaped.merge, shaped.variant, 'body', memberId),
  };
}

/**
 * A list's own sender and subject prefix, put on a message going to it. A
 * message to no list, or to a list setting neither, goes out as rendered from
 * the platform's default sender.
 */
function dressedForList(slug: string | undefined, subject: string): { subject: string; fromIdentity?: string } {
  const list = slug ? mailingLists.getBySlug.get(slug) as MailingListRow | undefined : undefined;
  if (!list) return { subject };
  return {
    subject: applyListPrefix(list.subject_prefix, subject),
    fromIdentity: list.from_identity ?? undefined,
  };
}

export type SendResult = EnqueueResult | { id: null; status: 'suppressed' };

/**
 * The outbox key of an administrator's act notice: one per template, act and
 * recipient. A repeat of the act reads it to report whether the first submit's
 * notice went out.
 */
export function actNoticeKey(template: EmailTemplateKey, actId: string, memberId: string): string {
  return `${template}:${actId}:${memberId}`;
}

/**
 * Whether an act left a notice for anyone in the outbox. Read across every
 * recipient of the act rather than from today's recipients, because an event's
 * organizers may have changed since the act mailed them.
 */
export function actNoticeQueued(template: EmailTemplateKey, actId: string): boolean {
  const key = `${template}:${actId}`;
  return outbox.findAnyInKeyRange.get(`${key}:`, `${key};`) !== undefined;
}

/**
 * Narrows the enqueue outcome to the single-recipient answer callers of `send`
 * expect. One audience of one resolves to at most one row, so the counts say
 * which of the three states it reached.
 */
function singleResult(outcome: EnqueueOutcome): SendResult {
  if (outcome.duplicates > 0) return { id: outcome.ids[0], status: 'duplicate' };
  if (outcome.enqueued > 0) return { id: outcome.ids[0], status: 'enqueued' };
  return { id: null, status: 'suppressed' };
}

interface SendBase {
  recipientEmail: string;
  /** Erasure reaches an outbox row only through this column, so it is set for
   *  every member recipient. Null only for a platform role address, such as the
   *  treasurer contact the reconciliation digest goes to, which belongs to no
   *  member and has nothing to erase. */
  recipientMemberId: string | null;
  idempotencyKey?: string;
  /** Use the strict enqueue (surfaces transport failures as 503) for security-signal emails. */
  strict?: boolean;
  /** Tags the outbox row with the list a list-associated individual send belongs to. */
  mailingListId?: string;
}

/**
 * A message with nobody to go to. A deceased member is sent nothing by design,
 * so that is only information; anyone else without an address is a warning.
 */
function logSkippedRecipient(template: EmailTemplateKey, memberId: string): void {
  if (account.findDeceasedById.get(memberId)) {
    logger.info(`${template} skipped: the member is deceased`, { memberId });
    return;
  }
  logger.warn(`${template} skipped: no deliverable recipient`, { memberId });
}

export const emailService = {
  /** Render the named template from its email_templates row and enqueue it, stamping the variant template_key. */
  send<K extends EmailTemplateKey>(
    input: SendBase & { template: K; params: TemplateParams<K> },
  ): SendResult {
    const shaped = shapeEmail(input.template, input.params);
    const rendered = renderVariant(shaped, input.recipientMemberId);
    if (rendered.status === 'suppressed') return { id: null, status: 'suppressed' };
    const outcome = getCommunicationService().enqueue({
      audience: {
        kind: 'address',
        email: input.recipientEmail,
        memberId: input.recipientMemberId,
        listTag: input.mailingListId,
      },
      ...dressedForList(input.mailingListId, rendered.subject),
      bodyText: rendered.bodyText,
      templateKey: shaped.variant,
      idempotencyKey: input.idempotencyKey,
      strict: input.strict,
    });
    return singleResult(outcome);
  },

  /**
   * Fire-and-forget member notification. Resolves the member's deliverable email
   * (or uses the one supplied), skips when there is none (information in the log
   * for a deceased member, a warning for anyone else), and sends best-effort so a delivery problem never unwinds the committed action
   * that triggered it.
   */
  sendToMember<K extends EmailTemplateKey>(input: {
    template: K;
    params: TemplateParams<K>;
    memberId: string;
    idempotencyKey: string;
  }): void {
    const row = account.findNotificationContactById.get(input.memberId) as
      | { login_email: string | null }
      | undefined;
    if (!row?.login_email) {
      logSkippedRecipient(input.template, input.memberId);
      return;
    }
    try {
      emailService.send({
        template: input.template,
        params: input.params,
        recipientEmail: row.login_email,
        recipientMemberId: input.memberId,
        idempotencyKey: input.idempotencyKey,
      });
    } catch (err) {
      logger.error(`${input.template} email enqueue failed`, {
        ...describeError(err),
        memberId: input.memberId,
      });
    }
  },

  /**
   * The notice an administrator's act sends to the member it changed. Queued
   * inside the act's own transaction, so the change and its notice commit or
   * roll back together: a crash between them can neither lose the notice of a
   * change that stands nor send one about a change that never happened.
   *
   * Best-effort: a deceased, deleted, erased or undeliverable recipient is
   * skipped and logged, and the act still commits, because an administrator's
   * correction must not hinge on whether its notice can go. Keyed on the
   * template, the act and the recipient, so a repeat of one act queues nothing
   * more and a later act notifies again. Returns whether a notice for this act
   * is in the outbox.
   */
  sendActNotice<K extends EmailTemplateKey>(input: {
    template: K;
    params: TemplateParams<K>;
    memberId: string;
    /** The act's audit row id; for an act whose audit row is written after its
     *  notices, because the row records what they reached, the id that row
     *  records for the act. */
    actId: string;
    /** The address the act just took off the account, to tell its holder too. */
    formerAddress?: string;
  }): boolean {
    if (!inTransaction()) {
      throw new Error(`${input.template} notice must be queued inside its act's transaction`);
    }
    const row = account.findNotificationContactById.get(input.memberId) as
      | { login_email: string | null }
      | undefined;
    if (!row?.login_email) {
      logSkippedRecipient(input.template, input.memberId);
      return false;
    }
    try {
      const sent = emailService.send({
        template: input.template,
        params: input.params,
        recipientEmail: input.formerAddress ?? row.login_email,
        recipientMemberId: input.memberId,
        idempotencyKey: actNoticeKey(input.template, input.actId, input.memberId)
          + (input.formerAddress ? ':former' : ''),
      });
      return sent.status !== 'suppressed';
    } catch (err) {
      logger.error(`${input.template} email enqueue failed`, {
        ...describeError(err),
        memberId: input.memberId,
      });
      return false;
    }
  },

  /** Render the named template and fan it out to a mailing list, stamping the variant template_key. */
  sendToMailingList<K extends EmailTemplateKey>(
    input: { template: K; params: TemplateParams<K>; mailingListSlug: string; idempotencyKeyPrefix: string },
  ): MailingListEnqueueResult {
    const shaped = shapeEmail(input.template, input.params);
    const rendered = renderVariant(shaped, null);
    if (rendered.status === 'suppressed') return { enqueued: 0, duplicates: 0 };
    const outcome = getCommunicationService().enqueue({
      audience: { kind: 'list', slug: input.mailingListSlug },
      ...dressedForList(input.mailingListSlug, rendered.subject),
      bodyText: rendered.bodyText,
      templateKey: shaped.variant,
      idempotencyKey: input.idempotencyKeyPrefix,
    });
    return { enqueued: outcome.enqueued, duplicates: outcome.duplicates };
  },

  /** Fan an admin notification out to every administrator via the admin-alerts list. */
  sendToAdmins<K extends EmailTemplateKey>(
    input: { template: K; params: TemplateParams<K>; idempotencyKeyPrefix: string },
  ): MailingListEnqueueResult {
    return emailService.sendToMailingList({
      template: input.template,
      params: input.params,
      mailingListSlug: 'admin-alerts',
      idempotencyKeyPrefix: input.idempotencyKeyPrefix,
    });
  },
};
