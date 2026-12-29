/**
 * Small, explicit service-layer error types.
 *
 * These are intentionally simple. Controllers can map them to HTTP behavior
 * without this module knowing anything about Express or response objects.
 */
export abstract class ServiceError extends Error {
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  protected constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends ServiceError {
  // Optional per-field error map. When present, controllers can render
  // inline messages next to each offending input instead of (or in
  // addition to) the top-of-form banner. Keys are the form field names;
  // values are the human-readable error strings. Absent → fall back to
  // the single `message` banner.
  public readonly fieldErrors?: Record<string, string>;
  constructor(
    message: string,
    detailsOrFieldErrors?: Record<string, unknown> | { fieldErrors: Record<string, string> },
  ) {
    if (
      detailsOrFieldErrors &&
      typeof detailsOrFieldErrors === 'object' &&
      'fieldErrors' in detailsOrFieldErrors &&
      typeof detailsOrFieldErrors.fieldErrors === 'object'
    ) {
      super('validation_error', message);
      this.fieldErrors = detailsOrFieldErrors.fieldErrors as Record<string, string>;
    } else {
      super('validation_error', message, detailsOrFieldErrors as Record<string, unknown> | undefined);
    }
  }
}

/**
 * A ValidationError about the content of an uploaded file, which the uploader is
 * told and can replace. A background job that meets one has nothing for an
 * operator to act on, unlike any other ValidationError reaching it.
 */
export class UploadedFileRefusedError extends ValidationError {}

/**
 * A profile save refused for its photo alone, so the page can say so beside the
 * photo. `retryAfterSeconds` is set only when the photo limit refused it.
 */
export class ProfilePhotoRefusedError extends ValidationError {
  constructor(message: string, public readonly retryAfterSeconds?: number) {
    super(message);
  }
}

export class NotFoundError extends ServiceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('not_found', message, details);
  }
}

export class ServiceUnavailableError extends ServiceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('service_unavailable', message, details);
  }
}

/**
 * Photo or video storage did not take an uploaded file, so nothing was saved.
 * Whoever raises it has already logged the cause and removed what it stored. A
 * page with a filled-in form can catch it and keep the form; anywhere else it
 * answers as the outage its parent class is.
 */
export class PhotoStorageUnavailableError extends ServiceUnavailableError {}

export class ConflictError extends ServiceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('conflict', message, details);
  }
}

export class ForbiddenError extends ServiceError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('forbidden', message, details);
  }
}

export class RateLimitedError extends ServiceError {
  public readonly retryAfterSeconds?: number;
  constructor(message: string, retryAfterSeconds?: number) {
    super('rate_limited', message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isServiceError(error: unknown): error is ServiceError {
  return error instanceof ServiceError;
}
