/**
 * Integration tests for the SYS_Check_Active_Player_Expiry daily worker
 * (runDailyPass). Exercises against a real SQLite database; verifies outbox
 * enqueues, applyExpiry ledger writes, and per-gating-branch suppression of
 * sends.
 *
 * Test isolation: `active_player_grants` is append-only (no DELETE allowed
 * by trigger), so leftover rows from prior tests would otherwise pollute
 * each test's candidate set. Two mitigations together provide isolation:
 *  - each test uses a unique calendar year for `now`, separating its time
 *    window from sibling tests;
 *  - assertions are scoped to the test's own member id (outbox, reminder-
 *    sent, latest-grant lookups all filter by member_id), so service-level
 *    counter values that aggregate across the DB are not asserted directly.
 *
 * Adversarial coverage: idempotency under same-day reruns, a renewal
 * generating a fresh reminder cycle, tier-filter at the view, unsubscribe /
 * bounced / missing-email gating, and the subscription a mailed member is given
 * so that the message's own unsubscribe control stops the next one.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from 'supertest';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { expectLoggedError } from '../setup-env';
import {
  createTestSessionJwt,
  insertMember,
  insertActivePlayerGrant,
  createMemberAtTier,
  insertMailingListSubscription,
} from '../fixtures/factories';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('3090');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let expirySvc: typeof import('../../src/services/activePlayerExpiryService');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  expirySvc = await import('../../src/services/activePlayerExpiryService');
});

afterAll(() => cleanupTestDb(dbPath));

let _testYear = 2050;
function nextNow(monthDay = '06-15T12:00:00.000Z'): Date {
  const year = _testYear++;
  return new Date(`${year}-${monthDay}`);
}

let _seq = 0;
function nextId(): string {
  _seq += 1;
  return `apes-${_seq.toString().padStart(4, '0')}`;
}

interface SeedOpts {
  id?: string;
  slug?: string;
  expires_at?: string;
  tier?: 'tier0' | 'tier1' | 'tier2' | 'tier3';
  email_status?: 'ok' | 'bounced' | 'complained' | 'suppressed';
  login_email?: string | null;
  subscribe_status?: 'subscribed' | 'unsubscribed';
  deceased?: boolean;
}

function seedMember(opts: SeedOpts = {}): { id: string; slug: string } {
  const id   = opts.id   ?? nextId();
  const slug = opts.slug ?? `apes_user_${_seq}`;
  const db = new BetterSqlite3(dbPath);
  try {
    if (opts.tier && opts.tier !== 'tier0') {
      createMemberAtTier(db, { id, slug, tier: opts.tier });
    } else {
      insertMember(db, { id, slug, is_deceased: opts.deceased ? 1 : 0 });
    }
    if (opts.expires_at) {
      insertActivePlayerGrant(db, {
        member_id: id,
        change_type: 'grant',
        new_active_player_expires_at: opts.expires_at,
        reason_code: 'official_event_attendance',
      });
    }
    if (opts.email_status && opts.email_status !== 'ok') {
      db.prepare('UPDATE members SET email_status = ? WHERE id = ?').run(opts.email_status, id);
    }
    if (opts.login_email === null) {
      db.prepare(`
        UPDATE members
        SET login_email = NULL,
            login_email_normalized = NULL,
            email_verified_at = NULL,
            password_hash = NULL,
            password_changed_at = NULL,
            personal_data_purged_at = ?
        WHERE id = ?
      `).run('2025-01-01T00:00:00.000Z', id);
    }
    if (opts.subscribe_status) {
      insertMailingListSubscription(db, {
        id: `mls-${id}`,
        list_slug: 'active-player-reminders',
        member_id: id,
        status: opts.subscribe_status,
      });
    }
  } finally {
    db.close();
  }
  return { id, slug };
}

function isoDayOffset(base: Date, days: number, hourUtc = 12): string {
  const t = base.getTime() + days * MS_PER_DAY;
  const d = new Date(t);
  return new Date(Date.UTC(
    d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(),
    hourUtc, 0, 0, 0,
  )).toISOString();
}

function readOutboxForMember(memberId: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    const r = db.prepare('SELECT COUNT(*) AS n FROM outbox_emails WHERE recipient_member_id = ?').get(memberId) as { n: number };
    return r.n;
  } finally {
    db.close();
  }
}

function readOutboxRowForMember(memberId: string): { subject: string; body_text: string; idempotency_key: string | null; mailing_list_id: string | null } | undefined {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    // Each caller seeds its own member and enqueues one mail to them, so the
    // recipient identifies the row outright. Asserting that beats taking the
    // newest: a case that ever enqueues two is named rather than silently
    // handing back whichever won a millisecond tie against a random outbox id.
    return theOnlyRow<{ subject: string; body_text: string; idempotency_key: string | null; mailing_list_id: string | null }>(
      db,
      rowPin('outbox_emails', 'recipient_member_id = ?', [memberId]),
    );
  } finally {
    db.close();
  }
}

function readReminderSentCountForMember(memberId: string): number {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    const r = db.prepare('SELECT COUNT(*) AS n FROM active_player_reminder_sent WHERE member_id = ?').get(memberId) as { n: number };
    return r.n;
  } finally {
    db.close();
  }
}

function readReminderLabelsForMember(memberId: string): string[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    return (db.prepare(
      'SELECT offset_label FROM active_player_reminder_sent WHERE member_id = ? ORDER BY offset_label',
    ).all(memberId) as { offset_label: string }[]).map((r) => r.offset_label);
  } finally {
    db.close();
  }
}

function readLatestGrantChangeType(memberId: string): string | undefined {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    // ordering-is-the-contract: active-player grant ids are UUIDv7, whose
    // millisecond prefix and same-millisecond counter make them increase with
    // insertion, so this tiebreak really does name the newest grant. That is
    // not true of the random ids most tables here use.
    const r = db.prepare(`
      SELECT change_type FROM active_player_grants
      WHERE member_id = ? ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(memberId) as { change_type: string } | undefined;
    return r?.change_type;
  } finally {
    db.close();
  }
}

describe('runDailyPass — reminder enqueue per offset', () => {
  it('Tier 0 expiring at T-30 enqueues a days_1 reminder', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 30) });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(1);
    expect(readReminderSentCountForMember(m.id)).toBe(1);
    const row = readOutboxRowForMember(m.id)!;
    expect(row.mailing_list_id).toBe('active-player-reminders');
    expect(row.idempotency_key).toContain(`ap-reminder:${m.id}:`);
    expect(row.subject).toMatch(/Active Player/);
    expect(row.body_text).toMatch(/vouched|qualifying event|club/);
  });

  it('Tier 0 expiring at T-7 enqueues a days_2 reminder', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 7) });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(1);
    expect(readReminderSentCountForMember(m.id)).toBe(1);
  });

  it('an expiry later the same day sends nothing: the status is still current', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 0, 14) });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(0);
    expect(readReminderSentCountForMember(m.id)).toBe(0);
    expect(readLatestGrantChangeType(m.id)).toBe('grant');
  });

  it('Tier 0 before the first window opens (T-31) sends no reminder', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 31) });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(0);
    expect(readReminderSentCountForMember(m.id)).toBe(0);
  });

  // A pass that does not run on the offset's exact day (the worker down, a
  // deploy at the wrong moment) must not cost the member their reminder; the
  // sent ledger is what keeps it to one.
  it('Tier 0 inside the days_1 window (T-15) still gets the reminder, once across passes', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 15) });

    expirySvc.runDailyPass({ now });
    expirySvc.runDailyPass({ now: new Date(now.getTime() + 86_400_000) });

    expect(readOutboxForMember(m.id)).toBe(1);
    expect(readReminderLabelsForMember(m.id)).toEqual(['days_1']);
  });

  it('after both windows were missed (T-5) sends only the more urgent reminder', () => {
    // Telling a member five days out that their status ends in a month would be
    // false, and two reminders on one day is one too many.
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 5) });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(1);
    expect(readReminderLabelsForMember(m.id)).toEqual(['days_2']);
  });
});

describe('runDailyPass — one failing member', () => {
  // Committing the expiry before the send meant a failed send lost the ending
  // notice for good, since a later pass sees the status already ended; and an
  // uncaught throw aborted the pass for every member after the failing one.
  it('rolls the failing member back whole, still serves the rest, and sends both on the next pass', async () => {
    expectLoggedError('SYS_Check_Active_Player_Expiry: candidate failed');
    const { emailService } = await import('../../src/services/emailService');
    const now = nextNow();
    const failing = seedMember({ expires_at: isoDayOffset(now, -2) });
    const other = seedMember({ expires_at: isoDayOffset(now, -1) });
    const realSend = emailService.send.bind(emailService);
    const spy = vi.spyOn(emailService, 'send').mockImplementation((input) => {
      if (input.recipientMemberId === failing.id) throw new Error('outbox unavailable');
      return realSend(input);
    });
    let first: ReturnType<typeof expirySvc.runDailyPass>;
    try {
      first = expirySvc.runDailyPass({ now });
    } finally {
      spy.mockRestore();
    }

    expect(first.failed).toBe(1);
    expect(readLatestGrantChangeType(failing.id)).toBe('grant');
    expect(readOutboxForMember(failing.id)).toBe(0);
    expect(readLatestGrantChangeType(other.id)).toBe('expire');
    expect(readOutboxForMember(other.id)).toBe(1);

    const second = expirySvc.runDailyPass({ now });
    expect(second.failed).toBe(0);
    expect(readLatestGrantChangeType(failing.id)).toBe('expire');
    expect(readOutboxForMember(failing.id)).toBe(1);
  });
});

describe('runDailyPass — the day-of ending notice', () => {
  it('an expiry earlier the same day sends the ending notice with the expire row', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 0, 8) });

    expirySvc.runDailyPass({ now });

    expect(readLatestGrantChangeType(m.id)).toBe('expire');
    expect(readOutboxForMember(m.id)).toBe(1);
    const row = readOutboxRowForMember(m.id)!;
    expect(row.subject).toMatch(/has ended/);
    expect(row.body_text).toMatch(/ended on/);
    expect(row.body_text).not.toMatch(/expires on/);
  });

  it('an expiry several days old still sends the ending notice, once', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, -3) });

    expirySvc.runDailyPass({ now });
    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(1);
    expect(readReminderSentCountForMember(m.id)).toBe(1);
  });

  it('an unsubscribed member is expired but not mailed', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, -1), subscribe_status: 'unsubscribed' });

    expirySvc.runDailyPass({ now });

    expect(readLatestGrantChangeType(m.id)).toBe('expire');
    expect(readOutboxForMember(m.id)).toBe(0);
  });

  // Defect caught: suppressing mail to a deceased member by dropping them from
  // the candidate set would also stop their expire row being written, leaving
  // them an Active Player forever; or the ending notice reaches their family.
  it('a deceased member is expired on the ledger but not mailed', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, -1), deceased: true });

    const r = expirySvc.runDailyPass({ now });

    // This is the only deceased member the file seeds, so the pass's count of
    // them is exact even though the other counters aggregate across cases.
    expect(r.skipped_deceased).toBe(1);
    expect(readLatestGrantChangeType(m.id)).toBe('expire');
    expect(readOutboxForMember(m.id)).toBe(0);
    expect(readReminderSentCountForMember(m.id)).toBe(0);
  });
});

describe('runDailyPass — the expiry instant', () => {
  // The status ends at its expiry instant: the status view already counts a
  // member as lapsed when the expiry equals now, so the pass must expire them
  // then too. Each case passes the instant explicitly.
  const at = (now: Date, deltaMs: number): string => new Date(now.getTime() + deltaMs).toISOString();

  // Defect caught: a member whose expiry is one millisecond away is expired
  // early and told their status has ended while it is still current.
  it('one millisecond before the expiry, the status is left current and no notice goes', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: at(now, 1) });

    expirySvc.runDailyPass({ now });

    expect(readLatestGrantChangeType(m.id)).toBe('grant');
    expect(readOutboxForMember(m.id)).toBe(0);
  });

  // Defect caught: a pass run at the exact expiry instant treats the status as
  // current, so the member already lacks Tier 1 benefits but gets no expire
  // row or ending notice from that run.
  it('at the expiry instant, the status is expired and the ending notice goes', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: at(now, 0) });

    expirySvc.runDailyPass({ now });

    expect(readLatestGrantChangeType(m.id)).toBe('expire');
    expect(readOutboxForMember(m.id)).toBe(1);
    expect(readReminderLabelsForMember(m.id)).toEqual(['day_of']);
  });

  // Defect caught: a grant lapsed by a millisecond is not expired.
  it('one millisecond after the expiry, the status is expired and the ending notice goes', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: at(now, -1) });

    expirySvc.runDailyPass({ now });

    expect(readLatestGrantChangeType(m.id)).toBe('expire');
    expect(readOutboxForMember(m.id)).toBe(1);
  });
});

describe('runDailyPass — expiry ledger', () => {
  it('lapsed Tier 0 (T-1) gets an expire ledger row', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, -1) });

    expirySvc.runDailyPass({ now });

    expect(readLatestGrantChangeType(m.id)).toBe('expire');
  });

  it('re-running the worker after expire is a no-op (idempotent on the latest grant)', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, -3) });

    expirySvc.runDailyPass({ now });
    expirySvc.runDailyPass({ now });

    // Only one expire row should ever land for this grant.
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const count = db.prepare(`
      SELECT COUNT(*) AS n FROM active_player_grants
      WHERE member_id = ? AND change_type = 'expire'
    `).get(m.id) as { n: number };
    db.close();
    expect(count.n).toBe(1);
  });
});

describe('runDailyPass — tier filtering', () => {
  it('Tier 1+ members are not in the candidate set even with a stray AP grant', () => {
    const now = nextNow();
    const id = `m-t1-filter-${_testYear}`;
    const db = new BetterSqlite3(dbPath);
    createMemberAtTier(db, { id, slug: `m_t1_filter_${_testYear}`, tier: 'tier1' });
    insertActivePlayerGrant(db, {
      member_id: id,
      change_type: 'grant',
      new_active_player_expires_at: isoDayOffset(now, 30),
      reason_code: 'official_event_attendance',
    });
    db.close();

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(id)).toBe(0);
    expect(readReminderSentCountForMember(id)).toBe(0);
  });
});

describe('runDailyPass — email / subscription gating', () => {
  it('explicit unsubscribed status blocks the reminder', () => {
    const now = nextNow();
    const m = seedMember({
      expires_at: isoDayOffset(now, 30),
      subscribe_status: 'unsubscribed',
    });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(0);
    expect(readReminderSentCountForMember(m.id)).toBe(0);
  });

  it('email_status=bounced blocks the reminder', () => {
    const now = nextNow();
    const m = seedMember({
      expires_at: isoDayOffset(now, 30),
      email_status: 'bounced',
    });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(0);
    expect(readReminderSentCountForMember(m.id)).toBe(0);
  });

  it('null login_email (purged account) blocks the reminder', () => {
    const now = nextNow();
    const m = seedMember({
      expires_at: isoDayOffset(now, 30),
      login_email: null,
    });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(0);
    expect(readReminderSentCountForMember(m.id)).toBe(0);
  });

  it('absence of mailing_list_subscriptions row = subscribed by default', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 7) });

    expirySvc.runDailyPass({ now });

    expect(readOutboxForMember(m.id)).toBe(1);
  });
});

describe('runDailyPass — the subscription a reminder rests on', () => {
  function subscriptionStatuses(memberId: string): string[] {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      return (db.prepare(
        "SELECT status FROM mailing_list_subscriptions WHERE mailing_list_id = 'active-player-reminders' AND member_id = ?",
      ).all(memberId) as { status: string }[]).map((r) => r.status);
    } finally {
      db.close();
    }
  }

  // Defect caught: the member is mailed with no subscription on file, so an
  // unsubscribe, a bounce or a spam report about the message has nothing to
  // act on, or a member who was not mailed is recorded as subscribed.
  it('a mailed member is on the list from then on, for a reminder and for the ending notice, and no one else is', () => {
    const now = nextNow();
    const reminded = seedMember({ expires_at: isoDayOffset(now, 30) });
    const ended = seedMember({ expires_at: isoDayOffset(now, -1) });
    const bounced = seedMember({ expires_at: isoDayOffset(now, 30), email_status: 'bounced' });
    const notDue = seedMember({ expires_at: isoDayOffset(now, 31) });

    expirySvc.runDailyPass({ now });
    expirySvc.runDailyPass({ now });

    expect(subscriptionStatuses(reminded.id)).toEqual(['subscribed']);
    expect(subscriptionStatuses(ended.id)).toEqual(['subscribed']);
    expect(subscriptionStatuses(bounced.id)).toEqual([]);
    expect(subscriptionStatuses(notDue.id)).toEqual([]);
  });

  // Defect caught: a send that failed leaves the member recorded as subscribed
  // by a message that never existed.
  it('a reminder that could not be queued leaves no subscription behind, and the next pass makes both', async () => {
    expectLoggedError('SYS_Check_Active_Player_Expiry: candidate failed');
    const { emailService } = await import('../../src/services/emailService');
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 30) });
    const spy = vi.spyOn(emailService, 'send').mockImplementation(() => {
      throw new Error('outbox unavailable');
    });
    try {
      expirySvc.runDailyPass({ now });
    } finally {
      spy.mockRestore();
    }
    expect(subscriptionStatuses(m.id)).toEqual([]);
    expect(readReminderSentCountForMember(m.id)).toBe(0);

    expirySvc.runDailyPass({ now });
    expect(subscriptionStatuses(m.id)).toEqual(['subscribed']);
    expect(readOutboxForMember(m.id)).toBe(1);
  });

  // Defect caught: the unsubscribe control on a reminder says it worked and
  // records nothing, so the next reminder still goes; or the member's own page
  // says the reminders are off while the job sends them.
  it('the page and the job agree, and unsubscribing from the reminder itself stops the next one', async () => {
    const createApp = await importApp();
    const { runRegistryJobNow } = await import('../../src/testkit/runRegistryJob');
    const { createCommunicationService } = await import('../../src/services/communicationService');
    const { createStubSesAdapter } = await import('../../src/adapters/sesAdapter');
    const now = nextNow();
    const expires = isoDayOffset(now, 30);
    const leaver = seedMember({ expires_at: expires });
    const stayer = seedMember({ expires_at: expires });
    const reminderCard = async (m: { id: string; slug: string }): Promise<string> => {
      const res = await request(createApp())
        .get(`/members/${m.slug}/email-preferences`)
        .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: m.id })}`);
      const card = res.text.split('<div class="card mb-2">').find((c) => c.includes('value="active-player-reminders"'));
      return /class="card-meta">([^<]*)</.exec(card ?? '')?.[1] ?? '';
    };

    // No subscription on file: the page says on, and the job sends.
    expect(subscriptionStatuses(leaver.id)).toEqual([]);
    expect(await reminderCard(leaver)).toBe('Receiving');
    await runRegistryJobNow('SYS_Check_Active_Player_Expiry', { now });
    expect(readOutboxForMember(leaver.id)).toBe(1);
    expect(await reminderCard(leaver)).toBe('Receiving');

    const ses = createStubSesAdapter();
    await createCommunicationService(ses).processSendQueue({ limit: 500, bulkLimit: 500 });
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const { login_email: address } = db.prepare('SELECT login_email FROM members WHERE id = ?')
      .get(leaver.id) as { login_email: string };
    db.close();
    const delivered = ses.sentMessages.filter((msg) => msg.to === address);
    expect(delivered).toHaveLength(1);
    const link = new URL(/^<(.+)>$/.exec(delivered[0]!.headers!['List-Unsubscribe']!)![1]!);
    const pressed = await request(createApp()).post(`${link.pathname}${link.search}`);
    expect(pressed.status).toBe(200);
    expect(subscriptionStatuses(leaver.id)).toEqual(['unsubscribed']);
    expect(await reminderCard(leaver)).toBe('Not receiving');

    // The more urgent reminder falls due: it goes to the member who stayed.
    await runRegistryJobNow('SYS_Check_Active_Player_Expiry', { now: new Date(now.getTime() + 23 * MS_PER_DAY) });
    expect(readReminderLabelsForMember(stayer.id)).toEqual(['days_1', 'days_2']);
    expect(readOutboxForMember(stayer.id)).toBe(2);
    expect(readReminderLabelsForMember(leaver.id)).toEqual(['days_1']);
    expect(readOutboxForMember(leaver.id)).toBe(1);
  });
});

describe('runDailyPass — idempotency across runs', () => {
  it('two same-day passes enqueue only one reminder per offset', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 30) });

    expirySvc.runDailyPass({ now });
    expirySvc.runDailyPass({ now });

    expect(readReminderSentCountForMember(m.id)).toBe(1);
    expect(readOutboxForMember(m.id)).toBe(1);
  });

  it('a renewal (new grant with later expiry) generates a fresh reminder cycle', () => {
    const now = nextNow();
    const m = seedMember({ expires_at: isoDayOffset(now, 7) });

    expirySvc.runDailyPass({ now });
    expect(readOutboxForMember(m.id)).toBe(1);

    const db = new BetterSqlite3(dbPath);
    insertActivePlayerGrant(db, {
      member_id: m.id,
      change_type: 'extend',
      old_active_player_expires_at: isoDayOffset(now, 7),
      new_active_player_expires_at: isoDayOffset(now, 30),
      reason_code: 'official_event_attendance',
    });
    db.close();

    expirySvc.runDailyPass({ now });
    expect(readReminderSentCountForMember(m.id)).toBe(2);
    expect(readOutboxForMember(m.id)).toBe(2);
  });
});

describe('runDailyPass — return shape (counter contract)', () => {
  it('returns the RunDailyPassResult shape with all expected counter keys', () => {
    const now = nextNow();
    const r = expirySvc.runDailyPass({ now });
    expect(r).toMatchObject({
      candidates_scanned:       expect.any(Number),
      reminders_enqueued:       expect.any(Number),
      expiry_rows_applied:      expect.any(Number),
      skipped_outside_window:   expect.any(Number),
      skipped_non_tier0:        expect.any(Number),
      skipped_unsubscribed:     expect.any(Number),
      skipped_email_suppressed: expect.any(Number),
      skipped_already_sent:     expect.any(Number),
      skipped_missing_email:    expect.any(Number),
      skipped_deceased:         expect.any(Number),
    });
  });
});
