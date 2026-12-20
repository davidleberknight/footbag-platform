// The markup every link that leaves the site carries, shared by the template
// helper and the renderers of stored Markdown (posts and governing documents):
// it opens in a new tab, carries the external-link class and, unless its text
// is the address itself, the trailing icon that tells a reader the link leaves
// the site.

export const EXTERNAL_LINK_ICON_SVG =
  '<svg class="external-link-icon" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" focusable="false">' +
  '<path d="M3 1h7a1 1 0 0 1 1 1v7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  '<path d="M11 1L5 7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  '<path d="M9 6v4a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>' +
  '</svg>';

/** True for an absolute web address; a site path or fragment is not external. */
export function isExternalHref(href: string): boolean {
  return /^https?:\/\//i.test(href.trim());
}

// An address as a reader writes it, so "example.com" is the text of
// https://www.example.com/.
export function bareAddress(text: string): string {
  return text.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '').toLowerCase();
}

/**
 * An external anchor. `href`, `rel` and `innerHtml` arrive already escaped;
 * `labelText` is the link's visible text, used only to decide the icon.
 */
export function externalAnchor(href: string, rel: string, innerHtml: string, labelText: string, rawHref: string): string {
  const icon = bareAddress(labelText) === bareAddress(rawHref) ? '' : EXTERNAL_LINK_ICON_SVG;
  return `<a href="${href}" target="_blank" rel="${rel}" class="external-link">${innerHtml}${icon}</a>`;
}
