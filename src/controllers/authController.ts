import { Request, Response, NextFunction } from 'express';
import { createSessionJwt } from '../services/jwtService';
import { clearSessionCookie, issueSessionCookie } from '../lib/sessionCookie';
import {
  identityAccessService,
  LoginContent,
  RegisterContent,
  VerifyResultContent,
  PasswordForgotContent,
  PasswordForgotSentContent,
  PasswordResetContent,
  ResetLinkRefusedError,
} from '../services/identityAccessService';
import { ForbiddenError, RateLimitedError, ServiceUnavailableError, ValidationError } from '../services/serviceErrors';
import { renderServiceUnavailable, setRetryAfter } from '../lib/controllerErrors';
import { simulatedEmailService, type SimulatedEmailPreview } from '../services/simulatedEmailService';
import { PageViewModel } from '../types/page';
import { FLASH_KIND, writeFlash, readFlash, clearFlash, takeFlash } from '../lib/flashCookie';
import { logger } from '../config/logger';
import { config } from '../config/env';
import { memberOnboardingService } from '../services/memberOnboardingService';
import { isLoginReturnTarget, isSafePath } from '../lib/safePath';
import { nextPendingWizardHref, servesGet, type RouterLayer } from '../middleware/auth';
import { z } from 'zod';
import { parseFormBody, formText, formCheckbox } from '../lib/parseFormBody';

// The human-challenge answer every gated form posts beside its own fields.
const captchaField = { 'cf-turnstile-response': formText('The verification challenge') };

// Shown when the Turnstile challenge fails. Kept generic and identical across
// every gated surface so a failed challenge reveals nothing about whether an
// account exists (anti-enumeration). The stub adapter on dev and staging passes
// the fixed token its placeholder card submits and, as the live one does,
// refuses an empty token, so there this appears only for an empty token or the
// sentinel the stub always rejects.
const CAPTCHA_FAILED_MESSAGE = 'Please complete the verification challenge and try again.';

// The login page is the single visitor entry: legacy-claim card, sign-in form,
// register CTA, and a pointer to IFPA membership. Both the initial GET and every
// failed-login re-render compose the same page, so the model is built once here.
function buildLoginViewModel(opts: {
  returnTo?: string;
  authReason?: string;
  passwordReset?: boolean;
  error?: string;
  fieldErrors?: Record<string, string>;
  email?: string;
}): PageViewModel<LoginContent> {
  return {
    seo: { title: 'Login', noindex: true },
    page: { sectionKey: '', pageKey: 'login', title: 'Member Login' },
    content: {
      returnTo: opts.returnTo,
      authReason: opts.authReason,
      passwordReset: opts.passwordReset,
      error: opts.error,
      fieldErrors: opts.fieldErrors,
      email: opts.email,
      turnstileSiteKey: config.turnstileSiteKey,
      captchaStubbed: config.captchaAdapter === 'stub',
    },
  } satisfies PageViewModel<LoginContent>;
}

function getLogin(req: Request, res: Response): void {
  if (req.isAuthenticated) {
    // Someone who logged in from another tab still gets the page the link
    // names, as logging in here would have given them; a registrant goes on
    // with sign-up.
    if (!req.isMember) {
      res.redirect(303, nextPendingWizardHref(req.user!.userId));
      return;
    }
    res.redirect(303, isLoginReturnTarget(req.query.returnTo)
      ? req.query.returnTo
      : `/members/${req.user!.slug}`);
    return;
  }
  // Logging out returns to the page it was pressed on, and a page that needs a
  // login sends the visitor here with its address. That page belonged to the
  // session just ended, so whoever logs in next is not taken to it: they go to
  // the home page, which shows the logged-out notice still waiting unread.
  if (req.query.returnTo !== undefined && readFlash(req)?.kind === FLASH_KIND.LOGOUT) {
    res.redirect(303, '/');
    return;
  }
  const returnTo = isLoginReturnTarget(req.query.returnTo) ? req.query.returnTo : undefined;
  res.render('auth/login', buildLoginViewModel({
    returnTo,
    authReason: returnTo ? 'Log in to continue.' : undefined,
    passwordReset: takeFlash(req, res, FLASH_KIND.PASSWORD_RESET) !== null,
  }));
}

const loginForm = z.object({
  email: formText('Email address'),
  password: formText('Password'),
  returnTo: formText('The page to return to'),
  ...captchaField,
});

async function postLogin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = parseFormBody(loginForm, req.body);
  const returnTo = parsed.ok ? parsed.data.returnTo : parsed.submitted.returnTo;
  const typedEmail = parsed.ok ? parsed.data.email : parsed.submitted.email;

  const renderError = (msg: string, status = 200, fieldErrors?: Record<string, string>) => {
    res.status(status).render('auth/login', buildLoginViewModel({
      error: msg,
      fieldErrors,
      email: typedEmail,
      returnTo: isLoginReturnTarget(returnTo) ? returnTo : undefined,
    }));
  };

  if (!parsed.ok) {
    renderError(parsed.message, 422, parsed.fieldErrors);
    return;
  }
  const { email, password } = parsed.data;
  const ip = req.ip ?? 'unknown';

  try {
    const captcha = await identityAccessService.verifyHumanChallenge(parsed.data['cf-turnstile-response'], req.ip);
    if (!captcha) {
      renderError(CAPTCHA_FAILED_MESSAGE, 422);
      return;
    }

    const member = await identityAccessService.attemptLogin(email, password, ip);

    if (member !== null) {
      const role = member.is_admin ? 'admin' : 'member';
      const memberSlug = member.slug ?? member.id;
      const isMember = memberOnboardingService.isOnboardingComplete(member.id);
      let cookieValue: string;
      try {
        cookieValue = await createSessionJwt(member.id, role, member.password_version, isMember);
      } catch (jwtErr) {
        // The signer is down: a passing outage, answered as one, and named for
        // the operator because it stops every login.
        logger.error('login: session issue failed', {
          memberId: member.id,
          error: jwtErr instanceof Error ? jwtErr.message : String(jwtErr),
        });
        renderServiceUnavailable(res);
        return;
      }
      issueSessionCookie(res, cookieValue, req, { archiveAccess: isMember });
      // The banner on the page we redirect to is the member's confirmation that
      // the sign-in worked, the counterpart of the one logout already shows.
      writeFlash(res, req, FLASH_KIND.LOGIN);
      // Structured success line: the cutover zero-logins alarm counts these
      // via a CloudWatch metric filter (no PII beyond the member id).
      logger.warn('auth.login_success', { memberId: member.id });
      // Signing in resumes onboarding: a registrant goes to their next task
      // whatever return address the sign-in carried; a member returns there.
      if (!isMember) {
        res.redirect(303, nextPendingWizardHref(member.id));
        return;
      }
      res.redirect(303, isLoginReturnTarget(returnTo) ? returnTo : `/members/${memberSlug}`);
      return;
    }

    renderError('Invalid email or password. Please try again.');
  } catch (err) {
    if (err instanceof ForbiddenError) {
      renderError(err.message, 403);
      return;
    }
    if (err instanceof RateLimitedError) {
      if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
      renderError(err.message, 429);
      return;
    }
    if (err instanceof ServiceUnavailableError) {
      renderServiceUnavailable(res);
      return;
    }
    next(err);
  }
}

function getRegister(req: Request, res: Response): void {
  if (req.isAuthenticated) {
    res.redirect(303, `/members/${req.user!.slug}`);
    return;
  }
  res.render('auth/register', {
    seo: { title: 'Register', noindex: true },
    page: { sectionKey: '', pageKey: 'register', title: 'Register to create an IFPA member account.' },
    content: { turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
  } satisfies PageViewModel<RegisterContent>);
}

const registerForm = z.object({
  givenNames: formText('Given name(s)'),
  familyName: formText('Family name'),
  displayName: formText('Display name'),
  slug: formText('Profile URL'),
  email: formText('Email address'),
  password: formText('Password'),
  confirmPassword: formText('Confirm password'),
  bylaws_agreed: formCheckbox('The bylaws agreement', '0'),
  ...captchaField,
});

async function postRegister(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = parseFormBody(registerForm, req.body);
  const typed = parsed.ok ? parsed.data : parsed.submitted;
  const { givenNames, familyName, displayName, slug, email } = typed;
  const bylawsAgreed = typed.bylaws_agreed === '1';

  // A refusal carries `error`; a folded profile URL carries `notice` and the
  // folded URL in place of the one typed.
  const renderForm = (
    shown: { error?: string; notice?: string; slug?: string; fieldErrors?: Record<string, string> },
    status = 422,
  ) => {
    res.status(status).render('auth/register', {
      seo: { title: 'Register', noindex: true },
      page: { sectionKey: '', pageKey: 'register', title: 'Register to create an IFPA member account.' },
      content: {
        error: shown.error,
        fieldErrors: shown.fieldErrors,
        notice: shown.notice,
        givenNames: givenNames ?? '',
        familyName: familyName ?? '',
        displayName: displayName ?? '',
        slug: shown.slug ?? slug ?? '',
        email: email ?? '',
        bylawsAgreed,
        turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub',
      },
    } satisfies PageViewModel<RegisterContent>);
  };
  const renderError = (msg: string, status = 422) => renderForm({ error: msg }, status);

  if (!parsed.ok) {
    renderForm({ error: parsed.message, fieldErrors: parsed.fieldErrors });
    return;
  }
  const form = parsed.data;

  try {
    const captcha = await identityAccessService.verifyHumanChallenge(form['cf-turnstile-response'], req.ip);
    if (!captcha) {
      renderError(CAPTCHA_FAILED_MESSAGE);
      return;
    }

    const result = await identityAccessService.registerMember(
      form.email,
      form.password,
      form.confirmPassword,
      form.givenNames,
      form.familyName,
      form.displayName,
      req.ip ?? 'unknown',
      bylawsAgreed,
      form.slug,
    );
    if (result.status === 'slug_folded') {
      renderForm({ notice: result.notice, slug: result.slug });
      return;
    }
    // No session cookie is set; the member must verify via email first.
    // Carry the typed address across the redirect, so the page can say where the
    // mail went. The browser can read this cookie, so it never says whether the
    // address already had an account; only where mail is captured instead of sent
    // does it mark the submit that made the account, because the captured
    // verification link shows only to the browser that just registered it.
    const showCapturedLink = config.sesAdapter === 'stub' && result.created;
    writeFlash(res, req, FLASH_KIND.VERIFY_EMAIL_PENDING,
      `${showCapturedLink ? 'created' : 'sent'}:${form.email.toLowerCase().trim()}`);
    // The check-email page only reads the card, so the drain happens here.
    await simulatedEmailService.drainCapturedMail();
    res.redirect(303, '/register/check-email');
  } catch (err) {
    if (err instanceof ValidationError) {
      renderForm({ error: err.message, fieldErrors: err.fieldErrors });
      return;
    }
    if (err instanceof RateLimitedError) {
      if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
      renderError(err.message, 429);
      return;
    }
    if (err instanceof ServiceUnavailableError) {
      // Either the human-challenge verifier could not answer, before anything
      // was written, or the verify-email enqueue failed AFTER the member row
      // committed: the verification send is strict, so a transport failure
      // surfaces here rather than being swallowed. The member can self-recover
      // via /verify/resend once outbox / SES is healthy; the audit row in
      // identityAccessService records the failure for operator triage.
      renderServiceUnavailable(res);
      return;
    }
    next(err);
  }
}

async function getCheckEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // The stub-SES branch can render a live verify-token link, so a shared
    // proxy must never cache this page against one visitor and serve it to
    // the next.
    setNoStore(res);
    // Scope the dev card to the just-registered recipient, carried in a signed
    // flash across the 303. A visitor WITHOUT the flash (direct navigation, or
    // another user's browser) gets an empty card so the dev card can never
    // surface another pending user's verify token. In live mode the service
    // returns null and no card renders at all.
    const flash = readFlash(req);
    let recipientEmail: string | undefined;
    let sentTo: string | undefined;
    if (flash?.kind === FLASH_KIND.VERIFY_EMAIL_PENDING) {
      const payload = flash.payload ?? '';
      sentTo = payload.slice(payload.indexOf(':') + 1) || undefined;
      if (payload.startsWith('created:')) recipientEmail = sentTo;
      clearFlash(res, req);
    }
    // Filter to verify-email URLs only so a stale verify card from a prior
    // session doesn't bleed into a fresh registration's check-email page.
    let emailPreview: SimulatedEmailPreview | undefined;
    if (recipientEmail) {
      emailPreview =
        (await simulatedEmailService.getEmailPreview({ urlPathPrefix: '/verify', recipientEmail })) ?? undefined;
    } else if (config.sesAdapter === 'stub') {
      emailPreview = { mode: 'dev', messages: [] };
    }
    res.render('auth/check-email', await identityAccessService.getCheckEmailPage(
      { sentTo, emailPreview, turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
    ));
  } catch (err) {
    next(err);
  }
}

/** GET /verify?t=<token>
 *  Opening the emailed link verifies the address in one click and signs the
 *  member in. This is the one GET that changes stored state, by the
 *  maintainer's decision: a link in an email can only make a GET, and one click
 *  is the experience members expect. The accepted cost is that a mail scanner
 *  opening the link first spends it, and the member's own click then takes the
 *  already-verified answer below. */
async function getVerify(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = typeof req.query.t === 'string' ? req.query.t : '';
  // The token is in the URL, so a shared proxy must not cache any answer
  // against the token-bearing address.
  setNoStore(res);
  try {
    const result = await identityAccessService.verifyEmailByToken(token);
    if (!result) {
      setNoStore(res);
      // A link that already verified this account is a repeat: report the
      // first outcome and prompt sign-in, starting no session.
      if (identityAccessService.wasVerifiedByToken(token)) {
        res.render('auth/verify-result', identityAccessService.getVerifyResultPage(
          { ok: true, alreadyVerified: true },
        ) satisfies PageViewModel<VerifyResultContent>);
        return;
      }
      res.status(400).render('auth/verify-result', identityAccessService.getVerifyResultPage({
        ok: false,
        turnstileSiteKey: config.turnstileSiteKey,
        captchaStubbed: config.captchaAdapter === 'stub',
      }) satisfies PageViewModel<VerifyResultContent>);
      return;
    }
    const role = result.isAdmin ? 'admin' : 'member';
    // Failure mode (KMS Sign error, IAM regression, KMS key rotation
    // mid-flight): verification already committed (token consumed, member
    // marked verified). Letting the signing error fall through to the 500
    // handler would block the new member from logging in despite a working
    // password and a verified email. Render a 503 that surfaces the
    // sign-in path; the member's registration password is still valid.
    const isMember = memberOnboardingService.isOnboardingComplete(result.memberId);
    let cookieValue: string;
    try {
      cookieValue = await createSessionJwt(result.memberId, role, result.passwordVersion, isMember);
    } catch (jwtErr) {
      logger.error('email verify: session issue failed after token consumed and verification commit', {
        memberId: result.memberId,
        error: jwtErr instanceof Error ? jwtErr.message : String(jwtErr),
      });
      setNoStore(res);
      setRetryAfter(res);
      res.status(503).render('auth/verify-result', identityAccessService.getVerifyResultPage(
        { ok: false, signInPrompt: true },
      ) satisfies PageViewModel<VerifyResultContent>);
      return;
    }
    issueSessionCookie(res, cookieValue, req, { archiveAccess: isMember });
    // A member who proved a bounced address works again asked for their mail
    // back, so they land where that is shown. A registrant has no such screen.
    if (isMember && result.addressRecovered) {
      writeFlash(res, req, FLASH_KIND.EMAIL_PREFERENCE_RESULT, 'address_recovered');
      res.redirect(303, `/members/${result.slug}/email-preferences`);
      return;
    }
    // Land on the first outstanding task in the wizard sequence rather than a
    // fixed step, so the personal-details-first order governs where a verified
    // member starts.
    const firstTask =
      memberOnboardingService.nextOutstandingTaskType(result.memberId) ?? 'personal_details';
    res.redirect(303, `/register/wizard/${firstTask}`);
  } catch (err) {
    next(err);
  }
}

const verifyResendForm = z.object({ email: formText('Email address'), ...captchaField });

async function postVerifyResend(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = parseFormBody(verifyResendForm, req.body);

  // Service rate-limits internally and no-ops when the bucket is exceeded or
  // no unverified member matches; response is identical either way for
  // anti-enumeration. A refused shape depends on the request alone, never on
  // an account.
  try {
    const renderRefused = async (error: string, fieldErrors?: Record<string, string>): Promise<void> => {
      res.status(422).render('auth/check-email', await identityAccessService.getCheckEmailPage(
        { error, fieldErrors, turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
      ));
    };
    if (!parsed.ok) {
      await renderRefused(parsed.message, parsed.fieldErrors);
      return;
    }
    const captcha = await identityAccessService.verifyHumanChallenge(parsed.data['cf-turnstile-response'], req.ip);
    if (!captcha) {
      await renderRefused(CAPTCHA_FAILED_MESSAGE);
      return;
    }
    const { email } = parsed.data;

    await identityAccessService.resendVerifyEmail(email);
    // On a development or staging host holding the stub sender, the resend card
    // shows the resent verification link scoped to the address the visitor just
    // submitted, so a tester finishes the flow on the page itself. Production
    // never shows it, even while email is dark: the address is only what the
    // visitor typed, and opening a verification link signs in as that account.
    // Once email is live the service returns null and no card renders, so the
    // response is byte-identical whether or not the account exists
    // (anti-enumeration).
    await simulatedEmailService.drainCapturedMail();
    const emailPreview = config.footbagEnv === 'production'
      ? undefined
      : (await simulatedEmailService.getEmailPreview({
        urlPathPrefix: '/verify',
        recipientEmail: email,
      })) ?? undefined;
    res.render('auth/check-email', await identityAccessService.getCheckEmailPage(
      { resent: true, emailPreview, turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
    ));
  } catch (err) {
    if (err instanceof ServiceUnavailableError) {
      // The human-challenge verifier could not answer, or defense-in-depth for
      // any ServiceUnavailableError surfacing from resendVerifyEmail's config/DB
      // reads. Verify-email token issuance and enqueue
      // failures are audited (auth.register_notification_failed) and swallowed inside
      // resendVerifyEmail to preserve anti-enumeration, so they never reach here.
      renderServiceUnavailable(res);
      return;
    }
    next(err);
    return;
  }
}

// Logging out is a state change, so it exists on POST alone and there is no GET
// route to reach it. A GET that logged the member out would be reachable from
// any other site by a plain link; a GET that rendered a page which submitted
// itself would be the same thing wearing a disguise, since the submission would
// come from our own origin and the origin check would accept it. The site's
// logout control posts the form directly, so nothing needs the GET.
function postLogout(req: Request, res: Response): void {
  clearSessionCookie(res, req);
  writeFlash(res, req, FLASH_KIND.LOGOUT);
  const referer = req.get('Referer');
  if (referer) {
    try {
      const parsed = new URL(referer);
      // Back only to a page a GET serves: the page a form post rendered has a
      // post-only address, which a returning GET answers with not-found.
      const routes = (req.app as unknown as { _router?: { stack?: RouterLayer[] } })._router?.stack ?? [];
      if (isSafePath(parsed.pathname) && servesGet(routes, parsed.pathname)) {
        res.redirect(303, parsed.pathname);
        return;
      }
    } catch { /* ignore malformed Referer */ }
  }
  res.redirect(303, '/');
}

function getPasswordForgot(_req: Request, res: Response): void {
  res.render('auth/password-forgot', {
    seo: { title: 'Reset Your Password', noindex: true },
    page: { sectionKey: '', pageKey: 'password_forgot', title: 'Reset Your Password' },
    content: { turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
  } satisfies PageViewModel<PasswordForgotContent>);
}

const passwordForgotForm = z.object({ email: formText('Email address'), ...captchaField });

async function postPasswordForgot(req: Request, res: Response, next: NextFunction): Promise<void> {
  const parsed = parseFormBody(passwordForgotForm, req.body);
  const renderRefused = (error: string, fieldErrors?: Record<string, string>): void => {
    res.status(422).render('auth/password-forgot', {
      seo: { title: 'Reset Your Password', noindex: true },
      page: { sectionKey: '', pageKey: 'password_forgot', title: 'Reset Your Password' },
      content: { error, fieldErrors, turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
    } satisfies PageViewModel<PasswordForgotContent>);
  };
  if (!parsed.ok) {
    renderRefused(parsed.message, parsed.fieldErrors);
    return;
  }
  const { email } = parsed.data;
  try {
    const captcha = await identityAccessService.verifyHumanChallenge(parsed.data['cf-turnstile-response'], req.ip);
    if (!captcha) {
      renderRefused(CAPTCHA_FAILED_MESSAGE);
      return;
    }
    await identityAccessService.requestPasswordReset(email);
    // On a development or staging host holding the stub sender, the sent page
    // shows the reset link scoped to the address the visitor just submitted, so
    // a tester completes the reset on the page itself. Production never shows
    // it, even while email is dark: the address is only what the visitor typed,
    // and a reset link changes that account's password. Once email is live the
    // service returns null and no card renders, so the response is identical
    // whether or not an account exists (anti-enumeration).
    await simulatedEmailService.drainCapturedMail();
    const emailPreview = config.footbagEnv === 'production'
      ? undefined
      : (await simulatedEmailService.getEmailPreview({
        urlPathPrefix: '/password/reset',
        recipientEmail: email,
      })) ?? undefined;
    res.render('auth/password-forgot-sent', identityAccessService.getPasswordForgotSentPage(
      { email, emailPreview },
    ) satisfies PageViewModel<PasswordForgotSentContent>);
  } catch (err) {
    if (err instanceof ServiceUnavailableError) {
      renderServiceUnavailable(res);
      return;
    }
    next(err);
  }
}

function setNoStore(res: Response): void {
  // Token-bearing pages must not be cached by browsers or shared proxies.
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
}

// A dead link (unknown, expired or already used) is refused on opening, with
// no form: 400, the same status the dead verification link answers.
function getPasswordReset(req: Request, res: Response, next: NextFunction): void {
  setNoStore(res);
  const token = typeof req.query.t === 'string' ? req.query.t : '';
  try {
    const vm = identityAccessService.getPasswordResetPage(
      token,
      { turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
    ) satisfies PageViewModel<PasswordResetContent>;
    res.status(vm.content.linkDead ? 400 : 200).render('auth/password-reset', vm);
  } catch (err) {
    next(err);
  }
}

const passwordResetForm = z.object({
  newPassword: formText('New password'),
  confirmPassword: formText('Confirm new password'),
  ...captchaField,
});

async function postPasswordReset(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = typeof req.query.t === 'string' ? req.query.t : '';
  const renderRefused = (error: string, fieldErrors?: Record<string, string>): void => {
    setNoStore(res);
    res.status(422).render('auth/password-reset', identityAccessService.getPasswordResetFormPage(
      token,
      { error, fieldErrors, turnstileSiteKey: config.turnstileSiteKey, captchaStubbed: config.captchaAdapter === 'stub' },
    ) satisfies PageViewModel<PasswordResetContent>);
  };
  // The link itself was refused, so a form could only fail again: the page
  // that refuses a dead link on opening, still a refused submit (422).
  const renderLinkDead = (): void => {
    setNoStore(res);
    res.status(422).render(
      'auth/password-reset',
      identityAccessService.getPasswordResetLinkDeadPage() satisfies PageViewModel<PasswordResetContent>,
    );
  };
  const parsed = parseFormBody(passwordResetForm, req.body);
  if (!parsed.ok) {
    renderRefused(parsed.message, parsed.fieldErrors);
    return;
  }
  const { newPassword, confirmPassword } = parsed.data;

  // A completed reset issues no session: the person is sent to the login page,
  // which says the password was reset, and logs in with the new one. Signing in
  // straight from a reset is what the OWASP Forgot Password guidance advises
  // against, and it leaves nothing to fail once the single-use link is spent.
  const redirectToLogin = (): void => {
    writeFlash(res, req, FLASH_KIND.PASSWORD_RESET);
    res.redirect(303, '/login');
  };

  // A link that already reset the password to the one submitted is a repeat (a
  // double submit, a back-button re-post): it takes the first outcome's redirect
  // and notice, and changes nothing. A different password is not a repeat and goes
  // on to meet the spent link's invalid-link answer. Checked before the captcha,
  // because a captcha token is good for one check and the repeat carries the one
  // its first submit spent. It tells only the link's holder that the link was
  // used, and does nothing.
  let firstCheck: Awaited<ReturnType<typeof identityAccessService.recognisesResetRepeat>> | undefined;
  try {
    firstCheck = await identityAccessService.recognisesResetRepeat(token, newPassword);
    if (firstCheck === 'repeat') {
      redirectToLogin();
      return;
    }

    const captcha = await identityAccessService.verifyHumanChallenge(parsed.data['cf-turnstile-response'], req.ip);
    if (!captcha) {
      renderRefused(CAPTCHA_FAILED_MESSAGE);
      return;
    }

    await identityAccessService.completePasswordReset(token, newPassword, confirmPassword);
    redirectToLogin();
  } catch (err) {
    // A submit overlapping its own twin found the link unspent above, then met
    // it used once the twin consumed it; that is the same repeat. Only that case
    // checks again, so a guess on an already-spent link is counted once.
    if (err instanceof ValidationError && firstCheck === 'link_unspent') {
      let secondCheck: Awaited<ReturnType<typeof identityAccessService.recognisesResetRepeat>>;
      try {
        secondCheck = await identityAccessService.recognisesResetRepeat(token, newPassword);
      } catch (checkErr) {
        next(checkErr);
        return;
      }
      if (secondCheck === 'repeat') {
        redirectToLogin();
        return;
      }
    }
    if (err instanceof ServiceUnavailableError) {
      renderServiceUnavailable(res);
      return;
    }
    if (err instanceof ResetLinkRefusedError) {
      renderLinkDead();
      return;
    }
    if (err instanceof ValidationError) {
      renderRefused(err.message);
      return;
    }
    next(err);
  }
}

export const authController = {
  getLogin,
  postLogin,
  getRegister,
  postRegister,
  getCheckEmail,
  getVerify,
  postVerifyResend,
  getPasswordForgot,
  postPasswordForgot,
  getPasswordReset,
  postPasswordReset,
  postLogout,
};
