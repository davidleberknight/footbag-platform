/**
 * scripts/verify-origin-tls-listener.sh: the local proof, against the real
 * nginx image, that the origin's 443 listener shares the origin-verify gate and
 * the Host pin, that nginx boots on 80 alone without a certificate, and that
 * half a pair stops it.
 *
 * The real image is what the script exists to run, so here docker, curl and
 * openssl are stand-ins that behave as nginx does for each certificate
 * directory mounted. What is pinned is the script's own reading: each check
 * proved or reported as an error, the refusals before anything starts, and the
 * teardown of everything it started, on a passing and a failing run alike.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/verify-origin-tls-listener.sh');

/**
 * What curl prints for a TLS 1.1 request, each line captured 2026-12-20 from
 * curl 7.81.0 with OpenSSL 3.0.2 against `openssl s_server` on 127.0.0.1:
 * `refused` from a server whose minimum is TLS 1.2; `local` with no lowered
 * security level, so nothing was sent; `noSharedCipher` from a server that does
 * accept TLS 1.1 but shares no cipher with the offer; `closed` from a port
 * nothing listens on; `badCipher` with a cipher name OpenSSL does not know. A
 * server that accepts printed nothing and curl exited 0.
 */
const CURL_SAYS = {
  refused: 'curl: (35) error:0A00042E:SSL routines::tlsv1 alert protocol version',
  local: 'curl: (35) error:0A0000BF:SSL routines::no protocols available',
  noSharedCipher: 'curl: (35) error:0A000410:SSL routines::sslv3 alert handshake failure',
  closed: 'curl: (7) Failed to connect to 127.0.0.1 port 19445 after 0 ms: Connection refused',
  badCipher: 'curl: (59) failed setting cipher list: NOPE',
};

let work: string;
let calls: string;
let state: string;

function exec(name: string, lines: string[]): string {
  const path = join(work, name);
  writeFileSync(path, ['#!/usr/bin/env bash', ...lines].join('\n') + '\n');
  chmodSync(path, 0o755);
  return path;
}

beforeEach(() => {
  work = createScratchDir('verify-tls-listener');
  calls = join(work, 'calls.log');
  state = join(work, 'mounted');
  const log = `echo "$(basename "$0") $*" >> ${JSON.stringify(calls)}`;
  // docker: records which certificate directory nginx was started with.
  exec('docker', [
    log,
    'case "$1" in',
    '  container|network) [[ "$2" == inspect && -n "${LEFTOVER:-}" ]] && exit 0; [[ "$2" == inspect ]] && exit 1; exit 0 ;;',
    `  run) for a in "$@"; do case "$a" in *:/etc/letsencrypt:ro) d="\${a%%:*}"; basename "$d" > ${JSON.stringify(state)} ;; esac; done; echo cid ;;`,
    `  inspect) [[ "$(cat ${JSON.stringify(state)} 2>/dev/null)" == half ]] && echo false || echo true ;;`,
    '  rm) exit 0 ;;',
    'esac',
  ]);
  // curl: answers as nginx does for the mounted directory; BROKEN_GATE makes
  // 443 proxy a request without the secret. A TLS 1.1 request answers with
  // OLD_TLS_SAYS on stderr and OLD_TLS_EXIT, the server's refusal by default,
  // but only when the offer is one this OpenSSL can make; without the lowered
  // security level or the lowered minimum it stops before sending anything, as
  // the real client does.
  exec('curl', [
    `m="$(cat ${JSON.stringify(state)} 2>/dev/null)"`,
    '[[ -n "${PORT_BUSY:-}" ]] && exit 0',
    'url="${!#}"; secret=0; old=0',
    'for a in "$@"; do [[ "$a" == X-Origin-Verify:* ]] && secret=1; [[ "$a" == 1.1 ]] && old=1; done',
    'if (( old )) && [[ "$m" == pair ]]; then',
    `  [[ " $* " == *" --tlsv1.1 "* && " $* " == *" --ciphers DEFAULT@SECLEVEL=0 "* ]] || { echo ${JSON.stringify(CURL_SAYS.local)} >&2; exit 35; }`,
    `  said="\${OLD_TLS_SAYS-${CURL_SAYS.refused}}"`,
    '  [[ -n "$said" ]] && echo "$said" >&2',
    '  exit "${OLD_TLS_EXIT:-35}"',
    'fi',
    'case "$m:$url" in',
    '  none:http://127.0.0.1:18080/*|pair:http://127.0.0.1:18080/*) (( secret )) && echo "upstream saw host=www.example.org"; exit 0 ;;',
    '  pair:https://127.0.0.1:18443/nginx-healthz) echo ok; exit 0 ;;',
    '  pair:https://127.0.0.1:18443/*) (( secret || ${BROKEN_GATE:-0} )) && { echo "upstream saw host=www.example.org"; exit 0; }; exit 52 ;;',
    '  *) exit 7 ;;',
    'esac',
  ]);
  // openssl: writes the two files it is asked for.
  exec('openssl', [
    'for ((i=1;i<=$#;i++)); do case "${!i}" in -keyout|-out) j=$((i+1)); echo stub > "${!j}" ;; esac; done',
  ]);
});
afterEach(() => removeScratch(work));

function run(env: NodeJS.ProcessEnv = {}, args: string[] = []) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: {
      ...process.env,
      FOOTBAG_VERIFY_TLS_DOCKER_BIN: join(work, 'docker'),
      FOOTBAG_VERIFY_TLS_CURL_BIN: join(work, 'curl'),
      FOOTBAG_VERIFY_TLS_OPENSSL_BIN: join(work, 'openssl'),
      FOOTBAG_VERIFY_TLS_SETTLE_SECS: '0',
      FOOTBAG_CR_REPORT_TO: '',
      ...env,
    },
    ...SPAWN_GUARD,
  });
  const stderr = r.stderr ?? '';
  return {
    status: r.status,
    stderr,
    report: stderr.slice(stderr.indexOf('==== Closing report')),
    calls: existsSync(calls) ? readFileSync(calls, 'utf-8') : '',
  };
}

describe('verify-origin-tls-listener.sh', () => {
  it('rejects an argument', () => {
    // Defect caught: a stray flag silently ignored, so an operator believes it
    // changed what was proved.
    const r = run({}, ['--target', 'production']);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown argument '--target'/);
  });

  it('proves every listener behaviour when nginx behaves, and tears down what it started', () => {
    // Defect caught: a passing run that left containers or a network on the
    // workstation, or a behaviour checked under the wrong mount.
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    for (const proof of [
      /with no certificate, nothing answers on 443/,
      /with a pair, 443 closes a request without the secret/,
      /with a pair, 443 proxies a request carrying the secret, under the pinned Host/,
      /with a pair, 443 refuses TLS 1\.1/,
      /with half a pair, nginx refuses to start/,
    ]) expect(r.report).toMatch(proof);
    expect(r.calls).toMatch(/^docker rm -f footbag-tls-proof-web footbag-tls-proof-nginx$/m);
    expect(r.calls).toMatch(/^docker network rm footbag-tls-proof$/m);
  });

  it('fails, naming the check, when 443 serves a request without the secret, and still tears down', () => {
    // Defect caught: a listener outside the origin-verify gate passing the
    // proof, or a failing run leaving its containers behind.
    const r = run({ BROKEN_GATE: '1' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/not so: with a pair, 443 closes a request without the secret/);
    expect(r.calls).toMatch(/^docker network rm footbag-tls-proof$/m);
  });

  it('fails when the listener accepts TLS 1.1', () => {
    // Defect caught: a listener loosened to take the old protocol passing the
    // proof that it refuses it.
    const r = run({ OLD_TLS_SAYS: '', OLD_TLS_EXIT: '0' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/not so: with a pair, 443 refuses TLS 1\.1/);
  });

  it.each([
    ['the client never sent the offer', CURL_SAYS.local, '35'],
    ['the server takes TLS 1.1 but shares no cipher', CURL_SAYS.noSharedCipher, '35'],
    ['nothing is listening', CURL_SAYS.closed, '7'],
    ['the cipher setting is not understood', CURL_SAYS.badCipher, '59'],
  ])('calls the TLS 1.1 refusal unproved, with curl\'s own words, when %s', (_label, said, exit) => {
    // Defect caught: any failed request counted as the server refusing the old
    // protocol, so the proof passes whatever the server is set to.
    const r = run({ OLD_TLS_SAYS: said, OLD_TLS_EXIT: exit });
    expect(r.status).toBe(1);
    expect(r.report).toContain(`nothing was proved about TLS 1.1 on 443: the server did not refuse it, and the request failed another way: ${said}`);
    expect(r.report).not.toMatch(/Proven:[\s\S]*443 refuses TLS 1\.1/);
  });

  it('refuses to start while a port it uses already answers', () => {
    // Defect caught: a proof read from some other server on the port.
    const r = run({ PORT_BUSY: '1' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/something already answers on 127\.0\.0\.1:18080/);
    expect(r.calls).not.toMatch(/^docker run/m);
  });

  it('refuses to start over a container or network left from an earlier run', () => {
    // Defect caught: an earlier run's container answering in place of this
    // one's, or this run removing something it did not start.
    const r = run({ LEFTOVER: '1' });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/already exists, left from an earlier run/);
    expect(r.calls).not.toMatch(/^docker (run|rm)/m);
  });

  it('refuses without docker', () => {
    // Defect caught: a run with nothing to run reported as a proof.
    const r = run({ FOOTBAG_VERIFY_TLS_DOCKER_BIN: join(work, 'no-such-docker') });
    expect(r.status).toBe(1);
    expect(r.report).toMatch(/is not installed; nothing was started/);
  });
});
