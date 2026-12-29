/**
 * What is waiting on a member when they log in. Two seeded people act on what
 * their own profile asks of them, through its links and forms, until nothing is
 * left; and the notice about a member's Active Player status comes and goes on
 * the right days.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { Browser, theForm, type Page } from '../fixtures/formBrowser';
import { pay, startUpgrade, usePaymentSite, waitingItems, type Person } from '../fixtures/paymentJourney';
import { follow, linksOn, sendWithFile, tick } from '../fixtures/eventJourney';
import { insertActivePlayerGrant } from '../fixtures/factories';
import { dateOnly, isoDaysFromNow } from '../fixtures/clock';

const site = usePaymentSite('7785');
// The seeded people are offered on development only.
process.env.FOOTBAG_ENV = 'development';

let password: string;

beforeAll(async () => {
  ({ TEST_PERSONA_SEED_PASSWORD_LITERAL: password } = await import('../../src/testkit/personaSecrets'));
  const refreshed = await request(site.app).post('/dev/personas/refresh');
  expect([refreshed.status, refreshed.headers.location]).toEqual([302, '/dev/personas']);
}, 120_000);

function seeded(slug: string): Person {
  const row = site.db.prepare('SELECT id, display_name AS name, login_email AS email FROM members WHERE slug = ?')
    .get(slug) as { id: string; name: string; email: string };
  return { ...row, slug, password };
}

/** Log in on the log-in page. A member lands on their own profile. */
async function logInToDashboard(who: Person): Promise<{ browser: Browser; page: Page }> {
  const browser = new Browser(site.app);
  const page = await site.tryToLogIn(browser, who);
  expect([page.status, page.path]).toEqual([200, `/members/${who.slug}`]);
  return { browser, page };
}

/** Where the notices across the top of another page lead, the administrators' own left out. */
async function bannerLinks(browser: Browser): Promise<string[]> {
  const page = await browser.visit('/clubs');
  expect(page.status).toBe(200);
  return bannersOn(page);
}
const bannersOn = (page: Page): string[] => page.html.split('<div class="flash-banner flash-action" role="status">')
  .slice(1).flatMap((part) => linksOn({ html: part.split('</div>')[0] } as Page));

describe('an organizer who owes results for two events', () => {
  // Defect caught: an organizer logs in and is not told what they owe, or finds
  // the overdue event below the one that can wait; the notice follows them round
  // the site when nothing is pressing, or is missing when something is; or an
  // item stays after they have done what it asks.
  it('sees both, the overdue one first, and each goes once it is dealt with', async () => {
    const rhea = seeded('eo_results_owed');
    const { browser, page } = await logInToDashboard(rhea);
    const [overdue, canWait, ...more] = waitingItems(page);
    expect(more).toEqual([]);
    expect([overdue.urgent, canWait.urgent]).toEqual([true, false]);
    expect(overdue.text).toContain('Mile High Footbag Classic');
    expect(canWait.text).toContain('Fort Collins Footbag Jam');
    const upload = overdue.links.find((l) => l.endsWith('/results'))!;
    const announce = `/members/${rhea.slug}/announce`;
    expect(overdue.links).toEqual([upload, announce]);
    const jam = canWait.links.find((l) => l.endsWith('/results'))!.replace(/\/results$/, '');
    expect(canWait.links).toEqual([`${jam}/results`, `${jam}/not-held`]);
    expect(bannersOn(page), 'no notice on the page it would lead to').toEqual([]);
    expect(await bannerLinks(browser)).toEqual([`/members/${rhea.slug}`]);

    // The results go up from the item's own link, and the summary is still owed.
    const form = theForm(await follow(browser, page, upload), `${upload}/preview`);
    const preview = await sendWithFile(browser, form, {}, [
      'competition,place,player,partner,score', 'Open Singles Footbag Net,1,Nils Netkicker,,',
    ].join('\n'));
    // Nils never registered, so the organizer is asked to accept the name first.
    let decide = theForm(preview, upload);
    for (const box of decide.fields.filter((f) => f.type === 'checkbox')) decide = tick(decide, box.name, box.value);
    const accepted = theForm(await sendWithFile(browser, decide, { step: 'check' }), upload);
    const published = await sendWithFile(browser, accepted, { step: 'commit' });
    expect(published.status).toBe(200);
    const afterResults = await site.profile(browser, rhea);
    expect(waitingItems(afterResults).map((i) => [i.urgent, i.links])).toEqual([
      [true, [announce]], [false, canWait.links],
    ]);

    const summary = theForm(await follow(browser, afterResults, announce), announce);
    const classic = summary.fields.find((f) => f.name === 'summaryEventId')!.offered.filter((v) => v !== '');
    expect(classic, 'the one event that owes a summary').toHaveLength(1);
    const raised = site.watchWork();
    const sent = await browser.submit(summary, {
      subject: 'Two days of net in Denver', bodyText: 'Nils won the singles.', publishList: '1',
      summaryEventId: classic[0], agree: '1',
    });
    expect(sent.status).toBe(200);
    // A volunteer administrator reads every announcement before it goes out.
    const [{ id: itemId }, ...otherWork] = raised();
    expect(otherWork).toEqual([]);
    const administrator = seeded('admin_t2');
    const { browser: reviewer } = await logInToDashboard(administrator);
    const approve = `/admin/work-queue/${itemId}/announcement/approve`;
    expect((await reviewer.submit(theForm(await reviewer.visit(`/admin/work-queue/${itemId}`), approve))).status).toBe(200);

    const onlyTheJam = await site.profile(browser, rhea);
    expect(waitingItems(onlyTheJam).map((i) => [i.urgent, i.links])).toEqual([[false, canWait.links]]);
    expect(await bannerLinks(browser), 'nothing pressing is left').toEqual([]);

    const notHeld = `${jam}/not-held`;
    const recorded = await browser.submit(theForm(await follow(browser, onlyTheJam, notHeld), notHeld));
    expect(recorded.status).toBe(200);
    const clear = await site.profile(browser, rhea);
    expect([waitingItems(clear), clear.html.includes('member-action-list')]).toEqual([[], false]);
  });
});

describe('a lapsed Active Player', () => {
  // Defect caught: a member who has lost their benefits is not told, or buys
  // Tier 1 to get them back and goes on being told that something is wrong.
  it('buys Tier 1 from their profile, and is asked for nothing more', async () => {
    const xavier = seeded('ap_expired');
    const { browser, page } = await logInToDashboard(xavier);
    expect(waitingItems(page).map((i) => i.urgent)).toEqual([true]);
    expect(await bannerLinks(browser)).toEqual([`/members/${xavier.slug}`]);

    const news = site.watch(xavier);
    expect((await pay(browser, await startUpgrade(browser, xavier, 'tier1'))).path).toBe('/payments/success');
    expect(news().payments.map((p) => [p.status, p.purchased_tier_status])).toEqual([['succeeded', 'tier1']]);
    const tier = site.db.prepare('SELECT tier_status AS t FROM member_tier_current WHERE member_id = ?').get(xavier.id);
    expect(tier).toEqual({ t: 'tier1' });

    const after = await site.profile(browser, xavier);
    expect([after.status, waitingItems(after), after.html.includes('member-action-list')]).toEqual([200, [], false]);
    expect(await bannerLinks(browser)).toEqual([]);
  });
});

describe('the Active Player notice', () => {
  // Defect caught: the notice comes a day early or late, presses a member whose
  // status still stands, or stays or goes a day off the thirty after it ran out.
  it('starts thirty days before the status runs out and ends thirty days after', async () => {
    vi.setSystemTime(Date.parse(`${dateOnly(Date.now())}T12:00:00.000Z`));
    const holding = async (slug: string, daysToGo: number) => {
      const who = await site.member(slug);
      insertActivePlayerGrant(site.db, {
        member_id: who.id, new_active_player_expires_at: isoDaysFromNow(daysToGo), reason_code: 'official_event_attendance',
      });
      return who;
    };
    const people = {
      'the day before the first reminder': await holding('ap_thirty_one', 31),
      'on the day of the first reminder': await holding('ap_thirty', 30),
      'thirty days after it ran out': await holding('ap_gone_thirty', -30),
      'thirty-one days after it ran out': await holding('ap_gone_thirty_one', -31),
    };
    await site.runJob('SYS_Check_Active_Player_Expiry');

    const seen: Record<string, { urgent: boolean[]; banner: boolean }> = {};
    for (const [day, who] of Object.entries(people)) {
      const { browser, page } = await logInToDashboard(who);
      seen[day] = { urgent: waitingItems(page).map((i) => i.urgent), banner: (await bannerLinks(browser)).length > 0 };
    }
    expect(seen).toEqual({
      'the day before the first reminder': { urgent: [], banner: false },
      'on the day of the first reminder': { urgent: [false], banner: false },
      'thirty days after it ran out': { urgent: [true], banner: true },
      'thirty-one days after it ran out': { urgent: [], banner: false },
    });
  });
});
