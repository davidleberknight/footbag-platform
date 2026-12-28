/**
 * One work-queue item's own page: GET /admin/work-queue/:id, and where each
 * action taken from it returns the administrator.
 *
 * The page opens with the type's declared what, why and what to do, and offers
 * the item's actions, or only Return to the Queue while it is parked. A closing
 * action returns to the list in the state the administrator was working in; a
 * non-closing one returns to the page it was taken on. A refusal re-renders the
 * item's page at 422 still carrying that state. Both confirm pages cancel back
 * to the item. A closed item is shown read-only: what it was, how it was closed
 * and by whom, with nothing to act on. An unknown id is not found.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember, insertMemberAnnouncement, insertWorkQueueItem, insertLegacyMember, insertNewsItem, createTestSessionJwt,
  insertEvent, insertDiscipline, insertEventResultsException,
} from '../fixtures/factories';
import { WORK_QUEUE_TASK_TYPES } from '../../src/services/workQueueTaskTypes';

const { dbPath } = setTestEnv('4400');

const ADMIN = 'wqi_admin';
const MEMBER = 'wqi_member';
const REQUESTER = 'wqi_requester';
const LOST_ADMIN = 'wqi_lost_admin';

let createApp: Awaited<ReturnType<typeof importApp>>;

function cookieFor(memberId: string, role: 'admin' | 'member' = 'admin'): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId, role })}`;
}

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Undo the attribute escaping the templates apply, so a link reads as the browser follows it. */
function decodeAttr(value: string): string {
  return value.replace(/&amp;/g, '&').replace(/&#x3D;/g, '=').replace(/&#x27;/g, "'").replace(/&quot;/g, '"');
}

/** Text as the templates escape it in element content. */
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/`/g, '&#x60;').replace(/=/g, '&#x3D;');
}

function hrefsOf(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map((m) => decodeAttr(m[1]));
}

/** The work-queue forms on a page, leaving out the site frame's own (log out). */
function formActionsOf(html: string): string[] {
  return [...html.matchAll(/<form[^>]*action="([^"]*)"/g)]
    .map((m) => decodeAttr(m[1]))
    .filter((action) => action.startsWith('/admin/work-queue'));
}

// The review and resolution notes stop at 500 characters, so one past it is
// the shortest note an administrator can type that is refused.
const NOTE_ONE_PAST_LIMIT = 'x'.repeat(501);

/** The value of one hidden field inside the form posting to `action`. */
function hiddenValueIn(html: string, action: string, name: string): string | undefined {
  const start = html.indexOf(`action="${action}"`);
  if (start < 0) return undefined;
  const form = html.slice(start, html.indexOf('</form>', start));
  const m = form.match(new RegExp(`name="${name}" value="([^"]*)"`));
  return m ? decodeAttr(m[1]) : undefined;
}

function itemPage(id: string, query = '') {
  return request(createApp()).get(`/admin/work-queue/${id}${query}`).set('Cookie', cookieFor(ADMIN));
}

function post(path: string, body: Record<string, string>) {
  return request(createApp()).post(path).set('Cookie', cookieFor(ADMIN)).type('form').send(body);
}

function seedReconciliation(entityId: string): string {
  return withDb((db) => insertWorkQueueItem(db, {
    task_type: 'reconciliation_discrepancy', entity_type: 'reconciliation_issue', entity_id: entityId,
  }));
}

function seedLossAlert(): string {
  return withDb((db) => insertWorkQueueItem(db, {
    task_type: 'admin_loss_recruitment', entity_type: 'member', entity_id: LOST_ADMIN,
  }));
}

function seedLinkHelp(parked = false): string {
  return withDb((db) => insertWorkQueueItem(db, {
    task_type: 'member_link_help_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
    reason_text: JSON.stringify({ statement: 'Those old records are mine.', is_dispute: false }),
    ...(parked
      ? { parked_at: '2026-01-02T00:00:00.000Z', parked_by_member_id: ADMIN, park_reason: 'Waiting on the old site owner.' }
      : {}),
  }));
}

function statusOf(id: string): string {
  return withDb((db) => (db.prepare('SELECT status FROM work_queue_items WHERE id = ?').get(id) as { status: string }).status);
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN, slug: 'wqi_admin', display_name: 'Item Admin', login_email: 'wqi-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER, slug: 'wqi_member', display_name: 'Item Member', login_email: 'wqi-member@example.com' });
  insertMember(db, { id: REQUESTER, slug: 'wqi_requester', display_name: 'Item Requester', real_name: 'Item Requester', login_email: 'wqi-requester@example.com' });
  insertMember(db, { id: LOST_ADMIN, slug: 'wqi_lost_admin', display_name: 'Item Lost Admin', login_email: 'wqi-lost@example.com' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => db.prepare('DELETE FROM work_queue_items').run());
});

describe('GET /admin/work-queue/:id', () => {
  // Defect caught: a signed-out visitor or a member reads an item's evidence.
  it('sends a signed-out visitor to log in and refuses a member who is not an administrator', async () => {
    const id = seedReconciliation('ri-gate');
    const anon = await request(createApp()).get(`/admin/work-queue/${id}`);
    expect(anon.status).toBe(302);
    expect(anon.headers.location).toMatch(/^\/login/);
    const member = await request(createApp()).get(`/admin/work-queue/${id}`).set('Cookie', cookieFor(MEMBER, 'member'));
    expect(member.status).toBe(403);
  });

  // Defect caught: an item's page opens on another type's brief, or none, so
  // the administrator has to guess what the item asks of them.
  it("opens with the item's own declared what, why and what to do", async () => {
    const recon = seedReconciliation('ri-brief');
    const loss = seedLossAlert();
    for (const [id, type, other] of [
      [recon, 'reconciliation_discrepancy', 'admin_loss_recruitment'],
      [loss, 'admin_loss_recruitment', 'reconciliation_discrepancy'],
    ] as const) {
      const res = await itemPage(id);
      expect(res.status, type).toBe(200);
      const { what, why, todo } = WORK_QUEUE_TASK_TYPES[type].brief;
      for (const line of [what, why, todo]) {
        expect(res.text, `${type} brief`).toContain(`<p>${escapeText(line)}</p>`);
      }
      expect(res.text, `${type} shows no other type's brief`)
        .not.toContain(escapeText(WORK_QUEUE_TASK_TYPES[other].brief.what));
    }
  });

  // Defect caught: the back link drops the view the item was opened from, so
  // every item worked costs the administrator their filters.
  it('leads back to the list in the state it was opened from', async () => {
    const id = seedReconciliation('ri-back');
    const res = await itemPage(id, '?kind=housekeeping&topic=finance&page=2');
    expect(res.status).toBe(200);
    expect(hrefsOf(res.text)).toContain('/admin/work-queue?kind=housekeeping&topic=finance&page=2');
  });

  // Defect caught: an id naming no item renders an empty page, open or closed.
  it('is not found for an unknown id, while an open and a closed item render', async () => {
    expect((await itemPage(seedReconciliation('ri-open'))).status).toBe(200);
    const closed = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'reconciliation_discrepancy', entity_type: 'reconciliation_issue', entity_id: 'ri-closed',
      status: 'resolved', resolved_at: '2026-01-03T00:00:00.000Z', resolved_by_member_id: ADMIN,
    }));
    const res = await itemPage(closed);
    expect(res.status).toBe(200);
    expect(formActionsOf(res.text), 'a settled matter invites no second decision').toEqual([]);
    expect(hrefsOf(res.text)).not.toContain('/admin/payments/reconciliation');
    expect((await itemPage('wq-no-such-item')).status).toBe(404);
  });

  // Defect caught: a parked item offers its decisions, so it is settled while
  // it should be waiting; or an unparked one loses them.
  it('offers only Return to the Queue on a parked item, and the actions on one that is not', async () => {
    const parked = seedLinkHelp(true);
    const parkedRes = await itemPage(parked);
    expect(parkedRes.status).toBe(200);
    expect(formActionsOf(parkedRes.text)).toEqual([`/admin/work-queue/${parked}/unpark`]);

    withDb((db) => db.prepare('DELETE FROM work_queue_items').run());
    const working = seedLinkHelp(false);
    const workingActions = formActionsOf((await itemPage(working)).text);
    expect(workingActions).not.toContain(`/admin/work-queue/${working}/unpark`);
    expect(workingActions).toContain(`/admin/work-queue/${working}/claim`);
    expect(workingActions).toContain(`/admin/work-queue/${working}/link-help/reject`);
    expect(workingActions).toContain(`/admin/work-queue/${working}/park`);
  });

  // Defect caught: the item route registered before the parked page reads
  // "parked" as an item id and answers not-found for the parked listing.
  it('serves the parked listing at its own address, not as an item', async () => {
    const parked = seedLinkHelp(true);
    const res = await request(createApp()).get('/admin/work-queue/parked').set('Cookie', cookieFor(ADMIN));
    expect(res.status).toBe(200);
    expect(formActionsOf(res.text)).toContain(`/admin/work-queue/${parked}/unpark`);
  });
});

describe('a closed item', () => {
  const UTC_TIME = expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC$/) as string;

  /** The label-and-value pairs the page opens with. */
  const factsOf = (html: string): Record<string, string> => Object.fromEntries(
    [...html.matchAll(/<dt>([^<]*)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)].map((m) => [m[1], m[2].trim()]),
  );

  // Defect caught: nobody can read back how a request was settled, or its page
  // still offers a decision, or it repeats the member's own message.
  it('shows how a request was resolved, with nothing to act on and without the message', async () => {
    const words = 'My private reason for asking.';
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_contact_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      reason_text: `Other: ${words}`, detail_text: words,
    }));
    expect((await itemPage(id)).text, 'the open item shows the message').toContain(words);
    const note = 'Asked the club & its leader.\nThey will write back.';
    const closing = await post(`/admin/work-queue/${id}/resolve`, { decision_label: 'out_of_scope', resolution_note: note });
    expect(closing.status).toBe(303);

    // The ask link in an old address must not open a composer on it either.
    const res = await itemPage(id, '?kind=waiting&ask=1');
    expect(res.status).toBe(200);
    expect(res.text).toContain(escapeText(WORK_QUEUE_TASK_TYPES.member_contact_request.brief.what));
    expect(hrefsOf(res.text)).toContain('/members/wqi_requester');
    const facts = factsOf(res.text);
    expect(facts).toMatchObject({
      Status: 'Resolved', 'Closed By': 'Item Admin', 'Closed At': UTC_TIME, Decision: 'Out of scope',
    });
    expect(facts.Reason.replace(/\s+/g, ' ')).toBe('Asked the club &amp; its leader. They will write back.');
    expect(res.text).not.toContain(words);
    expect(formActionsOf(res.text)).toEqual([]);
    expect(hrefsOf(res.text)).toContain('/admin/work-queue?kind=waiting');
  });

  // Defect caught: a dismissed review is missing from the record, or its page
  // claims a decision nobody made.
  it('shows a dismissed item with the note that closed it and no decision', async () => {
    const id = seedLossAlert();
    expect((await post(`/admin/work-queue/${id}/dismiss`, { note: 'Recruiting started.' })).status).toBe(303);
    const res = await itemPage(id);
    expect(res.status).toBe(200);
    expect(factsOf(res.text)).toEqual({
      Status: 'Dismissed', 'Closed By': 'Item Admin', 'Closed At': UTC_TIME, Reason: 'Recruiting started.',
    });
    expect(formActionsOf(res.text)).toEqual([]);
  });

  // Defect caught: an item no administrator settled names nobody, or blames one.
  it('names the platform where no administrator closed the item', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: 'ann-gone',
      status: 'dismissed', resolved_at: '2026-01-04T14:05:06.000Z',
      reason_text: 'Closed: the member withdrew the announcement.',
    }));
    const res = await itemPage(id);
    expect(res.status).toBe(200);
    expect(factsOf(res.text)).toEqual({
      Status: 'Dismissed', 'Closed By': 'The platform', 'Closed At': '2026-01-04 14:05:06 UTC',
      Reason: 'Closed: the member withdrew the announcement.',
    });
  });

  // Defect caught: a member reads how an administrator settled someone's matter.
  it('is refused to a signed-out visitor and to a member who is not an administrator', async () => {
    const id = seedLossAlert();
    expect((await post(`/admin/work-queue/${id}/dismiss`, { note: 'Recruiting started.' })).status).toBe(303);
    const anon = await request(createApp()).get(`/admin/work-queue/${id}`);
    expect(anon.status).toBe(302);
    expect(anon.headers.location).toMatch(/^\/login/);
    const member = await request(createApp()).get(`/admin/work-queue/${id}`).set('Cookie', cookieFor(MEMBER, 'member'));
    expect(member.status).toBe(403);
    expect(member.text).not.toContain('Recruiting started.');
  });

  // Defect caught: now that its page opens, a closed item can be decided again.
  it('refuses every action on a closed item and leaves it as it was closed', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_link_help_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      status: 'resolved', resolved_at: '2026-01-03T00:00:00.000Z', resolved_by_member_id: ADMIN,
      reason_text: 'Rejected: no match.',
    }));
    const row = () => withDb((db) => db.prepare('SELECT * FROM work_queue_items WHERE id = ?').get(id));
    const before = row();
    for (const [action, body] of [
      ['link-help/approve', { target_legacy_member_id: '', target_historical_person_id: '', reason: '', pick: 'search:account', pick_q: 'Old' }],
      ['link-help/reject', { reason: 'Again.' }],
      ['park', { note: 'Waiting.' }],
      ['resolve', { decision_label: 'denied', resolution_note: 'Again.' }],
      ['dismiss', { note: 'Again.' }],
    ] as const) {
      const res = await post(`/admin/work-queue/${id}/${action}`, body);
      expect(res.status, action).toBe(404);
      expect(res.text, action).not.toContain('class="work-queue-item"');
    }
    expect(row()).toEqual(before);
  });

  // Defect caught: an administrator upholding a dispute a colleague has just
  // closed is told a member does not exist, rather than that the item is closed.
  it('answers a dispute decision on a closed item as it answers an approval', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_link_help_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      status: 'resolved', resolved_at: '2026-01-03T00:00:00.000Z', resolved_by_member_id: ADMIN,
      reason_text: JSON.stringify({
        statement: 'Mine.', is_dispute: true,
        disputed_legacy_member_ids: ['L1'], disputed_historical_person_ids: [],
      }),
    }));
    const refusalOf = (html: string) => html.match(/<div class="form-error-banner"[^>]*>([\s\S]*?)<\/div>/)?.[1]?.trim();
    const approval = await post(`/admin/work-queue/${id}/link-help/approve/confirm`, {
      target_legacy_member_id: 'L1', target_historical_person_id: '', reason: 'because',
    });
    expect(approval.status).toBe(404);
    const refusal = refusalOf(approval.text);
    expect(refusal).toBeTruthy();
    for (const [action, body] of [
      ['link-help/dispute-revert', { disputed_record: 'account:L1', reason: 'because' }],
      ['link-help/dispute-revert/confirm', { target_legacy_member_id: 'L1', reason: 'because' }],
    ] as const) {
      const res = await post(`/admin/work-queue/${id}/${action}`, body);
      expect(res.status, action).toBe(404);
      expect(refusalOf(res.text), action).toBe(refusal);
    }
  });
});

describe('what an item page tells the administrator', () => {
  // Defect caught: the page tells the administrator to park an item that
  // offers no way to park it.
  it('speaks of parking only where the page offers it', async () => {
    const instructionsOf = (html: string) => {
      const start = html.indexOf('admin-instructions');
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf('class="work-queue-item"', start));
    };
    const parkable = seedLinkHelp();
    const withPark = await itemPage(parkable);
    expect(formActionsOf(withPark.text)).toContain(`/admin/work-queue/${parkable}/park`);
    expect(instructionsOf(withPark.text)).toMatch(/\bpark it\b/i);

    const fixed = seedReconciliation('ri_no_park');
    const withoutPark = await itemPage(fixed);
    expect(formActionsOf(withoutPark.text)).not.toContain(`/admin/work-queue/${fixed}/park`);
    expect(instructionsOf(withoutPark.text)).not.toMatch(/\bpark it\b/i);
  });

  // Defect caught: a flagged photo is labelled with the database's own code.
  it('names a flagged photo or video in words, not by its record code', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'media_flag_review', entity_type: 'media_item', entity_id: 'mi_label',
    }));
    const res = await itemPage(id);
    expect(res.status).toBe(200);
    expect(res.text).toContain('mi_label');
    expect(res.text).not.toContain('media_item');
  });
});

describe('where an action returns the administrator', () => {
  // Defect caught: closing an item returns to its own page, which has nothing
  // left to do, or to an unfiltered list.
  it('returns from a closing action to the list in the state it carried', async () => {
    const id = seedLossAlert();
    const page = await itemPage(id, '?kind=team_alert');
    const action = `/admin/work-queue/${id}/dismiss`;
    expect(formActionsOf(page.text)).toContain(action);
    const res = await post(action, {
      note: 'Recruiting started.', kind: hiddenValueIn(page.text, action, 'kind')!,
      topic: '', unclaimed: '', page: '', from: hiddenValueIn(page.text, action, 'from')!,
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/admin/work-queue?kind=team_alert');
    expect(statusOf(id)).not.toBe('open');
  });

  // Defect caught: parking from an item's page throws the reader back to the
  // list, away from the item they were working.
  it("returns from a park taken on the item's page to that page, with the list state", async () => {
    const id = seedLinkHelp(false);
    const res = await post(`/admin/work-queue/${id}/park`, {
      note: 'Waiting on the old site owner.', kind: 'waiting', topic: 'membership', unclaimed: '', page: '', from: 'item',
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/admin/work-queue/${id}?kind=waiting&topic=membership`);
  });

  // Defect caught: returning an item from the parked listing lands on the
  // working list, so a second parked item needs the listing found again.
  it('returns from Return to the Queue on the parked listing to that listing, and from the item page to the item', async () => {
    const fromList = seedLinkHelp(true);
    const listed = await post(`/admin/work-queue/${fromList}/unpark`, { from: 'parked' });
    expect(listed.status).toBe(303);
    expect(listed.headers.location).toBe('/admin/work-queue/parked');

    withDb((db) => db.prepare('DELETE FROM work_queue_items').run());
    const fromItem = seedLinkHelp(true);
    const page = await itemPage(fromItem, '?kind=waiting');
    const action = `/admin/work-queue/${fromItem}/unpark`;
    const res = await post(action, {
      kind: hiddenValueIn(page.text, action, 'kind')!, topic: '', unclaimed: '', page: '',
      from: hiddenValueIn(page.text, action, 'from')!,
    });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/admin/work-queue/${fromItem}?kind=waiting`);
  });

  // Defect caught: a refused action re-renders the list, or drops the list
  // state, so the corrected resubmission lands somewhere else.
  it("re-renders the item's page at 422 on a refusal, still carrying the list state, and the corrected form closes the item", async () => {
    const id = seedLossAlert();
    const action = `/admin/work-queue/${id}/dismiss`;
    const refused = await post(action, {
      note: NOTE_ONE_PAST_LIMIT, kind: 'team_alert', topic: '', unclaimed: '', page: '', from: 'item',
    });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('class="work-queue-item"');
    expect(formActionsOf(refused.text)).toContain(action);
    expect(hiddenValueIn(refused.text, action, 'kind')).toBe('team_alert');
    expect(statusOf(id)).toBe('open');

    const retried = await post(action, {
      note: 'Recruiting started.', kind: hiddenValueIn(refused.text, action, 'kind')!,
      topic: '', unclaimed: '', page: '', from: 'item',
    });
    expect(retried.status).toBe(303);
    expect(retried.headers.location).toBe('/admin/work-queue?kind=team_alert');
  });

  // Defect caught: a malformed body on an item that has since closed answers
  // not-found, where every malformed form body is answered as a refusal.
  it('re-renders the list at 422 for a malformed body on an item no longer open', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'admin_loss_recruitment', entity_type: 'member', entity_id: LOST_ADMIN,
      status: 'dismissed', resolved_at: '2026-01-03T00:00:00.000Z', resolved_by_member_id: ADMIN,
    }));
    const res = await request(createApp())
      .post(`/admin/work-queue/${id}/dismiss`).set('Cookie', cookieFor(ADMIN)).type('form')
      .send('note=first&note=second&kind=team_alert&from=item');
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('class="work-queue-item"');
    // The list's kind links, which only the list page carries.
    expect(hrefsOf(res.text)).toContain('/admin/work-queue?kind=team_alert');
  });
});

describe('a refused decision keeps what the administrator typed', () => {
  /** The form posting to `action`, whole. */
  const formOf = (html: string, action: string): string => {
    const start = html.indexOf(`action="${action}"`);
    expect(start, action).toBeGreaterThan(-1);
    return html.slice(start, html.indexOf('</form>', start));
  };
  const boxIn = (form: string, name: string): string | undefined =>
    form.match(new RegExp(`<textarea[^>]*name="${name}"[^>]*>([\\s\\S]*?)</textarea>`))?.[1];

  // Defect caught: a refusal hands back an empty form, so up to 500 characters
  // the administrator wrote are gone and have to be written again; or they come
  // back in another action's box, where submitting it would do something else.
  it('puts the text back in the form it was typed in, whichever action refused it, and in no other', async () => {
    const seed = (o: Parameters<typeof insertWorkQueueItem>[1]) =>
      withDb((db) => insertWorkQueueItem(db, { created_by: MEMBER, ...o }));
    const eventId = withDb((db) => insertEvent(db, {
      status: 'pending_approval', sanction_status: 'pending', sanction_requested_by_member_id: MEMBER,
    }));
    const announcementId = withDb((db) => insertMemberAnnouncement(db, { member_id: REQUESTER, subject: 'Kept', body_text: 'Words' }));
    const exceptionId = withDb((db) => insertEventResultsException(
      db, eventId, insertDiscipline(db, eventId), MEMBER, { request_reason: 'No entries' },
    ));
    const cases: Array<[string, string, string]> = [
      [seed({ task_type: 'member_contact_request', entity_type: 'member', entity_id: MEMBER, reason_text: 'Other: hi', detail_text: 'hi' }), 'resolve', 'resolution_note'],
      [seedLossAlert(), 'dismiss', 'note'],
      [seedLinkHelp(), 'park', 'note'],
      [seed({ task_type: 'member_link_help_request', entity_type: 'member', entity_id: MEMBER, reason_text: JSON.stringify({ statement: 'Mine.', is_dispute: false }) }), 'link-help/reject', 'reason'],
      [seed({ task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: announcementId }), 'announcement/send-back', 'comment'],
      [seed({ task_type: 'sanction_request', entity_type: 'event', entity_id: eventId }), 'sanction/reject', 'reason'],
      [seed({ task_type: 'results_exception_request', entity_type: 'event', entity_id: eventId, reason_text: exceptionId }), 'results-exception/decline', 'reason'],
    ];
    for (const [id, action, field] of cases) {
      const path = `/admin/work-queue/${id}/${action}`;
      const res = await post(path, { decision_label: 'denied', [field]: NOTE_ONE_PAST_LIMIT });
      expect(res.status, action).toBe(422);
      expect(boxIn(formOf(res.text, path), field), action).toBe(NOTE_ONE_PAST_LIMIT);
      expect(res.text.split(NOTE_ONE_PAST_LIMIT).length - 1, `${action}: in one box only`).toBe(1);
      expect(statusOf(id), action).toBe('open');
    }
  });

  // Defect caught: the decision chosen beside a refused note is dropped, so the
  // corrected note is submitted with no decision and refused a second time.
  it('keeps the chosen decision, and resubmitting with the note shortened closes the item', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_contact_request', entity_type: 'member', entity_id: MEMBER, created_by: MEMBER,
      reason_text: 'Other: hi', detail_text: 'hi',
    }));
    const path = `/admin/work-queue/${id}/resolve`;
    const refused = await post(path, { decision_label: 'denied', resolution_note: NOTE_ONE_PAST_LIMIT });
    expect(refused.status).toBe(422);
    const chosen = [...formOf(refused.text, path).matchAll(/<option value="([^"]*)"[^>]*\sselected/g)].map((m) => m[1]);
    expect(chosen).toEqual(['denied']);
    expect((await post(path, { decision_label: chosen[0]!, resolution_note: 'Shorter.' })).status).toBe(303);
    expect(statusOf(id)).not.toBe('open');
  });

  // Defect caught: a refused dispute loses which record was chosen, on the form
  // or on its confirm step, so the administrator may uphold the wrong one.
  it('keeps the disputed record chosen, from the form and from the confirm step', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_link_help_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      reason_text: JSON.stringify({
        statement: 'Mine.', is_dispute: true,
        disputed_legacy_member_ids: ['LM-keep-a', 'LM-keep-b'], disputed_historical_person_ids: [],
        disputed_record_holders: { 'LM-keep-a': MEMBER, 'LM-keep-b': MEMBER },
      }),
    }));
    const path = `/admin/work-queue/${id}/link-help/dispute-revert`;
    const checkedIn = (html: string) => [...formOf(html, path).matchAll(/<input type="radio"[^>]*>/g)]
      .map((m) => m[0]).filter((tag) => /\schecked/.test(tag))
      .map((tag) => decodeAttr(tag.match(/value="([^"]*)"/)![1]!));
    const fromForm = await post(path, { disputed_record: 'account:LM-keep-b', reason: '' });
    expect(fromForm.status).toBe(422);
    expect(checkedIn(fromForm.text)).toEqual(['account:LM-keep-b']);
    const fromConfirm = await post(`${path}/confirm`, {
      target_legacy_member_id: 'LM-keep-b', target_historical_person_id: '', reason: NOTE_ONE_PAST_LIMIT,
    });
    expect(fromConfirm.status).toBe(422);
    expect(checkedIn(fromConfirm.text)).toEqual(['account:LM-keep-b']);
    expect(boxIn(formOf(fromConfirm.text, path), 'reason')).toBe(NOTE_ONE_PAST_LIMIT);
  });

  // Defect caught: the text put back is written into the page as markup.
  it('escapes what it puts back', async () => {
    const id = seedLossAlert();
    const typed = `</textarea><script>alert(1)</script>${NOTE_ONE_PAST_LIMIT}`;
    const path = `/admin/work-queue/${id}/dismiss`;
    const res = await post(path, { note: typed });
    expect(res.status).toBe(422);
    expect(res.text).not.toContain('<script>alert(1)</script>');
    expect(boxIn(formOf(res.text, path), 'note')).toBe(escapeText(typed));
  });
});

describe('acting on an item a colleague has just closed', () => {
  const refusalOf = (html: string) => html.match(/<div class="form-error-banner"[^>]*>([\s\S]*?)<\/div>/)?.[1]?.trim();

  // Defect caught: the second administrator is told only that something could
  // not be done, in different words for each button, and has to hunt for how
  // the item was settled.
  it('gives every action the same refusal, with how the item was closed on the same page', async () => {
    const closedAs = { status: 'resolved' as const, resolved_at: '2026-01-03T00:00:00.000Z', resolved_by_member_id: ADMIN };
    const linkHelp = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_link_help_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      ...closedAs, reason_text: 'Rejected: settled by a colleague.',
    }));
    const contact = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_contact_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      ...closedAs, reason_text: 'Note: settled by a colleague.',
    }));
    const attempts: Array<[string, string, Record<string, string>]> = [
      [linkHelp, 'link-help/approve', { target_legacy_member_id: '', target_historical_person_id: '' }],
      [linkHelp, 'link-help/approve', { target_legacy_member_id: '', target_historical_person_id: '', pick: 'open:account' }],
      [linkHelp, 'link-help/approve/confirm', { target_legacy_member_id: 'L1', target_historical_person_id: '' }],
      [linkHelp, 'link-help/reject', { reason: 'Again.' }],
      [linkHelp, 'link-help/dispute-revert', { disputed_record: 'account:L1', reason: 'because' }],
      [linkHelp, 'link-help/dispute-revert/confirm', { target_legacy_member_id: 'L1', reason: 'because' }],
      [linkHelp, 'park', { note: 'Waiting.' }],
      [linkHelp, 'unpark', {}],
      [linkHelp, 'dismiss', { note: 'Again.' }],
      [linkHelp, 'ask-member', { subject: 'S', body: 'B', expectedAnswerKind: 'acknowledge' }],
      [contact, 'resolve', { decision_label: 'denied', resolution_note: 'Again.' }],
    ];
    const refusals: Array<string | undefined> = [];
    for (const [id, action, body] of attempts) {
      const res = await post(`/admin/work-queue/${id}/${action}`, { kind: 'waiting', ...body });
      expect(res.status, action).toBe(404);
      expect(res.text, `${action} shows who closed it`).toMatch(/<dt>Closed By<\/dt>\s*<dd[^>]*>Item Admin<\/dd>/);
      expect(res.text, `${action} shows why`).toContain('settled by a colleague.');
      expect(formActionsOf(res.text), `${action} offers nothing to act on`).toEqual([]);
      expect(hrefsOf(res.text), `${action} keeps the list state`).toContain('/admin/work-queue?kind=waiting');
      refusals.push(refusalOf(res.text));
    }
    expect(refusals[0]).toBeTruthy();
    expect(refusals).toEqual(attempts.map(() => refusals[0]));
  });

  // Defect caught: an id that never existed, or an open item that is merely not
  // parked, is reported as closed.
  it('does not call an unknown item or an open one closed', async () => {
    const closed = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_link_help_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      status: 'resolved', resolved_at: '2026-01-03T00:00:00.000Z', resolved_by_member_id: ADMIN, reason_text: 'Done.',
    }));
    const closedRefusal = refusalOf((await post(`/admin/work-queue/${closed}/unpark`, {})).text);
    expect(closedRefusal).toBeTruthy();
    const open = seedLinkHelp(false);
    for (const [id, action] of [['wq-no-such-item', 'unpark'], ['wq-no-such-item', 'park'], [open, 'unpark']] as const) {
      const res = await post(`/admin/work-queue/${id}/${action}`, { note: '' });
      expect(res.status, `${id} ${action}`).toBe(404);
      expect(refusalOf(res.text), `${id} ${action}`).toBeTruthy();
      expect(refusalOf(res.text), `${id} ${action}`).not.toBe(closedRefusal);
    }
  });
});

describe('the confirm pages cancel back to the item', () => {
  // Defect caught: Cancel on a link approval leaves the item the approval was
  // started from, so the administrator loses their place and their filters.
  it('cancels a link approval to the item page, carrying the list state', async () => {
    const id = seedLinkHelp(false);
    withDb((db) => insertLegacyMember(db, {
      legacy_member_id: 'LM-wqi-cancel', real_name: 'Old Requester', display_name: 'Old Requester',
    }));
    const res = await post(`/admin/work-queue/${id}/link-help/approve`, {
      target_legacy_member_id: 'LM-wqi-cancel', target_historical_person_id: '', reason: '',
      kind: 'waiting', topic: 'membership', unclaimed: '', page: '', from: 'item',
    });
    expect(res.status).toBe(200);
    expect(hrefsOf(res.text)).toContain(`/admin/work-queue/${id}?kind=waiting&topic=membership`);
  });

  // Defect caught: Cancel on a revert preview leaves the dispute's item, the
  // one place the administrator can decide it some other way.
  it('cancels a dispute revert to the item page, carrying the list state', async () => {
    const holder = 'wqi_holder';
    const accountId = 'LM-wqi-dispute';
    withDb((db) => {
      insertMember(db, { id: holder, slug: 'wqi_holder', display_name: 'Item Holder', login_email: 'wqi-holder@example.com' });
      insertLegacyMember(db, {
        legacy_member_id: accountId, real_name: 'Disputed Old Account',
        claimed_by_member_id: holder, claimed_at: '2026-01-01T00:00:00.000Z',
      });
      db.prepare('UPDATE members SET legacy_member_id = ? WHERE id = ?').run(accountId, holder);
    });
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_link_help_request', entity_type: 'member', entity_id: REQUESTER, created_by: REQUESTER,
      reason_text: JSON.stringify({
        statement: 'That old account was mine.', is_dispute: true,
        disputed_legacy_member_ids: [accountId], disputed_historical_person_ids: [],
        disputed_record_holders: { [accountId]: holder },
      }),
    }));
    const res = await post(`/admin/work-queue/${id}/link-help/dispute-revert`, {
      disputed_record: `account:${accountId}`, reason: 'Upheld after review.',
      kind: 'waiting', topic: '', unclaimed: '1', page: '', from: 'item',
    });
    expect(res.status).toBe(200);
    expect(hrefsOf(res.text)).toContain(`/admin/work-queue/${id}?kind=waiting&unclaimed=1`);
  });
});

describe('text a person typed over several lines', () => {
  const LINES = 'Friday: warm-up\nSaturday: finals\n\n- bring a bag\n- bring water';

  // Defect caught: a schedule or a list the member typed line by line reads to
  // the administrator as one run-on sentence, so they decide on words that do
  // not look like the ones that will be published.
  it('is drawn with its line breaks, whatever kind of item carries it', async () => {
    const ids = withDb((db) => {
      const announcementId = insertMemberAnnouncement(db, { member_id: MEMBER, subject: 'Lines', body_text: LINES });
      const postId = insertNewsItem(db, {
        news_type: 'blog_post', title: 'Lines', body: LINES, author_member_id: MEMBER,
      });
      const eventId = insertEvent(db, {
        status: 'pending_approval', sanction_status: 'pending', sanction_requested_by_member_id: MEMBER,
      });
      db.prepare('UPDATE events SET sanction_justification = ?, sanction_deviations = ? WHERE id = ?').run(LINES, LINES, eventId);
      const item = (o: Parameters<typeof insertWorkQueueItem>[1]) => insertWorkQueueItem(db, { created_by: MEMBER, ...o });
      return {
        announcement: item({ task_type: 'announcement_review', entity_type: 'member_announcement', entity_id: announcementId }),
        post: item({
          task_type: 'member_post_review', entity_type: 'news_item', entity_id: postId,
          reason_text: JSON.stringify({ published: true, edited: false }),
        }),
        message: item({
          task_type: 'member_contact_request', entity_type: 'member', entity_id: MEMBER, detail_text: LINES,
          reason_text: `Something else: ${LINES}`,
        }),
        linkHelp: item({
          task_type: 'member_link_help_request', entity_type: 'member', entity_id: MEMBER,
          reason_text: JSON.stringify({ statement: LINES, is_dispute: false }),
        }),
        sanctionRequest: item({ task_type: 'sanction_request', entity_type: 'event', entity_id: eventId }),
        resultsException: item({
          task_type: 'results_exception_request', entity_type: 'event', entity_id: eventId,
          reason_text: insertEventResultsException(db, eventId, insertDiscipline(db, eventId), MEMBER, { request_reason: LINES }),
        }),
      };
    });

    for (const [kind, id] of Object.entries(ids)) {
      const res = await itemPage(id);
      expect(res.status, kind).toBe(200);
      const drawn = [...res.text.matchAll(/<(\w+) class="([^"]*)"[^>]*>([^<]*)<\/\1>/g)]
        .filter((m) => m[2]!.split(' ').includes('broadcast-body'))
        .map((m) => m[3]);
      expect(drawn, kind).toContain(LINES);
      const copies = res.text.split(LINES).length - 1;
      expect(drawn.filter((text) => text!.includes(LINES)), `every copy on the ${kind} page`).toHaveLength(copies);
    }
  });

  // Defect caught: the steps an administrator listed for whoever returns the
  // item to the queue read as one run-on sentence.
  it('keeps the lines of a reason typed when parking an item, on the item and in the parked list', async () => {
    const id = withDb((db) => insertWorkQueueItem(db, {
      task_type: 'member_contact_request', entity_type: 'member', entity_id: MEMBER, created_by: MEMBER,
      parked_at: '2026-01-02T00:00:00.000Z', parked_by_member_id: ADMIN, park_reason: LINES,
    }));
    const list = await request(createApp()).get('/admin/work-queue/parked').set('Cookie', cookieFor(ADMIN));
    for (const [page, html] of [['item', (await itemPage(id)).text], ['list', list.text]] as const) {
      const holder = [...html.matchAll(/<p class="([^"]*)">([^<]*)<\/p>/g)].find((m) => m[2]!.includes(LINES));
      expect(holder?.[1]?.split(' '), page).toContain('broadcast-body');
    }
  });
});

describe('a member post read after it went up', () => {
  function seedPostReview(authorId: string, payload: { published: boolean; edited: boolean }): { postId: string; itemId: string } {
    return withDb((db) => {
      const postId = insertNewsItem(db, {
        news_type: 'blog_post', title: `Post by ${authorId}`, body: 'First paragraph.\n\nSecond paragraph.',
        author_member_id: authorId,
      });
      const itemId = insertWorkQueueItem(db, {
        task_type: 'member_post_review', entity_type: 'news_item', entity_id: postId,
        created_by: authorId, reason_text: JSON.stringify(payload),
      });
      return { postId, itemId };
    });
  }

  // Defect caught: the card hides the post's words or its author, gives no
  // way to the page that hides or deletes it, or says nothing of what happened.
  it('shows the post as it stands, its author, the admin news link and what happened, with Mark Reviewed', async () => {
    const { postId, itemId } = seedPostReview(MEMBER, { published: true, edited: true });
    const res = await itemPage(itemId);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`<h3>Post by ${MEMBER}</h3>`);
    expect(res.text).toContain('First paragraph.\n\nSecond paragraph.');
    expect(hrefsOf(res.text)).toContain('/members/wqi_member');
    expect(hrefsOf(res.text)).toContain(`/admin/news/${postId}`);
    expect(res.text.match(/data-member-post-event/g)).toHaveLength(2);
    expect(formActionsOf(res.text)).toContain(`/admin/work-queue/${itemId}/dismiss`);
  });

  // Defect caught: the review cannot be cleared in one step, or clearing it
  // leaves no trail of who read it.
  it('closes on Mark Reviewed with no note, writing the review audit row', async () => {
    const { postId, itemId } = seedPostReview(MEMBER, { published: true, edited: false });
    const res = await post(`/admin/work-queue/${itemId}/dismiss`, { note: '' });
    expect(res.status).toBe(303);
    expect(statusOf(itemId)).toBe('dismissed');
    const audit = withDb((db) => db.prepare(
      "SELECT actor_member_id, entity_id FROM audit_entries WHERE action_type = 'news.member_post_reviewed' AND entity_id = ?",
    ).all(postId));
    expect(audit).toEqual([{ actor_member_id: ADMIN, entity_id: postId }]);
  });

  // Defect caught: an administrator marks their own post reviewed, so what
  // they published as a member is never read by anyone else.
  it('refuses an administrator marking their own post reviewed, leaving it open', async () => {
    const { itemId } = seedPostReview(ADMIN, { published: true, edited: false });
    const res = await post(`/admin/work-queue/${itemId}/dismiss`, { note: '' });
    expect(res.status).toBe(422);
    expect(statusOf(itemId)).toBe('open');
  });
});
