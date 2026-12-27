/**
 * FreestyleRecordCurationService -- admin-facing curation of freestyle world-record rows.
 *
 * Owns:
 *   - The admin browse of freestyle_records: listing every record regardless of
 *     confidence or superseded state (an admin curates provisional, disputed, and
 *     retired rows the public records page hides), with the resolved holder name,
 *     searchable by holder name and trick name and filterable by record type.
 *   - The admin edit surface for one record: rendering its editable fields and
 *     saving edits to the record row.
 *   - The admin new-record surface: rendering the create form and inserting a new
 *     record row with a generated id and the same field validation as an edit.
 *
 * Does not own:
 *   - The public freestyle records pages (FreestyleService is public, read-only).
 *   - The historical_persons registry (a linked person is referenced by id, never
 *     created here) or the trick dictionary.
 *   - Deleting records: an outscored record is retired by pointing its superseded-by
 *     at the record that outscores it, set earlier or later, and a questionable one
 *     is marked by its confidence rating;
 *     there is no hard delete on this surface.
 *
 * Write discipline: updateRecord validates the submitted fields (record type one of
 * the named types or a type some record holds, a source with at least one visible
 * character, at least one of a linked person id or a free
 * text name present, a linked person id references a real historical person, date
 * precision and confidence within the column's allowed values, achieved date empty or
 * a real calendar day in 1970 or later that claims no more than its precision (the
 * first of the month for month precision, the first of January for year precision),
 * adds count an integer or empty, numeric value a number or empty, and a
 * superseded-by that references a real record other than the row itself and not one
 * the row already superseded). Every
 * free-text field (holder name, trick and sort names, value text, source, video
 * timecode, notes, curator review note) is cleaned with the shared write-time text
 * sanitizer before those
 * checks run, and the own-repeat check compares cleaned values. An edit's text field
 * is unchanged, and keeps its stored value, when the form sent back what it showed or
 * the cleaned text equals what is stored; any other text is saved and audited. The
 * update and its one audit entry commit together in a single transaction, and an
 * unchanged submit writes neither; the record id is not editable. createRecord runs that same field validation, generates the new
 * record id, inserts the row, and commits with its own audit entry in one transaction.
 * Every write path first runs the pre-go-live persona guard, so a
 * seeded test persona cannot author record content in a developer checkout; in staging
 * and production the guard is a no-op and the admin remains the audit actor.
 *
 * Persistence: reads and writes freestyle_records; reads historical_persons to
 * validate and name a linked person. Appends freestyle.record.updated and
 * freestyle.record.created to audit_entries, an update with each changed field's
 * value before and after.
 */
import { randomUUID } from 'node:crypto';
import { freestyleRecords, historicalPersonLookup, transaction } from '../db/db';
import { appendAuditEntry, findOwnLatestAudit } from './auditService';
import { auditChangesBetween } from '../lib/auditChanges';
import { matchingRows, nameMatchRank } from '../lib/nameSearch';
import { ForbiddenError, NotFoundError, ValidationError } from './serviceErrors';
import { parseVideoLink } from '../lib/videoPlatforms';
import { NAMED_RECORD_TYPES, recordTypeLabel } from './freestyleRecordShaping';
import type { CurationSaveResult } from './freestyleCurationService';
import { PageViewModel } from '../types/page';
import { PICKER_LIMIT, buildRecordPicker, type MemberPickerView, type PickIntent } from './memberPicker';
import { adminHistoricalRecordService } from './adminHistoricalRecordService';
import { getCuratedAuthoringAdapter, type CuratedSaveReceipt } from '../adapters/curatedAuthoringAdapter';
import { writeFileThenCommit } from './curatedSaveFlow';
import { isSeededTestPersonaMemberId } from '../lib/personaGuards';
import {
  sanitizeUserText,
  INVALID_TEXT_ENCODING_MESSAGE,
  type TextShape,
} from '../lib/textSanitizer';
import { hasVisibleCharacter, textToStore } from '../lib/recordFormText';

interface FilterOption {
  value: string;
  label: string;
  selected: boolean;
}

export interface FreestyleRecordBrowseRow {
  id: string;
  holderName: string;
  trickName: string;
  value: string;
  statusLabel: string;
  editHref: string;
}

export interface FreestyleRecordBrowseContent {
  rows: FreestyleRecordBrowseRow[];
  hasRows: boolean;
  filters: FreestyleRecordBrowseFilters;
}

/** The browse filters an admin submits: free text plus the record-type select. */
export interface FreestyleRecordBrowseFilterInput {
  query?: string;
  recordType?: string;
}

export interface FreestyleRecordBrowseFilters {
  query: string;
  recordTypeOptions: FilterOption[];
  isFiltered: boolean;
}

export interface FreestyleRecordEditFields {
  recordType: string;
  personId: string;
  displayName: string;
  trickName: string;
  sortName: string;
  addsCount: string;
  valueNumeric: string;
  valueText: string;
  achievedDate: string;
  datePrecision: string;
  source: string;
  confidence: string;
  videoUrl: string;
  videoTimecode: string;
  notes: string;
  curatorReviewNote: string;
  supersededBy: string;
}

export interface FreestyleRecordEditContent {
  id: string;
  isNew: boolean;
  formAction: string;
  fields: FreestyleRecordEditFields;
  recordTypeOptions: FilterOption[];
  datePrecisionOptions: FilterOption[];
  confidenceOptions: FilterOption[];
  holderName: string;
  /** The form's own id, which the holder picker's controls name. */
  formId: string;
  /** The linked historical record, chosen by name rather than typed by id. */
  personPicker: MemberPickerView;
  backHref: string;
  saved: boolean;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
}

/** The editable record fields submitted by the edit form. */
export interface FreestyleRecordScalarInput {
  recordType?: string;
  personId?: string;
  displayName?: string;
  trickName?: string;
  sortName?: string;
  addsCount?: string;
  valueNumeric?: string;
  valueText?: string;
  achievedDate?: string;
  datePrecision?: string;
  source?: string;
  confidence?: string;
  videoUrl?: string;
  videoTimecode?: string;
  notes?: string;
  curatorReviewNote?: string;
  supersededBy?: string;
}

/** Options for re-rendering the edit page after a save, a validation failure,
 *  or a press of one of the holder picker's controls (its intent and search text). */
export interface RecordEditPageOptions {
  saved?: boolean;
  submitted?: FreestyleRecordScalarInput;
  fieldErrors?: Record<string, string>;
  intent?: PickIntent | null;
  query?: string;
}

const RECORD_FORM_ID = 'record-form';

/**
 * The holder field: a linked historical record, chosen by name or old account
 * id from a search on the form, or none (the record is then held by its
 * free-text display name). Returns the id the choice leaves and the picker.
 */
function holderPicker(
  formAction: string,
  submittedPersonId: string,
  opts: RecordEditPageOptions,
): { personId: string; picker: MemberPickerView } {
  const intent = opts.intent ?? null;
  let personId = submittedPersonId;
  if (intent?.kind === 'choose' && intent.key === 'person') personId = intent.memberId;
  if (intent?.kind === 'remove' && intent.key === 'person') personId = '';
  const query = opts.query ?? '';
  return {
    personId,
    picker: buildRecordPicker({
      formId: RECORD_FORM_ID, formAction,
      fieldName: 'personId', fieldKey: 'person',
      label: 'Historical record', openLabel: 'Choose Historical Record',
      searchLabel: 'Name, or an old account id',
      rowAction: { label: 'Choose', completes: false, ariaLabel: (name) => `Choose ${name}` },
      chosen: adminHistoricalRecordService.findRecordForPicker(personId),
      intent, openOnLoad: false, query, canRemove: true, notFoundHint: null,
      search: intent?.kind === 'search' && intent.key === 'person'
        ? adminHistoricalRecordService.lookupRecordsForPicker(query, PICKER_LIMIT)
        : null,
      notFoundNoun: 'record',
    }),
  };
}

interface RecordCurationDbRow {
  id: string;
  record_type: string;
  person_id: string | null;
  display_name: string | null;
  trick_name: string | null;
  sort_name: string | null;
  adds_count: number | null;
  value_numeric: number | null;
  value_text: string | null;
  achieved_date: string | null;
  date_precision: string;
  source: string;
  confidence: string;
  video_url: string | null;
  video_timecode: string | null;
  notes: string | null;
  curator_review_note: string | null;
  superseded_by: string | null;
}
interface RecordBrowseDbRow {
  id: string;
  record_type: string;
  holder_name: string | null;
  trick_name: string | null;
  value_numeric: number | null;
  confidence: string;
  superseded_by: string | null;
}

// The confidence and date-precision values the freestyle_records column CHECK
// constraints allow; the admin edit form offers exactly these.
const CONFIDENCE_VALUES = ['verified', 'probable', 'provisional', 'disputed'];
const DATE_PRECISION_VALUES = ['day', 'month', 'year', 'approximate'];
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// Footbag did not exist before 1970, so an earlier year is a placeholder rather
// than an achievement date; the public pages already show such a date as unknown.
const EARLIEST_RECORD_YEAR = 1970;
const RECORD_FORM_INSTRUCTIONS = {
  what: 'Adds or edits one freestyle world record.',
  headsUp: ['Records are never deleted. Retire a beaten one by pointing it at the record that beat it.'],
};

/**
 * Why this achieved date cannot be stored at this precision, or null when it can.
 * The date must be a real calendar day, checked by a UTC round trip so a day the
 * month does not have is refused rather than rolled into the next month. A date
 * known only to the month is stored as the first of that month and one known only
 * to the year as the first of January, so the stored day never claims more than
 * the precision does. `precision` is null when it is itself invalid, and then
 * only the date's own shape is judged.
 */
function achievedDateProblem(iso: string, precision: string | null): string | null {
  if (!ISO_DAY_RE.test(iso)) return 'Achieved date must be empty or a YYYY-MM-DD date.';
  const [year, month, day] = iso.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    return 'Achieved date is not a real calendar date.';
  }
  if (year < EARLIEST_RECORD_YEAR) {
    return `Achieved date must be in ${EARLIEST_RECORD_YEAR} or later.`;
  }
  if (precision === 'month' && day !== 1) {
    return 'A date known only to the month is entered as the first of that month (YYYY-MM-01).';
  }
  if (precision === 'year' && (month !== 1 || day !== 1)) {
    return 'A date known only to the year is entered as the first of January (YYYY-01-01).';
  }
  return null;
}

// One typed record field, cleaned before its own checks run. Unreadable text is
// recorded beside the form's other field errors and reads as empty.
function cleanRecordText(
  raw: string | undefined,
  shape: TextShape,
  field: string,
  fieldErrors: Record<string, string>,
): string {
  const result = sanitizeUserText(raw ?? '', shape);
  if (result.status === 'invalid_encoding') {
    fieldErrors[field] = INVALID_TEXT_ENCODING_MESSAGE;
    return '';
  }
  return result.text;
}

function storedRecordTypes(): string[] {
  return (freestyleRecords.listDistinctRecordTypes.all() as { record_type: string }[]).map((r) => r.record_type);
}

// Every named type together with any type a record holds, so retyping the last
// record of a type never takes that type off the form.
function allowedRecordTypes(): string[] {
  return [...new Set([...NAMED_RECORD_TYPES, ...storedRecordTypes()])].sort();
}

// A beaten record reads as superseded whatever its confidence; otherwise a doubtful
// one is named by its confidence, because the public lists leave it out.
function recordStatusLabel(row: RecordBrowseDbRow): string {
  if (row.superseded_by) return 'Superseded';
  if (row.confidence === 'disputed') return 'Disputed';
  if (row.confidence === 'provisional') return 'Provisional';
  return 'Current';
}

// Pre-go-live guardrail, parallel to the trick-curation and curated-media ones: a
// seeded test persona must never author record content where a curator write touches
// the committed pre-go-live source of truth in a developer checkout. A no-op in
// staging and production; the admin remains the audit actor of record.
function assertActorMayCurateFreestyle(actorMemberId: string): void {
  if (getCuratedAuthoringAdapter().writesAuthoringFiles && isSeededTestPersonaMemberId(actorMemberId)) {
    throw new ForbiddenError(
      'Freestyle records cannot be edited by a test persona in a pre-go-live developer checkout.',
    );
  }
}

function options(values: string[], selected: string, labelOf: (value: string) => string = (v) => v): FilterOption[] {
  return values.map((v) => ({ value: v, label: labelOf(v), selected: v === selected }));
}

function numOrEmpty(value: number | null): string {
  return value === null || value === undefined ? '' : String(value);
}

export const freestyleRecordCurationService = {
  // Browse every record, narrowed by an optional free-text match over the holder
  // name and the trick name, and by an optional record-type select. The holder
  // name matched is the resolved one, so a record linked to a historical person
  // is found by that person's registry name rather than only by the free-text
  // name the row carries. An unrecognised record type is treated as no filter,
  // so a hand-edited query string cannot empty the browse without saying why.
  getRecordBrowsePage(filter: FreestyleRecordBrowseFilterInput = {}): PageViewModel<FreestyleRecordBrowseContent> {
    const query = (filter.query ?? '').trim();
    const recordTypes = storedRecordTypes();
    const typeFilter = recordTypes.includes(filter.recordType ?? '') ? (filter.recordType as string) : '';

    const ofType = (freestyleRecords.listForCuration.all() as RecordBrowseDbRow[])
      .filter((r) => !typeFilter || r.record_type === typeFilter);
    const rows = (query
      ? matchingRows(ofType, (r) => Math.max(nameMatchRank(r.holder_name, query), nameMatchRank(r.trick_name, query)))
      : ofType)
      .map((r) => ({
        id:          r.id,
        holderName:  r.holder_name ?? '',
        trickName:   r.trick_name ?? '',
        value:       numOrEmpty(r.value_numeric),
        statusLabel: recordStatusLabel(r),
        editHref:    `/admin/freestyle/records/${r.id}/edit`,
      }));

    const recordTypeOptions: FilterOption[] = [
      { value: '', label: 'Any Record Type', selected: typeFilter === '' },
      ...recordTypes.map((t) => ({ value: t, label: recordTypeLabel(t), selected: t === typeFilter })),
    ];

    return {
      seo:  { title: 'Freestyle Records' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_freestyle_records', title: 'Freestyle Records',
        instructions: {
          what: 'Lists the freestyle world records, including the superseded and low-confidence ones the public page hides.',
          how: 'Search by holder or trick, filter by record type, then open a record to edit it, or add a new one.',
          headsUp: [
            'Records are never deleted. A beaten record is retired by pointing it at the record that beat it, and a doubtful one is marked by its confidence rating.',
            'Changes are recorded in the audit log.',
          ],
        },
      },
      content: {
        rows,
        hasRows: rows.length > 0,
        filters: {
          query,
          recordTypeOptions,
          isFiltered: query !== '' || typeFilter !== '',
        },
      },
    };
  },

  // Edit page for one record. Returns null when the id has no row (the controller
  // maps null to 404). `opts` re-renders the form after a save (saved banner) or a
  // validation failure (the admin's submitted values plus per-field errors).
  getRecordEditPage(id: string, opts: RecordEditPageOptions = {}): PageViewModel<FreestyleRecordEditContent> | null {
    const row = freestyleRecords.getForCurationById.get(id) as RecordCurationDbRow | undefined;
    if (!row) return null;

    const sub = opts.submitted;
    const fields: FreestyleRecordEditFields = {
      recordType:    sub ? (sub.recordType ?? '') : row.record_type,
      personId:      sub ? (sub.personId ?? '') : (row.person_id ?? ''),
      displayName:   sub ? (sub.displayName ?? '') : (row.display_name ?? ''),
      trickName:     sub ? (sub.trickName ?? '') : (row.trick_name ?? ''),
      sortName:      sub ? (sub.sortName ?? '') : (row.sort_name ?? ''),
      addsCount:     sub ? (sub.addsCount ?? '') : numOrEmpty(row.adds_count),
      valueNumeric:  sub ? (sub.valueNumeric ?? '') : numOrEmpty(row.value_numeric),
      valueText:     sub ? (sub.valueText ?? '') : (row.value_text ?? ''),
      achievedDate:  sub ? (sub.achievedDate ?? '') : (row.achieved_date ?? ''),
      datePrecision: sub ? (sub.datePrecision ?? '') : row.date_precision,
      source:        sub ? (sub.source ?? '') : row.source,
      confidence:    sub ? (sub.confidence ?? '') : row.confidence,
      videoUrl:      sub ? (sub.videoUrl ?? '') : (row.video_url ?? ''),
      videoTimecode: sub ? (sub.videoTimecode ?? '') : (row.video_timecode ?? ''),
      notes:         sub ? (sub.notes ?? '') : (row.notes ?? ''),
      curatorReviewNote: sub ? (sub.curatorReviewNote ?? '') : (row.curator_review_note ?? ''),
      supersededBy:  sub ? (sub.supersededBy ?? '') : (row.superseded_by ?? ''),
    };

    const holderName = row.person_id
      ? ((historicalPersonLookup.personNameById.get(row.person_id) as { person_name: string } | undefined)?.person_name ?? '')
      : (row.display_name ?? '');

    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);
    const formAction = `/admin/freestyle/records/${row.id}/edit`;
    const holder = holderPicker(formAction, fields.personId, opts);
    fields.personId = holder.personId;

    return {
      seo:  { title: 'Freestyle Records' },
      page: { sectionKey: 'admin', pageKey: 'admin_freestyle_record_edit', title: row.trick_name ?? 'Record', instructions: RECORD_FORM_INSTRUCTIONS },
      content: {
        id: row.id,
        isNew: false,
        formAction,
        fields,
        recordTypeOptions:    options(allowedRecordTypes(), fields.recordType, recordTypeLabel),
        datePrecisionOptions: options(DATE_PRECISION_VALUES, fields.datePrecision),
        confidenceOptions:    options(CONFIDENCE_VALUES, fields.confidence),
        holderName,
        formId: RECORD_FORM_ID,
        personPicker: holder.picker,
        backHref:  '/admin/freestyle/records',
        saved:     opts.saved === true,
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  // The blank new-record form: the same edit template with default field values
  // and its post target pointing at the create route. `opts` re-renders the form
  // with the admin's submitted values and per-field errors on a failed create.
  getRecordNewPage(opts: RecordEditPageOptions = {}): PageViewModel<FreestyleRecordEditContent> {
    const sub = opts.submitted;
    const recordTypes = allowedRecordTypes();
    const fields: FreestyleRecordEditFields = {
      recordType:    sub ? (sub.recordType ?? '') : (recordTypes[0] ?? ''),
      personId:      sub?.personId ?? '',
      displayName:   sub?.displayName ?? '',
      trickName:     sub?.trickName ?? '',
      sortName:      sub?.sortName ?? '',
      addsCount:     sub?.addsCount ?? '',
      valueNumeric:  sub?.valueNumeric ?? '',
      valueText:     sub?.valueText ?? '',
      achievedDate:  sub?.achievedDate ?? '',
      datePrecision: sub ? (sub.datePrecision ?? '') : 'day',
      source:        sub?.source ?? '',
      confidence:    sub ? (sub.confidence ?? '') : 'probable',
      videoUrl:      sub?.videoUrl ?? '',
      videoTimecode: sub?.videoTimecode ?? '',
      notes:         sub?.notes ?? '',
      curatorReviewNote: sub?.curatorReviewNote ?? '',
      supersededBy:  sub?.supersededBy ?? '',
    };

    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);
    const formAction = '/admin/freestyle/records';
    const holder = holderPicker(formAction, fields.personId, opts);
    fields.personId = holder.personId;

    return {
      seo:  { title: 'Freestyle Records' },
      page: { sectionKey: 'admin', pageKey: 'admin_freestyle_record_new', title: 'New Record', instructions: RECORD_FORM_INSTRUCTIONS },
      content: {
        id: '',
        isNew: true,
        formAction,
        fields,
        recordTypeOptions:    options(recordTypes, fields.recordType, recordTypeLabel),
        datePrecisionOptions: options(DATE_PRECISION_VALUES, fields.datePrecision),
        confidenceOptions:    options(CONFIDENCE_VALUES, fields.confidence),
        holderName: '',
        formId: RECORD_FORM_ID,
        personPicker: holder.picker,
        backHref:  '/admin/freestyle/records',
        saved:     false,
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  // Update one record's editable fields, then append one audit entry, in a single
  // transaction. An unchanged submit writes nothing and says so. Throws
  // NotFoundError for an unknown id and ValidationError (with per-field messages)
  // on bad input.
  updateRecord(id: string, input: FreestyleRecordScalarInput, actorMemberId: string): CurationSaveResult {
    assertActorMayCurateFreestyle(actorMemberId);
    const current = freestyleRecords.getForCurationById.get(id) as RecordCurationDbRow | undefined;
    if (!current) throw new NotFoundError(`No freestyle record "${id}"`);

    const cleaned = validateRecordInput(input, id);
    // A field left as the form showed it keeps its stored value, even one stored
    // before cleaning existed, so an unedited field is neither rewritten nor audited.
    const v: ValidatedRecord = {
      ...cleaned,
      displayName:   textToStore(input.displayName, cleaned.displayName, current.display_name, 'single_line'),
      trickName:     textToStore(input.trickName, cleaned.trickName, current.trick_name, 'single_line'),
      sortName:      textToStore(input.sortName, cleaned.sortName, current.sort_name, 'single_line'),
      valueText:     textToStore(input.valueText, cleaned.valueText, current.value_text, 'single_line'),
      achievedDate:  textToStore(input.achievedDate, cleaned.achievedDate, current.achieved_date, 'single_line'),
      source:        textToStore(input.source, cleaned.source, current.source, 'single_line'),
      videoUrl:      textToStore(input.videoUrl, cleaned.videoUrl, current.video_url, 'single_line'),
      videoTimecode: textToStore(input.videoTimecode, cleaned.videoTimecode, current.video_timecode, 'single_line'),
      notes:         textToStore(input.notes, cleaned.notes, current.notes, 'multi_line'),
      curatorReviewNote: textToStore(
        input.curatorReviewNote, cleaned.curatorReviewNote, current.curator_review_note, 'multi_line'),
    };

    const changedFields: string[] = [];
    const mark = (changed: boolean, name: string) => { if (changed) changedFields.push(name); };
    mark(v.recordType !== current.record_type, 'record_type');
    mark(v.personId !== emptyToNull(current.person_id), 'person_id');
    mark(v.displayName !== current.display_name, 'display_name');
    mark(v.trickName !== current.trick_name, 'trick_name');
    mark(v.sortName !== current.sort_name, 'sort_name');
    mark(v.addsCount !== (current.adds_count ?? null), 'adds_count');
    mark(v.valueNumeric !== (current.value_numeric ?? null), 'value_numeric');
    mark(v.valueText !== current.value_text, 'value_text');
    mark(v.achievedDate !== current.achieved_date, 'achieved_date');
    mark(v.datePrecision !== current.date_precision, 'date_precision');
    mark(v.source !== current.source, 'source');
    mark(v.confidence !== current.confidence, 'confidence');
    mark(v.videoUrl !== current.video_url, 'video_url');
    mark(v.videoTimecode !== current.video_timecode, 'video_timecode');
    mark(v.notes !== current.notes, 'notes');
    mark(v.curatorReviewNote !== current.curator_review_note, 'curator_review_note');
    mark(v.supersededBy !== emptyToNull(current.superseded_by), 'superseded_by');

    if (changedFields.length === 0) return { status: 'unchanged' };

    writeFileThenCommit(saveRecordFile(id, v), () => transaction(() => {
      freestyleRecords.updateForCuration.run(
        v.recordType, v.personId, v.displayName, v.trickName, v.sortName, v.addsCount,
        v.valueNumeric, v.valueText, v.achievedDate, v.datePrecision, v.source, v.confidence,
        v.videoUrl, v.videoTimecode, v.notes, v.curatorReviewNote, v.supersededBy, id,
      );
      appendAuditEntry({
        actionType:    'freestyle.record.updated',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_record',
        entityId:      id,
        metadata:      {
          changedFields,
          changes: auditChangesBetween<string>({ ...current }, recordColumns(v), changedFields).forAudit(),
        },
      });
    }));
    return { status: 'saved' };
  },

  // Add one new record. Validates the same fields as an edit, generates the id,
  // inserts, and appends one audit entry in a single transaction. Returns the new
  // id so the controller can redirect to its edit page. Throws ValidationError
  // (with per-field messages) on bad input.
  createRecord(input: FreestyleRecordScalarInput, actorMemberId: string): string {
    assertActorMayCurateFreestyle(actorMemberId);
    const id = randomUUID();
    const v = validateRecordInput(input, id);
    // A repeat of this actor's own create, with every field the same, returns the
    // record that create made. Another actor's identical record is not a repeat.
    const ownRecordId = ownIdenticalCreatedRecordId(v, actorMemberId);
    if (ownRecordId !== null) return ownRecordId;

    writeFileThenCommit(saveRecordFile(id, v), () => transaction(() => {
      freestyleRecords.insertForCuration.run(
        id, v.recordType, v.personId, v.displayName, v.trickName, v.sortName, v.addsCount,
        v.valueNumeric, v.valueText, v.achievedDate, v.datePrecision, v.source, v.confidence,
        v.videoUrl, v.videoTimecode, v.notes, v.curatorReviewNote, v.supersededBy,
      );
      appendAuditEntry({
        actionType:    'freestyle.record.created',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_record',
        entityId:      id,
        metadata:      { recordType: v.recordType, trickName: v.trickName, holder: v.personId ?? v.displayName },
      });
    }));

    return id;
  },
};

/** A record's save is the whole row, since a rebuild cannot rebuild every column. */
function recordColumns(v: ValidatedRecord) {
  return {
    record_type: v.recordType, person_id: v.personId, display_name: v.displayName,
    trick_name: v.trickName, sort_name: v.sortName, adds_count: v.addsCount,
    value_numeric: v.valueNumeric, value_text: v.valueText, achieved_date: v.achievedDate,
    date_precision: v.datePrecision, source: v.source, confidence: v.confidence,
    video_url: v.videoUrl, video_timecode: v.videoTimecode, notes: v.notes,
    curator_review_note: v.curatorReviewNote, superseded_by: v.supersededBy,
  };
}

function saveRecordFile(id: string, v: ValidatedRecord): () => CuratedSaveReceipt {
  return () => getCuratedAuthoringAdapter().saveItem('records', id, { id, ...recordColumns(v) });
}

/** The id of a record this actor created whose stored values equal every field of
 *  the submitted create, or null. */
function ownIdenticalCreatedRecordId(v: ValidatedRecord, actorMemberId: string): string | null {
  const matches = freestyleRecords.findIdenticalForCuration.all(
    v.recordType, v.personId, v.displayName, v.trickName, v.sortName, v.addsCount,
    v.valueNumeric, v.valueText, v.achievedDate, v.datePrecision, v.source, v.confidence,
    v.videoUrl, v.videoTimecode, v.notes, v.curatorReviewNote, v.supersededBy,
  ) as { id: string }[];
  for (const match of matches) {
    if (findOwnLatestAudit(actorMemberId, 'freestyle.record.created', 'freestyle_record', match.id)) {
      return match.id;
    }
  }
  return null;
}

interface ValidatedRecord {
  recordType: string;
  personId: string | null;
  displayName: string | null;
  trickName: string | null;
  sortName: string | null;
  addsCount: number | null;
  valueNumeric: number | null;
  valueText: string | null;
  achievedDate: string | null;
  datePrecision: string;
  source: string;
  confidence: string;
  videoUrl: string | null;
  videoTimecode: string | null;
  notes: string | null;
  curatorReviewNote: string | null;
  supersededBy: string | null;
}

// Shared field-shape validation for a record create or edit. `selfId` is the row's
// own id, so a superseded-by pointing at the row itself is rejected. Throws
// ValidationError with per-field messages; returns the normalized, typed values.
function validateRecordInput(input: FreestyleRecordScalarInput, selfId: string): ValidatedRecord {
  const fieldErrors: Record<string, string> = {};

  const recordType = (input.recordType ?? '').trim();
  if (!recordType) {
    fieldErrors.recordType = 'Record type is required.';
  } else if (!allowedRecordTypes().includes(recordType)) {
    fieldErrors.recordType = 'Record type must be one of the existing record types.';
  }

  // Every free-text field is cleaned first, so the required checks below and the
  // caller's own-repeat check judge what will be stored.
  const text = (raw: string | undefined, shape: TextShape, field: string): string | null => {
    const cleaned = cleanRecordText(raw, shape, field, fieldErrors);
    return cleaned === '' ? null : cleaned;
  };
  const source        = text(input.source, 'single_line', 'source') ?? '';
  const displayName   = text(input.displayName, 'single_line', 'displayName');
  const trickName     = text(input.trickName, 'single_line', 'trickName');
  const sortName      = text(input.sortName, 'single_line', 'sortName');
  const valueText     = text(input.valueText, 'single_line', 'valueText');
  const videoTimecode = text(input.videoTimecode, 'single_line', 'videoTimecode');
  const notes         = text(input.notes, 'multi_line', 'notes');
  const curatorReviewNote = text(input.curatorReviewNote, 'multi_line', 'curatorReviewNote');

  if (!hasVisibleCharacter(source) && !fieldErrors.source) fieldErrors.source = 'Source is required.';

  const personId = emptyToNull(input.personId);
  if (personId === null && !hasVisibleCharacter(displayName) && !fieldErrors.displayName) {
    fieldErrors.displayName = 'A record needs a linked historical record or a display name.';
  }
  if (personId !== null && !historicalPersonLookup.personNameById.get(personId)) {
    fieldErrors.personId = 'Search for the historical record by name and choose it.';
  }

  const datePrecision = (input.datePrecision ?? '').trim();
  if (!DATE_PRECISION_VALUES.includes(datePrecision)) {
    fieldErrors.datePrecision = 'Date precision must be day, month, year, or approximate.';
  }

  const achievedDate = emptyToNull(input.achievedDate);
  if (achievedDate !== null) {
    const problem = achievedDateProblem(
      achievedDate, DATE_PRECISION_VALUES.includes(datePrecision) ? datePrecision : null);
    if (problem) fieldErrors.achievedDate = problem;
  }

  const confidence = (input.confidence ?? '').trim();
  if (!CONFIDENCE_VALUES.includes(confidence)) {
    fieldErrors.confidence = 'Confidence must be verified, probable, provisional, or disputed.';
  }

  const addsRaw = (input.addsCount ?? '').trim();
  if (addsRaw !== '' && !/^\d+$/.test(addsRaw)) {
    fieldErrors.addsCount = 'Adds count must be empty or a whole number.';
  }
  const addsCount = addsRaw === '' ? null : parseInt(addsRaw, 10);

  const valueRaw = (input.valueNumeric ?? '').trim();
  if (valueRaw !== '' && !Number.isFinite(Number(valueRaw))) {
    fieldErrors.valueNumeric = 'Value must be empty or a number.';
  }
  const valueNumeric = valueRaw === '' ? null : Number(valueRaw);

  const supersededBy = emptyToNull(input.supersededBy);
  if (supersededBy !== null) {
    if (supersededBy === selfId) {
      fieldErrors.supersededBy = 'A record cannot supersede itself.';
    } else {
      const recordById = (recordId: string): RecordCurationDbRow | undefined =>
        freestyleRecords.getForCurationById.get(recordId) as RecordCurationDbRow | undefined;
      const successor = recordById(supersededBy);
      if (!successor) {
        fieldErrors.supersededBy = 'No record has that id.';
      } else {
        // Every record in a loop is superseded, so none of them would be listed.
        // Following each link once also ends on a loop already stored elsewhere.
        const followed = new Set([supersededBy]);
        let next = successor.superseded_by;
        while (next !== null && next !== selfId && !followed.has(next)) {
          followed.add(next);
          next = recordById(next)?.superseded_by ?? null;
        }
        if (next === selfId) fieldErrors.supersededBy = 'That record is already superseded by this one.';
      }
    }
  }

  const videoUrl = emptyToNull(input.videoUrl);
  if (videoUrl !== null && !parseVideoLink(videoUrl)) {
    fieldErrors.videoUrl = 'Use a YouTube, Vimeo, TikTok or Instagram link.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new ValidationError('Some fields need attention.', { fieldErrors });
  }

  return {
    recordType,
    personId,
    displayName,
    trickName,
    sortName,
    addsCount,
    valueNumeric,
    valueText,
    achievedDate,
    datePrecision,
    source,
    confidence,
    videoUrl,
    videoTimecode,
    notes,
    curatorReviewNote,
    supersededBy,
  };
}

function emptyToNull(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}
