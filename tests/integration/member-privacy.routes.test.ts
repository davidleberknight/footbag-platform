/**
 * Integration tests for member privacy boundaries.
 *
 * Covers:
 *   - Honors-gated public profiles (HoF/BAP accessible without auth; regular members not)
 *   - The honoree exception publishes the honor record only: a visitor sees the
 *     name, country, honor badge and biography, never the locality or links,
 *     and no biography that holds a contact detail
 *   - PII not leaked on public profiles
 *   - show_competitive_results flag
 *   - Purged members excluded from all queries, and the honoree exception to
 *     that: an erased honoree's record stands and goes on publishing
 *   - Deceased members cannot log in
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from '../fixtures/supertestWithOrigin';
import { hashTestPassword } from '../fixtures/hashTestPassword';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { insertMember, insertMemberLink, insertErasureLog, insertHistoricalPerson, insertTag, insertEvent, insertDiscipline, insertResultsUpload, insertResultEntry, insertResultParticipant, createTestSessionJwt } from '../fixtures/factories';

const { dbPath } = setTestEnv('3060');

// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let createApp: Awaited<ReturnType<typeof importApp>>;

const HOF_SLUG     = 'hof_player';
const BAP_SLUG     = 'bap_player';
const REGULAR_SLUG = 'regular_player';
const PURGED_SLUG  = 'purged_player';
const PURGED_HOF_SLUG = 'purged_hof_player';
const DECEASED_SLUG = 'deceased_player';
const HOF_NORESULTS_SLUG = 'hof_noresults';
const VIEWER_ID    = 'viewer-001';
const VIEWER_SLUG  = 'viewer_user';

const HOF_BIO        = 'Freestyle shredder and lifelong footbag advocate.';
const EMAIL_BIO      = 'Write to me at old.friend@example.com any time.';
const PHONE_BIO      = 'Champion in 1998 1999 2001, now a coach. Call (303) 555 0142 any time.';
const LATE_PHONE_BIO = 'First title on 12.06.1998. Call (303) 555 0143 any time.';
const CHAT_BIO       = 'Find me on Skype: oldfriend';
const YEARS_BIO      = 'World champion 1998, 1999, 2001 and 1994-1996. Titles 1986 1987 1988, best run 12,034.';
const HOF_CITY       = 'Boulder';
const HOF_REGION     = 'CO';
const HOF_COUNTRY    = 'United States';
const HOF_LINK_LABEL = 'Personal Site';
const HOF_LINK_URL   = 'https://hofplayer.example.com/';

const DECEASED_EMAIL    = 'deceased@example.com';
const DECEASED_PASSWORD = 'DeceasedPass1!';

function viewerCookie(): string {
  return `__Host-footbag_session=${createTestSessionJwt({ memberId: VIEWER_ID })}`;
}

beforeAll(async () => {
  const db = createTestDb(dbPath);

  // Viewer (authenticated user who is not any of the test subjects)
  insertMember(db, { id: VIEWER_ID, slug: VIEWER_SLUG, display_name: 'Viewer User' });

  // HoF member with results, a biography, and the locality and external link an
  // honoree's profile keeps member-only.
  const hofId = insertMember(db, {
    id: 'hof-001', slug: HOF_SLUG, display_name: 'HoF Player',
    is_hof: 1, show_competitive_results: 1,
    login_email: 'hof@example.com',
    legacy_member_id: 'legacy-hof-001',
    bio: HOF_BIO,
    city: HOF_CITY, region: HOF_REGION, country: HOF_COUNTRY,
  });
  insertMemberLink(db, hofId, { label: HOF_LINK_LABEL, url: HOF_LINK_URL });
  // Create a linked historical person and result for this HoF member
  insertHistoricalPerson(db, {
    person_id: 'hp-hof-001', person_name: 'HoF Player',
    legacy_member_id: 'legacy-hof-001',
    event_count: 1, placement_count: 1, hof_member: 1,
  });
  const evtId = insertEvent(db, { status: 'completed', title: 'HoF Event' });
  const discId = insertDiscipline(db, evtId);
  const uploadId = insertResultsUpload(db, evtId, hofId);
  const entryId = insertResultEntry(db, evtId, uploadId, discId, { placement: 1 });
  insertResultParticipant(db, entryId, 'HoF Player', { historical_person_id: 'hp-hof-001' });

  // Honorees whose biography holds a contact detail, and one whose holds figures
  // that only look like one.
  for (const [slug, bio] of [
    ['contact_bio_email', EMAIL_BIO], ['contact_bio_phone', PHONE_BIO],
    ['contact_bio_late_phone', LATE_PHONE_BIO],
    ['contact_bio_chat', CHAT_BIO], ['bio_with_years', YEARS_BIO],
  ] as const) {
    insertMember(db, { id: slug, slug, display_name: `Honoree ${slug}`, is_bap: 1, bio });
  }

  // BAP member
  insertMember(db, {
    id: 'bap-001', slug: BAP_SLUG, display_name: 'BAP Player',
    is_bap: 1,
    login_email: 'bap@example.com',
  });

  // Regular member (neither HoF nor BAP)
  insertMember(db, {
    id: 'regular-001', slug: REGULAR_SLUG, display_name: 'Regular Player',
    login_email: 'regular@example.com',
  });

  // HoF member with show_competitive_results = 0
  insertMember(db, {
    id: 'hof-noresults-001', slug: HOF_NORESULTS_SLUG, display_name: 'HoF No Results',
    is_hof: 1, show_competitive_results: 0,
    login_email: 'hofnoresults@example.com',
    legacy_member_id: 'legacy-hof-nr',
  });
  insertHistoricalPerson(db, {
    person_id: 'hp-hof-nr', person_name: 'HoF No Results',
    legacy_member_id: 'legacy-hof-nr',
    event_count: 1, placement_count: 1, hof_member: 1,
  });
  // A real result behind the setting, so the setting is what keeps it off the page.
  const hiddenEntryId = insertResultEntry(db, evtId, uploadId, discId, { placement: 2 });
  insertResultParticipant(db, hiddenEntryId, 'HoF No Results', { historical_person_id: 'hp-hof-nr' });

  // An erased account: deleted, credentials gone, and a ledger row recording the
  // full purge. No honor, so the record does not stand and the profile is gone.
  insertMember(db, {
    id: 'purged-001', slug: PURGED_SLUG, display_name: 'Deleted Member',
    deleted_at: '2025-05-01T00:00:00.000Z',
    personal_data_purged_at: '2025-06-01T00:00:00.000Z',
  });
  insertErasureLog(db, 'purged-001');

  // The same erasure applied to an honoree. A Hall of Fame honor is for life, so
  // the record stands and keeps publishing whatever became of the account.
  insertMember(db, {
    id: 'purged-hof-001', slug: PURGED_HOF_SLUG, display_name: 'Purged HoF Player',
    deleted_at: '2025-05-01T00:00:00.000Z',
    personal_data_purged_at: '2025-06-01T00:00:00.000Z',
    country: HOF_COUNTRY, bio: HOF_BIO,
    is_hof: 1,
  });
  insertErasureLog(db, 'purged-hof-001');

  // Deceased member with valid credentials
  const deceasedHash = await hashTestPassword(DECEASED_PASSWORD);
  insertMember(db, {
    id: 'deceased-001', slug: DECEASED_SLUG, display_name: 'Deceased Player',
    login_email: DECEASED_EMAIL, password_hash: deceasedHash,
    is_deceased: 1, is_hof: 1,
  });

  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

// ── HoF public profile ───────────────────────────────────────────────────────

describe('GET /members/:slug — HoF public profile', () => {
  it('accessible without auth', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${HOF_SLUG}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('HoF Player');
  });

  it('does not expose login_email', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${HOF_SLUG}`);
    expect(res.text).not.toContain('hof@example.com');
  });

  it('does not contain profile edit form fields', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${HOF_SLUG}`);
    expect(res.text).not.toContain('name="bio"');
    expect(res.text).not.toContain('name="phone"');
    expect(res.text).not.toContain('name="emailVisibility"');
  });

  it('renders the honor record to a visitor: name, country and the honor badge', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${HOF_SLUG}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('HoF Player');
    expect(res.text).toContain(HOF_COUNTRY);
    expect(res.text).toContain('Hall of Fame');
  });

  // Defect caught: a contact detail an honoree once typed into their biography
  // reaches everyone, or a member loses the biography it sits in.
  it.each([
    ['an email address', 'contact_bio_email', EMAIL_BIO],
    ['a phone number', 'contact_bio_phone', PHONE_BIO],
    ['a phone number after a date', 'contact_bio_late_phone', LATE_PHONE_BIO],
    ['a chat handle', 'contact_bio_chat', CHAT_BIO],
  ])('withholds a biography holding %s from a visitor, and shows it to a member', async (_what, slug, bio) => {
    const visitor = await request(createApp()).get(`/members/${slug}`);
    expect(visitor.status).toBe(200);
    expect(visitor.text).not.toContain(bio);
    const member = await request(createApp()).get(`/members/${slug}`).set('Cookie', viewerCookie());
    expect(member.text).toContain(bio);
  });

  // Defect caught: the years or scores in an honoree's story are taken for a
  // phone number and the public biography disappears.
  it('shows a visitor a biography that holds years and scores', async () => {
    const res = await request(createApp()).get('/members/bio_with_years');
    expect(res.status).toBe(200);
    expect(res.text).toContain(YEARS_BIO);
  });

  it('shows a visitor the biography, and withholds the locality and the external links', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${HOF_SLUG}`);
    expect(res.text).toContain(HOF_BIO);
    expect(res.text).not.toContain(HOF_CITY);
    expect(res.text).not.toContain(HOF_LINK_LABEL);
    expect(res.text).not.toContain(HOF_LINK_URL);
    // The location entry carries the country alone: any surviving city or
    // region would change this entry, so it pins both at once.
    expect(res.text).toContain(`<span>Country: ${HOF_COUNTRY}</span>`);
  });

  it('shows the biography, the locality and the external links to a signed-in member', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${HOF_SLUG}`)
      .set('Cookie', viewerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(HOF_BIO);
    expect(res.text).toContain(HOF_LINK_LABEL);
    expect(res.text).toContain(HOF_LINK_URL);
    expect(res.text).toContain(
      `<span>Location: ${HOF_CITY}, ${HOF_REGION}, ${HOF_COUNTRY}</span>`,
    );
  });
});

// ── BAP public profile ───────────────────────────────────────────────────────

describe('GET /members/:slug — BAP public profile', () => {
  it('accessible without auth', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${BAP_SLUG}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('BAP Player');
  });
});

// ── Writing a biography everyone can read ────────────────────────────────────

describe('GET /members/:slug/edit — the biography field', () => {
  // Defect caught: an honoree types private details into a biography they do
  // not know is public, or an ordinary member is told theirs is.
  it('warns an honoree of either kind that everyone can read it, and nobody else', async () => {
    const owners = [
      { id: 'hof-001', slug: HOF_SLUG, warned: true },
      { id: 'bap-001', slug: BAP_SLUG, warned: true },
      { id: 'regular-001', slug: REGULAR_SLUG, warned: false },
    ];
    for (const { id, slug, warned } of owners) {
      const res = await request(createApp()).get(`/members/${slug}/edit`)
        .set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId: id })}`);
      expect(res.status, slug).toBe(200);
      expect(res.text.includes('id="bio-public-hint"'), slug).toBe(warned);
      expect(res.text.includes('aria-describedby="bio-public-hint"'), slug).toBe(warned);
    }
  });
});

// ── Regular member (not HoF/BAP) ─────────────────────────────────────────────

describe('GET /members/:slug — regular member', () => {
  it('redirects to login without auth', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${REGULAR_SLUG}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('/login');
  });

  it('renders a read-only profile for a different authenticated member, without the private contact field', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${REGULAR_SLUG}`)
      .set('Cookie', viewerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain('Regular Player');
    // Default email_visibility is private: the login email must not appear.
    expect(res.text).not.toContain('regular@example.com');
  });
});

// ── show_competitive_results flag ─────────────────────────────────────────────

describe('show_competitive_results flag', () => {
  it('HoF with results enabled shows event data', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${HOF_SLUG}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('HoF Event');
  });

  it('HoF with results disabled omits event data', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${HOF_NORESULTS_SLUG}`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('HoF Event');
  });
});

// ── Purged member ─────────────────────────────────────────────────────────────

describe('purged member', () => {
  // A signed-out visitor gets one answer for every profile that is not public:
  // a real member's, an erased one's, and an address that never existed all
  // send them to sign in. Answering an unknown address differently would let
  // anyone test a name for whether that person has an account.
  it('answers a signed-out visitor the same for a hidden, an erased and an unknown profile', async () => {
    const app = createApp();
    const answers = await Promise.all(
      [REGULAR_SLUG, PURGED_SLUG, 'no_such_member_ever'].map(async (slug) => {
        const res = await request(app).get(`/members/${slug}`);
        return {
          status: res.status,
          location: String(res.headers.location ?? '').replace(slug, '<slug>'),
        };
      }),
    );
    expect(answers).toEqual([
      { status: 302, location: '/login?returnTo=%2Fmembers%2F<slug>' },
      { status: 302, location: '/login?returnTo=%2Fmembers%2F<slug>' },
      { status: 302, location: '/login?returnTo=%2Fmembers%2F<slug>' },
    ]);
  });

  it('profile returns 404 with auth', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${PURGED_SLUG}`)
      .set('Cookie', viewerCookie());
    expect(res.status).toBe(404);
  });
});

// ── Purged honoree ────────────────────────────────────────────────────────────
//
// A Hall of Fame or Big Add Posse honor is for life: erasure takes the personal
// data and never takes the honoree off the site, so the record goes on
// publishing at its own address whatever became of the account.

describe('purged honoree', () => {
  it('publishes the honor record to a visitor', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${PURGED_HOF_SLUG}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Purged HoF Player');
    expect(res.text).toContain(HOF_COUNTRY);
    // The biography is part of the honor record and outlives the account.
    expect(res.text).toContain(HOF_BIO);
  });

  it('publishes the biography to a member', async () => {
    const app = createApp();
    const res = await request(app)
      .get(`/members/${PURGED_HOF_SLUG}`)
      .set('Cookie', viewerCookie());
    expect(res.status).toBe(200);
    expect(res.text).toContain(HOF_BIO);
  });
});

// ── Deceased member ───────────────────────────────────────────────────────────

describe('deceased member', () => {
  it('cannot log in with valid credentials', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/login')
      .type('form')
      .send({ email: DECEASED_EMAIL, password: DECEASED_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.text).toContain('Invalid email or password. Please try again.');
  });

  it('public profile is still visible if HoF', async () => {
    const app = createApp();
    const res = await request(app).get(`/members/${DECEASED_SLUG}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Deceased Player');
  });
});
