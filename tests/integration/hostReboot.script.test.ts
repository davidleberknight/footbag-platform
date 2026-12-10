/**
 * scripts/lib/host-reboot.sh — reboot a host and wait until it is back.
 *
 * Each case sources the library in `bash -c` with a stand-in ssh client that
 * records the reboot session's stream and answers each boot-id poll from a
 * list the case writes. Nothing real is reached.
 *
 * The contract pinned: the reboot is proved by a boot id different from the
 * one the host reported before it, never by the host answering at all; a host
 * that cannot be asked, or that never comes back changed, fails with the reason;
 * only the password line, the remote libraries and the half travel on
 * the stream; and what the half marks as a problem is listed in the caller's
 * closing report and never read as the boot id.
 *
 * The root-side half runs too, against a stand-in systemd-run.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const LIB = join(process.cwd(), 'scripts/lib/host-reboot.sh');
const REPORT = join(process.cwd(), 'scripts/lib/closing-report.sh');
const REPORT_REMOTE = join(process.cwd(), 'scripts/lib/closing-report-remote.sh');
const KERNEL_LIB = join(process.cwd(), 'scripts/internal/boot-kernel-remote.sh');
const HALF = join(process.cwd(), 'scripts/internal/bootstrap-host-reboot-remote.sh');

let work: string;
let ssh: string;

beforeEach(() => {
  work = createScratchDir('host-reboot');
  ssh = join(work, 'ssh');
  // The reboot session answers the half's boot-id sentinel; the n-th poll
  // answers line n of answers (the last once they run out): "refused" is a
  // host mid-reboot, anything else is the boot id it reports.
  writeFileSync(ssh, [
    '#!/usr/bin/env bash',
    'STATE="$(dirname "$0")"',
    'printf "%s\\n" "$*" >> "$STATE/calls.log"',
    'case "$*" in',
    '  *footbag-reboot*)',
    '    cat > "$STATE/reboot-stream"',
    '    [[ -e "$STATE/schedule-fails" ]] && { echo "sudo: stand-in: a password is required" >&2; exit 1; }',
    // A marked problem the half prints on its standard error between the boot-id
    // line and the id, as a host's two streams can arrive.
    '    if [[ -e "$STATE/marked" ]]; then',
    '      printf -- "---FOOTBAG-BOOT-ID---\\n"; echo "---FOOTBAG-PROBLEM--- WARN stand-in host warning" >&2; printf "old-boot\\n"',
    '    elif [[ ! -e "$STATE/no-boot-id" ]]; then printf -- "---FOOTBAG-BOOT-ID---\\nold-boot\\n"; fi',
    '    echo "---FOOTBAG-END---" ;;',
    '  *boot_id*)',
    '    n=$(( $(cat "$STATE/polls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/polls"',
    '    total="$(wc -l < "$STATE/answers")"; (( n > total )) && n="$total"',
    '    a="$(sed -n "${n}p" "$STATE/answers")"',
    '    if [[ "$a" == refused ]]; then echo "ssh: connect to host stand-in port 2222: Connection refused" >&2; exit 255; fi',
    '    echo "$a" ;;',
    'esac',
    'exit 0',
  ].join('\n') + '\n');
  chmodSync(ssh, 0o755);
  writeFileSync(join(work, 'answers'), 'new-boot\n');
});

afterEach(() => {
  removeScratch(work);
});

let lastStderr = '';
function reboot(tries = 3): Record<string, string> {
  const body = [
    `source "${REPORT}"`,
    `source "${LIB}"`,
    'SUDO_PASS=stub-reboot-pass',
    `HOST_SSH_BIN=${JSON.stringify(ssh)}`,
    'HOST_SSH_OPTS=(-o BatchMode=yes)',
    `rc=0; host_reboot_and_wait footbag-staging ${JSON.stringify(HALF)} 0 ${tries} || rc=$?`,
    'printf "rc=%s\\nold=%s\\nnew=%s\\nerror=%s\\n" "$rc" "$HR_OLD_BOOT_ID" "$HR_BOOT_ID" "$HR_ERROR"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', `set -euo pipefail\n${body}`], { encoding: 'utf-8', ...SPAWN_GUARD });
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  lastStderr = r.stderr ?? '';
  const out: Record<string, string> = {};
  for (const line of (r.stdout ?? '').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

const polls = () => (existsSync(join(work, 'polls')) ? Number(readFileSync(join(work, 'polls'), 'utf-8').trim()) : 0);

describe('host_reboot_and_wait', () => {
  it('waits through a refused connection and the old boot id, and proves the reboot by the new one', () => {
    // Defect caught: a host that answers before it has gone down, still on its
    // old boot, is reported rebooted, and the run goes on against a host about
    // to drop out from under it.
    writeFileSync(join(work, 'answers'), 'old-boot\nrefused\nnew-boot\n');
    expect(reboot()).toMatchObject({ rc: '0', old: 'old-boot', new: 'new-boot', error: '' });
    expect(polls()).toBe(3);
  });

  it('fails a host that keeps its boot id for every try', () => {
    writeFileSync(join(work, 'answers'), 'old-boot\n');
    const r = reboot(3);
    expect(r.rc).toBe('1');
    expect(r.error).not.toBe('');
    expect(polls()).toBe(3);
  });

  it('names what the client last said when the host never comes back', () => {
    // Defect caught: a host that stays down fails with a bare timeout, and the
    // client's own reason (a refused connection, a changed host key) is dropped.
    writeFileSync(join(work, 'answers'), 'refused\n');
    const r = reboot(2);
    expect(r.rc).toBe('1');
    expect(r.error).toContain('Connection refused');
  });

  it('lists what the half marked in the closing report, and never reads it as the boot id', () => {
    // Defect caught: the half's problem lines are dropped, or one arriving
    // between the boot-id line and the id is taken for the old boot id, so the
    // reboot is "proved" against a line of text.
    writeFileSync(join(work, 'marked'), '');
    const r = reboot();
    expect(r).toMatchObject({ rc: '0', old: 'old-boot', new: 'new-boot' });
    const report = lastStderr.slice(lastStderr.lastIndexOf('Closing report'));
    expect(report).toMatch(/Warnings \(1\):\n {2}- reboot footbag-staging: stand-in host warning/);
  });

  it('fails, with the reason, when the reboot could not be scheduled, and waits for nothing', () => {
    // Defect caught: a refused sudo reads as a reboot under way, and the run
    // polls for a reboot that was never asked for.
    writeFileSync(join(work, 'schedule-fails'), '');
    const r = reboot();
    expect(r.rc).toBe('1');
    expect(r.error).toContain('stand-in: a password is required');
    expect(polls()).toBe(0);
  });

  it('fails a host that reported no boot id before the reboot, since nothing could prove it changed', () => {
    writeFileSync(join(work, 'no-boot-id'), '');
    const r = reboot();
    expect(r.rc).toBe('1');
    expect(r.old).toBe('');
    expect(polls()).toBe(0);
  });

  it('sends the password as the stream\'s first line, the libraries and the half after it, and never in an argument', () => {
    // Defect caught: the password reaches the host's process list, a line other
    // than the libraries and the half runs as root, or the half arrives without
    // a library and stops at its first use.
    reboot();
    const stream = readFileSync(join(work, 'reboot-stream'), 'utf-8');
    expect(stream).toBe(`stub-reboot-pass\n${readFileSync(REPORT_REMOTE, 'utf-8')}${readFileSync(KERNEL_LIB, 'utf-8')}${readFileSync(HALF, 'utf-8')}`);
    expect(readFileSync(join(work, 'calls.log'), 'utf-8')).not.toContain('stub-reboot-pass');
  });
});

describe('the root-side reboot half', () => {
  const VERSION = '6.1.190-237.442.amzn2023.x86_64';
  type Kernel = 'whole' | 'unfinished' | 'cannot-finish' | 'unreadable';

  /**
   * Runs the half behind its libraries with a stand-in systemd-run, on a host
   * whose boot kernel is whole, or has no initramfs because its package's
   * setup scriptlet failed, as a step back to an older release left it.
   */
  function half(scheduleRc: number, kernel: Kernel = 'whole') {
    const bin = join(work, 'host-bin');
    mkdirSync(bin, { recursive: true });
    const boot = join(work, 'boot');
    mkdirSync(boot, { recursive: true });
    const initramfs = join(boot, `initramfs-${VERSION}.img`);
    writeFileSync(initramfs, kernel === 'whole' ? 'initramfs' : '');
    const stub = (name: string, line: string) => {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${line}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    stub('grubby', kernel === 'unreadable' ? 'exit 1' : `[[ "$1" == --default-kernel ]] && echo ${JSON.stringify(join(boot, `vmlinuz-${VERSION}`))}`);
    stub('kernel-install', `printf '%s\\n' "$*" >> ${JSON.stringify(join(work, 'kernel-install.log'))}`
      + (kernel === 'unfinished' ? `; echo built > ${JSON.stringify(initramfs)}` : ''));
    writeFileSync(join(bin, 'systemd-run'), [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(join(work, 'systemd-run.log'))}`,
      scheduleRc ? `echo "Failed to start transient timer unit: stand-in refusal" >&2; exit ${scheduleRc}` : 'exit 0',
    ].join('\n') + '\n');
    chmodSync(join(bin, 'systemd-run'), 0o755);
    const r = spawnSync('bash', ['-s'], {
      input: readFileSync(REPORT_REMOTE, 'utf-8') + readFileSync(KERNEL_LIB, 'utf-8') + readFileSync(HALF, 'utf-8'),
      encoding: 'utf-8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  it('prints the boot id, schedules the reboot and ends its contract only once scheduled', () => {
    const r = half(0);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^---FOOTBAG-BOOT-ID---\n[0-9a-f-]{36}\n---FOOTBAG-END---\n$/);
    expect(readFileSync(join(work, 'systemd-run.log'), 'utf-8')).toMatch(/--on-active=5 .*systemctl reboot/);
    expect(r.stderr).not.toMatch(/---FOOTBAG-PROBLEM---/);
  });

  it('finishes the setup of a boot kernel left without its initramfs, then reboots', () => {
    // Defect caught: a host whose kernel package failed part way is rebooted
    // into a kernel it cannot start, and never comes back.
    const r = half(0, 'unfinished');
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(work, 'kernel-install.log'), 'utf-8')).toBe(`add ${VERSION} /lib/modules/${VERSION}/vmlinuz\n`);
    expect(existsSync(join(work, 'systemd-run.log'))).toBe(true);
    expect(r.stdout).toMatch(/---FOOTBAG-BOOT-ID---\n[0-9a-f-]{36}\n---FOOTBAG-END---\n$/);
  });

  it('leaves a whole boot kernel alone', () => {
    // Defect caught: every reboot rebuilds the kernel of a host that needs none.
    half(0);
    expect(existsSync(join(work, 'kernel-install.log'))).toBe(false);
  });

  it.each(['cannot-finish', 'unreadable'] as const)('schedules nothing when the boot kernel is %s', (kernel) => {
    // Defect caught: a host is taken down with nothing to say it would start.
    const r = half(0, kernel);
    expect(r.status).toBe(1);
    expect(existsSync(join(work, 'systemd-run.log'))).toBe(false);
    expect(r.stdout).not.toMatch(/---FOOTBAG-END---/);
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR .*nothing was scheduled$/m);
  });

  it('marks a reboot it could not schedule as an error with the tool\'s own words', () => {
    // Defect caught: the scheduling failure leaves the half on a bare non-zero
    // exit, so the caller's closing report lists nothing from the host about why
    // no reboot happened.
    const r = half(1);
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/---FOOTBAG-END---/);
    expect(r.stderr).toMatch(/^---FOOTBAG-PROBLEM--- ERROR schedule the reboot: exit 1: Failed to start transient timer unit: stand-in refusal$/m);
  });
});
