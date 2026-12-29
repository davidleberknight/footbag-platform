/**
 * The administrator's event record: finding any event, correcting what its
 * organizers cannot (any field, the sanction once it has opened, a division
 * with confirmed entries, the description), and canceling the event or one
 * registration with the organizer's own notices.
 *
 * The contract: only an administrator reaches it. Every correction takes
 * an optional reason, required when it revokes the sanction, clears the
 * description or removes a division that has entries. It previews without
 * writing, refusing there what the write would refuse, writes nothing when
 * nothing changes, records each changed value before and after against the
 * administrator, and emails the event's current organizers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { isoDaysFromNow } from '../fixtures/clock';
import {
  createMemberAtTier,
  completeOnboarding,
  createTestSessionJwt,
  insertMember,
  insertEvent,
  insertEventOrganizer,
  insertDiscipline,
  insertRegistration,
  insertRegistrationDisciplineSelection,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4982');

let createApp: Awaited<ReturnType<typeof importApp>>;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string, admin = false): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, ...(admin ? { role: 'admin' as const } : {}) })}`;
}

function makeMember(id: string): string {
  return withDb((db) => {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier: 'tier1',
      memberOverrides: { display_name: `Member ${id}`, login_email: `${id}@example.com` },
    });
    completeOnboarding(db, id);
    return id;
  });
}

function makeAdmin(id: string): string {
  return withDb((db) => {
    insertMember(db, { id, slug: id.replace(/-/g, '_'), display_name: `Admin ${id}`, login_email: `${id}@example.com`, is_admin: 1 });
    return id;
  });
}

interface SeededEvent { id: string; record: string; singles: string }

function seedEvent(o: {
  title?: string; description?: string; status?: 'reg_open' | 'draft'; sanctioned?: boolean; startInDays?: number;
} = {}): SeededEvent {
  return withDb((db) => {
    const start = isoDaysFromNow(o.startInDays ?? 40).slice(0, 10);
    const id = insertEvent(db, {
      title: o.title ?? `Admin Test ${Math.random().toString(36).slice(2, 8)}`,
      description: o.description ?? 'A friendly jam.',
      status: o.status ?? 'reg_open',
      start_date: start,
      end_date: start,
      city: 'Boulder',
      country: 'United States',
      ...(o.sanctioned ? { sanction_status: 'approved' } : {}),
    });
    insertEventOrganizer(db, id, olive);
    const singles = insertDiscipline(db, id, { name: 'Open Singles Footbag Net', discipline_category: 'net', game_id: 'game_footbag_net', team_type: 'singles', gender_eligibility: 'open', division_class: 'open', sort_order: 1 });
    return { id, record: `/admin/events/${id}`, singles };
  });
}

function register(ev: SeededEvent, memberId: string): string {
  return withDb((db) => {
    const reg = insertRegistration(db, ev.id, memberId, { status: 'confirmed' });
    insertRegistrationDisciplineSelection(db, reg, ev.singles);
    return reg;
  });
}

function adminPost(path: string, body: Record<string, string>) {
  return request(createApp()).post(path).set('Cookie', cookieFor(adam, true)).type('form').send(body);
}

function one<T>(sql: string, ...params: unknown[]): T {
  return withDb((db) => db.prepare(sql).get(...params) as T);
}

function count(sql: string, ...params: unknown[]): number {
  return one<{ c: number }>(sql, ...params).c;
}

function mailTo(template: string, memberId: string): number {
  return count('SELECT COUNT(*) c FROM outbox_emails WHERE template_key = ? AND recipient_member_id = ?', template, memberId);
}

const NOTE_HEADING = "Administrator's note:";

/** The correction emails the organizer was sent about one event, each found by its act's audit row. */
function correctionMail(eventId: string): string[] {
  return withDb((db) => (db.prepare(
    `SELECT o.body_text FROM outbox_emails o
      WHERE o.template_key = 'event_record_corrected' AND o.recipient_member_id = ?
        AND EXISTS (SELECT 1 FROM audit_entries a WHERE a.entity_id = ? AND o.idempotency_key = o.template_key || ':' || a.id || ':' || o.recipient_member_id)`,
  ).all(olive, eventId) as Array<{ body_text: string }>).map((r) => r.body_text));
}

function auditReasons(eventId: string, action: string): Array<string | null> {
  return withDb((db) => (db.prepare(
    'SELECT reason_text FROM audit_entries WHERE entity_id = ? AND action_type = ?',
  ).all(eventId, action) as Array<{ reason_text: string | null }>).map((r) => r.reason_text));
}

/** What a refused correction must leave alone: the event, and every audit and outbox row. */
function written(eventId: string): unknown {
  return {
    event: one('SELECT * FROM events WHERE id = ?', eventId),
    audits: count('SELECT COUNT(*) c FROM audit_entries'),
    mail: count('SELECT COUNT(*) c FROM outbox_emails'),
  };
}

/** The details form as the record page posts it, from the event's current values. */
function detailsBody(o: Partial<Record<string, string>> = {}): Record<string, string> {
  const start = isoDaysFromNow(40).slice(0, 10);
  return {
    title: 'Placeholder', description: 'A friendly jam.', start_date: start, end_date: start,
    city: 'Boulder', region: '', country: 'United States', registration_deadline: '',
    tshirt_size_collected: '0', attendee_registration_open: '0', competitor_fee: '', spectator_fee: '',
    sanction_state: 'none', reason: 'Organizer asked by email',
    ...o,
  };
}

let olive: string;
let ada: string;
let adam: string;
let ownSanctionRefusal: string;

beforeAll(async () => {
  createTestDb(dbPath).close();
  olive = makeMember('ar-olive');
  ada = makeMember('ar-ada');
  adam = makeAdmin('ar-adam');
  createApp = await importApp();
  ownSanctionRefusal = (await import('../../src/services/eventService')).SANCTION_SELF_CORRECT;
});

afterAll(() => cleanupTestDb(dbPath));

describe('reaching the record', () => {
  // Defect caught: a member who is not an administrator opens another
  // organizer's event record, or the lookup misses an event by its title.
  it('is for administrators only, and the lookup finds an event by part of its title', async () => {
    const ev = seedEvent({ title: 'Lookup Target Open' });
    const asMember = await request(createApp()).get(ev.record).set('Cookie', cookieFor(olive));
    expect(asMember.status).toBe(403);
    const found = await request(createApp()).get('/admin/events?q=Target%20Op').set('Cookie', cookieFor(adam, true));
    expect(found.status).toBe(200);
    expect(found.text).toContain(`href="${ev.record}"`);
    expect((await request(createApp()).get('/admin/events/no-such-event').set('Cookie', cookieFor(adam, true))).status).toBe(404);
  });
});

describe('how a refused correction reads', () => {
  // Defect caught: a refusal prints its one sentence twice in the same banner.
  it('says a missing reason once', async () => {
    const ev = seedEvent({ title: 'Said Once Open', sanctioned: true });
    const res = await adminPost(`${ev.record}/details`,
      detailsBody({ title: 'Said Once Open', sanction_state: 'none', reason: ' ' }));
    expect(res.status).toBe(422);
    const banner = res.text.match(/class="form-error-banner"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
    const sentences = banner.split('.').map((s) => s.trim()).filter(Boolean);
    expect(sentences.length).toBeGreaterThan(0);
    expect(new Set(sentences).size).toBe(sentences.length);
  });
});

describe('correcting the event', () => {
  // Defect caught: the preview writes, the confirm loses the before value or
  // the reason, the organizers are not told, or a no-op confirm records a
  // correction that did not happen.
  it('previews without writing, then records each changed value and emails the organizers', async () => {
    const ev = seedEvent({ title: 'Misspeled Cup' });
    const preview = await adminPost(`${ev.record}/details`, detailsBody({ title: 'Misspelled Cup' }));
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Misspeled Cup');
    expect(one<{ title: string }>('SELECT title FROM events WHERE id = ?', ev.id).title).toBe('Misspeled Cup');

    const done = await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Misspelled Cup' }));
    expect(done.status).toBe(303);
    expect(one<{ title: string }>('SELECT title FROM events WHERE id = ?', ev.id).title).toBe('Misspelled Cup');
    const audit = one<{ actor_type: string; actor_member_id: string; reason_text: string; metadata_json: string }>(
      "SELECT actor_type, actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.corrected'", ev.id);
    expect(audit.actor_type).toBe('admin');
    expect(audit.actor_member_id).toBe(adam);
    expect(audit.reason_text).toBe('Organizer asked by email');
    expect(JSON.parse(audit.metadata_json).changes).toEqual({ title: { before: 'Misspeled Cup', after: 'Misspelled Cup' } });
    expect(mailTo('event_record_corrected', olive)).toBe(1);

    await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Misspelled Cup' }));
    expect(count("SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ? AND action_type = 'event.corrected'", ev.id)).toBe(1);
    expect(mailTo('event_record_corrected', olive)).toBe(1);
  });

  // Defect caught: an ordinary correction is refused for want of a reason, its
  // preview or the organizers' email shows an empty one, or a blank is stored.
  it('corrects an ordinary detail with no reason, storing and mailing none', async () => {
    const ev = seedEvent({ title: 'No Reason Jam' });
    const body = detailsBody({ title: 'Renamed Jam', reason: '' });
    const preview = await adminPost(`${ev.record}/details`, body);
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Reason:');
    expect((await adminPost(`${ev.record}/details/confirm`, body)).status).toBe(303);
    expect(one<{ title: string }>('SELECT title FROM events WHERE id = ?', ev.id).title).toBe('Renamed Jam');
    expect(auditReasons(ev.id, 'event.corrected')).toEqual([null]);
    const mail = correctionMail(ev.id);
    expect(mail).toHaveLength(1);
    expect(mail.filter((m) => m.includes(NOTE_HEADING))).toEqual([]);
  });

  // Defect caught: an event loses its sanction and its organizers are never
  // told why, or the preview promises what the write then refuses.
  it('refuses to revoke the sanction with no reason, writing nothing', async () => {
    const ev = seedEvent({ title: 'Sanctioned Open', sanctioned: true });
    const body = detailsBody({ title: 'Sanctioned Open', sanction_state: 'none', reason: ' ' });
    const before = written(ev.id);
    expect((await adminPost(`${ev.record}/details`, body)).status).toBe(422);
    expect((await adminPost(`${ev.record}/details/confirm`, body)).status).toBe(422);
    expect(written(ev.id)).toEqual(before);

    // The same form with a reason lands, so the reason is what was missing.
    expect((await adminPost(`${ev.record}/details/confirm`, { ...body, reason: 'Insurance lapsed' })).status).toBe(303);
    expect(one('SELECT sanction_status FROM events WHERE id = ?', ev.id)).toEqual({ sanction_status: 'none' });
    expect(correctionMail(ev.id).filter((m) => m.includes(`${NOTE_HEADING}\nInsurance lapsed`))).toHaveLength(1);
  });

  // Defect caught: an organizer's description is taken away with no reason,
  // through whichever of the two forms can empty it.
  it('refuses to empty the description with no reason, by either form, writing nothing', async () => {
    const ev = seedEvent({ title: 'Described Open' });
    const emptied = detailsBody({ title: 'Described Open', description: '', reason: ' ' });
    const before = written(ev.id);
    for (const [path, body] of [
      ['details', emptied],
      ['details/confirm', emptied],
      ['description/clear', { reason: ' ' }],
      ['description/clear/confirm', { reason: ' ' }],
    ] as Array<[string, Record<string, string>]>) {
      expect((await adminPost(`${ev.record}/${path}`, body)).status, path).toBe(422);
    }
    expect(written(ev.id)).toEqual(before);
  });

  // Defect caught: marking attendance, or taking a mark back, is refused for
  // want of a reason, or stores or mails a blank one.
  it('marks attendance and takes the mark back with no reason, storing and mailing none', async () => {
    const ev = seedEvent({ startInDays: -1 });
    const reg = register(ev, ada);
    const path = `${ev.record}/registrations/${reg}/attendance`;
    const attendedAt = () => one<{ attended_at: string | null }>('SELECT attended_at FROM registrations WHERE id = ?', reg).attended_at;
    const preview = await adminPost(path, { attended: 'yes', reason: '' });
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Reason:');
    expect((await adminPost(`${path}/confirm`, { attended: 'yes', reason: '' })).status).toBe(303);
    expect(attendedAt()).not.toBeNull();
    expect(auditReasons(ev.id, 'event.attendance_corrected')).toEqual([null]);

    expect((await adminPost(`${path}/confirm`, { attended: 'no', reason: '' })).status).toBe(303);
    expect(attendedAt()).toBeNull();
    expect(auditReasons(ev.id, 'event.attendance_corrected')).toEqual([null, null]);
    const mail = correctionMail(ev.id);
    expect(mail).toHaveLength(2);
    expect(mail.filter((m) => m.includes(NOTE_HEADING))).toEqual([]);
  });

  // Defect caught: granting sanction to an open free event leaves its fee
  // unpayable, or the grant is not recorded as the sanction's change.
  it('grants sanction to an open free event and enables payment for its fee', async () => {
    const ev = seedEvent({ title: 'Grant Me Open' });
    await adminPost(`${ev.record}/details/confirm`, detailsBody({
      title: 'Grant Me Open', sanction_state: 'approved', competitor_fee: '25', reason: 'Board granted by vote',
    }));
    expect(one<{ sanction_status: string; payment_enabled: number; competitor_fee_cents: number }>(
      'SELECT sanction_status, payment_enabled, competitor_fee_cents FROM events WHERE id = ?', ev.id))
      .toEqual({ sanction_status: 'approved', payment_enabled: 1, competitor_fee_cents: 2500 });
  });

  // Defect caught: an administrator sanctions an event they organize, turning on
  // its online payments, or takes its sanction away, with nobody else deciding.
  it('refuses to let an administrator grant or revoke the sanction of an event they organize, writing nothing', async () => {
    const free = seedEvent({ title: 'Own Free Open' });
    const sanctioned = seedEvent({ title: 'Own Sanctioned Open', sanctioned: true });
    withDb((db) => {
      insertEventOrganizer(db, free.id, adam);
      insertEventOrganizer(db, sanctioned.id, adam);
    });
    for (const [ev, body] of [
      [free, detailsBody({ title: 'Own Free Open', sanction_state: 'approved', competitor_fee: '20' })],
      [sanctioned, detailsBody({ title: 'Own Sanctioned Open', sanction_state: 'none', reason: 'Insurance lapsed' })],
    ] as Array<[SeededEvent, Record<string, string>]>) {
      const before = written(ev.id);
      for (const step of ['details', 'details/confirm']) {
        const res = await adminPost(`${ev.record}/${step}`, body);
        expect(res.status, `${body.title} ${step}`).toBe(422);
        const banner = res.text.match(/class="form-error-banner"[^>]*>([\s\S]*?)<\/div>/)?.[1];
        expect(banner, `${body.title} ${step}`).toContain(ownSanctionRefusal);
      }
      expect(written(ev.id)).toEqual(before);

      // The same form lands once they no longer organize it, so that is what refused it.
      withDb((db) => db.prepare('DELETE FROM event_organizers WHERE event_id = ? AND member_id = ?').run(ev.id, adam));
      expect((await adminPost(`${ev.record}/details/confirm`, body)).status, body.title).toBe(303);
    }
  });

  // Defect caught: an administrator is shut out of every correction to an event
  // they organize, not only its sanction.
  it('lets an administrator correct the rest of a sanctioned event they organize', async () => {
    const ev = seedEvent({ title: 'Own Fee Open', sanctioned: true });
    withDb((db) => {
      insertEventOrganizer(db, ev.id, adam);
      db.prepare('UPDATE events SET competitor_fee_cents = 2000, payment_enabled = 1 WHERE id = ?').run(ev.id);
    });
    const body = detailsBody({ title: 'Own Fee Cup', sanction_state: 'approved', competitor_fee: '30' });
    expect((await adminPost(`${ev.record}/details`, body)).status).toBe(200);
    expect((await adminPost(`${ev.record}/details/confirm`, body)).status).toBe(303);
    expect(one('SELECT title, sanction_status, payment_enabled, competitor_fee_cents FROM events WHERE id = ?', ev.id))
      .toEqual({ title: 'Own Fee Cup', sanction_status: 'approved', payment_enabled: 1, competitor_fee_cents: 3000 });
  });

  // Defect caught: an administrator cannot put right the fee of an event
  // already sanctioned, which its organizers cannot change; or the correction
  // loses the sanction, stops payment, or leaves the organizers untold.
  it('corrects the fee of a sanctioned event, keeping its sanction and its payment', async () => {
    const ev = seedEvent({ title: 'Wrong Fee Open', sanctioned: true });
    withDb((db) => db.prepare('UPDATE events SET competitor_fee_cents = 2000, payment_enabled = 1 WHERE id = ?').run(ev.id));
    const mailBefore = correctionMail(ev.id).length;
    const body = detailsBody({ title: 'Wrong Fee Open', sanction_state: 'approved', competitor_fee: '35.50' });
    expect((await adminPost(`${ev.record}/details`, body)).status).toBe(200);
    expect((await adminPost(`${ev.record}/details/confirm`, body)).status).toBe(303);
    expect(one('SELECT sanction_status, payment_enabled, competitor_fee_cents FROM events WHERE id = ?', ev.id))
      .toEqual({ sanction_status: 'approved', payment_enabled: 1, competitor_fee_cents: 3550 });
    const audit = one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.corrected'", ev.id);
    expect(JSON.parse(audit.metadata_json).changes).toEqual({ competitor_fee_cents: { before: 2000, after: 3550 } });
    expect(correctionMail(ev.id)).toHaveLength(mailBefore + 1);
  });

  // Defect caught: a migrated event whose place is longer than a new one may be
  // can no longer be corrected at all, or a new place of any length is stored.
  it('refuses a longer new city or state, and leaves a longer stored one correctable', async () => {
    const ev = seedEvent({ title: 'Long Town Open' });
    const long = 'x'.repeat(120);
    withDb((db) => db.prepare('UPDATE events SET city = ?, region = ? WHERE id = ?').run(long, long, ev.id));
    const saved = await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Long Town Classic', city: long, region: long }));
    expect(saved.status).toBe(303);
    expect(one('SELECT title, city FROM events WHERE id = ?', ev.id)).toEqual({ title: 'Long Town Classic', city: long });
    for (const field of ['city', 'region']) {
      const refused = await adminPost(`${ev.record}/details/confirm`,
        detailsBody({ title: 'Long Town Classic', city: long, region: long, [field]: `${long}y` }));
      expect(refused.status, field).toBe(422);
    }
  });

  // Defect caught: the description clear leaves text on the event page, or
  // the organizers are not told it went.
  it('clears the description with a reason and tells the organizers', async () => {
    const ev = seedEvent({ description: 'Harmful words here' });
    expect((await adminPost(`${ev.record}/description/clear`, { reason: 'Abusive content' })).status).toBe(200);
    expect(one<{ description: string }>('SELECT description FROM events WHERE id = ?', ev.id).description).toBe('Harmful words here');
    await adminPost(`${ev.record}/description/clear/confirm`, { reason: 'Abusive content' });
    expect(one<{ description: string }>('SELECT description FROM events WHERE id = ?', ev.id).description).toBe('');
    const audit = one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.description_cleared'", ev.id);
    expect(JSON.parse(audit.metadata_json).changes.description).toEqual({ before: 'Harmful words here', after: '' });
    expect(mailTo('event_record_corrected', olive)).toBeGreaterThanOrEqual(1);
  });
});

describe('correcting divisions an organizer can no longer change', () => {
  // Defect caught: a division with a confirmed entry stays wrong forever, or
  // its correction drops the entries it holds.
  it('corrects the parts of a division with a confirmed entry and keeps the entry', async () => {
    const ev = seedEvent();
    const reg = register(ev, ada);
    expect((await request(createApp()).get(`${ev.record}/divisions/${ev.singles}`).set('Cookie', cookieFor(adam, true))).status).toBe(200);
    await adminPost(`${ev.record}/divisions/${ev.singles}/confirm`, {
      team_type: 'singles', gender: 'open', division_class: 'intermediate', offers_prize_money: '0', reason: 'Wrong class at creation',
    });
    expect(one<{ division_class: string; name: string }>('SELECT division_class, name FROM event_disciplines WHERE id = ?', ev.singles))
      .toEqual({ division_class: 'intermediate', name: 'Intermediate Singles Net' });
    expect(count('SELECT COUNT(*) c FROM registration_discipline_selections WHERE registration_id = ?', reg)).toBe(1);
  });

  // Defect caught: correcting a historical team contest forces it to singles
  // or doubles, so a three-player result is rewritten as an individual one,
  // or the team size is handed to a division that never had it.
  it('keeps the team entry size on a historical team division and gives it to no other', async () => {
    const { id, team } = withDb((db) => {
      const eventId = insertEvent(db, { title: 'Historical Team Worlds', status: 'completed', start_date: '1984-07-01', end_date: '1984-07-01' });
      const teamId = insertDiscipline(db, eventId, {
        name: "Women's Freestyle", game_id: 'game_routines', team_type: 'team', gender_eligibility: 'women',
        division_class: 'open', created_by: 'seed_loader',
      });
      return { id: eventId, team: teamId };
    });
    const record = `/admin/events/${id}`;
    const page = await request(createApp()).get(`${record}/divisions/${team}`).set('Cookie', cookieFor(adam, true));
    expect(page.status).toBe(200);
    expect(page.text).toContain('name="team_type" value="team" checked');
    await adminPost(`${record}/divisions/${team}/confirm`, {
      team_type: 'team', gender: 'open', division_class: 'open', offers_prize_money: '0', reason: 'Mixed team, not women only',
    });
    expect(one('SELECT team_type, gender_eligibility, name FROM event_disciplines WHERE id = ?', team))
      .toEqual({ team_type: 'team', gender_eligibility: 'open', name: 'Open Team Routines' });

    const ev = seedEvent();
    const singlesPage = await request(createApp()).get(`${ev.record}/divisions/${ev.singles}`).set('Cookie', cookieFor(adam, true));
    expect(singlesPage.text).not.toContain('name="team_type" value="team"');
    await adminPost(`${ev.record}/divisions/${ev.singles}/confirm`, {
      team_type: 'team', gender: 'open', division_class: 'open', offers_prize_money: '0', reason: 'Crafted team size',
    });
    expect(one('SELECT team_type FROM event_disciplines WHERE id = ?', ev.singles)).toEqual({ team_type: 'singles' });
  });

  // Defect caught: correcting a competition is refused for want of a reason, or
  // stores a blank one.
  it('corrects a division with no reason, storing none', async () => {
    const ev = seedEvent();
    const body = { team_type: 'singles', gender: 'open', division_class: 'intermediate', offers_prize_money: '0', reason: '' };
    const preview = await adminPost(`${ev.record}/divisions/${ev.singles}`, body);
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Reason:');
    expect((await adminPost(`${ev.record}/divisions/${ev.singles}/confirm`, body)).status).toBe(303);
    expect(one<{ division_class: string }>('SELECT division_class FROM event_disciplines WHERE id = ?', ev.singles).division_class)
      .toBe('intermediate');
    expect(one("SELECT reason_text FROM audit_entries WHERE entity_id = ? AND action_type = 'event.division_corrected'", ev.id))
      .toEqual({ reason_text: null });
    const mail = correctionMail(ev.id);
    expect(mail).toHaveLength(1);
    expect(mail.filter((m) => m.includes(NOTE_HEADING))).toEqual([]);
  });

  // Defect caught: members lose their entries and are never told why, or an
  // empty competition cannot be removed without inventing a reason.
  it('removes a division with no reason only while nobody has entered it', async () => {
    const entered = seedEvent();
    register(entered, ada);
    const mailBefore = count('SELECT COUNT(*) c FROM outbox_emails');
    const auditBefore = count('SELECT COUNT(*) c FROM audit_entries');
    const removal = `${entered.record}/divisions/${entered.singles}/remove`;
    expect((await adminPost(removal, { reason: ' ' })).status).toBe(422);
    expect((await adminPost(`${removal}/confirm`, { reason: ' ' })).status).toBe(422);
    expect(count('SELECT COUNT(*) c FROM event_disciplines WHERE id = ?', entered.singles)).toBe(1);
    expect(count('SELECT COUNT(*) c FROM registration_discipline_selections WHERE discipline_id = ?', entered.singles)).toBe(1);
    expect(count('SELECT COUNT(*) c FROM outbox_emails')).toBe(mailBefore);
    expect(count('SELECT COUNT(*) c FROM audit_entries')).toBe(auditBefore);

    const empty = seedEvent();
    const preview = await adminPost(`${empty.record}/divisions/${empty.singles}/remove`, { reason: ' ' });
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Reason:');
    expect((await adminPost(`${empty.record}/divisions/${empty.singles}/remove/confirm`, { reason: ' ' })).status).toBe(303);
    expect(count('SELECT COUNT(*) c FROM event_disciplines WHERE id = ?', empty.singles)).toBe(0);
    expect(one("SELECT reason_text FROM audit_entries WHERE entity_id = ? AND action_type = 'event.division_corrected'", empty.id))
      .toEqual({ reason_text: null });
    const mail = correctionMail(empty.id);
    expect(mail).toHaveLength(1);
    expect(mail.filter((m) => m.includes(NOTE_HEADING))).toEqual([]);
  });

  // Defect caught: a competition its only entrant withdrew from cannot be
  // removed without a reason that nobody would be sent.
  it('removes a division whose only entry was withdrawn with no reason, telling the withdrawn member nothing', async () => {
    const ev = seedEvent();
    withDb((db) => {
      const reg = insertRegistration(db, ev.id, ada, {
        status: 'canceled', cancel_reason: 'Withdrawn by the member', canceled_at: isoDaysFromNow(-1),
      });
      insertRegistrationDisciplineSelection(db, reg, ev.singles);
    });
    const adaMailBefore = count('SELECT COUNT(*) c FROM outbox_emails WHERE recipient_member_id = ?', ada);
    const removal = `${ev.record}/divisions/${ev.singles}/remove`;
    expect((await adminPost(removal, { reason: '' })).status).toBe(200);
    expect((await adminPost(`${removal}/confirm`, { reason: '' })).status).toBe(303);
    expect(count('SELECT COUNT(*) c FROM event_disciplines WHERE id = ?', ev.singles)).toBe(0);
    expect(count('SELECT COUNT(*) c FROM outbox_emails WHERE recipient_member_id = ?', ada)).toBe(adaMailBefore);
    expect(correctionMail(ev.id)).toHaveLength(1);
  });

  // Defect caught: removing a division with confirmed entries leaves orphaned
  // entries, or the audit row does not name what was removed.
  it('removes a division with its entries and names each one in the audit row', async () => {
    const ev = seedEvent();
    const reg = register(ev, ada);
    await adminPost(`${ev.record}/divisions/${ev.singles}/remove/confirm`, { reason: 'Division canceled by the organizer' });
    expect(count('SELECT COUNT(*) c FROM event_disciplines WHERE id = ?', ev.singles)).toBe(0);
    expect(count('SELECT COUNT(*) c FROM registration_discipline_selections WHERE registration_id = ?', reg)).toBe(0);
    const audit = one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.division_corrected'", ev.id);
    expect(JSON.parse(audit.metadata_json).entries).toEqual([{ registration_id: reg, member_id: ada, status: 'confirmed' }]);
  });
});

describe('canceling as an administrator', () => {
  // Defect caught: an administrator cancels with no reason, or the
  // cancellation is recorded as the organizer's own, or registrants are not told.
  it('cancels the event with the reason, as the administrator, telling registrants and organizers', async () => {
    const ev = seedEvent();
    register(ev, ada);
    const noReason = await adminPost(`${ev.record}/cancel`, { reason: '' });
    expect(noReason.status).toBe(422);
    const step = await adminPost(`${ev.record}/cancel`, { reason: 'No organizer left to run it' });
    expect(step.status).toBe(200);
    expect(one<{ status: string }>('SELECT status FROM events WHERE id = ?', ev.id).status).toBe('reg_open');
    await adminPost(`${ev.record}/cancel`, { reason: 'No organizer left to run it', confirmed: '1' });
    expect(one<{ status: string; canceled_by_member_id: string }>('SELECT status, canceled_by_member_id FROM events WHERE id = ?', ev.id))
      .toEqual({ status: 'canceled', canceled_by_member_id: adam });
    expect(one<{ actor_type: string }>("SELECT actor_type FROM audit_entries WHERE entity_id = ? AND action_type = 'event.canceled'", ev.id).actor_type).toBe('admin');
    expect(mailTo('event_canceled', ada)).toBe(1);
    expect(mailTo('event_canceled', olive)).toBeGreaterThanOrEqual(1);
  });

  // Defect caught: an administrator's cancellation of a registration is not
  // recorded against them, or the member is not told.
  it('cancels one registration with the reason and emails the member', async () => {
    const ev = seedEvent();
    const reg = register(ev, ada);
    expect((await adminPost(`${ev.record}/registrations/${reg}/cancel`, { reason: ' ', confirmed: '1' })).status).toBe(422);
    expect(one<{ status: string }>('SELECT status FROM registrations WHERE id = ?', reg).status).toBe('confirmed');
    await adminPost(`${ev.record}/registrations/${reg}/cancel`, { reason: 'Duplicate registration', confirmed: '1' });
    expect(one<{ status: string; updated_by: string; cancel_reason: string }>(
      'SELECT status, updated_by, cancel_reason FROM registrations WHERE id = ?', reg))
      .toEqual({ status: 'canceled', updated_by: adam, cancel_reason: 'Duplicate registration' });
    expect(mailTo('event_registration_canceled', ada)).toBe(1);
  });

  // Defect caught: a registration that should never have stood stays on a
  // completed event for good; canceling it leaves an attendance mark nobody can
  // take off, strips the partner who did play, or opens the organizer's own
  // cancellation after the results.
  it('cancels a registration of a completed event, once any attendance mark is off, leaving the partner alone', async () => {
    const ev = seedEvent({ startInDays: -4 });
    const reg = register(ev, ada);
    const ben = makeMember('ar-ben');
    const { theirs, doubles } = withDb((db) => {
      const doubles = insertDiscipline(db, ev.id, { name: 'Open Doubles Footbag Net', discipline_category: 'net', team_type: 'doubles', sort_order: 2 });
      insertRegistrationDisciplineSelection(db, reg, doubles, { partner_member_id: ben });
      const theirs = insertRegistration(db, ev.id, ben, { status: 'confirmed' });
      insertRegistrationDisciplineSelection(db, theirs, doubles, { partner_member_id: ada });
      db.prepare("UPDATE events SET status = 'completed' WHERE id = ?").run(ev.id);
      db.prepare('UPDATE registrations SET attended_at = ? WHERE id = ?').run(isoDaysFromNow(-3), reg);
      return { theirs, doubles };
    });
    const statusOf = () => one<{ status: string }>('SELECT status FROM registrations WHERE id = ?', reg).status;
    const cancel = `${ev.record}/registrations/${reg}/cancel`;
    const record = await request(createApp()).get(ev.record).set('Cookie', cookieFor(adam, true));
    expect(record.text).toContain(`action="${cancel}"`);

    const before = written(ev.id);
    for (const confirmed of [{}, { confirmed: '1' }] as Array<Record<string, string>>) {
      const refused = await adminPost(cancel, { reason: 'Never came', ...confirmed });
      expect(refused.status).toBe(422);
      expect(refused.text).toContain('Member ar-ada is marked as attended');
    }
    expect([statusOf(), written(ev.id)]).toEqual(['confirmed', before]);

    await adminPost(`${ev.record}/registrations/${reg}/attendance/confirm`, { attended: 'no', reason: '' });
    const mailed = mailTo('event_registration_canceled', ada);
    expect((await adminPost(cancel, { reason: 'Never came' })).status).toBe(200);
    expect((await adminPost(cancel, { reason: 'Never came', confirmed: '1' })).status).toBe(303);
    expect(statusOf()).toBe('canceled');
    expect(mailTo('event_registration_canceled', ada)).toBe(mailed + 1);
    expect(one('SELECT partner_member_id FROM registration_discipline_selections WHERE registration_id = ? AND discipline_id = ?', theirs, doubles))
      .toEqual({ partner_member_id: ada });

    const tag = one<{ t: string }>('SELECT t.tag_normalized AS t FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?', ev.id).t.slice(1);
    await request(createApp()).post(`/events/${tag}/registrations/${theirs}/cancel`).set('Cookie', cookieFor(olive))
      .type('form').send({ reason: 'x', confirmed: '1' });
    expect(one<{ status: string }>('SELECT status FROM registrations WHERE id = ?', theirs).status).toBe('confirmed');
  });
});
