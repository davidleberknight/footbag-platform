/**
 * The clubs world map at src/public/js/clubs-map.js: what a country says when
 * pointed at, and which countries are lit.
 *
 * A member number covers only members who joined a club here, so a country with
 * none names its clubs alone. Every country with a club is lit alike.
 */
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SCRIPT_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/clubs-map.js'), 'utf8');

const COUNTRIES = [
  { code: 'ca', slug: 'canada', name: 'Canada', total: 5, memberCount: 3 },
  { code: 'fi', slug: 'finland', name: 'Finland', total: 1, memberCount: 1 },
  { code: 'de', slug: 'germany', name: 'Germany', total: 5, memberCount: 0 },
];

beforeEach(async () => {
  document.body.innerHTML = `
    <script type="application/json" id="clubs-map-data">${JSON.stringify(COUNTRIES)}</script>
    <div id="clubs-map-section"><div id="clubs-map"></div></div>`;
  vi.stubGlobal('fetch', async () => ({
    text: async () => '<svg><path id="ca"></path><path id="fi"></path><path id="de"></path><path id="fr"></path></svg>',
  }));
  // eslint-disable-next-line no-new-func
  new Function(SCRIPT_SRC)();
  await vi.waitFor(() => expect(document.querySelectorAll('path.has-clubs')).toHaveLength(3));
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

function tooltipFor(code: string): string {
  document.getElementById(code)!.dispatchEvent(new MouseEvent('mouseenter'));
  return document.querySelector('.clubs-map-tooltip')!.textContent!;
}

describe('the clubs world map', () => {
  // Defect caught: a country where nobody has joined a club claims "0 members",
  // or a member number does not say it counts registered members.
  it('names registered members where there are any, and only the clubs where there are none', () => {
    expect(tooltipFor('ca')).toBe('Canada: 5 clubs · 3 registered members');
    expect(tooltipFor('fi')).toBe('Finland: 1 club · 1 registered member');
    expect(tooltipFor('de')).toBe('Germany: 5 clubs');
  });

  // Defect caught: a country whose clubs have no registered members looks
  // different from the rest, or a country with no clubs looks as if it had some.
  it('lights every country with a club alike and no other', () => {
    for (const code of ['ca', 'fi', 'de']) {
      expect(document.getElementById(code)!.getAttribute('class'), code).toBe('has-clubs');
    }
    expect(document.getElementById('fr')!.getAttribute('class')).toBeNull();
  });
});
