/**
 * scripts/set-dmarc-policy.sh: move the footbag.org DMARC policy to another
 * stage through the values file and a records-only apply, then read the _dmarc
 * record back from Route 53.
 *
 * What carries the risk: a policy written while the record does not carry one
 * from the values file, which no read-back can confirm; a declined confirmation
 * or a failed apply leaving the values file holding a policy nothing applied,
 * for the next routine apply to publish unread; a write that replaces the
 * symlink into the private checkout with a plain file; and a run that reports a
 * policy Route 53 does not serve. So the cases run the script against stand-ins
 * for the Route 53 listing, the values file and the apply, and judge it by the
 * values file it leaves, what it called, and its exit.
 *
 * Confirmations are answered through a pseudo-terminal, the same gate an
 * operator passes. Nothing real is reached.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync, lstatSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SCRIPT = join(process.cwd(), 'scripts/set-dmarc-policy.sh');

const ZONE_ID = 'Z0TESTZONE';
const LEGACY_DMARC = 'v=DMARC1; p=none; rua=mailto:postmaster@legacy.example';

/** The record the Terraform resource builds for a policy stage. */
const dmarc = (p: string) =>
  `v=DMARC1; p=${p}; rua=mailto:dmarc-reports@footbag.org; adkim=s; aspf=r; pct=100`;

/**
 * The Route 53 listing, in the shape `list-resource-record-sets
 * --start-record-name <name> --start-record-type TXT --max-items 1 --output
 * json` returns (the same captured shape the apex token suite uses): each value
 * is one or more quoted chunks, and a listing with no set at the name answers
 * the next set in the zone instead. Values here are stand-ins.
 */
function listing(record: string | string[] | null): string {
  const records = typeof record === 'string' ? [record] : record;
  const set =
    records === null
      ? {
          Name: 'footbag.org.',
          Type: 'TXT',
          TTL: 600,
          ResourceRecords: [{ Value: '"v=spf1 include:amazonses.com ~all"' }],
        }
      : {
          Name: '_dmarc.footbag.org.',
          Type: 'TXT',
          TTL: 600,
          ResourceRecords: records.map((r) => ({ Value: `"${r}"` })),
        };
  return JSON.stringify({ ResourceRecordSets: [set], IsTruncated: true, MaxItems: '1' }, null, 4);
}

/** A values file in the production file's shape. */
function values(o: { mailRecords?: string; policy?: string | null } = {}): string {
  const lines = [
    'environment = "production"',
    '',
    'enable_legacy_mirror_records = true',
    `ses_enable_mail_records      = ${o.mailRecords ?? 'true'}`,
    'ses_dmarc_rua_email          = "dmarc-reports@footbag.org"',
  ];
  if (o.policy !== null) lines.push(`ses_dmarc_policy = "${o.policy ?? 'none'}"`);
  lines.push('');
  return lines.join('\n');
}

interface World {
  /** The _dmarc record Route 53 holds before the run; null for none. */
  live?: string | null;
  /** What Route 53 holds once the stand-in apply has run; unchanged when absent. */
  after?: string | string[] | null;
  /** The apply exits non-zero, after leaving Route 53 holding `after`. */
  applyFails?: boolean;
  /** The Route 53 read fails from this call on (1 is the first read). */
  awsFailsFromCall?: number;
}

let dir: string;
let calls: string;
let tfvars: string;

function stub(name: string, body: string): string {
  const path = join(dir, 'bin', name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function world(w: World): NodeJS.ProcessEnv {
  const live = join(dir, 'live.json');
  const after = join(dir, 'after.json');
  writeFileSync(live, listing(w.live === undefined ? dmarc('none') : w.live));
  writeFileSync(after, readFileSync(live, 'utf-8'));
  if (w.after !== undefined) writeFileSync(after, listing(w.after));

  const failFrom = w.awsFailsFromCall ?? 0;
  const aws = stub(
    'aws',
    [
      `printf '%s\\n' "aws $*" >> ${JSON.stringify(calls)}`,
      `n=$(grep -c '^aws route53 ' ${JSON.stringify(calls)})`,
      `if (( ${failFrom} > 0 && n >= ${failFrom} )); then`,
      '  echo "An error occurred (AccessDenied) when calling the ListResourceRecordSets operation" >&2; exit 254',
      'fi',
      `cat ${JSON.stringify(live)}`,
    ].join('\n'),
  );
  const apply = stub(
    'apply',
    [
      `printf '%s\\n' "apply $*" >> ${JSON.stringify(calls)}`,
      `cp ${JSON.stringify(after)} ${JSON.stringify(live)}`,
      w.applyFails ? 'exit 1' : 'exit 0',
    ].join('\n'),
  );
  const tf = stub(
    'terraform',
    [
      `printf '%s\\n' "terraform $*" >> ${JSON.stringify(calls)}`,
      'case " $* " in',
      `  *" output -raw route53_zone_id "*) printf '%s' ${ZONE_ID}; exit 0 ;;`,
      'esac',
      'exit 1',
    ].join('\n'),
  );

  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    ...awsIdentityStubEnv(dir),
    HOME: home,
    TF_OUTPUT_BIN: tf,
    SET_DMARC_AWS_BIN: aws,
    SET_DMARC_APPLY_CMD: apply,
    SET_DMARC_TFVARS: tfvars,
  };
}

const shellWord = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;

/** Runs the script at a pseudo-terminal, typing `answers` at it. */
function run(w: World, args: string[], answers: string[] = ['APPLY']) {
  const env = world(w);
  const inner = ['bash', SCRIPT, ...args].map(shellWord).join(' ');
  const res = spawnAtTerminal(inner, { env, typed: answers.map((a) => `${a}\n`).join('') });
  return {
    status: res.status,
    // The pseudo-terminal ends lines with CR LF.
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`.replace(/\r/g, ''),
    calls: existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : [],
    tfvars: existsSync(tfvars) ? readFileSync(tfvars, 'utf-8') : '',
  };
}

const policy = (p: string) => ['--target', 'production', '--policy', p];
const applies = (c: string[]) => c.filter((x) => x.startsWith('apply '));
const routeReads = (c: string[]) => c.filter((x) => x.startsWith('aws route53 '));

beforeEach(() => {
  dir = createScratchDir('set-dmarc-policy');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  calls = join(dir, 'calls');
  tfvars = join(dir, 'production.tfvars');
  writeFileSync(tfvars, values());
});

afterEach(() => {
  removeScratch(dir);
});

describe('set-dmarc-policy.sh: arguments', () => {
  it('refuses any target but production, and takes production', () => {
    const r = run({}, ['--target', 'staging', '--policy', 'quarantine']);
    // Defect caught: a run named for another environment goes on to read and
    // apply production's zone.
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.tfvars).toBe(values());

    const ok = run({ after: dmarc('quarantine') }, policy('quarantine'));
    // Defect caught: the target guard refuses production too, so the policy
    // can never be moved.
    expect(ok.status, ok.out).toBe(0);
  });

  it('refuses a policy Terraform would not accept, and a missing one, reading and changing nothing', () => {
    const bad = run({}, policy('strict'));
    // Defect caught: an invalid stage is written into the values file, and every
    // later apply of the production tree fails on its validation.
    expect(bad.status).toBe(2);
    expect(bad.out).toMatch(/--policy must be none, quarantine or reject/);
    expect(bad.calls).toEqual([]);
    expect(bad.tfvars).toBe(values());

    const missing = run({}, ['--target', 'production']);
    expect(missing.status).toBe(2);
    expect(missing.out).toMatch(/--policy is required/);
  });
});

describe('set-dmarc-policy.sh: only while the record carries the values file\'s policy', () => {
  it('refuses while the mail records are off, as the record is absent or carries the legacy string', () => {
    writeFileSync(tfvars, values({ mailRecords: 'false' }));
    const r = run({ live: LEGACY_DMARC }, policy('quarantine'));
    // Defect caught: a policy is written that the record does not carry, so the
    // read-back can never confirm it and the stage lands unread on mail day.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/not published yet|does not carry a policy/);
    expect(routeReads(r.calls)).toEqual([]);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values({ mailRecords: 'false' }));
  });

  it('refuses when Route 53 holds no _dmarc record, rather than reading the next set as it', () => {
    const r = run({ live: null }, policy('quarantine'));
    // Defect caught: the apply runs while the record is unpublished and
    // publishes it, with the rest of the mail-day records, as a side effect.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/holds no _dmarc\.footbag\.org record/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values());
  });

  it('stops with the CLI\'s own words when Route 53 cannot be read', () => {
    const r = run({ awsFailsFromCall: 1 }, policy('quarantine'));
    // Defect caught: a failed read is taken as an unpublished or matching record
    // and the run refuses for the wrong reason or reports nothing to do.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/AccessDenied/);
    expect(r.out).toMatch(/could not read the _dmarc\.footbag\.org record from Route 53/);
    expect(r.out).not.toMatch(/holds no _dmarc/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values());
  });
});

describe('set-dmarc-policy.sh: writing, applying and reading back', () => {
  it('shows the change, writes it through the symlink, applies records only, and proves it from Route 53', () => {
    const real = join(dir, 'private', 'terraform.tfvars');
    mkdirSync(join(dir, 'private'));
    writeFileSync(real, values());
    tfvars = join(dir, 'linked.tfvars');
    symlinkSync(real, tfvars);
    const r = run({ after: dmarc('quarantine') }, policy('quarantine'));
    // Defect caught: the operator confirms a change they were never shown.
    expect(r.out).toMatch(/^\+ses_dmarc_policy = "quarantine"$/m);
    // Defect caught: success is claimed without the apply or the read-back.
    expect(r.status, r.out).toBe(0);
    expect(applies(r.calls)).toEqual(['apply --target production --dns-records-only']);
    expect(routeReads(r.calls)).toHaveLength(2);
    // Defect caught: the write replaces the link into the private checkout with
    // a plain file, so the change never reaches the operations record.
    expect(lstatSync(tfvars).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf-8')).toBe(values({ policy: 'quarantine' }));
  });

  it('adds the assignment when the values file relies on the default', () => {
    writeFileSync(tfvars, values({ policy: null }));
    const r = run({ after: dmarc('reject') }, policy('reject'));
    // Defect caught: a file without the key is read as invalid or left
    // unchanged, so the first move off the default can never be made.
    expect(r.status, r.out).toBe(0);
    expect(r.tfvars).toContain('ses_dmarc_policy = "reject"');
  });

  it('leaves the values file byte for byte as it was when the confirmation is declined', () => {
    const r = run({ after: dmarc('quarantine') }, policy('quarantine'), ['no']);
    // Defect caught: the values file is written before the confirmation, so a
    // declined run leaves a policy for the next routine apply to publish.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^\+ses_dmarc_policy = "quarantine"$/m);
    expect(r.tfvars).toBe(values());
    expect(applies(r.calls)).toEqual([]);
  });

  it('changes nothing on a repeat run, asking for no confirmation', () => {
    writeFileSync(tfvars, values({ policy: 'quarantine' }));
    const r = run({ live: dmarc('quarantine') }, policy('quarantine'), []);
    // Defect caught: a re-run asks to apply a plan that carries nothing,
    // teaching the operator to type through the prompt.
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/already serves p=quarantine/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values({ policy: 'quarantine' }));
  });

  it('fails when the apply completes but Route 53 still serves the old policy, and restores the file', () => {
    const r = run({ after: dmarc('none') }, policy('quarantine'));
    // Defect caught: the run trusts the apply's exit and reports a policy that
    // Route 53 does not serve.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/FAIL: the apply completed but Route 53 does not serve p=quarantine/);
    expect(r.out).not.toMatch(/PASS/);
    // Defect caught: the unapplied policy is left in the values file for the
    // next routine apply to publish unread.
    expect(r.tfvars).toBe(values());
  });

  it('restores the values file when the apply fails and Route 53 is unchanged', () => {
    const r = run({ applyFails: true }, policy('quarantine'));
    // Defect caught: a refused or declined apply leaves the policy in the
    // values file, published later by an apply nobody read for it.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/apply did not complete/);
    expect(r.tfvars).toBe(values());
  });

  it('keeps the values file when the apply fails after Route 53 has changed, so file and zone are not made to disagree', () => {
    const changed = 'v=DMARC1; p=none; rua=mailto:dmarc-reports@footbag.org';
    const r = run({ applyFails: true, after: changed }, policy('quarantine'));
    // Defect caught: the run claims success although the policy is not served.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/apply did not complete/);
    expect(r.out).not.toMatch(/PASS/);
    // Defect caught: the file is put back although the apply already changed
    // the zone, so the next apply publishes a record nobody read for it.
    expect(r.tfvars).toBe(values({ policy: 'quarantine' }));
    expect(r.out).toMatch(/values file keeps the policy/);
  });

  it('fails the read-back when Route 53 serves two DMARC records, even if one carries the policy', () => {
    const r = run({ after: [dmarc('quarantine'), dmarc('none')] }, policy('quarantine'));
    // Defect caught: a pass is reported while receivers, finding two records,
    // apply no policy at all.
    expect(r.status).toBe(1);
    expect(r.out).not.toMatch(/PASS/);
    expect(r.out).toMatch(/Route 53 does not serve p=quarantine/);
  });

  it('reads the domain policy from p= in the read-back, never from the subdomain policy sp=', () => {
    const ok = run({ after: 'v=DMARC1; sp=none; p=quarantine; rua=mailto:dmarc-reports@footbag.org' }, policy('quarantine'));
    // Defect caught: a record that does carry the new policy is read as the
    // subdomain stage, and a correct apply is reported failed.
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/PASS: Route 53 serves the _dmarc\.footbag\.org record with p=quarantine/);

    writeFileSync(tfvars, values());
    const wrong = run({ after: 'v=DMARC1; sp=quarantine; p=none; rua=mailto:dmarc-reports@footbag.org' }, policy('quarantine'));
    // Defect caught: the subdomain tag carries the wanted stage and the run
    // reports a domain policy Route 53 does not serve.
    expect(wrong.status).toBe(1);
    expect(wrong.out).not.toMatch(/PASS/);
  });

  it('fails when the read-back cannot reach Route 53, rather than reporting the policy served', () => {
    const r = run({ after: dmarc('quarantine'), awsFailsFromCall: 2 }, policy('quarantine'));
    // Defect caught: an unreadable answer is taken as success.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/could not read the _dmarc\.footbag\.org record back/);
    expect(r.out).not.toMatch(/PASS/);
  });

  it('finishes a run stopped between the write and the apply, applying without writing again', () => {
    writeFileSync(tfvars, values({ policy: 'quarantine' }));
    const r = run({ live: dmarc('none'), after: dmarc('quarantine') }, policy('quarantine'), []);
    // Defect caught: the half-done state is reported as done from the values
    // file alone, so the policy is never published.
    expect(r.status, r.out).toBe(0);
    expect(applies(r.calls)).toEqual(['apply --target production --dns-records-only']);
    expect(r.tfvars).toBe(values({ policy: 'quarantine' }));
  });
});
