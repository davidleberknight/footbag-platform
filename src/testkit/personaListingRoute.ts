/**
 * GET /dev/personas — tester-facing catalog of every loadable persona.
 *
 * Lists the canonical persona catalog, each persona rendered as a card carrying
 * a Switch link to /dev/switch?as=<slug>. This is the human entry point to the
 * persona harness: a tester opens the page, picks a persona, and clicks Switch
 * to act as them. A database holding no seeded persona gets only a line saying
 * so, with no cards and no controls.
 *
 * Permanent test scaffolding in src/testkit/. Reachability is governed entirely
 * by the env-gated /dev mount in app.ts (development + staging only); this
 * handler adds no auth of its own, mirroring /dev/switch. The slug-driven Switch
 * link is safe because /dev/switch itself 404s an unknown slug.
 */
import { Request, Response, NextFunction } from 'express';
import { auth } from '../db/db';
import { SEEDED_PERSONA_MEMBER_ID_PREFIX } from '../lib/personaGuards';
import { TIER_NAMES } from '../services/membershipTieringService';
import { CANONICAL_PERSONAS, PERSONA_GROUP_ORDER } from './canonicalPersonas';
import type { PersonaSpec } from './personaFactory';
/** A pre-shaped state chip the card renders; muted ones read as inactive. */
interface PersonaStatusBadge {
  text: string;
  muted: boolean;
}

interface PersonaListRow {
  slug: string;
  displayName: string;
  tierLabel: string;
  /**
   * The authorization roles this persona actually holds. A single 'admin'-vs-
   * 'member' flag hid every resource-scoped role and standing flag; the catalog
   * is a coverage matrix only if a club leader reads as a club leader.
   */
  roles: string[];
  /** One sentence: what code path / gate this persona exists to exercise. */
  purpose: string;
  /** Adjacent-owner / unauthorized actor — the deny half of the matrix. */
  negative: boolean;
  coverage: string[];
  /** Plain-words how a tester uses this persona and what to verify. */
  testingUsage: string;
  /** When set, the backing feature is not built yet (persona is greyed). */
  blockedBy?: string;
  /** Plain-English user story this persona traces to, shown beside a blocked persona. */
  userStory?: string;
  /**
   * A seeded member row exists and the feature is not blocked, so the persona is
   * real. A row that is not backed renders greyed.
   */
  backed: boolean;
  /**
   * The session lookup the switch route uses resolves this persona, so a Switch
   * link will succeed. A backed persona is still not switchable when its state
   * blocks login (unverified, deceased, soft-deleted): real, but no session.
   */
  switchable: boolean;
  /**
   * For a backed persona whose login is blocked (unverified, deceased,
   * restricted, soft-deleted), the /dev/login link that runs the real login attempt. Lets a
   * login-blocked persona be an exercisable link instead of a dead row.
   */
  loginHref?: string;
  /** Why a backed persona cannot sign in, shown in place of a silent refusal. */
  signInNote?: string;
  switchHref: string;
  /** State chips (deny half, account state, blocked). */
  statusBadges: PersonaStatusBadge[];
}

interface PersonaGroup {
  dimension: string;
  personas: PersonaListRow[];
}

const UNGROUPED = 'Other';

const TIER_LABELS: Record<string, string> = TIER_NAMES;

/**
 * State chips a card shows beyond its roles: the deny half of an authorization
 * pair, the account state that blocks login, and the muted "blocked" chip on an
 * unbuilt-feature persona. Derived from the spec so the template renders
 * pre-shaped values only.
 */
function deriveStatusBadges(spec: PersonaSpec): PersonaStatusBadge[] {
  const badges: PersonaStatusBadge[] = [];
  if (spec.negative) badges.push({ text: 'refusal case', muted: false });
  if (spec.emailVerified === false) badges.push({ text: 'unverified email', muted: false });
  if (spec.isDeceased) badges.push({ text: 'deceased', muted: false });
  if (spec.restriction === 'administrator') badges.push({ text: 'restricted', muted: false });
  if (spec.restriction === 'board_suspension') badges.push({ text: 'suspended', muted: false });
  if (spec.deletionState === 'grace_open') badges.push({ text: 'deleted, in grace period', muted: false });
  if (spec.deletionState === 'grace_elapsed') badges.push({ text: 'deleted, grace period over', muted: false });
  if (spec.profile?.emailStatus && spec.profile.emailStatus !== 'ok') {
    badges.push({ text: `email ${spec.profile.emailStatus}`, muted: false });
  }
  if (spec.postSeed?.erase === 'account') badges.push({ text: 'personal data erased', muted: false });
  if (spec.blockedBy) badges.push({ text: 'blocked', muted: true });
  return badges;
}

/**
 * Why a seeded persona has no Switch button, in the words a tester needs. Its
 * Log In link still runs the real sign-in, which refuses without saying why.
 */
function signInNote(spec: PersonaSpec): string | undefined {
  if (spec.emailVerified === false) return 'Cannot sign in: the email address is not verified.';
  if (spec.isDeceased) return 'Cannot sign in: the member is marked deceased.';
  if (spec.restriction === 'administrator') return 'Cannot sign in: an administrator restricted the account.';
  if (spec.restriction === 'board_suspension') return 'Cannot sign in: the member is suspended by the board.';
  if (spec.deletionState) return 'Cannot sign in: the account is deleted.';
  return undefined;
}

/** The authorization roles a persona holds, beyond the bare tier ladder. */
function deriveRoles(spec: PersonaSpec): string[] {
  const roles: string[] = [];
  if (spec.isAdmin) roles.push('admin');
  if (spec.club?.role === 'co-leader') roles.push('club co-leader');
  if (spec.honors?.hof) roles.push('HoF');
  if (spec.honors?.bap) roles.push('BAP');
  if (spec.honors?.board) roles.push('IFPA Board');
  if (roles.length === 0) roles.push('member');
  return roles;
}

function toRow(
  spec: PersonaSpec,
  backed: boolean,
  switchable: boolean,
): PersonaListRow {
  return {
    slug: spec.slug,
    displayName: spec.displayName,
    tierLabel: TIER_LABELS[spec.tier] ?? spec.tier,
    roles: deriveRoles(spec),
    statusBadges: deriveStatusBadges(spec),
    purpose: spec.purpose ?? spec.coverageNotes[0] ?? '',
    negative: spec.negative ?? false,
    coverage: spec.coverageNotes,
    testingUsage: spec.testingUsage,
    ...(spec.blockedBy ? { blockedBy: spec.blockedBy } : {}),
    ...(spec.userStory ? { userStory: spec.userStory } : {}),
    backed,
    switchable,
    ...(backed && !switchable
      ? {
        loginHref: `/dev/login?as=${encodeURIComponent(spec.slug)}`,
        // A persona a tester restricted, deleted or marked deceased on this site
        // has no note in its spec; say so plainly rather than leave the card
        // unexplained.
        signInNote: signInNote(spec)
          ?? 'Cannot sign in now: someone on this site changed this persona (restricted it, deleted it or marked it deceased). Refresh the personas to restore it.',
      }
      : {}),
    switchHref: `/dev/switch?as=${encodeURIComponent(spec.slug)}`,
  };
}

/**
 * A persona is backed when its feature is built (no blockedBy) and a member row
 * was seeded for its slug. The raw existence probe counts login-blocked and
 * soft-deleted personas as backed (they are real, just not switchable).
 */
function isPersonaBacked(spec: PersonaSpec): boolean {
  if (spec.blockedBy) return false;
  if (auth.personaMemberExistsBySlug.get(spec.slug)) return true;
  // An erased account keeps its member id but not its slug.
  return spec.postSeed?.erase === 'account'
    && Boolean(auth.personaMemberExistsById.get(`${SEEDED_PERSONA_MEMBER_ID_PREFIX}${spec.slug}`));
}

/**
 * A persona is switchable when the session lookup the switch route runs resolves
 * it. Using that exact query as the oracle keeps the listing and the route in
 * lockstep: a Switch link appears only when /dev/switch will succeed, so the
 * listing never offers a link that 404s.
 */
function isPersonaSwitchable(spec: PersonaSpec): boolean {
  if (spec.blockedBy) return false;
  return Boolean(auth.findMemberForSessionBySlug.get(spec.slug));
}

/** Group rows by authorization axis, preserving first-seen dimension order. */
function groupByDimension(specs: PersonaSpec[], rows: PersonaListRow[]): PersonaGroup[] {
  const groups: PersonaGroup[] = [];
  const index = new Map<string, PersonaGroup>();
  specs.forEach((spec, i) => {
    const dimension = spec.dimension ?? UNGROUPED;
    let group = index.get(dimension);
    if (!group) {
      group = { dimension, personas: [] };
      index.set(dimension, group);
      groups.push(group);
    }
    group.personas.push(rows[i]);
  });
  return groups;
}

/** Specialist groups in the walkthrough's order; a dimension it does not name goes last. */
function orderGroups(groups: PersonaGroup[]): PersonaGroup[] {
  const rank = (d: string) => {
    const i = PERSONA_GROUP_ORDER.indexOf(d);
    return i === -1 ? PERSONA_GROUP_ORDER.length : i;
  };
  return groups.slice().sort((a, b) => rank(a.dimension) - rank(b.dimension));
}

/**
 * The refusal banner after a refresh whose persona journeys failed. The
 * refresh names the failed personas in the redirect's query; only slugs in the
 * catalog are read, so the banner can name nothing a request made up.
 */
function journeyFailureText(query: unknown): string | undefined {
  if (typeof query !== 'string' || query === '') return undefined;
  const wanted = new Set(query.split(','));
  const names = CANONICAL_PERSONAS.filter((s) => wanted.has(s.slug)).map((s) => s.displayName);
  if (names.length === 0) return undefined;
  return `The refresh finished, but building these personas' starting state failed: ${names.join(', ')}. `
    + 'Their cards may not match what you see. Tell the maintainer.';
}

export function getDevPersonas(req: Request, res: Response, next: NextFunction): void {
  try {
    // A persona offers a Switch only when its row is seeded and switchable; a
    // login-blocked but backed persona offers /dev/login instead.
    const rows = CANONICAL_PERSONAS.map((spec) =>
      toRow(spec, isPersonaBacked(spec), isPersonaSwitchable(spec)),
    );
    const seededCount = rows.filter((r) => r.backed).length;
    // Start here first, then the specialist groups, then the collapsed
    // section holding regression-only and blocked personas.
    const section = (spec: PersonaSpec) => (spec.blockedBy || spec.listing === 'regression'
      ? 'regression' : spec.listing === 'start_here' ? 'start_here' : 'group');
    const pick = (which: string) => {
      const specs = CANONICAL_PERSONAS.filter((s) => section(s) === which);
      return { specs, rows: specs.map((s) => rows[CANONICAL_PERSONAS.indexOf(s)]) };
    };
    const startHere = pick('start_here');
    const grouped = pick('group');
    const regression = pick('regression');
    // With no persona seeded the page says so and offers nothing else: every
    // control on it would lead to a persona that does not exist.
    res.render('dev/persona-listing', {
      seo: { title: 'Test personas' },
      page: { sectionKey: '', pageKey: 'dev_personas', title: 'Test personas' },
      personasLoaded: seededCount > 0,
      startHere: startHere.rows,
      groups: orderGroups(groupByDimension(grouped.specs, grouped.rows)),
      regressionGroups: groupByDimension(regression.specs, regression.rows),
      journeyFailureText: journeyFailureText(req.query['journeys_failed']),
      personaCount: rows.length,
      seededCount,    });
  } catch (err) {
    next(err);
  }
}
