/**
 * A member's own posts: the list of their blog posts, Community posts and any
 * announcement waiting for review, and the form that changes one published
 * post.
 *
 * The member gate is applied at the route, and the tier gate on the edit form
 * and its submit; the list stays open so a member who lost their tier still
 * reads what they wrote. Ownership of the path's member key is checked here,
 * and a mismatch is a 404 rather than a 403, so the path cannot be used to
 * discover which member slugs exist. The service re-checks that the post is
 * the member's own, a member post, and still shown. The submit follows
 * post-redirect-get; a refusal re-renders the form at 422 with what was typed.
 */
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';

import { broadcastService } from '../services/broadcastService';
import { NotFoundError, ValidationError } from '../services/serviceErrors';
import { handleControllerError, renderNotFound } from '../lib/controllerErrors';
import { isOwnMemberRoute } from '../lib/routeOwnership';
import { FLASH_KIND, takeFlash, writeFlash } from '../lib/flashCookie';
import { formText, parseFormBody } from '../lib/parseFormBody';

const editPostForm = z.object({
  title: formText('Title'),
  body: formText('Body'),
});

export const memberPostController = {
  /** GET /members/:memberKey/posts */
  getList(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    try {
      const notice = takeFlash(req, res, FLASH_KIND.MEMBER_POST_RESULT) ?? undefined;
      const vm = broadcastService.getMemberPostsPage(String(req.params.memberKey), req.user!.userId, { notice });
      res.render('members/posts/list', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'member post controller');
    }
  },

  /** GET /members/:memberKey/posts/:postId/edit */
  getEdit(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    try {
      const vm = broadcastService.getMemberPostEditPage(
        String(req.params.memberKey), req.user!.userId, String(req.params.postId),
      );
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.render('members/posts/edit', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'member post controller');
    }
  },

  /** POST /members/:memberKey/posts/:postId/edit */
  postUpdate(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    const memberKey = String(req.params.memberKey);
    const memberId = req.user!.userId;
    const postId = String(req.params.postId);
    const rerender = (submitted: { title: string; body: string }, fieldErrors: Record<string, string>): void => {
      const vm = broadcastService.getMemberPostEditPage(memberKey, memberId, postId, { submitted, fieldErrors });
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.status(422).render('members/posts/edit', vm);
    };

    const parsed = parseFormBody(editPostForm, req.body);
    try {
      if (!parsed.ok) {
        rerender({ title: parsed.submitted.title ?? '', body: parsed.submitted.body ?? '' }, parsed.fieldErrors);
        return;
      }
      // A save that changed nothing reports the same success as the first.
      broadcastService.updateOwnPost(memberId, postId, parsed.data);
      writeFlash(res, req, FLASH_KIND.MEMBER_POST_RESULT, 'saved');
      res.redirect(303, `/members/${memberKey}/posts`);
    } catch (err) {
      if (err instanceof ValidationError && parsed.ok) {
        rerender(parsed.data, err.fieldErrors ?? { title: err.message });
        return;
      }
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      handleControllerError(err, res, next, 'member post controller');
    }
  },
};
