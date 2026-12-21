/**
 * Every claim persona produces the claim-step outcome it promises.
 *
 * The catalog is seeded whole, as /dev/personas seeds it, because the claim
 * step's name key scans every account and record and one persona's rows can
 * reach another's. Each claim persona is then matched through the real matching
 * service, and its card's status, confidence and evidence strength are asserted
 * against what its catalog text tells a tester to expect.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { CANONICAL_PERSONAS } from '../../src/testkit/canonicalPersonas';
import { seedPersona } from '../../src/testkit/personaFactory';
import { insertMemberDeclaredAnchor } from '../fixtures/factories';

const { dbPath } = setTestEnv('3405');

let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let matching: typeof import('../../src/services/legacyMatchingService').legacyMatchingService;

beforeAll(async () => {
  db = createTestDb(dbPath);
  for (const spec of CANONICAL_PERSONAS) {
    if (!spec.blockedBy) seedPersona(db, spec);
  }
  matching = (await import('../../src/services/legacyMatchingService')).legacyMatchingService;
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

function resultFor(slug: string) {
  const evidence = matching.readMemberEvidence(`member_persona_${slug}`);
  if (!evidence) throw new Error(`no evidence for persona ${slug}`);
  return matching.match(evidence);
}

function shownFor(slug: string) {
  return matching.shownCandidates(resultFor(slug));
}

function accountCard(slug: string) {
  return resultFor(slug).candidates.find((c) => c.accountId === `legmem_persona_${slug}`);
}

describe('claim personas reach the outcomes their catalog text promises', () => {
  // Defect caught: a tester following the email-pair persona finds a weaker or
  // unclaimable card, or one that records the wrong evidence strength.
  it('the email-matched pair is one strong claimable card at the sign-in address strength', () => {
    const c = accountCard('claim_email_pair');
    expect(c).toMatchObject({ status: 'claimable', confidence: 'high', curatedPair: true });
    expect(matching.evidenceStrength(c!)).toBe('currently_controls_modern_email_matching_legacy');
    expect(shownFor('claim_email_pair')).toHaveLength(1);
  });

  // Defect caught: an old account with no record, found by name alone, offers
  // a claim control.
  it('an account with no record found by name alone needs an administrator', () => {
    expect(accountCard('claim_old_email')).toMatchObject({
      status: 'needs_admin', refusal: 'uncorroborated', recordId: null,
    });
  });

  // Defect caught: a record found by name alone carries its linked old account
  // away with it, or the pair stays stuck once the tester adds the address the
  // catalog text names.
  it('a record with a linked account needs proof on that account, and the old address gives it', () => {
    expect(accountCard('claim_name_only')).toMatchObject({
      status: 'needs_admin', refusal: 'uncorroborated', curatedPair: true,
    });
    insertMemberDeclaredAnchor(db, {
      member_id: 'member_persona_claim_name_only', anchor_type: 'old_email', anchor_value: 'jo.cardonly@legacy.test',
    });
    const c = accountCard('claim_name_only');
    expect(c).toMatchObject({ status: 'claimable', corroborated: true, curatedPair: true });
    expect(matching.evidenceStrength(c!)).toBe('declared_anchor_only');
  });

  // Defect caught: the old-email persona stays stuck after the tester adds the
  // address its catalog text names, or claims at the sign-in address strength.
  it('declaring the old address the catalog names makes the account claimable at the declared strength', () => {
    insertMemberDeclaredAnchor(db, {
      member_id: 'member_persona_claim_old_email', anchor_type: 'old_email', anchor_value: 'pat.match@legacy.test',
    });
    const c = accountCard('claim_old_email');
    expect(c).toMatchObject({ status: 'claimable', confidence: 'high' });
    expect(matching.evidenceStrength(c!)).toBe('declared_anchor_only');
  });

  // Defect caught: a record with no account behind it is not claimable on the
  // name, or a nickname record is reported as strong as an exact one.
  it('records with no account are claimable on the name, exact as possible and nickname as weakest', () => {
    const exact = resultFor('claim_record_only').candidates
      .find((c) => c.recordId === 'person_persona_claim_record_only_rec');
    expect(exact).toMatchObject({ status: 'claimable', confidence: 'medium', accountId: null });
    const nickname = resultFor('claim_record_nickname').candidates
      .find((c) => c.recordId === 'person_persona_claim_record_nickname_rec');
    expect(nickname).toMatchObject({ status: 'claimable', confidence: 'low', nameAgreement: 'variant' });
  });

  // Defect caught: the married-name card offers a plain claim, or names the
  // wrong surname on its "I used the surname" control.
  it('the married-name account offers the surname it carries', () => {
    expect(accountCard('claim_married_name')).toMatchObject({
      status: 'needs_former_surname', corroborated: true,
      surname: { passes: false, differingSurname: 'Oldname' },
    });
  });

  // Defect caught: a split pair shows as one card, or one half is unclaimable.
  it('an account and record the pipeline left unlinked show as two claimable cards', () => {
    const shown = shownFor('claim_split_pair');
    expect(shown.map((c) => c.status)).toEqual(['claimable', 'claimable']);
    expect(shown.some((c) => c.accountId === 'legmem_persona_claim_split_pair' && c.recordId === null)).toBe(true);
    expect(shown.some((c) => c.recordId === 'person_persona_claim_split_pair_rec' && c.accountId === null)).toBe(true);
  });

  // Defect caught: a shared address corroborates one of the accounts it sits on,
  // or the administrator is not told it is shared.
  it('a sign-in address on two accounts corroborates neither and is reported', () => {
    const result = resultFor('claim_shared_email');
    expect(result.candidates.find((c) => c.accountId === 'legmem_persona_claim_shared_email'))
      .toMatchObject({ status: 'needs_admin' });
    expect(result.ambiguousAddresses).toEqual([{ address: { kind: 'login' }, accountCount: 2 }]);
  });

  // Defect caught: the last-attempt persona's account is claimable before the
  // tester corrects the date, so the journey proves nothing.
  it('the misdated account needs an administrator until the date is corrected', () => {
    expect(accountCard('claim_last_attempt')).toMatchObject({ status: 'needs_admin', dob: 'mismatch' });
  });

  // Defect caught: namesakes are hidden, or ordered with the weaker one first.
  it('namesakes all show, the email-matched one first', () => {
    const shown = shownFor('claim_namesakes');
    expect(shown).toHaveLength(2);
    expect(shown[0]).toMatchObject({ accountId: 'legmem_persona_claim_namesakes', confidence: 'high' });
    expect(shown[1]).toMatchObject({ recordId: 'person_persona_claim_namesakes_alt_1', confidence: 'medium' });
  });

  // Defect caught: an account under a different first name is never reached by
  // its exact date, or a mismatched date blocks an email-corroborated claim.
  it('a date of birth corroborates or fails to, and never blocks', () => {
    const dobOnly = accountCard('claim_dob_only');
    expect(dobOnly).toMatchObject({ status: 'claimable', confidence: 'medium', dob: 'identical' });
    expect(dobOnly!.hits.map((h) => h.key)).toEqual(['surname_dob']);
    // The email-matched pair carries a different date of birth on its old account.
    expect(accountCard('claim_email_pair')).toMatchObject({ status: 'claimable', dob: 'mismatch', confidence: 'high' });
  });

  // Defect caught: a persona meant to show an empty claim step shows a card.
  it('the never-had-one and conflict-prompt personas show no card', () => {
    expect(shownFor('onb_partial')).toEqual([]);
    expect(shownFor('claim_conflict_prompt')).toEqual([]);
  });

  // Defect caught: a persona whose claim waits for onboarding to finish holds
  // one the claim rules refuse, so its club cards vanish and its page shows
  // "no past club" in place of what the tester came to try.
  it('every persona holding a claim holds one the rules accept, but the one meant to lose it', () => {
    const held = db.prepare(
      "SELECT member_id FROM member_onboarding_tasks WHERE task_type = 'legacy_claim' AND json_extract(answer_json, '$.claim') IS NOT NULL",
    ).all() as Array<{ member_id: string }>;
    const refused = held.map((r) => r.member_id.replace('member_persona_', ''))
      .filter((slug) => accountCard(slug)?.status !== 'claimable');
    expect(held.length).toBeGreaterThan(5);
    expect(refused).toEqual(['claim_race_lost']);
  });

  // Defect caught: the persona meant to show the "already claimed" notice
  // reaches no held record, so its page shows nothing to test.
  it('the conflict-prompt persona reaches the pair another member holds', () => {
    const held = matching.heldCandidates(resultFor('claim_conflict_prompt'));
    expect(held.map((c) => c.accountId)).toEqual(['legmem_persona_legacy_linked']);
  });
});
