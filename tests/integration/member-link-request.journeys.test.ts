/**
 * A member asking an administrator to link their old account or competition
 * record, followed whole: each case starts on the member's own dashboard, goes
 * through the pages and forms as they are rendered, passes to an administrator
 * who is someone else, and ends with what the member, the administrator and
 * other people then see. Along the way it checks what was saved, mailed and
 * recorded in the audit log, and that nothing the member wrote reaches that log.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import {
  insertAuditEntry,
  insertHistoricalPerson,
  insertLegacyMember,
  insertMember,
  insertMemberDeclaredAnchor,
  insertMemberTierGrant,
  insertNameVariant,
  insertOnboardingTask,
} from '../fixtures/factories';
import { oneRowAddedSince, rowPin, snapshotIds, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('4993');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
let drainMail: () => Promise<void>;

const ADMIN = { id: 'lr-admin', slug: 'lr_admin' };
const VIEWER = { id: 'lr-viewer', slug: 'lr_viewer' };

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { ...ADMIN, real_name: 'Adele Keeper', login_email: 'lr-admin@example.com', is_admin: 1 });
  insertMember(db, { ...VIEWER, real_name: 'Quentin Observer', login_email: 'lr-viewer@example.com' });
  app = (await importApp())();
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
  const p = { id: `lr-${key}`, slug: `lr_${key}`, email: `lr-${key}@example.com` };
  insertMember(db, { id: p.id, slug: p.slug, login_email: p.email, real_name: name, ...more });
  return p;
}

const as = (who: { id: string }) => new Browser(app).signedInAs(who);
const admin = () => new Browser(app).signedInAs(ADMIN, 'admin');

// ── What the pages offer ──────────────────────────────────────────────────────

const hrefsOn = (page: Page) => [...page.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1]));
const linksTo = (page: Page, href: string) => hrefsOn(page).includes(href);
/** The page's text as a reader gets it. */
const textOf = (page: Page) => decode(page.html);
const wasAccepted = (page: Page) => /class="form-success-banner"/.test(page.html);
const wasRefused = (page: Page) => /class="form-error-banner"/.test(page.html);

/** Follow a link the page shows, found by how its address begins. */
async function follow(browser: Browser, page: Page, start: string): Promise<Page> {
  const href = hrefsOn(page).find((h) => h.startsWith(start));
  expect(href, `a link to ${start} on ${page.path}`).toBeDefined();
  const next = await browser.visit(href!);
  expect(next.status).toBe(200);
  return next;
}

// ── What is on file ───────────────────────────────────────────────────────────

interface Item {
  id: string; status: string; reason_text: string; detail_text: string | null; task_type: string;
  decision_label: string | null; resolved_by_member_id: string | null; resolved_at: string | null;
}
interface AuditRow {
  id: string; action_type: string; actor_type: string; actor_member_id: string | null;
  entity_id: string; reason_text: string | null; metadata_json: string;
}

const itemsOf = (p: Person) => rowPin(
  'work_queue_items', "task_type = 'member_link_help_request' AND entity_id = ?", [p.id],
);
const openItemOf = (p: Person) => theOnlyRow<Item>(db, rowPin(
  'work_queue_items', "task_type = 'member_link_help_request' AND entity_id = ? AND status = 'open'", [p.id],
));
const itemRow = (id: string) => theOnlyRow<Item>(db, rowPin('work_queue_items', 'id = ?', [id]));
const memberRow = (id: string) => theOnlyRow<Record<string, unknown>>(db, rowPin('members', 'id = ?', [id]));
const audits = (action: string, entityId: string) => rowPin(
  'audit_entries', 'action_type = ? AND entity_id = ?', [action, entityId],
);
const auditAbout = (id: string) => db.prepare(
  'SELECT * FROM audit_entries WHERE entity_id = ? OR actor_member_id = ?',
).all(id, id) as AuditRow[];
const accountRow = (id: string) => theOnlyRow<{ claimed_by_member_id: string | null; claimed_at: string | null; real_name: string }>(
  db, rowPin('legacy_members', 'legacy_member_id = ?', [id], 'legacy_member_id'),
);
const recordHolders = (id: string) => (db.prepare(
  'SELECT id FROM members WHERE historical_person_id = ?',
).all(id) as Array<{ id: string }>).map((r) => r.id);
const tierOf = (id: string) => (db.prepare(
  'SELECT tier_status AS t FROM member_tier_current WHERE member_id = ?',
).get(id) as { t: string }).t;
const mailTo = (p: Person) => ses.sentMessages.filter((m) => m.to.toLowerCase() === p.email);
/** All a message says, its subject included. */
const wordsOf = (m: { subject: string; bodyText: string }) => `${m.subject}\n${m.bodyText}`;

/** The audit log as a whole holds none of these. */
function expectLedgerWithout(privateValues: string[]): void {
  const ledger = JSON.stringify(db.prepare('SELECT * FROM audit_entries').all()).toLowerCase();
  for (const secret of privateValues) {
    expect(ledger, `the audit log holds ${secret}`).not.toContain(secret.toLowerCase());
  }
}

// ── The steps ─────────────────────────────────────────────────────────────────

const formPath = (p: Person) => `/members/${p.slug}/contact-admin`;

/** From the member's dashboard to the form, and send it. */
async function askForLink(browser: Browser, p: Person, statement: string): Promise<Page> {
  const form = await follow(browser, await browser.visit(`/members/${p.slug}`), formPath(p));
  return browser.submit(theForm(form, formPath(p)), { category: 'identity_link_issue', message: statement });
}

/** From the admin dashboard, through the card for people who are waiting, to
 *  the member's item. */
async function openItem(browser: Browser, itemId: string): Promise<Page> {
  const queue = await follow(browser, await browser.visit('/admin'), '/admin/work-queue?kind=waiting');
  return follow(browser, queue, `/admin/work-queue/${itemId}`);
}

const act = (itemId: string, action: string) => `/admin/work-queue/${itemId}/link-help/${action}`;

/** What a search on the approve form offers to choose. */
const offered = (page: Page, itemId: string, kind: 'account' | 'record') => theForm(page, act(itemId, 'approve'))
  .fields.filter((f) => f.name === 'pick' && f.value.startsWith(`choose:${kind}:`)).map((f) => f.value);

/** Find a record by name on the approve form and choose it. */
async function choose(
  browser: Browser, item: Page, itemId: string, kind: 'account' | 'record', name: string, recordId: string,
): Promise<Page> {
  const open = await browser.submit(theForm(item, act(itemId, 'approve')), { pick: `open:${kind}` });
  const found = await browser.submit(
    theForm(open, act(itemId, 'approve')), { pick: `search:${kind}`, pick_q: name },
  );
  expect(offered(found, itemId, kind), `the ${kind}s offered for ${name}`).toEqual([`choose:${kind}:${recordId}`]);
  return browser.submit(theForm(found, act(itemId, 'approve')), { pick: `choose:${kind}:${recordId}` });
}

async function confirm(browser: Browser, preview: Page, itemId: string, action: string): Promise<Page> {
  const done = await browser.submit(theForm(preview, `${act(itemId, action)}/confirm`));
  expect(done.status).toBe(200);
  expect([wasAccepted(done), wasRefused(done)]).toEqual([true, false]);
  return done;
}

// ── What the item says about the member ───────────────────────────────────────

const entriesOn = (page: Page) => [...page.html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]);

/** The entry for a record found for the member. A dispute also lists the
 *  records it names, but as a label alone. */
function entryFor(page: Page, recordId: string): string {
  const entries = entriesOn(page).filter((li) => li.includes(recordId) && li.includes('&middot;'));
  expect(entries, `one entry for ${recordId}`).toHaveLength(1);
  return entries.join('');
}

/** What the item says of a record it found for the member, in order. */
function factsOf(page: Page, recordId: string): string[] {
  const entry = entryFor(page, recordId);
  const line = entry.match(/<p class="card-meta">([\s\S]*?)<\/p>/)?.[1] ?? entry;
  return line.split('&middot;').map((fact) => decode(fact).trim());
}

/** The last thing said of a record, which is what stands against linking it. */
const whatIsSaidOf = (page: Page, recordId: string) => factsOf(page, recordId).at(-1)!;

/** How sure the match is, which keys reached the record, and the dates shown. */
function matchOf(page: Page, recordId: string) {
  const before = factsOf(page, recordId).slice(0, -1).join(' | ').toLowerCase();
  return {
    confidence: before.match(/weakest possible|possible|strong/g),
    keys: Object.entries({ email: /\baddress\b/, name: /\bname\b/, birthDate: /\bdate of birth\b/ })
      .filter(([, said]) => said.test(before)).map(([key]) => key),
    dates: entryFor(page, recordId).match(/\d{4}-\d{2}-\d{2}/g) ?? [],
  };
}

/** What the member tried in the claim step, one entry each. */
const attemptsOn = (page: Page) => entriesOn(page)
  .filter((li) => li.includes('claim-evidence-outcome') && /<p class="fs-sm/.test(li));
const outcomeOf = (attempt: string) => decode(
  attempt.match(/<p class="claim-evidence-outcome">([\s\S]*?)<\/p>/)![1],
).replace(/\s+/g, ' ').trim();

// ── Signing up ────────────────────────────────────────────────────────────────

const CLAIM_STEP = '/register/wizard/legacy_claim';
const CLUB_STEP = '/register/wizard/club_affiliations';

/** Someone still signing up who has given their details and is asked next
 *  about their old records. */
async function atTheClaimStep(p: Person): Promise<Browser> {
  insertOnboardingTask(db, p.id, 'personal_details', 'completed');
  const browser = as(p);
  expect((await browser.visit(CLAIM_STEP)).path).toBe(CLAIM_STEP);
  return browser;
}

/** Answer the claim step without claiming, say no club is theirs, and be a member. */
async function finishSigningUp(browser: Browser, answer: 'never_had_one' | 'cannot_find_it'): Promise<void> {
  const step = await browser.visit(CLAIM_STEP);
  await browser.submit(theForm(step, `${CLAIM_STEP}/continue-without-linking`), { no_link_answer: answer });
  const done = await browser.submit(theForm(await browser.visit(CLUB_STEP), `${CLUB_STEP}/none`));
  expect([done.status, done.path]).toEqual([200, '/register/wizard/complete']);
}

describe('a member asks to be linked to their old records', () => {
  // Defect caught: approving binds the wrong old account, lowers the member's
  // tier, turns an old administrator flag into a live role, or never tells the
  // member, whose answer about their date of birth is lost on the way.
  it('is asked for a date of birth, answers it, and is linked to the account chosen', async () => {
    const sanna = person('sanna', 'Sanna Virtaperko', { birth_date: '1980-05-04' });
    insertMemberTierGrant(db, { member_id: sanna.id, new_tier_status: 'tier2', reason_code: 'purchase.tier2' });
    // Paid for life at Tier 1 and once an administrator: less than she holds now.
    insertLegacyMember(db, {
      legacy_member_id: 'LR-1', legacy_user_id: 'sannav', legacy_email: 'sanna-old@example.com',
      real_name: 'Sanna Virtaperko', birth_date: '1979-05-14',
      legacy_is_admin: 1, legacy_ever_paid_tier1_lifetime: 1,
    });
    insertHistoricalPerson(db, { person_id: 'lr-record-1', person_name: 'Sanna Virtaperko', legacy_member_id: 'LR-1' });
    // Someone else's account under the same family name, already claimed.
    const eino = person('eino', 'Eino Handle');
    insertLegacyMember(db, {
      legacy_member_id: 'LR-2', real_name: 'Eino Virtaperko', display_name: 'einokicks',
      birth_date: '1950-01-02', claimed_by_member_id: eino.id, claimed_at: '2026-01-05T00:00:00.000Z',
    });
    const statement = 'I played as sannav in Turku and lost the password to my zebra mailbox';
    const question = { subject: 'Your marmalade birthday', body: 'Is the periwinkle date on file right?' };
    const note = 'I mistyped it when the heron visited';

    const sannaBrowser = as(sanna);
    const sent = await askForLink(sannaBrowser, sanna, statement);
    expect([sent.status, wasAccepted(sent), wasRefused(sent)]).toEqual([200, true, false]);
    const item = openItemOf(sanna);
    expect(item.reason_text).toContain(statement);
    expect(auditAbout(sanna.id), 'asking records nothing').toEqual([]);

    // Another administrator reaches it from the dashboard and reads her words.
    const adele = admin();
    const read = await openItem(adele, item.id);
    expect(textOf(read)).toContain(statement);
    expect(linksTo(read, `/members/${sanna.slug}`)).toBe(true);

    // They ask for her date of birth from the item.
    const asked = await adele.submit(theForm(read, `/admin/work-queue/${item.id}/ask-member`), {
      expectedAnswerKind: 'confirm_birth_date', ...question,
    });
    expect([asked.status, wasRefused(asked)]).toEqual([200, false]);
    const message = theOnlyRow<{ id: string; status: string; recipient_member_id: string }>(
      db, rowPin('member_messages', 'work_queue_item_id = ?', [item.id]),
    );
    expect(message).toMatchObject({ status: 'sent', recipient_member_id: sanna.id });
    const sentAudit = theOnlyRow<AuditRow>(db, audits('member_message.sent', sanna.id));
    expect(sentAudit).toMatchObject({ actor_type: 'admin', actor_member_id: ADMIN.id });
    expect(JSON.parse(sentAudit.metadata_json)).toMatchObject({
      expected_answer_kind: 'confirm_birth_date', body_length: question.body.length,
    });
    await drainMail();
    const nudges = mailTo(sanna);
    expect(nudges, 'one mail saying a question waits').toHaveLength(1);
    for (const words of Object.values(question)) {
      expect(wordsOf(nudges[0])).not.toContain(words);
    }

    // Her own dashboard leads her to it; she corrects the date.
    const questions = `/members/${sanna.slug}/questions`;
    const waiting = await follow(sannaBrowser, await sannaBrowser.visit(`/members/${sanna.slug}`), questions);
    expect(textOf(waiting)).toContain(question.body);
    const answered = await sannaBrowser.submit(theForm(waiting, `${questions}/${message.id}/answer`), {
      dateAnswer: 'correct', birthDay: '14', birthMonth: '5', birthYear: '1979', note,
    });
    expect([answered.status, wasAccepted(answered), wasRefused(answered)]).toEqual([200, true, false]);
    expect(memberRow(sanna.id).birth_date).toBe('1979-05-14');
    expect(linksTo(await sannaBrowser.visit(`/members/${sanna.slug}`), questions), 'nothing left to answer').toBe(false);

    // The answer comes back to the same item, still open.
    expect(openItemOf(sanna).id).toBe(item.id);
    const withAnswer = await openItem(adele, item.id);
    expect(textOf(withAnswer)).toContain(question.body);
    expect(textOf(withAnswer)).toContain(note);

    // They search by the family name; the claimed account is not offered.
    const chosen = await choose(adele, withAnswer, item.id, 'account', 'Virtaperko', 'LR-1');
    const preview = await adele.submit(theForm(chosen, act(item.id, 'approve')));
    expect(preview.status).toBe(200);
    expect(preview.html).toContain('LR-1');
    expect(linksTo(preview, `/admin/members/${sanna.id}`)).toBe(true);
    expect(accountRow('LR-1').claimed_by_member_id, 'looking binds nothing').toBeNull();
    expect(itemRow(item.id).status).toBe('open');
    const listed = await confirm(adele, preview, item.id, 'approve');

    // The one account is hers, whole, and the other is untouched.
    const account = accountRow('LR-1');
    expect(account).toMatchObject({ claimed_by_member_id: sanna.id, real_name: 'Sanna Virtaperko' });
    expect(account.claimed_at).not.toBeNull();
    expect(accountRow('LR-2').claimed_by_member_id).toBe(eino.id);
    expect(memberRow(sanna.id)).toMatchObject({ legacy_member_id: 'LR-1', is_admin: 0 });
    expect(tierOf(sanna.id), 'she keeps the higher tier').toBe('tier2');
    const claim = theOnlyRow<AuditRow>(db, audits('claim.legacy_account', sanna.id));
    expect(claim).toMatchObject({ actor_type: 'admin', actor_member_id: ADMIN.id });
    expect(JSON.parse(claim.metadata_json)).toMatchObject({ evidence_strength: 'admin_vetted_evidence' });
    expect((await as(sanna).visit('/admin')).status, 'an old flag opens no admin page').toBe(403);

    // It has left the queue, and she is told and sees it.
    expect(itemRow(item.id)).toMatchObject({ status: 'resolved', resolved_by_member_id: ADMIN.id });
    expect(hrefsOn(listed).some((h) => h.startsWith(`/admin/work-queue/${item.id}`))).toBe(false);
    await drainMail();
    const mails = mailTo(sanna);
    expect(mails, 'the question and the answer').toHaveLength(2);
    expect(mails.map(wordsOf).join('\n')).not.toContain(statement);
    expect((await sannaBrowser.visit(`/members/${sanna.slug}`)).html).toContain('data-old-account="linked"');
    expect(mailTo(eino)).toEqual([]);

    expectLedgerWithout([
      statement, note, question.subject, question.body, sanna.email, 'sanna-old@example.com',
      '1979-05-14', '1980-05-04',
    ]);
  });

  // Defect caught: a member who is turned down gets no reason, or cannot ask
  // again, so a request that only lacked detail can never succeed.
  it('is told why it was turned down, asks again with more, and is linked', async () => {
    const taavi = person('taavi', 'Taavi Hillukka');
    // A record with a first year and no old account behind it, kept under a
    // fuller name than his own, which his profile then has to show.
    const recordedAs = 'Taavi Johannes Hillukka';
    insertHistoricalPerson(db, { person_id: 'lr-record-2', person_name: recordedAs, first_year: 1994 });
    const first = 'Please find my saxophone results';
    const better = 'I played doubles in Oulu in 1994 with the walnut team';
    const reason = 'Tell us a year and a partner so we can check.';

    const browser = as(taavi);
    expect(wasAccepted(await askForLink(browser, taavi, first))).toBe(true);
    const refusedItem = openItemOf(taavi);

    const adele = admin();
    const read = await openItem(adele, refusedItem.id);
    const rejectForm = theForm(read, act(refusedItem.id, 'reject'));
    expect(rejectForm.fields.find((f) => f.name === 'reason')?.required, 'a refusal needs a reason').toBe(true);
    const rejected = await adele.submit(rejectForm, { reason });
    expect([rejected.status, wasRefused(rejected)]).toEqual([200, false]);
    expect(itemRow(refusedItem.id)).toMatchObject({ status: 'resolved', resolved_by_member_id: ADMIN.id });
    expect(theOnlyRow<AuditRow>(db, audits('support.help_request_rejected', taavi.id)))
      .toMatchObject({ actor_member_id: ADMIN.id, reason_text: reason });
    await drainMail();
    const refusals = mailTo(taavi);
    expect(refusals, 'one mail, to the member who asked').toHaveLength(1);
    const [refusal] = refusals;
    expect(refusal.bodyText).toContain(reason);
    expect(wordsOf(refusal)).not.toContain(first);
    expect(memberRow(taavi.id)).toMatchObject({ legacy_member_id: null, historical_person_id: null });
    expect(recordHolders('lr-record-2')).toEqual([]);
    expect(textOf(await browser.visit(`/members/${taavi.slug}`))).not.toContain(recordedAs);

    // The place is free: a better request opens an item of its own.
    const before = snapshotIds(db, itemsOf(taavi));
    expect(wasAccepted(await askForLink(browser, taavi, better))).toBe(true);
    const second = oneRowAddedSince<Item>(db, itemsOf(taavi), before);
    expect(second.status).toBe('open');
    const again = await openItem(adele, second.id);
    expect(textOf(again)).toContain(better);

    const chosen = await choose(adele, again, second.id, 'record', 'Hillukka', 'lr-record-2');
    const preview = await adele.submit(theForm(chosen, act(second.id, 'approve')));
    expect(recordHolders('lr-record-2'), 'looking binds nothing').toEqual([]);
    await confirm(adele, preview, second.id, 'approve');
    expect(recordHolders('lr-record-2')).toEqual([taavi.id]);
    expect(itemRow(second.id).status).toBe('resolved');
    expect(JSON.parse(theOnlyRow<AuditRow>(db, audits('claim.historical_person', taavi.id)).metadata_json))
      .toMatchObject({ evidence_strength: 'admin_vetted_evidence' });
    expect(tierOf(taavi.id), 'results alone buy no tier').toBe('tier0');

    await drainMail();
    const approvals = mailTo(taavi).filter((m) => m !== refusal);
    expect(approvals).toHaveLength(1);
    expect(wordsOf(approvals[0])).not.toContain(better);
    // He and another member both see the record's name on his profile now.
    expect(textOf(await browser.visit(`/members/${taavi.slug}`))).toContain(recordedAs);
    expect(textOf(await as(VIEWER).visit(`/members/${taavi.slug}`))).toContain(recordedAs);
    expectLedgerWithout([first, better, taavi.email]);
  });

  // Defect caught: a member keeps somebody else's record and the standing it
  // gave, the rightful one never gets it, or an older dispute takes it from
  // the rightful one again.
  it('disputes a record someone else holds, is given it, and keeps it', async () => {
    const otto = person('otto', 'Otto Bergmann');
    const pelle = person('pelle', 'Pelle Lindqvist', { birth_date: '1971-08-19' });
    const runa = person('runa', 'Runa Lindqvist');
    insertLegacyMember(db, {
      legacy_member_id: 'LR-3', legacy_user_id: 'pellel', legacy_email: 'pelle-old@example.com',
      real_name: 'Pelle Lindqvist', birth_date: '1971-08-19', legacy_ever_paid_tier2: 1,
    });
    insertHistoricalPerson(db, { person_id: 'lr-record-3', person_name: 'Pelle Lindqvist', legacy_member_id: 'LR-3' });
    // An account of no concern to anyone, held by another member.
    const bystander = person('bystander', 'Hugo Falk');
    insertLegacyMember(db, {
      legacy_member_id: 'LR-4', real_name: 'Hugo Falk', claimed_by_member_id: bystander.id,
      claimed_at: '2026-01-05T00:00:00.000Z',
    });

    // Otto was linked to it by an administrator, through the same request.
    const adele = admin();
    expect(wasAccepted(await askForLink(as(otto), otto, 'That account was mine'))).toBe(true);
    const ottoItem = openItemOf(otto).id;
    const ottoChosen = await choose(
      adele, await openItem(adele, ottoItem), ottoItem, 'account', 'Pelle Lindqvist', 'LR-3',
    );
    await confirm(adele, await adele.submit(theForm(ottoChosen, act(ottoItem, 'approve'))), ottoItem, 'approve');
    expect([accountRow('LR-3').claimed_by_member_id, tierOf(otto.id)]).toEqual([otto.id, 'tier2']);
    const originalClaim = theOnlyRow<AuditRow>(db, audits('claim.legacy_account', otto.id));
    await drainMail();
    const ottoMail = mailTo(otto).length;
    expect(ottoMail, 'his own request was answered').toBe(1);

    // Two members say it is theirs; the form never asks whether it is a dispute.
    const pelleBrowser = as(pelle);
    const pelleWords = 'The pellel account is mine, ask my cormorant coach';
    const form = await pelleBrowser.visit(formPath(pelle));
    expect(theForm(form, formPath(pelle)).fields.map((f) => f.name).sort()).toEqual(['category', 'message']);
    expect(wasAccepted(await askForLink(pelleBrowser, pelle, pelleWords))).toBe(true);
    expect(wasAccepted(await askForLink(as(runa), runa, 'It belonged to our family'))).toBe(true);
    const [pelleItem, runaItem] = [openItemOf(pelle).id, openItemOf(runa).id];
    expect(JSON.parse(theOnlyRow<AuditRow>(db, audits('claim.dispute_opened', pelle.id)).metadata_json))
      .toMatchObject({ original_claim_audit_ids: [originalClaim.id] });

    // The item names the record and its holder, and offers no other record.
    const dispute = await openItem(adele, pelleItem);
    const revertForm = theForm(dispute, act(pelleItem, 'dispute-revert'));
    const choices = revertForm.fields.filter((f) => f.name === 'disputed_record').map((f) => f.value);
    expect(choices).toContain('account:LR-3');
    expect(choices).not.toContain('account:LR-4');
    expect(textOf(dispute)).toContain('Otto Bergmann');

    const revertPreview = await adele.submit(revertForm, {
      disputed_record: 'account:LR-3', reason: 'The coach confirmed it.',
    });
    expect(linksTo(revertPreview, `/admin/members/${otto.id}`)).toBe(true);
    expect(accountRow('LR-3').claimed_by_member_id, 'looking removes nothing').toBe(otto.id);
    await confirm(adele, revertPreview, pelleItem, 'dispute-revert');

    // It has left Otto with the tier it gave, on the record of his first claim.
    expect(accountRow('LR-3')).toMatchObject({ claimed_by_member_id: null, claimed_at: null });
    expect(memberRow(otto.id)).toMatchObject({ legacy_member_id: null, historical_person_id: null });
    expect(recordHolders('lr-record-3')).toEqual([]);
    expect(tierOf(otto.id)).toBe('tier0');
    const reverted = theOnlyRow<AuditRow>(db, audits('claim.revert_applied', otto.id));
    expect(reverted.actor_member_id).toBe(ADMIN.id);
    expect(JSON.parse(reverted.metadata_json)).toMatchObject({
      original_claim_audit_id: originalClaim.id, legacy_member_id: 'LR-3',
    });
    expect((await as(otto).visit(`/members/${otto.slug}`)).html).not.toContain('data-old-account="linked"');

    // The request is still open, so the same item gives it to Pelle.
    expect(itemRow(pelleItem).status).toBe('open');
    const chosen = await choose(
      adele, await openItem(adele, pelleItem), pelleItem, 'account', 'Pelle Lindqvist', 'LR-3',
    );
    await confirm(adele, await adele.submit(theForm(chosen, act(pelleItem, 'approve'))), pelleItem, 'approve');
    expect([accountRow('LR-3').claimed_by_member_id, tierOf(pelle.id)]).toEqual([pelle.id, 'tier2']);
    await drainMail();
    expect(mailTo(pelle), 'he is told').toHaveLength(1);
    expect(mailTo(otto), 'the member who lost it gets no mail about it').toHaveLength(ottoMail);
    expect((await pelleBrowser.visit(`/members/${pelle.slug}`)).html).toContain('data-old-account="linked"');

    // Runa's dispute named Otto as the holder, so it cannot take it from Pelle.
    const older = await openItem(adele, runaItem);
    const refused = await adele.submit(theForm(older, act(runaItem, 'dispute-revert')), {
      disputed_record: 'account:LR-3', reason: 'Runa asked too.',
    });
    expect([refused.status, wasRefused(refused)]).toEqual([422, true]);
    expect([accountRow('LR-3').claimed_by_member_id, tierOf(pelle.id)]).toEqual([pelle.id, 'tier2']);
    expect(itemRow(runaItem).status).toBe('open');
    // The member no dispute was filed against keeps what he held.
    expect([accountRow('LR-4').claimed_by_member_id, mailTo(bystander)]).toEqual([bystander.id, []]);
    expectLedgerWithout([pelleWords, 'That account was mine', pelle.email, otto.email, 'pelle-old@example.com', '1971-08-19']);
  });

  // Defect caught: the administrator is offered a confirm button for a link that
  // cannot be made: results of someone who has died, a second record of a kind
  // the member already holds, or results tied to somebody else's old account.
  it('refuses a link that cannot be made before offering to confirm it, and leaves the request open', async () => {
    const vieno = person('vieno', 'Vieno Rautasalo');
    insertLegacyMember(db, { legacy_member_id: 'LR-5', real_name: 'Signe Mortvedt' });
    insertHistoricalPerson(db, { person_id: 'lr-record-5', person_name: 'Signe Mortvedt' });
    const signe = person('signe', 'Signe Mortvedt', {
      legacy_member_id: 'LR-5', historical_person_id: 'lr-record-5',
    });
    // The results of two people who have died, one with an old account behind them.
    insertHistoricalPerson(db, { person_id: 'lr-record-6', person_name: 'Arvid Stenmark', is_deceased: 1 });
    insertLegacyMember(db, { legacy_member_id: 'LR-7', real_name: 'Britta Kallqvist' });
    insertHistoricalPerson(db, {
      person_id: 'lr-record-7', person_name: 'Britta Kallqvist', legacy_member_id: 'LR-7', is_deceased: 1,
    });
    // A member with an old account and no results, the results tied to that
    // account, and results tied to an account nobody holds.
    insertLegacyMember(db, { legacy_member_id: 'LR-10', real_name: 'Torvald Eikeland' });
    const torvald = person('torvald', 'Torvald Eikeland', { legacy_member_id: 'LR-10' });
    const heldSince = db.prepare('UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = ? WHERE legacy_member_id = ?');
    heldSince.run(signe.id, '2026-01-05T00:00:00.000Z', 'LR-5');
    heldSince.run(torvald.id, '2026-01-05T00:00:00.000Z', 'LR-10');
    insertHistoricalPerson(db, { person_id: 'lr-record-10',person_name: 'Ragna Solheim', legacy_member_id: 'LR-10' });
    insertLegacyMember(db, { legacy_member_id: 'LR-11', real_name: 'Gunnar Tveiten' });
    insertHistoricalPerson(db, { person_id: 'lr-record-11', person_name: 'Gunnar Tveiten', legacy_member_id: 'LR-11' });
    // A record and an account anyone without one may be linked to.
    insertHistoricalPerson(db, { person_id: 'lr-record-8', person_name: 'Dagny Ravnsborg' });
    insertLegacyMember(db, { legacy_member_id: 'LR-9', real_name: 'Evert Tamminen' });

    expect(wasAccepted(await askForLink(as(vieno), vieno, 'Some of these are mine'))).toBe(true);
    expect(wasAccepted(await askForLink(as(signe), signe, 'I have more than one'))).toBe(true);
    expect(wasAccepted(await askForLink(as(torvald), torvald, 'My results are missing'))).toBe(true);
    const adele = admin();
    const confirmForms = (page: Page) => formsOn(page.html).map((f) => f.action).filter((a) => a.endsWith('/confirm'));

    /** Choose it from the page in hand and ask to approve it; refused, and the
     *  page that comes back is the one the administrator carries on from. */
    const refuse = async (
      from: Page, p: Person, kind: 'account' | 'record', name: string, recordId: string,
    ): Promise<Page> => {
      const itemId = openItemOf(p).id;
      const held = memberRow(p.id);
      const chosen = await choose(adele, from, itemId, kind, name, recordId);
      const page = await adele.submit(theForm(chosen, act(itemId, 'approve')));
      expect([page.status, wasRefused(page), confirmForms(page)], `${name} for ${p.slug}`).toEqual([422, true, []]);
      expect(itemRow(itemId).status, `${name}: the request stays open`).toBe('open');
      expect(memberRow(p.id), `${name}: nothing is bound`).toEqual(held);
      if (kind === 'account') expect(accountRow(recordId).claimed_by_member_id).toBeNull();
      else expect(recordHolders(recordId)).toEqual([]);
      return page;
    };

    // Signe holds one of each, so neither free one can be hers as well.
    const signeItem = await openItem(adele, openItemOf(signe).id);
    const signeRefused = await refuse(signeItem, signe, 'record', 'Dagny Ravnsborg', 'lr-record-8');
    await refuse(signeRefused, signe, 'account', 'Evert Tamminen', 'LR-9');

    // Vieno holds neither, but the search also lists people who have died.
    const vienoId = openItemOf(vieno).id;
    const once = await refuse(await openItem(adele, vienoId), vieno, 'record', 'Arvid Stenmark', 'lr-record-6');
    const twice = await refuse(once, vieno, 'account', 'Britta Kallqvist', 'LR-7');
    // These results belong to the account Torvald holds, so they are not Vieno's.
    const thrice = await refuse(twice, vieno, 'record', 'Ragna Solheim', 'lr-record-10');
    // And these belong to another account than the one Torvald holds.
    await refuse(await openItem(adele, openItemOf(torvald).id), torvald, 'record', 'Gunnar Tveiten', 'lr-record-11');
    await drainMail();
    for (const p of [vieno, signe, torvald]) {
      expect(auditAbout(p.id), `no approval is recorded for ${p.slug}`).toEqual([]);
      expect(mailTo(p), `${p.slug} is told nothing`).toEqual([]);
    }

    // The refused page leads on: the two Signe was refused are both offered for
    // confirmation for him.
    const offer = [`${act(vienoId, 'approve')}/confirm`];
    const account = await choose(adele, thrice, vienoId, 'account', 'Evert Tamminen', 'LR-9');
    expect(confirmForms(await adele.submit(theForm(account, act(vienoId, 'approve'))))).toEqual(offer);
    const record = await choose(
      adele, await openItem(adele, vienoId), vienoId, 'record', 'Dagny Ravnsborg', 'lr-record-8',
    );
    const preview = await adele.submit(theForm(record, act(vienoId, 'approve')));
    expect([preview.status, confirmForms(preview)]).toEqual([200, offer]);
    await confirm(adele, preview, vienoId, 'approve');
    expect(recordHolders('lr-record-8')).toEqual([vieno.id]);
    expect(theOnlyRow<AuditRow>(db, audits('support.help_request_approved', vieno.id)).actor_member_id).toBe(ADMIN.id);
    await drainMail();
    expect([mailTo(vieno).length, mailTo(signe).length]).toEqual([1, 0]);
    expect(openItemOf(signe).status, 'her request still waits').toBe('open');
  });

  // Defect caught: the administrator cannot tell why a record was not offered to
  // the member, who holds it, or how well it matches, and so takes one that
  // cannot be hers for one that can.
  it('is shown with each record found for them, and why each one not offered was not', async () => {
    const maren = person('maren', 'Maren Tveitaas', { birth_date: '1984-03-07' });
    // Her name and her date of birth: nothing stands against this one.
    insertLegacyMember(db, { legacy_member_id: 'LR-20', real_name: 'Maren Tveitaas', birth_date: '1984-03-07' });
    // Her name alone, with somebody else's date.
    insertLegacyMember(db, { legacy_member_id: 'LR-21', real_name: 'Maren Tveitaas', birth_date: '1990-10-02' });
    // Her address, under another family name.
    insertLegacyMember(db, {
      legacy_member_id: 'LR-22', real_name: 'Maren Kvisthaug', legacy_email: maren.email, birth_date: '1984-03-08',
    });
    insertHistoricalPerson(db, { person_id: 'lr-record-20', person_name: 'Maren Tveitaas', is_deceased: 1 });
    // Her name and her date of birth, but somebody else has it.
    const torgeir = person('torgeir', 'Torgeir Nybakk');
    insertLegacyMember(db, {
      legacy_member_id: 'LR-33', real_name: 'Maren Tveitaas', birth_date: '1984-03-07',
      claimed_by_member_id: torgeir.id, claimed_at: '2026-01-05T00:00:00.000Z',
    });
    // An old address she told the site about, under another family name: kept
    // from her, as the record of someone who has died is, but for its own reason.
    insertMemberDeclaredAnchor(db, { member_id: maren.id, anchor_type: 'old_email', anchor_value: 'maren@old.example.com' });
    insertLegacyMember(db, { legacy_member_id: 'LR-35', real_name: 'Solfrid Dyrnes', legacy_email: 'maren@old.example.com' });
    // A curated variant of her name and nothing else.
    insertNameVariant(db, { canonical_normalized: 'maren tveitaas', variant_normalized: 'marna tveitaas' });
    insertHistoricalPerson(db, { person_id: 'lr-record-21', person_name: 'Marna Tveitaas' });

    expect(wasAccepted(await askForLink(as(maren), maren, 'Which of these is mine?'))).toBe(true);
    const page = await openItem(admin(), openItemOf(maren).id);
    const reasons = ['LR-20', 'LR-21', 'LR-22', 'LR-33', 'lr-record-20'].map((id) => whatIsSaidOf(page, id));
    expect(reasons.every((r) => r.length > 0)).toBe(true);
    expect(new Set(reasons).size, `each has a reason of its own: ${reasons.join(' | ')}`).toBe(5);
    expect(whatIsSaidOf(page, 'LR-35'), 'a differing surname is not a death').not.toBe(whatIsSaidOf(page, 'lr-record-20'));
    expect(whatIsSaidOf(page, 'LR-33'), 'the member who holds it is named').toContain('Torgeir Nybakk');

    // Two kinds of evidence that agree make a strong match, one a possible one,
    // and a variant of the name alone the weakest. A date that disagrees counts
    // neither way, and is there to be seen.
    const found = ['LR-20', 'LR-21', 'LR-22', 'LR-33', 'LR-35', 'lr-record-20', 'lr-record-21'];
    expect(Object.fromEntries(found.map((id) => [id, matchOf(page, id)]))).toEqual({
      'LR-20': { confidence: ['strong'], keys: ['name', 'birthDate'], dates: ['1984-03-07'] },
      'LR-21': { confidence: ['possible'], keys: ['name'], dates: ['1990-10-02'] },
      'LR-22': { confidence: ['possible'], keys: ['email'], dates: ['1984-03-08'] },
      'LR-33': { confidence: ['strong'], keys: ['name', 'birthDate'], dates: ['1984-03-07'] },
      'LR-35': { confidence: ['possible'], keys: ['email'], dates: [] },
      'lr-record-20': { confidence: ['possible'], keys: ['name'], dates: [] },
      'lr-record-21': { confidence: ['weakest possible'], keys: ['name'], dates: [] },
    });
  });

  // Defect caught: two old accounts share the member's address, neither is
  // offered, and the administrator is never told why.
  it('has an address of theirs that two old accounts carry pointed out', async () => {
    const sunniva = person('sunniva', 'Sunniva Haugdal', { birth_date: '1975-06-11' });
    insertLegacyMember(db, { legacy_member_id: 'LR-23', real_name: 'Arnfinn Lauvstad', legacy_email: sunniva.email });
    insertLegacyMember(db, {
      legacy_member_id: 'LR-24', real_name: 'Borghild Lauvstad',
      legacy_email: 'borghild@old.example.com', legacy_email2: sunniva.email,
    });
    insertLegacyMember(db, { legacy_member_id: 'LR-25', real_name: 'Sunniva Haugdal', birth_date: '1975-06-11' });
    // The same, through an old address the member told the site about.
    const ragnhild = person('ragnhild', 'Ragnhild Bjerkan', { birth_date: '1977-02-21' });
    const oldAddress = 'ragnhild@old.example.com';
    insertMemberDeclaredAnchor(db, { member_id: ragnhild.id, anchor_type: 'old_email', anchor_value: oldAddress });
    insertLegacyMember(db, { legacy_member_id: 'LR-26', real_name: 'Eldbjorg Rogne', legacy_email: oldAddress });
    insertLegacyMember(db, { legacy_member_id: 'LR-27', real_name: 'Gjermund Rogne', legacy_email: oldAddress });
    insertLegacyMember(db, { legacy_member_id: 'LR-28', real_name: 'Ragnhild Bjerkan', birth_date: '1977-02-21' });
    // And a member whose address only her own old account carries.
    const torunn = person('torunn', 'Torunn Skarpnes', { birth_date: '1979-09-30' });
    insertLegacyMember(db, {
      legacy_member_id: 'LR-29', real_name: 'Torunn Skarpnes', legacy_email: torunn.email, birth_date: '1979-09-30',
    });

    const adele = admin();
    const pageOf = async (p: Person) => {
      expect(wasAccepted(await askForLink(as(p), p, 'Please find my old account'))).toBe(true);
      return openItem(adele, openItemOf(p).id);
    };
    const remarks = (page: Page) => [...page.html.matchAll(/<p class="fs-sm">([^<]*)<\/p>/g)].map((m) => decode(m[1]));
    const ordinary = await pageOf(torunn);
    expect(whatIsSaidOf(ordinary, 'LR-29')).not.toBe('');
    const pointedOut = async (p: Person, own: string, shared: string[]) => {
      const page = await pageOf(p);
      expect(whatIsSaidOf(page, own)).not.toBe('');
      for (const id of shared) expect(textOf(page), 'neither may be taken as theirs').not.toContain(id);
      const more = remarks(page).filter((r) => !remarks(ordinary).includes(r));
      expect(more, `one remark about the address ${p.slug} shares`).toHaveLength(1);
      expect(remarks(ordinary).filter((r) => !remarks(page).includes(r))).toEqual([]);
      return more.join('');
    };
    const signIn = await pointedOut(sunniva, 'LR-25', ['LR-23', 'LR-24']);
    const declared = await pointedOut(ragnhild, 'LR-28', ['LR-26', 'LR-27']);
    expect(declared, 'which of their addresses it is').not.toBe(signIn);
  });

  // Defect caught: the administrator decides on part of the story: older
  // attempts, a refused claim or the member's own last answer are missing. Or a
  // record that was only on the page when a claim was refused reads as one the
  // member turned down.
  it('comes with everything they tried while signing up, however much there is', async () => {
    const ingvild = person('ingvild', 'Ingvild Sorhaug', { birth_date: '1982-07-16', onboarding: 'none' });
    insertLegacyMember(db, { legacy_member_id: 'LR-30', real_name: 'Ingvild Sorhaug', birth_date: '1982-07-16' });
    // Shown beside it from first to last, and never claimed.
    insertLegacyMember(db, { legacy_member_id: 'LR-34', real_name: 'Ingvild Marie Sorhaug', birth_date: '1982-07-16' });
    const hallgeir = person('hallgeir', 'Hallgeir Moen');
    const browser = await atTheClaimStep(ingvild);
    const step = await browser.visit(CLAIM_STEP);
    // Another member is given the account while she has the page open.
    db.prepare('UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = ? WHERE legacy_member_id = ?')
      .run(hallgeir.id, '2026-01-05T00:00:00.000Z', 'LR-30');
    const refused = await browser.submit(theForm(step, `${CLAIM_STEP}/claim`, { accountId: 'LR-30' }));
    expect([refused.status, wasRefused(refused)]).toEqual([422, true]);
    await finishSigningUp(browser, 'cannot_find_it');

    // Nobody can try this often through the pages in one sitting, so the rest
    // are copies of the row her own refused claim left, each for an account of
    // its own.
    const real = theOnlyRow<AuditRow & { data_origin: 'live' | 'test' | 'unknown' }>(db, audits('claim.refused', ingvild.id));
    const earlier = Array.from({ length: 120 }, (_, i) => ({
      id: `LR-E${i}`, name: `Earlier Attempt ${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))}`,
      at: new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString(),
    }));
    for (const e of earlier) {
      insertLegacyMember(db, { legacy_member_id: e.id, real_name: e.name });
      insertAuditEntry(db, {
        action_type: 'claim.refused', actor_type: 'member', actor_member_id: ingvild.id, entity_id: ingvild.id,
        occurred_at: e.at, data_origin: real.data_origin,
        metadata_json_raw: real.metadata_json.replaceAll('LR-30', e.id),
      });
    }

    expect(wasAccepted(await askForLink(as(ingvild), ingvild, 'I tried and tried'))).toBe(true);
    const tried = attemptsOn(await openItem(admin(), openItemOf(ingvild).id));
    const outcomes = tried.map(outcomeOf);
    for (const e of earlier) {
      expect(outcomes.filter((o) => o.includes(e.name)), e.name).toHaveLength(1);
    }
    // Asking for an account someone else holds opens a dispute over it, which
    // is one more entry naming it.
    const overHers = outcomes.filter((o) => o.includes('Ingvild Sorhaug'));
    expect(new Set(overHers).size, 'the claim refused on the page, and the dispute').toBe(2);
    expect(overHers).toHaveLength(2);
    const rest = outcomes.filter((o) => !overHers.includes(o) && !earlier.some((e) => o.includes(e.name)));
    expect(rest, 'her answer to the step').toHaveLength(1);
    const naming = tried.filter((t) => ['LR-34', 'Ingvild Marie Sorhaug'].some((named) => decode(t).includes(named)));
    expect(naming.map(outcomeOf), 'only her answer passes over the other account').toEqual(rest);
  });

  // Defect caught: a member who says they had an old account and cannot find it
  // reads the same as one who says they never had one, so the administrator
  // looks for an account that never was, or not for one that is there.
  it('comes with the answer they gave when they claimed nothing', async () => {
    insertLegacyMember(db, { legacy_member_id: 'LR-31', real_name: 'Oddny Flatland', birth_date: '1986-11-23' });
    const adele = admin();
    const answerShown = async (key: string, answer: 'never_had_one' | 'cannot_find_it') => {
      const p = person(key, 'Oddny Flatland', { birth_date: '1986-11-23', onboarding: 'none' });
      await finishSigningUp(await atTheClaimStep(p), answer);
      expect(wasAccepted(await askForLink(as(p), p, 'Please have a look'))).toBe(true);
      const tried = attemptsOn(await openItem(adele, openItemOf(p).id));
      expect(tried, 'her one answer').toHaveLength(1);
      // Everything it says but the day.
      return decode(tried.join('').replace(/<p class="card-meta">[^<]*<\/p>/g, '')).replace(/\s+/g, ' ');
    };
    const never = await answerShown('oddny_a', 'never_had_one');
    const cannotFind = await answerShown('oddny_b', 'cannot_find_it');
    expect(never, 'the two answers are told apart').not.toBe(cannotFind);
    // The one word that says which is which: exchanged, they would mislead.
    expect([never, cannotFind].map((said) => /\bnever\b/i.test(said)), 'each reads as the answer given')
      .toEqual([true, false]);
  });

  // Defect caught: a member looked at an old account or a set of results and
  // said it was not theirs, and the administrator links it to them without
  // knowing.
  it('comes with every record they passed over when they claimed nothing, whichever answer they gave', async () => {
    insertLegacyMember(db, { legacy_member_id: 'LR-32', real_name: 'Gudrun Marie Espeland', birth_date: '1988-04-19' });
    // Results with no old account behind them, under a variant of the name.
    insertNameVariant(db, { canonical_normalized: 'gudrun espeland', variant_normalized: 'gudny espeland' });
    insertHistoricalPerson(db, { person_id: 'lr-record-32', person_name: 'Gudny Espeland' });
    const adele = admin();
    for (const [key, answer] of [['gudrun_a', 'cannot_find_it'], ['gudrun_b', 'never_had_one']] as const) {
      const p = person(key, 'Gudrun Espeland', { birth_date: '1988-04-19', onboarding: 'none' });
      const browser = await atTheClaimStep(p);
      const step = await browser.visit(CLAIM_STEP);
      theForm(step, `${CLAIM_STEP}/claim`, { accountId: 'LR-32' });
      expect(linksTo(step, '/history/lr-record-32/claim'), 'the results are on a card too').toBe(true);
      await finishSigningUp(browser, answer);
      expect(wasAccepted(await askForLink(as(p), p, 'None of those was mine'))).toBe(true);
      const tried = attemptsOn(await openItem(adele, openItemOf(p).id));
      expect(tried).toHaveLength(1);
      for (const either of [['LR-32', 'Gudrun Marie Espeland'], ['lr-record-32', 'Gudny Espeland']]) {
        expect(either.some((named) => decode(tried.join('')).includes(named)),
          `the answer ${answer} names ${either.join(', ')}`).toBe(true);
      }
    }
  });

  // Defect caught: one member can fill the queue with requests, or loses the
  // request already on file when a further one is refused.
  it('may correct the one open request until the limit, and keeps the last one accepted', async () => {
    const ilse = person('ilse', 'Ilse Overgaard');
    const other = person('other', 'Bruno Castellan');
    const browser = as(ilse);
    const statement = (n: number) => `Version ${n} of what I remember about the kestrel club`;

    // The shipped limit is three in a day.
    let itemId = '';
    for (const n of [1, 2, 3]) {
      const sent = await askForLink(browser, ilse, statement(n));
      expect([sent.status, wasAccepted(sent)], `request ${n}`).toEqual([200, true]);
      const row = theOnlyRow<Item>(db, itemsOf(ilse));
      expect(row.reason_text).toContain(statement(n));
      if (n > 1) {
        expect(row.id, 'the same request, corrected').toBe(itemId);
        expect(row.reason_text).not.toContain(statement(n - 1));
      }
      itemId = row.id;
    }

    const refused = await askForLink(browser, ilse, statement(4));
    expect([refused.status, wasRefused(refused), wasAccepted(refused)]).toEqual([429, true, false]);
    expect(Number(refused.first.headers['retry-after'])).toBeGreaterThan(0);
    // What they typed is still in the form, and the last accepted text stands.
    expect(theForm(refused, formPath(ilse)).fields.find((f) => f.name === 'message')?.value).toBe(statement(4));
    const kept = theOnlyRow<Item>(db, itemsOf(ilse));
    expect([kept.id, kept.status]).toEqual([itemId, 'open']);
    expect(kept.reason_text).toContain(statement(3));
    const read = textOf(await openItem(admin(), itemId));
    expect(read).toContain(statement(3));
    expect(read).not.toContain(statement(4));

    // Her limit is hers alone.
    const sent = await askForLink(as(other), other, 'Mine is a different matter');
    expect([sent.status, wasAccepted(sent)]).toEqual([200, true]);
    expect(openItemOf(other).reason_text).toContain('Mine is a different matter');
    expect(formsOn(sent.html).some((f) => f.action === formPath(other))).toBe(true);
    expectLedgerWithout([statement(1), statement(3), statement(4), ilse.email]);
  });
});
