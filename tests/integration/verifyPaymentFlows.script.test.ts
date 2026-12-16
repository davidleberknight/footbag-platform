/**
 * scripts/verify-payment-flows.sh: the read the readiness sitting takes after
 * each Stripe test-mode act, from the platform's rows (through the host
 * diagnostics) and from Stripe (with the key Parameter Store holds).
 *
 * Its three seams stand in for the host diagnostics, the aws CLI's key read
 * and curl, so nothing reaches a host, AWS or Stripe.
 *
 * What these pin: a flow passes only when every claim holds on both halves,
 * and each claim Stripe holds can fail it on its own; a host read that did not
 * finish, or proved nothing, is never a pass; a live key never reaches Stripe;
 * the key never reaches an argument list; and the reads that need no Stripe
 * object never read the key.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/verify-payment-flows.sh');
const TEST_KEY = 'rk_test_synthetic';
const SINCE = '2026-11-30T10:00:00Z';

let dir: string;
let responses: string;

beforeEach(() => {
  dir = createScratchDir('verify-payment-flows');
  responses = join(dir, 'responses');
  mkdirSync(responses);
  // The host diagnostics stand-in: records its arguments, prints DIAG_OUT and
  // exits with DIAG_RC.
  writeFileSync(join(dir, 'diag'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'diag.log'))}`,
    `cat ${JSON.stringify(join(dir, 'diag.out'))}`,
    `exit "$(cat ${JSON.stringify(join(dir, 'diag.rc'))})"`,
    '',
  ].join('\n'));
  // The aws stand-in: records its arguments and prints the key Parameter Store holds.
  writeFileSync(join(dir, 'aws'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'aws.log'))}`,
    `cat ${JSON.stringify(join(dir, 'key'))}`,
    '',
  ].join('\n'));
  // The curl stand-in: records its arguments and the config it was handed,
  // and answers each Stripe path from responses/<path with / as _>.json, with
  // the status in the matching .status file (200 when there is none).
  writeFileSync(join(dir, 'curl'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'curl.log'))}`,
    'OUT=""; URL=""; prev=""',
    'for arg in "$@"; do',
    '  [[ "$prev" == "-o" ]] && OUT="$arg"',
    `  [[ "$prev" == "--config" ]] && cat "$arg" >> ${JSON.stringify(join(dir, 'configs.log'))}`,
    '  case "$arg" in https://api.stripe.com/*) URL="$arg" ;; esac',
    '  prev="$arg"',
    'done',
    'name="${URL#https://api.stripe.com/}"; name="${name//\\//_}"; name="${name//\\?/_}"',
    `f=${JSON.stringify(responses)}/"$name"`,
    'if [[ -f "$f.json" ]]; then cat "$f.json" > "$OUT"; else echo \'{"error":{"message":"No such object"}}\' > "$OUT"; fi',
    'if [[ -f "$f.status" ]]; then cat "$f.status"; elif [[ -f "$f.json" ]]; then printf 200; else printf 404; fi',
    '',
  ].join('\n'));
  for (const f of ['diag', 'aws', 'curl']) chmodSync(join(dir, f), 0o755);
  writeFileSync(join(dir, 'key'), `${TEST_KEY}\n`);
  host(0, []);
});
afterEach(() => removeScratch(dir));

/** What the host read prints: its claim and ID lines, and its exit. */
function host(rc: number, lines: string[]): void {
  writeFileSync(join(dir, 'diag.out'), lines.map((l) => `${l}\n`).join(''));
  writeFileSync(join(dir, 'diag.rc'), String(rc));
}
/** Stripe's answer for one path, e.g. "v1/charges/ch_1". */
function stripe(path: string, body: unknown, status?: number): void {
  const name = path.replace(/\//g, '_').replace(/\?/g, '_');
  writeFileSync(join(responses, `${name}.json`), JSON.stringify(body));
  if (status !== undefined) writeFileSync(join(responses, `${name}.status`), String(status));
}
function run(flow: string, extra: string[] = []) {
  const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--flow', flow, '--since', SINCE, ...extra], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      FOOTBAG_PAYMENT_FLOWS_DIAG_BIN: join(dir, 'diag'),
      FOOTBAG_PAYMENT_FLOWS_AWS_BIN: join(dir, 'aws'),
      FOOTBAG_PAYMENT_FLOWS_CURL_BIN: join(dir, 'curl'),
    },
    ...SPAWN_GUARD,
  });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), stdout: r.stdout ?? '' };
}
const log = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf-8') : '');
const PASS = (claim: string) => `CHECK PASS ${claim}`;

describe('the arguments', () => {
  it.each([
    ['a target other than production', ['--target', 'staging', '--flow', 'settled', '--since', SINCE]],
    ['a flow it does not know', ['--target', 'production', '--flow', 'refund-everything', '--since', SINCE]],
    ['a time that is not a UTC timestamp', ['--target', 'production', '--flow', 'settled', '--since', 'yesterday']],
  ])('refuses %s before reading anything', (_label, args) => {
    // Defect caught: a read of staging, or of a window it cannot state,
    // passed as proof of production's flow.
    const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', env: { ...process.env, FOOTBAG_PAYMENT_FLOWS_DIAG_BIN: join(dir, 'diag') }, ...SPAWN_GUARD });
    expect(r.status).toBe(2);
    expect(log('diag.log')).toBe('');
  });
});

describe("the platform's half", () => {
  // Defect caught: a flow Stripe holds nothing for passes without its claims
  // being read, or reads the Stripe key it does not need.
  it('passes a flow the host proves, reading no key and calling no Stripe', () => {
    host(0, [PASS('a subscription went past due'), 'PAYMENT FLOW dunning OK']);
    const r = run('dunning');
    expect(r.status, r.out).toBe(0);
    expect(log('diag.log').trim()).toBe(`--target production payment-flows dunning --since ${SINCE}`);
    expect(log('aws.log')).toBe('');
    expect(log('curl.log')).toBe('');
  });
  // Defect caught: the one live charge before launch is read by asking Stripe
  // with the live key, or refused because production holds a live key.
  it('reads the live canary from the host alone, never reading the key or calling Stripe', () => {
    host(0, [PASS('exactly one one-time donation settled since then (1 did)'), 'PAYMENT FLOW live-canary OK']);
    const r = run('live-canary');
    expect(r.status, r.out).toBe(0);
    expect(log('diag.log').trim()).toBe(`--target production payment-flows live-canary --since ${SINCE}`);
    expect(log('aws.log')).toBe('');
    expect(log('curl.log')).toBe('');
  });
  it('fails naming each claim the host could not prove', () => {
    // Defect caught: a flow the host reported not proved reads as done.
    host(3, [PASS('one'), 'CHECK FAIL the dispute raised a work-queue item', 'PAYMENT FLOW dispute NOT PROVED: 1 claim(s) failed']);
    const r = run('dispute');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('not proved: the dispute raised a work-queue item');
  });
  it('fails on a failed claim even when the host read exits 0', () => {
    // Defect caught: a host read that lost its exit status (a truncated
    // stream, a wrapper that swallows it) reads as a pass over a failed claim.
    host(0, [PASS('one'), 'CHECK FAIL the dispute raised a work-queue item']);
    const r = run('dispute');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('not proved: the dispute raised a work-queue item');
  });
  it.each([
    ['did not finish', 1, [PASS('one')]],
    ['printed no claim at all', 0, ['PAYMENT FLOW settled OK']],
    ['said not proved but named no claim', 3, [PASS('one')]],
  ])('fails when the host read %s', (_label, rc, lines) => {
    // Defect caught: a host read that broke, or checked nothing, reads as a pass.
    host(rc, lines);
    expect(run('settled').status).toBe(1);
  });
  it('refuses an object name Stripe cannot be asked for', () => {
    // Defect caught: a value from the database written into a Stripe path.
    host(0, [PASS('one'), 'ID SESSION ../../v1/customers']);
    expect(run('key-reload').status).toBe(1);
    expect(log('curl.log')).toBe('');
  });
});

describe("Stripe's half", () => {
  const ONE_TIME = [PASS('a membership purchase succeeded'), 'ID MEMBERSHIP_SESSION cs_test_m', 'ID DONATION_SESSION cs_test_d'];
  function oneTimeStripe(methods: string[], description: string, items = 1) {
    stripe('v1/checkout/sessions/cs_test_m', { id: 'cs_test_m', payment_method_types: methods });
    stripe('v1/checkout/sessions/cs_test_d/line_items', { data: Array.from({ length: items }, () => ({ description })) });
  }

  it('passes one-time payments when checkout offered cards only and the line item reads Donation, keeping the key out of every argv', () => {
    // Defect caught: the Stripe half never read, or the key exposed to any
    // process listing on the workstation.
    host(0, ONE_TIME);
    oneTimeStripe(['card'], 'Donation');
    const r = run('one-time', ['--profile', 'footbag-operator']);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('CHECK PASS checkout offered cards only');
    expect(log('curl.log')).toContain('https://api.stripe.com/v1/checkout/sessions/cs_test_m');
    expect(log('configs.log')).toContain(`user = "${TEST_KEY}:"`);
    expect(log('curl.log') + log('aws.log') + log('diag.log')).not.toContain(TEST_KEY);
    expect(log('aws.log')).toContain('ssm get-parameter --name /footbag/production/secrets/stripe_secret_key --with-decryption');
  });
  it.each([
    ['checkout offered another method', ['card', 'link'], 'Donation', 1],
    ['the line item carries member text', ['card'], 'Donation from a member', 1],
    ['the donation has a second line item', ['card'], 'Donation', 2],
  ])('fails one-time payments when %s', (_label, methods, description, items) => {
    // Defect caught: a checkout that could settle days later, or a donor's
    // words on Stripe's line item, reads as correct.
    host(0, ONE_TIME);
    oneTimeStripe(methods, description, items);
    expect(run('one-time').status).toBe(1);
  });
  it('fails when the host names no object for a claim only Stripe holds', () => {
    // Defect caught: a Stripe claim skipped because the host found nothing to read.
    host(0, [PASS('a membership purchase succeeded'), 'ID MEMBERSHIP_SESSION cs_test_m']);
    oneTimeStripe(['card'], 'Donation');
    const r = run('one-time');
    expect(r.status).toBe(1);
    expect(r.out).toContain('the host named no DONATION_SESSION');
  });

  it.each([
    ['sk_live_real', 'a live secret key'],
    ['rk_live_real', 'a live restricted key'],
    ['not-a-key', 'something that is not a key'],
  ])('never calls Stripe when Parameter Store holds %s', (key, _label) => {
    // Defect caught: a read made with a live key against the live account.
    host(0, ONE_TIME);
    writeFileSync(join(dir, 'key'), `${key}\n`);
    expect(run('one-time').status).toBe(1);
    expect(log('curl.log')).toBe('');
  });

  it('reads the note as the comment on the subscription, by its hash, and fails on another', () => {
    // Defect caught: a donor's note that never reached Stripe reads as carried;
    // or a comment that differs only in its last character (a trailing space or
    // newline dropped on the way) reads as the same note.
    const note = 'for the club — à bientôt';
    const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    host(0, [PASS('active'), 'ID SUBSCRIPTION sub_1', `ID NOTE_SHA256 ${sha(note)}`]);
    stripe('v1/subscriptions/sub_1', { metadata: { comment: note } });
    expect(run('recurring-signup').status).toBe(0);
    stripe('v1/subscriptions/sub_1', { metadata: { comment: 'something else' } });
    expect(run('recurring-signup').status).toBe(1);
    stripe('v1/subscriptions/sub_1', { metadata: { comment: `${note}\n` } });
    expect(run('recurring-signup').status).toBe(1);
  });

  it('reads the renewal invoice currency and the settled intent, failing on either', () => {
    // Defect caught: a renewal booked in the wrong currency, or recording an
    // intent that never settled, reads as booked; or a renewal booked in the
    // right currency failing the check, because the platform stores the code
    // upper case and Stripe reports it lower case, so the claim can never pass.
    host(0, [PASS('two rows'), 'ID SUBSCRIPTION sub_r', `ID NOTE_SHA256 ${createHash('sha256').update('n', 'utf8').digest('hex')}`,
      'ID RENEWAL_INVOICE in_2', 'ID RENEWAL_CURRENCY USD', 'ID RENEWAL_INTENT pi_2']);
    stripe('v1/subscriptions/sub_r', { metadata: { comment: 'n' } });
    stripe('v1/invoices/in_2', { currency: 'usd' });
    stripe('v1/payment_intents/pi_2', { status: 'succeeded' });
    expect(run('renewal').status).toBe(0);
    stripe('v1/invoices/in_2', { currency: 'eur' });
    expect(run('renewal').status).toBe(1);
    stripe('v1/invoices/in_2', { currency: 'usd' });
    stripe('v1/payment_intents/pi_2', { status: 'requires_payment_method' });
    expect(run('renewal').status).toBe(1);
  });

  it('reads the cancellation flag on every subscription the host named', () => {
    // Defect caught: one of two cancellations never reached Stripe.
    host(0, [PASS('flag set'), 'ID CANCEL_AT_PERIOD_END sub_a', 'ID CANCEL_AT_PERIOD_END sub_b']);
    stripe('v1/subscriptions/sub_a', { cancel_at_period_end: true });
    stripe('v1/subscriptions/sub_b', { cancel_at_period_end: true });
    expect(run('cancellation').status).toBe(0);
    stripe('v1/subscriptions/sub_b', { cancel_at_period_end: false });
    expect(run('cancellation').status).toBe(1);
  });

  it('reads one charge partly and one wholly refunded, failing a partial that reads whole', () => {
    // Defect caught: the platform's partial refund matched to a charge Stripe
    // refunded in full, or the reverse.
    host(0, [PASS('refunds'), 'ID PARTIAL_CHARGE ch_p', 'ID FULL_CHARGE ch_f']);
    stripe('v1/charges/ch_p', { amount: 1000, amount_refunded: 400, refunded: false });
    stripe('v1/charges/ch_f', { amount: 1000, amount_refunded: 1000, refunded: true });
    expect(run('refunds').status).toBe(0);
    stripe('v1/charges/ch_p', { amount: 1000, amount_refunded: 1000, refunded: true });
    expect(run('refunds').status).toBe(1);
    // The whole amount back reads as full whatever the flag says.
    stripe('v1/charges/ch_p', { amount: 1000, amount_refunded: 1000, refunded: false });
    expect(run('refunds').status).toBe(1);
  });

  it('reads that the checkout made after the key change reached Stripe', () => {
    // Defect caught: a reloaded key read as working with no checkout at Stripe.
    host(0, [PASS('a checkout'), 'ID SESSION cs_test_k']);
    stripe('v1/checkout/sessions/cs_test_k', { id: 'cs_test_k' });
    expect(run('key-reload').status).toBe(0);
    host(0, [PASS('a checkout'), 'ID SESSION cs_test_missing']);
    expect(run('key-reload').status).toBe(1);
  });

  it('passes key-revoked only when Stripe refuses the key, asking the host nothing', () => {
    // Defect caught: a rolled key read as revoked while it still works.
    stripe('v1/charges_limit=1', { error: { message: 'Expired API Key provided' } }, 401);
    const refused = run('key-revoked');
    expect(refused.status, refused.out).toBe(0);
    expect(log('diag.log')).toBe('');
    stripe('v1/charges_limit=1', { data: [] }, 200);
    expect(run('key-revoked').status).toBe(1);
  });

  it.each([
    ['key-revoked', [], '/v1/charges?limit=1'],
    ['key-reload', [PASS('a checkout'), 'ID SESSION cs_test_k'], '/v1/checkout/sessions/cs_test_k'],
  ])('names the request and curl\'s own cause in the closing report when %s cannot reach Stripe', (flow, lines, path) => {
    // Defect caught: a network failure on the way to Stripe ends FAILED with a
    // closing report that names no request and no cause (or a blank status),
    // so the operator chases a Stripe refusal that never happened.
    host(0, lines as string[]);
    // Behaves as real curl does: silent mode (-s) also hides the error line
    // unless --show-error (-S) is given with it, so the cause reaches the
    // report only when the script asks curl to show its errors.
    writeFileSync(join(dir, 'curl'), [
      '#!/usr/bin/env bash',
      'silent=0; show=0',
      'for a in "$@"; do',
      '  case "$a" in',
      '    --silent) silent=1 ;;',
      '    --show-error) show=1 ;;',
      '    --*) ;;',
      '    -*) [[ "$a" == *s* ]] && silent=1; [[ "$a" == *S* ]] && show=1 ;;',
      '  esac',
      'done',
      '(( silent == 0 || show == 1 )) && echo "curl: (6) Could not resolve host: api.stripe.com" >&2',
      'exit 6',
      '',
    ].join('\n'));
    const r = run(flow);
    expect(r.status, r.out).toBe(1);
    const report = r.out.slice(r.out.indexOf('==== Closing report'));
    expect(report).toContain(`the request to ${path} failed before Stripe answered`);
    expect(report).toContain('Could not resolve host');
  });
});
