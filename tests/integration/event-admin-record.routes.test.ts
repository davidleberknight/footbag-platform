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
 * administrator, and emails the event's current organizers. A refused form
 * comes back as it was submitted.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { flashCookieOf } from '../fixtures/flashCookie';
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
  insertClub,
  insertLegacyClubCandidate,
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
  /** False for an event with no organizer, as every imported one is. */
  organized?: boolean;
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
    if (o.organized !== false) insertEventOrganizer(db, id, olive);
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
    expect(JSON.parse(audit.metadata_json).entries).toEqual([
      { registration_id: reg, member_id: ada, status: 'confirmed', partner_member_id: null, enters_as_amateur: 0 },
    ]);
  });

  // Defect caught: a removed competition cannot be put back as it was, because
  // the log does not say who was entered with whom or as an Amateur.
  it('records the partner and the Amateur choice of each entry a removal takes', async () => {
    const ev = seedEvent();
    const { doubles, regs } = withDb((db) => {
      const doubles = insertDiscipline(db, ev.id, {
        name: 'Open Doubles Net', discipline_category: 'net', game_id: 'game_footbag_net', team_type: 'doubles',
        gender_eligibility: 'open', division_class: 'open', offers_prize_money: 1, sort_order: 2,
      });
      const enter = (member: string, partner: string, amateur: 0 | 1) => {
        const reg = insertRegistration(db, ev.id, member, { status: 'confirmed' });
        insertRegistrationDisciplineSelection(db, reg, doubles, { partner_member_id: partner, enters_as_amateur: amateur });
        return reg;
      };
      return { doubles, regs: [enter(ada, olive, 1), enter(olive, ada, 0)] };
    });
    expect((await adminPost(`${ev.record}/divisions/${doubles}/remove/confirm`, { reason: 'Entered twice' })).status).toBe(303);
    const { entries } = divisionAudit(ev.id);
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(expect.arrayContaining([
      { registration_id: regs[0], member_id: ada, status: 'confirmed', partner_member_id: olive, enters_as_amateur: 1 },
      { registration_id: regs[1], member_id: olive, status: 'confirmed', partner_member_id: ada, enters_as_amateur: 0 },
    ]));
  });
});

describe('what the page says about emailing the organizers', () => {
  /** The sentences of some HTML that say the event's organizers are emailed. */
  const mailClaims = (html: string): string[] => html.replace(/<[^>]*>/g, '.').split(/[.?!]/)
    .filter((s) => /\borganizers\b/.test(s) && /email|notif/i.test(s));
  const main = (html: string): string => /<main[\s\S]*<\/main>/.exec(html)?.[0] ?? '';
  const landed = async (res: { headers: Record<string, string> }): Promise<string> => {
    const page = await request(createApp()).get(res.headers.location)
      .set('Cookie', [cookieFor(adam, true), flashCookieOf(res as never)].filter(Boolean).join('; '));
    return /class="form-success-banner"[^>]*>([\s\S]*?)<\/div>/.exec(page.text)?.[1] ?? '';
  };
  const organizerMail = () => count(
    "SELECT COUNT(*) c FROM outbox_emails WHERE template_key IN ('event_record_corrected', 'event_canceled')");

  interface Act { name: string; preview: string; confirm: string; body: Record<string, string>; confirmBody?: Record<string, string> }
  function acts(ev: SeededEvent, reg: string): Act[] {
    const twoStep = (name: string, path: string, body: Record<string, string>): Act => (
      { name, preview: `${ev.record}/${path}`, confirm: `${ev.record}/${path}/confirm`, body });
    const start = isoDaysFromNow(-1).slice(0, 10);
    const division = `divisions/${ev.singles}`;
    const cancel = { reason: 'Nobody left to run it' };
    return [
      twoStep('details', 'details', detailsBody({ title: 'Told Or Not', city: 'Denver', start_date: start, end_date: start })),
      twoStep('clear description', 'description/clear', { reason: 'Abusive content' }),
      twoStep('mark attended', `registrations/${reg}/attendance`, { attended: 'yes', reason: '' }),
      twoStep('remove the mark', `registrations/${reg}/attendance`, { attended: 'no', reason: '' }),
      twoStep('correct competition', division,
        { team_type: 'singles', gender: 'open', division_class: 'novice', offers_prize_money: '0', reason: '' }),
      twoStep('remove competition', `${division}/remove`, { reason: 'Never held' }),
      { name: 'cancel', preview: `${ev.record}/cancel`, confirm: `${ev.record}/cancel`, body: cancel, confirmBody: { ...cancel, confirmed: '1' } },
    ];
  }

  async function run(organized: boolean) {
    const ev = seedEvent({ startInDays: -1, organized });
    const reg = register(ev, makeMember(organized ? 'ar-told' : 'ar-untold'));
    const record = await request(createApp()).get(ev.record).set('Cookie', cookieFor(adam, true));
    expect(record.status).toBe(200);
    const seen = [];
    for (const act of acts(ev, reg)) {
      const preview = await adminPost(act.preview, act.body);
      expect(preview.status, act.name).toBe(200);
      const mailBefore = organizerMail();
      const saved = await adminPost(act.confirm, act.confirmBody ?? act.body);
      expect(saved.status, act.name).toBe(303);
      const mailed = organizerMail() - mailBefore;
      const message = await landed(saved);
      expect(message, act.name).not.toBe('');
      seen.push({ name: act.name, mailed, previewClaims: mailClaims(main(preview.text)).length, savedClaims: mailClaims(message).length });
    }
    return { recordClaims: mailClaims(main(record.text)).length, seen };
  }
  const names = ['details', 'clear description', 'mark attended', 'remove the mark', 'correct competition', 'remove competition', 'cancel'];

  // Defect caught: an administrator correcting an event nobody organizes reads
  // that its organizers were told, and tells nobody themselves.
  it('claims it nowhere for an event with no organizer: record page, previews and saved messages', async () => {
    // The registrant's own cancellation notice is the one email sent.
    expect(await run(false)).toEqual({
      recordClaims: 0,
      seen: names.map((name) => ({ name, mailed: name === 'cancel' ? 1 : 0, previewClaims: 0, savedClaims: 0 })),
    });
  });

  // Defect caught: an administrator is no longer told that the organizers of an
  // event were emailed about what was done to it.
  it('says it everywhere for an event with an organizer, who is emailed', async () => {
    expect(await run(true)).toEqual({
      recordClaims: 3,
      seen: names.map((name) => ({ name, mailed: name === 'cancel' ? 2 : 1, previewClaims: 1, savedClaims: 1 })),
    });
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

/** The value of the checked radio of one name, or null when none is. */
function checkedValue(html: string, name: string): string | null {
  return new RegExp(`name="${name}" value="([^"]*)" checked`).exec(html)?.[1] ?? null;
}

/** The value of the selected option of one select, or null when none is. */
function selectedValue(html: string, id: string): string | null {
  const select = new RegExp(`<select id="${id}"[\\s\\S]*?</select>`).exec(html)?.[0] ?? '';
  return /<option value="([^"]*)"\s+selected/.exec(select)?.[1] ?? null;
}

function fieldValue(html: string, id: string): string | null {
  const input = new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
  return /value="([^"]*)"/.exec(input)?.[1] ?? null;
}

/** The last correction of a competition of the event, as its audit row holds it. */
function divisionAudit(eventId: string): { changes: Record<string, unknown>; [k: string]: unknown } {
  return JSON.parse(one<{ metadata_json: string }>(
    "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.division_corrected'", eventId).metadata_json);
}

describe('correcting an imported competition', () => {
  function pastEvent(o: Parameters<typeof insertDiscipline>[2], neighbour?: Parameters<typeof insertDiscipline>[2]) {
    return withDb((db) => {
      const id = insertEvent(db, { status: 'completed', start_date: '1999-07-01', end_date: '1999-07-01' });
      const division = insertDiscipline(db, id, { created_by: 'seed_loader', ...o });
      if (neighbour) insertDiscipline(db, id, { created_by: 'seed_loader', ...neighbour });
      return { id, division, form: `/admin/events/${id}/divisions/${division}` };
    });
  }
  const getForm = (path: string) => request(createApp()).get(path).set('Cookie', cookieFor(adam, true));
  const stored = (id: string) => one(
    'SELECT name, team_type, gender_eligibility, division_class, offers_prize_money FROM event_disciplines WHERE id = ?', id);

  // Defect caught: a consecutives or X-Square competition, whose sport is the
  // family the old data recorded, can never be corrected: the form asks for a
  // sport it has no field for.
  it('corrects a competition filed under the old consecutives and X-Square family', async () => {
    const ev = pastEvent({
      name: 'Open Singles Consecutive Kicks', discipline_category: 'sideline', custom_game_name: 'Consecutive Kicks',
      gender_eligibility: 'open', division_class: 'open',
    });
    const body = { team_type: 'singles', gender: 'women', division_class: 'open', offers_prize_money: '0', reason: '' };
    expect((await adminPost(ev.form, body)).status).toBe(200);
    expect((await adminPost(`${ev.form}/confirm`, body)).status).toBe(303);
    expect(stored(ev.division)).toMatchObject({ name: "Open Women's Singles Consecutive Kicks", gender_eligibility: 'women' });
    expect(one('SELECT discipline_category c FROM event_disciplines WHERE id = ?', ev.division)).toEqual({ c: 'sideline' });
  });

  // Defect caught: adding prize money to an imported competition silently
  // rewrites the name it was held under, or is refused because the made-up
  // name belongs to its neighbour.
  it('keeps the original name, whatever its neighbours are called, until a part of the name changes', async () => {
    const net = { discipline_category: 'net', game_id: 'game_footbag_net', gender_eligibility: 'open', division_class: 'open' } as const;
    const ev = pastEvent({ ...net, name: 'Advanced Singles Net' }, { ...net, name: 'Open Singles Net' });
    const same = { team_type: 'singles', gender: 'open', division_class: 'open', offers_prize_money: '1', reason: '' };
    const preview = await adminPost(ev.form, same);
    expect(preview.status).toBe(200);
    expect(preview.text).not.toContain('Open Singles Net');
    expect((await adminPost(`${ev.form}/confirm`, same)).status).toBe(303);
    expect(stored(ev.division)).toMatchObject({ name: 'Advanced Singles Net', offers_prize_money: 1 });
    expect(divisionAudit(ev.id).changes).toEqual({ offers_prize_money: { before: 0, after: 1 } });

    // A change of class still names it from its parts.
    expect((await adminPost(`${ev.form}/confirm`, { ...same, division_class: 'novice' })).status).toBe(303);
    expect(stored(ev.division)).toMatchObject({ name: 'Novice Singles Net', division_class: 'novice' });
  });

  // Defect caught: an overall standing or a one-off contest offers a Correct
  // link that opens a not-found page, or saving it invents a class and a gender
  // the source never gave, or renames it.
  it('opens and saves a competition with no game, inventing nothing it does not state', async () => {
    const shapes = [
      { name: "Men's Overall", discipline_category: null, is_aggregate_standing: 1 as const },
      { name: "Net Score Keeper's Contest", discipline_category: 'net' },
    ];
    for (const shape of shapes) {
      const ev = pastEvent(shape);
      const page = await getForm(ev.form);
      expect(page.status, shape.name).toBe(200);
      expect([checkedValue(page.text, 'division_class'), checkedValue(page.text, 'gender'), checkedValue(page.text, 'team_type')], shape.name)
        .toEqual(['', '', 'singles']);

      const asRendered = { team_type: 'singles', gender: '', division_class: '', offers_prize_money: '1', reason: '' };
      expect((await adminPost(ev.form, asRendered)).status, shape.name).toBe(200);
      expect((await adminPost(`${ev.form}/confirm`, asRendered)).status, shape.name).toBe(303);
      expect(stored(ev.division), shape.name).toEqual({
        name: shape.name, team_type: 'singles', gender_eligibility: null, division_class: null, offers_prize_money: 1,
      });

      expect((await adminPost(`${ev.form}/confirm`, { ...asRendered, division_class: 'open' })).status, shape.name).toBe(303);
      expect(stored(ev.division), shape.name).toMatchObject({ name: shape.name, division_class: 'open' });
    }
  });

  // Defect caught: a class or gender on record can be blanked by a crafted form.
  it('refuses to empty a part the competition states', async () => {
    const ev = seedEvent();
    const form = `${ev.record}/divisions/${ev.singles}`;
    const page = await getForm(form);
    expect(page.text).not.toContain('name="division_class" value=""');
    expect(page.text).not.toContain('name="gender" value=""');
    const good = { team_type: 'singles', gender: 'open', division_class: 'open', offers_prize_money: '0', reason: '' };
    for (const blank of [{ division_class: '' }, { gender: '' }]) {
      expect((await adminPost(`${form}/confirm`, { ...good, ...blank })).status).toBe(422);
    }
    expect(stored(ev.singles)).toMatchObject({ gender_eligibility: 'open', division_class: 'open' });
  });
});

describe('correcting a competition people have entered', () => {
  function doublesEvent(prize: 0 | 1 = 0) {
    const ev = seedEvent();
    return withDb((db) => {
      const doubles = insertDiscipline(db, ev.id, {
        name: 'Open Doubles Net', discipline_category: 'net', game_id: 'game_footbag_net', team_type: 'doubles',
        gender_eligibility: 'open', division_class: 'open', offers_prize_money: prize, sort_order: 2,
      });
      const regs = [[ada, olive], [olive, ada]].map(([member, partner]) => {
        const reg = insertRegistration(db, ev.id, member, { status: 'confirmed' });
        insertRegistrationDisciplineSelection(db, reg, doubles, { partner_member_id: partner, enters_as_amateur: prize });
        return reg;
      });
      const tag = (db.prepare('SELECT t.tag_normalized AS t FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?')
        .get(ev.id) as { t: string }).t.slice(1);
      return { ...ev, doubles, regs, form: `${ev.record}/divisions/${doubles}`, page: `/events/${tag}` };
    });
  }
  const partners = (doubles: string) => withDb((db) => db.prepare(
    'SELECT partner_member_id p FROM registration_discipline_selections WHERE discipline_id = ?').all(doubles) as Array<{ p: string | null }>)
    .map((r) => r.p).sort();
  const own = async (page: string) => {
    const res = await request(createApp()).get(page).set('Cookie', cookieFor(ada));
    return /<div id="your-registration">[\s\S]*?<\/ul>/.exec(res.text)?.[0] ?? '';
  };

  // Defect caught: a competition corrected to singles still shows each entrant
  // with a partner, or the partners go with no record of who they were.
  it('takes the partners off when doubles becomes singles, recording each', async () => {
    const ev = doublesEvent();
    const body = { team_type: 'singles', gender: 'open', division_class: 'intermediate', offers_prize_money: '0', reason: '' };
    expect(await own(ev.page)).toContain('with Member ar-olive');

    const before = written(ev.id);
    const preview = await adminPost(ev.form, body);
    expect(preview.status).toBe(200);
    expect(preview.text).toContain('Partners named in entries');
    expect(written(ev.id)).toEqual(before);
    expect(partners(ev.doubles)).toEqual([ada, olive].sort());

    expect((await adminPost(`${ev.form}/confirm`, body)).status).toBe(303);
    expect(partners(ev.doubles)).toEqual([null, null]);
    expect(await own(ev.page)).toContain('Intermediate Singles Net');
    expect(await own(ev.page)).not.toContain('with Member ar-olive');
    const audit = divisionAudit(ev.id);
    expect(audit.changes.division_partners).toEqual({ before: 2, after: 0 });
    expect(new Set((audit.partners_cleared as object[]).map((p) => JSON.stringify(p)))).toEqual(new Set([
      JSON.stringify({ registration_id: ev.regs[0], member_id: ada, partner_member_id: olive }),
      JSON.stringify({ registration_id: ev.regs[1], member_id: olive, partner_member_id: ada }),
    ]));
  });

  // Defect caught: any correction of a doubles competition loses its pairs.
  it('keeps the partners while the competition stays doubles', async () => {
    const ev = doublesEvent();
    await adminPost(`${ev.form}/confirm`, { team_type: 'doubles', gender: 'open', division_class: 'novice', offers_prize_money: '0', reason: '' });
    expect(partners(ev.doubles)).toEqual([ada, olive].sort());
    expect(divisionAudit(ev.id).partners_cleared).toBeUndefined();
  });

  // Defect caught: an entrant still reads that they compete as an Amateur in a
  // competition that no longer offers prize money.
  it('stops calling an entrant an Amateur once prize money is taken off', async () => {
    const ev = doublesEvent(1);
    expect(await own(ev.page)).toContain('Amateur');
    expect((await adminPost(`${ev.form}/confirm`, {
      team_type: 'doubles', gender: 'open', division_class: 'open', offers_prize_money: '0', reason: '',
    })).status).toBe(303);
    const after = await own(ev.page);
    expect(after).toContain('Open Doubles Net');
    expect(after).not.toContain('Amateur');
  });
});

describe('a refused correction keeps what was typed', () => {
  // Defect caught: one wrong choice sends the administrator back to the event
  // with the form gone and every choice and the reason to make again.
  it('shows the competition form again with every choice and the reason', async () => {
    const ev = seedEvent();
    const form = `${ev.record}/divisions/${ev.singles}`;
    const refused = { team_type: 'singles', gender: 'mixed', division_class: 'novice', offers_prize_money: '1', reason: 'Entered "wrong"' };
    for (const path of [form, `${form}/confirm`]) {
      const before = written(ev.id);
      const page = await adminPost(path, refused);
      expect(page.status, path).toBe(422);
      expect(page.text).toContain(`action="${form}"`);
      expect(page.text).toContain('class="form-error-banner"');
      expect([checkedValue(page.text, 'team_type'), checkedValue(page.text, 'gender'), checkedValue(page.text, 'division_class')])
        .toEqual(['singles', 'mixed', 'novice']);
      expect(checkedValue(page.text, 'offers_prize_money')).toBe('1');
      expect(fieldValue(page.text, 'division_reason')).toBe('Entered &quot;wrong&quot;');
      expect(written(ev.id)).toEqual(before);
    }
    expect((await adminPost(form, { ...refused, team_type: 'doubles' })).status).toBe(200);
  });

  // Defect caught: a competition removed meanwhile answers with a broken page.
  it('answers on the event record when the competition has gone', async () => {
    const ev = seedEvent();
    const page = await adminPost(`${ev.record}/divisions/gone`, {
      team_type: 'singles', gender: 'open', division_class: 'open', offers_prize_money: '0', reason: '',
    });
    expect(page.status).toBe(422);
    expect(page.text).toContain('That competition is no longer on this event.');
  });

  // Defect caught: a mistyped fee puts the sanction choice back, so sending the
  // corrected form again grants or revokes nothing.
  it('keeps the sanction choice and the reason of a refused details form, and shows the form', async () => {
    const granting = seedEvent({ title: 'Grant Refused' });
    const revoking = seedEvent({ title: 'Revoke Refused', sanctioned: true });
    const cases = [
      { ev: granting, body: detailsBody({ title: 'Grant Refused', sanction_state: 'approved', competitor_fee: '2o', reason: 'Board said yes' }) },
      { ev: revoking, body: detailsBody({ title: 'Revoke Refused', sanction_state: 'none', reason: '' }) },
    ];
    for (const { ev, body } of cases) {
      const fresh = await request(createApp()).get(ev.record).set('Cookie', cookieFor(adam, true));
      expect(fresh.text).not.toMatch(/<details[^>]*\sopen/);
      const page = await adminPost(`${ev.record}/details`, body);
      expect(page.status).toBe(422);
      expect(selectedValue(page.text, 'sanction_state')).toBe(body.sanction_state);
      expect(fieldValue(page.text, 'details_reason') ?? '').toBe(body.reason);
      expect(fieldValue(page.text, 'competitor_fee')).toBe(body.competitor_fee);
      expect(page.text).toMatch(/<details[^>]*\sopen/);
    }
  });
});

describe('correcting the host club', () => {
  const hostOf = (id: string) => one('SELECT host_club_id club, host_legacy_club_candidate_id record FROM events WHERE id = ?', id);
  const recordPage = (ev: SeededEvent) => request(createApp()).get(ev.record).set('Cookie', cookieFor(adam, true));
  const publicPage = async (id: string) => {
    const tag = one<{ t: string }>('SELECT t.tag_normalized AS t FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?', id).t.slice(1);
    return (await request(createApp()).get(`/events/${tag}`)).text;
  };
  const changesOf = (id: string) => withDb((db) => (db.prepare(
    "SELECT metadata_json m FROM audit_entries WHERE entity_id = ? AND action_type = 'event.corrected'").all(id) as Array<{ m: string }>)
    .map((r) => JSON.parse(r.m).changes));

  // Defect caught: a wrong or missing host club, shown to every visitor, cannot
  // be put right by anybody, or the correction leaves no record of what it was.
  it('sets, changes and clears it, on the public page at once', async () => {
    const ev = seedEvent({ title: 'Hosted Open' });
    const [first, second] = withDb((db) => [
      insertClub(db, { name: 'Alpha Kickers', city: 'Austin' }), insertClub(db, { name: 'Beta Kickers', city: 'Boise', status: 'inactive' }),
    ]);
    const body = (host: string) => detailsBody({ title: 'Hosted Open', host_club: host, reason: '' });
    expect(selectedValue((await recordPage(ev)).text, 'host_club')).toBe('');

    const preview = await adminPost(`${ev.record}/details`, body(first));
    expect(preview.text).toContain('Alpha Kickers');
    expect(preview.text).toContain(`name="host_club" value="${first}"`);
    expect(hostOf(ev.id)).toEqual({ club: null, record: null });

    const steps: Array<[string, string | null, string | null]> = [[first, null, first], [second, first, second], ['', second, null]];
    for (const [posted, before, after] of steps) {
      expect((await adminPost(`${ev.record}/details/confirm`, body(posted))).status).toBe(303);
      expect(hostOf(ev.id)).toEqual({ club: after, record: null });
      expect(changesOf(ev.id)).toContainEqual({ host_club_id: { before, after } });
      expect(selectedValue((await recordPage(ev)).text, 'host_club')).toBe(posted);
      const page = await publicPage(ev.id);
      expect([page.includes('Alpha Kickers'), page.includes('Beta Kickers')]).toEqual([after === first, after === second]);
    }
    expect(correctionMail(ev.id)).toHaveLength(3);
  });

  // Defect caught: any id is stored as the host, or a host that has since been
  // archived blocks every other correction of its event.
  it('takes only a listed club, and keeps an archived one it already names', async () => {
    const ev = seedEvent({ title: 'Archived Host Open' });
    const [archived, other] = withDb((db) => {
      const a = insertClub(db, { name: 'Closed Kickers', status: 'archived' });
      db.prepare('UPDATE events SET host_club_id = ? WHERE id = ?').run(a, ev.id);
      return [a, insertClub(db, { name: 'Other Closed', status: 'archived' })];
    });
    expect(selectedValue((await recordPage(ev)).text, 'host_club')).toBe(archived);
    for (const bad of [other, 'no-such-club']) {
      const refused = await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Archived Host Open', host_club: bad }));
      expect(refused.status, bad).toBe(422);
    }
    expect((await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Archived Host Classic', host_club: archived }))).status).toBe(303);
    expect(hostOf(ev.id)).toEqual({ club: archived, record: null });
    expect(changesOf(ev.id)).toEqual([{ title: { before: 'Archived Host Open', after: 'Archived Host Classic' } }]);
  });

  // Defect caught: naming the club that hosted an imported event fails on the
  // old club record it carries, or another correction drops that record.
  it('replaces an old club record only when a club is chosen, keeping what it was', async () => {
    const ev = seedEvent({ title: 'Old Record Open' });
    const { club, record } = withDb((db) => {
      const r = insertLegacyClubCandidate(db, { display_name: 'Sole Purpose Old', classification: 'dormant' });
      db.prepare('UPDATE events SET host_legacy_club_candidate_id = ? WHERE id = ?').run(r, ev.id);
      return { club: insertClub(db, { name: 'Sole Purpose New' }), record: r };
    });
    expect((await recordPage(ev)).text).toContain('Sole Purpose Old');
    expect((await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Old Record Classic', host_club: '' }))).status).toBe(303);
    expect(hostOf(ev.id)).toEqual({ club: null, record });
    expect((await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Old Record Classic', host_club: club }))).status).toBe(303);
    expect(hostOf(ev.id)).toEqual({ club, record: null });
    expect(changesOf(ev.id)).toContainEqual({
      host_club_id: { before: null, after: club }, host_legacy_club_candidate_id: { before: record, after: null },
    });
  });

  // Defect caught: the history of a club, or of an old club record, says
  // nothing of the correction that made it an event's host or took it off.
  it('appears in the audit history of the club named and of the old record replaced', async () => {
    const ev = seedEvent({ title: 'Audited Host Open' });
    const { club, record } = withDb((db) => {
      const r = insertLegacyClubCandidate(db, { display_name: 'Audited Host Old', classification: 'dormant' });
      db.prepare('UPDATE events SET host_legacy_club_candidate_id = ? WHERE id = ?').run(r, ev.id);
      return { club: insertClub(db, { name: 'Audited Host New' }), record: r };
    });
    expect((await adminPost(`${ev.record}/details/confirm`, detailsBody({ title: 'Audited Host Open', host_club: club }))).status).toBe(303);
    const found = async (type: string, id: string) => (await request(createApp())
      .get(`/admin/audit-log?entityType=${type}&entityId=${id}`).set('Cookie', cookieFor(adam, true))).text.includes(ev.id);
    expect({ club: await found('club', club), record: await found('legacy_club_candidate', record) }).toEqual({ club: true, record: true });
  });
});

describe('what the lookup shows', () => {
  function lookup(q: string) {
    return request(createApp()).get(`/admin/events?q=${encodeURIComponent(q)}`).set('Cookie', cookieFor(adam, true));
  }
  const rowsOn = (html: string): number => html.split('class="search-box-result"').length - 1;

  it('says there are more only when more match than it lists', async () => {
    // Defect caught: an administrator searching a common word sees a full list
    // and concludes the event they want does not exist.
    const add = (n: number) => withDb((db) => {
      insertEvent(db, { title: `Crowded Lookup ${n}`, city: 'Boulder', country: 'United States' });
    });
    for (let n = 1; n <= 50; n += 1) add(n);
    const full = (await lookup('Crowded Lookup')).text;
    expect(rowsOn(full)).toBe(50);
    expect(full).not.toContain('More than 50');

    add(51);
    const over = (await lookup('Crowded Lookup')).text;
    expect(rowsOn(over)).toBe(50);
    expect(over).toContain('More than 50');
  });

  it('shows only the country of an event with no city', async () => {
    // Defect caught: an imported event with no city reads ", United States".
    withDb((db) => insertEvent(db, { title: 'Placeless Record Cup', city: '', country: 'United States' }));
    const page = (await lookup('Placeless Record')).text;
    expect(rowsOn(page)).toBe(1);
    expect(page).toContain('>United States<');
    expect(page).not.toContain(', United States');
  });
});

describe('an entry whose competitor has died', () => {
  it('opens and saves, and emails nobody who has died', async () => {
    // Defect caught: the record offers Edit Entry on a past event and the link
    // opens the not-found page; or the notice goes to a deceased member.
    const ev = seedEvent({ startInDays: -30 });
    const doubles = withDb((db) => {
      db.prepare("UPDATE events SET status = 'completed' WHERE id = ?").run(ev.id);
      return insertDiscipline(db, ev.id, { name: 'Intermediate Singles', discipline_category: 'net', team_type: 'singles', gender_eligibility: 'open', division_class: 'intermediate', sort_order: 2 });
    });
    const died = makeMember('ar-died');
    const living = makeMember('ar-living');
    const entries = { [died]: register(ev, died), [living]: register(ev, living) };
    withDb((db) => db.prepare('UPDATE members SET is_deceased = 1, deceased_at = ? WHERE id = ?').run(isoDaysFromNow(-1), died));

    const record = await request(createApp()).get(ev.record).set('Cookie', cookieFor(adam, true));
    for (const [memberId, reg] of Object.entries(entries)) {
      const edit = `${ev.record}/registrations/${reg}/edit`;
      expect(record.text).toContain(edit);
      const form = await request(createApp()).get(edit).set('Cookie', cookieFor(adam, true));
      expect(form.status).toBe(200);
      expect(form.text).toContain(`Member ${memberId}`);
      expect((await adminPost(`${edit}/confirm`, { division: doubles, reason: '' })).status).toBe(303);
      expect(one<{ discipline_id: string }>(
        'SELECT discipline_id FROM registration_discipline_selections WHERE registration_id = ?', reg,
      ).discipline_id).toBe(doubles);
    }
    expect(mailTo('event_registration_corrected', living)).toBe(1);
    expect(mailTo('event_registration_corrected', died)).toBe(0);
  });

  it("keeps the women's and mixed competitions already on it once their profile is erased", async () => {
    // Defect caught: erasing the profile clears the gender those competitions
    // are checked against, so no correction to the entry can be saved.
    const ev = seedEvent();
    const add = (name: string, team_type: string, gender_eligibility: string, sort_order: number) => withDb((db) => insertDiscipline(
      db, ev.id, { name, discipline_category: 'net', team_type, gender_eligibility, division_class: 'open', sort_order } as Parameters<typeof insertDiscipline>[2],
    ));
    const women = add("Women's Singles", 'singles', 'women', 2);
    const mixed = add('Mixed Doubles', 'doubles', 'mixed', 3);
    const otherWomen = add("Women's Routines", 'singles', 'women', 4);
    const erased = makeMember('ar-erased');
    const partner = makeMember('ar-erased-partner');
    const reg = register(ev, erased);
    withDb((db) => {
      insertRegistrationDisciplineSelection(db, reg, women);
      insertRegistrationDisciplineSelection(db, reg, mixed, { partner_member_id: partner });
      db.prepare('UPDATE members SET is_deceased = 1, deceased_at = ?, gender = NULL WHERE id = ?').run(isoDaysFromNow(-1), erased);
    });
    const save = (division: string[]) => request(createApp()).post(`${ev.record}/registrations/${reg}/edit/confirm`)
      .set('Cookie', cookieFor(adam, true)).type('form')
      .send({ division, partner_division: mixed, partner, reason: '' });
    const held = () => withDb((db) => db.prepare(
      'SELECT discipline_id, partner_member_id FROM registration_discipline_selections WHERE registration_id = ?',
    ).all(reg));

    // Leaving the open singles competition is the correction; the other two stay.
    expect((await save([women, mixed])).status).toBe(303);
    const kept = [{ discipline_id: women, partner_member_id: null }, { discipline_id: mixed, partner_member_id: partner }];
    expect(held()).toHaveLength(2);
    expect(held()).toEqual(expect.arrayContaining(kept));

    // A women's competition they were never in is still refused.
    expect((await save([women, mixed, otherWomen])).status).toBe(422);
    expect(held()).toHaveLength(2);
    expect(held()).toEqual(expect.arrayContaining(kept));
  });

  it("lets a women's or mixed partner be removed or replaced once their profile is erased", async () => {
    // Defect caught: a partner named in error stays on the entry for good; or
    // the check on the new partner is lost along with the erased gender.
    const ev = seedEvent();
    const add = (name: string, gender_eligibility: string, sort_order: number) => withDb((db) => insertDiscipline(
      db, ev.id, { name, discipline_category: 'net', team_type: 'doubles', gender_eligibility, division_class: 'open', sort_order } as Parameters<typeof insertDiscipline>[2],
    ));
    const women = add("Women's Doubles", 'women', 2);
    const mixed = add('Mixed Doubles', 'mixed', 3);
    const [erased, first, woman, man] = ['ar-gone', 'ar-gone-first', 'ar-gone-woman', 'ar-gone-man'].map(makeMember);
    const reg = register(ev, erased);
    withDb((db) => {
      insertRegistrationDisciplineSelection(db, reg, women, { partner_member_id: first });
      insertRegistrationDisciplineSelection(db, reg, mixed, { partner_member_id: man });
      const gender = db.prepare('UPDATE members SET gender = ? WHERE id = ?');
      for (const [id, value] of [[first, 'female'], [woman, 'female'], [man, 'male']]) gender.run(value, id);
      db.prepare('UPDATE members SET is_deceased = 1, deceased_at = ?, gender = NULL WHERE id = ?').run(isoDaysFromNow(-1), erased);
    });
    const save = async (womenPartner: string, mixedPartner: string) => (await request(createApp())
      .post(`${ev.record}/registrations/${reg}/edit/confirm`).set('Cookie', cookieFor(adam, true)).type('form')
      .send({ division: [women, mixed], partner_division: [women, mixed], partner: [womenPartner, mixedPartner], reason: '' })).status;
    const partnerIn = (division: string) => one<{ partner_member_id: string | null }>(
      'SELECT partner_member_id FROM registration_discipline_selections WHERE registration_id = ? AND discipline_id = ?', reg, division,
    ).partner_member_id;

    expect(await save(woman, '')).toBe(303);
    expect([partnerIn(women), partnerIn(mixed)]).toEqual([woman, null]);
    expect(await save(man, '')).toBe(422);
    expect(partnerIn(women)).toBe(woman);
  });

  it("is not found on the organizers' own page", async () => {
    // Defect caught: an organizer reaches the entry of a competitor who has
    // died, whom their participant list leaves out.
    const ev = seedEvent();
    const living = makeMember('ar-org-living');
    const died = makeMember('ar-org-died');
    const entries = [register(ev, living), register(ev, died)];
    withDb((db) => db.prepare('UPDATE members SET is_deceased = 1, deceased_at = ? WHERE id = ?').run(isoDaysFromNow(-1), died));
    const tag = one<{ t: string }>('SELECT t.tag_normalized AS t FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?', ev.id).t.slice(1);
    const answers: number[] = [];
    for (const reg of entries) {
      answers.push((await request(createApp()).get(`/events/${tag}/participants/${reg}/edit`).set('Cookie', cookieFor(olive))).status);
    }
    expect(answers).toEqual([200, 404]);
  });
});

describe('adding back a member who withdrew', () => {
  it('keeps the t-shirt size they gave, on the registration and in their email', async () => {
    // Defect caught: the size is erased with nothing said, so the organizers
    // order one shirt too few.
    const ev = seedEvent();
    const back = makeMember('ar-back');
    const reg = withDb((db) => {
      db.prepare('UPDATE events SET is_tshirt_size_collected = 1 WHERE id = ?').run(ev.id);
      return insertRegistration(db, ev.id, back, { status: 'canceled', canceled_at: isoDaysFromNow(-1), tshirt_size: 'L' });
    });
    const res = await adminPost(`${ev.record}/registrations/add/confirm`, { member_id: back, division: ev.singles, reason: '' });
    expect(res.status).toBe(303);
    expect(one('SELECT status, tshirt_size FROM registrations WHERE id = ?', reg)).toEqual({ status: 'confirmed', tshirt_size: 'L' });
    expect(one<{ body_text: string }>(
      "SELECT body_text FROM outbox_emails WHERE template_key = 'event_registration_added' AND recipient_member_id = ?", back,
    ).body_text).toContain('T-shirt size: L');
  });
});
