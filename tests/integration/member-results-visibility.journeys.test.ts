/**
 * A member hides their competition results from their profile and later shows
 * them again. The setting is theirs, is made on the edit form, and reaches the
 * profile other people read and nothing else: what was published at an event
 * stays on the event's page and on the player's history page.
 */
import { describe, it, expect } from 'vitest';
import { Browser, type Page } from '../fixtures/formBrowser';
import { usePaymentSite, type Person } from '../fixtures/paymentJourney';
import { partOf, resultLinksOn, clear, tick } from '../fixtures/eventJourney';
import { editProfile } from '../fixtures/profileJourney';
import {
  insertDiscipline, insertEvent, insertHistoricalPerson, insertResultEntry, insertResultParticipant,
  insertResultsUpload, insertTag,
} from '../fixtures/factories';

const site = usePaymentSite('7782');

const EVENT = '/events/event_2019_quayside_open';

/** An event long over, with one published result for each of these people. */
function publishResults(placed: { who: Person; recordId?: string }[], organizer: Person): void {
  const eventId = insertEvent(site.db, {
    title: 'Quayside Open', status: 'completed', start_date: '2019-06-01', end_date: '2019-06-02',
    hashtag_tag_id: insertTag(site.db, { tag_normalized: '#event_2019_quayside_open' }),
  });
  const upload = insertResultsUpload(site.db, eventId, organizer.id);
  const singles = insertDiscipline(site.db, eventId, { name: 'Open Singles Footbag Net' });
  placed.forEach(({ who, recordId }, i) => insertResultParticipant(
    site.db, insertResultEntry(site.db, eventId, upload, singles, { placement: i + 1 }), who.name,
    { member_id: who.id, historical_person_id: recordId ?? null },
  ));
}

const resultsOn = (page: Page, who: Person): boolean => {
  expect([page.status, page.path], `${who.slug}'s profile opens`).toEqual([200, `/members/${who.slug}`]);
  return resultLinksOn(page).includes(EVENT);
};

describe('a member hiding their results', () => {
  // Defect caught: hiding results does nothing for the people who read the
  // profile, also takes them from their owner or off the event's and the player's
  // own history page, cannot be undone, or leaves no trace of who changed it.
  it('takes them off the profile others read, keeps them everywhere else, and puts them back', async () => {
    const recordId = insertHistoricalPerson(site.db, { person_id: 'person-odd-hill', person_name: 'Odd Hill' });
    const ordinary = await site.member('odd_hill', { historical_person_id: recordId, birth_date: '1975-05-05' });
    const honoree = await site.member('hana_famer', { is_hof: 1, hof_inducted_year: 2005, birth_date: '1969-09-09' });
    const reader = await site.logIn(await site.member('curious_reader'));
    const visitor = new Browser(site.app);
    publishResults([{ who: ordinary, recordId }, { who: honoree }], ordinary);

    for (const who of [ordinary, honoree]) {
      const owner = await site.logIn(who);
      const profile = `/members/${who.slug}`;
      const othersSee = async () => {
        const seen = [resultsOn(await reader.visit(profile), who)];
        // Only an honoree's profile is open to someone who has not logged in.
        if (who === honoree) seen.push(resultsOn(await visitor.visit(profile), who));
        return [...new Set(seen)];
      };
      const publishedStill = async () => {
        for (const browser of [reader, visitor]) {
          const page = await browser.visit(EVENT);
          expect(partOf(page, 'results', 'no-such-part'), 'the event page').toContain(who.name);
        }
        if (who === ordinary) expect(resultLinksOn(await visitor.visit(`/history/${recordId}`))).toContain(EVENT);
      };
      const news = site.watch(who);
      const logged = () => news().audit.map((r) => [r.action_type, r.actor_member_id]);

      expect(await othersSee(), `${who.slug} before`).toEqual([true]);
      await publishedStill();

      const hidden = await editProfile(owner, who, (form) => clear(form, 'showCompetitiveResults', '1'));
      expect(logged()).toEqual([['member.profile_updated', who.id]]);
      expect(resultsOn(hidden, who), `${who.slug} still sees their own`).toBe(true);
      expect(await othersSee(), `${who.slug} hidden`).toEqual([false]);
      await publishedStill();

      await editProfile(owner, who, (form) => tick(form, 'showCompetitiveResults', '1'));
      expect(logged()).toEqual([['member.profile_updated', who.id]]);
      expect(await othersSee(), `${who.slug} shown again`).toEqual([true]);
    }
  });
});
