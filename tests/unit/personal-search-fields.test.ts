/**
 * What someone types to find a person never reaches a log.
 *
 * A search form that submits by GET puts what was typed in the address, which
 * nginx, the application and every log read an operator runs would write out.
 * Each keeps its own list of the field names it withholds, so this reads every
 * GET form's text fields and holds all of them to every list: a new search
 * field either is withheld everywhere or is named here as never personal.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { redactTokenPaths } from '../../src/lib/redactTokenPaths';
import { REPO_ROOT, scanSource } from '../fixtures/sourceTree';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const read = (path: string): string => readFileSync(resolve(REPO_ROOT, path), 'utf-8');

/** Text fields of a GET form that hold an id, a tag, a place or a term, never a person. */
const NEVER_PERSONAL = [
  'actionType', 'custom_name', 'entityId', 'entityType', 'exclude', 'reference', 'region', 'tag', 'value',
];

function typedSearchFields(): string[] {
  const names = new Set<string>();
  for (const path of scanSource('<form', { roots: ['src/views'], exts: ['.hbs'] })) {
    for (const [, attributes, body] of read(path).matchAll(/<form\b((?:\{\{.*?\}\}|[^>])*)>([\s\S]*?)<\/form>/g)) {
      if (/\bmethod\s*=\s*"post"/i.test(attributes)) continue;
      for (const [, tag, field] of body.matchAll(/<(input|textarea)\b((?:\{\{.*?\}\}|[^>])*)>/g)) {
        const type = /\btype="(\w+)"/.exec(field)?.[1] ?? 'text';
        const name = /\bname="([^"]+)"/.exec(field)?.[1];
        if (name && (tag === 'textarea' || ['text', 'search', 'email', 'tel'].includes(type))) names.add(name);
      }
    }
  }
  return [...names].sort();
}

describe('the personal text a GET search can hold', () => {
  const fields = typedSearchFields();
  const personal = fields.filter((name) => !NEVER_PERSONAL.includes(name));

  it('is found in the forms, and every name set aside as never personal is still a field', () => {
    // Defect caught: a scan that reads no form and so passes over nothing, or a
    // name left set aside after its field went, which would then excuse a new
    // field that takes a person's name.
    expect(personal).toEqual(expect.arrayContaining(['member', 'q', 'recipient']));
    expect(NEVER_PERSONAL.filter((name) => !fields.includes(name))).toEqual([]);
  });

  it('is withheld by the application', () => {
    // Defect caught: a name or address typed into a new search written to the
    // application log by an error while the page was served.
    expect(personal.filter((name) => redactTokenPaths(`/x?${name}=Fixture`).includes('Fixture'))).toEqual([]);
  });

  it('is withheld by both nginx access-log rewrites', () => {
    // Defect caught: the same, in the request line or in the referring address.
    const patterns = [...read('docker/nginx/nginx.conf.template').matchAll(/^\s*"~(\^\(\?<[sr]q_head>[^"]*)"/gm)]
      .map(([, pattern]) => new RegExp(pattern));
    expect(patterns).toHaveLength(2);
    expect(personal.filter((name) => !patterns.every((p) => p.test(`GET /x?${name}=Fixture HTTP/1.1`)))).toEqual([]);
  });

  it.each(['staging', 'production'])('is masked in the nginx error log on %s', (environment) => {
    // Defect caught: the same, in the raw request nginx's error log writes.
    const patterns = [...read(`terraform/${environment}/cloudwatch.tf`).matchAll(/\{ Name = "Searched\w+", Regex = ("(?:[^"\\]|\\.)*") \}/g)]
      .map(([, literal]) => new RegExp(JSON.parse(literal) as string));
    expect(personal.filter((name) => !patterns.some((p) => p.test(`"GET /x?${name}=Fixture HTTP/1.1"`)))).toEqual([]);
  });

  it('is withheld from every log read an operator runs', () => {
    // Defect caught: the same, printed to an operator's terminal.
    const lines = personal.map((name) => `"GET /x?${name}=Fixture HTTP/1.1"`).join('\n');
    const r = spawnSync('bash', ['-c', '. "$1"; redact_tokens', 'bash', resolve(REPO_ROOT, 'scripts/lib/log-redaction-remote.sh')], {
      encoding: 'utf-8', input: `${lines}\n`, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(personal.map((name) => `"GET /x?${name}=[redacted] HTTP/1.1"`));
  });
});
