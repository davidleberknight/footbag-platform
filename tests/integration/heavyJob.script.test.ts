/**
 * The machine-wide slot for memory-heavy jobs: one runs at a time, a dead job
 * frees the slot, a nested job never waits for its own parent, and a runner or a
 * machine without the lock tool just runs the command.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { requireToolInCI } from '../fixtures/toolAvailability';

const SCRIPT = resolve(__dirname, '../../scripts/lib/heavy-job.sh');
const haveFlock = requireToolInCI('flock', '--version');

let dir: string;
let lockSeq = 0;
beforeAll(() => { dir = createScratchDir('heavy-job'); });
afterAll(() => removeScratch(dir));

/** This suite itself runs inside a slot, so each case starts from a clean one: an
 *  undefined value is left out of the job's environment. No lock means the script's own. */
function slotEnv(lock: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    CI: undefined, FOOTBAG_HEAVY_JOB_HELD: undefined, FOOTBAG_HEAVY_JOB_SMALL_MB: undefined,
    FOOTBAG_HEAVY_JOB_LOCK: lock || undefined, ...extra,
  };
}

/** Says how much memory is free, in place of the machine's own figure, so no case
 *  depends on what else is running. */
let memSeq = 0;
function memory(mb: number): { file: string; set: (mb: number) => void } {
  const file = join(dir, `meminfo-${memSeq++}`);
  const set = (free: number) => writeFileSync(file, `MemTotal:       99999999 kB\nMemAvailable:   ${free * 1024} kB\n`);
  set(mb);
  return { file, set };
}
const small = (needs: number, free: string) => ({ FOOTBAG_HEAVY_JOB_SMALL_MB: String(needs), FOOTBAG_HEAVY_JOB_MEMINFO: free });
const newLock = () => join(dir, `lock-${lockSeq++}`);

function run(lock: string, args: string[], extra: Record<string, string> = {}) {
  return spawnSync('/bin/bash', [SCRIPT, ...args], { env: { ...process.env, ...slotEnv(lock, extra) }, encoding: 'utf8', ...SPAWN_GUARD });
}

/** Runs a job that is expected never to get the slot, and gives up on it. */
function runBlocked(lock: string, extra: Record<string, string> = {}) {
  return spawnSync('timeout', ['2', 'bash', SCRIPT, 'echo', 'overlapped'], {
    env: { ...process.env, ...slotEnv(lock, extra) }, encoding: 'utf8', ...SPAWN_GUARD,
  });
}

function start(lock: string, body: string, extra: Record<string, string> = {}): { child: ChildProcess; printed: (text: string) => Promise<void>; ended: Promise<number | null> } {
  const child = spawn('bash', [SCRIPT, 'bash', '-c', body], { env: { ...process.env, ...slotEnv(lock, extra) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  const waiters: Array<{ text: string; done: () => void }> = [];
  const take = (chunk: Buffer) => {
    output += chunk.toString();
    for (const w of waiters) if (output.includes(w.text)) w.done();
  };
  child.stdout!.on('data', take);
  child.stderr!.on('data', take);
  return {
    child,
    printed: (text) => new Promise((done) => {
      if (output.includes(text)) done();
      else waiters.push({ text, done });
    }),
    ended: new Promise((done) => child.on('close', (code) => done(code))),
  };
}

describe('without the lock tool', () => {
  // Defect caught: a machine without flock can no longer build at all.
  it('runs the command', () => {
    const bin = createScratchDir('heavy-job-bin');
    writeFileSync(join(bin, 'job'), '#!/bin/sh\necho ran\n', { mode: 0o755 });
    const res = run(newLock(), ['job'], { PATH: bin });
    removeScratch(bin);
    expect(res.stdout.trim()).toBe('ran');
  });
});

describe.skipIf(!haveFlock)('the heavy-job slot', () => {
  // Defect caught: two sessions' heavy jobs overlap and exhaust the memory.
  it('holds a second job back until the first has ended', async () => {
    const lock = newLock();
    const marker = join(dir, 'first-ended');
    const first = start(lock, `echo first-running; read -r _; echo done > '${marker}'`);
    await first.printed('first-running');
    const blocked = runBlocked(lock);
    expect(blocked.stdout).toBe('');
    expect(blocked.status).toBe(124);
    const second = start(lock, `[ -f '${marker}' ] && echo after-first || echo overlapped`);
    await second.printed('waiting for the machine');
    first.child.stdin!.write('go\n');
    await Promise.race([second.printed('after-first'), second.printed('overlapped')]);
    expect(await first.ended).toBe(0);
    expect(await second.ended).toBe(0);
    expect(existsSync(marker)).toBe(true);
    await second.printed('after-first');
  });

  // Defect caught: a job killed for memory blocks every later job on the machine.
  it('frees the slot when the running job is killed outright', async () => {
    const lock = newLock();
    const first = start(lock, 'echo "job $$"; exec cat >/dev/null');
    await first.printed('job ');
    const holder = Number(/^pid (\d+)/.exec(readFileSync(lock, 'utf8'))![1]);
    process.kill(holder, 'SIGKILL');
    first.child.stdin!.destroy();
    await first.ended;
    expect(run(lock, ['echo', 'ran']).stdout.trim()).toBe('ran');
  });

  // Defect caught: a session that ends leaves its job running, still holding the
  // memory and the slot.
  it('ends the job with the process group that started it', async () => {
    const lock = newLock();
    const child = spawn('bash', [SCRIPT, 'bash', '-c', 'echo running; exec cat'], {
      env: { ...process.env, ...slotEnv(lock) }, stdio: ['pipe', 'pipe', 'inherit'], detached: true,
    });
    await new Promise((done) => child.stdout.once('data', done));
    process.kill(-child.pid!, 'SIGKILL');
    expect(run(lock, ['echo', 'ran']).stdout.trim()).toBe('ran');
  });

  // Defect caught: sessions with different temporary folders each queue on a lock
  // of their own, so their jobs overlap.
  it('keeps its lock out of the session\'s own temporary folder', () => {
    const own = createScratchDir('heavy-job-tmpdir');
    // The machine's real slot is held by this very run, so the job never starts.
    spawnSync('timeout', ['2', 'bash', SCRIPT, 'true'], { env: { ...process.env, ...slotEnv('', { TMPDIR: own }) }, ...SPAWN_GUARD });
    const left = readdirSync(own);
    removeScratch(own);
    expect(left).toEqual([]);
  });

  // Defect caught: a gate that runs a build inside itself waits for ever.
  it('runs a nested job inside its parent\'s slot', () => {
    const res = run(newLock(), ['bash', SCRIPT, 'echo', 'nested']);
    expect(res.stdout.trim()).toBe('nested');
    expect(res.stderr).not.toContain('waiting');
  });

  // Defect caught: a failed build or test run is reported as passed.
  it('returns the job\'s own exit status', () => {
    expect(run(newLock(), ['bash', '-c', 'exit 7']).status).toBe(7);
  });

  // Defect caught: a hung job holds the machine's only slot for good.
  it('ends a job at the time limit and lets the next one run', () => {
    const lock = newLock();
    // The hung part is a child of the job, and it keeps no pipe of this test open.
    const hung = run(lock, ['bash', '-c', 'tail -f /dev/null >/dev/null 2>&1; true'], { FOOTBAG_HEAVY_JOB_LIMIT: '1' });
    expect(hung.stderr).toContain('reached its time limit');
    expect(hung.signal).toBe('SIGTERM');
    expect(run(lock, ['echo', 'next']).stdout.trim()).toBe('next');
  });

  // Defect caught: a CI job stalls on, or creates, a lock it has no use for.
  it('takes no slot on a CI runner', () => {
    const lock = newLock();
    expect(run(lock, ['echo', 'ci'], { CI: 'true' }).stdout.trim()).toBe('ci');
    expect(existsSync(lock)).toBe(false);
  });
});

describe.skipIf(!haveFlock)('a small job', () => {
  const holdSlot = 'echo first-running; exec cat >/dev/null';

  // Defect caught: a one-minute test run waits ten for a browser check to end.
  it('runs beside a big one when there is memory for it', async () => {
    const lock = newLock();
    const big = start(lock, holdSlot);
    await big.printed('first-running');
    const res = run(lock, ['echo', 'ran'], small(1000, memory(2024).file));
    expect(res.stdout.trim()).toBe('ran');
    expect(res.stderr).not.toContain('waiting');
    big.child.stdin!.end();
    expect(await big.ended).toBe(0);
  });

  // Defect caught: small runs from several sessions queue behind each other, or so
  // many start that they exhaust the processors and the memory.
  it('runs beside two others, and a fourth waits for one of them to end', async () => {
    const lock = newLock();
    const plenty = small(1, memory(64_000).file);
    const others = [start(lock, holdSlot, plenty), start(lock, holdSlot, plenty), start(lock, holdSlot, plenty)];
    await Promise.all(others.map((job) => job.printed('first-running')));
    const blocked = runBlocked(lock, plenty);
    expect(blocked.stdout).toBe('');
    expect(blocked.status).toBe(124);
    others[1]!.child.stdin!.end();
    expect(await others[1]!.ended).toBe(0);
    expect(run(lock, ['echo', 'ran'], plenty).stdout.trim()).toBe('ran');
    others[0]!.child.stdin!.end();
    others[2]!.child.stdin!.end();
    expect(await Promise.all(others.map((job) => job.ended))).toEqual([0, 0, 0]);
  });

  // Defect caught: two runs started together each count the same free memory, and
  // between them use more than there is.
  it('counts what a job that has just started will use, until it has had time to use it', async () => {
    const lock = newLock();
    const free = memory(3023);
    const first = start(lock, holdSlot, small(1000, free.file));
    await first.printed('first-running');
    const second = start(lock, 'echo second-running', small(1000, free.file));
    await second.printed('waiting for memory');
    const longAgo = new Date(Date.now() - 3_600_000);
    utimesSync(`${lock}.small.1`, longAgo, longAgo);
    await second.printed('second-running');
    expect(await second.ended).toBe(0);
    const third = run(lock, ['echo', 'ran'], small(1000, memory(3024).file));
    expect(third.stdout.trim()).toBe('ran');
    first.child.stdin!.end();
    expect(await first.ended).toBe(0);
  });

  // Defect caught: a small run started on memory the big job and the development
  // servers already use brings the machine down.
  it('waits for memory beside a big one, and starts once it is free', async () => {
    const lock = newLock();
    const big = start(lock, holdSlot);
    await big.printed('first-running');
    const free = memory(2023);
    const blocked = runBlocked(lock, small(1000, free.file));
    expect(blocked.stdout).toBe('');
    expect(blocked.status).toBe(124);
    const second = start(lock, 'echo second-running', small(1000, free.file));
    await second.printed('waiting for memory');
    free.set(2024);
    await second.printed('second-running');
    expect(await second.ended).toBe(0);
    big.child.stdin!.end();
    expect(await big.ended).toBe(0);
  });

  // Defect caught: a run that needs more than the machine ever has free waits for good.
  it('stops waiting for memory when the big one ends', async () => {
    const lock = newLock();
    const big = start(lock, holdSlot);
    await big.printed('first-running');
    const second = start(lock, 'echo second-running', small(1000, memory(1).file));
    await second.printed('waiting for memory');
    big.child.stdin!.end();
    await second.printed('second-running');
    expect(await second.ended).toBe(0);
  });

  // Defect caught: a mistyped figure lets a big job skip the queue.
  it('is not one whose memory figure is not a number', async () => {
    const lock = newLock();
    const big = start(lock, holdSlot);
    await big.printed('first-running');
    expect(runBlocked(lock, { FOOTBAG_HEAVY_JOB_SMALL_MB: 'some' }).status).toBe(124);
    big.child.stdin!.end();
    await big.ended;
  });
});

describe.skipIf(!haveFlock)('a test run started directly', () => {
  const vitest = (args: string[], what = 'tests/unit/heavyJobSlot.test.ts') => ['node_modules/vitest/vitest.mjs', 'run', what, ...args];

  /** Starts a run while a big job holds the slot, and says which came first: the
   *  run waiting for the slot, or its end, with its exit status. */
  async function besideBigJob(args: string[], extra: Record<string, string>): Promise<unknown> {
    const lock = newLock();
    const big = start(lock, 'echo first-running; exec cat >/dev/null');
    await big.printed('first-running');
    const child = spawn(process.execPath, args, { env: { ...process.env, ...slotEnv(lock, extra) }, stdio: ['ignore', 'ignore', 'pipe'] });
    const ended = new Promise((done) => child.on('close', done));
    let said = '';
    const waiting = new Promise<string>((done) => child.stderr.on('data', (chunk: Buffer) => {
      said += chunk.toString();
      if (said.includes('waiting for the machine')) done('waiting');
    }));
    const first = await Promise.race([waiting, ended]);
    if (first === 'waiting') child.kill('SIGKILL');
    big.child.stdin!.end();
    await big.ended;
    await ended;
    return first;
  }

  // Defect caught: a run started without the queueing script overlaps another job.
  it('waits for the slot', async () => {
    expect(await besideBigJob(vitest([], 'tests/unit'), { FOOTBAG_HEAVY_JOB_MEMINFO: memory(64_000).file })).toBe('waiting');
  });

  // Defect caught: the runner stops saying how many files it was asked for, and
  // every small run goes back to waiting for the big jobs.
  it('goes ahead when it is small, even with the settings file named', async () => {
    expect(await besideBigJob(vitest(['--config', 'vitest.config.ts']), { FOOTBAG_HEAVY_JOB_MEMINFO: memory(64_000).file })).toBe(0);
  });

  // Where memory is plentiful the settings name no worker limit at all.
  // Defect caught: on such a machine every small run waits for the big jobs.
  it('goes ahead when it is small, on a machine whose memory sets no worker limit', async () => {
    const plentiful = join(dir, 'plentiful-memory.cjs');
    writeFileSync(plentiful, "require('node:os').totalmem = () => 4096 * 1024 ** 3;\n");
    expect(await besideBigJob(vitest(['--config', 'vitest.config.ts']), {
      FOOTBAG_HEAVY_JOB_MEMINFO: memory(64_000).file, NODE_OPTIONS: `--require ${plentiful}`, VITEST_MAX_FORKS: '',
    })).toBe(0);
  });

  function refused(workers: number, forks: string) {
    const res = spawnSync(process.execPath, vitest([`--maxWorkers=${workers}`]), {
      env: { ...process.env, ...slotEnv(newLock(), { VITEST_MAX_FORKS: forks }) }, encoding: 'utf8', ...SPAWN_GUARD,
    });
    expect(res.stdout + res.stderr).toContain(`asks for ${workers} test workers`);
    expect(res.status).toBe(1);
  }

  // Defect caught: one run's own arguments override the limit set for the machine.
  it('refuses more workers than the limit in force', () => refused(50, '2'));

  // Each worker is budgeted more than a gigabyte, so a machine with fewer gigabytes
  // than processors can never hold one worker for each gigabyte.
  // Defect caught: a raised request lifts the limit its memory sets.
  const gigabytes = Math.ceil(totalmem() / 1024 ** 3);
  it.skipIf(cpus().length <= gigabytes)('never lets a request lift the limit the memory sets', () => {
    refused(gigabytes + 1, '500');
  });
});

describe('the package scripts', () => {
  // Defect caught: an image build, which copies in no scripts folder, cannot compile.
  it('build where the queueing script is absent', () => {
    const { scripts } = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { scripts: { build: string } };
    const image = createScratchDir('heavy-job-image');
    writeFileSync(join(image, 'tsc'), '#!/bin/sh\necho "compiled $*"\n', { mode: 0o755 });
    const res = spawnSync('sh', ['-c', scripts.build], {
      cwd: image, env: { ...process.env, PATH: `${image}:${process.env.PATH}` }, encoding: 'utf8', ...SPAWN_GUARD,
    });
    removeScratch(image);
    expect(res.stdout.trim()).toBe('compiled -p tsconfig.json');
  });

  // Defect caught: a build, type check or browser run goes round the queue.
  it('send every compiler and browser run through the slot', () => {
    const { scripts } = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { scripts: Record<string, string> };
    const heavy = Object.entries(scripts).filter(([, body]) => /\btsc\b|\bplaywright test\b/.test(body));
    expect(heavy.map(([name]) => name)).toContain('build');
    expect(heavy.filter(([, body]) => !body.includes('scripts/lib/heavy-job.sh')).map(([name]) => name)).toEqual([]);
  });
});
