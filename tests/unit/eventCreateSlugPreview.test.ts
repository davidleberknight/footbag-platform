/**
 * Unit tests for the event-creation hashtag field script at
 * src/public/js/event-create.js.
 *
 * The event hashtag is #event_, the first day's year, then a part made from the
 * title. The script shows the year beside the field and fills the editable part
 * from the title once every required field is in. The server saves whatever the
 * field holds, so the filled part must be exactly what the server would make.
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

interface Form {
  title: HTMLInputElement; date: HTMLInputElement; city: HTMLInputElement;
  country: HTMLSelectElement; worlds: HTMLInputElement; slug: HTMLInputElement; prefix: HTMLElement;
}

interface Start { slug?: string; title?: string; date?: string; city?: string; country?: string; worlds?: boolean }

// The fields the real form has. City and country start filled, as the
// required fields the default waits for besides the title and first day.
function mountForm(start: Start = {}): Form {
  const country = start.country ?? 'United States';
  const option = (v: string): string => `<option value="${v}">${v || '-'}</option>`;
  document.body.innerHTML = `
    <input id="title" type="text" value="${start.title ?? ''}">
    <input id="start_date" type="date" value="${start.date ?? ''}">
    <input id="city" type="text" value="${start.city ?? 'Portland'}">
    <select id="country">${['', 'United States', 'Czech Republic', 'Japan'].map(option).join('')}</select>
    <input type="checkbox" id="is_worlds"${start.worlds ? ' checked' : ''}>
    <span data-event-slug-prefix>#event_YYYY_</span>
    <input id="slug" type="text" value="${start.slug ?? ''}">`;
  // The chosen country is set as the page's own select would hold it.
  (document.getElementById('country') as HTMLSelectElement).value = country;
  // eslint-disable-next-line no-new-func
  new Function(FOLD_SRC)();
  (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } }).footbagFold.useTable(TABLE.map);
  // eslint-disable-next-line no-new-func
  new Function(SCRIPT_SRC)();
  const el = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  return {
    title: el('title'), date: el('start_date'), city: el('city'), country: el('country'),
    worlds: el('is_worlds'), slug: el('slug'),
    prefix: document.querySelector('[data-event-slug-prefix]') as HTMLElement,
  };
}

function type(input: HTMLInputElement | HTMLSelectElement, value: string, event = 'input'): void {
  input.value = value;
  input.dispatchEvent(new Event(event));
}

function tick(box: HTMLInputElement, checked: boolean): void {
  box.checked = checked;
  box.dispatchEvent(new Event('change'));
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

  // Defect caught: letters with no a to z form are dropped from the default, so
  // the event's permanent hashtag is offered from part of its title.
  it('fills nothing from a title holding letters with no a to z form', () => {
    const f = mountForm({ country: 'Japan' });
    type(f.date, '2027-07-04', 'change');
    type(f.title, 'Osaka 大阪 Open');
    expect(f.slug.value).toBe('');
    expect(f.slug.readOnly).toBe(false);
  });

  // Defect caught: an event ticked as the World Footbag Championships is
  // filled from its title instead of the standard worlds and host country, or
  // keeps the Worlds form once unticked, or the browser fills a different
  // hashtag from the one the server would make.
  it('fills a ticked Worlds with worlds and the host country, and the title again once unticked', () => {
    const f = mountForm({ country: 'Japan' });
    type(f.date, '2026-07-01', 'change');
    type(f.title, 'Mundial 2026');
    expect(f.slug.value).toBe('mundial');
    tick(f.worlds, true);
    expect(f.slug.value).toBe('worlds_japan');
    type(f.country, 'Czech Republic', 'change');
    expect(f.slug.value).toBe('worlds_czech_republic');
    tick(f.worlds, false);
    expect(f.slug.value).toBe('mundial');
  });

  // Defect caught: the hashtag field opens before every required field is in,
  // so the creator types a hashtag the default would have got right, sees no
  // year to check it against, or a Worlds is offered with no host country,
  // a hashtag the server refuses.
  it('stays locked and empty until the title, first day, city and country are all entered', () => {
    const f = mountForm({ city: '', country: '' });
    expect(f.slug.readOnly).toBe(true);
    type(f.title, 'Beaver Open');
    type(f.date, '2027-07-04', 'change');
    expect(f.slug.readOnly, 'open without city and country').toBe(true);
    type(f.city, 'Portland');
    expect(f.slug.readOnly, 'open without country').toBe(true);
    expect(f.slug.value).toBe('');
    type(f.country, 'United States', 'change');
    expect(f.slug.readOnly).toBe(false);
    expect(f.slug.value).toBe('beaver_open');

    const noCity = mountForm({ city: '', title: 'Beaver Open', date: '2027-07-04' });
    expect(noCity.slug.readOnly, 'open without city').toBe(true);

    const worldsNoCountry = mountForm({ country: '', worlds: true, title: 'Worlds', date: '2027-07-04' });
    expect(worldsNoCountry.slug.readOnly).toBe(true);
    expect(worldsNoCountry.slug.value).toBe('');

    expect(mountForm({ slug: 'kept_tag', city: '', country: '' }).slug.readOnly).toBe(false);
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

  // Defect caught: on a form shown back after a refused submit, the default
  // the server kept is treated as typed, so ticking Worlds or editing the
  // title leaves the old hashtag in place and the next submit is refused or
  // saves a hashtag the creator never chose.
  it('still updates a shown-back default, and keeps a shown-back part the creator typed', () => {
    const shown = { title: 'Beaver Open', date: '2027-07-04', country: 'Japan' };
    const f = mountForm({ ...shown, slug: 'beaver_open' });
    tick(f.worlds, true);
    expect(f.slug.value).toBe('worlds_japan');

    const g = mountForm({ ...shown, slug: 'beaver_open' });
    type(g.title, 'Beaver Open Jam');
    expect(g.slug.value).toBe('beaver_open_jam');

    const own = mountForm({ ...shown, slug: 'my_own_part' });
    tick(own.worlds, true);
    type(own.title, 'Something Else');
    expect(own.slug.value).toBe('my_own_part');
  });
});
