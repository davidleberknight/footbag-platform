/**
 * The test runner's worker limit: a request can lower what the machine's memory
 * allows and can never raise it.
 */
import { describe, expect, it } from 'vitest';
import { assertWorkerLimit, workerLimit } from '../fixtures/heavyJobSlot';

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
