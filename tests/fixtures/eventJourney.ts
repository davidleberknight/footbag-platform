/**
 * What a whole event journey needs beyond the payment site: an event with its
 * competitions and organizers, a member finding it and entering it through the
 * forms the pages render, and an organizer reading the list, the export and the
 * check-in sheet, writing to everyone, and putting up the results.
 *
 * It works on the people, clock, provider, mail and jobs of `usePaymentSite`,
 * stood up here by `useEventSite`. Use it for a journey that crosses the event
 * page, the entry form, an organizer's page or a cancellation. A test of one
 * refusal on one route seeds its rows and posts to that route instead.
 *
 * Everything a person does goes through a rendered form or link: a box is ticked
 * only where the page offers it, a partner is found by name and chosen from the
 * results, and the results file goes through its preview. The database is read
 * to check what was saved.
 *
 * Usage:
 *   const site = useEventSite('7761', { startDaysAgo: 60 });
 *
 *   const cup = holdEvent(site, {
 *     title: 'Harbour Cup', organizers: [olga], startsInDays: 40, competitorFeeCents: 2500,
 *     competitions: { pairs: { name: 'Open Doubles Footbag Net', team_type: 'doubles' } },
 *   });
 *   await enterAndPay(await site.logIn(ada), cup, { enter: { pairs: { partner: ben } } });
 *   const desk = await openDesk(site, olga, cup);
 *   expect(await desk.everywhere()).toEqual({ list: ['Ada'], export: ['Ada'], checkIn: ['Ada'] });
 */
import { beforeEach, expect, vi } from 'vitest';
import request from './supertestWithOrigin';
import { decode, formsOn, theForm, type Browser, type Form, type Page } from './formBrowser';
import {
  pay, tableRows, usePaymentSite, type AuditRow, type Checkout, type MailRow, type Person,
} from './paymentJourney';
import { insertDiscipline, insertEvent, insertEventOrganizer, insertSystemConfig } from './factories';
import { DAY_MS, dateOnly } from './clock';
import { rowPin, rowsAddedSince, snapshotIds, theOnlyRow } from './rowPinning';

export type Site = ReturnType<typeof usePaymentSite>;

/** `usePaymentSite` for event journeys: each case starts at noon UTC of its day.
 *  Deadlines, reminders and results go by the calendar day, so a case started just
 *  before midnight would reach the next day a minute later and count one too few. */
export function useEventSite(port: string, opts: { startDaysAgo: number }): Site {
  const site = usePaymentSite(port, opts);
  beforeEach(() => { vi.setSystemTime(Date.parse(`${dateOnly(Date.now())}T12:00:00.000Z`)); });
  return site;
}
type CompetitionFacts = NonNullable<Parameters<typeof insertDiscipline>[2]> & { name: string };

export interface Competition { id: string; name: string }
export interface Happening<K extends string = string> {
  id: string; title: string;
  /** The event's own page, and its record in the administrators' area. */
  path: string; record: string;
  start: string; end: string;
  competitions: Record<K, Competition>;
}

export interface EntryChoices<K extends string = string> {
  /** Named only where the event takes both competitors and spectators. */
  as?: 'competitor' | 'attendee_supporter';
  /** The competitions entered. A doubles one names a partner, says the member is
   *  looking for one, or leaves the choice the form started with. */
  enter?: Partial<Record<K, { partner?: Person | 'looking'; amateur?: true }>>;
  tshirt?: string;
}

export interface Registration {
  id: string; status: string; registration_type: string; payment_id: string | null; tshirt_size: string | null;
  cancel_reason: string | null; canceled_at: string | null;
  paid_at_event_at: string | null; paid_at_event_marked_by_member_id: string | null;
}
export interface Entry { discipline_id: string; partner_member_id: string | null; enters_as_amateur: number }
export type LogRow = AuditRow & { occurred_at: string };

// ── The event ────────────────────────────────────────────────────────────────

/** A calendar day this many days after the journey's own today. */
export const dayFromNow = (days: number): string => dateOnly(Date.now() + days * DAY_MS);

/** An event taking registrations, as its organizers set it up. One with a fee is
 *  sanctioned, since only a sanctioned event takes money online. */
export function holdEvent<K extends string>(site: Site, o: {
  title: string; organizers: Person[]; startsInDays: number; closesInDays?: number;
  competitions: Record<K, CompetitionFacts>;
  competitorFeeCents?: number; spectatorFeeCents?: number; takesSpectators?: boolean; collectsTshirts?: boolean;
}): Happening<K> {
  const day = dayFromNow(o.startsInDays);
  const charges = o.competitorFeeCents !== undefined || o.spectatorFeeCents !== undefined;
  const id = insertEvent(site.db, {
    title: o.title, status: 'reg_open', start_date: day, end_date: day,
    registration_deadline: o.closesInDays === undefined ? null : dayFromNow(o.closesInDays),
    competitor_fee_cents: o.competitorFeeCents ?? null, attendee_fee_cents: o.spectatorFeeCents ?? null,
    ...(charges ? { payment_enabled: 1 as const, sanction_status: 'approved' } : {}),
    is_attendee_registration_open: o.takesSpectators ? 1 : 0,
    is_tshirt_size_collected: o.collectsTshirts ? 1 : 0,
  });
  for (const who of o.organizers) insertEventOrganizer(site.db, id, who.id);
  const competitions = Object.fromEntries((Object.entries(o.competitions) as [K, CompetitionFacts][])
    .map(([key, facts], i) => [key, {
      id: insertDiscipline(site.db, id, {
        discipline_category: 'net', team_type: 'singles', gender_eligibility: 'open', division_class: 'open',
        sort_order: i + 1, ...facts,
      }),
      name: facts.name,
    }])) as Record<K, Competition>;
  const { tag } = site.db.prepare(
    'SELECT t.tag_normalized AS tag FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?',
  ).get(id) as { tag: string };
  return { id, title: o.title, path: `/events/${tag.slice(1)}`, record: `/admin/events/${id}`, start: day, end: day, competitions };
}

export const statusOf = (site: Site, event: Happening): string =>
  (site.db.prepare('SELECT status FROM events WHERE id = ?').get(event.id) as { status: string }).status;

// Each switch is a later row of an append-only table. The rows are dated from a
// fixed day and never from the journey's clock, which starts again for each case.
let switches = 0;

/** Pause online payments, as the operator's switch does. Returns the way back. */
export function pausePayments(site: Site): () => void {
  const set = (value: '0' | '1') => insertSystemConfig(site.db, {
    config_key: 'payments_paused', value_json: value,
    effective_start_at: new Date(Date.UTC(2020, 0, 1) + (switches += 1) * 1000).toISOString(),
  });
  set('1');
  return () => { set('0'); };
}

// ── What is saved, mailed and logged ─────────────────────────────────────────

/** The person's one registration at the event. Fails when there is none, or two. */
export function registrationOf(site: Site, event: Happening, who: Person): Registration {
  return theOnlyRow<Registration>(site.db, rowPin('registrations', 'event_id = ? AND member_id = ?', [event.id, who.id]));
}

export function isUnregistered(site: Site, event: Happening, who: Person): boolean {
  return snapshotIds(site.db, rowPin('registrations', 'event_id = ? AND member_id = ?', [event.id, who.id])).size === 0;
}

/** What the person's registration enters, by competition: who the partner is and
 *  whether they enter as an Amateur. A competition not entered is absent. */
export function entriesOf<K extends string>(
  site: Site, event: Happening<K>, who: Person,
): Partial<Record<K, { partner: string | null; amateur: boolean }>> {
  const rows = site.db.prepare('SELECT * FROM registration_discipline_selections WHERE registration_id = ?')
    .all(registrationOf(site, event, who).id) as Entry[];
  const keyOf = (id: string) => (Object.keys(event.competitions) as K[]).find((k) => event.competitions[k].id === id);
  return Object.fromEntries(rows.map((r) => [
    keyOf(r.discipline_id), { partner: r.partner_member_id, amateur: r.enters_as_amateur === 1 },
  ])) as Partial<Record<K, { partner: string | null; amateur: boolean }>>;
}

/** Watch the event's log. Each call returns the rows added since the one before. */
export function watchLog(site: Site, event: Happening): () => LogRow[] {
  const pin = rowPin('audit_entries', "entity_type = 'event' AND entity_id = ?", [event.id]);
  let seen = snapshotIds(site.db, pin);
  return () => {
    const rows = rowsAddedSince<LogRow>(site.db, pin, seen);
    seen = snapshotIds(site.db, pin);
    return rows;
  };
}

/** The one row of a kind among these, with what it recorded beside it. */
export function theLogRow(rows: LogRow[], actionType: string): LogRow & { facts: Record<string, unknown> } {
  const found = rows.filter((r) => r.action_type === actionType);
  expect(found, `one ${actionType} row`).toHaveLength(1);
  return { ...found[0], facts: JSON.parse(found[0].metadata_json) as Record<string, unknown> };
}

/** The mails about this event among these. A person may hold others. */
export const about = (event: Happening, mail: MailRow[]): MailRow[] =>
  mail.filter((m) => `${m.subject}\n${m.body_text}`.includes(event.title));

/** The one mail about this event among these, written from this template. */
export function theMail(event: Happening, mail: MailRow[], template: string): MailRow & { body_text: string } {
  const found = about(event, mail).filter((m) => m.template_key === template);
  expect(found, `one ${template} about ${event.title}`).toHaveLength(1);
  return found[0] as MailRow & { body_text: string };
}

/** The line of a mail that names this competition. */
export function lineAbout(mail: { body_text: string }, competition: Competition): string {
  const lines = mail.body_text.split('\n').filter((l) => l.startsWith(competition.name));
  expect(lines, `one line about ${competition.name}`).toHaveLength(1);
  return lines[0];
}

// ── What a page offers ───────────────────────────────────────────────────────

export const linksOn = (page: Page): string[] =>
  [...page.html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => decode(m[1]));

/** Follow a link the page offers. */
export async function follow(browser: Browser, page: Page, href: string): Promise<Page> {
  expect(linksOn(page), `${page.path} links to ${href}`).toContain(href);
  const next = await browser.visit(href);
  expect(next.status, href).toBe(200);
  return next;
}

/** Whether any form on the page posts to this address. */
export const offersForm = (page: Page, action: string): boolean => formsOn(page.html).some((f) => f.action === action);

/** The part of a page between an element with this id and the next with that one. */
export function partOf(page: Page, id: string, until: string): string {
  const [, after] = page.html.split(`id="${id}"`);
  expect(after, `${page.path} has a part ${id}`).toBeDefined();
  return after.split(`id="${until}"`)[0];
}

/** The events a member's own profile lists as coming up, by address. */
export async function upcomingOn(site: Site, browser: Browser, who: Person): Promise<string[]> {
  const html = partOf(await site.profile(browser, who), 'upcoming-events', 'organized-events');
  return linksOn({ html } as Page).filter((h) => /^\/events\/event_\d/.test(h));
}

/** Where the table with this accessible name links. An event page also links its
 *  registrants, so a link in the results is looked for in their own table. */
export function linksInTable(page: Page, label: string): string[] {
  return linksOn({ html: page.html.split(`aria-label="${label}"`)[1]?.split('</table>')[0] ?? '' } as Page);
}

/** Where a member's profile links from their competition results. */
export const resultLinksOn = (profile: Page): string[] => linksInTable(profile, 'Competitive Results');

/** From the events page to the event's own page. */
export async function findEvent(browser: Browser, event: Happening): Promise<Page> {
  return follow(browser, await browser.visit('/events'), event.path);
}

// ── What a form is filled in with ────────────────────────────────────────────

/** The same form with some boxes ticked or cleared, each of which it must offer. */
export function setBoxes(form: Form, name: string, values: string[], on: boolean): Form {
  for (const value of values) {
    expect(form.fields.some((f) => f.type === 'checkbox' && f.name === name && f.value === value), `${form.action} offers ${name}=${value}`).toBe(true);
  }
  return { ...form, fields: form.fields.map((f) => (f.type === 'checkbox' && f.name === name && values.includes(f.value) ? { ...f, on } : f)) };
}
export const tick = (form: Form, name: string, ...values: string[]): Form => setBoxes(form, name, values, true);
export const clear = (form: Form, name: string, ...values: string[]): Form => setBoxes(form, name, values, false);

/** What a form holds under one name as it stands: the ticked, chosen or typed values. */
export const held = (form: Form, name: string): string[] =>
  form.fields.filter((f) => f.name === name && f.on).map((f) => f.value);

export const partnerField = (competition: Competition): string => `partner-${competition.id}`;

/** Who a form holds as the partner in this competition; '' for nobody. The form
 *  sends the competitions that take a partner and the partners in one order. */
export function partnerHeld(form: Form, competition: Competition): string {
  let within = false;
  for (const f of form.fields) {
    if (f.name === 'partner_division') within = f.value === competition.id;
    else if (within && f.name === 'partner') return f.value;
  }
  return '';
}

/** Find a member by name in a form's own search and choose them from what it
 *  finds. The form is drawn again at each step, and holds what was typed. */
export async function chooseMember(browser: Browser, form: Form, field: string, who: Person): Promise<Form> {
  let at = form;
  const offers = (value: string) => at.fields.some((f) => f.name === 'pick' && f.value === value);
  const press = async (value: string, typed: Record<string, string> = {}) => {
    const page = await browser.submit(at, { pick: value, ...typed });
    expect([page.status, page.path], `${value} draws the form again`).toEqual([200, form.action]);
    at = theForm(page, form.action);
  };
  if (!offers(`search:${field}`)) await press(offers(`change:${field}`) ? `change:${field}` : `open:${field}`);
  await press(`search:${field}`, { pick_q: who.name });
  await press(`choose:${field}:${who.id}`);
  return at;
}

/** The registration form with these choices made, ready to submit. */
export async function fillIn<K extends string>(
  browser: Browser, form: Form, event: Happening<K>, choices: EntryChoices<K>,
): Promise<Form> {
  let at = form;
  const chosen = Object.entries(choices.enter ?? {}) as [K, { partner?: Person | 'looking'; amateur?: true }][];
  for (const [key, entry] of chosen) {
    const { id } = event.competitions[key];
    at = tick(at, 'division', id);
    if (entry.amateur) at = tick(at, 'amateur', id);
    if (entry.partner === 'looking') at = tick(at, 'looking', id);
  }
  if (choices.as) {
    expect(at.fields.filter((f) => f.type === 'radio' && f.name === 'registration_type').map((f) => f.value)).toContain(choices.as);
    at = { ...at, fields: at.fields.map((f) => (f.name === 'registration_type' ? { ...f, on: f.value === choices.as } : f)) };
  }
  if (choices.tshirt) {
    expect(at.fields.find((f) => f.name === 'tshirt_size')?.offered).toContain(choices.tshirt);
    at = { ...at, fields: at.fields.map((f) => (f.name === 'tshirt_size' ? { ...f, value: choices.tshirt! } : f)) };
  }
  for (const [key, entry] of chosen) {
    if (entry.partner && entry.partner !== 'looking') {
      at = await chooseMember(browser, at, partnerField(event.competitions[key]), entry.partner);
    }
  }
  return at;
}

/** From the events page to the event's registration form. */
export async function openRegistration(browser: Browser, event: Happening): Promise<Form> {
  const href = `${event.path}/register`;
  return theForm(await follow(browser, await findEvent(browser, event), href), href);
}

/** Find the event and send its registration form with these choices. Returns
 *  where that led: the checkout, the event page, or the form again. */
export async function register<K extends string>(browser: Browser, event: Happening<K>, choices: EntryChoices<K>): Promise<Page> {
  return browser.submit(await fillIn(browser, await openRegistration(browser, event), event, choices));
}

/** The checkout a registration led to. */
export function checkoutOn(page: Page): Checkout {
  expect([page.status, page.path]).toEqual([200, expect.stringMatching(/^\/payments\/checkout\/cs_/)]);
  return { sessionId: page.path.split('/').pop()!, page };
}

/** Register for an event with a fee, and pay it. */
export async function enterAndPay<K extends string>(browser: Browser, event: Happening<K>, choices: EntryChoices<K>): Promise<Checkout> {
  const checkout = checkoutOn(await register(browser, event, choices));
  expect((await pay(browser, checkout)).path).toBe('/payments/success');
  return checkout;
}

// ── What an organizer does and reads ─────────────────────────────────────────

/** The cells of a CSV download, one record per row, keyed by its headings. */
function csvRecords(text: string): Record<string, string>[] {
  const rows = text.trim().split(/\r?\n/).map((line) =>
    [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1] ?? m[2] ?? '').replace(/""/g, '"')));
  const [head, ...body] = rows;
  return body.map((cells) => Object.fromEntries(head.map((h, i) => [h, cells[i] ?? ''])));
}

export class Desk {
  constructor(
    private readonly site: Site, readonly browser: Browser,
    private readonly organizer: Person, private readonly event: Happening,
  ) {}

  private isAtTheDesk = false;

  /** The event's management page. The organizer reaches it from their own
   *  profile, and after that has it open: the profile stops linking an event
   *  once it is canceled or its first results are up. */
  async manage(): Promise<Page> {
    const path = `${this.event.path}/manage`;
    if (!this.isAtTheDesk) {
      this.isAtTheDesk = true;
      return follow(this.browser, await this.site.profile(this.browser, this.organizer), path);
    }
    const page = await this.browser.visit(path);
    expect(page.status, path).toBe(200);
    return page;
  }

  async participants(): Promise<Page> {
    return follow(this.browser, await this.manage(), `${this.event.path}/participants`);
  }

  /** The participant export, as downloaded from the list. */
  async export(): Promise<Record<string, string>[]> {
    const file = await follow(this.browser, await this.participants(), `${this.event.path}/participants.csv`);
    expect(file.first.headers['content-type']).toMatch(/^text\/csv/);
    return csvRecords(file.html);
  }

  /** The names on the check-in sheet. The download is a drawn PDF, so it is
   *  fetched as a file and the names are read from the sheet it is drawn from. */
  async checkInNames(): Promise<string[]> {
    const file = await follow(this.browser, await this.participants(), `${this.event.path}/check-in-sheet`);
    expect(file.first.headers['content-type']).toBe('application/pdf');
    const { eventService } = await import('../../src/services/eventService');
    const table = eventService.getCheckInSheet(this.event.path.split('/').pop()!, this.organizer.id, undefined).document.blocks[0];
    expect(table.kind).toBe('table');
    return table.kind === 'table' ? table.rows.flatMap((r) => (r.kind === 'row' ? [String(r.cells[0])] : [])) : [];
  }

  /** Who stands in each place an organizer reads the participants, by name. */
  async everywhere(): Promise<{ list: string[]; export: string[]; checkIn: string[] }> {
    return {
      list: tableRows(await this.participants(), 'Participants').map((r) => r.Name).sort(),
      export: (await this.export()).map((r) => r.Name).sort(),
      checkIn: (await this.checkInNames()).sort(),
    };
  }

  /** Write to everyone confirmed, through the preview. */
  async emailEveryone(subject: string): Promise<void> {
    const action = `${this.event.path}/email`;
    const words = { subject, body_text: 'Please read the schedule on the event page.' };
    const form = theForm(await follow(this.browser, await this.participants(), action), action);
    const preview = theForm(await this.browser.submit(form, { ...words, step: 'preview' }), action);
    expect((await this.browser.submit(preview, { step: 'send' })).path).toBe(`${this.event.path}/participants`);
  }

  /** Open the page that cancels one person's registration, from the list. */
  async openCancellation(who: Person): Promise<{ page: Page; form: Form }> {
    const action = `${this.event.path}/registrations/${registrationOf(this.site, this.event, who).id}/cancel`;
    const page = await this.browser.submit(theForm(await this.participants(), action));
    expect([page.status, page.path]).toEqual([200, action]);
    return { page, form: theForm(page, action) };
  }

  /** Open the page that edits one person's entry, from the list. */
  async openEntry(who: Person): Promise<Form> {
    const action = `${this.event.path}/participants/${registrationOf(this.site, this.event, who).id}/edit`;
    return theForm(await follow(this.browser, await this.participants(), action), action);
  }

  /** The results page's upload form, sent with this file. Returns the preview. */
  async previewResults(rows: string[]): Promise<Page> {
    const page = await follow(this.browser, await this.manage(), `${this.event.path}/results`);
    const file = ['competition,place,player,partner,score', ...rows].join('\n');
    return sendWithFile(this.browser, theForm(page, `${this.event.path}/results/preview`), {}, file);
  }

  /** The form a results preview offers: its decisions, checked again or published. */
  previewForm(preview: Page): Form { return theForm(preview, `${this.event.path}/results`); }

  /** Upload results nothing in which needs a decision, and publish them. */
  async publishResults(rows: string[]): Promise<Page> {
    const page = await sendWithFile(this.browser, this.previewForm(await this.previewResults(rows)), { step: 'commit' });
    expect(resultsUpFor(this.site, this.event), 'the results are up').toBeGreaterThan(0);
    return page;
  }
}

const resultsUpFor = (site: Site, event: Happening): number =>
  snapshotIds(site.db, rowPin('event_result_entries', 'event_id = ?', [event.id])).size;

/** Sign an organizer in, ready to run the event. */
export async function openDesk(site: Site, organizer: Person, event: Happening): Promise<Desk> {
  return new Desk(site, await site.logIn(organizer), organizer, event);
}

/** Submit a form that carries a file, as a browser sends one: every field it
 *  renders as it stands, the button pressed, and the file where it asks for one. */
export async function sendWithFile(
  browser: Browser, form: Form, press: Record<string, string> = {}, file?: string,
): Promise<Page> {
  let sending = request(browser['app']).post(form.action).set('Cookie', browser['jar']());
  if (form.from) sending = sending.set({ Referer: form.from });
  for (const [name, value] of Object.entries(press)) {
    expect(form.fields.some((f) => f.type === 'submit' && f.name === name && f.value === value), `${form.action} offers ${name}=${value}`).toBe(true);
    sending = sending.field(name, value);
  }
  for (const f of form.fields) if (f.on && f.type !== 'file') sending = sending.field(f.name, f.value);
  const slot = form.fields.find((f) => f.type === 'file');
  expect(slot !== undefined, 'a file is sent exactly where one is asked for').toBe(file !== undefined);
  if (slot && file !== undefined) sending = sending.attach(slot.name, Buffer.from(file), 'results.csv');
  return browser['settle'](await sending, form.action);
}
