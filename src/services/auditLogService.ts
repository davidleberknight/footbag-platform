/**
 * Admin audit-log viewer service.
 *
 * Owns: the read-and-shape surface for the admin audit-log page, its
 * periodic summary and its export over `audit_entries`. The summary takes the same filters as
 * the list, so it is the filtered view aggregated rather than a second question
 * with a scope of its own. Does not own: writing domain audit rows (that is
 * each owning service via `appendAuditEntry`), or any mutation of
 * `audit_entries` (the table is append-only; only the retention purge, owned by
 * the operations platform service, deletes rows past the seven-year window).
 *
 * A browse with no dates shows the last 90 days ending today; a member's, an
 * actor's or an entity's history keeps its whole span, dropping the dates the
 * page filled in but keeping any the reader chose. The member filter finds
 * what a member did, what was done to them and what names them; the actor
 * filter finds only what they did. Both take part of a
 * name or a login email, resolved through the administrator's member lookup,
 * and still take the exact member id the member record's link carries. The
 * entity type and id each narrow the log alone as well as together, in any
 * letter case for the type: a type alone is a browse of that type, and an id
 * alone is that id's history. The export takes a required window of
 * at most 90 days and streams every row in it. The summary counts live rows.
 * The list and the export read newest first, or oldest first when asked, so a
 * history can be followed from its start; the choice travels with the filters.
 *
 * Audience: admin only (Sensitivity 4). The page is read-only; it never edits
 * or deletes entries. Content is shown as logged: domain rows already exclude
 * secrets and personal data at write time (people are named by id; claim
 * evidence names an email only as a keyed hash), so the viewer needs no
 * read-time redaction. Nothing recorded is shortened: each changed field's old
 * and new value, and every other detail, is shown in full.
 *
 * Side effects: none. Every method is a read; reading or exporting the log
 * records nothing, because a GET changes no stored state.
 */
import {
  account,
  queryAuditLog,
  iterateAuditLog,
  countAuditLog,
  listAuditLogCategories,
  summarizeAuditLogByMonthAndCategory,
  type AuditLogFilters,
  type AuditLogQueryRow,
} from '../db/db';
import { runSqliteRead } from './sqliteRetry';
import { ValidationError } from './serviceErrors';
import { csvCell } from '../lib/csv';
import { slugInProfileAddress } from '../lib/profileAddress';
import { setFilledParams, withFilledDates, type FilledDates } from '../lib/filledDates';
import type { PageViewModel } from '../types/page';

const PAGE_SIZE = 50;
const ACTOR_TYPES = ['admin', 'member', 'system'] as const;

/**
 * The export takes a required date window of at most this many days and
 * returns every row in it. The window, not a row cap, is what keeps a file a
 * manageable size, so the file is always the complete set for its dates.
 */
const EXPORT_MAX_WINDOW_DAYS = 90;
const EXPORT_WINDOW_RULE = 'To export, choose From and To dates no more than 90 days apart.';

export interface AuditLogQuery extends FilledDates {
  memberId?: string | null;
  actorId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  actionType?: string | null;
  category?: string | null;
  actorType?: string | null;
  selfActionOnly?: boolean;
  /** Read from the first entry forward; newest first without it. */
  oldestFirst?: boolean;
  page?: number;
}

interface AuditEntryViewModel {
  occurredAtDisplay: string;
  actorType: string;
  actorLabel: string;
  actorHref: string | null;
  actionType: string;
  category: string;
  entityLabel: string;
  entityHref: string | null;
  reasonText: string | null;
  /** Everything the entry records beside its values, in full. */
  detailsText: string | null;
  /** Each changed field's old and new value, in full. */
  valueChanges: Array<{ field: string; before: string; after: string }>;
  hasValueChanges: boolean;
  dataOriginLabel: string | null;
}

export interface AuditLogContent {
  entries: AuditEntryViewModel[];
  hasEntries: boolean;
  resultSummary: string;
  total: number;
  page: number;
  prevPageHref: string | null;
  nextPageHref: string | null;
  filters: {
    member: string;
    actor: string;
    entityType: string;
    entityId: string;
    actionType: string;
    category: string;
    actorType: string;
    fromDate: string;
    toDate: string;
    /** The dates the page filled in itself, sent back so a lookup drops them. */
    filledFrom: string;
    filledTo: string;
    selfActionOnly: boolean;
    oldestFirst: boolean;
  };
  categoryOptions: string[];
  actorTypeOptions: string[];
  /** Null when the filters carry no valid export window; exportRule says why. */
  exportCsvHref: string | null;
  exportJsonHref: string | null;
  exportRule: string;
  summaryHref: string;
}

/** One month of the periodic summary: its categories and their counts. */
export interface AuditSummaryMonth {
  month: string;
  monthLabel: string;
  total: number;
  rows: Array<{ category: string; count: number }>;
}

export interface AuditLogSummaryContent {
  months: AuditSummaryMonth[];
  hasMonths: boolean;
  rangeSummary: string;
  backHref: string;
}

// Real business is unlabelled and everything else is called out, the same
// polarity the payment surfaces use for the provider's live/test flag: a
// missing or unrecognised value must never be read as real. A row written
// while production was being proven, or by a process that could not read the
// go-live marker, is labelled so a reviewer never mistakes a rehearsal for a
// member's actual history.
function dataOriginLabel(raw: string | null | undefined): string | null {
  if (raw === 'live') return null;
  return raw === 'test' ? 'Test data' : 'Unknown origin';
}

// A bare calendar date as the upper bound should include that whole day, so
// stretch it to the end of the day before the `occurred_at <=` comparison.
function expandToDate(d: string | null | undefined): string | null {
  if (!d) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T23:59:59.999Z` : d;
}

// A broad name fragment is cut off here; beyond it the administrator narrows
// the search.
const MEMBER_RESOLVE_LIMIT = 500;

/**
 * The members the filter's text names: part of a display name or a login
 * email, through the administrator's member lookup, which also takes a pasted
 * profile address. The text itself is kept as an exact id too, so the member
 * record's link to its history (which carries the id) still finds every row,
 * including a member the lookup no longer reaches.
 */
function resolveMemberIds(raw: string | null | undefined): string[] | null {
  const input = (raw ?? '').trim();
  if (input === '') return null;
  const normalized = slugInProfileAddress(input) ?? input.toLowerCase();
  const escaped = normalized.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const found = (account.findMemberIdsForAdminSearch.all(
    input, normalized, normalized, escaped, MEMBER_RESOLVE_LIMIT,
  ) as Array<{ id: string }>).map((r) => r.id);
  return [...new Set([input, ...found])];
}

function normalize(q: AuditLogQuery): { filters: AuditLogFilters; page: number } {
  const page = q.page && q.page > 0 ? Math.floor(q.page) : 1;
  return {
    page,
    filters: {
      memberIds: resolveMemberIds(q.memberId),
      actorIds: resolveMemberIds(q.actorId),
      // Every type is stored in lower case.
      entityType: q.entityType?.toLowerCase() || null,
      entityId: q.entityId || null,
      actionType: q.actionType || null,
      category: q.category || null,
      actorType: q.actorType || null,
      fromDate: q.fromDate || null,
      toDate: expandToDate(q.toDate),
      selfActionOnly: Boolean(q.selfActionOnly),
      oldestFirst: Boolean(q.oldestFirst),
    },
  };
}

function filterParams(q: AuditLogQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (q.memberId) p.set('member', q.memberId);
  if (q.actorId) p.set('q', q.actorId);
  if (q.entityType) p.set('entityType', q.entityType);
  if (q.entityId) p.set('entityId', q.entityId);
  if (q.actionType) p.set('actionType', q.actionType);
  if (q.category) p.set('category', q.category);
  if (q.actorType) p.set('actorType', q.actorType);
  if (q.fromDate) p.set('from', q.fromDate);
  if (q.toDate) p.set('to', q.toDate);
  if (q.selfActionOnly) p.set('self', '1');
  if (q.oldestFirst) p.set('order', 'oldest');
  return p;
}

function hrefFor(q: AuditLogQuery, page: number): string {
  const p = filterParams(q);
  setFilledParams(p, q);
  if (page > 1) p.set('page', String(page));
  const qs = p.toString();
  return qs ? `/admin/audit-log?${qs}` : '/admin/audit-log';
}

// A browse of the log with no dates chosen shows the most recent window, ending
// today so the latest rows are always in it, with the dates filled into the
// form so the reader sees what they are looking at; it is also the window the
// export takes. A member's, an actor's or an entity's history is a lookup, not a
// browse, and keeps its whole span unless the reader narrows it. An entity type
// with no id names no one entity, so it is still a browse.
function withDefaultWindow(q: AuditLogQuery, nowMs: number): AuditLogQuery {
  return withFilledDates(q, Boolean(q.memberId || q.actorId || q.entityId), {
    from: new Date(nowMs - EXPORT_MAX_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10),
    to: new Date(nowMs).toISOString().slice(0, 10),
  });
}

function exportHref(q: AuditLogQuery, format: 'csv' | 'json'): string | null {
  if (!exportWindowValid(q)) return null;
  const p = filterParams(q);
  p.set('format', format);
  return `/admin/audit-log/export?${p.toString()}`;
}

const DAY_MS = 86_400_000;

function calendarDate(d: string | null | undefined): number | null {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const ms = Date.parse(`${d}T00:00:00.000Z`);
  return Number.isNaN(ms) ? null : ms;
}

// Both dates given, in order, and no more than the maximum window apart.
function exportWindowValid(q: AuditLogQuery): boolean {
  const from = calendarDate(q.fromDate);
  const to = calendarDate(q.toDate);
  return from !== null && to !== null && to >= from && (to - from) / DAY_MS <= EXPORT_MAX_WINDOW_DAYS;
}

/**
 * The link to an entity's audit history in the viewer: the rows on it and the
 * rows on related entities that name it.
 */
export function auditHistoryHref(entityType: string, entityId: string): string {
  const p = new URLSearchParams({ entityType, entityId });
  return `/admin/audit-log?${p.toString()}`;
}

function summaryHref(q: AuditLogQuery): string {
  const qs = filterParams(q).toString();
  return qs ? `/admin/audit-log/summary?${qs}` : '/admin/audit-log/summary';
}

/** How many months the summary covers when the reader named no range. */
const SUMMARY_DEFAULT_MONTHS = 12;

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** '2026-08' as 'August 2026'. Unparseable input is shown as it was stored. */
function monthLabel(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  const name = MONTH_NAMES[Number(m[2]) - 1];
  return name ? `${name} ${m[1]}` : month;
}

/**
 * The start of the window when the reader named no dates. Without one the
 * summary would grow a row per month forever and the recent months, which are
 * the ones anyone is reporting on, would sink down the page.
 */
function defaultSummaryFrom(nowMs: number): string {
  const d = new Date(nowMs);
  d.setUTCDate(1);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCMonth(d.getUTCMonth() - (SUMMARY_DEFAULT_MONTHS - 1));
  return d.toISOString();
}

function actorLabel(row: AuditLogQueryRow): string {
  if (row.actor_type === 'system') return '(system)';
  if (row.actor_display_name) return row.actor_display_name;
  return row.actor_member_id ?? '(unknown)';
}

function entityLabel(row: AuditLogQueryRow): string {
  if (row.entity_type === 'member') return row.entity_display_name ?? row.entity_id;
  return `${row.entity_type}:${row.entity_id}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function shownValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '(none)';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/**
 * An entry's metadata split into the values it changed and everything else.
 * Values are written in two shapes: one object per field holding its before
 * and after, or a before object and an after object keyed by field. Neither is
 * ever shortened: an administrator restores a wrong edit from what is shown.
 */
function shapeMetadata(json: string): Pick<AuditEntryViewModel, 'detailsText' | 'valueChanges'> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json || '{}');
  } catch {
    return { detailsText: null, valueChanges: [] };
  }
  if (!isRecord(parsed)) return { detailsText: null, valueChanges: [] };
  const { changes, before, after, fields, ...rest } = parsed;
  const valueChanges: AuditEntryViewModel['valueChanges'] = [];
  const add = (field: string, was: unknown, now: unknown): void => {
    valueChanges.push({ field, before: shownValue(was), after: shownValue(now) });
  };

  if (isRecord(changes)
    && Object.values(changes).every((c) => isRecord(c) && 'before' in c && 'after' in c)) {
    for (const [field, c] of Object.entries(changes as Record<string, { before: unknown; after: unknown }>)) {
      add(field, c.before, c.after);
    }
  } else if (changes !== undefined) {
    rest.changes = changes;
  }
  if (isRecord(before) && isRecord(after)) {
    // The list of changed fields that comes with this shape repeats the keys.
    for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) add(field, before[field], after[field]);
  } else {
    for (const [key, value] of Object.entries({ fields, before, after })) if (value !== undefined) rest[key] = value;
  }

  const details = Object.entries(rest)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' ');
  return { detailsText: details === '' ? null : details, valueChanges };
}

function shapeRow(row: AuditLogQueryRow): AuditEntryViewModel {
  const metadata = shapeMetadata(row.metadata_json);
  return {
    // Stored timestamps are UTC. The ledger's purpose is establishing a
    // sequence, so the zone is on the face of the figure rather than assumed.
    occurredAtDisplay: `${row.occurred_at.slice(0, 19).replace('T', ' ')} UTC`,
    actorType: row.actor_type,
    actorLabel: actorLabel(row),
    actorHref: row.actor_slug ? `/members/${row.actor_slug}` : null,
    actionType: row.action_type,
    category: row.category,
    entityLabel: entityLabel(row),
    entityHref: row.entity_type === 'member' && row.entity_slug ? `/members/${row.entity_slug}` : null,
    reasonText: row.reason_text,
    ...metadata,
    hasValueChanges: metadata.valueChanges.length > 0,
    dataOriginLabel: dataOriginLabel(row.data_origin),
  };
}

export const auditLogService = {
  // A contended database renders the standard temporarily-unavailable page
  // rather than falling to the generic handler, which shows the same page under
  // a 500.
  getAuditLogPage(q: AuditLogQuery): PageViewModel<AuditLogContent> {
    return runSqliteRead('admin audit log page', () => this.readAuditLogPage(q));
  },

  readAuditLogPage(requested: AuditLogQuery): PageViewModel<AuditLogContent> {
    const q = withDefaultWindow(requested, Date.now());
    const { filters, page } = normalize(q);
    const total = countAuditLog(filters);
    const offset = (page - 1) * PAGE_SIZE;
    const rows = queryAuditLog(filters, PAGE_SIZE, offset);
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

    const firstShown = total === 0 ? 0 : offset + 1;
    const lastShown = offset + rows.length;
    const resultSummary = total === 0
      ? 'No matching audit entries.'
      : `Showing ${firstShown} to ${lastShown} of ${total} entr${total === 1 ? 'y' : 'ies'}.`;

    return {
      seo: { title: 'Audit Log', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_audit_log', title: 'Audit Log',
        instructions: {
          what: 'Searches the record of every significant change on the platform: who did what, when, and why.',
          why: 'To investigate a member\'s complaint, or to confirm an action was recorded as it should be.',
          how: 'Filter by category, action, member or dates. With no dates and no member, actor or entity id filter it shows the last 90 days. The history of a member, an actor or an entity shows all of it. Export a window of up to 90 days as a CSV or JSON file, or open the monthly summary.',
          headsUp: ['Entries cannot be edited or deleted here. The platform removes them only after seven years.'],
        },
      },
      content: {
        entries: rows.map(shapeRow),
        hasEntries: rows.length > 0,
        resultSummary,
        total,
        page,
        prevPageHref: page > 1 ? hrefFor(q, page - 1) : null,
        nextPageHref: page < totalPages ? hrefFor(q, page + 1) : null,
        filters: {
          member: q.memberId ?? '',
          actor: q.actorId ?? '',
          entityType: q.entityType ?? '',
          entityId: q.entityId ?? '',
          actionType: q.actionType ?? '',
          category: q.category ?? '',
          actorType: q.actorType ?? '',
          fromDate: q.fromDate ?? '',
          toDate: q.toDate ?? '',
          filledFrom: q.filledFrom ?? '',
          filledTo: q.filledTo ?? '',
          selfActionOnly: Boolean(q.selfActionOnly),
          oldestFirst: Boolean(q.oldestFirst),
        },
        categoryOptions: listAuditLogCategories(),
        actorTypeOptions: [...ACTOR_TYPES],
        exportCsvHref: exportHref(q, 'csv'),
        exportJsonHref: exportHref(q, 'json'),
        exportRule: EXPORT_WINDOW_RULE,
        summaryHref: summaryHref(q),
      },
    };
  },

  /**
   * The periodic summary the audit story asks for: counts per category per
   * month. It takes the same filters as the list, so it is the filtered view
   * aggregated rather than a second, differently-scoped question, and a reader
   * who narrowed the list can carry that narrowing straight into the summary.
   */
  getAuditLogSummaryPage(q: AuditLogQuery): PageViewModel<AuditLogSummaryContent> {
    return runSqliteRead('admin audit log summary page', () => this.readAuditLogSummaryPage(q));
  },

  readAuditLogSummaryPage(q: AuditLogQuery): PageViewModel<AuditLogSummaryContent> {
    const { filters } = normalize(q);
    // A To date alone sets the end of the window, and the default span runs
    // back from it rather than from today, so a past period is never clipped
    // or emptied. Rehearsal and unknown-origin rows are left out: a summary of
    // activity reports real activity.
    const windowEnd = filters.toDate ? Date.parse(filters.toDate) : Date.now();
    const windowed: AuditLogFilters = {
      ...filters,
      liveOnly: true,
      fromDate: filters.fromDate ?? defaultSummaryFrom(Number.isNaN(windowEnd) ? Date.now() : windowEnd),
    };
    const rows = summarizeAuditLogByMonthAndCategory(windowed);

    const byMonth = new Map<string, AuditSummaryMonth>();
    for (const r of rows) {
      const entry = byMonth.get(r.month) ?? {
        month: r.month,
        monthLabel: monthLabel(r.month),
        total: 0,
        rows: [],
      };
      entry.rows.push({ category: r.category, count: r.n });
      entry.total += r.n;
      byMonth.set(r.month, entry);
    }
    const months = [...byMonth.values()];

    return {
      seo: { title: 'Audit Summary', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_audit_summary', title: 'Audit Summary',
        instructions: {
          what: 'Monthly counts of audit entries by category, for the filters you chose.',
          how: 'With no dates it covers the last 12 months.',
        },
      },
      content: {
        months,
        hasMonths: months.length > 0,
        rangeSummary: filters.fromDate === null && filters.toDate === null
          ? `Counts per category for the last ${SUMMARY_DEFAULT_MONTHS} months.`
          : 'Counts per category over the dates you selected.',
        backHref: hrefFor(q, 1),
      },
    };
  },

  /**
   * Every row of the filtered set inside its required date window, as CSV or
   * JSON for incident handoff, produced a piece at a time so the caller can
   * stream it. Refuses a missing, reversed or over-long window. CSV follows
   * RFC 4180: a header row, then one record per row, CRLF line endings. JSON is
   * a bare array of entries.
   */
  getAuditLogExport(
    q: AuditLogQuery,
    format: 'csv' | 'json',
  ): { contentType: string; filename: string; chunks: Iterable<string> } {
    if (!exportWindowValid(q)) {
      throw new ValidationError(EXPORT_WINDOW_RULE);
    }
    const { filters } = normalize(q);
    if (format === 'json') {
      return {
        contentType: 'application/json',
        filename: 'audit-log.json',
        chunks: jsonChunks(iterateAuditLog(filters)),
      };
    }
    return {
      contentType: 'text/csv',
      filename: 'audit-log.csv',
      chunks: csvChunks(iterateAuditLog(filters)),
    };
  },
};

const CSV_HEADER = [
  'occurred_at', 'actor_type', 'actor_member_id', 'actor_name', 'action_type',
  'category', 'entity_type', 'entity_id', 'entity_name', 'reason_text', 'metadata_json',
  'data_origin',
];

function* csvChunks(rows: Iterable<AuditLogQueryRow>): Generator<string> {
  yield `${CSV_HEADER.join(',')}\r\n`;
  for (const r of rows) {
    yield `${[
      r.occurred_at, r.actor_type, r.actor_member_id, r.actor_display_name, r.action_type,
      r.category, r.entity_type, r.entity_id, r.entity_display_name, r.reason_text, r.metadata_json,
      r.data_origin,
    ].map(csvCell).join(',')}\r\n`;
  }
}

function* jsonChunks(rows: Iterable<AuditLogQueryRow>): Generator<string> {
  yield '[';
  let first = true;
  for (const r of rows) {
    yield `${first ? '' : ','}\n${JSON.stringify(r)}`;
    first = false;
  }
  yield '\n]\n';
}
