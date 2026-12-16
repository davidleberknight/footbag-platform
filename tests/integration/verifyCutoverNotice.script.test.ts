/**
 * Integration tests for scripts/verify-cutover-notice.sh.
 *
 * This is the only check that can tell the cutover migration notice from the
 * launched platform: the runbook's other probes are provably blind to it (the
 * health path rides an ordered behaviour the edge function never runs on, and
 * the apex redirect fires with the notice both up and down). So the script's
 * own ability to fail is the thing worth pinning — a verifier that passes
 * whatever it observes would wave through the one state the launch decision
 * turns on.
 *
 * The aws CLI is stubbed on PATH, in the idiom restoreDb.script.test.ts
 * established: the stub answers describe-function with an ETag and
 * test-function with whatever the case wants the edge runtime to have returned,
 * so the four-way host matrix and the verdict logic are exercised without an
 * AWS account and without a published function.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = 'scripts/verify-cutover-notice.sh';

let workDir: string;
let binDir: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-cutover-notice-'));
  binDir = path.join(workDir, 'bin');
  fs.mkdirSync(binDir);
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** Where the aws stub records every call it received, one line per invocation. */
function argsLogPath(): string {
  return path.join(workDir, 'aws-args.log');
}

/**
 * Install an `aws` stub that replays one canned function output per host+uri.
 * The key is `<host><uri>`; anything unlisted answers as a pass-through, which
 * is the shape of the request object CloudFront returns when the function does
 * not generate a response.
 */
function stubAws(outputs: Record<string, string>): void {
  const table = Object.entries(outputs)
    .map(([k, v]) => `  ${JSON.stringify(k)}) printf '%s' ${JSON.stringify(v)} ;;`)
    .join('\n');
  const script = `#!/usr/bin/env bash
# Minimal aws stub: only the two subcommands this script calls. Every call is
# logged so a test can pin which stage the script asked for, which is the
# difference between checking the artifact viewers reach and checking the one
# Terraform wrote before publishing.
args="$*"
printf '%s\\n' "$args" >> ${JSON.stringify(argsLogPath())}
if [[ "$args" == *describe-function* ]]; then
  printf 'ETAGSTUB123'
  exit 0
fi
if [[ "$args" == *test-function* ]]; then
  # Recover the event file from --event-object fileb://<path> and read the
  # host and uri back out of it, so the stub answers per case exactly as the
  # real edge runtime would vary.
  ev=""
  prev=""
  for a in "$@"; do
    if [[ "$prev" == "--event-object" ]]; then ev="\${a#fileb://}"; fi
    prev="$a"
  done
  host=$(grep -o '"value": "[^"]*"' "$ev" | tail -1 | sed 's/.*: "//;s/"$//')
  uri=$(grep -o '"uri": "[^"]*"' "$ev" | sed 's/.*: "//;s/"$//')
  case "\${host}\${uri}" in
${table}
  # A pass-through, in the shape the real runtime returns it. Captured from
  # \`aws cloudfront test-function --stage LIVE\` against the production
  # apex-redirect function, which returns the whole request object rather than
  # the two fields a hand-written fake would think to include. Nothing in the
  # script parses querystring, headers or cookies today, but a fixture that
  # claims to be the real shape and is not is how a parser bug hides.
  *) printf '{"request":{"method":"GET","uri":"%s","querystring":{},"headers":{"host":{"value":"%s"}},"cookies":{}}}' "$uri" "$host" ;;
  esac
  exit 0
fi
exit 0
`;
  const p = path.join(binDir, 'aws');
  fs.writeFileSync(p, script);
  fs.chmodSync(p, 0o755);
}

/** Runs the script, its front-door check asked once unless `env` says otherwise. */
function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, VERIFY_NOTICE_TRIES: '1', ...env },
    ...SPAWN_GUARD,
  });
}

// Generated responses, in the shape the real runtime returns them. The redirect
// below is a verbatim capture from `aws cloudfront test-function --stage LIVE`
// against the production apex-redirect function; the notice follows the same
// shape, since it is the same runtime returning the same kind of object, and
// cannot be captured live until the flag is on.
const NOTICE =
  '{"response":{"statusCode":503,"statusDescription":"Service Unavailable","headers":{"retry-after":{"value":"86400"},"cache-control":{"value":"no-store"}},"cookies":{}}}';
const REDIRECT =
  '{"response":{"statusCode":301,"statusDescription":"Moved Permanently","headers":{"location":{"value":"https://www.footbag.org/events"}},"cookies":{}}}';

describe('verify-cutover-notice.sh: invocation contract', () => {
  it('refuses to run without a mode', () => {
    const res = run(['--expect-notice']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('name a mode');
  });

  it('refuses to infer which state it should expect', () => {
    // A check that reads its expectations off the world it is checking agrees
    // with that world by construction. This refusal is the reason the script is
    // worth running at all.
    const res = run(['--function']);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('proves nothing');
  });
});

describe('verify-cutover-notice.sh: the four-way matrix with the notice up', () => {
  it('passes a correctly-behaving function', () => {
    stubAws({
      'www.footbag.org/events': NOTICE,
      'footbag.org/events': REDIRECT,
    });
    const res = run(['--function', '--expect-notice']);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('GATE: CUTOVER-NOTICE PASS');
    expect(res.stdout).toContain('www.footbag.org/events: 503 notice');
    expect(res.stdout).toContain('passes through to the platform');
  });

  it('fails when the notice reaches the Stripe webhook path', () => {
    // The exemption is what keeps deliveries landing in the database that goes
    // live; a notice on that path is an endpoint Stripe eventually disables.
    stubAws({
      'www.footbag.org/events': NOTICE,
      'www.footbag.org/payments/webhook': NOTICE,
      'footbag.org/events': REDIRECT,
    });
    const res = run(['--function', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/payments\/webhook: expected pass-through/);
  });

  it('fails when the notice blankets preview, which is the defect the design exists to avoid', () => {
    stubAws({
      'www.footbag.org/events': NOTICE,
      'preview.footbag.org/members': NOTICE,
      'footbag.org/events': REDIRECT,
    });
    const res = run(['--function', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/preview\.footbag\.org\/members: expected pass-through/);
  });

  it('fails when www serves the platform while the notice is supposed to be up', () => {
    stubAws({ 'footbag.org/events': REDIRECT });
    const res = run(['--function', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/expected the 503 notice/);
  });

  it('fails when the apex redirect has been lost behind the notice', () => {
    stubAws({ 'www.footbag.org/events': NOTICE });
    const res = run(['--function', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/expected a 301 to www/);
  });
});

describe('verify-cutover-notice.sh: the same matrix after launch', () => {
  it('passes when every hostname serves the platform and the apex still redirects', () => {
    stubAws({ 'footbag.org/events': REDIRECT });
    const res = run(['--function', '--expect-live']);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('GATE: CUTOVER-NOTICE PASS');
  });

  it('fails when the notice is still up after launch was declared', () => {
    stubAws({
      'www.footbag.org/events': NOTICE,
      'footbag.org/events': REDIRECT,
    });
    const res = run(['--function', '--expect-live']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/expected pass-through to the platform, got a generated response/);
  });
});

describe('verify-cutover-notice.sh: which artifact it checks', () => {
  it('exercises the stage viewers reach, not the one written before publishing', () => {
    // Terraform writes the function and then publishes it. A publish that did
    // not land leaves the two stages holding different code, and a check that
    // reads the unpublished one would report a pass on a notice no visitor can
    // see. Both calls therefore name the published stage explicitly.
    stubAws({ 'footbag.org/events': REDIRECT });
    const res = run(['--function', '--expect-live']);
    expect(res.status, res.stdout + res.stderr).toBe(0);

    const calls = fs.readFileSync(argsLogPath(), 'utf-8');
    expect(calls).toMatch(/describe-function.*--stage LIVE/);
    expect(calls).toMatch(/test-function.*--stage LIVE/);
    expect(calls).not.toContain('DEVELOPMENT');
  });
});

/** One canned answer from the curl stub: the HTTP status, the Location, and curl's exit status. */
interface CurlAnswer {
  code: string;
  location?: string;
  rc?: number;
}

/** Where the curl stub records every URL it was asked for, one line per call. */
function curlLogPath(): string {
  return path.join(workDir, 'curl-urls.log');
}

/**
 * Install a `curl` stub that answers per URL, so the front door is exercised
 * without reaching any real name. The stub fills in the script's own -w format
 * the way curl does, replacing %{http_code} and %{redirect_url} with the canned
 * values, so the test does not restate the format the script chose. A URL with
 * no entry fails as an unresolvable name would. Exit 6 is curl's documented
 * "could not resolve host", and like real curl the stub still writes 000 for
 * the status when the request never happened.
 */
function stubCurl(answers: Record<string, CurlAnswer>, firstRound?: Record<string, CurlAnswer>): void {
  const caseOf = (round: Record<string, CurlAnswer>) => Object.entries(round)
    .map(
      ([url, a]) =>
        `  ${JSON.stringify(url)}) code=${JSON.stringify(a.code)}; loc=${JSON.stringify(a.location ?? '')}; rc=${a.rc ?? 0} ;;`,
    )
    .join('\n');
  const table = caseOf(answers);
  // A URL's first request answers from the first round, where one is given.
  const early = firstRound ? `if [[ "$(grep -cxF -- "$url" ${JSON.stringify(curlLogPath())})" == 1 ]]; then
case "$url" in
${caseOf(firstRound)}
  *) code="000"; loc=""; rc=6 ;;
esac
fi` : '';
  const script = `#!/usr/bin/env bash
fmt=""
url=""
prev=""
for a in "$@"; do
  if [[ "$prev" == "-w" ]]; then fmt="$a"; fi
  if [[ "$a" == https://* ]]; then url="$a"; fi
  prev="$a"
done
printf '%s\\n' "$url" >> ${JSON.stringify(curlLogPath())}
case "$url" in
${table}
  *) code="000"; loc=""; rc=6 ;;
esac
${early}
out="\${fmt//'%{http_code}'/$code}"
out="\${out//'%{redirect_url}'/$loc}"
printf '%s' "$out"
if [[ "$rc" == "6" ]]; then echo "curl: (6) Could not resolve host" >&2; fi
exit "$rc"
`;
  const p = path.join(binDir, 'curl');
  fs.writeFileSync(p, script);
  fs.chmodSync(p, 0o755);
}

const WWW_PAGE = 'https://www.footbag.org/events';
const PREVIEW_PAGE = 'https://preview.footbag.org/events';
// The apex probe carries a path and a query, so the Location can be
// held to both; the expected target is written out by hand.
const APEX_PROBE = 'https://footbag.org/events/year/2025?cutover-probe=1';
const APEX_TARGET = 'https://www.footbag.org/events/year/2025?cutover-probe=1';

describe('verify-cutover-notice.sh: the front door after launch', () => {
  it('passes when www serves, preview has no record and the apex carries path and query to www', () => {
    stubCurl({
      [WWW_PAGE]: { code: '200' },
      [APEX_PROBE]: { code: '301', location: APEX_TARGET },
    });
    const res = run(['--front-door', '--expect-live']);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('GATE: CUTOVER-NOTICE PASS');
    // Defect caught: a launch check that never asked about preview, or never
    // sent the apex a path and a query, would pass without proving either.
    const urls = fs.readFileSync(curlLogPath(), 'utf-8').split('\n');
    expect(urls).toContain(PREVIEW_PAGE);
    expect(urls).toContain(APEX_PROBE);
  });

  // Defect caught: the check run seconds after the records move failing on a
  // name not yet resolving everywhere, or passing on an earlier round's
  // failure; or a wait that never gives up.
  it('asks again while the records spread, judges the last round alone, and gives up after its tries', () => {
    const served = { [WWW_PAGE]: { code: '200' }, [APEX_PROBE]: { code: '301', location: APEX_TARGET } };
    const spreading = { [WWW_PAGE]: { code: '000', rc: 6 }, [APEX_PROBE]: { code: '000', rc: 6 } };
    const tries = { VERIFY_NOTICE_TRIES: '3', VERIFY_NOTICE_WAIT_SECS: '0' };
    const asked = () => fs.readFileSync(curlLogPath(), 'utf-8').split('\n').filter((u) => u === APEX_PROBE).length;
    stubCurl(served, spreading);
    const res = run(['--front-door', '--expect-live'], tries);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toMatch(/failed: 0/);
    expect(asked()).toBe(2);

    fs.rmSync(curlLogPath());
    stubCurl(spreading);
    const never = run(['--front-door', '--expect-live'], tries);
    expect(never.status).toBe(1);
    expect(never.stdout).toContain('GATE: CUTOVER-NOTICE FAIL: 2 expectation(s) unmet');
    expect(asked()).toBe(3);
  });

  it('fails when preview still answers after launch, because its record was not removed', () => {
    stubCurl({
      [WWW_PAGE]: { code: '200' },
      [PREVIEW_PAGE]: { code: '200' },
      [APEX_PROBE]: { code: '301', location: APEX_TARGET },
    });
    const res = run(['--front-door', '--expect-live']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/preview: expected no DNS record after launch, but it answered 200/);
  });

  it('fails when preview resolves but does not connect, which is still a published record', () => {
    // Exit 28 is curl's timeout: the name resolved to an address. Only exit 6
    // proves there is no record.
    stubCurl({
      [WWW_PAGE]: { code: '200' },
      [PREVIEW_PAGE]: { code: '000', rc: 28 },
      [APEX_PROBE]: { code: '301', location: APEX_TARGET },
    });
    const res = run(['--front-door', '--expect-live']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/preview: .*exit 28/);
  });

  it('fails when the apex 301 drops the query string', () => {
    stubCurl({
      [WWW_PAGE]: { code: '200' },
      [APEX_PROBE]: { code: '301', location: 'https://www.footbag.org/events/year/2025' },
    });
    const res = run(['--front-door', '--expect-live']);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(`apex: expected a 301 to ${APEX_TARGET}`);
  });

  it('fails when the apex 301 drops the path and sends everyone to the www home page', () => {
    stubCurl({
      [WWW_PAGE]: { code: '200' },
      [APEX_PROBE]: { code: '301', location: 'https://www.footbag.org/?cutover-probe=1' },
    });
    const res = run(['--front-door', '--expect-live']);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(`apex: expected a 301 to ${APEX_TARGET}`);
  });

  it('fails when the apex no longer redirects at all', () => {
    stubCurl({
      [WWW_PAGE]: { code: '200' },
      [APEX_PROBE]: { code: '200' },
    });
    const res = run(['--front-door', '--expect-live']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/apex: expected 301, got 200/);
  });
});

describe('verify-cutover-notice.sh: the front door while the notice is up', () => {
  it('passes when www shows the notice, preview serves and the apex carries path and query to www', () => {
    stubCurl({
      [WWW_PAGE]: { code: '503' },
      [PREVIEW_PAGE]: { code: '200' },
      [APEX_PROBE]: { code: '301', location: APEX_TARGET },
    });
    const res = run(['--front-door', '--expect-notice']);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('GATE: CUTOVER-NOTICE PASS');
  });

  it('still requires preview to serve 200 during the window', () => {
    // Defect caught: the launch-time "no record" expectation leaking into the
    // window, where preview is the operator's only way onto the real site.
    stubCurl({
      [WWW_PAGE]: { code: '503' },
      [PREVIEW_PAGE]: { code: '503' },
      [APEX_PROBE]: { code: '301', location: APEX_TARGET },
    });
    const res = run(['--front-door', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/preview page path: expected 200, got 503/);
  });

  it('fails when the apex 301 drops the query string while the notice is up', () => {
    // Defect caught: the redirect losing the query during the window, which a
    // status-only check would pass because the answer is still a 301.
    stubCurl({
      [WWW_PAGE]: { code: '503' },
      [PREVIEW_PAGE]: { code: '200' },
      [APEX_PROBE]: { code: '301', location: 'https://www.footbag.org/events/year/2025' },
    });
    const res = run(['--front-door', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain(`apex: expected a 301 to ${APEX_TARGET}`);
  });
});

describe('verify-cutover-notice.sh: preconditions', () => {
  it('refuses when the function cannot be read, rather than reporting a pass over nothing', () => {
    const p = path.join(binDir, 'aws');
    fs.writeFileSync(p, '#!/usr/bin/env bash\nprintf "None"\nexit 0\n');
    fs.chmodSync(p, 0o755);
    const res = run(['--function', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('could not read the ETag');
  });
});

/**
 * Install an `aws` stub whose describe-function and test-function each either
 * answer (an ETag, a pass-through) or fail the way the CLI does: a blank line
 * and then the service's error on stderr, exit 254. The error lines follow the
 * CLI's error shape; the script matches only the documented error code in them.
 */
function stubAwsFailing(fail: { describe?: string; test?: string }): void {
  const say = (msg?: string) =>
    msg ? `printf '\\n%s\\n' ${JSON.stringify(msg)} >&2; exit 254` : '';
  const script = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(argsLogPath())}
case "$*" in
  *describe-function*) ${say(fail.describe) || "printf 'ETAGSTUB123'; exit 0"} ;;
  *test-function*) ${say(fail.test) || 'printf \'{"request":{"uri":"/"}}\'; exit 0'} ;;
esac
exit 0
`;
  const p = path.join(binDir, 'aws');
  fs.writeFileSync(p, script);
  fs.chmodSync(p, 0o755);
}

const TOKEN_REFUSED =
  'An error occurred (InvalidClientTokenId) when calling the DescribeFunction operation: The security token included in the request is invalid.';
const NOT_PUBLISHED =
  'An error occurred (NoSuchFunctionExists) when calling the DescribeFunction operation: The specified function does not exist.';
const TEST_DENIED =
  'An error occurred (AccessDenied) when calling the TestFunction operation: User is not authorized to perform: cloudfront:TestFunction';

describe('verify-cutover-notice.sh: a refused AWS read is not a missing function', () => {
  // Defect caught: an expired session or a refused credential read as an
  // unpublished function, sending the operator to re-publish it instead of
  // renewing the credential, with the CLI's own message thrown away.
  it('reports a refused describe-function with the CLI message, and tests nothing', () => {
    stubAwsFailing({ describe: TOKEN_REFUSED });
    const res = run(['--function', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(TOKEN_REFUSED);
    expect(res.stderr).not.toContain('must exist and be published');
    expect(fs.readFileSync(argsLogPath(), 'utf-8')).not.toContain('test-function');
  });

  it('still reports the function as unpublished when the CLI says it does not exist', () => {
    stubAwsFailing({ describe: NOT_PUBLISHED });
    const res = run(['--function', '--expect-notice']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('must exist and be published');
  });

  // Defect caught: a refused test-function call reported as a function that
  // returned nothing, with the reason the call failed discarded.
  it('carries the CLI message into each failed function test', () => {
    stubAwsFailing({ test: TEST_DENIED });
    const res = run(['--function', '--expect-live']);
    expect(res.status).toBe(1);
    const failed = res.stdout.split('\n').filter((l) => l.includes('FAIL  '));
    expect(failed).toHaveLength(4);
    for (const line of failed) expect(line).toContain(TEST_DENIED);
  });
});

/**
 * Starts the script in its own process group and resolves once a stub has
 * announced on fd 3 that it is in flight, so the signal lands mid-run rather
 * than before the traps exist or after the verdict. The signal goes to the
 * whole group, as a terminal's Ctrl-C or a closed session does.
 */
async function startRun(args: string[], env: Record<string, string>) {
  const child = spawn('bash', [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    detached: true,
  });
  let out = '';
  child.stdout!.on('data', (d) => { out += String(d); });
  child.stderr!.on('data', (d) => { out += String(d); });
  const closed = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  const started = new Promise<void>((resolve) => child.stdio[3]!.once('data', () => resolve()));
  const ended = closed.then(() => { throw new Error(`the run ended before a stub was in flight:\n${out}`); });
  await Promise.race([started, ended]);
  const signal = (sig: NodeJS.Signals) => process.kill(-child.pid!, sig);
  return { signal, closed, output: () => out };
}

/**
 * The tool's call number `hangOn` announces itself and never returns on its
 * own; every other call answers at once with `answer`, so a run that ignores
 * the signal goes on to a verdict instead of hanging.
 */
function stubHangingOnce(name: 'curl' | 'aws', log: string, answer: string, hangOn: number, before = ''): void {
  const p = path.join(binDir, name);
  fs.writeFileSync(p, `#!/usr/bin/env bash
${before}
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if (( $(wc -l < ${JSON.stringify(log)}) == ${hangOn} )); then echo started >&3; exec sleep 30; fi
${answer}
`);
  fs.chmodSync(p, 0o755);
}

const linesIn = (file: string) => fs.readFileSync(file, 'utf-8').trim().split('\n').length;

describe('verify-cutover-notice.sh: an interrupt ends the run', () => {
  // Defect caught: the operator's Ctrl-C (or a terminate or hang-up) only
  // cleans up, the wait goes on through every remaining round, and the run
  // ends on a FAIL verdict nobody asked for instead of the interrupt status.
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('stops the front-door wait on %s with exit %i and no verdict', async (sig, want) => {
    // The second request after launch is the preview probe, whose own failure
    // is an answer the verdict reads, so an interrupt there must not be taken
    // for one.
    stubHangingOnce('curl', curlLogPath(), "printf '000'; exit 6", 2);
    const { signal, closed, output } = await startRun(
      ['--front-door', '--expect-live'],
      { VERIFY_NOTICE_TRIES: '5', VERIFY_NOTICE_WAIT_SECS: '0' },
    );
    signal(sig);
    const code = await closed;
    expect(code, output()).toBe(want);
    expect(output()).not.toContain('GATE: CUTOVER-NOTICE');
    expect(linesIn(curlLogPath())).toBe(2);
  });

  // Defect caught: an interrupt in --function mode removing the scratch
  // directory and then dying on the next write with no verdict and exit 1,
  // or leaving the scratch directory behind.
  it('stops the function test on SIGINT with exit 130 and leaves no scratch behind', async () => {
    const tmp = path.join(workDir, 'tmp');
    fs.mkdirSync(tmp);
    const testCalls = path.join(workDir, 'aws-test-calls.log');
    stubHangingOnce(
      'aws',
      testCalls,
      `printf '{"request":{"uri":"/"}}'`,
      1,
      `if [[ "$*" == *describe-function* ]]; then printf 'ETAGSTUB123'; exit 0; fi
[[ "$*" == *test-function* ]] || exit 0`,
    );
    const { signal, closed, output } = await startRun(['--function', '--expect-live'], { TMPDIR: tmp });
    signal('SIGINT');
    const code = await closed;
    expect(code, output()).toBe(130);
    expect(output()).not.toContain('GATE: CUTOVER-NOTICE');
    expect(linesIn(testCalls)).toBe(1);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
