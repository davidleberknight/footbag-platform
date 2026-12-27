/**
 * What the curator journeys through the freestyle encyclopedia share: reading a
 * page the way a person does (its words, its table rows, its links and its
 * outcome banners), following only links a page really offers, unticking a box,
 * and naming the audit rows one action wrote.
 */
import { expect } from 'vitest';
import type BetterSqlite3 from 'better-sqlite3';
import { decode, type Browser, type Form, type Page } from '../fixtures/formBrowser';
import { rowPin, rowsAddedSince, snapshotIds } from '../fixtures/rowPinning';

export const DASHBOARD = '/admin';

/** A page's words, without its markup. */
export const wordsOf = (html: string): string => decode(html
  .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/g, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&middot;/g, '·').replace(/&nbsp;/g, ' '))
  .replace(/\s+/g, ' ').trim();

/** Every link target on a page, addressed within the site. */
export const linksOf = (html: string): string[] => [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)]
  .map((m) => decode(m[1]).replace(/^https?:\/\/localhost:\d+(?=\/)/, ''));

/** Click the link a page offers. A page that lost its link fails the journey here. */
export async function follow(browser: Browser, page: Page, href: string): Promise<Page> {
  expect(linksOf(page.html), `${page.path} links to ${href}`).toContain(href);
  const next = await browser.visit(href);
  expect(next.status, href).toBe(200);
  return next;
}

/** The table rows, as words, that hold every given text. */
export const rowsWith = (html: string, ...texts: string[]): string[] => [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)]
  .map((m) => wordsOf(m[1]))
  .filter((row) => texts.every((t) => row.includes(t)));

const banner = (html: string, tone: string): string[] =>
  [...html.matchAll(new RegExp(`<div class="form-${tone}-banner"[^>]*>([\\s\\S]*?)</div>`, 'g'))].map((m) => wordsOf(m[1]));
export const successes = (page: Page): string[] => banner(page.html, 'success');
export const refusals = (page: Page): string[] => banner(page.html, 'error');

/** The value a form is showing in one of its fields. */
export function shown(form: Form, name: string): string {
  const field = form.fields.find((f) => f.name === name);
  expect(field, `${form.action} has a field ${name}`).toBeDefined();
  return field!.value;
}

/** The same form with one ticked box cleared. */
export function untick(form: Form, name: string): Form {
  expect(form.fields.some((f) => f.name === name && f.type === 'checkbox' && f.on), `${name} is ticked`).toBe(true);
  return { ...form, fields: form.fields.map((f) => (f.name === name ? { ...f, on: false } : f)) };
}

export interface AuditRow {
  id: string; action_type: string; actor_type: string; actor_member_id: string | null;
  entity_id: string; occurred_at: string; metadata_json: string;
}
export type Metadata = Record<string, unknown> & { changes?: Record<string, { before: unknown; after: unknown }> };
export const metadataOf = (row: AuditRow): Metadata => JSON.parse(row.metadata_json) as Metadata;

/** Run one act and return its result with the freestyle audit rows it wrote. */
export async function audited<T>(db: BetterSqlite3.Database, act: () => Promise<T>): Promise<[T, AuditRow[]]> {
  const pin = rowPin('audit_entries', "action_type LIKE 'freestyle.%'");
  const before = snapshotIds(db, pin);
  const result = await act();
  return [result, rowsAddedSince<AuditRow>(db, pin, before)];
}

/** The one audit row an act wrote, naming the curator, the action and what it was done to. */
export function theAudit(rows: AuditRow[], action: string, entityId: string, curatorId: string): Metadata {
  expect(rows.map((r) => ({
    action: r.action_type, actor: r.actor_type, by: r.actor_member_id, on: r.entity_id,
  }))).toEqual([{ action, actor: 'admin', by: curatorId, on: entityId }]);
  expect(rows[0].occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  return metadataOf(rows[0]);
}
