import { Request, Response, NextFunction } from 'express';
import { getDefaultMediaModerationService } from '../services/mediaModerationService';
import { mediaService } from '../services/mediaService';
import { ForbiddenError, RateLimitedError, ValidationError } from '../services/serviceErrors';
import { handleControllerError, renderForbidden, renderInvalidRequest } from '../lib/controllerErrors';
import { isSafePath } from '../lib/safePath';
import { z } from 'zod';
import { parseFormBody, formOptionalText } from '../lib/parseFormBody';

const flagForm = z.object({
  reason_code: formOptionalText('The reason for the report'),
  reason_text: formOptionalText('Your note about the report'),
  return_to: formOptionalText('The page to return to'),
});

export const mediaFlagController = {
  /** POST /media/item/:mediaId/flag
   *
   *  The item page the report was sent from is the only destination: a recorded
   *  report and a repeat of one the same member already filed both leave that
   *  page saying the item has been reported, and a refused one draws it again
   *  with the form open. The outcome reaches the reporter by email. */
  submit(req: Request, res: Response, next: NextFunction): void {
    const mediaId = req.params['mediaId'] ?? '';
    const itemHref = `/media/item/${encodeURIComponent(mediaId)}`;
    // A body no form sends (a field given twice) is answered on the
    // invalid-request page, with a way back.
    const parsed = parseFormBody(flagForm, req.body);
    if (!parsed.ok) { renderInvalidRequest(res, { title: parsed.message, backHref: itemHref }); return; }
    const form = parsed.data;
    try {
      getDefaultMediaModerationService().flagMediaItem({
        mediaId,
        reporterMemberId: req.user!.userId,
        reasonCode:       form.reason_code,
        reasonText:       form.reason_text,
      });
      res.redirect(303, isSafePath(form.return_to) ? form.return_to : itemHref);
    } catch (err) {
      if (err instanceof RateLimitedError) {
        if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
        res.status(429).type('text/plain').send(err.message);
        return;
      }
      if (err instanceof ForbiddenError) { renderForbidden(res); return; }
      if (err instanceof ValidationError) {
        try {
          res.status(422).render('media/gallery-item', mediaService.getRefusedReportPage(
            form.return_to,
            mediaId,
            { authenticated: req.isMember, memberId: req.user!.userId, slug: req.user!.slug },
            {
              reasonCode: form.reason_code ?? '',
              reasonText: form.reason_text ?? '',
              fieldErrors: err.fieldErrors ?? {},
            },
          ));
        } catch (renderErr) {
          handleControllerError(renderErr, res, next, 'media flag controller');
        }
        return;
      }
      handleControllerError(err, res, next, 'media flag controller');
    }
  },
};
