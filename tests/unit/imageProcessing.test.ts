import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  DAMAGED_IMAGE_MESSAGE,
  photoShapeRefusal,
  PHOTO_TOO_TALL_MESSAGE,
  PHOTO_TOO_WIDE_MESSAGE,
  processAvatar,
  processPhoto,
} from '../../src/lib/imageProcessing';

// A solid-colour PNG compresses to a few bytes regardless of dimensions, so an
// over-limit test image is cheap to build and the dimension guard rejects it
// from the header before any full-raster decode.
async function solidPng(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } },
  })
    .png()
    .toBuffer();
}

describe('image processing decode guard', () => {
  it('processPhoto produces both variants for an in-bounds image', async () => {
    const out = await processPhoto(await solidPng(800, 600));
    expect(out.thumb.length).toBeGreaterThan(0);
    expect(out.display.length).toBeGreaterThan(0);
    expect(out.widthPx).toBe(800);
    expect(out.heightPx).toBe(600);
  });

  it('processAvatar produces both variants for an in-bounds image', async () => {
    const out = await processAvatar(await solidPng(400, 400));
    expect(out.thumb.length).toBeGreaterThan(0);
    expect(out.display.length).toBeGreaterThan(0);
  });

  it('processPhoto rejects an image whose pixel count exceeds the decode cap', async () => {
    // 5000 x 4900 = 24.5 megapixels, above the 16.8-megapixel cap.
    await expect(processPhoto(await solidPng(5000, 4900))).rejects.toThrow(/megapixels/i);
  });

  it('processAvatar rejects an image whose pixel count exceeds the decode cap', async () => {
    await expect(processAvatar(await solidPng(5000, 4900))).rejects.toThrow(/megapixels/i);
  });

  // The refusals of one submit are joined into one line, so a message with no
  // full stop runs into the next photo's name.
  it('processPhoto rejects an image smaller than the minimum edge', async () => {
    await expect(processPhoto(await solidPng(150, 150))).rejects.toThrow(/too small.*\.$/i);
  });

  it('processAvatar rejects an image smaller than the minimum edge', async () => {
    await expect(processAvatar(await solidPng(150, 150))).rejects.toThrow(/too small.*\.$/i);
  });

  it('processPhoto rejects an image whose aspect ratio is too extreme', async () => {
    // 1000 x 200 is 5:1, beyond the 4:1 limit (and within size + megapixel bounds).
    await expect(processPhoto(await solidPng(1000, 200))).rejects.toThrow(/long and thin/i);
  });

  it('processAvatar rejects an image whose aspect ratio is too extreme', async () => {
    await expect(processAvatar(await solidPng(200, 1000))).rejects.toThrow(/long and thin/i);
  });
});

describe('a picture the site cannot read', () => {
  async function noisy(format: 'jpeg' | 'png'): Promise<Buffer> {
    return sharp({
      create: {
        width: 600, height: 600, channels: 3, background: { r: 9, g: 90, b: 200 },
        noise: { type: 'gaussian', mean: 120, sigma: 40 },
      },
    })[format]().toBuffer();
  }

  // Defect caught: a file cut short in copying is reported as an outage of the
  // site, so the member keeps sending the same broken file. A cut can fall in
  // the picture itself or in its header, and each is refused at its own step.
  it('is refused as a damaged file, wherever the damage falls', async () => {
    for (const format of ['jpeg', 'png'] as const) {
      const whole = await noisy(format);
      for (const cutAt of [Math.floor(whole.length / 2), 40]) {
        for (const run of [processAvatar, processPhoto]) {
          await expect(run(whole.subarray(0, cutAt)), `${format} cut at ${cutAt}`)
            .rejects.toMatchObject({ name: 'ImageRejectedError', message: DAMAGED_IMAGE_MESSAGE });
        }
      }
    }
  });

  // Defect caught: a damaged picture whose decoder error came out empty is
  // reported as an outage of the site. The decoder does that rarely and never
  // on demand, so the error is fed in: the text is the literal in sharp's
  // src/pipeline.cc, with the decoder warnings it appends on their own lines. A
  // decode that ran out of time is still the site's own trouble.
  it('is refused as a damaged file when the decoder names no reason, and a timeout is not', async () => {
    const picture = await noisy('jpeg');
    const unnamed = 'Warning treated as error due to failOn setting';
    const toBuffer = vi.spyOn(sharp.prototype, 'toBuffer');
    try {
      for (const run of [processAvatar, processPhoto]) {
        for (const message of [unnamed, `${unnamed}\nVipsJpeg: premature end of JPEG image`]) {
          toBuffer.mockRejectedValue(new Error(message));
          await expect(run(picture), message)
            .rejects.toMatchObject({ name: 'ImageRejectedError', message: DAMAGED_IMAGE_MESSAGE });
        }
        // The decoder keeps every complaint of one decode, a line each, so a
        // timeout can follow a complaint about the picture.
        for (const message of ['timeout: 40% complete', 'VipsJpeg: premature end of JPEG image\ntimeout: 40% complete']) {
          toBuffer.mockRejectedValue(new Error(message));
          await expect(run(picture), message).rejects.toMatchObject({ name: 'Error', message });
        }
      }
    } finally {
      toBuffer.mockRestore();
    }
  });
});

describe('the clear parts of a picture', () => {
  // Defect caught: a logo with a clear background is stored on solid black.
  it('become white in every copy', async () => {
    const clear = await sharp({
      create: { width: 400, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).png().toBuffer();
    for (const run of [processAvatar, processPhoto]) {
      const out = await run(clear);
      for (const copy of [out.thumb, out.display]) {
        const { data } = await sharp(copy).raw().toBuffer({ resolveWithObject: true });
        expect([...data.subarray(0, 3)]).toEqual([255, 255, 255]);
      }
    }
  });
});

// A shared photo must lie between 1.91:1 landscape and 3:4 portrait, so its
// 800-pixel-wide display copy is never taller than 800 by 1067. Each boundary
// is pinned from both sides: the exact shape is accepted and one pixel past it
// is refused with the message naming that side.
describe('shared photo shape', () => {
  it('accepts the exact landscape limit and refuses one pixel wider as too wide', () => {
    expect(photoShapeRefusal(1910, 1000)).toBeNull();
    expect(photoShapeRefusal(1911, 1000)).toBe(PHOTO_TOO_WIDE_MESSAGE);
  });

  it('accepts the exact portrait limit and refuses one pixel taller as too tall', () => {
    expect(photoShapeRefusal(3024, 4032)).toBeNull();
    expect(photoShapeRefusal(3024, 4033)).toBe(PHOTO_TOO_TALL_MESSAGE);
  });

  it('accepts the common camera and screen shapes inside the range', () => {
    for (const [w, h] of [[4032, 3024], [1920, 1080], [1000, 1000]]) {
      expect(photoShapeRefusal(w, h), `${w}x${h}`).toBeNull();
    }
  });

  // A phone stores a portrait photo sideways with a rotation tag. Reading the
  // stored width and height would let a 9:16 portrait pass as 16:9 landscape
  // and store an 800 by 1422 display copy.
  it('reports a rotated photo by its upright width and height', async () => {
    const sideways = await sharp({
      create: { width: 1600, height: 900, channels: 3, background: { r: 10, g: 10, b: 10 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const out = await processPhoto(sideways);
    expect([out.widthPx, out.heightPx]).toEqual([900, 1600]);
    expect(photoShapeRefusal(out.widthPx, out.heightPx)).toBe(PHOTO_TOO_TALL_MESSAGE);
  });
});

// A photo thumbnail keeps the shape of the photo and is cropped to whatever
// frame it is drawn into by the stylesheet; an avatar thumbnail is cropped
// square when it is written, because its frame never varies.
describe('thumbnail shape and bound', () => {
  async function thumbSize(thumb: Buffer): Promise<[number, number]> {
    const meta = await sharp(thumb).metadata();
    return [meta.width ?? 0, meta.height ?? 0];
  }

  it('bounds a landscape photo thumb on its long edge and keeps its shape', async () => {
    const out = await processPhoto(await solidPng(1200, 900));
    expect(await thumbSize(out.thumb)).toEqual([600, 450]);
  });

  it('bounds a portrait photo thumb on its long edge and keeps its shape', async () => {
    const out = await processPhoto(await solidPng(900, 1200));
    expect(await thumbSize(out.thumb)).toEqual([450, 600]);
  });

  it('leaves a photo smaller than the bound at its own size rather than enlarging it', async () => {
    const out = await processPhoto(await solidPng(400, 300));
    expect(await thumbSize(out.thumb)).toEqual([400, 300]);
  });

  it('crops an avatar thumb square whatever shape its source is', async () => {
    const out = await processAvatar(await solidPng(1200, 900));
    expect(await thumbSize(out.thumb)).toEqual([300, 300]);
  });
});

// Two programs write the same thumbnail column: this pipeline handles uploads,
// and the Python curator seeding script handles curated media. They must agree,
// because both shapes land in one gallery grid, and a divergence between them
// is invisible until someone compares two tiles.
describe('the upload pipeline and the curator seeding script agree on thumbnails', () => {
  const pipeline = fs.readFileSync(
    path.join(process.cwd(), 'src', 'lib', 'imageProcessing.ts'), 'utf8',
  );
  const seeder = fs.readFileSync(
    path.join(process.cwd(), 'scripts', 'seed_fh_curator.py'), 'utf8',
  );

  function boundIn(source: string, name: string): string | undefined {
    return new RegExp(`${name}\\s*=\\s*(\\d+)`).exec(source)?.[1];
  }

  function pythonFunctionBody(source: string, name: string): string {
    const start = source.indexOf(`def ${name}(`);
    expect(start, `${name} is missing from the seeding script`).toBeGreaterThan(-1);
    const rest = source.slice(start + 1);
    const end = rest.indexOf('\ndef ');
    return end === -1 ? rest : rest.slice(0, end);
  }

  it('uses one avatar bound and one photo bound across both', () => {
    expect(boundIn(seeder, 'AVATAR_THUMB_SIZE')).toBe(boundIn(pipeline, 'AVATAR_THUMB_SIZE'));
    expect(boundIn(seeder, 'PHOTO_THUMB_SIZE')).toBe(boundIn(pipeline, 'PHOTO_THUMB_SIZE'));
  });

  it('crops only the avatar thumbnail on the seeding side', () => {
    const photo = pythonFunctionBody(seeder, 'process_photo_thumb');
    const avatar = pythonFunctionBody(seeder, 'process_avatar_thumb');
    expect(photo).toContain('.thumbnail(');
    expect(photo).not.toContain('.crop(');
    expect(avatar).toContain('.crop(');
  });
});
