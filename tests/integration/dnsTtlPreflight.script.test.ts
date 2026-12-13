/**
 * Contract tests for scripts/dns-ttl-preflight.sh: the gate that the apex
 * and www serve the low TTL before the operator flips them to the distribution.
 *
 * The gate asks for an observation from the zone's own nameservers, and the
 * script's whole job is to make that observation and fail when it is not what
 * the gate requires. Three properties carry the risk and are pinned here. It
 * must never write, because Terraform owns the TTL in both the legacy-mirror
 * state and the alias state and a second writer for one value is the collision
 * the records-actor posture exists to prevent. It must report an alias as an
 * alias, since an alias has no TTL of its own and a name that has already
 * flipped is exactly what an operator might point this at. And it must refuse a
 * name carrying more than one record set rather than reading the first and
 * calling the name verified.
 *
 * Hermetic: fake `dig` and `aws` executables on PATH serve the zone from
 * fixture files, and the fake `aws` logs its own argv so the no-write property
 * can be asserted rather than assumed. A fake `terraform`, through the
 * TF_OUTPUT_BIN seam, answers the zone id and the zone's nameservers the way
 * `terraform output` prints them: the id raw, the nameservers as a JSON list.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'dns-ttl-preflight.sh');

const NS = ['ns-1.awsdns-00.org', 'ns-2.awsdns-00.co.uk'];
const ZONE_ID = 'Z0EXAMPLE';

let dir: string;
let fakeBin: string;
let rrsDir: string;
let digDir: string;
let awsLog: string;

function writeFakes(): void {
  fakeBin = path.join(dir, 'bin');
  fs.mkdirSync(fakeBin, { recursive: true });

  // Answers the one read the script makes, keyed by the Name and Type it filters
  // on, and records every invocation so a write can be detected.
  fs.writeFileSync(
    path.join(fakeBin, 'aws'),
    [
      '#!/usr/bin/env bash',
      'printf \'%s\\n\' "$*" >> "$FAKE_AWS_LOG"',
      'if [[ "${FAKE_AWS_FAIL:-}" == "1" ]]; then exit 1; fi',
      'q=""; zone=""',
      'while [[ $# -gt 0 ]]; do',
      '  case "$1" in --query) q="$2"; shift 2 ;; --hosted-zone-id) zone="$2"; shift 2 ;; *) shift ;; esac',
      'done',
      // Only the zone Terraform reports holds the records, as in the estate.
      `if [[ "$zone" != ${JSON.stringify(ZONE_ID)} ]]; then echo "An error occurred (NoSuchHostedZone): No hosted zone found with ID: $zone" >&2; exit 254; fi`,
      'name=$(printf \'%s\' "$q" | sed -E "s/.*Name==.([^\']*)..*Type.*/\\1/")',
      'rtype=$(printf \'%s\' "$q" | sed -E "s/.*Type==.([^\']*).\\]/\\1/")',
      'f="${FAKE_RRS_DIR}/${name}${rtype}.json"',
      'if [[ -f "$f" ]]; then cat "$f"; else printf \'[]\\n\'; fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  fs.writeFileSync(
    path.join(fakeBin, 'dig'),
    [
      '#!/usr/bin/env bash',
      'ns=""; rec=""; rtype=""',
      'for a in "$@"; do',
      '  case "$a" in',
      '    @*) ns="${a#@}" ;;',
      '    +*) ;;',
      '    A|AAAA) rtype="$a" ;;',
      '    *) rec="$a" ;;',
      '  esac',
      'done',
      'if [[ "${FAKE_DIG_SILENT_NS:-}" == "$ns" ]]; then exit 0; fi',
      // An unreachable nameserver, reproduced exactly: real dig writes the
      // communications-error notice to STDOUT rather than stderr and exits 9.
      // That combination is what made the gate read the word "communications"
      // out of field two and report a dead nameserver as a wrong TTL.
      'if [[ "${FAKE_DIG_UNREACHABLE_NS:-}" == "$ns" ]]; then',
      '  printf \';; communications error to 75.144.20.98#53: timed out\\n\'',
      '  printf \';; no servers could be reached\\n\'',
      '  exit 9',
      'fi',
      'f="${FAKE_DIG_DIR}/${rec}${rtype}.txt"',
      'if [[ -f "$f" ]]; then cat "$f"; fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  // terraform -chdir=<dir> output -raw|-json <name>, answered for the production
  // tree only, with what FAKE_TF_ZONE_ID and FAKE_TF_NS hold; an empty
  // FAKE_TF_ZONE_ID stands for an output terraform cannot read.
  fs.writeFileSync(
    path.join(fakeBin, 'terraform'),
    [
      '#!/usr/bin/env bash',
      'case " $* " in',
      '  *" -chdir=terraform/production output -raw route53_zone_id "*)',
      '    if [[ -z "$FAKE_TF_ZONE_ID" ]]; then echo "Error: No outputs found." >&2; exit 1; fi',
      '    printf \'%s\' "$FAKE_TF_ZONE_ID"; exit 0 ;;',
      '  *" -chdir=terraform/production output -json route53_name_servers "*)',
      '    printf \'%s\' "$FAKE_TF_NS"; exit 0 ;;',
      'esac',
      'echo "Error: unexpected terraform call: $*" >&2',
      'exit 1',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
}

function simpleSet(ttl: number): string {
  return JSON.stringify([{ Name: 'x', Type: 'A', TTL: ttl, ResourceRecords: [{ Value: '1.2.3.4' }] }]);
}

function aliasSet(): string {
  return JSON.stringify([
    { Name: 'x', Type: 'A', AliasTarget: { DNSName: 'd1234abcdef8.cloudfront.net.' } },
  ]);
}

/** The zone as the fakes will serve it: which names hold what, and what dig returns. */
function seedZone(opts: {
  apex?: 'simple' | 'alias' | 'multiple';
  www?: 'simple' | 'alias' | 'multiple';
  apexTtl?: number;
  wwwTtl?: number;
}): void {
  const shape = (kind: 'simple' | 'alias' | 'multiple', ttl: number): string => {
    if (kind === 'alias') return aliasSet();
    if (kind === 'multiple') return JSON.stringify([...JSON.parse(simpleSet(ttl)), ...JSON.parse(simpleSet(ttl))]);
    return simpleSet(ttl);
  };

  fs.writeFileSync(path.join(rrsDir, 'footbag.org.A.json'), shape(opts.apex ?? 'simple', opts.apexTtl ?? 60));
  fs.writeFileSync(path.join(rrsDir, 'www.footbag.org.A.json'), shape(opts.www ?? 'simple', opts.wwwTtl ?? 60));

  // dig prints the served TTL in the second field of the answer line.
  fs.writeFileSync(
    path.join(digDir, 'footbag.org.A.txt'),
    `footbag.org.\t\t${opts.apexTtl ?? 60}\tIN\tA\t74.50.54.203\n`,
  );
  fs.writeFileSync(
    path.join(digDir, 'www.footbag.org.A.txt'),
    `www.footbag.org.\t\t${opts.wwwTtl ?? 60}\tIN\tA\t74.50.54.203\n`,
  );
}

/** The run's closing report: everything from its heading to the end of stderr. */
function reportOf(stderr: string): string {
  const at = stderr.lastIndexOf('==== Closing report');
  return at < 0 ? '' : stderr.slice(at);
}

function run(
  args: string[] = ['--phase', 'handover'],
  overrides: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      // The zone read is preceded by settling and proving an identity, which is
      // a different question from the one the fake route53 answers.
      ...awsIdentityStubEnv(dir),
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      TF_OUTPUT_BIN: path.join(fakeBin, 'terraform'),
      FAKE_TF_ZONE_ID: ZONE_ID,
      FAKE_TF_NS: JSON.stringify(NS),
      FAKE_RRS_DIR: rrsDir,
      FAKE_DIG_DIR: digDir,
      FAKE_AWS_LOG: awsLog,
      ...overrides,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-dnsttl-'));
  rrsDir = path.join(dir, 'rrs');
  digDir = path.join(dir, 'dig');
  awsLog = path.join(dir, 'aws.log');
  fs.mkdirSync(rrsDir);
  fs.mkdirSync(digDir);
  fs.writeFileSync(awsLog, '');
  writeFakes();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('dns-ttl-preflight: it observes and never writes', () => {
  it('passes when every authoritative nameserver serves the required TTL', () => {
    seedZone({});
    const res = run();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('GATE: DNS-TTL PASS');
  });

  it('records the observed value for every name and every nameserver, so the cutover log carries it', () => {
    seedZone({});
    const res = run();
    expect(res.stdout).toContain('observed: footbag.org. A ttl=60 from ns-1.awsdns-00.org');
    expect(res.stdout).toContain('observed: footbag.org. A ttl=60 from ns-2.awsdns-00.co.uk');
    expect(res.stdout).toContain('observed: www.footbag.org. A ttl=60 from ns-1.awsdns-00.org');
  });

  it('never issues a record change: Terraform owns the TTL and a second writer collides with it', () => {
    seedZone({});
    run();
    const calls = fs.readFileSync(awsLog, 'utf8');
    expect(calls).toContain('list-resource-record-sets');
    expect(calls).not.toContain('change-resource-record-sets');
    expect(calls).not.toContain('UPSERT');
  });
});

describe('dns-ttl-preflight: it fails when the gate is not met', () => {
  it('fails and names both values when a record serves a TTL other than the required one', () => {
    seedZone({ wwwTtl: 3600 });
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('GATE: DNS-TTL FAIL');
    expect(res.stdout).toContain('www.footbag.org. A served ttl 3600');
    expect(res.stdout).toContain('gate requires 60');
  });

  it('fails when an authoritative nameserver returns no answer at all', () => {
    seedZone({});
    const res = run(['--phase', 'handover'], { FAKE_DIG_SILENT_NS: 'ns-2.awsdns-00.co.uk' });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('returned no answer from ns-2.awsdns-00.co.uk');
  });

  it('reports an unreachable nameserver as a reachability failure, never as a TTL value', () => {
    // Found by running this gate against the real zone: one of the four
    // nameservers footbag.org is delegated to was down, and the gate printed
    // "ttl=communications" and then failed for a TTL mismatch. dig writes its
    // communications-error notice to stdout, so the empty-answer branch above
    // cannot fire, and field two of ";; communications error to ..." is the word
    // "communications". An operator reading that goes to the zone's records to
    // fix a problem that is not there, while the real fault -- a dead nameserver
    // -- goes unnamed. A TTL the gate cannot actually observe must never be
    // reported as an observed TTL.
    seedZone({});
    const res = run(['--phase', 'handover'], { FAKE_DIG_UNREACHABLE_NS: 'ns-2.awsdns-00.co.uk' });
    expect(res.status).toBe(1);
    expect(res.stdout).not.toMatch(/ttl=communications/);
    expect(res.stdout).not.toMatch(/served ttl communications/);
    expect(res.stdout).toContain('could not be looked up on ns-2.awsdns-00.co.uk');
    // And the reachable nameserver is still observed, so one dead server does
    // not hide the TTL the others serve.
    expect(res.stdout).toMatch(/observed: footbag\.org\. A ttl=60 from ns-1\.awsdns-00\.org/);
    // dig's own closing notice is carried into the listed failure, so the
    // operator learns no server answered without rerunning dig by hand.
    expect(reportOf(res.stderr)).toMatch(
      /Errors[^]*could not be looked up on ns-2\.awsdns-00\.co\.uk \(dig exit 9: no servers could be reached\)/,
    );
  });

  it('fails when the zone cannot be read rather than passing on an empty result', () => {
    seedZone({});
    const res = run(['--phase', 'handover'], { FAKE_AWS_FAIL: '1' });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('cannot read');
  });

  it('fails when one name has no A record, even while the other passes', () => {
    // Defect caught: an absent A set was skipped like an absent AAAA, so with
    // www's address record missing and the apex observed at 60 the gate printed
    // PASS: the flip would go ahead with a name nothing serves, and the gate
    // that exists to see both names served at 60 never looked at it.
    seedZone({});
    fs.rmSync(path.join(rrsDir, 'www.footbag.org.A.json'));
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('GATE: DNS-TTL FAIL: www.footbag.org. A is not in zone Z0EXAMPLE');
    expect(res.stdout).not.toContain('GATE: DNS-TTL PASS');
    // The apex is still observed, so the record of what was seen stays whole.
    expect(res.stdout).toContain('observed: footbag.org. A ttl=60 from ns-1.awsdns-00.org');
    expect(reportOf(res.stderr)).toMatch(/Errors \(1\):[^]*www\.footbag\.org\. A is not in zone Z0EXAMPLE/);
  });

  it('fails when no A or AAAA record exists for the names at all', () => {
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('GATE: DNS-TTL FAIL: footbag.org. A is not in zone');
    expect(res.stdout).toContain('GATE: DNS-TTL FAIL: www.footbag.org. A is not in zone');
    expect(res.stdout).not.toContain('GATE: DNS-TTL PASS');
  });
});

describe('dns-ttl-preflight: record shapes it has to survive', () => {
  it('reports an alias as an alias and does not crash on a record set carrying no TTL', () => {
    seedZone({ www: 'alias' });
    const res = run();
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('www.footbag.org. A is an ALIAS');
    expect(res.stdout).toContain('inherited from its target');
    expect(res.stderr).not.toContain('KeyError');
  });

  it('refuses a name carrying more than one record set instead of reading the first', () => {
    seedZone({ apex: 'multiple' });
    const res = run();
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('has 2 record sets');
  });

  it('treats an absent AAAA as the expected state, since neither name carries IPv6', () => {
    seedZone({});
    const res = run();
    expect(res.status).toBe(0);
    expect(res.stdout).not.toContain('AAAA');
  });
});

describe('dns-ttl-preflight: preconditions', () => {
  it('refuses without a phase, and the refusal does not describe a flip on a zone we do not hold', () => {
    const res = run([]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--phase handover is required');
    expect(res.stderr).not.toContain('webmaster');
  });

  it('reads the zone and its nameservers from Terraform, and says the seam stood in', () => {
    seedZone({});
    const res = run();
    // Defect caught: the record sets are read from a zone other than the one
    // Terraform manages (the fake aws holds records for that zone only), so
    // the gate judges records the flip never touches.
    expect(res.status, res.stderr).toBe(0);
    expect(fs.readFileSync(awsLog, 'utf8')).toContain(`--hosted-zone-id ${ZONE_ID}`);
    // Defect caught: the servers asked are not the zone's own, so a cached or
    // foreign answer stands in for what the zone serves.
    for (const ns of NS) expect(res.stdout, ns).toContain(`observed: footbag.org. A ttl=60 from ${ns}`);
    // Defect caught: a stubbed run passes silently as evidence about the estate.
    expect(res.stderr).toMatch(/SYNTHETIC: TF_OUTPUT_BIN=/);
  });

  it('refuses when Terraform cannot report the zone id, or reports something that is not one', () => {
    seedZone({});
    // Defect caught: an unreadable output read as an empty zone, so the gate
    // asks AWS about nothing and fails for a reason it cannot name.
    const unread = run(['--phase', 'handover'], { FAKE_TF_ZONE_ID: '' });
    expect(unread.status).toBe(1);
    expect(unread.stderr).toContain('could not read route53_zone_id from terraform/production');
    expect(unread.stderr).toContain('Error: No outputs found.');
    // Defect caught: a value that is not a hosted zone id reaches the AWS call.
    const bad = run(['--phase', 'handover'], { FAKE_TF_ZONE_ID: 'not-a-zone' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("route53_zone_id 'not-a-zone' read from terraform/production is not a hosted zone id");
    expect(fs.readFileSync(awsLog, 'utf8')).not.toContain('list-resource-record-sets');
  });

  it('refuses when Terraform reports no nameservers for the zone', () => {
    seedZone({});
    // Defect caught: an empty server list passes the gate on zero observations.
    const res = run(['--phase', 'handover'], { FAKE_TF_NS: '[]' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Terraform reports no nameservers for the footbag.org zone');
    expect(res.stdout).not.toContain('GATE: DNS-TTL PASS');
  });

  it('refuses a TTL that is not a whole number of seconds rather than emitting it into a comparison', () => {
    seedZone({});
    const res = run(['--phase', 'handover'], { FOOTBAG_DNS_TTL_SECONDS: 'sixty' });
    // A bad tunable is refused before any work, as a usage error (exit 2).
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('whole number of seconds');
  });

  it('mock mode reports a skip, not a pass, because it performed no lookup', () => {
    const res = run(['--phase', 'handover', '--mock']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('proves nothing about the zone');
    // The sentence disclaiming the result is not enough on its own: the
    // aggregator harvests the gate line for its summary, so a mock run reporting
    // PASS puts a pass into a checklist where nothing was observed, with the
    // disclaimer buried in the same line.
    expect(res.stdout).toContain('GATE: DNS-TTL SKIPPED');
    expect(res.stdout).not.toContain('GATE: DNS-TTL PASS');
    // The skip is not proven rather than a warning: the checklist running it
    // lists the skipped gate as its own warning, and a second one from here
    // would count the same skip twice.
    const report = reportOf(res.stderr);
    expect(report).toMatch(/Not proven:[^]*mock mode performed no lookup/);
    expect(report).not.toMatch(/Warnings \(/);
  });
});
