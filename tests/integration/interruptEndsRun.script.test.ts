/**
 * An interrupt ends the run.
 *
 * A signal handler that cleans up and returns hands control back to bash, which
 * carries on with the next command after the run's temp files are gone. So in
 * each script below every handler named for INT, TERM or HUP exits, with the
 * status that names its signal. Where a suite can land a real interrupt it does
 * so in the script's own file; this is the floor for the rest, whose windows no
 * seam reaches.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SCRIPTS = [
  'apply-bucket-tls-baseline.sh',
  'authorize-operator-key.sh',
  'bootstrap-shared-state.sh',
  'check-certificate-transparency.sh',
  'ci/check_codeql_alerts.sh',
  'ci/check_schema_baseline.sh',
  'ci/secret_scan.sh',
  'cutover-marker.sh',
  'install-operator-key.sh',
  'internal/authorize-operator-key-remote.sh',
  'internal/host-env-write-remote.sh',
  'internal/media-referenced-keys-remote.sh',
  'internal/provision-dev-tester-account-remote.sh',
  'internal/rehearse-live-recovery-remote.sh',
  'lock-python-deps.sh',
  'provision-turnstile-key.sh',
  'rotate-operator-key.sh',
  'set-host-env.sh',
  'verify-captcha-outage-alarm.sh',
  'verify-host-snapshots.sh',
];

const STATUS: Record<string, number> = { HUP: 129, INT: 130, TERM: 143 };

/** Every `trap` line that cleans up, and what is wrong with how it treats a signal. */
function problems(source: string): string[] {
  const found: string[] = [];
  let cleanup: string | null = null;
  let handled = new Set<string>();
  const close = () => {
    if (cleanup === null) return;
    for (const s of Object.keys(STATUS)) if (!handled.has(s)) found.push(`no ${s} handler beside: ${cleanup}`);
  };
  for (const raw of source.split('\n')) {
    const line = raw.trim();
    const trap = /^trap (.*?)((?: (?:EXIT|INT|TERM|HUP))+)$/.exec(line);
    if (!trap || trap[1] === '-' || trap[1] === "''") continue;
    const signals = trap[2].trim().split(' ');
    if (signals.includes('EXIT')) {
      close();
      cleanup = line;
      handled = new Set();
    }
    for (const s of signals.filter((name) => name in STATUS)) {
      handled.add(s);
      if (!new RegExp(`\\bexit ${STATUS[s]}\\b`).test(trap[1])) found.push(`${s} does not exit ${STATUS[s]}: ${line}`);
    }
  }
  close();
  return found;
}

describe('a script that cleans up on a signal also stops', () => {
  it('exits with the signal\'s own status from every INT, TERM and HUP handler', () => {
    // Defect caught: Ctrl-C deleting a run's working files and the run going on
    // without them, up to asking for or making the change it was told to stop.
    const broken: string[] = [];
    for (const name of SCRIPTS) {
      const source = readFileSync(join(process.cwd(), 'scripts', name), 'utf-8');
      expect(source, `${name} sets no cleanup trap, so it checks nothing here`).toMatch(/^\s*trap .* ?EXIT/m);
      broken.push(...problems(source).map((p) => `${name}: ${p}`));
    }
    expect(broken).toEqual([]);
  });

  it('tells a handler that returns, or a signal left out, from one that stops', () => {
    expect(problems('trap cleanup EXIT INT TERM HUP\n')).toHaveLength(3);
    expect(problems("trap cleanup EXIT\ntrap 'exit 130' INT\ntrap 'exit 143' TERM\n")).toEqual(['no HUP handler beside: trap cleanup EXIT']);
    expect(problems("trap cleanup EXIT\ntrap 'exit 130' INT\ntrap 'exit 143' TERM\ntrap 'exit 129' HUP\n")).toEqual([]);
  });
});
