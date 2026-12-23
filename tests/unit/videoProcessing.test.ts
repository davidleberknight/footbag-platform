/**
 * Curator video transcode pipeline tests.
 *
 * Validates the canonical ffmpeg argument set and magic-byte format
 * detection. The actual transcode test is gated on ffmpeg availability
 * in the test environment; CI installs ffmpeg, dev workstations may not.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';
import {
  buildFfmpegArgs,
  detectVideoFormat,
  detectVideoFormatFile,
  FFMPEG_STDERR_TAIL_BYTES,
  FfmpegExecutionError,
  transcodeCuratorVideo,
  transcodeCuratorVideoFile,
  type VideoTranscodeTuning,
} from '../../src/lib/videoProcessing';

const ffmpegAvailable = requireToolInCI('ffmpeg');

describe('detectVideoFormat', () => {
  it('detects mp4 by ftyp atom at offset 4', () => {
    const mp4 = Buffer.alloc(16);
    mp4.write('ftyp', 4, 'ascii');
    mp4.write('mp42', 8, 'ascii');
    expect(detectVideoFormat(mp4)).toBe('mp4');
  });

  it('detects webm by EBML magic 0x1a45dfa3', () => {
    const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(detectVideoFormat(webm)).toBe('webm');
  });

  it('detects mov by ftyp atom with qt brand', () => {
    const mov = Buffer.alloc(16);
    mov.write('ftyp', 4, 'ascii');
    mov.write('qt  ', 8, 'ascii');
    expect(detectVideoFormat(mov)).toBe('mov');
  });

  it('detects a QuickTime file that opens on a classic atom with no ftyp', () => {
    // The leading bytes of a curated clip written that way: an atom size, then
    // the movie header atom.
    const classic = Buffer.from([0, 0, 0x04, 0xd9, ...Buffer.from('moovlmvhd', 'ascii'), 0, 0, 0]);
    expect(detectVideoFormat(classic)).toBe('mov');
  });

  it('returns null for buffers under 12 bytes', () => {
    expect(detectVideoFormat(Buffer.alloc(8))).toBeNull();
  });

  it('returns null for unrecognized magic bytes', () => {
    const garbage = Buffer.alloc(16, 0xff);
    expect(detectVideoFormat(garbage)).toBeNull();
  });

  it('returns null for JPEG (non-video) magic bytes', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(detectVideoFormat(jpeg)).toBeNull();
  });
});

describe('buildFfmpegArgs', () => {
  it('emits the canonical malware-stripping option set', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4');
    expect(args).toContain('-map');
    expect(args).toContain('0:v');
    expect(args).toContain('0:a?');
    expect(args).toContain('-map_metadata');
    expect(args).toContain('-1');
    expect(args).toContain('-map_chapters');
    expect(args).toContain('-c:v');
    expect(args).toContain('libx264');
    expect(args).toContain('-c:a');
    expect(args).toContain('aac');
    expect(args).toContain('-pix_fmt');
    expect(args).toContain('yuv420p');
    expect(args).toContain('-movflags');
    expect(args).toContain('+faststart');
  });

  it('includes input and output paths', () => {
    const args = buildFfmpegArgs('/tmp/in.mp4', '/tmp/out.mp4');
    expect(args[0]).toBe('-i');
    expect(args[1]).toBe('/tmp/in.mp4');
    expect(args[args.length - 1]).toBe('/tmp/out.mp4');
  });

  it('caps output height without upscaling smaller sources', () => {
    // Bounds the per-frame encoding cost of an arbitrary upload. Measured on
    // one source at the same preset, 1080p costs about 2.1x what 720p does and
    // 4K several times more again, on a host whose two vCPUs are shared with
    // the web application. min() never upscales, so an even-sized source at or
    // below the ceiling is untouched, and both dimensions come out even, which
    // libx264 requires with yuv420p chroma subsampling.
    const args = buildFfmpegArgs('in.mp4', 'out.mp4');
    const filterIndex = args.indexOf('-vf');
    expect(filterIndex).toBeGreaterThan(-1);
    const filter = args[filterIndex + 1];
    expect(filter).toMatch(/^scale='if\(gt\(ih,(\d+)\),-2,trunc\(iw\/2\)\*2\)':'trunc\(min\(\1,ih\)\/2\)\*2'$/);
  });

  it('takes the height ceiling from configuration', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4', { maxHeight: 720 });
    expect(args[args.indexOf('-vf') + 1]).toBe("scale='if(gt(ih,720),-2,trunc(iw/2)*2)':'trunc(min(720,ih)/2)*2'");
    const taller = buildFfmpegArgs('in.mp4', 'out.mp4', { maxHeight: 1080 });
    expect(taller[taller.indexOf('-vf') + 1]).toBe("scale='if(gt(ih,1080),-2,trunc(iw/2)*2)':'trunc(min(1080,ih)/2)*2'");
  });

  it('applies the height cap before the encoder options', () => {
    // ffmpeg is position-sensitive: a filter placed after the codec selection
    // does not bind to it.
    const args = buildFfmpegArgs('in.mp4', 'out.mp4');
    expect(args.indexOf('-vf')).toBeLessThan(args.indexOf('-c:v'));
  });

  it('forces overwrite with -y', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4');
    expect(args).toContain('-y');
  });

  it('does not include -c copy shortcuts (would skip re-encoding)', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4');
    const idx = args.indexOf('-c:v');
    expect(args[idx + 1]).not.toBe('copy');
    const idxAudio = args.indexOf('-c:a');
    expect(args[idxAudio + 1]).not.toBe('copy');
  });

  it('omits all tuning args when no tuning provided (canonical defaults preserved)', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4');
    expect(args).not.toContain('-preset');
    expect(args).not.toContain('-threads');
    expect(args).not.toContain('-x264-params');
  });

  it('omits all tuning args when tuning is an empty object', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4', {});
    expect(args).not.toContain('-preset');
    expect(args).not.toContain('-threads');
    expect(args).not.toContain('-x264-params');
  });

  it('inserts -preset between -c:v libx264 and -c:a when preset provided', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4', { preset: 'veryfast' });
    const vIdx = args.indexOf('-c:v');
    const aIdx = args.indexOf('-c:a');
    const presetIdx = args.indexOf('-preset');
    expect(presetIdx).toBeGreaterThan(vIdx);
    expect(presetIdx).toBeLessThan(aIdx);
    expect(args[presetIdx + 1]).toBe('veryfast');
  });

  it('inserts -threads with stringified value when threads provided', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4', { threads: 1 });
    const idx = args.indexOf('-threads');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('1');
  });

  it('inserts -x264-params rc-lookahead=N when rcLookahead provided', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4', { rcLookahead: 10 });
    const idx = args.indexOf('-x264-params');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('rc-lookahead=10');
  });

  it('emits all three tuning args together when all provided', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4', {
      preset: 'veryfast',
      threads: 1,
      rcLookahead: 10,
    });
    expect(args).toContain('-preset');
    expect(args).toContain('-threads');
    expect(args).toContain('-x264-params');
  });

  it('preserves rcLookahead=0 (zero is a meaningful libx264 value)', () => {
    const args = buildFfmpegArgs('in.mp4', 'out.mp4', { rcLookahead: 0 });
    const idx = args.indexOf('-x264-params');
    expect(args[idx + 1]).toBe('rc-lookahead=0');
  });
});

describe('file-based transcode API', () => {
  async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'footbag-test-videofile-'));
    try {
      return await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('detectVideoFormatFile reads only the leading bytes from disk', async () => {
    await withTempDir(async (dir) => {
      const { writeFileSync } = await import('node:fs');
      const path = await import('node:path');
      const mp4 = Buffer.alloc(32);
      mp4.write('ftyp', 4, 'ascii');
      mp4.write('mp42', 8, 'ascii');
      const mp4Path = path.join(dir, 'a.bin');
      writeFileSync(mp4Path, mp4);
      expect(await detectVideoFormatFile(mp4Path)).toBe('mp4');

      const webmPath = path.join(dir, 'b.bin');
      writeFileSync(webmPath, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]));
      expect(await detectVideoFormatFile(webmPath)).toBe('webm');

      const shortPath = path.join(dir, 'c.bin');
      writeFileSync(shortPath, Buffer.alloc(4));
      expect(await detectVideoFormatFile(shortPath)).toBeNull();

      const garbagePath = path.join(dir, 'd.bin');
      writeFileSync(garbagePath, Buffer.alloc(32, 0xff));
      expect(await detectVideoFormatFile(garbagePath)).toBeNull();
    });
  });

  it('transcodeCuratorVideoFile refuses a file whose magic bytes are unrecognized', async () => {
    await withTempDir(async (dir) => {
      const { writeFileSync } = await import('node:fs');
      const path = await import('node:path');
      const inputPath = path.join(dir, 'in.bin');
      writeFileSync(inputPath, Buffer.alloc(32, 0xff));
      await expect(
        transcodeCuratorVideoFile(inputPath, path.join(dir, 'out.mp4')),
      ).rejects.toThrow('unrecognized video format');
    });
  });

  // Defect caught: the encoder writes straight onto the caller's output path,
  // so a failed or killed run truncates a good file already there and leaves
  // the partial one in its place, which the existing media row then serves.
  it.skipIf(process.platform === 'win32')(
    'leaves an existing output untouched and no partial file behind when a run fails',
    async () => {
      await withTempDir(async (dir) => {
        const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
        const path = await import('node:path');
        const os = await import('node:os');
        const shimDir = mkdtempSync(path.join(os.tmpdir(), 'footbag-test-ffmpeg-shim-'));
        const originalPath = process.env.PATH;
        try {
          const inputPath = path.join(dir, 'in.bin');
          const mp4 = Buffer.alloc(32);
          mp4.write('ftyp', 4, 'ascii');
          mp4.write('mp42', 8, 'ascii');
          writeFileSync(inputPath, mp4);
          const outputPath = path.join(dir, 'clip.mp4');
          writeFileSync(outputPath, 'previous good encode');
          // Writes a partial file wherever it was told to, then fails.
          writeFileSync(
            path.join(shimDir, 'ffmpeg'),
            '#!/bin/sh\neval last=\\${$#}\n[ "$last" = - ] || echo partial > "$last"\nexit 1\n',
            { mode: 0o755 },
          );
          process.env.PATH = `${shimDir}:${originalPath ?? ''}`;
          await expect(transcodeCuratorVideoFile(inputPath, outputPath)).rejects.toBeInstanceOf(FfmpegExecutionError);
          expect(readFileSync(outputPath, 'utf-8')).toBe('previous good encode');
          expect(readdirSync(dir).sort()).toEqual(['clip.mp4', 'in.bin']);
          // Defect caught: the read-only check's "-" output taken as a file
          // name, leaving a stray file in the repository.
          expect(existsSync('-')).toBe(false);
        } finally {
          process.env.PATH = originalPath;
          rmSync(shimDir, { recursive: true, force: true });
        }
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'scrubs both the input and output directories from a failed run',
    async () => {
      // Input and output live in different directories, the way a caller that
      // owns its own temp layout may arrange them; the encoder banner echoes
      // both paths and neither may survive into the error.
      const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
      const path = await import('node:path');
      const os = await import('node:os');
      const inDir = mkdtempSync(path.join(os.tmpdir(), 'footbag-test-vin-'));
      const outDir = mkdtempSync(path.join(os.tmpdir(), 'footbag-test-vout-'));
      const shimDir = mkdtempSync(path.join(os.tmpdir(), 'footbag-test-ffmpeg-shim-'));
      const originalPath = process.env.PATH;
      try {
        const inputPath = path.join(inDir, 'in.bin');
        const mp4 = Buffer.alloc(32);
        mp4.write('ftyp', 4, 'ascii');
        mp4.write('mp42', 8, 'ascii');
        writeFileSync(inputPath, mp4);
        writeFileSync(
          path.join(shimDir, 'ffmpeg'),
          '#!/bin/sh\neval last=\\${$#}\necho "opening $2 writing $last" 1>&2\nexit 2\n',
          { mode: 0o755 },
        );
        process.env.PATH = `${shimDir}:${originalPath ?? ''}`;
        let caught: unknown = null;
        try {
          await transcodeCuratorVideoFile(inputPath, path.join(outDir, 'out.mp4'));
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(FfmpegExecutionError);
        const fferr = caught as FfmpegExecutionError;
        expect(fferr.stderrTail).not.toContain(inDir);
        expect(fferr.stderrTail).not.toContain(outDir);
        expect(fferr.message).not.toContain(inDir);
        expect(fferr.message).not.toContain(outDir);
        expect(fferr.stderrTail).toContain('[tmp]');
      } finally {
        process.env.PATH = originalPath;
        rmSync(inDir, { recursive: true, force: true });
        rmSync(outDir, { recursive: true, force: true });
        rmSync(shimDir, { recursive: true, force: true });
      }
    },
  );
});

describe('transcodeCuratorVideo', () => {
  it('rejects unrecognized input format with no ffmpeg invocation', async () => {
    const garbage = Buffer.alloc(16, 0xff);
    await expect(transcodeCuratorVideo(garbage)).rejects.toThrow(
      'unrecognized video format',
    );
  });

  // Failure classification runs against a fake ffmpeg on PATH: a shell shim
  // that fails in a controlled way stands in for the encoder, so the kill,
  // exit, and timeout branches are exercised without a real encode. Shell
  // shims need a POSIX shell, hence the platform gate.
  const posixOnly = process.platform !== 'win32';

  function fakeMp4Input(): Buffer {
    const buf = Buffer.alloc(16);
    buf.write('ftyp', 4, 'ascii');
    buf.write('mp42', 8, 'ascii');
    return buf;
  }

  async function runWithFakeFfmpeg(
    script: string,
    tuning?: VideoTranscodeTuning,
  ): Promise<unknown> {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const shimDir = mkdtempSync(path.join(os.tmpdir(), 'footbag-test-ffmpeg-shim-'));
    const shimPath = path.join(shimDir, 'ffmpeg');
    writeFileSync(shimPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${originalPath ?? ''}`;
    try {
      await transcodeCuratorVideo(fakeMp4Input(), tuning);
      return null;
    } catch (err) {
      return err;
    } finally {
      process.env.PATH = originalPath;
      rmSync(shimDir, { recursive: true, force: true });
    }
  }

  it.skipIf(!posixOnly)(
    'classifies an externally killed encoder as a signal kill, not an exit code',
    async () => {
      const err = await runWithFakeFfmpeg('kill -KILL $$');
      expect(err).toBeInstanceOf(FfmpegExecutionError);
      const fferr = err as FfmpegExecutionError;
      expect(fferr.kind).toBe('signal');
      expect(fferr.exitCode).toBeNull();
      expect(fferr.signal).toBe('SIGKILL');
      expect(fferr.message).toContain('killed by SIGKILL');
      expect(fferr.message).not.toContain('code null');
    },
  );

  it.skipIf(!posixOnly)(
    'classifies a non-zero encoder exit and scrubs the temp directory from stderr and message',
    async () => {
      // The shim echoes its input path ($2 follows -i) the way the real
      // encoder's banner does.
      const err = await runWithFakeFfmpeg('echo "opening $2" 1>&2; exit 2');
      expect(err).toBeInstanceOf(FfmpegExecutionError);
      const fferr = err as FfmpegExecutionError;
      expect(fferr.kind).toBe('exit');
      expect(fferr.exitCode).toBe(2);
      expect(fferr.signal).toBeNull();
      expect(fferr.stderrTail).toContain('[tmp]');
      expect(fferr.stderrTail).not.toContain('curator-video-');
      expect(fferr.message).not.toContain('curator-video-');
    },
  );

  it.skipIf(!posixOnly)(
    'classifies its own watchdog kill as a timeout naming the ceiling',
    async () => {
      // exec replaces the shell so the watchdog's kill lands on the sleeping
      // process itself; a sleep left running as a child would keep the stderr
      // pipe open and delay the close event past the kill.
      const err = await runWithFakeFfmpeg('exec sleep 30', { timeoutMs: 200 });
      expect(err).toBeInstanceOf(FfmpegExecutionError);
      const fferr = err as FfmpegExecutionError;
      expect(fferr.kind).toBe('timeout');
      expect(fferr.message).toBe('ffmpeg timed out after 200 ms');
    },
  );

  // Defect caught: an encoder that reports success but writes nothing (or an
  // empty file) is accepted, and an empty video is stored and served as the
  // curated clip.
  it.skipIf(!posixOnly)('refuses a run that exits 0 without writing a usable output', async () => {
    for (const [label, script] of [
      ['no file', 'exit 0'],
      ['empty file', 'eval last=\\${$#}; [ "$last" = - ] || : > "$last"; exit 0'],
    ] as const) {
      const err = await runWithFakeFfmpeg(script);
      expect(err, label).toBeInstanceOf(FfmpegExecutionError);
      expect((err as FfmpegExecutionError).kind, label).toBe('exit');
      expect((err as FfmpegExecutionError).exitCode, label).toBe(0);
    }
    // Defect caught: the read-only check's "-" output taken as a file name,
    // leaving a stray file in the repository.
    expect(existsSync('-')).toBe(false);
  });

  it.skipIf(!posixOnly)('keeps only the bounded tail of a large stderr stream', async () => {
    const err = await runWithFakeFfmpeg(
      "head -c 5000 /dev/zero | tr '\\0' 'x' 1>&2; exit 1",
    );
    expect(err).toBeInstanceOf(FfmpegExecutionError);
    const fferr = err as FfmpegExecutionError;
    expect(fferr.stderrTail.length).toBeLessThanOrEqual(FFMPEG_STDERR_TAIL_BYTES);
    expect(fferr.stderrTail.length).toBeGreaterThan(0);
  });

  it.skipIf(!ffmpegAvailable)(
    'transcodes a synthesized mp4 input through ffmpeg with the malware-stripping options',
    async () => {
      // Synthesize a tiny valid mp4 by running ffmpeg directly to produce
      // a 1-frame test pattern; then feed those bytes through
      // transcodeCuratorVideo and verify the result is also a valid mp4.
      const { spawnSync } = await import('node:child_process');
      const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
      const path = await import('node:path');
      const os = await import('node:os');

      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'footbag-test-video-'));
      const inputPath = path.join(tmpDir, 'in.mp4');
      try {
        const synth = spawnSync(
          'ffmpeg',
          [
            '-f', 'lavfi',
            '-i', 'color=c=red:s=64x64:d=0.5:r=10',
            '-c:v', 'libx264',
            '-pix_fmt', 'yuv420p',
            '-y',
            inputPath,
          ],
          { stdio: 'ignore', ...SPAWN_GUARD },
        );
        expect(synth.status).toBe(0);

        const inputBytes = readFileSync(inputPath);
        expect(detectVideoFormat(inputBytes)).toBe('mp4');

        const result = await transcodeCuratorVideo(inputBytes);
        expect(result.outputFormat).toBe('mp4');
        expect(result.bytes.length).toBeGreaterThan(0);
        expect(detectVideoFormat(result.bytes)).toBe('mp4');
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // Defect caught: a video whose height or width is an odd number of pixels
  // cannot be published at all, or fixing that enlarges it or changes the size
  // of an ordinary one.
  it.skipIf(!ffmpegAvailable)('encodes odd-sized video by dropping the odd pixel, and keeps even sizes', async () => {
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const dir = createScratchDir('video-odd');
    try {
      const sizes: Array<[source: string, maxHeight: number | undefined, output: string]> = [
        ['65x67', undefined, '64x66'],
        ['65x66', undefined, '64x66'],
        ['64x67', undefined, '64x66'],
        ['66x64', undefined, '66x64'],
        // Over the height limit: reduced to it, the width following.
        ['201x101', 50, '100x50'],
        ['200x100', 50, '100x50'],
      ];
      for (const [source, maxHeight, output] of sizes) {
        const clip = path.join(dir, `${source}.mov`);
        // 4:4:4 chroma, which alone can hold an odd-sized frame.
        const synth = spawnSync('ffmpeg', [
          '-f', 'lavfi', '-i', `color=c=red:s=${source}:d=0.3:r=10,format=yuv444p`,
          '-c:v', 'libx264', '-f', 'mov', '-y', clip,
        ], { stdio: 'ignore', ...SPAWN_GUARD });
        expect(synth.status, source).toBe(0);
        const out = path.join(dir, 'out.mp4');
        await transcodeCuratorVideoFile(clip, out, maxHeight === undefined ? undefined : { maxHeight });
        // The video sample entry holds its width and height 24 bytes after its tag.
        const bytes = readFileSync(out);
        const entry = bytes.lastIndexOf('avc1');
        expect(`${bytes.readUInt16BE(entry + 28)}x${bytes.readUInt16BE(entry + 30)}`, source).toBe(output);
      }
    } finally {
      removeScratch(dir);
    }
  });

  // Real failing encodes of a file carrying a title and an artist. Defects
  // caught: the encoder's error text puts that metadata in the log; and a
  // broken upload is not told apart from a fault in the platform's own
  // settings or build, so either one bad file raises the alarm or our own fault
  // does not.
  it.skipIf(!ffmpegAvailable)(
    "blames the file only when the file cannot be read, and never prints its metadata",
    async () => {
      const { readFileSync, writeFileSync } = await import('node:fs');
      const path = await import('node:path');
      const dir = createScratchDir('video-fault');
      try {
        const source = path.join(dir, 'in.mp4');
        const synth = spawnSync('ffmpeg', [
          '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1:r=10',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
          '-metadata', 'title=Private Clip Title', '-metadata', 'artist=Named Person',
          '-y', source,
        ], { stdio: 'ignore', ...SPAWN_GUARD });
        expect(synth.status).toBe(0);
        const good = readFileSync(source);
        expect(good.includes('Private Clip Title')).toBe(true);

        // Frames overwritten with noise, the index and its metadata intact.
        const undecodable = Buffer.from(good);
        const frames = undecodable.indexOf('mdat') + 4;
        undecodable.fill(0xa5, frames, undecodable.indexOf('moov', frames) - 4);
        const recoded = (tag: string) => {
          const bytes = Buffer.from(good);
          bytes.write(tag, bytes.lastIndexOf('avc1'), 'ascii');
          return bytes;
        };

        const cases: Array<[string, Buffer, VideoTranscodeTuning | undefined, boolean]> = [
          ['undecodable frames', undecodable, undefined, true],
          ['cut off before its index', good.subarray(0, 64), undefined, true],
          ['a codec nobody could decode', recoded('zzzz'), undefined, true],
          ['a codec this build has no decoder for', recoded('evc1'), undefined, false],
          ['our own bad encoder setting', good, { preset: 'no-such-preset' }, false],
        ];
        for (const [label, bytes, tuning, inputUnreadable] of cases) {
          const input = path.join(dir, 'case.mp4');
          writeFileSync(input, bytes);
          const err = await transcodeCuratorVideoFile(input, path.join(dir, 'out.mp4'), tuning)
            .then(() => null, (e: unknown) => e);
          expect(err, label).toBeInstanceOf(FfmpegExecutionError);
          const failure = err as FfmpegExecutionError;
          expect(failure.kind, label).toBe('exit');
          expect(failure.stderrTail, label).not.toBe('');
          expect(failure.stderrTail, label).not.toContain('Private Clip Title');
          expect(failure.stderrTail, label).not.toContain('Named Person');
          expect(failure.inputUnreadable, `${label}: ${failure.stderrTail}`).toBe(inputUnreadable);
        }
      } finally {
        removeScratch(dir);
      }
    },
  );
});
