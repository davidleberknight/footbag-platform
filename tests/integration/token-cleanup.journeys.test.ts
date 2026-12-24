/**
 * The daily deletion of spent links, seen from the mailboxes that hold them:
 * people ask for reset and verification links on the real pages, some use them
 * and some do not, days go by, the job runs through its registry entry and the
 * scheduler's own run recorder, and each person then opens the link they hold.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, formsOn, theForm } from '../fixtures/formBrowser';
import { insertMember, insertSystemConfig } from '../fixtures/factories';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { DAY_MS, isoDaysAgo } from '../fixtures/clock';
import { oneRowAddedSince, rowPin, snapshotIds, theOnlyRow } from '../fixtures/rowPinning';

const { dbPath } = setTestEnv('7553');

const JOB = 'SYS_Cleanup_Expired_Tokens';
const PASSWORD = 'the first pass phrase';
const NEW_PASSWORD = 'an entirely new phrase';

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let runRegistryJob: typeof import('../../src/testkit/runRegistryJob').runRegistryJobNow;

beforeAll(async () => {
  db = createTestDb(dbPath);
  app = (await importApp())();
  const sesMod = await import('../../src/adapters/sesAdapter');
  sesMod.getSesAdapter();
  ses = sesMod.getStubSesAdapterForTests()!;
  ({ runRegistryJobNow: runRegistryJob } = await import('../../src/testkit/runRegistryJob'));
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
afterEach(() => { vi.useRealTimers(); });
const letDaysPass = (days: number) => vi.setSystemTime(Date.now() + days * DAY_MS);

interface Holder { email: string; memberId: string; link: string }

function theLinkMailedTo(email: string, kind: '/password/reset?t=' | '/verify?t='): string {
  const links = ses.sentMessages.filter((m) => m.to.toLowerCase() === email)
    .flatMap((m) => [...m.bodyText.matchAll(/https?:\/\/[^\s/]+(\/[\w/?=-]+)/g)].map((x) => x[1]))
    .filter((link) => link.startsWith(kind));
  expect(links, `one ${kind} link mailed to ${email}`).toHaveLength(1);
  return links[0];
}

async function memberHoldingResetLink(name: string): Promise<Holder> {
  const email = `${name}@example.com`;
  const memberId = insertMember(db, {
    slug: name.replace(/-/g, '_'), login_email: email, password_hash: await hashTestPassword(PASSWORD),
  });
  const browser = new Browser(app);
  await browser.submit(theForm(await browser.visit('/password/forgot'), '/password/forgot'), { email });
  return { email, memberId, link: theLinkMailedTo(email, '/password/reset?t=') };
}

async function registrantHoldingVerifyLink(name: string, familyName: string): Promise<Holder> {
  const email = `${name}@example.com`;
  const browser = new Browser(app);
  await browser.submit(theForm(await browser.visit('/register'), '/register'), {
    givenNames: 'Aino', familyName, email, password: PASSWORD, confirmPassword: PASSWORD, bylaws_agreed: '1',
  });
  const { id } = theOnlyRow<{ id: string }>(db, rowPin('members', 'login_email_normalized = ?', [email]));
  return { email, memberId: id, link: theLinkMailedTo(email, '/verify?t=') };
}

/** Set a password from the link and log in with it. */
async function resetAndLogIn(who: Holder): Promise<void> {
  const browser = new Browser(app);
  const loginPage = await browser.submit(theForm(await browser.visit(who.link), who.link), {
    newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD,
  });
  expect([loginPage.status, loginPage.path]).toEqual([200, '/login']);
  const page = await browser.submit(theForm(loginPage, '/login'), { email: who.email, password: NEW_PASSWORD });
  expect(page.status).toBe(200);
  expect(page.path).toMatch(/^\/members\//);
  expect(browser.hasSession()).toBe(true);
}

const linkRowsOf = (who: Holder) => (db.prepare('SELECT COUNT(*) AS n FROM account_tokens WHERE member_id = ?')
  .get(who.memberId) as { n: number }).n;
const auditRows = () => (db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n;

/** Run the job as the scheduler would and read back the run it saved. */
async function runCleanup(): Promise<Record<string, unknown>> {
  const runs = rowPin('system_job_runs', 'job_name = ?', [JOB]);
  const before = snapshotIds(db, runs);
  const auditBefore = auditRows();
  expect((await runRegistryJob(JOB, { now: new Date() })).status).toBe('ran');
  const run = oneRowAddedSince<{ status: string; finished_at: string | null; details_json: string }>(db, runs, before);
  expect(run.status).toBe('succeeded');
  expect(run.finished_at).not.toBeNull();
  expect(auditRows(), 'the job writes no audit row').toBe(auditBefore);
  return JSON.parse(run.details_json) as Record<string, unknown>;
}

describe('spent links are deleted days later', () => {
  // Defect caught: a link somebody is about to use is deleted under them, an old
  // one is left behind or works again, or the run row misreports what was done.
  it('removes the old links for good while every live one still works for its holder', async () => {
    const usedLongAgo = await memberHoldingResetLink('used-long-ago');
    await resetAndLogIn(usedLongAgo);
    const neverVerified = await registrantHoldingVerifyLink('never-verified', 'Koivuniemi');
    letDaysPass(3);
    const usedLately = await memberHoldingResetLink('used-lately');
    await resetAndLogIn(usedLately);
    letDaysPass(6);
    const aboutToReset = await memberHoldingResetLink('about-to-reset');
    const aboutToVerify = await registrantHoldingVerifyLink('about-to-verify', 'Lehtovaara');
    const everyone = [usedLongAgo, neverVerified, usedLately, aboutToReset, aboutToVerify];
    expect(everyone.map(linkRowsOf)).toEqual([1, 1, 1, 1, 1]);

    // Nine days on: one link used nine days ago, one run out eight days ago, one
    // used six days ago, two fresh. The default of seven days falls between the
    // eight and the six.
    expect(await runCleanup()).toEqual({
      deleted: 2, deletedByType: { password_reset: 1, email_verify: 1 }, oldestRemainingAgeDays: 6,
    });
    expect(everyone.map(linkRowsOf)).toEqual([0, 0, 1, 1, 1]);

    // A second run finds nothing more to do.
    expect(await runCleanup()).toEqual({ deleted: 0, deletedByType: {}, oldestRemainingAgeDays: 6 });
    expect(everyone.map(linkRowsOf)).toEqual([0, 0, 1, 1, 1]);

    for (const who of [usedLongAgo, usedLately]) {
      const refused = await new Browser(app).visit(who.link);
      expect(refused.status, who.email).toBe(400);
      expect(formsOn(refused.html).filter((f) => f.fields.some((x) => x.type === 'password')), who.email).toEqual([]);
      expect([...refused.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1])), who.email)
        .toContain('/password/forgot');
    }
    const lateVerifier = new Browser(app);
    expect((await lateVerifier.visit(neverVerified.link)).status).toBe(400);
    expect(lateVerifier.hasSession()).toBe(false);

    await resetAndLogIn(aboutToReset);
    const verifier = new Browser(app);
    const wizard = await verifier.visit(aboutToVerify.link);
    expect(wizard.status).toBe(200);
    expect(wizard.path).toMatch(/^\/register\/wizard\//);
    expect(verifier.hasSession()).toBe(true);
  });

  // Defect caught: the administrator's threshold is ignored, so links go after
  // the default seven days whatever is configured.
  it('follows the configured threshold, longer or shorter than the default', async () => {
    const configureDays = (days: number, effective_start_at: string) => insertSystemConfig(db, {
      config_key: 'token_cleanup_threshold_days', value_json: String(days), effective_start_at,
    });
    // The database judges a setting's start by the real clock, so both start in
    // the real past.
    vi.useRealTimers();
    const [earlier, later] = [isoDaysAgo(2), isoDaysAgo(1)];
    vi.useFakeTimers({ toFake: ['Date'] });

    const nineDaysOld = await memberHoldingResetLink('nine-days-old');
    await resetAndLogIn(nineDaysOld);
    letDaysPass(6);
    const threeDaysOld = await memberHoldingResetLink('three-days-old');
    await resetAndLogIn(threeDaysOld);
    letDaysPass(3);

    configureDays(30, earlier);
    await runCleanup();
    expect([nineDaysOld, threeDaysOld].map(linkRowsOf)).toEqual([1, 1]);

    configureDays(2, later);
    await runCleanup();
    expect([nineDaysOld, threeDaysOld].map(linkRowsOf)).toEqual([0, 0]);
  });
});
