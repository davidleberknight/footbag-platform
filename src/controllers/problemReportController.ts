import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { adminWorkQueueService, type ProblemReportFormValues } from '../services/adminWorkQueueService';
import { RateLimitedError, ValidationError } from '../services/serviceErrors';
import { handleControllerError } from '../lib/controllerErrors';
import { FLASH_KIND, writeFlash, readFlash, clearFlash } from '../lib/flashCookie';
import { parseFormBody, formText } from '../lib/parseFormBody';

const VIEW = 'members/report-problem';
const FORM_PATH = '/report-problem';

const reportForm = z.object({
  summary:       formText('Problem summary'),
  page_url:      formText('Affected page URL'),
  error_message: formText('Error message'),
  steps:         formText('Steps to reproduce'),
});

function valuesOf(submitted: Partial<Record<keyof z.output<typeof reportForm>, string>>): ProblemReportFormValues {
  return {
    summary:      submitted.summary ?? '',
    pageUrl:      submitted.page_url ?? '',
    errorMessage: submitted.error_message ?? '',
    steps:        submitted.steps ?? '',
  };
}

function rerender(
  req: Request, res: Response, status: number, values: ProblemReportFormValues, errorMessage: string,
): void {
  res.status(status).render(VIEW, adminWorkQueueService.getReportProblemPage({
    memberId: req.user!.userId, values, errorMessage,
  }));
}

export const problemReportController = {
  /** GET /report-problem */
  getForm(req: Request, res: Response, next: NextFunction): void {
    try {
      const flash = readFlash(req);
      const submitted = flash?.kind === FLASH_KIND.PROBLEM_REPORT_SUBMITTED;
      if (submitted) clearFlash(res, req);
      const pagePath = typeof req.query.page === 'string' ? req.query.page : null;
      res.render(VIEW, adminWorkQueueService.getReportProblemPage({
        memberId: req.user!.userId, pagePath, submitted,
      }));
    } catch (err) {
      handleControllerError(err, res, next, 'problem report controller');
    }
  },

  /** POST /report-problem */
  postSubmit(req: Request, res: Response, next: NextFunction): void {
    const parsed = parseFormBody(reportForm, req.body);
    try {
      if (!parsed.ok) {
        rerender(req, res, 422, valuesOf(parsed.submitted), parsed.message);
        return;
      }
      const values = valuesOf(parsed.data);
      try {
        adminWorkQueueService.submitProblemReport({
          reportingMemberId: req.user!.userId,
          ...values,
          userAgent: req.get('User-Agent') ?? null,
        });
      } catch (err) {
        if (err instanceof ValidationError) {
          rerender(req, res, 422, values, err.message);
          return;
        }
        if (err instanceof RateLimitedError) {
          if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
          rerender(req, res, 429, values, err.message);
          return;
        }
        throw err;
      }
      // A repeat of the same report lands here too, with the first submit's
      // message, because the report it describes is already on file.
      writeFlash(res, req, FLASH_KIND.PROBLEM_REPORT_SUBMITTED);
      res.redirect(303, FORM_PATH);
    } catch (err) {
      handleControllerError(err, res, next, 'problem report controller');
    }
  },
};
