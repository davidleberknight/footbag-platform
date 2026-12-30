/**
 * Transcode dispatch HTTP server, hosted in the worker container.
 *
 * The worker container already owns the email-outbox polling loop in
 * src/worker.ts. This module adds an HTTP server alongside it so the web
 * container can push admin curator video transcode jobs over the docker
 * internal network. Web POSTs /transcode/dispatch with a job id; the worker
 * queues it for the transcode slot, claims the media_jobs row once it holds the
 * slot, runs ffmpeg in the background (via the existing image worker over
 * HTTP), writes the final media_items row, and POSTs state transitions back to
 * web's /ipc/job-events.
 *
 * Waiting for the slot is pressure, not failure. A waiting job stays unclaimed
 * in pending_transcode for as long as the wait takes: it spends no attempt, and
 * its lease starts only when its own work does.
 *
 * Recovery scans: recoverOnBoot runs once at worker startup and resets rows
 * orphaned by a previous crash, and reapExpiredProcessing repeats the
 * expired-lease pass on a cycle (driven from src/worker.ts). The recurring
 * pass exists because a lease can outlive the process that holds it: a row
 * claimed shortly before a restart still holds a live lease when the boot
 * sweep runs, is correctly left alone, and would otherwise never be looked at
 * again. Only provably-dead leases are ever reclaimed; a live one is never
 * touched, whatever process topology is running.
 */
// dotenv MUST be imported first, before any module that reads process.env.
// Matches src/server.ts / src/worker.ts / src/imageWorker.ts. Without this
// the transcode worker spawned outside the docker compose context misses
// .env-supplied INTERNAL_EVENT_SECRET and rejects every web push with 503.
import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import { logger } from './config/logger';
import { describeError } from './lib/logRedaction';
import { requestContextMiddleware } from './lib/requestContext';
import {
  config,
  TRANSCODE_BUSY_RETRIES,
  TRANSCODE_BUSY_WAIT_MAX_SECONDS,
} from './config/env';
import { VideoTranscodingError } from './adapters/videoTranscodingAdapter';
import { Semaphore } from './lib/semaphore';
import { TRANSCODE_ADMISSION_REFUSAL } from './lib/hostMemory';
import { UNRECOGNIZED_VIDEO_FORMAT } from './lib/videoProcessing';
import {
  getMediaJobService,
  MEDIA_JOB_LAST_ERROR_MAX_LENGTH,
  type MediaJobService,
} from './services/mediaJobService';
import { getMediaStorageAdapter } from './adapters/mediaStorageAdapter';
import { getImageProcessingAdapter } from './adapters/imageProcessingAdapter';
import { getVideoTranscodingAdapter } from './adapters/videoTranscodingAdapter';
import { getSesAdapter, getStubSesAdapterForTests } from './adapters/sesAdapter';
import { createCuratorMediaService } from './services/curatorMediaService';
import { UploadedFileRefusedError } from './services/serviceErrors';
import type { MediaJobRow } from './db/db';

export type DispatchJobEventState = 'claimed' | 'retrying' | 'succeeded' | 'failed';

export interface DispatchJobEventPayload {
  jobId: string;
  state: DispatchJobEventState;
  mediaId?: string;
  errorMessage?: string;
  occurredAtIso: string;
}

export type FinalizeImpl = (job: MediaJobRow) => Promise<{ mediaId: string }>;
export type WebEventPoster = (event: DispatchJobEventPayload) => Promise<void>;

export interface TranscodeWorkerOptions {
  mediaJobService?: MediaJobService;
  // Test seam: substitute the actual ffmpeg / S3 work.
  finalize?: FinalizeImpl;
  // Test seam: capture state notifications without making real HTTP calls.
  postEvent?: WebEventPoster;
  // Test seam: override the shared-secret expectation. Default reads from
  // config.internalEventSecret.
  internalSecret?: string;
  // Test seam: cap concurrent transcodes. Defaults to 1, matching the image
  // container's IMAGE_VIDEO_MAX_CONCURRENT.
  maxConcurrent?: number;
  semaphoreWaitMs?: number;
  // Test seam: retry budget per job. Defaults to config.mediaJobMaxRetries
  // (env MEDIA_JOB_MAX_RETRIES).
  maxRetries?: number;
}

export interface TranscodeWorker {
  app: express.Express;
  recoverOnBoot(): Promise<{ reclaimedIds: string[] }>;
  reapExpiredProcessing(): Promise<{ reclaimedIds: string[] }>;
  // Awaited only by tests. Production fires-and-forgets after responding 202.
  pendingForTests(): Promise<void>;
}

const SECRET_HEADER = 'x-internal-secret';

function defaultPostEvent(secret: string | undefined): WebEventPoster {
  return async (event) => {
    if (!secret) {
      logger.warn('transcodeWorker: dropping event, no INTERNAL_EVENT_SECRET configured', {
        jobId: event.jobId,
        state: event.state,
      });
      return;
    }
    const url = `${config.webInternalUrl.replace(/\/$/, '')}/ipc/job-events`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [SECRET_HEADER]: secret,
        },
        body: JSON.stringify(event),
      });
      if (!res.ok) {
        logger.warn('transcodeWorker: web rejected job event', {
          jobId: event.jobId,
          state: event.state,
          status: res.status,
        });
      }
    } catch (err) {
      logger.warn('transcodeWorker: failed to post job event', {
        jobId: event.jobId,
        state: event.state,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

/**
 * The admin-facing sentence for a busy refusal that outlasted every wait, or
 * null when the failure was not a busy refusal at all. A short actionable
 * sentence replaces the wrapped HTTP body, because the admin's lever is what to
 * do next, not the transport detail.
 *
 * The two refusals are told apart because they ask different things of whoever
 * reads them. A saturated worker clears on its own, so waiting and re-uploading
 * is the whole answer. A host that stayed under its transcode memory floor will
 * refuse the next upload the same way, and pointing that reader at "wait and
 * try again" sends them round a loop that cannot end until the host is given
 * more free memory.
 */
function busyRefusalMessage(err: unknown): string | null {
  if (!(err instanceof VideoTranscodingError) || err.status !== 503) return null;
  if (err.message.includes(TRANSCODE_ADMISSION_REFUSAL)) {
    return (
      'the host stayed below its transcode memory floor through every retry; ' +
      'uploads keep being refused until the host has more memory free'
    );
  }
  return 'the media worker stayed busy through every retry; wait a few minutes and re-upload';
}

/**
 * Whether an uploaded file itself was refused: a poster that is no usable image,
 * or a video the media worker proved unreadable (422) or found in no format it
 * accepts. The uploader is told and can replace it, so nobody else must act. The
 * media worker's other refusals are ours: a 400 is otherwise a malformed call,
 * and a 413 means its size limit is below the one the upload was already
 * accepted under.
 */
function isUploadedFileFault(err: unknown): boolean {
  if (err instanceof UploadedFileRefusedError) return true;
  return err instanceof VideoTranscodingError
    && (err.status === 422
      || (err.status === 400 && err.message.includes(UNRECOGNIZED_VIDEO_FORMAT)));
}

function defaultFinalize(): FinalizeImpl {
  // Lazy-construct so unit tests that don't touch the real adapters never
  // import them.
  let svc: ReturnType<typeof createCuratorMediaService> | null = null;
  return async (job) => {
    if (!svc) {
      svc = createCuratorMediaService({
        storage: getMediaStorageAdapter(),
        imageProcessor: getImageProcessingAdapter(),
        videoTranscoder: getVideoTranscodingAdapter(),
      });
    }
    return svc.finalizeTranscodeForJob(job);
  };
}

export function createTranscodeWorker(opts: TranscodeWorkerOptions = {}): TranscodeWorker {
  const mediaJobs = opts.mediaJobService ?? getMediaJobService();
  const finalize = opts.finalize ?? defaultFinalize();
  const internalSecret = opts.internalSecret ?? config.internalEventSecret;
  const postEvent = opts.postEvent ?? defaultPostEvent(internalSecret);
  const maxConcurrent = opts.maxConcurrent ?? 1;
  const semaphoreWaitMs = opts.semaphoreWaitMs ?? 10 * 60 * 1000;
  const maxRetries = opts.maxRetries ?? config.mediaJobMaxRetries;
  const semaphore = new Semaphore(maxConcurrent, semaphoreWaitMs);
  const inFlight = new Set<Promise<void>>();
  // Jobs waiting here for the slot. Their rows still read pending_transcode, so
  // this is what stops a second dispatch from queueing one twice.
  const queuedIds = new Set<string>();

  function leaseExpiresAt(): string {
    return new Date(Date.now() + config.mediaJobLeaseSeconds * 1000).toISOString();
  }

  function nowIso(): string {
    return new Date().toISOString();
  }

  function trackInFlight(p: Promise<void>): void {
    inFlight.add(p);
    p.finally(() => inFlight.delete(p));
  }

  async function waitForSlot(jobId: string): Promise<void> {
    for (;;) {
      try {
        await semaphore.acquire();
        return;
      } catch {
        // An operator should see a long queue; the job itself just waits on.
        logger.warn('transcodeWorker: job still waiting for the transcode slot', { jobId });
      }
    }
  }

  // Takes a queued job off the queue and claims its row. Called holding the
  // slot, so the lease covers this job's own work and none of its wait. Null
  // when the row is no longer waiting, or could not be claimed at all.
  function claimQueued(jobId: string): MediaJobRow | null {
    queuedIds.delete(jobId);
    try {
      return mediaJobs.claimForProcessing(jobId, leaseExpiresAt());
    } catch (err) {
      logger.error('transcodeWorker: could not claim a queued job', { jobId, ...describeError(err) });
      return null;
    }
  }

  async function runJob(jobId: string): Promise<void> {
    await waitForSlot(jobId);
    try {
      let current = claimQueued(jobId);
      if (current) {
        // Tracked rather than awaited, so telling the web never delays the work.
        trackInFlight(
          postEvent({ jobId, state: 'claimed', occurredAtIso: nowIso() }).catch(() => undefined),
        );
      }
      let busyWaits = 0;
      while (current) {
        const attempt = current;
        // Only the encode itself is guarded here. The bookkeeping that follows
        // a finished encode is deliberately outside this block: finalize
        // commits the media row and its audit entry before it returns, so a
        // failure recording that outcome is not a transcode failure and must
        // never be reported to the curator as one.
        let result: { mediaId: string };
        try {
          result = await finalize(attempt);
        } catch (err) {
          // A busy answer from the media worker (slot taken, or the host is
          // below its memory admission floor) is pressure, not failure: wait
          // the advised interval and try the same attempt again, without
          // consuming the job's retry budget. Bounded by TRANSCODE_BUSY_RETRIES
          // waits, and the lease cross-check in the config guarantees the
          // lease outlasts an attempt plus every wait this may take.
          if (
            err instanceof VideoTranscodingError &&
            err.status === 503 &&
            busyWaits < TRANSCODE_BUSY_RETRIES
          ) {
            busyWaits += 1;
            const waitSeconds = Math.min(
              Math.max(err.retryAfterSeconds ?? 20, 5),
              TRANSCODE_BUSY_WAIT_MAX_SECONDS,
            );
            logger.warn('transcodeWorker: media worker busy, waiting to retry', {
              jobId: attempt.id,
              waitSeconds,
              busyWaits,
            });
            await postEvent({
              jobId: attempt.id,
              state: 'retrying',
              errorMessage: 'media worker busy; waiting to retry',
              occurredAtIso: nowIso(),
            });
            await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
            continue;
          }
          // Bounded once here: this string is persisted as last_error and
          // rides the retrying/failed events to the admin's browser, and an
          // upstream failure can arrive carrying a wrapped response body of
          // arbitrary size.
          const message =
            busyRefusalMessage(err) ??
            (err instanceof Error ? err.message : String(err)).slice(
              0,
              MEDIA_JOB_LAST_ERROR_MAX_LENGTH,
            );
          if (isUploadedFileFault(err)) {
            logger.info('transcodeWorker: uploaded file refused', { jobId: attempt.id, error: message });
          } else {
            logger.error('transcodeWorker: finalize failed', { jobId: attempt.id, error: message });
          }
          let terminal = false;
          try {
            const r = mediaJobs.markFailed(attempt.id, message, maxRetries);
            terminal = r.state === 'failed';
          } catch (markErr) {
            logger.error('transcodeWorker: markFailed itself failed', {
              jobId: attempt.id,
              error: markErr instanceof Error ? markErr.message : String(markErr),
            });
            // Treat as terminal so we still notify web.
            terminal = true;
          }
          if (terminal) {
            await postEvent({
              jobId: attempt.id,
              state: 'failed',
              errorMessage: message,
              occurredAtIso: nowIso(),
            });
            return;
          }
          // Retry-eligible: markFailed parked the row back in
          // pending_transcode. Re-claim and run it again while we still hold
          // the transcode slot; retry_count vs maxRetries bounds the loop.
          // The event keeps the admin status page live through the retry.
          await postEvent({
            jobId: attempt.id,
            state: 'retrying',
            errorMessage: message,
            occurredAtIso: nowIso(),
          });
          current = mediaJobs.claimForProcessing(attempt.id, leaseExpiresAt());
          // A null claim means another dispatcher won the row; it finishes
          // there, not here.
          continue;
        }

        // The encode finished and the media row, its tags and its audit entry
        // are committed. Recording that on the job row can still fail, because
        // the transition refuses a row that is no longer processing, which is
        // what a reclaimed lease leaves behind. That is an operator's problem
        // and not the curator's: their upload exists and is openable, so the
        // event tells them so and the failure to record it is logged for
        // someone who can reconcile the row.
        try {
          mediaJobs.markSucceeded(attempt.id, result.mediaId);
        } catch (bookkeepingErr) {
          logger.error('transcodeWorker: could not record a finished job as succeeded', {
            jobId: attempt.id,
            mediaId: result.mediaId,
            error:
              bookkeepingErr instanceof Error
                ? bookkeepingErr.message
                : String(bookkeepingErr),
          });
        }
        await postEvent({
          jobId: attempt.id,
          state: 'succeeded',
          mediaId: result.mediaId,
          occurredAtIso: nowIso(),
        });
        return;
      }
    } finally {
      semaphore.release();
    }
  }

  // Queues a waiting job for the slot. False when it is already queued here.
  function enqueue(jobId: string): boolean {
    if (queuedIds.has(jobId)) return false;
    queuedIds.add(jobId);
    trackInFlight(runJob(jobId));
    return true;
  }

  const app = express();
  app.use(requestContextMiddleware);
  app.use(express.json({ limit: '4kb' }));

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  // Web container POSTs here when a media_jobs row reaches pending_transcode.
  // Shared-secret auth (docker network is also an isolation layer; this is
  // belt-and-suspenders).
  app.post('/transcode/dispatch', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!internalSecret) {
        res.status(503).json({ error: 'INTERNAL_EVENT_SECRET not configured' });
        return;
      }
      if (req.header(SECRET_HEADER) !== internalSecret) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const body = req.body as { jobId?: unknown };
      const jobId = body?.jobId;
      if (typeof jobId !== 'string' || jobId.length === 0) {
        res.status(400).json({ error: 'jobId required' });
        return;
      }
      if (!mediaJobs.isAwaitingTranscode(jobId) || !enqueue(jobId)) {
        res.status(409).json({ error: 'job not in pending_transcode state' });
        return;
      }
      // Respond 202 immediately; the job waits for the slot and runs in the
      // background.
      res.status(202).json({ accepted: true, jobId });
    } catch (err) {
      next(err);
    }
  });

  // Dev/staging only: the email-outbox loop runs in this worker process, so its
  // StubSesAdapter captures every worker-drained message in memory. The web
  // container's /dev/outbox viewer reads its own (separate) buffer, so it fetches
  // this endpoint to merge in the worker-captured messages a tester would
  // otherwise never see. Registered only under SES_ADAPTER=stub; shared-secret
  // authed like /transcode/dispatch. Never present in production (live adapter).
  if (config.sesAdapter === 'stub') {
    app.get('/dev/outbox-capture', (req: Request, res: Response) => {
      if (!internalSecret) {
        res.status(503).json({ error: 'INTERNAL_EVENT_SECRET not configured' });
        return;
      }
      if (req.header(SECRET_HEADER) !== internalSecret) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      // Force adapter init so the buffer exists even before the first drain.
      getSesAdapter();
      const stub = getStubSesAdapterForTests();
      res.status(200).json({ messages: stub ? [...stub.sentMessages] : [] });
    });
  }

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error('transcodeWorker: unhandled error', { ...describeError(err) });
    res.status(500).json({ error: err.message || 'transcode worker error' });
  });

  // Reset every processing row whose lease has expired, then queue each one
  // again. Runs at boot and again on a cycle, because a row
  // claimed shortly before a restart holds a live lease when the boot pass
  // runs and its lease then expires with no further boot coming. A live lease
  // is never touched: expiry is the proof that the process holding it is gone.
  async function reapExpiredProcessing(): Promise<{ reclaimedIds: string[] }> {
    const recovered = mediaJobs.recoverOrphanedProcessingJobs(nowIso());
    const reclaimedIds = recovered.recoveredIds.filter((id) => enqueue(id));
    if (reclaimedIds.length > 0) {
      // warn, not info: an expired lease means a job was stranded mid-run,
      // which an operator should see in production logs.
      logger.warn('transcodeWorker: reclaimed expired-lease media jobs', {
        count: reclaimedIds.length,
      });
    }
    return { reclaimedIds };
  }

  async function recoverOnBoot(): Promise<{ reclaimedIds: string[] }> {
    const orphanReclaims = await reapExpiredProcessing();
    // Every row still awaiting transcode: one a previous process failed
    // retryably and then crashed before re-claiming, and one whose dispatch
    // push never arrived because the worker was unreachable when the browser
    // finalized. The second kind has been attempted zero times and no other
    // pass covers it — the recurring reap looks only at claimed rows with dead
    // leases — so without this it waits forever while its status page says the
    // transcode is about to start. Boot-only: during steady state the
    // in-process retry loop re-claims a parked row itself, and a recurring
    // pass could race it. A row the orphan pass has already queued is refused
    // by the queue, so it is not dispatched twice.
    const awaitingTranscodeIds = mediaJobs
      .findDispatchablePendingTranscode()
      .map((row) => row.id)
      .filter((id) => enqueue(id));
    const reclaimedIds = [...orphanReclaims.reclaimedIds, ...awaitingTranscodeIds];
    if (reclaimedIds.length > 0) {
      logger.info('transcodeWorker: re-enqueued orphaned jobs on boot', {
        count: reclaimedIds.length,
      });
    }
    return { reclaimedIds };
  }

  async function pendingForTests(): Promise<void> {
    while (inFlight.size > 0) {
      await Promise.all(Array.from(inFlight));
    }
  }

  return { app, recoverOnBoot, reapExpiredProcessing, pendingForTests };
}
