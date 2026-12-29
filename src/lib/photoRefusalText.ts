/**
 * Why a picture was not taken, said the same way on every form that takes one:
 * what did not happen, why, and what to do next. A form whose button has one
 * name on every page it serves adds that last step as `then`; a form shared by
 * pages with different buttons leaves it out. Every figure comes from the limit
 * enforced, so message and check cannot disagree.
 */
function ending(then?: string): string {
  return then ? `, then ${then}.` : '.';
}

function megabytes(bytes: number): number {
  return Math.floor(bytes / (1024 * 1024));
}

export function notAPictureMessage(then?: string): string {
  return `This picture was not uploaded, because it is not a JPEG or PNG image. Choose a JPEG or PNG picture${ending(then)}`;
}

/** `subject` names the picture where the reader is choosing several at once. */
export function photoTooLargeMessage(maxBytes: number, then?: string, subject = 'This picture'): string {
  return `${subject} was not uploaded, because the file is too large: the maximum is ${megabytes(maxBytes)} MB. `
    + `Make it smaller or choose another picture${ending(then)}`;
}

export function tooManyPhotosMessage(maxFiles: number): string {
  return `These photos were not uploaded, because there are more than ${maxFiles}. Choose at most ${maxFiles} photos at a time.`;
}

export function photosTooLargeMessage(maxTotalBytes: number): string {
  return `These photos were not uploaded, because they come to more than ${megabytes(maxTotalBytes)} MB together. `
    + 'Share them in smaller groups.';
}

/** A refused poster stops the whole video, so the sentence names both. */
export function posterNotAPictureMessage(): string {
  return 'This video was not added, because its poster is not a JPEG or PNG image. Choose a JPEG or PNG picture for the poster.';
}

export function posterTooLargeMessage(maxBytes: number): string {
  return `This video was not added, because its poster is too large: the maximum is ${megabytes(maxBytes)} MB. `
    + 'Make the poster smaller or choose another picture.';
}

/** Where the Share Media script puts the name of the photo it refuses. */
const FILE_NAME_SLOT = '{file}';

/**
 * The refusals the Share Media script shows before anything is sent, in the
 * server's own words, so the page and the server never say different things.
 */
export function shareRefusalTexts(limits: { maxFiles: number; fileBytes: number; totalBytes: number }): {
  tooMany: string; fileTooLarge: string; totalTooLarge: string;
} {
  return {
    tooMany: tooManyPhotosMessage(limits.maxFiles),
    fileTooLarge: photoTooLargeMessage(limits.fileBytes, undefined, FILE_NAME_SLOT),
    totalTooLarge: photosTooLargeMessage(limits.totalBytes),
  };
}
