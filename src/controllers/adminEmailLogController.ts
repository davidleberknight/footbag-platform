import type { Request, Response, NextFunction } from 'express';
import { emailLogService, emailLogListingHref, type EmailLogQuery } from '../services/emailLogService';
import { ValidationError } from '../services/serviceErrors';
import { handleControllerError } from '../lib/controllerErrors';
import { FLASH_KIND, writeFlash, readFlash, clearFlash } from '../lib/flashCookie';
import type { OutcomeTone } from '../lib/outcomeNotice';
import { z } from 'zod';
import { parseFormBody, formOptionalText } from '../lib/parseFormBody';

// The listing a message's form was submitted from, carried under the names the
// listing's address uses.
const listingFields = {
  recipient: formOptionalText('Recipient'),
  template: formOptionalText('Template'),
  status: formOptionalText('Status'),
  from: formOptionalText('From'),
  to: formOptionalText('To'),
  filled_from: formOptionalText('From'),
  filled_to: formOptionalText('To'),
  page: formOptionalText('Page'),
};
const reviewForm = z.object({ note: formOptionalText('Note'), ...listingFields });
const openForm = z.object({ reason: formOptionalText('Reason'), ...listingFields });

/** Trim a query value to a non-empty string, or undefined. */
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** The listing named by an address's query or by a message form's fields. */
function parseListing(source: Record<string, unknown>): EmailLogQuery {
  const pageRaw = parseInt(String(source.page ?? '1'), 10);
  return {
    recipient: str(source.recipient),
    templateKey: str(source.template),
    status: str(source.status),
    fromDate: str(source.from),
    toDate: str(source.to),
    filledFrom: str(source.filled_from),
    filledTo: str(source.filled_to),
    page: Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1,
  };
}

/**
 * What the administrator is told after a review, by outcome, each with its own
 * tone. One review can land three different ways, and each must render
 * distinctly: a review that happened, one somebody else had already done, and
 * a refusal on a message that was never in a failed state.
 */
const REVIEW_NOTICES: Record<string, [OutcomeTone, string]> = {
  reviewed:         ['ok',   'Message marked reviewed. It stays in the log and on the health page; it no longer waits on anyone.'],
  already_reviewed: ['info', 'That message was already reviewed, so nothing changed.'],
  not_reviewable:   ['no',   'That message is not in a failed state, so there is nothing to review.'],
};

export const adminEmailLogController = {
  /** GET /admin/email-log */
  index(req: Request, res: Response, next: NextFunction): void {
    try {
      const flash = readFlash(req);
      const notice = flash?.kind === FLASH_KIND.EMAIL_LOG_REVIEWED
        ? REVIEW_NOTICES[String(flash.payload)] ?? undefined
        : undefined;
      if (flash) clearFlash(res, req);
      res.render('admin/email-log/index', emailLogService.getEmailLogPage(parseListing(req.query), notice));
    } catch (err) {
      handleControllerError(err, res, next, 'admin email-log controller');
    }
  },

  /** POST /admin/email-log/:id/open
   *
   *  Answers with the message itself, not a redirect: a page read may write
   *  nothing, so an address that showed the message would show it unrecorded. */
  open(req: Request, res: Response, next: NextFunction): void {
    const outboxId = req.params['id'] ?? '';
    const parsed = parseFormBody(openForm, req.body);
    const fields = parsed.ok ? parsed.data : parsed.submitted;
    const listing = parseListing(fields);
    try {
      if (!parsed.ok) throw new ValidationError(parsed.message);
      res.render('admin/email-log/message', emailLogService.openMessage({
        outboxId, adminMemberId: req.user!.userId, reason: parsed.data.reason, listing,
      }));
    } catch (err) {
      if (err instanceof ValidationError) {
        res.status(422).render(
          'admin/email-log/index',
          emailLogService.getEmailLogPage(listing, ['no', err.message], { outboxId, reason: fields.reason ?? '' }),
        );
        return;
      }
      handleControllerError(err, res, next, 'admin email-log controller');
    }
  },

  /** POST /admin/email-log/:id/review
   *
   *  Returns to the filtered listing the administrator was reading, so working
   *  through the dead-letter filter does not throw them back to the whole log
   *  after every item. */
  review(req: Request, res: Response, next: NextFunction): void {
    const outboxId = req.params['id'] ?? '';
    const parsed = parseFormBody(reviewForm, req.body);
    const fields = parsed.ok ? parsed.data : parsed.submitted;
    const listing = parseListing(fields);
    try {
      if (!parsed.ok) throw new ValidationError(parsed.message);
      const result = emailLogService.markReviewed({
        outboxId,
        adminMemberId: req.user!.userId,
        note:          parsed.data.note,
      });
      writeFlash(res, req, FLASH_KIND.EMAIL_LOG_REVIEWED, result.status);
      res.redirect(303, emailLogListingHref(listing, listing.page ?? 1));
    } catch (err) {
      if (err instanceof ValidationError) {
        // The refusal has to say itself. Re-rendering the listing bare left the
        // administrator looking at an unchanged page with no hint that the
        // review was rejected, which reads exactly like a click that did
        // nothing.
        res.status(422).render(
          'admin/email-log/index',
          emailLogService.getEmailLogPage(listing, ['no', err.message], { outboxId, note: fields.note ?? '' }),
        );
        return;
      }
      handleControllerError(err, res, next, 'admin email-log controller');
    }
  },
};
