import { Request, Response, NextFunction } from 'express';
import { adminBootstrapService } from '../services/adminBootstrapService';
import { RateLimitedError } from '../services/serviceErrors';
import { PageViewModel } from '../types/page';
import { z } from 'zod';
import { parseFormBody, formText } from '../lib/parseFormBody';
import { FLASH_KIND, takeFlash, writeFlash } from '../lib/flashCookie';

const claimForm = z.object({ token: formText('Bootstrap token') });

/**
 * Single-shot administrator bootstrap claim. Reachable by any SIGNED-IN
 * member (the claimant is by definition not yet an admin), registered
 * above the admin router's requireAdmin gate. The result page is identical
 * for every failure shape (no token provisioned, wrong or expired token,
 * somebody else's token) so the endpoint reveals nothing about the bootstrap
 * state. A successful claim redirects back here, so a refresh repeats nothing.
 */
interface BootstrapClaimContent {
  // Pre-shaped from the service's result code so the template branches on
  // booleans only.
  isGranted: boolean;
  isInvalid: boolean;
  isRateLimited: boolean;
}

function render(
  res: Response,
  result: 'granted' | 'invalid' | 'rate_limited' | null,
  status = 200,
): void {
  res.status(status).render('admin/bootstrap-claim', {
    seo:  { title: 'Administrator Bootstrap' },
    page: {
      sectionKey: '', pageKey: 'admin_bootstrap_claim', title: 'Administrator Bootstrap',
      instructions: {
        what: 'Gives you administrator access with the one-time token an operator set up.',
        why: 'This is how the first administrator is made, and how one is added when none of the others can serve.',
        how: 'Enter the token and choose Claim Administrator Access.',
        headsUp: [
          'It works only for the member the token was made for, only once, and only for 24 hours.',
          'Claiming also makes you a Tier 2 IFPA Organizer Member if you hold less.',
          'Repeated attempts are blocked for a while.',
        ],
      },
    },
    content: {
      isGranted: result === 'granted',
      isInvalid: result === 'invalid',
      isRateLimited: result === 'rate_limited',
    },
  } satisfies PageViewModel<BootstrapClaimContent>);
}

export const adminBootstrapController = {
  getClaim(req: Request, res: Response): void {
    const claimed = takeFlash(req, res, FLASH_KIND.ADMIN_BOOTSTRAP_CLAIMED) !== null;
    render(res, claimed ? 'granted' : null);
  },

  async postClaim(req: Request, res: Response, next: NextFunction): Promise<void> {
    // A token posted in a shape the form never sends is answered as an invalid
    // token, the same page either way.
    const parsed = parseFormBody(claimForm, req.body);
    if (!parsed.ok) { render(res, 'invalid', 422); return; }
    try {
      const result = await adminBootstrapService.claimBootstrapAdmin(
        req.user!.userId,
        parsed.data.token,
        req.ip ?? 'unknown',
      );
      if (result.status !== 'granted') { render(res, 'invalid', 422); return; }
      writeFlash(res, req, FLASH_KIND.ADMIN_BOOTSTRAP_CLAIMED);
      res.redirect(303, '/admin/bootstrap-claim');
    } catch (err) {
      if (err instanceof RateLimitedError) {
        if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
        // A throttle is not a verdict on the token. Answering it with the
        // invalid-token page told the caller their token had been rejected
        // when it had never been read. The uniform failure page exists to hide
        // whether a bootstrap token was provisioned; saying "too many
        // attempts" discloses only the caller's own rate, which the
        // Retry-After header above already states.
        render(res, 'rate_limited', 429);
        return;
      }
      next(err);
    }
  },
};
