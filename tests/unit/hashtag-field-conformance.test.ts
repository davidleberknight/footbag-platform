/**
 * Every field where a person types a hashtag or a profile URL declares what kind
 * of hashtag it takes, and the template holding it carries the one explanation
 * of how hashtags are made, with its link to the guide on the browse page.
 *
 * The kind is what the shared scripts read to apply the right rule at the point
 * of entry (the fixed prefix of a club or event field, the hashtags only the
 * platform applies in a media tag field). A field added without it gets none of
 * that, and a newcomer typing into it finds no explanation and no link.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const VIEWS_DIR = path.resolve(__dirname, '..', '..', 'src', 'views');

// The form field names that carry a hashtag or a profile URL somewhere.
const HASHTAG_FIELD_NAMES = new Set([
  'slug', 'tags', 'criteriaTags', 'excludeTags', 'galleryExcludeTags', 'tag', 'exclude', 'hashtag', 'hashtag_slug',
]);

const KINDS = new Set(['event', 'club', 'profile', 'tags', 'query', 'filter', 'lookup']);

// Templates whose `slug` field is a freestyle reference address, not a hashtag:
// the folding rule and the explanation do not apply to them.
const NOT_HASHTAG_TEMPLATES = new Set([
  'admin/freestyle-glossary-term-form.hbs',
  'admin/freestyle-operator-form.hbs',
  'admin/freestyle-modifiers.hbs',
  'admin/freestyle-set-form.hbs',
]);

function templates(): string[] {
  return readdirSync(VIEWS_DIR, { recursive: true })
    .filter((p): p is string => typeof p === 'string' && p.endsWith('.hbs'))
    .map((p) => p.split(path.sep).join('/'))
    .sort();
}

interface Field { name: string; kind: string | null }

function hashtagFields(src: string): Field[] {
  const fields: Field[] = [];
  for (const m of src.matchAll(/<(input|textarea)\b[^>]*>/g)) {
    const tag = m[0];
    if (/type="(hidden|checkbox|radio|submit)"/.test(tag)) continue;
    const name = /\sname="([^"]+)"/.exec(tag)?.[1];
    if (!name || !HASHTAG_FIELD_NAMES.has(name)) continue;
    fields.push({ name, kind: /data-hashtag-kind="([^"]+)"/.exec(tag)?.[1] ?? null });
  }
  return fields;
}

describe('hashtag entry fields', () => {
  const scanned = templates()
    .filter((t) => !NOT_HASHTAG_TEMPLATES.has(t))
    .map((t) => ({ t, src: readFileSync(path.join(VIEWS_DIR, t), 'utf8') }))
    .map(({ t, src }) => ({ t, src, fields: hashtagFields(src) }))
    .filter(({ fields }) => fields.length > 0);

  // Guards the scan itself: a pattern that matched nothing would pass every
  // assertion below. These are fields the scan must find.
  it('finds the hashtag fields of the forms that take them', () => {
    const found = scanned.map(({ t }) => t);
    for (const t of ['events/create.hbs', 'clubs/create.hbs', 'auth/register.hbs', 'partials/share-media-form.hbs']) {
      expect(found, t).toContain(t);
    }
  });

  // Defect caught: a hashtag field added without a kind gets no rule at the
  // point of entry, so a pasted prefix or a reserved hashtag reaches the server.
  it('declares a known kind on every field', () => {
    const missing = scanned.flatMap(({ t, fields }) =>
      fields.filter((f) => !f.kind || !KINDS.has(f.kind)).map((f) => `${t}: ${f.name} (${f.kind ?? 'none'})`));
    expect(missing).toEqual([]);
  });

  // Defect caught: a newcomer typing a hashtag finds no explanation of the rule
  // and no link to learn more. The browse page carries the full guide itself.
  it('carries the shared explanation, or the guide it links to, in every template holding such a field', () => {
    const without = scanned
      .filter(({ src }) => !src.includes('{{> hashtag-slug-help') && !src.includes('id="browse-tags-help-heading"'))
      .map(({ t }) => t);
    expect(without).toEqual([]);
  });

  // Defect caught: the newcomer's link leads to a heading that is not there.
  it('links the explanation to the hashtag guide the browse page carries', () => {
    const help = readFileSync(path.join(VIEWS_DIR, 'partials/hashtag-slug-help.hbs'), 'utf8');
    const target = /href="\/media\/browse#([^"]+)"/.exec(help)?.[1];
    expect(target).toBeTruthy();
    const browse = readFileSync(path.join(VIEWS_DIR, 'media/browse.hbs'), 'utf8');
    expect(browse).toContain(`id="${target}"`);
  });
});
