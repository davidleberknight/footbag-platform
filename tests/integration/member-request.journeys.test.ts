/**
 * What becomes of something a member sends to the administrators: a request to
 * correct their record, a report about somebody else's content, and a report
 * of a fault on the site. Each case starts on the page where the member really
 * starts, passes through the queue to an administrator who does what was asked,
 * and ends with what the member and other people then see. It checks what was
 * saved, mailed and recorded, and that the member's own words never reach the
 * audit log.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import { insertMediaItem, insertMember, insertMemberTierGrant } from '../fixtures/factories';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('4994');

type App = ConstructorParameters<typeof Browser>[0];

let app: App;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
let drainMail: () => Promise<void>;

const ADMIN = { id: 'mr-admin', slug: 'mr_admin' };
const VIEWER = { id: 'mr-viewer', slug: 'mr_viewer' };
/** How every member's browser here describes itself. */
const BROWSER_NAME = 'Mozilla/5.0 (TestPhone) Kookaburra/9';

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { ...ADMIN, real_name: 'Adele Keeper', login_email: 'mr-admin@example.com', is_admin: 1 });
  insertMember(db, { ...VIEWER, real_name: 'Quentin Observer', login_email: 'mr-viewer@example.com' });
  const site = (await importApp())();
  // A real browser names itself on every request; the test one does not.
  app = ((req: IncomingMessage, res: ServerResponse) => {
    req.headers['user-agent'] = BROWSER_NAME;
    (site as unknown as (q: IncomingMessage, s: ServerResponse) => void)(req, res);
  }) as unknown as App;
  const sesMod = await import('../../src/adapters/sesAdapter');
  sesMod.getSesAdapter();
  ses = sesMod.getStubSesAdapterForTests()!;
  const { operationsPlatformService } = await import('../../src/services/operationsPlatformService');
  drainMail = async () => {
    while ((await operationsPlatformService.runEmailWorker()).claimed > 0) { /* the next batch */ }
  };
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

// ── People ────────────────────────────────────────────────────────────────────

interface Person { id: string; slug: string; email: string }

function person(key: string, name: string, more: Parameters<typeof insertMember>[1] = {}): Person {
  // The address shares nothing with the id or the slug, so taking either of
  // those out of a text cannot pass for taking the address out.
  const p = { id: `mr-${key}`, slug: `mr_${key}`, email: `inbox.${key}@example.com` };
  insertMember(db, { id: p.id, slug: p.slug, login_email: p.email, real_name: name, ...more });
  return p;
}

const as = (who: { id: string }) => new Browser(app).signedInAs(who);
const admin = () => new Browser(app).signedInAs(ADMIN, 'admin');

// ── What the pages offer ──────────────────────────────────────────────────────

const hrefsOn = (page: Page) => [...page.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1]));
const linksTo = (page: Page, href: string) => hrefsOn(page).includes(href);
const textOf = (page: Page) => decode(page.html);
const offersForm = (page: Page, action: string) => formsOn(page.html).some((f) => f.action === action);
const wasAccepted = (page: Page) => /class="form-success-banner"/.test(page.html);
const wasRefused = (page: Page) => /class="form-error-banner"/.test(page.html);

async function follow(browser: Browser, page: Page, start: string): Promise<Page> {
  const href = hrefsOn(page).find((h) => h.startsWith(start));
  expect(href, `a link to ${start} on ${page.path}`).toBeDefined();
  const next = await browser.visit(href!);
  expect(next.status).toBe(200);
  return next;
}

// ── What is on file ───────────────────────────────────────────────────────────

interface Item {
  id: string; status: string; entity_type: string; entity_id: string; reason_text: string;
  detail_text: string | null; decision_label: string | null;
  resolved_by_member_id: string | null; resolved_at: string | null;
}
interface AuditRow {
  action_type: string; actor_type: string; actor_member_id: string | null; entity_type: string;
  entity_id: string; reason_text: string | null; metadata_json: string;
}

const itemFrom = (type: string, p: Person) => theOnlyRow<Item>(
  db, rowPin('work_queue_items', 'task_type = ? AND entity_id = ?', [type, p.id]),
);
const itemRow = (id: string) => theOnlyRow<Item>(db, rowPin('work_queue_items', 'id = ?', [id]));
const memberRow = (id: string) => theOnlyRow<Record<string, unknown>>(db, rowPin('members', 'id = ?', [id]));
const auditOf = (action: string, entityId: string) => theOnlyRow<AuditRow>(
  db, rowPin('audit_entries', 'action_type = ? AND entity_id = ?', [action, entityId]),
);
const auditCount = () => (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;
const mailTo = (p: Person) => ses.sentMessages.filter((m) => m.to.toLowerCase() === p.email);
/** All a message says, its subject included. */
const wordsOf = (m: { subject: string; bodyText: string }) => `${m.subject}\n${m.bodyText}`;

function expectLedgerWithout(privateValues: string[]): void {
  const ledger = JSON.stringify(db.prepare('SELECT * FROM audit_entries').all()).toLowerCase();
  for (const secret of privateValues) {
    expect(ledger, `the audit log holds ${secret}`).not.toContain(secret.toLowerCase());
  }
}

// ── The steps ─────────────────────────────────────────────────────────────────

const contactPath = (p: Person) => `/members/${p.slug}/contact-admin`;

/** Write to the administrators, and return the topic's name as the form shows it. */
async function writeToAdmins(browser: Browser, form: Page, p: Person, category: string, message: string) {
  const label = decode(form.html.match(new RegExp(`<option value="${category}"[^>]*>([^<]*)<`))![1]);
  const page = await browser.submit(theForm(form, contactPath(p)), { category, message });
  return { page, label };
}

/** From the admin dashboard through one area's line to an item in it. */
async function openFromArea(browser: Browser, area: string, itemId: string): Promise<Page> {
  const list = await follow(
    browser, await browser.visit('/admin'), `/admin/work-queue?kind=waiting&topic=${area}`,
  );
  return follow(browser, list, `/admin/work-queue/${itemId}`);
}

const resolvePath = (itemId: string) => `/admin/work-queue/${itemId}/resolve`;

/** The mail a step added for one person. */
async function mailAddedFor(p: Person, step: () => Promise<unknown>) {
  await drainMail();
  const before = mailTo(p);
  await step();
  await drainMail();
  return mailTo(p).filter((m) => !before.includes(m));
}

describe('what a member sends to the administrators is answered', () => {
  // Defect caught: a request is closed with nothing corrected, the correction
  // reaches nobody else, or the member never gets the reply.
  it('has a misspelt name corrected, is told, and others see the new name', async () => {
    const liv = person('liv', 'Liv Oestergard');
    const browser = as(liv);
    // Longer than the 200 characters the queue line keeps.
    const message = `My family name is missing one of its letters. ${'The pelican clerk typed it so. '.repeat(8)}Thanks`;
    expect(message.length).toBeGreaterThan(200);

    const form = await follow(browser, await browser.visit(`/members/${liv.slug}/edit`), contactPath(liv));
    const { page: sent, label } = await writeToAdmins(browser, form, liv, 'display_name_correction', message);
    expect([sent.status, wasAccepted(sent), wasRefused(sent)]).toEqual([200, true, false]);
    const item = itemFrom('member_contact_request', liv);
    expect(item).toMatchObject({
      status: 'open', entity_type: 'member', detail_text: message,
      reason_text: `${label}: ${message.slice(0, 200)}`,
    });
    expect(auditCount(), 'asking records nothing').toBe(0);

    // The administrators' first page counts her request and leads to it, and
    // says nothing of who she is or what she wrote.
    const adele = admin();
    const dashboard = await adele.visit('/admin');
    const line = [...dashboard.html.matchAll(/<a class="admin-queue-row" href="([^"]*)">([\s\S]*?)<\/a>/g)]
      .filter((m) => decode(m[1]) === '/admin/work-queue?kind=waiting&topic=membership').map((m) => m[2]);
    expect(line).toHaveLength(1);
    expect(line.join('')).toMatch(/class="badge[^"]*">\s*1\b/);
    const hers = [liv.slug, 'Oestergard', 'pelican clerk'];
    // The first words of her message too, which is where a cut-short copy starts.
    for (const told of [...hers, liv.id, liv.email, message.slice(0, 20)]) {
      expect(textOf(dashboard), 'the first page does not say who waits').not.toContain(told);
    }

    // An administrator reads it all and goes on to her record.
    const read = await openFromArea(adele, 'membership', item.id);
    for (const told of hers) expect(textOf(read), 'her item does').toContain(told);
    expect(textOf(read)).toContain(message);
    expect(linksTo(read, `/members/${liv.slug}`)).toBe(true);
    const resolveForm = theForm(read, resolvePath(item.id));
    expect(resolveForm.fields.find((f) => f.name === 'decision_label')?.offered.sort())
      .toEqual(['corrected', 'denied', 'duplicate', 'out_of_scope']);
    expect(resolveForm.fields.find((f) => f.name === 'resolution_note')?.required).toBe(true);

    const namePath = `/admin/members/${liv.id}/name`;
    const preview = await adele.submit(
      theForm(await follow(adele, read, `/admin/members/${liv.id}`), namePath),
      { family_name: 'Oestergaard', display_name: 'Liv Oestergaard' },
    );
    expect(memberRow(liv.id).display_name, 'looking changes nothing').toBe('Liv Oestergard');
    expect((await adele.submit(theForm(preview, `${namePath}/confirm`))).status).toBe(200);
    expect(memberRow(liv.id)).toMatchObject({ family_name: 'Oestergaard', display_name: 'Liv Oestergaard' });
    expect(itemRow(item.id).status, 'the request still waits for its answer').toBe('open');

    // Back to the item, to answer it.
    const corrected = memberRow(liv.id);
    const note = 'The missing letter is back.';
    const replies = await mailAddedFor(liv, async () => {
      const done = await adele.submit(
        theForm(await openFromArea(adele, 'membership', item.id), resolvePath(item.id)),
        { decision_label: 'corrected', resolution_note: note },
      );
      expect([done.status, wasAccepted(done)]).toEqual([200, true]);
    });
    const resolved = itemRow(item.id);
    expect(resolved).toMatchObject({
      status: 'resolved', resolved_by_member_id: ADMIN.id, decision_label: 'corrected', reason_text: note,
    });
    expect(resolved.resolved_at).not.toBeNull();
    expect(memberRow(liv.id), 'answering changes nothing on her record').toEqual(corrected);
    const audit = auditOf('support.contact_request_resolved', liv.id);
    expect(audit).toMatchObject({
      actor_type: 'admin', actor_member_id: ADMIN.id, entity_type: 'member', reason_text: 'corrected',
    });
    expect(JSON.parse(audit.metadata_json)).toMatchObject({ queue_item_id: item.id, decision_label: 'corrected' });
    expect(replies).toHaveLength(1);
    // The reply gives the decision as well as the note, and not her own words.
    expect(replies[0].bodyText).toContain('Corrected');
    expect(replies[0].bodyText).toContain(note);
    expect(wordsOf(replies[0])).not.toContain('pelican clerk');

    // Another member sees the name as she asked for it.
    const seen = textOf(await as(VIEWER).visit(`/members/${liv.slug}`));
    expect(seen).toContain('Liv Oestergaard');
    expect(seen).not.toContain('Liv Oestergard');
    expectLedgerWithout(['pelican clerk', note, liv.email]);
  });

  // Defect caught: a report about content lands among the membership requests,
  // is answered while the content stays up, or tells the wrong person.
  it('reports another member\'s words, which come down, and hears the outcome', async () => {
    const ownWords = 'I play doubles every summer';
    const reporter = person('reporter', 'Greta Solheim', { bio: ownWords });
    const offensive = 'Buy my counterfeit tangerine watches';
    const offender = person('offender', 'Rolf Brandvold', { bio: offensive });
    const browser = as(reporter);
    expect(textOf(await as(VIEWER).visit(`/members/${offender.slug}`))).toContain(offensive);

    const form = await follow(browser, await browser.visit(`/members/${reporter.slug}`), contactPath(reporter));
    const message = `The profile of ${offender.slug} is advertising to my flamingo club`;
    const { page: sent, label } = await writeToAdmins(browser, form, reporter, 'community_standards', message);
    expect([sent.status, wasAccepted(sent)]).toEqual([200, true]);
    const item = itemFrom('content_report', reporter);
    expect(item).toMatchObject({
      status: 'open', entity_type: 'member', reason_text: `${label}: ${message}`, detail_text: message,
    });

    // It waits with the content reports and not among the membership requests.
    const adele = admin();
    const opens = (page: Page) => hrefsOn(page).some((h) => h.startsWith(`/admin/work-queue/${item.id}`));
    expect(opens(await adele.visit('/admin/work-queue?kind=waiting&topic=membership'))).toBe(false);
    const read = await openFromArea(adele, 'moderation', item.id);
    expect(textOf(read)).toContain(message);

    // The administrator finds the member named and takes the words down.
    const found = await adele.visit('/admin/members?q=Brandvold');
    const clearPath = `/admin/members/${offender.id}/bio/clear`;
    const record = await follow(adele, found, `/admin/members/${offender.id}`);
    const reason = 'Advertising is not allowed on a profile.';
    const offenderMail = await mailAddedFor(offender, async () => {
      const preview = await adele.submit(theForm(record, clearPath), { reason });
      expect(memberRow(offender.id).bio, 'looking removes nothing').toBe(offensive);
      expect((await adele.submit(theForm(preview, `${clearPath}/confirm`))).status).toBe(200);
    });
    expect(memberRow(offender.id).bio).toBe('');
    expect(memberRow(reporter.id).bio, 'nobody else loses their words').toBe(ownWords);
    expect(offenderMail).toHaveLength(1);
    expect(offenderMail[0].bodyText).toContain(reason);
    for (const who of [reporter.slug, 'Greta', 'Solheim', reporter.email, 'flamingo']) {
      expect(wordsOf(offenderMail[0]), 'the reporter is not named').not.toContain(who);
    }
    expect(textOf(await as(VIEWER).visit(`/members/${offender.slug}`))).not.toContain(offensive);

    const note = 'The words have been removed.';
    const later = mailTo(offender).length;
    const replies = await mailAddedFor(reporter, async () => {
      const done = await adele.submit(
        theForm(await openFromArea(adele, 'moderation', item.id), resolvePath(item.id)),
        { decision_label: 'corrected', resolution_note: note },
      );
      expect([done.status, wasAccepted(done)]).toEqual([200, true]);
    });
    expect(itemRow(item.id)).toMatchObject({ status: 'resolved', resolved_by_member_id: ADMIN.id, reason_text: note });
    expect(auditOf('support.contact_request_resolved', reporter.id)).toMatchObject({
      actor_member_id: ADMIN.id, reason_text: 'corrected',
    });
    expect(replies).toHaveLength(1);
    expect(replies[0].bodyText).toContain(note);
    expect(wordsOf(replies[0])).not.toContain('flamingo');
    expect(mailTo(offender), 'the outcome goes to the reporter alone').toHaveLength(later);
    expectLedgerWithout(['flamingo', note, reporter.email, offender.email]);
  });

  // Defect caught: a free member, whose page of a photo has no report control,
  // is told of no other way to report it, or the report never reaches the
  // administrator who can take the photo down.
  it('reports a photo that offers them no report control, by the topic the Community Standards name', async () => {
    const free = person('free', 'Ingrid Halvorsen');
    const paying = person('paying', 'Tomas Vik');
    const uploader = person('uploader', 'Sigrid Dahl');
    insertMemberTierGrant(db, { member_id: paying.id, new_tier_status: 'tier1' });
    insertMemberTierGrant(db, { member_id: uploader.id, new_tier_status: 'tier1' });
    const photo = insertMediaItem(db, { uploader_member_id: uploader.id, caption: 'A pelican', tags: [`#by_${uploader.slug}`] });
    const photoPath = `/media/item/${photo}`;
    const reportPath = `${photoPath}/flag`;

    expect(offersForm(await as(paying).visit(photoPath), reportPath)).toBe(true);
    const browser = as(free);
    const seen = await browser.visit(photoPath);
    expect(seen.status).toBe(200);
    expect(offersForm(seen, reportPath)).toBe(false);

    const standards = await follow(browser, seen, '/community-standards');
    const form = await follow(browser, await browser.visit(`/members/${free.slug}`), contactPath(free));
    const message = `The photo at ${photoPath} shows my pelican without permission`;
    const { page: sent, label } = await writeToAdmins(browser, form, free, 'community_standards', message);
    expect(textOf(standards), 'the page names the topic as the form does').toContain(`"${label}"`);
    expect([sent.status, wasAccepted(sent)]).toEqual([200, true]);

    const item = itemFrom('content_report', free);
    expect(item).toMatchObject({ status: 'open', detail_text: message });
    expect(textOf(await openFromArea(admin(), 'moderation', item.id))).toContain(message);
    expectLedgerWithout(['pelican without permission']);
  });

  // Defect caught: the text copied into a public bug report names the member
  // who reported it, a report is lost, or filing one leaves the member unable
  // to report anything else.
  it('reports a fault, which is filed without naming them, and may report again', async () => {
    const petra = person('petra', 'Petra Vuorinen', { display_name: 'Nella Vee' });
    const browser = as(petra);
    // Two requests already wait, so this report is the third and last allowed.
    // Saying she holds an honor gives her nothing by itself.
    const asRegistered = memberRow(petra.id);
    for (const [category, message] of [
      ['other', 'First matter'], ['tier_status_question', 'I am in the Hall of Fame and hold Tier 2'],
    ]) {
      const form = await browser.visit(contactPath(petra));
      const { page } = await writeToAdmins(browser, form, petra, category, message);
      expect(wasAccepted(page)).toBe(true);
    }
    expect(memberRow(petra.id)).toEqual(asRegistered);
    expect(db.prepare('SELECT tier_status FROM member_tier_current WHERE member_id = ?').get(petra.id))
      .toEqual({ tier_status: 'tier0' });
    const auditsBefore = auditCount();

    // From the foot of the page that went wrong: her own profile.
    const profile = `/members/${petra.slug}`;
    const form = await follow(browser, await browser.visit(profile), '/report-problem');
    const fields = theForm(form, '/report-problem').fields;
    expect(new URL(fields.find((f) => f.name === 'page_url')!.value).pathname).toBe(profile);
    expect(textOf(form)).toContain(petra.email);
    const summary = 'The toucan button does nothing for Petra Vuorinen, shown as Nella Vee';
    const report = {
      summary,
      error_message: `Error 77 for ${petra.id}`,
      steps: `Log in as ${petra.email}\nPress the toucan button`,
    };
    const confirmations = await mailAddedFor(petra, async () => {
      const sent = await browser.submit(theForm(form, '/report-problem'), report);
      expect([sent.status, wasAccepted(sent), wasRefused(sent)]).toEqual([200, true, false]);
    });
    const item = itemFrom('website_problem_report', petra);
    expect([item.status, item.entity_type]).toEqual(['open', 'member']);
    expect(item.reason_text).toBe(`Website problem: ${summary}`);
    for (const part of [...Object.values(report), profile, BROWSER_NAME]) {
      expect(item.detail_text).toContain(part);
    }
    expect(auditCount(), 'reporting records nothing').toBe(auditsBefore);
    expect(confirmations).toHaveLength(1);
    expect(wordsOf(confirmations[0])).not.toContain('toucan');

    // A fourth is refused and keeps what she typed.
    const again = { summary: 'The heron menu is upside down' };
    const refused = await browser.submit(theForm(await browser.visit('/report-problem'), '/report-problem'), again);
    expect([refused.status, wasRefused(refused)]).toEqual([429, true]);
    expect(theForm(refused, '/report-problem').fields.find((f) => f.name === 'summary')?.value).toBe(again.summary);
    expect(itemFrom('website_problem_report', petra).id).toBe(item.id);

    // The administrator sees every field, and copies text that names nobody.
    const adele = admin();
    const read = await openFromArea(adele, 'platform', item.id);
    const shown = decode(read.html.match(/<dl[^>]*data-problem-report[^>]*>([\s\S]*?)<\/dl>/)![1]);
    for (const part of [...Object.values(report), profile, BROWSER_NAME]) expect(shown).toContain(part);
    const copied = decode(read.html.match(/<textarea id="bug_report_text"[^>]*>([\s\S]*?)<\/textarea>/)![1]);
    for (const kept of ['The toucan button does nothing', 'Error 77', 'Press the toucan button', '/members/', BROWSER_NAME]) {
      expect(copied).toContain(kept);
    }
    for (const hers of [petra.slug, petra.email, petra.id, 'Petra Vuorinen', 'Nella Vee', item.id]) {
      expect(copied, 'the copied text names nobody').not.toContain(hers);
    }

    const record = memberRow(petra.id);
    const fileForm = theForm(read, resolvePath(item.id));
    expect(fileForm.fields.find((f) => f.name === 'resolution_note')?.required).toBe(true);
    const answers = await mailAddedFor(petra, async () => {
      const done = await adele.submit(fileForm, { resolution_note: 'Bug 512' });
      expect([done.status, wasAccepted(done)]).toEqual([200, true]);
    });
    expect(answers, 'filing it sends her nothing more').toEqual([]);
    expect(itemRow(item.id)).toMatchObject({
      status: 'resolved', resolved_by_member_id: ADMIN.id, reason_text: 'Bug 512',
    });
    expect(memberRow(petra.id)).toEqual(record);
    expect(auditOf('support.problem_report_filed', petra.id)).toMatchObject({
      actor_type: 'admin', actor_member_id: ADMIN.id,
    });

    // Her place is free: the refused page, sent again as it stands, is taken.
    const taken = await browser.submit(theForm(refused, '/report-problem'));
    expect([taken.status, wasAccepted(taken)]).toEqual([200, true]);
    theOnlyRow<Item>(db, rowPin(
      'work_queue_items', "task_type = 'website_problem_report' AND entity_id = ? AND status = 'open'", [petra.id],
    ));
    expectLedgerWithout(['toucan', 'heron', 'Kookaburra', petra.email]);
  });
});
