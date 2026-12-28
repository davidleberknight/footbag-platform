/**
 * Registering for a paid event: the checkout, and what the payment's webhooks
 * do to the registration it pays for.
 *
 * The contract: a registration type carrying a fee is offered only once the
 * event's sanction approval has enabled payment. Registering for it writes a
 * pending registration linked to a pending payment and sends the member to
 * checkout. Only the webhook-confirmed payment confirms the registration, and
 * sends its confirmation and the receipt; an expired checkout cancels it; a
 * declined card changes nothing while the checkout stays open; a refund changes
 * nothing. The same registration submitted again returns to its open checkout,
 * a changed one releases it. A withdrawal ends an open checkout first, and a
 * checkout paid after the withdrawal settles without reinstating it. A member
 * who withdrew a paid registration registers again as that type with no second
 * charge, whether the fee was paid online or to an organizer at the event. A
 * payment for another type, or one that never went through, does not count
 * toward a later registration. The payments pause and the checkout throttle
 * refuse before anything is written.
 */
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

const { dbPath } = setTestEnv('4977');
process.env.PAYMENT_ADAPTER = 'stub';

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { isoDaysFromNow } from '../fixtures/clock';
import { flashValueOf } from '../fixtures/flashCookie';
import {
  createMemberAtTier,
  completeOnboarding,
  createTestSessionJwt,
  insertMember,
  insertEvent,
  insertEventOrganizer,
  insertDiscipline,
  insertRegistration,
  insertRegistrationDisciplineSelection,
  insertSystemConfig,
} from '../fixtures/factories';
let createApp: Awaited<ReturnType<typeof importApp>>;
// The reason an expired checkout stores, read from the module that writes it
// once the app (and with it the database connection) has loaded.
let CHECKOUT_EXPIRED: string;

function withDb<T>(fn: (db: BetterSqlite3.Database) => T): T {
  const db = new BetterSqlite3(dbPath);
  try { return fn(db); } finally { db.close(); }
}

function cookieFor(memberId: string): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

let counter = 0;
function makeMember(): string {
  counter += 1;
  const id = `paidreg-${counter}`;
  withDb((db) => {
    createMemberAtTier(db, {
      id, slug: `paidreg_${counter}`, tier: 'tier1',
      memberOverrides: { display_name: `Payer ${counter}`, login_email: `${id}@example.com`, gender: 'female' },
    });
    completeOnboarding(db, id);
  });
  return id;
}

const COMPETITOR_FEE = 2500;
const ATTENDEE_FEE = 1000;

interface SeededEvent { id: string; key: string; singles: string; routines: string }

function seedEvent(o: { payment_enabled?: 0 | 1; attendee_fee?: boolean; attendee_free?: boolean; tshirts?: boolean } = {}): SeededEvent {
  return withDb((db) => {
    const start = isoDaysFromNow(30).slice(0, 10);
    const id = insertEvent(db, {
      title: `Paid Test ${Math.random().toString(36).slice(2, 8)}`,
      status: 'reg_open',
      registration_status: 'open',
      start_date: start,
      end_date: start,
      sanction_status: 'approved',
      payment_enabled: o.payment_enabled ?? 1,
      competitor_fee_cents: COMPETITOR_FEE,
      is_attendee_registration_open: o.attendee_fee || o.attendee_free ? 1 : 0,
      is_tshirt_size_collected: o.tshirts ? 1 : 0,
      ...(o.attendee_fee ? { attendee_fee_cents: ATTENDEE_FEE } : {}),
    });
    insertEventOrganizer(db, id, organizer);
    const singles = insertDiscipline(db, id, { name: 'Open Singles Footbag Net', discipline_category: 'net', team_type: 'singles', gender_eligibility: 'open', division_class: 'open', sort_order: 1 });
    const routines = insertDiscipline(db, id, { name: 'Open Singles Routines', discipline_category: 'freestyle', team_type: 'singles', gender_eligibility: 'open', division_class: 'open', offers_prize_money: 1, sort_order: 2 });
    const tag = (db.prepare('SELECT t.tag_normalized FROM events e JOIN tags t ON t.id = e.hashtag_tag_id WHERE e.id = ?').get(id) as { tag_normalized: string }).tag_normalized;
    return { id, key: tag.slice(1), singles, routines };
  });
}

function body(o: { type?: string; divisions?: string[]; amateur?: string[]; tshirt?: string } = {}): Record<string, string | string[]> {
  return { registration_type: o.type ?? 'competitor', division: o.divisions ?? [], amateur: o.amateur ?? [], tshirt_size: o.tshirt ?? '' };
}

function post(memberId: string, path: string, form: Record<string, string | string[]> = {}) {
  return request(createApp()).post(path).set('Cookie', cookieFor(memberId)).type('form').send(form);
}

function get(memberId: string, path: string) {
  return request(createApp()).get(path).set('Cookie', cookieFor(memberId));
}

interface RegRow { id: string; status: string; registration_type: string; cancel_reason: string | null; payment_id: string | null }
function registrationOf(eventId: string, memberId: string): RegRow | undefined {
  return withDb((db) => db.prepare(
    'SELECT id, status, registration_type, cancel_reason, payment_id FROM registrations WHERE event_id = ? AND member_id = ?',
  ).get(eventId, memberId) as RegRow | undefined);
}

interface PayRow { id: string; status: string; payment_type: string; amount_cents: number; currency: string; member_id: string; stripe_checkout_session_id: string }
function paymentsOf(memberId: string): PayRow[] {
  return withDb((db) => db.prepare(
    'SELECT id, status, payment_type, amount_cents, currency, member_id, stripe_checkout_session_id FROM payments WHERE member_id = ? ORDER BY created_at, id',
  ).all(memberId) as PayRow[]);
}

function paymentById(id: string): PayRow {
  return withDb((db) => db.prepare('SELECT id, status, payment_type, amount_cents, currency, member_id, stripe_checkout_session_id FROM payments WHERE id = ?').get(id) as PayRow);
}

function selectionsOf(registrationId: string): string[] {
  return withDb((db) => (db.prepare(
    'SELECT discipline_id FROM registration_discipline_selections WHERE registration_id = ? ORDER BY discipline_id',
  ).all(registrationId) as Array<{ discipline_id: string }>).map((r) => r.discipline_id));
}

function mailCount(template: string, memberId: string): number {
  return (withDb((db) => db.prepare('SELECT COUNT(*) c FROM outbox_emails WHERE template_key = ? AND recipient_member_id = ?').get(template, memberId)) as { c: number }).c;
}

function auditCount(actionType: string, memberId: string): number {
  return (withDb((db) => db.prepare(
    'SELECT COUNT(*) c FROM audit_entries WHERE action_type = ? AND actor_member_id = ?',
  ).get(actionType, memberId)) as { c: number }).c;
}

function sessionOf(res: { status: number; headers: Record<string, string> }): string {
  expect(res.status).toBe(303);
  const m = /^\/payments\/checkout\/([^/?]+)$/.exec(res.headers.location);
  expect(m, `expected a checkout redirect, got ${res.headers.location}`).not.toBeNull();
  return m![1];
}

async function stub() {
  const mod = await import('../../src/adapters/paymentAdapter');
  mod.getPaymentAdapter();
  return mod.getStubPaymentAdapterForTests()!;
}

async function deliver(event: { rawBody: string; signature: string }) {
  return request(createApp()).post('/payments/webhook')
    .set('stripe-signature', event.signature)
    .set('content-type', 'application/json')
    .send(event.rawBody);
}

/** The register form drawn again after an Amateur routines entry was refused: its choices still ticked, its reason in the banner. */
function expectFormKept(res: { status: number; text: string }, ev: SeededEvent, status = 422): void {
  expect(res.status).toBe(status);
  expect(res.text).toContain('form-error-banner');
  expect(res.text).toMatch(new RegExp(`name="division" value="${ev.routines}" checked`));
  expect(res.text).toMatch(new RegExp(`name="amateur" value="${ev.routines}" checked`));
  expect(res.text).not.toMatch(new RegExp(`name="division" value="${ev.singles}" checked`));
}

let organizer: string;
const admin = 'paidreg-admin';
const adminCookie = `__Host-footbag_session=${createTestSessionJwt({ memberId: admin, role: 'admin' })}`;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: admin, slug: 'paidreg_admin', login_email: `${admin}@example.com`, is_admin: 1 });
  db.close();
  organizer = makeMember();
  createApp = await importApp();
  ({ CHECKOUT_EXPIRED } = await import('../../src/services/eventRegistrationSettlement'));
});

afterAll(() => cleanupTestDb(dbPath));

describe('offering a paid registration', () => {
  // Defect caught: a member is charged for, or registers for nothing on, an
  // event whose sanction approval has not enabled payment.
  it('offers a type carrying a fee only once payment is enabled, showing its fee', async () => {
    const m = makeMember();
    const off = seedEvent({ payment_enabled: 0 });
    const offForm = await get(m, `/events/${off.key}/register`);
    expect(offForm.status).toBe(303);
    const offPost = await post(m, `/events/${off.key}/register`, body({ divisions: [off.singles] }));
    expect(offPost.status).toBe(303);
    expect(offPost.headers.location).not.toMatch(/^\/payments\/checkout\//);
    expect(registrationOf(off.id, m)).toBeUndefined();
    expect(paymentsOf(m)).toEqual([]);

    const on = seedEvent();
    const onForm = await get(m, `/events/${on.key}/register`);
    expect(onForm.status).toBe(200);
    expect(onForm.text).toContain('$25.00 USD');
  });
});

describe('starting the checkout', () => {
  // Defect caught: the registration is confirmed before payment, or the payment
  // is not linked to it, so a webhook could never confirm it.
  it('writes a pending registration linked to a pending payment and sends the member to checkout', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles, ev.routines] })));
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('pending');
    const [pay] = paymentsOf(m);
    expect(pay).toMatchObject({
      id: reg.payment_id, status: 'pending', payment_type: 'event_registration',
      amount_cents: COMPETITOR_FEE, currency: 'USD', stripe_checkout_session_id: sessionId,
    });
    expect(selectionsOf(reg.id)).toEqual([ev.singles, ev.routines].sort());
    expect(mailCount('event_registration_confirmed', m)).toBe(0);
    // The event page offers the way back to checkout while the registration
    // waits, and stops offering it once the organizers stop registration.
    const page = await get(m, `/events/${ev.key}`);
    expect(page.text).toContain(`href="/events/${ev.key}/register"`);
    expect((await post(organizer, `/events/${ev.key}/registration-status`, { set_to: 'closed' })).status).toBe(303);
    expect((await get(m, `/events/${ev.key}`)).text).not.toContain(`href="/events/${ev.key}/register"`);
  });

  // Defect caught: a double click opens a second checkout, so the member could
  // pay twice for one place.
  it('returns the same registration submitted again to its open checkout', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const first = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const second = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    expect(second).toBe(first);
    expect(paymentsOf(m)).toHaveLength(1);
    expect(auditCount('payment.checkout_started', m)).toBe(1);
  });

  // Defect caught: the provider stops answering, and a repeated registration
  // waits out two full time limits, so the reverse proxy gives up before the
  // app can say to try again.
  it('asks a provider that does not answer once when the same registration is submitted again', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const form = body({ divisions: [ev.singles] });
    sessionOf(await post(m, `/events/${ev.key}/register`, form));
    const mod = await import('../../src/adapters/paymentAdapter');
    const real = await stub();
    const asked: string[] = [];
    mod.setPaymentAdapterForTests({
      ...real,
      openCheckoutUrl: async () => { asked.push('open'); throw new mod.PaymentProviderUnreachableError(); },
      closeCheckoutSession: async () => { asked.push('close'); throw new mod.PaymentProviderUnreachableError(); },
    });
    try {
      const again = await post(m, `/events/${ev.key}/register`, form);
      expect(again.headers.location ?? '').not.toMatch(/^\/payments\/checkout\//);
      expect(again.status).toBeLessThan(500);
    } finally {
      mod.setPaymentAdapterForTests(real);
    }
    expect(asked).toEqual(['open']);
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['pending']);
  });

  // Defect caught: the provider is down as the checkout opens, and the member
  // loses everything they chose to a general page that gives no reason.
  it('draws the form again with the choices and the reason, writing nothing, when the provider does not answer', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const mod = await import('../../src/adapters/paymentAdapter');
    const real = await stub();
    mod.setPaymentAdapterForTests({
      ...real,
      createCheckoutSession: async () => { throw new mod.PaymentProviderUnreachableError(); },
    });
    try {
      const res = await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.routines], amateur: [ev.routines] }));
      expectFormKept(res, ev);
    } finally {
      mod.setPaymentAdapterForTests(real);
    }
    expect(paymentsOf(m)).toEqual([]);
    expect(registrationOf(ev.id, m)).toBeUndefined();
  });

  // Defect caught: a changed registration is charged against the old checkout,
  // or leaves the old checkout open beside the new one.
  it('releases the open checkout when the registration changes, and opens a new one', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const first = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const second = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.routines] })));
    expect(second).not.toBe(first);
    const [old, current] = paymentsOf(m);
    expect(old).toMatchObject({ stripe_checkout_session_id: first, status: 'canceled' });
    expect(current).toMatchObject({ stripe_checkout_session_id: second, status: 'pending' });
    const reg = registrationOf(ev.id, m)!;
    expect(reg).toMatchObject({ status: 'pending', payment_id: current.id });
    expect(selectionsOf(reg.id)).toEqual([ev.routines]);
  });

  // Defect caught: a resubmit that changes only the Amateur choice or the
  // t-shirt size goes back to the old checkout, so the change is silently lost.
  it('treats a changed Amateur choice or t-shirt size as a changed registration', async () => {
    const m = makeMember();
    const ev = seedEvent({ tshirts: true });
    const first = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.routines], tshirt: 'M' })));
    const amateur = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.routines], amateur: [ev.routines], tshirt: 'M' })));
    expect(amateur).not.toBe(first);
    const size = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.routines], amateur: [ev.routines], tshirt: 'L' })));
    expect(size).not.toBe(amateur);
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['canceled', 'canceled', 'pending']);
  });

  // Defect caught: a member replaces their partner while their payment waits,
  // and the partner they dropped keeps an entry naming them, untold.
  it('releases and tells the partner a member replaces while the payment waits', async () => {
    const [m, dropped, taken] = [makeMember(), makeMember(), makeMember()];
    const ev = seedEvent();
    const doubles = withDb((db) => insertDiscipline(db, ev.id, {
      name: "Open Women's Doubles Footbag Net", discipline_category: 'net', team_type: 'doubles',
      gender_eligibility: 'women', division_class: 'open', sort_order: 3,
    }));
    const naming = (partner: string) => ({ ...body({ divisions: [doubles] }), partner_division: [doubles], partner: [partner] });
    const theirs = sessionOf(await post(dropped, `/events/${ev.key}/register`, naming(m)));
    await post(dropped, `/payments/checkout/${theirs}/confirm`);
    sessionOf(await post(m, `/events/${ev.key}/register`, naming(dropped)));
    expect(mailCount('event_partner_left', dropped)).toBe(0);

    sessionOf(await post(m, `/events/${ev.key}/register`, naming(taken)));
    const partnerOf = (memberId: string) => withDb((db) => (db.prepare(
      'SELECT partner_member_id FROM registration_discipline_selections WHERE registration_id = ?',
    ).get(registrationOf(ev.id, memberId)!.id) as { partner_member_id: string | null }).partner_member_id);
    expect(partnerOf(m)).toBe(taken);
    expect(partnerOf(dropped)).toBeNull();
    expect(registrationOf(ev.id, dropped)!.status).toBe('confirmed');
    expect(mailCount('event_partner_left', dropped)).toBe(1);
  });

  /**
   * Two women's doubles entrants naming each other: the partner's place paid
   * for and confirmed, the member's waiting at the returned checkout.
   */
  async function pairAwaitingPayment(o: Parameters<typeof seedEvent>[0] = {}) {
    const [m, partner] = [makeMember(), makeMember()];
    const ev = seedEvent(o);
    const doubles = withDb((db) => insertDiscipline(db, ev.id, {
      name: "Open Women's Doubles Footbag Net", discipline_category: 'net', team_type: 'doubles',
      gender_eligibility: 'women', division_class: 'open', sort_order: 3,
    }));
    const naming = (who: string) => ({ ...body({ divisions: [doubles] }), partner_division: [doubles], partner: [who] });
    await post(partner, `/payments/checkout/${sessionOf(await post(partner, `/events/${ev.key}/register`, naming(m)))}/confirm`);
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, naming(partner)));
    const partnerNames = () => withDb((db) => (db.prepare(
      'SELECT partner_member_id FROM registration_discipline_selections WHERE registration_id = ?',
    ).get(registrationOf(ev.id, partner)!.id) as { partner_member_id: string | null }).partner_member_id);
    expect(registrationOf(ev.id, partner)!.status).toBe('confirmed');
    expect(partnerNames()).toBe(m);
    return { m, partner, ev, sessionId, partnerNames };
  }

  // Defect caught: a competitor awaiting payment becomes a free spectator
  // instead, and their doubles partner goes on naming someone not playing, untold.
  it('releases and tells the partner of a member who turns from an unpaid entry to a free spectator place', async () => {
    const { m, partner, ev, partnerNames } = await pairAwaitingPayment({ attendee_free: true });
    expect((await post(m, `/events/${ev.key}/register`, body({ type: 'attendee_supporter' }))).status).toBe(303);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', registration_type: 'attendee_supporter' });
    expect(partnerNames()).toBeNull();
    expect(mailCount('event_partner_left', partner)).toBe(1);
  });

  // Defect caught: a checkout left to expire is taken for a withdrawal, so a
  // member who only has to pay again loses the partner who named them.
  it('leaves the partner of a member whose checkout expires as they are', async () => {
    const { m, partner, ev, sessionId, partnerNames } = await pairAwaitingPayment();
    expect((await post(m, `/payments/checkout/${sessionId}/cancel`)).status).toBe(303);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'canceled', cancel_reason: CHECKOUT_EXPIRED });
    expect(partnerNames()).toBe(m);
    expect(mailCount('event_partner_left', partner)).toBe(0);
  });

  // Defect caught: a payment and its audit row commit with no registration
  // behind them when an overlapping submit already holds the registration.
  it('rolls the payment back when the registration writer reports another submit got there first', async () => {
    const m = makeMember();
    const { paymentService } = await import('../../src/services/paymentService');
    const { ConflictError } = await import('../../src/services/serviceErrors');
    await expect(paymentService.startEventRegistrationPayment({
      memberId: m, eventId: 'event-overlap', registrationType: 'competitor', leftPaymentIds: [],
      amountCents: COMPETITOR_FEE, currency: 'USD', descriptor: 'Event Registration: Overlap (Competitor)',
      returnTo: '/events', openPaymentId: null, samePurchase: false,
      writeRegistration: () => false, findOpenPaymentId: () => null,
    })).rejects.toBeInstanceOf(ConflictError);
    expect(paymentsOf(m)).toEqual([]);
    expect(auditCount('payment.checkout_started', m)).toBe(0);
  });
});

describe('settling the checkout', () => {
  // Defect caught: a member who paid is left pending, or is not told.
  it('confirms the registration on payment and sends the confirmation and the receipt', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const done = await post(m, `/payments/checkout/${sessionId}/confirm`);
    expect(done.status).toBe(303);
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('confirmed');
    expect(paymentById(reg.payment_id!).status).toBe('succeeded');
    expect(mailCount('event_registration_confirmed', m)).toBe(1);
    expect(mailCount('payment_receipt_succeeded', m)).toBe(1);
  });

  // Defect caught: a redelivered settlement sends the confirmation twice.
  it('acts once on a redelivered settlement', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const event = (await stub()).buildSignedStubWebhookEvent(sessionId);
    expect((await deliver(event)).status).toBe(200);
    expect((await deliver(event)).status).toBe(200);
    expect(registrationOf(ev.id, m)!.status).toBe('confirmed');
    expect(mailCount('event_registration_confirmed', m)).toBe(1);
  });

  // Defect caught: a doubles partner is told they were named while the entry
  // is still unpaid and may never stand, or is never told once it is paid.
  it('tells a named doubles partner only once the payment settles', async () => {
    const m = makeMember();
    const partner = makeMember();
    const ev = seedEvent();
    const doubles = withDb((db) => insertDiscipline(db, ev.id, {
      name: "Open Women's Doubles Footbag Net", discipline_category: 'net', team_type: 'doubles',
      gender_eligibility: 'women', division_class: 'open', sort_order: 3,
    }));
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, {
      ...body({ divisions: [doubles] }), partner_division: [doubles], partner: [partner],
    }));
    expect(mailCount('event_partner_named', partner)).toBe(0);
    expect((await deliver((await stub()).buildSignedStubWebhookEvent(sessionId))).status).toBe(200);
    expect(registrationOf(ev.id, m)!.status).toBe('confirmed');
    expect(mailCount('event_partner_named', partner)).toBe(1);
  });

  // Defect caught: an abandoned checkout leaves a registration pending forever.
  it('cancels the pending registration when its checkout expires, and lets the member register again', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const first = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    expect((await post(m, `/payments/checkout/${first}/cancel`)).status).toBe(303);
    const reg = registrationOf(ev.id, m)!;
    expect(reg).toMatchObject({ status: 'canceled', cancel_reason: CHECKOUT_EXPIRED });
    expect(paymentById(reg.payment_id!).status).toBe('canceled');
    expect(selectionsOf(reg.id)).toEqual([ev.singles]);

    const again = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    expect(again).not.toBe(first);
    const after = registrationOf(ev.id, m)!;
    expect(after.id).toBe(reg.id);
    expect(after.status).toBe('pending');
    expect(after.payment_id).not.toBe(reg.payment_id);
  });

  // Defect caught: a declined card cancels the registration, so the member's
  // next card cannot complete it; or the decline email sends them elsewhere.
  it('leaves the registration pending on a declined card', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/decline`);
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('pending');
    expect(paymentById(reg.payment_id!).status).toBe('pending');
    expect(mailCount('payment_receipt_failed_event_registration', m)).toBe(1);
  });

  // Defect caught: a release that reaches a payment the webhook already settled
  // records it canceled, so the books say a paid place was never paid for.
  it('changes nothing when a release reaches a settled payment', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/confirm`);
    const reg = registrationOf(ev.id, m)!;
    const { paymentService } = await import('../../src/services/paymentService');
    const { transaction } = await import('../../src/db/db');
    transaction(() => paymentService.releaseEventRegistrationCheckoutInTx(reg.payment_id!, m));
    expect(paymentById(reg.payment_id!).status).toBe('succeeded');
    expect(registrationOf(ev.id, m)!.status).toBe('confirmed');
    expect(auditCount('payment.canceled', m)).toBe(0);
  });

  // Defect caught: a refund issued at the provider silently cancels a place.
  it('leaves the registration confirmed when the payment is refunded', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/confirm`);
    expect((await deliver((await stub()).buildSignedStubRefundEvent(sessionId))).status).toBe(200);
    const reg = registrationOf(ev.id, m)!;
    expect(paymentById(reg.payment_id!).status).toBe('refunded');
    expect(reg.status).toBe('confirmed');
  });
});

describe('withdrawing and registering again', () => {
  // Defect caught: a withdrawal leaves the checkout open, so the member can
  // still pay for a place they gave up.
  it('ends the open checkout of a registration waiting for payment', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    expect((await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' })).status).toBe(303);
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('canceled');
    expect(reg.cancel_reason).not.toBe(CHECKOUT_EXPIRED);
    expect(paymentById(reg.payment_id!).status).toBe('canceled');
    expect(await (await stub()).openCheckoutUrl(sessionId)).toBeNull();
  });

  // Defect caught: the account ends, its place at the event with it, and the
  // payment page still open in a browser goes on to take the money.
  it.each([
    ['the member deletes the account', 'self'],
    ['an administrator deletes the account', 'admin'],
    ['an administrator marks the member deceased', 'deceased'],
  ] as const)('ends the open checkout when %s', async (_what, how) => {
    const m = makeMember();
    const slug = m.replace(/-/g, '_');
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const bystander = sessionOf(await post(makeMember(), `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const res = how === 'self'
      ? await post(m, `/members/${slug}/delete`, { confirmed: '1' })
      : await request(createApp()).post(how === 'admin' ? `/admin/members/${m}/delete/confirm` : `/admin/members/${m}/deceased/confirm`)
        .set('Cookie', adminCookie).type('form').send(how === 'admin' ? { reason: 'Broke the rules' } : {});
    expect(res.status).toBe(how === 'self' ? 200 : 303);

    expect(await (await stub()).openCheckoutUrl(sessionId)).toBeNull();
    expect(await (await stub()).openCheckoutUrl(bystander), 'another member\'s checkout stays open').not.toBeNull();
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('canceled');
    expect(paymentById(reg.payment_id!).status).toBe('canceled');
    const [audit] = withDb((db) => db.prepare(
      "SELECT actor_type, actor_member_id, reason_text FROM audit_entries WHERE action_type = 'payment.canceled' AND entity_id = ?",
    ).all(reg.payment_id)) as Array<{ actor_type: string; actor_member_id: string; reason_text: string | null }>;
    expect(audit).toMatchObject(how === 'self'
      ? { actor_type: 'member', actor_member_id: m }
      : { actor_type: 'admin', actor_member_id: admin });
  });

  // Defect caught: a payment provider that cannot be reached, or a payment that
  // went through a moment before, stops the account from being deleted or its
  // owner from being marked deceased, or the money goes unrecorded.
  it.each(['self', 'deceased'] as const)('still ends the account (%s) when the checkout was paid meanwhile, and keeps the payment', async (how) => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const adapter = await stub();
    const paid = adapter.buildSignedStubWebhookEvent(sessionId);
    const asked = vi.spyOn(adapter, 'closeCheckoutSession').mockRejectedValue(new Error('provider unreachable'));
    try {
      const res = how === 'self'
        ? await post(m, `/members/${m.replace(/-/g, '_')}/delete`, { confirmed: '1' })
        : await request(createApp()).post(`/admin/members/${m}/deceased/confirm`).set('Cookie', adminCookie).type('form').send({});
      expect(res.status).toBe(how === 'self' ? 200 : 303);
      expect(asked).toHaveBeenCalledTimes(1);
    } finally {
      asked.mockRestore();
    }
    const ended = withDb((db) => db.prepare('SELECT deleted_at, is_deceased FROM members WHERE id = ?').get(m)) as { deleted_at: string | null; is_deceased: number };
    expect(how === 'self' ? ended.deleted_at !== null : ended.is_deceased === 1).toBe(true);
    expect((await deliver(paid)).status).toBe(200);
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('canceled');
    expect(paymentById(reg.payment_id!).status).toBe('succeeded');
  });

  // Defect caught: a checkout paid as the member withdrew reinstates the
  // registration they withdrew, or the money goes unrecorded.
  it('settles a checkout paid after the withdrawal without reinstating the registration', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const paid = (await stub()).buildSignedStubWebhookEvent(sessionId);
    await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' });
    expect((await deliver(paid)).status).toBe(200);
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('canceled');
    expect(paymentById(reg.payment_id!).status).toBe('succeeded');
    expect(mailCount('event_registration_confirmed', m)).toBe(0);
  });

  // Defect caught: a member who withdrew opens the payment's page and is told
  // the registration is confirmed, or will be.
  it('does not call a withdrawn registration confirmed on its payment page', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/confirm`);
    const paymentPage = `/payments/success?session_id=${sessionId}`;
    expect((await get(m, paymentPage)).text).toContain('Your registration is confirmed.');

    await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' });
    const after = await get(m, paymentPage);
    expect(after.status).toBe(200);
    expect(after.text).not.toContain('Your registration is confirmed.');
    expect(after.text).toContain('Your registration was canceled.');
  });

  // Defect caught: a member who paid, withdrew and came back is charged a
  // second time.
  it('registers a member who withdrew a paid registration again as that type with no new charge', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/confirm`);
    const paidId = registrationOf(ev.id, m)!.payment_id;
    await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' });

    const back = await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] }));
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(`/events/${ev.key}`);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', payment_id: paidId });
    expect(paymentsOf(m)).toHaveLength(1);
  });

  // Defect caught: a member who paid as one type and comes back cannot choose
  // the other, or rides into it on the first payment, at once or after
  // abandoning its checkout, so a spectator's fee buys a competitor's place.
  it.each([
    ['attendee_supporter', ATTENDEE_FEE, 'competitor', COMPETITOR_FEE],
    ['competitor', COMPETITOR_FEE, 'attendee_supporter', ATTENDEE_FEE],
  ] as const)('charges the whole fee of the other type after a paid and withdrawn %s registration', async (paidType, paidFee, otherType, otherFee) => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const formFor = (type: string) => body({ type, divisions: type === 'competitor' ? [ev.singles] : [] });
    const firstSession = sessionOf(await post(m, `/events/${ev.key}/register`, formFor(paidType)));
    await post(m, `/payments/checkout/${firstSession}/confirm`);
    const firstPayment = registrationOf(ev.id, m)!.payment_id!;
    await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' });

    // The form offers both, a price on the one still to be paid for alone.
    const page = (await get(m, `/events/${ev.key}/register`)).text;
    for (const type of [paidType, otherType]) expect(page, type).toContain(`name="registration_type" value="${type}"`);
    expect(page).toContain(`$${(otherFee / 100).toFixed(2)} USD`);
    expect(page).not.toContain(`$${(paidFee / 100).toFixed(2)} USD`);

    const abandoned = sessionOf(await post(m, `/events/${ev.key}/register`, formFor(otherType)));
    await post(m, `/payments/checkout/${abandoned}/cancel`);
    expect(registrationOf(ev.id, m)!.status).toBe('canceled');
    const session = sessionOf(await post(m, `/events/${ev.key}/register`, formFor(otherType)));
    const waiting = registrationOf(ev.id, m)!;
    expect(waiting).toMatchObject({ status: 'pending', registration_type: otherType });
    expect(paymentById(waiting.payment_id!)).toMatchObject({ status: 'pending', amount_cents: otherFee });
    await post(m, `/payments/checkout/${session}/confirm`);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', registration_type: otherType });
    // The first payment stays on record, for the Treasurer.
    expect(paymentById(firstPayment)).toMatchObject({ status: 'succeeded', amount_cents: paidFee });
  });

  // Defect caught: a member whose fee was given back registers again and holds
  // a place nobody has paid for.
  it('charges a member again whose payment was refunded after they withdrew', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const form = body({ divisions: [ev.singles] });
    const first = sessionOf(await post(m, `/events/${ev.key}/register`, form));
    await post(m, `/payments/checkout/${first}/confirm`);
    const refundedId = registrationOf(ev.id, m)!.payment_id!;
    await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' });
    expect((await deliver((await stub()).buildSignedStubRefundEvent(first))).status).toBe(200);
    expect(paymentById(refundedId).status).toBe('refunded');

    sessionOf(await post(m, `/events/${ev.key}/register`, form));
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('pending');
    expect(reg.payment_id).not.toBe(refundedId);
    expect(paymentById(reg.payment_id!)).toMatchObject({ status: 'pending', amount_cents: COMPETITOR_FEE });
  });

  // Defect caught: switching to a free type leaves the paid checkout open.
  it('releases the open checkout when the member switches to a free type', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_free: true });
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const free = await post(m, `/events/${ev.key}/register`, body({ type: 'attendee_supporter' }));
    expect(free.status).toBe(303);
    expect(free.headers.location).toBe(`/events/${ev.key}`);
    const reg = registrationOf(ev.id, m)!;
    expect(reg).toMatchObject({ status: 'confirmed', registration_type: 'attendee_supporter' });
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['canceled']);
    expect(await (await stub()).openCheckoutUrl(sessionId)).toBeNull();
  });
});

describe('a fee already paid, whatever the member tried since', () => {
  const COMPETITOR = 'competitor';
  const SPECTATOR = 'attendee_supporter';
  const formFor = (ev: SeededEvent, type: string) => body({ type, divisions: type === COMPETITOR ? [ev.singles] : [] });
  const register = (m: string, ev: SeededEvent, type: string) => post(m, `/events/${ev.key}/register`, formFor(ev, type));
  const withdraw = async (m: string, ev: SeededEvent) => {
    expect((await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' })).status).toBe(303);
  };
  const succeeded = (m: string) => paymentsOf(m).filter((p) => p.status === 'succeeded').map((p) => p.id);
  /** Registers and pays, returning the settled payment. */
  async function payFor(m: string, ev: SeededEvent, type: string): Promise<string> {
    const session = sessionOf(await register(m, ev, type));
    expect((await post(m, `/payments/checkout/${session}/confirm`)).status).toBe(303);
    const reg = registrationOf(ev.id, m)!;
    expect(reg).toMatchObject({ status: 'confirmed', registration_type: type });
    return reg.payment_id!;
  }
  /** Registers with no charge, on the given payment. */
  async function backOn(m: string, ev: SeededEvent, type: string, paymentId: string | null): Promise<void> {
    const payments = paymentsOf(m).length;
    const res = await register(m, ev, type);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/events/${ev.key}`);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', registration_type: type, payment_id: paymentId });
    expect(paymentsOf(m)).toHaveLength(payments);
  }
  const exportedRow = async (m: string, ev: SeededEvent) => (await get(organizer, `/events/${ev.key}/participants.csv`)).text
    .split('\n').find((line) => line.includes(`Payer ${m.split('-')[1]}`));

  // Defect caught: a member who paid, withdrew and tried the other type is
  // charged a second time when they come back to the type they paid for.
  it.each([
    ['abandoning its checkout', COMPETITOR, { attendee_fee: true }, async (m: string, ev: SeededEvent) => {
      const session = sessionOf(await register(m, ev, SPECTATOR));
      await post(m, `/payments/checkout/${session}/cancel`);
    }],
    ['leaving its checkout open', COMPETITOR, { attendee_fee: true }, async (m: string, ev: SeededEvent) => {
      sessionOf(await register(m, ev, SPECTATOR));
    }],
    ['taking and leaving a free place', COMPETITOR, { attendee_free: true }, async (m: string, ev: SeededEvent) => {
      await backOn(m, ev, SPECTATOR, null);
      await withdraw(m, ev);
    }],
    ['leaving a competitor checkout open', SPECTATOR, { attendee_fee: true }, async (m: string, ev: SeededEvent) => {
      sessionOf(await register(m, ev, COMPETITOR));
    }],
  ] as const)('charges nothing to come back to the paid type after %s', async (_what, paidType, seed, tryOther) => {
    const m = makeMember();
    const ev = seedEvent(seed);
    const paid = await payFor(m, ev, paidType);
    await withdraw(m, ev);
    await tryOther(m, ev);

    const page = (await get(m, `/events/${ev.key}/register`)).text;
    expect(page).toContain(`name="registration_type" value="${paidType}"`);
    expect(page).not.toContain(paidType === COMPETITOR ? '$25.00 USD' : '$10.00 USD');
    await backOn(m, ev, paidType, paid);
    expect(succeeded(m)).toEqual([paid]);
    expect(paymentsOf(m).filter((p) => p.status === 'pending')).toEqual([]);

    // Every surface reads the place as paid for online.
    expect(await exportedRow(m, ev)).toMatch(/\bPaid\b/);
    expect((await get(organizer, `/events/${ev.key}/participants`)).text).not.toContain('Not paid');
    expect((await post(m, `/events/${ev.key}/withdraw`)).text).toContain('Treasurer');
    const cancel = await post(organizer, `/events/${ev.key}/registrations/${registrationOf(ev.id, m)!.id}/cancel`, { reason: 'Duplicate' });
    expect(cancel.text).toContain('Treasurer');
  });

  // Defect caught: a member who paid for both types is charged for one again,
  // or a place is held on the payment for the other.
  it('keeps each type free for a member who paid for both, on its own payment', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const asCompetitor = await payFor(m, ev, COMPETITOR);
    await withdraw(m, ev);
    const asSpectator = await payFor(m, ev, SPECTATOR);
    await withdraw(m, ev);
    expect((await get(m, `/events/${ev.key}/register`)).text).not.toMatch(/\$[\d.]+ USD/);
    for (const [type, paymentId] of [[COMPETITOR, asCompetitor], [SPECTATOR, asSpectator], [COMPETITOR, asCompetitor]] as const) {
      await backOn(m, ev, type, paymentId);
      await withdraw(m, ev);
    }
  });

  // Defect caught: a payment the registration no longer links counts at
  // another event, or after the money was given back.
  it('counts an earlier payment at its own event only, and not once it is refunded', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const paid = await payFor(m, ev, COMPETITOR);
    await withdraw(m, ev);
    await post(m, `/payments/checkout/${sessionOf(await register(m, ev, SPECTATOR))}/cancel`);

    sessionOf(await register(m, seedEvent(), COMPETITOR));

    const session = paymentById(paid).stripe_checkout_session_id;
    expect((await deliver((await stub()).buildSignedStubRefundEvent(session))).status).toBe(200);
    expect(paymentById(paid).status).toBe('refunded');
    sessionOf(await register(m, ev, COMPETITOR));
  });

  // Defect caught: a payment recorded without what it was for stops counting,
  // and its member is charged again.
  it('counts the payment a registration links when the payment does not say what it was for', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const paid = await payFor(m, ev, COMPETITOR);
    withDb((db) => db.prepare("UPDATE payments SET metadata_json = '{}' WHERE id = ?").run(paid));
    await withdraw(m, ev);
    await backOn(m, ev, COMPETITOR, paid);
  });

  // Defect caught: an organizer adds back a competitor who paid and then tried
  // a spectator place, and the entry reads as not paid.
  it('links the payment again when an organizer adds the competitor back', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const paid = await payFor(m, ev, COMPETITOR);
    await withdraw(m, ev);
    await post(m, `/payments/checkout/${sessionOf(await register(m, ev, SPECTATOR))}/cancel`);
    expect((await post(organizer, `/events/${ev.key}/participants/add`, { member_id: m, division: ev.singles })).status).toBe(303);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', payment_id: paid });
  });

  // Defect caught: a member whose payment is still being confirmed registers
  // again after leaving, opens a second checkout, and pays twice.
  it.each([
    ['the member withdrew', (m: string, ev: SeededEvent) => withdraw(m, ev)],
    ['an organizer canceled it', async (m: string, ev: SeededEvent) => {
      const path = `/events/${ev.key}/registrations/${registrationOf(ev.id, m)!.id}/cancel`;
      expect((await post(organizer, path, { confirmed: '1', reason: 'Duplicate' })).status).toBe(303);
    }],
    ['the member then took a free place and left it', async (m: string, ev: SeededEvent) => {
      await withdraw(m, ev);
      await backOn(m, ev, SPECTATOR, null);
      await withdraw(m, ev);
    }],
  ] as const)('opens no second checkout while a payment is being confirmed, when %s', async (_what, leave) => {
    const m = makeMember();
    const ev = seedEvent({ attendee_free: true });
    const form = body({ divisions: [ev.routines], amateur: [ev.routines] });
    const session = sessionOf(await post(m, `/events/${ev.key}/register`, form));
    const settles = (await stub()).buildSignedStubWebhookEvent(session);
    await leave(m, ev);
    const before = registrationOf(ev.id, m);

    const refused = await post(m, `/events/${ev.key}/register`, form);
    expectFormKept(refused, ev);
    expect(refused.text).toContain('We are still confirming your last registration payment.');
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['pending']);
    expect(registrationOf(ev.id, m)).toEqual(before);

    // Once it settles, it pays for the place the member comes back to.
    expect((await deliver(settles)).status).toBe(200);
    const [paid] = succeeded(m);
    const back = await post(m, `/events/${ev.key}/register`, form);
    expect(back.headers.location).toBe(`/events/${ev.key}`);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', payment_id: paid });
    expect(paymentsOf(m)).toHaveLength(1);
  });

  // Defect caught: a checkout nobody paid, left open because the provider did
  // not answer as the member withdrew, locks them out, or stays open to be
  // paid beside the new one.
  it('closes an unpaid checkout a withdrawal could not close, and opens the new one', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const first = sessionOf(await register(m, ev, COMPETITOR));
    const mod = await import('../../src/adapters/paymentAdapter');
    const real = await stub();
    mod.setPaymentAdapterForTests({
      ...real, closeCheckoutSession: async () => { throw new mod.PaymentProviderUnreachableError(); },
    });
    try {
      await withdraw(m, ev);
      // Nobody can say whether it was paid, so no second checkout opens yet.
      expect((await register(m, ev, COMPETITOR)).status).toBe(422);
    } finally {
      mod.setPaymentAdapterForTests(real);
    }
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['pending']);

    const second = sessionOf(await register(m, ev, COMPETITOR));
    expect(second).not.toBe(first);
    expect(await real.openCheckoutUrl(first)).toBeNull();
    expect(paymentsOf(m).map((p) => p.status).sort()).toEqual(['canceled', 'pending']);
    expect(registrationOf(ev.id, m)!.status).toBe('pending');
  });
});

describe('a registration row used again after the organizers corrected it', () => {
  // The organizers' Add Entrant, with the Paid at the event box as it posts.
  async function addEntrant(ev: SeededEvent, memberId: string, paidAtEvent: boolean): Promise<void> {
    const res = await post(organizer, `/events/${ev.key}/participants/add`, {
      member_id: memberId, division: ev.singles, paid_at_event: paidAtEvent ? ['0', '1'] : '0',
    });
    expect(res.status).toBe(303);
    expect(registrationOf(ev.id, memberId)).toMatchObject({ status: 'confirmed', registration_type: 'competitor' });
  }

  async function organizerCancels(ev: SeededEvent, memberId: string): Promise<void> {
    const reg = registrationOf(ev.id, memberId)!;
    const res = await post(organizer, `/events/${ev.key}/registrations/${reg.id}/cancel`, { confirmed: '1', reason: 'Entered by mistake' });
    expect(res.status).toBe(303);
    expect(registrationOf(ev.id, memberId)!.status).toBe('canceled');
  }

  async function memberWithdraws(ev: SeededEvent, memberId: string): Promise<void> {
    expect((await post(memberId, `/events/${ev.key}/withdraw`, { confirmed: '1' })).status).toBe(303);
    expect(registrationOf(ev.id, memberId)!.status).toBe('canceled');
  }

  function markOf(eventId: string, memberId: string) {
    return withDb((db) => db.prepare(
      'SELECT paid_at_event_at, paid_at_event_marked_by_member_id FROM registrations WHERE event_id = ? AND member_id = ?',
    ).get(eventId, memberId) as { paid_at_event_at: string | null; paid_at_event_marked_by_member_id: string | null });
  }

  // The member's row on the organizers' participant list.
  async function listedRow(ev: SeededEvent, memberId: string): Promise<string> {
    const { text } = await get(organizer, `/events/${ev.key}/participants`);
    const start = text.indexOf(`data-registration-id="${registrationOf(ev.id, memberId)!.id}"`);
    expect(start).toBeGreaterThan(-1);
    return text.slice(start, text.indexOf('</tr>', start));
  }

  // Defect caught: a competitor who paid the organizer in person, left and came
  // back is sent to checkout and charged the whole fee a second time.
  it.each([
    ['the member withdrew', memberWithdraws],
    ['an organizer canceled it', organizerCancels],
  ])('charges nothing online for a fee paid at the event when %s and the member registers again', async (_how, leave) => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    await addEntrant(ev, m, true);
    const mark = markOf(ev.id, m);
    expect(mark).toMatchObject({ paid_at_event_at: expect.any(String), paid_at_event_marked_by_member_id: organizer });
    await leave(ev, m);

    const back = await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] }));
    expect(back.status).toBe(303);
    expect(back.headers.location).toBe(`/events/${ev.key}`);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', registration_type: 'competitor', payment_id: null });
    expect(markOf(ev.id, m)).toEqual(mark);
    expect(paymentsOf(m)).toHaveLength(0);
  });

  // Defect caught: a spectator fee stands in for the competitor fee, so the
  // organizers read Paid and nobody ever collects what the entry costs.
  it('does not count a paid spectator fee toward the entry an organizer adds afterwards', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ type: 'attendee_supporter' })));
    await post(m, `/payments/checkout/${sessionId}/confirm`);
    const spectatorPayment = registrationOf(ev.id, m)!.payment_id!;
    expect(paymentById(spectatorPayment)).toMatchObject({ status: 'succeeded', amount_cents: ATTENDEE_FEE });
    await organizerCancels(ev, m);

    await addEntrant(ev, m, false);
    expect(await listedRow(ev, m)).toContain('Not paid');
    expect(paymentById(spectatorPayment).status).toBe('succeeded');

    await memberWithdraws(ev, m);
    sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const reg = registrationOf(ev.id, m)!;
    expect(reg).toMatchObject({ status: 'pending', registration_type: 'competitor' });
    expect(reg.payment_id).not.toBe(spectatorPayment);
    expect(paymentById(reg.payment_id!)).toMatchObject({ status: 'pending', amount_cents: COMPETITOR_FEE });
  });

  // Defect caught: a competitor fee paid in person follows the row to the other
  // type, so abandoning that type's checkout once makes its dearer place free.
  it('does not count a competitor fee paid at the event toward a spectator place', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_fee: true });
    const dearer = COMPETITOR_FEE + 1500;
    withDb((db) => db.prepare('UPDATE events SET attendee_fee_cents = ? WHERE id = ?').run(dearer, ev.id));
    await addEntrant(ev, m, true);
    await memberWithdraws(ev, m);

    const spectator = body({ type: 'attendee_supporter' });
    const abandoned = sessionOf(await post(m, `/events/${ev.key}/register`, spectator));
    await post(m, `/payments/checkout/${abandoned}/cancel`);
    sessionOf(await post(m, `/events/${ev.key}/register`, spectator));
    const reg = registrationOf(ev.id, m)!;
    expect(reg).toMatchObject({ status: 'pending', registration_type: 'attendee_supporter' });
    expect(paymentById(reg.payment_id!)).toMatchObject({ status: 'pending', amount_cents: dearer });
    expect(markOf(ev.id, m)).toEqual({ paid_at_event_at: null, paid_at_event_marked_by_member_id: null });
  });

  // Defect caught: a competitor fee paid in person follows the row to a free
  // spectator place, so the organizers read a spectator as having paid for it.
  it('does not carry a competitor fee paid at the event to a free spectator place', async () => {
    const m = makeMember();
    const ev = seedEvent({ attendee_free: true });
    await addEntrant(ev, m, true);
    expect(await listedRow(ev, m)).toContain('Paid at the event');
    await memberWithdraws(ev, m);

    expect((await post(m, `/events/${ev.key}/register`, body({ type: 'attendee_supporter' }))).status).toBe(303);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'confirmed', registration_type: 'attendee_supporter' });
    expect(markOf(ev.id, m)).toEqual({ paid_at_event_at: null, paid_at_event_marked_by_member_id: null });
  });

  // Defect caught: an entrant who owes the fee reads as Canceled on the list,
  // from a checkout they abandoned before the organizer added them.
  it('reads an entrant added after an expired checkout as not paid', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/cancel`);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'canceled', cancel_reason: CHECKOUT_EXPIRED });

    await addEntrant(ev, m, false);
    expect(await listedRow(ev, m)).toContain('Not paid');
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['canceled']);
  });

  // Defect caught: an organizer adding back a competitor who paid online loses
  // their payment, so they read as not paid and are asked for the fee again.
  it('keeps the online payment of a competitor an organizer adds back', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/confirm`);
    const paidId = registrationOf(ev.id, m)!.payment_id;
    await organizerCancels(ev, m);

    await addEntrant(ev, m, false);
    expect(registrationOf(ev.id, m)!.payment_id).toBe(paidId);
    expect(await listedRow(ev, m)).not.toContain('Not paid');
  });

  // Defect caught: a competitor who paid just before being canceled, and was
  // added back before the payment settled, still reads as not paid once the
  // money has arrived, and is asked for the fee again.
  it('counts a payment that settles after an organizer adds its competitor back', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const paid = (await stub()).buildSignedStubWebhookEvent(sessionId);
    await organizerCancels(ev, m);
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['pending']);

    await addEntrant(ev, m, false);
    expect(await listedRow(ev, m)).toContain('Awaiting payment');
    expect((await deliver(paid)).status).toBe(200);
    expect(registrationOf(ev.id, m)!.status).toBe('confirmed');
    expect(paymentsOf(m).map((p) => p.status)).toEqual(['succeeded']);
    const row = await listedRow(ev, m);
    expect(row).toContain('Paid');
    expect(row).not.toContain('Not paid');
  });
});

describe('the payment page of a registration fee whose event was canceled', () => {
  // Defect caught: the entry is kept as the record of who entered, so a member
  // opening their payment is told they hold a place at an event that is off.
  it('says the event was canceled, and leaves a refund as a refund', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await post(m, `/payments/checkout/${sessionId}/confirm`);
    expect((await post(organizer, `/events/${ev.key}/cancel`, { reason: 'Venue lost', confirmed: '1' })).status).toBe(303);
    expect(registrationOf(ev.id, m)!.status).toBe('confirmed');

    const page = await get(m, `/payments/success?session_id=${sessionId}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('This event was canceled.');
    expect(page.text).not.toContain('Your registration is confirmed.');

    expect((await deliver((await stub()).buildSignedStubRefundEvent(sessionId))).status).toBe(200);
    const refunded = await get(m, `/payments/success?session_id=${sessionId}`);
    expect(refunded.text).toContain('This payment was refunded.');
    expect(refunded.text).not.toContain('This event was canceled.');
  });
});

describe('registering or paying while the event is being canceled', () => {
  /** Cancels the event, running `during` when a checkout is first asked to close; returns every session asked. */
  async function cancelWhile(ev: SeededEvent, during: (sessionId: string) => Promise<void>): Promise<string[]> {
    const mod = await import('../../src/adapters/paymentAdapter');
    const real = await stub();
    const asked: string[] = [];
    mod.setPaymentAdapterForTests({
      ...real,
      closeCheckoutSession: async (sessionId: string) => {
        asked.push(sessionId);
        if (asked.length === 1) await during(sessionId);
        return real.closeCheckoutSession(sessionId);
      },
    });
    try {
      expect((await post(organizer, `/events/${ev.key}/cancel`, { reason: 'Venue lost', confirmed: '1' })).status).toBe(303);
    } finally {
      mod.setPaymentAdapterForTests(real);
    }
    return asked;
  }

  function canceledAudit(eventId: string): { registrants: number; pending_canceled: number } {
    return withDb((db) => JSON.parse((db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'event.canceled' AND entity_id = ?",
    ).get(eventId) as { metadata_json: string }).metadata_json) as { registrants: number; pending_canceled: number });
  }

  function cancelNoticeTo(memberId: string): string {
    return withDb((db) => (db.prepare(
      "SELECT body_text FROM outbox_emails WHERE template_key = 'event_canceled' AND recipient_member_id = ?",
    ).get(memberId) as { body_text: string }).body_text);
  }

  // Defect caught: a member registers while the cancellation waits on the
  // provider, is never told, and can still pay for a place at a dead event.
  it('cancels, tells and closes the checkout of a member who registered in the gap', async () => {
    const [first, second] = [makeMember(), makeMember()];
    const ev = seedEvent();
    sessionOf(await post(first, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    let secondSession = '';
    await cancelWhile(ev, async () => {
      secondSession = sessionOf(await post(second, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    });
    for (const m of [first, second]) {
      const reg = registrationOf(ev.id, m)!;
      expect(reg, m).toMatchObject({ status: 'canceled', cancel_reason: 'Event canceled' });
      expect(paymentById(reg.payment_id!).status, m).toBe('canceled');
      expect(mailCount('event_canceled', m), m).toBe(1);
    }
    expect(await (await stub()).openCheckoutUrl(secondSession)).toBeNull();
    expect(canceledAudit(ev.id)).toMatchObject({ registrants: 2, pending_canceled: 2 });
  });

  // Defect caught: that member had already paid, or the provider does not
  // answer the second time, and the payment confirms a place at a dead event or
  // the failure undoes the cancellation.
  it('leaves the registration canceled when that member had already paid, and keeps the payment', async () => {
    const [first, second] = [makeMember(), makeMember()];
    const ev = seedEvent();
    sessionOf(await post(first, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const real = await stub();
    let secondSession = '';
    const askedAfter: string[] = [];
    await cancelWhile(ev, async () => {
      secondSession = sessionOf(await post(second, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
      const mod = await import('../../src/adapters/paymentAdapter');
      mod.setPaymentAdapterForTests({
        ...real,
        closeCheckoutSession: async (sessionId: string) => {
          askedAfter.push(sessionId);
          throw new mod.PaymentProviderUnreachableError();
        },
      });
    });
    expect(askedAfter).toEqual([secondSession]);
    expect(registrationOf(ev.id, second)!.status).toBe('canceled');

    // The payment's page says why, rather than that the member's own place was
    // canceled, both while the payment is processing and once it has settled.
    const paymentPage = async () => (await get(second, `/payments/success?session_id=${secondSession}`)).text;
    expect(paymentById(registrationOf(ev.id, second)!.payment_id!).status).toBe('pending');
    expect(await paymentPage()).toContain('This event was canceled.');

    expect((await deliver(real.buildSignedStubWebhookEvent(secondSession))).status).toBe(200);
    expect(await paymentPage()).toContain('This event was canceled.');
    const reg = registrationOf(ev.id, second)!;
    expect(reg.status).toBe('canceled');
    expect(paymentById(reg.payment_id!).status).toBe('succeeded');
    expect(mailCount('event_registration_confirmed', second)).toBe(0);
    expect(mailCount('event_canceled', second)).toBe(1);
  });

  // Defect caught: a payment that settles before the cancellation commits is
  // told as unpaid, so the member never learns how a refund is arranged.
  it('tells a member who paid in the gap how a refund is arranged', async () => {
    const [payer, unpaid] = [makeMember(), makeMember()];
    const ev = seedEvent();
    const session = sessionOf(await post(payer, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    sessionOf(await post(unpaid, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    await cancelWhile(ev, async () => {
      expect((await deliver((await stub()).buildSignedStubWebhookEvent(session))).status).toBe(200);
    });
    expect(paymentById(registrationOf(ev.id, payer)!.payment_id!).status).toBe('succeeded');
    expect(mailCount('event_canceled', payer)).toBe(1);
    expect(cancelNoticeTo(payer)).toContain('Treasurer');
    expect(cancelNoticeTo(unpaid)).not.toContain('Treasurer');
    expect(canceledAudit(ev.id)).toMatchObject({ registrants: 2, pending_canceled: 1 });
  });

  // Defect caught: the provider's expiry event for a checkout the cancellation
  // itself closed lands before it commits, and that member is never told.
  it('tells a member whose checkout expiry lands before the cancellation commits', async () => {
    const [first, second] = [makeMember(), makeMember()];
    const ev = seedEvent();
    const holder = new Map<string, string>();
    for (const m of [first, second]) {
      holder.set(sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] }))), m);
    }
    let expired = '';
    await cancelWhile(ev, async (sessionId) => {
      expired = holder.get(sessionId)!;
      // The simulated checkout's way of sending the expiry event.
      expect((await post(expired, `/payments/checkout/${sessionId}/cancel`)).status).toBe(303);
    });
    expect(registrationOf(ev.id, expired)).toMatchObject({ status: 'canceled', cancel_reason: CHECKOUT_EXPIRED });
    for (const m of [first, second]) expect(mailCount('event_canceled', m), m).toBe(1);
    expect(canceledAudit(ev.id).registrants).toBe(2);
  });

  // Defect caught: the checkout is still opening as the cancellation commits,
  // and its registration is written on an event that is already canceled.
  it('refuses a registration whose checkout was opening when the event was canceled', async () => {
    const m = makeMember();
    const ev = seedEvent();
    const mod = await import('../../src/adapters/paymentAdapter');
    const real = await stub();
    mod.setPaymentAdapterForTests({
      ...real,
      createCheckoutSession: async (opts: Parameters<typeof real.createCheckoutSession>[0]) => {
        expect((await post(organizer, `/events/${ev.key}/cancel`, { reason: 'Venue lost', confirmed: '1' })).status).toBe(303);
        return real.createCheckoutSession(opts);
      },
    });
    try {
      expect((await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] }))).status).toBe(404);
    } finally {
      mod.setPaymentAdapterForTests(real);
    }
    expect(registrationOf(ev.id, m)).toBeUndefined();
    expect(paymentsOf(m)).toEqual([]);
  });
});

describe('withdrawing while the results are published', () => {
  // Defect caught: the results complete the event while the member's checkout
  // is closing, and the withdrawal still lands on the completed event.
  it('refuses the withdrawal and leaves the registration as it stood', async () => {
    const m = makeMember();
    const ev = seedEvent();
    sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const mod = await import('../../src/adapters/paymentAdapter');
    const real = await stub();
    let closing = 0;
    mod.setPaymentAdapterForTests({
      ...real,
      closeCheckoutSession: async (sessionId: string) => {
        closing += 1;
        withDb((db) => db.prepare("UPDATE events SET status = 'completed' WHERE id = ?").run(ev.id));
        return real.closeCheckoutSession(sessionId);
      },
    });
    const mailed = mailCount('event_registration_withdrawn', organizer);
    try {
      expect((await post(m, `/events/${ev.key}/withdraw`, { confirmed: '1' })).status).toBe(303);
    } finally {
      mod.setPaymentAdapterForTests(real);
    }
    expect(closing).toBe(1);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'pending', cancel_reason: null });
    expect(auditCount('event.registration_withdrawn', m)).toBe(0);
    expect(mailCount('event_registration_withdrawn', organizer)).toBe(mailed);
  });
});

describe('canceling one registration while its checkout is closing', () => {
  /** An organizer cancels a pending registration, `during` running as its checkout is asked to close. */
  async function cancelPending(during: (o: { m: string; ev: SeededEvent; sessionId: string }) => Promise<void>) {
    const m = makeMember();
    const ev = seedEvent();
    const sessionId = sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const reg = registrationOf(ev.id, m)!;
    const cancel = (reason: string) => post(organizer, `/events/${ev.key}/registrations/${reg.id}/cancel`, { confirmed: '1', reason });
    const mod = await import('../../src/adapters/paymentAdapter');
    const real = await stub();
    let closing = 0;
    mod.setPaymentAdapterForTests({
      ...real,
      closeCheckoutSession: async (id: string) => {
        closing += 1;
        await during({ m, ev, sessionId });
        return real.closeCheckoutSession(id);
      },
    });
    let first;
    try {
      first = await cancel('Entered twice');
    } finally {
      mod.setPaymentAdapterForTests(real);
    }
    expect(closing).toBe(1);
    const audit = () => withDb((db) => db.prepare(
      `SELECT actor_member_id, reason_text FROM audit_entries
        WHERE action_type = 'event.registration_canceled' AND entity_id = ?`,
    ).all(ev.id));
    const mail = () => withDb((db) => (db.prepare(
      "SELECT body_text FROM outbox_emails WHERE template_key = 'event_registration_canceled' AND recipient_member_id = ?",
    ).all(m) as Array<{ body_text: string }>).map((r) => r.body_text));
    return { m, ev, cancel, first, audit, mail };
  }

  // Defect caught: closing the checkout makes the provider report it expired,
  // that lands first, and the organizer's reason, the audit row and the email
  // to the member are all lost; or a repeat is told someone else canceled it.
  it('keeps the reason, the audit row and the email when the checkout expiry lands first', async () => {
    const { m, ev, cancel, first, audit, mail } = await cancelPending(async ({ m: payer, sessionId }) => {
      expect((await post(payer, `/payments/checkout/${sessionId}/cancel`)).status).toBe(303);
    });
    expect(first.status).toBe(303);
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'canceled', cancel_reason: CHECKOUT_EXPIRED });
    expect(audit()).toEqual([{ actor_member_id: organizer, reason_text: 'Entered twice' }]);
    expect(mail()).toEqual([expect.stringContaining('Entered twice')]);

    expect(flashValueOf(await cancel('Entered twice'))).toBe(flashValueOf(first));
    // Another reason is not the act that stands.
    expect(flashValueOf(await cancel('Wrong person'))).toContain(':i:');
    expect(audit()).toHaveLength(1);
    expect(mail()).toHaveLength(1);
  });

  // Defect caught: an organizer cancels a registration waiting for payment and
  // its payment stays open on the books, or, where the checkout expiry lands
  // first, whoever named the member as partner is neither released nor told
  // and the log says the registration was already canceled.
  it.each([
    ['on its own', false],
    ['after the checkout expiry', true],
  ])('closes the payment, releases a partner and records what stood when it lands %s', async (_when, expiresFirst) => {
    const partner = makeMember();
    let entry = '';
    const { m, ev } = await cancelPending(async ({ m: payer, ev: event, sessionId }) => {
      withDb((db) => {
        const doubles = insertDiscipline(db, event.id, {
          name: "Open Women's Doubles Footbag Net", discipline_category: 'net', team_type: 'doubles',
          gender_eligibility: 'women', division_class: 'open', sort_order: 3,
        });
        entry = insertRegistration(db, event.id, partner, { status: 'confirmed' });
        insertRegistrationDisciplineSelection(db, entry, doubles, { partner_member_id: payer });
      });
      if (expiresFirst) expect((await post(payer, `/payments/checkout/${sessionId}/cancel`)).status).toBe(303);
    });
    const reg = registrationOf(ev.id, m)!;
    expect(reg.status).toBe('canceled');
    expect(paymentById(reg.payment_id!).status).toBe('canceled');
    expect(withDb((db) => db.prepare(
      'SELECT partner_member_id FROM registration_discipline_selections WHERE registration_id = ?',
    ).all(entry))).toEqual([{ partner_member_id: null }]);
    expect(mailCount('event_partner_left', partner)).toBe(1);
    const recorded = withDb((db) => db.prepare(
      "SELECT metadata_json FROM audit_entries WHERE action_type = 'event.registration_canceled' AND entity_id = ?",
    ).all(ev.id)) as Array<{ metadata_json: string }>;
    expect(recorded.map((r) => JSON.parse(r.metadata_json))).toEqual([{ registration_id: reg.id, member_id: m, before_status: 'pending' }]);
  });

  // Defect caught: an organizer's cancellation takes over a withdrawal the
  // member made meanwhile, and mails them about their own act.
  it('leaves a registration the member withdrew meanwhile as they left it', async () => {
    const { m, ev, first, audit, mail } = await cancelPending(async ({ m: payer, ev: event }) => {
      const { eventRegistrations } = await import('../../src/db/db');
      const now = new Date().toISOString();
      eventRegistrations.cancel.run('Withdrawn by the member', now, now, payer, registrationOf(event.id, payer)!.id);
    });
    expect(flashValueOf(first)).toContain(':i:');
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'canceled', cancel_reason: 'Withdrawn by the member' });
    expect(audit()).toEqual([]);
    expect(mail()).toEqual([]);
  });

  // Defect caught: a member who paid as the organizer canceled is told as
  // unpaid, and never learns how a refund is arranged.
  it('tells a member whose payment settled meanwhile how a refund is arranged', async () => {
    const { m, ev, first, mail } = await cancelPending(async ({ sessionId }) => {
      expect((await deliver((await stub()).buildSignedStubWebhookEvent(sessionId))).status).toBe(200);
    });
    expect(first.status).toBe(303);
    const reg = registrationOf(ev.id, m)!;
    expect(reg).toMatchObject({ status: 'canceled', cancel_reason: 'Entered twice' });
    expect(paymentById(reg.payment_id!).status).toBe('succeeded');
    expect(mail()).toEqual([expect.stringContaining('Treasurer')]);
  });

  // Defect caught: the results complete the event while the checkout is
  // closing, and the cancellation still lands on the completed event.
  it('refuses, writing nothing, when the event is completed meanwhile', async () => {
    const { m, ev, first, audit, mail } = await cancelPending(async ({ ev: event }) => {
      withDb((db) => db.prepare("UPDATE events SET status = 'completed' WHERE id = ?").run(event.id));
    });
    expect(flashValueOf(first)).toContain(':n:');
    expect(registrationOf(ev.id, m)).toMatchObject({ status: 'pending', cancel_reason: null });
    expect(audit()).toEqual([]);
    expect(mail()).toEqual([]);
  });
});

// Kept last: these rows change runtime configuration every later case would read.
describe('refusals before anything is written', () => {
  // Defect caught: the checkout throttle is missing, so a burst piles up
  // provider sessions; or meeting it loses everything the member chose.
  it('throttles checkout attempts', async () => {
    withDb((db) => insertSystemConfig(db, { config_key: 'event_registration_rate_limit_per_hour', value_json: '1' }));
    const m = makeMember();
    const ev = seedEvent();
    sessionOf(await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.singles] })));
    const limited = await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.routines], amateur: [ev.routines] }));
    expectFormKept(limited, ev, 429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(paymentsOf(m)).toHaveLength(1);
  });

  // Defect caught: the payments pause does not stop event checkouts, or stops
  // them on a general page that loses the member's choices.
  it('refuses while payments are paused, drawing the form again with the choices', async () => {
    withDb((db) => insertSystemConfig(db, { config_key: 'payments_paused', value_json: '1' }));
    const m = makeMember();
    const ev = seedEvent();
    const res = await post(m, `/events/${ev.key}/register`, body({ divisions: [ev.routines], amateur: [ev.routines] }));
    expectFormKept(res, ev);
    expect(registrationOf(ev.id, m)).toBeUndefined();
    expect(paymentsOf(m)).toEqual([]);
  });
});
