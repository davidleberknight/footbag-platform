/**
 * Wiring test for the outbox send-path smoke entry point (gate G10): the
 * runner enqueues through the communication service, reports PASS only after
 * the worker drains the row, and reports the stuck status when nothing
 * drains. The drain logic itself is covered by the email-worker suite; this
 * asserts the entry point drives and observes it correctly.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('4145');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let runner: typeof import('../../src/runOutboxSmoke');
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ops: typeof import('../../src/services/operationsPlatformService');

beforeAll(async () => {
  const db = createTestDb(dbPath);
  db.close();
  runner = await import('../../src/runOutboxSmoke');
  ops = await import('../../src/services/operationsPlatformService');
});

afterAll(() => cleanupTestDb(dbPath));

function rowFor(recipient: string): { status: string; provider_message_id: string | null } | undefined {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try {
    // Each case uses its own recipient address, so the address identifies the
    // row and no ordering is needed to say which one is meant.
    return theOnlyRow<{ status: string; provider_message_id: string | null }>(
      db,
      rowPin('outbox_emails', 'recipient_email = ?', [recipient]),
    );
  } finally {
    db.close();
  }
}

describe('runOutboxSmoke (send-path smoke entry point)', () => {
  it('returns 0 once the worker drains the enqueued row to sent', async () => {
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    const pending = runner.runOutboxSmoke({
      to: 'outbox-smoke-pass@example.com',
      timeoutSeconds: 600,
      pollMs: 25,
    });
    // Drain only once the smoke has enqueued its row; a fixed pause could
    // drain before the enqueue under load and leave nothing to send. rowFor
    // throws until exactly one row exists, which is what waitFor retries on.
    await vi.waitFor(() => rowFor('outbox-smoke-pass@example.com'), { timeout: 300_000, interval: 10 });
    const drained = await ops.operationsPlatformService.runEmailWorker();
    expect(drained.sent).toBeGreaterThanOrEqual(1);

    const code = await pending;
    write.mockRestore();
    expect(code).toBe(0);
    const row = rowFor('outbox-smoke-pass@example.com');
    expect(row?.status).toBe('sent');
    // Defect caught: the pass line asking an operator to find the message in
    // a mailbox instead of naming the provider's id for it, which is the proof
    // the send was accepted and the key to the provider's own records.
    expect(row?.provider_message_id).toBeTruthy();
    const pass = lines.filter((l) => l.startsWith('GATE: G10-OUTBOX PASS:'));
    expect(pass).toHaveLength(1);
    expect(pass[0]).toContain(`(MessageId ${row?.provider_message_id})`);
    expect(pass[0]).not.toMatch(/arriv|inbox/);
  });

  // Defect caught: a row marked sent with no provider id passing, when the
  // id is the only proof the provider accepted the message.
  it('returns 1 for a row marked sent with no MessageId recorded', async () => {
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    const to = 'outbox-smoke-noid@example.com';
    const pending = runner.runOutboxSmoke({ to, timeoutSeconds: 600, pollMs: 25 });
    await vi.waitFor(() => rowFor(to), { timeout: 300_000, interval: 10 });
    const { outbox } = await import('../../src/db/db');
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const { id } = theOnlyRow<{ id: string }>(db, rowPin('outbox_emails', 'recipient_email = ?', [to]));
    db.close();
    // The real statement the worker uses, given no provider id.
    const now = new Date().toISOString();
    outbox.markSent.run(now, now, null, id);
    const code = await pending;
    write.mockRestore();
    expect(code).toBe(1);
    expect(lines.filter((l) => l.startsWith('GATE: G10-OUTBOX FAIL:'))).toHaveLength(1);
    expect(lines.some((l) => l.startsWith('GATE: G10-OUTBOX PASS:'))).toBe(false);
  });

  it('returns 1 with the row still pending when nothing drains it', async () => {
    const code = await runner.runOutboxSmoke({
      to: 'outbox-smoke-stuck@example.com',
      timeoutSeconds: 0.2,
      pollMs: 25,
    });
    expect(code).toBe(1);
    expect(rowFor('outbox-smoke-stuck@example.com')?.status).toBe('pending');
  });
});
