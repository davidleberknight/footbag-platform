/**
 * Correcting an event's registrations at the event: the organizers' Add
 * Entrant and Edit Entry, and an administrator's same corrections on any
 * event.
 *
 * The contract: the participant list groups the confirmed entries by
 * division with a count and an Edit Entry link per entry. Corrections are
 * open from the start of registration, for each division until that division
 * has results, whatever the deadline or the online-registration switch says;
 * an entry in a division with results stays as it was. Add Entrant registers
 * a member chosen from the member search, confirmed at once and never sent to
 * checkout; Edit Entry changes divisions, doubles partners and whether the
 * fee was paid at the event. A partner an entry stops naming keeps their own
 * entry naming nobody, flagged on the list and held by the results upload
 * until corrected or accepted. Each save writes one audit row and one email to the
 * member, and the same form submitted twice changes nothing more. Only the
 * event's organizers reach the organizer pages; an administrator previews
 * before anything is written, and may give a reason.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import { isoDaysFromNow } from '../fixtures/clock';
import { spendMemberSearchAllowance, retryAfterIsAWait } from '../fixtures/memberSearchLimit';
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
  insertResultsUpload,
  insertResultEntry,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4997');

let createApp: Awaited<ReturnType<typeof importApp>>;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string, admin = false): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, ...(admin ? { role: 'admin' as const } : {}) })}`;
}

function makeMember(id: string, name: string): string {
  return withDb((db) => {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier: 'tier1',
      memberOverrides: { display_name: name, login_email: `${id}@example.com` },
    });
    completeOnboarding(db, id);
    return id;
  });
}

const day = (iso: string): string => iso.slice(0, 10);

interface SeededEvent { id: string; base: string; record: string; singles: string; doubles: string }

function seedEvent(o: {
  startInDays?: number; deadlineInDays?: number | null; paused?: boolean; fee?: boolean;
} = {}): SeededEvent {
  return withDb((db) => {
    const start = day(isoDaysFromNow(o.startInDays ?? 30));
    const id = insertEvent(db, {
      title: `Corrections Test ${Math.random().toString(36).slice(2, 8)}`,
      status: 'reg_open',
      start_date: start,
      end_date: start,
      registration_deadline: o.deadlineInDays === undefined || o.deadlineInDays === null ? null : day(isoDaysFromNow(o.deadlineInDays)),
      registration_status: o.paused ? 'closed' : 'open',
      ...(o.fee ? { competitor_fee_cents: 2500, payment_enabled: 1, sanction_status: 'approved' } : {}),
    });
    insertEventOrganizer(db, id, olive);
    const singles = insertDiscipline(db, id, { name: 'Open Singles Footbag Net', discipline_category: 'net', team_type: 'singles', gender_eligibility: 'open', division_class: 'open', sort_order: 1 });
    const doubles = insertDiscipline(db, id, { name: 'Open Doubles Footbag Net', discipline_category: 'net', team_type: 'doubles', gender_eligibility: 'open', division_class: 'open', sort_order: 2 });
    const tag = (db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { tag_normalized: string }).tag_normalized;
    return { id, base: `/events/${tag.slice(1)}`, record: `/admin/events/${id}`, singles, doubles };
  });
}

function enter(ev: SeededEvent, memberId: string, division: string, partner: string | null = null): string {
  return withDb((db) => {
    const reg = insertRegistration(db, ev.id, memberId, { status: 'confirmed' });
    insertRegistrationDisciplineSelection(db, reg, division, { partner_member_id: partner });
    return reg;
  });
}

// A division's results as an upload leaves them: the entry, and the event completed.
function publish(ev: SeededEvent, division: string): void {
  withDb((db) => {
    insertResultEntry(db, ev.id, insertResultsUpload(db, ev.id, olive), division);
    db.prepare("UPDATE events SET status = 'completed' WHERE id = ?").run(ev.id);
  });
}

// What a browser would send from the entry form as it was rendered: every
// enabled hidden field and every ticked, enabled box.
function renderedFields(html: string): Record<string, string[]> {
  const form = html.match(/<form [^>]*id="participant-(?:add|edit)-form"[\s\S]*?<\/form>/)?.[0] ?? '';
  const fields: Record<string, string[]> = {};
  for (const [tag] of form.matchAll(/<input [^>]*>/g)) {
    const attr = (name: string) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1];
    const isBox = attr('type') === 'checkbox';
    if (/ disabled/.test(tag) || (isBox && !/ checked/.test(tag))) continue;
    const name = attr('name');
    if (name) (fields[name] ??= []).push(attr('value') ?? '');
  }
  return fields;
}

function post(memberId: string, path: string, body: Record<string, string | string[]> = {}, admin = false) {
  return request(createApp()).post(path).set('Cookie', cookieFor(memberId, admin)).type('form').send(body);
}

function get(memberId: string, path: string, admin = false) {
  return request(createApp()).get(path).set('Cookie', cookieFor(memberId, admin));
}

function landedOn(memberId: string, res: { headers: Record<string, string> }) {
  return request(createApp()).get(res.headers.location)
    .set('Cookie', [cookieFor(memberId), flashCookieOf(res as never)].filter(Boolean).join('; '));
}

function one<T>(sql: string, ...params: unknown[]): T {
  return withDb((db) => db.prepare(sql).get(...params) as T);
}

function count(sql: string, ...params: unknown[]): number {
  return one<{ c: number }>(sql, ...params).c;
}

function audits(eventId: string, action: string): number {
  return count('SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ? AND action_type = ?', eventId, action);
}

// The notices one event's acts sent a member: each is keyed on the act's audit
// row, so a member entered in several events is counted per event.
function mailTo(template: string, memberId: string, eventId: string): number {
  return count(
    `SELECT COUNT(*) c FROM outbox_emails o
      WHERE o.template_key = ? AND o.recipient_member_id = ?
        AND EXISTS (SELECT 1 FROM audit_entries a WHERE a.entity_id = ? AND o.idempotency_key = o.template_key || ':' || a.id || ':' || o.recipient_member_id)`,
    template, memberId, eventId,
  );
}

// The one notice an event's act sent a member, by the same act-keyed match.
function mailBody(template: string, memberId: string, eventId: string): string {
  return one<{ body_text: string }>(
    `SELECT o.body_text FROM outbox_emails o
      WHERE o.template_key = ? AND o.recipient_member_id = ?
        AND EXISTS (SELECT 1 FROM audit_entries a WHERE a.entity_id = ? AND o.idempotency_key = o.template_key || ':' || a.id || ':' || o.recipient_member_id)`,
    template, memberId, eventId,
  ).body_text;
}

function registrationOf(eventId: string, memberId: string) {
  return one<{ id: string; status: string; payment_id: string | null; created_by: string; paid_at_event_at: string | null; paid_at_event_marked_by_member_id: string | null } | undefined>(
    'SELECT id, status, payment_id, created_by, paid_at_event_at, paid_at_event_marked_by_member_id FROM registrations WHERE event_id = ? AND member_id = ?',
    eventId, memberId,
  );
}

function entriesOf(registrationId: string): Array<{ discipline_id: string; partner_member_id: string | null }> {
  return withDb((db) => db.prepare(
    'SELECT discipline_id, partner_member_id FROM registration_discipline_selections WHERE registration_id = ? ORDER BY discipline_id',
  ).all(registrationId) as Array<{ discipline_id: string; partner_member_id: string | null }>);
}

// A competition that offers prize money, where an entrant may play as an Amateur.
function prizeDivision(ev: SeededEvent, name = 'Open Singles Routines', sort_order = 3): string {
  return withDb((db) => insertDiscipline(db, ev.id, {
    name, discipline_category: 'freestyle', team_type: 'singles',
    gender_eligibility: 'open', division_class: 'open', offers_prize_money: 1, sort_order,
  }));
}

/** The divisions a registration enters as an Amateur. */
function amateursOf(registrationId: string): string[] {
  return withDb((db) => db.prepare(
    'SELECT discipline_id FROM registration_discipline_selections WHERE registration_id = ? AND enters_as_amateur = 1 ORDER BY discipline_id',
  ).all(registrationId) as Array<{ discipline_id: string }>).map((r) => r.discipline_id);
}

// The rows a correction may write, counted together so a repeat that writes
// any of them shows.
function writes(eventId: string): string {
  return JSON.stringify([
    count('SELECT COUNT(*) c FROM registrations WHERE event_id = ?', eventId),
    count('SELECT COUNT(*) c FROM registration_discipline_selections s JOIN registrations r ON r.id = s.registration_id WHERE r.event_id = ?', eventId),
    count('SELECT COUNT(*) c FROM audit_entries WHERE entity_id = ?', eventId),
    count("SELECT COUNT(*) c FROM outbox_emails WHERE template_key LIKE 'event_registration_%'"),
    count('SELECT COUNT(*) c FROM payments'),
  ]);
}

let olive = '';
let otto = '';
let ada = '';
let bo = '';
let cy = '';
let dee = '';
let hush = '';  // turned member search off
let adam = '';

beforeAll(async () => {
  createTestDb(dbPath);
  olive = makeMember('corr-olive', 'Olive Organizer');
  otto = makeMember('corr-otto', 'Otto Organizer');
  ada = makeMember('corr-ada', 'Ada Walkup');
  bo = makeMember('corr-bo', 'Bo Partner');
  cy = makeMember('corr-cy', 'Cy Swap');
  dee = makeMember('corr-dee', 'Dee Outsider');
  hush = makeMember('corr-hush', 'Hush Unlisted');
  withDb((db) => db.prepare('UPDATE members SET searchable = 0 WHERE id = ?').run(hush));
  adam = withDb((db) => insertMember(db, {
    id: 'corr-adam', slug: 'corr_adam', display_name: 'Adam Admin', login_email: 'corr-adam@example.com', is_admin: 1,
  }));
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the participant list, grouped by division', () => {
  it('groups confirmed entries by division with a count, flags a partnerless doubles entry, and links each entry to its edit page', async () => {
    // Defect caught: the organizer cannot see who is entered in each division
    // or how many, a doubles entry with no partner looks complete until the
    // results upload fails, or an entry has no way to its edit page.
    const ev = seedEvent();
    const adaReg = enter(ev, ada, ev.singles);
    const boReg = enter(ev, bo, ev.singles);
    const cyReg = enter(ev, cy, ev.doubles);
    withDb((db) => insertRegistration(db, ev.id, dee, { status: 'pending' }));
    const res = await get(olive, `${ev.base}/participants`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Open Singles Footbag Net: 2 Confirmed');
    expect(res.text).toContain('Open Doubles Footbag Net: 1 Confirmed');
    for (const reg of [adaReg, boReg, cyReg]) {
      expect(res.text, reg).toContain(`href="${ev.base}/participants/${reg}/edit"`);
    }
    const doublesRow = res.text.slice(res.text.indexOf(`data-registration-id="${cyReg}"`));
    expect(doublesRow.slice(0, doublesRow.indexOf('</tr>'))).toContain('data-no-partner');
    const singlesRow = res.text.slice(res.text.indexOf(`data-registration-id="${adaReg}"`));
    expect(singlesRow.slice(0, singlesRow.indexOf('</tr>'))).not.toContain('data-no-partner');
    expect(res.text).toContain(`href="${ev.base}/participants/add"`);
  });
});

describe('Add Entrant', () => {
  it('registers a walk-up after the deadline and while online registration is paused, confirmed with no checkout', async () => {
    // Defect caught: the deadline or the pause that stops members registering
    // themselves also stops the organizer adding a walk-up at the table, or the
    // walk-up is left pending or sent to a checkout.
    const ev = seedEvent({ deadlineInDays: -1, paused: true });
    const form = await get(olive, `${ev.base}/participants/add`);
    expect(form.status).toBe(200);
    expect(form.text).toContain(`action="${ev.base}/participants/add"`);
    expect(form.text).toContain('name="pick_q"');
    const res = await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles });
    expect(res.status).toBe(303);
    const reg = registrationOf(ev.id, ada)!;
    expect(reg).toMatchObject({ status: 'confirmed', payment_id: null, created_by: olive });
    expect(res.headers.location).toBe(`${ev.base}/participants?entry=${reg.id}`);
    expect(entriesOf(reg.id)).toEqual([{ discipline_id: ev.singles, partner_member_id: null }]);
    expect(count('SELECT COUNT(*) c FROM payments WHERE member_id = ?', ada)).toBe(0);
    const audit = one<{ actor_member_id: string; actor_type: string; metadata_json: string }>(
      "SELECT actor_member_id, actor_type, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_added'", ev.id,
    );
    expect(audit).toMatchObject({ actor_member_id: olive, actor_type: 'member' });
    expect(JSON.parse(audit.metadata_json)).toMatchObject({ registration_id: reg.id, member_id: ada, after: { division_ids: [ev.singles] } });
    expect(mailTo('event_registration_added', ada, ev.id)).toBe(1);
    // The list it lands on shows the entry, with an Edit Entry link beside the notice.
    const landed = await landedOn(olive, res);
    expect(landed.text).toContain(`data-registration-id="${reg.id}"`);
    expect(landed.text.match(new RegExp(`href="${ev.base}/participants/${reg.id}/edit"`, 'g'))?.length).toBe(2);
  });

  it('draws the form again on a picker step and writes nothing, offering the member to choose', async () => {
    // Defect caught: a member search or a Choose saves a half-made entry, or
    // the search never offers the member the organizer is looking for.
    const ev = seedEvent();
    const before = writes(ev.id);
    const searched = await post(olive, `${ev.base}/participants/add`, { pick: 'search:entrant', pick_q: 'Ada Walk', member_id: '' });
    expect(searched.status).toBe(200);
    expect(searched.text).toContain(`value="choose:entrant:${ada}"`);
    const chosen = await post(olive, `${ev.base}/participants/add`, { pick: `choose:entrant:${ada}`, member_id: '' });
    expect(chosen.status).toBe(200);
    expect(chosen.text).toContain(`name="member_id" value="${ada}"`);
    // A partner chosen on Add Entrant can be changed; Remove belongs to Edit Entry.
    const partnered = await post(olive, `${ev.base}/participants/add`, {
      member_id: ada, partner_division: ev.doubles, partner: '', pick: `choose:partner-${ev.doubles}:${bo}`,
    });
    expect(partnered.text).toContain(`name="partner" value="${bo}"`);
    expect(partnered.text).not.toContain(`value="remove:partner-${ev.doubles}"`);
    expect(writes(ev.id)).toBe(before);
    // The form as rendered, with a division ticked, then saves.
    const saved = await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles });
    expect(saved.status).toBe(303);
    expect(registrationOf(ev.id, ada)?.status).toBe('confirmed');
  });

  it('reports the first outcome on a repeat, and another organizer\'s identical add as already held, writing nothing more', async () => {
    // Defect caught: a double click registers twice, emails twice or audits
    // twice, or a co-organizer's identical add is told it caused the change.
    const ev = seedEvent();
    withDb((db) => insertEventOrganizer(db, ev.id, otto));
    const body = { member_id: ada, division: ev.singles };
    const first = await post(olive, `${ev.base}/participants/add`, body);
    const after = writes(ev.id);
    const again = await post(olive, `${ev.base}/participants/add`, body);
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe(first.headers.location);
    expect(flashValueOf(again)).toBe(flashValueOf(first));
    expect(writes(ev.id)).toBe(after);
    const other = await post(otto, `${ev.base}/participants/add`, body);
    expect(other.status).toBe(303);
    expect(flashValueOf(other)).toContain(':i:');
    expect(writes(ev.id)).toBe(after);
  });

  it('refuses a member already registered with different entries, pointing at their entry', async () => {
    // Defect caught: a member is registered twice, or their entry silently
    // replaced, instead of the organizer being sent to edit it.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.singles);
    const before = writes(ev.id);
    const res = await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.doubles });
    expect(res.status).toBe(422);
    expect(res.text).toContain(`href="${ev.base}/participants/${reg}/edit"`);
    expect(writes(ev.id)).toBe(before);
  });

  it('records a walk-up as an Amateur, in prize-money competitions only, and says so in their email', async () => {
    // Defect caught: a walk-up cannot be entered as an Amateur, so the results
    // show them as eligible for prize money; or the choice lands on a
    // competition that offers none.
    const ev = seedEvent();
    const prize = prizeDivision(ev);
    const path = `${ev.base}/participants/add`;
    const boxes = [...(await get(olive, path)).text.matchAll(/name="amateur" value="([^"]*)"( checked)?/g)];
    expect(boxes.map((m) => [m[1], m[2]])).toEqual([[prize, undefined]]);
    const res = await post(olive, path, { member_id: ada, division: [prize, ev.singles], amateur: [prize, ev.singles] });
    expect(res.status).toBe(303);
    expect(amateursOf(registrationOf(ev.id, ada)!.id)).toEqual([prize]);
    expect(mailBody('event_registration_added', ada, ev.id)).toContain('Open Singles Routines, as an Amateur');
  });

  it('records in the log which competitions a walk-up entered as an Amateur', async () => {
    // Defect caught: a walk-up disputes a prize, and the log cannot say whether
    // the organizer entered them as an Amateur.
    const ev = seedEvent();
    const [as, not] = [prizeDivision(ev, 'Open Singles Routines', 3), prizeDivision(ev, 'Open Singles Circle Contest', 4)];
    expect((await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: [as, not], amateur: as })).status).toBe(303);
    const { after } = JSON.parse(one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_added'", ev.id,
    ).metadata_json) as { after: { division_ids: string[]; amateur_division_ids: string[] } };
    expect([...after.division_ids].sort()).toEqual([as, not].sort());
    expect(after.amateur_division_ids).toEqual([as]);
  });

  // The sentence and the link of the refusal above the form.
  function refusalOf(html: string): { text: string; href: string | null } {
    const banner = html.slice(html.indexOf('form-error-banner')).split('</div>')[0];
    return { text: banner, href: banner.match(/<a href="([^"]*)"/)?.[1] ?? null };
  }

  it.each([
    ['a Spectator', { status: 'confirmed', registration_type: 'attendee_supporter' }, 'Spectator'],
    ['awaiting payment', { status: 'pending' }, 'awaiting payment'],
  ] as const)('sends whoever adds a member already registered as %s to where that registration is canceled, then adds them', async (_what, held, says) => {
    // Defect caught: the refusal tells the organizer to edit an entry that
    // does not exist and links to a page that is not found, so a spectator who
    // decides to compete cannot be entered.
    for (const asAdmin of [false, true]) {
      const ev = seedEvent();
      const reg = withDb((db) => insertRegistration(db, ev.id, ada, held));
      const before = writes(ev.id);
      const [who, add, cancel, place] = asAdmin
        ? [adam, `${ev.record}/registrations/add`, `${ev.record}/registrations/${reg}/cancel`, ev.record]
        : [olive, `${ev.base}/participants/add`, `${ev.base}/registrations/${reg}/cancel`, `${ev.base}/participants`];
      const res = await post(who, add, { member_id: ada, division: ev.singles }, asAdmin);
      expect(res.status, who).toBe(422);
      const refusal = refusalOf(res.text);
      expect(refusal.text, who).toContain('Ada Walkup');
      expect(refusal.text, who).toContain(says);
      expect(refusal.href, who).toBe(place);
      expect(writes(ev.id), who).toBe(before);
      // The page it names holds the cancellation, and the member can then be added.
      expect((await get(who, place, asAdmin)).text, who).toContain(`action="${cancel}"`);
      expect((await post(who, cancel, { reason: 'Now competing', confirmed: '1' }, asAdmin)).status, who).toBe(303);
      const added = await post(who, asAdmin ? `${add}/confirm` : add, { member_id: ada, division: ev.singles }, asAdmin);
      expect(added.status, who).toBe(303);
      expect(registrationOf(ev.id, ada)?.status, who).toBe('confirmed');
    }
  });

  it('once the event has results, gives an organizer no link and an administrator the record to cancel it on', async () => {
    // Defect caught: the organizer is sent to cancel a registration on an
    // event that refuses them, or the administrator, who can, is told nobody can.
    for (const held of [{ status: 'confirmed', registration_type: 'attendee_supporter' }, { status: 'pending' }] as const) {
      const ev = seedEvent({ startInDays: -1 });
      withDb((db) => insertRegistration(db, ev.id, ada, held));
      publish(ev, ev.doubles);
      for (const [who, add, asAdmin, link] of [
        [olive, `${ev.base}/participants/add`, false, null], [adam, `${ev.record}/registrations/add`, true, ev.record],
      ] as const) {
        const res = await post(who, add, { member_id: ada, division: ev.singles }, asAdmin);
        expect(res.status, who).toBe(422);
        const refusal = refusalOf(res.text);
        expect(refusal.text, who).toContain('Ada Walkup');
        expect(refusal.href, who).toBe(link);
      }
    }
  });

  it('is refused once every division has results, and the list stops offering it', async () => {
    // Defect caught: an entry is added or changed after results were recorded
    // against the registrations, so the two no longer agree.
    const ev = seedEvent();
    const reg = enter(ev, bo, ev.singles);
    publish(ev, ev.singles);
    publish(ev, ev.doubles);
    const before = writes(ev.id);
    const res = await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles });
    expect(res.status).toBe(303);
    expect(flashValueOf(res)).toContain(':n:');
    expect((await get(olive, `${ev.base}/participants/add`)).status).toBe(303);
    expect((await get(olive, `${ev.base}/participants/${reg}/edit`)).status).toBe(303);
    const edit = await post(olive, `${ev.base}/participants/${reg}/edit`, { division: ev.doubles });
    expect(edit.status).toBe(303);
    expect(flashValueOf(edit)).toContain(':n:');
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.singles, partner_member_id: null }]);
    expect(writes(ev.id)).toBe(before);
    const list = await get(olive, `${ev.base}/participants`);
    expect(list.text).not.toContain(`href="${ev.base}/participants/add"`);
    expect(list.text).not.toContain(`/participants/${reg}/edit`);
  });

  it('answers not-found to a member who does not organize the event', async () => {
    // Defect caught: any signed-in member can add entrants to, or read the
    // entries of, an event they do not run.
    const ev = seedEvent();
    const reg = enter(ev, bo, ev.singles);
    expect((await get(dee, `${ev.base}/participants/add`)).status).toBe(404);
    expect((await post(dee, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles })).status).toBe(404);
    expect((await get(dee, `${ev.base}/participants/${reg}/edit`)).status).toBe(404);
    expect((await post(dee, `${ev.base}/participants/${reg}/edit`, { division: ev.doubles })).status).toBe(404);
    expect(registrationOf(ev.id, ada)).toBeUndefined();
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.singles, partner_member_id: null }]);
  });
});

describe('Paid at the event', () => {
  it('records a fee collected at the table with no payment and no checkout, and shows it on the list', async () => {
    // Defect caught: an organizer-added entrant on a paid event is sent to
    // online checkout or charged, or the cash they paid is not recorded.
    const ev = seedEvent({ fee: true });
    const form = await get(olive, `${ev.base}/participants/add`);
    expect(form.text).toContain('name="paid_at_event"');
    const res = await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles, paid_at_event: ['0', '1'] });
    expect(res.status).toBe(303);
    expect(res.headers.location).toContain(`${ev.base}/participants`);
    const reg = registrationOf(ev.id, ada)!;
    expect(reg).toMatchObject({ status: 'confirmed', payment_id: null, paid_at_event_marked_by_member_id: olive });
    expect(reg.paid_at_event_at).not.toBeNull();
    expect(count('SELECT COUNT(*) c FROM payments WHERE member_id = ?', ada)).toBe(0);
    const list = await get(olive, `${ev.base}/participants`);
    const row = list.text.slice(list.text.indexOf(`data-registration-id="${reg.id}"`));
    expect(row.slice(0, row.indexOf('</tr>'))).toContain('Paid at the event');
  });

  it('shows an entrant added unpaid on a paid event as not paid, everywhere organizers read payment', async () => {
    // Defect caught: an organizer sees "No fee" for a walk-up who owes the
    // entry fee and has not paid it, on the list, the export or the sheet.
    const ev = seedEvent({ fee: true });
    await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles, paid_at_event: '0' });
    const reg = registrationOf(ev.id, ada)!;
    const list = await get(olive, `${ev.base}/participants`);
    const row = list.text.slice(list.text.indexOf(`data-registration-id="${reg.id}"`));
    expect(row.slice(0, row.indexOf('</tr>'))).toContain('Not paid');
    expect(row.slice(0, row.indexOf('</tr>'))).not.toContain('No fee');
    const csv = await get(olive, `${ev.base}/participants.csv`);
    const line = csv.text.split('\n').find((l) => l.includes('Ada Walkup')) ?? '';
    expect(line).toContain('Not paid');
    // The same entrant on a free event owes nothing.
    const free = seedEvent();
    const freeReg = enter(free, ada, free.singles);
    const freeList = await get(olive, `${free.base}/participants`);
    const freeRow = freeList.text.slice(freeList.text.indexOf(`data-registration-id="${freeReg}"`));
    expect(freeRow.slice(0, freeRow.indexOf('</tr>'))).toContain('No fee');
  });

  it('is not offered on a free event, and a posted mark is ignored there', async () => {
    // Defect caught: a free event's form asks about a fee nobody owes, or a
    // crafted post records a fee on an event that charges none.
    const ev = seedEvent();
    expect((await get(olive, `${ev.base}/participants/add`)).text).not.toContain('name="paid_at_event"');
    await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles, paid_at_event: '1' });
    expect(registrationOf(ev.id, ada)?.paid_at_event_at).toBeNull();
  });

  it('keeps a mark already recorded when a free event\'s entry is edited without the box', async () => {
    // Defect caught: editing an entry on a form that offers no Paid at the
    // event box silently erases a mark recorded on the registration.
    const ev = seedEvent();
    const reg = withDb((db) => {
      const id = insertRegistration(db, ev.id, ada, { status: 'confirmed', paid_at_event_at: isoDaysFromNow(-1), paid_at_event_marked_by_member_id: olive });
      insertRegistrationDisciplineSelection(db, id, ev.singles);
      return id;
    });
    expect((await post(olive, `${ev.base}/participants/${reg}/edit`, { division: ev.doubles })).status).toBe(303);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: null }]);
    expect(registrationOf(ev.id, ada)?.paid_at_event_at).not.toBeNull();
  });

  it('records the mark on an existing entry when that is the only change', async () => {
    // Defect caught: ticking Paid at the event on an entry whose divisions
    // stay the same is read as nothing to change and is never saved.
    const ev = seedEvent({ fee: true });
    const reg = enter(ev, ada, ev.singles);
    const res = await post(olive, `${ev.base}/participants/${reg}/edit`, { division: ev.singles, paid_at_event: ['0', '1'] });
    expect(res.status).toBe(303);
    expect(registrationOf(ev.id, ada)).toMatchObject({ paid_at_event_marked_by_member_id: olive, payment_id: null });
    expect(audits(ev.id, 'event.registration_corrected')).toBe(1);
  });

  it('clears a stale mark when a member whose registration was canceled is added again unpaid', async () => {
    // Defect caught: a member re-added on their old canceled row shows as
    // paid at the event from a mark that belonged to the canceled registration.
    const ev = seedEvent({ fee: true });
    const old = withDb((db) => insertRegistration(db, ev.id, ada, {
      status: 'canceled', cancel_reason: 'Withdrawn by the member', canceled_at: isoDaysFromNow(-2),
      paid_at_event_at: isoDaysFromNow(-3), paid_at_event_marked_by_member_id: olive,
    }));
    const res = await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles, paid_at_event: '0' });
    expect(res.status).toBe(303);
    expect(registrationOf(ev.id, ada)).toMatchObject({ id: old, status: 'confirmed', paid_at_event_at: null });
  });

  it('records the entry an added-back member had withdrawn, which the new one replaces', async () => {
    // Defect caught: the old divisions and partner are deleted from the row the
    // member comes back on, and nothing on record says what they were.
    const ev = seedEvent({ fee: true });
    const old = enter(ev, ada, ev.doubles, bo);
    withDb((db) => db.prepare(`
      UPDATE registrations SET status = 'canceled', canceled_at = ?, cancel_reason = 'Withdrawn by the member',
        paid_at_event_at = ?, paid_at_event_marked_by_member_id = ? WHERE id = ?`).run(isoDaysFromNow(-2), isoDaysFromNow(-3), olive, old));
    expect((await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles, paid_at_event: '0' })).status).toBe(303);
    expect((await post(olive, `${ev.base}/participants/add`, { member_id: cy, division: ev.singles, paid_at_event: '0' })).status).toBe(303);

    const added = (memberId: string) => JSON.parse(one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_added' AND json_extract(metadata_json, '$.member_id') = ?",
      ev.id, memberId).metadata_json) as { before: unknown; after: unknown };
    const fresh = { division_ids: [ev.singles], partners: { [ev.singles]: null }, amateur_division_ids: [], paid_at_event: false };
    expect(added(ada)).toMatchObject({
      before: { division_ids: [ev.doubles], partners: { [ev.doubles]: bo }, amateur_division_ids: [], paid_at_event: true },
      after: fresh,
    });
    // Someone never registered before replaces nothing.
    expect(added(cy)).toMatchObject({ before: null, after: fresh });
  });
});

describe('Edit Entry', () => {
  it('moves a competitor between divisions, writing one audit row and one email', async () => {
    // Defect caught: a division move is not saved, is saved without a trail,
    // or the member is never told.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.singles);
    const form = await get(olive, `${ev.base}/participants/${reg}/edit`);
    expect(form.status).toBe(200);
    expect(form.text).toContain(`action="${ev.base}/participants/${reg}/edit"`);
    const res = await post(olive, `${ev.base}/participants/${reg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: cy,
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${ev.base}/participants?entry=${reg}`);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: cy }]);
    expect(audits(ev.id, 'event.registration_corrected')).toBe(1);
    const meta = JSON.parse(one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_corrected'", ev.id,
    ).metadata_json);
    expect(meta).toMatchObject({
      registration_id: reg, member_id: ada,
      before: { division_ids: [ev.singles] }, after: { division_ids: [ev.doubles], partners: { [ev.doubles]: cy } },
    });
    expect(mailTo('event_registration_corrected', ada, ev.id)).toBe(1);
  });

  it('swaps a doubles partner, leaving the old partner\'s own entry with no partner and flagged', async () => {
    // Defect caught: after a partner swap the old partner's entry still names
    // the entrant, so two entries claim one player and the list shows nothing wrong.
    const ev = seedEvent();
    const adaReg = enter(ev, ada, ev.doubles, bo);
    const boReg = enter(ev, bo, ev.doubles, ada);
    const res = await post(olive, `${ev.base}/participants/${adaReg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: cy,
    });
    expect(res.status).toBe(303);
    expect(entriesOf(adaReg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: cy }]);
    expect(entriesOf(boReg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: null }]);
    const list = await get(olive, `${ev.base}/participants`);
    const row = list.text.slice(list.text.indexOf(`data-registration-id="${boReg}"`));
    expect(row.slice(0, row.indexOf('</tr>'))).toContain('data-no-partner');
    expect(audits(ev.id, 'event.registration_corrected')).toBe(1);
    expect(mailTo('event_registration_corrected', ada, ev.id)).toBe(1);
    // The old partner's registration changed too, so they are told, once,
    // naming the division whose entry now has no partner.
    expect(mailTo('event_registration_corrected', bo, ev.id)).toBe(1);
    expect(mailTo('event_registration_corrected', cy, ev.id)).toBe(0);
    expect(mailBody('event_registration_corrected', bo, ev.id)).toContain('Open Doubles Footbag Net');
  });

  // Defect caught: an organizer moving a competitor to another division loses,
  // or is refused over, the partner the entry already holds, because that
  // partner has since turned search off.
  it('keeps a held partner with search off when another division changes, and takes no new one', async () => {
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.doubles, hush);
    const page = `${ev.base}/participants/${reg}/edit`;
    const form = await get(olive, page);
    expect(form.text).toContain(`name="partner" value="${hush}"`);
    const fields = renderedFields(form.text);
    const saved = await post(olive, page, { ...fields, division: [ev.doubles, ev.singles] });
    expect(saved.status).toBe(303);
    expect(entriesOf(reg)).toEqual([
      { discipline_id: ev.doubles, partner_member_id: hush }, { discipline_id: ev.singles, partner_member_id: null },
    ].sort((a, b) => (a.discipline_id < b.discipline_id ? -1 : 1)));

    const boReg = enter(ev, bo, ev.doubles);
    // Defect caught: the organizer's partner search reveals a member who opted out.
    const searched = await post(olive, `${ev.base}/participants/${boReg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: '', pick: `search:partner-${ev.doubles}`, pick_q: 'Hush',
    });
    expect(searched.status).toBe(200);
    expect(searched.text).not.toContain(`value="choose:partner-${ev.doubles}:${hush}"`);
    const asNew = { division: ev.doubles, partner_division: ev.doubles, partner: hush };
    expect((await post(olive, `${ev.base}/participants/${boReg}/edit`, asNew)).status).toBe(422);
    expect(entriesOf(boReg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: null }]);
    // Once she names him there, the organizer may complete the pair.
    enter(ev, hush, ev.doubles, bo);
    expect((await post(olive, `${ev.base}/participants/${boReg}/edit`, asNew)).status).toBe(303);
    expect(entriesOf(boReg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: hush }]);
  });

  // Defect caught: a refused entrant or partner search on the organizer's
  // forms answered as a success, so a client hammering the picker is never
  // told to stop or how long to wait.
  it('answers a refused search on Add Entrant and Edit Entry at 429 with a wait, the form re-rendered with the notice', async () => {
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.doubles, null);
    await spendMemberSearchAllowance(olive);
    const added = await post(olive, `${ev.base}/participants/add`, { pick: 'search:entrant', pick_q: 'Ada Walk', member_id: '' });
    const edited = await post(olive, `${ev.base}/participants/${reg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: '', pick: `search:partner-${ev.doubles}`, pick_q: 'Bo',
    });
    for (const [name, res, intent] of [['add', added, 'search:entrant'], ['edit', edited, `search:partner-${ev.doubles}`]] as const) {
      expect(res.status, name).toBe(429);
      expect(retryAfterIsAWait(res.headers['retry-after']), `${name}: ${String(res.headers['retry-after'])}`).toBe(true);
      expect(res.text, name).toContain(`value="${intent}"`);
      expect(res.text, name).toContain('form-error-banner');
    }
  });

  it('removes a partner with the picker\'s Remove, leaving the entry partnerless', async () => {
    // Defect caught: once chosen, a doubles partner can never be cleared, or
    // Remove saves the entry before the organizer submits it.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.doubles, bo);
    const form = await get(olive, `${ev.base}/participants/${reg}/edit`);
    expect(form.text).toContain(`value="remove:partner-${ev.doubles}"`);
    const before = writes(ev.id);
    const removed = await post(olive, `${ev.base}/participants/${reg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: bo, pick: `remove:partner-${ev.doubles}`,
    });
    expect(removed.status).toBe(200);
    expect(removed.text).not.toContain(`name="partner" value="${bo}"`);
    expect(writes(ev.id)).toBe(before);
    const saved = await post(olive, `${ev.base}/participants/${reg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: '',
    });
    expect(saved.status).toBe(303);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: null }]);
  });

  it('reaches only a confirmed competitor entry', async () => {
    // Defect caught: a canceled registration, one waiting at checkout, or an
    // attendee's registration is reshaped through Edit Entry, bypassing the
    // payment and registration rules that govern them.
    const ev = seedEvent();
    const rows = withDb((db) => [
      insertRegistration(db, ev.id, ada, { status: 'canceled', cancel_reason: 'Withdrawn by the member', canceled_at: isoDaysFromNow(-1) }),
      insertRegistration(db, ev.id, bo, { status: 'pending' }),
      insertRegistration(db, ev.id, cy, { status: 'confirmed', registration_type: 'attendee_supporter' }),
    ]);
    for (const reg of rows) {
      expect((await get(olive, `${ev.base}/participants/${reg}/edit`)).status, reg).toBe(404);
      expect((await post(olive, `${ev.base}/participants/${reg}/edit`, { division: ev.singles })).status, reg).toBe(404);
      expect(entriesOf(reg), reg).toEqual([]);
    }
  });

  it('keeps the entrant\'s Amateur choice in a division they stay in', async () => {
    // Defect caught: an organizer's correction quietly turns an Amateur entry
    // into a prize-money entry.
    const ev = seedEvent();
    const prize = prizeDivision(ev);
    const reg = withDb((db) => {
      const id = insertRegistration(db, ev.id, ada, { status: 'confirmed' });
      insertRegistrationDisciplineSelection(db, id, prize, { enters_as_amateur: 1 });
      return id;
    });
    const path = `${ev.base}/participants/${reg}/edit`;
    const fields = renderedFields((await get(olive, path)).text);
    expect(fields.amateur).toEqual([prize]);
    expect((await post(olive, path, { ...fields, division: [prize, ev.singles] })).status).toBe(303);
    expect(amateursOf(reg)).toEqual([prize]);
  });

  it('starts the box ticked in a prize competition an Amateur is moved to, and tells them it was kept', async () => {
    // Defect caught: moving an entry drops the choice the member made, so the
    // results show an Amateur as eligible for prize money and nobody was told.
    const ev = seedEvent();
    const [from, to] = [prizeDivision(ev, 'Open Singles Routines', 3), prizeDivision(ev, 'Open Singles Circle Contest', 4)];
    const reg = withDb((db) => {
      const id = insertRegistration(db, ev.id, ada, { status: 'confirmed' });
      insertRegistrationDisciplineSelection(db, id, from, { enters_as_amateur: 1 });
      return id;
    });
    const path = `${ev.base}/participants/${reg}/edit`;
    const fields = renderedFields((await get(olive, path)).text);
    expect((await post(olive, path, { ...fields, division: [to] })).status).toBe(303);
    expect(amateursOf(reg)).toEqual([to]);
    expect(mailBody('event_registration_corrected', ada, ev.id)).toContain('Open Singles Circle Contest added as an Amateur');

    // An entrant who is no Amateur anywhere is not made one.
    const plain = enter(ev, bo, from);
    expect(renderedFields((await get(olive, `${ev.base}/participants/${plain}/edit`)).text).amateur).toBeUndefined();
  });

  it('leaves a prize competition entered for the prize as it is when the entrant is an Amateur in another', async () => {
    // Defect caught: an entrant who plays one competition as an Amateur and
    // another for the prize loses the prize when an organizer saves their entry.
    const ev = seedEvent();
    const [asAmateur, forPrize] = [prizeDivision(ev, 'Open Singles Routines', 3), prizeDivision(ev, 'Open Singles Circle Contest', 4)];
    const reg = withDb((db) => {
      const id = insertRegistration(db, ev.id, ada, { status: 'confirmed' });
      insertRegistrationDisciplineSelection(db, id, asAmateur, { enters_as_amateur: 1 });
      insertRegistrationDisciplineSelection(db, id, forPrize);
      return id;
    });
    const path = `${ev.base}/participants/${reg}/edit`;
    const fields = renderedFields((await get(olive, path)).text);
    expect((await post(olive, path, { ...fields, division: [asAmateur, forPrize, ev.singles] })).status).toBe(303);
    expect(entriesOf(reg)).toHaveLength(3);
    expect(amateursOf(reg)).toEqual([asAmateur]);
  });

  it('saves the Amateur choice when it is the only change, both ways, and records it', async () => {
    // Defect caught: an organizer corrects only the Amateur choice and is told
    // nothing changed, or the change is saved with no trail and no notice.
    const ev = seedEvent();
    const prize = prizeDivision(ev);
    const reg = enter(ev, ada, prize);
    const path = `${ev.base}/participants/${reg}/edit`;
    const on = await post(olive, path, { division: prize, amateur: prize });
    expect(flashValueOf(on)).toContain('Open Singles Routines now as an Amateur');
    expect(amateursOf(reg)).toEqual([prize]);
    expect(flashValueOf(await post(olive, path, { division: prize, amateur: prize }))).toBe(flashValueOf(on));
    const off = await post(olive, path, { division: prize });
    expect(flashValueOf(off)).toContain('Open Singles Routines no longer as an Amateur');
    expect(amateursOf(reg)).toEqual([]);
    const recorded = withDb((db) => db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_corrected'",
    ).all(ev.id) as Array<{ metadata_json: string }>).map((r) => {
      const { before, after } = JSON.parse(r.metadata_json) as Record<'before' | 'after', { amateur_division_ids: string[] }>;
      return JSON.stringify([before.amateur_division_ids, after.amateur_division_ids]);
    });
    expect(recorded.sort()).toEqual([JSON.stringify([[], [prize]]), JSON.stringify([[prize], []])].sort());
    expect(mailTo('event_registration_corrected', ada, ev.id)).toBe(2);
  });

  it('refuses the entrant as their own partner', async () => {
    // Defect caught: a crafted post names the entrant as their own doubles
    // partner, an entry the member search never offers.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.singles);
    const before = writes(ev.id);
    const res = await post(olive, `${ev.base}/participants/${reg}/edit`, { division: ev.doubles, partner_division: ev.doubles, partner: ada });
    expect(res.status).toBe(422);
    expect(writes(ev.id)).toBe(before);
  });

  it('changes nothing more on a repeat submit, reporting the first outcome', async () => {
    // Defect caught: a double click on Save Entry emails the member twice or
    // writes a second audit row.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.singles);
    const body = { division: [ev.singles, ev.doubles], partner_division: ev.doubles, partner: bo };
    const first = await post(olive, `${ev.base}/participants/${reg}/edit`, body);
    const after = writes(ev.id);
    const again = await post(olive, `${ev.base}/participants/${reg}/edit`, body);
    expect(again.status).toBe(303);
    expect(flashValueOf(again)).toBe(flashValueOf(first));
    expect(writes(ev.id)).toBe(after);
  });

  it('takes a repeat of a correction recorded before the Amateur choice was kept in the log', async () => {
    // Defect caught: an older record says nothing of the Amateur choice, and
    // reading it fails the page or tells the organizer someone else changed it.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.singles);
    const path = `${ev.base}/participants/${reg}/edit`;
    const body = { division: ev.doubles };
    await post(olive, path, body);
    const metadata = JSON.parse(one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_corrected'", ev.id,
    ).metadata_json) as Record<'before' | 'after', Record<string, unknown>>;
    delete metadata.before.amateur_division_ids;
    delete metadata.after.amateur_division_ids;
    const { appendAuditEntry } = await import('../../src/services/auditService');
    appendAuditEntry({
      actionType: 'event.registration_corrected', actorType: 'member', actorMemberId: olive,
      entityType: 'event', entityId: ev.id, metadata,
    });
    expect(flashValueOf(await post(olive, path, body))).toContain(':o:');
  });

  it('says nothing changed, not that a change was made, once the entry has moved on from the correction', async () => {
    // Defect caught: a partner the organizer entered withdraws, and an
    // unchanged save tells the organizer their old correction was just made.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.singles);
    enter(ev, bo, ev.doubles, ada);
    const path = `${ev.base}/participants/${reg}/edit`;
    const first = await post(olive, path, { division: ev.doubles, partner_division: ev.doubles, partner: bo });
    expect(flashValueOf(first)).toContain(':o:');
    expect((await post(bo, `${ev.base}/withdraw`, { confirmed: '1' })).status).toBe(303);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: null }]);
    const before = writes(ev.id);
    const unchanged = await post(olive, path, { division: ev.doubles, partner_division: ev.doubles, partner: '' });
    expect(flashValueOf(unchanged)).toContain(':i:');
    expect(writes(ev.id)).toBe(before);
  });

  it('offers removing the entry through the registration\'s cancellation, with its reason and email', async () => {
    // Defect caught: an entry is removed with no reason and no notice, outside
    // the cancellation the organizer's other removals go through.
    const ev = seedEvent();
    const reg = enter(ev, ada, ev.singles);
    const form = await get(olive, `${ev.base}/participants/${reg}/edit`);
    const action = `${ev.base}/registrations/${reg}/cancel`;
    expect(form.text).toContain(`action="${action}"`);
    const res = await post(olive, action, { reason: 'Did not turn up', confirmed: '1' });
    expect(res.status).toBe(303);
    expect(one<{ status: string; cancel_reason: string }>('SELECT status, cancel_reason FROM registrations WHERE id = ?', reg))
      .toEqual({ status: 'canceled', cancel_reason: 'Did not turn up' });
    expect(mailTo('event_registration_canceled', ada, ev.id)).toBe(1);
  });
});

describe('corrections while only some divisions have results', () => {
  it('keeps the division still to be played open to the organizer, for a walk-up and an existing entry', async () => {
    // Defect caught: publishing the singles in the morning locks the organizer
    // out of the doubles draw in the afternoon.
    const ev = seedEvent({ startInDays: -1 });
    const reg = enter(ev, bo, ev.doubles);
    publish(ev, ev.singles);
    const list = await get(olive, `${ev.base}/participants`);
    expect(list.text).toContain(`href="${ev.base}/participants/add"`);
    expect(list.text).toContain(`/participants/${reg}/edit`);
    const added = await post(olive, `${ev.base}/participants/add`, {
      member_id: ada, division: ev.doubles, partner_division: ev.doubles, partner: bo,
    });
    expect(added.status).toBe(303);
    expect(registrationOf(ev.id, ada)?.status).toBe('confirmed');
    const edited = await post(olive, `${ev.base}/participants/${reg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: ada,
    });
    expect(edited.status).toBe(303);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: ada }]);
  });

  it('refuses an organizer adding, dropping or re-partnering an entry in a division that has results, writing nothing', async () => {
    // Defect caught: a form opened before the upload, or a hand-made one,
    // changes an entry the published results already rest on.
    const ev = seedEvent({ startInDays: -1 });
    const solo = enter(ev, cy, ev.singles);
    const paired = enter(ev, bo, ev.doubles, ada);
    publish(ev, ev.doubles);
    const before = writes(ev.id);
    const doublesWith = (partner: string) => ({ partner_division: ev.doubles, partner });
    const refused = [
      await post(olive, `${ev.base}/participants/add`, { member_id: dee, division: ev.doubles, ...doublesWith('') }),
      await post(olive, `${ev.base}/participants/${solo}/edit`, { division: [ev.singles, ev.doubles], ...doublesWith('') }),
      await post(olive, `${ev.base}/participants/${paired}/edit`, { division: ev.singles }),
      await post(olive, `${ev.base}/participants/${paired}/edit`, { division: ev.doubles, ...doublesWith(cy) }),
    ];
    expect(refused.map((r) => r.status)).toEqual([422, 422, 422, 422]);
    expect(writes(ev.id)).toBe(before);
    expect(entriesOf(paired)).toEqual([{ discipline_id: ev.doubles, partner_member_id: ada }]);
  });

  it('flags an unpaired doubles entry on the participant list only while it can still be corrected', async () => {
    // Defect caught: once results are in, the list still tells the organizer to
    // fix an entry whose edit form is locked.
    const ev = seedEvent({ startInDays: -1 });
    enter(ev, bo, ev.doubles);
    enter(ev, cy, ev.singles);
    const flags = async () => (await get(olive, `${ev.base}/participants`)).text
      .match(/data-no-partner|data-doubles-pairing-help/g) ?? [];

    expect(await flags()).toEqual(['data-no-partner', 'data-doubles-pairing-help']);
    publish(ev, ev.doubles);
    expect(await flags()).toEqual([]);
  });

  it('saves the form as rendered with the open division changed, leaving the closed entry as it was', async () => {
    // Defect caught: a closed division's disabled box posts nothing, so saving
    // any other change silently drops the entry or its Amateur mark; or a
    // partner who has since left the member search blocks the save.
    const ev = seedEvent({ startInDays: -1 });
    const gone = makeMember(`corr-gone-${ev.id}`, 'Gone Partner');
    const reg = enter(ev, bo, ev.doubles, gone);
    withDb((db) => db.prepare('UPDATE registration_discipline_selections SET enters_as_amateur = 1 WHERE registration_id = ?').run(reg));
    const amateurInDoubles = () => count(
      'SELECT COUNT(*) c FROM registration_discipline_selections WHERE registration_id = ? AND discipline_id = ? AND enters_as_amateur = 1', reg, ev.doubles,
    );
    publish(ev, ev.doubles);
    withDb((db) => db.prepare('UPDATE members SET is_deceased = 1 WHERE id = ?').run(gone));
    const both = [
      { discipline_id: ev.doubles, partner_member_id: gone }, { discipline_id: ev.singles, partner_member_id: null },
    ].sort((a, b) => (a.discipline_id < b.discipline_id ? -1 : 1));

    const path = `${ev.base}/participants/${reg}/edit`;
    const form = await get(olive, path);
    expect(form.status).toBe(200);
    const fields = renderedFields(form.text);
    const saved = await post(olive, path, { ...fields, division: [...(fields.division ?? []), ev.singles] });
    expect(saved.status).toBe(303);
    expect(entriesOf(reg)).toEqual(both);
    expect(amateurInDoubles()).toBe(1);

    // The administrator's preview and confirm carry the closed entry too.
    const adminPath = `${ev.record}/registrations/${reg}/edit`;
    const adminFields = renderedFields((await get(adam, adminPath, true)).text);
    const done = await post(adam, `${adminPath}/confirm`, { ...adminFields, division: [ev.doubles], reason: 'Not in singles' }, true);
    expect(done.status).toBe(303);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: gone }]);
  });

  it('says nothing of an Amateur once the competition offers no prize money, and keeps the stored answer', async () => {
    // Defect caught: an entry made as an Amateur is still called one, in the
    // member's email and the administrator's preview, after prize money is taken
    // off; or an unchanged entry is reported as changed; or correcting something
    // else erases the answer, in a competition with results or without, with
    // nothing in the log to show it.
    const ev = seedEvent({ startInDays: -1 });
    const [played, open] = [prizeDivision(ev), prizeDivision(ev, 'Open Singles Circle Contest', 4)];
    const both = [played, open].sort();
    const reg = withDb((db) => {
      const id = insertRegistration(db, ev.id, ada, { status: 'confirmed' });
      for (const d of both) insertRegistrationDisciplineSelection(db, id, d, { enters_as_amateur: 1 });
      return id;
    });
    publish(ev, played);
    const adminPath = `${ev.record}/registrations/${reg}/edit`;
    const preview = () => post(adam, adminPath, { division: [...both, ev.singles], amateur: both }, true);
    expect((await preview()).text).toContain('Open Singles Routines, as an Amateur');
    withDb((db) => db.prepare('UPDATE event_disciplines SET offers_prize_money = 0 WHERE event_id = ?').run(ev.id));

    const changed = (await preview()).text;
    expect(changed).toContain('Open Singles Routines');
    expect(changed).not.toContain('as an Amateur');
    const before = writes(ev.id);
    await post(adam, `${adminPath}/confirm`, { division: both }, true);
    expect(writes(ev.id)).toBe(before);

    expect((await post(olive, `${ev.base}/participants/${reg}/edit`, { division: [...both, ev.singles] })).status).toBe(303);
    const mail = mailBody('event_registration_corrected', ada, ev.id);
    expect(mail).toContain('Open Singles Routines');
    expect(mail).not.toContain('as an Amateur');
    expect(amateursOf(reg)).toEqual(both);
    const logged = JSON.parse(one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'event.registration_corrected' AND entity_id = ?", ev.id,
    ).metadata_json) as Record<'before' | 'after', { amateur_division_ids: string[] }>;
    expect([logged.before.amateur_division_ids, logged.after.amateur_division_ids]).toEqual([both, both]);

    expect((await post(adam, `${adminPath}/confirm`, { division: both }, true)).status).toBe(303);
    expect(amateursOf(reg)).toEqual(both);
  });

  it('offers no cancellation on the edit form once the event is completed', async () => {
    // Defect caught: the form offers a button that is always refused, since a
    // completed event's registrations are not canceled.
    const ev = seedEvent({ startInDays: -1 });
    const reg = enter(ev, bo, ev.doubles);
    const cancel = `action="${ev.base}/registrations/${reg}/cancel"`;
    expect((await get(olive, `${ev.base}/participants/${reg}/edit`)).text).toContain(cancel);
    publish(ev, ev.singles);
    const after = await get(olive, `${ev.base}/participants/${reg}/edit`);
    expect(after.status).toBe(200);
    expect(after.text).not.toContain(cancel);
  });
});

describe('results upload against the corrected registrations', () => {
  it('publishes a mismatched pair the organizer ticks beside an unregistered name, each player of the pair linked to their member account', async () => {
    // Defect caught: the organizer cannot publish the pair that really played,
    // a tick comes ready-made or is lost on the next page, the pair's tick and
    // the name's tick overwrite each other, or a ticked pair loses its links.
    const ev = seedEvent({ startInDays: -2 });
    enter(ev, ada, ev.doubles, cy);
    enter(ev, bo, ev.doubles, dee);
    const csv = 'division,category,place,player,partner,score\nOpen Doubles Footbag Net,,1,Ada Walkup,Bo Partner,\n'
      + 'Open Singles Footbag Net,,1,Zed Stranger,,\n';
    const boxesOf = (html: string) => [...html.matchAll(/<input type="checkbox" name="(accept:[^"]+)" value="([^"]+)"( checked)?/g)]
      .map(([, name, value, checked]) => ({ name, value, checked: checked !== undefined }));
    const send = (fields: Record<string, string>) => {
      const req = request(createApp()).post(`${ev.base}/results`).set('Cookie', cookieFor(olive))
        .field('results_text', csv).field('filename', 'results.csv');
      for (const [name, value] of Object.entries(fields)) req.field(name, value);
      return req;
    };
    const preview = await send({ step: 'check' });
    expect(preview.status).toBe(200);
    expect(preview.text).toContain(`href="${ev.base}/participants"`);
    const boxes = boxesOf(preview.text);
    expect(boxes.map((b) => b.checked)).toEqual([false, false]);
    expect(preview.text).not.toContain('value="commit"');
    const ticked = await send({ step: 'check', ...Object.fromEntries(boxes.map((b) => [b.name, b.value])) });
    expect(ticked.text).toContain('value="commit"');
    // Publish exactly what the page then holds ticked, as a browser would.
    const kept = boxesOf(ticked.text).filter((b) => b.checked);
    expect((await send({ step: 'commit', ...Object.fromEntries(kept.map((b) => [b.name, b.value])) })).status).toBe(303);
    const linked = withDb((db) => db.prepare(
      `SELECT p.member_id FROM event_result_entry_participants p
        JOIN event_result_entries e ON e.id = p.result_entry_id WHERE e.event_id = ? AND e.discipline_id = ? ORDER BY p.participant_order`,
    ).all(ev.id, ev.doubles) as Array<{ member_id: string }>);
    expect(linked.map((r) => r.member_id)).toEqual([ada, bo]);
  });

  it('holds a doubles row for an entry with no partner, and publishes it once the entry names the partner', async () => {
    // Defect caught: results are published, with nobody asked, for a doubles
    // entry the registrations say has no partner, or the correction made at
    // the event does not let the same file through.
    const ev = seedEvent({ startInDays: -2 });
    const adaReg = enter(ev, ada, ev.doubles);
    enter(ev, bo, ev.doubles, ada);
    const csv = 'division,category,place,player,partner,score\nOpen Doubles Footbag Net,,1,Ada Walkup,Bo Partner,\n';
    const commit = () => request(createApp()).post(`${ev.base}/results`).set('Cookie', cookieFor(olive))
      .field('results_text', csv).field('filename', 'results.csv').field('step', 'commit');
    const refused = await commit();
    expect(refused.status).toBe(422);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(0);
    const fixed = await post(olive, `${ev.base}/participants/${adaReg}/edit`, {
      division: ev.doubles, partner_division: ev.doubles, partner: bo,
    });
    expect(fixed.status).toBe(303);
    const accepted = await commit();
    expect(accepted.status).toBe(303);
    expect(count('SELECT COUNT(*) c FROM event_result_entries WHERE event_id = ?', ev.id)).toBe(1);
  });
});

describe('an administrator\'s Add Entrant and Edit Entry', () => {
  // Defect caught: a refused entrant search on the administrator's form
  // answered as a success, unlike the same refusal on the organizer's form.
  it('answers a refused entrant search at 429 with a wait, the form re-rendered with the notice', async () => {
    const ev = seedEvent({ deadlineInDays: -1 });
    await spendMemberSearchAllowance(adam);
    const res = await post(adam, `${ev.record}/registrations/add`, { pick: 'search:entrant', pick_q: 'Ada Walk', member_id: '', reason: '' }, true);
    expect(res.status).toBe(429);
    expect(retryAfterIsAWait(res.headers['retry-after']), String(res.headers['retry-after'])).toBe(true);
    expect(res.text).toContain('value="search:entrant"');
    expect(res.text).toContain('form-error-banner');
  });

  // Defect caught: an administrator cannot enter a member who turned search
  // off, as an entrant or as a partner; or the organizers' search, which must
  // not find them, does because the organizer is an administrator.
  it('finds and enters a member with search off, whom the organizer\'s page never offers to anyone', async () => {
    const ev = seedEvent();
    withDb((db) => insertEventOrganizer(db, ev.id, adam));
    const search = { pick: 'search:entrant', pick_q: 'Hush', member_id: '' };
    const onAdminPage = await post(adam, `${ev.record}/registrations/add`, search, true);
    expect(onAdminPage.status).toBe(200);
    expect(onAdminPage.text).toContain(`value="choose:entrant:${hush}"`);
    for (const [who, asAdmin] of [[olive, false], [adam, true]] as const) {
      const onOrganizerPage = await post(who, `${ev.base}/participants/add`, search, asAdmin);
      expect(onOrganizerPage.status, who).toBe(200);
      expect(onOrganizerPage.text, who).not.toContain(hush);
      expect((await post(who, `${ev.base}/participants/add`, { member_id: hush, division: ev.singles }, asAdmin)).status, who).toBe(422);
    }
    expect(registrationOf(ev.id, hush)).toBeUndefined();

    const chosen = await post(adam, `${ev.record}/registrations/add`, { member_id: '', pick: `choose:entrant:${hush}` }, true);
    expect(chosen.text).toContain(`name="member_id" value="${hush}"`);
    const added = await post(adam, `${ev.record}/registrations/add/confirm`, { member_id: hush, division: ev.singles }, true);
    expect(added.status).toBe(303);
    expect(registrationOf(ev.id, hush)?.status).toBe('confirmed');

    // The partner picker of the administrator's Edit Entry, the same.
    const adaReg = enter(ev, ada, ev.doubles);
    const edit = { division: ev.doubles, partner_division: ev.doubles, partner: '' };
    const partners = await post(adam, `${ev.record}/registrations/${adaReg}/edit`, { ...edit, pick: `search:partner-${ev.doubles}`, pick_q: 'Hush' }, true);
    expect(partners.text).toContain(`value="choose:partner-${ev.doubles}:${hush}"`);
    const saved = await post(adam, `${ev.record}/registrations/${adaReg}/edit/confirm`, { ...edit, partner: hush }, true);
    expect(saved.status).toBe(303);
    expect(entriesOf(adaReg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: hush }]);
  });

  // Defect caught: the wider search reaches people nobody may enter: a deceased
  // member, a deleted account, or one still signing up.
  it('never finds or enters a deceased, deleted or unfinished account', async () => {
    const ev = seedEvent();
    withDb((db) => {
      insertMember(db, { id: 'corr-gone-dead', slug: 'corr_gone_dead', display_name: 'Gonner Dead', is_deceased: 1 });
      insertMember(db, { id: 'corr-gone-deleted', slug: 'corr_gone_deleted', display_name: 'Gonner Deleted', deleted_at: '2025-01-01T00:00:00.000Z' });
      insertMember(db, { id: 'corr-gone-new', slug: 'corr_gone_new', display_name: 'Gonner New', onboarding: 'none' });
      insertMember(db, { id: 'corr-gone-live', slug: 'corr_gone_live', display_name: 'Gonner Live', searchable: 0 });
    });
    const found = await post(adam, `${ev.record}/registrations/add`, { pick: 'search:entrant', pick_q: 'Gonner', member_id: '' }, true);
    expect([...found.text.matchAll(/value="choose:entrant:([^"]*)"/g)].map((m) => m[1])).toEqual(['corr-gone-live']);
    for (const id of ['corr-gone-dead', 'corr-gone-deleted', 'corr-gone-new']) {
      const res = await post(adam, `${ev.record}/registrations/add/confirm`, { member_id: id, division: ev.singles }, true);
      expect(res.status, id).toBe(422);
      expect(registrationOf(ev.id, id), id).toBeUndefined();
    }
  });

  it('adds a member after the deadline only on confirm, with the reason, the admin and the values in the audit row', async () => {
    // Defect caught: the preview writes, the write skips the reason, or the
    // trail does not say which administrator added whom to what.
    const ev = seedEvent({ deadlineInDays: -1 });
    const record = await get(adam, ev.record, true);
    expect(record.text).toContain(`href="${ev.record}/registrations/add"`);
    const form = await get(adam, `${ev.record}/registrations/add`, true);
    expect(form.status).toBe(200);
    const before = writes(ev.id);
    const preview = await post(adam, `${ev.record}/registrations/add`, { member_id: ada, division: ev.singles, reason: 'Organizer is away' }, true);
    expect(preview.status).toBe(200);
    expect(preview.text).toContain(`action="${ev.record}/registrations/add/confirm"`);
    expect(preview.text).toContain(`name="member_id" value="${ada}"`);
    expect(writes(ev.id)).toBe(before);
    const done = await post(adam, `${ev.record}/registrations/add/confirm`, {
      member_id: ada, division: ev.singles, paid_at_event: '0', reason: 'Organizer is away',
    }, true);
    expect(done.status).toBe(303);
    expect(registrationOf(ev.id, ada)?.status).toBe('confirmed');
    const audit = one<{ actor_member_id: string; actor_type: string; reason_text: string; metadata_json: string }>(
      "SELECT actor_member_id, actor_type, reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_added'", ev.id,
    );
    expect(audit).toMatchObject({ actor_member_id: adam, actor_type: 'admin', reason_text: 'Organizer is away' });
    expect(JSON.parse(audit.metadata_json)).toMatchObject({ before: null, after: { division_ids: [ev.singles] } });
    expect(mailTo('event_registration_added', ada, ev.id)).toBe(1);
    expect(mailBody('event_registration_added', ada, ev.id)).toContain('Organizer is away');
  });

  it('adds a member and changes their entry with no reason, storing and mailing none', async () => {
    // Defect caught: either act is refused for want of a reason, or stores a
    // blank one, or shows the administrator or the member an empty one.
    const ev = seedEvent();
    const auditReasons = (action: string) => withDb((db) => db.prepare(
      'SELECT reason_text FROM audit_entries WHERE entity_id = ? AND action_type = ?',
    ).all(ev.id, action));
    const adding = { member_id: ada, division: ev.singles, reason: ' ' };
    const addPreview = await post(adam, `${ev.record}/registrations/add`, adding, true);
    expect(addPreview.status).toBe(200);
    expect(addPreview.text).not.toContain('Reason:');
    expect((await post(adam, `${ev.record}/registrations/add/confirm`, adding, true)).status).toBe(303);
    const reg = registrationOf(ev.id, ada)?.id ?? '';
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.singles, partner_member_id: null }]);
    expect(auditReasons('event.registration_added')).toEqual([{ reason_text: null }]);
    expect(mailBody('event_registration_added', ada, ev.id)).not.toContain('The reason given:');

    const changing = { division: ev.doubles, partner_division: ev.doubles, partner: cy, reason: ' ' };
    const changePreview = await post(adam, `${ev.record}/registrations/${reg}/edit`, changing, true);
    expect(changePreview.status).toBe(200);
    expect(changePreview.text).not.toContain('Reason:');
    expect((await post(adam, `${ev.record}/registrations/${reg}/edit/confirm`, changing, true)).status).toBe(303);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: cy }]);
    expect(auditReasons('event.registration_corrected')).toEqual([{ reason_text: null }]);
    expect(mailBody('event_registration_corrected', ada, ev.id)).not.toContain('The reason given:');
  });

  it('changes an entry with its before and after values and the reason given', async () => {
    // Defect caught: an administrator's correction loses the reason, or
    // its trail cannot say what the entry was before.
    const ev = seedEvent();
    const reg = enter(ev, bo, ev.singles);
    expect((await get(adam, ev.record, true)).text).toContain(`href="${ev.record}/registrations/${reg}/edit"`);
    const body = { division: ev.doubles, partner_division: ev.doubles, partner: cy };
    const done = await post(adam, `${ev.record}/registrations/${reg}/edit/confirm`, { ...body, paid_at_event: '0', reason: 'Wrong division' }, true);
    expect(done.status).toBe(303);
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.doubles, partner_member_id: cy }]);
    const audit = one<{ actor_member_id: string; reason_text: string; metadata_json: string }>(
      "SELECT actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_id = ? AND action_type = 'event.registration_corrected'", ev.id,
    );
    expect(audit).toMatchObject({ actor_member_id: adam, reason_text: 'Wrong division' });
    expect(JSON.parse(audit.metadata_json)).toMatchObject({
      before: { division_ids: [ev.singles] }, after: { division_ids: [ev.doubles], partners: { [ev.doubles]: cy } },
    });
    expect(mailTo('event_registration_corrected', bo, ev.id)).toBe(1);
    expect(mailBody('event_registration_corrected', bo, ev.id)).toContain('Wrong division');
  });

  it('previews the Amateur choice and saves what the confirm page carries', async () => {
    // Defect caught: the administrator's confirm page drops the Amateur choice,
    // so what is saved is not what was reviewed.
    const ev = seedEvent();
    const prize = prizeDivision(ev);
    const hiddenOf = (html: string) => {
      const fields: Record<string, string[]> = {};
      for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)"/g)) (fields[name] ??= []).push(value);
      return fields;
    };
    const preview = await post(adam, `${ev.record}/registrations/add`, { member_id: ada, division: prize, amateur: prize }, true);
    expect(preview.text).toContain('Open Singles Routines, as an Amateur');
    expect((await post(adam, `${ev.record}/registrations/add/confirm`, hiddenOf(preview.text), true)).status).toBe(303);
    const reg = registrationOf(ev.id, ada)!.id;
    expect(amateursOf(reg)).toEqual([prize]);

    const path = `${ev.record}/registrations/${reg}/edit`;
    const change = await post(adam, path, { division: [prize, ev.singles], amateur: prize }, true);
    expect((await post(adam, `${path}/confirm`, hiddenOf(change.text), true)).status).toBe(303);
    expect(amateursOf(reg)).toEqual([prize]);
  });

  it('adds a missed walk-up and corrects an entry after every competition has results, which an organizer cannot', async () => {
    // Defect caught: once results are in, nobody at all can put right who was
    // registered, so a competitor left off the list stays off it.
    const ev = seedEvent({ startInDays: -3 });
    const prize = prizeDivision(ev);
    const reg = enter(ev, bo, ev.doubles, cy);
    for (const d of [ev.singles, ev.doubles, prize]) publish(ev, d);

    const turnedAway = await post(olive, `${ev.base}/participants/add`, { member_id: ada, division: ev.singles });
    expect((await landedOn(olive, turnedAway as never)).text).toContain('class="form-error-banner"');
    expect(registrationOf(ev.id, ada)).toBeUndefined();

    const addPath = `${ev.record}/registrations/add`;
    expect((await get(adam, ev.record, true)).text).toContain(`href="${addPath}"`);
    const form = await get(adam, addPath, true);
    expect(form.status).toBe(200);
    expect(renderedFields(form.text).division).toBeUndefined();
    expect(form.text).toMatch(new RegExp(`<input [^>]*name="division" value="${ev.singles}"`));
    const adding = { member_id: ada, division: ev.singles, reason: 'Left off the list' };
    expect((await post(adam, addPath, adding, true)).status).toBe(200);
    expect((await post(adam, `${addPath}/confirm`, adding, true)).status).toBe(303);
    expect(entriesOf(registrationOf(ev.id, ada)?.id ?? '')).toEqual([{ discipline_id: ev.singles, partner_member_id: null }]);
    expect(mailTo('event_registration_added', ada, ev.id)).toBe(1);

    const editPath = `${ev.record}/registrations/${reg}/edit`;
    expect((await get(adam, editPath, true)).text).toContain(`value="${cy}"`);
    const changing = {
      division: [ev.doubles, prize], partner_division: ev.doubles, partner: dee, amateur: prize, reason: 'Wrong partner',
    };
    expect((await post(adam, `${editPath}/confirm`, changing, true)).status).toBe(303);
    expect(entriesOf(reg)).toEqual(expect.arrayContaining([
      { discipline_id: ev.doubles, partner_member_id: dee }, { discipline_id: prize, partner_member_id: null },
    ]));
    expect(amateursOf(reg)).toEqual([prize]);
    // The Amateur choice alone can be put right too.
    const competing = { ...changing, amateur: [] as string[], reason: 'Played for the prize' };
    expect((await post(adam, `${editPath}/confirm`, competing, true)).status).toBe(303);
    expect(amateursOf(reg)).toEqual([]);
  });

  it('gives a member who is not an administrator the admin area\'s refusal', async () => {
    // Defect caught: the admin door to any event's registrations opens for a
    // member who is not an administrator.
    const ev = seedEvent();
    const reg = enter(ev, bo, ev.singles);
    expect((await get(olive, `${ev.record}/registrations/add`)).status).toBe(403);
    expect((await post(olive, `${ev.record}/registrations/add/confirm`, { member_id: ada, division: ev.singles, reason: 'x' })).status).toBe(403);
    expect((await post(olive, `${ev.record}/registrations/${reg}/edit/confirm`, { division: ev.doubles, reason: 'x' })).status).toBe(403);
    expect(registrationOf(ev.id, ada)).toBeUndefined();
    expect(entriesOf(reg)).toEqual([{ discipline_id: ev.singles, partner_member_id: null }]);
  });
});
