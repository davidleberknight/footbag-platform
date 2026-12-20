/**
 * scripts/lib/aws-credentials-file.sh and scripts/install-operator-key.sh —
 * putting the operator's key into the credentials file without damaging it.
 *
 * This was the one step of a key rotation with no script behind it: the runbook
 * said "install it into ~/.aws/credentials yourself" and an operator opened an
 * editor with a secret on the clipboard. The three ways that goes wrong all
 * fail silently at the time and loudly much later, in some unrelated tool: a
 * paste that lost characters, a session token left behind beside the new key,
 * and a write interrupted partway through a file nobody has another copy of.
 *
 * The prompting half needs a terminal and belongs to the operator, so what is
 * driven here is the library underneath it, where the file surgery lives, plus
 * the script's refusals that are reachable without a terminal.
 *
 * The values passed to the library below are function arguments, not process
 * arguments, which is the same route the script uses; nothing in either path
 * puts a secret where `ps` can read it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
  readdirSync,
  symlinkSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { NO_AWS_CREDENTIALS } from '../fixtures/awsIsolation';

const LIB = join(process.cwd(), 'scripts/lib/aws-credentials-file.sh');
const SCRIPT = join(process.cwd(), 'scripts/install-operator-key.sh');

// Shaped like the real thing so the validators are exercised, but plainly not a
// credential: the id is not 20 characters of the AKIA form and the secret is a
// repeated word.
const FAKE_ID = 'AKIAEXAMPLEEXAMPLE99';
const FAKE_SECRET = 'notasecret/notasecret/notasecret/notasec';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-opkey-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** Sources the library and runs the given body, returning what it printed. */
function inLib(body: string) {
  const res = spawnSync('bash', ['-c', `set -euo pipefail; source "${LIB}"; ${body}`], {
    encoding: 'utf-8',
    env: { ...process.env, TMPDIR: workDir },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function credFile(contents: string): string {
  const path = join(workDir, 'credentials');
  writeFileSync(path, contents, 'utf-8');
  return path;
}

describe('aws_cred_put: the file surgery', () => {
  it('replaces the two credential lines of the named profile in place', () => {
    const file = credFile(
      ['[other]', 'aws_access_key_id = AKIAOTHER', '', '[footbag-operator]', 'aws_access_key_id = AKIAOLD', 'aws_secret_access_key = oldsecret', ''].join(
        '\n',
      ),
    );
    const r = inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(r.status, r.stderr).toBe(0);
    const after = readFileSync(file, 'utf-8');
    expect(after).toContain(`aws_access_key_id = ${FAKE_ID}`);
    expect(after).not.toContain('AKIAOLD');
    expect(after).not.toContain('oldsecret');
  });

  it('leaves every other profile byte for byte', () => {
    // The blast radius of this function is one section. A rewrite that
    // reformatted the rest would be invisible until some other profile stopped
    // working.
    const other = ['[other]', 'aws_access_key_id=AKIAOTHER', 'aws_secret_access_key=othersecret'].join('\n');
    const file = credFile(`${other}\n\n[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n`);
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(readFileSync(file, 'utf-8')).toContain(other);
  });

  it('keeps the section where it sits rather than moving it to the end', () => {
    const file = credFile(
      ['[footbag-operator]', 'aws_access_key_id = AKIAOLD', 'aws_secret_access_key = old', '', '[zzz-last]', 'aws_access_key_id = AKIAZZZ', ''].join('\n'),
    );
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    const lines = readFileSync(file, 'utf-8').split('\n');
    expect(lines.indexOf('[footbag-operator]')).toBeLessThan(lines.indexOf('[zzz-last]'));
  });

  it('keeps non-credential settings inside the section', () => {
    // A region or an output format in there is not ours to discard.
    const file = credFile(
      ['[footbag-operator]', 'region = us-west-2', 'aws_access_key_id = AKIAOLD', 'aws_secret_access_key = old'].join('\n'),
    );
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(readFileSync(file, 'utf-8')).toContain('region = us-west-2');
  });

  it('removes a stale session token from the section', () => {
    // Left beside a new long-lived key it takes precedence, and every call then
    // fails describing the token rather than the key.
    const file = credFile(
      ['[footbag-operator]', 'aws_access_key_id = AKIAOLD', 'aws_secret_access_key = old', 'aws_session_token = staletoken'].join('\n'),
    );
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(readFileSync(file, 'utf-8')).not.toContain('staletoken');
  });

  it('creates the section when the file has no such profile', () => {
    const file = credFile('[other]\naws_access_key_id = AKIAOTHER\n');
    const r = inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(r.status, r.stderr).toBe(0);
    const after = readFileSync(file, 'utf-8');
    expect(after).toContain('[footbag-operator]');
    expect(after).toContain('[other]');
  });

  it('creates the file, and its directory, when neither exists', () => {
    const file = join(workDir, 'nested', 'deeper', 'credentials');
    const r = inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(file, 'utf-8')).toContain(FAKE_ID);
  });

  it('leaves the file owner-only', () => {
    const file = credFile('[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n');
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('leaves no temp file beside the target', () => {
    const file = credFile('[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n');
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(readdirSync(workDir).filter((f) => f.startsWith('.aws-credentials'))).toEqual([]);
  });

  it('writes through a symlink instead of replacing it with a file', () => {
    // `[[ -f ]]` follows a symlink, so the atomic rename would have replaced the
    // LINK with a regular file. The target would keep the old key, and
    // re-creating the link later would reinstate a credential that was supposed
    // to have been retired — with nothing connecting that to this run.
    const real = join(workDir, 'real-credentials');
    writeFileSync(real, '[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n', 'utf-8');
    const link = join(workDir, 'linked-credentials');
    symlinkSync(real, link);

    const r = inLib(`aws_cred_put "${link}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(lstatSync(link).isSymbolicLink(), 'the link must survive').toBe(true);
    expect(readFileSync(real, 'utf-8')).toContain(FAKE_ID);
    expect(readFileSync(real, 'utf-8')).not.toContain('AKIAOLD');
  });

  it('refuses a target that is not a regular file, rather than clobbering it', () => {
    const r = inLib(
      `aws_cred_put "${workDir}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}" || echo "REFUSED: $AWS_CRED_ERROR"`,
    );
    expect(r.stdout).toMatch(/REFUSED: .*not a regular file/);
  });
});

describe('a section header carrying a trailing comment is still a header', () => {
  // The AWS tools read "[name] # note" and "[name] ; note" as the section. Seen
  // as body instead, a removal runs on past it and deletes the next section
  // whole; on an administrator's machine that section is the directly
  // authenticated identity's own key.
  const OPERATOR = ['[footbag-operator] # main key, do not touch', 'aws_access_key_id = AKIAOPERATOR', 'aws_secret_access_key = opsecret'].join('\n');

  it('removing a section leaves a commented neighbour after it byte for byte', () => {
    const file = credFile(['[david_leberknight]', 'aws_access_key_id = AKIADAVID', 'aws_secret_access_key = davidsecret', OPERATOR, ''].join('\n'));
    const r = inLib(`aws_cred_remove_section "${file}" david_leberknight`);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe(`${OPERATOR}\n`);
  });

  it('keeps the note written above the next section when removing the one before it', () => {
    // The comment over [footbag-operator] is the administrator's own; read as
    // part of the section above it, it went with that section.
    const note = '# administrators: rotate only through install-operator-key.sh';
    const file = credFile(['[david_leberknight]', 'aws_access_key_id = AKIADAVID', '', note, OPERATOR, ''].join('\n'));
    const r = inLib(`aws_cred_remove_section "${file}" david_leberknight`);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe(['', note, OPERATOR, ''].join('\n'));
  });

  it('takes a commented-out key of the removed section with it, not leaving it above the next', () => {
    // An offboarded profile's old secret, commented out rather than deleted,
    // would otherwise survive the removal sitting over the administrator's key.
    const note = '#   ';
    const file = credFile(
      ['[david_leberknight]', 'aws_access_key_id = AKIADAVID', '# aws_secret_access_key = oldsecret', '   ', note, OPERATOR, ''].join('\n'),
    );
    const r = inLib(`aws_cred_remove_section "${file}" david_leberknight`);
    expect(r.status, r.stderr).toBe(0);
    const after = readFileSync(file, 'utf-8');
    expect(after).not.toContain('oldsecret');
    expect(after, 'a spaces-only line is a blank, so the note above the next header survives').toBe(['   ', note, OPERATOR, ''].join('\n'));
  });

  it('adding a profile and removing it again leaves the file byte for byte', () => {
    // One cycle per onboarding and offboarding: a separator left behind each
    // time grows the administrator's file a line per cycle.
    const original = `${OPERATOR}\n`;
    const file = credFile(original);
    expect(inLib(`aws_cred_put "${file}" david_leberknight "${FAKE_ID}" "${FAKE_SECRET}"`).status).toBe(0);
    expect(readFileSync(file, 'utf-8')).not.toBe(original);
    const r = inLib(`aws_cred_remove_section "${file}" david_leberknight`);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe(original);
  });

  it('removes a target whose own header carries a comment, rather than reporting it absent', () => {
    const file = credFile(['[david_leberknight] ; named', 'aws_access_key_id = AKIADAVID', OPERATOR, ''].join('\n'));
    const r = inLib(`aws_cred_remove_section "${file}" david_leberknight`);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe(`${OPERATOR}\n`);
  });

  it('putting a key keeps the credentials of a commented section after the target', () => {
    const file = credFile(['[david_leberknight]', 'aws_access_key_id = AKIAOLD', 'aws_secret_access_key = old', OPERATOR, ''].join('\n'));
    const r = inLib(`aws_cred_put "${file}" david_leberknight "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(file, 'utf-8')).toContain(OPERATOR);
  });

  it('putting a key into a commented target replaces it in place, header kept, no second section', () => {
    const file = credFile([OPERATOR, ''].join('\n'));
    const r = inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(r.status, r.stderr).toBe(0);
    const after = readFileSync(file, 'utf-8');
    expect(after.match(/\[footbag-operator\]/g)).toHaveLength(1);
    expect(after.startsWith('[footbag-operator] # main key, do not touch\n')).toBe(true);
    expect(after).toContain(`aws_access_key_id = ${FAKE_ID}`);
    expect(after).not.toContain('AKIAOPERATOR');
  });

  it('the readers find a commented section and stop at the next commented one', () => {
    const file = credFile(['[david_leberknight] # named', '[footbag-operator] ; main', 'aws_access_key_id = AKIAOPERATOR', ''].join('\n'));
    const r = inLib(
      `aws_cred_has_section "${file}" footbag-operator && echo HAS; ` +
        `echo "david=[$(aws_cred_current_key_id "${file}" david_leberknight)]"; ` +
        `echo "operator=[$(aws_cred_current_key_id "${file}" footbag-operator)]"`,
    );
    expect(r.stdout).toContain('HAS');
    expect(r.stdout).toContain('david=[]');
    expect(r.stdout).toContain('operator=[AKIAOPERATOR]');
  });

  it('the config writers see a commented profile and add no duplicate', () => {
    const config = join(workDir, 'config');
    const before = ['[profile footbag-operator] # admin', 'region = us-east-1', '[profile FootbagDevTester] ; job role', 'role_arn = arn:aws:iam::000000000000:role/FootbagDevTester', 'source_profile = david_leberknight', ''].join('\n');
    writeFileSync(config, before, 'utf-8');
    const r = inLib(
      `rc=0; aws_config_add_role_profile "${config}" FootbagDevTester arn:x david_leberknight us-east-1 || rc=$?; echo "add=$rc"; ` +
        `rc=0; aws_config_append_section "${config}" "profile footbag-operator" "region = x" || rc=$?; echo "append=$rc"; ` +
        `echo "src=[$(aws_config_profile_source "${config}" footbag-operator)]"; ` +
        `echo "tester=[$(aws_config_profile_source "${config}" FootbagDevTester)]"`,
    );
    expect(r.stdout).toContain('add=2');
    expect(r.stdout).toContain('append=2');
    expect(r.stdout, 'a source read must stop at the next commented header').toContain('src=[]');
    expect(r.stdout).toContain('tester=[david_leberknight]');
    expect(readFileSync(config, 'utf-8')).toBe(before);
  });
});

describe('the secret does not escape', () => {
  // Asserted rather than reasoned about. Each of these is a place a secret has
  // historically leaked out of a script like this one: into the output a
  // wrapper captures, into a file nobody remembers, or into a process argument
  // that every account on the machine can read with ps.

  it('never appears in anything the write prints', () => {
    const file = credFile('[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n');
    const r = inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(r.stdout).not.toContain(FAKE_SECRET);
    expect(r.stderr).not.toContain(FAKE_SECRET);
  });

  it('never appears in anything a FAILED write prints', () => {
    // The error path is where a value gets echoed back "to help", and it is the
    // path least likely to be read closely afterwards.
    const r = inLib(
      `aws_cred_put "${workDir}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}" || echo "failed: $AWS_CRED_ERROR"`,
    );
    expect(r.stdout).not.toContain(FAKE_SECRET);
    expect(r.stderr).not.toContain(FAKE_SECRET);
  });

  it('is left in the target file and nowhere else in the directory', () => {
    const file = credFile('[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n');
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    const holders = readdirSync(workDir).filter((name) => {
      const body = readFileSync(join(workDir, name), 'utf-8');
      return body.includes(FAKE_SECRET);
    });
    expect(holders).toEqual(['credentials']);
  });

  it('is not readable by anyone but the owner', () => {
    const file = credFile('[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n');
    inLib(`aws_cred_put "${file}" footbag-operator "${FAKE_ID}" "${FAKE_SECRET}"`);
    expect(statSync(file).mode & 0o077).toBe(0);
  });

  it('is destroyed rather than unlinked when the write does not complete', () => {
    // An unlink leaves the blocks readable until they are reused. The cleanup
    // routes through the shared destroy helper, which shreds first.
    const lib = readFileSync(LIB, 'utf-8');
    expect(lib).toMatch(/secret_file_destroy/);
    expect(lib).not.toMatch(/trap "rm -f/);
  });

  it('does not survive an interrupt taken between the write and the rename', () => {
    // The window this covers is real and narrow: the temp file holds the secret
    // from the moment it is written until the rename promotes it. The function's
    // own cleanup runs when the function returns, and an interrupt is the one
    // way out that never returns, so on its own it leaves the credential on
    // disk. What closes the window is the file being registered, so the trap the
    // caller already owns can sweep it.
    //
    // Parked by standing in for the chmod that sits inside that window, so the
    // interrupt lands where an operator's Ctrl-C would rather than at a moment
    // chosen for being easy to hit.
    const file = credFile('[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n');
    const harness = join(workDir, 'interrupt.sh');
    writeFileSync(
      harness,
      [
        'set -euo pipefail',
        `source ${JSON.stringify(LIB)}`,
        // INT and TERM only: with no EXIT trap installed, nothing but the
        // interrupt path can account for the file being gone.
        'trap secret_file_sweep INT TERM',
        'chmod() { kill -INT $$; exit 130; }',
        `aws_cred_put ${JSON.stringify(file)} footbag-operator ${JSON.stringify(FAKE_ID)} ${JSON.stringify(FAKE_SECRET)}`,
      ].join('\n') + '\n',
      'utf-8',
    );
    const res = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: { ...process.env, TMPDIR: workDir },
      ...SPAWN_GUARD,
    });
    expect(res.status).toBe(130);

    const leftovers = readdirSync(workDir).filter((name) => name.startsWith('.aws-credentials.'));
    expect(leftovers).toEqual([]);
    // And nothing in the directory still holds the secret. The rename never
    // happened, so the credentials file is untouched and carries the old key;
    // the harness itself is the test's own file and passes the value in.
    const holders = readdirSync(workDir)
      .filter((name) => name !== 'interrupt.sh')
      .filter((name) => readFileSync(join(workDir, name), 'utf-8').includes(FAKE_SECRET));
    expect(holders).toEqual([]);
  });

  it('gives the run a trap that covers the interrupt, not only the ordinary exits', () => {
    // The library registers; this is the half that sweeps. Run rather than read,
    // because a handler that names the helper and never reaches it reads the
    // same as one that works.
    const script = readFileSync(SCRIPT, 'utf-8');
    const start = script.indexOf('probe_cleanup() {');
    const end = script.indexOf('trap probe_cleanup EXIT');
    expect(start, 'the probe cleanup was not found in the script').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const registered = join(workDir, 'registered-secret');
    const harness = join(workDir, 'cleanup.sh');
    writeFileSync(
      harness,
      [
        'set -euo pipefail',
        `source ${JSON.stringify(LIB)}`,
        'PROBE=""',
        script.slice(start, end),
        `printf '%s' ${JSON.stringify(FAKE_SECRET)} > ${JSON.stringify(registered)}`,
        `secret_file_register ${JSON.stringify(registered)}`,
        'probe_cleanup',
      ].join('\n') + '\n',
      'utf-8',
    );
    const res = spawnSync('bash', [harness], {
      encoding: 'utf-8',
      env: { ...process.env, TMPDIR: workDir },
      ...SPAWN_GUARD,
    });
    expect(res.status).toBe(0);
    expect(readdirSync(workDir)).not.toContain('registered-secret');
  });

  it('reads the typed secret silently, from the terminal, not from stdin', () => {
    const script = readFileSync(SCRIPT, 'utf-8');
    // -s so it is not echoed to a shoulder or a scrollback buffer, and
    // < /dev/tty so a redirected stdin cannot supply it.
    expect(script).toMatch(/read -rs SAK < \/dev\/tty/);
    // And the run refuses outright when stdin is not a terminal, so nobody can
    // pipe one in and have it consumed as an answer.
    expect(script).toMatch(/terminal_present --with-stdin/);
  });

  it('never passes the secret to an external command as an argument', () => {
    // argv is world-readable through ps. The secret reaches the library as a
    // shell function argument, which is internal to the process, and reaches
    // the file through printf, which is a builtin and forks nothing.
    const script = readFileSync(SCRIPT, 'utf-8');
    const uses = script
      .split('\n')
      .filter((line) => /\$SAK|\$\{SAK\}/.test(line))
      .filter((line) => !line.trim().startsWith('#'));
    // Every use is one of: the shape check, the equality check against the id,
    // the probe file written by a builtin, the library call, and the wipe.
    const allowed =
      /aws_cred_secret_looks_valid|aws_cred_put|SAK=|\[\[ "\$AKID" == "\$SAK" \]\]|printf 'aws_secret_access_key/;
    const unexpected = uses.filter((line) => !allowed.test(line));
    expect(unexpected, unexpected.join('\n')).toEqual([]);
  });

  it('clears every ambient credential source before the pre-write probe', () => {
    // The SDK reads AWS_ACCESS_KEY_ID and friends BEFORE any profile, so
    // clearing only the profile variables leaves the probe authenticating as
    // whatever the operator's shell exports. It then resolves to the right
    // user, pronounces an unproved paste good, and the write lands -- with the
    // post-write check catching it only after the working key is already gone.
    const script = readFileSync(SCRIPT, 'utf-8');
    const probe = script.slice(script.indexOf('PROBE_ARN='), script.indexOf('case "$PROBE_ARN"'));
    for (const v of [
      'AWS_PROFILE',
      'AWS_DEFAULT_PROFILE',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
    ]) {
      expect(probe, `${v} must be unset for the probe`).toMatch(new RegExp(`-u ${v}\\b`));
    }
  });

  it('wipes the secret from memory once it is written', () => {
    const script = readFileSync(SCRIPT, 'utf-8');
    const afterWrite = script.slice(script.indexOf('aws_cred_put "$CRED_FILE"'));
    expect(afterWrite).toMatch(/^SAK=""$/m);
  });
});

describe('aws_cred_current_key_id', () => {
  it('reads the id of the named profile and not of its neighbours', () => {
    const file = credFile(
      ['[other]', 'aws_access_key_id = AKIAOTHER', '[footbag-operator]', 'aws_access_key_id = AKIAMINE'].join('\n'),
    );
    const r = inLib(`aws_cred_current_key_id "${file}" footbag-operator`);
    expect(r.stdout).toBe('AKIAMINE');
  });

  it('is empty when the profile has no key, rather than failing', () => {
    const file = credFile('[other]\naws_access_key_id = AKIAOTHER\n');
    const r = inLib(`echo "[$(aws_cred_current_key_id "${file}" footbag-operator)]"`);
    expect(r.stdout.trim()).toBe('[]');
  });
});

describe('the shape checks that catch a truncated paste', () => {
  it.each([
    ['a long-lived key id', FAKE_ID, 0],
    ['a truncated id', 'AKIAEXAMPLE', 1],
    ['a temporary session id', 'ASIAEXAMPLEEXAMPLE99', 1],
    ['an id with a lower-case tail', 'AKIAexampleexample99', 1],
    ['nothing at all', '', 1],
  ])('key id: %s', (_label, value, expected) => {
    const r = inLib(`aws_cred_key_id_looks_valid "${value}" && echo ok || echo no`);
    expect(r.stdout.trim()).toBe(expected === 0 ? 'ok' : 'no');
  });

  it.each([
    ['a full secret', FAKE_SECRET, 0],
    ['one character short', FAKE_SECRET.slice(0, -1), 1],
    ['one character long', `${FAKE_SECRET}x`, 1],
    ['nothing at all', '', 1],
  ])('secret: %s', (_label, value, expected) => {
    const r = inLib(`aws_cred_secret_looks_valid "${value}" && echo ok || echo no`);
    expect(r.stdout.trim()).toBe(expected === 0 ? 'ok' : 'no');
  });
});

describe('install-operator-key.sh — what it refuses without a terminal', () => {
  function run(args: string[] = []) {
    const res = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf-8',
      input: '',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        AWS_SHARED_CREDENTIALS_FILE: join(workDir, 'credentials'),
        INSTALL_OPERATOR_KEY_AWS_BIN: '/bin/false',
      },
      ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  it('refuses an unknown argument rather than ignoring it', () => {
    const r = run(['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown argument '--nope'");
  });

  it('refuses to prompt for a secret with no terminal, and reads nothing', () => {
    // The '!' prefix and every CI runner land here. A script that read a typed
    // secret from a pipe would take whatever the pipe held.
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no terminal/);
    expect(r.stderr).toMatch(/nothing has been changed/i);
  });

  it('does not create or touch the credentials file on that refusal', () => {
    run();
    expect(readdirSync(workDir)).toEqual([]);
  });

  it('prints its refusals as help, so they are known before the run', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Take the secret from anywhere but your keyboard');
    expect(r.stdout).toContain('Retire the key it replaces');
  });
});

describe('install-operator-key.sh — the probe of the pasted key', () => {
  it('reads the identity the key resolves to, not a warning the CLI prints beside it', () => {
    // The warning line is an acknowledged fake: what is asserted is that it is
    // never matched as part of the ARN, which would refuse a good key.
    const aws = join(workDir, 'aws');
    writeFileSync(
      aws,
      [
        '#!/usr/bin/env bash',
        'echo "/usr/lib/python3/dist-packages/urllib3/connectionpool.py: InsecureRequestWarning: fixture warning line" >&2',
        '[[ "$*" == *"sts get-caller-identity"* ]] && { echo "arn:aws:iam::000000000000:user/footbag-operator"; exit 0; }',
        'exit 64',
      ].join('\n'),
      { mode: 0o755 },
    );
    const akid = 'AKIAEXAMPLEEXAMPLE01';
    const sak = 'fixtureSecretAccessKeyValue0000000000000';
    const res = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)}`, {
      typed: `${akid}\n${sak}\nno\n`,
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        HOME: workDir,
        AWS_SHARED_CREDENTIALS_FILE: join(workDir, 'credentials'),
        AWS_CONFIG_FILE: join(workDir, 'config'),
        INSTALL_OPERATOR_KEY_AWS_BIN: aws,
      },
    });
    const out = res.stdout ?? '';
    expect(out).toMatch(/authenticates as arn:aws:iam::000000000000:user\/footbag-operator\r?\n/);
    expect(out).not.toMatch(/which is not user\/footbag-operator/);
    expect(out).toMatch(/Not confirmed; nothing has been changed/);
  });
});

describe('install-operator-key.sh — an interrupt while the credentials file is being rewritten', () => {
  const BEFORE = [
    '# notes on this machine', '[personal]', 'region = us-west-2', '',
    '[footbag-operator]', 'aws_access_key_id = AKIAOLD', 'aws_secret_access_key = oldsecret', '',
    '[zzz-last]', 'region = eu-west-1', '',
  ].join('\n');
  const SECRET = 'fixtureSecretAccessKeyValue0000000000000';

  /** The whole script at a terminal, accepted with APPLY, writing a fixture credentials file. */
  function install(interrupt: boolean) {
    const aws = join(workDir, 'aws');
    writeFileSync(
      aws,
      [
        '#!/usr/bin/env bash',
        'case "$*" in',
        '  *footbag-*-runtime*) echo "arn:aws:sts::000000000000:assumed-role/fixture-runtime/s" ;;',
        '  *) echo "arn:aws:iam::000000000000:user/footbag-operator" ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    const file = credFile(BEFORE);
    const res = spawnAtTerminal(`bash ${JSON.stringify(SCRIPT)}`, {
      typed: `AKIAEXAMPLEEXAMPLE01\n${SECRET}\nAPPLY\n`,
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        HOME: workDir,
        TMPDIR: workDir,
        AWS_SHARED_CREDENTIALS_FILE: file,
        AWS_CONFIG_FILE: join(workDir, 'config'),
        INSTALL_OPERATOR_KEY_AWS_BIN: aws,
        // The rewrite is a loop of shell builtins, so an exported function
        // standing in for printf is what lands the signal inside it: once the
        // new secret is written and the rest of the file is still to copy.
        ...(interrupt
          ? {
            'BASH_FUNC_printf%%':
              '() { builtin printf "$@"; [[ "${FUNCNAME[1]:-}" == aws_cred_put && "$1" == aws_secret* ]] && kill -INT $$; return 0; }',
          }
          : {}),
      },
    });
    return { status: res.status, out: res.stdout, after: readFileSync(file, 'utf-8') };
  }

  it('stops with exit 130, leaving the credentials file as it was and no copy of the secret', () => {
    // Defect caught: Ctrl-C part way through the rewrite promoting only the
    // lines still to come, so every profile above that point is gone from the
    // operator's own credentials file.
    const r = install(true);
    expect(r.after).toBe(BEFORE);
    expect(r.status, r.out).toBe(130);
    expect(r.out).not.toMatch(/written, mode 0600/);
    const holders = readdirSync(workDir).filter((name) => readFileSync(join(workDir, name), 'utf-8').includes(SECRET));
    expect(holders).toEqual([]);
  });

  it('writes the key and keeps the rest of the file when nothing interrupts it', () => {
    const r = install(false);
    expect(r.status, r.out).toBe(0);
    expect(r.after).toBe(BEFORE.replace('AKIAOLD', 'AKIAEXAMPLEEXAMPLE01').replace('oldsecret', SECRET));
  });
});

// The chained runtime profiles live in the config file, which is a different
// file from the credentials one and uses a different section spelling. It was
// the operator's to hand-edit, and the installer then proved a chain it had left
// somebody else to assemble: get the order wrong and the run writes the key
// correctly and exits 1, which reads as a failed run that in fact worked.
describe('the chained runtime profiles are written, not left to be hand-edited', () => {
  const configPath = () => join(workDir, 'config');

  it('appends a profile that is not there, at mode 600', () => {
    const r = inLib(
      `aws_config_add_role_profile "${configPath()}" footbag-staging-runtime `
      + `arn:aws:iam::1:role/staging footbag-operator us-east-1; echo "rc=$?"`,
    );
    expect(r.stdout).toContain('rc=0');
    const written = readFileSync(configPath(), 'utf-8');
    // The config file's section spelling carries the `profile ` prefix, which
    // the credentials file's does not. A stanza copied across without it
    // resolves as nothing at all.
    expect(written).toContain('[profile footbag-staging-runtime]');
    expect(written).toMatch(/role_arn\s+= arn:aws:iam::1:role\/staging/);
    expect(written).toMatch(/source_profile\s+= footbag-operator/);
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
  });

  it('omits the session name when none is asked for', () => {
    // The runtime roles do not condition on it, and writing one anyway would
    // put a name in the trail that means nothing.
    const r = inLib(
      `aws_config_add_role_profile "${configPath()}" footbag-staging-runtime `
      + `arn:aws:iam::1:role/staging footbag-operator us-east-1; echo "rc=$?"`,
    );
    expect(r.stdout).toContain('rc=0');
    expect(readFileSync(configPath(), 'utf-8')).not.toContain('role_session_name');
  });

  it('writes the session name when one is given, because some roles require it', () => {
    // Omit it and the SDK invents one. That is harmless on a role that does not
    // care who assumed it and fatal on one whose trust policy requires the
    // session name to equal the assuming user: every call is refused, and the
    // refusal names the role rather than the missing line.
    const r = inLib(
      `aws_config_add_role_profile "${configPath()}" FootbagDevTester `
      + `arn:aws:iam::1:role/FootbagDevTester someone us-east-1 someone; echo "rc=$?"`,
    );
    expect(r.stdout).toContain('rc=0');
    expect(readFileSync(configPath(), 'utf-8')).toMatch(/role_session_name\s+= someone/);
  });

  it('leaves an existing profile of the same name exactly as it is', () => {
    // Additive rather than replacing, and the opposite of how the credentials
    // section is handled. A config section may carry an mfa_serial or a session
    // duration somebody set deliberately, and this script cannot tell that from
    // a mistake, so it reports rather than discards.
    writeFileSync(
      configPath(),
      '[profile footbag-staging-runtime]\nrole_arn = arn:aws:iam::1:role/MINE\nmfa_serial = arn:aws:iam::1:mfa/me\n',
      'utf-8',
    );
    // `|| echo` rather than a bare call: "already present" is a non-zero return
    // and a normal outcome, so under `set -e` a bare call aborts here, which is
    // the same trap the caller has to avoid.
    const r = inLib(
      `aws_config_add_role_profile "${configPath()}" footbag-staging-runtime `
      + `arn:aws:iam::1:role/OTHER footbag-operator us-east-1 || echo "rc=$?"`,
    );
    expect(r.stdout).toContain('rc=2');
    const after = readFileSync(configPath(), 'utf-8');
    expect(after).toContain('arn:aws:iam::1:role/MINE');
    expect(after).not.toContain('OTHER');
    expect(after).toContain('mfa_serial');
  });

  it('keeps every other profile byte for byte, and does not glue onto a file with no final newline', () => {
    // A file whose last line has no newline would otherwise have the section
    // header appended to it, and the result parses as neither line.
    writeFileSync(configPath(), '[profile keepme]\nregion = eu-west-1\nno final newline', 'utf-8');
    const r = inLib(
      `aws_config_add_role_profile "${configPath()}" footbag-production-runtime `
      + `arn:aws:iam::1:role/prod footbag-operator us-east-1; echo "rc=$?"`,
    );
    expect(r.stdout).toContain('rc=0');
    const after = readFileSync(configPath(), 'utf-8');
    expect(after).toContain('[profile keepme]');
    expect(after).toContain('region = eu-west-1');
    expect(after).toMatch(/no final newline\n\[profile footbag-production-runtime\]/);
  });

  it('refuses a path that exists and is not a regular file, rather than writing through it', () => {
    const r = inLib(
      `aws_config_add_role_profile "${workDir}" footbag-staging-runtime `
      + `arn:aws:iam::1:role/staging footbag-operator us-east-1 || echo "rc=$?"; `
      + `echo "err=$AWS_CRED_ERROR"`,
    );
    expect(r.stdout).toContain('rc=1');
    expect(r.stdout).toMatch(/err=.*not a regular file/);
  });
});

/**
 * Moving the key off one profile name and onto another.
 *
 * A workstation set up before the key and the federated sign-in were separated
 * has the key under the name the sign-in now needs, and the two cannot share it:
 * the AWS tools resolve a stored key ahead of a sign-in session on the same
 * name and say nothing about doing so. So the key moves, and two things have to
 * move with it or the move reports a failure it caused itself. The chained
 * runtime profiles point at the old name, and the old section has to outlive
 * every check that could still fail.
 */
describe('moving a profile: the pointer follows, and the removal is last', () => {
  const configPath = () => join(workDir, 'config');

  it('removes a section and keeps every other byte of the file', () => {
    const file = credFile(
      '[keepme]\naws_access_key_id = AKIAKEEP\n\n[footbag-operator]\naws_access_key_id = AKIAOLD\naws_secret_access_key = old\n',
    );
    const r = inLib(`aws_cred_remove_section "${file}" footbag-operator; echo "rc=$?"`);
    expect(r.stdout).toContain('rc=0');
    const after = readFileSync(file, 'utf-8');
    expect(after).not.toContain('[footbag-operator]');
    expect(after).not.toContain('AKIAOLD');
    expect(after).toContain('[keepme]');
    expect(after).toContain('AKIAKEEP');
  });

  it('says so rather than failing when the section is already gone', () => {
    // A re-run of a move that already happened is a normal thing to do, and a
    // failure there sends the operator looking for a problem that is not one.
    const file = credFile('[keepme]\naws_access_key_id = AKIAKEEP\n');
    const r = inLib(`aws_cred_remove_section "${file}" footbag-operator || echo "rc=$?"`);
    expect(r.stdout).toContain('rc=2');
    expect(readFileSync(file, 'utf-8')).toContain('AKIAKEEP');
  });

  it('leaves the credentials file readable by its owner alone after a removal', () => {
    const file = credFile('[a]\naws_access_key_id = AKIAA\n\n[b]\naws_access_key_id = AKIAB\n');
    inLib(`aws_cred_remove_section "${file}" b`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

});

describe('install-operator-key.sh — the profile it writes', () => {
  function runKey(args: string[]) {
    const res = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf-8',
      input: '',
      env: {
        ...process.env,
        ...NO_AWS_CREDENTIALS,
        AWS_SHARED_CREDENTIALS_FILE: join(workDir, 'credentials'),
        AWS_CONFIG_FILE: join(workDir, 'config'),
        INSTALL_OPERATOR_KEY_AWS_BIN: '/bin/false',
      },
      ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  it('defaults to the profile the directly authenticated identity goes out on', () => {
    // There is one credential and one name for it. A second name would mean a
    // workstation where the everyday profile and the stored key disagree about
    // which identity a command runs as, and the SDK resolves that silently.
    const r = runKey(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Defaults to\n#\s+the profile the directly authenticated/);
  });

  it('offers no way to move a key between profile names', () => {
    // The move existed for a workstation whose stored key sat under the name a
    // federated sign-in needed. There is no federated sign-in and no second
    // name, so a flag that renames a credential section is a way to break a
    // working workstation and nothing else.
    const r = runKey(['--from-profile', 'anything']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown argument/);
    expect(readFileSync(SCRIPT, 'utf-8')).not.toContain('--from-profile');
  });
});
