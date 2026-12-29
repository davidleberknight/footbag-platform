/**
 * Joining the site and claiming an old record, followed whole: each case starts
 * at the registration form, opens the link that was actually mailed, submits
 * the forms the pages render, and ends where the person was trying to get to.
 * Along the way it checks what they and other people see and every row left
 * behind. Until the last sign-up question is answered nothing beyond the
 * person's own account may change, so each absence is checked before finishing
 * and the matching presence after.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { Browser, decode, formsOn, theForm, type Page } from '../fixtures/formBrowser';
import {
  insertClub,
  insertHistoricalPerson,
  insertLegacyClubCandidate,
  insertLegacyMember,
  insertLegacyPersonClubAffiliation,
  insertMember,
  insertMemberClubAffiliation,
  insertSystemConfig,
} from '../fixtures/factories';
import { DAY_MS } from '../fixtures/clock';
import { rowPin, theOnlyRow, snapshotIds, rowsAddedSince } from '../fixtures/rowPinning';
import { assertSecureSessionCookie } from '../fixtures/assertSecureSessionCookie';

const { dbPath } = setTestEnv('4989');

let app: ReturnType<Awaited<ReturnType<typeof importApp>>>;
let db: BetterSqlite3.Database;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let ses: import('../../src/adapters/sesAdapter').StubSesAdapter;
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let runJob: typeof import('../../src/testkit/runRegistryJob').runRegistryJobNow;

const VIEWER = { id: 'jc-viewer', slug: 'jc_viewer' };
const ADMIN = { id: 'jc-admin', slug: 'jc_admin' };
const PASSWORD = 'a long pass phrase';
const PERSONAL_DETAILS = '/register/wizard/personal_details';
const CLAIM_STEP = '/register/wizard/legacy_claim';
const CLUB_STEP = '/register/wizard/club_affiliations';
const COMPLETE = '/register/wizard/complete';

beforeAll(async () => {
  db = createTestDb(dbPath);
  insertMember(db, { ...VIEWER, real_name: 'Quentin Observer', login_email: 'jc-viewer@example.com' });
  insertMember(db, { ...ADMIN, real_name: 'Adele Keeper', login_email: 'jc-admin@example.com', is_admin: 1 });
  // Every person here registers from one address on the network.
  insertSystemConfig(db, { config_key: 'register_rate_limit_max_attempts', value_json: '100' });
  app = (await importApp())();
  const sesMod = await import('../../src/adapters/sesAdapter');
  sesMod.getSesAdapter();
  ses = sesMod.getStubSesAdapterForTests()!;
  ({ runRegistryJobNow: runJob } = await import('../../src/testkit/runRegistryJob'));
});

afterAll(() => {
  db.close();
  cleanupTestDb(dbPath);
});

// ── What the pages offer ──────────────────────────────────────────────────────

/** The old accounts the claim step offers a claim control for. */
const accountsOffered = (page: Page) => formsOn(page.html)
  .filter((f) => f.action.startsWith(`${CLAIM_STEP}/claim`))
  .map((f) => f.fields.find((x) => x.name === 'accountId')?.value);

const hrefsOn = (page: Page) => [...page.html.matchAll(/href="([^"]*)"/g)].map((m) => decode(m[1]));
const linksTo = (page: Page, href: string) => hrefsOn(page).includes(href);
/** The link that opens the request to an administrator already on its topic. */
const adminRequestOn = (page: Page) => hrefsOn(page).find((h) => h.includes('/contact-admin?category='));

// ── The steps of signing up ───────────────────────────────────────────────────

interface Joiner { browser: Browser; id: string; slug: string; email: string; mailedLink: string }

/** What the mail provider was handed for one address. */
const mailTo = (email: string) => ses.sentMessages.filter((m) => m.to.toLowerCase() === email);

const verifyLinksIn = (email: string) => mailTo(email)
  .flatMap((m) => [...m.bodyText.matchAll(/https?:\/\/[^\s/]+(\/verify\?t=[\w-]+)/g)].map((x) => x[1]));

/** Register on the real form and open the link that was mailed. */
async function join(o: { given: string; family: string; typedEmail: string }): Promise<Joiner> {
  const email = o.typedEmail.trim().toLowerCase();
  const alreadyMailed = verifyLinksIn(email);
  const browser = new Browser(app);
  const registered = await browser.submit(theForm(await browser.visit('/register'), '/register'), {
    givenNames: o.given, familyName: o.family, email: o.typedEmail,
    password: PASSWORD, confirmPassword: PASSWORD, bylaws_agreed: '1',
  });
  expect([registered.status, registered.path]).toEqual([200, '/register/check-email']);
  expect(browser.hasSession(), 'registering signs nobody in').toBe(false);

  const fresh = verifyLinksIn(email).filter((l) => !alreadyMailed.includes(l));
  expect(fresh, `one new link mailed to ${email}`).toHaveLength(1);
  const member = theOnlyRow<{ id: string; slug: string; email_verified_at: string | null }>(
    db, rowPin('members', 'login_email_normalized = ?', [email]),
  );
  expect(member.email_verified_at).toBeNull();
  const token = fresh[0].slice('/verify?t='.length);
  const stored = theOnlyRow<Record<string, unknown>>(
    db, rowPin('account_tokens', "member_id = ? AND token_type = 'email_verify'", [member.id]),
  );
  expect(Object.values(stored), 'the link is never stored as mailed').not.toContain(token);

  const opened = await browser.visit(fresh[0]);
  assertSecureSessionCookie(opened.first.headers['set-cookie']);
  expect([opened.status, opened.path]).toEqual([200, PERSONAL_DETAILS]);
  expect(count('member_onboarding_tasks', 'member_id = ?', member.id)).toBe(3);
  return { browser, id: member.id, slug: member.slug, email, mailedLink: fresh[0] };
}

async function giveDetails(
  p: Joiner, o: { city: string; born: [day: string, month: string, year: string]; firstYear?: string },
): Promise<Page> {
  const page = await p.browser.submit(
    theForm(await p.browser.visit(PERSONAL_DETAILS), `${PERSONAL_DETAILS}/submit`), {
      city: o.city, country: 'Finland',
      birthDay: o.born[0], birthMonth: o.born[1], birthYear: o.born[2],
      ...(o.firstYear ? { year: o.firstYear } : {}),
    },
  );
  expect([page.status, page.path]).toEqual([200, CLAIM_STEP]);
  return page;
}

/** Claim an old account from its card, leaving the claim held. */
async function claimAccount(p: Joiner, page: Page, accountId: string): Promise<Page> {
  const after = await p.browser.submit(theForm(page, `${CLAIM_STEP}/claim`, { accountId }));
  expect([after.status, after.path]).toEqual([200, CLUB_STEP]);
  expectNothingShared(p, accountId);
  return after;
}

/** Answer the claim step by saying there never was an old account. */
async function neverHadAnAccount(p: Joiner, page: Page): Promise<Page> {
  const after = await p.browser.submit(
    theForm(page, `${CLAIM_STEP}/continue-without-linking`), { no_link_answer: 'never_had_one' },
  );
  expect([after.status, after.path]).toEqual([200, CLUB_STEP]);
  return after;
}

async function answerClub(p: Joiner, page: Page, card: string, activity: 'active' | 'not_active'): Promise<Page> {
  return p.browser.submit(theForm(page, `${CLUB_STEP}/submit`, { candidateId: card }), {
    userDecision: 'confirm', activitySignal: activity,
  });
}

async function finishWithoutAClub(p: Joiner, page: Page): Promise<Page> {
  const done = await p.browser.submit(theForm(page, `${CLUB_STEP}/none`));
  expect([done.status, done.path]).toEqual([200, COMPLETE]);
  return done;
}

async function logIn(p: Joiner): Promise<Page> {
  return p.browser.submit(theForm(await p.browser.visit('/login'), '/login'), {
    email: p.email, password: PASSWORD,
  });
}

// ── What is on file ───────────────────────────────────────────────────────────

const count = (table: string, where: string, ...args: unknown[]) => (db
  .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args) as { n: number }).n;

const memberRow = (id: string) => theOnlyRow<Record<string, unknown>>(db, rowPin('members', 'id = ?', [id]));

interface AuditRow { action_type: string; metadata_json: string; reason_text: string | null; entity_id: string }
const auditAbout = (id: string) => db
  .prepare('SELECT * FROM audit_entries WHERE entity_id = ? OR actor_member_id = ?').all(id, id) as AuditRow[];

const claimsIn = (rows: AuditRow[]) => rows
  .filter((r) => r.action_type === 'claim.legacy_account' || r.action_type === 'claim.historical_person');

const grantsTo = (id: string) => db.prepare(
  'SELECT change_type, new_tier_status, reason_code FROM member_tier_grants WHERE member_id = ?',
).all(id) as Array<Record<string, unknown>>;

const claimGrant = (tier: string) => [
  { change_type: 'grant', new_tier_status: tier, reason_code: 'legacy.claim_tier_grant' },
];

const tierOf = (id: string) => (db
  .prepare('SELECT tier_status AS t FROM member_tier_current WHERE member_id = ?').get(id) as { t: string }).t;

const clubsOf = (id: string) => db.prepare(
  'SELECT club_id, is_current, is_primary, source FROM member_club_affiliations WHERE member_id = ?',
).all(id) as Array<Record<string, unknown>>;

const accountHolder = (id: string) => (db.prepare(
  'SELECT claimed_by_member_id AS h FROM legacy_members WHERE legacy_member_id = ?',
).get(id) as { h: string | null }).h;

const recordHolders = (id: string) => (db.prepare(
  'SELECT id FROM members WHERE historical_person_id = ?',
).all(id) as Array<{ id: string }>).map((r) => r.id);

/** Someone still signing up has changed nothing beyond their own account. */
function expectNothingShared(p: Joiner, accountId?: string): void {
  if (accountId) expect(accountHolder(accountId)).not.toBe(p.id);
  expect(memberRow(p.id)).toMatchObject({ legacy_member_id: null, historical_person_id: null });
  expect(grantsTo(p.id)).toEqual([]);
  expect(clubsOf(p.id)).toEqual([]);
  expect(count('club_viability_signals', 'member_id = ?', p.id)).toBe(0);
  expect(auditAbout(p.id)).toEqual([]);
}

/** They are a member, once, and the audit log holds nothing private of theirs. */
function expectBecameMember(p: Joiner, privateValues: string[]): AuditRow[] {
  const rows = auditAbout(p.id);
  expect(rows.filter((r) => r.action_type === 'wizard.complete')).toHaveLength(1);
  const ledger = JSON.stringify(rows).toLowerCase();
  for (const secret of [p.email, ...privateValues]) {
    expect(ledger, `the audit log holds ${secret}`).not.toContain(secret.toLowerCase());
  }
  return rows;
}

/** One membership in an old club, as the old data suggests it, with the
 *  person on the club's imported roster under their old name. The import keys
 *  the roster row to the old account alone when it matched no record. */
function oldClub(o: {
  id: string; name: string; city: string; country: string; accountId: string; listedAs: string; recordId?: string;
}) {
  const clubId = insertClub(db, { id: o.id, name: o.name, city: o.city, country: o.country, publiclyVisible: true });
  const candidate = insertLegacyClubCandidate(db, {
    classification: 'pre_populate', display_name: o.name, city: o.city, country: o.country, mapped_club_id: clubId,
  });
  const card = insertLegacyPersonClubAffiliation(db, {
    legacy_member_id: o.accountId, historical_person_id: o.recordId,
    legacy_club_candidate_id: candidate, display_name: o.listedAs,
  });
  const tag = (db.prepare(
    'SELECT t.tag_normalized AS t FROM clubs c JOIN tags t ON t.id = c.hashtag_tag_id WHERE c.id = ?',
  ).get(clubId) as { t: string }).t;
  return { clubId, card, path: `/clubs/${tag.slice(1)}` };
}

const viewer = () => new Browser(app).signedInAs(VIEWER);
const admin = () => new Browser(app).signedInAs(ADMIN, 'admin');

/** The profiles another member's search for a name lists. */
async function searchFor(name: string): Promise<Page> {
  const page = await viewer().visit(`/members/${VIEWER.slug}?q=${encodeURIComponent(name)}`);
  expect(page.status).toBe(200);
  return page;
}

/** An administrator's lookup of competition records by name. */
async function recordsFound(keeper: Browser, name: string): Promise<Page> {
  const page = await keeper.visit(`/admin/historical-records?q=${encodeURIComponent(name)}`);
  expect(page.status).toBe(200);
  return page;
}

/** The names on a club's page as another member sees it. */
async function rosterAt(path: string): Promise<string[]> {
  const page = await viewer().visit(path);
  expect(page.status).toBe(200);
  return [...page.html.matchAll(/<li class="club-member-entry">\s*<(?:a|span)[^>]*>([^<]*)</g)].map((m) => decode(m[1]));
}

/** The member count on a club's card in its country's listing. */
async function countListed(country: string, clubId: string): Promise<string | undefined> {
  const page = await viewer().visit(`/clubs/${country}`);
  const card = page.html.split('<article ').find((c) => c.includes(`data-club-id="${clubId}"`));
  expect(card, `${clubId} is listed`).toBeDefined();
  return card!.match(/(\d+) registered members?\b/)?.[1];
}

describe('joining and claiming an old record', () => {
  // Defect caught: a returning player who typed their address untidily finishes
  // signing up without their old account, tier or club, or is given them twice
  // or before they are a member, or their private details reach the audit log.
  it('gives a returning player proved by email their old account, tier and club once', async () => {
    const accountId = insertLegacyMember(db, {
      legacy_member_id: 'JC-1001', real_name: 'Vilhelmina Koskelainen', display_name: 'Vilhelmina Koskelainen',
      legacy_email: 'mina-work@old.example.com', legacy_email2: 'mina@old.example.com',
      legacy_email3: 'mina-school@old.example.com',
      city: 'Kuopio', country: 'Finland', birth_date: '1979-03-17', first_competition_year: 1996,
      legacy_ever_paid_tier1_lifetime: 1,
    });
    const club = oldClub({
      id: 'jc-club-kuopio', name: 'Kuopio Kickers', city: 'Kuopio', country: 'Finland',
      accountId, listedAs: 'Vilhelmina Koskelainen',
    });
    const outbox = rowPin('outbox_emails', '1 = 1');
    const outboxBefore = snapshotIds(db, outbox);

    const p = await join({ given: 'Vilhelmina', family: 'Koskelainen', typedEmail: '  Mina@OLD.Example.com ' });
    const cards = await giveDetails(p, { city: 'Tampere', born: ['17', '3', '1979'] });
    expect(accountsOffered(cards)).toEqual([accountId]);
    expect(cards.html).toContain('Vilhelmina Koskelainen');
    expect(cards.html.toLowerCase()).not.toContain('@old.example.com');
    await claimAccount(p, cards, accountId);

    await p.browser.submit(theForm(await p.browser.visit(CLUB_STEP), '/logout'));
    expect(p.browser.hasSession()).toBe(false);
    // The link did its job once; opening it again signs nobody in.
    expect((await p.browser.visit(p.mailedLink)).status).toBe(200);
    expect(p.browser.hasSession()).toBe(false);
    const resumed = await logIn(p);
    expect([resumed.status, resumed.path]).toEqual([200, CLUB_STEP]);
    expect(resumed.html).toContain('Kuopio Kickers');
    expectNothingShared(p, accountId);
    expect(accountHolder(accountId)).toBeNull();

    const done = await answerClub(p, resumed, club.card, 'active');
    expect([done.status, done.path]).toEqual([200, COMPLETE]);

    expect(memberRow(p.id)).toMatchObject({
      legacy_member_id: accountId, historical_person_id: null,
      city: 'Tampere', country: 'Finland', birth_date: '1979-03-17', first_competition_year: 1996,
    });
    expect(theOnlyRow<Record<string, unknown>>(
      db, rowPin('legacy_members', 'claimed_by_member_id = ? AND claimed_at IS NOT NULL', [p.id], 'legacy_member_id'),
    ).legacy_member_id).toBe(accountId);
    expect(grantsTo(p.id)).toEqual(claimGrant('tier1'));
    expect(clubsOf(p.id)).toEqual([{ club_id: club.clubId, is_current: 1, is_primary: 1, source: 'legacy_claim' }]);
    expect(count('active_player_grants', 'member_id = ?', p.id)).toBe(0);

    const ledger = expectBecameMember(p, ['mina', 'old.example.com', '1979-03-17', 'koskelainen']);
    const claims = claimsIn(ledger);
    expect(claims.map((r) => r.action_type)).toEqual(['claim.legacy_account']);
    const meta = JSON.parse(claims[0].metadata_json) as { evidence_strength: string; evidence: Record<string, unknown> };
    expect(meta.evidence_strength).toBe('currently_controls_modern_email_matching_legacy');
    expect(meta.evidence).toMatchObject({
      account_id: accountId, corroborated: true, confidence: 'high',
      dob_comparison: 'identical', dob_changes_during_onboarding: 0,
    });
    const reachedBy = (meta.evidence.hits as Array<{ key: string; slot?: unknown }>);
    expect(reachedBy.map((h) => h.key).sort()).toEqual(['email', 'name', 'surname_dob']);
    expect(String(reachedBy.find((h) => h.key === 'email')!.slot), 'the second old address').toMatch(/2/);

    const mailed = rowsAddedSince<{ recipient_email: string }>(db, outbox, outboxBefore);
    expect(mailed.map((m) => m.recipient_email.toLowerCase())).toEqual([p.email]);
    expect(mailTo(p.email)).toHaveLength(1);

    // The club has one member, them: listed once and counted once.
    expect({ names: await rosterAt(club.path), count: await countListed('finland', club.clubId) })
      .toEqual({ names: ['Vilhelmina Koskelainen'], count: '1' });
  });

  // Defect caught: an old account whose only standing is an honor grants no
  // tier or loses the honor, or the year the member typed is overwritten.
  it('carries an honor and its tier over, and keeps the first year the player typed', async () => {
    const accountId = insertLegacyMember(db, {
      legacy_member_id: 'JC-1002', real_name: 'Torsten Lindqvarn', legacy_email: 'torsten@old.example.com',
      is_hof: 1, first_competition_year: 2003,
    });
    const p = await join({ given: 'Torsten', family: 'Lindqvarn', typedEmail: 'torsten@old.example.com' });
    const cards = await giveDetails(p, { city: 'Turku', born: ['4', '9', '1971'], firstYear: '1999' });
    const clubStep = await claimAccount(p, cards, accountId);
    expect(memberRow(p.id).is_hof).toBe(0);
    await finishWithoutAClub(p, clubStep);

    expect(memberRow(p.id)).toMatchObject({ legacy_member_id: accountId, is_hof: 1, first_competition_year: 1999 });
    expect(grantsTo(p.id)).toEqual(claimGrant('tier2'));
    expect(claimsIn(expectBecameMember(p, ['1971-09-04', 'lindqvarn']))).toHaveLength(1);
    expect(clubsOf(p.id)).toEqual([]);
  });

  // Defect caught: a new player with no history is shown to others before they
  // are a member, is still hidden after, is given standing or a club nobody
  // granted, or is sent back into sign-up when they next log in.
  it('makes a newcomer an ordinary member others can find, only once they finish', async () => {
    const p = await join({ given: 'Oona', family: 'Tervaskanto', typedEmail: 'oona@new.example.com' });
    const claimStep = await giveDetails(p, { city: 'Oulu', born: ['21', '11', '1998'] });
    expect(accountsOffered(claimStep)).toEqual([]);
    const clubStep = await p.browser.submit(
      theForm(claimStep, `${CLAIM_STEP}/continue-without-linking`), { no_link_answer: 'never_had_one' },
    );
    expect([clubStep.status, clubStep.path]).toEqual([200, CLUB_STEP]);

    const profile = `/members/${p.slug}`;
    expect(linksTo(await searchFor('Tervaskanto'), profile)).toBe(false);
    expect((await viewer().visit(profile)).status).toBe(404);
    expect((await p.browser.visit(profile)).path).toBe(CLUB_STEP);
    expectNothingShared(p);

    await finishWithoutAClub(p, clubStep);

    expect(linksTo(await searchFor('Tervaskanto'), profile)).toBe(true);
    const seen = await viewer().visit(profile);
    expect([seen.status, seen.path]).toEqual([200, profile]);
    expect(seen.html).toContain('Oona Tervaskanto');
    expect(memberRow(p.id)).toMatchObject({ legacy_member_id: null, historical_person_id: null });
    expect(tierOf(p.id)).toBe('tier0');
    expect(count('member_tier_grants', "member_id = ? AND new_tier_status <> 'tier0'", p.id)).toBe(0);
    expect(claimsIn(expectBecameMember(p, ['1998-11-21', 'tervaskanto']))).toEqual([]);
    expect(clubsOf(p.id)).toEqual([]);
    expect(count('active_player_grants', 'member_id = ?', p.id)).toBe(0);
    expect(count('outbox_emails', 'recipient_member_id = ? OR recipient_email = ?', p.id, p.email)).toBe(1);

    await p.browser.submit(theForm(await p.browser.visit(profile), '/logout'));
    expect(p.browser.hasSession()).toBe(false);
    const back = await logIn(p);
    expect(back.status).toBe(200);
    expect(p.browser.hasSession()).toBe(true);
    expect(back.path).not.toMatch(/^\/register/);
  });

  // Defect caught: other people see a returning player, their honor or their
  // clubs before they are a member or never do; a club they called dead lists
  // them; or a second person can still take, or is told who took, the record.
  it('shows a returning player, their honor and their live club to others only once they finish', async () => {
    const accountId = insertLegacyMember(db, {
      legacy_member_id: 'JC-3001', real_name: 'Ilka Marit Vantongeren', display_name: 'Ilka Marit Vantongeren',
      legacy_email: 'ilka@old.example.com', birth_date: '1968-05-23', is_hof: 1,
    });
    const recordId = insertHistoricalPerson(db, {
      person_id: 'jc-record-3001', person_name: 'Ilka Marit Vantongeren', legacy_member_id: accountId,
      country: 'Finland', hof_member: 1, hof_induction_year: 2004,
    });
    const listed = { accountId, recordId, listedAs: 'Ilka Marit Vantongeren' };
    const live = oldClub({ id: 'jc-club-oulu', name: 'Oulu Hackers', city: 'Oulu', country: 'Finland', ...listed });
    const dead = oldClub({ id: 'jc-club-lund', name: 'Lund Bagheads', city: 'Lund', country: 'Sweden', ...listed });
    for (const club of [live, dead]) {
      insertMemberClubAffiliation(db, insertMember(db, { real_name: 'Resident Player' }), club.clubId);
    }
    const clubsShow = async () => ({
      live: { names: (await rosterAt(live.path)).sort(), count: await countListed('finland', live.clubId) },
      dead: { names: (await rosterAt(dead.path)).sort(), count: await countListed('sweden', dead.clubId) },
    });
    const clubsBefore = await clubsShow();
    expect(clubsBefore.live.names).toContain('Resident Player');

    // The player goes by another first name than the record does, so any page
    // that names the holder can be told from one that names the record.
    const p = await join({ given: 'Ilona', family: 'Vantongeren', typedEmail: 'ilka@old.example.com' });
    const third = await join({ given: 'Ilka', family: 'Vantongeren', typedEmail: 'ilka-two@new.example.com' });
    const thirdCards = await giveDetails(third, { city: 'Espoo', born: ['23', '5', '1968'] });
    expect(accountsOffered(thirdCards)).toEqual([accountId]);
    const clubStep = await claimAccount(p, await giveDetails(p, { city: 'Oulu', born: ['23', '5', '1968'] }), accountId);
    expect(accountsOffered(await third.browser.visit(CLAIM_STEP)), 'a held claim hides nothing').toEqual([accountId]);

    // Answer whichever club is asked about first, leaving the other to finish on.
    const liveFirst = clubStep.html.includes(live.card);
    const [one, two] = liveFirst ? [live, dead] : [dead, live];
    const say = (c: typeof live) => (c === live ? 'active' as const : 'not_active' as const);
    const secondCard = await answerClub(p, clubStep, one.card, say(one));
    expect([secondCard.status, secondCard.path]).toEqual([200, CLUB_STEP]);

    const profile = `/members/${p.slug}`;
    const adminPage = `/admin/members/${p.id}`;
    const recordPage = `/history/${recordId}`;
    expect(linksTo(await searchFor('Vantongeren'), profile)).toBe(false);
    expect((await viewer().visit(profile)).status).toBe(404);
    expect((await admin().visit(adminPage)).status).toBe(404);
    expect(await clubsShow(), 'no club shows or counts them yet').toEqual(clubsBefore);
    const recordBefore = await viewer().visit(recordPage);
    expect([recordBefore.status, recordBefore.path]).toEqual([200, recordPage]);
    expect(recordBefore.html).toContain('Ilka Marit Vantongeren');
    expect(recordBefore.html).not.toContain('/claim');
    expectNothingShared(p, accountId);
    expect(recordHolders(recordId)).toEqual([]);

    let done = await answerClub(p, secondCard, two.card, say(two));
    if (done.path === CLUB_STEP) done = await finishWithoutAClub(p, done);
    expect([done.status, done.path]).toEqual([200, COMPLETE]);

    const found = await searchFor('Vantongeren');
    expect(linksTo(found, profile)).toBe(true);
    const result = found.html.slice(found.html.indexOf(`href="${profile}"`)).split('</div>')[0];
    expect(result).toContain('>HoF<');
    const seen = await viewer().visit(profile);
    expect([seen.status, seen.path]).toEqual([200, profile]);
    expect(seen.html).toContain('Hall of Fame');
    expect(seen.html).not.toContain('/claim');
    // One person is listed and counted once, in place of their old roster entry.
    expect(await clubsShow()).toEqual({
      live: { names: ['Ilona Vantongeren', 'Resident Player'], count: '2' },
      dead: { names: ['Resident Player'], count: '1' },
    });
    expect(clubsOf(p.id)).toEqual([{ club_id: live.clubId, is_current: 1, is_primary: 1, source: 'legacy_claim' }]);
    expect(count('club_leaders', 'member_id = ?', p.id)).toBe(0);
    expect(db.prepare(
      'SELECT club_id, activity_signal FROM club_viability_signals WHERE member_id = ? ORDER BY club_id',
    ).all(p.id)).toEqual([
      { club_id: dead.clubId, activity_signal: 'not_active' },
      { club_id: live.clubId, activity_signal: 'active' },
    ]);

    expect(memberRow(p.id)).toMatchObject({
      legacy_member_id: accountId, historical_person_id: recordId, is_hof: 1, hof_inducted_year: 2004,
    });
    expect(grantsTo(p.id)).toEqual(claimGrant('tier2'));
    expectBecameMember(p, ['ilka@old.example.com', '1968-05-23', 'vantongeren']);

    const record = await viewer().visit(recordPage);
    expect(record.status).toBe(200);
    expect(record.html).not.toContain('/claim');
    const adminSees = await admin().visit(adminPage);
    expect(adminSees.status).toBe(200);
    expect(adminSees.html).toContain(accountId);
    expect(adminSees.html).toContain('Ilka Marit Vantongeren');

    const now = await third.browser.visit(CLAIM_STEP);
    expect(accountsOffered(now)).toEqual([]);
    expect(now.html).not.toContain(`${recordPage}/claim`);
    expect(now.html, 'told the record is already claimed').toContain('Ilka Marit Vantongeren');
    expect(now.html).not.toContain('Ilona');
    expect(now.html).not.toContain(p.slug);
    // The card they still had open is refused and leaves them where they were.
    const stale = await third.browser.submit(theForm(thirdCards, `${CLAIM_STEP}/claim`, { accountId }));
    expect(stale.path).toMatch(new RegExp(`^${CLAIM_STEP}`));
    expect((await third.browser.visit(CLUB_STEP)).path).toBe(CLAIM_STEP);
    expect([accountHolder(accountId), recordHolders(recordId)]).toEqual([p.id, [p.id]]);
  });

  // Defect caught: claiming an old account also takes a competition record
  // nobody tied to it, so the record's real owner can no longer claim it, or
  // the member is left with no way to ask for the half they are missing.
  it('claims only the account when the record is not linked, leaving the record for its owner', async () => {
    const accountId = insertLegacyMember(db, {
      legacy_member_id: 'JC-4001', real_name: 'Runo Haavistola', legacy_email: 'runo@old.example.com',
      birth_date: '1983-08-14', legacy_ever_paid_tier2: 1,
    });
    const recordId = insertHistoricalPerson(db, {
      person_id: 'jc-record-4001', person_name: 'Runo Haavistola', country: 'Finland',
    });
    const confirmPage = `/history/${recordId}/claim`;

    const p = await join({ given: 'Runo', family: 'Haavistola', typedEmail: 'runo@old.example.com' });
    const cards = await giveDetails(p, { city: 'Lahti', born: ['14', '8', '1983'] });
    expect(linksTo(cards, confirmPage), 'the record is a card of its own').toBe(true);
    await finishWithoutAClub(p, await claimAccount(p, cards, accountId));

    expect(memberRow(p.id)).toMatchObject({ legacy_member_id: accountId, historical_person_id: null });
    expect(grantsTo(p.id)).toEqual(claimGrant('tier2'));
    expect(claimsIn(expectBecameMember(p, ['1983-08-14', 'haavistola'])).map((r) => r.action_type))
      .toEqual(['claim.legacy_account']);
    expect(recordHolders(recordId)).toEqual([]);

    const own = await p.browser.visit(`/members/${p.slug}`);
    expect(own.html).not.toContain(confirmPage);
    const ask = adminRequestOn(own);
    expect(ask, 'the profile offers a request to an administrator').toBeDefined();
    const requestPage = await p.browser.visit(ask!);
    const openItems = rowPin('work_queue_items', '1 = 1');
    const itemsBefore = snapshotIds(db, openItems);
    const asked = await p.browser.submit(theForm(requestPage, `/members/${p.slug}/contact-admin`), {
      message: 'The competition record under my name is mine too.',
    });
    expect(asked.status).toBe(200);
    const [item] = rowsAddedSince<{ id: string }>(db, openItems, itemsBefore);
    const review = await admin().visit(`/admin/work-queue/${item.id}`);
    expect(review.status).toBe(200);
    // The first evidence list is what the member already tried.
    const tried = review.html.match(/<ul class="claim-evidence-list">([\s\S]*?)<\/ul>/)?.[1] ?? '';
    const attempts = [...tried.matchAll(/<li class="claim-evidence-item">([\s\S]*?)<\/li>/g)].map((a) => a[1]);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toContain('Runo Haavistola');

    // Someone else of the same name, with no old account, owns the record.
    const owner = await join({ given: 'Runo', family: 'Haavistola', typedEmail: 'other-runo@new.example.com' });
    const theirCards = await giveDetails(owner, { city: 'Vaasa', born: ['2', '2', '1990'] });
    expect(accountsOffered(theirCards)).toEqual([]);
    expect(linksTo(theirCards, confirmPage)).toBe(true);
    const confirm = await owner.browser.visit(confirmPage);
    const clubStep = await owner.browser.submit(theForm(confirm, `${confirmPage}/confirm`));
    expect([clubStep.status, clubStep.path]).toEqual([200, CLUB_STEP]);
    expectNothingShared(owner);
    expect(recordHolders(recordId)).toEqual([]);
    await finishWithoutAClub(owner, clubStep);

    expect(memberRow(owner.id)).toMatchObject({ legacy_member_id: null, historical_person_id: recordId });
    expect([recordHolders(recordId), accountHolder(accountId)]).toEqual([[owner.id], p.id]);
    expect(tierOf(owner.id)).toBe('tier0');
    const theirs = claimsIn(expectBecameMember(owner, ['1990-02-02', 'haavistola']));
    expect(theirs.map((r) => r.action_type)).toEqual(['claim.historical_person']);
    expect((JSON.parse(theirs[0].metadata_json) as { evidence_strength: string }).evidence_strength)
      .toBe('declared_anchor_only');
  });

  // Defect caught: someone who gives up part way through keeps an old account
  // locked, or leaves a trace of their claim, or can never register again.
  it('frees everything when a person walks away and their unfinished account is cleaned up', async () => {
    const accountId = insertLegacyMember(db, {
      legacy_member_id: 'JC-5001', real_name: 'Saima Rautavuori', legacy_email: 'saima@old.example.com',
      birth_date: '1977-10-09', legacy_ever_paid_tier1_lifetime: 1,
    });
    const recordId = insertHistoricalPerson(db, {
      person_id: 'jc-record-5001', person_name: 'Saima Rautavuori', legacy_member_id: accountId, country: 'Finland',
    });
    const leaver = await join({ given: 'Saima', family: 'Rautavuori', typedEmail: 'saima@old.example.com' });
    await claimAccount(leaver, await giveDetails(leaver, { city: 'Kotka', born: ['9', '10', '1977'] }), accountId);

    const cleanUpAfter = async (days: number) => {
      const run = await runJob('SYS_Delete_Unfinished_Accounts', { now: new Date(Date.now() + days * DAY_MS) });
      expect(run.status).toBe('ran');
    };
    await cleanUpAfter(89);
    expect(count('members', 'id = ?', leaver.id), 'kept for the full ninety days').toBe(1);
    expect(count('member_onboarding_tasks', 'member_id = ?', leaver.id)).toBe(3);
    await cleanUpAfter(91);

    expect(count('members', 'id = ?', leaver.id)).toBe(0);
    expect(count('member_onboarding_tasks', 'member_id = ?', leaver.id)).toBe(0);
    expect(count('members', 'id IN (?, ?)', VIEWER.id, ADMIN.id), 'members are never cleaned up').toBe(2);
    expect(accountHolder(accountId)).toBeNull();
    expect(recordHolders(recordId)).toEqual([]);
    expect(grantsTo(leaver.id)).toEqual([]);
    expect(auditAbout(leaver.id)).toEqual([]);

    const next = await join({ given: 'Saima', family: 'Rautavuori', typedEmail: 'saima-now@new.example.com' });
    const cards = await giveDetails(next, { city: 'Kotka', born: ['9', '10', '1977'] });
    expect(accountsOffered(cards)).toEqual([accountId]);
    await finishWithoutAClub(next, await claimAccount(next, cards, accountId));
    expect(memberRow(next.id)).toMatchObject({ legacy_member_id: accountId, historical_person_id: recordId });
    expect([accountHolder(accountId), recordHolders(recordId)]).toEqual([next.id, [next.id]]);
    expect(grantsTo(next.id)).toEqual(claimGrant('tier1'));

    // The same address starts over: joining mails a new link and opens step one.
    const again = await join({ given: 'Saima', family: 'Rautavuori', typedEmail: 'saima@old.example.com' });
    expect(again.id).not.toBe(leaver.id);
    expect(mailTo('saima@old.example.com')).toHaveLength(2);
  });

  // Defect caught: two people claim one old account and both get its tier or
  // club, or the one who came second is stuck, or is never told that the claim
  // was not applied and where to take it.
  it('gives a contested account to whoever finishes first, and tells the other', async () => {
    const accountId = insertLegacyMember(db, {
      legacy_member_id: 'JC-6001', real_name: 'Aaro Pihlajasalo', legacy_email: 'aaro@old.example.com',
      birth_date: '1981-12-05', legacy_ever_paid_tier1_lifetime: 1,
    });
    const club = oldClub({
      id: 'jc-club-pori', name: 'Pori Shredders', city: 'Pori', country: 'Finland',
      accountId, listedAs: 'Aaro Pihlajasalo',
    });
    const first = await join({ given: 'Aaro', family: 'Pihlajasalo', typedEmail: 'aaro@old.example.com' });
    const second = await join({ given: 'Aaro', family: 'Pihlajasalo', typedEmail: 'aaro-two@new.example.com' });
    const born: [string, string, string] = ['5', '12', '1981'];
    const firstClubs = await claimAccount(first, await giveDetails(first, { city: 'Pori', born }), accountId);
    const secondClubs = await claimAccount(second, await giveDetails(second, { city: 'Rauma', born }), accountId);

    const won = await answerClub(first, firstClubs, club.card, 'active');
    expect([won.status, won.path]).toEqual([200, COMPLETE]);
    expect(won.html).not.toContain('class="form-notice"');

    // The second person still has the club question open and answers it.
    let lost = await answerClub(second, secondClubs, club.card, 'active');
    if (lost.path !== COMPLETE) lost = await finishWithoutAClub(second, await second.browser.visit(CLUB_STEP));
    expect([lost.status, lost.path]).toEqual([200, COMPLETE]);
    const notices = [...lost.html.matchAll(/class="form-notice"[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(notices).toHaveLength(1);

    expect(accountHolder(accountId)).toBe(first.id);
    expect(memberRow(first.id).legacy_member_id).toBe(accountId);
    expect(memberRow(second.id)).toMatchObject({ legacy_member_id: null, historical_person_id: null });
    expect([grantsTo(first.id), tierOf(second.id)]).toEqual([claimGrant('tier1'), 'tier0']);
    expect(count('member_tier_grants', "member_id = ? AND reason_code = 'legacy.claim_tier_grant'", second.id)).toBe(0);
    expect(clubsOf(first.id)).toHaveLength(1);
    expect(clubsOf(second.id)).toEqual([]);
    expect(claimsIn(expectBecameMember(first, ['1981-12-05', 'pihlajasalo']))).toHaveLength(1);
    expect(claimsIn(expectBecameMember(second, ['1981-12-05', 'pihlajasalo']))).toEqual([]);

    const profile = `/members/${second.slug}`;
    expect(linksTo(await searchFor('Pihlajasalo'), profile)).toBe(true);
    const own = await second.browser.visit(profile);
    expect([own.status, own.path]).toEqual([200, profile]);
    expect(own.html, 'told once').not.toContain(notices[0]);
    expect(adminRequestOn(own), 'somewhere to take it').toContain(profile);
  });

  // Defect caught: a player whose competition record was imported under a
  // misspelled surname is still not offered it once an administrator has put
  // the name right, or the correction itself hands the record to a namesake.
  it('offers a record to its owner once an administrator has corrected its name', async () => {
    const recordId = insertHistoricalPerson(db, {
      person_id: 'jc-record-7001', person_name: 'Tuulikki Salmnen', country: 'Finland',
    });
    const claimPage = `/history/${recordId}/claim`;
    const early = await join({ given: 'Tuulikki', family: 'Salminen', typedEmail: 'tuulikki-early@new.example.com' });
    const earlyCards = await giveDetails(early, { city: 'Oulu', born: ['3', '4', '1991'] });
    expect(linksTo(earlyCards, claimPage), 'nothing of theirs matches the misspelling').toBe(false);
    await finishWithoutAClub(early, await neverHadAnAccount(early, earlyCards));

    const correction = `/admin/historical-records/${recordId}/correction`;
    const keeper = admin();
    expect(linksTo(await recordsFound(keeper, 'Salmnen'), correction)).toBe(true);
    const preview = await keeper.submit(theForm(await keeper.visit(correction), correction), { name: 'Tuulikki Salminen' });
    const nameOnFile = () => (db.prepare('SELECT person_name AS n FROM historical_persons WHERE person_id = ?')
      .get(recordId) as { n: string }).n;
    expect(nameOnFile()).toBe('Tuulikki Salmnen');
    expect((await keeper.submit(theForm(preview, `${correction}/confirm`))).status).toBe(200);
    expect(nameOnFile()).toBe('Tuulikki Salminen');
    expect(recordHolders(recordId), 'a correction links nobody').toEqual([]);

    const owner = await join({ given: 'Tuulikki', family: 'Salminen', typedEmail: 'tuulikki@new.example.com' });
    const cards = await giveDetails(owner, { city: 'Turku', born: ['21', '6', '1975'] });
    expect(linksTo(cards, claimPage)).toBe(true);
    expect(cards.html).not.toContain('Salmnen');
    const confirm = await owner.browser.visit(claimPage);
    expect(confirm.html).toContain('Tuulikki Salminen');
    const clubStep = await owner.browser.submit(theForm(confirm, `${claimPage}/confirm`));
    expect([clubStep.status, clubStep.path]).toEqual([200, CLUB_STEP]);
    expect(recordHolders(recordId)).toEqual([]);
    await finishWithoutAClub(owner, clubStep);

    expect(recordHolders(recordId)).toEqual([owner.id]);
    expect(claimsIn(expectBecameMember(owner, ['1975-06-21', 'salminen'])).map((r) => r.action_type))
      .toEqual(['claim.historical_person']);
  });

  // Defect caught: someone who shares a name with a player who has died is
  // offered that player's record as their own.
  it('stops offering a record once an administrator has marked it deceased', async () => {
    const recordId = insertHistoricalPerson(db, {
      person_id: 'jc-record-8001', person_name: 'Urho Vainikkala', country: 'Finland',
    });
    const claimPage = `/history/${recordId}/claim`;
    const namesake = await join({ given: 'Urho', family: 'Vainikkala', typedEmail: 'urho@new.example.com' });
    const cards = await giveDetails(namesake, { city: 'Espoo', born: ['8', '11', '1988'] });
    expect(linksTo(cards, claimPage), 'offered while it is unmarked').toBe(true);

    const marking = `/admin/historical-records/${recordId}/deceased`;
    const keeper = admin();
    const confirm = await keeper.submit(theForm(await recordsFound(keeper, 'Vainikkala'), marking));
    expect(confirm.html).toContain('Urho Vainikkala');
    const isMarked = () => (db.prepare('SELECT is_deceased AS d FROM historical_persons WHERE person_id = ?')
      .get(recordId) as { d: number }).d;
    expect(isMarked(), 'nothing is written before the confirmation').toBe(0);
    expect((await keeper.submit(theForm(confirm, `${marking}/confirm`))).status).toBe(200);
    expect(isMarked()).toBe(1);

    const now = await namesake.browser.visit(CLAIM_STEP);
    expect([now.status, now.path]).toEqual([200, CLAIM_STEP]);
    expect(linksTo(now, claimPage)).toBe(false);
    expect(formsOn((await namesake.browser.visit(claimPage)).html).map((f) => f.action))
      .not.toContain(`${claimPage}/confirm`);
    await finishWithoutAClub(namesake, await neverHadAnAccount(namesake, now));
    expect(recordHolders(recordId)).toEqual([]);
  });
});
