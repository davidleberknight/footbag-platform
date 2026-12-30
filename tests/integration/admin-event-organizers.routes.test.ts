/**
 * The administrator surface for deciding who runs an event.
 *
 * The contract: an event with nobody live running it is listed, including one
 * whose only organizer has deleted their account or died, because an organizer
 * row outlives the member and the row alone does not mean the event is covered;
 * every organizer has the same standing, so assigning someone to such an event
 * works however many departed organizers' rows it still holds, and closes the
 * work-queue item that asked for one; removing the last live one queues the
 * event again rather than leaving it silently unrunnable; and every change takes
 * an optional reason, kept on the record when given.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { expectCsrfReject } from '../fixtures/expectCsrfReject';
import { flashCookieOf } from '../fixtures/flashCookie';
import {
  insertMember,
  insertEvent,
  insertEventOrganizer,
  insertWorkQueueItem,
  completeOnboarding,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('4187');

let createApp: Awaited<ReturnType<typeof importApp>>;
let adminId: string;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

function adminCookie(): string {
  return cookieFor(adminId);
}

function makeMember(slug: string, opts: { deletedAt?: string; isDeceased?: boolean } = {}): string {
  return withDb((db) => {
    const id = insertMember(db, {
      slug,
      display_name: slug,
      login_email:  `${slug}@example.com`,
      email_visibility: 'members',
      deleted_at:  opts.deletedAt ?? null,
      is_deceased:  opts.isDeceased ? 1 : 0,
      deceased_at:  opts.isDeceased ? new Date().toISOString() : null,
    });
    completeOnboarding(db, id);
    return id;
  });
}

function organizersOf(eventId: string): { member_id: string; role: string }[] {
  return withDb((db) => db.prepare(
    'SELECT member_id, role FROM event_organizers WHERE event_id = ? ORDER BY member_id',
  ).all(eventId) as { member_id: string; role: string }[]);
}

function openQueueItems(eventId: string): { status: string }[] {
  return withDb((db) => db.prepare(
    "SELECT status FROM work_queue_items WHERE task_type = 'needs_organizer' AND entity_id = ? AND status = 'open'",
  ).all(eventId) as { status: string }[]);
}

/** Post the assign form with the member id exactly as given. */
async function assignById(eventId: string, memberId: string, reason: string) {
  return request(createApp())
    .post(`/admin/events/${eventId}/organizers/assign`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({ member_id: memberId, reason });
}

/** Assign the member with this slug, posting their id as the member search's choice does. */
async function assign(eventId: string, slug: string, reason: string) {
  const row = withDb((db) => db.prepare('SELECT id FROM members WHERE slug = ?').get(slug) as { id: string } | undefined);
  return assignById(eventId, row?.id ?? slug, reason);
}

/** Follow a post-redirect-get the way a browser does, carrying the flash back. */
async function landedOn(res: { headers: Record<string, string>; get(h: string): string[] | string | undefined }) {
  return request(createApp())
    .get(res.headers.location)
    .set('Cookie', [adminCookie(), flashCookieOf(res)].filter(Boolean).join('; '));
}

function auditCount(eventId: string, actionType: string): number {
  return withDb((db) => (db.prepare(
    'SELECT COUNT(*) AS c FROM audit_entries WHERE entity_id = ? AND action_type = ?',
  ).get(eventId, actionType) as { c: number }).c);
}

function reasonsOf(eventId: string, actionType: string): Array<string | null> {
  return withDb((db) => (db.prepare(
    'SELECT reason_text FROM audit_entries WHERE entity_id = ? AND action_type = ?',
  ).all(eventId, actionType) as Array<{ reason_text: string | null }>).map((r) => r.reason_text));
}

async function remove(eventId: string, memberId: string, reason: string) {
  return request(createApp())
    .post(`/admin/events/${eventId}/organizers/remove`)
    .set('Cookie', adminCookie())
    .type('form')
    .send({ member_id: memberId, reason });
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  adminId = insertMember(db, {
    slug: 'org_admin', display_name: 'org_admin',
    login_email: 'org-admin@example.com', is_admin: 1,
  });
  completeOnboarding(db, adminId);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

describe('the queue of events with nobody running them', () => {
  it('lists an event that has no organizer rows at all', async () => {
    const eventId = withDb((db) => insertEvent(db, { title: 'Orphan Open', start_date: '2099-04-04' }));
    const res = await request(createApp()).get('/admin/events/organizers').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Orphan Open');
    expect(res.text).toContain(eventId);
  });

  it('lists an event whose only organizer has deleted their account', async () => {
    const gone = makeMember('org_gone', { deletedAt: new Date().toISOString() });
    withDb((db) => {
      const e = insertEvent(db, { title: 'Abandoned Classic', start_date: '2099-05-05' });
      insertEventOrganizer(db, e, gone);
    });
    const res = await request(createApp()).get('/admin/events/organizers').set('Cookie', adminCookie());
    expect(res.text).toContain('Abandoned Classic');
  });

  it('lists an event whose only organizer has died', async () => {
    const died = makeMember('org_died', { isDeceased: true });
    withDb((db) => {
      const e = insertEvent(db, { title: 'Memorial Jam', start_date: '2099-05-06' });
      insertEventOrganizer(db, e, died);
    });
    const res = await request(createApp()).get('/admin/events/organizers').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Memorial Jam');
  });

  it('leaves out a completed event that never had an organizer, and keeps one that lost its last', async () => {
    // Defect caught: every imported past event is listed, burying the events
    // whose organizer left; or a completed event that lost its organizer, by
    // deletion or by an administrator's removal, drops off the list.
    const gone = makeMember('org_gone_completed', { deletedAt: new Date().toISOString() });
    const removed = makeMember('org_removed_completed');
    const ids = withDb((db) => {
      const completed = (title: string) => insertEvent(db, {
        title, start_date: '1997-06-21', end_date: '1997-06-22', status: 'completed',
      });
      const never = completed('Imported Archive Cup');
      const lost = completed('Lost Organizer Cup');
      insertEventOrganizer(db, lost, gone);
      const takenOff = completed('Taken Off Cup');
      insertEventOrganizer(db, takenOff, removed);
      const upcoming = insertEvent(db, { title: 'Upcoming Unrun Cup', start_date: '2099-07-07' });
      return { never, lost, takenOff, upcoming };
    });
    expect((await remove(ids.takenOff, removed, '')).status).toBe(303);

    const res = await request(createApp()).get('/admin/events/organizers').set('Cookie', adminCookie());
    const listed = Object.entries(ids)
      .filter(([, id]) => res.text.includes(`/admin/events/${id}/organizers`))
      .map(([key]) => key);
    expect(listed.sort()).toEqual(['lost', 'takenOff', 'upcoming']);
  });

  it('does not list an event that has a live organizer', async () => {
    const live = makeMember('org_live');
    withDb((db) => {
      const e = insertEvent(db, { title: 'Well Run Invitational', start_date: '2099-06-06' });
      insertEventOrganizer(db, e, live);
    });
    const res = await request(createApp()).get('/admin/events/organizers').set('Cookie', adminCookie());
    expect(res.text).not.toContain('Well Run Invitational');
  });
});

describe('assigning an organizer', () => {
  it('makes the first assignee the organizer, closes the queue item, and records why', async () => {
    const member = makeMember('org_first');
    const eventId = withDb((db) => insertEvent(db, { title: 'Needs Someone', start_date: '2099-07-07' }));
    withDb((db) => insertWorkQueueItem(db, {
      task_type: 'needs_organizer',
      entity_type: 'event', entity_id: eventId, status: 'open',
    }));

    const res = await assign(eventId, 'org_first', 'Volunteered at the club meeting.');
    expect(res.status).toBe(303);

    expect(organizersOf(eventId)).toEqual([{ member_id: member, role: 'organizer' }]);
    expect(openQueueItems(eventId)).toHaveLength(0);

    const audit = withDb((db) => db.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'event.organizer_assigned' AND entity_id = ?",
    ).get(eventId) as { reason_text: string } | undefined);
    expect(audit?.reason_text).toBe('Volunteered at the club meeting.');
  });

  it('closes the queue item without storing the name of the member assigned', async () => {
    // Defect caught: the item is filed under the event, so erasing the member
    // later leaves their name readable in the closed item.
    const member = makeMember('org_named_nowhere');
    const { eventId, itemId } = withDb((db) => {
      const e = insertEvent(db, { title: 'Nameless Closing', start_date: '2099-08-08' });
      const item = insertWorkQueueItem(db, {
        task_type: 'needs_organizer', entity_type: 'event', entity_id: e, reason_text: 'Nameless Closing has no organizer.',
      });
      return { eventId: e, itemId: item };
    });
    expect((await assignById(eventId, member, '')).status).toBe(303);

    const item = withDb((db) => db.prepare('SELECT * FROM work_queue_items WHERE id = ?').get(itemId) as { status: string });
    expect(item.status).toBe('resolved');
    expect(JSON.stringify(item)).not.toContain('org_named_nowhere');
    // Who was assigned stays on the audit entry, by id.
    const audit = withDb((db) => db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'event.organizer_assigned' AND entity_id = ?",
    ).get(eventId) as { metadata_json: string });
    expect(JSON.parse(audit.metadata_json)).toMatchObject({ organizer_member_id: member });
  });

  it('gives a later assignee the same standing as the first', async () => {
    makeMember('org_second_a');
    makeMember('org_second_b');
    const eventId = withDb((db) => insertEvent(db, { title: 'Two Runners', start_date: '2099-08-08' }));

    await assign(eventId, 'org_second_a', 'First organizer.');
    const res = await assign(eventId, 'org_second_b', 'Second pair of hands.');
    expect(res.status).toBe(303);

    expect(organizersOf(eventId).map((r) => r.role)).toEqual(['organizer', 'organizer']);
  });

  // Defect caught: an administrator gives an orphaned event a new organizer,
  // but that member still cannot open or change the event, so it stays
  // unrunnable.
  it('lets the assignee run the event as any organizer would', async () => {
    const member = makeMember('org_runner');
    const { eventId, key } = withDb((db) => {
      const id = insertEvent(db, { title: 'Rescued Open', start_date: '2099-07-08', end_date: '2099-07-09' });
      const tag = (db.prepare(
        'SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?',
      ).get(id) as { tag_normalized: string }).tag_normalized;
      return { eventId: id, key: tag.slice(1) };
    });
    const asMember = () => cookieFor(member);

    expect((await request(createApp()).get(`/events/${key}/manage`).set('Cookie', asMember())).status).toBe(404);

    expect((await assign(eventId, 'org_runner', 'Took over from the departed organizer.')).status).toBe(303);

    expect((await request(createApp()).get(`/events/${key}/manage`).set('Cookie', asMember())).status).toBe(200);
    const edit = await request(createApp())
      .post(`/events/${key}/edit`)
      .set('Cookie', asMember())
      .type('form')
      .send({
        title: 'Rescued Open Renamed', description: 'A rescued event.', start_date: '2099-07-08', end_date: '2099-07-09',
        city: 'Testville', region: '', country: 'United States', registration_deadline: '',
        tshirt_size_collected: '0', competitor_fee: '', spectator_fee: '',
      });
    expect(edit.status).toBe(303);
    expect(withDb((db) => db.prepare('SELECT title FROM events WHERE id = ?').get(eventId))).toEqual({ title: 'Rescued Open Renamed' });
    const actors = withDb((db) => db.prepare(
      "SELECT actor_member_id FROM audit_entries WHERE entity_id = ? AND action_type = 'event.details_edited'",
    ).all(eventId));
    expect(actors).toEqual([{ actor_member_id: member }]);
  });

  // Defect caught: an admin gives an event a sixth current organizer, past
  // the five the event story allows; or an organizer who has died still
  // counts against the five, so a real fifth is refused.
  it('refuses a sixth current organizer, counting only organizers who can still act', async () => {
    const dead = makeMember('org_cap_dead', { isDeceased: true });
    const live = ['org_cap_1', 'org_cap_2', 'org_cap_3', 'org_cap_4'].map((slug) => makeMember(slug));
    const eventId = withDb((db) => {
      const e = insertEvent(db, { title: 'Full Crew', start_date: '2099-09-09' });
      insertEventOrganizer(db, e, dead);
      for (const id of live) insertEventOrganizer(db, e, id);
      return e;
    });
    makeMember('org_cap_5');
    makeMember('org_cap_6');

    const fifth = await assign(eventId, 'org_cap_5', 'Fifth pair of hands.');
    expect(fifth.status).toBe(303);
    const before = organizersOf(eventId);
    expect(before).toHaveLength(6);

    const sixth = await assign(eventId, 'org_cap_6', 'One more.');
    expect(sixth.status).toBe(422);
    expect(sixth.text).toContain('This event already has 5 organizers, the most an event can have.');
    expect(organizersOf(eventId)).toEqual(before);
  });

  it('assigns someone to an event whose only organizer deleted their account, keeping the departed row', async () => {
    const gone = makeMember('org_gone_assign', { deletedAt: new Date().toISOString() });
    const member = makeMember('org_replacement');
    const eventId = withDb((db) => {
      const e = insertEvent(db, { title: 'Orphaned By Deletion', start_date: '2099-08-09' });
      insertEventOrganizer(db, e, gone);
      insertWorkQueueItem(db, {
        task_type: 'needs_organizer',
        entity_type: 'event', entity_id: e, status: 'open',
      });
      return e;
    });

    const res = await assign(eventId, 'org_replacement', 'Taking over the event.');
    expect(res.status).toBe(303);

    const rows = organizersOf(eventId);
    expect(rows.map((r) => r.member_id).sort()).toEqual([gone, member].sort());
    expect(openQueueItems(eventId)).toHaveLength(0);
  });

  it('assigns someone to an event whose only organizer died, and closes its queue item', async () => {
    const died = makeMember('org_died_assign', { isDeceased: true });
    const member = makeMember('org_successor');
    const eventId = withDb((db) => {
      const e = insertEvent(db, { title: 'Orphaned By Death', start_date: '2099-08-10' });
      insertEventOrganizer(db, e, died);
      insertWorkQueueItem(db, {
        task_type: 'needs_organizer',
        entity_type: 'event', entity_id: e, status: 'open',
      });
      return e;
    });

    const res = await assign(eventId, 'org_successor', 'Carrying it on.');
    expect(res.status).toBe(303);
    expect(organizersOf(eventId).map((r) => r.member_id).sort()).toEqual([died, member].sort());
    expect(openQueueItems(eventId)).toHaveLength(0);
  });

  it('does not show an organizer who has died among the people running the event', async () => {
    const died = makeMember('org_died_hidden', { isDeceased: true });
    const live = makeMember('org_alive_shown');
    const eventId = withDb((db) => {
      const e = insertEvent(db, { title: 'Shared Running', start_date: '2099-08-11' });
      insertEventOrganizer(db, e, died);
      insertEventOrganizer(db, e, live);
      return e;
    });

    const res = await request(createApp()).get(`/admin/events/${eventId}/organizers`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`value="${live}"`);
    expect(res.text).not.toContain(`value="${died}"`);
  });

  // Defect caught: an administrator filling an empty event retypes what the
  // site knows, a reason they cleared comes back and is recorded against them,
  // or an event that has an organizer is recorded as having had none.
  it('starts with the known reason only for an event with no organizer, and keeps it cleared', async () => {
    const member = makeMember('org_noreason');
    const eventId = withDb((db) => insertEvent(db, { title: 'No Reason Given', start_date: '2099-09-09' }));
    const shownReason = (html: string) => /id="assign_reason" name="reason" value="([^"]*)"/.exec(html)?.[1];
    const page = () => request(createApp()).get(`/admin/events/${eventId}/organizers`).set('Cookie', adminCookie());
    expect(shownReason((await page()).text)).toBe('The event had no organizer.');

    const picked = await request(createApp())
      .post(`/admin/events/${eventId}/organizers/assign`).set('Cookie', adminCookie()).type('form')
      .send({ pick: `choose:organizer:${member}`, pick_q: '', member_id: '', reason: '' });
    expect(picked.status).toBe(200);
    expect(shownReason(picked.text)).toBe('');
    const refused = await assignById(eventId, 'no_such_member', '');
    expect(refused.status).toBe(404);
    expect(shownReason(refused.text)).toBe('');

    expect((await assignById(eventId, member, '')).status).toBe(303);
    expect(organizersOf(eventId)).toEqual([{ member_id: member, role: 'organizer' }]);
    expect(shownReason((await page()).text)).toBe('');
  });

  // Defect caught: markup, a control character or a run of spaces typed into
  // the reason reaches the audit trail as typed, or a reason that is only
  // markup is stored as a blank one.
  it('records a cleaned reason, and one that is only markup as none', async () => {
    const member = makeMember('org_dirty_reason');
    const eventId = withDb((db) => insertEvent(db, { title: 'Dirty Reason Open', start_date: '2099-09-10' }));
    const bareId = withDb((db) => insertEvent(db, { title: 'Markup Reason Open', start_date: '2099-09-11' }));

    expect((await assign(bareId, 'org_dirty_reason', '<script></script><b></b>')).status).toBe(303);
    expect(organizersOf(bareId)).toHaveLength(1);
    expect(reasonsOf(bareId, 'event.organizer_assigned')).toEqual([null]);

    const res = await assign(eventId, 'org_dirty_reason', '<b>Volunteered</b> at\u0085 the   club\tmeeting.');
    expect(res.status).toBe(303);
    expect(organizersOf(eventId)).toEqual([{ member_id: member, role: 'organizer' }]);
    const audit = withDb((db) => db.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'event.organizer_assigned' AND entity_id = ?",
    ).all(eventId) as { reason_text: string }[]);
    expect(audit).toEqual([{ reason_text: 'Volunteered at the club meeting.' }]);
  });

  // Defect caught: an administrator who presses Assign without choosing anyone
  // gets a page-not-found answer instead of being told on the form to choose.
  it('asks for a member on the form when none was chosen, and writes nothing', async () => {
    const eventId = withDb((db) => insertEvent(db, { title: 'Nobody Chosen', start_date: '2099-10-09' }));
    const res = await assignById(eventId, ' ', '');
    expect(res.status).toBe(422);
    expect(res.text).toMatch(/role="alert"[^>]*>[^<]*choose them/);
    expect(res.text).toContain('id="assign-organizer-form"');
    expect(organizersOf(eventId)).toHaveLength(0);
    expect(auditCount(eventId, 'event.organizer_assigned')).toBe(0);
  });

  it('refuses a member nobody can find', async () => {
    const eventId = withDb((db) => insertEvent(db, { title: 'Ghost Assignment', start_date: '2099-10-10' }));
    const res = await assign(eventId, 'no_such_member', 'Trying an unknown slug.');
    expect(res.status).toBe(404);
    expect(organizersOf(eventId)).toHaveLength(0);
  });

  // Defect caught: the administrator's picker misses a member who opted out
  // of member search, offers someone who cannot organize or already does,
  // assigns anyone before the form is submitted, or loses the typed reason.
  it('finds a member hidden from member search by name or login email, and assigns the one chosen', async () => {
    const eventId = withDb((db) => insertEvent(db, { title: 'Hidden Helper Open', start_date: '2099-10-12' }));
    const hidden = withDb((db) => {
      const id = insertMember(db, {
        slug: 'org_hidden_pick', display_name: 'Quiet Helper', login_email: 'quiet.helper@example.com', searchable: 0, email_visibility: 'members',
      });
      completeOnboarding(db, id);
      return id;
    });
    const gone = makeMember('org_quiet_gone', { deletedAt: new Date().toISOString() });
    const pick = (fields: Record<string, string>) => request(createApp())
      .post(`/admin/events/${eventId}/organizers/assign`)
      .set('Cookie', adminCookie())
      .type('form')
      .send({ member_id: '', reason: 'Knows the venue.', pick_q: '', ...fields });

    const byName = await pick({ pick: 'search:organizer', pick_q: 'quiet' });
    expect(byName.status).toBe(200);
    expect(byName.text).toContain(`value="choose:organizer:${hidden}"`);
    expect(byName.text).not.toContain(`:${gone}"`);
    expect(byName.text).toContain('value="Knows the venue."');
    const byEmail = await pick({ pick: 'search:organizer', pick_q: 'Quiet.Helper@example.com' });
    expect(byEmail.text).toContain(`value="choose:organizer:${hidden}"`);

    const chosen = await pick({ pick: `choose:organizer:${hidden}` });
    expect(chosen.status).toBe(200);
    expect(chosen.text).toContain(`name="member_id" value="${hidden}"`);
    expect(organizersOf(eventId)).toHaveLength(0);
    expect(auditCount(eventId, 'event.organizer_assigned')).toBe(0);

    const res = await assignById(eventId, hidden, 'Knows the venue.');
    expect(res.status).toBe(303);
    expect(organizersOf(eventId)).toEqual([{ member_id: hidden, role: 'organizer' }]);

    // Someone who already organizes is not offered again.
    const again = await pick({ pick: 'search:organizer', pick_q: 'quiet' });
    expect(again.text).not.toContain(`value="choose:organizer:${hidden}"`);
  });

  // Defect caught: an administrator assigns by a typed slug, or an account
  // that is deleted, deceased or still onboarding, so the event goes to
  // somebody who cannot run it.
  it('takes only the id of a live onboarded member', async () => {
    const eventId = withDb((db) => insertEvent(db, { title: 'Vetted Assignment', start_date: '2099-10-11' }));
    makeMember('org_by_slug');
    const deleted = makeMember('org_deleted_pick', { deletedAt: new Date().toISOString() });
    const deceased = makeMember('org_deceased_pick', { isDeceased: true });
    const onboarding = withDb((db) => insertMember(db, {
      slug: 'org_onboarding_pick', display_name: 'org_onboarding_pick', login_email: 'org_onboarding_pick@example.com',
      onboarding: 'none',
    }));
    for (const [label, memberId] of [
      ['a slug', 'org_by_slug'],
      ['a deleted account', deleted],
      ['a deceased member', deceased],
      ['an account still onboarding', onboarding],
    ] as Array<[string, string]>) {
      const res = await assignById(eventId, memberId, 'Trying someone who cannot organize.');
      expect(res.status, label).toBe(404);
      expect(organizersOf(eventId), label).toHaveLength(0);
    }
    expect(auditCount(eventId, 'event.organizer_assigned')).toBe(0);
  });

  it('an assignment says the organizer was added, and the same admin submitting it again gets the same answer with nothing written', async () => {
    // Defect caught: the page gives no word that the assign happened, or a
    // double submit is drawn as a red refusal of the admin's own act.
    makeMember('org_dupe');
    const eventId = withDb((db) => insertEvent(db, { title: 'Duplicate Assignment', start_date: '2099-11-11' }));
    const first = await assign(eventId, 'org_dupe', 'First assignment.');
    expect(first.status).toBe(303);
    const shown = await landedOn(first);
    expect(shown.text).toContain('<div class="form-success-banner" role="status">Organizer added.</div>');

    const res = await assign(eventId, 'org_dupe', 'Second assignment.');
    expect(res.status).toBe(303);
    expect((await landedOn(res)).text)
      .toContain('<div class="form-success-banner" role="status">Organizer added.</div>');
    expect(organizersOf(eventId)).toHaveLength(1);
    expect(auditCount(eventId, 'event.organizer_assigned')).toBe(1);
  });

  it('a repeat is recognised even after the same admin assigned someone else to the same event', async () => {
    // Defect caught: the repeat check read the event's latest act whoever it
    // named, so assigning a second organizer made a re-post for the first read
    // as somebody else's act.
    makeMember('org_pair_a');
    makeMember('org_pair_b');
    const eventId = withDb((db) => insertEvent(db, { title: 'Two Organizers', start_date: '2099-11-13' }));
    expect((await assign(eventId, 'org_pair_a', 'First organizer.')).status).toBe(303);
    const bId = withDb((db) => (db.prepare("SELECT id FROM members WHERE slug = 'org_pair_b'").get() as { id: string }).id);
    expect((await assign(eventId, 'org_pair_b', 'Second organizer.')).status).toBe(303);
    // The event's latest act is now a removal, of the other organizer.
    expect((await remove(eventId, bId, 'Second organizer stood down.')).status).toBe(303);

    const again = await assign(eventId, 'org_pair_a', 'First organizer again.');
    expect((await landedOn(again)).text)
      .toContain('<div class="form-success-banner" role="status">Organizer added.</div>');
    expect(auditCount(eventId, 'event.organizer_assigned')).toBe(2);
  });

  it('someone already organizing from another act reads as informational, not as a refusal', async () => {
    // Defect caught: a state that already held, painted red as if this
    // admin's request had been refused.
    const member = makeMember('org_already');
    const eventId = withDb((db) => {
      const e = insertEvent(db, { title: 'Already Covered', start_date: '2099-11-12' });
      insertEventOrganizer(db, e, member);
      return e;
    });
    const res = await assign(eventId, 'org_already', 'Covering the gap.');
    expect(res.status).toBe(303);
    const shown = await landedOn(res);
    expect(shown.text).toContain('<p class="form-notice" role="status">That member already organizes this event.</p>');
    expect(auditCount(eventId, 'event.organizer_assigned')).toBe(0);
  });
});

describe('removing an organizer', () => {
  it('queues the event again when the last one goes', async () => {
    const member = makeMember('org_last');
    const eventId = withDb((db) => insertEvent(db, { title: 'Losing Its Organizer', start_date: '2099-12-12' }));
    await assign(eventId, 'org_last', 'Assigned first.');
    expect(openQueueItems(eventId)).toHaveLength(0);

    const res = await remove(eventId, member, 'Stepped down.');
    expect(res.status).toBe(303);
    expect(organizersOf(eventId)).toHaveLength(0);
    expect(openQueueItems(eventId)).toHaveLength(1);

    const audit = withDb((db) => db.prepare(
      "SELECT reason_text FROM audit_entries WHERE action_type = 'event.organizer_removed' AND entity_id = ?",
    ).get(eventId) as { reason_text: string } | undefined);
    expect(audit?.reason_text).toBe('Stepped down.');
  });

  // Defect caught: removing an organizer is refused for want of a reason, or
  // records a blank one.
  it('removes an organizer with no reason, storing none', async () => {
    const member = makeMember('org_unexplained');
    const eventId = withDb((db) => {
      const e = insertEvent(db, { title: 'Unexplained Removal', start_date: '2099-12-13' });
      insertEventOrganizer(db, e, member);
      return e;
    });
    expect((await remove(eventId, member, ' ')).status).toBe(303);
    expect(organizersOf(eventId)).toHaveLength(0);
    expect(reasonsOf(eventId, 'event.organizer_removed')).toEqual([null]);
  });

  it('does not queue the event while somebody else is still running it', async () => {
    const leaving = makeMember('org_leaving');
    makeMember('org_staying');
    const eventId = withDb((db) => insertEvent(db, { title: 'Still Covered', start_date: '2100-01-01' }));
    await assign(eventId, 'org_leaving', 'First organizer.');
    await assign(eventId, 'org_staying', 'Second organizer.');

    await remove(eventId, leaving, 'Handing over.');
    expect(organizersOf(eventId)).toHaveLength(1);
    expect(openQueueItems(eventId)).toHaveLength(0);
  });

  it('queues the event again when the last live one goes and only an organizer who died remains', async () => {
    const died = makeMember('org_died_remaining', { isDeceased: true });
    const leaving = makeMember('org_last_living');
    const eventId = withDb((db) => {
      const e = insertEvent(db, { title: 'Last Living Organizer', start_date: '2100-01-02' });
      insertEventOrganizer(db, e, died);
      insertEventOrganizer(db, e, leaving);
      return e;
    });

    const res = await remove(eventId, leaving, 'Stepped down.');
    expect(res.status).toBe(303);
    expect(openQueueItems(eventId)).toHaveLength(1);
  });

  it('removing someone who does not organize the event changes nothing and says so', async () => {
    // Defect caught: a removal with nothing to remove drawn as an error page
    // rather than as a state that already held.
    const stranger = makeMember('org_stranger');
    const eventId = withDb((db) => insertEvent(db, { title: 'Not Theirs', start_date: '2100-02-02' }));
    const res = await remove(eventId, stranger, 'Trying anyway.');
    expect(res.status).toBe(303);
    const shown = await landedOn(res);
    expect(shown.text).toContain('<p class="form-notice" role="status">That member does not organize this event.</p>');
    expect(auditCount(eventId, 'event.organizer_removed')).toBe(0);
  });

  it('a removal says so, and the same admin submitting it again gets the same answer with nothing written', async () => {
    // Defect caught: a double-submitted removal answered as if the member had
    // never organized the event.
    const member = makeMember('org_twice_removed');
    makeMember('org_keeps_running');
    const eventId = withDb((db) => insertEvent(db, { title: 'Removed Twice', start_date: '2100-02-03' }));
    await assign(eventId, 'org_twice_removed', 'First organizer.');
    await assign(eventId, 'org_keeps_running', 'Second organizer.');
    const first = await remove(eventId, member, 'Stepped down.');
    expect((await landedOn(first)).text)
      .toContain('<div class="form-success-banner" role="status">Organizer removed.</div>');
    const again = await remove(eventId, member, 'Stepped down.');
    expect(again.status).toBe(303);
    expect((await landedOn(again)).text)
      .toContain('<div class="form-success-banner" role="status">Organizer removed.</div>');
    expect(auditCount(eventId, 'event.organizer_removed')).toBe(1);
  });
});

describe('cross-origin protection', () => {
  it('refuses an assignment posted from another origin', async () => {
    const eventId = withDb((db) => insertEvent(db, { title: 'Csrf Assign', start_date: '2100-03-03' }));
    await expectCsrfReject(createApp(), 'post', `/admin/events/${eventId}/organizers/assign`, {
      cookie: adminCookie(),
      body:   { member_id: 'org_live', reason: 'Should never land.' },
    });
    expect(organizersOf(eventId)).toHaveLength(0);
  });

  it('refuses a removal posted from another origin', async () => {
    const member = makeMember('org_csrf_remove');
    const eventId = withDb((db) => insertEvent(db, { title: 'Csrf Remove', start_date: '2100-04-04' }));
    await assign(eventId, 'org_csrf_remove', 'Assigned first.');
    await expectCsrfReject(createApp(), 'post', `/admin/events/${eventId}/organizers/remove`, {
      cookie: adminCookie(),
      body:   { member_id: member, reason: 'Should never land.' },
    });
    expect(organizersOf(eventId)).toHaveLength(1);
  });
});
