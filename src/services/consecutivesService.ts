/**
 * ConsecutivesService -- public Consecutives landing page and the official records
 * (read-only).
 *
 * Serves:
 *   - GET /consecutives (public): canonical consecutives section entry; the single page in the
 *     section, carrying what consecutives is, how it is contested, and the official records.
 *     The official records are the consecutive-kicks records, so they live here.
 *
 * Rendering contract:
 *   - getConsecutivesPage(viewer) returns PageViewModel<ConsecutivesContent>; the viewer decides
 *     only where a record holder's name leads.
 *   - Orientation first: the explainer (with the featured timed-consecutives clip, an upright
 *     video shown in a portrait frame, when its site media slot is seeded) and
 *     the competitions sentence, followed by a link to browse every #consecutives clip once a
 *     live clip beyond the demo carries it, then consecutive-kicks world records, highest scores, progression
 *     and milestones. A records section with no rows renders nothing.
 *   - Freestyle passback records are freestyle records, not official IFPA records, and are not
 *     shown or linked here.
 *   - Record holders link per the standard person-link rule (personHref). The records name
 *     holders as text, so a name links only when exactly one historical person carries that
 *     exact name and the viewer can open that person's page; otherwise it renders as plain text.
 *
 * Visibility:
 *   - Public official historical records only. Derived aggregates carry a scope caveat or are
 *     suppressed when source coverage is partial; official results and record listings outrank
 *     inferred aggregates.
 */
import { consecutiveKicksRecords, ConsecutiveKicksRow, ConsecutiveHolderMatchRow } from '../db/db';
import { runSqliteRead } from './sqliteRetry';
import { SiteVideo, loadSiteVideo } from './siteMediaService';
import { hashtagBrowseLink } from './mediaService';
import { sportHashtag } from './sportCategories';
import { personHref, type PersonLinkViewer } from './personLink';
import { PageViewModel } from '../types/page';

export interface ConsecutiveRecordViewModel {
  discipline: string;
  player_1:   string | null;
  player_2:   string | null;
  /** Where each holder's name links, or null to show it as plain text. */
  player_1Href: string | null;
  player_2Href: string | null;
  score:      number | null;
  scoreFormatted: string;
  /** What the count counts: kicks, or people for a record of how many kept one bag up together. */
  scoreUnit:  string;
  eventDate:  string | null;
  eventName:  string | null;
  location:   string | null;
  year:       string | null;
  /** Whether any of event, date or location is known, so an empty line is never drawn. */
  hasWhereWhen: boolean;
}

export interface ConsecutiveGroup {
  subsection: string;
  rows:       ConsecutiveRecordViewModel[];
  /** Sentences said once under the table, in place of a mostly empty note column. */
  footnotes:  string[];
}

export interface ConsecutivesContent {
  mascot:            { src: string; alt: string };
  explainer:         { heading: string; paragraphs: string[] };
  demoVideo:         SiteVideo | null;
  // The way on from the demo to every clip carrying #consecutives; null unless
  // a live clip beyond the demo carries it, so it never repeats the demo.
  browseVideos:      { label: string; href: string } | null;
  competitions:      { heading: string; paragraphs: string[] };
  /** Where the page sends a reader for footbags; the equipment page has no consecutives section of its own. */
  footbagsLink:      { label: string; href: string };
  worldRecordsIntro: string;
  worldRecords:      ConsecutiveRecordViewModel[];
  highestScores:     ConsecutiveGroup[];
  progression:       ConsecutiveGroup[];
  milestones:        ConsecutiveGroup[];
}

function formatScore(score: number | null): string {
  if (score === null) return '—';
  return score.toLocaleString('en-US');
}

/** "a", "a and b", "a, b and c". */
function joinList(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

type HolderLinks = (name: string | null) => string | null;

/**
 * The records name their holders as text, not as people. A holder's name links
 * only when exactly one historical person carries that exact name and the
 * viewer can open their page; no match, or more than one, leaves the name as
 * plain text for everyone. Nothing is matched loosely: a spelling or
 * nickname difference is corrected in the records themselves, never guessed
 * here, so a link can stop appearing but can never point at the wrong person.
 */
function buildHolderLinks(viewer: PersonLinkViewer, matches: ConsecutiveHolderMatchRow[]): HolderLinks {
  const byName = new Map<string, ConsecutiveHolderMatchRow[]>();
  for (const m of matches) {
    const list = byName.get(m.person_name) ?? [];
    list.push(m);
    byName.set(m.person_name, list);
  }
  return (name) => {
    if (!name) return null;
    const found = byName.get(name);
    if (!found || found.length !== 1) return null;
    const [only] = found;
    return personHref(viewer, {
      memberSlug: only.member_slug, memberIsHonoree: only.member_is_honoree,
      personId: only.person_id, personHasPublicPage: only.person_has_public_page,
    });
  };
}

// A record's count is kicks unless its record type counts something else.
// The Largest Circle record counts the people in one circle keeping a bag up.
const SCORE_UNIT_BY_DISCIPLINE: Readonly<Record<string, string>> = {
  'Largest Circle': 'people',
};

function shapeRow(r: ConsecutiveKicksRow, links: HolderLinks): ConsecutiveRecordViewModel {
  return {
    discipline:     r.discipline,
    player_1:       r.player_1,
    player_2:       r.player_2,
    player_1Href:   links(r.player_1),
    player_2Href:   links(r.player_2),
    score:          r.score,
    scoreFormatted: formatScore(r.score),
    scoreUnit:      SCORE_UNIT_BY_DISCIPLINE[r.discipline] ?? 'kicks',
    eventDate:      r.event_date,
    eventName:      r.event_name,
    location:       r.location,
    year:           r.year,
    hasWhereWhen:   Boolean(r.event_name || r.event_date || r.location),
  };
}

/**
 * Group rows by subsection, one group each in the order of its first row, even
 * where another subsection's rows fall between its own. A note column empty in
 * most rows is replaced by sentences under the table: a row with no score is a note rather than a
 * record, so its note becomes a sentence and the row is dropped; runs ended on
 * purpose are named together in one sentence.
 */
function groupBySubsection(rows: ConsecutiveKicksRow[], links: HolderLinks): ConsecutiveGroup[] {
  const groups: ConsecutiveGroup[] = [];
  const endedOnPurpose = new Map<ConsecutiveGroup, string[]>();
  const bySubsection = new Map<string, ConsecutiveGroup>();
  for (const r of rows) {
    let current = bySubsection.get(r.subsection);
    if (!current) {
      current = { subsection: r.subsection, rows: [], footnotes: [] };
      bySubsection.set(r.subsection, current);
      groups.push(current);
    }
    if (r.score === null) {
      if (r.note) current.footnotes.push(r.note.endsWith('.') ? r.note : `${r.note}.`);
      continue;
    }
    if (r.note && /intentionally ended/i.test(r.note)) {
      const scores = endedOnPurpose.get(current) ?? [];
      scores.push(formatScore(r.score));
      endedOnPurpose.set(current, scores);
    }
    current.rows.push(shapeRow(r, links));
  }
  for (const [group, scores] of endedOnPurpose) {
    const runs = scores.length === 1 ? 'The run of' : 'The runs of';
    group.footnotes.push(`${runs} ${joinList(scores)} ${scores.length === 1 ? 'was' : 'were'} stopped on purpose.`);
  }
  return groups;
}

export const consecutivesService = {
  getConsecutivesPage(viewer: PersonLinkViewer): PageViewModel<ConsecutivesContent> {
    const worldRows = runSqliteRead('consecutiveKicksRecords.listWorldRecords', () =>
      consecutiveKicksRecords.listWorldRecords.all() as ConsecutiveKicksRow[],
    );
    const highScoreRows = runSqliteRead('consecutiveKicksRecords.listHighestScores', () =>
      consecutiveKicksRecords.listHighestScores.all() as ConsecutiveKicksRow[],
    );
    const progressionRows = runSqliteRead('consecutiveKicksRecords.listProgression', () =>
      consecutiveKicksRecords.listProgression.all() as ConsecutiveKicksRow[],
    );
    const milestoneRows = runSqliteRead('consecutiveKicksRecords.listMilestones', () =>
      consecutiveKicksRecords.listMilestones.all() as ConsecutiveKicksRow[],
    );

    const links = buildHolderLinks(viewer, runSqliteRead('consecutiveKicksRecords.listHolderNameMatches', () =>
      consecutiveKicksRecords.listHolderNameMatches.all() as ConsecutiveHolderMatchRow[],
    ));

    const worldRecords  = worldRows.map((r) => shapeRow(r, links));
    const highestScores = groupBySubsection(highScoreRows, links);
    const progression   = groupBySubsection(progressionRows, links);
    const milestones    = groupBySubsection(milestoneRows, links);
    const demoVideo     = loadSiteVideo('consecutives_demo');

    return {
      seo:  { title: 'Consecutives and World Records' },
      page: {
        sectionKey: 'consecutives',
        pageKey:    'consecutives_home',
        title:      'Consecutives',
        intro:      'Keep the footbag in the air for as many kicks as you can.',
      },
      content: {
        mascot: { src: '/img/consecutives-mascot.svg', alt: 'A player kicking a footbag to keep it in the air' },
        explainer: {
          heading: 'What Are Consecutives?',
          paragraphs: [
            'Consecutive kicks is the discipline of keeping a single footbag aloft for as many uninterrupted kicks as possible. It can be played solo or in a group, and it is the basis for some of footbag\'s longest-standing world records.',
            'Only the feet and knees may keep the footbag in the air. A run ends when the footbag drops or a player commits a foul.',
          ],
        },
        demoVideo,
        browseVideos: hashtagBrowseLink(
          sportHashtag('consecutives'), 'Browse Consecutives Videos', demoVideo ? 1 : 0,
        ),
        competitions: {
          heading: 'Competitions',
          paragraphs: [
            // Only the formats IFPA's published wording documents are described;
            // the one-pass formats are named, not described, since no surviving
            // wording says how they are played. Neither is contested today.
            'In Singles and Doubles Consecutive Kicks, the player or team aims for as many kicks as possible before a drop or foul ends the run. Timed Consecutive sets a time limit; the highest kick count within that time wins. The records include a five-minute category.',
            'Doubles One-Pass was last contested at the 2001 World Footbag Championships, and Doubles Distance One-Pass survives only as a world record.',
          ],
        },
        footbagsLink: { label: 'Footbags', href: '/equipment#footbags' },
        worldRecordsIntro: 'Open-ended record attempts can run for many hours, so they are kept as world records rather than contested at tournaments. Most of these records are sanctioned by World Footbag, which has submitted them to Guinness World Records.',
        worldRecords,
        highestScores,
        progression,
        milestones,
      },
    };
  },
};
