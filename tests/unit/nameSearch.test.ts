/**
 * The one comparison behind every search by name. What must hold: a person finds a name
 * whichever way they can type it (with or without accents, with the German or Nordic
 * two-letter spelling, pasted from elsewhere), a name in another script is matched as
 * typed, a name spelled as typed outranks one found only by converting letters, and a
 * query with nothing left to compare never matches everything.
 */
import { describe, it, expect } from 'vitest';
import { nameMatchRank } from '../../src/lib/nameSearch';

const AS_TYPED = 2;
const CONVERTED = 1;
const NONE = 0;

function expectRanks(cases: Array<[name: string, query: string, rank: number]>): void {
  for (const [name, query, rank] of cases) {
    expect(nameMatchRank(name, query), `"${query}" in "${name}"`).toBe(rank);
  }
}

describe('nameMatchRank', () => {
  // Defect caught: a person whose keyboard has no accents is told nobody matches.
  it('matches accents either way, in capitals or not, and ranks the spelling typed higher', () => {
    expectRanks([
      ['Zürich Footbag', 'zürich', AS_TYPED],
      ['Zürich Footbag', 'ZÜRICH', AS_TYPED],
      ['Zürich Footbag', 'zurich', CONVERTED],
      ['Zürich Footbag', 'ZURICH', CONVERTED],
      ['Zurich Open', 'Zurich', AS_TYPED],
      ['Zurich Open', 'Zürich', CONVERTED],
      ['ZÜRICH', 'züri', AS_TYPED],
    ]);
  });

  // Defect caught: a letter carrying two accents loses only one of them, so a Vietnamese
  // name stays unfindable.
  it('drops every accent a letter carries', () => {
    expectRanks([
      ['Nguyễn', 'nguyen', CONVERTED],
      ['Nguyen', 'Nguyễn', CONVERTED],
    ]);
  });

  // Defect caught: a person types the two letters a search accepts and is told nobody
  // matches, because the accent needs three.
  it('converts a query of two letters', () => {
    expectRanks([
      ['Łódź', 'lo', CONVERTED],
      ['Zoë', 'zo', AS_TYPED],
      ['Zoë', 'oe', CONVERTED],
    ]);
  });

  // Defect caught: a letter that does not come apart into a base letter and an accent is
  // treated as a different letter, so a Polish or Danish name stays unfindable.
  it('matches the letters that are spelled out', () => {
    expectRanks([
      ['Łódź', 'lodz', CONVERTED],
      ['Łódź', 'łódź', AS_TYPED],
      ['Lodz', 'Łódź', CONVERTED],
      ['Ørsted', 'orsted', CONVERTED],
      ['Simon Voß', 'voss', CONVERTED],
      ['Simon Voss', 'voß', CONVERTED],
      ['Ægir', 'aegir', CONVERTED],
      ['Aegir', 'ægir', CONVERTED],
      ['Kırkpınar', 'kirkpinar', CONVERTED],
    ]);
  });

  // Defect caught: a German or Nordic player spelled the way passports and results lists
  // spell them is not found, or two different surnames are run together.
  it('takes the German and Nordic two-letter spelling both ways, and never joins it to the plain one', () => {
    expectRanks([
      ['Carla Müller', 'mueller', CONVERTED],
      ['Matt Mueller', 'müller', CONVERTED],
      ['Jörg', 'joerg', CONVERTED],
      ['Søren', 'soeren', CONVERTED],
      ['Soeren', 'søren', CONVERTED],
      ['Århus', 'aarhus', CONVERTED],
      ['Häßler', 'haessler', CONVERTED],
      ['Muller', 'mueller', NONE],
      ['Mueller', 'muller', NONE],
    ]);
  });

  // Defect caught: text pasted from a Mac file name or a word processor finds nothing.
  it('matches a separate accent character and either style of apostrophe', () => {
    expectRanks([
      ['Zürich', 'Zu\u0308rich', AS_TYPED],
      ['Zu\u0308rich', 'zürich', AS_TYPED],
      ['Zu\u0308rich', 'zurich', CONVERTED],
      ["Dominic O'Brien", 'O\u2019Brien', CONVERTED],
      ['Dominic O\u2019Brien', "o'brien", CONVERTED],
      ["Dominic O'Brien", "O'Brien", AS_TYPED],
      ["Dominic O'Brien", 'obrien', CONVERTED],
    ]);
  });

  // Defect caught: a mark that makes a different letter in Cyrillic or Japanese is
  // stripped as if it were an accent, so one name finds another.
  it('matches other scripts as typed and never converts them', () => {
    expectRanks([
      ['Сергей', 'сергей', AS_TYPED],
      ['Сергей', 'СЕРГ', AS_TYPED],
      ['Сергей', 'сергеи', NONE],
      ['ながの', 'なが', AS_TYPED],
      ['ながの', 'なか', NONE],
      ['東京 Footbag', '東京', AS_TYPED],
      ['東京 Zürich', '東京 zurich', CONVERTED],
    ]);
  });

  // Defect caught: a query of symbols, or one that shrinks to a single letter, lists the
  // whole membership.
  it('never widens a query that converts to nothing or to one letter', () => {
    expectRanks([
      ['Anna Berg', '', NONE],
      ['Anna Berg', "''", NONE],
      ['Anna Berg', '\u2019\u2019', NONE],
      ['Anna Berg', '\u0301\u0301', NONE],
      ['Anna Berg', "a'", NONE],
      ['Anna Berg', 'á', NONE],
      ["Rock''n Roll", "''", AS_TYPED],
    ]);
  });

  // Defect caught: a person types a wildcard and is shown everybody.
  it('takes every character literally, and finds nothing in an empty name', () => {
    expectRanks([
      ['Anna Berg', '%%', NONE],
      ['Anna Berg', 'a__a', NONE],
      ['100% Net', '100%', AS_TYPED],
      ['', 'anna', NONE],
    ]);
    expect(nameMatchRank(null, 'anna')).toBe(NONE);
  });
});
