/**
 * Drives one of the runtime pause levers (payments, outbound mail, bulk send)
 * end to end without a host.
 *
 * Each lever reaches a deployed host over ssh and pipes one stream into
 * `sudo -k -S -p "" bash`: the sudo password, the values the root-side body
 * needs, then the body. The stand-in client here, put in through the shared
 * library's named seam, records that stream, drops its first line exactly as
 * sudo would, and runs the rest in bash against a temporary database built from
 * the real schema. So the switch the lever reports is read back from a real
 * write, and the cases can see what crossed the wire.
 *
 * The same stand-in answers the two other things the library asks a client:
 * the alias resolution (`-G`), with the account that selects the credential
 * file, and the host's identity, from the shared host-identity answer. It sits
 * at the front of PATH as well, visibly, because the alias resolution runs the
 * client by name.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import BetterSqlite3 from 'better-sqlite3';

import { SPAWN_GUARD } from './spawnGuard';
import { hostIdentityAnswer } from './hostIdentityStub';
import { requireToolInCI } from './toolAvailability';
import { insertSystemConfig } from './factories';
import { LOCK_HOLDER, whileHostLockHeld } from './hostLock';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCHEMA = path.join(REPO_ROOT, 'database', 'schema.sql');

/** The password line the operator's credential file supplies. */
export const STUB_SUDO_PASSWORD = 'stub-sudo-password';

export interface LeverRun {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Every line the lever piped into the remote session, or null if none was opened. */
  stream: string[] | null;
}

export interface LeverHarness {
  /**
   * Runs the script against the case database, named through the script's
   * announced seam (FOOTBAG_HOST_DB_FILE). The arguments are passed exactly as
   * given.
   */
  run(args: string[], opts?: { recordedEnv?: string; stdin?: string }): LeverRun;
  /** The value the application reads for the lever's switch, from the case's database. */
  effective(): string;
  /** The case's host database, for a suite that seeds state the script then reads. */
  hostDbPath(): string;
  /** The stand-in host's database operation lock. */
  lockFile(): string;
  /** A fresh database for the next case. */
  reset(): void;
  dispose(): void;
}

/** Build the template database once; each case copies it. */
function buildTemplate(file: string) {
  const db = new BetterSqlite3(file);
  // Throwaway fixture: no durability needed, and per-statement flushes over the
  // whole schema cost seconds.
  db.pragma('synchronous = OFF');
  db.exec(fs.readFileSync(SCHEMA, 'utf8'));
  db.close();
}

export function pauseLeverHarness(scratch: string, script: string, configKey: string): LeverHarness {
  const template = path.join(scratch, 'template.db');
  buildTemplate(template);
  const dbFile = path.join(scratch, 'footbag.db');
  const home = path.join(scratch, 'home');
  const bin = path.join(scratch, 'bin');
  const pin = path.join(scratch, 'known_hosts');
  const streamFile = path.join(scratch, 'stream.txt');
  fs.mkdirSync(path.join(home, 'AWS'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(pin, '[203.0.113.10]:22 ssh-ed25519 AAAA\n');
  // The staging credential file the shared rule selects for the shared account.
  // The password itself arrives on stdin; the file only has to exist with a
  // safe mode. Production's password is typed, never filed, so none is written
  // for it.
  fs.writeFileSync(path.join(home, 'AWS', 'AWS_OPERATOR.txt'), `${STUB_SUDO_PASSWORD}\n`, { mode: 0o600 });

  function writeClient(recordedEnv?: string) {
    fs.writeFileSync(
      path.join(bin, 'ssh'),
      [
        '#!/usr/bin/env bash',
        hostIdentityAnswer(recordedEnv),
        'for a in "$@"; do',
        '  if [[ "$a" == "-G" ]]; then',
        '    echo "hostname 203.0.113.10"',
        '    echo "user footbag"',
        '    exit 0',
        '  fi',
        'done',
        `cat > ${JSON.stringify(streamFile)}`,
        // sudo -S consumes exactly the first line; bash runs everything after it.
        `tail -n +2 ${JSON.stringify(streamFile)} | bash`,
      ].join('\n'),
      { mode: 0o755 },
    );
  }

  const harness: LeverHarness = {
    run(args, opts = {}) {
      writeClient(opts.recordedEnv);
      fs.rmSync(streamFile, { force: true });
      const res = spawnSync('bash', [script, ...args], {
        cwd: REPO_ROOT,
        input: opts.stdin ?? `${STUB_SUDO_PASSWORD}\n`,
        encoding: 'utf-8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          FOOTBAG_HOST_SSH_BIN: path.join(bin, 'ssh'),
          FOOTBAG_KNOWN_HOSTS: pin,
          FOOTBAG_HOST_DB_FILE: dbFile,
          // A body that takes the host's database lock takes it here, not in /run.
          HOST_DB_LOCK_FILE: path.join(scratch, 'db-operation.lock'),
          HOME: home,
        },
        ...SPAWN_GUARD,
      });
      const stream = fs.existsSync(streamFile) ? fs.readFileSync(streamFile, 'utf8').split('\n') : null;
      return { status: res.status, stdout: res.stdout, stderr: res.stderr, stream };
    },
    effective() {
      const db = new BetterSqlite3(dbFile, { readonly: true });
      try {
        return (db.prepare('SELECT value_json FROM system_config_current WHERE config_key = ?')
          .get(configKey) as { value_json: string }).value_json;
      } finally {
        db.close();
      }
    },
    hostDbPath() {
      return dbFile;
    },
    lockFile() {
      return path.join(scratch, 'db-operation.lock');
    },
    reset() {
      fs.copyFileSync(template, dbFile);
    },
    dispose() {
      fs.rmSync(scratch, { recursive: true, force: true });
    },
  };
  harness.reset();
  return harness;
}

export interface PauseLeverSpec {
  /** Repository-relative path of the lever. */
  script: string;
  /** The runtime switch it writes. */
  configKey: string;
  /** The line the lever prints when the switch reads paused, for staging. */
  pausedLine: string;
  /** The line it prints when the switch reads clear, for staging. */
  clearLine: string;
  /** Wording the clear state must never use, because it would describe the opposite. */
  clearMustNotSay?: RegExp[];
  /** Label for the scratch directory. */
  label: string;
}

/**
 * The case set every lever answers to. Each lever is its own copy of the same
 * shape, so each is driven separately: a guard deleted from one copy is not
 * caught by another copy's suite.
 */
export function describePauseLever(spec: PauseLeverSpec, makeScratch: (label: string) => string) {
  // The root-side body runs the sqlite3 CLI, as it does on a host.
  const sqlite = requireToolInCI('sqlite3', '-version');
  describe.skipIf(!sqlite)(`${spec.script}, driven through a stand-in host`, () => {
    let h: LeverHarness;
    beforeAll(() => {
      h = pauseLeverHarness(makeScratch(spec.label), spec.script, spec.configKey);
    });
    beforeEach(() => h.reset());
    afterAll(() => h.dispose());

    it('refuses to pause or resume without a reason, before reaching the host', () => {
      // The reason is the only record of why the switch moved; an incident is
      // exactly when nobody remembers.
      for (const action of ['--pause', '--resume']) {
        const res = h.run(['--target', 'staging', action, '--yes']);
        expect(res.status, action).toBe(2);
        expect(res.stderr, action).toContain('--reason is required');
        expect(res.stream, `${action}: nothing may cross the wire`).toBeNull();
      }
      expect(h.effective()).toBe('0');
    });

    it('refuses a target it does not know', () => {
      const res = h.run(['--target', 'prod', '--pause', '--reason', 'r', '--yes']);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("--target must be production or staging (got 'prod')");
      expect(res.stream).toBeNull();
    });

    it('refuses a run that names no action, as a usage error', () => {
      // Defect caught: a run missing its action reported as a failed run
      // (exit 1) rather than a refused invocation (exit 2), so a caller
      // branching on the status mistakes a mistyped command for a host fault.
      const res = h.run(['--target', 'staging', '--reason', 'r', '--yes']);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('one of --status, --pause or --resume is required');
      expect(res.stream).toBeNull();
    });

    it('names the problem when --target is given no value', () => {
      // A run that exits with no message leaves the operator guessing whether the
      // switch moved.
      const res = h.run(['--pause', '--reason', 'r', '--yes', '--target']);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('--target requires an environment name');
      expect(res.stream).toBeNull();
    });

    it('names the problem when --reason or --actor is given no value', () => {
      // Defect caught: a trailing flag with no value dies on a bare shift with
      // no message, mid-incident, leaving the operator unsure what happened.
      for (const flag of ['--reason', '--actor']) {
        const res = h.run(['--target', 'staging', '--pause', '--yes', flag]);
        expect(res.status, flag).toBe(2);
        expect(res.stderr, flag).toContain(`${flag} requires a value`);
        expect(res.stream, flag).toBeNull();
      }
      expect(h.effective()).toBe('0');
    });

    it('refuses --yes on production for a pause and a resume, before reaching the host', () => {
      // Defect caught: an unattended run, with no one at a terminal, writing a
      // production switch. The staging cases below show --yes still carries a
      // staging change.
      for (const action of ['--pause', '--resume']) {
        const res = h.run(['--target', 'production', action, '--reason', 'r', '--yes']);
        expect(res.status, action).toBe(2);
        expect(res.stderr, action).toContain('--yes does not carry a production change');
        expect(res.stream, `${action}: nothing may cross the wire`).toBeNull();
      }
      expect(h.effective()).toBe('0');
    });

    it('takes no flag that points the write at another database file', () => {
      // Defect caught: a command-line override of the production database path,
      // which no operator needs and which no run announces.
      const res = h.run(['--target', 'staging', '--status', '--db-file', '/tmp/elsewhere.db']);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("unknown argument '--db-file'");
      expect(res.stream).toBeNull();
    });

    it('refuses a host that records another environment, and writes nothing', () => {
      // The alias resolved, but the host on the other end says it is production.
      // Flipping a switch there in the belief it was staging is the failure.
      const res = h.run(['--target', 'staging', '--pause', '--reason', 'r', '--yes'], { recordedEnv: 'production' });
      expect(res.status).not.toBe(0);
      expect(res.stream).toBeNull();
      expect(h.effective()).toBe('0');
    });

    it('with no terminal and no --yes, is not confirmed and sends nothing', () => {
      const res = h.run(['--target', 'staging', '--pause', '--reason', 'incident']);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('no terminal to confirm on');
      expect(res.stderr).toContain('not confirmed; nothing was changed');
      expect(res.stream).toBeNull();
      expect(h.effective()).toBe('0');
    });

    it('pauses with --yes: the switch the application reads moves, and the lever reports it', () => {
      // Two lines of stdin: only the first is the password, and nothing after it
      // may be forwarded into a root shell on the host.
      const res = h.run(['--target', 'staging', '--pause', '--reason', 'wrong list', '--yes'], {
        stdin: `${STUB_SUDO_PASSWORD}\necho second-line-of-the-credential-file\n`,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(h.effective()).toBe('1');
      expect(res.stdout).toContain(spec.pausedLine);
      expect(res.stream![0]).toBe(STUB_SUDO_PASSWORD);
      expect(res.stream!.join('\n')).not.toContain('second-line-of-the-credential-file');
      expect(res.stream!.slice(1).join('\n')).not.toContain(STUB_SUDO_PASSWORD);
      expect(res.stderr).toContain('NOTE: using a stand-in for the ssh client');
      // A run against a stand-in database says so, or it reads as a real write.
      expect(res.stderr).toContain('NOTE: using a stand-in database file (FOOTBAG_HOST_DB_FILE)');
    });

    it('still pauses while a restore or a deploy holds the host, and warns the pause may be lost', async () => {
      // Defect caught: the emergency stop refused because something else is
      // running; or written, without a word, into a database that operation is
      // about to replace, so sending or charging starts again unnoticed.
      await whileHostLockHeld(h.lockFile(), () => {
        const res = h.run(['--target', 'staging', '--pause', '--reason', 'stop', '--yes']);
        expect(res.status, res.stderr).toBe(0);
        expect(h.effective()).toBe('1');
        expect(res.stdout).toContain(spec.pausedLine);
        expect(res.stderr).toContain(`WARNING: ${LOCK_HOLDER} is running on this host`);
        expect(res.stderr).toContain('--status');

        // Already paused is no safer: the row is in the same database.
        const again = h.run(['--target', 'staging', '--pause', '--reason', 'stop', '--yes']);
        expect(again.status, again.stderr).toBe(0);
        expect(again.stderr).toContain(`WARNING: ${LOCK_HOLDER} is running on this host`);
      });
      const free = h.run(['--target', 'staging', '--resume', '--reason', 'fixed', '--yes']);
      expect(free.status, free.stderr).toBe(0);
      expect(free.stderr).not.toContain('WARNING');
    });

    it('holds the host while it writes, so no restore can start under the write', () => {
      // Defect caught: a lock tried and let go before the row is written, so a
      // restore starting in between replaces the database with no warning.
      const bin = path.join(path.dirname(h.lockFile()), 'bin');
      const probe = path.join(bin, 'sqlite3');
      const seen = path.join(path.dirname(h.lockFile()), 'lock-seen');
      const real = spawnSync('bash', ['-c', 'command -v sqlite3'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim();
      fs.writeFileSync(probe, [
        '#!/usr/bin/env bash',
        // Given its SQL as an argument it reads no stdin, which is the stream
        // still carrying the rest of the body.
        `(( $# >= 2 )) && exec ${real} "$@"`,
        'input="$(cat)"',
        `[[ "$input" == *"INSERT INTO system_config"* ]] && { flock -n ${JSON.stringify(h.lockFile())} true && echo free > ${JSON.stringify(seen)} || echo held > ${JSON.stringify(seen)}; }`,
        `exec ${real} "$@" <<<"$input"`,
      ].join('\n'), { mode: 0o755 });
      try {
        const res = h.run(['--target', 'staging', '--pause', '--reason', 'stop', '--yes']);
        expect(res.status, res.stderr).toBe(0);
        expect(fs.readFileSync(seen, 'utf8').trim()).toBe('held');
      } finally {
        fs.rmSync(probe);
      }
    });

    it('resumes with --yes, and reports the switch clear', () => {
      expect(h.run(['--target', 'staging', '--pause', '--reason', 'stop', '--yes']).status).toBe(0);
      const res = h.run(['--target', 'staging', '--resume', '--reason', 'fixed', '--yes']);
      expect(res.status, res.stderr).toBe(0);
      expect(h.effective()).toBe('0');
      expect(res.stdout).toContain(spec.clearLine);
    });

    it('reports each state from the host on --status, and writes nothing', () => {
      // The report is read back from the database, not echoed from the request.
      const clear = h.run(['--target', 'staging', '--status']);
      expect(clear.status, clear.stderr).toBe(0);
      expect(clear.stdout).toContain(spec.clearLine);
      for (const wrong of spec.clearMustNotSay ?? []) expect(clear.stdout).not.toMatch(wrong);

      expect(h.run(['--target', 'staging', '--pause', '--reason', 'stop', '--yes']).status).toBe(0);
      const paused = h.run(['--target', 'staging', '--status']);
      expect(paused.status, paused.stderr).toBe(0);
      expect(paused.stdout).toContain(spec.pausedLine);
      expect(paused.stdout).not.toContain(spec.clearLine);
      expect(h.effective()).toBe('1');
    });

    it('reports a stored value that is neither paused nor clear as unexpected, and fails', () => {
      // Defect caught: any value other than 1 reported as the clear state, so a
      // switch row written wrong by hand or by a future writer reads to the
      // operator as "not refusing anything" with the run exiting 0.
      const db = new BetterSqlite3(h.hostDbPath());
      try {
        insertSystemConfig(db, { config_key: spec.configKey, value_json: '2', reason_text: 'malformed row' });
      } finally {
        db.close();
      }
      const res = h.run(['--target', 'staging', '--status']);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("unexpected value '2'");
      expect(res.stdout).not.toContain(spec.clearLine);
      expect(res.stdout).not.toContain(spec.pausedLine);
    });
  });
}
