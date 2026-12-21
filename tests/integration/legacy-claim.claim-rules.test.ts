/**
 * Claim rules that hold on every self-serve path.
 *
 * The surname rule binds the legacy-account claim as it binds the record
 * claim, so a family's shared email address cannot hand one spouse the other's
 * old account, record and tier. The two no-account answers are recorded as the
 * facts they are. A concurrent claim answers as the synchronous check does.
 * Names with accented capitals are found. A record held by an erased honoree
 * still counts as held. Repeating a confirmation that already succeeded
 * reports that success. Claim confirmations are rate-limited.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertLegacyMember,
  insertHistoricalPerson,
  insertOnboardingTask,
  insertMemberDeclaredAnchor,
  insertLegacyClubCandidate,
  insertLegacyPersonClubAffiliation,
  insertEvent,
  insertDiscipline,
  insertResultsUpload,
  insertResultEntry,
  insertResultParticipant,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4245');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let svc: typeof import('../../src/services/identityAccessService').identityAccessService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let onboarding: typeof import('../../src/services/memberOnboardingService').memberOnboardingService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let errors: typeof import('../../src/services/serviceErrors');

beforeAll(async () => {
  db = createTestDb(dbPath);
  createApp = await importApp();
  svc = (await import('../../src/services/identityAccessService')).identityAccessService;
  onboarding = (await import('../../src/services/memberOnboardingService')).memberOnboardingService;
  errors = await import('../../src/services/serviceErrors');
});

afterEach(() => vi.restoreAllMocks());

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

let _seq = 0;
function tag(prefix: string): string {
  _seq += 1;
  return `lcr_${prefix}_${_seq.toString().padStart(3, '0')}`;
}

/** A registrant past personal details, in the claim step. */
function registrant(t: string, name: string, email = `${t}@example.com`): string {
  const memberId = insertMember(db, {
    id: `${t}_member`, slug: `slug_${t}`, login_email: email,
    real_name: name, display_name: name, birth_date: '1980-01-01', onboarding: 'none',
  });
  insertOnboardingTask(db, memberId, 'personal_details', 'completed');
  return memberId;
}

function memberLinks(memberId: string): { legacy_member_id: string | null; historical_person_id: string | null } {
  return db.prepare('SELECT legacy_member_id, historical_person_id FROM members WHERE id = ?')
    .get(memberId) as { legacy_member_id: string | null; historical_person_id: string | null };
}

describe('the surname rule on a legacy-account claim', () => {
  it('refuses a shared family address whose old account carries another surname, and offers no plain claim', async () => {
    // One spouse's old account kept the family address; the other spouse
    // registers with it.
    const t = tag('shared');
    const email = `${t}@example.com`;
    insertLegacyMember(db, { legacy_member_id: `${t}_leg`, legacy_email: email, real_name: 'Robin Ashdown' });
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: 'Robin Ashdown', legacy_member_id: `${t}_leg` });
    const memberId = registrant(t, 'Sam Brightwater', email);

    // A matching email does not hand over the account, its record and tier.
    expect(() => svc.claimLegacyAccount(memberId, `${t}_leg`, 'currently_controls_modern_email_matching_legacy'))
      .toThrow(/does not match this record/);
    expect(memberLinks(memberId)).toEqual({ legacy_member_id: null, historical_person_id: null });

    // The card says the surname differs and asks the member to name it; it
    // never offers the plain claim the rule would refuse.
    const view = await svc.getLinkHistoryViewForWizard(memberId);
    const card = view!.candidates.find((c) => c.accountId === `${t}_leg`);
    expect(card?.cardKind).toBe('claim_with_surname');
    expect(card?.differingSurname).toBe('Ashdown');
  });

  it('a declared former surname satisfies the rule, as it does on the record claim', () => {
    const t = tag('former');
    const email = `${t}@example.com`;
    insertLegacyMember(db, { legacy_member_id: `${t}_leg`, legacy_email: email, real_name: 'Jo Hartwell' });
    const memberId = registrant(t, 'Jo Penrose', email);
    insertMemberDeclaredAnchor(db, { member_id: memberId, anchor_type: 'former_surname', anchor_value: 'Hartwell' });

    svc.claimLegacyAccount(memberId, `${t}_leg`, 'currently_controls_modern_email_matching_legacy');
    expect(memberLinks(memberId).legacy_member_id).toBe(`${t}_leg`);
  });
});

describe('the two no-account answers are different facts', () => {
  it('"I had one but cannot find it" is recorded as that, not as never having had one', async () => {
    const t = tag('cantfind');
    const name = `Casey ${t}`;
    insertLegacyMember(db, { legacy_member_id: `${t}_leg`, legacy_email: `${t}@example.com`, real_name: name });
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name, legacy_member_id: `${t}_leg` });
    const memberId = registrant(t, name);

    const res = await request(createApp())
      .post('/register/wizard/legacy_claim/continue-without-linking')
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ no_link_answer: 'cannot_find_it' });
    expect(res.status).toBe(303);
    // Held until the registrant is a member, then written by the completion.
    const finish = await request(createApp())
      .post('/register/wizard/club_affiliations/none')
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({});
    expect(finish.status).toBe(303);

    // The ledger is permanent; recording the opposite answer could never be undone.
    const actions = (db.prepare(
      `SELECT action_type, metadata_json FROM audit_entries WHERE entity_type = 'member' AND entity_id = ?`,
    ).all(memberId) as Array<{ action_type: string; metadata_json: string }>);
    expect(actions.map((a) => a.action_type)).toContain('wizard.legacy_claim.cannot_find_record');
    expect(actions.map((a) => a.action_type)).not.toContain('wizard.legacy_claim.never_had_account');
    const answered = actions.find((a) => a.action_type === 'wizard.legacy_claim.cannot_find_record');
    expect(JSON.parse(answered!.metadata_json).answer).toBe('cannot_find_it');
  });
});

describe('a concurrent competition-record claim', () => {
  it('answers the losing side with the already-claimed response, not an error page', async () => {
    const t = tag('race');
    const name = `Casey ${t}`;
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name });
    const memberId = registrant(t, name);
    // The unique index catching a concurrent winner surfaces as this error.
    vi.spyOn(onboarding, 'claimHistoricalPersonAndCompleteTask').mockImplementation(() => {
      throw new errors.ConflictError('This historical record has already been claimed by another member.');
    });

    const res = await request(createApp())
      .post(`/history/${t}_hp/claim/confirm`)
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({});
    expect(res.status).toBe(422);
    expect(res.text).toContain('already been claimed');
  });
});

describe('finding a record by name', () => {
  it('finds a record whose name carries an accented capital', async () => {
    const t = tag('accent');
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: `Élodie Durand${t}` });
    const memberId = registrant(t, `Élodie Durand${t}`);
    const view = await svc.getLinkHistoryViewForWizard(memberId);
    expect(view!.candidates.map((c) => c.recordId)).toContain(`${t}_hp`);
  });
});

describe('who counts as holding a record', () => {
  it('a record held by an erased honoree still raises the conflict prompt', async () => {
    const t = tag('honoree');
    const name = `Casey Holdfast${t}`;
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name });
    insertMember(db, {
      id: `${t}_holder`, slug: `slug_${t}_holder`, login_email: `${t}-holder@example.com`,
      real_name: name, is_hof: 1, historical_person_id: `${t}_hp`,
      deleted_at: '2026-01-01T00:00:00.000Z',
    });
    const memberId = registrant(t, name);

    // An honoree keeps the record through erasure, so the claim refuses it;
    // the prompt that offers the dispute path must agree that it is held.
    const view = await svc.getLinkHistoryViewForWizard(memberId);
    expect(view!.conflictPrompt).not.toBeNull();
  });
});

describe('repeating a confirmation that already succeeded', () => {
  it('a second press of This Is Me reports the success rather than an "already linked" refusal', async () => {
    const t = tag('twice');
    const name = `Casey ${t}`;
    const email = `${t}@example.com`;
    insertLegacyMember(db, { legacy_member_id: `${t}_leg`, legacy_email: email, real_name: name });
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name, legacy_member_id: `${t}_leg` });
    const memberId = registrant(t, name, email);

    const heldClaim = () => (db.prepare(
      `SELECT answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'legacy_claim'`,
    ).get(memberId) as { answer_json: string | null }).answer_json;

    const first = await request(createApp())
      .post('/register/wizard/legacy_claim/claim')
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ accountId: `${t}_leg`, recordId: `${t}_hp` });
    const heldAfterFirst = heldClaim();
    expect(JSON.parse(heldAfterFirst ?? 'null')?.claim?.target).toEqual({ accountId: `${t}_leg`, recordId: `${t}_hp` });
    const second = await request(createApp())
      .post('/register/wizard/legacy_claim/claim')
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ accountId: `${t}_leg`, recordId: `${t}_hp` });
    expect(first.status).toBe(303);
    expect(second.status).toBe(303);
    // The repeat lands where the claim already sent the member, never on a
    // refusal; if it goes by way of the completed step, that step sends on.
    let landing = second.headers.location;
    if (landing !== first.headers.location) {
      const hop = await request(createApp()).get(landing).set('Cookie', cookieFor(memberId));
      expect(hop.status).toBe(303);
      landing = hop.headers.location;
    }
    expect(landing).toBe(first.headers.location);
    // The repeat holds nothing new: the held claim is the first press's,
    // untouched, and nothing has landed while the member is still onboarding.
    expect(heldClaim()).toBe(heldAfterFirst);
    const claims = () => (db.prepare(
      `SELECT COUNT(*) AS c FROM audit_entries WHERE entity_id = ? AND action_type = 'claim.legacy_account'`,
    ).get(memberId) as { c: number }).c;
    expect(claims()).toBe(0);
    expect(memberLinks(memberId).historical_person_id).toBeNull();

    // Completing onboarding lands the claim exactly once.
    expect(onboarding.processNoClubsAnswer(memberId).kind).toBe('advance');
    expect(claims()).toBe(1);
    expect(memberLinks(memberId).historical_person_id).toBe(`${t}_hp`);
  });
});

describe('claim confirmations are rate-limited', () => {
  it('a confirmation over the limit is refused with 429 and claims nothing', async () => {
    const t = tag('limit');
    const name = `Casey ${t}`;
    const email = `${t}@example.com`;
    insertLegacyMember(db, { legacy_member_id: `${t}_leg`, legacy_email: email, real_name: name });
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name, legacy_member_id: `${t}_leg` });
    const memberId = registrant(t, name, email);
    vi.spyOn(svc, 'enforceHistoricalPersonClaimLimit').mockImplementation(() => {
      throw new errors.RateLimitedError('Too many claim attempts. Please try again later.', 60);
    });

    const res = await request(createApp())
      .post('/register/wizard/legacy_claim/claim')
      .set('Cookie', cookieFor(memberId))
      .type('form')
      .send({ accountId: `${t}_leg`, recordId: `${t}_hp` });
    expect(res.status).toBe(429);
    expect(memberLinks(memberId).historical_person_id).toBeNull();
  });
});

describe('what a claim shows and records of an old account', () => {
  // Defect caught: anyone whose name matches reads a stranger's old profile
  // text on the card or the confirmation page; or the permanent audit log keeps
  // the old account's username, which erasure can never remove.
  it('never shows the old profile text, and never writes the old username to the audit log', async () => {
    const t = tag('private');
    const name = `Morgan Quillfeather${t}`;
    const email = `${t}@example.com`;
    insertLegacyMember(db, {
      legacy_member_id: `${t}_leg`, legacy_email: email, real_name: name,
      bio: 'Zqxprivatebio about my health', legacy_user_id: `zqxusername${t}`,
    });
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name, legacy_member_id: `${t}_leg` });
    const memberId = registrant(t, name, email);
    const get = (path: string) => request(createApp()).get(path).set('Cookie', cookieFor(memberId));

    for (const path of ['/register/wizard/legacy_claim', `/history/${t}_hp/claim`]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.text, path).toContain(name);
      expect(res.text, path).not.toContain('Zqxprivatebio');
    }

    svc.claimLegacyAccount(memberId, `${t}_leg`, 'currently_controls_modern_email_matching_legacy');
    expect(memberLinks(memberId).legacy_member_id).toBe(`${t}_leg`);
    const rows = (db.prepare('SELECT metadata_json FROM audit_entries WHERE entity_id = ?')
      .all(memberId) as Array<{ metadata_json: string }>).map((r) => r.metadata_json).join('\n');
    expect(rows).toContain(`${t}_leg`);
    expect(rows).not.toContain(`zqxusername${t}`);
  });

  // Defect caught: a card for a real match lists a club that was never one, or
  // that an administrator retired.
  it('lists the old clubs, leaving out junk and archived ones', async () => {
    const t = tag('clubs');
    const name = `Casey Clubber${t}`;
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name });
    for (const [label, o] of [
      ['Real', { classification: 'pre_populate' }],
      ['Junk', { classification: 'junk' }],
      ['Archived', { classification: 'dormant', lifecycle_state: 'archived' }],
    ] as const) {
      insertLegacyPersonClubAffiliation(db, {
        historical_person_id: `${t}_hp`,
        legacy_club_candidate_id: insertLegacyClubCandidate(db, { display_name: `${label} ${t}`, ...o }),
      });
    }
    const memberId = registrant(t, name);
    const card = (await svc.getLinkHistoryViewForWizard(memberId))!.candidates.find((c) => c.recordId === `${t}_hp`);
    expect(card?.clubAffiliations).toEqual([`Real ${t}`]);
  });

  // Defect caught: a member whose record lists a 1994 result is told, and has
  // their profile say, that they first competed in 2001.
  it('takes the first year from the earliest result the record lists', async () => {
    const t = tag('year');
    const name = `Casey Yearling${t}`;
    insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: name, first_year: 2001 });
    const uploader = insertMember(db);
    const event = insertEvent(db, { start_date: '1994-07-02', end_date: '1994-07-03' });
    const entry = insertResultEntry(db, event, insertResultsUpload(db, event, uploader), insertDiscipline(db, event));
    insertResultParticipant(db, entry, name, { historical_person_id: `${t}_hp` });
    const memberId = registrant(t, name);

    const card = (await svc.getLinkHistoryViewForWizard(memberId))!.candidates.find((c) => c.recordId === `${t}_hp`);
    expect(card?.firstYear).toBe(1994);
    svc.claimHistoricalPerson(memberId, `${t}_hp`);
    expect(db.prepare('SELECT first_competition_year AS y FROM members WHERE id = ?').get(memberId)).toEqual({ y: 1994 });
  });
});

describe('who is told that a record is already claimed', () => {
  // Defect caught: anyone who shares a surname is told which people of that
  // name are members; or a stranger is offered a dead member's record.
  it('tells the person the record is about, never a namesake by surname, and never of a member who has died', async () => {
    for (const [deceased, first, told] of [
      [0, 'Casey', true], [0, 'Morgan', false], [1, 'Casey', false],
    ] as const) {
      const t = tag('held');
      const family = `Heldname${t.replace(/_/g, '')}`;
      insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: `Casey ${family}` });
      insertMember(db, {
        id: `${t}_holder`, slug: `slug_${t}_holder`, login_email: `${t}-holder@example.com`,
        real_name: `Casey ${family}`, historical_person_id: `${t}_hp`, is_deceased: deceased,
      });
      const view = await svc.getLinkHistoryViewForWizard(registrant(t, `${first} ${family}`));
      expect(view!.conflictPrompt !== null, `${first}, deceased ${deceased}`).toBe(told);
    }
  });
});

describe('what the already-claimed prompt gives away', () => {
  // Defect caught: typing somebody else's old email address is enough to be
  // told who they are and that they are a member.
  it('names nobody to a stranger who only typed the address in', async () => {
    for (const [family, told] of [['Ownername', true], ['Strangername', false]] as const) {
      const t = tag('typed');
      const key = t.replace(/_/g, '');
      insertLegacyMember(db, {
        legacy_member_id: `${t}_leg`, real_name: `Casey Ownername${key}`, legacy_email: `${t}@old.test`,
      });
      insertHistoricalPerson(db, { person_id: `${t}_hp`, person_name: `Casey Ownername${key}`, legacy_member_id: `${t}_leg` });
      insertMember(db, {
        id: `${t}_holder`, slug: `slug_${t}_holder`, login_email: `${t}-holder@example.com`,
        real_name: `Casey Ownername${key}`, historical_person_id: `${t}_hp`, legacy_member_id: `${t}_leg`,
      });
      const memberId = registrant(t, `Robin ${family}${key}`);
      insertMemberDeclaredAnchor(db, { member_id: memberId, anchor_type: 'old_email', anchor_value: `${t}@old.test` });
      const view = await svc.getLinkHistoryViewForWizard(memberId);
      expect(view!.conflictPrompt !== null, family).toBe(told);
    }
  });

  // Defect caught: a namesake learns which public nickname belongs to a legal
  // name, which the person never published.
  it('never ties a nickname to a legal name for somebody who proved nothing', async () => {
    for (const [handle, told] of [['zqkicker', false], ['Casey Nicknamed', true]] as const) {
      const t = tag('nick');
      const key = t.replace(/_/g, '');
      const shownHandle = told ? `${handle}${key}` : handle;
      insertMember(db, {
        id: `${t}_holder`, slug: `slug_${t}_holder`, login_email: `${t}-holder@example.com`,
        real_name: `Casey Nicknamed${key}`, legacy_member_id: `${t}_leg`,
      });
      insertLegacyMember(db, {
        legacy_member_id: `${t}_leg`, real_name: `Casey Nicknamed${key}`, display_name: shownHandle, legacy_email: `${t}@old.test`,
        claimed_by_member_id: `${t}_holder`, claimed_at: '2026-01-01T00:00:00.000Z',
      });
      const memberId = registrant(t, `Casey Nicknamed${key}`);
      const view = await svc.getLinkHistoryViewForWizard(memberId);
      expect(JSON.stringify(view!.conflictPrompt ?? null).includes(shownHandle), handle).toBe(told);
    }
  });
});

describe('a family name that is short, single or a particle', () => {
  // Defect caught: a member whose whole family name is Le can never claim their
  // own record; or every "Le Blanc" becomes theirs to claim.
  it('counts in full as a surname, and never as a piece of a longer one', async () => {
    const t = tag('particle');
    insertHistoricalPerson(db, { person_id: `${t}_own`, person_name: 'Minhzq Le' });
    insertHistoricalPerson(db, { person_id: `${t}_other`, person_name: 'Minhzq Le Blanc' });
    const memberId = registrant(t, 'Minhzq Le');
    const cards = (await svc.getLinkHistoryViewForWizard(memberId))!.candidates;
    expect(cards.map((c) => c.recordId)).toEqual([`${t}_own`]);
    svc.claimHistoricalPerson(memberId, `${t}_own`);
    expect(memberLinks(memberId).historical_person_id).toBe(`${t}_own`);
  });
});

describe('claim attempts at one record are bounded across accounts', () => {
  it('a record targeted from many accounts and addresses is refused once its own ceiling is reached', () => {
    // Each attempt comes from a different member and address, so only a
    // per-record bucket can stop a spread-out run at one record.
    const target = tag('target');
    const ceiling = 5; // hp_claim_rate_limit_max_per_member, as seeded
    for (let i = 0; i < ceiling; i++) {
      svc.enforceHistoricalPersonClaimLimit(`${target}_m${i}`, `198.51.100.${i + 1}`, target);
    }
    expect(() => svc.enforceHistoricalPersonClaimLimit(`${target}_m99`, '198.51.100.99', target))
      .toThrow(errors.RateLimitedError);
  });
});
