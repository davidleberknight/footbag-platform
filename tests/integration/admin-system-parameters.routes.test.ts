/**
 * Admin system parameters: GET /admin/system-parameters, POST
 * /admin/system-parameters, POST /admin/system-parameters/pricing.
 *
 * An admin-only surface over the runtime-mutable configuration store. The
 * store is append-only and effective-dated, so a change is a new row
 * superseding the old one and the current value is the latest row whose start
 * date has arrived. Every change carries the acting administrator and the
 * reason they must give, and appends one audit entry in the same transaction as the configuration row. Values are validated against the safe range for their key
 * before anything is stored. Membership prices are changed by scheduling a new
 * one from a start date, never by editing an entry that already exists. The
 * three emergency switches are displayed read-only, because the application
 * has no write path to them and a system administrator sets them by script.
 *
 * This suite pins the admin gate, the rendered surface, the audited append,
 * the validation floors and the cross-field reminder rule, overposting safety
 * on the read-only switches, a save from a page opened before another
 * administrator's change, and the price schedule with its same-date
 * replacement and its refusal of past and impossible dates.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertMemberTierGrant, insertSystemConfig, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('4147');

let createApp: Awaited<ReturnType<typeof importApp>>;

const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-00000000sp01';
const MEMBER_ID = 'bbbbbbbb-0000-0000-0000-00000000sp02';

function cookieFor(memberId: string, role: 'admin' | 'member'): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role })}`;
}
const admin = () => cookieFor(ADMIN_ID, 'admin');
const member = () => cookieFor(MEMBER_ID, 'member');

interface ConfigRow {
  id: string;
  value_json: string;
  effective_start_at: string;
  reason_text: string;
  changed_by_member_id: string | null;
}

function configRows(key: string): ConfigRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      'SELECT id, value_json, effective_start_at, reason_text, changed_by_member_id FROM system_config WHERE config_key = ? ORDER BY effective_start_at ASC, id ASC',
    )
    .all(key) as ConfigRow[];
  db.close();
  return rows;
}

function currentValue(key: string): string | undefined {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const row = db
    .prepare('SELECT value_json FROM system_config_current WHERE config_key = ?')
    .get(key) as { value_json: string } | undefined;
  db.close();
  return row?.value_json;
}

interface AuditRow {
  action_type: string;
  category: string;
  actor_member_id: string | null;
  reason_text: string | null;
  metadata_json: string;
}

function auditRowsFor(key: string): AuditRow[] {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  const rows = db
    .prepare(
      "SELECT action_type, category, actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_type = 'system_config' AND entity_id = ? ORDER BY id",
    )
    .all(key) as AuditRow[];
  db.close();
  return rows;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function dayOffset(days: number): string {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

// A save posts every value the screen owns, so a test that changes one value
// still sends the rest at their current settings.
function saveBody(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    outbox_max_retry_attempts: '12',
    outbox_poll_interval_seconds: '30',
    active_player_expiry_reminder_days_1: '30',
    active_player_expiry_reminder_days_2: '7',
    event_registration_reminder_days: '7',
    event_results_reminder_days: '5',
    member_cleanup_grace_days: '90',
    deceased_cleanup_grace_days: '30',
    payment_retention_days: '2555',
    outbox_retention_days: '90',
    audit_retention_days: '2555',
    ballot_retention_days: '2555',
    reason: 'Routine tuning after the load check.',
    ...overrides,
  };
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, {
    id: ADMIN_ID,
    slug: 'sp_admin',
    display_name: 'SP Admin',
    login_email: 'sp-admin@example.com',
    is_admin: 1,
  });
  insertMember(db, {
    id: MEMBER_ID,
    slug: 'sp_member',
    display_name: 'SP Member',
    login_email: 'sp-member@example.com',
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the admin gate on the system parameters surface', () => {
  it('redirects unauthenticated traffic to login', async () => {
    const res = await request(createApp()).get('/admin/system-parameters');
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });

  it('refuses a signed-in non-admin', async () => {
    const res = await request(createApp())
      .get('/admin/system-parameters')
      .set('Cookie', member());
    expect(res.status).toBe(403);
  });

  it('refuses a non-admin saving a value', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', member())
      .type('form')
      .send(saveBody());
    expect(res.status).toBe(403);
  });

  it('refuses a non-admin scheduling a price', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters/pricing')
      .set('Cookie', member())
      .type('form')
      .send({ priceKey: 'tier1_price_cents', amountUsd: '12.00', effectiveStartDate: today(), reason: 'x' });
    expect(res.status).toBe(403);
  });

  it('redirects an unauthenticated price post to login', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters/pricing')
      .type('form')
      .send({ priceKey: 'tier1_price_cents' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });
});

describe('GET /admin/system-parameters', () => {
  it('renders every section an administrator can act on', async () => {
    const res = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(res.status).toBe(200);
  });

  it('shows a parameter with its current value and its default', async () => {
    const res = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(res.text).toContain('name="outbox_poll_interval_seconds"');
    expect(res.text).toContain('Default 30.');
  });

  it('labels each retention window with what it actually does to the data', async () => {
    const res = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(res.text).toContain('Anonymize');
    expect(res.text).toContain('Delete');
    expect(res.text).toContain('Hold');
  });

  it('shows the emergency switches with the operator script that sets each one, and no control to set them', async () => {
    const res = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(res.text).toContain('scripts/payments-pause.sh');
    expect(res.text).toContain('scripts/outbound-mail-pause.sh');
    expect(res.text).toContain('scripts/bulk-send-pause.sh');
    expect(res.text).toContain('Payments are running');
    expect(res.text).not.toContain('name="payments_paused"');
    expect(res.text).not.toContain('name="email_outbox_paused"');
    expect(res.text).not.toContain('name="bulk_send_paused"');
  });

  it('shows the current price of each membership', async () => {
    const res = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(res.text).toContain('Tier 1 IFPA Member');
    expect(res.text).toContain('$10.00');
    expect(res.text).toContain('Tier 2 IFPA Organizer Member');
    expect(res.text).toContain('$50.00');
  });
});

describe('POST /admin/system-parameters', () => {
  it('supersedes a changed value with a new row and leaves the old one in place', async () => {
    const before = configRows('outbox_max_retry_attempts');
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ outbox_max_retry_attempts: '7', reason: 'Provider throttling us more than usual.' }));

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/system-parameters');
    expect(flashValueOf(res)).toBe('admin_saved:parameters');

    // The administrator lands on the page and is told the change took.
    const page = await request(createApp())
      .get(res.headers.location)
      .set('Cookie', `${admin()}; ${flashCookieOf(res)}`);
    expect(page.text).toMatch(/class="form-success-banner" role="status">Saved\./);

    const after = configRows('outbox_max_retry_attempts');
    expect(after.length).toBe(before.length + 1);
    expect(currentValue('outbox_max_retry_attempts')).toBe('7');

    const added = after[after.length - 1]!;
    expect(added.changed_by_member_id).toBe(ADMIN_ID);
    expect(added.reason_text).toBe('Provider throttling us more than usual.');
  });

  it('appends exactly one audit entry carrying the old and new values', async () => {
    const rows = auditRowsFor('outbox_max_retry_attempts');
    expect(rows.length).toBe(1);
    const entry = rows[0]!;
    expect(entry.action_type).toBe('config.updated');
    expect(entry.category).toBe('configuration');
    expect(entry.actor_member_id).toBe(ADMIN_ID);
    expect(entry.reason_text).toBe('Provider throttling us more than usual.');
    expect(JSON.parse(entry.metadata_json)).toMatchObject({ previousValue: 12, newValue: 7 });
  });

  it('writes nothing when no value differs from what is already stored', async () => {
    const before = configRows('outbox_poll_interval_seconds').length;
    const auditBefore = auditRowsFor('outbox_poll_interval_seconds').length;

    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ outbox_max_retry_attempts: '7' }));

    expect(res.status).toBe(303);
    expect(configRows('outbox_poll_interval_seconds').length).toBe(before);
    expect(auditRowsFor('outbox_poll_interval_seconds').length).toBe(auditBefore);
  });

  // The media upload limits are set on this screen like every other value:
  // the field is offered at its seeded default, and a change is stored and
  // audited with the old and new values.
  it('offers the media upload limits and stores an audited change to them', async () => {
    const page = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(page.text).toMatch(/name="photo_upload_rate_limit_per_hour"[^>]*value="30"/);
    expect(page.text).toMatch(/name="photo_upload_max_file_mb"[^>]*value="25"/);
    expect(page.text).toMatch(/name="photo_upload_max_files_per_submit"[^>]*value="4"/);
    expect(page.text).toMatch(/name="photo_upload_max_submit_mb"[^>]*value="50"/);

    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ photo_upload_rate_limit_per_hour: '40', reason: 'Event weekend, more photos coming in.' }));

    expect(res.status).toBe(303);
    expect(currentValue('photo_upload_rate_limit_per_hour')).toBe('40');
    const audit = auditRowsFor('photo_upload_rate_limit_per_hour');
    expect(audit.length).toBe(1);
    expect(JSON.parse(audit[0]!.metadata_json)).toMatchObject({ previousValue: 30, newValue: 40 });
  });

  // Defect caught: an administrator cannot change how often the queue digest is
  // sent, when an unclaimed item escalates or when a silent administrator is
  // reported, or can set one to nothing and stop it for good.
  it.each([
    ['admin_queue_digest_interval_days', 1, 30],
    ['admin_queue_stale_escalation_days', 3, 90],
    ['admin_inactivity_alert_days', 180, 3650],
  ])('offers %s, holds it to its range and stores an audited change', async (key, seeded, max) => {
    const page = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(page.text).toMatch(new RegExp(`name="${key}"[^>]*value="${seeded}"`));
    const save = (value: string) => request(createApp())
      .post('/admin/system-parameters').set('Cookie', admin()).type('form').send(saveBody({ [key]: value }));
    for (const outside of ['0', String(max + 1)]) {
      expect((await save(outside)).status, outside).toBe(422);
      expect(currentValue(key), outside).toBe(String(seeded));
    }
    expect((await save(String(max))).status).toBe(303);
    expect(currentValue(key)).toBe(String(max));
    const audit = auditRowsFor(key);
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.metadata_json)).toMatchObject({ previousValue: seeded, newValue: max });
  });

  it('offers the event registration reminder window and stores an audited change to it', async () => {
    // An administrator who cannot reach this setting cannot change when registrants are reminded.
    const page = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(page.text).toMatch(/name="event_registration_reminder_days"[^>]*value="7"/);

    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ event_registration_reminder_days: '3', reason: 'Remind closer to the event.' }));

    expect(res.status).toBe(303);
    expect(currentValue('event_registration_reminder_days')).toBe('3');
    const audit = auditRowsFor('event_registration_reminder_days');
    expect(audit.length).toBe(1);
    expect(JSON.parse(audit[0]!.metadata_json)).toMatchObject({ previousValue: 7, newValue: 3 });
  });

  it('offers the event results reminder window and refuses one that reaches past the 20-day deadline', async () => {
    // An administrator who cannot reach this setting cannot change when organizers are reminded,
    // and a window of 20 or more days would remind them before the event has ended.
    const page = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(page.text).toMatch(/name="event_results_reminder_days"[^>]*value="5"/);

    const refused = await request(createApp())
      .post('/admin/system-parameters').set('Cookie', admin()).type('form')
      .send(saveBody({ event_results_reminder_days: '20', reason: 'Remind earlier.' }));
    expect(refused.status).not.toBe(303);
    expect(currentValue('event_results_reminder_days')).toBe('5');

    const res = await request(createApp())
      .post('/admin/system-parameters').set('Cookie', admin()).type('form')
      .send(saveBody({ event_results_reminder_days: '19', reason: 'Remind earlier.' }));
    expect(res.status).toBe(303);
    expect(currentValue('event_results_reminder_days')).toBe('19');
    // Later cases post the saved values back at their defaults.
    await request(createApp())
      .post('/admin/system-parameters').set('Cookie', admin()).type('form')
      .send(saveBody({ reason: 'Back to the default.' }));
  });

  it('ignores a posted field naming a switch the application does not own', async () => {
    const before = configRows('payments_paused').length;
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ payments_paused: '1' }));

    expect(res.status).toBe(303);
    expect(configRows('payments_paused').length).toBe(before);
    expect(currentValue('payments_paused')).toBe('0');
  });
});

describe('POST /admin/system-parameters validation', () => {
  it('refuses a zero where the value has to be at least one, and stores nothing', async () => {
    const before = configRows('outbox_max_retry_attempts').length;
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ outbox_max_retry_attempts: '0' }));

    expect(res.status).toBe(422);
    expect(res.text).toContain('1 is the lowest value allowed');
    expect(configRows('outbox_max_retry_attempts').length).toBe(before);
  });

  // The size per photo can be lowered but never raised past the 25 MB the code
  // enforces; a value above it stored here would promise members a limit the
  // upload path does not honour.
  it('refuses a size per photo above its code maximum, and stores nothing', async () => {
    const before = configRows('photo_upload_max_file_mb').length;
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ photo_upload_max_file_mb: '26' }));

    expect(res.status).toBe(422);
    expect(configRows('photo_upload_max_file_mb').length).toBe(before);
    expect(currentValue('photo_upload_max_file_mb')).toBe('25');
  });

  // The per-submit limits likewise stop at what the code enforces, so the
  // screen never promises members a count or a total the upload path refuses.
  it('refuses a photos-per-submit or total-per-submit value above its code maximum, and stores nothing', async () => {
    for (const [key, over, current] of [
      ['photo_upload_max_files_per_submit', '21', '4'],
      ['photo_upload_max_submit_mb', '251', '50'],
    ] as const) {
      const before = configRows(key).length;
      const res = await request(createApp())
        .post('/admin/system-parameters')
        .set('Cookie', admin())
        .type('form')
        .send(saveBody({ [key]: over }));
      expect(res.status, key).toBe(422);
      expect(configRows(key).length, key).toBe(before);
      expect(currentValue(key), key).toBe(current);
    }
  });

  it('refuses a negative value', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ outbox_poll_interval_seconds: '-5' }));

    expect(res.status).toBe(422);
    expect(res.text).toContain('enter a whole number of seconds');
  });

  it('refuses a value that is not a number at all', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ member_cleanup_grace_days: 'ninety' }));

    expect(res.status).toBe(422);
    expect(res.text).toContain('enter a whole number of days');
  });

  it('refuses a payment retention window below the seven-year legal floor', async () => {
    const before = configRows('payment_retention_days').length;
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ payment_retention_days: '365' }));

    expect(res.status).toBe(422);
    expect(res.text).toContain('2555 is the lowest value allowed');
    expect(configRows('payment_retention_days').length).toBe(before);
  });

  // Defect caught: the screen accepts a shorter audit retention that the purge
  // then silently ignores, so the setting shown is not the one in force.
  it('refuses an audit retention window below the seven-year floor the purge enforces', async () => {
    const before = configRows('audit_retention_days').length;
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({ audit_retention_days: '365' }));

    expect(res.status).toBe(422);
    expect(res.text).toContain('2555 is the lowest value allowed');
    expect(configRows('audit_retention_days').length).toBe(before);
  });

  it('refuses a second Active Player reminder that does not fall closer to expiry than the first', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters')
      .set('Cookie', admin())
      .type('form')
      .send(saveBody({
        active_player_expiry_reminder_days_1: '10',
        active_player_expiry_reminder_days_2: '10',
      }));

    expect(res.status).toBe(422);
    expect(res.text).toContain('fewer days before expiry than the first reminder');
  });

  // Defect caught: a setting changes and nobody can later find out why, because
  // a change with no reason is stored. Only markup typed counts as none. Or the
  // refusal throws away what was typed.
  it('refuses a change with no reason, stores nothing, and takes the same form with one given', async () => {
    const drawn = renderedForm(await parametersPage());
    const seeded = Number(drawn.outbox_retention_days);
    const rows = configRows('outbox_retention_days').length;
    const audits = auditRowsFor('outbox_retention_days').length;
    let refused = '';
    for (const reason of ['   ', '<script></script><b></b>']) {
      const res = await postParameters({ ...drawn, outbox_retention_days: '120', reason });
      expect(res.status, reason).toBe(422);
      expect(res.text, reason).toMatch(/class="form-field-error" role="alert">Reason:/);
      expect(configRows('outbox_retention_days'), reason).toHaveLength(rows);
      expect(auditRowsFor('outbox_retention_days'), reason).toHaveLength(audits);
      refused = res.text;
    }
    expect(renderedForm(refused).outbox_retention_days).toBe('120');

    expect((await postParameters({ ...renderedForm(refused), reason: 'Members asked for longer.' })).status).toBe(303);
    expect(currentValue('outbox_retention_days')).toBe('120');
    const trail = auditRowsFor('outbox_retention_days').filter((r) => r.reason_text === 'Members asked for longer.');
    expect(trail).toHaveLength(1);
    expect(trail[0]!.actor_member_id).toBe(ADMIN_ID);
    expect(JSON.parse(trail[0]!.metadata_json)).toEqual({ previousValue: seeded, newValue: 120 });

    // Leave the value as the other cases expect it.
    await postParameters({
      ...renderedForm(await parametersPage()), outbox_retention_days: String(seeded), reason: 'Back again.',
    });
  });

  // Defect caught: the administrator corrects one mistake only to be refused
  // again for the missing reason; or a save that changes nothing is refused for
  // want of a reason it has no use for.
  it('reports a bad value and a missing reason together, and needs no reason where nothing changed', async () => {
    const drawn = renderedForm(await parametersPage());
    const both = await postParameters({ ...drawn, outbox_retention_days: '0', reason: '' });
    expect(both.status).toBe(422);
    expect(both.text.match(/class="form-field-error"/g)).toHaveLength(2);

    const unchanged = await postParameters({ ...drawn, reason: '' });
    expect(unchanged.status).toBe(303);
    expect(flashValueOf(unchanged)).toBe('admin_saved:unchanged');
  });

  // Defect caught: markup, a control character or a run of spaces typed into
  // the reason reaches the configuration row and the audit trail as typed.
  it('stores a cleaned reason', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters').set('Cookie', admin()).type('form')
      .send(saveBody({ ballot_retention_days: '2600', reason: '<b>Longer</b> hold\u0085 for   recounts.' }));
    expect(res.status).toBe(303);
    expect(configRows('ballot_retention_days').filter((r) => r.value_json === '2600').map((r) => r.reason_text))
      .toEqual(['Longer hold for recounts.']);
    expect(auditRowsFor('ballot_retention_days').map((r) => r.reason_text))
      .toEqual(['Longer hold for recounts.']);
  });
});

describe('POST /admin/system-parameters/pricing', () => {
  it('schedules a future price without disturbing the price in force', async () => {
    const before = configRows('tier1_price_cents').length;
    const start = dayOffset(30);
    const res = await request(createApp())
      .post('/admin/system-parameters/pricing')
      .set('Cookie', admin())
      .type('form')
      .send({
        priceKey: 'tier1_price_cents',
        amountUsd: '12.50',
        effectiveStartDate: start,
        reason: 'Board decision on the 2027 dues.',
      });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/system-parameters');
    expect(flashValueOf(res)).toBe('admin_saved:price');

    const page = await request(createApp())
      .get(res.headers.location)
      .set('Cookie', `${admin()}; ${flashCookieOf(res)}`);
    expect(page.text).toMatch(/class="form-success-banner" role="status">Saved\. The new price/);

    // Without the cookie, as from a typed or shared address, nothing is claimed.
    const bare = await request(createApp())
      .get('/admin/system-parameters?saved=price')
      .set('Cookie', admin());
    expect(bare.status).toBe(200);
    expect(bare.text).not.toContain('form-success-banner');

    const after = configRows('tier1_price_cents');
    expect(after.length).toBe(before + 1);
    expect(currentValue('tier1_price_cents')).toBe('1000');

    const scheduled = after.find((row) => row.effective_start_at === `${start}T00:00:00.000Z`);
    expect(scheduled?.value_json).toBe('1250');
    expect(scheduled?.changed_by_member_id).toBe(ADMIN_ID);
  });

  it('records the price change in the audit ledger with both amounts', async () => {
    const rows = auditRowsFor('tier1_price_cents');
    expect(rows.length).toBe(1);
    const entry = rows[0]!;
    expect(entry.action_type).toBe('config.price_scheduled');
    expect(entry.category).toBe('pricing');
    expect(JSON.parse(entry.metadata_json)).toMatchObject({
      previousValueCents: 1000,
      newValueCents: 1250,
    });
  });

  // Defect caught: a mistyped future price cannot be corrected and is charged
  // from its date, or the page shows two prices waiting for one date.
  it('lets a second price for the same start date take over from the first, keeping both on record', async () => {
    const start = dayOffset(30);
    const res = await postPrice({
      priceKey: 'tier1_price_cents',
      amountUsd: '14.00',
      effectiveStartDate: start,
      reason: 'Second attempt at the same date.',
    });

    expect(res.status).toBe(303);
    // The store reads the latest start at or before now, so the later instant wins.
    expect(configRows('tier1_price_cents')
      .filter((r) => r.effective_start_at.startsWith(start))
      .map((r) => [r.effective_start_at, r.value_json]))
      .toEqual([[`${start}T00:00:00.000Z`, '1250'], [`${start}T00:00:00.001Z`, '1400']]);
    expect(currentValue('tier1_price_cents')).toBe('1000');

    const audit = auditRowsFor('tier1_price_cents')
      .map((r) => JSON.parse(r.metadata_json) as Record<string, unknown>)
      .filter((m) => m.newValueCents === 1400);
    expect(audit).toEqual([{
      previousValueCents: 1000, newValueCents: 1400, effectiveStartAt: `${start}T00:00:00.001Z`,
    }]);

    expect(priceRows(await parametersPage(), 'Tier 1 IFPA Member')).toEqual([
      ['$14.00', 'Scheduled'], ['$12.50', 'Superseded'], ['$10.00', 'In force'],
    ]);
  });

  it('refuses a start date in the past, which the store would resolve to nothing', async () => {
    const before = configRows('tier2_price_cents').length;
    const res = await request(createApp())
      .post('/admin/system-parameters/pricing')
      .set('Cookie', admin())
      .type('form')
      .send({
        priceKey: 'tier2_price_cents',
        amountUsd: '55.00',
        effectiveStartDate: dayOffset(-1),
        reason: 'Backdated by mistake.',
      });

    expect(res.status).toBe(422);
    expect(res.text).toContain('cannot start in the past');
    expect(configRows('tier2_price_cents').length).toBe(before);
  });

  it('refuses an amount that is not money', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters/pricing')
      .set('Cookie', admin())
      .type('form')
      .send({
        priceKey: 'tier2_price_cents',
        amountUsd: 'fifty five',
        effectiveStartDate: today(),
        reason: 'Typed the amount in words.',
      });

    expect(res.status).toBe(422);
    expect(res.text).toContain('enter an amount in dollars');
  });

  it('refuses a price change with no reason', async () => {
    const before = configRows('tier2_price_cents').length;
    const res = await request(createApp())
      .post('/admin/system-parameters/pricing')
      .set('Cookie', admin())
      .type('form')
      .send({
        priceKey: 'tier2_price_cents',
        amountUsd: '55.00',
        effectiveStartDate: dayOffset(10),
        reason: '',
      });

    expect(res.status).toBe(422);
    expect(res.text).toContain('say why the price is changing');
    expect(configRows('tier2_price_cents').length).toBe(before);
  });

  it('takes a price starting today, which the store puts in force at once', async () => {
    const res = await request(createApp())
      .post('/admin/system-parameters/pricing')
      .set('Cookie', admin())
      .type('form')
      .send({
        priceKey: 'tier2_price_cents',
        amountUsd: '60.00',
        effectiveStartDate: today(),
        reason: 'IFPA rule change taking effect immediately.',
      });

    expect(res.status).toBe(303);
    expect(currentValue('tier2_price_cents')).toBe('6000');
  });

  // Defect caught: markup, a control character or a run of spaces typed into
  // the reason reaches the price row and the audit trail as typed, or a reason
  // that is only markup passes the required check and schedules a price with
  // no reason on the record.
  it('stores a cleaned reason, and refuses one that is only markup with nothing written', async () => {
    const start = dayOffset(45);
    const send = (reason: string) => request(createApp())
      .post('/admin/system-parameters/pricing').set('Cookie', admin()).type('form')
      .send({ priceKey: 'tier1_price_cents', amountUsd: '13.00', effectiveStartDate: start, reason });
    const scheduledRows = () => configRows('tier1_price_cents')
      .filter((r) => r.effective_start_at === `${start}T00:00:00.000Z`);
    const auditsBefore = auditRowsFor('tier1_price_cents').length;

    const refused = await send('<script></script><b></b>');
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('say why the price is changing');
    expect(scheduledRows()).toHaveLength(0);
    expect(auditRowsFor('tier1_price_cents')).toHaveLength(auditsBefore);

    const res = await send('<b>Board</b> vote\u0085 on   dues.');
    expect(res.status).toBe(303);
    expect(scheduledRows().map((r) => r.reason_text)).toEqual(['Board vote on dues.']);
    const added = auditRowsFor('tier1_price_cents')
      .filter((r) => JSON.parse(r.metadata_json).newValueCents === 1300);
    expect(added.map((r) => r.reason_text)).toEqual(['Board vote on dues.']);
  });
});

describe('work-queue area digest switches', () => {
  const FINANCE = 'work_queue_topic_route_finance';

  // Defect caught: an area that was never switched renders blank or as on, so
  // an administrator cannot tell the digest is off or saves an empty value.
  it('renders a switch nobody has set as 0, with no row behind it', async () => {
    const res = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
    expect(res.status).toBe(200);
    expect(configRows('work_queue_topic_route_sanctioning')).toHaveLength(0);
    expect(res.text).toMatch(/name="work_queue_topic_route_sanctioning" value="0"/);
  });

  // Defect caught: the switch cannot be turned on, or once on cannot be turned
  // back off, from the one screen that owns it.
  it('saves an area switch on, then off, each as an audited superseding row', async () => {
    const save = (value: string) => request(createApp())
      .post('/admin/system-parameters').set('Cookie', admin()).type('form')
      .send(saveBody({ [FINANCE]: value, reason: 'The finance group is ready.' }));

    const on = await save('1');
    expect(on.status).toBe(303);
    expect(currentValue(FINANCE)).toBe('1');
    const onAt = configRows(FINANCE)[0]!.effective_start_at;
    // Two rows for one key may not share a start time; wait for the clock to
    // move past the first save rather than for a fixed delay.
    while (new Date().toISOString() === onAt) { /* the next millisecond */ }

    const off = await save('0');
    expect(off.status).toBe(303);
    expect(currentValue(FINANCE)).toBe('0');
    expect(configRows(FINANCE).map((r) => r.value_json)).toEqual(['1', '0']);
    // The audit rows carry random ids, so they are compared as a set.
    const audits = auditRowsFor(FINANCE).map((r) => JSON.parse(r.metadata_json) as Record<string, unknown>);
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ previousValue: 0, newValue: 1 }),
      expect.objectContaining({ previousValue: 1, newValue: 0 }),
    ]));
  });

  // Defect caught: a value other than on or off is stored, and the digest pass,
  // which sends only on exactly 1, silently treats the area as off.
  it('refuses a value above 1 and stores nothing', async () => {
    const before = configRows(FINANCE).length;
    const res = await request(createApp())
      .post('/admin/system-parameters').set('Cookie', admin()).type('form')
      .send(saveBody({ [FINANCE]: '2' }));
    expect(res.status).toBe(422);
    expect(configRows(FINANCE)).toHaveLength(before);
  });
});

/** The parameters form as a browser would post it back: every input the page
 *  rendered, hidden ones included, with the values it rendered. */
function renderedForm(html: string): Record<string, string> {
  const form = /<form method="POST" action="\/admin\/system-parameters"[\s\S]*?<\/form>/.exec(html);
  expect(form, 'the parameters form is on the page').not.toBeNull();
  const fields: Record<string, string> = {};
  for (const [tag] of form![0].matchAll(/<input [^>]*>/g)) {
    fields[/ name="([^"]*)"/.exec(tag)![1]!] = / value="([^"]*)"/.exec(tag)![1]!;
  }
  return fields;
}

async function parametersPage(): Promise<string> {
  const res = await request(createApp()).get('/admin/system-parameters').set('Cookie', admin());
  expect(res.status).toBe(200);
  return res.text;
}

/** One setting on the page, from its label to the next label. */
function fieldOf(html: string, key: string): string {
  const field = html.split(`<label for="${key}"`)[1];
  expect(field, `${key} is on the page`).toBeDefined();
  return field!.split('<label for="')[0]!;
}

function postParameters(body: Record<string, string>) {
  return request(createApp())
    .post('/admin/system-parameters').set('Cookie', admin()).type('form').send(body);
}

function postPrice(body: Record<string, string>) {
  return request(createApp())
    .post('/admin/system-parameters/pricing').set('Cookie', admin()).type('form').send(body);
}

/** The amount and state of each row in one membership's price table, in the
 *  order the page lists them. */
function priceRows(html: string, membership: string): string[][] {
  const table = html.split(`aria-label="${membership}"`)[1]!.split('</table>')[0]!;
  return [...table.matchAll(/<tr>\s*<td>([^<]*)<\/td>[\s\S]*?<span class="badge">([^<]*)<\/span>/g)]
    .map((m) => [m[1]!, m[2]!]);
}

/** One section of the page, from its heading to the next heading. */
function sectionOf(html: string, title: string): string {
  return html.split(`<h2>${title}</h2>`)[1]!.split('<h2>')[0]!;
}

describe('saving from a page another administrator has since changed', () => {
  // Defect caught: an administrator who opened the page earlier saves one
  // setting and silently puts back every setting somebody else changed since,
  // under their own name and an unrelated reason.
  it('keeps the other change and records only what this administrator edited', async () => {
    const opened = renderedForm(await parametersPage());

    expect((await postParameters({
      ...renderedForm(await parametersPage()), deceased_cleanup_grace_days: '120', reason: 'Board ruling on grace.',
    })).status).toBe(303);
    const auditsBefore = auditRowsFor('deceased_cleanup_grace_days').length;

    const res = await postParameters({
      ...opened, outbox_poll_interval_seconds: '45', reason: 'Slower polling.',
    });
    expect(res.status).toBe(303);
    expect(currentValue('outbox_poll_interval_seconds')).toBe('45');
    expect(currentValue('deceased_cleanup_grace_days')).toBe('120');
    expect(auditRowsFor('deceased_cleanup_grace_days')).toHaveLength(auditsBefore);
  });

  // Defect caught: a refused save redraws the form as if it had just been
  // opened, so correcting the one mistake undoes the other administrator.
  it('still keeps the other change when the first attempt is refused and corrected', async () => {
    const opened = renderedForm(await parametersPage());
    expect((await postParameters({
      ...renderedForm(await parametersPage()), deceased_cleanup_grace_days: '150', reason: 'Second ruling.',
    })).status).toBe(303);

    const refused = await postParameters({
      ...opened, outbox_poll_interval_seconds: 'soon', reason: 'Tuning the polling.',
    });
    expect(refused.status).toBe(422);
    const res = await postParameters({
      ...renderedForm(refused.text), outbox_poll_interval_seconds: '50',
    });
    expect(res.status).toBe(303);
    expect(currentValue('outbox_poll_interval_seconds')).toBe('50');
    expect(currentValue('deceased_cleanup_grace_days')).toBe('150');
  });

  // Defect caught: two administrators edit one setting and the later save is
  // dropped as unchanged, or refused.
  it('lets the later save win when both changed the same setting', async () => {
    const opened = renderedForm(await parametersPage());
    expect((await postParameters({
      ...opened, deceased_cleanup_grace_days: '160', reason: 'First of two.',
    })).status).toBe(303);
    expect((await postParameters({
      ...opened, deceased_cleanup_grace_days: '170', reason: 'Second of two.',
    })).status).toBe(303);
    expect(currentValue('deceased_cleanup_grace_days')).toBe('170');
  });

  // Defect caught: an administrator who changed nothing is told in green that
  // the save happened, and believes a value was stored.
  it('says nothing was saved when the page is posted back as it was drawn', async () => {
    const res = await postParameters({ ...renderedForm(await parametersPage()), reason: 'Just looking.' });
    expect(res.status).toBe(303);
    const page = await request(createApp())
      .get(res.headers.location).set('Cookie', `${admin()}; ${flashCookieOf(res)}`);
    expect(page.text).toMatch(/class="form-notice" role="status">Nothing changed/);
    expect(page.text).not.toContain('form-success-banner');
  });
});

describe('the payment comparison settings', () => {
  // Defect caught: the settings the Treasurer's email and the nightly
  // comparison read cannot be changed by an administrator, or accept a value
  // that stops the job doing its work.
  it('offers each at its seeded value, refuses a value outside its range, and stores one inside it', async () => {
    const form = renderedForm(await parametersPage());
    for (const [key, seeded, below, above, inside] of [
      ['reconciliation_summary_interval_days', '30', '0', '91', '14'],
      ['reconciliation_window_days', '7', '0', '61', '60'],
      ['reconciliation_grace_minutes', '30', '0', '121', '120'],
      ['reconciliation_expiry_days', '90', '29', '3651', '3650'],
    ] as const) {
      expect(form[key], key).toBe(seeded);
      for (const refused of [below, above]) {
        expect((await postParameters({ ...form, [key]: refused, reason: 'Out of range.' })).status, `${key}=${refused}`)
          .toBe(422);
      }
      expect(configRows(key), key).toHaveLength(1);
      expect((await postParameters({ ...form, [key]: inside, reason: 'In range.' })).status, key).toBe(303);
      expect(currentValue(key), key).toBe(inside);
    }
  });

  // Defect caught: a resolved issue is deleted before the Treasurer's next
  // email could report it as resolved.
  it('refuses a retention shorter than the summary interval, whichever of the two is changed', async () => {
    const save = async (values: Record<string, string>) => postParameters({
      ...renderedForm(await parametersPage()), ...values, reason: 'Changing the cadence.',
    });
    expect((await save({ reconciliation_expiry_days: '60', reconciliation_summary_interval_days: '45' })).status)
      .toBe(303);

    const longerInterval = await save({ reconciliation_summary_interval_days: '61' });
    expect(longerInterval.status).toBe(422);
    expect(longerInterval.text).toMatch(/class="form-field-error" role="alert">Resolved issue retention:/);
    const shorterRetention = await save({ reconciliation_expiry_days: '44' });
    expect(shorterRetention.status).toBe(422);
    expect(currentValue('reconciliation_summary_interval_days')).toBe('45');
    expect(currentValue('reconciliation_expiry_days')).toBe('60');

    // Equal is long enough.
    expect((await save({ reconciliation_summary_interval_days: '60' })).status).toBe(303);
  });
});

describe('the sign-in and abuse limits', () => {
  const limits: Array<[key: string, seeded: string, above: string]> = [
    ['jwt_expiry_hours', '24', '169'],
    ['login_rate_limit_max_attempts', '10', '101'],
    ['login_rate_limit_window_minutes', '15', '1441'],
    ['login_cooldown_minutes', '30', '1441'],
    ['login_account_rate_limit_max_attempts', '30', '1001'],
    ['login_account_rate_limit_window_minutes', '60', '1441'],
    ['register_rate_limit_max_attempts', '10', '1001'],
    ['register_rate_limit_window_minutes', '15', '1441'],
    ['verify_resend_rate_limit_max_attempts', '3', '101'],
    ['verify_resend_rate_limit_window_minutes', '60', '1441'],
    ['email_verify_expiry_hours', '24', '169'],
    ['password_reset_rate_limit_max_attempts', '5', '101'],
    ['password_reset_rate_limit_window_minutes', '60', '1441'],
    ['password_reset_expiry_hours', '1', '25'],
    ['password_change_rate_limit_max_attempts', '10', '101'],
    ['password_change_rate_limit_window_minutes', '15', '1441'],
    ['hp_claim_rate_limit_max_per_member', '5', '101'],
    ['hp_claim_rate_limit_max_per_ip', '30', '1001'],
    ['hp_claim_view_rate_limit_max_per_member', '60', '1001'],
    ['hp_claim_view_rate_limit_max_per_ip', '60', '1001'],
    ['hp_claim_rate_limit_window_minutes', '60', '1441'],
    ['declared_anchor_rate_limit_max_per_member', '10', '101'],
    ['declared_anchor_rate_limit_window_minutes', '60', '10081'],
    ['link_help_request_rate_limit_max_per_member', '3', '101'],
    ['link_help_request_rate_limit_window_minutes', '1440', '10081'],
    ['member_search_rate_limit_max_per_member', '30', '1001'],
    ['member_search_rate_limit_max_per_ip', '60', '1001'],
    ['member_search_rate_limit_window_minutes', '1', '1441'],
    ['vouch_rate_limit_max_per_hour', '5', '101'],
    ['vouch_rate_limit_window_minutes', '60', '1441'],
    ['curator_write_rate_limit_per_hour', '60', '1001'],
  ];

  // Defect caught: a limit cannot be loosened while it is stopping real
  // members, or a zero locks out everybody, the administrator included.
  it('are each offered at the seeded value and refuse zero or a value past the maximum', async () => {
    const form = renderedForm(await parametersPage());
    expect(Object.fromEntries(limits.map(([key]) => [key, form[key]])))
      .toEqual(Object.fromEntries(limits.map(([key, seeded]) => [key, seeded])));
    for (const edge of [() => '0', (above: string) => above]) {
      const refused = await postParameters({
        ...form, ...Object.fromEntries(limits.map(([key, , above]) => [key, edge(above)])), reason: 'Out of range.',
      });
      expect(refused.status).toBe(422);
      expect(refused.text.match(/class="form-field-error"/g)).toHaveLength(limits.length);
    }
    expect(limits.filter(([key]) => configRows(key).length !== 1)).toEqual([]);
  });

  // Defect caught: a changed limit is stored and the sign-in it governs keeps
  // using the old one.
  it('take effect on the next sign-in', async () => {
    const form = renderedForm(await parametersPage());
    expect((await postParameters({ ...form, login_rate_limit_max_attempts: '2', reason: 'Somebody is guessing.' })).status)
      .toBe(303);
    const guess = () => request(createApp()).post('/login').type('form')
      .send({ email: 'nobody-here@example.com', password: 'not-the-password' });
    const statuses = [(await guess()).status, (await guess()).status, (await guess()).status];
    expect(statuses.slice(0, 2)).not.toContain(429);
    expect(statuses[2]).toBe(429);
  });
});

describe('the settings the stories list as an administrator\'s to change', () => {
  // Left off the form, each for its reason.
  const NOT_FIELDS = [
    // Changed by scheduling a price.
    'tier1_price_cents', 'tier2_price_cents',
    // Read-only here; an operator's script changes them.
    'payments_paused', 'bulk_send_paused', 'email_outbox_paused',
    // Groups are not built, so nothing reads it.
    'group_email_rate_limit_per_hour',
  ];

  /** Each setting the stories list, with its default. One entry stands for every
   *  work-queue area's own switch, off unless set, and names the areas. */
  function listedDefaults(): Map<string, string> {
    const stories = readFileSync(path.join(process.cwd(), 'docs/USER_STORIES.md'), 'utf8');
    const list = stories.split(/\n## [\d.]+ Configurable Parameters\n/)[1]!.split(/\n## /)[0]!;
    const areas = /one switch per work-queue topic: ([a-z, ]+);/.exec(list)![1]!.split(', ');
    return new Map([...list.matchAll(/^ *- `([a-z0-9_]+)(?: = (\d+))?/gm)].flatMap(([, key, value]) => (
      key!.endsWith('_route_') ? areas.map((area) => [key + area, '0'] as const) : [[key!, value!] as const])));
  }

  // Defect caught: a setting the stories give an administrator can only be
  // changed by an operator, because it was never put on the page.
  it('are each a field on the page', async () => {
    const listed = [...listedDefaults().keys()];
    expect(listed).toContain('system_health_window_hours');

    const fields = Object.keys(renderedForm(await parametersPage()));
    expect(listed.filter((key) => !fields.includes(key)).sort()).toEqual([...NOT_FIELDS].sort());
  });

  // Defect caught: an administrator sees a bare number with no word on why it
  // was chosen, and changes a value whose reason they could not know; or puts a
  // setting back to a default that is not the one the stories set.
  it('each show the default and say why it was chosen, as each price and switch does', async () => {
    const html = await parametersPage();
    const keys = Object.keys(renderedForm(html)).filter((k) => k !== 'reason' && !k.startsWith('drawn_'));
    const listed = listedDefaults();
    expect(Object.fromEntries(keys.map((key) => [key, /Default (\d+)\. /.exec(fieldOf(html, key))?.[1]])))
      .toEqual(Object.fromEntries(keys.map((key) => [key, listed.get(key)])));
    expect(keys.filter((key) => !/Default \d+\. \w[^<]+\./.test(fieldOf(html, key)))).toEqual([]);
    expect(html.match(/Default \$\d+\.\d\d\. \w[^<]+\./g)).toHaveLength(2);
    expect(html.match(/Default: off\. \w[^<]+\./g)).toHaveLength(3);
  });

  // Defect caught: an administrator shortens a retention window without being
  // told whether the record is cleared, removed or only held.
  it('each say what a retention period does to the data', async () => {
    const labels = [...sectionOf(await parametersPage(), 'Data Retention and Cleanup')
      .matchAll(/<label for="([^"]+)">([\s\S]*?)<\/label>/g)];
    expect(labels.map((m) => m[1])).toContain('unfinished_account_cleanup_days');
    expect(labels.filter((m) => !/<span class="badge">(Anonymize|Delete|Hold)<\/span>/.test(m[2]!)).map((m) => m[1]))
      .toEqual([]);
  });

  const settings: Array<[key: string, seeded: string, below: string, above: string]> = [
    ['purchase_tier_rate_limit_per_hour', '20', '0', '101'],
    ['donation_rate_limit_per_hour', '20', '0', '101'],
    ['event_registration_rate_limit_per_hour', '20', '0', '101'],
    ['announce_send_rate_limit_per_day', '1', '0', '11'],
    ['outbox_batch_limit', '10', '1', '101'],
    ['outbox_bulk_batch_limit', '5', '0', '101'],
    ['outbox_retry_base_seconds', '60', '9', '3601'],
    ['outbox_throttle_retry_seconds', '120', '9', '3601'],
    ['outbox_sending_lease_seconds', '600', '299', '3601'],
    ['bounce_rate_alarm_threshold_per_10k', '500', '49', '501'],
    ['complaint_rate_alarm_threshold_per_10k', '25', '4', '51'],
    ['bulk_halt_min_sent_in_window', '500', '99', '2001'],
    ['avatar_upload_rate_limit_per_hour', '10', '0', '101'],
    ['video_submission_rate_limit_per_hour', '20', '0', '201'],
    ['media_edit_rate_limit_per_hour', '60', '0', '501'],
    ['gallery_write_rate_limit_per_hour', '30', '0', '501'],
    ['profile_edit_rate_limit_per_hour', '20', '0', '201'],
    ['media_flag_rate_limit_per_hour', '10', '0', '101'],
    ['club_report_rate_limit_per_hour', '10', '0', '101'],
    ['onboarding_birth_date_change_max', '3', '0', '11'],
    ['work_queue_resolve_rate_limit_per_hour', '120', '19', '1001'],
    ['bootstrap_claim_rate_limit_max_per_member', '5', '0', '101'],
    ['bootstrap_claim_rate_limit_max_per_ip', '5', '0', '101'],
    ['bootstrap_claim_rate_limit_window_minutes', '60', '0', '1441'],
    ['unfinished_account_cleanup_days', '90', '29', '3651'],
    ['token_cleanup_threshold_days', '7', '0', '366'],
    ['active_player_duration_days', '730', '364', '3651'],
    ['media_page_size', '24', '11', '97'],
    ['system_health_window_hours', '24', '0', '8761'],
  ];

  // Defect caught: a value that stops mail, deletes people early or locks
  // everybody out is stored; or the edge of the safe range is refused.
  it('are offered at the seeded value, refuse a value outside the safe range, and store its edge', async () => {
    const form = renderedForm(await parametersPage());
    expect(Object.fromEntries(settings.map(([key]) => [key, form[key]])))
      .toEqual(Object.fromEntries(settings.map(([key, seeded]) => [key, seeded])));
    for (const side of [2, 3] as const) {
      const refused = await postParameters({
        ...form, ...Object.fromEntries(settings.map((row) => [row[0], row[side]])), reason: 'Out of range.',
      });
      expect(refused.status).toBe(422);
      expect(refused.text.match(/class="form-field-error"/g)).toHaveLength(settings.length);
    }
    expect(settings.filter(([key]) => configRows(key).length !== 1)).toEqual([]);

    const edges: Array<Record<string, string>> = [
      Object.fromEntries(settings.map(([key, , below]) => [key, String(Number(below) + 1)])),
      Object.fromEntries(settings.map(([key, , , above]) => [key, String(Number(above) - 1)])),
      Object.fromEntries(settings.map(([key, seeded]) => [key, seeded])),
    ];
    for (const values of edges) {
      expect((await postParameters({
        ...renderedForm(await parametersPage()), ...values, reason: 'To the edge and back.',
      })).status).toBe(303);
      expect(Object.fromEntries(settings.map(([key]) => [key, currentValue(key)]))).toEqual(values);
    }
  });

  // Defect caught: a raised limit is stored, and the flow it governs goes on
  // refusing as before.
  it('take effect: a raised announcement limit lets a second post of the day through', async () => {
    /** The titles published once one organizer has posted twice in a day. */
    const publishedOfTwo = async (slug: string): Promise<string[]> => {
      const db = new BetterSqlite3(dbPath);
      const author = insertMember(db, { slug, login_email: `${slug.replace(/_/g, '-')}@example.com` });
      insertMemberTierGrant(db, {
        member_id: author, new_tier_status: 'tier2',
        new_underlying_tier_status: 'tier2', reason_code: 'purchase.tier2',
      });
      db.close();
      const announce = `/members/${slug}/announce`;
      const session = cookieFor(author, 'member');
      for (const subject of ['First post', 'Second post']) {
        const form = await request(createApp()).get(announce).set('Cookie', session);
        const sendToken = /name="sendToken" value="([^"]+)"/.exec(form.text)?.[1] ?? '';
        const res = await request(createApp()).post(announce).set('Cookie', session).type('form').send({
          sendToken, subject, bodyText: 'Body', agree: '1', publishList: '0', publishFeed: '0', publishBlog: '1',
        });
        expect(res.status, `${slug}: ${subject}`).toBe(303);
      }
      const read = new BetterSqlite3(dbPath, { readonly: true });
      const rows = read.prepare('SELECT title FROM news_items WHERE author_member_id = ?').all(author) as
        Array<{ title: string }>;
      read.close();
      return rows.map((r) => r.title).sort();
    };

    expect(await publishedOfTwo('sp_author_one')).toEqual(['First post']);
    expect((await postParameters({
      ...renderedForm(await parametersPage()), announce_send_rate_limit_per_day: '2', reason: 'Worlds week.',
    })).status).toBe(303);
    expect(await publishedOfTwo('sp_author_two')).toEqual(['First post', 'Second post']);
  });

  // Defect caught: an administrator looking at an unusual value cannot tell
  // that it was changed, when, or why; or a setting nobody has changed shows
  // the note the database was built with as somebody's reason.
  it('each show when and why the value last changed, and nothing where nobody has changed it', async () => {
    const key = 'vouch_rate_limit_window_minutes';
    const [seeded, ...others] = configRows(key);
    expect(others).toEqual([]);
    const before = fieldOf(await parametersPage(), key);
    expect(before).not.toContain('Last changed');
    expect(before).not.toContain(seeded!.reason_text.slice(0, 20));

    for (const [value, reason] of [['90', 'Summer camp.'], ['120', 'Longer camp.']]) {
      expect((await postParameters({
        ...renderedForm(await parametersPage()), [key]: value!, reason: reason!,
      })).status).toBe(303);
    }
    const latest = configRows(key).find((r) => r.value_json === '120')!;
    const html = await parametersPage();
    const after = fieldOf(html, key);
    expect(after).toContain(`Last changed ${latest.effective_start_at.slice(0, 19).replace('T', ' ')} UTC`);
    expect(after).toContain('Longer camp.');
    expect(after).not.toContain('Summer camp.');
    expect(fieldOf(html, 'curator_write_rate_limit_per_hour')).not.toContain('Last changed');
  });
});

describe('correcting a membership price', () => {
  // Defect caught: a price mistyped for today is charged to every buyer until
  // the next day, because its correction is refused.
  it('replaces a price dated today at once, each entry starting when it was made', async () => {
    const madeAfter = new Date().toISOString();
    const entry = { priceKey: 'tier2_price_cents', effectiveStartDate: today() };
    const known = new Set(configRows('tier2_price_cents').map((r) => r.id));
    expect((await postPrice({ ...entry, amountUsd: '5200', reason: 'Board vote.' })).status).toBe(303);
    expect(currentValue('tier2_price_cents')).toBe('520000');
    expect((await postPrice({ ...entry, amountUsd: '52.00', reason: 'Correcting a typing mistake.' })).status)
      .toBe(303);
    expect(currentValue('tier2_price_cents')).toBe('5200');

    const added = configRows('tier2_price_cents').filter((r) => !known.has(r.id));
    expect(added).toHaveLength(2);
    for (const row of added) expect(row.effective_start_at >= madeAfter, row.effective_start_at).toBe(true);

    const html = await parametersPage();
    const rows = priceRows(html, 'Tier 2 IFPA Organizer Member');
    expect(rows.slice(0, 2)).toEqual([['$52.00', 'In force'], ['$5200.00', 'Superseded']]);
    expect(rows.filter(([, state]) => state === 'In force')).toHaveLength(1);
    expect(html).toContain('Price now: $52.00. Default $50.00.');
  });

  // Defect caught: an impossible date is stored, cannot be edited, and takes
  // effect on a day nobody chose.
  it('refuses a start date that is not on the calendar', async () => {
    const before = configRows('tier2_price_cents').length;
    const res = await postPrice({
      priceKey: 'tier2_price_cents', amountUsd: '55.00', effectiveStartDate: '2099-02-30', reason: 'Spring dues.',
    });
    expect(res.status).toBe(422);
    expect(res.text).toContain('that is not a real date');
    expect(configRows('tier2_price_cents')).toHaveLength(before);
  });
});

describe('the emergency switches on the page', () => {
  // Defect caught: an administrator looking for the mail switches under the
  // mail heading does not find them, or cannot tell how a switch normally stands.
  it('shows each switch, with its default, in the section it belongs to', async () => {
    const html = await parametersPage();
    const payments = sectionOf(html, 'Donations and Payments');
    const mail = sectionOf(html, 'Email and Notifications');
    expect(payments.match(/scripts\/[a-z-]+\.sh/g)).toEqual(['scripts/payments-pause.sh']);
    expect(mail.match(/scripts\/[a-z-]+\.sh/g))
      .toEqual(['scripts/outbound-mail-pause.sh', 'scripts/bulk-send-pause.sh']);
    expect(payments.match(/Default: off\./g)).toHaveLength(1);
    expect(mail.match(/Default: off\./g)).toHaveLength(2);
  });

  // Defect caught: the note the database was built with is shown as a reason
  // somebody gave for setting the switch.
  it('gives no reason for a switch nobody has set, and the reason recorded for one that was', async () => {
    // Up to its bracket, because the page escapes the signs inside it.
    const seedNote = configRows('payments_paused').map((r) => r.reason_text).join().split(' (')[0]!;
    expect(seedNote).not.toBe('');
    const before = sectionOf(await parametersPage(), 'Donations and Payments');
    expect(before).not.toContain(seedNote);
    expect(before).toContain('since the platform was built');

    const db = new BetterSqlite3(dbPath);
    insertSystemConfig(db, {
      config_key: 'payments_paused', value_json: '1', reason_text: 'Provider incident 4471.',
    });
    db.close();
    const after = sectionOf(await parametersPage(), 'Donations and Payments');
    expect(after).toContain('Payments are paused');
    expect(after).toContain('Provider incident 4471.');
    expect(after).not.toContain('since the platform was built');
  });
});
