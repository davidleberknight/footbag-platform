/**
 * Admin system-parameters service.
 *
 * Owns: shaping and validation for the one admin view over the runtime-mutable
 * configuration store, and the audited writes that change a value. Covers every
 * setting the stories list as an administrator's to change: membership prices,
 * payment, mail, media and sign-in limits, reminders, work-queue timing,
 * retention windows, the general settings, and each work-queue area's digest
 * switch (0 or 1, unset reading as off; a bounce from the area's address also
 * sets it to 0, from the SES feedback service). A setting nothing reads yet is
 * left off. Does not own the values' meaning at read time: each consuming
 * service still reads its own key through `configReader`, so a change here
 * reaches a job or a flow the next time it runs, with no redeploy.
 *
 * Required patterns: `system_config` is append-only, so a change is a new row
 * superseding the old one and never an update, and the row carries the acting
 * administrator and the reason they gave, cleaned with the shared text
 * sanitizer before it is validated. Every change needs a reason, and the page
 * shows it beside the value it changed, with the date, next to the default and
 * why that default was chosen. Every write appends one
 * `audit_entries` row in the same transaction as the configuration row, so a
 * value that changed always carries its record. Validation refuses a value
 * outside the safe range for its key rather than storing it, because these
 * values drive jobs that would otherwise fail far from the screen that set
 * them. The form posts beside each value the one it was drawn with, and only a
 * value that differs from it is a change, so saving a page opened earlier
 * never puts back what another administrator has changed since. Two
 * administrators changing one value is not refused: the later save wins.
 *
 * Invariants preserved: the payment retention window never falls below its
 * seven-year floor; the second Active Player reminder always falls
 * closer to the expiry than the first, since a later second reminder would
 * either duplicate the first or never send; a resolved reconciliation issue is
 * never kept for less than the Treasurer's summary interval, so no resolution
 * is deleted before a summary can report it; a scheduled price never starts on
 * a past date, because the store resolves the latest start at or before now
 * and a backdated row would silently do nothing; and one product has one price
 * in effect per start date. A newer entry for the same date starts a
 * millisecond after the latest one there, so it takes over and both stay on
 * record; an entry dated today starts at the current instant.
 *
 * The three emergency switches are rendered read-only, each in the section it
 * concerns, and this service holds no path that writes them. Halting payments
 * or mail is an operator action run by script, so the screen shows each
 * switch's state, when it took effect, and the script that changes it.
 *
 * Persistence: reads `system_config_current` and, for the history a price
 * change and a pause need to be reviewable, the `system_config` table itself;
 * writes `system_config` and `audit_entries`.
 *
 * Side effects: audit append only, `config.updated` for a changed value under
 * the `configuration` category and `config.price_scheduled` for a new membership
 * price under the `pricing` category. No mail, no work-queue item, no alarm.
 */
import { randomUUID } from 'crypto';
import { systemConfig, transaction, type SystemConfigRow } from '../db/db';
import { appendAuditEntry } from './auditService';
import { ConflictError, ValidationError } from './serviceErrors';
import { isUniqueConstraintError, runSqliteRead } from './sqliteRetry';
import type { PageViewModel } from '../types/page';
import type { OutcomeTone } from '../lib/outcomeNotice';
import { INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText } from '../lib/textSanitizer';
import { WORK_QUEUE_TOPICS, WORK_QUEUE_TOPIC_KEYS, topicRouteConfigKey } from './workQueueTaskTypes';

const PAGE_HREF = '/admin/system-parameters';
const PRICE_HREF = '/admin/system-parameters/pricing';
const REASON_MAX = 300;
const HISTORY_LIMIT = 20;

type RetentionDisposition = 'Anonymize' | 'Delete' | 'Hold';

interface ParameterSpec {
  key: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  defaultValue: number;
  /** Why the default is what it is, shown beside it. */
  defaultReason: string;
  helpText: string;
  disposition?: RetentionDisposition;
}

interface SectionSpec {
  title: string;
  /** Introduces the editable fields. */
  intro?: string;
  /** The read-only switches shown in this section, and what introduces them. */
  switchIntro?: string;
  switches?: SwitchSpec[];
  parameters: ParameterSpec[];
}

interface SwitchSpec {
  key: string;
  label: string;
  runningLabel: string;
  pausedLabel: string;
  operatorScript: string;
  defaultReason: string;
  helpText: string;
}

const PRICE_REASON = 'The price set in the IFPA membership rules.';
const PRICE_PRODUCTS: Array<{ key: string; label: string; defaultCents: number; defaultReason: string }> = [
  { key: 'tier1_price_cents', label: 'Tier 1 IFPA Member', defaultCents: 1000, defaultReason: PRICE_REASON },
  { key: 'tier2_price_cents', label: 'Tier 2 IFPA Organizer Member', defaultCents: 5000, defaultReason: PRICE_REASON },
];

// Above this, a United States charity taking a payment where the payer
// receives something in return owes them a written statement of how much is
// deductible. Membership dues are that kind of payment, and nothing on the
// platform watches for the threshold, so the screen says so where the price is
// set.
const DISCLOSURE_THRESHOLD_CENTS = 7500;

const SUMMARY_INTERVAL_KEY = 'reconciliation_summary_interval_days';
const ISSUE_RETENTION_KEY = 'reconciliation_expiry_days';

// Reasons more than one setting shares.
const CHECKOUT_LIMIT_REASON = 'Far more than one person needs, while stopping a flood of unfinished checkouts at Stripe.';
const WELL_ABOVE_USE_REASON = 'Well above what one person does in an hour.';
const CARRY_ON_REASON = 'Somebody who reaches the limit can carry on within the hour.';

const SECTIONS: SectionSpec[] = [
  {
    title: 'Donations and Payments',
    switchIntro: 'This switch stops money during an incident. It is set by a system administrator running a script on the host, never from this screen, so that stopping live payments stays a deliberate act with a record of who ran it.',
    switches: [
      {
        key: 'payments_paused',
        label: 'Pause payments',
        runningLabel: 'Payments are running',
        pausedLabel: 'Payments are paused',
        operatorScript: 'scripts/payments-pause.sh',
        defaultReason: 'Payments run normally; the pause is only for an incident.',
        helpText: 'While this is set, a new membership purchase, donation or paid event registration is refused before the payment provider is contacted at all. Money already in flight settles as normal.',
      },
    ],
    parameters: [
      {
        key: SUMMARY_INTERVAL_KEY,
        label: "Treasurer's summary interval",
        unit: 'days',
        min: 1,
        max: 90,
        defaultValue: 30,
        defaultReason: 'About once a month is enough, because the latest report is always on the site.',
        helpText: 'How often the reconciliation summary is emailed to the IFPA Treasurer.',
      },
      {
        key: 'reconciliation_window_days',
        label: 'Days compared each night',
        unit: 'days',
        min: 1,
        max: 60,
        defaultValue: 7,
        defaultReason: 'Stripe resends a missed payment notice for up to three days, so a week covers that with room to spare.',
        helpText: 'How far back the nightly comparison with Stripe looks. After an outage it looks back further by itself.',
      },
      {
        key: 'reconciliation_grace_minutes',
        label: 'Wait before comparing',
        unit: 'minutes',
        min: 1,
        max: 120,
        defaultValue: 30,
        defaultReason: "Gives our records and Stripe's time to catch up, so a normal delay is not reported as a problem.",
        helpText: 'How old a payment must be, in minutes, before the comparison judges it, so one still in progress is not reported.',
      },
      {
        key: ISSUE_RETENTION_KEY,
        label: 'Resolved issue retention',
        unit: 'days',
        min: 30,
        max: 3650,
        defaultValue: 90,
        defaultReason: 'Three times the usual summary interval, so the Treasurer sees each resolved issue before it is deleted.',
        helpText: 'How long a resolved reconciliation issue is kept after it is resolved, or after a nightly run last found it unchanged.',
      },
      {
        key: 'purchase_tier_rate_limit_per_hour',
        label: 'Membership purchases',
        unit: 'attempts per hour',
        min: 1,
        max: 100,
        defaultValue: 20,
        defaultReason: CHECKOUT_LIMIT_REASON,
        helpText: 'How many times an hour one member may start paying for a membership.',
      },
      {
        key: 'donation_rate_limit_per_hour',
        label: 'Donations',
        unit: 'attempts per hour',
        min: 1,
        max: 100,
        defaultValue: 20,
        defaultReason: CHECKOUT_LIMIT_REASON,
        helpText: 'How many times an hour one member may start a donation. Canceling a recurring donation has a separate count with the same limit.',
      },
      {
        key: 'event_registration_rate_limit_per_hour',
        label: 'Paid event registrations',
        unit: 'attempts per hour',
        min: 1,
        max: 100,
        defaultValue: 20,
        defaultReason: CHECKOUT_LIMIT_REASON,
        helpText: 'How many times an hour one member may start paying for an event registration.',
      },
    ],
  },
  {
    title: 'Email and Notifications',
    switchIntro: 'These two switches stop mail during an incident. They are set by a system administrator running a script on the host, never from this screen.',
    switches: [
      {
        key: 'email_outbox_paused',
        label: 'Pause outbound mail',
        runningLabel: 'Outbound mail is running',
        pausedLabel: 'Outbound mail is paused',
        operatorScript: 'scripts/outbound-mail-pause.sh',
        defaultReason: 'Mail runs normally; the pause is only for an incident.',
        helpText: 'While this is set, the sender stops sending. Nothing queued is lost, and everything waiting goes out when it is released.',
      },
      {
        key: 'bulk_send_paused',
        label: 'Stop bulk sending',
        runningLabel: 'Bulk sending is running',
        pausedLabel: 'Bulk sending is stopped',
        operatorScript: 'scripts/bulk-send-pause.sh',
        defaultReason: 'Bulk mail runs normally; the stop is only for a mailing that is going wrong.',
        helpText: 'Stops a newsletter or announcement without touching verification links, password resets and receipts, which keep going out. Unlike the automatic halt on bounces, this one is cleared only by a person.',
      },
    ],
    intro: 'How often the platform sends, how hard it tries, and when a member is reminded of an event they registered for or hears that their Active Player status is running out.',
    parameters: [
      {
        key: 'outbox_max_retry_attempts',
        label: 'Maximum send attempts',
        unit: 'attempts',
        min: 1,
        max: 20,
        defaultValue: 12,
        defaultReason: 'Twelve tries spread over three to six hours, so a mail outage of a few hours loses nothing.',
        helpText: 'How many times the sender retries one message before setting it aside for an administrator to look at. The wait between attempts grows each time, so raising this delays that hand-off by more than it looks.',
      },
      {
        key: 'outbox_poll_interval_seconds',
        label: 'Time between send runs',
        unit: 'seconds',
        min: 1,
        max: 3600,
        defaultValue: 30,
        defaultReason: 'When little is waiting, a verification or reset email leaves within about half a minute.',
        helpText: 'How often the sender looks for new mail to send. A longer gap is the wait a member sees before a verification link or a password reset arrives.',
      },
      {
        key: 'active_player_expiry_reminder_days_1',
        label: 'First Active Player reminder',
        unit: 'days before expiry',
        min: 1,
        max: 365,
        defaultValue: 30,
        defaultReason: 'Gives the member about a month to attend an event or ask for a vouch.',
        helpText: 'The first warning to a member whose Active Player status is about to lapse, counted in days before the end date.',
      },
      {
        key: 'active_player_expiry_reminder_days_2',
        label: 'Second Active Player reminder',
        unit: 'days before expiry',
        min: 1,
        max: 365,
        defaultValue: 7,
        defaultReason: 'A last reminder, with a week still left to act.',
        helpText: 'The second warning, which has to fall closer to the end date than the first one. A notice on the day itself is always sent and is not set here.',
      },
      {
        key: 'event_registration_reminder_days',
        label: 'Event registration reminder',
        unit: 'days before the event',
        min: 1,
        max: 365,
        defaultValue: 7,
        defaultReason: 'One week leaves time to arrange travel or withdraw.',
        helpText: 'How long before an event starts each confirmed registrant is reminded of it. Each registrant is reminded once.',
      },
      {
        key: 'event_results_reminder_days',
        label: 'Event results reminder',
        unit: 'days before the results deadline',
        min: 1,
        max: 19,
        defaultValue: 5,
        defaultReason: 'Comes about two weeks after the event, with five days left to upload.',
        helpText: 'How long before an event\'s 20-day results deadline each of its organizers is reminded to upload the results. A sanctioned event\'s organizers get a second reminder the day after the deadline if results are still missing.',
      },
      {
        key: 'admin_queue_digest_interval_days',
        label: 'Work-queue digest interval',
        unit: 'days',
        min: 1,
        max: 30,
        defaultValue: 1,
        defaultReason: 'One daily list replaces an email for every item, so administrators keep reading them.',
        helpText: 'How often each administrator is emailed the list of open work-queue items.',
      },
      {
        key: 'admin_queue_stale_escalation_days',
        label: 'Unclaimed item escalation',
        unit: 'days',
        min: 1,
        max: 90,
        defaultValue: 3,
        defaultReason: 'Volunteers get a few days to pick an item up before everybody is told.',
        helpText: 'How long a work-queue item may wait unclaimed before it is listed, once, in the daily escalation email to every administrator.',
      },
      {
        key: 'admin_inactivity_alert_days',
        label: 'Administrator inactivity alert',
        unit: 'days',
        min: 1,
        max: 3650,
        defaultValue: 180,
        defaultReason: 'About six months, so a holiday or a busy season does not raise an alert.',
        helpText: 'How long an administrator may go without logging in before the others are alerted to recruit a replacement.',
      },
      {
        key: 'announce_send_rate_limit_per_day',
        label: 'Announcements per member',
        unit: 'announcements per day',
        min: 1,
        max: 10,
        defaultValue: 1,
        defaultReason: "One a day keeps any one member from filling everybody's inbox.",
        helpText: 'How many community announcements one member may have published in 24 hours. An administrator can still allow an extra one when approving it.',
      },
      {
        // At least 2, so one waiting receipt cannot keep bulk mail out of a run.
        key: 'outbox_batch_limit',
        label: 'Messages per send run',
        unit: 'messages',
        min: 2,
        max: 100,
        defaultValue: 10,
        defaultReason: 'With a run every 30 seconds, this sends up to about 1,200 emails an hour.',
        helpText: 'The most messages sent in one run, of every kind together.',
      },
      {
        key: 'outbox_bulk_batch_limit',
        label: 'Bulk messages per send run',
        unit: 'messages',
        min: 1,
        max: 100,
        defaultValue: 5,
        defaultReason: 'Half of a usual run, so a newsletter goes out steadily and never holds up a password reset.',
        helpText: 'The most of one run that newsletters and announcements may take. Verification links, password resets and receipts always go first.',
      },
      {
        key: 'outbox_retry_base_seconds',
        label: 'First wait after a failed send',
        unit: 'seconds',
        min: 10,
        max: 3600,
        defaultValue: 60,
        defaultReason: 'Starts short and grows, so a brief fault clears quickly and a long one does not use up every try.',
        helpText: 'How long the sender waits before it tries a failed message again. The wait doubles each time, up to one hour.',
      },
      {
        key: 'outbox_throttle_retry_seconds',
        label: 'Wait when the mail provider is busy',
        unit: 'seconds',
        min: 10,
        max: 3600,
        defaultValue: 120,
        defaultReason: 'A short pause, within the ten minutes our mail provider suggests.',
        helpText: 'How long a message waits when the mail provider asks the platform to slow down. This does not use up one of its attempts.',
      },
      {
        key: 'outbox_sending_lease_seconds',
        label: 'Time before a stuck message is set aside',
        unit: 'seconds',
        min: 300,
        max: 3600,
        defaultValue: 600,
        defaultReason: 'Ten minutes is far longer than one email takes, so only a truly stuck one is set aside.',
        helpText: 'How long a message may stay part-way through sending before it is set aside for an administrator to look at.',
      },
      {
        key: 'bounce_rate_alarm_threshold_per_10k',
        label: 'Bounce rate that stops bulk mail',
        unit: 'bounces per 10,000 sent',
        min: 50,
        max: 500,
        defaultValue: 500,
        defaultReason: 'Above the 2 percent our mail provider advises, so only a mailing that is clearly going wrong is stopped.',
        helpText: 'Newsletters and announcements stop when bounces reach this rate. 500 is five percent.',
      },
      {
        key: 'complaint_rate_alarm_threshold_per_10k',
        label: 'Spam report rate that stops bulk mail',
        unit: 'reports per 10,000 sent',
        min: 5,
        max: 50,
        defaultValue: 25,
        defaultReason: 'One spam report in a mailing of 500 does not stop it, but two do.',
        helpText: 'Newsletters and announcements stop when spam reports reach this rate. 25 is a quarter of one percent.',
      },
      {
        key: 'bulk_halt_min_sent_in_window',
        label: 'Messages sent before those rates count',
        unit: 'messages',
        min: 100,
        max: 2000,
        defaultValue: 500,
        defaultReason: 'With fewer emails than this, one or two failures would look like a serious problem.',
        helpText: 'How many messages must have been sent recently before the two rates above are judged, so one bounce on a quiet day stops nothing.',
      },
    ],
  },
  {
    title: 'Media Uploads',
    intro: 'How much a member may share. Administrators are held only to the two limits on one submit. Each limit has a highest value, and a value above it is refused.',
    parameters: [
      {
        key: 'photo_upload_rate_limit_per_hour',
        label: 'Photos per hour',
        unit: 'photos per hour',
        min: 1,
        max: 200,
        defaultValue: 30,
        defaultReason: 'Enough for seven full submits in an hour, while stopping mass uploading.',
        helpText: 'How many photos one member may share in an hour, counting each photo. A member who reaches it is told how long to wait before sharing more.',
      },
      {
        key: 'photo_upload_max_files_per_submit',
        label: 'Photos per submit',
        unit: 'photos',
        min: 1,
        max: 20,
        defaultValue: 4,
        defaultReason: 'A small batch, well below the highest value of 20.',
        helpText: 'How many photos a member may choose in one Share Media submit. The file picker and the server both hold to it.',
      },
      {
        key: 'photo_upload_max_file_mb',
        label: 'Size per photo',
        unit: 'MB',
        min: 1,
        max: 25,
        defaultValue: 25,
        defaultReason: 'The largest photo the site can accept, so members rarely need to shrink one.',
        helpText: 'The largest single photo a member may share. Every photo is stored as a smaller copy whatever its original size, so this bounds the upload rather than what is kept.',
      },
      {
        key: 'photo_upload_max_submit_mb',
        label: 'Total per submit',
        unit: 'MB',
        min: 1,
        max: 250,
        defaultValue: 50,
        defaultReason: 'Room for two photos of the largest size, or four of ordinary size.',
        helpText: 'The most that all the photos in one submit may come to together. It bounds how much one submit holds on the server while it is processed.',
      },
      {
        key: 'avatar_upload_rate_limit_per_hour',
        label: 'Profile photo uploads',
        unit: 'uploads per hour',
        min: 1,
        max: 100,
        defaultValue: 10,
        defaultReason: WELL_ABOVE_USE_REASON,
        helpText: 'How many times an hour one member may upload a profile photo.',
      },
      {
        key: 'video_submission_rate_limit_per_hour',
        label: 'Video links',
        unit: 'links per hour',
        min: 1,
        max: 200,
        defaultValue: 20,
        defaultReason: 'Well above what one person shares in an hour, while stopping mass posting.',
        helpText: 'How many video links one member may submit in an hour.',
      },
      {
        key: 'media_edit_rate_limit_per_hour',
        label: 'Media edits',
        unit: 'edits per hour',
        min: 1,
        max: 500,
        defaultValue: 60,
        defaultReason: 'About one edit a minute, well above ordinary use.',
        helpText: 'How many times an hour one member may edit or delete their own photos and videos.',
      },
      {
        key: 'gallery_write_rate_limit_per_hour',
        label: 'Gallery changes',
        unit: 'changes per hour',
        min: 1,
        max: 500,
        defaultValue: 30,
        defaultReason: WELL_ABOVE_USE_REASON,
        helpText: 'How many times an hour one member may create, change or delete a gallery.',
      },
    ],
  },
  {
    title: 'Sign-In and Abuse Limits',
    intro: 'How often one person may try something before they are asked to wait, how long a sign-in and an emailed link last, and how far one address may go. Each limit counts attempts within a time window. Loosen one when real members are being stopped, and tighten one when somebody is abusing it.',
    // Every attempt limit starts at 1, never 0, because a zero would refuse
    // everybody, the administrator who set it included.
    parameters: [
      {
        key: 'jwt_expiry_hours', label: 'Session length', unit: 'hours', min: 1, max: 168, defaultValue: 24,
        defaultReason: 'A member who visits every day rarely has to log in again, and an unused login ends within a day.',
        helpText: 'How long a member stays logged in before they have to log in again. It applies to sessions that start after the change.',
      },
      {
        key: 'login_rate_limit_max_attempts', label: 'Login attempts', unit: 'attempts', min: 1, max: 100, defaultValue: 10,
        defaultReason: 'Allows for honest typing mistakes, while stopping repeated guessing.',
        helpText: 'How many times one email address may be tried from one internet address before both have to wait. No account is locked.',
      },
      {
        key: 'login_rate_limit_window_minutes', label: 'Login attempt window', unit: 'minutes', min: 1, max: 1440, defaultValue: 15,
        defaultReason: 'Long enough to catch repeated guessing in one sitting.',
        helpText: 'The time over which those login attempts are counted.',
      },
      {
        key: 'login_cooldown_minutes', label: 'Wait after too many logins', unit: 'minutes', min: 1, max: 1440, defaultValue: 30,
        defaultReason: 'Longer than the counting time, so a guesser cannot simply carry on when it ends.',
        helpText: 'How long somebody who reaches the login limit has to wait before trying again.',
      },
      {
        key: 'login_account_rate_limit_max_attempts', label: 'Login attempts per account', unit: 'attempts', min: 1, max: 1000, defaultValue: 30,
        defaultReason: 'Three times the limit for one internet address, so a member using several devices is not stopped.',
        helpText: 'How many times one account may be tried from everywhere together. It stops a guesser who keeps changing internet address.',
      },
      {
        key: 'login_account_rate_limit_window_minutes', label: 'Login attempts per account window', unit: 'minutes', min: 1, max: 1440, defaultValue: 60,
        defaultReason: 'A full hour, so slower guessing from many places is still counted.',
        helpText: 'The time over which attempts on one account are counted.',
      },
      {
        key: 'register_rate_limit_max_attempts', label: 'Registrations', unit: 'attempts', min: 1, max: 1000, defaultValue: 10,
        defaultReason: 'Enough for a family or small club on one connection, while stopping automated sign-ups.',
        helpText: 'How many registrations one internet address may try. Raise it for a day when many people register on the same connection, such as at an event.',
      },
      {
        key: 'register_rate_limit_window_minutes', label: 'Registration window', unit: 'minutes', min: 1, max: 1440, defaultValue: 15,
        defaultReason: 'Short, so a group signing up together waits only a few minutes.',
        helpText: 'The time over which registrations are counted.',
      },
      {
        key: 'verify_resend_rate_limit_max_attempts', label: 'Verification email requests', unit: 'requests', min: 1, max: 100, defaultValue: 3,
        defaultReason: "Enough for an email that went astray, without letting anybody flood a person's inbox.",
        helpText: 'How many times somebody may ask for their verification email to be sent again.',
      },
      {
        key: 'verify_resend_rate_limit_window_minutes', label: 'Verification email window', unit: 'minutes', min: 1, max: 1440, defaultValue: 60,
        defaultReason: 'Allows time for a slow email to arrive before asking again.',
        helpText: 'The time over which those requests are counted.',
      },
      {
        key: 'email_verify_expiry_hours', label: 'Verification link lifetime', unit: 'hours', min: 1, max: 168, defaultValue: 24,
        defaultReason: 'A full day to find the email, whatever time it was sent.',
        helpText: 'How long a verification link works after it is sent. An expired one is replaced by asking for a new one.',
      },
      {
        key: 'password_reset_rate_limit_max_attempts', label: 'Password reset requests', unit: 'requests', min: 1, max: 100, defaultValue: 5,
        defaultReason: 'Enough for a genuine member, while stopping repeated requests used to find out who has an account.',
        helpText: 'How many times somebody may ask for a password reset email.',
      },
      {
        key: 'password_reset_rate_limit_window_minutes', label: 'Password reset window', unit: 'minutes', min: 1, max: 1440, defaultValue: 60,
        defaultReason: 'Counted by the hour, so a member who runs out can try again the same day.',
        helpText: 'The time over which password reset requests are counted.',
      },
      {
        key: 'password_reset_expiry_hours', label: 'Password reset link lifetime', unit: 'hours', min: 1, max: 24, defaultValue: 1,
        defaultReason: 'Kept short because a reset link gives control of the account.',
        helpText: 'How long a password reset link works after it is sent. Anybody who can read the email can use the link, so keep it short.',
      },
      {
        key: 'password_change_rate_limit_max_attempts', label: 'Password change attempts', unit: 'attempts', min: 1, max: 100, defaultValue: 10,
        defaultReason: 'Allows for mistyping, while stopping somebody guessing the current password.',
        helpText: 'How many times a logged-in member may try to change their password.',
      },
      {
        key: 'password_change_rate_limit_window_minutes', label: 'Password change window', unit: 'minutes', min: 1, max: 1440, defaultValue: 15,
        defaultReason: 'The same length as the login attempt window.',
        helpText: 'The time over which password change attempts are counted.',
      },
      {
        key: 'hp_claim_rate_limit_max_per_member', label: 'Record claims per member', unit: 'claims', min: 1, max: 100, defaultValue: 5,
        defaultReason: 'Most people have only one or two old records to claim.',
        helpText: 'How many old accounts or competition records one member may try to claim.',
      },
      {
        key: 'hp_claim_rate_limit_max_per_ip', label: 'Record claims per internet address', unit: 'claims', min: 1, max: 1000, defaultValue: 30,
        defaultReason: 'Lets several members claim from one connection, while limiting one person using many accounts.',
        helpText: 'How many claims may be tried from one internet address, whoever makes them.',
      },
      {
        key: 'hp_claim_view_rate_limit_max_per_member', label: 'Claim pages opened per member', unit: 'pages', min: 1, max: 1000, defaultValue: 60,
        defaultReason: "Generous, so comparing people with the same name never uses up a member's claims.",
        helpText: 'How many records a member may open to look at before claiming one. Looking does not count as a claim.',
      },
      {
        key: 'hp_claim_view_rate_limit_max_per_ip', label: 'Claim pages opened per internet address', unit: 'pages', min: 1, max: 1000, defaultValue: 60,
        defaultReason: 'Generous for people, but low enough to stop a program working through every record.',
        helpText: 'How many of those pages may be opened from one internet address, whoever opens them.',
      },
      {
        key: 'hp_claim_rate_limit_window_minutes', label: 'Record claim window', unit: 'minutes', min: 1, max: 1440, defaultValue: 60,
        defaultReason: CARRY_ON_REASON,
        helpText: 'The time over which claims, and claim pages opened, are counted.',
      },
      {
        key: 'declared_anchor_rate_limit_max_per_member', label: 'Old emails and surnames', unit: 'entries', min: 1, max: 100, defaultValue: 10,
        defaultReason: "More than most people have, while stopping guesses at other people's old details.",
        helpText: 'How many old email addresses and former surnames a member may add while looking for their old records.',
      },
      {
        key: 'declared_anchor_rate_limit_window_minutes', label: 'Old emails and surnames window', unit: 'minutes', min: 1, max: 10080, defaultValue: 60,
        defaultReason: CARRY_ON_REASON,
        helpText: 'The time over which those entries are counted.',
      },
      {
        key: 'link_help_request_rate_limit_max_per_member', label: 'Requests for help linking a record', unit: 'requests', min: 1, max: 100, defaultValue: 3,
        defaultReason: 'A member has only one open request at a time, so three leaves room for corrections.',
        helpText: 'How many times a member may ask an administrator to link an old record for them.',
      },
      {
        key: 'link_help_request_rate_limit_window_minutes', label: 'Help request window', unit: 'minutes', min: 1, max: 10080, defaultValue: 1440,
        defaultReason: 'Counted over a full day, because a volunteer answers each request by hand.',
        helpText: 'The time over which those requests are counted. One day is 1440 minutes.',
      },
      {
        key: 'member_search_rate_limit_max_per_member', label: 'Member searches per member', unit: 'searches', min: 1, max: 1000, defaultValue: 30,
        defaultReason: 'One every two seconds, more than a person needs but too slow for copying the member list.',
        helpText: 'How many member searches one member may run. It stops somebody copying the member list.',
      },
      {
        key: 'member_search_rate_limit_max_per_ip', label: 'Member searches per internet address', unit: 'searches', min: 1, max: 1000, defaultValue: 60,
        defaultReason: 'Twice the limit for one member, so two people can search from the same connection.',
        helpText: 'How many member searches may run from one internet address, whoever runs them.',
      },
      {
        key: 'member_search_rate_limit_window_minutes', label: 'Member search window', unit: 'minutes', min: 1, max: 1440, defaultValue: 1,
        defaultReason: 'Short, so a member who reaches the limit waits a minute at most.',
        helpText: 'The time over which member searches are counted.',
      },
      {
        key: 'vouch_rate_limit_max_per_hour', label: 'Vouches', unit: 'vouches', min: 1, max: 100, defaultValue: 5,
        defaultReason: 'Deliberately cautious, because each vouch gives somebody member benefits.',
        helpText: 'How many members one person may vouch for.',
      },
      {
        key: 'vouch_rate_limit_window_minutes', label: 'Vouching window', unit: 'minutes', min: 1, max: 1440, defaultValue: 60,
        defaultReason: 'Somebody vouching for a larger group can carry on within the hour.',
        helpText: 'The time over which vouches are counted.',
      },
      {
        key: 'curator_write_rate_limit_per_hour', label: 'Curator media saves', unit: 'saves per hour', min: 1, max: 1000, defaultValue: 60,
        defaultReason: 'About one save a minute, a steady pace for one person.',
        helpText: 'How many times an hour one administrator may save curated media. Raise it for a large sitting of new clips.',
      },
      {
        key: 'profile_edit_rate_limit_per_hour', label: 'Profile edits', unit: 'edits per hour', min: 1, max: 200, defaultValue: 20,
        defaultReason: "Well above ordinary use, while limiting how often the site has to check members' web links.",
        helpText: 'How many times an hour one member may save changes to their profile.',
      },
      {
        key: 'media_flag_rate_limit_per_hour', label: 'Media reports', unit: 'reports per hour', min: 1, max: 100, defaultValue: 10,
        defaultReason: 'Enough for a member who finds several problems, while stopping false reports in bulk.',
        helpText: 'How many photos and videos one member may report in an hour.',
      },
      {
        key: 'club_report_rate_limit_per_hour', label: 'Club reports', unit: 'reports per hour', min: 1, max: 100, defaultValue: 10,
        defaultReason: 'Enough for a member who knows several clubs, while stopping false reports in bulk.',
        helpText: 'How many times an hour one member may report that a club is no longer active.',
      },
      {
        key: 'onboarding_birth_date_change_max', label: 'Birth date changes during sign-up', unit: 'changes', min: 1, max: 10, defaultValue: 3,
        defaultReason: "Enough to fix a typing mistake, too few to guess somebody else's date of birth.",
        helpText: 'How many times somebody may change their date of birth before they finish signing up. It counts the whole sign-up, not an hour.',
      },
      {
        // At least 20, so an administrator can always work through a queue.
        key: 'work_queue_resolve_rate_limit_per_hour', label: 'Work-queue actions', unit: 'actions per hour', min: 20, max: 1000, defaultValue: 120,
        defaultReason: 'Two a minute, faster than anybody can review items properly.',
        helpText: 'How many work-queue items one administrator may settle in an hour.',
      },
      {
        key: 'bootstrap_claim_rate_limit_max_per_member', label: 'First administrator claims per member', unit: 'attempts', min: 1, max: 100, defaultValue: 5,
        defaultReason: 'Enough for a mistyped code; this is used only to set up or recover an administrator.',
        helpText: 'How many times one member may try to claim the first administrator role.',
      },
      {
        key: 'bootstrap_claim_rate_limit_max_per_ip', label: 'First administrator claims per internet address', unit: 'attempts', min: 1, max: 100, defaultValue: 5,
        defaultReason: 'The same as the limit for one member, because only one named person should be trying.',
        helpText: 'How many of those attempts may come from one internet address, whoever makes them.',
      },
      {
        key: 'bootstrap_claim_rate_limit_window_minutes', label: 'First administrator claim window', unit: 'minutes', min: 1, max: 1440, defaultValue: 60,
        defaultReason: "The code lasts 24 hours, so an hour's wait still leaves time to use it.",
        helpText: 'The time over which those attempts are counted.',
      },
    ],
  },
  {
    title: 'Data Retention and Cleanup',
    intro: 'Retention means three different things on this screen, so each window says which. Anonymize keeps the record and clears the personal details in it. Delete removes the row outright, and is used only where the row is the personal data. Hold states how long an archive must keep something, and never deletes anything.',
    parameters: [
      {
        key: 'member_cleanup_grace_days',
        label: 'Deleted account grace period',
        unit: 'days',
        min: 1,
        max: 3650,
        defaultValue: 90,
        disposition: 'Anonymize',
        defaultReason: 'Gives administrators time to settle payments and records before the details are gone.',
        helpText: 'How long a deleted account keeps its personal details before they are cleared. Results and honors survive, because the record stays and only the person is severed from it.',
      },
      {
        key: 'deceased_cleanup_grace_days',
        label: 'Deceased member grace period',
        unit: 'days',
        min: 1,
        max: 3650,
        defaultValue: 30,
        disposition: 'Anonymize',
        defaultReason: 'A month to notice and correct a mistake before anything is lost.',
        helpText: 'How long the platform waits after a member is recorded as deceased before clearing their contact details. The window exists so a wrongly recorded death can be corrected before anything is lost.',
      },
      {
        key: 'payment_retention_days',
        label: 'Payment record retention',
        unit: 'days',
        min: 2555,
        max: 36500,
        defaultValue: 2555,
        disposition: 'Anonymize',
        defaultReason: 'Seven years, longer than the three years US tax guidance asks for most records.',
        helpText: 'How long a payment keeps the payer’s identifying details. The financial record itself is never removed. It cannot be set below seven years (2555 days).',
      },
      {
        key: 'outbox_retention_days',
        label: 'Sent message retention',
        unit: 'days',
        min: 1,
        max: 3650,
        defaultValue: 90,
        disposition: 'Delete',
        defaultReason: 'Questions about a particular email usually come within weeks, so three months is ample.',
        helpText: 'How long a copy of a message sent to one person is kept before it is deleted, address and text together. A message waiting for an administrator’s review is kept until it is reviewed, and the time is counted from then. The record of what went out to a list names no recipient and is kept permanently, so it is not governed by this.',
      },
      {
        key: 'audit_retention_days',
        label: 'Audit record retention',
        unit: 'days',
        min: 2555,
        max: 36500,
        defaultValue: 2555,
        disposition: 'Delete',
        defaultReason: 'Seven years, the same as payment records, so a change can be traced for as long as a payment.',
        helpText: 'How long an audit record is kept. The daily cleanup deletes records older than this. It cannot be set below seven years (2555 days), the period the record must be kept.',
      },
      {
        key: 'ballot_retention_days',
        label: 'Ballot hold',
        unit: 'days',
        min: 1,
        max: 36500,
        defaultValue: 2555,
        disposition: 'Hold',
        defaultReason: 'Seven years, so a past vote can still be checked if it is questioned.',
        helpText: 'How long voting records must be kept. Nothing deletes them, because disposing of IFPA vote records is a decision for the association rather than a maintenance job. Seven years is the baseline.',
      },
      {
        key: 'unfinished_account_cleanup_days',
        label: 'Unfinished account cleanup',
        unit: 'days',
        min: 30,
        max: 3650,
        defaultValue: 90,
        defaultReason: "Three months to come back and finish, after which the person's details should not be kept.",
        disposition: 'Delete',
        helpText: 'How long an account whose sign-up was never finished may sit unused before it is deleted.',
      },
      {
        key: 'token_cleanup_threshold_days',
        label: 'Old emailed link cleanup',
        unit: 'days',
        min: 1,
        max: 365,
        defaultValue: 7,
        defaultReason: 'These links have already been used or run out, so a week is only tidying time.',
        disposition: 'Delete',
        helpText: 'How long the record of a used or expired emailed link is kept before it is deleted.',
      },
    ],
  },
  {
    title: 'General',
    intro: 'Settings that belong to no other section.',
    parameters: [
      {
        key: 'active_player_duration_days',
        label: 'Active Player duration',
        unit: 'days',
        min: 365,
        max: 3650,
        defaultValue: 730,
        defaultReason: 'The two-year period set in the IFPA membership rules.',
        helpText: 'How long Active Player status lasts once it is granted. IFPA sets this, so change it only when IFPA changes its rule.',
      },
      {
        key: 'media_page_size',
        label: 'Items per media page',
        unit: 'items',
        min: 12,
        max: 96,
        defaultValue: 24,
        defaultReason: 'Divides evenly into rows of two, three or four.',
        helpText: 'How many photos, videos or galleries one page shows.',
      },
      {
        key: 'system_health_window_hours',
        label: 'System health period',
        unit: 'hours',
        min: 1,
        max: 8760,
        defaultValue: 24,
        defaultReason: 'One full day, so every daily job should appear once.',
        helpText: 'How far back the System Health page counts mail and scheduled jobs. The bounce and spam report rates that stop bulk mail are judged over the same period.',
      },
    ],
  },
  {
    title: 'Work-Queue Area Digests',
    intro: "Whether each work-queue area's group address receives a daily list of that area's unclaimed items. Switch an area on only once its Google Workspace group exists and has received a test post.",
    // Unseeded on purpose: no row reads as off, so a fresh database keeps every
    // item in the administrators' own digests until an area is turned on here.
    parameters: WORK_QUEUE_TOPIC_KEYS.map((topic) => {
      const area = WORK_QUEUE_TOPICS[topic];
      return {
        key: topicRouteConfigKey(topic),
        label: `${area.label} area digest`,
        unit: '1 = on, 0 = off',
        min: 0,
        max: 1,
        defaultValue: 0,
        defaultReason: "Off until the area's group address is ready, so no item goes where nobody reads it.",
        helpText: `1 sends the ${area.label} area's items in a daily digest to ${area.address} instead of each administrator's own digest; 0 keeps them in each administrator's digest. A bounce or spam report from that address switches it back to 0.`,
      };
    }),
  },
];

export const EDITABLE_PARAMETER_KEYS: readonly string[] =
  SECTIONS.flatMap((section) => section.parameters.map((p) => p.key));

const SPEC_BY_KEY = new Map<string, ParameterSpec>(
  SECTIONS.flatMap((section) => section.parameters.map((p) => [p.key, p] as const)),
);

export interface ParameterFieldViewModel {
  key: string;
  label: string;
  value: string;
  /** The value this page was first drawn with, posted back beside `value`. */
  drawnValue: string;
  defaultValue: string;
  defaultReason: string;
  unit: string;
  helpText: string;
  /** When and why the value last changed; empty where nobody has changed it. */
  lastChangedLabel: string;
  lastChangeReason: string;
  isChanged: boolean;
  dispositionLabel: string;
  hasDisposition: boolean;
  errorMessage: string;
  hasError: boolean;
}

export interface ParameterSectionViewModel {
  title: string;
  intro: string;
  switchIntro: string;
  switches: SwitchViewModel[];
  fields: ParameterFieldViewModel[];
}

export interface SwitchViewModel {
  key: string;
  label: string;
  stateLabel: string;
  isPaused: boolean;
  sinceLabel: string;
  reasonText: string;
  hasReason: boolean;
  operatorScript: string;
  defaultReason: string;
  helpText: string;
}

export interface PriceEntryViewModel {
  amountLabel: string;
  effectiveLabel: string;
  reasonText: string;
  isInForce: boolean;
  stateLabel: string;
}

export interface PriceProductViewModel {
  key: string;
  label: string;
  currentAmountLabel: string;
  defaultAmountLabel: string;
  defaultReason: string;
  entries: PriceEntryViewModel[];
  hasEntries: boolean;
}

export interface PriceFormFields {
  priceKey: string;
  amountUsd: string;
  effectiveStartDate: string;
  reason: string;
}

export interface SystemParametersContent {
  sections: ParameterSectionViewModel[];
  priceProducts: PriceProductViewModel[];
  priceOptions: Array<{ value: string; label: string; selected: boolean }>;
  priceFields: PriceFormFields;
  priceHelpText: string;
  reason: string;
  reasonMax: number;
  formAction: string;
  priceFormAction: string;
  savedMessage: string;
  savedTone: OutcomeTone;
  errorList: string[];
  hasErrors: boolean;
  fieldErrors: Record<string, string>;
  priceErrorList: string[];
  hasPriceErrors: boolean;
  priceFieldErrors: Record<string, string>;
}

export interface ParameterUpdateInput {
  values: Record<string, string>;
  /** What the page showed for each key when it was drawn. A key without one is
   *  compared with the stored value instead. */
  drawnValues?: Record<string, string>;
  reason: string;
}

export interface PriceScheduleInput {
  priceKey: string;
  amountUsd: string;
  effectiveStartDate: string;
  reason: string;
}

interface PageOptions {
  saved?: 'parameters' | 'unchanged' | 'price';
  submittedValues?: Record<string, string>;
  submittedDrawnValues?: Record<string, string>;
  submittedReason?: string;
  fieldErrors?: Record<string, string>;
  submittedPrice?: PriceScheduleInput;
  priceFieldErrors?: Record<string, string>;
}

/**
 * Whole cents from an amount typed the way money is written, with or without a
 * decimal part. Returns null for anything that is not a plain positive amount,
 * so the caller reports one clear message rather than storing a rounded guess.
 */
export function parseUsdToCents(raw: string): number | null {
  const text = raw.trim().replace(/^\$/, '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(text)) return null;
  const [dollars, fraction = ''] = text.split('.');
  const cents = Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function formatCentsAsUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * A whole non-negative count. Rejects decimals, signs and anything with other
 * characters in it, so a mistyped value is refused at the form rather than
 * silently truncated into a job's interval or window.
 */
export function parseCountValue(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d{1,9}$/.test(text)) return null;
  return Number(text);
}

// Stored timestamps are UTC; naming the zone stops an administrator reading the
// figure as their own clock.
function tsDisplay(iso: string): string {
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function configRowId(): string {
  return `cfg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function readCurrentRows(): Map<string, SystemConfigRow> {
  const rows = systemConfig.listCurrent.all() as SystemConfigRow[];
  return new Map(rows.map((row) => [row.config_key, row]));
}

function currentNumber(rows: Map<string, SystemConfigRow>, spec: ParameterSpec): number {
  const row = rows.get(spec.key);
  if (!row) return spec.defaultValue;
  const parsed = parseCountValue(row.value_json);
  return parsed === null ? spec.defaultValue : parsed;
}

/**
 * The row somebody set, if anybody has. The one the database was built with
 * carries a note on what the key means, which nobody gave as a reason, so it
 * reads as a value nobody has changed.
 */
function rowSetByAPerson(row: SystemConfigRow | undefined): SystemConfigRow | undefined {
  return row?.id.startsWith('seed-') ? undefined : row;
}

function shapeSwitch(spec: SwitchSpec, row: SystemConfigRow | undefined): SwitchViewModel {
  const isPaused = row?.value_json.trim() === '1';
  const setRow = rowSetByAPerson(row);
  return {
    key: spec.key,
    label: spec.label,
    stateLabel: isPaused ? spec.pausedLabel : spec.runningLabel,
    isPaused,
    sinceLabel: setRow ? tsDisplay(setRow.effective_start_at) : 'since the platform was built',
    reasonText: setRow?.reason_text ?? '',
    hasReason: Boolean(setRow?.reason_text),
    operatorScript: spec.operatorScript,
    defaultReason: spec.defaultReason,
    helpText: spec.helpText,
  };
}

/**
 * The administrator's reason, cleaned before it is checked so a reason that is
 * only markup counts as empty and the limit measures what is stored. An empty
 * one is refused with the caller's message, or let through where the caller
 * gives none because nothing is changing. Any refusal is recorded beside the
 * submission's other field errors rather than thrown, so the form shows every
 * problem at once.
 */
function cleanReason(raw: string, errors: Record<string, string>, emptyMessage?: string): string {
  const cleaned = sanitizeUserText(raw, 'single_line');
  if (cleaned.status === 'invalid_encoding') {
    errors.reason = INVALID_TEXT_ENCODING_MESSAGE;
    return '';
  }
  if (!cleaned.text) {
    if (emptyMessage) errors.reason = emptyMessage;
  } else if (cleaned.text.length > REASON_MAX) {
    errors.reason = `Reason: at most ${REASON_MAX} characters.`;
  }
  return cleaned.text;
}

function validateOne(spec: ParameterSpec, raw: string): { value: number } | { error: string } {
  const parsed = parseCountValue(raw);
  if (parsed === null) {
    return { error: `${spec.label}: enter a whole number of ${spec.unit}.` };
  }
  if (parsed < spec.min) {
    return { error: `${spec.label}: ${spec.min} is the lowest value allowed.` };
  }
  if (parsed > spec.max) {
    return { error: `${spec.label}: ${spec.max} is the highest value allowed.` };
  }
  return { value: parsed };
}

export const adminSystemParametersService = {
  getSystemParametersPage(opts: PageOptions = {}): PageViewModel<SystemParametersContent> {
    return runSqliteRead('admin system parameters page', () => {
      const currentRows = readCurrentRows();
      const submitted = opts.submittedValues;
      const fieldErrors = opts.fieldErrors ?? {};

      const sections: ParameterSectionViewModel[] = SECTIONS.map((section) => ({
        title: section.title,
        intro: section.intro ?? '',
        switchIntro: section.switchIntro ?? '',
        switches: (section.switches ?? []).map((spec) => shapeSwitch(spec, currentRows.get(spec.key))),
        fields: section.parameters.map((spec) => {
          const stored = String(currentNumber(currentRows, spec));
          const error = fieldErrors[spec.key] ?? '';
          const setRow = rowSetByAPerson(currentRows.get(spec.key));
          return {
            key: spec.key,
            label: spec.label,
            value: submitted ? (submitted[spec.key] ?? stored) : stored,
            drawnValue: opts.submittedDrawnValues?.[spec.key] ?? stored,
            defaultValue: String(spec.defaultValue),
            defaultReason: spec.defaultReason,
            unit: spec.unit,
            helpText: spec.helpText,
            lastChangedLabel: setRow ? tsDisplay(setRow.effective_start_at) : '',
            lastChangeReason: setRow?.reason_text ?? '',
            isChanged: setRow !== undefined,
            dispositionLabel: spec.disposition ?? '',
            hasDisposition: spec.disposition !== undefined,
            errorMessage: error,
            hasError: error.length > 0,
          };
        }),
      }));

      const priceProducts: PriceProductViewModel[] = PRICE_PRODUCTS.map((product) => {
        const history = systemConfig.listHistoryByKey.all(
          product.key,
          HISTORY_LIMIT,
        ) as SystemConfigRow[];
        const currentRow = currentRows.get(product.key);
        const currentCents = currentRow
          ? (parseCountValue(currentRow.value_json) ?? product.defaultCents)
          : product.defaultCents;
        return {
          key: product.key,
          label: product.label,
          currentAmountLabel: formatCentsAsUsd(currentCents),
          defaultAmountLabel: formatCentsAsUsd(product.defaultCents),
          defaultReason: product.defaultReason,
          entries: history.map((row, index) => {
            const isInForce = currentRow !== undefined && row.id === currentRow.id;
            // The history is newest first, so a newer entry for the same date
            // is the one directly before this and takes over from it.
            const isReplaced =
              history[index - 1]?.effective_start_at.slice(0, 10) === row.effective_start_at.slice(0, 10);
            const isScheduled = !isReplaced
              && (currentRow === undefined || row.effective_start_at > currentRow.effective_start_at);
            return {
              amountLabel: formatCentsAsUsd(parseCountValue(row.value_json) ?? 0),
              effectiveLabel: tsDisplay(row.effective_start_at),
              reasonText: row.reason_text,
              isInForce,
              stateLabel: isInForce ? 'In force' : isScheduled ? 'Scheduled' : 'Superseded',
            };
          }),
          hasEntries: history.length > 0,
        };
      });

      const submittedPrice = opts.submittedPrice;
      const priceFieldErrors = opts.priceFieldErrors ?? {};
      const priceErrorList = Object.values(priceFieldErrors);
      const errorList = Object.values(fieldErrors);
      const savedMessage =
        opts.saved === 'parameters'
          ? 'Saved. Each changed value is picked up the next time the job or flow that reads it runs.'
          : opts.saved === 'unchanged'
            ? 'Nothing changed, so nothing was saved.'
            : opts.saved === 'price'
              ? 'Saved. The new price applies from its start date, or at once if that is today.'
              : '';

      return {
        seo: { title: 'System Parameters', noindex: true },
        page: {
          sectionKey: 'admin',
          pageKey: 'admin_system_parameters',
          title: 'System Parameters',
          instructions: {
            what: 'Settings the platform reads while it runs, such as limits, time windows and membership prices.',
            why: 'To change how the platform behaves without a deployment.',
            how: 'Edit a value and say why you are changing it. Schedule a new membership price together with the date it starts.',
            headsUp: [
              'A change takes effect the next time the job or flow that reads it runs.',
              'Every change is recorded in the audit log with the reason you give, and every scheduled price with its start date.',
              'The emergency switches are shown for reference only. An operator changes them with a script.',
              'A value outside its safe range is refused, and a price cannot start in the past.',
            ],
          },
        },
        content: {
          sections,
          priceProducts,
          priceOptions: PRICE_PRODUCTS.map((product) => ({
            value: product.key,
            label: product.label,
            selected: submittedPrice?.priceKey === product.key,
          })),
          priceFields: {
            priceKey: submittedPrice?.priceKey ?? '',
            amountUsd: submittedPrice?.amountUsd ?? '',
            effectiveStartDate: submittedPrice?.effectiveStartDate ?? '',
            reason: submittedPrice?.reason ?? '',
          },
          priceHelpText: `A price is changed by scheduling a new one. Past entries cannot be edited or removed, and a scheduled price starts on the date you choose. Dues above ${formatCentsAsUsd(DISCLOSURE_THRESHOLD_CENTS)} oblige a United States charity to tell the payer in writing how much of the payment is deductible and what they received for it, and nothing on the platform checks for that.`,
          reason: opts.submittedReason ?? '',
          reasonMax: REASON_MAX,
          formAction: PAGE_HREF,
          priceFormAction: PRICE_HREF,
          savedMessage,
          savedTone: opts.saved === 'unchanged' ? 'info' : 'ok',
          errorList,
          hasErrors: errorList.length > 0,
          fieldErrors,
          priceErrorList,
          hasPriceErrors: priceErrorList.length > 0,
          priceFieldErrors,
        },
      };
    });
  },

  /**
   * Validates every value the administrator edited, meaning it differs from
   * the one the page was drawn with, then writes the ones that change what is
   * stored, each as a new superseding row with its own audit entry, all in one
   * transaction. A single invalid value, or a change with no reason, refuses
   * the whole submission, so an administrator never lands half of a set of
   * related changes. A save that changes nothing needs no reason.
   */
  updateParameters(input: ParameterUpdateInput, actorMemberId: string): { changedKeys: string[] } {
    const errors: Record<string, string> = {};
    const accepted = new Map<string, number>();

    for (const key of EDITABLE_PARAMETER_KEYS) {
      const spec = SPEC_BY_KEY.get(key)!;
      const raw = input.values[key];
      if (raw === undefined || raw === input.drawnValues?.[key]) continue;
      const result = validateOne(spec, raw);
      if ('error' in result) errors[key] = result.error;
      else accepted.set(key, result.value);
    }

    const currentRows = readCurrentRows();
    const firstReminderKey = 'active_player_expiry_reminder_days_1';
    const secondReminderKey = 'active_player_expiry_reminder_days_2';
    const first =
      accepted.get(firstReminderKey) ??
      currentNumber(currentRows, SPEC_BY_KEY.get(firstReminderKey)!);
    const second =
      accepted.get(secondReminderKey) ??
      currentNumber(currentRows, SPEC_BY_KEY.get(secondReminderKey)!);
    if (!errors[firstReminderKey] && !errors[secondReminderKey] && second >= first) {
      errors[secondReminderKey] =
        'Second Active Player reminder: it has to be fewer days before expiry than the first reminder.';
    }

    const summaryInterval =
      accepted.get(SUMMARY_INTERVAL_KEY) ??
      currentNumber(currentRows, SPEC_BY_KEY.get(SUMMARY_INTERVAL_KEY)!);
    const issueRetention =
      accepted.get(ISSUE_RETENTION_KEY) ??
      currentNumber(currentRows, SPEC_BY_KEY.get(ISSUE_RETENTION_KEY)!);
    if (!errors[SUMMARY_INTERVAL_KEY] && !errors[ISSUE_RETENTION_KEY] && issueRetention < summaryInterval) {
      errors[ISSUE_RETENTION_KEY] =
        "Resolved issue retention: it cannot be shorter than the Treasurer's summary interval.";
    }

    const changed = [...accepted.entries()].filter(
      ([key, value]) => value !== currentNumber(currentRows, SPEC_BY_KEY.get(key)!),
    );
    const isChanging = changed.length > 0 || Object.keys(errors).length > 0;
    const reason = cleanReason(
      input.reason, errors,
      isChanging ? 'Reason: say why you are changing these values.' : undefined,
    );

    if (Object.keys(errors).length) {
      throw new ValidationError('Some values need attention.', { fieldErrors: errors });
    }
    if (!changed.length) return { changedKeys: [] };

    const now = nowIso();
    try {
      transaction(() => {
        for (const [key, value] of changed) {
          const previous = currentNumber(currentRows, SPEC_BY_KEY.get(key)!);
          systemConfig.insert.run(
            configRowId(),
            now,
            key,
            String(value),
            now,
            reason,
            actorMemberId,
          );
          appendAuditEntry({
            actionType: 'config.updated',
            actorType: 'admin',
            actorMemberId,
            entityType: 'system_config',
            entityId: key,
            reasonText: reason,
            metadata: { previousValue: previous, newValue: value },
          });
        }
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ConflictError('That value was changed a moment ago. Reload the page and try again.');
      }
      throw err;
    }

    return { changedKeys: changed.map(([key]) => key) };
  },

  /**
   * Adds one price to a product's schedule. The store resolves the latest
   * start at or before now, so a date in the past would either do nothing or
   * silently undo a later price; both are refused here rather than stored. An
   * entry dated today starts now, any other at the start of its day, and
   * either one a millisecond after the latest entry already on that date, so
   * the newest entry for a date is the one that applies.
   */
  schedulePrice(input: PriceScheduleInput, actorMemberId: string): void {
    const errors: Record<string, string> = {};
    const product = PRICE_PRODUCTS.find((p) => p.key === input.priceKey);
    if (!product) errors.priceKey = 'Membership: choose which membership the price is for.';

    const cents = parseUsdToCents(input.amountUsd ?? '');
    if (cents === null) errors.amountUsd = 'Amount: enter an amount in dollars, for example 12.50.';
    else if (cents <= 0) errors.amountUsd = 'Amount: the price has to be more than zero.';

    const date = (input.effectiveStartDate ?? '').trim();
    const now = nowIso();
    const dayStart = `${date}T00:00:00.000Z`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      errors.effectiveStartDate = 'Start date: enter a date.';
    } else {
      // A day past its month's end parses as one in the next month, so the date
      // has to read back as it was typed.
      const parsed = new Date(dayStart);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== dayStart) {
        errors.effectiveStartDate = 'Start date: that is not a real date.';
      } else if (date < now.slice(0, 10)) {
        errors.effectiveStartDate =
          'Start date: a price cannot start in the past, because the platform reads whichever price started most recently.';
      }
    }

    const reason = cleanReason(
      input.reason ?? '', errors,
      'Reason: say why the price is changing, for example an IFPA rule change or a board decision.',
    );

    if (Object.keys(errors).length) {
      throw new ValidationError('The price change needs attention.', { fieldErrors: errors });
    }

    const currentRows = readCurrentRows();
    const currentRow = currentRows.get(product!.key);
    const previousCents = currentRow
      ? (parseCountValue(currentRow.value_json) ?? product!.defaultCents)
      : product!.defaultCents;

    transaction(() => {
      // A negative limit reads the whole history, newest start first.
      const latestOnDate = (systemConfig.listHistoryByKey.all(product!.key, -1) as SystemConfigRow[])
        .find((row) => row.effective_start_at.startsWith(date));
      const earliest = date === now.slice(0, 10) ? now : dayStart;
      const effectiveStartAt = latestOnDate && latestOnDate.effective_start_at >= earliest
        ? new Date(Date.parse(latestOnDate.effective_start_at) + 1).toISOString()
        : earliest;
      systemConfig.insert.run(
        configRowId(),
        now,
        product!.key,
        String(cents),
        effectiveStartAt,
        reason,
        actorMemberId,
      );
      appendAuditEntry({
        actionType: 'config.price_scheduled',
        actorType: 'admin',
        actorMemberId,
        entityType: 'system_config',
        entityId: product!.key,
        reasonText: reason,
        metadata: {
          previousValueCents: previousCents,
          newValueCents: cents,
          effectiveStartAt,
        },
      });
    });
  },
};
