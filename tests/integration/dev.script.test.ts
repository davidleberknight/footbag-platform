/**
 * scripts/dev.sh: what the local dev stack prints is also kept in a file.
 *
 * The launcher runs from a scratch tree with a stand-in npm, so no real server
 * starts and no port is used. Each stand-in announces itself on both output
 * streams, waits to be stopped, and says so when it is. The launcher leads its
 * own process group and the interrupt goes to the whole group, as Ctrl+C in a
 * terminal does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts', 'dev.sh');
const CHILDREN = ['dev', 'dev:image', 'dev:worker'];

let scratch: string;
let logs: string;
let pids: string;

beforeEach(() => {
  scratch = createScratchDir('dev-stack');
  logs = join(scratch, 'logs');
  pids = join(scratch, 'pids');
  mkdirSync(join(scratch, 'scripts'));
  mkdirSync(join(scratch, 'bin'));
  mkdirSync(pids);
  copyFileSync(SCRIPT, join(scratch, 'scripts', 'dev.sh'));
  const npm = join(scratch, 'bin', 'npm');
  writeFileSync(npm, [
    '#!/usr/bin/env bash',
    'trap \'echo "stopped $2"; exit 0\' TERM',
    'echo "$$" > "$STUB_PIDS/${2//:/-}"',
    'echo "error from $2" >&2',
    'echo "ready $2"',
    'tail -f /dev/null &',
    'wait $!',
    '',
  ].join('\n'));
  chmodSync(npm, 0o755);
});

afterEach(() => {
  // A launcher that failed to stop its children must not leave them behind.
  for (const name of readdirSync(pids)) {
    const pid = Number(readFileSync(join(pids, name), 'utf8'));
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  removeScratch(scratch);
});

/** Starts the stack, interrupts it once every child is up, and returns the terminal text. */
async function runAndInterrupt(): Promise<string> {
  const child = spawn('bash', [join(scratch, 'scripts', 'dev.sh')], {
    detached: true,
    env: { ...process.env, PATH: `${join(scratch, 'bin')}:${process.env.PATH ?? ''}`, STUB_PIDS: pids },
  });
  let terminal = '';
  // `close` comes only when nothing holds the output open, so a child that
  // outlives the interrupt keeps this waiting and fails the case.
  const closed = new Promise<void>((resolve) => { child.on('close', () => resolve()); });
  await new Promise<void>((resolve) => {
    child.stdout.on('data', (chunk) => {
      terminal += String(chunk);
      if (CHILDREN.every((name) => terminal.includes(`ready ${name}\n`)) && terminal.includes('stop ')) resolve();
    });
    child.stderr.on('data', (chunk) => { terminal += String(chunk); });
  });
  process.kill(-child.pid!, 'SIGINT');
  await closed;
  return terminal;
}

describe('dev stack log file', () => {
  it('holds everything the terminal showed, errors and shutdown lines included, and names itself', async () => {
    const terminal = await runAndInterrupt();

    const files = existsSync(logs) ? readdirSync(logs) : [];
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^dev-\d{8}T\d{6}Z\.log$/);
    const logged = readFileSync(join(logs, files[0]), 'utf8');
    expect(logged).toBe(terminal);
    for (const name of CHILDREN) {
      expect(logged).toContain(`error from ${name}\n`);
      expect(logged).toContain(`stopped ${name}\n`);
    }
    expect(terminal).toContain(`logs/${files[0]}`);
  });

  it('clears its own logs after two weeks and leaves newer ones and other files alone', async () => {
    mkdirSync(logs);
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    for (const [name, days] of [['dev-old.log', 20], ['dev-recent.log', 10], ['deploy-old.log', 20]] as const) {
      writeFileSync(join(logs, name), 'kept\n');
      utimesSync(join(logs, name), daysAgo(days), daysAgo(days));
    }

    await runAndInterrupt();

    expect(existsSync(join(logs, 'dev-old.log'))).toBe(false);
    expect(existsSync(join(logs, 'dev-recent.log'))).toBe(true);
    expect(existsSync(join(logs, 'deploy-old.log'))).toBe(true);
  });
});
