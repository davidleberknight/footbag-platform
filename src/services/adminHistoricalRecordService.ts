/**
 * AdminHistoricalRecordService -- the administrator's surface for a historical
 * competition record, whole while nobody holds it and for its years once a
 * member does.
 *
 * Owns the lookup (also shaped for the record picker other admin forms use to
 * choose a record, and for the historical-records group of the administrator's
 * member find), matching a name in each of its curated nickname forms, and the
 * confirmation view-models for the two things an
 * administrator does to such a record directly:
 *   - recording that the person it names is recognized as deceased, or taking
 *     that back. DeceasedMarkingService owns the flag and writes it.
 *   - correcting the imported facts: the name, the country, and the first and
 *     last competition years. This service writes the correction itself.
 *
 * The correction:
 *   - takes a reason and previews before it writes. On a record a member holds it
 *     corrects the years only: the name and the country are corrected on the
 *     member, which writes both homes together, so they never disagree.
 *   - writes the record, everything the old name is carried to (personRename)
 *     and one audit row (`legacy.historical_person_corrected`, carrying every
 *     changed value before and after) in one transaction, and writes nothing
 *     when nothing changed, which the preview shows with no confirm button and
 *     a direct submission is told.
 *   - re-runs no identity matcher and touches no link. Claim matching reads the
 *     name live, so the corrected name is what the next wizard render matches.
 *
 * Persistence: reads and writes `historical_persons`, and through personRename
 * the results, consecutive-kicks records, tags and name variants that carry the
 * name; appends to `audit_entries`. No outbox.
 *
 * Why it is a surface of its own. A historical record is not a member account:
 * nobody signs in as one, it carries no contact details, and the flag on it is
 * consumed for exactly one purpose, which is to stop offering the record for
 * direct claiming. Where somebody has claimed the record, the flag belongs to
 * their member record and is set there, so this surface says so and offers no
 * control, rather than giving the same flag two homes that can disagree.
 *
 * Audience: admin only, behind the route gate; the correction re-reads that its
 * actor is an administrator before it writes.
 */
import { deceasedMarking, historicalRecordCorrection, transaction } from '../db/db';
import { assertAdministrator } from './adminActGuards';
import { deceasedMarkingService } from './deceasedMarkingService';
import { nicknameQueryVariants } from './nameVariantsService';
import { ConflictError, NotFoundError, ValidationError } from './serviceErrors';
import { appendAuditEntry, findStandingOwnAct } from './auditService';
import { canonicalCountryOrThrow, parseFirstCompetitionYearOrThrow } from './memberLocationRules';
import { locationPickers, type SelectOption } from './memberService';
import {
  applyPersonRenameInTx, personRenameAudit, personRenameLines, resolvePersonRename, type PersonRename,
} from './personRename';
import { cleanUserText } from '../lib/textSanitizer';
import { NAME_MATCH_CONVERTED, convertedLast, typedQuery } from '../lib/nameSearch';
import type { PageViewModel } from '../types/page';
import type { PickerRecord, RecordSearchOutcome } from './memberPicker';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import type { ActionEnding } from '../lib/actionOutcome';

const LOOKUP_LIMIT = 25;
const MIN_LOOKUP_QUERY = 2;
const MAX_NAME = 200;
const MAX_REASON = 500;
const CORRECTED = 'legacy.historical_person_corrected';
const CONFIRM_INSTRUCTIONS = { what: 'Review this change before it is written.' };

interface HistoricalRecordRow {
  match_rank: number;
  person_id: string;
  person_name: string;
  country: string | null;
  first_year: number | null;
  last_year: number | null;
  is_deceased: number;
  claimed_by_member_id: string | null;
  claimed_by_display_name: string | null;
  // 0 when the holder is a prospective member, who is never named on
  // an admin page and has no admin record to link.
  claimed_by_is_nameable: 0 | 1;
}

interface RecordResultView {
  personId: string;
  personName: string;
  facts: string[];
  isDeceased: boolean;
  /** Held by a member account, so the flag is set from their record instead. */
  isClaimed: boolean;
  claimedNote: string | null;
  claimedHref: string | null;
  markAction: string;
  revertAction: string;
  correctHref: string;
}

export interface AdminHistoricalRecordsContent {
  query: string;
  hasQuery: boolean;
  results: RecordResultView[];
  hasResults: boolean;
  resultSummary: string;
  hasMore: boolean;
  /** The result of the last mark or revert, carried across its redirect. */
  notice: OutcomeNoticeView | null;
  errorMessage?: string;
}

export interface AdminHistoricalRecordConfirmContent {
  personId: string;
  personName: string;
  summary: string;
  confirmAction: string;
  confirmLabel: string;
  cancelHref: string;
  /** Each changed value before and after. */
  changes: Array<{ label: string; before: string; after: string }>;
  hasChanges: boolean;
  noChangeMessage?: string | null;
  /** One sentence of caution, only on a correction that moves a hashtag. */
  caution?: string | null;
  reason?: string;
  hiddenFields?: Array<{ name: string; value: string }>;
}

/** The facts an administrator submits, as the form posts them. */
export interface HistoricalRecordCorrectionInput {
  name: string;
  country: string;
  firstYear: string;
  lastYear: string;
}

export interface AdminHistoricalRecordCorrectionContent {
  personId: string;
  personName: string;
  form: HistoricalRecordCorrectionInput;
  /** The reason as typed, on a form that comes back refused. */
  reason: string;
  countryOptions: SelectOption[];
  /** A member holds the record, so the form offers the years alone. */
  isHeld: boolean;
  /** The holder's page, which corrects the name and country. Null while nobody
   *  holds the record, or while its holder has not finished registering. */
  holderHref: string | null;
  previewAction: string;
  cancelHref: string;
  errorMessage?: string;
}

interface CorrectableRow {
  person_id: string;
  person_name: string;
  country: string | null;
  first_year: number | null;
  last_year: number | null;
  claimed_by_member_id: string | null;
  claimed_by_is_nameable: 0 | 1;
}

interface CorrectedFacts {
  person_name: string;
  country: string | null;
  first_year: number | null;
  last_year: number | null;
}

type FactField = keyof CorrectedFacts;

const FACT_FIELDS: FactField[] = ['person_name', 'country', 'first_year', 'last_year'];

const FACT_LABEL: Record<FactField, string> = {
  person_name: 'Name',
  country:     'Country',
  first_year:  'First competition year',
  last_year:   'Last competition year',
};

function yearsLabel(row: HistoricalRecordRow): string | null {
  if (!row.first_year && !row.last_year) return null;
  if (row.first_year && row.last_year && row.first_year !== row.last_year) {
    return `Competed ${row.first_year} to ${row.last_year}`;
  }
  return `Competed ${row.first_year ?? row.last_year}`;
}

function shapeRow(row: HistoricalRecordRow): RecordResultView {
  const claimed = Boolean(row.claimed_by_member_id);
  return {
    personId:   row.person_id,
    personName: row.person_name,
    facts: [row.person_id, row.country, yearsLabel(row)]
      .filter((f): f is string => Boolean(f)),
    isDeceased: row.is_deceased === 1,
    isClaimed:  claimed,
    claimedNote: claimed
      ? `Held by ${row.claimed_by_is_nameable ? row.claimed_by_display_name : row.claimed_by_member_id}, so this is recorded on their member record.`
      : null,
    claimedHref: row.claimed_by_member_id && row.claimed_by_is_nameable
      ? `/admin/members/${row.claimed_by_member_id}`
      : null,
    markAction:   `/admin/historical-records/${row.person_id}/deceased`,
    revertAction: `/admin/historical-records/${row.person_id}/deceased/revert`,
    correctHref:  correctionHref(row.person_id),
  };
}

/**
 * The records matching an administrator's query: by exact record id or old
 * account id, or by part of the name in any of its nickname forms ("David"
 * also finds a record filed as "Dave"), at most `limit`, names spelled as typed
 * first, then in name order.
 */
function searchRecords(query: string, limit: number): { results: RecordResultView[]; hasMore: boolean } {
  const { rows, hasMore } = searchRecordRows(query, limit);
  return { results: rows.map(shapeRow), hasMore };
}

/** One historical record on the administrator's member find. */
export interface MemberFindRecordView {
  name: string;
  /** This record on the historical-records lookup, where it is corrected or marked. */
  recordHref: string;
  /** The record's public page. */
  publicHref: string;
  facts: string[];
  isDeceased: boolean;
  /** The member who claimed it, or null while nobody has. */
  holderName: string | null;
  holderHref: string | null;
}

function shapeMemberFindRow(row: HistoricalRecordRow): MemberFindRecordView {
  const claimed = row.claimed_by_member_id !== null;
  const nameable = claimed && row.claimed_by_is_nameable === 1;
  return {
    name:       row.person_name,
    recordHref: `/admin/historical-records?q=${encodeURIComponent(row.person_id)}`,
    publicHref: `/history/${encodeURIComponent(row.person_id)}`,
    facts:      [row.person_id, row.country, yearsLabel(row)].filter((f): f is string => Boolean(f)),
    isDeceased: row.is_deceased === 1,
    holderName: claimed ? (nameable ? row.claimed_by_display_name : row.claimed_by_member_id) : null,
    holderHref: nameable ? `/admin/members/${row.claimed_by_member_id}` : null,
  };
}

function searchRecordRows(query: string, limit: number): { rows: HistoricalRecordRow[]; hasMore: boolean } {
  const seen = new Map<string, HistoricalRecordRow>();
  for (const [i, variant] of nicknameQueryVariants(query).entries()) {
    const rows = deceasedMarking.searchHistoricalPersons.all(
      variant, query, query, limit + 1,
    ) as HistoricalRecordRow[];
    for (const row of rows) {
      // A nickname form is not what was typed, so it ranks with the converted spellings.
      if (!seen.has(row.person_id)) {
        seen.set(row.person_id, i === 0 ? row : { ...row, match_rank: NAME_MATCH_CONVERTED });
      }
    }
  }
  const rows = [...seen.values()].sort((a, b) =>
    convertedLast(a.match_rank, b.match_rank)
    || a.person_name.localeCompare(b.person_name, undefined, { sensitivity: 'base' })
    || a.person_id.localeCompare(b.person_id));
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

function correctionHref(personId: string): string {
  return `/admin/historical-records/${personId}/correction`;
}

function readCorrectableRecord(personId: string): CorrectableRow {
  const row = historicalRecordCorrection.findRecord.get(personId) as CorrectableRow | undefined;
  if (!row) throw new NotFoundError('No historical record with that id.');
  return row;
}

function requireReason(raw: string): string {
  // Cleaned first, so markup alone is no reason and the cap counts what is stored.
  const reason = cleanUserText(raw, 'single_line', 'reason');
  if (!reason) throw new ValidationError('Enter the reason for this correction.');
  if (reason.length > MAX_REASON) {
    throw new ValidationError(`The reason must be ${MAX_REASON} characters or fewer.`);
  }
  return reason;
}

/**
 * The submitted facts, validated. A blank country or year clears it, since
 * many imported records never carried one. A country spelled as the record
 * already holds it passes unchanged, so an imported spelling the picker does
 * not list survives a correction of some other field.
 *
 * On a record a member holds only the years are taken here. The name and the
 * country are corrected on the member, which writes both homes together, so a
 * submission that would change either (a form opened before the claim) is
 * refused rather than half applied.
 */
function validateFacts(row: CorrectableRow, input: HistoricalRecordCorrectionInput): CorrectedFacts {
  const typedName = cleanUserText(input.name, 'single_line', 'name');
  const rawCountry = input.country.trim();
  const held = row.claimed_by_member_id !== null;
  if (held && ((typedName !== '' && typedName !== row.person_name)
    || (rawCountry !== '' && rawCountry !== row.country))) {
    throw new ConflictError(
      'A member holds this record, so its name and country are corrected through their member record instead.',
    );
  }
  const name = held ? row.person_name : typedName;
  if (!name) throw new ValidationError('Enter the name.');
  if (!held && name.length > MAX_NAME) {
    throw new ValidationError(`The name must be ${MAX_NAME} characters or fewer.`);
  }
  const country = held
    ? row.country
    : rawCountry === '' ? null : canonicalCountryOrThrow(rawCountry, row.country);
  const firstYear = parseFirstCompetitionYearOrThrow(input.firstYear.trim());
  const lastYear = parseFirstCompetitionYearOrThrow(input.lastYear.trim());
  if (firstYear !== null && lastYear !== null && firstYear > lastYear) {
    throw new ValidationError('The first competition year cannot be later than the last.');
  }
  return { person_name: name, country, first_year: firstYear, last_year: lastYear };
}

function changedFields(row: CorrectableRow, facts: CorrectedFacts): FactField[] {
  return FACT_FIELDS.filter((f) => row[f] !== facts[f]);
}

function shown(value: string | number | null): string {
  return value === null ? '(none)' : String(value);
}

/** What a changed name carries with it, or null when the name stands. */
function resolveRename(row: CorrectableRow, facts: CorrectedFacts): PersonRename | null {
  if (row.person_name === facts.person_name) return null;
  return resolvePersonRename({ personId: row.person_id, memberId: null }, row.person_name, facts.person_name);
}

function correctionHiddenFields(
  input: HistoricalRecordCorrectionInput,
  reason: string,
): Array<{ name: string; value: string }> {
  return [
    { name: 'name',       value: input.name },
    { name: 'country',    value: input.country },
    { name: 'first_year', value: input.firstYear },
    { name: 'last_year',  value: input.lastYear },
    { name: 'reason',     value: reason },
  ];
}

function readRecord(personId: string): { person_id: string; person_name: string; is_deceased: number } {
  const row = deceasedMarking.findHistoricalPerson.get(personId) as
    | { person_id: string; person_name: string; is_deceased: number }
    | undefined;
  if (!row) throw new NotFoundError('No historical record with that id.');
  return row;
}

/** The years a record competed, as one short span. */
function yearSpan(first: number | null, last: number | null): string | null {
  if (first === null && last === null) return null;
  if (first === null || last === null || first === last) return String(first ?? last);
  return `${first}-${last}`;
}

export const adminHistoricalRecordService = {
  /**
   * The same lookup shaped for a record picker on another admin form (a
   * link-help approval, a freestyle record's holder): by part of the name or the
   * exact old footbag.org account id, every match listed, held or not, so the
   * form that takes the record makes its own refusals rather than hiding them.
   */
  lookupRecordsForPicker(rawQuery: string, limit: number): RecordSearchOutcome {
    const query = typedQuery(rawQuery);
    if (query.length < MIN_LOOKUP_QUERY) {
      return { results: [], hasMore: false, tooShort: true, rateLimited: false, retryAfterSeconds: null };
    }
    const rows = deceasedMarking.searchHistoricalPersons.all(
      query, query, query, limit + 1,
    ) as HistoricalRecordRow[];
    return {
      results: rows.slice(0, limit).map((r) => {
        const place = [r.country, yearSpan(r.first_year, r.last_year)].filter(Boolean).join(', ');
        return { id: r.person_id, displayName: r.person_name, location: place === '' ? null : place };
      }),
      hasMore: rows.length > limit,
      tooShort: false,
      rateLimited: false,
      retryAfterSeconds: null,
    };
  },

  /** A record as a picker shows it once chosen, or null for an id no record has. */
  findRecordForPicker(personId: string): PickerRecord | null {
    if (personId === '') return null;
    const row = deceasedMarking.findHistoricalPerson.get(personId) as
      | { person_id: string; person_name: string }
      | undefined;
    return row ? { id: row.person_id, displayName: row.person_name, location: null } : null;
  },

  /**
   * The records the administrator's member find lists, matched as this
   * lookup matches, each linking to its place on this lookup and its public page.
   */
  findRecordsForMemberFind(query: string, limit: number): { results: MemberFindRecordView[]; hasMore: boolean } {
    const { rows, hasMore } = searchRecordRows(query.trim(), limit);
    return { results: rows.map(shapeMemberFindRow), hasMore };
  },

  /** The lookup, by part of the name or by the exact old footbag.org account id
   *  linked to the record. An exact record id also matches, unadvertised, so the
   *  page's own links back to one record still land on it. */
  getHistoricalRecordsPage(
    rawQuery: string,
    opts: { notice?: OutcomeNoticeView | null; errorMessage?: string } = {},
  ): PageViewModel<AdminHistoricalRecordsContent> {
    const query = typedQuery(rawQuery);
    const title = 'Historical Records';
    let results: RecordResultView[] = [];
    let hasMore = false;
    let errorMessage = opts.errorMessage;

    if (query !== '' && query.length < MIN_LOOKUP_QUERY) {
      errorMessage = `Enter at least ${MIN_LOOKUP_QUERY} letters of the name, or an old account id.`;
    } else if (query !== '') {
      ({ results, hasMore } = searchRecords(query, LOOKUP_LIMIT));
    }

    const resultSummary = query === ''
      ? 'Search for a historical competition record by name, or by its old footbag.org account id.'
      : results.length === 0
        ? 'No historical record matches that search.'
        : hasMore
          ? `More than ${LOOKUP_LIMIT} records match. Narrow the search to see the rest.`
          : results.length === 1
            ? 'One record matches.'
            : `${results.length} records match.`;

    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_historical_records', title,
        instructions: {
          what: 'Finds competitors in the results archive who have no member account.',
          why: 'To correct a mistake in an imported record, or to record that the person has died.',
          how: 'Search by name or exact record id, then choose Correct the Record or the deceased action.',
          headsUp: [
            'Nobody is emailed.',
            'On a record a member has claimed, the years are corrected here, and the name and country through that member\'s record.',
            'Recording a death stops the record being offered for claiming, and leaves the person\'s results and name published.',
          ],
        },
      },
      content: {
        query,
        hasQuery: query !== '',
        results,
        hasResults: results.length > 0,
        resultSummary,
        hasMore,
        notice: opts.notice ?? null,
        errorMessage,
      },
    };
  },

  /** Preview the change. Nothing is written. */
  previewDeceasedChange(
    personId: string,
    marking: boolean,
  ): PageViewModel<AdminHistoricalRecordConfirmContent> {
    const row = readRecord(personId);
    const title = marking
      ? 'Confirm: Record This Person as Deceased'
      : 'Confirm: Remove the Deceased Marking';

    return {
      seo:  { title, noindex: true },
      page: { sectionKey: '', pageKey: 'admin_historical_record_confirm', title, instructions: CONFIRM_INSTRUCTIONS },
      content: {
        personId:   row.person_id,
        personName: row.person_name,
        summary: marking
          ? 'This records that the person is recognized as deceased, which stops the platform '
            + 'offering their record for direct claiming. Their competition results, honors and '
            + 'name stay published exactly as they are.'
          : 'This removes the marking, so the record can be claimed directly again. Nothing else '
            + 'about the record changes.',
        changes: [{
          label:  'Deceased',
          before: row.is_deceased === 1 ? 'Yes' : 'No',
          after:  marking ? 'Yes' : 'No',
        }],
        hasChanges:    true,
        confirmAction: marking
          ? `/admin/historical-records/${row.person_id}/deceased/confirm`
          : `/admin/historical-records/${row.person_id}/deceased/revert/confirm`,
        confirmLabel: marking ? 'Yes, Record as Deceased' : 'Yes, Remove the Marking',
        cancelHref:   '/admin/historical-records',
      },
    };
  },

  /**
   * Commit the change through the service that owns the flag, and say how it
   * ended. A record already in the asked-for state is a repeat: this admin's
   * own standing change reports the first submit's success, and a state
   * someone else left reports that nothing changed.
   */
  applyDeceasedChange(
    actorId: string,
    personId: string,
    marking: boolean,
  ): { ending: Exclude<ActionEnding, 'refused'>; text: string } {
    const result = deceasedMarkingService.setHistoricalPersonDeceased(
      actorId, personId, marking,
    );
    const changedText = marking
      ? `${result.personName} is recorded as deceased, and the change is in the audit log.`
      : `The marking on ${result.personName} has been removed, and the change is in the audit log.`;
    if (result.status === 'unchanged') {
      const act = marking ? 'member.deceased_marked' : 'member.deceased_reverted';
      const reversal = marking ? 'member.deceased_reverted' : 'member.deceased_marked';
      if (findStandingOwnAct(actorId, act, reversal, 'historical_person', personId)) {
        return { ending: 'own_repeat', text: changedText };
      }
      return {
        ending: 'already_held',
        text: marking
          ? 'That record was already marked, so nothing changed.'
          : 'That record carried no marking, so nothing changed.',
      };
    }
    return { ending: 'advance', text: changedText };
  },

  /**
   * The correction form, holding the record's current facts, or the values the
   * administrator submitted when they are shown it again with an error.
   */
  getCorrectionPage(
    personId: string,
    opts: { input?: HistoricalRecordCorrectionInput; reason?: string; errorMessage?: string } = {},
  ): PageViewModel<AdminHistoricalRecordCorrectionContent> {
    const row = readCorrectableRecord(personId);
    const form = opts.input ?? {
      name:      row.person_name,
      country:   row.country ?? '',
      firstYear: row.first_year === null ? '' : String(row.first_year),
      lastYear:  row.last_year === null ? '' : String(row.last_year),
    };
    const title = 'Correct a Historical Record';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_historical_record_correction', title,
        instructions: {
          what: 'Corrects the name, country and competition years on an imported record.',
          how: 'Change what is wrong, give a reason, and review the correction before it is written.',
          headsUp: [
            'Leaving the country or a year blank clears it.',
            'A corrected name also changes the results and records that carried the old name, and can move the person\'s player hashtag. The preview says so.',
          ],
        },
      },
      content: {
        personId:       row.person_id,
        personName:     row.person_name,
        form,
        reason:         opts.reason ?? '',
        countryOptions: locationPickers(form.country, '').countryOptions,
        isHeld:         row.claimed_by_member_id !== null,
        holderHref:     row.claimed_by_member_id && row.claimed_by_is_nameable
          ? `/admin/members/${row.claimed_by_member_id}`
          : null,
        previewAction:  correctionHref(row.person_id),
        cancelHref:     `/admin/historical-records?q=${encodeURIComponent(row.person_id)}`,
        ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      },
    };
  },

  /** Preview a correction. Nothing is written. */
  previewCorrection(
    personId: string,
    input: HistoricalRecordCorrectionInput,
    rawReason: string,
  ): PageViewModel<AdminHistoricalRecordConfirmContent> {
    const row = readCorrectableRecord(personId);
    const reason = requireReason(rawReason);
    const facts = validateFacts(row, input);
    const fields = changedFields(row, facts);
    const rename = resolveRename(row, facts);
    const move = rename?.tagMove ?? null;
    const changes = fields.map((f) => ({
      label: FACT_LABEL[f], before: shown(row[f]), after: shown(facts[f]),
    }));
    if (rename) changes.push(...personRenameLines(rename));
    const held = row.claimed_by_member_id !== null;

    const title = 'Confirm: Correct the Historical Record';
    return {
      seo:  { title, noindex: true },
      page: { sectionKey: '', pageKey: 'admin_historical_record_confirm', title, instructions: CONFIRM_INSTRUCTIONS },
      content: {
        personId:   row.person_id,
        personName: row.person_name,
        summary: held
          ? 'The corrected years appear on the public history page straight away. Nobody is emailed.'
          : 'The corrected facts appear on the public history page and in results straight '
            + 'away, and a corrected name is what claim matching reads from then on. Nobody is '
            + 'emailed, because no member holds this record.',
        changes,
        hasChanges:      changes.length > 0,
        noChangeMessage: changes.length > 0
          ? null
          : 'Those are the facts the record already holds. Nothing would change.',
        caution: move
          ? `Every media item tagged ${move.oldTag} will carry ${move.newTag} instead, and the `
            + 'old hashtag stops existing.'
          : null,
        reason,
        hiddenFields:  correctionHiddenFields(input, reason),
        confirmAction: `${correctionHref(row.person_id)}/confirm`,
        confirmLabel:  'Yes, Correct the Record',
        cancelHref:    correctionHref(row.person_id),
      },
    };
  },

  /**
   * Commit a correction, and say how it ended. A submission that changes
   * nothing writes nothing. The same form sent twice by the admin whose
   * correction stands, reason included, reports the first submit's success;
   * any other submission of the facts as they are reports that nothing changed.
   */
  applyCorrection(
    actorId: string,
    personId: string,
    input: HistoricalRecordCorrectionInput,
    rawReason: string,
  ): { ending: Exclude<ActionEnding, 'refused'>; text: string } {
    const reason = requireReason(rawReason);
    let personName = '';
    let changed = false;

    transaction(() => {
      assertAdministrator(actorId);
      const row = readCorrectableRecord(personId);
      const facts = validateFacts(row, input);
      const fields = changedFields(row, facts);
      personName = facts.person_name;
      if (fields.length === 0) return;

      const rename = resolveRename(row, facts);
      const now = new Date().toISOString();
      historicalRecordCorrection.updateRecord.run(
        facts.person_name, facts.country, facts.first_year, facts.last_year, row.person_id,
      );
      if (rename) applyPersonRenameInTx(rename, actorId, now);

      const before: Record<string, string | number | null> = {};
      const after: Record<string, string | number | null> = {};
      for (const f of fields) {
        before[f] = row[f];
        after[f] = facts[f];
      }
      appendAuditEntry({
        actionType:    CORRECTED,
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'historical_person',
        entityId:      row.person_id,
        reasonText:    reason,
        metadata: {
          fields, before, after,
          ...(rename ? personRenameAudit(rename) : {}),
        },
      });
      changed = true;
    });

    const changedText = `The record for ${personName} has been corrected, and the change is in the audit log.`;
    if (changed) return { ending: 'advance', text: changedText };
    const standing = findStandingOwnAct(actorId, CORRECTED, CORRECTED, 'historical_person', personId);
    if (standing && (standing.reason_text ?? '') === reason) {
      return { ending: 'own_repeat', text: changedText };
    }
    return {
      ending: 'already_held',
      text: 'Those are the facts the record already holds, so nothing changed.',
    };
  },
};
