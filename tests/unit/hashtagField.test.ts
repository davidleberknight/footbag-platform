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
import { TYPED_SLUG_CASES } from '../fixtures/typedSlugCases';

const js = (name: string) => fs.readFileSync(path.resolve(__dirname, `../../src/public/js/${name}`), 'utf8');
const FIELD_SRC = js('hashtag-field.js');
const FOLD_SRC = js('fold-token.js');
const EVENT_SRC = js('event-create.js');
const CLUB_SRC = js('club-create.js');
const TABLE: { map: Record<string, string> } = JSON.parse(js('latin-ascii.json'));

interface HashtagField {
  stripPrefix(kind: string, typed: string, country?: string): { rest: string; stripped: boolean; pastedYear: string };
  check(kind: string, typed: string, country?: string): { ok: true; slug: string } | { ok: false; message: string };
  watchAll(): void;
}

const hashtagField = () => (window as unknown as { footbagHashtagField: HashtagField }).footbagHashtagField;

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
      expect(field.stripPrefix(c.kind, c.typed, c.country ?? '').rest, `${c.kind}: ${c.typed}`).toBe(c.rest);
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
        <div class="hashtag-prefix-group"><span>#club_</span><input id="slug" type="text" value="" data-hashtag-kind="club"></div>
      </form>`;
    loadShared();
    run(CLUB_SRC);
    // As in a browser, the page script's handlers come before the result line's.
    const slug = document.getElementById('slug') as HTMLInputElement;
    slug.setAttribute('data-hashtag-result-lead', 'Lead:');
    hashtagField().watchAll();
    slug.value = '#club_Tōkyō';
    slug.dispatchEvent(new Event('blur'));
    expect(slug.value).toBe('tokyo');
    expect((document.querySelector('[data-fold-note]') as HTMLElement).textContent).not.toBe('');
    expect((document.querySelector('[data-hashtag-result]') as HTMLElement).textContent).toContain('#club_tokyo');

    slug.value = '#club_tokyo';
    slug.dispatchEvent(new Event('blur'));
    expect(slug.value).toBe('tokyo');
    expect((document.querySelector('[data-fold-note]') as HTMLElement).textContent).not.toBe('');
  });
});

describe('the club creation form and its country', () => {
  // Defect caught: the fixed part in front of the field, or the finished hashtag
  // under it, keeps the country first chosen, so the creator approves a
  // permanent hashtag the server does not store.
  it('shows the chosen country in front of the field and in the finished hashtag, and follows a change', () => {
    document.body.innerHTML = `
      <form>
        <input id="city" type="text" value="Portland">
        <select id="country">
          <option value="" data-hashtag-token="">-</option>
          <option value="United States" data-hashtag-token="usa">United States</option>
          <option value="Jamaica" data-hashtag-token="jamaica">Jamaica</option>
        </select>
        <div class="hashtag-prefix-group"><span data-club-slug-prefix>#club_</span><input id="slug" type="text" value=""
          data-hashtag-kind="club" data-hashtag-country-from="country" data-hashtag-result-lead="Lead:"></div>
      </form>`;
    loadShared();
    run(CLUB_SRC);
    hashtagField().watchAll();
    const country = document.getElementById('country') as HTMLSelectElement;
    const shown = () => (document.querySelector('[data-club-slug-prefix]') as HTMLElement).textContent;
    const finished = () => (document.querySelector('[data-hashtag-result]') as HTMLElement).textContent;
    const choose = (value: string) => { country.value = value; country.dispatchEvent(new Event('change')); };

    choose('United States');
    expect(shown()).toBe('#club_usa_');
    expect(finished()).toContain('#club_usa_portland');
    choose('Jamaica');
    expect(shown()).toBe('#club_jamaica_');
    expect(finished()).toContain('#club_jamaica_portland');
  });
});

describe('hashtag-field.js pattern check', () => {
  // Defect caught: the line under a field passes a value the server refuses, or
  // shows a folded value the server would store differently.
  it('gives each value or refusal the server gives, from the shared table', () => {
    loadShared();
    for (const c of TYPED_SLUG_CASES) {
      const expected = c.message !== undefined ? { ok: false, message: c.message } : { ok: true, slug: c.slug };
      expect(hashtagField().check(c.kind, c.typed, c.country ?? ''), `${c.kind}: ${c.typed}`).toEqual(expected);
    }
  });
});

// A browser runs the deferred page scripts and only then DOMContentLoaded, when
// the result line is attached, so the page's own handling of a left field runs
// first. These mounts do the same: page script, then watchAll.
describe('the result line under a hashtag field', () => {
  const line = () => document.querySelector('[data-hashtag-result]') as HTMLElement;
  const enter = (input: HTMLInputElement) => {
    const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input.dispatchEvent(e);
    return e;
  };

  function mountEventForm(): { title: HTMLInputElement; date: HTMLInputElement; slug: HTMLInputElement; form: HTMLFormElement } {
    document.body.innerHTML = `
      <form>
        <input id="title" type="text" value="">
        <input id="start_date" type="date" value="">
        <div class="form-field">
          <div class="hashtag-prefix-group">
            <span data-event-slug-prefix>#event_YYYY_</span>
            <input id="slug" type="text" value="" data-hashtag-kind="event" data-hashtag-year-from="start_date">
          </div>
        </div>
      </form>`;
    loadShared();
    run(EVENT_SRC);
    const slug = document.getElementById('slug') as HTMLInputElement;
    slug.setAttribute('data-hashtag-result-lead', 'Lead:');
    hashtagField().watchAll();
    return {
      title: document.getElementById('title') as HTMLInputElement,
      date: document.getElementById('start_date') as HTMLInputElement,
      slug,
      form: document.querySelector('form') as HTMLFormElement,
    };
  }

  // Defect caught: the creator types a hashtag and never sees the whole of it,
  // prefix and year included, before it is fixed for good.
  // An event may be next year's, so a hashtag with a placeholder year would
  // mislead: none is named until the first day is chosen.
  it('names the whole event hashtag only once the first day gives it a year', () => {
    const f = mountEventForm();
    f.slug.value = 'Doo Jam!';
    f.slug.dispatchEvent(new Event('blur'));
    expect(f.slug.value).toBe('doo_jam');
    expect(line().textContent).not.toContain('#event_');

    f.date.value = '2027-05-01';
    f.date.dispatchEvent(new Event('change'));
    expect(line().textContent).toContain('#event_2027_doo_jam');
    expect(line().className).toBe('form-hint');
  });

  // Defect caught: the finished hashtag appears only after the creator leaves
  // the field, so while typing they never see what they are making; or the
  // field is rewritten mid-word, swallowing the space before the next word.
  it('follows each keystroke without rewriting what is being typed', () => {
    const f = mountEventForm();
    f.date.value = '2026-05-01';
    f.slug.value = 'doo ';
    f.slug.dispatchEvent(new Event('input'));
    expect(f.slug.value).toBe('doo ');
    expect(line().textContent).toContain('#event_2026_doo');
  });

  // Defect caught: a value that is only unfinished turns red on each
  // keystroke, and a screen reader announces a refusal for every letter; the
  // refusal still comes once the field is left.
  it('holds a refusal back while typing and shows it on leaving the field', () => {
    const f = mountEventForm();
    f.date.value = '2026-05-01';
    f.slug.value = '__';
    f.slug.dispatchEvent(new Event('input'));
    expect(line().className).toBe('form-hint');
    expect(line().textContent).toBe('');
    f.slug.dispatchEvent(new Event('blur'));
    expect(line().className).toBe('form-field-error');
  });

  // Defect caught: Enter in the hashtag field sends the form before the creator
  // has seen the hashtag it makes.
  it('checks the value on Enter instead of sending the form', () => {
    const f = mountEventForm();
    f.date.value = '2026-05-01';
    f.slug.value = 'doo';
    expect(enter(f.slug).defaultPrevented).toBe(true);
    expect(line().textContent).toContain('#event_2026_doo');
  });

  // Defect caught: a value the server will refuse looks accepted until the
  // form comes back, or the form is sent with it.
  it('shows the server refusal in place of the value and holds the form', () => {
    const f = mountEventForm();
    f.slug.value = '!!!';
    f.slug.dispatchEvent(new Event('blur'));
    expect(line().className).toBe('form-field-error');
    expect(line().textContent).toBe('The hashtag needs at least one letter or digit after the year.');
    const submit = new Event('submit', { cancelable: true });
    f.form.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);

    f.slug.value = 'doo';
    const again = new Event('submit', { cancelable: true });
    f.form.dispatchEvent(again);
    expect(again.defaultPrevented).toBe(false);
  });

  // Defect caught: the hashtag made from the title appears in the box but the
  // line keeps naming an earlier one, or none.
  it('names the hashtag the title suggests', () => {
    const f = mountEventForm();
    f.date.value = '2026-05-01';
    f.title.value = 'Swiss Jam Zürich';
    f.title.dispatchEvent(new Event('input'));
    expect(f.slug.value).toBe('swiss_jam_zurich');
    expect(line().textContent).toContain('#event_2026_swiss_jam_zurich');
  });

  // Defect caught: a person typing a profile URL keeps reading the placeholder
  // address instead of their own.
  it('shows a profile address in place of the fixed placeholder line', () => {
    document.body.innerHTML = `
      <form>
        <input id="slug" type="text" value="" data-hashtag-kind="profile" data-hashtag-static-hint="hint">
        <small id="hint">footbag.org/members/your_slug</small>
      </form>`;
    loadShared();
    const slug = document.getElementById('slug') as HTMLInputElement;
    slug.setAttribute('data-hashtag-result-lead', 'Lead:');
    hashtagField().watchAll();
    const hint = document.getElementById('hint') as HTMLElement;
    slug.value = 'Zoë Müller';
    slug.dispatchEvent(new Event('blur'));
    expect(line().textContent).toContain('footbag.org/members/zoe_muller');
    expect(hint.hidden).toBe(true);

    slug.value = '';
    slug.dispatchEvent(new Event('blur'));
    expect(line().textContent).toBe('');
    expect(hint.hidden).toBe(false);
  });

  // Defect caught: Enter in a hashtag lookup or filter no longer runs it, or a
  // lookup with letters that fold to nothing is sent and silently ignored.
  it('lets Enter send a lookup, and holds one the rule refuses', () => {
    document.body.innerHTML = `
      <form><input id="tag" type="text" value="" data-hashtag-kind="filter"></form>`;
    loadShared();
    const tag = document.getElementById('tag') as HTMLInputElement;
    tag.setAttribute('data-hashtag-result-lead', 'Lead');
    hashtagField().watchAll();
    const form = document.querySelector('form') as HTMLFormElement;

    tag.value = 'Freestyle';
    expect(enter(tag).defaultPrevented).toBe(false);
    tag.dispatchEvent(new Event('blur'));
    expect(line().textContent).toContain('#freestyle');
    expect(tag.value).toBe('Freestyle');

    tag.value = '東京';
    const submit = new Event('submit', { cancelable: true });
    form.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
    expect(line().className).toBe('form-field-error');
  });
});
