/**
 * Permanent test-scaffolding builder: a generic real-flow claim journey.
 *
 * Builds a claimed account for ANY real migrated legacy record by driving the
 * REAL application use-cases in order against the loaded real dataset (never
 * seeded): register → recover the verify link from the stub-SES outbox → verify
 * (which activates the account) → personal details → link that legacy record by
 * its id, as an administrator applies a vetted link → confirm any pending club
 * membership the legacy link surfaces → volunteer to co-lead each joined club
 * where the account is eligible. The claim grants whatever tier the record earns
 * (Hall-of-Fame or paid history), so co-lead eligibility follows the real data.
 *
 * Parameterized by legacy_member_id and nothing else, and carries no person-specific
 * literal: the account registers under the record's own name (read at build time from
 * the legacy record and its canonical historical person, never hardcoded), so its
 * profile slug is derived from that name exactly as a genuine registration derives it
 * and claiming lands on the real person's profile. Only the login address is synthetic (a test-persona address, never a
 * real mailbox) and it is only the account's login email, never an identity key — the
 * journey links the legacy record by its id, not by an email match, so no real mailbox
 * and no real personal email is involved.
 *
 * Member media (avatar, galleries) is deliberately out of scope: uploaded test
 * media is not migrated real data, and that upload path is covered synthetically
 * by the end-to-end journey spec and by the seeded media personas. What this
 * builder proves is that the REAL migrated data — the honors, results, historical
 * person, and club affiliations the record carries — renders and behaves once a
 * member claims it.
 *
 * Admin role: this builder never grants admin. The account registers through the
 * real path, so admin is conferred only by the dev/staging register-allowlist
 * bootstrap, and only when the operator's own allowlist lists the synthetic login
 * address. Admin is incidental to the builder, whose point is the real claim and
 * onboarding journey.
 *
 * Not idempotent: the caller guarantees the account does not already exist (the
 * build-claim route checks first by the record's claim state). Part of src/testkit/
 * and excluded from the production image by the env-gated mount plus the build-
 * time strip.
 */
import { db } from '../db/db';
import { identityAccessService } from '../services/identityAccessService';
import { simulatedEmailService } from '../services/simulatedEmailService';
import { memberService } from '../services/memberService';
import { memberOnboardingService } from '../services/memberOnboardingService';
import { legacyMatchingRules } from '../services/legacyMatchingService';
import { clubService } from '../services/clubService';
import { TEST_PERSONA_BIO_PREFIX } from './personaFactory';
import { REAL_CLAIM_PASSWORD, realClaimEmail } from './realClaimLogin';

const bioFor = (): string =>
  `${TEST_PERSONA_BIO_PREFIX} This account is built by the real register, verify, ` +
  'claim, and onboarding flows against a real migrated footbag.org record rather ' +
  'than a seeded fixture, so the team can verify that migrated real-world data ' +
  'renders and behaves correctly across the site.';

/**
 * A target this builder will not act on, as distinct from an internal fault.
 * The two are worth separating because the caller can do something about a bad
 * target and nothing about a fault: the route turns a refusal into a status and
 * a message naming the record, so an operator who asked for an unusable record
 * is told which one and why instead of reading a server failure.
 */
export type RealClaimRefusalKind = 'no_record' | 'no_usable_name' | 'no_proof';

export class RealClaimRefusedError extends Error {
  constructor(readonly kind: RealClaimRefusalKind, message: string) {
    super(message);
    this.name = 'RealClaimRefusedError';
  }
}

export interface BuildRealClaimResult {
  memberId: string;
  slug: string;
  legacyMemberId: string;
  claimedLegacy: boolean;
  coLedClubIds: string[];
}

export async function buildRealClaimJourney(legacyMemberId: string): Promise<BuildRealClaimResult> {
  const id = String(legacyMemberId).trim();
  if (!id) throw new Error('buildRealClaimJourney: a non-empty legacy_member_id is required.');

  // The target must be a real, unclaimed legacy record. Refuse a missing id (no
  // such record loaded) or an already-claimed one (claiming it again would fail
  // partway and leave a half-built account).
  //
  // The record's name comes from whichever source the loaded dataset carries, in
  // the same order the application itself resolves a legacy record's name. A
  // dataset built from the legacy member export fills real_name; a mirror-derived
  // one leaves that column NULL and carries the person's name on the canonical
  // historical-person row and the mirror roster row instead. Consulting all three
  // keeps the journey working on either dataset.
  const record = db
    .prepare(`
      SELECT
        COALESCE(
          NULLIF(TRIM(lm.real_name), ''),
          NULLIF(TRIM(hp.person_name), ''),
          NULLIF(TRIM(lm.display_name), '')
        )                       AS record_name,
        lm.legacy_email         AS legacy_email,
        lm.birth_date           AS birth_date,
        lm.claimed_by_member_id AS claimed_by_member_id
      FROM legacy_members AS lm
      LEFT JOIN historical_persons AS hp
        ON hp.legacy_member_id = lm.legacy_member_id
      WHERE lm.legacy_member_id = ?
    `)
    .get(id) as {
      record_name: string | null; legacy_email: string | null;
      birth_date: string | null; claimed_by_member_id: string | null;
    } | undefined;
  if (!record) {
    throw new RealClaimRefusedError(
      'no_record',
      `buildRealClaimJourney: no legacy_members row for id ${id}; the journey needs a loaded real dataset with a claimable record.`,
    );
  }
  if (record.claimed_by_member_id != null) {
    throw new Error(`buildRealClaimJourney: legacy record ${id} is already claimed; choose an unclaimed record.`);
  }

  // Register under the record's own name, so registration derives the profile
  // slug from that name the way it does for a real member (dave_leberknight from
  // "Dave Leberknight") and claiming lands on the real person's profile. A record
  // with no registration-valid name (a bare collision stub) cannot register, so
  // refuse it with a clear error rather than a cryptic downstream validation throw.
  const realName = (record.record_name ?? '').trim();
  if (realName.split(/\s+/).filter(Boolean).length < 2 || /\d/.test(realName)) {
    throw new RealClaimRefusedError(
      'no_usable_name',
      `buildRealClaimJourney: legacy record ${id} carries no registration-valid name (${JSON.stringify(record.record_name)}); choose a record that carries a full name.`,
    );
  }
  // Every old account needs a matching email address or date of birth. The old
  // address proves it where the account holds one; otherwise the registrant
  // gives the account's own date of birth. An account with neither is refused
  // before anything is written, because nobody could claim it.
  const provingBirthDate = !record.legacy_email && record.birth_date
    && !legacyMatchingRules.isPlaceholderBirthDate(record.birth_date)
    ? record.birth_date : null;
  if (!record.legacy_email && !provingBirthDate) {
    throw new RealClaimRefusedError(
      'no_proof',
      `buildRealClaimJourney: legacy record ${id} carries no email address and no usable date of birth, so it cannot be claimed; choose another record.`,
    );
  }
  const email = realClaimEmail(id);

  // 1. Register through the real path. No slug is supplied, so registration derives
  //    the profile slug from the real name the way a real member's registration does.
  await identityAccessService.registerMember(
    email, REAL_CLAIM_PASSWORD, REAL_CLAIM_PASSWORD,
    realName.split(/\s+/).slice(0, -1).join(' '),
    realName.split(/\s+/).slice(-1)[0] ?? '',
    realName, '127.0.0.1', true,
  );

  // 2. Recover the verify link from the stub-SES outbox, draining it first.
  await simulatedEmailService.drainCapturedMail();
  const preview = await simulatedEmailService.getEmailPreview({
    urlPathPrefix: '/verify',
    recipientEmail: email,
  });
  const verifyUrl = preview?.messages[0]?.firstUrl ?? null;
  if (!verifyUrl) throw new Error('buildRealClaimJourney: no verify link found in the simulated email outbox');
  const token = new URL(verifyUrl).searchParams.get('t');
  if (!token) throw new Error(`buildRealClaimJourney: could not parse verify token from ${verifyUrl}`);

  // 3. Verify, which activates the account and resolves the member.
  const verified = await identityAccessService.verifyEmailByToken(token);
  if (!verified) throw new Error('buildRealClaimJourney: verify token did not resolve a member');
  const memberId = verified.memberId;

  // The profile slug registration derived from the real name. Read it back rather
  // than recompute it, so it always matches what registration actually stored
  // (including any uniqueness suffix on a duplicate name).
  const memberRow = db
    .prepare('SELECT slug FROM members WHERE id = ?')
    .get(memberId) as { slug: string } | undefined;
  if (!memberRow) throw new Error(`buildRealClaimJourney: no members row for verified member ${memberId}`);
  const slug = memberRow.slug;

  // 4. Personal details first, as the wizard orders the steps, through the entry
  //    the wizard's submit route calls, with the values its form offers: a US
  //    state picked from the list, as the most common registrant answers it. The
  //    values are synthetic and obviously test (the claimed record's own migrated
  //    data is what the crawl verifies, not these); the city carries the
  //    obviously-synthetic signal, and the country has to be a real one because
  //    the location rules hold a changed country to the canonical set. The date
  //    of birth is synthetic too, unless it is what proves the old account.
  const [year, month, day] = (provingBirthDate ?? '2008-08-08').split('-').map((part) => String(Number(part)));
  const details = memberOnboardingService.processPersonalDetailsSubmit(
    memberId, 'Testville', 'US-OR', 'United States',
    { day: day!, month: month!, year: year! }, 'undisclosed', '2000', true,
  );
  if (details.kind === 'validation_error') {
    throw new Error(`buildRealClaimJourney: personal details refused: ${details.message}`);
  }

  // 5. Claim the real legacy record through the claim step, as a person does:
  //    the registrant carries the record's own name, and where the account holds
  //    an old address it is declared first so the account is corroborated. The
  //    claim is held, not written, until onboarding completes, and the held
  //    claim is what surfaces the record's club cards below.
  if (record.legacy_email) {
    memberOnboardingService.processAddAnchor(memberId, 'old_email', record.legacy_email);
  }
  const claimed = memberOnboardingService.processClaimCandidate(
    memberId, { accountId: id, recordId: null }, '127.0.0.1', false,
  );
  // Only an advance means the claim is held; anything else, a step bounce
  // included, would leave the journey walking a member who claimed nothing.
  if (claimed.kind !== 'advance') {
    throw new Error(`buildRealClaimJourney: the claim step did not take account ${id}: ${claimed.kind}`);
  }

  // 6. Answer every club card the held claim surfaces, one at a time, through
  //    the wizard's own submit: Yes to each membership and leadership card, and
  //    the first club of a grouped card. A club the old site never made real is
  //    created when onboarding completes; where its country groups by state and
  //    the old site recorded none, the card asks for one, and the journey answers
  //    with the first offered. A record with no cards ends on the no-club answer.
  //    Answering the last card, or the no-club answer, completes onboarding,
  //    which writes the claim and every club answer in one transaction.
  const MAX_CARDS = 25;
  for (let answered = 0; ; answered += 1) {
    const card = memberOnboardingService.listWizardCardsForMember(memberId)[0];
    if (!card) break;
    if (answered === MAX_CARDS) {
      throw new Error(`buildRealClaimJourney: account ${id} still shows club cards after ${MAX_CARDS} answers`);
    }
    const body: Record<string, unknown> = card.kind === 'disambiguation'
      ? {
        kind: 'disambiguation',
        allCandidateIds: card.clubs.map((c) => c.candidateId),
        selectedCandidateIds: [card.clubs[0]!.candidateId],
      }
      : card.kind === 'leadership'
        ? { kind: 'leadership', candidateId: card.candidateId, userDecision: 'confirm', activitySignal: 'active' }
        : {
          kind: 'membership', candidateId: card.candidateId, userDecision: 'confirm', activitySignal: 'active',
          clubRegion: card.needsRegion ? (card.regionOptions[0]?.value ?? '') : '',
        };
    const answer = await memberOnboardingService.processClubAffiliationsSubmit(memberId, body);
    if (answer.kind === 'validation_error') {
      throw new Error(`buildRealClaimJourney: answering club card ${card.kind} was refused: ${answer.message}`);
    }
  }
  if (memberOnboardingService.getTaskState(memberId, 'club_affiliations') !== 'completed') {
    memberOnboardingService.processNoClubsAnswer(memberId);
  }
  // Completion applies the held claim; one it dropped would leave a member
  // linked to nothing, and every surface the journey exists to walk empty.
  const linked = db
    .prepare('SELECT legacy_member_id FROM members WHERE id = ?')
    .get(memberId) as { legacy_member_id: string | null } | undefined;
  if (linked?.legacy_member_id !== id) {
    throw new Error(`buildRealClaimJourney: completing onboarding did not link account ${id}`);
  }

  // 7. Author the About through the real edit-profile use case so the profile
  //    carries the test-persona disclaimer, and re-affirm the public detail
  //    fields set above so the two writes never drift.
  await memberService.updateOwnProfile(slug, {
    bio: bioFor(),
    city: 'Testville',
    region: 'US-OR',
    country: 'United States',
    phone: '',
    whatsapp: '',
    emailVisibility: 'members',
    phoneVisible: '0',
    whatsappVisible: '0',
    searchable: '1',
    firstCompetitionYear: '2000',
    birthDay: '8',
    birthMonth: '8',
    birthYear: '2008',
    showCompetitiveResults: '1',
    showFirstCompetitionYear: '1',
    showGender: '0',
    gender: 'undisclosed',
    links: [],
  });

  // 8. Volunteer to co-lead each joined club, where the account's earned tier
  //    makes it eligible. Best-effort by design: a record whose claim earned no
  //    Tier-1 benefits, or that joined no club, simply co-leads nothing.
  const coLedClubIds: string[] = [];
  const joinedClubs = db
    .prepare('SELECT club_id FROM member_club_affiliations WHERE member_id = ?')
    .all(memberId) as { club_id: string }[];
  for (const { club_id } of joinedClubs) {
    const result = clubService.volunteerToCoLeadClub(memberId, club_id);
    if (result.branch === 'volunteered' || result.branch === 'already_coleader') {
      coLedClubIds.push(club_id);
    }
  }

  return { memberId, slug, legacyMemberId: id, claimedLegacy: true, coLedClubIds };
}

/**
 * Resolve the member who has claimed a real record, building the claim account on
 * first use. If the record is already claimed, returns the existing claimant with no
 * rebuild, so a repeat build-claim hit is safe; otherwise it runs the full journey.
 */
export async function ensureRealClaimMember(legacyMemberId: string): Promise<{ memberId: string }> {
  const id = String(legacyMemberId).trim();
  if (!id) throw new Error('ensureRealClaimMember: a non-empty legacy_member_id is required.');
  const record = db
    .prepare('SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?')
    .get(id) as { claimed_by_member_id: string | null } | undefined;
  if (!record) {
    throw new RealClaimRefusedError(
      'no_record',
      `ensureRealClaimMember: no legacy_members row for id ${id}; load the real dataset first.`,
    );
  }
  if (record.claimed_by_member_id != null) {
    return { memberId: record.claimed_by_member_id };
  }
  const built = await buildRealClaimJourney(id);
  return { memberId: built.memberId };
}
