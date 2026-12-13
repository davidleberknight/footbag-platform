/**
 * scripts/stripe-test-mode-acts.sh: the payment rehearsal's Stripe Dashboard
 * acts (a partial and a full refund, closing a dispute, setting, clearing and
 * pausing a subscription) made through the Stripe API instead.
 *
 * A real run reads the production-live marker from AWS, a test key from the
 * terminal, and calls Stripe. The marker and Stripe have stand-ins here, through
 * the script's own seams: a stand-in Stripe that keeps a small account in a
 * state file, applies each write to it, and records a delivered event for each
 * write the way Stripe does, so the script's own reading of the outcome (which
 * object it picked, whether the write held, whether the event was delivered)
 * comes from a real run.
 *
 * What these pin: each refusal (marker, key, terminal, nothing to act on, no
 * APPLY) beside the run it lets through; that each act picks the platform's own
 * object of the right kind and never a look-alike; that a finished act is read
 * as done and not repeated; that a write Stripe did not hold, or an event not
 * delivered, fails the run; and that the subscription steps go in order, each
 * delivered before the next.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SETSID = requireToolInCI('setsid', '--version');

const SCRIPT = join(process.cwd(), 'scripts/stripe-test-mode-acts.sh');
const TEST_KEY = 'sk_test_synthetic';
const SINCE = '2026-01-01T00:00:00Z';
const AFTER = Date.parse(SINCE) / 1000 + 3600;
const BEFORE = Date.parse(SINCE) / 1000 - 3600;

let dir: string;
let caseCounter = 0;

function exe(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o755 });
}

// The stand-in Stripe. It reads curl's own arguments, answers from the account
// in FAKE_STATE, applies each write to it, and appends a delivered event for
// each write, carrying FAKE_PENDING undelivered endpoints when the case sets it.
const FAKE_STRIPE = String.raw`
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, args.join(' ') + '\n');
let out = '', url = '', method = 'GET';
const params = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o') out = args[++i];
  else if (a === '-X') method = args[++i];
  else if (a === '-d' || a === '--data-urlencode') {
    const kv = args[++i]; const j = kv.indexOf('=');
    params[kv.slice(0, j)] = kv.slice(j + 1);
    if (a === '-d') method = method === 'GET' ? 'POST' : method;
  } else if (a === '-H' || a === '--config') i++;
  else if (a.startsWith('https://api.stripe.com')) url = a;
}
if (args.includes('-G')) method = 'GET';
const s = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'));
const path = url.replace('https://api.stripe.com', '');
const since = Number(params['created[gte]'] ?? 0);
const list = (rows) => ({ object: 'list', has_more: false, data: rows.filter((r) => (r.created ?? since) >= since) });
const event = (type, object) => s.events.unshift({ id: 'evt_' + (s.events.length + 1), type, created: Math.floor(Date.now() / 1000), pending_webhooks: Number(process.env.FAKE_PENDING ?? 0), data: { object: JSON.parse(JSON.stringify(object)) } });
let body; let m;
if ((m = path.match(/^\/v1\/charges\/(ch_\w+)$/))) body = s.charges.find((c) => c.id === m[1]);
else if (path === '/v1/charges') body = list(s.charges.filter((c) => c.payment_intent === params.payment_intent));
else if (path === '/v1/invoices') {
  // Stripe leaves a test clock's customers out of a list unless it names them.
  const clocked = new Set((s.customers ?? []).filter((c) => c.test_clock).map((c) => c.id));
  body = list(s.invoices.filter((x) => (!params.status || x.status === params.status)
    && (params.customer ? x.customer === params.customer : !clocked.has(x.customer))));
} else if (path === '/v1/test_helpers/test_clocks') body = { object: 'list', has_more: false, data: s.clocks ?? [] };
else if (path === '/v1/customers') body = { object: 'list', has_more: false, data: (s.customers ?? []).filter((c) => c.test_clock === params.test_clock) };
else if (path === '/v1/invoice_payments') body = list(s.invoicePayments.filter((x) => x.invoice === params.invoice && (!params.status || x.status === params.status)));
else if (path === '/v1/checkout/sessions') body = list(s.sessions.filter((x) => !params.status || x.status === params.status));
else if ((m = path.match(/^\/v1\/checkout\/sessions\/(\w+)\/line_items$/))) body = { object: 'list', has_more: false, data: s.lineItems[m[1]] ?? [] };
else if ((m = path.match(/^\/v1\/payment_intents\/(\w+)$/))) body = s.paymentIntents[m[1]];
else if (path === '/v1/disputes') body = list(s.disputes);
else if ((m = path.match(/^\/v1\/disputes\/(\w+)\/close$/))) {
  const d = s.disputes.find((x) => x.id === m[1]);
  if (!process.env.FAKE_WRITE_IGNORED) d.status = 'lost';
  event('charge.dispute.closed', d); body = d;
} else if ((m = path.match(/^\/v1\/disputes\/(\w+)$/))) body = s.disputes.find((x) => x.id === m[1]);
else if (path === '/v1/refunds' && method === 'POST') {
  const c = s.charges.find((x) => x.id === params.charge);
  const amount = params.amount ? Number(params.amount) : c.amount - c.amount_refunded;
  if (!process.env.FAKE_WRITE_IGNORED) { c.amount_refunded += amount; c.refunded = c.amount_refunded === c.amount; }
  event('charge.refunded', c); body = { id: 're_' + c.id, object: 'refund', amount, charge: c.id, status: 'succeeded' };
} else if (path === '/v1/subscriptions') body = list(s.subscriptions.filter((x) => !params.status || x.status === params.status));
else if ((m = path.match(/^\/v1\/subscriptions\/(\w+)$/))) {
  const sub = s.subscriptions.find((x) => x.id === m[1]);
  if (method === 'POST') {
    if ('cancel_at_period_end' in params) sub.cancel_at_period_end = params.cancel_at_period_end === 'true';
    if ('pause_collection[behavior]' in params) sub.pause_collection = { behavior: params['pause_collection[behavior]'], resumes_at: null };
    for (const [k, v] of Object.entries(params)) { const mm = k.match(/^metadata\[(\w+)\]$/); if (mm) sub.metadata[mm[1]] = v; }
    event('customer.subscription.updated', sub);
  }
  body = sub;
} else if (path === '/v1/events') body = list(s.events.filter((e) => e.type === params.type));
fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(s));
fs.writeFileSync(out, JSON.stringify(body ?? { error: { message: 'No such object: ' + path } }));
`;

beforeAll(() => {
  dir = createScratchDir('stripe-test-mode-acts');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'fake-stripe.js'), FAKE_STRIPE);
  exe(join(bin, 'curl'), ['#!/usr/bin/env bash', `exec node "${join(bin, 'fake-stripe.js')}" "$@"`]);
  exe(join(bin, 'aws-marker'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$FAKE_AWS_LOG"',
    'echo "$FAKE_MARKER"; exit "$FAKE_MARKER_RC"',
  ]);
});

afterAll(() => removeScratch(dir));

// ── The account ──────────────────────────────────────────────────────────────

interface Account {
  invoices: Record<string, unknown>[];
  invoicePayments: Record<string, unknown>[];
  charges: Record<string, unknown>[];
  sessions: Record<string, unknown>[];
  lineItems: Record<string, Record<string, unknown>[]>;
  paymentIntents: Record<string, Record<string, unknown>>;
  disputes: Record<string, unknown>[];
  subscriptions: Record<string, unknown>[];
  events: Record<string, unknown>[];
  clocks?: Record<string, unknown>[];
  customers?: Record<string, unknown>[];
}

const charge = (id: string, pi: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id, object: 'charge', payment_intent: pi, amount, currency: 'usd', amount_refunded: 0,
  refunded: false, disputed: false, status: 'succeeded', livemode: false, created: AFTER, ...extra,
});
const session = (id: string, pi: string, metadata: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  id, object: 'checkout.session', mode: 'payment', status: 'complete', payment_status: 'paid',
  payment_intent: pi, metadata, livemode: false, created: AFTER, ...extra,
});
const line = (description: string) => [{ id: 'li_1', object: 'item', description }];
const sub = (id: string, extra: Record<string, unknown> = {}) => ({
  id, object: 'subscription', status: 'active', cancel_at_period_end: false, pause_collection: null,
  livemode: false, created: AFTER, metadata: { paymentId: `pay_${id}`, memberId: `member_${id}` }, ...extra,
});

/**
 * A rehearsal account after the one-time, recurring and renewal steps: a
 * renewal invoice beside a signup invoice, a donation beside a membership and
 * an event registration, and payments the platform did not make.
 */
function refundAccount(): Account {
  return {
    // Each look-alike is listed ahead of the object the act must pick, so a
    // filter that lets one through picks it.
    invoices: [
      { id: 'in_old_renewal', billing_reason: 'subscription_cycle', status: 'paid', livemode: false, created: BEFORE },
      { id: 'in_other_clock', billing_reason: 'subscription_cycle', status: 'paid', livemode: false, created: AFTER, customer: 'cus_other_clock' },
      { id: 'in_signup', billing_reason: 'subscription_create', status: 'paid', livemode: false, created: AFTER, customer: 'cus_clock' },
      // The renewal belongs to the rehearsal clock's customer, so only a read
      // through that clock finds it.
      { id: 'in_renewal', billing_reason: 'subscription_cycle', status: 'paid', livemode: false, created: AFTER, customer: 'cus_clock' },
    ],
    clocks: [
      { id: 'clock_other', name: 'another clock', livemode: false },
      { id: 'clock_rehearsal', name: 'footbag payment rehearsal', livemode: false },
    ],
    customers: [
      { id: 'cus_other_clock', test_clock: 'clock_other' },
      { id: 'cus_clock', test_clock: 'clock_rehearsal' },
    ],
    invoicePayments: [
      { id: 'inpay_0', invoice: 'in_other_clock', status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_other_clock' } },
      { id: 'inpay_1', invoice: 'in_renewal', status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_renewal' } },
      { id: 'inpay_2', invoice: 'in_signup', status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_signup' } },
      { id: 'inpay_3', invoice: 'in_old_renewal', status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_old_renewal' } },
    ],
    charges: [
      charge('ch_other_clock', 'pi_other_clock', 2500),
      charge('ch_renewal', 'pi_renewal', 2501),
      charge('ch_signup', 'pi_signup', 2500),
      charge('ch_old_renewal', 'pi_old_renewal', 2500, { created: BEFORE }),
      charge('ch_donation', 'pi_donation', 1500),
      charge('ch_membership', 'pi_membership', 3000),
      charge('ch_registration', 'pi_registration', 2000),
      charge('ch_foreign', 'pi_foreign', 1000),
    ],
    sessions: [
      session('cs_membership', 'pi_membership', { paymentId: 'pay_m', memberId: 'member_a', tier: 'tier1_annual' }),
      session('cs_registration', 'pi_registration', { paymentId: 'pay_r', memberId: 'member_a' }),
      session('cs_foreign', 'pi_foreign', {}),
      session('cs_donation', 'pi_donation', { paymentId: 'pay_d', memberId: 'member_a' }),
    ],
    lineItems: {
      cs_membership: line('Tier 1 Annual Membership'),
      cs_registration: line('Event registration'),
      cs_foreign: line('Donation'),
      cs_donation: line('Donation'),
    },
    paymentIntents: {}, disputes: [], subscriptions: [], events: [],
  };
}

function disputeAccount(): Account {
  return {
    ...refundAccount(),
    disputes: [
      { id: 'dp_foreign', status: 'needs_response', payment_intent: 'pi_foreign', charge: 'ch_foreign', livemode: false, created: AFTER },
      { id: 'dp_ours', status: 'needs_response', payment_intent: 'pi_dispute', charge: 'ch_dispute', livemode: false, created: AFTER },
    ],
    paymentIntents: {
      pi_foreign: { id: 'pi_foreign', metadata: {} },
      pi_dispute: { id: 'pi_dispute', metadata: { paymentId: 'pay_x', memberId: 'member_b' } },
    },
  };
}

function subscriptionAccount(): Account {
  return {
    ...refundAccount(),
    subscriptions: [
      sub('sub_old', { created: BEFORE }),
      sub('sub_member_cancelled', { cancel_at_period_end: true }),
      sub('sub_foreign', { metadata: {} }),
      sub('sub_paused_elsewhere', { pause_collection: { behavior: 'void' } }),
      sub('sub_eligible'),
    ],
  };
}

// ── Running it ───────────────────────────────────────────────────────────────

interface RunOptions {
  account?: Account;
  marker?: string;
  markerRc?: number;
  key?: string | null;
  noTerminal?: boolean;
  typed?: string;
  pending?: number;
  writeIgnored?: boolean;
  waitSeconds?: string;
}

interface RunResult {
  exitCode: number;
  output: string;
  calls: string[];
  writes: string[];
  account: Account;
}

function runScript(args: string[], opts: RunOptions = {}): RunResult {
  caseCounter += 1;
  const f = (name: string) => join(dir, `${name}-${caseCounter}`);
  writeFileSync(f('calls'), '');
  writeFileSync(f('aws'), '');
  writeFileSync(f('state'), JSON.stringify(opts.account ?? refundAccount()));
  const bin = join(dir, 'bin');
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    ...awsIdentityStubEnv(dir),
    FOOTBAG_STRIPE_ACTS_CURL_BIN: join(bin, 'curl'),
    FOOTBAG_STRIPE_ACTS_AWS_BIN: join(bin, 'aws-marker'),
    // Long enough that a delivered event is always seen; zero where the case
    // is that the delivery never comes.
    FOOTBAG_STRIPE_ACTS_WAIT_SECONDS: opts.waitSeconds ?? (opts.pending ? '0' : '60'),
    FAKE_LOG: f('calls'), FAKE_AWS_LOG: f('aws'), FAKE_STATE: f('state'),
    FAKE_PENDING: String(opts.pending ?? 0),
    FAKE_MARKER: opts.marker ?? 'false', FAKE_MARKER_RC: String(opts.markerRc ?? 0),
  };
  if (opts.writeIgnored) env.FAKE_WRITE_IGNORED = '1';
  if (opts.key !== null) env.FOOTBAG_STRIPE_ACTS_KEY_VALUE = opts.key ?? TEST_KEY;

  let result;
  if (opts.typed !== undefined) {
    const inner = ['bash', SCRIPT, ...args].map((a) => `'${a}'`).join(' ');
    result = spawnAtTerminal(inner, { cwd: process.cwd(), env, typed: `${opts.typed}\n` });
  } else {
    const [command, argv] = opts.noTerminal
      ? ['setsid', ['--wait', 'bash', SCRIPT, ...args]]
      : ['bash', [SCRIPT, ...args]];
    result = spawnSync(command as string, argv as string[], {
      cwd: process.cwd(), env, input: '', encoding: 'utf-8', ...SPAWN_GUARD,
    });
  }
  const calls = readFileSync(f('calls'), 'utf-8').split('\n').filter((l) => l.trim() !== '');
  return {
    exitCode: result.status ?? 1,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    calls,
    // Every read goes as -G with --data-urlencode; a write carries -d or -X POST.
    writes: calls.filter((c) => / -d |-X POST/.test(c)),
    account: JSON.parse(readFileSync(f('state'), 'utf-8')) as Account,
  };
}

const ARGS = (act: string) => ['--target', 'production', '--act', act, '--since', SINCE];
const chargeIn = (a: Account, id: string) => a.charges.find((c) => c.id === id) as Record<string, unknown>;

// ── Arguments, marker, key and terminal ─────────────────────────────────────

describe('stripe-test-mode-acts.sh: arguments', () => {
  // Defect caught: a run aimed at the wrong environment, an act nobody named,
  // or a window that reaches back over objects made before the rehearsal.
  it('refuses a bad target, act or time before reaching Stripe or AWS', () => {
    for (const args of [
      ['--target', 'staging', '--act', 'refunds', '--since', SINCE],
      ['--target', 'production', '--act', 'chargebacks', '--since', SINCE],
      ['--target', 'production', '--act', 'refunds', '--since', '2026-01-01'],
      ['--target', 'production', '--act', 'refunds', '--since', SINCE, '--bogus'],
      ['--target'],
    ]) {
      // Refused before any work, so a usage error (exit 2), never a failed act.
      const r = runScript(args);
      expect(r.exitCode, args.join(' ')).toBe(2);
      expect(r.calls, args.join(' ')).toHaveLength(0);
    }
  });

  it('refuses a wait that is not a whole number of seconds before reaching Stripe or AWS', () => {
    // Defect caught: a mistyped tunable used as given. Checked after the jq
    // lookup, so it is a failure (exit 1).
    const r = runScript(ARGS('refunds'), { waitSeconds: 'later' });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/FOOTBAG_STRIPE_ACTS_WAIT_SECONDS must be a whole number/);
    expect(r.calls).toHaveLength(0);
  });
});

describe('stripe-test-mode-acts.sh: the marker, the key and the terminal', () => {
  // Defect caught: refunds and disputes made on a live production, or on a
  // marker read that failed and was taken for "before launch".
  it('refuses a marker that is not exactly false, or cannot be read, before calling Stripe', () => {
    for (const [marker, markerRc] of [['true', 0], ['False', 0], ['', 0], ['AccessDenied', 255]] as const) {
      const r = runScript(ARGS('refunds'), { marker, markerRc });
      expect(r.exitCode, marker).toBe(1);
      expect(r.output, marker).toMatch(/production-live marker/);
      expect(r.calls, marker).toHaveLength(0);
    }
  });

  // Defect caught: real money refunded with a live key, or a restricted key
  // accepted only to fail half way through the acts.
  it('refuses a live, restricted or malformed key before calling Stripe', () => {
    for (const key of ['sk_live_synthetic', 'rk_live_synthetic', 'rk_test_synthetic', 'not-a-key']) {
      const r = runScript(ARGS('refunds'), { key });
      expect(r.exitCode, key).toBe(1);
      expect(r.calls, key).toHaveLength(0);
    }
    // A restricted test key is named as such, so the operator reaches for the
    // standard key rather than retrying the one production holds.
    expect(runScript(ARGS('refunds'), { key: 'rk_test_synthetic' }).output).toMatch(/restricted keys are not accepted/);
  });

  it.skipIf(!SETSID)('refuses without a terminal when no synthetic key is supplied', () => {
    // Defect caught: a key read from a captured stream.
    const r = runScript(ARGS('refunds'), { key: null, noTerminal: true });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/no terminal/);
    expect(r.calls).toHaveLength(0);
  });

  it('says on stderr that a seam is in use', () => {
    // Defect caught: a stubbed run read as proof about the account.
    expect(runScript(ARGS('refunds')).output).toMatch(/SYNTHETIC: a test seam is in use/);
  });
});

// ── Refunds ─────────────────────────────────────────────────────────────────

describe('stripe-test-mode-acts.sh --act refunds', () => {
  // Defect caught: the signup charge, a pre-rehearsal charge, a membership, a
  // registration or a payment the platform never made refunded in place of the
  // renewal and the donation the refund flow reads.
  it('dry run names the renewal charge and the donation charge, and changes nothing', () => {
    const r = runScript(ARGS('refunds'));
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/Would refund 1250 of the 2501 usd of renewal charge ch_renewal\./);
    expect(r.output).toMatch(/Would refund the whole 1500 usd of one-time donation charge ch_donation\./);
    expect(r.writes).toHaveLength(0);
    expect(r.account.charges.every((c) => c.amount_refunded === 0)).toBe(true);
  });

  it.skipIf(!HAS_PTY_DRIVER)('with APPLY refunds half the renewal and all of the donation, each read back and delivered', () => {
    const r = runScript([...ARGS('refunds'), '--apply'], { typed: 'APPLY' });
    expect(r.exitCode, r.output).toBe(0);
    expect(chargeIn(r.account, 'ch_renewal')).toMatchObject({ amount_refunded: 1250, refunded: false });
    expect(chargeIn(r.account, 'ch_donation')).toMatchObject({ amount_refunded: 1500, refunded: true });
    for (const other of ['ch_signup', 'ch_old_renewal', 'ch_membership', 'ch_registration', 'ch_foreign']) {
      expect(chargeIn(r.account, other).amount_refunded, other).toBe(0);
    }
    // Each refund carries an idempotency key naming its charge, so a retried
    // request cannot refund the same charge twice.
    const refunds = r.calls.filter((c) => c.includes('/v1/refunds'));
    expect(refunds).toHaveLength(2);
    expect(refunds[0]).toMatch(/Idempotency-Key: footbag-rehearsal-refund-partial-ch_renewal/);
    expect(refunds[1]).toMatch(/Idempotency-Key: footbag-rehearsal-refund-full-ch_donation/);
    expect(r.output).toMatch(/charge\.refunded evt_\d+ delivered: the partial refund of ch_renewal/);
    expect(r.output).toMatch(/charge\.refunded evt_\d+ delivered: the full refund of ch_donation/);
  });

  it.skipIf(!HAS_PTY_DRIVER)('refunds nothing when APPLY is not typed', () => {
    // Defect caught: money moved with nobody having confirmed it.
    const r = runScript([...ARGS('refunds'), '--apply'], { typed: 'apply' });
    expect(r.exitCode).toBe(1);
    expect(r.writes).toHaveLength(0);
  });

  it('reads both refunds as done on a re-run and makes neither again', () => {
    // Defect caught: a re-run refunding a second renewal or donation.
    const account = refundAccount();
    Object.assign(chargeIn(account, 'ch_renewal'), { amount_refunded: 1250 });
    Object.assign(chargeIn(account, 'ch_donation'), { amount_refunded: 1500, refunded: true });
    account.charges.push(charge('ch_second_donation', 'pi_second_donation', 900));
    account.sessions.push(session('cs_second_donation', 'pi_second_donation', { paymentId: 'pay_d2', memberId: 'member_a' }));
    account.lineItems.cs_second_donation = line('Donation');
    const r = runScript([...ARGS('refunds'), '--apply'], { account });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/Already done: renewal charge ch_renewal is partly refunded/);
    expect(r.output).toMatch(/Already done: donation charge ch_donation is fully refunded/);
    expect(r.writes).toHaveLength(0);
  });

  it('refuses, naming the step that makes one, when there is no renewal charge', () => {
    // Defect caught: a partial refund taken from some other charge when the
    // renewal step has not run, so the renewal-refund claim reads a wrong row.
    const account = refundAccount();
    account.invoices = account.invoices.filter((i) => i.id !== 'in_renewal');
    const r = runScript([...ARGS('refunds'), '--apply'], { account });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/no renewal charge since/);
    expect(r.writes).toHaveLength(0);
  });

  it.skipIf(!HAS_PTY_DRIVER)('fails when Stripe does not show the refund after it was made', () => {
    // Defect caught: a refund reported done from the write's own answer.
    const r = runScript([...ARGS('refunds'), '--apply'], { typed: 'APPLY', writeIgnored: true });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/does not show 1250 of ch_renewal refunded/);
  });

  it.skipIf(!HAS_PTY_DRIVER)('fails when the refund event is not delivered, while the refund stands', () => {
    // Defect caught: the read after it run against a platform that never heard.
    const r = runScript([...ARGS('refunds'), '--apply'], { typed: 'APPLY', pending: 1 });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/had not delivered the charge\.refunded for the partial refund of ch_renewal/);
    expect(chargeIn(r.account, 'ch_renewal').amount_refunded).toBe(1250);
  });
});

// ── Dispute ─────────────────────────────────────────────────────────────────

describe('stripe-test-mode-acts.sh --act dispute', () => {
  it.skipIf(!HAS_PTY_DRIVER)('closes the open dispute on a platform payment, never one on a payment the platform did not make', () => {
    // Defect caught: the wrong dispute accepted, irreversibly.
    const dry = runScript(ARGS('dispute'), { account: disputeAccount() });
    expect(dry.exitCode, dry.output).toBe(0);
    expect(dry.output).toMatch(/Would close dispute dp_ours/);
    expect(dry.writes).toHaveLength(0);

    const r = runScript([...ARGS('dispute'), '--apply'], { account: disputeAccount(), typed: 'APPLY' });
    expect(r.exitCode, r.output).toBe(0);
    const status = (id: string) => (r.account.disputes.find((d) => d.id === id) as Record<string, unknown>).status;
    expect(status('dp_ours')).toBe('lost');
    expect(status('dp_foreign')).toBe('needs_response');
    expect(r.output).toMatch(/charge\.dispute\.closed evt_\d+ delivered: the closing of dp_ours/);
  });

  it('reads a closed platform dispute as done, and refuses when there is none open', () => {
    // Defect caught: a re-run hunting for another dispute, or a run with no
    // dispute reporting success.
    const closed = disputeAccount();
    (closed.disputes[1] as Record<string, unknown>).status = 'lost';
    const done = runScript([...ARGS('dispute'), '--apply'], { account: closed });
    expect(done.exitCode, done.output).toBe(0);
    expect(done.output).toMatch(/Already done: dispute dp_ours is closed/);
    expect(done.writes).toHaveLength(0);

    const none = disputeAccount();
    none.disputes = none.disputes.filter((d) => d.id === 'dp_foreign');
    const r = runScript([...ARGS('dispute'), '--apply'], { account: none });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/no open dispute since .* 4000 0000 0000 0259/);
    expect(r.writes).toHaveLength(0);
  });

  it.skipIf(!HAS_PTY_DRIVER)('fails when Stripe does not read the dispute lost after closing it', () => {
    // Defect caught: a close reported done that Stripe did not hold.
    const r = runScript([...ARGS('dispute'), '--apply'], { account: disputeAccount(), typed: 'APPLY', writeIgnored: true });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/reads dispute dp_ours as needs_response after closing it/);
  });
});

// ── Subscription flags ──────────────────────────────────────────────────────

describe('stripe-test-mode-acts.sh --act subscription-flags', () => {
  const posts = (r: RunResult) => r.calls.filter((c) => c.includes('/v1/subscriptions/') && / -d /.test(c));

  it.skipIf(!HAS_PTY_DRIVER)('sets, clears and pauses the one eligible subscription, in that order', () => {
    // Defect caught: the member's own cancellation undone, a subscription the
    // platform never made touched, or the clear made before the set reached the
    // platform, which then drops one of the two as stale.
    const r = runScript([...ARGS('subscription-flags'), '--apply'], { account: subscriptionAccount(), typed: 'APPLY' });
    expect(r.exitCode, r.output).toBe(0);
    const p = posts(r);
    expect(p).toHaveLength(3);
    expect(p.every((c) => c.includes('/v1/subscriptions/sub_eligible '))).toBe(true);
    expect(p[0]).toMatch(/cancel_at_period_end=true/);
    expect(p[1]).toMatch(/cancel_at_period_end=false/);
    expect(p[2]).toMatch(/pause_collection\[behavior\]=keep_as_draft/);
    // Each write waited for its event's delivery before the next was made.
    const callIndex = (pattern: RegExp) => r.calls.findIndex((c) => pattern.test(c));
    const firstEventRead = callIndex(/type=customer\.subscription\.updated/);
    expect(firstEventRead).toBeGreaterThan(r.calls.indexOf(p[0]));
    expect(firstEventRead).toBeLessThan(r.calls.indexOf(p[1]));
    const updated = r.account.events.filter((e) => e.type === 'customer.subscription.updated');
    expect(updated).toHaveLength(3);
    const subs = Object.fromEntries(r.account.subscriptions.map((s) => [s.id, s]));
    expect(subs.sub_eligible).toMatchObject({ cancel_at_period_end: false, pause_collection: { behavior: 'keep_as_draft' } });
    expect(subs.sub_member_cancelled).toMatchObject({ cancel_at_period_end: true, pause_collection: null });
    expect(subs.sub_foreign).toMatchObject({ pause_collection: null });
    expect(subs.sub_old).toMatchObject({ pause_collection: null });
    expect(subs.sub_paused_elsewhere).toMatchObject({ cancel_at_period_end: false, pause_collection: { behavior: 'void' } });
  });

  it.skipIf(!HAS_PTY_DRIVER)('resumes after the flag was set, clearing and pausing only', () => {
    // Defect caught: a re-run after a stop part way setting the flag on a
    // second subscription, or leaving the first one flagged for good.
    const account = subscriptionAccount();
    const eligible = account.subscriptions.find((s) => s.id === 'sub_eligible') as Record<string, unknown>;
    eligible.cancel_at_period_end = true;
    (eligible.metadata as Record<string, string>).footbag_rehearsal_step = 'flag_set';
    account.events.push({ id: 'evt_prior', type: 'customer.subscription.updated', created: AFTER, pending_webhooks: 0, data: { object: JSON.parse(JSON.stringify(eligible)) } });
    const r = runScript([...ARGS('subscription-flags'), '--apply'], { account, typed: 'APPLY' });
    expect(r.exitCode, r.output).toBe(0);
    const p = posts(r);
    expect(p).toHaveLength(2);
    expect(p[0]).toMatch(/sub_eligible .*cancel_at_period_end=false/);
    expect(p[1]).toMatch(/sub_eligible .*pause_collection/);
  });

  it('reads a paused subscription as done, and refuses when none is eligible', () => {
    // Defect caught: a re-run pausing a second donation, or a run with nothing
    // eligible reporting success.
    const account = subscriptionAccount();
    const eligible = account.subscriptions.find((s) => s.id === 'sub_eligible') as Record<string, unknown>;
    eligible.pause_collection = { behavior: 'keep_as_draft' };
    (eligible.metadata as Record<string, string>).footbag_rehearsal_step = 'paused';
    const done = runScript([...ARGS('subscription-flags'), '--apply'], { account });
    expect(done.exitCode, done.output).toBe(0);
    expect(done.output).toMatch(/Already done: subscription sub_eligible/);
    expect(done.writes).toHaveLength(0);

    const none = subscriptionAccount();
    none.subscriptions = none.subscriptions.filter((s) => s.id !== 'sub_eligible');
    const r = runScript([...ARGS('subscription-flags'), '--apply'], { account: none });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/no active subscription since .* start one more recurring donation/);
    expect(r.writes).toHaveLength(0);
  });

  it.skipIf(!HAS_PTY_DRIVER)('stops before clearing when the setting was not delivered', () => {
    // Defect caught: the clear sent while the set is still undelivered, so the
    // platform applies them out of order and records neither change.
    const r = runScript([...ARGS('subscription-flags'), '--apply'], { account: subscriptionAccount(), typed: 'APPLY', pending: 1 });
    expect(r.exitCode).toBe(1);
    expect(posts(r)).toHaveLength(1);
    expect(r.output).toMatch(/re-run to resume/);
  });
});
