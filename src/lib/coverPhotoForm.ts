/**
 * Reading a form that may carry one photo beside its text fields, and the
 * controller half of an event's or a club's cover photo: what that form held
 * and the wording of what became of it. Edit Profile reads its photo here too.
 *
 * The create forms and the Cover Photo forms are multipart, read through the
 * shared multipart reader under the Share Media per-photo size limit. A create
 * form still parses its text fields with its own schema; one posted urlencoded,
 * with no file, is read as before.
 */
import type { Request } from 'express';
import { logger } from '../config/logger';
import { ImageProcessingError } from '../adapters/imageProcessingAdapter';
import { readMultipart, type MultipartFile } from './multipartForm';
import { photoMaxBytes, photoTooLargeMessage } from '../services/curatorMediaService';
import type { CoverPhotoChange, CoverPhotoFile } from '../services/entityCoverPhoto';

/** The file input's name on every form that carries a cover photo. */
export const COVER_PHOTO_FIELD = 'cover_photo';

/** Said when the server is sent the Cover Photo form with no file chosen. */
export const COVER_PHOTO_MISSING_MESSAGE = 'Choose a photo to upload.';

/** Said in place of an upload's own refusal when the photo failed through no fault of its own. */
export const COVER_PHOTO_UNAVAILABLE_MESSAGE = 'Photo processing is temporarily unavailable.';

export interface CoverForm {
  /**
   * The multipart text fields, for the form's own schema; null when the form
   * was posted urlencoded, whose body the controller parses as it always has.
   */
  fields: Record<string, string> | null;
  /** The chosen photo; null when none was chosen. */
  file: CoverPhotoFile | null;
  /** Set when the chosen photo was over the size limit and was not read. */
  tooLargeMessage: string | null;
}

export interface PhotoForm {
  /**
   * The multipart text fields as a urlencoded post would deliver them; null
   * when the form was posted urlencoded and the body parser already read it.
   */
  body: Record<string, string | string[]> | null;
  /** The same fields, each once with its last value; null alongside `body`. */
  fields: Record<string, string> | null;
  /** The parts sent under the photo's field that arrived whole. */
  files: MultipartFile[];
  /** True when a photo was over the size limit and was not kept. */
  tooLarge: boolean;
}

/**
 * Read a form that may carry one photo. A multipart body is read through the
 * shared reader, to its end even when the photo is too large, so the fields
 * that follow the photo are never lost. Any other body is the urlencoded one
 * the body parser already read, and carries no photo.
 */
export function readPhotoForm(
  req: Request,
  opts: { field: string; maxBytes: number; maxTextFields: number; maxTextFieldBytes?: number },
  onDone: (form: PhotoForm) => void,
  onError: (err: Error) => void,
): void {
  if (!req.is('multipart/form-data')) {
    onDone({ body: null, fields: null, files: [], tooLarge: false });
    return;
  }
  readMultipart(
    req,
    {
      limits: {
        fileSize: opts.maxBytes,
        files: 1,
        fields: opts.maxTextFields,
        ...(opts.maxTextFieldBytes === undefined ? {} : { fieldSize: opts.maxTextFieldBytes }),
      },
      fileFields: [opts.field],
    },
    (parsed) => onDone({
      body: parsed.body,
      fields: parsed.fields,
      files: parsed.files[opts.field] ?? [],
      tooLarge: parsed.limitExceeded,
    }),
    onError,
  );
}

/**
 * Read a form that may carry a cover photo. An untouched file input sends a
 * part with no file name, which counts as no photo chosen.
 */
export function readCoverForm(
  req: Request,
  opts: { isAdmin: boolean; maxTextFields: number },
  onDone: (form: CoverForm) => void,
  onError: (err: Error) => void,
): void {
  const maxBytes = photoMaxBytes(opts.isAdmin);
  readPhotoForm(
    req,
    { field: COVER_PHOTO_FIELD, maxBytes, maxTextFields: opts.maxTextFields },
    (form) => {
      const file = form.files.find((f) => f.filename.length > 0) ?? null;
      onDone({
        fields: form.fields,
        file: file ? { buffer: file.buffer, filename: file.filename } : null,
        tooLargeMessage: form.tooLarge ? photoTooLargeMessage(maxBytes) : null,
      });
    },
    onError,
  );
}

/**
 * Said beside the photo field of a create form that came back, because a
 * browser never keeps the chosen file; null when the submit carried none.
 */
export function choosePhotoAgain(form: CoverForm, button: string): string | null {
  return form.file || form.tooLargeMessage ? `Choose your photo again before you press ${button}.` : null;
}

/**
 * Attempt the cover photo of an entity just created, and return what to add to
 * the creation's success message: nothing when the photo was saved or none was
 * chosen, otherwise the sentence naming the upload's own refusal and where to
 * add the photo later. The entity is already created, so an error page here
 * would send the person to create it a second time: every failure is logged and
 * told as the photo's alone.
 */
export async function coverNoteAfterCreate(
  form: CoverForm,
  upload: (file: CoverPhotoFile) => Promise<CoverPhotoChange>,
  laterPlace: string,
): Promise<string> {
  let reason = form.tooLargeMessage;
  if (!reason && form.file) {
    try {
      const result = await upload(form.file);
      if (result.branch === 'refused') reason = result.message;
    } catch (err) {
      logger.error('cover photo at creation could not be saved', {
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof ImageProcessingError ? { status: err.status } : {}),
      });
      reason = COVER_PHOTO_UNAVAILABLE_MESSAGE;
    }
  }
  if (!reason) return '';
  return ` The cover photo could not be saved: ${reason.replace(/\.\s*$/, '')}. Add it from ${laterPlace}.`;
}
