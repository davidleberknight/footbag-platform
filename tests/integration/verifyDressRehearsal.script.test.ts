/**
 * scripts/verify-dress-rehearsal.sh: the read of gate OR15 the readiness
 * sitting takes in place of a question. Through a CloudFront edge address,
 * www.footbag.org serves the platform and the apex answers 301 to www.
 *
 * Its seams stand in for Terraform, dig and curl, so nothing reaches AWS, DNS
 * or the edge. The curl stand-in answers by the host the request names and
 * records the --resolve pin, so a case can prove each request went to the
 * edge address rather than wherever the name resolves today.
 *
 * What these pin: each claim fails on its own; a request that skipped the
 * edge pin is not a rehearsal; and the refusals that leave nothing to check.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const SCRIPT = join(process.cwd(), 'scripts/verify-dress-rehearsal.sh');
const EDGE = '192.0.2.44';

let dir: string;
beforeEach(() => {
  dir = createScratchDir('verify-dress-rehearsal');
  writeFileSync(join(dir, 'terraform'), `#!/usr/bin/env bash\ncat ${JSON.stringify(join(dir, 'domain'))}\n`);
  writeFileSync(join(dir, 'dig'), `#!/usr/bin/env bash\ncat ${JSON.stringify(join(dir, 'dig.out'))}\n`);
  // Answers by host and path from <key>.status, <key>.body, <key>.location and
  // <key>.retry, where <key> is the host followed by the path with each slash
  // written as an underscore (www.footbag.org_health_live).
  writeFileSync(join(dir, 'curl'), [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> ${JSON.stringify(join(dir, 'curl.log'))}`,
    'OUT=""; HDR=""; URL=""; prev=""',
    'for a in "$@"; do',
    '  [[ "$prev" == -o ]] && OUT="$a"; [[ "$prev" == -D ]] && HDR="$a"',
    '  case "$a" in https://*) URL="$a" ;; esac; prev="$a"',
    'done',
    'rest="${URL#https://}"; host="${rest%%/*}"; path="/${rest#*/}"',
    'k="$host${path//\\//_}"',
    `d=${JSON.stringify(dir)}`,
    'cat "$d/$k.body" > "$OUT" 2>/dev/null || : > "$OUT"',
    '{ printf "HTTP/2 %s\\r\\n" "$(cat "$d/$k.status")"; [[ -f "$d/$k.location" ]] && printf "location: %s\\r\\n" "$(cat "$d/$k.location")"; [[ -f "$d/$k.retry" ]] && printf "retry-after: %s\\r\\n" "$(cat "$d/$k.retry")"; printf "\\r\\n"; } > "$HDR"',
    'cat "$d/$k.status"',
    '',
  ].join('\n'));
  for (const f of ['terraform', 'dig', 'curl']) chmodSync(join(dir, f), 0o755);
  writeFileSync(join(dir, 'domain'), 'placeholder.cloudfront.net');
  writeFileSync(join(dir, 'dig.out'), `${EDGE}\n198.51.100.9\n`);
  edge('www.footbag.org/health/live', 200, '{"ok":true,"check":"live"}');
  edge('www.footbag.org/', 200, '<!DOCTYPE html><html><body><nav>Events Clubs Members</nav></body></html>');
  edge('footbag.org/', 301, '', 'https://www.footbag.org/');
});
afterEach(() => removeScratch(dir));

/** One edge answer for `host` plus path, e.g. `www.footbag.org/health/live`. */
function edge(hostPath: string, status: number, body: string, location?: string, retryAfter?: string): void {
  const slash = hostPath.indexOf('/');
  const key = hostPath.slice(0, slash) + hostPath.slice(slash).replace(/\//g, '_');
  writeFileSync(join(dir, `${key}.status`), String(status));
  writeFileSync(join(dir, `${key}.body`), body);
  if (location !== undefined) writeFileSync(join(dir, `${key}.location`), location);
  if (retryAfter !== undefined) writeFileSync(join(dir, `${key}.retry`), retryAfter);
}

/** The page the edge function serves while the notice is on, read from its source. */
function noticePage(): string {
  const js = readFileSync(join(process.cwd(), 'terraform/production/cloudfront-functions/apex-redirect.js'), 'utf-8');
  const m = js.match(/var NOTICE_HTML = `([\s\S]*?)`;/);
  if (!m) throw new Error('the notice page is no longer inlined in apex-redirect.js');
  return m[1];
}
const MAINTENANCE_PAGE = (): string =>
  readFileSync(join(process.cwd(), 'terraform/production/maintenance-page/maintenance.html'), 'utf-8');
function run(target = 'production') {
  const r = spawnSync('bash', [SCRIPT, '--target', target, '--profile', 'footbag-operator'], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      VERIFY_DRESS_REHEARSAL_CURL_BIN: join(dir, 'curl'),
      VERIFY_DRESS_REHEARSAL_TERRAFORM_BIN: join(dir, 'terraform'),
      VERIFY_DRESS_REHEARSAL_DIG_BIN: join(dir, 'dig'),
    },
    ...SPAWN_GUARD,
  });
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

describe('the dress rehearsal through an edge address', () => {
  it('passes when www serves the platform and the apex sends to www, each request pinned to the first edge address', () => {
    // Defect caught: the rehearsal read through ordinary resolution, which
    // before the record change reaches the legacy host, not the platform.
    const r = run();
    expect(r.status, r.out).toBe(0);
    const calls = readFileSync(join(dir, 'curl.log'), 'utf-8').trim().split('\n');
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain(`--resolve www.footbag.org:443:${EDGE}`);
    expect(calls[1]).toContain(`--resolve www.footbag.org:443:${EDGE}`);
    expect(calls[1]).toMatch(/ https:\/\/www\.footbag\.org\/$/);
    expect(calls[2]).toContain(`--resolve footbag.org:443:${EDGE}`);
  });
  it.each([
    // The liveness path has its own edge behaviour with no function on it, so
    // it answers the platform even while www's pages serve the notice; only
    // the page a visitor meets shows what www really serves.
    ['www serves the notice to visitors while its liveness path still answers',
      () => edge('www.footbag.org/', 503, noticePage(), undefined, '86400')],
    ['www serves the maintenance page with a 200', () => edge('www.footbag.org/', 200, MAINTENANCE_PAGE())],
    ['www serves the notice page with a 200', () => edge('www.footbag.org/', 200, noticePage())],
    ['www answers its page with a retry-after', () => edge('www.footbag.org/', 200, '<html></html>', undefined, '120')],
    ['www liveness answers an error', () => edge('www.footbag.org/health/live', 503, '{"ok":true}')],
    ['www liveness is not the platform', () => edge('www.footbag.org/health/live', 200, '<html>notice</html>')],
    ['the apex serves a page itself', () => edge('footbag.org/', 200, '<html></html>', '')],
    ['the apex redirects somewhere else', () => edge('footbag.org/', 301, '', 'https://footbag.org/')],
    ['the apex redirects only for now', () => edge('footbag.org/', 302, '', 'https://www.footbag.org/')],
  ])('fails when %s', (_label, make) => {
    // Defect caught: a rehearsal that would leave members on the notice, or
    // the apex not sending to www, reads as ready.
    make();
    expect(run().status).toBe(1);
  });
  it.each([
    ['staging', () => {}, 'staging'],
    ['a distribution that is not applied', () => writeFileSync(join(dir, 'domain'), ''), 'production'],
    ['a name with no IPv4 edge address', () => writeFileSync(join(dir, 'dig.out'), ''), 'production'],
  ])('refuses %s without requesting anything', (_label, make, target) => {
    // Defect caught: a run with nothing to rehearse against reads as a pass.
    make();
    expect(run(target).status).not.toBe(0);
    expect(() => readFileSync(join(dir, 'curl.log'))).toThrow();
  });
});
