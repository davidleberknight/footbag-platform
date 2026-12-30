import { Request, Response, NextFunction } from 'express';
import { handleControllerError } from '../lib/controllerErrors';
import { blogService } from '../services/blogService';

const YEAR_PARAM = /^\d{4}$/;

export const blogController = {
  /** GET /blog: the current year's posts. */
  index(req: Request, res: Response, next: NextFunction): void {
    try {
      const nowIso = new Date().toISOString();
      const viewer = req.isMember === true
        ? { isMember: true, memberId: req.user?.userId, slug: req.user?.slug }
        : { isMember: false };
      const vm = blogService.getBlogYearPage(blogService.currentBlogYear(nowIso), nowIso, viewer);
      res.render('blog/index', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'blog controller');
    }
  },

  /** GET /blog/year/:year: another year's posts; the current year lives at /blog. */
  year(req: Request, res: Response, next: NextFunction): void {
    try {
      const rawYear = req.params.year;
      // Not a year: an author whose profile name is "year" keeps their posts.
      if (typeof rawYear !== 'string' || !YEAR_PARAM.test(rawYear)) {
        next('route');
        return;
      }
      const nowIso = new Date().toISOString();
      const year = Number(rawYear);
      if (year === blogService.currentBlogYear(nowIso)) {
        // Temporary: next year this address shows this year's own page.
        res.redirect(303, '/blog');
        return;
      }
      res.render('blog/year', blogService.getBlogYearPage(year, nowIso, { isMember: req.isMember }));
    } catch (err) {
      handleControllerError(err, res, next, 'blog controller');
    }
  },

  /** GET /blog/:author/:address: one post's own page. */
  post(req: Request, res: Response, next: NextFunction): void {
    try {
      // Known by id and slug so the post's own author is offered its edit link.
      const viewer = req.isMember === true
        ? { isMember: true, memberId: req.user?.userId, slug: req.user?.slug }
        : { isMember: false };
      const vm = blogService.getBlogPostPage(
        req.params.author, req.params.address, new Date().toISOString(), viewer,
      );
      res.render('blog/post', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'blog controller');
    }
  },
};
