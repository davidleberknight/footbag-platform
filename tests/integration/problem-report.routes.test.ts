/**
 * Website problem reports, from both sides.
 *
 * A member opens the Report a Problem form from any page's footer or from the
 * Contact Admin form, and a signed-out visitor is sent to log in and brought
 * back to it. A submission becomes one open item in the platform area, counted
 * toward the member's open-request cap, recognised when sent twice, and
 * confirmed by email; its fields and the browser's description of itself stay
 * in the row's purgeable text and out of the audit ledger. An administrator
 * sees every field, copies the report as bug report text with the member taken
 * out of it, and either records the bug report filed, naming it, or dismisses
 * the report, neither of which mails the member. Nothing on the page leads
 * to the bug tracker.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';

import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertTag, insertWorkQueueItem, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('4813');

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

/** The copy-ready bug report text on an item page. */
function bugText(html: string): string | null {
  const area = html.match(/<textarea id="bug_report_text"[^>]*\breadonly\b[^>]*>([\s\S]*?)<\/textarea>/);
  return area ? decodeHtml(area[1]) : null;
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
    // the footer link, which names the page alone, so a forwarded problem report cannot replay it. A live
    // link is used so the page is the reset form, not an error page whose
    // footer drops the address anyway.
    const { accountTokenService } = await import('../../src/services/accountTokenService');
    const { rawToken } = accountTokenService.issueToken({
      memberId: MEMBER_ID, tokenType: 'password_reset', ttlHours: 1,
    });
    const reset = await request(createApp()).get(`/password/reset?t=${rawToken}`);
    expect(reset.status).toBe(200);
    const footerLinks = [...decodeHtml(reset.text).matchAll(/href="(\/report-problem[^"]*)"/g)].map((m) => m[1]);
    expect([...new Set(footerLinks)]).toEqual(['/report-problem?page=%2Fpassword%2Freset']);
    expect(footerLinks.join()).not.toContain(rawToken);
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

  // Defect: a report from a hashtag result names the bare browse page, so the
  // administrator cannot tell which hashtag's page was broken; or a query the
  // page does not own is carried into the report.
  it("carries a hashtag page's own address, and drops a query that is not part of it", async () => {
    const db = new BetterSqlite3(dbPath);
    insertTag(db, { tag_normalized: '#club_oslo', standard_type: 'club' });
    db.close();
    const page = await request(createApp()).get('/media/browse?context=club_oslo&utm_source=mail');
    expect(page.status).toBe(200);
    const links = [...decodeHtml(page.text).matchAll(/href="\/report-problem\?page=([^"]*)"/g)]
      .map((m) => decodeURIComponent(m[1]));
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toContain('/media/browse?');
      expect(link).toContain('club_oslo');
      expect(link).not.toContain('utm_source');
    }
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
  // their login email, or is sent to correct it on their profile form, which
  // cannot change it; or the form posts anywhere but its own handler.
  it('shows where the confirmation goes, on a form that posts to its own handler', async () => {
    const res = await request(createApp()).get('/report-problem').set('Cookie', memberCookie());
    expect(res.text).toContain(MEMBER_EMAIL);
    expect(res.text).not.toContain(`href="/members/${MEMBER_SLUG}/edit"`);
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

  // Defect: the text to copy misses a field, or carries the reporting member's
  // name, email, slug or id out of the site.
  it('writes the report out as bug report text without the member', async () => {
    // The member names themselves every way the platform knows them.
    const identifying = `Reach me at ${MEMBER_EMAIL.toUpperCase()}; my id is ${MEMBER_ID}.`;
    const { html } = await fileAndOpen({
      ...FULL_REPORT,
      error_message: `${FULL_REPORT.error_message}\n${identifying}`,
      steps:         `${FULL_REPORT.steps}\nSign in as ${MEMBER_NAME}.`,
    });
    expect(bugText(html)).toBe([
      'What went wrong?',
      'My club page will not save. [member] here, please help.',
      '',
      'Error message:',
      'Error 500: <anonymous> failed',
      'Reach me at [member]; my id is [member].',
      '',
      'Which page?',
      `${BASE_URL}/members/[member]/edit`,
      '',
      'How can someone make it happen again?',
      'Open my profile.',
      'Change the city.',
      'Press Save.',
      'Sign in as [member].',
      '',
      'Browser and device',
      BROWSER,
    ].join('\n'));
  });

  // Defect: a member who writes "Steps:" on a line of its own in the summary
  // has the rest of the summary shown as steps and the page address lost.
  it.each(['Page', 'Error message', 'Steps', 'Browser'])('keeps a summary holding a line that reads "%s:" whole, and every other field in place', async (label) => {
    const summary = `Upload fails.\n\n${label}:\nI click upload.`;
    const { html } = await fileAndOpen({ ...FULL_REPORT, summary });
    const start = html.indexOf('data-problem-report');
    const block = html.slice(start, html.indexOf('</dl>', start));
    const fields = [...block.matchAll(/<dt[^>]*>([^<]*)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)]
      .map((m) => [m[1].trim(), decodeHtml(m[2]).split('\n').map((l) => l.trim()).join('\n').trim()]);
    expect(fields).toEqual([
      ['Summary', summary],
      ['Page', FULL_REPORT.page_url],
      ['Error message', FULL_REPORT.error_message],
      ['Steps', FULL_REPORT.steps],
      ['Browser', BROWSER],
    ]);
  });

  // Defect: the exact error a member copied loses the part in angle brackets,
  // which is often the part that names the fault; or it reaches the page live.
  it('keeps text in angle brackets in the error and the steps, drawn as text', async () => {
    const error = 'failed <code 42> at <anonymous>:1:1 AT&amp;T';
    const steps = 'Type <script>alert(1)</script> and save.';
    const { html } = await fileAndOpen({ ...FULL_REPORT, error_message: error, steps });
    const copied = bugText(html);
    expect(copied).toContain('failed <code 42> at <anonymous>:1:1');
    expect(copied).toContain(steps);
    expect(reports()[0].detail_text).toContain(error);
    expect(html).not.toContain('<script>alert(1)</script>');
  });

  // Defect: a reporter whose registered name differs from their display name,
  // whose gallery address carries their profile name, or who has since deleted
  // their account is copied out to developers by name and email.
  it('takes out the registered name and the gallery address, also once the reporter has deleted their account', async () => {
    const reporterId = 'member_problem_leaver';
    const db = new BetterSqlite3(dbPath);
    insertMember(db, {
      id: reporterId, slug: 'quin_pen', display_name: 'Quin Pen', real_name: 'Quincibald Penhaligon',
      login_email: 'leaver@example.com',
    });
    db.close();
    const filed = await request(createApp())
      .post('/report-problem')
      .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: reporterId })}`)
      .set('User-Agent', BROWSER)
      .type('form')
      .send({
        summary:       'Quincibald Penhaligon here, known as Quin Pen, leaver@example.com.',
        page_url:      `${BASE_URL}/media/browse?context=by_quin_pen`,
        error_message: '',
        steps:         'Open by_quin_penny and standby_quin_pen.',
      });
    expect(filed.status).toBe(303);
    const [row] = reports();
    const open = async () => bugText(
      (await request(createApp()).get(`/admin/work-queue/${row.id}`).set('Cookie', adminCookie())).text,
    );
    const expected = [
      'What went wrong?',
      '[member] here, known as [member], [member].',
      '',
      'Which page?',
      `${BASE_URL}/media/browse?context=by_[member]`,
      '',
      'How can someone make it happen again?',
      // Neither is this member's tag, so both stay whole.
      'Open by_quin_penny and standby_quin_pen.',
      '',
      'Browser and device',
      BROWSER,
    ].join('\n');
    expect(await open()).toBe(expected);

    const later = new BetterSqlite3(dbPath);
    later.prepare("UPDATE members SET deleted_at = '2026-01-05T00:00:00.000Z' WHERE id = ?").run(reporterId);
    later.close();
    expect(await open()).toBe(expected);
  });

  // Defect: the item page sends the member's report off the site, through a
  // link or a form that leads to the bug tracker.
  it('carries no link or form that leads to the bug tracker', async () => {
    const { html } = await fileAndOpen();
    const targets = [...html.matchAll(/<(?:a|form) [^>]*(?:href|action)="([^"]*)"/g)].map((m) => decodeHtml(m[1]));
    // The page's own forms are among them, so the absence below means something.
    expect(targets.some((t) => t.startsWith('/admin/work-queue/'))).toBe(true);
    expect(targets.filter((t) => /\/issues\//.test(t))).toEqual([]);
  });

  // Defect: a long report is cut short, so the administrator files half of it.
  it('keeps a report filled to its limits whole', async () => {
    const wide = '\u{1F41B}é中';
    const { html } = await fileAndOpen({
      ...FULL_REPORT, error_message: wide.repeat(500), steps: wide.repeat(1000),
    });
    expect(bugText(html)).toContain(`Error message:\n${wide.repeat(500)}\n`);
    expect(bugText(html)).toContain(`make it happen again?\n${wide.repeat(1000)}\n`);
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
    expect(auditOf('support.problem_report_filed')).toHaveLength(0);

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

  // Defect: the dismissal is not audited under its own event, or the member is
  // mailed about it.
  it('dismisses with a reason, its own audit row and no mail', async () => {
    const { id } = await fileAndOpen();

    const mailBefore = readDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n);
    const dismissed = await request(createApp())
      .post(`/admin/work-queue/${id}/dismiss`).set('Cookie', adminCookie()).type('form')
      .send({ note: 'Could not reproduce.' });
    expect(dismissed.status).toBe(303);
    expect(reports()[0].status).toBe('dismissed');
    expect(auditOf('support.problem_report_dismissed')).toHaveLength(1);
    expect(readDb((db) => (db.prepare('SELECT COUNT(*) AS n FROM outbox_emails').get() as { n: number }).n)).toBe(mailBefore);
  });

  // Defect: dismissing a report still demands a reason nobody is sent, or an
  // empty one leaves the row holding something other than no reason.
  it('dismisses with no reason, recording none', async () => {
    const { id, html } = await fileAndOpen();
    const form = html.split(`action="/admin/work-queue/${id}/dismiss"`)[1]?.split('</form>')[0] ?? '';
    const box = form.match(/<(?:textarea|input)[^>]*name="note"[^>]*>/)?.[0];
    expect(box).toBeDefined();
    expect(box).not.toMatch(/\srequired\b/);
    const dismissed = await request(createApp())
      .post(`/admin/work-queue/${id}/dismiss`).set('Cookie', adminCookie()).type('form').send({ note: '  ' });
    expect(dismissed.status).toBe(303);
    expect(readDb((db) => db.prepare('SELECT status, reason_text FROM work_queue_items WHERE id = ?').get(id)))
      .toEqual({ status: 'dismissed', reason_text: null });
  });
});
