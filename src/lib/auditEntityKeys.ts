/**
 * The audit metadata keys whose value names an entity, by the entity type the
 * audit log files that entity under. An entity's history holds every entry
 * naming it under one of its type's keys, at any depth, inside a list, and as
 * the key's value before or after an edit, because an entry about something related to it (a charge on a recurring gift,
 * a club's new cover picture) names it in its metadata and not as its entity.
 *
 * A service that names an entity under a new key adds it here.
 */
import { AUDIT_MEMBER_KEYS } from './auditMemberKeys';

export const AUDIT_ENTITY_KEYS: Readonly<Record<string, readonly string[]>> = {
  member: AUDIT_MEMBER_KEYS,
  club: [
    'club_id', 'resolved_club_id', 'old_primary_club_id', 'new_primary_club_id', 'promoted_primary_club_id',
    'host_club_id',
  ],
  club_leader: ['club_leader_id'],
  club_bootstrap_leader: ['bootstrap_leader_id', 'moved_old_leader_ids', 'closed_old_leader_ids'],
  legacy_club_candidate: [
    'legacy_club_candidate_id', 'candidate_id', 'adopted_candidate_id', 'moved_old_record_ids',
    'host_legacy_club_candidate_id',
  ],
  member_club_affiliation: ['affiliation_id', 'club_affiliation_id', 'new_affiliation_id'],
  event: ['event_id', 'moved_event_ids'],
  event_discipline: ['discipline_id', 'division_id'],
  registration: ['registration_id', 'partner_cleared_registration_ids'],
  payment: ['payment_id', 'paymentId'],
  recurring_donation_subscription: ['recurring_subscription_id', 'subscriptionRecordId', 'abandoned_record_id'],
  stripe_charge: ['stripe_charge_id'],
  stripe_dispute: ['stripe_dispute_id'],
  stripe_payment_intent: ['stripe_payment_intent_id', 'payment_intent_id'],
  stripe_payout: ['stripe_payout_id'],
  stripe_refund: ['stripe_refund_id'],
  media_item: [
    'media_id', 'previous_media_id', 'mediaId', 'mediaIds', 'moved_media_ids', 'media_ids_already_held',
    'carried_cover_media_id',
  ],
  gallery: ['galleryId', 'criteriaGalleryIds', 'excludeGalleryIds', 'gallery_ids', 'galleries_no_longer_excluding'],
  news_item: ['newsItemId'],
  mailing_list: ['list_slug'],
  email_template: ['templateKey'],
  outbox_email: ['outbox_email_id'],
  work_queue_item: ['work_queue_item_id', 'queue_item_id'],
  historical_person: [
    'historical_person_id', 'cleared_historical_person_id', 'disputed_historical_person_ids',
    'person_id', 'record_id', 'transitive_hp_id',
  ],
  legacy_member: [
    'legacy_member_id', 'cleared_legacy_member_id', 'disputed_legacy_member_ids',
    'account_id', 'transitive_legacy_id',
  ],
  freestyle_trick: ['trickSlug'],
  freestyle_trick_alias: ['aliasSlug', 'aliasSlugs'],
  freestyle_trick_source: ['sourceId', 'previousSourceId'],
  freestyle_modifier: ['modifierSlug', 'modifierSlugs'],
  freestyle_ev_adjudication: ['candidateId'],
};

const ALL_ENTITY_KEYS: readonly string[] = [...new Set(Object.values(AUDIT_ENTITY_KEYS).flat())];

/**
 * The keys that can name an entity of this type, or of any type when none is
 * given. A type with no list of its own is looked for under its own name.
 */
export function auditEntityKeys(entityType: string | null): readonly string[] {
  if (entityType === null) return ALL_ENTITY_KEYS;
  return Object.hasOwn(AUDIT_ENTITY_KEYS, entityType) ? AUDIT_ENTITY_KEYS[entityType] : [`${entityType}_id`];
}
