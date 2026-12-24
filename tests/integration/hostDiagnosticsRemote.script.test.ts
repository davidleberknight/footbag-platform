/**
 * scripts/internal/host-diagnostics-remote.sh — the diagnostic toolkit that
 * scripts/host-diagnostics.sh streams to a deployed host and runs there.
 *
 * The contract it has to keep is which installation it reads. The deploy
 * promotes a release into the live install and composes the running stack from
 * there, while the directory a release is uploaded to lives in the connecting
 * account's own home and is therefore a different path for every connecting
 * account. A diagnostic that names one account's upload directory is either missing on
 * everybody else's run or, worse, describes whatever that other account last
 * uploaded -- answering confidently about a stack the host is not running.
 *
 * What is pinned here:
 *
 *   - the subcommands compose against the live install, proved by driving the
 *     script and reading the arguments it actually passed;
 *   - no path in the file is rooted in a particular person's home directory;
 *   - a problem a subcommand meets is a marked line its caller lists, and fails
 *     the run, while a subcommand that answers with its exit keeps that exit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, copyFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import BetterSqlite3 from 'better-sqlite3';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createTestDb } from '../fixtures/testDb';
import {
  insertAuditEntry, insertDiscipline, insertEvent, insertFreestyleTrick, insertHistoricalPerson, insertLegacyMember, insertMediaJob, insertMediaSource,
  insertMember, insertMemberTierGrant, insertOnboardingTask, insertPayment, insertPaymentStatusTransition,
  insertReconciliationIssue, insertRecurringDonationSubscription, insertRecurringDonationTransition,
  insertRegistration, insertSchemaMigration, insertSesEvent, insertStripeWebhookFailure, insertSystemAlarmEvent,
  insertResultEntry, insertResultParticipant, insertResultsUpload, insertSystemConfig, insertSystemJobRun, insertWorkQueueItem, setOnboardingHeldAnswer, insertOutboxEmail, insertVideoMediaItem,
} from '../fixtures/factories';
import { isoDaysAgo, isoDaysFromNow, isoHoursAgo } from '../fixtures/clock';
import { WORK_QUEUE_TOPIC_KEYS } from '../../src/services/workQueueTaskTypes';
import { createLogger } from '../../src/config/logger';

const SCRIPT = join(process.cwd(), 'scripts/internal/host-diagnostics-remote.sh');
const LIVE_INSTALL = '/srv/footbag';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'footbag-test-diag-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/**
 * Puts a `sudo` that simply runs its arguments, and a `docker` that records
 * them, ahead of everything on PATH. Both stand in for tools whose contract the
 * caller already knows -- run this, and here are the arguments -- so an
 * acknowledged fake cannot mislead the assertion about a format either tool is
 * free to change.
 */
function stubTools(): { path: string; argsFile: string } {
  const binDir = join(workDir, 'bin');
  const argsFile = join(workDir, 'docker-args.txt');
  writeFileSync(join(workDir, 'mkbin'), '', 'utf-8');
  rmSync(join(workDir, 'mkbin'));
  spawnSync('mkdir', ['-p', binDir], SPAWN_GUARD);

  // The host's recorded environment is read through `sudo awk` from a file the
  // suite cannot create at its real path, so the stand-in answers that one read
  // with STUB_HOST_ENV (staging unless a case says otherwise) and runs the rest.
  const sudo = join(binDir, 'sudo');
  writeFileSync(
    sudo,
    ['#!/usr/bin/env bash', 'if [[ "$1" == awk ]]; then printf \'%s\\n\' "${STUB_HOST_ENV-staging}"; exit 0; fi', 'exec "$@"', ''].join('\n'),
    'utf-8',
  );
  chmodSync(sudo, 0o755);

  const docker = join(binDir, 'docker');
  writeFileSync(
    docker,
    ['#!/usr/bin/env bash', `printf '%s\\n' "$*" >> ${JSON.stringify(argsFile)}`, 'exit 0', ''].join(
      '\n',
    ),
    'utf-8',
  );
  chmodSync(docker, 0o755);

  return { path: `${binDir}:${process.env.PATH ?? ''}`, argsFile };
}

function runSubcommand(sub: string, hostEnv?: string, args: string[] = []) {
  const { path, argsFile } = stubTools();
  const res = spawnSync('bash', [SCRIPT, sub, ...args], {
    encoding: 'utf-8',
    env: { PATH: path, HOME: workDir, ...(hostEnv === undefined ? {} : { STUB_HOST_ENV: hostEnv }) },
    ...SPAWN_GUARD,
  });
  let dockerArgs = '';
  try {
    dockerArgs = readFileSync(argsFile, 'utf-8');
  } catch {
    dockerArgs = '';
  }
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', dockerArgs };
}

describe('the diagnostics read the live install', () => {
  it('composes status against the live install, not an upload directory', () => {
    const r = runSubcommand('status');
    expect(r.dockerArgs).toContain(`-f ${LIVE_INSTALL}/docker/docker-compose.yml`);
    expect(r.dockerArgs).toContain(`-f ${LIVE_INSTALL}/docker/docker-compose.prod.yml`);
    expect(r.dockerArgs).toContain(`--env-file ${LIVE_INSTALL}/env`);
  });

  it('still reaches the compose subcommand it was asked for', () => {
    const r = runSubcommand('status');
    expect(r.dockerArgs.trim().endsWith(' ps')).toBe(true);
  });
});

describe('memory-detail --check judges a quiet host', () => {
  // vmstat's own header lines and column order, captured 2026-12-10 from a real
  // run. The sample rows are that run's, with only si and so changed.
  const VMSTAT_HEAD = [
    'procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----',
    ' r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st',
  ];
  const sample = (si: number, so: number) => ` 1  0    136 499776 561844 5743728    ${si}    ${so}     0    52 6899 9409  2  4 94  0  0`;
  const QUIET = [...VMSTAT_HEAD, sample(0, 0), sample(0, 0), sample(0, 0)];

  function memory(args: string[], o: { vmstat?: string[]; totalKb?: number; availKb?: number } = {}) {
    const { path } = stubTools();
    const bin = join(workDir, 'bin');
    for (const tool of ['free', 'swapon', 'zramctl', 'systemctl', 'ps']) {
      writeFileSync(join(bin, tool), '#!/usr/bin/env bash\nexit 0\n');
      chmodSync(join(bin, tool), 0o755);
    }
    writeFileSync(join(workDir, 'vmstat.out'), `${(o.vmstat ?? QUIET).join('\n')}\n`);
    writeFileSync(join(bin, 'vmstat'), `#!/usr/bin/env bash\ncat ${JSON.stringify(join(workDir, 'vmstat.out'))}\n`);
    chmodSync(join(bin, 'vmstat'), 0o755);
    const meminfo = join(workDir, 'meminfo');
    writeFileSync(meminfo, [
      `MemTotal:       ${o.totalKb ?? 2000000} kB`,
      ...(o.availKb === -1 ? [] : [`MemAvailable:   ${o.availKb ?? 900000} kB`]),
      '',
    ].join('\n'));
    const r = spawnSync('bash', [SCRIPT, 'memory-detail', ...args], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: path, HOME: workDir, FOOTBAG_DIAG_MEMINFO: meminfo },
      ...SPAWN_GUARD,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  it('passes a host with a fifth of its memory available and nothing swapping, whatever it swapped since boot', () => {
    // Defect caught: vmstat's first sample, an average since boot, read as the
    // host swapping now; or the fifth drawn one kilobyte high.
    const r = memory(['--check'], { availKb: 400000, vmstat: [...VMSTAT_HEAD, sample(7, 9), sample(0, 0), sample(0, 0)] });
    expect(r.status, r.stderr).toBe(0);
  });

  it.each([
    ['under a fifth of memory is available', { availKb: 399999 }, /under a fifth/],
    ['the host swapped in', { vmstat: [...QUIET, sample(1, 0)] }, /the host swapped/],
    ['the host swapped out', { vmstat: [...QUIET, sample(0, 1)] }, /the host swapped/],
    ['the memory available is not listed', { availKb: -1 }, /could not be read/],
    ['vmstat printed only its since-boot sample', { vmstat: [...VMSTAT_HEAD, sample(0, 0)] }, /no paging samples/],
    ['vmstat printed no swap columns', { vmstat: QUIET.map((l) => l.replace('si', 'xx')) }, /no paging samples/],
  ])('fails when %s', (_label, o, why) => {
    // Defect caught: a host short of memory, or one whose reading never came,
    // passing the check that once rested on a person reading the numbers.
    const r = memory(['--check'], o);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(why);
  });

  it('judges nothing without the flag, and refuses another', () => {
    // Defect caught: a plain diagnostic failing on a busy host.
    expect(memory([], { availKb: 1 }).status).toBe(0);
    expect(memory(['--chekc']).status).toBe(2);
  });
});

describe('memory-watch reports a minimum only from a reading it took', () => {
  function watch(args: string[], extraEnv: Record<string, string> = {}) {
    const { path } = stubTools();
    const meminfo = join(workDir, 'meminfo');
    writeFileSync(meminfo, ['MemTotal:       2000000 kB', 'MemAvailable:    900000 kB', 'SwapFree:        512000 kB', ''].join('\n'));
    const r = spawnSync('bash', [SCRIPT, 'memory-watch', ...args], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: path, HOME: workDir, FOOTBAG_DIAG_MEMINFO: meminfo, ...extraEnv },
      ...SPAWN_GUARD,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  it.each([['a word', 'abc'], ['zero', '0'], ['a negative number', '-5'], ['a fraction', '1.5']])(
    'refuses %s as the duration, sampling nothing',
    (_label, seconds) => {
      // Defect caught: a mistyped duration ending the loop before any sample,
      // so the report prints 0 MB as the minimum reached, and the admission
      // floor is chosen from a figure nobody measured.
      const r = watch([seconds]);
      expect(r.status).toBe(2);
      expect(r.stdout).not.toMatch(/MemAvailable: \d+ MB/);
    },
  );

  it('reports the minimum it sampled over a valid duration', () => {
    // Defect caught: the duration guard refusing a valid run, so the one
    // measurement the admission floor rests on cannot be taken. Three seconds
    // leaves room for at least one sample however the clock ticks.
    const r = watch(['3']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/MemAvailable: 878 MB/);
    expect(r.stdout).toMatch(/SwapFree {4}: 500 MB/);
  });

  it('fails, reporting no minimum, when the window closes before the first sample', () => {
    // Defect caught: a host stalled between starting the clock and taking the
    // first reading, so the window has already closed and the report prints
    // 0 MB as the minimum reached, a figure nobody measured. The stall is
    // produced by a shell startup file that, just after the clock starts,
    // waits for the next whole second to tick before letting the run go on.
    const stall = join(workDir, 'stall-after-clock-start.sh');
    writeFileSync(stall, [
      'set -o functrace',
      "trap 'if [[ $BASH_COMMAND == \"local elapsed avail_kb swapfree_kb\" ]]; then _t=$SECONDS; while (( SECONDS == _t )); do :; done; fi' DEBUG",
      '',
    ].join('\n'));
    const r = watch(['1'], { BASH_ENV: stall });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no sample was taken/);
    expect(r.stdout).not.toMatch(/MemAvailable: \d+ MB/);
  });
});

describe('systemd reads the backup service beside the application', () => {
  // Stand-ins that record the arguments they were given, one line per call;
  // the case asserts which units were asked about, not how either tool prints.
  function runSystemd(): { status: number | null; calls: string; stdout: string } {
    const { path } = stubTools();
    const callsFile = join(workDir, 'systemd-calls.txt');
    // The markers sit at a host path the suite cannot create, so `test`, which
    // the script reaches through sudo, answers for them: the declared-restore
    // marker exists and nothing else does.
    const testBin = join(workDir, 'bin', 'test');
    writeFileSync(
      testBin,
      [
        '#!/usr/bin/env bash',
        `printf 'test %s\\n' "$*" >> ${JSON.stringify(callsFile)}`,
        '[[ "$1" == -e && "$2" == */.declared-restore ]]',
        '',
      ].join('\n'),
      'utf-8',
    );
    chmodSync(testBin, 0o755);
    for (const tool of ['systemctl', 'journalctl']) {
      const bin = join(workDir, 'bin', tool);
      writeFileSync(
        bin,
        ['#!/usr/bin/env bash', `printf '${tool} %s\\n' "$*" >> ${JSON.stringify(callsFile)}`, 'exit 0', ''].join('\n'),
        'utf-8',
      );
      chmodSync(bin, 0o755);
    }
    const res = spawnSync('bash', [SCRIPT, 'systemd'], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: path, HOME: workDir },
      ...SPAWN_GUARD,
    });
    let calls = '';
    try {
      calls = readFileSync(callsFile, 'utf-8');
    } catch {
      calls = '';
    }
    return { status: res.status, calls, stdout: res.stdout ?? '' };
  }

  // Defect caught: an operator diagnosing a site that will not start sees the
  // truncated status summary only, and the refusing pre-start guard's own
  // message, which only the service's journal holds, stays unread.
  it('asks for the application service journal', () => {
    const r = runSystemd();
    expect(r.status).toBe(0);
    expect(r.calls.trim().split('\n')).toContain('journalctl -u footbag.service --no-pager -n 40 --output=short-iso');
  });

  // Defect caught: a pending erasure replay keeps the site down and the backups
  // refusing, or a declared restore waves the next backup past the lineage
  // check, and the diagnostic an operator runs says nothing about either file.
  it('reports each database-directory marker as present or absent, under the live database directory', () => {
    const r = runSystemd();
    expect(r.status).toBe(0);
    const lines = r.calls.trim().split('\n');
    expect(lines).toContain(`test -e ${LIVE_INSTALL}/db/.erasure-replay-pending`);
    expect(lines).toContain(`test -e ${LIVE_INSTALL}/db/.declared-restore`);
    expect(r.stdout).toMatch(/^\.erasure-replay-pending: absent$/m);
    expect(r.stdout).toMatch(/^\.declared-restore: present$/m);
  });

  // Defect caught: an operator diagnosing stopped backups runs `systemd` and
  // sees only the application, so the refused or failed backup's own reason,
  // which only the backup service's journal holds, stays unread.
  it('asks for the backup timer and service status and the backup journal', () => {
    const r = runSystemd();
    expect(r.status).toBe(0);
    const lines = r.calls.trim().split('\n');
    expect(lines).toContain('systemctl status footbag.service --no-pager -l');
    expect(lines).toContain('systemctl status footbag-backup.timer footbag-backup.service --no-pager -l');
    expect(lines.some((l) => /^journalctl -u footbag-backup\.service .*-n 40\b/.test(l)), r.calls).toBe(true);
  });

  // Defect caught: no burst capacity reaches the burst alarm, and the operator
  // who runs `systemd` to find out why sees nothing of the burst monitor, so the
  // reason in its own journal stays unread.
  it('asks for the burst monitor timer and service status and the burst monitor journal', () => {
    const r = runSystemd();
    expect(r.status).toBe(0);
    const lines = r.calls.trim().split('\n');
    expect(lines).toContain('systemctl status footbag-burst-monitor.timer footbag-burst-monitor.service --no-pager -l');
    expect(lines.some((l) => /^journalctl -u footbag-burst-monitor\.service .*-n 40\b/.test(l)), r.calls).toBe(true);
  });
});

describe('dnf-history reads where the release came from and changes nothing', () => {
  // Stand-ins that record their arguments, one line per call; the case asserts
  // what was asked of dnf, not how dnf prints.
  function runDnfHistory(): { status: number | null; calls: string } {
    const { path } = stubTools();
    const callsFile = join(workDir, 'dnf-calls.txt');
    for (const tool of ['dnf', 'rpm']) {
      const bin = join(workDir, 'bin', tool);
      writeFileSync(
        bin,
        ['#!/usr/bin/env bash', `printf '${tool} %s\\n' "$*" >> ${JSON.stringify(callsFile)}`, 'exit 0', ''].join('\n'),
        'utf-8',
      );
      chmodSync(bin, 0o755);
    }
    const res = spawnSync('bash', [SCRIPT, 'dnf-history'], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: path, HOME: workDir },
      ...SPAWN_GUARD,
    });
    let calls = '';
    try {
      calls = readFileSync(callsFile, 'utf-8');
    } catch {
      calls = '';
    }
    return { status: res.status, calls };
  }

  // Defect caught: the diagnostic an operator runs on a live host to learn why
  // its release moved refreshes the repositories or runs a transaction, and so
  // changes the very state it was asked to report.
  it('asks dnf only for its history, from the cache, never a transaction or a refresh', () => {
    const r = runDnfHistory();
    expect(r.status).toBe(0);
    const dnfCalls = r.calls.trim().split('\n').filter((l) => l.startsWith('dnf '));
    expect(dnfCalls.length, r.calls).toBeGreaterThan(0);
    for (const call of dnfCalls) {
      expect(call, call).toMatch(/^dnf -C -q history (list|info)\b/);
    }
  });

  // Defect caught: the transactions that changed the release package, which
  // say which release each resolved against, are left out, so the history
  // cannot tell an image past the pin from an upgrade that overshot it.
  it('describes every transaction that changed system-release, and the installed one', () => {
    const r = runDnfHistory();
    const lines = r.calls.trim().split('\n');
    expect(lines).toContain('dnf -C -q history list');
    expect(lines).toContain('dnf -C -q history info system-release');
    expect(lines.some((l) => /^rpm -q .*system-release$/.test(l)), r.calls).toBe(true);
  });
});

describe('the diagnostics run only on a host that records a deployed environment', () => {
  // Defect caught: the toolkit runs against a host that has not confirmed it is
  // staging or production, and reports confidently about the wrong machine.
  it('runs on a host recording production, which the host-diagnostics wrapper targets', () => {
    const r = runSubcommand('status', 'production');
    expect(r.status, r.stderr).toBe(0);
    expect(r.dockerArgs.trim().endsWith(' ps')).toBe(true);
  });

  it('refuses a host recording any other environment, before touching docker', () => {
    const r = runSubcommand('status', 'development');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('REFUSING');
    expect(r.dockerArgs).toBe('');
  });

  it('refuses a host that records no environment', () => {
    const r = runSubcommand('status', '');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('REFUSING');
    expect(r.dockerArgs).toBe('');
  });

  it('prints help without asking the host anything', () => {
    const r = runSubcommand('help', '');
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('REFUSING');
  });
});

describe('table-digests proves a deploy left the preserved rows as they were', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    const db = createTestDb(dbPath);
    insertMember(db, { slug: 'digest-member' });
    insertFreestyleTrick(db, { slug: 'digest-trick' });
    insertMediaSource(db, 'digest-source');
    db.close();
  });

  /**
   * Runs the subcommand with a docker that hands the script's own JavaScript to
   * node on this machine, pointed at the scratch database instead of the
   * container's path, so the digest code under test is the shipped code.
   */
  function run(...args: string[]): string {
    const { path } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'table-digests', ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  }
  function digests(...args: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const m of run(...args).matchAll(/^DIGEST (\S+) (rows=\d+ sha256=[0-9a-f]{64})$/gm)) out[m[1]] = m[2];
    return out;
  }
  const change = (sql: string) => { const db = new BetterSqlite3(dbPath); db.exec(sql); db.close(); };

  // Defect caught: a digest that differs between two reads of the same rows,
  // so every durability comparison fails and the check is ignored.
  it('reports the same four digests for the same rows, each counting its rows', () => {
    const first = digests();
    expect(Object.keys(first).sort()).toEqual(['curated_media', 'email_templates', 'freestyle', 'members']);
    expect(first.members).toMatch(/^rows=[1-9]/);
    expect(first.freestyle).toMatch(/^rows=[1-9]/);
    expect(digests()).toEqual(first);
  });

  // Defect caught: a digest of counts only, so a deploy that rewrote a member's
  // row in place passes as having preserved it.
  it('changes only the group whose row contents changed, at the same count', () => {
    const before = digests();
    change("UPDATE members SET display_name = 'Changed In Place' WHERE slug = 'digest-member'");
    const after = digests();
    expect(after.members).not.toEqual(before.members);
    expect(after.members.split(' ')[0]).toEqual(before.members.split(' ')[0]);
    for (const g of ['curated_media', 'email_templates', 'freestyle']) expect(after[g], g).toEqual(before[g]);
  });

  // Defect caught: the rehearsal's own probe table, which every migration run
  // adds, counted as a change to the preserved rows.
  it('ignores a table outside the groups, such as a migration probe', () => {
    const before = digests();
    change('CREATE TABLE sitting_durability_probe (id INTEGER PRIMARY KEY); INSERT INTO sitting_durability_probe VALUES (1);');
    expect(digests()).toEqual(before);
  });

  describe('with the records before a time', () => {
    const CUTOFF = '2026-01-02T00:00:00Z';
    const add = (occurredAt: string) => {
      const db = new BetterSqlite3(dbPath);
      insertAuditEntry(db, { action_type: 'member.profile_updated', entity_id: 'digest', occurred_at: occurredAt });
      db.close();
    };

    // Defect caught: an audit row rewritten or lost by a migration not
    // noticed; or the rows the running site goes on writing read as damage.
    it('notices a change to an audit row before the time, and not a row written after it', () => {
      add('2026-01-01T00:00:00.000Z');
      const before = digests('--records-before', CUTOFF);
      expect(before.audit).toMatch(/^rows=1 /);
      expect(before.payments).toMatch(/^rows=0 /);
      add('2026-01-03T00:00:00.000Z');
      expect(digests('--records-before', CUTOFF)).toEqual(before);
      // The table refuses an update while its trigger stands.
      change("DROP TRIGGER trg_audit_no_update; UPDATE audit_entries SET reason_text = 'rewritten' WHERE occurred_at < '2026-01-02'");
      expect(digests('--records-before', CUTOFF).audit).not.toEqual(before.audit);
    });

    // Defect caught: a rehearsal's leftover migration not seen, or every
    // committed one read as a leftover.
    it('names the one-off migrations the ledger holds, and no numbered one', () => {
      const db = new BetterSqlite3(dbPath);
      for (const name of ['baseline:schema.sql', '0001_first.sql', 'matrix_20260101000000_additive.sql']) {
        insertSchemaMigration(db, { filename: name, checksum: 'a'.repeat(64) });
      }
      db.close();
      expect(run('--records-before', CUTOFF).match(/^LEDGER .*$/gm)).toEqual(['LEDGER matrix_20260101000000_additive.sql']);
      expect(run()).not.toMatch(/^LEDGER/m);
    });
  });

  // Defect caught: a deleted row in the freestyle tables not noticed.
  it('notices a deleted freestyle row', () => {
    const before = digests();
    change("DELETE FROM freestyle_tricks WHERE slug = 'digest-trick'");
    expect(digests().freestyle).not.toEqual(before.freestyle);
  });
});

describe('ses-bounces --since proves the bounce feed delivered a notification', () => {
  let dbPath: string;
  const PROBE_SENT = '2026-11-12T10:00:00Z';

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    createTestDb(dbPath).close();
  });

  /** Runs the shipped JavaScript with node on this machine against the scratch
   *  database, as the digest cases do. */
  function sinceRun(...args: string[]) {
    const { path } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'ses-bounces', ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }
  const seed = (o: Parameters<typeof insertSesEvent>[1]) => {
    const db = new BetterSqlite3(dbPath); const id = insertSesEvent(db, o); db.close(); return id;
  };

  // Defect caught: the sitting's bounce check passes on a bounce from an earlier
  // probe, so a feed that broke since then reads as working.
  it('fails when the only bounce was processed before the probe was sent', () => {
    seed({ event_type: 'bounce', processed_at: '2026-11-12T09:59:59.000Z' });
    const r = sinceRun('--since', PROBE_SENT);
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout).not.toMatch(/^BOUNCE 2026/m);
  });

  // Defect caught: a complaint, which the probe never produces, taken as proof
  // that the bounce reached the platform.
  it('fails when only a complaint arrived after the probe', () => {
    seed({ event_type: 'complaint', processed_at: '2026-11-12T10:03:00.000Z' });
    expect(sinceRun('--since', PROBE_SENT).status).toBe(3);
  });

  // Defect caught: the check never passes, so the operator is pushed back to
  // answering a question by hand.
  it('passes on a bounce processed after the probe, naming that notification', () => {
    seed({ event_type: 'bounce', processed_at: '2026-11-12T09:00:00.000Z' });
    const id = seed({ event_type: 'bounce', processed_at: '2026-11-12T10:02:30.123Z', mail_message_id: 'probe-mail-id' });
    const r = sinceRun('--since', PROBE_SENT);
    expect(r.status, r.stderr).toBe(0);
    // The provider's id for the bounced message, which ties the row to the probe.
    expect(r.stdout).toContain(`BOUNCE 2026-11-12T10:02:30.123Z ${id} mail=probe-mail-id`);
  });

  // Defect caught: a malformed time written into the JavaScript the host runs.
  it('refuses a time that is not a UTC timestamp, before reaching the container', () => {
    const r = sinceRun('--since', "2026-11-12'; process.exit(0); '");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: ses-bounces');
  });
});

describe('job-runs --within-hours proves a daily job ran on this host', () => {
  let dbPath: string;
  const JOB = 'SYS_Cleanup_Expired_Tokens';

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    createTestDb(dbPath).close();
  });

  /** Runs the shipped JavaScript with node on this machine against the scratch
   *  database, as the digest cases do. */
  function withinRun(...args: string[]) {
    const { path } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'job-runs', ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }
  const seed = (o: Parameters<typeof insertSystemJobRun>[1]) => {
    const db = new BetterSqlite3(dbPath); insertSystemJobRun(db, o); db.close();
  };

  // Defect caught: the check never passes, so the operator is pushed back to
  // reading the job's history by hand.
  it('passes on a succeeded run of the job inside the window', () => {
    seed({ job_name: JOB, status: 'succeeded', started_at: isoHoursAgo(3) });
    const r = withinRun(JOB, '--within-hours', '26');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^JOB RUN OK: ${JOB} succeeded at `, 'm'));
  });

  it.each([
    ['its only run is older than the window', { job_name: JOB, status: 'succeeded' as const, started_at: isoHoursAgo(27) }],
    ['its only run in the window failed', { job_name: JOB, status: 'failed' as const, started_at: isoHoursAgo(2), last_error: 'boom' }],
    ['only another job ran in the window', { job_name: 'SYS_Other_Job', status: 'succeeded' as const, started_at: isoHoursAgo(1) }],
  ])('fails when %s', (_label, row) => {
    // Defect caught: a job that stopped running on this host, or one failing
    // every day, read as running.
    seed(row);
    const r = withinRun(JOB, '--within-hours', '26');
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout).toMatch(new RegExp(`^NO SUCCEEDED ${JOB} RUN started within 26h`, 'm'));
  });

  it.each([
    ['a job name carrying code', ["SYS_X'; process.exit(0); '", '--within-hours', '26']],
    ['hours that are not a whole number', [JOB, '--within-hours', '26; process.exit(0)']],
    ['no hours', [JOB, '--within-hours']],
  ])('refuses %s before reaching the container', (_label, args) => {
    // Defect caught: an argument written into the JavaScript the host runs.
    const r = withinRun(...args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: job-runs');
  });
});

describe('active-alarms reads what the admin alarms page lists as active', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    createTestDb(dbPath).close();
  });

  function activeRun() {
    const { path } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'active-alarms'], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }
  const seed = (o: Parameters<typeof insertSystemAlarmEvent>[1]) => {
    const db = new BetterSqlite3(dbPath); insertSystemAlarmEvent(db, o); db.close();
  };

  // Defect caught: the sitting reads the estate as quiet while the page still
  // shows an alarm nobody has picked up.
  it('fails while an alarm is active, naming it', () => {
    seed({ alarm_type: 'footbag-staging-media-replication-backlog', status: 'active' });
    seed({ alarm_type: 'footbag-staging-old-alarm', status: 'cleared' });
    const r = activeRun();
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout).toMatch(/^ACTIVE critical footbag-staging-media-replication-backlog /m);
    expect(r.stdout).not.toContain('footbag-staging-old-alarm');
  });

  // Defect caught: a cleared or acknowledged alarm, which the page does not
  // count, holding the check red forever.
  it('passes when every alarm is cleared or acknowledged', () => {
    seed({ status: 'cleared' });
    seed({ status: 'acknowledged' });
    const r = activeRun();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('NO ACTIVE ALARMS');
  });
});

describe('alarm-events reads the alarms the site recorded raised and cleared', () => {
  let dbPath: string;
  const SINCE = '2026-12-10T10:00:00Z';
  const DRILL = 'footbag-production-break-glass-host-access';

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    createTestDb(dbPath).close();
  });

  function eventsRun(...args: string[]) {
    const { path } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'alarm-events', ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }
  const seed = (o: Parameters<typeof insertSystemAlarmEvent>[1]) => {
    const db = new BetterSqlite3(dbPath); insertSystemAlarmEvent(db, o); db.close();
  };

  // Times are written as the alarm feed stores them: the state change time
  // CloudWatch reports, with a +0000 offset.
  it('passes on the drill alarm raised and cleared since the drill began', () => {
    seed({ alarm_type: DRILL, raised_at: '2026-12-10T10:05:09.926+0000', cleared_at: '2026-12-10T10:10:09.919+0000', status: 'cleared' });
    const r = eventsRun('--since', SINCE, '--alarm', DRILL);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`RAISED ${DRILL} 2026-12-10T10:05:09.926+0000  CLEARED 2026-12-10T10:10:09.919+0000`);
  });

  // Defect caught: a raise the feed never cleared, an earlier drill's row, or
  // another alarm's row passing as this drill's proof.
  it('fails on a raise not yet cleared, an earlier raise, or another alarm', () => {
    seed({ alarm_type: DRILL, raised_at: '2026-12-10T10:05:00.000+0000', status: 'active' });
    seed({ alarm_type: DRILL, raised_at: '2026-12-10T09:59:59.000+0000', cleared_at: '2026-12-10T10:04:00.000+0000', status: 'cleared' });
    seed({ alarm_type: 'footbag-production-high-cpu', raised_at: '2026-12-10T10:06:00.000+0000', cleared_at: '2026-12-10T10:09:00.000+0000', status: 'cleared' });
    const r = eventsRun('--since', SINCE, '--alarm', DRILL);
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout).toContain(`NO ALARM raised and cleared since ${SINCE}`);
    expect(r.stdout).not.toContain('RAISED');
    // Without --alarm, any alarm raised and cleared since then counts.
    const any = eventsRun('--since', SINCE);
    expect(any.status, any.stderr).toBe(0);
    expect(any.stdout).toContain('RAISED footbag-production-high-cpu ');
  });

  it.each([
    ['no time', []],
    ['a time that is not UTC', ['--since', '2026-12-10 10:00']],
    ['an alarm name carrying script', ['--since', SINCE, '--alarm', "x'); process.exit(0); ('"]],
  ])('refuses %s before reaching the container', (_label, args) => {
    // Defect caught: an argument written into the JavaScript the host runs.
    const r = eventsRun(...args);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: alarm-events');
  });
});

describe('work-queue lists the items in the real queue table', () => {
  let dbPath: string;
  let helpId: string;
  let contactId: string;

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    const db = createTestDb(dbPath);
    const memberId = insertMember(db, { slug: 'queue-member' });
    helpId = insertWorkQueueItem(db, { entity_id: memberId, task_type: 'member_link_help_request' });
    contactId = insertWorkQueueItem(db, { entity_id: memberId, task_type: 'member_contact_request' });
    db.close();
  });

  // The stand-in forwards the one `-e TASK_TYPE=...` value the real
  // `compose exec` would put in the container's environment.
  function queueRun(...args: string[]) {
    const { path } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      'for a in "$@"; do case "$a" in TASK_TYPE=*) export "$a" ;; esac; done',
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'work-queue', ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  // Defect caught: an operator inspecting the queue on a host gets a SQLite
  // "no such column" error instead of the items, because the query names
  // columns the table does not have.
  it('lists every open item', () => {
    const r = queueRun();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(helpId);
    expect(r.stdout).toContain(contactId);
  });

  // Defect caught: filtering by a producer's task type shows the other
  // producers' items too, or nothing at all.
  it('narrows to one task type when asked', () => {
    const r = queueRun('member_contact_request');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(contactId);
    expect(r.stdout).not.toContain(helpId);
  });
});

describe('no path belongs to one particular connecting account', () => {
  it('roots no path in a named home directory', () => {
    const source = readFileSync(SCRIPT, 'utf-8');
    const homeRooted = source
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => /\/home\/[a-z_][a-z0-9_-]*\//.test(line));
    expect(homeRooted.map(({ n, line }) => `${n}: ${line.trim()}`)).toEqual([]);
  });
});

describe('containers lists every compose container with its state and error', () => {
  // A docker that records its arguments and answers the two reads the
  // subcommand makes: the project's container ids, and their inspection.
  function runContainers(ids: string): { status: number | null; stdout: string; calls: string[] } {
    const { path, argsFile } = stubTools();
    writeFileSync(
      join(workDir, 'bin', 'docker'),
      [
        '#!/usr/bin/env bash',
        `printf '%s\\n' "$*" >> ${JSON.stringify(argsFile)}`,
        `if [[ "$*" == *" ps -a -q" ]]; then printf ${JSON.stringify(ids)}; exit 0; fi`,
        'if [[ "$1" == inspect ]]; then for id in "${@:4}"; do printf "/%s  state=exited  exit=1  error=stand-in\\n" "$id"; done; exit 0; fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf-8',
    );
    const res = spawnSync('bash', [SCRIPT, 'containers'], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: path, HOME: workDir },
      ...SPAWN_GUARD,
    });
    let calls: string[] = [];
    try {
      calls = readFileSync(argsFile, 'utf-8').trim().split('\n');
    } catch {
      calls = [];
    }
    return { status: res.status, stdout: res.stdout ?? '', calls };
  }

  // Defect caught: the container that failed to start, the one being
  // diagnosed, is missing from a listing of running containers, or is listed
  // without the exit code and the engine's error that say why it stopped.
  it('inspects every container in the project, exited ones included, for exit code and error', () => {
    const r = runContainers('aaa111\\nbbb222\\n');
    expect(r.status).toBe(0);
    expect(r.calls.some((c) => c.startsWith(`compose --env-file ${LIVE_INSTALL}/env`) && c.endsWith(' ps -a -q')), r.calls.join('\n')).toBe(true);
    const inspect = r.calls.find((c) => c.startsWith('inspect '));
    expect(inspect, r.calls.join('\n')).toBeDefined();
    expect(inspect).toMatch(/\{\{\.State\.Status\}\}/);
    expect(inspect).toMatch(/\{\{\.State\.ExitCode\}\}/);
    expect(inspect).toMatch(/\{\{\.State\.Error\}\}/);
    expect(inspect).toMatch(/ aaa111 bbb222$/);
    expect(r.stdout).toMatch(/^\/aaa111 {2}state=exited {2}exit=1/m);
    expect(r.stdout).toMatch(/^\/bbb222 /m);
  });

  it('says so, and inspects nothing, when the project has no containers', () => {
    const r = runContainers('');
    expect(r.status).toBe(0);
    expect(r.calls.some((c) => c.startsWith('inspect'))).toBe(false);
    expect(r.stdout).toContain('no containers');
  });

  it('is listed in the help', () => {
    const r = runSubcommand('help', '');
    expect(r.stdout).toMatch(/^ {4}containers {2,}/m);
  });
});

describe('split-wal-check opens the host database read-only', () => {
  // Defect caught: the comparison opens the live database writable, so the
  // read itself can checkpoint the WAL or leave a sidecar, changing the very
  // views it was asked to compare.
  it('passes -readonly on every sqlite3 call', () => {
    const { path } = stubTools();
    const callsFile = join(workDir, 'sqlite-calls.txt');
    const bin = join(workDir, 'bin', 'sqlite3');
    writeFileSync(bin, ['#!/usr/bin/env bash', `printf 'sqlite3 %s\\n' "$*" >> ${JSON.stringify(callsFile)}`, 'exit 0', ''].join('\n'), 'utf-8');
    chmodSync(bin, 0o755);
    // The database files sit at a host path the suite cannot create, so the
    // listing of them answers as if they were there.
    const ls = join(workDir, 'bin', 'ls');
    writeFileSync(ls, ['#!/usr/bin/env bash', 'exit 0', ''].join('\n'), 'utf-8');
    chmodSync(ls, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'split-wal-check'], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: path, HOME: workDir },
      ...SPAWN_GUARD,
    });
    expect(res.status, res.stderr).toBe(0);
    const calls = readFileSync(callsFile, 'utf-8').trim().split('\n');
    expect(calls.length).toBe(2);
    for (const call of calls) {
      expect(call, call).toMatch(new RegExp(`^sqlite3 -readonly ${LIVE_INSTALL}/db/footbag\\.db `));
    }
  });
});

describe('force-tick drains the outbox on staging only', () => {
  // Defect caught: a confirmed force-tick on production sends real mail to
  // real recipients outside the scheduler.
  it('refuses on a host recording production, before touching docker', () => {
    const r = runSubcommand('force-tick', 'production', ['-y']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('REFUSING');
    expect(r.stderr).toContain("FOOTBAG_ENV='production'");
    expect(r.dockerArgs).toBe('');
  });

  it('without -y names a re-run command the operator can paste, and drains nothing', () => {
    // Defect caught: the half runs as `bash -s` on the stream, so a re-run line
    // built from $0 reads "bash force-tick -y", which the operator cannot run.
    const r = runSubcommand('force-tick', 'staging', []);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('bash scripts/host-diagnostics.sh --target staging force-tick -y');
    expect(r.dockerArgs).toBe('');
  });

  it('runs the drain on a host recording staging once confirmed', () => {
    const r = runSubcommand('force-tick', 'staging', ['-y']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.dockerArgs.trim()).toMatch(/ exec -T web node$/);
  });
});

describe('origin-fence proves nginx closes a request without the origin header', () => {
  // A stand-in curl answering each URL (with or without the origin header) from
  // a table of "<http code> <curl exit>": exit 52 with no status is how curl
  // reports nginx's silent close, exit 7 a port nothing listens on.
  function runFence(table: Record<string, string>) {
    const { path } = stubTools();
    const binDir = path.split(':')[0];
    const tableFile = join(workDir, 'curl-table.txt');
    writeFileSync(tableFile, Object.entries(table).map(([k, v]) => `${k} ${v}`).join('\n') + '\n', 'utf-8');
    const curl = join(binDir, 'curl');
    writeFileSync(curl, [
      '#!/usr/bin/env bash',
      'url="${@: -1}"; key="$url"',
      'case "$*" in *X-Origin-Verify*) key="$url+wrong" ;; esac',
      'line="$(grep -F -- "$key " "$STUB_CURL_TABLE" | head -n1 || true)"',
      'if [[ -z "$line" ]]; then printf "000"; exit 6; fi',
      'read -r _ code rc <<<"$line"; printf "%s" "$code"; exit "$rc"',
      '',
    ].join('\n'), 'utf-8');
    chmodSync(curl, 0o755);
    const res = spawnSync('bash', [SCRIPT, 'origin-fence'], {
      encoding: 'utf-8',
      env: { ...process.env, PATH: path, HOME: workDir, STUB_HOST_ENV: 'production', STUB_CURL_TABLE: tableFile },
      ...SPAWN_GUARD,
    });
    return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
  }

  const GATED = {
    'http://127.0.0.1/nginx-healthz': '200 0',
    'http://127.0.0.1/health/ready': '000 52',
    'http://127.0.0.1/health/ready+wrong': '000 52',
    'https://127.0.0.1/nginx-healthz': '000 7',
  };

  it('passes a gate that closes both requests, saying 443 is not listening yet', () => {
    // The positive case: before the origin certificate nothing listens on 443,
    // which is a stated state, not a failure.
    const r = runFence(GATED);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/^FENCE VERDICT OK$/m);
    expect(r.out).toMatch(/^FENCE NOTE https:\/\/127\.0\.0\.1: nothing listens on 443 yet/m);
  });

  it('fails a gate that lets a request without the header through', () => {
    // An open gate behind the firewall is invisible from outside; this read is
    // the one that sees it.
    const r = runFence({ ...GATED, 'http://127.0.0.1/health/ready': '200 0' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^FENCE FAIL http:\/\/127\.0\.0\.1\/health\/ready with no origin header: answered 200/m);
  });

  it('fails a gate that accepts a wrong header value', () => {
    // A gate checking only that the header is present admits anyone who sets it.
    const r = runFence({ ...GATED, 'http://127.0.0.1/health/ready+wrong': '200 0' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/with a wrong origin header: answered 200/);
  });

  it('fails when nginx does not answer its own liveness path, rather than reading silence as a gate', () => {
    // Every refusal would pass against a host where nginx is down; the liveness
    // read is the control that tells the two apart.
    const r = runFence({ ...GATED, 'http://127.0.0.1/nginx-healthz': '000 7' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/nginx is not answering here/);
  });

  it('counts a refused connection as a fault, not as the gate closing', () => {
    // nginx just answered on this address, so a refusal at the port is some
    // other failure; reading it as the gate would pass a broken listener.
    const r = runFence({ ...GATED, 'http://127.0.0.1/health/ready': '000 7' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/with no origin header: answered 000 \(curl exit 7\)/);
  });

  it('reads the TLS listener the same way once it is up', () => {
    // After the certificate, port 443 carries the same gate; a listener that
    // answers there is the failure the origin certificate step could leave.
    const r = runFence({
      ...GATED,
      'https://127.0.0.1/nginx-healthz': '200 0',
      'https://127.0.0.1/health/ready': '200 0',
      'https://127.0.0.1/health/ready+wrong': '000 56',
    });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/^FENCE FAIL https:\/\/127\.0\.0\.1\/health\/ready with no origin header: answered 200/m);
    expect(r.out).toMatch(/^FENCE OK   https:\/\/127\.0\.0\.1\/health\/ready with a wrong origin header: closed/m);
  });
});

describe('the subcommands are run from a session on the host', () => {
  it('never asks ssh for a terminal, which this tree forbids', () => {
    const source = readFileSync(SCRIPT, 'utf-8');
    expect(source).not.toMatch(/ssh\s+-t\b/);
    expect(source).not.toMatch(/RequestTTY/);
  });

  it('shows no subcommand passed as a one-shot argument to ssh', () => {
    const source = readFileSync(SCRIPT, 'utf-8');
    const oneShot = source
      .split('\n')
      .filter((line) => /ssh\s+\S+\s+['"].*host-diagnostics-remote\.sh/.test(line));
    expect(oneShot).toEqual([]);
  });
});

/**
 * The checks the readiness sitting reads in place of a question: each runs
 * the shipped JavaScript with node on this machine against a scratch
 * database, as the job-runs cases do, and passes or exits 3 on the rows the
 * case seeds.
 */
describe('the sitting reads: onboarding, sign-in-capable accounts, reconciliation and payment flows', () => {
  let dbPath: string;
  /** A UTC time to the second, the only shape the checks accept. */
  const sec = (iso: string) => iso.replace(/\.\d+Z$/, 'Z');
  const SINCE = sec(isoHoursAgo(2));
  const BEFORE = isoHoursAgo(5);

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    createTestDb(dbPath).close();
  });
  /** A fresh scratch database, for a case that compares two seeded states. */
  function freshDb(): void {
    rmSync(dbPath, { force: true });
    createTestDb(dbPath).close();
  }

  function run(sub: string, args: string[], webStarted = '2000-01-01T00:00:00.123456789Z') {
    const { path } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      'case "$*" in',
      '  *" ps -q web") echo 0123456789ab ;;',
      `  inspect*) echo ${JSON.stringify(webStarted)} ;;`,
      `  *) sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node ;;`,
      'esac',
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, sub, ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }
  function seed(fn: (db: BetterSqlite3.Database) => void): void {
    const db = new BetterSqlite3(dbPath);
    try { fn(db); } finally { db.close(); }
  }
  /** A member with no onboarding seeded, whose task states the case sets. */
  const fresh = (db: BetterSqlite3.Database, o: Parameters<typeof insertMember>[1] = {}) => insertMember(db, { onboarding: 'none', ...o });
  const onboard = (db: BetterSqlite3.Database, memberId: string, legacy: 'completed' | 'pending' = 'completed') => {
    insertOnboardingTask(db, memberId, 'personal_details');
    insertOnboardingTask(db, memberId, 'legacy_claim', legacy);
    insertOnboardingTask(db, memberId, 'club_affiliations');
  };
  const fails = (stdout: string) => stdout.split('\n').filter((l) => l.startsWith('CHECK FAIL'));

  describe('onboarding --since: the first administrator registered, verified and through the wizard', () => {
    // Defect caught: p10a reads the claim as ready when nobody has finished
    // signing up, so the token is minted for an account the claim refuses.
    it('passes on a member registered since the time, verified and through the wizard', () => {
      seed((db) => onboard(db, fresh(db)));
      const r = run('onboarding', ['--since', SINCE]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/^ONBOARDING OK: 1 member/m);
    });
    it.each([
      ['still mid-wizard', (db: BetterSqlite3.Database) => onboard(db, fresh(db), 'pending')],
      ['not yet verified', (db: BetterSqlite3.Database) => onboard(db, fresh(db, { email_verified_at: null }))],
      ['registered before the rebuild', (db: BetterSqlite3.Database) => onboard(db, fresh(db, { created_at: BEFORE }))],
    ])('fails on a member %s', (_label, make) => {
      seed(make);
      const r = run('onboarding', ['--since', SINCE]);
      expect(r.status, r.stdout + r.stderr).toBe(3);
    });
  });

  describe('onboarding --admins: every administrator linked to their historical record', () => {
    // Defect caught: p3-4c passes while the first administrator's claim never
    // resolved to their record, the identity match go-live rests on.
    it('passes on an administrator through the wizard and linked to a historical record', () => {
      seed((db) => onboard(db, fresh(db, { is_admin: 1, historical_person_id: insertHistoricalPerson(db, {}) })));
      const r = run('onboarding', ['--admins']);
      expect(r.status, r.stdout + r.stderr).toBe(0);
    });
    it.each([
      ['an administrator with no historical record', (db: BetterSqlite3.Database) => onboard(db, fresh(db, { is_admin: 1 }))],
      ['an administrator still mid-wizard', (db: BetterSqlite3.Database) => onboard(db, fresh(db, { is_admin: 1, historical_person_id: insertHistoricalPerson(db, {}) }), 'pending')],
      ['no administrator at all', (db: BetterSqlite3.Database) => onboard(db, fresh(db, { historical_person_id: insertHistoricalPerson(db, {}) }))],
    ])('fails on %s', (_label, make) => {
      seed(make);
      const r = run('onboarding', ['--admins']);
      expect(r.status, r.stdout + r.stderr).toBe(3);
    });
    it.each([
      ['no mode', [] as string[]],
      ['a time carrying code', ['--since', "2026-01-01T00:00:00Z'; process.exit(0); '"]],
      ['a stray argument', ['--admins', 'x']],
    ])('refuses %s before reaching the container', (_label, args) => {
      // Defect caught: an argument written into the JavaScript the host runs.
      const r = run('onboarding', args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: onboarding');
    });
  });

  describe("admin-login-hash: is this a living administrator's sign-in address", () => {
    // Defect caught: the suppression removal lifts suppression from an address
    // no living administrator signs in with, or refuses the one that is theirs.
    const ADDRESS = 'admin.person@example.test';
    const digest = (s: string) => createHash('sha256').update(s).digest('hex');
    const admin = (db: BetterSqlite3.Database, o: Parameters<typeof insertMember>[1] = {}) =>
      insertMember(db, { is_admin: 1, login_email: 'Admin.Person@Example.test', ...o });

    it('matches a living administrator by the digest of the normalised address, and prints no address', () => {
      seed((db) => { admin(db); });
      const r = run('admin-login-hash', [digest(ADDRESS)]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/^ADMIN-LOGIN MATCH$/m);
      expect(r.stdout + r.stderr).not.toMatch(/admin\.person/i);
    });
    it.each([
      ['a deceased administrator', (db: BetterSqlite3.Database) => { admin(db, { is_deceased: 1 }); }],
      ['a member who is not an administrator', (db: BetterSqlite3.Database) => { admin(db, { is_admin: 0 }); }],
      ['a deleted administrator', (db: BetterSqlite3.Database) => { admin(db, { deleted_at: isoHoursAgo(1) }); }],
    ])('answers no match for %s', (_label, make) => {
      seed(make);
      const r = run('admin-login-hash', [digest(ADDRESS)]);
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).toMatch(/^ADMIN-LOGIN NO MATCH$/m);
    });
    it('answers no match for another address beside a living administrator', () => {
      seed((db) => { admin(db); });
      const r = run('admin-login-hash', [digest('someone.else@example.test')]);
      expect(r.status, r.stdout + r.stderr).toBe(3);
    });
    it.each([
      ['no digest', [] as string[]],
      ['an address in place of a digest', [ADDRESS]],
      ['a digest carrying code', [`${'a'.repeat(64)}'; process.exit(0); '`]],
    ])('refuses %s before reaching the container', (_label, args) => {
      // Defect caught: an argument written into the JavaScript the host runs.
      const r = run('admin-login-hash', args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: admin-login-hash');
    });
  });

  describe("login-capable: the rebuild guard's own count", () => {
    // Defect caught: p4-7a reads the accounts as cleared while the load at
    // p4-8a will refuse, or counts personas the guard leaves out.
    it('passes at three sign-in-capable accounts beside personas, and fails at four', () => {
      seed((db) => {
        for (let i = 0; i < 3; i++) insertMember(db, {});
        for (let i = 0; i < 2; i++) insertMember(db, { id: `member_persona_extra_${i}` });
      });
      const at3 = run('login-capable', []);
      expect(at3.status, at3.stdout + at3.stderr).toBe(0);
      expect(at3.stdout).toMatch(/^LOGIN-CAPABLE OK: 3 /m);
      seed((db) => { insertMember(db, {}); });
      const at4 = run('login-capable', []);
      expect(at4.status, at4.stdout + at4.stderr).toBe(3);
    });
    // Defect caught: the two counts drift, so the sitting passes a database
    // the rebuild then refuses, or the reverse.
    it('runs the same query as the rebuild guard, word for word', () => {
      const query = (file: string) => {
        const m = readFileSync(join(process.cwd(), file), 'utf-8').match(/SELECT COUNT\(\*\) FROM members WHERE password_hash[^;"]*;/);
        expect(m, file).not.toBeNull();
        return m![0];
      };
      expect(query('scripts/internal/host-diagnostics-remote.sh')).toBe(query('scripts/internal/deploy-rebuild-production-live-guard.sh'));
    });
  });

  describe('topic-routes: every area digest turned on', () => {
    const TOPICS = ['finance', 'membership', 'platform', 'sanctioning', 'freestyle', 'moderation'];
    const on = (db: BetterSqlite3.Database, topics: string[], value = '1') => {
      for (const t of topics) insertSystemConfig(db, { config_key: `work_queue_topic_route_${t}`, value_json: value });
    };
    // Defect caught: the launch pass recording the area digests on while one
    // area's owners are mailed nothing.
    it('passes with all six at 1', () => {
      seed((db) => on(db, TOPICS));
      const r = run('topic-routes', []);
      expect(r.status, r.stdout + r.stderr).toBe(0);
    });
    it('fails when none is set, naming each area', () => {
      const r = run('topic-routes', []);
      expect(r.status).toBe(3);
      for (const t of TOPICS) expect(r.stdout).toContain(`ROUTE ${t} off`);
    });
    it('fails when one is 0, and when one is unset', () => {
      seed((db) => { on(db, TOPICS.slice(1)); on(db, ['finance'], '0'); });
      expect(run('topic-routes', []).status).toBe(3);
      freshDb();
      seed((db) => on(db, TOPICS.slice(1)));
      expect(run('topic-routes', []).status).toBe(3);
    });
    // Defect caught: a seventh area added to the site that this never reads.
    it('reads the areas the site routes, and no other', () => {
      const r = run('topic-routes', []);
      expect([...r.stdout.matchAll(/^ROUTE (\S+) /gm)].map((m) => m[1]).sort()).toEqual([...WORK_QUEUE_TOPIC_KEYS].sort());
    });
  });

  describe('curation-walk --since: what the production video-curation walk left, and that it survived', () => {
    const EARLIER = isoHoursAgo(1.5);
    const LATER = isoHoursAgo(1);
    const audit = (db: BetterSqlite3.Database, action: string, entityId: string, metadata: Record<string, unknown>, at: string) =>
      insertAuditEntry(db, { action_type: action, actor_type: 'admin', entity_type: 'media_item', entity_id: entityId, metadata, occurred_at: at });
    /** The upload: transcoded, then deleted, its row gone. */
    const upload = (db: BetterSqlite3.Database, o: { id?: string; mediaType?: string; deleted?: boolean; at?: string } = {}) => {
      const id = o.id ?? 'media-walk-upload';
      audit(db, 'media.curated_uploaded', id, { mediaType: o.mediaType ?? 'video', tags: '' }, o.at ?? EARLIER);
      if (o.deleted ?? true) audit(db, 'media.curated_deleted', id, { mediaId: id, mediaType: o.mediaType ?? 'video' }, LATER);
      return id;
    };
    /** The YouTube item: added, edited, and its row standing. */
    const youtube = (db: BetterSqlite3.Database, o: { platform?: 'youtube' | 'vimeo'; edited?: string | null; row?: 'active' | 'removed_by_admin' | 'none'; at?: string } = {}) => {
      const id = 'media-walk-youtube';
      const platform = o.platform ?? 'youtube';
      audit(db, 'media.curated_url_reference_added', id, { mediaId: id, videoPlatform: platform }, o.at ?? EARLIER);
      const edited = o.edited === undefined ? id : o.edited;
      if (edited) audit(db, 'media.curated_url_reference_edited', edited, { mediaId: edited }, LATER);
      if ((o.row ?? 'active') !== 'none') {
        insertVideoMediaItem(db, {
          id, uploader_member_id: insertMember(db), video_platform: platform, video_id: 'dQw4w9WgXcQ',
          video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', moderation_status: o.row === 'removed_by_admin' ? 'removed_by_admin' : 'active',
        });
      }
    };
    // Defect caught: the walk recorded as done, or the item's survival through
    // the migration cases' deploys and restore recorded, on the walker's word
    // while the database shows otherwise.
    it('passes when the upload was transcoded and deleted and the YouTube item was added, edited and stands', () => {
      seed((db) => { upload(db); youtube(db); });
      const r = run('curation-walk', ['--since', SINCE]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/^CURATION WALK OK/m);
    });
    it.each([
      ['the upload was never deleted', (db: BetterSqlite3.Database) => { upload(db, { deleted: false }); youtube(db); }],
      // A restore to a point before the delete brings the upload back.
      ['the deleted upload is stored again', (db: BetterSqlite3.Database) => {
        insertVideoMediaItem(db, { id: upload(db), uploader_member_id: insertMember(db), video_platform: 's3', video_id: 'k-video.mp4' });
        youtube(db);
      }],
      ['the only upload was a photo', (db: BetterSqlite3.Database) => { upload(db, { mediaType: 'photo' }); youtube(db); }],
      ['the upload came before the time', (db: BetterSqlite3.Database) => { upload(db, { at: BEFORE }); youtube(db); }],
      ['the YouTube item was never edited', (db: BetterSqlite3.Database) => { upload(db); youtube(db, { edited: null }); }],
      ['the edit was of another item', (db: BetterSqlite3.Database) => { upload(db); youtube(db, { edited: 'media-other' }); }],
      // A restore that lost the item, or a moderator who took it down.
      ['the YouTube item is gone', (db: BetterSqlite3.Database) => { upload(db); youtube(db, { row: 'none' }); }],
      ['the YouTube item was removed', (db: BetterSqlite3.Database) => { upload(db); youtube(db, { row: 'removed_by_admin' }); }],
      ['the item added was a Vimeo link', (db: BetterSqlite3.Database) => { upload(db); youtube(db, { platform: 'vimeo' }); }],
      ['the YouTube item came before the time', (db: BetterSqlite3.Database) => { upload(db); youtube(db, { at: BEFORE }); }],
    ])('fails when %s', (_label, make) => {
      seed(make);
      const r = run('curation-walk', ['--since', SINCE]);
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).not.toMatch(/^CURATION WALK OK/m);
    });
    it.each([[[]], [['--since']], [['--since', '2026-12-12 10:00:00']], [['--since', SINCE, 'extra']]])('refuses the arguments %j', (args) => {
      const r = run('curation-walk', args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: curation-walk');
    });
  });

  describe('claimable-player: a record the data-rights proof may claim and delete', () => {
    /** A past player with one old account and one event result; `o` overrides. */
    function player(db: BetterSqlite3.Database, id: string, o: {
      legacy?: Parameters<typeof insertLegacyMember>[1]; person?: Parameters<typeof insertHistoricalPerson>[1]; result?: boolean;
    } = {}) {
      insertLegacyMember(db, { legacy_member_id: id, real_name: 'Casey Kicker', ...o.legacy });
      const person = insertHistoricalPerson(db, { legacy_member_id: id, person_name: 'Casey Kicker', ...o.person });
      if (o.result === false) return;
      const admin = insertMember(db, {});
      const event = insertEvent(db, { status: 'completed' });
      const entry = insertResultEntry(db, event, insertResultsUpload(db, event, admin), insertDiscipline(db, event));
      insertResultParticipant(db, entry, 'Casey Kicker', { historical_person_id: person });
    }
    it('names an unclaimed past player with a result, alone on its line', () => {
      seed((db) => player(db, '777'));
      const r = run('claimable-player', []);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/^CLAIMABLE 777$/m);
      expect(r.stdout).not.toContain('Casey');
    });
    // Defect caught: the proof claiming, then deleting, an account a person
    // holds, or one the deletion rules treat differently from an ordinary
    // member's, or one with no event result to read afterwards.
    it.each<[string, (db: BetterSqlite3.Database) => void]>([
      ['already claimed', (db) => { const m = insertMember(db, {}); player(db, '777', { legacy: { claimed_by_member_id: m, claimed_at: isoHoursAgo(1) } }); }],
      ['in the Hall of Fame', (db) => player(db, '777', { person: { hof_member: 1 } })],
      ['a Big Add Posse member', (db) => player(db, '777', { person: { bap_member: 1 } })],
      ['a Hall of Fame old account', (db) => player(db, '777', { legacy: { is_hof: 1 } })],
      ['a Big Add Posse old account', (db) => player(db, '777', { legacy: { is_bap: 1 } })],
      ['deceased', (db) => player(db, '777', { person: { is_deceased: 1 } })],
      ['without a result', (db) => player(db, '777', { result: false })],
      ['with a name nobody can register under', (db) => player(db, '777', { legacy: { real_name: 'Casey' } })],
      ['with a number in the name', (db) => player(db, '777', { legacy: { real_name: 'Casey Kicker 2' } })],
      ['whose person a member already holds', (db) => {
        player(db, '777', { person: { person_id: 'person-held' } });
        insertMember(db, { historical_person_id: 'person-held' });
      }],
    ])('passes over one %s', (_label, put) => {
      seed(put);
      const r = run('claimable-player', []);
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).not.toMatch(/^CLAIMABLE /m);
    });
  });

  describe('reconciliation-issues: nothing raised by the test flows, nothing left outstanding', () => {
    // Defect caught: p22b passes while reconciliation flagged the test flows.
    it('passes when the only issue was raised before the time and is resolved', () => {
      seed((db) => { insertReconciliationIssue(db, { created_at: BEFORE, status: 'resolved', resolved_at: BEFORE }); });
      expect(run('reconciliation-issues', ['--since', SINCE]).status).toBe(0);
    });
    it('counts an issue raised in the very second the window opens, stored with milliseconds', () => {
      // Defect caught: a row stamped "...:00.500Z" sorts before "...:00Z" as
      // text, so an issue raised as the flows began is missed.
      // Resolved, so only its time can count it.
      seed((db) => { insertReconciliationIssue(db, { created_at: SINCE.replace(/Z$/, '.500Z'), status: 'resolved', resolved_at: SINCE.replace(/Z$/, '.600Z') }); });
      expect(run('reconciliation-issues', ['--since', SINCE]).status).toBe(3);
    });
    it.each([
      ['an issue raised since, even resolved', { status: 'resolved' as const, resolved_at: isoHoursAgo(1) }],
      ['an older issue still outstanding', { created_at: BEFORE, status: 'outstanding' as const }],
    ])('fails on %s', (_label, row) => {
      seed((db) => { insertReconciliationIssue(db, row); });
      expect(run('reconciliation-issues', ['--since', SINCE]).status).toBe(3);
    });
  });

  describe('job-runs --since: a nightly run after the test flows', () => {
    const JOB = 'SYS_Reconcile_Payments_Nightly';
    // Defect caught: a run from before the flows reads as reconciling them.
    it('passes on a succeeded run started after the time and fails on one before it', () => {
      seed((db) => { insertSystemJobRun(db, { job_name: JOB, status: 'succeeded', started_at: BEFORE }); });
      const early = run('job-runs', [JOB, '--since', SINCE]);
      expect(early.status, early.stdout).toBe(3);
      seed((db) => { insertSystemJobRun(db, { job_name: JOB, status: 'succeeded', started_at: isoHoursAgo(1) }); });
      const late = run('job-runs', [JOB, '--since', SINCE]);
      expect(late.status, late.stdout).toBe(0);
      expect(late.stdout).toMatch(new RegExp(`^JOB RUN OK: ${JOB} succeeded at .*, since ${SINCE}$`, 'm'));
    });
    it('refuses a time that is not a UTC timestamp, before reaching the container', () => {
      const r = run('job-runs', [JOB, '--since', 'yesterday']);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: job-runs');
    });
  });

  describe('payment-flows: what each Stripe test-mode act left in the payment tables', () => {
    /** One complete one-time flow; `skip` gets one part of it wrong. */
    function oneTime(db: BetterSqlite3.Database, skip = '') {
      const m = insertMember(db, {});
      const bought = insertPayment(db, { member_id: m, payment_type: 'membership', status: 'succeeded', purchased_tier_status: 'tier2', stripe_checkout_session_id: 'cs_test_member' });
      if (skip !== 'grant') insertMemberTierGrant(db, { member_id: m, related_payment_id: bought });
      if (skip === 'double-grant') insertMemberTierGrant(db, { member_id: m, related_payment_id: bought });
      const left = insertPayment(db, { member_id: m, payment_type: 'membership', status: 'canceled', purchased_tier_status: 'tier1', created_at: isoHoursAgo(1) });
      if (skip === 'grant-on-cancel') insertMemberTierGrant(db, { member_id: m, related_payment_id: left });
      if (skip !== 'retry') {
        const retried = insertPayment(db, { member_id: m, payment_type: 'membership', status: 'succeeded', purchased_tier_status: 'tier2' });
        insertMemberTierGrant(db, { member_id: m, related_payment_id: retried });
        insertPaymentStatusTransition(db, { payment_id: retried, event_type: 'payment_intent.payment_failed', from_status: 'pending', to_status: 'pending' });
      }
      insertPayment(db, { member_id: m, payment_type: 'donation', status: 'succeeded', descriptor: 'Donation', donation_note: 'thanks', stripe_checkout_session_id: 'cs_test_gift' });
      if (skip !== 'max-note') insertPayment(db, { member_id: m, payment_type: 'donation', status: 'succeeded', descriptor: 'Donation', donation_note: 'n'.repeat(500) });
    }
    // Defect caught: p21f reads one-time payments as working while a
    // purchase grants no tier, grants twice, a cancelled checkout grants, the
    // decline-then-retry never settled, or the longest note was refused.
    it('passes a complete one-time flow and names the two checkout sessions for the Stripe half', () => {
      seed((db) => oneTime(db));
      const r = run('payment-flows', ['one-time', '--since', SINCE]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(fails(r.stdout)).toEqual([]);
      expect(r.stdout).toMatch(/^ID MEMBERSHIP_SESSION cs_test_member$/m);
      expect(r.stdout).toMatch(/^ID DONATION_SESSION cs_test_gift$/m);
    });
    it.each(['grant', 'double-grant', 'grant-on-cancel', 'retry', 'max-note'])('fails a one-time flow with %s wrong', (skip) => {
      seed((db) => oneTime(db, skip));
      const r = run('payment-flows', ['one-time', '--since', SINCE]);
      expect(r.status, r.stdout).toBe(3);
      expect(fails(r.stdout)).toHaveLength(1);
    });
    // Defect caught: the host check and the donation form disagree on the
    // longest note, so the check demands a length the form refuses.
    it('expects the donation note limit the payment service enforces', () => {
      const service = readFileSync(join(process.cwd(), 'src/services/paymentService.ts'), 'utf-8').match(/const DONATION_NOTE_MAX_CHARS = (\d+);/);
      const check = readFileSync(SCRIPT, 'utf-8').match(/const DONATION_NOTE_MAX_CHARS = (\d+);/);
      expect(service).not.toBeNull();
      expect(check?.[1]).toBe(service?.[1]);
    });

    it('recurring-signup: passes an active subscription carrying the member customer, and fails one carrying another', () => {
      // Defect caught: a signup that never linked the member's Stripe
      // customer reads as working.
      seed((db) => {
        const m = insertMember(db, { stripe_customer_id: 'cus_member' });
        insertRecurringDonationSubscription(db, { member_id: m, stripe_customer_id: 'cus_member', stripe_subscription_id: 'sub_ok', donation_note: 'note' });
      });
      const ok = run('payment-flows', ['recurring-signup', '--since', SINCE]);
      expect(ok.status, ok.stdout).toBe(0);
      expect(ok.stdout).toMatch(/^ID SUBSCRIPTION sub_ok$/m);
      // Defect caught: the donor's own words printed to the operator's terminal
      // (base64 is not a disguise) when the checker needs only to compare them.
      expect(ok.stdout).toMatch(new RegExp(`^ID NOTE_SHA256 ${createHash('sha256').update('note', 'utf8').digest('hex')}$`, 'm'));
      expect(ok.stdout).not.toContain(Buffer.from('note').toString('base64'));
      freshDb();
      seed((db) => {
        const m = insertMember(db, { stripe_customer_id: 'cus_member' });
        insertRecurringDonationSubscription(db, { member_id: m, stripe_customer_id: 'cus_other', stripe_subscription_id: 'sub_bad', donation_note: 'note' });
      });
      expect(run('payment-flows', ['recurring-signup', '--since', SINCE]).status).toBe(3);
    });

    function renewal(db: BetterSqlite3.Database, o: { secondInvoice?: boolean; intent?: boolean } = {}) {
      const m = insertMember(db, {});
      const s = insertRecurringDonationSubscription(db, { member_id: m, stripe_subscription_id: 'sub_renew', donation_note: 'kept', last_stripe_event_created: '2027-01-01T00:00:10Z' });
      insertPayment(db, { member_id: m, payment_type: 'donation', status: 'succeeded', recurring_subscription_id: s, stripe_invoice_id: 'in_first', created_at: isoHoursAgo(1) });
      const second = insertPayment(db, { member_id: m, payment_type: 'donation', status: 'succeeded', recurring_subscription_id: s, stripe_invoice_id: o.secondInvoice === false ? null : 'in_second', stripe_payment_intent_id: o.intent === false ? null : 'pi_renewal' });
      // The factory leaves the provider's event time unset; the renewal row
      // carries it once its event lands.
      db.prepare('UPDATE payments SET last_stripe_event_created = ? WHERE id = ?').run('2027-01-01T00:00:10Z', second);
    }
    it('renewal: passes two invoices booked with the settling intent, and fails without the intent or the second invoice', () => {
      // Defect caught: a renewal that booked nothing, or no intent, reads as booked.
      seed((db) => renewal(db));
      const ok = run('payment-flows', ['renewal', '--since', SINCE]);
      expect(ok.status, ok.stdout).toBe(0);
      expect(ok.stdout).toMatch(/^ID RENEWAL_INVOICE in_second$/m);
      expect(ok.stdout).toMatch(/^ID RENEWAL_INTENT pi_renewal$/m);
      freshDb();
      seed((db) => renewal(db, { intent: false }));
      expect(run('payment-flows', ['renewal', '--since', SINCE]).status).toBe(3);
      freshDb();
      seed((db) => renewal(db, { secondInvoice: false }));
      expect(run('payment-flows', ['renewal', '--since', SINCE]).status).toBe(3);
    });

    function dunning(db: BetterSqlite3.Database, o: { canceled?: boolean; item?: boolean } = {}) {
      const m = insertMember(db, {});
      const s = insertRecurringDonationSubscription(db, { member_id: m, status: o.canceled === false ? 'past_due' : 'canceled' });
      insertRecurringDonationTransition(db, { recurring_subscription_id: s, member_id: m, lifecycle_event_code: 'charge_failed', old_status: 'active', new_status: 'past_due', occurred_at: isoHoursAgo(1) });
      if (o.canceled !== false) {
        insertRecurringDonationTransition(db, { recurring_subscription_id: s, member_id: m, lifecycle_event_code: 'canceled', old_status: 'past_due', new_status: 'canceled' });
        insertAuditEntry(db, { action_type: 'payment.recurring_donation_canceled', entity_type: 'recurring_donation_subscription', entity_id: s, metadata: { member_requested: false } });
      }
      if (o.item !== false) insertWorkQueueItem(db, { task_type: 'recurring_donation_charge_declined', entity_type: 'recurring_donation_subscription', entity_id: s });
    }
    it('dunning: passes past due then canceled by Stripe, and fails when it never canceled or raised no item', () => {
      // Defect caught: a subscription stuck past due, or a decline nobody was
      // told of, reads as dunning working.
      seed((db) => dunning(db));
      expect(run('payment-flows', ['dunning', '--since', SINCE]).status).toBe(0);
      freshDb();
      seed((db) => dunning(db, { canceled: false }));
      expect(run('payment-flows', ['dunning', '--since', SINCE]).status).toBe(3);
      freshDb();
      seed((db) => dunning(db, { item: false }));
      expect(run('payment-flows', ['dunning', '--since', SINCE]).status).toBe(3);
    });

    function cancellation(db: BetterSqlite3.Database, skip = '') {
      const m = insertMember(db, {});
      const s = insertRecurringDonationSubscription(db, { member_id: m, stripe_subscription_id: 'sub_cancel', status: 'active', is_cancel_at_period_end: skip === 'moved' ? 0 : 1 });
      insertRecurringDonationTransition(db, { recurring_subscription_id: s, member_id: m, event_type: 'platform.cancel_requested', lifecycle_event_code: 'cancel_requested', old_status: 'active', new_status: 'active' });
      const other = insertRecurringDonationSubscription(db, { member_id: insertMember(db, {}) });
      insertAuditEntry(db, { action_type: 'payment.recurring_donation_updated', entity_id: other, occurred_at: isoHoursAgo(1), metadata: { old_cancel_at_period_end: 0, new_cancel_at_period_end: 1, collection_paused: false } });
      if (skip !== 'clear') insertAuditEntry(db, { action_type: 'payment.recurring_donation_updated', entity_id: other, metadata: { old_cancel_at_period_end: 1, new_cancel_at_period_end: 0, collection_paused: false } });
      insertAuditEntry(db, { action_type: 'payment.recurring_donation_updated', entity_id: other, metadata: { old_cancel_at_period_end: 0, new_cancel_at_period_end: 0, collection_paused: true } });
      if (skip !== 'pause-item') insertWorkQueueItem(db, { task_type: 'recurring_donation_paused', entity_type: 'recurring_donation_subscription', entity_id: other });
    }
    it("cancellation: passes the full flow and names the subscription for Stripe's flag", () => {
      // Defect caught: a cancellation or a Dashboard change that never reached
      // the platform reads as handled.
      seed((db) => cancellation(db));
      const r = run('payment-flows', ['cancellation', '--since', SINCE]);
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toMatch(/^ID CANCEL_AT_PERIOD_END sub_cancel$/m);
    });
    it.each(['moved', 'clear', 'pause-item'])('cancellation: fails with %s wrong', (skip) => {
      seed((db) => cancellation(db, skip));
      const r = run('payment-flows', ['cancellation', '--since', SINCE]);
      expect(r.status, r.stdout).toBe(3);
      expect(fails(r.stdout).length).toBeGreaterThan(0);
    });

    function refunds(db: BetterSqlite3.Database, skip = '') {
      const m = insertMember(db, {});
      const s = insertRecurringDonationSubscription(db, { member_id: m });
      const part = insertPayment(db, { member_id: m, payment_type: 'donation', status: skip === 'part-as-full' ? 'refunded' : 'succeeded', recurring_subscription_id: s, stripe_invoice_id: 'in_r' });
      insertAuditEntry(db, { action_type: 'payment.partially_refunded', entity_type: 'payment', entity_id: part, metadata: { stripe_charge_id: 'ch_part' } });
      insertWorkQueueItem(db, { task_type: 'partial_refund_review', entity_type: 'payment', entity_id: part });
      if (skip === 'second-item') insertWorkQueueItem(db, { task_type: 'partial_refund_review', entity_type: 'payment', entity_id: part });
      const full = insertPayment(db, { member_id: m, status: 'refunded' });
      insertAuditEntry(db, { action_type: 'payment.refunded', entity_type: 'payment', entity_id: full, metadata: { stripe_charge_id: 'ch_full' } });
      if (skip !== 'no-ledger') insertPaymentStatusTransition(db, { payment_id: full, from_status: 'succeeded', to_status: 'refunded' });
    }
    it('refunds: passes and names both charges, and fails a partial booked as full, a second review item or a refund missing from the ledger', () => {
      // Defect caught: a partial refund recorded as full, or reviewed twice,
      // reads as correct.
      seed((db) => refunds(db));
      const ok = run('payment-flows', ['refunds', '--since', SINCE]);
      expect(ok.status, ok.stdout).toBe(0);
      expect(ok.stdout).toMatch(/^ID PARTIAL_CHARGE ch_part$/m);
      expect(ok.stdout).toMatch(/^ID FULL_CHARGE ch_full$/m);
      for (const skip of ['part-as-full', 'second-item', 'no-ledger']) {
        freshDb();
        seed((db) => refunds(db, skip));
        expect(run('payment-flows', ['refunds', '--since', SINCE]).status, skip).toBe(3);
      }
    });

    it('dispute: passes opened and closed with ids, an item and the payment still succeeded; fails when the payment moved', () => {
      // Defect caught: a dispute that moved the payment, or raised nothing
      // for an administrator, reads as handled.
      const make = (status: 'succeeded' | 'refunded') => seed((db) => {
        insertPayment(db, { status, stripe_payment_intent_id: 'pi_disputed' });
        const metadata = { stripe_charge_id: 'ch_d', stripe_payment_intent_id: 'pi_disputed', amount_cents: 1500 };
        insertAuditEntry(db, { action_type: 'payment.dispute_opened', entity_type: 'stripe_dispute', entity_id: 'dp_1', occurred_at: isoHoursAgo(1), metadata });
        insertAuditEntry(db, { action_type: 'payment.dispute_closed', entity_type: 'stripe_dispute', entity_id: 'dp_1', metadata });
        insertWorkQueueItem(db, { task_type: 'charge_dispute_review', entity_type: 'stripe_dispute', entity_id: 'dp_1' });
      });
      make('succeeded');
      expect(run('payment-flows', ['dispute', '--since', SINCE]).status).toBe(0);
      freshDb();
      make('refunded');
      expect(run('payment-flows', ['dispute', '--since', SINCE]).status).toBe(3);
    });

    function registration(db: BetterSqlite3.Database, o: { late?: boolean; tier?: boolean } = {}) {
      const event = insertEvent(db, { status: 'reg_open', competitor_fee_cents: 2500 });
      const m = insertMember(db, {});
      const p = insertPayment(db, { member_id: m, payment_type: 'event_registration', status: 'succeeded' });
      insertPaymentStatusTransition(db, { payment_id: p, from_status: 'pending', to_status: 'succeeded', transition_at: isoHoursAgo(1) });
      insertRegistration(db, event, m, { status: 'confirmed', payment_id: p, registered_at: o.late ? isoHoursAgo(0.5) : isoHoursAgo(1.5) });
      if (o.tier) insertMemberTierGrant(db, { member_id: m });
    }
    it('registration: passes a confirmed paid registration made before its payment settled; fails one made after, or a tier gained', () => {
      // Defect caught: a registration confirmed without waiting for payment,
      // or a fee that sold a tier, reads as correct.
      seed((db) => registration(db));
      expect(run('payment-flows', ['registration', '--since', SINCE]).status).toBe(0);
      freshDb();
      seed((db) => registration(db, { late: true }));
      expect(run('payment-flows', ['registration', '--since', SINCE]).status).toBe(3);
      freshDb();
      seed((db) => registration(db, { tier: true }));
      expect(run('payment-flows', ['registration', '--since', SINCE]).status).toBe(3);
    });

    it('registration-withdrawn and registration-expired: pass on the canceled rows, fail while the registration stands', () => {
      // Defect caught: a withdrawal or an expired checkout that left the
      // registration counted reads as removed.
      const make = (status: 'canceled' | 'confirmed') => seed((db) => {
        const event = insertEvent(db, { status: 'reg_open', competitor_fee_cents: 2500 });
        const m = insertMember(db, {});
        const paid = insertRegistration(db, event, m, { status, payment_id: insertPayment(db, { member_id: m, payment_type: 'event_registration' }), ...(status === 'canceled' ? { cancel_reason: 'Withdrawn', canceled_at: isoHoursAgo(1) } : {}) });
        insertAuditEntry(db, { action_type: 'event.registration_withdrawn', entity_type: 'event', entity_id: event, metadata: { registration_id: paid } });
        insertRegistration(db, event, insertMember(db, {}), { status, ...(status === 'canceled' ? { cancel_reason: 'Checkout expired', canceled_at: isoHoursAgo(1) } : {}) });
      });
      make('canceled');
      expect(run('payment-flows', ['registration-withdrawn', '--since', SINCE]).status).toBe(0);
      expect(run('payment-flows', ['registration-expired', '--since', SINCE]).status).toBe(0);
      freshDb();
      make('confirmed');
      expect(run('payment-flows', ['registration-withdrawn', '--since', SINCE]).status).toBe(3);
      expect(run('payment-flows', ['registration-expired', '--since', SINCE]).status).toBe(3);
    });

    it('checkout-expired: passes on a payment canceled by the expiry event, not by any other', () => {
      // Defect caught: a checkout released some other way reads as Stripe
      // expiring it.
      const make = (eventType: string) => seed((db) => {
        const p = insertPayment(db, { status: 'canceled' });
        insertPaymentStatusTransition(db, { payment_id: p, from_status: 'pending', to_status: 'canceled', event_type: eventType });
      });
      make('checkout.session.expired');
      expect(run('payment-flows', ['checkout-expired', '--since', SINCE]).status).toBe(0);
      freshDb();
      make('platform.released');
      expect(run('payment-flows', ['checkout-expired', '--since', SINCE]).status).toBe(3);
    });

    it('settled: passes a settled payment with no signature failure since, and fails on one since', () => {
      // Defect caught: a rotation that broke signature checks reads as clean
      // because a payment happened to settle.
      seed((db) => {
        insertPayment(db, { status: 'succeeded' });
        insertStripeWebhookFailure(db, { reason: 'signature', first_seen_at: BEFORE, last_seen_at: BEFORE, bucket_start: BEFORE });
      });
      expect(run('payment-flows', ['settled', '--since', SINCE]).status).toBe(0);
      seed((db) => { insertStripeWebhookFailure(db, { reason: 'signature' }); });
      expect(run('payment-flows', ['settled', '--since', SINCE]).status).toBe(3);
    });

    /** The one real-money donation before launch; `skip` gets one part of it wrong. */
    function liveCanary(db: BetterSqlite3.Database, skip = '') {
      const m = insertMember(db, {});
      const gift = insertPayment(db, {
        member_id: m, payment_type: 'donation', status: 'succeeded', descriptor: 'Donation',
        amount_cents: skip === 'amount' ? 2500 : 1000, provider_livemode: skip === 'test-mode' ? 0 : 1,
      });
      insertPaymentStatusTransition(db, { payment_id: gift, event_type: 'checkout.session.completed', from_status: 'pending', to_status: 'succeeded' });
      if (skip === 'double-booked') insertPaymentStatusTransition(db, { payment_id: gift, event_type: 'checkout.session.completed', from_status: 'pending', to_status: 'succeeded' });
      if (skip === 'second-gift') insertPayment(db, { member_id: m, payment_type: 'donation', status: 'succeeded', descriptor: 'Donation' });
      if (skip === 'tier') insertMemberTierGrant(db, { member_id: m, related_payment_id: gift });
      insertAuditEntry(db, { action_type: 'payment.succeeded', entity_type: 'payment', entity_id: gift, metadata: { member_id: m } });
      if (skip !== 'receipt') insertAuditEntry(db, { action_type: 'payment.receipt_sent', entity_type: 'payment', entity_id: gift, metadata: { member_id: m } });
      if (skip === 'signature') insertStripeWebhookFailure(db, { reason: 'signature' });
    }
    // Defect caught: the one live charge before launch reads as proved while
    // it was a test-mode charge, the wrong amount, booked twice by the
    // webhook replay, granted a tier, sent no receipt, or a delivery failed
    // its signature check.
    it('live-canary: passes one live $10 donation settled once with its receipt', () => {
      seed((db) => liveCanary(db));
      const r = run('payment-flows', ['live-canary', '--since', SINCE]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(fails(r.stdout)).toEqual([]);
    });
    it.each(['amount', 'test-mode', 'double-booked', 'second-gift', 'tier', 'receipt', 'signature'])('live-canary: fails with %s wrong', (skip) => {
      seed((db) => liveCanary(db, skip));
      const r = run('payment-flows', ['live-canary', '--since', SINCE]);
      expect(r.status, r.stdout).toBe(3);
      expect(fails(r.stdout).length).toBeGreaterThan(0);
    });

    it('key-reload: passes a checkout since the time with the web service started before it, and fails after a restart', () => {
      // Defect caught: a key that only took effect through a restart reads
      // as reloaded.
      seed((db) => { insertPayment(db, { stripe_checkout_session_id: 'cs_test_fresh' }); });
      const ok = run('payment-flows', ['key-reload', '--since', SINCE], `${sec(isoHoursAgo(3)).replace(/Z$/, '')}.123456789Z`);
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).toMatch(/^ID SESSION cs_test_fresh$/m);
      const restarted = run('payment-flows', ['key-reload', '--since', SINCE], `${sec(isoHoursAgo(1)).replace(/Z$/, '')}.5Z`);
      expect(restarted.status, restarted.stdout).toBe(3);
    });

    it('kill-switch: passes while paused with an earlier checkout settling, and fails on a payment started during the pause', () => {
      // Defect caught: a pause that let a new purchase through reads as a
      // working kill switch.
      seed((db) => {
        insertSystemConfig(db, { config_key: 'payments_paused', value_json: '1', effective_start_at: isoHoursAgo(1.9) });
        const p = insertPayment(db, { status: 'succeeded', created_at: BEFORE });
        insertPaymentStatusTransition(db, { payment_id: p, from_status: 'pending', to_status: 'succeeded', transition_at: isoHoursAgo(1) });
      });
      expect(run('payment-flows', ['kill-switch', '--since', SINCE]).status).toBe(0);
      seed((db) => { insertPayment(db, {}); });
      expect(run('payment-flows', ['kill-switch', '--since', SINCE]).status).toBe(3);
    });

    it.each([
      ['an unknown flow', ['refund-everything', '--since', '2026-01-01T00:00:00Z']],
      ['a time carrying code', ['settled', '--since', "2026-01-01T00:00:00Z'; process.exit(0); '"]],
      ['no time', ['settled']],
    ])('refuses %s before reaching the container', (_label, args) => {
      // Defect caught: an argument written into the JavaScript the host runs.
      const r = run('payment-flows', args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: payment-flows');
    });
  });

  // The cutover-window reads share this block's container stand-in.
  const fileHash = () => createHash('sha256').update(readFileSync(dbPath)).digest('hex');
  const sha = (lines: string[]) => createHash('sha256').update(lines.map((l) => `${l}\n`).join('')).digest('hex');
  const line = (stdout: string, prefix: string) => {
    const found = stdout.split('\n').find((l) => l.startsWith(prefix));
    expect(found, `no line starting ${prefix}\n${stdout}`).toBeDefined();
    return found!.slice(prefix.length);
  };

  describe('tier-mapping: the grant each unclaimed old account would get if claimed today', () => {
    // Defect caught: the cutover's preview maps honours, paid history or a
    // claimed account differently from the claim itself, so the tier counts the
    // operator signs off are not the tiers members receive.
    it('maps honours and paid history by the claim precedence, skips claimed rows, and writes nothing', () => {
      seed((db) => {
        insertLegacyMember(db, { legacy_member_id: 'LM-hof', is_hof: 1, import_source: 'legacy_site_data' });
        insertLegacyMember(db, { legacy_member_id: 'LM-hpbap' });
        insertHistoricalPerson(db, { person_id: 'HP-bap', person_name: 'Record Bap', legacy_member_id: 'LM-hpbap', bap_member: 1 });
        insertLegacyMember(db, { legacy_member_id: 'LM-t2', legacy_ever_paid_tier2: 1 });
        insertLegacyMember(db, { legacy_member_id: 'LM-life', legacy_ever_paid_tier1_lifetime: 1 });
        insertLegacyMember(db, { legacy_member_id: 'LM-annual', legacy_tier1_annual_active_at_cutover: 1 });
        insertLegacyMember(db, { legacy_member_id: 'LM-plain' });
        // Each honours source on its own.
        insertLegacyMember(db, { legacy_member_id: 'LM-hphof' });
        insertHistoricalPerson(db, { person_id: 'HP-hof', person_name: 'Record Hof', legacy_member_id: 'LM-hphof', hof_member: 1 });
        insertLegacyMember(db, { legacy_member_id: 'LM-accbap', is_bap: 1 });
        // Two bases on one account: the higher rule decides.
        insertLegacyMember(db, { legacy_member_id: 'LM-hof-t2', is_hof: 1, legacy_ever_paid_tier2: 1 });
        insertLegacyMember(db, { legacy_member_id: 'LM-t2-life', legacy_ever_paid_tier2: 1, legacy_ever_paid_tier1_lifetime: 1 });
        insertLegacyMember(db, { legacy_member_id: 'LM-life-annual', legacy_ever_paid_tier1_lifetime: 1, legacy_tier1_annual_active_at_cutover: 1 });
        const claimer = insertMember(db, {});
        insertLegacyMember(db, { legacy_member_id: 'LM-claimed', is_hof: 1, claimed_by_member_id: claimer, claimed_at: BEFORE });
      });
      const before = fileHash();
      const r = run('tier-mapping', []);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(line(r.stdout, 'TIER-MAPPING loaded from the export: ')).toBe('1');
      expect(line(r.stdout, 'TIER-MAPPING unclaimed rows examined: ')).toBe('11');
      expect(line(r.stdout, 'TIER-MAPPING already claimed, skipped: ')).toBe('1');
      // hof, hpbap, hphof, accbap, hof-t2 by honours; t2 and t2-life by paid Tier 2.
      expect(line(r.stdout, 'TIER-MAPPING tier2: ')).toBe('7');
      expect(line(r.stdout, 'TIER-MAPPING tier1: ')).toBe('3');
      expect(line(r.stdout, 'TIER-MAPPING tier0: ')).toBe('1');
      expect(line(r.stdout, 'TIER-MAPPING rule p_honors: ')).toBe('5');
      expect(line(r.stdout, 'TIER-MAPPING rule p_ever_paid_tier2: ')).toBe('2');
      expect(line(r.stdout, 'TIER-MAPPING rule p_tier1_lifetime: ')).toBe('2');
      expect(line(r.stdout, 'TIER-MAPPING rule p_tier1_annual_active: ')).toBe('1');
      expect(fileHash()).toBe(before);
    });
    it('names no old account in what it prints', () => {
      // Defect caught: an account id leaves the production host in the output.
      seed((db) => { insertLegacyMember(db, { legacy_member_id: 'LM-secret-id', is_hof: 1, import_source: 'legacy_site_data' }); });
      const r = run('tier-mapping', []);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain('LM-secret-id');
    });
    it('exits 3 on a database with no account from the export', () => {
      // Defect caught: a preview of the wrong, unloaded database reads as a
      // clean pass at the cutover.
      seed((db) => { insertLegacyMember(db, { legacy_member_id: 'LM-persona', is_hof: 1 }); });
      const r = run('tier-mapping', []);
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).toContain('TIER-MAPPING NOT LOADED');
    });
  });

  describe('import-counts: what the member load left, as counts and digests', () => {
    // Defect caught: the host's digests are built from other lines than the
    // build side's (another order, a NULL spelled differently, other rows), so
    // a correct production load reads as different, or a wrong one as the same.
    it('counts loaded rows and digests their ids and spot columns in binary id order', () => {
      seed((db) => {
        insertLegacyMember(db, { legacy_member_id: '9', import_source: 'legacy_site_data', legacy_user_id: 'nine' });
        insertLegacyMember(db, {
          legacy_member_id: '10', import_source: 'legacy_site_data', legacy_user_id: 'ten', country: 'Poland',
          is_bap: 1, legacy_ever_paid_tier2: 1,
        });
        insertLegacyMember(db, { legacy_member_id: 'STUB_FIXTURE', import_source: 'system_fixture', country: 'Elsewhere' });
        const claimer = insertMember(db, {});
        insertLegacyMember(db, { legacy_member_id: 'LM-persona', claimed_by_member_id: claimer, claimed_at: BEFORE });
        insertSchemaMigration(db, { filename: 'baseline:schema.sql', checksum: 'c'.repeat(64) });
        insertSchemaMigration(db, { filename: '0001_first.sql', checksum: 'd'.repeat(64) });
      });
      const before = fileHash();
      const r = run('import-counts', []);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(line(r.stdout, 'IMPORT loaded=')).toBe('2');
      expect(line(r.stdout, 'IMPORT other=')).toBe('2');
      expect(line(r.stdout, 'IMPORT claimed=')).toBe('1');
      expect(line(r.stdout, 'IMPORT ids_sha256=')).toBe(sha(['10', '9']));
      expect(line(r.stdout, 'IMPORT col legacy_user_id=')).toBe(sha(['10\tten', '9\tnine']));
      expect(line(r.stdout, 'IMPORT col country=')).toBe(sha(['10\tPoland', '9\t']));
      expect(line(r.stdout, 'IMPORT col is_bap=')).toBe(sha(['10\t1', '9\t0']));
      expect(line(r.stdout, 'IMPORT col legacy_ever_paid_tier2=')).toBe(sha(['10\t1', '9\t0']));
      expect(line(r.stdout, 'IMPORT col legacy_ever_paid_tier1_lifetime=')).toBe(sha(['10\t0', '9\t0']));
      expect(line(r.stdout, 'IMPORT col legacy_tier1_annual_active_at_cutover=')).toBe(sha(['10\t0', '9\t0']));
      expect(line(r.stdout, 'LEDGER baseline_rows=')).toBe('1');
      expect(line(r.stdout, 'LEDGER baseline_checksum=')).toBe('c'.repeat(64));
      expect(r.stdout).not.toContain('Poland');
      expect(fileHash()).toBe(before);
    });
    it('reports no baseline row when the ledger has none', () => {
      // Defect caught: a database built without its baseline row passes the
      // cutover's ledger check.
      seed((db) => { insertSchemaMigration(db, { filename: '0001_first.sql', checksum: 'd'.repeat(64) }); });
      const r = run('import-counts', []);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(line(r.stdout, 'LEDGER baseline_rows=')).toBe('0');
      expect(line(r.stdout, 'LEDGER baseline_checksum=')).toBe('none');
    });
  });

  describe('claim-conversion --since: how members since launch answered the claim step', () => {
    // Defect caught: the watch's reading counts a held claim, an applied one or
    // a dropped one in the wrong bucket, or counts personas and members from
    // before launch, so a broken claim flow reads as working.
    it('buckets each member by how far they got and how they answered', () => {
      seed((db) => {
        fresh(db, { email_verified_at: null });                       // registered only
        fresh(db);                                                     // verified, not past personal details
        const refused = fresh(db);
        insertOnboardingTask(db, refused, 'personal_details');
        insertOnboardingTask(db, refused, 'legacy_claim', 'pending');
        setOnboardingHeldAnswer(db, refused, 'legacy_claim', { audit: [{ actionType: 'claim.refused', heldAt: SINCE }] });
        const held = fresh(db);
        insertOnboardingTask(db, held, 'personal_details');
        insertOnboardingTask(db, held, 'legacy_claim');
        setOnboardingHeldAnswer(db, held, 'legacy_claim', { claim: { target: { accountId: 'LM-x', recordId: null }, withSurname: false, heldAt: SINCE } });
        const applied = fresh(db);
        onboard(db, applied);
        insertAuditEntry(db, { action_type: 'claim.legacy_account', actor_type: 'member', actor_member_id: applied, entity_type: 'member', entity_id: applied });
        const without = fresh(db);
        insertOnboardingTask(db, without, 'personal_details');
        insertOnboardingTask(db, without, 'legacy_claim');
        const dropped = fresh(db);
        onboard(db, dropped);
        insertAuditEntry(db, {
          action_type: 'wizard.held_answer.dropped', actor_type: 'member', actor_member_id: dropped,
          entity_type: 'member', entity_id: dropped, metadata: { task_type: 'legacy_claim', answer_kind: 'claim', reason: 'claim_refused' },
        });
        const persona = fresh(db, { id: 'member_persona_conversion' });
        onboard(db, persona);
        onboard(db, fresh(db, { created_at: BEFORE }));
      });
      const r = run('claim-conversion', ['--since', SINCE]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(line(r.stdout, `CLAIM-CONVERSION registered since ${SINCE.replace(/Z$/, '.000Z')}: `)).toBe('7');
      expect(line(r.stdout, 'CLAIM-CONVERSION verified: ')).toBe('6');
      expect(line(r.stdout, 'CLAIM-CONVERSION reached the claim step: ')).toBe('5');
      expect(line(r.stdout, 'CLAIM-CONVERSION answered the claim step: ')).toBe('4');
      expect(line(r.stdout, 'CLAIM-CONVERSION   with a claim: ')).toBe('3 (held until onboarding completes 1, applied 1, dropped at completion 1)');
      expect(line(r.stdout, 'CLAIM-CONVERSION   without linking: ')).toBe('1');
      expect(line(r.stdout, 'CLAIM-CONVERSION members with a refused claim attempt: ')).toBe('1');
      // The applied and dropped members are through all three tasks.
      expect(line(r.stdout, 'CLAIM-CONVERSION onboarding complete: ')).toBe('2');
    });
    it('counts a member registered in the very second the window opens, stored with milliseconds', () => {
      // Defect caught: "...:00.500Z" sorts before "...:00Z" as text, so the
      // members who registered as launch opened are missed.
      seed((db) => {
        fresh(db, { created_at: SINCE.replace(/Z$/, '.000Z') });
        fresh(db, { created_at: SINCE.replace(/Z$/, '.500Z') });
      });
      const r = run('claim-conversion', ['--since', SINCE]);
      expect(line(r.stdout, `CLAIM-CONVERSION registered since ${SINCE.replace(/Z$/, '.000Z')}: `)).toBe('2');
    });
    it('counts a refused attempt already written to the audit log once the member completed onboarding', () => {
      // Defect caught: a refusal is counted only while it is held, so every
      // member who finished onboarding after a refused attempt drops out of the
      // reading.
      seed((db) => {
        const m = fresh(db);
        onboard(db, m);
        insertAuditEntry(db, { action_type: 'claim.refused', actor_type: 'member', actor_member_id: m, entity_type: 'member', entity_id: m });
      });
      const r = run('claim-conversion', ['--since', SINCE]);
      expect(line(r.stdout, 'CLAIM-CONVERSION members with a refused claim attempt: ')).toBe('1');
    });
    it('refuses a time that is not a UTC timestamp, before reaching the container', () => {
      // Defect caught: an argument written into the JavaScript the host runs.
      const r = run('claim-conversion', ['--since', "2026-01-01T00:00:00Z'; process.exit(0); '"]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('usage: claim-conversion');
    });
  });
});

describe('the diagnostics never print a member\'s whole email address', () => {
  // Defect caught: an operator's captured terminal output, a pasted log or an
  // agent session holding every listed member's login address in full, when
  // the first letter and the domain are all a diagnosis needs.
  let dbPath: string;
  const OUTBOX_ADDR = 'quentin.outbox@example.org';
  const UNVERIFIED_ADDR = 'ursula.unverified@example.net';
  const DUPE_ADDR = 'dora.dupe@example.com';

  beforeEach(() => {
    dbPath = join(workDir, 'footbag.db');
    const db = createTestDb(dbPath);
    insertOutboxEmail(db, { recipient_email: OUTBOX_ADDR, status: 'dead_letter' });
    insertOutboxEmail(db, { recipient_email: OUTBOX_ADDR, status: 'pending' });
    insertMember(db, { slug: 'ursula-unverified', login_email: UNVERIFIED_ADDR, email_verified_at: null, created_at: isoDaysAgo(5) });
    // email-dupes looks for the state the unique email index exists to prevent,
    // so this scratch database drops the index to hold that state.
    db.exec('DROP INDEX ux_members_email');
    insertMember(db, { slug: 'dora-one', login_email: DUPE_ADDR });
    insertMember(db, { slug: 'dora-two', login_email: DUPE_ADDR });
    db.close();
  });

  /**
   * The subcommand run with a docker that records its own arguments and hands
   * the shipped JavaScript to node here, on the scratch database. Nothing is set
   * in the environment for the script, so a value the lookup finds can only
   * have arrived on stdin.
   */
  function diagRun(sub: string, args: string[] = []) {
    const { path, argsFile } = stubTools();
    const docker = join(workDir, 'bin', 'docker');
    writeFileSync(docker, [
      '#!/usr/bin/env bash',
      `printf '%s\\n' "$*" >> ${JSON.stringify(argsFile)}`,
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(docker, 0o755);
    const res = spawnSync('bash', [SCRIPT, sub, ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    const dockerArgs = existsSync(argsFile) ? readFileSync(argsFile, 'utf-8') : '';
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, dockerArgs };
  }

  function diag(sub: string, args: string[] = []) {
    const res = diagRun(sub, args);
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  }

  it('masks the outbox listings, keeping the first letter and the domain', () => {
    for (const [sub, args] of [
      ['outbox', []],
      ['outbox', [OUTBOX_ADDR]],
      ['outbox-pending', []],
      ['dead-letter', []],
    ] as [string, string[]][]) {
      const out = diag(sub, args);
      expect(out, `${sub} printed the address in full`).not.toContain(OUTBOX_ADDR);
      expect(out, `${sub} lost the row it lists`).toContain('q***@example.org');
    }
  });

  it('puts no operator value on a host command line, and each lookup still receives its value', () => {
    // Defect caught: a member's email or id typed by the operator passed to the
    // container as `-e NAME=value`, which sits on the command line of a host
    // process that every user on the host can read; or the value lost on the
    // way, so the lookup silently lists everything instead of the one asked for.
    const lookupDb = new BetterSqlite3(dbPath, { readonly: true });
    const ursulaId = lookupDb.prepare('SELECT id FROM members WHERE slug = ?').get('ursula-unverified') as { id: string };
    lookupDb.close();
    for (const [sub, value] of [
      ['outbox', OUTBOX_ADDR],
      ['member', UNVERIFIED_ADDR],
      ['config', 'probe_config_key'],
      ['unverified-members', '913'],
      ['legacy-claims', '917'],
      ['account-tokens', ursulaId.id],
      ['work-queue', 'probe_task_type'],
      ['tier-status', ursulaId.id],
      ['ap-reminders', ursulaId.id],
      ['job-runs', 'probe_job_name'],
      ['admin-audit', '919'],
    ] as [string, string][]) {
      const r = diagRun(sub, [value]);
      expect(r.status, `${sub}: ${r.stderr}`).toBe(0);
      expect(r.dockerArgs, `${sub} put the value on docker's command line`).not.toContain(value);
    }
    // The value arrived: the lookup by address finds exactly that member.
    expect(diag('member', [UNVERIFIED_ADDR])).toContain('ursula-unverified');
    expect(diag('tier-status', [ursulaId.id])).toContain('ursula-unverified');
  });

  it('tier-status finds no purged member, whether asked by id or by slug', () => {
    // Defect caught: an operator asking for a purged member's tier by id is
    // shown that member's row, because the purge filter bound only to the slug
    // half of the lookup.
    const db = new BetterSqlite3(dbPath);
    const purgedId = insertMember(db, { slug: 'pat-purged', personal_data_purged_at: isoDaysAgo(3) });
    db.close();
    for (const key of [purgedId, 'pat-purged']) {
      const r = diagRun('tier-status', [key]);
      expect(r.status, `tier-status ${key} found a purged member: ${r.stdout}`).toBe(2);
    }
    // The same lookup still finds a live member.
    const live = diagRun('tier-status', ['ursula-unverified']);
    expect(live.status, live.stderr).toBe(0);
  });

  it('masks the member listings and the lookup, while the lookup still finds the member', () => {
    const lookup = diag('member', [UNVERIFIED_ADDR]);
    expect(lookup).not.toContain(UNVERIFIED_ADDR);
    expect(lookup).toContain('ursula-unverified');
    const bySlug = diag('member', ['ursula-unverified']);
    expect(bySlug).not.toContain(UNVERIFIED_ADDR);
    expect(bySlug).toContain('u***@example.net');
    const unverified = diag('unverified-members', ['1']);
    expect(unverified).not.toContain(UNVERIFIED_ADDR);
    expect(unverified).toContain('u***@example.net');
    const dupes = diag('email-dupes');
    expect(dupes).not.toContain(DUPE_ADDR);
    expect(dupes).toContain('d***@example.com');
  });

  it('unverified-members lists every member older than the cutoff, including one created on the cutoff date', () => {
    // Defect caught: a cutoff written with a space against creation times
    // written with a T, so a member registered on the cutoff's calendar day
    // reads as newer than it and drops out of the listing. Ages of 25, 36 and
    // 47 hours put at least one member on the cutoff's day at any time of day.
    const db = new BetterSqlite3(dbPath);
    for (const hours of [25, 36, 47]) {
      insertMember(db, { slug: `old-${hours}h`, email_verified_at: null, created_at: isoHoursAgo(hours) });
    }
    insertMember(db, { slug: 'new-23h', email_verified_at: null, created_at: isoHoursAgo(23) });
    db.close();
    const out = diag('unverified-members', ['1']);
    for (const hours of [25, 36, 47]) {
      expect(out, `the member unverified for ${hours}h was not listed`).toContain(`old-${hours}h`);
    }
    expect(out, 'a member younger than the cutoff was listed').not.toContain('new-23h');
  });

  it('unverified-members refuses an age that is not a whole number of days from 1, before reaching the container', () => {
    // Defect caught: a mistyped age turned into no cutoff at all, so the
    // operator reads an empty listing as "nobody is stuck unverified", or an
    // age of 0 listing every unverified member as overdue.
    for (const bad of ['abc', '0']) {
      const r = diagRun('unverified-members', [bad]);
      expect(r.status, `age ${bad} was not refused: ${r.stdout}`).toBe(2);
      expect(r.stderr).toContain('unverified-members: the age must be a whole number of days');
      expect(r.dockerArgs, `age ${bad} reached the container`).toBe('');
    }
  });
});

describe('a problem a subcommand meets fails the run and is marked for the caller', () => {
  const MARK = '---FOOTBAG-PROBLEM--- ERROR ';
  const WARN = '---FOOTBAG-PROBLEM--- WARN ';

  /**
   * A docker that fails, with a message of its own on stderr, for any call whose
   * arguments contain `when`, and succeeds for every other call. The message
   * stands for what the real tool would say; the case asserts that it reaches
   * the marked line, not its wording.
   */
  function failingDocker(when: string, message: string): string {
    const { path } = stubTools();
    writeFileSync(join(workDir, 'bin', 'docker'), [
      '#!/usr/bin/env bash',
      `if [[ "$*" == *${JSON.stringify(when)}* ]]; then printf '%s\\n' ${JSON.stringify(message)} >&2; exit 1; fi`,
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(join(workDir, 'bin', 'docker'), 0o755);
    return path;
  }

  /** A docker that hands the script's own JavaScript to node here, pointed at a scratch database. */
  function nodeDocker(dbPath: string): string {
    const { path } = stubTools();
    writeFileSync(join(workDir, 'bin', 'docker'), [
      '#!/usr/bin/env bash',
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} node`,
      '',
    ].join('\n'));
    chmodSync(join(workDir, 'bin', 'docker'), 0o755);
    return path;
  }

  function runWith(path: string, args: string[]) {
    const res = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  // Defect caught: nginx refuses its own configuration, the diagnostic prints
  // the refusal mid-stream and exits 0, and an operator about to reload reads
  // the run as clean.
  it('nginx-test fails, naming the refusal, when nginx refuses its configuration', () => {
    const r = runWith(failingDocker('nginx -t', 'nginx: [emerg] unknown directive "listn"'), ['nginx-test']);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain(`${MARK}nginx-test: nginx -t: exit 1: nginx: [emerg] unknown directive "listn"`);
  });

  it('nginx-test passes, marking nothing, when nginx accepts its configuration', () => {
    const r = runWith(failingDocker('never-called', ''), ['nginx-test']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('---FOOTBAG-PROBLEM---');
  });

  // Defect caught: the site's own health endpoint does not answer and the
  // diagnostic says "(wget failed)" and exits 0, so a down site reads as a
  // finished health check.
  it('health fails when the health endpoint does not answer', () => {
    const r = runWith(failingDocker('/health/ready', 'wget: server returned error: HTTP/1.1 503'), ['health']);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain(`${MARK}health: GET /health/ready: exit 1: wget: server returned error: HTTP/1.1 503`);
  });

  describe('integrity reads the database it is pointed at', () => {
    let dbPath: string;

    // The script's own JavaScript runs against a scratch database standing in
    // for the container's, so the verdict comes from the shipped check.
    beforeEach(() => {
      dbPath = join(workDir, 'integrity.db');
      const db = new BetterSqlite3(dbPath);
      db.pragma('journal_mode = DELETE');
      db.exec('CREATE TABLE probe (n INTEGER, label TEXT); CREATE INDEX probe_label ON probe (label);');
      const add = db.prepare('INSERT INTO probe VALUES (?, ?)');
      for (let n = 0; n < 50; n++) add.run(n, `label${n}`);
      db.close();
    });

    it('passes a sound database, marking nothing', () => {
      const r = runWith(nodeDocker(dbPath), ['integrity']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toContain('---FOOTBAG-PROBLEM---');
    });

    // Defect caught: the integrity check finds a damaged database, prints the
    // finding and exits 0, so the run an operator reads before trusting a
    // backup or a restore says nothing went wrong.
    it('fails a database whose index no longer matches its rows', () => {
      const db = new BetterSqlite3(dbPath, { readonly: true });
      const root = (db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'probe_label'").get() as { rootpage: number }).rootpage;
      const pageSize = db.pragma('page_size', { simple: true }) as number;
      db.close();
      // Every key on the index page is changed in place, so the index no longer
      // agrees with the rows it indexes while the file still opens.
      const bytes = readFileSync(dbPath);
      const page = bytes.subarray((root - 1) * pageSize, root * pageSize);
      let changed = 0;
      for (let at = page.indexOf('label'); at !== -1; at = page.indexOf('label', at + 1)) {
        page[at] = 'L'.charCodeAt(0);
        changed++;
      }
      expect(changed).toBeGreaterThan(0);
      writeFileSync(dbPath, bytes);
      const r = runWith(nodeDocker(dbPath), ['integrity']);
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toContain(`${MARK}integrity: PRAGMA integrity_check: exit 1: integrity_check did not return ok`);
    });
  });

  // Defect caught: a job run left marked running by a worker that died is
  // either dropped, so nobody looks, or fails the run, so a healthy host with
  // one old row reads as a broken one.
  it('stale-runs warns on a job left running, and still passes', () => {
    const dbPath = join(workDir, 'stale.db');
    const db = createTestDb(dbPath);
    insertSystemJobRun(db, { job_name: 'SYS_Stale_Probe', status: 'running', started_at: isoHoursAgo(3) });
    db.close();
    const r = runWith(nodeDocker(dbPath), ['stale-runs']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^FOUND 1 stale running row/m);
    expect(r.stderr).toContain(`${WARN}stale-runs: exit 1: 1 job run(s) still marked running after an hour`);
    expect(r.stderr).not.toContain(MARK);
  });

  // Defect caught: a check that answers "not proved" with exit 3 is turned into
  // a failure, so a caller that reads again on 3 stops at the first early read.
  it('keeps the exit a subcommand answers with, marking no problem', () => {
    const { path } = stubTools();
    writeFileSync(join(workDir, 'bin', 'docker'), ['#!/usr/bin/env bash', 'cat >/dev/null', 'exit 3', ''].join('\n'));
    chmodSync(join(workDir, 'bin', 'docker'), 0o755);
    const r = runWith(path, ['ses-bounces', '--since', '2026-01-01T00:00:00Z']);
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).not.toContain('---FOOTBAG-PROBLEM---');
  });
});

describe('run outside the stream, the diagnostics read their reporting functions from the checkout library', () => {
  /** A copy of the checkout holding only the given files, at their checkout paths. */
  function runCopy(files: string[]) {
    const dir = join(workDir, 'checkout');
    for (const f of files) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      copyFileSync(join(process.cwd(), f), join(dir, f));
    }
    const { path } = stubTools();
    const res = spawnSync('bash', [join(dir, 'scripts/internal/host-diagnostics-remote.sh'), 'status'], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    return { status: res.status, stderr: res.stderr ?? '' };
  }

  // Defect caught: the diagnostics run without the reporting library have no
  // way to mark a problem, and fail on their first report with a shell error
  // instead of saying what is missing.
  it('refuses, naming the missing library, when the library is not there', () => {
    const r = runCopy(['scripts/internal/host-diagnostics-remote.sh']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('lib/closing-report-remote.sh');
    expect(r.stderr).toContain('Nothing was run');
  });

  it('runs when the library sits where the checkout keeps it', () => {
    const r = runCopy(['scripts/internal/host-diagnostics-remote.sh', 'scripts/lib/closing-report-remote.sh', 'scripts/lib/log-redaction-remote.sh']);
    expect(r.status, r.stderr).toBe(0);
  });

  it('refuses when the masking library is not there', () => {
    // Defect caught: a log read run with no masking function, which fails part
    // way with a shell error or prints a member's sign-in link whole.
    const r = runCopy(['scripts/internal/host-diagnostics-remote.sh', 'scripts/lib/closing-report-remote.sh']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('lib/log-redaction-remote.sh');
    expect(r.stderr).toContain('Nothing was run');
  });
});

describe('the incident reads: logs, journal, clock and disk', () => {
  const TOKEN = 'redactmeredactmeredactme';
  const MARK = '---FOOTBAG-PROBLEM--- ERROR ';

  /**
   * Runs a subcommand with stand-ins written into the stub bin: each tool named
   * records its arguments, one line per call, and runs the given body. Scratch
   * files go to a directory of the case's own, so whether the run left any
   * behind can be read afterwards.
   */
  function runWith(sub: string, args: string[], tools: Record<string, string>, script = SCRIPT) {
    const { path } = stubTools();
    const callsFile = join(workDir, 'tool-calls.txt');
    rmSync(callsFile, { force: true });
    for (const [tool, body] of Object.entries(tools)) {
      const bin = join(workDir, 'bin', tool);
      writeFileSync(bin, [
        '#!/usr/bin/env bash',
        `printf '${tool} %s\\n' "$*" >> ${JSON.stringify(callsFile)}`,
        body,
        '',
      ].join('\n'), 'utf-8');
      chmodSync(bin, 0o755);
    }
    const tmp = join(workDir, 'scratch');
    mkdirSync(tmp, { recursive: true });
    const res = spawnSync('bash', [script, sub, ...args], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir, TMPDIR: tmp }, ...SPAWN_GUARD,
    });
    const calls = existsSync(callsFile) ? readFileSync(callsFile, 'utf-8') : '';
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', calls, leftBehind: readdirSync(tmp) };
  }

  const LOG_LINES = [
    `203.0.113.5 - - [08/Dec/2026:10:00:00 +0000] "GET /verify/${TOKEN} HTTP/1.1" 502 157 "-" "Mozilla/5.0"`,
    `2026/12/08 10:00:00 [error] 29#29: *7 connect() failed (111: Connection refused) while connecting to upstream, client: 203.0.113.5, server: _, request: "GET /password/reset/${TOKEN}?x=1 HTTP/1.1", upstream: "http://172.18.0.3:3000/password/reset/${TOKEN}?x=1"`,
  ];
  /** Answers the script's question of which services have a container. */
  const holding = (...services: string[]) => `case "$*" in *" ps -a --format "*) printf '%s\\n' ${services.join(' ')}; exit 0 ;; esac`;
  const ALL_UP = holding('web', 'worker', 'nginx', 'image');
  const printLogs = `${ALL_UP}\nprintf '%s\\n' ${LOG_LINES.map((l) => `'${l}'`).join(' ')}`;

  it('withholds the account token from every log read, in the access and the error log forms', () => {
    // Defect caught: a verify or password-reset link's token, written to the
    // logs before the log format withheld it or by nginx's error log (which no
    // format reaches), printed in full to the operator's terminal, where any
    // reader can use an unexpired link.
    for (const sub of ['nginx-logs', 'web-logs', 'worker-logs', 'all-logs']) {
      const r = runWith(sub, [], { docker: printLogs });
      expect(r.status, `${sub}: ${r.stderr}`).toBe(0);
      expect(r.stdout + r.stderr, `${sub} printed the token`).not.toContain(TOKEN);
      expect(r.stdout, `${sub} lost the line it was redacting`).toContain('"GET /verify/[redacted] HTTP/1.1" 502');
      expect(r.stdout).toContain('request: "GET /password/reset/[redacted]?x=1 HTTP/1.1"');
    }
  });

  it('withholds the account token a link carries in its query from every log read', () => {
    // Defect caught: a verify or password-reset link's code, which nginx's
    // error log writes raw, printed to the operator's terminal from the
    // request, the upstream or the return address of the sign-in page.
    const errorLine = `connect() failed, request: "GET /password/reset?t=${TOKEN}&x=1 HTTP/1.1", upstream: "http://172.18.0.3:3000/password/reset?t=${TOKEN}&x=1", `
      + `referrer: "https://www.example.org/login?returnTo=%2Fverify%3Ft%3D${TOKEN}", then "GET /verify?%74=${TOKEN} HTTP/1.1", then "GET /events?type=net&tab=results&v=3 HTTP/1.1"`;
    for (const sub of ['nginx-logs', 'web-logs', 'worker-logs', 'all-logs']) {
      const r = runWith(sub, [], { docker: `${ALL_UP}\nprintf '%s\\n' '${errorLine}'` });
      expect(r.status, `${sub}: ${r.stderr}`).toBe(0);
      expect(r.stdout + r.stderr, `${sub} printed the token`).not.toContain(TOKEN);
      expect(r.stdout).toContain('request: "GET /password/reset?t=[redacted]&x=1 HTTP/1.1"');
      expect(r.stdout).toContain('/login?returnTo=%2Fverify%3Ft%3D[redacted]"');
      expect(r.stdout).toContain('"GET /verify?%74=[redacted] HTTP/1.1"');
      expect(r.stdout, `${sub} masked an ordinary parameter`).toContain('"GET /events?type=net&tab=results&v=3 HTTP/1.1"');
    }
  });

  it('withholds what a member searched for from every log read, and keeps the rest of the line', () => {
    // Defect caught: a name one member searched for, which nginx's error log
    // writes raw, printed to the operator's terminal from the search itself or
    // from the return address of the sign-in page.
    const errorLine = 'connect() failed, request: "GET /members?q=Fixture&page=2 HTTP/1.1", '
      + 'upstream: "http://172.18.0.3:3000/login?returnTo=%2Fmembers%3Fq%3DFixture&x=1", '
      + 'referrer: "https://www.example.org/faq?query=kept&%71=Fixture"';
    for (const sub of ['nginx-logs', 'all-logs']) {
      const r = runWith(sub, [], { docker: `${ALL_UP}\nprintf '%s\\n' '${errorLine}'` });
      expect(r.status, `${sub}: ${r.stderr}`).toBe(0);
      expect(r.stdout + r.stderr, `${sub} printed the search`).not.toContain('Fixture');
      expect(r.stdout).toContain('request: "GET /members?q=[redacted]&page=2 HTTP/1.1", '
        + 'upstream: "http://172.18.0.3:3000/login?returnTo=%2Fmembers%3Fq%3D[redacted]&x=1", '
        + 'referrer: "https://www.example.org/faq?query=kept&%71=[redacted]"');
    }
  });

  it('takes a log line count from 1 to 5000 and refuses anything else before reading', () => {
    // Defect caught: a mistyped count passed straight to docker, so the read
    // fails with docker's own error and no marked line, or an unbounded count
    // floods the terminal during an incident.
    const ok = runWith('nginx-logs', ['5000'], { docker: printLogs });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.calls).toMatch(/ logs nginx --tail=5000$/m);
    for (const bad of ['5001', '0', 'abc', '10;id']) {
      const r = runWith('nginx-logs', [bad], { docker: printLogs });
      expect(r.status, `count ${bad} was not refused`).toBe(2);
      expect(r.stderr).toContain(`${MARK}nginx logs: the line count must be a whole number`);
      expect(r.calls, `count ${bad} reached docker`).not.toContain(' logs ');
    }
  });

  it('marks a failed log read for the caller rather than ending clean', () => {
    // Defect caught: docker refusing the read (the stack down, the daemon
    // gone) ends the run with no line the caller lists, so the report reads
    // clean over an empty listing.
    const r = runWith('nginx-logs', [], { docker: 'echo "Cannot connect to the Docker daemon"; exit 1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${MARK}nginx logs: docker compose logs: exit 1`);
  });

  /** Lines as the application's own logger writes them, at the times given. */
  function loggedLines(lines: Array<[at: string, level: 'debug' | 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>]>): string[] {
    const out: string[] = [];
    const keep = (line: unknown): void => { out.push(String(line)); };
    const log = vi.spyOn(console, 'log').mockImplementation(keep);
    const err = vi.spyOn(console, 'error').mockImplementation(keep);
    vi.useFakeTimers();
    try {
      for (const [at, level, msg, meta] of lines) {
        vi.setSystemTime(new Date(at));
        createLogger('debug')[level](msg, meta);
      }
    } finally {
      vi.useRealTimers();
      log.mockRestore();
      err.mockRestore();
    }
    return out;
  }

  /** A docker that answers `logs` for each named service from its own file. */
  function dockerLogs(services: Record<string, string[]>): string {
    const cases = Object.entries(services).map(([name, lines]) => {
      const file = join(workDir, `${name}.log`);
      writeFileSync(file, lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf-8');
      return `*" logs "*" ${name}") cat ${JSON.stringify(file)} ;;`;
    });
    return `${ALL_UP}\ncase "$*" in ${cases.join(' ')} esac`;
  }

  it('sums up each kind of warning and error once, with its count and first and last time', () => {
    // Defect caught: a warning, which raises no alarm, repeating for days while
    // only somebody reading raw lines could notice; or ordinary lines counted
    // as problems, or two different problems merged into one.
    const r = runWith('log-problems', ['12'], {
      docker: dockerLogs({
        web: loggedLines([
          ['2026-12-20T01:00:00.000Z', 'info', 'server started'],
          ['2026-12-20T03:00:00.000Z', 'warn', 'link "odd" skipped', { memberId: 'member_1' }],
          ['2026-12-20T02:00:00.000Z', 'warn', 'link "odd" skipped', { memberId: 'member_2' }],
          ['2026-12-20T04:00:00.000Z', 'warn', 'link "odd" skipped'],
          ['2026-12-20T05:00:00.000Z', 'error', 'unhandled error', { error: 'level":"warn","msg":"not a kind' }],
        ]),
        worker: loggedLines([['2026-12-20T06:00:00.000Z', 'warn', 'unhandled error']]),
        image: ['node:internal/process: out of memory', '    at somewhere (file.js:1:1)'],
      }),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toMatch(/ logs --no-color --no-log-prefix --since=12h web$/m);
    const rows = r.stdout.split('\n').filter((l) => /^(ERROR|WARN) /.test(l)).map((l) => l.replace(/ {2,}/g, ' ').trim());
    // Errors first, then the most frequent.
    expect(rows).toEqual([
      'ERROR 1 2026-12-20T05:00:00.000Z 2026-12-20T05:00:00.000Z web unhandled error',
      'WARN 3 2026-12-20T02:00:00.000Z 2026-12-20T04:00:00.000Z web link \\"odd\\" skipped',
      'WARN 1 2026-12-20T06:00:00.000Z 2026-12-20T06:00:00.000Z worker unhandled error',
    ]);
    // How far back each log reaches, because a deploy starts it again.
    expect(r.stdout).toMatch(/web: .*2026-12-20T01:00:00\.000Z/);
    // A crash writes plain text, which has no level to count it under.
    expect(r.stdout).toMatch(/image: .*\b2 lines? of other text/);
    expect(r.stdout).not.toContain('member_1');
  });

  it('says plainly when the log holds no warning or error', () => {
    // Defect caught: an empty listing that reads the same as a read that failed.
    const r = runWith('log-problems', [], {
      docker: dockerLogs({ web: loggedLines([['2026-12-20T01:00:00.000Z', 'info', 'server started']]), worker: [], image: [] }),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toMatch(/--since=24h/);
    expect(r.stdout).toMatch(/no warning or error/i);
    expect(r.stdout).toMatch(/worker: .*no lines/);
  });

  it('marks a service whose log could not be read, and still sums up the others', () => {
    // Defect caught: one container that is down hiding what the others logged,
    // or the summary claiming a clean log nobody read.
    const services = dockerLogs({ web: loggedLines([['2026-12-20T01:00:00.000Z', 'error', 'unhandled error']]), image: [] });
    const r = runWith('log-problems', [], {
      docker: `case "$*" in *" worker") echo "no such service: worker"; exit 1 ;; esac\n${services}`,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${MARK}log-problems: docker compose logs worker: no such service: worker`);
    expect(r.stdout).toMatch(/^ERROR .*unhandled error/m);
    expect(r.stdout).not.toMatch(/no warning or error/i);
  });

  it('takes a number of hours from 1 to 720 and refuses anything else before reading', () => {
    // Defect caught: a mistyped window handed to docker, which reads some
    // other window and answers as if it were the one asked for.
    const services = dockerLogs({ web: loggedLines([['2026-12-20T01:00:00.000Z', 'info', 'server started']]) });
    expect(runWith('log-problems', ['720'], { docker: services }).status).toBe(0);
    for (const bad of ['0', '721', '2d', '1;id']) {
      const r = runWith('log-problems', [bad], { docker: 'exit 0' });
      expect(r.status, `hours ${bad} was not refused`).toBe(2);
      expect(r.calls, `hours ${bad} reached docker`).not.toContain(' logs ');
    }
  });

  it('reads the journal of a listed unit only, with tokens withheld', () => {
    // Defect caught: an operator sent to a unit's journal by a hand-typed
    // journalctl during an incident, or a typo reading some other unit's
    // journal and answering confidently about the wrong service.
    const journal = `printf '%s\\n' '${LOG_LINES[0]}'`;
    const ok = runWith('journal', ['footbag-backup.service'], { journalctl: journal });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.calls).toContain('journalctl --no-pager --output=short-iso -u footbag-backup.service -n 100');
    expect(ok.stdout).not.toContain(TOKEN);
    expect(ok.stdout).toContain('/verify/[redacted]');
    // Defect caught: the backup install's report sends the operator to the
    // restore test's journal, which this read then refuses to show.
    const restoreTest = runWith('journal', ['footbag-restore-test.service'], { journalctl: journal });
    expect(restoreTest.status, restoreTest.stderr).toBe(0);
    expect(restoreTest.calls).toContain('-u footbag-restore-test.service -n 100');
    for (const unit of ['cron.service', '', 'footbag-backup']) {
      const r = runWith('journal', unit ? [unit] : [], { journalctl: journal });
      expect(r.status, `unit '${unit}' was not refused`).toBe(2);
      expect(r.calls, `unit '${unit}' reached journalctl`).not.toContain('journalctl');
    }
  });

  it('judges the clock by whether the host reports it synchronized', () => {
    // Defect caught: a host whose clock has drifted (Stripe signatures and
    // sign-in token expiry then fail) reported healthy because a time daemon
    // is installed, or a synchronized host reported as drifting.
    const chronyc = 'echo "Leap status     : Normal"';
    const synced = runWith('clock', [], {
      timedatectl: 'if [[ "$1" == show ]]; then echo yes; else echo "System clock synchronized: yes"; fi',
      chronyc,
      docker: 'date -u',
    });
    expect(synced.status, synced.stderr).toBe(0);
    expect(synced.stderr).not.toContain(MARK);
    expect(synced.calls).toContain('timedatectl show -p NTPSynchronized --value');
    expect(synced.calls).toContain('chronyc tracking');
    const drifted = runWith('clock', [], {
      timedatectl: 'if [[ "$1" == show ]]; then echo no; else echo "System clock synchronized: no"; fi',
      chronyc,
      docker: 'date -u',
    });
    expect(drifted.status).toBe(1);
    expect(drifted.stderr).toContain(`${MARK}clock: the host clock is not synchronized (NTPSynchronized=no)`);
  });

  it('asks the app only for health paths its health router serves', () => {
    // Defect caught: the health read asking a path the app does not route, so
    // a healthy web container reads as failing at the first check of an
    // incident and sends the operator after the wrong fault.
    const router = readFileSync(join(process.cwd(), 'src/routes/healthRoutes.ts'), 'utf-8');
    const served = [...router.matchAll(/healthRouter\.get\('([^']+)'/g)].map((m) => `/health${m[1]}`);
    expect(served.length, 'no route read out of the health router').toBeGreaterThan(0);
    const r = runWith('health', [], { docker: 'echo ok' });
    expect(r.status, r.stderr).toBe(0);
    const asked = [...r.calls.matchAll(/localhost:3000(\/\S*?)(?= |&|'|$)/gm)].map((m) => m[1]);
    expect(asked.length, 'the health read asked nothing').toBeGreaterThan(0);
    for (const p of asked) expect(served, `${p} is not a route the app serves`).toContain(p);
  });

  it('names docker and journal usage in the disk read and leaves no scratch file on the host', () => {
    // Defect caught: disk filling with images, build cache or journal that the
    // disk read never names, so the operator cannot see what to reclaim; or a
    // read leaving its scratch files behind on the host.
    const r = runWith('disk', [], {
      docker: 'echo "Build Cache 12 0 342MB 342MB"',
      journalctl: 'echo "Archived and active journals take up 365.0M in the file system."',
    });
    expect(r.calls).toContain('docker system df');
    expect(r.calls).toContain('journalctl --disk-usage');
    expect(r.stdout).toContain('Build Cache 12 0 342MB 342MB');
    expect(r.stdout).toContain('journals take up 365.0M');
    expect(r.leftBehind, 'scratch files were left behind').toEqual([]);
  });

  it('lists every kind of database copy set aside on the host', () => {
    // Defect caught: a kind of copy missing from the disk read, so the disk it
    // holds is never explained. The live install is a fixed path on the host,
    // so this runs a copy of the script whose live install is a scratch folder.
    const live = join(workDir, 'live');
    const checkout = join(workDir, 'checkout');
    for (const d of [join(live, 'db'), join(checkout, 'scripts/internal'), join(checkout, 'scripts/lib')]) mkdirSync(d, { recursive: true });
    const text = readFileSync(SCRIPT, 'utf-8');
    const fixed = "LIVE_DIR='/srv/footbag'";
    expect(text).toContain(fixed);
    const copy = join(checkout, 'scripts/internal/host-diagnostics-remote.sh');
    writeFileSync(copy, text.replace(fixed, `LIVE_DIR='${live}'`));
    for (const lib of ['closing-report-remote.sh', 'log-redaction-remote.sh']) copyFileSync(join(process.cwd(), 'scripts/lib', lib), join(checkout, 'scripts/lib', lib));
    const copies = ['pre-migration', 'pre-restore', 'pre-restore-wal'].map((k) => `footbag.db.${k}.20261205T120000Z`);
    for (const f of ['footbag.db', ...copies]) writeFileSync(join(live, 'db', f), 'x');
    const r = runWith('disk', [], { docker: 'echo ok', journalctl: 'echo ok' }, copy);
    expect(r.status, r.stderr).toBe(0);
    const listed = r.stdout.slice(r.stdout.indexOf('Set-aside database copies'));
    for (const f of copies) expect(listed).toContain(f);
  });

  /** A docker whose project holds the services named, and whose logs are `lines`. */
  const project = (services: string[], lines: string[] = []) => [
    holding(...services),
    ...lines.map((l) => `printf '%s\\n' '${l}'`),
  ].join('\n');

  it('reports an empty log read as not proved, saying whether the container is there and where the shipped lines are', () => {
    // Defect caught: a failed start takes the containers down, the log read
    // then answers success with nothing in it, and the operator reads a quiet
    // service in the middle of an outage.
    const gone = runWith('web-logs', [], { docker: project(['nginx']) });
    expect(gone.status).toBe(3);
    expect(gone.stdout).toMatch(/NOT PROVED: .*no web container/);
    expect(gone.stdout).toContain('bash scripts/search-logs.sh --target staging --service web');
    const quiet = runWith('worker-logs', [], { docker: project(['worker']) });
    expect(quiet.status).toBe(3);
    expect(quiet.stdout).toMatch(/NOT PROVED: .*no line came back/);
    expect(quiet.stdout).not.toContain('no worker container');
    const image = runWith('image-logs', [], { docker: project(['web']) });
    expect(image.status).toBe(3);
    expect(image.stdout).toMatch(/NOT PROVED: .*no image container/);
    expect(image.stdout).toContain('--service image');
    const read = runWith('web-logs', [], { docker: project(['web'], ['a line']) });
    expect(read.status, read.stderr).toBe(0);
    expect(read.stdout).not.toContain('NOT PROVED');
  });

  it('names a service missing from the read of every log', () => {
    // Defect caught: the worker's container gone, the other services' lines
    // filling the listing, and nothing saying the worker is not in it.
    const r = runWith('all-logs', [], { docker: project(['web', 'nginx', 'image'], ['a line']) });
    expect(r.status).toBe(3);
    expect(r.stdout).toMatch(/NOT PROVED: .*no worker container/);
    expect(r.stdout).not.toMatch(/no (web|nginx|image) container/);
    expect(runWith('all-logs', [], { docker: project(['web', 'nginx', 'image', 'worker'], ['a line']) }).status).toBe(0);
  });

  it('never calls the log clean when it read no line, or when a service had no container', () => {
    // Defect caught: "no warning or error" printed over containers that are
    // gone, which reads as a healthy site during an outage.
    const none = runWith('log-problems', [], { docker: project([]) });
    expect(none.status).toBe(3);
    expect(none.stdout).not.toMatch(/no warning or error/i);
    expect(none.stdout).toMatch(/NOT PROVED/);
    expect(none.stdout).toContain('bash scripts/search-logs.sh --target staging --problems');
    const web = dockerLogs({ web: loggedLines([['2026-12-20T01:00:00.000Z', 'info', 'server started']]) });
    const partial = runWith('log-problems', [], { docker: `${project(['web', 'image'])}\n${web}` });
    expect(partial.status).toBe(3);
    expect(partial.stdout).toMatch(/NOT PROVED: .*no worker container/);
  });

  it('reads Docker and sshd journals, withholding every sudo command line', () => {
    // Defect caught: a host nobody can sign in to, or containers the engine
    // will not start, with the journal that says why refused; or a command
    // somebody ran through sudo, arguments and all, printed to the terminal.
    const lines = [
      '2026-12-08T10:00:00+0000 host sshd[812]: Connection closed by 203.0.113.5 port 4022',
      '2026-12-08T10:00:01+0000 host sudo[815]:  footbag : TTY=pts/0 ; PWD=/ ; USER=root ; COMMAND=/bin/fixture --secret-arg',
    ];
    const journal = lines.map((l) => `printf '%s\\n' '${l}'`).join('\n');
    for (const unit of ['docker.service', 'sshd.service']) {
      const r = runWith('journal', [unit], { journalctl: journal });
      expect(r.status, r.stderr).toBe(0);
      expect(r.calls).toContain(`-u ${unit} -n 100`);
      expect(r.stdout).toContain('Connection closed by');
      expect(r.stdout + r.stderr).not.toContain('secret-arg');
      expect(r.stdout).toMatch(/1 sudo line withheld/);
    }
  });

  // Captured 2026-12-23 from a workstation's kernel journal, a container killed
  // at its 32 MB limit; the container id and paths are shortened.
  const OOM = [
    '2026-12-23T11:02:39+1300 host kernel: docker0: port 1(veth11bc669) entered blocking state',
    '2026-12-23T11:02:39+1300 host kernel: tail invoked oom-killer: gfp_mask=0x100cca(GFP_HIGHUSER_MOVABLE), order=0, oom_score_adj=0',
    '2026-12-23T11:02:39+1300 host kernel: oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=docker-c1d6.scope,mems_allowed=0,task=tail,pid=15622,uid=0',
    '2026-12-23T11:02:39+1300 host kernel: Memory cgroup out of memory: Killed process 15622 (tail) total-vm:33860kB, anon-rss:32000kB, file-rss:0kB, shmem-rss:0kB, UID:0 pgtables:112kB oom_score_adj:0',
  ];
  const printed = (lines: string[]) => lines.map((l) => `printf '%s\\n' '${l}'`).join('\n');

  it('lists the out-of-memory kills the kernel recorded, and tells none from no record', () => {
    // Defect caught: a container that keeps dying with no line of its own,
    // because the kernel killed it, and nothing the operator can run says so;
    // or an empty kernel journal read as a host that never ran out of memory.
    const killed = runWith('oom-kills', [], { journalctl: printed(OOM) });
    expect(killed.status, killed.stderr).toBe(0);
    expect(killed.calls).toContain('_TRANSPORT=kernel');
    expect(killed.stdout).toContain('Killed process 15622 (tail)');
    expect(killed.stdout).not.toContain('blocking state');
    const clean = runWith('oom-kills', [], { journalctl: printed(OOM.slice(0, 1)) });
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toMatch(/No out-of-memory kill.*2026-12-23T11:02:39/);
    const empty = runWith('oom-kills', [], { journalctl: 'echo "-- No entries --"' });
    expect(empty.status).toBe(3);
    expect(empty.stdout).toMatch(/NOT PROVED/);
  });

  it('lists the last starts, stops and failures of the site service, counted after filtering', () => {
    // Defect caught: a deploy that finished, or failed to start, missing from
    // the history (a oneshot service never logs "Started"), or the newest
    // starts lost because compose's own output filled the lines read.
    // The systemd lines are a oneshot unit's, captured 2026-12-23 from a
    // workstation journal, with the unit name and description replaced.
    const systemd = [
      '2026-12-21T00:00:12+1300 host systemd[1]: Starting Footbag Platform (Docker Compose)...',
      '2026-12-21T00:00:12+1300 host systemd[1]: Finished Footbag Platform (Docker Compose).',
      '2026-12-22T00:00:24+1300 host systemd[1]: footbag.service: Main process exited, code=exited, status=1/FAILURE',
      "2026-12-22T00:00:25+1300 host systemd[1]: footbag.service: Failed with result 'exit-code'.",
      '2026-12-22T00:00:26+1300 host systemd[1]: Failed to start Footbag Platform (Docker Compose).',
    ];
    const compose = Array.from({ length: 40 }, () => '2026-12-22T00:00:27+1300 host docker[99]:  Container docker-web-1  Started');
    writeFileSync(join(workDir, 'journal.txt'), `${[...systemd, ...compose].join('\n')}\n`);
    // Answers as journalctl does: the last n lines when asked for n.
    const journalctl = [
      'n=100000; while [[ $# -gt 0 ]]; do [[ "$1" == -n ]] && n="$2"; shift; done',
      `tail -n "$n" ${JSON.stringify(join(workDir, 'journal.txt'))}`,
    ].join('\n');
    const all = runWith('deploy-history', [], { journalctl });
    expect(all.status, all.stderr).toBe(0);
    for (const l of [1, 2, 3, 4]) expect(all.stdout).toContain(systemd[l]);
    expect(all.stdout).not.toContain('docker[99]');
    const last = runWith('deploy-history', ['2'], { journalctl });
    expect(last.stdout.split('\n').filter((l) => l.includes('systemd[1]'))).toEqual(systemd.slice(3));
    expect(runWith('deploy-history', ['x'], { journalctl }).status).toBe(2);
  });

  /** `sudo` answers the script's read of PUBLIC_BASE_URL and of the environment. */
  const envRead = 'if [[ "$1" == awk ]]; then case "$*" in *PUBLIC_BASE_URL*) echo https://www.example.org ;; *) echo staging ;; esac; exit 0; fi\nexec "$@"';

  it('probes a health path the app serves through the public address', () => {
    // Defect caught: the outside probe asking a path the app answers 404, so a
    // healthy site reads as down from CloudFront.
    const router = readFileSync(join(process.cwd(), 'src/routes/healthRoutes.ts'), 'utf-8');
    const served = [...router.matchAll(/healthRouter\.get\('([^']+)'/g)].map((m) => `/health${m[1]}`);
    const r = runWith('origin-probe', [], { sudo: envRead, curl: 'echo ok' });
    expect(r.status, r.stderr).toBe(0);
    const asked = /https:\/\/www\.example\.org(\/\S*)/.exec(r.calls)?.[1];
    expect(asked).toBe('/health/ready');
    expect(served).toContain(asked);
  });

  it('fails a name with no A record, and only notes a missing AAAA', () => {
    // Defect caught: a deleted DNS record, which dig answers with nothing and
    // exit 0, passing the check while no visitor can reach the site.
    const dig = (a: string, aaaa: string) => `case "$*" in *" AAAA") printf '%s' '${aaaa}' ;; *) printf '%s' '${a}' ;; esac`;
    const missing = runWith('dns-check', [], { sudo: envRead, dig: dig('', '') });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`${MARK}dns-check: www.example.org has no A record`);
    // A name that only points on to another name reaches no address either.
    expect(runWith('dns-check', [], { sudo: envRead, dig: dig('d1.example.net.\n', '') }).status).toBe(1);
    const v4 = runWith('dns-check', [], { sudo: envRead, dig: dig('203.0.113.7\n', '') });
    expect(v4.status, v4.stderr).toBe(0);
    expect(v4.stdout).toMatch(/no AAAA record/);
    const both = runWith('dns-check', [], { sudo: envRead, dig: dig('203.0.113.7\n', '2001:db8::1\n') });
    expect(both.status, both.stderr).toBe(0);
    expect(both.stdout).not.toMatch(/no AAAA record/);
  });

  it('asks each container whether memory killed it, how often it restarted and its health', () => {
    // Defect caught: a container the kernel killed for memory, or one
    // restarting every minute, listed as plainly running.
    const r = runWith('containers', [], { docker: 'if [[ "$*" == *" ps -a -q" ]]; then echo aaa111; fi' });
    expect(r.status, r.stderr).toBe(0);
    const inspect = r.calls.split('\n').find((l) => l.startsWith('docker inspect'));
    expect(inspect).toContain('{{.State.OOMKilled}}');
    expect(inspect).toContain('{{.RestartCount}}');
    // A container with no healthcheck has no Health to read, and asking for its
    // status outright would end the whole listing in an error.
    expect(inspect).toContain('{{if .State.Health}}{{.State.Health.Status}}');
  });
});

describe('media-jobs lists the video uploads that failed or are stuck', () => {
  it('names each failed or stuck job with its stored error, and no one finished, running or unnamed', () => {
    // Defect caught: an upload stuck since the worker died, or refused by the
    // encoder, that nothing but hand-typed SQL shows; a job still running
    // reported stuck; or the uploader's name leaving the host.
    const { path } = stubTools();
    const dbPath = join(workDir, 'jobs.db');
    const db = createTestDb(dbPath);
    const admin = insertMember(db, { display_name: 'Fixture Uploader' });
    const job = (id: string, state: 'pending_upload' | 'pending_transcode' | 'processing' | 'succeeded' | 'failed', set: Record<string, string | null> = {}, at = isoHoursAgo(3)) => {
      insertMediaJob(db, { id, admin_member_id: admin, state, created_at: at });
      for (const [col, value] of Object.entries(set)) db.prepare(`UPDATE media_jobs SET ${col} = ? WHERE id = ?`).run(value, id);
    };
    job('mj-failed', 'failed', { last_error: 'encoder refused the file', caption: 'Fixture caption' });
    job('mj-expired', 'processing', { lease_expires_at: isoHoursAgo(2) });
    job('mj-running', 'processing', { lease_expires_at: isoDaysFromNow(1) });
    job('mj-waiting', 'pending_transcode');
    job('mj-queued', 'pending_transcode', {}, isoHoursAgo(0));
    job('mj-done', 'succeeded');
    db.close();
    writeFileSync(join(workDir, 'bin', 'docker'), [
      '#!/usr/bin/env bash',
      `[[ "$*" == *"exec -T web node" ]] || exit 0`,
      `sed "s#/app/db/footbag.db#${dbPath}#" | NODE_PATH=${JSON.stringify(join(process.cwd(), 'node_modules'))} exec ${JSON.stringify(process.execPath)}`,
      '',
    ].join('\n'));
    chmodSync(join(workDir, 'bin', 'docker'), 0o755);
    const r = spawnSync('bash', [SCRIPT, 'media-jobs'], {
      encoding: 'utf-8', env: { ...process.env, PATH: path, HOME: workDir }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^FAILED mj-failed .*encoder refused the file/m);
    expect(r.stdout).toMatch(/^STUCK {2}mj-expired processing/m);
    expect(r.stdout).toMatch(/^STUCK {2}mj-waiting pending_transcode/m);
    for (const id of ['mj-running', 'mj-queued', 'mj-done']) expect(r.stdout).not.toContain(id);
    for (const personal of ['Fixture', admin]) expect(r.stdout + r.stderr).not.toContain(personal);
  });
});
