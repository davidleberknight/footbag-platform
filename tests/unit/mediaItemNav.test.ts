/**
 * The item page's keyboard and swipe navigation (src/public/js/media-item-nav.js)
 * moves to the previous or next item, and leaves alone the controls that use the
 * same keys and drags themselves: a playing video and the report form.
 */
// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/media-item-nav.js'), 'utf8');

let went: string[] = [];

beforeAll(() => {
  vi.spyOn(window.location, 'assign').mockImplementation((url) => { went.push(String(url)); });
  // One article for the file: the script listens on the document, so running it
  // again for each case would answer every key several times.
  document.body.innerHTML = `
    <article class="gallery-item-detail" data-prev-href="/prev" data-next-href="/next" data-back-href="/back">
      <p id="plain">A photo</p>
      <video id="video" controls></video>
      <form><select id="reason"><option>One</option></select><p id="hint">Why</p><textarea id="detail"></textarea></form>
    </article>`;
  // eslint-disable-next-line no-new-func
  new Function(SRC)();
});

beforeEach(() => { went = []; });

function press(id: string, key: string): void {
  document.getElementById(id)!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function swipe(id: string, fromX: number, toX: number): void {
  const el = document.getElementById(id)!;
  const touch = (type: string, field: string, x: number) => {
    const e = new Event(type, { bubbles: true });
    Object.defineProperty(e, field, { value: [{ clientX: x, clientY: 100 }] });
    el.dispatchEvent(e);
  };
  touch('touchstart', 'touches', fromX);
  touch('touchend', 'changedTouches', toX);
}

describe('media-item-nav.js', () => {
  // Defect caught: seeking a video or choosing a report reason with the arrow
  // keys opens another item, and a report being written is lost.
  it('moves between items on the arrow keys, but not from a video or the report form', () => {
    press('plain', 'ArrowRight');
    press('plain', 'ArrowLeft');
    expect(went).toEqual(['/next', '/prev']);

    went = [];
    for (const id of ['video', 'reason', 'detail']) {
      for (const key of ['ArrowRight', 'ArrowLeft', 'Escape']) press(id, key);
    }
    expect(went).toEqual([]);
  });

  // Defect caught: dragging a video's seek bar, or across the report form, on a
  // touch screen counts as a swipe and opens another item.
  it('moves between items on a swipe, but not one that starts on a video or in the report form', () => {
    swipe('plain', 300, 100);
    swipe('plain', 100, 300);
    expect(went).toEqual(['/next', '/prev']);

    went = [];
    for (const id of ['video', 'reason', 'hint', 'detail']) swipe(id, 300, 100);
    expect(went).toEqual([]);
  });
});
