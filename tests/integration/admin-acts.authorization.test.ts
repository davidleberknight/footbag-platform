/**
 * Every act only an administrator may commit asks the member row, at the write,
 * whether the person acting holds the role, so a request that reached the
 * service past the route gate is refused and leaves nothing behind.
 *
 * Each act is tried by an ordinary member first and by an administrator second:
 * the second shows the first was refused for who asked, not for what they sent.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertHistoricalPerson, insertMediaItem } from '../fixtures/factories';
import { isoDaysAgo, isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('7716');

const ADMIN = 'aa_admin';
const ORDINARY = 'aa_ordinary';
const REASON = 'as the member asked';

let db: BetterSqlite3.Database;

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: ADMIN, display_name: 'Ada Admin', real_name: 'Ada Admin', login_email: 'aa-admin@example.com', is_admin: 1 });
  insertMember(db, { id: ORDINARY, slug: ORDINARY, display_name: 'Ola Ordinary', real_name: 'Ola Ordinary', login_email: 'aa-ordinary@example.com' });
  await importApp();
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

/** Every table's rows, so a refusal that wrote anywhere at all is seen. */
function everyRow(): Record<string, unknown[]> {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as Array<{ name: string }>;
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

type MemberOverrides = Parameters<typeof insertMember>[1];

interface Act {
  /** What the member's row holds before the act. */
  over?: MemberOverrides;
  /** Anything else the act needs on file. */
  seed?: (memberId: string) => void;
  run: (actorId: string, memberId: string) => unknown;
}

const day = (iso: string) => iso.slice(0, 10);

async function acts(): Promise<Record<string, Act>> {
  const tiering = await import('../../src/services/membershipTieringService');
  const { correctExpiry } = await import('../../src/services/activePlayerService');
  const { identityAccessService } = await import('../../src/services/identityAccessService');
  const { memberService } = await import('../../src/services/memberService');
  const { adminMemberService } = await import('../../src/services/adminMemberService');
  const { deceasedMarkingService } = await import('../../src/services/deceasedMarkingService');
  const { getDefaultAccountDeletionService } = await import('../../src/services/accountDeletionService');
  const { memberDisciplineService } = await import('../../src/services/memberDisciplineService');
  const { adminHistoricalRecordService } = await import('../../src/services/adminHistoricalRecordService');

  const record = (memberId: string) => `hp-${memberId}`;
  const seedRecord = (memberId: string) => {
    insertHistoricalPerson(db, { person_id: record(memberId), person_name: `Record ${memberId}` });
  };

  return {
    'granting the administrator role': { run: (a, m) => tiering.grantAdminRole(a, m, REASON) },
    'revoking the administrator role': { over: { is_admin: 1 }, run: (a, m) => tiering.revokeAdminRole(a, m, REASON) },
    'granting an honor': { run: (a, m) => tiering.applyHonorGrant(a, m, 'hof', 2004) },
    'removing an honor': { seed: (m) => { tiering.applyHonorGrant(ADMIN, m, 'hof', 2004); }, run: (a, m) => tiering.removeHonorGrant(a, m, 'hof', REASON) },
    'putting a member on the board': { run: (a, m) => tiering.setGovernanceTier3(a, m, REASON) },
    'taking a member off the board': { seed: (m) => { tiering.setGovernanceTier3(ADMIN, m, REASON); }, run: (a, m) => tiering.removeGovernanceTier3(a, m, REASON) },
    'correcting a tier': { run: (a, m) => tiering.adminOverride(a, m, 'tier1', REASON) },
    'correcting an Active Player expiry': { run: (a, m) => correctExpiry(a, m, isoDaysFromNow(90), REASON) },
    'correcting names': {
      run: (a, m) => identityAccessService.correctMemberNames(a, m, { givenNames: 'New', familyName: 'Person', displayName: 'New Person' }, REASON),
    },
    'correcting a profile URL': { run: (a, m) => identityAccessService.correctMemberSlug(a, m, `${m}_moved_person`, REASON) },
    'replacing a login email': { run: (a, m) => identityAccessService.replaceLoginEmail(a, m, `${m}.new@example.com`, REASON) },
    'sending a password reset link': {
      over: { email_status: 'bounced' },
      run: (a, m) => identityAccessService.sendResetLinkByAdministrator(a, m),
    },
    'undoing a claim': {
      seed: (m) => {
        seedRecord(m);
        db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(record(m), m);
      },
      run: (a, m) => identityAccessService.undoClaim(a, m, REASON),
    },
    'correcting a profile': {
      run: (a, m) => memberService.updateOwnProfile(m, {
        bio: '', city: 'Helsinki', region: '', country: 'Finland', phone: '', whatsapp: '',
        emailVisibility: 'private', phoneVisible: '0', whatsappVisible: '0', searchable: '1',
        firstCompetitionYear: '', birthDay: '4', birthMonth: '7', birthYear: '1980',
        showCompetitiveResults: '1', showFirstCompetitionYear: '0', showGender: '0', gender: 'undisclosed', links: [],
      }, { kind: 'administrator', memberId: a, reason: REASON }),
    },
    'clearing a biography': {
      over: { bio: 'My own words' },
      run: (a, m) => memberService.clearBioByAdministrator(m, { memberId: a, reason: REASON }),
    },
    'removing a profile picture': {
      seed: (m) => { insertMediaItem(db, { uploader_member_id: m, is_avatar: 1, tags: [`#by_${m}`] }); },
      run: (a, m) => adminMemberService.applyAvatarRemoval(a, m, REASON),
    },
    'marking a member deceased': { run: (a, m) => deceasedMarkingService.markDeceased(a, m) },
    'reversing a deceased marking': {
      over: { is_deceased: 1, deceased_at: isoDaysAgo(3) },
      run: (a, m) => deceasedMarkingService.revertDeceased(a, m),
    },
    'marking a competition record deceased': {
      seed: seedRecord,
      run: (a, m) => deceasedMarkingService.setHistoricalPersonDeceased(a, record(m), true),
    },
    'deleting an account': {
      run: (a, m) => getDefaultAccountDeletionService().requestAccountDeletion({ memberId: m, byAdmin: { adminMemberId: a, reason: REASON } }),
    },
    'restricting an account': { run: (a, m) => memberDisciplineService.restrict(a, m, REASON) },
    'lifting a restriction': { over: { restricted_at: isoDaysAgo(2) }, run: (a, m) => memberDisciplineService.lift(a, m, REASON) },
    'recording a board decision': {
      run: (a, m) => memberDisciplineService.recordDecision(a, m, {
        decidedBy: 'IFPA board', outcome: 'suspended', noticeDate: day(isoDaysAgo(30)), hearingDate: day(isoDaysAgo(20)),
        decisionDate: day(isoDaysAgo(10)), suspendedUntil: day(isoDaysFromNow(30)), reason: REASON,
        noticeReasons: REASON, memberResponse: '',
      }),
    },
    'correcting a competition record': {
      seed: seedRecord,
      run: (a, m) => adminHistoricalRecordService.applyCorrection(
        a, record(m), { name: `Renamed ${m}`, country: '', firstYear: '', lastYear: '' }, REASON,
      ),
    },
  };
}

describe('an act only an administrator may commit', () => {
  // Defect caught: a request that gets past the route gate, or a role taken away
  // while the page was open, still changes somebody else's account.
  it('is refused for an ordinary member and leaves no row, and is carried out for an administrator', async () => {
    const { ForbiddenError } = await import('../../src/services/serviceErrors');
    let n = 0;
    for (const [name, act] of Object.entries(await acts())) {
      n += 1;
      const memberId = `aa_person_${n}`;
      insertMember(db, {
        id: memberId, slug: memberId, display_name: `Pat Person ${n}`, real_name: 'Pat Person',
        given_names: 'Pat', family_name: 'Person', login_email: `${memberId}@example.com`, ...act.over,
      });
      act.seed?.(memberId);

      const before = everyRow();
      const refusal = await Promise.resolve().then(() => act.run(ORDINARY, memberId)).then(() => null, (err: unknown) => err);
      expect(refusal, name).toBeInstanceOf(ForbiddenError);
      expect(everyRow(), name).toEqual(before);

      await act.run(ADMIN, memberId);
      expect(everyRow(), `${name}, by an administrator`).not.toEqual(before);
    }
    expect(n).toBe(24);
  });
});
