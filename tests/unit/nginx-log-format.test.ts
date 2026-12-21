/**
 * The nginx access log carries each request's timing.
 *
 * The origin-latency alarm reads CloudFront, which cannot say whether a slow
 * response was spent in nginx or in the app; the access log's two timing
 * fields can. The request id after them is the one the application writes on
 * its own lines. Appended rather than inserted, so a reader of the earlier
 * fields keeps its positions.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const template = readFileSync(resolve(__dirname, '../../docker/nginx/nginx.conf.template'), 'utf8');
const mainFormat = template.match(/log_format main ([\s\S]*?);/)?.[1] ?? '';

// The map that rewrites the request line before it is logged, read from the
// template: its one regex entry and the value it produces.
const loggableMap = template.match(/map \$request \$loggable_request \{([\s\S]*?)\n\s*\}/)?.[1] ?? '';
const mapEntry = loggableMap.match(/"~([^"]+)"\s+"([^"]+)";/);

// Applies the map the way nginx does: the first matching regex entry wins and
// its value is expanded with the named captures; otherwise the default, which
// is the request line unchanged.
function loggedRequestLine(requestLine: string): string {
  if (!mapEntry) throw new Error('no regex entry in the $loggable_request map');
  const match = new RegExp(mapEntry[1]).exec(requestLine);
  if (!match) return requestLine;
  return mapEntry[2].replace(/\$\{(\w+)\}/g, (_, name: string) => match.groups?.[name] ?? '');
}

// The account-token shape: 43 base64url characters, mixing cases, digits, '-' and '_'.
const TOKEN = 'FIXTURE-token_' + 'aB3'.repeat(9) + 'xy';

describe('nginx access log: account tokens', () => {
  it('logs the rewritten request line, not the raw one', () => {
    // Defect caught: the map exists but the log format still writes $request,
    // so every verify and reset link reaches CloudWatch with its token.
    expect(mainFormat).toContain('"$loggable_request"');
    expect(mainFormat).not.toMatch(/"\$request"/);
    expect(loggableMap).toMatch(/^\s*default\s+\$request;/m);
  });

  it.each([
    ['GET', `/verify/${TOKEN}`],
    ['GET', `/password/reset/${TOKEN}`],
    ['POST', `/password/reset/${TOKEN}`],
  ])('withholds the token from %s %s', (method, path) => {
    // Defect caught: a raw account token written to the access log, which the
    // log driver ships to CloudWatch, where anyone who can read the log group
    // can use an unexpired link.
    const logged = loggedRequestLine(`${method} ${path} HTTP/1.1`);
    expect(logged).not.toContain(TOKEN);
    expect(logged).toBe(`${method} ${path.replace(TOKEN, '[redacted]')} HTTP/1.1`);
  });

  it('withholds the token when a query string or a trailing slash follows it', () => {
    // Defect caught: a pattern anchored on the end of the path, so the token
    // survives whenever anything follows it.
    expect(loggedRequestLine(`GET /verify/${TOKEN}?utm_source=mail HTTP/1.1`))
      .toBe('GET /verify/[redacted]?utm_source=mail HTTP/1.1');
    expect(loggedRequestLine(`GET /password/reset/${TOKEN}/ HTTP/2.0`))
      .toBe('GET /password/reset/[redacted]/ HTTP/2.0');
  });

  it('leaves every other request line exactly as it was', () => {
    // Defect caught: a pattern so broad it blanks ordinary paths, so the log
    // can no longer say which page was slow or failing.
    for (const line of [
      'GET /members/alice-example HTTP/1.1',
      'GET /password/reset HTTP/1.1',
      'POST /password/forgot HTTP/1.1',
      'GET /verify HTTP/1.1',
      'GET /events/2026-worlds HTTP/1.1',
    ]) {
      expect(loggedRequestLine(line)).toBe(line);
    }
  });
});

describe('nginx log_format main', () => {
  it('ends with the request time, the upstream response time and the request id, after the original fields', () => {
    // Defect caught: a slow-response investigation with no way to place the
    // time or to find the application lines of the same request, or the fields
    // inserted mid-line and every earlier field shifted.
    const fields = mainFormat.replace(/'\s+'/g, '').replace(/^'|'$/g, '');
    expect(fields).toMatch(/^\$remote_addr - \$remote_user \[\$time_local\] "\$loggable_request" \$status \$body_bytes_sent "\$http_referer" "\$http_user_agent" /);
    expect(fields).toMatch(/ \$request_time \$upstream_response_time \$request_id$/);
  });

  it('is the format the access log is written in', () => {
    expect(template).toMatch(/^\s*access_log \/var\/log\/nginx\/access\.log main;/m);
  });
});

describe('nginx request id', () => {
  it('sends its own request id to the application from every proxied location', () => {
    // Defect caught: a location that forwards the client's own header, or none,
    // so a request's application lines cannot be found from its access-log line.
    const proxied = template.split(/^\s*location /m).slice(1).filter((block) => block.includes('proxy_pass'));
    expect(proxied.length).toBeGreaterThan(0);
    for (const block of proxied) {
      expect(block, block.split('\n')[0]).toMatch(/proxy_set_header\s+X-Request-Id\s+\$request_id;/);
    }
  });
});
