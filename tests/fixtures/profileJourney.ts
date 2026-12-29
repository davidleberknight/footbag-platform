/**
 * What a journey about a member's own profile needs beyond the payment and event
 * sites: changing the profile through its edit form, and asking a form's own
 * member search who it offers.
 *
 * Use it where a case follows what a profile setting does on other pages. A test
 * of one field's validation posts to the edit route instead.
 *
 * Usage:
 *   await editProfile(await site.logIn(ada), ada, (form) => clear(form, 'searchable', '1'));
 *   const page = await browser.visit(`${cup.path}/participants/add`);
 *   expect(await offeredBy(browser, page, 'participant-add-form', 'entrant', 'Ada')).not.toContain(ada.id);
 */
import { expect } from 'vitest';
import { formById, type Browser, type Form, type Page } from './formBrowser';

/** Open the edit form, change it as a person would, and save it. */
export async function editProfile(
  browser: Browser, who: { slug: string }, change: (form: Form) => Form, typed: Record<string, string> = {},
): Promise<Page> {
  const page = await browser.visit(`/members/${who.slug}/edit`);
  const saved = await browser.submit(change(formById(page, 'profileEditForm')), typed);
  expect([saved.first.status, saved.status, saved.path], 'the profile is saved').toEqual([303, 200, `/members/${who.slug}`]);
  return saved;
}

/** Who a form's own search offers for this text: what each row's button would
 *  send. The search is opened first where the form keeps it closed. */
export async function offeredBy(
  browser: Browser, page: Page, formId: string, field: string, typed: string,
): Promise<string[]> {
  let form = formById(page, formId);
  const press = async (value: string, answers: Record<string, string> = {}) => {
    const next = await browser.submit(form, { pick: value, ...answers });
    expect([next.status, next.path], `${value} draws the form again`).toEqual([200, form.action]);
    form = formById(next, formId);
    return next;
  };
  if (!form.fields.some((f) => f.name === 'pick' && f.value === `search:${field}`)) await press(`open:${field}`);
  const found = await press(`search:${field}`, { pick_q: typed });
  const rows = found.html.split('<div class="search-box-result">').slice(1);
  return rows.map((row) => {
    const button = /<button\b[^>]*\bvalue="([^"]*)"/.exec(row)?.[1];
    expect(button, `a row of ${field} carries a button`).toBeDefined();
    return button!.replace(`choose:${field}:`, '');
  });
}
