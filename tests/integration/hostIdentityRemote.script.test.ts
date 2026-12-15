/**
 * scripts/internal/host-identity-remote.sh, the root-side body that tells every
 * host-reaching operator script which environment the host it reached records.
 *
 * Every refusal of a mistargeted run rests on this answer, and every other suite
 * stands in for it with a canned reply, so here the real body runs: directly
 * against fixture env files, and once end to end behind the shared library's
 * check through a stand-in client that does what the host does (consume the
 * password line as sudo would, run the rest in bash).
 *
 * The env file holds the host's whole secret set; the body exists to answer
 * with four non-secret values and nothing else.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BODY = path.join(REPO_ROOT, 'scripts', 'internal', 'host-identity-remote.sh');
const LIB = path.join(REPO_ROOT, 'scripts', 'lib', 'host-env-remote.sh');

const SECRET = 'session-secret-fixture-value';

let root: string;
let n = 0;

beforeAll(() => {
  root = createScratchDir('host-identity-remote');
});
afterAll(() => removeScratch(root));

function envFile(lines: string[]): string {
  const file = path.join(root, `env-${++n}`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function answer(file: string) {
  const res = spawnSync('bash', [BODY], {
    encoding: 'utf-8',
    env: { ...process.env, HOST_ENV_PATH: file },
    ...SPAWN_GUARD,
  });
  return res;
}

/** The values between the sentinels, as the shared library reads them. */
function parsed(stdout: string) {
  const lines = stdout.split('\n');
  const after = (marker: string) => lines[lines.indexOf(marker) + 1];
  return { env: after('---FOOTBAG-HOST-ENV---'), url: after('---FOOTBAG-HOST-URL---') };
}

function adapters(stdout: string) {
  const lines = stdout.split('\n');
  const after = (marker: string) => lines[lines.indexOf(marker) + 1];
  return {
    ses: after('---FOOTBAG-HOST-SES-ADAPTER---'),
    payment: after('---FOOTBAG-HOST-PAYMENT-ADAPTER---'),
  };
}

describe('host-identity-remote.sh answers which environment the host records', () => {
  it('answers the environment, the address and the two adapters, and nothing of the secrets beside them', () => {
    // Defect caught: a restore deciding whether mail and payments are armed by
    // fetching the whole secret file, or reading them wrong and restoring onto
    // a host that would mail real members.
    const res = answer(envFile([
      `SESSION_SECRET=${SECRET}`,
      'FOOTBAG_ENV=staging',
      'SES_ADAPTER=live',
      'PUBLIC_BASE_URL=https://staging.example.invalid',
      'PAYMENT_ADAPTER=stub',
      `AWS_SECRET_ACCESS_KEY=${SECRET}`,
    ]));
    expect(res.status, res.stderr).toBe(0);
    expect(parsed(res.stdout)).toEqual({ env: 'staging', url: 'https://staging.example.invalid' });
    expect(adapters(res.stdout)).toEqual({ ses: 'live', payment: 'stub' });
    expect(res.stdout).not.toContain(SECRET);
    expect(res.stdout.trim().split('\n')).toHaveLength(11);
  });

  it('answers the address the deploy smokes, apart from the base address', () => {
    // Defect caught: the deploy smoking www while the host is given it early,
    // reading the legacy site or the notice instead of the release.
    const res = answer(envFile([
      'FOOTBAG_ENV=production',
      'PUBLIC_BASE_URL=https://www.example.invalid',
      'SMOKE_BASE_URL=https://preview.example.invalid',
    ]));
    const lines = res.stdout.split('\n');
    expect(lines[lines.indexOf('---FOOTBAG-HOST-SMOKE-URL---') + 1]).toBe('https://preview.example.invalid');
    expect(parsed(res.stdout).url).toBe('https://www.example.invalid');
  });

  it('takes the last assignment, as the services reading the file do', () => {
    // A file edited by appending carries both lines; answering the first would
    // confirm the environment the host has stopped being.
    const res = answer(envFile(['FOOTBAG_ENV=staging', 'FOOTBAG_ENV=production']));
    expect(parsed(res.stdout).env).toBe('production');
  });

  it('matches the whole name, never a longer one that starts with it', () => {
    const res = answer(envFile(['FOOTBAG_ENV_PREVIOUS=production', 'FOOTBAG_ENV=staging']));
    expect(parsed(res.stdout).env).toBe('staging');
    const none = answer(envFile(['FOOTBAG_ENV_PREVIOUS=production']));
    expect(parsed(none.stdout).env).toBe('');
  });

  it('keeps an address whose query carries an equals sign whole', () => {
    const res = answer(envFile(['FOOTBAG_ENV=staging', 'PUBLIC_BASE_URL=https://x.example.invalid/?a=b']));
    expect(parsed(res.stdout).url).toBe('https://x.example.invalid/?a=b');
  });

  it('answers empty, not an error, for a host that records nothing yet', () => {
    // What an unrecorded host means is the caller's rule; the body only reports.
    const res = answer(envFile(['OTHER=1']));
    expect(res.status).toBe(0);
    expect(parsed(res.stdout)).toEqual({ env: '', url: '' });
    expect(adapters(res.stdout)).toEqual({ ses: '', payment: '' });
  });

  it('refuses a missing env file rather than answering empty', () => {
    const res = answer(path.join(root, 'absent-env'));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('does not exist or is unreadable');
    expect(res.stdout).not.toContain('---FOOTBAG-HOST-ENV---');
  });
});

describe('the shared check, answered by the real body', () => {
  const stub = () => {
    const file = path.join(root, 'ssh');
    fs.writeFileSync(file, '#!/usr/bin/env bash\nIFS= read -r _password\nexec bash\n', { mode: 0o755 });
    return file;
  };

  function ask(target: string, file: string) {
    return spawnSync('bash', ['-c',
      `source "${LIB}"; HOST_SSH_OPTS=(-o BatchMode=yes); HOST_SSH_BIN="${stub()}"; SUDO_PASS=pw; ` +
      `require_host_is footbag-${target} ${target} "${file}"`], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
  }

  it('confirms a host recording the target, and refuses one recording the other or none', () => {
    const staging = envFile(['FOOTBAG_ENV=staging']);
    const ok = ask('staging', staging);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stderr).toContain('host confirmed: footbag-staging records FOOTBAG_ENV=staging');

    const wrong = ask('production', staging);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain('records FOOTBAG_ENV=staging, but this run is --target production');

    const blank = ask('staging', envFile(['OTHER=1']));
    expect(blank.status).toBe(1);
    expect(blank.stderr).toContain('records no FOOTBAG_ENV');
  });

  it('hands the caller the adapter settings the host records, empty for one it does not', () => {
    // Defect caught: the restore's armed-adapter refusal reading empty values
    // for a host whose mail is live, and restoring onto it.
    const file = envFile(['FOOTBAG_ENV=staging', 'SES_ADAPTER=live']);
    const res = spawnSync('bash', ['-c',
      `source "${LIB}"; HOST_SSH_OPTS=(-o BatchMode=yes); HOST_SSH_BIN="${stub()}"; SUDO_PASS=pw; ` +
      `require_host_is footbag-staging staging "${file}" && echo "ses=[$HOST_SES_ADAPTER] pay=[$HOST_PAYMENT_ADAPTER]"`], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('ses=[live] pay=[]');
  });

  it('hands the caller the smoke address the host records, empty for one that records none', () => {
    // Defect caught: the smoke address recorded on the host but never read, so
    // the deploy smokes www in the rehearsal and fails on the legacy site.
    const read = (lines: string[]) => spawnSync('bash', ['-c',
      `source "${LIB}"; HOST_SSH_OPTS=(-o BatchMode=yes); HOST_SSH_BIN="${stub()}"; SUDO_PASS=pw; ` +
      `require_host_is footbag-production production "${envFile(lines)}" && echo "smoke=[$HOST_SMOKE_BASE_URL] base=[$HOST_PUBLIC_BASE_URL]"`], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    const both = read(['FOOTBAG_ENV=production', 'PUBLIC_BASE_URL=https://www.example.invalid', 'SMOKE_BASE_URL=https://preview.example.invalid']);
    expect(both.status, both.stderr).toBe(0);
    expect(both.stdout).toContain('smoke=[https://preview.example.invalid] base=[https://www.example.invalid]');
    const none = read(['FOOTBAG_ENV=production', 'PUBLIC_BASE_URL=https://www.example.invalid']);
    expect(none.stdout).toContain('smoke=[] base=[https://www.example.invalid]');

    // Defect caught: an answer whose smoke line is missing read as the next
    // marker, which the deploy would then try to smoke.
    const short = path.join(root, 'ssh-short');
    fs.writeFileSync(short, [
      '#!/usr/bin/env bash',
      'cat >/dev/null',
      'printf "%s\\n" ---FOOTBAG-HOST-ENV--- production ---FOOTBAG-HOST-URL--- https://www.example.invalid ---FOOTBAG-HOST-SMOKE-URL--- ---FOOTBAG-HOST-SES-ADAPTER--- "" ---FOOTBAG-END---',
    ].join('\n'), { mode: 0o755 });
    const cut = spawnSync('bash', ['-c',
      `source "${LIB}"; HOST_SSH_OPTS=(-o BatchMode=yes); HOST_SSH_BIN="${short}"; SUDO_PASS=pw; ` +
      'require_host_is footbag-production production && echo "smoke=[$HOST_SMOKE_BASE_URL]"'], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    expect(cut.stdout, cut.stderr).toContain('smoke=[]');
  });
});
