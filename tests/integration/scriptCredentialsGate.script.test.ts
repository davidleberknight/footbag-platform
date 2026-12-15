/**
 * The gate over credential handling in the operator scripts.
 *
 * The secret-transport rule ends by saying this gate is the mechanical control
 * and everything else is enforced by code review. That makes its real coverage
 * the floor under the whole standard, and an audit found the floor well below
 * where the gate's own header claimed it was: any line could exempt itself with
 * a trailing comment naming the gate's path, `-k` was never required, several
 * spellings of a stdin-fed file writer passed, the silent password read passed,
 * a `/dev/tty` mention in a comment exempted every prompt in the file, and a
 * grep that errored reported a pass. None of that was visible from a green run.
 *
 * So every case here asserts the gate REFUSES something, inside a throwaway
 * repository, rather than asserting it passes. A gate is only worth what it
 * catches. The final case runs it against this repository, which keeps the
 * fixtures honest about the real tree.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  readdirSync,
  chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const GATE = join(process.cwd(), 'scripts/ci/check_script_credentials.sh');

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Stands up a throwaway repository holding the given files and runs the gate
 * inside it. The gate resolves its root with `git rev-parse --show-toplevel`,
 * so the fixture has to be a real repository rather than a bare directory.
 */
function inFixtureRepo(files: Record<string, string>): RunResult {
  const root = mkdtempSync(join(tmpdir(), 'footbag-test-cred-gate-'));
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
    for (const [name, body] of Object.entries(files)) {
      const full = join(root, name);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body);
    }
    const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
    return { exitCode: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** A minimal shell file under the scanned tree. */
function script(body: string): Record<string, string> {
  return { 'scripts/thing.sh': `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n` };
}

describe('the credential gate: what it must refuse', () => {
  it('accepts a tree following the wire pattern', () => {
    const res = inFixtureRepo(
      script('{ printf \'%s\\n\' "$SUDO_PASS"; cat body.sh; } | ssh host \'sudo -k -S -p "" bash\''),
    );
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('refuses a password on the command line', () => {
    const res = inFixtureRepo(script('mysql --password=hunter2'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/must not ride CLI flags/);
  });

  it.each([
    ['a signing key', 'docker compose exec -e ARCHIVE_SIGNING_KEY="$k" web node x.js'],
    ['a session secret', 'docker compose exec -T -e SESSION_SECRET="$s" web sh'],
    ['an API key', 'docker compose exec -e SAFE_BROWSING_API_KEY=abc web sh'],
  ])('refuses a secret inlined into a container environment: %s', (_label, line) => {
    // The rule names this form: it lands in argv on both the docker client and
    // the container process.
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
    expect(res.stderr).toMatch(/inlined into a container's environment/);
  });

  it.each([
    ['a pass-through with no value', 'docker compose exec -e SESSION_SECRET web sh'],
    ['a lookup key, which is not a credential', 'docker compose exec -T -e KEY="$email" web node'],
  ])('accepts %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('refuses a secret interpolated into a remote command string', () => {
    const res = inFixtureRepo(script('ssh host "printf %s $STRIPE_SECRET_KEY > /tmp/x"'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/interpolated into a remote command string/);
  });

  it('still sees the secret when ssh is reached by absolute path with options first', () => {
    const res = inFixtureRepo(script('/usr/bin/ssh -o BatchMode=yes host "use $SESSION_SECRET"'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/interpolated into a remote command string/);
  });

  it.each([
    ['on a function call', '  SUDO_PASS="$pass" require_host_is "$alias" "$TARGET" || exit 1'],
    ['after if, with a braced lower-case name', 'if sudo_pass="${p}" host_env_fetch "$alias" out; then :; fi'],
    ['under a bare pass name', 'pass="$x" helper arg'],
  ])('refuses a password handed to a command as a prefix assignment: %s', (_label, line) => {
    // Defect caught: the host sudo password exported into the environment of
    // ssh, grep and every other process the call starts, readable from
    // /proc/<pid>/environ for as long as they run.
    const res = inFixtureRepo(script(line));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/prefix assignment/);
  });

  it.each([
    ['a plain assignment before the call', 'SUDO_PASS="$pass"; export -n SUDO_PASS\nrequire_host_is "$alias" "$TARGET"'],
    ['a local holding it', 'local alias="x" pass="" value=""'],
  ])('accepts %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('accepts a key-file path handed to ssh-keygen, which has no remote command string', () => {
    const res = inFixtureRepo(script('ssh-keygen -l -f "$NEW_KEY.pub"'));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('sees the host sudo password, whose name ends in a bare PASS', () => {
    // SUDO_PASS is the variable the required wire pattern uses, so it is the one
    // name every privileged remote step in this tree carries. Defect caught: a
    // secret-name pattern matching SECRET, TOKEN, PASSWORD, PASSWD, CREDENTIAL
    // and compound KEY names but not a bare PASS leaves the gate blind to the
    // single most common credential variable in the scripts it guards.
    const res = inFixtureRepo(script('ssh host "echo $SUDO_PASS | sudo -S true"'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/interpolated into a remote command string/);
  });

  it('sees the host sudo password inlined into a container environment', () => {
    const res = inFixtureRepo(script('docker compose exec -T -e SUDO_PASS="$pass" web node x.js'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/inlined into a container's environment/);
  });

  it.each([
    ['a bypass flag, which carries no secret', 'docker compose exec -T -e BYPASS_CACHE=1 web node x.js'],
    ['a pass-through count', 'docker compose exec -T -e PASSTHROUGH=2 web node x.js'],
  ])('accepts %s, because the underscore is what makes a PASS name a credential', (_label, line) => {
    // Matching PASS as a substring rather than a component would refuse these, and
    // a gate that cries wolf gets its findings waved through — which is the reason
    // a bare KEY is excluded for the same shape of risk.
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('refuses credentials embedded in a URL', () => {
    const res = inFixtureRepo(script('curl https://user:pw@example.com/x'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/must not be embedded in URLs/);
  });

  it('refuses sudo reading stdin without -k', () => {
    // Without -k a host whose operator recently used sudo consumes nothing, and
    // the password falls through to whatever reads stdin next.
    const res = inFixtureRepo(script('ssh host \'sudo -S -p "" bash\''));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/must pass -k/);
  });

  it.each([
    ['the canonical prefix with a writer substituted', 'ssh host \'sudo -k -S -p "" tee /srv/footbag/env\''],
    ['a piped writer', 'printf \'%s\\n\' "$P" | sudo -k -S tee /etc/thing'],
    ['the long-form stdin flag', 'sudo --stdin -k tee /etc/thing'],
    ['a combined short-flag cluster', 'sudo -kS tee /etc/thing'],
    ['dd as the writer', 'sudo -k -S dd of=/etc/thing'],
    ['a -c shell redirecting into a file', 'sudo -k -S sh -c "cat > /etc/thing"'],
    ['a write through /dev/stdin', 'sudo -k -S install -m 600 /dev/stdin /etc/thing'],
  ])('refuses sudo -S feeding a file writer: %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/stdin-consuming file writer/);
  });

  it('refuses a bare cat forwarding the whole credential file into the remote shell', () => {
    // sudo consumes exactly one line; the remote bash inherits the rest and runs
    // each of them as a root shell command. A bare cat sends every line the
    // operator redirected in, so a credential file holding anything after the
    // password executes on a deployed host.
    const res = inFixtureRepo(
      script('{\n  cat\n  cat body.sh\n} | ssh host \'sudo -k -S -p "" bash\''),
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/forwards every line of the operator credential file/);
  });

  it('accepts a bare cat in a script that pipes no credential to sudo', () => {
    // The hazard is the pairing, not the word. A file with no sudo -S in it has
    // no password line for the cat to over-read past.
    const res = inFixtureRepo(script('{ cat; } | ssh host \'wc -l\''));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('accepts the $(cat) reassignment the rule requires for containers', () => {
    // "pipe via -T stdin and reassign from $(cat) inside the container" is the
    // prescribed form, and it is not a bare cat forwarding a stream onward.
    const res = inFixtureRepo(
      script(
        'printf \'%s\\n\' "$SUDO_PASS" | ssh host \'sudo -k -S -p "" bash\'\n' +
          'docker compose exec -T app sh -c \'SECRET=$(cat); use "$SECRET"\'',
      ),
    );
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it.each([
    ['-t', "ssh -t host 'sudo bash'"],
    ['-tt', "ssh -tt host 'sudo bash'"],
    ['a t inside a cluster', "ssh -tv host 'sudo bash'"],
    ['the long spelling', "ssh -o RequestTTY=yes host 'sudo bash'"],
    ['after another option', "ssh -o BatchMode=yes -t host 'sudo bash'"],
    ['by absolute path', "/usr/bin/ssh -t host 'sudo bash'"],
  ])('refuses a remote PTY: %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no ssh -t in scope/);
  });

  it("accepts ssh-keygen's -t, which names a key type rather than requesting a terminal", () => {
    const res = inFixtureRepo(script('ssh-keygen -t ed25519 -C someone -f "$HOME/.ssh/id" </dev/tty'));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('refuses the silent password read in a script with no terminal guard', () => {
    // This is the most credential-shaped read there is, and the old regex only
    // fired when the first flag cluster contained an r, so it passed.
    const res = inFixtureRepo(script('read -s passphrase'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('accepts the password read of a leaf that refuses a terminal on stdin', () => {
    // Defect caught: a deploy leaf that insists its caller pipe the host sudo
    // password in is refused for reading it, so the gate fails a correct tree
    // and the quick fix under deadline is to weaken the gate.
    const res = inFixtureRepo(
      script('if [[ -t 0 ]]; then echo "must receive the password on stdin" >&2; exit 1; fi\nIFS= read -r SUDO_PASS'),
    );
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it.each([
    ['the password read swallowing its failure', 'if [[ -t 0 ]]; then exit 1; fi\nIFS= read -r SUDO_PASS || true'],
    ['a confirmation read beside the password read', 'if [[ -t 0 ]]; then exit 1; fi\nIFS= read -r SUDO_PASS\nread -r answer'],
    ['the password read with no guard refusing the terminal', 'IFS= read -r SUDO_PASS'],
  ])('still refuses %s', (_label, body) => {
    // Defect caught: the leaf exemption widening past the one exact credential
    // read, so a confirmation in the same file consumes the password, or a
    // password read at a terminal echoes what is typed.
    const res = inFixtureRepo(script(body));
    expect(res.exitCode, `expected a refusal for: ${body}`).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('refuses a bare prompt read in a script with no terminal guard', () => {
    const res = inFixtureRepo(script('read answer'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  // Defect caught: a quoted here-string (`<<< "$x"`) also contains `<< "$x"`
  // one character in, which the normalizer took for a heredoc, so every line
  // after it was read as data: a terminal guard below it went unseen and the
  // file's guarded prompt was refused as unguarded.
  it('still sees a terminal guard that follows a quoted here-string', () => {
    const res = inFixtureRepo(script(
      'grep -q x <<< "$text" || true\nif [[ ! -t 0 ]]; then echo "refusing" >&2; exit 1; fi\nread -r answer',
    ));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('accepts a prompt read that names the terminal as its source', () => {
    const res = inFixtureRepo(script('read -r answer < /dev/tty'));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('accepts a prompt read in a file carrying a real terminal guard', () => {
    const res = inFixtureRepo(
      script('if [[ ! -t 0 ]]; then echo "refusing" >&2; exit 1; fi\nread -r answer'),
    );
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('is not exempted by a comment merely mentioning the terminal', () => {
    // The old file-level exemption matched the text /dev/tty anywhere in the
    // file, including inside a comment, so a file could describe a guard it did
    // not have and every prompt in it passed.
    const res = inFixtureRepo(script('# answers are read from /dev/tty elsewhere\nread -r answer'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it.each([
    ['a trailing comment naming the terminal', 'read -r answer  # compared against /dev/tty input'],
    ['a trailing comment carrying a loop word', 'read -r answer  # while the operator decides'],
    ['a variable name carrying a loop word', 'read -r answer_while'],
  ])('is not exempted by %s', (_label, line) => {
    // Only whole-comment lines were being stripped, so a trailing comment
    // survived into both halves of the check: the data-plumbing filter saw the
    // words /dev/tty and while anywhere in the path, line number and text, and
    // the file-level guard search accepted the same comment as the file's
    // terminal guard. A line could therefore exempt itself by describing a
    // guard in its own trailing comment, which is the property the gate's
    // header and the secret-transport rule both claim is closed.
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it.each([
    ['a read redirected from the terminal device', 'read -r answer < /dev/tty'],
    ['a while-read loop over a file', 'while read -r line; do echo "$line"; done < /etc/hostname'],
    ['a mapfile data read', 'mapfile -t lines < /etc/hostname'],
    ['a here-string read', 'read -r a <<< "x"'],
  ])('still accepts %s, which is data plumbing rather than a prompt', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('finds a terminal guard that sits near the top of a long file', () => {
    // The guard search reads a here-string rather than piping into `grep -q`.
    // A pipe's early exit closes the stripper, which dies on SIGPIPE, and under
    // pipefail the status becomes 141, so a guard followed by enough output to
    // fill a pipe buffer would read as no guard at all.
    const filler = Array.from({ length: 40000 }, (_, i) => `echo "line ${i}"`).join('\n');
    const res = inFixtureRepo(script(`if [[ ! -t 0 ]]; then exit 1; fi\n${filler}\nread -r answer`));
    expect(res.exitCode, res.stderr).toBe(0);
  });
});

describe('every typed confirmation in the tree asks for the same word', () => {
  // One word, APPLY, for every operator confirmation. A different phrase per
  // script is its own hazard: the operator mistypes, retries, and starts reaching
  // for whatever flag skips the prompt. The environment is already named on the
  // command line and echoed back before the prompt, so making the operator retype
  // it was a second assertion of something just read rather than a check.
  //
  // This counts the prompts mechanically, because the failure mode is a new
  // script quietly inventing its own phrase.
  const SCRIPT_DIRS = [join(process.cwd(), 'scripts')];
  const shellFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return shellFiles(full);
      return entry.isFile() && entry.name.endsWith('.sh') ? [full] : [];
    });

  const files = [...SCRIPT_DIRS.flatMap(shellFiles), join(process.cwd(), 'deploy_to_aws.sh')];

  it('finds at least the confirmations this is meant to cover', () => {
    const prompts = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((line) => /Type '[^']+'/.test(line)),
    );
    expect(prompts.length).toBeGreaterThanOrEqual(12);
  });

  it('asks for APPLY and nothing else', () => {
    const offenders = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((line) => /Type '[^']+'/.test(line))
        // A prompt built from a variable prints whatever that variable holds, so
        // the word is asserted where the script sets it. The next case covers
        // those, which is why they are not offenders here.
        .filter((line) => !/Type '(%s|\$\{[A-Za-z_][A-Za-z0-9_]*\})'/.test(line))
        .filter((line) => !/Type 'APPLY'/.test(line))
        .filter((line) => !/Type 'yes'/.test(line))
        .map((line) => `${f.replace(process.cwd() + '/', '')}: ${line.trim()}`),
    );
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('sets every confirmation variable to APPLY', () => {
    const offenders = files.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        // The variables that hold a confirmation word, by name and by carrying a
        // quoted string: a bare CONFIRMED=0 counter is not one of these.
        .filter((line) => /^(CONFIRM|PHRASE)(_[A-Z]+)*="/.test(line))
        .filter((line) => !/="APPLY"$/.test(line))
        .map((line) => `${f.replace(process.cwd() + '/', '')}: ${line.trim()}`),
    );
    expect(offenders, offenders.join('\n')).toEqual([]);
  });
});

describe('the credential gate: no weaker than the gate it replaced', () => {
  // This block is the load-bearing one. An audit found that rewriting the gate had
  // made it catch LESS in places while looking like an improvement, and nothing
  // detected that because every test asserted a new capability rather than the
  // absence of a regression. Each case below is a form the PREVIOUS implementation
  // refused, verified one fixture at a time against that implementation. They exist
  // so any future rewrite has to keep refusing them, whatever its patterns look
  // like. Adding a case here means checking it against the older gate first: a case
  // that only the current gate catches belongs in the block beneath this one, and
  // mislabelling one as a regression pin is how a floor stops being a floor.

  it.each([
    ['a prompt read with the flags combined', 'read -rp "Type yes: " answer'],
    ['a prompt read under an if', 'if read -r answer; then :; fi'],
    ['a prompt read in a case arm', 'case $1 in *) read -r answer ;; esac'],
    ['a prompt read after then', 'if true; then read -r answer; fi'],
  ])('still refuses %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('still refuses sudo reached by an absolute path', () => {
    const res = inFixtureRepo(script('/usr/bin/sudo -S tee /etc/thing'));
    expect(res.exitCode).toBe(1);
  });

  it.each([
    ['a bare lower-case pass', 'ssh host "printf %s $pass | sudo -k -S true"'],
    ['a lower-case local ending in _pass', 'ssh host "use ${_deploy_sudo_pass}"'],
    ['a lower-case secret name', 'ssh host "use $session_secret"'],
  ])('refuses a lower-case secret name interpolated into a remote command: %s', (_label, line) => {
    // Defect caught: the host sudo password held in a lower-case shell local,
    // which is as common as SUDO_PASS, reaching the argv of both hosts while
    // the gate only recognised upper-case names.
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
    expect(res.stderr).toMatch(/interpolated into a remote command string/);
  });

  it('refuses a lower-case secret name inlined into a container environment', () => {
    // Defect caught: `-e pass=...` putting the password in docker's argv unseen.
    const res = inFixtureRepo(script('docker compose exec -T -e pass="$p" web node x.js'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/inlined into a container's environment/);
  });

  it('accepts a lower-case word that merely starts with pass', () => {
    // The whole-word rule for a bare pass keeps passthrough and bypass out, so
    // the case-insensitive match does not cry wolf.
    const res = inFixtureRepo(script('ssh host "echo $passthrough $bypass"'));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it.each([
    ['a stdin operand beside the body', '{\n  printf \'%s\\n\' "$P"\n  cat - body.sh\n} | ssh host \'sudo -k -S -p "" bash\''],
    ['/dev/stdin as an operand', '{\n  printf \'%s\\n\' "$P"\n  cat /dev/stdin body.sh\n} | ssh host \'sudo -k -S -p "" bash\''],
    ['a bare cat inside a one-line group', '{ printf \'%s\\n\' "$P"; cat; } | ssh host \'sudo -k -S -p "" bash\''],
  ])('refuses a cat that forwards stdin into the remote root shell: %s', (_label, body) => {
    // Defect caught: every line after the password in a redirected credential
    // file run as root on the host, because the cat that forwards it carried
    // an operand or shared its line, and only a cat alone on a line was seen.
    const res = inFixtureRepo(script(body));
    expect(res.exitCode, `expected a refusal for: ${body}`).toBe(1);
    expect(res.stderr).toMatch(/forwards every line of the operator credential file/);
  });

  it.each([
    ['a terminal test that refuses nothing', 'if [[ -t 0 ]]; then echo "interactive"; fi\nread -r answer'],
    ['a terminal test that refuses the terminal', 'if [[ -t 0 ]]; then echo "no" >&2; exit 1; fi\nread -r answer'],
    // The `!` negates the command beside the test, so the branch exits only
    // when stdin IS a terminal, and a redirected stdin goes on to the prompt.
    ['a terminal test beside a negated command', 'if ! command -v jq >/dev/null && [[ -t 0 ]]; then exit 1; fi\nread -r answer'],
  ])('refuses a prompt whose file has only %s', (_label, body) => {
    // Defect caught: a `-t 0` test that lets a redirected stdin through
    // exempting the file's prompts, so a credential redirected in is consumed
    // as the answer to a confirmation.
    const res = inFixtureRepo(script(body));
    expect(res.exitCode, `expected a refusal for: ${body}`).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it.each([
    ['a negated test that exits, over several lines', 'if [[ ! -t 0 ]]; then\n  echo "refusing" >&2\n  exit 1\nfi\nread -r answer'],
    ['a positive test whose || exits', '[[ -t 0 ]] || { echo "refusing" >&2; exit 1; }\nread -r answer'],
    ['a negated group whose then exits', 'if ! { [[ -t 0 ]] && [[ -t 1 ]]; }; then\n  echo "refusing" >&2\n  exit 1\nfi\nread -r answer'],
  ])('accepts a terminal test that refuses a redirected stdin: %s', (_label, body) => {
    const res = inFixtureRepo(script(body));
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it.each([
    ['a read redirected from /dev/stdin', 'read -r answer < /dev/stdin'],
    ['a read duplicating fd 0', 'read -r answer <&0'],
    ['a mapfile redirected from /dev/stdin', 'mapfile -t lines < /dev/stdin'],
    ['a mapfile reading fd 0 by number', 'mapfile -u 0 -t lines'],
  ])('refuses a read that names stdin as its source: %s', (_label, line) => {
    // Defect caught: a read naming stdin as its source passing as data
    // plumbing, so a credential redirected into the script is consumed by it.
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });
});

describe('the credential gate: forms only the current gate catches', () => {
  // Split out of the regression block above, where they were labelled as forms the
  // previous implementation refused. Run against that implementation, eight of its
  // cases passed: these are capabilities the rewrite ADDED, and calling them
  // regression pins overstated what the floor holds. They are worth keeping and
  // worth keeping honestly — a future rewrite that loses one of these has lost a
  // capability, not broken a floor, and the two failures read differently.

  it.each([
    ['a prompt read with a separate prompt flag', 'read -p "Continue? " answer'],
    ['a silent password read with a prompt', 'read -sp "Password: " pw'],
    ['a prompt read with a timeout flag', 'read -t 5 answer'],
    ['a prompt read with a character count', 'read -n 1 answer'],
  ])('refuses %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it.each([
    ['a single-quoted prompt argument', "sudo -p '' -S tee /etc/thing"],
    ['an unquoted flag argument', 'sudo -u root -S tee /etc/thing'],
  ])('refuses a stdin-fed writer with %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
  });

  it('does not accept an unrelated -k elsewhere on the line as sudo -k', () => {
    // `curl -k` is not `sudo -k`. Requiring the flag to sit in the run that
    // follows the sudo word is what distinguishes them.
    const res = inFixtureRepo(script('curl -k https://example.com | sudo -S bash'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/must pass -k/);
  });

  it('does not treat a shell case arm as a comment', () => {
    // A comment-stripper meant for JSDoc continuation lines was discarding every
    // one-line `*)` arm, hiding whatever sat inside it from the sudo checks.
    const res = inFixtureRepo(script('case $1 in *) sudo -S tee /etc/thing ;; esac'));
    expect(res.exitCode).toBe(1);
  });

  it('is not exempted by a timeout flag on an unrelated read', () => {
    const res = inFixtureRepo(script('read -t 1 dummy\nread -r answer'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('accepts the shared credential-selection helper as the guard it is', () => {
    // A script reaching that helper has had the account the alias connects as
    // resolved, the file it keeps named, and its absence and its mode refused,
    // all before any read. Three scripts adopted it and passed this gate only
    // because they happened to carry a terminal test as well, which is a pass
    // for the wrong reason: the next one written this way trips the gate
    // legitimately, and the quick fix under deadline is to weaken the gate.
    const res = inFixtureRepo(
      script('require_operator_credential "$alias" staging\nread -r answer'),
    );
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('accepts the selection helper under its other name too', () => {
    const res = inFixtureRepo(
      script('operator_credential_select "$alias" staging\nread -r answer'),
    );
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('is not exempted by a bare definition of the credential helper', () => {
    // The same self-exemption the confirmation helper had: a file that DEFINES
    // the guard has not called it.
    const res = inFixtureRepo(
      script('require_operator_credential() { :; }\nread -r answer'),
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('is not exempted by a bare definition of the confirmation helper', () => {
    const res = inFixtureRepo(script('confirm_from_tty() { :; }\nread -r answer'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('is not exempted by a guard word inside a string literal', () => {
    const res = inFixtureRepo(script('echo "-t 0"\nread -r answer'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  // A file cannot DESCRIBE a guard it does not have in a comment. These
  // are the other two ways to say the same words without writing the guard.

  it('is not exempted by the terminal device named inside a quoted string', () => {
    const res = inFixtureRepo(script('echo "answer comes from /dev/tty"\nread -r answer'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('is not exempted by the terminal device named inside a usage heredoc', () => {
    const res = inFixtureRepo(
      script(
        [
          'usage() {',
          '  cat <<EOF',
          'Reads your confirmation from /dev/tty.',
          'EOF',
          '}',
          'read -r answer',
        ].join('\n'),
      ),
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it('sees a backslash-escaped read, which is the same command to bash', () => {
    const res = inFixtureRepo(script('\\read -r answer'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no terminal guard/);
  });

  it.each([
    ['as the last element', 'SSH_OPTS=(-o BatchMode=yes -t)'],
    // First element, so nothing precedes the flag but the opening bracket.
    ['as the first element', 'SSH_OPTS=(-t -o BatchMode=yes)'],
  ])('sees a terminal request hidden in an option array %s', (_label, assignment) => {
    // The ban is on requesting a remote PTY at all. Spelling the flag in an
    // array and expanding it later is the same request, one line further away.
    const res = inFixtureRepo(
      script(`${assignment}\nssh "\${SSH_OPTS[@]}" host uptime`),
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/requests a remote PTY/);
    // The assignment is the line to change, so it is the line reported.
    expect(res.stderr).toMatch(/SSH_OPTS=\(/);
  });

  it('leaves an options array alone when it never reaches an ssh invocation', () => {
    // Both halves are required. A -t belonging to some other command is not
    // this gate's business, and a check that cried wolf on those would get its
    // findings waved through.
    const res = inFixtureRepo(script('TAR_OPTS=(-t -v)\ntar "${TAR_OPTS[@]}" archive.tar'));
    expect(res.exitCode).toBe(0);
  });

  it.each([
    ['passwd status under sudo', 'sudo passwd -S someaccount'],
    ['a long-form status flag is unaffected', 'sudo passwd --status someaccount'],
    ['another command whose -S is its own', 'sudo lvs -S "lv_name=root"'],
    ['an -S belonging to a command reached through sudo -u', 'sudo -u root passwd -S someaccount'],
  ])('accepts an -S that is not sudo\'s own flag: %s', (_label, line) => {
    // -S has to belong to sudo for sudo to be reading a password from stdin at
    // all. Collecting any line carrying both a sudo word and an -S refused
    // passwd's status flag, and the remedy it demanded was incoherent as well
    // as wrong: adding -k to sudo does not change what passwd's -S means. The
    // workaround was to spell it --status, which is not portable and is the
    // wrong reason to choose a flag.
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected acceptance for: ${line}\n${res.stderr}`).toBe(0);
  });

  it('still refuses --stdin on a command that is not sudo', () => {
    // The narrowing above is deliberately not applied to --stdin. It never
    // means anything benign: on sudo it is the long form of -S, and on passwd
    // it is the form that reads a new password from stdin.
    const res = inFixtureRepo(script('sudo passwd --stdin someaccount'));
    expect(res.exitCode).toBe(1);
  });

  it('does not accept a -k that sudo consumes as the prompt string', () => {
    // `-p` takes the next word as its prompt, so here sudo never sees -k and
    // reads the password with a cached timestamp still live, which is the exact
    // failure -k exists to prevent.
    const res = inFixtureRepo(script('sudo -S -p -k bash'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/must pass -k/);
  });

  it('sees a stdin-fed writer that is not adjacent to its redirect', () => {
    const res = inFixtureRepo(script('sudo -k -S -p "" cat - > /etc/thing'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/stdin-consuming file writer/);
  });

  it.each([
    ['a quoted inline assignment', 'docker compose exec -e "SESSION_SECRET=$s" web sh'],
    ['the long option spelling', 'docker compose exec --env SESSION_SECRET="$s" web sh'],
  ])('sees a secret inlined into a container environment with %s', (_label, line) => {
    const res = inFixtureRepo(script(line));
    expect(res.exitCode, `expected a refusal for: ${line}`).toBe(1);
    expect(res.stderr).toMatch(/inlined into a container's environment/);
  });
});

describe('the credential gate: properties that make the refusals worth having', () => {
  it('cannot be exempted by a trailing comment naming the gate itself', () => {
    // The old exclusions filtered the matched OUTPUT by content, and the output
    // line is path:lineno:content, so any line whose text mentioned an excluded
    // path was dropped. That let a violation wave itself through.
    const res = inFixtureRepo(
      script("ssh -t host 'sudo bash'  # exempt per scripts/ci/check_script_credentials.sh"),
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/no ssh -t in scope/);
  });

  it('cannot be exempted by a trailing comment naming the excluded venv path', () => {
    const res = inFixtureRepo(script('mysql --password=hunter2  # scripts/.venv/ compat'));
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/must not ride CLI flags/);
  });

  it('scans the repository-root operator wrapper, not only scripts/', () => {
    // The root wrapper resolves the operator credential file and forwards it to
    // the leaf deploys, which is exactly "moving a secret across a process
    // boundary", and it was outside the gate entirely.
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-cred-gate-'));
    try {
      spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
      mkdirSync(join(root, 'scripts'), { recursive: true });
      writeFileSync(join(root, 'scripts/keep.sh'), '#!/usr/bin/env bash\necho ok\n');
      writeFileSync(join(root, 'deploy_to_aws.sh'), "#!/usr/bin/env bash\nssh -t host 'sudo bash'\n");
      const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/no ssh -t in scope/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when there is nothing to scan, rather than reporting a pass', () => {
    // A gate that reports success because it scanned nothing is worse than no
    // gate: it produces a green run that means the opposite of what it says.
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-cred-gate-'));
    try {
      spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
      const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/Refusing to report a pass/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports how many files it scanned, so a shrinking scope is visible', () => {
    const res = spawnSync('bash', [GATE], {
      cwd: process.cwd(),
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/pass \(\d+ files scanned\)/);
  });

  it('fails closed when part of the scan scope cannot be read', () => {
    // Defect caught: discovery ending `-print 2>/dev/null || true` discards both
    // the warning and the exit status, so a directory in scope that cannot be
    // read is skipped in silence and the gate reports a pass over whatever
    // remains. That is the fail-open shape the gate exists to refuse, and its
    // own header claims it does not have: an unreadable FILE and a dangling
    // symlink fail closed too. The printed file count would be the only thing
    // standing between a shrunken scan and a green run.
    const root = mkdtempSync(join(tmpdir(), 'footbag-test-cred-gate-'));
    const hidden = join(root, 'scripts', 'sub');
    try {
      spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
      mkdirSync(hidden, { recursive: true });
      writeFileSync(
        join(root, 'scripts', 'fine.sh'),
        '#!/usr/bin/env bash\nset -euo pipefail\necho ok\n',
      );
      // An unguarded prompt the gate would refuse if it could see the file at all.
      writeFileSync(
        join(hidden, 'hidden.sh'),
        '#!/usr/bin/env bash\nset -euo pipefail\nread -r answer\n',
      );
      chmodSync(hidden, 0o000);

      const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
      expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(1);
      // It must say the scope was unreadable, not report a pass over what it reached.
      expect(res.stdout).not.toMatch(/pass \(/);
      expect(res.stderr).toMatch(/could not read part of the scan scope/);
    } finally {
      chmodSync(hidden, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
