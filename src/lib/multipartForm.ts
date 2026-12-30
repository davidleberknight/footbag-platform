/**
 * The one multipart/form-data reader behind every upload form. Each form
 * passes its own limits; the reader owns how parts are collected, so the
 * oversize and nameless-file handling cannot drift between forms.
 *
 * A file part that crosses `limits.fileSize` is dropped and flagged rather
 * than kept truncated: busboy cuts the stream at the ceiling and ends it
 * normally, so a byte count taken from the data alone can never exceed the
 * limit and a truncated file would otherwise pass as a complete one.
 */
import { AsyncResource } from 'node:async_hooks';
import type { Request } from 'express';
import Busboy from 'busboy';

export interface MultipartFile {
  buffer: Buffer;
  // Empty when the browser sent the part without a filename, which is what an
  // untouched file input submits.
  filename: string;
  // The part's place among every part sent under its field name, counted from
  // 0 and including a part dropped for its size, so it matches the file's
  // place in what the browser chose. File names cannot key a file: a phone
  // browser sends every photo as image.jpg.
  position: number;
}

export interface ParsedMultipart {
  // Every text field once, holding its last value where the name repeats.
  fields: Record<string, string>;
  // The same fields as a urlencoded post delivers them: a name sent once is
  // text, a name sent several times is the list of its values in order.
  body: Record<string, string | string[]>;
  // Every file part that arrived whole, by field name, in arrival order.
  files: Record<string, MultipartFile[]>;
  limitExceeded: boolean;
  // The name of every file part dropped for its size, in arrival order, so a
  // refusal can say which file it was. Empty text for a part sent without one.
  oversizedNames: string[];
  // A part named as a file field that arrived as a non-empty text value: bytes
  // sent without a filename header, which busboy parses as a field.
  droppedNamelessFile: boolean;
}

export interface MultipartOptions {
  // fileSize is the largest file accepted, in bytes; a part one byte larger
  // is flagged. fieldSize is the longest text value kept, in bytes; the rest of
  // a longer one is cut, so it sits far above every length a service accepts.
  // Omitted, the parser's own 1 MB stands.
  limits: { fileSize: number; files: number; fields: number; fieldSize?: number };
  // File fields to collect; parts under any other name are drained unread.
  // Omitted, every file part is collected.
  fileFields?: readonly string[];
  // Called the moment a file part crosses the size ceiling, with the fields
  // that arrived before it. Parsing stops there and `onDone` is never called,
  // so the caller can refuse without waiting for the rest of the body.
  onLimit?: (fieldsSoFar: Record<string, string>) => void;
}

/**
 * A body the parser cannot read is the client's mistake: a broken part, an
 * upload cut off, or a content type that is not a multipart form. Marked the
 * way the framework marks its own unreadable bodies, so it gets the same 400
 * and raises no alarm.
 */
function asClientError(err: unknown): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  return Object.assign(error, { status: 400, expose: true });
}

export function readMultipart(
  req: Request,
  opts: MultipartOptions,
  onDone: (parsed: ParsedMultipart) => void,
  onError: (err: Error) => void,
): void {
  // Keyed by names the sender chose, so these start with no inherited keys: a
  // part named `constructor` is then a name like any other.
  const fields = Object.create(null) as Record<string, string>;
  const body = Object.create(null) as Record<string, string | string[]>;
  const files = Object.create(null) as Record<string, MultipartFile[]>;
  const partsSeen = Object.create(null) as Record<string, number>;
  let limitExceeded = false;
  const oversizedNames: string[] = [];
  let droppedNamelessFile = false;
  let stopped = false;

  const accepts = (name: string): boolean =>
    opts.fileFields === undefined || opts.fileFields.includes(name);

  // The parser's events run outside the request's own flow, so the callbacks are
  // tied to it here; otherwise nothing they log could be traced to the request.
  // An error one of them throws goes to `onError` as it is: thrown out of a
  // stream event it would stop the process instead of failing the request.
  const forwarding = <T>(callback: (value: T) => void) => AsyncResource.bind((value: T): void => {
    try {
      callback(value);
    } catch (err) {
      onError(err as Error);
    }
  });
  const done = forwarding(onDone);
  const limitReached = opts.onLimit && forwarding(opts.onLimit);
  const failed = AsyncResource.bind((err: unknown) => onError(asClientError(err)));

  // Busboy raises its limit when a part reaches its ceiling, not when it passes
  // it, so a file of exactly the maximum size would be flagged. One byte of
  // headroom makes the flag mean what the services' own size checks mean.
  let busboy: Busboy.Busboy;
  try {
    busboy = Busboy({
      headers: req.headers,
      // Browsers send a file's name in UTF-8; the parser otherwise reads it as
      // Latin-1 and garbles every accented letter.
      defParamCharset: 'utf8',
      limits: { ...opts.limits, fileSize: opts.limits.fileSize + 1 },
    });
  } catch (err) {
    failed(err);
    return;
  }

  busboy.on('field', (name, val) => {
    if (opts.fileFields?.includes(name)) {
      // The normal "no file chosen" submit sends an empty value here and is
      // ignored.
      if (val.length > 0) droppedNamelessFile = true;
      return;
    }
    fields[name] = val;
    const sentBefore = body[name];
    if (sentBefore === undefined) body[name] = val;
    else if (Array.isArray(sentBefore)) sentBefore.push(val);
    else body[name] = [sentBefore, val];
  });

  busboy.on('file', (name, stream, info) => {
    // A body cut off inside a file raises an error on this stream as well as on
    // the parser, and an error event nobody listens to stops the process. The
    // parser's own error answers the request, so nothing more is done here,
    // for a file the form asked for or for any other.
    stream.on('error', () => {});
    if (!accepts(name)) {
      stream.resume();
      return;
    }
    const position = partsSeen[name] ?? 0;
    partsSeen[name] = position + 1;
    const filename = typeof info?.filename === 'string' ? info.filename : '';
    const chunks: Buffer[] = [];
    let truncated = false;
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    stream.on('limit', () => {
      truncated = true;
      limitExceeded = true;
      oversizedNames.push(filename);
      if (limitReached && !stopped) {
        stopped = true;
        req.unpipe(busboy);
        busboy.removeAllListeners();
        // The rest of this packet is still parsed, and a broken part in it
        // raises an error that must not go unheard; the refusal stands.
        busboy.on('error', () => {});
        stream.resume();
        limitReached({ ...fields });
      }
    });
    stream.on('end', () => {
      if (truncated) return;
      (files[name] ??= []).push({
        buffer: Buffer.concat(chunks),
        filename,
        position,
      });
    });
  });

  busboy.on('finish', () => {
    if (stopped) return;
    done({ fields, body, files, limitExceeded, oversizedNames, droppedNamelessFile });
  });
  busboy.on('error', (err: unknown) => {
    if (stopped) return;
    failed(err);
  });

  req.pipe(busboy);
}
