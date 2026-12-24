/**
 * A lookup by key answers a record the viewer may not see exactly as it answers
 * a key that matches nothing.
 *
 * Every GET route addressed by a path parameter is a lookup, as is each one that
 * takes its key in the query (listed below by name), and a lookup that
 * answers "exists but not for you" differently from "no such thing" lets anyone
 * walk the key space and learn which members, unpublished events, removed items
 * or issued links exist. The rule is the same for every such route: equal
 * status, equal redirect target and equal body once the key itself is masked.
 *
 * The routes come from the deployed router, so a parameterised GET route added
 * tomorrow fails the completeness check until it has a probe here or an
 * exemption saying why its keys are public record.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { loadRouteTable } from '../fixtures/routeTable';
import {
  insertMember,
  insertEvent,
  insertMediaItem,
  insertNewsItem,
  insertTag,
  insertOnboardingTask,
  createTestSessionJwt,
} from '../fixtures/factories';
import { normalizeAntiEnumerationBody } from '../fixtures/normalizeAntiEnumerationBody';

const { dbPath } = setTestEnv('4451');
process.env.PAYMENT_ADAPTER = 'stub';

let createApp: Awaited<ReturnType<typeof importApp>>;

const VIEWER = 'enum-viewer';
const OTHER = 'enum-other';
// Still signing up, at the claim step, under a name that reaches no record here.
const REGISTRANT = 'enum-registrant';
const UNKNOWN_MEMBER = 'nobody_matches_this_zz';

/** Lookups whose key travels in the query, which the route table cannot show. */
const QUERY_KEYED = ['GET /verify', 'GET /password/reset'];

/** Keys of records that exist but that the viewer named in each probe may not see. */
const hidden = {
  liveMember: 'enum_other',
  pendingMember: 'enum_pending',
  deletedMember: 'enum_deleted',
  unverifiedMember: 'enum_unverified',
  draftEvent: '',
  canceledEvent: '',
  removedMedia: '',
  othersCheckout: '',
  usedVerifyToken: '',
  usedResetToken: '',
  heldRecord: 'hp-enum-held',
  hiddenNews: 'news_enum_hidden',
  futureNews: 'news_enum_future',
  canceledEventNews: 'news_enum_canceled_event',
  hiddenBlog: 'news_enum_blog_hidden',
  futureBlog: 'news_enum_blog_future',
  publicBlog: 'news_enum_blog_public',
};

type Viewer = 'anonymous' | 'member' | 'registrant';

interface Probe {
  viewer: Viewer;
  /** URL for an existing record the viewer may not see, and its key. */
  existing: () => { url: string; key: string };
  /** URL for a key that matches nothing, and that key. */
  unknown: { url: string; key: string };
}

type Classification =
  | { probes: () => Probe[] }
  | { exempt: string };

function cookieFor(viewer: Viewer): string | null {
  if (viewer === 'anonymous') return null;
  const memberId = viewer === 'member' ? VIEWER : REGISTRANT;
  return `__Host-footbag_session=${createTestSessionJwt({ memberId })}`;
}

/**
 * Same response once the key is masked: status, redirect target and body.
 * Returns what differed, or null, so one run reports every leaking route.
 */
async function difference(route: string, p: Probe): Promise<string | null> {
  const ex = p.existing();
  const fetchOne = async (url: string, key: string) => {
    const req = request(createApp()).get(url);
    const cookie = cookieFor(p.viewer);
    if (cookie) req.set('Cookie', cookie);
    const res = await req;
    const mask = (s: string) => s.split(key).join('KEY').split(encodeURIComponent(key)).join('KEY');
    return {
      status: res.status,
      location: mask(String(res.headers.location ?? '')),
      body: normalizeAntiEnumerationBody(mask(res.text ?? '')),
    };
  };
  const a = await fetchOne(ex.url, ex.key);
  const b = await fetchOne(p.unknown.url, p.unknown.key);
  const label = `${p.viewer} -> ${route} (existing ${ex.url} vs unknown ${p.unknown.url})`;
  if (a.status !== b.status) return `${label}: status ${a.status} vs ${b.status}`;
  if (a.location !== b.location) return `${label}: redirect ${a.location} vs ${b.location}`;
  if (a.body !== b.body) return `${label}: body differs`;
  return null;
}

/** Member-keyed routes: every other path parameter is filled with a placeholder. */
function memberUrl(path: string, key: string): string {
  return path.replace(':memberKey', key).replace(/:[^/]+/g, 'ph');
}

function memberProbes(path: string, viewers: Viewer[], keys: () => string[]): () => Probe[] {
  return () => viewers.flatMap((viewer) => keys().map((key) => ({
    viewer,
    existing: () => ({ url: memberUrl(path, key), key }),
    unknown: { url: memberUrl(path, UNKNOWN_MEMBER), key: UNKNOWN_MEMBER },
  })));
}

const PUBLIC_RECORD = 'existence is public record: the page is visitor-readable by design, so its key reveals nothing a visitor cannot already browse to';

/**
 * Every parameterised GET route, by its router path. Member-keyed routes are
 * filled in below from the router itself, because every one of them shares
 * one rule: a signed-in non-owner, and an anonymous visitor, get the same
 * answer for somebody else's key as for a key that matches nobody.
 */
const CLASSIFIED: Record<string, Classification> = {
  'GET /members/:memberKey': {
    // A visitor may not look members up at all, and a member may not see an
    // account that is still signing up (which is every unverified account, since
    // signing in needs verification and onboarding needs signing in) or one
    // that has been deleted.
    probes: () => [
      ...memberProbes('/members/:memberKey', ['anonymous'], () => [hidden.liveMember])(),
      ...memberProbes('/members/:memberKey', ['member'], () => [
        hidden.pendingMember, hidden.unverifiedMember, hidden.deletedMember,
      ])(),
    ],
  },
  'GET /events/:eventKey': {
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.draftEvent, hidden.canceledEvent].map((key) => ({
        viewer,
        existing: () => ({ url: `/events/${key}`, key }),
        unknown: { url: '/events/event_2026_no_such_event', key: 'event_2026_no_such_event' },
      }))),
  },
  'GET /events/:eventKey/manage': {
    // An organizer's page: a member who does not organize the event, and a
    // visitor, learn nothing about a draft or canceled event from its key.
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.draftEvent, hidden.canceledEvent].map((key) => ({
        viewer,
        existing: () => ({ url: `/events/${key}/manage`, key }),
        unknown: { url: '/events/event_2026_no_such_event/manage', key: 'event_2026_no_such_event' },
      }))),
  },
  'GET /events/:eventKey/sanction': {
    // An organizer's sanction request: a member who does not organize the
    // event, and a visitor, learn nothing about a draft or canceled event.
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.draftEvent, hidden.canceledEvent].map((key) => ({
        viewer,
        existing: () => ({ url: `/events/${key}/sanction`, key }),
        unknown: { url: '/events/event_2026_no_such_event/sanction', key: 'event_2026_no_such_event' },
      }))),
  },
  // The organizers' participant tools: a member who does not organize the
  // event, and a visitor, learn nothing about a draft or canceled event from
  // its key on any of them.
  ...Object.fromEntries([
    'participants', 'participants.csv', 'participants/add', 'summary', 'check-in-sheet', 'email',
    'results', 'results/template.csv', 'results/exception', 'attendance', 'not-held',
  ].map((page) => [
    `GET /events/:eventKey/${page}`,
    {
      probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
        [hidden.draftEvent, hidden.canceledEvent].map((key) => ({
          viewer,
          existing: () => ({ url: `/events/${key}/${page}`, key }),
          unknown: { url: `/events/event_2026_no_such_event/${page}`, key: 'event_2026_no_such_event' },
        }))),
    },
  ])),
  'GET /events/:eventKey/participants/:registrationId/edit': {
    // An entry's edit page: the event's key answers as the participant list
    // does, whatever registration id rides with it.
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.draftEvent, hidden.canceledEvent].map((key) => ({
        viewer,
        existing: () => ({ url: `/events/${key}/participants/reg-probe/edit`, key }),
        unknown: { url: '/events/event_2026_no_such_event/participants/reg-probe/edit', key: 'event_2026_no_such_event' },
      }))),
  },
  'GET /events/:eventKey/register': {
    // The registration form: a draft or canceled event takes no registrations
    // and answers as an event that does not exist.
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.draftEvent, hidden.canceledEvent].map((key) => ({
        viewer,
        existing: () => ({ url: `/events/${key}/register`, key }),
        unknown: { url: '/events/event_2026_no_such_event/register', key: 'event_2026_no_such_event' },
      }))),
  },
  'GET /events/:eventKey/registration/partner': {
    // A member's own partner page: a draft or canceled event answers as an
    // event that does not exist, as the registration form does.
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.draftEvent, hidden.canceledEvent].map((key) => ({
        viewer,
        existing: () => ({ url: `/events/${key}/registration/partner`, key }),
        unknown: { url: '/events/event_2026_no_such_event/registration/partner', key: 'event_2026_no_such_event' },
      }))),
  },
  'GET /media/item/:mediaId': {
    probes: () => (['anonymous', 'member'] as Viewer[]).map((viewer) => ({
      viewer,
      existing: () => ({ url: `/media/item/${hidden.removedMedia}`, key: hidden.removedMedia }),
      unknown: { url: '/media/item/media-no-such-item', key: 'media-no-such-item' },
    })),
  },
  'GET /payments/checkout/:sessionId': {
    probes: () => (['anonymous', 'member'] as Viewer[]).map((viewer) => ({
      viewer,
      existing: () => ({ url: `/payments/checkout/${hidden.othersCheckout}`, key: hidden.othersCheckout }),
      unknown: { url: '/payments/checkout/cs_no_such_session', key: 'cs_no_such_session' },
    })),
  },
  'GET /verify': {
    probes: () => [{
      viewer: 'anonymous',
      existing: () => ({ url: `/verify?t=${hidden.usedVerifyToken}`, key: hidden.usedVerifyToken }),
      unknown: { url: '/verify?t=not-a-real-token-value', key: 'not-a-real-token-value' },
    }],
  },
  'GET /password/reset': {
    probes: () => [{
      viewer: 'anonymous',
      existing: () => ({ url: `/password/reset?t=${hidden.usedResetToken}`, key: hidden.usedResetToken }),
      unknown: { url: '/password/reset?t=not-a-real-token-value', key: 'not-a-real-token-value' },
    }],
  },
  'GET /register/wizard/:taskType': { exempt: 'the key is a fixed onboarding step name, not a record' },
  'GET /clubs/:key': { exempt: PUBLIC_RECORD },
  'GET /media/:galleryId': { exempt: PUBLIC_RECORD },
  'GET /media/:galleryId/:mediaId': { exempt: PUBLIC_RECORD },
  'GET /freestyle/sets/:slug': { exempt: PUBLIC_RECORD },
  'GET /freestyle/modifier/:slug': { exempt: PUBLIC_RECORD },
  'GET /freestyle/families/:slug': { exempt: PUBLIC_RECORD },
  'GET /freestyle/tricks/:add(\\d+)': { exempt: PUBLIC_RECORD },
  'GET /freestyle/tricks/:slug': { exempt: PUBLIC_RECORD },
  'GET /rules/:categorySlug/:ruleSlug': { exempt: PUBLIC_RECORD },
  'GET /ifpa/:docSlug': { exempt: PUBLIC_RECORD },
  'GET /events/year/:year': { exempt: PUBLIC_RECORD },
  'GET /news/year/:year': { exempt: PUBLIC_RECORD },
  'GET /news/:address': {
    // A hidden item, one not yet due, and one about a cancelled event answer
    // exactly as an address that matches nothing, for a visitor and a member alike.
    // A public blog post, which belongs to the blog alone, answers the same.
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.hiddenNews, hidden.futureNews, hidden.canceledEventNews, hidden.publicBlog].map((key) => ({
        viewer,
        existing: () => ({ url: `/news/${key}`, key }),
        unknown: { url: '/news/news_no_such_item', key: 'news_no_such_item' },
      }))),
  },
  'GET /blog/year/:year': { exempt: PUBLIC_RECORD },
  'GET /blog/:author/:address': {
    // A hidden post, one not yet due, and a news item answer exactly as an
    // address that matches nothing, for a visitor and a member alike.
    probes: () => (['anonymous', 'member'] as Viewer[]).flatMap((viewer) =>
      [hidden.hiddenBlog, hidden.futureBlog, hidden.hiddenNews].map((key) => ({
        viewer,
        existing: () => ({ url: `/blog/${hidden.liveMember}/${key}`, key }),
        unknown: { url: `/blog/${hidden.liveMember}/news_no_such_item`, key: 'news_no_such_item' },
      }))),
  },
  'GET /history/:personId': { exempt: PUBLIC_RECORD },
  'GET /history/:personId/claim': {
    // Which records exist is public, but which are held by a member is not. A
    // registrant whose own evidence does not reach a record learns nothing from
    // its claim page: a record another member holds answers as no record at all.
    probes: () => [{
      viewer: 'registrant',
      existing: () => ({ url: `/history/${hidden.heldRecord}/claim`, key: hidden.heldRecord }),
      unknown: { url: '/history/hp-no-such-record/claim', key: 'hp-no-such-record' },
    }],
  },
};

/** Routes behind the administrator gate decide before any key is read. */
const ADMIN_PREFIX = '/admin/';
const ADMIN_EXEMPTION = 'behind the administrator gate, which answers every non-administrator before the key is read; the authorization matrix proves the gate';

/** The member-keyed routes the generic rule covers, read from the router. */
const MEMBER_PREFIX = '/members/:memberKey/';

let parameterisedRoutes: string[] = [];

beforeAll(async () => {
  const db = createTestDb(dbPath);
  insertMember(db, { id: VIEWER, slug: 'enum_viewer', login_email: 'viewer@example.test' });
  insertMember(db, { id: OTHER, slug: hidden.liveMember, login_email: 'other@example.test' });
  insertMember(db, { id: 'enum-pending', slug: hidden.pendingMember, login_email: 'pending@example.test', onboarding: 'none' });
  insertMember(db, { id: 'enum-deleted', slug: hidden.deletedMember, login_email: 'deleted@example.test', deleted_at: '2025-01-01T00:00:00.000Z' });
  // The shape registration leaves: no verification, and no onboarding answered.
  insertMember(db, {
    id: 'enum-unverified', slug: hidden.unverifiedMember, login_email: 'unverified@example.test',
    email_verified_at: null, onboarding: 'none',
  });
  insertMember(db, {
    id: REGISTRANT, slug: 'enum_registrant', login_email: 'registrant@example.test',
    real_name: 'Quinn Zzyzx', display_name: 'Quinn Zzyzx', birth_date: '1980-01-01', onboarding: 'none',
  });
  insertOnboardingTask(db, REGISTRANT, 'personal_details', 'completed');
  insertMember(db, {
    id: 'enum-holder', slug: 'enum_holder', login_email: 'holder@example.test',
    real_name: 'Robin Holder', display_name: 'Robin Holder', historical_person_id: hidden.heldRecord,
  });
  hidden.draftEvent = 'event_2026_enum_draft';
  hidden.canceledEvent = 'event_2026_enum_canceled';
  insertEvent(db, { status: 'draft', hashtag_tag_id: insertTag(db, { tag_normalized: `#${hidden.draftEvent}` }) });
  const canceledEventId = insertEvent(db, { status: 'canceled', hashtag_tag_id: insertTag(db, { tag_normalized: `#${hidden.canceledEvent}` }) });
  // News items no visitor may see: hidden, not yet due, and about a cancelled event.
  insertNewsItem(db, { id: hidden.hiddenNews, address_slug: hidden.hiddenNews, is_public: 0 });
  insertNewsItem(db, { id: hidden.futureNews, address_slug: hidden.futureNews, published_at: '2999-01-01T00:00:00.000Z' });
  insertNewsItem(db, {
    id: hidden.canceledEventNews, address_slug: hidden.canceledEventNews, news_type: 'event_published', entity_type: 'event', entity_id: canceledEventId,
  });
  // Blog posts: hidden, not yet due, and a public one no news page may show.
  insertNewsItem(db, { id: hidden.hiddenBlog, address_slug: hidden.hiddenBlog, news_type: 'blog_post', author_member_id: OTHER, is_public: 0 });
  insertNewsItem(db, { id: hidden.futureBlog, address_slug: hidden.futureBlog, news_type: 'blog_post', author_member_id: OTHER, published_at: '2999-01-01T00:00:00.000Z' });
  insertNewsItem(db, { id: hidden.publicBlog, address_slug: hidden.publicBlog, news_type: 'blog_post', author_member_id: OTHER });
  hidden.removedMedia = insertMediaItem(db, { uploader_member_id: OTHER, moderation_status: 'removed_by_admin' });
  db.close();

  createApp = await importApp();

  const { accountTokenService } = await import('../../src/services/accountTokenService');
  const verify = accountTokenService.issueToken({ memberId: 'enum-unverified', tokenType: 'email_verify', ttlHours: 1 });
  accountTokenService.consumeToken(verify.rawToken, 'email_verify');
  hidden.usedVerifyToken = verify.rawToken;
  const reset = accountTokenService.issueToken({ memberId: OTHER, tokenType: 'password_reset', ttlHours: 1 });
  accountTokenService.consumeToken(reset.rawToken, 'password_reset');
  hidden.usedResetToken = reset.rawToken;

  const { paymentService } = await import('../../src/services/paymentService');
  hidden.othersCheckout = (await paymentService.startDonation(OTHER, 2500, null, false, '/x')).sessionId;

  // The verify-token row was consumed directly, so the account it names is
  // still unverified: that is what keeps it a hidden member for the profile row.
  const check = new BetterSqlite3(dbPath, { readonly: true });
  const row = check.prepare('SELECT email_verified_at FROM members WHERE id = ?').get('enum-unverified') as { email_verified_at: string | null };
  check.close();
  expect(row.email_verified_at).toBeNull();

  const table = await loadRouteTable();
  parameterisedRoutes = [...new Set(table.allRoutes
    .filter((r) => r.method === 'GET' && (r.path.includes(':') || QUERY_KEYED.includes(`GET ${r.path}`)))
    .map((r) => `GET ${r.path}`))].sort();
});

afterAll(() => cleanupTestDb(dbPath));

function classify(route: string): Classification | undefined {
  if (CLASSIFIED[route]) return CLASSIFIED[route];
  const path = route.slice('GET '.length);
  if (path.startsWith(ADMIN_PREFIX)) return { exempt: ADMIN_EXEMPTION };
  if (path.startsWith(MEMBER_PREFIX)) {
    // Owner-only pages: another member's key must answer as no member at all.
    return { probes: memberProbes(path, ['anonymous', 'member'], () => [hidden.liveMember]) };
  }
  return undefined;
}

describe('lookup anti-enumeration sweep', () => {
  // Defect caught: a parameterised route added with no decision about whether
  // its keys can be enumerated, so a leak there is never looked for.
  it('every parameterised GET route has probes or a reasoned exemption', () => {
    expect(parameterisedRoutes.length, 'the router yielded no parameterised routes').toBeGreaterThan(30);
    expect(parameterisedRoutes.filter((r) => !classify(r))).toEqual([]);
    // A classification for a route that no longer exists describes nothing.
    expect(Object.keys(CLASSIFIED).filter((r) => !parameterisedRoutes.includes(r))).toEqual([]);
  });

  // Defect caught: a lookup answers an existing record the viewer may not see
  // differently from a key that matches nothing, so the key space can be
  // walked to learn which members, unpublished events, removed items or
  // issued links exist.
  it('answers a hidden record exactly as it answers an unknown key, on every probed route', async () => {
    let probed = 0;
    const leaks: string[] = [];
    for (const route of parameterisedRoutes) {
      const c = classify(route);
      if (!c || 'exempt' in c) continue;
      for (const p of c.probes()) {
        const diff = await difference(route, p);
        if (diff) leaks.push(diff);
        probed += 1;
      }
    }
    expect(probed, 'probes ran').toBeGreaterThan(20);
    expect(leaks).toEqual([]);
  });
});
