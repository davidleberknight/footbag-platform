import express from 'express';
import path from 'path';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { engine } from 'express-handlebars';
import { logger } from './config/logger';
import { config } from './config/env';
import { authMiddleware } from './middleware/auth';
import { requireOriginPin } from './middleware/requireOriginPin';
import { memberActionBanner } from './middleware/memberActionBanner';
import { adminAlarmBanner } from './middleware/adminAlarmBanner';
import { FLASH_KIND, readFlash, clearFlash } from './lib/flashCookie';
import { healthRouter }   from './routes/healthRoutes';
import { seoRouter }      from './routes/seoRoutes';
import { ipcRouter }      from './routes/ipcRoutes';
import { adminRouter }    from './routes/adminRoutes';
import { publicRouter }   from './routes/publicRoutes';
import { JSON_BODY_PATHS } from './lib/jsonBodyRoutes';
// Permanent test scaffolding: the persona harness dev router. Mounted only in
// development and staging (see the mount block below); never mounted in
// production. Production images strip dist/testkit and stub this module to
// export null, so the import is safe everywhere.
import { devRouter }      from './testkit/devRoutes';
// ---- Legacy-governance-review only: DELETE BEFORE GO-LIVE ----
// Throwaway legacy-governance review router. Mounted only in development and
// staging (see the mount block below); never mounted in production.
// Production images strip dist/internal-governance and stub this module to
// export null, so the import is safe everywhere.
import { internalGovernanceRouter } from './routes/internalGovernanceRoutes';
import { redactTokenPaths } from './lib/redactTokenPaths';
import { renderForbidden, renderNotFound, renderServiceUnavailable } from './lib/controllerErrors';
import { assetUrl, renderStylesheet } from './lib/assetVersion';
import { countryFlag } from './services/countryUtils';
import { externalLinkHelper } from './web/helpers/externalLink';
import { siteHrefHelper } from './web/helpers/siteHref';
import { formatDate, formatDateRange } from './lib/handlebarsHelpers';
import { ForbiddenError, RateLimitedError, ServiceUnavailableError } from './services/serviceErrors';
import { onRateLimitRefusal } from './services/rateLimitService';

// Every rate-limit refusal in the serving process writes one warning naming its
// action, which the refusal-volume metric filter counts. Registered here rather
// than in the limiter so that importing the limiter loads no configuration.
onRateLimitRefusal((action) => logger.warn('rate_limit.refused', { action }));

// The member form for reporting a fault on the site, linked from every footer.
const REPORT_PROBLEM_PATH = '/report-problem';

const NAV_SECTIONS: ReadonlyArray<{ href: string; section: string; label: string }> = [
  { href: '/',          section: 'home',      label: 'Home' },
  { href: '/news',      section: 'news',      label: 'News' },
  { href: '/blog',      section: 'blog',      label: 'Blog' },
  { href: '/events',    section: 'events',    label: 'Events' },
  { href: '/clubs',     section: 'clubs',     label: 'Clubs' },
  { href: '/net',       section: 'net',       label: 'Net' },
  { href: '/freestyle', section: 'freestyle', label: 'Freestyle' },
  { href: '/x-square',  section: 'x-square',  label: 'X-Square' },
  { href: '/golf',      section: 'golf',      label: 'Golf' },
  { href: '/consecutives', section: 'consecutives', label: 'Consecutives' },
  // The open-play page keeps the /sideline address because it places circle
  // kicking within sideline play.
  { href: '/sideline',  section: 'sideline',  label: 'Hack' },
  { href: '/ifpa',      section: 'ifpa',      label: 'IFPA' },
  { href: '/rules',     section: 'rules',     label: 'Rules' },
  { href: '/equipment', section: 'equipment', label: 'Equipment' },
  { href: '/hof',       section: 'hof',       label: 'HoF' },
  { href: '/bap',       section: 'bap',       label: 'BAP' },
  { href: '/media',     section: 'media',     label: 'Media' },
  // /forum redirects off-site and never renders a page here, so it has no
  // branch in the active-section mapping below and is never marked active.
  { href: '/forum',     section: 'forum',     label: 'Forum' },
];

/**
 * The 4xx status the framework attached to an error it raised while reading
 * the request, or null for anything else. Only two shapes qualify: a
 * body-parser error, which marks itself `expose` because it describes the
 * client's request, and the router's URIError for a broken percent-escape.
 * Any other error carrying a 4xx status (a payment or mail provider refusing
 * a call this server made, say) is a server fault and keeps its 500 and alarm.
 */
function clientErrorStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const { status, expose } = err as { status?: unknown; expose?: unknown };
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 499) {
    return null;
  }
  return expose === true || err instanceof URIError ? status : null;
}

/**
 * True when a CSP report's document is a static file opened on its own rather
 * than a page this app rendered: the browser's built-in viewer for that file
 * draws with inline styles the policy refuses, which says nothing about the site.
 */
function isStaticAssetReport(report: unknown): boolean {
  if (typeof report !== 'object' || report === null) return false;
  const uri = (report as Record<string, unknown>)['document-uri'];
  if (typeof uri !== 'string') return false;
  let path: string;
  try {
    path = new URL(uri).pathname;
  } catch {
    return false;
  }
  return /\.(png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|map|woff2?|ttf|otf|mp4|webm|mp3|pdf|txt|json|xml)$/i.test(path);
}

/**
 * Factory that returns a configured Express application without
 * binding to a port. Keeping this as a factory (not a module singleton)
 * lets integration tests call createApp() directly without an HTTP server.
 */
export function createApp(): express.Express {
  const app = express();

  // Parse query strings with Node's own querystring rather than Express's
  // default 'extended' parser, which hands every request to the `qs` library.
  // Nothing here needs what `qs` adds: every query parameter this application
  // reads is a flat scalar (q, page, sort, family, view, division, discipline,
  // category), each guarded on typeof === 'string', and no route, view or link
  // uses the bracket notation its nested parsing exists for. Repeated keys
  // still arrive as an array, which is the only multi-value shape in use.
  //
  // Set here rather than left to the default because 'extended' is not merely
  // unused, it is a liability we would be carrying for nothing. Express calls
  // qs.parse with allowPrototypes: true, which is what makes attacker-supplied
  // keys reach constructor and prototype names at all, and it is the stated
  // precondition of more than one advisory against that library. Request
  // bodies already made this choice: express.urlencoded below sets
  // extended: false for the same reason, and the query path was the one place
  // still taking the wider parser by default.
  app.set('query parser', 'simple');

  // Trust XFF only when the immediate peer is a private/loopback IP. Inside
  // the docker bridge the only inbound path is nginx, which is itself behind
  // CloudFront's X-Origin-Verify shared secret (terraform/.../cloudfront.tf
  // + docker/nginx/nginx.conf.template). Prod default is the named-range
  // string; dev/test defaults to 0.
  app.set('trust proxy', config.trustProxy);

  // Host-header injection is closed at the nginx layer (proxy_set_header Host
  // ${PUBLIC_HOST}, rendered from PUBLIC_BASE_URL). Express therefore always
  // sees the canonical host on req.hostname, regardless of which domain the
  // viewer used (CloudFront default *.cloudfront.net domain, custom CNAME,
  // future aliases). No app-layer middleware needed.

  // Strict Content-Security-Policy: 'self' for scripts and styles, no inline
  // execution, no inline event handlers, no framing. Third-party origins are
  // added only when a template or a script references them, currently
  // i.ytimg.com and i.vimeocdn.com (YouTube/Vimeo thumbnail CDNs used by the
  // curator gallery tiles for external-platform reference videos),
  // www.youtube-nocookie.com (the privacy-friendly YouTube embed iframe loaded
  // after the user clicks a facade), player.vimeo.com (the Vimeo embed iframe,
  // same facade pattern), challenges.cloudflare.com (the Turnstile challenge
  // on the sign-in and account forms: its script, its verification calls and
  // its iframe), and the configured S3 media bucket origin
  // (admin curator video upload PUTs source bytes directly to S3 via a
  // presigned URL, bypassing nginx and CloudFront). data: is allowed in
  // img-src as a future allowance for small inline SVG icons (no current
  // consumer). HSTS preload stays off until the custom domain lands.
  const s3MediaOrigin =
    config.mediaStorageAdapter === 's3' &&
    config.mediaStorageS3Bucket &&
    config.awsRegion
      ? `https://${config.mediaStorageS3Bucket}.s3.${config.awsRegion}.amazonaws.com`
      : null;

  // The legacy archive is its own site on another origin. A visitor sent to
  // log in from the archive gate signs in with a form POST that is answered
  // 303 to /archive, which is answered 303 to the archive, so that origin is
  // a hop of the login form's redirect chain.
  const archiveOrigin = config.archiveUrl ? new URL(config.archiveUrl).origin : null;

  // Third-party player origins the click-to-load video facade builds iframes
  // for. One list feeds both the frame-src directive and the Permissions-Policy
  // delegation below, so a player host can never be allowed to frame while being
  // denied the features its player needs to run.
  const videoFrameOrigins = ['https://www.youtube-nocookie.com', 'https://player.vimeo.com'];

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc:     ["'self'"],
        scriptSrc:      ["'self'", 'https://challenges.cloudflare.com'],
        scriptSrcAttr:  ["'none'"],
        styleSrc:       ["'self'"],
        imgSrc:         ["'self'", 'data:', 'https://i.ytimg.com', 'https://i.vimeocdn.com'],
        fontSrc:        ["'self'"],
        connectSrc:     ["'self'", 'https://challenges.cloudflare.com', ...(s3MediaOrigin ? [s3MediaOrigin] : [])],
        frameSrc:       [...videoFrameOrigins, 'https://challenges.cloudflare.com'],
        objectSrc:      ["'none'"],
        baseUri:        ["'self'"],
        // Checkout is a form POST answered with a 303 onto the payment
        // provider's hosted page, and browsers enforce form-action across the
        // whole redirect chain rather than only the form's own action. Omit
        // that origin and the browser refuses the navigation with no server
        // error at all: the member sees the form reload unchanged, and the
        // stub adapter cannot reveal it because its redirect is same-origin.
        // A login from the archive gate ends on the archive origin the same way.
        formAction:     ["'self'", 'https://checkout.stripe.com', ...(archiveOrigin ? [archiveOrigin] : [])],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: [],
        // Browser POSTs CSP violation reports to this path so the
        // /csp-report handler (below, before route mounting) can log them.
        // Catches regressions of the inline-attr ban (DD §3.3) and
        // missing-origin gaps at runtime without any operator
        // visibility loss.
        reportUri: ['/csp-report'],
      },
    },
    hsts: { maxAge: 15552000, includeSubDomains: true, preload: false },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  }));

  // The password-reset page carries its single-use token in its own address and
  // loads the captcha script from another origin. `strict-origin` sends only the
  // bare site origin as the referrer, to other sites and to this one, so the
  // token never travels in a Referer header, which is what the OWASP Forgot
  // Password guidance asks of its `no-referrer`. `no-referrer` itself would make
  // the browser send `Origin: null` on the page's form post, which the
  // origin-pinned cross-site-request check refuses.
  app.use('/password/reset', (_req, res, next) => {
    res.setHeader('Referrer-Policy', 'strict-origin');
    next();
  });

  // Permissions-Policy. Helmet ships no option for it, so it is set alongside
  // the rest of the header set rather than in another layer.
  //
  // Two groups. The features the site never uses are denied outright to every
  // origin including its own, so a future dependency cannot quietly reach for a
  // camera or a wallet. Checkout is a redirect to the provider's hosted page
  // rather than an in-page payment request, so `payment` belongs in this group.
  //
  // The features the embedded players genuinely need are delegated to the player
  // origins and to this document. A nested context can only receive what its
  // parent holds, so denying these outright would silently break the video
  // facade's iframes, which request autoplay, encrypted media, picture-in-picture,
  // fullscreen and the motion sensors that 360-degree playback uses.
  const deniedFeatures = [
    'camera', 'microphone', 'geolocation', 'payment', 'usb', 'serial',
    'bluetooth', 'midi', 'display-capture', 'magnetometer',
  ];
  const playerFeatures = [
    'autoplay', 'encrypted-media', 'picture-in-picture', 'fullscreen',
    'accelerometer', 'gyroscope',
  ];
  const playerAllowList = ['self', ...videoFrameOrigins.map(o => `"${o}"`)].join(' ');
  const permissionsPolicy = [
    ...deniedFeatures.map(f => `${f}=()`),
    ...playerFeatures.map(f => `${f}=(${playerAllowList})`),
  ].join(', ');

  // Cross-Origin-Embedder-Policy is deliberately not set. Requiring cross-origin
  // resources to opt in would refuse the video player frames, the captcha frame
  // and the player thumbnail images that the content-security-policy above
  // permits, and the isolation it buys is only useful to pages using the
  // high-resolution timing and shared-memory APIs, which this site does not.
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', permissionsPolicy);
    next();
  });

  // Keep everything that is not the canonical public site out of search
  // indexes. Staging and development must never have their content indexed even
  // if a URL leaks, and any other hostname the production build answers on stays
  // out too, so search results never point at a name the site does not speak
  // for. The canonical site omits the header so public pages are
  // indexable; private production pages are handled per-response
  // (authenticated) and per-page (thin auth pages) below and in the layout.
  if (!config.searchIndexable) {
    app.use((_req, res, next) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      next();
    });
  }

  // The stylesheet pulls in fonts via `url(...)`, which cannot call the `asset`
  // helper, so it is served from a copy whose font URLs are rewritten once to
  // carry the same `?v=<hash>` token. Registered ahead of express.static so the
  // rewritten copy wins; a versioned request is immutable like any other asset.
  app.get('/css/style.css', (req, res) => {
    const { css } = renderStylesheet();
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    if (new URLSearchParams(req.url.split('?')[1] ?? '').has('v')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
    res.send(css);
  });

  // Served from src/public/ so .hbs templates can reference /css/style.css etc.
  // process.cwd() resolves correctly from both tsx (dev) and dist/ (prod).
  // A request carrying a `?v=<hash>` version token (emitted by the `asset` helper,
  // or by the rewritten stylesheet for its fonts) is immutable: the hash changes
  // when the bytes change, so the URL is safe to cache forever. A direct
  // unversioned fetch keeps express defaults.
  app.use(express.static(path.join(process.cwd(), 'src', 'public'), {
    setHeaders(res) {
      const query = res.req?.url?.split('?')[1] ?? '';
      if (query && new URLSearchParams(query).has('v')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));

  // ── Media storage (member photos, system-account video bytes and posters) ─
  // Local-adapter mode only: these mounts are the dev stand-in for the S3
  // bucket. In S3-adapter mode (staging/prod) media is served by CloudFront
  // from S3, the local dirs do not exist in the container, and registering
  // these mounts would risk serving filesystem bytes if the host were ever
  // misconfigured to local, so they are gated on the adapter mode.
  //
  // Two lanes mirror the single prod bucket: `config.mediaDir` (runtime
  // member/curator uploads) and the read-only `config.curatedMediaDir`
  // (curated media built separately so the two never mix on disk). Keys are
  // disjoint, so a curated key falls through the uploads mount to the curated
  // mount. Both mount at `/media-store/*` to mirror the CloudFront cache
  // behavior; the prefix is dedicated to binary storage so it does not collide
  // with the user-facing `/media` app section (`/media`, `/media/:galleryId`,
  // `/media/browse`). The URL prefix is identical in dev and prod so
  // `mediaStorageAdapter.constructURL()` returns one shape.
  // Cache header matches the production S3 PUT contract
  // (Cache-Control: public, max-age=31536000, immutable). URL-versioning via
  // `?v={media_id}` makes `immutable` semantically correct: each emitted URL is
  // unique to its upload; replacement uploads emit a fresh `?v=` and become a
  // distinct cache entry. index: false + redirect: false avoid express.static
  // auto-redirects on the bare `/media-store` path.
  if (config.mediaStorageAdapter === 'local') {
    app.use(
      '/media-store',
      express.static(config.mediaDir, {
        maxAge: '1y',
        immutable: true,
        index: false,
        redirect: false,
      }),
    );
    app.use(
      '/media-store',
      express.static(config.curatedMediaDir, {
        maxAge: '1y',
        immutable: true,
        index: false,
        redirect: false,
      }),
    );
  }

  // ── View engine ──────────────────────────────────────────────────────────
  app.engine(
    'hbs',
    engine({
      extname: '.hbs',
      defaultLayout: 'main',
      layoutsDir:   path.join(process.cwd(), 'src', 'views', 'layouts'),
      partialsDir:  path.join(process.cwd(), 'src', 'views', 'partials'),
      helpers: {
        countryFlag: (country: string) => countryFlag(country),
        eq:  (a: unknown, b: unknown) => a === b,
        gt:  (a: unknown, b: unknown) => (a as number) > (b as number),
        add: (a: unknown, b: unknown) => (a as number) + (b as number),
        not: (a: unknown) => !a,
        or:  (a: unknown, b: unknown) => Boolean(a) || Boolean(b),
        formatDate: (iso: string) => formatDate(iso),
        formatDateRange: (value: string) => formatDateRange(value),
        formatLocation: (city: unknown, region: unknown, country: unknown) => {
          const c = typeof city === 'string' ? city.trim() : '';
          const r = typeof region === 'string' ? region.trim() : '';
          const co = typeof country === 'string' ? country.trim() : '';
          if (!c && (!co || co.toLowerCase() === 'unknown')) return 'Location under investigation';
          const parts = [c, r, co].filter(Boolean);
          return parts.join(', ');
        },
        yearFromDate: (iso: string) => String(iso).split('-')[0],
        // Versioned static-asset URL: `{{{asset 'css/style.css'}}}` ->
        // `/css/style.css?v=<content-hash>`, so a deploy self-cache-busts.
        asset: (relPath: unknown) => assetUrl(typeof relPath === 'string' ? relPath : ''),
        externalLink: externalLinkHelper,
        siteHref: siteHrefHelper,
        // Splits curator-authored prose on blank lines into paragraph
        // strings. Used by the trick detail page's ontology partials so
        // multi-paragraph entries render as separate <p> blocks.
        splitParagraphs: (text: unknown) => {
          if (typeof text !== 'string') return [];
          return text.split(/\n\n+/).map(p => p.trim()).filter(p => p.length > 0);
        },
      },
    }),
  );
  app.set('view engine', 'hbs');
  app.set('views', path.join(process.cwd(), 'src', 'views'));

  // ── Body parsing ─────────────────────────────────────────────────────────
  // Every form posts urlencoded text. JSON is parsed only on the routes code
  // calls with a JSON body, so no form field can arrive as a number or an
  // object. The Stripe webhook receiver reads the raw body (express.raw() at
  // its own route) to verify the Stripe-Signature HMAC, and the CSP report
  // endpoint below has its own parser. The parser is plain middleware, not a
  // route, so the app serves no route of its own at these paths: each request
  // still reaches its real route and that route's guard.
  const jsonParser = express.json();
  app.use((req, res, next) => {
    if (req.method === 'POST' && JSON_BODY_PATHS.includes(req.path)) {
      jsonParser(req, res, next);
      return;
    }
    next();
  });
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser(config.sessionSecret));

  // ── CSP violation reports ────────────────────────────────────────────────
  // Browser POSTs here with `Content-Type: application/csp-report` (legacy)
  // or `application/reports+json` (modern Reporting API) when an inline
  // event handler, an inline style, an unauthorized frame origin, or any
  // other CSP directive is violated. Logged at warn level so operators
  // can spot regressions of the frame-src and inline-attribute CSP rules
  // without manual template scanning. Mounted before auth so unauthenticated
  // page renders that violate CSP still get reported.
  //
  // Body is unauthenticated input bounded by the body-parser cap; only the
  // standard `csp-report` key is forwarded to the logger so an attacker
  // cannot inflate log volume by POSTing arbitrarily-structured JSON. The
  // accepted content types are restricted to the two browser CSP-report
  // shapes; `application/json` would otherwise admit any JSON payload.
  app.post(
    '/csp-report',
    express.json({ type: ['application/csp-report', 'application/reports+json'] }),
    (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      // A static file opened directly (an image, a stylesheet) is shown inside
      // the browser's own viewer, whose inline styling the policy blocks. No page
      // of ours caused it and nobody can act on it, so it is not logged at all.
      if (isStaticAssetReport(body['csp-report'])) {
        res.status(204).end();
        return;
      }
      logger.warn('csp violation reported', {
        cspReport: body['csp-report'],
        userAgent: req.get('User-Agent'),
      });
      res.status(204).end();
    },
  );

  // ── CSRF: Origin-header pinning on state-changing requests (DD §3.3) ─────
  // Mounted after /csp-report (so violation beacons reach their handler) and
  // before authMiddleware (so a cross-site POST is rejected at the perimeter
  // before any session work).
  app.use(requireOriginPin);

  // ── Auth (JWT session + per-request passwordVersion check) ──────────────
  app.use(authMiddleware());

  // ── No-store on authenticated responses ──────────────────────────────────
  // Prevents CloudFront (and other shared caches) from storing personalized
  // HTML. Without this, post-upload redirects serve cached HTML carrying
  // stale avatar version tokens, making new uploads appear to not take effect.
  //
  // Current implementation is at the app layer. Target is the AWS managed
  // `CachingDisabled` CloudFront cache policy; this middleware is
  // functionally equivalent until the CloudFront policy is wired up.
  app.use((req, res, next) => {
    if (req.isAuthenticated) {
      res.setHeader('Cache-Control', 'private, no-store');
      // Authenticated pages are personalized and must not be indexed. The header
      // covers private content without naming any path in robots.txt (a Disallow
      // line is public and would advertise the paths it hides).
      res.setHeader('X-Robots-Tag', 'noindex');
    }
    next();
  });

  // ── Active nav section + auth locals ─────────────────────────────────────
  app.use((req, res, next) => {
    res.locals.currentSection = req.path === '/' ? 'home'
      : req.path.startsWith('/events') ? 'events'
      : req.path.startsWith('/news') ? 'news'
      : req.path.startsWith('/blog') ? 'blog'
      : req.path.startsWith('/members') ? 'members'
      : req.path.startsWith('/history') ? 'history'
      : req.path.startsWith('/clubs') ? 'clubs'
      : req.path.startsWith('/media') ? 'media'
      : req.path.startsWith('/hof') ? 'hof'
      : req.path.startsWith('/bap') ? 'bap'
      : req.path.startsWith('/freestyle') ? 'freestyle'
      : req.path.startsWith('/net') ? 'net'
      : req.path.startsWith('/x-square') ? 'x-square'
      : req.path.startsWith('/golf') ? 'golf'
      : req.path.startsWith('/consecutives') ? 'consecutives'
      : req.path.startsWith('/sideline') ? 'sideline'
      : req.path.startsWith('/ifpa') ? 'ifpa'
      : req.path.startsWith('/rules') ? 'rules'
      : req.path.startsWith('/equipment') ? 'equipment'
      : req.path.startsWith('/admin') ? 'admin'
      : '';
    res.locals.navLinks = NAV_SECTIONS.map(item => ({
      ...item,
      isActive: item.section === res.locals.currentSection,
    }));
    // The legacy archive is members-only, so only a member gets its nav item,
    // with the same target as the home page's archive card. It is another
    // origin, so it is never the active section.
    if (req.isMember && config.archiveUrl) {
      res.locals.navLinks.push({
        href: config.archiveLoginRedirect ? '/archive' : config.archiveUrl,
        section: 'archive',
        label: 'Archive',
        isActive: false,
      });
    }
    res.locals.isAuthenticated = req.isAuthenticated;
    // Membership is the authorization level above authentication: false for a
    // pending registrant, whose session exists but who is not yet a member.
    // Templates branch member-only chrome on this, never on isAuthenticated.
    res.locals.isMember = req.isMember;
    res.locals.currentUser = req.user;
    // Default social-preview image for the page head. Depends only on deploy
    // config, so it is set here like currentSection above. The self-referencing
    // canonical URL is set at render time below (it depends on the response
    // status, not just the request).
    const canonicalBase = config.publicBaseUrl.replace(/\/+$/, '');
    res.locals.ogImageUrl = canonicalBase + '/img/ifpa-logo.png';
    // Pre-shaped boolean so templates branch on `isAdmin` rather than the raw
    // `role` field (`{{#if isAdmin}}` over `{{#if (eq role 'admin')}}`).
    res.locals.isAdmin = req.user?.role === 'admin';
    // One central environment decision for non-production-only notices (e.g. the
    // "accounts may be deleted while the site is in development" warning). Keyed
    // on the single source of truth for the deploy environment, so production
    // never shows development or staging copy and template conditions do not
    // scatter their own environment checks.
    res.locals.isNonProduction = config.footbagEnv !== 'production';
    const flash = readFlash(req);
    if (flash?.kind === FLASH_KIND.LOGOUT) {
      res.locals.flashLoggedOut = true;
    }
    if (flash?.kind === FLASH_KIND.LOGIN) {
      res.locals.flashLoggedIn = true;
    }
    // Wrap render so two render-time concerns are handled in one place:
    //  1. Emit a self-referencing canonical (and og:url) only for successful
    //     content responses. Error and not-found renders (status >= 400) must
    //     not canonicalize the requested URL: it would point search engines at
    //     a dead URL and, on anti-enumeration 404s, reflect the unknown
    //     identifier into the page body. The canonical is the path alone, so
    //     tracking, sort and other variants of one page share it, unless the
    //     page's view-model names its own address (`seo.canonicalPath`): a
    //     paged list or a hashtag result keeps the page number and hashtags
    //     that make it a page of its own.
    //  2. Clear the logout flash only when the banner actually renders, not on
    //     redirects: a logout that redirects through an auth-gated page would
    //     otherwise consume the cookie on the 303 before the banner surfaces.
    res.locals.reportProblemHref = REPORT_PROBLEM_PATH;
    const origRender = res.render.bind(res);
    res.render = ((...args: Parameters<typeof origRender>) => {
      // A path carrying a single-use token (an email-verify or password-reset
      // link) gets no canonical: the token would otherwise be written into the
      // page's markup.
      // Inside a router mounted under a prefix (/admin, /dev) req.path drops
      // that prefix, so the full path is the mount point plus the rest.
      const fullPath = req.baseUrl + req.path;
      if (res.statusCode < 400 && redactTokenPaths(fullPath) === fullPath) {
        const options = args[1] as { seo?: { canonicalPath?: unknown } } | undefined;
        const ownPath = options?.seo?.canonicalPath;
        res.locals.canonicalUrl = canonicalBase
          + (typeof ownPath === 'string' && ownPath.startsWith('/') ? ownPath : fullPath);
      }
      // The footer's Report a Problem link carries the page it was clicked on,
      // so the form can prefill it. The path alone, never the query, and under
      // the same conditions as the canonical: an error page must not reflect
      // the requested address and a token path must not write its token out.
      res.locals.reportProblemHref = res.statusCode < 400 && redactTokenPaths(fullPath) === fullPath
        && fullPath !== REPORT_PROBLEM_PATH
        ? `${REPORT_PROBLEM_PATH}?page=${encodeURIComponent(fullPath)}`
        : REPORT_PROBLEM_PATH;
      if (res.locals.flashLoggedOut || res.locals.flashLoggedIn) {
        clearFlash(res, req);
      }
      // In development only, name the view in a response header, so the layout
      // check can confirm each page it measures renders the view it is listed
      // under. Staging and production never reveal their template layout.
      if (config.footbagEnv === 'development' && typeof args[0] === 'string') {
        res.setHeader('X-Footbag-View', args[0]);
      }
      return origRender(...args);
    }) as typeof res.render;
    next();
  });

  // Runs after the auth locals above, because it needs req.isMember and the
  // signed-in member's slug.
  app.use(memberActionBanner);
  // Runs after the auth locals above, because it needs res.locals.isAdmin.
  app.use(adminAlarmBanner);

  app.use((req, _res, next) => {
    logger.debug('incoming request', { method: req.method, url: redactTokenPaths(req.url) });
    next();
  });

  app.use('/health',   healthRouter);
  // Crawler/AI-agent surfaces (/robots.txt, /sitemap.xml, /llms.txt). Public and
  // unauthenticated; mounted ahead of the public router so these paths resolve
  // before any of its routes, and a crawler never meets a member-capability gate.
  app.use(seoRouter);
  app.use('/ipc',      ipcRouter);
  app.use('/admin',    adminRouter);
  // Permanent test scaffolding mount. Registered only when footbagEnv is
  // 'development' or 'staging', so the /dev surface (persona switch + listing)
  // is reachable in dev and staging but never in production. The harness lives
  // in src/testkit/ and is not removed at cutover; production exclusion is by
  // this env-gated mount plus the build-time image strip (which stubs the
  // module to null).
  if ((config.footbagEnv === 'development' || config.footbagEnv === 'staging') && devRouter) {
    app.use('/dev', devRouter);
  }
  // ---- Legacy-governance-review only: DELETE BEFORE GO-LIVE ----
  // Throwaway review screen mount. Same double gate as /dev above: an env
  // check plus the null guard (production images stub the router module to
  // null after stripping dist/internal-governance), so this cannot reach
  // production even if the code ships.
  if ((config.footbagEnv === 'development' || config.footbagEnv === 'staging') && internalGovernanceRouter) {
    app.use('/internal-governance', internalGovernanceRouter);
  }
  app.use('/',         publicRouter);

  app.use((_req, res) => {
    renderNotFound(res);
  });

  // ── ServiceError → HTTP mapping (must precede the catch-all 500) ─────
  // Controllers `next(err)` on errors they don't recognize. Service-layer
  // ForbiddenError (e.g. defense-in-depth tier check in curatorMediaService)
  // maps to a 403 render; everything else falls through to the 500 handler.
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof ForbiddenError) {
      renderForbidden(res);
      return;
    }
    // Throttle hits from in-service rate limiting. Controllers that want a
    // form re-render catch RateLimitedError themselves; everything else gets
    // the canonical 429 with Retry-After here instead of a spurious 500.
    if (err instanceof RateLimitedError) {
      if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
      res.status(429).type('text/plain').send(err.message);
      return;
    }
    // The framework tags a request it cannot parse with the client status it
    // deserves: body-parser answers 400 for a malformed body, 413 for an
    // oversized one and 415 for an unreadable encoding, and the router answers
    // 400 for a broken percent-escape in a path parameter. Each is the
    // client's fault, so return that status here rather than letting it fall
    // through to the catch-all 500, whose error-level line pages the operator
    // and which anyone on the internet could trigger at will.
    const clientStatus = clientErrorStatus(err);
    if (clientStatus !== null) {
      logger.debug('unparseable request', {
        method: req.method,
        url: redactTokenPaths(req.url),
        status: clientStatus,
      });
      if (clientStatus === 413) {
        res.status(413).type('text/plain').send('Request entity too large');
      } else {
        res.status(clientStatus).type('text/plain').send('Bad request');
      }
      return;
    }
    next(err);
  });

  // ── 500 error handler ────────────────────────────────────────────────────
  app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logger.error('unhandled error', {
      method: req.method,
      url: redactTokenPaths(req.url),
      error: err instanceof Error ? err.message : String(err),
    });
    // A dependency outage that reached here unhandled is still an outage: it
    // answers 503 with a retry hint, not a 500.
    renderServiceUnavailable(res, err instanceof ServiceUnavailableError ? 503 : 500);
  });

  return app;
}
