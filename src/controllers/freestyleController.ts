import { Request, Response, NextFunction } from 'express';
import { freestyleService, NO_ADD_TIER } from '../services/freestyleService';
import { NotFoundError } from '../services/serviceErrors';
import { handleControllerError, renderNotFound } from '../lib/controllerErrors';

/**
 * Thin controller for public freestyle routes.
 * Business logic and page shaping live in freestyleService.
 */

// The set and family detail service methods return null (not throw) on an
// unknown or non-first-class slug, so their controllers call renderNotFound
// directly; this matches the NotFoundError mapping in handleControllerError
// that the throwing detail routes rely on.

export const freestyleController = {
  /** GET /freestyle */
  landing(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getLandingPage();
      res.render('freestyle/landing', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/records */
  records(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getRecordsPage({ isMember: req.isMember });
      res.render('freestyle/records', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/search — server-rendered trick search results (works without JS). */
  search(req: Request, res: Response, next: NextFunction): void {
    try {
      const q = typeof req.query['q'] === 'string' ? req.query['q'] : '';
      const vm = freestyleService.getFreestyleTrickSearchPage(q);
      res.render('freestyle/search', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/search/suggest?q= — JSON typeahead: family pages first, then tricks. */
  searchSuggest(req: Request, res: Response, next: NextFunction): void {
    try {
      const q = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';
      if (q.length === 0 || q.length > 100) {
        res.json([]);
        return;
      }
      res.json(freestyleService.getSearchSuggestions(q, 10));
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/tricks/:slug */
  trick(req: Request, res: Response, next: NextFunction): void {
    try {
      const slug = req.params['slug'] ?? '';
      const redirectTo = freestyleService.trickRouteRedirectTarget(slug);
      if (redirectTo) {
        res.redirect(301, redirectTo);
        return;
      }
      // The parser diagnostic on this page is curator material; an ordinary
      // reader gets the settled editorial page without it.
      const vm = freestyleService.getTrickDetailPage(slug, {
        isMaintainer: req.user?.role === 'admin',
        isMember: req.isMember,
      });
      res.render('freestyle/trick-shell', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/competition */
  competition(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getFreestyleCompetitionPage({ isMember: req.isMember });
      res.render('freestyle/competition', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/partnerships */
  partnerships(req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getFreestylePartnershipsPage({ isMember: req.isMember });
      res.render('freestyle/partnerships', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/history */
  history(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getFreestyleHistoryPage();
      res.render('freestyle/history', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/add-analysis */
  addAnalysis(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getAddAnalysisPage();
      res.render('freestyle/add-analysis', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/combo-analysis */
  comboAnalysis(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getComboAnalysisPage();
      res.render('freestyle/combo-analysis', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /**
   * GET /freestyle/tricks
   *
   * Renders the dictionary landing surface when no ?view= and no ?family=
   * parameter is supplied. Otherwise renders the browse-view chain
   * (?view=add, ?view=family, ?view=set, ?view=modifier), where ?family=,
   * ?set= and ?modifier= name the one group a view shows. ?view=add&add=none is
   * the address of the last ADD level, which has no number; any other ?add= is
   * ignored. ?view=emerging redirects permanently to /freestyle/emerging-vocabulary, and any other value
   * renders the default ADD view.
   */
  tricksIndex(req: Request, res: Response, next: NextFunction): void {
    try {
      const family   = typeof req.query['family']   === 'string' ? req.query['family']   : undefined;
      const view     = typeof req.query['view']     === 'string' ? req.query['view']     : undefined;
      const set      = typeof req.query['set']      === 'string' ? req.query['set']      : undefined;
      const modifier = typeof req.query['modifier'] === 'string' ? req.query['modifier'] : undefined;
      const redirectTo = freestyleService.tricksIndexRedirectTarget(view);
      if (redirectTo) {
        res.redirect(301, redirectTo);
        return;
      }
      const addTier = view === 'add' && !family && req.query['add'] === NO_ADD_TIER ? NO_ADD_TIER : undefined;
      const vm = freestyleService.getFreestyleTricksIndexPage(family, view, addTier, set, modifier);
      res.render('freestyle/tricks', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /**
   * GET /freestyle/tricks/:add (all-digits segment) — the canonical URL for
   * one ADD tier of the dictionary. A number with no documented tier falls
   * through to the trick route, because a trick's alias can be all digits; one
   * that is no alias either renders 404.
   */
  tricksByAdd(req: Request, res: Response, next: NextFunction): void {
    try {
      const addTier = Number.parseInt(req.params['add'] ?? '', 10);
      const vm = freestyleService.getFreestyleTricksIndexPage(undefined, 'add', addTier);
      res.render('freestyle/tricks', vm);
    } catch (err) {
      if (err instanceof NotFoundError) {
        next('route');
        return;
      }
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/by-the-numbers */
  byTheNumbers(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getByTheNumbersPage();
      res.render('freestyle/by-the-numbers', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/about: a retired page. Freestyle Competition is the one
   *  home for the competition formats, so the old address lands on its
   *  formats section. */
  aboutMoved(_req: Request, res: Response): void {
    res.redirect(301, '/freestyle/competition#competition-formats');
  },

  /** GET /freestyle/start */
  start(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getStartPage();
      res.render('freestyle/start', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/notation-article */
  notationArticle(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getJobsNotationArticlePage();
      res.render('freestyle/jobs-notation-article', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /**
   * GET /freestyle/sets — Set Encyclopedia, the one set page: the set list,
   * how sets are built, the uptime ladders, Holden's compilation and sources.
   */
  setsEncyclopedia(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getSetsEncyclopediaPage();
      res.render('freestyle/sets-encyclopedia', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /**
   * GET /freestyle/sets/:slug — Set detail page. Anti-enumeration:
   * unknown slug → 404.
   */
  setDetail(req: Request, res: Response, next: NextFunction): void {
    try {
      const rawSlug = typeof req.params['slug'] === 'string' ? req.params['slug'] : '';
      const redirectTo = freestyleService.setRouteRedirectTarget(rawSlug);
      if (redirectTo) {
        res.redirect(301, redirectTo);
        return;
      }
      const vm = freestyleService.getCanonicalSetDetailPage(rawSlug);
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.render('freestyle/set-detail', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /**
   * GET /freestyle/families/:slug — Family detail page. Anti-enumeration:
   * only curated first-class Family Parents render; minor lineages and
   * unknown slugs → 404.
   */
  familyDetail(req: Request, res: Response, next: NextFunction): void {
    try {
      const rawSlug = typeof req.params['slug'] === 'string' ? req.params['slug'] : '';
      const vm = freestyleService.getFamilyDetailPage(rawSlug);
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.render('freestyle/family-detail', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/glossary — the A–Z term list. */
  glossary(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getGlossaryPage();
      res.render('freestyle/glossary', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/concepts — the chapter-based Freestyle Concepts reference. */
  concepts(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getConceptsPage();
      res.render('freestyle/concepts', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/operators — standalone modifier vocabulary reference. */
  operators(_req: Request, res: Response, next: NextFunction): void {
    try {
      const vm = freestyleService.getOperatorsPage();
      res.render('freestyle/operators', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/emerging-vocabulary — open investigations and the Name Archive;
   *  ?q= searches the archive by name or source, ?outcome= narrows it. */
  observational(req: Request, res: Response, next: NextFunction): void {
    try {
      const query   = typeof req.query['q']       === 'string' ? req.query['q']       : undefined;
      const outcome = typeof req.query['outcome'] === 'string' ? req.query['outcome'] : undefined;
      const vm = freestyleService.getObservationalLayerPage({ query, outcome });
      res.render('freestyle/observational', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

  /** GET /freestyle/observational — the page's old address; a search of its
   *  archive keeps its query. */
  observationalMoved(req: Request, res: Response): void {
    const query = req.originalUrl.split('?')[1];
    res.redirect(301, `/freestyle/emerging-vocabulary${query ? `?${query}` : ''}`);
  },

  /** GET /freestyle/modifier/:slug — teaching page when authored, else a
   *  data-driven stub; unknown modifiers 404. */
  modifierFamily(req: Request, res: Response, next: NextFunction): void {
    try {
      const rawSlug = req.params['slug'] ?? '';
      const redirectTo = freestyleService.modifierRouteRedirectTarget(rawSlug);
      if (redirectTo) {
        res.redirect(301, redirectTo);
        return;
      }
      const detail = freestyleService.getModifierDetail(rawSlug);
      res.render(
        detail.kind === 'teaching' ? 'freestyle/modifier-family' : 'freestyle/modifier-stub',
        detail.vm,
      );
    } catch (err) {
      handleControllerError(err, res, next, 'freestyle controller');
    }
  },

};
