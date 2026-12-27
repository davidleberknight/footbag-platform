/**
 * The Enter key holds no surprises on any form.
 *
 * Enter in a text box presses the form's first submit button, so that button
 * must be one the person can see and one that is safe to press. A script may
 * react to Enter only in a box with a step of its own to finish before the form
 * is sent, and never sends the form itself.
 *
 * The lists below are the reviewed state of the site. A form with several
 * buttons, or a script that listens for keys, joins one only after somebody has
 * judged what Enter does there. A button is named by what it sends, never by
 * its wording.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listFiles, REPO_ROOT } from '../fixtures/sourceTree';

const VIEWS_DIR = path.join(REPO_ROOT, 'src', 'views');
const SCRIPTS_DIR = 'src/public/js';

/** Boxes with a step of their own: Enter does that step and sends nothing. */
const SCRIPTS_REACTING_TO_ENTER = [
  'hashtag-field.js',       // shows a hashtag's or a profile address's finished value
  'member-picker-enter.js', // runs the member search
  'tag-chips.js',           // makes the tag, or takes the highlighted suggestion
];

/** Scripts that hear other keys and give Enter no meaning. */
const SCRIPTS_HEARING_OTHER_KEYS = [
  'anchor-offset.js',  // notes that the reader has moved the page
  'media-item-nav.js', // arrows and Escape move between photos
  'share-media.js',    // refreshes the gallery preview while typing
];

/**
 * Every form with more than one submit button, with the button Enter presses:
 * the name and value it sends, "send" for a plain submit, or the partial whose
 * button comes first. The member picker's first button opens or runs a search
 * and saves nothing.
 */
const FIRST_BUTTON_OF_EACH_FORM = [
  'admin/admin-roles/index.hbs: member-picker',
  'admin/club-cleanup.hbs: action=park',
  'admin/club-leadership/detail.hbs: member-picker',
  'admin/event-organizers/detail.hbs: member-picker',
  'admin/event-results/entry.hbs: member-picker',
  'admin/freestyle-record-edit.hbs: member-picker',
  'admin/honor-grants/index.hbs: member-picker',
  'admin/honor-grants/index.hbs: member-picker',
  'admin/mailing-lists/detail.hbs: member-picker',
  'admin/mailing-lists/form.hbs: send',
  'admin/news/edit.hbs: step=preview',
  'admin/work-queue/item.hbs: member-picker',
  'events/email.hbs: step=preview',
  'events/results.hbs: step=check',
  'members/announce.hbs: send',
  'members/email-preferences.hbs: send',
  'partials/_tag-filter-bar.hbs: send',
  'partials/event-entry-form.hbs: member-picker',
  'register/wizard/legacy-claim.hbs: no_link_answer=never_had_one',
];

const stripComments = (src: string) => src
  .replace(/\{\{!--[\s\S]*?--\}\}/g, '')
  .replace(/\{\{![\s\S]*?\}\}/g, '');

const VIEWS = readdirSync(VIEWS_DIR, { recursive: true, encoding: 'utf8' })
  .filter((p) => p.endsWith('.hbs'))
  .map((p) => ({
    view: p.split(path.sep).join('/'),
    html: stripComments(readFileSync(path.join(VIEWS_DIR, p), 'utf8')),
  }));

const SCRIPTS = listFiles(SCRIPTS_DIR, /\.js$/).map((name) => ({
  name,
  code: readFileSync(path.join(REPO_ROOT, SCRIPTS_DIR, name), 'utf8'),
}));

const FORM = /<form\b[\s\S]*?<\/form>/g;

const attribute = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

function isSubmit(tag: string): boolean {
  const type = attribute(tag, 'type');
  return tag.startsWith('<button') ? type === undefined || type === 'submit' : type === 'submit' || type === 'image';
}

const submitTags = (html: string): string[] =>
  (html.match(/<(?:button|input)\b[^>]*>/g) ?? []).filter(isSubmit);

/** Partials holding a submit button that belongs to the form around them. */
const PARTIALS_WITH_BUTTONS = new Set(VIEWS
  .filter(({ view, html }) => view.startsWith('partials/') && submitTags(html.replace(FORM, '')).length > 0)
  .map(({ view }) => path.basename(view, '.hbs')));

/** The buttons of one form, in the order the browser meets them. */
function buttonsOf(form: string): string[] {
  const found: string[] = [];
  for (const [part, partial] of form.matchAll(/<(?:button|input)\b[^>]*>|\{\{>\s*([\w/-]+)/g)) {
    if (partial !== undefined) {
      if (PARTIALS_WITH_BUTTONS.has(path.basename(partial))) found.push(path.basename(partial));
    } else if (isSubmit(part)) {
      const name = attribute(part, 'name');
      found.push(name ? `${name}=${attribute(part, 'value') ?? ''}` : 'send');
    }
  }
  return found;
}

const isHidden = (tag: string): boolean =>
  /\shidden(?=[\s=>/])/.test(tag)
  || /\btabindex="-\d+"/.test(tag)
  || /\baria-hidden="true"/.test(tag)
  || /\bvisually-hidden\b/.test(attribute(tag, 'class') ?? '')
  || /display:\s*none|visibility:\s*hidden/.test(attribute(tag, 'style') ?? '');

describe('what the Enter key does on a form', () => {
  // Defect caught: Enter does something the person cannot see coming, because
  // the button it presses is hidden from sight, from Tab or from a screen reader.
  it('presses no button that is hidden', () => {
    const tags = VIEWS.flatMap(({ view, html }) => submitTags(html).map((tag) => ({ view, tag })));
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.filter(({ tag }) => isHidden(tag)).map(({ view, tag }) => `${view}: ${tag}`)).toEqual([]);
  });

  // Defect caught: a person typing in a box presses Enter and sends, publishes
  // or settles something, because a button that acts was put before the safe one.
  it('presses a reviewed first button on every form with several', () => {
    const actual = VIEWS.flatMap(({ view, html }) => (html.match(FORM) ?? [])
      .map(buttonsOf)
      .filter((buttons) => buttons.length > 1)
      .map((buttons) => `${view}: ${buttons[0]}`));
    expect(actual.sort()).toEqual([...FIRST_BUTTON_OF_EACH_FORM].sort());
  });

  // Defect caught: a script quietly gives a key a meaning of its own on a page.
  it('is given a meaning only by the reviewed scripts', () => {
    const hearsKeys = /['"]key(?:down|up|press)['"]|\.onkey(?:down|up|press)\b|\.key(?:Code)?\s*[=!]==?/;
    const hearing = SCRIPTS.filter(({ code }) => hearsKeys.test(code));
    expect(hearing.map(({ name }) => name))
      .toEqual([...SCRIPTS_REACTING_TO_ENTER, ...SCRIPTS_HEARING_OTHER_KEYS].sort());
    expect(hearing.filter(({ code }) => /['"]Enter['"]|\b13\b/.test(code)).map(({ name }) => name))
      .toEqual(SCRIPTS_REACTING_TO_ENTER);
  });

  // Defect caught: a form goes off without its button being pressed, as when a
  // choice in a dropdown sends it.
  it('is not joined by a script that sends a form by itself', () => {
    expect(SCRIPTS.filter(({ code }) => /\.(?:submit|requestSubmit)\(/.test(code)).map(({ name }) => name)).toEqual([]);
  });
});
