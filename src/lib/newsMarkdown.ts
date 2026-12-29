/**
 * Renders a news item's Markdown body to the HTML a news page shows.
 *
 * News bodies are Markdown an administrator or member pasted on the site, so
 * unlike the committed rules and governance documents they are not trusted.
 * The allowlist is met by construction, through this module's own `Marked`
 * instance (never the shared global the committed-document loaders use, whose
 * raw HTML must keep rendering):
 *
 * - Raw HTML, block or inline, renders escaped, as the literal text typed.
 * - A link renders only for an http or https address or a site path; any other
 *   address (a script, data or mail scheme, a protocol-relative address)
 *   renders as its text alone. A link's Markdown title is not rendered.
 *   Every link carries `noopener noreferrer`; a
 *   member's post adds `ugc nofollow`, Google's marking for user-generated
 *   links. A link to another site opens in a new tab with the external-link
 *   class and icon, as every link that leaves the site does.
 * - Images render as their alt text and tables as their source text: posts
 *   carry text only.
 * - A level-1 heading renders as level 2, because the page's title is its one
 *   level-1 heading. A task-list checkbox renders as `[x]` or `[ ]` text.
 *
 * Every other construct is Markdown's own (paragraphs, emphasis, lists, block
 * quotes, code, rules), whose text marked escapes. The result is named into a
 * `*Html` view-model field by the caller.
 *
 * The same body also reduces to plain text, for a list entry's excerpt and a
 * page's meta description: the words the rendered body shows, without markup.
 */
import { Marked, type Token, type Tokens } from 'marked';
import { externalAnchor, isExternalHref } from './externalLinkMarkup';

export interface NewsMarkdownOptions {
  /** True for a Community post: a member's words, whose links are marked as user content. */
  memberAuthored: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' };

function characterOf(codePoint: number): string {
  const isCharacter = codePoint > 0 && codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff);
  return isCharacter ? String.fromCodePoint(codePoint) : '\uFFFD';
}

/**
 * The words in a text, code or image token, whose text marked has already
 * HTML-escaped. One pass, so an entity the author typed inside code comes back
 * as typed. The result is plain text: it is escaped again wherever it is drawn.
 */
function unescapeTokenText(text: string): string {
  return text.replace(
    /&(?:(amp|lt|gt|quot)|#(\d+)|#[xX]([\da-fA-F]+));/g,
    (_entity: string, name?: string, decimal?: string, hex?: string) => {
      if (name !== undefined) return NAMED_ENTITIES[name];
      return characterOf(decimal !== undefined ? parseInt(decimal, 10) : parseInt(hex ?? '', 16));
    },
  );
}

// An absolute web address, or a path on this site. A second slash or a
// backslash after the first would make a protocol-relative address.
const ALLOWED_HREF = /^(?:https?:\/\/[^\s]+|\/(?![\/\\])[^\s]*)$/i;

function safeHref(href: string): string | null {
  const trimmed = href.trim();
  if (!ALLOWED_HREF.test(trimmed)) return null;
  try {
    return encodeURI(trimmed).replace(/%25/g, '%');
  } catch {
    return null;
  }
}

function buildRenderer(memberAuthored: boolean): Marked {
  const rel = memberAuthored ? 'ugc nofollow noopener noreferrer' : 'noopener noreferrer';
  return new Marked({
    gfm: true,
    breaks: false,
    renderer: {
      html({ text }: Tokens.HTML | Tokens.Tag): string {
        return escapeHtml(text);
      },
      // A link's Markdown title is dropped: a tooltip adds nothing to a text
      // post, and one attribute fewer is one less place for markup to hide.
      link({ href, tokens }: Tokens.Link): string {
        const inner = this.parser.parseInline(tokens);
        const target = safeHref(href);
        if (target === null) return inner;
        if (isExternalHref(target)) {
          return externalAnchor(escapeHtml(target), rel, inner, tokens.map(tokenText).join(''), target);
        }
        return `<a href="${escapeHtml(target)}" rel="${rel}">${inner}</a>`;
      },
      image({ text }: Tokens.Image): string {
        return escapeHtml(unescapeTokenText(text));
      },
      heading({ tokens, depth }: Tokens.Heading): string {
        const level = Math.max(depth, 2);
        return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>\n`;
      },
      table({ raw }: Tokens.Table): string {
        return `<p>${escapeHtml(raw.trim())}</p>\n`;
      },
      checkbox({ checked }: Tokens.Checkbox): string {
        return checked ? '[x]' : '[ ]';
      },
    },
  });
}

const newsRenderer = buildRenderer(false);
const communityRenderer = buildRenderer(true);

// Every ASCII punctuation character Markdown can read as syntax, including
// the dots, colons and at signs a bare web or mail address is recognised by.
const MARKDOWN_PUNCTUATION = /[\\`*_{}[\]()<>#+\-.!|~&:@^=$%"']/g;

/**
 * Text a person typed elsewhere (an event's title or location), escaped for
 * placing inside a news body, so it renders exactly as typed: never as
 * emphasis, a heading, a list, raw HTML or a link. Markdown reads each
 * escape back as its own character, so the rendered body and its plain-text
 * form show the original text. Line breaks become spaces, keeping the text
 * inside its sentence.
 */
export function escapeNewsMarkdown(text: string): string {
  return text.replace(/\s+/g, ' ').replace(MARKDOWN_PUNCTUATION, (ch) => `\\${ch}`);
}

export function renderNewsMarkdown(markdown: string, options: NewsMarkdownOptions): string {
  const renderer = options.memberAuthored ? communityRenderer : newsRenderer;
  return renderer.parse(markdown, { async: false }) as string;
}

// The words a token shows, under the same rules the renderer draws it by: raw
// HTML and a table as the text typed, an image as its alt text, a link as its
// words, a checkbox as nothing. Blocks are separated by a space.
function tokenText(token: Token): string {
  switch (token.type) {
    case 'space':
    case 'hr':
    case 'checkbox':
      return '';
    case 'br':
      return ' ';
    // An escape's own text is HTML-escaped already; the reader sees the
    // character after the backslash.
    case 'escape':
      return (token as Tokens.Escape).raw.slice(1);
    case 'table':
      return (token as Tokens.Table).raw;
    case 'list':
      return (token as Tokens.List).items.map(tokenText).join(' ');
    case 'image':
      return unescapeTokenText((token as Tokens.Image).text);
    case 'codespan':
      return unescapeTokenText((token as Tokens.Codespan).text);
    default: {
      const children = (token as { tokens?: Token[] }).tokens;
      if (children && children.length > 0) return children.map(tokenText).join('');
      const text = (token as { text?: string }).text;
      if (typeof text !== 'string') return '';
      // Raw HTML and a code block keep the text as typed; only running text
      // arrives escaped.
      return token.type === 'text' ? unescapeTokenText(text) : text;
    }
  }
}

/**
 * A news body as plain text: the words a reader sees, with no Markdown syntax
 * and no markup, on one line. Meant for escaped output, never as HTML.
 */
export function newsMarkdownToPlainText(markdown: string): string {
  const blocks = newsRenderer.lexer(markdown).map(tokenText);
  return blocks.join(' ').replace(/\s+/g, ' ').trim();
}

export const NEWS_EXCERPT_MAX_LENGTH = 200;

/**
 * The opening of a news body as plain text, for a list entry: the whole text
 * when it fits, otherwise cut at the last word boundary within the limit and
 * closed with an ellipsis. Lengths count characters, not bytes.
 */
export function newsExcerpt(markdown: string, max: number = NEWS_EXCERPT_MAX_LENGTH): string {
  const text = newsMarkdownToPlainText(markdown);
  const chars = [...text];
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max).join('');
  const lastSpace = cut.lastIndexOf(' ');
  const head = lastSpace > 0 ? cut.slice(0, lastSpace) : cut;
  return `${head.replace(/[\s.,;:!?]+$/, '')}…`;
}
