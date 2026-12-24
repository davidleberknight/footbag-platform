/**
 * Row-level PII purge contract: credentials, contact fields, location,
 * birth date, and legacy metadata clear to NULL; identity placeholders
 * anonymize; the legacy and
 * historical-person links sever and the claimed legacy_members row returns
 * to the claimable pool while its snapshot survives; an honoree is the
 * exception, keeping slug, display name, bio, country and both archival links
 * along with their claim, because the honor is for life and the record goes on
 * publishing whatever became of the account; every declared anchor
 * deletes; the purged row satisfies the members credential CHECK; the
 * freed login_email becomes reusable; one audit row records the clearing;
 * a re-run is an 'already_purged' no-op. Before any of it, the member's
 * customer record at the payment provider is deleted and their address is
 * lifted off the mail provider's suppression list; a failure of either writes
 * nothing, so the next run retries.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember, insertLegacyMember, insertHistoricalPerson, insertOutboxEmail,
  insertPayment, insertRecurringDonationSubscription, insertMediaItem, insertMediaFlag,
  insertMemberDeclaredAnchor, insertWorkQueueItem, insertEmailArchive, insertMailingListSubscription,
  insertOnboardingTask, setOnboardingHeldAnswer, insertMemberAnnouncement,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3092');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let memberService: typeof import('../../src/services/memberService').memberService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let identityAccessService: typeof import('../../src/services/identityAccessService').identityAccessService;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  memberService = (await import('../../src/services/memberService')).memberService;
  identityAccessService = (await import('../../src/services/identityAccessService')).identityAccessService;
});

afterAll(() => cleanupTestDb(dbPath));

function db(): BetterSqlite3.Database {
  return new BetterSqlite3(dbPath);
}

function memberRow(id: string): Record<string, unknown> {
  const d = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return d.prepare('SELECT * FROM members WHERE id = ?').get(id) as Record<string, unknown>;
  } finally {
    d.close();
  }
}

function seedClaimedMember(id: string, opts: { isHof?: 0 | 1 } = {}): { legacyId: string } {
  const d = db();
  const legacyId = `LM-${id}`;
  insertLegacyMember(d, {
    legacy_member_id: legacyId,
    legacy_email: `${id}@legacy.example.com`,
    real_name: `Legacy ${id}`,
    display_name: `Legacy ${id}`,
  });
  insertHistoricalPerson(d, {
    person_id: `HP-${id}`, person_name: `Legacy ${id}`, legacy_member_id: legacyId,
  });
  insertMember(d, {
    id, slug: `slug_${id.replace(/-/g, '_')}`,
    login_email: `${id}@example.com`,
    real_name: `Legacy ${id}`, display_name: `Legacy ${id}`,
    is_hof: opts.isHof ?? 0,
  });
  d.prepare(`
    UPDATE members SET
      bio = 'a bio', city = 'Boulder', region = 'CO', country = 'US',
      birth_date = '1980-01-01', street_address = '1 Main St', postal_code = '80301'
    WHERE id = ?
  `).run(id);
  d.close();
  // Claimed while the account was live; the soft delete that makes it purgeable
  // comes after.
  identityAccessService.claimLegacyAccount(id, legacyId);
  const dDel = db();
  dDel.prepare(`UPDATE members SET deleted_at = '2026-01-01T00:00:00.000Z', deleted_by = ? WHERE id = ?`).run(id, id);
  dDel.close();
  // Declared anchors that must vanish on purge.
  d.close;
  const d2 = db();
  insertMemberDeclaredAnchor(d2, {
    id: `anch-1-${id}`, created_at: '2026-01-01T00:00:00.000Z', created_by: id,
    member_id: id, anchor_type: 'former_surname', anchor_value: 'maidenname',
  });
  insertMemberDeclaredAnchor(d2, {
    id: `anch-2-${id}`, created_at: '2026-01-01T00:00:00.000Z', created_by: id,
    member_id: id, anchor_type: 'old_email', anchor_value: 'old@example.com',
  });
  d2.close();
  return { legacyId };
}

describe('memberService.purgeAccountPII', () => {
  it('clears credentials, contact, location, legacy metadata; anonymizes identity; severs links; deletes anchors', async () => {
    const { legacyId } = seedClaimedMember('purge-full');

    const result = await memberService.purgeAccountPII('purge-full');
    expect(result.status).toBe('purged');
    if (result.status !== 'purged') return;
    expect(result.clearedLegacyMemberId).toBe(legacyId);
    expect(result.anchorsDeleted).toBe(2);
    expect(result.honorsPreserved).toBe(false);

    const m = memberRow('purge-full');
    for (const col of [
      'login_email', 'login_email_normalized', 'email_verified_at',
      'password_hash', 'password_changed_at',
      'city', 'region', 'country', 'birth_date',
      'street_address', 'postal_code',
      'legacy_user_id', 'legacy_email', 'legacy_member_id', 'historical_person_id',
      'stripe_customer_id',
    ]) {
      expect(m[col], col).toBeNull();
    }
    // bio is NOT NULL by schema; non-honor purge anonymizes it to empty.
    expect(m.bio).toBe('');
    expect(m.personal_data_purged_at).not.toBeNull();
    expect(m.real_name).toBe('Deleted Member');
    expect(m.display_name).toBe('Deleted Member');
    expect(String(m.slug)).toMatch(/^removed_/);

    // The legacy snapshot row survives, back in the claimable pool.
    const d = db();
    const lm = d.prepare('SELECT * FROM legacy_members WHERE legacy_member_id = ?').get(legacyId) as Record<string, unknown>;
    expect(lm).toBeDefined();
    expect(lm.claimed_by_member_id).toBeNull();
    expect(lm.claimed_at).toBeNull();
    const anchors = d.prepare('SELECT COUNT(*) AS n FROM member_declared_anchors WHERE member_id = ?').get('purge-full') as { n: number };
    expect(anchors.n).toBe(0);
    const audits = d.prepare(`
      SELECT metadata_json FROM audit_entries
      WHERE entity_id = 'purge-full' AND action_type = 'member.pii_purged'
    `).all() as Array<{ metadata_json: string }>;
    d.close();
    expect(audits).toHaveLength(1);
    const meta = JSON.parse(audits[0].metadata_json) as Record<string, unknown>;
    expect(meta.cleared_legacy_member_id).toBe(legacyId);
    expect(meta.anchors_deleted).toBe(2);
  });

  it('keeps everything an honoree record publishes, and clears their personal data anyway', async () => {
    const { legacyId } = seedClaimedMember('purge-hof', { isHof: 1 });

    const result = await memberService.purgeAccountPII('purge-hof');
    expect(result.status).toBe('purged');
    if (result.status !== 'purged') return;
    expect(result.honorsPreserved).toBe(true);
    // Nothing was released, so nothing is reported released.
    expect(result.clearedLegacyMemberId).toBeNull();

    const m = memberRow('purge-hof');
    // What the honoree's permanent record is made of.
    expect(m.slug).toBe('slug_purge_hof');
    expect(m.display_name).toBe('Legacy purge-hof');
    expect(m.bio).toBe('a bio');
    expect(m.country).toBe('US');
    expect(m.is_hof).toBe(1);
    // The archival links carry their competing name and their results.
    expect(m.legacy_member_id).toBe(legacyId);
    expect(m.historical_person_id).toBe('HP-purge-hof');

    // The personal data goes all the same.
    expect(m.login_email).toBeNull();
    expect(m.password_hash).toBeNull();
    expect(m.real_name).toBe('Deleted Member');
    expect(m.street_address).toBeNull();
    expect(m.postal_code).toBeNull();
    expect(m.birth_date).toBeNull();
    // Country is the honor record's only locality; the finer locality is not.
    expect(m.city).toBeNull();
    expect(m.region).toBeNull();

    const d = db();
    // Their old-site identity is not handed back to the claimable pool.
    const lm = d.prepare('SELECT * FROM legacy_members WHERE legacy_member_id = ?')
      .get(legacyId) as Record<string, unknown>;
    const audits = d.prepare(`
      SELECT metadata_json FROM audit_entries
      WHERE entity_id = 'purge-hof' AND action_type = 'member.pii_purged'
    `).all() as Array<{ metadata_json: string }>;
    d.close();
    expect(lm.claimed_by_member_id).toBe('purge-hof');
    const meta = JSON.parse(audits[0].metadata_json) as Record<string, unknown>;
    expect(meta.honors_preserved).toBe(true);
    expect(meta.cleared_legacy_member_id).toBeNull();
    expect(meta.cleared_historical_person_id).toBeNull();
  });

  it('leaves an erased honoree standing as a record, and an erased member not', async () => {
    seedClaimedMember('purge-standing-hof', { isHof: 1 });
    seedClaimedMember('purge-standing-plain');
    expect((await memberService.purgeAccountPII('purge-standing-hof')).status).toBe('purged');
    expect((await memberService.purgeAccountPII('purge-standing-plain')).status).toBe('purged');

    const d = new BetterSqlite3(dbPath, { readonly: true });
    const standing = d.prepare('SELECT id FROM members_of_record WHERE id = ?');
    const honoree = standing.get('purge-standing-hof');
    const plain = standing.get('purge-standing-plain');
    d.close();
    expect(honoree).toBeDefined();
    expect(plain).toBeUndefined();
  });

  it('frees the login_email for reuse by a new account', async () => {
    seedClaimedMember('purge-reuse');
    expect((await memberService.purgeAccountPII('purge-reuse')).status).toBe('purged');

    const d = db();
    expect(() =>
      insertMember(d, {
        id: 'purge-reuse-successor', slug: 'purge_reuse_successor',
        login_email: 'purge-reuse@example.com',
        real_name: 'Successor', display_name: 'Successor',
      }),
    ).not.toThrow();
    d.close();
  });

  // Defect caught: an erased member's list subscriptions survive, so their
  // bounce and complaint history and their membership of each list outlive the
  // erasure they asked for.
  it('deletes every mailing-list subscription the member holds, and no one else\'s', async () => {
    seedClaimedMember('purge-lists');
    const d = db();
    insertMember(d, { id: 'purge-lists-other', slug: 'purge_lists_other', login_email: 'other-lists@example.com' });
    insertMailingListSubscription(d, { member_id: 'purge-lists', list_slug: 'announce' });
    insertMailingListSubscription(d, { member_id: 'purge-lists', list_slug: 'events', status: 'bounced' });
    insertMailingListSubscription(d, { member_id: 'purge-lists-other', list_slug: 'announce' });
    d.close();

    expect((await memberService.purgeAccountPII('purge-lists')).status).toBe('purged');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const count = (memberId: string) => (r.prepare(
      'SELECT COUNT(*) AS n FROM mailing_list_subscriptions WHERE member_id = ?',
    ).get(memberId) as { n: number }).n;
    expect(count('purge-lists')).toBe(0);
    expect(count('purge-lists-other')).toBe(1);
    r.close();
  });

  // Defect caught: an erased member's held announcement keeps their words on
  // file, or stays in the queue where an administrator could still send it.
  it('deletes the member\'s announcements and closes any open review, leaving no one else\'s', async () => {
    seedClaimedMember('purge-ann');
    const d = db();
    insertMember(d, { id: 'purge-ann-other', slug: 'purge_ann_other', login_email: 'other-ann@example.com' });
    const held = insertMemberAnnouncement(d, { member_id: 'purge-ann', subject: 'My held words' });
    insertMemberAnnouncement(d, { member_id: 'purge-ann', status: 'returned', admin_comment: 'Add a date.' });
    const others = insertMemberAnnouncement(d, { member_id: 'purge-ann-other' });
    const item = insertWorkQueueItem(d, { task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: held });
    const otherItem = insertWorkQueueItem(d, { task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: others });
    d.close();

    expect((await memberService.purgeAccountPII('purge-ann')).status).toBe('purged');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const rows = (memberId: string) => (r.prepare(
      'SELECT COUNT(*) AS n FROM member_announcements WHERE member_id = ?',
    ).get(memberId) as { n: number }).n;
    const status = (id: string) => (r.prepare('SELECT status FROM work_queue_items WHERE id = ?').get(id) as { status: string }).status;
    expect(rows('purge-ann')).toBe(0);
    expect(rows('purge-ann-other')).toBe(1);
    expect(status(item)).toBe('dismissed');
    expect(status(otherItem)).toBe('open');
    r.close();
  });

  it('redacts member contact-request free text in work_queue_items on purge', async () => {
    seedClaimedMember('purge-contact');
    const d = db();
    insertWorkQueueItem(d, {
      id: 'wq-purge-contact',
      task_type: 'member_contact_request',
      entity_type: 'member',
      entity_id: 'purge-contact',
      status: 'open',
      created_at: '2026-01-01T00:00:00.000Z',
      opened_at: '2026-01-01T00:00:00.000Z',
      created_by: 'purge-contact',
      reason_text: 'Other: my secret message',
      detail_text: 'my secret message in full',
    });
    d.close();

    expect((await memberService.purgeAccountPII('purge-contact')).status).toBe('purged');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const row = r.prepare('SELECT reason_text, detail_text FROM work_queue_items WHERE id = ?')
      .get('wq-purge-contact') as { reason_text: string; detail_text: string | null };
    r.close();
    expect(row.detail_text).toBeNull();
    expect(row.reason_text).not.toContain('secret');
  });

  it('redacts what the member wrote reporting other people’s media, keeping the report itself', async () => {
    seedClaimedMember('purge-reporter');
    seedClaimedMember('purge-media-owner');
    const d = db();
    insertMediaItem(d, { id: 'media-purge-reported', uploader_member_id: 'purge-media-owner' });
    const flagId = insertMediaFlag(d, {
      media_id: 'media-purge-reported',
      reporter_member_id: 'purge-reporter',
      reason_code: 'other',
      reason_text: 'my secret accusation in full',
    });
    d.close();

    expect((await memberService.purgeAccountPII('purge-reporter')).status).toBe('purged');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const row = r.prepare('SELECT reason_code, reason_text, status, updated_by FROM media_flags WHERE id = ?')
      .get(flagId) as { reason_code: string; reason_text: string | null; status: string; updated_by: string };
    r.close();

    expect(row.reason_text).toBeNull();
    // The report survives its author: it is what justifies a decision an
    // administrator may already have taken on someone else's item.
    expect(row.reason_code).toBe('other');
    expect(row.status).toBe('open');
    expect(row.updated_by).toBe('operations_purge');
  });

  it('clears the answers an unfinished wizard still holds, and no one else\'s', async () => {
    // Defect caught: a club note the person wrote in the wizard, held until
    // onboarding completes, outlives the erasure of the account that wrote it.
    const d = db();
    const held = { answers: [{ kind: 'no_clubs', insightNote: 'my own words', heldAt: '2026-01-01T00:00:00.000Z' }] };
    for (const id of ['purge-held', 'purge-held-bystander']) {
      insertMember(d, { id, login_email: `${id}@example.com`, onboarding: 'none' });
      insertOnboardingTask(d, id, 'club_affiliations', 'pending');
      setOnboardingHeldAnswer(d, id, 'club_affiliations', held);
    }
    d.close();

    expect((await memberService.purgeAccountPII('purge-held')).status).toBe('purged');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const answer = (id: string) => (r.prepare(
      "SELECT answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'club_affiliations'",
    ).get(id) as { answer_json: string | null }).answer_json;
    const erased = answer('purge-held');
    const bystander = answer('purge-held-bystander');
    r.close();
    expect(erased).toBeNull();
    expect(bystander).toContain('my own words');
  });

  it('is idempotent and anti-revealing on unknown ids', async () => {
    seedClaimedMember('purge-idem');
    expect((await memberService.purgeAccountPII('purge-idem')).status).toBe('purged');
    expect((await memberService.purgeAccountPII('purge-idem')).status).toBe('already_purged');
    expect((await memberService.purgeAccountPII('no-such-member')).status).toBe('not_found');

    const d = db();
    const audits = d.prepare(`
      SELECT COUNT(*) AS n FROM audit_entries
      WHERE entity_id = 'purge-idem' AND action_type = 'member.pii_purged'
    `).get() as { n: number };
    d.close();
    expect(audits.n).toBe(1);
  });

  it('scrubs the free text of every work-queue row about the member, whatever the task type', async () => {
    seedClaimedMember('purge-queue');

    const { workQueueService } = await import('../../src/services/workQueueService');
    workQueueService.enqueue({
      actorId:       'purge-queue',
      taskType:      'member_contact_request',
      entityType:    'member',
      entityId:      'purge-queue',
      reasonText:    'A question about legacy account LM-x from Dana Example.',
      detailText:    'Dana Example asked whether legacy account LM-x is theirs.',
    });
    identityAccessService.submitLinkHelpRequest('purge-queue', {
      statement: 'I believe record HP-x is mine.',
    });
    // A website problem report holds the member's own words and their
    // browser's description of itself, both in the row's free text.
    const { adminWorkQueueService } = await import('../../src/services/adminWorkQueueService');
    adminWorkQueueService.submitProblemReport({
      reportingMemberId: 'purge-queue',
      summary:      'My profile page will not save, Dana Example here.',
      pageUrl:      'https://example.invalid/members/purge-queue/edit',
      errorMessage: 'Something went wrong',
      steps:        '',
      userAgent:    'PurgeProbeBrowser/1.0',
    });

    expect((await memberService.purgeAccountPII('purge-queue')).status).toBe('purged');

    const d = db();
    const rows = d.prepare(
      "SELECT task_type, reason_text, detail_text FROM work_queue_items WHERE entity_id = 'purge-queue'",
    ).all() as Array<{ task_type: string; reason_text: string | null; detail_text: string | null }>;
    d.close();
    expect(rows.map((r) => r.task_type)).toContain('website_problem_report');
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const row of rows) {
      expect(row.reason_text, row.task_type).toBe('(removed on account erasure)');
      expect(row.detail_text, row.task_type).toBeNull();
    }
  });

  // Defect caught: an administrator's reason for setting aside a member's
  // request names that member, and still reads on the parked queue after the
  // account is erased or the contact data of someone who died is cleared.
  it('clears why an administrator parked an item about the member, and leaves other items\' reasons', async () => {
    seedClaimedMember('purge-parked');
    const d = db();
    insertMember(d, { id: 'purge-parked-dead', slug: 'purge_parked_dead', login_email: 'ppd@example.com', is_deceased: 1 });
    insertMember(d, { id: 'purge-parked-other', slug: 'purge_parked_other', login_email: 'ppo@example.com' });
    const parked = (memberId: string) => insertWorkQueueItem(d, {
      id: `wq-${memberId}`, entity_id: memberId, parked_at: '2026-01-02T00:00:00.000Z',
      parked_by_member_id: 'purge-parked-other', park_reason: 'Waiting for Dana Example to send her papers.',
    });
    parked('purge-parked');
    parked('purge-parked-dead');
    parked('purge-parked-other');
    d.close();

    expect((await memberService.purgeAccountPII('purge-parked')).status).toBe('purged');
    expect((await memberService.scrubDeceasedMemberPII('purge-parked-dead')).status).toBe('scrubbed');

    const r = db();
    const item = (memberId: string) =>
      r.prepare('SELECT parked_at, park_reason FROM work_queue_items WHERE id = ?').get(`wq-${memberId}`);
    // Only the words go: the item stays set aside.
    expect(item('purge-parked')).toEqual({ parked_at: '2026-01-02T00:00:00.000Z', park_reason: null });
    expect(item('purge-parked-dead')).toEqual({ parked_at: '2026-01-02T00:00:00.000Z', park_reason: null });
    expect(item('purge-parked-other')).toEqual({
      parked_at: '2026-01-02T00:00:00.000Z', park_reason: 'Waiting for Dana Example to send her papers.',
    });
    r.close();
  });

  // Defect caught: a matter settled before the member left keeps their words and
  // the administrator's reason for setting it aside, or clearing those words
  // closes a matter an administrator still has to settle.
  it('clears the words of settled items as well as open ones, and settles or reopens none', async () => {
    seedClaimedMember('purge-settled');
    const d = db();
    insertMember(d, { id: 'purge-settled-dead', slug: 'purge_settled_dead', login_email: 'psd@example.com', is_deceased: 1 });
    insertMember(d, { id: 'purge-settled-admin', slug: 'purge_settled_admin', login_email: 'psa@example.com' });
    const statuses = ['dismissed', 'open', 'resolved'];
    for (const memberId of ['purge-settled', 'purge-settled-dead']) {
      for (const status of statuses) {
        insertWorkQueueItem(d, {
          id: `wq-${memberId}-${status}`, entity_id: memberId, status,
          reason_text: 'Dana Example wrote in.', detail_text: 'Dana Example wrote this.',
          parked_at: '2026-01-02T00:00:00.000Z', parked_by_member_id: 'purge-settled-admin',
          park_reason: 'Waiting for Dana Example to send her papers.',
          ...(status === 'open'
            ? {}
            : { resolved_at: '2026-01-03T00:00:00.000Z', resolved_by_member_id: 'purge-settled-admin' }),
        });
      }
    }
    d.close();

    expect((await memberService.purgeAccountPII('purge-settled')).status).toBe('purged');
    expect((await memberService.scrubDeceasedMemberPII('purge-settled-dead')).status).toBe('scrubbed');

    const r = db();
    for (const memberId of ['purge-settled', 'purge-settled-dead']) {
      expect(r.prepare(
        'SELECT status, reason_text, detail_text, park_reason FROM work_queue_items WHERE entity_id = ? ORDER BY status',
      ).all(memberId), memberId).toEqual(statuses.map((status) => ({
        status, reason_text: '(removed on account erasure)', detail_text: null, park_reason: null,
      })));
    }
    r.close();
  });

  // What a member broadcast in IFPA's name is a record of what went out, and on
  // a group-backed list it is the group's own discussion, so erasure leaves the
  // message standing and takes only the link back to its author. Both halves
  // matter: clearing nothing leaves an erased member identifiable as the author
  // of everything they sent, and clearing the words would unwrite a record and
  // a conversation other people took part in.
  it('unlinks the member from what they broadcast, and leaves the message itself as sent', async () => {
    seedClaimedMember('purge-archive');
    const d0 = db();
    const other = 'purge-archive-bystander';
    insertMember(d0, { id: other, slug: 'purge_archive_other', login_email: `${other}@example.com` });
    insertEmailArchive(d0, {
      id: 'ea-erased', sender_member_id: 'purge-archive',
      from_identity: 'Dana Example via announce@footbag.org',
      subject: 'Worlds is open for registration',
      body_text: 'Body of the announcement exactly as it went out.',
    });
    insertEmailArchive(d0, {
      id: 'ea-bystander', sender_member_id: other,
      subject: 'A message from somebody else',
    });
    d0.close();

    expect((await memberService.purgeAccountPII('purge-archive')).status).toBe('purged');

    const d = db();
    const erased = d.prepare(
      'SELECT sender_member_id, from_identity, subject, body_text FROM email_archives WHERE id = ?',
    ).get('ea-erased') as {
      sender_member_id: string | null; from_identity: string | null;
      subject: string; body_text: string;
    };
    const bystander = d.prepare(
      'SELECT sender_member_id FROM email_archives WHERE id = ?',
    ).get('ea-bystander') as { sender_member_id: string | null };
    d.close();

    expect(erased.sender_member_id).toBeNull();
    // Byte-identical to what was archived: the subject, the body and the
    // identity it was sent under are the record, not the member's personal data.
    expect(erased.subject).toBe('Worlds is open for registration');
    expect(erased.body_text).toBe('Body of the announcement exactly as it went out.');
    expect(erased.from_identity).toBe('Dana Example via announce@footbag.org');
    // Nobody else's authorship is touched.
    expect(bystander.sender_member_id).toBe(other);
  });

  it('scrubs every outbound message addressed to the member, keeping only the member link', async () => {
    seedClaimedMember('purge-outbox');
    const other = 'purge-outbox-bystander';
    const d = db();
    insertMember(d, { id: other, slug: 'purge_outbox_other', login_email: `${other}@example.com` });
    insertOutboxEmail(d, {
      id: 'ob-erased', recipient_member_id: 'purge-outbox',
      recipient_email: 'purge-outbox@example.com',
      // A real subject that names the member, which is why the subject cannot
      // simply be preserved.
      subject: 'Legacy purge-outbox joined Boulder Footbag',
      body_text: 'Visit https://example.com/password/reset?t=live-token to continue.',
    });
    insertOutboxEmail(d, {
      id: 'ob-untouched', recipient_member_id: other,
      recipient_email: `${other}@example.com`,
      subject: 'Someone else mail', body_text: 'not theirs',
    });
    d.close();

    expect((await memberService.purgeAccountPII('purge-outbox')).status).toBe('purged');

    const r = db();
    const erased = r.prepare('SELECT * FROM outbox_emails WHERE id = ?').get('ob-erased') as Record<string, unknown>;
    const kept   = r.prepare('SELECT * FROM outbox_emails WHERE id = ?').get('ob-untouched') as Record<string, unknown>;
    r.close();

    expect(erased.recipient_email).toBeNull();
    expect(erased.body_text).toBeNull();
    expect(erased.subject).toBe('(subject removed on erasure)');
    // The member link is what keeps the row's addressing CHECK satisfied, and
    // what any later re-run of the erasure finds it by.
    expect(erased.recipient_member_id).toBe('purge-outbox');

    // Another member's message is untouched.
    expect(kept.recipient_email).toBe(`${other}@example.com`);
    expect(kept.body_text).toBe('not theirs');
  });

  // Leaving a scrubbed row waiting to go out hands the sender a message with no
  // address, which fails every attempt until it dead-letters and lights the
  // operator's attention badge over an erasure that worked as intended.
  it('settles a message still waiting to go out, so it cannot churn into the dead-letter queue', async () => {
    seedClaimedMember('purge-pending');
    const d = db();
    insertOutboxEmail(d, {
      id: 'ob-pending', recipient_member_id: 'purge-pending',
      recipient_email: 'purge-pending@example.com',
      subject: 'Still queued', body_text: 'not sent yet', status: 'pending',
    });
    insertOutboxEmail(d, {
      id: 'ob-already-sent', recipient_member_id: 'purge-pending',
      recipient_email: 'purge-pending@example.com',
      subject: 'Already gone', body_text: 'delivered', status: 'sent',
    });
    d.close();

    expect((await memberService.purgeAccountPII('purge-pending')).status).toBe('purged');

    const r = db();
    const pending = r.prepare('SELECT status, last_error FROM outbox_emails WHERE id = ?')
      .get('ob-pending') as Record<string, unknown>;
    const sent = r.prepare('SELECT status FROM outbox_emails WHERE id = ?')
      .get('ob-already-sent') as Record<string, unknown>;
    r.close();

    expect(pending.status).toBe('failed');
    expect(pending.last_error).toBe('recipient erased before delivery');
    // A message that already went out keeps its history; only its content goes.
    expect(sent.status).toBe('sent');
  });

  // The note a donor wrote alongside a gift is the gift's own meaning, most
  // often a dedication, and it is retained: erasure severs the person from the
  // record rather than removing what they wrote. That makes this the one
  // member-authored free-text field the purge leaves standing, so the test
  // asserts the retention on both the payment and the subscription, and asserts
  // that everything the purge is meant to reach still goes.
  it('keeps the donor note on payments and subscriptions through a full purge', async () => {
    seedClaimedMember('purge-donation');
    const other = 'purge-donation-bystander';
    const d = db();
    insertMember(d, { id: other, slug: 'purge_donation_other', login_email: `${other}@example.com` });

    const dedication = 'For the Hall of Fame fund, in memory of my coach.';
    const subId = insertRecurringDonationSubscription(d, {
      id: 'rds-erased', member_id: 'purge-donation', donation_note: dedication,
    });
    // The one-off gift, and the recurring charge that carries the subscription
    // link. Both descriptors are the neutral label the composer produces.
    insertPayment(d, {
      id: 'pay-oneoff', member_id: 'purge-donation', payment_type: 'donation',
      amount_cents: 5000, currency: 'USD', status: 'succeeded',
      descriptor: 'Donation', donation_note: dedication,
    });
    insertPayment(d, {
      id: 'pay-recurring', member_id: 'purge-donation', payment_type: 'donation',
      amount_cents: 2500, status: 'succeeded', recurring_subscription_id: subId,
      descriptor: 'Recurring Annual Donation', donation_note: dedication,
    });
    insertPayment(d, {
      id: 'pay-membership', member_id: 'purge-donation', payment_type: 'membership',
      descriptor: 'IFPA Tier 1 Membership',
    });
    insertPayment(d, {
      id: 'pay-bystander', member_id: other, payment_type: 'donation',
      descriptor: 'Donation', donation_note: 'keep up the good work',
    });
    insertRecurringDonationSubscription(d, {
      id: 'rds-bystander', member_id: other, donation_note: 'keep up the good work',
    });
    d.close();

    expect((await memberService.purgeAccountPII('purge-donation')).status).toBe('purged');

    const r = db();
    const oneOff     = r.prepare('SELECT * FROM payments WHERE id = ?').get('pay-oneoff') as Record<string, unknown>;
    const recurring  = r.prepare('SELECT * FROM payments WHERE id = ?').get('pay-recurring') as Record<string, unknown>;
    const membership = r.prepare('SELECT * FROM payments WHERE id = ?').get('pay-membership') as Record<string, unknown>;
    const bystander  = r.prepare('SELECT * FROM payments WHERE id = ?').get('pay-bystander') as Record<string, unknown>;
    const sub        = r.prepare('SELECT * FROM recurring_donation_subscriptions WHERE id = ?').get('rds-erased') as Record<string, unknown>;
    const subOther   = r.prepare('SELECT * FROM recurring_donation_subscriptions WHERE id = ?').get('rds-bystander') as Record<string, unknown>;
    r.close();

    // Retained, on all three rows that hold it.
    expect(oneOff.donation_note).toBe(dedication);
    expect(recurring.donation_note).toBe(dedication);
    expect(sub.donation_note).toBe(dedication);

    // The descriptor is a neutral label and the purge does not touch it, so the
    // recurring row still says which of the two kinds of gift it settles.
    expect(oneOff.descriptor).toBe('Donation');
    expect(recurring.descriptor).toBe('Recurring Annual Donation');
    expect(membership.descriptor).toBe('IFPA Tier 1 Membership');

    // The financial record: nothing about the money moved, and the payment still
    // points at the member whose it was. The member link is stripped later by
    // the compliance anonymization, on its own schedule, not by erasure.
    expect(oneOff.amount_cents).toBe(5000);
    expect(oneOff.currency).toBe('USD');
    expect(oneOff.status).toBe('succeeded');
    expect(oneOff.member_id).toBe('purge-donation');
    expect(recurring.recurring_subscription_id).toBe(subId);
    expect(sub.amount_cents).toBe(2500);
    expect(sub.status).toBe('active');

    // Another member's rows are untouched, which is the scope check that would
    // still matter if the retention rule were ever narrowed.
    expect(bystander.donation_note).toBe('keep up the good work');
    expect(subOther.donation_note).toBe('keep up the good work');
  });

  // The ledger row is the account of what the purge did. It must not claim to
  // have cleared donation text, because a reader who believes it would conclude
  // a donor's dedication is gone when it is still on the record.
  it('records no donation-clearing claim in the purge audit row', async () => {
    seedClaimedMember('purge-donation-audit');
    const d = db();
    insertPayment(d, {
      id: 'pay-audit', member_id: 'purge-donation-audit', payment_type: 'donation',
      descriptor: 'Donation', donation_note: 'thanks',
    });
    insertRecurringDonationSubscription(d, {
      id: 'rds-audit', member_id: 'purge-donation-audit', donation_note: 'thanks',
    });
    d.close();

    expect((await memberService.purgeAccountPII('purge-donation-audit')).status).toBe('purged');

    const r = db();
    const row = r.prepare(`
      SELECT metadata_json FROM audit_entries
       WHERE action_type = 'member.pii_purged' AND entity_id = ?
    `).get('purge-donation-audit') as { metadata_json: string };
    const payment = r.prepare('SELECT * FROM payments WHERE id = ?').get('pay-audit') as Record<string, unknown>;
    r.close();

    const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
    expect(Object.keys(meta).filter((k) => k.startsWith('donation_'))).toEqual([]);
    // The other counters still report, so an empty donation set is the rule
    // rather than an audit row that stopped recording anything at all.
    expect(meta.outbox_rows_scrubbed).toBeTypeOf('number');
    expect(payment.donation_note).toBe('thanks');
  });

});

describe('memberService.purgeAccountPII: copies held by outside providers', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let payments: import('../../src/adapters/paymentAdapter').StubPaymentAdapter;
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let mail: import('../../src/adapters/sesAdapter').StubSesAdapter;

  beforeAll(async () => {
    const paymentMod = await import('../../src/adapters/paymentAdapter');
    const sesMod = await import('../../src/adapters/sesAdapter');
    paymentMod.getPaymentAdapter();
    sesMod.getSesAdapter();
    payments = paymentMod.getStubPaymentAdapterForTests()!;
    mail = sesMod.getStubSesAdapterForTests()!;
  });

  function withCustomer(id: string, customerId: string): void {
    seedClaimedMember(id);
    const d = db();
    d.prepare('UPDATE members SET stripe_customer_id = ? WHERE id = ?').run(customerId, id);
    d.close();
  }

  function purgeAudit(id: string): Record<string, unknown> | undefined {
    const r = new BetterSqlite3(dbPath, { readonly: true });
    const row = r.prepare(`
      SELECT metadata_json FROM audit_entries
       WHERE action_type = 'member.pii_purged' AND entity_id = ?
    `).get(id) as { metadata_json: string } | undefined;
    r.close();
    return row ? JSON.parse(row.metadata_json) as Record<string, unknown> : undefined;
  }

  function erasureRows(id: string): number {
    const r = new BetterSqlite3(dbPath, { readonly: true });
    const n = (r.prepare(
      "SELECT COUNT(*) AS n FROM erasure_log WHERE entity_id = ? AND erasure_kind = 'account_pii_purge'",
    ).get(id) as { n: number }).n;
    r.close();
    return n;
  }

  // Defect caught: an erased member's name, email and card details live on at
  // the payment provider, and the mail provider keeps their address on its
  // suppression list, so erasure misses two persistent copies of their data.
  it('deletes the payment customer and lifts the address suppression, and records both', async () => {
    withCustomer('purge-provider', 'cus_purge_provider');

    expect((await memberService.purgeAccountPII('purge-provider')).status).toBe('purged');

    expect(payments.isCustomerDeleted('cus_purge_provider')).toBe(true);
    expect(mail.liftedAddresses).toContain('purge-provider@example.com');
    const meta = purgeAudit('purge-provider')!;
    expect(meta.stripe_customer_deleted).toBe(true);
    expect(meta.ses_suppression_lifted).toBe(true);
  });

  // Defect caught: the purge asks the payment provider to delete a customer for
  // a member who never paid, and the provider's refusal of an empty id fails
  // the erasure of every member without a payment history.
  it('asks the payment provider nothing for a member with no customer record', async () => {
    seedClaimedMember('purge-no-customer');
    const deleteCustomer = vi.spyOn(payments, 'deleteCustomer');

    expect((await memberService.purgeAccountPII('purge-no-customer')).status).toBe('purged');

    expect(deleteCustomer).not.toHaveBeenCalled();
    deleteCustomer.mockRestore();
    expect(purgeAudit('purge-no-customer')!.stripe_customer_deleted).toBe(false);
  });

  // Defect caught: the payment provider is unreachable, the purge erases the row
  // anyway and records it done, and the customer record at the provider is never
  // deleted because nothing will ever retry it.
  it('erases nothing when the payment provider fails, so the next run retries', async () => {
    withCustomer('purge-pay-down', 'cus_purge_pay_down');
    payments.failNextCustomerDelete(new Error('payment provider unreachable'));

    await expect(memberService.purgeAccountPII('purge-pay-down')).rejects.toThrow('payment provider unreachable');

    expect(memberRow('purge-pay-down').login_email).toBe('purge-pay-down@example.com');
    expect(erasureRows('purge-pay-down')).toBe(0);
    expect(purgeAudit('purge-pay-down')).toBeUndefined();

    expect((await memberService.purgeAccountPII('purge-pay-down')).status).toBe('purged');
    expect(payments.isCustomerDeleted('cus_purge_pay_down')).toBe(true);
  });

  // Defect caught: a member who completed two overlapping recurring checkouts
  // holds two customer records at the payment provider, and the purge deletes
  // one and records the erasure as complete; or a failure on the second record
  // is recorded as done and never retried; or another donor's record goes too.
  it('deletes every customer record their recurring gifts opened, and retries after a partial failure', async () => {
    // The customer on the member row is one no gift names.
    withCustomer('purge-two-cus', 'cus_purge_two_row');
    seedClaimedMember('purge-two-bystander');
    const d = db();
    for (const [id, member, customer] of [
      ['rds-two-a', 'purge-two-cus', 'cus_purge_two_a'],
      ['rds-two-b', 'purge-two-cus', 'cus_purge_two_b'],
      ['rds-two-other', 'purge-two-bystander', 'cus_purge_two_other'],
    ] as const) {
      insertRecurringDonationSubscription(d, { id, member_id: member, stripe_customer_id: customer });
    }
    // A checkout that never completed holds no customer.
    insertRecurringDonationSubscription(d, { id: 'rds-two-open', member_id: 'purge-two-cus', status: 'incomplete' });
    d.close();

    const asked: string[] = [];
    const realDelete = payments.deleteCustomer.bind(payments);
    const deleteCustomer = vi.spyOn(payments, 'deleteCustomer').mockImplementation(async (customerId) => {
      asked.push(customerId);
      if (asked.length === 2) throw new Error('payment provider unreachable');
      return realDelete(customerId);
    });
    try {
      await expect(memberService.purgeAccountPII('purge-two-cus')).rejects.toThrow('payment provider unreachable');
      expect(erasureRows('purge-two-cus')).toBe(0);
      expect((await memberService.purgeAccountPII('purge-two-cus')).status).toBe('purged');
    } finally {
      deleteCustomer.mockRestore();
    }

    expect(payments.isCustomerDeleted('cus_purge_two_row')).toBe(true);
    expect(payments.isCustomerDeleted('cus_purge_two_a')).toBe(true);
    expect(payments.isCustomerDeleted('cus_purge_two_b')).toBe(true);
    expect(payments.isCustomerDeleted('cus_purge_two_other')).toBe(false);
    // The first run stops at its second record; the second asks for all three.
    expect(asked).toHaveLength(5);
    expect(purgeAudit('purge-two-cus')!.stripe_customer_deleted).toBe(true);
  });

  // Defect caught: the mail provider refuses the suppression lift, the purge
  // erases the row anyway, and the address it needed to lift is gone from the
  // platform, so the suppression entry can never be removed.
  it('erases nothing when the mail provider fails, so the next run retries', async () => {
    seedClaimedMember('purge-mail-down');
    mail.failNextLift(new Error('mail provider unreachable'));

    await expect(memberService.purgeAccountPII('purge-mail-down')).rejects.toThrow('mail provider unreachable');

    expect(memberRow('purge-mail-down').login_email).toBe('purge-mail-down@example.com');
    expect(erasureRows('purge-mail-down')).toBe(0);

    expect((await memberService.purgeAccountPII('purge-mail-down')).status).toBe('purged');
    expect(mail.liftedAddresses).toContain('purge-mail-down@example.com');
  });

  // Defect caught: an erasure replay after a backup restore finds the customer
  // already deleted at the provider, treats that as a failure, and holds the
  // restored site down.
  it('treats a customer the provider already deleted as done', async () => {
    withCustomer('purge-replay', 'cus_purge_replay');
    await payments.deleteCustomer('cus_purge_replay');

    expect((await memberService.purgeAccountPII('purge-replay')).status).toBe('purged');
    expect(erasureRows('purge-replay')).toBe(1);
  });
});
