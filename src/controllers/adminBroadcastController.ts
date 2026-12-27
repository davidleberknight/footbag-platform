/**
 * Admin broadcast controller: HTTP glue over broadcastService. The compose form
 * for one mailing list, the check page it leads to, the send, and the archive of
 * what has been sent. The send follows post-redirect-get and carries its outcome
 * back in the flash cookie. A send with a box left unticked re-renders the check
 * page at 422; any other refusal re-renders the compose form at 422. Each keeps
 * the submitted text and its send token, so a retry is the same send rather than
 * a second one.
 */
import type { NextFunction, Request, Response } from 'express';

import { broadcastService, type ComposeInput } from '../services/broadcastService';
import { NotFoundError, ValidationError } from '../services/serviceErrors';
import { renderNotFound } from '../lib/controllerErrors';
import { FLASH_KIND, writeFlash } from '../lib/flashCookie';

import { z } from 'zod';
import { parseFormBody, formList, formText } from '../lib/parseFormBody';

const composeForm = z.object({
  subject: formText('Subject'),
  bodyText: formText('Message'),
  sendToken: formText('The send token'),
});

/** One of the check page's boxes: ticked, or absent from the post. */
const tickBox = formList('The check box').transform((values) => values.includes('1'));

const sendForm = composeForm.extend({
  checkedAudience: tickBox,
  checkedText: tickBox,
  checkedDetails: tickBox,
});

/** The compose form holding what was typed: at 422 with the refusal, or at 200
 *  when there is none. */
function renderCompose(
  res: Response,
  next: NextFunction,
  slug: string,
  submitted: ComposeInput,
  fieldErrors: Record<string, string>,
): void {
  try {
    const vm = broadcastService.getComposePage(slug, {
      submitted: {
        subject: submitted.subject ?? '',
        bodyText: submitted.bodyText ?? '',
        sendToken: submitted.sendToken ?? '',
      },
      fieldErrors,
    });
    if (!vm) { renderNotFound(res); return; }
    res.status(vm.content.hasErrors ? 422 : 200).render('admin/mailing-lists/compose', vm);
  } catch (err) {
    next(err);
  }
}

/** An email that cannot go out returns to the compose form, where it can be
 *  put right. A form whose send is already used up comes back as a new one, so
 *  the text kept in it can be checked and sent. */
function refuse(res: Response, next: NextFunction, slug: string, input: ComposeInput, err: unknown): void {
  if (err instanceof ValidationError) {
    const kept = err.fieldErrors?.sendToken ? { ...input, sendToken: '' } : input;
    renderCompose(res, next, slug, kept, err.fieldErrors ?? { subject: err.message });
  } else if (err instanceof NotFoundError) {
    renderNotFound(res);
  } else {
    next(err);
  }
}

export const adminBroadcastController = {
  composeForm(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = broadcastService.getComposePage(String(req.params.slug));
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.render('admin/mailing-lists/compose', vm);
    } catch (err) {
      next(err);
    }
  },

  check(req: Request, res: Response, next: NextFunction): void {
    const slug = String(req.params.slug);
    const parsed = parseFormBody(composeForm, req.body);
    if (!parsed.ok) { renderCompose(res, next, slug, parsed.submitted, parsed.fieldErrors); return; }
    try {
      const vm = broadcastService.getSendCheckPage(slug, parsed.data, req.user!.userId);
      res.render('admin/mailing-lists/send-confirm', vm);
    } catch (err) {
      refuse(res, next, slug, parsed.data, err);
    }
  },

  edit(req: Request, res: Response, next: NextFunction): void {
    const parsed = parseFormBody(composeForm, req.body);
    renderCompose(
      res, next, String(req.params.slug),
      parsed.ok ? parsed.data : parsed.submitted, parsed.ok ? {} : parsed.fieldErrors,
    );
  },

  send(req: Request, res: Response, next: NextFunction): void {
    const slug = String(req.params.slug);
    const parsed = parseFormBody(sendForm, req.body);
    if (!parsed.ok) { renderCompose(res, next, slug, parsed.submitted, parsed.fieldErrors); return; }
    const { checkedAudience, checkedText, checkedDetails, ...input } = parsed.data;
    const checks = { checkedAudience, checkedText, checkedDetails };

    try {
      const outcome = broadcastService.sendToList(slug, { ...input, checks }, req.user!.userId);
      // A send carries the number of copies queued, so the sender sees what
      // went out. A repeat of a send already made under this form reports that
      // send's success, as the member announce does, rather than a no-op note.
      const notice = outcome.status === 'sent'
        ? `sent:${outcome.enqueued}`
        : outcome.reason === 'already_sent' ? 'sent' : outcome.reason;
      writeFlash(res, req, FLASH_KIND.MAILING_LIST_RESULT, notice);
      res.redirect(303, `/admin/mailing-lists/${slug}`);
    } catch (err) {
      if (err instanceof ValidationError && err.fieldErrors?.checks) {
        try {
          const vm = broadcastService.getSendCheckPage(
            slug, input, req.user!.userId, { checks, errorList: [err.fieldErrors.checks] },
          );
          res.status(422).render('admin/mailing-lists/send-confirm', vm);
        } catch (pageErr) {
          refuse(res, next, slug, input, pageErr);
        }
        return;
      }
      refuse(res, next, slug, input, err);
    }
  },

  index(req: Request, res: Response, next: NextFunction): void {
    try {
      const pageRaw = parseInt(String(req.query.page ?? '1'), 10);
      res.render('admin/broadcasts/index', broadcastService.getBroadcastIndexPage(
        Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1,
      ));
    } catch (err) {
      next(err);
    }
  },

  detail(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = broadcastService.getBroadcastDetailPage(String(req.params.id));
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.render('admin/broadcasts/detail', vm);
    } catch (err) {
      next(err);
    }
  },
};
