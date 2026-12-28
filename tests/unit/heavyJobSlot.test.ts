/**
 * The test runner's worker limit: a request can lower what the machine's memory
 * allows and can never raise it. And which runs are small enough to go beside a
 * big job, with the memory each needs.
 */
import { describe, expect, it } from 'vitest';
import { assertWorkerLimit, smallRunMb, workerLimit } from '../fixtures/heavyJobSlot';

describe('a small run', () => {
  // Defect caught: a run started beside a big job on less memory than it uses.
  it('needs 300 MB, and 500 MB more for each file it runs at once', () => {
    expect(smallRunMb({ files: 1, workers: 4, coverage: false })).toBe(800);
    expect(smallRunMb({ files: 3, workers: 4, coverage: false })).toBe(1800);
    expect(smallRunMb({ files: 10, workers: 3, coverage: false })).toBe(1800);
    expect(smallRunMb({ files: 10, workers: 1, coverage: false })).toBe(800);
  });

  // Defect caught: a long or wide run beside a big job exhausts the memory.
  it('is at most ten files and three at a time, without coverage', () => {
    expect(smallRunMb({ files: 11, workers: 3, coverage: false })).toBeNull();
    expect(smallRunMb({ files: 4, workers: 4, coverage: false })).toBeNull();
    expect(smallRunMb({ files: 1, workers: 1, coverage: true })).toBeNull();
  });

  // Defect caught: a full run passes for a small one when nothing counted its files.
  it('is never a run whose files could not be counted', () => {
    expect(smallRunMb({ files: null, workers: 1, coverage: false })).toBeNull();
    expect(smallRunMb({ files: 0, workers: 1, coverage: false })).toBeNull();
    expect(smallRunMb({ files: 2, workers: Number.NaN, coverage: false })).toBeNull();
  });
});

describe('the worker limit', () => {
  // Defect caught: a run meant to be gentler asks for eight workers on a machine
  // whose memory allows four, and exhausts it.
  it('takes the lower of the machine\'s limit and the requested one', () => {
    expect(workerLimit(4, '8')).toBe(4);
    expect(workerLimit(4, '2')).toBe(2);
    expect(workerLimit(4, undefined)).toBe(4);
    expect(workerLimit(null, '3')).toBe(3);
    expect(workerLimit(null, undefined)).toBeNull();
    expect(workerLimit(4, 'lots')).toBe(4);
    expect(workerLimit(4, '0')).toBe(1);
  });

  // Defect caught: the same overrun, asked for on the command line instead.
  it('refuses a command line asking for more, and accepts the limit itself', () => {
    expect(() => assertWorkerLimit(5, 4)).toThrow(/5 test workers.*allows 4/);
    expect(() => assertWorkerLimit(4, 4)).not.toThrow();
    expect(() => assertWorkerLimit(20, null)).not.toThrow();
  });
});
