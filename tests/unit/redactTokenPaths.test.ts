import { describe, it, expect } from 'vitest';
import { redactTokenPaths } from '../../src/lib/redactTokenPaths';

// Contract: the debug-level request logger must not capture single-use
// tokens from any token-bearing route. A leaked debug log would otherwise
// let a reader replay the token and take over the associated account or
// password change.

describe('redactTokenPaths', () => {
  it('strips the token segment from /verify/:token', () => {
    expect(redactTokenPaths('/verify/abc123')).toBe('/verify/[redacted]');
  });

  it('strips the token segment from /password/reset/:token', () => {
    expect(redactTokenPaths('/password/reset/xyz789')).toBe('/password/reset/[redacted]');
  });

  it('preserves the query string after the redacted token', () => {
    expect(redactTokenPaths('/verify/abc123?from=email')).toBe('/verify/[redacted]?from=email');
    expect(redactTokenPaths('/password/reset/xyz789?next=/members'))
      .toBe('/password/reset/[redacted]?next=/members');
  });

  it('preserves the fragment after the redacted token', () => {
    expect(redactTokenPaths('/verify/abc123#intro')).toBe('/verify/[redacted]#intro');
    expect(redactTokenPaths('/password/reset/xyz789#help'))
      .toBe('/password/reset/[redacted]#help');
  });

  it('leaves paths without a token segment untouched', () => {
    expect(redactTokenPaths('/')).toBe('/');
    expect(redactTokenPaths('/members/foo')).toBe('/members/foo');
    expect(redactTokenPaths('/verify')).toBe('/verify');
    expect(redactTokenPaths('/verify/')).toBe('/verify/');
    expect(redactTokenPaths('/password/reset')).toBe('/password/reset');
  });

  it('does not redact token-like segments on unrelated paths', () => {
    expect(redactTokenPaths('/members/verify/abc123')).toBe('/members/verify/abc123');
    expect(redactTokenPaths('/history/password/reset/xyz789'))
      .toBe('/history/password/reset/xyz789');
  });

  it('does not touch subsequent path segments under any token-bearing route', () => {
    // Only the single-segment :token is redacted; any trailing path is kept.
    expect(redactTokenPaths('/verify/abc123/extra')).toBe('/verify/[redacted]/extra');
    expect(redactTokenPaths('/password/reset/xyz789/extra'))
      .toBe('/password/reset/[redacted]/extra');
  });

  it('handles URL-encoded and unicode token bytes', () => {
    expect(redactTokenPaths('/verify/%E2%9C%93abc')).toBe('/verify/[redacted]');
    expect(redactTokenPaths('/password/reset/tok%C3%A9n')).toBe('/password/reset/[redacted]');
  });

  // Member-search query strings were logged verbatim, so a reader of
  // debug-level CloudWatch logs could observe who searched for whom; query
  // strings must be anonymized before persistence.
  describe('PII query-string redaction', () => {
    it('redacts q= as the first query parameter', () => {
      expect(redactTokenPaths('/members/alice?q=Jane'))
        .toBe('/members/alice?q=[redacted]');
    });

    it('redacts q= when preceded by another query parameter', () => {
      expect(redactTokenPaths('/members/alice?page=2&q=Jane+Smith'))
        .toBe('/members/alice?page=2&q=[redacted]');
    });

    it('preserves the parameter name and surrounding query string', () => {
      expect(redactTokenPaths('/members?q=Jane&page=2'))
        .toBe('/members?q=[redacted]&page=2');
    });

    it('redacts a URL-encoded q value', () => {
      expect(redactTokenPaths('/members?q=Jane%20Smith'))
        .toBe('/members?q=[redacted]');
    });

    it('leaves an empty q value redacted (the parameter is present)', () => {
      // Empty value is still a query-shape signal worth normalizing.
      expect(redactTokenPaths('/members?q=')).toBe('/members?q=[redacted]');
    });

    it('does not redact other query parameters that happen to share a prefix', () => {
      // Only `q=`, not `query=` or `qid=`.
      expect(redactTokenPaths('/members?query=Jane'))
        .toBe('/members?query=Jane');
      expect(redactTokenPaths('/members?qid=42'))
        .toBe('/members?qid=42');
    });

    it('redacts q= even on a token-bearing route after path redaction', () => {
      expect(redactTokenPaths('/verify/abc123?q=Jane'))
        .toBe('/verify/[redacted]?q=[redacted]');
    });

    it('leaves the fragment untouched after q= redaction', () => {
      expect(redactTokenPaths('/members?q=Jane#hash'))
        .toBe('/members?q=[redacted]#hash');
    });

    // Defect caught: the member an administrator looked up in the audit log, or
    // the address looked up in the email log, written to the error log.
    it('redacts the audit log member and the email log recipient, and nothing named like them', () => {
      expect(redactTokenPaths('/admin/audit-log?member=Jane+Smith&page=2'))
        .toBe('/admin/audit-log?member=[redacted]&page=2');
      expect(redactTokenPaths('/admin/email-log?status=failed&recipient=jane%40example.org'))
        .toBe('/admin/email-log?status=failed&recipient=[redacted]');
      expect(redactTokenPaths('/x?members=1&recipients=2')).toBe('/x?members=1&recipients=2');
    });

    // Defect caught: a search made while signed out, whose address the sign-in
    // page carries percent-encoded, written to the error log from there.
    it('redacts a search inside the return address of the sign-in page', () => {
      expect(redactTokenPaths('/login?returnTo=%2Fmembers%3Fq%3DJane%26page%3D2&x=1'))
        .toBe('/login?returnTo=%2Fmembers%3Fq%3D[redacted]&x=1');
      expect(redactTokenPaths('/login?returnTo=%2Fadmin%2Femail-log%3Fpage%3D2%26recipient%3DJane'))
        .toBe('/login?returnTo=%2Fadmin%2Femail-log%3Fpage%3D2%26recipient%3D[redacted]');
    });

    it('redacts the SNS feedback webhook secret key parameter', () => {
      expect(redactTokenPaths('/email/unsubscribe?key=super-secret-value'))
        .toBe('/email/unsubscribe?key=[redacted]');
    });

    it('does not redact parameters that merely share the key prefix', () => {
      expect(redactTokenPaths('/events?keyword=worlds'))
        .toBe('/events?keyword=worlds');
    });

    // Defect caught: an error while serving an unsubscribe link writes the
    // link's signed token to the error log, where anyone reading the logs can
    // replay it to change that member's mail preferences.
    it('redacts the token an unsubscribe link carries, and only that parameter', () => {
      expect(redactTokenPaths('/email/unsubscribe?t=signed.token.value'))
        .toBe('/email/unsubscribe?t=[redacted]');
      expect(redactTokenPaths('/events?type=net&tab=results'))
        .toBe('/events?type=net&tab=results');
    });
  });
});
