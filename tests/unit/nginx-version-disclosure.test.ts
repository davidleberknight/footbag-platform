/**
 * nginx does not name its version to visitors.
 *
 * By default nginx puts its exact version in the Server header and on every
 * error page it renders itself, and neither CloudFront distribution strips the
 * header, so the edge passes it through to every visitor. Turning server
 * tokens off at the http level covers every server block and every
 * nginx-rendered error page.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const template = readFileSync(resolve(__dirname, '../../docker/nginx/nginx.conf.template'), 'utf8');

describe('nginx version disclosure', () => {
  it('turns server tokens off for the whole http context', () => {
    // Defect caught: every response and nginx error page tells any visitor the
    // exact nginx release the origin runs.
    const http = template.slice(template.search(/^http \{/m), template.search(/^\s*server \{/m));
    expect(http, 'the http block precedes the first server block').not.toBe('');
    expect(http).toMatch(/^\s*server_tokens off;$/m);
    expect(template.match(/server_tokens\s+(on|build)/), 'no block turns it back on').toBeNull();
  });
});
