/**
 * Neither what a member searched for nor the one-time code of an emailed link
 * reaches the log store through nginx's error log. That log writes the raw request into every request error and takes no
 * format, so its copy is masked by the log group's data protection policy as
 * each line is ingested, on staging and production alike.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design. The pattern is run here by JavaScript's own regular
 * expressions, so it keeps to syntax both engines read the same way.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const TREES = ['staging', 'production'] as const;

function maskingPolicy(environment: string) {
  const tf = readFileSync(resolve(__dirname, `../../terraform/${environment}/cloudwatch.tf`), 'utf-8');
  const body = (tf.match(/^resource "aws_cloudwatch_log_data_protection_policy" "nginx" \{([\s\S]*?)\n\}/m)?.[1] ?? '')
    .replace(/^\s*#.*$/gm, '');
  const patterns = new Map(
    // An HCL string escapes a backslash and a quote as a JSON string does.
    [...body.matchAll(/\{ Name = "([\w-]+)", Regex = ("(?:[^"\\]|\\.)*") \}/g)]
      .map(([, name, literal]) => [name, JSON.parse(literal) as string]),
  );
  const statement = (sid: string): string[] => {
    const list = body.match(new RegExp(`Sid\\s+= "${sid}"\\s+DataIdentifier = \\[([^\\]]*)\\]`))?.[1] ?? '';
    return [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  };
  return { body, patterns, audit: statement('audit'), redact: statement('redact') };
}

// Applies every pattern the de-identify statement names, as ingestion does: each
// match is replaced by asterisks.
function ingested(environment: string, line: string): string {
  const { patterns, redact } = maskingPolicy(environment);
  return redact.reduce(
    (text, name) => text.replace(new RegExp(patterns.get(name) ?? '(?!)', 'g'), (hit) => '*'.repeat(hit.length)),
    line,
  );
}

// Request errors as nginx 1.30 wrote them when its upstream refused the
// connection, captured from a local run of the real image on 2026-12-22, with
// the client address replaced.
const refused = (request: string, referrer?: string): string =>
  '2026/12/22 21:15:51 [error] 39#39: *1 connect() failed (111: Connection refused) while connecting to upstream, '
  + `client: 203.0.113.5, server: _, request: "GET ${request} HTTP/1.1", upstream: "http://127.0.0.1:3000${request}", host: "x"`
  + (referrer ? `, referrer: "${referrer}"` : '');

describe.each(TREES)('the %s nginx log group masks a searched name', (environment) => {
  it.each([
    ['first in the query', '/members?q=Fixture&page=2'],
    ['after another parameter', '/members?sort=a&q=Fixture%20Fixture'],
    ['inside the return address of the sign-in page', '/login?returnTo=%2Fmembers%3Fq%3DFixture&x=1'],
    ['later in that return address', '/login?returnTo=%2Fmembers%3Fpage%3D2%26q%3DFixture'],
    ['in a return address encoded twice', '/login?returnTo=%252Fmembers%253Fq%253DFixture'],
    ['as the audit log\'s member', '/admin/audit-log?category=auth&member=Fixture%20Fixture'],
    ['as the audit log\'s member in a return address', '/login?returnTo=%2Fadmin%2Faudit-log%3Fmember%3DFixture'],
    ['as the email log\'s recipient', '/admin/email-log?recipient=Fixture%40example.org&page=2'],
    ['as the email log\'s recipient in a return address', '/login?returnTo=%2Fadmin%2Femail-log%3Fpage%3D2%26recipient%3DFixture'],
  ])('%s, in the request, the upstream and the referring address', (_where, target) => {
    // Defect caught: a search made while the application restarts, readable in
    // the log store by anyone who can read the log group.
    const line = ingested(environment, refused(target, `https://www.example.org${target}`));
    expect(line).not.toContain('Fixture');
    expect(line, 'the rest of the line was lost').toContain(' HTTP/1.1", upstream: "http://127.0.0.1:3000/');
    expect(line).toContain('", host: "x", referrer: "https://www.example.org/');
  });

  it.each([
    ['a verification link', '/verify?t='],
    ['a password-reset link', '/password/reset?t='],
    ['an unsubscribe link', '/email/unsubscribe?t='],
    ['a link with a parameter before the code', '/verify?utm_source=mail&t='],
    ['a link inside the return address of the sign-in page', '/login?returnTo=%2Fverify%3Ft%3D'],
    ['a link in a return address encoded twice', '/login?returnTo=%252Fverify%253Ft%253D'],
  ])('and the code in %s', (_where, target) => {
    // Defect caught: a reset link opened while the application restarts, its
    // code readable in the log store and still able to change the password.
    const token = 'FIXTURE-token_' + 'aB3'.repeat(9) + 'xy';
    const line = ingested(environment, refused(target + token, `https://www.example.org${target}${token}`));
    expect(line).not.toContain('FIXTURE');
    expect(line).not.toContain('aB3');
    expect(line, 'the rest of the line was lost').toContain(' HTTP/1.1", upstream: "http://127.0.0.1:3000/');
    expect(line).toContain('", host: "x", referrer: "https://www.example.org/');
  });

  it('leaves a parameter that only ends in the code\'s name, and a code already redacted, as they were', () => {
    // Defect caught: a pattern broad enough to blank ordinary requests.
    for (const line of [
      refused('/events?type=net&tab=results&v=3&sort=date&x=t', 'https://www.example.org/events?type=net'),
      '203.0.113.5 - - [22/Dec/2026:21:15:51 +0000] "GET /verify?t=[redacted] HTTP/1.1" 502 150 "https://www.example.org/verify?t=[redacted]" "-" 0.000 0.000 9e4e',
    ]) {
      expect(ingested(environment, line)).toBe(line);
    }
  });

  it('leaves a request without a search, and an access-log line already redacted, as they were', () => {
    // Defect caught: a pattern broad enough to blank ordinary requests, or one
    // that masks the closing quote of a redacted field and so shifts every
    // later field of the access log.
    for (const line of [
      refused('/faq?query=kept&page=2', 'https://www.example.org/faq?query=kept'),
      '203.0.113.5 - - [22/Dec/2026:21:15:51 +0000] "GET /login?returnTo=%2Fmembers%3Fq%3D[redacted]&x=1 HTTP/1.1" 502 150 "https://www.example.org/members?q=[redacted]&x=1" "-" 0.000 0.000 9e4e',
    ]) {
      expect(ingested(environment, line)).toBe(line);
    }
  });

  it('still masks the account token, and names every pattern in both statements', () => {
    // Defect caught: one identifier taking the place of the other, or one
    // declared but left out of the statement that masks it.
    const token = 'FIXTURE-token_' + 'aB3'.repeat(9) + 'xy';
    expect(ingested(environment, refused(`/verify/${token}?q=Fixture`))).not.toMatch(/FIXTURE|Fixture/);
    const { patterns, audit, redact } = maskingPolicy(environment);
    expect([...patterns.keys()]).toEqual(['AccountLinkToken', 'LinkToken', 'SearchedName', 'SearchedMember', 'SearchedRecipient']);
    expect(audit).toEqual([...patterns.keys()]);
    expect(redact).toEqual([...patterns.keys()]);
  });

  it('masks what it finds, always, and in the log group nginx writes to', () => {
    // Defect caught: a policy that only reports its findings, that is attached
    // to another log group, or that a switch leaves out, each of which stores
    // the name in the clear.
    const { body } = maskingPolicy(environment);
    expect(body).toMatch(/Sid\s+= "redact"\s+DataIdentifier = \[[^\]]*\]\s+Operation\s+= \{ Deidentify = \{ MaskConfig = \{\} \} \}/);
    expect(body).toMatch(/^\s*log_group_name\s*=\s*aws_cloudwatch_log_group\.nginx\.name\s*$/m);
    expect(body).not.toMatch(/^\s*(count|for_each)\s*=/m);
  });

  it.each(['LinkToken', 'SearchedName', 'SearchedMember', 'SearchedRecipient'])('writes the %s pattern in the characters and length the log service accepts', (name) => {
    // Defect caught: a pattern the service refuses, found only when the apply
    // fails; it takes no "&", "%" or parenthesis, and 200 characters at most.
    const pattern = maskingPolicy(environment).patterns.get(name) ?? '';
    expect(pattern).toMatch(/^[A-Za-z0-9_#=@/;,\- '"^$?[\]{}|\\*+.]{1,200}$/);
  });
});
