/**
 * A member's history, and their downloaded copy of it, find an audit entry
 * about something of theirs by the metadata keys that name a member. Every key
 * a service writes that ends in a member id is on that list, or is excluded
 * here with the reason it names nobody.
 *
 * Defect caught: a new entry naming a member under a new key, missing from the
 * member's history with nothing to show that it is.
 */
import { describe, it, expect } from 'vitest';
import { AUDIT_MEMBER_KEYS } from '../../src/lib/auditMemberKeys';
import { metadataKeys, writtenMetadataKeys } from '../fixtures/auditMetadataKeys';

const NAMES_NO_MEMBER: Record<string, string> = {
  actorMemberId: 'the row’s own actor column, which the history reads for itself',
  legacy_member_id: 'the old site’s account number, not a member here',
  cleared_legacy_member_id: 'the old site’s account number, not a member here',
  disputed_legacy_member_ids: 'the old site’s account numbers, not members here',
};

const MEMBER_KEY = /member_?ids?$/i;

describe('audit metadata keys that name a member', () => {
  it('are all found by the member history, or excluded with a reason', () => {
    const written = writtenMetadataKeys().filter(({ key }) => MEMBER_KEY.test(key));
    // The scan reads what it claims to: the keys in everyday use are among them.
    expect(written.map((w) => w.key)).toEqual(expect.arrayContaining(['member_id', 'memberId', 'organizer_member_id']));

    const known = new Set<string>([...AUDIT_MEMBER_KEYS, ...Object.keys(NAMES_NO_MEMBER)]);
    expect(written.filter(({ key }) => !known.has(key)).map((w) => `${w.key} (${w.at})`)).toEqual([]);
  });

  it('reads a key in a nested, conditional or separately built value', () => {
    const keys = metadataKeys('probe.ts', `
      const built = { first_member_id: a };
      append({ metadata: built });
      append({ metadata: { rows: [{ second_member_id: b }], ...(c ? { thirdMemberId } : {}) } });
      audit('x.y', 'z', { fourth_member_id: d });
      const other = { fifth_member_id: e };`).map((k) => k.key);
    expect(keys.filter((k) => MEMBER_KEY.test(k)).sort())
      .toEqual(['first_member_id', 'fourth_member_id', 'second_member_id', 'thirdMemberId']);
  });
});
