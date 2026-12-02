/**
 * The fixed prefix of a club or event hashtag field, applied in the browser by
 * src/public/js/hashtag-field.js, and that script inside the event and club
 * creation forms.
 *
 * The browser must remove exactly what the server removes, so it runs the same
 * table of cases the server's rule runs. The line under the field tells the
 * creator what was removed, and names the year that stands when a pasted event
 * year differs from the first day's.
 */
// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PREFIX_CASES } from '../fixtures/hashtagPrefixCases';

const js = (name: string) => fs.readFileSync(path.resolve(__dirname, `../../src/public/js/${name}`), 'utf8');
const FIELD_SRC = js('hashtag-field.js');
const FOLD_SRC = js('fold-token.js');
const EVENT_SRC = js('event-create.js');
const CLUB_SRC = js('club-create.js');
const TABLE: { map: Record<string, string> } = JSON.parse(js('latin-ascii.json'));

interface HashtagField {
  stripPrefix(kind: string, typed: string): { rest: string; stripped: boolean; pastedYear: string };
}

function run(src: string): void {
  // eslint-disable-next-line no-new-func
  new Function(src)();
}

function loadShared(): void {
  run(FOLD_SRC);
  (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } }).footbagFold.useTable(TABLE.map);
  run(FIELD_SRC);
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('hashtag-field.js prefix rule', () => {
  // Defect caught: the browser removes a different prefix from the server, so
  // the creator is shown one hashtag and the server saves another.
  it('removes exactly what the server removes', () => {
    run(FIELD_SRC);
    const field = (window as unknown as { footbagHashtagField: HashtagField }).footbagHashtagField;
    for (const c of PREFIX_CASES) {
      expect(field.stripPrefix(c.kind, c.typed).rest, `${c.kind}: ${c.typed}`).toBe(c.rest);
    }
  });
});

describe('the event creation form', () => {
  function mountEvent(): { date: HTMLInputElement; slug: HTMLInputElement; form: HTMLFormElement } {
    document.body.innerHTML = `
      <form>
        <input id="title" type="text" value="">
        <input id="start_date" type="date" value="">
        <div class="hashtag-prefix-group">
          <span data-event-slug-prefix>#event_YYYY_</span>
          <input id="slug" type="text" value="">
        </div>
      </form>`;
    loadShared();
    run(EVENT_SRC);
    return {
      date: document.getElementById('start_date') as HTMLInputElement,
      slug: document.getElementById('slug') as HTMLInputElement,
      form: document.querySelector('form') as HTMLFormElement,
    };
  }
  const note = () => (document.querySelector('[data-fold-note]') as HTMLElement).textContent ?? '';

  // Defect caught: a pasted whole hashtag stays in the field, so the page shows
  // #event_2026_#event_2026_jam as the hashtag about to be made.
  it('removes a pasted #event_ and year and says so, naming the year that stands when they differ', () => {
    const f = mountEvent();
    f.date.value = '2026-05-01';
    f.date.dispatchEvent(new Event('change'));

    f.slug.value = '#event_2026_jam';
    f.slug.dispatchEvent(new Event('blur'));
    expect(f.slug.value).toBe('jam');
    const sameYear = note();
    expect(sameYear).not.toBe('');
    expect(sameYear).not.toContain('2026');

    f.slug.value = '#event_2024_jam';
    f.slug.dispatchEvent(new Event('blur'));
    expect(f.slug.value).toBe('jam');
    expect(note()).toContain('2026');

    f.slug.value = 'jam';
    f.slug.dispatchEvent(new Event('blur'));
    expect(note()).toBe('');
  });

  // Defect caught: Enter sends the form with the prefix still in the field, so
  // the creator never sees what was removed before the server re-shows it.
  it('holds a submit that removed a prefix, so the creator sees the result first', () => {
    const f = mountEvent();
    f.slug.value = '#event_2026_jam';
    const submit = new Event('submit', { cancelable: true });
    f.form.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
    expect(f.slug.value).toBe('jam');

    const again = new Event('submit', { cancelable: true });
    f.form.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
  });
});

describe('the club creation form', () => {
  // Defect caught: a pasted #club_ survives into the field, and folding then
  // keeps it as club_, so the club is made as #club_club_tokyo.
  it('removes a pasted #club_ before folding, and says so', () => {
    document.body.innerHTML = `
      <form>
        <input id="city" type="text" value="">
        <div class="hashtag-prefix-group"><span>#club_</span><input id="slug" type="text" value=""></div>
      </form>`;
    loadShared();
    run(CLUB_SRC);
    const slug = document.getElementById('slug') as HTMLInputElement;
    slug.value = '#club_Tōkyō';
    slug.dispatchEvent(new Event('blur'));
    expect(slug.value).toBe('tokyo');
    expect((document.querySelector('[data-fold-note]') as HTMLElement).textContent).toContain('#club_tokyo');

    slug.value = '#club_tokyo';
    slug.dispatchEvent(new Event('blur'));
    expect(slug.value).toBe('tokyo');
    expect((document.querySelector('[data-fold-note]') as HTMLElement).textContent).not.toBe('');
  });
});
