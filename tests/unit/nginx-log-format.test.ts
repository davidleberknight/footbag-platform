/**
 * The nginx access log carries each request's timing.
 *
 * The origin-latency alarm reads CloudFront, which cannot say whether a slow
 * response was spent in nginx or in the app; the access log's two timing
 * fields can. The request id after them is the one the application writes on
 * its own lines. Appended rather than inserted, so a reader of the earlier
 * fields keeps its positions.
 *
 * It never carries an account token or what a member searched for.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const template = readFileSync(resolve(__dirname, '../../docker/nginx/nginx.conf.template'), 'utf8');
const mainFormat = template.match(/log_format main ([\s\S]*?);/)?.[1] ?? '';

// The maps that rewrite a value before it is logged, read from the template and
// keyed by the variable each one sets.
const maps = new Map(
  [...template.matchAll(/^\s*map \$(\w+) \$(\w+) \{([\s\S]*?)\n\s*\}/gm)]
    .map(([, source, target, body]) => [target, { source, body }]),
);

// Works out a logged variable the way nginx does. An exact entry wins, then the
// first matching regex entry, its value expanded with the named captures;
// otherwise the default, which is the source unchanged. A source that is itself
// set by a map is worked out first.
function logged(variable: string, raw: string): string {
  const map = maps.get(variable);
  if (!map) return raw;
  const value = logged(map.source, raw);
  const entries = [...map.body.matchAll(/^\s*"([^"]*)"\s+"([^"]+)";/gm)];
  const exact = entries.find(([, key]) => key === value);
  if (exact) return exact[2];
  for (const [, key, result] of entries) {
    const match = key.startsWith('~') ? new RegExp(key.slice(1)).exec(value) : null;
    if (match) return result.replace(/\$\{(\w+)\}/g, (_, name: string) => match.groups?.[name] ?? '');
  }
  expect(map.body).toMatch(new RegExp(`^\\s*default\\s+\\$${map.source};`, 'm'));
  return value;
}

const loggedRequestLine = (requestLine: string): string => logged('loggable_request', requestLine);
const loggedReferer = (referer: string): string => logged('loggable_referer', referer);

// The account-token shape: 43 base64url characters, mixing cases, digits, '-' and '_'.
const TOKEN = 'FIXTURE-token_' + 'aB3'.repeat(9) + 'xy';

describe('nginx access log: account tokens', () => {
  it('logs the rewritten request line, not the raw one', () => {
    // Defect caught: the map exists but the log format still writes $request,
    // so every verify and reset link reaches CloudWatch with its token.
    expect(mainFormat).toContain('"$loggable_request"');
    expect(mainFormat).not.toMatch(/"\$request"/);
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

  it.each([
    ['alone', 't=TOKEN', 't=[redacted]'],
    ['with a parameter after it', 't=TOKEN&x=1', 't=[redacted]&x=1'],
    ['with a parameter before it', 'utm_source=mail&t=TOKEN', 'utm_source=mail&t=[redacted]'],
    ['given twice', 't=TOKEN&x=1&t=TOKEN', 't=[redacted]'],
    ['with its own name percent-encoded', '%74=TOKEN', '%74=[redacted]'],
    ['inside a return address', 'returnTo=%2Fverify%3Ft%3DTOKEN&x=1', 'returnTo=%2Fverify%3Ft%3D[redacted]&x=1'],
  ])('withholds the token a link carries in its query %s, from the request line and the referring address', (_where, query, kept) => {
    // Defect caught: the code kept out of the path, which the CDN's log
    // records, only to be written whole by this one.
    const raw = query.replaceAll('TOKEN', TOKEN);
    for (const path of ['/verify', '/password/reset', '/email/unsubscribe']) {
      expect(loggedRequestLine(`GET ${path}?${raw} HTTP/1.1`)).toBe(`GET ${path}?${kept} HTTP/1.1`);
      expect(loggedRequestLine(`POST ${path}?${raw} HTTP/1.1`)).toBe(`POST ${path}?${kept} HTTP/1.1`);
      expect(loggedReferer(`https://www.example.org${path}?${raw}`)).toBe(`https://www.example.org${path}?${kept}`);
    }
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

describe('nginx access log: searched names', () => {
  // Each query beside what the log may hold of it. The request line and the
  // referring address carry the same query, so both are held to every row.
  const QUERIES: [string, string, string][] = [
    ['alone', 'q=Fixture', 'q=[redacted]'],
    ['first, with a parameter after it', 'q=Fixture&page=2', 'q=[redacted]&page=2'],
    ['last', 'sort=name&q=Fixture', 'sort=name&q=[redacted]'],
    ['between two others', 'sort=name&q=Fixture&page=2', 'sort=name&q=[redacted]&page=2'],
    ['holding encoded separators', 'q=Fix%26ture%3DFixture%20Fixture+Fixture&page=2', 'q=[redacted]&page=2'],
    ['holding an equals sign', 'q=a=Fixture', 'q=[redacted]'],
    ['with its own name percent-encoded', '%71=Fixture&page=2', '%71=[redacted]&page=2'],
    ['given twice', 'q=Fixture&page=2&q=Fixture&sort=name', 'q=[redacted]&sort=name'],
    ['given three times', 'q=Fixture&q=Fixture&%71=Fixture', 'q=[redacted]'],
    ['inside a return address', 'returnTo=%2Fmembers%3Fq%3DFixture%26page%3D2&x=1', 'returnTo=%2Fmembers%3Fq%3D[redacted]&x=1'],
    ['later in a return address, lower-case hex', 'returnTo=%2fmembers%3fpage%3d2%26q%3dFixture', 'returnTo=%2fmembers%3fpage%3d2%26q%3d[redacted]'],
    ['inside a return address encoded twice', 'returnTo=%252Fmembers%253Fq%253DFixture', 'returnTo=%252Fmembers%253Fq%253D[redacted]'],
    ['of the audit log by member', 'member=Fixture&category=auth', 'member=[redacted]&category=auth'],
    ['of the email log by recipient', 'status=failed&recipient=Fixture%40example.org', 'status=failed&recipient=[redacted]'],
    ['by recipient inside a return address', 'returnTo=%2Fadmin%2Femail-log%3Frecipient%3DFixture%26page%3D2&x=1', 'returnTo=%2Fadmin%2Femail-log%3Frecipient%3D[redacted]&x=1'],
  ];

  it.each(QUERIES)('withholds a search %s', (_where, query, kept) => {
    // Defect caught: the name one member searched for readable by anyone who
    // can read the log group, from the search itself, from the next page the
    // browser asks for, or from the sign-in page it was sent to.
    expect(loggedRequestLine(`GET /members?${query} HTTP/1.1`)).toBe(`GET /members?${kept} HTTP/1.1`);
    expect(loggedReferer(`https://www.example.org/members?${query}`)).toBe(`https://www.example.org/members?${kept}`);
  });

  it('withholds all of a search sent with a bare space in it', () => {
    // Defect caught: a surname left behind because the value was taken to end
    // at the first space; nginx refuses such a request but still logs it.
    expect(loggedRequestLine('GET /members?q=Fixture Surname HTTP/1.1')).toBe('GET /members?q=[redacted] HTTP/1.1');
    expect(loggedRequestLine('GET /members?q=Fixture Surname')).toBe('GET /members?q=[redacted]');
  });

  it('withholds both the account token and the search from a request that has both', () => {
    // Defect caught: one redaction taking the place of the other, so a request
    // that needs both keeps one of the two values.
    expect(loggedRequestLine(`GET /verify/${TOKEN}?q=Fixture&page=2 HTTP/1.1`))
      .toBe('GET /verify/[redacted]?q=[redacted]&page=2 HTTP/1.1');
  });

  it('leaves every query without a search exactly as it was', () => {
    // Defect caught: a pattern that takes any parameter ending in the letter,
    // so the log can no longer say what was asked for.
    for (const target of ['/members?faq=1&page=2', '/members?query=x', '/q=1', '/members?page=q', '/faq', '/css/style.css?v=3fq9', '/x?members=1&recipients=2', '/events?type=net&tab=results&sort=date&x=t']) {
      expect(loggedRequestLine(`GET ${target} HTTP/1.1`)).toBe(`GET ${target} HTTP/1.1`);
      expect(loggedReferer(`https://www.example.org${target}`)).toBe(`https://www.example.org${target}`);
    }
  });

  it('logs the rewritten referring address, and a dash when there is none', () => {
    // Defect caught: the map exists but the format still writes the raw header,
    // or a request without the header leaves an empty field where every reader
    // of the log expects a dash.
    expect(mainFormat).toContain('"$loggable_referer"');
    expect(mainFormat).not.toContain('$http_referer');
    expect(loggedReferer('')).toBe('-');
  });
});

describe('nginx log_format main', () => {
  it('ends with the request time, the upstream response time and the request id, after the original fields', () => {
    // Defect caught: a slow-response investigation with no way to place the
    // time or to find the application lines of the same request, or the fields
    // inserted mid-line and every earlier field shifted.
    const fields = mainFormat.replace(/'\s+'/g, '').replace(/^'|'$/g, '');
    expect(fields).toMatch(/^\$remote_addr - \$remote_user \[\$time_local\] "\$loggable_request" \$status \$body_bytes_sent "\$loggable_referer" "\$http_user_agent" /);
    expect(fields).toMatch(/ \$request_time \$upstream_response_time \$request_id$/);
  });

  it('is the format the access log is written in', () => {
    expect(template).toMatch(/^\s*access_log \/var\/log\/nginx\/access\.log main;/m);
  });
});

describe('nginx logs: nowhere else to write a searched name', () => {
  const directives = (name: string): string[] =>
    [...template.matchAll(new RegExp(`^\\s*${name}\\s+([^;]*);`, 'gm'))].map((m) => m[1].replace(/\s+/g, ' '));

  it('writes no field beyond the agreed ones', () => {
    // Defect caught: the raw address added among the later fields to help an
    // investigation, which puts every searched name back in the log store.
    expect([...mainFormat.matchAll(/\$\w+/g)].map(([name]) => name)).toEqual([
      '$remote_addr', '$remote_user', '$time_local', '$loggable_request', '$status', '$body_bytes_sent',
      '$loggable_referer', '$http_user_agent', '$request_time', '$upstream_response_time', '$request_id',
    ]);
  });

  it('writes every access log in that one format, or not at all', () => {
    // Defect caught: a location given an access log of its own in the built-in
    // format, or a second format beside this one, each of which holds the raw
    // request line and referring address.
    expect(directives('log_format').map((format) => format.split(' ')[0])).toEqual(['main']);
    expect(directives('access_log').filter((target) => target !== 'off')).toEqual(['/var/log/nginx/access.log main']);
  });

  it('keeps the error log to one, at the level whose lines the log store masks', () => {
    // Defect caught: a more talkative level left on after an investigation,
    // which writes request details in shapes the masking was never held to.
    expect(directives('error_log')).toEqual(['/var/log/nginx/error.log warn']);
  });

  it('withholds all of a search from a referring address with a bare space in it', () => {
    // Defect caught: a surname left behind because the value was taken to end
    // at the first space, in the one field no HTTP version follows.
    expect(loggedReferer('https://www.example.org/members?q=Fixture Surname')).toBe('https://www.example.org/members?q=[redacted]');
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
