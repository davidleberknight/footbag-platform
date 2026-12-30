import { Request, Response, NextFunction } from 'express';
import { mediaService, canonicalFilterPath } from '../services/mediaService';
import { parseTagList } from '../services/curatorMediaService';
import { handleControllerError } from '../lib/controllerErrors';
import { takeShareFlash } from '../lib/flashCookie';

export const mediaController = {
  hub(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = mediaService.getMediaHubPage(
        { authenticated: req.isMember, memberId: req.user?.userId ?? null, slug: req.user?.slug ?? null },
      );
      res.render('media/index', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (hub)');
    }
  },

  memberGalleries(req: Request, res: Response, next: NextFunction): void {
    try {
      // Every media surface keys its member enhancements off membership, not
      // bare authentication: a registrant still onboarding reads these pages as
      // a signed-out visitor does, and every profile link would 404 for them.
      const rawPage = typeof req.query.page === 'string' ? req.query.page : undefined;
      const vm = mediaService.getMemberGalleriesPage({ authenticated: req.isMember }, rawPage);
      res.render('media/gallery-list', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (member galleries)');
    }
  },

  curatedGalleries(req: Request, res: Response, next: NextFunction): void {
    try {
      const rawPage = typeof req.query.page === 'string' ? req.query.page : undefined;
      const vm = mediaService.getCuratedGalleriesPage(rawPage);
      res.render('media/gallery-list', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (curated galleries)');
    }
  },

  namedGallery(req: Request, res: Response, next: NextFunction): void {
    try {
      const galleryId = req.params.galleryId;
      const vm = mediaService.getNamedGalleryPage(
        galleryId,
        {
          rawTags: collectQueryArg(req.query.tag),
          rawExcludes: collectQueryArg(req.query.exclude),
          curated: typeof req.query.curated === 'string' ? req.query.curated : undefined,
          rawPage: req.query.page,
        },
        { authenticated: req.isMember },
        takeShareFlash(req, res),
      );
      res.render('media/gallery', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (named gallery)');
    }
  },

  namedGalleryItem(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = mediaService.getNamedGalleryItemPage(
        req.params.galleryId,
        req.params.mediaId,
        { authenticated: req.isMember, memberId: req.user?.userId ?? null, slug: req.user?.slug ?? null },
        takeShareFlash(req, res),
      );
      res.render('media/gallery-item', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (named gallery item)');
    }
  },

  mediaItem(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = mediaService.getMediaItemPage(
        {
          mediaId: req.params.mediaId,
          rawContext: collectQueryArg(req.query.context),
          rawTags: collectQueryArg(req.query.tag),
          rawExcludes: collectQueryArg(req.query.exclude),
          rawSort: req.query.sort,
          rawBack: req.query.back,
        },
        { authenticated: req.isMember, memberId: req.user?.userId ?? null, slug: req.user?.slug ?? null },
        takeShareFlash(req, res),
      );
      res.render('media/gallery-item', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (media item)');
    }
  },

  browse(req: Request, res: Response, next: NextFunction): void {
    try {
      // The batch filter form posts an `apply` marker; fold the submitted state
      // into one canonical, shareable URL and redirect (PRG, GET-only, no JS) so
      // the rendered page never carries the form's transient or empty fields.
      if (req.query.apply !== undefined) {
        res.redirect(301, canonicalFilterPath({
          basePath: '/media/browse',
          rawContext: collectQueryArg(req.query.context),
          rawTags: collectQueryArg(req.query.tag),
          rawExcludes: collectQueryArg(req.query.exclude),
        }));
        return;
      }
      const vm = mediaService.getMediaBrowsePage(
        {
          rawTags: collectQueryArg(req.query.tag),
          rawExcludes: collectQueryArg(req.query.exclude),
          rawContext: collectQueryArg(req.query.context),
          rawPage: req.query.page,
        },
        { authenticated: req.isMember },
      );
      res.render('media/browse', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (browse)');
    }
  },

  freestyleMedia(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = mediaService.getFreestyleMediaSection();
      res.render('freestyle/media', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'media controller (freestyle media)');
    }
  },

  // The former tutorials index folded into the Freestyle Media section; keep the
  // old path working by sending it to the consolidated page.
  freestyleTutorials(_req: Request, res: Response): void {
    res.redirect(301, '/freestyle/media');
  },
};

// Express+qs surfaces a repeated `?tag=a&tag=b` as a string[]; a single
// `?tag=` as one string, the filter field as typed, which the one typed-hashtag
// rule splits at each '#' (`?tag=%23a+%23b` is two hashtags, `?tag=a+b` one).
// Anything else (objects, missing) → empty array.
function collectQueryArg(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.flatMap(parseTagList);
  }
  return parseTagList(raw);
}
