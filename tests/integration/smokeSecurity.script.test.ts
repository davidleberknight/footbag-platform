/**
 * Integration tests for scripts/smoke-security.sh.
 *
 * This is a blocking gate in both deploy scripts and it had no test at all,
 * which for a security smoke is the worst position: a probe that silently
 * stopped failing would wave every deploy through while reading as protection.
 * Each probe is exercised both ways against a stub target — a compliant one it
 * must pass, and a deliberately broken one it must fail — so the gate's ability
 * to fail is what is pinned, not just its happy path.
 *
 * The stub target runs as a separate node process, because the script under
 * test is driven with spawnSync, which blocks this process's event loop: an
 * in-process server would never answer the probes.
 *
 * A run against an https name goes through the script's curl seam: the
 * stand-in rewrites that name to the stub's plain-HTTP address and hands the
 * request to the real curl, so the checks that apply only over HTTPS (HSTS)
 * run against the stub's answers.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HTTPS_NAME = 'https://preview.example.test';

// The header set the application sends, as the security header design states
// it: HSTS for six months over subdomains and not preloaded, and a
// Permissions-Policy denying ten device features to every origin.
const COMPLIANT_HSTS = 'max-age=15552000; includeSubDomains';
const COMPLIANT_PERMISSIONS = [
  'camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()', 'serial=()',
  'bluetooth=()', 'midi=()', 'display-capture=()', 'magnetometer=()',
  'autoplay=(self "https://www.youtube-nocookie.com")', 'fullscreen=(self)',
].join(', ');

// The stub target. MODE picks the defect:
//   compliant     dev/staging shape: gated routes redirect, forgot-password is
//                 identical for both branches, dev harness present
//   production    production shape: dev harness absent
//   open-member   the member-only route serves 200 with content
//   leaky-forgot  forgot-password body differs by account existence
//   dev-leak      production shape but the dev harness answers 200
//   no-csp        the sign-in page arrives with no content security policy
//   no-framing-rule  the policy is present but allows the page to be framed
//   weak-cookie   the persona switch issues a session cookie without HttpOnly or Secure
//   clearing-cookie  the switch answers with a flagged cookie that clears the session
//   admin-path    the session cookie is scoped to /admin rather than the whole site
// HSTS and PERMISSIONS replace the sign-in page's header values, so a case can
// break one header on an otherwise compliant target.
const SERVER_JS = `
const http = require('http');
const mode = process.env.MODE || 'compliant';
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const gated = ['/members/placeholder/edit', '/admin/'];
    if (gated.includes(req.url)) {
      if (mode === 'open-member' && req.url === gated[0]) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>member profile edit form</html>');
        return;
      }
      res.writeHead(302, { location: '/login?next=' + req.url });
      res.end();
      return;
    }
    if (req.url === '/internal/') { res.writeHead(404); res.end(); return; }
    if (req.url === '/login' && req.method === 'GET') {
      const headers = {
        'content-type': 'text/html',
        'content-security-policy': mode === 'no-framing-rule'
          ? "default-src 'self'; script-src 'self' https://challenges.cloudflare.com"
          : "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'permissions-policy': process.env.PERMISSIONS,
        'strict-transport-security': process.env.HSTS,
      };
      if (mode === 'no-csp') delete headers['content-security-policy'];
      res.writeHead(200, headers);
      res.end('<html>sign in</html>');
      return;
    }
    if (req.url.startsWith('/dev/switch') && mode !== 'production' && mode !== 'dev-leak') {
      let cookie = '__Host-footbag_session=abc; Path=/; HttpOnly; Secure; SameSite=Lax';
      if (mode === 'weak-cookie') cookie = '__Host-footbag_session=abc; Path=/; SameSite=Lax';
      if (mode === 'clearing-cookie') cookie = '__Host-footbag_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
      if (mode === 'admin-path') cookie = '__Host-footbag_session=abc; Path=/admin; HttpOnly; Secure; SameSite=Lax';
      res.writeHead(302, { location: '/', 'set-cookie': cookie });
      res.end();
      return;
    }
    if (req.url === '/password/forgot' && req.method === 'POST') {
      const registered = body.includes('personas.test');
      // The real page echoes the address the visitor typed, so the two probes'
      // pages differ by their own input; only a difference beyond it leaks.
      const typed = new URLSearchParams(body).get('email') || '';
      let page = '<html>\\n<form><input value="x"></form>\\nIf the address exists, mail was sent to <strong>' +
        typed + '</strong>.\\n</html>';
      if (mode === 'leaky-forgot' && registered) {
        page = '<html>\\n<form><input value="x"></form>\\nA reset link was sent to your address.\\n</html>';
      }
      if (mode !== 'production' && registered) {
        // The simulated-email tester card, which legitimately differs by
        // account existence on stub-adapter hosts and must be stripped by the
        // probe before comparing. On its own lines, as rendered pages are,
        // because the probe strips it with a line-range delete.
        page = page.replace('\\n</html>',
          '\\n<section class="sec-card sec-card-dev">\\ncaptured mail\\n</section>\\n</html>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page);
      return;
    }
    if (req.url.startsWith('/dev/')) {
      if (mode === 'production') { res.writeHead(404); res.end(); return; }
      if (mode === 'dev-leak' || mode === 'compliant') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>personas</html>');
        return;
      }
    }
    res.writeHead(404); res.end();
  });
});
srv.listen(0, '127.0.0.1', () => {
  console.log('PORT=' + srv.address().port);
});
`;

let server: ChildProcess | undefined;

function startTarget(
  mode: string,
  headers: { hsts?: string; permissions?: string } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, ['-e', SERVER_JS], {
      env: {
        ...process.env,
        MODE: mode,
        HSTS: headers.hsts ?? COMPLIANT_HSTS,
        PERMISSIONS: headers.permissions ?? COMPLIANT_PERMISSIONS,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const bail = setTimeout(() => reject(new Error('stub target never reported a port')), SPAWN_GUARD.timeout);
    let out = '';
    server.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const m = out.match(/PORT=(\d+)/);
      if (m) { clearTimeout(bail); resolve(Number(m[1])); }
    });
    server.on('error', (err) => { clearTimeout(bail); reject(err); });
  });
}

afterEach(() => {
  server?.kill('SIGKILL');
  server = undefined;
});

function runSmoke(port: number, smokeEnv: string) {
  return spawnSync('bash', ['scripts/smoke-security.sh'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      BASE_URL: `http://127.0.0.1:${port}`,
      SMOKE_ENV: smokeEnv,
    },
    ...SPAWN_GUARD,
  });
}

/**
 * Runs the script with the given flags and environment, its curl replaced by a
 * stand-in that sends requests for the https name to the stub on `port` and
 * logs each URL the script asked for.
 */
function runWithSeam(port: number, args: string[], env: Record<string, string> = {}) {
  const dir = createScratchDir('smoke-security');
  const log = path.join(dir, 'curl.log');
  const curl = path.join(dir, 'curl-stub.sh');
  writeFileSync(
    curl,
    [
      '#!/usr/bin/env bash',
      'args=()',
      'for a in "$@"; do',
      `  if [[ "$a" == ${HTTPS_NAME}* ]]; then printf '%s\\n' "$a" >> "$CURL_LOG"; a="http://127.0.0.1:$STUB_PORT\${a#${HTTPS_NAME}}"; fi`,
      '  args+=("$a")',
      'done',
      'exec curl "${args[@]}"',
    ].join('\n'),
  );
  chmodSync(curl, 0o755);
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    SMOKE_SECURITY_CURL_BIN: curl,
    CURL_LOG: log,
    STUB_PORT: String(port),
    ...env,
  };
  if (!('BASE_URL' in env)) delete childEnv.BASE_URL;
  if (!('SMOKE_ENV' in env)) delete childEnv.SMOKE_ENV;
  const res = spawnSync('bash', ['scripts/smoke-security.sh', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: childEnv,
    ...SPAWN_GUARD,
  });
  const urls = existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : [];
  rmSync(dir, { recursive: true, force: true });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', urls };
}

/** The script's declared list of features the site denies to every origin. */
function scriptDeniedFeatures(): string[] {
  const src = readFileSync(path.join(REPO_ROOT, 'scripts', 'smoke-security.sh'), 'utf-8');
  const m = src.match(/^DENIED_FEATURES=\(([^)]*)\)/m);
  expect(m, 'smoke-security.sh declares DENIED_FEATURES=( ... )').not.toBeNull();
  return m![1].split(/\s+/).filter(Boolean);
}

/** The application's own declaration of the same list. */
function appDeniedFeatures(): string[] {
  const src = readFileSync(path.join(REPO_ROOT, 'src', 'app.ts'), 'utf-8');
  const m = src.match(/const deniedFeatures = \[([^\]]*)\]/);
  expect(m, 'src/app.ts declares const deniedFeatures = [ ... ]').not.toBeNull();
  return [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

describe('smoke-security.sh', () => {
  it('refuses an unknown SMOKE_ENV rather than probing with no contract', () => {
    const res = spawnSync('bash', ['scripts/smoke-security.sh'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
      env: { ...process.env, SMOKE_ENV: 'prod' },
      ...SPAWN_GUARD,
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("SMOKE_ENV must be 'development', 'staging', or 'production'");
  });

  it('passes a compliant staging-shaped target', async () => {
    const port = await startTarget('compliant');
    const res = runSmoke(port, 'staging');
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('SECURITY SMOKE PASSED');
    expect(res.stdout).toContain('password-forgot equivalence');
    expect(res.stdout).toContain('dev harness present');
  });

  // Each probe whose request gets no HTTP answer at all. Port 1 on the loopback
  // refuses the connection, so the real curl exits non-zero there at once, as it
  // does on a timeout or a reset.
  it.each([
    ['/members/placeholder/edit', /✗ {2}member-only route gated — expected 302 to \/login, got 000 → \(no answer from the site, curl exit 7\)/],
    ['/internal/', /✗ {2}internal tooling absent: \/internal\/ — expected 404, got 000 \(no answer from the site, curl exit 7\)/],
    ['/password/forgot', /✗ {2}password-forgot equivalence — registered 000 \(no answer from the site, curl exit 7\)/],
    ['/login', /✗ {2}security headers — \(no answer from the site, curl exit 7\) {2}\[\/login\]/],
    ['/dev/switch', /✗ {2}session cookie — \(no answer from the site, curl exit 7\) {2}\[\/dev\/switch\]/],
  ])('names the probe whose request to %s gets no answer, and runs the rest', async (unanswered, named) => {
    // Defect caught: a deploy's security smoke ending at the first request that
    // got no answer, with no probe named and none of the later probes run, so
    // the operator is told only that the smoke failed and the evidence of which
    // request failed is gone by the time anyone looks.
    const port = await startTarget('compliant');
    const dir = createScratchDir('smoke-security-no-answer');
    const curl = path.join(dir, 'curl-stub.sh');
    writeFileSync(
      curl,
      [
        '#!/usr/bin/env bash',
        'args=()',
        'for a in "$@"; do',
        `  if [[ "$a" == http://127.0.0.1:${port}${unanswered}* ]]; then a="http://127.0.0.1:1\${a#http://127.0.0.1:${port}}"; fi`,
        '  args+=("$a")',
        'done',
        'exec curl "${args[@]}"',
      ].join('\n'),
    );
    chmodSync(curl, 0o755);
    const res = spawnSync('bash', ['scripts/smoke-security.sh'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
      env: {
        ...process.env,
        BASE_URL: `http://127.0.0.1:${port}`,
        SMOKE_ENV: 'staging',
        SMOKE_SECURITY_CURL_BIN: curl,
      },
      ...SPAWN_GUARD,
    });
    rmSync(dir, { recursive: true, force: true });
    expect(res.status, res.stdout + res.stderr).toBe(1);
    expect(res.stdout).toMatch(named);
    // Exactly one failure: the unanswered probe, and no others reported in its wake.
    expect(res.stdout).toMatch(/Failed: 1$/m);
    // The run reached its end rather than stopping at the unanswered request.
    expect(res.stdout).toContain('SECURITY SMOKE FAILED');
  });

  it('fails when a member-only route serves content anonymously', async () => {
    const port = await startTarget('open-member');
    const res = runSmoke(port, 'staging');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('SECURITY SMOKE FAILED');
    expect(res.stdout).toMatch(/member-only route gated — expected 302/);
  });

  it('fails when forgot-password leaks account existence outside the tester card', async () => {
    const port = await startTarget('leaky-forgot');
    const res = runSmoke(port, 'staging');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('response body differs by account existence');
  });

  it('shows where the two responses diverge, rather than only that they do', async () => {
    // Both normalized bodies are in hand when the probe decides. A verdict that
    // says only "differs" sends the reader off to reproduce the two requests by
    // hand to find out what leaked.
    const port = await startTarget('leaky-forgot');
    const res = runSmoke(port, 'staging');
    expect(res.stdout).toContain('first divergence near character');
    expect(res.stdout).toContain('A reset link was sent');
    expect(res.stdout).toContain('If the address exists');
  });

  it('redacts anything address-shaped from the divergence it prints', async () => {
    const port = await startTarget('leaky-forgot');
    const res = runSmoke(port, 'staging');
    const divergence = res.stdout.slice(res.stdout.indexOf('first divergence'));
    // Asserted first, so this case cannot pass by there being nothing to inspect.
    expect(divergence).toContain('first divergence');
    expect(divergence).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });

  it('holds production to the dev-surface-absent contract and skips the mail-sending probe', async () => {
    const port = await startTarget('production');
    const res = runSmoke(port, 'production');
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain('anti-enumeration probe skipped on production');
    expect(res.stdout).toContain('dev harness absent: /dev/switch');
  });

  // Defect caught: a proxy or edge drops the policy the app sets, or the policy
  // is weakened, and a deploy still reports itself verified.
  it('fails a sign-in page served without a content security policy', async () => {
    const res = runSmoke(await startTarget('no-csp'), 'staging');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('content security policy — header absent on /login');
  });

  it('fails a policy that lets the page be framed', async () => {
    const res = runSmoke(await startTarget('no-framing-rule'), 'staging');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("does not forbid framing");
  });

  // Defect caught: a session cookie readable by page scripts or sent in clear.
  it('fails a session cookie missing HttpOnly and Secure', async () => {
    const res = runSmoke(await startTarget('weak-cookie'), 'staging');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('session cookie — missing HttpOnly Secure');
  });

  it('fails a cookie that clears the session rather than carrying one', async () => {
    const res = runSmoke(await startTarget('clearing-cookie'), 'staging');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('issued no __Host-footbag_session cookie with a value');
  });

  it('fails a session cookie scoped to part of the site', async () => {
    const res = runSmoke(await startTarget('admin-path'), 'staging');
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('session cookie — missing Path=/');
  });

  it('fails a production target whose dev harness answers', async () => {
    const port = await startTarget('dev-leak');
    const res = runSmoke(port, 'production');
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/dev harness absent: \/dev\/personas — expected 404, got 200/);
  });

  it('reads a production target from --base-url alone, over HTTPS, with no environment variables', async () => {
    // Defect caught: an operator reading the live site by name is refused for
    // a missing SMOKE_ENV, or the run probes some other address, or a stubbed
    // run does not say it proves nothing about the site.
    const port = await startTarget('production');
    const r = runWithSeam(port, ['--base-url', HTTPS_NAME]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`Security smoke: ${HTTPS_NAME} (env: production`);
    expect(r.stdout).toContain('anti-enumeration probe skipped on production');
    expect(r.stdout).toMatch(/✓ {2}Strict-Transport-Security/);
    expect(r.urls).toContain(`${HTTPS_NAME}/login`);
    expect(r.stderr).toContain('NOTE: using a stand-in for curl');
  });

  it('takes --base-url over BASE_URL when both are given', async () => {
    // Defect caught: a stale exported BASE_URL silently wins, so the operator
    // reads a verdict about a site other than the one they named.
    const port = await startTarget('production');
    const r = runWithSeam(port, ['--base-url', HTTPS_NAME], { BASE_URL: 'http://127.0.0.1:1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`Security smoke: ${HTTPS_NAME}`);
  });

  it('refuses a --base-url that is plain HTTP on a real name, and requests nothing', async () => {
    // Defect caught: a typo'd http:// address skips the HSTS check and reports
    // the site's transport security as verified.
    const port = await startTarget('production');
    const r = runWithSeam(port, ['--base-url', 'http://preview.example.test']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--base-url must be https://');
    expect(r.urls).toEqual([]);
    expect(r.stdout).not.toContain('SECURITY SMOKE');
  });

  it('accepts a plain-HTTP --base-url on the local machine', async () => {
    // Defect caught: the https guard refusing the local development server,
    // which serves only plain HTTP.
    const port = await startTarget('compliant');
    const r = runWithSeam(port, ['--base-url', `http://127.0.0.1:${port}`], { SMOKE_ENV: 'staging' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('SECURITY SMOKE PASSED');
  });

  it('refuses an argument it does not know', () => {
    // Defect caught: a misspelt flag ignored, so the run probes the default
    // address and reports on a site the operator never named.
    const r = spawnSync('bash', ['scripts/smoke-security.sh', '--base', HTTPS_NAME], {
      cwd: REPO_ROOT, encoding: 'utf-8', env: { ...process.env, SMOKE_ENV: 'production' }, ...SPAWN_GUARD,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown argument: --base');
  });

  it('refuses --base-url with no address, before any request', () => {
    // Defect caught: an empty --base-url read as absent, so the run probes the
    // default address and reports on a site the operator never named.
    const r = spawnSync('bash', ['scripts/smoke-security.sh', '--base-url'], {
      cwd: REPO_ROOT, encoding: 'utf-8', env: { ...process.env, SMOKE_ENV: 'production' }, ...SPAWN_GUARD,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--base-url requires an argument');
  });

  // Each row weakens one header the design fixes the value of, on an otherwise
  // compliant HTTPS target, so the run must fail on that header alone.
  const weakened: Array<[defect: string, headers: { hsts?: string; permissions?: string }, says: string]> = [
    ['HSTS that browsers forget within a minute, so the next visit can be downgraded',
      { hsts: 'max-age=60; includeSubDomains' }, 'Strict-Transport-Security — max-age 60'],
    ['HSTS one second short of six months', { hsts: 'max-age=15551999; includeSubDomains' },
      'Strict-Transport-Security — max-age 15551999'],
    ['HSTS that leaves subdomains to plain HTTP', { hsts: 'max-age=15552000' },
      'Strict-Transport-Security — missing includeSubDomains'],
    ['HSTS submitted for preload while the public name is not eligible, which cannot be undone quickly',
      { hsts: 'max-age=15552000; includeSubDomains; preload' }, 'Strict-Transport-Security — carries preload'],
    ['a Permissions-Policy that no longer mentions the camera, so any script may ask for it',
      { permissions: COMPLIANT_PERMISSIONS.replace('camera=(), ', '') }, 'Permissions-Policy — does not deny camera'],
    ['a Permissions-Policy that grants the camera to the site itself',
      { permissions: COMPLIANT_PERMISSIONS.replace('camera=()', 'camera=(self)') }, 'Permissions-Policy — does not deny camera'],
  ];
  it.each(weakened)('fails on %s', async (_defect, headers, says) => {
    const port = await startTarget('production', headers);
    const r = runWithSeam(port, ['--base-url', HTTPS_NAME]);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(says);
    expect(r.stdout.match(/^ {2}✗ /gm), r.stdout).toHaveLength(1);
    expect(r.stdout).toContain('SECURITY SMOKE FAILED');
  });

  it('denies exactly the device features the application denies', () => {
    // Defect caught: a feature added to the application's denied list that the
    // smoke never checks, so an edge or a later change granting it passes, or
    // a feature the smoke demands that the application no longer denies.
    const app = appDeniedFeatures();
    expect(app.length, 'the application list was found and is not empty').toBeGreaterThan(0);
    expect([...scriptDeniedFeatures()].sort()).toEqual([...app].sort());
  });
});
