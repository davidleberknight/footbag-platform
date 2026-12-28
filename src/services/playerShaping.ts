/**
 * Shared shaping helpers for player profile views.
 * Used by both historyService and memberService to produce consistent
 * PlayerEventGroup[] data.
 */

import { personHref, type PersonLinkViewer } from './personLink';
import { personLocation } from './countryUtils';
import type { PlayerEventGroup } from '../types/playerProfile';

/** Row fields required to shape a two-sided partnership / team pair. */
export interface PartnershipPairRow {
  /** Null for a player known only by a member account, whose link is the slug's. */
  person_id_a:    string | null;
  person_has_public_page_a: number | null;
  person_name_a:  string;
  member_slug_a:  string | null;
  member_is_honoree_a: number | null;
  person_id_b:    string | null;
  person_has_public_page_b: number | null;
  person_name_b:  string;
  member_slug_b:  string | null;
  member_is_honoree_b: number | null;
}

/**
 * Produce the six partnership-pair VM fields (personIdA/B, personNameA/B,
 * hrefA/B) from a flat row carrying `_a`/`_b`-suffixed columns. Callers
 * spread the return into their view model. `viewer` decides only where each
 * name leads.
 */
export function shapePartnershipPair(viewer: PersonLinkViewer, row: PartnershipPairRow): {
  personIdA:   string | null;
  personNameA: string;
  hrefA:       string | null;
  personIdB:   string | null;
  personNameB: string;
  hrefB:       string | null;
} {
  return {
    personIdA:   row.person_id_a,
    personNameA: row.person_name_a,
    hrefA:       personHref(viewer, {
      memberSlug: row.member_slug_a, memberIsHonoree: row.member_is_honoree_a,
      personId: row.person_id_a, personHasPublicPage: row.person_has_public_page_a,
    }),
    personIdB:   row.person_id_b,
    personNameB: row.person_name_b,
    hrefB:       personHref(viewer, {
      memberSlug: row.member_slug_b, memberIsHonoree: row.member_is_honoree_b,
      personId: row.person_id_b, personHasPublicPage: row.person_has_public_page_b,
    }),
  };
}

/** Row shape that both history and member result queries must satisfy. */
export interface PlayerResultRow {
  event_id: string;
  event_title: string;
  start_date: string;
  city: string;
  event_region: string | null;
  event_country: string;
  event_tag_normalized: string;
  discipline_name: string | null;
  discipline_category: string | null;
  team_type: string | null;
  placement: number;
  score_text: string | null;
  participant_display_name: string;
  participant_person_id: string | null;
  participant_has_public_page: number | null;
  participant_member_slug: string | null;
  participant_is_honoree: number | null;
  participant_member_id?: string | null;
}

export interface GroupResultsOpts {
  selfPersonId?: string | null;
  selfMemberId?: string | null;
}

/**
 * Group flat result rows into PlayerEventGroup[].
 * Identifies "self" rows by matching selfPersonId or selfMemberId
 * to exclude the player from their own teammates list. `viewer` decides only
 * where a teammate's name leads.
 */
export function groupPlayerResults(
  viewer: PersonLinkViewer,
  rows: PlayerResultRow[],
  opts: GroupResultsOpts,
): PlayerEventGroup[] {
  const eventMap = new Map<string, PlayerEventGroup>();

  for (const row of rows) {
    const eventKey = row.event_tag_normalized.startsWith('#')
      ? row.event_tag_normalized.slice(1)
      : row.event_tag_normalized;

    if (!eventMap.has(eventKey)) {
      eventMap.set(eventKey, {
        eventKey,
        eventHref:    `/events/${eventKey}`,
        eventTitle:   row.event_title,
        startDate:    row.start_date,
        city:         row.city,
        eventRegion:  row.event_region,
        eventCountry: row.event_country,
        locationText: personLocation(row.city, row.event_region, row.event_country)?.text ?? null,
        galleryHref:  null,
        results:      [],
      });
    }

    const group = eventMap.get(eventKey)!;

    const key = `${row.discipline_name ?? ''}__${row.placement}`;
    let entry = group.results.find(
      r => `${r.disciplineName ?? ''}__${r.placement}` === key,
    );

    if (!entry) {
      entry = {
        disciplineName:     row.discipline_name,
        disciplineCategory: row.discipline_category,
        teamType:           row.team_type,
        placement:          row.placement,
        medalClass:         medalClass(row.placement),
        scoreText:          row.score_text,
        teammates:          [],
        isTie:              row.team_type === 'singles',
        detailPrefix:       '',
      };
      group.results.push(entry);
    }

    const isSelf =
      (opts.selfPersonId && row.participant_person_id === opts.selfPersonId) ||
      (opts.selfMemberId && row.participant_member_id === opts.selfMemberId);

    // Data-shape anomaly: "Sick Trick" / "Sick 3-Trick" categories are solo
    // performances, but the canonical CSV sometimes carries the performed
    // trick name as a second participant (participant_order=2) with no
    // person_id or member_id. Rendering that as "Tied with: <trick name>"
    // is misleading. Skip these rows; the trick metadata stays in the DB
    // for a future proper performance-note surface. ~27 rows across
    // 2005 hackrifice / 2013 todexon_14 / 2015 worlds_copenhagen /
    // 2016 eurochamp_frankfurt / 2025 eurochamp_frankfurt etc.
    const isSickDiscipline = /sick/i.test(row.discipline_name ?? '');
    const lacksHumanIdentity = !row.participant_person_id && !row.participant_member_id;
    const isTrickAnomaly = isSickDiscipline && lacksHumanIdentity;

    if (!isSelf && !isTrickAnomaly && !entry.teammates.some(t => t.name === row.participant_display_name)) {
      entry.teammates.push({
        name:       row.participant_display_name,
        playerHref: personHref(viewer, {
          memberSlug: row.participant_member_slug,
          memberIsHonoree: row.participant_is_honoree,
          personId: row.participant_person_id,
          personHasPublicPage: row.participant_has_public_page,
        }) ?? undefined,
      });
    }
  }

  const groups = Array.from(eventMap.values());
  for (const g of groups) {
    for (const r of g.results) {
      if (r.teammates.length === 0) continue;
      if (r.isTie) {
        r.detailPrefix = 'Tied with: ';
      } else if (r.teammates.length > 1) {
        r.detailPrefix = 'With partners: ';
      } else {
        r.detailPrefix = 'With partner: ';
      }
    }
  }
  return groups;
}

/**
 * The medal colour of a placing: first, second and third read gold, silver and
 * bronze in every results table, and any other placing takes none.
 */
export function medalClass(placement: number): string {
  return placement === 1 ? 'gold' : placement === 2 ? 'silver' : placement === 3 ? 'bronze' : '';
}

/**
 * Gives each event its media gallery link, from the gallery lookup the event
 * page uses, so a player's results reach the same gallery as the event page.
 */
export function withEventGalleries(
  groups: PlayerEventGroup[],
  galleryHrefForTag: (tagNormalized: string) => string | null,
): PlayerEventGroup[] {
  return groups.map(g => ({ ...g, galleryHref: galleryHrefForTag(`#${g.eventKey}`) }));
}

/**
 * Whether the one results table needs its partner-and-score column: true when
 * any result names a teammate or carries a score. A singles-only career with no
 * scores gets no empty column.
 */
export function resultsHaveDetail(groups: PlayerEventGroup[]): boolean {
  return groups.some(g => g.results.some(r => r.teammates.length > 0 || r.scoreText));
}

