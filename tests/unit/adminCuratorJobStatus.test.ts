/**
 * The curator video status page (src/public/js/admin-curator-job-status.js)
 * redraws its status line as the worker reports each step. A page opened while
 * the video waits its turn learns that encoding began from the worker's claim,
 * so that report has to move the page off its waiting line.
 */
// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/admin-curator-job-status.js'), 'utf8');

type StateListener = (ev: { data: string }) => void;

// Mounts the page in a state and returns the line drawn after a report.
function lineAfter(reported: string): string {
  const listeners: Record<string, StateListener> = {};
  vi.stubGlobal('EventSource', class {
    addEventListener(name: string, fn: StateListener): void { listeners[name] = fn; }
    close(): void { /* nothing is open */ }
  });
  document.body.innerHTML = `
    <div data-events-url="/events"></div>
    <section data-job-status data-state="pending_transcode"><p>seeded waiting line</p></section>`;
  // eslint-disable-next-line no-new-func
  new Function(SRC)();
  listeners.state!({ data: JSON.stringify({ state: reported }) });
  return document.querySelector('[data-job-status]')!.innerHTML;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('the curator video status page', () => {
  // Defect caught: a video that waited behind another still says it is waiting
  // to start, for the whole of its own encode.
  it('shows the running line when the worker claims a waiting video', () => {
    const claimed = lineAfter('claimed');
    expect(claimed).not.toContain('seeded waiting line');
    expect(claimed).toBe(lineAfter('processing'));
  });
});
