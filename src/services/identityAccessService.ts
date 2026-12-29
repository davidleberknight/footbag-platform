/**
 * IdentityAccessService -- account entry and authentication.
 *
 * Owns:
 *   - Registration, email verification, credential check, password change/reset
 *   - The registrant's agreement to uphold the IFPA Bylaws and to the Terms of
 *     Use, given with one box: registration is refused without it, and the
 *     account records when it was given
 *   - Creating the member's onboarding checklist rows, pending, inside the
 *     transaction that verifies the email (spending a verification link, or a
 *     password-reset link, which proves the address the same way, so a
 *     registrant who never verified recovers through the reset), so no wizard
 *     page has to create them
 *     (MemberOnboardingService owns everything those rows do afterwards)
 *   - Re-verifying a bounced address on its member's request: the verification
 *     link that proves the address works, in a message of its own, and the call,
 *     inside the token-consume transaction, that clears the bounce
 *     (EmailSubscriptionService owns what clearing it changes). A completed
 *     password reset proves the address the same way and clears a bounce too;
 *     neither touches a spam report
 *   - The password reset link an administrator sends to a member who cannot log
 *     in because a bounce or a spam report stopped their mail. Refused for
 *     anyone else, whoever posts. The provider's block is lifted first; the
 *     token, the strict mail and one audit row holding no address then commit
 *     together. A further press within seconds, by any administrator, sends and
 *     records nothing more. The mark and the paused lists are left as they are
 *   - The member name rules, and every write of a member's recorded legal name
 *     and display name: the registration write and an administrator's
 *     correction both reach them through one shared validator, so a correction
 *     cannot take a name registration would refuse
 *   - Legacy archive passthrough JWT (archive access is a member capability: the
 *     session issue grants it only to an account whose onboarding is complete)
 *   - The claim step's writes, each deciding through LegacyMatchingService
 *     (which alone decides what a member's evidence reaches and what they may
 *     do with it) and writing nothing it did not decide:
 *       - The claim: the member's evidence is matched afresh inside the claim
 *         transaction before any write, and only a candidate that is claimable
 *         now is claimed, with the evidence strength the live match proves and the
 *         full evidence block on its audit row. An old account and the record
 *         the pipeline linked to it are claimed whole. A target already held by
 *         the member reports success and writes nothing.
 *       - The claim under a surname the member used before: the surname is
 *         recorded as a declared former surname and the candidate claimed, in
 *         one transaction. Only a candidate the matching offers this for
 *         qualifies, which a declared old address alone never reaches, and the
 *         re-match inside the transaction refuses any other target.
 *       - The record of a refused claim (after its rollback) and of a
 *         non-claiming answer, each with its evidence.
 *   - The claim step's view-model: the cards built from the matching's shown
 *     candidates, strongest first. Rendering writes nothing.
 *   - Direct historical-person claim transaction (first-name-variant warning on
 *     its confirmation page, which opens only where the matching makes the
 *     record claimable)
 *   - Declared identity anchors (former surnames / old emails): rate-limited,
 *     add-only, audited declaration. Input is validated and an anchor already
 *     on file recognised before a rate-limit slot is taken. A former surname
 *     is held to the family-name length cap. An old email address is a
 *     matching key only; the platform never mails it.
 *   - Date of birth is a matching key collected in the personal_details task
 *     (not declared here). An identical, non-placeholder date corroborates an
 *     old account; a date that does not match simply fails to corroborate and
 *     never counts against the member. Every claim records the comparison in
 *     its audit metadata, so a disputed link can be reconstructed from the
 *     ledger.
 *   - The profile URL, typed or made from the display name, folds by the one rule
 *     (`slugifyForTag`), and the URL checks judge the folded form. A typed URL
 *     that folding changes creates nothing: `registerMember` answers
 *     `slug_folded` so the member sees the permanent URL before it is fixed. That
 *     answer depends only on the typed text, never on whether the email exists.
 *     A typed URL already held is refused before the address is looked at, so
 *     it answers every address alike; only a submit whose password proves it is
 *     the account's own repeat gets the "check your email" answer instead, and
 *     the owner is mailed the account-exists notice either way.
 *     The administrator's correction folds the same way before its preview.
 *   - Conflict detection when claiming: a registrant whose own evidence
 *     reaches an already-claimed record under the claim's matching gets the
 *     wizard's "is one of these you?" card, never for a holder who has died.
 *     It names no holder and offers
 *     no way to write to an administrator; once a member, the registrant
 *     raises a dispute through the identity-link category of the contact-admin
 *     form
 *   - Member link help requests: structured intake into the admin work
 *     queue (one open item per member); admin approve applies the link
 *     (exactly one target type: a legacy account or a historical-person
 *     record) with admin-vetted evidence and resolves the item atomically;
 *     admin-vetted evidence bypasses the self-serve surname gate, never the
 *     deceased or already-claimed integrity gates; reject records the reason.
 *     Both report whether the member's reply was queued.
 *     Only a member files a help request, and every admin action on one
 *     refuses a subject who is a prospective member.
 *     The approval is previewed before it is applied: the preview runs the same
 *     refusals in the same order and reports the two records about to be bound,
 *     so a mistyped opaque id is caught by the administrator reading a name
 *     rather than by a member finding somebody else's history on their profile
 *   - The two admin-facing reads behind that decision: everything the member
 *     did in the claim step (claims, declines, refusals, answers, anchor
 *     additions, reverts), uncapped, with names read live rather than from the
 *     ledger; and every candidate the matching reaches for them, hidden ones
 *     included with the reason they are hidden and who holds them, plus every
 *     address that reached more than one account. Reads only
 *   - Revert of a confirmed claim by its claim-audit id (idempotent), and
 *     the admin dispute revert, whose one claim.revert_applied row lands in
 *     the transaction that strips the claim; the claim.dispute_opened row is
 *     written once, when the member files. Covers legacy-linked and
 *     HP-only claims alike. The revert is bound at three points: the resolving
 *     administrator may not be the member who filed the dispute; the record may
 *     only be one the dispute itself names, detected server-side when it was
 *     filed; and the record must still be held by the member the dispute was
 *     filed against, so an upheld dispute followed by a fresh admin-vetted link
 *     cannot be stripped by a second dispute naming the same record. The member
 *     whose claim is stripped is derived from whoever holds that record and is
 *     never supplied by the caller. Without these bindings the action reached
 *     any claimed member on the platform. Upholding a dispute clears every
 *     identity link the member claimed, the old account and the competition
 *     record alike, whichever the dispute named and whatever its provenance.
 *     Both rows name the claim audit row that took the disputed
 *     record, claim.revert_applied names every link cleared, and the revert
 *     clears a deceased flag the member's own deceased marking cascaded onto
 *     the competition record.
 *   - The claim-time field merge and its precedence ladder: the member's own
 *     answer beats every import, and the curated historical record beats the
 *     legacy dump. Inside one transaction that ladder is enforced by write
 *     order plus fill-if-empty; across transactions it is not, so a curated
 *     record claimed after a legacy account re-asserts its values over exactly
 *     what the dump wrote (equality-matched, so nothing the member entered
 *     moves). One thing outranks the member's answer: a claimed competition
 *     record showing an older first competition year replaces the later year
 *     they gave, which is set aside on the member row, never in the ledger. The
 *     member may change it afterwards; a revert that unlinks the record puts the
 *     set-aside year back unless they have. Imported location is normalised through the shared member
 *     location rules and filled as one place, only when the member gave none of
 *     it. Those rules NEVER throw here: a value that will not normalise
 *     is dropped and the member supplies it, because refusing would roll back
 *     the whole claim transaction over a defect in twenty-year-old data. The
 *     revert scrub is handed the same normalised values that were written, or
 *     its equality test would match nothing and strand the record's personal
 *     data on the member row. Street address and postal code are deliberately
 *     not copied onto the member row at all; they stay on the archival
 *     legacy_members snapshot. Each claim records the names of the member
 *     fields its merges filled (field names only, in its audit metadata). A
 *     revert clears only those fields, unioned over every claim that took a
 *     record it unlinks, and only where each still holds the claimed value, so
 *     a value the member entered survives even when it equals the record's.
 *     A revert acts on a full member and never re-opens onboarding.
 *   - The administrator's undo of a member's claims with no dispute open: the
 *     same revert, writing the same claim.revert_applied row with no queue item,
 *     and mailing the member the tier they hold now and any honor that went.
 *     Refused on the administrator's own account. An upheld dispute mails the
 *     holder nothing.
 *   - The administrator's acts here (name, profile URL and login email
 *     corrections, the undo) re-read that their actor is an administrator. The
 *     name, the profile URL, the undo and an upheld dispute reach a deceased
 *     member whose contact details were cleared; an erased account, which the
 *     erasure ledger names, is refused everywhere.
 *   - A profile URL correction carries the member's uploader and player hashtags
 *     with it, and is refused where the new player hashtag credits somebody
 *     else.
 *   - The dispute revert and the undo apply only behind a confirm page that
 *     rehearses the real revert in a rolled-back transaction and lists what it
 *     would remove, so the page cannot drift from what the revert does.
 *   - The administrator's replacement of a member's login email, for a member
 *     who has lost the old mailbox: the address, the version bump that ends every
 *     session, the cancelling of unused reset and verification links, the resuming
 *     of lists a bounce paused, and both notices, in one transaction. The mail
 *     provider's block on the new address is lifted before it opens, and a
 *     failure there changes nothing. It takes no
 *     address registration would refuse, none another account uses, and is refused
 *     on the administrator's own, a deceased, a deleted and the platform's
 *     account. No address reaches the audit row.
 *
 * Does not own:
 *   - Member profile CRUD (MemberService)
 *   - Historical-person reads (HistoryService)
 *   - Tier calculation or grants (MembershipTieringService -- this service delegates)
 *   - Session-cookie HTTP glue (controller responsibility)
 *   - Club lifecycle and club-leader promotion (ClubService); the wizard's
 *     club-affiliation and leadership confirmations (MemberOnboardingService)
 *
 * Non-negotiable invariants:
 *   - Anti-enumeration on every account-existence-leaking path. Same code path, same
 *     timing, same response shape for "exists" vs "does not exist". No controller
 *     short-circuit around an earlier existence check.
 *   - Rate limiting is in-service; controllers map RateLimitedError to HTTP 429
 *     with Retry-After from retryAfterSeconds.
 *   - A reset or verification link is mailed to the address stored on the
 *     account, never to the spelling the visitor typed.
 *   - Tokens stored as SHA-256 hashes only; plaintext never persisted.
 *   - JWT payload embeds password_version; bumping it invalidates all outstanding JWTs.
 *   - A completed reset or password change cancels the account's other unused reset
 *     links, in the same transaction as the new password.
 *   - Deceased members cannot log in regardless of credentials.
 *   - A restricted account cannot log in. The refusal names the restriction only
 *     after the password verifies, so it reveals nothing to someone without it;
 *     a verification link opens no session for a restricted account either.
 *   - An address an expulsion barred (held as a keyed hash) registers nothing
 *     and gets the identical "check your email" response.
 *   - A historical record flagged deceased is not self-claimable on any path. The
 *     direct historical-record claim refuses it, and so does a legacy-account
 *     claim whose account transitively links to it, because that claim sets the
 *     same member-to-record link and folds the record's honors into the tier
 *     grant. Neither path can hand a living account a deceased person's identity.
 *   - The surname rule binds every self-serve claim path, the legacy-account
 *     claim included: one of the member's possible surnames or a declared
 *     former surname must stand in the account's real name or the linked
 *     record's name. A matching email alone never suffices, because a family's
 *     shared address sits on one member's account. Only admin-vetted evidence
 *     stands in for it.
 *   - Every old account needs the member's email or an identical date of birth,
 *     however it is reached and wherever it was imported from. Only a record
 *     with no old account is claimable on the name and the surname rule.
 *   - Every row a claim writes names who acted: the member on a self-serve
 *     claim, the approving administrator on an applied link.
 *   - No card offers a control that can only be refused: the cards are the
 *     matching's shown candidates and carry exactly the control the candidate's
 *     status allows. A held record still reaches the member through the
 *     registration conflict prompt.
 *   - No name, date of birth or raw address is written to the ledger by a
 *     claim-step write: records are named by id and addresses by a keyed hash.
 *   - A login lockout is audited only for a member's address, naming the
 *     member by id; an address that belongs to no member, and a registration
 *     lockout, write no row.
 *   - A completed password reset ends every login lockout on the account's
 *     address and restarts its counts, so the new password works at once.
 *     Asking for a link clears nothing.
 *   - A soft-deleted member is refused sign-in exactly as an unknown address is,
 *     inside the grace period and after it. The platform offers no restore: a
 *     member who deleted in error asks IFPA out of band, and an administrator
 *     acts on the record. Nothing here distinguishes the two, deliberately, so
 *     the login path cannot become a way to discover that an account once
 *     existed.
 *   - Every confirmed-claim audit row carries an evidence_strength tag, set by
 *     the live match and never by the confidence: the verified login email
 *     reaching the claimed account, otherwise the declared_anchor_only floor,
 *     or admin_vetted_evidence on an administrator's applied link.
 *   - Claim-merge source precedence: the member's own answer beats every
 *     import, and the curated historical_persons record beats the legacy
 *     footbag.org dump. Both merge statements are fill-if-empty, so the
 *     ladder is carried by write order on both claim paths: the historical
 *     merge always executes before the legacy transfer. Honors OR together
 *     (MAX) and are order-independent. The one exception is a first competition
 *     year a claimed competition record shows to be too late.
 *   - Auto-link revert is idempotent: a second revert returns
 *     `already_reverted` without state change.
 *   - No member is given a permanent public profile address that carries
 *     nothing of their name. The address must contain the final word of the
 *     recorded family name, folded on both sides to the letters and digits a URL can hold. A
 *     family name with no Latin form folds to nothing, so that rule cannot
 *     apply to it and any well-formed address is accepted instead; in exchange
 *     registration refuses a blank one from that member, because neither random
 *     characters nor a machine romanisation should become the permanent public
 *     spelling of somebody's name.
 *   - Human-authored text (member names, a declared former surname, a link-help
 *     statement, an administrator's reason) is cleaned with the shared
 *     write-time sanitizer before it is validated; the name rules then run on
 *     the cleaned value. Imported legacy values carried through a claim are not
 *     re-cleaned.
 *
 * Transaction discipline:
 *   - Multi-write paths (claim merge, password reset + version bump)
 *     wrap in transaction(() => { ... }) from db.ts. All DB ops inside are synchronous;
 *     external I/O (SES, etc.) happens BEFORE the transaction opens. Enqueuing an
 *     email is not external I/O: it inserts an outbox row in this same database,
 *     and the provider call happens later in the drain worker.
 *   - Password change orders every fallible step ahead of the one irreversible
 *     one. The replacement session JWT is signed first, so a signing outage ends
 *     the request with nothing changed; then the version bump, its audit row, and
 *     the confirmation-email outbox row commit as a single transaction, so a
 *     refused enqueue can never leave the password changed. An account with no
 *     address on file breaks a schema invariant, so it throws and the change
 *     rolls back. A send the template registry suppresses commits
 *     without mail but never silently: it records the notification failure in
 *     the same transaction, so a password that changed with nobody told is
 *     always visible. The bump is
 *     conditioned on the password_version that was read, so a concurrent change
 *     is refused rather than applied over an unknown state, unless it is the
 *     member's own change submitted twice. A re-post of the member's own change
 *     within the rate-limit window, carrying the password now stored, is
 *     reported as done and writes and sends nothing. Its attempt is counted
 *     before the submitted password is tested and given back once it proves a
 *     repeat, so a parallel burst is counted before any guess is judged and it
 *     is never a free guess. One that overlapped the change and lost the version
 *     race to it is reported the same way and returns the session it signed.
 *   - A password-reset or verify-resend request repeated while the last
 *     token's email is seconds old issues nothing more; the bucket still
 *     counts every request.
 *   - In-tx variants (claimLegacyAccountInTx, claimHistoricalPersonInTx) accept a
 *     caller-owned transaction. The onboarding wizard runs a prospective member's claim
 *     through them twice: rehearsed and rolled back when the member answers, and applied
 *     in the transaction that completes onboarding, with every other held answer.
 *   - A claim records on its audit row the names of the member fields its fill-if-empty
 *     merge filled (never their values). An administrator's dispute revert clears those
 *     fields and no others, and only where they still hold the old record's value, so a
 *     value the member entered survives, and puts back a first competition year the claim
 *     replaced (replaced_fields on the row names it); the person stays a member and no
 *     onboarding step is reopened. A result naming both the member and the record is left
 *     with the member where they were registered for the event, otherwise with the record.
 *
 * Persistence:
 *   members, members_active, legacy_members, historical_persons (read for
 *   matching; written by a claim revert clearing a deceased flag that the
 *   member's own deceased marking cascaded onto the record, and by an
 *   administrator's name correction, which carries the display name to the held
 *   record, the results, the kicks records, the player hashtag and the name
 *   variants through personRename),
 *   mailing_list_subscriptions (a replaced login email resumes the lists a
 *   bounce had paused),
 *   event_result_entry_participants (a claim revert takes the member or the record off
 *   the results naming both), registrations (read, to tell which),
 *   account_tokens,
 *   member_onboarding_tasks (the checklist rows inserted at verification),
 *   audit_entries, outbox_emails,
 *   member_declared_anchors (add-only; deleted wholesale on PII purge by
 *   MemberService), work_queue_items (link help requests: insert + resolve),
 *   barred_email_hashes (read at registration; written by MemberDisciplineService).
 *   Tier-grant writes delegated to MembershipTieringService.
 *
 * Side effects:
 *   - audit_entries append (login lockout, password change and reset, claim,
 *     claim refused, claim step answered, anchor declared, claim revert,
 *     dispute opened / revert applied, help request approved / rejected,
 *     administrator name and profile-URL corrections, login email replaced,
 *     reset link sent by an administrator, address recovery requested, and the
 *     failure rows for a password notice and for a recovery link)
 *   - SES suppression lift through EmailSubscriptionService: for a bounced
 *     address on its member's request, and for an administrator's reset link or
 *     new login email
 *   - outbox_emails enqueue (verification, account-exists notice on a duplicate
 *     registration, the barred-address notice on a registration an expulsion
 *     barred, address recovery, reset, password-change confirmation, resend,
 *     and the reply telling a
 *     member their link request was answered, which carries the decision and,
 *     on a refusal, the administrator's reason, and the notice telling a member
 *     an administrator corrected their recorded name or their profile address,
 *     undid their claims, or replaced their login email, that last one going to
 *     the old address too;
 *     each of these administrator notices is queued best-effort inside the
 *     act's own transaction, keyed on its audit row)
 *   - work_queue_items insert (member_link_help_request intake with
 *     admin-alerts fan-out), raised from the identity-link category of the
 *     member contact form, which is the only way a member reaches this queue
 *
 * Service shape: singleton object (no external adapters beyond db.ts, the KMS-backed
 * JwtSigningAdapter resolved via getJwtSigningAdapter(), and the CaptchaAdapter the
 * human-challenge check resolves via getCaptchaAdapter(), so the entry forms'
 * controllers never select an adapter themselves; a verifier that cannot answer
 * surfaces as ServiceUnavailableError, never as a failed challenge).
 */
import { randomUUID, randomBytes } from 'crypto';
import argon2 from 'argon2';
import { hashPassword, CURRENT_PASSWORD_HASH_VERSION } from '../lib/passwordHash';
// A password-reset or verify-resend token issued within the repeat window marks
// a further request as the same request submitted twice. The rate-limit bucket
// still counts every request, as anti-enumeration needs.
import { REPEAT_REQUEST_SECONDS } from '../lib/repeatRequest';
import { auth, registration, legacyClaim, legacyMembers, account, memberOnboarding, memberDiscipline, outbox, workQueue, declaredAnchors, MemberAuthRow, LegacyMemberRow, AlreadyClaimedRow, HistoricalPersonClaimRow } from '../db/db';
import { barredEmailHash } from '../lib/barredEmailHash';
import {
  legacyMatchingService, type Candidate, type Confidence, type DobOutcome, type MemberEvidence,
} from './legacyMatchingService';
import { transaction, rehearse, auditEntries, mailingListSubscriptions } from '../db/db';
import { accountTokenService } from './accountTokenService';
import { emailService } from './emailService';
import {
  applyMemberRenameInTx, applyPlayerTagMoveInTx, memberRenameAudit, memberRenameLines,
  playerTagMoveLines, resolveMemberRename, resolveMemberTagMove, type PlayerTagMove,
} from './personRename';
import { assertAdministrator } from './adminActGuards';
import { workQueueService } from './workQueueService';
import { clearAll as rateLimitClearAll, hit as rateLimitHit, refund as rateLimitRefund } from './rateLimitService';
import { readIntConfig } from './configReader';
import { hourPhrase } from '../lib/hourPhrase';
import { waitInMinutes } from '../lib/waitText';
import { config } from '../config/env';
import type { PageViewModel } from '../types/page';
import { getCaptchaAdapter } from '../adapters/captchaAdapter';
// The permanent dev/staging register-allowlist bootstrap: applyDevStagingBootstrapAdmin
// promotes a registrant whose email is on the operator allowlist to admin. It is
// active in dev/staging only; the env-config fail-fast guard prevents its trigger
// from being set in production, where the single-shot SSM-token claim is the
// first-admin (and break-glass recovery) path.
import { applyDevStagingBootstrapAdmin } from '../dev-bootstrap/runtime';
import { ConflictError, ForbiddenError, isServiceError, NotFoundError, RateLimitedError, ServiceUnavailableError, ValidationError } from './serviceErrors';
import { createSessionJwt } from './jwtService';
import { cleanUserText, hasReversingCharacter, optionalReason } from '../lib/textSanitizer';
import { isUniqueConstraintError } from './sqliteRetry';
import { appendAuditEntry, findOwnLatestAudit, findStandingOwnAct, isMember, type AuditAppendInput } from './auditService';

/**
 * Where a claim-evidence row goes. A member's lands in the audit log at once.
 * The onboarding wizard passes its own sink, which holds a prospective member's
 * row on their task row until the transaction that makes them a member.
 */
export type AuditSink = (input: AuditAppendInput) => void;
import { logOperationalError, recordOperationalError } from './operationalErrors';
import {
  liftAddressSuppressionByAdministrator, liftOwnAddressSuppression, recoverBouncedAddressInTx,
} from './emailSubscriptionService';
import {
  applyAutoLinkRevertGrantInTx, applyLegacyClaimBoardGrantInTx, applyLegacyClaimGrantInTx,
  getTierStatus, hasHonorGrant, type MemberTier,
} from './membershipTieringService';
import { createHash } from 'crypto';
import { logger } from '../config/logger';
import { type SimulatedEmailPreview } from './simulatedEmailService';

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MIN_DISPLAY_NAME = 2;
const MAX_NAME_PART = 35;
const MAX_DISPLAY_NAME = 70;
// The administrator's reason for rejecting a link-help request or upholding a
// dispute, matching the length the work-queue form allows.
const MAX_RESOLVE_REASON = 500;

function normalizeEmail(email: string): string {
  return email.toLowerCase().trim();
}

import { slugifyForTag } from './slugify';
import { checkTypedSlug } from './typedTokenRules';
import {
  assembleFullName, latinFold, matchReservedNameWord, memberSurnameKey, normalizeNameCase,
  stripAccents, surnameKey, surnameKeyMatchesName,
} from './nameUtils';
import { normalizeImportedLocation } from './memberLocationRules';
import { personLocation } from './countryUtils';
// Type only: the month picker on the claim step's last-attempt block renders the
// same option shape the profile and personal-details date controls render, so
// there is one shape for a month select rather than three.
import type { SelectOption } from './memberService';

/**
 * Generate a unique slug. Appends _2, _3, etc. on conflict. The name folds to
 * the tag alphabet the way every other slug and hashtag on the site does, so a
 * member's profile URL, uploader tag and player tag read the same as a
 * historical record's player tag made from the same name.
 */
function generateUniqueSlug(displayName: string): string {
  const base = slugifyForTag(displayName);
  if (!base) {
    // Backstop only. Registration refuses a blank profile URL when the display
    // name carries no Latin letter, so a member whose name cannot produce a
    // readable address supplies their own rather than reaching this. An
    // unreadable address is permanent, so this is a last resort, never a
    // default anyone is given.
    const fallback = `member_${randomUUID().slice(0, 8)}`;
    return fallback;
  }

  const exists = (slug: string): boolean =>
    (registration.checkSlugExists.get(slug) as { exists_flag: number } | undefined) !== undefined;

  if (!exists(base)) return base;

  let suffix = 2;
  while (exists(`${base}_${suffix}`)) suffix++;
  return `${base}_${suffix}`;
}

// ── Page content contracts ─────────────────────────────────────────────────
// Consumed by authController and claimController renders. Kept here so page
// contracts live with the domain service that owns the business logic behind
// each page.

/** A refused field's message, keyed by the field's name, shown beside its input. */
export type FormFieldErrors = Record<string, string>;

export interface LoginContent {
  returnTo?: string;
  authReason?: string;
  /** Arrived from a completed password reset, which signs nobody in: the page
   *  says the password was reset and the person logs in with the new one. */
  passwordReset?: boolean;
  /** The address typed on a refused login, kept so only the password is retyped. */
  email?: string;
  error?: string;
  fieldErrors?: FormFieldErrors;
  turnstileSiteKey?: string | null;
  captchaStubbed?: boolean;
}

export interface RegisterContent {
  error?: string;
  fieldErrors?: FormFieldErrors;
  /** Informational: the typed profile URL was folded and is shown for checking. */
  notice?: string;
  givenNames?: string;
  familyName?: string;
  displayName?: string;
  slug?: string;
  email?: string;
  /** The bylaws box stays ticked when the form comes back with an error. */
  bylawsAgreed?: boolean;
  turnstileSiteKey?: string | null;
  captchaStubbed?: boolean;
}

export interface CheckEmailContent {
  resent?: boolean;
  /** The address just registered, as typed; the same line whether or not it
   *  already had an account. Absent on a direct visit or a reload. */
  sentTo?: string;
  emailPreview?: SimulatedEmailPreview;
  error?: string;
  fieldErrors?: FormFieldErrors;
  turnstileSiteKey?: string | null;
  captchaStubbed?: boolean;
  /** How long the verification link lives, phrased for reading ("1 hour",
   *  "24 hours"), from the same setting that sets the link's own expiry, so
   *  the page never states a lifetime the link lacks. */
  verifyLinkLifetime: string;
}

export interface VerifyResultContent {
  ok: boolean;
  signInPrompt?: boolean;
  /** The link was already used to verify this account: a repeat, reported as
   *  the first outcome with a sign-in prompt rather than as an error. */
  alreadyVerified?: boolean;
  /** The resend form on an invalid link carries the human-verification
   *  challenge, which the resend route requires. */
  turnstileSiteKey?: string | null;
  captchaStubbed?: boolean;
  /** How long a verification link lives, phrased for reading, from the setting
   *  that sets the link's own expiry. */
  verifyLinkLifetime: string;
}

export interface PasswordForgotContent {
  error?: string;
  fieldErrors?: FormFieldErrors;
  turnstileSiteKey?: string | null;
  captchaStubbed?: boolean;
}

export interface PasswordForgotSentContent {
  email?: string;
  /**
   * Simulated-email card for the post-submit sent state. Populated only when
   * SES_ADAPTER=stub (dev, staging, and production while email is dark); null
   * once email is live, where no card renders and no reset token is ever
   * exposed to a visitor. Mirrors the
   * pattern on /register/check-email so a tester completes the reset on the
   * page.
   */
  emailPreview?: SimulatedEmailPreview;
  /** How long the reset link lives, phrased for reading, from the setting that
   *  sets the link's own expiry. */
  resetLinkLifetime: string;
}

export interface PasswordResetContent {
  /** The token the form posts back to; absent when the link is dead, so no
   *  form renders. */
  token: string | undefined;
  /** The link is unknown, expired or already used: the page refuses it and
   *  offers a new link instead of a form that could only fail. */
  linkDead?: boolean;
  /** How long a reset link lives, phrased for reading, from the setting that
   *  sets the link's own expiry. */
  resetLinkLifetime: string;
  error?: string;
  fieldErrors?: FormFieldErrors;
  turnstileSiteKey?: string | null;
  captchaStubbed?: boolean;
}

export interface ClaimHpConfirmContent {
  personId?: string;
  personName?: string;
  country?: string | null;
  isHof?: boolean;
  isBap?: boolean;
  firstNameWarning?: boolean;
  clubAffiliations?: string[];
  eventsAttended?: Array<{ title: string; year: number }>;
  memberSlug?: string;
  error?: string;
  cancelHref: string;
}

/**
 * One card in the onboarding wizard's claim step at
 * `/register/wizard/legacy_claim`, built from one matching candidate: an old
 * account, a competition record, or an account and the record the pipeline
 * linked to it, presented as one.
 *
 * `cardKind` decides the card's one claim control, or that it has none. A
 * member who claims no card answers the step instead, which completes it:
 *  - `claim`: an old account (with its linked record, if any) the member's own
 *    email or date of birth corroborates. Posts to the claim route.
 *  - `claim_record_page`: a competition record with no old account, reached by
 *    name. Links to its confirmation page, which carries the first-name
 *    warning.
 *  - `claim_with_surname`: reached by the member's evidence but carrying a
 *    different surname. Posts to the route that records that surname as a
 *    former surname and claims in one step. Where the old name is one word it
 *    carries no surname to record, so the card says so and has no control.
 *  - `needs_admin`: an old account neither the member's email nor their date
 *    of birth matches. No claim control; adding the old email that reaches it,
 *    or correcting the date of birth, makes it claimable here, during signup.
 */
export interface LinkHistoryCandidate {
  cardKind: 'claim' | 'claim_record_page' | 'claim_with_surname' | 'needs_admin';
  /** Display copy: the name as it appears on the record, or the account. */
  displayName: string;
  /** How strong the match is and what found it. Never an anchor value. */
  provenanceLabel: string;
  /** The candidate's ids, posted back by the card's forms. */
  accountId: string | null;
  recordId: string | null;
  /** The surname the target carries, on a `claim_with_surname` card; null when its name is one word. */
  differingSurname: string | null;
  /** The confirmation page, on a `claim_record_page` card. */
  claimRecordHref: string | null;
  country: string | null;
  isHof: boolean;
  isBap: boolean;
  firstYear: number | null;
  /** Club names from legacy_person_club_affiliations for this person. */
  clubAffiliations: string[];
  /** Events attended, newest first. */
  eventsAttended: Array<{ title: string; year: number }>;
}

/**
 * View-model for the onboarding wizard's claim step at
 * `/register/wizard/legacy_claim`: the cards the member's own evidence reaches,
 * strongest first, and the declared-anchor form. There is no search box: a
 * member reaches old records only through the matching the step runs on their
 * own evidence. Rendering writes nothing.
 */
export interface LinkHistoryContent {
  memberSlug: string;
  /**
   * Whether the task still needs its answer. False once it is completed, which
   * is what stops the page offering a decision to someone who has already made
   * one and would otherwise submit into a silent no-op.
   */
  showNoLinkAnswers?: boolean;
  /**
   * The last attempt at the match, offered to a member who has just said they
   * held an old account but cannot find it. The task is already complete by the
   * time this renders; nothing here gates finishing.
   */
  sharpenNotice?: boolean;
  /** The date of birth on file, offered for correction during that attempt. */
  birthDay?: string;
  birthMonth?: string;
  birthYear?: string;
  birthMonthOptions?: SelectOption[];
  /** Set after a correction is submitted, so the member sees the re-check happened. */
  birthDateSavedNotice?: boolean;
  /** Success when the date changed; informational when the same date came back. */
  birthDateNoticeTone?: 'ok' | 'info';
  /** Where "carry on" goes: the member's next outstanding task. */
  continueHref?: string;
  /** The member's own profile. The claim step renders no link to it: a registrant is still onboarding. */
  dashboardHref: string;
  /** The cards, in the matching order: claimable first, strongest first. */
  candidates: LinkHistoryCandidate[];
  /** True when the member's evidence reaches nothing the step can show. */
  lowConfidenceBanner: boolean;
  /**
   * Inline message surfaced as a banner when a claim-step action returns a
   * validation_error. Threaded through by the controller; null/undefined
   * when no validation message applies.
   */
  validationMessage?: string;
  /** One message per refused field, keyed by the field's form name. */
  fieldErrors?: Record<string, string>;
  declaredAnchors?: DeclaredAnchorView[];
  /** Banner after an anchor add redirected back: confirms the save and the
   * match re-check without leaking whether anything matched. */
  anchorSavedNotice?: 'saved' | null;
  /** Same-name collision against already-claimed records; renders the
   * "is one of these you?" prompt with the dispute affordance. */
  conflictPrompt: { records: RegistrationConflictRecord[] } | null;
}

// ── Business result contracts ──────────────────────────────────────────────

export interface RegisteredMember {
  id: string;
  slug: string;
  displayName: string;
  isAdmin: number;
  passwordVersion: number;
}

// `slug_folded`: the typed profile URL folds to a different token, so nothing is
// created yet; the form is shown again holding the folded URL and saying so,
// because the URL is permanent and the member sees it before it is fixed.
export type RegisterResult =
  /** `created` is for deciding whether this browser may be shown the link a
   *  switched-off mail service captured; nothing else on the page may differ. */
  | { status: 'registered'; created: boolean }
  | { status: 'slug_folded'; slug: string; notice: string };

// Lazy-initialised dummy argon2id hash used to equalise wall-clock between
// the present-user verify path and the absent-user no-row path. argon2.verify
// always returns false against this hash for any input the caller supplies,
// so the result is unconditionally discarded; only the wall-clock matters.
// Anti-enumeration: response timing must not leak whether an email is
// registered.
let _dummyHashPromise: Promise<string> | null = null;
function getDummyArgonHash(): Promise<string> {
  if (_dummyHashPromise === null) {
    _dummyHashPromise = hashPassword('footbag-dummy-timing-equaliser');
  }
  return _dummyHashPromise;
}

// Anti-enumeration timing equaliser for the single-use-token email flows
// (password-reset request, verify-email resend). The exists branch generates a
// token (random bytes + sha256) before enqueuing its email; the not-found
// branch must not return early having done nothing, or the wall-clock gap leaks
// whether the email is registered. Mirrors the login phantom-verify: reproduce
// the token-generation work and discard it. The two sub-millisecond DB inserts
// the real path adds are constant-time and below HTTP-observable noise.
function burnTokenIssuanceTiming(): void {
  const raw = randomBytes(32).toString('base64url');
  createHash('sha256').update(raw).digest('hex');
}

/** The refusal a restricted member sees on signing in with the right password. */
export const RESTRICTED_SIGN_IN_MESSAGE =
  'This account is restricted. The email IFPA sent you explains why and how to respond.';

/**
 * Verify member credentials against the database.
 *
 * Returns the member row on success and null when sign-in fails (wrong
 * password, not found, unverified, deceased). A restricted account throws
 * ForbiddenError naming the restriction, and only once the password verifies.
 */
async function verifyMemberCredentials(
  email: string,
  password: string,
): Promise<MemberAuthRow | null> {
  const normalized = normalizeEmail(email);
  const member = auth.findMemberByEmail.get(normalized) as MemberAuthRow | undefined;

  if (!member) {
    // Phantom verify against a constant hash so wall-clock for absent
    // emails matches the present-email verify path. Result is discarded;
    // we always return null on this branch. Defends against the timing
    // oracle that would otherwise enumerate registered emails.
    try {
      await argon2.verify(await getDummyArgonHash(), password);
    } catch {
      // argon2.verify can throw on certain malformed-hash conditions;
      // swallow because the only purpose here is the wall-clock cost.
    }
    return null;
  }

  const valid = await argon2.verify(member.password_hash, password);
  if (!valid) {
    return null;
  }

  // Only someone holding the password reaches this line, so naming the
  // restriction tells an outsider nothing about which addresses have accounts.
  if (member.restricted_at) {
    throw new ForbiddenError(RESTRICTED_SIGN_IN_MESSAGE);
  }

  const now = new Date().toISOString();
  auth.updateMemberLastLogin.run(now, now, member.id);

  // A verified sign-in is the one moment the plaintext is in hand, so a hash
  // made under an older scheme is re-derived here at the current cost.
  if (member.password_hash_version < CURRENT_PASSWORD_HASH_VERSION) {
    const rehashed = await hashPassword(password);
    auth.updatePasswordHash.run(rehashed, CURRENT_PASSWORD_HASH_VERSION, now, member.id, member.password_hash);
  }

  return member;
}

/** The two login buckets of one address: per client IP, which is appended, and
 *  for the account as a whole. Both end on the separator, so clearing one
 *  address never reaches another that begins the same way. */
const loginPerIpPrefix = (normalizedEmail: string) => `login:${normalizedEmail}:`;
const loginAccountKey = (normalizedEmail: string) => `login-account:${normalizedEmail}:`;

/** End every login wait on the address and restart its counts, whichever
 *  connection the attempts came from. */
function clearLoginAttempts(email: string): void {
  const normalized = normalizeEmail(email);
  rateLimitClearAll(loginPerIpPrefix(normalized));
  rateLimitClearAll(loginAccountKey(normalized));
}

/**
 * Attempt a login: rate-limit by normalized email + client IP, with a lockout
 * that outlasts the counting window once the ceiling is reached, then delegate
 * to credential verification. Throws RateLimitedError when the bucket is
 * exceeded; returns null on invalid credentials.
 */
async function attemptLogin(
  email: string,
  password: string,
  ip: string,
): Promise<MemberAuthRow | null> {
  const normalized = normalizeEmail(email);
  const maxAttempts = readIntConfig('login_rate_limit_max_attempts', 10);
  const windowMinutes = readIntConfig('login_rate_limit_window_minutes', 15);
  // The lockout that follows the ceiling, which outlasts the window that counted
  // up to it. Without it the refusal lasts only the window's remainder, so an
  // attacker who exhausts the attempts late in a window waits seconds.
  const cooldownMinutes = readIntConfig('login_cooldown_minutes', 30);
  // Per (email, IP) bucket: throttles one attacker hammering one account.
  const rl = rateLimitHit(`${loginPerIpPrefix(normalized)}${ip}`, maxAttempts, windowMinutes, cooldownMinutes);
  // Per-account bucket independent of IP: caps distributed credential-stuffing of
  // a single account from many IPs, which the per-IP bucket cannot see. Always
  // hit so the count accrues on every attempt regardless of the per-IP outcome.
  const accountMaxAttempts = readIntConfig('login_account_rate_limit_max_attempts', 30);
  const accountWindowMinutes = readIntConfig('login_account_rate_limit_window_minutes', 60);
  const accountRl = rateLimitHit(loginAccountKey(normalized), accountMaxAttempts, accountWindowMinutes);
  // One lockout is one audit row, written on the attempt that crossed a
  // ceiling; the refusals that follow write nothing, or the ledger would read
  // as many lockouts. Audited only when the address is a member's, and then by
  // id: a typed address that names no member is not a person the ledger should
  // hold. The caller's response is the same either way.
  if (rl.crossed || accountRl.crossed) {
    const member = auth.findOnboardedMemberIdByEmail.get(normalized) as { id: string } | undefined;
    if (member) {
      const crossed = rl.crossed ? rl : accountRl;
      appendAuditEntry({
        actionType: 'auth.login_rate_limited',
        actorType: 'system',
        actorMemberId: null,
        entityType: 'member',
        entityId: member.id,
        metadata: {
          retryAfterSeconds: crossed.retryAfterSeconds,
          bucket: rl.crossed ? 'email_ip' : 'account',
          windowMinutes: rl.crossed ? windowMinutes : accountWindowMinutes,
          maxAttempts: rl.crossed ? maxAttempts : accountMaxAttempts,
        },
      });
    }
  }
  if (!rl.allowed || !accountRl.allowed) {
    const retryAfterSeconds = Math.max(rl.retryAfterSeconds ?? 0, accountRl.retryAfterSeconds ?? 0);
    throw new RateLimitedError(
      'Too many failed login attempts. Please try again later.',
      retryAfterSeconds,
    );
  }
  return verifyMemberCredentials(email, password);
}

/**
 * Validate the two recorded parts of a member's legal name.
 *
 * The family name is required and the given names are not. The family name is
 * the anchor every claim path matches on, so it is the part that must always be
 * there; a member whose legal name is a single word, which is ordinary in much
 * of the world, records that one name here and leaves the given names empty.
 * Demanding both parts is what would refuse those members at the door.
 *
 * Nothing here restricts the character set beyond the existing safety check:
 * accents, apostrophes, hyphens, internal spaces and non-Latin scripts are all
 * real parts of real names.
 *
 * Lengths follow the UK Government Data Standards Catalogue person-name
 * standard: each part at most 35 characters, the assembled name at most 70.
 */
function validateNameParts(givenNames: string, familyName: string, opts: NameRuleOptions): void {
  if (!familyName) {
    throw new ValidationError(
      givenNames
        ? 'Enter your family name. If you have only one name, enter it as your family name.'
        : 'Enter your name.',
    );
  }
  if (familyName.length > MAX_NAME_PART) {
    throw new ValidationError(`Family name must be ${MAX_NAME_PART} characters or fewer.`);
  }
  if (givenNames.length > MAX_NAME_PART) {
    throw new ValidationError(`Given names must be ${MAX_NAME_PART} characters or fewer.`);
  }
  const assembled = assembleFullName(givenNames, familyName);
  if (assembled.length > MAX_DISPLAY_NAME) {
    throw new ValidationError(`Your name must be ${MAX_DISPLAY_NAME} characters or fewer in total.`);
  }
  if (givenNames) assertSafeNameCharacters(givenNames, 'Given name', opts);
  if (familyName) assertSafeNameCharacters(familyName, 'Family name', opts);
  if (/\d/.test(assembled)) {
    throw new ValidationError('Your name must not contain digits.');
  }
  if (assembled.length < 2) {
    throw new ValidationError('Your name must be at least two characters.');
  }
}

/**
 * The names a member's record carries: the two recorded parts of the legal
 * name, those parts assembled, the display name, and the surname key both name
 * rules are held to.
 *
 * A blank display name falls back to the assembled legal name, which is what
 * lets a member who wants no separate public name simply leave it empty.
 */
export interface MemberNames {
  givenNames:  string;
  familyName:  string;
  realName:    string;
  displayName: string;
  surnameKey:  string;
}

/**
 * What differs between the accounts these name rules run for.
 *
 * The platform's own account carries the display name shown as the uploader
 * attribution on curated media. The reserved-word rule refuses a name that
 * asserts an official IFPA or site position its holder does not hold, and that
 * account is the one holder of the position, so it alone is lifted there. Every
 * other rule applies to that account unchanged.
 */
interface NameRuleOptions {
  isPlatformAccount: boolean;
}

/**
 * Clean, NFC-normalize, fix clearly careless capitalization (normalizeNameCase)
 * and assemble a member's names into the shape the rules and the write both read.
 *
 * Deriving the assembled legal name and the surname key here, rather than at
 * each call site, is what keeps a name written at registration and a name
 * written by an administrator correction from being held to different
 * standards: both reach the rules through this one shape.
 */
function normalizeMemberNames(
  givenNames: string,
  familyName: string,
  displayName: string,
): MemberNames {
  // Cleaned first, so markup and stray control characters are gone before the
  // name rules read the value; the rules themselves still refuse what cleaning
  // leaves, such as an invisible formatting character or a reserved word. A
  // text-reversing character is one cleaning removes, so it is refused here on
  // the name as typed: a name is never recorded differently from what was typed.
  const cleanName = (raw: string, fieldName: string, label: string): string => {
    if (hasReversingCharacter(raw)) throw new ValidationError(invisibleNameMessage(label));
    return cleanUserText(raw, 'single_line', fieldName).normalize('NFC');
  };
  const trimmedGivenNames = normalizeNameCase(cleanName(givenNames, 'givenNames', 'Given name'));
  const trimmedFamilyName = normalizeNameCase(cleanName(familyName, 'familyName', 'Family name'));
  const realName = assembleFullName(trimmedGivenNames, trimmedFamilyName);
  return {
    givenNames:  trimmedGivenNames,
    familyName:  trimmedFamilyName,
    realName,
    displayName: normalizeNameCase(cleanName(displayName, 'displayName', 'Display name')) || realName,
    // Both name rules key on the recorded family name rather than the last word
    // of the full name. A member whose only name is a given name is held to that
    // name, so neither rule becomes unsatisfiable for them.
    surnameKey: memberSurnameKey({
      family_name: trimmedFamilyName || null,
      given_names: trimmedGivenNames || null,
      real_name:   realName,
    }),
  };
}

/**
 * The complete rule set a member's names are held to, wherever they are
 * written. Registration and the administrator correction both run this, so a
 * correction can never take a name registration would refuse.
 *
 * A display name equal to the assembled legal name skips the surname rule
 * because it trivially satisfies it.
 */
function validateMemberNames(names: MemberNames, opts: NameRuleOptions): void {
  validateNameParts(names.givenNames, names.familyName, opts);
  if (names.displayName.length < MIN_DISPLAY_NAME) {
    throw new ValidationError(`Display name must be at least ${MIN_DISPLAY_NAME} characters.`);
  }
  if (names.displayName.length > MAX_DISPLAY_NAME) {
    throw new ValidationError(`Display name must be ${MAX_DISPLAY_NAME} characters or fewer.`);
  }
  assertSafeNameCharacters(names.displayName, 'Display name', opts);
  if (names.displayName !== names.realName) {
    validateDisplayNameSurname(names.displayName, names.surnameKey);
  }
}

/**
 * Validate that a display name shares a surname with the real name.
 */
function validateDisplayNameSurname(displayName: string, registrantSurnameKey: string): void {
  // The display name is one free-text string; the family name it must carry may
  // be several words. Checking that the display name ends with the family name
  // is what admits a member called "Belouin Ollivier" choosing to show
  // "B. Belouin Ollivier"; comparing last word to last word would refuse it.
  if (!surnameKeyMatchesName(registrantSurnameKey, displayName)) {
    throw new ValidationError('Display name must end with your whole family name, as you typed it above.');
  }
}

// UTS #39 display-name safety. A member's public display name is unforgeable
// attribution, so a name that mimics another member through invisible characters
// or cross-script homoglyphs is a spoofing vector. Two checks run on the
// NFC-normalized name: forbidden code points, then the single-script rule.
//
// The scripts tested for the mixed-script rule. A name's letters must resolve to
// a single script, with the CJK augmentations allowed (Japanese = Han + kana,
// Korean = Han + Hangul), so an ordinary name in any one writing system passes
// while a Latin/Cyrillic/Greek homoglyph mix is rejected.
const NAME_SCRIPT_TESTS: ReadonlyArray<readonly [string, RegExp]> = [
  ['Latin',      /\p{Script=Latin}/u],
  ['Cyrillic',   /\p{Script=Cyrillic}/u],
  ['Greek',      /\p{Script=Greek}/u],
  ['Han',        /\p{Script=Han}/u],
  ['Hiragana',   /\p{Script=Hiragana}/u],
  ['Katakana',   /\p{Script=Katakana}/u],
  ['Hangul',     /\p{Script=Hangul}/u],
  ['Arabic',     /\p{Script=Arabic}/u],
  ['Hebrew',     /\p{Script=Hebrew}/u],
  ['Devanagari', /\p{Script=Devanagari}/u],
  ['Thai',       /\p{Script=Thai}/u],
  ['Armenian',   /\p{Script=Armenian}/u],
  ['Georgian',   /\p{Script=Georgian}/u],
];

function resolvedNameScripts(name: string): Set<string> {
  const scripts = new Set<string>();
  for (const ch of name) {
    if (!/\p{L}/u.test(ch)) continue; // only letters carry a script for this rule
    for (const [scriptName, re] of NAME_SCRIPT_TESTS) {
      if (re.test(ch)) { scripts.add(scriptName); break; }
    }
    // A letter from a script outside the tested set is left unattributed rather
    // than forcing a false mixed-script rejection of an uncommon writing system.
  }
  return scripts;
}

function isSingleAllowedScript(scripts: Set<string>): boolean {
  if (scripts.size <= 1) return true;
  const s = [...scripts];
  const japanese = s.every(x => x === 'Han' || x === 'Hiragana' || x === 'Katakana');
  const korean   = s.every(x => x === 'Han' || x === 'Hangul');
  return japanese || korean;
}

function invisibleNameMessage(label: string): string {
  return `${label} must not contain invisible or control characters.`;
}

/**
 * Reject the homograph / spoofing vectors an attacker uses to mimic another
 * member's name, and the role claims that mimic the platform itself. Runs on
 * the NFC-normalized name.
 * - A reserved word carried as one of the name's own words claims a position the
 *   registrant does not hold ("Footbag Official", "IFPA Support"). Checked first,
 *   because it is the only one of the three a plain ASCII name can trip.
 * - `\p{C}` covers control, format (zero-width joiners, bidi overrides, BOM),
 *   surrogate, private-use, and unassigned code points; none appear in a real name.
 * - The mixed-script rule rejects letters drawn from more than one script (a
 *   Cyrillic 'а' hidden inside a Latin name).
 */
function assertSafeNameCharacters(name: string, label: string, opts: NameRuleOptions): void {
  if (!opts.isPlatformAccount && matchReservedNameWord(name)) {
    throw new ValidationError(`${label} must not include a word reserved for official IFPA and site roles.`);
  }
  if (/\p{C}/u.test(name)) {
    throw new ValidationError(invisibleNameMessage(label));
  }
  if (!isSingleAllowedScript(resolvedNameScripts(name))) {
    throw new ValidationError(`${label} must not mix letters from different scripts.`);
  }
}

const SLUG_PATTERN = /^[a-z0-9]([a-z0-9_]*[a-z0-9])?$/;
// Matches the display-name limit: the default profile URL derives from the
// display name, so a registrant's generated URL must fit the URL rule.
const MAX_SLUG_LENGTH = 70;
const MIN_SLUG_LENGTH = 2;

function validateSlug(
  slug: string,
  registrantSurnameKey: string,
  opts: NameRuleOptions = { isPlatformAccount: false },
): void {
  if (slug.length < MIN_SLUG_LENGTH) {
    throw new ValidationError(`Profile URL must be at least ${MIN_SLUG_LENGTH} characters.`);
  }
  if (slug.length > MAX_SLUG_LENGTH) {
    throw new ValidationError(`Profile URL must be ${MAX_SLUG_LENGTH} characters or fewer.`);
  }
  if (!SLUG_PATTERN.test(slug)) {
    throw new ValidationError('Profile URL must contain only lowercase letters, numbers, and underscores.');
  }
  // A member-chosen URL is free text that need only carry the surname, so it can
  // claim a role the name itself is refused for; an auto-generated one derives
  // from the already-checked display name and never reaches this. The platform's
  // own account is lifted from this rule for the same reason its name is: the
  // rule refuses a claim to a position its holder does not hold, and that
  // account holds it.
  if (!opts.isPlatformAccount && matchReservedNameWord(slug)) {
    throw new ValidationError('Profile URL must not include a word reserved for official IFPA and site roles.');
  }
  // A profile URL carries no spaces, so a family name of several words could
  // never be contained in one and every slug the member tried would be refused.
  // The rule is held to the family name's final word, which is satisfiable and
  // still ties the public address to the name.
  //
  // Both sides fold to letters and digits before the comparison, because a slug
  // holds nothing else. Unfolded, the rule refuses every slug a member named
  // O'Brien or Smith-Jones could type: the apostrophe and the hyphen survive
  // into the surname key and no valid slug can carry either. Folding the slug
  // as well makes o_brien as good as obrien.
  //
  // A family name written in Han, Cyrillic, Hangul or any other non-Latin
  // script folds to nothing and the rule does not apply, because no profile URL
  // can contain any spelling of it and holding the member to one leaves them no
  // address they could ever choose. The reserved-word rule, the pattern and
  // uniqueness still stand.
  const slugSurname = latinFold(surnameKey(registrantSurnameKey));
  if (slugSurname && !latinFold(slug).includes(slugSurname)) {
    throw new ValidationError('Profile URL must contain the last word of your family name.');
  }
}

/**
 * When registration hits an already-registered email, notify the real account
 * address out of band instead of revealing the collision to the submitter. The
 * notice tells the owner how to sign in or reset the password from the site
 * and carries no link, per the email link policy; the person who submitted the
 * form gets the identical "check your email" response either way. Strict
 * enqueue so an outbox outage fails the same way the new-account verify enqueue
 * does (503 on both branches), never a status difference that leaks existence.
 */
function enqueueAccountExistsNotice(
  existing: { id: string; login_email: string },
): void {
  // At most one a minute to an address, so a double click or a re-post sends
  // one notice, and an attempt made later still reaches the owner. A
  // registration attempt changes nothing on the existing account, so it writes
  // no audit row; the outbox row is the record that the notice went.
  const keyPrefix = `account_exists_notice:${existing.id}:`;
  if (noticeQueuedJustNow(keyPrefix)) return;
  emailService.send({
    template: 'account_exists_notice',
    params: {},
    recipientEmail: existing.login_email,
    recipientMemberId: existing.id,
    idempotencyKey: `${keyPrefix}${Date.now()}`,
    strict: true,
  });
}

/** Whether a notice whose key opens with this prefix was queued within the repeat window. */
function noticeQueuedJustNow(keyPrefix: string): boolean {
  const since = new Date(Date.now() - REPEAT_REQUEST_SECONDS * 1000).toISOString();
  return outbox.findQueuedSinceByKeyPrefix.get(keyPrefix, keyPrefix, since) !== undefined;
}

/**
 * Tell the holder of an address an expulsion barred that it cannot register,
 * out of band, the way the account-exists notice is sent: at most one a minute,
 * keyed on the barred hash, strict so an outbox outage fails as the other
 * registration paths do. The address belongs to no member, so the row names
 * none.
 */
function enqueueBarredRegistrationNotice(address: string, barredHash: string): void {
  const keyPrefix = `registration_refused_barred:${barredHash}:`;
  if (noticeQueuedJustNow(keyPrefix)) return;
  emailService.send({
    template: 'registration_refused_barred',
    params: {},
    recipientEmail: address,
    recipientMemberId: null,
    idempotencyKey: `${keyPrefix}${Date.now()}`,
    strict: true,
  });
}

/**
 * An unverified account whose verify email was queued seconds ago is the same
 * registration submitted again (a double click, a back-button re-post, two
 * submits racing): the first submit already sent the one email it needed, so
 * the repeat reports the same outcome and sends nothing. A first email that
 * never reached the outbox does not count, and neither does one older than the
 * repeat window, so a member whose email never arrived can try again. The
 * response is identical either way and the argon2 cost is paid before this is
 * asked, so the difference is not observable to the submitter.
 */
function isRegistrationRepeat(account: { id: string; email_verified_at: string | null }): boolean {
  return account.email_verified_at === null
    && accountTokenService.hasFreshQueuedToken(account.id, 'email_verify', 'verify:', REPEAT_REQUEST_SECONDS);
}

/**
 * A registration naming a profile URL someone already holds. The page fills the
 * URL in from the name, so a person registering again always sends one that is
 * taken, by themselves. Answering "taken" for a new address but "check your
 * email" for a registered one would let anybody test an address with a URL they
 * know is taken, so the page answers "taken" to all of them except the person
 * whose password for that address is right, who gets the same answer as any
 * other repeat. Whoever submitted it, the owner of a registered address is told
 * by mail.
 *
 * The password check costs the same whether or not the address has an account,
 * and is counted against the address as a sign-in is, given back only when it
 * proves the repeat, so it is never a free way to guess a password.
 */
async function isOwnRepeatOnTakenUrl(normalizedEmail: string, password: string): Promise<boolean> {
  const barred = memberDiscipline.findBarredHash.get(barredEmailHash(normalizedEmail)) !== undefined;
  const found = registration.findForDuplicateNotice.get(normalizedEmail) as
    | { id: string; login_email: string; email_verified_at: string | null; password_hash: string | null }
    | undefined;
  const existing = barred ? undefined : found;
  const bucketKey = `register-repeat:${normalizedEmail}`;
  const rl = rateLimitHit(
    bucketKey,
    readIntConfig('login_rate_limit_max_attempts', 10),
    readIntConfig('login_rate_limit_window_minutes', 15),
  );
  const matches = await argon2.verify(existing?.password_hash ?? await getDummyArgonHash(), password);
  if (!existing) {
    burnTokenIssuanceTiming();
    return false;
  }
  if (!isRegistrationRepeat(existing)) enqueueAccountExistsNotice(existing);
  if (!rl.allowed || !existing.password_hash || !matches) return false;
  rateLimitRefund(bucketKey);
  return true;
}

async function registerMember(
  email: string,
  password: string,
  confirmPassword: string,
  givenNames: string,
  familyName: string,
  displayName: string,
  ip: string,
  bylawsAgreed: boolean,
  requestedSlug?: string,
): Promise<RegisterResult> {
  // Rate-limit by caller IP before any validation or argon2 hashing, so a tight
  // loop of distinct-email registrations from one source cannot flood the outbox
  // or exhaust CPU. Keyed on the IP alone because there is no account, and so no
  // address to key on, until the registration lands.
  const maxAttempts = readIntConfig('register_rate_limit_max_attempts', 10);
  const windowMinutes = readIntConfig('register_rate_limit_window_minutes', 15);
  const rl = rateLimitHit(`register:${ip}`, maxAttempts, windowMinutes);
  if (!rl.allowed) {
    throw new RateLimitedError(
      'Too many registration attempts. Please try again later.',
      rl.retryAfterSeconds,
    );
  }

  // A registrant is a person claiming their own name, never the platform's own
  // account, so the reserved-word rule always applies here.
  const names = normalizeMemberNames(givenNames, familyName, displayName);
  validateMemberNames(names, { isPlatformAccount: false });
  const trimmedGivenNames  = names.givenNames;
  const trimmedFamilyName  = names.familyName;
  const trimmedRealName    = names.realName;
  const trimmedDisplayName = names.displayName;
  const registrantSurnameKey = names.surnameKey;
  const trimmedEmail = email.trim();
  const normalizedEmail = normalizeEmail(trimmedEmail);

  // A typed profile URL folds by the one rule, like every slug on the site, and
  // the URL checks judge the folded form.
  const typedSlug = requestedSlug?.trim() ?? '';
  const userProvidedSlug = typedSlug !== '';
  const slugCheck = userProvidedSlug ? checkTypedSlug(typedSlug, 'profile') : null;
  if (slugCheck && !slugCheck.ok) throw new ValidationError(slugCheck.message);
  const trimmedSlug = slugCheck?.ok ? slugCheck.slug : '';
  if (userProvidedSlug) {
    validateSlug(trimmedSlug, registrantSurnameKey);
  } else if (!/[a-z]/.test(slugifyForTag(trimmedDisplayName))) {
    // A display name written wholly in a non-Latin script reduces to nothing a
    // profile URL could carry, so there is no address to derive from it and the
    // member supplies their own. Random characters would be unreadable and
    // permanent, and a machine romanisation would freeze a spelling of their
    // name that they may not use themselves into a permanent public address.
    // Names are single-script and a display name ends with the recorded family
    // name, so a display name with no Latin letter is exactly the member whose
    // family name has no Latin form. Every other registrant may still leave
    // this blank and take the generated default.
    throw new ValidationError(
      'Please choose your profile URL. It can only use lowercase letters a to z, digits and underscores, so we cannot make one from your name for you.',
    );
  }

  if (!trimmedEmail) {
    throw new ValidationError('Email address is required.');
  }
  assertCompleteEmail(trimmedEmail, 'email');
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new ValidationError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters.`);
  }
  if (password !== confirmPassword) {
    throw new ValidationError('Passwords do not match.');
  }
  // Every member agrees to uphold the IFPA Bylaws and to the Terms of Use when
  // they join, with one box, and the agreement is recorded with its date.
  // Refused here, among the checks on what was typed, so the refusal says nothing about the address.
  if (!bylawsAgreed) {
    const message = 'Your account was not created, because every member agrees to uphold the IFPA Bylaws and to the Terms of Use. '
      + 'Tick the box to agree, then press Create Account again.';
    throw new ValidationError(message, { fieldErrors: { bylaws_agreed: message } });
  }

  // A typed URL someone already holds is refused here, before the barred and
  // existing-account checks below. Whether a URL is taken never depends on the
  // address, so refusing it first answers a new, a registered and a barred
  // address alike; refusing it only at the insert would answer just the new one.
  // The one exception is a repeat the submitted password proves is the
  // account's own.
  if (userProvidedSlug && registration.checkSlugExists.get(trimmedSlug) !== undefined) {
    if (await isOwnRepeatOnTakenUrl(normalizedEmail, password)) return { status: 'registered', created: false };
    throw new ValidationError('This profile URL is already taken.');
  }

  // The URL is permanent, so a typed URL that folding changed is shown to the
  // member before anything is created. Capitals alone are lowered silently, as
  // they always were. This depends only on what was typed, never on whether the
  // email is registered, so it reveals nothing about existing accounts. Every
  // refusal comes before the notice, so a member is never asked to confirm a
  // URL the next submit would refuse.
  if (userProvidedSlug && trimmedSlug !== typedSlug.toLowerCase()) {
    return {
      status: 'slug_folded',
      slug: trimmedSlug,
      notice: `Your profile URL will be ${trimmedSlug}. A profile URL uses only the letters a to z, digits and underscores, so accented letters became plain ones and other characters became underscores. It is permanent, so check it, enter your password again, then press Create Account again.`,
    };
  }

  // Hash before the existence check so the new-account and already-registered
  // paths pay the same argon2 cost. Anti-enumeration: registration returns the
  // identical "check your email" response whether or not the email is already
  // registered; an existing address instead receives an out-of-band notice
  // (with sign-in / reset links), so the submitter learns nothing.
  const id = `member_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const hash = await hashPassword(password);
  const now = new Date().toISOString();

  // An address an expulsion barred creates nothing and gets the same response
  // as every other address, so the form tells nobody who was expelled. Checked
  // before the duplicate lookup, because the expelled account itself is still
  // inside its deletion grace period and would otherwise draw the ordinary
  // account-exists notice.
  const barredHash = barredEmailHash(normalizedEmail);
  if (memberDiscipline.findBarredHash.get(barredHash)) {
    enqueueBarredRegistrationNotice(trimmedEmail, barredHash);
    return { status: 'registered', created: false };
  }

  const existingAccount = registration.findForDuplicateNotice.get(normalizedEmail) as
    | { id: string; login_email: string; email_verified_at: string | null }
    | undefined;
  if (existingAccount) {
    if (!isRegistrationRepeat(existingAccount)) enqueueAccountExistsNotice(existingAccount);
    return { status: 'registered', created: false };
  }

  // Insert with race-defensive catch:
  //   - UNIQUE on login_email_normalized: a registration raced the pre-check;
  //     enqueue the account-exists notice and return the identical response so
  //     the outcome is observationally the same as the pre-check duplicate path.
  //   - UNIQUE on slug: another insert claimed the slug we picked; regenerate
  //     and retry up to MAX_SLUG_RETRIES times. Bounded retry; the slug
  //     suffix space is large so collisions resolve quickly.
  const MAX_SLUG_RETRIES = 3;
  let slug = userProvidedSlug ? trimmedSlug : generateUniqueSlug(trimmedDisplayName);
  let inserted = false;
  for (let attempt = 0; attempt <= MAX_SLUG_RETRIES; attempt += 1) {
    try {
      registration.insertMember.run(
        id,
        slug,
        trimmedEmail,
        normalizedEmail,
        null,  // email_verified_at — NULL until verify link consumed
        hash,
        CURRENT_PASSWORD_HASH_VERSION,
        now,   // password_changed_at
        trimmedFamilyName || null,          // family_name
        trimmedGivenNames || null,          // given_names
        trimmedRealName,                    // real_name
        trimmedDisplayName,                 // display_name
        trimmedDisplayName.toLowerCase(),   // display_name_normalized
        'undisclosed',                      // gender: defaults to undisclosed; the member sets it later in the onboarding wizard's personal-details step
        now,   // bylaws_agreed_at: the box was ticked on this submit
        now,   // created_at
        now,   // updated_at
      );
      inserted = true;
      break;
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
      const msg = String((err as Error).message ?? '');
      if (msg.includes('login_email_normalized')) {
        // A concurrent registration or an existing account claimed this email
        // between the pre-check and the insert. Same enumeration-safe outcome:
        // notify the real address out of band, return the identical response.
        const raced = registration.findForDuplicateNotice.get(normalizedEmail) as
          | { id: string; login_email: string; email_verified_at: string | null }
          | undefined;
        if (raced && !isRegistrationRepeat(raced)) enqueueAccountExistsNotice(raced);
        return { status: 'registered', created: false };
      }
      if (msg.includes('slug')) {
        if (userProvidedSlug) {
          throw new ValidationError('This profile URL is already taken.');
        }
        if (attempt < MAX_SLUG_RETRIES) {
          slug = generateUniqueSlug(trimmedDisplayName);
          continue;
        }
      }
      // Unknown unique constraint (e.g. PK id collision — astronomically
      // rare with 24-char random hex) or slug retries exhausted. Let it
      // propagate to the controller's generic error handler.
      throw err;
    }
  }
  if (!inserted) {
    // Defense-in-depth: should be unreachable, but if the loop somehow
    // exits without inserting, fail loud rather than continue post-insert.
    throw new Error('registerMember: insert did not commit after retry loop');
  }

  applyDevStagingBootstrapAdmin({ memberId: id, normalizedEmail, now }); // dev/staging register-allowlist bootstrap; no-op in production

  // A registrant is not a member, so registering writes no audit row; the
  // account row records when it was created.
  await issueAndEnqueueVerifyEmail(id, trimmedEmail);

  return { status: 'registered', created: true };
}

export interface VerifyEmailResult {
  memberId: string;
  slug: string;
  passwordVersion: number;
  isAdmin: number;
  /** The link cleared a bounce on the address, whether or not it also verified it. */
  addressRecovered: boolean;
}

/** The verification link's lifetime: the one setting both the link's expiry
 *  and every sentence that states it read. */
function verifyLinkHours(): number {
  return readIntConfig('email_verify_expiry_hours', 24);
}

/**
 * The page a registrant lands on after registering or asking for a resend.
 * The caller supplies what only the request knows (which arrival this is, the
 * captcha settings, any simulated-mail card); the link lifetime comes from the
 * setting, so the page states the same lifetime the link has.
 */
async function getCheckEmailPage(
  content: Omit<CheckEmailContent, 'verifyLinkLifetime'>,
): Promise<PageViewModel<CheckEmailContent>> {
  return {
    seo: { title: 'Check Your Email', noindex: true },
    page: { sectionKey: '', pageKey: 'check_email', title: 'Check Your Email' },
    content: { ...content, verifyLinkLifetime: hourPhrase(verifyLinkHours()) },
  };
}

/**
 * The page a verification link lands on when it does not sign the member in
 * (a repeat, a dead link, or a sign-in that failed after verifying). The
 * caller supplies which outcome this is; the link lifetime comes from the
 * setting, so a dead link's page states the lifetime links really have.
 */
function getVerifyResultPage(
  content: Omit<VerifyResultContent, 'verifyLinkLifetime'>,
): PageViewModel<VerifyResultContent> {
  return {
    seo: { title: 'Verification', noindex: true },
    page: { sectionKey: '', pageKey: 'verify_result', title: 'Verification' },
    content: { ...content, verifyLinkLifetime: hourPhrase(verifyLinkHours()) },
  };
}

/**
 * Issue a verify token and queue its link, in the message that fits why the
 * person is getting it: verifying a new account, or confirming that a bounced
 * address works again. Throws on a token-store or enqueue failure and records
 * nothing: who the failure is about decides how it is recorded, so each caller
 * records it. `progress.tokenRowId` is set once the token exists, for the
 * caller's record.
 */
function queueVerifyLink(
  memberId: string,
  recipientEmail: string,
  purpose: 'new_account' | 'address_recovery',
  progress: { tokenRowId?: string } = {},
): void {
  const ttlHours = verifyLinkHours();
  const issued = accountTokenService.issueToken({
    memberId,
    tokenType: 'email_verify',
    ttlHours,
  });
  progress.tokenRowId = issued.tokenRowId;
  const baseUrl = config.publicBaseUrl.replace(/\/+$/, '');
  const verifyUrl = `${baseUrl}/verify?t=${issued.rawToken}`;
  // tokenRowId is the natural single-use key: re-issuing on a worker
  // restart between SES-send and outbox-mark-sent collapses to the same
  // outbox row instead of double-delivering.
  const idempotencyKey = `verify:${issued.tokenRowId}`;
  if (purpose === 'address_recovery') {
    emailService.send({
      template: 'address_recovery',
      params: { verifyUrl, ttlHours },
      recipientEmail,
      recipientMemberId: memberId,
      idempotencyKey,
      strict: true,
    });
    return;
  }
  emailService.send({
    template: 'account_verify',
    params: { verifyUrl, ttlHours },
    recipientEmail,
    recipientMemberId: memberId,
    idempotencyKey,
    strict: true,
  });
}

async function issueAndEnqueueVerifyEmail(memberId: string, recipientEmail: string): Promise<void> {
  // Token issuance is inside the try so a token-store failure (e.g. SQLITE_BUSY)
  // is audited and re-thrown on the same path as an enqueue failure. resendVerifyEmail
  // swallows the re-throw for anti-enumeration, so an un-audited token-store error here
  // would otherwise vanish silently.
  const progress: { tokenRowId?: string } = {};
  try {
    queueVerifyLink(memberId, recipientEmail, 'new_account', progress);
  } catch (err) {
    // Member row (or, for resend, the existing unverified member) committed
    // but no verify email was queued. Operator review should treat this as
    // a possible outbox / SES degradation signal; the affected member can
    // self-recover via /verify/resend. The account is a registrant, not a
    // member, so the operator is told and the audit log gets no row. Address
    // recovery, whose account is a member, queues its link through
    // queueVerifyLink and records its own failure.
    logOperationalError({
      actionType: 'auth.register_notification_failed',
      entityType: 'member',
      entityId: memberId,
      reasonText: 'Member row committed but verify-email token issuance or enqueue failed.',
      cause: err,
      metadata: { tokenRowId: progress.tokenRowId ?? null },
    });
    throw err;
  }
}

/**
 * The writes that follow from proving an account's address receives mail, run
 * inside the transaction that spends the proof: a verification link, or a
 * password-reset link, both emailed to that address and nowhere else.
 *
 * For a registrant, proving the address starts onboarding; a registrant is not
 * a member, so the audit log takes no row and the account row records when the
 * address was verified. An account already verified, holding its checklist,
 * changes nothing here: the verified mark and the checklist insert are each
 * conditional on the state they create being absent. Returns whether this proof
 * is what verified the account.
 */
function markAddressProvenInTx(memberId: string, now: string): boolean {
  const newlyVerified = auth.markEmailVerified.run(now, now, memberId).changes > 0;
  const by = 'onboarding_service';
  const taskId = () => `mot_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  memberOnboarding.insertTaskListIfMissing.run(
    taskId(), now, by, now, by, memberId,
    taskId(), now, by, now, by, memberId,
    taskId(), now, by, now, by, memberId,
  );
  return newlyVerified;
}

/**
 * Consume an email_verify token, mark the member verified, and return the
 * session inputs the controller needs to issue a JWT. Matching against the old
 * records happens in the wizard's claim step and nowhere else. Returns null if
 * the token is invalid, expired, or already used, and also when it proved nothing
 * new: only a link that verifies the account or clears a bounce on its address
 * signs anyone in, so a second outstanding link is spent and then answers as a
 * spent one does.
 *
 * The onboarding checklist rows are created here, pending, in the same
 * transaction, because opening a wizard page must write nothing and this is the
 * act that starts onboarding. They land even when issuing the session fails
 * afterwards, and a second outstanding link adds none.
 */
async function verifyEmailByToken(rawToken: string): Promise<VerifyEmailResult | null> {
  // Consume and mark-verified commit together: a crash between the two would
  // otherwise burn the single-use token while the member stays unverified,
  // leaving them a dead link recoverable only via resend.
  const consumed = transaction(() => {
    const c = accountTokenService.consumeIfUnusedInTx(rawToken, 'email_verify');
    if (!c) return null;
    const now = new Date().toISOString();
    const newlyVerified = markAddressProvenInTx(c.memberId, now);
    // Opening a link sent to the address proves it receives mail, so a bounce
    // on it clears here, in the same transaction that spends the proof.
    const recovered = recoverBouncedAddressInTx(c.memberId, now);
    return { ...c, didItsWork: newlyVerified || recovered, recovered };
  });
  if (!consumed?.didItsWork) return null;

  const row = auth.findMemberForSessionAfterVerify.get(consumed.memberId) as
    | { id: string; slug: string | null; password_version: number; is_admin: number }
    | undefined;
  if (!row) return null;

  return {
    memberId: row.id,
    slug: row.slug ?? row.id,
    passwordVersion: row.password_version,
    isAdmin: row.is_admin,
    addressRecovered: consumed.recovered,
  };
}

/**
 * Whether a verify link that no longer verifies already did its job: it was
 * spent, and the account it belonged to is verified. A repeat press of the
 * button, or a link reopened later, then reports the first outcome instead of
 * the invalid page. Starts no session and writes nothing; the caller shows a
 * sign-in prompt, so holding a spent link grants nothing.
 */
function wasVerifiedByToken(rawToken: string): boolean {
  const spent = accountTokenService.findSpentToken(rawToken, 'email_verify');
  if (!spent) return false;
  return auth.findMemberForSession.get(spent.memberId) !== undefined;
}

/**
 * Whether a submit on a reset link that no longer resets is a repeat of the
 * submit that spent it: the link is spent and the submitted new password is the
 * one now set. A repeat then reports the first outcome with a sign-in prompt,
 * starting no session and writing nothing. A different password is not a repeat
 * and meets the invalid-link answer, so the page never claims a password it did
 * not set.
 *
 * Comparing a submitted secret with the stored hash would make a spent link a
 * free way to guess the current password, so the attempt is counted before the
 * comparison runs and given back only when it proves a repeat, the same
 * discipline as a re-posted password change. A closed bucket is not a repeat.
 */
async function recognisesResetRepeat(
  rawToken: string,
  newPassword: string,
): Promise<'repeat' | 'not_repeat' | 'link_unspent'> {
  const spent = accountTokenService.findSpentToken(rawToken, 'password_reset');
  if (!spent) return 'link_unspent';
  if (!newPassword) return 'not_repeat';
  const bucketKey = `pwreset-repeat:${spent.memberId}`;
  const rl = rateLimitHit(
    bucketKey,
    readIntConfig('password_change_rate_limit_max_attempts', 10),
    readIntConfig('password_change_rate_limit_window_minutes', 15),
  );
  if (!rl.allowed) return 'not_repeat';
  const row = auth.findMemberForPasswordChange.get(spent.memberId) as
    | { password_hash: string }
    | undefined;
  if (!row?.password_hash || !(await argon2.verify(row.password_hash, newPassword))) return 'not_repeat';
  rateLimitRefund(bucketKey);
  return 'repeat';
}

/**
 * The surname rule for a self-serve claim, read through the matching module so
 * every claim gate and the conflict prompt apply the one rule the claim step
 * shows its cards by.
 */
function surnamePassesForMember(memberId: string, targetName: string | null): boolean {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  return evidence ? legacyMatchingService.surnamePasses(evidence, targetName).passes : false;
}


export interface RegistrationConflictRecord {
  displayName: string;
  sourceLabel: string;
}

/**
 * A detected conflict with the record identifier behind it. The identifier
 * never reaches the page: the view model carries the display half only, so
 * the prompt keeps disclosing nothing beyond the public handle it already
 * shows. The full shape is what a filed dispute records, so the later admin
 * revert can be bound to the records the member actually disputed.
 */
interface RegistrationConflictMatch extends RegistrationConflictRecord {
  legacyMemberId:     string | null;
  historicalPersonId: string | null;
}

/** How many conflicting records the registration card shows before it stops;
 *  a common surname must not flood it. */
const CONFLICT_CARD_LIMIT = 5;

/**
 * The already-claimed records the member's own evidence reaches, by the claim
 * step's matching: what the "is one of these you?" prompt shows, so a namesake
 * by surname alone is never told who is a member. A competition record is named
 * as its public page names it. An old account is named by its public handle,
 * and only where that handle already carries the member's surname or their
 * email or date of birth proves the account: matched on the legal name alone,
 * the handle would be tied to it, which is itself a disclosure.
 */
function heldRecordsReachedBy(evidence: MemberEvidence): Array<RegistrationConflictMatch & { heldBy: string | null }> {
  const out: Array<RegistrationConflictMatch & { heldBy: string | null }> = [];
  for (const c of legacyMatchingService.heldCandidates(legacyMatchingService.match(evidence))) {
    const record = c.recordId && legacyClaim.findMemberClaimingHp.get(c.recordId)
      ? legacyClaim.findHistoricalPersonById.get(c.recordId) as HistoricalPersonClaimRow | undefined
      : undefined;
    if (record) {
      out.push({
        displayName:        record.person_name,
        sourceLabel:        'Claimed competition record',
        legacyMemberId:     null,
        historicalPersonId: record.person_id,
        heldBy:             c.heldBy,
      });
      continue;
    }
    const handle = c.accountId
      ? (legacyMembers.findByLegacyMemberId.get(c.accountId) as LegacyMemberRow | undefined)?.display_name
      : null;
    if (handle && (c.corroborated || legacyMatchingService.surnamePasses(evidence, handle).passes)) {
      out.push({
        displayName:        handle,
        sourceLabel:        'Claimed old footbag.org account',
        legacyMemberId:     c.accountId,
        historicalPersonId: null,
        heldBy:             c.heldBy,
      });
    }
  }
  return out;
}

/** What the claim step's conflict prompt shows. A record whose holder has died
 *  is left out: nobody is told a dead member's record might be theirs. */
function conflictPromptRecords(memberId: string): RegistrationConflictRecord[] {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  if (!evidence) return [];
  return heldRecordsReachedBy(evidence)
    .filter((m) => {
      const holder = m.heldBy
        ? legacyClaim.findHolderForAdmin.get(m.heldBy) as { is_deceased: number } | undefined
        : undefined;
      return !holder?.is_deceased;
    })
    .slice(0, CONFLICT_CARD_LIMIT)
    .map((m) => ({ displayName: m.displayName, sourceLabel: m.sourceLabel }));
}

/**
 * The whole conflict set a filed dispute records, uncapped, because that set is
 * what later bounds an administrator's revert: every claimed old account or
 * competition record carrying the member's surname (current or declared
 * former), and every held one their own evidence reaches.
 */
function detectRegistrationConflicts(memberId: string): RegistrationConflictMatch[] {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  if (!evidence) return [];
  const out: RegistrationConflictMatch[] = heldRecordsReachedBy(evidence)
    .map(({ heldBy: _heldBy, ...m }) => m);
  const seen = new Set(out.map((m) => m.legacyMemberId ?? m.historicalPersonId));
  const surnamePasses = (name: string) => legacyMatchingService.surnamePasses(evidence, name).passes;
  const claimedLegacy = declaredAnchors.listClaimedLegacyForConflictScan.all() as Array<{
    legacy_member_id: string; display_name: string | null;
  }>;
  for (const row of claimedLegacy) {
    // Match and display only the chosen public handle: matching on the legal
    // real_name would let a surname-matched registrant link a member's public
    // handle to their legal surname, which is itself a disclosure.
    const name = row.display_name;
    if (!name || seen.has(row.legacy_member_id)) continue;
    if (surnamePasses(name)) {
      out.push({
        displayName:        name,
        sourceLabel:        'Claimed old footbag.org account',
        legacyMemberId:     row.legacy_member_id,
        historicalPersonId: null,
      });
    }
  }
  const claimedHp = declaredAnchors.listClaimedHpForConflictScan.all() as Array<{
    person_id: string; person_name: string;
  }>;
  for (const row of claimedHp) {
    if (!seen.has(row.person_id) && surnamePasses(row.person_name)) {
      out.push({
        displayName:        row.person_name,
        sourceLabel:        'Claimed competition record',
        legacyMemberId:     null,
        historicalPersonId: row.person_id,
      });
    }
  }
  return out;
}

/** The earliest year a record shows its player competing: its stored first
 *  year, or an earlier event it lists. */
function earliestCompetitionYear(record: { person_id: string; first_year: number | null }): number | null {
  const events = legacyClaim.listEventsAttendedByPerson.all(record.person_id) as { year: number | null }[];
  const years = [record.first_year, ...events.map((e) => e.year)].filter((y): y is number => y !== null);
  return years.length > 0 ? Math.min(...years) : null;
}

function candidateClubsAndEvents(personId: string | null): {
  clubAffiliations: string[];
  eventsAttended: Array<{ title: string; year: number }>;
} {
  if (!personId) return { clubAffiliations: [], eventsAttended: [] };
  const clubs = legacyClaim.listClubAffiliationsForPerson.all(personId) as { display_name: string }[];
  const events = legacyClaim.listEventsAttendedByPerson.all(personId) as { title: string; year: number }[];
  return {
    clubAffiliations: clubs.map((r) => r.display_name),
    eventsAttended: events.map((r) => ({ title: r.title, year: r.year })),
  };
}

// How each card says how strongly the member's evidence agrees and what found
// it. Never an anchor value: a card says an email address found it, not which.
const MATCH_STRENGTH_LABELS: Record<Confidence, string> = {
  high:   'Strong match',
  medium: 'Possible match',
  low:    'Possible match',
};

function foundThroughLabel(candidate: Candidate): string {
  const keys = new Set(candidate.hits.map((h) => h.key));
  const parts: string[] = [];
  if (keys.has('email')) parts.push('an email address');
  if (keys.has('name')) parts.push('your name');
  if (keys.has('surname_dob')) parts.push('your surname and date of birth');
  return parts.length === 0 ? '' : `found through ${parts.join(' and ')}`;
}

/**
 * One claim-step card from one matching candidate. What the card offers comes
 * from the candidate's status alone, so the card can never offer a control the
 * claim's own re-check would refuse.
 */
function cardFor(candidate: Candidate): LinkHistoryCandidate {
  const account = candidate.accountId
    ? (legacyMembers.findByLegacyMemberId.get(candidate.accountId) as LegacyMemberRow | undefined) ?? null
    : null;
  const record = candidate.recordId
    ? (legacyClaim.findHistoricalPersonById.get(candidate.recordId) as HistoricalPersonClaimRow | undefined) ?? null
    : null;
  const cardKind: LinkHistoryCandidate['cardKind'] =
    candidate.status === 'needs_admin' ? 'needs_admin'
      : candidate.status === 'needs_former_surname' ? 'claim_with_surname'
        : candidate.accountId ? 'claim' : 'claim_record_page';
  const found = foundThroughLabel(candidate);
  return {
    cardKind,
    accountId: candidate.accountId,
    recordId: candidate.recordId,
    displayName: record?.person_name ?? account?.real_name ?? account?.display_name ?? 'Unknown',
    provenanceLabel: found
      ? `${MATCH_STRENGTH_LABELS[candidate.confidence]}, ${found}.`
      : `${MATCH_STRENGTH_LABELS[candidate.confidence]}.`,
    differingSurname: candidate.surname.differingSurname,
    claimRecordHref: cardKind === 'claim_record_page' ? `/history/${candidate.recordId}/claim` : null,
    country: personLocation(null, null, record?.country ?? account?.country)?.text ?? null,
    isHof: Boolean(record?.hof_member) || Boolean(account?.is_hof),
    isBap: Boolean(record?.bap_member) || Boolean(account?.is_bap),
    firstYear: (record ? earliestCompetitionYear(record) : null) ?? account?.first_competition_year ?? null,
    ...candidateClubsAndEvents(candidate.recordId),
  };
}

function formatDateForDisplay(iso: string): string {
  // Best-effort short month + day + year. Falls back to raw on parse failure.
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/**
 * The date of birth the archive holds for one candidate.
 *
 * A historical record carries no date of its own. The only date the archive
 * holds for one is on the legacy account it is back-linked to, so a record with
 * no such link has none, and roughly a third of the accounts that do exist carry
 * no date either. Absence is ordinary here and never counts against anyone.
 */
function candidateBirthDate(personId: string): string | null {
  const hp = legacyClaim.findHistoricalPersonById.get(personId) as
    | HistoricalPersonClaimRow | undefined;
  if (!hp?.legacy_member_id) return null;
  const lm = legacyMembers.findByLegacyMemberId.get(hp.legacy_member_id) as
    | LegacyMemberRow | undefined;
  return lm?.birth_date ?? null;
}

/**
 * Re-send an email_verify token to an unverified member. Rate-limited per
 * normalized email; silently no-ops when the bucket is exceeded or no
 * unverified member matches (identical response for anti-enumeration). The link
 * goes to the address on file, never to the spelling the visitor typed.
 */
async function resendVerifyEmail(email: string): Promise<void> {
  const normalized = normalizeEmail(email);
  const maxAttempts = readIntConfig('verify_resend_rate_limit_max_attempts', 3);
  const windowMinutes = readIntConfig('verify_resend_rate_limit_window_minutes', 60);
  const rl = rateLimitHit(`verify-resend:${normalized}`, maxAttempts, windowMinutes);
  if (!rl.allowed) return;
  const row = auth.findUnverifiedMemberByEmail.get(normalized) as
    | { id: string; login_email: string }
    | undefined;
  // No match, or the same request submitted twice within seconds (its verify
  // email is already on its way): either way nothing is issued, and the same
  // token-generation work runs so the response time does not leak which.
  if (!row || accountTokenService.hasFreshQueuedToken(row.id, 'email_verify', 'verify:', REPEAT_REQUEST_SECONDS)) {
    burnTokenIssuanceTiming();
    return;
  }
  try {
    await issueAndEnqueueVerifyEmail(row.id, row.login_email);
  } catch {
    // Anti-enumeration: registered-but-unverified and unknown emails must return
    // identical UX. issueAndEnqueueVerifyEmail already recorded
    // auth.register_notification_failed (operator alarm preserved); swallow here
    // so the route returns 200 in both branches, matching requestPasswordReset.
  }
}

export type AddressRecoveryOutcome =
  /** The provider's block is lifted and a verification link is on its way. */
  | { status: 'sent' }
  /** The address is already receiving mail, so nothing was lifted or sent. */
  | { status: 'noop'; reason: 'deliverable' };

/**
 * A signed-in member whose address bounced asks to resume mail to it. The
 * provider's block on the address is lifted, because it would otherwise drop
 * the link too, and a verification link goes to the same address on the strict
 * path. Opening it is the proof that clears the bounce, in verifyEmailByToken.
 * Shares the verify-resend bucket, since each request mails a verify link to
 * the address.
 */
async function requestAddressRecovery(memberId: string): Promise<AddressRecoveryOutcome> {
  const row = account.emailRecoveryStateById.get(memberId) as
    | { id: string; login_email: string | null; login_email_normalized: string | null; email_status: string }
    | undefined;
  if (!row || !row.login_email || !row.login_email_normalized) {
    throw new NotFoundError('Member not found.');
  }
  if (row.email_status === 'ok') return { status: 'noop', reason: 'deliverable' };
  if (row.email_status === 'suppressed') {
    throw new ValidationError(
      'Mail to your address was stopped by an administrator. Contact us if you would like it restored.',
    );
  }
  if (row.email_status === 'complained') {
    throw new ValidationError('Turn on any list below to start receiving it again.');
  }

  const maxAttempts = readIntConfig('verify_resend_rate_limit_max_attempts', 3);
  const windowMinutes = readIntConfig('verify_resend_rate_limit_window_minutes', 60);
  const rl = rateLimitHit(`verify-resend:${row.login_email_normalized}`, maxAttempts, windowMinutes);
  if (!rl.allowed) {
    throw new RateLimitedError(
      'Too many requests to confirm your address. Please try again later.',
      rl.retryAfterSeconds,
    );
  }

  await liftOwnAddressSuppression(memberId, row.login_email);
  // Asked again after the wait on the provider: the account may have closed,
  // the address may have moved or recovered, and an overlapping press may have
  // sent the link. A link must never go to a mailbox the account has left.
  const current = account.emailRecoveryStateById.get(memberId) as typeof row | undefined;
  if (!current) throw new NotFoundError('Member not found.');
  if (current.email_status !== 'bounced' || current.login_email !== row.login_email) {
    return { status: 'noop', reason: 'deliverable' };
  }
  if (accountTokenService.hasFreshQueuedToken(memberId, 'email_verify', 'verify:', REPEAT_REQUEST_SECONDS)) {
    return { status: 'sent' };
  }
  // This person is a member, so a link that fails to issue or queue after the
  // unblock goes on their record and reaches them as a temporary outage, the
  // same answer the unblock itself gives when it fails.
  try {
    queueVerifyLink(memberId, row.login_email, 'address_recovery');
  } catch (err) {
    recordOperationalError({
      actionType: 'email.recovery_link_failed',
      entityType: 'member',
      entityId: memberId,
      actorType: 'member',
      actorMemberId: memberId,
      reasonText: 'The address came off the provider\'s suppression list, but the verification link could not be issued or queued.',
      cause: err,
    });
    throw new ServiceUnavailableError(
      'We could not resume mail to your address just now. Please try again in a few minutes.',
    );
  }
  appendAuditEntry({
    actionType: 'email.recovery_requested',
    actorType: 'member',
    actorMemberId: memberId,
    entityType: 'member',
    entityId: memberId,
    reasonText: 'Member asked to resume mail to a bounced address',
  });
  return { status: 'sent' };
}

// ── Legacy account claim flow (three-table design) ──────────────────────────
//
// Operates against the legacy_members table. Claim marks the row (sets
// claimed_by_member_id + claimed_at); the row is never deleted. If the claimed
// legacy account has a matching historical_persons.legacy_member_id,
// members.historical_person_id is also set in the same transaction.

// Shown wherever a claim is refused because the name did not reconcile. It
// names the two remedies rather than the failure, because both are self-serve,
// both live in the claim step, and both re-run the match the moment they are
// saved. It names no administrator: this refusal reaches registrants who are
// not yet members, and the contact form is a member-only surface.
const SURNAME_MISMATCH_MESSAGE =
  'Your name does not match this record. If you used a different surname before, '
  + 'or a different email address on the old footbag.org, add either one in the claim step '
  + 'and we will look again.';

/**
 * The member's date of birth against the date reachable for a historical
 * record. A historical person carries no date of its own; the only date the
 * archive holds for one is on the legacy account it is back-linked to, so a
 * record with no such link has nothing to compare and says so rather than
 * reporting a mismatch.
 */
function compareDobToHistoricalPerson(
  memberBirthDate: string | null,
  hp: HistoricalPersonClaimRow,
): DobOutcome {
  const lm = hp.legacy_member_id
    ? legacyMembers.findByLegacyMemberId.get(hp.legacy_member_id) as LegacyMemberRow | undefined
    : undefined;
  return legacyMatchingService.dobComparison(memberBirthDate, lm ?? null);
}

/**
 * Evidence-strength tag carried on every confirmed-claim audit row, set by the
 * anchor that proved the match. Name-only evidence (the surname rule alone, as
 * on a direct record claim) and a declared old email tag the
 * declared_anchor_only strength, the weakest evidence band an admin sees when
 * reviewing a disputed claim. A name-variant match found through the login
 * email carries that email's strength.
 */
export type EvidenceStrength =
  | 'declared_anchor_only'
  | 'currently_controls_modern_email_matching_legacy'
  | 'admin_vetted_evidence';

const EVIDENCE_STRENGTHS: ReadonlySet<string> = new Set<EvidenceStrength>([
  'declared_anchor_only',
  'currently_controls_modern_email_matching_legacy',
  'admin_vetted_evidence',
]);

/**
 * Narrow a stored strength back to the vocabulary, falling to the weakest for
 * anything unrecognised.
 *
 * The weakest is the safe direction: the strength is read when a disputed claim is
 * judged, and understating evidence asks an administrator to look harder, while
 * overstating it would tell them a claim was better proven than it was.
 */
export function readEvidenceStrength(raw: string | null | undefined): EvidenceStrength {
  return raw && EVIDENCE_STRENGTHS.has(raw) ? raw as EvidenceStrength : 'declared_anchor_only';
}

/** How strong each evidence strength is, in words an administrator can act on. */
const EVIDENCE_STRENGTH_LABELS: Record<EvidenceStrength, string> = {
  declared_anchor_only:
    'Asserted only. The claim rests on what the member declared (a name, an old email address, or a surname with a date of birth); nothing they control was proven.',
  currently_controls_modern_email_matching_legacy:
    'Controls the verified sign-in address that matches the old account.',
  admin_vetted_evidence:
    'An administrator vetted the evidence and applied this link by hand.',
};

/** What the date comparison actually established, stated plainly. */
const DOB_COMPARISON_LABELS: Record<DobOutcome, string> = {
  placeholder:       'The old account carries a placeholder date of birth, which settles nothing.',
  identical:         'Date of birth matches the record.',
  mismatch:          'Date of birth does not match the record.',
  legacy_dob_absent: 'The old account carries no date of birth, so there was nothing to compare.',
  member_dob_absent: 'The member had no date of birth on file at the time.',
  both_dob_absent:   'Neither side carries a date of birth.',
  no_legacy_account: 'The record has no linked old account, so the archive holds no date for it.',
};

const CLAIM_OUTCOME_LABELS: Record<string, string> = {
  'claim.legacy_account':            'Linked an old footbag.org account',
  'claim.historical_person':         'Linked a competition record',
  'claim.refused':                   'Refused: the member\'s evidence no longer made it claimable',
  'wizard.legacy_claim.never_had_account':  'Said they never had an old account',
  'wizard.legacy_claim.cannot_find_record': 'Said they had an old account but cannot find it',
  'legacy.anchor_declared':          'Added a former surname or an old email address',
  'claim.dispute_opened':            'Conflict dispute',
  'claim.revert_applied':            'A claim was reverted',
  'legacy.auto_link_revert':         'A claim was reverted',
};

export interface ClaimEvidenceAttempt {
  whenDisplay: string;
  outcomeLabel: string;
  /** The record the attempt was aimed at, as far as the ledger names it. Null
   *  where the outcome already names it. */
  targetLabel: string | null;
  /** The records on screen when the member claimed none of them, joined for
   *  display. Null on every other attempt, and where nothing was shown. */
  passedOverLabel: string | null;
  comparisonLabel: string;
  /** Null on a refused attempt, which records no strength because nothing linked. */
  evidenceLabel: string | null;
  /** True where the date actively contradicted the claim. */
  isContradicted: boolean;
  /** The date the archive holds for this attempt's record, where it holds one. */
  recordBirthDate: string | null;
  /**
   * Set where the attempt was not recorded as real business, so an
   * administrator adjudicating an identity is never shown a rehearsal attempt
   * as though it were something the member actually did. Null for a real one.
   */
  dataOriginLabel: string | null;
}

export interface ClaimEvidence {
  attempts: ClaimEvidenceAttempt[];
  /** The member's own date, which is what every comparison here was against. */
  memberBirthDate: string | null;
}

/** What the platform can already see for a member an administrator must link. */
export interface AdminLinkCandidates {
  /** Old accounts the member's evidence reaches, each with the record the
   *  pipeline linked to it where there is one. */
  legacyAccounts: Array<{
    legacyMemberId: string;
    displayName: string | null;
    country: string | null;
    birthDate: string | null;
    /** How this account was reached, so the administrator can weigh it. */
    anchorLabel: string;
    /** How strongly the member's evidence agrees with it, in words. */
    confidenceLabel: string;
    /** What the claim step does with it and why, in words. */
    statusLabel: string;
    /** The competition record tied to this account, which a link brings too. */
    tiedRecord: { personId: string; personName: string } | null;
  }>;
  /** Competition records with no old account behind them that the member's
   *  evidence reaches. */
  historicalPersons: Array<{
    personId: string;
    personName: string;
    anchorLabel: string;
    confidenceLabel: string;
    statusLabel: string;
  }>;
  /** An address that reached more than one old account, which is a fact about
   *  the member rather than a candidate: none of them may be assumed theirs. */
  ambiguousAnchors: string[];
}

const ADMIN_STATUS_LABELS: Record<string, string> = {
  claimable:              'Nothing on file stands against linking this.',
  needs_former_surname:   'Reached, but the surname differs from the member\'s.',
  needs_admin:            'Found by name only: nothing on the old account corroborates it.',
  already_mine:           'Already linked to this member.',
  deceased:               'The record is flagged deceased.',
  held_by_other:          'Held by another member.',
  no_account_name:        'The old account carries no real name.',
  incompatible_with_held: 'The member already holds a different account or record.',
  choice_already_held:    'The member already holds a different account or record.',
  // Reached only through a hidden status whose refusal reason has no label of
  // its own: the declared-address, differing-surname case.
  hidden:                 'Hidden from the member: only an old address they declared reaches it, and the surname differs.',
};

// The administrator's scale tells the weakest match apart, which a member's own
// card does not.
const ADMIN_CONFIDENCE_LABELS: Record<Confidence, string> = {
  high:   'Strong match',
  medium: 'Possible match',
  low:    'Weakest possible match',
};

function adminStatusLabel(c: Candidate): string {
  // The refusal reason is the more specific label; a reason with none of its
  // own falls back to the status, so the administrator never reads a code.
  const label = (c.refusal ? ADMIN_STATUS_LABELS[c.refusal] : undefined)
    ?? ADMIN_STATUS_LABELS[c.status] ?? c.status;
  if (c.refusal !== 'held_by_other' || !c.heldBy) return label;
  // A held record is shown as a conflict naming its holder, never as something
  // to approve: the administrator must see who already has it. A holder still
  // onboarding is not yet a member and is never named on an admin page, so the
  // conflict stands with their id alone.
  const holder = legacyClaim.findHolderForAdmin.get(c.heldBy) as
    | { id: string; slug: string; display_name: string; is_nameable: 0 | 1 } | undefined;
  if (!holder) return label;
  return holder.is_nameable
    ? `Held by another member: ${holder.display_name} (/members/${holder.slug}).`
    : `Held by another member: ${holder.id}.`;
}

function adminFoundThrough(c: Candidate): string {
  const parts = new Set<string>();
  for (const h of c.hits) {
    if (h.key === 'email') parts.add(h.address.kind === 'login' ? 'their sign-in address' : 'an old address they declared');
    else if (h.key === 'name') parts.add(h.match === 'exact' ? 'their name' : 'a variant of their name');
    else parts.add('their surname and date of birth');
  }
  return [...parts].join(' and ');
}

/**
 * The candidates behind a member, for the administrator answering their
 * link-help request: everything the matching reaches, hidden candidates
 * included with the reason the claim step hides them, and every address that
 * reached more than one account.
 *
 * Reads only. It reports what a held record is rather than hiding it, because
 * an administrator adjudicating a doubtful link needs to see that the record
 * they were about to attach is already somebody else's.
 */
function getLinkCandidatesForAdmin(memberId: string): AdminLinkCandidates {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  if (!evidence) return { legacyAccounts: [], historicalPersons: [], ambiguousAnchors: [] };
  const result = legacyMatchingService.match(evidence);

  const legacyAccounts: AdminLinkCandidates['legacyAccounts'] = [];
  const historicalPersons: AdminLinkCandidates['historicalPersons'] = [];
  for (const c of result.candidates) {
    if (c.accountId) {
      const row = legacyMembers.findByLegacyMemberId.get(c.accountId) as LegacyMemberRow | undefined;
      const tied = c.recordId
        ? legacyClaim.findHistoricalPersonById.get(c.recordId) as HistoricalPersonClaimRow | undefined
        : undefined;
      legacyAccounts.push({
        legacyMemberId:  c.accountId,
        displayName:     row?.real_name ?? row?.display_name ?? null,
        country:         row?.country ?? null,
        birthDate:       row?.birth_date ?? null,
        anchorLabel:     adminFoundThrough(c),
        confidenceLabel: ADMIN_CONFIDENCE_LABELS[c.confidence],
        statusLabel:     adminStatusLabel(c),
        tiedRecord:      tied ? { personId: tied.person_id, personName: tied.person_name } : null,
      });
    } else if (c.recordId) {
      const hp = legacyClaim.findHistoricalPersonById.get(c.recordId) as HistoricalPersonClaimRow | undefined;
      historicalPersons.push({
        personId:        c.recordId,
        personName:      hp?.person_name ?? c.recordId,
        anchorLabel:     adminFoundThrough(c),
        confidenceLabel: ADMIN_CONFIDENCE_LABELS[c.confidence],
        statusLabel:     adminStatusLabel(c),
      });
    }
  }
  return {
    legacyAccounts,
    historicalPersons,
    ambiguousAnchors: result.ambiguousAddresses.map((a) =>
      a.address.kind === 'login' ? 'their sign-in address' : 'an old address they declared'),
  };
}

/**
 * The evidence standing behind a member's claim attempts, for an administrator
 * adjudicating a doubtful or disputed link.
 *
 * Read from the audit ledger because that is the only place it survives: a claim
 * may since have been reverted, and a refused attempt writes no other row. The
 * block states what each attempt established rather than printing raw codes,
 * because the administrator is being asked to weigh it, not to decode it.
 *
 * The dates themselves are shown alongside the verdict. An administrator
 * adjudicating an identity may see a member's date of birth, and a verdict the
 * platform computed cannot answer the question a doubtful claim actually asks,
 * which is whether that computation can be trusted. Reading this surface is
 * ordinary administrative work and is not recorded; only what the platform does
 * to a member's record is.
 */
function getClaimEvidenceForMember(memberId: string): ClaimEvidence {
  const rows = auditEntries.listClaimEvidenceForMember.all(memberId) as Array<{
    occurred_at: string;
    action_type: string;
    metadata_json: string | null;
    data_origin: string;
  }>;
  const attempts = rows.map((r) => {
    let meta: Record<string, unknown> = {};
    try {
      meta = r.metadata_json ? JSON.parse(r.metadata_json) as Record<string, unknown> : {};
    } catch {
      // A row whose metadata will not parse still says an attempt happened, and
      // that is worth showing; the detail is simply unavailable for it.
    }
    // The ledger names records by id only; names are read live here, so an
    // erased record stops resolving rather than outliving its erasure.
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    const block = (meta.evidence && typeof meta.evidence === 'object' ? meta.evidence : meta) as Record<string, unknown>;
    const comparison = str(meta.dob_comparison) ?? str(block.dob_comparison);
    const evidence = str(meta.evidence_strength) ? readEvidenceStrength(str(meta.evidence_strength)) : null;
    const firstOf = (v: unknown) => (Array.isArray(v) ? str(v[0]) : null);
    const recordId = str(meta.person_id) ?? str(meta.record_id) ?? str(block.record_id)
      ?? firstOf(meta.disputed_historical_person_ids);
    const accountId = str(meta.legacy_member_id) ?? str(meta.account_id) ?? str(block.account_id)
      ?? firstOf(meta.disputed_legacy_member_ids);
    // A refusal says which rule refused it, in the words the candidate list
    // uses for the same rule, so a record another member held never reads as
    // evidence that went stale.
    const refusal = r.action_type === 'claim.refused' ? ADMIN_STATUS_LABELS[str(meta.refusal) ?? ''] : undefined;
    const nameOf = (record: string | null, oldAccount: string | null): string | null => {
      const recordName = record
        ? (legacyClaim.findHistoricalPersonById.get(record) as HistoricalPersonClaimRow | undefined)?.person_name ?? null
        : null;
      const accountName = oldAccount
        ? (legacyMembers.findByLegacyMemberId.get(oldAccount) as LegacyMemberRow | undefined)?.real_name ?? null
        : null;
      return recordName ?? accountName ?? record ?? oldAccount;
    };
    // Other rows also list what was on screen, but there it is context for the
    // record they name, not an answer about the rest.
    const claimedNothing = r.action_type === 'wizard.legacy_claim.never_had_account'
      || r.action_type === 'wizard.legacy_claim.cannot_find_record';
    const passedOver = claimedNothing && Array.isArray(meta.shown)
      ? (meta.shown as Array<Record<string, unknown> | null>)
        .map((s) => nameOf(str(s?.record_id), str(s?.account_id)))
        .filter((name): name is string => name !== null)
      : [];
    // A refusal's reason is a sentence of its own, so the record it was about
    // is named before it. After it, the name would read as the holder's.
    const target = nameOf(recordId, accountId);
    const refusedLabel = refusal ? `Refused: ${target ? `${target}. ` : ''}${refusal}` : null;
    return {
      whenDisplay: formatDateForDisplay(r.occurred_at),
      outcomeLabel: refusedLabel ?? CLAIM_OUTCOME_LABELS[r.action_type] ?? r.action_type,
      targetLabel: refusedLabel ? null : target,
      passedOverLabel: passedOver.length > 0 ? passedOver.join(', ') : null,
      comparisonLabel: comparison
        ? DOB_COMPARISON_LABELS[comparison as DobOutcome] ?? 'The date comparison was not recorded.'
        : 'The date comparison was not recorded.',
      evidenceLabel: evidence ? EVIDENCE_STRENGTH_LABELS[evidence] : null,
      isContradicted: comparison === 'mismatch',
      recordBirthDate: recordId ? candidateBirthDate(recordId) : null,
      dataOriginLabel: r.data_origin === 'live'
        ? null
        : r.data_origin === 'test' ? 'Test data' : 'Unknown origin',
    };
  });
  const member = account.findBirthDateById.get(memberId) as
    { birth_date: string | null } | undefined;
  return { attempts, memberBirthDate: member?.birth_date ?? null };
}


/**
 * Execute the three-table claim merge inside the caller's transaction.
 * Throws ValidationError on every gate failure; the caller's transaction
 * rolls back any preceding writes (e.g. a token consume) when this throws.
 *
 * Race posture: the pre-checks are synchronous reads, but a concurrent
 * claimant (another process sharing the database) can win between the read
 * and the writes. The partial UNIQUE indexes on members.legacy_member_id,
 * members.historical_person_id, and legacy_members.claimed_by_member_id are
 * the load-bearing defense; a loser's SQLITE_CONSTRAINT_UNIQUE maps to
 * ConflictError so the controller renders the same user-readable response
 * as the synchronous already-claimed check, and the transaction (including
 * the tier grant) rolls back whole.
 */
/**
 * Who performed a claim. A member claiming for themselves by default; an
 * administrator applying a link on a member's behalf is named as the actor on
 * every row the claim writes, so the ledger says who actually did it.
 */
export interface ClaimActor {
  type: 'member' | 'admin';
  id: string;
}

function claimLegacyAccountInTx(
  requestingMemberId: string,
  targetLegacyMemberId: string,
  evidenceStrength: EvidenceStrength,
  actor: ClaimActor = { type: 'member', id: requestingMemberId },
  evidence: Record<string, unknown> | null = null,
): void {
  try {
    claimLegacyAccountInTxInner(requestingMemberId, targetLegacyMemberId, evidenceStrength, actor, evidence);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ConflictError('This old footbag.org account has already been claimed by another member.');
    }
    throw err;
  }
}

function claimLegacyAccountInTxInner(
  requestingMemberId: string,
  targetLegacyMemberId: string,
  evidenceStrength: EvidenceStrength,
  actor: ClaimActor,
  evidence: Record<string, unknown> | null,
): void {
  const already = legacyClaim.checkAlreadyClaimed.get(requestingMemberId) as AlreadyClaimedRow | undefined;
  if (already) {
    throw new ValidationError('Your account is already linked to an old footbag.org account.');
  }

  const row = legacyMembers.findByLegacyMemberId.get(targetLegacyMemberId) as LegacyMemberRow | undefined;
  if (!row) {
    throw new ValidationError('That old footbag.org account can no longer be claimed.');
  }
  if (row.claimed_by_member_id) {
    throw new ValidationError('This old footbag.org account has already been claimed by another member.');
  }

  // Birth-date evidence comparison, read BEFORE the field transfer below
  // fills an absent member birth date from the legacy row. The outcome is
  // recorded permanently in the claim audit metadata and never gates the
  // claim here: whether the member's evidence corroborates the account was
  // decided by the matching before this runs, and a legacy-side typo must not
  // lock a member out.
  const claimant = legacyClaim.findClaimingMember.get(requestingMemberId) as
    | { birth_date: string | null; slug: string; real_name: string; historical_person_id: string | null }
    | undefined;
  const dobComparison = legacyMatchingService.dobComparison(claimant?.birth_date ?? null, row);

  const hp = legacyClaim.findHistoricalPersonByLegacyId.get(row.legacy_member_id) as HistoricalPersonClaimRow | undefined;

  // The surname rule binds every self-serve claim path, this one included: one
  // of the member's possible surnames or a declared former surname must stand
  // in the account's real name, or in the name on the record the pipeline
  // linked to it. A matching email alone is not enough, because a family's
  // shared address sits on one member's old account, and claiming that account
  // also takes its competition record, honours and tier. Admin-vetted evidence
  // stands in for the rule, as it does on the direct record claim.
  if (
    evidenceStrength !== 'admin_vetted_evidence'
    && !surnamePassesForMember(requestingMemberId, row.real_name)
    && !(hp && surnamePassesForMember(requestingMemberId, hp.person_name))
  ) {
    throw new ValidationError(SURNAME_MISMATCH_MESSAGE);
  }

  const now = new Date().toISOString();

  const marked = legacyMembers.markClaimed.run(requestingMemberId, now, targetLegacyMemberId);
  if (marked.changes === 0) {
    throw new ValidationError('This old footbag.org account has already been claimed by another member.');
  }

  // A historical record marked deceased is not self-claimable, and claiming this
  // legacy account would take it: the merge below sets members.historical_person_id
  // and folds the record's honors into the tier grant, which is exactly what the
  // direct historical-record claim refuses. Fail the whole claim rather than
  // completing it without the link, so the two paths cannot end up disagreeing
  // about who holds the record. Same uniform unavailable wording as the other
  // exits here, so claim status stays non-enumerable. An administrator who
  // flagged a record in error clears the flag and the claim then proceeds.
  if (hp?.is_deceased) {
    throw new ValidationError('That old footbag.org account can no longer be claimed.');
  }

  // Merge precedence: the member's own answer beats every import, and the
  // curated historical record beats the legacy dump. Both merge statements are
  // fill-if-empty, so the ladder is enforced by write order: the curated
  // historical fields land BEFORE the legacy transfer, and a column the member
  // already filled is never touched by either. The one exception is a first
  // competition year the record shows to be too late. Both merges are recorded,
  // so a revert can clear what either filled.
  const place = importedPlaceFor(requestingMemberId, hp?.country ?? null, row);
  let yearReplaced = false;
  const filledFields = recordingFilledFields(requestingMemberId, () => {
    // A member who already holds this very record took its fields when they
    // claimed it, so only the account is left to bring over; a year they have
    // corrected since stands.
    if (hp && claimant?.historical_person_id !== hp.person_id) {
      // The link write is WHERE historical_person_id IS NULL; a 0-row result means
      // this member already holds a different HP link (e.g. from a prior direct-HP
      // claim that left legacy_member_id NULL, which checkAlreadyClaimed does not
      // catch). Roll the whole claim back rather than proceeding with a stale link.
      const linked = legacyMembers.setMemberHistoricalPersonId.run(hp.person_id, now, requestingMemberId);
      if (linked.changes === 0) {
        throw new ValidationError('Your account is already linked to a historical player record.');
      }
      legacyClaim.mergeHistoricalPersonFields.run(
        place.country,
        hp.hof_member,
        hp.bap_member,
        hp.hof_induction_year,
        earliestCompetitionYear(hp),
        now,
        requestingMemberId,
      );
      yearReplaced = takeOlderRecordYear(requestingMemberId, earliestCompetitionYear(hp), now);
    }

    legacyClaim.transferLegacyFields.run(
      row.legacy_member_id,
      row.legacy_user_id,
      row.legacy_email,
      row.bio ?? '',
      row.birth_date,
      place.city,
      place.region,
      place.country,
      row.ifpa_join_date,
      row.is_hof,
      row.is_bap,
      row.first_competition_year,
      now,
      requestingMemberId,
    );
  });

  // Single tier grant per legacy claim; grants never stack. Maps the legacy
  // standing to a tier: honors (HoF or BAP, from the legacy row or the transitive
  // HP) or ever-paid Tier 2 → tier2; bought Tier 1 Lifetime or active Tier 1
  // Annual → tier1; otherwise tier0. Same transaction as the merge.
  const hasHof = Boolean(row.is_hof) || Boolean(hp?.hof_member);
  const hasBap = Boolean(row.is_bap) || Boolean(hp?.bap_member);
  applyLegacyClaimGrantInTx(actor, requestingMemberId, {
    hasHof,
    hasBap,
    everPaidTier2:         Boolean(row.legacy_ever_paid_tier2),
    everPaidTier1Lifetime: Boolean(row.legacy_ever_paid_tier1_lifetime),
    tier1AnnualActive:     Boolean(row.legacy_tier1_annual_active_at_cutover),
  }, {
    source:           'legacy_claim',
    legacy_member_id: row.legacy_member_id,
    transitive_hp_id: hp?.person_id ?? null,
  });
  // A director on the current legacy board roster at cutover inherits board
  // standing and Tier 3; the tier just granted is the one it reverts to.
  if (row.legacy_was_board_at_cutover) {
    applyLegacyClaimBoardGrantInTx(actor, requestingMemberId, {
      source:           'legacy_claim',
      legacy_member_id: row.legacy_member_id,
    });
  }

  // Audit-trail for the legacy claim merge. Symmetric with the
  // claim.historical_person entry written by claimHistoricalPerson — both
  // identity-merge paths land in audit_entries so a disputed link can be
  // reconstructed (who claimed what, when, with what HP back-link). The old
  // account is named by id alone: its username often holds the person's name.
  appendAuditEntry({
    actionType:    'claim.legacy_account',
    actorType:     actor.type,
    actorMemberId: actor.id,
    entityType:    'member',
    entityId:      requestingMemberId,
    reasonText:    null,
    metadata: {
      legacy_member_id:   row.legacy_member_id,
      transitive_hp_id:   hp?.person_id ?? null,
      evidence_strength:  evidenceStrength,
      dob_comparison:     dobComparison,
      filled_fields:      filledFields,
      ...(yearReplaced ? { replaced_fields: ['first_competition_year'] } : {}),
      ...(evidence ? { evidence } : {}),
    },
  });
}

interface ImportedPlace { city: string | null; region: string | null; country: string | null }

/**
 * The place a claim may fill, as one unit. City, region and country describe
 * one place, so a member who gave any of them keeps exactly what they gave,
 * and the old account's city and region come only with the country they belong
 * to. The curated record's country outranks the old account's. The imported
 * values are held to the rules the member's own forms apply, except that
 * nothing here refuses: a value that will not normalise is dropped, because a
 * typo in twenty-year-old data must never fail a claim.
 */
function importedPlaceFor(
  memberId: string,
  recordCountry: string | null,
  oldAccount: ImportedPlace | null,
): ImportedPlace {
  const nothing: ImportedPlace = { city: null, region: null, country: null };
  const own = legacyMembers.findLegacyMergeSnapshot.get(memberId) as ImportedPlace | undefined;
  if (!own || own.city || own.region || own.country) return nothing;
  const old = oldAccount
    ? normalizeImportedLocation({ city: oldAccount.city, region: oldAccount.region, country: oldAccount.country })
    : nothing;
  const curated = normalizeImportedLocation({ city: null, region: null, country: recordCountry }).country;
  return !curated || curated === old.country ? old : { ...nothing, country: curated };
}

// Replace the year the member gave when the record they claimed shows an older
// one, and say whether it did. Only the competition record can do this: its
// results are published evidence, where an old account's year is one more thing
// somebody typed.
function takeOlderRecordYear(memberId: string, recordYear: number | null, now: string): boolean {
  if (recordYear === null) return false;
  return legacyClaim.takeOlderRecordYear.run(recordYear, now, memberId, recordYear).changes > 0;
}

// Run a claim's fill-if-empty merge and return the names of the member fields
// it filled. A revert clears those fields and no others, so a value the member
// entered themselves survives even when it happens to equal the old record's.
// Names only: the values stay out of the audit ledger, which erasure cannot
// reach. An unset honor mark is stored as zero, so zero counts as empty.
function recordingFilledFields(memberId: string, merge: () => unknown): string[] {
  const empty = (v: unknown) => v === null || v === undefined || v === '' || v === 0;
  const before = legacyMembers.findLegacyMergeSnapshot.get(memberId) as Record<string, unknown> | undefined;
  merge();
  const after = legacyMembers.findLegacyMergeSnapshot.get(memberId) as Record<string, unknown> | undefined;
  if (!before || !after) return [];
  return Object.keys(after).filter((k) => empty(before[k]) && !empty(after[k]));
}

/**
 * Execute the three-table claim transaction.
 *
 * Marks the legacy_members row claimed (atomic via WHERE claimed_by_member_id IS NULL),
 * copies merge-eligible fields to the claiming members row, and if the legacy account
 * has a matching historical_persons row (shared legacy_member_id), also sets
 * members.historical_person_id so the member↔HP FK link is established.
 */
function claimLegacyAccount(
  requestingMemberId: string,
  targetLegacyMemberId: string,
  evidenceStrength: EvidenceStrength = 'declared_anchor_only',
): void {
  transaction(() => {
    claimLegacyAccountInTx(requestingMemberId, targetLegacyMemberId, evidenceStrength);
  });
}

// ── Claim-step claims, declines and refusals ────────────────────────────────
//
// Matching is computed live by the matching module and nothing is staged. A
// claim re-runs the match inside its own transaction before any write and
// proceeds only on a candidate the member's evidence still makes claimable; a
// decline records a standing answer the matching then honours; a refused claim
// is recorded after its rollback so the attempt survives it.

/** The candidate a claim-step form names: its account id, its record id, or both. */
export interface ClaimTarget {
  accountId: string | null;
  recordId: string | null;
}

function holdsTarget(c: Candidate, target: ClaimTarget): boolean {
  return (target.accountId !== null && c.accountId === target.accountId)
    || (target.recordId !== null && c.recordId === target.recordId);
}

export type ClaimCandidateOutcome =
  | { status: 'claimed'; candidate: Candidate }
  | { status: 'already_mine' }
  | { status: 'refused'; candidate: Candidate | null };

/**
 * Claim the candidate holding the target, inside the caller's transaction.
 *
 * The member's evidence is read and matched afresh before any write, so a
 * forged or stale target, or one the member's evidence no longer makes
 * claimable, is refused with nothing written. A target the member already
 * holds reports that and writes nothing, so a double submit lands as the
 * success it already was. The claim then runs the ordinary claim transaction
 * with the evidence strength the live match proves and the full evidence block.
 */
function claimCandidateInTx(memberId: string, target: ClaimTarget): ClaimCandidateOutcome {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  if (!evidence) return { status: 'refused', candidate: null };
  const result = legacyMatchingService.match(evidence);
  const candidate = result.candidates.find((c) => holdsTarget(c, target)) ?? null;
  if (candidate?.refusal === 'already_mine') return { status: 'already_mine' };
  if (!candidate || candidate.status !== 'claimable') return { status: 'refused', candidate };
  const strength = legacyMatchingService.evidenceStrength(candidate);
  const block = legacyMatchingService.auditEvidence(
    candidate, evidence, legacyMatchingService.shownCandidates(result), { proposed: strength, written: strength },
  );
  const actor: ClaimActor = { type: 'member', id: memberId };
  if (candidate.accountId) {
    claimLegacyAccountInTx(memberId, candidate.accountId, strength, actor, block);
  } else {
    claimHistoricalPersonInTx(memberId, candidate.recordId!, strength, actor, block);
  }
  return { status: 'claimed', candidate };
}

/**
 * "This Is Me, I Used the Surname X": record the surname the candidate carries
 * as a declared former surname and claim, inside the caller's transaction. The
 * candidate must be one the step showed with that offer, which a declared old
 * address alone never earns (the re-match hides such a candidate, so a crafted
 * post naming it is refused like any stale target); the anchor goes in
 * first and the claim re-checks against the evidence it now includes, so a
 * candidate that still would not be claimable is refused and, the caller's
 * transaction rolling back, the anchor goes with it.
 */
function claimWithFormerSurnameInTx(memberId: string, target: ClaimTarget): ClaimCandidateOutcome {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  if (!evidence) return { status: 'refused', candidate: null };
  const candidate = legacyMatchingService.match(evidence).candidates.find((c) => holdsTarget(c, target)) ?? null;
  if (candidate?.refusal === 'already_mine') return { status: 'already_mine' };
  if (!candidate || candidate.status !== 'needs_former_surname' || !candidate.surname.differingSurname) {
    return { status: 'refused', candidate };
  }
  if (!anchorOnFile(memberId, 'former_surname', candidate.surname.differingSurname)) {
    declareAnchorInTx(memberId, 'former_surname', candidate.surname.differingSurname);
  }
  return claimCandidateInTx(memberId, target);
}

/**
 * A non-claiming answer to the claim step, with the cards it left on screen.
 * Inside the caller's transaction. Passing over a card is the answer that it
 * is not theirs; the row records what was shown so an administrator later sees
 * what was passed over.
 *
 * The two answers get two action types rather than one carrying the answer in
 * its metadata, because the audit viewer filters by action type alone. Merged,
 * the members who say they held an old account and cannot find it, the only
 * ones an administrator can help and the only place that fact is marked, would
 * be buried inside the far larger population that needs nothing.
 */
function recordClaimStepAnswered(
  memberId: string,
  answer: 'never_had_one' | 'cannot_find_it',
  audit: AuditSink = appendAuditEntry,
): void {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  const shown = evidence ? legacyMatchingService.shownCandidates(legacyMatchingService.match(evidence)) : [];
  audit({
    actionType:    answer === 'never_had_one'
      ? 'wizard.legacy_claim.never_had_account'
      : 'wizard.legacy_claim.cannot_find_record',
    actorType:     'member',
    actorMemberId: memberId,
    entityType:    'member',
    entityId:      memberId,
    reasonText:    null,
    metadata: {
      answer,
      dob_changes_during_onboarding: evidence?.dobChangesDuringOnboarding ?? 0,
      shown: evidence
        ? shown.map((c) => legacyMatchingService.auditEvidence(c, evidence, shown))
        : [],
    },
  });
}

/**
 * A refused claim attempt, recorded after its rollback so it survives.
 *
 * Where the target is a competition record the row carries the date-of-birth
 * comparison and an assessment derived from it, because a refused name is not
 * on its own evidence against a member: names change, and an archived record
 * carries whatever the old site held. Only a date that actively contradicts the
 * claim is recorded as evidence against them.
 *
 * `reason` names a refusal the matching did not make: the member already held a
 * choice, or the claim transaction itself refused. The matching is then read
 * here, so the row still says what the member's evidence reached.
 */
function recordClaimRefused(
  memberId: string,
  target: ClaimTarget,
  refusedCandidate: Candidate | null,
  audit: AuditSink = appendAuditEntry,
  reason: 'choice_already_held' | 'refused_at_claim' | null = null,
): void {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  const result = evidence ? legacyMatchingService.match(evidence) : null;
  const shown = result ? legacyMatchingService.shownCandidates(result) : [];
  const candidate = refusedCandidate
    ?? result?.candidates.find((c) => holdsTarget(c, target)) ?? null;
  const hp = target.recordId
    ? legacyClaim.findHistoricalPersonById.get(target.recordId) as HistoricalPersonClaimRow | undefined
    : undefined;
  const dobComparison = hp
    ? compareDobToHistoricalPerson(evidence?.birthDate ?? null, hp)
    : candidate?.dob ?? null;
  const assessment =
    dobComparison === 'mismatch' ? 'contradicted'
      : dobComparison === 'identical' ? 'corroborated'
        : 'unevidenced';
  audit({
    actionType:    'claim.refused',
    actorType:     'member',
    actorMemberId: memberId,
    entityType:    'member',
    entityId:      memberId,
    reasonText:    null,
    metadata: {
      account_id:     target.accountId,
      record_id:      target.recordId,
      refusal:        reason === 'choice_already_held' ? reason : candidate?.refusal ?? reason ?? 'not_reached',
      status:         candidate?.status ?? null,
      dob_comparison: dobComparison,
      assessment,
      ...(candidate && evidence
        ? { evidence: legacyMatchingService.auditEvidence(candidate, evidence, shown) }
        : {}),
    },
  });
}

// Direct historical-person claim rate-limit knobs (admin-configurable via
// system_config_current). The per-member cap gives a legitimate claimant
// explicit feedback; the per-IP cap bounds claim confirmations from one source
// spread across many accounts.
function hpClaimMaxPerMember(): number {
  return readIntConfig('hp_claim_rate_limit_max_per_member', 5);
}
function hpClaimMaxPerIp(): number {
  return readIntConfig('hp_claim_rate_limit_max_per_ip', 30);
}
function hpClaimWindowMinutes(): number {
  return readIntConfig('hp_claim_rate_limit_window_minutes', 60);
}

/**
 * Throttle opening a record's claim page, on an allowance of its own. Opening a
 * record records nothing and spends none of the confirmation allowance, so a
 * registrant comparing same-name records or reloading never locks out their
 * own confirm. The page still shows only records the member's own evidence
 * reaches; this generous per-member and per-IP bound is what keeps a script
 * walking record ids from one account or one source bounded.
 */
function enforceHistoricalPersonClaimPageLimit(requestingMemberId: string, ip: string): void {
  const windowMinutes = hpClaimWindowMinutes();
  const ipRl = rateLimitHit(
    `hpclaim-view-ip:${ip}`, readIntConfig('hp_claim_view_rate_limit_max_per_ip', 60), windowMinutes,
  );
  if (!ipRl.allowed) {
    throw new RateLimitedError('Too many claim attempts. Please try again later.', ipRl.retryAfterSeconds);
  }
  const memberRl = rateLimitHit(
    `hpclaim-view:${requestingMemberId}`, readIntConfig('hp_claim_view_rate_limit_max_per_member', 60), windowMinutes,
  );
  if (!memberRl.allowed) {
    throw new RateLimitedError('Too many claim attempts. Please try again later.', memberRl.retryAfterSeconds);
  }
}

/**
 * Throttle claim confirmations: the direct confirm and the wizard card claim.
 * Per-member, per-IP and per-target buckets, each throwing RateLimitedError so
 * the controller maps to HTTP 429. Opening the claim page takes its own
 * allowance (above), because only an attempted confirmation spends this one.
 */
function enforceHistoricalPersonClaimLimit(requestingMemberId: string, ip: string, targetId?: string): void {
  const windowMinutes = hpClaimWindowMinutes();
  const ipRl = rateLimitHit(`hpclaim-ip:${ip}`, hpClaimMaxPerIp(), windowMinutes);
  if (!ipRl.allowed) {
    throw new RateLimitedError('Too many claim attempts. Please try again later.', ipRl.retryAfterSeconds);
  }
  const memberRl = rateLimitHit(`hpclaim:${requestingMemberId}`, hpClaimMaxPerMember(), windowMinutes);
  if (!memberRl.allowed) {
    throw new RateLimitedError('Too many claim attempts. Please try again later.', memberRl.retryAfterSeconds);
  }
  // Per target record too, so attempts at one record spread across many
  // accounts and addresses are still bounded. It takes the per-member ceiling.
  if (targetId) {
    const targetRl = rateLimitHit(`hpclaim-target:${targetId}`, hpClaimMaxPerMember(), windowMinutes);
    if (!targetRl.allowed) {
      throw new RateLimitedError('Too many claim attempts. Please try again later.', targetRl.retryAfterSeconds);
    }
  }
}

// ── Historical-person direct claim (scenarios D and E) ──────────────────────
//
// For registrants who were competitors but never had an old-site user account
// (scenario D), or whose legacy_members row and historical_persons row were
// not pipeline-linked (scenario E). Email cannot be the anchor because
// historical_persons carries no email, so the identity anchor is surname
// reconciliation against the member's real_name. Flow:
//   1. The onboarding wizard's claim task offers the HP as a candidate; the
//      HP detail page itself carries no claim control.
//   2. If eligible, the member chooses that record.
//   3. Confirm page shows HP name + the first-name mismatch warning if any.
//      Surname mismatch blocks the claim outright.
//   4. On confirm, members.historical_person_id is set, HP fields are merged
//      in, and if the HP has a legacy_member_id back-link, the legacy_members
//      row is transitively claimed in the same transaction.

export interface HistoricalPersonClaimLookup {
  personId: string;
  personName: string;
  country: string | null;
  isHof: boolean;
  isBap: boolean;
  firstNameWarning: boolean;
  clubAffiliations: string[];
  eventsAttended: Array<{ title: string; year: number }>;
}

function extractFirstName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words[0] ?? '';
}

function firstNamesMatch(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return stripAccents(extractFirstName(a)).toLowerCase() ===
         stripAccents(extractFirstName(b)).toLowerCase();
}

interface ClaimingMemberRow {
  id: string;
  slug: string;
  real_name: string;
  legacy_member_id: string | null;
  historical_person_id: string | null;
  login_email_normalized: string | null;
  email_verified_at: string | null;
  birth_date: string | null;
}

export type HistoricalPersonClaimLookupResult =
  | { status: 'ok'; data: HistoricalPersonClaimLookup }
  | { status: 'conflict' };

function lookupHistoricalPersonForClaim(
  requestingMemberId: string,
  personId: string,
  ip: string,
): HistoricalPersonClaimLookupResult | null {
  // Throttle before anything is read, so the limit is spent identically whether
  // or not the record exists and cannot be probed around by picking ids that
  // miss. The controller supplies the request-derived key input only.
  enforceHistoricalPersonClaimPageLimit(requestingMemberId, ip);

  const member = legacyClaim.findClaimingMember.get(requestingMemberId) as ClaimingMemberRow | undefined;
  if (!member) return null;
  if (member.historical_person_id) {
    throw new ValidationError('Your account is already linked to a historical player record.');
  }

  const hp = legacyClaim.findHistoricalPersonById.get(personId) as HistoricalPersonClaimRow | undefined;
  if (!hp) return null;

  // A record marked deceased is not self-claimable: a living member cannot
  // claim a deceased person's identity as their own account. Collapse to the
  // uniform unavailable response (same shape as not-found) so claim-status is
  // not enumerable.
  if (hp.is_deceased) return null;

  // The confirmation page opens only where the member's own evidence reaches
  // the record and makes it claimable under the claim step's rules: the same
  // decision the card that linked here was drawn from, so the page and the card
  // cannot disagree. Nothing is recorded: this runs on a bare page view, and
  // opening a record is not an attempt at anything. Only an attempted
  // confirmation writes a refusal, after its rollback.
  //
  // A record another member holds (the two permanent holders included: a
  // deceased member keeps the link through the contact scrub, and an honoree
  // keeps it through account erasure) answers as held only when the member's
  // own evidence reaches it, because the matcher sees only records that
  // evidence reaches. A held record their evidence does not reach falls through
  // to the uniform unavailable response, so public record ids cannot be walked
  // to learn which records members hold.
  const evidence = legacyMatchingService.readMemberEvidence(requestingMemberId);
  const candidate = evidence
    ? legacyMatchingService.recheckInTx(evidence, { recordId: personId })
    : null;
  if (candidate?.status === 'needs_former_surname') {
    // The message names the two things that actually resolve a name that does
    // not line up, because both exist in the claim step and both re-run the
    // match on save. It names no administrator: this refusal reaches
    // registrants, for whom the contact form is unreachable.
    throw new ValidationError(SURNAME_MISMATCH_MESSAGE);
  }
  if (candidate?.refusal === 'held_by_other') return { status: 'conflict' };
  if (candidate?.status !== 'claimable') return null;

  const clubRows = legacyClaim.listClubAffiliationsForPerson.all(personId) as { display_name: string }[];
  const eventRows = legacyClaim.listEventsAttendedByPerson.all(personId) as { title: string; year: number }[];

  return {
    status: 'ok' as const,
    data: {
      personId: hp.person_id,
      personName: hp.person_name,
      country: personLocation(null, null, hp.country)?.text ?? null,
      isHof: Boolean(hp.hof_member),
      isBap: Boolean(hp.bap_member),
      firstNameWarning: !firstNamesMatch(member.real_name, hp.person_name),
      clubAffiliations: clubRows.map((r) => r.display_name),
      eventsAttended: eventRows.map((r) => ({ title: r.title, year: r.year })),
    },
  };
}

/**
 * Direct-HP claim merge. Caller owns the transaction. Used by the wizard
 * so the merge AND the wizard task transition are atomic with each other.
 * Every production caller already holds a transaction and uses this form. The
 * `claimHistoricalPerson` wrapper below opens one, and is what a caller outside
 * a transaction uses; today that is the test suite.
 *
 * Race posture: same as the legacy claim. The partial UNIQUE index on
 * members.historical_person_id is the load-bearing defense against two
 * members claiming the same historical person; the loser's
 * SQLITE_CONSTRAINT_UNIQUE maps to ConflictError.
 */
function claimHistoricalPersonInTx(
  requestingMemberId: string,
  personId: string,
  evidenceStrength: EvidenceStrength = 'declared_anchor_only',
  actor: ClaimActor = { type: 'member', id: requestingMemberId },
  evidence: Record<string, unknown> | null = null,
): void {
  try {
    claimHistoricalPersonInTxInner(requestingMemberId, personId, evidenceStrength, actor, evidence);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ConflictError('These past results have already been claimed by another member.');
    }
    throw err;
  }
}

function claimHistoricalPersonInTxInner(
  requestingMemberId: string,
  personId: string,
  evidenceStrength: EvidenceStrength,
  actor: ClaimActor,
  evidence: Record<string, unknown> | null,
): void {
  const member = legacyClaim.findClaimingMember.get(requestingMemberId) as ClaimingMemberRow | undefined;
  if (!member) {
    throw new ValidationError('Your account cannot be found.');
  }
  if (member.historical_person_id) {
    throw new ValidationError('Your account is already linked to a historical player record.');
  }

  const hp = legacyClaim.findHistoricalPersonById.get(personId) as HistoricalPersonClaimRow | undefined;
  if (!hp) {
    throw new ValidationError('These past results can no longer be claimed.');
  }

  // A record marked deceased is not self-claimable: a living member cannot
  // claim a deceased person's identity. Gate the execution path too, so a
  // direct POST cannot bypass the suppressed CTA and confirm-page preview.
  if (hp.is_deceased) {
    throw new ValidationError('These past results can no longer be claimed.');
  }

  // A holder whose record still stands owns this historical record, the two
  // permanent holders included: a deceased member keeps the link through the
  // contact scrub, and an honoree keeps it through account erasure. Gating the
  // execution path on the same read is what stops a direct post taking a record
  // the surfaces already refuse to offer.
  const existing = legacyClaim.findMemberClaimingHp.get(personId) as { id: string; slug: string } | undefined;
  if (existing) {
    throw new ValidationError('These past results have already been claimed by another member.');
  }

  // The surname gate constrains self-serve claiming. Admin-vetted evidence
  // means an administrator verified the member's identity against the record,
  // which subsumes the automated name check (the admin legacy-account link
  // path carries no name gate either); the deceased and already-claimed
  // integrity gates above still apply to every caller.
  // Either half of a record and the account the pipeline linked to it is enough.
  const linkedAccount = hp.legacy_member_id
    ? legacyMembers.findByLegacyMemberId.get(hp.legacy_member_id) as LegacyMemberRow | undefined
    : undefined;
  if (
    evidenceStrength !== 'admin_vetted_evidence'
    && !surnamePassesForMember(requestingMemberId, hp.person_name)
    && !(linkedAccount && surnamePassesForMember(requestingMemberId, linkedAccount.real_name))
  ) {
    throw new ValidationError(SURNAME_MISMATCH_MESSAGE);
  }

  const now = new Date().toISOString();

  // Paid-history standings come from the transitive legacy row when one exists;
  // a direct HP claim with no legacy account grants on the HP honors alone.
  let everPaidTier2 = false;
  let everPaidTier1Lifetime = false;
  let tier1AnnualActive = false;
  let wasBoardAtCutover = false;

  // Birth-date evidence, mirroring the legacy-account claim path: when this
  // historical record resolves through to a legacy account carrying a birth
  // date, compare it against the member's own date and record the outcome in
  // the claim audit metadata below. A direct claim with no legacy account
  // behind it has no legacy date to compare. The outcome is evidence for
  // reconstructing a disputed link later; it is never routed to anyone.
  let dobComparison: DobOutcome = 'no_legacy_account';
  // Set when the transitive legacy claim should also transfer the legacy
  // profile fields; the transfer itself runs after the historical-person merge
  // so the curated source keeps precedence over the legacy dump.
  let transitiveLegacyRow: LegacyMemberRow | null = null;

  // Transitive legacy claim when the HP is back-linked to a legacy account.
  if (hp.legacy_member_id) {
    if (member.legacy_member_id && member.legacy_member_id !== hp.legacy_member_id) {
      throw new ValidationError(
        'These past results belong to a different old footbag.org account than the one already linked to your profile.',
      );
    }
    const lm = legacyMembers.findByLegacyMemberId.get(hp.legacy_member_id) as LegacyMemberRow | undefined;
    if (lm) {
      everPaidTier2 = Boolean(lm.legacy_ever_paid_tier2);
      everPaidTier1Lifetime = Boolean(lm.legacy_ever_paid_tier1_lifetime);
      tier1AnnualActive = Boolean(lm.legacy_tier1_annual_active_at_cutover);
      wasBoardAtCutover = Boolean(lm.legacy_was_board_at_cutover);
      dobComparison = legacyMatchingService.dobComparison(member.birth_date, lm);
    }
    if (lm && !lm.claimed_by_member_id) {
      const marked = legacyMembers.markClaimed.run(requestingMemberId, now, hp.legacy_member_id);
      if (marked.changes === 0) {
        throw new ValidationError(
          'The old footbag.org account these past results belong to has already been claimed by another member.',
        );
      }
      if (!member.legacy_member_id) {
        transitiveLegacyRow = lm;
      }
    } else if (lm && lm.claimed_by_member_id && lm.claimed_by_member_id !== requestingMemberId) {
      throw new ValidationError(
        'The old footbag.org account these past results belong to has already been claimed by another member.',
      );
    }
  }

  // Set the member↔HP link. Partial UNIQUE index enforces one live member per HP.
  legacyMembers.setMemberHistoricalPersonId.run(hp.person_id, now, requestingMemberId);

  // Merge precedence: the member's own answer beats every import, and the
  // curated historical record beats the legacy dump. Both merge statements are
  // fill-if-empty, so WITHIN this transaction the ladder is enforced by write
  // order: the curated historical fields (country / HoF / BAP /
  // hof_inducted_year / first_competition_year) land BEFORE the transitive
  // legacy transfer. Write order settles nothing ACROSS transactions, which is
  // what the re-assert below is for. The one thing that outranks the member's
  // answer is a first competition year the record shows to be too late. Every
  // merge here is recorded, so a revert can clear what any of them filled.
  const curatedCountry =
    normalizeImportedLocation({ city: null, region: null, country: hp.country }).country;
  const curatedFirstYear = earliestCompetitionYear(hp);
  const place = importedPlaceFor(requestingMemberId, hp.country, transitiveLegacyRow);
  let yearReplaced = false;
  const filledFields = recordingFilledFields(requestingMemberId, () => {
    legacyClaim.mergeHistoricalPersonFields.run(
      place.country,
      hp.hof_member,
      hp.bap_member,
      hp.hof_induction_year,
      curatedFirstYear,
      now,
      requestingMemberId,
    );

    // The member linked a legacy account in an earlier transaction, so the
    // columns the two sources share are already filled from the dump and the
    // fill-if-empty merge above could not reach them. Put the curated record back
    // on top of exactly what the dump wrote, and nothing else: only a column
    // that earlier claim recorded filling is moved, so a value the member gave
    // stands even where it equals the dump's.
    if (member.legacy_member_id) {
      const filledByDump = fieldsTheClaimsFilled(requestingMemberId, member.legacy_member_id, null);
      const priorLegacy = legacyMembers.findByLegacyMemberId.get(member.legacy_member_id) as
        | LegacyMemberRow
        | undefined;
      if (priorLegacy) {
        const priorLocation = normalizeImportedLocation({
          city: priorLegacy.city, region: priorLegacy.region, country: priorLegacy.country,
        });
        const country = filledByDump.has('country') ? curatedCountry : null;
        const firstYear = filledByDump.has('first_competition_year') ? curatedFirstYear : null;
        // The dump's city and region belong to its own country, so they go when
        // the curated record names another.
        const dropPlace = country !== null && country !== priorLocation.country ? 1 : 0;
        legacyClaim.reassertCuratedOverLegacyFields.run(
          dropPlace, priorLocation.country,
          dropPlace, priorLocation.country,
          country, priorLocation.country, country,
          firstYear, priorLegacy.first_competition_year, firstYear,
          now, requestingMemberId,
        );
      }
    }

    // After the re-assert, so a year the old account filled has already moved
    // to the record's and is never set aside as if the member had given it.
    yearReplaced = takeOlderRecordYear(requestingMemberId, curatedFirstYear, now);

    if (transitiveLegacyRow) {
      legacyClaim.transferLegacyFields.run(
        transitiveLegacyRow.legacy_member_id,
        transitiveLegacyRow.legacy_user_id,
        transitiveLegacyRow.legacy_email,
        transitiveLegacyRow.bio ?? '',
        transitiveLegacyRow.birth_date,
        place.city,
        place.region,
        place.country,
        transitiveLegacyRow.ifpa_join_date,
        transitiveLegacyRow.is_hof,
        transitiveLegacyRow.is_bap,
        transitiveLegacyRow.first_competition_year,
        now,
        requestingMemberId,
      );
    }
  });

  // Single tier grant per legacy claim; grants never stack. Direct HP claim
  // takes the same `legacy.claim_tier_grant` reason and the same mapping: honors
  // (HoF or BAP, from the HP) or a transitive legacy paid standing set above; a
  // direct claim with no legacy account grants on honors alone. Same transaction
  // as the merge writes above.
  applyLegacyClaimGrantInTx(
    actor,
    requestingMemberId,
    {
      hasHof:                Boolean(hp.hof_member),
      hasBap:                Boolean(hp.bap_member),
      everPaidTier2,
      everPaidTier1Lifetime,
      tier1AnnualActive,
    },
    {
      source:               'direct_hp_claim',
      person_id:            hp.person_id,
      transitive_legacy_id: hp.legacy_member_id ?? null,
    },
  );
  // Claiming the record claims its linked legacy account, board standing included.
  if (wasBoardAtCutover) {
    applyLegacyClaimBoardGrantInTx(actor, requestingMemberId, {
      source:               'direct_hp_claim',
      person_id:            hp.person_id,
      transitive_legacy_id: hp.legacy_member_id,
    });
  }

  appendAuditEntry({
    actionType:    'claim.historical_person',
    actorType:     actor.type,
    actorMemberId: actor.id,
    entityType:    'member',
    entityId:      requestingMemberId,
    reasonText:    null,
    metadata: {
      person_id:              hp.person_id,
      first_name_variant:     !firstNamesMatch(member.real_name, hp.person_name),
      transitive_legacy_id:   hp.legacy_member_id ?? null,
      evidence_strength:      evidenceStrength,
      dob_comparison:         dobComparison,
      filled_fields:          filledFields,
      ...(yearReplaced ? { replaced_fields: ['first_competition_year'] } : {}),
      ...(evidence ? { evidence } : {}),
    },
  });
}

// The member fields any claim that took one of these records recorded filling.
// A claim with no such record filled nothing a revert may clear, so a value is
// never cleared on a guess.
function fieldsTheClaimsFilled(
  memberId: string,
  legacyMemberId: string | null,
  historicalPersonId: string | null,
): Set<string> {
  const rows = legacyMembers.listClaimFilledFieldsForRecords.all(
    memberId, legacyMemberId, historicalPersonId, historicalPersonId, legacyMemberId,
  ) as { filled_fields: string | null }[];
  const fields = new Set<string>();
  for (const row of rows) {
    const filled: unknown = row.filled_fields ? JSON.parse(row.filled_fields) : null;
    if (!Array.isArray(filled)) continue;
    for (const f of filled) if (typeof f === 'string') fields.add(f);
  }
  return fields;
}

/** The claim with its own transaction, for a caller that does not already hold one. */
function claimHistoricalPerson(
  requestingMemberId: string,
  personId: string,
  evidenceStrength: EvidenceStrength = 'declared_anchor_only',
): void {
  transaction(() => claimHistoricalPersonInTx(requestingMemberId, personId, evidenceStrength));
}

export interface PasswordChangeResult {
  status: 'changed';
  memberId: string;
  newPasswordVersion: number;
  /**
   * Session JWT carrying the new password_version, signed before the version
   * bump committed. The caller sets it as the session cookie; until it does,
   * the member's browser holds a token the bump has just invalidated.
   */
  sessionJwt: string;
}

async function changePassword(
  memberId: string,
  oldPassword: string,
  newPassword: string,
  confirmPassword: string,
): Promise<PasswordChangeResult | { status: 'own_repeat'; sessionJwt?: string }> {
  const maxAttempts = readIntConfig('password_change_rate_limit_max_attempts', 10);
  const windowMinutes = readIntConfig('password_change_rate_limit_window_minutes', 15);
  const bucketKey = `pwchange:${memberId}`;
  const tooMany = (retryAfterSeconds?: number): RateLimitedError => new RateLimitedError(
    'Too many password-change attempts. Please try again later.',
    retryAfterSeconds,
  );

  // This form also holds the current password, so the refusal names the new one.
  if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(`New password does not meet requirements: it must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    throw new ValidationError(`New password does not meet requirements: it must be at most ${MAX_PASSWORD_LENGTH} characters.`);
  }
  if (newPassword !== confirmPassword) {
    throw new ValidationError('Passwords do not match.');
  }
  if (oldPassword === newPassword) {
    throw new ValidationError('New password must be different from your current password.');
  }

  const row = auth.findMemberForPasswordChange.get(memberId) as
    | { id: string; password_hash: string; password_version: number }
    | undefined;

  // A re-post of a change that already landed (the back button, a second tab)
  // carries a current password the change has just replaced, so it would be
  // refused as incorrect. It is recognised instead: this member changed their
  // password within the rate-limit window and the submitted new password is
  // the one now stored. Nothing is written or sent, and the attempt is given
  // back. The test runs a submitted secret against the stored hash, so the
  // attempt is counted before it runs and returned only once it proves a
  // repeat: a burst of parallel guesses is counted before any of them is
  // judged, and a closed bucket refuses the repeat too, so recognition can
  // never become a free way to guess the new password.
  const rl = rateLimitHit(bucketKey, maxAttempts, windowMinutes);
  if (!rl.allowed) throw tooMany(rl.retryAfterSeconds);
  const recognisesOwnChange = async (hash: string | undefined): Promise<boolean> => {
    const ownChange = findOwnLatestAudit(memberId, 'auth.password_change', 'member', memberId);
    return Boolean(
      hash
      && ownChange
      && Date.parse(ownChange.occurred_at) >= Date.now() - windowMinutes * 60_000
      && await argon2.verify(hash, newPassword),
    );
  };
  if (await recognisesOwnChange(row?.password_hash)) {
    rateLimitRefund(bucketKey);
    return { status: 'own_repeat' };
  }

  if (!row || !row.password_hash) {
    throw new ValidationError('Current password is incorrect.');
  }

  const ok = await argon2.verify(row.password_hash, oldPassword);
  if (!ok) {
    throw new ValidationError('Current password is incorrect.');
  }

  const newHash = await hashPassword(newPassword);
  const newPasswordVersion = row.password_version + 1;

  const member = auth.findMemberForSessionAfterVerify.get(memberId) as
    | { login_email: string | null; is_admin: number }
    | undefined;

  // Every step that can fail on something outside this database runs BEFORE the
  // version bump, because the bump is the one action that cannot be undone from
  // the member's side: it invalidates the session in the browser they are using.
  // Signing the replacement token first means a signing outage ends the request
  // with nothing changed and the member still logged in, instead of committing a
  // change whose replacement session can no longer be minted. The token stays in
  // this process until the commit succeeds, so nothing outside ever sees a token
  // for a version the database does not hold.
  let sessionJwt: string;
  try {
    sessionJwt = await createSessionJwt(
      memberId,
      member?.is_admin ? 'admin' : 'member',
      newPasswordVersion,
      isMember(memberId),
    );
  } catch (err) {
    // Operator-actionable and alarmed: signing is a hard dependency, so a
    // policy regression or key problem here blocks every password change on the
    // platform. The production alarm counts error-level lines, so this must not
    // be softened to a warning.
    logger.error('password change abandoned: session signing unavailable', {
      memberId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ServiceUnavailableError(
      'We could not complete the password change. Your password was not changed. Please try again.',
    );
  }

  const now = new Date().toISOString();
  // The bump (which invalidates every other session), its audit row, and the
  // confirmation email all commit together or not at all. The email is enqueued
  // into the outbox, which is a row in this same database, so it belongs inside
  // the transaction; the delivery attempt to the mail provider happens later in
  // the drain worker, outside any request. Keeping the three together removes
  // the failure mode where the password changed but the member was never told.
  const committed = transaction(() => {
    const update = auth.updateMemberPassword.run(
      newHash,
      CURRENT_PASSWORD_HASH_VERSION,
      now,
      now,
      memberId,
      row.password_version,
    );
    // The version moved between the read above and this write, so another
    // password change for this member won the race and the token signed above
    // is already stale. Change nothing and let the member retry.
    if (update.changes !== 1) return false;

    // A reset link still waiting in the mailbox would undo this change.
    accountTokenService.cancelUnusedInTx(memberId, 'password_reset');

    appendAuditEntry({
      actionType: 'auth.password_change',
      actorType: 'member',
      actorMemberId: memberId,
      entityType: 'member',
      entityId: memberId,
    });

    // Strict enqueue: a silently dropped password-change notification is itself
    // a security signal, because an account takeover paired with a degraded
    // email path would leave the legitimate owner unaware. Strict means a failed
    // enqueue throws, which rolls this whole transaction back, so the password
    // cannot change on the strength of a notification the outbox refused.
    //
    // Suppression is the case that does not raise: an operator can disable this
    // notification's template, and the send then returns without sending. The
    // password change is left on record with a forensic row and an operator
    // alert, in the same transaction as the change.
    if (!member?.login_email) {
      // Not defensive: the schema permits a null address only on an account
      // whose personal data is purged or on the system account, and neither has
      // a password hash to authenticate the change that got us here.
      throw new Error(
        'password change reached notification with no recipient address; schema invariant violated',
      );
    }
    const sent = emailService.send({
      template: 'password_changed',
      params: {},
      recipientEmail: member.login_email,
      recipientMemberId: memberId,
      // No token row for password-change notifications; use the new
      // password_version as the per-event key so re-emit on worker
      // restart between SES-send and outbox-mark-sent collapses to the
      // same outbox row.
      idempotencyKey: `pwchange:${memberId}:${newPasswordVersion}`,
      strict: true,
    });

    if (sent.status === 'suppressed') {
      recordOperationalError({
        actionType: 'auth.password_change_notification_failed',
        entityType: 'member',
        entityId: memberId,
        reasonText:
          'Password changed but its confirmation email is suppressed, so the member was not told.',
        cause: 'password_changed template disabled',
        metadata: { newPasswordVersion },
      });
    }
    return true;
  });

  if (!committed) {
    // An overlapping submit of this same change read the row before the other
    // committed, so it lost the version race to its own twin rather than to
    // another session. That is recognised as the repeat it is, and it carries
    // the session it signed, which is valid for exactly the version the twin
    // committed: whichever response the browser keeps leaves it signed in.
    const current = auth.findMemberForPasswordChange.get(memberId) as
      | { password_hash: string; password_version: number }
      | undefined;
    if (current?.password_version === newPasswordVersion && await recognisesOwnChange(current.password_hash)) {
      rateLimitRefund(bucketKey);
      return { status: 'own_repeat', sessionJwt };
    }
    throw new ConflictError(
      'Your password was changed from another session. Please sign in again and retry.',
    );
  }

  return { status: 'changed', memberId, newPasswordVersion, sessionJwt };
}

// ── Password reset ───────────────────────────────────────────────────────────

export interface PasswordResetRequestResult {
  /** Always true; caller renders the same page either way (anti-enumeration). */
  responseSent: true;
}

/**
 * Issue a reset token and queue its link to the address given, which is always
 * the one stored on the account. Throws on a token-store or enqueue failure and
 * records nothing; each caller does. `progress.tokenRowId` is set once the token
 * exists, for the caller's record. Returns whether the message was queued: a
 * switched-off template queues nothing.
 */
function queueResetLink(
  memberId: string, storedAddress: string, progress: { tokenRowId?: string } = {},
): boolean {
  const ttlHours = resetLinkHours();
  const issued = accountTokenService.issueToken({ memberId, tokenType: 'password_reset', ttlHours });
  progress.tokenRowId = issued.tokenRowId;
  const baseUrl = config.publicBaseUrl.replace(/\/+$/, '');
  const resetUrl = `${baseUrl}/password/reset?t=${issued.rawToken}`;
  const sent = emailService.send({
    template: 'password_reset_request',
    params: { resetUrl, ttlHours },
    recipientEmail: storedAddress,
    recipientMemberId: memberId,
    idempotencyKey: `pwreset:${issued.tokenRowId}`,
    strict: true,
  });
  return sent.status !== 'suppressed';
}

async function requestPasswordReset(email: string): Promise<PasswordResetRequestResult> {
  const normalized = normalizeEmail(email);
  const maxAttempts = readIntConfig('password_reset_rate_limit_max_attempts', 5);
  const windowMinutes = readIntConfig('password_reset_rate_limit_window_minutes', 60);
  const rl = rateLimitHit(`pwreset:${normalized}`, maxAttempts, windowMinutes);
  if (!rl.allowed) {
    return { responseSent: true };
  }
  const row = auth.findAccountForPasswordReset.get(normalized) as
    | (MemberAuthRow & { login_email: string })
    | undefined;
  // No match, or the same request submitted twice within seconds (its reset
  // email is already on its way): either way nothing is issued, and the same
  // token-generation work runs so the response time does not leak which.
  if (!row || accountTokenService.hasFreshQueuedToken(row.id, 'password_reset', 'pwreset:', REPEAT_REQUEST_SECONDS)) {
    burnTokenIssuanceTiming();
    return { responseSent: true };
  }
  // Anti-enumeration contract: the exists-vs-not-exists branches of this
  // method must produce identical responses to the caller. If issuing the token
  // or the outbox enqueue fails (SQLite BUSY, schema mismatch, adapter outage),
  // letting the exception propagate would make the exists branch return 500
  // while the not-exists branch still returns 200 — leaking account existence
  // to any observer of HTTP status codes. Catch the failure here, alert the
  // operator, naming the token when one was issued so its orphan row can be
  // matched to the failure, and still return responseSent so the caller renders
  // the uniform sent page.
  const progress: { tokenRowId?: string } = {};
  try {
    queueResetLink(row.id, row.login_email, progress);
  } catch (err) {
    const tokenRowId = progress.tokenRowId ?? null;
    // Swallow (do not re-throw) to preserve the anti-enumeration contract:
    // the exists/not-exists branches must return identical UX to the caller.
    alertResetMailFailure({
      memberId: row.id,
      reasonText: tokenRowId
        ? 'Password-reset token issued but notification-email enqueue failed; anti-enumeration response preserved.'
        : 'Password-reset token could not be issued, so no email was sent; anti-enumeration response preserved.',
      cause: err,
      metadata: { tokenRowId },
    });
  }
  return { responseSent: true };
}

/** What the reset-link act reads of a member to decide whether it can help them. */
interface ResetLinkTargetRow {
  is_system: number;
  is_deceased: number;
  deleted_at: string | null;
  account_erased: number;
  login_email: string | null;
  email_status: string;
}

/**
 * Whether an administrator may send this member a reset link: someone who can
 * log in, whose mail was stopped by a bounce or a spam report. A member whose
 * mail arrives asks for their own link, and an address an administrator
 * suppressed stays suppressed.
 */
function mayBeSentResetLink(row: ResetLinkTargetRow): boolean {
  return row.is_system === 0 && row.is_deceased === 0 && row.deleted_at === null
    && row.account_erased === 0 && Boolean(row.login_email)
    && (row.email_status === 'bounced' || row.email_status === 'complained');
}

/** The address the reset link goes to, or a refusal for anyone it cannot help. */
function resetLinkAddressOf(memberId: string): string {
  const row = account.findMemberForAdminRecord.get(memberId) as ResetLinkTargetRow | undefined;
  if (!row) throw new NotFoundError('No member with that id.');
  if (!mayBeSentResetLink(row) || !row.login_email) {
    throw new ValidationError('This action could not be applied because it conflicts with the current state.');
  }
  return row.login_email;
}

/**
 * Whether an administrator's link to this member went out seconds ago and is
 * still unused. The member's own request in the same seconds does not count:
 * the provider was still dropping their mail, so that link never reached them.
 */
function resetLinkJustSent(memberId: string): boolean {
  if (!accountTokenService.hasFreshQueuedToken(memberId, 'password_reset', 'pwreset:', REPEAT_REQUEST_SECONDS)) {
    return false;
  }
  const act = 'auth.reset_link_sent';
  const latest = auditEntries.findLatestForEntity.get('member', memberId, act, act) as
    | { occurred_at: string }
    | undefined;
  return latest !== undefined
    && Date.parse(latest.occurred_at) >= Date.now() - REPEAT_REQUEST_SECONDS * 1000;
}

export type SendResetLinkResult =
  /** The provider's block is lifted and the link is on its way. */
  | { status: 'sent' }
  /** Pressed again within seconds of a link that went out: nothing more happened. */
  | { status: 'repeat' }
  /** The provider did not lift its block, so nothing was sent. */
  | { status: 'provider_unreachable' };

/**
 * An administrator sends a password reset link to a member who cannot log in
 * because mail to their address was stopped. The provider's block goes first,
 * because it would drop the link too; the token, the mail and the audit row
 * then land together or not at all.
 *
 * The mark on the address and the lists it paused are left as they are: the
 * member's own use of the link is what proves the address and clears a bounce.
 */
async function sendResetLinkByAdministrator(
  adminMemberId: string, memberId: string,
): Promise<SendResetLinkResult> {
  assertAdministrator(adminMemberId);
  const address = resetLinkAddressOf(memberId);
  if (resetLinkJustSent(memberId)) return { status: 'repeat' };
  if (!(await liftAddressSuppressionByAdministrator(adminMemberId, memberId, address))) {
    return { status: 'provider_unreachable' };
  }
  try {
    return transaction((): SendResetLinkResult => {
      // Asked again after the wait on the provider: an overlapping press may
      // have sent the link, or the member may have recovered on their own.
      if (resetLinkJustSent(memberId)) return { status: 'repeat' };
      if (!queueResetLink(memberId, resetLinkAddressOf(memberId))) {
        throw new Error('password_reset_request template disabled');
      }
      appendAuditEntry({
        actionType: 'auth.reset_link_sent',
        actorType: 'admin',
        actorMemberId: adminMemberId,
        entityType: 'member',
        entityId: memberId,
      });
      return { status: 'sent' };
    });
  } catch (err) {
    if (isServiceError(err)) throw err;
    alertResetMailFailure({
      memberId,
      reasonText: 'The address came off the provider\'s suppression list, but the reset link an administrator asked for could not be issued or queued.',
      cause: err,
    });
    throw new ServiceUnavailableError('The reset link could not be queued.');
  }
}

/**
 * Tells the operator that a password-reset email was not sent. Never throws,
 * because its callers must still give their ordinary answer. A member's
 * failure gets the audit row and the alarm; an unfinished account's gets the
 * alarm alone, and so does a member's when the row itself cannot be written,
 * as when whatever stopped the email is a locked database.
 */
function alertResetMailFailure(failure: {
  memberId: string;
  reasonText: string;
  cause: unknown;
  metadata?: Record<string, unknown>;
}): void {
  const params = {
    actionType: 'auth.password_reset_notification_failed',
    entityType: 'member',
    entityId: failure.memberId,
    reasonText: failure.reasonText,
    cause: failure.cause,
    metadata: failure.metadata,
  };
  try {
    if (isMember(failure.memberId)) {
      recordOperationalError(params);
      return;
    }
  } catch {
    // The alarm below still reports the original failure.
  }
  logOperationalError(params);
}

/** The reset link's lifetime: the one setting both the link's expiry and every
 *  sentence that states it read. */
function resetLinkHours(): number {
  return readIntConfig('password_reset_expiry_hours', 1);
}

/**
 * The page after a reset request. It reads the same whether or not the address
 * has an account (anti-enumeration): the caller supplies only the visitor's own
 * input and any simulated-mail card, and the lifetime comes from the setting.
 */
function getPasswordForgotSentPage(
  content: Omit<PasswordForgotSentContent, 'resetLinkLifetime'>,
): PageViewModel<PasswordForgotSentContent> {
  return {
    seo: { title: 'Reset Your Password', noindex: true },
    page: { sectionKey: '', pageKey: 'password_forgot_sent', title: 'Check Your Email' },
    content: { ...content, resetLinkLifetime: hourPhrase(resetLinkHours()) },
  };
}

/** The reset page refusing a dead link: no form, and the way to a new link. */
function getPasswordResetLinkDeadPage(): PageViewModel<PasswordResetContent> {
  return {
    seo: { title: 'Set a New Password', noindex: true },
    page: { sectionKey: '', pageKey: 'password_reset', title: 'Set a New Password' },
    content: { token: undefined, linkDead: true, resetLinkLifetime: hourPhrase(resetLinkHours()) },
  };
}

/**
 * The reset form, kept on the link the person arrived by: on first opening and
 * after a refused submit they can correct (a password too short or not
 * matching, a failed challenge).
 */
function getPasswordResetFormPage(
  rawToken: string,
  content: Omit<PasswordResetContent, 'token' | 'linkDead' | 'resetLinkLifetime'>,
): PageViewModel<PasswordResetContent> {
  return {
    seo: { title: 'Set a New Password', noindex: true },
    page: { sectionKey: '', pageKey: 'password_reset', title: 'Set a New Password' },
    content: { ...content, token: rawToken, resetLinkLifetime: hourPhrase(resetLinkHours()) },
  };
}

/**
 * The page a reset link opens. The link is checked without spending it, so a
 * link that is unknown, expired or already used is refused here rather than
 * after the person has typed a new password twice. Reads only.
 */
function getPasswordResetPage(
  rawToken: string,
  content: Omit<PasswordResetContent, 'token' | 'linkDead' | 'resetLinkLifetime'>,
): PageViewModel<PasswordResetContent> {
  if (!accountTokenService.peekToken(rawToken, 'password_reset')) {
    return getPasswordResetLinkDeadPage();
  }
  return getPasswordResetFormPage(rawToken, content);
}

/**
 * The reset link was refused when the reset was attempted: unknown, expired,
 * already used, or no longer bound to an account that may reset. A
 * `ValidationError`, so a caller that handles refusals generally still does;
 * its own class lets the reset page tell a dead link from a password the
 * person can correct.
 */
export class ResetLinkRefusedError extends ValidationError {
  constructor() {
    super('This reset link is invalid, expired, or already used.');
    this.name = 'ResetLinkRefusedError';
  }
}

/** A completed reset issues no session, so the caller needs only whose it was. */
export interface PasswordResetCompletionResult {
  memberId: string;
}

async function completePasswordReset(
  rawToken: string,
  newPassword: string,
  confirmPassword: string,
): Promise<PasswordResetCompletionResult> {
  if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    throw new ValidationError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters.`);
  }
  if (newPassword !== confirmPassword) {
    throw new ValidationError('Passwords do not match.');
  }

  // Hash before consuming the token: argon2 (~200ms) is async and must run
  // outside the transaction (no await inside a better-sqlite3 transaction), and
  // hashing first means an interrupted hash never burns the single-use token.
  const newHash = await hashPassword(newPassword);
  const now = new Date().toISOString();

  // Consume the token and write the new password in one transaction. A crash
  // between consume and update would otherwise burn the single-use token
  // without changing the password, locking the member out of the reset.
  const { consumed, member } = transaction(() => {
    const consumed = accountTokenService.consumeToken(rawToken, 'password_reset');
    if (!consumed) {
      throw new ResetLinkRefusedError();
    }

    const member = auth.findAccountToReset.get(consumed.memberId) as
      | { login_email: string | null; password_version: number }
      | undefined;
    if (!member) {
      throw new ResetLinkRefusedError();
    }

    // The row was read inside this same transaction, so the version it carries
    // is the version the write conditions on and cannot have moved underneath.
    // Checked anyway, because the failure it guards against is silent and bad:
    // the token is already spent by the line above, so a write that matched
    // nothing would tell the member their reset succeeded while leaving the old
    // password in place and the single-use link burned.
    const reset = auth.updateMemberPassword.run(
      newHash,
      CURRENT_PASSWORD_HASH_VERSION,
      now,
      now,
      consumed.memberId,
      member.password_version,
    );
    if (reset.changes !== 1) {
      throw new Error(
        'password reset matched no row: password_version moved inside the transaction',
      );
    }

    // Any other link still waiting in the mailbox would undo this reset.
    accountTokenService.cancelUnusedInTx(consumed.memberId, 'password_reset');

    // The reset link was emailed to the account's address, so spending it
    // proves the address as the verification link would: a registrant who
    // never verified is verified here and starts onboarding, and a bounce on
    // the address clears. A spam report is not a bounce and stays.
    markAddressProvenInTx(consumed.memberId, now);
    recoverBouncedAddressInTx(consumed.memberId, now);

    // An unfinished account can reset its password too; only a member's reset
    // is audited. The member is the one who acted: nobody else holds the link.
    if (isMember(consumed.memberId)) {
      appendAuditEntry({
        actionType: 'auth.password_reset',
        actorType: 'member',
        actorMemberId: consumed.memberId,
        entityType: 'member',
        entityId: consumed.memberId,
      });
    }

    return { consumed, member };
  });

  // The page now tells the person to log in with the new password, so a wait
  // earned by guessing at the old one must not refuse it, on any device.
  if (member.login_email) clearLoginAttempts(member.login_email);

  // Confirmation email. Use the strict enqueue + operational-error pattern
  // (mirroring changePassword) so a degraded outbox during a reset leaves an
  // operator signal instead of a silent drop: the "your password was changed"
  // notice is the only out-of-band cue a member gets if the forgot-password
  // flow is abused during an outbox-degradation window. Unlike changePassword,
  // the failure is NOT re-thrown — the reset token is single-use and already
  // consumed, so the caller must still complete the success path (the
  // redirect to the login page); the audit row carries the operator signal.
  // A switched-off template does not throw: the send returns without sending,
  // and the operator is told of that too.
  if (member.login_email) {
    try {
      const sent = emailService.send({
        template: 'password_reset_confirm',
        params: {},
        recipientEmail: member.login_email,
        recipientMemberId: consumed.memberId,
        // Pin to the consumed token row id so re-issue on worker restart
        // between SES-send and outbox-mark-sent collapses to the same row.
        idempotencyKey: `pwresetconfirm:${consumed.tokenRowId}`,
        strict: true,
      });
      if (sent.status === 'suppressed') {
        alertResetMailFailure({
          memberId: consumed.memberId,
          reasonText:
            'Password reset but its confirmation email is suppressed, so the member was not told.',
          cause: 'password_reset_confirm template disabled',
        });
      }
    } catch (err) {
      alertResetMailFailure({
        memberId: consumed.memberId,
        reasonText:
          'Password reset committed but confirmation-email enqueue failed.',
        cause: err,
      });
    }
  }

  return { memberId: consumed.memberId };
}

/**
 * The claim step's view-model: every candidate the member's own evidence
 * reaches and the step may show, strongest first, plus the conflict prompt.
 * Reads only; showing the cards records nothing.
 */
function getLinkHistoryViewForWizard(memberId: string): LinkHistoryContent | null {
  const member = legacyClaim.findClaimingMember.get(memberId) as ClaimingMemberRow | undefined;
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  if (!member || !evidence) return null;

  const candidates = legacyMatchingService
    .shownCandidates(legacyMatchingService.match(evidence))
    .map(cardFor);
  const holdsSomething = member.legacy_member_id !== null || member.historical_person_id !== null;

  return {
    memberSlug: member.slug,
    dashboardHref: `/members/${member.slug}`,
    candidates,
    // Display half only: the record identifiers stay in the service so the
    // card discloses nothing beyond the public handle it already renders.
    conflictPrompt: (() => {
      if (holdsSomething) return null;
      const records = conflictPromptRecords(memberId);
      return records.length > 0 ? { records } : null;
    })(),
    lowConfidenceBanner: !holdsSomething && candidates.length === 0,
  };
}

// ── Auto-link revert ─────────────────────────────────────────────────────────
//
// Reverses a confirmed claim when it is reported incorrect.
// Atomic transaction:
//   1. Clear members.legacy_member_id (the linkage anchor).
//   2. Clear legacy_members.claimed_by_member_id + claimed_at so the legacy
//      account becomes claimable again.
//   3. Clear members.historical_person_id. An upheld dispute always clears it,
//      whichever record the dispute named. Reverting one reported claim clears
//      it only when it came from that claim (its legacy_member_id matches the
//      cleared linkage, or it is a direct record claim held with no legacy
//      link) and keeps a record claimed separately from the account.
//   4. Append a member_tier_grants 'revoke' row with reason_code
//      'legacy.auto_link_reported_incorrect'.
//   5. Append an audit_entries row with action_type 'legacy.auto_link_revert'
//      carrying metadata_json.original_claim_audit_id. This append-only row is
//      the revert's durable trail; the revert deliberately enqueues no admin
//      work-queue task, since the admin is already acting when they revert.
export interface RevertAutoLinkActor {
  actorType: 'member' | 'admin';
  actorMemberId: string;
}

export type RevertAutoLinkResult =
  | { status: 'reverted' }
  | { status: 'already_reverted' }
  | { status: 'not_found' };

// Inner body: the CALLER owns the transaction. Composes plain statements only
// (no nested transaction()), so it can run inside revertAutoLink's wrapper or
// the administrator's dispute revert.
/**
 * `disputeUpheld` says an administrator has upheld a dispute against this
 * member. That finding is about who the member is, not about one link, so every
 * identity link they claimed goes: the old account and the competition record
 * alike, whichever the dispute named and whether or not the archive links the
 * two. Without it the record link clears only where it traces to the legacy
 * account being reverted.
 *
 * `reachDeleted` lets an administrator's undo reach an account inside its
 * deletion grace period, whose records nobody else can claim until they are
 * freed. Every other revert answers `not_found` there. Both administrator paths
 * reach a deceased member whose contact details were cleared.
 */
function revertAutoLinkInTx(
  memberId: string,
  originalClaimAuditId: string,
  actor: RevertAutoLinkActor,
  disputeUpheld = false,
  reachDeleted = false,
): RevertAutoLinkResult {
    const found = disputeUpheld || reachDeleted ? legacyClaim.findClaimingMemberForUndo : legacyClaim.findClaimingMember;
    const member = found.get(memberId) as
      | {
          id: string;
          slug: string | null;
          real_name: string;
          legacy_member_id: string | null;
          historical_person_id: string | null;
          login_email_normalized: string | null;
          email_verified_at: string | null;
          is_hof: number;
          is_bap: number;
          deleted_at?: string | null;
        }
      | undefined;
    if (!member || (member.deleted_at && !reachDeleted)) return { status: 'not_found' as const };
    if (member.legacy_member_id === null && member.historical_person_id === null) {
      return { status: 'already_reverted' as const };
    }

    const legacyMemberId = member.legacy_member_id;
    // The HP back-link always clears on an upheld dispute. Otherwise it clears
    // when it came from the same claim being reverted: transitively via the
    // legacy account's provenance, or as the claim itself for a direct
    // historical-record claim with no legacy link.
    let clearedHp = false;
    if (member.historical_person_id !== null) {
      if (disputeUpheld) {
        clearedHp = true;
      } else if (legacyMemberId === null) {
        clearedHp = true;
      } else {
        const hp = legacyClaim.findHistoricalPersonById.get(member.historical_person_id) as
          | { person_id: string; legacy_member_id: string | null }
          | undefined;
        if (hp && hp.legacy_member_id === legacyMemberId) {
          clearedHp = true;
        }
      }
    }

    const now = new Date().toISOString();

    if (legacyMemberId !== null) {
      legacyMembers.clearMemberLegacyLink.run(now, actor.actorMemberId, memberId);
      legacyMembers.clearClaim.run(legacyMemberId);
    }
    // Un-linking alone would strand the linked records' PII (birth date,
    // address, bio, join date) on the member row. The legacy_members row and
    // the historical record still hold the values the claim merges copied, so
    // pass them in and clear only the fields that still match.
    //
    // The scrub must be handed the values the merges actually wrote, not the
    // raw ones they read: comparing against the raw spelling after a merge
    // stored a normalised one would match nothing. Where both records fed a
    // field, the historical record's value is the one that landed, because
    // curated data outranks the dump. A field gets a value only when a claim on
    // these records recorded filling it; every other field gets null, which
    // matches nothing, so a value the member entered themselves is never
    // cleared even when it equals the old record's. The member stays a member:
    // nothing here reopens onboarding.
    const clearedRecordId = clearedHp ? member.historical_person_id : null;
    // A year the claim replaced goes back first: unlinking the record below
    // drops the set-aside year.
    if (clearedRecordId) {
      legacyMembers.restoreReplacedYear.run(now, actor.actorMemberId, memberId);
    }
    const filled = fieldsTheClaimsFilled(memberId, legacyMemberId, clearedRecordId);
    let clearedFields: string[] = [];
    if (filled.size > 0) {
      const beforeScrub = legacyMembers.findRevertSnapshot.get(memberId) as Record<string, unknown>;
      const legacyRow = legacyMemberId
        ? legacyMembers.findByLegacyMemberId.get(legacyMemberId) as LegacyMemberRow | undefined
        : undefined;
      const record = clearedRecordId
        ? legacyClaim.findHistoricalPersonById.get(clearedRecordId) as
            | HistoricalPersonClaimRow | undefined
        : undefined;
      const claimedLocation = normalizeImportedLocation({
        city: legacyRow?.city ?? null, region: legacyRow?.region ?? null, country: legacyRow?.country ?? null,
      });
      const recordCountry = normalizeImportedLocation({
        city: null, region: null, country: record?.country ?? null,
      }).country;
      const ifFilled = <T>(field: string, value: T | null | undefined): T | null =>
        (filled.has(field) ? value ?? null : null);
      legacyMembers.scrubClaimedLegacyFields.run(
        ifFilled('legacy_user_id', legacyRow?.legacy_user_id),
        ifFilled('legacy_email', legacyRow?.legacy_email),
        ifFilled('bio', legacyRow ? legacyRow.bio ?? '' : null),
        ifFilled('birth_date', legacyRow?.birth_date),
        ifFilled('street_address', legacyRow?.street_address),
        ifFilled('postal_code', legacyRow?.postal_code),
        ifFilled('city', claimedLocation.city),
        ifFilled('region', claimedLocation.region),
        ifFilled('country', recordCountry ?? claimedLocation.country),
        ifFilled('ifpa_join_date', legacyRow?.ifpa_join_date),
        ifFilled(
          'first_competition_year',
          (record ? earliestCompetitionYear(record) : null) ?? legacyRow?.first_competition_year,
        ),
        now,
        actor.actorMemberId,
        memberId,
      );
      const afterScrub = legacyMembers.findRevertSnapshot.get(memberId) as Record<string, unknown>;
      clearedFields = Object.keys(REVERT_FIELD_LABELS).filter((k) => wasEmptied(beforeScrub, afterScrub, k));
    }
    // Marking a member deceased cascades the flag onto the record they hold.
    // When the claim that linked that record is reverted, the record was never
    // theirs, so the cascaded flag goes with the link; otherwise the record's
    // real owner could never claim it. A flag set on the record independently
    // of this member's marking is left alone.
    let clearedCascadedDeceased = false;
    if (clearedHp && member.historical_person_id !== null) {
      const cascade = legacyClaim.findDeceasedCascadeOntoRecord.get(memberId, member.historical_person_id);
      if (cascade) {
        clearedCascadedDeceased =
          legacyClaim.clearDeceasedFlagOnRecord.run(member.historical_person_id).changes > 0;
      }
    }
    if (clearedHp) {
      legacyMembers.clearMemberHistoricalPersonId.run(now, actor.actorMemberId, memberId);
    }
    // A result recorded while the claim stood names both people. Each stays with
    // the one who earned it, or the record's real owner would share it with this
    // member, by link and by name correction, for good.
    const leftWithRecord: string[] = [];
    const leftWithMember: string[] = [];
    if (clearedRecordId) {
      const both = legacyMembers.listResultsCreditingBoth.all(memberId, clearedRecordId) as
        Array<{ id: string; is_members_own: number }>;
      for (const result of both) {
        if (result.is_members_own) {
          legacyMembers.takeRecordOffResult.run(now, actor.actorMemberId, result.id);
          leftWithMember.push(result.id);
        } else {
          legacyMembers.takeMemberOffResult.run(now, actor.actorMemberId, result.id);
          leftWithRecord.push(result.id);
        }
      }
    }

    // The honor flags are a denormalized cache of the claimed record(s). The
    // revert always clears the legacy link, so a HoF/BAP flag survives only if
    // the still-linked historical person carries the honor itself. A surviving
    // but unhonored HP -- an unrelated record claimed alongside the reverted
    // legacy account -- no longer backs the flag, so the honors, and the public
    // badge and tier they confer, must drop with the reverted claim rather than
    // strand on a member who no longer holds them.
    // Decided per honor. The two are independent, so a member can hold one from
    // a still-linked historical record or an administrator's own grant while the
    // other came from the claim being reverted; treating them together would
    // either strand the claimed one or strip the standing one.
    let hpBacksHof = false;
    let hpBacksBap = false;
    if (member.historical_person_id !== null && !clearedHp) {
      const survivingHp = legacyClaim.findHistoricalPersonById.get(member.historical_person_id) as
        | { hof_member: number; bap_member: number }
        | undefined;
      hpBacksHof = Boolean(survivingHp?.hof_member);
      hpBacksBap = Boolean(survivingHp?.bap_member);
    }
    // An honor an administrator granted directly stands on its own ledger row
    // and did not come from the claim, so a revert leaves it alone. Without this
    // an administrator's grant would be stripped as collateral of an unrelated
    // disputed claim.
    // A flag the member does not carry is not something a revert clears, and
    // reporting it as cleared would put a change in the trail that never
    // happened.
    const clearHof = member.is_hof === 1 && !hpBacksHof && !hasHonorGrant(memberId, 'hof');
    const clearBap = member.is_bap === 1 && !hpBacksBap && !hasHonorGrant(memberId, 'bap');
    if (clearHof || clearBap) {
      legacyMembers.clearDerivedHonors.run(
        clearHof ? 1 : 0, clearHof ? 1 : 0,
        clearBap ? 1 : 0, clearBap ? 1 : 0,
        now, actor.actorMemberId, memberId,
      );
    }

    applyAutoLinkRevertGrantInTx({ type: actor.actorType, id: actor.actorMemberId }, memberId, {
      legacy_member_id:        legacyMemberId,
      cleared_hp:              clearedHp,
      original_claim_audit_id: originalClaimAuditId,
    });

    appendAuditEntry({
      actionType:    'legacy.auto_link_revert',
      actorType:     actor.actorType,
      actorMemberId: actor.actorMemberId,
      entityType:    'member',
      entityId:      memberId,
      reasonText:    null,
      metadata: {
        original_claim_audit_id: originalClaimAuditId,
        legacy_member_id:        legacyMemberId,
        cleared_historical_person_id: clearedHp,
        // What was actually cleared, not what the decision was about. The fields
        // go by name alone, because the old account still holds the values; the
        // two honors are decided separately and either can survive alone.
        cleared_fields:          clearedFields,
        cleared_derived_honors:  clearHof || clearBap,
        cleared_derived_hof:     clearHof,
        cleared_derived_bap:     clearBap,
        cleared_cascaded_deceased_flag: clearedCascadedDeceased,
        results_left_with_record: leftWithRecord,
        results_left_with_member: leftWithMember,
      },
    });

    return { status: 'reverted' as const };
}

function revertAutoLink(
  memberId: string,
  originalClaimAuditId: string,
  actor: RevertAutoLinkActor,
): RevertAutoLinkResult {
  return transaction(() => revertAutoLinkInTx(memberId, originalClaimAuditId, actor));
}

export type DisputeRevertResult =
  | { status: 'reverted'; originalClaimAuditId: string | null }
  | { status: 'nothing_to_revert' }
  | { status: 'not_found' };

/**
 * Shared per-admin throttle for work-queue resolution actions, including those
 * AdminWorkQueueService resolves (same bucket key). The admin role never
 * bypasses this throttle.
 */
export function enforceWorkQueueResolveLimit(adminMemberId: string): void {
  const max = readIntConfig('work_queue_resolve_rate_limit_per_hour', 120);
  const rl = rateLimitHit(`work-queue-resolve:${adminMemberId}`, max, 60);
  if (!rl.allowed) {
    throw new RateLimitedError(
      `Too many work-queue operations. Try again in ${waitInMinutes(rl.retryAfterSeconds)}.`,
      rl.retryAfterSeconds,
    );
  }
}

/**
 * Admin dispute resolution: reverts a previously-confirmed claim (wizard
 * candidate confirm, token round-trip, or direct historical-record claim).
 * The claim.revert_applied row lands in the transaction that changes the state;
 * the dispute itself was recorded when the member filed it.
 *
 * The caller names the DISPUTED RECORD, not the member to strip: the holder is
 * derived from whoever currently claims that record. Two administrators' worth
 * of separation is enforced as well, since the requester cannot be the resolver.
 */
function revertClaimForDispute(
  adminMemberId: string,
  workQueueItemId: string,
  target: LinkHelpApproveTarget,
  reason: string,
): DisputeRevertResult {
  enforceWorkQueueResolveLimit(adminMemberId);
  const resolved = resolveDisputeRevert(adminMemberId, workQueueItemId, target, reason);
  if (resolved.status === 'nothing_to_revert') return resolved;
  assertAdministrator(adminMemberId);
  return transaction(() => applyDisputeRevertInTx(adminMemberId, resolved));
}

type ResolvedDisputeRevert = {
  status: 'resolved';
  trimmed: string;
  itemId: string;
  targetMemberId: string;
  originalClaimId: string | null;
  personId: string;
  disputedRecordId: string;
};

// Every check a dispute revert makes, and who and what it reverts. Writes
// nothing, so the confirmation page and the revert itself share it.
function resolveDisputeRevert(
  adminMemberId: string,
  workQueueItemId: string,
  target: LinkHelpApproveTarget,
  reason: string,
): ResolvedDisputeRevert | { status: 'nothing_to_revert' } {
  const trimmed = cleanUserText(reason, 'multi_line', 'reason');
  if (!trimmed) {
    throw new ValidationError('A dispute reason is required.');
  }
  if (trimmed.length > MAX_RESOLVE_REASON) {
    throw new ValidationError(`The dispute reason must be ${MAX_RESOLVE_REASON} characters or fewer.`);
  }
  const legacyId = target.legacyMemberId?.trim() ?? '';
  const personId = target.historicalPersonId?.trim() ?? '';
  if ((legacyId && personId) || (!legacyId && !personId)) {
    throw new ValidationError(
      'Choose the disputed record.',
    );
  }
  const item = loadOpenLinkHelpItem(workQueueItemId);
  const payload = parseDisputeLinkHelpPayload(item.reason_text);
  if (!payload) {
    throw new ValidationError('That queue item is not a conflict dispute.');
  }
  // An administrator may not resolve their own dispute. Any authenticated member
  // can raise one, so without this an administrator manufactures the very item
  // that authorizes the revert.
  if (item.entity_id === adminMemberId) {
    throw new ValidationError(
      'You cannot resolve your own dispute. Another administrator must review it.',
    );
  }
  // The record must be one this dispute is actually ABOUT. Deriving the holder
  // from the record (below) stops the caller naming a member directly, but on
  // its own it still let an administrator name ANY claimed record while holding
  // any open dispute, so the reach was unchanged. The dispute records the
  // conflicting records at filing time; the revert may touch only those.
  const disputedIds = legacyId
    ? payload.disputed_legacy_member_ids
    : payload.disputed_historical_person_ids;
  if (!disputedIds.includes(legacyId || personId)) {
    throw new ValidationError(
      'That record is not one of the records this dispute is about.',
    );
  }
  // The member whose claim is reverted is DERIVED from the disputed record, never
  // supplied by the caller. Taking it from the request body bound the revert to
  // nothing but "some open dispute exists", which let one request strip the claim
  // of a member with no relationship to the dispute at all.
  const targetMemberId = legacyId
    ? ((legacyMembers.findByLegacyMemberId.get(legacyId) as
        | { claimed_by_member_id: string | null }
        | undefined)?.claimed_by_member_id ?? '')
    : ((legacyClaim.findMemberClaimingHp.get(personId) as
        | { id: string }
        | undefined)?.id ?? '');
  if (!targetMemberId) {
    // Nobody holds the disputed record: it was never claimed, or was already
    // reverted. A deceased member who holds it is found here like any other
    // holder, and the revert goes ahead.
    return { status: 'nothing_to_revert' as const };
  }
  // The holder must be the one the dispute was filed against. Binding by record
  // alone lets a still-open second dispute naming the same record strip whoever
  // holds it now -- including the first dispute's filer, freshly linked by an
  // administrator who vetted them. An absent entry refuses, so a dispute filed
  // before this binding is re-filed rather than acted on blind.
  if (payload.disputed_record_holders[legacyId || personId] !== targetMemberId) {
    throw new ValidationError(
      'That record is no longer held by the member this dispute was filed against. '
      + 'Ask the member to file a fresh dispute so it names the current holder.',
    );
  }
  const disputedRecordId = legacyId || personId;
  return {
    status: 'resolved',
    trimmed,
    itemId: item.id,
    targetMemberId,
    originalClaimId: findClaimAuditId(targetMemberId, disputedRecordId),
    personId,
    disputedRecordId,
  };
}

/** The audit row of the claim through which this member took this record. */
function findClaimAuditId(memberId: string, recordId: string): string | null {
  const row = legacyClaim.findClaimAuditForRecord.get(
    memberId, recordId, recordId, recordId, recordId,
  ) as { id: string } | undefined;
  return row?.id ?? null;
}

// The revert's writes, inside the caller's transaction.
function applyDisputeRevertInTx(adminMemberId: string, r: ResolvedDisputeRevert): DisputeRevertResult {
  const reverted = applyClaimRevertInTx(adminMemberId, {
    memberId: r.targetMemberId, claimAuditId: r.originalClaimId, workQueueItemId: r.itemId, reason: r.trimmed,
  });
  if (reverted.status === 'nothing_to_revert') return { status: 'nothing_to_revert' as const };
  return { status: 'reverted' as const, originalClaimAuditId: r.originalClaimId };
}

/**
 * Take back every identity link a member claimed, on an administrator's
 * decision, inside the caller's transaction: an upheld dispute, or a wrong
 * claim an administrator found without one, which also reaches a deleted
 * account not yet erased (`reachDeleted`).
 */
function applyClaimRevertInTx(
  adminMemberId: string,
  r: {
    memberId: string; claimAuditId: string | null; workQueueItemId: string | null; reason: string;
    reachDeleted?: boolean;
  },
): { status: 'reverted'; auditId: string } | { status: 'nothing_to_revert' } {
  // The revert runs before its audit row is written. The database wrapper
  // commits whatever the callback did unless it throws, so appending the row
  // first would leave it committed on the branch below that reverts nothing --
  // one orphan row per resubmitted form, in a ledger that cannot be corrected.
  // A dispute was recorded when it was filed, so it is not again here.
  const held = legacyMembers.findRevertSnapshot.get(r.memberId) as
    | { legacy_member_id: string | null; historical_person_id: string | null }
    | undefined;
  const reverted = revertAutoLinkInTx(
    r.memberId, r.claimAuditId ?? 'unknown', { actorType: 'admin', actorMemberId: adminMemberId }, true,
    r.reachDeleted,
  );
  if (reverted.status === 'not_found') {
    throw new NotFoundError('Member not found.');
  }
  if (reverted.status === 'already_reverted') {
    return { status: 'nothing_to_revert' as const };
  }
  const auditId = appendAuditEntry({
    actionType:    'claim.revert_applied',
    actorType:     'admin',
    actorMemberId: adminMemberId,
    entityType:    'member',
    entityId:      r.memberId,
    reasonText:    r.reason,
    metadata: {
      original_claim_audit_id: r.claimAuditId,
      work_queue_item_id:      r.workQueueItemId,
      // Every link the member held, all of which the revert cleared. The
      // claim row above names only one of them.
      legacy_member_id:        held?.legacy_member_id ?? null,
      historical_person_id:    held?.historical_person_id ?? null,
    },
  });
  return { status: 'reverted' as const, auditId };
}

/** What reverting a member's claims removes from them. */
export interface ClaimRevertEffects {
  removesAccountId: string | null;
  removesRecordName: string | null;
  removesTierGrant: boolean;
  tierBefore: MemberTier;
  tierAfter: MemberTier;
  removesHof: boolean;
  removesBap: boolean;
  clearsRecordDeceasedMark: boolean;
  clearedFields: string[];
  restoresFirstCompetitionYear: boolean;
}

export interface DisputeRevertPreview extends ClaimRevertEffects {
  holder: { memberId: string; displayName: string };
  record: { id: string; name: string };
  reason: string;
}

// The member fields a revert can clear, by column, in the words the
// confirmation page shows.
const REVERT_FIELD_LABELS: Record<string, string> = {
  legacy_user_id: 'Old site username',
  legacy_email: 'Old site email',
  bio: 'Bio',
  birth_date: 'Date of birth',
  street_address: 'Street address',
  postal_code: 'Postal code',
  city: 'City',
  region: 'State or region',
  country: 'Country',
  ifpa_join_date: 'IFPA join date',
  first_competition_year: 'First competition year',
};

/** Whether a member column held a value before a revert and holds none after. */
function wasEmptied(before: Record<string, unknown>, after: Record<string, unknown>, column: string): boolean {
  return before[column] !== null && before[column] !== '' && (after[column] === null || after[column] === '');
}

function recordNameOf(personId: string): string {
  const hp = legacyClaim.findHistoricalPersonById.get(personId) as { person_name?: string } | undefined;
  return hp?.person_name ?? personId;
}

/**
 * What a revert of this member's claims would remove, for the page an
 * administrator confirms before it applies. The revert itself runs inside a
 * transaction that is rolled back and the member's record is compared before
 * and after, so the page lists exactly what the revert does and can never drift
 * from it. Null when there was nothing to revert.
 */
function rehearseClaimRevert(memberId: string, revertInTx: () => { status: string }): ClaimRevertEffects | null {
  // The record the member holds now, whose deceased mark the revert may clear.
  const heldRecordId = (legacyMembers.findRevertSnapshot.get(memberId) as
    | { historical_person_id: string | null } | undefined)?.historical_person_id ?? null;
  const snapshot = () => ({
    member: legacyMembers.findRevertSnapshot.get(memberId) as Record<string, unknown> | undefined,
    tier: (account.findTierStatusById.get(memberId) as { tier_status: MemberTier } | undefined)?.tier_status ?? 'tier0',
    recordDeceased: heldRecordId
      ? (legacyClaim.findHistoricalPersonById.get(heldRecordId) as { is_deceased: number } | undefined)?.is_deceased ?? 0
      : 0,
  });
  const diff = rehearse(() => {
    const before = snapshot();
    const outcome = revertInTx();
    return { before, after: snapshot(), outcome };
  });
  if (diff.outcome.status === 'nothing_to_revert') return null;
  const was = diff.before.member ?? {};
  const now = diff.after.member ?? {};
  const emptied = (k: string) => wasEmptied(was, now, k);
  return {
    removesAccountId: emptied('legacy_member_id') ? String(was['legacy_member_id']) : null,
    removesRecordName: emptied('historical_person_id') ? recordNameOf(String(was['historical_person_id'])) : null,
    removesTierGrant: diff.before.tier !== diff.after.tier,
    tierBefore: diff.before.tier,
    tierAfter: diff.after.tier,
    removesHof: was['is_hof'] === 1 && now['is_hof'] === 0,
    removesBap: was['is_bap'] === 1 && now['is_bap'] === 0,
    clearsRecordDeceasedMark: diff.before.recordDeceased === 1 && diff.after.recordDeceased === 0,
    clearedFields: Object.keys(REVERT_FIELD_LABELS).filter(emptied).map((k) => REVERT_FIELD_LABELS[k]!),
    restoresFirstCompetitionYear: typeof was['claim_replaced_first_competition_year'] === 'number'
      && now['first_competition_year'] === was['claim_replaced_first_competition_year'],
  };
}

/** What upholding a dispute would remove from the member who holds the record. */
function previewClaimDisputeRevert(
  adminMemberId: string,
  workQueueItemId: string,
  target: LinkHelpApproveTarget,
  reason: string,
): DisputeRevertPreview | { status: 'nothing_to_revert' } {
  const resolved = resolveDisputeRevert(adminMemberId, workQueueItemId, target, reason);
  if (resolved.status === 'nothing_to_revert') return resolved;
  const effects = rehearseClaimRevert(
    resolved.targetMemberId, () => applyDisputeRevertInTx(adminMemberId, resolved),
  );
  if (!effects) return { status: 'nothing_to_revert' };
  const holder = legacyClaim.findHolderForAdmin.get(resolved.targetMemberId) as { display_name: string } | undefined;
  return {
    ...effects,
    holder: { memberId: resolved.targetMemberId, displayName: holder?.display_name ?? resolved.targetMemberId },
    record: {
      id: resolved.disputedRecordId,
      name: resolved.personId
        ? recordNameOf(resolved.personId)
        : (legacyMembers.findByLegacyMemberId.get(resolved.disputedRecordId) as LegacyMemberRow | undefined)?.real_name
          ?? resolved.disputedRecordId,
    },
    reason: resolved.trimmed,
  };
}

/** Every check an administrator's undo of a member's claims makes. Writes nothing. */
function resolveClaimUndo(
  adminMemberId: string, memberId: string,
): { displayName: string; claimAuditId: string | null } {
  if (memberId === adminMemberId) {
    throw new ValidationError('You cannot undo a claim on your own account. Another administrator must do it.');
  }
  const row = account.findMemberForAdminRecord.get(memberId) as
    | {
        display_name: string; account_erased: number;
        legacy_member_id: string | null; historical_person_id: string | null;
      }
    | undefined;
  if (!row) throw new NotFoundError('No member with that id.');
  assertNotErased(row);
  const recordId = row.legacy_member_id ?? row.historical_person_id;
  return { displayName: row.display_name, claimAuditId: recordId ? findClaimAuditId(memberId, recordId) : null };
}

/** What undoing this member's claims would remove; null when they hold none. */
function previewClaimUndo(adminMemberId: string, memberId: string, reasonText: string): ClaimRevertEffects | null {
  const { claimAuditId } = resolveClaimUndo(adminMemberId, memberId);
  return rehearseClaimRevert(memberId, () => applyClaimRevertInTx(adminMemberId, {
    memberId, claimAuditId, workQueueItemId: null, reason: reasonText, reachDeleted: true,
  }));
}

export type UndoClaimResult = { status: 'undone' } | { status: 'own_repeat' } | { status: 'already_held' };

/**
 * Undo the claims a member confirmed, when an administrator finds them wrong
 * without anybody having filed a dispute. It removes exactly what an upheld
 * dispute removes: the finding is about who the member is, so every link goes,
 * and each record is free to be claimed or linked again.
 */
function undoClaim(adminMemberId: string, memberId: string, reasonText: string): UndoClaimResult {
  assertAdministrator(adminMemberId);
  const reason = cleanCorrectionReason(reasonText);
  return transaction((): UndoClaimResult => {
    const { displayName, claimAuditId } = resolveClaimUndo(adminMemberId, memberId);
    const honors = () => legacyMembers.findRevertSnapshot.get(memberId) as { is_hof: number; is_bap: number };
    const before = honors();
    const reverted = applyClaimRevertInTx(adminMemberId, {
      memberId, claimAuditId, workQueueItemId: null, reason, reachDeleted: true,
    });
    if (reverted.status === 'nothing_to_revert') {
      const act = 'claim.revert_applied';
      return findStandingOwnAct(adminMemberId, act, act, 'member', memberId)
        ? { status: 'own_repeat' }
        : { status: 'already_held' };
    }
    const after = honors();
    emailService.sendActNotice({
      template: 'claim_undone_by_admin',
      params: {
        memberName:  displayName,
        tier:        getTierStatus(memberId).tier_status,
        lostHof:     before.is_hof === 1 && after.is_hof === 0,
        lostBap:     before.is_bap === 1 && after.is_bap === 0,
        note:        reason,
      },
      memberId,
      actId: reverted.auditId,
    });
    return { status: 'undone' };
  });
}

/**
 * The dispute payload, or null when the item is not a conflict dispute.
 *
 * The disputed-record lists are read defensively: an item filed before this
 * binding existed carries neither list, and an absent list reads as empty,
 * which refuses every revert rather than falling back to the unbounded
 * behaviour the binding replaced.
 */
function parseDisputeLinkHelpPayload(reasonText: string | null): LinkHelpRequestPayload | null {
  if (!reasonText) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(reasonText) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (raw.is_dispute !== true) return null;
  const idList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  const holderMap = (v: unknown): Record<string, string> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === 'string' && val.length > 0) out[k] = val;
    }
    return out;
  };
  return {
    statement:               typeof raw.statement === 'string' ? raw.statement : '',
    is_dispute:              true,
    disputed_legacy_member_ids:     idList(raw.disputed_legacy_member_ids),
    disputed_historical_person_ids: idList(raw.disputed_historical_person_ids),
    disputed_record_holders:        holderMap(raw.disputed_record_holders),
  };
}

export interface ClaimedLegacyIdentity {
  legacyMemberId: string;
  displayName:    string;
  claimedAt:      string | null;
}

function listClaimedLegacyIdentities(memberId: string): ClaimedLegacyIdentity[] {
  const rows = legacyMembers.listClaimedByMember.all(memberId) as Array<{
    legacy_member_id: string;
    display_name: string | null;
    claimed_at: string | null;
  }>;
  return rows.map(r => ({
    legacyMemberId: r.legacy_member_id,
    displayName:    r.display_name ?? 'Unknown',
    claimedAt:      r.claimed_at,
  }));
}

// ---------------------------------------------------------------------------
// Declared anchors — former surnames and old emails the member provides to
// broaden the matching surface for identity linking. Add-only: a declared
// anchor is evidence the claim rests on, so the member cannot withdraw it.
// ---------------------------------------------------------------------------

export interface DeclaredAnchorView {
  id: string;
  anchorType: 'former_surname' | 'old_email';
  anchorTypeLabel: string;
  anchorValue: string;
}

// Declared-anchor changes are enumeration-adjacent (each declared old email
// re-runs candidate matching), so writes are rate-limited per member.
function anchorChangeRateLimit(memberId: string): void {
  const max = readIntConfig('declared_anchor_rate_limit_max_per_member', 10);
  const windowMinutes = readIntConfig('declared_anchor_rate_limit_window_minutes', 60);
  const rl = rateLimitHit(`anchor-change:${memberId}`, max, windowMinutes);
  if (!rl.allowed) {
    throw new RateLimitedError(
      'Too many identity-anchor changes. Please try again later.',
      rl.retryAfterSeconds,
    );
  }
}

/**
 * The form a declared anchor is stored and compared in. A former surname is a
 * name the member typed, so it is cleaned like one; an old address is a
 * matching key and is only case-folded.
 */
function storedAnchorValue(anchorType: 'former_surname' | 'old_email', anchorValue: string): string {
  return anchorType === 'old_email'
    ? anchorValue.trim().toLowerCase()
    : cleanUserText(anchorValue, 'single_line', 'anchorValue');
}

/** Whether the member has already declared this anchor, in its stored form. */
function anchorOnFile(memberId: string, anchorType: 'former_surname' | 'old_email', anchorValue: string): boolean {
  const value = storedAnchorValue(anchorType, anchorValue);
  return (declaredAnchors.listByMember.all(memberId) as Array<{ anchor_type: string; anchor_value: string }>)
    .some((a) => a.anchor_type === anchorType && a.anchor_value === value);
}

function declareAnchor(
  memberId: string,
  anchorType: string,
  anchorValue: string,
  audit: AuditSink = appendAuditEntry,
): void {
  // Input is checked and an anchor already on file recognised before a
  // rate-limit slot is taken, so a refused submit, a double submit or a re-add
  // spends none.
  if (anchorType !== 'former_surname' && anchorType !== 'old_email') {
    throw new ValidationError('Choose whether you are adding a former surname or an old email address.');
  }
  const value = storedAnchorValue(anchorType, anchorValue);
  if (!value) {
    throw new ValidationError('Enter a value to add.');
  }
  // A former surname is a family name, held to the same length.
  if (anchorType === 'former_surname' && value.length > MAX_NAME_PART) {
    throw new ValidationError(`Family name must be ${MAX_NAME_PART} characters or fewer.`);
  }
  // An old email is a matching key only, never mailed, but one that is not an
  // address could never match and would be listed back to the member as if it might.
  if (anchorType === 'old_email' && !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(value)) {
    throw new ValidationError('Enter a complete email address, such as name@example.com.');
  }
  if (anchorOnFile(memberId, anchorType, value)) return;
  anchorChangeRateLimit(memberId);
  try {
    transaction(() => declareAnchorInTx(memberId, anchorType as 'former_surname' | 'old_email', anchorValue, audit));
  } catch (err: unknown) {
    // Adding one already on file (a double submit, a second tab) lands where the
    // first add did: the anchor is there, so the save stands and nothing more is
    // written.
    if (err instanceof Error && 'code' in err && (err as { code: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return;
    }
    throw err;
  }
}

/**
 * Insert one declared anchor and record its addition, inside the caller's
 * transaction. The ledger names the anchor by id and kind, never by value: a
 * former surname or an old address is personal data the ledger must not hold.
 */
function declareAnchorInTx(
  memberId: string,
  anchorType: 'former_surname' | 'old_email',
  anchorValue: string,
  audit: AuditSink = appendAuditEntry,
): string {
  const value = storedAnchorValue(anchorType, anchorValue);
  const id = `mda_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  declaredAnchors.insert.run(id, memberId, memberId, memberId, anchorType, value);
  audit({
    actionType:    'legacy.anchor_declared',
    actorType:     'member',
    actorMemberId: memberId,
    entityType:    'member',
    entityId:      memberId,
    reasonText:    null,
    metadata:      { anchor_id: id, anchor_type: anchorType },
  });
  return id;
}

function listDeclaredAnchors(memberId: string): DeclaredAnchorView[] {
  const rows = declaredAnchors.listByMember.all(memberId) as {
    id: string; anchor_type: string; anchor_value: string;
  }[];
  return rows.map((r) => ({
    id: r.id,
    anchorType: r.anchor_type as 'former_surname' | 'old_email',
    anchorTypeLabel: r.anchor_type === 'old_email' ? 'Old email' : 'Former name',
    anchorValue: r.anchor_value,
  }));
}

// ---------------------------------------------------------------------------
// Member-initiated admin link help request — the recovery path for a member
// whose records never surface as candidates. Structured evidence lands in
// the admin work queue; approval applies the link with admin-vetted
// evidence; rejection records the reason. The payload contract for
// task_type 'member_link_help_request' is owned here.
// ---------------------------------------------------------------------------

export interface LinkHelpRequestInput {
  statement: string;
}

export interface LinkHelpRequestPayload {
  statement: string;
  is_dispute: boolean;
  /**
   * The records this dispute is ABOUT, detected server-side at filing time and
   * never accepted from the browser. The admin revert may strip a claim only on
   * a record named here: without it the revert was bound to nothing but "some
   * open dispute exists", which let one request reach a member with no
   * relationship to the dispute at all. Empty on a non-dispute request, and
   * empty on a dispute whose conflict set went away between render and submit,
   * which fails the revert closed rather than stranding the help request.
   */
  disputed_legacy_member_ids: string[];
  disputed_historical_person_ids: string[];
  /**
   * Who held each named record when the dispute was filed. The record binding
   * alone is by record, not by holder, so once a dispute is upheld and its
   * filer is linked onto the record, a second dispute still naming that record
   * would strip the newly vetted holder -- a member with no relationship to the
   * second grievance. A revert therefore also requires the holder to be the one
   * the dispute was filed against. An absent entry refuses the revert, the same
   * fail-closed direction the record lists take.
   */
  disputed_record_holders: Record<string, string>;
}

export type SubmitLinkHelpRequestResult =
  | { status: 'submitted'; workQueueItemId: string }
  | { status: 'already_open'; workQueueItemId: string };

/** Who holds each detected conflicting record right now, keyed by record id.
 *  A dispute is filed against the holder of the moment; recording them lets the
 *  later revert refuse a record whose holder has since changed. */
function disputedRecordHolders(matches: RegistrationConflictMatch[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of matches) {
    if (m.legacyMemberId) {
      const row = legacyMembers.findByLegacyMemberId.get(m.legacyMemberId) as
        | { claimed_by_member_id: string | null }
        | undefined;
      if (row?.claimed_by_member_id) out[m.legacyMemberId] = row.claimed_by_member_id;
    } else if (m.historicalPersonId) {
      const row = legacyClaim.findMemberClaimingHp.get(m.historicalPersonId) as
        | { id: string }
        | undefined;
      if (row?.id) out[m.historicalPersonId] = row.id;
    }
  }
  return out;
}

function submitLinkHelpRequest(
  memberId: string,
  input: LinkHelpRequestInput,
): SubmitLinkHelpRequestResult {
  // Membership is the gate on this one, not bare authentication, and it is
  // enforced at the route: an administrator answers on a member-only surface, so
  // a request filed by someone still signing up could never be answered. It is
  // not repeated here because reaching the onboarding service from this one
  // would close an import cycle.
  const max = readIntConfig('link_help_request_rate_limit_max_per_member', 3);
  const windowMinutes = readIntConfig('link_help_request_rate_limit_window_minutes', 1440);
  const rl = rateLimitHit(`link-help:${memberId}`, max, windowMinutes);
  if (!rl.allowed) {
    throw new RateLimitedError(
      'Too many help requests. Please wait before submitting another.',
      rl.retryAfterSeconds,
    );
  }

  const statement = cleanUserText(input.statement ?? '', 'multi_line', 'statement');
  if (!statement) {
    throw new ValidationError('Please describe the records you believe are yours.');
  }
  if (statement.length > 2000) {
    throw new ValidationError('Please keep the description under 2000 characters.');
  }
  // One open request per member: a re-submit collapses onto the open item
  // rather than stacking queue rows, so the row already on file has to be read
  // before the replacement payload is built.
  const existing = workQueue.findOpenByEntity.get('member_link_help_request', 'member', memberId) as
    | { id: string }
    | undefined;
  const prior = existing
    ? workQueue.findById.get(existing.id) as { reason_text: string | null } | undefined
    : undefined;
  const priorWasDispute = parseDisputeLinkHelpPayload(prior?.reason_text ?? null) !== null;

  // Whether this is a dispute is read off the records, never off the form: a
  // request is a dispute when someone else already holds a record this member's
  // own anchors reach. The browser never gets to say which record a later admin
  // revert may strip, and the member never has to know to declare it.
  // A record the requester already holds is theirs, not a conflict: listing it
  // would file them as disputing their own record and let an upheld "dispute"
  // strip their own link.
  const requester = legacyClaim.findClaimingMember.get(memberId) as ClaimingMemberRow | undefined;
  const detected = detectRegistrationConflicts(memberId).filter((m) =>
    !(m.legacyMemberId !== null && m.legacyMemberId === requester?.legacy_member_id)
    && !(m.historicalPersonId !== null && m.historicalPersonId === requester?.historical_person_id));
  // A member who has already disputed stays a disputant. Adding detail is not a
  // withdrawal, and treating it as one would blank the record set an
  // administrator's revert is bound to, leaving a dispute that can never be
  // resolved.
  const isDispute = detected.length > 0 || priorWasDispute;
  const disputed = isDispute ? detected : [];
  const payload: LinkHelpRequestPayload = {
    statement,
    is_dispute:              isDispute,
    disputed_legacy_member_ids:     disputed
      .map((m) => m.legacyMemberId).filter((v): v is string => v !== null),
    disputed_historical_person_ids: disputed
      .map((m) => m.historicalPersonId).filter((v): v is string => v !== null),
    disputed_record_holders:        disputedRecordHolders(disputed),
  };
  // Resolving the item overwrites its text, so the audit row names what the
  // dispute was about: the records by id and the claims it contests.
  const disputeOpened = (workQueueItemId: string): AuditAppendInput => ({
    actionType:    'claim.dispute_opened',
    actorType:     'member',
    actorMemberId: memberId,
    entityType:    'member',
    entityId:      memberId,
    reasonText:    null,
    metadata: {
      work_queue_item_id:             workQueueItemId,
      source:                         'contact_form',
      disputed_legacy_member_ids:     payload.disputed_legacy_member_ids,
      disputed_historical_person_ids: payload.disputed_historical_person_ids,
      // One claim can have taken both an old account and its competition record.
      original_claim_audit_ids: [...new Set(Object.entries(payload.disputed_record_holders)
        .map(([recordId, holderId]) => findClaimAuditId(holderId, recordId))
        .filter((v): v is string => v !== null))],
    },
  });

  if (existing) {
    // The newer submission replaces the payload on the row the member already
    // has. Discarding it instead would silently lose whatever they came back to
    // add, and the replacement carries the dispute flag and its record set
    // forward, so nothing an administrator's revert is bound to is dropped.
    const nowIso = new Date().toISOString();
    transaction(() => {
      workQueue.updateOpenPayload.run(JSON.stringify(payload), nowIso, memberId, existing.id);
      // The work-queue row is the record of the request itself. Opening a
      // dispute is the one act the audit log keeps, once, on the transition, so
      // a member re-filing an already-open dispute does not stack another copy.
      if (payload.is_dispute && !priorWasDispute) {
        appendAuditEntry(disputeOpened(existing.id));
      }
    });
    return { status: 'already_open', workQueueItemId: existing.id };
  }

  const result = transaction(() => {
    const { id } = workQueueService.enqueue({
      actorId:       memberId,
      taskType:      'member_link_help_request',
      entityType:    'member',
      entityId:      memberId,
      reasonText:    JSON.stringify(payload),
      detailText:    null,
    });
    // The work-queue row is the record of the request, and carries the member's
    // own words, which stay out of the purge-exempt audit log. Opening a dispute
    // is the one act the log keeps.
    if (payload.is_dispute) appendAuditEntry(disputeOpened(id));
    return { id };
  });
  return { status: 'submitted', workQueueItemId: result.id };
}

function loadOpenLinkHelpItem(workQueueItemId: string): { id: string; entity_id: string; reason_text: string | null } {
  const row = workQueue.findById.get(workQueueItemId) as
    | { id: string; task_type: string; entity_type: string; entity_id: string; status: string; reason_text: string | null }
    | undefined;
  if (!row || row.task_type !== 'member_link_help_request' || row.status !== 'open') {
    throw new NotFoundError('Help request not found or already resolved.');
  }
  // Only a member can file a help request, so its subject is one. A subject
  // who is a prospective member is someone no administrator may act on, so
  // the item answers as one with nobody behind it.
  const subject = account.findContactInfoById.get(row.entity_id) as { is_nameable: 0 | 1 } | undefined;
  if (subject && !subject.is_nameable) {
    throw new NotFoundError('That member no longer exists.');
  }
  return row;
}

export interface LinkHelpApproveTarget {
  legacyMemberId?: string;
  historicalPersonId?: string;
}

/** The two records an approval is about to bind, before anything is written. */
export interface LinkHelpApprovalPreview {
  workQueueItemId: string;
  member: { memberId: string; displayName: string; realName: string; birthDate: string | null };
  target: {
    kindLabel: string;
    recordId: string;
    /** The name on the record, which is the thing a mistyped id gets wrong. */
    recordName: string;
    facts: string[];
  };
  /** Which of the two ids the confirmation must carry back. */
  legacyMemberId: string | null;
  historicalPersonId: string | null;
}

/**
 * What an approval is about to do, read before anything is written.
 *
 * The approve form takes an opaque id typed by hand. Every other consequential
 * administrative write on a person shows the record first and writes on confirm;
 * this one bound a member account to whatever id was typed, so a mistyped
 * character linked the wrong person silently and the administrator saw nothing
 * about whose record it was.
 *
 * Runs the same refusals the apply path runs, so the confirmation never offers
 * a step that will then be refused. An old account and a competition record tied
 * to each other are bound together whichever is chosen, so the facts name the
 * other one whenever the approval would newly bind it.
 */
function previewLinkHelpApproval(
  adminMemberId: string,
  workQueueItemId: string,
  target: LinkHelpApproveTarget,
): LinkHelpApprovalPreview {
  // The item first: once it is closed, that is the answer whatever was chosen.
  const item = loadOpenLinkHelpItem(workQueueItemId);
  const legacyId = target.legacyMemberId?.trim() ?? '';
  const personId = target.historicalPersonId?.trim() ?? '';
  if ((legacyId && personId) || (!legacyId && !personId)) {
    throw new ValidationError(
      'Choose one thing to link: an old footbag.org account or a past player\'s results.',
    );
  }
  if (item.entity_id === adminMemberId) {
    throw new ValidationError(
      'You cannot approve your own help request. Another administrator must review it.',
    );
  }
  const member = legacyClaim.findClaimingMember.get(item.entity_id) as
    | { id: string; real_name: string; birth_date: string | null;
        legacy_member_id: string | null; historical_person_id: string | null }
    | undefined;
  const memberContact = account.findContactInfoById.get(item.entity_id) as
    | { display_name: string }
    | undefined;
  if (!member) throw new NotFoundError('That member no longer exists.');
  // The refusals the apply step makes about the member and the record the link
  // would also bind, checked here so the confirmation never offers a link that
  // will then be refused.
  const refuseLinkedRecord = (linkedPersonId: string | null): void => {
    if (!linkedPersonId) return;
    const linked = legacyClaim.findHistoricalPersonById.get(linkedPersonId) as
      | { is_deceased: number } | undefined;
    if (linked?.is_deceased) {
      throw new ValidationError(
        'The competition record this link would also bind is marked deceased, so it cannot be linked here.',
      );
    }
    if (member.historical_person_id && member.historical_person_id !== linkedPersonId) {
      throw new ValidationError(
        'This member already holds a different competition record, so this link cannot be applied.',
      );
    }
  };

  const shared = {
    workQueueItemId,
    member: {
      memberId:    item.entity_id,
      displayName: memberContact?.display_name ?? member.real_name,
      realName:    member.real_name,
      birthDate:   member.birth_date,
    },
  };

  if (legacyId) {
    const row = legacyMembers.findByLegacyMemberId.get(legacyId) as
      | {
        legacy_member_id: string; real_name: string | null; display_name: string | null;
        birth_date: string | null; city: string | null; region: string | null; country: string | null;
        first_competition_year: number | null; claimed_by_member_id: string | null;
      }
      | undefined;
    // A ValidationError, not a not-found: the id came from the approve form, so
    // an unknown one is a correction to make there rather than a missing page.
    if (!row) throw new ValidationError('Search for the account by name and choose it.');
    if (member.legacy_member_id) {
      throw new ValidationError('This member already holds an old footbag.org account, so this link cannot be applied.');
    }
    if (row.claimed_by_member_id) {
      throw new ValidationError(
        'Another member already holds that old footbag.org account, so it cannot be linked here.',
      );
    }
    const backLinked = legacyClaim.findHistoricalPersonByLegacyId.get(row.legacy_member_id) as
      | { person_id: string; person_name: string } | undefined;
    refuseLinkedRecord(backLinked?.person_id ?? null);
    return {
      ...shared,
      target: {
        kindLabel:  'Old footbag.org account',
        recordId:   row.legacy_member_id,
        recordName: row.display_name ?? row.real_name ?? row.legacy_member_id,
        facts: [
          row.real_name && row.real_name !== row.display_name ? row.real_name : null,
          [row.city, row.region, row.country].filter(Boolean).join(', ') || null,
          row.first_competition_year ? `First competed ${row.first_competition_year}` : null,
          row.birth_date ? `Date of birth on the account: ${row.birth_date}` : null,
          backLinked && member.historical_person_id !== backLinked.person_id
            ? `Also links the competition record: ${backLinked.person_name} (${backLinked.person_id})`
            : null,
        ].filter((f): f is string => Boolean(f)),
      },
      legacyMemberId:     row.legacy_member_id,
      historicalPersonId: null,
    };
  }

  const person = legacyClaim.findHistoricalPersonById.get(personId) as
    | { person_id: string; person_name: string; country: string | null; first_year: number | null;
        legacy_member_id: string | null }
    | undefined;
  if (!person) throw new ValidationError('Search for the past player by name and choose them.');
  if (member.historical_person_id) {
    throw new ValidationError(
      'This member already has past results linked, so this link cannot be applied.',
    );
  }
  refuseLinkedRecord(person.person_id);
  // Any holder whose record still stands, which includes a deceased member and
  // an honoree: both keep the link through their erasure, and treating either
  // record as free is exactly how it would be handed to somebody else.
  const holder = legacyClaim.findMemberClaimingHp.get(personId) as { id: string } | undefined;
  if (holder) {
    throw new ValidationError(
      'Those past results are already linked to another member, so they cannot be linked here.',
    );
  }
  let alsoLinksAccount: string | null = null;
  if (person.legacy_member_id) {
    if (member.legacy_member_id && member.legacy_member_id !== person.legacy_member_id) {
      throw new ValidationError(
        'Those past results belong to a different old footbag.org account than the one this member holds.',
      );
    }
    const tied = legacyMembers.findByLegacyMemberId.get(person.legacy_member_id) as
      | { claimed_by_member_id: string | null; display_name: string | null; real_name: string | null }
      | undefined;
    if (tied?.claimed_by_member_id && tied.claimed_by_member_id !== member.id) {
      throw new ValidationError(
        'The old footbag.org account those past results belong to is held by another member.',
      );
    }
    if (tied && !tied.claimed_by_member_id && !member.legacy_member_id) {
      const accountName = tied.display_name ?? tied.real_name ?? person.legacy_member_id;
      alsoLinksAccount = `Also links the old account: ${accountName} (${person.legacy_member_id})`;
    }
  }
  return {
    ...shared,
    target: {
      kindLabel:  'Past results',
      recordId:   person.person_id,
      recordName: person.person_name,
      facts: [
        person.country,
        person.first_year ? `First competed ${person.first_year}` : null,
        alsoLinksAccount,
      ].filter((f): f is string => Boolean(f)),
    },
    legacyMemberId:     null,
    historicalPersonId: person.person_id,
  };
}

/**
 * What the member's own evidence said about a record an administrator links,
 * for the claim's audit row: the matching's evidence block, or a plain mark
 * that their evidence did not reach it and the link rests on the administrator.
 */
function appliedLinkEvidence(memberId: string, target: ClaimTarget): Record<string, unknown> {
  const evidence = legacyMatchingService.readMemberEvidence(memberId);
  const result = evidence ? legacyMatchingService.match(evidence) : null;
  const candidate = result?.candidates.find((c) => holdsTarget(c, target));
  if (!evidence || !result || !candidate) return { reached: false };
  return legacyMatchingService.auditEvidence(
    candidate, evidence, legacyMatchingService.shownCandidates(result), { written: 'admin_vetted_evidence' },
  );
}

/** A decided link-help request, and whether the member's reply was queued. */
export interface LinkHelpDecisionResult {
  status: 'approved' | 'rejected';
  memberNotified: boolean;
}

/**
 * Admin approval: applies the link with admin-vetted evidence and resolves
 * the queue item, atomically. The target is exactly one of a legacy account
 * or a historical-person record; both reuse the member-path claim
 * transactions, so the field-level merge and tier-grant rules are identical
 * to a wizard claim. The claim gates (already linked, target claimed by
 * another) throw the same errors as the member path; the queue row stays
 * open on failure so the admin can correct the target.
 */
function approveLinkHelpRequest(
  adminMemberId: string,
  workQueueItemId: string,
  target: LinkHelpApproveTarget,
): LinkHelpDecisionResult {
  enforceWorkQueueResolveLimit(adminMemberId);
  const legacyId = target.legacyMemberId?.trim() ?? '';
  const personId = target.historicalPersonId?.trim() ?? '';
  if ((legacyId && personId) || (!legacyId && !personId)) {
    throw new ValidationError(
      'Choose one thing to link: an old footbag.org account or a past player\'s results.',
    );
  }
  const item = loadOpenLinkHelpItem(workQueueItemId);
  // An administrator may not approve their own help request. This path links
  // with 'admin_vetted_evidence', which skips the surname gate on the grounds
  // that an administrator checked the identity against the record; that
  // reasoning holds only when the approver and the requester are different
  // people. An administrator cannot approve their own request.
  if (item.entity_id === adminMemberId) {
    throw new ValidationError(
      'You cannot approve your own help request. Another administrator must review it.',
    );
  }
  const now = new Date().toISOString();
  let memberNotified = false;
  transaction(() => {
    // The administrator applying the link is the actor on every row the claim
    // writes; the member is its subject.
    const actor: ClaimActor = { type: 'admin', id: adminMemberId };
    const evidence = appliedLinkEvidence(item.entity_id, {
      accountId: legacyId || null, recordId: personId || null,
    });
    if (legacyId) {
      claimLegacyAccountInTx(item.entity_id, legacyId, 'admin_vetted_evidence', actor, evidence);
    } else {
      claimHistoricalPersonInTx(item.entity_id, personId, 'admin_vetted_evidence', actor, evidence);
    }
    workQueue.resolve.run(
      now, adminMemberId, 'approved',
      legacyId
        ? `Approved: linked to legacy account ${legacyId}.`
        : `Approved: linked to historical person ${personId}.`,
      now, adminMemberId, workQueueItemId,
    );
    const auditId = appendAuditEntry({
      actionType:    'support.help_request_approved',
      actorType:     'admin',
      actorMemberId: adminMemberId,
      entityType:    'member',
      entityId:      item.entity_id,
      reasonText:    null,
      // The member's submitted payload stays out of the ledger. It carries their
      // identity statement in their own words, which can name an old address or
      // anyone they think will vouch for them, and this same transaction
      // overwrites the work-queue row that held the purgeable copy -- so
      // recording it here would leave the ledger holding the only copy of
      // personal data that erasure can never reach, and rendering it on the
      // audit page and in its exports. The ids below reconstruct what was
      // decided without it.
      metadata: {
        work_queue_item_id: workQueueItemId,
        ...(legacyId
          ? { legacy_member_id: legacyId }
          : { historical_person_id: personId }),
        evidence_strength:  'admin_vetted_evidence',
      },
    });
    memberNotified = notifyLinkHelpResolved({
      memberId:        item.entity_id,
      auditId,
      displayDecision: 'your records are now linked',
      note:            'Sign in and you will find them on your profile.',
    });
  });
  return { status: 'approved', memberNotified };
}

/**
 * Tell the member their identity-link request was answered.
 *
 * Submitting the contact form promises a reply, and every other category keeps
 * that promise when an administrator resolves it. This is the one category
 * answered by applying a link rather than by writing back, so without this the
 * member is told to expect an answer and hears nothing, whether their records
 * were linked or the request was refused.
 *
 * Queued inside the resolve's transaction, so the decision and its reply
 * commit together. Returns whether the reply was queued.
 */
function notifyLinkHelpResolved(input: {
  memberId: string;
  auditId: string;
  displayDecision: string;
  note: string;
}): boolean {
  const member = account.findContactInfoById.get(input.memberId) as
    | { display_name: string }
    | undefined;
  if (!member) return false;
  return emailService.sendActNotice({
    template: 'link_help_request_resolution',
    params: {
      memberName:      member.display_name,
      displayDecision: input.displayDecision,
      note:            input.note,
    },
    memberId: input.memberId,
    actId:    input.auditId,
  });
}

function rejectLinkHelpRequest(
  adminMemberId: string,
  workQueueItemId: string,
  reason: string,
): LinkHelpDecisionResult {
  // Nobody settles a dispute they raised, by upholding it or by closing it. An
  // ordinary request of their own an administrator may still withdraw.
  const item = loadOpenLinkHelpItem(workQueueItemId);
  if (item.entity_id === adminMemberId && parseDisputeLinkHelpPayload(item.reason_text)) {
    throw new ValidationError(
      'You cannot resolve your own dispute. Another administrator must review it.',
    );
  }
  enforceWorkQueueResolveLimit(adminMemberId);
  const trimmed = cleanUserText(reason, 'multi_line', 'reason');
  if (!trimmed) {
    throw new ValidationError('A rejection reason is required.');
  }
  if (trimmed.length > MAX_RESOLVE_REASON) {
    throw new ValidationError(`The rejection reason must be ${MAX_RESOLVE_REASON} characters or fewer.`);
  }
  const now = new Date().toISOString();
  let memberNotified = false;
  transaction(() => {
    workQueue.resolve.run(
      now, adminMemberId, 'rejected',
      `Rejected: ${trimmed}`,
      now, adminMemberId, workQueueItemId,
    );
    const auditId = appendAuditEntry({
      actionType:    'support.help_request_rejected',
      actorType:     'admin',
      actorMemberId: adminMemberId,
      entityType:    'member',
      entityId:      item.entity_id,
      // The rejection reason is the administrator's own account of the decision,
      // which the story requires the ledger to carry. The member's submitted
      // payload is not: see the approval path above for why it stays out.
      reasonText:    trimmed,
      metadata: {
        work_queue_item_id: workQueueItemId,
      },
    });
    // The administrator's reason travels, the way the contact-request resolution
    // reply already carries its note: a refusal a member cannot see the reason for
    // leaves them with no way to answer it.
    memberNotified = notifyLinkHelpResolved({
      memberId:        item.entity_id,
      auditId,
      displayDecision: 'no link was applied',
      note:            trimmed,
    });
  });
  return { status: 'rejected', memberNotified };
}

/** The member names an administrator correction may rewrite. */
export interface MemberNameCorrection {
  givenNames:  string;
  familyName:  string;
  displayName: string;
}

export type CorrectMemberNamesResult =
  | { status: 'corrected'; changedFields: readonly string[] }
  | { status: 'unchanged' };

const MAX_CORRECTION_REASON = 500;

/**
 * An administrator's reason as the audit row will hold it, or a refusal. For
 * undoing a claim and replacing a login email, which take something from the
 * member. A name or profile URL correction takes an optional one.
 */
function cleanCorrectionReason(raw: string): string {
  const reason = cleanUserText(raw, 'single_line', 'reason');
  if (!reason) throw new ValidationError('Enter the reason for this correction.');
  if (reason.length > MAX_CORRECTION_REASON) {
    throw new ValidationError(`The reason must be ${MAX_CORRECTION_REASON} characters or fewer.`);
  }
  return reason;
}

/** The member row a name correction resolves and validates against. */
function readNamesForCorrection(memberId: string): {
  family_name: string | null;
  given_names: string | null;
  real_name: string;
  display_name: string;
  is_system: number;
  historical_person_id: string | null;
} {
  const row = account.findMemberForAdminRecord.get(memberId) as
    | {
        family_name: string | null;
        given_names: string | null;
        real_name: string;
        display_name: string;
        is_system: number;
        historical_person_id: string | null;
        account_erased: number;
      }
    | undefined;
  if (!row) throw new NotFoundError('No member with that id.');
  assertNotErased(row);
  return row;
}

/**
 * Refuse to write personal data onto an account whose personal data has been
 * erased.
 *
 * The row is an anonymized stub by then, and the erasure ledger records that it
 * was cleared. Writing a fresh legal name onto it would put personal data back
 * on a record that exists precisely to no longer carry any, and the audit row
 * for the correction would then hold that name permanently, since the ledger is
 * immutable and erasure cannot reach it. The erasure ledger decides: a deceased
 * member whose contact details alone were cleared can still be corrected.
 */
function assertNotErased(row: { account_erased: number }): void {
  if (row.account_erased === 1) {
    throw new ConflictError(
      "This account's personal data has been erased, so it cannot be corrected.",
    );
  }
}

/**
 * Run a proposed correction's names through the rules and hand back what would
 * be recorded, writing nothing.
 *
 * The confirmation an administrator reads is produced from this, so the names
 * shown on it are the names the commit will write, and an illegal name is
 * refused before the administrator is asked to confirm anything.
 */
function previewMemberNames(
  memberId: string,
  input: MemberNameCorrection,
): MemberNames & { recordLines: Array<{ label: string; before: string; after: string }> } {
  const row = readNamesForCorrection(memberId);
  const names = normalizeMemberNames(input.givenNames, input.familyName, input.displayName);
  validateMemberNames(names, { isPlatformAccount: row.is_system === 1 });
  return {
    ...names,
    recordLines: memberRenameLines(resolveMemberRename(
      { memberId, personId: row.historical_person_id }, row.display_name, names.displayName,
    )),
  };
}

/**
 * Rewrite a member's recorded legal name and display name on an
 * administrator's correction.
 *
 * The corrected names run the same rules a name runs at registration, through
 * the same function, so a correction cannot take a name registration would
 * refuse. The platform's own account is held to all of them but the
 * reserved-word rule, which exists to refuse a name claiming a position its
 * holder does not hold and which that account does hold.
 *
 * The profile slug is untouched, so the member's public address, their
 * provenance tags and their galleries all stay as they are; a profile URL
 * correction is a separate request.
 *
 * The audit row records each changed name before and after, alongside the
 * administrator, the member and any reason given, because an administrator's
 * correction of someone else's record is reviewable and reversible only if the
 * trail says what the name actually was. The surface that reads it is
 * admin-only. The ledger is immutable, so a name recorded here outlives an
 * account erasure that clears it everywhere else.
 *
 * One person has one name: the competition record the member holds takes the
 * corrected display name, never the private legal name, and the results and
 * records that carried the old name follow (personRename), in the same
 * transaction. A record that already differs is brought into line even when no
 * name on the account changes.
 *
 * A correction that changes nothing writes nothing, rather than recording a
 * change that did not happen.
 */
function correctMemberNames(
  actorId: string,
  memberId: string,
  input: MemberNameCorrection,
  reasonText: string | null,
): CorrectMemberNamesResult {
  assertAdministrator(actorId);
  const row = readNamesForCorrection(memberId);
  const reason = optionalReason(reasonText, MAX_CORRECTION_REASON);

  const names = normalizeMemberNames(input.givenNames, input.familyName, input.displayName);
  validateMemberNames(names, { isPlatformAccount: row.is_system === 1 });

  // The three names an administrator supplies, and the legal name assembled from
  // them. The legal name is recorded too because an account can hold one its
  // name parts do not spell, so the trail alone would not show what it was.
  const before: Record<string, string> = {};
  const after:  Record<string, string> = {};
  const noteChange = (field: string, was: string, now: string): void => {
    if (was === now) return;
    before[field] = was;
    after[field]  = now;
  };
  noteChange('given_names',  row.given_names ?? '', names.givenNames);
  noteChange('family_name',  row.family_name ?? '', names.familyName);
  noteChange('display_name', row.display_name,      names.displayName);
  noteChange('real_name',    row.real_name ?? '',   names.realName);

  const accountChanged = Object.keys(after).length > 0;
  const rename = resolveMemberRename(
    { memberId, personId: row.historical_person_id }, row.display_name, names.displayName,
  );
  if (rename.record) noteChange('record_name', rename.record.oldName, rename.record.newName);

  const changedFields = Object.keys(after);
  if (changedFields.length === 0) return { status: 'unchanged' as const };

  const now = new Date().toISOString();
  transaction(() => {
    if (accountChanged) {
      account.updateMemberNames.run(
        names.familyName || null,
        names.givenNames || null,
        names.realName,
        names.displayName,
        names.displayName.toLowerCase(),
        now,
        actorId,
        memberId,
      );
    }
    applyMemberRenameInTx(rename, actorId, now);
    const correctionAuditId = appendAuditEntry({
      actionType:    'member.name_corrected',
      actorType:     'admin',
      actorMemberId: actorId,
      entityType:    'member',
      entityId:      memberId,
      reasonText:    reason,
      metadata:      { fields: changedFields, before, after, ...memberRenameAudit(rename) },
    });
    // Without the values: the recorded name is what a member is identified by,
    // so a correction to it is the case where the address on file is most
    // likely to be wrong too.
    notifyRecordCorrected(
      memberId, names.displayName,
      accountChanged ? 'the name' : 'the name of the competition record',
      reason, correctionAuditId,
    );
  });
  return { status: 'corrected' as const, changedFields };
}

/**
 * Tell a member an administrator corrected their record, inside the
 * correction's transaction. Carries what changed and any reason given, never
 * the values: the address on file may be exactly what was wrong.
 */
function notifyRecordCorrected(
  memberId: string, displayName: string, whatChanged: string, reason: string | null, correctionAuditId: string,
): void {
  emailService.sendActNotice({
    template: 'member_record_corrected',
    params:   { memberName: displayName, whatChanged, note: reason },
    memberId,
    actId:    correctionAuditId,
  });
}

/**
 * Run a proposed profile URL through the rules and hand back the normalized
 * form, writing nothing.
 *
 * The confirmation an administrator reads is produced from this, so an address
 * the rules refuse is refused before they are asked to confirm it, the same way
 * the name correction behaves.
 */
function previewMemberSlug(
  memberId: string, requestedSlug: string,
): { slug: string; tagLines: Array<{ label: string; before: string; after: string }> } {
  const { slug, playerTagMove } = resolveSlugCorrection(memberId, requestedSlug);
  return { slug, tagLines: playerTagMoveLines(playerTagMove) };
}

const SLUG_TAKEN = 'Another member already holds that profile URL.';

/** Every check a profile-URL correction makes, and what it carries. Writes nothing. */
function resolveSlugCorrection(memberId: string, requestedSlug: string): {
  before: string | null;
  slug: string;
  displayName: string;
  playerTagMove: PlayerTagMove | null;
} {
  const row = account.findMemberForAdminRecord.get(memberId) as
    | {
        slug: string | null; display_name: string; is_system: number; account_erased: number;
        historical_person_id: string | null;
      }
    | undefined;
  if (!row) throw new NotFoundError('No member with that id.');
  assertNotErased(row);

  // Folded by the one rule, so the preview shows the URL that will be stored.
  if (!requestedSlug.trim()) throw new ValidationError('Enter the new profile URL.');
  const slugCheck = checkTypedSlug(requestedSlug.trim(), 'profile');
  if (!slugCheck.ok) throw new ValidationError(slugCheck.message);
  const slug = slugCheck.slug;
  const shaped = { before: row.slug, slug, displayName: row.display_name };
  if (slug === row.slug) return { ...shaped, playerTagMove: null };

  const parts = account.findNamePartsById.get(memberId) as
    | { family_name: string | null; given_names: string | null; real_name: string | null }
    | undefined;
  validateSlug(
    slug,
    memberSurnameKey({
      family_name: parts?.family_name ?? null,
      given_names: parts?.given_names ?? null,
      real_name:   parts?.real_name ?? '',
    }),
    { isPlatformAccount: row.is_system === 1 },
  );
  // Asked before the hashtag, whose media would otherwise be named as what is in
  // the way when the address itself belongs to the member they credit.
  if (registration.checkSlugExists.get(slug)) throw new ConflictError(SLUG_TAKEN);
  return {
    ...shaped,
    playerTagMove: resolveMemberTagMove({ slug: row.slug, personId: row.historical_person_id }, slug),
  };
}

export type CorrectMemberSlugResult =
  | { status: 'corrected'; before: string; after: string; mediaTagsMoved: number }
  | { status: 'unchanged' };

const UPLOADER_TAG_PREFIX = '#by_';

/**
 * Move a member's profile URL on an administrator's correction.
 *
 * The new URL runs the same rules registration applies, through the same
 * function, so a correction cannot take an address registration would refuse.
 *
 * A slug is not just a column. The member's uploader tag is `#by_<slug>`, every
 * upload of theirs carries it, and their galleries key their criteria on it. The
 * tag is therefore renamed in place, keeping its id: every media and gallery row
 * references the tag by id, so all of them follow that one write. The copy of
 * the tag text that `media_tags` keeps for display is refreshed alongside it. The
 * hashtag crediting them as a player, `#player_<slug>`, moves the same way
 * (personRename), so media featuring them still credit them.
 *
 * Gallery identifiers keep the spelling they were created with. They were fixed
 * when each gallery was made, three tables reference them, and re-keying would
 * break both those references and any address built from them. A gallery id is
 * an identifier rather than a name, and it still resolves.
 *
 * The old profile URL stops resolving and nothing redirects from it. That is a
 * real consequence for a member who has shared the old one, which is why the
 * surface says so before the correction is made.
 */
function correctMemberSlug(
  actorId: string,
  memberId: string,
  requestedSlug: string,
  reasonText: string | null,
): CorrectMemberSlugResult {
  assertAdministrator(actorId);
  const reason = optionalReason(reasonText, MAX_CORRECTION_REASON);
  const { slug, displayName, playerTagMove, ...current } = resolveSlugCorrection(memberId, requestedSlug);
  if (slug === current.before) return { status: 'unchanged' as const };

  const before = current.before ?? '';
  const now = new Date().toISOString();

  try {
    return transaction(() => {
      account.updateMemberSlug.run(slug, now, actorId, memberId);

      const renamed = `${UPLOADER_TAG_PREFIX}${slug}`;
      // An uploader tag for the requested address can already exist, left behind
      // by an erased account whose media survives. Renaming onto it would
      // collide, and the collision would surface as though another member held
      // the profile URL, which is a different and untrue thing to tell an
      // administrator. Say what is actually in the way.
      const occupied = account.findUploaderTag.get(renamed) as { id: string } | undefined;
      if (occupied) {
        throw new ConflictError(
          'An uploader hashtag for that profile URL already exists, left by an account that has since '
          + 'been erased. Choose a different profile URL.',
        );
      }

      let mediaTagsMoved = 0;
      const tag = account.findUploaderTag.get(`${UPLOADER_TAG_PREFIX}${before}`) as
        | { id: string; tag_normalized: string }
        | undefined;
      if (tag) {
        account.renameUploaderTag.run(renamed, renamed, now, actorId, tag.id);
        mediaTagsMoved = account.refreshMediaTagDisplay.run(renamed, now, actorId, tag.id).changes;
      }
      const playerMediaTagsMoved = playerTagMove ? applyPlayerTagMoveInTx(playerTagMove, actorId, now) : 0;

      const correctionAuditId = appendAuditEntry({
        actionType:    'member.slug_corrected',
        actorType:     'admin',
        actorMemberId: actorId,
        entityType:    'member',
        entityId:      memberId,
        reasonText:    reason,
        metadata: {
          before,
          after: slug,
          uploader_tag_moved: Boolean(tag),
          media_tags_moved: mediaTagsMoved,
          player_tag_moved: Boolean(playerTagMove),
          player_media_tags_moved: playerMediaTagsMoved,
        },
      });

      // The consequence is named because it is the one the member bears: every
      // link they have already shared to the old address stops resolving the
      // moment this lands, and nothing redirects from it.
      notifyRecordCorrected(
        memberId, displayName,
        'your profile address (links you have already shared to the old one no longer work)',
        reason,
        correctionAuditId,
      );
      return { status: 'corrected' as const, before, after: slug, mediaTagsMoved };
    });
  } catch (err) {
    // The uploader-tag collision is caught inside the transaction and reported
    // for what it is, so the only unique constraint that can reach here is the
    // profile URL's own.
    if (isUniqueConstraintError(err)) throw new ConflictError(SLUG_TAKEN);
    throw err;
  }
}

/** A complete email address, or a refusal beside its field. The browser checks
 *  the shape only where it is the browser, so the server is what keeps an
 *  account nobody can reach from being stored. */
function assertCompleteEmail(address: string, field: string): void {
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(address)) {
    const message = 'Enter a complete email address, for example name@example.com.';
    throw new ValidationError(message, { fieldErrors: { [field]: message } });
  }
}

/** Every check a login-email replacement makes. Writes nothing. */
function resolveLoginEmailChange(
  adminMemberId: string, memberId: string, requestedEmail: string,
): { displayName: string; before: string | null; after: string; unchanged: boolean } {
  // Whoever controls the address controls the account, so an administrator never
  // moves their own: a stolen administrator session would otherwise keep it.
  if (memberId === adminMemberId) {
    throw new ValidationError('You cannot change your own login email. Another administrator must do it.');
  }
  const row = account.findMemberForAdminRecord.get(memberId) as
    | {
        display_name: string; login_email: string | null; is_system: number; is_deceased: number;
        deleted_at: string | null; account_erased: number;
      }
    | undefined;
  if (!row) throw new NotFoundError('No member with that id.');
  assertNotErased(row);
  if (row.is_system === 1) throw new ValidationError("The platform's own account has no login email to change.");
  if (row.is_deceased === 1) {
    throw new ValidationError('This member is marked deceased, so nobody can log in to the account.');
  }
  if (row.deleted_at) throw new ValidationError('This account is deleted, so nobody can log in to it.');

  const after = requestedEmail.trim();
  assertCompleteEmail(after, 'login_email');
  const normalized = normalizeEmail(after);
  if (row.login_email && normalizeEmail(row.login_email) === normalized) {
    return { displayName: row.display_name, before: row.login_email, after: row.login_email, unchanged: true };
  }
  const refuse = (message: string): never => {
    throw new ValidationError(message, { fieldErrors: { login_email: message } });
  };
  if (memberDiscipline.findBarredHash.get(barredEmailHash(normalized))) {
    refuse('This email address belongs to a membership the IFPA board ended, so it cannot be used.');
  }
  if (registration.checkEmailExists.get(normalized)) refuse(LOGIN_EMAIL_TAKEN);
  return { displayName: row.display_name, before: row.login_email, after, unchanged: false };
}

const LOGIN_EMAIL_TAKEN = 'Another account already uses this email address.';

export type ReplaceLoginEmailResult =
  | { status: 'replaced' } | { status: 'own_repeat' } | { status: 'already_held' }
  /** The provider did not lift its block on the new address, so nothing changed. */
  | { status: 'provider_unreachable' };

/**
 * Replace a member's login email at once, for a member who has lost the old
 * mailbox and so could never answer a link sent to it. The administrator has
 * confirmed who is asking; the member then proves the new mailbox by the
 * password reset sent there.
 *
 * Everything the old address could still open closes in the same transaction:
 * the version bump ends every session, and the unused reset and verification
 * links stop working. Lists a bounce at the old address paused resume, because
 * the new one has not bounced. Both addresses are told, so a member who never
 * asked finds out at the one they still read.
 *
 * The mail provider's own block on the new address, if it holds one, is lifted
 * once every check passes and before anything is written, because the member's
 * only way back in is a link mailed there.
 *
 * The audit row holds neither address, by the log's privacy rule; the notice to
 * the old address is what tells its holder.
 */
async function replaceLoginEmail(
  adminMemberId: string, memberId: string, requestedEmail: string, reasonText: string,
): Promise<ReplaceLoginEmailResult> {
  assertAdministrator(adminMemberId);
  const reason = cleanCorrectionReason(reasonText);
  const checked = resolveLoginEmailChange(adminMemberId, memberId, requestedEmail);
  if (!checked.unchanged
    && !(await liftAddressSuppressionByAdministrator(adminMemberId, memberId, checked.after))) {
    return { status: 'provider_unreachable' };
  }
  try {
    return transaction((): ReplaceLoginEmailResult => {
      // Checked again: the account or the address may have moved while the
      // provider was being asked.
      const change = resolveLoginEmailChange(adminMemberId, memberId, requestedEmail);
      if (change.unchanged) {
        const act = 'member.login_email_replaced';
        return findStandingOwnAct(adminMemberId, act, act, 'member', memberId)
          ? { status: 'own_repeat' }
          : { status: 'already_held' };
      }
      const now = new Date().toISOString();
      account.updateLoginEmail.run(change.after, normalizeEmail(change.after), now, adminMemberId, memberId);
      mailingListSubscriptions.restoreBouncedForMember.run(now, now, adminMemberId, memberId);
      accountTokenService.cancelUnusedInTx(memberId, 'password_reset');
      accountTokenService.cancelUnusedInTx(memberId, 'email_verify');
      const auditId = appendAuditEntry({
        actionType:    'member.login_email_replaced',
        actorType:     'admin',
        actorMemberId: adminMemberId,
        entityType:    'member',
        entityId:      memberId,
        reasonText:    reason,
      });
      for (const formerAddress of [undefined, ...(change.before ? [change.before] : [])]) {
        emailService.sendActNotice({
          template: 'login_email_changed',
          params:   { memberName: change.displayName },
          memberId,
          actId:    auditId,
          formerAddress,
        });
      }
      return { status: 'replaced' };
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) throw new ConflictError(LOGIN_EMAIL_TAKEN);
    throw err;
  }
}

/**
 * Whether the human-challenge token from an entry form passes, checked before
 * the form's own service call reads anything. The answer depends only on the
 * token, never on whether an account exists, so an entry form may refuse on it
 * up front without opening an enumeration path.
 *
 * Throws ServiceUnavailableError when the verifier cannot answer (its secret
 * unreadable, the provider down): the check fails closed, so the form is
 * refused with a retry-later answer rather than let through or told its
 * challenge failed.
 */
async function verifyHumanChallenge(token: string, remoteIp?: string): Promise<boolean> {
  const result = await getCaptchaAdapter().verify(token, remoteIp);
  if (result.outcome === 'unavailable') {
    throw new ServiceUnavailableError(
      'Human verification is temporarily unavailable. Please try again in a few minutes.',
    );
  }
  return result.outcome === 'passed';
}

export const identityAccessService = { verifyHumanChallenge, attemptLogin, registerMember, getCheckEmailPage, getVerifyResultPage, claimLegacyAccount, lookupHistoricalPersonForClaim, claimHistoricalPerson, claimHistoricalPersonInTx, claimCandidateInTx, claimWithFormerSurnameInTx, recordClaimRefused, recordClaimStepAnswered, changePassword, verifyEmailByToken, wasVerifiedByToken, resendVerifyEmail, requestAddressRecovery, requestPasswordReset, getPasswordForgotSentPage, getPasswordResetPage, getPasswordResetFormPage, getPasswordResetLinkDeadPage, completePasswordReset, recognisesResetRepeat, getLinkHistoryViewForWizard, revertAutoLink, revertClaimForDispute, previewClaimDisputeRevert, listClaimedLegacyIdentities, declareAnchor, listDeclaredAnchors, submitLinkHelpRequest, approveLinkHelpRequest, rejectLinkHelpRequest, enforceHistoricalPersonClaimLimit, getClaimEvidenceForMember, getLinkCandidatesForAdmin, previewLinkHelpApproval, previewMemberNames, correctMemberNames, previewMemberSlug, correctMemberSlug, previewClaimUndo, undoClaim, previewLoginEmail: resolveLoginEmailChange, replaceLoginEmail, mayBeSentResetLink, sendResetLinkByAdministrator };
