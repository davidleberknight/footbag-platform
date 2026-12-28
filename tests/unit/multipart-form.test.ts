/**
 * The shared upload reader: nothing a body holds can stop the process, whatever
 * its parts are named, and once a form has refused an oversized file nothing
 * else in the same body can answer a second time.
 */
import { Readable } from 'node:stream';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { readMultipart } from '../../src/lib/multipartForm';

const part = (headers: string, body: string): string => `--X\r\n${headers}\r\n\r\n${body}\r\n`;

function requestOf(body: string): Request {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    headers: { 'content-type': 'multipart/form-data; boundary=X' },
  }) as unknown as Request;
}

describe('a body cut off inside a file', () => {
  // Defect caught: a file sent under a name the form never asked for, then cut
  // off, stops the web server for every visitor.
  it.each(['photo', 'never_asked_for'])('sent as "%s" is refused as the client mistake it is', async (name) => {
    const err = await new Promise<Error>((resolve, reject) => {
      readMultipart(
        requestOf(`--X\r\nContent-Disposition: form-data; name="${name}"; filename="a.jpg"\r\n\r\ncut`),
        { limits: { fileSize: 10, files: 2, fields: 2 }, fileFields: ['photo'] },
        () => reject(new Error('read as a whole form')),
        (e) => { setImmediate(() => resolve(e)); },
      );
    });
    expect(err).toMatchObject({ status: 400, expose: true });
  });
});

describe('a file sent under a name every object already has', () => {
  // Defect caught: the name finds an inherited value instead of an empty place,
  // and the error, raised outside the request, stops the web server for every
  // visitor.
  it('is read as an ordinary file, for a form that collects every name', async () => {
    for (const name of ['constructor', 'toString', '__proto__']) {
      const files = await new Promise<Record<string, unknown[]>>((resolve, reject) => {
        readMultipart(
          requestOf(`${part(`Content-Disposition: form-data; name="${name}"; filename="a.jpg"`, 'abc')}--X--\r\n`),
          { limits: { fileSize: 10, files: 2, fields: 2 } },
          (parsed) => resolve(parsed.files),
          reject,
        );
      });
      expect(Object.entries(files), name).toEqual([
        [name, [{ buffer: Buffer.from('abc'), filename: 'a.jpg', position: 0 }]],
      ]);
    }
  });
});

describe('a file whose name has accented letters', () => {
  // Defect caught: a member who uploads "Müller.jpg" is told that a file with
  // garbled letters in its name was accepted.
  it('keeps its name', async () => {
    const files = await new Promise<Record<string, Array<{ filename: string }>>>((resolve, reject) => {
      readMultipart(
        requestOf(`${part('Content-Disposition: form-data; name="photo"; filename="Müller Žižkov.jpg"', 'abc')}--X--\r\n`),
        { limits: { fileSize: 10, files: 2, fields: 2 }, fileFields: ['photo'] },
        (parsed) => resolve(parsed.files as Record<string, Array<{ filename: string }>>),
        reject,
      );
    });
    expect(files.photo.map((f) => f.filename)).toEqual(['Müller Žižkov.jpg']);
  });
});

describe('a body with an oversized file', () => {
  // Defect caught: an error event nobody listens to. The refusal drops the
  // parser's listeners, and a broken part later in the same packet then stops
  // the web server for every visitor.
  it('is refused once, whatever follows the file in the same packet', async () => {
    const answers: string[] = [];
    const oversized = part('Content-Disposition: form-data; name="photo"; filename="a.jpg"', 'x'.repeat(100));
    const brokenPart = part('Content Disposition no colon', 'y');
    await new Promise<void>((resolve) => {
      readMultipart(
        requestOf(oversized + brokenPart),
        { limits: { fileSize: 10, files: 2, fields: 2 }, onLimit: () => { answers.push('too large'); setImmediate(resolve); } },
        () => answers.push('done'),
        () => answers.push('error'),
      );
    });
    expect(answers).toEqual(['too large']);
  });
});
