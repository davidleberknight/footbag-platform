/**
 * The hashtag chip field at src/public/js/tag-chips.js folds what a member types
 * by the site's one rule, so the chip shows the hashtag the server will store,
 * and says under the field what folding did.
 *
 * The line under the field exists, empty and announced, before any text is put
 * in it, because a screen reader announces a live region's change only when the
 * region was already there. It speaks only of a chip actually added.
 */
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TOKEN_RULES, tagRuleRefusal } from '../../src/services/typedTokenRules';

const CHIPS_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/tag-chips.js'), 'utf8');
const FOLD_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/fold-token.js'), 'utf8');
const TABLE: { map: Record<string, string> } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../src/public/js/latin-ascii.json'), 'utf8'),
);

interface Field {
  text: HTMLInputElement;
  hidden: HTMLInputElement;
  note: HTMLElement;
  chips(): string[];
}

function mount(opts: { tableLoaded?: boolean; value?: string } = {}): Field {
  document.body.innerHTML = `
    <form><input type="text" id="tags" name="tags" value="${opts.value ?? ''}" data-tag-chips></form>`;
  // eslint-disable-next-line no-new-func
  new Function(FOLD_SRC)();
  if (opts.tableLoaded !== false) {
    (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } })
      .footbagFold.useTable(TABLE.map);
  }
  // eslint-disable-next-line no-new-func
  new Function(CHIPS_SRC)();
  return {
    text: document.getElementById('tags') as HTMLInputElement,
    hidden: document.querySelector('input[type="hidden"][name="tags"]') as HTMLInputElement,
    note: document.querySelector('[data-fold-note]') as HTMLElement,
    chips: () => Array.from(document.querySelectorAll('.tag-chip-input-chip')).map((c) => c.getAttribute('data-tag') ?? ''),
  };
}

function type(field: Field, value: string): void {
  field.text.value = value;
  field.text.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('tag-chips.js folding', () => {
  // Without the announcer in place first, a screen-reader user hears nothing
  // when the line appears.
  it('places an empty announced line under the field before anything is typed', () => {
    const field = mount();
    expect(field.note).not.toBeNull();
    expect(field.note.getAttribute('aria-live')).toBe('polite');
    expect(field.note.textContent).toBe('');
    expect(field.text.getAttribute('aria-describedby') ?? '').toContain(field.note.id);
  });

  // A chip showing a different token than the server stores would mislead the member.
  it('turns a typed accented, hyphenated hashtag into its folded chip and names both forms', () => {
    const field = mount();
    type(field, '#Zoë-Müller');
    expect(field.chips()).toEqual(['zoe_muller']);
    expect(field.hidden.value).toBe('#zoe_muller');
    expect(field.note.textContent).toContain('#zoe_muller');
    expect(field.note.textContent).toContain('Zoë-Müller');
  });

  it('says nothing for a hashtag typed clean, and clears the line when a chip is removed', () => {
    const field = mount();
    type(field, 'Zoë');
    expect(field.note.textContent).not.toBe('');
    type(field, 'plain');
    expect(field.note.textContent).toBe('');
    type(field, 'Müller');
    expect(field.note.textContent).not.toBe('');
    (document.querySelector('.tag-chip-input-chip-remove') as HTMLButtonElement).click();
    expect(field.note.textContent).toBe('');
  });

  it('adds no second chip for a hashtag already there in another spelling', () => {
    const field = mount();
    type(field, 'zoe_muller');
    type(field, 'Zoë Müller');
    expect(field.chips()).toEqual(['zoe_muller']);
  });

  // The server refuses such a hashtag; a chip would promise a save that fails.
  it('refuses a hashtag with letters that have no a to z form, keeping the text', () => {
    const field = mount();
    type(field, '#tokyo東京');
    expect(field.chips()).toEqual([]);
    expect(field.text.value).toBe('#tokyo東京');
    expect(field.note.textContent).toContain('tokyo東京');
  });

  it(`stops at the server's ${TOKEN_RULES.tagsPerItem} hashtags with a line, adding no more`, () => {
    const field = mount();
    for (let i = 0; i < TOKEN_RULES.tagsPerItem; i++) type(field, `count${i}`);
    expect(field.chips()).toHaveLength(TOKEN_RULES.tagsPerItem);
    expect(field.note.textContent).toBe('');
    type(field, 'onemore');
    expect(field.chips()).toHaveLength(TOKEN_RULES.tagsPerItem);
    expect(field.chips()).not.toContain('onemore');
    expect(field.note.textContent).not.toBe('');
  });

  // Before the letter table arrives the chip keeps the typed text and the server
  // folds on save, so no chip ever shows a fold the server would not make.
  it('folds nothing and writes no line while the letter table is not loaded', () => {
    const field = mount({ tableLoaded: false });
    type(field, '#Zoë-Müller');
    expect(field.chips()).toEqual(['Zoë-Müller']);
    expect(field.note.textContent).toBe('');
  });

  it('shows saved hashtags once each, with a single leading #', () => {
    const field = mount({ value: '#beach #Zoë' });
    expect(field.chips()).toEqual(['beach', 'zoe']);
    expect(field.hidden.value).toBe('#beach #zoe');
  });
});

// What a person types until they commit it is one hashtag, and each '#' starts
// a new one, the rule the server applies to the same text.
describe('tag-chips.js hashtag boundaries', () => {
  // Typing asks the server for suggestions; nothing here is about them.
  class SilentRequest {
    open(): void { /* never answered */ }
    setRequestHeader(): void { /* never answered */ }
    send(): void { /* never answered */ }
  }
  beforeEach(() => { vi.stubGlobal('XMLHttpRequest', SilentRequest); });
  afterEach(() => { vi.unstubAllGlobals(); });

  // Defect caught: before the letter table arrives, the words of one hashtag
  // are run together, so "footbag chin lone" is saved as #footbagchinlone.
  it('joins the words of one hashtag with underscores while the letter table is not loaded', () => {
    const field = mount({ tableLoaded: false });
    type(field, 'footbag chin lone');
    expect(field.chips()).toEqual(['footbag_chin_lone']);
  });

  function key(field: Field, k: string): KeyboardEvent {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    field.text.dispatchEvent(e);
    return e;
  }
  function input(field: Field, value: string): void {
    field.text.value = value;
    field.text.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Defect caught: a pasted "#a #b" becomes one chip #a_b, so the item is saved
  // with a hashtag the member never meant.
  it('makes a chip of each # in the text when Enter is pressed', () => {
    for (const typed of ['#chinlone #club_wellington', '#chinlone#club_wellington']) {
      const field = mount();
      type(field, typed);
      expect(field.chips(), typed).toEqual(['chinlone', 'club_wellington']);
      expect(field.hidden.value, typed).toBe('#chinlone #club_wellington');
      expect(field.text.value, typed).toBe('');
    }
  });

  // Defect caught: words typed without a # are split into several chips.
  it('makes one chip of words typed without a #', () => {
    const field = mount();
    type(field, 'footbag chin lone');
    expect(field.chips()).toEqual(['footbag_chin_lone']);
  });

  // Defect caught: a space ends the hashtag, so "footbag chin lone" can never be typed.
  it('commits nothing on a space', () => {
    const field = mount();
    field.text.value = 'footbag';
    const e = key(field, ' ');
    expect(e.defaultPrevented).toBe(false);
    expect(field.chips()).toEqual([]);
    expect(field.text.value).toBe('footbag');
  });

  // Defect caught: Tab past a refused hashtag is swallowed, so a keyboard user
  // cannot leave the field until they fix it.
  it('commits on Tab and lets focus move on, even past a refused hashtag', () => {
    const field = mount();
    field.text.value = '#chinlone';
    expect(key(field, 'Tab').defaultPrevented).toBe(true);
    expect(field.chips()).toEqual(['chinlone']);
    field.text.value = '#tokyo東京';
    expect(key(field, 'Tab').defaultPrevented).toBe(false);
    expect(field.text.value).toBe('#tokyo東京');
  });

  // Defect caught: a second hashtag typed after the first is merged into it.
  it('commits the text before a newly typed # and leaves the box holding the #', () => {
    const field = mount();
    input(field, '#chinlone');
    expect(field.chips()).toEqual([]);
    input(field, '#chinlone#');
    expect(field.chips()).toEqual(['chinlone']);
    expect(field.text.value).toBe('#');
  });

  it('starts nothing for a # typed first in an empty box', () => {
    const field = mount();
    input(field, '#');
    expect(field.chips()).toEqual([]);
    expect(field.text.value).toBe('#');
  });

  // Defect caught: a paste of several hashtags leaves them all in the box as one.
  it('turns a pasted list into chips, leaving the last in the box until Enter', () => {
    const field = mount();
    input(field, '#chinlone #club_wellington #footbag chin lone');
    expect(field.chips()).toEqual(['chinlone', 'club_wellington']);
    expect(field.text.value).toBe('#footbag chin lone');
    type(field, field.text.value);
    expect(field.chips()).toEqual(['chinlone', 'club_wellington', 'footbag_chin_lone']);
  });

  // Defect caught: a refused hashtag takes the good ones down with it, or is lost.
  it('keeps a refused hashtag in the box while the others become chips', () => {
    const field = mount();
    type(field, '#chinlone #tokyo東京');
    expect(field.chips()).toEqual(['chinlone']);
    expect(field.text.value).toBe('#tokyo東京');
    expect(field.note.textContent).toContain('tokyo東京');
  });

  // Defect caught: text typed but not committed is submitted as one merged
  // hashtag, or split at its spaces.
  it('splits text left in the box on submit by the same rule', () => {
    for (const [typed, want] of [
      ['#chinlone #club_wellington', ['chinlone', 'club_wellington']],
      ['#chinlone#club_wellington', ['chinlone', 'club_wellington']],
      ['footbag chin lone', ['footbag_chin_lone']],
    ] as const) {
      const field = mount();
      field.text.value = typed;
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(field.chips(), typed).toEqual(want);
      expect(field.hidden.value, typed).toBe(want.map((t) => `#${t}`).join(' '));
    }
  });

  // Defect caught: a form re-shown with the typed text splits it into one chip per word.
  it('reads a field filled with typed text by the same rule', () => {
    const field = mount({ value: 'footbag chin lone #club_wellington' });
    expect(field.chips()).toEqual(['footbag_chin_lone', 'club_wellington']);
  });
});

describe('tag-chips.js standard-hashtag offer', () => {
  // Each request the script opens, answered by the case when it chooses.
  class HeldRequest {
    static opened: HeldRequest[] = [];
    status = 0;
    responseText = '';
    onload: (() => void) | null = null;
    open(): void { HeldRequest.opened.push(this); }
    setRequestHeader(): void { /* headers are not under test */ }
    send(): void { /* answered later by answer() */ }
    answer(body: unknown): void {
      this.status = 200;
      this.responseText = JSON.stringify(body);
      this.onload?.();
    }
  }
  const HIT = [{ normalized: '#event_2026_worlds', display: '#event_2026_worlds', name: 'Worlds 2026' }];

  function mountEntry(): Field {
    document.body.innerHTML = `
      <form><input type="text" id="tags" name="tags" value="" data-tag-chips data-tag-entry></form>`;
    // eslint-disable-next-line no-new-func
    new Function(FOLD_SRC)();
    (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } })
      .footbagFold.useTable(TABLE.map);
    // eslint-disable-next-line no-new-func
    new Function(CHIPS_SRC)();
    return {
      text: document.getElementById('tags') as HTMLInputElement,
      hidden: document.querySelector('input[type="hidden"][name="tags"]') as HTMLInputElement,
      note: document.querySelector('[data-fold-note]') as HTMLElement,
      chips: () => Array.from(document.querySelectorAll('.tag-chip-input-chip')).map((c) => c.getAttribute('data-tag') ?? ''),
    };
  }

  beforeEach(() => {
    HeldRequest.opened = [];
    vi.stubGlobal('XMLHttpRequest', HeldRequest);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Defect caught: an answer arriving after its hashtag was removed still
  // offers to swap a hashtag the member no longer has.
  it('offers the swap for a hashtag still there, and ignores a late answer for one removed', () => {
    const field = mountEntry();
    type(field, 'worlds');
    type(field, 'gone');
    const [forWorlds, forGone] = HeldRequest.opened;
    const goneChip = document.querySelector('.tag-chip-input-chip[data-tag="gone"]') as HTMLElement;
    (goneChip.querySelector('.tag-chip-input-chip-remove') as HTMLButtonElement).click();
    forGone.answer(HIT);
    forWorlds.answer(HIT);
    expect(document.querySelector('[data-did-you-mean="gone"]')).toBeNull();
    expect(document.querySelector('[data-did-you-mean="worlds"]')).not.toBeNull();
  });
});

describe('tag-chips.js in a field that applies hashtags to media', () => {
  // Each request the script opens, with its address, answered by the case.
  class AskedRequest {
    static opened: AskedRequest[] = [];
    url = '';
    status = 0;
    responseText = '';
    onload: (() => void) | null = null;
    open(_method: string, url: string): void { this.url = url; AskedRequest.opened.push(this); }
    setRequestHeader(): void { /* headers are not under test */ }
    send(): void { /* answered later by answer() */ }
    answer(body: unknown): void {
      this.status = 200;
      this.responseText = JSON.stringify(body);
      this.onload?.();
    }
  }

  function mountTags(kind: string): Field {
    document.body.innerHTML = `
      <form><input type="text" id="tags" name="tags" value="" data-tag-chips data-tag-entry data-hashtag-kind="${kind}"></form>`;
    // eslint-disable-next-line no-new-func
    new Function(FOLD_SRC)();
    (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } })
      .footbagFold.useTable(TABLE.map);
    // eslint-disable-next-line no-new-func
    new Function(CHIPS_SRC)();
    return {
      text: document.getElementById('tags') as HTMLInputElement,
      hidden: document.querySelector('input[type="hidden"][name="tags"]') as HTMLInputElement,
      note: document.querySelector('[data-fold-note]') as HTMLElement,
      chips: () => Array.from(document.querySelectorAll('.tag-chip-input-chip')).map((c) => c.getAttribute('data-tag') ?? ''),
    };
  }

  beforeEach(() => {
    AskedRequest.opened = [];
    vi.stubGlobal('XMLHttpRequest', AskedRequest);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Defect caught: a member types #by_ or #curated, sees a chip, and learns
  // only on submit that the whole form was refused for it. A filter field,
  // where those are ordinary hashtags to search by, must still take them.
  it('refuses the platform-applied hashtags as typed, and only in a media tag field', () => {
    const field = mountTags('tags');
    for (const typed of ['#by_someone', '#Curated']) {
      type(field, typed);
      expect(field.chips(), typed).toEqual([]);
      expect(field.text.value, typed).toBe(typed);
      expect(field.note.textContent, typed).not.toBe('');
    }
    expect(field.hidden.value).toBe('');

    const filter = mountTags('filter');
    type(filter, '#curated');
    expect(filter.chips()).toEqual(['curated']);
  });

  // Defect caught: a mistyped event hashtag silently becomes a new freeform
  // tag, so the member's media never reaches the event's gallery.
  it('warns of an event or club hashtag no event or club holds, keeps it, and offers the nearest', () => {
    const field = mountTags('tags');
    type(field, '#event_2026_wrolds');
    expect(field.chips()).toEqual(['event_2026_wrolds']);
    const [asked] = AskedRequest.opened;
    expect(asked.url).toBe('/tags/suggest?standard=event_2026_wrolds');
    asked.answer({
      held: false,
      suggestion: { normalized: '#event_2026_worlds', display: '#event_2026_worlds', name: 'Worlds 2026' },
    });
    expect(document.querySelector('[data-unheld-standard="event_2026_wrolds"]')).not.toBeNull();
    expect(document.querySelector('[data-did-you-mean="event_2026_wrolds"]')).not.toBeNull();
    expect(field.chips()).toEqual(['event_2026_wrolds']);

    // Removing the hashtag takes its warning and offer with it.
    const chip = document.querySelector('.tag-chip-input-chip[data-tag="event_2026_wrolds"]') as HTMLElement;
    (chip.querySelector('.tag-chip-input-chip-remove') as HTMLButtonElement).click();
    expect(document.querySelector('[data-unheld-standard]')).toBeNull();
    expect(document.querySelector('[data-did-you-mean]')).toBeNull();
  });

  // Defect caught: a correct event hashtag is flagged as unknown, telling the
  // member their right hashtag is wrong.
  it('says nothing about an event hashtag an event holds', () => {
    const field = mountTags('tags');
    type(field, '#event_2026_worlds');
    AskedRequest.opened[0].answer({ held: true, suggestion: null });
    expect(document.querySelector('[data-unheld-standard]')).toBeNull();
    expect(field.chips()).toEqual(['event_2026_worlds']);
  });
});

describe('tag-chips.js refusals the server would give', () => {
  // Defect caught: text that folds to nothing vanishes on Enter with no chip
  // and no word, so the member cannot tell what happened to it.
  it('keeps text that folds to nothing in the box and says why', () => {
    const field = mount();
    type(field, '!!!');
    expect(field.chips()).toEqual([]);
    expect(field.text.value).toBe('!!!');
    expect(field.note.textContent).toBe(tagRuleRefusal('#!!!'));
  });

  // Defect caught: a hashtag past the length limit becomes a chip and the
  // server then refuses the whole save.
  it('refuses a hashtag one past the length limit and takes one at it', () => {
    const field = mount();
    const room = TOKEN_RULES.tagMaxLength - 1;
    type(field, 'a'.repeat(room + 1));
    expect(field.chips()).toEqual([]);
    expect(field.note.textContent).toBe(tagRuleRefusal(`#${'a'.repeat(room + 1)}`));

    type(field, 'a'.repeat(room));
    expect(field.chips()).toEqual(['a'.repeat(room)]);
  });
});

describe('tag-chips.js typing, suggestions and submit', () => {
  // Each request the script opens, with its address, answered by the case.
  class AnsweredRequest {
    static opened: AnsweredRequest[] = [];
    url = '';
    status = 0;
    responseText = '';
    onload: (() => void) | null = null;
    open(_method: string, url: string): void { this.url = url; AnsweredRequest.opened.push(this); }
    setRequestHeader(): void { /* headers are not under test */ }
    send(): void { /* answered later by answer() */ }
    answer(body: unknown): void {
      this.status = 200;
      this.responseText = JSON.stringify(body);
      this.onload?.();
    }
  }

  beforeEach(() => {
    AnsweredRequest.opened = [];
    vi.stubGlobal('XMLHttpRequest', AnsweredRequest);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // A field as a page draws it, with whatever its markup says about its kind.
  function mountAs(attrs: string, value = '', wrap: (field: string) => string = (field) => field): Field {
    document.body.innerHTML = `<form>${wrap(
      `<input type="text" id="tags" name="tags" value="${value}" data-tag-chips ${attrs}>`)}</form>`;
    // eslint-disable-next-line no-new-func
    new Function(FOLD_SRC)();
    (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } })
      .footbagFold.useTable(TABLE.map);
    // eslint-disable-next-line no-new-func
    new Function(CHIPS_SRC)();
    return {
      text: document.getElementById('tags') as HTMLInputElement,
      hidden: document.querySelector('input[type="hidden"][name="tags"]') as HTMLInputElement,
      note: document.querySelector('[data-fold-note]') as HTMLElement,
      chips: () => Array.from(document.querySelectorAll('.tag-chip-input-chip')).map((c) => c.getAttribute('data-tag') ?? ''),
    };
  }
  const MEDIA = 'data-tag-entry data-hashtag-kind="tags"';

  function submit(): Event {
    const e = new Event('submit', { bubbles: true, cancelable: true });
    document.querySelector('form')!.dispatchEvent(e);
    return e;
  }
  function press(field: Field, key: string): KeyboardEvent {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    field.text.dispatchEvent(e);
    return e;
  }
  /** Types into the focused box and waits out the pause before it asks. */
  function ask(field: Field, value: string): AnsweredRequest {
    field.text.focus();
    field.text.value = value;
    field.text.dispatchEvent(new Event('input', { bubbles: true }));
    const before = AnsweredRequest.opened.length;
    vi.runAllTimers();
    expect(AnsweredRequest.opened).toHaveLength(before + 1);
    return AnsweredRequest.opened[before];
  }
  const listed = () => Array.from(document.querySelectorAll('.tag-chip-autocomplete-item'))
    .map((li) => li.getAttribute('data-normalized'));
  /** What the site's own suggestion chips send the field when clicked. */
  function clickSuggested(field: Field, tag: string): void {
    field.hidden.dispatchEvent(new CustomEvent('tag-chips:add', { detail: tag, cancelable: true }));
  }
  const CHINLONE = [{ normalized: '#chinlone', display: '#chinlone', usageCount: 3 }];

  // Defect caught: a member's own #WorldsJapan is saved and shown as
  // #worldsjapan, or opening an item's edit form strips the capitals it had.
  it('keeps the capitals of a member\'s own hashtag in every field that saves hashtags', () => {
    for (const attrs of [MEDIA, 'data-hashtag-kind="query"']) {
      const field = mountAs(attrs, '#BeachDay');
      type(field, '#WorldsJapan');
      expect(field.chips(), attrs).toEqual(['BeachDay', 'WorldsJapan']);
      expect(field.hidden.value, attrs).toBe('#BeachDay #WorldsJapan');
      // The same hashtag in other capitals is the same hashtag.
      type(field, 'worldsjapan');
      expect(field.chips(), attrs).toEqual(['BeachDay', 'WorldsJapan']);
    }
  });

  // Defect caught: an event's or club's hashtag is saved with capitals, or a
  // search field starts showing hashtags in capitals it does not match by.
  it('lowers the hashtags the site defines, and every hashtag in a search field', () => {
    const field = mountAs(MEDIA);
    type(field, '#Event_2026_Worlds #Club_Wellington #Player_Ann');
    expect(field.chips()).toEqual(['event_2026_worlds', 'club_wellington', 'player_ann']);
    const search = mountAs('data-hashtag-kind="filter"');
    type(search, '#WorldsJapan');
    expect(search.chips()).toEqual(['worldsjapan']);
  });

  // Defect caught: the photo is shared without the hashtag, and nothing says so.
  it('stops the form over a hashtag it refuses, says why beside the box, and lets it go once cleared', () => {
    for (const refused of ['#tokyo東京', '#by_x', '!!!', `#${'a'.repeat(TOKEN_RULES.tagMaxLength)}`]) {
      const field = mountAs(MEDIA);
      field.text.value = refused;
      expect(submit().defaultPrevented, refused).toBe(true);
      expect(field.text.value, refused).toBe(refused);
      expect(document.activeElement, refused).toBe(field.text);
      expect(field.note.textContent, refused).not.toBe('');

      field.text.value = '#golf';
      expect(submit().defaultPrevented, refused).toBe(false);
      expect(field.hidden.value, refused).toBe('#golf');
    }
  });

  // Defect caught: a good hashtag typed after the refused one wipes the reason,
  // so the member sees a form that will not send and no explanation.
  it('keeps the reason for a refused hashtag when a good one follows it', () => {
    const field = mountAs(MEDIA);
    field.text.value = '#tokyo東京 #golf';
    expect(submit().defaultPrevented).toBe(true);
    expect(field.chips()).toEqual(['golf']);
    expect(field.text.value).toBe('#tokyo東京');
    expect(field.note.textContent).toBe(tagRuleRefusal('#tokyo東京'));
  });

  // Defect caught: the refused box sits in a closed section, so the form does
  // nothing when sent and the member cannot see why.
  it('opens the closed section a refused hashtag is in', () => {
    const field = mountAs('data-hashtag-kind="query"', '', (f) => `<details><summary>Advanced</summary>${f}</details>`);
    field.text.value = '#tokyo東京';
    submit();
    expect((document.querySelector('details') as HTMLDetailsElement).open).toBe(true);
  });

  // Defect caught: Enter adds the half-typed text, not the suggestion the member
  // moved to, so the photo misses the gallery they meant.
  it('takes the suggestion lit with the arrow keys, on Enter and on Tab', () => {
    for (const key of ['Enter', 'Tab']) {
      const field = mountAs(MEDIA);
      ask(field, 'chin').answer(CHINLONE);
      expect(listed(), key).toEqual(['#chinlone']);
      press(field, 'ArrowDown');
      expect(press(field, key).defaultPrevented, key).toBe(true);
      expect(field.chips(), key).toEqual(['chinlone']);
      expect(field.text.value, key).toBe('');
    }
  });

  // Defect caught: a suggestion lit for the earlier text is taken in place of
  // what the member went on to type.
  it('takes the typed text when typing went on after a suggestion was lit', () => {
    const field = mountAs(MEDIA);
    ask(field, 'chin').answer(CHINLONE);
    press(field, 'ArrowDown');
    field.text.value = 'chin_up';
    field.text.dispatchEvent(new Event('input', { bubbles: true }));
    press(field, 'Enter');
    expect(field.chips()).toEqual(['chin_up']);
  });

  // Defect caught: clicking a suggested hashtag, or Use It, wipes a hashtag the
  // member had typed but not finished.
  it('adds a clicked suggestion beside a hashtag still being typed', () => {
    const field = mountAs(MEDIA, '#golf');
    field.text.value = '#beaver open';
    clickSuggested(field, '#tutorial');
    clickSuggested(field, '#golf');
    expect(field.chips()).toEqual(['golf', 'tutorial']);
    expect(field.text.value).toBe('#beaver open');

    field.text.value = 'worlds';
    press(field, 'Enter');
    const offer = AnsweredRequest.opened.filter((r) => r.url.endsWith('didYouMean=worlds'));
    expect(offer).toHaveLength(1);
    offer[0].answer([{ normalized: '#event_2026_worlds', display: '#event_2026_worlds', name: 'Worlds 2026' }]);
    field.text.value = '#beaver open';
    (document.querySelector('[data-did-you-mean] button') as HTMLButtonElement).click();
    expect(field.chips()).toEqual(['golf', 'tutorial', 'event_2026_worlds']);
    expect(field.text.value).toBe('#beaver open');
    submit();
    expect(field.hidden.value).toBe('#golf #tutorial #event_2026_worlds #beaver_open');
  });

  // Defect caught: a list of suggestions opens over the form for text already
  // made a hashtag, or after the member has moved to another field.
  it('opens no list for text already committed, or in a field since left', () => {
    const field = mountAs(MEDIA);
    const list = document.querySelector('.tag-chip-autocomplete') as HTMLElement;

    const committed = ask(field, 'chin');
    press(field, 'Enter');
    committed.answer(CHINLONE);
    expect(list.style.display).toBe('none');

    const left = ask(field, 'chi');
    field.text.blur();
    left.answer(CHINLONE);
    expect(list.style.display).toBe('none');

    // Leaving the field before the pause is over asks nothing.
    field.text.focus();
    field.text.value = 'ch';
    field.text.dispatchEvent(new Event('input', { bubbles: true }));
    const asked = AnsweredRequest.opened.length;
    field.text.blur();
    vi.runAllTimers();
    expect(AnsweredRequest.opened).toHaveLength(asked);

    // The list still opens for the text being typed.
    const live = mountAs(MEDIA);
    ask(live, 'chin').answer(CHINLONE);
    expect(listed()).toEqual(['#chinlone']);

    // It closes for a hashtag the field already has, as for a new one.
    const again = mountAs(MEDIA, '#chin');
    ask(again, 'chin').answer(CHINLONE);
    expect(listed()).toEqual(['#chinlone']);
    press(again, 'Enter');
    expect(listed()).toEqual([]);
  });

  // Defect caught: an organizer clicks the hashtag of their own draft event, as
  // the form offers it, and is told no event has it.
  it('checks a typed event hashtag, never one the site itself offered', () => {
    const field = mountAs(MEDIA);
    clickSuggested(field, '#event_2027_lakeside_jam');
    expect(field.chips()).toEqual(['event_2027_lakeside_jam']);
    expect(AnsweredRequest.opened).toHaveLength(0);
    type(field, '#event_2027_lakeside_jma');
    expect(AnsweredRequest.opened.map((r) => r.url)).toEqual(['/tags/suggest?standard=event_2027_lakeside_jma']);
  });
});
