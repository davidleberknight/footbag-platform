/**
 * Admin platform-alarms page contract: the page lists recorded alarms newest
 * first with their severity, state and the reason the monitoring service gave,
 * and offers an acknowledge control on the ones nobody has taken. Acknowledging
 * records who did it, when, and their optional note, and appends one audit
 * entry. Acknowledgment is one-shot, so a resubmitted form cannot overwrite the
 * first administrator's name or note. Admin-only.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertSystemAlarmEvent,
  createTestSessionJwt,
} from '../fixtures/factories';
import { HOUR_MS, isoDaysFromNow, isoFromNow, isoHoursAgo } from '../fixtures/clock';

const { dbPath } = setTestEnv('4069');

const ADMIN_ID     = 'al_admin_100';
const ADMIN_SLUG   = 'al_admin_hundred';
const ADMIN2_ID    = 'al_admin_200';
const ADMIN2_SLUG  = 'al_admin_twohundred';
const MEMBER_ID    = 'al_member_100';
const MEMBER_SLUG  = 'al_member_hundred';

let createApp: Awaited<ReturnType<typeof importApp>>;

function cookieFor(memberId: string, role: 'admin' | 'member' = 'admin'): string {
  return `__Host-footbag_session=${createTestSessionJwt(role === 'admin' ? { memberId, role: 'admin' } : { memberId })}`;
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface AlarmRow {
  status: string;
  acknowledged_by_member_id: string | null;
  acknowledged_at: string | null;
  acknowledgment_note: string | null;
}

function alarmRow(id: string): AlarmRow {
  return withDb((db) => db.prepare(`
    SELECT status, acknowledged_by_member_id, acknowledged_at, acknowledgment_note
    FROM system_alarm_events WHERE id = ?
  `).get(id) as AlarmRow);
}

function acknowledgeAudits(): Array<{ actor_member_id: string | null; reason_text: string | null; entity_id: string }> {
  return withDb((db) => db.prepare(`
    SELECT actor_member_id, reason_text, entity_id
    FROM audit_entries WHERE action_type = 'alarm.acknowledged'
  `).all() as Array<{ actor_member_id: string | null; reason_text: string | null; entity_id: string }>);
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID,   slug: ADMIN_SLUG,   display_name: 'Alarm Admin',  real_name: 'Alarm Admin',  login_email: 'alarm-admin@example.com',  is_admin: 1 });
  insertMember(db, { id: ADMIN2_ID,  slug: ADMIN2_SLUG,  display_name: 'Second Admin', real_name: 'Second Admin', login_email: 'alarm-admin2@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID,  slug: MEMBER_SLUG,  display_name: 'Alarm Member', real_name: 'Alarm Member', login_email: 'alarm-member@example.com' });
  db.exec(`DROP TRIGGER IF EXISTS trg_audit_no_update; DROP TRIGGER IF EXISTS trg_audit_no_delete;`);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => {
    db.prepare('DELETE FROM system_alarm_events').run();
    db.prepare('DELETE FROM audit_entries').run();
  });
});

describe('GET /admin/alarms', () => {
  it('unauthenticated visitors are sent to log in', async () => {
    const res = await request(createApp()).get('/admin/alarms');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  it('a signed-in member who is not an administrator is refused', async () => {
    const res = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(MEMBER_ID, 'member'));
    expect(res.status).toBe(403);
  });

  it('says so plainly when nothing has been reported', async () => {
    const res = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(ADMIN_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain('No alarms in the last 30 days.');
  });

  it('lists an alarm with its severity, state and the reason given, and offers the acknowledge control', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, {
      alarm_type: 'footbag-prod-outbox-backlog',
      severity: 'critical',
      status: 'active',
      details_json: JSON.stringify({ reason: 'Threshold crossed: OutboxDepth > 100' }),
    }));
    const res = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(ADMIN_ID));
    expect(res.status).toBe(200);
    expect(res.text).toContain('Footbag prod outbox backlog');
    expect(res.text).toContain('Critical');
    expect(res.text).toContain('Active');
    expect(res.text).toContain('Threshold crossed: OutboxDepth &gt; 100');
    expect(res.text).toContain(`action="/admin/alarms/${id}/acknowledge"`);
  });

  // Defect caught: an administrator who has only the site sees a metric
  // threshold and no word of what the alarm means.
  it("shows the alarm's own explanation above the reason", async () => {
    const { systemAlarmService } = await import('../../src/services/systemAlarmService');
    systemAlarmService.processSnsMessage(JSON.stringify({
      Type: 'Notification',
      MessageId: 'al-described',
      Message: JSON.stringify({
        AlarmName: 'footbag-described',
        AlarmDescription: 'Mail is waiting & not going out.',
        NewStateValue: 'ALARM',
        NewStateReason: 'Threshold crossed: 51 datapoints',
        StateChangeTime: isoHoursAgo(1),
      }),
    }));
    const res = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(ADMIN_ID));
    const explanation = res.text.indexOf('Mail is waiting &amp; not going out.');
    expect(explanation).toBeGreaterThan(-1);
    expect(explanation).toBeLessThan(res.text.indexOf('Threshold crossed: 51 datapoints'));
  });

  it('offers no acknowledge control on an alarm that has already been taken or has cleared', async () => {
    const acked = withDb((db) => insertSystemAlarmEvent(db, {
      alarm_type: 'footbag-acked', status: 'acknowledged', raised_at: isoHoursAgo(5),
      acknowledged_by_member_id: ADMIN_ID,
      acknowledged_at: isoHoursAgo(4),
      acknowledgment_note: 'Raised with the mail provider.',
    }));
    const cleared = withDb((db) => insertSystemAlarmEvent(db, {
      alarm_type: 'footbag-cleared', status: 'cleared', raised_at: isoHoursAgo(5), cleared_at: isoHoursAgo(3),
    }));
    const res = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(ADMIN_ID));
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(`action="/admin/alarms/${acked}/acknowledge"`);
    expect(res.text).not.toContain(`action="/admin/alarms/${cleared}/acknowledge"`);
    expect(res.text).toContain('Acknowledged by Alarm Admin');
    expect(res.text).toContain('Raised with the mail provider.');
  });

  it('shows a one-off notice by its source, type, summary and region, and acknowledging it ends it without a clear', async () => {
    // An admin must be able to tell a security finding from a monitored alarm,
    // and acknowledge it, since nothing else will ever end it.
    const id = withDb((db) => insertSystemAlarmEvent(db, {
      alarm_type: 'notice: GuardDuty finding: Recon:EC2/PortProbeUnprotectedPort',
      details_json: JSON.stringify({
        kind: 'notice', noticeKey: 'guardduty:f-1', source: 'GuardDuty finding',
        type: 'Recon:EC2/PortProbeUnprotectedPort', reason: 'Unprotected port probed',
        region: 'us-west-2',
      }),
    }));
    const page = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(ADMIN_ID));
    expect(page.status).toBe(200);
    expect(page.text).toContain('GuardDuty finding: Recon:EC2/PortProbeUnprotectedPort');
    expect(page.text).toContain('Unprotected port probed');
    expect(page.text).toContain('us-west-2');
    expect(page.text).toContain(`action="/admin/alarms/${id}/acknowledge"`);

    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form').send({ note: 'Port closed' });
    expect(res.status).toBe(303);
    const row = withDb((db) => db.prepare(
      'SELECT status, cleared_at FROM system_alarm_events WHERE id = ?',
    ).get(id) as { status: string; cleared_at: string | null });
    expect(row).toEqual({ status: 'acknowledged', cleared_at: null });
  });
});

// Acknowledging is reachable only from a rendered row, so an active alarm that
// falls off the list is counted by the dashboard badge and cannot be acted on.
describe('which alarms the page shows, and in what order', () => {
  it('keeps an old active alarm at the top, ahead of a page of recent cleared ones, and pages the rest', async () => {
    const oldest = withDb((db) => insertSystemAlarmEvent(db, {
      alarm_type: 'footbag-oldest', status: 'active', raised_at: isoDaysFromNow(-200),
    }));
    withDb((db) => {
      for (let i = 0; i < 100; i += 1) {
        insertSystemAlarmEvent(db, {
          alarm_type: `footbag-filler-${i}`, status: 'cleared',
          raised_at: isoFromNow(-(i + 1) * HOUR_MS), cleared_at: isoFromNow(-i * HOUR_MS),
        });
      }
    });

    const first = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(ADMIN_ID));
    expect(first.status).toBe(200);
    expect(first.text).toContain(`action="/admin/alarms/${oldest}/acknowledge"`);
    expect(first.text.indexOf('Footbag oldest')).toBeLessThan(first.text.indexOf('Footbag filler 0'));
    expect(first.text).toContain('>Next</a>');
  });

  // Defect caught: a long-ago cleared alarm buries this month's, or a re-raised
  // alarm sorts by when it first fired while showing its latest time.
  it('shows cleared alarms from the last 30 days, latest raise first, and none older', async () => {
    withDb((db) => {
      insertSystemAlarmEvent(db, { alarm_type: 'footbag-month-old', status: 'cleared', raised_at: isoDaysFromNow(-40) });
      insertSystemAlarmEvent(db, { alarm_type: 'footbag-earlier', status: 'cleared', raised_at: isoDaysFromNow(-3) });
      insertSystemAlarmEvent(db, { alarm_type: 'footbag-later', status: 'cleared', raised_at: isoDaysFromNow(-1) });
    });
    const res = await request(createApp()).get('/admin/alarms').set('Cookie', cookieFor(ADMIN_ID));
    expect(res.text).not.toContain('Footbag month old');
    // ordering-is-the-contract: latest raise first.
    expect(res.text.indexOf('Footbag later')).toBeLessThan(res.text.indexOf('Footbag earlier'));
    expect(res.text.indexOf('Footbag earlier')).toBeGreaterThan(-1);
  });
});

describe('POST /admin/alarms/:id/acknowledge', () => {
  it('records who acknowledged it, when, and the note, and appends one audit entry', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-ack-me', status: 'active' }));

    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: 'Restarted the worker.' });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/alarms');

    const row = alarmRow(id);
    expect(row.status).toBe('acknowledged');
    expect(row.acknowledged_by_member_id).toBe(ADMIN_ID);
    expect(row.acknowledged_at).not.toBeNull();
    expect(row.acknowledgment_note).toBe('Restarted the worker.');

    const audits = acknowledgeAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0].actor_member_id).toBe(ADMIN_ID);
    expect(audits[0].entity_id).toBe(id);
    expect(audits[0].reason_text).toBe('Restarted the worker.');
  });

  // Defect caught: a note the platform cannot read sends the administrator to
  // a not-found page instead of back to the alarm with the reason, and the
  // alarm must stay untaken.
  it('returns a note that arrived damaged to its alarm form with the reason, leaving the alarm open', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-bad-note', status: 'active' }));
    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: 'Restarted � worker' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('could not be read');
    expect(res.text).toMatch(new RegExp(`id="alarm_note_${id}"[^>]*>Restarted � worker</textarea>`));
    expect(alarmRow(id).status).toBe('active');
    expect(acknowledgeAudits().filter((a) => a.entity_id === id)).toHaveLength(0);
  });

  it('accepts an acknowledgment with no note', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-no-note', status: 'active' }));
    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: '   ' });
    expect(res.status).toBe(303);
    const row = alarmRow(id);
    expect(row.status).toBe('acknowledged');
    expect(row.acknowledgment_note).toBeNull();
  });

  // Defect caught: the note carries markup, control characters or stacked
  // blank lines onto the alarm and into the permanent ledger as typed.
  it('records the note cleaned on the alarm and in the ledger', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-clean-note', status: 'active' }));
    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: 'First <i>para</i>\u009b Café\r\n\r\n\r\n\r\n\r\nSecond para' });
    expect(res.status).toBe(303);
    const cleaned = 'First para Café\n\nSecond para';
    expect(alarmRow(id).acknowledgment_note).toBe(cleaned);
    expect(acknowledgeAudits().map((a) => a.reason_text)).toEqual([cleaned]);
  });

  // Defect caught: the 500-character cut lands on the raw text, so markup the
  // cleaner would have removed eats into the note and what is stored is
  // truncated, or a note of markup alone is stored as an empty note.
  it('cuts the note to length after cleaning, and stores no note for markup alone', async () => {
    const long = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-long-note', status: 'active' }));
    const words = 'x'.repeat(450);
    expect((await request(createApp())
      .post(`/admin/alarms/${long}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: `${'<b></b>'.repeat(20)}${words}` })).status).toBe(303);
    expect(alarmRow(long).acknowledgment_note).toBe(words);

    const bare = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-markup-note', status: 'active' }));
    expect((await request(createApp())
      .post(`/admin/alarms/${bare}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: '<p> </p>' })).status).toBe(303);
    expect(alarmRow(bare).status).toBe('acknowledged');
    expect(alarmRow(bare).acknowledgment_note).toBeNull();
  });

  it("a second acknowledgment leaves the first administrator's name and note in place", async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-once', status: 'active' }));
    await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: 'First response.' });

    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN2_ID))
      .type('form')
      .send({ note: 'Second response.' });
    expect(res.status).toBe(303);

    const row = alarmRow(id);
    expect(row.acknowledged_by_member_id).toBe(ADMIN_ID);
    expect(row.acknowledgment_note).toBe('First response.');
    expect(acknowledgeAudits()).toHaveLength(1);
  });

  // The banner is the only thing the second administrator sees. Telling them the
  // alarm is theirs when the first administrator's name and note are what stand
  // sends them away believing an incident is handled by them.
  it('tells the second administrator plainly that nothing was changed', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-banner', status: 'active' }));
    await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: 'First response.' });

    const second = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN2_ID))
      .type('form')
      .send({ note: 'Second response.' });
    const flashCookie = ((second.headers['set-cookie'] as unknown as string[]) ?? [])
      .map((c) => c.split(';')[0])
      .join('; ');
    const page = await request(createApp())
      .get('/admin/alarms')
      .set('Cookie', [cookieFor(ADMIN2_ID), flashCookie].filter(Boolean).join('; '));

    expect(page.text).toContain('That alarm was already handled. Nothing was changed.');
    expect(page.text).not.toContain('Alarm acknowledged.');
    // Nothing changed and nothing was refused, so it reads informational. The
    // red refusal treatment would tell the second administrator their
    // acknowledgment had failed when it had simply arrived after somebody
    // else's.
    expect(page.text).toContain('<p class="form-notice" role="status">That alarm was already handled.');
    expect(page.text).not.toContain('form-error-banner');
  });

  it('an unknown alarm id is not found, and writes nothing', async () => {
    const res = await request(createApp())
      .post('/admin/alarms/alarm_does_not_exist/acknowledge')
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: 'anything' });
    expect(res.status).toBe(404);
    expect(acknowledgeAudits()).toHaveLength(0);
  });

  it('a signed-in member who is not an administrator cannot acknowledge', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-guarded', status: 'active' }));
    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(MEMBER_ID, 'member'))
      .type('form')
      .send({ note: 'let me in' });
    expect(res.status).toBe(403);
    expect(alarmRow(id).status).toBe('active');
    expect(acknowledgeAudits()).toHaveLength(0);
  });

  it('an oversized note is stored truncated rather than rejected, so the acknowledgment still lands', async () => {
    const id = withDb((db) => insertSystemAlarmEvent(db, { alarm_type: 'footbag-longnote', status: 'active' }));
    const res = await request(createApp())
      .post(`/admin/alarms/${id}/acknowledge`)
      .set('Cookie', cookieFor(ADMIN_ID))
      .type('form')
      .send({ note: 'x'.repeat(2000) });
    expect(res.status).toBe(303);
    const row = alarmRow(id);
    expect(row.status).toBe('acknowledged');
    expect(row.acknowledgment_note).toHaveLength(500);
  });
});
