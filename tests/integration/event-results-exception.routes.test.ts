/**
 * A results exception: an organizer of a sanctioned event asks IFPA to excuse
 * a division that has no results, giving the reason, and an administrator
 * grants or declines it from the sanctioning area of the work queue.
 *
 * The contract: from the event's last day the upload page names every
 * division still owing results and links to the request form, which offers
 * only divisions with no results and no request waiting or granted. A request
 * writes the exception row, one queue item in the sanctioning area and an
 * audit row; a repeat writes nothing more. A grant excuses the division for the
 * badge, the dashboard item and the reminders alike; a decline sends the
 * organizers the reason and leaves the division owed and open to a new request.
 * Each decision is audited, resolves the item and emails every organizer once,
 * and an administrator who organizes the event cannot decide it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { isoDaysFromNow } from '../fixtures/clock';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import {
  createMemberAtTier,
  completeOnboarding,
  createTestSessionJwt,
  insertMember,
  insertEvent,
  insertEventOrganizer,
  insertDiscipline,
  insertResultsUpload,
  insertResultEntry,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4992');

let createApp: Awaited<ReturnType<typeof importApp>>;
let eventServiceModule: typeof import('../../src/services/eventService');

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string, admin = false): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, ...(admin ? { role: 'admin' as const } : {}) })}`;
}

function get(memberId: string, path: string, admin = false) {
  return request(createApp()).get(path).set('Cookie', cookieFor(memberId, admin));
}

function post(memberId: string, path: string, body: Record<string, string>, admin = false) {
  return request(createApp()).post(path).set('Cookie', cookieFor(memberId, admin)).type('form').send(body);
}

function count(sql: string, ...params: unknown[]): number {
  return withDb((db) => (db.prepare(sql).get(...params) as { c: number }).c);
}

function one<T>(sql: string, ...params: unknown[]): T {
  return withDb((db) => db.prepare(sql).get(...params) as T);
}

function makeMember(id: string): string {
  return withDb((db) => {
    createMemberAtTier(db, {
      id, slug: id.replace(/-/g, '_'), tier: 'tier2',
      memberOverrides: { display_name: `Member ${id}`, login_email: `${id}@example.com` },
    });
    completeOnboarding(db, id);
    return id;
  });
}

let olive: string;
let otto: string;
let eve: string;
let admin: string;
let seq = 0;

interface Seeded { id: string; base: string; title: string; singles: string; doubles: string }

/** A sanctioned event that ended `endDaysAgo` days ago, singles with results and doubles without. */
function seedEvent(o: { endDaysAgo?: number; sanctioned?: boolean; organizers?: string[] } = {}): Seeded {
  seq += 1;
  return withDb((db) => {
    const end = isoDaysFromNow(-(o.endDaysAgo ?? 3)).slice(0, 10);
    const title = `Exception Open ${seq}`;
    const id = insertEvent(db, {
      title, status: 'completed', start_date: end, end_date: end,
      sanction_status: o.sanctioned === false ? 'none' : 'approved',
    });
    for (const m of o.organizers ?? [olive, otto]) insertEventOrganizer(db, id, m);
    const singles = insertDiscipline(db, id, { name: `Open Singles ${seq}` });
    const doubles = insertDiscipline(db, id, { name: `Open Doubles ${seq}`, sort_order: 2 });
    const up = insertResultsUpload(db, id, olive);
    insertResultEntry(db, id, up, singles);
    const tag = (db.prepare('SELECT t.tag_normalized AS t FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { t: string }).t;
    return { id, base: `/events/${tag.slice(1)}`, title, singles, doubles };
  });
}

function queueItemFor(eventId: string): string {
  return one<{ id: string }>(
    "SELECT id FROM work_queue_items WHERE task_type = 'results_exception_request' AND entity_id = ? AND status = 'open'",
    eventId,
  ).id;
}

const audits = (type: string, eventId: string) =>
  count('SELECT COUNT(*) c FROM audit_entries WHERE action_type = ? AND entity_id = ?', type, eventId);
const mails = (template: string, memberId: string) =>
  count('SELECT COUNT(*) c FROM outbox_emails WHERE template_key = ? AND recipient_member_id = ?', template, memberId);

beforeAll(async () => {
  createTestDb(dbPath).close();
  createApp = await importApp();
  eventServiceModule = await import('../../src/services/eventService');
  olive = makeMember('rx-olive');
  otto = makeMember('rx-otto');
  eve = makeMember('rx-eve');
  admin = withDb((db) => insertMember(db, { id: 'rx-admin', slug: 'rx_admin', display_name: 'Admin Ann', login_email: 'rx-admin@example.com', is_admin: 1 }));
});

afterAll(() => cleanupTestDb(dbPath));

describe('an organizer asking for an exception', () => {
  // Defect caught: the organizer is not told that volunteers answer the
  // request, so an answer days later looks like a lost request.
  it('shows the volunteer notice inside the form, above its submit button', async () => {
    const ev = seedEvent();
    const res = await get(olive, `${ev.base}/results/exception`);
    expect(res.status).toBe(200);
    const open = res.text.indexOf(`action="${ev.base}/results/exception"`);
    expect(open).toBeGreaterThan(-1);
    const form = res.text.slice(open, res.text.indexOf('</form>', open));
    const notice = form.indexOf('data-volunteer-notice');
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(form.indexOf('type="submit"'));
  });

  // Defect caught: an organizer is never told which divisions still owe
  // results, the form offers a division that has results, a refused submit
  // loses the way forward, or a request writes no queue item for the
  // Sanctioning Director, no audit row, or a second item on a repeat.
  it('names the division still owed, takes a request for it alone, and queues it once in the sanctioning area', async () => {
    const ev = seedEvent();
    const noticeNow = () => eventServiceModule.eventService
      .getResultsUploadPage(ev.base.slice('/events/'.length), olive).content.missingDivisionsNotice;
    const noticeBeforeRequest = noticeNow();
    const upload = await get(olive, `${ev.base}/results`);
    expect(upload.status).toBe(200);
    expect(upload.text).toContain(`Open Doubles ${seq}`);
    expect(upload.text).toContain(`href="${ev.base}/results/exception"`);

    const form = await get(olive, `${ev.base}/results/exception`);
    expect(form.status).toBe(200);
    expect(form.text).toContain(`value="${ev.doubles}"`);
    expect(form.text).not.toContain(`value="${ev.singles}"`);
    expect(form.text).toMatch(new RegExp(`<form method="POST" action="${ev.base}/results/exception"`));

    // Refused without a reason, and without a division, re-offering the division.
    const refusedBodies: Array<Record<string, string>> = [
      { discipline_id: ev.doubles, reason: '' }, { reason: 'Combined with Open.' }, { discipline_id: ev.singles, reason: 'It ran.' },
    ];
    for (const body of refusedBodies) {
      const refused = await post(olive, `${ev.base}/results/exception`, body);
      expect(refused.status, JSON.stringify(body)).toBe(422);
      expect(refused.text).toContain(`value="${ev.doubles}"`);
    }
    expect(count('SELECT COUNT(*) c FROM event_results_exceptions WHERE event_id = ?', ev.id)).toBe(0);

    const sent = await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Combined with Open: two teams.' });
    expect([sent.status, sent.headers.location]).toEqual([303, `${ev.base}/results`]);
    const row = one<{ status: string; requested_by_member_id: string; request_reason: string; discipline_id: string }>(
      'SELECT status, requested_by_member_id, request_reason, discipline_id FROM event_results_exceptions WHERE event_id = ?', ev.id,
    );
    expect(row).toEqual({ status: 'requested', requested_by_member_id: olive, request_reason: 'Combined with Open: two teams.', discipline_id: ev.doubles });
    const itemId = queueItemFor(ev.id);
    expect(audits('event.results_exception_requested', ev.id)).toBe(1);
    const { workQueueDescriptorFor } = await import('../../src/services/workQueueTaskTypes');
    expect(workQueueDescriptorFor('results_exception_request')?.routeTopic).toBe('sanctioning');

    // A repeat, by the organizer or a co-organizer, writes nothing more.
    expect((await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Combined with Open: two teams.' })).status).toBe(303);
    expect((await post(otto, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Another reason.' })).status).toBe(303);
    expect(count('SELECT COUNT(*) c FROM event_results_exceptions WHERE event_id = ?', ev.id)).toBe(1);
    expect(count("SELECT COUNT(*) c FROM work_queue_items WHERE task_type = 'results_exception_request' AND entity_id = ?", ev.id)).toBe(1);
    expect(audits('event.results_exception_requested', ev.id)).toBe(1);
    expect(queueItemFor(ev.id)).toBe(itemId);

    // With the one owed division waiting, the form has nothing to offer and the page no link.
    expect((await get(olive, `${ev.base}/results/exception`)).headers.location).toBe(`${ev.base}/results`);
    expect((await get(olive, `${ev.base}/results`)).text).not.toContain(`href="${ev.base}/results/exception"`);
    // The notice still names the owed division, but no longer offers an
    // exception for it, since one is already waiting.
    const noticeWhileWaiting = noticeNow();
    expect(noticeWhileWaiting).toContain(`Open Doubles ${seq}`);
    expect(noticeWhileWaiting).not.toBe(noticeBeforeRequest);
  });

  // Defect caught: an unsanctioned event, one still running, or a member who
  // does not organize the event reaches the request form or writes a request.
  it('is not found for an unsanctioned event, one not yet at its last day, or a non-organizer', async () => {
    const unsanctioned = seedEvent({ sanctioned: false });
    const future = seedEvent({ endDaysAgo: -5 });
    const plain = seedEvent();
    for (const ev of [unsanctioned, future]) {
      expect((await get(olive, `${ev.base}/results/exception`)).status, ev.title).toBe(404);
      expect((await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'x y z' })).status, ev.title).toBe(404);
    }
    expect((await get(eve, `${plain.base}/results/exception`)).status).toBe(404);
    expect((await post(eve, `${plain.base}/results/exception`, { discipline_id: plain.doubles, reason: 'x y z' })).status).toBe(404);
    expect(count('SELECT COUNT(*) c FROM event_results_exceptions WHERE event_id IN (?, ?, ?)', unsanctioned.id, future.id, plain.id)).toBe(0);
    // The positive control: its own organizer may open it.
    expect((await get(olive, `${plain.base}/results/exception`)).status).toBe(200);
  });
});

describe('an administrator deciding it', () => {
  // Defect caught: the card does not say who asked, for which division and
  // why; a grant leaves the division owed so the badge and the organizers'
  // dashboard item stay; the decision is not audited, not mailed to every
  // organizer, or a repeat sends it twice.
  it('shows the request, and a grant excuses the division everywhere the obligation shows', async () => {
    const ev = seedEvent({ endDaysAgo: 25 });
    expect((await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Only two teams came.' })).status).toBe(303);
    const exceptionId = one<{ id: string }>('SELECT id FROM event_results_exceptions WHERE event_id = ?', ev.id).id;
    const itemId = queueItemFor(ev.id);
    const badge = 'Sanctioning requirements not met';
    expect((await get(olive, `${ev.base}/manage`)).text).toContain(badge);

    const card = await get(admin, `/admin/work-queue/${itemId}`, true);
    expect(card.status).toBe(200);
    for (const shown of [ev.title, `Open Doubles ${seq}`, 'Only two teams came.', 'Member rx-olive']) expect(card.text, shown).toContain(shown);
    // The event is named by its title, linked to its administrator record, never shown by its internal id.
    expect(card.text).toContain(`<a href="/admin/events/${ev.id}">${ev.title}</a>`);
    expect(card.text).not.toContain(`Event ${ev.id}`);
    expect(card.text).toContain(`action="/admin/work-queue/${itemId}/results-exception/grant"`);
    expect(card.text).toContain(`action="/admin/work-queue/${itemId}/results-exception/decline"`);

    const res = await post(admin, `/admin/work-queue/${itemId}/results-exception/grant`, {}, true);
    expect(res.status).toBe(303);
    expect(one<{ status: string; decided_by_member_id: string }>('SELECT status, decided_by_member_id FROM event_results_exceptions WHERE id = ?', exceptionId))
      .toEqual({ status: 'granted', decided_by_member_id: admin });
    expect(one<{ status: string }>('SELECT status FROM work_queue_items WHERE id = ?', itemId).status).toBe('resolved');
    expect(audits('event.results_exception_granted', ev.id)).toBe(1);
    for (const m of [olive, otto]) expect(mails('event_results_exception_granted', m), m).toBe(1);
    expect((await get(olive, `${ev.base}/manage`)).text).not.toContain(badge);
    const owedResults = eventServiceModule.eventActionSource.itemsFor({ memberId: olive, slug: 'rx_olive' })
      .flatMap((i) => i.options.map((o) => o.href)).filter((h) => h === `${ev.base}/results`);
    expect(owedResults).toEqual([]);

    // Submitted twice: the same redirect, nothing more written or sent.
    expect((await post(admin, `/admin/work-queue/${itemId}/results-exception/grant`, {}, true)).status).toBe(303);
    expect(audits('event.results_exception_granted', ev.id)).toBe(1);
    expect(mails('event_results_exception_granted', olive)).toBe(1);
  });

  // Defect caught: a decline excuses the division anyway, does not tell the
  // organizers why, is taken without a reason, or leaves the division
  // impossible to ask about again.
  it('declines with the reason sent to every organizer, leaving the division owed and open to a new request', async () => {
    const ev = seedEvent({ endDaysAgo: 25 });
    const sent = await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Combined on the day.' });
    expect(sent.status).toBe(303);
    const itemId = queueItemFor(ev.id);

    expect((await post(admin, `/admin/work-queue/${itemId}/results-exception/decline`, { reason: '' }, true)).status).toBe(422);
    expect(one<{ status: string }>('SELECT status FROM event_results_exceptions WHERE event_id = ?', ev.id).status).toBe('requested');

    const res = await post(admin, `/admin/work-queue/${itemId}/results-exception/decline`, { reason: 'Upload the doubles placings you have.' }, true);
    expect(res.status).toBe(303);
    expect(one<{ status: string; decline_reason: string }>('SELECT status, decline_reason FROM event_results_exceptions WHERE event_id = ?', ev.id))
      .toEqual({ status: 'declined', decline_reason: 'Upload the doubles placings you have.' });
    expect(audits('event.results_exception_declined', ev.id)).toBe(1);
    for (const m of [olive, otto]) {
      const body = one<{ body_text: string }>("SELECT body_text FROM outbox_emails WHERE template_key = 'event_results_exception_declined' AND recipient_member_id = ?", m).body_text;
      expect(body, m).toContain('Upload the doubles placings you have.');
    }
    expect((await get(olive, `${ev.base}/manage`)).text).toContain('Sanctioning requirements not met');
    const again = await get(olive, `${ev.base}/results/exception`);
    expect(again.status).toBe(200);
    expect(again.text).toContain(`value="${ev.doubles}"`);
  });

  // Defect caught: a declined request's closed item says it was declined and
  // never why, or shows the request's internal id as the reason; or another
  // administrator deciding from an old page is sent away with no answer.
  it('shows the reason on the closed item, and answers a later decision with that page', async () => {
    const ev = seedEvent({ endDaysAgo: 25 });
    await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Combined on the day.' });
    const itemId = queueItemFor(ev.id);
    const exceptionId = one<{ id: string }>('SELECT id FROM event_results_exceptions WHERE event_id = ?', ev.id).id;
    const declineReason = 'Two teams finished, so send their placings.';
    expect((await post(admin, `/admin/work-queue/${itemId}/results-exception/decline`, { reason: declineReason }, true)).status).toBe(303);
    const other = withDb((db) => insertMember(db, { id: 'rx-admin-late', slug: 'rx_admin_late', display_name: 'Admin Late', login_email: 'rx-admin-late@example.com', is_admin: 1 }));
    const late = await post(other, `/admin/work-queue/${itemId}/results-exception/grant`, {}, true);
    expect(late.status).toBe(404);
    for (const html of [late.text, (await get(other, `/admin/work-queue/${itemId}`, true)).text]) {
      expect(html).toContain(declineReason);
      expect(html).toContain('Admin Ann');
      expect(html).not.toContain(exceptionId);
    }
    expect(one<{ status: string }>('SELECT status FROM event_results_exceptions WHERE id = ?', exceptionId).status).toBe('declined');
  });

  // Defect caught: an administrator who organizes the event decides their own
  // request, or a member who is not an administrator reaches the decision.
  it('refuses an administrator who organizes the event, and a non-administrator', async () => {
    const organizingAdmin = withDb((db) => insertMember(db, { id: `rx-oa-${seq}`, slug: `rx_oa_${seq}`, display_name: 'Org Admin', login_email: `rx-oa-${seq}@example.com`, is_admin: 1 }));
    const ev = seedEvent({ organizers: [olive, organizingAdmin] });
    await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Combined on the day.' });
    const itemId = queueItemFor(ev.id);
    expect((await post(organizingAdmin, `/admin/work-queue/${itemId}/results-exception/grant`, {}, true)).status).toBe(422);
    expect((await post(olive, `/admin/work-queue/${itemId}/results-exception/grant`, {})).status).not.toBe(303);
    expect(one<{ status: string }>('SELECT status FROM event_results_exceptions WHERE event_id = ?', ev.id).status).toBe('requested');
    // The positive control: an administrator who does not organize it may.
    expect((await post(admin, `/admin/work-queue/${itemId}/results-exception/grant`, {}, true)).status).toBe(303);
  });
});

describe('a request whose competition or event goes away', () => {
  /**
   * A sanctioned event over but not completed, so its organizers can still
   * change it, with a request waiting for each of its two divisions.
   */
  async function twoWaiting() {
    const ev = seedEvent();
    withDb((db) => {
      db.prepare("UPDATE events SET status = 'closed' WHERE id = ?").run(ev.id);
      db.prepare('DELETE FROM event_result_entries WHERE event_id = ?').run(ev.id);
      db.prepare('DELETE FROM event_results_uploads WHERE event_id = ?').run(ev.id);
    });
    const ask = async (division: string): Promise<string> => {
      expect((await post(olive, `${ev.base}/results/exception`, { discipline_id: division, reason: 'Nobody entered.' })).status).toBe(303);
      return one<{ id: string }>(`SELECT q.id FROM work_queue_items q JOIN event_results_exceptions x ON x.id = q.reason_text
        WHERE q.task_type = 'results_exception_request' AND x.discipline_id = ?`, division).id;
    };
    return { ev, singlesItem: await ask(ev.singles), doublesItem: await ask(ev.doubles) };
  }
  const itemRow = (id: string) => one<{ status: string; resolved_by_member_id: string | null; reason_text: string }>(
    'SELECT status, resolved_by_member_id, reason_text FROM work_queue_items WHERE id = ?', id);
  const decided = () => ({
    audits: count("SELECT COUNT(*) c FROM audit_entries WHERE action_type IN ('event.results_exception_granted', 'event.results_exception_declined')"),
    mail: count("SELECT COUNT(*) c FROM outbox_emails WHERE template_key LIKE 'event_results_exception_%'"),
    granted: count("SELECT COUNT(*) c FROM event_results_exceptions WHERE status <> 'requested'"),
  });

  // Defect caught: a request whose competition was removed stays in the queue,
  // where no administrator can decide or close it; or removing one competition
  // also closes the request still waiting on another.
  it.each([
    ['an organizer', () => olive, (ev: Seeded) => `${ev.base}/divisions/${ev.doubles}/remove`, { confirmed: '1' }, false],
    ['an administrator', () => admin, (ev: Seeded) => `/admin/events/${ev.id}/divisions/${ev.doubles}/remove/confirm`, { reason: 'Never ran' }, true],
  ] as Array<[string, () => string, (ev: Seeded) => string, Record<string, string>, boolean]>)(
    'closes only the removed competition\'s item when %s removes it', async (_who, actor, path, body, isAdmin) => {
      const { ev, singlesItem, doublesItem } = await twoWaiting();
      expect((await post(actor(), path(ev), body, isAdmin)).status).toBe(303);
      expect(count('SELECT COUNT(*) c FROM event_disciplines WHERE id = ?', ev.doubles)).toBe(0);
      const closed = itemRow(doublesItem);
      expect(closed.status).not.toBe('open');
      expect(closed.resolved_by_member_id).toBe(actor());
      // The member's own words never land on the closed item.
      expect(closed.reason_text).not.toContain('Nobody entered.');
      expect(itemRow(singlesItem).status).toBe('open');
      // The positive control: the other competition's request is still decided.
      expect((await post(admin, `/admin/work-queue/${singlesItem}/results-exception/grant`, {}, true)).status).toBe(303);
      expect(one<{ status: string }>('SELECT status FROM event_results_exceptions WHERE discipline_id = ?', ev.singles).status).toBe('granted');
    });

  // Defect caught: a request stays in the queue though the competition now has
  // its results, so an administrator is asked to excuse what was sent; or
  // publishing one competition's results drops the request waiting on another;
  // or nothing on record says which request went.
  it('deletes only the request of a competition whose results are published, naming it by id alone', async () => {
    const { ev, singlesItem, doublesItem } = await twoWaiting();
    const requestOf = (division: string) => one<{ id: string } | undefined>('SELECT id FROM event_results_exceptions WHERE discipline_id = ?', division)?.id;
    const [singlesRequest, doublesRequest] = [requestOf(ev.singles), requestOf(ev.doubles)];
    const title = one<{ name: string }>('SELECT name FROM event_disciplines WHERE id = ?', ev.doubles).name;
    const csv = `competition,sport,place,player\n${title},,1,Una Unregistered\n`;
    const res = await request(createApp()).post(`${ev.base}/results`).set('Cookie', cookieFor(olive))
      .field('results_text', csv).field('filename', 'r.csv').field('step', 'commit').field('accept:0', '2|una unregistered');
    expect(res.status).toBe(303);
    expect([requestOf(ev.singles), requestOf(ev.doubles)]).toEqual([singlesRequest, undefined]);
    expect(itemRow(singlesItem).status).toBe('open');
    expect(itemRow(doublesItem).status).not.toBe('open');
    expect(itemRow(doublesItem).resolved_by_member_id).toBe(olive);

    const uploaded = one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'event.results_uploaded' AND entity_id = ?", ev.id).metadata_json;
    expect((JSON.parse(uploaded) as { exceptions_deleted: unknown }).exceptions_deleted)
      .toEqual([{ exception_id: doublesRequest, discipline_id: ev.doubles }]);
    expect(uploaded).not.toContain('Nobody entered.');
    // The closed item still opens, and the other request is still decided.
    const closed = await get(admin, `/admin/work-queue/${doublesItem}`, true);
    expect(closed.status).toBe(200);
    expect(closed.text).not.toContain(doublesRequest!);
    expect((await post(admin, `/admin/work-queue/${singlesItem}/results-exception/grant`, {}, true)).status).toBe(303);

    // A decided one stays on record when that competition's results come after all.
    const singlesTitle = one<{ name: string }>('SELECT name FROM event_disciplines WHERE id = ?', ev.singles).name;
    const late = await request(createApp()).post(`${ev.base}/results`).set('Cookie', cookieFor(olive))
      .field('results_text', `competition,sport,place,player\n${singlesTitle},,1,Una Unregistered\n`)
      .field('filename', 'late.csv').field('step', 'commit').field('accept:0', '2|una unregistered');
    expect(late.status).toBe(303);
    expect(one('SELECT status, decided_by_member_id FROM event_results_exceptions WHERE discipline_id = ?', ev.singles))
      .toEqual({ status: 'granted', decided_by_member_id: admin });
  });

  // Defect caught: an organizer whose form was open while a co-organizer
  // published the last results is moved on in silence, believing the request
  // was sent.
  it('tells an organizer whose request was not sent because nothing is owed any more', async () => {
    const ev = seedEvent();
    expect((await get(olive, `${ev.base}/results/exception`)).status).toBe(200);
    withDb((db) => {
      const up = insertResultsUpload(db, ev.id, otto);
      insertResultEntry(db, ev.id, up, ev.doubles);
    });
    const res = await post(olive, `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Nobody entered.' });
    expect([res.status, res.headers.location]).toEqual([303, `${ev.base}/results`]);
    const landed = await request(createApp()).get(`${ev.base}/results`)
      .set('Cookie', [cookieFor(olive), flashCookieOf(res)].join('; '));
    expect(landed.text).toContain('class="form-error-banner"');
    expect(count('SELECT COUNT(*) c FROM event_results_exceptions WHERE event_id = ?', ev.id)).toBe(0);
  });

  // Defect caught: once a competition is removed, nothing on record says which
  // request went with it; or the organizer's own reason is copied into a log
  // that is never erased.
  it('names the request deleted with a competition in the audit entry, by id alone', async () => {
    const { ev } = await twoWaiting();
    const requestId = one<{ id: string }>('SELECT id FROM event_results_exceptions WHERE discipline_id = ?', ev.doubles).id;
    const remove = (division: string) => post(olive, `${ev.base}/divisions/${division}/remove`, { confirmed: '1' });
    expect((await remove(ev.doubles)).status).toBe(303);
    const removal = (division: string) => one<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'event.division_removed' AND json_extract(metadata_json, '$.division_id') = ?", division,
    ).metadata_json;
    expect(removal(ev.doubles)).toContain(requestId);
    expect(removal(ev.doubles)).not.toContain('Nobody entered.');
    // A competition nobody asked about names no request.
    const plain = withDb((db) => insertDiscipline(db, ev.id, { name: `Mixed Doubles ${seq}`, sort_order: 3 }));
    expect((await remove(plain)).status).toBe(303);
    expect(JSON.parse(removal(plain))).toMatchObject({ results_exception_id: null });
  });

  // Defect caught: an event deleted or canceled leaves its requests in the
  // queue; or an administrator still holding the page grants one, recording a
  // decision and emailing the organizers about an event that is over.
  it.each(['delete', 'cancel'])('closes every item and takes no decision from an old page: %s', async (action) => {
    const { ev, singlesItem, doublesItem } = await twoWaiting();
    expect((await post(olive, `${ev.base}/${action}`, { confirmed: '1', reason: 'It never ran' })).status).toBe(303);
    expect(count("SELECT COUNT(*) c FROM events WHERE id = ? AND status = 'closed'", ev.id)).toBe(0);
    for (const item of [singlesItem, doublesItem]) {
      expect(itemRow(item).status).not.toBe('open');
      expect(itemRow(item).resolved_by_member_id).toBe(olive);
    }
    const before = decided();
    const granted = await post(admin, `/admin/work-queue/${singlesItem}/results-exception/grant`, {}, true);
    const declined = await post(admin, `/admin/work-queue/${doublesItem}/results-exception/decline`, { reason: 'Seen on an old page' }, true);
    expect(decided()).toEqual(before);
    // Each is answered by its own closed item, saying who closed it.
    for (const res of [granted, declined]) {
      expect(res.status).toBe(404);
      expect(res.text).toContain('<dt>Closed By</dt>');
      expect(res.text).toContain('Member rx-olive');
    }
    // Nobody decided the request, so its closed item records no decision.
    for (const item of [singlesItem, doublesItem]) {
      expect(withDb((db) => db.prepare('SELECT decision_label FROM work_queue_items WHERE id = ?').get(item)))
        .toEqual({ decision_label: null });
    }
  });
});

describe('what the administrator is told about the organizers\' email', () => {
  const setMailbox = (memberId: string, status: 'ok' | 'bounced') =>
    withDb((db) => db.prepare('UPDATE members SET email_status = ? WHERE id = ?').run(status, memberId));
  const decisions: Array<[string, string, Record<string, string>]> = [
    ['grant', 'event_results_exception_granted', {}],
    ['decline', 'event_results_exception_declined', { reason: 'Upload what you have.' }],
  ];

  async function requested(organizers: string[]) {
    const ev = seedEvent({ organizers });
    expect((await post(organizers[0], `${ev.base}/results/exception`, { discipline_id: ev.doubles, reason: 'Nobody entered.' })).status).toBe(303);
    return { ev, itemId: queueItemFor(ev.id) };
  }

  // Defect caught: the administrator is told the organizers were emailed when
  // the only organizer's address bounces and nothing was queued; or the repeat
  // answers from the address as it is now, not from what the first submit left.
  it.each(decisions)('claims no email when the only organizer cannot receive one: %s, and its repeat', async (action, template, body) => {
    const solo = makeMember(`rx-bounced-${action}`);
    setMailbox(solo, 'bounced');
    const { itemId } = await requested([solo]);
    const path = `/admin/work-queue/${itemId}/results-exception/${action}`;
    const first = await post(admin, path, body, true);
    expect(first.status).toBe(303);
    expect(mails(template, solo)).toBe(0);
    expect(flashValueOf(first)).toBe('work_queue_resolved:quiet');

    setMailbox(solo, 'ok');
    expect(flashValueOf(await post(admin, path, body, true))).toBe('work_queue_resolved:quiet');
    expect(mails(template, solo)).toBe(0);
  });

  // Defect caught: one organizer's bounced address hides the email another
  // did get; or a repeat reads a later decision on another division of the
  // same event, which reached nobody, in place of its own.
  it.each(decisions)('reports the email when one of two organizers was sent it: %s, and its repeat', async (action, template, body) => {
    const reached = makeMember(`rx-a-reached-${action}`);
    const bounced = makeMember(`rx-z-bounced-${action}`);
    setMailbox(bounced, 'bounced');
    const { ev, itemId } = await requested([reached, bounced]);
    const path = `/admin/work-queue/${itemId}/results-exception/${action}`;
    expect(flashValueOf(await post(admin, path, body, true))).toBe('work_queue_resolved:notified');
    expect([mails(template, reached), mails(template, bounced)]).toEqual([1, 0]);

    const mixed = withDb((db) => insertDiscipline(db, ev.id, { name: `Mixed Doubles ${seq}`, sort_order: 3 }));
    expect((await post(reached, `${ev.base}/results/exception`, { discipline_id: mixed, reason: 'Nobody entered.' })).status).toBe(303);
    setMailbox(reached, 'bounced');
    const later = await post(admin, `/admin/work-queue/${queueItemFor(ev.id)}/results-exception/${action}`, body, true);
    expect(flashValueOf(later)).toBe('work_queue_resolved:quiet');

    expect(flashValueOf(await post(admin, path, body, true))).toBe('work_queue_resolved:notified');
    expect([mails(template, reached), mails(template, bounced)]).toEqual([1, 0]);
  });
});
