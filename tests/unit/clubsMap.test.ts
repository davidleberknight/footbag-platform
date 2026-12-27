/**
 * The clubs world map at src/public/js/clubs-map.js: what a country says when
 * pointed at, and how it is shaded.
 *
 * A member number covers only members who joined a club here, so a country with
 * none names its clubs alone and keeps the palest shade.
 */
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SCRIPT_SRC = fs.readFileSync(path.resolve(__dirname, '../../src/public/js/clubs-map.js'), 'utf8');

const COUNTRIES = [
  { code: 'ca', slug: 'canada', name: 'Canada', total: 5, memberCount: 3, memberBin: 2 },
  { code: 'fi', slug: 'finland', name: 'Finland', total: 1, memberCount: 1, memberBin: 1 },
  { code: 'de', slug: 'germany', name: 'Germany', total: 5, memberCount: 0, memberBin: 0 },
];

beforeEach(async () => {
  document.body.innerHTML = `
    <script type="application/json" id="clubs-map-data">${JSON.stringify(COUNTRIES)}</script>
    <div id="clubs-map"></div>`;
  vi.stubGlobal('fetch', async () => ({
    text: async () => '<svg><path id="ca"></path><path id="fi"></path><path id="de"></path></svg>',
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
    expect(tooltipFor('ca')).toMatch(/ 5 clubs · 3 registered members$/);
    expect(tooltipFor('fi')).toMatch(/ 1 club · 1 registered member$/);
    expect(tooltipFor('de')).toMatch(/ 5 clubs$/);
  });

  // Defect caught: a country with no registered members is drawn as if it had some.
  it('shades a country by its member number and leaves one with none at the palest', () => {
    expect(document.getElementById('ca')!.getAttribute('class')).toContain('clubs-map-tier-2');
    expect(document.getElementById('de')!.getAttribute('class')).toBe('has-clubs');
  });
});
