/**
 * What every log line written during one request or one job run has in common:
 * the request's id, the signed-in member once known, or the job run's id. The
 * logger adds them, so no caller passes them and none can forget to.
 *
 * Loads no configuration, so anything may import it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface LogContext {
  requestId?: string;
  actorMemberId?: string;
  jobRunId?: string;
}

const storage = new AsyncLocalStorage<LogContext>();

export function currentLogContext(): Readonly<LogContext> | undefined {
  return storage.getStore();
}

export function runInLogContext<T>(context: LogContext, work: () => T): T {
  return storage.run(context, work);
}

/** Adds the signed-in member to the lines of the request being handled. */
export function setLogActor(memberId: string): void {
  const context = storage.getStore();
  if (context) context.actorMemberId = memberId;
}

// The shape nginx gives a request id. Anything else in the header is a
// caller's own text and is not written to the log.
const REQUEST_ID = /^[0-9a-f]{32}$/;

/**
 * Opens the context for one request, under the id nginx gave it so its access
 * log line and the application's lines share one id. A request that did not
 * come through nginx gets an id of its own.
 */
export function requestContextMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const sent = req.get('X-Request-Id');
  const requestId = sent !== undefined && REQUEST_ID.test(sent) ? sent : randomBytes(16).toString('hex');
  storage.run({ requestId }, next);
}
