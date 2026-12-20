/**
 * Deceased contact-scrub contract: credentials, contact channels, private
 * address lines, demographics, and the legacy contact email clear to NULL
 * while identity (real name, display name, bio, slug), locale, honors, and
 * the legacy and historical-person links stay, so the record keeps honoring
 * the member's contributions; the legacy claim is not released; declared
 * anchors delete; the scrubbed row satisfies the members credential CHECK;
 * one audit row and one erasure-ledger row record the scrub; re-runs are
 * no-ops; a later full purge upgrades the scrub to complete anonymization.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertMember, insertLegacyMember, insertHistoricalPerson,
  insertOutboxEmail, insertMediaItem,
  insertPayment, insertRecurringDonationSubscription, insertMemberDeclaredAnchor,
  insertOnboardingTask, setOnboardingHeldAnswer, insertMemberAnnouncement, insertWorkQueueItem,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3201');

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

function erasureKinds(id: string): string[] {
  const d = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return (d.prepare(`
      SELECT erasure_kind FROM erasure_log
      WHERE entity_type = 'member' AND entity_id = ?
      ORDER BY erasure_kind
    `).all(id) as Array<{ erasure_kind: string }>).map((r) => r.erasure_kind);
  } finally {
    d.close();
  }
}

function seedDeceasedClaimedMember(id: string): { legacyId: string } {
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
    is_deceased: 1,
  });
  d.prepare(`
    UPDATE members SET
      bio = 'a bio', city = 'Boulder', region = 'CO', country = 'US',
      birth_date = '1980-01-01', gender = 'male',
      street_address = '1 Main St', postal_code = '80301',
      phone = '+1 555 0100', whatsapp = '+1 555 0100',
      legacy_email = ?, ifpa_join_date = '1999-05-01',
      stripe_customer_id = ?, deceased_at = '2026-01-01T00:00:00.000Z'
    WHERE id = ?
  `).run(`${id}@legacy.example.com`, `cus_${id}`, id);
  d.close();
  identityAccessService.claimLegacyAccount(id, legacyId);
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

describe('memberService.scrubDeceasedMemberPII', () => {
  it('clears credentials, contact, private address, and demographics; preserves identity, locale, links, and the claim; deletes anchors', async () => {
    const { legacyId } = seedDeceasedClaimedMember('scrub-full');

    const result = await memberService.scrubDeceasedMemberPII('scrub-full');
    expect(result.status).toBe('scrubbed');
    if (result.status !== 'scrubbed') return;
    expect(result.anchorsDeleted).toBe(2);

    const m = memberRow('scrub-full');
    for (const col of [
      'login_email', 'login_email_normalized', 'email_verified_at',
      'password_hash', 'password_changed_at',
      'phone', 'whatsapp', 'gender', 'birth_date',
      'street_address', 'postal_code', 'legacy_email',
    ]) {
      expect(m[col], col).toBeNull();
    }
    expect(m.personal_data_purged_at).not.toBeNull();
    // Identity, locale, honors metadata, and links keep honoring the member.
    expect(m.real_name).toBe('Legacy scrub-full');
    expect(m.display_name).toBe('Legacy scrub-full');
    expect(m.bio).toBe('a bio');
    expect(m.slug).toBe('slug_scrub_full');
    expect(m.city).toBe('Boulder');
    expect(m.region).toBe('CO');
    expect(m.country).toBe('US');
    expect(m.ifpa_join_date).toBe('1999-05-01');
    expect(m.stripe_customer_id).toBe('cus_scrub-full');
    expect(m.legacy_member_id).toBe(legacyId);
    expect(m.historical_person_id).toBe(`HP-scrub-full`);

    const d = db();
    // The legacy claim stands: a deceased member's account is not released
    // back to the claimable pool.
    const lm = d.prepare('SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?').get(legacyId) as { claimed_by_member_id: string | null };
    expect(lm.claimed_by_member_id).toBe('scrub-full');
    const anchors = d.prepare('SELECT COUNT(*) AS n FROM member_declared_anchors WHERE member_id = ?').get('scrub-full') as { n: number };
    expect(anchors.n).toBe(0);
    const audits = d.prepare(`
      SELECT metadata_json FROM audit_entries
      WHERE entity_id = 'scrub-full' AND action_type = 'member.deceased_pii_scrubbed'
    `).all() as Array<{ metadata_json: string }>;
    d.close();
    expect(audits).toHaveLength(1);
    expect((JSON.parse(audits[0].metadata_json) as Record<string, unknown>).anchors_deleted).toBe(2);
    expect(erasureKinds('scrub-full')).toEqual(['deceased_contact_scrub']);
  });

  it('rejects living members and unknown ids', async () => {
    const d = db();
    insertMember(d, { id: 'scrub-living', slug: 'scrub_living' });
    d.close();
    expect((await memberService.scrubDeceasedMemberPII('scrub-living')).status).toBe('not_deceased');
    expect((await memberService.scrubDeceasedMemberPII('no-such-member')).status).toBe('not_found');
  });

  it('clears the answers an unfinished wizard still holds, and no one else\'s', async () => {
    // Defect caught: a club note the person wrote in the wizard, held until
    // onboarding completes, outlives the scrub meant to clear their own words.
    const d = db();
    const held = { answers: [{ kind: 'no_clubs', insightNote: 'my own words', heldAt: '2026-01-01T00:00:00.000Z' }] };
    for (const [id, deceased] of [['scrub-held', 1], ['scrub-held-bystander', 0]] as const) {
      insertMember(d, {
        id, slug: id.replace(/-/g, '_'), login_email: `${id}@example.com`, onboarding: 'none', is_deceased: deceased,
      });
      insertOnboardingTask(d, id, 'club_affiliations', 'pending');
      setOnboardingHeldAnswer(d, id, 'club_affiliations', held);
    }
    d.close();

    expect((await memberService.scrubDeceasedMemberPII('scrub-held')).status).toBe('scrubbed');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const answer = (id: string) => (r.prepare(
      "SELECT answer_json FROM member_onboarding_tasks WHERE member_id = ? AND task_type = 'club_affiliations'",
    ).get(id) as { answer_json: string | null }).answer_json;
    const erased = answer('scrub-held');
    const bystander = answer('scrub-held-bystander');
    r.close();
    expect(erased).toBeNull();
    expect(bystander).toContain('my own words');
  });

  // Defect caught: an announcement held for someone who has died is still
  // sent, or the words of what never went out survive the scrub, or what did
  // go out is altered.
  it('closes their open review and clears the words of what was never sent, keeping what was', async () => {
    seedDeceasedClaimedMember('scrub-ann');
    const d = db();
    const held = insertMemberAnnouncement(d, { member_id: 'scrub-ann', subject: 'Unsent words', body_text: 'Unsent body' });
    const sent = insertMemberAnnouncement(d, { member_id: 'scrub-ann', status: 'approved', subject: 'Sent words' });
    const item = insertWorkQueueItem(d, { task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: held });
    d.close();

    expect((await memberService.scrubDeceasedMemberPII('scrub-ann')).status).toBe('scrubbed');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const ann = (id: string) => r.prepare('SELECT subject, body_text FROM member_announcements WHERE id = ?').get(id) as { subject: string; body_text: string };
    const status = (r.prepare('SELECT status FROM work_queue_items WHERE id = ?').get(item) as { status: string }).status;
    const unsent = ann(held);
    const kept = ann(sent);
    r.close();
    expect(status).toBe('dismissed');
    expect(unsent.subject).not.toContain('Unsent words');
    expect(unsent.body_text).toBe('');
    expect(kept.subject).toBe('Sent words');
  });

  // Defect caught: a website problem report filed while the member was alive
  // keeps their words and their browser's description of itself after the
  // scrub, or the scrub reaches another member's report.
  it('clears the words and browser description of their website problem reports, and no one else\'s', async () => {
    const d = db();
    for (const id of ['scrub-report', 'scrub-report-bystander']) {
      insertMember(d, { id, slug: id.replace(/-/g, '_'), login_email: `${id}@example.com` });
    }
    d.close();
    const { adminWorkQueueService } = await import('../../src/services/adminWorkQueueService');
    for (const id of ['scrub-report', 'scrub-report-bystander']) {
      adminWorkQueueService.submitProblemReport({
        reportingMemberId: id,
        summary:      'The event calendar shows the wrong month.',
        pageUrl:      'https://example.invalid/events',
        errorMessage: '',
        steps:        'Open the calendar.',
        userAgent:    'ScrubProbeBrowser/2.0',
      });
    }
    const d2 = db();
    d2.prepare("UPDATE members SET is_deceased = 1, deceased_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
      .run('scrub-report');
    d2.close();

    expect((await memberService.scrubDeceasedMemberPII('scrub-report')).status).toBe('scrubbed');

    const r = new BetterSqlite3(dbPath, { readonly: true });
    const report = (id: string) => r.prepare(
      "SELECT reason_text, detail_text FROM work_queue_items WHERE task_type = 'website_problem_report' AND entity_id = ?",
    ).get(id) as { reason_text: string; detail_text: string | null };
    const scrubbed = report('scrub-report');
    const bystander = report('scrub-report-bystander');
    r.close();
    expect(scrubbed.reason_text).not.toContain('calendar');
    expect(scrubbed.detail_text).toBeNull();
    expect(bystander.detail_text).toContain('ScrubProbeBrowser/2.0');
  });

  it('is idempotent: a second scrub is a no-op', async () => {
    seedDeceasedClaimedMember('scrub-idem');
    expect((await memberService.scrubDeceasedMemberPII('scrub-idem')).status).toBe('scrubbed');
    expect((await memberService.scrubDeceasedMemberPII('scrub-idem')).status).toBe('already_scrubbed');

    const d = db();
    const audits = d.prepare(`
      SELECT COUNT(*) AS n FROM audit_entries
      WHERE entity_id = 'scrub-idem' AND action_type = 'member.deceased_pii_scrubbed'
    `).get() as { n: number };
    d.close();
    expect(audits.n).toBe(1);
    expect(erasureKinds('scrub-idem')).toEqual(['deceased_contact_scrub']);
  });

  it('a later full purge upgrades a scrubbed row to complete anonymization', async () => {
    const { legacyId } = seedDeceasedClaimedMember('scrub-upgrade');
    expect((await memberService.scrubDeceasedMemberPII('scrub-upgrade')).status).toBe('scrubbed');

    const purge = await memberService.purgeAccountPII('scrub-upgrade');
    expect(purge.status).toBe('purged');
    if (purge.status !== 'purged') return;
    expect(purge.clearedLegacyMemberId).toBe(legacyId);

    const m = memberRow('scrub-upgrade');
    expect(m.display_name).toBe('Deleted Member');
    expect(m.real_name).toBe('Deleted Member');
    expect(m.city).toBeNull();
    expect(m.legacy_member_id).toBeNull();
    expect(m.historical_person_id).toBeNull();
    expect(String(m.slug)).toMatch(/^removed_/);

    const d = db();
    const lm = d.prepare('SELECT claimed_by_member_id FROM legacy_members WHERE legacy_member_id = ?').get(legacyId) as { claimed_by_member_id: string | null };
    d.close();
    expect(lm.claimed_by_member_id).toBeNull();
    expect(erasureKinds('scrub-upgrade')).toEqual(['account_pii_purge', 'deceased_contact_scrub']);

    // Both shapes applied: every further erasure call is a no-op.
    expect((await memberService.purgeAccountPII('scrub-upgrade')).status).toBe('already_purged');
    expect((await memberService.scrubDeceasedMemberPII('scrub-upgrade')).status).toBe('already_purged');
  });

  it('scrubs their outbound mail but keeps their media, which the record still honors', async () => {
    seedDeceasedClaimedMember('scrub-media');
    const d = db();
    insertOutboxEmail(d, {
      id: 'ob-deceased', recipient_member_id: 'scrub-media',
      recipient_email: 'scrub-media@example.com',
      subject: 'Your IFPA membership status was updated', body_text: 'contact detail',
    });
    const photo = insertMediaItem(d, { uploader_member_id: 'scrub-media' });
    d.close();

    expect((await memberService.scrubDeceasedMemberPII('scrub-media')).status).toBe('scrubbed');

    const r = db();
    const mail = r.prepare('SELECT * FROM outbox_emails WHERE id = ?').get('ob-deceased') as Record<string, unknown>;
    const media = r.prepare('SELECT id FROM media_items WHERE id = ?').get(photo) as { id: string } | undefined;
    r.close();

    // Mail is contact data, and contact data is what this scrub exists to clear.
    expect(mail.recipient_email).toBeNull();
    expect(mail.body_text).toBeNull();
    expect(mail.subject).toBe('(subject removed on erasure)');

    // Media is NOT. Deleting a deceased member's photographs would contradict
    // the whole purpose of a scrub that deliberately preserves identity; the
    // hard-delete rule is written about a member deleting their account, which
    // a death is not.
    expect(media?.id).toBe(photo);
  });

  // The line this draws is the one the whole scrub is built on: the record goes
  // on honoring what they did. Their giving is part of that record, and so is
  // the dedication they wrote alongside it, which is often the reason the gift
  // was made. Contact data goes; the meaning of the gift stays.
  it('keeps their donation notes, on the same terms as the gifts themselves', async () => {
    seedDeceasedClaimedMember('scrub-donation');
    const dedication = 'Happy to support the next generation of players.';
    const d = db();
    const subId = insertRecurringDonationSubscription(d, {
      id: 'rds-scrub', member_id: 'scrub-donation', donation_note: dedication,
    });
    insertPayment(d, {
      id: 'pay-scrub-oneoff', member_id: 'scrub-donation', payment_type: 'donation',
      amount_cents: 10000, status: 'succeeded',
      descriptor: 'Donation', donation_note: dedication,
    });
    insertPayment(d, {
      id: 'pay-scrub-recurring', member_id: 'scrub-donation', payment_type: 'donation',
      amount_cents: 2500, status: 'succeeded', recurring_subscription_id: subId,
      descriptor: 'Recurring Annual Donation', donation_note: dedication,
    });
    d.close();

    expect((await memberService.scrubDeceasedMemberPII('scrub-donation')).status).toBe('scrubbed');

    const r = db();
    const oneOff    = r.prepare('SELECT * FROM payments WHERE id = ?').get('pay-scrub-oneoff') as Record<string, unknown>;
    const recurring = r.prepare('SELECT * FROM payments WHERE id = ?').get('pay-scrub-recurring') as Record<string, unknown>;
    const sub       = r.prepare('SELECT * FROM recurring_donation_subscriptions WHERE id = ?').get('rds-scrub') as Record<string, unknown>;
    const audit = r.prepare(`
      SELECT metadata_json FROM audit_entries
       WHERE action_type = 'member.deceased_pii_scrubbed' AND entity_id = ?
    `).get('scrub-donation') as { metadata_json: string };
    r.close();

    expect(oneOff.donation_note).toBe(dedication);
    expect(recurring.donation_note).toBe(dedication);
    expect(sub.donation_note).toBe(dedication);
    expect(oneOff.descriptor).toBe('Donation');
    expect(recurring.descriptor).toBe('Recurring Annual Donation');

    // The gifts stand, undisturbed, and still attributed to them: this scrub
    // preserves the record, and their giving is part of it.
    expect(oneOff.amount_cents).toBe(10000);
    expect(oneOff.status).toBe('succeeded');
    expect(oneOff.member_id).toBe('scrub-donation');
    expect(sub.amount_cents).toBe(2500);
    expect(sub.member_id).toBe('scrub-donation');

    // The ledger row must not claim a clearing that did not happen.
    const meta = JSON.parse(audit.metadata_json) as Record<string, unknown>;
    expect(Object.keys(meta).filter((k) => k.startsWith('donation_'))).toEqual([]);
  });

  it('leaves the record standing, which is what the preserved fields are for', async () => {
    seedDeceasedClaimedMember('scrub-standing');
    expect((await memberService.scrubDeceasedMemberPII('scrub-standing')).status).toBe('scrubbed');

    const d = new BetterSqlite3(dbPath, { readonly: true });
    const standing = d.prepare('SELECT bio, slug FROM members_of_record WHERE id = ?')
      .get('scrub-standing') as { bio: string; slug: string } | undefined;
    d.close();
    // The scrub marks the personal data gone, which is not the same as the
    // record being gone: preserving identity and honors would publish nowhere
    // if the marker also withdrew the record.
    expect(standing).toBeDefined();
    expect(standing?.bio).toBe('a bio');
    expect(standing?.slug).toBe('slug_scrub_standing');
  });
});

describe('memberService.scrubDeceasedMemberPII: copies held by outside providers', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let mail: import('../../src/adapters/sesAdapter').StubSesAdapter;
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let payments: import('../../src/adapters/paymentAdapter').StubPaymentAdapter;

  beforeAll(async () => {
    const sesMod = await import('../../src/adapters/sesAdapter');
    sesMod.getSesAdapter();
    mail = sesMod.getStubSesAdapterForTests()!;
    const paymentMod = await import('../../src/adapters/paymentAdapter');
    paymentMod.getPaymentAdapter();
    payments = paymentMod.getStubPaymentAdapterForTests()!;
  });

  function erasedRows(id: string): number {
    const r = new BetterSqlite3(dbPath, { readonly: true });
    const n = (r.prepare(
      "SELECT COUNT(*) AS n FROM erasure_log WHERE entity_id = ? AND erasure_kind = 'deceased_contact_scrub'",
    ).get(id) as { n: number }).n;
    r.close();
    return n;
  }

  // Defect caught: a deceased member's address stays on the mail provider's
  // suppression list, or their name, email and card stay on the payment
  // provider's customer record, after their contact data is cleared
  // everywhere else.
  it('lifts their address off the suppression list and deletes their payment customer, and records both', async () => {
    seedDeceasedClaimedMember('scrub-lift');

    expect((await memberService.scrubDeceasedMemberPII('scrub-lift')).status).toBe('scrubbed');

    expect(mail.liftedAddresses).toContain('scrub-lift@example.com');
    expect(payments.isCustomerDeleted('cus_scrub-lift')).toBe(true);
    const r = new BetterSqlite3(dbPath, { readonly: true });
    const row = r.prepare(`
      SELECT metadata_json FROM audit_entries
       WHERE entity_id = 'scrub-lift' AND action_type = 'member.deceased_pii_scrubbed'
    `).get() as { metadata_json: string };
    r.close();
    const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
    expect(meta.ses_suppression_lifted).toBe(true);
    expect(meta.stripe_customer_deleted).toBe(true);
  });

  // Defect caught: a deceased donor whose recurring gifts opened a second
  // customer record keeps that record, name and card included, at the payment
  // provider after the scrub reports their contact data cleared.
  it('deletes every customer record their recurring gifts opened', async () => {
    seedDeceasedClaimedMember('scrub-two-cus');
    const d = db();
    insertRecurringDonationSubscription(d, {
      id: 'rds-scrub-two', member_id: 'scrub-two-cus', stripe_customer_id: 'cus_scrub_second',
    });
    d.close();

    expect((await memberService.scrubDeceasedMemberPII('scrub-two-cus')).status).toBe('scrubbed');

    expect(payments.isCustomerDeleted('cus_scrub-two-cus')).toBe(true);
    expect(payments.isCustomerDeleted('cus_scrub_second')).toBe(true);
  });

  // Defect caught: the payment provider is unreachable, the scrub clears the
  // row anyway, and the customer record at the provider is never deleted.
  it('scrubs nothing when the payment provider fails, so the next run retries', async () => {
    seedDeceasedClaimedMember('scrub-pay-down');
    payments.failNextCustomerDelete(new Error('payment provider unreachable'));

    await expect(memberService.scrubDeceasedMemberPII('scrub-pay-down')).rejects.toThrow('payment provider unreachable');
    expect(erasedRows('scrub-pay-down')).toBe(0);

    expect((await memberService.scrubDeceasedMemberPII('scrub-pay-down')).status).toBe('scrubbed');
    expect(payments.isCustomerDeleted('cus_scrub-pay-down')).toBe(true);
  });

  // Defect caught: the lift fails, the scrub clears the address anyway, and
  // the suppression entry can never be lifted because nothing holds the
  // address any more.
  it('scrubs nothing when the lift fails, so the next run retries', async () => {
    seedDeceasedClaimedMember('scrub-lift-down');
    mail.failNextLift(new Error('mail provider unreachable'));

    await expect(memberService.scrubDeceasedMemberPII('scrub-lift-down')).rejects.toThrow('mail provider unreachable');
    expect(erasedRows('scrub-lift-down')).toBe(0);

    expect((await memberService.scrubDeceasedMemberPII('scrub-lift-down')).status).toBe('scrubbed');
    expect(erasedRows('scrub-lift-down')).toBe(1);
    expect(mail.liftedAddresses).toContain('scrub-lift-down@example.com');
  });
});
