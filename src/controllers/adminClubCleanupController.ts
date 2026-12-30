import { Request, Response, NextFunction } from 'express';
import { clubCleanupService } from '../services/clubCleanupService';
import { adminClubService, SETTLED_FIRST_MESSAGE, type CombineForm } from '../services/adminClubService';
import { IndistinctClubError } from '../services/clubDuplicates';
import { ConflictError, NotFoundError, ValidationError } from '../services/serviceErrors';
import { redirectWithOutcome } from '../lib/actionOutcome';
import { FLASH_KIND, writeFlash, readFlash, clearFlash } from '../lib/flashCookie';
import { outcomeNotice, outcomePayload, type OutcomeNoticeView } from '../lib/outcomeNotice';
import { handleControllerError, renderNotFound } from '../lib/controllerErrors';
import { z } from 'zod';
import { parseFormBody, formText, formOptionalText } from '../lib/parseFormBody';

const resolveForm = z.object({
  action: formText('Action'),
  predicate: formOptionalText('Rule'),
  reasonText: formText('Reason'),
});

const promoteForm = z.object({
  reasonText: formText('Reason'),
  region: formText('Region'),
  distinctiveName: formOptionalText('Club name'),
});

const combineForm = z.object({
  // The page always sends both, in hidden fields.
  first: formText('First club').refine((v) => v !== '', 'Choose two different clubs.'),
  second: formText('Second club').refine((v) => v !== '', 'Choose two different clubs.'),
  keep: formText('Club to keep'),
  reason: formText('Reason'),
});

const duplicateForm = z.object({
  pair: formText('Pair'),
  action: formText('Action'),
  reasonText: formText('Reason'),
});

const queryText = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A refused combine comes back on its own page, holding what was chosen. */
function renderCombineRefusal(res: Response, form: CombineForm, err: ValidationError | ConflictError): void {
  res.status(422).render('admin/clubs/combine', adminClubService.getCombinePage(
    { first: form.first, second: form.second, query: '' },
    { keep: form.keep, reason: form.reason, errorMessage: err.message },
  ));
}

const claimForm = z.object({
  itemType: formText('Item type'),
  itemId: formText('Item'),
});

const delistForm = z.object({
  reasonText: formText('Reason'),
});

const bulkForm = z.object({
  group: formText('Group'),
  action: formText('Action'),
  reasonText: formText('Shared reason'),
  // The filter of the page the button was on, which decides what it acts on.
  category: formOptionalText('Category'),
  region: formOptionalText('Region or country'),
});

// A refused action comes back on the whole queue, as a successful one does,
// saying what did not happen and why. The queue's forms are single rows of
// buttons with nothing typed worth keeping.
function renderQueueRefusal(res: Response, message: string): void {
  res.status(422).render('admin/club-cleanup', clubCleanupService.getCleanupQueuePage({
    actionNotice: { text: message, tone: 'no' },
  }));
}

function readOrRefuse<S extends z.ZodType>(schema: S, req: Request, res: Response): z.output<S> | null {
  const parsed = parseFormBody(schema, req.body);
  if (parsed.ok) return parsed.data;
  renderQueueRefusal(res, parsed.message);
  return null;
}

// A blank or whitespace-only reason is no reason.
function reasonOrNull(text: string): string | null {
  return text.trim() || null;
}

// An action that changed nothing has to say so. A resolve whose guarded write
// matched no row means another admin acted first, and redirecting the same way
// as a successful one tells the admin their decision landed when it did not.
//
// The club-action flash is shared with the member-facing club surfaces, which
// write their outcome tone into the payload. Decoding here is what keeps the
// encoding off the page: read raw, it printed its own one-character prefix.
function takeActionNotice(req: Request, res: Response): OutcomeNoticeView | null {
  const flash = readFlash(req);
  if (flash?.kind !== FLASH_KIND.CLUB_ACTION) return null;
  clearFlash(res, req);
  return outcomeNotice(flash.payload);
}

export const adminClubCleanupController = {
  index(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = clubCleanupService.getCleanupQueuePage({
        category: typeof req.query.category === 'string' ? req.query.category : undefined,
        region: typeof req.query.region === 'string' ? req.query.region : undefined,
        sort: typeof req.query.sort === 'string' ? req.query.sort : undefined,
        actionNotice: takeActionNotice(req, res),
      });
      res.render('admin/club-cleanup', vm);
    } catch (err) {
      next(err);
    }
  },

  resolve(req: Request, res: Response, next: NextFunction): void {
    const clubId = req.params.clubId;
    const form = readOrRefuse(resolveForm, req, res);
    if (!form) return;
    const action = form.action;
    const predicate = form.predicate ?? 'crowdsource_viability';
    const reasonText = reasonOrNull(form.reasonText);

    // The service owns the valid action and predicate sets and throws
    // ValidationError for an unknown one, which comes back on the queue page at
    // 422, so the controller does not duplicate either list. A club id
    // that names nothing is a NotFoundError and renders 404.
    try {
      clubCleanupService.resolveClub(
        req.user!.userId, clubId, predicate,
        action as 'demote_inactive' | 'archive' | 'dismiss' | 'park',
        reasonText,
      );
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      if (err instanceof ValidationError) {
        renderQueueRefusal(res, err.message);
        return;
      }
      next(err);
    }
  },

  contactMembers(req: Request, res: Response, next: NextFunction): void {
    const clubId = req.params.clubId;
    try {
      const { ending, text } = clubCleanupService.contactMembersToVolunteer(req.user!.userId, clubId);
      redirectWithOutcome(req, res, { flash: FLASH_KIND.CLUB_ACTION, to: '/admin/club-cleanup', ending, text });
    } catch (err) {
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      next(err);
    }
  },

  contactCoLeaders(req: Request, res: Response, next: NextFunction): void {
    const clubId = req.params.clubId;
    try {
      const { ending, text } = clubCleanupService.contactCoLeadersToConfirm(req.user!.userId, clubId);
      redirectWithOutcome(req, res, { flash: FLASH_KIND.CLUB_ACTION, to: '/admin/club-cleanup', ending, text });
    } catch (err) {
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      next(err);
    }
  },

  async promote(req: Request, res: Response, next: NextFunction): Promise<void> {
    const candidateId = req.params.candidateId;
    const form = readOrRefuse(promoteForm, req, res);
    if (!form) return;
    const reasonText = reasonOrNull(form.reasonText);
    const region = form.region.trim() || null;

    try {
      await clubCleanupService.promoteCandidate(
        req.user!.userId, candidateId, reasonText, region, form.distinctiveName ?? null,
      );
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      if (err instanceof IndistinctClubError) {
        res.status(422).render('admin/clubs/promotion-name', adminClubService.getPromotionNamePage(
          candidateId, err,
          { name: form.distinctiveName ?? '', region: form.region, reason: form.reasonText },
        ));
        return;
      }
      if (err instanceof ValidationError) {
        renderQueueRefusal(res, err.message);
        return;
      }
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      next(err);
    }
  },

  combinePage(req: Request, res: Response, next: NextFunction): void {
    // A reload after a refused form asks for the bare address, which names no club.
    if (!queryText(req.query.first)) { res.redirect(303, '/admin/club-cleanup'); return; }
    try {
      res.render('admin/clubs/combine', adminClubService.getCombinePage({
        first: queryText(req.query.first), second: queryText(req.query.second), query: queryText(req.query.q),
      }));
    } catch (err) {
      handleControllerError(err, res, next, 'admin club combine');
    }
  },

  previewCombine(req: Request, res: Response, next: NextFunction): void {
    const form = readOrRefuse(combineForm, req, res);
    if (!form) return;
    try {
      const page = adminClubService.previewCombine(req.user!.userId, form);
      if (!page) {
        redirectWithOutcome(req, res, {
          flash: FLASH_KIND.CLUB_ACTION, to: '/admin/club-cleanup', ending: 'already_held', text: SETTLED_FIRST_MESSAGE,
        });
        return;
      }
      res.render('admin/clubs/confirm', page);
    } catch (err) {
      if (err instanceof ValidationError || err instanceof ConflictError) { renderCombineRefusal(res, form, err); return; }
      handleControllerError(err, res, next, 'admin club combine');
    }
  },

  confirmCombine(req: Request, res: Response, next: NextFunction): void {
    const form = readOrRefuse(combineForm, req, res);
    if (!form) return;
    try {
      const outcome = adminClubService.applyCombine(req.user!.userId, form);
      redirectWithOutcome(req, res, { flash: FLASH_KIND.CLUB_ACTION, to: '/admin/club-cleanup', ...outcome });
    } catch (err) {
      if (err instanceof ValidationError || err instanceof ConflictError) { renderCombineRefusal(res, form, err); return; }
      handleControllerError(err, res, next, 'admin club combine');
    }
  },

  resolveDuplicate(req: Request, res: Response, next: NextFunction): void {
    const form = readOrRefuse(duplicateForm, req, res);
    if (!form) return;
    try {
      const { status } = clubCleanupService.resolveDuplicatePair(
        req.user!.userId, form.pair, form.action, reasonOrNull(form.reasonText),
      );
      if (status === 'noop') {
        writeFlash(res, req, FLASH_KIND.CLUB_ACTION, outcomePayload('info', SETTLED_FIRST_MESSAGE));
      }
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      if (err instanceof ValidationError) {
        renderQueueRefusal(res, err.message);
        return;
      }
      next(err);
    }
  },

  claim(req: Request, res: Response, next: NextFunction): void {
    const form = readOrRefuse(claimForm, req, res);
    if (!form) return;
    const { itemType, itemId } = form;

    try {
      clubCleanupService.claimItem(
        req.user!.userId,
        itemType as 'club' | 'candidate',
        itemId,
      );
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      if (err instanceof ValidationError) {
        renderQueueRefusal(res, err.message);
        return;
      }
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      next(err);
    }
  },

  resolveCandidate(req: Request, res: Response, next: NextFunction): void {
    const candidateId = req.params.candidateId;
    const form = readOrRefuse(resolveForm, req, res);
    if (!form) return;
    const action = form.action;
    const predicate = form.predicate || undefined;
    const reasonText = reasonOrNull(form.reasonText);

    // The service owns the valid-action set and throws ValidationError for an
    // unknown action, which comes back on the queue page at 422, so the
    // controller does not duplicate the action list.
    try {
      const result = clubCleanupService.resolveCandidate(
        req.user!.userId, candidateId,
        action as 'park' | 'dismiss' | 'demote' | 'archive' | 'confirm_junk' | 'promote_dormant',
        reasonText,
        predicate,
      );
      if (result.status === 'noop') {
        writeFlash(
          res, req, FLASH_KIND.CLUB_ACTION,
          outcomePayload('info', SETTLED_FIRST_MESSAGE),
        );
      }
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      if (err instanceof ValidationError) {
        renderQueueRefusal(res, err.message);
        return;
      }
      if (err instanceof NotFoundError) {
        renderNotFound(res);
        return;
      }
      next(err);
    }
  },

  delistResidue(req: Request, res: Response, next: NextFunction): void {
    const clubId = req.params.clubId;
    const form = readOrRefuse(delistForm, req, res);
    if (!form) return;
    const reasonText = reasonOrNull(form.reasonText);

    try {
      clubCleanupService.delistUnconfirmedResidue(req.user!.userId, clubId, reasonText);
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      if (err instanceof ValidationError) {
        renderQueueRefusal(res, err.message);
        return;
      }
      next(err);
    }
  },

  bulkResolve(req: Request, res: Response, next: NextFunction): void {
    const form = readOrRefuse(bulkForm, req, res);
    if (!form) return;
    const { group, action } = form;
    const reasonText = reasonOrNull(form.reasonText);

    // The service owns the valid group and action sets and throws
    // ValidationError for unknown values, which comes back on the queue page.
    try {
      clubCleanupService.bulkParkGroup(req.user!.userId, group, action, reasonText, {
        category: form.category, region: form.region,
      });
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      if (err instanceof ValidationError) {
        renderQueueRefusal(res, err.message);
        return;
      }
      next(err);
    }
  },

  // A press that finds nothing left to demote says so, rather than reporting a
  // change another admin (or an earlier press) already made.
  applyRules(req: Request, res: Response, next: NextFunction): void {
    try {
      const { demotedCount } = clubCleanupService.applyRuleDemotions(req.user!.userId);
      const payload = demotedCount > 0
        ? outcomePayload('ok', `The rules made ${demotedCount} ${demotedCount === 1 ? 'club' : 'clubs'} inactive.`)
        : outcomePayload('info', 'Nothing changed: no club still meets the rules for being made inactive. Another administrator may have applied them first.');
      writeFlash(res, req, FLASH_KIND.CLUB_ACTION, payload);
      res.redirect(303, '/admin/club-cleanup');
    } catch (err) {
      next(err);
    }
  },
};
