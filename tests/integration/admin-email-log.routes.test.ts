import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertOutboxEmail, insertSesEvent, createTestSessionJwt } from '../fixtures/factories';
import { decode, formsOn } from '../fixtures/formBrowser';
import { expectLoggedError } from '../setup-env';

const { dbPath } = setTestEnv('3242');

const ADMIN_ID    = 'el_admin_001';
const ADMIN_SLUG  = 'el_admin_one';
const MEMBER_ID   = 'el_member_001';
const MEMBER_SLUG = 'el_member_one';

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

interface Opening {
  actor_member_id: string | null; reason_text: string | null; category: string;
  created_at: string; metadata_json: string;
}
/** The audit rows recording that somebody opened one message. */
function openings(outboxId: string): Opening[] {
  return withDb((db) => db.prepare(`
    SELECT actor_member_id, reason_text, category, created_at, metadata_json FROM audit_entries
    WHERE action_type = 'email.message_opened' AND entity_type = 'outbox_email' AND entity_id = ?
  `).all(outboxId)) as Opening[];
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: ADMIN_ID,  slug: ADMIN_SLUG,  display_name: 'EL Admin',  real_name: 'EL Admin',  login_email: 'el-admin@example.com', is_admin: 1 });
  insertMember(db, { id: MEMBER_ID, slug: MEMBER_SLUG, display_name: 'EL Member', real_name: 'EL Member', login_email: 'el-member@example.com' });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  withDb((db) => db.prepare(`DELETE FROM outbox_emails`).run());
});

describe('GET /admin/email-log', () => {
  it('unauthenticated → 302 to /login', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/email-log');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
  });

  it('non-admin → 403', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/email-log').set('Cookie', memberCookie());
    expect(res.status).toBe(403);
  });

  it('admin, no matching rows → 200 with empty summary', async () => {
    const app = createApp();
    const res = await request(app).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Email Log');
    expect(res.text).toContain('No matching emails.');
  });

  it('admin, with rows → 200 listing subject, template, status, and recipient', async () => {
    withDb((db) => insertOutboxEmail(db, {
      recipient_email: 'el-member@example.com', recipient_member_id: MEMBER_ID,
      subject: 'Verify your email', template_key: 'account_verify', status: 'sent',
      sent_at: '2026-06-01T00:01:00.000Z',
    }));
    const app = createApp();
    const res = await request(app).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Verify your email');
    expect(res.text).toContain('account_verify');
    expect(res.text).toContain('el-member@example.com');
    // recipient_member_id resolves to a member profile link.
    expect(res.text).toContain(`href="/members/${MEMBER_SLUG}"`);
  });

  it('names the feedback the provider reported against a message', async () => {
    // Delivery status says what happened at the moment of sending. What the
    // provider said afterwards is the other half, and an operator reading this
    // log after a bad send is asking exactly that.
    withDb((db) => {
      const outboxId = insertOutboxEmail(db, {
        recipient_email: 'el-member@example.com', recipient_member_id: MEMBER_ID,
        subject: 'Newsletter May', template_key: 'account_verify', status: 'sent',
        sent_at: '2026-06-01T00:01:00.000Z', provider_message_id: 'provider-bounced-1',
      });
      insertSesEvent(db, {
        message_id: 'sns-el-bounce', event_type: 'bounce',
        created_at: '2026-06-01T00:05:00.000Z',
        mail_message_id: 'provider-bounced-1', outbox_email_id: outboxId,
      });
    });
    const app = createApp();
    const res = await request(app).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Newsletter May');
    expect(res.text).toContain('Bounced 2026-06-01 00:05:00 UTC');
  });

  // Defect caught: after a bad send the administrator cannot see which message
  // people reported as spam, or sees the mark on one nobody reported.
  it('marks the message reported as spam, with the time, and no other', async () => {
    withDb((db) => {
      const reported = insertOutboxEmail(db, {
        recipient_email: 'el-member@example.com', subject: 'Newsletter June', status: 'sent',
        provider_message_id: 'provider-complaint-1',
      });
      insertSesEvent(db, {
        message_id: 'sns-el-complaint', event_type: 'complaint',
        created_at: '2026-06-02T09:30:00.000Z',
        mail_message_id: 'provider-complaint-1', outbox_email_id: reported,
      });
      insertOutboxEmail(db, {
        recipient_email: 'el-member@example.com', subject: 'Newsletter July', status: 'sent',
        provider_message_id: 'provider-unreported-1',
      });
    });
    const res = await request(createApp()).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    const marksOn = (subject: string): string[] => {
      const cards = res.text.split('<div class="card mb-2">').slice(1).filter((c) => c.includes(subject));
      expect(cards, subject).toHaveLength(1);
      return [...cards.join('').matchAll(/<span class="badge">([^<]*)<\/span>/g)]
        .map((m) => m[1]).filter((badge) => /spam/i.test(badge));
    };
    expect(marksOn('Newsletter June')).toHaveLength(1);
    expect(marksOn('Newsletter June').join('')).toContain('2026-06-02 09:30:00 UTC');
    expect(marksOn('Newsletter July')).toEqual([]);
  });

  it('says nothing about feedback for a message that drew none', async () => {
    withDb((db) => insertOutboxEmail(db, {
      recipient_email: 'el-member@example.com', subject: 'Quiet delivery',
      template_key: 'account_verify', status: 'sent',
      sent_at: '2026-06-01T00:01:00.000Z', provider_message_id: 'provider-quiet-1',
    }));
    const app = createApp();
    const res = await request(app).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Quiet delivery');
    expect(res.text).not.toContain('Bounced');
    expect(res.text).not.toContain('Marked as spam');
  });

  // Defect caught: browsing the log shows members' mail with no record that
  // anyone read it.
  it('lists a message without its text and records no reading', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_listed', recipient_email: 'el-member@example.com', subject: 'Vouch note',
      template_key: 'vouch_confirmation', status: 'sent',
      body_text: 'SECRET-BODY-CONTENT from Jane Voucher',
    }));
    const res = await request(createApp()).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Vouch note');
    expect(res.text).toContain('action="/admin/email-log/el_listed/open"');
    expect(res.text).not.toContain('SECRET-BODY-CONTENT');
    expect(openings('el_listed')).toEqual([]);
  });

  // Defect caught: a browse with no dates mixes this week's delivery problems
  // into all of history, or ends before today and misses the latest message.
  it('browses the last 7 days ending today by default; a recipient lookup keeps its whole span', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { subject: 'Sent this week', recipient_email: 'week@example.com', status: 'sent',
        created_at: new Date(Date.now() - 2 * 86_400_000).toISOString() });
      insertOutboxEmail(db, { subject: 'Sent last month', recipient_email: 'month@example.com', status: 'sent',
        created_at: new Date(Date.now() - 30 * 86_400_000).toISOString() });
    });
    const app = createApp();
    const browse = await request(app).get('/admin/email-log').set('Cookie', adminCookie());
    expect(browse.text).toContain('Sent this week');
    expect(browse.text).not.toContain('Sent last month');

    const lookup = await request(app).get('/admin/email-log?recipient=month%40example.com').set('Cookie', adminCookie());
    expect(lookup.text).toContain('Sent last month');
  });

  // Defect caught: somebody types a recipient into the page as it opens, the
  // week it filled in goes with it, and an older message reads as never sent.
  it('a recipient typed into the page as it opened, or after paging or a review, reaches every date; chosen dates still narrow', async () => {
    const day = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString();
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_span_new', subject: 'Sent this week', recipient_email: 'span@example.com', status: 'dead_letter', created_at: day(2) });
      insertOutboxEmail(db, { id: 'el_span_old', subject: 'Sent last month', recipient_email: 'span@example.com', status: 'sent', created_at: day(30) });
      for (let i = 0; i < 50; i += 1) {
        insertOutboxEmail(db, { subject: 'Filler', recipient_email: 'filler@example.com', status: 'sent', created_at: day(1) });
      }
    });
    const app = createApp();
    const get = (path: string) => request(app).get(path).set('Cookie', adminCookie());
    const filterForm = (html: string): string => {
      const start = html.indexOf('action="/admin/email-log"');
      return html.slice(start, html.indexOf('</form>', start));
    };
    const fields = (html: string): Record<string, string> => Object.fromEntries(
      [...html.matchAll(/<input[^>]* name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const lookUp = (html: string, extra: Record<string, string> = {}) =>
      get(`/admin/email-log?${new URLSearchParams({ ...fields(filterForm(html)), recipient: 'span@', ...extra })}`);

    const opened = await get('/admin/email-log');
    expect(opened.text).not.toContain('Sent last month');
    expect((await lookUp(opened.text)).text).toContain('Sent last month');

    const next = /href="([^"]*page(?:=|&#x3D;)2)"/.exec(opened.text)![1].replaceAll('&amp;', '&').replaceAll('&#x3D;', '=');
    const second = await get(next);
    expect((await lookUp(second.text)).text).toContain('Sent last month');

    const reviewForm = second.text.slice(second.text.indexOf('/admin/email-log/el_span_new/review'));
    const reviewed = await request(app).post('/admin/email-log/el_span_new/review').set('Cookie', adminCookie())
      .type('form').send({ ...fields(reviewForm.slice(0, reviewForm.indexOf('</form>'))), note: 'Seen.' });
    expect(reviewed.status).toBe(303);
    expect((await lookUp((await get(reviewed.headers.location)).text)).text).toContain('Sent last month');

    // Dates the administrator changed are their own, and narrow the lookup.
    expect((await lookUp(opened.text, { from: day(3).slice(0, 10) })).text).not.toContain('Sent last month');
  });

  // Defect caught: a message held because nobody knows whether it was delivered
  // tells the administrator it never will be, so they act on something untrue.
  it('claims nothing about delivery on a message held for manual review', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_held', status: 'manual_review' }));
    const res = await request(createApp()).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.text).toContain('/admin/email-log/el_held/review');
    expect(res.text).not.toMatch(/never be delivered/);
  });

  it('names each status in the filter as the rows name it, and still filters by it', async () => {
    withDb((db) => insertOutboxEmail(db, { subject: 'Held one', status: 'manual_review' }));
    const res = await request(createApp()).get('/admin/email-log?status=manual_review').set('Cookie', adminCookie());
    expect(res.text).toContain('<option value="manual_review" selected>manual review</option>');
    expect(res.text).toContain('<span class="badge">manual review</span>');
    expect(res.text).toContain('Held one');
  });

  it('status filter narrows to matching rows', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { recipient_email: 'a@example.com', subject: 'Sent one', template_key: 'payment_receipt_succeeded', status: 'sent' });
      insertOutboxEmail(db, { recipient_email: 'b@example.com', subject: 'Failed one', template_key: 'payment_receipt_failed', status: 'failed', last_error: 'SES rejected' });
    });
    const app = createApp();
    const res = await request(app).get('/admin/email-log?status=failed').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Failed one');
    expect(res.text).toContain('SES rejected');
    expect(res.text).not.toContain('Sent one');
  });

  it('template filter narrows to matching rows', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { recipient_email: 'a@example.com', subject: 'Receipt mail', template_key: 'payment_receipt_succeeded', status: 'sent' });
      insertOutboxEmail(db, { recipient_email: 'b@example.com', subject: 'Role change mail', template_key: 'admin_role_granted', status: 'sent' });
    });
    const app = createApp();
    const res = await request(app).get('/admin/email-log?template=admin_role_granted').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Role change mail');
    expect(res.text).not.toContain('Receipt mail');
  });

  it('recipient filter matches a substring of recipient_email', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { recipient_email: 'alice@footbag.org', subject: 'To Alice', template_key: 'honor_congratulation_hof', status: 'sent' });
      insertOutboxEmail(db, { recipient_email: 'bob@example.com', subject: 'To Bob', template_key: 'honor_congratulation_bap', status: 'sent' });
    });
    const app = createApp();
    const res = await request(app).get('/admin/email-log?recipient=footbag.org').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('To Alice');
    expect(res.text).not.toContain('To Bob');
  });

  it('escapes HTML in subject (no stored XSS)', async () => {
    withDb((db) => insertOutboxEmail(db, {
      recipient_email: 'el-member@example.com', subject: '<script>alert(1)</script>',
      template_key: 'password_changed', status: 'pending',
    }));
    const app = createApp();
    const res = await request(app).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('<script>alert(1)</script>');
    expect(res.text).toContain('&lt;script&gt;');
  });

  // A fan-out writes one row per recipient inside the same millisecond, so a
  // block of rows sharing a timestamp is the normal case rather than a rarity.
  // The listing must still have one defined order, because an order the
  // database is free to choose can repeat a row on one page and drop another
  // from every page. Identifiers descend alongside the timestamp, so the three
  // rows below come back in the reverse of the order they were written.
  it('orders a block of emails sharing one timestamp by identifier, newest first', async () => {
    withDb((db) => {
      // One instant shared by all three, an hour ago, so only the id can order them.
      const tie = new Date(Date.now() - 3_600_000).toISOString();
      insertOutboxEmail(db, { id: 'el_tie_a', created_at: tie, subject: 'Fanout alpha', status: 'sent' });
      insertOutboxEmail(db, { id: 'el_tie_b', created_at: tie, subject: 'Fanout bravo', status: 'sent' });
      insertOutboxEmail(db, { id: 'el_tie_c', created_at: tie, subject: 'Fanout charlie', status: 'sent' });
    });
    const app = createApp();
    const res = await request(app).get('/admin/email-log').set('Cookie', adminCookie());
    expect(res.status).toBe(200);

    const charlie = res.text.indexOf('Fanout charlie');
    const bravo   = res.text.indexOf('Fanout bravo');
    const alpha   = res.text.indexOf('Fanout alpha');
    expect(charlie).toBeGreaterThan(-1);
    expect(charlie).toBeLessThan(bravo);
    expect(bravo).toBeLessThan(alpha);
  });
});

describe('POST /admin/email-log/:id/open', () => {
  const open = (id: string, fields: Record<string, string> = {}, cookie = adminCookie()) =>
    request(createApp()).post(`/admin/email-log/${id}/open`).set('Cookie', cookie).type('form').send(fields);

  /** The message text as the page shows it, or null when it shows none. */
  const shownText = (html: string): string | null => {
    const found = /<pre[^>]*>([\s\S]*?)<\/pre>/.exec(html);
    return found ? decode(found[1]) : null;
  };

  /** The standing notice that marks what is shown as not the real message. */
  const marking = (html: string): string | null => /<p class="form-notice"[^>]*>([^<]*)<\/p>/.exec(html)?.[1] ?? null;

  // Defect caught: a member asks what an email said and the administrator
  // reads something else, or markup in a message runs in the reader's browser.
  it('shows the text as the member received it, escaped, and marks nothing', async () => {
    const text = 'Hi Pat,\n\nYour voucher is Jane & "Joe".\n<script>alert(1)</script>';
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_open', recipient_member_id: MEMBER_ID, recipient_email: 'el-member@example.com',
      subject: 'Vouch note', template_key: 'vouch_confirmation', status: 'sent', body_text: text,
    }));
    const res = await open('el_open');
    expect(res.status).toBe(200);
    expect(shownText(res.text)).toBe(text);
    expect(res.text).not.toContain('<script>alert(1)</script>');
    expect(res.text).toContain('Vouch note');
    expect(res.text).toContain(`href="/members/${MEMBER_SLUG}"`);
    expect(marking(res.text)).toBeNull();
  });

  // Defect caught: mail an organizer or administrator wrote by hand has no
  // template, and opening it fails or shows nothing.
  it('shows a message written by hand', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_open_hand', status: 'sent', body_text: 'See you at the gym.' }));
    expect(shownText((await open('el_open_hand')).text)).toBe('See you at the gym.');
  });

  // Defect caught: a member's mail is read and the log cannot say by whom,
  // which message, when or why; or the permanent log itself keeps the member's
  // address or the words of the message.
  it('records who opened which message, when, and the reason, never the address or the text', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_open_audit', recipient_member_id: MEMBER_ID, recipient_email: 'el-member@example.com',
      template_key: 'vouch_confirmation', status: 'sent', body_text: 'PRIVATE-WORDS',
    }));
    const before = new Date().toISOString();
    expect((await open('el_open_audit', { reason: ' Member <b>asked</b> what it said ' })).status).toBe(200);

    const rows = openings('el_open_audit');
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.actor_member_id).toBe(ADMIN_ID);
    expect(row.reason_text).toBe('Member asked what it said');
    expect(row.category).toBe('email');
    expect(row.created_at >= before).toBe(true);
    expect(JSON.parse(row.metadata_json)).toEqual({
      templateKey: 'vouch_confirmation', recipientMemberId: MEMBER_ID, shown: 'message_text',
    });
    expect(JSON.stringify(row)).not.toMatch(/el-member@example\.com|PRIVATE-WORDS/);
  });

  // Defect caught: the optional reason is demanded, or a second reading goes
  // unrecorded because it looks like a repeat.
  it('opens without a reason, and records each opening', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_open_twice', status: 'sent', body_text: 'Words.' }));
    expect((await open('el_open_twice')).status).toBe(200);
    expect((await open('el_open_twice', { reason: '' })).status).toBe(200);
    expect(openings('el_open_twice').map((r) => r.reason_text)).toEqual([null, null]);
  });

  // Defect caught: a message to somebody who is not a member leaves their
  // address in the permanent log, standing in for the member id they lack.
  it('records no address when the recipient is not a member', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_open_stranger', recipient_email: 'stranger@example.com', status: 'sent', body_text: 'Words.',
    }));
    expect((await open('el_open_stranger')).status).toBe(200);
    expect(openings('el_open_stranger').map((r) => JSON.parse(r.metadata_json))).toEqual([
      { templateKey: null, recipientMemberId: null, shown: 'message_text' },
    ]);
  });

  // Defect caught: the opened message links to a profile that does not exist,
  // for somebody who registered and has not finished joining.
  it('does not link a recipient who has no profile yet', async () => {
    withDb((db) => {
      insertMember(db, { id: 'el_joining', slug: 'el_joining', login_email: 'el-joining@example.com', onboarding: 'none' });
      insertOutboxEmail(db, {
        id: 'el_open_joining', recipient_member_id: 'el_joining', recipient_email: 'el-joining@example.com',
        status: 'sent', body_text: 'Words.',
      });
    });
    const res = await open('el_open_joining');
    expect(res.text).toContain('el-joining@example.com');
    expect(res.text).not.toContain('/members/el_joining');
  });

  // Defect caught: a subject holding text a member typed runs as markup in the
  // browser of the administrator who opens the message.
  it('escapes the subject of an opened message', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_open_subject', status: 'sent', subject: '<script>alert(2)</script>', body_text: 'Words.',
    }));
    const res = await open('el_open_subject');
    expect(res.text).not.toContain('<script>alert(2)</script>');
    expect(res.text).toContain('&lt;script&gt;alert(2)');
  });

  // Defect caught: an administrator is shown a working sign-in link to a
  // member's account, because the message is still queued or held and so still
  // has its text.
  it('never shows a message with a live sign-in link, whatever its status; its example is marked as one', async () => {
    const live = 'https://footbag.org/verify?t=LIVE-SECRET';
    const cases = ['account_verify', 'address_recovery', 'password_reset_request'].flatMap((template_key) =>
      ['pending', 'sending', 'sent', 'failed', 'dead_letter', 'manual_review'].map((status) => ({ template_key, status })));
    for (const { template_key, status } of cases) {
      const label = `${template_key} ${status}`;
      const id = `el_live_${template_key}_${status}`;
      withDb((db) => insertOutboxEmail(db, { id, template_key, status: status as 'sent', body_text: `Open ${live}` }));
      const res = await open(id);
      expect(res.status, label).toBe(200);
      expect(res.text, label).not.toContain('LIVE-SECRET');
      expect(shownText(res.text), label).toContain('/example');
      expect(marking(res.text), label).toMatch(/example.*sign-in link/);
      expect(openings(id).map((r) => JSON.parse(r.metadata_json).shown), label).toEqual(['example']);
    }
  });

  // Defect caught: a message whose text was not kept opens blank, shows raw
  // merge fields, or passes invented data off as what the member received.
  it('shows a marked example when the text was not kept', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_open_gone', template_key: 'event_sanctioned', status: 'dead_letter', body_text: null,
    }));
    const res = await open('el_open_gone');
    expect(shownText(res.text)).toContain('is now an IFPA-sanctioned event');
    expect(shownText(res.text)).not.toMatch(/[{}]/);
    expect(marking(res.text)).toMatch(/example.*not kept/);
    expect(marking(res.text)).not.toContain('sign-in link');
    expect(openings('el_open_gone').map((r) => JSON.parse(r.metadata_json).shown)).toEqual(['example']);
  });

  // Defect caught: a message with neither text nor template crashes, or opens
  // on an empty page with no explanation.
  it('says there is nothing to show when neither the text nor a template is left', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_open_none', status: 'dead_letter', body_text: null });
      insertOutboxEmail(db, { id: 'el_open_retired', template_key: 'some_retired_key', status: 'sent', body_text: null });
    });
    for (const id of ['el_open_none', 'el_open_retired']) {
      const res = await open(id);
      expect(res.status, id).toBe(200);
      expect(shownText(res.text), id).toBeNull();
      expect(marking(res.text), id).toMatch(/not kept.*no template/);
      expect(openings(id).map((r) => JSON.parse(r.metadata_json).shown), id).toEqual(['nothing']);
    }
  });

  // Defect caught: somebody who is not an administrator reads a member's mail,
  // or a message is shown at an address that leaves no record.
  it('shows nothing and records nothing for anyone but an administrator, or by a plain link', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_open_gate', status: 'sent', body_text: 'PRIVATE-WORDS' }));
    const member = await open('el_open_gate', {}, memberCookie());
    expect(member.status).toBe(403);
    const visitor = await request(createApp()).post('/admin/email-log/el_open_gate/open').type('form').send({});
    expect(visitor.status).toBe(302);
    expect(visitor.headers.location).toMatch(/^\/login/);
    const link = await request(createApp()).get('/admin/email-log/el_open_gate/open').set('Cookie', adminCookie());
    expect(link.status).toBe(404);
    for (const res of [member, visitor, link]) expect(res.text).not.toContain('PRIVATE-WORDS');
    expect(openings('el_open_gate')).toEqual([]);
  });

  // Defect caught: a message is shown although the record of the reading could
  // not be written.
  it('does not show the message when the opening cannot be recorded', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_open_unrecorded', status: 'sent', body_text: 'PRIVATE-WORDS' });
      db.exec(`CREATE TRIGGER el_refuse_audit BEFORE INSERT ON audit_entries
        BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    });
    try {
      expectLoggedError(/./);
      const res = await open('el_open_unrecorded');
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('PRIVATE-WORDS');
    } finally {
      withDb((db) => db.exec('DROP TRIGGER el_refuse_audit'));
    }
  });

  it('answers an unknown message with a 404 and records nothing', async () => {
    expect((await open('el_no_such')).status).toBe(404);
    expect(openings('el_no_such')).toEqual([]);
  });

  /** One message's opening form as the listing renders it. */
  const openForm = (html: string, id: string) => {
    const form = formsOn(html).filter((f) => f.action === `/admin/email-log/${id}/open`);
    expect(form, `one opening form for ${id}`).toHaveLength(1);
    return Object.fromEntries(form[0].fields.map((f) => [f.name, f.value]));
  };

  // Defect caught: an administrator checking one member's messages is thrown
  // back to the last week of everybody's mail after reading each one.
  it('leads back to the listing the message was opened from', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_open_back', status: 'sent', template_key: 'vouch_confirmation',
      recipient_email: 'who+tag@example.com', body_text: 'Words.',
    }));
    const listing = '/admin/email-log?recipient=who%2Btag&template=vouch_confirmation&status=sent';
    const page = await request(createApp()).get(listing).set('Cookie', adminCookie());
    const opened = await open('el_open_back', openForm(page.text, 'el_open_back'));
    const back = /<p class="page-back-link"><a href="([^"]*)"/.exec(opened.text);
    expect(decode(back?.[1] ?? '')).toBe(listing);
  });

  // Defect caught: an overlong reason is cut short or opens the message anyway,
  // or the refusal loses what was typed and the way to correct it.
  it('refuses a reason over 300 characters, keeping it in that message’s own form', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_open_long', status: 'sent', body_text: 'PRIVATE-WORDS' });
      insertOutboxEmail(db, { id: 'el_open_other', status: 'sent', body_text: 'Other.' });
    });
    const refused = await open('el_open_long', { reason: 'r'.repeat(301) });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('class="form-error-banner"');
    expect(refused.text).not.toContain('PRIVATE-WORDS');
    expect(openings('el_open_long')).toEqual([]);
    expect(openForm(refused.text, 'el_open_other').reason).toBe('');

    const again = openForm(refused.text, 'el_open_long');
    expect(again.reason).toBe('r'.repeat(301));
    const corrected = await open('el_open_long', { ...again, reason: 'r'.repeat(300) });
    expect(corrected.status).toBe(200);
    expect(openings('el_open_long').map((r) => r.reason_text)).toEqual(['r'.repeat(300)]);
  });
});

// A message the sender has given up on is the one thing on this surface an
// administrator can act on, and until now nothing could: the row held the
// dashboard's urgent signal until retention deleted it three months later.
// Reviewing settles it without claiming the message was delivered.
describe('POST /admin/email-log/:id/review', () => {
  function outboxRow(id: string): {
    status: string; reviewed_at: string | null; reviewed_by_member_id: string | null;
    review_note: string | null; version: number;
  } {
    return withDb((db) => db
      .prepare('SELECT status, reviewed_at, reviewed_by_member_id, review_note, version FROM outbox_emails WHERE id = ?')
      .get(id)) as {
        status: string; reviewed_at: string | null; reviewed_by_member_id: string | null;
        review_note: string | null; version: number;
      };
  }

  function auditRows(entityId: string): { action_type: string; actor_member_id: string | null; reason_text: string | null; metadata_json: string }[] {
    return withDb((db) => db
      .prepare("SELECT action_type, actor_member_id, reason_text, metadata_json FROM audit_entries WHERE entity_type = 'outbox_email' AND entity_id = ? ORDER BY id")
      .all(entityId)) as { action_type: string; actor_member_id: string | null; reason_text: string | null; metadata_json: string }[];
  }

  it('redirects an unauthenticated visitor and reviews nothing', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_anon', status: 'dead_letter' }));
    const res = await request(createApp())
      .post('/admin/email-log/el_rev_anon/review')
      .type('form').send({ note: 'Letting myself in.' });
    expect(res.status).toBe(302);
    expect(res.headers['location']).toContain('/login');
    expect(outboxRow('el_rev_anon').reviewed_at).toBeNull();
  });

  it('403s a signed-in non-admin and reviews nothing', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_member', status: 'dead_letter' }));
    const res = await request(createApp())
      .post('/admin/email-log/el_rev_member/review')
      .set('Cookie', memberCookie())
      .type('form').send({ note: 'Not mine to settle.' });
    expect(res.status).toBe(403);
    expect(outboxRow('el_rev_member').reviewed_at).toBeNull();
  });

  it('records the review with its note and audits it, leaving the delivery status alone', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_rev_ok', status: 'dead_letter', template_key: 'account_verify',
      recipient_member_id: MEMBER_ID, recipient_email: null,
    }));

    const res = await request(createApp())
      .post('/admin/email-log/el_rev_ok/review')
      .set('Cookie', adminCookie())
      .type('form').send({ note: 'Address does not exist yet; nothing to resend.' });

    expect(res.status).toBe(303);
    const row = outboxRow('el_rev_ok');
    expect(row.reviewed_at).not.toBeNull();
    expect(row.reviewed_by_member_id).toBe(ADMIN_ID);
    expect(row.review_note).toBe('Address does not exist yet; nothing to resend.');
    // The review is a judgement, not a delivery claim.
    expect(row.status).toBe('dead_letter');
    expect(row.version).toBe(2);

    const audit = auditRows('el_rev_ok');
    expect(audit).toHaveLength(1);
    expect(audit[0].action_type).toBe('email.dead_letter_reviewed');
    expect(audit[0].actor_member_id).toBe(ADMIN_ID);
    expect(JSON.parse(audit[0].metadata_json).recipientMemberId).toBe(MEMBER_ID);
    // The permanent ledger names the recipient by id, never by address.
    expect(audit[0].metadata_json).not.toContain('@example.com');
  });

  it('shows the review on the row afterwards and offers no second form', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_shown', status: 'dead_letter', subject: 'Already settled' }));
    await request(createApp())
      .post('/admin/email-log/el_rev_shown/review')
      .set('Cookie', adminCookie())
      .type('form').send({ note: 'Seen and settled.' });

    const page = await request(createApp()).get('/admin/email-log').set('Cookie', adminCookie());
    expect(page.text).toContain('Seen and settled.');
    expect(page.text).toContain('Reviewed ');
    expect(page.text).not.toContain('/admin/email-log/el_rev_shown/review');
  });

  it('tells a second administrator that nothing changed, and keeps the first note', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_twice', status: 'dead_letter' }));
    await request(createApp())
      .post('/admin/email-log/el_rev_twice/review')
      .set('Cookie', adminCookie())
      .type('form').send({ note: 'First look.' });

    const second = await request(createApp())
      .post('/admin/email-log/el_rev_twice/review')
      .set('Cookie', adminCookie())
      .type('form').send({ note: 'Second look.' });

    expect(second.status).toBe(303);
    expect(outboxRow('el_rev_twice').review_note).toBe('First look.');
    expect(auditRows('el_rev_twice')).toHaveLength(1);
  });

  // Defect caught: the review note carries markup, control characters or
  // stacked blank lines onto the row and into the permanent ledger, or a note
  // of markup alone is recorded as text rather than as no note.
  it('records the note cleaned, and one that is only markup as none', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_rev_clean', status: 'dead_letter' });
      insertOutboxEmail(db, { id: 'el_rev_markup', status: 'dead_letter' });
    });
    const review = (note: string, id = 'el_rev_clean') => request(createApp())
      .post(`/admin/email-log/${id}/review`)
      .set('Cookie', adminCookie())
      .type('form').send({ note });

    expect((await review('<b> </b>', 'el_rev_markup')).status).toBe(303);
    expect(outboxRow('el_rev_markup').review_note).toBeNull();

    expect((await review('First <i>para</i>\u009b Café\r\n\r\n\r\n\r\n\r\nSecond para')).status).toBe(303);
    const cleaned = 'First para Café\n\nSecond para';
    expect(outboxRow('el_rev_clean').review_note).toBe(cleaned);
    expect(auditRows('el_rev_clean').map((a) => a.reason_text)).toEqual([cleaned]);
  });

  // Defect caught: a review with no note is refused, or records blank text
  // where the row and the ledger should say no note was given.
  it('settles a message with no note, recording none', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_nonote', status: 'dead_letter' }));
    const res = await request(createApp())
      .post('/admin/email-log/el_rev_nonote/review')
      .set('Cookie', adminCookie())
      .type('form').send({ note: '   ' });
    expect(res.status).toBe(303);
    const row = outboxRow('el_rev_nonote');
    expect(row.reviewed_at).not.toBeNull();
    expect(row.reviewed_by_member_id).toBe(ADMIN_ID);
    expect(row.review_note).toBeNull();
    expect(auditRows('el_rev_nonote').map((a) => a.reason_text)).toEqual([null]);
  });

  // Defect caught: a 422 re-render with no message of any kind, so a refused
  // review looks exactly like a click that did nothing: same listing, same
  // rows, no explanation anywhere on the page.
  it('says why it refused a review whose note is too long, in the refusal treatment', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_silent', status: 'dead_letter' }));
    const res = await request(createApp())
      .post('/admin/email-log/el_rev_silent/review')
      .set('Cookie', adminCookie())
      .type('form').send({ note: 'z'.repeat(301) });

    expect(res.status).toBe(422);
    expect(res.text).toContain(
      '<div class="form-error-banner" role="alert">Keep the note under 300 characters.</div>',
    );
    expect(res.text).not.toContain('form-success-banner');
  });

  // The banner the administrator reads has to tell the two refusals apart: a
  // message already settled by a colleague is not the same as one the sender
  // may still deliver, and reporting either as the other misleads them about
  // what happened to the message.
  async function bannerAfterPost(id: string, note: string): Promise<string> {
    const app = createApp();
    const post = await request(app)
      .post(`/admin/email-log/${id}/review`)
      .set('Cookie', adminCookie())
      .type('form').send({ note });
    expect(post.status).toBe(303);
    const flash = (post.headers['set-cookie'] as unknown as string[]) ?? [];
    const page = await request(app)
      .get('/admin/email-log')
      .set('Cookie', [adminCookie(), ...flash.map((c) => c.split(';')[0])]);
    return page.text;
  }

  it('reviews nothing on a message the sender may still deliver, and says which refusal it was', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_rev_pending', status: 'pending' });
      insertOutboxEmail(db, { id: 'el_rev_failed',  status: 'failed' });
    });

    for (const id of ['el_rev_pending', 'el_rev_failed']) {
      const banner = await bannerAfterPost(id, 'Too early.');
      expect(banner, `${id} must report nothing to review`).toContain('not in a failed state');
      // A refusal reads as a refusal. The words alone are not enough: rendered
      // green they would tell the administrator their review landed.
      expect(banner, `${id} must be refused in the refusal treatment`).toContain(
        '<div class="form-error-banner" role="alert">That message is not in a failed state, so there is nothing to review.</div>',
      );
      expect(banner, `${id} must not claim success`).not.toContain('form-success-banner');
      expect(outboxRow(id).reviewed_at, `${id} must not be reviewable`).toBeNull();
      expect(auditRows(id)).toHaveLength(0);
    }
  });

  it('reports a review that landed in the success treatment', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_tone_ok', status: 'dead_letter' }));

    const banner = await bannerAfterPost('el_rev_tone_ok', 'Address is dead; nothing to resend.');
    expect(banner).toContain(
      '<div class="form-success-banner" role="status">Message marked reviewed.',
    );
    expect(banner).not.toContain('form-error-banner');
  });

  it('tells an administrator reviewing a settled message that it was already reviewed', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_settled', status: 'dead_letter' }));
    await request(createApp())
      .post('/admin/email-log/el_rev_settled/review')
      .set('Cookie', adminCookie())
      .type('form').send({ note: 'First look.' });

    const banner = await bannerAfterPost('el_rev_settled', 'Second look.');
    expect(banner).toContain('already reviewed');
    // Nothing changed, so neither the green nor the red treatment is honest.
    expect(banner).toContain(
      '<p class="form-notice" role="status">That message was already reviewed, so nothing changed.</p>',
    );
    expect(banner).not.toContain('form-success-banner');
    expect(banner).not.toContain('form-error-banner');
  });

  it('offers the control on a message held for manual review as well', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_rev_manual', status: 'manual_review' }));
    const page = await request(createApp()).get('/admin/email-log').set('Cookie', adminCookie());
    expect(page.text).toContain('/admin/email-log/el_rev_manual/review');
  });

  /** The review form for one message as the page renders it: where it posts,
   *  its hidden fields, and the note box's contents. */
  function reviewForm(html: string, id: string): { fields: Record<string, string>; note: string } | null {
    const form = new RegExp(`<form method="POST" action="/admin/email-log/${id}/review"[^>]*>([\\s\\S]*?)</form>`).exec(html);
    if (!form) return null;
    const fields: Record<string, string> = {};
    for (const m of form[1].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) fields[m[1]] = m[2];
    return { fields, note: /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(form[1])![1] };
  }

  // Defect caught: working through a filtered list of failures, the
  // administrator is thrown back to the last week of all mail after each one.
  it('returns to the listing the review was made from, its filters, dates and page included', async () => {
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
    withDb((db) => {
      for (let i = 0; i < 51; i += 1) {
        insertOutboxEmail(db, {
          id: `el_ret_${String(i).padStart(2, '0')}`, status: 'dead_letter', template_key: 'account_verify',
          recipient_email: 'who+tag@example.com', created_at: old,
        });
      }
    });
    const from = old.slice(0, 10);
    const listing = `/admin/email-log?recipient=who%2Btag&template=account_verify&status=dead_letter&from=${from}&to=${from}&page=2`;
    const page = await request(createApp()).get(listing).set('Cookie', adminCookie());
    // One message lies past the first page of fifty: the lowest id, as all share a time.
    const form = reviewForm(page.text, 'el_ret_00')!;
    const res = await request(createApp()).post('/admin/email-log/el_ret_00/review')
      .set('Cookie', adminCookie()).type('form').send({ ...form.fields, note: 'Seen.' });
    expect(res.status).toBe(303);
    expect(res.headers['location']).toBe(listing);
    expect(outboxRow('el_ret_00').review_note).toBe('Seen.');
  });

  // Defect caught: a refused review throws away what the administrator typed,
  // and an older message vanishes from the page that refuses it.
  it('gives a refused note back in that message’s own form, on the same listing, ready to correct', async () => {
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_ref_a', status: 'dead_letter', recipient_email: 'late@example.com', created_at: old });
      insertOutboxEmail(db, { id: 'el_ref_b', status: 'dead_letter', recipient_email: 'late@example.com', created_at: old });
      insertOutboxEmail(db, { id: 'el_ref_other', status: 'dead_letter', recipient_email: 'else@example.com' });
    });
    const listing = await request(createApp()).get('/admin/email-log?recipient=late').set('Cookie', adminCookie());
    const typed = `<b>Phoned</b> ${'x'.repeat(320)}`;
    const refused = await request(createApp()).post('/admin/email-log/el_ref_a/review')
      .set('Cookie', adminCookie()).type('form').send({ ...reviewForm(listing.text, 'el_ref_a')!.fields, note: typed });

    expect(refused.status).toBe(422);
    const again = reviewForm(refused.text, 'el_ref_a')!;
    expect(again.note).toBe(`&lt;b&gt;Phoned&lt;/b&gt; ${'x'.repeat(320)}`);
    expect(reviewForm(refused.text, 'el_ref_b')!.note).toBe('');
    expect(reviewForm(refused.text, 'el_ref_other')).toBeNull();
    expect(outboxRow('el_ref_a').reviewed_at).toBeNull();

    const corrected = await request(createApp()).post('/admin/email-log/el_ref_a/review')
      .set('Cookie', adminCookie()).type('form').send({ ...again.fields, note: 'Phoned.' });
    expect(corrected.status).toBe(303);
    expect(corrected.headers['location']).toBe('/admin/email-log?recipient=late');
    expect(outboxRow('el_ref_a').review_note).toBe('Phoned.');
  });

  // Defect caught: a review refused from a stale page, whose filters no longer
  // match the message, comes back with neither the message nor the note.
  it('shows a refused message once, whatever the listing holds', async () => {
    withDb((db) => {
      insertOutboxEmail(db, { id: 'el_ref_hidden', status: 'dead_letter', created_at: '2026-01-02T00:00:00.000Z' });
      insertOutboxEmail(db, { id: 'el_ref_shown', status: 'dead_letter' });
    });
    for (const [id, body] of [
      ['el_ref_hidden', {}],
      ['el_ref_hidden', { status: 'pending', recipient: 'nobody', page: '9' }],
      ['el_ref_shown', {}],
    ] as const) {
      const res = await request(createApp()).post(`/admin/email-log/${id}/review`)
        .set('Cookie', adminCookie()).type('form').send({ ...body, note: 'y'.repeat(301) });
      expect(res.status).toBe(422);
      expect(res.text.split(`action="/admin/email-log/${id}/review"`)).toHaveLength(2);
      expect(reviewForm(res.text, id)!.note).toBe('y'.repeat(301));
    }
  });

  // Defect caught: a repeated or unknown field crashing the page instead of
  // being refused as the form's own error.
  it('refuses a repeated filter or an unknown message without failing', async () => {
    withDb((db) => insertOutboxEmail(db, { id: 'el_ref_twice', status: 'dead_letter' }));
    const twice = await request(createApp()).post('/admin/email-log/el_ref_twice/review')
      .set('Cookie', adminCookie()).type('form').send('status=failed&status=sent&note=Kept');
    expect(twice.status).toBe(422);
    expect(reviewForm(twice.text, 'el_ref_twice')!.note).toBe('Kept');
    expect(outboxRow('el_ref_twice').reviewed_at).toBeNull();

    const unknown = await request(createApp()).post('/admin/email-log/el_no_such/review')
      .set('Cookie', adminCookie()).type('form').send({ note: 'y'.repeat(301) });
    expect(unknown.status).toBe(422);
    expect(unknown.text).not.toContain('el_no_such');
  });

  it('persists only the review fields when the body carries extras', async () => {
    withDb((db) => insertOutboxEmail(db, {
      id: 'el_rev_extras', status: 'dead_letter', recipient_email: 'victim@example.com',
    }));

    const res = await request(createApp())
      .post('/admin/email-log/el_rev_extras/review')
      .set('Cookie', adminCookie())
      .type('form')
      .send({
        note: 'Settled.',
        status: 'sent',
        recipient_email: 'attacker@example.com',
        sent_at: '2026-01-01T00:00:00.000Z',
        reviewed_by_member_id: MEMBER_ID,
      });

    expect(res.status).toBe(303);
    const row = withDb((db) => db
      .prepare('SELECT status, recipient_email, sent_at, reviewed_by_member_id FROM outbox_emails WHERE id = ?')
      .get('el_rev_extras')) as { status: string; recipient_email: string; sent_at: string | null; reviewed_by_member_id: string };
    expect(row.status).toBe('dead_letter');
    expect(row.recipient_email).toBe('victim@example.com');
    expect(row.sent_at).toBeNull();
    expect(row.reviewed_by_member_id).toBe(ADMIN_ID);
  });
});
