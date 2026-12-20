/**
 * Contract tests for scripts/check-certificate-transparency.sh: the check that
 * reads the public certificate logs for the domain.
 *
 * Why the check exists, and therefore what these pin. The authorisation record
 * at the apex constrains which authority may issue for a name under the domain.
 * It does not constrain who may prove control to that authority, and the system
 * addresses that authority accepts as proof reach the outgoing operator's host
 * until the apex mail records move. Through that window the zone cannot answer
 * whether a certificate exists, so the logs are the only source and a run that
 * cannot read them must say so rather than report silence.
 *
 * Four properties carry the risk. An unreadable log must never be reported as an
 * empty one. A name outside the served set whose certificate is still valid, or
 * was issued within the last 200 days, must fail rather than be summarised; only
 * a long-expired one is reported as historical evidence without failing.
 * The served set must be derived from the domain the operator names, so a run
 * against one domain cannot pass on another's names. And the run must refuse
 * without a domain, because which domain is read is exactly the thing that must
 * not come from ambient state.
 *
 * Hermetic: a fake reader on the seam serves fixture responses; nothing reaches
 * the network.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-certificate-transparency.sh');

let dir: string;

/** Writes a stub reader that prints `body` and exits `code`. */
function writeReader(body: string, code = 0): string {
  const stub = path.join(dir, 'reader');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\ncat <<'JSON'\n${body}\nJSON\nexit ${code}\n`, {
    mode: 0o755,
  });
  return stub;
}

/** The waits the run asked for between tries, one per line, as the sleep stand-in logged them. */
const waits = (): string[] => {
  const log = path.join(dir, 'waits');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
};

/**
 * Every run waits through a stand-in that logs the seconds asked for and returns
 * at once, so a case about a failing log never sleeps the real 40 seconds.
 */
function run(args: string[], reader?: string, tmp?: string): ReturnType<typeof spawnSync> {
  const sleeper = path.join(dir, 'sleeper');
  fs.writeFileSync(sleeper, `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> ${JSON.stringify(path.join(dir, 'waits'))}\n`, {
    mode: 0o755,
  });
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, FOOTBAG_CT_SLEEP_BIN: sleeper, ...(reader ? { FOOTBAG_CURL_BIN: reader } : {}), ...(tmp ? { TMPDIR: tmp } : {}) },
    ...SPAWN_GUARD,
  });
}

/**
 * A reader that fails its first `failures` calls the way curl does with --fail
 * on a gateway error (its own error line on stderr, exit 22), then answers `body`.
 */
function flakyReader(failures: number, body: string): string {
  const stub = path.join(dir, 'flaky-reader');
  const count = path.join(dir, 'reads');
  fs.writeFileSync(
    stub,
    [
      '#!/usr/bin/env bash',
      `n=$(( $(cat ${JSON.stringify(count)} 2>/dev/null || echo 0) + 1 ))`,
      `echo "$n" > ${JSON.stringify(count)}`,
      `if (( n <= ${failures} )); then`,
      '  echo "curl: (22) The requested URL returned error: 502 (try $n)" >&2',
      '  exit 22',
      'fi',
      `cat <<'JSON'\n${body}\nJSON`,
    ].join('\n'),
    { mode: 0o755 },
  );
  return stub;
}
const readsMade = (): number => {
  const count = path.join(dir, 'reads');
  return fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8').trim()) : 0;
};

beforeEach(() => {
  dir = createScratchDir('cert-transparency');
});

afterEach(() => {
  removeScratch(dir);
});

// One row of the public log's JSON exactly as it answered for this domain,
// captured 2026-10-06 from crt.sh: a certificate for the legacy host that expired
// in 2016. The validity fields are read from this shape, so the fixture keeps the
// row whole rather than the two fields the classification uses.
const CAPTURED_EXPIRED_ROW = {
  issuer_ca_id: 1558,
  issuer_name: 'C=US, O=GeoTrust Inc., CN=RapidSSL SHA256 CA - G3',
  common_name: 'rimu2.footbag.org',
  name_value: 'rimu2.footbag.org',
  id: 10034592,
  not_before: '2015-02-11T22:41:55',
  not_after: '2016-05-16T03:02:24',
  serial_number: '025255',
  result_count: 2,
};

/** A log timestamp `days` from now, in the log's own format. */
function logMoment(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 19);
}

describe('judging a logged certificate by its validity window', () => {
  it('reports a long-expired certificate outside the served set as evidence, without failing', () => {
    const r = run(['--domain', 'footbag.org'], writeReader(JSON.stringify([CAPTURED_EXPIRED_ROW])));
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toMatch(/HISTORICAL\s+rimu2\.footbag\.org\s+expired 2016-05-16T03:02:24Z/);
    expect(r.stdout).toMatch(/outside it:\s+0/);
  });

  it('judges a long log without stalling on its size', () => {
    // Defect caught: work on the answer whose cost grows with the square of its
    // text leaves the operator waiting minutes on a check that looks hung. The
    // rows are the captured one repeated, so each is a real row's size; how many
    // the log holds is not known here, so the count is simply large: 4,000 rows,
    // over a megabyte, every certificate a domain renewing several names could
    // log across many years. The spawn guard kills a stalled run.
    const rows = Array.from({ length: 4000 }, (_, id) => ({ ...CAPTURED_EXPIRED_ROW, id }));
    const r = run(['--domain', 'footbag.org'], writeReader(JSON.stringify(rows, null, 1)));
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toMatch(/HISTORICAL\s+rimu2\.footbag\.org/);
  });

  it('leaves no temp file behind', () => {
    // Defect caught: every run leaving its error file in the temp directory.
    // The reader lists that directory, so the file is known to have existed.
    const tmp = path.join(dir, 'tmp');
    const held = path.join(dir, 'held');
    fs.mkdirSync(tmp);
    const reader = path.join(dir, 'listing-reader');
    fs.writeFileSync(reader, `#!/usr/bin/env bash\nls "$TMPDIR" > ${JSON.stringify(held)}\necho '[]'\n`, { mode: 0o755 });
    const r = run(['--domain', 'footbag.org'], reader, tmp);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(fs.readFileSync(held, 'utf8')).not.toBe('');
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('reads an empty log as nothing logged, however it is spaced', () => {
    // Defect caught: an answer holding no certificate reaches the parser as an
    // unreadable one, or one that holds a certificate passes as holding none.
    for (const body of ['', '[]', ' [ ] ', '\n[\n]\n']) {
      const r = run(['--domain', 'footbag.org'], writeReader(body));
      expect(r.status, JSON.stringify(body)).toBe(0);
      expect(r.stdout, JSON.stringify(body)).toContain('pass (nothing logged)');
    }
  });

  it('fails on a certificate outside the served set that is still valid', () => {
    const body = JSON.stringify([
      CAPTURED_EXPIRED_ROW,
      { ...CAPTURED_EXPIRED_ROW, id: 1, not_before: logMoment(-400), not_after: logMoment(30) },
    ]);
    const r = run(['--domain', 'footbag.org'], writeReader(body));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/UNEXPECTED\s+rimu2\.footbag\.org\s+not in the served set \(valid until/);
  });

  it('fails on a certificate issued inside the window even after it has expired', () => {
    // A short-lived certificate obtained through the window above and already
    // lapsed still says someone proved control of the name recently.
    const body = JSON.stringify([
      { ...CAPTURED_EXPIRED_ROW, name_value: 'rogue.footbag.org', not_before: logMoment(-40), not_after: logMoment(-1) },
    ]);
    const r = run(['--domain', 'footbag.org'], writeReader(body));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/UNEXPECTED\s+rogue\.footbag\.org\s+not in the served set \(issued/);
  });

  it('judges each name an entry covers, so a served name cannot carry an unexpected one past', () => {
    const body = JSON.stringify([
      { ...CAPTURED_EXPIRED_ROW, name_value: 'www.footbag.org\nshadow.footbag.org', not_before: logMoment(-10), not_after: logMoment(80) },
    ]);
    const r = run(['--domain', 'footbag.org'], writeReader(body));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/EXPECTED\s+www\.footbag\.org/);
    expect(r.stdout).toMatch(/UNEXPECTED\s+shadow\.footbag\.org/);
  });
});

describe('check-certificate-transparency.sh', () => {
  it('refuses to run without a domain, rather than defaulting to one', () => {
    const r = run([]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--domain is required/);
  });

  it('says on stderr when it is reading a stub rather than the logs', () => {
    const r = run(['--domain', 'footbag.org'], writeReader('[]'));
    expect(r.stderr).toMatch(/reads a stub rather than the public logs/);
  });

  it('passes and says so when no certificate is logged', () => {
    const r = run(['--domain', 'footbag.org'], writeReader('[]'));
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/No certificate is logged/);
  });

  it('passes when every logged name is in the served set', () => {
    const body = JSON.stringify([
      { name_value: 'footbag.org' },
      { name_value: 'www.footbag.org' },
      { name_value: 'archive.footbag.org' },
    ]);
    const r = run(['--domain', 'footbag.org'], writeReader(body));
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/in the served set: 3/);
    expect(r.stdout).toMatch(/outside it:\s+0/);
  });

  it('fails on a name outside the served set and names it', () => {
    const body = JSON.stringify([
      { name_value: 'www.footbag.org' },
      { name_value: 'rimu2.footbag.org' },
    ]);
    const r = run(['--domain', 'footbag.org'], writeReader(body));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/UNEXPECTED\s+rimu2\.footbag\.org/);
    expect(r.stderr).toMatch(/not in the served set/);
  });

  it('refuses to treat an unreadable log as an empty one', () => {
    const r = run(['--domain', 'footbag.org'], writeReader('', 7));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read the certificate logs/);
    expect(r.stderr).toMatch(/An unreadable log is not an empty one/);
  });

  it('reads the logs on a later try when the first ones fail, waiting 10 then 30 seconds', () => {
    const r = run(['--domain', 'footbag.org'], flakyReader(2, '[]'));
    // Defect caught: one busy moment at the public log fails the gate, and the
    // operator has to notice, wait and re-run by hand.
    expect(r.status, String(r.stderr)).toBe(0);
    expect(r.stdout).toMatch(/pass \(nothing logged\)/);
    expect(readsMade()).toBe(3);
    expect(waits()).toEqual(['10', '30']);
  });

  it('gives up after three tries, naming curl\'s own last error, and never waits after the last', () => {
    const r = run(['--domain', 'footbag.org'], flakyReader(5, '[]'));
    // Defect caught: a failed read is reported with no reason (curl's words
    // discarded), so the operator cannot tell a rate limit from a broken
    // network; or the run keeps trying past its bound.
    expect(r.status).toBe(1);
    expect(readsMade()).toBe(3);
    expect(waits()).toEqual(['10', '30']);
    expect(r.stderr).toMatch(/^FAIL: could not read the certificate logs .*returned error: 502 \(try 3\), exit 22$/m);
  });

  it('refuses to treat an HTTP error with an empty body as an empty log', () => {
    // curl's documented contract: without --fail an HTTP error status still exits
    // 0 and prints the (here empty) body; with --fail it exits 22. The stub keeps
    // that contract, so a run that drops --fail reads a rate-limited log as
    // "nothing logged" and passes.
    const stub = path.join(dir, 'reader');
    fs.writeFileSync(
      stub,
      '#!/usr/bin/env bash\nfor a in "$@"; do [[ "$a" == --fail || "$a" == -f ]] && exit 22; done\nexit 0\n',
      { mode: 0o755 },
    );
    const r = run(['--domain', 'footbag.org'], stub);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read the certificate logs/);
    expect(r.stdout).not.toMatch(/pass \(nothing logged\)/);
  });

  it('shows the validity dates of a certificate for a served name, so the operator can judge it', () => {
    const body = JSON.stringify([
      { ...CAPTURED_EXPIRED_ROW, name_value: 'www.footbag.org', not_before: logMoment(-10), not_after: logMoment(80) },
    ]);
    const r = run(['--domain', 'footbag.org'], writeReader(body));
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/EXPECTED\s+www\.footbag\.org\s+valid until \d{4}-\d{2}-\d{2}T/);
  });

  it('derives the served set from the domain it was given', () => {
    // www of ANOTHER domain is not in this domain's served set, so a run that
    // built the set from a hardcoded name rather than from --domain would pass
    // this and must not.
    const body = JSON.stringify([{ name_value: 'www.footbag.org' }]);
    const r = run(['--domain', 'example.org'], writeReader(body));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/UNEXPECTED\s+www\.footbag\.org/);
  });

  it('does not call the real reader a stub when the seam names it', () => {
    // Mock mode reads nothing, so this asks only what the run says about its reader.
    const r = spawnSync('bash', [SCRIPT, '--mock', '--domain', 'footbag.org'], {
      encoding: 'utf8',
      env: { ...process.env, FOOTBAG_CURL_BIN: 'curl' },
      ...SPAWN_GUARD,
    });
    expect(r.status).toBe(0);
    expect(r.stderr).not.toMatch(/reads a stub/);
  });

  it('writes the report to --out as well as printing it', () => {
    const out = path.join(dir, 'report.txt');
    const r = run(['--domain', 'footbag.org', '--out', out], writeReader('[]'));
    expect(r.status).toBe(0);
    expect(fs.readFileSync(out, 'utf8')).toMatch(/No certificate is logged/);
  });
});
