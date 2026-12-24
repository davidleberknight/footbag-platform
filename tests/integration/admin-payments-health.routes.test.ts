/**
 * Admin payments-health page contract: the page reports which credential the
 * running process holds beside the mode the deployment declares, whether
 * webhook deliveries are arriving and being accepted, rejected deliveries
 * counted by reason over an administrator-configurable window, settled volume
 * by category and currency, and the outstanding reconciliation count. It is
 * admin-only, read-only, and offers no control: halting payments and rotating
 * keys are System Administrator actions run by script.
 *
 * The failure counts come from a bucketed counter table rather than one row per
 * delivery, because the webhook endpoint is public and unauthenticated by
 * design; these cases pin that the counter increments in place.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { isoHoursAgo } from '../fixtures/clock';
import {
  insertMember,
  insertPayment,
  insertSystemConfig,
  insertStripeEvent,
  insertStripeWebhookFailure,
  insertAuditEntry,
  insertSystemJobRun,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4091');
process.env.PAYMENT_ADAPTER = 'stub';

const ADMIN_ID    = 'ph_admin_001';
const ADMIN_SLUG  = 'ph_admin_one';
const MEMBER_ID   = 'ph_member_001';
const MEMBER_SLUG = 'ph_member_one';


let createApp: Awaited<ReturnType<typeof importApp>>;

function adminCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;
}
function memberCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID })}`;
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function healthPage(): Promise<string> {
  const res = await request(createApp()).get('/admin/payments/health').set('Cookie', adminCookie());
  expect(res.status).toBe(200);
  return res.text;
}

/** The count cell of the rejection row for one reason. The table renders a
 *  fixed row per reason, so the assertion targets that row rather than hunting
 *  the page for a bare number that could come from anywhere. */
function rejectionCountFor(html: string, reasonLabel: string): number {
  const row = new RegExp(`<td>${reasonLabel}</td>\\s*<td>(?:<span class="badge badge-warn">)?(\\d+)`);
  const match = row.exec(html);
  expect(match, `no rejection row for reason ${reasonLabel}`).not.toBeNull();
  return Number(match![1]);
}

function recordFailure(
  reason: 'signature' | 'recoverable' | 'error',
  opts: { bucket?: string; count?: number } = {},
): void {
  const bucket = opts.bucket ?? new Date(Math.floor(Date.now() / 300000) * 300000).toISOString();
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 90 * 86400000).toISOString();
  withDb((db) => {
    for (let i = 0; i < (opts.count ?? 1); i += 1) {
      insertStripeWebhookFailure(db, {
        bucket_start: bucket,
        reason,
        first_seen_at: now,
        last_seen_at: now,
        expires_at: expires,
      });
    }
  });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID,  slug: ADMIN_SLUG,  display_name: 'PH Admin',  real_name: 'PH Admin',  login_email: 'ph-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: MEMBER_SLUG, display_name: 'PH Member', real_name: 'PH Member', login_email: 'ph-member@example.com' });
  db.exec(`DROP TRIGGER IF EXISTS trg_system_config_no_update; DROP TRIGGER IF EXISTS trg_system_config_no_delete;`);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => {
    db.prepare('DELETE FROM stripe_webhook_failures').run();
    db.prepare('DELETE FROM stripe_events').run();
    db.prepare('DELETE FROM payments').run();
    db.prepare('DELETE FROM reconciliation_issues').run();
    db.prepare('DELETE FROM system_job_runs').run();
    db.prepare(`DELETE FROM system_config WHERE config_key IN ('system_health_window_hours','payments_paused')`).run();
  });
});

describe('GET /admin/payments/health', () => {
  it('unauthenticated visitors are sent to log in', async () => {
    const res = await request(createApp()).get('/admin/payments/health');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  it('an authenticated non-admin is refused', async () => {
    const res = await request(createApp())
      .get('/admin/payments/health')
      .set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });

  it('renders for an admin with nothing recorded yet', async () => {
    const html = await healthPage();
    // Every reason renders even at zero: "none" and "not measured" must not
    // look the same to whoever is reading this during an incident.
    expect(rejectionCountFor(html, 'Signature rejected')).toBe(0);
    expect(rejectionCountFor(html, 'Processing failed, retry asked for')).toBe(0);
    expect(rejectionCountFor(html, 'Unexpected error')).toBe(0);
    expect(html).toContain('never');
  });
});

describe('webhook rejection counts', () => {
  it('counts rejections by reason inside the window', async () => {
    recordFailure('signature', { count: 3 });
    recordFailure('recoverable', { count: 1 });
    const html = await healthPage();
    expect(rejectionCountFor(html, 'Signature rejected')).toBe(3);
    expect(rejectionCountFor(html, 'Processing failed, retry asked for')).toBe(1);
    expect(rejectionCountFor(html, 'Unexpected error')).toBe(0);
  });

  it('increments one bucket in place rather than adding a row per delivery', () => {
    recordFailure('signature', { count: 5 });
    const rows = withDb((db) => db.prepare(
      "SELECT failure_count FROM stripe_webhook_failures WHERE reason = 'signature'",
    ).all() as { failure_count: number }[]);
    // One row, holding five. A row per delivery would let anything on the
    // internet inflate the database that holds the money records.
    expect(rows).toHaveLength(1);
    expect(rows[0].failure_count).toBe(5);
  });

  it('leaves rejections older than the window out of the count', async () => {
    recordFailure('signature', { bucket: isoHoursAgo(48), count: 4 });
    recordFailure('signature', { count: 1 });
    const html = await healthPage();
    expect(rejectionCountFor(html, 'Signature rejected')).toBe(1);
  });

  it('widens the window when the administrator configures a longer one', async () => {
    recordFailure('signature', { bucket: isoHoursAgo(48), count: 4 });
    withDb((db) => insertSystemConfig(db, {
      config_key: 'system_health_window_hours', value_json: '96',
    }));
    const html = await healthPage();
    expect(rejectionCountFor(html, 'Signature rejected')).toBe(4);
  });

  it('survives a nonsensical configured window rather than emptying or throwing', async () => {
    recordFailure('signature', { count: 2 });
    withDb((db) => insertSystemConfig(db, {
      config_key: 'system_health_window_hours', value_json: '-5',
    }));
    const html = await healthPage();
    expect(rejectionCountFor(html, 'Signature rejected')).toBe(2);
  });
});

describe('webhook silence', () => {
  it('warns when nothing has been processed for a long time', async () => {
    withDb((db) => insertStripeEvent(db, {
      event_id: 'evt_old',
      created_at: isoHoursAgo(200),
      event_type: 'payment_intent.succeeded',
      stripe_created: isoHoursAgo(200),
      processed_at: isoHoursAgo(200),
    }));
    const html = await healthPage();
    expect(html).toContain('Nothing has been processed for more than');
  });

  it('does not warn when a delivery landed recently', async () => {
    withDb((db) => insertStripeEvent(db, {
      event_id: 'evt_fresh',
      created_at: isoHoursAgo(1),
      event_type: 'payment_intent.succeeded',
      stripe_created: isoHoursAgo(1),
      processed_at: isoHoursAgo(1),
    }));
    const html = await healthPage();
    expect(html).not.toContain('Nothing has been processed for more than');
  });
});

describe('settled volume', () => {
  it('groups by category and never sums two currencies into one figure', async () => {
    withDb((db) => {
      insertPayment(db, {
        id: 'ph-pay-usd', member_id: MEMBER_ID, created_at: isoHoursAgo(2),
        status: 'succeeded', amount_cents: 2500, currency: 'USD', payment_type: 'donation',
      });
      insertPayment(db, {
        id: 'ph-pay-eur', member_id: MEMBER_ID, created_at: isoHoursAgo(2),
        status: 'succeeded', amount_cents: 2500, currency: 'EUR', payment_type: 'donation',
      });
    });
    const html = await healthPage();
    // Two rows, each carrying its own currency code, and no invented symbol in
    // front of either: a dollar sign before a euro total is a false statement.
    expect(html).toContain('25.00 USD');
    expect(html).toContain('25.00 EUR');
    expect(html).not.toContain('$25.00');
  });

  it('leaves unsettled payments out of the volume', async () => {
    withDb((db) => insertPayment(db, {
      id: 'ph-pay-pending', member_id: MEMBER_ID, created_at: isoHoursAgo(2),
      status: 'pending', amount_cents: 9900, currency: 'USD', payment_type: 'membership',
    }));
    const html = await healthPage();
    expect(html).toContain('Nothing settled in this window.');
  });
});

describe('the read-only contract', () => {
  it('offers no control that acts on payments', async () => {
    // The site chrome carries its own forms (log out, search), so the assertion
    // is about this page's own content: nothing here posts anywhere, and in
    // particular nothing offers to pause payments or touch a key.
    const html = await healthPage();
    expect(html).not.toMatch(/<form[^>]*action="\/admin\/payments/);
    expect(html).not.toMatch(/method="post"[^>]*action="\/admin\/payments/i);
    expect(html).not.toContain('Pause payments');
    expect(html).not.toContain('Rotate');
  });

  it('shows no key identifier, key fragment or key age', async () => {
    const html = await healthPage();
    expect(html).not.toMatch(/sk_(live|test)_/);
  });

  it('raises no half-applied-arming warning outside production, where the two figures are not comparable', async () => {
    // The arming switch has no meaning outside production and defaults to
    // armed, while the adapter is always the stub and always reports test. The
    // comparison there is a default against a constant, so warning on it would
    // put a permanent banner on every development and staging environment, and
    // a banner that is always on is one nobody reads. This is the single signal
    // that a live-money change half-applied, so it is the last one that can
    // afford to become noise.
    const html = await healthPage();
    expect(html).not.toContain('does not match the declared');
  });

  it('names the pause state and the operator procedure that clears it', async () => {
    withDb((db) => insertSystemConfig(db, {
      config_key: 'payments_paused', value_json: '1',
    }));
    const html = await healthPage();
    expect(html).toContain('New membership purchases, donations and paid event registrations are refused.');
    expect(html).toContain('payments-pause script');
  });

  it('says when the declared mode last changed once a boot has recorded it, and not before', async () => {
    const before = await healthPage();
    expect(before).toContain('not yet recorded');

    const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
    const first = operationsPlatformService.recordDeclaredPaymentMode(new Date('2026-07-01T10:00:00.000Z'));
    expect(first.changed).toBe(true);
    // A restart on the same declared mode appends nothing: the table records
    // changes, not boots.
    const again = operationsPlatformService.recordDeclaredPaymentMode(new Date('2026-07-02T10:00:00.000Z'));
    expect(again.changed).toBe(false);
    const rows = withDb((db) => (db.prepare(
      "SELECT COUNT(*) AS c FROM system_config WHERE config_key = 'payments_declared_mode'",
    ).get() as { c: number }).c);
    expect(rows).toBe(1);

    const after = await healthPage();
    expect(after).not.toContain('not yet recorded');
    expect(after).toContain('2026-07-01');
  });
});

describe('the declared mode below production', () => {
  // Below production the arming switch means nothing and defaults to armed,
  // so reading it back as "Armed (live money)" tells an administrator on a
  // development or staging stack that real money moves there when none can.
  it('says the declaration does not apply instead of claiming live money', async () => {
    const html = await healthPage();
    expect(html).not.toContain('Armed (live money)');
    expect(html).toMatch(
      /<td>Mode this deployment declares<\/td>\s*<td><span class="fw-600">Does not apply outside production<\/span><\/td>/,
    );
  });
});

describe('the credential mode of a process that has not used its key', () => {
  afterEach(async () => {
    (await import('../../src/adapters/paymentAdapter')).resetPaymentAdapterForTests();
  });

  // An adapter as a restarted process holds it: the mode is unknown until
  // something loads the key.
  async function installUnloadedAdapter(load: () => 'live' | 'test'): Promise<void> {
    const mod = await import('../../src/adapters/paymentAdapter');
    let mode: 'live' | 'test' | 'unknown' = 'unknown';
    mod.setPaymentAdapterForTests({
      ...mod.createStubPaymentAdapter(),
      loadedCredentialMode: () => mode,
      resolveCredentialMode: async () => (mode = load()),
    });
  }

  const RUNNING_MODE = /<td>Credential this process is running with<\/td>\s*<td>\s*<span class="fw-600">([^<]*)<\/span>/;

  // Defect caught: just after an arming change restarts the site, the page
  // cannot say which key it holds, so a half-applied change goes unseen.
  it('loads the key to name its mode', async () => {
    await installUnloadedAdapter(() => 'live');
    expect(RUNNING_MODE.exec(await healthPage())?.[1]).toBe('Live');
  });

  // Defect caught: an unreadable key takes down the page an administrator
  // opens to find out what is wrong, or the failure leaves no trace.
  it('still renders, and logs the failure, when the key cannot be loaded', async () => {
    await installUnloadedAdapter(() => { throw new Error('parameter store unavailable'); });
    const { logger } = await import('../../src/config/logger');
    const warn = vi.spyOn(logger, 'warn');
    try {
      expect(RUNNING_MODE.exec(await healthPage())?.[1]).toBe('Not yet loaded');
      expect(warn).toHaveBeenCalledWith(
        'payments_health.credential_mode_unresolved',
        expect.objectContaining({ error: 'parameter store unavailable' }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('what the page says about the nightly comparison', () => {
  const ALL_CLEAR = 'found nothing outstanding';
  const recordRun = (at: string, status: 'succeeded' | 'failed' = 'succeeded') => withDb((db) => insertSystemJobRun(db, {
    job_name: 'SYS_Reconcile_Payments_Nightly', started_at: at, finished_at: at, status,
  }));

  // Defect caught: the page gives the all-clear on payments nobody has checked.
  it('gives no all-clear before a run has completed, a failed run included', async () => {
    recordRun(isoHoursAgo(1), 'failed');
    const html = await healthPage();
    expect(html).not.toContain(ALL_CLEAR);
    expect(html).toContain('has not completed yet');
  });

  it('gives the all-clear and dates it when the last run is current', async () => {
    const at = isoHoursAgo(20);
    recordRun(at);
    const html = await healthPage();
    expect(html).toContain(ALL_CLEAR);
    expect(html).toContain(`It last completed on ${at.slice(0, 10)}.`);
  });

  // Defect caught: a comparison that has failed for days still reads as an
  // all-clear. The nightly job is overdue past its day plus two hours.
  it('withholds the all-clear and dates the last run when it is overdue', async () => {
    const at = isoHoursAgo(27);
    recordRun(at);
    recordRun(isoHoursAgo(1), 'failed');
    const html = await healthPage();
    expect(html).not.toContain(ALL_CLEAR);
    expect(html).toContain(`last completed on ${at.slice(0, 10)}, so`);
  });
});

describe('settled volume counts as the period totals do', () => {
  // Defect caught: the health page counts only succeeded rows and nets no
  // refund, so a refunded payment vanishes from it while the All Payments
  // totals and the nightly reports count it received and returned, and the two
  // money figures an administrator compares disagree for the same window.
  it('counts a refunded payment as received and returned, netting the refund', async () => {
    withDb((db) => {
      insertPayment(db, {
        id: 'ph-vol-refunded', member_id: MEMBER_ID, payment_type: 'donation', status: 'refunded',
        amount_cents: 4000, created_at: isoHoursAgo(1), provider_livemode: 1,
      });
      insertPayment(db, {
        id: 'ph-vol-kept', member_id: MEMBER_ID, payment_type: 'donation', status: 'succeeded',
        amount_cents: 1000, created_at: isoHoursAgo(1), provider_livemode: 1,
      });
      insertAuditEntry(db, {
        action_type: 'payment.refunded',
        actor_type: 'system',
        entity_type: 'payment', entity_id: 'ph-vol-refunded',
        metadata: { refunded_amount_cents: 4000, currency: 'USD' },
      });
    });
    const html = await healthPage();
    // Received 50.00, returned 40.00, net 10.00, on the one donation row.
    expect(html).toMatch(/50\.00 USD[\s\S]*?40\.00 USD[\s\S]*?10\.00 USD/);
  });
});

describe('what the settled volume counts', () => {
  it('counts real money only, says what it set aside, and names where fees and payouts live', async () => {
    withDb((db) => {
      insertPayment(db, {
        id: 'ph-vol-live', member_id: MEMBER_ID, payment_type: 'donation', status: 'succeeded',
        amount_cents: 5000, created_at: isoHoursAgo(1), provider_livemode: 1,
      });
      insertPayment(db, {
        id: 'ph-vol-test', member_id: MEMBER_ID, payment_type: 'donation', status: 'succeeded',
        amount_cents: 7000, created_at: isoHoursAgo(1), provider_livemode: 0,
      });
    });
    const html = await healthPage();
    expect(html).toContain('50.00 USD');
    expect(html).not.toContain('120.00 USD');
    expect(html).toContain('Set aside: 1 test-mode payment.');
    expect(html).toContain('book of record for money movement');
  });
});
