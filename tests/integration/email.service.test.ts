/**
 * Email service render contract over email_templates rows.
 *
 * The service renders every outbound message from the variant key's
 * email_templates row: token substitution from the shaper's merge map; a
 * disabled row suppresses the send (nothing enqueued); a missing row for a
 * registered key throws the seed invariant error; an unresolved token is left
 * literal rather than failing the send; and an admin-edited row's wording is
 * used by the very next send with no restart or reseed.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import {
  insertEmailTemplate, insertMailingList, insertMailingListSubscription, insertMember,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3187');

// Every send names a recipient member: that column is erasure's only route to
// an outbox row, so the service requires it. These tests are about rendering,
// not addressing, so they all name the same member.
const RECIPIENT_ID = 'email-render-recipient';

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let email: typeof import('../../src/services/emailService');

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: RECIPIENT_ID, login_email: 'render-recipient@example.com' });
  db.close();
  email = await import('../../src/services/emailService');
});

afterAll(() => cleanupTestDb(dbPath));

function outboxRows(): Array<{ subject: string; body_text: string | null; template_key: string | null }> {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db.prepare(
    'SELECT subject, body_text, template_key FROM outbox_emails ORDER BY created_at',
  ).all() as Array<{ subject: string; body_text: string | null; template_key: string | null }>;
  db.close();
  return rows;
}

describe('what a skipped or incomplete email leaves in the log', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // Defect caught: an operator is warned of a fault each time the platform
  // rightly sends a deceased member nothing, so the warning about a member who
  // cannot be reached is lost among them.
  it.each(['sendToMember', 'sendActNotice'] as const)('%s warns for a member with no address and not for a deceased one', async (via) => {
    const { logger } = await import('../../src/config/logger');
    const { transaction } = await import('../../src/db/db');
    const deceased = `log-deceased-${via}`;
    const db = new BetterSqlite3(dbPath);
    insertMember(db, { id: deceased, login_email: `${deceased}@example.com`, is_deceased: 1 });
    db.close();
    const gone = `log-no-such-member-${via}`;
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');
    const template = 'vouch_confirmation' as const;
    const params = { voucherName: 'V', expiryDate: '2030-01-01' };
    for (const memberId of [deceased, gone]) {
      if (via === 'sendToMember') {
        email.emailService.sendToMember({ template, params, memberId, idempotencyKey: `log-${memberId}` });
      } else {
        expect(transaction(() => email.emailService.sendActNotice({ template, params, memberId, actId: 'log-act' }))).toBe(false);
      }
    }
    const about = (calls: unknown[][]) =>
      calls.map((c) => (c[1] as { memberId?: string } | undefined)?.memberId).filter(Boolean);
    expect(about(warn.mock.calls)).toEqual([gone]);
    expect(about(info.mock.calls)).toEqual([deceased]);
  });

  // Defect caught: a message went out with a raw {placeholder} in it and the
  // log does not say which member received it, so nobody can put it right.
  it('says whose message went out with a placeholder unfilled', async () => {
    const { logger } = await import('../../src/config/logger');
    const db = new BetterSqlite3(dbPath);
    insertEmailTemplate(db, {
      template_key: 'admin_loss_recruitment', subject_template: 'Alert', body_template: '{itemUrl} {notARealField}',
    });
    db.close();
    const warn = vi.spyOn(logger, 'warn');
    email.emailService.send({
      template: 'admin_loss_recruitment', params: { itemUrl: 'https://x/item' },
      recipientEmail: 'render-recipient@example.com', recipientMemberId: RECIPIENT_ID,
      idempotencyKey: 'log-placeholder',
    });
    const fields = warn.mock.calls.map((c) => c[1] as Record<string, unknown>).filter((f) => f?.token === 'notARealField');
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ variant: 'admin_loss_recruitment', memberId: RECIPIENT_ID });
  });
});

describe('emailService render-from-DB contract', () => {
  it('renders subject and body from the variant row with merge tokens substituted, stamping the variant key', () => {
    const db = new BetterSqlite3(dbPath);
    insertEmailTemplate(db, {
      template_key: 'vouch_confirmation',
      subject_template: 'Vouched by {voucherName}',
      body_template: 'From {voucherName}, until {expiryDate}.',
      pii_classification: 'confidential',
    });
    db.close();

    const result = email.emailService.send({
      template: 'vouch_confirmation',
      params: { voucherName: 'Jane V', expiryDate: '2030-01-01' },
      recipientEmail: 'render-target@example.com',
      recipientMemberId: RECIPIENT_ID,
    });
    expect(result.status).toBe('enqueued');

    const row = outboxRows().find((r) => r.template_key === 'vouch_confirmation');
    expect(row).toBeDefined();
    expect(row!.subject).toBe('Vouched by Jane V');
    expect(row!.body_text).toBe('From Jane V, until 2030-01-01.');
  });

  it('an edited row is used by the very next send', () => {
    const db = new BetterSqlite3(dbPath);
    insertEmailTemplate(db, {
      template_key: 'admin_loss_recruitment',
      subject_template: 'EDITED alert: {itemUrl}',
      body_template: 'Edited body. Item {itemUrl}.',
    });
    db.close();

    email.emailService.send({
      template: 'admin_loss_recruitment',
      params: { itemUrl: 'https://x/admin/work-queue/wq_ee' },
      recipientEmail: 'edited-target@example.com',
      recipientMemberId: RECIPIENT_ID,
    });
    const row = outboxRows().find((r) => r.subject === 'EDITED alert: https://x/admin/work-queue/wq_ee');
    expect(row).toBeDefined();
    expect(row!.body_text).toBe('Edited body. Item https://x/admin/work-queue/wq_ee.');
  });

  it('a disabled template suppresses the send and enqueues nothing', () => {
    const db = new BetterSqlite3(dbPath);
    insertEmailTemplate(db, { template_key: 'password_changed', is_enabled: 0 });
    db.close();

    const result = email.emailService.send({
      template: 'password_changed',
      params: {},
      recipientEmail: 'suppressed-target@example.com',
      recipientMemberId: RECIPIENT_ID,
    });
    expect(result).toEqual({ id: null, status: 'suppressed' });
    expect(outboxRows().some((r) => r.template_key === 'password_changed')).toBe(false);
  });

  it('a missing row for a registered key throws the seed invariant error', () => {
    const db = new BetterSqlite3(dbPath);
    db.prepare("DELETE FROM email_templates WHERE template_key = 'password_reset_confirm'").run();
    db.close();

    expect(() => email.emailService.send({
      template: 'password_reset_confirm',
      params: {},
      recipientEmail: 'missing-target@example.com',
      recipientMemberId: RECIPIENT_ID,
    })).toThrow(/email_templates row missing .* 'password_reset_confirm'/);
  });

  it('an unresolved token in an edited template is left literal and does not fail the send', () => {
    const db = new BetterSqlite3(dbPath);
    insertEmailTemplate(db, {
      template_key: 'club_volunteer_leadership',
      body_template: 'Hi {leaderName}, {joinerName} joined {clubName}. Stray: {notARealField}.',
    });
    db.close();

    const result = email.emailService.send({
      template: 'club_volunteer_leadership',
      params: { leaderName: 'L', joinerName: 'J', clubName: 'C' },
      recipientEmail: 'stray-target@example.com',
      recipientMemberId: RECIPIENT_ID,
    });
    expect(result.status).toBe('enqueued');
    const row = outboxRows().find((r) => r.template_key === 'club_volunteer_leadership');
    expect(row!.body_text).toContain('Stray: {notARealField}.');
  });

  // Defect caught: an administrator gives a list a sender or a subject prefix
  // and the platform's own mail to that list ignores it, while an ordinary
  // message picks up a list's settings or a list with none sends "[] Subject".
  it("sends a list's mail from the list's sender with its prefix, and leaves other mail alone", () => {
    const db = new BetterSqlite3(dbPath);
    insertMailingList(db, { slug: 'dressed', name: 'Dressed', from_identity: 'announce@footbag.org', subject_prefix: 'Ops' });
    insertMailingList(db, { slug: 'plain', name: 'Plain' });
    for (const slug of ['dressed', 'plain']) {
      insertMailingListSubscription(db, { member_id: RECIPIENT_ID, list_slug: slug, status: 'subscribed' });
    }
    insertEmailTemplate(db, { template_key: 'admin_loss_recruitment', subject_template: 'Alert', body_template: '{itemUrl}' });
    db.close();
    const message = { template: 'admin_loss_recruitment' as const, params: { itemUrl: 'https://x/item' } };
    const one = { ...message, recipientEmail: 'render-recipient@example.com', recipientMemberId: RECIPIENT_ID };

    for (const slug of ['dressed', 'plain']) {
      email.emailService.sendToMailingList({ ...message, mailingListSlug: slug, idempotencyKeyPrefix: `fan-${slug}` });
      email.emailService.send({ ...one, mailingListId: slug, idempotencyKey: `one-${slug}` });
    }
    email.emailService.send({ ...one, idempotencyKey: 'one-none' });

    const read = new BetterSqlite3(dbPath, { readonly: true });
    const rows = read.prepare(`
      SELECT idempotency_key AS k, subject, from_identity FROM outbox_emails
      WHERE idempotency_key LIKE 'fan-%' OR idempotency_key LIKE 'one-%'
    `).all() as Array<{ k: string; subject: string; from_identity: string | null }>;
    read.close();
    const sent = Object.fromEntries(rows.map((r) => [r.k, [r.subject, r.from_identity]]));
    const ordinary = sent['one-none']!;
    expect(ordinary[0]).toBe('Alert');
    expect(ordinary[1]).not.toBe('announce@footbag.org');
    expect(sent).toEqual({
      [`fan-dressed:${RECIPIENT_ID}`]: ['[Ops] Alert', 'announce@footbag.org'],
      'one-dressed': ['[Ops] Alert', 'announce@footbag.org'],
      [`fan-plain:${RECIPIENT_ID}`]: ordinary,
      'one-plain': ordinary,
      'one-none': ordinary,
    });
  });

  it('effective classification reads the row override, falling back to the registry default', () => {
    const db = new BetterSqlite3(dbPath);
    insertEmailTemplate(db, { template_key: 'admin_role_granted', pii_classification: 'confidential' });
    db.prepare("DELETE FROM email_templates WHERE template_key = 'admin_role_revoked'").run();
    db.close();

    expect(email.emailTemplateClassification('admin_role_granted')).toBe('confidential');
    // Row deleted: falls back to the registry default for the registered key.
    expect(email.emailTemplateClassification('admin_role_revoked')).toBe('internal');
    expect(email.emailTemplateClassification('never_registered_key')).toBeNull();
  });
});
