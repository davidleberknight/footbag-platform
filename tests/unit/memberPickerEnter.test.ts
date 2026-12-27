/**
 * Enter in a member picker's search box, at src/public/js/member-picker-enter.js.
 *
 * The box sits inside a larger form, whose first button may be another control.
 * Enter there runs the picker's own search and does not send the form.
 */
// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SCRIPT_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/member-picker-enter.js'), 'utf8');

let pressed: string[];

/** Whether the browser was left to act on the key itself. */
function press(id: string, key: string): boolean {
  return document.getElementById(id)!
    .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

beforeEach(() => {
  pressed = [];
  document.body.innerHTML = `
    <form>
      <button type="button" id="other-change">Change</button>
      <div class="search-box-form">
        <input id="box" data-member-picker-q />
        <button type="button" id="search" data-member-picker-search>Search</button>
      </div>
      <input id="plain" />
    </form>`;
  for (const button of Array.from(document.querySelectorAll('button'))) {
    button.addEventListener('click', () => pressed.push(button.id));
  }
  // eslint-disable-next-line no-new-func
  new Function(SCRIPT_SRC)();
});

describe('Enter in a member picker search box', () => {
  // Defect caught: an organizer types a partner's name, presses Enter, and the
  // form acts on its first button, or is sent, instead of searching.
  it('presses the picker\'s own Search and leaves the browser nothing to send', () => {
    expect(press('box', 'Enter')).toBe(false);
    expect(pressed).toEqual(['search']);
  });

  // Defect caught: typing a name searches at every letter or loses the letters,
  // or Enter in another box of the form stops doing what the browser does.
  it('leaves every other key, and every other box, to the browser', () => {
    expect(press('box', 'a')).toBe(true);
    expect(press('box', 'Tab')).toBe(true);
    expect(press('plain', 'Enter')).toBe(true);
    expect(pressed).toEqual([]);
  });
});
