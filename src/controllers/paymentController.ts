import { Request, Response, NextFunction } from 'express';
import { paymentService, RecoverableWebhookError } from '../services/paymentService';
import { WebhookSignatureError } from '../adapters/stripeWebhook';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { ValidationError, NotFoundError, RateLimitedError, ConflictError, ServiceUnavailableError } from '../services/serviceErrors';
import { handleControllerError, renderNotFound, renderRateLimited } from '../lib/controllerErrors';
import { FLASH_KIND, writeFlash, readFlash, clearFlash } from '../lib/flashCookie';
import { isSafePath } from '../lib/safePath';
import { outcomeNotice, outcomePayload, type OutcomeNoticeView } from '../lib/outcomeNotice';
import { z } from 'zod';
import { parseFormBody, formText, formOptionalText, rawBody } from '../lib/parseFormBody';

// The donation form. The amount choice is absent when no radio is picked,
// which reads the custom amount instead.
const donateForm = z.object({
  amountChoice: formOptionalText('How much would you like to give?'),
  customAmount: formText('Another amount, in US dollars'),
  recurring: formText('How often?'),
  note: formText('Note'),
  returnTo: formText('The page to return to'),
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function safeReturnTo(value: unknown, fallback: string): string {
  return isSafePath(value) ? value : fallback;
}

// ── Controller ──────────────────────────────────────────────────────────────

export const paymentController = {
  /**
   * GET /payments/checkout/:sessionId (stub mode only)
   * Footbag-branded confirm-and-pay page; member confirms the purchase with
   * a single click. In live mode this route is not registered; members are
   * redirected to checkout.stripe.com instead.
   */
  getCheckout(req: Request, res: Response, next: NextFunction): void {
    try {
      const sessionId = req.params.sessionId;
      const session = paymentService.getStubCheckoutSession(sessionId, req.user?.userId);
      if (!session) {
        renderNotFound(res);
        return;
      }
      // A subscription session has no payments row by design, so it is shaped
      // from the session itself rather than from a row that will never exist.
      if (session.paymentType === 'subscription') {
        res.render('payments/checkout', paymentService.getSubscriptionCheckoutPage({
          sessionId,
          amountCents: session.amountCents,
          currency: session.currency,
        }));
        return;
      }
      const payment = paymentService.getPaymentBySessionId(sessionId);
      if (!payment || payment.status !== 'pending') {
        // Already-resolved session: bounce to success or cancel as appropriate.
        if (payment?.status === 'succeeded') {
          res.redirect(303, `/payments/success?session_id=${encodeURIComponent(sessionId)}`);
          return;
        }
        renderNotFound(res);
        return;
      }
      res.render('payments/checkout', paymentService.getCheckoutPage(payment));
    } catch (err) {
      handleControllerError(err, res, next, 'payment checkout controller');
    }
  },

  /**
   * POST /payments/checkout/:sessionId/confirm (stub mode only)
   * Stub equivalent of "user clicks Pay on Stripe-hosted page". Builds the
   * appropriate synthetic webhook event and feeds it through the same
   * handleWebhook path that real Stripe deliveries use, then 303 redirects
   * to the session's success URL.
   */
  async postCheckoutConfirm(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      // The event is built for whichever outcome was recorded against the
      // session. Default outcome is 'success'; tests can override via
      // setNextOutcome before the session was created.
      const target = paymentService.completeStubCheckout(
        req.params.sessionId, req.user?.userId, 'confirm',
      );
      if (!target) {
        renderNotFound(res);
        return;
      }
      res.redirect(303, target);
    } catch (err) {
      handleControllerError(err, res, next, 'payment checkout confirm controller');
    }
  },

  /**
   * POST /payments/checkout/:sessionId/cancel (stub mode only)
   * Member abandoned the checkout. Records the outcome on the stub session
   * and fires the checkout.session.expired event so the payment row
   * transitions pending -> canceled (mirrors how Stripe sends the event when
   * a hosted-checkout session is abandoned and ultimately expires).
   */
  async postCheckoutCancel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const target = paymentService.completeStubCheckout(
        req.params.sessionId, req.user?.userId, 'cancel',
      );
      if (!target) {
        renderNotFound(res);
        return;
      }
      res.redirect(303, target);
    } catch (err) {
      handleControllerError(err, res, next, 'payment checkout cancel controller');
    }
  },

  /**
   * POST /payments/checkout/:sessionId/decline (stub mode only)
   * Tester affordance that exercises the payment-failure path: forces the stub
   * outcome to 'failure', so buildSignedStubWebhookEvent synthesises a
   * payment_intent.payment_failed event that the webhook handler transitions
   * pending -> failed (no tier grant). Mirrors postCheckoutCancel; redirects to
   * the cancel URL, where the cancel page renders the failure variant.
   */
  async postCheckoutDecline(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const target = paymentService.completeStubCheckout(
        req.params.sessionId, req.user?.userId, 'decline',
      );
      if (!target) {
        renderNotFound(res);
        return;
      }
      res.redirect(303, target);
    } catch (err) {
      handleControllerError(err, res, next, 'payment checkout decline controller');
    }
  },

  /**
   * GET /payments/success
   * Renders the post-payment confirmation page with US-mandated tier-specific
   * text. The same template renders for both stub and live modes.
   */
  getPaymentSuccess(req: Request, res: Response, next: NextFunction): void {
    try {
      const sessionId =
        typeof req.query.session_id === 'string' ? req.query.session_id : '';
      const user = req.user;
      if (!user) {
        renderNotFound(res);
        return;
      }
      const continueHref = safeReturnTo(req.query.returnTo, `/members/${user.slug}`);
      const payment = sessionId
        ? paymentService.getPaymentBySessionId(sessionId)
        : null;

      // A recurring donation writes no payments row until its first invoice, so
      // it identifies itself with the reference we put on the success URL. The
      // service verifies the reference belongs to this member.
      if (!payment) {
        const ref = typeof req.query.ref === 'string' ? req.query.ref : '';
        const donation = ref
          ? paymentService.getDonationSuccessPage(user.userId, ref, continueHref)
          : null;
        if (!donation) {
          renderNotFound(res);
          return;
        }
        res.render('payments/success', donation);
        return;
      }
      if (payment.member_id !== user.userId) {
        renderNotFound(res);
        return;
      }
      res.render('payments/success', paymentService.getPaymentSuccessPage(payment, continueHref));
    } catch (err) {
      handleControllerError(err, res, next, 'payment success controller');
    }
  },

  /**
   * GET /payments/cancel
   * Renders the canceled/failed payment landing page with US-mandated text,
   * or sends the owner of a payment that went through to its confirmation.
   */
  async getPaymentCancel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const sessionId =
        typeof req.query.session_id === 'string' ? req.query.session_id : '';
      const payment = sessionId
        ? paymentService.getPaymentBySessionId(sessionId)
        : null;
      // requireAuth guarantees an authenticated member; capture it (defensive
      // 404 if the gate is ever misconfigured).
      const user = req.user;
      if (!user) {
        renderNotFound(res);
        return;
      }
      // Enforce ownership when the session_id resolves to a payment row
      // (anti-enumeration: 404 on mismatch).
      if (payment && payment.member_id !== user.userId) {
        renderNotFound(res);
        return;
      }
      // A read: the page changes nothing at the provider or here. The checkout
      // stays open until its own short expiry, and the member's next purchase
      // attempt for the same tier goes back to it.
      const continueHref = safeReturnTo(req.query.returnTo, `/members/${user.slug}`);
      const confirmed = paymentService.getPaymentCancelRedirect(
        payment, { sessionId, memberId: user.userId, continueHref },
      );
      if (confirmed) {
        res.redirect(303, confirmed);
        return;
      }
      res.render(
        'payments/cancel',
        paymentService.getPaymentCancelPage(payment, { continueHref, slug: user.slug }),
      );
    } catch (err) {
      handleControllerError(err, res, next, 'payment cancel controller');
    }
  },

  /**
   * POST /payments/webhook
   * Stripe webhook receiver. Mounted with express.raw for the raw body needed
   * to verify Stripe-Signature. The signature is verified identically in stub
   * and live mode (only the secret differs).
   *
   * Status mapping: a verified event (processed / duplicate / ignored) acks 200
   * so Stripe stops retrying. A bad signature returns 400 with no state written.
   * A recoverable processing failure (no matching row yet, transient, or an
   * event whose live/test mode disagrees with the loaded key) returns 400 so
   * Stripe retries; the un-claimed event re-runs cleanly. An unexpected
   * error returns 500 and trips the alarm via logger.error.
   */
  async postPaymentWebhook(req: Request, res: Response): Promise<void> {
    const signature = req.get('stripe-signature') ?? '';
    // express.raw delivers the body as a Buffer. Treat empty / non-Buffer as
    // a 400 (Stripe always sends a body).
    const buf = rawBody(req);
    if (!buf || buf.length === 0) {
      res.status(400).type('text/plain').send('missing body');
      return;
    }
    try {
      await paymentService.receiveWebhook(buf, signature);
      res.status(200).type('text/plain').send('ok');
    } catch (err) {
      if (err instanceof WebhookSignatureError) {
        // A rotated-on-one-side signing secret makes EVERY delivery fail here,
        // and it is the failure an operator most needs to hear about, so this
        // branch has to feed the delivery-failure metric too. Counting only the
        // recoverable branch below would leave the one case the alarm exists for
        // completely silent.
        logger.warn('webhook.delivery_failed', {
          provider: 'stripe',
          reason: 'signature',
        });
        // The log line feeds the monitoring metric that wakes an operator; the
        // counter feeds the admin health view, which an application
        // administrator can read without cloud-console access. A signature
        // rejection never parsed the payload, so it can name no event.
        paymentService.recordWebhookRejection('signature');
        res.status(400).type('text/plain').send('invalid signature');
        return;
      }
      if (err instanceof RecoverableWebhookError) {
        // Dotted event name, at warn: production runs at the warn level, and a
        // CloudWatch metric filter matches this message literally to count
        // webhook delivery failures. A prose sentence would drift and silently
        // starve the metric.
        logger.warn('webhook.delivery_failed', {
          provider: 'stripe',
          reason: 'recoverable',
          err: err.message,
        });
        paymentService.recordWebhookRejection('recoverable', paymentService.webhookEventOf(err) ?? {});
        res.status(400).type('text/plain').send('processing error');
        return;
      }
      // An unexpected failure. The provider retries this too, but it carried
      // neither the dotted log line the delivery-failure metric matches nor any
      // counter, so the one class of failure nobody anticipated was also the
      // one nothing could see. It gets both now, and keeps its error-level line
      // so the operator error alarm still fires.
      logger.warn('webhook.delivery_failed', {
        provider: 'stripe',
        reason: 'error',
      });
      logger.error('stripe webhook processing failed', {
        err: err instanceof Error ? err.message : String(err),
      });
      paymentService.recordWebhookRejection('error', paymentService.webhookEventOf(err) ?? {});
      res.status(500).type('text/plain').send('error');
    }
  },

  /**
   * GET /members/:memberKey/payments
   * Owner-only payment history.
   */
  getPaymentHistory(req: Request, res: Response, next: NextFunction): void {
    try {
      const memberKey = req.params.memberKey;
      if (req.user?.slug !== memberKey) {
        renderNotFound(res);
        return;
      }
      const flash = readFlash(req);
      let cancelConfirmed = false;
      let outcome: OutcomeNoticeView | null = null;
      if (flash?.kind === FLASH_KIND.RECURRING_DONATION_CANCELED) {
        cancelConfirmed = true;
        clearFlash(res, req);
      } else if (flash?.kind === FLASH_KIND.RECURRING_DONATION_OUTCOME) {
        outcome = outcomeNotice(flash.payload);
        clearFlash(res, req);
      }
      res.render(
        'members/payment-history',
        paymentService.getPaymentHistoryPage(req.user.userId, memberKey, { cancelConfirmed, outcome }),
      );
    } catch (err) {
      handleControllerError(err, res, next, 'payment history controller');
    }
  },

  /**
   * GET /donate
   * Member-facing donations page. Marked noindex by the service: it is a
   * signed-in action page, not public content.
   */
  getDonate(req: Request, res: Response, next: NextFunction): void {
    try {
      const user = req.user;
      if (!user) {
        renderNotFound(res);
        return;
      }
      res.render(
        'payments/donate',
        paymentService.getDonatePage(user.userId, { returnTo: req.query.returnTo }),
      );
    } catch (err) {
      handleControllerError(err, res, next, 'donate page controller');
    }
  },

  /**
   * POST /donate
   * Opens checkout for a one-time or recurring annual donation. A validation
   * failure re-renders the form at 422 with the reason, rather than delegating
   * (a delegated ValidationError renders 404 and would hide the reason).
   */
  async postDonate(req: Request, res: Response, next: NextFunction): Promise<void> {
    const user = req.user;
    if (!user) {
      renderNotFound(res);
      return;
    }
    const parsed = parseFormBody(donateForm, req.body);
    const submitted = parsed.ok ? parsed.data : parsed.submitted;
    const returnTo = submitted.returnTo;
    const renderForm = (status: number, formError: string, fieldErrors?: Record<string, string>): void => {
      res.status(status).render(
        'payments/donate',
        paymentService.getDonatePage(user.userId, { returnTo, formError, submitted, fieldErrors }),
      );
    };
    if (!parsed.ok) {
      renderForm(422, parsed.message, parsed.fieldErrors);
      return;
    }
    const form = parsed.data;
    try {
      const result = await paymentService.startDonation(
        user.userId,
        selectDonationAmountInput(form),
        form.note,
        form.recurring === 'yes',
        returnTo,
      );
      res.redirect(303, result.redirectUrl);
    } catch (err) {
      // ConflictError is a gift paid at the provider whose confirmation has not
      // arrived yet: an ordinary state the donor is told about on the form. So
      // is a checkout that cannot open, because donations are paused or the
      // provider does not answer: the site itself is working.
      if (err instanceof ValidationError || err instanceof ConflictError || err instanceof ServiceUnavailableError) {
        renderForm(422, err.message);
        return;
      }
      if (err instanceof RateLimitedError) {
        if (err.retryAfterSeconds) {
          res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        renderForm(429, err.message);
        return;
      }
      handleControllerError(err, res, next, 'donate controller');
    }
  },

  /**
   * GET /members/:memberKey/recurring-donations/:stripeSubscriptionId/cancel
   * Owner-only confirm page before a recurring donation is cancelled. Another
   * member's path, an unknown subscription, and one no longer cancellable all
   * answer 404 alike.
   */
  getCancelRecurringDonation(req: Request, res: Response, next: NextFunction): void {
    const memberKey = req.params.memberKey;
    if (!req.user || req.user.slug !== memberKey) {
      renderNotFound(res);
      return;
    }
    try {
      const vm = paymentService.getRecurringCancelConfirmPage(
        req.user.userId,
        memberKey,
        req.params.stripeSubscriptionId,
      );
      if (!vm) {
        renderNotFound(res);
        return;
      }
      res.render('members/recurring-donation-cancel-confirm', vm);
    } catch (err) {
      handleControllerError(err, res, next, 'cancel recurring donation confirm controller');
    }
  },

  /**
   * POST /members/:memberKey/recurring-donations/:stripeSubscriptionId/cancel
   * Owner-only cancellation of a member's own recurring donation.
   */
  async postCancelRecurringDonation(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const memberKey = req.params.memberKey;
    if (req.user?.slug !== memberKey) {
      renderNotFound(res);
      return;
    }
    try {
      const result = await paymentService.cancelRecurringDonation(
        req.user.userId,
        req.params.stripeSubscriptionId,
      );
      if (result.status === 'already_held') {
        writeFlash(
          res, req, FLASH_KIND.RECURRING_DONATION_OUTCOME, outcomePayload('info', result.message),
        );
      } else {
        writeFlash(res, req, FLASH_KIND.RECURRING_DONATION_CANCELED, memberKey);
      }
      res.redirect(303, `/members/${memberKey}/payments`);
    } catch (err) {
      // Caught locally: the shared handler does not map RateLimitedError, so
      // delegating a throttle hit would answer 500 and raise the operator error
      // alarm for what is an ordinary member double-click.
      if (err instanceof RateLimitedError) {
        if (err.retryAfterSeconds) {
          res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        renderRateLimited(res, { title: 'Too Many Attempts', detail: err.message });
        return;
      }
      handleControllerError(err, res, next, 'cancel recurring donation controller');
    }
  },
};

/**
 * Selects which of the two amount inputs the member actually used, and hands the
 * raw value to the service, saying when it is the typed field: that one is
 * dollars, a suggested choice is cents. Selection only: the service owns every
 * bound, every precision rule, and every message, so a garbled value arrives
 * there and is refused with the same wording as any other bad amount.
 */
function selectDonationAmountInput(
  form: { amountChoice: string | undefined; customAmount: string },
): string | { typedDollars: string } {
  if (form.amountChoice !== undefined && form.amountChoice !== 'custom') return form.amountChoice;
  return { typedDollars: form.customAmount };
}

// Suppress unused-import warnings for types imported for JSDoc clarity. These
// re-export indirection keeps TS happy when only the runtime values are used.
void ValidationError;
void NotFoundError;
void config;
