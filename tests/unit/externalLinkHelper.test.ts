import { describe, it, expect } from 'vitest';
import Handlebars from 'handlebars';
import { externalLinkHelper } from '../../src/web/helpers/externalLink';

function render(url: unknown, hash: Record<string, unknown> = {}): string {
  const result = externalLinkHelper(url, { hash } as any);
  return result instanceof Handlebars.SafeString
    ? result.toString()
    : String(result);
}

describe('externalLinkHelper', () => {
  it('renders all required external-link attributes for a basic URL', () => {
    const html = render('https://example.com/');
    expect(html).toContain('href="https://example.com/"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="nofollow noopener noreferrer"');
    expect(html).toContain('title="https://example.com/"');
    expect(html).toContain('class="external-link"');
  });

  it('uses the URL as label when no label kwarg is given', () => {
    const html = render('https://example.com/');
    expect(html).toContain('>https://example.com/<');
  });

  it('honors the label kwarg', () => {
    const html = render('https://example.com/', { label: 'Event Website' });
    expect(html).toContain('>Event Website<');
    expect(html).not.toMatch(/>https:\/\/example\.com\/<\/a>/);
  });

  it('appends the class kwarg alongside the default external-link class', () => {
    const html = render('https://example.com/', { class: 'btn btn-outline event-external-link' });
    expect(html).toContain('class="external-link btn btn-outline event-external-link"');
  });

  it('includes an inline SVG icon with aria-hidden', () => {
    const html = render('https://example.com/', { label: 'Example' });
    expect(html).toContain('<svg');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="external-link-icon"');
  });

  it('escapes URL with quotes (XSS in href and title)', () => {
    const html = render('https://example.com/"><script>alert(1)</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&quot;');
  });

  it('escapes label kwarg', () => {
    const html = render('https://example.com/', { label: '<script>x</script>' });
    expect(html).not.toMatch(/<script>x<\/script>/);
    expect(html).toContain('&lt;script&gt;');
  });

  it('escapes class kwarg', () => {
    const html = render('https://example.com/', { class: 'foo" onclick="alert(1)' });
    expect(html).not.toContain('onclick="alert(1)"');
    expect(html).toContain('&quot;');
  });

  it('returns empty string for null URL', () => {
    expect(render(null)).toBe('');
  });

  it('returns empty string for undefined URL', () => {
    expect(render(undefined)).toBe('');
  });

  it('returns empty string for empty / whitespace URL', () => {
    expect(render('')).toBe('');
    expect(render('   ')).toBe('');
  });

  it('returns empty string for non-string URL', () => {
    expect(render(123 as unknown)).toBe('');
    expect(render({} as unknown)).toBe('');
  });

  it('falls back to URL when label kwarg is empty', () => {
    const html = render('https://example.com/', { label: '   ' });
    expect(html).toContain('>https://example.com/<');
  });

  // Defect caught: a named link leaves the site without saying so, or an
  // address shown as itself carries a mark that tells the reader nothing new.
  it('draws the icon on every named link, and none where the text is the address', () => {
    for (const label of [undefined, 'https://example.com/', 'example.com', 'WWW.Example.com']) {
      const html = render('https://www.example.com/', { label });
      expect(html, label).not.toContain('external-link-icon');
      expect(html).toContain('href="https://www.example.com/"');
      expect(html).toContain('rel="nofollow noopener noreferrer"');
    }
    for (const label of ['Example', 'example.com/rules', 'notexample.com']) {
      expect(render('https://www.example.com/', { label }), label).toContain('external-link-icon');
    }
  });

  it('returns a Handlebars SafeString so the template does not double-escape', () => {
    const result = externalLinkHelper('https://example.com/', { hash: {} } as any);
    expect(result).toBeInstanceOf(Handlebars.SafeString);
  });

  // Scheme allowlist: the helper is the last line of defense for stored
  // external_url values (e.g. seeded club/event rows) that never pass the
  // service-layer validator. A non-http(s) scheme must render nothing rather
  // than a clickable javascript:/data: link.
  it('returns empty string for a javascript: scheme URL', () => {
    expect(render('javascript:alert(document.cookie)')).toBe('');
    expect(render('  JavaScript:alert(1)  ')).toBe('');
  });

  it('returns empty string for a data: scheme URL', () => {
    expect(render('data:text/html,<script>alert(1)</script>')).toBe('');
  });

  it('returns empty string for other non-http(s) schemes and protocol-relative URLs', () => {
    expect(render('file:///etc/passwd')).toBe('');
    expect(render('ftp://example.com/x')).toBe('');
    expect(render('mailto:a@b.com')).toBe('');
    expect(render('//evil.com')).toBe('');
    expect(render('vbscript:msgbox(1)')).toBe('');
  });

  it('still renders http and https (case-insensitive scheme)', () => {
    expect(render('http://example.com/')).toContain('href="http://example.com/"');
    expect(render('HTTPS://example.com/')).toContain('href="HTTPS://example.com/"');
  });
});
