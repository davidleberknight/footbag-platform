/**
 * Member self-service account deletion.
 *
 * The contract: a member may delete their own account and nobody else's; the
 * account enters a grace-period deleted state rather than vanishing; their
 * uploaded media and galleries are removed permanently at the moment of the
 * request; upcoming event registrations are withdrawn; mail still queued to them
 * is stopped; an event left with no organizer is raised for an administrator;
 * an honoree's record goes on publishing; and an administrator is refused until
 * the role has been taken off their account.
 *
 * Every database read here opens its own short-lived connection. A handle held
 * open for the length of the file sits against the same file the running app
 * writes through, and the request blocks rather than failing.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { expectCsrfReject } from '../fixtures/expectCsrfReject';
import {
  insertMember,
  insertMediaItem,
  insertMemberGallery,
  insertOutboxEmail,
  insertEvent,
  insertRegistration,
  insertEventOrganizer,
  insertRecurringDonationSubscription,
  completeOnboarding,
  createTestSessionJwt,
  insertSystemConfig,
  insertMemberAnnouncement,
  insertWorkQueueItem,
  insertNewsItem,
  insertEmailArchive,
  insertMemberLink,
  insertClub,
  insertMemberClubAffiliation,
  insertFreeformTag,
  attachMediaTag,
  insertActivePlayerGrant,
  createMemberAtTier,
} from '../fixtures/factories';
import { isoDaysFromNow } from '../fixtures/clock';

const { dbPath } = setTestEnv('4184');

let createApp: Awaited<ReturnType<typeof importApp>>;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function makeMember(opts: { slug: string; isAdmin?: 0 | 1; isHof?: 0 | 1; isBap?: 0 | 1; isDeceased?: 0 | 1 }): string {
  return withDb((db) => {
    const id = insertMember(db, {
      slug:         opts.slug,
      display_name: opts.slug,
      login_email:  `${opts.slug}@example.com`,
      is_admin:     opts.isAdmin ?? 0,
      is_hof:       opts.isHof ?? 0,
      is_bap:       opts.isBap ?? 0,
      is_deceased:  opts.isDeceased ?? 0,
    });
    completeOnboarding(db, id);
    return id;
  });
}

function deletedAtOf(memberId: string): string | null {
  return withDb((db) => (db.prepare('SELECT deleted_at FROM members WHERE id = ?')
    .get(memberId) as { deleted_at: string | null }).deleted_at);
}

async function deleteAccount(slug: string, memberId: string) {
  return request(createApp())
    .post(`/members/${slug}/delete`)
    .set('Cookie', cookieFor(memberId))
    .type('form')
    .send({ confirmed: '1' });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the confirmation screen', () => {
  it('is shown to the account holder', async () => {
    const slug = 'del_owner_sees';
    const id = makeMember({ slug });
    const res = await request(createApp()).get(`/members/${slug}/delete`).set('Cookie', cookieFor(id));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Yes, Delete My Account');
    expect(res.text).not.toContain('cannot be deleted yet');
    // The site offers no restore, so no surface may imply one.
    expect(res.text).not.toMatch(/restore/i);
  });

  it('answers not-found for a member asking about someone else, rather than forbidden', async () => {
    makeMember({ slug: 'del_other_owner' });
    const nosy = makeMember({ slug: 'del_other_nosy' });
    const res = await request(createApp())
      .get('/members/del_other_owner/delete')
      .set('Cookie', cookieFor(nosy));
    expect(res.status).toBe(404);
  });

  // Defect caught: a member with a running recurring donation is not told that
  // it ends with the account, or is offered a way to keep being charged; or a
  // member without one is told about a gift they never set up.
  it('says a running recurring gift ends with the account, and offers no way to keep it', async () => {
    const noGift = makeMember({ slug: 'del_no_gift' });
    const without = await request(createApp()).get('/members/del_no_gift/delete').set('Cookie', cookieFor(noGift));
    expect(without.status).toBe(200);
    expect(without.text).not.toContain('id="recurring-donation-ends"');

    const giver = makeMember({ slug: 'del_with_gift' });
    withDb((db) => insertRecurringDonationSubscription(db, { member_id: giver, status: 'active' }));
    const withGift = await request(createApp()).get('/members/del_with_gift/delete').set('Cookie', cookieFor(giver));
    expect(withGift.status).toBe(200);
    expect(withGift.text).toContain('id="recurring-donation-ends"');
    expect(withGift.text).not.toContain('name="recurringDonation"');
  });

  // Defect caught: an honoree deletes their account believing their public page
  // goes with it, or an ordinary member is told theirs stays.
  it('tells an honoree of either kind that their public page stays, and nobody else', async () => {
    const readers = [
      { slug: 'del_reads_hof', id: makeMember({ slug: 'del_reads_hof', isHof: 1 }), told: true },
      { slug: 'del_reads_bap', id: makeMember({ slug: 'del_reads_bap', isBap: 1 }), told: true },
      { slug: 'del_reads_plain', id: makeMember({ slug: 'del_reads_plain' }), told: false },
    ];
    for (const { slug, id, told } of readers) {
      const res = await request(createApp()).get(`/members/${slug}/delete`).set('Cookie', cookieFor(id));
      expect(res.status, slug).toBe(200);
      expect(res.text.includes('id="honoree-page-stays"'), slug).toBe(told);
    }
  });

  // Defect caught: a deleted account's card goes on being charged each year,
  // with no page left to cancel from: the gift is kept, or is ended only at a
  // period end while a failed charge is still being retried, or one whose
  // cancellation the member had already asked for is passed over.
  it('ends every recurring gift at once at the provider, whatever its state', async () => {
    const mod = await import('../../src/adapters/paymentAdapter');
    const stub = mod.getPaymentAdapter();
    const calls: string[] = [];
    mod.setPaymentAdapterForTests({
      ...stub,
      async cancelSubscriptionAtPeriodEnd(id: string) { calls.push(`period_end:${id}`); },
      async cancelSubscriptionNow(id: string) { calls.push(`now:${id}`); },
    });
    try {
      for (const [slug, gift] of [
        ['del_gift_paid_up', { status: 'active' }],
        ['del_gift_overdue', { status: 'past_due' }],
        ['del_gift_ending', { status: 'active', is_cancel_at_period_end: 1, cancel_requested_at: '2026-01-01T00:00:00.000Z' }],
      ] as const) {
        const id = makeMember({ slug });
        const sub = `sub_${slug}`;
        const subId = withDb((db) => insertRecurringDonationSubscription(db, {
          member_id: id, stripe_subscription_id: sub, ...gift,
        }));
        calls.length = 0;
        // A post that asks to keep the gift is not obeyed: deletion ends it.
        const res = await request(createApp())
          .post(`/members/${slug}/delete`)
          .set('Cookie', cookieFor(id))
          .type('form')
          .send('confirmed=1&recurringDonation=keep');
        expect(res.status, slug).toBe(200);
        expect(deletedAtOf(id), slug).not.toBeNull();
        expect(calls, slug).toEqual([`now:${sub}`]);
        const row = withDb((db) => db.prepare(
          'SELECT is_cancel_at_period_end FROM recurring_donation_subscriptions WHERE id = ?',
        ).get(subId)) as { is_cancel_at_period_end: number };
        expect(row.is_cancel_at_period_end, slug).toBe(1);
        const audit = withDb((db) => db.prepare(
          "SELECT actor_type, actor_member_id, reason_text FROM audit_entries WHERE action_type = 'payment.recurring_cancel_requested' AND entity_id = ?",
        ).all(subId));
        // A request the member already made is on record, so nothing is added.
        expect(audit, slug).toEqual(slug === 'del_gift_ending'
          ? []
          : [{ actor_type: 'member', actor_member_id: id, reason_text: 'account_deleted' }]);
      }
    } finally {
      mod.resetPaymentAdapterForTests();
    }
  });

  // Defect caught: a deletion posting its confirmation twice (a hand-made
  // request) deletes the account on whichever value the code happened to read,
  // or throws.
  it('refuses a repeated confirmation and deletes nothing; the corrected form deletes', async () => {
    const slug = 'del_repeated_confirm';
    const id = makeMember({ slug });
    const res = await request(createApp())
      .post(`/members/${slug}/delete`)
      .set('Cookie', cookieFor(id))
      .type('form')
      .send('confirmed=1&confirmed=1');
    expect(res.status).toBe(422);
    expect(res.text).toContain('class="form-error-banner"');
    expect(res.text).toContain('name="confirmed" value="1"');
    expect(deletedAtOf(id)).toBeNull();

    const corrected = await request(createApp())
      .post(`/members/${slug}/delete`)
      .set('Cookie', cookieFor(id))
      .type('form')
      .send('confirmed=1');
    expect(corrected.status).toBe(200);
    expect(deletedAtOf(id)).not.toBeNull();
  });

  it('refuses an administrator and names what has to happen first', async () => {
    const slug = 'del_admin_blocked';
    const id = makeMember({ slug, isAdmin: 1 });
    const res = await request(createApp()).get(`/members/${slug}/delete`).set('Cookie', cookieFor(id));
    expect(res.status).toBe(200);
    expect(res.text).toContain('cannot be deleted yet');
    expect(res.text).not.toContain('Yes, Delete My Account');
  });
});

describe('the deletion itself', () => {
  it('takes the account, its media, its galleries, its queued mail and its upcoming registrations', async () => {
    const slug = 'del_full_sweep';
    const id = makeMember({ slug });
    const seeded = withDb((db) => {
      const mediaId   = insertMediaItem(db, { uploader_member_id: id, s3_key_thumb: 'thumb/a.jpg', s3_key_display: 'disp/a.jpg' });
      const galleryId = insertMemberGallery(db, { owner_member_id: id });
      const outboxId  = insertOutboxEmail(db, { recipient_member_id: id, recipient_email: 'queued@example.com', status: 'pending' });
      const eventId   = insertEvent(db, { start_date: '2099-01-01' });
      insertRegistration(db, eventId, id, { status: 'confirmed' });
      return { mediaId, galleryId, outboxId, eventId };
    });

    const res = await deleteAccount(slug, id);
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/restore/i);

    withDb((db) => {
      const member = db.prepare(
        'SELECT deleted_at, deletion_requested_at, deletion_grace_expires_at FROM members WHERE id = ?',
      ).get(id) as { deleted_at: string | null; deletion_requested_at: string | null; deletion_grace_expires_at: string | null };
      expect(member.deleted_at).not.toBeNull();
      expect(member.deletion_requested_at).not.toBeNull();
      expect(member.deletion_grace_expires_at).not.toBeNull();

      expect(db.prepare('SELECT 1 FROM media_items WHERE id = ?').get(seeded.mediaId)).toBeUndefined();
      expect(db.prepare('SELECT 1 FROM member_galleries WHERE id = ?').get(seeded.galleryId)).toBeUndefined();

      const queued = db.prepare('SELECT status, last_error, body_text FROM outbox_emails WHERE id = ?')
        .get(seeded.outboxId) as { status: string; last_error: string | null; body_text: string | null };
      expect(queued.status).toBe('dead_letter');
      expect(queued.last_error).toBe('recipient_soft_deleted');
      expect(queued.body_text).toBeNull();

      const reg = db.prepare('SELECT status FROM registrations WHERE member_id = ? AND event_id = ?')
        .get(id, seeded.eventId) as { status: string };
      expect(reg.status).toBe('canceled');

      expect(db.prepare(
        "SELECT 1 FROM audit_entries WHERE action_type = 'auth.account_deleted' AND entity_id = ?",
      ).get(id)).toBeTruthy();
    });
  });

  // Defect caught: a member who deletes their account the day they competed is
  // struck from the list of who was there.
  it('keeps the registration at an event with results, and one marked attended, whatever the date', async () => {
    const slug = 'del_was_there';
    const id = makeMember({ slug });
    const tomorrow = isoDaysFromNow(1).slice(0, 10);
    const seeded = withDb((db) => ([
      ['completed', null], ['closed', isoDaysFromNow(0)], ['reg_open', null],
    ] as const).map(([status, attended_at]) => insertRegistration(
      db, insertEvent(db, { status, start_date: tomorrow, end_date: tomorrow }), id, { status: 'confirmed', attended_at },
    )));
    expect((await deleteAccount(slug, id)).status).toBe(200);
    expect(withDb((db) => seeded.map((reg) => db.prepare('SELECT status FROM registrations WHERE id = ?').pluck().get(reg))))
      .toEqual(['confirmed', 'confirmed', 'canceled']);
  });

  // Defect caught: an announcement still waiting for review goes out after the
  // member deleted their account, or they get a second email about it.
  it('withdraws an announcement awaiting review and closes its review, emailing nothing about it', async () => {
    const slug = 'del_held_announcement';
    const id = makeMember({ slug });
    const { annId, itemId } = withDb((db) => {
      const a = insertMemberAnnouncement(db, { member_id: id });
      const i = insertWorkQueueItem(db, { task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: a });
      return { annId: a, itemId: i };
    });
    await deleteAccount(slug, id);
    expect(deletedAtOf(id)).not.toBeNull();

    withDb((db) => {
      expect(db.prepare('SELECT status FROM member_announcements WHERE id = ?').get(annId)).toEqual({ status: 'returned' });
      expect(db.prepare('SELECT status FROM work_queue_items WHERE id = ?').get(itemId)).toEqual({ status: 'dismissed' });
      expect(db.prepare(
        "SELECT COUNT(*) AS c FROM outbox_emails WHERE recipient_member_id = ? AND template_key LIKE 'announce_%'",
      ).get(id)).toEqual({ c: 0 });
    });
  });

  // Defect caught: a deleted member's Community posts or blog posts stay
  // public, or the deletion takes an item they wrote as administrator, or
  // another member's post, or the broadcast record of a post also mailed to
  // the list.
  it('deletes the member\'s Community posts and blog posts at the request, and nothing else', async () => {
    const slug = 'del_community_posts';
    const id = makeMember({ slug });
    const otherId = makeMember({ slug: 'del_community_other' });
    const seeded = withDb((db) => {
      const mine = insertNewsItem(db, { news_type: 'community_post', author_member_id: id, title: 'my-post' });
      const hidden = insertNewsItem(db, { news_type: 'community_post', author_member_id: id, is_public: 0 });
      const asAdmin = insertNewsItem(db, { news_type: 'announcement', author_member_id: id });
      const others = insertNewsItem(db, { news_type: 'community_post', author_member_id: otherId });
      const blog = insertNewsItem(db, { news_type: 'blog_post', author_member_id: id, title: 'my-blog' });
      const othersBlog = insertNewsItem(db, { news_type: 'blog_post', author_member_id: otherId });
      const archive = insertEmailArchive(db, { archive_type: 'announce', mailing_list_id: 'announce', sender_member_id: id });
      const ann = insertMemberAnnouncement(db, {
        member_id: id, status: 'approved', publish_to: 'both', email_archive_id: archive, news_item_id: mine,
      });
      // An after-publication review open on the member's post, and one on
      // another member's post.
      const review = insertWorkQueueItem(db, { task_type: 'member_post_review', entity_type: 'news_item', entity_id: blog, created_by: id });
      const othersReview = insertWorkQueueItem(db, { task_type: 'member_post_review', entity_type: 'news_item', entity_id: othersBlog, created_by: otherId });
      return { mine, hidden, asAdmin, others, blog, othersBlog, archive, ann, review, othersReview };
    });
    await deleteAccount(slug, id);
    expect(deletedAtOf(id)).not.toBeNull();
    // Defect caught: a review stays open on a post that no longer exists, or
    // another member's review is closed with it.
    withDb((db) => {
      expect(db.prepare('SELECT status, resolved_by_member_id FROM work_queue_items WHERE id = ?').get(seeded.review))
        .toEqual({ status: 'dismissed', resolved_by_member_id: null });
      expect(db.prepare('SELECT status FROM work_queue_items WHERE id = ?').get(seeded.othersReview))
        .toEqual({ status: 'open' });
    });

    withDb((db) => {
      const left = (db.prepare('SELECT id FROM news_items WHERE id IN (?, ?, ?, ?, ?, ?)')
        .all(seeded.mine, seeded.hidden, seeded.asAdmin, seeded.others, seeded.blog, seeded.othersBlog) as Array<{ id: string }>)
        .map((r) => r.id).sort();
      // The member's blog post goes with their Community posts; another member's stays.
      expect(left).toEqual([seeded.asAdmin, seeded.others, seeded.othersBlog].sort());
      expect(db.prepare('SELECT email_archive_id, news_item_id FROM member_announcements WHERE id = ?').get(seeded.ann))
        .toEqual({ email_archive_id: seeded.archive, news_item_id: null });
      expect(db.prepare('SELECT COUNT(*) AS c FROM email_archives WHERE id = ?').get(seeded.archive)).toEqual({ c: 1 });
    });
  });

  it('sends the member the one message telling them the window exists', async () => {
    const slug = 'del_sends_notice';
    const id = makeMember({ slug });
    await deleteAccount(slug, id);

    const sent = withDb((db) => db.prepare(
      "SELECT status FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'account_deletion_requested'",
    ).get(id) as { status: string } | undefined);
    expect(sent).toBeTruthy();
    expect(sent!.status).toBe('pending');
  });

  it('leaves the member unable to reach anything but the sign-in page afterwards', async () => {
    const slug = 'del_locked_out';
    const id = makeMember({ slug });
    const cookie = cookieFor(id);
    await deleteAccount(slug, id);

    const profile = await request(createApp()).get(`/members/${slug}`).set('Cookie', cookie);
    // The session no longer signs anyone in, so the profile answers as any
    // non-public profile does to a signed-out visitor, the same answer an
    // unknown slug gets.
    expect(profile.status).toBe(302);
    expect(profile.headers.location).toMatch(/^\/login/);
    const edit = await request(createApp()).get(`/members/${slug}/edit`).set('Cookie', cookie);
    expect(edit.status).toBe(302);
    expect(edit.headers.location).toMatch(/^\/login/);
  });

  it('raises one administrator card for an event whose last organizer has gone', async () => {
    const slug = 'del_last_organizer';
    const id = makeMember({ slug });
    const eventId = withDb((db) => {
      const e = insertEvent(db, { start_date: '2099-02-02' });
      insertEventOrganizer(db, e, id);
      return e;
    });

    await deleteAccount(slug, id);

    const items = withDb((db) => db.prepare(
      "SELECT status FROM work_queue_items WHERE task_type = 'needs_organizer' AND entity_id = ?",
    ).all(eventId) as { status: string }[]);
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe('open');
  });

  it('leaves an event alone while another live organizer remains', async () => {
    const leaving = makeMember({ slug: 'del_co_organizer_a' });
    const staying = makeMember({ slug: 'del_co_organizer_b' });
    const eventId = withDb((db) => {
      const e = insertEvent(db, { start_date: '2099-03-03' });
      insertEventOrganizer(db, e, leaving);
      insertEventOrganizer(db, e, staying);
      return e;
    });

    await deleteAccount('del_co_organizer_a', leaving);

    const items = withDb((db) => db.prepare(
      "SELECT id FROM work_queue_items WHERE task_type = 'needs_organizer' AND entity_id = ?",
    ).all(eventId));
    expect(items).toHaveLength(0);
  });

  it('raises the card when the only other organizer has died', async () => {
    const leaving = makeMember({ slug: 'del_organizer_beside_deceased' });
    const died = makeMember({ slug: 'del_deceased_co_organizer', isDeceased: 1 });
    const eventId = withDb((db) => {
      const e = insertEvent(db, { start_date: '2099-03-04' });
      insertEventOrganizer(db, e, leaving);
      insertEventOrganizer(db, e, died);
      return e;
    });

    await deleteAccount('del_organizer_beside_deceased', leaving);

    const items = withDb((db) => db.prepare(
      "SELECT status FROM work_queue_items WHERE task_type = 'needs_organizer' AND entity_id = ?",
    ).all(eventId) as { status: string }[]);
    expect(items).toEqual([{ status: 'open' }]);
  });

  it('keeps an honoree publishing after their account goes', async () => {
    const slug = 'del_honoree';
    const id = makeMember({ slug, isHof: 1 });
    await deleteAccount(slug, id);

    withDb((db) => {
      expect(db.prepare('SELECT id FROM members_of_record WHERE id = ?').get(id)).toBeTruthy();
      expect(db.prepare('SELECT id FROM members_active WHERE id = ?').get(id)).toBeUndefined();
    });
  });

  it.each([
    { honor: 'Hall of Fame', slug: 'del_private_hof', flags: { is_hof: 1 as const } },
    { honor: 'Big Add Posse', slug: 'del_private_bap', flags: { is_bap: 1 as const } },
  ])('stops showing members a $honor honoree\'s private details at once, and keeps the honor record', async ({ honor, slug, flags }) => {
    // Defect caught: an honoree deletes their account and other members can
    // still read their email, phone and the rest, which the honoree can no
    // longer sign in to hide.
    const bio = `${slug} played from the first world championships on.`;
    const { id, viewer } = withDb((db) => {
      const honoree = insertMember(db, {
        slug, display_name: `Honoree ${slug}`, bio, country: 'Canada', region: 'Alberta', city: 'Lethbridge',
        login_email: `${slug}@example.com`, email_visibility: 'members',
        phone: '303 555 0199', phone_visible: 1, whatsapp: '+1 303 555 0177', whatsapp_visible: 1,
        gender: 'male', show_gender: 1, ...flags,
      });
      completeOnboarding(db, honoree);
      insertMemberLink(db, honoree, { label: 'Own Site', url: `https://${slug}.example.org/` });
      insertMemberClubAffiliation(db, honoree, insertClub(db, { name: `Club of ${slug}` }));
      insertActivePlayerGrant(db, { member_id: honoree, new_active_player_expires_at: isoDaysFromNow(90) });
      insertMediaItem(db, { uploader_member_id: honoree });
      insertMemberGallery(db, { owner_member_id: honoree, name: `Gallery of ${slug}` });
      // Tier 2, so the page offers this viewer the vouch.
      const other = createMemberAtTier(db, { id: `${slug}_viewer`, slug: `${slug}_viewer`, tier: 'tier2' });
      // Media someone else uploaded outlives the honoree's own uploads.
      attachMediaTag(
        db,
        insertMediaItem(db, { uploader_member_id: other, caption: 'A routine' }),
        insertFreeformTag(db, { tag_normalized: `#player_${slug}` }),
      );
      return { id: honoree, viewer: other };
    });
    const memberOnly = [
      `${slug}@example.com`, '303 555 0199', '303 555 0177', `https://${slug}.example.org/`,
      'Gender: Male', 'Lethbridge', 'Alberta', `Club of ${slug}`, 'badge-tier', 'badge-honor', 'id="player-media"',
      `Gallery of ${slug}`, `by_${slug}`, `action="/members/${slug}/vouch"`,
    ];
    const openAsMember = () => request(createApp()).get(`/members/${slug}`).set('Cookie', cookieFor(viewer));

    const before = await openAsMember();
    expect(memberOnly.filter((s) => !before.text.includes(s))).toEqual([]);

    await deleteAccount(slug, id);
    expect(deletedAtOf(id)).not.toBeNull();

    const after = await openAsMember();
    expect(after.status).toBe(200);
    expect(memberOnly.filter((s) => after.text.includes(s))).toEqual([]);
    expect([`Honoree ${slug}`, 'Canada', bio].filter((s) => !after.text.includes(s))).toEqual([]);
    expect(after.text).toMatch(new RegExp(`class="hero-subtitle">[^<]*${honor}`));
    // Nor is the page handed a detail it does not print today.
    const { memberService } = await import('../../src/services/memberService');
    const handed = JSON.stringify(memberService.getMemberProfilePage(slug, { authenticated: true, memberId: viewer }));
    expect(memberOnly.filter((s) => handed.includes(s))).toEqual([]);
  });

  // Defect caught: a deleted honoree's biography disappears for members because
  // it holds a contact detail, or that detail reaches everyone.
  it('shows members, and only members, a deleted honoree\'s biography that holds a contact detail', async () => {
    const slug = 'del_contact_bio';
    const bio = 'Champion in 1998. Write to old.friend@example.com any time.';
    const { id, viewer } = withDb((db) => ({
      id: insertMember(db, { slug, is_hof: 1, bio }),
      viewer: insertMember(db, { slug: `${slug}_viewer` }),
    }));
    await deleteAccount(slug, id);
    expect(deletedAtOf(id)).not.toBeNull();

    const member = await request(createApp()).get(`/members/${slug}`).set('Cookie', cookieFor(viewer));
    expect(member.text).toContain(bio);
    const visitor = await request(createApp()).get(`/members/${slug}`);
    expect(visitor.status).toBe(200);
    expect(visitor.text).not.toContain(bio);
  });

  it('refuses an administrator at the write, not only on the screen', async () => {
    const slug = 'del_admin_post';
    const id = makeMember({ slug, isAdmin: 1 });
    const res = await deleteAccount(slug, id);

    expect(res.status).toBe(422);
    expect(res.text).toContain('administrator role');
    expect(deletedAtOf(id)).toBeNull();
  });

  it('shows the confirmation instead of deleting when the request does not carry the confirmation', async () => {
    const slug = 'del_unconfirmed';
    const id = makeMember({ slug });
    const res = await request(createApp()).post(`/members/${slug}/delete`)
      .set('Cookie', cookieFor(id)).type('form').send({});

    expect(res.status).toBe(200);
    expect(res.text).toContain('Yes, Delete My Account');
    expect(deletedAtOf(id)).toBeNull();
  });

  it('cannot be driven from another member session', async () => {
    const owner = makeMember({ slug: 'del_xowner' });
    const nosy  = makeMember({ slug: 'del_xnosy' });
    const res = await deleteAccount('del_xowner', nosy);

    expect(res.status).toBe(404);
    expect(deletedAtOf(owner)).toBeNull();
  });
});

describe('two overlapping deletion submits', () => {
  // A distinctive grace period, so a done page that lost the figure on the
  // repeat (rendering "within  days") cannot pass for the first one's page.
  const GRACE_DAYS = 45;

  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let storageMod: typeof import('../../src/adapters/mediaStorageAdapter');

  beforeAll(async () => {
    withDb((db) => insertSystemConfig(db, { config_key: 'member_cleanup_grace_days', value_json: String(GRACE_DAYS) }));
    storageMod = await import('../../src/adapters/mediaStorageAdapter');
  });

  afterEach(() => {
    storageMod.resetMediaStorageAdapterForTests();
  });

  // Defect caught: the second of two overlapping submits (a double click on
  // the final button) shows the member the "could not delete" form for an
  // account that is in fact gone, leaves their session cookie in place, or
  // sends the deletion notice and audit row a second time.
  it('both see the done page, and the deletion is recorded and announced once', async () => {
    const slug = 'del_overlap';
    const id = makeMember({ slug });
    withDb((db) => insertMediaItem(db, { uploader_member_id: id }));

    // Both requests pass the sign-in gate before either commits: each is held
    // at the storage delete, the first await of the deletion, until both have
    // arrived there. Released together, the first commits the deletion and the
    // second finds it already done.
    let arrived = 0;
    let releaseAll!: () => void;
    const bothArrived = new Promise<void>((resolve) => { releaseAll = resolve; });
    const realStorage = storageMod.getMediaStorageAdapter();
    storageMod.setMediaStorageAdapterForTests({
      ...realStorage,
      deleteMany: async (keys: readonly string[]) => {
        arrived += 1;
        if (arrived === 2) releaseAll();
        await bothArrived;
        await realStorage.deleteMany(keys);
      },
    });

    const [first, second] = await Promise.all([deleteAccount(slug, id), deleteAccount(slug, id)]);

    for (const res of [first, second]) {
      expect(res.status).toBe(200);
      expect(res.text).toContain('Your account is deleted and you are signed out.');
      expect(res.text).toContain(`within ${GRACE_DAYS} days`);
      const cleared = (res.get('Set-Cookie') ?? []).some((c) =>
        c.startsWith('__Host-footbag_session=') && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c));
      expect(cleared).toBe(true);
    }

    withDb((db) => {
      const notices = db.prepare(
        "SELECT idempotency_key FROM outbox_emails WHERE recipient_member_id = ? AND template_key = 'account_deletion_requested'",
      ).all(id) as { idempotency_key: string }[];
      // Keyed on the member alone, so any later attempt to send it again for
      // this deletion folds into the same row.
      expect(notices).toEqual([{ idempotency_key: `account-deletion:${id}` }]);
      const audits = db.prepare(
        "SELECT COUNT(*) AS n FROM audit_entries WHERE action_type = 'auth.account_deleted' AND entity_id = ?",
      ).get(id) as { n: number };
      expect(audits.n).toBe(1);
    });
  });
});

describe('clearing the stored media', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  let storageMod: typeof import('../../src/adapters/mediaStorageAdapter');

  beforeAll(async () => {
    storageMod = await import('../../src/adapters/mediaStorageAdapter');
  });

  afterEach(() => {
    storageMod.resetMediaStorageAdapterForTests();
  });

  function storedKeysOf(memberId: string): string[] {
    return withDb((db) => (db.prepare(
      'SELECT s3_key_thumb, s3_key_display FROM media_items WHERE uploader_member_id = ?',
    ).all(memberId) as { s3_key_thumb: string | null; s3_key_display: string | null }[])
      .flatMap((r) => [r.s3_key_thumb, r.s3_key_display])
      .filter((k): k is string => Boolean(k)));
  }

  function mediaCountOf(memberId: string): number {
    return withDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM media_items WHERE uploader_member_id = ?')
      .get(memberId) as { n: number }).n);
  }

  // Defect caught: each photo is cleared from the CDN in its own request, so a
  // member with several photos trips the CDN's one-clear-a-second limit and
  // their account cannot be deleted; or a file is left out and goes on serving.
  it('deletes every file the member stored in one storage call', async () => {
    const slug = 'del_one_call';
    const id = makeMember({ slug });
    withDb((db) => {
      for (let i = 0; i < 3; i += 1) insertMediaItem(db, { uploader_member_id: id });
    });
    const expected = storedKeysOf(id);
    expect(expected.length).toBeGreaterThanOrEqual(3);

    const calls: string[][] = [];
    const realStorage = storageMod.getMediaStorageAdapter();
    storageMod.setMediaStorageAdapterForTests({
      ...realStorage,
      deleteMany: async (keys: readonly string[]) => {
        calls.push([...keys]);
        await realStorage.deleteMany(keys);
      },
    });

    const res = await deleteAccount(slug, id);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect([...calls[0]].sort()).toEqual([...expected].sort());
    expect(mediaCountOf(id)).toBe(0);
  });

  // Defect caught: the CDN refuses the clear, the account is marked deleted
  // anyway, and the member's photos go on serving with nothing left to retry.
  it('leaves the account and its media intact when the storage delete fails', async () => {
    const slug = 'del_storage_down';
    const id = makeMember({ slug });
    withDb((db) => insertMediaItem(db, { uploader_member_id: id }));
    const realStorage = storageMod.getMediaStorageAdapter();
    storageMod.setMediaStorageAdapterForTests({
      ...realStorage,
      deleteMany: async () => { throw new Error('edge clear refused'); },
    });

    await deleteAccount(slug, id);

    expect(deletedAtOf(id)).toBeNull();
    expect(mediaCountOf(id)).toBe(1);
  });
});

describe('cross-origin protection', () => {
  it('refuses a deletion posted from another origin', async () => {
    const slug = 'del_csrf';
    const id = makeMember({ slug });
    await expectCsrfReject(createApp(), 'post', `/members/${slug}/delete`, {
      cookie: cookieFor(id),
      body:   { confirmed: '1' },
    });
    expect(deletedAtOf(id)).toBeNull();
  });
});
