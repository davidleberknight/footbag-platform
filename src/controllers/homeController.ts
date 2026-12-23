import { Request, Response, NextFunction } from 'express';
import { homeService } from '../services/homeService';
import { handleControllerError } from '../lib/controllerErrors';
import { archiveLinkService } from '../services/archiveLinkService';
import { legacyRedirectTarget } from '../lib/legacyRedirects';
import { FORUM_URL } from '../lib/forumUrl';


export const homeController = {
  home(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = homeService.getPublicHomePage(new Date().toISOString());
      res.render('public/home', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'home controller');
    }
  },

  // Login-gated hop into the archive, used where the archive edge cannot
  // share the platform session cookie, so the platform's own login gate
  // stands in for the edge gate. `?to=` names a specific archive page by the
  // key the archive link service emitted; the service honours only such a key
  // and sends anything else to the landing page, so the hop never leaves the
  // archive host. A deployment without an archive has no target: fall through
  // to the standard 404.
  archiveRedirect(req: Request, res: Response, next: NextFunction): void {
    try {
      const key = typeof req.query.to === 'string' ? req.query.to : undefined;
      const target = archiveLinkService.redirectTargetFor(key, { isMember: req.isMember });
      if (!target) {
        next();
        return;
      }
      res.redirect(303, target);
    } catch (err) {
      handleControllerError(err, res, next, 'archive redirect');
    }
  },

  // An old footbag.org address that outside pages still cite answers a
  // permanent redirect to the page carrying the same content. The target comes
  // from the fixed list, never from request input; an address the list does not
  // hold falls through to the standard 404.
  legacyRedirect(req: Request, res: Response, next: NextFunction): void {
    const target = legacyRedirectTarget(req.path);
    if (!target) {
      next();
      return;
    }
    res.redirect(301, target);
  },

  // The community forum is hosted off-site; /forum is the stable short link
  // to it. The target is a fixed constant, never derived from request input.
  forumRedirect(_req: Request, res: Response): void {
    res.redirect(303, FORUM_URL);
  },
};
