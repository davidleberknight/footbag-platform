import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  shapeEmail,
  listEmailLogicalKeys,
  listEmailTemplateKeys,
  emailTemplateMergeFields,
  type EmailTemplateKey,
  type EmailTemplateVariantKey,
} from '../../src/services/emailTemplateRegistry';

// The catalog is the single registry of every email the platform promises to
// send. Each entry names the logical send key, the services that must actually
// send it, and sample params covering EVERY variant key the shaper can select.
// The sweeps below assert each sample shapes to its expected variant with
// exactly the variant's declared merge fields, each logical email has a live
// send site in every owning service (so a promised-but-never-sent email fails
// the suite), every registered logical key is catalogued, and every registered
// variant key is reachable from some shaper input.
interface CatalogEntry {
  template: EmailTemplateKey;
  services: string[];
  samples: Array<{ params: unknown; variant: EmailTemplateVariantKey }>;
}

const CATALOG: CatalogEntry[] = [
  // identityAccessService — transactional security mail.
  { template: 'account_verify', services: ['identityAccessService'], samples: [
    { params: { verifyUrl: 'https://x/verify?t=t', ttlHours: 24 }, variant: 'account_verify' },
  ] },
  { template: 'address_recovery', services: ['identityAccessService'], samples: [
    { params: { verifyUrl: 'https://x/verify?t=t', ttlHours: 24 }, variant: 'address_recovery' },
  ] },
  { template: 'account_exists_notice', services: ['identityAccessService'], samples: [
    { params: {}, variant: 'account_exists_notice' },
  ] },
  { template: 'password_changed', services: ['identityAccessService'], samples: [
    { params: {}, variant: 'password_changed' },
  ] },
  // Announces a question without describing it: the question may concern a date
  // of birth, which is read in the application and never sent by email.
  { template: 'member_question_waiting', services: ['memberMessageService'], samples: [
    { params: {}, variant: 'member_question_waiting' },
  ] },
  { template: 'password_reset_request', services: ['identityAccessService'], samples: [
    { params: { resetUrl: 'https://x/password/reset?t=t', ttlHours: 1 }, variant: 'password_reset_request' },
  ] },
  { template: 'password_reset_confirm', services: ['identityAccessService'], samples: [
    { params: {}, variant: 'password_reset_confirm' },
  ] },
  // The last message a leaving member gets, and the only one the platform
  // addresses to an account it has just made unreachable.
  { template: 'account_deletion_requested', services: ['accountDeletionService'], samples: [
    { params: { memberName: 'A Member', graceDays: 90 }, variant: 'account_deletion_requested' },
  ] },
  { template: 'account_deleted_by_admin', services: ['accountDeletionService'], samples: [
    { params: { memberName: 'A Member', graceDays: 90, note: 'Not a real full name' }, variant: 'account_deleted_by_admin' },
  ] },
  // memberDisciplineService — an administrator's restriction and its lifting,
  // and the board's discipline decision, one variant per outcome. The expulsion
  // notice is sent by the deletion it carries out.
  { template: 'account_restricted', services: ['memberDisciplineService'], samples: [
    { params: { memberName: 'M', note: 'n' }, variant: 'account_restricted' },
  ] },
  { template: 'account_restriction_lifted', services: ['memberDisciplineService'], samples: [
    { params: { memberName: 'M', note: 'n' }, variant: 'account_restriction_lifted' },
  ] },
  { template: 'membership_discipline_decided', services: ['memberDisciplineService'], samples: [
    { params: { memberName: 'M', outcome: 'suspended', untilDate: '1 March 2027', note: 'n', isRestrictedNow: true, restrictionLifted: false }, variant: 'membership_discipline_suspended' },
    { params: { memberName: 'M', outcome: 'suspended', untilDate: '1 March 2020', note: 'n', isRestrictedNow: false, restrictionLifted: true }, variant: 'membership_discipline_suspended_past' },
    { params: { memberName: 'M', outcome: 'other_sanction', untilDate: '', note: 'n', isRestrictedNow: false, restrictionLifted: true }, variant: 'membership_discipline_other' },
    { params: { memberName: 'M', outcome: 'no_action', untilDate: '', note: 'n', isRestrictedNow: false, restrictionLifted: true }, variant: 'membership_discipline_no_action' },
  ] },
  { template: 'membership_expelled', services: ['accountDeletionService'], samples: [
    { params: { memberName: 'M', note: 'n' }, variant: 'membership_expelled' },
  ] },
  // identityAccessService — sent to an address an expulsion barred when someone
  // tries to register with it.
  { template: 'registration_refused_barred', services: ['identityAccessService'], samples: [
    { params: {}, variant: 'registration_refused_barred' },
  ] },
  // identityAccessService — an administrator replaced a member's login email,
  // sent to the old address and the new one.
  { template: 'login_email_changed', services: ['identityAccessService'], samples: [
    { params: { memberName: 'M' }, variant: 'login_email_changed' },
  ] },
  // Admin-alerts fan-out, sent from the single work-queue enqueue path.
  { template: 'admin_loss_recruitment', services: ['workQueueService'], samples: [
    { params: { itemUrl: 'https://x/admin/work-queue/wq_1' }, variant: 'admin_loss_recruitment' },
  ] },
  // Routine work-queue items: the per-admin digest and the one-time stale
  // escalation, both sent from the work-queue service's scheduled passes.
  { template: 'admin_queue_digest', services: ['workQueueService'], samples: [
    { params: { openCount: 3, itemLines: 'Housekeeping:\nTask (Shared), waiting 2 days: https://x/admin/work-queue/wq_1', queueUrl: 'https://x/admin/work-queue' }, variant: 'admin_queue_digest' },
  ] },
  { template: 'admin_queue_topic_digest', services: ['workQueueService'], samples: [
    { params: { areaLabel: 'Finance', openCount: 2, itemLines: 'Housekeeping:\nTask (Finance), waiting 2 days: https://x/admin/work-queue/wq_1', queueUrl: 'https://x/admin/work-queue?topic=finance' }, variant: 'admin_queue_topic_digest' },
  ] },
  { template: 'work_queue_topic_route_disabled', services: ['sesFeedbackService'], samples: [
    { params: { areaLabel: 'Finance' }, variant: 'work_queue_topic_route_disabled' },
  ] },
  { template: 'media_report_outcome_reporter', services: ['mediaModerationService'], samples: [
    { params: { removed: true }, variant: 'media_report_outcome_reporter' },
    { params: { removed: false }, variant: 'media_report_outcome_reporter' },
  ] },
  { template: 'media_report_received_reporter', services: ['mediaModerationService'], samples: [
    { params: {}, variant: 'media_report_received_reporter' },
  ] },
  { template: 'website_problem_report_received', services: ['adminWorkQueueService'], samples: [
    { params: { memberName: 'Pat Member' }, variant: 'website_problem_report_received' },
  ] },
  { template: 'admin_queue_stale_escalation', services: ['workQueueService'], samples: [
    { params: { staleCount: 2, ageDays: 3, itemLines: 'Housekeeping:\nTask (Shared), waiting 3 days: https://x/admin/work-queue/wq_1', queueUrl: 'https://x/admin/work-queue' }, variant: 'admin_queue_stale_escalation' },
  ] },
  // adminWorkQueueService — member-facing resolution reply.
  { template: 'contact_request_resolution', services: ['adminWorkQueueService'], samples: [
    { params: { memberName: 'M', displayDecision: 'D', note: 'n' }, variant: 'contact_request_resolution' },
  ] },
  // mediaModerationService — what the uploader is told after their item is
  // reported and decided, either way the decision went.
  // memberService, identityAccessService, activePlayerService — one notice for
  // every administrative correction of a member's own record, whichever field
  // moved, so a member reads one familiar message rather than a different one
  // per surface.
  { template: 'member_record_corrected',
    services: ['memberService', 'identityAccessService', 'activePlayerService'], samples: [
      { params: { memberName: 'M', whatChanged: 'your city', note: 'n' },
        variant: 'member_record_corrected' },
    ] },
  // identityAccessService — an administrator undid a claim to old records.
  { template: 'claim_undone_by_admin', services: ['identityAccessService'], samples: [
    { params: { memberName: 'M', tier: 'tier0', lostHof: true, lostBap: false, note: 'n' }, variant: 'claim_undone_by_admin' },
  ] },
  // clubService — the same notice for a club, sent to every current co-leader
  // when an administrator corrects the club's own details or moves its hashtag.
  // It needs its own wording because what moved is not on the reader's account
  // and the club has to be named: a co-leader may belong to several.
  { template: 'club_record_corrected', services: ['clubService'], samples: [
    { params: { leaderName: 'L', clubName: 'C', whatChanged: "the club's city", note: 'n' },
      variant: 'club_record_corrected' },
  ] },
  // clubService — what each member of a club is told when an administrator
  // combines it into another record of the same club.
  { template: 'club_combined_member', services: ['clubService'], samples: [
    { params: { memberName: 'M', extraClubName: 'E', keptClubName: 'K', leadership: 'co_leader' },
      variant: 'club_combined_member' },
    { params: { memberName: 'M', extraClubName: 'E', keptClubName: 'K', leadership: 'stepped_down' },
      variant: 'club_combined_member' },
  ] },
  // curatorMediaService — what a member is told when an administrator moderates
  // a gallery they made. It names the gallery by the name it carried when they
  // wrote it, because a cleared name would leave them unable to tell which one
  // this was about.
  { template: 'gallery_moderated_member', services: ['curatorMediaService'], samples: [
    { params: { memberName: 'M', galleryName: 'G', whatChanged: "the gallery's name", note: 'n' },
      variant: 'gallery_moderated_member' },
  ] },
  // mediaModerationService — what an uploader is told about a takedown, which
  // reaches them from two doors. A decided report names the decision; an
  // administrator acting with no report in front of them names none, and quotes
  // no reporter, because there was not one.
  { template: 'media_moderation_decision', services: ['mediaModerationService'], samples: [
    { params: { memberName: 'M', itemDescription: 'i', displayDecision: 'Removed', note: 'n', wasReported: true, isAvatar: false },
      variant: 'media_moderation_decision' },
    { params: { memberName: 'M', itemDescription: 'i', displayDecision: 'Removed', note: 'n', wasReported: false, isAvatar: true },
      variant: 'avatar_removed_member' },
    { params: { memberName: 'M', itemDescription: 'i', displayDecision: 'Removed', note: 'n', wasReported: false, isAvatar: false },
      variant: 'media_removed_member' },
  ] },
  // mediaModerationService — what an uploader is told when an administrator
  // takes one thing off an item and leaves the rest of it alone.
  { template: 'media_item_part_removed', services: ['mediaModerationService'], samples: [
    { params: { memberName: 'M', whatRemoved: 'the caption', itemDescription: 'i', note: 'n' },
      variant: 'media_item_part_removed' },
  ] },
  // identityAccessService — the reply for the one contact category answered by
  // applying a link rather than by writing back.
  { template: 'link_help_request_resolution', services: ['identityAccessService'], samples: [
    { params: { memberName: 'M', displayDecision: 'D', note: 'n' }, variant: 'link_help_request_resolution' },
  ] },
  // broadcastService — the member told what became of their held community
  // announcement: published, naming where and linking any Community post, or
  // sent back with the administrator's note.
  { template: 'announce_approved', services: ['broadcastService'], samples: [
    { params: { memberName: 'M', subject: 'S', placesPhrase: ' and p', postUrl: 'https://x/news/n' }, variant: 'announce_approved' },
  ] },
  { template: 'announce_returned', services: ['broadcastService'], samples: [
    { params: { memberName: 'M', subject: 'S', comment: 'c' }, variant: 'announce_returned' },
  ] },
  // adminNewsService — a Community post's member told an administrator hid or
  // deleted the post, with the reason.
  { template: 'news_post_hidden', services: ['adminNewsService'], samples: [
    { params: { memberName: 'M', postKind: 'blog post', placeName: 'the blog', title: 'T', note: 'n' }, variant: 'news_post_hidden' },
  ] },
  { template: 'news_post_deleted', services: ['adminNewsService'], samples: [
    { params: { memberName: 'M', postKind: 'blog post', placeName: 'the blog', title: 'T', note: 'n' }, variant: 'news_post_deleted' },
  ] },
  // clubService / clubCleanupService — club operational notifications.
  { template: 'club_membership_member', services: ['clubService'], samples: [
    { params: { kind: 'join', memberName: 'M', clubName: 'C' }, variant: 'club_membership_member_join' },
    { params: { kind: 'leave', memberName: 'M', clubName: 'C' }, variant: 'club_membership_member_leave' },
  ] },
  { template: 'club_membership_leader', services: ['clubService'], samples: [
    { params: { kind: 'join', leaderName: 'L', memberName: 'M', clubName: 'C' }, variant: 'club_membership_leader_join' },
    { params: { kind: 'leave', leaderName: 'L', memberName: 'M', clubName: 'C' }, variant: 'club_membership_leader_leave' },
  ] },
  { template: 'club_volunteer_leadership', services: ['clubService'], samples: [
    { params: { leaderName: 'L', joinerName: 'J', clubName: 'C' }, variant: 'club_volunteer_leadership' },
  ] },
  { template: 'event_created_confirmation', services: ['eventService'], samples: [
    { params: { eventTitle: 'E', eventDates: 'D', isOver: false }, variant: 'event_created_confirmation' },
    { params: { eventTitle: 'E', eventDates: 'D', isOver: true }, variant: 'event_created_confirmation_over' },
  ] },
  { template: 'event_organizer_added', services: ['eventService'], samples: [
    { params: { actorName: 'A', eventTitle: 'E', eventDates: 'D' }, variant: 'event_organizer_added' },
  ] },
  { template: 'event_sanction_requested', services: ['eventService'], samples: [
    { params: { eventTitle: 'E', eventDates: 'D' }, variant: 'event_sanction_requested' },
  ] },
  { template: 'event_sanctioned', services: ['eventService'], samples: [
    { params: { eventTitle: 'E', guidelinesUrl: 'U', note: 'N' }, variant: 'event_sanctioned' },
  ] },
  { template: 'event_sanction_rejected', services: ['eventService'], samples: [
    { params: { eventTitle: 'E', reason: 'R', manageUrl: 'U' }, variant: 'event_sanction_rejected' },
  ] },
  { template: 'event_registration_confirmed', services: ['eventService'], samples: [
    { params: { eventTitle: 'E', eventDates: 'D', registrationSummary: 'S' }, variant: 'event_registration_confirmed' },
  ] },
  { template: 'event_registration_reminder', services: ['eventRegistrationReminderService'], samples: [
    { params: { eventTitle: 'E', eventDates: 'D', registrationSummary: 'S' }, variant: 'event_registration_reminder' },
  ] },
  { template: 'event_results_reminder', services: ['eventResultsReminderService'], samples: [
    { params: { eventTitle: 'E', eventDates: 'D', deadlineDate: 'L', resultsUrl: 'U', kind: 'due' }, variant: 'event_results_reminder_due' },
    { params: { eventTitle: 'E', eventDates: 'D', deadlineDate: 'L', resultsUrl: 'U', kind: 'overdue' }, variant: 'event_results_reminder_overdue' },
    { params: { eventTitle: 'E', eventDates: 'D', deadlineDate: 'L', resultsUrl: 'U', kind: 'unsanctioned' }, variant: 'event_results_reminder_unsanctioned' },
  ] },
  { template: 'event_results_exception_decision', services: ['eventService'], samples: [
    { params: { eventTitle: 'E', division: 'V', reason: '', isGranted: true }, variant: 'event_results_exception_granted' },
    { params: { eventTitle: 'E', division: 'V', reason: 'R', isGranted: false }, variant: 'event_results_exception_declined' },
  ] },
  { template: 'event_registration_withdrawn', services: ['eventService'], samples: [
    { params: { memberName: 'M', eventTitle: 'E', eventDates: 'D' }, variant: 'event_registration_withdrawn' },
  ] },
  { template: 'event_partner_named', services: ['eventRegistrationSettlement'], samples: [
    { params: { memberName: 'M', entrantName: 'A', divisionName: 'X', eventTitle: 'E', eventDates: 'D' }, variant: 'event_partner_named' },
  ] },
  { template: 'event_partner_left', services: ['eventService'], samples: [
    { params: { memberName: 'M', entrantName: 'A', divisionName: 'X', eventTitle: 'E', eventDates: 'D' }, variant: 'event_partner_left' },
  ] },
  { template: 'event_registration_added', services: ['eventService'], samples: [
    { params: { memberName: 'M', eventTitle: 'E', eventDates: 'D', registrationSummary: 'S', byAdministrator: true, reason: 'R' }, variant: 'event_registration_added' },
  ] },
  { template: 'event_registration_corrected', services: ['eventService'], samples: [
    { params: { memberName: 'M', eventTitle: 'E', eventDates: 'D', whatChanged: 'W', registrationSummary: 'S', byAdministrator: true, reason: 'R' }, variant: 'event_registration_corrected' },
  ] },
  { template: 'event_canceled', services: ['eventService'], samples: [
    { params: { memberName: 'M', eventTitle: 'E', eventDates: 'D', byAdministrator: false, reason: 'R', paid: true }, variant: 'event_canceled' },
  ] },
  { template: 'event_registration_canceled', services: ['eventService'], samples: [
    { params: { memberName: 'M', eventTitle: 'E', eventDates: 'D', byAdministrator: true, reason: 'R', paid: true }, variant: 'event_registration_canceled' },
  ] },
  { template: 'event_record_corrected', services: ['eventService'], samples: [
    { params: { organizerName: 'O', eventTitle: 'E', whatChanged: 'its title', note: 'n' }, variant: 'event_record_corrected' },
  ] },
  { template: 'club_leaderless_contact', services: ['clubCleanupService'], samples: [
    { params: { memberName: 'M', clubName: 'C' }, variant: 'club_leaderless_contact' },
  ] },
  { template: 'club_quiet_contact', services: ['clubCleanupService'], samples: [
    { params: { memberName: 'M', clubName: 'C' }, variant: 'club_quiet_contact' },
  ] },
  // Membership, Active Player, payment notifications.
  { template: 'active_player_expiry_reminder', services: ['activePlayerExpiryService'], samples: [
    { params: { displayDate: 'January 1, 2030', isDayOf: false }, variant: 'active_player_expiry_upcoming' },
    { params: { displayDate: 'January 1, 2030', isDayOf: true }, variant: 'active_player_expiry_day_of' },
  ] },
  { template: 'payment_receipt', services: ['paymentService'], samples: [
    { params: { descriptor: 'd', amountDisplay: '$1.00 USD', paymentDate: '1 January 2030', intervalPhrase: 'One-time payment', outcome: 'succeeded', isMembership: true, isDonation: false, purchasedTier: 'tier1', referenceId: 'r' }, variant: 'payment_receipt_succeeded_tier1' },
    { params: { descriptor: 'd', amountDisplay: '$1.00 USD', paymentDate: '1 January 2030', intervalPhrase: 'One-time payment', outcome: 'succeeded', isMembership: true, isDonation: false, purchasedTier: 'tier2', referenceId: 'r' }, variant: 'payment_receipt_succeeded_tier2' },
    { params: { descriptor: 'd', amountDisplay: '$1.00 USD', paymentDate: '1 January 2030', intervalPhrase: 'One-time payment', outcome: 'succeeded', isMembership: false, isDonation: false, purchasedTier: null, referenceId: 'r' }, variant: 'payment_receipt_succeeded' },
    { params: { descriptor: 'd', amountDisplay: '$1.00 USD', paymentDate: '1 January 2030', intervalPhrase: 'Yearly recurring donation', outcome: 'succeeded', isMembership: false, isDonation: true, purchasedTier: null, referenceId: 'r' }, variant: 'payment_receipt_succeeded_donation' },
    { params: { descriptor: 'd', amountDisplay: '$1.00 USD', paymentDate: '1 January 2030', intervalPhrase: 'One-time payment', outcome: 'failed', isMembership: true, isDonation: false, purchasedTier: 'tier1', referenceId: 'r' }, variant: 'payment_receipt_failed_membership' },
    { params: { descriptor: 'd', amountDisplay: '$1.00 USD', paymentDate: '1 January 2030', intervalPhrase: 'One-time payment', outcome: 'failed', isMembership: false, isDonation: false, purchasedTier: null, referenceId: 'r' }, variant: 'payment_receipt_failed' },
    { params: { descriptor: 'd', amountDisplay: '$1.00 USD', paymentDate: '1 January 2030', intervalPhrase: 'One-time payment', outcome: 'failed', isMembership: false, isDonation: false, isEventRegistration: true, purchasedTier: null, referenceId: 'r' }, variant: 'payment_receipt_failed_event_registration' },
  ] },
  { template: 'donation_subscription_started', services: ['paymentService'], samples: [
    { params: { amountDisplay: '$25.00 USD', referenceId: 'r', startedDate: '1 January 2030' }, variant: 'donation_subscription_started' },
  ] },
  { template: 'donation_subscription_cancel_requested', services: ['paymentService'], samples: [
    { params: { amountDisplay: '$25.00 USD', referenceId: 'r' }, variant: 'donation_subscription_cancel_requested' },
  ] },
  { template: 'donation_subscription_charge_failed', services: ['paymentService'], samples: [
    { params: { amountDisplay: '$25.00 USD', referenceId: 'r' }, variant: 'donation_subscription_charge_failed' },
  ] },
  { template: 'donation_subscription_canceled', services: ['paymentService'], samples: [
    { params: { amountDisplay: '$25.00 USD', referenceId: 'r' }, variant: 'donation_subscription_canceled' },
  ] },
  { template: 'admin_recurring_donation_ended', services: ['paymentService'], samples: [
    { params: { referenceId: 'r', amountDisplay: '$25.00 USD', cancelRequested: true }, variant: 'admin_recurring_donation_ended' },
  ] },
  { template: 'reconciliation_digest', services: ['paymentReconciliationService'], samples: [
    { params: { outstandingCount: 3, resolvedCount: 1, periodDays: 30, oldestOutstandingAgeDays: 22, needsAttentionLines: '2026-07-01 (22 days old) - Amount or currency disagrees - 25.00 USD', forTheRecordLines: 'Status disagrees - resolved by jane on 2026-07-20', comparisonLine: 'The last nightly pass compared live-mode records; nothing was set aside.', donationCommentLines: '2026-07-18 - 25.00 USD - Dana Donor - "For the Worlds fund"', totalsLines: 'Donation in USD: 1 payment, 25.00 USD received, 0.00 USD returned, 25.00 USD net.', carriedForwardLines: 'Status disagrees - explained by jane on 2026-07-20: "Left as is."', reviewUrl: '/admin/payments/reconciliation', reportsUrl: '/admin/payments/reports', lastRunDate: '2026-07-23', isRunOverdue: false }, variant: 'reconciliation_digest' },
    // The nil report is a shape the template must render, not an edge case: it
    // is sent on every clean period and is the only thing telling the reader
    // the check still runs.
    { params: { outstandingCount: 0, resolvedCount: 0, periodDays: 30, oldestOutstandingAgeDays: null, needsAttentionLines: '', forTheRecordLines: '', comparisonLine: null, donationCommentLines: '', totalsLines: null, carriedForwardLines: '', reviewUrl: '/admin/payments/reconciliation', reportsUrl: '/admin/payments/reports', lastRunDate: null, isRunOverdue: false },variant: 'reconciliation_digest' },
  ] },
  { template: 'event_attendance_active_player', services: ['eventService'], samples: [
    { params: { eventTitle: 'E', expiryDate: '2030-01-01' }, variant: 'event_attendance_active_player' },
  ] },
  { template: 'vouch_confirmation', services: ['activePlayerService'], samples: [
    { params: { voucherName: 'V', expiryDate: '2030-01-01' }, variant: 'vouch_confirmation' },
  ] },
  { template: 'honor_congratulation', services: ['membershipTieringService'], samples: [
    { params: { honor: 'hof', staysTier3: false }, variant: 'honor_congratulation_hof' },
    { params: { honor: 'hof', staysTier3: true }, variant: 'honor_congratulation_hof_tier3' },
    { params: { honor: 'bap', staysTier3: false }, variant: 'honor_congratulation_bap' },
    { params: { honor: 'bap', staysTier3: true }, variant: 'honor_congratulation_bap_tier3' },
  ] },
  { template: 'tier_change_notice', services: ['membershipTieringService'], samples: [
    { params: { newTier: 'tier1', reasonText: 'r' }, variant: 'tier_change_notice' },
  ] },
  { template: 'admin_role_change', services: ['membershipTieringService'], samples: [
    { params: { action: 'granted' }, variant: 'admin_role_granted' },
    { params: { action: 'revoked' }, variant: 'admin_role_revoked' },
  ] },
  { template: 'admin_added_by_recovery', services: ['adminBootstrapService'], samples: [
    { params: {}, variant: 'admin_added_by_recovery' },
  ] },
];

function serviceSource(name: string): string {
  return readFileSync(join(process.cwd(), 'src', 'services', `${name}.ts`), 'utf8');
}

describe('email catalog', () => {
  it('every sample shapes to its expected variant with exactly the declared merge fields', () => {
    for (const entry of CATALOG) {
      for (const sample of entry.samples) {
        const shaped = shapeEmail(entry.template, sample.params as never);
        expect(shaped.variant, `${entry.template} sample`).toBe(sample.variant);
        const declared = [...(emailTemplateMergeFields(shaped.variant) ?? [])].sort();
        expect(Object.keys(shaped.merge).sort(), `${shaped.variant} merge fields`).toEqual(declared);
        for (const [token, value] of Object.entries(shaped.merge)) {
          expect(typeof value, `${shaped.variant} merge.${token}`).toBe('string');
          expect(value.length, `${shaped.variant} merge.${token}`).toBeGreaterThan(0);
        }
      }
    }
  });

  it('computed duration phrases pluralize correctly', () => {
    expect(shapeEmail('password_reset_request', { resetUrl: 'u', ttlHours: 1 }).merge.ttlPhrase).toBe('1 hour');
    expect(shapeEmail('account_verify', { verifyUrl: 'u', ttlHours: 24 }).merge.ttlPhrase).toBe('24 hours');
  });

  it('every catalogued email has a live send site in each of its owning services (the firing sweep)', () => {
    for (const entry of CATALOG) {
      for (const svc of entry.services) {
        const src = serviceSource(svc);
        // A send site is the owning service sending through the email service
        // by the logical template key, which proves the promised email is sent.
        expect(
          src.includes(`'${entry.template}'`),
          `${svc} has no live send site for ${entry.template} (no template: '${entry.template}' send)`,
        ).toBe(true);
      }
    }
  });

  it('every registered logical key is catalogued and vice versa', () => {
    const cataloged = CATALOG.map((e) => e.template).sort();
    expect(cataloged).toEqual(listEmailLogicalKeys());
  });

  // The sweeps above compare a shaped merge map against declared fields. They
  // cannot see the sidecar body, so a field can be declared, computed, and never
  // rendered. These pin the two payment bodies whose wording is load-bearing:
  // one told donors their membership tier was unchanged when they were not
  // buying membership, the other promised a date it never carried.
  it('the payment failure bodies address the right purchase', () => {
    const read = (key: string) =>
      JSON.parse(
        readFileSync(join(process.cwd(), 'curated/email_templates', `${key}.json`), 'utf-8'),
      ) as { bodyTemplate: string };

    const donation = read('payment_receipt_failed').bodyTemplate;
    expect(donation).not.toMatch(/membership tier/i);
    expect(donation).toMatch(/No charge was applied/);

    const membership = read('payment_receipt_failed_membership').bodyTemplate;
    expect(membership).toMatch(/membership tier was not changed/);
  });

  // A donor who dedicates a gift should see that dedication in the message they
  // keep for their records. It reaches them from the note's own column, and only
  // on the gift acknowledgement: the descriptor is a neutral label on every
  // receipt, so no other variant carries member-authored text at all.
  // Defect caught: a member an administrator registered or corrected is told
  // their event's organizers did it, or is never given the administrator's
  // reason; or an organizer's correction carries a stray reason paragraph.
  it('names who corrected a registration, and carries the reason only for an administrator', () => {
    const base = { memberName: 'M', eventTitle: 'E', eventDates: 'D', registrationSummary: 'S', whatChanged: 'W' };
    for (const template of ['event_registration_added', 'event_registration_corrected'] as const) {
      const byOrganizer = shapeEmail(template, { ...base, byAdministrator: false, reason: null }).merge;
      const byAdmin = shapeEmail(template, { ...base, byAdministrator: true, reason: 'Organizer is away' }).merge;
      expect(byAdmin.changedBy, template).not.toBe(byOrganizer.changedBy);
      expect(byOrganizer.reasonNote, template).toBe('');
      expect(byAdmin.reasonNote, template).toContain('Organizer is away');
    }
  });

  // The exact words the maintainer approved, rendered from the shaper through
  // the curated body. Defect caught: a member is told their account is no longer
  // restricted when it never was, or nothing when it was lifted; an omitted
  // sentence leaves a blank gap; or a past suspension says they cannot sign in.
  const rendered = (shaped: { variant: string; merge: Record<string, string> }) => {
    const sidecar = JSON.parse(
      readFileSync(join(process.cwd(), 'curated/email_templates', `${shaped.variant}.json`), 'utf-8'),
    ) as { subjectTemplate: string; bodyTemplate: string };
    const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_m, token: string) => shaped.merge[token]);
    return { subject: fill(sidecar.subjectTemplate), body: fill(sidecar.bodyTemplate) };
  };

  // Defect caught: a member reads an empty "Administrator's note:" or "Reason:"
  // heading when the administrator gave no reason, a gap is left where it stood,
  // or a reason that was given never reaches them.
  it('prints an administrator\'s reason when there is one and leaves its whole line out when there is none', () => {
    const cases: Array<[string, (note: string | null) => { variant: string; merge: Record<string, string> }, string]> = [
      ['member', (note) => shapeEmail('member_record_corrected', { memberName: 'M', whatChanged: 'W', note }),
        'Administrator\'s note:\nTypo fixed\n\n'],
      ['club', (note) => shapeEmail('club_record_corrected', { leaderName: 'L', clubName: 'C', whatChanged: 'W', note }),
        'Administrator\'s note:\nTypo fixed\n\n'],
      ['event', (note) => shapeEmail('event_record_corrected', { organizerName: 'O', eventTitle: 'E', whatChanged: 'W', note }),
        'Administrator\'s note:\nTypo fixed\n\n'],
      ['gallery', (note) => shapeEmail('gallery_moderated_member', { memberName: 'M', galleryName: 'G', whatChanged: 'W', note }),
        'Administrator\'s note:\nTypo fixed\n\n'],
      ['report closed', (note) => shapeEmail('media_moderation_decision', {
        memberName: 'M', itemDescription: 'I', displayDecision: 'Kept', note, wasReported: true, isAvatar: false,
      }), 'Administrator\'s note:\nTypo fixed\n\n'],
      ['tier', (note) => shapeEmail('tier_change_notice', { newTier: 'tier1', reasonText: note }), '\nReason: Typo fixed'],
      ['lifted', (note) => shapeEmail('account_restriction_lifted', { memberName: 'M', note }), ' The reason given: Typo fixed'],
    ];
    for (const [name, shape, paragraph] of cases) {
      const withReason = rendered(shape('Typo fixed')).body;
      const without = rendered(shape(null)).body;
      expect(withReason, name).toContain(paragraph);
      expect(without, name).toBe(withReason.replace(paragraph, ''));
      expect(without, name).not.toMatch(/reason:|reason given|note:|\n{3}|null/i);
    }
  });

  const CHALLENGE = 'Under the IFPA bylaws, any challenge to this decision must be brought within one year.';

  it('words each board decision by what it did to the restriction', () => {
    const body = (
      outcome: 'suspended' | 'other_sanction' | 'no_action', isRestrictedNow: boolean, restrictionLifted: boolean,
    ) => rendered(shapeEmail('membership_discipline_decided', {
      memberName: 'Pat', outcome, untilDate: '1 March 2027', note: 'A written warning.', isRestrictedNow, restrictionLifted,
    })).body;

    const other = 'Hi Pat,\n\nThe IFPA board has decided on your membership. The decision: A written warning.\n\n';
    expect(body('other_sanction', false, false)).toBe(`${other}${CHALLENGE}`);
    expect(body('other_sanction', false, true)).toBe(`${other}Your account is no longer restricted. ${CHALLENGE}`);

    const none = 'Hi Pat,\n\nThe IFPA board has decided to take no action on your membership. The reason given: A written warning.';
    expect(body('no_action', false, false)).toBe(none);
    expect(body('no_action', false, true)).toBe(`${none}\n\nYour account is no longer restricted.`);

    expect(body('suspended', true, false)).toBe(
      'Hi Pat,\n\nThe IFPA board has suspended your membership until 1 March 2027. The reason given: A written warning.\n\n'
      + 'While suspended you are not an IFPA member and cannot sign in; your account is restored on 1 March 2027. '
      + CHALLENGE,
    );
    const past = 'Hi Pat,\n\nThe IFPA board suspended your membership until 1 March 2027. The reason given: A written warning.\n\n';
    expect(body('suspended', false, false)).toBe(`${past}${CHALLENGE}`);
    expect(body('suspended', false, true)).toBe(`${past}Your account is no longer restricted. ${CHALLENGE}`);
  });

  // Defect caught: a member whose honor went is not told, one who had none is
  // told they lost it, or the wrong tier is named.
  it('words an undone claim by the tier now held and the honors taken back', () => {
    const undone = (lostHof: boolean, lostBap: boolean) => rendered(shapeEmail('claim_undone_by_admin', {
      memberName: 'Pat', tier: 'tier1', lostHof, lostBap, note: 'A namesake.',
    }));
    const letter = (honors: string) => 'Hi Pat,\n\n'
      + 'An IFPA administrator has removed old records that were linked to your account. '
      + 'Anything your profile took from those records was removed with them.\n\n'
      + `Your membership is now Tier 1 IFPA Member.\n\n${honors}`
      + "Administrator's note:\nA namesake.\n\n"
      + 'You can see your record by logging in to footbag.org and opening your profile. '
      + 'If you believe this was done in error, submit a contact request from your profile edit page.\n\n'
      + 'International Footbag Players Association';
    expect(undone(false, false)).toEqual({
      subject: 'Old records were removed from your footbag.org account', body: letter(''),
    });
    expect(undone(true, false).body)
      .toBe(letter('Your Hall of Fame honor came from those records and was removed too.\n\n'));
    expect(undone(false, true).body)
      .toBe(letter('Your Big Add Posse honor came from those records and was removed too.\n\n'));
    expect(undone(true, true).body)
      .toBe(letter('Your Hall of Fame and Big Add Posse honors came from those records and were removed too.\n\n'));
  });

  // Defect caught: the Treasurer reads a count of open items as current when the
  // nightly comparison has stopped or never ran, is told everything matched when
  // nothing was checked, or reads "1 item need".
  it('opens the reconciliation summary with the state of the nightly check, then what is outstanding', () => {
    const headline = (
      outstandingCount: number, oldestOutstandingAgeDays: number | null,
      run: { lastRunDate: string | null; isRunOverdue: boolean },
    ) => shapeEmail('reconciliation_digest', {
      outstandingCount, oldestOutstandingAgeDays, ...run,
      resolvedCount: 0, periodDays: 30, needsAttentionLines: '', forTheRecordLines: '',
      comparisonLine: null, donationCommentLines: '', totalsLines: null, carriedForwardLines: '',
      reviewUrl: 'u', reportsUrl: 'u',
    }).merge.headlinePhrase;

    const current = { lastRunDate: '2026-07-23', isRunOverdue: false };
    expect(headline(0, null, current)).toBe('Everything matched. Nothing needs a decision.');
    expect(headline(1, 0, current)).toBe('1 item needs a decision.');
    expect(headline(1, 1, current)).toBe('1 item needs a decision. The oldest has been waiting 1 day.');
    expect(headline(3, 0, current)).toBe('3 items need a decision.');
    expect(headline(3, 22, current)).toBe('3 items need a decision. The oldest has been waiting 22 days.');

    const overdue = { lastRunDate: '2026-07-23', isRunOverdue: true };
    const stale = 'The nightly comparison last completed on 2026-07-23, so these figures may be out of date. '
      + 'Tell an administrator.';
    expect(headline(0, null, overdue)).toBe(stale);
    expect(headline(1, 0, overdue)).toBe(`${stale} 1 item needs a decision.`);
    expect(headline(3, 22, overdue))
      .toBe(`${stale} 3 items need a decision. The oldest has been waiting 22 days.`);

    const neverRun = { lastRunDate: null, isRunOverdue: false };
    const unchecked = 'The nightly comparison has not completed yet, so nothing has been checked. '
      + 'Tell an administrator.';
    expect(headline(0, null, neverRun)).toBe(unchecked);
    expect(headline(1, 0, neverRun)).toBe(`${unchecked} 1 item needs a decision.`);
    expect(headline(3, 22, neverRun))
      .toBe(`${unchecked} 3 items need a decision. The oldest has been waiting 22 days.`);
  });

  it('no donation mail carries the donor note, even when a caller hands it one', () => {
    // The note is for administrators and the donor's own payment history; a
    // merge value holding it could reach a mail body or, worse, a subject.
    const donation = {
      amountDisplay: '$50.00 USD', referenceId: 'r', startedDate: '1 January 2030',
      descriptor: 'Donation', paymentDate: '1 January 2030', intervalPhrase: 'One-time payment',
      isMembership: false, isDonation: true, purchasedTier: null,
      donationNote: 'In memory of my coach',
    };
    const shaped = [
      shapeEmail('payment_receipt', { ...donation, outcome: 'succeeded' }),
      shapeEmail('payment_receipt', { ...donation, outcome: 'failed' }),
      shapeEmail('donation_subscription_started', donation),
      shapeEmail('donation_subscription_cancel_requested', donation),
      shapeEmail('donation_subscription_charge_failed', donation),
      shapeEmail('donation_subscription_canceled', donation),
    ];
    const carrying = shaped
      .filter((s) => Object.values(s.merge).join(' ').includes('my coach'))
      .map((s) => s.variant);
    expect(carrying).toEqual([]);
    expect(shaped.map((s) => s.merge.amountDisplay)).toEqual(shaped.map(() => '$50.00 USD'));
  });

  it('the Active Player reminders offer no route the rules refuse their reader', () => {
    // Both reminders reach a member whose Active Player status is ending or has
    // ended, so every reader has held it. The one-time club-join grant reaches
    // only a member who never has, which makes it unreachable for this whole
    // audience; naming it would advertise a route the grant refuses.
    const read = (key: string) =>
      JSON.parse(
        readFileSync(join(process.cwd(), 'curated/email_templates', `${key}.json`), 'utf-8'),
      ) as { bodyTemplate: string };

    for (const key of ['active_player_expiry_upcoming', 'active_player_expiry_day_of']) {
      const body = read(key).bodyTemplate;
      // Narrow on purpose: the day-of reminder legitimately says club creation
      // is among the benefits that ended, which is a loss, not an offer.
      expect(body, key).not.toMatch(/Joining your first club/i);
      expect(body, key).not.toMatch(/club-join/i);
      // The routes that do reach this reader are still offered, and a free event
      // counts as well as a sanctioned one.
      expect(body, key).toMatch(/qualifying event/);
      expect(body, key).not.toMatch(/sanctioned/i);
      expect(body, key).toMatch(/vouched for/);
    }
  });

  it('the recurring-donation confirmation renders every field it declares', () => {
    const body = (
      JSON.parse(
        readFileSync(
          join(process.cwd(), 'curated/email_templates/donation_subscription_started.json'),
          'utf-8',
        ),
      ) as { bodyTemplate: string }
    ).bodyTemplate;
    for (const field of emailTemplateMergeFields('donation_subscription_started') ?? []) {
      expect(body, field).toContain(`{${field}}`);
    }
    expect(body).toContain('{startedDate}');
  });

  it('every registered variant key is reachable from a catalogued sample', () => {
    const reachable = new Set(CATALOG.flatMap((e) => e.samples.map((s) => s.variant)));
    for (const variant of listEmailTemplateKeys()) {
      expect(reachable.has(variant as EmailTemplateVariantKey), `variant ${variant} is registered but no shaper input reaches it`).toBe(true);
    }
  });
});
