// Handlebars helper for rendering user-supplied external URLs per
// DD §3.17. Always emits target="_blank" rel="nofollow noopener
// noreferrer" plus an external-link icon and a title attribute carrying
// the full URL. Direct <a href="{{url}}"> markup that bypasses this
// helper is the contract the validator + helper pair enforces.
//
// Usage: {{externalLink url}}
//        {{externalLink url label="Event Website"}}
//        {{externalLink url label="website" class="club-external-link"}}
//
// `label` and `class` are optional kwargs. The trailing ↗ icon tells a visitor
// the link leaves the site, so every labelled link carries it; a link whose own
// text is the address already says so and carries none.
//
// {{externalLinkIcon}} draws the icon alone, for the few links whose content is
// more than one plain label and so cannot go through the helper.
//
// Null/empty `url` returns the empty string so calling sites do not
// need to wrap with {{#if url}}.

import Handlebars from 'handlebars';

const ICON_SVG =
  '<svg class="external-link-icon" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false">' +
  '<path d="M3 1h7a1 1 0 0 1 1 1v7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  '<path d="M11 1L5 7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  '<path d="M9 6v4a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>' +
  '</svg>';

interface ExternalLinkOptions {
  hash?: { label?: string; class?: string };
}

export function externalLinkIconHelper(): Handlebars.SafeString {
  return new Handlebars.SafeString(ICON_SVG);
}

// An address as a reader writes it, so "example.com" is the text of
// https://www.example.com/.
function bareAddress(text: string): string {
  return text.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '').toLowerCase();
}

export function externalLinkHelper(
  url: unknown,
  options?: ExternalLinkOptions,
): Handlebars.SafeString | string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (trimmed.length === 0) return '';

  // Defense in depth: only http(s) may reach the rendered href. The
  // service-layer validator is the primary scheme gate, but some stored
  // external_url values (seeded club/event rows) never pass through it, so a
  // javascript:/data: scheme could otherwise render as a clickable link.
  // escapeExpression below neutralizes attribute breakout but not the scheme
  // itself; an unrecognized scheme renders nothing, matching the empty-URL
  // contract so callers need no extra guard.
  if (!/^https?:\/\//i.test(trimmed)) return '';

  const hash = options?.hash ?? {};
  const labelInput =
    typeof hash.label === 'string' && hash.label.trim().length > 0
      ? hash.label
      : trimmed;
  const extraClass =
    typeof hash.class === 'string' && hash.class.trim().length > 0
      ? hash.class.trim()
      : '';
  const labelIsAddress = bareAddress(labelInput) === bareAddress(trimmed);

  const escape = Handlebars.Utils.escapeExpression;
  const href = escape(trimmed);
  const title = escape(trimmed);
  const label = escape(labelInput);
  const className = extraClass ? `external-link ${escape(extraClass)}` : 'external-link';
  const iconHtml = labelIsAddress ? '' : ICON_SVG;

  const html =
    `<a href="${href}" target="_blank" rel="nofollow noopener noreferrer" ` +
    `title="${title}" class="${className}">${label}${iconHtml}</a>`;
  return new Handlebars.SafeString(html);
}
