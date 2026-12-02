/**
 * scripts/resync-zone-mirror.sh -- apply the record changes that bring the
 * Route 53 copy of footbag.org back in line with a fresh capture, then prove it.
 *
 * The run's verdict is the mirror check's verdict, so the suite drives the whole
 * run end to end against stand-ins: a terraform stub for the output reads and the
 * plan, and dig and listing stubs for the check. The apply itself needs a typed
 * word on a terminal, which no test has; the cases that reach the check do so on
 * a plan with nothing to apply, which is also the re-run after a stop between
 * the two steps.
 *
 * What must never happen: a check that runs after a refused apply and reads as
 * though the copy was re-synced; a run that passes without checking; a report
 * that lands somewhere other than the evidence directory or overwrites an earlier
 * one; or the check pointed at a server the zone does not name.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, readdirSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/resync-zone-mirror.sh');

/** A capture as a zone transfer writes it: the SOA opens and closes it, which the
 *  apply's removal check requires before it judges any removal against the file. */
const SOA = 'footbag.org.\t720\tIN\tSOA\tdns1.example.net. hostmaster.example.net. 1 2 3 4 5';
const captureWith = (...extra: string[]): string =>
  [
    SOA,
    'footbag.org.\t720\tIN\tNS\tdns1.example.net.',
    'footbag.org.\t720\tIN\tA\t198.51.100.10',
    'www.footbag.org.\t720\tIN\tCNAME\tfootbag.org.',
    ...extra,
    SOA,
    '',
  ].join('\n');
const CAPTURE = captureWith();

/** The record sets the mirror holds, as the listing answers: name then type. */
const LISTING = ['footbag.org.\tSOA', 'footbag.org.\tNS', 'footbag.org.\tA', 'www.footbag.org.\tA'].join(
  '\n',
);

/** A dig stand-in answering authoritatively; the apex address is the argument,
 *  and the apex text strings, when given, are what the mirror serves there. */
function digBody(apexAddress: string, apexTxt: string[] = []): string {
  const txt = apexTxt.map((s) => `footbag.org.\\t60\\tIN\\tTXT\\t\\"${s}\\"`).join('\\n');
  return `
case "\${@: -2:1} \${@: -1}" in
  "footbag.org. TXT") echo ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1"
    echo ";; flags: qr aa rd; QUERY: 1, ANSWER: 1, AUTHORITY: 0"
    echo -e "${txt}"; exit 0 ;;
esac`.repeat(apexTxt.length ? 1 : 0) + `
echo "dig $*" >> "\${DIG_LOG}"
name="\${@: -2:1}"; type="\${@: -1}"
echo ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1"
echo ";; flags: qr aa rd; QUERY: 1, ANSWER: 1, AUTHORITY: 0"
case "\$name \$type" in
  "footbag.org. SOA") echo -e "footbag.org.\\t900\\tIN\\tSOA\\tns-1.example.net. a.example.net. 1 2 3 4 5" ;;
  "footbag.org. A") echo -e "footbag.org.\\t60\\tIN\\tA\\t${apexAddress}" ;;
  "www.footbag.org. A") echo -e "www.footbag.org.\\t60\\tIN\\tA\\t${apexAddress}" ;;
  "footbag.org. CAA") echo -e "footbag.org.\\t300\\tIN\\tCAA\\t0 issue \\"amazon.com\\"\\nfootbag.org.\\t300\\tIN\\tCAA\\t0 issuewild \\";\\"" ;;
  *) echo "" ;;
esac`;
}

interface Change {
  type: string;
  address: string;
  actions: string[];
  before?: { name: string; type: string };
}

let dir: string;
let evidence: string;
let capture: string;
let tfLog: string;
let digLog: string;

beforeEach(() => {
  dir = createScratchDir('resynczone');
  evidence = join(dir, 'evidence');
  mkdirSync(evidence);
  capture = join(dir, 'footbag.org.capture.zone');
  writeFileSync(capture, CAPTURE, 'utf-8');
  tfLog = join(dir, 'terraform.log');
  digLog = join(dir, 'dig.log');
});

afterEach(() => {
  removeScratch(dir);
});

function stub(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`, 'utf-8');
  chmodSync(path, 0o755);
  return path;
}

/**
 * One terraform stand-in serving both the output reads and the apply wrapper's
 * plan, show and apply, logging every call.
 */
function terraformStub(opts: { plan?: Change[]; zoneIdFails?: boolean; planFails?: boolean } = {}): string {
  const planJson = JSON.stringify({
    variables: {},
    resource_changes: (opts.plan ?? []).map((c) => ({
      address: c.address,
      type: c.type,
      change: { actions: c.actions, before: c.before ?? null, after: null, after_unknown: {} },
    })),
  });
  return stub(
    'terraform',
    [
      `echo "terraform $*" >> "${tfLog}"`,
      'case " $* " in',
      '  *" output -raw route53_zone_id "*)',
      opts.zoneIdFails
        ? '    echo "Error: No outputs found. The state file either has no outputs defined" >&2; exit 1 ;;'
        : "    printf '%s' Z0TEST; exit 0 ;;",
      '  *" output -json route53_name_servers "*)',
      `    printf '%s' '["ns-1.example.net","ns-2.example.net"]'; exit 0 ;;`,
      ...(opts.planFails
        ? ['  *" plan "*)', '    echo "Error: No valid credential sources found" >&2; exit 1 ;;']
        : []),
      '  *" show "*)',
      `    cat <<'PLANJSON'`,
      planJson,
      'PLANJSON',
      '    exit 0 ;;',
      'esac',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    -out=*) printf "saved-plan-body" > "${arg#-out=}" ;;',
      '  esac',
      'done',
      'exit 0',
    ].join('\n'),
  );
}

function run(
  args: string[],
  opts: {
    plan?: Change[];
    zoneIdFails?: boolean;
    planFails?: boolean;
    apexAddress?: string;
    evidenceDir?: string;
    /** The apex text strings the mirror serves; adds the apex TXT set to the listing. */
    apexTxt?: string[];
    /** The production values file's contents; unset is a file listing no apex strings. */
    tfvars?: string;
    /** Points the values-file seam at this path without writing it. */
    tfvarsPath?: string;
  } = {},
) {
  const tf = terraformStub(opts);
  const dig = stub('dig', digBody(opts.apexAddress ?? '198.51.100.10', opts.apexTxt));
  const listing = opts.apexTxt ? `${LISTING}\nfootbag.org.\tTXT` : LISTING;
  const aws = stub('aws', `cat <<'EOF'\n${listing}\nEOF`);
  // Every run reads a values file the test owns, never the operator's own.
  const tfvarsFile = join(dir, 'production.tfvars');
  writeFileSync(tfvarsFile, opts.tfvars ?? 'enable_cloudfront = true\n', 'utf-8');
  const tfvarsEnv: NodeJS.ProcessEnv = { RESYNC_ZONE_MIRROR_TFVARS: opts.tfvarsPath ?? tfvarsFile };
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...awsIdentityStubEnv(dir),
      TF_OUTPUT_BIN: tf,
      TERRAFORM_APPLY_BIN: tf,
      FOOTBAG_DIG_BIN: dig,
      FOOTBAG_AWS_BIN: aws,
      DIG_LOG: digLog,
      RESYNC_ZONE_MIRROR_EVIDENCE_DIR: opts.evidenceDir ?? evidence,
      ...tfvarsEnv,
    },
    ...SPAWN_GUARD,
  });
  return { exitCode: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf-8') : '');

/** The closing report's list of errors or warnings, so a case asserts what it lists. */
function reportList(stderr: string, heading: 'Errors' | 'Warnings'): string {
  const at = stderr.search(new RegExp(`^${heading} \\(\\d+\\):$`, 'm'));
  if (at === -1) return '';
  const rest = stderr.slice(at);
  const end = rest.slice(1).search(/^(Errors|Warnings|Proven:|Not proven:|No errors)/m);
  return end === -1 ? rest : rest.slice(0, end + 1);
}
const reports = () => readdirSync(evidence).filter((f) => f.startsWith('mirror-comparison.'));
const VALID = () => ['--target', 'production', '--capture', capture];

describe('resync-zone-mirror.sh: arguments and preconditions', () => {
  it('refuses to run without a target, rather than assuming production', () => {
    const r = run(['--capture', capture]);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/--target is required/);
    expect(read(tfLog)).toBe('');
  });

  it('refuses any target but production, the only tree holding the zone', () => {
    const r = run(['--target', 'staging', '--capture', capture]);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/must be production/);
    expect(read(tfLog)).toBe('');
  });

  it('refuses to choose a capture for the operator, and refuses one it cannot read', () => {
    const missingFlag = run(['--target', 'production']);
    expect(missingFlag.exitCode).toBe(2);
    expect(missingFlag.stderr).toMatch(/--capture is required/);

    const missingFile = run(['--target', 'production', '--capture', join(dir, 'absent.zone')]);
    expect(missingFile.exitCode).toBe(1);
    expect(missingFile.stderr).toMatch(/not a readable file/);
    expect(read(tfLog)).toBe('');
  });

  it('refuses before planning when there is no evidence directory to write the report into', () => {
    const r = run(VALID(), { evidenceDir: join(dir, 'no-such-dir') });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/no evidence directory/);
    expect(read(tfLog)).not.toMatch(/ plan /);
  });

  it('stops before planning when the zone id cannot be read, and shows terraform its own words', () => {
    const r = run(VALID(), { zoneIdFails: true });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(/could not read route53_zone_id/);
    expect(r.stderr).toMatch(/No outputs found/);
    expect(read(tfLog)).not.toMatch(/ plan /);
    expect(read(digLog)).toBe('');
  });

  it('states the steps on a dry run and reads, plans and checks nothing', () => {
    const r = run([...VALID(), '--dry-run']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/--dns-records-only/);
    expect(read(tfLog)).toBe('');
    expect(read(digLog)).toBe('');
    expect(reports()).toEqual([]);
  });
});

describe('resync-zone-mirror.sh: the apply gates the check', () => {
  it('stops before the apply on a backlog that is not records, naming the command that clears it', () => {
    const r = run(VALID(), {
      plan: [
        { type: 'aws_route53_record', address: 'aws_route53_record.spf', actions: ['update'] },
        { type: 'aws_cloudwatch_metric_alarm', address: 'aws_cloudwatch_metric_alarm.break_glass', actions: ['create'] },
      ],
    });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/create {2}aws_cloudwatch_metric_alarm\.break_glass/);
    // Defect caught: the operator is stopped by the apply after typing its
    // confirmations, and told only to "clear anything else pending", with no
    // command that does.
    expect(reportList(r.stderr, 'Errors')).toMatch(
      /unapplied changes besides DNS records; run bash scripts\/terraform-apply-all\.sh --target production first/,
    );
    // The read-only plan takes no lock and saves nothing it keeps; the apply
    // wrapper, which would plan a second time, never starts.
    const plans = read(tfLog).split('\n').filter((l) => / plan /.test(l));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatch(/ -lock=false /);
    expect(read(tfLog)).not.toMatch(/ apply \//);
    expect(read(digLog)).toBe('');
    expect(reports()).toEqual([]);
  });

  it('lets a plan of record edits alone through the read-only plan to the apply', () => {
    // Defect caught: the read-only plan refuses record edits too, so no re-sync
    // can ever reach its apply. The apply then stops at its typed word, which no
    // test has; the apply's own plan is the proof it was reached.
    const r = run(VALID(), {
      plan: [{ type: 'aws_route53_record', address: 'aws_route53_record.spf', actions: ['update'] }],
    });
    expect(r.stderr).not.toMatch(/unapplied changes besides DNS records/);
    expect(read(tfLog).split('\n').filter((l) => / plan /.test(l))).toHaveLength(2);
    expect(read(digLog)).toBe('');
  });

  it('stops when the read-only plan cannot run, with terraform\'s own words, before any apply', () => {
    // Defect caught: a failed plan reads as an empty one and the run goes on to
    // apply and check against a tree it never read.
    const r = run(VALID(), { planFails: true });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/Error: No valid credential sources found/);
    expect(reportList(r.stderr, 'Errors')).toMatch(/could not plan terraform\/production/);
    expect(read(tfLog).split('\n').filter((l) => / plan /.test(l))).toHaveLength(1);
    expect(read(digLog)).toBe('');
  });
});

describe('resync-zone-mirror.sh: removals only when asked for', () => {
  // A name the capture no longer holds, as the plan removes it from the mirror.
  const DROPPED: Change = {
    type: 'aws_route53_record',
    address: 'aws_route53_record.legacy_mirror_a["brat"]',
    actions: ['delete'],
    before: { name: 'brat.footbag.org', type: 'A' },
  };

  it('stops on a removal unless asked for one, and with --with-removals hands it to the apply against the capture', () => {
    // Defect caught: either a re-sync silently carries a removal the operator
    // never asked for, or the flag fails to reach the apply, so a name the
    // legacy zone dropped can never leave the mirror.
    const refused = run(VALID(), { plan: [DROPPED] });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('delete  aws_route53_record.legacy_mirror_a["brat"]');
    expect(refused.stderr).toMatch(/The check has not run/);
    expect(read(digLog)).toBe('');
    // Defect caught: the apply ends with a closing report of its own, so this
    // run's report is not the last word and leaves the apply's refusal out.
    expect(refused.stderr.match(/^==== Closing report: /gm)).toHaveLength(1);
    expect(refused.stderr).toMatch(/^==== Closing report: resync-zone-mirror\.sh ====$/m);
    expect(reportList(refused.stderr, 'Errors')).toMatch(/terraform-apply\.sh: /);

    const asked = run([...VALID(), '--with-removals'], { plan: [DROPPED] });
    expect(asked.stderr).not.toMatch(/records-only apply would also/);
    expect(asked.stdout).toContain('A  brat.footbag.org  (aws_route53_record.legacy_mirror_a["brat"])');
    // It stops at the typed word, which no test has, so nothing is applied or checked.
    expect(asked.exitCode).not.toBe(0);
    expect(read(tfLog)).not.toMatch(/ apply \//);
    expect(read(digLog)).toBe('');
    expect(reports()).toEqual([]);
  });

  it('names the removal flag in the dry run only when asked for', () => {
    const plain = run([...VALID(), '--dry-run']);
    expect(plain.stdout).not.toMatch(/--removals-absent-from/);
    const asked = run([...VALID(), '--dry-run', '--with-removals']);
    expect(asked.exitCode, asked.stderr).toBe(0);
    expect(asked.stdout).toContain(`--removals-absent-from ${capture}`);
    expect(read(tfLog)).toBe('');
  });
});

describe('resync-zone-mirror.sh: the check is the verdict', () => {
  it('passes when nothing is left to apply and the copy answers what the capture holds', () => {
    const r = run(VALID());
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/already match the values file/);
    expect(r.stdout).toMatch(/PASS/);
    // The check asked the zone's own first name server, read from the outputs.
    expect(read(digLog)).toMatch(/@ns-1\.example\.net /);
    const written = reports();
    expect(written).toHaveLength(1);
    expect(written[0]).toMatch(/^mirror-comparison\.\d{4}-\d{2}-\d{2}T\d{6}Z\.txt$/);
    expect(read(join(evidence, written[0]))).toMatch(/identical: \d+/);
  });

  it('fails when a name answers differently, and still leaves the report as evidence', () => {
    const r = run(VALID(), { apexAddress: '203.0.113.99' });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/does not answer what the capture holds/);
    expect(r.stdout).not.toMatch(/PASS/);
    expect(reports()).toHaveLength(1);
    // Defect caught: the check's own findings stream past and the closing
    // report names only the exit status, so the operator is not told which
    // finding failed the run.
    expect(reportList(r.stderr, 'Errors')).toMatch(/verify-zone-mirror: FAIL: 1 name\(s\) answer differently/);
  });

  describe('apex text strings the values file adds beyond the capture', () => {
    const LEGACY = 'v=spf1 a mx ~all';
    const ADDED = 'google-site-verification=Zq0addedAfterTheMoveToken000000000000000000';
    const withApexTxt = () => {
      writeFileSync(capture, captureWith(`footbag.org.\t720\tIN\tTXT\t"${LEGACY}"`), 'utf-8');
      return VALID();
    };

    it('passes once the values file lists the added token, so a re-sync can prove itself', () => {
      // Defect caught: after the verification tokens are added, every re-sync
      // fails its own check, so the mirror can no longer be proved before the
      // nameserver change or after an edit of the legacy zone.
      const r = run(withApexTxt(), {
        apexTxt: [LEGACY, ADDED],
        tfvars: `apex_txt_records = [\n  "${LEGACY}",\n  "${ADDED}",\n]\n`,
      });
      expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/PASS/);
      expect(read(join(evidence, reports()[0]))).toMatch(/EXPECTED {2}footbag\.org\. TXT .*1 listed addition/);
    });

    it('still fails on a served string the values file does not list', () => {
      // Defect caught: a re-sync that excuses every extra apex string, so one
      // nobody declared passes as a planned token.
      const r = run(withApexTxt(), { apexTxt: [LEGACY, ADDED], tfvars: `apex_txt_records = ["${LEGACY}"]\n` });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toMatch(/does not answer what the capture holds/);
    });

    it('refuses before applying when the values file cannot be read', () => {
      // Defect caught: a missing values file read as no tokens, so the check
      // runs without the list and fails for a reason the operator cannot see.
      const r = run(withApexTxt(), { apexTxt: [LEGACY], tfvarsPath: join(dir, 'no-such.tfvars') });
      expect(r.exitCode, r.stdout + r.stderr).not.toBe(0);
      expect(r.stderr).toMatch(/values file/);
      expect(read(tfLog)).not.toMatch(/\bplan\b/);
    });
  });

  it('never overwrites an earlier report from the same day', () => {
    const earlier = join(evidence, `mirror-comparison.${new Date().toISOString().slice(0, 10)}.txt`);
    writeFileSync(earlier, 'the stale comparison', 'utf-8');
    const r = run(VALID());
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(read(earlier)).toBe('the stale comparison');
    expect(reports()).toHaveLength(2);
  });
});
