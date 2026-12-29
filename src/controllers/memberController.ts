import { Request, Response, NextFunction } from 'express';
import { logger } from '../config/logger';
import { nextPendingWizardHref } from '../middleware/auth';
import { memberService, isVouchOutcome, PHOTO_SERVICE_UNAVAILABLE, ProfileEditInput, type ProfilePhoto, type VouchOutcome } from '../services/memberService';
import { outcomeNotice, type OutcomeNoticeView } from '../lib/outcomeNotice';
import { getDefaultAccountDeletionService } from '../services/accountDeletionService';
import { memberDataExportService } from '../services/memberDataExportService';
import { AVATAR_MAX_BYTES, AVATAR_TOO_LARGE_MESSAGE } from '../services/avatarService';
import { identityAccessService } from '../services/identityAccessService';
import { ImageProcessingError } from '../adapters/imageProcessingAdapter';
import { clearSessionCookie, issueSessionCookie } from '../lib/sessionCookie';
import { ConflictError, PhotoStorageUnavailableError, ProfilePhotoRefusedError, RateLimitedError, ServiceUnavailableError, ValidationError, NotFoundError } from '../services/serviceErrors';
import { paymentService } from '../services/paymentService';
import { PageViewModel } from '../types/page';
import { FLASH_KIND, writeFlash, readFlash, clearFlash } from '../lib/flashCookie';
import { renderInvalidRequest, renderNotFound, renderRateLimited, setRetryAfter } from '../lib/controllerErrors';
import { statusForPage } from '../lib/searchRefusal';
import { isAdminCaller, isOwnMemberRoute } from '../lib/routeOwnership';
import { readPhotoForm, type PhotoForm } from '../lib/coverPhotoForm';

interface MemberPasswordEditContent {
  memberKey: string;
  error?: string;
  fieldErrors?: Record<string, string>;
  success?: boolean;
}

import { isSafePath } from '../lib/safePath';
import { z } from 'zod';
import { parseFormBody, formText, formOptionalText, formList, formCheckbox } from '../lib/parseFormBody';

// The tier purchase button. Each field may instead arrive on the query string.
const purchaseTierForm = z.object({
  tier: formOptionalText('Membership tier'),
  returnTo: formOptionalText('The page to return to'),
});

const passwordEditForm = z.object({
  oldPassword: formText('Current password'),
  newPassword: formText('New password'),
  confirmPassword: formText('Confirm new password'),
});

// The account-deletion confirmation. A bare post without `confirmed` is someone
// who has not read the screen yet.
const deleteAccountForm = z.object({
  confirmed: formOptionalText('Confirmation'),
});

// The profile edit form. Each checkbox keeps the default it has always had
// when absent; the link inputs repeat, one label and one URL per slot.
const profileEditForm = z.object({
  bio: formText('Bio'),
  city: formText('City'),
  region: formText('State or province'),
  country: formText('Country'),
  phone: formText('Phone'),
  whatsapp: formText('WhatsApp'),
  emailVisibility: formOptionalText('Contact email visibility'),
  phoneVisible: formCheckbox('Show my phone to logged-in members', '0'),
  whatsappVisible: formCheckbox('Show my WhatsApp to logged-in members', '0'),
  searchable: formCheckbox('Allow other members to find me in member search', '0'),
  firstCompetitionYear: formText('First year of competition'),
  birthDay: formText('Day of birth'),
  birthMonth: formText('Month of birth'),
  birthYear: formText('Year of birth'),
  showCompetitiveResults: formCheckbox('Show competitive results on my public profile', '1'),
  showFirstCompetitionYear: formCheckbox('Show first competition year on my public profile', '0'),
  showGender: formCheckbox('Show my gender on my public profile', '0'),
  gender: formText('Gender'),
  link_label: formList('Link label'),
  link_url: formList('Link URL'),
});

function profileEditInput(fields: z.output<typeof profileEditForm>): ProfileEditInput {
  const { link_label: labels, link_url: urls, emailVisibility, ...rest } = fields;
  const links: Array<{ label: string; url: string }> = [];
  for (let i = 0; i < Math.max(labels.length, urls.length); i += 1) {
    links.push({ label: labels[i] ?? '', url: urls[i] ?? '' });
  }
  return { ...rest, emailVisibility: emailVisibility ?? 'private', links };
}

// What a refused profile edit hands back to the form: every field that arrived
// in a shape the form sends, read the same way a save reads it. The refused
// fields are left out and show as blank beside their messages.
function keptProfileInput(
  refusal: { fieldErrors: Record<string, string>; submitted: Partial<Record<string, string>>; submittedLists: Partial<Record<string, string[]>> },
): ProfileEditInput | undefined {
  const kept: Record<string, string | string[] | undefined> = { ...refusal.submitted, ...refusal.submittedLists };
  for (const key of Object.keys(refusal.fieldErrors)) delete kept[key];
  const reread = profileEditForm.safeParse(kept);
  return reread.success ? profileEditInput(reread.data) : undefined;
}

// The form sends about thirty text parts, and its longest value is a bio of a
// thousand characters. Room is left above both, so what a member typed is
// refused by the rule it breaks and never cut here.
const PROFILE_FORM_MAX_TEXT_FIELDS = 60;
const PROFILE_FORM_MAX_FIELD_BYTES = 100 * 1024;

// The photo a profile save carried. An untouched file input sends an empty part
// with no name, which is no photo.
function profilePhoto(req: Request, form: PhotoForm): ProfilePhoto | undefined {
  if (form.tooLarge) return { refusal: AVATAR_TOO_LARGE_MESSAGE };
  const file = form.files.find((f) => f.filename.length > 0 || f.buffer.length > 0);
  return file
    ? { buffer: file.buffer, filename: file.filename, uploaderIsAdmin: isAdminCaller(req) }
    : undefined;
}

// Every refusal hands back what was submitted, so the member fixes the one
// thing the message names without retyping the rest of the form.
async function saveProfileEdit(req: Request, res: Response, form: PhotoForm): Promise<void> {
  const memberKey = req.params.memberKey;
  const photo = profilePhoto(req, form);
  const photoWasChosen = photo !== undefined;
  const parsed = form.body
    ? parseFormBody(profileEditForm, form.body)
    : parseFormBody(profileEditForm, req.body);
  if (!parsed.ok) {
    res.status(422).render('members/profile-edit', memberService.getProfileEditPage(memberKey, {
      error: parsed.message,
      fieldErrors: parsed.fieldErrors,
      submitted: keptProfileInput(parsed),
      photoWasChosen,
    }));
    return;
  }
  const input = profileEditInput(parsed.data);
  try {
    await memberService.updateOwnProfile(memberKey, input, { kind: 'self' }, { photo });
  } catch (err) {
    if (err instanceof ProfilePhotoRefusedError) {
      if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
      res.status(err.retryAfterSeconds === undefined ? 422 : 429).render(
        'members/profile-edit',
        memberService.getProfileEditPage(memberKey, { avatarError: err.message, submitted: input }),
      );
      return;
    }
    if (err instanceof ValidationError || err instanceof RateLimitedError) {
      const limited = err instanceof RateLimitedError;
      if (limited && err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
      res.status(limited ? 429 : 422).render(
        'members/profile-edit',
        memberService.getProfileEditPage(memberKey, { error: err.message, submitted: input, photoWasChosen }),
      );
      return;
    }
    // The site itself is working, so the member keeps the page they filled in;
    // the error line is what raises the operator alarm.
    // Photo storage that did not answer has already written its own error line.
    if (err instanceof ImageProcessingError || err instanceof PhotoStorageUnavailableError) {
      if (err instanceof ImageProcessingError) {
        logger.error('avatar upload: image worker unavailable', { error: err.message, status: err.status });
      }
      res.status(422).render(
        'members/profile-edit',
        memberService.getProfileEditPage(memberKey, { avatarError: PHOTO_SERVICE_UNAVAILABLE, submitted: input }),
      );
      return;
    }
    throw err;
  }
  writeFlash(res, req, FLASH_KIND.PROFILE_UPDATED);
  res.redirect(303, `/members/${memberKey}`);
}

export const memberController = {
  /** GET /members/:memberKey: own profile, any member profile for a
   * member viewer, or the HoF/BAP public read-only exception for everyone
   * else (from any other profile a visitor is sent to log in). A profile page
   * exists only once its owner is a member: a prospective member is routed to
   * their next wizard task in place of their own page and of any
   * non-honoree's. An unknown, erased or pending slug
   * answers exactly as a real non-honoree's does: a signed-out visitor is sent
   * to sign in, and a signed-in viewer gets not-found. */
  getProfile(req: Request, res: Response, next: NextFunction): void {
    const memberKey = req.params.memberKey;

    if (isOwnMemberRoute(req)) {
      if (!req.isMember) {
        res.redirect(303, nextPendingWizardHref(req.user!.userId));
        return;
      }
      try {
        const flash = readFlash(req);
        let profileNotice: string | undefined;
        let clubActionNotice: OutcomeNoticeView | null | undefined;
        if (flash?.kind === FLASH_KIND.PROFILE_UPDATED) {
          profileNotice = flash.payload || 'Profile updated.';
          clearFlash(res, req);
        } else if (flash?.kind === FLASH_KIND.CLUB_ACTION || flash?.kind === FLASH_KIND.EVENT_ACTION) {
          // Leaving a club, swapping the primary, stepping down as co-leader,
          // parking or reactivating a club, and stepping down as an event
          // organizer all land here, so this page is the one that has to say
          // how they went. Cleared whatever the
          // payload turns out to be: a note left behind in the cookie surfaces
          // on the next club page the member opens, telling them something
          // happened there that happened somewhere else.
          clubActionNotice = outcomeNotice(flash.payload);
          clearFlash(res, req);
        }
        const query = typeof req.query.q === 'string' ? req.query.q : undefined;
        const vm = memberService.getOwnProfile(memberKey, {
          query,
          notice: profileNotice,
          clubActionNotice,
          ip: req.ip,
        });
        res.status(statusForPage(res, vm, 200)).render('members/profile', vm);
      } catch (err) {
        if (err instanceof NotFoundError) { renderNotFound(res); return; }
        next(err);
      }
      return;
    }

    try {
      // The vouch the viewer has just given, if they came here from one. The
      // payload is whatever was in the cookie, so it is narrowed before the
      // service is asked to turn it into a sentence.
      const flash = readFlash(req);
      let vouchOutcome: VouchOutcome | undefined;
      if (flash?.kind === FLASH_KIND.VOUCH_RESULT) {
        vouchOutcome =
          flash.payload && isVouchOutcome(flash.payload) ? flash.payload : undefined;
        clearFlash(res, req);
      }
      // The viewer's member id decides only whether this page offers them the
      // vouch.
      const publicVm = memberService.getMemberProfilePage(
        memberKey,
        {
          authenticated: req.isMember,
          memberId: req.user?.userId ?? null,
        },
        vouchOutcome ? { vouchOutcome } : undefined,
      );
      if (publicVm) {
        res.render('members/public-profile', publicVm);
        return;
      }
    } catch (err) {
      // An unknown address falls through to the answers below, the same ones a
      // hidden profile gets, so the response never says whether an address
      // belongs to anyone.
      if (!(err instanceof NotFoundError)) {
        next(err);
        return;
      }
    }

    if (!req.isAuthenticated) {
      res.redirect(302, `/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
      return;
    }

    // Someone still signing up can open an honoree's profile, as any visitor
    // can. From every other address they go to their next step.
    if (!req.isMember) {
      res.redirect(303, nextPendingWizardHref(req.user!.userId));
      return;
    }

    renderNotFound(res);
  },

  /** GET /members/:memberKey/edit */
  getProfileEdit(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    try {
      const vm = memberService.getProfileEditPage(req.params.memberKey);
      res.render('members/profile-edit', vm);
    } catch (err) {
      if (err instanceof NotFoundError) { renderNotFound(res); return; }
      next(err);
    }
  },

  /** GET /members/:memberKey/download
   *  The signed-in member's own data, built and returned in this response. A
   *  read: it writes nothing, so a repeat or a prefetch is harmless. */
  getDataExportDownload(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) { renderNotFound(res); return; }
    try {
      const out = memberDataExportService.getExportBody(req.user!.userId);
      res.setHeader('Content-Type', `${out.contentType}; charset=utf-8`);
      res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
      res.send(out.body);
    } catch (err) {
      if (err instanceof NotFoundError) { renderNotFound(res); return; }
      next(err);
    }
  },

  /** GET /members/:memberKey/delete */
  getDeleteAccount(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) { renderNotFound(res); return; }
    try {
      res.render('members/delete-account', memberService.getAccountDeletionPage(req.params.memberKey));
    } catch (err) {
      if (err instanceof NotFoundError) { renderNotFound(res); return; }
      next(err);
    }
  },

  /** POST /members/:memberKey/delete */
  async postDeleteAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (!isOwnMemberRoute(req)) { renderNotFound(res); return; }
    const memberKey = req.params.memberKey;
    const parsed = parseFormBody(deleteAccountForm, req.body);
    if (!parsed.ok) {
      res.status(422).render('members/delete-account', memberService.getAccountDeletionPage(memberKey, {
        refusal: parsed.message,
      }));
      return;
    }
    // The confirmation screen posts back to itself carrying the hidden field, so
    // a bare POST is someone who has not read it yet and gets it now.
    if (parsed.data.confirmed !== '1') {
      res.render('members/delete-account', memberService.getAccountDeletionPage(memberKey));
      return;
    }
    try {
      const result = await getDefaultAccountDeletionService().requestAccountDeletion({
        memberId: req.user!.userId,
      });
      // A deletion that already landed (two overlapping submits) is the same
      // outcome as the first, so it gets the same done page.
      if (result.status !== 'deleted' && result.status !== 'already_deleted') {
        res.status(422).render(
          'members/delete-account',
          memberService.getAccountDeletionPage(memberKey, { notice: result.status === 'not_found' ? 'already_deleted' : result.status }),
        );
        return;
      }
      // No redirect and no flash: every member page now answers not-found for
      // this visitor, so there is nowhere to send them. The cookie goes first so
      // the browser is not left holding a session for an account that is gone.
      clearSessionCookie(res, req);
      res.render('members/delete-account-done', memberService.getAccountDeletionDonePage(result.graceDays));
    } catch (err) {
      if (err instanceof NotFoundError) { renderNotFound(res); return; }
      if (err instanceof RateLimitedError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        renderRateLimited(res, { title: 'Too Many Attempts' });
        return;
      }
      next(err);
    }
  },

  /** POST /members/:memberKey/edit, the one save of the profile, its photo
   *  included. A post with no photo part may also arrive urlencoded. */
  postProfileEdit(req: Request, res: Response, next: NextFunction): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    readPhotoForm(
      req,
      {
        field: 'avatar',
        maxBytes: AVATAR_MAX_BYTES,
        maxTextFields: PROFILE_FORM_MAX_TEXT_FIELDS,
        maxTextFieldBytes: PROFILE_FORM_MAX_FIELD_BYTES,
      },
      (form) => { saveProfileEdit(req, res, form).catch(next); },
      next,
    );
  },

  /** GET /members/:memberKey/edit/password, password-change form (own profile only). */
  getPasswordEdit(req: Request, res: Response): void {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    // The change redirects here, so this page is the one that reports it.
    const flash = readFlash(req);
    const success = flash?.kind === FLASH_KIND.PASSWORD_CHANGED;
    if (success) clearFlash(res, req);
    res.render('members/password-edit', {
      seo:  { title: 'Change Password' },
      page: { sectionKey: 'members', pageKey: 'member_password', title: 'Change Password' },
      navigation: {
        contextLinks: [{ label: 'Back to My Profile', href: `/members/${req.params.memberKey}` }],
      },
      content: { memberKey: req.params.memberKey, success },
    } satisfies PageViewModel<MemberPasswordEditContent>);
  },

  /** POST /members/:memberKey/edit/password, apply password change. */
  async postPasswordEdit(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (!isOwnMemberRoute(req)) {
      renderNotFound(res);
      return;
    }
    const memberId = req.user!.userId;

    const renderForm = (opts: { error: string; status: number; fieldErrors?: Record<string, string> }) => {
      res.status(opts.status).render('members/password-edit', {
        seo:  { title: 'Change Password' },
        page: { sectionKey: 'members', pageKey: 'member_password', title: 'Change Password' },
        navigation: {
          contextLinks: [{ label: 'Back to My Profile', href: `/members/${req.params.memberKey}` }],
        },
        content: { error: opts.error, fieldErrors: opts.fieldErrors, memberKey: req.params.memberKey },
      } satisfies PageViewModel<MemberPasswordEditContent>);
    };

    const parsed = parseFormBody(passwordEditForm, req.body);
    if (!parsed.ok) {
      renderForm({ error: parsed.message, status: 422, fieldErrors: parsed.fieldErrors });
      return;
    }
    const { oldPassword, newPassword, confirmPassword } = parsed.data;

    try {
      const result = await identityAccessService.changePassword(memberId, oldPassword, newPassword, confirmPassword);
      // Set the replacement session cookie so this browser stays signed in. The
      // service signed it before committing the change, so by the time we get
      // here the token is guaranteed to exist and to carry the new version.
      // Other devices, still on the old version, are rejected by the auth
      // middleware's per-request check. A re-post of a change that already
      // landed changes nothing and needs no new cookie, unless it overlapped
      // the change itself: then it carries the session for the version the
      // change committed, because the browser may keep this response's cookies
      // rather than the change's.
      if (result.sessionJwt) issueSessionCookie(res, result.sessionJwt, req, { archiveAccess: req.isMember });
      writeFlash(res, req, FLASH_KIND.PASSWORD_CHANGED);
      res.redirect(303, `/members/${encodeURIComponent(req.params.memberKey)}/edit/password`);
    } catch (err) {
      if (err instanceof RateLimitedError) {
        if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
        renderForm({ error: err.message, status: 429 });
        return;
      }
      if (err instanceof ValidationError) {
        renderForm({ error: err.message, status: 422 });
        return;
      }
      if (err instanceof ConflictError) {
        // Another session changed this member's password first, so the change
        // was abandoned rather than applied on top of an unknown current state.
        renderForm({ error: err.message, status: 422 });
        return;
      }
      if (err instanceof ServiceUnavailableError) {
        // A dependency the change depends on (session signing, the notification
        // outbox) was unavailable, so nothing was committed. The member is still
        // signed in on their old password and can simply try again.
        setRetryAfter(res);
        renderForm({
          error:
            'We could not complete the password change, so your password was not changed and you are still signed in. Please try again in a moment.',
          status: 503,
        });
        return;
      }
      next(err);
    }
  },

  async postPurchaseTier(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (!isOwnMemberRoute(req)) { renderNotFound(res); return; }
    const parsed = parseFormBody(purchaseTierForm, req.body);
    if (!parsed.ok) {
      // The purchase form is a single button carrying hidden fields, so there
      // is nothing typed to keep: the generic page names what was refused.
      renderInvalidRequest(res, { title: parsed.message });
      return;
    }
    const queryTier = typeof req.query.tier === 'string' ? req.query.tier : '';
    const tier = parsed.data.tier ?? queryTier;
    const rawReturnTo =
      parsed.data.returnTo !== undefined ? parsed.data.returnTo
      : typeof req.query.returnTo === 'string' ? req.query.returnTo
      : '';
    const returnTo = isSafePath(rawReturnTo) ? rawReturnTo : `/members/${req.params.memberKey}`;
    try {
      const result = await paymentService.startMembershipPurchase(
        req.user!.userId,
        tier,
        returnTo,
      );
      res.redirect(303, result.redirectUrl);
    } catch (err) {
      // ConflictError covers an already-pending membership purchase: an
      // ordinary user state, not a server fault, so it renders as 422
      // instead of falling through to the 500 handler. So does a checkout that
      // cannot open, because purchases are paused or the payment provider does
      // not answer: the site itself is working, and the page says what is not.
      if (err instanceof ValidationError || err instanceof ConflictError || err instanceof ServiceUnavailableError) {
        renderInvalidRequest(res, { title: err.message });
        return;
      }
      if (err instanceof RateLimitedError) {
        if (err.retryAfterSeconds) {
          res.setHeader('Retry-After', String(err.retryAfterSeconds));
        }
        renderRateLimited(res, { title: 'Too Many Attempts', detail: err.message });
        return;
      }
      next(err);
    }
  },
};
