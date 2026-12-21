import { Request, Response, NextFunction } from 'express';
import { auth as authDb } from '../db/db';
import { getJwtSigningAdapter } from '../adapters/jwtSigningAdapter';
import { logger } from '../config/logger';
import { createSessionJwt } from '../services/jwtService';
import { issueSessionCookie } from '../lib/sessionCookie';
import { memberOnboardingService } from '../services/memberOnboardingService';
import { onboardingWizardHref } from '../services/membershipPrompt';
import { isSafePath } from '../lib/safePath';
import { setLogActor } from '../lib/requestContext';

/**
 * The `__Host-` prefix is enforced by the browser rather than by the server: a
 * cookie so named is discarded unless it carries Secure, carries no Domain
 * attribute, and has Path=/. That is the protection host-only scope cannot
 * supply on its own, because cookie scope is evaluated against a request's
 * destination host and not against whoever set the cookie, and because the
 * Cookie request header carries only name and value, so the application cannot
 * tell a cookie it set from one another host planted. Without the prefix, any
 * other footbag.org name, including one still served by another operator, can
 * set a parent-domain cookie of this name that shadows the real session and
 * silently substitutes its own identity for the member's.
 *
 * The name is unconditional, and only this name is ever read. Browsers exempt
 * localhost from the HTTPS requirement for Secure cookies, so the prefixed name
 * works in local development as well, and there is no transport on which a
 * second name would be needed. Deciding the name from the request or the
 * environment would be fail-open: the moment that signal was lost the
 * application would silently accept the shadowing cookie again.
 */
export const SESSION_COOKIE_NAME = '__Host-footbag_session';

export interface SessionUser {
  userId: string;
  slug: string;
  role: string;
  displayName?: string;
}

declare global {
  namespace Express {
    interface Request {
      isAuthenticated: boolean;
      // Membership is an authorization level above authentication: an account
      // is pending from registration until every onboarding task completes,
      // and a prospective member holds a session but no member authorization.
      // True only when the session belongs to a member whose onboarding is
      // complete; auth-enhanced surfaces key member privileges off this, so a
      // prospective member reads public pages as an anonymous visitor.
      isMember: boolean;
      user: SessionUser | null;
    }
  }
}

interface SessionMemberRow {
  id: string;
  slug: string | null;
  display_name: string | null;
  password_version: number;
  is_admin: number;
}

/**
 * Sliding-session refresh window: when a verified token is within this many
 * seconds of expiry, the middleware re-issues a fresh token carrying the
 * configured session lifetime (24 hours by default) on the same response. No refresh tokens exist; a token allowed to expire is not
 * renewed and the next request lands unauthenticated.
 */
export const SESSION_REFRESH_WINDOW_SECONDS = 6 * 60 * 60;

export function authMiddleware() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    req.isAuthenticated = false;
    req.isMember = false;
    req.user = null;

    const cookie = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    // Removing this early return changes no outcome: a request with no cookie
    // that falls through verifies an absent token, gets nothing back, and ends
    // unauthenticated by the next guard or by the catch below. It only spares
    // that work.
    if (!cookie) {
      next();
      return;
    }

    // Only the cookie itself degrades to "not signed in". A cookie that is
    // stale, corrupt, tampered with, or signed by a key we no longer trust is a
    // session problem, and the honest answer to it is the login page, not a
    // Service Unavailable screen.
    let claims: Awaited<ReturnType<ReturnType<typeof getJwtSigningAdapter>['verifyJwt']>>;
    try {
      claims = await getJwtSigningAdapter().verifyJwt(cookie);
    } catch (err) {
      // verifyJwt answers a bad token with null; it throws only when the public
      // key cannot be fetched, which signs every member out. That is an outage
      // an operator must hear about, so it logs at error level (the class only,
      // since the message may carry provider detail) and the request still
      // continues signed out.
      logger.error('session verification key unavailable', {
        error_class: err instanceof Error ? err.name : typeof err,
      });
      next();
      return;
    }
    if (!claims) {
      next();
      return;
    }

    // Past this point the cookie is known good, so a failure means we cannot
    // tell whether this member is still allowed in, not that they are not. The
    // lookups below decide revocation and role, and answering "anonymous" when
    // the database is unreachable would silently sign a member out and hide the
    // outage behind ordinary logged-out traffic. Let it surface as the server
    // error it is.
    try {
      const row = authDb.findMemberForSession.get(claims.sub) as
        | SessionMemberRow
        | undefined;

      // An unknown member, or a token predating the current password_version,
      // is a revoked session: the request continues unauthenticated.
      if (row && row.password_version === claims.passwordVersion) {
        req.isAuthenticated = true;
        setLogActor(row.id);
        // Authorization level, not identity: pending until every onboarding task
        // completes, member afterwards. Derived fresh per request from the task
        // rows so a session issued mid-onboarding gains membership the moment
        // the completion transition lands, with no re-login.
        req.isMember = memberOnboardingService.isOnboardingComplete(row.id);
        req.user = {
          userId: row.id,
          slug: row.slug ?? row.id,
          // Authz role is derived strictly from the current DB row, never
          // from JWT claims. A stale admin-role JWT issued before demotion
          // must not grant admin privileges after `is_admin` is cleared.
          // `claims.role` stays in the token for audit logs but is not used
          // for authorization decisions.
          role: row.is_admin ? 'admin' : 'member',
          displayName: row.display_name ?? undefined,
        };

        // Sliding refresh: an active member near expiry gets a fresh token in
        // place. So does a member whose token was minted before they were one
        // (mid-onboarding, or before the claim existed), so finishing the
        // wizard grants archive access on the next request rather than at the
        // next sign-in; the fresh token records member, so this happens once.
        // Failures here never break the request — the current token is still
        // valid; the next request retries the refresh.
        const secondsToExpiry = claims.exp - Math.floor(Date.now() / 1000);
        const nearExpiry = secondsToExpiry > 0 && secondsToExpiry <= SESSION_REFRESH_WINDOW_SECONDS;
        const becameMember = req.isMember && claims.member !== true;
        if (nearExpiry || becameMember) {
          try {
            const fresh = await createSessionJwt(
              row.id,
              row.is_admin ? 'admin' : 'member',
              row.password_version,
              req.isMember,
            );
            issueSessionCookie(res, fresh, req, { archiveAccess: req.isMember });
          } catch {
            // Signing hiccup (KMS blip): keep serving on the still-valid token.
          }
        }
      }
    } catch (err) {
      next(err);
      return;
    }

    next();
  };
}

export interface RouterLayer {
  regexp: RegExp & { fast_slash?: boolean };
  route?: { methods?: Record<string, boolean> };
  handle?: { stack?: RouterLayer[] };
}

/**
 * Whether the app answers a GET at this path. Walks the mounted routers' own
 * layer tables, matching with each layer's pattern without running it, so no
 * layer's per-request state is touched.
 */
export function servesGet(stack: RouterLayer[], path: string): boolean {
  for (const layer of stack) {
    const matched = layer.regexp.fast_slash ? '' : layer.regexp.exec(path)?.[0];
    if (matched === undefined) continue;
    if (layer.route) {
      if (layer.route.methods?.get) return true;
      continue;
    }
    const inner = layer.handle?.stack;
    if (inner && servesGet(inner, path.slice(matched.length) || '/')) return true;
  }
  return false;
}

/**
 * Where to send a visitor back to once they have signed in. A GET returns to
 * itself. A form post cannot: after sign-in the browser asks for the address
 * with a GET, and a post-only address answers that with not-found. It returns
 * instead to the page the form was on, taken from the Referer, so the member
 * lands back on the form. A Referer naming an address no GET serves (a
 * confirmation page a post rendered), or no usable Referer, leaves nowhere
 * safe to return to, and sign-in lands on the member's own page.
 */
function loginRedirectFor(req: Request): string {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return `/login?returnTo=${encodeURIComponent(req.originalUrl)}`;
  }
  const referer = req.get('Referer');
  if (referer) {
    try {
      const parsed = new URL(referer);
      const back = `${parsed.pathname}${parsed.search}`;
      const routes = (req.app as unknown as { _router?: { stack?: RouterLayer[] } })._router?.stack ?? [];
      if (isSafePath(back) && servesGet(routes, parsed.pathname)) {
        return `/login?returnTo=${encodeURIComponent(back)}`;
      }
    } catch { /* ignore a malformed Referer */ }
  }
  return '/login';
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.isAuthenticated) {
    res.redirect(loginRedirectFor(req));
    return;
  }
  next();
}

/**
 * Member-capability route guard. An account is pending from registration until
 * every onboarding task completes; a prospective member holds a session but no
 * member authorization, so every member-capability route requires this guard
 * and a pending request is routed to its next outstanding wizard task. Bare
 * requireAuth remains only on the surfaces a prospective member legitimately
 * uses: the wizard routes and the historical-record claim routes (claiming is
 * part of finishing onboarding). A conformance test pins that allowlist.
 */
export function requireMember(req: Request, res: Response, next: NextFunction): void {
  if (!req.isAuthenticated) {
    res.redirect(loginRedirectFor(req));
    return;
  }
  if (!req.isMember) {
    res.redirect(303, nextPendingWizardHref(req.user!.userId));
    return;
  }
  next();
}

/**
 * Wizard write guard, the mirror of requireMember. The wizard belongs to
 * signing up: a member who has finished has no task there and no control that
 * would act, so its writes are closed to them rather than left answerable by
 * direct POST. Without this the task page redirects while the actions behind it
 * still run, and a member could claim an identity long after self-serve
 * claiming ended.
 *
 * A link they still need is asked for through the identity-link category of the
 * contact form, which an administrator answers by applying the link, so that is
 * where a refusal sends them rather than to a dead end.
 */
export function requireWizardOpen(req: Request, res: Response, next: NextFunction): void {
  if (!req.isAuthenticated) {
    res.redirect(loginRedirectFor(req));
    return;
  }
  if (req.isMember) {
    const memberSlug = req.user!.slug ?? req.user!.userId;
    res.redirect(
      303,
      `/members/${encodeURIComponent(memberSlug)}/contact-admin?category=identity_link_issue`,
    );
    return;
  }
  next();
}

/**
 * The prospective member's next stop. With nothing outstanding, route to the
 * wizard complete page, which re-checks and redirects onward if a task is in
 * fact still pending; falling back to a specific task here would loop if that
 * task were ever non-completable.
 */
export function nextPendingWizardHref(memberId: string): string {
  return onboardingWizardHref(memberId);
}
