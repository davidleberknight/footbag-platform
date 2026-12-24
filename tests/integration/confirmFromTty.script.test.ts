/**
 * The human-present guard never mistakes a capturing harness for an operator.
 *
 * `confirm_from_tty` is what stands between an unattended run and arming
 * production payments, pausing outbound mail, restoring a database, or writing a
 * deployed host's environment file. It asks "is a human here?" and everything
 * downstream trusts the answer.
 *
 * It answered that question by opening /dev/tty alone. A controlling terminal
 * outlives the redirection of a program's output, so a script spawned by a test
 * runner from a developer's shell still reaches their terminal through that
 * device even though its own stdout and stderr are pipes. The guard therefore
 * printed a prompt into the developer's session and blocked the suite waiting for
 * a keystroke, on scripts whose confirmation arms real money. Only a process with
 * no controlling terminal at all — CI — took the refusal path, which is why this
 * survived: the prompt branch was never exercised anywhere it could be seen.
 *
 * Two assertions, deliberately of different kinds. The behavioural one proves the
 * guard refuses and returns rather than waiting, and it is bounded so a
 * regression shows up as a failure rather than a hang. The textual one proves the
 * stream check is present, and it fails against the pre-fix helper in every
 * environment, including one with no controlling terminal where the behaviour is
 * identical before and after.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { scanSource } from '../fixtures/sourceTree';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(REPO_ROOT, 'scripts', 'lib', 'host-env-remote.sh');
const TERMINAL_LIB = path.join(REPO_ROOT, 'scripts', 'lib', 'terminal.sh');
/**
 * `setsid` gives a run a session with no controlling terminal, the condition a
 * scheduled job or an agent session has; `--wait` keeps its exit status.
 */
const SETSID = requireToolInCI('setsid', '--version');

function runConfirm(assumeYes: 'yes' | 'no'): { status: number | null; stderr: string } {
  // spawnSync always captures, so the child's stdout and stderr are pipes. When
  // the machine running the suite has a controlling terminal, this is exactly the
  // condition under which a guard that checked only for /dev/tty would prompt.
  const res = spawnSync(
    'bash',
    // Assigned AFTER the source, which is the real calling convention: every
    // script sources this library first and parses its own --yes flag second.
    // The library assigns ASSUME_YES unconditionally, so a value set before the
    // source is deliberately overwritten -- that is what stops an exported one
    // deciding a confirmation.
    ['-c', `source "${LIB}"; ASSUME_YES=${assumeYes}; confirm_from_tty "apply? (yes/no): " yes`],
    { encoding: 'utf8', ...SPAWN_GUARD },
  );
  return { status: res.status, stderr: res.stderr ?? '' };
}

describe('confirm_from_tty: the human-present guard', () => {
  it('refuses instead of prompting when the streams are captured, and returns rather than waiting', () => {
    const res = runConfirm('no');
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no terminal to confirm on');
  });

  it('still honours the explicit confirmation flag, so unattended callers have a sanctioned path', () => {
    const res = runConfirm('yes');
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('[--yes]');
  });

  it('offers no flag in the refusal, because most callers that reach it accept none', () => {
    // Seven of the scripts calling this helper parse no bypass flag at all, and
    // several refuse one correctly: they mint a credential, delete an access key
    // or replace a live database, where a non-interactive path is the thing that
    // must not exist. A refusal naming a flag the caller's own parser rejects
    // costs the reader a second failed run to discover that an interactive shell
    // is the only answer.
    //
    // The alternative, a variable each caller sets to declare that it does take
    // the flag, is a convention every new script must remember and nothing can
    // enforce from outside. A caller that takes one documents it in its usage.
    const res = runConfirm('no');
    expect(res.stderr).toContain('no terminal to confirm on');
    expect(res.stderr).not.toMatch(/pass --yes/);
    expect(res.stderr).toMatch(/--help says so/);
  });

  it('decides on the standard streams and not on the terminal device alone', () => {
    // Opening /dev/tty is necessary but not sufficient: it succeeds inside a
    // harness whose output is captured. The stream test is what makes the
    // refusal deterministic there.
    //
    // The test now lives in the shared helper, because three files had grown
    // their own copy of it. That is why this reads the helper rather than the
    // caller, and why the next case pins the caller to it: an inlined check
    // here would satisfy the old assertion while drifting from the other two.
    const guard = readFileSync(TERMINAL_LIB, 'utf8');
    const body = guard.slice(guard.indexOf('terminal_present() {'));
    expect(body).toMatch(/-t\s*1/);
    expect(body).toMatch(/-t\s*2/);
    expect(body).toMatch(/>\/dev\/tty/);
  });

  it('asks the shared helper rather than carrying its own copy of the test', () => {
    const source = readFileSync(LIB, 'utf8');
    const fn = source.slice(source.indexOf('confirm_from_tty() {'));
    expect(fn).toMatch(/terminal_present/);
  });

  it('does not test stdin, which under the credential-pipe pattern carries the secret', () => {
    // A confirmation reads from /dev/tty precisely because stdin is the
    // credential pipe, so requiring stdin to be a terminal would refuse every
    // correct caller. The helper takes it as an opt-in for the other case, a
    // script asking a human to TYPE a secret, and the default stays off.
    const source = readFileSync(LIB, 'utf8');
    const fn = source.slice(source.indexOf('confirm_from_tty() {'), source.indexOf('confirm_from_tty() {') + 900);
    expect(fn).not.toMatch(/-t\s*0/);
    expect(fn).not.toMatch(/--with-stdin/);
  });

  it('does not let the launching environment decide a confirmation', () => {
    // Defect caught: an exported ASSUME_YES=yes accepting the typed confirmation
    // on a production apply, on arming live payments, and on restoring a
    // database, with no terminal involved and nothing printed to say so. The
    // name is generic enough for an unrelated tool to set it.
    //
    // The guard is here rather than in each caller. Requiring every script to
    // clear the variable before sourcing is a convention no
    // test can enforce from outside and every new script can forget. Assigning
    // unconditionally in the library removes the class: a caller cannot inherit
    // what the library always overwrites.
    const lib = readFileSync(LIB, 'utf8');
    expect(lib).toMatch(/^ASSUME_YES="no"$/m);
    expect(
      lib,
      'the library must not default this from the environment; assign it unconditionally',
    ).not.toMatch(/ASSUME_YES="\$\{ASSUME_YES/);
  });

  it('overrides an exported value even for a caller that never clears it', () => {
    // The behavioural half of the assertion above, driven the way a real
    // operator shell would: the variable is exported into the child process.
    const res = spawnSync(
      'bash',
      ['-c', `source "${LIB}"; printf '%s' "$ASSUME_YES"`],
      { encoding: 'utf8', env: { ...process.env, ASSUME_YES: 'yes' }, ...SPAWN_GUARD },
    );
    expect(res.stdout).toBe('no');
  });

  it.skipIf(!SETSID)('refuses an exported accept flag the caller never reassigns, with no terminal at all', () => {
    // The exploitable shape: a script that sources the library and never parses
    // a --yes of its own, launched from a shell exporting ASSUME_YES=yes, in a
    // process with no controlling terminal. The cases above reassign the flag
    // after sourcing, so they pass whether or not the library overwrites an
    // inherited value; this one calls the helper under the inherited value
    // itself, and an inherited "yes" would accept the confirmation unseen.
    const res = spawnSync(
      'setsid',
      ['--wait', 'bash', '-c', `source "${LIB}"; confirm_from_tty "apply? (APPLY): " APPLY`],
      { encoding: 'utf8', env: { ...process.env, ASSUME_YES: 'yes' }, ...SPAWN_GUARD },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no terminal to confirm on');
    expect(res.stderr).not.toContain('[--yes]');
  });

  it('still lets a caller opt in after sourcing, which is how --yes works', () => {
    const res = spawnSync(
      'bash',
      ['-c', `source "${LIB}"; ASSUME_YES="yes"; printf '%s' "$ASSUME_YES"`],
      { encoding: 'utf8', env: { ...process.env, ASSUME_YES: 'no' }, ...SPAWN_GUARD },
    );
    expect(res.stdout).toBe('yes');
  });
});

describe.skipIf(!HAS_PTY_DRIVER)('confirm_from_tty at a terminal: only what is typed after the prompt answers it', () => {
  /** A confirmation at a real terminal, with `ahead` already waiting on it and `typed` entered at the prompt. */
  function confirmAt(ahead: string, typed: string) {
    const res = spawnAtTerminal(
      `source "${LIB}"; if confirm_from_tty "Type APPLY to continue: " APPLY; then echo VERDICT=confirmed; else echo VERDICT=declined; fi`,
      { typeAhead: ahead, typed },
    );
    return { verdict: res.stdout.match(/VERDICT=(\w+)/)?.[1], out: res.stdout + res.stderr };
  }

  it('does not take an APPLY typed before the prompt as the confirmation', () => {
    // Defect caught: an APPLY typed or pasted while the run was still busy
    // confirms a production change before the operator has read what it is,
    // and the "no" they then type at the prompt is never read.
    const r = confirmAt('APPLY\n', 'no\n');
    expect(r.verdict, r.out).toBe('declined');
  });

  it('takes the APPLY typed at the prompt, whatever was typed before it', () => {
    // Defect caught: a stray line typed ahead declining the confirmation in
    // no time, so the operator's own APPLY is never read; or the discard
    // swallowing the answer typed at the prompt, so nothing can confirm.
    const r = confirmAt('no\n', 'APPLY\n');
    expect(r.verdict, r.out).toBe('confirmed');
  });
});

/**
 * Every typed confirmation in the operator scripts asks for the one word APPLY.
 * A yes-or-no question is answered yes or no, and the only such questions are
 * the facts listed here, each with why it is a question and not a confirmation.
 *
 * Defect caught: a script asking "Write this? (yes/no)" before it changes a
 * values file or a host's environment. The operator learns a second word for the
 * same act, and a habit of answering yes to a question carries over to the one
 * prompt that changes production.
 */
const YES_OR_NO_QUESTIONS: Record<string, string> = {
  // Asks for a fact about the workstation the copy lands on; nothing is written
  // on the strength of the word, only refused without it.
  'scripts/lib/dev-copy-attestation.sh': "Is this machine's disk encrypted?",
  // Asks whether the person agrees to hold a private copy; it changes no
  // environment, and refusing leaves the machine as it was.
  'scripts/lib/project-folder.sh': 'Download it to this computer?',
};

describe('confirm_from_tty: one confirmation word across the scripts', () => {
  const callers = scanSource('confirm_from_tty "', { roots: ['scripts'], exts: ['.sh'] });

  it('finds the callers it judges', () => {
    // A scan that read nothing would pass every assertion below.
    expect(callers.length).toBeGreaterThan(20);
  });

  it('asks for APPLY at every confirmation, outside the listed yes-or-no questions', () => {
    const offenders: string[] = [];
    for (const rel of callers) {
      const text = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const lines = text.split('\n');
      lines.forEach((line, i) => {
        const m = line.match(/confirm_from_tty "([^"]*)" "([^"]*)"/);
        if (!m) return;
        // A word passed through a variable is judged by the value the file assigns it.
        const variable = m[2].match(/^\$\{?([A-Z_][A-Z0-9_]*)\}?$/);
        const word = variable
          ? (text.match(new RegExp(`^\\s*${variable[1]}="([^"]*)"$`, 'm'))?.[1] ?? m[2])
          : m[2];
        if (word === 'APPLY') return;
        const question = YES_OR_NO_QUESTIONS[rel];
        if (question && m[1].includes(question)) return;
        offenders.push(`${rel}:${i + 1} expects "${word}"`);
      });
    }
    expect(offenders, 'a confirmation must ask for APPLY').toEqual([]);
  });

  it('keeps every listed yes-or-no question in the tree', () => {
    // A stale entry would let a later confirmation in that file ask for yes.
    for (const [rel, question] of Object.entries(YES_OR_NO_QUESTIONS)) {
      expect(readFileSync(path.join(REPO_ROOT, rel), 'utf8'), rel).toContain(question);
    }
  });
});
