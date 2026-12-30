/**
 * An entity's audit history holds the entries that name it in their metadata,
 * found by the keys listed for its type. Every key a service writes that holds
 * an identifier is on that list, or is excluded here with the reason it names
 * no entity of its own.
 *
 * Defect caught: a new entry naming an entity under a new key, missing from
 * that entity's history with nothing to show that it is.
 */
import { describe, it, expect } from 'vitest';
import { AUDIT_ENTITY_KEYS } from '../../src/lib/auditEntityKeys';
import { writtenMetadataKeys } from '../fixtures/auditMetadataKeys';
import { scanSource } from '../fixtures/sourceTree';

const NOT_AUDITED = 'names a row or provider object no entry is ever filed under';
const NAMES_NO_ENTITY: Record<string, string> = {
  id: 'the entry’s own entity, repeated',
  slug: 'the entry’s own entity, repeated',
  entityId: 'read together with the entityType beside it, by the filter itself',
  actorId: 'the row’s own actor column',
  actorMemberId: 'the row’s own actor column',
  kept_id: 'the club or old record kept, which the key beside it names by type',
  legacy_club_key: 'the old site’s key for the record the candidate id beside it names',
  parentSlug: 'a form field of the family being edited, which the entry is filed under',
  relatedFamilySlugs: 'a form field of the family being edited, which the entry is filed under',
  roster_row_ids: NOT_AUDITED,
  moved_roster_row_ids: NOT_AUDITED,
  activity_answer_ids: NOT_AUDITED,
  note_ids: NOT_AUDITED,
  dismissed_report_ids: NOT_AUDITED,
  anchor_id: NOT_AUDITED,
  archiveId: NOT_AUDITED,
  archive_id: NOT_AUDITED,
  contact_id: NOT_AUDITED,
  conventionId: NOT_AUDITED,
  previousConventionId: NOT_AUDITED,
  notationConventionId: NOT_AUDITED,
  decision_id: NOT_AUDITED,
  exception_id: NOT_AUDITED,
  flagId: NOT_AUDITED,
  mediaJobId: NOT_AUDITED,
  member_message_id: NOT_AUDITED,
  original_claim_audit_id: NOT_AUDITED,
  original_claim_audit_ids: NOT_AUDITED,
  results_exception_id: NOT_AUDITED,
  session_id: NOT_AUDITED,
  stripe_checkout_session_id: NOT_AUDITED,
  stripe_event_id: NOT_AUDITED,
  stripe_invoice_id: NOT_AUDITED,
  stripe_subscription_id: NOT_AUDITED,
  tokenRowId: NOT_AUDITED,
  upload_id: NOT_AUDITED,
  vouch_id: NOT_AUDITED,
};

/** A key that holds an identifier, one or a list, in either naming style. */
const IDENTIFIER_KEY = /(?:^|_)(?:id|ids|slug|slugs|key)$|(?:Id|Ids|Slug|Slugs|Key)$/;

/** Entity types that entries name although none is ever filed under them. */
const NAMED_ONLY = ['registration', 'legacy_member'];

describe('audit metadata keys that name an entity', () => {
  it('are all found by that entity’s history, or excluded with a reason', () => {
    const written = writtenMetadataKeys().filter(({ key }) => IDENTIFIER_KEY.test(key));
    // The scan reads what it claims to: keys of every style are among them.
    expect(written.map((w) => w.key)).toEqual(expect.arrayContaining([
      'club_id', 'recurring_subscription_id', 'media_id', 'mediaId', 'trickSlug', 'disputed_historical_person_ids',
    ]));
    const known = new Set<string>([...Object.values(AUDIT_ENTITY_KEYS).flat(), ...Object.keys(NAMES_NO_ENTITY)]);
    expect(written.filter(({ key }) => !known.has(key)).map((w) => `${w.key} (${w.at})`)).toEqual([]);
  });

  // Defect caught: a key listed under a misspelled type, which satisfies the
  // check above while the real type's history still misses the entry.
  it('are listed under entity types the services file entries under', () => {
    const unknown = Object.keys(AUDIT_ENTITY_KEYS).filter((type) => !NAMED_ONLY.includes(type)
      && scanSource(`'${type}'`, { roots: ['src/services'], exts: ['.ts'] }).length === 0);
    expect(unknown).toEqual([]);
  });
});
