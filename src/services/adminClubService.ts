/**
 * AdminClubService -- the administrator's club-management surface.
 *
 * Owns the club lookup, the per-club record, the confirmation view-models for
 * every correction reached from that record, the pages that combine two records
 * of one club, and the one that names an old record whose promotion was
 * refused. Writes nothing itself: each change is resolved and validated here, previewed with nothing written,
 * and committed by ClubService, which owns the club row and the hashtag that is
 * its address. Keeping the writes there is what stops this surface becoming a
 * second home for club rules, and it is why a correction made here obeys the
 * same field rules a co-leader's own edit obeys.
 *
 * Audience: admin only. A club carries no personal data of its own, so the
 * record is not a privacy surface; the route gate still stands in front of it,
 * because everything it offers is a write on somebody else's club. A correction
 * of a club's details or hashtag asks again, at the write, whether the actor is
 * still an administrator.
 *
 * A refused correction brings the record back with that form open and holding
 * everything typed. The record lists as co-leaders exactly the people a
 * correction is emailed to.
 *
 * The lookup reads every club rather than a public listing view, because the
 * record exists to reach exactly the clubs those listings exclude: an inactive
 * club whose details are wrong, and an archived one whose name or location is
 * still read from the history it left behind.
 *
 * Reading a record writes nothing. Each correction writes one audit row and
 * one notice to the club's current co-leaders through ClubService; combining
 * writes one audit row and one notice to each member moved.
 */
import { clubs, clubLeaders, legacyClubCandidates, type LegacyClubCandidateRow } from '../db/db';
import {
  clubRecordToken, duplicateSideView, promotionRegionPrompt, readClubRecordToken, type DuplicateSideView,
} from './clubCleanupService';
import type { ActionEnding } from '../lib/actionOutcome';
import {
  clubService,
  shapeClubMatches,
  storedKickTimes,
  type CombineCounts,
  type ClubMatchList,
  type ClubFieldChange,
  type ClubWriteActor,
} from './clubService';
import {
  PossibleDuplicateError, findPossibleDuplicates,
  type DuplicateSide, type IndistinctClubError, type PossibleDuplicate,
} from './clubDuplicates';
import { assertAdministrator } from './adminActGuards';
import { NotFoundError, ValidationError } from './serviceErrors';
import { auditHistoryHref } from './auditLogService';
import { optionalReason } from '../lib/textSanitizer';
import { typedQuery } from '../lib/nameSearch';
import {
  kickTimesFormView, kickTimesFrom, kickTimesHiddenFields, type KickTimesFormView, type KickTimesInput,
} from '../lib/kickTimesForm';
import { kickDaysPhrase, kickTimesPhrase } from '../lib/placeTime';
import { formatDateDisplay } from './dateFormat';
import { countrySlug, openingCountrySlug } from './countryUtils';
import { stripStandardPrefix } from './typedTokenRules';
import type { PageViewModel } from '../types/page';
import type { OutcomeTone } from '../lib/outcomeNotice';

const LOOKUP_LIMIT = 25;
const MIN_LOOKUP_QUERY = 2;
const MAX_REASON = 500;
const OLD_RECORD_LABEL = 'Old record, not listed yet';
/** Told when an item was settled between the page being drawn and the button being pressed. */
export const SETTLED_FIRST_MESSAGE = 'Nothing changed: another administrator resolved this item first.';

/**
 * What a committed correction did, carried across the redirect as a short code
 * rather than a sentence: the wording belongs to this service, and a cookie is
 * no place to keep prose.
 */
export type ClubCorrectionOutcome =
  | 'content_corrected'
  | 'content_corrected_no_co_leader'
  | 'content_unchanged'
  | 'hashtag_corrected'
  | 'hashtag_unchanged';

// A correction that landed and a correction that found nothing to change are
// different events, and painting both in the same green tells the administrator
// they caused a change where none happened.
const OUTCOME_NOTICE: Record<ClubCorrectionOutcome, [OutcomeTone, string]> = {
  content_corrected:
    ['ok', "The club's details have been corrected, every changed value is recorded in the audit log, and its co-leaders have been told."],
  content_corrected_no_co_leader:
    ['ok', "The club's details have been corrected, and every changed value is recorded in the audit log. The club has no co-leader to tell."],
  content_unchanged: ['info', 'Those are the details the club already held, so nothing changed.'],
  hashtag_corrected:
    ['ok', "The hashtag has moved and every photo already carrying it moved with it, so the club's gallery still resolves. The old address no longer works."],
  hashtag_unchanged: ['info', 'That is the hashtag the club already held, so nothing changed.'],
};

function isClubCorrectionOutcome(value: string): value is ClubCorrectionOutcome {
  return Object.prototype.hasOwnProperty.call(OUTCOME_NOTICE, value);
}

/** The club row this surface reads, flat as the statement returns it. */
interface AdminClubRow {
  id: string;
  name: string;
  description: string | null;
  city: string;
  region: string | null;
  country: string;
  external_url: string | null;
  external_url_validated_at: string | null;
  external_url_quarantine_reason: string | null;
  kick_days: string | null;
  kick_time: string | null;
  kick_place: string | null;
  time_zone: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  tag_normalized: string;
  tag_display: string;
}

interface FactRow {
  label: string;
  value: string;
}

interface ChangeRow {
  label: string;
  before: string;
  after: string;
}

interface HiddenField {
  name: string;
  value: string;
}

interface LookupResultView {
  clubId: string;
  name: string;
  recordHref: string;
  facts: string[];
  badges: string[];
}

export interface AdminClubLookupContent {
  query: string;
  hasQuery: boolean;
  results: LookupResultView[];
  hasResults: boolean;
  resultSummary: string;
  /** The result cap was reached, so the set shown is not the whole match. */
  hasMore: boolean;
  errorMessage?: string;
}

export interface AdminClubRecordContent {
  clubId: string;
  name: string;
  hashtagLabel: string;
  /** Null once the club is archived, because an archived club has no public page. */
  publicHref: string | null;
  /** The club's history in the audit log: rows on it and on what names it. */
  auditHistoryHref: string;
  /**
   * The identifying strip under the hero: which club this is and what state it
   * is in, before the administrator reads anything else or acts on anything.
   */
  identifyingFacts: string[];
  stateLabels: string[];
  details: FactRow[];
  leaders: Array<{ displayName: string; roleLabel: string; recordHref: string }>;
  hasLeaders: boolean;
  /** What the club holds, or for the form just refused, what was typed. */
  form: {
    name: string;
    description: string;
    city: string;
    region: string;
    country: string;
    externalUrl: string;
    kick: KickTimesFormView;
    /** Without the '#club_' and country the platform owns, which do not move. */
    hashtagSlug: string;
    contentReason: string;
    hashtagReason: string;
    /** The form just refused is drawn open, with its values in view. */
    contentOpen: boolean;
    hashtagOpen: boolean;
  };
  /** The fixed part in front of the hashtag field: '#club_' and the club's country. */
  hashtagPrefix: string;
  hashtagCountryToken: string;
  contentAction: string;
  hashtagAction: string;
  /** Null once the club is archived, when nothing more can be done with it. */
  combineHref: string | null;
  /** Named for where each one goes, since all of them leave this record. */
  elsewhereLinks: Array<{ label: string; href: string }>;
  errorMessage?: string;
  /** The club already holding a refused name, linked so it can be opened. */
  errorMatches?: ClubMatchList;
}

/** A refused correction: which form it was, and its fields by their form names.
 *  A field that arrived unreadable is absent and shows the stored value. */
export interface RefusedCorrection {
  form: 'content' | 'hashtag';
  values: Partial<Record<string, string>>;
}

export interface AdminClubConfirmContent {
  clubId: string;
  name: string;
  hashtagLabel: string;
  summary: string;
  changes: ChangeRow[];
  hasChanges: boolean;
  noChangeMessage: string | null;
  /**
   * One sentence of caution, present only on a correction that cannot be taken
   * back by repeating it. A band on every confirmation is a band an
   * administrator stops reading, and then it is worth nothing on the one that
   * needs it.
   */
  caution?: string;
  /** Records the corrected name or place may duplicate, read before saving. */
  duplicates?: ClubMatchList;
  /** What combining moves, counted by a rehearsal of the same writes. */
  moves?: FactRow[];
  /** Null when none was given; the page then leaves its line out. */
  reason: string | null;
  hiddenFields: HiddenField[];
  confirmAction: string;
  confirmLabel: string;
  cancelHref: string;
}

/** A record offered on the combine page, with the form value that keeps it. */
interface CombineSideChoice extends DuplicateSideView {
  token: string;
  canKeep: boolean;
  checked: boolean;
}

export interface AdminClubCombineContent {
  /** Both records once the second is chosen; just the first while searching. */
  sides: CombineSideChoice[];
  hasBoth: boolean;
  firstToken: string;
  secondToken: string;
  query: string;
  hasQuery: boolean;
  results: Array<{ name: string; location: string; isOldRecord: boolean; href: string }>;
  hasResults: boolean;
  action: string;
  reasonValue: string;
  errorMessage?: string;
  cancelHref: string;
}

export interface CombineForm {
  first: string;
  second: string;
  keep: string;
  reason: string;
}

export interface AdminClubPromotionNameContent {
  errorMessage: string;
  name: string;
  location: string;
  /** To combine the record with the club it collides with, when one was found. */
  combineHref: string | null;
  action: string;
  nameValue: string;
  needsRegion: boolean;
  regionOptions: Array<{ value: string; label: string; selected: boolean }>;
  reasonValue: string;
  cancelHref: string;
}

/** How each club field is titled on a record and on a confirmation screen. */
const CLUB_FIELD_LABEL: Record<string, string> = {
  name:         'Club name',
  description:  'Description',
  city:         'City',
  region:       'Region or state',
  country:      'Country',
  kick_days:    'Kicking days',
  kick_time:    'Kicking time',
  time_zone:    'Time zone',
  kick_place:   'Kicking place',
  external_url: 'Website',
  external_url_shown: 'Website on the club page',
  hashtag:      'Hashtag',
};

const STATUS_LABEL: Record<string, string> = {
  active:   'Active',
  inactive: 'Inactive',
  archived: 'Archived',
};

function recordHref(clubId: string): string {
  return `/admin/clubs/${clubId}`;
}

function clubKeyOf(row: AdminClubRow): string {
  return row.tag_normalized.replace('#', '');
}

/**
 * The part of a club's hashtag an administrator edits: what follows its
 * country. A club whose country was corrected may still open with the former
 * one, which goes too, or saving the form untouched would name two countries.
 */
function hashtagPartAfterCountry(tagNormalized: string, country: string): string {
  const own = countrySlug(country);
  const afterPrefix = stripStandardPrefix(tagNormalized, 'club');
  return stripStandardPrefix(
    tagNormalized, 'club', afterPrefix.startsWith(`${own}_`) ? own : openingCountrySlug(afterPrefix),
  );
}

function readClub(clubId: string): AdminClubRow {
  const row = clubs.findClubForAdminRecord.get(clubId) as AdminClubRow | undefined;
  if (!row) throw new NotFoundError('No club with that id.');
  return row;
}

function displayOrDash(value: string | null | undefined): string {
  return value && value.trim() !== '' ? value : '—';
}

function displayFieldValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function dateOrDash(iso: string | null): string {
  return iso ? formatDateDisplay(iso.slice(0, 10)) : '—';
}

/**
 * The states an administrator needs to see at a glance, because each one
 * changes what the rest of the platform does with this club.
 */
function stateLabelsFor(row: AdminClubRow): string[] {
  const labels: string[] = [];
  if (row.status !== 'active') labels.push(STATUS_LABEL[row.status] ?? row.status);
  if (row.external_url_quarantine_reason) labels.push('Website address withheld');
  return labels;
}

function hasCoLeaderToTell(clubId: string): boolean {
  return (clubLeaders.countByClubId.get(clubId) as { c: number }).c > 0;
}

/** Closes a correction's review summary; empty where the club has no co-leader to email. */
function reasonMailedSentence(clubId: string): string {
  return hasCoLeaderToTell(clubId) ? " The club's co-leaders are emailed any reason you give." : '';
}

function confirmEnvelope(
  title: string,
  content: AdminClubConfirmContent,
): PageViewModel<AdminClubConfirmContent> {
  return {
    seo:  { title, noindex: true },
    page: {
      sectionKey: '', pageKey: 'admin_club_confirm', title,
      instructions: { what: 'Review this correction before it is written.' },
    },
    content,
  };
}

/** The club content an administrator submits, in the shape ClubService takes. */
export interface ClubContentCorrectionInput {
  name: string;
  description: string;
  city: string;
  region: string;
  country: string;
  externalUrl: string;
  kickTimes?: KickTimesInput;
}

/**
 * The club's owner reports a field-level refusal as a map, because a
 * co-leader's own form renders each message beside the field it belongs to.
 * This record carries one error band instead, so the messages are joined into
 * it: a band saying only that something is wrong leaves the administrator to
 * guess which field it meant. A taken name is passed on whole, because
 * it carries the club that holds it and already says so in one sentence.
 */
function flattenFieldErrors(err: unknown): never {
  if (err instanceof PossibleDuplicateError) throw err;
  if (err instanceof ValidationError && err.fieldErrors) {
    const joined = Object.values(err.fieldErrors).join(' ').trim();
    if (joined !== '') throw new ValidationError(joined);
  }
  throw err;
}

/** What the club may duplicate once a correction lands; empty when neither name nor place moves. */
function duplicatesAfter(row: AdminClubRow, moved: ClubFieldChange[]): PossibleDuplicate[] {
  const after = (field: 'name' | 'city' | 'region' | 'country'): string | null => {
    const change = moved.find((c) => c.field === field);
    return change ? (change.after as string | null) : row[field];
  };
  if (!moved.some((c) => ['name', 'city', 'region', 'country'].includes(c.field))) return [];
  return findPossibleDuplicates({
    name: after('name') ?? '',
    city: after('city'),
    region: after('region'),
    country: after('country') ?? '',
    excludeClubId: row.id,
  });
}

function changeRows(changed: ClubFieldChange[]): ChangeRow[] {
  // The days are stored as a list of codes and read as the club page names them.
  const shown = (c: ClubFieldChange, value: unknown): string => {
    if (c.field === 'external_url_shown') return value ? 'Shown' : 'Hidden';
    return displayFieldValue(c.field === 'kick_days' ? kickDaysPhrase(value as string | null) : value);
  };
  return changed.map((c) => ({
    label:  CLUB_FIELD_LABEL[c.field] ?? c.field,
    before: shown(c, c.before),
    after:  shown(c, c.after),
  }));
}

function contentHiddenFields(
  input: ClubContentCorrectionInput,
  reason: string | null,
): HiddenField[] {
  return [
    { name: 'name',         value: input.name },
    { name: 'description',  value: input.description },
    { name: 'city',         value: input.city },
    { name: 'region',       value: input.region },
    { name: 'country',      value: input.country },
    ...(input.kickTimes ? kickTimesHiddenFields(input.kickTimes) : []),
    { name: 'external_url', value: input.externalUrl },
    { name: 'reason',       value: reason ?? '' },
  ];
}

/**
 * The administrator whose correction this is, in the shape ClubService takes.
 * A preview commits nothing, so it carries a placeholder id rather than a real
 * administrator: nothing reads it, and a preview that named a real actor would
 * look like a write that had already happened.
 */
function administrator(
  memberId: string,
  reason: string | null,
): Extract<ClubWriteActor, { kind: 'administrator' }> {
  return { kind: 'administrator', memberId, reason };
}

const COMBINE_PATH = '/admin/club-cleanup/combine';

function combinePageHref(params: Record<string, string>): string {
  return `${COMBINE_PATH}?${new URLSearchParams(params).toString()}`;
}

/** A record named by a link or a form, or a refusal when nothing open holds that name. */
function readSide(token: string): DuplicateSide {
  const ref = readClubRecordToken(token);
  if (!ref) throw new NotFoundError('No club with that id.');
  if (ref.kind === 'club') {
    const row = readClub(ref.id);
    return { ...ref, name: row.name, city: row.city, region: row.region, country: row.country };
  }
  const row = legacyClubCandidates.findById.get(ref.id) as LegacyClubCandidateRow | undefined;
  if (!row) throw new NotFoundError('Candidate not found.');
  return { ...ref, name: row.display_name, city: row.city, region: row.region, country: row.country };
}

/** Which of the two submitted records is kept and which is folded into it. */
function keptAndExtra(form: CombineForm): { kept: DuplicateSide; extra: DuplicateSide } {
  const first = readSide(form.first);
  const second = readSide(form.second);
  if (form.keep !== form.first && form.keep !== form.second) {
    throw new ValidationError('Choose which club to keep.');
  }
  return form.keep === form.first ? { kept: first, extra: second } : { kept: second, extra: first };
}

function combineRows(counts: CombineCounts): FactRow[] {
  const rows: Array<[string, number]> = [
    ['Members', counts.members],
    ['Co-leaders', counts.coLeaders],
    ['Co-leaders who become members', counts.coLeadersSteppedDown],
    ['Events', counts.events],
    ['Photos', counts.photos],
    ['Old records', counts.oldRecords],
  ];
  return rows.map(([label, value]) => ({ label, value: String(value) }));
}

export const adminClubService = {
  /**
   * The page that brings two records together: search for the second, then
   * compare the two and choose the one to keep. Nothing is written.
   */
  getCombinePage(
    input: { first: string; second: string; query: string },
    opts: { keep?: string; reason?: string; errorMessage?: string } = {},
  ): PageViewModel<AdminClubCombineContent> {
    const first = readSide(input.first);
    const second = input.second ? readSide(input.second) : null;
    const sides = second ? [first, second] : [first];
    const anyListed = sides.some((s) => s.kind === 'club');
    const query = typedQuery(input.query);

    let results: AdminClubCombineContent['results'] = [];
    if (!second && query.length >= MIN_LOOKUP_QUERY) {
      const bare = query.toLowerCase().replace(/^#/, '').replace(/^club_/, '');
      const listed = (clubs.findClubIdsForAdminSearch.all(
        query, query, query, `#club_${bare}`, LOOKUP_LIMIT,
      ) as Array<{ id: string }>)
        .map(({ id }) => readClub(id))
        .filter((c) => c.id !== first.id && c.status !== 'archived')
        .map((c) => ({ ...c, kind: 'club' as const }));
      const old = (legacyClubCandidates.searchOpenRecords.all(query, query, LOOKUP_LIMIT) as Array<{
        id: string; display_name: string; city: string | null; region: string | null; country: string | null;
      }>)
        .filter((r) => r.id !== first.id)
        .map((r) => ({ ...r, name: r.display_name, kind: 'old_record' as const }));
      results = [...listed, ...old].map((r) => ({
        name: r.name,
        location: [r.city, r.region, r.country].filter(Boolean).join(', '),
        isOldRecord: r.kind === 'old_record',
        href: combinePageHref({ first: input.first, second: clubRecordToken(r) }),
      }));
    }

    const title = 'Combine Clubs';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_club_combine', title,
        instructions: {
          what: 'Joins two records of the same club into one.',
          how: second
            ? 'Choose the club to keep, give a reason if you wish, and review what will move before anything changes.'
            : 'Search for the other club, then choose which one to keep.',
        },
      },
      content: {
        sides: sides.map((s) => {
          const token = clubRecordToken(s);
          const canKeep = s.kind === 'club' || !anyListed;
          return {
            ...duplicateSideView(s, sides.find((o) => o !== s)), token, canKeep,
            checked: opts.keep ? opts.keep === token : canKeep && sides.filter((o) => o.kind === 'club').length === 1,
          };
        }),
        hasBoth:     second !== null,
        firstToken:  input.first,
        secondToken: input.second,
        query,
        hasQuery:    query !== '',
        results,
        hasResults:  results.length > 0,
        action:      COMBINE_PATH,
        reasonValue: opts.reason ?? '',
        ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
        cancelHref:  '/admin/club-cleanup',
      },
    };
  },

  /** What combining would move, counted without keeping any of it; null when the pair is already settled. */
  previewCombine(actorId: string, form: CombineForm): PageViewModel<AdminClubConfirmContent> | null {
    const { kept, extra } = keptAndExtra(form);
    const reason = optionalReason(form.reason, MAX_REASON);
    const result = clubService.combineClubs(kept, extra, administrator(actorId, reason), { preview: true });
    if (result.status !== 'combined') return null;

    const title = 'Confirm: Combine Clubs';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_club_combine_confirm', title,
        instructions: { what: 'Review what will move before anything changes.' },
      },
      content: {
        clubId:       extra.id,
        name:         extra.name,
        hashtagLabel: extra.kind === 'club' ? readClub(extra.id).tag_normalized : OLD_RECORD_LABEL,
        summary:      `Everything below moves to ${kept.name}.`,
        changes:      [],
        hasChanges:   false,
        noChangeMessage: null,
        moves:        combineRows(result.counts),
        caution: `This cannot be undone. Everyone in ${extra.name} moves to ${kept.name}, and ${extra.name} is archived.`
          + (extra.kind === 'club' ? ' Its old address stops working.' : ''),
        reason,
        hiddenFields: [
          { name: 'first',  value: form.first },
          { name: 'second', value: form.second },
          { name: 'keep',   value: form.keep },
          { name: 'reason', value: reason ?? '' },
        ],
        confirmAction: `${COMBINE_PATH}/confirm`,
        confirmLabel:  'Combine',
        cancelHref:    combinePageHref({ first: form.first, second: form.second }),
      },
    };
  },

  /** Combine the two records through the club's owner, and say how it ended. */
  applyCombine(actorId: string, form: CombineForm): { ending: Exclude<ActionEnding, 'refused'>; text: string } {
    const { kept, extra } = keptAndExtra(form);
    const reason = optionalReason(form.reason, MAX_REASON);
    const result = clubService.combineClubs(kept, extra, administrator(actorId, reason));
    if (result.status === 'already_held') return { ending: 'already_held', text: SETTLED_FIRST_MESSAGE };
    const { members } = result.counts;
    return {
      ending: result.status === 'own_repeat' ? 'own_repeat' : 'advance',
      text: `${result.extraName} was combined into ${result.keptName}. ${members} ${members === 1 ? 'member' : 'members'} moved.`,
    };
  },

  /**
   * An old record that could not become its own club, with both ways on: combine
   * it with the club it collides with, or give it a name that sets it apart.
   */
  getPromotionNamePage(
    candidateId: string,
    err: IndistinctClubError,
    typed: { name: string; region: string; reason: string },
  ): PageViewModel<AdminClubPromotionNameContent> {
    const token = clubRecordToken({ kind: 'old_record', id: candidateId });
    const side = readSide(token);
    const prompt = promotionRegionPrompt(side.country, side.region);
    const title = 'Promote to Live Club';
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_club_promotion_name', title,
        instructions: { what: 'This old record needs a decision before it can become a club of its own.' },
      },
      content: {
        errorMessage: err.message,
        name:         side.name,
        location:     [side.city, side.region, side.country].filter(Boolean).join(', '),
        combineHref:  err.listed
          ? combinePageHref({ first: clubRecordToken({ kind: 'club', id: err.listed.id }), second: token })
          : null,
        action:       `/admin/club-cleanup/candidates/${candidateId}/promote`,
        nameValue:    typed.name || side.name,
        needsRegion:  prompt.needsRegion,
        regionOptions: prompt.regionOptions.map((o) => ({ ...o, selected: o.value === typed.region })),
        reasonValue:  typed.reason,
        cancelHref:   '/admin/club-cleanup',
      },
    };
  },

  /** The club lookup. Searching writes nothing. */
  getClubLookupPage(rawQuery: string): PageViewModel<AdminClubLookupContent> {
    const query = typedQuery(rawQuery);
    const title = 'Clubs';
    let results: LookupResultView[] = [];
    let hasMore = false;
    let errorMessage: string | undefined;

    if (query !== '' && query.length < MIN_LOOKUP_QUERY) {
      errorMessage = `Enter at least ${MIN_LOOKUP_QUERY} characters, or an exact club id or hashtag.`;
    } else if (query !== '') {
      // A hashtag is accepted however the administrator writes it: with the
      // leading '#', with the 'club_' the platform owns, or with neither,
      // because all three are what a club's address looks like somewhere on
      // the site.
      const bare = query.toLowerCase().replace(/^#/, '').replace(/^club_/, '');
      // One over the cap, so a full page of results can be told apart from a
      // set that was truncated. The extra row is dropped before rendering.
      const ids = clubs.findClubIdsForAdminSearch.all(
        query, query, query, `#club_${bare}`, LOOKUP_LIMIT + 1,
      ) as Array<{ id: string }>;
      hasMore = ids.length > LOOKUP_LIMIT;
      results = ids.slice(0, LOOKUP_LIMIT).map(({ id }) => {
        const row = readClub(id);
        const location = [row.city, row.region, row.country].filter(Boolean).join(', ');
        return {
          clubId:     row.id,
          name:       row.name,
          recordHref: recordHref(row.id),
          facts:      [row.tag_normalized, location].filter((f) => Boolean(f)),
          badges:     stateLabelsFor(row),
        };
      });
    }

    const resultSummary = query === ''
      ? 'Search for a club by id, hashtag, or part of its name or city.'
      : results.length === 0
        ? 'No club matches that search.'
        : hasMore
          ? `More than ${LOOKUP_LIMIT} clubs match. Narrow the search to see the rest.`
          : results.length === 1
            ? 'One club matches.'
            : `${results.length} clubs match.`;

    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '', pageKey: 'admin_clubs', title,
        instructions: {
          what: 'Finds any club, including the inactive ones the public directory leaves out and the archived ones kept for history.',
          how: 'Search, then open a club\'s record to correct it or manage its leaders.',
        },
      },
      content: {
        query,
        hasQuery:   query !== '',
        results,
        hasResults: results.length > 0,
        resultSummary,
        hasMore,
        errorMessage,
      },
    };
  },

  /** The club record: everything an administrator acts on, in one place. */
  getClubRecordPage(
    clubId: string,
    opts: {
      outcome?: string | null; errorMessage?: string; errorMatches?: PossibleDuplicate[];
      refused?: RefusedCorrection;
    } = {},
  ): PageViewModel<AdminClubRecordContent> {
    const row = readClub(clubId);
    const clubKey = clubKeyOf(row);
    const typedContent = opts.refused?.form === 'content' ? opts.refused.values : {};
    const typedHashtag = opts.refused?.form === 'hashtag' ? opts.refused.values : {};
    // The co-leaders a correction is emailed to, which leaves out somebody who
    // has died or deleted their account though their row is kept.
    const leaderRows = clubLeaders.listCurrentLeadersForClubPage.all(row.id) as Array<{
      member_id: string;
      role: string;
      display_name: string;
    }>;

    const outcomeNotice = opts.outcome && isClubCorrectionOutcome(opts.outcome)
      ? OUTCOME_NOTICE[opts.outcome]
      : undefined;

    const title = row.name;
    return {
      seo:  { title, noindex: true },
      page: {
        sectionKey: '',
        pageKey:    'admin_club_record',
        title,
        notice:     outcomeNotice ? outcomeNotice[1] : undefined,
        ...(outcomeNotice ? { noticeTone: outcomeNotice[0] } : {}),
        instructions: {
          what: 'One club\'s details, its co-leaders, and the corrections an administrator can make.',
          why: 'Co-leaders keep their own club\'s details, and this covers what they cannot.',
          how: 'Open a correction, change what is wrong, give a reason if you wish, and review it before it is written.',
          headsUp: [
            'Every correction is recorded in the club\'s audit history and emailed to its co-leaders along with any reason you give.',
            'A club with no co-leader gets no email.',
            'Moving a club\'s hashtag moves its address, and nothing redirects from the old one.',
          ],
        },
      },
      navigation: {
        contextLinks: [{ label: 'Back to the Club Lookup', href: '/admin/clubs' }],
      },
      content: {
        clubId:       row.id,
        name:         row.name,
        hashtagLabel: row.tag_normalized,
        publicHref:   row.status === 'archived' ? null : `/clubs/${clubKey}`,
        auditHistoryHref: auditHistoryHref('club', row.id),
        identifyingFacts: [
          row.tag_normalized,
          [row.city, row.region, row.country].filter(Boolean).join(', '),
        ].filter((f) => Boolean(f)),
        stateLabels: stateLabelsFor(row),
        details: [
          { label: CLUB_FIELD_LABEL['name']!,        value: row.name },
          { label: CLUB_FIELD_LABEL['description']!, value: displayOrDash(row.description) },
          { label: CLUB_FIELD_LABEL['city']!,        value: row.city },
          { label: CLUB_FIELD_LABEL['region']!,      value: displayOrDash(row.region) },
          { label: CLUB_FIELD_LABEL['country']!,     value: row.country },
          { label: 'Kicks',            value: displayOrDash(kickTimesPhrase(row, new Date())) },
          { label: CLUB_FIELD_LABEL['external_url']!, value: displayOrDash(row.external_url) },
          { label: 'Website checked',  value: dateOrDash(row.external_url_validated_at) },
          { label: 'Status',           value: STATUS_LABEL[row.status] ?? row.status },
          { label: 'Created',          value: dateOrDash(row.created_at) },
          { label: 'Last changed',     value: dateOrDash(row.updated_at) },
        ],
        leaders: leaderRows.map((l) => ({
          displayName: l.display_name,
          roleLabel:   l.role === 'leader' ? 'Leader' : 'Co-leader',
          recordHref:  `/admin/members/${l.member_id}`,
        })),
        hasLeaders: leaderRows.length > 0,
        form: {
          name:        typedContent['name'] ?? row.name,
          description: typedContent['description'] ?? row.description ?? '',
          city:        typedContent['city'] ?? row.city,
          region:      typedContent['region'] ?? row.region ?? '',
          country:     typedContent['country'] ?? row.country,
          externalUrl: typedContent['external_url'] ?? row.external_url ?? '',
          kick:        kickTimesFormView(kickTimesFrom(typedContent) ?? storedKickTimes(row)),
          hashtagSlug: typedHashtag['hashtag_slug'] ?? hashtagPartAfterCountry(row.tag_normalized, row.country),
          contentReason: typedContent['reason'] ?? '',
          hashtagReason: typedHashtag['reason'] ?? '',
          contentOpen: opts.refused?.form === 'content',
          hashtagOpen: opts.refused?.form === 'hashtag',
        },
        hashtagPrefix: `#club_${countrySlug(row.country)}_`,
        hashtagCountryToken: countrySlug(row.country),
        contentAction: `${recordHref(row.id)}/content`,
        hashtagAction: `${recordHref(row.id)}/hashtag`,
        combineHref: row.status === 'archived'
          ? null
          : combinePageHref({ first: clubRecordToken({ kind: 'club', id: row.id }) }),
        elsewhereLinks: [
          { label: "Leadership for This Club", href: `/admin/clubs/${row.id}/leadership` },
          { label: 'Club Cleanup Queue',       href: '/admin/club-cleanup' },
        ],
        ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
        ...(opts.errorMatches?.length
          ? { errorMatches: shapeClubMatches(opts.errorMatches, { offersDifferent: false }) }
          : {}),
      },
    };
  },

  /** Preview a correction of the club's own details. Nothing is written. */
  async previewContentCorrection(
    clubId: string,
    input: ClubContentCorrectionInput,
    rawReason: string,
  ): Promise<PageViewModel<AdminClubConfirmContent>> {
    const row = readClub(clubId);
    const reason = optionalReason(rawReason, MAX_REASON);

    const moved = await clubService.editClubContent(
      row.id,
      {
        name:        input.name,
        description: input.description,
        city:        input.city,
        region:      input.region,
        country:     input.country,
        externalUrl: input.externalUrl,
        kickTimes:   input.kickTimes,
      },
      administrator('preview', reason),
      { preview: true },
    ).catch(flattenFieldErrors);
    const changes = changeRows(moved);

    return confirmEnvelope("Confirm: Correct the Club's Details", {
      clubId:       row.id,
      name:         row.name,
      hashtagLabel: row.tag_normalized,
      summary: "The club's own co-leaders are the ordinary path for these fields, and this surface "
        + 'is the backstop for when they cannot use it. Every value here passes the same rules '
        + 'their own form applies, including the block on two clubs sharing a name in one country, '
        + `ignoring capitals, accents, punctuation and spacing.${reasonMailedSentence(row.id)}`,
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: changes.length > 0 ? null : 'Those are the details the club already holds. Nothing would change.',
      duplicates: shapeClubMatches(duplicatesAfter(row, moved), { offersDifferent: false }),
      reason,
      hiddenFields:  contentHiddenFields(input, reason),
      confirmAction: `${recordHref(row.id)}/content/confirm`,
      confirmLabel:  "Yes, Correct the Club's Details",
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit a correction of the club's own details through the club's owner. */
  async applyContentCorrection(
    actorId: string,
    clubId: string,
    input: ClubContentCorrectionInput,
    rawReason: string,
  ): Promise<ClubCorrectionOutcome> {
    assertAdministrator(actorId);
    const row = readClub(clubId);
    const reason = optionalReason(rawReason, MAX_REASON);

    const moved = await clubService.editClubContent(
      row.id,
      {
        name:        input.name,
        description: input.description,
        city:        input.city,
        region:      input.region,
        country:     input.country,
        externalUrl: input.externalUrl,
        kickTimes:   input.kickTimes,
      },
      administrator(actorId, reason),
    ).catch(flattenFieldErrors);
    if (moved.length === 0) return 'content_unchanged';
    return hasCoLeaderToTell(row.id) ? 'content_corrected' : 'content_corrected_no_co_leader';
  },

  /**
   * Preview a move of the club's hashtag. Nothing is written.
   *
   * The refusals are raised as validation failures rather than returned,
   * because each of them is a submission the administrator can fix on the
   * record they came from.
   */
  previewHashtagCorrection(
    clubId: string,
    newSlug: string,
    rawReason: string,
  ): PageViewModel<AdminClubConfirmContent> {
    const row = readClub(clubId);
    const reason = optionalReason(rawReason, MAX_REASON);
    const moved = this.resolveHashtagMove(row, newSlug, reason);
    const unchanged = moved.oldTag === moved.newTag;

    const changes: ChangeRow[] = unchanged ? [] : [{
      label:  CLUB_FIELD_LABEL['hashtag']!,
      before: moved.oldTag,
      after:  moved.newTag,
    }];

    return confirmEnvelope("Confirm: Correct the Club's Hashtag", {
      clubId:       row.id,
      name:         row.name,
      hashtagLabel: row.tag_normalized,
      summary: "The hashtag is also the address of the club's page, so the page moves with "
        + 'it and every photo already carrying the hashtag follows. The old address stops working '
        + `and nothing redirects from it.${reasonMailedSentence(row.id)}`,
      changes,
      hasChanges:      changes.length > 0,
      noChangeMessage: unchanged ? 'That is the hashtag the club already holds. Nothing would change.' : null,
      ...(unchanged ? {} : {
        caution: 'This cannot be undone by anything but another move. Any link already shared to the '
          + 'old address will lead nowhere.',
      }),
      reason,
      hiddenFields: [
        { name: 'hashtag_slug', value: newSlug },
        { name: 'reason',       value: reason ?? '' },
      ],
      confirmAction: `${recordHref(row.id)}/hashtag/confirm`,
      confirmLabel:  'Yes, Move the Hashtag',
      cancelHref:    recordHref(row.id),
    });
  },

  /** Commit a move of the club's hashtag through the club's owner. */
  applyHashtagCorrection(
    actorId: string,
    clubId: string,
    newSlug: string,
    rawReason: string,
  ): ClubCorrectionOutcome {
    assertAdministrator(actorId);
    const row = readClub(clubId);
    const reason = optionalReason(rawReason, MAX_REASON);
    // Resolved first so a submission that would move nothing writes nothing:
    // the club's owner has no way to tell a deliberate no-op from a real move,
    // and an audit row saying a hashtag changed to itself is a false entry.
    const moved = this.resolveHashtagMove(row, newSlug, reason);
    if (moved.oldTag === moved.newTag) return 'hashtag_unchanged';

    const result = clubService.updateClubHashtag(
      row.id, newSlug, administrator(actorId, reason),
    );
    if (result.branch !== 'updated') {
      throw new ValidationError('That hashtag could not be applied. Check the record and try again.');
    }
    return 'hashtag_corrected';
  },

  /**
   * What a hashtag move would do, with every refusal turned into the sentence
   * the administrator sees. Shared by the preview and the commit so the two
   * cannot disagree about whether a submission is acceptable.
   */
  resolveHashtagMove(
    row: AdminClubRow,
    newSlug: string,
    reason: string | null,
  ): { oldTag: string; newTag: string } {
    const result = clubService.updateClubHashtag(
      row.id, newSlug, administrator('preview', reason), { preview: true },
    );
    if (result.branch === 'invalid_slug') {
      throw new ValidationError(result.message);
    }
    if (result.branch === 'tag_conflict') {
      throw new ValidationError('Another tag already holds that hashtag.');
    }
    if (result.branch !== 'updated') {
      throw new NotFoundError('No club with that id.');
    }
    return { oldTag: result.oldTag, newTag: result.newTag };
  },
};
