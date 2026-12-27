/**
 * The community announcement an organizer-tier member submits: the form, the
 * submit (a blog-only one goes up at once, anything else waits for review, and
 * one already waiting is changed in place), and the withdrawal of the one
 * waiting.
 *
 * The tier gate is applied at the route; ownership of the path's member key is
 * checked here, and a mismatch is a 404 rather than a 403, so the path cannot be
 * used to discover which member slugs exist. The submit follows
 * post-redirect-get; a refusal (a missing agreement tick, a field error, or an
 * announcement already waiting for review) re-renders the form at 422 with the
 * text, the tick and the send token intact. The form's preview button posts to
 * the same path and re-renders the form, unsaved, with each chosen place shown.
 */
import type { NextFunction, Request, Response } from 'express';

import { broadcastService, type AnnouncementPreviewCard } from '../services/broadcastService';
import { ConflictError, NotFoundError, ValidationError } from '../services/serviceErrors';
import { renderNotFound } from '../lib/controllerErrors';
import { isOwnMemberRoute } from '../lib/routeOwnership';
import { FLASH_KIND, takeFlash, writeFlash } from '../lib/flashCookie';

import { z } from 'zod';
import { parseFormBody, formText, formCheckbox, formOptionalText } from '../lib/parseFormBody';

const announceForm = z.object({
  subject: formText('Subject'),
  bodyText: formText('Message'),
  sendToken: formText('The send token'),
  agree: formCheckbox('Community Standards agreement', '0'),
  publishList: formCheckbox('By email to the announcements list', '0'),
  publishFeed: formCheckbox('In the news feed, as a Community post', '0'),
  publishBlog: formCheckbox('On the blog, as your own post under your name', '0'),
  summaryEventId: formOptionalText('After-event summary for'),
  step: formText('The button'),
});

export const memberAnnounceController = {
  /** GET /members/:memberKey/announce */
  getForm(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    try {
      const notice = takeFlash(req, res, FLASH_KIND.ANNOUNCE_RESULT) ?? undefined;
      const presetPlace = typeof req.query.place === 'string' ? req.query.place : undefined;
      const vm = broadcastService.getAnnouncePage(String(req.params.memberKey), req.user!.userId, { notice, presetPlace });
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.render('members/announce', vm);
    } catch (err) {
      next(err);
    }
  },

  /** POST /members/:memberKey/announce: preview, or submit. */
  postSend(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    const memberKey = String(req.params.memberKey);
    const memberId = req.user!.userId;
    const rerender = (
      submitted: {
        subject: string; bodyText: string; sendToken: string; summaryEventId?: string;
        publishList?: string; publishFeed?: string; publishBlog?: string;
      },
      agreeChecked: boolean,
      fieldErrors: Record<string, string>,
      previewCards?: AnnouncementPreviewCard[],
    ): void => {
      const vm = broadcastService.getAnnouncePage(memberKey, memberId, {
        submitted, agreeChecked, fieldErrors, previewCards, summaryEventId: submitted.summaryEventId,
        publishList: submitted.publishList === '1', publishFeed: submitted.publishFeed === '1',
        publishBlog: submitted.publishBlog === '1',
      });
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.status(previewCards ? 200 : 422).render('members/announce', vm);
    };

    const parsed = parseFormBody(announceForm, req.body);
    if (!parsed.ok) {
      const s = parsed.submitted;
      try {
        rerender(
          {
            subject: s.subject ?? '', bodyText: s.bodyText ?? '', sendToken: s.sendToken ?? '',
            summaryEventId: s.summaryEventId ?? '',
            publishList: s.publishList ?? '0', publishFeed: s.publishFeed ?? '0',
            publishBlog: s.publishBlog ?? '0',
          },
          false,
          parsed.fieldErrors,
        );
      } catch (err) {
        next(err);
      }
      return;
    }
    const input = parsed.data;

    try {
      if (input.step === 'preview') {
        rerender(input, input.agree === '1', {}, broadcastService.previewAnnouncement(input, memberId));
        return;
      }
      // A repeat of this member's own submit reports the first submit's outcome.
      const result = broadcastService.submitAnnouncement(input, memberId);
      const outcome = result.status === 'own_repeat' ? result.outcome
        : result.status === 'held' ? 'held_daily_limit' : result.status;
      // A post that went up is found on the member's posts; anything waiting
      // is shown on the form that holds it.
      if (outcome === 'published') {
        writeFlash(res, req, FLASH_KIND.MEMBER_POST_RESULT, 'published');
        res.redirect(303, `/members/${memberKey}/posts`);
        return;
      }
      writeFlash(res, req, FLASH_KIND.ANNOUNCE_RESULT, outcome);
      res.redirect(303, `/members/${memberKey}/announce`);
    } catch (err) {
      if (err instanceof ValidationError) {
        rerender(input, input.agree === '1', err.fieldErrors ?? { subject: err.message });
        return;
      }
      if (err instanceof ConflictError) {
        rerender(input, input.agree === '1', { subject: err.message });
        return;
      }
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      next(err);
    }
  },

  /** POST /members/:memberKey/announce/withdraw */
  postWithdraw(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    try {
      // Nothing waiting is said so, informationally, rather than refused.
      const result = broadcastService.withdrawPendingAnnouncement(req.user!.userId);
      writeFlash(res, req, FLASH_KIND.MEMBER_POST_RESULT, result.status === 'withdrawn' ? 'withdrawn' : 'nothing_pending');
      res.redirect(303, `/members/${String(req.params.memberKey)}/posts`);
    } catch (err) {
      next(err);
    }
  },
};
