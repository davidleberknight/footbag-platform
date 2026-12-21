/**
 * Integration tests for the historical-person direct claim flow (scenarios D
 * and E of the identity model). Covers:
 *   GET  /history/:personId/claim          — confirm page + eligibility gates
 *   POST /history/:personId/claim/confirm  — execute claim, with surname
 *                                            reconciliation and transitive
 *                                            legacy_members claim when HP
 *                                            has a legacy_member_id back-link.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

import {
  insertMember,
  insertLegacyMember,
  insertHistoricalPerson,
  insertOnboardingTask,
  insertErasureLog,
  insertMemberDeclaredAnchor,
  insertGivenNameVariant,
  createTestSessionJwt,
  completeOnboarding,
} from '../fixtures/factories';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';
import { normalizeAntiEnumerationBody } from '../fixtures/normalizeAntiEnumerationBody';

const { dbPath } = setTestEnv('4195');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: typeof import('../../src/app').createApp;

let testDb: BetterSqlite3.Database;

// Member real-names use "Mockingbird" surname so the surname-reconciliation
// checks against HPs carrying the same surname pass.
const CLAIMER_ID   = 'hpc-claimer';
const CLAIMER_SLUG = 'hpc_claimer';
const CLAIMER_NAME = 'David Mockingbird';

const OTHER_ID     = 'hpc-other';
const OTHER_SLUG   = 'hpc_other';
const OTHER_NAME   = 'Unrelated Smith';

// Three cases below have this prospective member attempt a different blocked
// claim. A prospective member's refused claims are held on their own claim-step
// row until onboarding completes, never written to the ledger early, so each case
// reads the one held refusal naming its own record and checks the ledger has none.
function heldRefusal(memberId: string, recordId: string): Record<string, unknown> {
  const task = testDb.prepare(
    `SELECT answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'legacy_claim'`,
  ).get(memberId) as { answer_json: string | null } | undefined;
  const held = JSON.parse(task?.answer_json ?? '{}') as {
    audit?: Array<{ actionType: string; metadata?: Record<string, unknown> }>;
  };
  const matches = (held.audit ?? []).filter(
    (e) => e.actionType === 'claim.refused' && e.metadata?.record_id === recordId,
  );
  expect(matches, `one held refusal for ${recordId}`).toHaveLength(1);
  const ledger = testDb.prepare(
    `SELECT COUNT(*) AS c FROM audit_entries WHERE action_type = 'claim.refused' AND actor_member_id = ?`,
  ).get(memberId) as { c: number };
  expect(ledger.c, 'a prospective member has no refused-claim row in the ledger').toBe(0);
  return matches[0].metadata ?? {};
}

const NO_LONGER_AVAILABLE = 'This record is no longer available to claim.';

// HP with no legacy_member_id back-link (scenario D).
const HP_NO_LEGACY = 'hp-d-scenario-001';

// HP with legacy_member_id back-link, legacy_members row is unclaimed (scenario E).
const HP_WITH_LM   = 'hp-e-scenario-001';
const LM_FOR_HP_E  = 'LM-E-001';

// Already-claimed-by-another HP, for adversarial testing.
const HP_TAKEN     = 'hp-taken-001';
const HP_TAKEN_OWNER_ID = 'hpc-takenowner';

// HP with a legacy_member that has been claimed by someone else.
const HP_LM_TAKEN  = 'hp-lm-taken-001';
const LM_TAKEN     = 'LM-TAKEN-001';
const LM_TAKEN_OWNER_ID = 'hpc-lmtakenowner';

// HP marked deceased: not self-claimable even on a surname match.
const HP_DECEASED  = 'hp-deceased-001';

function claimerCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: CLAIMER_ID })}`;
}
function otherCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OTHER_ID })}`;
}

// A claimant is still a prospective member when they confirm, so the claim is
// held on their own claim-step row and nothing shared changes: no link, no
// claimed marker on the old account, no tier grant and no claim audit row.
// Anything landing here early would hand a prospective member another
// person's record and honors before they ever finished joining.
function expectClaimHeldNotLanded(memberId: string, personId: string, legacyId: string | null): void {
  const member = testDb.prepare(
    'SELECT historical_person_id, legacy_member_id FROM members WHERE id = ?',
  ).get(memberId) as { historical_person_id: string | null; legacy_member_id: string | null };
  expect(member.historical_person_id).toBeNull();
  expect(member.legacy_member_id).toBeNull();
  if (legacyId !== null) {
    const lm = testDb.prepare('SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?')
      .get(legacyId) as { claimed_by_member_id: string | null };
    expect(lm.claimed_by_member_id).toBeNull();
  }
  const grants = testDb.prepare(
    `SELECT COUNT(*) AS c FROM member_tier_grants WHERE member_id = ? AND reason_code = 'legacy.claim_tier_grant'`,
  ).get(memberId) as { c: number };
  expect(grants.c).toBe(0);
  const claimAudits = testDb.prepare(
    `SELECT COUNT(*) AS c FROM audit_entries WHERE actor_member_id = ? AND action_type LIKE 'claim.%'
        AND action_type <> 'claim.refused'`,
  ).get(memberId) as { c: number };
  expect(claimAudits.c).toBe(0);
  const task = testDb.prepare(
    `SELECT state, answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'legacy_claim'`,
  ).get(memberId) as { state: string; answer_json: string | null };
  expect(task.state).toBe('completed');
  expect(JSON.parse(task.answer_json ?? 'null')?.claim?.target?.recordId).toBe(personId);
}

// The club step is the last onboarding answer for these claimants. Answering
// it through the wizard completes onboarding, which is the moment a held
// claim is written.
async function finishOnboarding(cookie: string): Promise<void> {
  const res = await request(createApp())
    .post('/register/wizard/club_affiliations/none')
    .set('Cookie', cookie).type('form').send({});
  expect(res.status).toBe(303);
}

beforeAll(async () => {
  testDb = createTestDb(dbPath);
  insertMember(testDb, { id: CLAIMER_ID, slug: CLAIMER_SLUG,
    real_name: CLAIMER_NAME, display_name: CLAIMER_NAME,
    login_email: 'hpc-claimer@example.com', city: null, region: null, country: null,
    birth_date: '1980-01-01', onboarding: 'none' });
  insertMember(testDb, { id: OTHER_ID, slug: OTHER_SLUG,
    real_name: OTHER_NAME, display_name: OTHER_NAME,
    login_email: 'hpc-other@example.com',
    birth_date: '1980-03-09', onboarding: 'none' });
  // The direct claim surface runs only after personal details are on file, and
  // stays open until legacy_claim is also resolved. These claimants have personal
  // details completed but have not yet resolved legacy_claim, so the surface is open.
  insertOnboardingTask(testDb, CLAIMER_ID, 'personal_details', 'completed');
  insertOnboardingTask(testDb, OTHER_ID, 'personal_details', 'completed');

  // Scenario D: HP-only, no legacy_member.
  insertHistoricalPerson(testDb, {
    person_id: HP_NO_LEGACY,
    person_name: 'David Mockingbird',
    legacy_member_id: null,
    country: 'NZ',
    hof_member: 1,
    hof_induction_year: 2005,
    bap_member: 0,
    first_year: 1988,
  });

  // Scenario E: HP + legacy_member both exist but not linked to a member yet.
  insertLegacyMember(testDb, {
    legacy_member_id: LM_FOR_HP_E,
    real_name: 'David Mockingbird', display_name: 'David Mockingbird',
    city: 'Wellington', region: null, country: null,
    is_hof: 0, is_bap: 0, legacy_email: 'e@oldsite.test',
  });
  insertHistoricalPerson(testDb, {
    person_id: HP_WITH_LM,
    person_name: 'David Mockingbird',
    legacy_member_id: LM_FOR_HP_E,
    country: 'NZ',
    hof_member: 1, hof_induction_year: 2005,
    bap_member: 1,
    first_year: 1988,
  });

  // HP already owned by a different member (partial UNIQUE will block re-claim).
  insertMember(testDb, { id: HP_TAKEN_OWNER_ID, slug: 'hpc_takenowner',
    real_name: 'David Mockingbird', display_name: 'David Mockingbird',
    login_email: 'hpc-takenowner@example.com' });
  insertHistoricalPerson(testDb, {
    person_id: HP_TAKEN,
    person_name: 'David Mockingbird',
    legacy_member_id: null,
    country: 'NZ',
    hof_member: 0, bap_member: 0,
  });
  testDb.prepare(
    `UPDATE members SET historical_person_id = ?, updated_at = '2025-01-01T00:00:00.000Z', updated_by = 'test', version = version + 1 WHERE id = ?`,
  ).run(HP_TAKEN, HP_TAKEN_OWNER_ID);

  // HP whose legacy_member is already claimed by someone else.
  insertLegacyMember(testDb, {
    legacy_member_id: LM_TAKEN,
    real_name: 'David Mockingbird', display_name: 'David Mockingbird',
  });
  insertMember(testDb, { id: LM_TAKEN_OWNER_ID, slug: 'hpc_lmtakenowner',
    real_name: 'David Mockingbird', display_name: 'David Mockingbird',
    login_email: 'hpc-lmtakenowner@example.com',
    legacy_member_id: LM_TAKEN,
  });
  testDb.prepare(
    `UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = '2025-01-01T00:00:00.000Z', version = version + 1 WHERE legacy_member_id = ?`,
  ).run(LM_TAKEN_OWNER_ID, LM_TAKEN);
  insertHistoricalPerson(testDb, {
    person_id: HP_LM_TAKEN,
    person_name: 'David Mockingbird',
    legacy_member_id: LM_TAKEN,
    country: 'NZ', hof_member: 0, bap_member: 0,
  });

  // Deceased HP carrying the claimer's surname: surname reconciliation would
  // otherwise pass, so this isolates the deceased gate.
  insertHistoricalPerson(testDb, {
    person_id: HP_DECEASED,
    person_name: 'David Mockingbird',
    legacy_member_id: null,
    country: 'NZ', hof_member: 0, bap_member: 0,
    is_deceased: 1,
  });

  createApp = await importApp();
});

afterAll(() => {
  testDb.close();
  cleanupTestDb(dbPath);
});

// ── GET /history/:personId/claim ─────────────────────────────────────────────

describe('GET /history/:personId/claim', () => {
  it('unauthenticated -> 302 to /login with returnTo', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${HP_NO_LEGACY}/claim`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });

  it('authenticated, surname match, unclaimed HP (scenario D) -> 200 with confirm form', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', claimerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('David Mockingbird');
    expect(res.text).toContain('Link These Results');
    expect(res.text).toContain('Country: New Zealand'); // country surfaced by its canonical name
  });

  it('Cancel on the confirm form returns to the wizard\'s claim step, the only way into a claim', async () => {
    // Sending a registrant back to the record instead strands them on a page
    // that offers no claim, outside the wizard they still have to finish.
    const res = await request(createApp()).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', claimerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('<a href="/register/wizard/legacy_claim">Cancel</a>');
    expect(res.text).not.toContain(`<a href="/history/${HP_NO_LEGACY}">Cancel</a>`);
  });

  // Anti-enumeration: every failure mode on /history/:personId/claim must
  // produce an observationally identical response so an attacker probing
  // personIds cannot enumerate HP claim status. All four cases below render
  // the same uniform claim-unavailable page (200, no per-reason text, no
  // per-reason redirect). The specific reason is captured in the application
  // log; it is not surfaced in the response.
  it('authenticated, surname mismatch -> uniform claim-unavailable page', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', otherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
    expect(res.text).not.toContain('does not match');
    expect(res.text).not.toContain('Another member has already claimed this record');
  });

  it('the uniform unavailable page hands the reader the two self-serve remedies', async () => {
    // The page is deliberately identical for every reason a claim cannot
    // proceed, so its copy has to be useful without naming one. Both remedies
    // resolve the commonest cause and both live one click away.
    const app = createApp();
    const res = await request(app).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', otherCookie());
    expect(res.text).toContain('/register/wizard/legacy_claim');
  });

  it('offers no administrator route, which nobody who reaches it could use', async () => {
    // Both claim entry points redirect a member who has finished onboarding
    // before any lookup, so every reader here is still a registrant and the
    // contact form would bounce them straight back to the wizard.
    const app = createApp();
    const res = await request(app).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', otherCookie());
    expect(res.text).not.toContain('contact-admin');
    expect(res.text).not.toContain('Contact Admin');
  });

  it('the already-claimed page gives the reader something to do, not someone to write to', async () => {
    // Its only audience is a registrant, for the same reason as the unavailable
    // page, so an administrator route would be a member capability that bounces
    // them. A held record is sometimes a same-name coincidence, so the remedies
    // are still worth naming: a sharper match may find a record of their own.
    // The claimant's own name reaches this held record, which is the one case the
    // already-claimed page answers; a held record their evidence does not reach
    // answers as no record at all.
    const app = createApp();
    const res = await request(app).get(`/history/${HP_TAKEN}/claim`).set('Cookie', claimerCookie());
    expect(res.status).toBe(200);
    const unknown = await request(app).get('/history/does-not-exist/claim').set('Cookie', claimerCookie());
    const masked = (text: string, key: string) => normalizeAntiEnumerationBody(text.split(key).join('KEY'));
    expect(masked(res.text, HP_TAKEN), 'a held record the claimant reaches shows the already-claimed page')
      .not.toBe(masked(unknown.text, 'does-not-exist'));
    // A held record offered as claimable would hand another member's record over;
    // an unclaimed record the claimant reaches does carry the confirm form.
    expect(res.text, 'no claim form for a record another member holds')
      .not.toContain(`action="/history/${HP_TAKEN}/claim/confirm"`);
    const open = await request(app).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', claimerCookie());
    expect(open.text).toContain(`action="/history/${HP_NO_LEGACY}/claim/confirm"`);
    expect(res.text).toContain('/register/wizard/legacy_claim');
    expect(res.text).not.toContain('contact-admin');
    expect(res.text).not.toContain('Contact Admin');
    // "Back to dashboard" sent a registrant round to the wizard task they were
    // already on; the record they came from is the honest destination.
    expect(res.text).toContain(`/history/${HP_TAKEN}`);
    expect(res.text).not.toContain('Back to dashboard');
  });

  it('opening a record whose name does not match records nothing, because looking is not an attempt', async () => {
    // A member reaches this page by following a link, or by clicking a card
    // the platform itself composed. Writing a permanent refusal row for that
    // would file legitimate curiosity as a possible impersonation attempt.
    const app = createApp();
    await request(app).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', otherCookie());
    const count = testDb.prepare(
      `SELECT COUNT(*) AS c FROM audit_entries
        WHERE action_type = 'claim.refused'
          AND actor_member_id = ?`,
    ).get(OTHER_ID) as { c: number };
    expect(count.c).toBe(0);
  });

  it('HP already claimed by another member -> uniform claim-unavailable page', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${HP_TAKEN}/claim`).set('Cookie', claimerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
    expect(res.text).not.toContain('already been claimed');
  });

  it('HP tied to a legacy_member claimed by someone else -> uniform claim-unavailable page', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${HP_LM_TAKEN}/claim`).set('Cookie', claimerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
    expect(res.text).not.toContain('legacy account');
  });

  it('unknown HP -> uniform claim-unavailable page (anti-enumeration: same as ineligible-HP responses)', async () => {
    const app = createApp();
    const res = await request(app).get('/history/does-not-exist/claim').set('Cookie', claimerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
  });

  it('deceased HP (surname match) -> uniform claim-unavailable page (a living member cannot claim a deceased identity)', async () => {
    const app = createApp();
    const res = await request(app).get(`/history/${HP_DECEASED}/claim`).set('Cookie', claimerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
  });
});

// ── POST /history/:personId/claim/confirm ────────────────────────────────────

// Self-serve claiming is wizard-bounded: the wizard's legacy_claim task is the
// single self-serve claim surface. Once onboarding is complete this direct
// route no longer applies a claim; it routes the member to the admin
// link-request form, so a completed member links a further record only by
// admin request.
describe('claiming is closed once onboarding is complete (wizard-bounded)', () => {
  it('GET by a completed member routes to the admin link-request form, not the confirm page', async () => {
    const id = insertMember(testDb, {
      slug: 'hpc_completed_get', real_name: 'Erin Mockingbird', display_name: 'Erin Mockingbird',
      login_email: 'hpc-completed-get@example.com',
    });
    completeOnboarding(testDb, id);
    const res = await request(createApp())
      .get(`/history/${HP_NO_LEGACY}/claim`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/members/hpc_completed_get/contact-admin?category=identity_link_issue');
  });

  it('POST confirm by a completed member routes to the admin form and applies no claim', async () => {
    const id = insertMember(testDb, {
      slug: 'hpc_completed_post', real_name: 'Erin Mockingbird', display_name: 'Erin Mockingbird',
      login_email: 'hpc-completed-post@example.com',
    });
    completeOnboarding(testDb, id);
    const res = await request(createApp())
      .post(`/history/${HP_NO_LEGACY}/claim/confirm`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`)
      .type('form').send({});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/members/hpc_completed_post/contact-admin?category=identity_link_issue');
    const row = testDb.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(id) as { historical_person_id: string | null };
    expect(row.historical_person_id).toBeNull();
  });
});

describe('POST /history/:personId/claim/confirm — scenario D (HP-only)', () => {
  it('successful HP-only claim is held until onboarding completes, then sets historical_person_id and merges HP fields', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/history/${HP_NO_LEGACY}/claim/confirm`)
      .set('Cookie', claimerCookie()).type('form').send({});
    expect(res.status).toBe(303);
    // The claimant is still onboarding, so the confirmation carries them to
    // the step they have left, not to a member profile they do not yet have.
    expect(res.headers.location).toBe('/register/wizard/club_affiliations');
    expectClaimHeldNotLanded(CLAIMER_ID, HP_NO_LEGACY, null);

    await finishOnboarding(claimerCookie());

    const row = testDb.prepare(
      `SELECT historical_person_id, legacy_member_id, country, is_hof, is_bap,
              hof_inducted_year, first_competition_year
       FROM members WHERE id = ?`,
    ).get(CLAIMER_ID) as {
      historical_person_id: string | null;
      legacy_member_id: string | null;
      country: string | null;
      is_hof: number;
      is_bap: number;
      hof_inducted_year: number | null;
      first_competition_year: number | null;
    };
    expect(row.historical_person_id).toBe(HP_NO_LEGACY);
    expect(row.legacy_member_id).toBeNull();
    // The imported record spells the country as an ISO code. A claim merge
    // holds imported location to the same rules the member's own forms apply,
    // so what lands on the member row is the one name the picker offers.
    expect(row.country).toBe('New Zealand');
    expect(row.is_hof).toBe(1);
    expect(row.hof_inducted_year).toBe(2005);
    expect(row.first_competition_year).toBe(1988);
  });

  it('claimer who already linked one record is routed to admin link help and keeps that link', async () => {
    // CLAIMER linked in the previous test, which answered the club question
    // and so finished onboarding. That closes the self-serve claim surface: a
    // second attempt routes to the admin link-request form and the original
    // link is left untouched.
    const secondHp = 'hp-second-for-claimer';
    insertHistoricalPerson(testDb, {
      person_id: secondHp, person_name: 'David Mockingbird',
      hof_member: 0, bap_member: 0,
    });
    const app = createApp();
    const res = await request(app)
      .post(`/history/${secondHp}/claim/confirm`)
      .set('Cookie', claimerCookie()).type('form').send({});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${CLAIMER_SLUG}/contact-admin?category=identity_link_issue`);
    const row = testDb.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(CLAIMER_ID) as { historical_person_id: string | null };
    expect(row.historical_person_id).toBe(HP_NO_LEGACY);
  });
});

describe('POST /history/:personId/claim/confirm — scenario E (HP + unclaimed legacy)', () => {
  it('transitive legacy_members claim: HP claim, once onboarding completes, also marks legacy row claimed', async () => {
    const scenarioEClaimerId = insertMember(testDb, {
      slug: 'scenario_e', real_name: 'David Mockingbird', display_name: 'David Mockingbird',
      login_email: 'scenario-e@example.com', city: null, region: null, country: null,
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, scenarioEClaimerId, 'personal_details', 'completed');
    // The linked old account carries an email, so the member's own evidence
    // must corroborate it: here, the old address it carried.
    insertMemberDeclaredAnchor(testDb, {
      member_id: scenarioEClaimerId, anchor_type: 'old_email', anchor_value: 'e@oldsite.test',
    });
    const scenarioECookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: scenarioEClaimerId })}`;

    const app = createApp();
    const res = await request(app)
      .post(`/history/${HP_WITH_LM}/claim/confirm`)
      .set('Cookie', scenarioECookie).type('form').send({});
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/register/wizard/club_affiliations');
    expectClaimHeldNotLanded(scenarioEClaimerId, HP_WITH_LM, LM_FOR_HP_E);

    await finishOnboarding(scenarioECookie);

    const memberRow = testDb.prepare(
      'SELECT historical_person_id, legacy_member_id, country, is_hof, is_bap FROM members WHERE id = ?',
    ).get(scenarioEClaimerId) as {
      historical_person_id: string | null;
      legacy_member_id: string | null;
      country: string | null;
      is_hof: number;
      is_bap: number;
    };
    expect(memberRow.historical_person_id).toBe(HP_WITH_LM);
    expect(memberRow.legacy_member_id).toBe(LM_FOR_HP_E);
    expect(memberRow.country).toBe('New Zealand');
    expect(memberRow.is_hof).toBe(1);
    expect(memberRow.is_bap).toBe(1);

    const lmRow = testDb.prepare(
      'SELECT claimed_by_member_id, claimed_at FROM legacy_members WHERE legacy_member_id = ?',
    ).get(LM_FOR_HP_E) as { claimed_by_member_id: string | null; claimed_at: string | null };
    expect(lmRow.claimed_by_member_id).toBe(scenarioEClaimerId);
    expect(lmRow.claimed_at).toBeTruthy();
  });
});

// ── Tier grant invariant ─────────────────────────────────────────────────────
//
// Every successful direct-HP claim writes one member_tier_grants row with
// reason_code='legacy.claim_tier_grant'. HoF or BAP → tier2; otherwise tier0.
// Must be atomic with the claim merge (same transaction).

describe('POST /history/:personId/claim/confirm — tier grant invariant', () => {
  it('scenario D (HP-only, HoF) — CLAIMER_ID receives a tier2 legacy.claim_tier_grant', () => {
    // A claim grants this member their tier exactly once, so the member and the
    // reason together identify the row without reference to when it was written.
    const grant = theOnlyRow<Record<string, unknown>>(
      testDb,
      rowPin(
        'member_tier_grants',
        `member_id = ? AND reason_code = 'legacy.claim_tier_grant'`,
        [CLAIMER_ID],
      ),
    );
    expect(grant).toBeDefined();
    expect(grant!.new_tier_status).toBe('tier2');
    expect(grant!.old_tier_status).toBe('tier0');
    expect(grant!.reason_code).toBe('legacy.claim_tier_grant');
  });

  it('scenario E (HP+legacy, HoF+BAP) — claimer receives a tier2 legacy.claim_tier_grant', () => {
    // scenario E inserts its claimer with slug 'scenario_e'. Look up by slug.
    const memberId = (testDb.prepare(`SELECT id FROM members WHERE slug = 'scenario_e'`).get() as { id: string }).id;
    const grant = theOnlyRow<Record<string, unknown>>(
      testDb,
      rowPin(
        'member_tier_grants',
        `member_id = ? AND reason_code = 'legacy.claim_tier_grant'`,
        [memberId],
      ),
    );
    expect(grant).toBeDefined();
    expect(grant!.new_tier_status).toBe('tier2');
  });
});

// ── Adversarial ──────────────────────────────────────────────────────────────

describe('POST /history/:personId/claim/confirm — adversarial', () => {
  // Defect caught: a record another member already holds is taken over, or the
  // refusal reveals that it is held rather than reading like any other.
  it('a claim of a record another member holds is refused uniformly and links nothing', async () => {
    // CLAIMER already owns HP_NO_LEGACY from earlier. A fresh member with
    // matching surname attempts a second claim.
    const secondClaimerId = insertMember(testDb, {
      slug: 'hpc_second', real_name: 'Jamie Mockingbird', display_name: 'Jamie Mockingbird',
      login_email: 'hpc-second@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, secondClaimerId, 'personal_details', 'completed');
    const secondCookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: secondClaimerId })}`;
    const app = createApp();
    const res = await request(app)
      .post(`/history/${HP_NO_LEGACY}/claim/confirm`)
      .set('Cookie', secondCookie).type('form').send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain(NO_LONGER_AVAILABLE);
    expect(res.text).not.toContain('already been claimed');
    const row = testDb.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(secondClaimerId) as { historical_person_id: string | null };
    expect(row.historical_person_id).toBeNull();
  });

  it('surname-mismatch member cannot POST-confirm even if they bypass the form', async () => {
    const surnameMismatchHp = 'hp-surname-mismatch-adv';
    insertHistoricalPerson(testDb, {
      person_id: surnameMismatchHp, person_name: 'Brenda Xavier',
      hof_member: 1, bap_member: 0,
    });
    const app = createApp();
    const res = await request(app)
      .post(`/history/${surnameMismatchHp}/claim/confirm`)
      .set('Cookie', otherCookie()).type('form').send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain(NO_LONGER_AVAILABLE);

    // An actual attempt IS recorded, but classified on the evidence beside it
    // rather than as an impersonation attempt on the strength of a name. This
    // record carries no legacy account, so there is no date to weigh and
    // nothing is settled either way. The member's evidence never reached it.
    const meta = heldRefusal(OTHER_ID, surnameMismatchHp);
    expect(meta.refusal).toBe('not_reached');
    expect(meta.dob_comparison).toBe('no_legacy_account');
    expect(meta.assessment).toBe('unevidenced');
  });

  it('a refused claim whose date of birth matches is recorded as corroborated, not as an attempt', async () => {
    // The likeliest reading of a name that does not line up while the date
    // matches exactly is a marriage or a stale record name. The ledger has to
    // say that, because it is what a later dispute is reconstructed from.
    const legacyId = 'lm-corroborated-name-change';
    insertLegacyMember(testDb, {
      legacy_member_id: legacyId,
      real_name: 'Brenda Yankee',
      birth_date: '1980-03-09',
    });
    const corroboratedHp = 'hp-corroborated-name-change';
    insertHistoricalPerson(testDb, {
      person_id: corroboratedHp, person_name: 'Brenda Yankee',
      legacy_member_id: legacyId, hof_member: 0, bap_member: 0,
    });
    const app = createApp();
    const res = await request(app)
      .post(`/history/${corroboratedHp}/claim/confirm`)
      .set('Cookie', otherCookie()).type('form').send({});
    expect(res.status).toBe(422);

    const meta = heldRefusal(OTHER_ID, corroboratedHp);
    expect(meta.dob_comparison).toBe('identical');
    expect(meta.assessment).toBe('corroborated');
  });

  it('a refused claim whose date of birth contradicts is the one recorded as evidence against', async () => {
    const legacyId = 'lm-contradicted-claim';
    insertLegacyMember(testDb, {
      legacy_member_id: legacyId,
      real_name: 'Brenda Zulu',
      birth_date: '1955-06-06',
    });
    const contradictedHp = 'hp-contradicted-claim';
    insertHistoricalPerson(testDb, {
      person_id: contradictedHp, person_name: 'Brenda Zulu',
      legacy_member_id: legacyId, hof_member: 0, bap_member: 0,
    });
    const app = createApp();
    const res = await request(app)
      .post(`/history/${contradictedHp}/claim/confirm`)
      .set('Cookie', otherCookie()).type('form').send({});
    expect(res.status).toBe(422);

    const meta = heldRefusal(OTHER_ID, contradictedHp);
    expect(meta.dob_comparison).toBe('mismatch');
    expect(meta.assessment).toBe('contradicted');
  });

  it('surname-matching member cannot POST-confirm a deceased HP even if they bypass the suppressed CTA', async () => {
    const deceasedAdvHp = 'hp-deceased-adv';
    insertHistoricalPerson(testDb, {
      person_id: deceasedAdvHp, person_name: 'Jamie Mockingbird',
      hof_member: 0, bap_member: 0, is_deceased: 1,
    });
    const freshClaimerId = insertMember(testDb, {
      slug: 'hpc_deceased_adv', real_name: 'Jamie Mockingbird', display_name: 'Jamie Mockingbird',
      login_email: 'hpc-deceased-adv@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, freshClaimerId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: freshClaimerId })}`;
    const app = createApp();
    const res = await request(app)
      .post(`/history/${deceasedAdvHp}/claim/confirm`)
      .set('Cookie', cookie).type('form').send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain('no longer available');

    const row = testDb.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(freshClaimerId) as { historical_person_id: string | null };
    expect(row.historical_person_id).toBeNull();
  });
});

// A deceased member keeps their historical-person link through the contact
// scrub, which also marks their personal data gone. A record whose holder is
// still a record must not read as unclaimed, or a same-surname living member
// could take it over and inherit its honors and tier. Both surfaces must treat
// the record as taken.
describe('claim of a record held by a deceased contact-scrubbed member', () => {
  function seedDeceasedHeldHp(hpId: string, holderSlug: string, hof: 0 | 1): void {
    insertHistoricalPerson(testDb, {
      person_id: hpId, person_name: 'Robin Mockingbird', hof_member: hof, bap_member: 0,
    });
    const holderId = insertMember(testDb, {
      slug: holderSlug, real_name: 'Robin Mockingbird', display_name: 'Robin Mockingbird',
      is_deceased: 1, deceased_at: '2020-01-01T00:00:00.000Z',
      personal_data_purged_at: '2020-02-01T00:00:00.000Z',
    });
    testDb.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(hpId, holderId);
  }

  it('GET suppresses the claim CTA (uniform unavailable response)', async () => {
    const heldHp = 'hp-deceased-holder-get';
    seedDeceasedHeldHp(heldHp, 'hpc_dec_holder_get', 0);
    const claimantId = insertMember(testDb, {
      slug: 'hpc_dec_claimant_get', real_name: 'Casey Mockingbird', display_name: 'Casey Mockingbird',
      login_email: 'hpc-dec-get@example.com', onboarding: 'none',
    });
    // In the claim step, where the record page's claim link is reached from.
    insertOnboardingTask(testDb, claimantId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: claimantId })}`;
    const app = createApp();
    const res = await request(app).get(`/history/${heldHp}/claim`).set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
    expect(res.text).not.toContain('link the record');
  });

  it('POST rejects the claim (422) and leaves the claimant unlinked', async () => {
    const heldHp = 'hp-deceased-holder-post';
    seedDeceasedHeldHp(heldHp, 'hpc_dec_holder_post', 1);
    const claimantId = insertMember(testDb, {
      slug: 'hpc_dec_claimant_post', real_name: 'Casey Mockingbird', display_name: 'Casey Mockingbird',
      login_email: 'hpc-dec-post@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, claimantId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: claimantId })}`;
    const app = createApp();
    const res = await request(app)
      .post(`/history/${heldHp}/claim/confirm`)
      .set('Cookie', cookie).type('form').send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain(NO_LONGER_AVAILABLE);
    // A refused claim takes the refusal banner every refused form shows, not the small
    // per-field text that reads as a note on one input.
    expect(res.text).toContain('<div class="form-error-banner" role="alert">');

    const row = testDb.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(claimantId) as { historical_person_id: string | null };
    expect(row.historical_person_id).toBeNull();
  });
});

// An honoree keeps their archival link through account erasure, because the
// honor is for life and the link carries the competing name and results their
// record publishes. Handing that record to another member would hand over an
// honoree's identity along with the honors and tier that come with it.
describe('claim of a record held by an erased honoree', () => {
  function seedHonoreeHeldHp(hpId: string, holderSlug: string): void {
    insertHistoricalPerson(testDb, {
      person_id: hpId, person_name: 'Robin Mockingbird', hof_member: 1, bap_member: 0,
    });
    const holderId = insertMember(testDb, {
      slug: holderSlug, real_name: 'Deleted Member', display_name: 'Robin Mockingbird',
      is_hof: 1,
      deleted_at: '2020-01-01T00:00:00.000Z',
      personal_data_purged_at: '2020-02-01T00:00:00.000Z',
    });
    insertErasureLog(testDb, holderId);
    testDb.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(hpId, holderId);
  }

  it('GET suppresses the claim CTA (uniform unavailable response)', async () => {
    const heldHp = 'hp-honoree-holder-get';
    seedHonoreeHeldHp(heldHp, 'hpc_hon_holder_get');
    const claimantId = insertMember(testDb, {
      slug: 'hpc_hon_claimant_get', real_name: 'Casey Mockingbird', display_name: 'Casey Mockingbird',
      login_email: 'hpc-hon-get@example.com', onboarding: 'none',
    });
    // In the claim step, where the record page's claim link is reached from.
    insertOnboardingTask(testDb, claimantId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: claimantId })}`;
    const app = createApp();
    const res = await request(app).get(`/history/${heldHp}/claim`).set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Claim Unavailable');
    expect(res.text).not.toContain('link the record');
  });

  it('POST rejects the claim (422) and leaves the claimant unlinked', async () => {
    const heldHp = 'hp-honoree-holder-post';
    seedHonoreeHeldHp(heldHp, 'hpc_hon_holder_post');
    const claimantId = insertMember(testDb, {
      slug: 'hpc_hon_claimant_post', real_name: 'Casey Mockingbird', display_name: 'Casey Mockingbird',
      login_email: 'hpc-hon-post@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, claimantId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: claimantId })}`;
    const app = createApp();
    const res = await request(app)
      .post(`/history/${heldHp}/claim/confirm`)
      .set('Cookie', cookie).type('form').send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain(NO_LONGER_AVAILABLE);
    // A refused claim takes the refusal banner every refused form shows, not the small
    // per-field text that reads as a note on one input.
    expect(res.text).toContain('<div class="form-error-banner" role="alert">');

    const row = testDb.prepare('SELECT historical_person_id FROM members WHERE id = ?')
      .get(claimantId) as { historical_person_id: string | null };
    expect(row.historical_person_id).toBeNull();
  });
});

// The audit row a completed claim writes is what a disputed link is
// reconstructed from later, so it has to carry the two things an administrator
// cannot recover afterwards: how strong the evidence behind the claim was, and
// whether the member's first name differed from the name on the record. A
// direct claim that passes only the surname rule stands on the weakest tier.
describe('POST /history/:personId/claim/confirm — claim audit metadata', () => {
  function claimAuditMetadata(memberId: string): Record<string, unknown> {
    const row = testDb.prepare(
      `SELECT metadata_json FROM audit_entries
        WHERE action_type = 'claim.historical_person' AND actor_member_id = ?`,
    ).get(memberId) as { metadata_json: string } | undefined;
    return JSON.parse(row!.metadata_json) as Record<string, unknown>;
  }

  function seedClaimant(hpPersonId: string, hpName: string, memberName: string, slug: string): string {
    insertHistoricalPerson(testDb, {
      person_id: hpPersonId, person_name: hpName, hof_member: 0, bap_member: 0,
    });
    const memberId = insertMember(testDb, {
      slug, real_name: memberName, display_name: memberName,
      login_email: `${slug}@example.com`,
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, memberId, 'personal_details', 'completed');
    return memberId;
  }

  it('records the weakest evidence strength and no name difference when the names match exactly', async () => {
    const hp = 'hp-audit-exact-name';
    const memberId = seedClaimant(hp, 'Fiona Mockingbird', 'Fiona Mockingbird', 'hpc_audit_exact');
    const res = await request(createApp())
      .post(`/history/${hp}/claim/confirm`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId })}`)
      .type('form').send({});
    expect(res.status).toBe(303);
    // The claim audit row is written when the held claim lands, which is when
    // onboarding completes.
    await finishOnboarding(`__Host-footbag_session=${createTestSessionJwt({ memberId })}`);

    const meta = claimAuditMetadata(memberId);
    expect(meta.person_id).toBe(hp);
    expect(meta.evidence_strength).toBe('declared_anchor_only');
    expect(meta.first_name_variant).toBe(false);
  });

  it('records the name difference when the claimant confirms under another form of the first name', async () => {
    const hp = 'hp-audit-variant-name';
    // A record reached by name needs the first names to agree, exactly or as a
    // curated nickname pair.
    insertGivenNameVariant(testDb, { short_form_normalized: 'fred', long_form_normalized: 'frederick' });
    const memberId = seedClaimant(hp, 'Frederick Mockingbird', 'Fred Mockingbird', 'hpc_audit_variant');
    const res = await request(createApp())
      .post(`/history/${hp}/claim/confirm`)
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId })}`)
      .type('form').send({});
    expect(res.status).toBe(303);
    // The claim audit row is written when the held claim lands, which is when
    // onboarding completes.
    await finishOnboarding(`__Host-footbag_session=${createTestSessionJwt({ memberId })}`);

    const meta = claimAuditMetadata(memberId);
    expect(meta.person_id).toBe(hp);
    expect(meta.first_name_variant).toBe(true);
    expect(meta.evidence_strength).toBe('declared_anchor_only');
  });
});

describe('GET /history/:personId/claim — rate limiting', () => {
  it('throttles repeated identifier lookups and answers 429 with Retry-After', async () => {
    const app = createApp();
    const lookerId = 'hpc-looker';
    insertMember(testDb, {
      id: lookerId, slug: 'hpc_looker',
      real_name: 'Lucy Mockingbird', display_name: 'Lucy Mockingbird',
      login_email: 'hpc-looker@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, lookerId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: lookerId })}`;

    const get = () =>
      request(app).get(`/history/${HP_NO_LEGACY}/claim`).set('Cookie', cookie);

    // A surname-matching lookup renders the confirm page, so the limit is not
    // gating the legitimate first attempt.
    const first = await get();
    expect(first.status).toBe(200);

    // Repeated lookups must eventually be refused, by the page's own allowance,
    // which is far larger than the confirmation allowance (sixty an hour by
    // default) so that comparing records never locks out a confirm; the
    // contract under test is that the lookup is limited at all.
    let limited = first;
    for (let i = 0; i < 70 && limited.status !== 429; i++) {
      limited = await get();
    }
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });

  // Defect caught: a registrant who opens a record's claim page a few times
  // (reloading, the back button, comparing same-name records) has spent the
  // confirmation allowance on page views, so their first real Confirm is
  // refused for an hour; opening a record records nothing.
  it('opening the claim page repeatedly leaves the first confirmation free to land', async () => {
    const app = createApp();
    const personId = 'hp-view-then-confirm';
    insertHistoricalPerson(testDb, {
      person_id: personId, person_name: 'Pat Viewcount', hof_member: 0, bap_member: 0,
    });
    const viewerId = 'hpc-view-then-confirm';
    insertMember(testDb, {
      id: viewerId, slug: 'hpc_view_then_confirm',
      real_name: 'Pat Viewcount', display_name: 'Pat Viewcount',
      login_email: 'hpc-view-then-confirm@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, viewerId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: viewerId })}`;

    // One more view than the default per-address confirmation allowance of
    // thirty, and so past the per-member one of five, while still inside the
    // page's own allowance of sixty: a view spending either confirmation
    // bucket refuses the confirm below.
    for (let i = 0; i < 31; i++) {
      const view = await request(app).get(`/history/${personId}/claim`).set('Cookie', cookie);
      expect(view.status, `view ${i + 1}`).toBe(200);
    }
    const confirm = await request(app)
      .post(`/history/${personId}/claim/confirm`)
      .set('Cookie', cookie).type('form').send({});
    expect(confirm.status).toBe(303);
    expect(confirm.headers.location).toMatch(/^\/register\/wizard\//);
  });
});

describe('POST /history/:personId/claim/confirm — rate limiting', () => {
  it('throttles rapid claim confirms: the sixth attempt returns 429 with Retry-After', async () => {
    const app = createApp();
    const post = () =>
      request(app)
        .post(`/history/${HP_NO_LEGACY}/claim/confirm`)
        .set('Cookie', otherCookie())
        .type('form')
        .send({});
    // A surname-mismatched member confirming the same HP is rejected 422 each
    // time; the per-member claim bucket (default 5) trips on the sixth attempt.
    let res = await post();
    for (let i = 0; i < 5; i++) {
      res = await post();
    }
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });
});

describe('POST /history/:personId/claim/confirm — way back from an error', () => {
  // Defect caught: a registrant whose claim is refused, or who tries too often,
  // is left on a page with no link back to the claim step, where the two things
  // they can still do (add a former surname or an old email address) are.
  it('a refused claim and a throttled one both link back to the claim step', async () => {
    const registrantId = insertMember(testDb, {
      slug: 'hpc_way_back', real_name: 'Wren Otherwise', display_name: 'Wren Otherwise',
      login_email: 'hpc-way-back@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, registrantId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: registrantId })}`;
    const app = createApp();
    const post = () => request(app)
      .post(`/history/${HP_NO_LEGACY}/claim/confirm`)
      .set('Cookie', cookie).type('form').send({});

    const refused = await post();
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('href="/register/wizard/legacy_claim"');

    // The per-member limit is five claims in the window, so the sixth is throttled.
    let throttled = refused;
    for (let i = 0; i < 5; i++) throttled = await post();
    expect(throttled.status).toBe(429);
    expect(throttled.text).toContain('href="/register/wizard/legacy_claim"');
  });

  // Defect caught: a registrant whose card went stale (the record was taken in another tab)
  // presses Confirm and is offered only Cancel, not the self-serve remedy the uniform
  // unavailable page leads with, so the refusal at confirmation is a dead end.
  it('a refused confirmation answers with the unavailable page and its remedy action, not the bare confirm form', async () => {
    const registrantId = insertMember(testDb, {
      slug: 'hpc_stale_card', real_name: 'Wren Elsewhere', display_name: 'Wren Elsewhere',
      login_email: 'hpc-stale-card@example.com',
      birth_date: '1980-01-01', onboarding: 'none',
    });
    insertOnboardingTask(testDb, registrantId, 'personal_details', 'completed');
    const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: registrantId })}`;
    const app = createApp();
    const refused = await request(app)
      .post(`/history/${HP_NO_LEGACY}/claim/confirm`)
      .set('Cookie', cookie).type('form').send({});
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('<a href="/register/wizard/legacy_claim" class="btn btn-primary">');
    expect(refused.text).not.toContain('<a href="/register/wizard/legacy_claim">Cancel</a>');
    // The refusal still carries the banner every refused submission shows.
    expect(refused.text).toContain('<div class="form-error-banner" role="alert">');
  });
});
