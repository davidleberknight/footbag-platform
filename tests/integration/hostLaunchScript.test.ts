/**
 * The launch script a new web instance runs once, as Terraform declares it in
 * each environment: sshd answering on port 2222 as well as 22, so an operator
 * whose network blocks outbound port 22 can make the first login. The script
 * runs here for real, against a scratch directory and stand-in sshd and
 * systemctl commands; nothing on this machine is reached.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

let dir: string;
beforeEach(() => {
  dir = createScratchDir('host-launch-script');
});
afterEach(() => {
  removeScratch(dir);
});

/** The instance's block in one environment's tree. */
function instanceBlock(env: string): string {
  const tf = readFileSync(join(process.cwd(), 'terraform', env, 'lightsail.tf'), 'utf-8');
  const m = /^resource "aws_lightsail_instance" "web" \{\n[\s\S]*?^\}$/m.exec(tf);
  expect(m, `${env} declares the web instance`).toBeTruthy();
  return m![0];
}

/** The launch script as Lightsail receives it: the HCL string, unescaped. */
function launchScript(env: string): string {
  const m = /^ {2}user_data = (".*")$/m.exec(instanceBlock(env));
  expect(m, `${env} gives the instance a launch script`).toBeTruthy();
  return JSON.parse(m![1]) as string;
}

function runLaunch(env: string, sshdAccepts: boolean) {
  const bin = join(dir, 'bin');
  const conf = join(dir, 'sshd_config.d');
  mkdirSync(bin);
  mkdirSync(conf);
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('sshd', `exit ${sshdAccepts ? 0 : 1}`);
  stub('systemctl', `echo "$*" >> ${JSON.stringify(join(dir, 'systemctl.log'))}`);
  const script = launchScript(env).replaceAll('/etc/ssh/sshd_config.d', conf);
  expect(script).not.toContain('/etc/');
  const r = spawnSync('sh', ['-c', script], {
    encoding: 'utf-8', env: { PATH: `${bin}:${process.env.PATH}` }, ...SPAWN_GUARD,
  });
  const dropIn = join(conf, '05-footbag-ports.conf');
  const log = join(dir, 'systemctl.log');
  return {
    status: r.status,
    dropIn: existsSync(dropIn) ? readFileSync(dropIn, 'utf-8') : null,
    reloads: existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n') : [],
  };
}

describe.each(['staging', 'production'])('the %s web instance launch script', (env) => {
  it('opens both SSH ports and reloads sshd, in the one line Lightsail accepts', () => {
    // Defect caught: a new host answers on port 22 alone, or on 2222 alone,
    // which shuts out the browser way in.
    expect(launchScript(env)).not.toContain('\n');
    const r = runLaunch(env, true);
    expect(r.status).toBe(0);
    expect(r.dropIn).toBe('Port 22\nPort 2222\n');
    expect(r.reloads).toEqual(['reload-or-restart sshd']);
  });

  it('takes its drop-in away and leaves sshd alone when sshd rejects it', () => {
    // Defect caught: a rejected setting stays on disk, and the host's next
    // boot comes up with no SSH at all.
    const r = runLaunch(env, false);
    expect(r.dropIn).toBeNull();
    expect(r.reloads).toEqual([]);
  });

  it('never makes an ordinary apply rebuild a serving host', () => {
    // Defect caught: the launch script forces a replacement when it differs
    // from state, which an adopted host's always does, so an unrelated apply
    // proposes to destroy the host holding the database.
    expect(instanceBlock(env)).toMatch(/^ {2}lifecycle \{\n {4}ignore_changes = \[user_data\]\n {2}\}$/m);
  });
});
