/**
 * Integration tests for CommunicationService: outbox enqueue, drain, retry,
 * dead-letter, and admin pause.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { expectLoggedError } from '../setup-env';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMember, insertSystemConfig, insertMailingListSubscription } from '../fixtures/factories';
import { armWriteFault } from '../fixtures/faultInjection';

const { dbPath } = setTestEnv('3066');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createCommunicationService: typeof import('../../src/services/communicationService').createCommunicationService;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createStubSesAdapter: typeof import('../../src/adapters/sesAdapter').createStubSesAdapter;

// Every enqueue names a recipient member: the id is the only column erasure can
// reach an outbox row through, so the service requires it. The address and the
// member are independent here -- the tests vary the address, and this member
// exists purely to satisfy that contract.
const RECIPIENT_ID = 'comms-recipient';

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: RECIPIENT_ID, login_email: 'comms-recipient@example.com' });
  db.close();
  const commsMod = await import('../../src/services/communicationService');
  const sesMod = await import('../../src/adapters/sesAdapter');
  createCommunicationService = commsMod.createCommunicationService;
  createStubSesAdapter = sesMod.createStubSesAdapter;
});

afterAll(() => cleanupTestDb(dbPath));

/** Clear outbox_emails between tests so state doesn't leak. */
beforeEach(() => {
  const db = new BetterSqlite3(dbPath);
  db.prepare('DELETE FROM outbox_emails').run();
  db.close();
});

/**
 * A single send is an audience of one member, so these adapt the one-recipient
 * shape these tests assert against onto the single enqueue path. Keeping them
 * here rather than in the service is the point: the service has one mechanism,
 * and the caller decides how to read its outcome.
 */
type SingleInput = {
  recipientEmail: string;
  recipientMemberId: string;
  subject: string;
  bodyText: string;
  idempotencyKey?: string;
  scheduledFor?: string;
  mailingListId?: string;
  templateKey?: string | null;
};

function callOne(
  svc: { enqueue: (i: never) => { enqueued: number; duplicates: number; ids: string[] } },
  input: SingleInput,
  strict = false,
) {
  const outcome = svc.enqueue({
    audience: {
      kind: 'address',
      email: input.recipientEmail,
      memberId: input.recipientMemberId,
      listTag: input.mailingListId,
    },
    subject: input.subject,
    bodyText: input.bodyText,
    templateKey: input.templateKey,
    idempotencyKey: input.idempotencyKey,
    scheduledFor: input.scheduledFor,
    strict,
  } as never);
  if (outcome.duplicates > 0) return { id: outcome.ids[0], status: 'duplicate' as const };
  if (outcome.enqueued > 0) return { id: outcome.ids[0], status: 'enqueued' as const };
  return { id: null as unknown as string, status: 'suppressed' as const };
}

/** The list audience, read back as the two counts a fan-out reports. */
function callList(
  svc: { enqueue: (i: never) => { enqueued: number; duplicates: number } },
  input: { mailingListSlug: string; subject: string; bodyText: string; idempotencyKeyPrefix: string },
) {
  const outcome = svc.enqueue({
    audience: { kind: 'list', slug: input.mailingListSlug },
    subject: input.subject,
    bodyText: input.bodyText,
    idempotencyKey: input.idempotencyKeyPrefix,
  } as never);
  return { enqueued: outcome.enqueued, duplicates: outcome.duplicates };
}

function readRow(id: string): Record<string, unknown> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db.prepare('SELECT * FROM outbox_emails WHERE id = ?').get(id) as Record<string, unknown>;
  db.close();
  return row;
}

describe('enqueue: single-recipient sends', () => {
  it('inserts a pending row', () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id, status } = callOne(svc, {
      recipientEmail: 'to@example.com',
      recipientMemberId: RECIPIENT_ID,
      subject: 'Hi',
      bodyText: 'hello',
    });
    expect(status).toBe('enqueued');
    const row = readRow(id);
    expect(row.status).toBe('pending');
    expect(row.recipient_email).toBe('to@example.com');
    expect(row.retry_count).toBe(0);
  });

  it('rejects duplicate idempotency_key as "duplicate"', () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const first = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'A', bodyText: 'x',
      idempotencyKey: 'idem-1',
    });
    const second = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'A', bodyText: 'x',
      idempotencyKey: 'idem-1',
    });
    expect(first.status).toBe('enqueued');
    expect(second.status).toBe('duplicate');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const count = db.prepare('SELECT COUNT(*) AS n FROM outbox_emails WHERE idempotency_key=?')
      .get('idem-1') as { n: number };
    db.close();
    expect(count.n).toBe(1);
  });

  it('returns the original row id on idempotency-key retry', () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const first = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'A', bodyText: 'x',
      idempotencyKey: 'idem-retry',
    });
    const second = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'A', bodyText: 'x',
      idempotencyKey: 'idem-retry',
    });
    const third = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'A', bodyText: 'x',
      idempotencyKey: 'idem-retry',
    });
    expect(second.id).toBe(first.id);
    expect(third.id).toBe(first.id);
  });

  it('returns the original row id even when retry payload differs', () => {
    // Idempotency takes precedence over payload equality: once a key is
    // claimed, any later enqueue with that key returns the same id.
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const first = callOne(svc, {
      recipientEmail: 'original@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Original', bodyText: 'first body',
      idempotencyKey: 'idem-diff',
    });
    const retry = callOne(svc, {
      recipientEmail: 'different@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Different', bodyText: 'other body',
      idempotencyKey: 'idem-diff',
    });
    expect(retry.status).toBe('duplicate');
    expect(retry.id).toBe(first.id);
    const row = readRow(first.id);
    expect(row.recipient_email).toBe('original@example.com');
    expect(row.subject).toBe('Original');
  });

  it('different idempotency keys produce different ids', () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const a = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'A', bodyText: 'x',
      idempotencyKey: 'idem-A',
    });
    const b = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'B', bodyText: 'y',
      idempotencyKey: 'idem-B',
    });
    expect(a.status).toBe('enqueued');
    expect(b.status).toBe('enqueued');
    expect(a.id).not.toBe(b.id);
  });

  it('absent idempotency key allows multiple distinct rows', () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const a = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'x',
    });
    const b = callOne(svc, {
      recipientEmail: 'to@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'x',
    });
    expect(a.status).toBe('enqueued');
    expect(b.status).toBe('enqueued');
    expect(a.id).not.toBe(b.id);
  });

  it('requires recipientEmail, subject, bodyText (ValidationError, not a bare Error)', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    expect(() => callOne(svc, { recipientEmail: '', recipientMemberId: RECIPIENT_ID, subject: 's', bodyText: 'b' })).toThrow(ValidationError);
    expect(() => callOne(svc, { recipientEmail: 'a@b.c', recipientMemberId: RECIPIENT_ID, subject: '', bodyText: 'b' })).toThrow(ValidationError);
    expect(() => callOne(svc, { recipientEmail: 'a@b.c', recipientMemberId: RECIPIENT_ID, subject: 's', bodyText: '' })).toThrow(ValidationError);
  });
});

describe('strict sends', () => {
  it('returns the same one-recipient outcome as an ordinary send on success', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const result = callOne(svc, {
      recipientEmail: 'must-succeed@example.com',
      recipientMemberId: RECIPIENT_ID,
      subject: 'Hi',
      bodyText: 'hello',
    }, true);
    expect(result.status).toBe('enqueued');
    expect(typeof result.id).toBe('string');
    const row = readRow(result.id);
    expect(row.status).toBe('pending');
  });

  it('re-throws ValidationError unchanged (preserves the 422 controller mapping)', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    expect(() => callOne(svc, {
      recipientEmail: '',
      recipientMemberId: RECIPIENT_ID,
      subject: 'Hi',
      bodyText: 'hello',
    }, true)).toThrow(ValidationError);
  });

  it('wraps a transport-layer surprise as ServiceUnavailableError', async () => {
    expectLoggedError('strict send: outbox enqueue failed');
    const { ServiceUnavailableError } = await import('../../src/services/serviceErrors');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    // A row whose recipient member does not exist violates the outbox foreign
    // key, which surfaces as a bare SQLite error. That stands in for the
    // transport-layer surprises (busy, schema mismatch, OOM) the strict
    // contract must convert rather than propagate raw.
    expect(() => callOne(svc, {
      recipientEmail: 'wrapped@example.com',
      recipientMemberId: 'no-such-member',
      subject: 'Hi',
      bodyText: 'hello',
    }, true)).toThrow(ServiceUnavailableError);
  });

  it('refuses a bulk audience: bypassing suppression for a broadcast burns the sender reputation', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const svc = createCommunicationService(createStubSesAdapter());
    expect(() => svc.enqueue({
      audience: { kind: 'list', slug: 'newsletter' },
      subject: 'Hi',
      bodyText: 'hello',
      strict: true,
    })).toThrow(ValidationError);
  });
});

describe('enqueue: mailbox suppression', () => {
  function seedMemberWithStatus(email: string, status: 'ok' | 'bounced' | 'complained' | 'suppressed'): string {
    const db = new BetterSqlite3(dbPath);
    const memberId = insertMember(db, { login_email: email, email_status: status });
    db.close();
    return memberId;
  }

  function outboxCount(): number {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number };
    db.close();
    return row.n;
  }

  it('suppresses a best-effort send to a bounced member mailbox (no row written)', () => {
    const memberId = seedMemberWithStatus('bounced-mailbox@example.com', 'bounced');
    const svc = createCommunicationService(createStubSesAdapter());
    const res = callOne(svc, {
      recipientEmail: 'bounced-mailbox@example.com',
      recipientMemberId: memberId,
      subject: 'Hi',
      bodyText: 'b',
    });
    expect(res).toEqual({ id: null, status: 'suppressed' });
    expect(outboxCount()).toBe(0);
  });

  it('matches the mailbox case-insensitively (normalized lookup)', () => {
    seedMemberWithStatus('cased-mailbox@example.com', 'complained');
    const svc = createCommunicationService(createStubSesAdapter());
    const res = callOne(svc, {
      recipientEmail: 'Cased-Mailbox@Example.com',
      recipientMemberId: RECIPIENT_ID,
      subject: 'Hi',
      bodyText: 'b',
    });
    expect(res.status).toBe('suppressed');
    expect(outboxCount()).toBe(0);
  });

  it('enqueues normally when the mailbox status is ok', () => {
    const memberId = seedMemberWithStatus('healthy-mailbox@example.com', 'ok');
    const svc = createCommunicationService(createStubSesAdapter());
    const res = callOne(svc, {
      recipientEmail: 'healthy-mailbox@example.com',
      recipientMemberId: memberId,
      subject: 'Hi',
      bodyText: 'b',
    });
    expect(res.status).toBe('enqueued');
  });

  it('enqueues to an address that is no member mailbox, whatever the stamped member id says', () => {
    // The legacy-claim and mailbox-link confirmations deliberately write to
    // an address that is not the member's login email; the gate is keyed on
    // the mailbox being written to, never on the stamped member id.
    const memberId = seedMemberWithStatus('bounced-owner@example.com', 'bounced');
    const svc = createCommunicationService(createStubSesAdapter());
    const res = callOne(svc, {
      recipientEmail: 'their-old-legacy-address@example.org',
      recipientMemberId: memberId,
      subject: 'Hi',
      bodyText: 'b',
    });
    expect(res.status).toBe('enqueued');
  });

  it('strict sends bypass suppression (a security signal still goes out)', () => {
    const memberId = seedMemberWithStatus('bounced-strict@example.com', 'bounced');
    const svc = createCommunicationService(createStubSesAdapter());
    const res = callOne(svc, {
      recipientEmail: 'bounced-strict@example.com',
      recipientMemberId: memberId,
      subject: 'Reset your password',
      bodyText: 'b',
    }, true);
    expect(res.status).toBe('enqueued');
    expect(outboxCount()).toBe(1);
  });
});

describe('processSendQueue', () => {
  it('drains pending → sent via adapter', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const res = await svc.processSendQueue();
    expect(res.sent).toBe(1);
    expect(res.claimed).toBe(1);
    expect(stub.sentMessages).toHaveLength(1);
    expect(stub.sentMessages[0].to).toBe('a@example.com');
    const row = readRow(id);
    expect(row.status).toBe('sent');
    expect(row.sent_at).not.toBeNull();
  });

  it('keeps the identifier the provider returned for the send, so feedback can name the message', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'traced@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    await svc.processSendQueue();
    const row = readRow(id);
    expect(row.status).toBe('sent');
    expect(row.provider_message_id).toBe(stub.sentMessages[0].messageId);
    expect(row.provider_message_id).toBeTruthy();
  });

  it('leaves the provider identifier unset on a row that never sent', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'unsent@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    stub.failNext(new Error('mailbox unavailable'));
    await svc.processSendQueue();
    const row = readRow(id);
    expect(row.status).toBe('pending');
    expect(row.retry_count).toBe(1);
    expect(row.provider_message_id).toBeNull();
  });

  it('leaves the provider identifier unset on a row parked for manual review', async () => {
    expectLoggedError('outbox ambiguous send outcome; parked for manual review');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'ambiguous@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const timeout = new Error('socket hang up') as Error & { code: string };
    timeout.code = 'ECONNRESET';
    stub.failNext(timeout);
    await svc.processSendQueue();
    const row = readRow(id);
    // The whole point of parking: nothing here says whether the message went
    // out, so nothing on the row may imply that it did.
    expect(row.status).toBe('manual_review');
    expect(row.provider_message_id).toBeNull();
  });

  // Defect caught: a usable sign-in link stays in the database and its backups
  // after the message carrying it was sent.
  it('clears the text of a message carrying a live sign-in link when it is sent', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    for (const templateKey of ['account_verify', 'address_recovery', 'password_reset_request']) {
      const { id } = callOne(svc, {
        recipientEmail: 'scrub@example.com',
        recipientMemberId: RECIPIENT_ID,
        subject: 'Your link',
        bodyText: 'Visit https://example.com/x?t=raw-token-abc-123 to continue.',
        templateKey,
      });
      // Pre-send: body_text intact for the worker to read.
      expect(readRow(id).body_text, templateKey).toContain('raw-token-abc-123');
      await svc.processSendQueue();
      const row = readRow(id);
      expect(row.status, templateKey).toBe('sent');
      expect(row.body_text, templateKey).toBeNull();
      // Subject is preserved (no token in subject by design).
      expect(row.subject, templateKey).toBe('Your link');
    }
  });

  // Defect caught: an administrator helping a member cannot read what the
  // member was sent, because sending threw the text away. A message written by
  // hand has no template key, which a comparison with NULL would mishandle.
  it('keeps the text of every other message when it is sent, with or without a template', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    for (const templateKey of ['vouch_confirmation', null]) {
      const bodyText = `The text for ${templateKey ?? 'a message written by hand'}.`;
      const { id } = callOne(svc, {
        recipientEmail: 'kept@example.com', recipientMemberId: RECIPIENT_ID,
        subject: 'Kept', bodyText, templateKey,
      });
      await svc.processSendQueue();
      const row = readRow(id);
      expect(row.status, String(templateKey)).toBe('sent');
      expect(row.body_text, String(templateKey)).toBe(bodyText);
    }
  });

  it('parks a crash-stranded sending row for manual review (its outcome is unknowable)', async () => {
    expectLoggedError('outbox stale sending rows parked for manual review');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'stranded@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    // Simulate a worker killed between markSending and markSent: the row sits
    // in 'sending' with a stale last_attempt_at, invisible to the pending
    // batch. The crash may have happened after a successful provider send, so
    // an automatic retry could deliver the same email twice.
    const db = new BetterSqlite3(dbPath);
    db.prepare(`
      UPDATE outbox_emails
      SET status = 'sending', last_attempt_at = '2020-01-01T00:00:00.000Z'
      WHERE id = ?
    `).run(id!);
    db.close();

    const res = await svc.processSendQueue();
    expect(res.sent).toBe(0);
    expect(res.manualReview).toBe(1);
    const row = readRow(id!);
    expect(row.status).toBe('manual_review');
    expect(row.last_error).toBe('stale_sending_reaped');
  });

  // Defect caught: when recording a successful send fails, the message is
  // treated as unsent and re-queued, so the member receives it twice.
  it('a failure recording a successful send never re-queues the delivered message', async () => {
    expectLoggedError('outbox send succeeded but recording it failed');
    expectLoggedError('outbox stale sending rows parked for manual review');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'recorded@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const fault = armWriteFault(dbPath, {
      table: 'outbox_emails', op: 'UPDATE', when: "NEW.status = 'sent'",
      message: 'injected mark-sent failure',
    });
    let first;
    try {
      first = await svc.processSendQueue();
    } finally {
      fault.disarm();
    }
    // An unrecorded send is not reported as sent, retried, or failed.
    expect(first).toMatchObject({ claimed: 1, sent: 0, failed: 0, deadLettered: 0 });
    expect(stub.sentMessages).toHaveLength(1);
    expect(readRow(id).status).toBe('sending');

    // A later drain inside the lease leaves it alone; once the lease lapses the
    // reaper parks it for an administrator rather than sending it again.
    await svc.processSendQueue();
    expect(stub.sentMessages).toHaveLength(1);
    const db = new BetterSqlite3(dbPath);
    db.prepare(`UPDATE outbox_emails SET last_attempt_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
    db.close();
    await svc.processSendQueue();
    expect(stub.sentMessages).toHaveLength(1);
    expect(readRow(id).status).toBe('manual_review');
  });

  it('does not reap a sending row inside its lease (an in-flight attempt keeps its claim)', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'inflight@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const db = new BetterSqlite3(dbPath);
    db.prepare(`
      UPDATE outbox_emails
      SET status = 'sending', last_attempt_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), id);
    db.close();

    const res = await svc.processSendQueue();
    expect(res.sent).toBe(0);
    expect(readRow(id).status).toBe('sending');
  });

  it('definitive failure backs off: stays pending with a future scheduled_for and a retry bump', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const before = new Date().toISOString();
    stub.failNext(new Error('boom'));
    const res = await svc.processSendQueue();
    expect(res.failed).toBe(1);
    const row = readRow(id!);
    expect(row.status).toBe('pending');
    expect(row.retry_count).toBe(1);
    expect(row.last_error).toBe('boom');
    // First-failure backoff defers the row; it must not be claimable again
    // in the same instant (ISO strings compare lexically).
    expect(String(row.scheduled_for) > before).toBe(true);

    const secondPass = await svc.processSendQueue();
    expect(secondPass.claimed).toBe(0);
    expect(readRow(id!).status).toBe('pending');
  });

  it('moves to dead_letter when a definitive failure exhausts the attempt budget', async () => {
    expectLoggedError('outbox dead-letter');
    // outbox_max_retry_attempts default is 12; seed the row at the last
    // allowed attempt so one more definitive failure dead-letters it.
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const db = new BetterSqlite3(dbPath);
    db.prepare('UPDATE outbox_emails SET retry_count = 11 WHERE id = ?').run(id!);
    db.close();
    stub.failNext(new Error('final-attempt'));
    const res = await svc.processSendQueue();
    expect(res.deadLettered).toBe(1);
    const row = readRow(id!);
    expect(row.status).toBe('dead_letter');
    expect(row.retry_count).toBe(12);
    // Dead-letter clears every body, unlike a send, which clears only one
    // holding a live sign-in link: this message reached nobody, and nothing
    // in the platform re-sends it. The manual-review endings keep theirs,
    // because those messages may have been delivered.
    expect(row.body_text).toBeNull();
  });

  // Defect caught: the mail provider is down for an hour, and everyone who
  // registered during it never receives a verification email.
  it('keeps retrying through a provider outage of three hours', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    let outageMs = 0;
    while (outageMs < 3 * 60 * 60 * 1000) {
      const from = Date.now();
      stub.failNext(new Error('ServiceUnavailable'));
      await svc.processSendQueue();
      const row = readRow(id!);
      expect(row.status, `after ${Math.round(outageMs / 60000)} minutes`).toBe('pending');
      outageMs += Date.parse(String(row.scheduled_for)) - from;
      // The wait is over: the row is due again.
      const db = new BetterSqlite3(dbPath);
      db.prepare('UPDATE outbox_emails SET scheduled_for = NULL WHERE id = ?').run(id!);
      db.close();
    }
    expect((await svc.processSendQueue()).sent).toBe(1);
    expect(readRow(id!).status).toBe('sent');
  });

  it('provider throttling waits out a delay without consuming an attempt', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const throttle = new Error('Rate exceeded');
    throttle.name = 'ThrottlingException';
    const before = new Date().toISOString();
    stub.failNext(throttle);
    const res = await svc.processSendQueue();
    expect(res.failed).toBe(1);
    const row = readRow(id!);
    expect(row.status).toBe('pending');
    // The attempt budget is untouched: throttling is provider pressure, not
    // a verdict on this email, so a quota burst cannot dead-letter it.
    expect(row.retry_count).toBe(0);
    expect(String(row.scheduled_for) > before).toBe(true);
  });

  it('a daily-quota failure is treated as throttling, not a definitive failure', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    stub.failNext(new Error('Daily message quota exceeded'));
    await svc.processSendQueue();
    const row = readRow(id!);
    expect(row.status).toBe('pending');
    expect(row.retry_count).toBe(0);
  });

  it('an ambiguous outcome (timeout mid-call) parks for manual review instead of retrying', async () => {
    expectLoggedError('outbox ambiguous send outcome');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    const timeout = new Error('socket hang up') as Error & { code: string };
    timeout.code = 'ECONNRESET';
    stub.failNext(timeout);
    const res = await svc.processSendQueue();
    expect(res.manualReview).toBe(1);
    const row = readRow(id!);
    expect(row.status).toBe('manual_review');
    // No automatic path resumes a manual_review row: the provider send has
    // no idempotency token, so only an admin decision may re-send it.
    const again = await svc.processSendQueue();
    expect(again.claimed).toBe(0);
    expect(readRow(id!).status).toBe('manual_review');
  });

  it('respects admin pause (email_outbox_paused=1)', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    // Insert a later-effective system_config row setting paused=1.
    const db = new BetterSqlite3(dbPath);
    insertSystemConfig(db, {
      config_key: 'email_outbox_paused',
      value_json: '1',
      created_at: '2026-04-17T00:00:00.000Z',
      reason_text: 'Test pause',
    });
    db.close();
    const res = await svc.processSendQueue();
    expect(res.paused).toBe(true);
    expect(res.sent).toBe(0);
    const row = readRow(id);
    expect(row.status).toBe('pending');
    // Undo pause so other tests are unaffected.
    const db2 = new BetterSqlite3(dbPath);
    insertSystemConfig(db2, {
      config_key: 'email_outbox_paused',
      value_json: '0',
      created_at: '2026-04-17T00:00:01.000Z',
      reason_text: 'Test unpause',
    });
    db2.close();
  });

  it('does not reap stranded sending rows while paused; parks them on unpause', async () => {
    expectLoggedError('outbox stale sending rows parked for manual review');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: 'paused@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
    });
    // Strand the row in 'sending' with a reap-eligible (stale) attempt time,
    // then pause the queue with a config row effective after any prior one.
    let db = new BetterSqlite3(dbPath);
    db.prepare(`
      UPDATE outbox_emails SET status = 'sending', last_attempt_at = '2020-01-01T00:00:00.000Z' WHERE id = ?
    `).run(id!);
    insertSystemConfig(db, {
      config_key: 'email_outbox_paused',
      value_json: '1',
      created_at: '2026-04-17T00:00:10.000Z',
      reason_text: 'pause',
    });
    db.close();

    const paused = await svc.processSendQueue();
    expect(paused.paused).toBe(true);
    // The pause check returns before the stale-sending reap, so the stranded
    // row keeps its (now invisible) 'sending' state instead of being lost.
    expect(readRow(id!).status).toBe('sending');

    // Unpause: the next drain parks the stranded row for manual review (its
    // outcome is unknowable, so it is never silently re-sent).
    db = new BetterSqlite3(dbPath);
    insertSystemConfig(db, {
      config_key: 'email_outbox_paused',
      value_json: '0',
      created_at: '2026-04-17T00:00:11.000Z',
      reason_text: 'unpause',
    });
    db.close();

    const drained = await svc.processSendQueue();
    expect(drained.manualReview).toBe(1);
    expect(readRow(id!).status).toBe('manual_review');
  });

  it('respects scheduled_for (future rows not claimed)', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const { id } = callOne(svc, {
      recipientEmail: 'a@example.com', recipientMemberId: RECIPIENT_ID, subject: 'Hi', bodyText: 'b',
      scheduledFor: future,
    });
    const res = await svc.processSendQueue();
    expect(res.claimed).toBe(0);
    const row = readRow(id);
    expect(row.status).toBe('pending');
  });
});

describe('enqueue: mailing-list fan-out', () => {
  /** Insert a test member + an admin-alerts subscription with the given status. */
  function seedSubscriber(opts: {
    memberId: string;
    emailVerifiedAt?: string | null;
    subStatus: 'subscribed' | 'unsubscribed' | 'bounced' | 'complained' | 'suppressed';
    deletedAt?: string | null;
  }): void {
    const db = new BetterSqlite3(dbPath);
    const memberOverrides: Parameters<typeof insertMember>[1] = {
      id:          opts.memberId,
      slug:        `slug_${opts.memberId}`,
      login_email: `${opts.memberId}@example.com`,
      deleted_at:  opts.deletedAt ?? null,
    };
    if (opts.emailVerifiedAt !== undefined) {
      memberOverrides.email_verified_at = opts.emailVerifiedAt;
    }
    insertMember(db, memberOverrides);
    insertMailingListSubscription(db, {
      id: `mls-${opts.memberId}`,
      list_slug: 'admin-alerts',
      member_id: opts.memberId,
      status: opts.subStatus,
    });
    db.close();
  }

  /** Clean test members + subscriptions inside this describe so the outer
   * beforeEach (which clears outbox_emails) plus this one give per-test isolation. */
  beforeEach(() => {
    const db = new BetterSqlite3(dbPath);
    db.prepare('DELETE FROM mailing_list_subscriptions').run();
    // The member factory seeds onboarding-task rows (a factory member is a
    // full member), so the FK child rows go before the member rows.
    db.prepare("DELETE FROM member_onboarding_tasks WHERE member_id LIKE 'mlmem-%'").run();
    db.prepare("DELETE FROM members WHERE id LIKE 'mlmem-%'").run();
    db.close();
  });

  it('enqueues one outbox row per active subscriber', () => {
    seedSubscriber({ memberId: 'mlmem-a', subStatus: 'subscribed' });
    seedSubscriber({ memberId: 'mlmem-b', subStatus: 'subscribed' });
    seedSubscriber({ memberId: 'mlmem-c', subStatus: 'subscribed' });
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const result = callList(svc, {
      mailingListSlug:      'admin-alerts',
      subject:              'New admin queue item: test_task',
      bodyText:             'Task type: test_task\nEntity ID: entity-1',
      idempotencyKeyPrefix: 'admin-alerts:test_task:entity-1',
    });
    expect(result).toEqual({ enqueued: 3, duplicates: 0 });

    const db = new BetterSqlite3(dbPath, { readonly: true });
    const rows = db.prepare(`
      SELECT recipient_email, recipient_member_id, mailing_list_id, subject
      FROM outbox_emails
      WHERE mailing_list_id = 'admin-alerts'
      ORDER BY recipient_member_id
    `).all() as Array<Record<string, unknown>>;
    db.close();
    expect(rows.length).toBe(3);
    expect(rows.map((r) => r.recipient_member_id)).toEqual(['mlmem-a', 'mlmem-b', 'mlmem-c']);
    expect(rows.every((r) => r.mailing_list_id === 'admin-alerts')).toBe(true);
    expect(rows[0].subject).toBe('New admin queue item: test_task');
  });

  it('filters bounced, complained, suppressed, and unsubscribed subscribers', () => {
    seedSubscriber({ memberId: 'mlmem-ok',         subStatus: 'subscribed' });
    seedSubscriber({ memberId: 'mlmem-bounced',    subStatus: 'bounced' });
    seedSubscriber({ memberId: 'mlmem-complained', subStatus: 'complained' });
    seedSubscriber({ memberId: 'mlmem-suppressed', subStatus: 'suppressed' });
    seedSubscriber({ memberId: 'mlmem-unsubbed',   subStatus: 'unsubscribed' });
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const result = callList(svc, {
      mailingListSlug:      'admin-alerts',
      subject:              'T',
      bodyText:             'B',
      idempotencyKeyPrefix: 'admin-alerts:filter-test:1',
    });
    expect(result).toEqual({ enqueued: 1, duplicates: 0 });
  });

  it('filters subscribed members whose address SES marked undeliverable (email_status != ok)', () => {
    seedSubscriber({ memberId: 'mlmem-deliverable',  subStatus: 'subscribed' });
    seedSubscriber({ memberId: 'mlmem-ses-bounced',  subStatus: 'subscribed' });
    seedSubscriber({ memberId: 'mlmem-ses-complain', subStatus: 'subscribed' });
    const db = new BetterSqlite3(dbPath);
    db.prepare(`UPDATE members SET email_status = 'bounced' WHERE id = 'mlmem-ses-bounced'`).run();
    db.prepare(`UPDATE members SET email_status = 'complained' WHERE id = 'mlmem-ses-complain'`).run();
    db.close();
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const result = callList(svc, {
      mailingListSlug:      'admin-alerts',
      subject:              'T',
      bodyText:             'B',
      idempotencyKeyPrefix: 'admin-alerts:email-status-test:1',
    });
    expect(result).toEqual({ enqueued: 1, duplicates: 0 });
  });

  it('filters members with email_verified_at IS NULL', () => {
    seedSubscriber({ memberId: 'mlmem-verified',   subStatus: 'subscribed' });
    seedSubscriber({
      memberId: 'mlmem-unverified', subStatus: 'subscribed', emailVerifiedAt: null,
    });
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const result = callList(svc, {
      mailingListSlug:      'admin-alerts',
      subject:              'T',
      bodyText:             'B',
      idempotencyKeyPrefix: 'admin-alerts:verify-test:1',
    });
    expect(result).toEqual({ enqueued: 1, duplicates: 0 });
  });

  it('filters soft-deleted members (members_active view)', () => {
    seedSubscriber({ memberId: 'mlmem-active',  subStatus: 'subscribed' });
    seedSubscriber({
      memberId: 'mlmem-deleted', subStatus: 'subscribed',
      deletedAt: '2025-06-01T00:00:00.000Z',
    });
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const result = callList(svc, {
      mailingListSlug:      'admin-alerts',
      subject:              'T',
      bodyText:             'B',
      idempotencyKeyPrefix: 'admin-alerts:soft-delete:1',
    });
    expect(result).toEqual({ enqueued: 1, duplicates: 0 });
  });

  it('returns { 0, 0 } when no subscribers match (no outbox rows written)', () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const result = callList(svc, {
      mailingListSlug:      'admin-alerts',
      subject:              'T',
      bodyText:             'B',
      idempotencyKeyPrefix: 'admin-alerts:empty:1',
    });
    expect(result).toEqual({ enqueued: 0, duplicates: 0 });
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const count = db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number };
    db.close();
    expect(count.n).toBe(0);
  });

  it('reports duplicates when re-run with the same idempotency prefix', () => {
    seedSubscriber({ memberId: 'mlmem-x', subStatus: 'subscribed' });
    seedSubscriber({ memberId: 'mlmem-y', subStatus: 'subscribed' });
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const first = callList(svc, {
      mailingListSlug: 'admin-alerts', subject: 'T', bodyText: 'B',
      idempotencyKeyPrefix: 'admin-alerts:dupe:1',
    });
    const second = callList(svc, {
      mailingListSlug: 'admin-alerts', subject: 'T', bodyText: 'B',
      idempotencyKeyPrefix: 'admin-alerts:dupe:1',
    });
    expect(first).toEqual({ enqueued: 2, duplicates: 0 });
    expect(second).toEqual({ enqueued: 0, duplicates: 2 });
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const count = db.prepare(`
      SELECT COUNT(*) AS n FROM outbox_emails WHERE mailing_list_id = 'admin-alerts'
    `).get() as { n: number };
    db.close();
    expect(count.n).toBe(2);
  });

  it('rejects empty input fields with a ValidationError', async () => {
    const { ValidationError } = await import('../../src/services/serviceErrors');
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    expect(() => callList(svc, {
      mailingListSlug: 'no-such-list', subject: 'A', bodyText: 'B', idempotencyKeyPrefix: 'x',
    })).toThrow(ValidationError);
    expect(() => callList(svc, {
      mailingListSlug: 'admin-alerts', subject: '', bodyText: 'B', idempotencyKeyPrefix: 'x',
    })).toThrow(ValidationError);
    expect(() => callList(svc, {
      mailingListSlug: 'admin-alerts', subject: 'A', bodyText: '', idempotencyKeyPrefix: 'x',
    })).toThrow(ValidationError);
  });
});

describe('the suppression gate at send', () => {
  /**
   * The gate runs at both ends, and the second run is what closes the window
   * between a message being written and being sent. A bounce arriving inside
   * that window is the ordinary case, not an exotic one: a queue held through a
   * pause or a dark production keeps rows for as long as the hold lasts.
   */
  // The member seeded for this file; its own mailbox is what the gate reads.
  const MAILBOX = 'comms-recipient@example.com';

  function bounceMailbox(email: string): void {
    const db = new BetterSqlite3(dbPath);
    try {
      db.prepare(
        `UPDATE members SET email_status = 'bounced' WHERE login_email_normalized = ?`,
      ).run(email.toLowerCase());
    } finally {
      db.close();
    }
  }

  function restoreMailbox(email: string): void {
    const db = new BetterSqlite3(dbPath);
    try {
      db.prepare(
        `UPDATE members SET email_status = 'ok' WHERE login_email_normalized = ?`,
      ).run(email.toLowerCase());
    } finally {
      db.close();
    }
  }

  it('withholds a routine message whose mailbox bounced after it was queued', async () => {
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    const { id } = callOne(svc, {
      recipientEmail: MAILBOX,
      recipientMemberId: RECIPIENT_ID,
      subject: 'Newsletter',
      bodyText: 'routine',
    });

    bounceMailbox(MAILBOX);
    try {
      const res = await svc.processSendQueue();
      expect(res.suppressed).toBe(1);
      expect(res.sent).toBe(0);
      // Nothing reached the sender: the address is dead, and sending to it is
      // what damages the platform's standing with the provider.
      expect(stub.sentMessages).toHaveLength(0);
      const row = readRow(id);
      expect(row.status).toBe('dead_letter');
      expect(row.last_error).toContain('bounced');
    } finally {
      restoreMailbox(MAILBOX);
    }
  });

  it('still sends a strict security message to a bounced mailbox', async () => {
    // A password reset must go out even to an address that has bounced:
    // refusing it either strands the member or lets an anti-enumeration surface
    // answer differently for a bounced address. The enqueue-time bypass has to
    // survive onto the row, or the second gate undoes the first one's decision.
    const stub = createStubSesAdapter();
    const svc = createCommunicationService(stub);
    callOne(svc, {
      recipientEmail: MAILBOX,
      recipientMemberId: RECIPIENT_ID,
      subject: 'Reset your password',
      bodyText: 'the link',
      idempotencyKey: 'strict-to-bounced-mailbox',
    }, true);

    bounceMailbox(MAILBOX);
    try {
      const res = await svc.processSendQueue();
      expect(res.suppressed).toBe(0);
      expect(res.sent).toBe(1);
      expect(stub.sentMessages).toHaveLength(1);
    } finally {
      restoreMailbox(MAILBOX);
    }
  });
});
