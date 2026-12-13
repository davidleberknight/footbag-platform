/**
 * scripts/rehearse-stripe-dunning.sh: the dunning rehearsal on the payment
 * rehearsal's test clock, on pre-cutover production in Stripe test mode.
 *
 * A real run reads the production-live marker from AWS and a test key from the
 * terminal, then calls the Stripe API. Each has a stand-in here: the script's
 * aws and curl seams. The curl stand-in is a small Stripe of its own, holding a
 * clock, one subscription, its customer and their cards in a state file, so a
 * run's reads see what its earlier writes and clock advances left, and every
 * call is recorded.
 *
 * What these pin: each refusal (a live or unknown marker, a live key, no
 * terminal, no rehearsal clock or several, a customer off the clock, a
 * subscription the platform did not make or that cannot be dunned) beside the
 * run it lets through; that a dry run and an unconfirmed run change nothing;
 * that the apply attaches the failing card once, makes it the subscription's
 * own, advances the clock in two steps and waits on each; that the verdict is
 * the subscription's status read back; and that a re-run neither attaches a
 * second card nor moves a canceled rehearsal.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SETSID = requireToolInCI('setsid', '--version');

const SCRIPT = join(process.cwd(), 'scripts/rehearse-stripe-dunning.sh');
const LINK_SCRIPT = join(process.cwd(), 'scripts/link-stripe-test-clock.sh');
const TEST_KEY = 'sk_test_synthetic';
const CLOCK = 'clock_gold000000000b';
const OTHER_CLOCK = 'clock_gold000000000z';
const CUSTOMER = 'cus_gold00000000000c';
const SUB = 'sub_gold00000000000d';
const MEMBER_ID = 'member_gold0000000000000000000a';
const CHECKOUT_CARD = 'pm_gold0000000004242';
const REHEARSAL = 'footbag payment rehearsal';
// The clock stands where the operator left it after the renewal step, and the
// next renewal falls later in the same year.
const FROZEN = 1863000000;
const RENEWAL = 1891500000;
// Three hours past the renewal, so the draft invoice has been charged once.
const FIRST_TARGET = 1891510800;
// Sixteen days past the renewal, beyond the sandbox's fourteen days of retries.
const FINAL_TARGET = 1892882400;

let dir: string;
let caseCounter = 0;

function exe(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o755 });
}

// The Stripe stand-in. Each call is logged as "<METHOD> <path> <data...>", and
// each advance applies the next outcome in the state's list to the subscription.
const STRIPE_STUB = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ARGV, args.join(' ') + '\n');
let out = '', url = '', get = false; const data = [];
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === '-o') out = args[++i];
  else if (a === '--config') fs.appendFileSync(process.env.FAKE_CONFIGS, args[++i] + '\n');
  else if (a === '-d') data.push(args[++i]);
  else if (a === '-G') get = true;
  else if (a.startsWith('https://api.stripe.com/')) url = a;
}
const method = get || data.length === 0 ? 'GET' : 'POST';
const path = url.replace('https://api.stripe.com', '');
fs.appendFileSync(process.env.FAKE_CURL_LOG, [method, path, ...data].join(' ') + '\n');
const st = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf-8'));
const field = (k) => (data.find((d) => d.startsWith(k + '=')) || '').slice(k.length + 1);
const card = (id) => st.cards.find((c) => c.id === id) || null;
const subView = () => ({ ...st.sub, default_payment_method: card(st.sub.default_payment_method) });
let body;
let m;
if (method === 'GET' && path === '/v1/test_helpers/test_clocks') {
  body = { data: st.clocks, has_more: false };
} else if ((m = path.match(/^\/v1\/test_helpers\/test_clocks\/([^/]+)\/advance$/))) {
  st.clock.frozen_time = Number(field('frozen_time'));
  st.clock.status = 'advancing';
  st.pollsLeft = st.advancingPolls;
  const next = st.outcomes[st.advances] || {};
  st.advances += 1;
  if (next.status) st.sub.status = next.status;
  if (next.invoice) st.sub.latest_invoice = next.invoice;
  // What the advance set off, each still to be delivered to the endpoint.
  const raised = (type, object) => st.events.push({ id: 'evt_' + st.events.length, type, pending_webhooks: st.pendingDeliveries, data: { object } });
  if (next.status === 'past_due') raised('invoice.payment_failed', st.sub.latest_invoice);
  if (next.status === 'canceled') raised('customer.subscription.deleted', { id: st.sub.id });
  body = st.clock;
} else if (method === 'GET' && path === '/v1/events') {
  body = { data: st.events.filter((e) => e.type === field('type')).map((e) => ({ ...e })) };
  for (const e of st.events) if (e.pending_webhooks > 0) e.pending_webhooks -= 1;
} else if ((m = path.match(/^\/v1\/test_helpers\/test_clocks\/([^/]+)$/))) {
  if (st.clock.status === 'advancing') {
    if (st.pollsLeft > 0) st.pollsLeft -= 1; else st.clock.status = 'ready';
  }
  body = m[1] === st.clock.id ? st.clock : { error: { message: 'No such test clock' } };
} else if (method === 'GET' && path === '/v1/subscriptions') {
  body = { data: field('test_clock') === st.clock.id ? st.subsOnClock : [] };
} else if ((m = path.match(/^\/v1\/subscriptions\/([^/]+)$/))) {
  if (method === 'POST') st.sub.default_payment_method = field('default_payment_method');
  body = subView();
} else if ((m = path.match(/^\/v1\/customers\/([^/]+)\/payment_methods$/))) {
  body = { data: st.cards.filter((c) => c.customer === m[1]) };
} else if ((m = path.match(/^\/v1\/customers\/([^/]+)$/))) {
  body = st.customer;
} else if (path === '/v1/payment_methods/pm_card_chargeCustomerFail/attach') {
  const c = { id: 'pm_fail' + st.cards.length, object: 'payment_method', livemode: false, customer: field('customer'), card: { last4: '0341' } };
  st.cards.push(c);
  body = c;
} else {
  body = { error: { message: 'unrouted ' + method + ' ' + path } };
}
fs.writeFileSync(process.env.FAKE_STATE, JSON.stringify(st));
fs.writeFileSync(out, JSON.stringify(body));
`;

beforeAll(() => {
  dir = createScratchDir('rehearse-stripe-dunning');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  exe(join(bin, 'curl'), STRIPE_STUB);
  exe(join(bin, 'aws-marker'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$FAKE_AWS_LOG"',
    'echo "$FAKE_MARKER"; exit "$FAKE_MARKER_RC"',
    '',
  ].join('\n'));
});

afterAll(() => removeScratch(dir));

interface StripeState {
  clocks: Array<Record<string, unknown>>;
  clock: Record<string, unknown>;
  subsOnClock: Array<Record<string, unknown>>;
  sub: Record<string, unknown>;
  customer: Record<string, unknown>;
  cards: Array<Record<string, unknown>>;
  outcomes: Array<{ status?: string; invoice?: Record<string, unknown> }>;
  advancingPolls: number;
  events: Array<Record<string, unknown>>;
  pendingDeliveries: number;
}

const renewalInvoice = (status: string) => ({
  id: 'in_gold000000000000e', billing_reason: 'subscription_cycle', status, created: RENEWAL, attempt_count: 1,
});

// A rehearsal ready to dun: an active subscription, paid by the card Checkout
// set as its own, whose renewal fails and whose retries then run out.
function state(over: Partial<StripeState> = {}): StripeState {
  const clock = { id: CLOCK, object: 'test_helpers.test_clock', livemode: false, name: REHEARSAL, status: 'ready', frozen_time: FROZEN };
  return {
    clocks: [clock],
    clock,
    subsOnClock: [{ id: SUB }],
    sub: {
      id: SUB, object: 'subscription', livemode: false, status: 'active', test_clock: CLOCK, customer: CUSTOMER,
      metadata: { memberId: MEMBER_ID, paymentId: 'pay_gold' },
      default_payment_method: CHECKOUT_CARD,
      items: { data: [{ current_period_end: RENEWAL }] },
      latest_invoice: { id: 'in_gold000000000000f', billing_reason: 'subscription_create', status: 'paid', created: RENEWAL - 31536000 },
    },
    customer: { id: CUSTOMER, object: 'customer', livemode: false, test_clock: CLOCK },
    cards: [{ id: CHECKOUT_CARD, object: 'payment_method', livemode: false, customer: CUSTOMER, card: { last4: '4242' } }],
    outcomes: [
      { status: 'past_due', invoice: renewalInvoice('open') },
      { status: 'canceled', invoice: renewalInvoice('uncollectible') },
    ],
    advancingPolls: 1,
    // Each event reads one pending delivery on its first listing, then none.
    events: [],
    pendingDeliveries: 1,
    ...over,
  };
}

interface RunOptions {
  stripe?: StripeState;
  marker?: string;
  markerRc?: number;
  key?: string | null;
  noTerminal?: boolean;
  typed?: string;
  waitSecs?: number;
  pollSecs?: string;
}

interface RunResult {
  exitCode: number;
  output: string;
  calls: string[];
  argv: string;
  configs: string[];
  stripe: StripeState;
}

function runScript(args: string[], opts: RunOptions = {}): RunResult {
  caseCounter += 1;
  const f = (name: string) => join(dir, `${name}-${caseCounter}`);
  for (const n of ['curl', 'argv', 'aws', 'configs']) writeFileSync(f(n), '');
  writeFileSync(f('state'), JSON.stringify({ ...(opts.stripe ?? state()), advances: 0, pollsLeft: 0 }));
  const bin = join(dir, 'bin');
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    ...awsIdentityStubEnv(dir),
    FOOTBAG_STRIPE_DUNNING_CURL_BIN: join(bin, 'curl'),
    FOOTBAG_STRIPE_DUNNING_AWS_BIN: join(bin, 'aws-marker'),
    FOOTBAG_STRIPE_DUNNING_POLL_SECS: opts.pollSecs ?? '0',
    // Well above what a passing case needs; a case about the bound sets it to 0.
    FOOTBAG_STRIPE_DUNNING_WAIT_SECS: String(opts.waitSecs ?? 30),
    FAKE_CURL_LOG: f('curl'), FAKE_ARGV: f('argv'), FAKE_AWS_LOG: f('aws'), FAKE_CONFIGS: f('configs'), FAKE_STATE: f('state'),
    FAKE_MARKER: opts.marker ?? 'false', FAKE_MARKER_RC: String(opts.markerRc ?? 0),
  };
  if (opts.key !== null) env.FOOTBAG_STRIPE_DUNNING_KEY_VALUE = opts.key ?? TEST_KEY;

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
  const lines = (p: string) => readFileSync(p, 'utf-8').split('\n').filter((l) => l.trim() !== '');
  return {
    exitCode: result.status ?? 1,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    calls: lines(f('curl')),
    argv: readFileSync(f('argv'), 'utf-8'),
    configs: lines(f('configs')),
    stripe: JSON.parse(readFileSync(f('state'), 'utf-8')) as StripeState,
  };
}

const DRY = ['--target', 'production'];
const APPLY = [...DRY, '--apply'];
const mutating = (r: RunResult) => r.calls.filter((c) => c.startsWith('POST '));
const advances = (r: RunResult) => mutating(r).filter((c) => c.includes('/advance'));

describe('rehearse-stripe-dunning.sh: arguments', () => {
  it('rejects an unknown argument', () => {
    const r = runScript(['--bogus']);
    expect(r.exitCode).toBe(2);
    expect(r.output).toMatch(/unknown argument/);
  });

  it('refuses every target but production and a clock that is not a clock id', () => {
    // Defect caught: a malformed invocation reads as a failed rehearsal (exit 1),
    // so a caller cannot tell a mistyped command from a run that found a problem.
    const staging = runScript(['--target', 'staging']);
    expect(staging.exitCode).toBe(2);
    expect(staging.output).toMatch(/--target must be production/);
    const badClock = runScript([...DRY, '--clock', 'sub_x;rm']);
    expect(badClock.exitCode).toBe(2);
    expect(badClock.output).toMatch(/--clock must be a test clock id/);
    expect(runScript(['--target']).exitCode).toBe(2);
    expect([...staging.calls, ...badClock.calls]).toEqual([]);
  });

  it('refuses a poll interval that is not a whole number before reaching Stripe or AWS', () => {
    // Defect caught: a mistyped tunable used as given, so the run loops on a
    // bad interval. Checked after the jq lookup, so it is a failure (exit 1).
    const r = runScript(DRY, { pollSecs: 'soon' });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/must be whole numbers/);
    expect(r.calls).toEqual([]);
  });
});

describe('rehearse-stripe-dunning.sh: the marker, the terminal and the key', () => {
  it('refuses a marker that is not exactly false, or cannot be read, before calling Stripe', () => {
    // After go-live production holds real donors; a failed read taken as
    // "before launch" would run a rehearsal on a live platform.
    for (const [marker, markerRc] of [['true', 0], ['False', 0], ['', 0], ['AccessDenied', 255]] as const) {
      const r = runScript(DRY, { marker, markerRc });
      expect(r.exitCode, marker).toBe(1);
      expect(r.output, marker).toMatch(/production-live marker/);
      expect(r.calls, marker).toEqual([]);
    }
  });

  it('says on stderr that a seam is in use, and a dry run reads but changes nothing', () => {
    const r = runScript(DRY);
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/SYNTHETIC: FOOTBAG_STRIPE_DUNNING_CURL_BIN is set/);
    expect(r.output).toMatch(/nothing was changed: re-run with --apply/);
    // Reads happened, so the guards were really exercised, and none was a write.
    expect(r.calls.length).toBeGreaterThan(3);
    expect(mutating(r)).toEqual([]);
    expect(r.stripe.sub.default_payment_method).toBe(CHECKOUT_CARD);
  });

  it.skipIf(!SETSID)('refuses without a terminal when no synthetic key is supplied', () => {
    const r = runScript(DRY, { key: null, noTerminal: true });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/no terminal/);
    expect(r.calls).toEqual([]);
  });

  it('refuses a live key and anything that is not a test secret key, before calling Stripe', () => {
    for (const key of ['sk_live_synthetic', 'rk_live_synthetic', 'rk_test_synthetic', 'not-a-key']) {
      const r = runScript(DRY, { key });
      expect(r.exitCode, key).toBe(1);
      expect(r.calls, key).toEqual([]);
    }
  });
});

describe('rehearse-stripe-dunning.sh: which subscription', () => {
  it('finds the clock by the name the test-clock link gives it', () => {
    // A rename on either side leaves the rehearsal with no clock to find.
    const linkSource = readFileSync(LINK_SCRIPT, 'utf-8');
    const thisSource = readFileSync(SCRIPT, 'utf-8');
    expect(linkSource).toContain(`-d name="${REHEARSAL}"`);
    expect(thisSource).toContain(`REHEARSAL_CLOCK_NAME="${REHEARSAL}"`);
  });

  it('refuses no rehearsal clock, or two without --clock, and --clock picks one', () => {
    const other = { id: OTHER_CLOCK, livemode: false, name: REHEARSAL, status: 'ready', frozen_time: FROZEN };
    const none = runScript(DRY, { stripe: state({ clocks: [{ ...other, name: 'someone else' }] }) });
    expect(none.exitCode).toBe(1);
    expect(none.output).toMatch(/no test clock is named 'footbag payment rehearsal'/);
    const two = runScript(DRY, { stripe: state({ clocks: [state().clock, other] }) });
    expect(two.exitCode).toBe(1);
    expect(two.output).toContain(`2 test clocks are named 'footbag payment rehearsal' (${CLOCK} ${OTHER_CLOCK})`);
    const named = runScript([...DRY, '--clock', CLOCK], { stripe: state({ clocks: [state().clock, other] }) });
    expect(named.exitCode, named.output).toBe(0);
    expect(named.calls).toContain(`GET /v1/subscriptions test_clock=${CLOCK} status=all limit=10`);
    expect([...none.calls, ...two.calls, ...named.calls].filter((c) => c.startsWith('POST'))).toEqual([]);
  });

  it('refuses a clock holding no subscription or two', () => {
    for (const subsOnClock of [[], [{ id: SUB }, { id: 'sub_gold0000000000x' }]]) {
      const r = runScript(DRY, { stripe: state({ subsOnClock }) });
      expect(r.exitCode, String(subsOnClock.length)).toBe(1);
      expect(r.output).toMatch(new RegExp(`holds ${subsOnClock.length} subscriptions`));
    }
  });

  it('refuses a customer not on the clock, a live-mode subscription, and one the platform did not make', () => {
    // Each would dun something other than the rehearsal's own donation.
    const offClock = runScript(DRY, { stripe: state({ customer: { id: CUSTOMER, livemode: false, test_clock: null } }) });
    expect(offClock.exitCode).toBe(1);
    expect(offClock.output).toMatch(/is not a test-mode customer on test clock/);
    const live = state();
    live.sub.livemode = true;
    expect(runScript(DRY, { stripe: live }).output).toMatch(/did not return test-mode subscription/);
    const foreign = state();
    foreign.sub.metadata = {};
    const f = runScript(DRY, { stripe: foreign });
    expect(f.exitCode).toBe(1);
    expect(f.output).toMatch(/carries no platform member id/);
  });

  it('refuses a subscription that is neither active nor past due', () => {
    const s = state();
    s.sub.status = 'incomplete';
    const r = runScript(APPLY, { stripe: s });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/reads incomplete, not active or past due/);
    expect(mutating(r)).toEqual([]);
  });
});

describe('rehearse-stripe-dunning.sh: --apply', () => {
  it('changes nothing without a typed APPLY', () => {
    const r = runScript(APPLY);
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/not confirmed/);
    expect(mutating(r)).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('makes the failing card the subscription\'s own, steps the clock through dunning, and reads it canceled', () => {
    const r = runScript(APPLY, { typed: 'APPLY' });
    expect(r.exitCode, r.output).toBe(0);
    // A card added only to the customer is never charged: the subscription
    // pays with its own default, so the update must name the attached card.
    expect(mutating(r)).toEqual([
      `POST /v1/payment_methods/pm_card_chargeCustomerFail/attach customer=${CUSTOMER}`,
      `POST /v1/subscriptions/${SUB} default_payment_method=pm_fail1`,
      `POST /v1/test_helpers/test_clocks/${CLOCK}/advance frozen_time=${FIRST_TARGET}`,
      `POST /v1/test_helpers/test_clocks/${CLOCK}/advance frozen_time=${FINAL_TARGET}`,
    ]);
    // It waited on each advance: the clock read advancing once, then ready.
    const firstAdvance = r.calls.indexOf(mutating(r)[2]!);
    expect(r.calls[firstAdvance + 1]).toBe(`GET /v1/test_helpers/test_clocks/${CLOCK}`);
    expect(r.calls[firstAdvance + 2]).toBe(`GET /v1/test_helpers/test_clocks/${CLOCK}`);
    expect(r.output).toMatch(/went past due when its renewal failed, then Stripe canceled it/);
    // The key went into a curl config, never an argument, and the config is gone.
    expect(r.argv).toContain('--config');
    expect(r.argv).not.toContain(TEST_KEY);
    expect(r.configs.length).toBeGreaterThan(0);
    for (const c of r.configs) expect(existsSync(c)).toBe(false);
  });

  it.skipIf(!HAS_PTY_DRIVER)('fails naming the state when the retries end without a cancellation', () => {
    // A sandbox set to leave the subscription past due would otherwise pass as
    // a completed rehearsal, and the platform read would fail with no cause.
    const r = runScript(APPLY, { typed: 'APPLY', stripe: state({ outcomes: [{ status: 'past_due', invoice: renewalInvoice('open') }, {}] }) });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/past the retry window, subscription sub_gold00000000000d reads past_due with its latest invoice open/);
    expect(advances(r)).toHaveLength(2);
  });

  it.skipIf(!HAS_PTY_DRIVER)('stops after the renewal when the failing card was not charged', () => {
    const r = runScript(APPLY, { typed: 'APPLY', stripe: state({ outcomes: [{ status: 'active', invoice: renewalInvoice('paid') }] }) });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/after the renewal, subscription sub_gold00000000000d reads active with its latest invoice paid, not past_due/);
    expect(advances(r)).toHaveLength(1);
  });

  it.skipIf(!HAS_PTY_DRIVER)('waits for the failed charge to reach the platform before running out the retries, and for the cancellation after', () => {
    // A cancellation the platform records first makes it ignore the failure,
    // so the subscription never reads past due there and the read fails. The
    // account already holds delivered events about another subscription, which
    // say nothing about this one.
    const r = runScript(APPLY, {
      typed: 'APPLY',
      stripe: state({
        events: [
          { id: 'evt_other0', type: 'invoice.payment_failed', pending_webhooks: 0, data: { object: { id: 'in_other00000000000' } } },
          { id: 'evt_other1', type: 'customer.subscription.deleted', pending_webhooks: 0, data: { object: { id: 'sub_other0000000000' } } },
        ],
      }),
    });
    expect(r.exitCode, r.output).toBe(0);
    const at = (c: string) => r.calls.indexOf(c);
    const failedReads = r.calls.map((c, i) => ({ c, i })).filter(({ c }) => c === 'GET /v1/events type=invoice.payment_failed limit=100');
    const finalAdvance = at(`POST /v1/test_helpers/test_clocks/${CLOCK}/advance frozen_time=${FINAL_TARGET}`);
    // Read while still pending, read again once delivered, and only then advanced.
    expect(failedReads).toHaveLength(2);
    expect(failedReads[1]!.i).toBeLessThan(finalAdvance);
    expect(r.calls.lastIndexOf('GET /v1/events type=customer.subscription.deleted limit=100')).toBeGreaterThan(finalAdvance);
  });

  it.skipIf(!HAS_PTY_DRIVER)('does not run out the retries while the failed charge is undelivered', () => {
    const r = runScript(APPLY, { typed: 'APPLY', waitSecs: 0, stripe: state({ advancingPolls: 0 }) });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/had not delivered the invoice\.payment_failed for the failed renewal charge on in_gold000000000000e/);
    expect(advances(r)).toEqual([`POST /v1/test_helpers/test_clocks/${CLOCK}/advance frozen_time=${FIRST_TARGET}`]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('gives up on a clock that never finishes advancing, naming it', () => {
    const r = runScript(APPLY, { typed: 'APPLY', waitSecs: 0, stripe: state({ advancingPolls: 1000 }) });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/was still advancing after 0 seconds/);
    expect(advances(r)).toHaveLength(1);
  });
});

describe('rehearse-stripe-dunning.sh: a re-run', () => {
  it('reports a canceled subscription done and changes nothing', () => {
    // Reached without a typed APPLY: there is nothing left to confirm.
    const s = state();
    s.sub.status = 'canceled';
    s.events = [{ id: 'evt_gold0', type: 'customer.subscription.deleted', pending_webhooks: 0, data: { object: { id: SUB } } }];
    const r = runScript(APPLY, { stripe: s });
    expect(r.exitCode, r.output).toBe(0);
    expect(r.output).toMatch(/already reads canceled at Stripe/);
    expect(mutating(r)).toEqual([]);
  });

  it('does not report a canceled subscription done while its cancellation never reached the platform', () => {
    // The read that follows would then fail with nothing saying why.
    const s = state();
    s.sub.status = 'canceled';
    const r = runScript(APPLY, { stripe: s, waitSecs: 0 });
    expect(r.exitCode).toBe(1);
    expect(r.output).toMatch(/had not delivered the customer\.subscription\.deleted/);
    expect(mutating(r)).toEqual([]);
  });

  it.skipIf(!HAS_PTY_DRIVER)('does not attach the failing card again when it is already the subscription\'s', () => {
    const s = state();
    s.cards.push({ id: 'pm_fail1', livemode: false, customer: CUSTOMER, card: { last4: '0341' } });
    s.sub.default_payment_method = 'pm_fail1';
    const r = runScript(APPLY, { typed: 'APPLY', stripe: s });
    expect(r.exitCode, r.output).toBe(0);
    expect(mutating(r).filter((c) => !c.includes('/advance'))).toEqual([]);
    expect(advances(r)).toHaveLength(2);
  });

  it.skipIf(!HAS_PTY_DRIVER)('reuses a failing card already on the customer rather than attaching another', () => {
    // A run stopped between the attach and the update leaves the card on the
    // customer; attaching again would leave two.
    const s = state();
    s.cards.push({ id: 'pm_fail1', livemode: false, customer: CUSTOMER, card: { last4: '0341' } });
    const r = runScript(APPLY, { typed: 'APPLY', stripe: s });
    expect(r.exitCode, r.output).toBe(0);
    expect(mutating(r).filter((c) => !c.includes('/advance'))).toEqual([`POST /v1/subscriptions/${SUB} default_payment_method=pm_fail1`]);
    expect(r.stripe.cards).toHaveLength(2);
  });

  it.skipIf(!HAS_PTY_DRIVER)('carries on from the retry window when the renewal already failed', () => {
    // Stopped after the first step: a second renewal step would push the clock
    // a whole year on and dun the following year's invoice instead.
    const s = state({ outcomes: [{ status: 'canceled', invoice: renewalInvoice('uncollectible') }] });
    s.cards.push({ id: 'pm_fail1', livemode: false, customer: CUSTOMER, card: { last4: '0341' } });
    s.sub.default_payment_method = 'pm_fail1';
    s.sub.status = 'past_due';
    s.sub.latest_invoice = renewalInvoice('open');
    s.sub.items = { data: [{ current_period_end: RENEWAL + 31536000 }] };
    s.clock.frozen_time = FIRST_TARGET;
    s.events = [{ id: 'evt_gold0', type: 'invoice.payment_failed', pending_webhooks: 0, data: { object: renewalInvoice('open') } }];
    const r = runScript(APPLY, { typed: 'APPLY', stripe: s });
    expect(r.exitCode, r.output).toBe(0);
    expect(mutating(r)).toEqual([`POST /v1/test_helpers/test_clocks/${CLOCK}/advance frozen_time=${FINAL_TARGET}`]);
    expect(r.output).toMatch(/went past due when its renewal failed/);
  });
});
