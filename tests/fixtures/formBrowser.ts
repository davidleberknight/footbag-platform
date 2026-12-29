/**
 * A browser for whole-journey tests: it keeps cookies the way a real one does (a
 * cookie is replaced or cleared only by one of the same name, domain and path),
 * follows redirects, and submits forms as the page rendered them, naming the page
 * each form was on in the Referer as far as that page's policy allows. A case can
 * send only the fields and choices a page offers, and never leaves a required one
 * blank, so a page that loses a control fails the journey instead of being posted
 * around.
 *
 * Usage:
 *   const browser = new Browser(app).signedInAs(member);
 *   const page = await browser.visit('/register');
 *   await browser.submit(theForm(page, '/register'), { familyName: 'Doe' });
 */
import { expect } from 'vitest';
import type { Response } from 'supertest';
import request from './supertestWithOrigin';
import { createTestSessionJwt } from './factories';

type App = Parameters<typeof request>[0];

interface Field { name: string; type: string; value: string; on: boolean; required: boolean; offered: string[] }
export interface Form { action: string; fields: Field[]; from?: string }
export interface Page {
  status: number; path: string; html: string; first: Response;
  /** What a form on this page sends as its Referer. */
  referer: string;
}

const SESSION_COOKIE = '__Host-footbag_session';
const SITE = 'http://site.invalid';

export const decode = (s: string): string => s
  .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) out[m[1]] = decode(m[2] ?? '');
  return out;
}

export function formsOn(html: string): Form[] {
  return [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)].map(([, head, body]) => {
    const fields: Field[] = [];
    const controls = /<(input|button)\b([^>]*)>|<(select|textarea)\b([^>]*)>([\s\S]*?)<\/\3>/g;
    for (const m of body.matchAll(controls)) {
      const tag = m[1] ?? m[3];
      const a = attrs(m[2] ?? m[4]);
      if (!a.name) continue;
      const base = { name: a.name, required: 'required' in a };
      if (tag === 'select') {
        const options = [...m[5].matchAll(/<option\b([^>]*)>/g)].map((o) => attrs(o[1]));
        const chosen = options.find((o) => 'selected' in o) ?? options[0];
        fields.push({
          ...base, type: 'select', value: chosen?.value ?? '', on: true,
          offered: options.filter((o) => !('disabled' in o)).map((o) => o.value ?? ''),
        });
      } else if (tag === 'textarea') {
        fields.push({ ...base, type: 'text', value: decode(m[5]), on: true, offered: [] });
      } else {
        const type = tag === 'button' ? 'submit' : (a.type ?? 'text');
        const ticks = type === 'radio' || type === 'checkbox';
        fields.push({
          // A date box holds only a whole date; a browser blanks anything else.
          ...base, type, offered: [],
          value: type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(a.value ?? '') ? '' : a.value ?? (ticks ? 'on' : ''),
          on: ticks ? 'checked' in a : type !== 'submit',
        });
      }
    }
    return { action: attrs(head).action ?? '', fields };
  });
}

/** Fill in a form as a person can: only fields and choices it offers, and
 *  nothing the browser would hold back as required and blank. */
function filled(form: Form, answers: Record<string, string>): string {
  const fields = form.fields.map((f) => ({ ...f }));
  for (const [name, value] of Object.entries(answers)) {
    const named = fields.filter((f) => f.name === name);
    expect(named.length, `${form.action} offers no field ${name}`).toBeGreaterThan(0);
    const choices = named.filter((f) => ['radio', 'checkbox', 'submit'].includes(f.type));
    if (choices.length > 0) {
      const pick = choices.find((f) => f.value === value);
      expect(pick, `${form.action} offers no ${name}=${value}`).toBeDefined();
      for (const c of choices) if (c.type !== 'checkbox') c.on = false;
      pick!.on = true;
    } else {
      if (named[0].type === 'select') expect(named[0].offered, name).toContain(value);
      named[0].value = value;
    }
  }
  const sent = fields.filter((f) => f.on);
  for (const f of fields.filter((x) => x.required)) {
    expect(sent.some((s) => s.name === f.name && s.value !== ''), `${f.name} is required`).toBe(true);
  }
  return new URLSearchParams(sent.map((f) => [f.name, f.value])).toString();
}

export class Browser {
  private cookies = new Map<string, { name: string; value: string }>();

  constructor(private readonly app: App) {}

  signedInAs(who: { id: string }, role?: 'admin'): this {
    this.cookies.set(`${SESSION_COOKIE}||/`, {
      name: SESSION_COOKIE, value: createTestSessionJwt({ memberId: who.id, ...(role ? { role } : {}) }),
    });
    return this;
  }

  /** The names of the cookies held, one entry per cookie. */
  cookieNames(): string[] { return [...this.cookies.values()].map((c) => c.name).sort(); }

  hasSession(): boolean { return this.cookieNames().includes(SESSION_COOKIE); }

  private keep(res: Response): void {
    for (const line of (res.headers['set-cookie'] as unknown as string[] | undefined) ?? []) {
      const [pair] = line.split(';');
      const eq = pair.indexOf('=');
      const gone = /max-age=0\b/i.test(line) || /expires=thu, 01 jan 1970/i.test(line) || eq === pair.length - 1;
      const name = pair.slice(0, eq);
      const attr = (a: string) => line.match(new RegExp(`;\\s*${a}=([^;]*)`, 'i'))?.[1].trim().toLowerCase() ?? '';
      const key = `${name}|${attr('domain').replace(/^\./, '')}|${attr('path')}`;
      if (gone) this.cookies.delete(key);
      else this.cookies.set(key, { name, value: pair.slice(eq + 1) });
    }
  }

  private jar(): string { return [...this.cookies.values()].map((c) => `${c.name}=${c.value}`).join('; '); }

  private async settle(first: Response, from: string): Promise<Page> {
    let res = first;
    let path = from;
    this.keep(res);
    for (let hops = 0; res.status >= 300 && res.status < 400; hops += 1) {
      expect(hops, `redirect loop from ${from}`).toBeLessThan(6);
      const to = new URL(res.headers.location, SITE);
      path = to.pathname + to.search;
      res = await request(this.app).get(path).set('Cookie', this.jar());
      this.keep(res);
    }
    // The one stricter policy the site sets sends the bare origin, never the path.
    const originOnly = res.headers['referrer-policy'] === 'strict-origin';
    return {
      status: res.status, path: path.split('?')[0], html: res.text, first,
      referer: `${SITE}${originOnly ? '/' : path}`,
    };
  }

  async visit(path: string): Promise<Page> {
    return this.settle(await request(this.app).get(path).set('Cookie', this.jar()), path);
  }

  async submit(form: Form, answers: Record<string, string> = {}): Promise<Page> {
    const body = filled(form, answers);
    return this.settle(
      await request(this.app).post(form.action).set('Cookie', this.jar())
        .set(form.from ? { Referer: form.from } : {}).type('form').send(body),
      form.action,
    );
  }
}

/** The form with this id and every control the page ties to it, those drawn
 *  outside its tags included. Like a browser, it sends nothing for a control
 *  the page has disabled. */
export function formById(page: Page, id: string): Form {
  const whole = new RegExp(`<form\\b[^>]*\\bid="${id}"[^>]*>[\\s\\S]*?</form>`).exec(page.html)?.[0];
  expect(whole, `${page.path} (${page.status}) has a form ${id}`).toBeDefined();
  const outside = [...page.html.replace(whole!, '')
    .matchAll(/<(?:input|button)\b[^>]*>|<(select|textarea)\b[^>]*>[\s\S]*?<\/\1>/g)].map((m) => m[0])
    .filter((c) => attrs(/^<\w+\b([^>]*)>/.exec(c)![1]).form === id);
  const enabled = (html: string) => html
    .replace(/<(select|textarea)\b[^>]*\sdisabled[^>]*>[\s\S]*?<\/\1>|<(?:input|button)\b[^>]*\sdisabled[^>]*>/g, '');
  const [form] = formsOn(enabled(whole!.replace('</form>', `${outside.join('')}</form>`)));
  return { ...form, from: page.referer };
}

/** The one form on a page that posts to `action` and holds these values. */
export function theForm(page: Page, action: string, holding: Record<string, string> = {}): Form {
  const found = formsOn(page.html).filter((f) => f.action === action
    && Object.entries(holding).every(([n, v]) => f.fields.some((x) => x.name === n && x.value === v)));
  expect(found.length, `one ${action} form on ${page.path} (${page.status})`).toBe(1);
  return { ...found[0], from: page.referer };
}
