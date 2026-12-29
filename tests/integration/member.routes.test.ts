/**
 * Integration tests for member profile routes.
 *
 * Covers:
 *   GET  /members                     — landing redirect
 *   GET  /members/:memberKey           — profile view (own vs other)
 *   GET  /members/:memberKey/edit      — edit form (own vs other)
 *   POST /members/:memberKey/edit      — save profile (validation, auth, cross-member guard)
 *   GET  /members/:memberKey/<section> — no placeholder sections; unknown sections are not found
 *
 * All routes require auth. Each unauthenticated test asserts a 302 redirect to
 * /login with a returnTo param.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import BetterSqlite3 from 'better-sqlite3';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';

import {
  insertMember,
  insertLegacyMember,
  insertHistoricalPerson,
  createTestSessionJwt,
  completeOnboarding,
  insertSystemConfig,
} from '../fixtures/factories';

// Set env vars BEFORE any module that reads them is imported.
// JWT/SES env vars come from tests/setup-env.ts (per-vitest-worker defaults).
const { dbPath } = setTestEnv('4198');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: typeof import('../../src/app').createApp;

const OWN_ID      = 'member-profile-test-001';
const OWN_SLUG    = 'test_member';
const OTHER_ID    = 'member-other-test-001';
const OTHER_SLUG  = 'other_member';
const LINKED_ID   = 'member-profile-test-linked';
const LINKED_SLUG = 'linked_member';

function ownCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OWN_ID })}`;
}

function otherCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: OTHER_ID })}`;
}

function linkedCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: LINKED_ID })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: OWN_ID,   slug: OWN_SLUG,   display_name: 'Test Member',  login_email: 'testmember@example.com' });
  completeOnboarding(db, OWN_ID);
  insertMember(db, { id: OTHER_ID, slug: OTHER_SLUG, display_name: 'Other Member', login_email: 'othermember@example.com' });
  completeOnboarding(db, OTHER_ID);

  // Fully-linked fixture: legacy account claimed + historical person attached.
  const linkedLegacy = insertLegacyMember(db, { real_name: 'Linked Legacy' });
  const linkedHp = insertHistoricalPerson(db, { person_name: 'Linked Historical' });
  insertMember(db, {
    id: LINKED_ID,
    slug: LINKED_SLUG,
    display_name: 'Linked Member',
    login_email: 'linkedmember@example.com',
    legacy_member_id: linkedLegacy,
  });
  completeOnboarding(db, LINKED_ID);
  db.prepare(
    'UPDATE legacy_members SET claimed_by_member_id = ?, claimed_at = ? WHERE legacy_member_id = ?',
  ).run(LINKED_ID, '2024-01-12T10:00:00.000Z', linkedLegacy);
  db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(linkedHp, LINKED_ID);

  db.close();

  createApp = await importApp();
});

afterAll(() => {
  cleanupTestDb(dbPath);
});

// ── GET /members ───────────────────────────────────────────────────────────────

describe('GET /members — removed (no landing page)', () => {
  it('returns 404; membership lives on /ifpa and authentication on /login', async () => {
    const app = createApp();
    const res = await request(app).get('/members');
    expect(res.status).toBe(404);
  });

  it('returns 404 even for an authenticated member', async () => {
    const app = createApp();
    const res = await request(app)
      .get('/members')
      .set('Cookie', ownCookie());
    expect(res.status).toBe(404);
  });
});

// ── GET /members/:memberKey ─────────────────────────────────────────────────────

describe('GET /members/:memberKey — profile view', () => {
  it('unauthenticated → 302 to /login with returnTo', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${OWN_SLUG}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/login?returnTo=%2Fmembers%2F${OWN_SLUG}`);
  });

  it('own profile → 200', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    // The owner would otherwise lose the one way into editing their profile;
    // the profile is the member area's top page, so it carries no back link.
    expect(res.text).toContain(`<a href="/members/${OWN_SLUG}/edit" class="btn btn-primary">`);
    expect(res.text).not.toContain('page-back-link');
  });

  it("another member's profile → 200 read-only view for an authenticated viewer (no edit links, no payment/audit surfaces)", async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Test Member');
    // Read-only: the own-profile affordances must not leak to other viewers.
    expect(res.text).not.toContain(`/members/${OWN_SLUG}/edit`);
    expect(res.text).not.toContain('Change Password');
  });

  it("another member's profile shows the login email only when the owner opted in (email_visibility)", async () => {
    const app = createApp();

    // Default email_visibility is 'private': no email for other viewers.
    const hidden = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', otherCookie());
    expect(hidden.status).toBe(200);
    expect(hidden.text).not.toContain('testmember@example.com');

    const db = new BetterSqlite3(dbPath);
    db.prepare("UPDATE members SET email_visibility = 'members' WHERE id = ?").run(OWN_ID);
    db.close();
    try {
      const shown = await request(app)
        .get(`/members/${OWN_SLUG}`)
        .set('Cookie', otherCookie());
      expect(shown.status).toBe(200);
      expect(shown.text).toContain('testmember@example.com');
    } finally {
      const restore = new BetterSqlite3(dbPath);
      restore.prepare("UPDATE members SET email_visibility = 'private' WHERE id = ?").run(OWN_ID);
      restore.close();
    }
  });

  it('an anonymous visitor still cannot see an ordinary member profile (redirects to login), and a public HoF profile never carries the email even when visibility is members-only', async () => {
    const app = createApp();
    const anon = await request(app).get(`/members/${OWN_SLUG}`);
    expect(anon.status).toBe(302);

    const db = new BetterSqlite3(dbPath);
    db.prepare("UPDATE members SET is_hof = 1, email_visibility = 'members' WHERE id = ?").run(OTHER_ID);
    db.close();
    try {
      const hof = await request(app).get(`/members/${OTHER_SLUG}`);
      expect(hof.status).toBe(200);
      // Contact fields never reach an unauthenticated page.
      expect(hof.text).not.toContain('othermember@example.com');
      // Tier badges are member-visible only.
      expect(hof.text).not.toContain('badge-tier');

      // The same profile viewed by a logged-in member carries both.
      const authed = await request(app)
        .get(`/members/${OTHER_SLUG}`)
        .set('Cookie', ownCookie());
      expect(authed.status).toBe(200);
      expect(authed.text).toContain('othermember@example.com');
      expect(authed.text).toContain('badge-tier');
    } finally {
      const restore = new BetterSqlite3(dbPath);
      restore.prepare("UPDATE members SET is_hof = 0, email_visibility = 'private' WHERE id = ?").run(OTHER_ID);
      restore.close();
    }
  });

  it('nonexistent member key → 404', async () => {
    const app = createApp();
    // Authenticate as a real member; the URL slug is what must not exist.
    const res = await request(app)
      .get('/members/does-not-exist')
      .set('Cookie', ownCookie());
    expect(res.status).toBe(404);
  });

  it('own profile renders a Change Password link to /edit/password', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="/members/${OWN_SLUG}/edit/password"`);
    expect(res.text).toContain('Change Password');
  });

  it("own dashboard links to the member's own contact-admin form, the link opens it, and another member's profile carries no such link", async () => {
    const app = createApp();
    const contactHref = `/members/${OWN_SLUG}/contact-admin`;

    // Without the link a member on their dashboard has no visible way to reach an administrator.
    const own = await request(app).get(`/members/${OWN_SLUG}`).set('Cookie', ownCookie());
    expect(own.status).toBe(200);
    expect(own.text).toContain(`href="${contactHref}"`);

    // A link pointing at a form the owner cannot open is a dead end.
    const form = await request(app).get(contactHref).set('Cookie', ownCookie());
    expect(form.status).toBe(200);
    expect(form.text).toContain(`action="${contactHref}"`);

    // The form is owner-only, so a viewer of someone else's profile must not be offered it.
    const other = await request(app).get(`/members/${OWN_SLUG}`).set('Cookie', otherCookie());
    expect(other.status).toBe(200);
    expect(other.text).not.toContain('/contact-admin');
  });

  it('shows "Competing since {year}" on the profile when first_competition_year is set', async () => {
    const db = new BetterSqlite3(dbPath);
    db.prepare('UPDATE members SET first_competition_year = 2010, show_first_competition_year = 1 WHERE id = ?').run(OWN_ID);
    db.close();
    try {
      const app = createApp();
      const res = await request(app)
        .get(`/members/${OWN_SLUG}`)
        .set('Cookie', ownCookie());
      expect(res.status).toBe(200);
      expect(res.text).toContain('Competing since 2010');
    } finally {
      const restore = new BetterSqlite3(dbPath);
      restore.prepare('UPDATE members SET first_competition_year = NULL, show_first_competition_year = 0 WHERE id = ?').run(OWN_ID);
      restore.close();
    }
  });

  it('shows the linked historical name in the facts strip under the hero, not in the hero, when it differs from the display name', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${LINKED_SLUG}`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(200);
    // The body is the first wrapper after the hero; the site header opens a
    // wrapper of its own before the hero.
    const heroStart = res.text.indexOf('<div class="hero');
    const bodyStart = res.text.indexOf('<div class="wrapper">', heroStart);
    expect(res.text.slice(heroStart, bodyStart)).toContain('<h1>');
    expect(res.text.slice(heroStart, bodyStart)).not.toContain('Linked Historical');
    expect(res.text.slice(bodyStart)).toMatch(/class="event-meta-row">[\s\S]*?Linked Historical/);
  });

  it('a history-only claimant (historical-person link, no legacy account) shows the historical name and HoF induction year', async () => {
    const db = new BetterSqlite3(dbPath);
    const CASEC_ID = 'member-casec';
    const CASEC_SLUG = 'member_casec';
    const hp = insertHistoricalPerson(db, {
      person_name: 'Casey Halloffamer', hof_member: 1, hof_induction_year: 2015,
    });
    insertMember(db, {
      id: CASEC_ID, slug: CASEC_SLUG, display_name: 'Casey C',
      login_email: 'casec@example.com',
    });
    completeOnboarding(db, CASEC_ID);
    // Historical-person link only, no legacy account claimed: the profile read
    // must still surface the historical name and honor year.
    db.prepare('UPDATE members SET historical_person_id = ?, is_hof = 1 WHERE id = ?').run(hp, CASEC_ID);
    db.close();

    const app = createApp();
    const res = await request(app)
      .get(`/members/${CASEC_SLUG}`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(200);
    const bodyStart = res.text.indexOf('<div class="wrapper">', res.text.indexOf('<div class="hero'));
    expect(res.text.slice(bodyStart)).toMatch(/class="event-meta-row">[\s\S]*?Casey Halloffamer/);
    expect(res.text).toContain('Member of the Footbag Hall of Fame (2015)');
  });

  it('shows the historical name in the facts strip even when the member has no location on file', async () => {
    // Defect caught: the facts strip renders only for a member with a
    // location, so a member with none loses their competition name entirely.
    const db = new BetterSqlite3(dbPath);
    const NOLOC_ID = 'member-noloc';
    const NOLOC_SLUG = 'member_noloc';
    const hp = insertHistoricalPerson(db, { person_name: 'Nowhere Recorded' });
    insertMember(db, {
      id: NOLOC_ID, slug: NOLOC_SLUG, display_name: 'Noloc Member',
      login_email: 'noloc@example.com', city: null, region: null, country: null,
    });
    completeOnboarding(db, NOLOC_ID);
    db.prepare('UPDATE members SET historical_person_id = ? WHERE id = ?').run(hp, NOLOC_ID);
    db.close();

    const res = await request(createApp())
      .get(`/members/${NOLOC_SLUG}`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/class="event-meta-row">[\s\S]*?Nowhere Recorded/);
  });

  it('shows the IFPA Board line on a board member profile', async () => {
    const db = new BetterSqlite3(dbPath);
    const BOARD_ID = 'member-board';
    const BOARD_SLUG = 'member_board';
    insertMember(db, {
      id: BOARD_ID, slug: BOARD_SLUG, display_name: 'Board Member',
      login_email: 'boardmember@example.com',
    });
    completeOnboarding(db, BOARD_ID);
    db.prepare('UPDATE members SET is_board = 1 WHERE id = ?').run(BOARD_ID);
    db.close();

    const app = createApp();
    const res = await request(app)
      .get(`/members/${BOARD_SLUG}`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Member of the IFPA Board of Directors');
  });

  it('own profile links to the Payment History page and does not list it as coming soon', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="/members/${OWN_SLUG}/payments"`);
    // The coming-soon card does not promise payment history as unbuilt.
    expect(res.text).not.toContain('Payments &amp; Donations');
  });
});

// ── GET /members/:memberKey/edit ────────────────────────────────────────────────

describe('GET /members/:memberKey/edit — edit form', () => {
  it('unauthenticated → 302 to /login with returnTo', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${OWN_SLUG}/edit`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/login?returnTo=%2Fmembers%2F${OWN_SLUG}%2Fedit`);
  });

  it('own profile → 200 with form fields', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('emailVisibility');
    expect(res.text).not.toContain('name="displayName"');
    // The name and profile URL can be changed by an admin, so the page must not
    // tell the member they are permanent.
    expect(res.text).not.toContain('are permanent');
    // One way back up to the profile, after the form, not above it.
    const backs = [...res.text.matchAll(/<p class="page-back-link"><a href="([^"]+)"/g)];
    expect(backs.map((m) => m[1])).toEqual([`/members/${OWN_SLUG}`]);
    expect(res.text.indexOf('page-back-link')).toBeGreaterThan(res.text.lastIndexOf('</form>'));
  });

  it('a member with no gender set sees the gender control default to undisclosed', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text, 'undisclosed is preselected').toMatch(/name="gender" value="undisclosed"[^>]*checked/);
    expect(res.text, 'male is not preselected').not.toMatch(/name="gender" value="male"[^>]*checked/);
  });

  it("another member's edit page → 404", async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', otherCookie());
    expect(res.status).toBe(404);
  });

  it('unlinked but onboarding-complete member: the administrator route persists', async () => {
    // The wizard's claim task is the sole claim and anchor surface and it
    // closes when signing up finishes, so a member who is still unlinked
    // afterward is offered the route that remains: the identity-link topic of
    // their own contact form, which an administrator answers by applying the
    // link.
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(`href="/members/${OWN_SLUG}/contact-admin?category`);
    expect(res.text).toContain('identity_link_issue');
    expect(res.text).toContain('Ask an administrator to link your history');
    expect(res.text).not.toContain('/register/wizard/legacy_claim');
  });

  it('fully-linked member: link-history CTA is hidden', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${LINKED_SLUG}/edit`)
      .set('Cookie', linkedCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('/register/wizard/legacy_claim');
    expect(res.text).not.toContain('Ask an administrator to link your history');
    expect(res.text).not.toContain('Ask an administrator to link your old footbag.org account');
    expect(res.text).not.toContain('Ask an administrator to link your competition history');
  });

  // The date is what matches a member to their legacy account and their
  // competition records, so the member owns it and the edit form offers it as
  // three parts they can change, not as a fixed line they must write in about.
  it('offers the stored date of birth as three editable parts', async () => {
    const app = createApp();
    const db = new BetterSqlite3(dbPath);
    db.prepare('UPDATE members SET birth_date = ? WHERE id = ?').run('1990-03-15', OWN_ID);
    db.close();
    try {
      const res = await request(app)
        .get(`/members/${OWN_SLUG}/edit`)
        .set('Cookie', ownCookie());
      expect(res.status).toBe(200);
      expect(res.text).toContain('name="birthDay"');
      expect(res.text).toContain('value="15"');
      expect(res.text).toContain('<option value="3" selected>March</option>');
      expect(res.text).toContain('value="1990"');
    } finally {
      const restore = new BetterSqlite3(dbPath);
      restore.prepare('UPDATE members SET birth_date = NULL WHERE id = ?').run(OWN_ID);
      restore.close();
    }
  });

  it('Save is wired to the profile form — form not nested, submit associated', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    // A nested <form> closes the outer form at the first </form> and orphans the
    // Save button, so the profile silently submits nothing. Guard against it.
    let depth = 0;
    let maxDepth = 0;
    for (const m of res.text.matchAll(/<form\b|<\/form>/g)) {
      if (m[0] === '</form>') depth -= 1;
      else { depth += 1; if (depth > maxDepth) maxDepth = depth; }
    }
    expect(maxDepth).toBeLessThanOrEqual(1);
    // Save belongs to the profile form (rendered inside it or via the form= attribute).
    expect(res.text).toMatch(/<form\b[^>]*\bid="profileEditForm"/);
    expect(res.text).toMatch(/<button[^>]*\bform="profileEditForm"[^>]*>\s*Save/);
  });
});

// ── POST /members/:memberKey/edit ───────────────────────────────────────────────

describe('POST /members/:memberKey/edit — save profile', () => {
  it('unauthenticated → 302 to /login, with no return to the post-only address', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .type('form')
      .send({ bio: '', city: 'Portland', region: 'OR', country: 'US', phone: '', emailVisibility: 'private', birthDay: '14', birthMonth: '3', birthYear: '1978' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  it("another member's profile edit → 404 (cross-member write guard)", async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', otherCookie())
      .type('form')
      .send({ bio: '', city: 'Portland', region: 'OR', country: 'US', phone: '', emailVisibility: 'private', birthDay: '14', birthMonth: '3', birthYear: '1978' });
    expect(res.status).toBe(404);
  });

  it('bio exceeding 1000 characters → 422 with error message', async () => {
    const app = createApp();
    const longBio = 'B'.repeat(1001);
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({ bio: longBio, city: '', region: '', country: '', phone: '', emailVisibility: 'private' });
    expect(res.status).toBe(422);
    expect(res.text).toContain('1000 characters');
  });

  it('invalid emailVisibility value is silently coerced to private — no 422', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({
        bio:             '',
        city:            'Portland',
        region:          'OR',
        country:         'US',
        phone:           '',
        birthDay:        '14',
        birthMonth:      '3',
        birthYear:       '1978',
        emailVisibility: 'bad-value',
      });
    // Service coerces bad visibility to 'private' — no validation error.
    expect(res.status).toBe(303);
  });

  it('valid input → 303 redirect to own profile (slug unchanged)', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({
        bio:             'A short bio.',
        city:            'Portland',
        region:          'OR',
        country:         'US',
        phone:           '',
        birthDay:        '14',
        birthMonth:      '3',
        birthYear:       '1978',
        emailVisibility: 'members',
      });
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`/members/${OWN_SLUG}`);
  });

  // Gender is editable to one of the three stored values. A save that omits or
  // sends an unrecognized value must leave the existing value intact rather
  // than clearing it (the control is not re-confirmed on every unrelated save).
  function genderOf(id: string): string | null {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      const row = db.prepare('SELECT gender FROM members WHERE id = ?').get(id) as { gender: string | null } | undefined;
      return row ? row.gender : null;
    } finally {
      db.close();
    }
  }
  function setGender(id: string, gender: string | null): void {
    const db = new BetterSqlite3(dbPath);
    try {
      db.prepare('UPDATE members SET gender = ? WHERE id = ?').run(gender, id);
    } finally {
      db.close();
    }
  }

  it('saves a selected gender value', async () => {
    setGender(OWN_ID, null);
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({ bio: '', city: 'Portland', region: 'OR', country: 'US', phone: '', emailVisibility: 'private', birthDay: '14', birthMonth: '3', birthYear: '1978', gender: 'female' });
    expect(res.status).toBe(303);
    expect(genderOf(OWN_ID)).toBe('female');
  });

  it('omitting gender leaves the stored value unchanged', async () => {
    setGender(OWN_ID, 'male');
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({ bio: '', city: 'Portland', region: 'OR', country: 'US', phone: '', emailVisibility: 'private', birthDay: '14', birthMonth: '3', birthYear: '1978' });
    expect(res.status).toBe(303);
    expect(genderOf(OWN_ID)).toBe('male');
  });

  it('an unrecognized gender value leaves the stored value unchanged', async () => {
    setGender(OWN_ID, 'undisclosed');
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({ bio: '', city: 'Portland', region: 'OR', country: 'US', phone: '', emailVisibility: 'private', birthDay: '14', birthMonth: '3', birthYear: '1978', gender: 'nonsense' });
    expect(res.status).toBe(303);
    expect(genderOf(OWN_ID)).toBe('undisclosed');
  });

  function profileColumns(id: string): { bio: string; phone_visible: number; show_first_competition_year: number } {
    const db = new BetterSqlite3(dbPath, { readonly: true });
    try {
      return db.prepare('SELECT bio, phone_visible, show_first_competition_year FROM members WHERE id = ?').get(id) as {
        bio: string; phone_visible: number; show_first_competition_year: number;
      };
    } finally {
      db.close();
    }
  }

  // Defect caught: a save posting one field twice (a hand-made request) throws
  // a server error or saves part of it, or the refused form comes back with the
  // bio and links the member typed replaced by what is stored, so they retype
  // them; or the refused field's message is not beside the field it names.
  it('a repeated field → 422 with its message beside it, the rest of the form kept, nothing saved; the corrected form saves', async () => {
    const before = profileColumns(OWN_ID).bio;
    const app = createApp();
    const fields = [
      'bio=Kept+repeated-field+bio', 'city=Portland', 'region=OR', 'country=US',
      'birthDay=14', 'birthMonth=3', 'birthYear=1978', 'emailVisibility=private',
      'link_label=Kept+first+label', 'link_url=https%3A%2F%2Fone.example',
      'link_label=Kept+second+label', 'link_url=https%3A%2F%2Ftwo.example',
    ];
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send([...fields, 'phone=555-0100', 'phone=555-0199'].join('&'));
    expect(res.status).toBe(422);
    const fieldBlock = (id: string) => {
      const at = res.text.indexOf(`id="${id}"`);
      return res.text.slice(at, res.text.indexOf('</div>', at));
    };
    expect(fieldBlock('phone')).toContain('class="form-field-error"');
    expect(fieldBlock('bio')).not.toContain('class="form-field-error"');
    expect(fieldBlock('bio')).toContain('Kept repeated-field bio');
    expect(fieldBlock('link_label_0')).toContain('value="Kept first label"');
    expect(fieldBlock('link_url_0')).toContain('value="https://one.example"');
    expect(fieldBlock('link_label_1')).toContain('value="Kept second label"');
    expect(fieldBlock('link_url_1')).toContain('value="https://two.example"');
    expect(profileColumns(OWN_ID).bio).toBe(before);

    const corrected = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send([...fields, 'phone=555-0100'].join('&'));
    expect(corrected.status).toBe(303);
    expect(profileColumns(OWN_ID).bio).toBe('Kept repeated-field bio');
  });

  // Defect caught: a checkbox posted as the form posts it (a hidden 0 then the
  // checked box's 1) saves as unchecked, or an absent box flips a setting the
  // member never touched.
  it('a checked box posted after its hidden 0 saves as checked; an absent box keeps its default', async () => {
    const app = createApp();
    const base = 'bio=&city=Portland&region=OR&country=US&birthDay=14&birthMonth=3&birthYear=1978&emailVisibility=private';
    const checked = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send(`${base}&phoneVisible=0&phoneVisible=1&showFirstCompetitionYear=0&showFirstCompetitionYear=1`);
    expect(checked.status).toBe(303);
    expect(profileColumns(OWN_ID)).toMatchObject({ phone_visible: 1, show_first_competition_year: 1 });

    const absent = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send(base);
    expect(absent.status).toBe(303);
    expect(profileColumns(OWN_ID)).toMatchObject({ phone_visible: 0, show_first_competition_year: 0 });
  });

  // Defect caught: a save that does not carry the contact-email setting (a
  // hand-made request) widens the member's email to every signed-in member.
  it('a save without the contact-email setting keeps the email private', async () => {
    const app = createApp();
    const visibilityOf = () => {
      const db = new BetterSqlite3(dbPath, { readonly: true });
      try {
        return (db.prepare('SELECT email_visibility FROM members WHERE id = ?').get(OWN_ID) as { email_visibility: string }).email_visibility;
      } finally {
        db.close();
      }
    };
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send('bio=Email+setting+absent&city=Portland&region=OR&country=US&birthDay=14&birthMonth=3&birthYear=1978');
    expect(res.status).toBe(303);
    expect(visibilityOf()).toBe('private');
  });

  // Profile edit was unlimited per session, allowing DB
  // write amplification + audit-table inflation. Limit gates the controller
  // entry before any service work; tunable via system_config_current.
  it('member exceeding profile-edit rate-limit → 429 with Retry-After', async () => {
    const rlMod = await import('../../src/services/rateLimitService');
    rlMod.resetRateLimitForTests();
    const tuneDb = new BetterSqlite3(dbPath);
    insertSystemConfig(tuneDb, {
      config_key: 'profile_edit_rate_limit_per_hour',
      value_json: '2',
    });
    tuneDb.close();
    try {
      const app = createApp();
      // Each save changes the bio: a save that changes nothing spends no edit,
      // so only real changes fill the bucket.
      const validBody = { bio: '', city: 'Portland', region: 'OR', country: 'US', phone: '', emailVisibility: 'private', birthDay: '14', birthMonth: '3', birthYear: '1978' };
      for (let i = 0; i < 2; i++) {
        const ok = await request(app)
          .post(`/members/${OWN_SLUG}/edit`)
          .set('Cookie', ownCookie())
          .type('form')
          .send({ ...validBody, bio: `Rate-limited edit ${i}` });
        expect(ok.status).toBe(303);
      }
      const blocked = await request(app)
        .post(`/members/${OWN_SLUG}/edit`)
        .set('Cookie', ownCookie())
        .type('form')
        .send({ ...validBody, bio: 'Rate-limited edit 2' });
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      rlMod.resetRateLimitForTests();
    }
  });
});

// ── Gender public visibility (opt-in) ───────────────────────────────────────

describe('gender public visibility', () => {
  function setGenderCols(id: string, gender: string | null, showGender: 0 | 1): void {
    const db = new BetterSqlite3(dbPath);
    try {
      db.prepare('UPDATE members SET gender = ?, show_gender = ? WHERE id = ?').run(gender, showGender, id);
    } finally {
      db.close();
    }
  }

  it('shows an opted-in member gender to an authenticated viewer', async () => {
    setGenderCols(OTHER_ID, 'female', 1);
    const app = createApp();
    const res = await request(app).get(`/members/${OTHER_SLUG}`).set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Gender: Female');
  });

  // Defect caught: the member's own profile leaves out the gender other members
  // see there, or shows one they chose to keep hidden.
  it('shows the member their own gender as other members see it, and only when they chose to show it', async () => {
    const own = async (): Promise<string> => {
      const res = await request(createApp()).get(`/members/${OWN_SLUG}`).set('Cookie', ownCookie());
      expect(res.status).toBe(200);
      return res.text;
    };
    setGenderCols(OWN_ID, 'female', 1);
    expect(await own()).toContain('Gender: Female');
    setGenderCols(OWN_ID, 'female', 0);
    expect(await own()).not.toContain('Gender:');
    setGenderCols(OWN_ID, 'undisclosed', 1);
    expect(await own()).not.toContain('Gender:');
    setGenderCols(OWN_ID, null, 0);
  });

  it('hides gender when the member has not opted in', async () => {
    setGenderCols(OTHER_ID, 'female', 0);
    const app = createApp();
    const res = await request(app).get(`/members/${OTHER_SLUG}`).set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Gender:');
  });

  it('shows nothing when opted in but the value is undisclosed', async () => {
    setGenderCols(OTHER_ID, 'undisclosed', 1);
    const app = createApp();
    const res = await request(app).get(`/members/${OTHER_SLUG}`).set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('Gender:');
  });

  it('hides an opted-in gender from an unauthenticated viewer but shows it to a signed-in one', async () => {
    // A HoF member profile is reachable anonymously; gender stays member-only.
    const hofId = 'member-gender-hof';
    const hofSlug = 'gender_hof_member';
    const db = new BetterSqlite3(dbPath);
    try {
      insertMember(db, {
        id: hofId, slug: hofSlug, display_name: 'Gender Hof',
        login_email: 'genderhof@example.com', is_hof: 1, gender: 'male', show_gender: 1,
      });
    } finally {
      db.close();
    }
    const app = createApp();
    const anon = await request(app).get(`/members/${hofSlug}`);
    expect(anon.status).toBe(200);
    expect(anon.text).not.toContain('Gender:');
    const authed = await request(app).get(`/members/${hofSlug}`).set('Cookie', ownCookie());
    expect(authed.text).toContain('Gender: Male');
  });

  it('persists the show_gender toggle from profile edit', async () => {
    const app = createApp();
    const res = await request(app)
      .post(`/members/${OWN_SLUG}/edit`)
      .set('Cookie', ownCookie())
      .type('form')
      .send({ bio: '', city: 'Portland', region: 'OR', country: 'US', phone: '', emailVisibility: 'private', birthDay: '14', birthMonth: '3', birthYear: '1978', gender: 'male', showGender: '1' });
    expect(res.status).toBe(303);
    const db = new BetterSqlite3(dbPath, { readonly: true });
    const row = db.prepare('SELECT gender, show_gender FROM members WHERE id = ?').get(OWN_ID) as { gender: string; show_gender: number };
    db.close();
    expect(row.gender).toBe('male');
    expect(row.show_gender).toBe(1);
  });

  it('shows an opted-in member gender in search results', async () => {
    setGenderCols(OTHER_ID, 'female', 1);
    const app = createApp();
    const res = await request(app).get(`/members/${OWN_SLUG}?q=Other`).set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Female');
  });
});

// ── GET /members/:memberKey/<section> — no placeholder pages ────────────────────

describe('GET /members/:memberKey/<section> — no placeholder pages', () => {
  // Defect caught: a "coming soon" placeholder comes back under the member's
  // own profile, telling a member a feature exists that does not. The two
  // former placeholder sections are no page at all, for the owner too.
  for (const section of ['media', 'settings']) {
    it(`own profile /${section} is not found`, async () => {
      const app = createApp();
      const res = await request(app)
        .get(`/members/${OWN_SLUG}/${section}`)
        .set('Cookie', ownCookie());
      expect(res.status).toBe(404);
      expect(res.text).not.toMatch(/coming soon/i);
    });
  }

  // Defect caught: an unknown member URL answers a signed-out visitor with the
  // sign-in form, telling them the page exists and they need only log in.
  it('a signed-out visitor gets not-found for an unknown section, not the sign-in form', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${OWN_SLUG}/settings`);
    expect(res.status).toBe(404);
    expect(res.headers.location).toBeUndefined();
  });

  it('the account-deletion section is a real confirmation page, not a stub', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/delete`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('coming soon');
    expect(res.text).toContain('Deleting your account is permanent');
  });

  it('unknown section → 404', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${OWN_SLUG}/not-a-real-section`)
      .set('Cookie', ownCookie());
    expect(res.status).toBe(404);
  });
});
