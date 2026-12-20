/**
 * A member confirming an old club at sign-up that may be one already listed. One
 * answer puts them in the listed club, another makes the old club its own, and
 * when it cannot be its own, sign-up still finishes and their Yes waits for an
 * administrator. Nobody is stopped, and no duplicate is listed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  createTestSessionJwt, insertClub, insertEvent, insertLegacyClubCandidate, insertLegacyPersonClubAffiliation, insertMember,
  insertOnboardingTask, insertTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4003');

let createApp: Awaited<ReturnType<typeof importApp>>;
let db: BetterSqlite3.Database;

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  db = new BetterSqlite3(dbPath);
  db.pragma('foreign_keys = ON');
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

/** A member with one club card left to answer, and a listed club in the same town. */
function scenario(word: string, names: { listed: string; old: string }) {
  const town = `Samecity ${word}`;
  const memberId = insertMember(db, {
    onboarding: 'none', id: `same-${word}`, slug: `same_${word}`, login_email: `same-${word}@example.com`,
    legacy_member_id: `lm-same-${word}`,
  });
  insertOnboardingTask(db, memberId, 'personal_details', 'completed');
  insertOnboardingTask(db, memberId, 'legacy_claim', 'completed');
  const listedId = insertClub(db, {
    id: `club-same-${word}`, name: names.listed, city: town, country: 'Finland',
    hashtag_tag_id: insertTag(db, { standard_type: 'club', tag_normalized: `#club_samecity_${word}` }),
  });
  const recordId = insertLegacyClubCandidate(db, {
    display_name: names.old, city: town, country: 'Finland', classification: 'onboarding_visible',
  });
  const cardId = insertLegacyPersonClubAffiliation(db, {
    legacy_member_id: `lm-same-${word}`, legacy_club_candidate_id: recordId, confidence_score: 0.9,
  });
  const cookie = `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
  return {
    memberId, listedId, recordId, cardId,
    page: () => request(createApp()).get('/register/wizard/club_affiliations').set('Cookie', cookie),
    answer: (sameClub: string) => request(createApp()).post('/register/wizard/club_affiliations/submit')
      .set('Cookie', cookie).type('form')
      .send({ kind: 'membership', candidateId: cardId, userDecision: 'confirm', activitySignal: 'active', sameClub }),
    clubs: () => (db.prepare(
      'SELECT club_id FROM member_club_affiliations WHERE member_id = ? AND is_current = 1',
    ).all(memberId) as Array<{ club_id: string }>).map((r) => r.club_id),
    mapped: () => (db.prepare('SELECT mapped_club_id AS id FROM legacy_club_candidates WHERE id = ?').get(recordId) as
      { id: string | null }).id,
    cardStatus: () => (db.prepare('SELECT resolution_status AS s FROM legacy_person_club_affiliations WHERE id = ?')
      .get(cardId) as { s: string }).s,
    step: () => (db.prepare(
      "SELECT state FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'club_affiliations'",
    ).get(memberId) as { state: string } | undefined)?.state,
  };
}

describe('a confirmed old club that may be one already listed', () => {
  it('offers the listed club as a choice on the card', async () => {
    const s = scenario('offer', { listed: 'Offer Crew', old: 'Offer Society' });
    expect((await s.page()).text).toMatch(new RegExp(`name="sameClub"[^>]*value="${s.listedId}"`));
  });

  it('puts the member in the listed club on "same", and merges nothing on one person\'s word', async () => {
    const s = scenario('yes', { listed: 'Yes Crew', old: 'Yes Society' });
    expect((await s.answer(s.listedId)).status).toBe(303);
    expect(s.clubs()).toEqual([s.listedId]);
    expect(s.mapped()).toBeNull();
    expect(s.step()).toBe('completed');
  });

  it('tells the administrator comparing the two records how many members said "same"', async () => {
    const s = scenario('told', { listed: 'Told Crew', old: 'Told Society' });
    const adminId = insertMember(db, {
      id: 'same-admin', slug: 'same_admin', login_email: 'same-admin@example.com', is_admin: 1,
    });
    const pair = () => request(createApp()).get('/admin/club-cleanup/combine')
      .query({ first: `club:${s.listedId}`, second: `old_record:${s.recordId}` })
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: adminId, role: 'admin' })}`);
    const said = /(\d+) members? said at sign-up/;
    const before = await pair();
    expect(before.status).toBe(200);
    expect(before.text).not.toMatch(said);
    await s.answer(s.listedId);
    expect((await pair()).text.match(said)?.[1]).toBe('1');
  });

  it.each(['different', 'unsure'])('makes the old club its own on "%s" when its name allows', async (choice) => {
    const s = scenario(choice, { listed: `Crew ${choice}`, old: `Society ${choice}` });
    expect((await s.answer(choice)).status).toBe(303);
    expect(s.mapped()).not.toBeNull();
    expect(s.mapped()).not.toBe(s.listedId);
    expect(s.clubs()).toEqual([s.mapped()]);
  });

  // A club a member brings back to life would otherwise open with no history.
  it('gives a club made at sign-up the events its old record hosted', async () => {
    const s = scenario('hosted', { listed: 'Hosted Crew', old: 'Hosted Society' });
    const eventId = insertEvent(db, { host_legacy_club_candidate_id: s.recordId });
    await s.answer('different');
    expect(s.mapped()).not.toBeNull();
    expect(db.prepare('SELECT host_club_id AS club, host_legacy_club_candidate_id AS record FROM events WHERE id = ?')
      .get(eventId)).toEqual({ club: s.mapped(), record: null });
  });

  it('finishes the step and holds the Yes for an administrator when the name is already taken', async () => {
    const s = scenario('taken', { listed: 'Täken Crew', old: 'Taken Crew' });
    expect((await s.answer('different')).status).toBe(303);
    expect(s.step()).toBe('completed');
    expect(s.cardStatus()).toBe('needs_review');
    expect(s.mapped()).toBeNull();
    expect(s.clubs()).toEqual([]);
  });

  it('ignores a listed club the card never offered', async () => {
    const s = scenario('forged', { listed: 'Forged Crew', old: 'Forged Society' });
    const elsewhere = insertClub(db, { id: 'club-same-elsewhere', name: 'Elsewhere', city: 'Faraway', country: 'Finland' });
    await s.answer(elsewhere);
    expect(s.clubs()).not.toContain(elsewhere);
  });
});
