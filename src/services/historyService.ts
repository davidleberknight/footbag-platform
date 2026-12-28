/**
 * HistoryService -- public historical-person detail page (read-only).
 *
 * Serves:
 *   - GET /history/:personId: historical player detail. Public for every canonical,
 *     results-derived record, because these minimal pages are what make public results
 *     intelligible. A provisional record or an unresolved-name placeholder is member-only,
 *     whatever honor flag it carries. There is no bare /history route.
 *
 * Rendering contract:
 *   - getHistoricalPlayerPage() returns a discriminated HistoryDetailResult
 *     ({action:'redirect'} | {action:'requireAuth'} | {action:'render', vm:
 *     PageViewModel<HistoryDetailContent>}); the controller acts on the discriminant. A
 *     non-canonical record viewed by a non-member yields requireAuth (controller redirects to
 *     /login?returnTo=...); an unknown person throws NotFoundError (404).
 *   - A claimed record redirects to its member's profile whenever the viewer can open it: a
 *     member viewer always, everyone when that member is an honoree, whatever became of the
 *     honoree's account. The redirect is temporary, because a claim can be undone. A visitor
 *     stays on an ordinary member's record, which names no account.
 *   - The id of a duplicate record merged into another player redirects permanently to the kept
 *     player's page, which then applies its own rules.
 *   - The page publishes no derived statistic (career totals, partnership rankings): every
 *     result is already listed, and an aggregate over imported results needs a caveat the
 *     page would only repeat.
 *   - Result links are pre-shaped in the service via personHref() (resolves to
 *     /members/{slug} when the viewer can open that profile, /history/{personId} when they
 *     can open that, null when neither); templates render plain text when no link exists.
 *
 * Visibility:
 *   - A historical person is a public historical identity, not a current-member account. The page
 *     renders name, country, official honors, and official result/event links only; it carries no
 *     contact fields and must not imply current-member capabilities or contactability.
 *   - The page offers no claim control. Linking a record to an account is done in the onboarding
 *     wizard's claim task and nowhere else, so this service reads public data only and takes no
 *     viewer identity beyond whether the viewer is a member.
 */
import { PublicPlayerResultRow, FreestyleRecordRow, publicPlayers, freestyleRecords } from '../db/db';
import { NotFoundError } from './serviceErrors';
import { historyHref, personHref } from './personLink';
import { runSqliteRead } from './sqliteRetry';
import { PageViewModel } from '../types/page';
import { groupPlayerResults, resultsHaveDetail, withEventGalleries } from './playerShaping';
import type { PlayerEventGroup, PlayerHeroData } from '../types/playerProfile';
import { FreestyleRecordViewModel, shapeFreestyleRecord } from './freestyleRecordShaping';
import { buildActiveTrickAddsLookup, buildActiveTrickNameLookup, buildActiveTrickSlugResolver } from './freestyleResolvableSlugs';
import { mediaService, type EntityMediaBlock } from './mediaService';
import { PLAYER_TAG_PREFIX, playerTagForName } from './slugify';
import { personLocation } from './countryUtils';

interface HistoricalPlayer {
  personId: string;
  personName: string;
  country: string | null;
  eventCount: number;
  placementCount: number;
  bapMember: boolean;
  bapNickname: string | null;
  bapInductionYear: number | null;
  hofMember: boolean;
  hofInductionYear: number | null;
  eventGroups: PlayerEventGroup[];
}

export interface HistoryDetailContent {
  personId: string;
  displayName: string;
  hofMember: boolean;
  bapMember: boolean;
  heroData: PlayerHeroData;
  hasCompetitionResults: boolean;
  hasRecords: boolean;
  eventGroups: PlayerEventGroup[];
  resultsHaveDetail: boolean;
  freestyleRecords: FreestyleRecordViewModel[];
  // The newest media crediting this person as a player, and the button to all
  // of it; null when none does, which hides the block.
  media: EntityMediaBlock | null;
  mediaHeading: string;
}

export type HistoryDetailResult =
  // Permanent only for a record merged into another player.
  | { action: 'redirect'; href: string; permanent: boolean }
  | { action: 'requireAuth' }
  | { action: 'render'; vm: PageViewModel<HistoryDetailContent> };

export const historyService = {
  getHistoricalPlayerPage(
    personId: string,
    isMember: boolean,
  ): HistoryDetailResult {
    const viewer = { isMember };
    const row = runSqliteRead('getHistoricalPlayerById', () =>
      publicPlayers.getById.get(personId),
    );

    if (!row) {
      // A duplicate record merged into another player keeps its old address
      // working, so a link made before the merge still reaches the person.
      const merged = runSqliteRead('findMergedInto', () =>
        publicPlayers.findMergedInto.get(personId),
      ) as { person_id: string } | undefined;
      const keptHref = merged ? historyHref(merged.person_id) : null;
      if (keptHref) {
        return { action: 'redirect', href: keptHref, permanent: true };
      }
      throw new NotFoundError(`Historical player not found: ${personId}`);
    }

    const p = row as ReturnType<typeof publicPlayers.getById.get> & Record<string, unknown>;

    const resultRows = runSqliteRead('listHistoricalPlayerResults', () =>
      publicPlayers.listResultsByPersonId.all(personId),
    ) as PublicPlayerResultRow[];

    const player: HistoricalPlayer = {
      personId:           String(p['person_id']),
      personName:         String(p['person_name']),
      country:            (p['country'] as string | null) ?? null,
      eventCount:         Number(p['event_count'] ?? 0),
      placementCount:     Number(p['placement_count'] ?? 0),
      bapMember:          Boolean(p['bap_member']),
      bapNickname:        (p['bap_nickname'] as string | null) ?? null,
      bapInductionYear:   (p['bap_induction_year'] as number | null) ?? null,
      hofMember:        Boolean(p['hof_member']),
      hofInductionYear: (p['hof_induction_year'] as number | null) ?? null,
      eventGroups:        withEventGalleries(
        groupPlayerResults(viewer, resultRows, { selfPersonId: personId }),
        (tag) => mediaService.getEntityGalleryHref(tag),
      ),
    };

    const freestyleRows = runSqliteRead('listFreestyleRecordsByPersonId', () =>
      freestyleRecords.listByPersonId.all(personId),
    ) as FreestyleRecordRow[];

    // The member whose profile stands for this record, if any.
    const linkedRow = runSqliteRead('findLinkedMemberSlug', () =>
      publicPlayers.findLinkedMemberSlug.get(personId),
    ) as { slug: string; is_honoree: number } | undefined;

    // One person has one page: a claimed record leads to its member's profile
    // whenever the viewer can open that profile. A visitor cannot open an
    // ordinary member's, so they stay on this public record, which says nothing
    // of the account. The way is temporary, because a claim can be undone.
    const memberHref = linkedRow
      ? personHref(viewer, {
        memberSlug: linkedRow.slug, memberIsHonoree: linkedRow.is_honoree, personId: null, personHasPublicPage: null,
      })
      : null;

    if (memberHref) {
      return { action: 'redirect', href: memberHref, permanent: false };
    }

    // Every canonical, results-derived record is a public page. A provisional
    // record or an unresolved-name placeholder is never public, whatever honor
    // flag it carries; the member-visible rosters and result tables that link
    // such records still resolve for a member.
    if (!p['has_public_page'] && !isMember) {
      return { action: 'requireAuth' };
    }

    // A historical person is credited by the record's name folded by the one
    // rule; a member is credited by their own slug, on their profile.
    // A name with no a to z form has no player hashtag, so no gallery shows.
    const playerTag = playerTagForName(player.personName);
    const hasTag = playerTag.length > PLAYER_TAG_PREFIX.length;
    const galleryHref = hasTag ? mediaService.getEntityGalleryHref(playerTag) : null;
    const media = galleryHref ? { galleryHref, buttonLabel: 'View Player Gallery' } : null;

    const heroData: PlayerHeroData = {
      displayName:       player.personName,
      honorificNickname: player.bapNickname ?? undefined,
      isHof:             player.hofMember,
      isBap:             player.bapMember,
      hofInductionYear:  player.hofInductionYear ?? undefined,
      bapInductionYear:  player.bapInductionYear ?? undefined,
      location:          personLocation(null, null, player.country),
      isHistoricalOnly:  !player.hofMember && !player.bapMember,
    };

    const resolveActiveSlug = buildActiveTrickSlugResolver();
    const trickAdds = buildActiveTrickAddsLookup();
    const trickNames = buildActiveTrickNameLookup();
    return {
      action: 'render',
      vm: {
        seo: { title: `Player ${player.personName}` },
        page: {
          sectionKey: 'history',
          pageKey:    'history_player_detail',
          title:      player.personName,
        },
        content: {
          personId:      player.personId,
          displayName:   player.personName,
          hofMember:     player.hofMember,
          bapMember:     player.bapMember,
          heroData,
          hasCompetitionResults: player.eventGroups.length > 0,
          hasRecords:            freestyleRows.length > 0,
          eventGroups:           player.eventGroups,
          resultsHaveDetail:     resultsHaveDetail(player.eventGroups),
          freestyleRecords:      freestyleRows.map(r => shapeFreestyleRecord(viewer, r, resolveActiveSlug, trickAdds, trickNames)),
          media,
          mediaHeading:          `Media Featuring ${player.personName}`,
        },
      },
    };
  },
};
