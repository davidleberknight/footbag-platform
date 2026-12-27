/**
 * Carrying a corrected name to everywhere the old one was written, so one
 * person has one name.
 *
 * An administrator corrects a name in one of two places: a competition record
 * nobody holds, or the member who holds it. Both reach the same copies:
 *   - the results crediting the person, where the shown name is exactly the old
 *     one. A result that spells the name some other way keeps its spelling: it
 *     is what was published.
 *   - the consecutive-kicks records, which name their holders in text only. They
 *     follow only while nobody else's record carries the same name, because the
 *     text alone cannot say which of two people it means.
 *   - the player hashtag (`#player_` and the name as a tag slug) and each media
 *     item's copy of its display form. A tag another record's name also spells
 *     stays, because it still credits that record, and so does a tag a member's
 *     profile address spells, the holder's own included: a member's player
 *     hashtag is their address, which a name correction leaves alone. It moves
 *     when an administrator corrects that address (`resolveMemberTagMove`). A
 *     move onto a tag already in use is refused rather than merging two tags.
 *   - the name variants claim matching reads, which tie the old name to the new
 *     one, so a person known by the published name still finds the record.
 *
 * Freestyle records read the name live and need nothing.
 *
 * Resolve before writing: `resolvePersonRename` writes nothing and is what a
 * preview shows; `applyPersonRenameInTx` runs inside the correction's own
 * transaction, whose audit row records the returned counts.
 *
 * Persistence: `event_result_entry_participants`, `consecutive_kicks_records`,
 * `tags`, `media_tags`, `name_variants`, and the held record's name in
 * `historical_persons`.
 */
import { historicalRecordCorrection, mediaTags, nameVariants, personRename } from '../db/db';
import { normalizeForMatch, wholeNameVariants } from './nameVariantsService';
import { PLAYER_TAG_PREFIX, playerTagForMemberSlug, playerTagForName as playerTag } from './slugify';
import { ValidationError } from './serviceErrors';

/** Whose name it is: the competition record, the member credited, or both. */
export interface RenamedPerson {
  personId: string | null;
  memberId: string | null;
}

/** A player hashtag that changes its spelling, keeping its id. */
export interface PlayerTagMove {
  tagId: string;
  oldTag: string;
  newTag: string;
}

export interface PersonRename {
  who: RenamedPerson;
  oldName: string;
  newName: string;
  results: number;
  kicksRecords: number;
  tagMove: PlayerTagMove | null;
}

function refuseTagInUse(newTag: string): never {
  throw new ValidationError(
    `The hashtag ${newTag} is already in use, so this correction would merge two hashtags. `
    + 'Resolve the hashtags first, then make this correction.',
  );
}

/**
 * Rename the tag in place, inside the caller's transaction. Every media item
 * and gallery references it by id, so all of them follow; each media item's copy
 * of the display form is refreshed. Returns how many media items carried it.
 */
export function applyPlayerTagMoveInTx(move: PlayerTagMove, actorId: string, now: string): number {
  mediaTags.updateTagDisplay.run(move.newTag, move.newTag, now, actorId, move.tagId);
  return mediaTags.updateMediaTagDisplayForTag.run(move.newTag, now, actorId, move.tagId).changes;
}

/** The move as a line for the page an administrator confirms: nothing for nothing. */
export function playerTagMoveLines(move: PlayerTagMove | null): Array<{ label: string; before: string; after: string }> {
  return move ? [{ label: 'Player hashtag', before: move.oldTag, after: move.newTag }] : [];
}

/**
 * The player-hashtag move a corrected profile address carries, or null when no
 * media or gallery uses the old one. The tag spelled by a member's address is
 * theirs, so it always follows them. An address whose tag already credits
 * somebody else is refused even with nothing to move, or the member would take
 * those credits; the tag of the competition record the member holds is their own.
 */
export function resolveMemberTagMove(
  who: { slug: string | null; personId: string | null }, newSlug: string,
): PlayerTagMove | null {
  const oldTag = playerTagForMemberSlug(who.slug ?? '');
  const newTag = playerTagForMemberSlug(newSlug);
  const old = mediaTags.findTagByNormalized.get(oldTag) as { id: string } | undefined;
  const taken = mediaTags.findTagByNormalized.get(newTag) as { id: string } | undefined;
  if (taken) {
    const record = who.personId === null
      ? undefined
      : historicalRecordCorrection.findRecord.get(who.personId) as { person_name: string } | undefined;
    const isOwn = record !== undefined && playerTag(record.person_name) === newTag;
    if (old || (!isOwn && count(personRename.countMediaWithTag.get(taken.id)) > 0)) refuseTagInUse(newTag);
  }
  return old ? { tagId: old.id, oldTag, newTag } : null;
}

/**
 * The player-hashtag move a name correction carries, or null when there is
 * nothing to move: the spelling is unchanged, no media carry the old tag, or
 * another record's name or any member's profile address spells the same tag and
 * it stays theirs.
 */
function resolveTagMove(personId: string, oldName: string, newName: string): PlayerTagMove | null {
  const oldTag = playerTag(oldName);
  const newTag = playerTag(newName);
  if (oldTag === newTag) return null;
  const existing = mediaTags.findTagByNormalized.get(oldTag) as { id: string } | undefined;
  if (!existing) return null;
  if (count(personRename.countMembersWithSlug.get(oldTag.slice(PLAYER_TAG_PREFIX.length))) > 0) return null;
  const people = nameVariants.listHistoricalPersonNames.all() as Array<{ person_id: string; person_name: string }>;
  if (people.some((p) => p.person_id !== personId && playerTag(p.person_name) === oldTag)) return null;
  if (mediaTags.findTagByNormalized.get(newTag)) refuseTagInUse(newTag);
  return { tagId: existing.id, oldTag, newTag };
}

const count = (row: unknown): number => (row as { n: number }).n;

/** Everything one old name carries to the new one. Writes nothing. */
export function resolvePersonRename(who: RenamedPerson, oldName: string, newName: string): PersonRename {
  // Only a record owns a kicks holder's name, a hashtag or a variant: a member
  // with no record is reached by the results that credit them and nothing else.
  const personId = who.personId;
  const ownsName = personId !== null
    && count(personRename.countOtherRecordsNamed.get(oldName, personId)) === 0;
  return {
    who, oldName, newName,
    results: count(personRename.countResultNames.get(oldName, who.personId, who.memberId)),
    kicksRecords: ownsName ? count(personRename.countHolderNames.get(oldName, oldName)) : 0,
    tagMove: personId === null ? null : resolveTagMove(personId, oldName, newName),
  };
}

/** Write what `resolvePersonRename` found, inside the caller's transaction. */
export function applyPersonRenameInTx(rename: PersonRename, actorId: string, now: string): void {
  const { who, oldName, newName, tagMove } = rename;
  personRename.updateResultNames.run(newName, now, actorId, oldName, who.personId, who.memberId);
  if (rename.kicksRecords > 0) {
    personRename.updateHolderNames.run(oldName, newName, oldName, newName, now, oldName, oldName);
  }
  if (tagMove) applyPlayerTagMoveInTx(tagMove, actorId, now);
  if (who.personId !== null) {
    const canonical = normalizeForMatch(newName);
    const variant = normalizeForMatch(oldName);
    if (canonical !== variant && !wholeNameVariants(canonical).includes(variant)) {
      nameVariants.insertAdminVariant.run(canonical, variant, now);
    }
  }
}

/**
 * A member's corrected display name, carried to the competition record they hold
 * and to the results crediting them. The record may hold a name of its own, so
 * the two old names are followed separately: the record's reaches everything a
 * record owns, the member's only the results crediting the member.
 */
export interface MemberRename {
  /** The held record, when its name is not already the corrected one. */
  record: PersonRename | null;
  account: PersonRename | null;
}

export function resolveMemberRename(
  who: { memberId: string; personId: string | null },
  oldDisplayName: string,
  newDisplayName: string,
): MemberRename {
  const held = who.personId === null
    ? undefined
    : historicalRecordCorrection.findRecord.get(who.personId) as { person_name: string } | undefined;
  const recordName = held?.person_name ?? null;
  return {
    record: recordName !== null && recordName !== newDisplayName
      ? resolvePersonRename(who, recordName, newDisplayName)
      : null,
    account: oldDisplayName !== newDisplayName && oldDisplayName !== recordName
      ? resolvePersonRename({ personId: null, memberId: who.memberId }, oldDisplayName, newDisplayName)
      : null,
  };
}

export function applyMemberRenameInTx(rename: MemberRename, actorId: string, now: string): void {
  if (rename.record) {
    historicalRecordCorrection.updateRecordName.run(rename.record.newName, rename.record.who.personId);
    applyPersonRenameInTx(rename.record, actorId, now);
  }
  if (rename.account) applyPersonRenameInTx(rename.account, actorId, now);
}

/** For the member's audit row: the record it reached, and what followed. */
export function memberRenameAudit(rename: MemberRename): Record<string, unknown> {
  const results = (rename.record?.results ?? 0) + (rename.account?.results ?? 0);
  return {
    ...(rename.record ? { historical_person_id: rename.record.who.personId, ...personRenameAudit(rename.record) } : {}),
    ...(results > 0 ? { results_renamed: results } : {}),
  };
}

export function memberRenameLines(rename: MemberRename): Array<{ label: string; before: string; after: string }> {
  return [
    ...(rename.record
      ? [
          { label: 'Competition record', before: rename.record.oldName, after: rename.record.newName },
          ...personRenameLines(rename.record),
        ]
      : []),
    ...(rename.account ? personRenameLines(rename.account) : []),
  ];
}

/** What the rename carried, for the correction's audit row: nothing for nothing. */
export function personRenameAudit(rename: PersonRename): Record<string, unknown> {
  return {
    ...(rename.results > 0 ? { results_renamed: rename.results } : {}),
    ...(rename.kicksRecords > 0 ? { kicks_records_renamed: rename.kicksRecords } : {}),
    ...(rename.tagMove ? { old_tag: rename.tagMove.oldTag, new_tag: rename.tagMove.newTag } : {}),
  };
}

/** The same, as lines for the page an administrator confirms. */
export function personRenameLines(rename: PersonRename): Array<{ label: string; before: string; after: string }> {
  const line = (label: string) => ({ label, before: rename.oldName, after: rename.newName });
  return [
    ...(rename.results > 0 ? [line(`Name on ${rename.results === 1 ? '1 result' : `${rename.results} results`}`)] : []),
    ...(rename.kicksRecords > 0
      ? [line(`Name on ${rename.kicksRecords === 1 ? '1 consecutive kicks record' : `${rename.kicksRecords} consecutive kicks records`}`)]
      : []),
    ...playerTagMoveLines(rename.tagMove),
  ];
}
