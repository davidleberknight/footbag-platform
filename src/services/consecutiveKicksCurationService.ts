/**
 * ConsecutiveKicksCurationService -- admin-facing curation of consecutive-kicks records.
 *
 * Owns:
 *   - The admin browse of consecutive_kicks_records, grouped by section and then
 *     record type (the `discipline` column), with a link to edit each row.
 *   - The admin edit surface for one row: rendering its editable fields and saving
 *     edits, keyed on the row's stable surrogate id (not its mutable display
 *     position).
 *   - Adding a row and removing one straight from its edit page, the removal a hard
 *     delete by that same id.
 *
 * Does not own:
 *   - The public Consecutives page that shows these records (ConsecutivesService, public and
 *     read-only).
 *
 * Write discipline: updateRow validates the submitted fields (section, subsection,
 * and record type required; the section one of the four the public page reads; score
 * and rank each empty or a whole number; a score, or a note with at least one
 * visible character; the display
 * position a unique positive whole number, checked against the other rows before
 * the write with the column's UNIQUE constraint as the backstop). Every free-text
 * field is cleaned with the shared write-time text sanitizer before those checks
 * run (single-line for names, labels and dates, multi-line for the note), and the
 * own-repeat check compares cleaned values. An edit's text field is unchanged, and
 * keeps its stored value, when the form sent back what it showed or the cleaned text
 * equals what is stored; any other text is saved and audited. The update and
 * its one audit entry commit together in a single transaction, and an unchanged
 * submit writes neither; the id is not editable. Every write path first runs the
 * pre-go-live persona guard, so a seeded
 * test persona cannot author record content in a developer checkout; in staging and
 * production the guard is a no-op and the admin remains the audit actor.
 *
 * Persistence: reads and writes consecutive_kicks_records. Appends
 * freestyle.consecutive_record.created, .updated and .deleted to audit_entries, an
 * update with each changed field's value before and after and a deletion with the
 * whole row.
 */
import { randomUUID } from 'node:crypto';
import { CONSECUTIVE_KICKS_SECTIONS, consecutiveKicksRecords, transaction } from '../db/db';
import { appendAuditEntry, findOwnLatestAudit } from './auditService';
import { auditChangesBetween } from '../lib/auditChanges';
import { ForbiddenError, NotFoundError, ValidationError } from './serviceErrors';
import { PageViewModel } from '../types/page';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import { CURATION_SUCCESS, type CurationSaveResult } from './freestyleCurationService';
import { getCuratedAuthoringAdapter, type CuratedSaveReceipt } from '../adapters/curatedAuthoringAdapter';
import { writeFileThenCommit } from './curatedSaveFlow';
import { isSeededTestPersonaMemberId } from '../lib/personaGuards';
import {
  sanitizeUserText,
  INVALID_TEXT_ENCODING_MESSAGE,
  type TextShape,
} from '../lib/textSanitizer';
import { hasVisibleCharacter, textToStore } from '../lib/recordFormText';

const CONSECUTIVE_FORM_INSTRUCTIONS = {
  what: 'Adds or edits one consecutive-kicks record.',
};

// One typed field, cleaned before its own checks run. Unreadable text is recorded
// beside the form's other field errors and reads as empty.
function cleanRowText(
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

// A pre-check rejects a duplicate display position before the insert, but two
// writers in separate processes can both pass that check and race to the same
// value; the column's unique constraint is the authoritative backstop. Map its
// violation to the same ValidationError the pre-check raises, so the losing writer
// sees the clean field message instead of an unhandled 500.
function isDuplicateKeyError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

export interface ConsecutiveBrowseRow {
  id: string;
  players: string;
  score: string;
  editHref: string;
}
export interface ConsecutiveDisciplineGroup {
  discipline: string;
  rows: ConsecutiveBrowseRow[];
}
export interface ConsecutiveSectionGroup {
  section: string;
  disciplines: ConsecutiveDisciplineGroup[];
}
export interface ConsecutiveBrowseContent {
  sections: ConsecutiveSectionGroup[];
  hasRows: boolean;
  /** The result of the action that just returned here (a delete), or null. */
  outcome: OutcomeNoticeView | null;
}

export interface ConsecutiveEditFields {
  sortOrder: string;
  section: string;
  subsection: string;
  discipline: string;
  year: string;
  rank: string;
  player1: string;
  player2: string;
  score: string;
  note: string;
  eventDate: string;
  eventName: string;
  location: string;
}

export interface ConsecutiveEditContent {
  id: string;
  isNew: boolean;
  formAction: string;
  deleteHref: string;
  fields: ConsecutiveEditFields;
  sectionOptions: { value: string; label: string; selected: boolean }[];
  backHref: string;
  saved: boolean;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
}

/** The editable fields submitted by the edit form. */
export interface ConsecutiveScalarInput {
  sortOrder?: string;
  section?: string;
  subsection?: string;
  discipline?: string;
  year?: string;
  rank?: string;
  player1?: string;
  player2?: string;
  score?: string;
  note?: string;
  eventDate?: string;
  eventName?: string;
  location?: string;
}

/** Options for re-rendering the edit page after a save or a validation failure. */
export interface ConsecutiveEditPageOptions {
  saved?: boolean;
  submitted?: ConsecutiveScalarInput;
  fieldErrors?: Record<string, string>;
}

interface ConsecutiveCurationDbRow {
  id: string;
  sort_order: number;
  section: string;
  subsection: string;
  discipline: string;
  year: string | null;
  rank: number | null;
  player_1: string | null;
  player_2: string | null;
  score: number | null;
  note: string | null;
  event_date: string | null;
  event_name: string | null;
  location: string | null;
}

// Pre-go-live guardrail, parallel to the record-curation and curated-media ones: a
// seeded test persona must never author record content in a developer checkout. A
// no-op in staging and production; the admin remains the audit actor of record.
function assertActorMayCurateFreestyle(actorMemberId: string): void {
  if (getCuratedAuthoringAdapter().writesAuthoringFiles && isSeededTestPersonaMemberId(actorMemberId)) {
    throw new ForbiddenError(
      'Consecutive-kicks records cannot be edited by a test persona in a pre-go-live developer checkout.',
    );
  }
}

function numOrEmpty(value: number | null): string {
  return value === null || value === undefined ? '' : String(value);
}

function joinPlayers(p1: string | null, p2: string | null): string {
  return [p1, p2].filter(Boolean).join(' & ');
}

const PUBLIC_SECTIONS: readonly string[] = Object.values(CONSECUTIVE_KICKS_SECTIONS);

// The section choices. A value outside the list (blank on a new row, or a refused or
// stored name the page does not read) leads them as the selected choice, so the form
// never shows a section the row does not have.
function sectionOptions(section: string): ConsecutiveEditContent['sectionOptions'] {
  const values = PUBLIC_SECTIONS.includes(section) ? PUBLIC_SECTIONS : [section, ...PUBLIC_SECTIONS];
  return values.map((v) => ({ value: v, label: v === '' ? 'Choose a section' : v, selected: v === section }));
}

export const consecutiveKicksCurationService = {
  getBrowsePage(opts: { outcome?: OutcomeNoticeView | null } = {}): PageViewModel<ConsecutiveBrowseContent> {
    const rows = consecutiveKicksRecords.listAllForCuration.all() as ConsecutiveCurationDbRow[];

    // Group by section, then by record type, preserving the sort_order ordering the
    // query already applied.
    const sections: ConsecutiveSectionGroup[] = [];
    const sectionIndex = new Map<string, ConsecutiveSectionGroup>();
    for (const r of rows) {
      let section = sectionIndex.get(r.section);
      if (!section) {
        section = { section: r.section, disciplines: [] };
        sectionIndex.set(r.section, section);
        sections.push(section);
      }
      let discipline = section.disciplines.find((d) => d.discipline === r.discipline);
      if (!discipline) {
        discipline = { discipline: r.discipline, rows: [] };
        section.disciplines.push(discipline);
      }
      discipline.rows.push({
        id:        r.id,
        players:   joinPlayers(r.player_1, r.player_2),
        score:     numOrEmpty(r.score),
        editHref:  `/admin/freestyle/consecutive-records/${r.id}/edit`,
      });
    }

    return {
      seo:  { title: 'Consecutive Kicks Records' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_consecutive_records', title: 'Consecutive Kicks Records',
        instructions: {
          what: 'Lists the consecutive-kicks records, grouped by section and record type.',
          how: 'Open a record to edit or delete it, or add a new one.',
          headsUp: [
            'Deleting a record removes it from the public records and cannot be undone.',
            'Changes are recorded in the audit log.',
          ],
        },
      },
      content: { sections, hasRows: rows.length > 0, outcome: opts.outcome ?? null },
    };
  },

  // Edit page for one row. Returns null when the id has no row (the controller maps
  // null to 404). `opts` re-renders the form after a save (saved banner) or a
  // validation failure (the admin's submitted values plus per-field errors).
  getEditPage(id: string, opts: ConsecutiveEditPageOptions = {}): PageViewModel<ConsecutiveEditContent> | null {
    const row = consecutiveKicksRecords.getForCurationById.get(id) as ConsecutiveCurationDbRow | undefined;
    if (!row) return null;

    const sub = opts.submitted;
    const fields: ConsecutiveEditFields = {
      sortOrder:  sub ? (sub.sortOrder ?? '') : String(row.sort_order),
      section:    sub ? (sub.section ?? '') : row.section,
      subsection: sub ? (sub.subsection ?? '') : row.subsection,
      discipline:   sub ? (sub.discipline ?? '') : row.discipline,
      year:       sub ? (sub.year ?? '') : (row.year ?? ''),
      rank:       sub ? (sub.rank ?? '') : numOrEmpty(row.rank),
      player1:    sub ? (sub.player1 ?? '') : (row.player_1 ?? ''),
      player2:    sub ? (sub.player2 ?? '') : (row.player_2 ?? ''),
      score:      sub ? (sub.score ?? '') : numOrEmpty(row.score),
      note:       sub ? (sub.note ?? '') : (row.note ?? ''),
      eventDate:  sub ? (sub.eventDate ?? '') : (row.event_date ?? ''),
      eventName:  sub ? (sub.eventName ?? '') : (row.event_name ?? ''),
      location:   sub ? (sub.location ?? '') : (row.location ?? ''),
    };

    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);

    return {
      seo:  { title: 'Consecutive Kicks Records' },
      page: {
        sectionKey: 'admin', pageKey: 'admin_consecutive_record_edit', title: 'Edit Consecutive-Kicks Record',
        instructions: {
          ...CONSECUTIVE_FORM_INSTRUCTIONS,
          headsUp: ['Deleting the record takes effect at once.'],
        },
      },
      content: {
        id: row.id,
        isNew: false,
        formAction: `/admin/freestyle/consecutive-records/${row.id}/edit`,
        deleteHref: `/admin/freestyle/consecutive-records/${row.id}/delete`,
        fields,
        sectionOptions: sectionOptions(fields.section),
        backHref:  '/admin/freestyle/consecutive-records',
        saved:     opts.saved === true,
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  // The blank new-row form: the same edit template with empty field values and its
  // post target pointing at the create route. `opts` re-renders the form with the
  // admin's submitted values and per-field errors on a failed create.
  getNewPage(opts: ConsecutiveEditPageOptions = {}): PageViewModel<ConsecutiveEditContent> {
    const sub = opts.submitted;
    const fields: ConsecutiveEditFields = {
      sortOrder:  sub?.sortOrder ?? '',
      section:    sub?.section ?? '',
      subsection: sub?.subsection ?? '',
      discipline:   sub?.discipline ?? '',
      year:       sub?.year ?? '',
      rank:       sub?.rank ?? '',
      player1:    sub?.player1 ?? '',
      player2:    sub?.player2 ?? '',
      score:      sub?.score ?? '',
      note:       sub?.note ?? '',
      eventDate:  sub?.eventDate ?? '',
      eventName:  sub?.eventName ?? '',
      location:   sub?.location ?? '',
    };

    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);

    return {
      seo:  { title: 'Consecutive Kicks Records' },
      page: { sectionKey: 'admin', pageKey: 'admin_consecutive_record_new', title: 'New Consecutive-Kicks Record', instructions: CONSECUTIVE_FORM_INSTRUCTIONS },
      content: {
        id: '',
        isNew: true,
        formAction: '/admin/freestyle/consecutive-records',
        deleteHref: '',
        fields,
        sectionOptions: sectionOptions(fields.section),
        backHref:  '/admin/freestyle/consecutive-records',
        saved:     false,
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  // Update one row's editable fields, then append one audit entry, in a single
  // transaction. An unchanged submit writes nothing and says so. Throws
  // NotFoundError for an unknown id and ValidationError (with per-field messages)
  // on bad input.
  updateRow(id: string, input: ConsecutiveScalarInput, actorMemberId: string): CurationSaveResult {
    assertActorMayCurateFreestyle(actorMemberId);
    const current = consecutiveKicksRecords.getForCurationById.get(id) as ConsecutiveCurationDbRow | undefined;
    if (!current) throw new NotFoundError(`No consecutive-kicks record "${id}"`);

    const cleaned = validateConsecutiveInput(input, id);
    // A field left as the form showed it keeps its stored value, even one stored
    // before cleaning existed, so an unedited field is neither rewritten nor audited.
    const v: ValidatedConsecutive = {
      ...cleaned,
      section:    textToStore(input.section, cleaned.section, current.section, 'single_line'),
      subsection: textToStore(input.subsection, cleaned.subsection, current.subsection, 'single_line'),
      discipline: textToStore(input.discipline, cleaned.discipline, current.discipline, 'single_line'),
      year:       textToStore(input.year, cleaned.year, current.year, 'single_line'),
      player1:    textToStore(input.player1, cleaned.player1, current.player_1, 'single_line'),
      player2:    textToStore(input.player2, cleaned.player2, current.player_2, 'single_line'),
      note:       textToStore(input.note, cleaned.note, current.note, 'multi_line'),
      eventDate:  textToStore(input.eventDate, cleaned.eventDate, current.event_date, 'single_line'),
      eventName:  textToStore(input.eventName, cleaned.eventName, current.event_name, 'single_line'),
      location:   textToStore(input.location, cleaned.location, current.location, 'single_line'),
    };

    const changedFields: string[] = [];
    const mark = (changed: boolean, name: string) => { if (changed) changedFields.push(name); };
    mark(v.sortOrder !== current.sort_order, 'sort_order');
    mark(v.section !== current.section, 'section');
    mark(v.subsection !== current.subsection, 'subsection');
    mark(v.discipline !== current.discipline, 'discipline');
    mark(v.year !== current.year, 'year');
    mark(v.rank !== (current.rank ?? null), 'rank');
    mark(v.player1 !== current.player_1, 'player_1');
    mark(v.player2 !== current.player_2, 'player_2');
    mark(v.score !== (current.score ?? null), 'score');
    mark(v.note !== current.note, 'note');
    mark(v.eventDate !== current.event_date, 'event_date');
    mark(v.eventName !== current.event_name, 'event_name');
    mark(v.location !== current.location, 'location');

    if (changedFields.length === 0) return { status: 'unchanged' };

    writeFileThenCommit(saveRowFile(id, v), () => transaction(() => {
      consecutiveKicksRecords.updateForCuration.run(
        v.sortOrder, v.section, v.subsection, v.discipline, v.year, v.rank,
        v.player1, v.player2, v.score, v.note, v.eventDate, v.eventName, v.location, id,
      );
      appendAuditEntry({
        actionType:    'freestyle.consecutive_record.updated',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_consecutive_record',
        entityId:      id,
        metadata:      {
          changedFields,
          changes: auditChangesBetween<string>({ ...current }, rowColumns(v), changedFields).forAudit(),
        },
      });
    }));
    return { status: 'saved' };
  },

  // Add one new row. Validates the same fields as an edit, generates the id,
  // inserts, and appends one audit entry in a single transaction. Returns the new
  // id so the controller can redirect to its edit page. Throws ValidationError
  // (with per-field messages) on bad input.
  createRow(input: ConsecutiveScalarInput, actorMemberId: string): string {
    assertActorMayCurateFreestyle(actorMemberId);
    // A repeat of this actor's own create returns the row that create made.
    const ownRowId = ownIdenticalCreatedRowId(input, actorMemberId);
    if (ownRowId !== null) return ownRowId;
    const id = randomUUID();
    const v = validateConsecutiveInput(input, id);

    try {
      writeFileThenCommit(saveRowFile(id, v), () => transaction(() => {
        consecutiveKicksRecords.insertForCuration.run(
          id, v.sortOrder, v.section, v.subsection, v.discipline, v.year, v.rank,
          v.player1, v.player2, v.score, v.note, v.eventDate, v.eventName, v.location,
        );
        appendAuditEntry({
          actionType:    'freestyle.consecutive_record.created',
          actorType:     'admin',
          actorMemberId,
          entityType:    'freestyle_consecutive_record',
          entityId:      id,
          metadata:      { sortOrder: v.sortOrder, section: v.section, discipline: v.discipline },
        });
      }));
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new ValidationError('Some fields need attention.', {
          fieldErrors: { sortOrder: `Display position ${v.sortOrder} is already used by another row.` },
        });
      }
      throw err;
    }

    return id;
  },

  // Hard delete one row by its stable id, then append one audit entry, in a single
  // transaction. The audit metadata carries the whole row, both players included,
  // so the removal is recoverable. Throws NotFoundError for an unknown id.
  deleteRow(id: string, actorMemberId: string): { ending: 'advance'; text: string } {
    assertActorMayCurateFreestyle(actorMemberId);
    const current = consecutiveKicksRecords.getForCurationById.get(id) as ConsecutiveCurationDbRow | undefined;
    if (!current) throw new NotFoundError(`No consecutive-kicks record "${id}"`);

    const removal = () => getCuratedAuthoringAdapter().saveItem('consecutive_records', id, { id, removed: true });
    writeFileThenCommit(removal, () => transaction(() => {
      consecutiveKicksRecords.deleteById.run(id);
      appendAuditEntry({
        actionType:    'freestyle.consecutive_record.deleted',
        actorType:     'admin',
        actorMemberId,
        entityType:    'freestyle_consecutive_record',
        entityId:      id,
        metadata:      { changes: auditChangesBetween(current, null, ROW_COLUMNS).forAudit() },
      });
    }));
    // The browse the delete returns to reports it, so the curator sees it took.
    return { ending: 'advance', text: CURATION_SUCCESS.recordDeleted };
  },
};

const ROW_COLUMNS = [
  'sort_order', 'section', 'subsection', 'discipline', 'year', 'rank', 'player_1',
  'player_2', 'score', 'note', 'event_date', 'event_name', 'location',
] as const;

function rowColumns(v: ReturnType<typeof validateConsecutiveInput>) {
  return {
    sort_order: v.sortOrder, section: v.section, subsection: v.subsection,
    discipline: v.discipline, year: v.year, rank: v.rank, player_1: v.player1,
    player_2: v.player2, score: v.score, note: v.note, event_date: v.eventDate,
    event_name: v.eventName, location: v.location,
  };
}

/** A row's save is the whole row, keyed by the id the loader derives for a base row. */
function saveRowFile(id: string, v: ReturnType<typeof validateConsecutiveInput>): () => CuratedSaveReceipt {
  return () => getCuratedAuthoringAdapter().saveItem('consecutive_records', id, { id, ...rowColumns(v) });
}

/**
 * The id of the row this actor's own create made at the submitted display
 * position, when every submitted field matches that row; null otherwise. A
 * different actor's row, or any different value, is not a repeat and is refused
 * by the normal create path.
 */
function ownIdenticalCreatedRowId(
  input: ConsecutiveScalarInput,
  actorMemberId: string,
): string | null {
  const sortRaw = (input.sortOrder ?? '').trim();
  if (!/^\d+$/.test(sortRaw) || parseInt(sortRaw, 10) < 1) return null;
  const holder = consecutiveKicksRecords.getIdBySortOrder.get(parseInt(sortRaw, 10)) as
    | { id: string }
    | undefined;
  if (!holder) return null;
  const ownCreate = findOwnLatestAudit(
    actorMemberId, 'freestyle.consecutive_record.created', 'freestyle_consecutive_record', holder.id,
  );
  if (!ownCreate) return null;
  let v: ValidatedConsecutive;
  try {
    v = validateConsecutiveInput(input, holder.id);
  } catch (err) {
    if (err instanceof ValidationError) return null;
    throw err;
  }
  const row = consecutiveKicksRecords.getForCurationById.get(holder.id) as {
    sort_order: number; section: string; subsection: string; discipline: string;
    year: string | null; rank: number | null; player_1: string | null; player_2: string | null;
    score: number | null; note: string | null; event_date: string | null;
    event_name: string | null; location: string | null;
  };
  const identical = row.sort_order === v.sortOrder
    && row.section === v.section
    && row.subsection === v.subsection
    && row.discipline === v.discipline
    && row.year === v.year
    && row.rank === v.rank
    && row.player_1 === v.player1
    && row.player_2 === v.player2
    && row.score === v.score
    && row.note === v.note
    && row.event_date === v.eventDate
    && row.event_name === v.eventName
    && row.location === v.location;
  return identical ? holder.id : null;
}

interface ValidatedConsecutive {
  sortOrder: number;
  section: string;
  subsection: string;
  discipline: string;
  year: string | null;
  rank: number | null;
  player1: string | null;
  player2: string | null;
  score: number | null;
  note: string | null;
  eventDate: string | null;
  eventName: string | null;
  location: string | null;
}

// Shared field-shape validation for a consecutive-kicks create or edit. `selfId` is
// the row's own id, so a display position it already holds is not counted as a
// collision against another row. Throws ValidationError with per-field messages;
// returns the normalized, typed values.
function validateConsecutiveInput(input: ConsecutiveScalarInput, selfId: string): ValidatedConsecutive {
  const fieldErrors: Record<string, string> = {};

  // Every free-text field is cleaned first, so the required checks below and the
  // own-repeat check judge what will be stored.
  const text = (raw: string | undefined, shape: TextShape, field: string): string | null => {
    const cleaned = cleanRowText(raw, shape, field, fieldErrors);
    return cleaned === '' ? null : cleaned;
  };
  const section    = text(input.section, 'single_line', 'section') ?? '';
  const subsection = text(input.subsection, 'single_line', 'subsection') ?? '';
  const discipline = text(input.discipline, 'single_line', 'discipline') ?? '';
  const year       = text(input.year, 'single_line', 'year');
  const player1    = text(input.player1, 'single_line', 'player1');
  const player2    = text(input.player2, 'single_line', 'player2');
  const note       = text(input.note, 'multi_line', 'note');
  const eventDate  = text(input.eventDate, 'single_line', 'eventDate');
  const eventName  = text(input.eventName, 'single_line', 'eventName');
  const location   = text(input.location, 'single_line', 'location');

  if (!section && !fieldErrors.section) fieldErrors.section = 'Section is required.';
  if (section && !PUBLIC_SECTIONS.includes(section)) {
    fieldErrors.section = 'Choose one of the sections the public page shows.';
  }
  if (!hasVisibleCharacter(subsection) && !fieldErrors.subsection) fieldErrors.subsection = 'Subsection is required.';
  if (!hasVisibleCharacter(discipline) && !fieldErrors.discipline) fieldErrors.discipline = 'Record type is required.';

  const sortRaw = (input.sortOrder ?? '').trim();
  let sortOrder = 0;
  if (!/^\d+$/.test(sortRaw) || parseInt(sortRaw, 10) < 1) {
    fieldErrors.sortOrder = 'Display position must be a whole number of 1 or more.';
  } else {
    sortOrder = parseInt(sortRaw, 10);
    const holder = consecutiveKicksRecords.getIdBySortOrder.get(sortOrder) as { id: string } | undefined;
    if (holder && holder.id !== selfId) {
      fieldErrors.sortOrder = `Display position ${sortOrder} is already used by another row.`;
    }
  }

  const rank = wholeOrNull(input.rank, 'rank', 'Rank', fieldErrors);
  const score = wholeOrNull(input.score, 'score', 'Score', fieldErrors);
  if (score === null && !hasVisibleCharacter(note) && !fieldErrors.score && !fieldErrors.note) {
    fieldErrors.score = 'Enter a score or a note.';
  }

  if (Object.keys(fieldErrors).length > 0) {
    throw new ValidationError('Some fields need attention.', { fieldErrors });
  }

  return {
    sortOrder,
    section,
    subsection,
    discipline,
    year,
    rank,
    player1,
    player2,
    score,
    note,
    eventDate,
    eventName,
    location,
  };
}

function wholeOrNull(
  raw: string | undefined,
  key: string,
  label: string,
  fieldErrors: Record<string, string>,
): number | null {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) {
    fieldErrors[key] = `${label} must be empty or a whole number.`;
    return null;
  }
  return parseInt(trimmed, 10);
}
