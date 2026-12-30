import express, { Router, type RequestHandler } from 'express';
import { renderNotFound } from '../lib/controllerErrors';
import { LEGACY_REDIRECT_PATHS, LEGACY_SECTION_PATTERNS } from '../lib/legacyRedirects';
import { paymentController } from '../controllers/paymentController';
import { config } from '../config/env';
import { homeController } from '../controllers/homeController';
import { clubController } from '../controllers/clubController';
import { mediaController } from '../controllers/mediaController';
import { mediaFlagController } from '../controllers/mediaFlagController';
import { eventController } from '../controllers/eventController';
import { newsController } from '../controllers/newsController';
import { blogController } from '../controllers/blogController';
import { historyController } from '../controllers/historyController';
import { memberController } from '../controllers/memberController';
import { memberGalleryController } from '../controllers/memberGalleryController';
import { memberMediaUploadController } from '../controllers/memberMediaUploadController';
import { memberMediaEditController } from '../controllers/memberMediaEditController';
import { claimController } from '../controllers/claimController';
import { contactRequestController } from '../controllers/contactRequestController';
import { problemReportController } from '../controllers/problemReportController';
import { memberQuestionController } from '../controllers/memberQuestionController';
import { authController } from '../controllers/authController';
import { memberOnboardingController } from '../controllers/memberOnboardingController';
import { emailPreferenceController } from '../controllers/emailPreferenceController';
import { memberAnnounceController } from '../controllers/memberAnnounceController';
import { memberPostController } from '../controllers/memberPostController';
import { memberVouchController } from '../controllers/memberVouchController';
import { UNSUBSCRIBE_PATH } from '../services/communicationService';
import { hofController } from '../controllers/hofController';
import { bapController } from '../controllers/bapController';
import { freestyleController } from '../controllers/freestyleController';
import { consecutivesController } from '../controllers/consecutivesController';
import { netController } from '../controllers/netController';
import { xSquareController } from '../controllers/xSquareController';
import { golfController } from '../controllers/golfController';
import { sidelineController } from '../controllers/sidelineController';
import { rulesController } from '../controllers/rulesController';
import { ifpaController } from '../controllers/ifpaController';
import { officialRosterController } from '../controllers/officialRosterController';
import { legalController } from '../controllers/legalController';
import { equipmentController } from '../controllers/equipmentController';
import { tagSuggestController } from '../controllers/tagSuggestController';
import { requireAuth, requireMember, requireWizardOpen } from '../middleware/auth';
import { requireTier1Benefits, requireMayCreateClub, requireTier2Plus } from '../middleware/requireTier';

export const publicRouter = Router();
// Membership is an authorization level: an account is pending until every
// onboarding task completes, and a pending registrant holds a session but no
// member authorization. Every member-capability route below carries
// requireMember, which routes a pending request to its next wizard task; bare
// requireAuth appears only on the wizard's own routes and the historical-record
// claim routes, because claiming is part of finishing onboarding. A conformance
// test pins that split.

// Old footbag.org addresses: the cited list, then the old sections. Registered
// first so an old address such as /rules/chapter/400 or /clubs/show/nyfa
// redirects before a parameter route below could capture it.
publicRouter.get([...LEGACY_REDIRECT_PATHS], homeController.legacyRedirect);
publicRouter.get([...LEGACY_SECTION_PATTERNS], homeController.legacyRedirect);
publicRouter.get('/',      homeController.home);
// Login-gated hop to the archive landing page, or to a specific archive page
// named by ?to=, for deployments where the archive edge cannot share the
// platform session cookie.
publicRouter.get('/archive', requireMember, homeController.archiveRedirect);
publicRouter.get('/forum',   homeController.forumRedirect);
publicRouter.get('/clubs',                  clubController.index);
publicRouter.post('/clubs/make-primary',    requireMember, clubController.postMakePrimary);
publicRouter.get('/clubs/create',           requireMember, requireMayCreateClub(), clubController.getCreate);
publicRouter.post('/clubs/create',          requireMember, requireMayCreateClub(), clubController.postCreate);
publicRouter.get('/clubs/:key',             clubController.byKey);
publicRouter.post('/clubs/:key/join',           requireMember, clubController.postJoin);
publicRouter.post('/clubs/:key/leave',          requireMember, clubController.postLeave);
publicRouter.post('/clubs/:key/volunteer',      requireMember, requireTier1Benefits(), clubController.postVolunteer);
publicRouter.post('/clubs/:key/report',          requireMember, requireTier1Benefits(), clubController.postReport);
publicRouter.post('/clubs/:key/report/withdraw', requireMember, clubController.postWithdrawReport);
publicRouter.post('/clubs/:key/step-down',      requireMember, clubController.postStepDown);
publicRouter.post('/clubs/:key/mark-inactive',  requireMember, clubController.postMarkInactive);
publicRouter.post('/clubs/:key/reactivate',     requireMember, clubController.postReactivate);
publicRouter.post('/clubs/:key/content/edit',    requireMember, clubController.postContentEdit);
publicRouter.post('/clubs/:key/cover-photo',        requireMember, requireTier1Benefits('media'), clubController.postCoverPhoto);
publicRouter.post('/clubs/:key/cover-photo/remove', requireMember, clubController.postRemoveCoverPhoto);
publicRouter.get('/tags/suggest',       tagSuggestController.suggest);
publicRouter.get('/media',              mediaController.hub);
// IMPORTANT: /media/browse is a literal sub-route and MUST be registered
// before /media/:galleryId. Without this ordering, "browse" would be
// captured as the :galleryId param and the browse page would 404 through
// the named-gallery NotFound branch.
publicRouter.get('/media/browse',       mediaController.browse);
// Literal sub-route; like /media/browse it MUST precede /media/:galleryId.
publicRouter.get('/media/freestyle-tutorials', mediaController.freestyleTutorials);
// Literal sub-route; like /media/browse it MUST precede /media/:galleryId so
// the member-galleries list page is not captured as a gallery id.
publicRouter.get('/media/member-galleries', mediaController.memberGalleries);
// Literal sub-route; like /media/browse it MUST precede /media/:galleryId so
// the curated-galleries list page is not captured as a gallery id.
publicRouter.get('/media/curated-galleries', mediaController.curatedGalleries);
// Standalone item viewer reached from any tag-query surface (browse, profile,
// teaching). It shares the two-segment depth of /media/:galleryId/:mediaId, so
// it MUST be registered before that route or "item" is captured as a galleryId.
publicRouter.get('/media/item/:mediaId',    mediaController.mediaItem);
// Reporting an item for moderation. Behind the Tier 1 benefits gate the story
// sets, with the same predicate re-checked in the service. Visibility never
// changes here: only an administrator's decision moves an item.
publicRouter.post('/media/item/:mediaId/flag', requireMember, requireTier1Benefits('media'), mediaFlagController.submit);
publicRouter.get('/media/:galleryId',    mediaController.namedGallery);
// Two-segment item-detail page within a named gallery; distinct depth from the
// single-segment routes above, so ordering against them does not matter.
publicRouter.get('/media/:galleryId/:mediaId', mediaController.namedGalleryItem);
publicRouter.get('/hof',   hofController.index);
publicRouter.get('/bap',   bapController.index);

// IMPORTANT: literal sub-routes registered before param routes (/freestyle/tricks/:slug)
// and before /freestyle itself.
publicRouter.get('/freestyle/records',     freestyleController.records);
// Trick search. The suggest endpoint backs the typeahead; the page is the
// no-JS fallback. Both are literal paths registered ahead of /freestyle/tricks/:slug.
publicRouter.get('/freestyle/search/suggest', freestyleController.searchSuggest);
publicRouter.get('/freestyle/search',         freestyleController.search);
// Freestyle Media section; built by mediaService and also reached from the
// /media hub's Freestyle card, so both surfaces share one structure.
publicRouter.get('/freestyle/media',       mediaController.freestyleMedia);
publicRouter.get('/freestyle/competition',   freestyleController.competition);
publicRouter.get('/freestyle/partnerships',  freestyleController.partnerships);
publicRouter.get('/freestyle/history',     freestyleController.history);
publicRouter.get('/freestyle/about',       freestyleController.aboutMoved);
publicRouter.get('/freestyle/add-analysis', freestyleController.addAnalysis);
publicRouter.get('/freestyle/combo-analysis', freestyleController.comboAnalysis);
// /freestyle/sets is the one set page: the set list, how sets are built, the
// uptime ladders and Holden's compilation. Per-set detail pages live at
// /freestyle/sets/:slug.
publicRouter.get('/freestyle/sets/:slug',     freestyleController.setDetail);
publicRouter.get('/freestyle/sets',           freestyleController.setsEncyclopedia);
// Three distinct reference resources: /freestyle/tricks finds tricks,
// /freestyle/glossary looks up
// terminology (the A–Z list), /freestyle/concepts explains concepts in depth
// (the chapter-based reference; every #term-/#section- deep link lands here).
publicRouter.get('/freestyle/glossary',    freestyleController.glossary);
publicRouter.get('/freestyle/concepts',    freestyleController.concepts);
publicRouter.get('/freestyle/notation-article', freestyleController.notationArticle);
publicRouter.get('/freestyle/operators',   freestyleController.operators);
publicRouter.get('/freestyle/emerging-vocabulary', freestyleController.observational);
publicRouter.get('/freestyle/observational', freestyleController.observationalMoved);
publicRouter.get('/freestyle/tricks',      freestyleController.tricksIndex);
publicRouter.get('/freestyle/by-the-numbers', freestyleController.byTheNumbers);
// Novice entry page: the landing "Start here" CTA destination, ending with the
// six next-step lessons.
publicRouter.get('/freestyle/start',       freestyleController.start);
publicRouter.get('/freestyle/modifier/:slug', freestyleController.modifierFamily);
// Family detail pages: first-class Family Parents only (anything else 404s
// in the service). The dictionary's By-family browse is the family index; the
// bare /freestyle/families path has no page.
publicRouter.get('/freestyle/families/:slug', freestyleController.familyDetail);
// Canonical per-ADD-tier dictionary view: /freestyle/tricks/5 is the 5-ADD
// browse view. It registers ahead of the :slug route, so a documented tier
// always wins. No trick slug is all digits (the digit-led ones like
// 2_bag_juggling carry a non-digit suffix), but an alias can be, so a number
// with no documented tier falls through to :slug.
publicRouter.get('/freestyle/tricks/:add(\\d+)', freestyleController.tricksByAdd);
publicRouter.get('/freestyle/tricks/:slug', freestyleController.trick);
publicRouter.get('/freestyle',             freestyleController.landing);


publicRouter.get('/net',                  netController.homePage);

publicRouter.get('/x-square',              xSquareController.landing);
publicRouter.get('/golf',                  golfController.landing);
publicRouter.get('/consecutives',          consecutivesController.landing);
publicRouter.get('/sideline',              sidelineController.landing);

publicRouter.get('/rules',                                          rulesController.index);publicRouter.get('/rules/:categorySlug/:ruleSlug',                  rulesController.detail);

publicRouter.get('/ifpa',           ifpaController.index);
// IMPORTANT: /ifpa/roster MUST be registered before /ifpa/:docSlug. Express
// matches routes in registration order, so without this the literal segment
// "roster" is captured as :docSlug and 404s as an unknown governance document.
//
// The tier gate is the IFPA membership rules' own grant: Tier 2 (IFPA
// Organizer Member) and above may access the roster for official IFPA event
// and organizer purposes. Granting the site administrator role also grants
// Tier 2 to a member holding less, and the tier check passes every
// administrator, so this one gate serves administrators, directors and
// organizers.
publicRouter.get('/ifpa/roster',    requireMember, requireTier2Plus(), officialRosterController.index);
publicRouter.get('/ifpa/:docSlug',  ifpaController.detail);

// IMPORTANT: /events/year/:year MUST be registered before /events/:eventKey.
// Express matches routes in registration order. Without this ordering,
// the literal segment "year" would be captured as the :eventKey param,
// which would fail PUBLIC_EVENT_KEY_PATTERN validation and return 404
// instead of routing to the year archive page.
// /events/create is a literal segment too, so it and its two forms also
// precede /events/:eventKey. Free or sanctioned is chosen first, on the page
// at /events/create, and each kind has its own form.
publicRouter.get('/events',              eventController.landing);
publicRouter.get('/events/year/:year',   eventController.year);
publicRouter.get('/events/create',       requireMember, requireTier1Benefits('event'), eventController.getCreate);
publicRouter.get('/events/create/free',  requireMember, requireTier1Benefits('event'), eventController.getCreateForm('free'));
publicRouter.post('/events/create/free', requireMember, requireTier1Benefits('event'), eventController.postCreateForm('free'));
publicRouter.get('/events/create/sanctioned',  requireMember, requireTier2Plus(), eventController.getCreateForm('sanctioned'));
publicRouter.post('/events/create/sanctioned', requireMember, requireTier2Plus(), eventController.postCreateForm('sanctioned'));
publicRouter.get('/events/:eventKey',    eventController.event);
// An organizer's own surfaces. Whether the member organizes the event is the
// service's check, answered as not-found for anyone who does not.
publicRouter.get('/events/:eventKey/manage',                         requireMember, eventController.getManage);
publicRouter.post('/events/:eventKey/edit',                          requireMember, eventController.postEdit);
publicRouter.post('/events/:eventKey/cover-photo',                   requireMember, requireTier1Benefits('media'), eventController.postCoverPhoto);
publicRouter.post('/events/:eventKey/cover-photo/remove',            requireMember, eventController.postRemoveCoverPhoto);
publicRouter.post('/events/:eventKey/divisions',                     requireMember, eventController.postDivision);
publicRouter.post('/events/:eventKey/divisions/:divisionId/remove',  requireMember, eventController.postRemoveDivision);
publicRouter.post('/events/:eventKey/organizers',                    requireMember, eventController.postAddOrganizer);
publicRouter.post('/events/:eventKey/organizers/remove',             requireMember, eventController.postRemoveOrganizer);
publicRouter.post('/events/:eventKey/step-down',                     requireMember, eventController.postStepDown);
publicRouter.post('/events/:eventKey/registration-status',           requireMember, eventController.postRegistrationStatus);
publicRouter.post('/events/:eventKey/close-registration',            requireMember, eventController.postCloseRegistration);
publicRouter.post('/events/:eventKey/cancel',                        requireMember, eventController.postCancelEvent);
publicRouter.post('/events/:eventKey/delete',                        requireMember, eventController.postDeleteEvent);
publicRouter.get('/events/:eventKey/participants',                   requireMember, eventController.getParticipants);
publicRouter.get('/events/:eventKey/participants/add',               requireMember, eventController.getAddEntrant);
publicRouter.post('/events/:eventKey/participants/add',              requireMember, eventController.postAddEntrant);
publicRouter.get('/events/:eventKey/participants/:registrationId/edit',  requireMember, eventController.getEditEntry);
publicRouter.post('/events/:eventKey/participants/:registrationId/edit', requireMember, eventController.postEditEntry);
publicRouter.get('/events/:eventKey/participants.csv',               requireMember, eventController.getParticipantsCsv);
publicRouter.post('/events/:eventKey/registrations/:registrationId/cancel', requireMember, eventController.postCancelRegistration);
publicRouter.get('/events/:eventKey/summary',                        requireMember, eventController.getSummary);
publicRouter.get('/events/:eventKey/check-in-sheet',                 requireMember, eventController.getCheckInSheet);
publicRouter.get('/events/:eventKey/results',                        requireMember, eventController.getResults);
publicRouter.get('/events/:eventKey/results/template.csv',           requireMember, eventController.getResultsTemplate);
publicRouter.get('/events/:eventKey/results/exception',              requireMember, eventController.getResultsException);
publicRouter.post('/events/:eventKey/results/exception',             requireMember, eventController.postResultsException);
publicRouter.post('/events/:eventKey/results/preview',              requireMember, eventController.postResultsPreview);
publicRouter.post('/events/:eventKey/results',                       requireMember, eventController.postResults);
publicRouter.get('/events/:eventKey/not-held',                       requireMember, eventController.getNotHeld);
publicRouter.post('/events/:eventKey/not-held',                      requireMember, eventController.postNotHeld);
publicRouter.get('/events/:eventKey/attendance',                    requireMember, eventController.getAttendance);
publicRouter.post('/events/:eventKey/attendance',                    requireMember, eventController.postAttendance);
publicRouter.get('/events/:eventKey/email',                          requireMember, eventController.getEmail);
publicRouter.post('/events/:eventKey/email',                         requireMember, eventController.postEmail);
publicRouter.get('/events/:eventKey/sanction',                       requireMember, eventController.getSanction);
publicRouter.post('/events/:eventKey/sanction',                      requireMember, eventController.postSanction);
// A member's own registration, open to any signed-in member of any tier.
publicRouter.get('/events/:eventKey/register',                       requireMember, eventController.getRegister);
publicRouter.post('/events/:eventKey/register',                      requireMember, eventController.postRegister);
publicRouter.post('/events/:eventKey/withdraw',                      requireMember, eventController.postWithdraw);
publicRouter.get('/events/:eventKey/registration/partner',           requireMember, eventController.getPartner);
publicRouter.post('/events/:eventKey/registration/partner',          requireMember, eventController.postPartner);

// The news feed. /news/year/:year precedes /news/:address, so the literal
// segment "year" is never taken for an item's address.
publicRouter.get('/news',             newsController.index);
publicRouter.get('/news/year/:year',  newsController.year);
publicRouter.get('/news/:address',    newsController.item);

// The blog. /blog/year/:year precedes /blog/:author/:address, so a year
// page is never taken for an author's post.
publicRouter.get('/blog',             blogController.index);
publicRouter.get('/blog/year/:year',  blogController.year);
publicRouter.get('/blog/:author/:address', blogController.post);

// HP-only self-serve claim (scenarios D and E). Every claim flow, this one
// included, belongs to the onboarding wizard at /register/wizard/legacy_claim:
// the wizard's HP-card deep-link is the only way in here, no browse page offers
// a claim control, and both handlers send anyone who has finished onboarding to
// the admin link request instead.
publicRouter.get('/history/:personId/claim',         requireAuth, claimController.getClaimHp);
publicRouter.post('/history/:personId/claim/confirm', requireAuth, claimController.postClaimHpConfirm);
publicRouter.get('/history/:personId',   historyController.detail);

// The /members/:memberKey tree has no /:section catch-all: every member page is
// a literal segment, so an unrecognized /members/<a>/<b> URL (an old site's
// member-profile link out of pre-cutover mail, a mistyped path) reaches the
// not-found page signed in or not, and never a sign-in form implying the page
// exists.
publicRouter.get('/members/:memberKey',             memberController.getProfile);
publicRouter.get('/members/:memberKey/edit',          requireMember, memberController.getProfileEdit);
publicRouter.post('/members/:memberKey/edit',         requireMember, memberController.postProfileEdit);
publicRouter.get('/members/:memberKey/edit/password', requireMember, memberController.getPasswordEdit);
publicRouter.post('/members/:memberKey/edit/password',requireMember, memberController.postPasswordEdit);
publicRouter.get('/members/:memberKey/download',      requireMember, memberController.getDataExportDownload);
publicRouter.get('/members/:memberKey/delete',        requireMember, memberController.getDeleteAccount);
publicRouter.post('/members/:memberKey/delete',       requireMember, memberController.postDeleteAccount);
publicRouter.post('/members/:memberKey/purchase-tier', requireMember, memberController.postPurchaseTier);
// The Active Player vouch, and the one route under this prefix whose member key
// is somebody else: the path names the member being vouched for, the signed-in
// member is the voucher, and the handler's ownership check is inverted because
// of it. The tier gate sits beside the member gate, as it does for the
// organizer announcement below.
publicRouter.post('/members/:memberKey/vouch', requireMember, requireTier2Plus(), memberVouchController.postVouch);
publicRouter.get('/members/:memberKey/payments',       requireMember, paymentController.getPaymentHistory);
publicRouter.get('/members/:memberKey/recurring-donations/:stripeSubscriptionId/cancel',
  requireMember, paymentController.getCancelRecurringDonation);
publicRouter.post('/members/:memberKey/recurring-donations/:stripeSubscriptionId/cancel',
  requireMember, paymentController.postCancelRecurringDonation);
// The community announcement an organizer-tier member sends. The tier gate sits
// beside the member gate; ownership of the member key is checked in the handler.
publicRouter.get('/members/:memberKey/announce',  requireMember, requireTier2Plus(), memberAnnounceController.getForm);
publicRouter.post('/members/:memberKey/announce', requireMember, requireTier2Plus(), memberAnnounceController.postSend);
// Withdrawing takes no tier: a member who lost theirs can still pull back what
// is waiting.
publicRouter.post('/members/:memberKey/announce/withdraw', requireMember, memberAnnounceController.postWithdraw);
// The member's own posts. The list stays open to every owner, as the gallery
// list does, and tells a member who lost their tier why it offers no edits;
// the edit form carries the gate.
publicRouter.get('/members/:memberKey/posts',                 requireMember, memberPostController.getList);
publicRouter.get('/members/:memberKey/posts/:postId/edit',    requireMember, requireTier2Plus(), memberPostController.getEdit);
publicRouter.post('/members/:memberKey/posts/:postId/edit',   requireMember, requireTier2Plus(), memberPostController.postUpdate);
// The member's own mailing choices. The signed-in member is who the write acts
// on; the path's member key must be theirs, and a mismatch is a 404.
publicRouter.get('/members/:memberKey/email-preferences',  requireMember, emailPreferenceController.getSubscriptions);
publicRouter.post('/members/:memberKey/email-preferences', requireMember, emailPreferenceController.postSubscription);
publicRouter.post('/members/:memberKey/email-preferences/recover', requireMember, emailPreferenceController.postRecover);
publicRouter.get('/members/:memberKey/contact-admin',  requireMember, contactRequestController.getForm);
publicRouter.post('/members/:memberKey/contact-admin', requireMember, contactRequestController.postSubmit);
// A member's report of a website problem. Not member-keyed: every page's footer
// links here, signed in or not, and a signed-out visitor is sent to log in and
// brought back to the form.
publicRouter.get('/report-problem',  requireMember, problemReportController.getForm);
publicRouter.post('/report-problem', requireMember, problemReportController.postSubmit);
// The other direction: questions an administrator has put to this member.
publicRouter.get('/members/:memberKey/questions', requireMember, memberQuestionController.index);
publicRouter.post('/members/:memberKey/questions/:messageId/answer',
  requireMember, memberQuestionController.answer);

// Owner-only named-gallery management: list, edit and delete. A gallery is
// created on the Share Media form below, by naming a set of hashtags. The
// literal `edit`/`delete` sub-paths sit at a deeper level than `:id` so are
// unambiguous. A non-owner gets the 404 (anti-enumeration), on the edit routes
// once past the tier gate. The tier gate reads only the viewer's own tier, so
// it answers the same way whoever owns the address and reveals nothing about
// which members exist.
// The list and the delete stay open to every owner: a member whose benefits
// lapsed keeps the read of what they own and can take it down, and it is the
// list that tells them what they no longer hold. The edit form carries the
// gate, so no member is handed a form that will refuse the submission.
publicRouter.get('/members/:memberKey/galleries',                requireMember, memberGalleryController.getList);
publicRouter.get('/members/:memberKey/galleries/:id/edit',       requireMember, requireTier1Benefits('media'), memberGalleryController.getEdit);
publicRouter.post('/members/:memberKey/galleries/:id/edit',      requireMember, requireTier1Benefits('media'), memberGalleryController.postUpdate);
publicRouter.get('/members/:memberKey/galleries/:id/delete',     requireMember, memberGalleryController.getDeleteConfirm);
publicRouter.post('/members/:memberKey/galleries/:id/delete',   requireMember, memberGalleryController.postDelete);

// Owner-only Share Media form: photos or a video link, one set of hashtags,
// and optionally a gallery named from them. Same anti-enumeration 404 pattern
// as the gallery routes above. POST is multipart/form-data (read in memory
// in the controller); the service layer auto-applies #by_<slug> as the
// uploader tag and materializes the per-member Personal Gallery on
// first upload. Defense in depth behind the gate:
// curatorMediaService.assertTier1Benefits enforces the same predicate at
// upload time.
publicRouter.get('/members/:memberKey/media/upload',  requireMember, requireTier1Benefits('media'), memberMediaUploadController.getUpload);
publicRouter.post('/members/:memberKey/media/upload', requireMember, requireTier1Benefits('media'), memberMediaUploadController.postUpload);

// Per-item edit (caption + tags + external URL) and permanent delete.
// MUST be registered after /media/upload so the literal `upload` segment
// wins on POST. Defense in depth against a route-ordering regression: the
// literal segment is refused with a 404 rather than read as a media id.
const refuseUploadAsMediaId: RequestHandler = (req, res, next) => {
  if (req.params.mediaId === 'upload') { renderNotFound(res); return; }
  next();
};
publicRouter.get('/members/:memberKey/media/:mediaId/edit',  requireMember, requireTier1Benefits('media'), refuseUploadAsMediaId, memberMediaEditController.getEdit);
publicRouter.post('/members/:memberKey/media/:mediaId/edit', requireMember, requireTier1Benefits('media'), refuseUploadAsMediaId, memberMediaEditController.postUpdate);
// Deleting needs only ownership, which the controller and service check: a
// member whose benefits lapsed can still take their own item down.
publicRouter.get('/members/:memberKey/media/:mediaId/delete',  requireMember, refuseUploadAsMediaId, memberMediaEditController.getDeleteConfirm);
publicRouter.post('/members/:memberKey/media/:mediaId/delete', requireMember, refuseUploadAsMediaId, memberMediaEditController.postDelete);

publicRouter.get('/legal',      legalController.index);
publicRouter.get('/community-standards', legalController.communityStandards);
publicRouter.get('/equipment',  equipmentController.index);
publicRouter.get('/equipment/patterns', equipmentController.patterns);

publicRouter.get('/login',      authController.getLogin);
publicRouter.post('/login',     authController.postLogin);
publicRouter.get('/register',               authController.getRegister);
publicRouter.post('/register',              authController.postRegister);
publicRouter.get('/register/check-email',   authController.getCheckEmail);
publicRouter.get('/verify',                 authController.getVerify);
publicRouter.post('/verify/resend',         authController.postVerifyResend);


// Onboarding wizard. Per-action sub-paths land before the catch-all
// `:taskType` routes so literal segments (none, claim, decline, submit) are not
// captured as :taskType. Order matters: Express matches in registration order.
// Every task exit is an explicit answer: there is no skip, dismiss, or detour
// route.
// The claim routes carry the guard; the personal-details and club steps do not.
// The club steps also serve a member answering club cards after onboarding,
// whose answers are written at once, so they carry no wizard-open guard.
publicRouter.post('/register/wizard/personal_details/submit',           requireAuth, memberOnboardingController.postPersonalDetailsSubmit);
publicRouter.post('/register/wizard/legacy_claim/claim',                requireAuth, requireWizardOpen, memberOnboardingController.postClaimCandidate);
publicRouter.post('/register/wizard/legacy_claim/claim-with-surname',   requireAuth, requireWizardOpen, memberOnboardingController.postClaimWithSurname);
// The last attempt at the match offers the date on file for correction: the
// matcher runs on it, and a registrant who mistyped it had no way to put it
// right once the details step closed behind them.
publicRouter.post('/register/wizard/legacy_claim/birth-date',           requireAuth, requireWizardOpen, memberOnboardingController.postLegacyClaimBirthDate);
publicRouter.post('/register/wizard/legacy_claim/anchors/add',          requireAuth, requireWizardOpen, memberOnboardingController.postAddAnchor);
publicRouter.post('/register/wizard/club_affiliations/submit',          requireAuth, memberOnboardingController.postClubAffiliationsSubmit);
publicRouter.post('/register/wizard/club_affiliations/none',            requireAuth, memberOnboardingController.postNoClubs);
publicRouter.post('/register/wizard/legacy_claim/continue-without-linking', requireAuth, requireWizardOpen, memberOnboardingController.postContinueWithoutLinking);
publicRouter.get('/register/wizard/complete',                           requireAuth, memberOnboardingController.getComplete);
publicRouter.get('/register/wizard/:taskType',                          requireAuth, memberOnboardingController.getTask);
publicRouter.get('/password/forgot',        authController.getPasswordForgot);
publicRouter.post('/password/forgot',       authController.postPasswordForgot);
publicRouter.get('/password/reset',         authController.getPasswordReset);
publicRouter.post('/password/reset',        authController.postPasswordReset);
// POST only: logging out is a state change, and a GET route to it would be
// reachable from any other site by a plain link.
publicRouter.post('/logout',                authController.postLogout);

// ── Payments (Stripe-flow workflow per DD §6.1) ────────────────────────────
//
// The webhook receiver MUST be mounted with express.raw() so Stripe's
// signature verification has access to the original byte sequence. Real Stripe
// deliveries arrive as application/json, which the global express.json() in
// app.ts would otherwise consume before the controller runs; app.ts therefore
// skips STRIPE_WEBHOOK_PATH explicitly. The route is also exempt from the
// Origin-pin CSRF gate (it authenticates via the Stripe-Signature HMAC, not an
// Origin header) per DD §3.3. The path is one shared constant so the
// parser-skip and the origin exemption can never drift from the route.
export const STRIPE_WEBHOOK_PATH = '/payments/webhook';

// One-click unsubscribe: the recipient's mail client posts here from the
// List-Unsubscribe headers on a bulk message. There is no session and no Origin
// header, exactly as with the webhooks above, and the signed token in the query
// string is the whole of the authority, so it takes the same Origin-pin
// exemption. The path is the shared constant the send path mints its URLs from.
publicRouter.post(UNSUBSCRIBE_PATH, emailPreferenceController.postOneClickUnsubscribe);
// A client without one-click opens the same address as a link: a page with one
// button that posts it, changing nothing itself.
publicRouter.get(UNSUBSCRIBE_PATH, emailPreferenceController.getUnsubscribe);

publicRouter.post(
  STRIPE_WEBHOOK_PATH,
  express.raw({ type: 'application/json', limit: '1mb' }),
  paymentController.postPaymentWebhook,
);
publicRouter.get('/payments/success', requireMember, paymentController.getPaymentSuccess);
publicRouter.get('/payments/cancel',  requireMember, paymentController.getPaymentCancel);

// Donations. Signed-in only: a donation is attributed to a member record.
publicRouter.get('/donate',  requireMember, paymentController.getDonate);
publicRouter.post('/donate', requireMember, paymentController.postDonate);

// Stub-mode checkout pass-through: registered only when PAYMENT_ADAPTER=stub.
// In live mode, members are redirected to checkout.stripe.com instead and
// these routes never fire. Keeping the registration conditional avoids
// exposing a stub-only surface in production.
if (config.paymentAdapter === 'stub') {
  publicRouter.get('/payments/checkout/:sessionId',         requireMember, paymentController.getCheckout);
  publicRouter.post('/payments/checkout/:sessionId/confirm', requireMember, paymentController.postCheckoutConfirm);
  publicRouter.post('/payments/checkout/:sessionId/cancel',  requireMember, paymentController.postCheckoutCancel);
  publicRouter.post('/payments/checkout/:sessionId/decline', requireMember, paymentController.postCheckoutDecline);
}
