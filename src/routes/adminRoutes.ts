import { Router } from 'express';
import { adminController } from '../controllers/adminController';
import { adminCuratorController } from '../controllers/adminCuratorController';
import { adminMediaFlagsController } from '../controllers/adminMediaFlagsController';
import { adminNewsController } from '../controllers/adminNewsController';
import { adminWorkQueueController } from '../controllers/adminWorkQueueController';
import { adminClubCleanupController } from '../controllers/adminClubCleanupController';
import { adminBootstrapController } from '../controllers/adminBootstrapController';
import { adminClubController } from '../controllers/adminClubController';
import { adminClubLeadershipController } from '../controllers/adminClubLeadershipController';
import { adminTagController } from '../controllers/adminTagController';
import { adminEventOrganizerController } from '../controllers/adminEventOrganizerController';
import { adminEventResultController } from '../controllers/adminEventResultController';
import { adminEventSanctionController } from '../controllers/adminEventSanctionController';
import { adminEventController } from '../controllers/adminEventController';
import { adminAdminRolesController } from '../controllers/adminAdminRolesController';
import { adminHonorGrantsController } from '../controllers/adminHonorGrantsController';
import { adminMemberController } from '../controllers/adminMemberController';
import { adminHistoricalRecordController } from '../controllers/adminHistoricalRecordController';
import { adminAuditLogController } from '../controllers/adminAuditLogController';
import { adminEmailLogController } from '../controllers/adminEmailLogController';
import { adminSystemHealthController } from '../controllers/adminSystemHealthController';
import { adminAlarmsController } from '../controllers/adminAlarmsController';
import { adminPaymentsController } from '../controllers/adminPaymentsController';
import { adminEmailTemplateController } from '../controllers/adminEmailTemplateController';
import { adminSystemParametersController } from '../controllers/adminSystemParametersController';
import { adminMailingListController } from '../controllers/adminMailingListController';
import { adminBroadcastController } from '../controllers/adminBroadcastController';
import { adminFreestyleController } from '../controllers/adminFreestyleController';
import { emergingVocabController } from '../controllers/emergingVocabController';
import { requireMember } from '../middleware/auth';
import { requireAdmin } from '../middleware/requireAdmin';

export const adminRouter = Router();

// The single-shot first-admin bootstrap claim sits ABOVE the admin gate:
// the claimant is by definition not yet an admin, only a signed-in member.
// Membership (onboarding complete) is still required — admin authority sits
// above member authority, never beside it, so even the bootstrap claimant and
// a dev-allowlisted admin finish the wizard before any admin surface opens.
adminRouter.get('/bootstrap-claim',  requireMember, adminBootstrapController.getClaim);
adminRouter.post('/bootstrap-claim', requireMember, adminBootstrapController.postClaim);

adminRouter.use(requireMember, requireAdmin);

adminRouter.get('/', adminController.index);
adminRouter.get('/admin-roles',               adminAdminRolesController.index);
adminRouter.post('/admin-roles/grant',                    adminAdminRolesController.grant);
adminRouter.post('/admin-roles/grant/confirm',            adminAdminRolesController.grantConfirm);
adminRouter.post('/admin-roles/:memberId/revoke',         adminAdminRolesController.revoke);
adminRouter.post('/admin-roles/:memberId/revoke/confirm', adminAdminRolesController.revokeConfirm);
// Post-go-live HoF/BAP honor tier grants: an honoree resolved after claiming, or
// a new inductee, gets Tier 2 from the honor here (claim-time grants never re-fire).
adminRouter.get('/honor-grants',               adminHonorGrantsController.index);
adminRouter.post('/honor-grants/grant',         adminHonorGrantsController.grant);
adminRouter.post('/honor-grants/grant/confirm', adminHonorGrantsController.grantConfirm);
// Correcting a grant made in error, and the board standing that turns over with
// each board. As elsewhere, the longer confirm paths precede their siblings.
adminRouter.post('/honor-grants/remove/confirm',       adminHonorGrantsController.removeConfirm);
adminRouter.post('/honor-grants/remove',               adminHonorGrantsController.remove);
adminRouter.post('/honor-grants/board/set/confirm',    adminHonorGrantsController.boardConfirm(true));
adminRouter.post('/honor-grants/board/set',            adminHonorGrantsController.board(true));
adminRouter.post('/honor-grants/board/remove/confirm', adminHonorGrantsController.boardConfirm(false));
adminRouter.post('/honor-grants/board/remove',         adminHonorGrantsController.board(false));
// Member management: the lookup, the per-member record, and every correction
// reached from it. Each correction previews first and writes only on confirm.
adminRouter.get('/members',                                adminMemberController.index);
adminRouter.get('/members/:memberId',                      adminMemberController.record);
adminRouter.post('/members/:memberId/name',                adminMemberController.previewName);
adminRouter.post('/members/:memberId/name/confirm',        adminMemberController.confirmName);
adminRouter.post('/members/:memberId/slug',                adminMemberController.previewSlug);
adminRouter.post('/members/:memberId/slug/confirm',        adminMemberController.confirmSlug);
adminRouter.post('/members/:memberId/login-email',         adminMemberController.previewLoginEmail);
adminRouter.post('/members/:memberId/login-email/confirm', adminMemberController.confirmLoginEmail);
// Sends a mail and corrects nothing, so it has no preview: one press, one link.
adminRouter.post('/members/:memberId/reset-link',          adminMemberController.sendResetLink);
adminRouter.post('/members/:memberId/claim/undo',          adminMemberController.previewClaimUndo);
adminRouter.post('/members/:memberId/claim/undo/confirm',  adminMemberController.confirmClaimUndo);
adminRouter.post('/members/:memberId/tier',                adminMemberController.previewTier);
adminRouter.post('/members/:memberId/tier/confirm',        adminMemberController.confirmTier);
adminRouter.post('/members/:memberId/active-player',         adminMemberController.previewActivePlayer);
adminRouter.post('/members/:memberId/active-player/confirm', adminMemberController.confirmActivePlayer);
adminRouter.post('/members/:memberId/profile',               adminMemberController.previewProfile);
adminRouter.post('/members/:memberId/profile/confirm',       adminMemberController.confirmProfile);
adminRouter.post('/members/:memberId/avatar/remove',         adminMemberController.previewAvatarRemoval);
adminRouter.post('/members/:memberId/avatar/remove/confirm', adminMemberController.confirmAvatarRemoval);
adminRouter.post('/members/:memberId/bio/clear',             adminMemberController.previewBioClear);
adminRouter.post('/members/:memberId/bio/clear/confirm',     adminMemberController.confirmBioClear);
// Order matters: the two `/revert` paths must precede their shorter siblings,
// or `/deceased/confirm` would swallow `/deceased/revert/confirm`. Each handler
// is told here whether it is the marking or its reversal, rather than reading
// that back off the request path.
adminRouter.post('/members/:memberId/deceased/revert/confirm', adminMemberController.confirmDeceased(true));
adminRouter.post('/members/:memberId/deceased/revert',         adminMemberController.previewDeceased(true));
adminRouter.post('/members/:memberId/deceased/confirm',        adminMemberController.confirmDeceased(false));
adminRouter.post('/members/:memberId/deceased',                adminMemberController.previewDeceased(false));
adminRouter.post('/members/:memberId/delete',                  adminMemberController.previewDelete);
adminRouter.post('/members/:memberId/delete/confirm',          adminMemberController.confirmDelete);
adminRouter.post('/members/:memberId/restrict',                adminMemberController.previewRestrict);
adminRouter.post('/members/:memberId/restrict/confirm',        adminMemberController.confirmRestrict);
adminRouter.post('/members/:memberId/restrict/lift',           adminMemberController.previewLift);
adminRouter.post('/members/:memberId/restrict/lift/confirm',   adminMemberController.confirmLift);
adminRouter.post('/members/:memberId/discipline',              adminMemberController.previewDiscipline);
adminRouter.post('/members/:memberId/discipline/confirm',      adminMemberController.confirmDiscipline);
adminRouter.get('/historical-records',                                adminHistoricalRecordController.index);
// Correcting the imported facts on a competition record (the years alone once
// a member holds it): the form, its preview, and the write on confirm, longer
// path first.
adminRouter.get('/historical-records/:personId/correction',           adminHistoricalRecordController.correction);
adminRouter.post('/historical-records/:personId/correction/confirm',  adminHistoricalRecordController.confirmCorrection);
adminRouter.post('/historical-records/:personId/correction',          adminHistoricalRecordController.previewCorrection);
// The deceased affordance for a competition record nobody has claimed. Same
// ordering rule as the member's: `/revert` before its shorter sibling.
adminRouter.post('/historical-records/:personId/deceased/revert/confirm', adminHistoricalRecordController.confirm(false));
adminRouter.post('/historical-records/:personId/deceased/revert',         adminHistoricalRecordController.preview(false));
adminRouter.post('/historical-records/:personId/deceased/confirm',        adminHistoricalRecordController.confirm(true));
adminRouter.post('/historical-records/:personId/deceased',                adminHistoricalRecordController.preview(true));
adminRouter.get('/work-queue',                adminWorkQueueController.index);
// The literal `parked` path precedes the `:id` item page, or it would be read as an item id.
adminRouter.get('/work-queue/parked',         adminWorkQueueController.parked);
adminRouter.get('/work-queue/:id',            adminWorkQueueController.item);
adminRouter.get('/work-queue-areas',          adminWorkQueueController.areas);
adminRouter.post('/work-queue-areas',         adminWorkQueueController.saveAreas);
adminRouter.post('/work-queue/:id/claim',     adminWorkQueueController.claim);
adminRouter.post('/work-queue/:id/resolve',   adminWorkQueueController.resolve);
adminRouter.post('/work-queue/:id/dismiss',   adminWorkQueueController.dismiss);
adminRouter.post('/work-queue/:id/park',      adminWorkQueueController.park);
adminRouter.post('/work-queue/:id/unpark',    adminWorkQueueController.unpark);
adminRouter.post('/work-queue/:id/ask-member', adminWorkQueueController.askMember);
// The longer confirm path precedes its sibling, as elsewhere: the approval
// previews first and writes only on confirm.
adminRouter.post('/work-queue/:id/link-help/approve/confirm', adminWorkQueueController.linkHelpApprove);
adminRouter.post('/work-queue/:id/link-help/approve', adminWorkQueueController.linkHelpApprovePreview);
adminRouter.post('/work-queue/:id/link-help/reject',  adminWorkQueueController.linkHelpReject);
adminRouter.post('/work-queue/:id/link-help/dispute-revert/confirm', adminWorkQueueController.linkHelpDisputeRevert);
adminRouter.post('/work-queue/:id/link-help/dispute-revert', adminWorkQueueController.linkHelpDisputeRevertPreview);
// A member's held community announcement: approved and sent as written, or
// sent back with a note.
adminRouter.post('/work-queue/:id/announcement/approve',   adminWorkQueueController.announcementApprove);
adminRouter.post('/work-queue/:id/announcement/send-back', adminWorkQueueController.announcementSendBack);
// An organizer's sanction request: approved, or rejected with a reason.
adminRouter.post('/work-queue/:id/sanction/approve', adminWorkQueueController.sanctionApprove);
adminRouter.post('/work-queue/:id/sanction/reject',  adminWorkQueueController.sanctionReject);
adminRouter.post('/work-queue/:id/results-exception/grant',   adminWorkQueueController.resultsExceptionGrant);
adminRouter.post('/work-queue/:id/results-exception/decline', adminWorkQueueController.resultsExceptionDecline);
// Inbound payments, the retained nightly reports, and the reconciliation queue.
// Order matters: the literal `health`, `reports` and `reconciliation` paths must
// precede `/payments/:paymentId`, or a payment id of "reconciliation" would be
// looked up instead of the queue being rendered.
adminRouter.get('/payments',                          adminPaymentsController.index);
adminRouter.get('/payments/health',                   adminPaymentsController.health);
adminRouter.get('/payments/reports',                  adminPaymentsController.reports);
adminRouter.get('/payments/reports/:runId',           adminPaymentsController.report);
adminRouter.get('/payments/reconciliation',           adminPaymentsController.reconciliation);
adminRouter.post('/payments/reconciliation/:issueId/resolve', adminPaymentsController.resolve);
adminRouter.get('/payments/:paymentId',               adminPaymentsController.detail);
adminRouter.get('/audit-log',                 adminAuditLogController.index);
adminRouter.get('/audit-log/summary',         adminAuditLogController.summary);
adminRouter.get('/audit-log/export',          adminAuditLogController.exportLog);
adminRouter.get('/email-log',                 adminEmailLogController.index);
// Opening a message answers with the page itself rather than a redirect, so no
// address shows a message without the audit row that says who read it.
adminRouter.post('/email-log/:id/open',       adminEmailLogController.open);
// An administrator settles a message the sender gave up on. It changes no
// delivery fact and there is deliberately no resend.
adminRouter.post('/email-log/:id/review',     adminEmailLogController.review);
adminRouter.get('/system-health',             adminSystemHealthController.index);
// The tunable runtime configuration, in one place. The save posts every value
// the screen owns; the pricing post schedules a new membership price, which is
// a separate act because it starts on a date rather than immediately.
adminRouter.get('/system-parameters',          adminSystemParametersController.index);
adminRouter.post('/system-parameters',         adminSystemParametersController.update);
adminRouter.post('/system-parameters/pricing', adminSystemParametersController.schedulePrice);
adminRouter.get('/alarms',                    adminAlarmsController.index);
adminRouter.post('/alarms/:id/acknowledge',   adminAlarmsController.acknowledge);
// Email-template editor: edit wording, enabled flag, and classification of the
// registered outbound templates. Edit-only; template existence is code.
// Mailing-list administration. Order matters: the literal `new` path must
// precede `/mailing-lists/:slug`, or a list slug of "new" would be looked up
// instead of the create form being rendered.
adminRouter.get('/mailing-lists',                     adminMailingListController.index);
adminRouter.get('/mailing-lists/new',                 adminMailingListController.newForm);
adminRouter.post('/mailing-lists/new',                adminMailingListController.create);
adminRouter.get('/mailing-lists/:slug',               adminMailingListController.detail);
adminRouter.get('/mailing-lists/:slug/compose',       adminBroadcastController.composeForm);
adminRouter.post('/mailing-lists/:slug/compose',      adminBroadcastController.check);
adminRouter.post('/mailing-lists/:slug/compose/edit', adminBroadcastController.edit);
adminRouter.post('/mailing-lists/:slug/compose/send', adminBroadcastController.send);
adminRouter.get('/mailing-lists/:slug/edit',          adminMailingListController.editForm);
adminRouter.post('/mailing-lists/:slug/edit',         adminMailingListController.update);
adminRouter.post('/mailing-lists/:slug/archive',      adminMailingListController.archive);
adminRouter.post('/mailing-lists/:slug/subscriptions/adjust', adminMailingListController.adjustSubscription);
// The record of what was sent, across every audience a send can name.
adminRouter.get('/broadcasts',                        adminBroadcastController.index);
adminRouter.get('/broadcasts/:id',                    adminBroadcastController.detail);
adminRouter.get('/email-templates',           adminEmailTemplateController.index);
adminRouter.get('/email-templates/:key/edit', adminEmailTemplateController.edit);
adminRouter.post('/email-templates/:key/edit', adminEmailTemplateController.update);
// The literal queue path is registered before the :eventId segment, or an
// administrator opening the queue asks for an event called "organizers".
adminRouter.get('/events/organizers',                  adminEventOrganizerController.queue);
adminRouter.get('/events/:eventId/organizers',         adminEventOrganizerController.detail);
adminRouter.post('/events/:eventId/organizers/assign', adminEventOrganizerController.assign);
adminRouter.post('/events/:eventId/organizers/remove', adminEventOrganizerController.remove);
// Recording the sanction of a Board-awarded World Championships, which makes no
// request: the list of drafts, then the write citing the Board decision.
adminRouter.get('/events/sanctions',                   adminEventSanctionController.index);
adminRouter.post('/events/:eventId/sanction-award',    adminEventSanctionController.award);
// Correcting an event's published results: the finder, the event's results,
// and for a result or a division the form, its preview, and the write on
// confirm, longer path first. Adding a left-out result comes before the entry
// paths, so "add" is never read as an entry's id.
adminRouter.get('/events/results',                    adminEventResultController.index);
adminRouter.get('/events/:eventId/results',           adminEventResultController.event);
adminRouter.get('/events/:eventId/results/entries/add',               adminEventResultController.addition);
adminRouter.post('/events/:eventId/results/entries/add/confirm',      adminEventResultController.confirmAddition);
adminRouter.post('/events/:eventId/results/entries/add',              adminEventResultController.previewAddition);
adminRouter.get('/events/:eventId/results/entries/:entryId',          adminEventResultController.entry);
adminRouter.post('/events/:eventId/results/entries/:entryId/remove/confirm', adminEventResultController.confirmEntryRemoval);
adminRouter.post('/events/:eventId/results/entries/:entryId/remove',  adminEventResultController.previewEntryRemoval);
adminRouter.post('/events/:eventId/results/entries/:entryId/confirm', adminEventResultController.confirmEntry);
adminRouter.post('/events/:eventId/results/entries/:entryId',         adminEventResultController.previewEntry);
adminRouter.get('/events/:eventId/results/disciplines/:disciplineId',          adminEventResultController.discipline);
adminRouter.post('/events/:eventId/results/disciplines/:disciplineId/confirm', adminEventResultController.confirmDiscipline);
adminRouter.post('/events/:eventId/results/disciplines/:disciplineId',         adminEventResultController.previewDiscipline);
// An event's record: the lookup, then the record, after every literal
// /events/* page above so none of them is read as an event id. Each
// correction previews and writes only on confirm, longer path first.
adminRouter.get('/events',                            adminEventController.index);
adminRouter.get('/events/:eventId',                   adminEventController.record);
adminRouter.post('/events/:eventId/details/confirm',  adminEventController.details(true));
adminRouter.post('/events/:eventId/details',          adminEventController.details(false));
adminRouter.post('/events/:eventId/description/clear/confirm', adminEventController.clearDescription(true));
adminRouter.post('/events/:eventId/description/clear',         adminEventController.clearDescription(false));
adminRouter.get('/events/:eventId/divisions/:divisionId',                  adminEventController.division);
adminRouter.post('/events/:eventId/divisions/:divisionId/remove/confirm',  adminEventController.removeDivision(true));
adminRouter.post('/events/:eventId/divisions/:divisionId/remove',          adminEventController.removeDivision(false));
adminRouter.post('/events/:eventId/divisions/:divisionId/confirm',         adminEventController.correctDivision(true));
adminRouter.post('/events/:eventId/divisions/:divisionId',                 adminEventController.correctDivision(false));
adminRouter.post('/events/:eventId/cancel',           adminEventController.cancelEvent);
adminRouter.get('/events/:eventId/summary',                   adminEventController.summary);
adminRouter.get('/events/:eventId/registrations/add',          adminEventController.entryPage('add'));
adminRouter.post('/events/:eventId/registrations/add/confirm', adminEventController.addEntrant(true));
adminRouter.post('/events/:eventId/registrations/add',         adminEventController.addEntrant(false));
adminRouter.get('/events/:eventId/registrations/:registrationId/edit',          adminEventController.entryPage('edit'));
adminRouter.post('/events/:eventId/registrations/:registrationId/edit/confirm', adminEventController.correctEntry(true));
adminRouter.post('/events/:eventId/registrations/:registrationId/edit',         adminEventController.correctEntry(false));
adminRouter.post('/events/:eventId/registrations/:registrationId/cancel', adminEventController.cancelRegistration);
adminRouter.post('/events/:eventId/registrations/:registrationId/attendance/confirm', adminEventController.correctAttendance(true));
adminRouter.post('/events/:eventId/registrations/:registrationId/attendance',         adminEventController.correctAttendance(false));
adminRouter.get('/clubs',                     adminClubController.index);
adminRouter.get('/clubs/:clubId',             adminClubController.record);
// The longer confirm path first, as elsewhere: each correction previews and
// writes only on confirm.
adminRouter.post('/clubs/:clubId/content/confirm', adminClubController.confirmContent);
adminRouter.post('/clubs/:clubId/content',         adminClubController.previewContent);
adminRouter.post('/clubs/:clubId/hashtag/confirm', adminClubController.confirmHashtag);
adminRouter.post('/clubs/:clubId/hashtag',         adminClubController.previewHashtag);
adminRouter.get('/clubs/:clubId/leadership',  adminClubLeadershipController.detail);
adminRouter.post('/clubs/:clubId/leadership/assign',  adminClubLeadershipController.assign);
// The longer confirm path first, as elsewhere: a demotion previews and writes
// only on confirm, because removing an affiliation ends a club membership.
adminRouter.post('/clubs/:clubId/leadership/demote/confirm', adminClubLeadershipController.demote);
adminRouter.post('/clubs/:clubId/leadership/demote',  adminClubLeadershipController.demotePreview);
adminRouter.get('/tags',                      adminTagController.index);
// The longer confirm path first, as elsewhere: a retirement previews and
// writes only on confirm, because nothing on the site can undo one.
adminRouter.post('/tags/retire/confirm',      adminTagController.confirm);
adminRouter.post('/tags/retire',              adminTagController.preview);
adminRouter.get('/club-cleanup',              adminClubCleanupController.index);
adminRouter.post('/club-cleanup/claim',       adminClubCleanupController.claim);
adminRouter.post('/club-cleanup/bulk-resolve', adminClubCleanupController.bulkResolve);
adminRouter.post('/club-cleanup/apply-rules', adminClubCleanupController.applyRules);
// The longer confirm path first, as elsewhere: combining previews and writes
// only on confirm, because nothing on the site can undo it.
adminRouter.get('/club-cleanup/combine',          adminClubCleanupController.combinePage);
adminRouter.post('/club-cleanup/combine/confirm', adminClubCleanupController.confirmCombine);
adminRouter.post('/club-cleanup/combine',         adminClubCleanupController.previewCombine);
// Before the club route below, which would read "duplicates" as a club id.
adminRouter.post('/club-cleanup/duplicates/resolve', adminClubCleanupController.resolveDuplicate);
adminRouter.post('/club-cleanup/:clubId/resolve', adminClubCleanupController.resolve);
adminRouter.post('/club-cleanup/:clubId/contact-members', adminClubCleanupController.contactMembers);
adminRouter.post('/club-cleanup/:clubId/contact-coleaders', adminClubCleanupController.contactCoLeaders);
adminRouter.post('/club-cleanup/:clubId/delist-residue', adminClubCleanupController.delistResidue);
// Promote and resolve key on the candidate id: an unpromoted candidate has
// no clubs row yet, so the clubId-keyed resolve route cannot address it.
adminRouter.post('/club-cleanup/candidates/:candidateId/promote', adminClubCleanupController.promote);
adminRouter.post('/club-cleanup/candidates/:candidateId/resolve', adminClubCleanupController.resolveCandidate);

// Freestyle dictionary curation: browse the trick rows, open one for edit, and
// save its scalar fields. An alias can be added, reclassified, or removed on the
// edit page; attached sources and modifier links are attach-or-detach only.
// Before the /tricks routes: a work queue over the adjudication record, read
// from the table the funnel writes rather than from generated content.
adminRouter.get('/freestyle/notation-backlog',   adminFreestyleController.notationBacklog);
adminRouter.get('/freestyle/notation-drafts',    adminFreestyleController.notationDrafts);
adminRouter.get('/freestyle/notation-backlog/:candidateId/author',  adminFreestyleController.notationAuthorForm);
adminRouter.post('/freestyle/notation-backlog/:candidateId/author', adminFreestyleController.notationAuthorSave);
adminRouter.get('/freestyle/notation-backlog/:candidateId/publish',  adminFreestyleController.trickPublishForm);
adminRouter.post('/freestyle/notation-backlog/:candidateId/publish', adminFreestyleController.trickPublishSave);
adminRouter.get('/freestyle/tricks',             adminFreestyleController.index);
adminRouter.get('/freestyle/tricks/:slug/edit',  adminFreestyleController.edit);
adminRouter.post('/freestyle/tricks/:slug/edit', adminFreestyleController.update);
adminRouter.post('/freestyle/tricks/:slug/aliases',                    adminFreestyleController.addAlias);
adminRouter.post('/freestyle/tricks/:slug/aliases/:aliasSlug',         adminFreestyleController.updateAlias);
adminRouter.post('/freestyle/tricks/:slug/aliases/:aliasSlug/delete',  adminFreestyleController.removeAlias);
adminRouter.post('/freestyle/tricks/:slug/sources',                    adminFreestyleController.attachSource);
adminRouter.post('/freestyle/tricks/:slug/sources/:sourceId/delete',   adminFreestyleController.detachSource);
adminRouter.post('/freestyle/tricks/:slug/modifiers',                                    adminFreestyleController.attachModifier);
adminRouter.post('/freestyle/tricks/:slug/modifiers/:modifierSlug/:applyOrder/delete',   adminFreestyleController.detachModifier);
// Emerging Vocabulary workbench (decision packet + full-dimension row table).
// Read-only curator surface; a ruling is resolved by publishing its trick.
adminRouter.get('/freestyle/emerging-vocabulary', emergingVocabController.workbenchPage);
// Dictionary provenance-source registry: list the existing sources and create one
// (the trick-dictionary provenance registry, distinct from the media-source registry).
adminRouter.get('/freestyle/sources',           adminFreestyleController.sources);
adminRouter.post('/freestyle/sources',          adminFreestyleController.createSource);
adminRouter.get('/freestyle/modifiers',                adminFreestyleController.modifiers);
adminRouter.post('/freestyle/modifiers',               adminFreestyleController.createModifier);
adminRouter.get('/freestyle/modifiers/:slug/edit',     adminFreestyleController.editModifier);
adminRouter.post('/freestyle/modifiers/:slug/edit',    adminFreestyleController.updateModifier);
// The family roster: edited, never created or deleted, in the application.
adminRouter.get('/freestyle/families',                 adminFreestyleController.families);
adminRouter.get('/freestyle/families/:slug/edit',      adminFreestyleController.editFamily);
adminRouter.post('/freestyle/families/:slug/edit',     adminFreestyleController.updateFamily);
// The sets: created and edited, never deleted, in the application.
adminRouter.get('/freestyle/sets',                     adminFreestyleController.sets);
adminRouter.get('/freestyle/sets/new',                 adminFreestyleController.newSet);
adminRouter.post('/freestyle/sets',                    adminFreestyleController.createSet);
adminRouter.get('/freestyle/sets/:slug/edit',          adminFreestyleController.editSet);
adminRouter.post('/freestyle/sets/:slug/edit',         adminFreestyleController.updateSet);
// The operators: added and edited, never removed, in the application.
adminRouter.get('/freestyle/operators',                adminFreestyleController.operators);
adminRouter.get('/freestyle/operators/new',            adminFreestyleController.newOperator);
adminRouter.post('/freestyle/operators',               adminFreestyleController.createOperator);
adminRouter.get('/freestyle/operators/:slug/edit',     adminFreestyleController.editOperator);
adminRouter.post('/freestyle/operators/:slug/edit',    adminFreestyleController.updateOperator);
// The A to Z glossary: terms added, edited and removed in the application.
adminRouter.get('/freestyle/glossary',                 adminFreestyleController.glossary);
adminRouter.get('/freestyle/glossary/new',             adminFreestyleController.newGlossaryTerm);
adminRouter.post('/freestyle/glossary',                adminFreestyleController.createGlossaryTerm);
adminRouter.get('/freestyle/glossary/:slug/edit',      adminFreestyleController.editGlossaryTerm);
adminRouter.post('/freestyle/glossary/:slug/edit',     adminFreestyleController.updateGlossaryTerm);
adminRouter.post('/freestyle/glossary/:slug/remove',   adminFreestyleController.removeGlossaryTerm);
adminRouter.get('/freestyle/records',              adminFreestyleController.recordsIndex);
adminRouter.get('/freestyle/records/new',          adminFreestyleController.recordNew);
adminRouter.post('/freestyle/records',             adminFreestyleController.recordCreate);
adminRouter.get('/freestyle/records/:id/edit',     adminFreestyleController.recordEdit);
adminRouter.post('/freestyle/records/:id/edit',    adminFreestyleController.recordUpdate);
adminRouter.get('/freestyle/consecutive-records',             adminFreestyleController.consecutiveIndex);
adminRouter.get('/freestyle/consecutive-records/new',         adminFreestyleController.consecutiveNew);
adminRouter.post('/freestyle/consecutive-records',            adminFreestyleController.consecutiveCreate);
adminRouter.get('/freestyle/consecutive-records/:id/edit',    adminFreestyleController.consecutiveEdit);
adminRouter.post('/freestyle/consecutive-records/:id/edit',   adminFreestyleController.consecutiveUpdate);
adminRouter.post('/freestyle/consecutive-records/:id/delete', adminFreestyleController.consecutiveDelete);
// The news desk: every item listed; News items written and edited; any item
// hidden, restored or deleted. The literal /news/new precedes /news/:newsId.
adminRouter.get('/news',                    adminNewsController.index);
adminRouter.get('/news/new',                adminNewsController.newItem);
adminRouter.post('/news',                   adminNewsController.create);
adminRouter.get('/news/:newsId',            adminNewsController.show);
adminRouter.post('/news/:newsId',           adminNewsController.update);
adminRouter.post('/news/:newsId/reject',    adminNewsController.reject);
adminRouter.post('/news/:newsId/restore',   adminNewsController.restore);
adminRouter.get('/news/:newsId/delete',     adminNewsController.deleteConfirm);
adminRouter.post('/news/:newsId/delete',    adminNewsController.destroy);
adminRouter.get('/curator/upload', adminCuratorController.getUpload);
adminRouter.post('/curator/upload', adminCuratorController.postUpload);
// Async curator video upload (DD §6.8). Three-step browser flow: sign,
// direct-PUT to S3, finalize. Order matters within the /jobs subtree: the
// more-specific /events route comes before the page render, though Express
// matches by declaration order alone — listing both for clarity.
adminRouter.post('/curator/upload/sign', adminCuratorController.postSignUpload);
adminRouter.post('/curator/upload/finalize', adminCuratorController.postFinalizeUpload);
adminRouter.get('/curator/upload/jobs/:jobId/events', adminCuratorController.streamJobEvents);
adminRouter.get('/curator/upload/jobs/:jobId', adminCuratorController.getJobStatus);
adminRouter.get('/curator/media', adminCuratorController.getList);
adminRouter.get('/curator/media/:id/edit', adminCuratorController.getEdit);
adminRouter.post('/curator/media/:id/edit', adminCuratorController.postEdit);
adminRouter.post('/curator/media/:id/delete', adminCuratorController.postDelete);
adminRouter.get('/curator/galleries', adminCuratorController.getGalleryList);
adminRouter.get('/curator/galleries/:id/edit', adminCuratorController.getGalleryEdit);
adminRouter.post('/curator/galleries/:id/edit', adminCuratorController.postGalleryEdit);
adminRouter.post('/curator/galleries/:id/delete', adminCuratorController.postGalleryDelete);

// The takedown queue: media members have reported, and the two decisions an
// administrator may take on an item. The per-report clear carries a literal
// `flags` segment and is declared first so it is never captured as a media id.
adminRouter.get('/media-flags',                        adminMediaFlagsController.index);
adminRouter.post('/media-flags/flags/:flagId/clear',   adminMediaFlagsController.clearFlag);
adminRouter.post('/media-flags/:mediaId/delete',       adminMediaFlagsController.remove);
adminRouter.post('/media-flags/:mediaId/no-action',    adminMediaFlagsController.noAction);
adminRouter.post('/media-flags/:mediaId/flag',         adminMediaFlagsController.flag);
adminRouter.post('/media-flags/:mediaId/retry-removal', adminMediaFlagsController.retryRemoval);
