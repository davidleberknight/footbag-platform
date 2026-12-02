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

function mountForm(slugValue = '', extraHtml = ''): Form {
  document.body.innerHTML = `
    <input id="title" type="text" value="">
    <input id="start_date" type="date" value="">
    ${extraHtml}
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

  // Defect caught: an event ticked as the World Footbag Championships is
  // filled from its title instead of the standard worlds and host country, or
  // keeps the Worlds form once unticked, or the browser fills a different
  // hashtag from the one the server would make.
  it('fills a ticked Worlds with worlds and the host country, and the title again once unticked', () => {
    const f = mountForm('', '<input type="checkbox" id="is_worlds"><select id="country"><option value="">-</option><option value="Czech Republic">Czech Republic</option></select>');
    const worlds = document.getElementById('is_worlds') as HTMLInputElement;
    const country = document.getElementById('country') as HTMLSelectElement;
    type(f.date, '2026-07-01', 'change');
    type(f.title, 'Mundial 2026');
    expect(f.slug.value).toBe('mundial');
    worlds.checked = true;
    worlds.dispatchEvent(new Event('change'));
    expect(f.slug.value).toBe('worlds');
    country.value = 'Czech Republic';
    country.dispatchEvent(new Event('change'));
    expect(f.slug.value).toBe('worlds_czech_republic');
    worlds.checked = false;
    worlds.dispatchEvent(new Event('change'));
    expect(f.slug.value).toBe('mundial');
  });

  // Defect caught: the hashtag field can be filled before the title and first
  // day it is made from, so the creator types a hashtag the default would
  // have got right, or sees no year to check it against; or the title's
  // suggestion slips into the locked field and so unlocks it with no year.
  it('stays locked and empty until the title and first day are entered', () => {
    const f = mountForm();
    expect(f.slug.readOnly).toBe(true);
    type(f.title, 'Beaver Open');
    type(f.title, 'Beaver Open Jam');
    expect(f.slug.readOnly).toBe(true);
    expect(f.slug.value).toBe('');
    type(f.date, '2027-07-04', 'change');
    expect(f.slug.readOnly).toBe(false);
    expect(f.slug.value).toBe('beaver_open_jam');

    expect(mountForm('kept_tag').slug.readOnly).toBe(false);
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
    type(f.date, '2026-07-04', 'change');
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
