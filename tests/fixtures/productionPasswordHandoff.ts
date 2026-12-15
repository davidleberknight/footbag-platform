/**
 * Drive a production operator script the way a calling run hands it the host
 * sudo password: down a pipe, with the handoff marker as a prefix on that one
 * call, and with no controlling terminal.
 *
 * Use this for any production case of a script that reaches the host. The
 * production password is never filed and never read from a redirected file, so
 * a case cannot supply it with `input:` the way a staging case does: Node gives
 * a child a socket rather than a pipe for `input:`, and the shared acquisition
 * refuses anything but a pipe as a handoff. The pipe is made by bash here, as a
 * parent script makes it. The password reaches the wrapper through the
 * environment and is removed from it before the script starts, so the script
 * under test inherits nothing a real parent would not give it.
 *
 * `detachedRun` is the other half: the same script with no terminal and nothing
 * handed on, which is the condition every production refusal case wants (a
 * scheduled job, or an old `< credential-file` invocation).
 *
 * For a case that needs the typed path at a terminal, use `spawnAtTerminal`
 * from `ptySession.ts`.
 */
import { spawnSync } from 'node:child_process';

import { SPAWN_GUARD } from './spawnGuard';
import { requireToolInCI } from './toolAvailability';

/** `setsid` gives a run no controlling terminal, the condition of a captured child. */
export const HAS_SETSID = requireToolInCI('setsid', '--version');

/** The line the shared acquisition prints when it took a handed-on password. */
export const HANDED_ON_NOTE = 'credential: handed on by the calling run';
/** The line it prints when the password was typed at the terminal. */
export const TYPED_NOTE = 'credential: typed at the terminal';
/** Its prompt; a handed-on run must never show it. */
export const PRODUCTION_PROMPT = 'Host sudo password for footbag-production: ';

export interface HandoffResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The case's environment laid over the inherited, isolated one (which keeps the
 * suite's AWS and machine isolation for any key the case does not set), with
 * any marker or held password a shell could leak in removed. A key the case
 * sets to undefined is removed too, so a case can take a variable away.
 */
function clean(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete e[k];
  delete e.FOOTBAG_HOST_PASSWORD_HANDOFF;
  delete e._FOOTBAG_PROD_PASS;
  return e;
}

/**
 * Runs `command` (argv, the first word a program on PATH such as `bash`) with
 * `password` piped as the first line of its stdin and the marker set on that
 * call only, detached from any terminal.
 */
export function handedOnRun(
  command: string[],
  password: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
): HandoffResult {
  const wrapper = [
    'pw="$FOOTBAG_TEST_HANDOFF_PW"',
    'unset FOOTBAG_TEST_HANDOFF_PW',
    'printf "%s\\n" "$pw" | FOOTBAG_HOST_PASSWORD_HANDOFF=1 "$@"',
  ].join('\n');
  const r = spawnSync('setsid', ['--wait', 'bash', '-c', wrapper, '_', ...command], {
    encoding: 'utf-8',
    env: { ...clean(env), FOOTBAG_TEST_HANDOFF_PW: password },
    cwd,
    input: '',
    ...SPAWN_GUARD,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** Runs `command` detached from any terminal, with `input` on stdin and no marker. */
export function detachedRun(
  command: string[],
  env: NodeJS.ProcessEnv,
  input = '',
  cwd?: string,
): HandoffResult {
  const r = spawnSync('setsid', ['--wait', ...command], {
    encoding: 'utf-8',
    env: clean(env),
    cwd,
    input,
    ...SPAWN_GUARD,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}
