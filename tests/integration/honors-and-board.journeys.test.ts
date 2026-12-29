/**
 * Honors and board standing, followed whole: an administrator acts through the
 * honor forms, and after each step the case looks at what the member sees, what
 * a visitor and another member see, whether the Official IFPA Roster opens for
 * them, and what they were mailed. It ends in the member's history, where a
 * second administrator has to be able to tell who changed what, from which tier
 * to which, and why.
 */
import { describe, it, expect } from 'vitest';
import { usePaymentSite, tableRows, templatesOf, type AuditRow, type Person } from '../fixtures/paymentJourney';
import { Browser, decode, theForm, type Page } from '../fixtures/formBrowser';
import { insertActivePlayerGrant } from '../fixtures/factories';
import { DAY_MS, isoDaysFromNow, MINUTE_MS } from '../fixtures/clock';
import { rowPin, theOnlyRow } from '../fixtures/rowPinning';

const site = usePaymentSite('7861');

const HONORS = '/admin/honor-grants';
const ROSTER = '/ifpa/roster';

const text = (html: string): string => decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Choose a member in a form's picker: open its search box, search the name, press Choose. */
async function choosing(browser: Browser, path: string, action: string, who: Person): Promise<Page> {
  const pressing = (page: Page, kind: string) => {
    const form = theForm(page, action);
    const found = form.fields.filter((f) => f.name === 'pick' && f.value.startsWith(kind));
    expect(found, `one ${kind} control on ${action}`).toHaveLength(1);
    return { form, pick: found[0].value };
  };
  let page = await browser.visit(path);
  // A page's first picker is drawn open, with its search box showing.
  if (!theForm(page, action).fields.some((f) => f.name === 'pick_q')) {
    const closed = pressing(page, 'open:');
    page = await browser.submit(closed.form, { pick: closed.pick });
  }
  const open = pressing(page, 'search:');
  const hits = pressing(await browser.submit(open.form, { pick: open.pick, pick_q: who.name }), 'choose:');
  return browser.submit(hits.form, { pick: hits.pick });
}

/** Fill in a form on the honor page, then confirm on the review page it opens. */
async function reviewThenConfirm(
  admin: Browser, page: Page, action: string, answers: Record<string, string>, holding: Record<string, string> = {},
): Promise<void> {
  const review = await admin.submit(theForm(page, action, holding), answers);
  const done = await admin.submit(theForm(review, `${action}/confirm`));
  expect([done.status, done.path]).toEqual([200, HONORS]);
  // Each act falls in its own minute, so the history has one order.
  site.letPass(MINUTE_MS);
}

async function grantHallOfFame(admin: Browser, who: Person, year: string): Promise<void> {
  const page = await choosing(admin, HONORS, `${HONORS}/grant`, who);
  await reviewThenConfirm(admin, page, `${HONORS}/grant`, { honor: 'hof', induction_year: year });
}

/** What a profile says of the person: the honors beside the name, and the
 *  membership badges, which a page drawn for a visitor does not have. */
function standingOn(page: Page): { hof: boolean; board: boolean; badges: string[] } {
  const above = text(page.html.slice(page.html.indexOf('<h1'), page.html.indexOf('profile-avatar')));
  return {
    hof: /Hall of Fame/.test(above),
    board: /Board of Directors/.test(above),
    badges: [...page.html.matchAll(/<span class="badge badge-(?:tier|honor)">([\s\S]*?)<\/span>/g)].map((m) => text(m[1])),
  };
}
const NO_HONORS = { hof: false, board: false };

/** One entry of the history page: the act, who did it, its details and its reason. */
function historyOn(page: Page): { action: string; by: string; details: Record<string, string>; reason: string | null }[] {
  return page.html.split('<div class="card mb-2">').slice(1).map((card) => {
    const [meta, details = ''] = [...card.matchAll(/<p class="card-meta">([\s\S]*?)<\/p>/g)].map((m) => text(m[1]));
    return {
      action: text(card.match(/class="card-title">([^<]*)/)![1]),
      by: meta.match(/(?:admin|member|system): (.*?) &middot; on /)?.[1] ?? meta,
      details: Object.fromEntries(details.split(' ').map((d) => d.split('=') as [string, string])),
      reason: card.match(/<p>Reason: ([^<]*)<\/p>/)?.[1] ?? null,
    };
  });
}

const auditOf = (rows: AuditRow[], action: string): AuditRow => {
  const found = rows.filter((r) => r.action_type === action);
  expect(found, action).toHaveLength(1);
  return found[0];
};

describe('a member is honored, serves on the board and leaves it', () => {
  // Defects caught: an honoree or a director without the badge, the roster or
  // the email their standing brings; the honor lost with the board seat; and a
  // history in which nobody can tell which tier an act left the member at.
  it('follows each step on their profile, the roster and their mail, and leaves a history that reads both tiers', async () => {
    const acting = await site.administrator('ingrid_acting');
    const reading = await site.administrator('rolf_reading');
    const member = await site.member('petra_player');
    const other = await site.member('nils_neighbour');
    insertActivePlayerGrant(site.db, { member_id: member.id, new_active_player_expires_at: isoDaysFromNow(90) });

    const admin = await site.logIn(acting);
    const own = await site.logIn(member);
    const neighbour = await site.logIn(other);
    const visitor = new Browser(site.app);
    const news = site.watch(member);
    const profile = `/members/${member.slug}`;

    /** Everything the step is meant to change, read as each person. */
    const seen = async () => {
      const mine = await own.visit(profile);
      const theirs = await neighbour.visit(profile);
      const outside = await visitor.visit(profile);
      const roster = await own.visit(ROSTER);
      const onIt = tableRows(roster, 'Roster Members').filter((r) => r['Name'] === member.name);
      return {
        mine: standingOn(mine), theirs: standingOn(theirs), roster, onIt,
        visitor: outside.path === profile ? standingOn(outside) : outside.path,
      };
    };

    // Before: an Active Player at Tier 0, whose profile and roster are closed.
    const before = await seen();
    expect(before.mine).toMatchObject(NO_HONORS);
    expect(before.mine.badges).toEqual([expect.stringMatching(/^Tier 0/), expect.stringMatching(/^Active Player/)]);
    expect(before.visitor).toBe('/login');
    expect([before.roster.status, before.onIt]).toEqual([403, []]);

    await grantHallOfFame(admin, member, '2019');
    const honored = await seen();
    expect(honored.mine).toEqual({ hof: true, board: false, badges: [expect.stringMatching(/^Tier 2/)] });
    expect(honored.theirs).toEqual({ hof: true, board: false, badges: [expect.stringMatching(/^Tier 2/)] });
    expect(honored.visitor).toEqual({ hof: true, board: false, badges: [] });
    expect(honored.roster.status).toBe(200);
    expect(honored.onIt).toEqual([expect.objectContaining({
      Membership: expect.stringMatching(/^Tier 2/), Honors: expect.stringContaining('Hall of Fame'),
    })]);
    expect(templatesOf(news().mail)).toEqual(['honor_congratulation_hof']);

    await reviewThenConfirm(
      admin, await choosing(admin, HONORS, `${HONORS}/board/set`, member), `${HONORS}/board/set`,
      { reason: 'Elected at the annual meeting' },
    );
    const seated = await seen();
    expect(seated.mine).toEqual({ hof: true, board: true, badges: [expect.stringMatching(/^Tier 3/)] });
    expect(seated.theirs).toEqual({ hof: true, board: true, badges: [expect.stringMatching(/^Tier 3/)] });
    expect(seated.visitor).toEqual({ hof: true, board: true, badges: [] });
    expect(seated.roster.status).toBe(200);
    expect(seated.onIt).toEqual([expect.objectContaining({
      // The tier they return to is shown beside the one they hold.
      Membership: expect.stringMatching(/^Tier 3.*Tier 2/), Honors: expect.stringMatching(/Hall of Fame.*Board/),
    })]);
    const seatMail = news().mail;
    expect(templatesOf(seatMail)).toEqual(['tier_change_notice']);
    expect(seatMail.map((m) => m.body_text).join()).toMatch(/Tier 3[\s\S]*Elected at the annual meeting/);

    await reviewThenConfirm(
      admin, await admin.visit(HONORS), `${HONORS}/board/remove`,
      { reason: 'Term of office ended' }, { member_id: member.id },
    );
    const left = await seen();
    expect(left.mine).toEqual({ hof: true, board: false, badges: [expect.stringMatching(/^Tier 2/)] });
    expect(left.theirs).toEqual({ hof: true, board: false, badges: [expect.stringMatching(/^Tier 2/)] });
    expect(left.visitor).toEqual({ hof: true, board: false, badges: [] });
    expect(left.roster.status).toBe(200);
    expect(left.onIt).toEqual([expect.objectContaining({
      Membership: expect.not.stringContaining('Tier 3'), Honors: expect.not.stringContaining('Board'),
    })]);
    const leavingMail = news().mail;
    expect(templatesOf(leavingMail)).toEqual(['tier_change_notice']);
    expect(leavingMail.map((m) => m.body_text).join()).toMatch(/Tier 2[\s\S]*Term of office ended/);

    // A second administrator, looking into it later, from the member record.
    site.letPass(DAY_MS);
    const reader = await site.logIn(reading);
    const record = await reader.visit(`/admin/members/${member.id}`);
    const links = [...record.html.matchAll(/href="(\/admin\/audit-log\?[^"]*)"/g)].map((m) => decode(m[1]));
    expect(links, 'one history link on the member record').toHaveLength(1);
    const tierActs = historyOn(await reader.visit(links[0])).filter((e) => e.action.startsWith('tier.'));

    // ordering-is-the-contract: the history lists the newest change first.
    expect(tierActs).toEqual([
      {
        action: 'tier.governance_removed', by: acting.name, reason: 'Term of office ended',
        details: expect.objectContaining({ from: 'tier3', to: 'tier2' }),
      },
      {
        action: 'tier.governance_set', by: acting.name, reason: 'Elected at the annual meeting',
        details: expect.objectContaining({ from: 'tier2', to: 'tier3', new_underlying: 'tier2' }),
      },
      {
        action: 'tier.hof_grant', by: acting.name, reason: expect.stringContaining('2019'),
        details: expect.objectContaining({ from: 'tier0', to: 'tier2' }),
      },
    ]);
  });

  // Defect caught: a sitting director's honor recorded without the tier they
  // will now return to, or an administrator's removal recorded as leaving them
  // at the tier below the one the role keeps them at.
  it('records the tier under a director honored in office, and the tier an administrator keeps on leaving', async () => {
    const acting = await site.administrator('astrid_acting');
    const admin = await site.logIn(acting);
    const honored = await site.member('dora_director');
    const colleague = await site.member('karl_colleague');
    const honoredNews = site.watch(honored);
    const colleagueNews = site.watch(colleague);

    for (const who of [honored, colleague]) {
      await reviewThenConfirm(
        admin, await choosing(admin, HONORS, `${HONORS}/board/set`, who), `${HONORS}/board/set`, { reason: 'Appointed' },
      );
    }
    await grantHallOfFame(admin, honored, '2021');
    expect(JSON.parse(auditOf(honoredNews().audit, 'tier.hof_grant').metadata_json)).toMatchObject({
      from: 'tier3', to: 'tier3', from_underlying: 'tier1', to_underlying: 'tier2',
    });

    const roles = '/admin/admin-roles';
    const granting = await choosing(admin, roles, `${roles}/grant`, colleague);
    const review = await admin.submit(theForm(granting, `${roles}/grant`));
    await admin.submit(theForm(review, `${roles}/grant/confirm`));
    site.letPass(MINUTE_MS);
    await reviewThenConfirm(admin, await admin.visit(HONORS), `${HONORS}/board/remove`, {}, { member_id: colleague.id });

    const removal = auditOf(colleagueNews().audit, 'tier.governance_removed');
    expect(JSON.parse(removal.metadata_json)).toMatchObject({ from: 'tier3', to: 'tier2', revert_to: 'tier1' });
    const profile = await site.profile(await site.logIn(colleague), colleague);
    expect(standingOn(profile)).toMatchObject({ board: false, badges: [expect.stringMatching(/^Tier 2/)] });
  });
});

describe('an honor given by mistake', () => {
  // Defect caught: a badge that outlives its correction, a member stripped of a
  // tier along with it, or a removal nobody can account for.
  it('is taken back: the badge goes, the tier stays, and the reason and administrator are recorded', async () => {
    const acting = await site.administrator('maja_mistaken');
    const member = await site.member('ivo_innocent');
    const admin = await site.logIn(acting);
    const own = await site.logIn(member);
    const visitor = new Browser(site.app);
    const news = site.watch(member);
    const profile = `/members/${member.slug}`;
    const saved = () => theOnlyRow<{ is_hof: number; hof_inducted_year: number | null }>(
      site.db, rowPin('members', 'id = ?', [member.id]),
    );

    await grantHallOfFame(admin, member, '2020');
    expect(saved()).toMatchObject({ is_hof: 1, hof_inducted_year: 2020 });
    expect((await visitor.visit(profile)).path).toBe(profile);
    news();

    const page = await admin.visit(HONORS);
    const action = `${HONORS}/remove`;
    const mine = { member_id: member.id, honor: 'hof' };
    expect(theForm(page, action, mine).fields.find((f) => f.name === 'reason')?.required).toBe(true);
    await reviewThenConfirm(admin, page, action, { reason: 'Granted to the wrong namesake' }, mine);

    expect(saved()).toMatchObject({ is_hof: 0, hof_inducted_year: null });
    expect(standingOn(await own.visit(profile))).toEqual({ ...NO_HONORS, badges: [expect.stringMatching(/^Tier 2/)] });
    expect((await own.visit(ROSTER)).status).toBe(200);
    expect((await visitor.visit(profile)).path).toBe('/login');
    expect(auditOf(news().audit, 'tier.hof_grant_removed')).toMatchObject({
      actor_type: 'admin', actor_member_id: acting.id, reason_text: 'Granted to the wrong namesake',
    });
  });
});
