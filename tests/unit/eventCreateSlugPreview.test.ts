/**
 * Unit tests for the event-creation hashtag field script at
 * src/public/js/event-create.js.
 *
 * The event hashtag is #event_, the first day's year, then a part made from the
 * title. The script shows the year beside the field and fills the editable part
 * from the title. The server saves whatever the field holds, so the filled part
 * must be exactly what the server would make from the title.
 */
// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SCRIPT_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/event-create.js'), 'utf8');
// The page loads the shared folding script and its table before event-create.js.
const FOLD_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/fold-token.js'), 'utf8');
const TABLE: { map: Record<string, string> } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../src/public/js/latin-ascii.json'), 'utf8'),
);

interface Form { title: HTMLInputElement; date: HTMLInputElement; slug: HTMLInputElement; prefix: HTMLElement }

function mountForm(slugValue = ''): Form {
  document.body.innerHTML = `
    <input id="title" type="text" value="">
    <input id="start_date" type="date" value="">
    <span data-event-slug-prefix>#event_YYYY_</span>
    <input id="slug" type="text" value="${slugValue}">`;
  // eslint-disable-next-line no-new-func
  new Function(FOLD_SRC)();
  (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } }).footbagFold.useTable(TABLE.map);
  // eslint-disable-next-line no-new-func
  new Function(SCRIPT_SRC)();
  return {
    title: document.getElementById('title') as HTMLInputElement,
    date: document.getElementById('start_date') as HTMLInputElement,
    slug: document.getElementById('slug') as HTMLInputElement,
    prefix: document.querySelector('[data-event-slug-prefix]') as HTMLElement,
  };
}

function type(input: HTMLInputElement, value: string, event = 'input'): void {
  input.value = value;
  input.dispatchEvent(new Event(event));
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('event-create.js hashtag field', () => {
  // Defect caught: the filled-in part differs from what the server makes from
  // the same title, so the creator sees one hashtag and gets another.
  it('fills the part after the year from the title, folded, without the event year', () => {
    const cases: Array<[string, string, string]> = [
      ['Zürich Café Cup', '2026-05-01', 'zurich_cafe_cup'],
      ['Beaver Open 2027', '2027-07-04', 'beaver_open'],
      ['Spirit of 1999 Jam', '2027-07-04', 'spirit_of_1999_jam'],
    ];
    for (const [title, date, expected] of cases) {
      const f = mountForm();
      type(f.date, date, 'change');
      type(f.title, title);
      expect(f.slug.value, `part for ${title}`).toBe(expected);
    }
  });

  // Defect caught: the shown year stays a placeholder or a stale year after
  // the first day changes, so the creator misreads their permanent hashtag.
  it('shows the first day\'s year beside the field and follows a change of date', () => {
    const f = mountForm();
    expect(f.prefix.textContent).toBe('#event_YYYY_');
    type(f.date, '2026-05-01', 'change');
    expect(f.prefix.textContent).toBe('#event_2026_');
    type(f.date, '2027-01-10', 'change');
    expect(f.prefix.textContent).toBe('#event_2027_');
  });

  // Defect caught: editing the title wipes out the part the creator edited.
  it('leaves a part the creator edited alone when the title changes', () => {
    const f = mountForm();
    type(f.title, 'Beaver Open');
    expect(f.slug.value).toBe('beaver_open');
    type(f.slug, 'beaver');
    type(f.title, 'Beaver Open Championships');
    expect(f.slug.value).toBe('beaver');
  });

  // Defect caught: a part the server re-showed after a refused submit is
  // replaced by a fresh suggestion when the page loads.
  it('keeps a part already in the field when the page loads', () => {
    const f = mountForm('my_own_part');
    type(f.title, 'Something Else');
    expect(f.slug.value).toBe('my_own_part');
  });
});
