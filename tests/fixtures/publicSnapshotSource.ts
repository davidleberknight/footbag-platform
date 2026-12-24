/**
 * A copy of production in miniature, for every suite that builds or installs
 * the public snapshot: public content of each kind, and beside each piece the
 * private neighbour that must stay behind.
 *
 * Every private value carries PRIVATE_MARK, so a suite can search a whole file
 * for it rather than list the columns it thought of.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { createTestDb } from './testDb';
import {
  attachMediaTag, insertAccountToken, insertAuditEntry, insertClub, insertClubLeader, insertConsecutiveKicksRecord,
  insertDiscipline, insertEvent, insertFreeformTag, insertFreestyleFamily, insertFreestyleGlossaryTerm,
  insertFreestyleRecord, insertFreestyleTrick, insertGalleryCriterionTag, insertGalleryExcludeTag,
  insertGalleryExternalLink, insertHistoricalPerson, insertLegacyMember, insertMediaItem, insertMember,
  insertMemberGallery, insertNewsItem, insertOutboxEmail, insertPayment, insertResultEntry, insertResultParticipant,
  insertSystemConfig, insertTag,
} from './factories';

export const PRIVATE_MARK = 'zzprivate';

/** The id shape registration gives a member. */
export const MEMBER_ID = 'member_0123456789abcdef01234567';
export const SYSTEM_ID = 'member_fedcba9876543210fedcba98';

export function createSnapshotSource(file: string, o: { copyMarker?: boolean } = {}): BetterSqlite3.Database {
  const db = createTestDb(file);
  insertMember(db, { id: SYSTEM_ID, slug: 'footbag_hacky', display_name: 'Footbag Hacky', is_system: 1 });
  insertMember(db, {
    id: MEMBER_ID, slug: `${PRIVATE_MARK}_ann`, login_email: `${PRIVATE_MARK}@example.com`,
    real_name: `${PRIVATE_MARK} Ann`, display_name: `${PRIVATE_MARK} Ann`, phone: `${PRIVATE_MARK}-555`,
    is_admin: 1, historical_person_id: insertHistoricalPerson(db, {
      person_id: 'person-claimed', person_name: 'Claimed Player', country: `${PRIVATE_MARK}land`, hof_member: 1,
    }),
  });
  insertAccountToken(db, MEMBER_ID, { token_type: 'password_reset' });
  insertPayment(db, { member_id: MEMBER_ID, status: 'succeeded', stripe_payment_intent_id: 'removed_in_copy' });
  insertOutboxEmail(db, { recipient_member_id: MEMBER_ID, recipient_email: `${PRIVATE_MARK}@example.com`, body_text: PRIVATE_MARK });
  insertAuditEntry(db, { action_type: 'member.profile_updated', entity_type: 'member', entity_id: MEMBER_ID });
  insertLegacyMember(db, { legacy_member_id: `${PRIVATE_MARK}-old`, real_name: `${PRIVATE_MARK} Old` });

  const clubTag = insertTag(db, { tag_normalized: '#club_open_kickers', standard_type: 'club' });
  const club = insertClub(db, { id: 'club-open', hashtag_tag_id: clubTag, name: 'Open Kickers', city: 'Portland', description: 'Kicking in the park since 1999.', external_url: 'https://club.example' });
  insertClubLeader(db, { club_id: club, member_id: MEMBER_ID });
  insertClub(db, { id: 'club-archived', name: `${PRIVATE_MARK} Archived Club`, status: 'archived' });
  insertClub(db, {
    // The site shows a description naming people or contacts to members only.
    id: 'club-flagged', name: 'Flagged Link Club', description: `Members: ${PRIVATE_MARK} Ann`, external_url: `https://${PRIVATE_MARK}.example`,
    external_url_quarantine_reason: `${PRIVATE_MARK} flagged`,
  });

  const eventTag = insertTag(db, { tag_normalized: '#event_2025_snapshot_jam' });
  const event = insertEvent(db, {
    id: 'event-public', hashtag_tag_id: eventTag, title: 'Snapshot Jam', start_date: '2025-06-01', end_date: '2025-06-02',
    status: 'completed', host_club_id: club, sanction_status: 'approved',
    sanction_decided_at: '2025-01-01T00:00:00.000Z', sanction_decided_by_member_id: MEMBER_ID,
    sanction_decision_reason: `${PRIVATE_MARK} reason`, sanction_requested_by_member_id: MEMBER_ID,
  });
  insertEvent(db, { id: 'event-draft', title: `${PRIVATE_MARK} Draft`, status: 'draft' });
  insertEvent(db, { id: 'event-refused', title: 'Unsanctioned Jam', sanction_status: 'rejected', host_club_id: 'club-archived' });
  const discipline = insertDiscipline(db, event, { name: 'Open Singles Freestyle' });
  insertDiscipline(db, event, { id: 'disc-team', name: 'Team Relay', team_type: 'team', created_by: 'seed_loader' });
  const entry = insertResultEntry(db, event, null, discipline, { placement: 1 });
  const winner = insertHistoricalPerson(db, { person_id: 'person-winner', person_name: 'Winning Player', source_scope: 'CANONICAL' });
  insertResultParticipant(db, entry, 'Winning Player', { historical_person_id: winner, member_id: MEMBER_ID });
  insertHistoricalPerson(db, { person_id: 'person-nothing', person_name: `${PRIVATE_MARK} Nameonly`, source_scope: 'CANONICAL' });

  insertNewsItem(db, { id: 'news-official', title: 'Official News', news_type: 'announcement', author_member_id: MEMBER_ID, created_by: MEMBER_ID });
  insertNewsItem(db, { id: 'news-blog', title: `${PRIVATE_MARK} Blog`, news_type: 'blog_post', author_member_id: MEMBER_ID });
  insertNewsItem(db, { id: 'news-community', title: `${PRIVATE_MARK} Community`, news_type: 'community_post', author_member_id: MEMBER_ID });
  insertNewsItem(db, { id: 'news-later', title: `${PRIVATE_MARK} Later`, published_at: '2999-01-01T00:00:00.000Z' });
  insertNewsItem(db, { id: 'news-draft', title: `${PRIVATE_MARK} Draft event`, news_type: 'event_published', entity_type: 'event', entity_id: 'event-draft' });

  const demoTag = insertFreeformTag(db, { id: 'tag-demo', tag_normalized: '#snapshot_demo' });
  const skipTag = insertFreeformTag(db, { id: 'tag-skip', tag_normalized: '#snapshot_skip' });
  const memberTag = insertFreeformTag(db, { id: 'tag-member', tag_normalized: `#${PRIVATE_MARK}` });
  const curated = insertMediaItem(db, { id: 'media-curated', uploader_member_id: SYSTEM_ID, caption: 'Curated photo' });
  const uploaded = insertMediaItem(db, { id: 'media-member', uploader_member_id: MEMBER_ID, caption: PRIVATE_MARK });
  insertMediaItem(db, { id: 'media-removed', uploader_member_id: SYSTEM_ID, caption: PRIVATE_MARK, moderation_status: 'removed_by_admin' });
  attachMediaTag(db, curated, demoTag);
  attachMediaTag(db, uploaded, demoTag);
  attachMediaTag(db, uploaded, memberTag);
  const gallery = insertMemberGallery(db, { id: 'gallery-curated', owner_member_id: SYSTEM_ID, name: 'Curated Gallery' });
  insertGalleryCriterionTag(db, gallery, demoTag);
  insertGalleryExcludeTag(db, gallery, skipTag);
  insertGalleryExternalLink(db, { id: 'link-good', gallery_id: gallery });
  insertGalleryExternalLink(db, { id: 'link-flagged', gallery_id: gallery, url: `https://${PRIVATE_MARK}.example`, quarantine_reason: PRIVATE_MARK });
  insertMemberGallery(db, { id: 'gallery-member', owner_member_id: MEMBER_ID, name: PRIVATE_MARK });

  insertFreestyleFamily(db, { slug: 'whirl', display_name: 'Whirl' });
  insertFreestyleTrick(db, { slug: 'whirl', canonical_name: 'whirl', adds: '3', trick_family: 'whirl' });
  // The site has pages for the well-known tricks without any row, so a case about
  // the table asks for one only the table knows.
  insertFreestyleTrick(db, { slug: 'snapshot_whirl', canonical_name: 'snapshot whirl', adds: '4', trick_family: 'whirl' });
  insertFreestyleTrick(db, { slug: 'withdrawn', canonical_name: `${PRIVATE_MARK} withdrawn`, is_active: 0, review_status: 'curated' });
  insertFreestyleGlossaryTerm(db, { slug: 'dex', term: 'Dex', definition: 'A leg circling the bag.' });
  insertFreestyleRecord(db, { id: 'record-standing', display_name: 'Winning Player', person_id: winner, trick_name: 'Whirl', confidence: 'verified' });
  insertFreestyleRecord(db, { id: 'record-held', display_name: `${PRIVATE_MARK} Player`, trick_name: 'Whirl', confidence: 'provisional' });
  insertConsecutiveKicksRecord(db, { player_1: 'Kicking Player' });

  insertSystemConfig(db, { config_key: 'payments_paused', value_json: '1' });
  if (o.copyMarker !== false) {
    insertSystemConfig(db, { config_key: 'production_copy', value_json: '{"copied_at":"2026-01-01T00:00:00.000Z"}' });
  }
  return db;
}
