/**
 * The member's own email-preferences screen: which mailings they are offered,
 * the state they hold on each, and the choices they make.
 *
 * Contract verified:
 *   - the screen is owner-only: another member's path is a 404, not a 403, so
 *     it cannot be used to discover which member slugs exist
 *   - only lists a member may manage are offered: an administrators-only list,
 *     an archived list, and a group-backed list are all absent
 *   - a list the member has never acted on reads as not receiving, which is what
 *     the send path also treats it as; the Active Player reminders alone are on
 *     until the member turns them off
 *   - a bounced or complained subscription reads as paused and can be turned
 *     back on; a list an administrator set aside is locked and offers no control
 *   - while the member's address is bounced no list reads as received, a list
 *     that is on can be left, and turning one on says mail is still stopped
 *   - a list still paused by a bounce although the address works says to turn
 *     it on, not to confirm the address
 *   - a choice that moves a row is audited once and a repeated choice is not
 *   - the write acts on the member named by the session, never on a member named
 *     by the request, and reaches no one else's subscription
 *   - the profile links to the screen
 *
 * The audit ledger is append-only and cannot be cleared between cases, so every
 * assertion about it is scoped to the list the case acted on.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { flashCookieOf, flashValueOf } from '../fixtures/flashCookie';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import {
  insertMember,
  insertMailingList,
  insertMailingListSubscription,
  createTestSessionJwt,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('3095');

const MEMBER_ID   = 'ep_member_001';
const MEMBER_SLUG = 'ep_member';
const OTHER_ID    = 'ep_other_001';
const OTHER_SLUG  = 'ep_other';

const PREFS = `/members/${MEMBER_SLUG}/email-preferences`;

const SEEDED_LISTS = [
  'admin-alerts', 'all-members', 'newsletter', 'board-announcements',
  'event-notifications', 'technical-updates', 'active-player-reminders',
];

let createApp: Awaited<ReturnType<typeof importApp>>;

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

function statusOf(slug: string, memberId: string): string | undefined {
  return withDb((db) => {
    const row = db.prepare(
      'SELECT status FROM mailing_list_subscriptions WHERE mailing_list_id = ? AND member_id = ?',
    ).get(slug, memberId) as { status: string } | undefined;
    return row?.status;
  });
}

function auditCountFor(slug: string): number {
  return withDb((db) => (db.prepare(
    `SELECT COUNT(*) AS c FROM audit_entries
     WHERE entity_type = 'mailing_list' AND entity_id = ?
       AND action_type IN ('mailing_list.subscribed', 'mailing_list.unsubscribed')`,
  ).get(slug) as { c: number }).c);
}

/** Each choice the audit log holds for one member, with what it changed. */
function choicesOf(memberId: string): Array<{ action: string; before: unknown; after: unknown }> {
  return withDb((db) => (db.prepare(
    `SELECT action_type, metadata_json FROM audit_entries
     WHERE actor_member_id = ? AND action_type IN ('mailing_list.subscribed', 'mailing_list.unsubscribed')`,
  ).all(memberId) as Array<{ action_type: string; metadata_json: string | null }>).map((r) => {
    const meta = JSON.parse(r.metadata_json ?? '{}') as Record<string, unknown>;
    return { action: r.action_type, before: meta.before, after: meta.after };
  }));
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: MEMBER_ID, slug: MEMBER_SLUG, login_email: 'ep-member@example.com' });
  insertMember(db, { id: OTHER_ID,  slug: OTHER_SLUG,  login_email: 'ep-other@example.com' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => {
    db.prepare('DELETE FROM mailing_list_subscriptions').run();
    db.prepare(
      `DELETE FROM mailing_lists WHERE slug NOT IN (${SEEDED_LISTS.map(() => '?').join(',')})`,
    ).run(...SEEDED_LISTS);
  });
});

describe('who may reach the screen', () => {
  it('sends an unauthenticated visitor to sign in', async () => {
    const res = await request(createApp()).get(PREFS);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  it('404s a member reading another member\'s preferences', async () => {
    const res = await request(createApp())
      .get(`/members/${OTHER_SLUG}/email-preferences`).set('Cookie', memberCookie());
    expect(res.status).toBe(404);
  });

  it('404s a member posting to another member\'s preferences, and changes nothing', async () => {
    withDb((db) => insertMailingListSubscription(db, {
      member_id: OTHER_ID, list_slug: 'newsletter', status: 'subscribed',
    }));

    const res = await request(createApp())
      .post(`/members/${OTHER_SLUG}/email-preferences`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ slug: 'newsletter', subscribe: '0' });

    expect(res.status).toBe(404);
    expect(statusOf('newsletter', OTHER_ID)).toBe('subscribed');
  });
});

describe('what the screen offers', () => {
  it('lists the mailings a member may manage', async () => {
    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());

    expect(res.status).toBe(200);
    expect(res.text).toContain('Newsletter');
    expect(res.text).toContain('Board Announcements');
    expect(res.text).toContain('Active Player Reminders');
  });

  it('leaves out a list only administrators are on', async () => {
    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    expect(res.text).not.toContain('Admin Alerts');
  });

  it('leaves out an archived list', async () => {
    withDb((db) => insertMailingList(db, {
      slug: 'closed-list', name: 'Closed List', status: 'archived',
    }));

    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    expect(res.text).not.toContain('Closed List');
  });

  it('leaves out a group-backed list, where leaving the group is the real action', async () => {
    withDb((db) => insertMailingList(db, {
      slug: 'committee-list', name: 'Committee List',
      recipient_source: 'group', source_group_id: 'group_1',
    }));

    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    expect(res.text).not.toContain('Committee List');
  });

  it('reads a list the member has never acted on as not receiving', async () => {
    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    expect(res.text).toMatch(/Not receiving/);
    expect(res.text).toContain('Turn This On');
  });

  it('reads a subscribed list as receiving, and offers to turn it off', async () => {
    withDb((db) => insertMailingListSubscription(db, {
      member_id: MEMBER_ID, list_slug: 'newsletter', status: 'subscribed',
    }));

    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    expect(res.text).toMatch(/Receiving/);
    expect(res.text).toContain('Turn This Off');
  });

  it('reads a bounced address as paused and still offers to turn it back on', async () => {
    withDb((db) => insertMailingListSubscription(db, {
      member_id: MEMBER_ID, list_slug: 'newsletter', status: 'bounced',
    }));

    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    expect(res.text).toMatch(/Paused, mail bounced/);
    expect(res.text).toContain('Turn This On');
    // The sentence for a list the member's own spam report paused is not this list's.
    expect(res.text).not.toMatch(/Turn it on again to resume it/);
  });

  it('does not tell a member whose address reported spam that turning the list on is useless', async () => {
    withDb((db) => insertMailingListSubscription(db, {
      member_id: MEMBER_ID, list_slug: 'newsletter', status: 'complained',
    }));

    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    // Turning the list on is exactly what withdraws the report, so the old "will not resume"
    // sentence would talk the member out of the one act that brings their mail back.
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/will not resume delivery/);
  });

  it('shows a list an administrator set aside as locked, with no control', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'held-list', name: 'Held List' });
      insertMailingListSubscription(db, {
        member_id: MEMBER_ID, list_slug: 'held-list', status: 'suppressed',
      });
    });

    const res = await request(createApp()).get(PREFS).set('Cookie', memberCookie());
    expect(res.text).toMatch(/Set aside by an administrator/);
    // The other cards keep their controls, so the absence is checked on this
    // card's own hidden field rather than on the page's controls at large.
    expect(res.text).not.toContain('value="held-list"');
  });
});

describe('changing a choice', () => {
  it('subscribes, says so, and records it once', async () => {
    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'newsletter', subscribe: '1' });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(PREFS);
    expect(flashValueOf(res)).toBe('email_preference_result:subscribed');
    expect(statusOf('newsletter', MEMBER_ID)).toBe('subscribed');
    expect(auditCountFor('newsletter')).toBe(1);

    const page = await request(createApp()).get(res.headers.location)
      .set('Cookie', `${memberCookie()}; ${flashCookieOf(res)}`);
    expect(page.text).toMatch(/Turned on/);
    // The page that shows the outcome spends it, so a reload says nothing.
    const cleared = ([] as string[]).concat(page.get('Set-Cookie') ?? []);
    expect(cleared.some((c) => c.startsWith('footbag_flash=;'))).toBe(true);
  });

  // Defect caught: an outcome read from the address bar lets anyone send a
  // member a link that shows a success banner for a change they never made.
  it('an outcome typed into the address shows no banner', async () => {
    const page = await request(createApp()).get(`${PREFS}?notice=subscribed`).set('Cookie', memberCookie());
    expect(page.status).toBe(200);
    expect(page.text).not.toMatch(/Turned on/);
  });

  it('withdraws, says so, and records it', async () => {
    withDb((db) => insertMailingListSubscription(db, {
      member_id: MEMBER_ID, list_slug: 'technical-updates', status: 'subscribed',
    }));

    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'technical-updates', subscribe: '0' });

    expect(res.headers.location).toBe(PREFS);
    expect(flashValueOf(res)).toBe('email_preference_result:unsubscribed');
    expect(statusOf('technical-updates', MEMBER_ID)).toBe('unsubscribed');
    expect(auditCountFor('technical-updates')).toBe(1);
  });

  // Defect caught: a member's own repeated toggle says "That was already how it
  // was set, so nothing changed", telling them their change did not happen.
  it("a member's own repeated choice reports the first change again and records it once", async () => {
    withDb((db) => insertMailingList(db, { slug: 'ep-repeat-list', name: 'Repeat List' }));
    const send = () => request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'ep-repeat-list', subscribe: '1' });

    const first = await send();
    expect(flashValueOf(first)).toBe('email_preference_result:subscribed');
    const repeat = await send();
    expect(repeat.status).toBe(303);
    expect(repeat.headers.location).toBe(PREFS);
    expect(flashValueOf(repeat)).toBe('email_preference_result:subscribed');
    expect(auditCountFor('ep-repeat-list')).toBe(1);
  });

  it('records nothing when the choice was already set that way', async () => {
    withDb((db) => insertMailingListSubscription(db, {
      member_id: MEMBER_ID, list_slug: 'event-notifications', status: 'unsubscribed',
    }));

    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'event-notifications', subscribe: '0' });

    expect(flashValueOf(res)).toBe('email_preference_result:unchanged');
    expect(auditCountFor('event-notifications')).toBe(0);
  });

  it('withdrawing from a list the member never joined changes nothing', async () => {
    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'board-announcements', subscribe: '0' });

    expect(flashValueOf(res)).toBe('email_preference_result:unchanged');
    expect(statusOf('board-announcements', MEMBER_ID)).toBeUndefined();
    expect(auditCountFor('board-announcements')).toBe(0);
  });

  it('refuses to move a row an administrator set aside', async () => {
    withDb((db) => {
      insertMailingList(db, { slug: 'set-aside', name: 'Set Aside' });
      insertMailingListSubscription(db, {
        member_id: MEMBER_ID, list_slug: 'set-aside', status: 'suppressed',
      });
    });

    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'set-aside', subscribe: '1' });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/set aside/);
    expect(statusOf('set-aside', MEMBER_ID)).toBe('suppressed');
    expect(auditCountFor('set-aside')).toBe(0);
  });

  it('refuses a list the screen does not offer, and writes nothing', async () => {
    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'admin-alerts', subscribe: '1' });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/not one of the mailings you can choose/);
    expect(statusOf('admin-alerts', MEMBER_ID)).toBeUndefined();
  });

  it('refuses an archived list', async () => {
    withDb((db) => insertMailingList(db, {
      slug: 'shut-list', name: 'Shut List', status: 'archived',
    }));

    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'shut-list', subscribe: '1' });

    expect(res.status).toBe(422);
    expect(statusOf('shut-list', MEMBER_ID)).toBeUndefined();
  });

  it('refuses a list that does not exist', async () => {
    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'no-such-list', subscribe: '1' });
    expect(res.status).toBe(422);
  });

  it('refuses a submission naming no list at all, and stays on the screen', async () => {
    const res = await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ subscribe: '1' });

    expect(res.status).toBe(422);
    expect(res.text).toMatch(/not one of the mailings you can choose/);
    // Still the preferences screen, so the member can simply choose again.
    expect(res.text).toContain('Email Preferences');
  });

  it('acts on the signed-in member and reaches no one else\'s row', async () => {
    withDb((db) => {
      insertMailingListSubscription(db, { member_id: OTHER_ID, list_slug: 'newsletter', status: 'subscribed' });
    });

    await request(createApp())
      .post(PREFS).set('Cookie', memberCookie()).type('form')
      .send({ slug: 'newsletter', subscribe: '0' });

    expect(statusOf('newsletter', OTHER_ID)).toBe('subscribed');
  });
});

/** A member of their own for one case, with the requests their browser makes. */
function memberWith(emailStatus: 'ok' | 'bounced' | 'complained', slug: string) {
  const id = withDb((db) => insertMember(db, {
    slug, login_email: `${slug}@example.com`.replace(/_/g, '-'), email_status: emailStatus,
  }));
  const path = `/members/${slug}/email-preferences`;
  const session = `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`;
  return {
    id,
    open: (cookie = '') => request(createApp()).get(path).set('Cookie', cookie ? `${session}; ${cookie}` : session),
    choose: (list: string, subscribe: '0' | '1') => request(createApp())
      .post(path).set('Cookie', session).type('form').send({ slug: list, subscribe }),
  };
}

/** One list's own card: its state, and the choice its button posts. */
function cardFor(html: string, list: string): { state: string; posts: string } {
  const card = html.split('<div class="card mb-2">').find((c) => c.includes(`name="slug" value="${list}"`));
  if (!card) throw new Error(`no card offers a choice on ${list}`);
  return {
    state: /class="card-meta">([^<]*)</.exec(card)?.[1] ?? '',
    posts: /name="subscribe" value="([01])"/.exec(card)?.[1] ?? '',
  };
}

describe('while the member\'s address is bounced', () => {
  // Defect caught: a member whose mail is stopped turns a list on, reads that
  // it is being received and that the next message will come, and skips the one
  // step that would bring their mail back.
  it('turning a list on says mail is still stopped, on a repeat too, and never shows it as received', async () => {
    const m = memberWith('bounced', 'ep_bounced_on');
    withDb((db) => insertMailingListSubscription(db, {
      member_id: m.id, list_slug: 'newsletter', status: 'unsubscribed',
    }));
    expect(cardFor((await m.open()).text, 'newsletter')).toEqual({ state: 'Not receiving', posts: '1' });

    for (const press of ['first', 'repeat']) {
      const res = await m.choose('newsletter', '1');
      expect(res.status, press).toBe(303);
      const page = await m.open(flashCookieOf(res));
      expect(page.text, press).toContain('Your choice is saved, but mail to your address is stopped because it bounced.');
      expect(page.text, press).not.toContain('You will receive the next message');
      expect(cardFor(page.text, 'newsletter'), press).toEqual({ state: 'Paused, mail bounced', posts: '0' });
    }
    expect(statusOf('newsletter', m.id)).toBe('subscribed');
  });

  // Defect caught: a list the bounce paused offers no way off it, so confirming
  // the address brings back mail the member wanted to stop.
  it('lets the member leave a list the bounce paused', async () => {
    const m = memberWith('bounced', 'ep_bounced_off');
    withDb((db) => insertMailingListSubscription(db, {
      member_id: m.id, list_slug: 'newsletter', status: 'bounced',
    }));
    expect(cardFor((await m.open()).text, 'newsletter')).toEqual({ state: 'Paused, mail bounced', posts: '0' });

    expect(flashValueOf(await m.choose('newsletter', '0'))).toBe('email_preference_result:unsubscribed');
    expect(statusOf('newsletter', m.id)).toBe('unsubscribed');
    expect(cardFor((await m.open()).text, 'newsletter')).toEqual({ state: 'Not receiving', posts: '1' });
  });

  // Defect caught: reminders that are on by default read as received although
  // the member's address takes no mail.
  it('shows reminders the member never chose as paused', async () => {
    const m = memberWith('bounced', 'ep_bounced_default');
    expect(cardFor((await m.open()).text, 'active-player-reminders')).toEqual({ state: 'Paused, mail bounced', posts: '0' });
  });
});

describe('a list still paused by a bounce although the member\'s address works', () => {
  // Defect caught: the paused list's own button turns it off instead of on, so
  // the member has no way to resume mail their working address could receive.
  it('offers to turn that list on, and turning it on resumes it', async () => {
    const m = memberWith('ok', 'ep_row_bounced');
    withDb((db) => insertMailingListSubscription(db, {
      member_id: m.id, list_slug: 'newsletter', status: 'bounced',
    }));
    expect(cardFor((await m.open()).text, 'newsletter')).toEqual({ state: 'Paused, mail bounced', posts: '1' });

    expect(flashValueOf(await m.choose('newsletter', '1'))).toBe('email_preference_result:subscribed');
    expect(cardFor((await m.open()).text, 'newsletter')).toEqual({ state: 'Receiving', posts: '0' });
  });

  // Defect caught: the member is told to confirm an address that already works,
  // on a page offering no way to confirm it, and never learns that the list's
  // own button resumes it. While the address is bounced, confirming is right.
  it('says turning it on resumes it, and only a bounced address is told to confirm', async () => {
    const TURN_IT_ON = 'This list was paused when mail to your address came back undelivered. Turn it on to resume it.';
    const CONFIRM = 'It resumes when you confirm your address works.';
    for (const [status, says, never] of [
      ['ok', TURN_IT_ON, CONFIRM], ['complained', TURN_IT_ON, CONFIRM], ['bounced', CONFIRM, TURN_IT_ON],
    ] as const) {
      const m = memberWith(status, `ep_why_paused_${status}`);
      withDb((db) => insertMailingListSubscription(db, {
        member_id: m.id, list_slug: 'newsletter', status: 'bounced',
      }));
      const page = (await m.open()).text;
      expect(page, status).toContain(says);
      expect(page, status).not.toContain(never);
    }
  });
});

describe('what the audit log keeps of a member\'s choice', () => {
  // Defect caught: somebody asking why a member stopped or started receiving a
  // mailing finds that a choice was made, and not what it was changed from.
  it('is the status before and after, with none before where no choice was on file', async () => {
    for (const [held, subscribe, after] of [
      ['unsubscribed', '1', 'subscribed'],
      ['subscribed', '0', 'unsubscribed'],
      ['bounced', '1', 'subscribed'],
      ['bounced', '0', 'unsubscribed'],
      [null, '1', 'subscribed'],
    ] as const) {
      const m = memberWith('ok', `ep_kept_${held ?? 'none'}_${subscribe}`);
      if (held) {
        withDb((db) => insertMailingListSubscription(db, { member_id: m.id, list_slug: 'newsletter', status: held }));
      }
      await m.choose('newsletter', subscribe);
      expect(choicesOf(m.id), `${held} to ${after}`)
        .toEqual([{ action: `mailing_list.${after}`, before: held ?? 'none', after }]);
    }

    // Reminders are on with nothing on file, so a first choice is to leave.
    const m = memberWith('ok', 'ep_kept_reminders');
    await m.choose('active-player-reminders', '0');
    expect(choicesOf(m.id)).toEqual([{ action: 'mailing_list.unsubscribed', before: 'none', after: 'unsubscribed' }]);

    // Turning them back on after a spam report stores a pause of its own on the
    // way, which was never the member's status.
    const reporter = memberWith('complained', 'ep_kept_report');
    await reporter.choose('active-player-reminders', '1');
    expect(choicesOf(reporter.id))
      .toEqual([{ action: 'mailing_list.subscribed', before: 'none', after: 'subscribed' }]);
  });
});

describe('Active Player reminders, which are on until the member turns them off', () => {
  // Defect caught: a member told they are not receiving the reminders gets
  // them anyway, and turning them off is silently lost because there was no
  // subscription to change.
  it('shows them as on with no subscription on file, and turning them off is kept and recorded once', async () => {
    const m = memberWith('ok', 'ep_default_on');
    const before = auditCountFor('active-player-reminders');
    const first = await m.open();
    expect(cardFor(first.text, 'active-player-reminders')).toEqual({ state: 'Receiving', posts: '0' });
    // Every other list still needs the member to turn it on.
    expect(cardFor(first.text, 'newsletter')).toEqual({ state: 'Not receiving', posts: '1' });

    for (const press of ['first', 'repeat']) {
      const res = await m.choose('active-player-reminders', '0');
      expect(flashValueOf(res), press).toBe('email_preference_result:unsubscribed');
      expect(statusOf('active-player-reminders', m.id), press).toBe('unsubscribed');
      expect(auditCountFor('active-player-reminders'), press).toBe(before + 1);
    }
    expect(cardFor((await m.open()).text, 'active-player-reminders')).toEqual({ state: 'Not receiving', posts: '1' });
  });
});

describe('reaching the screen', () => {
  it('is linked from the member\'s own profile', async () => {
    const res = await request(createApp()).get(`/members/${MEMBER_SLUG}`).set('Cookie', memberCookie());
    expect(res.text).toContain(`/members/${MEMBER_SLUG}/email-preferences`);
  });
});
