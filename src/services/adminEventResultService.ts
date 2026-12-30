/**
 * AdminEventResultService -- the administrator's correction of an event's
 * published results.
 *
 * Owns the event finder, the read-only results view, and the corrections an
 * administrator makes to official results:
 *   - a result entry: its placement, its score text, the division it is filed
 *     under (another division of the same event and team format, which is how
 *     swapped divisions are put right), each competitor's displayed name, and
 *     the person each competitor is credited to; or its removal.
 *   - a result entry that was left out, added under a competition (or the
 *     event's general ranking) that already has results. The first results of a
 *     competition are the organizer's upload, which also completes the event.
 *   - a division: its sport family and its aggregate-standing mark. A division
 *     with no sport family must be an aggregate standing, as the schema requires.
 *
 * The corrections:
 *   - reach only an event whose results are public (its status is one the public
 *     event page shows). Migrated historical events qualify. A correction never
 *     publishes results that are not already public.
 *   - are made only on published evidence, which the administrator names and the
 *     audit row keeps as its reason; a person's word is not evidence.
 *   - preview before they write, and write nothing when nothing changed. A
 *     repeat of this admin's own standing correction reports the first submit's
 *     success.
 *   - write the rows and one audit row (`event.result_corrected` or
 *     `event.discipline_corrected`, carrying every changed value before and
 *     after, or `event.result_added` or `event.result_removed`, carrying the
 *     whole entry) in one transaction.
 *   - credit a competitor to a historical record, and through it to the member
 *     who holds it; to a member who holds no record; or to nobody. The person is
 *     chosen from the ones that exist; nothing here creates one.
 *   - edit a competitor's displayed name on the result row only. The credited
 *     person's own name is corrected on its own surface.
 *   - leave event fields (title, dates, sanction status) and news alone.
 *
 * An added entry:
 *   - carries the id its preview chose, so confirming twice adds it once, and an
 *     old confirmation never puts back an entry removed since.
 *   - is refused for a person who already has a result in that competition.
 *   - marks attended, through EventService and in the same transaction, a
 *     credited member with a confirmed registration, with the standing and
 *     emails any mark brings. A name alone never marks anybody. Correcting or
 *     removing an entry leaves attendance and Active Player status alone.
 *
 * Persistence: reads `events`, `tags`, `event_disciplines`,
 * `event_result_entries`, `event_result_entry_participants`,
 * `historical_persons` and `members`; writes the middle three; appends to
 * `audit_entries`. An added entry's attendance mark also reaches
 * `registrations`, `active_player_grants` and `outbox_emails`, through
 * EventService. No work-queue insert.
 *
 * Audience: admin only, behind the route gate.
 */
import { randomUUID } from 'node:crypto';
import {
  eventResultCorrection,
  eventResults,
  historicalRecordCorrection,
  publicEvents,
  transaction,
  type EventResultDisciplineRow,
  type EventResultEntryRow,
  type EventResultEventRow,
  type EventResultFinderRow,
  type EventResultParticipantRow,
  type PublicEventResultRow,
} from '../db/db';
import { PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES } from './eventVisibility';
import { ALL_SPORTS, sportOptions } from './sportCategories';
import { NotFoundError, ValidationError } from './serviceErrors';
import { appendAuditEntry, findOwnLatestAudit, findStandingOwnAct } from './auditService';
import { adminHistoricalRecordService } from './adminHistoricalRecordService';
import { adminMemberService } from './adminMemberService';
import { eventService } from './eventService';
import { personLocation } from './countryUtils';
import { buildMemberPicker, buildRecordPicker, PICKER_LIMIT, type MemberPickerView, type PickIntent } from './memberPicker';
import { cleanUserText } from '../lib/textSanitizer';
import { typedQuery } from '../lib/nameSearch';
import type { PageViewModel } from '../types/page';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import type { ActionEnding } from '../lib/actionOutcome';

const LOOKUP_LIMIT = 25;
const MIN_LOOKUP_QUERY = 2;
const MAX_REASON = 500;
const MAX_NAME = 200;
const MAX_SCORE = 200;
const MAX_PLACEMENT = 1000;
const ENTRY_CORRECTED = 'event.result_corrected';
const ENTRY_ADDED = 'event.result_added';
const ENTRY_REMOVED = 'event.result_removed';
const DISCIPLINE_CORRECTED = 'event.discipline_corrected';
const ENTRY_FORM_ID = 'result-entry-form';
const GENERAL_RANKING = 'General Ranking';
// A team is entered as a pair or more; the largest in the published results is four.
const MIN_TEAM = 2;
const MAX_TEAM = 4;
const EVIDENCE_HELP = 'Name the published results that prove this, such as the event\'s results sheet or a magazine issue. A person\'s word is not enough.';

/**
 * The sport families a division can be filed under: the five a new division
 * takes, plus sideline, which historical rows carry for their X-Square and
 * consecutives results.
 */
const SPORT_FAMILIES: Array<{ value: string; label: string }> = sportOptions(ALL_SPORTS);
const NO_FAMILY_LABEL = 'None (a standing across several sports)';

export interface SelectOptionView { value: string; label: string; selected: boolean }

export interface ChangeView { label: string; before: string; after: string }

interface FinderResultView {
  title: string;
  facts: string[];
  resultsHref: string;
}

export interface AdminEventResultsFinderContent {
  query: string;
  hasQuery: boolean;
  results: FinderResultView[];
  hasResults: boolean;
  /** What the search found; null when the search was refused. */
  resultSummary: string | null;
  errorMessage?: string;
}

interface EntryView {
  placement: number;
  names: string;
  scoreText: string | null;
  correctHref: string;
}

interface SectionView {
  name: string;
  facts: string[];
  correctHref: string | null;
  addHref: string;
  entries: EntryView[];
}

export interface AdminEventResultsContent {
  eventTitle: string;
  facts: string[];
  publicHref: string;
  sections: SectionView[];
  notice: OutcomeNoticeView | null;
  finderHref: string;
}

export interface EntryCorrectionInput {
  placement: string;
  scoreText: string;
  disciplineId: string;
  /** Each competitor's displayed name, keyed by the participant row id. */
  names: ReadonlyMap<string, string>;
  /** Who each competitor is credited to, keyed the same way: a historical
   *  record's id, or blank for nobody. A competitor not named keeps theirs. */
  credits: ReadonlyMap<string, string>;
  /** The member credited instead of a record, keyed the same way; blank for none. */
  members: ReadonlyMap<string, string>;
}

export interface AdminEntryCorrectionContent {
  eventTitle: string;
  divisionName: string;
  formId: string;
  form: {
    placement: string;
    scoreText: string;
    reason: string;
    names: Array<{
      fieldName: string; inputId: string; label: string; value: string; required: boolean;
      creditPicker: MemberPickerView; memberPicker: MemberPickerView;
    }>;
  };
  /** What the form carries besides its fields: the competition an addition is filed under. */
  hiddenFields: Array<{ name: string; value: string }>;
  evidenceHelp: string;
  divisionOptions: SelectOptionView[];
  canMoveDivision: boolean;
  previewAction: string;
  submitLabel: string;
  /** Null on an addition, which has nothing to remove. */
  removeAction: string | null;
  cancelHref: string;
  errorMessage?: string;
}

export interface DisciplineCorrectionInput {
  sportFamily: string;
  aggregateStanding: string;
}

export interface AdminDisciplineCorrectionContent {
  eventTitle: string;
  divisionName: string;
  familyOptions: SelectOptionView[];
  isAggregateStanding: boolean;
  reason: string;
  evidenceHelp: string;
  previewAction: string;
  cancelHref: string;
  errorMessage?: string;
}

export interface AdminEventResultConfirmContent {
  eventTitle: string;
  subject: string;
  changes: ChangeView[];
  hasChanges: boolean;
  noChangeMessage: string | null;
  reason: string;
  /** Set on a removal, which cannot be undone here. */
  caution?: string;
  summary: string;
  hiddenFields: Array<{ name: string; value: string }>;
  confirmAction: string;
  confirmLabel: string;
  cancelHref: string;
}

type Outcome = { ending: Exclude<ActionEnding, 'refused'>; text: string };

function resultsHref(eventId: string): string {
  return `/admin/events/${eventId}/results`;
}

function entryHref(eventId: string, entryId: string): string {
  return `${resultsHref(eventId)}/entries/${entryId}`;
}

function additionHref(eventId: string): string {
  return `${resultsHref(eventId)}/entries/add`;
}

/** The addition form for one competition, or for the general ranking. */
function additionFormHref(eventId: string, disciplineId: string | null): string {
  return disciplineId === null
    ? additionHref(eventId)
    : `${additionHref(eventId)}?competition=${encodeURIComponent(disciplineId)}`;
}

function disciplineHref(eventId: string, disciplineId: string): string {
  return `${resultsHref(eventId)}/disciplines/${disciplineId}`;
}

function publicEventHref(tag: string): string {
  return `/events/${tag.startsWith('#') ? tag.slice(1) : tag}`;
}

function familyLabel(category: string | null): string {
  if (category === null) return NO_FAMILY_LABEL;
  return SPORT_FAMILIES.find((f) => f.value === category)?.label ?? category;
}

/**
 * The event, refused unless its results are public: a correction must not
 * reach results the publishing rules have not let out.
 */
function readCorrectableEvent(eventId: string): EventResultEventRow {
  const row = eventResultCorrection.findEvent.get(eventId) as EventResultEventRow | undefined;
  const visible = (PUBLIC_EVENT_DETAIL_VISIBLE_STATUSES as readonly string[]);
  if (!row || !visible.includes(row.status)) {
    throw new NotFoundError('No event with published results has that id.');
  }
  return row;
}

function readEntry(eventId: string, entryId: string): {
  event: EventResultEventRow; entry: EventResultEntryRow; participants: EventResultParticipantRow[];
} {
  const event = readCorrectableEvent(eventId);
  const entry = eventResultCorrection.findEntry.get(entryId, eventId) as EventResultEntryRow | undefined;
  if (!entry) throw new NotFoundError('That event has no result with that id.');
  const participants = eventResultCorrection.listEntryParticipants.all(entryId) as EventResultParticipantRow[];
  return { event, entry, participants };
}

function readDiscipline(eventId: string, disciplineId: string): {
  event: EventResultEventRow; discipline: EventResultDisciplineRow;
} {
  const event = readCorrectableEvent(eventId);
  const discipline = eventResultCorrection.findDiscipline.get(disciplineId, eventId) as
    | EventResultDisciplineRow | undefined;
  if (!discipline) throw new NotFoundError('That event has no competition with that id.');
  return { event, discipline };
}

/** The divisions an entry may be filed under: its own event's, in its own team format. */
function divisionsFor(eventId: string, entry: EventResultEntryRow): EventResultDisciplineRow[] {
  if (entry.discipline_id === null) return [];
  const all = eventResultCorrection.listEventDisciplines.all(eventId) as EventResultDisciplineRow[];
  return all.filter((d) => d.team_type === entry.team_type);
}

function requireEvidence(raw: string): string {
  // Cleaned first, so markup alone is no evidence and the cap counts what is stored.
  const evidence = cleanUserText(raw, 'single_line', 'published evidence');
  if (!evidence) throw new ValidationError('Name the published evidence for this correction.');
  if (evidence.length > MAX_REASON) {
    throw new ValidationError(`The published evidence must be ${MAX_REASON} characters or fewer.`);
  }
  return evidence;
}

/** Who a competitor is credited to, as stored on their row. */
interface Credit { personId: string | null; memberId: string | null; name: string | null }

interface EntryFacts {
  placement: number;
  scoreText: string | null;
  disciplineId: string | null;
  names: Map<string, string>;
  credits: Map<string, Credit>;
}

// A competitor credited to a member and to no historical record. The form posts
// it back as this marker, which names no id and is only ever read as "unchanged".
const MEMBER_ONLY_CREDIT = 'member';

function currentCredit(p: EventResultParticipantRow): Credit {
  return { personId: p.historical_person_id, memberId: p.member_id, name: p.credited_name };
}

function creditFieldValue(p: EventResultParticipantRow): string {
  return p.historical_person_id ?? (p.member_id === null ? '' : MEMBER_ONLY_CREDIT);
}

interface CreditableMemberRow {
  id: string; display_name: string; historical_person_id: string | null;
  city: string | null; region: string | null; country: string | null;
}

function findCreditableMember(memberId: string): CreditableMemberRow | null {
  return (eventResultCorrection.findCreditableMember.get(memberId) as CreditableMemberRow | undefined) ?? null;
}

const CHOOSE_PERSON = 'Choose the person to credit from the search.';

function recordCredit(personId: string): Credit {
  const record = historicalRecordCorrection.findRecord.get(personId) as
    | { person_id: string; person_name: string; claimed_by_member_id: string | null }
    | undefined;
  if (!record) throw new ValidationError(CHOOSE_PERSON);
  return { personId: record.person_id, memberId: record.claimed_by_member_id, name: record.person_name };
}

/** The credit a submission asks for: the stored one when it is not changed. */
function resolveCredit(p: EventResultParticipantRow, input: EntryCorrectionInput): Credit {
  const memberId = input.members.get(p.participant_row_id) ?? '';
  if (memberId !== '') {
    const member = findCreditableMember(memberId);
    if (!member) throw new ValidationError(CHOOSE_PERSON);
    // A member linked to a record since they were chosen is credited through it.
    return member.historical_person_id !== null
      ? recordCredit(member.historical_person_id)
      : { personId: null, memberId: member.id, name: member.display_name };
  }
  const submitted = input.credits.get(p.participant_row_id);
  if (submitted === undefined || submitted === creditFieldValue(p)) return currentCredit(p);
  if (submitted === '') return { personId: null, memberId: null, name: null };
  return recordCredit(submitted);
}

const sameCredit = (a: Credit, b: Credit): boolean => a.personId === b.personId && a.memberId === b.memberId;

function validateEntry(
  eventId: string,
  entry: EventResultEntryRow,
  participants: EventResultParticipantRow[],
  input: EntryCorrectionInput,
): EntryFacts {
  const rawPlacement = input.placement.trim();
  if (!/^\d+$/.test(rawPlacement)) throw new ValidationError('Enter the placement as a whole number.');
  const placement = Number(rawPlacement);
  if (placement < 1 || placement > MAX_PLACEMENT) {
    throw new ValidationError(`The placement must be between 1 and ${MAX_PLACEMENT}.`);
  }

  const score = cleanUserText(input.scoreText, 'single_line', 'score');
  if (score.length > MAX_SCORE) {
    throw new ValidationError(`The score must be ${MAX_SCORE} characters or fewer.`);
  }

  let disciplineId = entry.discipline_id;
  const wanted = input.disciplineId.trim();
  if (entry.discipline_id !== null && wanted !== '' && wanted !== entry.discipline_id) {
    if (!divisionsFor(eventId, entry).some((d) => d.discipline_id === wanted)) {
      throw new ValidationError('Choose a competition of this event that is also singles or also doubles.');
    }
    disciplineId = wanted;
  }

  const names = new Map<string, string>();
  for (const p of participants) {
    const name = cleanUserText(input.names.get(p.participant_row_id) ?? '', 'single_line', 'name');
    if (!name) throw new ValidationError('Enter every competitor\'s name.');
    if (name.length > MAX_NAME) {
      throw new ValidationError(`A name must be ${MAX_NAME} characters or fewer.`);
    }
    names.set(p.participant_row_id, name);
  }

  const credits = new Map(participants.map((p) =>
    [p.participant_row_id, resolveCredit(p, input)] as const));
  const creditChanged = participants.some((p) =>
    !sameCredit(credits.get(p.participant_row_id)!, currentCredit(p)));
  const credited = [...credits.values()].map((c) => c.personId ?? c.memberId).filter((id) => id !== null);
  if (creditChanged && new Set(credited).size !== credited.length) {
    throw new ValidationError('One person cannot be credited twice in the same result.');
  }

  return { placement, scoreText: score === '' ? null : score, disciplineId, names, credits };
}

interface EntryDiff {
  fields: string[];
  before: Record<string, string | number | null>;
  after: Record<string, string | number | null>;
  changes: ChangeView[];
  /** Each changed credit, under the id names the audit log finds people by, so
   *  the change shows in the history of everyone it touched. */
  credits: Array<{ competitor: number; before: CreditIds; after: CreditIds }>;
}

interface CreditIds { historical_person_id: string | null; member_id: string | null }

const creditIds = (c: Credit): CreditIds => ({ historical_person_id: c.personId, member_id: c.memberId });

function shown(value: string | number | null): string {
  return value === null || value === '' ? '(none)' : String(value);
}

function disciplineName(eventId: string, id: string | null): string | null {
  if (id === null) return null;
  const d = eventResultCorrection.findDiscipline.get(id, eventId) as EventResultDisciplineRow | undefined;
  return d?.name ?? id;
}

function diffEntry(
  eventId: string,
  entry: EventResultEntryRow,
  participants: EventResultParticipantRow[],
  facts: EntryFacts,
): EntryDiff {
  const diff: EntryDiff = {
    fields: [], before: {}, after: {}, changes: [], credits: [],
  };
  const add = (field: string, label: string, before: string | number | null, after: string | number | null,
    shownBefore = shown(before), shownAfter = shown(after)) => {
    diff.fields.push(field);
    diff.before[field] = before;
    diff.after[field] = after;
    diff.changes.push({ label, before: shownBefore, after: shownAfter });
  };
  if (facts.placement !== entry.placement) add('placement', 'Placement', entry.placement, facts.placement);
  if (facts.scoreText !== entry.score_text) add('score_text', 'Score', entry.score_text, facts.scoreText);
  if (facts.disciplineId !== entry.discipline_id) {
    add('discipline_id', 'Competition', entry.discipline_id, facts.disciplineId,
      shown(entry.discipline_name), shown(disciplineName(eventId, facts.disciplineId)));
  }
  for (const p of participants) {
    const after = facts.names.get(p.participant_row_id)!;
    if (after !== p.display_name) {
      add(`display_name:${p.participant_row_id}`, `Competitor ${p.participant_order} name`,
        p.display_name, after);
    }
    const was = currentCredit(p);
    const credit = facts.credits.get(p.participant_row_id)!;
    if (!sameCredit(was, credit)) {
      add(`credited_to:competitor_${p.participant_order}`, `Competitor ${p.participant_order} credited to`,
        was.personId ?? was.memberId, credit.personId ?? credit.memberId, shown(was.name), shown(credit.name));
      diff.credits.push({ competitor: p.participant_order, before: creditIds(was), after: creditIds(credit) });
    }
  }
  return diff;
}

/**
 * The credit searches beside one competitor's name, drawn with the credit the
 * form holds: one over the historical records, and one over the members who
 * hold none. A competitor has one credit, so choosing in either clears the other.
 */
function creditPickers(
  p: EventResultParticipantRow,
  formAction: string,
  input: EntryCorrectionInput | undefined,
  pick: EntryPick | null,
  alone: boolean,
): { creditPicker: MemberPickerView; memberPicker: MemberPickerView } {
  const fieldKey = `credit${p.participant_order}`;
  const memberKey = `member${p.participant_order}`;
  const intent = pick?.intent?.key === fieldKey ? pick.intent : null;
  const memberIntent = pick?.intent?.key === memberKey ? pick.intent : null;
  let value = input?.credits.get(p.participant_row_id) ?? creditFieldValue(p);
  let memberId = input?.members.get(p.participant_row_id) ?? '';
  if (intent?.kind === 'choose') { value = intent.memberId; memberId = ''; }
  if (intent?.kind === 'remove') value = '';
  if (memberIntent?.kind === 'choose') { memberId = memberIntent.memberId; value = ''; }
  if (memberIntent?.kind === 'remove') memberId = '';
  const query = pick?.query ?? '';
  const member = memberId === '' ? null : findCreditableMember(memberId);
  const memberSearch = memberIntent?.kind === 'search'
    ? adminMemberService.lookupMembersForPicker(query, {
      limit: PICKER_LIMIT,
      accept: (id) => findCreditableMember(id)?.historical_person_id === null,
    })
    : null;
  const memberPicker = buildMemberPicker({
    formId: ENTRY_FORM_ID, formAction,
    fieldName: `member_${p.participant_row_id}`, fieldKey: memberKey,
    label: 'Or a member with no historical record',
    openLabel: 'Choose a Member',
    searchLabel: 'Name or login email',
    rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name}` },
    chosen: member && {
      memberId: member.id, displayName: member.display_name,
      location: personLocation(member.city, member.region, member.country)?.text ?? null,
    },
    intent: memberIntent, openOnLoad: false, query, canRemove: true, removeLabel: 'Credit Nobody', notFoundHint: null,
    search: memberSearch && { ...memberSearch, rateLimited: false, retryAfterSeconds: null },
  });
  const creditPicker = buildRecordPicker({
    formId: ENTRY_FORM_ID, formAction,
    fieldName: `credit_${p.participant_row_id}`, fieldKey,
    label: alone ? 'Credited to' : `Competitor ${p.participant_order} credited to`,
    openLabel: 'Choose a Person',
    searchLabel: 'Name, or an old account id',
    rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name}` },
    chosen: value === MEMBER_ONLY_CREDIT && value === creditFieldValue(p)
      ? { id: value, displayName: p.credited_name ?? p.display_name, location: null }
      : adminHistoricalRecordService.findRecordForPicker(value),
    intent, openOnLoad: false, query, canRemove: true, removeLabel: 'Credit Nobody', notFoundHint: null,
    search: intent?.kind === 'search'
      ? adminHistoricalRecordService.lookupRecordsForPicker(query, PICKER_LIMIT)
      : null,
    notFoundNoun: 'record',
  });
  return { creditPicker, memberPicker };
}

/** The name boxes of a result form, each with the searches that say who it is. */
function competitorFields(
  slots: readonly CompetitorSlot[], formAction: string, input: EntryCorrectionInput | undefined, pick: EntryPick | null,
): AdminEntryCorrectionContent['form']['names'] {
  const alone = slots.length === 1;
  return slots.map(({ row, required }) => ({
    fieldName: `name_${row.participant_row_id}`,
    inputId: `er_name_${row.participant_order}`,
    label: alone ? 'Competitor name' : `Competitor ${row.participant_order} name`,
    value: input?.names.get(row.participant_row_id) ?? row.display_name,
    required,
    ...creditPickers(row, formAction, input, pick, alone),
  }));
}

/** A place for one competitor on a result form; a team's later places may be left empty. */
interface CompetitorSlot { row: EventResultParticipantRow; required: boolean }

interface AdditionTarget {
  event: EventResultEventRow;
  disciplineId: string | null;
  sectionName: string;
  slots: CompetitorSlot[];
}

/**
 * The competition an added result is filed under, a blank key naming the
 * event's general ranking. One with no results yet is not found here: its first
 * results are the organizer's upload.
 */
function readAdditionTarget(eventId: string, competition: string): AdditionTarget {
  const disciplineId = competition === '' ? null : competition;
  const { event, discipline } = disciplineId === null
    ? { event: readCorrectableEvent(eventId), discipline: null }
    : readDiscipline(eventId, disciplineId);
  const size = eventResultCorrection.sectionSize.get(eventId, disciplineId) as { entries: number; most_competitors: number };
  if (size.entries === 0) throw new NotFoundError('That competition has no published results.');
  const isTeam = discipline?.team_type === 'team';
  let places = Math.max(size.most_competitors, 1);
  if (discipline?.team_type === 'singles') places = 1;
  if (discipline?.team_type === 'doubles') places = 2;
  if (isTeam) places = Math.max(MAX_TEAM, size.most_competitors);
  return {
    event, disciplineId, sectionName: discipline?.name ?? GENERAL_RANKING,
    slots: Array.from({ length: places }, (_unused, i) => ({
      row: {
        participant_row_id: String(i + 1), participant_order: i + 1,
        display_name: '', historical_person_id: null, member_id: null, credited_name: null,
      },
      required: !isTeam || i < MIN_TEAM,
    })),
  };
}

interface Addition {
  placement: number;
  scoreText: string | null;
  competitors: Array<{ order: number; name: string; credit: Credit }>;
}

/** The entry a submission adds, refused where a person credited is already placed in the competition. */
function validateAddition(eventId: string, target: AdditionTarget, input: EntryCorrectionInput): Addition {
  const filled = (values: ReadonlyMap<string, string>, id: string) => (values.get(id) ?? '').trim() !== '';
  const rows = target.slots
    .filter(({ row, required }) => required
      || [input.names, input.credits, input.members].some((values) => filled(values, row.participant_row_id)))
    .map(({ row }, i) => ({ ...row, participant_order: i + 1 }));
  const facts = validateEntry(eventId, {
    result_entry_id: '', event_id: eventId, discipline_id: target.disciplineId,
    discipline_name: target.sectionName, team_type: null, placement: 0, score_text: null,
  }, rows, input);
  const competitors = rows.map((row) => ({
    order: row.participant_order,
    name: facts.names.get(row.participant_row_id)!,
    credit: facts.credits.get(row.participant_row_id)!,
  }));
  for (const { credit } of competitors) {
    if (eventResultCorrection.findPersonInSection.get(eventId, target.disciplineId, credit.personId, credit.memberId)) {
      throw new ValidationError(
        `The result was not added, because ${credit.name} already has a result in this competition. Correct that result instead.`,
      );
    }
  }
  return { placement: facts.placement, scoreText: facts.scoreText, competitors };
}

const creditedMemberIds = (addition: Addition): string[] =>
  addition.competitors.map((c) => c.credit.memberId).filter((id) => id !== null);

/** A press of one of the form's credit pickers, which draws the form again and writes nothing. */
export interface EntryPick { intent: PickIntent | null; query: string }

function entryHiddenFields(input: EntryCorrectionInput, reason: string): Array<{ name: string; value: string }> {
  return [
    { name: 'placement',     value: input.placement },
    { name: 'score_text',    value: input.scoreText },
    { name: 'discipline_id', value: input.disciplineId },
    ...[...input.names].map(([id, value]) => ({ name: `name_${id}`, value })),
    ...[...input.credits].map(([id, value]) => ({ name: `credit_${id}`, value })),
    ...[...input.members].map(([id, value]) => ({ name: `member_${id}`, value })),
    { name: 'reason',        value: reason },
  ];
}

interface DisciplineFacts { category: string | null; aggregate: 0 | 1 }

function validateDiscipline(input: DisciplineCorrectionInput): DisciplineFacts {
  const family = input.sportFamily.trim();
  if (family !== '' && !SPORT_FAMILIES.some((f) => f.value === family)) {
    throw new ValidationError('Choose a sport family from the list.');
  }
  const aggregate: 0 | 1 = input.aggregateStanding === '1' ? 1 : 0;
  const category = family === '' ? null : family;
  if (category === null && aggregate === 0) {
    throw new ValidationError(
      'Only a standing across several sports may have no sport family. Choose a sport family, or mark it as an overall or club ranking.',
    );
  }
  return { category, aggregate };
}

function aggregateLabel(value: number): string {
  return value === 1 ? 'Overall or club ranking' : 'Single contest';
}

function shapeSections(eventId: string, rows: PublicEventResultRow[]): SectionView[] {
  const sections: SectionView[] = [];
  const bySection = new Map<string, SectionView>();
  const byEntry = new Map<string, { view: EntryView; names: string[] }>();
  for (const row of rows) {
    const key = row.discipline_id ?? '';
    let section = bySection.get(key);
    if (!section) {
      section = {
        name: row.discipline_name ?? GENERAL_RANKING,
        facts: row.discipline_id === null
          ? []
          : [familyLabel(row.discipline_category), aggregateLabel(row.discipline_is_aggregate_standing ?? 0)],
        correctHref: row.discipline_id === null ? null : disciplineHref(eventId, row.discipline_id),
        addHref: additionFormHref(eventId, row.discipline_id),
        entries: [],
      };
      bySection.set(key, section);
      sections.push(section);
    }
    let entry = byEntry.get(row.result_entry_id);
    if (!entry) {
      entry = {
        view: {
          placement: row.placement,
          names: '',
          scoreText: row.score_text,
          correctHref: entryHref(eventId, row.result_entry_id),
        },
        names: [],
      };
      byEntry.set(row.result_entry_id, entry);
      section.entries.push(entry.view);
    }
    entry.names.push(row.participant_display_name);
    entry.view.names = entry.names.join(' and ');
  }
  return sections;
}

function eventFacts(event: EventResultEventRow): string[] {
  const dates = event.start_date === event.end_date ? event.start_date : `${event.start_date} to ${event.end_date}`;
  return [dates, [event.city, event.region, event.country].filter(Boolean).join(', ')];
}

const ADDITION_WHAT = 'Adds a result that was left out of a competition whose results are already published.';
// The shape of the id a preview chooses for the entry it is about to add.
const ENTRY_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const CONFIRM_INSTRUCTIONS_HEADS_UP ='Nothing is written until you confirm. The correction shows on the public event page straight away, and it is recorded in the audit log with the evidence you named and the values before and after.';

export const adminEventResultService = {
  /** The finder, by part of an event's title or its start year. */
  getResultsFinderPage(rawQuery: string, opts: { errorMessage?: string } = {}): PageViewModel<AdminEventResultsFinderContent> {
    const query = typedQuery(rawQuery);
    const title = 'Event Results';
    let results: FinderResultView[] = [];
    let hasMore = false;
    let errorMessage = opts.errorMessage;
    const tooShort = query !== '' && query.length < MIN_LOOKUP_QUERY;

    if (tooShort) {
      errorMessage = `Enter at least ${MIN_LOOKUP_QUERY} characters, or a year.`;
    } else if (query !== '') {
      const year = /^\d{4}$/.test(query) ? query : null;
      const rows = eventResultCorrection.searchEvents.all(query, year, LOOKUP_LIMIT + 1) as EventResultFinderRow[];
      hasMore = rows.length > LOOKUP_LIMIT;
      results = rows.slice(0, LOOKUP_LIMIT).map((r) => ({
        title: r.title,
        facts: [r.start_date, [r.city, r.country].filter(Boolean).join(', '), r.entry_count === 1 ? '1 result' : `${r.entry_count} results`],
        resultsHref: resultsHref(r.event_id),
      }));
    }

    // A refused search has no outcome to report.
    const resultSummary = tooShort
      ? null
      : query === ''
        ? 'Search for an event by part of its name, or by the year it started.'
        : results.length === 0
          ? 'No event with published results matches that search.'
          : hasMore
            ? `More than ${LOOKUP_LIMIT} events match. Narrow the search to see the rest.`
            : results.length === 1 ? 'One event matches.' : `${results.length} events match.`;

    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_results', title,
        instructions: {
          what: 'Finds an event with published results, so you can correct them.',
          why: 'Organizers and the imported archive sometimes get results wrong, and this is where an administrator fixes them.',
          how: 'Search by part of the event name or by its year, then open the event.',
          headsUp: ['Only events whose results are public are listed. Event details such as the title and dates are not corrected here.'],
        },
      },
      content: { query, hasQuery: query !== '', results, hasResults: results.length > 0, resultSummary, errorMessage },
    };
  },

  /** One event's published results, read-only, with a correction link per result and division. */
  getEventResultsPage(eventId: string, opts: { notice?: OutcomeNoticeView | null } = {}): PageViewModel<AdminEventResultsContent> {
    const event = readCorrectableEvent(eventId);
    const rows = publicEvents.listPublicResultRowsByEventId.all(eventId) as PublicEventResultRow[];
    const title = 'Correct Event Results';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_results_event', title,
        instructions: {
          what: 'Shows this event\'s published results as the public sees them.',
          why: 'To find the result or competition that needs correcting.',
          how: 'Choose Correct beside a result to fix its placement, score, competition, a competitor\'s name or who it is credited to, or to remove it, or beside a competition to fix its sport family or whether it is an overall or club ranking. To add a result that was left out, choose Add a Result under its competition.',
          headsUp: [
            'Every correction names the published evidence for it. A person\'s word is not enough.',
            'A competitor\'s name is corrected on this result only. To correct a person\'s name everywhere, use Historical Records or their member record.',
            'A competition\'s sport family, and whether it is an overall or club ranking, decide whether its results count toward players\' career statistics.',
          ],
        },
      },
      content: {
        eventTitle: event.title,
        facts: eventFacts(event),
        publicHref: publicEventHref(event.tag_normalized),
        sections: shapeSections(eventId, rows),
        notice: opts.notice ?? null,
        finderHref: '/admin/events/results',
      },
    };
  },

  /** The entry correction form, holding the current values or what was submitted with an error. */
  getEntryCorrectionPage(
    eventId: string,
    entryId: string,
    opts: { input?: EntryCorrectionInput; reason?: string; pick?: EntryPick; errorMessage?: string } = {},
  ): PageViewModel<AdminEntryCorrectionContent> {
    const { event, entry, participants } = readEntry(eventId, entryId);
    const input = opts.input;
    const currentDivision = input?.disciplineId || entry.discipline_id || '';
    const divisions = divisionsFor(eventId, entry);
    const title = 'Correct a Result';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_result_entry', title,
        instructions: {
          what: 'Corrects one result: its placement, its score, the competition it is filed under, each competitor\'s name as shown, and the person each is credited to. Or removes it.',
          why: 'To put right a wrong placement, a misspelled name, a result credited to the wrong person, or an entry that should not be there.',
          how: 'Change what is wrong, name the published evidence, and review the correction before it is written.',
          headsUp: [
            'Tied competitors share a placement, so two results may hold the same place.',
            'A result moves only to another competition of this event that is also singles or also doubles.',
            'Changing who is credited does not change the name shown. Correct both where both are wrong.',
          ],
        },
      },
      content: {
        eventTitle: event.title,
        divisionName: entry.discipline_name ?? GENERAL_RANKING,
        formId: ENTRY_FORM_ID,
        hiddenFields: [],
        evidenceHelp: EVIDENCE_HELP,
        form: {
          reason: opts.reason ?? '',
          placement: input?.placement ?? String(entry.placement),
          scoreText: input?.scoreText ?? entry.score_text ?? '',
          names: competitorFields(
            participants.map((row) => ({ row, required: true })), entryHref(eventId, entryId), input, opts.pick ?? null,
          ),
        },
        divisionOptions: divisions.map((d) => ({
          value: d.discipline_id, label: d.name, selected: d.discipline_id === currentDivision,
        })),
        canMoveDivision: divisions.length > 1,
        previewAction: entryHref(eventId, entryId),
        submitLabel: 'Review the Correction',
        removeAction: `${entryHref(eventId, entryId)}/remove`,
        cancelHref: resultsHref(eventId),
        ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      },
    };
  },

  /** Preview an entry correction. Nothing is written. */
  previewEntryCorrection(
    eventId: string,
    entryId: string,
    input: EntryCorrectionInput,
    rawReason: string,
  ): PageViewModel<AdminEventResultConfirmContent> {
    const { event, entry, participants } = readEntry(eventId, entryId);
    const reason = requireEvidence(rawReason);
    const facts = validateEntry(eventId, entry, participants, input);
    const diff = diffEntry(eventId, entry, participants, facts);
    const title = 'Confirm: Correct the Result';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_result_confirm', title,
        instructions: { what: 'Review the correction to this result before it is written.', headsUp: [CONFIRM_INSTRUCTIONS_HEADS_UP] },
      },
      content: {
        eventTitle: event.title,
        subject: `${entry.discipline_name ?? 'General Ranking'}, placement ${entry.placement}`,
        changes: diff.changes,
        hasChanges: diff.changes.length > 0,
        noChangeMessage: diff.changes.length > 0 ? null : 'Those are the values the result already holds. Nothing would change.',
        reason,
        summary: diff.credits.length > 0
          ? 'Nobody is emailed. The result moves to the credited person\'s history and statistics, and leaves the other\'s.'
          : 'Nobody is emailed. Who the result is credited to does not change.',
        hiddenFields: entryHiddenFields(input, reason),
        confirmAction: `${entryHref(eventId, entryId)}/confirm`,
        confirmLabel: 'Yes, Correct the Result',
        cancelHref: entryHref(eventId, entryId),
      },
    };
  },

  /** Commit an entry correction, and say how it ended. */
  applyEntryCorrection(
    actorId: string,
    eventId: string,
    entryId: string,
    input: EntryCorrectionInput,
    rawReason: string,
  ): Outcome {
    const reason = requireEvidence(rawReason);
    let changed = false;

    transaction(() => {
      const { entry, participants } = readEntry(eventId, entryId);
      const facts = validateEntry(eventId, entry, participants, input);
      const diff = diffEntry(eventId, entry, participants, facts);
      if (diff.fields.length === 0) return;

      const now = new Date().toISOString();
      if (['placement', 'score_text', 'discipline_id'].some((f) => diff.fields.includes(f))) {
        eventResultCorrection.updateEntry.run(
          facts.placement, facts.scoreText, facts.disciplineId, now, actorId, entryId,
        );
      }
      for (const p of participants) {
        const name = facts.names.get(p.participant_row_id)!;
        const credit = facts.credits.get(p.participant_row_id)!;
        if (name !== p.display_name || !sameCredit(credit, currentCredit(p))) {
          eventResultCorrection.updateParticipant.run(
            name, credit.personId, credit.memberId, now, actorId, p.participant_row_id,
          );
        }
      }
      appendAuditEntry({
        actionType:    ENTRY_CORRECTED,
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'event_result_entry',
        entityId:      entryId,
        reasonText:    reason,
        metadata: {
          event_id: eventId, fields: diff.fields, before: diff.before, after: diff.after,
          ...(diff.credits.length > 0 ? { credits: diff.credits } : {}),
        },
      });
      changed = true;
    });

    const changedText = 'The result has been corrected, and the change is in the audit log.';
    if (changed) return { ending: 'advance', text: changedText };
    if (findStandingOwnAct(actorId, ENTRY_CORRECTED, ENTRY_CORRECTED, 'event_result_entry', entryId)) {
      return { ending: 'own_repeat', text: changedText };
    }
    return { ending: 'already_held', text: 'Those are the values the result already holds, so nothing changed.' };
  },

  /** The form for a result left out of a competition, empty or holding what was submitted. */
  getEntryAdditionPage(
    eventId: string,
    competition: string,
    opts: { input?: EntryCorrectionInput; reason?: string; pick?: EntryPick; errorMessage?: string } = {},
  ): PageViewModel<AdminEntryCorrectionContent> {
    const target = readAdditionTarget(eventId, competition);
    const input = opts.input;
    const title = 'Add a Result';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_result_add', title,
        instructions: {
          what: ADDITION_WHAT,
          why: 'So that everyone who competed is in the official results.',
          how: 'Enter the placement, the score if there was one, and each competitor\'s name, choose who each is credited to, and name the published evidence.',
          headsUp: ['Other placements are not renumbered.'],
        },
      },
      content: {
        eventTitle: target.event.title,
        divisionName: target.sectionName,
        formId: ENTRY_FORM_ID,
        hiddenFields: [{ name: 'competition', value: competition }],
        evidenceHelp: EVIDENCE_HELP,
        form: {
          reason: opts.reason ?? '',
          placement: input?.placement ?? '',
          scoreText: input?.scoreText ?? '',
          names: competitorFields(target.slots, additionHref(eventId), input, opts.pick ?? null),
        },
        divisionOptions: [],
        canMoveDivision: false,
        previewAction: additionHref(eventId),
        submitLabel: 'Review the Result',
        removeAction: null,
        cancelHref: resultsHref(eventId),
        ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      },
    };
  },

  /** Preview an addition, choosing the id the entry will carry. Nothing is written. */
  previewEntryAddition(
    eventId: string, competition: string, input: EntryCorrectionInput, rawReason: string,
  ): PageViewModel<AdminEventResultConfirmContent> {
    const target = readAdditionTarget(eventId, competition);
    const reason = requireEvidence(rawReason);
    const addition = validateAddition(eventId, target, input);
    const attending = eventService.listUnmarkedRegistrants(eventId, creditedMemberIds(addition));
    const title = 'Confirm: Add the Result';
    const added = (label: string, after: string | number | null): ChangeView =>
      ({ label, before: shown(null), after: shown(after) });
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_result_confirm', title,
        instructions: { what: ADDITION_WHAT, headsUp: [CONFIRM_INSTRUCTIONS_HEADS_UP] },
      },
      content: {
        eventTitle: target.event.title,
        subject: target.sectionName,
        changes: [
          added('Placement', addition.placement),
          ...(addition.scoreText === null ? [] : [added('Score', addition.scoreText)]),
          ...addition.competitors.flatMap((c) => [
            added(`Competitor ${c.order} name`, c.name),
            added(`Competitor ${c.order} credited to`, c.credit.name),
          ]),
        ],
        hasChanges: true,
        noChangeMessage: null,
        reason,
        summary: [
          ...(attending.length === 0 ? ['No competitor is emailed.'] : attending.map((a) =>
            `${a.displayName} has a confirmed registration, so they will be marked as attended. That may give them Active Player status, and they are emailed if it does.`)),
          'The event\'s organizers are emailed if attendance changes.',
        ].join(' '),
        hiddenFields: [
          { name: 'entry_id', value: randomUUID() },
          { name: 'competition', value: competition },
          ...entryHiddenFields(input, reason),
        ],
        confirmAction: `${additionHref(eventId)}/confirm`,
        confirmLabel: 'Yes, Add the Result',
        cancelHref: additionFormHref(eventId, target.disciplineId),
      },
    };
  },

  /** Commit an addition under the id its preview chose, and say how it ended. */
  applyEntryAddition(
    actorId: string, eventId: string, competition: string, rawEntryId: string,
    input: EntryCorrectionInput, rawReason: string,
  ): Outcome {
    const addedText = 'The result has been added, and the change is in the audit log.';
    const entryId = ENTRY_ID.test(rawEntryId) ? rawEntryId : randomUUID();
    readCorrectableEvent(eventId);
    return transaction((): Outcome => {
      if (eventResultCorrection.findEntry.get(entryId, eventId)) {
        return findStandingOwnAct(actorId, ENTRY_ADDED, ENTRY_REMOVED, 'event_result_entry', entryId)
          ? { ending: 'own_repeat', text: addedText }
          : { ending: 'already_held', text: 'Those are the values the result already holds, so nothing changed.' };
      }
      if (findOwnLatestAudit(actorId, ENTRY_ADDED, 'event_result_entry', entryId)) {
        return { ending: 'already_held', text: 'That result is no longer there, so nothing changed.' };
      }
      const target = readAdditionTarget(eventId, competition);
      const reason = requireEvidence(rawReason);
      const addition = validateAddition(eventId, target, input);
      const now = new Date().toISOString();
      eventResults.insertEntry.run(
        entryId, now, actorId, now, actorId, eventId, target.disciplineId, null, addition.placement, addition.scoreText,
      );
      for (const c of addition.competitors) {
        eventResults.insertParticipant.run(
          randomUUID(), now, actorId, now, actorId, entryId, c.order, c.credit.memberId, c.name, c.credit.personId,
        );
      }
      appendAuditEntry({
        actionType:    ENTRY_ADDED,
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'event_result_entry',
        entityId:      entryId,
        reasonText:    reason,
        metadata: {
          event_id: eventId,
          discipline_id: target.disciplineId,
          placement: addition.placement,
          score_text: addition.scoreText,
          competitors: addition.competitors.map((c) => ({
            order: c.order, display_name: c.name, ...creditIds(c.credit),
          })),
        },
      });
      eventService.markResultCompetitorsAttendedInTx(actorId, eventId, creditedMemberIds(addition), reason, now);
      return { ending: 'advance', text: addedText };
    });
  },

  /** Preview removing an entry. Nothing is written. */
  previewEntryRemoval(
    eventId: string, entryId: string, rawReason: string,
  ): PageViewModel<AdminEventResultConfirmContent> {
    const { event, entry, participants } = readEntry(eventId, entryId);
    const reason = requireEvidence(rawReason);
    const title = 'Confirm: Remove the Result';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_result_confirm', title,
        instructions: { what: 'Review what is removed before it is written.' },
      },
      content: {
        eventTitle: event.title,
        subject: `${entry.discipline_name ?? 'General Ranking'}, placement ${entry.placement}`,
        changes: [
          { label: participants.length === 1 ? 'Competitor' : 'Competitors',
            before: participants.map((p) => p.display_name).join(' and '), after: '(none)' },
          ...(entry.score_text ? [{ label: 'Score', before: entry.score_text, after: '(none)' }] : []),
        ],
        hasChanges: true,
        noChangeMessage: null,
        reason,
        caution: 'This takes the result off the event page and out of each competitor\'s history. It cannot be put back here.',
        summary: 'Nobody is emailed. The other results keep their placements. The audit log keeps the whole result.',
        hiddenFields: [{ name: 'reason', value: reason }],
        confirmAction: `${entryHref(eventId, entryId)}/remove/confirm`,
        confirmLabel: 'Yes, Remove the Result',
        cancelHref: entryHref(eventId, entryId),
      },
    };
  },

  /** Remove an entry and its competitors, and say how it ended. */
  applyEntryRemoval(actorId: string, eventId: string, entryId: string, rawReason: string): Outcome {
    const reason = requireEvidence(rawReason);
    const removedText = 'The result has been removed, and the audit log keeps what it said.';
    readCorrectableEvent(eventId);
    return transaction((): Outcome => {
      // The entry itself is gone after the first submit, so its audit row is
      // what tells a repeat from an id that never named a result here.
      if (!eventResultCorrection.findEntry.get(entryId, eventId)) {
        if (findStandingOwnAct(actorId, ENTRY_REMOVED, ENTRY_REMOVED, 'event_result_entry', entryId,
          { metadataKey: 'event_id', id: eventId })) {
          return { ending: 'own_repeat', text: removedText };
        }
        return { ending: 'already_held', text: 'That result is no longer there, so nothing changed.' };
      }
      const { entry, participants } = readEntry(eventId, entryId);
      eventResultCorrection.deleteEntryParticipants.run(entryId);
      eventResultCorrection.deleteEntry.run(entryId);
      appendAuditEntry({
        actionType:    ENTRY_REMOVED,
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'event_result_entry',
        entityId:      entryId,
        reasonText:    reason,
        metadata: {
          event_id: eventId,
          discipline_id: entry.discipline_id,
          placement: entry.placement,
          score_text: entry.score_text,
          competitors: participants.map((p) => ({
            order: p.participant_order, display_name: p.display_name,
            historical_person_id: p.historical_person_id, member_id: p.member_id,
          })),
        },
      });
      return { ending: 'advance', text: removedText };
    });
  },

  /** The division correction form. */
  getDisciplineCorrectionPage(
    eventId: string,
    disciplineId: string,
    opts: { input?: DisciplineCorrectionInput; reason?: string; errorMessage?: string } = {},
  ): PageViewModel<AdminDisciplineCorrectionContent> {
    const { event, discipline } = readDiscipline(eventId, disciplineId);
    const family = opts.input ? opts.input.sportFamily : (discipline.discipline_category ?? '');
    const aggregate = opts.input ? opts.input.aggregateStanding === '1' : discipline.is_aggregate_standing === 1;
    const title = 'Correct a Competition';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_result_discipline', title,
        instructions: {
          what: 'Corrects a competition\'s sport family and whether it is an overall or club ranking.',
          why: 'An overall or club ranking across several of the event\'s contests does not count toward players\' career statistics and partnerships, and a single contest does. A competition filed the wrong way miscounts them.',
          how: 'Choose the sport family and the kind of competition, name the published evidence, and review the correction before it is written.',
          headsUp: ['Only a standing across several sports may have no sport family.'],
        },
      },
      content: {
        eventTitle: event.title,
        divisionName: discipline.name,
        familyOptions: [
          ...SPORT_FAMILIES.map((f) => ({ value: f.value, label: f.label, selected: f.value === family })),
          { value: '', label: NO_FAMILY_LABEL, selected: family === '' },
        ],
        isAggregateStanding: aggregate,
        reason: opts.reason ?? '',
        evidenceHelp: EVIDENCE_HELP,
        previewAction: disciplineHref(eventId, disciplineId),
        cancelHref: resultsHref(eventId),
        ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      },
    };
  },

  /** Preview a division correction. Nothing is written. */
  previewDisciplineCorrection(
    eventId: string,
    disciplineId: string,
    input: DisciplineCorrectionInput,
    rawReason: string,
  ): PageViewModel<AdminEventResultConfirmContent> {
    const { event, discipline } = readDiscipline(eventId, disciplineId);
    const reason = requireEvidence(rawReason);
    const facts = validateDiscipline(input);
    const changes: ChangeView[] = [];
    if (facts.category !== discipline.discipline_category) {
      changes.push({ label: 'Sport family', before: familyLabel(discipline.discipline_category), after: familyLabel(facts.category) });
    }
    if (facts.aggregate !== discipline.is_aggregate_standing) {
      changes.push({ label: 'Kind', before: aggregateLabel(discipline.is_aggregate_standing), after: aggregateLabel(facts.aggregate) });
    }
    const title = 'Confirm: Correct the Competition';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_event_result_confirm', title,
        instructions: { what: 'Review the correction to this competition before it is written.', headsUp: [CONFIRM_INSTRUCTIONS_HEADS_UP] },
      },
      content: {
        eventTitle: event.title,
        subject: discipline.name,
        changes,
        hasChanges: changes.length > 0,
        noChangeMessage: changes.length > 0 ? null : 'Those are the values the competition already holds. Nothing would change.',
        reason,
        summary: 'Players\' career statistics and partnerships count the competition by its new kind from now on. Nobody is emailed.',
        hiddenFields: [
          { name: 'sport_family', value: input.sportFamily },
          { name: 'aggregate_standing', value: input.aggregateStanding },
          { name: 'reason', value: reason },
        ],
        confirmAction: `${disciplineHref(eventId, disciplineId)}/confirm`,
        confirmLabel: 'Yes, Correct the Competition',
        cancelHref: disciplineHref(eventId, disciplineId),
      },
    };
  },

  /** Commit a division correction, and say how it ended. */
  applyDisciplineCorrection(
    actorId: string,
    eventId: string,
    disciplineId: string,
    input: DisciplineCorrectionInput,
    rawReason: string,
  ): Outcome {
    const reason = requireEvidence(rawReason);
    let changed = false;

    transaction(() => {
      const { discipline } = readDiscipline(eventId, disciplineId);
      const facts = validateDiscipline(input);
      const fields: string[] = [];
      const before: Record<string, string | number | null> = {};
      const after: Record<string, string | number | null> = {};
      if (facts.category !== discipline.discipline_category) {
        fields.push('discipline_category');
        before['discipline_category'] = discipline.discipline_category;
        after['discipline_category'] = facts.category;
      }
      if (facts.aggregate !== discipline.is_aggregate_standing) {
        fields.push('is_aggregate_standing');
        before['is_aggregate_standing'] = discipline.is_aggregate_standing;
        after['is_aggregate_standing'] = facts.aggregate;
      }
      if (fields.length === 0) return;

      eventResultCorrection.updateDiscipline.run(
        facts.category, facts.aggregate, new Date().toISOString(), actorId, disciplineId,
      );
      appendAuditEntry({
        actionType:    DISCIPLINE_CORRECTED,
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'event_discipline',
        entityId:      disciplineId,
        reasonText:    reason,
        metadata:      { event_id: eventId, fields, before, after },
      });
      changed = true;
    });

    const changedText = 'The competition has been corrected, and the change is in the audit log.';
    if (changed) return { ending: 'advance', text: changedText };
    if (findStandingOwnAct(actorId, DISCIPLINE_CORRECTED, DISCIPLINE_CORRECTED, 'event_discipline', disciplineId)) {
      return { ending: 'own_repeat', text: changedText };
    }
    return { ending: 'already_held', text: 'Those are the values the competition already holds, so nothing changed.' };
  },
};
