/**
 * Persona factory (seedPersona) composition + harness containment.
 *
 * Verifies the composition primitive builds the member-plus-supporting-rows
 * shape for each spec dimension, stamps the grep-able detection markers, and
 * keeps the seed runner behind the persona secrets' production import guard.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { seedPersona, PERSONA_SEED_REASON_CODE } from '../../src/testkit/personaFactory';
import {
  insertMember,
  insertWorkQueueItem,
  insertMemberMessage,
} from '../../src/testkit/personaRowBuilders';
import { insertSystemConfig } from '../fixtures/factories';

// A second, deliberately empty database for the one builder branch that depends
// on NO administrator existing yet. Declared first so the primary path is the
// one left in the environment.
const { dbPath: noAdminDbPath } = setTestEnv('3403');
const { dbPath } = setTestEnv('3402');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
let db: BetterSqlite3.Database;

beforeAll(() => {
  db = createTestDb(dbPath);
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

describe('seedPersona — composition by dimension', () => {
  it('tier0 spec produces a member with no tier grant', () => {
    const p = seedPersona(db, { slug: 'fac_t0', displayName: 'Fac T0', tier: 'tier0', testingUsage: 'Factory composition check.', coverageNotes: ['t0'] });
    expect(p.memberId).toBe('member_persona_fac_t0');
    const member = db.prepare(`SELECT is_admin FROM members WHERE id = ?`).get(p.memberId) as { is_admin: number };
    expect(member.is_admin).toBe(0);
    const grants = db.prepare(`SELECT COUNT(*) c FROM member_tier_grants WHERE member_id = ?`).get(p.memberId) as { c: number };
    expect(grants.c).toBe(0);
  });

  it('tier1 spec with payment produces tier grant (marked) + payment row', () => {
    const p = seedPersona(db, {
      slug: 'fac_t1', displayName: 'Fac T1', tier: 'tier1',
      payments: [{ type: 'membership', status: 'succeeded', purchasedTier: 'tier1' }],
      testingUsage: 'Factory composition check.', coverageNotes: ['t1', 'payment'],
    });
    const grant = db.prepare(
      `SELECT new_tier_status, reason_code FROM member_tier_grants WHERE member_id = ?`,
    ).get(p.memberId) as { new_tier_status: string; reason_code: string };
    expect(grant.new_tier_status).toBe('tier1');
    expect(grant.reason_code).toBe(PERSONA_SEED_REASON_CODE);
    const pay = db.prepare(`SELECT COUNT(*) c FROM payments WHERE member_id = ?`).get(p.memberId) as { c: number };
    expect(pay.c).toBe(1);
  });

  it('gallery spec produces an empty member-owned named gallery (media is uploaded through the UI, never seeded)', () => {
    const p = seedPersona(db, {
      slug: 'fac_gallery', displayName: 'Fac Gallery', tier: 'tier1',
      gallery: { name: 'My Best Shots' },
      testingUsage: 'Factory composition check.', coverageNotes: ['member named gallery'],
    });
    const gallery = db.prepare(
      `SELECT name, is_default FROM member_galleries WHERE owner_member_id = ?`,
    ).get(p.memberId) as { name: string; is_default: number };
    expect(gallery.name).toBe('My Best Shots');
    expect(gallery.is_default).toBe(0);
    const media = db.prepare(
      `SELECT COUNT(*) c FROM media_items WHERE uploader_member_id = ? AND is_avatar = 0 AND moderation_status = 'active'`,
    ).get(p.memberId) as { c: number };
    expect(media.c).toBe(0);
    // No media is seeded, so the gallery's #by_<slug> criteria tag resolves to
    // zero items until a real upload tags one.
    const tagged = db.prepare(`
      SELECT COUNT(*) c
      FROM member_gallery_tags mgt
      JOIN media_tags mt ON mt.tag_id = mgt.tag_id
      JOIN member_galleries g ON g.id = mgt.gallery_id
      WHERE g.owner_member_id = ?
    `).get(p.memberId) as { c: number };
    expect(tagged.c).toBe(0);
  });

  it('admin spec sets is_admin=1', () => {
    const p = seedPersona(db, { slug: 'fac_admin', displayName: 'Fac Admin', tier: 'tier2', isAdmin: true, testingUsage: 'Factory composition check.', coverageNotes: ['admin'] });
    const member = db.prepare(`SELECT is_admin FROM members WHERE id = ?`).get(p.memberId) as { is_admin: number };
    expect(member.is_admin).toBe(1);
  });

  it('linked legacy spec produces legacy_member + historical_person + claimed link', () => {
    const p = seedPersona(db, {
      slug: 'fac_legacy', displayName: 'Fac Legacy', tier: 'tier0',
      legacy: { linked: true, realName: 'Legacy Linked' }, testingUsage: 'Factory composition check.', coverageNotes: ['legacy-claim'],
    });
    expect(p.legacyMemberId).toBeDefined();
    expect(p.personId).toBeDefined();
    const member = db.prepare(`SELECT legacy_member_id FROM members WHERE id = ?`).get(p.memberId) as { legacy_member_id: string | null };
    expect(member.legacy_member_id).toBe(p.legacyMemberId);
    const legacy = db.prepare(`SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?`).get(p.legacyMemberId!) as { claimed_by_member_id: string | null };
    expect(legacy.claimed_by_member_id).toBe(p.memberId);
    const hp = db.prepare(`SELECT COUNT(*) c FROM historical_persons WHERE legacy_member_id = ?`).get(p.legacyMemberId!) as { c: number };
    expect(hp.c).toBe(1);
  });

  it('club-leader spec produces club affiliation + leadership signal', () => {
    const p = seedPersona(db, {
      slug: 'fac_leader', displayName: 'Fac Leader', tier: 'tier1',
      club: { clubName: 'Fac Club', leader: true }, testingUsage: 'Factory composition check.', coverageNotes: ['club-leader'],
    });
    expect(p.clubId).toBeDefined();
    // Defect caught: a seeded club's public address is a random code, where a
    // real club's says its country and name.
    const clubTag = db.prepare(`SELECT t.tag_normalized FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?`)
      .get(p.clubId!) as { tag_normalized: string };
    expect(clubTag.tag_normalized).toBe('#club_usa_fac_club');
    const aff = db.prepare(`SELECT COUNT(*) c FROM member_club_affiliations WHERE member_id = ? AND club_id = ?`).get(p.memberId, p.clubId!) as { c: number };
    expect(aff.c).toBe(1);
    const leader = db.prepare(`SELECT id FROM club_bootstrap_leaders WHERE claimed_member_id = ?`).get(p.memberId) as { id: string } | undefined;
    expect(leader?.id).toBeDefined();
    const signal = db.prepare(`SELECT COUNT(*) c FROM club_bootstrap_leader_signals WHERE bootstrap_leader_id = ?`).get(leader!.id) as { c: number };
    expect(signal.c).toBeGreaterThan(0);
    // Defect caught: the leader's own old account is left unclaimed, so it
    // shows as a claimable stranger in the administrators' legacy-account search.
    const account = db.prepare(`SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?`)
      .get('legmem_persona_fac_leader_club') as { claimed_by_member_id: string | null };
    expect(account).toEqual({ claimed_by_member_id: p.memberId });
    const member = db.prepare(`SELECT legacy_member_id FROM members WHERE id = ?`).get(p.memberId) as { legacy_member_id: string | null };
    expect(member).toEqual({ legacy_member_id: 'legmem_persona_fac_leader_club' });
  });

  it('onboardingTasks spec writes per-task state with completed_at only on completed', () => {
    const p = seedPersona(db, {
      slug: 'fac_onb', displayName: 'Fac Onb', tier: 'tier0',
      onboardingTasks: { personal_details: 'completed', legacy_claim: 'pending', club_affiliations: 'pending' },
      testingUsage: 'Factory composition check.', coverageNotes: ['partial wizard'],
    });
    const rows = db.prepare(
      `SELECT task_type, state, completed_at FROM member_onboarding_tasks WHERE member_id = ? ORDER BY task_type`,
    ).all(p.memberId) as { task_type: string; state: string; completed_at: string | null }[];
    expect(rows).toEqual([
      { task_type: 'club_affiliations', state: 'pending', completed_at: null },
      { task_type: 'legacy_claim', state: 'pending', completed_at: null },
      { task_type: 'personal_details', state: 'completed', completed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
    ]);
  });

  it('legacy spec with legacyEmail seeds the legacy_members email anchor', () => {
    const p = seedPersona(db, {
      slug: 'fac_legemail', displayName: 'Fac LegEmail', tier: 'tier0',
      legacy: { linked: false, legacyEmail: 'anchor@legacy.test' }, testingUsage: 'Factory composition check.', coverageNotes: ['old address as a matching key'],
    });
    const legacy = db.prepare(`SELECT legacy_email FROM legacy_members WHERE legacy_member_id = ?`).get(p.legacyMemberId!) as { legacy_email: string | null };
    expect(legacy.legacy_email).toBe('anchor@legacy.test');
    const member = db.prepare(`SELECT legacy_member_id FROM members WHERE id = ?`).get(p.memberId) as { legacy_member_id: string | null };
    expect(member.legacy_member_id).toBeNull();
  });

  it('linked legacy spec preserves legacyEmail through the claim upsert', () => {
    const p = seedPersona(db, {
      slug: 'fac_leglinked', displayName: 'Fac LegLinked', tier: 'tier0',
      legacy: { linked: true, legacyEmail: 'kept@legacy.test' }, testingUsage: 'Factory composition check.', coverageNotes: ['linked + email'],
    });
    const legacy = db.prepare(`SELECT legacy_email, claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?`).get(p.legacyMemberId!) as { legacy_email: string | null; claimed_by_member_id: string | null };
    expect(legacy.legacy_email).toBe('kept@legacy.test');
    expect(legacy.claimed_by_member_id).toBe(p.memberId);
  });

  it('a negative activePlayer offset writes a lapsed Active Player grant', () => {
    const before = Date.now();
    const p = seedPersona(db, {
      slug: 'fac_ap', displayName: 'Fac AP', tier: 'tier0',
      activePlayer: { expiresInDays: -7 }, testingUsage: 'Factory composition check.', coverageNotes: ['expired AP'],
    });
    const grant = db.prepare(
      `SELECT change_type, new_active_player_expires_at FROM active_player_grants WHERE member_id = ?`,
    ).get(p.memberId) as { change_type: string; new_active_player_expires_at: string } | undefined;
    expect(grant?.change_type).toBe('grant');
    const expiry = new Date(grant!.new_active_player_expires_at).getTime();
    // Seven days before seed time, to the day: the offset is resolved against
    // the clock at seed time, not a date frozen into the catalog.
    expect(Math.round((before - expiry) / 86_400_000)).toBe(7);
  });

  it('a positive activePlayer offset writes a grant that is still current', () => {
    const before = Date.now();
    const p = seedPersona(db, {
      slug: 'fac_ap_current', displayName: 'Fac AP Current', tier: 'tier0',
      activePlayer: { expiresInDays: 365 }, testingUsage: 'Factory composition check.', coverageNotes: ['current AP'],
    });
    const grant = db.prepare(
      `SELECT new_active_player_expires_at FROM active_player_grants WHERE member_id = ?`,
    ).get(p.memberId) as { new_active_player_expires_at: string } | undefined;
    const expiry = new Date(grant!.new_active_player_expires_at).getTime();
    expect(expiry).toBeGreaterThan(before);
    expect(Math.round((expiry - before) / 86_400_000)).toBe(365);
  });

  it('clubs spec writes one affiliation per club with current/former flags', () => {
    const p = seedPersona(db, {
      slug: 'fac_multiclub', displayName: 'Fac MultiClub', tier: 'tier1',
      clubs: [
        { clubName: 'Current Primary', current: true, primary: true },
        { clubName: 'Former Club', current: false },
      ],
      testingUsage: 'Factory composition check.', coverageNotes: ['multi-club'],
    });
    const affs = db.prepare(
      `SELECT is_current, is_primary FROM member_club_affiliations WHERE member_id = ? ORDER BY is_current DESC`,
    ).all(p.memberId) as { is_current: number; is_primary: number }[];
    expect(affs).toEqual([
      { is_current: 1, is_primary: 1 },
      { is_current: 0, is_primary: 0 },
    ]);
  });

  it('mailingList spec creates the parent list and a subscription row at the given status', () => {
    const p = seedPersona(db, {
      slug: 'fac_ml', displayName: 'Fac ML', tier: 'tier1',
      mailingList: { listSlug: 'fac_list', status: 'unsubscribed' }, testingUsage: 'Factory composition check.', coverageNotes: ['mailing list'],
    });
    const sub = db.prepare(
      `SELECT mailing_list_id, status FROM mailing_list_subscriptions WHERE member_id = ?`,
    ).get(p.memberId) as { mailing_list_id: string; status: string } | undefined;
    expect(sub).toEqual({ mailing_list_id: 'fac_list', status: 'unsubscribed' });
    const list = db.prepare(`SELECT COUNT(*) c FROM mailing_lists WHERE slug = 'fac_list'`).get() as { c: number };
    expect(list.c).toBe(1);
  });

  it('legacyClubCandidates spec writes candidate + affiliation rows in each resolution state', () => {
    const p = seedPersona(db, {
      slug: 'fac_clubcards', displayName: 'Fac Cards', tier: 'tier0',
      legacy: { linked: false, realName: 'Fac Cards' },
      legacyClubCandidates: [
        { clubName: 'Pending Club', classification: 'onboarding_visible', resolutionStatus: 'pending' },
        { clubName: 'Declined Club', resolutionStatus: 'rejected' },
        { clubName: 'Resolved Club', resolutionStatus: 'confirmed_current', mapped: true },
        { clubName: 'Junk Club', classification: 'junk' },
      ],
      testingUsage: 'Factory composition check.', coverageNotes: ['club candidate states'],
    });
    const affs = db.prepare(
      `SELECT a.resolution_status AS status, a.resolved_club_id AS resolved,
              c.classification AS cls, c.mapped_club_id AS mapped, c.display_name AS name
         FROM legacy_person_club_affiliations a
         JOIN legacy_club_candidates c ON c.id = a.legacy_club_candidate_id
        WHERE a.historical_person_id = ?
        ORDER BY c.display_name`,
    ).all(p.personId) as Array<{ status: string; resolved: string | null; cls: string; mapped: string | null; name: string }>;
    const byName = Object.fromEntries(affs.map((r) => [r.name, r]));
    expect(Object.keys(byName).sort()).toEqual(['Declined Club', 'Junk Club', 'Pending Club', 'Resolved Club']);
    expect(byName['Pending Club'].status).toBe('pending');
    expect(byName['Pending Club'].cls).toBe('onboarding_visible');
    expect(byName['Declined Club'].status).toBe('rejected');
    // confirmed_current must carry a resolved club (schema CHECK).
    expect(byName['Resolved Club'].status).toBe('confirmed_current');
    expect(byName['Resolved Club'].resolved).not.toBeNull();
    // junk + null mapped_club_id is the suppressed-card shape.
    expect(byName['Junk Club'].cls).toBe('junk');
    expect(byName['Junk Club'].mapped).toBeNull();
  });

  it('legacyClubCandidates without a legacy identity throws', () => {
    expect(() =>
      seedPersona(db, {
        slug: 'fac_clubcards_nolegacy', displayName: 'No Legacy', tier: 'tier0',
        legacyClubCandidates: [{ clubName: 'Orphan' }],
        testingUsage: 'Factory composition check.', coverageNotes: ['guard'],
      }),
    ).toThrow(/legacy identity/);
  });
});

describe('work-queue item and administrator-question builders', () => {
  it('mints an open member-scoped queue item that satisfies the table constraints', () => {
    const memberId = insertMember(db, { slug: 'wq_subject_1' });
    const id = insertWorkQueueItem(db, { entity_id: memberId, reason_text: 'Asked for help' });
    const row = db.prepare(
      `SELECT task_type, entity_type, entity_id, status,
              opened_at, reason_text, resolved_at, resolved_by_member_id
         FROM work_queue_items WHERE id = ?`,
    ).get(id) as {
      task_type: string; entity_type: string; entity_id: string;
      status: string; opened_at: string; reason_text: string;
      resolved_at: string | null; resolved_by_member_id: string | null;
    };
    expect(row.entity_type).toBe('member');
    expect(row.entity_id).toBe(memberId);
    expect(row.status).toBe('open');
    expect(row.opened_at).toBeTruthy();
    expect(row.reason_text).toBe('Asked for help');
    expect(row.resolved_at).toBeNull();
    expect(row.resolved_by_member_id).toBeNull();
  });

  it('mints an already-resolved item when given a resolver', () => {
    const subject = insertMember(db, { slug: 'wq_subject_2' });
    const resolver = insertMember(db, { slug: 'wq_resolver_2', is_admin: 1 });
    const id = insertWorkQueueItem(db, {
      entity_id: subject,
      status: 'resolved',
      resolved_at: '2026-01-01T00:00:00.000Z',
      resolved_by_member_id: resolver,
    });
    const row = db.prepare(
      `SELECT status, resolved_by_member_id FROM work_queue_items WHERE id = ?`,
    ).get(id) as { status: string; resolved_by_member_id: string };
    expect(row.status).toBe('resolved');
    expect(row.resolved_by_member_id).toBe(resolver);
  });

  it('hangs a question off an existing administrator rather than conjuring another', () => {
    insertMember(db, { slug: 'mmsg_admin_1', is_admin: 1 });
    const recipient = insertMember(db, { slug: 'mmsg_recipient_1' });
    const itemId = insertWorkQueueItem(db, { entity_id: recipient });
    const before = (db.prepare(`SELECT COUNT(*) c FROM members`).get() as { c: number }).c;

    const id = insertMemberMessage(db, {
      recipient_member_id: recipient,
      work_queue_item_id: itemId,
      subject: 'A question',
      body_text: 'Please confirm.',
    });

    const row = db.prepare(
      `SELECT sender_admin_member_id, status, expected_answer_kind, answered_at
         FROM member_messages WHERE id = ?`,
    ).get(id) as {
      sender_admin_member_id: string; status: string;
      expected_answer_kind: string; answered_at: string | null;
    };
    const senderIsAdmin = db.prepare(
      `SELECT is_admin FROM members WHERE id = ?`,
    ).get(row.sender_admin_member_id) as { is_admin: number };
    expect(senderIsAdmin.is_admin).toBe(1);
    expect(row.status).toBe('sent');
    expect(row.answered_at).toBeNull();
    // No new member row: the builder reused one that was already there.
    const after = (db.prepare(`SELECT COUNT(*) c FROM members`).get() as { c: number }).c;
    expect(after).toBe(before);
    expect(row.sender_admin_member_id, 'never the recipient').not.toBe(recipient);
  });
});

describe('the question builder on a database holding no administrator', () => {
  let emptyDb: BetterSqlite3.Database;

  beforeAll(() => {
    emptyDb = createTestDb(noAdminDbPath);
  });

  afterAll(() => {
    emptyDb.close();
    cleanupTestDb(noAdminDbPath);
  });

  it('stands one up, because a question with no sender is not a state the application can produce', () => {
    const recipient = insertMember(emptyDb, { slug: 'lone_recipient' });
    const itemId = insertWorkQueueItem(emptyDb, { entity_id: recipient });
    expect(
      (emptyDb.prepare(`SELECT COUNT(*) c FROM members WHERE is_admin = 1`).get() as { c: number }).c,
      'no administrator exists yet',
    ).toBe(0);

    const id = insertMemberMessage(emptyDb, {
      recipient_member_id: recipient,
      work_queue_item_id: itemId,
    });

    const row = emptyDb.prepare(
      `SELECT sender_admin_member_id FROM member_messages WHERE id = ?`,
    ).get(id) as { sender_admin_member_id: string };
    const sender = emptyDb.prepare(
      `SELECT id, is_admin FROM members WHERE id = ?`,
    ).get(row.sender_admin_member_id) as { id: string; is_admin: number } | undefined;
    expect(sender, 'the dependent administrator row was created').toBeTruthy();
    expect(sender!.is_admin).toBe(1);
    expect(sender!.id).not.toBe(recipient);
  });
});

describe('seedPersona — detection markers', () => {
  it('writes a grep-able tier-grant reason_code and a seed audit action_type', () => {
    const p = seedPersona(db, { slug: 'fac_marker', displayName: 'Fac Marker', tier: 'tier1', testingUsage: 'Factory composition check.', coverageNotes: ['markers'] });
    const grant = db.prepare(
      `SELECT COUNT(*) c FROM member_tier_grants WHERE member_id = ? AND reason_code = 'dev_persona_seed.tier_grant'`,
    ).get(p.memberId) as { c: number };
    expect(grant.c).toBe(1);
    const audit = db.prepare(
      `SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ? AND action_type = 'testkit.persona_seed'`,
    ).get(p.memberId) as { c: number };
    expect(audit.c).toBe(1);
  });

  // Defect caught: the seed writes an audit row about a persona still in
  // signup, so administrators see a prospective member in the audit log, which
  // the design forbids, and the abandoned-signup job refuses to delete it.
  it('writes no seed audit row for a persona still in signup', () => {
    const p = seedPersona(db, {
      slug: 'fac_prospective', displayName: 'Fac Prospective', tier: 'tier0',
      onboardingTasks: { personal_details: 'completed', legacy_claim: 'pending' },
      testingUsage: 'Factory composition check.', coverageNotes: ['prospective'],
    });
    const audit = db.prepare(
      `SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ?`,
    ).get(p.memberId) as { c: number };
    expect(audit.c).toBe(0);
  });
});

describe('persona harness — single-source containment', () => {
  it('the seed runner inherits the production import guard by importing personaSecrets', () => {
    const source = readFileSync(path.resolve(REPO_ROOT, 'src', 'testkit', 'personaSeedRunner.ts'), 'utf8');
    expect(source).toMatch(/from '\.\/personaSecrets'/);
  });
});

describe('seedPersona — the configured deletion grace length', () => {
  // Defect caught: the grace pair ignores the grace length this database is
  // configured with, so after an administrator changes it the open persona can
  // fall due for erasure, or the elapsed one stop being due.
  it('places the open and elapsed grace personas around the configured length', () => {
    insertSystemConfig(db, { config_key: 'member_cleanup_grace_days', value_json: '120' });
    const daysFromNow = (iso: string) => Math.round((Date.parse(iso) - Date.now()) / 86_400_000);
    const open = seedPersona(db, {
      slug: 'fac_grace_open', displayName: 'Fac Graceopen', tier: 'tier0', deletionState: 'grace_open',
      testingUsage: 'Factory composition check.', coverageNotes: ['grace open'],
    });
    const elapsed = seedPersona(db, {
      slug: 'fac_grace_gone', displayName: 'Fac Gracegone', tier: 'tier0', deletionState: 'grace_elapsed',
      testingUsage: 'Factory composition check.', coverageNotes: ['grace elapsed'],
    });
    const read = (id: string) => db.prepare(`SELECT deleted_at, deletion_grace_expires_at FROM members WHERE id = ?`)
      .get(id) as { deleted_at: string; deletion_grace_expires_at: string };
    expect(daysFromNow(read(open.memberId).deletion_grace_expires_at)).toBe(119);
    expect(daysFromNow(read(elapsed.memberId).deletion_grace_expires_at)).toBe(-1);
    expect(daysFromNow(read(elapsed.memberId).deleted_at)).toBe(-121);
  });
});
