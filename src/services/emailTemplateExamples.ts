/**
 * Example values for the merge fields of the email templates, one per field.
 *
 * The email log fills a template with these when it cannot show the real
 * message: one that carries a live sign-in link, or one whose text was not
 * kept. Every value is invented, so an example never holds anyone's data, and
 * every address is on footbag.org and opens nothing.
 *
 * Pure and database-free, like the registry that declares the fields.
 */
import { TIER_NAMES } from '../lib/tierNames';
import { shapeEmail } from './emailTemplateRegistry';

const SITE = 'https://footbag.org';

export const EMAIL_TEMPLATE_EXAMPLES: Readonly<Record<string, string>> = {
  actorName: 'Alex Example',
  adminNote: 'Administrator\'s note:\nThis is where the reason appears.\n\n',
  agePhrase: '3 days',
  amountDisplay: '$25.00',
  areaLabel: 'Finance',
  canceledBy: 'its organizers',
  carriedForwardBlock: 'No difference explained earlier was found again.',
  changedBy: 'its organizers',
  clubName: 'Example Footbag Club',
  comment: 'Please add the date of the event.',
  comparisonBlock: 'No nightly comparison has run yet.',
  countPhrase: '2 items',
  deadlineDate: '21 June 2030',
  decisionNoteLine: '\n\nNote from IFPA: Good luck with the event.',
  decisionSentence: 'removed it.',
  displayDate: '1 June 2030',
  displayDecision: 'Approved',
  division: 'Open Singles Net',
  divisionName: 'Open Doubles Net',
  donationCommentsBlock: 'No donation during this period carried a comment.',
  endReason: 'It was cancelled.',
  entrantName: 'Sam Example',
  eventDates: '1 June 2030',
  eventTitle: 'Example Open',
  expiryDate: '1 June 2030',
  extraClubName: 'Example Kickers',
  forTheRecordBlock: 'Nothing was resolved during this period.',
  galleryName: 'Example Gallery',
  gracePhrase: '90 days',
  guidelinesUrl: `${SITE}/example-guidelines`,
  headlinePhrase: 'Everything matched. Nothing needs a decision.',
  honorsNote: 'Your Hall of Fame honor came from those records and was removed too.\n\n',
  itemDescription: 'your photo captioned "Example Photo", uploaded on 1 June 2030',
  itemLines: `Housekeeping:\nExample task (Finance), waiting 3 days: ${SITE}/admin/work-queue/example`,
  itemUrl: `${SITE}/admin/work-queue/example`,
  joinerName: 'Sam Example',
  keptClubName: 'Example Footbag Club',
  leaderName: 'Alex Example',
  leadershipLine: ' You are still a co-leader.',
  liftReason: ' The reason given: This is where the reason appears.',
  liftedLine: '\n\nYour account is no longer restricted.',
  liftedSentence: 'Your account is no longer restricted. ',
  manageUrl: `${SITE}/events/example/manage`,
  memberName: 'Pat Example',
  needsAttentionBlock: 'Nothing outstanding.',
  note: 'This is where the reason appears.',
  organizerName: 'Alex Example',
  paymentDate: '1 June 2030',
  descriptor: 'Donation to IFPA',
  intervalPhrase: 'One-time payment',
  periodPhrase: '7 days',
  placeName: 'the news feed',
  placesPhrase: ' and published in the footbag.org news feed',
  postKind: 'community post',
  // Taken from the registry, which owns the line's wording and its directions.
  postLinkLine: shapeEmail('announce_approved', {
    memberName: '', subject: '', placesPhrase: '', postUrl: `${SITE}/news/example`,
  }).merge.postLinkLine ?? '',
  queueUrl: `${SITE}/admin/work-queue`,
  reason: 'This is where the reason appears.',
  reasonLine: '\nReason: This is where the reason appears.',
  reasonNote: 'The reason given:\n\nThis is where the reason appears.\n\n',
  referenceId: 'example-reference',
  refundNote: 'Any refund is arranged by the IFPA Treasurer outside footbag.org.\n\n',
  registrationSummary: 'Open Singles Net',
  reportsUrl: `${SITE}/admin/payments/reports`,
  resetUrl: `${SITE}/password/reset/example`,
  resultsUrl: `${SITE}/events/example/results`,
  reviewUrl: `${SITE}/admin/payments/reconciliation`,
  startedDate: '1 June 2030',
  subject: 'Example Announcement',
  tierLabel: TIER_NAMES.tier1,
  tierName: TIER_NAMES.tier1,
  title: 'Example Post',
  totalsBlock: 'No nightly report has been kept yet.',
  // No number: two templates share this field with different limits, both settings.
  ttlPhrase: '[the time limit]',
  untilDate: '1 June 2030',
  verifyUrl: `${SITE}/verify/example`,
  voucherName: 'Alex Example',
  whatChanged: 'your city',
  whatRemoved: 'the caption',
};

/** A template's text with every merge field replaced by its example value. */
export function fillTemplateWithExamples(text: string): string {
  return text.replace(/\{([a-z][a-zA-Z0-9]*)\}/g, (token, field: string) =>
    EMAIL_TEMPLATE_EXAMPLES[field] ?? token);
}
