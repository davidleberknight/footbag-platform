/**
 * Suggestions as you type in the trick search, at
 * src/public/js/freestyle-trick-search.js.
 *
 * Each pause in typing asks the server for matches and shows them in place of the
 * results the page came with. A request that fails says nothing about which
 * tricks match, so it leaves the results as they were.
 */
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SCRIPT_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/freestyle-trick-search.js'), 'utf8');

type Answer = { ok: boolean; json: () => Promise<unknown> };
let answers: Array<() => Promise<Answer>>;
let asked: string[];

const items = (list: unknown[]) => async (): Promise<Answer> => ({ ok: true, json: async () => list });
const failed = async (): Promise<Answer> => ({ ok: false, json: async () => ({ error: 'failed' }) });
const unreachable = async (): Promise<Answer> => { throw new TypeError('network down'); };

/** Types into the box and lets the pause, the request and its answer all finish. */
async function type(text: string): Promise<void> {
  const box = document.querySelector<HTMLInputElement>('[data-trick-search-input]')!;
  box.value = text;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  await vi.runAllTimersAsync();
}

const shown = (): string => document.querySelector('[data-trick-search-results]')!.textContent!.trim();

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  asked = [];
  vi.stubGlobal('fetch', (url: string) => {
    asked.push(url);
    return answers.shift()!();
  });
  document.body.innerHTML = `
    <form data-trick-search-form data-suggest-url="/suggest"><input data-trick-search-input /></form>
    <div data-trick-search-results>Results the page came with</div>`;
  // eslint-disable-next-line no-new-func
  new Function(SCRIPT_SRC)();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('trick search suggestions', () => {
  // Defect caught: the server refuses or fails one request and the page tells the
  // visitor that no trick has that name.
  it('leaves the results as they were when a request fails, and asks again for the same text', async () => {
    for (const failure of [failed, unreachable]) {
      answers.push(failure);
      await type('zz loop');
      expect(shown()).toBe('Results the page came with');
    }
    expect(asked).toHaveLength(2);
    answers.push(items([{ name: 'Zz Loop', href: '/freestyle/tricks/zz_loop' }]));
    await type('zz loop');
    expect(shown()).toBe('Zz Loop');
  });

  // Defect caught: a search that truly finds nothing leaves another search's
  // results on the page.
  it('replaces the results when the server answers with none', async () => {
    answers.push(items([]));
    await type('zz nothing');
    expect(shown()).toContain('zz nothing');
    expect(shown()).not.toContain('Results the page came with');
  });
});
