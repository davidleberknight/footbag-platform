/**
 * The audit metadata keys whose value is a member's id. A member's history
 * holds every entry naming them under one of these, at any depth, because an
 * entry about something of theirs (a payment, a picture, an organizer seat)
 * names the member in its metadata and not as its entity.
 *
 * A service that names a member under a new key adds it here.
 */
export const AUDIT_MEMBER_KEYS = [
  'member_id',
  'memberId',
  'organizer_member_id',
  'uploaderMemberId',
  'ownerMemberId',
  'authorMemberId',
  'recipientMemberId',
  'partner_member_id',
  'not_held_by_member_id',
] as const;
