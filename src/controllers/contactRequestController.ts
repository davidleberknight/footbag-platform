import { Request, Response, NextFunction } from 'express';
import {
  adminWorkQueueService, CONTACT_CATEGORIES, CONTACT_CATEGORY_LABELS, CONTACT_REQUEST_CONFIRMATION,
} from '../services/adminWorkQueueService';
import { clubService } from '../services/clubService';
import { RateLimitedError, ValidationError } from '../services/serviceErrors';
import { handleControllerError, renderNotFound } from '../lib/controllerErrors';
import { PageViewModel } from '../types/page';
import { FLASH_KIND, writeFlash, readFlash, clearFlash } from '../lib/flashCookie';
import { isOwnMemberRoute } from '../lib/routeOwnership';
import { z } from 'zod';
import { parseFormBody, formText } from '../lib/parseFormBody';

const contactForm = z.object({
  category: formText('What this is about'),
  message: formText('Your message'),
});

interface ContactAdminContent {
  memberKey: string;
  formAction: string;
  cancelHref: string;
  /** The separate form for a fault on the website itself. */
  reportProblemHref: string;
  categories: { value: string; label: string }[];
  prefilledCategory: string;
  prefilledMessage: string;
  errorMessage: string | null;
  successFlag: boolean;
  /** The confirmation shown after a submit; null on every other render. */
  successMessage: string | null;
}

function buildViewModel(
  req: Request,
  opts: {
    errorMessage?: string;
    prefilledCategory?: string;
    prefilledMessage?: string;
    successFlag?: boolean;
  } = {},
): PageViewModel<ContactAdminContent> {
  const memberKey = req.params.memberKey;
  return {
    seo:  { title: 'Contact IFPA Admin' },
    page: { sectionKey: 'members', pageKey: 'member_contact_admin', title: 'Contact IFPA Admin' },
    content: {
      memberKey,
      formAction: `/members/${memberKey}/contact-admin`,
      cancelHref: `/members/${memberKey}/edit`,
      reportProblemHref: '/report-problem',
      categories: CONTACT_CATEGORIES.map((c) => ({ value: c, label: CONTACT_CATEGORY_LABELS[c] })),
      prefilledCategory: opts.prefilledCategory ?? '',
      prefilledMessage:  opts.prefilledMessage  ?? '',
      errorMessage:      opts.errorMessage ?? null,
      successFlag:       opts.successFlag ?? false,
      successMessage:    opts.successFlag ? CONTACT_REQUEST_CONFIRMATION : null,
    },
  };
}

export const contactRequestController = {
  /** GET /members/:memberKey/contact-admin */
  getForm(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) { renderNotFound(res); return; }
    try {
      const flash = readFlash(req);
      let successFlag = false;
      if (flash?.kind === FLASH_KIND.CONTACT_SUBMITTED) {
        successFlag = true;
        clearFlash(res, req);
      }
      // A control that names what it is for arrives with its topic chosen, so
      // the member writes their message instead of answering a question their
      // click already answered. Anything not on the list is ignored rather
      // than rejected: a stale or hand-edited link should still open the form.
      const requested = String(req.query.category ?? '');
      const prefilledCategory = (CONTACT_CATEGORIES as readonly string[]).includes(requested)
        ? requested
        : undefined;
      const club = req.query.club;
      const prefilledMessage = prefilledCategory === 'club_hashtag_correction' && typeof club === 'string'
        ? clubService.hashtagChangeRequestOpening(club) ?? undefined
        : undefined;
      const vm = buildViewModel(req, { successFlag, prefilledCategory, prefilledMessage });
      res.render('members/contact-admin', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'contact request controller');
    }
  },

  /** POST /members/:memberKey/contact-admin */
  postSubmit(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) { renderNotFound(res); return; }
    const parsed = parseFormBody(contactForm, req.body);
    if (!parsed.ok) {
      try {
        res.status(422).render('members/contact-admin', buildViewModel(req, {
          errorMessage: parsed.message,
          prefilledCategory: parsed.submitted.category ?? '',
          prefilledMessage: parsed.submitted.message ?? '',
        }));
      } catch (err) {
        handleControllerError(err, res, next, 'contact request controller');
      }
      return;
    }
    const { category, message } = parsed.data;
    try {
      adminWorkQueueService.submit({
        requestingMemberId: req.user!.userId,
        category: category as never, // service validates
        message,
      });
      writeFlash(res, req, FLASH_KIND.CONTACT_SUBMITTED);
      res.redirect(303, `/members/${req.params.memberKey}/contact-admin`);
    } catch (err) {
      if (err instanceof ValidationError) {
        const vm = buildViewModel(req, {
          errorMessage: err.message,
          prefilledCategory: category,
          prefilledMessage: message,
        });
        res.status(422).render('members/contact-admin', vm);
        return;
      }
      if (err instanceof RateLimitedError) {
        if (err.retryAfterSeconds) {
          res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        const vm = buildViewModel(req, {
          errorMessage: err.message,
          prefilledCategory: category,
          prefilledMessage: message,
        });
        res.status(429).render('members/contact-admin', vm);
        return;
      }
      handleControllerError(err, res, next, 'contact request controller');
    }
  },
};
