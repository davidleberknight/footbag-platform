import { ImageProcessingError } from '../adapters/imageProcessingAdapter';
import { UploadedFileRefusedError } from './serviceErrors';

/**
 * Translate an image worker client-rejection (HTTP 400: too small, too large,
 * or extreme aspect ratio) into an UploadedFileRefusedError, which is a
 * ValidationError, so the upload controllers
 * render it as an inline form error (422) instead of a generic "service
 * unavailable" (503). A worker-down / server failure keeps its
 * ImageProcessingError, which each controller answers as an outage.
 */
export async function rejectImageAsValidation<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof ImageProcessingError && err.status === 400) {
      throw new UploadedFileRefusedError(err.message);
    }
    throw err;
  }
}
