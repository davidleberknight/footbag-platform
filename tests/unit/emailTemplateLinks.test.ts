/**
 * What an email may ask its reader to do with a link.
 *
 * A reader taught to click links in mail is a reader who clicks a forged one.
 * So no email the site writes leads anywhere but footbag.org, none sends the
 * reader to a link in somebody else's email, and one that links to footbag.org
 * says beside the link that it need not be clicked and how to get there by
 * hand. Account verification, confirming an address again and password reset
 * are the exception: their link is the whole message and cannot be reached any
 * other way.
 *
 * Each template is read as its reader sees it, filled with the example values,
 * so a link arriving inside a composed field counts like one in the wording.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  emailTemplateMergeFields, listEmailTemplateKeys, shapeEmail,
} from '../../src/services/emailTemplateRegistry';
import { EMAIL_TEMPLATE_EXAMPLES, fillTemplateWithExamples } from '../../src/services/emailTemplateExamples';

const SIDECAR_DIR = join(process.cwd(), 'curated', 'email_templates');
const LIVE_LINK_TEMPLATES = ['account_verify', 'address_recovery', 'password_reset_request'];

const templates = readdirSync(SIDECAR_DIR).filter((f) => f.endsWith('.json')).map((f) => {
  const sidecar = JSON.parse(readFileSync(join(SIDECAR_DIR, f), 'utf8')) as {
    templateKey: string; subjectTemplate: string; bodyTemplate: string;
  };
  return {
    key: sidecar.templateKey,
    wording: `${sidecar.subjectTemplate}\n${sidecar.bodyTemplate}`,
    body: fillTemplateWithExamples(sidecar.bodyTemplate),
  };
});

const HAS_LINK = /https?:\/\//;
const GIVES_DIRECTIONS = /You do not need to click [^.]*\. If you are worried about security, go to footbag\.org, /;

/** Every address in the text, as a link or a bare host name, that is not on footbag.org. */
function addressesElsewhere(text: string): string[] {
  const hosts = [...text.matchAll(/\b(?:[a-z0-9-]+\.)+(?:com|org|net|io|edu|gov|info|me|co|app)\b/gi)].map((m) => m[0]);
  const linked = [...text.matchAll(/https?:\/\/([^/\s:]+)/gi)].map((m) => m[1]!);
  // A mail program makes a link of a host with a path, whatever its ending.
  const pathed = [...text.matchAll(/\b((?:[a-z0-9-]+\.)+[a-z]{2,})\//gi)].map((m) => m[1]!);
  return [...hosts, ...linked, ...pathed].filter((h) => !/(?:^|\.)footbag\.org$/i.test(h));
}

describe('links in the emails the site writes', () => {
  // Defect caught: opening a message in the email log shows the administrator
  // a raw {field}, or an address field added later passes the link checks
  // below because its example is not an address.
  it('has an example for every merge field a template declares, an address where the field is one', () => {
    const fields = new Set(listEmailTemplateKeys().flatMap((key) => [...(emailTemplateMergeFields(key) ?? [])]));
    expect(fields.size).toBeGreaterThan(0);
    for (const field of fields) {
      expect(EMAIL_TEMPLATE_EXAMPLES[field]?.trim(), `${field} has no example value`).toBeTruthy();
      if (/url$/i.test(field)) expect(EMAIL_TEMPLATE_EXAMPLES[field], field).toMatch(HAS_LINK);
    }
    for (const { key, body } of templates) expect(body, `${key} filled with examples`).not.toMatch(/[{}]/);
  });

  // Defect caught: a worried reader gets a link with no word that they may
  // ignore it, and no other way to the page.
  it('gives directions beside every link, except where the link is the message', () => {
    const linking = templates.filter((t) => HAS_LINK.test(t.body));
    expect(linking.map((t) => t.key)).toEqual(expect.arrayContaining(LIVE_LINK_TEMPLATES));
    const silent = linking.filter((t) => !GIVES_DIRECTIONS.test(t.body)).map((t) => t.key).sort();
    expect(silent).toEqual(LIVE_LINK_TEMPLATES);
  });

  // Defect caught: a member told their announcement is up gets a bare link, or
  // one told about an announcement with no post is given directions to nothing.
  it('gives directions to an approved post only when there is one', () => {
    const line = (postUrl: string | null) => shapeEmail('announce_approved', {
      memberName: 'Pat', subject: 'S', placesPhrase: '', postUrl,
    }).merge.postLinkLine;
    expect(line('https://footbag.org/news/n1')).toContain('https://footbag.org/news/n1');
    expect(line('https://footbag.org/news/n1')).toMatch(GIVES_DIRECTIONS);
    expect(line(null)).toBe('');
  });

  // Defect caught: the site's own email sends a member to another site, or to
  // a link in an email somebody else sent, which is what a forged one asks.
  it('leads nowhere but footbag.org, and never to a link in another email', () => {
    for (const { key, wording, body } of templates) {
      expect(addressesElsewhere(`${wording}\n${body}`), key).toEqual([]);
      // Telling the reader they need not click is the opposite of asking them to.
      const asked = wording.replace(/do not need to click[^.]*/gi, '');
      expect(asked, key).not.toMatch(/\b(?:use|click|open|follow) (?:the|a|any) (?:link|button) in (?:the|an|any) (?:email|message)/i);
    }
  });

  // Defect caught: a sentence the code composes into a message sends the reader
  // to another site, unseen above because its example value is written by hand.
  it('composes no address elsewhere into a message', () => {
    const registry = readFileSync(join(process.cwd(), 'src', 'services', 'emailTemplateRegistry.ts'), 'utf8');
    expect(addressesElsewhere(registry)).toEqual([]);
  });
});
