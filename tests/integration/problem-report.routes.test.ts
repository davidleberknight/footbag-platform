/**
 * Website problem reports, from both sides.
 *
 * A member opens the Report a Problem form from any page's footer or from the
 * Contact Admin form, and a signed-out visitor is sent to log in and brought
 * back to it. A submission becomes one open item in the platform area, counted
 * toward the member's open-request cap, recognised when sent twice, and
 * confirmed by email; its fields and the browser's description of itself stay
 * in the row's purgeable text and out of the audit ledger. An administrator
 * sees every field, opens the development tracker's bug form prefilled from the
 * report with the member taken out of it, and either records the bug report
 * filed or dismisses the report with a reason, neither of which mails the
 * member.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertWorkQueueItem, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('4813');
// The development tracker's new-issue address, the same in every environment.
const BUG_FORM_BASE = 'https://github.com/davidleberknight/footbag-dev-tester/issues/new';

const MEMBER_ID    = 'member_problem_reporter';
const MEMBER_SLUG  = 'problem_reporter';
const MEMBER_NAME  = 'Quincy Reporter';
const MEMBER_EMAIL = 'quincy.reporter@example.com';
const ADMIN_ID     = 'member_problem_admin';
const BROWSER      = 'Mozilla/5.0 (X11; Linux x86_64) ProbeBrowser/42.0';
// The site's own origin, as this suite's environment configures it.
const BASE_URL     = process.env.PUBLIC_BASE_URL!;

let createApp: Awaited<ReturnType<typeof importApp>>;

const memberCookie = (): string => `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID })}`;
const adminCookie  = (): string => `__Host-footbag_session=${createTestSessionJwt({ memberId: ADMIN_ID, role: 'admin' })}`;

function readDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath, { readonly: true });
  try { return fn(db); } finally { db.close(); }
}

interface ReportRow {
  id: string; status: string; entity_type: string; entity_id: string;
  reason_text: string | null; detail_text: string | null; decision_label: string | null;
}

const reports = (): ReportRow[] => readDb((db) => db.prepare(
  "SELECT id, status, entity_type, entity_id, reason_text, detail_text, decision_label FROM work_queue_items WHERE task_type = 'website_problem_report'",
).all() as ReportRow[]);

const outboxFor = (template: string): Array<{ body_text: string; subject: string }> => readDb((db) => db.prepare(
  'SELECT body_text, subject FROM outbox_emails WHERE template_key = ? AND recipient_member_id = ?',
).all(template, MEMBER_ID) as Array<{ body_text: string; subject: string }>);

const auditCount = (): number => readDb((db) => (db.prepare(
  'SELECT COUNT(*) AS n FROM audit_entries WHERE entity_id = ? OR actor_member_id = ?',
).get(MEMBER_ID, MEMBER_ID) as { n: number }).n);

const auditOf = (actionType: string): Array<{ reason_text: string | null; metadata_json: string | null }> =>
  readDb((db) => db.prepare(
    'SELECT reason_text, metadata_json FROM audit_entries WHERE action_type = ?',
  ).all(actionType) as Array<{ reason_text: string | null; metadata_json: string | null }>);

const FULL_REPORT = {
  summary:       `My club page will not save. ${MEMBER_NAME} here, please help.`,
  page_url:      `${BASE_URL}/members/${MEMBER_SLUG}/edit`,
  error_message: 'Error 500: <anonymous> failed',
  steps:         'Open my profile.\nChange the city.\nPress Save.',
};

function submit(body: Record<string, string>, userAgent = BROWSER) {
  return request(createApp())
    .post('/report-problem')
    .set('Cookie', memberCookie())
    .set('User-Agent', userAgent)
    .type('form')
    .send(body);
}

/** The value of one input or textarea on a rendered form. */
function fieldValue(html: string, name: string): string | null {
  const input = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`));
  if (input) return input[1];
  const area = html.match(new RegExp(`<textarea[^>]*name="${name}"[^>]*>([\\s\\S]*?)</textarea>`));
  return area ? area[1] : null;
}

function decodeHtml(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#x3D;/g, '=')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/** The Create Bug Report link on an item page, decoded and parsed. */
function bugLink(html: string): { url: URL; tag: string } | null {
  const tag = html.match(/<a [^>]*href="([^"]*)"[^>]*target="_blank"[^>]*>/);
  if (!tag) return null;
  return { url: new URL(decodeHtml(tag[1])), tag: tag[0] };
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, {
    id: MEMBER_ID, slug: MEMBER_SLUG, display_name: MEMBER_NAME, real_name: MEMBER_NAME, login_email: MEMBER_EMAIL,
  });
  insertMember(db, {
    id: ADMIN_ID, slug: 'problem_admin', display_name: 'Problem Admin', login_email: 'problem.admin@example.com', is_admin: 1,
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

beforeEach(() => {
  const db = new BetterSqlite3(dbPath);
  db.prepare('DELETE FROM work_queue_items').run();
  db.prepare('DELETE FROM outbox_emails').run();
  db.close();
});

describe('reaching the form', () => {
  // Defect: the form is reachable signed out, or sign-in drops the member on
  // their profile and the page they were reporting is lost on the way.
  it('sends a signed-out visitor to log in and back to the form with the page they came from', async () => {
    const res = await request(createApp()).get('/report-problem?page=%2Fevents');
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location, BASE_URL);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('returnTo')).toBe('/report-problem?page=%2Fevents');
  });

  // Defect: the footer link loses the page, so the member retypes it; or an
  // error page reflects the requested address back into its own markup.
  it('links every footer to the form, carrying the page it was clicked on, but not from an error page', async () => {
    const page = await request(createApp()).get('/clubs');
    expect(page.status).toBe(200);
    expect(decodeHtml(page.text)).toContain('href="/report-problem?page=%2Fclubs"');

    const missing = await request(createApp()).get('/clubs/no_such_club_here');
    expect(missing.status).toBe(404);
    expect(missing.text).toContain('href="/report-problem"');
    expect(missing.text).not.toContain('no_such_club_here"');

    // A page whose address carries a single-use token keeps the token out of
    // the footer link, so a forwarded problem report cannot replay it. A live
    // link is used so the page is the reset form, not an error page whose
    // footer drops the address anyway.
    const { accountTokenService } = await import('../../src/services/accountTokenService');
    const { rawToken } = accountTokenService.issueToken({
      memberId: MEMBER_ID, tokenType: 'password_reset', ttlHours: 1,
    });
    const reset = await request(createApp()).get(`/password/reset/${rawToken}`);
    expect(reset.status).toBe(200);
    expect(reset.text).toContain('href="/report-problem"');
    expect(reset.text).not.toContain('/report-problem?page');
  });

  // Defect: a member on the Contact Admin form has no way to find the
  // problem-report form, and files a website fault as a contact request.
  it('links the form from the Contact Admin page', async () => {
    const res = await request(createApp())
      .get(`/members/${MEMBER_SLUG}/contact-admin`)
      .set('Cookie', memberCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="/report-problem"');
  });

  // Defect: the footer's page is not prefilled, or a crafted link puts another
  // site's address in front of the member as if it were the page they used.
  it('prefills the affected page only with an address on this site', async () => {
    const own = await request(createApp()).get('/report-problem?page=%2Fclubs%2Fsome_club').set('Cookie', memberCookie());
    expect(own.status).toBe(200);
    expect(fieldValue(own.text, 'page_url')).toBe(`${BASE_URL}/clubs/some_club`);

    for (const hostile of ['https://evil.example/x', '//evil.example/x', 'javascript:alert(1)']) {
      const res = await request(createApp())
        .get(`/report-problem?page=${encodeURIComponent(hostile)}`)
        .set('Cookie', memberCookie());
      expect(fieldValue(res.text, 'page_url'), hostile).toBe('');
    }
  });

  // Defect: the member is told the confirmation goes to an address that is not
  // their login email, or the link to correct it leads somewhere else; or the
  // form posts anywhere but its own handler.
  it('shows where the confirmation goes and how to correct it, on a form that posts to its own handler', async () => {
    const res = await request(createApp()).get('/report-problem').set('Cookie', memberCookie());
    expect(res.text).toContain(MEMBER_EMAIL);
    expect(res.text).toContain(`href="/members/${MEMBER_SLUG}/edit"`);
    const forms = res.text.match(/<form [^>]*method="POST"[^>]*>/g) ?? [];
    expect(forms.filter((f) => f.includes('action="/report-problem"'))).toHaveLength(1);
    expect(res.text).toMatch(/<textarea[^>]*name="summary"[^>]*required/);
    expect(res.text).toContain('data-volunteer-notice');
  });
});

describe('submitting a report', () => {
  // Defect: the report lands in the wrong queue or area, loses a field or the
  // browser string, writes the member's words into the append-only ledger, or
  // sends no confirmation (or one that quotes the report back).
  it('opens one platform item holding every field and the browser, confirms by email, and writes no audit row', async () => {
    const auditBefore = auditCount();
    const res = await submit(FULL_REPORT);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('/report-problem');

    const rows = reports();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.status).toBe('open');
    expect(row.entity_type).toBe('member');
    expect(row.entity_id).toBe(MEMBER_ID);
    expect(row.reason_text).toBe(`Website problem: ${FULL_REPORT.summary}`);
    for (const value of [FULL_REPORT.summary, FULL_REPORT.page_url, 'Error 500:', FULL_REPORT.steps, BROWSER]) {
      expect(row.detail_text, value).toContain(value);
    }
    expect(auditCount()).toBe(auditBefore);

    const mail = outboxFor('website_problem_report_received');
    expect(mail).toHaveLength(1);
    expect(mail[0].body_text).toContain(MEMBER_NAME);
    expect(mail[0].body_text).not.toContain('club page will not save');

    const page = await request(createApp())
      .get('/report-problem')
      .set('Cookie', `${memberCookie()}; ${res.headers['set-cookie'][0].split(';')[0]}`);
    expect(page.text).toContain('class="form-success-banner"');
  });

  // Defect: a double click or a back-and-resubmit files the report twice,
  // mails twice, or shows the member a refusal for a report that landed.
  it('recognises the same report sent again and opens, mails and records nothing more', async () => {
    await submit(FULL_REPORT);
    const auditBefore = auditCount();
    const again = await submit(FULL_REPORT);
    expect(again.status).toBe(303);
    expect(again.headers.location).toBe('/report-problem');
    expect(reports()).toHaveLength(1);
    expect(outboxFor('website_problem_report_received')).toHaveLength(1);
    expect(auditCount()).toBe(auditBefore);

    // A different report from the same member is a report of its own.
    await submit({ ...FULL_REPORT, summary: 'A second, different problem.' });
    expect(reports()).toHaveLength(2);
  });

  // Defect: a report with no summary is filed, or the refusal throws away what
  // the member typed, or the form it shows back cannot then be sent.
  it('refuses a report with no summary, keeps what was typed, and accepts the corrected form', async () => {
    const refused = await submit({ ...FULL_REPORT, summary: '   ' });
    expect(refused.status).toBe(422);
    expect(refused.text).toContain('class="form-error-banner"');
    expect(decodeHtml(fieldValue(refused.text, 'page_url') ?? '')).toBe(FULL_REPORT.page_url);
    expect(decodeHtml(fieldValue(refused.text, 'steps') ?? '')).toBe(FULL_REPORT.steps);
    expect(reports()).toHaveLength(0);

    const fixed = await submit({ ...FULL_REPORT, summary: 'Saving my profile fails.' });
    expect(fixed.status).toBe(303);
    expect(reports()).toHaveLength(1);
  });

  // Defect: a field's cap is off by one in either direction, refusing a
  // report the form allowed or storing one past the limit.
  it('holds each field to its cap, accepting it exactly at the limit', async () => {
    const caps: Array<[string, number]> = [['summary', 2000], ['page_url', 500], ['error_message', 2000], ['steps', 4000]];
    for (const [field, max] of caps) {
      const over = await submit({ ...FULL_REPORT, [field]: 'x'.repeat(max + 1) });
      expect(over.status, `${field} over`).toBe(422);
      const at = await submit({ ...FULL_REPORT, [field]: 'y'.repeat(max) });
      expect(at.status, `${field} at`).toBe(303);
      expect(reports(), field).toHaveLength(1);
      // Clear the accepted report, so the open-request cap never decides a case.
      const db = new BetterSqlite3(dbPath);
      db.prepare('DELETE FROM work_queue_items').run();
      db.close();
    }
  });

  // Defect: problem reports escape the member's open-request cap, or the cap
  // forgets them when a contact request is filed after them.
  it('counts toward the open-request cap shared with contact requests, both ways', async () => {
    const db = new BetterSqlite3(dbPath);
    for (const n of [1, 2]) {
      insertWorkQueueItem(db, {
        task_type: 'member_contact_request', entity_type: 'member', entity_id: MEMBER_ID,
        created_by: MEMBER_ID, reason_text: `Other: request ${n}`, detail_text: `request ${n}`,
      });
    }
    db.close();
    expect((await submit({ ...FULL_REPORT, summary: 'Third open request.' })).status).toBe(303);

    const capped = await submit({ ...FULL_REPORT, summary: 'Fourth open request.' });
    expect(capped.status).toBe(429);
    expect(decodeHtml(fieldValue(capped.text, 'summary') ?? '')).toBe('Fourth open request.');
    expect(reports()).toHaveLength(1);

    const contact = await request(createApp())
      .post(`/members/${MEMBER_SLUG}/contact-admin`)
      .set('Cookie', memberCookie())
      .type('form')
      .send({ category: 'other', message: 'A fourth request through the contact form.' });
    expect(contact.status).toBe(429);
  });
});

describe('the administrator side', () => {
  async function fileAndOpen(body: Record<string, string> = FULL_REPORT): Promise<{ id: string; html: string }> {
    expect((await submit(body)).status).toBe(303);
    const [row] = reports();
    const res = await request(createApp()).get(`/admin/work-queue/${row.id}`).set('Cookie', adminCookie());
    expect(res.status).toBe(200);
    return { id: row.id, html: res.text };
  }

  // Defect: a field the member typed, or the browser, is missing from the item
  // page, or the member's text is rendered as markup.
  it('shows every field the member entered, escaped, the browser, and who reported it', async () => {
    const hostile = { ...FULL_REPORT, error_message: 'Fails when x < 3 & "y" is set' };
    const { html } = await fileAndOpen(hostile);
    const block = html.slice(html.indexOf('data-problem-report'), html.indexOf('</dl>', html.indexOf('data-problem-report')));
    expect(block).toContain('Fails when x &lt; 3 &amp; &quot;y&quot; is set');
    for (const value of [FULL_REPORT.page_url, 'Press Save.', BROWSER]) {
      expect(decodeHtml(block), value).toContain(value);
    }
    expect(html).toContain(`href="/members/${MEMBER_SLUG}"`);
  });

  // Defect: the bug form is not prefilled from the report, does not open in a
  // new tab, or carries the reporting member's name, email, slug or id into a
  // tracker that only developers read.
  it('prefills the bug form from the report without the member, in a new tab', async () => {
    // The member names themselves every way the platform knows them.
    const identifying = `Reach me at ${MEMBER_EMAIL.toUpperCase()}; my id is ${MEMBER_ID}.`;
    const { html } = await fileAndOpen({
      ...FULL_REPORT,
      error_message: `${FULL_REPORT.error_message}\n${identifying}`,
      steps:         `${FULL_REPORT.steps}\nSign in as ${MEMBER_NAME}.`,
    });
    const link = bugLink(html);
    expect(link).not.toBeNull();
    const { url, tag } = link!;
    expect(`${url.origin}${url.pathname}`).toBe(BUG_FORM_BASE);
    expect(tag).toContain('target="_blank"');
    expect(tag).toContain('rel="noopener noreferrer"');
    const q = url.searchParams;
    expect(q.get('template')).toBe('bug.yml');
    expect(q.get('title')).toMatch(/^Bug: My club page will not save\./);
    expect(q.get('what_happened')).toContain('My club page will not save.');
    expect(q.get('what_happened')).toContain('Error 500:');
    expect(q.get('where')).toBe(`${BASE_URL}/members/[member]/edit`);
    expect(q.get('what_happened')).toContain('Reach me at [member]; my id is [member].');
    expect(q.get('steps')).toBe(`${FULL_REPORT.steps}\nSign in as [member].`);
    expect(q.get('device')).toBe(BROWSER);
    expect(q.has('signed_in_as')).toBe(false);
    const whole = decodeURIComponent(url.search).toLowerCase();
    for (const identity of [MEMBER_NAME, MEMBER_EMAIL, MEMBER_SLUG, MEMBER_ID]) {
      expect(whole, identity).not.toContain(identity.toLowerCase());
    }
  });

  // Defect: a long report built from multi-byte text produces an address
  // GitHub refuses as too long, so the administrator gets an error page.
  it('keeps the bug form address short enough for GitHub, whatever the report holds', async () => {
    // Four UTF-16 units, each encoding to nine or twelve characters in an
    // address; every field filled to its cap.
    const wide = '\u{1F41B}é中';
    const { html } = await fileAndOpen({
      summary: wide.repeat(500), page_url: `${BASE_URL}/${'p'.repeat(470)}`,
      error_message: wide.repeat(500), steps: wide.repeat(1000),
    });
    const { url } = bugLink(html)!;
    expect(url.toString().length).toBeLessThan(8000);
    expect(url.searchParams.get('steps')!.length).toBeGreaterThan(0);
    // No character is cut in half, which would leave a lone surrogate.
    expect(url.searchParams.get('steps')).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  // Defect: marking the report filed asks the administrator to choose from a
  // list of one, records the wrong decision, writes no audit row, or mails the
  // member; or a missing note closes the item anyway.
  it('records the bug report as filed with a required note, one audit row and no mail', async () => {
    const { id, html } = await fileAndOpen();
    const form = html.slice(html.indexOf(`action="/admin/work-queue/${id}/resolve"`));
    const formHtml = form.slice(0, form.indexOf('</form>'));
    expect(formHtml).toContain('name="decision_label" value="bug_filed"');
    expect(formHtml).not.toContain('<select');
    expect(formHtml).toMatch(/<textarea[^>]*name="resolution_note"[^>]*required/);

    const noNote = await request(createApp())
      .post(`/admin/work-queue/${id}/resolve`).set('Cookie', adminCookie()).type('form')
      .send({ decision_label: 'bug_filed', resolution_note: '' });
    expect(noNote.status).toBe(422);
    expect(reports()[0].status).toBe('open');

    const mailBefore = readDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n);
    const filed = await request(createApp())
      .post(`/admin/work-queue/${id}/resolve`).set('Cookie', adminCookie()).type('form')
      .send({ decision_label: 'bug_filed', resolution_note: 'Bug #812' });
    expect(filed.status).toBe(303);
    const [row] = reports();
    expect(row.status).toBe('resolved');
    expect(row.decision_label).toBe('bug_filed');
    expect(row.reason_text).toBe('Bug #812');
    const audit = auditOf('support.problem_report_filed');
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata_json).not.toContain(BROWSER);
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n)).toBe(mailBefore);
  });

  // Defect: a report is dismissed without a reason, the dismissal is not
  // audited under its own event, or the member is mailed about it.
  it('dismisses with a required reason, its own audit row and no mail', async () => {
    const { id } = await fileAndOpen();
    const noNote = await request(createApp())
      .post(`/admin/work-queue/${id}/dismiss`).set('Cookie', adminCookie()).type('form').send({ note: '' });
    expect(noNote.status).toBe(422);
    expect(reports()[0].status).toBe('open');

    const mailBefore = readDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n);
    const dismissed = await request(createApp())
      .post(`/admin/work-queue/${id}/dismiss`).set('Cookie', adminCookie()).type('form')
      .send({ note: 'Could not reproduce.' });
    expect(dismissed.status).toBe(303);
    expect(reports()[0].status).toBe('dismissed');
    expect(auditOf('support.problem_report_dismissed')).toHaveLength(1);
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n)).toBe(mailBefore);
  });
});
