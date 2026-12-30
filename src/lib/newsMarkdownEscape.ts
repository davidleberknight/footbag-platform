// Kept apart from the news renderer, which reads the site's own address from the
// configuration: the persona seeder writes event news text too, and importing
// the configuration there would fix the database path before its caller sets it.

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
