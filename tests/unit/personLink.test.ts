import { describe, it, expect } from 'vitest';
import { historyHref, personHref } from '../../src/services/personLink';

const MEMBER = { isMember: true };
const VISITOR = { isMember: false };

describe('personHref', () => {
  // Defect caught: a visitor is sent to a profile they cannot open, or a member
  // is kept from one they can.
  it('leads to an ordinary member\'s profile for a member, and to the history page for a visitor', () => {
    const alice = { memberSlug: 'alice_smith', memberIsHonoree: 0, personId: 'person-123', personHasPublicPage: 1 };
    expect(personHref(MEMBER, alice)).toBe('/members/alice_smith');
    expect(personHref(VISITOR, alice)).toBe('/history/person-123');
  });

  it('leads everyone to an honoree\'s profile', () => {
    const hana = { memberSlug: 'hana', memberIsHonoree: 1, personId: 'person-hana', personHasPublicPage: 1 };
    expect(personHref(MEMBER, hana)).toBe('/members/hana');
    expect(personHref(VISITOR, hana)).toBe('/members/hana');
  });

  it('leads a visitor nowhere for an ordinary member with no historical record', () => {
    const bob = { memberSlug: 'bob', memberIsHonoree: null, personId: null, personHasPublicPage: null };
    expect(personHref(MEMBER, bob)).toBe('/members/bob');
    expect(personHref(VISITOR, bob)).toBeNull();
  });

  it('leads everyone to the history page when no member holds the record, a blank slug included', () => {
    for (const memberSlug of [null, '']) {
      const person = { memberSlug, memberIsHonoree: null, personId: 'person-123', personHasPublicPage: 1 };
      expect(personHref(MEMBER, person)).toBe('/history/person-123');
      expect(personHref(VISITOR, person)).toBe('/history/person-123');
    }
  });

  // Defect caught: a visitor follows a name to a page that asks them to log in,
  // or a member loses the way to a page they can open.
  it('leads only a member to the page of a record that is not public', () => {
    for (const personHasPublicPage of [0, false, null]) {
      const stub = { memberSlug: null, memberIsHonoree: null, personId: 'person-stub', personHasPublicPage };
      expect(personHref(MEMBER, stub)).toBe('/history/person-stub');
      expect(personHref(VISITOR, stub)).toBeNull();
    }
  });
});

describe('historyHref', () => {
  it('leads to a record\'s page, and nowhere without a record', () => {
    expect(historyHref('person-123')).toBe('/history/person-123');
    expect(historyHref(null)).toBeNull();
  });
});
