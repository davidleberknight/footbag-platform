/**
 * The pure reading of an organizer's results file: parse it, check that it
 * is well formed as results, match each named competitor against the event's
 * confirmed registrations, and say what committing it would write. No
 * database access; EventService supplies the event's divisions and
 * registrants and acts on the result.
 *
 * The file is CSV with one header row and one row per placed entry:
 * competition, sport (only for a competition the event does not carry),
 * place, player, partner (doubles) and score (optional, never interpreted).
 * A header may also say division for competition and category for sport.
 * A file that is not UTF-8 is refused rather than decoded by guess, because a
 * spreadsheet's plain CSV encoding differs by country and a wrong guess would
 * publish wrong names. Every cell goes through the shared text cleaner before
 * it is checked or matched, because its text is published.
 *
 * The same text is read twice, at preview and at commit, with the organizer's
 * decisions from the preview (which repeated places are ties, which unknown
 * divisions really ran). Nothing is held between the two reads.
 *
 * A named competitor who matches no confirmed registration is flagged. The
 * organizer first corrects the registrations; otherwise they accept that row,
 * and an accepted competitor is recorded by name only. A name matching several
 * registrations goes to the only one of them entered in that competition;
 * where none or several are, it is refused, naming its row, so a result is
 * never linked to the wrong member. An acceptance is keyed by the row
 * and the folded name in it, so it never carries over to another row or to an
 * edited name, and nothing is accepted unless the organizer ticked it.
 *
 * A competitor on more than one row of one competition, registered or not, is
 * flagged, and so is each run of places nobody holds that no shared place
 * explains. Either can be a slip or what really happened, so the organizer
 * corrects the file or accepts it. The first acceptance is keyed by the rows
 * and places, the second by the run of places, so neither covers a file that
 * says something else.
 *
 * A competition already excused is not reported as missing from the file.
 *
 * A doubles row placing two registered players is flagged when either has an
 * entry in that division and the two entries do not name each other. The
 * organizer corrects the entries or accepts that row's pair, and an accepted
 * pair keeps both players' member links. Two players with no entry in that
 * division are not flagged, because divisions are combined on the day; a row
 * with an unregistered player is settled by accepting that name.
 *
 * A doubles row whose player and partner are the same registered person is
 * refused, naming its row, and no acceptance clears it. Two unregistered people
 * who share a name are taken like any other unmatched names.
 */
import { parseCsv, startsLikeFormula } from '../lib/csv';
import { sanitizeUserText } from '../lib/textSanitizer';
import { CURRENT_SPORTS, SPORT_LABELS } from './sportCategories';

export const RESULTS_FILE_MAX_BYTES = 256 * 1024;
export const RESULTS_FILE_MAX_ROWS = 2000;
export const RESULTS_FILE_DAMAGED_TEXT = 'Some letters in this file could not be read, so names would be damaged. '
  + 'In Excel, choose Save As, pick CSV UTF-8 (Comma delimited), and upload the new file.';
const NAME_MAX = 100;
const SCORE_MAX = 100;

export const RESULTS_COLUMNS = ['competition', 'sport', 'place', 'player', 'partner', 'score'] as const;
const REQUIRED_COLUMNS = ['competition', 'place', 'player'] as const;
// Header names a file may carry instead, each read as the column it stands for.
const COLUMN_ALIASES: Record<string, string> = { division: 'competition', category: 'sport' };

// The sports an upload may name for a competition the event did not list.
const CATEGORY_LABELS: Record<string, string> = Object.fromEntries(
  CURRENT_SPORTS.map((s) => [s, SPORT_LABELS[s]]),
);

export interface ResultsEventDivision {
  id: string;
  name: string;
  teamType: string;
  hasResults: boolean;
  /** True when an administrator has excused the division from having results. */
  isExcused?: boolean;
}

export interface ResultsCandidate {
  registrationId: string;
  memberId: string;
  displayName: string;
  historicalPersonId: string | null;
  /** The member each doubles entry of this registration names, by division id; null for an entry naming nobody. */
  partnerByDivision?: ReadonlyMap<string, string | null>;
  /** The divisions this registration enters, which tell two registrants of one name apart. */
  enteredDivisionIds?: ReadonlySet<string>;
}

export interface ResultsDecisions {
  /** `${divisionKey}|${place}` for each repeated place the organizer declared a tie. */
  ties: ReadonlySet<string>;
  /** Folded names of unknown divisions the organizer confirmed were contested. */
  newDivisions: ReadonlySet<string>;
  /**
   * `${line}|${foldName(name)}` for each unmatched competitor the organizer accepted by name only,
   * `pair|${line}|${foldName(player)}|${foldName(partner)}` for each accepted doubles pair, and the
   * key of each accepted repeated competitor and each accepted run of missing places.
   */
  accepted: ReadonlySet<string>;
}

export interface ResultsCompetitor {
  name: string;
  match: ResultsCandidate | null;
  /** True for an unmatched competitor the organizer accepted, recorded by name only. */
  accepted: boolean;
}

/** A named competitor who matches no confirmed registration, and whether the organizer accepted them. */
export interface ResultsUnmatched {
  key: string;
  line: number;
  name: string;
  accepted: boolean;
}

/** A doubles row whose two registered players' entries do not name each other, and whether the organizer accepted it. */
export interface ResultsUnpaired {
  key: string;
  line: number;
  names: [string, string];
  accepted: boolean;
}

/** A competitor on more than one row of one competition, and whether the organizer accepted it. */
export interface ResultsRepeatedCompetitor {
  key: string;
  name: string;
  division: string;
  lines: number[];
  accepted: boolean;
}

/** A run of places nobody holds in one competition, and whether the organizer accepted it. */
export interface ResultsMissingPlaces {
  key: string;
  division: string;
  from: number;
  to: number;
  accepted: boolean;
}

export interface ResultsPlacement {
  place: number;
  competitors: ResultsCompetitor[];
  score: string | null;
  isTie: boolean;
}

export interface ResultsGroup {
  /** Folded division name: the key ties and confirmations are keyed by. */
  key: string;
  name: string;
  /** The event's division, or null for one it does not carry. */
  divisionId: string | null;
  category: string | null;
  categoryLabel: string | null;
  teamType: 'singles' | 'doubles';
  isConfirmedNew: boolean;
  placements: ResultsPlacement[];
  /** Places more than one entry holds, each needing the organizer's tie declaration. */
  repeatedPlaces: Array<{ place: number; tieKey: string; declared: boolean }>;
}

export interface ResultsPreview {
  /** Problems that refuse the whole file before anything is read as results. */
  fileErrors: string[];
  /** Problems the organizer must fix in the file or settle in the preview. */
  problems: string[];
  groups: ResultsGroup[];
  /** Unknown divisions awaiting the organizer's confirmation, by key and name. */
  unknownDivisions: Array<{ key: string; name: string; confirmed: boolean }>;
  rowCount: number;
  /** The event's advertised divisions the file carries no rows for. */
  missingDivisions: string[];
  /** Every competitor matching no confirmed registration, in file order. */
  unmatched: ResultsUnmatched[];
  /** Every name left without a match because several registrations share it, as written. */
  sharedNames: string[];
  /** How many of them the organizer accepted by name only. */
  acceptedCount: number;
  /** Every doubles pair whose registrations do not name each other, in file order. */
  unpaired: ResultsUnpaired[];
  /** Every competitor on more than one row of a competition, by competition. */
  repeatedCompetitors: ResultsRepeatedCompetitor[];
  /** Every run of places nobody holds, by competition and place. */
  missingPlaces: ResultsMissingPlaces[];
  /** True when committing would write: no file error and no problem left. */
  committable: boolean;
}

/** A name or division compared without case, accents or repeated spaces. */
export function foldName(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function categoryFrom(raw: string): string | null {
  const key = foldName(raw).replace(/[\s-]+/g, '_');
  return key in CATEGORY_LABELS ? key : null;
}

/** The blank file an organizer downloads to fill in. */
export function resultsFileTemplate(): string {
  return `${RESULTS_COLUMNS.join(',')}\r\n`;
}

function emptyPreview(fileErrors: string[]): ResultsPreview {
  return {
    fileErrors, problems: [], groups: [], unknownDivisions: [], rowCount: 0,
    missingDivisions: [], unmatched: [], sharedNames: [], acceptedCount: 0, unpaired: [],
    repeatedCompetitors: [], missingPlaces: [], committable: false,
  };
}

/** "rows 2 and 3", or "rows 2, 3 and 4". */
export function rowsText(lines: readonly number[]): string {
  return `rows ${lines.slice(0, -1).join(', ')} and ${lines[lines.length - 1]}`;
}

/** "place 2", or "places 2 to 6". */
export function placesText(run: { from: number; to: number }): string {
  return run.from === run.to ? `place ${run.from}` : `places ${run.from} to ${run.to}`;
}

// The runs of places from first to last that nobody holds. Entries sharing a
// place take up the places after it, so those are not missing.
function missingRuns(counts: ReadonlyMap<number, number>): Array<{ from: number; to: number }> {
  const runs: Array<{ from: number; to: number }> = [];
  let next = 1;
  for (const [place, count] of [...counts].sort(([a], [b]) => a - b)) {
    if (place > next) runs.push({ from: next, to: place - 1 });
    next = Math.max(next, place + count);
  }
  return runs;
}

// Whether two registered players' entries in a doubles division disagree about
// them being a pair. With no entry there for either, there is nothing to disagree.
function entriesDisagree(divisionId: string, a: ResultsCandidate, b: ResultsCandidate): boolean {
  const namedByA = a.partnerByDivision?.get(divisionId);
  const namedByB = b.partnerByDivision?.get(divisionId);
  if (namedByA === undefined && namedByB === undefined) return false;
  return namedByA !== b.memberId || namedByB !== a.memberId;
}

/**
 * Read a results file against the event. `decisions` carries what the
 * organizer settled in the preview; a first read passes none.
 */
export function readResultsFile(
  text: string,
  divisions: readonly ResultsEventDivision[],
  candidates: readonly ResultsCandidate[],
  decisions: ResultsDecisions,
): ResultsPreview {
  if (Buffer.byteLength(text, 'utf8') > RESULTS_FILE_MAX_BYTES) {
    return emptyPreview([`The file is larger than ${RESULTS_FILE_MAX_BYTES / 1024} KB.`]);
  }
  // U+FFFD is what decoding as UTF-8 leaves where a byte could not be read.
  if (text.includes('\uFFFD')) return emptyPreview([RESULTS_FILE_DAMAGED_TEXT]);
  const parsed = parseCsv(text);
  if (!parsed.ok) {
    return emptyPreview([`The file is not readable as CSV: a quotation mark on line ${parsed.line} is out of place.`]);
  }
  // Cleaned before any check reads a cell, so a control or text-reversing character
  // cannot shield a formula or keep a registered player's name from matching.
  const rows: string[][] = [];
  for (const raw of parsed.rows) {
    const cells: string[] = [];
    for (const cell of raw) {
      const cleaned = sanitizeUserText(cell, 'single_line');
      if (cleaned.status === 'invalid_encoding') return emptyPreview([RESULTS_FILE_DAMAGED_TEXT]);
      cells.push(cleaned.text);
    }
    rows.push(cells);
  }
  const [header, ...body] = rows;
  if (!header) return emptyPreview(['The file is empty.']);
  const columns = header.map((h) => {
    const folded = foldName(h);
    return COLUMN_ALIASES[folded] ?? folded;
  });
  const missing = REQUIRED_COLUMNS.filter((c) => !columns.includes(c));
  if (missing.length > 0) {
    return emptyPreview([`The first row must name the columns. Missing: ${missing.join(', ')}.`]);
  }
  if (body.length === 0) return emptyPreview(['The file has no result rows.']);
  if (body.length > RESULTS_FILE_MAX_ROWS) {
    return emptyPreview([`The file has more than ${RESULTS_FILE_MAX_ROWS} result rows.`]);
  }
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].some((cell) => startsLikeFormula(cell))) {
      return emptyPreview([
        `Row ${i + 1} has a cell starting with =, +, - or @, which a spreadsheet would run as a formula. Remove it and upload again.`,
      ]);
    }
  }

  const col = (row: string[], name: string): string => {
    const at = columns.indexOf(name);
    return at === -1 ? '' : (row[at] ?? '');
  };
  const byFold = new Map(divisions.map((d) => [foldName(d.name), d]));
  const byCandidate = new Map<string, ResultsCandidate[]>();
  for (const c of candidates) {
    const key = foldName(c.displayName);
    byCandidate.set(key, [...(byCandidate.get(key) ?? []), c]);
  }
  // Rows naming someone who matches no confirmed registration and is not yet
  // accepted, or who matches several.
  const unregistered: string[] = [];
  const ambiguous: string[] = [];
  const sharedNames: string[] = [];
  const unmatched: ResultsUnmatched[] = [];
  let acceptedCount = 0;
  const unpaired: ResultsUnpaired[] = [];
  // The rows and places each competitor holds, by competition.
  const appearances = new Map<string, { groupKey: string; name: string; at: Map<number, number> }>();
  const matchName = (name: string, line: number, divisionId: string | null): ResultsCompetitor => {
    let found = byCandidate.get(foldName(name)) ?? [];
    if (found.length > 1 && divisionId) {
      const entered = found.filter((c) => c.enteredDivisionIds?.has(divisionId));
      if (entered.length === 1) found = entered;
    }
    // Several matches stay refused whatever the form posts, so a result is
    // never linked to the wrong member.
    if (found.length > 1) {
      ambiguous.push(`row ${line} (${name})`);
      sharedNames.push(name);
      return { name, match: null, accepted: false };
    }
    if (found.length === 1) return { name, match: found[0], accepted: false };
    const key = `${line}|${foldName(name)}`;
    const accepted = decisions.accepted.has(key);
    unmatched.push({ key, line, name, accepted });
    if (accepted) acceptedCount += 1;
    else unregistered.push(`row ${line} (${name})`);
    return { name, match: null, accepted };
  };

  const problems: string[] = [];
  const groups = new Map<string, ResultsGroup>();
  body.forEach((row, index) => {
    const line = index + 2;
    const divisionName = col(row, 'competition');
    const placeText = col(row, 'place');
    const player = col(row, 'player');
    const partner = col(row, 'partner');
    const score = col(row, 'score');
    if (divisionName === '') { problems.push(`Row ${line} names no competition.`); return; }
    if (!/^\d{1,4}$/.test(placeText) || Number(placeText) < 1) {
      problems.push(`Row ${line} needs a place: a whole number from 1.`);
      return;
    }
    if (player === '') { problems.push(`Row ${line} names no player.`); return; }
    if ([divisionName, player, partner].some((v) => v.length > NAME_MAX)) {
      problems.push(`Row ${line} has a name longer than ${NAME_MAX} characters.`);
      return;
    }
    if (score.length > SCORE_MAX) {
      problems.push(`Row ${line} has a score longer than ${SCORE_MAX} characters.`);
      return;
    }
    const key = foldName(divisionName);
    let group = groups.get(key);
    if (!group) {
      const known = byFold.get(key) ?? null;
      const category = known ? null : categoryFrom(col(row, 'sport'));
      group = {
        key,
        name: known ? known.name : divisionName,
        divisionId: known?.id ?? null,
        category,
        categoryLabel: category ? CATEGORY_LABELS[category] : null,
        teamType: known ? (known.teamType === 'doubles' ? 'doubles' : 'singles') : (partner !== '' ? 'doubles' : 'singles'),
        isConfirmedNew: !known && decisions.newDivisions.has(key),
        placements: [],
        repeatedPlaces: [],
      };
      groups.set(key, group);
      if (known?.hasResults) {
        problems.push(`${known.name} already has results. An IFPA administrator corrects published results.`);
      }
      if (!known && !category) {
        problems.push(`${divisionName} is not one of this event's competitions, so its sport column must say net, freestyle, golf, consecutives or x-square.`);
      }
    }
    if (group.teamType === 'singles' && partner !== '') {
      problems.push(`Row ${line} names a partner, but ${group.name} is a singles competition.`);
      return;
    }
    if (group.teamType === 'doubles' && partner === '') {
      problems.push(`Row ${line} names no partner, but ${group.name} is a doubles competition.`);
      return;
    }
    const { divisionId } = group;
    const competitors = [player, ...(partner !== '' ? [partner] : [])].map((name) => matchName(name, line, divisionId));
    for (const c of competitors) {
      // A name shared by several registrants is refused already, and does not
      // say which of them the row means.
      if (!c.match && (byCandidate.get(foldName(c.name))?.length ?? 0) > 1) continue;
      const id = `${group.key}|${c.match?.registrationId ?? `name:${foldName(c.name)}`}`;
      const seen = appearances.get(id) ?? { groupKey: group.key, name: c.name, at: new Map<number, number>() };
      appearances.set(id, { ...seen, at: seen.at.set(line, Number(placeText)) });
    }
    const [first, second] = competitors;
    if (first.match && first.match.registrationId === second?.match?.registrationId) {
      // One registration cannot be both halves of a pair, so nothing accepts it.
      problems.push(`Row ${line} names ${player} as both the player and the partner. Correct the file and check again.`);
    } else if (group.divisionId && first.match && second?.match && entriesDisagree(group.divisionId, first.match, second.match)) {
      const pairKey = `pair|${line}|${foldName(player)}|${foldName(partner)}`;
      unpaired.push({ key: pairKey, line, names: [player, partner], accepted: decisions.accepted.has(pairKey) });
    }
    group.placements.push({ place: Number(placeText), competitors, score: score === '' ? null : score, isTie: false });
  });

  const missingPlaces: ResultsMissingPlaces[] = [];
  for (const group of groups.values()) {
    group.placements.sort((a, b) => a.place - b.place);
    const counts = new Map<number, number>();
    for (const p of group.placements) counts.set(p.place, (counts.get(p.place) ?? 0) + 1);
    for (const run of missingRuns(counts)) {
      const gapKey = `gap|${group.key}|${run.from}-${run.to}`;
      const accepted = decisions.accepted.has(gapKey);
      missingPlaces.push({ key: gapKey, division: group.name, ...run, accepted });
      if (!accepted) {
        problems.push(`${group.name} has no one at ${placesText(run)}. Correct the file and check again. If the results are right, tick it below to publish them.`);
      }
    }
    for (const [place, count] of counts) {
      if (count < 2) continue;
      const tieKey = `${group.key}|${place}`;
      const declared = decisions.ties.has(tieKey);
      group.repeatedPlaces.push({ place, tieKey, declared });
      for (const p of group.placements) if (p.place === place) p.isTie = declared;
      if (!declared) {
        problems.push(`${group.name}: place ${place} appears ${count} times. Tick it as a tie, or correct the file.`);
        continue;
      }
      // Tied entries share the place and the places they would have taken are skipped.
      const crowded = [...counts.keys()].filter((q) => q > place && q < place + count);
      if (crowded.length > 0) {
        problems.push(`${group.name}: ${count} entries tie at place ${place}, so the next place is ${place + count}, not ${crowded[0]}.`);
      }
    }
  }

  const unknownDivisions = [...groups.values()]
    .filter((g) => g.divisionId === null && g.category !== null)
    .map((g) => ({ key: g.key, name: g.name, confirmed: g.isConfirmedNew }));
  for (const u of unknownDivisions) {
    if (!u.confirmed) problems.push(`${u.name} is not one of this event's competitions. Tick it if it was contested.`);
  }

  let rowCount = 0;
  for (const g of groups.values()) rowCount += g.placements.length;
  if (unregistered.length > 0) {
    problems.push(`These names match no confirmed registration for this event: ${unregistered.join(', ')}. Correct the registrations on the participant list and check again, so each result links to its member. If someone cannot be registered, tick their name below to publish it as a name only.`);
  }
  if (ambiguous.length > 0) {
    problems.push(`These names match more than one confirmed registration for this event: ${ambiguous.join(', ')}. If only one of them competed, correct the registrations on the participant list so that only that person is entered in this competition, and check again. If both did, ask an IFPA administrator for help.`);
  }
  const repeatedCompetitors: ResultsRepeatedCompetitor[] = [];
  for (const { groupKey, name, at } of appearances.values()) {
    if (at.size < 2) continue;
    const rowsAndPlaces = [...at].map(([line, place]) => `${line}@${place}`).join(',');
    const repeatKey = `repeat|${groupKey}|${foldName(name)}|${rowsAndPlaces}`;
    repeatedCompetitors.push({
      key: repeatKey, name, division: groups.get(groupKey)?.name ?? '', lines: [...at.keys()],
      accepted: decisions.accepted.has(repeatKey),
    });
  }
  const undecidedRepeats = repeatedCompetitors.filter((r) => !r.accepted).map((r) => `${r.name} in ${r.division} (${rowsText(r.lines)})`);
  if (undecidedRepeats.length > 0) {
    problems.push(`These competitors appear more than once in one competition: ${undecidedRepeats.join(', ')}. Correct the file and check again. If the results are right, tick them below to publish them.`);
  }
  const undecidedPairs = unpaired.filter((u) => !u.accepted).map((u) => `row ${u.line} (${u.names.join(' and ')})`);
  if (undecidedPairs.length > 0) {
    problems.push(`Results place a doubles pair whose registrations don't name each other: ${undecidedPairs.join(', ')}. Correct the registrations on the participant list and check again. If they did play together, tick the pair below to publish it.`);
  }
  const present = new Set([...groups.values()].map((g) => g.divisionId).filter(Boolean));
  const missingDivisions = divisions.filter((d) => !d.hasResults && !d.isExcused && !present.has(d.id)).map((d) => d.name);

  const ordered = [...groups.values()];
  return {
    fileErrors: [],
    problems,
    groups: ordered,
    unknownDivisions,
    rowCount,
    missingDivisions,
    unmatched,
    sharedNames,
    acceptedCount,
    unpaired,
    repeatedCompetitors,
    missingPlaces,
    committable: problems.length === 0 && ordered.length > 0,
  };
}
