/**
 * scripts/production-live-marker.sh: going live waits for an encrypted origin hop.
 *
 * Taking production live is what lets real member data onto it, and until origin
 * TLS is in place the CloudFront-to-origin hop carries session cookies and
 * passwords in clear. So the flip to live is refused unless the live
 * distribution's origin protocol reads https-only, checked before the typed
 * confirmation. Returning to pre-live is not gated.
 *
 * Every external reach is a stand-in: `aws` on PATH answers the marker read and
 * records any write, the terraform seam answers the distribution id, the
 * CloudFront seam answers the origin protocol, and the shared identity stub
 * proves the profile. No run here has a terminal, so a run that passes the guard
 * stops at the script's own terminal refusal, before any write.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { connectingAs, sshStubDir, SHARED_ACCOUNT } from '../fixtures/sshConfigStub';
import { PRODUCTION_PROMPT } from '../fixtures/productionPasswordHandoff';

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'production-live-marker.sh');

let root: string;
let n = 0;

beforeAll(() => {
  root = createScratchDir('production-live-marker');
});
afterAll(() => removeScratch(root));

interface World {
  /** What the marker parameter currently reads; 'unreadable' fails the read. */
  marker: 'true' | 'false' | 'unreadable' | 'maybe';
  /** The origin protocol CloudFront reports, or null for a failed read. */
  originPolicy: string | null;
  /** Whether terraform answers the distribution id, fails the read, or answers empty. */
  distributionId?: 'present' | 'fails' | 'empty';
  /** The write is refused by the role, as the CLI reports a denied call. */
  putFails?: boolean;
  /**
   * What the host's cutover guard answers: the abort path still open (the
   * default), the cutover recorded complete, or no answer at all.
   */
  cutover?: 'open' | 'closed' | 'unreachable';
}

/** Builds the case's stand-ins and returns the environment that reaches them. */
function world(w: World) {
  const dir = path.join(root, `case-${++n}`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const writes = path.join(dir, 'writes.log');
  const exe = (name: string, lines: string[]) =>
    fs.writeFileSync(path.join(bin, name), ['#!/usr/bin/env bash', ...lines].join('\n') + '\n', { mode: 0o755 });

  exe('aws', [
    w.marker === 'unreadable'
      ? 'if [[ "$1 $2" == "ssm get-parameter" ]]; then echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254; fi'
      : 'if [[ "$1 $2" == "ssm get-parameter" ]]; then echo ' + w.marker + '; exit 0; fi',
    w.putFails
      ? 'if [[ "$1 $2" == "ssm put-parameter" ]]; then echo "An error occurred (AccessDeniedException) when calling the PutParameter operation: not authorized to perform ssm:PutParameter" >&2; exit 254; fi'
      : `if [[ "$1 $2" == "ssm put-parameter" ]]; then echo "$*" >> ${JSON.stringify(writes)}; exit 0; fi`,
    'echo "unexpected aws call: $*" >&2; exit 64',
  ]);
  exe('terraform', [
    {
      present: 'if [[ "$*" == *"output -raw cloudfront_distribution_id"* ]]; then echo E2TESTDIST; exit 0; fi',
      empty: 'if [[ "$*" == *"output -raw cloudfront_distribution_id"* ]]; then exit 0; fi',
      fails: '',
    }[w.distributionId ?? 'present'],
    'echo "No outputs found" >&2; exit 1',
  ]);
  exe('cloudfront', [
    'if [[ "$1 $2" != "cloudfront get-distribution-config" ]]; then exit 64; fi',
    w.originPolicy === null ? 'echo "AccessDenied" >&2; exit 255' : `echo ${w.originPolicy}`,
  ]);

  // Answers as scripts/cutover-marker-host.sh --check-guard does: exit 0 and
  // allow, exit 3 and refuse with the guard's reason, or a failure to connect.
  exe('cutover-check', [{
    open: 'echo "cutover guard on production: allow (a database-replacing deploy would be let through)"; exit 0',
    closed: 'echo "cutover guard on production: refuse (FOOTBAG_CUTOVER_COMPLETE=1 and post_cutover read complete)"; exit 3',
    unreachable: 'echo "ssh: connect to host footbag-production port 22: Connection timed out" >&2; exit 1',
  }[w.cutover ?? 'open']]);

  const env = {
    ...process.env,
    ...awsIdentityStubEnv(dir),
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    TF_OUTPUT_BIN: path.join(bin, 'terraform'),
    ORIGIN_TLS_AWS_BIN: path.join(bin, 'cloudfront'),
    PRODUCTION_LIVE_CUTOVER_CHECK_BIN: path.join(bin, 'cutover-check'),
  };
  return { env, wrote: () => fs.existsSync(writes) };
}

function run(w: World, args: string[]) {
  const { env, wrote } = world(w);
  const res = spawnSync('bash', [SCRIPT, ...args, '--profile', 'footbag-operator'], {
    encoding: 'utf-8',
    input: '',
    env,
    ...SPAWN_GUARD,
  });
  return { res, wrote: wrote() };
}

/** Runs at a terminal with the confirmation typed, so a run can reach the write. */
function runAtTerminal(w: World, args: string[], typed: string) {
  const { env, wrote } = world(w);
  const quoted = [SCRIPT, ...args, '--profile', 'footbag-operator'].map((a) => `'${a}'`).join(' ');
  const res = spawnAtTerminal(`bash ${quoted}`, { env, typed });
  return { res, wrote: wrote() };
}

describe('production-live-marker.sh going live', () => {
  // Defect caught: production goes live, and real members sign in, while their
  // cookies and passwords still cross the origin hop in clear.
  it('refuses to go live while the origin hop is http-only, before asking for confirmation', () => {
    const { res, wrote } = run({ marker: 'false', originPolicy: 'http-only' }, ['--set', 'live']);
    expect(res.status, res.stdout + res.stderr).toBe(1);
    expect(res.stderr).toContain('refusing to take production live');
    expect(res.stderr).toContain("protocol policy 'http-only'");
    expect(res.stderr).not.toContain('requires an interactive terminal');
    expect(wrote).toBe(false);
  });

  // Defect caught: a correct, encrypted production can never be taken live
  // because the guard refuses every state.
  it('lets an https-only origin through to the typed confirmation', () => {
    const { res, wrote } = run({ marker: 'false', originPolicy: 'https-only' }, ['--set', 'live']);
    expect(res.status, res.stdout + res.stderr).toBe(1);
    expect(res.stdout).toContain('Origin hop: https-only');
    expect(res.stderr).toContain('requires an interactive terminal');
    expect(wrote).toBe(false);
  });

  // Defect caught: a read that fails is taken as safe, so a broken credential
  // or a missing output waves the flip through.
  it('fails closed when the origin protocol cannot be read', () => {
    const unreadable = run({ marker: 'false', originPolicy: null }, ['--set', 'live']);
    expect(unreadable.res.status).toBe(1);
    expect(unreadable.res.stderr).toContain('did not return the configuration of distribution E2TESTDIST');

    const noId = run({ marker: 'false', originPolicy: 'https-only', distributionId: 'fails' }, ['--set', 'live']);
    expect(noId.res.status).toBe(1);
    expect(noId.res.stderr).toContain('distribution id could not be read from Terraform');

    // An output that reads successfully but empty, as it does while CloudFront is
    // off in the tree, must not stand in for a distribution to check.
    const emptyId = run({ marker: 'false', originPolicy: 'https-only', distributionId: 'empty' }, ['--set', 'live']);
    expect(emptyId.res.status).toBe(1);
    expect(emptyId.res.stderr).toContain('distribution id could not be read from Terraform');
    expect(unreadable.wrote || noId.wrote || emptyId.wrote).toBe(false);
  });

  // Defect caught: the guard blocks the safe direction, so an operator cannot
  // return a scratch production to pre-live before the hop is encrypted.
  it('does not gate the return to pre-live', () => {
    const { res } = run({ marker: 'true', originPolicy: 'http-only' }, ['--set', 'pre-live']);
    expect(res.status).toBe(1);
    expect(res.stderr).not.toContain('refusing to take production live');
    expect(res.stderr).toContain('requires an interactive terminal');
  });
});

describe('production-live-marker.sh returning to pre-live', () => {
  // Defect caught: after the cutover's close an operator returns production to
  // pre-live, re-arming the deploy that replaces the only true database.
  it('refuses once the cutover is recorded complete on the host, before the terminal and any write', () => {
    const { res, wrote } = runAtTerminal({ marker: 'true', originPolicy: 'https-only', cutover: 'closed' }, ['--set', 'pre-live'], 'APPLY\n');
    expect(res.stdout).toContain('refused to return production to pre-live: the cutover is recorded complete on production (cutover guard on production: refuse');
    expect(res.stdout).not.toContain("Type 'APPLY'");
    expect(wrote).toBe(false);
  });

  // Defect caught: a host that cannot be reached is taken as one where the
  // abort path is still open.
  it('refuses when the host cannot say whether the cutover is complete', () => {
    const { res, wrote } = runAtTerminal({ marker: 'true', originPolicy: 'https-only', cutover: 'unreachable' }, ['--set', 'pre-live'], 'APPLY\n');
    expect(res.stdout).toContain('whether the cutover is recorded complete on production could not be read (ssh: connect to host footbag-production port 22: Connection timed out)');
    expect(wrote).toBe(false);
  });

  // Defect caught: the guard closes the abort path the cutover relies on
  // between the flip and its close.
  it('returns to pre-live while the cutover is not yet recorded complete', () => {
    const { res, wrote } = runAtTerminal({ marker: 'true', originPolicy: 'https-only', cutover: 'open' }, ['--set', 'pre-live'], 'APPLY\n');
    expect(res.stdout).toContain('the return to pre-live is still open');
    expect(wrote).toBe(true);
  });

  // Defect caught: going live asks the host about a close that only governs
  // the way back.
  it('does not ask the host when going live', () => {
    const { res, wrote } = runAtTerminal({ marker: 'false', originPolicy: 'https-only', cutover: 'unreachable' }, ['--set', 'live'], 'APPLY\n');
    expect(res.stdout).not.toContain('cutover is recorded complete');
    expect(wrote).toBe(true);
  });

  // Defect caught: the return to pre-live reading a production credential
  // file for the host's guard, where none exists, instead of asking for the
  // typed password; or the guard read, whose output is captured and so has
  // no terminal, asking for the password a second time or being handed none.
  it('asks for the production password once and hands it to the host\'s guard read', () => {
    const { env, wrote } = world({ marker: 'true', originPolicy: 'https-only' });
    const tree = path.join(root, `tree-${++n}`);
    fs.mkdirSync(path.join(tree, 'scripts'), { recursive: true });
    fs.cpSync(path.join(path.dirname(SCRIPT), 'lib'), path.join(tree, 'scripts', 'lib'), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(tree, 'scripts', 'production-live-marker.sh'));
    const guardLog = path.join(tree, 'guard.log');
    fs.writeFileSync(path.join(tree, 'scripts', 'cutover-marker-host.sh'), [
      '#!/usr/bin/env bash',
      'IFS= read -r pw || true',
      `printf 'args=%s marker=%s pw=%s\\n' "$*" "\${FOOTBAG_HOST_PASSWORD_HANDOFF-unset}" "$pw" > ${JSON.stringify(guardLog)}`,
      'echo "cutover guard on production: allow (a database-replacing deploy would be let through)"',
      'exit 0',
    ].join('\n') + '\n', { mode: 0o755 });
    const home = path.join(tree, 'home');
    fs.mkdirSync(path.join(home, 'AWS'), { recursive: true });
    // The production alias connects as the shared account, which the
    // credential rule reads before it asks for the password.
    const unseamed: NodeJS.ProcessEnv = {
      ...env, ...connectingAs(SHARED_ACCOUNT, tree), HOME: home, PATH: `${sshStubDir(tree)}:${env.PATH}`,
    };
    delete unseamed.PRODUCTION_LIVE_CUTOVER_CHECK_BIN;
    const quoted = [path.join(tree, 'scripts', 'production-live-marker.sh'), '--set', 'pre-live', '--profile', 'footbag-operator']
      .map((a) => `'${a}'`).join(' ');
    const res = spawnAtTerminal(`bash ${quoted}`, { env: unseamed, typed: ['marker-test-prod-pw\n', 'APPLY\n'] });
    // The stand-in marker reads back unchanged, so the run's own verdict is not
    // what this case judges; what reached the guard read is.
    expect(fs.existsSync(guardLog), res.stdout).toBe(true);
    expect(fs.readFileSync(guardLog, 'utf-8')).toBe('args=--target production --check-guard marker=1 pw=marker-test-prod-pw\n');
    expect(res.stdout.split(PRODUCTION_PROMPT)).toHaveLength(2);
    expect(res.stdout).not.toContain('marker-test-prod-pw');
    expect(res.stdout).toContain('the return to pre-live is still open');
    expect(wrote()).toBe(true);
  });
});

describe('production-live-marker.sh moving the marker', () => {
  // Defect caught: a pre-read that fails is carried on past as an unknown value,
  // the operator is asked to confirm a move from a state nobody read, and the
  // read's reason is lost once a later write succeeds.
  it('refuses to move a marker it cannot read, with the read\'s reason, before the terminal and any write', () => {
    const unreadable = run({ marker: 'unreadable', originPolicy: 'https-only' }, ['--set', 'pre-live']);
    expect(unreadable.res.status).toBe(1);
    expect(unreadable.res.stderr).toMatch(/Errors \(\d+\):\n[^]*could not be read, so it was not moved: An error occurred \(AccessDeniedException\)/);
    expect(unreadable.res.stderr).not.toContain('requires an interactive terminal');
    expect(unreadable.wrote).toBe(false);

    // The same request over a marker that reads reaches the terminal guard.
    const readable = run({ marker: 'true', originPolicy: 'https-only' }, ['--set', 'pre-live']);
    expect(readable.res.stderr).toContain('requires an interactive terminal');
  });

  // Defect caught: a write the role refuses ends the run on the CLI's bare exit
  // status, with no line saying the marker was not moved or why.
  it('lists a refused write with the CLI\'s reason, beside a write that lands and is read back', () => {
    const refused = runAtTerminal({ marker: 'true', originPolicy: 'https-only', putFails: true }, ['--set', 'pre-live'], 'APPLY\n');
    expect(refused.res.status, refused.res.stdout + refused.res.stderr).toBe(1);
    expect(refused.res.stdout).toMatch(/Errors \(\d+\):\r?\n[^]*write of \/footbag\/production\/app\/production_live failed[^]*not authorized to perform ssm:PutParameter/);

    const landed = runAtTerminal({ marker: 'true', originPolicy: 'https-only' }, ['--set', 'pre-live'], 'APPLY\n');
    expect(landed.wrote).toBe(true);
    // The stand-in keeps answering the old value, so the read-back catches it.
    expect(landed.res.status).toBe(1);
    expect(landed.res.stdout).toContain('did not take the intended value');
  });
});

describe('production-live-marker.sh --status', () => {
  // Defect caught: a status read that cannot see the marker exits 0, so the
  // sitting's marker read passes with the marker unread, or a marker holding
  // neither value reads as a state the deploy guards would refuse.
  it('exits 0 only when the marker reads pre-live or live, and says why it cannot read one', () => {
    for (const marker of ['false', 'true'] as const) {
      const { res } = run({ marker, originPolicy: 'https-only' }, ['--status']);
      expect(res.status, `${marker}: ${res.stdout}${res.stderr}`).toBe(0);
      expect(res.stdout).toContain(`currently reads: ${marker}`);
    }
    const unreadable = run({ marker: 'unreadable', originPolicy: 'https-only' }, ['--status']);
    expect(unreadable.res.status).toBe(1);
    expect(unreadable.res.stdout).toContain('currently reads: <unreadable>');
    expect(unreadable.res.stderr).toContain('AccessDeniedException');
    const odd = run({ marker: 'maybe', originPolicy: 'https-only' }, ['--status']);
    expect(odd.res.status).toBe(1);
    expect(odd.res.stderr).toContain('neither false nor true');
    expect(unreadable.wrote || odd.wrote).toBe(false);
  });
});
