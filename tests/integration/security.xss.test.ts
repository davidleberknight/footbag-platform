/**
 * Adversarial tests: XSS attempts against fields that render in Handlebars
 * templates.
 *
 * XSS attempts in every field that lands in a Handlebars template.
 *
 * Assertion shape: for every payload, the response body must contain the
 * escaped form (`&lt;script&gt;`, `&quot;`, etc.) and must NOT contain the
 * raw tag that would execute in a browser. Handlebars `{{field}}` escapes by
 * default; these tests pin that the project's templates never bypass it for
 * user-controlled fields.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3081');

let createApp: Awaited<ReturnType<typeof importApp>>;

const MEMBER_ID       = 'xss-member-001';
const MEMBER_SLUG     = 'xss_member';
const MEMBER_EMAIL    = 'xss@example.com';
const MEMBER_PASSWORD = 'OrigPass!1';

const XSS_PAYLOADS = [
  '<script>alert(1)</script>',
  '<img src=x onerror="alert(1)">',
  '"><script>alert(1)</script>',
  '<svg onload="alert(1)">',
  'javascript:alert(1)',
  '<iframe src="javascript:alert(1)"></iframe>',
];

// Substrings that, if present verbatim in response HTML, prove the payload
// would execute in a browser. Any of these as a match = failed escape.
const EXECUTABLE_FRAGMENTS = [
  '<script>alert(1)</script>',
  'onerror="alert(1)"',
  'onload="alert(1)"',
  '<iframe src="javascript:alert(1)"',
];

function ownCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: MEMBER_ID })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, {
    id: MEMBER_ID,
    slug: MEMBER_SLUG,
    login_email: MEMBER_EMAIL,
    display_name: 'Xss Member',
    password_hash: await hashTestPassword(MEMBER_PASSWORD),
  });
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ── Bio field renders on the profile edit form ────────────────────────────────

// The bio is cleaned when it is saved: tags go, the words between them stay,
// and text that is not markup is kept as typed. What is stored for each payload
// is therefore fixed, and rendering it is still escaped as the second layer.
const BIO_STORED_AS: Record<string, string> = {
  '<script>alert(1)</script>':                   'alert(1)',
  '<img src=x onerror="alert(1)">':              '',
  '"><script>alert(1)</script>':                 '">alert(1)',
  '<svg onload="alert(1)">':                     '',
  'javascript:alert(1)':                         'javascript:alert(1)',
  '<iframe src="javascript:alert(1)"></iframe>': '',
};

function readBio(): string {
  const conn = new BetterSqlite3(dbPath, { readonly: true });
  const row = conn.prepare('SELECT bio FROM members WHERE id = ?').get(MEMBER_ID) as { bio: string };
  conn.close();
  return row.bio;
}

// Handlebars' own escape set, so the rendered form of a stored value can be
// predicted from the value itself.
function escapeLikeHandlebars(text: string): string {
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/`/g, '&#x60;').replace(/=/g, '&#x3D;');
}

describe('Bio field — XSS payloads are stored without tags and render inert', () => {
  for (const payload of XSS_PAYLOADS) {
    // Defect caught: a bio is stored with the tags it was submitted with, so
    // every surface rendering it leans on escaping alone; or what survives
    // cleaning is rendered live rather than escaped.
    it(`stores without tags and escapes: ${payload.slice(0, 32)}...`, async () => {
      // Save the payload as bio.
      const app = createApp();
      const saveRes = await request(app)
        .post(`/members/${MEMBER_SLUG}/edit`)
        .set('Cookie', ownCookie())
        .type('form')
        .send({
          bio: payload,
          city: 'Portland',
          region: 'OR',
          country: 'USA',
          birthDay: '14',
          birthMonth: '3',
          birthYear: '1978',
          firstCompetitionYear: '',
          showCompetitiveResults: 'on',
        });
      expect(saveRes.status).toBe(303);
      const stored = readBio();
      expect(stored).toBe(BIO_STORED_AS[payload]);

      // Fetch the profile edit form to see how the bio renders.
      const viewRes = await request(app)
        .get(`/members/${MEMBER_SLUG}/edit`)
        .set('Cookie', ownCookie());
      expect(viewRes.status).toBe(200);

      // No executable fragment appears in the response body.
      for (const fragment of EXECUTABLE_FRAGMENTS) {
        expect(viewRes.text).not.toContain(fragment);
      }

      // What survived cleaning reaches the page, escaped: a stray quote and
      // angle bracket left over from a broken tag render as entities.
      if (stored !== '') {
        expect(viewRes.text).toContain(escapeLikeHandlebars(stored));
      }
    });
  }
});

// ── Search query renders in the member-search results ─────────────────────────

describe('Member search ?q=... — XSS payloads escape on render', () => {
  for (const payload of XSS_PAYLOADS) {
    it(`escapes: ${payload.slice(0, 32)}...`, async () => {
      const res = await request(createApp())
        .get(`/members?q=${encodeURIComponent(payload)}`)
        .set('Cookie', ownCookie());
      expect(res.status).toBeLessThan(500);

      for (const fragment of EXECUTABLE_FRAGMENTS) {
        expect(res.text).not.toContain(fragment);
      }
    });
  }
});

// ── Register form re-renders user input on validation error ───────────────────
//
// When registration fails validation (e.g. mismatched passwords), the form
// is re-rendered with the submitted realName / displayName / email so the
// user doesn't retype. That render path is an XSS target.

describe('Register form re-render — XSS payloads escape on validation error', () => {
  for (const payload of XSS_PAYLOADS) {
    it(`escapes a name field carrying: ${payload.slice(0, 32)}...`, async () => {
      const res = await request(createApp())
        .post('/register')
        .type('form')
        .send({
          givenNames: payload,
          familyName: payload,
          displayName: 'Legit Name',
          email: 'newbie@example.com',
          password: 'ValidPass1!',
          confirmPassword: 'mismatch',
          bylaws_agreed: '1',
        });
      expect(res.status).toBeLessThan(500);
      for (const fragment of EXECUTABLE_FRAGMENTS) {
        expect(res.text).not.toContain(fragment);
      }
    });
  }
});
