/**
 * Contract tests for scripts/verify-queue-addresses.sh: every work-queue area
 * address in one production run, each taken off the SES suppression list and
 * then sent one message, and the treasurer's address taken off the list alone.
 *
 * What carries the risk: an address skipped or misspelled, so an area's group
 * receives nothing and nobody knows; mail sent to an address still suppressed;
 * a message sent to the treasurer, who is not a work-queue group; and a
 * failure on one address read as a pass for the run.
 *
 * Both child scripts are stand-ins, named through the script's test seams,
 * which log the arguments they were given and answer with a chosen status.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/verify-queue-addresses.sh');

let dir: string;
let log: string;

beforeEach(() => {
  dir = createScratchDir('verify-queue-addresses');
  log = join(dir, 'calls.log');
});
afterEach(() => removeScratch(dir));

/** A stand-in that logs its name and arguments, and exits `status` when one
 *  of them is `failFor`. */
function child(name: string, failFor: string, status: number): string {
  const path = join(dir, name);
  writeFileSync(path, [
    '#!/usr/bin/env bash',
    `echo "${name} $*" >> ${JSON.stringify(log)}`,
    `[[ " $* " == *" ${failFor || 'none'} "* ]] && exit ${status}`,
    'exit 0',
  ].join('\n') + '\n');
  return path;
}

function run(args: string[], fail: { remove?: string; send?: string; status?: number } = {}) {
  const status = fail.status ?? 1;
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    input: '',
    env: {
      ...process.env,
      FOOTBAG_CR_REPORT_TO: '',
      VERIFY_QUEUE_REMOVE_BIN: child('remove', fail.remove ?? '', status),
      VERIFY_QUEUE_SEND_BIN: child('send', fail.send ?? '', status),
    },
    ...SPAWN_GUARD,
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
const calls = () => (existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n') : []);

const AREAS = ['finance', 'membership', 'platform', 'sanctioning', 'freestyle', 'moderation'];
const removal = (address: string) => `remove --target production --address ${address}`;
const send = (address: string) =>
  `send --profile footbag-production-runtime --read-profile footbag-operator --inbox ${address}`;

/** Every call a whole run makes, in order. */
const WHOLE = [
  ...AREAS.flatMap((a) => [removal(`queue-${a}@footbag.org`), send(`queue-${a}@footbag.org`)]),
  removal('ifpa-treasurer@footbag.org'),
];

describe('verify-queue-addresses.sh', () => {
  // Defect caught: an area address left out or sent to before it was cleared,
  // or a test message sent to the treasurer.
  it('clears then mails each area address, and only clears the treasurer', () => {
    const r = run(['--target', 'production']);
    expect(r.status, r.out).toBe(0);
    expect(calls()).toEqual(WHOLE);
    expect(r.out).toMatch(/all six work-queue area addresses/);
    for (const seam of ['VERIFY_QUEUE_REMOVE_BIN', 'VERIFY_QUEUE_SEND_BIN']) expect(r.out).toContain(seam);
  });

  // Defect caught: mail sent to an address still on the suppression list, one
  // bad address leaving the rest untried, or a run that passed with one failed.
  it('sends nothing to an address it could not clear, tries the rest, and fails naming it', () => {
    const bad = 'queue-platform@footbag.org';
    const r = run(['--target', 'production'], { remove: bad });
    expect(r.status).toBe(1);
    expect(calls()).toEqual(WHOLE.filter((c) => c !== send(bad)));
    expect(r.out).toMatch(new RegExp(`^ {2}- ${bad}: .*not.*list.*exit 1`, 'm'));
    expect(r.out).not.toMatch(/queue-finance@footbag\.org: .*exit/);
    expect(r.out).not.toMatch(/all six work-queue area addresses/);
  });

  it('fails when a send or the treasurer is refused, naming the address', () => {
    for (const [fail, address] of [
      [{ send: 'queue-moderation@footbag.org' }, 'queue-moderation@footbag.org'],
      [{ remove: 'ifpa-treasurer@footbag.org' }, 'ifpa-treasurer@footbag.org'],
    ] as const) {
      writeFileSync(log, '');
      const r = run(['--target', 'production'], fail);
      expect(r.status, address).toBe(1);
      expect(calls(), address).toEqual(WHOLE);
      expect(r.out, address).toMatch(new RegExp(`^ {2}- ${address}: .*exit 1`, 'm'));
    }
  });

  // Defect caught: Ctrl-C at one prompt only moves the run on to the next.
  it('stops at once when a child was interrupted', () => {
    for (const status of [129, 130, 143]) {
      writeFileSync(log, '');
      const r = run(['--target', 'production'], { send: 'queue-finance@footbag.org', status });
      expect(r.status).toBe(status);
      expect(calls()).toEqual(WHOLE.slice(0, 2));
    }
    writeFileSync(log, '');
    const cleared = run(['--target', 'production'], { remove: 'queue-finance@footbag.org', status: 130 });
    expect(cleared.status).toBe(130);
    expect(calls()).toEqual(WHOLE.slice(0, 1));
  });

  // Defect caught: real mail sent from a run that named no environment, the
  // wrong one, or asked for a confirmation in advance.
  it('refuses anything but --target production, reaching neither child', () => {
    for (const args of [[], ['--target'], ['--target', 'staging'], ['--target', 'production', '--yes']]) {
      const r = run(args);
      expect(r.status, args.join(' ')).toBe(2);
      expect(calls(), args.join(' ')).toEqual([]);
    }
  });
});
