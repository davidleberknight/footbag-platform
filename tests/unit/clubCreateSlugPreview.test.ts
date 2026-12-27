/**
 * Unit tests for the club-creation hashtag suggestion at
 * src/public/js/club-create.js.
 *
 * The script fills the hashtag field from the club's city and name. The server
 * saves whatever the field holds, so the suggestion must follow the server's own
 * rule: a suggestion that differs from it becomes the club's permanent hashtag
 * and address.
 */
// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { slugifyForTag } from '../../src/services/slugify';
import { CLUB_FILLER_WORDS } from '../../src/services/clubTag';

const SCRIPT_SRC = fs.readFileSync(
  path.resolve(__dirname, '../../src/public/js/club-create.js'),
  'utf8',
);
const FIELD_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/hashtag-field.js'), 'utf8');
const CASES: Array<{ why: string; name: string; country: string; city: string; taken: string[]; tag: string | null }> = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../fixtures/clubHashtagCases.json'), 'utf8'),
);
// The page loads the shared folding script and its table before club-create.js.
const FOLD_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/fold-token.js'), 'utf8');
const TABLE: { map: Record<string, string> } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../src/public/js/latin-ascii.json'), 'utf8'),
);

function mountForm(slugValue = '', extraHtml = '', cityValue = ''): { city: HTMLInputElement; slug: HTMLInputElement } {
  document.body.innerHTML = `
    ${extraHtml}
    <input id="city" type="text" value="${cityValue}">
    <input id="slug" type="text" value="${slugValue}" data-hashtag-kind="club" data-hashtag-country-from="country" data-club-filler-words="${CLUB_FILLER_WORDS}">`;
  // eslint-disable-next-line no-new-func
  new Function(FOLD_SRC)();
  (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } }).footbagFold.useTable(TABLE.map);
  // eslint-disable-next-line no-new-func
  new Function(FIELD_SRC)();
  // eslint-disable-next-line no-new-func
  new Function(SCRIPT_SRC)();
  return {
    city: document.getElementById('city') as HTMLInputElement,
    slug: document.getElementById('slug') as HTMLInputElement,
  };
}

function leaveCity(city: HTMLInputElement, value: string): void {
  city.value = value;
  city.dispatchEvent(new Event('blur'));
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('club-create.js hashtag suggestion', () => {
  it('suggests exactly what the server would derive from the city, accents and all', () => {
    const cities = ['Zürich', 'Kraków', 'São Paulo', 'Łódź', 'Ørestad', 'Đà Nẵng', 'St. Louis', 'Denver'];
    for (const cityName of cities) {
      const { city, slug } = mountForm();
      leaveCity(city, cityName);
      expect(slug.value, `suggestion for ${cityName}`).toBe(slugifyForTag(cityName));
    }
  });

  // Defect caught: the hashtag field can be filled before the city it is
  // suggested from, or a value shown back after an error is locked and so
  // dropped from the next submit.
  it('stays locked and empty until the name, city and country are in, then shows the default', () => {
    const { city, slug } = mountForm('', '<input id="name" value=""><select id="country"><option value="">-</option><option value="Brazil">Brazil</option></select>');
    const name = document.getElementById('name') as HTMLInputElement;
    const country = document.getElementById('country') as HTMLSelectElement;
    expect(slug.readOnly).toBe(true);
    city.value = 'São Paulo';
    city.dispatchEvent(new Event('input'));
    name.value = 'Paulista Footbag';
    name.dispatchEvent(new Event('input'));
    expect(slug.readOnly).toBe(true);
    expect(slug.value).toBe('');
    country.value = 'Brazil';
    country.dispatchEvent(new Event('change'));
    expect(slug.readOnly).toBe(false);
    expect(slug.value).toBe('sao_paulo_paulista');

    const shownBack = mountForm('kept_tag');
    expect(shownBack.slug.readOnly).toBe(false);
  });

  // Defect caught: on a form shown back after a refused submit, the city
  // default the server kept is treated as typed, so correcting the city leaves
  // the club with a hashtag for the wrong city.
  it('still updates a shown-back city default when the city changes, and keeps a typed one', () => {
    const shownBack = mountForm('zurich', '', 'Zürich');
    leaveCity(shownBack.city, 'Basel');
    expect(shownBack.slug.value).toBe('basel');

    const typed = mountForm('zurich_kickers', '', 'Zürich');
    leaveCity(typed.city, 'Basel');
    expect(typed.slug.value).toBe('zurich_kickers');
  });

  // Defect caught: letters with no a to z form are dropped from the default, so
  // the club's permanent hashtag is offered from part of the city's name.
  it('suggests nothing from a city holding letters with no a to z form', () => {
    const partly = mountForm();
    leaveCity(partly.city, 'Osaka 大阪');
    expect(partly.slug.value).toBe('');
    // The field is open, so the member can type one.
    expect(partly.slug.readOnly).toBe(false);
  });

  // Defect caught: the form suggests one hashtag and the site's rule makes another,
  // so a club created here is named differently from one carried over.
  it('suggests the shared cases\' hand-written hashtag, country, city and own name', () => {
    const tokens: Record<string, string> = { 'United States': 'usa' };
    const cases = CASES.filter((c) => c.city !== '' && c.taken.length === 0);
    expect(cases.length).toBeGreaterThan(5);
    for (const c of cases) {
      const token = tokens[c.country] ?? c.country.toLowerCase();
      const { city, slug } = mountForm('', `<input id="name" value="${c.name}">
        <select id="country"><option value="${c.country}" data-hashtag-token="${token}">${c.country}</option></select>`);
      (document.getElementById('country') as HTMLSelectElement).value = c.country;
      leaveCity(city, c.city);
      expect(`#club_${token}_${slug.value}`, c.why).toBe(c.tag);
    }
  });

  it('leaves a hashtag the member typed alone', () => {
    const { city, slug } = mountForm('my_own_tag');
    leaveCity(city, 'Zürich');
    expect(slug.value).toBe('my_own_tag');
  });

  it('folds a typed hashtag on leaving the field', () => {
    const { slug } = mountForm();
    slug.value = 'Zürich-Nord';
    slug.dispatchEvent(new Event('blur'));
    expect(slug.value).toBe('zurich_nord');
  });

  // Folding would drop the letters and fix a club hashtag the creator did not type.
  it('leaves a typed hashtag with letters that have no a to z form as typed', () => {
    const { slug } = mountForm();
    slug.value = 'tokyo_東京';
    slug.dispatchEvent(new Event('blur'));
    expect(slug.value).toBe('tokyo_東京');
  });
});
