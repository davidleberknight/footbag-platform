/**
 * Suggestions as you type in the trick search, at
 * src/public/js/freestyle-trick-search.js.
 *
 * Each pause in typing asks the server for matches and shows them in place of the
 * results the page came with. A request that fails says nothing about which
 * tricks match, so the page never reports a search with no result: results for the
 * text in the box stay, results for any other text are cleared, and the same text can
 * be asked for again.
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
    <form data-trick-search-form data-suggest-url="/suggest" data-name-archive-url="/archive?q=#names"><input data-trick-search-input value="zz page" /></form>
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
  // visitor that no trick has that name, or goes on showing the results of another
  // search under the new text.
  it('clears another search\'s results when a request fails, claims nothing, and asks again for the same text', async () => {
    for (const failure of [failed, unreachable]) {
      answers.push(failure);
      await type('zz loop');
      expect(shown()).toBe('');
    }
    expect(asked).toHaveLength(2);
    answers.push(items([{ name: 'Zz Loop', href: '/freestyle/tricks/zz_loop' }]));
    await type('zz loop');
    expect(shown()).toBe('Zz Loop');
  });

  // Defect caught: a failed repeat of the search already on the page wipes results
  // that are still right.
  it('keeps the results for the text in the box when a repeat of it fails', async () => {
    answers.push(failed);
    await type('zz page');
    expect(shown()).toBe('Results the page came with');

    // The same for results that came from typing: a longer text is asked for and never
    // answered, and the visitor goes back to the text whose results are showing.
    answers.push(items([{ name: 'Zz Loop', href: '/freestyle/tricks/zz_loop' }]));
    await type('zz loop');
    answers.push(() => new Promise<Answer>(() => {}), failed);
    await type('zz loopy');
    await type('zz loop');
    expect(asked).toHaveLength(4);
    expect(shown()).toBe('Zz Loop');
  });

  // Defect caught: a late failure of an earlier text clears the results of the text
  // typed after it.
  it('ignores the failure of a text no longer in the box', async () => {
    let fail: (e: Error) => void = () => {};
    answers.push(() => new Promise<Answer>((_ok, no) => { fail = no; }));
    await type('zz slow');
    answers.push(items([{ name: 'Zz Loop', href: '/freestyle/tricks/zz_loop' }]));
    await type('zz loop');
    fail(new TypeError('network down'));
    await vi.runAllTimersAsync();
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

  // Defect caught: a visitor whose name is not in the Dictionary is left at a dead end
  // while typing, the link searches the archive for something else, or typed markup
  // becomes part of the page.
  it('links a search with no match to the archive, searched for the text typed', async () => {
    const links = () => [...document.querySelectorAll('[data-trick-search-results] a')].map(a => a.getAttribute('href'));
    const typed = 'zz <b>"no"</b> & #$& +such?';
    answers.push(items([]), items([{ name: 'Zz Loop', href: '/freestyle/tricks/zz_loop' }]));
    await type(typed);
    expect(links()).toHaveLength(1);
    const link = new URL(links()[0]!, 'http://site.invalid');
    expect(link.pathname).toBe('/archive');
    expect([...link.searchParams]).toEqual([['q', typed]]);
    expect(link.hash).toBe('#names');
    expect(document.querySelector('[data-trick-search-results] b')).toBeNull();
    // A search that found something needs no such link.
    await type('zz loop');
    expect(links()).toEqual(['/freestyle/tricks/zz_loop']);
  });
});
