/**
 * SystemHealthService -- the operator's read view of platform health.
 *
 * Owns: the view model for the admin system-health page, the small health
 * summary the admin dashboard shows as badges, and the alarm banner every admin
 * page carries (unacknowledged alarms, and alarms unable to arrive because the
 * worker that reads them has stopped). Reads only; every number on the
 * page comes from data another service already wrote. Does not own: draining
 * the outbound-email queue (CommunicationService), running the scheduled jobs
 * or their run records (OperationsPlatformService), the per-message email log
 * (EmailLogService), or the alarm lifecycle (SystemAlarmService).
 *
 * Audience: admin only. The page reports volumes, statuses and timings, never
 * a recipient address or a message body: the per-message detail an operator
 * sometimes needs lives on the email log, which applies its own disclosure
 * rules, and this page links there rather than reproducing it.
 *
 * Required patterns:
 *   - The pause switch is reported, never operated. Pausing outbound email is
 *     an emergency lever whose home is the configuration surface; showing its
 *     state here so an operator is not misled by an empty queue is a different
 *     thing from offering the toggle.
 *   - Dead-lettered messages are counted over all time while everything else is
 *     counted over the configured window, because a message that exhausted its
 *     retries still needs attention after the window closes. It, and a message
 *     held for manual review, stays urgent until an administrator reviews it.
 *   - A count of waiting or failed mail links to the email log with dates that
 *     run from the oldest message counted to today, because the log's own
 *     default covers only the last week and would hide the oldest ones.
 *   - The window is read at request time from the administrator-configurable
 *     setting, floor-clamped so a bad value cannot produce an empty page.
 *   - The release rate and the bulk-stream halt are read from the same
 *     configuration keys and the same evaluation the drain itself uses, never
 *     recomputed here, so the page cannot report a pacing the worker is not
 *     actually applying.
 *
 * Jobs: a job is reported overdue by the same rule, and from the same job
 * registry, that the worker's missed-run heartbeat uses, so the page and the
 * alarm cannot disagree about which job is late. Every registered job is listed,
 * one that has never run included. The banner asks a different question, whether
 * the worker runs at all, so there a failed run counts as a run.
 *
 * Persistence: reads outbox_emails, system_job_runs, system_alarm_events and
 * system_config_current directly, and reaches ses_events only through the
 * drain's own feedback evaluation rather than querying it a second time.
 * Writes nothing.
 *
 * Side effects: none.
 *
 * Service shape: object-literal singleton (`systemHealthService`); no adapters.
 */
import { outbox, systemJobRuns } from '../db/db';
import { runSqliteRead } from './sqliteRetry';
import { readIntConfig, readHealthWindowHours } from './configReader';
import { config } from '../config/env';
import { systemAlarmService } from './systemAlarmService';
import { evaluateBulkFeedbackHalt } from './communicationService';
import { JOBS, listHighFrequencyJobNames } from './jobRegistry';
import { isJobOverdue } from '../lib/jobSchedule';
import type { PageViewModel } from '../types/page';

const RECENT_RUN_LIMIT = 25;
const HOUR_MS = 60 * 60 * 1000;

// Every status the outbox CHECK constraint admits, in the order an operator
// reads them: what is waiting, what is moving, what arrived, then the three
// kinds of trouble. Listing them here rather than deriving them from the rows
// present means a status with no messages shows as zero instead of vanishing.
const OUTBOX_STATUSES = [
  'pending', 'sending', 'sent', 'failed', 'dead_letter', 'manual_review',
] as const;

interface OutboxStatusViewModel {
  statusLabel: string;
  count: number;
  href: string;
}

interface JobHealthViewModel {
  jobName: string;
  lastStatusLabel: string;
  lastRunDisplay: string | null;
  lastSuccessDisplay: string | null;
  lastSuccessAgeLabel: string;
  runsInWindow: number;
  failuresInWindow: number;
  hasFailures: boolean;
  hasNeverSucceeded: boolean;
  isOverdue: boolean;
}

interface JobRunViewModel {
  jobName: string;
  startedAtDisplay: string;
  finishedAtDisplay: string | null;
  statusLabel: string;
  isFailure: boolean;
  lastError: string | null;
}

export interface SystemHealthContent {
  windowLabel: string;
  outbox: {
    statuses: OutboxStatusViewModel[];
    backlogCount: number;
    hasBacklog: boolean;
    deadLetterCount: number;
    hasDeadLetter: boolean;
    deadLetterHref: string;
    // How many of that all-time figure an administrator has dispositioned. The
    // total stays as the story requires, because a reviewed failure is still a
    // message that never arrived; the split is what says whether any of them
    // are still waiting on a person.
    deadLetterReviewedLabel: string | null;
    sendingPaused: boolean;
    pausedLabel: string;
  };
  /**
   * How the drain is releasing mail: the per-pass sizes, what is waiting on
   * each stream, and whether the bulk stream is currently stopped on feedback.
   * An operator running a staged send reads this to know whether the run is
   * moving, and an operator who sees a bulk backlog reads it to know why.
   */
  pacing: {
    passLimit: number;
    bulkPassLimit: number;
    pollIntervalSeconds: number;
    throughputNote: string;
    transactionalPending: number;
    bulkPending: number;
    hasBulkPending: boolean;
    bulkPaused: boolean;
    bulkHalted: boolean;
    bulkStateLabel: string;
    bulkHaltNote: string | null;
    bulkPausedNote: string | null;
  };
  delivery: {
    sentInWindow: number;
    bounceCount: number;
    complaintCount: number;
    bounceRateLabel: string;
    complaintRateLabel: string;
    hasSendVolume: boolean;
  };
  jobs: {
    summaries: JobHealthViewModel[];
    hasNoRunYet: boolean;
    recentRuns: JobRunViewModel[];
    hasRecentRuns: boolean;
  };
  alarms: {
    activeCount: number;
    hasActive: boolean;
    href: string;
  };
}

export interface SystemHealthBadges {
  deadLetterCount: number;
  manualReviewCount: number;
  activeAlarmCount: number;
  sendingPaused: boolean;
  hasUrgent: boolean;
  /** One finished sentence per thing wanting attention, already pluralized, so
   *  the dashboard renders them rather than assembling copy from counts.
   *
   *  Unacknowledged alarms are deliberately absent: `activeAlarmCount` carries
   *  that fact, and the dashboard gives alarms a row of their own with a link
   *  to the surface that acknowledges them. A sentence here as well would put
   *  the same condition in two places, where the second one leads nowhere. */
  attentionNotes: string[];
}

interface StatusCountRow { status: string; n: number; oldest: string }
interface StreamCountRow { stream: string; n: number }

interface JobSummaryRow {
  job_name: string;
  last_started_at: string | null;
  last_success_at: string | null;
  runs_in_window: number;
  failures_in_window: number;
  last_status: string | null;
}

interface JobRunRow {
  id: string;
  job_name: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  last_error: string | null;
}

// Stored timestamps are UTC. This page is read while an incident is being
// reconstructed, so the zone is on the face of the figure rather than assumed.
function tsDisplay(iso: string | null): string | null {
  return iso ? `${iso.slice(0, 19).replace('T', ' ')} UTC` : null;
}

function titleize(value: string): string {
  const words = value.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** How long ago a timestamp was, in the coarsest unit that still reads
 *  usefully. An operator scanning this page wants "3 days ago", not a
 *  duration they have to subtract themselves. */
function ageLabel(iso: string | null, nowMs: number): string {
  if (!iso) return 'never';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 'unknown';
  const minutes = Math.max(0, Math.floor((nowMs - then) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

/** A share of the send volume, to one decimal place, or a dash when nothing
 *  was sent in the window: zero out of zero is not a rate of nought. */
function rateLabel(numerator: number, denominator: number): string {
  if (denominator <= 0) return '--';
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

/** A threshold stored in ten-thousandths, read back as the per cent it means. */
function per10kLabel(value: number): string {
  return `${value / 100}%`;
}

/** The email log listing one status: from the oldest message counted to today
 *  where there is one, and otherwise the log's ordinary browse. */
function emailLogHref(status: string, oldest: string | undefined, nowMs: number): string {
  const p = new URLSearchParams({ status });
  if (oldest) {
    p.set('from', oldest.slice(0, 10));
    p.set('to', new Date(nowMs).toISOString().slice(0, 10));
  }
  return `/admin/email-log?${p.toString()}`;
}

function windowLabelFor(hours: number): string {
  return `the last ${hours} hour${hours === 1 ? '' : 's'}`;
}

function windowStartIso(hours: number, nowMs: number): string {
  return new Date(nowMs - hours * HOUR_MS).toISOString();
}

/** Every registered job's run summary, plus any job that still has runs but has
 *  left the registry, by name. The run table alone cannot show a job that has
 *  never run, so each registered job without a row gets an empty one, whose
 *  missing last start is what marks it as never run. */
function readJobSummaries(sinceIso: string): JobSummaryRow[] {
  const rows = systemJobRuns.summarizeByJob.all(sinceIso, sinceIso) as JobSummaryRow[];
  const seen = new Set(rows.map((row) => row.job_name));
  const neverRun = JOBS.filter((job) => !seen.has(job.name)).map((job) => ({
    job_name: job.name,
    last_started_at: null,
    last_success_at: null,
    runs_in_window: 0,
    failures_in_window: 0,
    last_status: null,
  }));
  return [...rows, ...neverRun].sort((a, b) => (a.job_name < b.job_name ? -1 : 1));
}

/** Whether a job has gone longer than its cadence plus grace without a success,
 *  judged by the same rule the missed-run alarm uses. That rule measures a job
 *  with no success from when the worker started. This process cannot see that,
 *  so it measures a job that has never run from its own start: a deploy starts
 *  both together, so a site just started, or a job just added, gets its full
 *  first period before it reads as late. A job the registry no longer declares
 *  is never overdue, and one that has run without succeeding is reported as
 *  such rather than as overdue. */
function isRowOverdue(row: JobSummaryRow, nowMs: number): boolean {
  const job = JOBS.find((j) => j.name === row.job_name);
  if (!job) return false;
  return isJobOverdue(
    job,
    { lastSuccessAt: row.last_success_at, lastStartedAt: row.last_started_at },
    new Date(nowMs),
    row.last_started_at === null ? new Date(nowMs - process.uptime() * 1000) : null,
  );
}

/** Whether the worker has stopped running its jobs, judged over the jobs it runs
 *  most often. A run that failed still shows the worker running, so each job is
 *  measured from its last run, successful or not, by the overdue rule's own
 *  limit, and one job still running is enough to clear the worker. A job that
 *  has never run says nothing while another has; when none ever has, they are
 *  measured from this process's own start, as a never-run job is above. */
function hasWorkerStopped(rows: JobSummaryRow[], nowMs: number): boolean {
  const watched = new Set(listHighFrequencyJobNames());
  const frequent = rows.filter((row) => watched.has(row.job_name));
  const haveRun = frequent.filter((row) => row.last_started_at !== null);
  const judged = haveRun.length > 0 ? haveRun : frequent;
  return judged.length > 0 && judged.every((row) => {
    const started = row.last_started_at;
    const succeeded = row.last_success_at;
    const lastRunAt = succeeded !== null && (started === null || succeeded > started) ? succeeded : started;
    return isRowOverdue({ ...row, last_success_at: lastRunAt }, nowMs);
  });
}

/** Whether to warn that a job has never succeeded: it has run and not
 *  succeeded, or its first run is overdue. */
function hasNeverSucceeded(row: JobSummaryRow, nowMs: number): boolean {
  return row.last_success_at === null
    && (row.last_started_at !== null || isRowOverdue(row, nowMs));
}


/** The line every admin page carries while an alarm needs answering or alarms
 *  cannot arrive. Either line may be absent; the banner itself is absent when
 *  both are. */
export interface AdminAlarmBanner {
  alarmLine: string | null;
  alarmHref: string;
  alarmLinkLabel: string;
  feedStalledLine: string | null;
}

export const systemHealthService = {
  /**
   * The admin-wide alarm banner. Alarms reach this application only through the
   * worker, which reads them from their queue, so a stopped worker is also the
   * one failure the alarm list itself can never show. The web process therefore
   * judges the worker from the database, over the jobs the worker runs most
   * often: when none of them has run within its cadence plus grace, the banner
   * says alarms are not reaching the console. A failed run counts as a run,
   * because a job that runs and fails shows the worker is running; the failure
   * itself is the health page's and the missed-run alarm's to report. The line
   * appears only where the alarm feed is configured, since an environment with
   * no feed receives no alarms here in any case.
   */
  getAdminAlarmBanner(): AdminAlarmBanner | null {
    return runSqliteRead('admin alarm banner', () => {
      const active = systemAlarmService.countActiveUnacknowledged();
      let feedStalled = false;
      if (config.alarmQueueUrl && config.alarmTopicArns.length > 0) {
        const nowMs = Date.now();
        feedStalled = hasWorkerStopped(readJobSummaries(windowStartIso(readHealthWindowHours(), nowMs)), nowMs);
      }
      if (active === 0 && !feedStalled) return null;
      return {
        alarmLine: active === 0 ? null
          : active === 1 ? '1 platform alarm needs attention.'
          : `${active} platform alarms need attention.`,
        alarmHref: '/admin/alarms',
        alarmLinkLabel: 'View Platform Alarms',
        feedStalledLine: feedStalled
          ? 'Alarms are not reaching this page: the background worker has stopped running its jobs. Alarm emails still arrive.'
          : null,
      };
    });
  },

  /** The counts the admin dashboard shows as badges, without shaping the whole
   *  health page for them.
   *
   *  Reads run through the shared helper so a contended database renders the
   *  standard temporarily-unavailable page rather than falling to the generic
   *  handler, which shows the same page under a 500. */
  getHealthBadges(): SystemHealthBadges {
    return runSqliteRead('admin dashboard health badges', () => this.readHealthBadges());
  },

  readHealthBadges(): SystemHealthBadges {
    // Unreviewed, not all-time. A dead-lettered or held message an administrator has
    // already read and dispositioned is a fact the health page keeps reporting;
    // it is not work waiting today, and leaving it in the urgent signal would
    // hold that signal open for the ninety days the row survives, with nothing
    // anyone could do about it.
    const deadLetterCount = (outbox.countDeadLetterUnreviewed.get() as { n: number }).n;
    const manualReviewCount = (outbox.countManualReviewUnreviewed.get() as { n: number }).n;
    const activeAlarmCount = systemAlarmService.countActiveUnacknowledged();
    const sendingPaused = readIntConfig('email_outbox_paused', 0) === 1;
    const attentionNotes: string[] = [];
    if (sendingPaused) attentionNotes.push('Email sending is paused.');
    if (deadLetterCount > 0) {
      attentionNotes.push(deadLetterCount === 1
        ? 'One message was dead-lettered.'
        : `${deadLetterCount} messages were dead-lettered.`);
    }
    if (manualReviewCount > 0) {
      attentionNotes.push(manualReviewCount === 1
        ? 'One message is held for manual review.'
        : `${manualReviewCount} messages are held for manual review.`);
    }
    // The scheduled jobs are half of what the health page reports, so the badge
    // reads them too: a job failing, stuck mid-run, or that has never once
    // succeeded is exactly the quiet failure a dashboard exists to surface.
    const windowHours = readHealthWindowHours();
    const since = windowStartIso(windowHours, Date.now());
    // Only jobs the registry still runs: a retired job's last row is never
    // reaped or pruned, so counting it would hold a note on the dashboard for
    // ever with nothing an administrator could do about it.
    const registered = new Set(JOBS.map((job) => job.name));
    const jobRows = readJobSummaries(since)
      .filter((row) => registered.has(row.job_name));
    const failing = jobRows.filter((r) => r.failures_in_window > 0).length;
    if (failing > 0) {
      attentionNotes.push(failing === 1
        ? 'One scheduled job failed recently.'
        : `${failing} scheduled jobs failed recently.`);
    }
    // A job that has never run is counted once, by the never-succeeded note.
    const overdue = jobRows
      .filter((r) => r.last_success_at !== null && isRowOverdue(r, Date.now())).length;
    if (overdue > 0) {
      attentionNotes.push(overdue === 1
        ? 'One scheduled job is overdue.'
        : `${overdue} scheduled jobs are overdue.`);
    }
    const neverSucceeded = jobRows.filter((r) => hasNeverSucceeded(r, Date.now())).length;
    if (neverSucceeded > 0) {
      attentionNotes.push(neverSucceeded === 1
        ? 'One scheduled job has never succeeded.'
        : `${neverSucceeded} scheduled jobs have never succeeded.`);
    }
    const stuck = jobRows.filter((r) => r.last_status === 'running').length;
    if (stuck > 0) {
      attentionNotes.push(stuck === 1
        ? 'One scheduled job is still marked as running.'
        : `${stuck} scheduled jobs are still marked as running.`);
    }
    // A queue with items in it is normal; one whose oldest message predates the
    // window is a queue that has stopped moving.
    const oldestPending = (outbox.oldestPendingAt.get() as { oldest: string | null }).oldest;
    if (oldestPending !== null && oldestPending < since) {
      attentionNotes.push('Mail has been waiting to go out longer than the health window.');
    }
    return {
      deadLetterCount,
      manualReviewCount,
      activeAlarmCount,
      sendingPaused,
      hasUrgent: attentionNotes.length > 0,
      attentionNotes,
    };
  },

  getSystemHealthPage(): PageViewModel<SystemHealthContent> {
    return runSqliteRead('admin system health page', () => this.readSystemHealthPage());
  },

  readSystemHealthPage(): PageViewModel<SystemHealthContent> {
    const nowMs = Date.now();
    const windowHours = readHealthWindowHours();
    const since = windowStartIso(windowHours, nowMs);

    // What was sent is a volume figure and is windowed; what is waiting or in
    // trouble is a backlog figure and is counted over all time, so a queue stuck
    // since before the window reads as stuck rather than as empty.
    const statusCounts = new Map<string, number>();
    const oldestByStatus = new Map<string, string>();
    for (const row of outbox.countByUnsentStatus.all() as StatusCountRow[]) {
      statusCounts.set(row.status, row.n);
      oldestByStatus.set(row.status, row.oldest);
    }
    const backlogCount = (statusCounts.get('pending') ?? 0) + (statusCounts.get('sending') ?? 0);
    const deadLetterCount = (outbox.countDeadLetterAllTime.get() as { n: number }).n;
    const sendingPaused = readIntConfig('email_outbox_paused', 0) === 1;

    // The drain's own evaluation, which already carries the windowed sent count
    // and the feedback counts it judged on. Reading them back from it rather
    // than re-running the same two aggregates is what makes this page report
    // the figures the worker actually acted on, instead of a second set that
    // could differ by whatever landed between the two reads.
    const bulkPaused = readIntConfig('bulk_send_paused', 0) === 1;
    const halt = evaluateBulkFeedbackHalt(nowMs);
    // The two halves are measured over the same window but not over the same
    // messages: the denominator is what was sent inside it, the numerator is
    // the feedback that arrived inside it, which can concern mail sent before
    // it. This is a volume comparison rather than a cohort rate, and a busy
    // recovery period can put it above one hundred per cent. Feedback does now
    // name the message that caused it, so a cohort rate is buildable; which
    // denominator it ought to use is its own decision and is not taken here.
    const sentInWindow = halt.sentInWindow;
    const bounceCount = halt.bounceCount;
    const complaintCount = halt.complaintCount;
    statusCounts.set('sent', sentInWindow);

    // The drain's own view of itself, read from the same places the drain reads
    // it, so the page cannot report a pacing the worker is not using.
    const pendingByStream = new Map<string, number>();
    for (const row of outbox.countPendingByStream.all() as StreamCountRow[]) {
      pendingByStream.set(row.stream, row.n);
    }
    const bulkPending = pendingByStream.get('bulk') ?? 0;
    const passLimit = readIntConfig('outbox_batch_limit', 10);
    const bulkPassLimit = readIntConfig('outbox_bulk_batch_limit', 5);
    const pollIntervalSeconds = readIntConfig('outbox_poll_interval_seconds', 30);
    const haltLimitLabel = halt.reason === 'complaint_rate'
      ? per10kLabel(readIntConfig('complaint_rate_alarm_threshold_per_10k', 25))
      : per10kLabel(readIntConfig('bounce_rate_alarm_threshold_per_10k', 500));
    // Read back from the same ten-thousandths the halt compared, not recomputed
    // from the counts at a coarser precision. Rendering one decimal of percent
    // against a two-decimal threshold produces a notice that contradicts
    // itself: one complaint in 401 sent halts at exactly 25 per ten-thousand
    // and would display "is 0.2% of what was sent, at or above the 0.25%
    // limit". The number shown has to be the number that decided.
    const haltRateLabel = halt.reason === 'complaint_rate'
      ? per10kLabel(halt.complaintPer10k)
      : per10kLabel(halt.bouncePer10k);
    const haltMeasure = halt.reason === 'complaint_rate' ? 'complaint rate' : 'bounce rate';

    const summaryRows = readJobSummaries(since);
    const runRows = systemJobRuns.listRecentRuns.all(
      JSON.stringify(listHighFrequencyJobNames()),
      RECENT_RUN_LIMIT,
    ) as JobRunRow[];
    const activeAlarmCount = systemAlarmService.countActiveUnacknowledged();

    return {
      seo: { title: 'System Health', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_system_health', title: 'System Health',
        instructions: {
          what: 'Shows how the platform is running right now: outbound email, delivery feedback, scheduled jobs and open alarms.',
          why: 'To spot a failing job or a mail problem early.',
          how: 'Read it top to bottom. Counts cover the window shown unless a row says otherwise.',
        },
      },
      content: {
        windowLabel: windowLabelFor(windowHours),
        outbox: {
          statuses: OUTBOX_STATUSES.map((status) => ({
            statusLabel: titleize(status),
            count: statusCounts.get(status) ?? 0,
            href: emailLogHref(status, oldestByStatus.get(status), nowMs),
          })),
          backlogCount,
          hasBacklog: backlogCount > 0,
          deadLetterCount,
          hasDeadLetter: deadLetterCount > 0,
          deadLetterHref: emailLogHref('dead_letter', oldestByStatus.get('dead_letter'), nowMs),
          deadLetterReviewedLabel: deadLetterCount > 0
            ? `${(outbox.countDeadLetterReviewed.get() as { n: number }).n} of ${deadLetterCount} reviewed`
            : null,
          sendingPaused,
          pausedLabel: sendingPaused ? 'Paused' : 'Draining',
        },
        pacing: {
          passLimit,
          bulkPassLimit,
          pollIntervalSeconds,
          throughputNote:
            `Up to ${passLimit} message${passLimit === 1 ? '' : 's'} every `
            + `${pollIntervalSeconds} second${pollIntervalSeconds === 1 ? '' : 's'}, `
            + `of which at most ${bulkPassLimit} may be bulk. Transactional mail fills `
            + 'each pass first, so a bulk run never delays it.',
          transactionalPending: pendingByStream.get('transactional') ?? 0,
          bulkPending,
          hasBulkPending: bulkPending > 0,
          bulkPaused,
          bulkHalted: halt.halted && !bulkPaused,
          // The operator switch outranks the feedback halt in what it says,
          // because it is the answer to "why has this stopped": somebody
          // stopped it, and no rate falling back will restart it.
          bulkStateLabel: bulkPaused
            ? 'Stopped by operator'
            : (halt.halted ? 'Stopped on feedback' : 'Draining'),
          bulkHaltNote: (halt.halted && !bulkPaused)
            ? `Bulk sending is stopped: the ${haltMeasure} over ${windowLabelFor(windowHours)} `
              + `is ${haltRateLabel} of what was sent, at or above the ${haltLimitLabel} limit. `
              + 'Transactional mail is unaffected and still going out. Sending resumes on its own '
              + 'once the rate falls back inside the window.'
            : null,
          bulkPausedNote: bulkPaused
            ? 'Bulk sending is stopped by an operator. Queued bulk messages are being kept, '
              + 'not discarded, and go out when it is cleared. Transactional mail is unaffected '
              + 'and still going out. This does not clear itself.'
            : null,
        },
        delivery: {
          sentInWindow,
          bounceCount,
          complaintCount,
          bounceRateLabel: rateLabel(bounceCount, sentInWindow),
          complaintRateLabel: rateLabel(complaintCount, sentInWindow),
          hasSendVolume: sentInWindow > 0,
        },
        jobs: {
          summaries: summaryRows.map((row) => ({
            jobName: row.job_name,
            lastStatusLabel: row.last_started_at === null
              ? 'Not run yet'
              : titleize(row.last_status ?? 'unknown'),
            lastRunDisplay: tsDisplay(row.last_started_at),
            lastSuccessDisplay: tsDisplay(row.last_success_at),
            lastSuccessAgeLabel: ageLabel(row.last_success_at, nowMs),
            runsInWindow: row.runs_in_window,
            failuresInWindow: row.failures_in_window,
            hasFailures: row.failures_in_window > 0,
            hasNeverSucceeded: hasNeverSucceeded(row, nowMs),
            isOverdue: isRowOverdue(row, nowMs),
          })),
          hasNoRunYet: summaryRows.every((row) => row.last_started_at === null),
          recentRuns: runRows.map((row) => ({
            jobName: row.job_name,
            startedAtDisplay: tsDisplay(row.started_at) ?? row.started_at,
            finishedAtDisplay: tsDisplay(row.finished_at),
            statusLabel: titleize(row.status),
            isFailure: row.status === 'failed' || row.status === 'aborted',
            lastError: row.last_error,
          })),
          hasRecentRuns: runRows.length > 0,
        },
        alarms: {
          activeCount: activeAlarmCount,
          hasActive: activeAlarmCount > 0,
          href: '/admin/alarms',
        },
      },
    };
  },
};
