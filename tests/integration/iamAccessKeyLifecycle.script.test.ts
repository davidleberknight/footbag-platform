/**
 * scripts/lib/iam-access-key.sh — the refusals around minting and retiring a
 * live IAM access key.
 *
 * Several identities in this estate authenticate with long-lived access keys,
 * because a Lightsail host has no instance role. Minting one by hand leaves
 * things to remember afterwards: record it in the vault before installing,
 * shred the file, and come back later to cut the predecessor. Every one of
 * those failures is silent, and the worst leaves
 * either a live credential that exists in the account and in no record, or a
 * rotation that ends with two live keys and retires nothing.
 *
 * What is pinned here is the part that protects a credential rather than the
 * part that installs one:
 *
 *   - nothing is minted when there is no terminal to display it on, and the
 *     check happens before the create call rather than before the print, so a
 *     captured session cannot leave an orphan key behind;
 *   - a second key is never minted by accident, because two live keys is a
 *     rotation and a rotation is deliberate;
 *   - a key that was minted and then abandoned is deleted rather than left
 *     active, and a key that was installed successfully is not;
 *   - a retirement touches only a key the named identity actually holds, never
 *     the last one it has, and never deletes what is still active, so the
 *     documented deactivate-then-delete order is enforced rather than
 *     remembered.
 *
 * The aws CLI is stubbed through the library's own seam, so nothing here
 * touches an account.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const LIB = join(process.cwd(), 'scripts/lib/iam-access-key.sh');

let stubDir: string;

beforeEach(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'footbag-test-iamkey-'));
});

afterEach(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

/**
 * An aws stub that answers the two list shapes the library asks for, mints a
 * fixed pair, and records every invocation so a test can assert what was
 * called. The library asks for a count when deciding whether it may mint, and
 * for id/status rows when deciding whether it may retire, so the stub picks its
 * answer off the --query argument exactly as the real CLI would. A rotation
 * refused at the two-key limit also asks for the ids of the inactive keys.
 */
function awsStub(opts: { existingKeys?: number; keyRows?: string; inactiveIds?: string } = {}): string {
  const existingKeys = opts.existingKeys ?? 0;
  const keyRows = opts.keyRows ?? '';
  const inactiveIds = opts.inactiveIds ?? '';
  const path = join(stubDir, 'aws-stub.sh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      `echo "$*" >> "${join(stubDir, 'calls.log')}"`,
      'case "$2" in',
      '  list-access-keys)',
      '    case "$*" in',
      `      *length*) echo "${existingKeys}";;`,
      `      *Inactive*) printf '%b' "${inactiveIds}";;`,
      `      *) printf '%b' "${keyRows}";;`,
      '    esac;;',
      '  create-access-key) printf "AKIAFAKE\\tsecret-value-not-real\\n";;',
      '  update-access-key) exit 0;;',
      '  delete-access-key) exit 0;;',
      'esac',
      'exit 0',
    ].join('\n'),
    'utf-8',
  );
  chmodSync(path, 0o755);
  return path;
}

/** Drive the library directly: source it, then run one snippet against it. */
function runSnippet(
  snippet: string,
  opts: { existingKeys?: number; keyRows?: string; inactiveIds?: string; extraEnv?: Record<string, string> } = {},
) {
  const script = join(stubDir, 'case.sh');
  writeFileSync(
    script,
    ['#!/usr/bin/env bash', 'set -uo pipefail', `source "${LIB}"`, snippet].join('\n'),
    'utf-8',
  );
  const result = spawnSync('bash', [script], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: { ...process.env, IAM_KEY_AWS_BIN: awsStub(opts), ...opts.extraEnv },
    ...SPAWN_GUARD,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function calls(): string[] {
  const log = join(stubDir, 'calls.log');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf-8').trim().split('\n');
}

describe('access key provisioning refusals', () => {
  it('mints nothing when there is no terminal to show the secret on', () => {
    const r = runSnippet(
      'iam_key_provision footbag-staging-cwagent-publisher aws-entry 0; echo "rc=$?"',
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('no terminal to show the new access key on');
    expect(calls().some((c) => c.includes('create-access-key'))).toBe(false);
  });

  it('ignores an exported delivery mode, so a vault rotation still needs a terminal', () => {
    // A value left in the operator's shell would otherwise mint a shared
    // credential that is never shown and never recorded in the vault.
    const r = runSnippet(
      'iam_key_provision footbag-staging-cwagent-publisher aws-entry 0; echo "rc=$?"',
      { extraEnv: { IAM_KEY_DELIVERY: 'install' } },
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('no terminal to show the new access key on');
    expect(calls().some((c) => c.includes('create-access-key'))).toBe(false);
  });

  it('refuses a second key unless a rotation was asked for, and names the rotation path', () => {
    const r = runSnippet(
      'iam_key_provision footbag-staging-cwagent-publisher aws-entry 0; echo "rc=$?"',
      { existingKeys: 1 },
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('already holds 1 access key');
    expect(r.stderr).toContain('rotation');
    expect(calls().some((c) => c.includes('create-access-key'))).toBe(false);
  });

  it('refuses a third key on a rotation, because two is the account limit', () => {
    const r = runSnippet(
      'iam_key_provision footbag-staging-cwagent-publisher aws-entry 1; echo "rc=$?"',
      { existingKeys: 2 },
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('already holds two access keys');
    expect(r.stderr).not.toContain('--delete');
    expect(calls().some((c) => c.includes('create-access-key'))).toBe(false);
  });

  it('names --delete and the key when the older of two keys is already inactive', () => {
    // Defect caught: an operator whose older key is already deactivated is
    // told to retire it, re-runs the retire step, is told it is already
    // inactive, and is left with no named step that unblocks the rotation.
    const r = runSnippet(
      'iam_key_provision footbag-staging-cwagent-publisher aws-entry 1; echo "rc=$?"',
      { existingKeys: 2, inactiveIds: 'AKIAOLD\\n' },
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('Already inactive: AKIAOLD.');
    expect(r.stderr).toContain('--delete <key-id>');
    expect(calls().some((c) => c.includes('create-access-key'))).toBe(false);
  });

  it('says plainly when it is running against a stub', () => {
    const r = runSnippet('iam_key_provision u e 0 || true');
    expect(r.stderr).toContain('SYNTHETIC');
  });
});

/**
 * The second delivery, where the caller writes the secret into a local
 * credentials profile in the same run and no human ever reads it. The human
 * operator lifecycle is the only caller, and it is the only one by design: a
 * person's own access key is deliberately never copied into the shared vault,
 * so the vault prompt would be asking the operator to break the custody rule.
 *
 * Three properties carry the safety here. Nothing is displayed, which is what
 * lets the terminal requirement drop. Nothing is confirmed, because there is
 * no record for the operator to make. And the credential stays in the state
 * that an unfinished run withdraws, so a caller whose install fails does not
 * leave a live key behind — which is the whole reason the vault branch had a
 * confirmation in the first place.
 */
describe('access key provisioning, install delivery', () => {
  it('mints with no terminal attached, because nothing is displayed', () => {
    const r = runSnippet(
      [
        'IAM_KEY_DELIVERY=install',
        'iam_key_provision footbag-staging-cwagent-publisher "" 0; echo "rc=$?"',
      ].join('\n'),
    );
    expect(r.stdout, r.stderr).toContain('rc=0');
    expect(r.stderr).not.toContain('no terminal to show the new access key on');
    expect(calls().some((c) => c.includes('create-access-key'))).toBe(true);
  });

  it('never prints the secret, on either stream', () => {
    const r = runSnippet(
      [
        'IAM_KEY_DELIVERY=install',
        'iam_key_provision footbag-staging-cwagent-publisher "" 0',
      ].join('\n'),
    );
    expect(r.stdout).not.toContain('secret-value-not-real');
    expect(r.stderr).not.toContain('secret-value-not-real');
    expect(r.stdout).toContain('AKIAFAKE');
  });

  it('asks for no vault confirmation, so an unattended caller is not left hanging', () => {
    // Asserted on the return code rather than on the absence of the prompt.
    // The prompt goes to the terminal device, which a spawned test does not
    // have, so a run that DID take the vault branch would also print nothing
    // here — and would then withdraw the key for want of an answer. The
    // difference between the two is entirely in the status.
    const r = runSnippet(
      [
        'IAM_KEY_DELIVERY=install',
        'iam_key_provision footbag-staging-cwagent-publisher "" 0; echo "rc=$?"',
      ].join('\n'),
    );
    expect(r.stdout, r.stderr).toContain('rc=0');
    expect(r.stderr).not.toContain('Not vaulted');
  });

  it('leaves the credential in the state an unfinished run withdraws', () => {
    // The vault branch ends at `vaulted`, which cleanup deliberately keeps,
    // because the operator has written the secret somewhere this code cannot
    // edit. Install delivery has made no such record, so it must end one step
    // earlier or a caller that fails between minting and writing leaves a live
    // key in the account and nowhere else.
    const r = runSnippet(
      [
        'IAM_KEY_DELIVERY=install',
        'iam_key_provision footbag-staging-cwagent-publisher "" 0; echo "rc=$?"',
        'echo "state=${IAM_KEY_STATE}"',
        'iam_key_cleanup',
      ].join('\n'),
    );
    expect(r.stdout, r.stderr).toContain('rc=0');
    expect(r.stdout).toContain('state=minted');
    expect(r.stderr).toContain('is being deleted');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(true);
  });

  it('keeps the key once the caller reports the install landed', () => {
    const r = runSnippet(
      [
        'IAM_KEY_DELIVERY=install',
        'iam_key_provision footbag-staging-cwagent-publisher "" 0; echo "rc=$?"',
        'iam_key_commit',
        'iam_key_cleanup',
      ].join('\n'),
    );
    expect(r.stdout, r.stderr).toContain('rc=0');
    expect(r.stderr).not.toContain('is being deleted');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(false);
  });

  it('refuses an unrecognised delivery before reading anything', () => {
    // Falling through to the vault branch would show a secret the caller meant
    // to keep off the screen, so a typo is a refusal rather than a default.
    const r = runSnippet(
      [
        'IAM_KEY_DELIVERY=intall',
        'iam_key_provision footbag-staging-cwagent-publisher "" 0; echo "rc=$?"',
      ].join('\n'),
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain("IAM_KEY_DELIVERY is 'intall'");
    expect(calls()).toHaveLength(0);
  });

  it('retires the last key when the caller has said that is the intent', () => {
    // The default refusal is written for a rotation, where cutting the only
    // credential leaves a working identity unable to authenticate. Two callers
    // want the opposite outcome and say so: an identity being stood down is
    // supposed to end with nothing, and one being re-onboarded has a retired
    // key in the way of the fresh one that the two-key account limit would
    // otherwise turn into a refusal.
    const r = runSnippet(
      'IAM_KEY_ALLOW_LAST=1 iam_key_retire someone AKIAONE deactivate; echo "rc=$?"',
      { keyRows: 'AKIAONE\\tActive\\n' },
    );
    expect(r.stdout, r.stderr).toContain('rc=0');
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(true);
  });

  it('still refuses the last key by default, so forgetting the flag is safe', () => {
    const r = runSnippet('iam_key_retire someone AKIAONE deactivate; echo "rc=$?"', {
      keyRows: 'AKIAONE\\tActive\\n',
    });
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('no active key');
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(false);
  });

  it('still refuses to delete an active key even when the last one is allowed', () => {
    // The two guards are independent. Permission to end with nothing is not
    // permission to skip the deactivate-then-delete order, which is what makes
    // the irreversible step the second one.
    const r = runSnippet(
      'IAM_KEY_ALLOW_LAST=1 iam_key_retire someone AKIAONE delete; echo "rc=$?"',
      { keyRows: 'AKIAONE\\tActive\\n' },
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('still active');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(false);
  });

  it('still refuses a second key unless a rotation was asked for', () => {
    const r = runSnippet(
      [
        'IAM_KEY_DELIVERY=install',
        'iam_key_provision footbag-staging-cwagent-publisher "" 0; echo "rc=$?"',
      ].join('\n'),
      { existingKeys: 1 },
    );
    expect(r.stdout).toContain('rc=1');
    expect(calls().some((c) => c.includes('create-access-key'))).toBe(false);
  });
});

describe('access key cleanup', () => {
  it('deletes a key that was minted and never recorded anywhere', () => {
    const r = runSnippet(
      [
        'IAM_KEY_AKID=AKIAFAKE',
        'IAM_KEY_USER=footbag-staging-cwagent-publisher',
        'IAM_KEY_STATE=minted',
        'iam_key_cleanup',
      ].join('\n'),
    );
    expect(r.stderr).toContain('is being deleted');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(true);
  });

  it('never deletes a key the operator has already vaulted, whatever went wrong after', () => {
    const r = runSnippet(
      [
        'IAM_KEY_AKID=AKIAFAKE',
        'IAM_KEY_USER=footbag-staging-cwagent-publisher',
        'IAM_KEY_STATE=vaulted',
        'iam_key_cleanup',
      ].join('\n'),
    );
    expect(r.stderr).toContain('NOT being deleted');
    expect(r.stderr).toContain('AKIAFAKE');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(false);
  });

  it('leaves an installed key alone, so a successful install is not undone on exit', () => {
    const r = runSnippet(
      [
        'IAM_KEY_AKID=AKIAFAKE',
        'IAM_KEY_USER=footbag-staging-cwagent-publisher',
        'IAM_KEY_STATE=minted',
        'iam_key_commit',
        'iam_key_cleanup',
      ].join('\n'),
    );
    expect(r.stderr).not.toContain('is being deleted');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(false);
  });

  it('does nothing at all when no key was ever minted', () => {
    const r = runSnippet('iam_key_cleanup');
    expect(r.stderr).not.toContain('is being deleted');
    expect(calls()).toHaveLength(0);
  });

  it('deletes once and reports once when the handler runs twice', () => {
    // The callers install this on EXIT, INT and TERM, and a trapped INT does not
    // terminate bash: the handler runs, the script resumes, the next command fails
    // under set -e, and the EXIT handler runs the same branch again. The second
    // pass cannot delete an already-deleted key, so it reported a key the run had
    // successfully removed as one the operator must chase by hand.
    const r = runSnippet(
      [
        'IAM_KEY_AKID=AKIAFAKE',
        'IAM_KEY_USER=footbag-staging-cwagent-publisher',
        'IAM_KEY_STATE=minted',
        'iam_key_cleanup',
        'iam_key_cleanup',
      ].join('\n'),
    );
    expect(calls().filter((c) => c.includes('delete-access-key'))).toHaveLength(1);
    expect(r.stderr.match(/is being deleted/g) ?? []).toHaveLength(1);
    expect(r.stderr).not.toMatch(/COULD NOT DELETE IT/);
  });

  it('reports a vaulted key once, not on every pass of the handler', () => {
    const r = runSnippet(
      [
        'IAM_KEY_AKID=AKIAFAKE',
        'IAM_KEY_USER=footbag-staging-cwagent-publisher',
        'IAM_KEY_STATE=vaulted',
        'iam_key_cleanup',
        'iam_key_cleanup',
      ].join('\n'),
    );
    expect(r.stderr.match(/NOT being deleted/g) ?? []).toHaveLength(1);
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(false);
  });

  it('tells the operator how to remove the key by hand when the delete itself fails', () => {
    const failingStub = join(stubDir, 'aws-failing.sh');
    writeFileSync(failingStub, ['#!/usr/bin/env bash', 'exit 1'].join('\n'), 'utf-8');
    chmodSync(failingStub, 0o755);
    const script = join(stubDir, 'fail-case.sh');
    writeFileSync(
      script,
      [
        '#!/usr/bin/env bash',
        'set -uo pipefail',
        `source "${LIB}"`,
        'IAM_KEY_AKID=AKIAFAKE',
        'IAM_KEY_USER=footbag-staging-cwagent-publisher',
        'IAM_KEY_STATE=minted',
        'iam_key_cleanup',
      ].join('\n'),
      'utf-8',
    );
    const r = spawnSync('bash', [script], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      env: { ...process.env, IAM_KEY_AWS_BIN: failingStub },
      ...SPAWN_GUARD,
    });
    expect(r.stderr).toContain('COULD NOT DELETE IT');
    expect(r.stderr).toContain('AKIAFAKE');
  });
});

describe('access key cleanup whose delete is refused', () => {
  const REFUSAL = 'An error occurred (AccessDenied) when calling the DeleteAccessKey operation: not authorized';

  /** A minted key, and an aws that refuses to delete it. */
  function refusedDelete(before: string[], after: string[], extraEnv?: Record<string, string>) {
    const refusing = join(stubDir, 'aws-refusing.sh');
    writeFileSync(refusing, `#!/usr/bin/env bash\necho "${REFUSAL}" >&2\nexit 254\n`, { mode: 0o755 });
    return runSnippet(
      [
        ...before,
        `IAM_KEY_AWS_BIN=${JSON.stringify(refusing)}`,
        'IAM_KEY_AKID=AKIAFAKE',
        'IAM_KEY_USER=footbag-staging-cwagent-publisher',
        'IAM_KEY_STATE=minted',
        ...after,
      ].join('\n'),
      { extraEnv },
    );
  }

  it('is an error in the closing report, with what AWS said, and fails the run', () => {
    // Defect caught: a live key nobody holds scrolls past mid-stream while the
    // report the operator reads says nothing of it.
    const r = refusedDelete(
      [`source ${JSON.stringify(join(process.cwd(), 'scripts/lib/closing-report.sh'))}`],
      ['cr_cleanup iam_key_cleanup', 'cr_finish'],
    );
    const report = r.stderr.slice(r.stderr.lastIndexOf('Closing report'));
    expect(r.status).toBe(1);
    expect(report).toContain('Errors (1):');
    expect(report).toContain('AKIAFAKE');
    expect(report).toContain('footbag-staging-cwagent-publisher');
    expect(report).toContain(REFUSAL);
    // Most callers of this library have no such flag.
    expect(r.stderr).not.toContain('--reissue');
  });

  it('says the same on stderr for a caller with no closing report, keeping its exit status', () => {
    const r = refusedDelete([], ['trap iam_key_cleanup EXIT', 'exit 130']);
    expect(r.status).toBe(130);
    expect(r.stderr).toMatch(/^ERROR: .*AKIAFAKE.*may still be live/m);
    expect(r.stderr).toContain(REFUSAL);
    expect(r.stderr).not.toContain('--reissue');
  });

  it('prints a removal command that acts as the identity the run used', () => {
    // Defect caught: the operator pastes the command into a shell whose own
    // default is another identity, so the live key is not removed, or the
    // command acts in an account the run never touched. The printed command is
    // run against a recorder, so its quoting is proved as well as its words.
    const target = [
      'iam', 'delete-access-key',
      '--user-name', 'footbag-staging-cwagent-publisher',
      '--access-key-id', 'AKIAFAKE',
    ];
    const cases = [
      {
        name: 'the profile the caller named',
        before: ["IAM_KEY_AWS_ARGS=(--profile 'ops $HOME profile')"],
        env: { AWS_PROFILE: 'shell-default', AWS_ACCESS_KEY_ID: '' },
        identity: ['--profile', 'ops $HOME profile'],
      },
      {
        name: 'the profile the run exported for itself',
        before: ['export AWS_PROFILE=footbag-operator'],
        env: { AWS_PROFILE: '', AWS_ACCESS_KEY_ID: '' },
        identity: ['--profile', 'footbag-operator'],
      },
      {
        // Key material in the shell outranks a profile variable, and the shell
        // the command is pasted into still carries it.
        name: 'key material in the shell',
        before: [],
        env: { AWS_PROFILE: 'shell-default', AWS_ACCESS_KEY_ID: 'AKIAFAKE' },
        identity: [],
      },
    ];
    for (const c of cases) {
      const r = refusedDelete(c.before, ['iam_key_cleanup'], c.env);
      const printed = /^ {2}aws iam delete-access-key(?:.*\\\n)+.*$/m.exec(r.stderr)?.[0] ?? '';
      const ran = spawnSync('bash', ['-c', `aws() { printf '%s\\n' "$@"; }\n${printed}`], {
        encoding: 'utf-8',
        ...SPAWN_GUARD,
      });
      expect(ran.stdout.trim().split('\n'), `${c.name}: ${r.stderr}`).toEqual([...target, ...c.identity]);
      for (const line of printed.split('\n')) expect(line.length, line).toBeLessThan(80);
    }
  });
});

describe('access key retirement', () => {
  const TWO_KEYS = 'AKIAOLD\\tActive\\nAKIANEW\\tActive\\n';
  const OLD_INACTIVE = 'AKIAOLD\\tInactive\\nAKIANEW\\tActive\\n';
  const ONE_KEY = 'AKIAONLY\\tActive\\n';

  it('refuses a key id the named identity does not hold', () => {
    // Retiring a key belonging to somebody else is how a rotation takes down a
    // service it was never meant to touch, and an id is easy to paste wrong.
    const r = runSnippet('iam_key_retire some-user AKIASTRANGER deactivate; echo "rc=$?"', {
      keyRows: TWO_KEYS,
    });
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('is not a key of some-user');
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(false);
  });

  it('refuses a fragment of a key id the identity holds, matching the id as a whole', () => {
    // Defect caught: a truncated paste of a key id matched the held key as a
    // substring, so the run went on to change a key the operator never named
    // in full instead of refusing the id.
    const r = runSnippet('iam_key_retire some-user AKIAOL deactivate; echo "rc=$?"', {
      keyRows: TWO_KEYS,
    });
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('is not a key of some-user');
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(false);
  });

  it('counts a remaining key whose id contains the retired one as still active', () => {
    // Defect caught: excluding the retired key by substring also dropped a
    // remaining key whose id contains it, so a valid rotation was refused as
    // leaving the identity with no active key.
    const r = runSnippet('iam_key_retire some-user AKIAOLD deactivate; echo "rc=$?"', {
      keyRows: 'AKIAOLD\\tActive\\nAKIAOLDNEW\\tActive\\n',
    });
    expect(r.stdout).toContain('rc=0');
    const update = calls().find((c) => c.includes('update-access-key'));
    expect(update).toContain('--access-key-id AKIAOLD ');
  });

  it('refuses to retire the only key an identity has', () => {
    const r = runSnippet('iam_key_retire some-user AKIAONLY deactivate; echo "rc=$?"', {
      keyRows: ONE_KEY,
    });
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('no active key');
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(false);
  });

  it('counts ACTIVE keys, so an inactive one does not look like a way back in', () => {
    // Counting rows made "one Active plus one Inactive" look safe to retire
    // from, because the count was two. Deactivating the Active one then left
    // the identity unable to authenticate at all -- the exact outcome this
    // guard exists to prevent, reached through the guard.
    const r = runSnippet('iam_key_retire some-user AKIAACTIVE deactivate; echo "rc=$?"', {
      keyRows: 'AKIAACTIVE\\tActive\\nAKIADEAD\\tInactive\\n',
    });
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('no active key');
    expect(r.stderr).toMatch(/not a way back in/);
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(false);
  });

  it('allows the retirement when a second ACTIVE key would remain', () => {
    // The ordinary rotation shape, and the case the guard must not block.
    const r = runSnippet('iam_key_retire some-user AKIAOLD deactivate; echo "rc=$?"', {
      keyRows: 'AKIAOLD\\tActive\\nAKIANEW\\tActive\\n',
    });
    expect(r.stdout).toContain('rc=0');
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(true);
  });

  it('deactivates an active predecessor and reads the list back afterwards', () => {
    const r = runSnippet('iam_key_retire some-user AKIAOLD deactivate; echo "rc=$?"', {
      keyRows: TWO_KEYS,
    });
    expect(r.stdout).toContain('rc=0');
    const update = calls().find((c) => c.includes('update-access-key'));
    expect(update).toContain('AKIAOLD');
    expect(update).toContain('Inactive');
    // The outcome, not the invocation: the list is read again after the change.
    expect(calls().filter((c) => c.includes('list-access-keys')).length).toBeGreaterThan(1);
  });

  it('is a no-op on a key that is already inactive', () => {
    const r = runSnippet('iam_key_retire some-user AKIAOLD deactivate; echo "rc=$?"', {
      keyRows: OLD_INACTIVE,
    });
    expect(r.stdout).toContain('rc=0');
    expect(r.stdout).toContain('already inactive');
    expect(calls().some((c) => c.includes('update-access-key'))).toBe(false);
  });

  it('refuses to delete a key that is still active, so the order cannot be skipped', () => {
    // Deactivating is reversible and proves nothing still depends on the key.
    // Deleting is not, and an access key id is never reissued, so the sequence
    // is enforced here rather than trusted to the operator's memory.
    const r = runSnippet('iam_key_retire some-user AKIAOLD delete; echo "rc=$?"', {
      keyRows: TWO_KEYS,
    });
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain('still active');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(false);
  });

  it('deletes a key that has already been deactivated', () => {
    const r = runSnippet('iam_key_retire some-user AKIAOLD delete; echo "rc=$?"', {
      keyRows: OLD_INACTIVE,
    });
    expect(r.stdout).toContain('rc=0');
    expect(calls().some((c) => c.includes('delete-access-key'))).toBe(true);
  });

  it('refuses a mode it does not recognise rather than guessing one', () => {
    const r = runSnippet('iam_key_retire some-user AKIAOLD destroy; echo "rc=$?"', {
      keyRows: TWO_KEYS,
    });
    expect(r.stdout).toContain('rc=1');
    expect(r.stderr).toContain("must be 'deactivate' or 'delete'");
  });
});

describe('cwagent installers', () => {
  const installers = [
    'scripts/install-cwagent-staging.sh',
    'scripts/install-cwagent-production.sh',
  ];

  it.each(installers)('%s refuses an unknown argument rather than ignoring it', (script) => {
    const r = spawnSync('bash', [join(process.cwd(), script), '--nope'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: '',
      ...SPAWN_GUARD,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown argument '--nope'");
  });

  it.each(installers)('%s refuses --profile with no value', (script) => {
    const r = spawnSync('bash', [join(process.cwd(), script), '--profile'], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      input: '',
      ...SPAWN_GUARD,
    });
    expect(r.status).toBe(2);
  });

  it.each(installers)('%s takes no keys file, so there is none to shred', (script) => {
    const source = readFileSync(join(process.cwd(), script), 'utf-8');
    expect(source).not.toContain('KEYS_FILE');
    expect(source).not.toContain('create-access-key');
  });

  it.each(installers)('%s describes its own credential in the vault block', (script) => {
    // The library holds no knowledge of any particular identity, so a caller
    // that sets no notes produces a vault entry saying only what the key is
    // called, which is a record nobody can act on.
    const source = readFileSync(join(process.cwd(), script), 'utf-8');
    expect(source).toContain('IAM_KEY_VAULT_NOTES=');
  });
});
