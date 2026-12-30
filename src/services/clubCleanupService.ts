/**
 * ClubCleanupService -- club viability evaluation and admin cleanup queue.
 *
 * Owns:
 *   - `crowdsource_club_viability` predicate: a first-match verdict ladder
 *     over the club's evidence (current people, onboarding-wizard signals,
 *     establishment, hosted events, member notes), counting one signal per
 *     member (latest signal per member wins); queue items name the members
 *     whose latest signal was negative (admin-only authorship exposure)
 *   - `leaderless_active_club` predicate
 *   - `quiet_club` predicate: an active club with a current co-leader and
 *     no sign of life for 730 days (hosted events, joins, co-leaders added,
 *     members' own acts on the club, "active" signals, co-leader sign-ins).
 *     An event the old site's load carried over counts only at its start date.
 *     Never applied by the rules; a park or dismissal holds until a newer sign
 *   - `member_report` item: members' reports, from a club's page, that it is
 *     no longer active, one row per club, never read by the viability rules
 *     and never applied by them. A report is cleared by a sign of life from
 *     anyone else after it, held while the club has shown one within the last
 *     year, and otherwise surfaces when the reporter is tied to the club
 *     (current or former member, or in the old club records) or the club lists
 *     no current members. The row names every reporter with their tie, any
 *     onboarding "not active" answers labelled as such, and the co-leaders;
 *     a dismissal closes the club's standing reports, and a park or dismissal
 *     holds until a report filed after it
 *   - Ask-the-co-leaders action on a quiet club: emails its current co-leaders
 *     asking them to sign in and edit the club (audit-logged, no link); the
 *     item shows when they were last asked
 *   - Admin club cleanup queue page shaping (with category/region filter
 *     and sort, applied in-service on the assembled queue). Opening the queue
 *     only reads: it lists the clubs the rules would demote
 *   - Applying the rules' demotions, only when an admin presses Apply the
 *     Rules, recorded with that admin as the actor; recomputed from current
 *     evidence, so a repeat demotes nothing
 *   - Admin-home backlog badge (open-item count plus oldest-item age, and the
 *     same figures for the review half alone, computed from the same queue
 *     assembly so badge and queue agree)
 *   - Admin club cleanup resolution (demote, archive, dismiss, park). A parked
 *     club stays in the parked listing until the working queue has actually
 *     taken it back, so no club falls between the two listings. The action, the
 *     predicate and the club are all validated: an unknown predicate would
 *     write a resolution the queue can never look up again, and an archived club
 *     refuses every action because archiving is terminal
 *   - An admin's own promotion of a candidate counts as the club's record
 *     saying it exists, so the rules never undo it
 *   - Contact-members action on a leaderless club: emails the club's current
 *     members the volunteer-to-co-lead invitation (audit-logged, no link).
 *     This sends only; it does not resolve the item, so the leaderless
 *     opportunity resurfaces until a member volunteers. A club that has gained
 *     a co-leader, or is not active, is mailed nothing and nothing is recorded
 *   - Every row about one record still waiting for a decision shows what members
 *     wrote about it, who said it is not active, and a listed club's failed
 *     website; a possible-duplicate pair and a parked row carry none of these.
 *     Rows about old records and residue count the names still unconfirmed
 *   - Possible-duplicate queue group: each pair clubDuplicates matches, side by
 *     side, with at least one listed club unless two old records share a name.
 *     "Different clubs" and a park are stored as resolutions under the pair's
 *     own key, which holds both names and cities, so either ruling lapses when
 *     one of them changes. Combining the pair is ClubService's write, previewed
 *     and confirmed by AdminClubService. A pair holding a club the rules would
 *     demote waits until that is settled
 *   - Candidate-flag queue group: wizard activity signals about unpromoted
 *     candidates (candidate-keyed signal rows, club_id NULL), grouped per
 *     candidate with one signal per member and admin-only negative-reporter
 *     names; resolved by terminal dismiss or by parking. Club-keyed signals stay
 *     the exclusive territory of the viability gates, so a signal never
 *     surfaces on both
 *   - Admin override entry point for candidate promotion (the queue lists
 *     unpromoted non-junk candidates with a promote action)
 *   - Candidate cleanup actions: demote (onboarding-visible to dormant),
 *     archive, junk handling (confirm junk as terminal, or return a junk
 *     candidate to dormant for further evaluation); guarded writes turn a
 *     concurrent admin's repeat action into a no-op that is reported but not
 *     audited
 *   - Candidate park: an unpromoted candidate leaves the working queue with no
 *     deadline and stays listed as parked with who parked it and why. The
 *     promotable item and the candidate-flag item carry separate resolutions,
 *     so parking one never hides the other. Like a parked club, it returns to
 *     the working queue by itself once a member says something about it after
 *     the park; an unpromoted candidate has no club row, so that evidence is
 *     the signal and note rows keyed to the candidate itself. It leaves the
 *     parked listing only when the working queue has really taken it back,
 *     never on the evidence comparison alone, so a candidate promoted or
 *     retired since the park still shows somewhere
 *   - Admin de-list of unconfirmed legacy residue (pending -> former_only),
 *     also cascaded when a club is demoted or archived; a de-list that finds
 *     nothing pending writes no audit row
 *   - Archiving is refused while a club still has a current member or
 *     co-leader, because an archived club can be neither reached nor left; demotion is the action for those.
 *     Somebody who has died or deleted their account is not one of a club's
 *     current people, here or anywhere the queue counts or names them
 *   - The audit row of a status change holds the status before and after, and
 *     the row of anything that retires residue holds the ids of the rows retired.
 *     The row of a dismissal holds the ids of the reports it closed, and the row
 *     of a decision on an old record the classification or lifecycle state it
 *     changed, before and after
 *   - A refusal says what did not happen, why and what to do next, because the
 *     queue page shows it as written
 *   - Group-level bulk actions: bulk park across a predicate group or the
 *     candidate-flag group (one shared reason, one audit row per item). Bulk
 *     covers the items of the group the page's category and region filter
 *     shows; promotable and junk candidates
 *     have no bulk action because their resolutions are per-item judgment
 *     calls. De-listing residue is per-club only: retiring a club's unconfirmed
 *     legacy roster is a judgment about that club, so there is no queue-wide
 *     de-list
 *   - Concurrent-admin claim markers: a non-blocking "claimed by Admin X at
 *     time T" coordination hint per queue item, auto-released by any resolve
 *     action and stale after 30 minutes; deliberately un-audited (a claim is
 *     a hint, not a resolution)
 *
 * Does not own:
 *   - Club lifecycle (ClubService)
 *   - The promotion transaction itself (ClubService.promoteCandidate;
 *     this service only delegates the admin trigger)
 *   - Signal collection during onboarding (MemberOnboardingService writes signals)
 *
 * Persistence:
 *   club_viability_signals (read: club-keyed rows feed the gates,
 *   candidate-keyed rows feed the candidate-flag group),
 *   club_cleanup_resolutions (read + write),
 *   candidate_cleanup_resolutions (read + write),
 *   club_cleanup_claims (read + write),
 *   clubs (status write on resolution),
 *   legacy_person_club_affiliations (residue read + de-list write),
 *   club_leaders (read),
 *   member_club_affiliations (read),
 *   events, members (read: the quiet-club signs of life),
 *   club_bootstrap_leaders (read),
 *   club_insight_notes (read),
 *   club_member_reports (read; status write when an admin dismisses them),
 *   legacy_club_candidates (read + classification/lifecycle cleanup writes),
 *   audit_entries (append; read for the quiet-club signs of life and the
 *   last ask of the co-leaders).
 *
 * Side effects: audit_entries append; outbox_emails enqueue (the
 * contact-members and ask-the-co-leaders actions only), best-effort inside
 * the contact's own transaction with its audit row, which records how many it
 * reached and is written only when it reached somebody. Each returns the
 * sentence that tells the administrator how many people were emailed.
 *
 * Service shape: singleton object (no external adapters).
 */
import {
  auditEntries,
  clubEvidence,
  candidateEvidence,
  clubInsightNotes,
  clubViabilitySignals,
  clubCleanupResolutions,
  candidateCleanupResolutions,
  clubCleanupClaims,
  clubCombine,
  clubCleanupPredicates,
  clubLeaders,
  clubMemberReports,
  legacyClubCandidates,
  legacyPersonClubAffiliations,
  memberClubAffiliations,
  clubs as clubsDb,
  transaction,
} from '../db/db';
import { randomUUID } from 'crypto';
import { appendAuditEntry, findOwnLatestAudit } from './auditService';
import { NotFoundError, ValidationError } from './serviceErrors';
import { cleanUserText } from '../lib/textSanitizer';
import { formatUtcTimestamp } from '../lib/utcTimestamp';
import { REPEAT_REQUEST_SECONDS } from '../lib/repeatRequest';
import { clubService, clubReportRecentCutoff, type ClubRecordRef } from './clubService';
import { listPossibleDuplicatePairs, type DuplicatePair, type DuplicateSide } from './clubDuplicates';
import { emailService } from './emailService';
import { PageViewModel } from '../types/page';
import type { ActionEnding } from '../lib/actionOutcome';
import type { OutcomeNoticeView } from '../lib/outcomeNotice';
import { canonicalCountryName, subdivisionsForCountry } from './countryUtils';

// ---------------------------------------------------------------------------
// Club evidence
// ---------------------------------------------------------------------------

// One club's full evidence row. The operational columns are what let a verdict
// be reached for the roughly one club in three that can never receive a member
// signal, and newest_evidence_at is what returns a parked club to the queue.
export interface ClubEvidenceRow {
  club_id: string;
  club_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  status: string;
  club_updated_at: string;
  has_description: number;
  has_external_url: number;
  url_verified: number;
  url_quarantined: number;
  leader_count: number;
  current_member_count: number;
  hosted_event_count: number;
  result_entry_count: number;
  pending_residue_count: number;
  insight_note_count: number;
  // The legacy record, aggregated across every candidate row that resolved to
  // this club. A club can carry a junk or half-empty record alongside its good
  // one, so the classification arrives as one flag per kind and the strongest
  // governs rather than whichever row the query happened to meet first.
  candidate_row_count: number;
  // Set when an admin promoted one of those candidates into this live club.
  any_admin_promoted: number | null;
  any_pre_populate: number | null;
  any_onboarding_visible: number | null;
  ever_hosted: number | null;
  last_hosted_year: number | null;
  max_affiliated_member_last_year: number | null;
  unique_member_names: number | null;
  linkable_member_count: number | null;
  active_votes: number;
  inactive_votes: number;
  newest_evidence_at: string | null;
}

// ---------------------------------------------------------------------------
// One verdict per club
// ---------------------------------------------------------------------------

// The queue exists for the cases the evidence leaves genuinely open, not for
// paperwork. One verdict per club decides which of three things happens:
// nothing, a demotion the rules make on their own, or a row an admin judges.
//
// These are rules over hard facts, not a score with tunable weights. Each
// condition is something that is simply true or false about the club: does
// anyone lead it, does anyone belong to it, did a member vouch for it or write
// it off, did it ever host an event. Applied in order, the first match wins.
//
// A club is never required to have a website, so no rule here reads whether it
// has one or whether that address works. An address that failed its check is
// shown beside a club already in the queue, as a point against it for the admin
// to weigh; it never puts a club in the queue and never decides one.
//
// Most clubs carry no member signal at all and many never will, so the rules must
// reach a verdict without one. That is what the hosting fact does: a club that
// never once hosted an event and that nobody leads or belongs to has nothing on
// any side of the ledger saying it exists.
export type ClubVerdict = 'alive' | 'defunct_by_rule' | 'needs_review' | 'waiting';

export interface ClubVerdictResult {
  clubId: string;
  verdict: ClubVerdict;
  activeVotes: number;
  inactiveVotes: number;
  hasCurrentPeople: boolean;
  everHostedEvent: boolean;
  wasEstablished: boolean;
  adminPromoted: boolean;
  hasMemberNote: boolean;
}

function evaluateClubVerdict(row: ClubEvidenceRow): ClubVerdictResult {
  const activeVotes = row.active_votes;
  const inactiveVotes = row.inactive_votes;
  const hasCurrentPeople = row.leader_count > 0 || row.current_member_count > 0;
  // Either source of the same fact counts: an event this platform records as
  // hosted here, or the mirror-derived hosting flag the import pipeline
  // computed for clubs whose events predate the platform.
  const everHostedEvent = row.hosted_event_count > 0 || row.ever_hosted === 1;
  // The import pipeline's own verdict on what kind of club this is. It weighed
  // the mirror evidence once, at import, and its answer is a fact here rather
  // than something to re-derive: established clubs were pre-populated, clubs it
  // could not settle were marked for members to confirm during onboarding, and
  // the rest it judged dormant or junk.
  // The strongest record a club carries governs: a club known to have been
  // established stays established even when a junk record also landed on it,
  // and a club any record marked for members to confirm still gets asked about
  // rather than written off.
  // An admin who promoted a candidate into a live club has decided the club is
  // real, and that is the club's record speaking as loudly as the import
  // pipeline ever did. It carries the same weight here, so the rules never
  // demote a club an admin just created, and a member who later writes it off
  // is contradicting the record and gets a person to judge it.
  const adminPromoted = row.any_admin_promoted === 1;
  const wasEstablished = row.any_pre_populate === 1 || adminPromoted;
  // A member who wrote about the club has spoken about it, and the rules cannot
  // read a sentence. A club carrying one is therefore not a club whose record
  // says nothing: it goes to a person, who can read it, rather than being
  // written off with the sentence unread.
  const hasMemberNote = row.insight_note_count > 0;
  const awaitingConfirmation = row.any_onboarding_visible === 1;
  const notEstablished = row.candidate_row_count > 0 && !wasEstablished && !awaitingConfirmation;

  let verdict: ClubVerdict;
  if (hasCurrentPeople || activeVotes > 0) {
    // Someone leads it, belongs to it, or vouched for it. Nothing else matters.
    verdict = 'alive';
  } else if (inactiveVotes > 0) {
    // A member wrote it off. That settles it only where the club's own record
    // agrees; event history or an established-club classification is the club
    // pushing back, and a person decides those.
    verdict = everHostedEvent || wasEstablished || hasMemberNote ? 'needs_review' : 'defunct_by_rule';
  } else if (wasEstablished) {
    verdict = 'alive';
  } else if (notEstablished && !everHostedEvent) {
    // Nothing on any side says this club exists: never ran an event, nobody
    // leads or belongs to it, and the pipeline did not judge it established.
    // Unless a member wrote about it, in which case something does.
    verdict = hasMemberNote ? 'needs_review' : 'defunct_by_rule';
  } else {
    // No member has spoken and the record is not empty enough to rule on. These
    // are the clubs the onboarding wizard exists to ask about, so they are
    // neither demoted nor put in front of an admin; they wait for an answer.
    verdict = 'waiting';
  }

  return {
    clubId: row.club_id,
    verdict,
    activeVotes,
    inactiveVotes,
    hasCurrentPeople,
    everHostedEvent,
    wasEstablished,
    adminPromoted,
    hasMemberNote,
  };
}

// The clubs whose own record leaves nothing to decide, which the rules demote
// when an admin presses Apply the Rules. A club an admin has already ruled on is
// left alone, including a parked one: a park is an explicit "not now" from a
// person, so new evidence returns that club to the queue as a human decision
// rather than resolving it behind their back. The queue listing and the apply
// both ask this one question, so the button demotes exactly the clubs the page
// listed as pending, recomputed from current evidence at the moment it runs.
function clubsPendingRuleDemotion(
  evidence: ClubEvidenceRow[],
  resolutions: Map<string, ResolutionRow>,
): Set<string> {
  const pending = new Set<string>();
  for (const row of evidence) {
    if (row.status !== 'active') continue;
    const res = resolutions.get(`${row.club_id}:crowdsource_viability`);
    if (res && !isStaleDemotion(res, row.status)) continue;
    if (evaluateClubVerdict(row).verdict !== 'defunct_by_rule') continue;
    pending.add(row.club_id);
  }
  return pending;
}

// A demote is a verdict about a club that looked finished. A member claiming or
// joining it puts it back to active, and that contradicts the verdict outright,
// so the verdict stops speaking for the club and the predicates evaluate it
// fresh like any other live club. Without this one admin demote silences a club
// permanently: it leaves both the rules sweep and the working queue, and no
// amount of later evidence brings it back. Only a demotion goes stale this way.
// An archive is terminal, and a dismissal is a judgment about the flags rather
// than about whether the club is alive.
function isStaleDemotion(res: ResolutionRow, clubStatus: string): boolean {
  return res.resolution === 'demoted' && clubStatus === 'active';
}

// Retires every unconfirmed old name on a club's roster, returning the ids of
// the rows changed so the audit entry can name them.
function retireResidue(adminMemberId: string, clubId: string): string[] {
  return (legacyPersonClubAffiliations.delistResidueByClub.all(adminMemberId, clubId) as Array<{ id: string }>)
    .map((r) => r.id);
}

// Applies the rules' demotions, only when an admin presses Apply the Rules, and
// records that admin as the actor: opening the queue changes nothing. The set is
// recomputed from current evidence rather than taken from the page, so a second
// press, or a stale page after another admin applied them, finds nothing left
// and demotes nothing.
function applyRuleDemotions(adminMemberId: string): { demotedCount: number } {
  let demoted = 0;
  const evidence = clubEvidence.listByClub.all(null, null) as ClubEvidenceRow[];
  const pending = clubsPendingRuleDemotion(evidence, getActiveResolutions());

  for (const row of evidence) {
    if (!pending.has(row.club_id)) continue;

    const verdict = evaluateClubVerdict(row);
    const now = new Date().toISOString();
    transaction(() => {
      clubsDb.updateStatus.run('inactive', now, adminMemberId, row.club_id);
      // A demoted club's unconfirmed legacy roster goes with it, exactly as it
      // does when an admin demotes by hand.
      const residueIds = retireResidue(adminMemberId, row.club_id);

      appendAuditEntry({
        actionType: 'club.auto_demoted',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'club',
        entityId: row.club_id,
        reasonText: null,
        // The evidence that decided it, so the row explains itself without a
        // re-run of the rules against data that has since moved on.
        metadata: {
          club_name: row.club_name,
          was_established: verdict.wasEstablished,
          legacy_record_count: row.candidate_row_count,
          ever_hosted_event: verdict.everHostedEvent,
          leader_count: row.leader_count,
          current_member_count: row.current_member_count,
          active_votes: verdict.activeVotes,
          inactive_votes: verdict.inactiveVotes,
          status_before: row.status,
          status_after: 'inactive',
          residue_delisted: residueIds.length,
          roster_row_ids: residueIds,
        },
      });
    });
    demoted += 1;
  }

  return { demotedCount: demoted };
}

// ---------------------------------------------------------------------------
// Leaderless active club predicate
// ---------------------------------------------------------------------------

interface LeaderlessClubRow {
  club_id: string;
  club_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  status: string;
  last_updated: string;
}

function findLeaderlessActiveClubs(): LeaderlessClubRow[] {
  return clubCleanupPredicates.leaderlessActiveClubs.all() as LeaderlessClubRow[];
}

// ---------------------------------------------------------------------------
// Resolution tracking
// ---------------------------------------------------------------------------

interface QuietClubRow {
  club_id: string;
  club_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  status: string;
  latest_sign_at: string;
}

const CONTACT_COLEADERS_ACTION = 'admin.club_cleanup.contact_coleaders';

// When any admin last asked this club's co-leaders whether it is still
// active, so the queue item says so and a second admin does not ask again
// unknowingly.
function findLatestCoLeaderAsk(clubId: string): string | null {
  const row = auditEntries.findLatestForEntity.get(
    'club', clubId, CONTACT_COLEADERS_ACTION, CONTACT_COLEADERS_ACTION,
  ) as { occurred_at: string } | undefined;
  return row?.occurred_at ?? null;
}

interface ResolutionRow {
  club_id: string;
  predicate_name: string;
  resolution: string;
  created_at: string;
  reason_text: string | null;
  parked_by_name: string | null;
}

function getActiveResolutions(): Map<string, ResolutionRow> {
  const rows = clubCleanupResolutions.listAll.all() as ResolutionRow[];
  const map = new Map<string, ResolutionRow>();
  for (const r of rows) {
    map.set(`${r.club_id}:${r.predicate_name}`, r);
  }
  return map;
}

// Candidate queue items carry one predicate name per item type so parking
// on one item never hides the other: the promotable listing and the
// wizard-flag group resolve independently for the same candidate.
const PROMOTABLE_PREDICATE = 'promotable_candidate';
const CANDIDATE_FLAG_PREDICATE = 'candidate_flags';
// A ruling on a possible duplicate is stored under the pair's own key, which
// carries the other record and what both were called.
const DUPLICATE_PREDICATE_PREFIX = 'duplicate:';

// The club-side predicates the working queue assembles. A resolution is keyed
// on club and predicate, and the queue only ever looks up these names, so
// a row stored under any other name can never be matched again: it would sit in
// the parked listing permanently with nothing able to reach it.
const CLUB_PREDICATES: ReadonlySet<string> = new Set([
  'crowdsource_viability', 'leaderless_active', 'quiet', 'member_report',
]);

// A club with co-leaders is quiet once the site has seen no sign of life from
// it for this long: the IFPA Active Player period, which is the sport's own
// measure of a player still being active, and long enough for a club that
// meets only in season or skips a year.
const QUIET_CLUB_DAYS = 730;
const DAY_MS = 24 * 60 * 60 * 1000;

// Candidate-flag items can carry any unpromoted classification (the wizard
// shows a card whenever an affiliation suggests the candidate), so the
// label map covers the full enum, unlike the promotable listing which only
// ever holds onboarding-visible and dormant rows.
const CLASSIFICATION_LABELS: Record<string, string> = {
  pre_populate: 'Pre-populate',
  onboarding_visible: 'Onboarding-visible',
  dormant: 'Dormant',
  junk: 'Junk-flagged',
};

interface CandidateResolutionRow {
  candidate_id: string;
  predicate_name: string;
  resolution: string;
  created_at: string;
  reason_text: string | null;
  parked_by_name: string | null;
}

// A parked club leaves the working queue and does not come back on a clock. It
// comes back when the club's evidence changes, because that is the only new
// information a second look could act on: a member answering a card or leaving
// a note after the park makes the parked judgment stale, so the item returns.
// Anything else stays parked, visible in the parked listing rather than lost.
function isResolved(
  resolutions: Map<string, ResolutionRow>,
  clubId: string,
  predicate: string,
  newestEvidenceAt?: string | null,
  clubStatus?: string,
): boolean {
  const key = `${clubId}:${predicate}`;
  const r = resolutions.get(key);
  if (!r) return false;
  if (r.resolution === 'parked') {
    if (newestEvidenceAt && newestEvidenceAt > r.created_at) return false;
    return true;
  }
  if (clubStatus !== undefined && isStaleDemotion(r, clubStatus)) return false;
  return true;
}

// A parked candidate leaves the working queue on the same terms as a parked
// club: no clock, no window to expire, and a return only when a member says
// something about it after the park. The candidate's evidence is keyed to the
// candidate itself, since an unpromoted candidate has no club row to hang it on.
function isParked(
  res: CandidateResolutionRow | undefined,
  newestEvidenceAt?: string | null,
): boolean {
  if (res?.resolution !== 'parked') return false;
  if (newestEvidenceAt && newestEvidenceAt > res.created_at) return false;
  return true;
}

function parkAnnotationFrom(res: CandidateResolutionRow | undefined): string | null {
  return res?.resolution === 'parked'
    ? `parked by ${res.parked_by_name ?? 'an admin'}${res.reason_text ? `, reason: ${res.reason_text}` : ''}`
    : null;
}

// ---------------------------------------------------------------------------
// Admin cleanup queue page
// ---------------------------------------------------------------------------

export type PredicateSource =
  | 'crowdsource_viability' | 'leaderless_active' | 'quiet' | 'member_report';

// One member's word that a club is no longer active, as the admin row shows
// it: who said so, where they said it, how they are tied to the club, when,
// and in what words. An onboarding answer carries no date or note.
export interface MemberReportView {
  displayName: string;
  sourceLabel: string;
  linkLabel: string | null;
  at: string | null;
  note: string | null;
}

export interface CleanupQueueItem {
  clubId: string;
  clubName: string;
  clubCity: string | null;
  clubRegion: string | null;
  clubCountry: string | null;
  clubStatus: string;
  predicate: PredicateSource;
  predicateLabel: string;
  detail: string;
  recommendedAction: string;
  // Only a leaderless-active item offers the add-co-leader and contact-members
  // controls; the service decides which rows show them so the template branches
  // on a boolean rather than the predicate enum.
  showLeaderlessControls: boolean;
  // Only a quiet-club item offers the ask-the-co-leaders control, and shows
  // when an admin last asked them.
  showQuietControls?: boolean;
  coLeadersAskedOn?: string | null;
  // Opportunity items (the "Needs Leader" list) are a tolerated state, not
  // remediation work: they render as a separate low-priority section and offer
  // no demote or dismiss action, because the rules never demote a club just for
  // having no co-leader and a standing opportunity is not something to dismiss.
  // Archive is offered, for the club an admin has confirmed junk;
  // it is refused while the club still has a member or co-leader, so lacking a
  // co-leader can never on its own retire a club.
  isOpportunity?: boolean;
  // Sort inputs, not rendered: negative-signal weight and the timestamp the
  // item has been open since (the club's last update stands in for predicate
  // items, which carry no dedicated opened-at of their own).
  flagCount: number;
  openSince: string;
  claimLabel: string | null;
  // What members wrote about this club in the wizard, beyond the two fixed
  // answers. Rendered on this admin surface only, and only where it can change
  // a decision: it is the one place free text is worth an admin's attention.
  insightNotes: InsightNoteView[];
  // Only a member-report item carries these: every member who said the club is
  // no longer active, from its page or in onboarding, labelled by source; and a
  // one-click Dismiss, since a report an admin judges false is closed at once.
  memberReports?: MemberReportView[];
  showDismissButton?: boolean;
  // The club's recorded website failed its check, so no page shows it.
  websiteNotWorking?: boolean;
}

export interface InsightNoteView {
  authorDisplayName: string;
  text: string;
  at: string;
}

/** What every row shows beside a record's name, so nobody rules on one unread. */
export interface RowEvidence {
  /** "(inactive per: A, B)", the members whose latest answer was not active. */
  inactiveReporters: string | null;
  /** The club's recorded website failed its check; a record with no club has none checked. */
  websiteNotWorking: boolean;
  insightNotes: InsightNoteView[];
}

// Unconfirmed legacy residue: live clubs that still carry 'pending'
// affiliations. Listed separately from the predicate queue (which never flags
// healthy active clubs) so an admin can de-list residue regardless of club
// status. The age label exposes how long the oldest row has sat so the admin
// applies a long, advisory grace period; nothing here transitions on a timer.
export interface ResidueItem {
  clubId: string;
  clubName: string;
  clubCity: string | null;
  clubRegion: string | null;
  clubCountry: string | null;
  clubStatus: string;
  pendingCount: number;
  oldestPendingAt: string;
  oldestPendingAgeLabel: string;
  claimLabel: string | null;
  /** What members said about the record, and whether its website works. */
  evidence: RowEvidence;
}

interface ResidueRow {
  club_id: string;
  club_name: string;
  club_city: string | null;
  club_region: string | null;
  club_country: string | null;
  club_status: string;
  pending_count: number;
  oldest_pending_at: string;
}

// Clubs store the full state or province name, so that is what the control
// offers and submits. A candidate that already carries one needs no prompt:
// its value descends from the curated club seed and outranks anything an
// admin would supply now.
export function promotionRegionPrompt(
  country: string | null,
  region: string | null,
): { needsRegion: boolean; regionOptions: Array<{ value: string; label: string }> } {
  const subdivisions = subdivisionsForCountry(country ?? '');
  const needsRegion = subdivisions.length > 0 && !region;
  return {
    needsRegion,
    regionOptions: needsRegion ? subdivisions.map((s) => ({ value: s.label, label: s.label })) : [],
  };
}

// Unpromoted non-junk candidates: onboarding_visible / dormant rows with no
// live clubs row yet. Listed so the admin can exercise the override
// promotion path; member-confirmation promotion happens in the wizard.
export interface PromotableCandidateItem {
  candidateId: string;
  displayName: string;
  city: string | null;
  region: string | null;
  country: string | null;
  classificationLabel: string;
  createdAt: string;
  /** Old names on the record nobody has confirmed or turned down. */
  pendingCount: number;
  /** Making a record dormant is offered only while it is not dormant already. */
  canDemote: boolean;
  /** What members said about the record, and whether its website works. */
  evidence: RowEvidence;
  // Set when this candidate was parked before: the annotation tells the next
  // admin who parked it and why.
  parkAnnotation: string | null;
  claimLabel: string | null;
  /**
   * The mirror these candidates came from recorded no state or province, and
   * the country page groups clubs by one only when every club in the country
   * has it, so promoting without it flattens the whole listing. The form asks
   * the admin when the candidate has none and its country uses them.
   */
  needsRegion: boolean;
  regionOptions: Array<{ value: string; label: string }>;
}

// Wizard activity flags about unpromoted candidates, grouped per candidate.
// These are the activity signals a member leaves while declining or
// correcting a card whose club candidate has no live clubs row yet; they
// cannot feed the viability gates (no club to evaluate), so the queue
// surfaces them for human judgment. Counting matches the gates: one signal
// per member, latest signal wins. Negative-reporter names are admin-only.
export interface CandidateFlagItem {
  candidateId: string;
  displayName: string;
  city: string | null;
  region: string | null;
  country: string | null;
  classificationLabel: string;
  detail: string;
  flagCount: number;
  oldestFlagAt: string;
  parkAnnotation: string | null;
  claimLabel: string | null;
  insightNotes: InsightNoteView[];
}

// Junk-flagged candidates awaiting an admin verdict. Junk never renders on
// any public surface; the queue is where an admin confirms the verdict or
// rescues the candidate back to dormant.
export interface JunkCandidateItem {
  candidateId: string;
  displayName: string;
  city: string | null;
  region: string | null;
  country: string | null;
  createdAt: string;
  /** Old names on the record nobody has confirmed or turned down. */
  pendingCount: number;
  claimLabel: string | null;
  /** What members said about the record, and whether its website works. */
  evidence: RowEvidence;
}

export interface CleanupQueueFilter {
  category?: string;
  region?: string;
  sort?: string;
  // Carries the outcome of the action that redirected here, so an action that
  // did nothing says so. A resolve that lost a race to another admin is a
  // no-op, and without this it is indistinguishable from one that applied. The
  // tone travels with the sentence: the same flash kind also carries successes
  // and refusals written by the member-facing club surfaces.
  actionNotice?: OutcomeNoticeView | null;
}

interface FilterOption {
  value: string;
  label: string;
  selected: boolean;
}

interface CleanupQueueFilters {
  category: string | null;
  region: string | null;
  sort: string | null;
  categoryOptions: FilterOption[];
  sortOptions: FilterOption[];
  isFiltered: boolean;
}

// Predicate items render grouped by category, collapsed by default; the
// admin expands a group to its per-row table. The predicate key lets the
// group header carry its bulk-park form.
interface CleanupQueueItemGroup {
  label: string;
  predicate: PredicateSource;
  count: number;
  items: CleanupQueueItem[];
  // Marks the low-priority "Needs Leader" opportunity section; the template
  // renders its explanatory framing and withholds the remediation actions.
  isOpportunity?: boolean;
}

// A club the rules would demote when an admin presses Apply the Rules.
export interface RuleDemotionItem {
  clubId: string;
  clubName: string;
  clubCity: string | null;
  clubCountry: string | null;
  openSince: string;
  /** What members said about the record, and whether its website works. */
  evidence: RowEvidence;
}

interface CleanupQueueContent {
  itemGroups: CleanupQueueItemGroup[];
  duplicates: DuplicateQueueItem[];
  totalItems: number;
  /** Nothing at all is open, whatever the filter hides from the listings. */
  nothingOpen: boolean;
  // Listed in full and never filtered, because the button demotes every one of
  // them: a filtered list would hide clubs the admin is about to demote.
  ruleDemotions: RuleDemotionItem[];
  ruleDemotionCount: number;
  residue: ResidueItem[];
  candidates: PromotableCandidateItem[];
  junkCandidates: JunkCandidateItem[];
  candidateFlags: CandidateFlagItem[];
  // Parked clubs and their count, always shown whole so the admin can see that
  // parking hid nothing permanently.
  parked: ParkedItem[];
  parkedCount: number;
  // Notes a member wrote about clubs in their area rather than about one club
  // the wizard named. They belong to no queue row, so without their own section
  // they would be collected and never read.
  areaInsights: AreaInsightView[];
  filters: CleanupQueueFilters;
}

export interface AreaInsightView {
  authorDisplayName: string;
  authorLocation: string;
  text: string;
  at: string;
}

export interface BacklogBadge {
  openCount: number;
  oldestOpenAt: string | null;
  oldestOpenAgeLabel: string | null;
  hasBacklog: boolean;
  /** The queue's two halves, counted apart. A club with no co-leader is a
   *  tolerated state and an opportunity, not remediation work, and before
   *  members have claimed their clubs it matches most of the active universe.
   *  Blended into one figure it reads as a backlog nobody could ever work
   *  down, which is the opposite of what the queue is telling an admin. */
  reviewCount: number;
  opportunityCount: number;
  /** Age of the oldest item that actually wants a decision. Opportunities are
   *  excluded for the same reason: an old one is not a queue falling behind. */
  oldestReviewOpenAt: string | null;
  oldestReviewOpenAgeLabel: string | null;
}

function monthsAgeLabel(since: string): string {
  const months = Math.max(
    0,
    Math.floor((Date.now() - new Date(since).getTime()) / (1000 * 60 * 60 * 24 * 30)),
  );
  if (months < 1) return 'under 1 month';
  return `${months} month${months === 1 ? '' : 's'}`;
}

/** One record of a possible duplicate, with what an administrator compares it by. */
export interface DuplicateSideView {
  name: string;
  /** The club's admin record; null for an old record, which has none. */
  recordHref: string | null;
  isOldRecord: boolean;
  location: string;
  facts: string;
}

export interface DuplicateQueueItem {
  /** Names the pair as it reads now; a ruling is stored under it. */
  pairKey: string;
  sides: DuplicateSideView[];
  sameName: boolean;
  combineHref: string;
  claimLabel: string | null;
  claimItemType: 'club' | 'candidate';
  claimItemId: string;
  // Filter and sort inputs, not rendered.
  region: string | null;
  country: string | null;
  openSince: string;
}

/** A record as the cleanup queue's links and forms name it. */
export function clubRecordToken(ref: ClubRecordRef): string {
  return `${ref.kind}:${ref.id}`;
}

export function readClubRecordToken(raw: string): ClubRecordRef | null {
  const [kind, ...id] = raw.split(':');
  return (kind === 'club' || kind === 'old_record') && id.length > 0 && id.join(':') !== ''
    ? { kind, id: id.join(':') }
    : null;
}

/**
 * What each record holds, so two can be told apart or recognised side by side.
 * Beside a listed club, an old record also says how many members called it that
 * club at sign-up.
 */
export function duplicateSideView(side: DuplicateSide, other?: DuplicateSide): DuplicateSideView {
  const location = [side.city, side.region, side.country].filter(Boolean).join(', ');
  const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (side.kind === 'old_record') {
    const row = clubCombine.readOldRecordFacts.get(side.id) as {
      people: number; events: number; last_year: number | null;
    };
    const same = other?.kind === 'club'
      ? (clubCombine.countSameClubAnswers.get(side.id, other.id) as { n: number }).n
      : 0;
    return {
      name: side.name, recordHref: null, isOldRecord: true, location,
      facts: [
        count(row.people, 'past member'),
        count(row.events, 'event'),
        row.last_year ? `last dated ${row.last_year}` : 'no dates',
        ...(same > 0 ? [`${count(same, 'member')} said at sign-up that this is the listed club`] : []),
      ].join('; '),
    };
  }
  const row = (clubEvidence.listByClub.all(side.id, side.id) as ClubEvidenceRow[])[0];
  // No member is left out, so this is the newest sign from anyone.
  const sign = (clubMemberReports.latestOtherSignForClub.get(side.id, '') as { latest_sign_at: string }).latest_sign_at;
  return {
    name: side.name, recordHref: `/admin/clubs/${side.id}`, isOldRecord: false, location,
    facts: [
      count(row?.current_member_count ?? 0, 'member'),
      count(row?.leader_count ?? 0, 'co-leader'),
      count(row?.hosted_event_count ?? 0, 'event'),
      sign ? `last sign of life ${sign.slice(0, 10)}` : 'no sign of life',
    ].join('; '),
  };
}

interface AssembledQueue {
  items: CleanupQueueItem[];
  duplicates: DuplicateQueueItem[];
  ruleDemotions: RuleDemotionItem[];
  residue: ResidueItem[];
  candidates: PromotableCandidateItem[];
  junkCandidates: JunkCandidateItem[];
  candidateFlags: CandidateFlagItem[];
  parked: ParkedItem[];
}

// A parked club: out of the working queue, never out of sight. The listing is
// how parking stays honest, since nothing expires to bring the item back. It
// says who parked it, why, and when, and any club whose evidence changes after
// that moment rejoins the working queue on its own.
// Carries a club or an unpromoted candidate: both are parked from this queue
// and both must stay visible afterwards, so the listing is keyed by whichever
// id the resolution holds and the name and location columns serve both.
export interface ParkedItem {
  clubId: string | null;
  candidateId: string | null;
  clubName: string;
  clubCity: string | null;
  clubCountry: string | null;
  predicateLabel: string;
  parkedByLabel: string;
  parkedAt: string;
  reasonText: string | null;
}

// Member-authored notes for one club or candidate, newest first, shaped for
// the admin row. Purged text is already excluded by the read.
function insightNotesFor(rows: unknown[]): InsightNoteView[] {
  return (rows as Array<{ note_text: string; author_display_name: string; created_at: string }>)
    .map((r) => ({
      authorDisplayName: r.author_display_name,
      text: r.note_text,
      at: r.created_at.slice(0, 10),
    }));
}

// Negative signals are rare and admins judge them by who sent them, so queue
// items name the members whose latest signal was negative. Admin queue
// only: signal authorship is never exposed on public surfaces.
function negativeReporterSuffix(
  reporters: Array<{ display_name: string; activity_signal: string }>,
): string {
  const saidInactive = reporters.filter((r) => r.activity_signal === 'not_active').map((r) => r.display_name);
  return saidInactive.length ? ` (inactive per: ${saidInactive.join(', ')})` : '';
}

function inactiveReportersOf(rows: unknown[]): string | null {
  return negativeReporterSuffix(rows as Array<{ display_name: string; activity_signal: string }>).trim() || null;
}

function clubRowEvidence(clubId: string, club: ClubEvidenceRow | undefined): RowEvidence {
  return {
    inactiveReporters: inactiveReportersOf(clubViabilitySignals.listNegativeWizardReportersByClub.all(clubId)),
    websiteNotWorking: club?.url_quarantined === 1,
    insightNotes: insightNotesFor(clubInsightNotes.listByClub.all(clubId)),
  };
}

function candidateRowEvidence(candidateId: string): RowEvidence {
  return {
    inactiveReporters: inactiveReportersOf(clubViabilitySignals.listNegativeCandidateReporters.all(candidateId)),
    websiteNotWorking: false,
    insightNotes: insightNotesFor(clubInsightNotes.listByCandidate.all(candidateId)),
  };
}

// ---------------------------------------------------------------------------
// Concurrent-admin claim markers
// ---------------------------------------------------------------------------

const CLAIM_STALE_MINUTES = 30;

interface ClaimRow {
  item_type: string;
  item_id: string;
  claimed_at: string;
  claimed_by_name: string;
}

function loadActiveClaims(): Map<string, ClaimRow> {
  const cutoff = new Date(Date.now() - CLAIM_STALE_MINUTES * 60 * 1000).toISOString();
  const map = new Map<string, ClaimRow>();
  for (const r of clubCleanupClaims.listActiveClaims.all(cutoff) as ClaimRow[]) {
    map.set(`${r.item_type}:${r.item_id}`, r);
  }
  return map;
}

function claimLabelFrom(
  claims: Map<string, ClaimRow>,
  itemType: 'club' | 'candidate',
  itemId: string,
): string | null {
  const c = claims.get(`${itemType}:${itemId}`);
  if (!c) return null;
  return `claimed by ${c.claimed_by_name} at ${formatUtcTimestamp(c.claimed_at)}`;
}

interface MemberReportRow {
  id: string;
  club_id: string;
  member_id: string;
  reported_at: string;
  note_text: string | null;
  display_name: string;
  club_name: string;
  city: string | null;
  region: string | null;
  country: string | null;
  status: string;
  is_current_member: number;
  is_former_member: number;
  in_legacy_records: number;
  club_current_member_count: number;
  latest_other_sign_at: string;
}

function reporterLinkLabel(r: MemberReportRow): string {
  if (r.is_current_member) return 'current member';
  if (r.is_former_member) return 'former member';
  if (r.in_legacy_records) return 'in the old club records';
  return 'no link to this club';
}

// Whether one standing report reaches an administrator, from facts rather than
// weights. A sign of life from anyone else after the report clears it: the club
// has answered it. A sign of life within the last year holds it: recent
// activity outweighs one member's word, and the report waits rather than
// vanishing, surfacing once that activity ages out. Otherwise the reporter's
// tie to the club decides. A current or former member, or someone the old
// footbag.org records place in the club, is one of the people who would know,
// so their word reaches an admin. A member with no tie to the club is heard
// only once the club lists no current members either; while it still has
// members who have not said it is gone, an outsider saying so is the case
// most likely to be mistaken or malicious.
function reportSurfaces(r: MemberReportRow, recentCutoff: string): boolean {
  if (r.latest_other_sign_at > r.reported_at) return false;
  if (r.latest_other_sign_at >= recentCutoff) return false;
  const linked = r.is_current_member === 1 || r.is_former_member === 1 || r.in_legacy_records === 1;
  return linked || r.club_current_member_count === 0;
}

// One queue row per club that at least one surfacing report names. The row
// lists every standing report on the club the club has not since answered,
// with the members who said "not active" in onboarding beside them, so the
// admin judges every voice in one place. The co-leaders are named, so the
// admin can tell at a glance whether this looks like a real club. A park or
// dismissal holds until a report filed after it.
function memberReportItems(
  resolutions: Map<string, ResolutionRow>,
  claims: Map<string, ClaimRow>,
  pendingRuleDemotion: Set<string>,
): CleanupQueueItem[] {
  const recentCutoff = clubReportRecentCutoff();
  const byClub = new Map<string, MemberReportRow[]>();
  for (const r of clubMemberReports.listStandingForQueue.all() as MemberReportRow[]) {
    if (r.latest_other_sign_at > r.reported_at) continue;
    const rows = byClub.get(r.club_id) ?? [];
    rows.push(r);
    byClub.set(r.club_id, rows);
  }

  const items: CleanupQueueItem[] = [];
  for (const [clubId, rows] of byClub) {
    if (!rows.some((r) => reportSurfaces(r, recentCutoff))) continue;
    if (pendingRuleDemotion.has(clubId)) continue;
    const newestReportAt = rows.reduce((a, r) => (r.reported_at > a ? r.reported_at : a), '');
    const resolution = resolutions.get(`${clubId}:member_report`);
    if (resolution && resolution.created_at >= newestReportAt) continue;

    const first = rows[0];
    const reports: MemberReportView[] = rows.map((r) => ({
      displayName: r.display_name,
      sourceLabel: 'club page',
      linkLabel: reporterLinkLabel(r),
      at: r.reported_at.slice(0, 10),
      note: r.note_text,
    }));
    const onboarding = clubViabilitySignals.listNegativeWizardReportersByClub.all(clubId) as
      Array<{ display_name: string; activity_signal: string }>;
    for (const o of onboarding) {
      reports.push({ displayName: o.display_name, sourceLabel: 'onboarding', linkLabel: null, at: null, note: null });
    }
    const leaders = clubLeaders.listCurrentLeadersForClubPage.all(clubId) as Array<{ display_name: string }>;
    const oldestReportAt = rows.reduce((a, r) => (r.reported_at < a ? r.reported_at : a), newestReportAt);

    items.push({
      clubId,
      clubName: first.club_name,
      clubCity: first.city,
      clubRegion: first.region,
      clubCountry: first.country,
      clubStatus: first.status,
      predicate: 'member_report',
      predicateLabel: 'Reported by members as no longer active',
      detail: leaders.length
        ? `Co-leaders: ${leaders.map((l) => l.display_name).join(', ')}`
        : 'No co-leaders',
      recommendedAction: 'Make inactive, or dismiss the report',
      showLeaderlessControls: false,
      showQuietControls: leaders.length > 0,
      coLeadersAskedOn: null,
      flagCount: rows.length,
      openSince: oldestReportAt,
      claimLabel: claimLabelFrom(claims, 'club', clubId),
      insightNotes: insightNotesFor(clubInsightNotes.listByClub.all(clubId)),
      memberReports: reports,
      showDismissButton: true,
    });
  }
  return items;
}

// Single assembly point for everything the queue surfaces. The backlog badge
// counts the same arrays the queue page renders, so the badge can never
// disagree with what the admin finds after clicking through.
function assembleQueue(prefetched?: {
  evidence: ClubEvidenceRow[];
  resolutions: Map<string, ResolutionRow>;
}): AssembledQueue {
  // The caller may already hold both; calling with nothing reads them here,
  // which is what the badge and the bulk actions do.
  const resolutions = prefetched?.resolutions ?? getActiveResolutions();
  const claims = loadActiveClaims();
  const items: CleanupQueueItem[] = [];

  // One read of every club's evidence, used for two things: the newest moment a
  // member said anything about a club (which is what un-parks it), and the club
  // names the parked listing shows.
  const evidenceByClub = new Map<string, ClubEvidenceRow>();
  for (const row of prefetched?.evidence ?? (clubEvidence.listByClub.all(null, null) as ClubEvidenceRow[])) {
    evidenceByClub.set(row.club_id, row);
  }
  const newestEvidenceFor = (clubId: string): string | null =>
    evidenceByClub.get(clubId)?.newest_evidence_at ?? null;

  // A club the rules would demote is listed once, in its own section for the
  // Apply the Rules button, and left out of every other listing here, so no
  // club asks the admin for two decisions at once.
  const pendingRuleDemotion = clubsPendingRuleDemotion(
    [...evidenceByClub.values()],
    resolutions,
  );
  const ruleDemotions: RuleDemotionItem[] = [...evidenceByClub.values()]
    .filter((row) => pendingRuleDemotion.has(row.club_id))
    .map((row) => ({
      clubId: row.club_id,
      clubName: row.club_name,
      clubCity: row.city,
      clubCountry: row.country,
      openSince: row.club_updated_at,
      evidence: clubRowEvidence(row.club_id, row),
    }))
    .sort((a, b) => a.clubName.localeCompare(b.clubName));

  // Only a club whose own record contradicts the member who wrote it off
  // reaches an admin as a decision. Everything the rules settle is listed for
  // the Apply the Rules button or deliberately left alone, so nothing here is
  // paperwork.
  for (const row of evidenceByClub.values()) {
    // An inactive club has already had the decision this item asks for.
    if (row.status === 'inactive') continue;
    if (isResolved(resolutions, row.club_id, 'crowdsource_viability', newestEvidenceFor(row.club_id), row.status)) continue;
    const verdict = evaluateClubVerdict(row);
    if (verdict.verdict !== 'needs_review') continue;

    const reporters = clubViabilitySignals.listNegativeWizardReportersByClub.all(row.club_id) as
      Array<{ display_name: string; activity_signal: string }>;
    const reporterSuffix = negativeReporterSuffix(reporters);

    // The two or three facts behind the verdict, and nothing else: what the
    // member said, and what the club's own record says back.
    const contradiction = verdict.adminPromoted
      ? 'an admin promoted this club from the legacy record'
      : verdict.wasEstablished
        ? 'the club was an established club at import'
        : verdict.everHostedEvent
          ? 'the club has hosted an event'
          : 'a member left a note about it';
    // A club can also reach review on a note alone, with nobody having reported
    // it inactive, so the row says what actually brought it here.
    const detail = verdict.inactiveVotes > 0
      ? `Reported inactive${reporterSuffix}, but ${contradiction}`
      : 'A member left a note about this club';

    items.push({
      clubId: row.club_id,
      clubName: row.club_name,
      clubCity: row.city,
      clubRegion: row.region,
      clubCountry: row.country,
      clubStatus: row.status,
      predicate: 'crowdsource_viability',
      predicateLabel: 'Reported inactive, record disagrees',
      detail,
      recommendedAction: 'Make inactive, or dismiss the report',
      showLeaderlessControls: false,
      flagCount: verdict.inactiveVotes,
      openSince: row.club_updated_at,
      claimLabel: claimLabelFrom(claims, 'club', row.club_id),
      insightNotes: insightNotesFor(clubInsightNotes.listByClub.all(row.club_id)),
    });
  }

  items.push(...memberReportItems(resolutions, claims, pendingRuleDemotion));

  // A club with co-leaders the site has heard nothing from for the quiet
  // period. Nothing applies this item: the admin asks the co-leaders, and
  // decides. Any sign of life clears it, because the predicate is evaluated
  // fresh on each open; a park or dismissal holds until a sign later than it,
  // so a club that goes quiet again after one comes back.
  const quietCutoff = new Date(Date.now() - QUIET_CLUB_DAYS * DAY_MS).toISOString();
  const quietRows = clubCleanupPredicates.quietClubCandidates.all() as QuietClubRow[];
  for (const row of quietRows) {
    if (row.latest_sign_at >= quietCutoff) continue;
    if (pendingRuleDemotion.has(row.club_id)) continue;
    const resolution = resolutions.get(`${row.club_id}:quiet`);
    if (resolution && resolution.created_at >= row.latest_sign_at
      && !isStaleDemotion(resolution, row.status)) continue;
    const asked = findLatestCoLeaderAsk(row.club_id);
    const quietSince = new Date(Date.parse(row.latest_sign_at) + QUIET_CLUB_DAYS * DAY_MS).toISOString();
    items.push({
      clubId: row.club_id,
      clubName: row.club_name,
      clubCity: row.city,
      clubRegion: row.region,
      clubCountry: row.country,
      clubStatus: row.status,
      predicate: 'quiet',
      predicateLabel: 'Quiet for Two Years',
      detail: `No sign of life since ${row.latest_sign_at.slice(0, 10)}`
        + (asked ? `; co-leaders asked on ${asked.slice(0, 10)}` : ''),
      recommendedAction: 'Ask the co-leaders, then make inactive, park or dismiss',
      showLeaderlessControls: false,
      showQuietControls: true,
      coLeadersAskedOn: asked ? asked.slice(0, 10) : null,
      flagCount: 0,
      openSince: quietSince,
      claimLabel: claimLabelFrom(claims, 'club', row.club_id),
      insightNotes: insightNotesFor(clubInsightNotes.listByClub.all(row.club_id)),
    });
  }

  // Leaderless clubs come LAST: leaderless is a tolerated state, not a defect,
  // so these render as a separate low-priority "Needs Leader" opportunity
  // section beneath the review items rather than as remediation work. Before
  // members have claimed their clubs this matches nearly the whole active
  // universe, which is exactly why it must not read as a review backlog.
  const leaderless = findLeaderlessActiveClubs();
  for (const row of leaderless) {
    // A club about to be demoted is not an opportunity to find it a leader.
    if (pendingRuleDemotion.has(row.club_id)) continue;
    if (isResolved(resolutions, row.club_id, 'leaderless_active', newestEvidenceFor(row.club_id), row.status)) continue;
    items.push({
      clubId: row.club_id,
      clubName: row.club_name,
      clubCity: row.city,
      clubRegion: row.region,
      clubCountry: row.country,
      clubStatus: row.status,
      predicate: 'leaderless_active',
      predicateLabel: 'Needs Leader',
      detail: 'Active club with no co-leader yet; a tolerated state, and an opportunity, not a problem to fix',
      recommendedAction: 'Add a co-leader, invite members to volunteer, or park',
      showLeaderlessControls: true,
      isOpportunity: true,
      flagCount: 0,
      openSince: row.last_updated,
      claimLabel: claimLabelFrom(claims, 'club', row.club_id),
      insightNotes: insightNotesFor(clubInsightNotes.listByClub.all(row.club_id)),
    });
  }

  for (const item of items) {
    item.websiteNotWorking = evidenceByClub.get(item.clubId)?.url_quarantined === 1;
  }

  // Residue for a club the rules are about to demote is retired by that
  // demotion, so it is not admin work either.
  const residueRows = (legacyPersonClubAffiliations.listUnconfirmedResidueByClub.all() as ResidueRow[])
    .filter((r) => !pendingRuleDemotion.has(r.club_id));
  const residue: ResidueItem[] = residueRows.map((r) => ({
    clubId: r.club_id,
    clubName: r.club_name,
    clubCity: r.club_city,
    clubRegion: r.club_region,
    clubCountry: r.club_country,
    clubStatus: r.club_status,
    pendingCount: r.pending_count,
    oldestPendingAt: r.oldest_pending_at,
    oldestPendingAgeLabel: monthsAgeLabel(r.oldest_pending_at),
    claimLabel: claimLabelFrom(claims, 'club', r.club_id),
    evidence: clubRowEvidence(r.club_id, evidenceByClub.get(r.club_id)),
  }));

  const candidateRows = legacyClubCandidates.listPromotableForQueue.all() as Array<{
    id: string;
    display_name: string;
    city: string | null;
    region: string | null;
    country: string | null;
    classification: 'onboarding_visible' | 'dormant';
    created_at: string;
    pending_count: number;
  }>;
  const candidateResolutions = new Map<string, CandidateResolutionRow>();
  for (const r of candidateCleanupResolutions.listAll.all() as CandidateResolutionRow[]) {
    candidateResolutions.set(`${r.candidate_id}:${r.predicate_name}`, r);
  }
  const newestCandidateEvidence = new Map<string, string | null>();
  for (const r of candidateEvidence.newestByCandidate.all() as Array<{
    candidate_id: string; newest_evidence_at: string | null;
  }>) {
    newestCandidateEvidence.set(r.candidate_id, r.newest_evidence_at);
  }
  const newestEvidenceForCandidate = (candidateId: string): string | null =>
    newestCandidateEvidence.get(candidateId) ?? null;

  const candidates: PromotableCandidateItem[] = [];
  for (const r of candidateRows) {
    const res = candidateResolutions.get(`${r.id}:${PROMOTABLE_PREDICATE}`);
    if (isParked(res, newestEvidenceForCandidate(r.id))) continue;
    candidates.push({
      candidateId: r.id,
      displayName: r.display_name,
      city: r.city,
      region: r.region,
      country: r.country,
      classificationLabel: r.classification === 'dormant' ? 'Dormant' : 'Onboarding-visible',
      createdAt: r.created_at,
      pendingCount: r.pending_count,
      canDemote: r.classification === 'onboarding_visible',
      evidence: candidateRowEvidence(r.id),
      parkAnnotation: parkAnnotationFrom(res),
      claimLabel: claimLabelFrom(claims, 'candidate', r.id),
      ...promotionRegionPrompt(r.country, r.region),
    });
  }

  // Wizard flags about unpromoted candidates, grouped per candidate. Rows
  // here are candidate-keyed signals only; club-keyed signals stay with the
  // viability gates above, so a signal never surfaces twice. Dismiss is
  // terminal; a parked candidate stays listed with who parked it.
  const flagRows = clubViabilitySignals.listCandidatesWithFlags.all() as Array<{
    candidate_id: string;
    display_name: string;
    city: string | null;
    region: string | null;
    country: string | null;
    classification: string;
    oldest_flag_at: string;
    active_count: number;
    not_active_count: number;
    total_count: number;
  }>;
  const candidateFlags: CandidateFlagItem[] = [];
  for (const r of flagRows) {
    const res = candidateResolutions.get(`${r.candidate_id}:${CANDIDATE_FLAG_PREDICATE}`);
    if (res?.resolution === 'dismissed') continue;
    if (isParked(res, newestEvidenceForCandidate(r.candidate_id))) continue;
    const reporters = clubViabilitySignals.listNegativeCandidateReporters.all(r.candidate_id) as
      Array<{ display_name: string; activity_signal: string }>;
    candidateFlags.push({
      candidateId: r.candidate_id,
      displayName: r.display_name,
      city: r.city,
      region: r.region,
      country: r.country,
      classificationLabel: CLASSIFICATION_LABELS[r.classification] ?? r.classification,
      detail: `${r.active_count} active, ${r.not_active_count} inactive${negativeReporterSuffix(reporters)}`,
      flagCount: r.not_active_count,
      oldestFlagAt: r.oldest_flag_at,
      parkAnnotation: parkAnnotationFrom(res),
      claimLabel: claimLabelFrom(claims, 'candidate', r.candidate_id),
      insightNotes: insightNotesFor(clubInsightNotes.listByCandidate.all(r.candidate_id)),
    });
  }

  const junkRows = legacyClubCandidates.listJunkForQueue.all() as Array<{
    id: string;
    display_name: string;
    city: string | null;
    region: string | null;
    country: string | null;
    created_at: string;
    pending_count: number;
  }>;
  const junkCandidates: JunkCandidateItem[] = junkRows.map((r) => ({
    candidateId: r.id,
    displayName: r.display_name,
    city: r.city,
    region: r.region,
    country: r.country,
    createdAt: r.created_at,
    pendingCount: r.pending_count,
    claimLabel: claimLabelFrom(claims, 'candidate', r.id),
    evidence: candidateRowEvidence(r.id),
  }));

  // Parked clubs, listed rather than lost. A park drops off this listing only
  // when the working queue above has actually taken the club back, which is
  // checked against the rows that queue really holds rather than inferred from
  // the club having newer evidence. Newer evidence is necessary for a return
  // but not sufficient: a club whose verdict the rules can settle, or one no
  // longer leaderless, never rejoins the working queue, and inferring that it
  // had is what left such a club showing nowhere at all.
  const workingQueueKeys = new Set(items.map((i) => `${i.clubId}:${i.predicate}`));
  const parked: ParkedItem[] = [];

  // Pairs that may be one club. A ruling is stored against the pair as it read
  // when it was made, so "different clubs" and a park both lapse by themselves
  // once either record's name or city changes; a ruling on a pair that no longer
  // matches has nothing left to say and shows nowhere.
  const duplicates: DuplicateQueueItem[] = [];
  for (const pair of listPossibleDuplicatePairs()) {
    const [first, second] = pair.sides;
    if (pair.sides.some((s) => s.kind === 'club' && pendingRuleDemotion.has(s.id))) continue;
    const ruling = (first.kind === 'club' ? resolutions : candidateResolutions).get(`${first.id}:${pair.key}`);
    if (ruling?.resolution === 'parked') {
      parked.push({
        clubId: null,
        candidateId: null,
        clubName: `${first.name} and ${second.name}`,
        clubCity: first.city,
        clubCountry: first.country,
        predicateLabel: 'Possible Duplicates',
        parkedByLabel: ruling.parked_by_name ?? 'an admin',
        parkedAt: ruling.created_at.slice(0, 10),
        reasonText: ruling.reason_text,
      });
    }
    if (ruling) continue;
    const claimItemType = first.kind === 'club' ? 'club' : 'candidate';
    duplicates.push({
      pairKey: `${clubRecordToken(first)}|${clubRecordToken(second)}`,
      sides: [duplicateSideView(first, second), duplicateSideView(second, first)],
      sameName: pair.strength === 'certain',
      combineHref: combineHref(first, second),
      claimLabel: claimLabelFrom(claims, claimItemType, first.id),
      claimItemType,
      claimItemId: first.id,
      region: first.region,
      country: first.country,
      openSince: pairOpenSince(pair),
    });
  }
  // Two records with one name are nearly always one club, so they come first.
  duplicates.sort((a, b) => Number(b.sameName) - Number(a.sameName)
    || a.sides[0].name.localeCompare(b.sides[0].name));

  for (const r of resolutions.values()) {
    if (r.resolution !== 'parked' || r.predicate_name.startsWith(DUPLICATE_PREDICATE_PREFIX)) continue;
    if (workingQueueKeys.has(`${r.club_id}:${r.predicate_name}`)) continue;
    const evidence = evidenceByClub.get(r.club_id);
    // The evidence read covers live clubs only, so a club archived since the
    // park has no row there and would render its bare id. Fetch the name
    // directly rather than showing an admin an identifier.
    const fallback = evidence
      ? null
      : clubsDb.findById.get(r.club_id) as
        | { name: string; city: string | null; country: string | null } | undefined;
    parked.push({
      clubId: r.club_id,
      candidateId: null,
      clubName: evidence?.club_name ?? fallback?.name ?? r.club_id,
      clubCity: evidence?.city ?? fallback?.city ?? null,
      clubCountry: evidence?.country ?? fallback?.country ?? null,
      predicateLabel: PARKED_PREDICATE_LABELS[r.predicate_name] ?? r.predicate_name,
      parkedByLabel: r.parked_by_name ?? 'an admin',
      parkedAt: r.created_at.slice(0, 10),
      reasonText: r.reason_text,
    });
  }

  // Parked candidates belong here for the same reason parked clubs do. The
  // loops above drop them from the working queue, so without this they would
  // show on no surface at all and be indistinguishable from a terminal
  // dismissal outside the database. Their name and location come from the
  // candidate rows already read for those loops.
  const candidateMeta = new Map<string, { name: string; city: string | null; country: string | null }>();
  for (const r of candidateRows) {
    candidateMeta.set(r.id, { name: r.display_name, city: r.city, country: r.country });
  }
  for (const r of flagRows) {
    if (!candidateMeta.has(r.candidate_id)) {
      candidateMeta.set(r.candidate_id, { name: r.display_name, city: r.city, country: r.country });
    }
  }
  // Same membership test the club listing above uses, and for the same reason:
  // a park leaves this listing only once the working queue has really taken the
  // candidate back. Newer evidence is necessary for that return but not
  // sufficient, because a candidate that has since been promoted, archived or
  // confirmed junk leaves the working listings for good; dropping it here on
  // the evidence comparison alone would leave it showing on no surface at all.
  const workingCandidateKeys = new Set<string>([
    ...candidates.map((c) => `${c.candidateId}:${PROMOTABLE_PREDICATE}`),
    ...candidateFlags.map((c) => `${c.candidateId}:${CANDIDATE_FLAG_PREDICATE}`),
  ]);
  for (const r of candidateResolutions.values()) {
    if (r.resolution !== 'parked' || r.predicate_name.startsWith(DUPLICATE_PREDICATE_PREFIX)) continue;
    if (workingCandidateKeys.has(`${r.candidate_id}:${r.predicate_name}`)) continue;
    // A candidate retired since the park is in none of the row sets read above,
    // so its name has to be fetched directly. Without this the row renders its
    // bare id, which names nothing an admin can act on. Bounded by the number
    // of parked-and-retired candidates, which is small by construction.
    if (!candidateMeta.has(r.candidate_id)) {
      const row = legacyClubCandidates.findById.get(r.candidate_id) as
        | { display_name: string; city: string | null; country: string | null } | undefined;
      if (row) {
        candidateMeta.set(r.candidate_id, {
          name: row.display_name, city: row.city, country: row.country,
        });
      }
    }
    const meta = candidateMeta.get(r.candidate_id);
    parked.push({
      clubId: null,
      candidateId: r.candidate_id,
      clubName: meta?.name ?? r.candidate_id,
      clubCity: meta?.city ?? null,
      clubCountry: meta?.country ?? null,
      predicateLabel: PARKED_PREDICATE_LABELS[r.predicate_name] ?? r.predicate_name,
      parkedByLabel: r.parked_by_name ?? 'an admin',
      parkedAt: r.created_at.slice(0, 10),
      reasonText: r.reason_text,
    });
  }

  parked.sort((a, b) => a.clubName.localeCompare(b.clubName));

  return { items, duplicates, ruleDemotions, residue, candidates, junkCandidates, candidateFlags, parked };
}

function combineHref(a: ClubRecordRef, b: ClubRecordRef): string {
  const p = new URLSearchParams({ first: clubRecordToken(a), second: clubRecordToken(b) });
  return `/admin/club-cleanup/combine?${p.toString()}`;
}

// When the pair came to be: the later of the two records' arrival, since until
// then there was nothing to duplicate.
function pairOpenSince(pair: DuplicatePair): string {
  return pair.sides
    .map((s) => (clubCombine.readArrival.get(s.id, s.id) as { created_at: string }).created_at)
    .reduce((a, b) => (a > b ? a : b));
}

const PARKED_PREDICATE_LABELS: Record<string, string> = {
  crowdsource_viability: 'Crowdsource Viability',
  leaderless_active: 'Needs Leader',
  quiet: 'Quiet for Two Years',
  member_report: 'Reported by members as no longer active',
  promotable_candidate: 'Promotable Candidate',
  candidate_flags: 'Wizard Flags by Candidate',
};

// ---------------------------------------------------------------------------
// Queue filter and sort
// ---------------------------------------------------------------------------

const CATEGORY_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'possible_duplicate', label: 'Possible Duplicates' },
  { value: 'crowdsource_viability', label: 'Crowdsource Viability' },
  { value: 'leaderless_active', label: 'Needs Leader' },
  { value: 'quiet', label: 'Quiet for Two Years' },
  { value: 'member_report', label: 'Reported by members as no longer active' },
  { value: 'candidate_flag', label: 'Wizard Flags by Candidate' },
  { value: 'residue', label: 'Unconfirmed Residue' },
  { value: 'candidate', label: 'Promotable Candidates' },
  { value: 'junk_candidate', label: 'Junk-flagged Candidates' },
];

const SORT_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'age', label: 'Age (Oldest First)' },
  { value: 'category', label: 'Category' },
  { value: 'region', label: 'Region' },
  { value: 'flag_count', label: 'Flag Count' },
  { value: 'source', label: 'Source Surface' },
];

// Unknown query values fall back to "no filter" rather than erroring: the
// queue is an admin working surface and a stale bookmark must still render.
function normalizeFilter(filter: CleanupQueueFilter | undefined): {
  category: string | null;
  region: string | null;
  sort: string | null;
} {
  const category = CATEGORY_OPTIONS.some((o) => o.value === filter?.category)
    ? filter!.category!
    : null;
  const sort = SORT_OPTIONS.some((o) => o.value === filter?.sort)
    ? filter!.sort!
    : null;
  const region = typeof filter?.region === 'string' && filter.region.trim()
    ? filter.region.trim()
    : null;
  return { category, region, sort };
}

function matchesRegion(region: string | null, clubRegion: string | null, clubCountry: string | null): boolean {
  if (!region) return true;
  const needle = region.toLowerCase();
  // Region matches the geographic columns loosely: admins think "Quebec" or
  // "Canada" interchangeably, and many legacy rows carry only a country.
  if (clubRegion != null && clubRegion.toLowerCase() === needle) return true;
  if (clubCountry == null) return false;
  if (clubCountry.toLowerCase() === needle) return true;
  // A country is stored under one canonical name but typed many ways ("USA",
  // "US", "U.S."), so the country side compares canonical names. The region
  // side does not: a region "CA" must not match a search for "Canada".
  const needleCountry = canonicalCountryName(region);
  return needleCountry !== null && canonicalCountryName(clubCountry) === needleCountry;
}

function compareNullableStrings(a: string | null, b: string | null): number {
  return (a ?? '').localeCompare(b ?? '', undefined, { sensitivity: 'base' });
}

function applyFilterAndSort(
  queue: AssembledQueue,
  filter: { category: string | null; region: string | null; sort: string | null },
): AssembledQueue {
  const { category, region, sort } = filter;

  const showPredicate = (p: PredicateSource): boolean => category === null || category === p;
  let items = queue.items.filter(
    (i) => showPredicate(i.predicate) && matchesRegion(region, i.clubRegion, i.clubCountry),
  );
  let duplicates = (category === null || category === 'possible_duplicate')
    ? queue.duplicates.filter((d) => matchesRegion(region, d.region, d.country))
    : [];
  let residue = (category === null || category === 'residue')
    ? queue.residue.filter((r) => matchesRegion(region, r.clubRegion, r.clubCountry))
    : [];
  let candidates = (category === null || category === 'candidate')
    ? queue.candidates.filter((c) => matchesRegion(region, c.region, c.country))
    : [];
  let junkCandidates = (category === null || category === 'junk_candidate')
    ? queue.junkCandidates.filter((c) => matchesRegion(region, c.region, c.country))
    : [];
  let candidateFlags = (category === null || category === 'candidate_flag')
    ? queue.candidateFlags.filter((c) => matchesRegion(region, c.region, c.country))
    : [];

  if (sort === 'age') {
    items = [...items].sort((a, b) => a.openSince.localeCompare(b.openSince));
    duplicates = [...duplicates].sort((a, b) => a.openSince.localeCompare(b.openSince));
    residue = [...residue].sort((a, b) => a.oldestPendingAt.localeCompare(b.oldestPendingAt));
    candidates = [...candidates].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    junkCandidates = [...junkCandidates].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    candidateFlags = [...candidateFlags].sort((a, b) => a.oldestFlagAt.localeCompare(b.oldestFlagAt));
  } else if (sort === 'flag_count') {
    items = [...items].sort((a, b) => b.flagCount - a.flagCount);
    residue = [...residue].sort((a, b) => b.pendingCount - a.pendingCount);
    candidateFlags = [...candidateFlags].sort((a, b) => b.flagCount - a.flagCount);
  } else if (sort === 'region') {
    items = [...items].sort((a, b) =>
      compareNullableStrings(a.clubRegion ?? a.clubCountry, b.clubRegion ?? b.clubCountry));
    duplicates = [...duplicates].sort((a, b) =>
      compareNullableStrings(a.region ?? a.country, b.region ?? b.country));
    residue = [...residue].sort((a, b) =>
      compareNullableStrings(a.clubRegion ?? a.clubCountry, b.clubRegion ?? b.clubCountry));
    candidates = [...candidates].sort((a, b) =>
      compareNullableStrings(a.region ?? a.country, b.region ?? b.country));
    junkCandidates = [...junkCandidates].sort((a, b) =>
      compareNullableStrings(a.region ?? a.country, b.region ?? b.country));
    candidateFlags = [...candidateFlags].sort((a, b) =>
      compareNullableStrings(a.region ?? a.country, b.region ?? b.country));
  } else if (sort === 'category' || sort === 'source') {
    // Category and source surface coincide on this queue: each item's
    // category IS the surface it came from (a predicate, the residue
    // aggregation, or the candidate list). Both keys group the items table
    // by predicate; residue and candidates already render as their own
    // tables, so their order is unchanged.
    items = [...items].sort((a, b) => a.predicateLabel.localeCompare(b.predicateLabel));
  }

  // The parked listing is deliberately unfiltered: it is the record that
  // nothing was dropped, so narrowing it by the working queue's filters would
  // defeat its only job. The pending demotions are unfiltered for the same
  // reason: the button demotes all of them.
  return {
    items, duplicates, ruleDemotions: queue.ruleDemotions, residue, candidates, junkCandidates, candidateFlags,
    parked: queue.parked,
  };
}

// ---------------------------------------------------------------------------
// Admin cleanup queue page + admin-home backlog badge
// ---------------------------------------------------------------------------

/** Everything waiting for an administrator; a parked item is not. */
function countOpen(queue: AssembledQueue): number {
  return queue.items.length + queue.duplicates.length + queue.ruleDemotions.length + queue.residue.length
    + queue.candidates.length + queue.junkCandidates.length + queue.candidateFlags.length;
}

function getCleanupQueuePage(filter?: CleanupQueueFilter): PageViewModel<CleanupQueueContent> {
  // Opening the queue only reads. The clubs the rules would demote are listed
  // for the Apply the Rules button, which is the only place they are demoted.
  const normalized = normalizeFilter(filter);
  const queue = assembleQueue();
  const shown = applyFilterAndSort(queue, normalized);
  const { items, duplicates, ruleDemotions, residue, candidates, junkCandidates, candidateFlags, parked } = shown;

  // Group predicate items by category for the collapsed-by-default
  // presentation; group order follows the items' (possibly sorted) order.
  const itemGroups: CleanupQueueItemGroup[] = [];
  const groupsByLabel = new Map<string, CleanupQueueItemGroup>();
  for (const item of items) {
    let group = groupsByLabel.get(item.predicateLabel);
    if (!group) {
      group = {
        label: item.predicateLabel,
        predicate: item.predicate,
        count: 0,
        items: [],
        isOpportunity: item.isOpportunity === true,
      };
      groupsByLabel.set(item.predicateLabel, group);
      itemGroups.push(group);
    }
    group.items.push(item);
    group.count += 1;
  }

  const filters: CleanupQueueFilters = {
    category: normalized.category,
    region: normalized.region,
    sort: normalized.sort,
    categoryOptions: CATEGORY_OPTIONS.map((o) => ({ ...o, selected: o.value === normalized.category })),
    sortOptions: SORT_OPTIONS.map((o) => ({ ...o, selected: o.value === normalized.sort })),
    isFiltered: normalized.category !== null || normalized.region !== null || normalized.sort !== null,
  };

  return {
    seo: { title: 'Club Cleanup Queue' },
    page: {
      sectionKey: 'admin', pageKey: 'admin_club_cleanup', title: 'Club Cleanup Queue',
      instructions: {
        what: 'Lists the clubs whose records need a decision: clubs with nothing saying they exist, clubs without a leader, and club candidates members mentioned.',
        why: 'To keep the public club list to real, active clubs.',
        how: 'Claim an item, then resolve, park, promote or dismiss it. Press Apply the Rules to make the listed clubs inactive.',
        headsUp: [
          'Nothing happens on its own. The rules act only when you press Apply the Rules.',
          'An inactive club can come back. An archived club cannot.',
          'Archiving is refused while a club still has members or co-leaders. Make it inactive instead.',
          'Contacting a leaderless club\'s members emails them an invitation to co-lead, and is recorded in the audit log.',
          'Asking a quiet club\'s co-leaders emails each of them, asking them to sign in and edit the club, and is recorded in the audit log. Their edit clears the item.',
        ],
      },
      ...(filter?.actionNotice
        ? { notice: filter.actionNotice.text, noticeTone: filter.actionNotice.tone }
        : {}),
    },
    content: {
      itemGroups,
      duplicates,
      totalItems: countOpen(shown),
      nothingOpen: countOpen(queue) === 0,
      ruleDemotions,
      ruleDemotionCount: ruleDemotions.length,
      residue,
      candidates,
      junkCandidates,
      candidateFlags,
      parked,
      parkedCount: parked.length,
      areaInsights: (clubInsightNotes.listUnkeyed.all() as Array<{
        note_text: string; author_display_name: string; created_at: string;
        author_city: string | null; author_region: string | null; author_country: string | null;
      }>).map((r) => ({
        authorDisplayName: r.author_display_name,
        authorLocation: [r.author_city, r.author_region, r.author_country].filter(Boolean).join(', '),
        text: r.note_text,
        at: r.created_at.slice(0, 10),
      })),
      filters,
    },
  };
}

// Backlog badge for the admin home page: how much queue work is waiting and
// how long the oldest item has waited, visible without opening the queue, with
// the review half and the opportunity half counted apart so the admin home can
// show them as the different things they are.
// Evaluated fresh on each admin-home load; there is no background process.
// Pending rule demotions count as review work: nothing applies them until an
// admin presses the button, so a badge that left them out would read "nothing
// waiting" while defunct clubs stayed active.
function getBacklogBadge(): BacklogBadge {
  const queue = assembleQueue();
  const { items, duplicates, ruleDemotions, residue, candidates, junkCandidates, candidateFlags } = queue;
  const openCount = countOpen(queue);

  const timestamps = [
    ...items.map((i) => i.openSince),
    ...duplicates.map((d) => d.openSince),
    ...ruleDemotions.map((d) => d.openSince),
    ...residue.map((r) => r.oldestPendingAt),
    ...candidates.map((c) => c.createdAt),
    ...junkCandidates.map((c) => c.createdAt),
    ...candidateFlags.map((c) => c.oldestFlagAt),
  ].filter((t) => typeof t === 'string' && t.length > 0);
  const oldestOpenAt = timestamps.length ? timestamps.reduce((a, b) => (a < b ? a : b)) : null;

  const opportunities = items.filter((i) => i.isOpportunity === true);
  const opportunityCount = opportunities.length;
  const reviewTimestamps = [
    ...items.filter((i) => i.isOpportunity !== true).map((i) => i.openSince),
    ...duplicates.map((d) => d.openSince),
    ...ruleDemotions.map((d) => d.openSince),
    ...residue.map((r) => r.oldestPendingAt),
    ...candidates.map((c) => c.createdAt),
    ...junkCandidates.map((c) => c.createdAt),
    ...candidateFlags.map((c) => c.oldestFlagAt),
  ].filter((t) => typeof t === 'string' && t.length > 0);
  const oldestReviewOpenAt = reviewTimestamps.length
    ? reviewTimestamps.reduce((a, b) => (a < b ? a : b))
    : null;

  return {
    openCount,
    oldestOpenAt,
    oldestOpenAgeLabel: oldestOpenAt ? monthsAgeLabel(oldestOpenAt) : null,
    hasBacklog: openCount > 0,
    reviewCount: openCount - opportunityCount,
    opportunityCount,
    oldestReviewOpenAt,
    oldestReviewOpenAgeLabel: oldestReviewOpenAt ? monthsAgeLabel(oldestReviewOpenAt) : null,
  };
}

// ---------------------------------------------------------------------------
// Resolution actions
// ---------------------------------------------------------------------------

type ResolveAction = 'demote_inactive' | 'archive' | 'dismiss' | 'park';

// An administrator's optional reason, cleaned before it is stored; one that
// cleaning leaves empty is no reason at all.
function cleanReason(reasonText: string | null): string | null {
  if (reasonText === null) return null;
  return cleanUserText(reasonText, 'single_line', 'reasonText') || null;
}

// A choice the queue page does not offer, which a stale page or a hand-made
// request sends. The queue page shows it as its refusal.
const NOT_OFFERED_REFUSAL = 'Nothing changed, because that choice is not one this page offers for this item. '
  + 'Reload the page and choose again.';

function resolveClub(
  adminMemberId: string,
  clubId: string,
  predicate: string,
  action: ResolveAction,
  reasonText: string | null,
): void {
  reasonText = cleanReason(reasonText);
  const validActions: ReadonlySet<string> = new Set([
    'demote_inactive', 'archive', 'dismiss', 'park',
  ]);
  if (!validActions.has(action) || !CLUB_PREDICATES.has(predicate)) {
    throw new ValidationError(NOT_OFFERED_REFUSAL);
  }

  const club = clubsDb.findById.get(clubId) as
    | { club_id: string; status: string } | undefined;
  if (!club) {
    throw new NotFoundError('Club not found.');
  }
  // Archiving is terminal, so nothing resolves against an archived club: a
  // demotion would move it back to inactive and undo a decision the queue can
  // no longer surface, and a fresh park or dismissal would strand a resolution
  // row the working queue will never look for again. The queue reads clubs_open
  // so an archived club never enters it, but a stale page or a repeated submit
  // still carries its id here. The read side already refuses this; so does the
  // write.
  if (club.status === 'archived') {
    throw new ValidationError(
      'Nothing changed, because this club is archived, which is final. It needs no further cleanup.',
    );
  }

  // Archiving retires a club for good, so a club somebody still belongs to is
  // never archived: doing so would leave them affiliated to a club they can neither
  // reach nor leave, holding one of their three club slots. Demotion is the
  // action for a club that looks junk but still has people; it takes the
  // club off the public list and any member joining or claiming it revives it.
  if (action === 'archive') {
    const people = memberClubAffiliations.countCurrentPeopleForClub.get(clubId) as
      { member_count: number; leader_count: number };
    if (people.member_count > 0 || people.leader_count > 0) {
      throw new ValidationError(
        'This club still has members or co-leaders, so it cannot be archived. Make it inactive instead.',
      );
    }
  }

  transaction(() => {
    const now = new Date().toISOString();

    const statusAfter = action === 'demote_inactive' ? 'inactive' : action === 'archive' ? 'archived' : null;
    let residueIds: string[] = [];
    let dismissedReportIds: string[] = [];
    if (statusAfter) clubsDb.updateStatus.run(statusAfter, now, adminMemberId, clubId);
    // Scrubbing a junk club also retires its unconfirmed legacy residue so a
    // demoted/archived club's roster does not linger as "possible members".
    if (statusAfter) residueIds = retireResidue(adminMemberId, clubId);
    // Dismissing the member-report item closes the reports themselves, so a
    // report judged false stops counting at once; a report filed afterwards,
    // by anyone, is new and brings the club back.
    if (action === 'dismiss' && predicate === 'member_report') {
      dismissedReportIds = (clubMemberReports.dismissStandingByClub.all(now, adminMemberId, clubId) as
        Array<{ id: string }>).map((r) => r.id);
    }

    let resolution: string;
    // Parking carries no date at all: the parked listing and the evidence
    // check are what stop a parked item being lost, not a countdown.
    if (action === 'park') {
      resolution = 'parked';
    } else if (action === 'demote_inactive') {
      resolution = 'demoted';
    } else if (action === 'archive') {
      resolution = 'archived';
    } else {
      resolution = 'dismissed';
    }

    const resId = `ccr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    clubCleanupResolutions.upsert.run(
      resId, now, adminMemberId,
      clubId, predicate,
      resolution,
      action === 'park' ? adminMemberId : null,
      reasonText,
    );
    clubCleanupClaims.releaseClaim.run('club', clubId);

    appendAuditEntry({
      actionType: `admin.club_cleanup.${action}`,
      actorType: 'admin',
      actorMemberId: adminMemberId,
      entityType: 'club',
      entityId: clubId,
      reasonText,
      metadata: {
        action,
        predicate,
        ...(statusAfter ? { status_before: club.status, status_after: statusAfter } : {}),
        residue_delisted: residueIds.length,
        ...(residueIds.length > 0 ? { roster_row_ids: residueIds } : {}),
        ...(dismissedReportIds.length > 0 ? { dismissed_report_ids: dismissedReportIds } : {}),
      },
    });
  });

}

/**
 * How a mailing to a club's people ended, and the sentence that reports it. One
 * that reached nobody changed nothing, so it ends as `already_held` does, in
 * the informational tone.
 */
interface ClubMailingOutcome {
  recipientCount: number;
  ending: Exclude<ActionEnding, 'refused'>;
  text: string;
}

// Contact-members action on a leaderless club: email the club's current
// members the volunteer-to-co-lead invitation. This does not resolve the queue
// item (the club stays leaderless until a member steps up); the item simply
// resurfaces on the next open. The email carries no link (anti-phishing); it
// gives precise log-in-and-navigate instructions.
//
// The contact's emails and its audit row commit together. Each email is keyed
// on the contact and the member, so a later deliberate contact reaches people
// again; the audit row comes last because it records how many the contact
// reached, and carries the contact's id. The same administrator pressing again
// within the repeat window is the same contact submitted twice: it sends
// nothing and reports the count the first one recorded. A contact that reached
// nobody contacted nobody, so it leaves no audit row.
//
// The invitation only makes sense for an active club nobody leads, which a page
// left open can stop being true of. That is read when the button is pressed, by
// the rule that lists the club: a co-leader who has died or deleted their
// account does not count.
function contactMembersToVolunteer(
  adminMemberId: string,
  clubId: string,
): ClubMailingOutcome {
  const club = clubsDb.findById.get(clubId) as
    | { club_id: string; name: string; status: string } | undefined;
  if (!club) throw new NotFoundError('Club not found.');
  const outcome = (recipientCount: number, ending: 'advance' | 'own_repeat'): ClubMailingOutcome =>
    recipientCount === 0
      ? {
        recipientCount, ending: 'already_held',
        text: `Nobody was emailed, because ${club.name} has no member the site can email. `
          + 'Choose Add a Co-leader, or Park to set the club aside.',
      }
      : {
        recipientCount, ending,
        text: `${recipientCount} ${recipientCount === 1 ? 'member' : 'members'} of ${club.name} `
          + `${recipientCount === 1 ? 'was' : 'were'} emailed an invitation to co-lead.`,
      };

  return transaction(() => {
    const earlier = findOwnLatestAudit(
      adminMemberId, 'admin.club_cleanup.contact_members', 'club', clubId,
    );
    if (earlier
      && Date.now() - Date.parse(earlier.occurred_at) < REPEAT_REQUEST_SECONDS * 1000) {
      const recorded = JSON.parse(earlier.metadata_json) as { recipient_count?: number };
      return outcome(recorded.recipient_count ?? 0, 'own_repeat');
    }

    const nobody = (why: string): ClubMailingOutcome => ({
      recipientCount: 0, ending: 'already_held', text: `Nobody was emailed, because ${club.name} ${why}.`,
    });
    if ((clubsDb.findById.get(clubId) as { status: string }).status !== 'active') return nobody('is not active');
    if ((clubLeaders.countByClubId.get(clubId) as { c: number }).c > 0) return nobody('already has a co-leader');

    const members = clubLeaders.listCurrentMemberContactsForClub.all(clubId) as Array<{
      id: string; display_name: string;
    }>;
    const contactId = `contact_${randomUUID().replace(/-/g, '')}`;
    // A member who cannot be mailed is skipped by the send and not counted:
    // counting them would record a contact that did not happen.
    let recipientCount = 0;
    for (const m of members) {
      const sent = emailService.sendActNotice({
        template: 'club_leaderless_contact',
        params: {
          memberName: m.display_name,
          clubName: club.name,
        },
        memberId: m.id,
        actId: contactId,
      });
      if (sent) recipientCount++;
    }
    if (recipientCount > 0) {
      appendAuditEntry({
        actionType: 'admin.club_cleanup.contact_members',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'club',
        entityId: clubId,
        reasonText: null,
        metadata: { contact_id: contactId, recipient_count: recipientCount, club_name: club.name },
      });
    }
    return outcome(recipientCount, 'advance');
  });
}

// Ask-the-co-leaders action on a quiet club: emails each current co-leader
// asking them to sign in and make any small edit to the club, which is itself
// the sign of life that clears the item. The email carries no link, as the
// contact-members email does not. It sends only: the item stays until a sign
// of life arrives or the admin resolves it, and shows when the co-leaders were
// asked. Emails and audit row commit together, the audit row last because it
// records how many were reached; the same admin pressing again within the
// repeat window is the same ask submitted twice, sends nothing and reports the
// first count. An ask that reached nobody leaves no audit row, so the item
// never says the co-leaders were asked when none was.
function contactCoLeadersToConfirm(
  adminMemberId: string,
  clubId: string,
): ClubMailingOutcome {
  const club = clubsDb.findById.get(clubId) as
    | { club_id: string; name: string; status: string } | undefined;
  if (!club || club.status === 'archived') throw new NotFoundError('Club not found.');
  const outcome = (recipientCount: number, ending: 'advance' | 'own_repeat'): ClubMailingOutcome =>
    recipientCount === 0
      ? {
        recipientCount, ending: 'already_held',
        text: `Nobody was emailed, because ${club.name} has no co-leader the site can email.`,
      }
      : {
        recipientCount, ending,
        text: `${recipientCount} ${recipientCount === 1 ? 'co-leader' : 'co-leaders'} of ${club.name} `
          + `${recipientCount === 1 ? 'was' : 'were'} asked to sign in and edit the club.`,
      };

  return transaction(() => {
    const earlier = findOwnLatestAudit(adminMemberId, CONTACT_COLEADERS_ACTION, 'club', clubId);
    if (earlier
      && Date.now() - Date.parse(earlier.occurred_at) < REPEAT_REQUEST_SECONDS * 1000) {
      const recorded = JSON.parse(earlier.metadata_json) as { recipient_count?: number };
      return outcome(recorded.recipient_count ?? 0, 'own_repeat');
    }

    const leaders = clubLeaders.listCurrentLeadersForClubPage.all(clubId) as Array<{
      member_id: string; display_name: string;
    }>;
    const contactId = `contact_${randomUUID().replace(/-/g, '')}`;
    // A co-leader who cannot be mailed is skipped by the send and not counted.
    let recipientCount = 0;
    for (const l of leaders) {
      const sent = emailService.sendActNotice({
        template: 'club_quiet_contact',
        params: { memberName: l.display_name, clubName: club.name },
        memberId: l.member_id,
        actId: contactId,
      });
      if (sent) recipientCount++;
    }
    if (recipientCount > 0) {
      appendAuditEntry({
        actionType: CONTACT_COLEADERS_ACTION,
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'club',
        entityId: clubId,
        reasonText: null,
        metadata: { contact_id: contactId, recipient_count: recipientCount, club_name: club.name },
      });
    }
    return outcome(recipientCount, 'advance');
  });
}

// Claim a queue item for review: a non-blocking coordination hint shown to
// other admins. Always succeeds for a live item (a re-claim refreshes the
// marker); no audit row is written because a claim is a hint, not a
// resolution. Release happens on any resolve action or via the 30-minute
// staleness window.
function claimItem(
  adminMemberId: string,
  itemType: 'club' | 'candidate',
  itemId: string,
): void {
  if (itemType !== 'club' && itemType !== 'candidate') {
    throw new ValidationError(NOT_OFFERED_REFUSAL);
  }
  const exists = itemType === 'club'
    ? clubsDb.findById.get(itemId)
    : legacyClubCandidates.findById.get(itemId);
  if (!exists) {
    throw new NotFoundError('Item not found');
  }

  const now = new Date().toISOString();
  const claimId = `ccl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  clubCleanupClaims.upsertClaim.run(claimId, now, adminMemberId, itemType, itemId, adminMemberId, now);
}

// ---------------------------------------------------------------------------
// Candidate resolution actions
// ---------------------------------------------------------------------------

type CandidateResolveAction =
  | 'park' | 'dismiss'
  | 'demote' | 'archive' | 'confirm_junk' | 'promote_dormant';

export type CandidateResolveResult =
  | { status: 'applied'; action: CandidateResolveAction }
  | { status: 'noop'; action: CandidateResolveAction };

// Resolve a candidate queue item. The predicate names which of the
// candidate's queue items is being resolved: the promotable listing (the
// default) or the wizard-flag group; each carries its own resolution row,
// so resolving one never hides the other. Park and dismiss are flag-style
// actions: park sets any item aside with no deadline (it stays listed with
// who parked it); dismiss is the terminal flag
// resolution and applies only to the wizard-flag item, since the promotable
// item's terminal states move the candidate itself. Every other action
// moves the candidate's own state: demote (onboarding-visible to dormant),
// archive (terminal), confirm_junk (terminal verdict on a junk-flagged
// candidate), promote_dormant (junk back to dormant for further
// evaluation). State actions use guarded writes; when the precondition no
// longer holds (a concurrent admin acted first) the result is a no-op,
// reported but not audited, never a double transition.
function resolveCandidate(
  adminMemberId: string,
  candidateId: string,
  action: CandidateResolveAction,
  reasonText: string | null,
  predicate: string = PROMOTABLE_PREDICATE,
): CandidateResolveResult {
  reasonText = cleanReason(reasonText);
  const validActions: ReadonlySet<string> = new Set([
    'park', 'dismiss',
    'demote', 'archive', 'confirm_junk', 'promote_dormant',
  ]);
  const isFlagItem = predicate === CANDIDATE_FLAG_PREDICATE;
  const isFlagStyle = action === 'park' || action === 'dismiss';
  if (
    !validActions.has(action)
    || (predicate !== PROMOTABLE_PREDICATE && !isFlagItem)
    || (action === 'dismiss' && !isFlagItem)
    || (isFlagItem && !isFlagStyle)
  ) {
    throw new ValidationError(NOT_OFFERED_REFUSAL);
  }
  if (!legacyClubCandidates.findById.get(candidateId)) {
    throw new NotFoundError('Candidate not found');
  }

  let result: CandidateResolveResult = { status: 'applied', action };
  transaction(() => {
    const now = new Date().toISOString();

    if (isFlagStyle) {
      const resId = `cdr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      candidateCleanupResolutions.upsert.run(
        resId, now, adminMemberId,
        candidateId, predicate,
        action === 'dismiss' ? 'dismissed' : 'parked',
        // Only a park names a parker; a dismissal is a decision, not a hold.
        action === 'park' ? adminMemberId : null,
        reasonText,
      );
      clubCleanupClaims.releaseClaim.run('candidate', candidateId);

      appendAuditEntry({
        actionType: action === 'dismiss'
          ? 'admin.club_cleanup.candidate_dismiss'
          : 'admin.club_cleanup.candidate_park',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'legacy_club_candidate',
        entityId: candidateId,
        reasonText,
        metadata: {
          action,
          predicate,
          },
      });
      return;
    }

    const stateOf = () => legacyClubCandidates.findById.get(candidateId) as
      { classification: string; lifecycle_state: string | null };
    const before = stateOf();
    let changes = 0;
    if (action === 'demote') {
      changes = legacyClubCandidates.demoteToDormant.run(now, adminMemberId, candidateId).changes;
    } else if (action === 'archive') {
      changes = legacyClubCandidates.archiveCandidate.run(now, adminMemberId, candidateId).changes;
    } else if (action === 'confirm_junk') {
      changes = legacyClubCandidates.confirmJunkCandidate.run(now, adminMemberId, candidateId).changes;
    } else {
      changes = legacyClubCandidates.junkToDormant.run(now, adminMemberId, candidateId).changes;
    }

    if (changes === 0) {
      result = { status: 'noop', action };
      return;
    }
    clubCleanupClaims.releaseClaim.run('candidate', candidateId);

    // The value a mistaken decision would have to put back. Each action moves one
    // of the two: how the record is classified, or whether it is finished with.
    const after = stateOf();
    const change = action === 'archive' || action === 'confirm_junk'
      ? { lifecycle_state_before: before.lifecycle_state, lifecycle_state_after: after.lifecycle_state }
      : { classification_before: before.classification, classification_after: after.classification };
    appendAuditEntry({
      actionType: `admin.club_cleanup.candidate_${action}`,
      actorType: 'admin',
      actorMemberId: adminMemberId,
      entityType: 'legacy_club_candidate',
      entityId: candidateId,
      reasonText,
      metadata: { action, ...change },
    });
  });
  return result;
}

/**
 * Rule on a possible duplicate without combining it: two different clubs, or
 * set aside for now. The ruling is kept against the pair as it reads today. A
 * pair the queue no longer holds was settled by somebody else first.
 */
function resolveDuplicatePair(
  adminMemberId: string,
  pairKey: string,
  action: string,
  reasonText: string | null,
): { status: 'applied' | 'noop' } {
  const reason = cleanReason(reasonText);
  if (action !== 'different' && action !== 'park') {
    throw new ValidationError(NOT_OFFERED_REFUSAL);
  }
  if (!assembleQueue().duplicates.some((d) => d.pairKey === pairKey)) return { status: 'noop' };
  const pair = listPossibleDuplicatePairs().find(
    (p) => `${clubRecordToken(p.sides[0])}|${clubRecordToken(p.sides[1])}` === pairKey,
  )!;
  const [first, second] = pair.sides;
  const isClub = first.kind === 'club';

  transaction(() => {
    const now = new Date().toISOString();
    (isClub ? clubCleanupResolutions : candidateCleanupResolutions).upsert.run(
      `ccr_${randomUUID().replace(/-/g, '').slice(0, 24)}`, now, adminMemberId,
      first.id, pair.key,
      action === 'park' ? 'parked' : 'dismissed',
      action === 'park' ? adminMemberId : null,
      reason,
    );
    clubCleanupClaims.releaseClaim.run(isClub ? 'club' : 'candidate', first.id);
    appendAuditEntry({
      actionType: action === 'park'
        ? 'admin.club_cleanup.duplicate_park'
        : 'admin.club_cleanup.duplicate_different',
      actorType: 'admin',
      actorMemberId: adminMemberId,
      entityType: isClub ? 'club' : 'legacy_club_candidate',
      entityId: first.id,
      reasonText: reason,
      metadata: { [second.kind === 'club' ? 'club_id' : 'legacy_club_candidate_id']: second.id },
    });
  });
  return { status: 'applied' };
}

// ---------------------------------------------------------------------------
// De-list unconfirmed legacy residue (per-club, admin one-click)
// ---------------------------------------------------------------------------

// Retire a single club's unconfirmed legacy residue: flip its 'pending'
// affiliations to 'former_only'. Safe to re-run (touches only 'pending').
// The per-row updated_by/updated_at/version stamp plus one summary audit
// entry record the action; delistedCount reports how many rows were retired.
// A run that retires nothing changed nothing, so it writes no audit row.
function delistUnconfirmedResidue(
  adminMemberId: string,
  clubId: string,
  reasonText: string | null,
): { delistedCount: number } {
  reasonText = cleanReason(reasonText);
  // An id for a club that does not exist stays the harmless no-op it has always
  // been, but it must not reach the ledger: writing a de-listing against a
  // fabricated entity puts a row about a thing that never existed into an
  // append-only table where it can never be corrected.
  const club = clubsDb.findById.get(clubId) as { club_id: string } | undefined;
  if (!club) {
    return { delistedCount: 0 };
  }
  let delistedCount = 0;
  transaction(() => {
    const residueIds = retireResidue(adminMemberId, clubId);
    delistedCount = residueIds.length;
    clubCleanupClaims.releaseClaim.run('club', clubId);
    if (delistedCount === 0) return;
    appendAuditEntry({
      actionType: 'admin.club_cleanup.delist_residue',
      actorType: 'admin',
      actorMemberId: adminMemberId,
      entityType: 'club',
      entityId: clubId,
      reasonText,
      metadata: {
        action: 'delist_residue',
        predicate: 'unconfirmed_residue',
        delisted_count: delistedCount,
        roster_row_ids: residueIds,
      },
    });
  });
  return { delistedCount };
}

// ---------------------------------------------------------------------------
// Group-level bulk actions
// ---------------------------------------------------------------------------

// Bulk park a queue group: every item of the group the administrator was shown,
// so the page's category and region filter comes with the press, gets its own
// parked resolution, claim release, and audit row, under one shared
// reason. Parking is the only bulk-safe action because a bulk mistake is
// recoverable: parked items stay listed with who parked them and why, and any
// club whose evidence changes afterwards returns to the working queue on its
// own. Items already resolved or parked are not in the assembled group, so
// re-running is a natural no-op. Promotable and junk candidates have no bulk
// action; their resolutions are per-item judgment calls.
function bulkParkGroup(
  adminMemberId: string,
  group: string,
  action: string,
  reasonText: string | null,
  filter: Pick<CleanupQueueFilter, 'category' | 'region'> = {},
): { parkedCount: number } {
  reasonText = cleanReason(reasonText);
  const validGroups: ReadonlySet<string> = new Set([
    'crowdsource_viability', 'leaderless_active', 'quiet', 'member_report',
    'candidate_flag',
  ]);
  if (!validGroups.has(group) || action !== 'park') {
    throw new ValidationError(NOT_OFFERED_REFUSAL);
  }

  const queue = applyFilterAndSort(assembleQueue(), normalizeFilter(filter));
  let parkedCount = 0;

  transaction(() => {
    const now = new Date().toISOString();

    if (group === 'candidate_flag') {
      for (const item of queue.candidateFlags) {
        const resId = `cdr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        candidateCleanupResolutions.upsert.run(
          resId, now, adminMemberId,
          item.candidateId, CANDIDATE_FLAG_PREDICATE,
          'parked', adminMemberId, reasonText,
        );
        clubCleanupClaims.releaseClaim.run('candidate', item.candidateId);
        appendAuditEntry({
          actionType: 'admin.club_cleanup.candidate_park',
          actorType: 'admin',
          actorMemberId: adminMemberId,
          entityType: 'legacy_club_candidate',
          entityId: item.candidateId,
          reasonText,
          metadata: {
            action,
            predicate: CANDIDATE_FLAG_PREDICATE,
                bulk: true,
          },
        });
        parkedCount += 1;
      }
      return;
    }

    for (const item of queue.items) {
      if (item.predicate !== group) continue;
      const resId = `ccr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      clubCleanupResolutions.upsert.run(
        resId, now, adminMemberId,
        item.clubId, item.predicate,
        'parked', adminMemberId, reasonText,
      );
      clubCleanupClaims.releaseClaim.run('club', item.clubId);
      appendAuditEntry({
        actionType: `admin.club_cleanup.${action}`,
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'club',
        entityId: item.clubId,
        reasonText,
        metadata: {
          action,
          predicate: item.predicate,
            bulk: true,
        },
      });
      parkedCount += 1;
    }
  });

  return { parkedCount };
}

// Residue is retired one club at a time, on the admin's judgment about that
// club, which is why there is no queue-wide de-list here: the transition is
// irreversible, so the decision is made per club with that club's pending count
// and oldest-row age in front of the admin.

// ---------------------------------------------------------------------------
// Admin override promotion (candidate -> live club)
// ---------------------------------------------------------------------------

// The cleanup queue owns the admin entry point; the promotion transaction
// itself (deterministic id, hashtag derivation, carry-forward, audit) lives
// in ClubService so the wizard's member-confirmation triggers share it.
async function promoteCandidate(
  adminMemberId: string,
  candidateId: string,
  reasonText: string | null,
  region: string | null = null,
  distinctiveName: string | null = null,
): Promise<{ branch: 'promoted' | 'already_promoted'; clubId: string }> {
  const result = await clubService.promoteCandidate(candidateId, adminMemberId, {
    actorType: 'admin',
    reasonText: cleanReason(reasonText),
    trigger: 'admin_queue',
    // The mirror the candidates came from carried no state or province, and a
    // club created without one flattens its country page's grouping, so the
    // queue offers the admin a state for a candidate that lacks one.
    region,
    distinctiveName: distinctiveName === null
      ? null
      : cleanUserText(distinctiveName, 'single_line', 'distinctiveName') || null,
  });
  // The promotion transaction lives in ClubService; releasing the claim
  // afterwards is fine because a leftover marker is only a hint and would
  // expire on its own.
  clubCleanupClaims.releaseClaim.run('candidate', candidateId);
  return result;
}

// One club's verdict, for callers holding a club id rather than an evidence
// row. Reads the same single evidence statement the queue does, so a verdict is
// never derived two different ways.
function getClubVerdict(clubId: string): ClubVerdictResult | null {
  const row = (clubEvidence.listByClub.all(clubId, clubId) as ClubEvidenceRow[])[0];
  return row ? evaluateClubVerdict(row) : null;
}

export const clubCleanupService = {
  getClubVerdict,
  getCleanupQueuePage,
  getBacklogBadge,
  applyRuleDemotions,
  claimItem,
  resolveClub,
  contactMembersToVolunteer,
  contactCoLeadersToConfirm,
  resolveCandidate,
  resolveDuplicatePair,
  delistUnconfirmedResidue,
  bulkParkGroup,
  promoteCandidate,
};
