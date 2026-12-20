import fs from 'fs';
import path from 'path';
import { Marked, type Tokens } from 'marked';
import { externalAnchor, isExternalHref } from './externalLinkMarkup';

export interface ParsedIfpaDoc {
  slug: string;
  title: string;
  bodyHtml: string;
  headings: { id: string; text: string }[];
}

const IFPA_DIR = path.join(process.cwd(), 'ifpa');

const DOC_FILES: { file: string; slug: string; title: string }[] = [
  { file: 'IFPAMembershipStructure_2026.md', slug: 'membership-structure', title: 'IFPA Membership Rules' },
  { file: 'BYLAWS.md',                       slug: 'bylaws',               title: 'IFPA Bylaws' },
  { file: 'ArticlesOfIncorporation.md',      slug: 'articles',             title: 'Articles of Incorporation' },
  { file: 'SanctioningGuidelines.md',        slug: 'sanctioning-guidelines', title: 'Requirements and Guidelines for IFPA Event Sanctioning' },
];

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function addAnchorIds(html: string): string {
  return html.replace(
    /<(h[1-6])>([\s\S]*?)<\/\1>/g,
    (_match, tag, inner) => {
      const text = inner.replace(/<[^>]+>/g, '');
      const id = slugifyHeading(text);
      return `<${tag} id="${id}">${inner}</${tag}>`;
    },
  );
}

function extractHeadings(html: string): { id: string; text: string }[] {
  const headings: { id: string; text: string }[] = [];
  const re = /<h2[^>]*id="([^"]+)"[^>]*>([^<]+)<\/h2>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    headings.push({ id: m[1]!, text: m[2]! });
  }
  return headings;
}

// The page renders the document's title as its one h1, so a top-level heading
// inside the document body (the document naming itself) ranks one level below
// it. Only the tag changes; the heading's text and attributes stay as written.
function demoteBodyH1(html: string): string {
  return html
    .replace(/<h1(\s[^>]*)?>/g, (_m, attrs: string | undefined) => `<h2${attrs ?? ''}>`)
    .replace(/<\/h1>/g, '</h2>');
}

function escapeAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// The documents are IFPA's own committed text, so their raw HTML renders as
// written. A link to another site carries the site's external-link markup;
// the documents are the association's own words, so their links are not
// marked nofollow.
const ifpaMarked = new Marked({
  renderer: {
    link({ href, tokens }: Tokens.Link): string | false {
      if (!isExternalHref(href)) return false;
      const inner = this.parser.parseInline(tokens);
      const text = inner.replace(/<[^>]+>/g, '');
      return externalAnchor(escapeAttr(href), 'noopener noreferrer', inner, text, href);
    },
  },
});

let cache: Map<string, ParsedIfpaDoc> | null = null;

function buildCache(): Map<string, ParsedIfpaDoc> {
  const map = new Map<string, ParsedIfpaDoc>();
  for (const entry of DOC_FILES) {
    const filePath = path.join(IFPA_DIR, entry.file);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    const rawHtml = ifpaMarked.parse(raw, { async: false }) as string;
    const html = addAnchorIds(rawHtml);
    map.set(entry.slug, {
      slug: entry.slug,
      title: entry.title,
      bodyHtml: demoteBodyH1(html),
      // Read before the demotion, so the table of contents lists the
      // document's sections and never its own title.
      headings: extractHeadings(html),
    });
  }
  return map;
}

function loadIfpaDocs(): Map<string, ParsedIfpaDoc> {
  if (!cache) cache = buildCache();
  return cache;
}

export function getIfpaDocs(): ParsedIfpaDoc[] {
  return [...loadIfpaDocs().values()];
}

export function getIfpaDoc(slug: string): ParsedIfpaDoc | undefined {
  return loadIfpaDocs().get(slug);
}
