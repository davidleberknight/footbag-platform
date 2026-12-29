/**
 * Membership standing is shown to members and never to strangers.
 *
 * A member's tier and current Active Player status appear beside their name on
 * their profile, club rosters, event participant lists, search results, media
 * credits and the rosters organizers and officials read. A signed-in member sees
 * them there; a signed-out visitor sees them nowhere, including on the pages
 * that are open to visitors.
 *
 * The surfaces are read from the templates: every template outside the
 * administrators' and testers' own pages that prints a tier or an Active Player
 * value is either a surface below, fetched by both viewers, or listed as printing
 * no member's standing, with the reason. A template added later fails here until
 * it is placed, and a listing whose template no longer prints one fails too.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import request from '../fixtures/supertestWithOrigin';
import { setTestEnv, createTestDb, cleanupTestDb, importApp } from '../fixtures/testDb';
import { REPO_ROOT } from '../fixtures/sourceTree';
import { dateOnly, isoDaysFromNow, DAY_MS } from '../fixtures/clock';
import {
  completeOnboarding,
  createMemberAtTier,
  createTestSessionJwt,
  createTier0WithActivePlayer,
  insertClub,
  insertDiscipline,
  insertEvent,
  insertEventOrganizer,
  insertMediaItem,
  insertMemberClubAffiliation,
  insertRegistration,
  insertRegistrationDisciplineSelection,
  insertTag,
} from '../fixtures/factories';

const { dbPath } = setTestEnv('7573');

const TIER = 'Tier 2 IFPA Organizer Member';
const ACTIVE = 'Active Player';
const VIEWER = 'badge_viewer';
/** Holds a paid tier, and an honor that opens their profile to visitors. */
const TIERED = { slug: 'zqx_tiered', name: 'Zqxbadge Tiered' };
/** Holds no paid tier and is a current Active Player. */
const PLAYER = { slug: 'zqx_player', name: 'Zqxbadge Player' };
const EVENT_KEY = 'event_2025_badge_sweep';
const CLUB_KEY = 'club_badge_sweep';

type Subject = typeof TIERED;

interface Surface {
  /** The page that renders the template for this member. */
  page: (who: Subject) => string;
  /** The opening and closing tag of the element holding one member's standing. */
  holds: [open: string, close: string];
  /** Set where the element names nobody, because the whole page is the member's. */
  namesNobody?: true;
  /** Reads the page as its owner: only the member themselves is shown it. */
  asOwner?: true;
}

const SURFACES: Record<string, Surface> = {
  'members/public-profile.hbs': {
    page: (who) => `/members/${who.slug}`, holds: ['<div class="membership-badges', '</div>'], namesNobody: true,
  },
  'partials/member-block-membership.hbs': {
    page: (who) => `/members/${who.slug}`, holds: ['<div class="membership-badges', '</div>'], namesNobody: true, asOwner: true,
  },
  'partials/member-block-search.hbs': {
    page: () => `/members/${VIEWER}?q=Zqxbadge`, holds: ['<div class="search-box-result">', '</div>'],
  },
  'clubs/detail.hbs': { page: () => `/clubs/${CLUB_KEY}`, holds: ['<li class="club-member-entry">', '</li>'] },
  'events/detail.hbs': { page: () => `/events/${EVENT_KEY}`, holds: ['<li>', '</li>'] },
  'events/participants.hbs': { page: () => `/events/${EVENT_KEY}/participants`, holds: ['<tr>', '</tr>'] },
  'events/attendance.hbs': { page: () => `/events/${EVENT_KEY}/attendance`, holds: ['<label>', '</label>'] },
  'ifpa/roster.hbs': { page: () => '/ifpa/roster', holds: ['<tr>', '</tr>'] },
  'media/gallery-item.hbs': {
    page: (who) => `/media/item/media_${who.slug}`, holds: ['<p class="gallery-item-uploader">', '</p>'],
  },
};

/** Templates that print a tier value which is no member's standing shown to another. */
const PRINTS_NO_STANDING: Record<string, string> = {
  'events/create-choice.hbs': 'states the tier a sanctioned event asks of its organizer',
  'events/index.hbs': 'tells the viewer which tier creating an event asks for',
  'events/manage.hbs': 'states the tier a sanction request asks for',
  'ifpa/index.hbs': 'explains the membership tiers to everyone',
  'partials/cover-photo-section.hbs': 'tells the viewer what adding a cover photo takes',
  'partials/tier-explainer.hbs': 'explains the membership tiers to everyone',
  'members/galleries/list.hbs': 'tells the viewer which benefits a gallery needs',
  'members/posts/list.hbs': 'tells the viewer which tier writing a post needs',
  'partials/member-block-media.hbs': 'tells the viewer which benefits an upload needs',
  'partials/member-block-my-clubs.hbs': 'tells the viewer which benefits creating a club needs',
  'partials/member-block-my-events.hbs': 'tells the viewer which benefits creating an event needs',
  'payments/cancel.hbs': 'carries the tier being bought back into the purchase form',
};

/** The one surface that carries no Active Player sign: it lists who may be
 *  granted that status by attending. */
const TIER_ONLY = 'events/attendance.hbs';

const VIEWS_DIR = path.join(REPO_ROOT, 'src', 'views');
const PRINTS_TIER = /\{\{[^}]*(?:tier|activeplayer)[^}]*\}\}|badge-tier/i;

function templatesPrintingTier(): string[] {
  return (fs.readdirSync(VIEWS_DIR, { recursive: true }) as string[])
    .filter((rel) => rel.endsWith('.hbs'))
    .map((rel) => rel.split(path.sep).join('/'))
    .filter((rel) => !rel.startsWith('admin/') && !rel.startsWith('dev/'))
    .filter((rel) => {
      const source = fs.readFileSync(path.join(VIEWS_DIR, rel), 'utf8')
        .replace(/\{\{!--[\s\S]*?--\}\}|\{\{![\s\S]*?\}\}/g, '');
      return PRINTS_TIER.test(source);
    })
    .sort();
}

let createApp: Awaited<ReturnType<typeof importApp>>;

beforeAll(async () => {
  const db = createTestDb(dbPath);
  createMemberAtTier(db, { id: VIEWER, slug: VIEWER, tier: 'tier2' });
  createMemberAtTier(db, {
    id: TIERED.slug, slug: TIERED.slug, tier: 'tier2',
    memberOverrides: { real_name: TIERED.name, display_name: TIERED.name, is_hof: 1, hof_inducted_year: 2001 },
  });
  createTier0WithActivePlayer(db, {
    id: PLAYER.slug, slug: PLAYER.slug, expiresAt: isoDaysFromNow(200),
    memberOverrides: { real_name: PLAYER.name, display_name: PLAYER.name },
  });

  const clubId = insertClub(db, {
    hashtag_tag_id: insertTag(db, { tag_normalized: `#${CLUB_KEY}`, standard_type: 'club' }),
  });
  const held = dateOnly(Date.now() - 3 * DAY_MS);
  const eventId = insertEvent(db, {
    status: 'reg_open', title: 'Badge Sweep Open', start_date: held, end_date: held,
    hashtag_tag_id: insertTag(db, { tag_normalized: `#${EVENT_KEY}` }),
  });
  insertEventOrganizer(db, eventId, VIEWER);
  const division = insertDiscipline(db, eventId, { name: 'Open Singles' });
  for (const who of [TIERED, PLAYER]) {
    insertMemberClubAffiliation(db, who.slug, clubId);
    insertRegistrationDisciplineSelection(db, insertRegistration(db, eventId, who.slug), division);
    insertMediaItem(db, {
      id: `media_${who.slug}`, uploader_member_id: who.slug, caption: 'A sweep upload', tags: [`#by_${who.slug}`],
    });
  }
  for (const id of [VIEWER, TIERED.slug, PLAYER.slug]) completeOnboarding(db, id);
  db.close();
  createApp = await importApp();
});

afterAll(() => cleanupTestDb(dbPath));

async function fetchAs(url: string, memberId: string | null): Promise<{ status: number; html: string }> {
  const req = request(createApp()).get(url).redirects(0);
  if (memberId) req.set('Cookie', `__Host-footbag_session=${createTestSessionJwt({ memberId })}`);
  const res = await req;
  return { status: res.status, html: res.text ?? '' };
}

/** The elements of a page that hold one member's standing. */
function standingOf(html: string, surface: Surface, who: Subject): string[] {
  const [open, close] = surface.holds;
  return html.split(open).slice(1).map((part) => part.split(close)[0])
    .filter((part) => surface.namesNobody || part.includes(who.name));
}

/** Every element whose own text is a tier or an Active Player label. */
const standingLabels = (html: string): string[] =>
  [...html.matchAll(/<(?:span|td|li|p|div|a)\b[^>]*>\s*((?:Tier [0-3] IFPA|Tier 0 Registered|Active Player)[^<]*)</g)].map((m) => m[1].trim());

describe('membership tier and Active Player badges', () => {
  it('every template that prints a tier is a surface swept here or prints no member\'s standing', () => {
    const placed = [...Object.keys(SURFACES), ...Object.keys(PRINTS_NO_STANDING)].sort();
    expect(templatesPrintingTier()).toEqual(placed);
  });

  // Defect caught: one of the pages stops recognising a member's tier or Active
  // Player status, or shows either to someone who is not signed in.
  it('a signed-in member sees both on every surface, and a visitor sees neither on any', async () => {
    const wrong: string[] = [];
    for (const [template, surface] of Object.entries(SURFACES)) {
      for (const [who, label] of [[TIERED, TIER], [PLAYER, ACTIVE]] as const) {
        if (template === TIER_ONLY && label === ACTIVE) continue;
        const url = surface.page(who);
        const member = await fetchAs(url, surface.asOwner ? who.slug : VIEWER);
        const shown = standingOf(member.html, surface, who);
        if (member.status !== 200 || shown.length !== 1 || !shown[0].includes(label)) {
          wrong.push(`${template}: a member opening ${url} (${member.status}) does not see "${label}" beside ${who.name}`);
        }
        // The label matcher that clears the visitor's page finds this one's.
        if (!standingLabels(shown.join('')).some((text) => text.startsWith(label))) {
          wrong.push(`${template}: "${label}" is not found as a label on ${url}`);
        }

        const visitor = await fetchAs(url, null);
        if (visitor.html.includes('badge-tier')) wrong.push(`${template}: a visitor opening ${url} is shown a tier badge`);
        for (const text of standingLabels(visitor.html)) wrong.push(`${template}: a visitor opening ${url} is shown "${text}"`);
      }
    }
    expect(wrong).toEqual([]);
  });

  // Defect caught: the visitor's check passes only because every page turned
  // the visitor away. These surfaces are open to them and still name no standing.
  it('the honoree\'s profile, the club, the event and the media credit do open for a visitor', async () => {
    const opened = [
      `/members/${TIERED.slug}`, `/clubs/${CLUB_KEY}`, `/events/${EVENT_KEY}`,
      `/media/item/media_${TIERED.slug}`, `/media/item/media_${PLAYER.slug}`,
    ];
    for (const url of opened) expect((await fetchAs(url, null)).status, url).toBe(200);
    expect((await fetchAs(opened[0], null)).html).toContain(TIERED.name);
    expect((await fetchAs(opened[4], null)).html, 'the credit names the uploader').toContain(PLAYER.name);
  });
});
